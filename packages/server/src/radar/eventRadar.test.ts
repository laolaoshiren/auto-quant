import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { TelegramNotifier } from '../services/telegramNotifier.js';
import {
  EventRadarService,
  buildMacroEventsFromEntries,
  extractDeterministicNewsEvents,
  parseBinanceAnnouncementEvents,
  parseFaireconomyMacroEntries,
  parseRssHeadlines,
  verifyLlmTriageItems,
  type RssHeadline,
} from './eventRadar.js';

let workDir = '';
let vault: Vault;

const KNOWN_MAP = new Map<string, string>([
  ['BTC', 'BTCUSDT'],
  ['ETH', 'ETHUSDT'],
  ['SOL', 'SOLUSDT'],
  ['XRP', 'XRPUSDT'],
  ['DOGE', 'DOGEUSDT'],
  ['ARB', 'ARBUSDT'],
  ['ALPACA', 'ALPACAUSDT'],
]);

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-event-radar-'));
  initDb(path.join(workDir, 'test.sqlite'));
  vault = new Vault(randomBytes(32));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = initDb(path.join(workDir, 'test.sqlite'));
  db.exec('DELETE FROM settings;');
});

test('宏观日历确定性解析：合并同时刻非农+失业率，仅在 T-90m~T+30m 激活且 T-30m 升为 critical', () => {
  const raw = JSON.stringify([
    {
      title: 'Non-Farm Employment Change',
      country: 'USD',
      date: '2026-12-04T08:30:00-05:00', // 13:30 UTC = 21:30 CST
      impact: 'High',
      forecast: '200K',
      previous: '180K',
    },
    {
      title: 'Unemployment Rate',
      country: 'USD',
      date: '2026-12-04T08:30:00-05:00',
      impact: 'High',
      forecast: '4.1%',
      previous: '4.1%',
    },
    {
      title: 'Spanish Election',
      country: 'EUR',
      date: '2026-12-04T08:30:00-05:00',
      impact: 'High',
    },
  ]);

  const entries = parseFaireconomyMacroEntries(raw);
  assert.equal(entries.length, 2, '只应保留 USD 高危核心宏观点，忽略 EUR');

  const eventMs = Date.parse('2026-12-04T13:30:00.000Z');

  // 1) T - 3h：未进激活窗（0 活跃噪音），但出现在 24h 预告中
  const before3h = buildMacroEventsFromEntries(entries, eventMs - 180 * 60_000);
  assert.equal(before3h.activeEvents.length, 0);
  assert.equal(before3h.upcomingMacro.length, 2);

  // 2) T - 60m：进入激活窗，合并为 1 条 warn
  const before60m = buildMacroEventsFromEntries(entries, eventMs - 60 * 60_000);
  assert.equal(before60m.activeEvents.length, 1);
  assert.equal(before60m.activeEvents[0]!.severity, 'warn');
  assert.ok(before60m.activeEvents[0]!.title.includes('非农就业'));
  assert.ok(before60m.activeEvents[0]!.title.includes('失业率'));

  // 3) T - 20m：升为 critical（触发 Telegram 倒计时提醒）
  const before20m = buildMacroEventsFromEntries(entries, eventMs - 20 * 60_000);
  assert.equal(before20m.activeEvents.length, 1);
  assert.equal(before20m.activeEvents[0]!.severity, 'critical');

  // 4) T + 40m：已过 TTL 自动清零
  const after40m = buildMacroEventsFromEntries(entries, eventMs + 40 * 60_000);
  assert.equal(after40m.activeEvents.length, 0);
});

test('币安官方下架/上新公告确定性抽取：精准匹配永续合约币种并排除常见英文缩写噪音', () => {
  const nowMs = Date.parse('2026-12-04T14:00:00.000Z');
  const delistJson = JSON.stringify({
    data: {
      catalogs: [
        {
          catalogId: 161,
          articles: [
            {
              id: 1001,
              code: 'abc123',
              title: 'Notice of Delisting of ALPACA USD-M Perpetual Contract and Spot Pairs',
              releaseDate: nowMs - 2 * 3_600_000,
            },
            {
              id: 1002,
              code: 'old999',
              title: 'Notice of Delisting of SOL',
              releaseDate: nowMs - 20 * 3_600_000, // 超过 12h TTL 应丢弃
            },
          ],
        },
      ],
    },
  });

  const events = parseBinanceAnnouncementEvents(161, delistJson, KNOWN_MAP, nowMs);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]!.symbols, ['ALPACAUSDT']);
  assert.equal(events[0]!.severity, 'critical');
  assert.equal(events[0]!.verifiedBy, 'deterministic');
  assert.equal(events[0]!.tag, '🚨合约下架');
});

test('防幻觉硬验证门（verifyLlmTriageItems）：拒收原文未提及的编造币种与越界索引', () => {
  const nowMs = Date.parse('2026-12-04T14:00:00.000Z');
  const batch: RssHeadline[] = [
    {
      id: 'h-0',
      source: 'coindesk_rss',
      title: 'Major Solana DeFi Bridge Exploited for $50 Million',
      summary: 'Attackers drained liquidity pools on Solana.',
      url: 'https://www.coindesk.com/real-article',
      publishedAtMs: nowMs - 15 * 60_000,
    },
  ];

  // LLM 同时输出了真实命中的 SOLUSDT，以及凭空幻觉出的 DOGEUSDT 和一条越界索引项
  const llmRaw = JSON.stringify({
    items: [
      {
        headlineIndex: 0,
        relevant: true,
        category: 'security_hack',
        severity: 'critical',
        symbols: ['SOLUSDT', 'DOGEUSDT'],
        titleCn: 'Solana 跨链桥遭遇 5000 万美元黑客攻击',
        detailCn: '安全团队监测到资金池遭异常抽离',
        ttlHours: 99, // 故意给超大 TTL，应被钳制在 6h
      },
      {
        headlineIndex: 7, // 越界幻觉索引
        relevant: true,
        category: 'exchange_delist',
        severity: 'critical',
        symbols: ['BTCUSDT'],
        titleCn: '编造的下架消息',
        detailCn: '无来源',
        ttlHours: 3,
      },
      {
        headlineIndex: 0,
        relevant: true,
        category: 'security_hack',
        severity: 'critical',
        symbols: ['XRPUSDT'], // 全员无原文证据 → 整条拒收
        titleCn: '误报 XRP 被黑',
        detailCn: '原文根本没提 XRP',
        ttlHours: 2,
      },
    ],
  });

  const { verified, rejectedHallucinations } = verifyLlmTriageItems(llmRaw, batch, KNOWN_MAP, nowMs);
  assert.equal(verified.length, 1);
  assert.deepEqual(verified[0]!.symbols, ['SOLUSDT'], 'DOGEUSDT 幻觉币必须被剔除');
  assert.equal(verified[0]!.evidenceTitle, batch[0]!.title, '必须绑定真实原文标题');
  assert.equal(verified[0]!.evidenceUrl, batch[0]!.url, '必须绑定真实原文链接');
  assert.equal(
    Date.parse(verified[0]!.expiresAt) - batch[0]!.publishedAtMs,
    6 * 3_600_000,
    'TTL 必须被钳制在上限 6 小时',
  );
  assert.ok(rejectedHallucinations >= 3, '应准确计入编造币种与越界索引的幻觉拦截数');
});

test('EventRadarService 故障隔离（LLM 宕机降级确定性规则）、观察提示与关闭开关零噪音', async () => {
  const nowMs = Date.parse('2026-12-04T13:10:00.000Z'); // 距 13:30 UTC 非农仅 20m
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss><channel>
      <item>
        <title>Arbitrum Bridge Hacked for $30M Amid Outage</title>
        <link>https://cointelegraph.com/news/arb-hack</link>
        <pubDate>${new Date(nowMs - 20 * 60_000).toUTCString()}</pubDate>
        <description>Protocol halted after exploit.</description>
      </item>
    </channel></rss>`;

  const sentTg: Array<Record<string, unknown>> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (_url, init) => {
      sentTg.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>);
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  notifier.saveSettings({
    enabled: true,
    botToken: '123456789:TEST_SECRET_TOKEN_XYZ',
    chatId: '987654321',
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });

  const radar = new EventRadarService({
    vault,
    telegramNotifier: notifier,
    nowFn: () => nowMs,
    fetchImpl: async (url) => {
      if (url.includes('faireconomy')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                title: 'Non-Farm Employment Change',
                country: 'USD',
                date: '2026-12-04T08:30:00-05:00',
                impact: 'High',
                forecast: '200K',
                previous: '180K',
              },
            ]),
        };
      }
      if (url.includes('binance.com')) {
        assert.ok(url.includes('pageSize=10'), '币安 CMS 接口仅接受 5/10/15/20 等步长，pageSize=8 会返回 HTTP 400');
        return { ok: true, status: 200, text: async () => '{"data":{"catalogs":[]}}' };
      }
      if (url.includes('cointelegraph')) {
        return { ok: true, status: 200, text: async () => rssXml };
      }
      return { ok: false, status: 503, text: async () => '' };
    },
    // 故意模拟 LLM 宕机抛错：验证 Fail-Open 降级确定性规则，绝不阻断
    llmCaller: async () => {
      throw new Error('LLM gateway timeout');
    },
  });

  const snap = await radar.pollNow();
  assert.equal(snap.mode, 'observe_only');
  assert.ok(snap.activeEvents.length >= 2, '宏观非农 + 确定性 Arbitrum 黑客降级事件均应存活');

  // 验证 AI500 标签与 Prompt 极简上下文
  const arbTags = radar.getSymbolEventTags('ARBUSDT', nowMs);
  assert.ok(arbTags.includes('🚨安全黑天鹅'));
  assert.deepEqual(radar.getSymbolEventTags('ETHUSDT', nowMs), [], '无关币种保持 0 标签噪音');

  const promptCtx = radar.buildPromptEventContext(['BTCUSDT', 'ARBUSDT'], nowMs);
  assert.ok(promptCtx !== null);
  assert.ok(promptCtx!.summaryLine.includes('非农就业'));
  assert.ok(promptCtx!.summaryLine.includes('ARB'));
  assert.ok(promptCtx!.perSymbolTag.has('ARBUSDT'));

  // 验证 Telegram 观察提醒卡片送达且防重复刷屏
  await notifier.flushForTest();
  assert.ok(sentTg.length >= 1);
  assert.ok(String(sentTg[0]!.text).includes('观察模式'));

  // 再次扫描不应重复推送同一事件
  const prevTgCount = sentTg.length;
  await radar.pollNow();
  await notifier.flushForTest();
  assert.equal(sentTg.length, prevTgCount, '同一活跃事件 6h 内绝不重复推送');

  // 关闭总开关后：AI500 标签与 Prompt 立即归零
  radar.saveSettings({
    ...snap.settings,
    enabled: false,
  });
  assert.deepEqual(radar.getActiveEvents(nowMs), []);
  assert.deepEqual(radar.getSymbolEventTags('ARBUSDT', nowMs), []);
  assert.equal(radar.buildPromptEventContext(['BTCUSDT', 'ARBUSDT'], nowMs), null);

  // 解析器直测：RSS 过滤过期/普通新闻
  const parsedRss = parseRssHeadlines(rssXml, 'cointelegraph_rss', nowMs);
  assert.equal(parsedRss.length, 1);
  const det = extractDeterministicNewsEvents(parsedRss, KNOWN_MAP, nowMs);
  assert.equal(det.length, 1);
  assert.deepEqual(det[0]!.symbols, ['ARBUSDT']);
});
