import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { Vault } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import { env } from '../env.js';
import type { MarketPort } from '../market/port.js';
import { aiModels, exchanges, positions, settings, traders } from '../store/repositories.js';
import { clearV4OpenFundingCacheForTest, warmOpenFundingHistory } from '../v4/index.js';
import {
  TelegramNotifier,
  beijingDateKeyOf,
  beijingHourOf,
  computeTelegramRetryDelayMs,
  escapeTelegramHtml,
  fmtTgHoldMinutes,
  fmtTgPrice,
  fmtTgSignedPct,
  fmtTgSignedUsd,
  formatTelegramFetchError,
  formatV4RebalanceSummary,
  isTransientTelegramDeliveryError,
  isWithinBeijingQuietHours,
  maskTelegramToken,
  readV4TelegramSnapshot,
  resolveTelegramTraderPaperState,
  TG_V4_REBALANCE_TP_LABEL,
  tgAccountTag,
  tgBotStatusIcon,
  tgCloseOutcomeMeta,
  tgDirLabel,
  tgFeeDragMeta,
  tgModeLabel,
  tgPfGradeMeta,
  tgPnlDot,
  tgProgressBar,
  tgReturnEmoji,
  tgRoeEmoji,
  tgShortBotName,
  tgShortSymbol,
  tgStopSafetyMeta,
  tgTodayMoodEmoji,
  tgV4RegimeEmoji,
  type TelegramInputRichMessage,
  type V4RebalanceSummaryNotifyInput,
} from './telegramNotifier.js';
import { flattenRichMessageText, isWithinTelegramRichLimits } from './telegramRich.js';

/** 校验 Telegram HTML 标签严格配对，杜绝 `can't parse entities` 400 报错。 */
function assertBalancedTelegramHtml(html: string): void {
  const stack: string[] = [];
  const tagRe = /<\/?(b|i|code|pre|blockquote|u|s)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const token = m[0];
    const name = m[1]!;
    if (token.startsWith('</')) {
      const top = stack.pop();
      assert.equal(top, name, `标签未配对：期望 </${top ?? 'none'}>，实际遇到 ${token}\n${html}`);
    } else {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], `存在未闭合标签：${stack.join(', ')}\n${html}`);
}

let workDir = '';
let vault: Vault;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-tg-notify-'));
  initDb(path.join(workDir, 'test.sqlite'));
  vault = new Vault(randomBytes(32));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = initDb(path.join(workDir, 'test.sqlite'));
  db.exec(
    'DELETE FROM trades; DELETE FROM positions; DELETE FROM traders; DELETE FROM exchange_accounts; DELETE FROM ai_models; DELETE FROM settings;',
  );
});

test('maskTelegramToken / escapeTelegramHtml / fmtTgPrice / 动态语义表情辅助函数边界准确', () => {
  assert.equal(maskTelegramToken('123456789:ABCDEFGH_1234'), '123456•••1234');
  assert.equal(maskTelegramToken('short'), '••••••');
  assert.equal(escapeTelegramHtml('<script>&"a"'), '&lt;script&gt;&amp;"a"');

  // 价格格式化：省略小数末尾无意义 0，绝不出现 JS 浮点长尾或常见币科学计数法
  assert.equal(fmtTgPrice(68421.5), '68421.5');
  assert.equal(fmtTgPrice(62000), '62000');
  assert.equal(fmtTgPrice(142.35), '142.35');
  assert.equal(fmtTgPrice(180.425), '180.425');
  assert.equal(fmtTgPrice(90.4), '90.4');
  assert.equal(fmtTgPrice(65.96467644846301), '65.9647');
  assert.equal(fmtTgPrice(2.15), '2.15');
  assert.equal(fmtTgPrice(0.1642), '0.1642');
  assert.equal(fmtTgPrice(0.025), '0.025');
  assert.equal(fmtTgPrice(0.0039), '0.0039');
  assert.equal(fmtTgPrice(0.00001234), '0.00001234');
  assert.equal(fmtTgPrice(0.0000000042), '0.0000000042');
  assert.equal(fmtTgPrice(null), '—');
  assert.equal(fmtTgPrice(0), '—');

  // 金额/百分比消除 -0.00 伪负号
  assert.equal(fmtTgSignedUsd(-0.0001), '$0.00');
  assert.equal(fmtTgSignedUsd(5.32), '+$5.32');
  assert.equal(fmtTgSignedUsd(-1.24), '-$1.24');
  assert.equal(fmtTgSignedPct(-0.0001), '+0.00%');
  assert.equal(tgPnlDot(1.2), '🟢');
  assert.equal(tgPnlDot(-0.5), '🔴');
  assert.equal(tgPnlDot(0), '⚪');
  assert.equal(fmtTgHoldMinutes(42), '42m');
  assert.equal(fmtTgHoldMinutes(195), '3.3h');
  assert.equal(fmtTgHoldMinutes(36 * 60), '1d 12h');
  assert.equal(tgModeLabel('ai_managed'), '智能托管');
  assert.equal(tgModeLabel('quant'), '纯量化');
  assert.equal(tgModeLabel('strategy'), '固定策略');
  assert.equal(tgAccountTag(false), '实盘');
  assert.equal(tgAccountTag(true), '模拟');
  assert.equal(tgShortSymbol('BTCUSDT'), 'BTC');
  assert.equal(tgShortSymbol('1000PEPEUSDT'), '1000PEPE');
  assert.equal(tgShortSymbol('BTCUSDC'), 'BTCUSDC');

  // 动态语义表情分层与配色差异化校验
  assert.equal(tgReturnEmoji(54.6), '🚀');
  assert.equal(tgReturnEmoji(14.2), '🔥');
  assert.equal(tgReturnEmoji(2.1), '📈');
  assert.equal(tgReturnEmoji(0.1), '⚖️');
  assert.equal(tgReturnEmoji(-3.2), '📉');
  assert.equal(tgReturnEmoji(-9.5), '🩸');

  assert.equal(tgRoeEmoji(30), '🚀');
  assert.equal(tgRoeEmoji(15), '🔥');
  assert.equal(tgRoeEmoji(3), '🟢');
  assert.equal(tgRoeEmoji(0), '⚪');
  assert.equal(tgRoeEmoji(-5), '🟠');
  assert.equal(tgRoeEmoji(-14), '🔴');

  assert.equal(tgDirLabel(true), '▲ 做多');
  assert.equal(tgDirLabel(false), '▼ 做空');

  assert.deepEqual(tgStopSafetyMeta({ lockStatus: 'missing', slDistPct: null }), { emoji: '🚨', label: '未设止损' });
  assert.deepEqual(tgStopSafetyMeta({ lockStatus: 'profit', slDistPct: 0.7 }), { emoji: '🔐', label: '已锁盈' });
  assert.deepEqual(tgStopSafetyMeta({ lockStatus: 'breakeven', slDistPct: 1.0 }), { emoji: '🛡️', label: '已保本' });
  assert.deepEqual(tgStopSafetyMeta({ lockStatus: 'none', slDistPct: 0.8 }), { emoji: '⚠️', label: '逼近止损' });
  assert.deepEqual(tgStopSafetyMeta({ lockStatus: 'none', slDistPct: 2.2 }), { emoji: '🟡', label: '警戒' });
  assert.deepEqual(tgStopSafetyMeta({ lockStatus: 'none', slDistPct: 4.5 }), { emoji: '✅', label: '缓冲' });

  assert.deepEqual(tgCloseOutcomeMeta('take_profit', 5.3), { emoji: '🎯', label: '止盈命中' });
  assert.deepEqual(tgCloseOutcomeMeta('stop_loss', 1.6), { emoji: '🏆', label: '锁盈落袋' });
  assert.deepEqual(tgCloseOutcomeMeta('stop_loss', -0.08), { emoji: '🛡️', label: '保本撤退' });
  assert.deepEqual(tgCloseOutcomeMeta('stop_loss', -2.4), { emoji: '🧯', label: '止损止血' });
  assert.deepEqual(tgCloseOutcomeMeta('partial_tp', 2.1), { emoji: '✂️', label: '分批落袋' });

  assert.equal(tgFeeDragMeta(9.3).emoji, '💎');
  assert.equal(tgFeeDragMeta(22).emoji, '🟡');
  assert.equal(tgFeeDragMeta(38).emoji, '💸');

  assert.equal(tgPfGradeMeta(2.4, 20).emoji, '🏆');
  assert.equal(tgPfGradeMeta(1.3, 20).emoji, '✨');
  assert.equal(tgPfGradeMeta(1.05, 20).emoji, '⚖️');
  assert.equal(tgPfGradeMeta(0.7, 20).emoji, '🩹');

  assert.equal(tgBotStatusIcon('running', true, true), '⚡');
  assert.equal(tgBotStatusIcon('running', true, false), '🧪');
  assert.equal(tgBotStatusIcon('starting', false, true), '⏳');
  assert.equal(tgBotStatusIcon('error', false, true), '🚨');
  assert.equal(tgBotStatusIcon('stopped', false, true), '💤');

  assert.equal(tgTodayMoodEmoji(3.2, 1, 0), '💰');
  assert.equal(tgTodayMoodEmoji(-1.5, 1, 0), '🌧️');
  assert.equal(tgTodayMoodEmoji(0, 0, 2), '🎯');
  assert.equal(tgTodayMoodEmoji(0, 0, 0), '☕');

  assert.equal(tgProgressBar(60, 10), '▰▰▰▰▰▰▱▱▱▱');
  assert.equal(tgShortBotName('纯量化对照 · 进取'), '纯量化对照');
  assert.equal(tgShortBotName('印钞机'), '印钞机');

  // 2026-12-04 00:30 Beijing = 2026-12-03 16:30 UTC
  const bj0030 = Date.parse('2026-12-03T16:30:00.000Z');
  assert.equal(beijingHourOf(bj0030), 0);
  assert.equal(beijingDateKeyOf(bj0030), '2026-12-04');
  assert.equal(isWithinBeijingQuietHours(bj0030, 23, 8), true);

  // 2026-12-04 10:00 Beijing = 2026-12-04 02:00 UTC
  const bj1000 = Date.parse('2026-12-04T02:00:00.000Z');
  assert.equal(isWithinBeijingQuietHours(bj1000, 23, 8), false);
});

test('TelegramNotifier 加密保存 Token、不回显明文、支持留空保旧并能走 mock 发送与告警去重', async () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });

  const saved = notifier.saveSettings({
    enabled: true,
    botToken: '123456789:TEST_SECRET_TOKEN_XYZ',
    chatId: '987654321',
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });

  assert.equal(saved.enabled, true);
  assert.equal(saved.hasBotToken, true);
  assert.equal(saved.botTokenMasked, '123456•••_XYZ');
  assert.ok(!saved.botTokenMasked.includes('TEST_SECRET'));

  // 库内保存的是密文，不包含明文 token
  const rawDb = settings.get('telegram_notify_config') ?? '';
  assert.ok(!rawDb.includes('TEST_SECRET_TOKEN_XYZ'), '库内绝不能出现明文 Token');

  // 再次保存留空 botToken 时保留旧 Token
  const updated = notifier.saveSettings({
    enabled: true,
    botToken: '',
    chatId: '987654321',
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 9,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });
  assert.equal(updated.hasBotToken, true);
  assert.equal(updated.dailyReportHourBeijing, 9);

  const testRes = await notifier.sendTestMessage();
  assert.equal(testRes.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body.chat_id, '987654321');
  assert.ok(sent[0]!.url.endsWith('/sendRichMessage'), '测试消息应优先走原生 sendRichMessage');
  assert.ok(
    flattenRichMessageText(sent[0]!.body.rich_message as TelegramInputRichMessage).includes('AutoQuant 已连接'),
  );

  // 同一 dedupKey 的高危告警 5 分钟内只发 1 次（保持经典 HTML 保障锁屏推送）
  const now = Date.parse('2026-12-04T04:00:00.000Z');
  assert.equal(notifier.notifyCriticalAlert('cb:21', '触发单日亏损熔断', '亏损超 12%', now), true);
  assert.equal(notifier.notifyCriticalAlert('cb:21', '触发单日亏损熔断', '亏损超 12%', now + 30_000), false);
  await notifier.flushForTest();
  assert.equal(sent.length, 2);
  assert.ok(sent[1]!.url.endsWith('/sendMessage'));
  assertBalancedTelegramHtml(String(sent[1]!.body.text));
  // 下拉通知优化：标题行与告警详情之间不留空行，保证 2 行锁屏预览直显原因
  assert.ok(!String(sent[1]!.body.text).includes('\n\n'));
});

test('TelegramNotifier 开仓与早报走原生 sendRichMessage 且首两行适配下拉通知，平仓保留海报', async () => {
  const sent: Array<{ method: string; text: string; markupJson: string; isHtml: boolean }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (url, init) => {
      const method = url.split('/').pop() ?? '';
      if (init?.body instanceof Uint8Array) {
        const raw = Buffer.from(init.body).toString('utf8');
        const capMatch = /name="caption"\r\n\r\n([\s\S]*?)\r\n------AQTelegram/.exec(raw);
        const mkMatch = /name="reply_markup"\r\n\r\n([\s\S]*?)\r\n------AQTelegram/.exec(raw);
        sent.push({
          method,
          text: capMatch?.[1] ?? '',
          markupJson: mkMatch?.[1] ?? '',
          isHtml: true,
        });
      } else {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          text?: string;
          rich_message?: TelegramInputRichMessage;
          reply_markup?: unknown;
        };
        const isRich = Boolean(body.rich_message);
        sent.push({
          method,
          text: isRich ? flattenRichMessageText(body.rich_message!) : String(body.text ?? ''),
          markupJson: body.reply_markup ? JSON.stringify(body.reply_markup) : '',
          isHtml: !isRich,
        });
      }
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

  // 准备已开启 TG 开关的测试机器人（按需订阅新机制）
  const model = aiModels.create({
    provider: 'openai',
    label: 'm',
    model: 'gpt-4o',
    baseUrl: '',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 2,
  });
  const liveTrader = traders.create({
    name: '印钞机',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 40,
    dryRun: false,
    mode: 'ai_managed',
    telegramEnabled: true,
  });
  const paperTrader = traders.create({
    name: '纯量化对照 · 进取',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    dryRun: true,
    mode: 'quant',
    telegramEnabled: true,
  });
  traders.setStatus(liveTrader.id, 'running');
  traders.setStatus(paperTrader.id, 'running');

  // 1. 开仓通知：走极速 sendMessage 动态文字卡，带精确 focus:pos:<id> 回调
  assert.equal(
    notifier.notifyPositionOpen({
      traderId: liveTrader.id,
      traderName: '印钞机 <A&B>',
      dryRun: false,
      symbol: 'SOLUSDT',
      side: 'short',
      leverage: 15,
      entryPrice: 65.96467644846301,
      notionalUsd: 185.4,
      stopLoss: 67.2839,
      takeProfit: 60.0,
      equity: 42.85,
    }),
    true,
  );

  // 2. 平仓通知：保留单焦点战报海报 + 动态语义标题（🎯 止盈命中）
  assert.equal(
    notifier.notifyTradeClosed({
      traderId: liveTrader.id,
      traderName: '印钞机',
      dryRun: false,
      symbol: 'BTCUSDT',
      side: 'short',
      leverage: 17,
      netPnl: 5.32,
      fee: 0.185,
      closeReason: 'take_profit',
      holdMinutes: 192,
      equity: 48.17,
    }),
    true,
  );

  // 3. 入金校准通知
  assert.equal(
    notifier.notifyFundTransfer({
      traderId: liveTrader.id,
      traderName: '印钞机',
      netTransfer: 60,
      previousHwm: 42.85,
      nextHwm: 102.85,
      equity: 102.85,
    }),
    true,
  );

  // 4. 每日早报：走极速 sendMessage，聚焦主机器人并附按需简报图按钮
  const bj0900 = Date.parse('2026-12-05T01:00:00.000Z');
  assert.equal(await notifier.maybeSendDailyReport(bj0900), true);
  await notifier.flushForTest();

  assert.equal(sent.length, 4);
  for (const msg of sent) {
    if (msg.isHtml) {
      assertBalancedTelegramHtml(msg.text);
      assert.ok(!msg.text.includes('<i>'), '消息不得包含丑陋斜体中文标签');
    }
  }

  // 开仓校验（原生 sendRichMessage，直接展示占用保证金，且首 2 行锁屏下拉通知包含全部核心数字）
  assert.equal(sent[0]!.method, 'sendRichMessage', '开仓推送应优先走原生富卡片');
  const openLines = sent[0]!.text.split('\n');
  assert.ok(openLines[0]!.includes('📉 开空 SOL 15x') && openLines[0]!.includes('保证金 $12.36'));
  assert.ok(
    openLines[1]!.includes('印钞机 <A&B>(实盘)') &&
      openLines[1]!.includes('价 65.9647') &&
      openLines[1]!.includes('损 67.2839') &&
      openLines[1]!.includes('盈 60 (4.5R)') &&
      openLines[1]!.includes('权 $42.85'),
    '开仓第 2 行下拉通知摘要应囊括机器人、开仓价、止损、止盈、盈亏比与权益',
  );
  assert.ok(!sent[0]!.text.includes('$185'), '开仓推送不得直接裸展示名义价值 $185');
  assert.ok(!sent[0]!.text.includes('65.96467644846301'));
  assert.ok(sent[0]!.text.includes('✨ 4.5R'), '高盈亏比应触发 ✨ 动态标注');
  assert.ok(sent[0]!.markupJson.includes(`focus:pos:${liveTrader.id}`), '开仓按钮应精准跳转该机器人持仓');
  assert.ok(sent[0]!.markupJson.includes('"style":"primary"'), '主跳转按钮应带原生 primary 着色');

  // 平仓校验（动态语义结果标题 + 下拉第 2 行含手续费与权益 + 精确跳转回调）
  assert.ok(sent[1]!.text.includes('🎯 <b>止盈命中 +$5.32</b>'), '平仓首行应按平仓原因动态显示语义标题');
  assert.ok(sent[1]!.text.includes('BTC ▼ 做空 17x'));
  assert.ok(
    sent[1]!.text.includes('费 $0.18') && sent[1]!.text.includes('$48.17'),
    `平仓下拉第 2 行应含手续费与权益，实际：${sent[1]!.text}`,
  );
  assert.ok(sent[1]!.markupJson.includes(`focus:trades:${liveTrader.id}`));

  // 入金校验（原生 sendRichMessage + 下拉第 2 行直显余额与水位）
  assert.equal(sent[2]!.method, 'sendRichMessage');
  assert.ok(sent[2]!.text.includes('📥 入金 +$60.00'));
  assert.ok(sent[2]!.text.includes('$42.85') && sent[2]!.text.includes('$102.85'));

  // 早报校验（原生 sendRichMessage + 下拉首两行直显主机器人昨日盈亏与净值 + 按需简报图与赛马入口）
  assert.equal(sent[3]!.method, 'sendRichMessage', '每日早报应优先走原生富卡片');
  const repLines = sent[3]!.text.split('\n');
  assert.ok(repLines[0]!.includes('每日早报') && repLines[0]!.includes('印钞机'));
  assert.ok(repLines[1]!.includes('净值 $40.00') && repLines[1]!.includes('另1机运行'));
  assert.ok(!sent[3]!.text.includes('ai_managed'), '早报不得输出原始机器码 ai_managed');
  assert.ok(!sent[3]!.text.includes('· quant'), '早报不得输出原始机器码 quant');
  assert.ok(sent[3]!.markupJson.includes(`chart:rep:${liveTrader.id}`), '早报应附带按需简报图按钮');
  assert.ok(sent[3]!.markupJson.includes('nav:race'), '多机早报应附带赛马快捷入口');

  // P1-5 回归：超 4096 字符告警自动退回纯文本安全截断，绝不触发 HTTP 400 整条丢失
  sent.length = 0;
  notifier.notifyCriticalAlert('long-alert-test', '超长日志测试', 'X'.repeat(5000));
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.length <= 4096, `超长消息必须截断在 4096 字符内，实际 ${sent[0]!.text.length}`);
  assert.ok(sent[0]!.text.includes('已自动截断'));
});

test('TelegramNotifier 平仓海报图片上传失败时自动无损降级为文字消息，绝不丢失通知', async () => {
  const methods: string[] = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (url) => {
      const method = url.split('/').pop() ?? '';
      methods.push(method);
      if (method === 'sendPhoto') {
        return { ok: false, status: 502, text: async () => '{"ok":false,"description":"Bad Gateway"}' };
      }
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

  notifier.notifyTradeClosed({
    traderName: '印钞机',
    dryRun: false,
    symbol: 'TRXUSDT',
    side: 'short',
    leverage: 10,
    netPnl: 1.76,
    fee: 0.04,
    closeReason: 'take_profit',
    holdMinutes: 90,
    equity: 63.71,
  });
  await notifier.flushForTest();
  assert.ok(methods.includes('sendMessage'), 'sendPhoto 失败后必须自动降级走 sendMessage');
});

test('TelegramNotifier sendRichMessage 返回 400 自动无损降级为经典 HTML，style 被拒自动剥离重试', async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (url, init) => {
      const method = url.split('/').pop() ?? '';
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ method, body });
      if (method === 'sendRichMessage') {
        return {
          ok: false,
          status: 400,
          text: async () => '{"ok":false,"description":"Bad Request: invalid rich_message"}',
        };
      }
      if (method === 'sendMessage' && JSON.stringify(body.reply_markup ?? '').includes('"style"')) {
        return {
          ok: false,
          status: 400,
          text: async () => '{"ok":false,"description":"Bad Request: can\'t parse inline keyboard button style"}',
        };
      }
      if (method === 'editMessageText' && body.rich_message) {
        return {
          ok: false,
          status: 400,
          text: async () => '{"ok":false,"description":"Bad Request: unsupported rich_message"}',
        };
      }
      return { ok: true, status: 200, text: async () => '{"ok":true,"result":{}}' };
    },
  });

  const rich: TelegramInputRichMessage = { blocks: [{ type: 'paragraph', text: 'hello' }] };
  const styledMarkup = {
    inline_keyboard: [[{ text: '看持仓', callback_data: 'tab:positions', style: 'primary' as const }]],
  };

  const sendRes = await notifier.sendInteractiveMessage(
    '123:TOKEN',
    '10001',
    '<b>经典回退</b>',
    styledMarkup,
    rich,
  );
  assert.equal(sendRes.ok, true);
  assert.deepEqual(
    calls.map((c) => c.method),
    ['sendRichMessage', 'sendMessage', 'sendMessage'],
  );
  assert.ok(!JSON.stringify(calls[2]!.body.reply_markup).includes('"style"'), '重试 sendMessage 应已剥离 style');

  // editInteractiveMessage 遇 rich 400 自动回退经典 HTML 编辑
  calls.length = 0;
  const editRes = await notifier.editInteractiveMessage(
    '123:TOKEN',
    '10001',
    77,
    '<b>经典编辑</b>',
    styledMarkup,
    rich,
  );
  assert.equal(editRes.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(Boolean(calls[0]!.body.rich_message));
  assert.equal(calls[1]!.body.text, '<b>经典编辑</b>');

  // editInteractiveMessage 遇 message is not modified 视为成功不重试
  const notModNotifier = new TelegramNotifier(vault, {
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () => '{"ok":false,"description":"Bad Request: message is not modified"}',
    }),
  });
  const nm = await notModNotifier.editInteractiveMessage('123:TOKEN', '10001', 77, '<b>同内容</b>', undefined, rich);
  assert.deepEqual(nm, { ok: true, notModified: true });
});

test('TelegramNotifier 按机器人 telegramEnabled 开关按需推送：关闭静默不污染告警去重，开启立即放行含动量狙击播报', async () => {
  const sent: Array<{ method: string; text: string }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (url, init) => {
      const method = url.split('/').pop() ?? '';
      if (init?.body instanceof Uint8Array) {
        const raw = Buffer.from(init.body).toString('utf8');
        const capMatch = /name="caption"\r\n\r\n([\s\S]*?)\r\n------AQTelegram/.exec(raw);
        sent.push({ method, text: capMatch?.[1] ?? '' });
      } else {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          text?: string;
          rich_message?: TelegramInputRichMessage;
        };
        sent.push({
          method,
          text: body.rich_message ? flattenRichMessageText(body.rich_message) : String(body.text ?? ''),
        });
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });

  notifier.saveSettings({
    enabled: true,
    botToken: '123456789:OPTIN_SECRET_XYZ',
    chatId: '987654321',
    liveOnly: true, // 即便历史配置残留 liveOnly=true，新架构严格以机器人级 telegramEnabled 为准
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });

  const model = aiModels.create({
    provider: 'openai',
    label: 'm',
    model: 'gpt-4o',
    baseUrl: '',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 2,
  });
  const mutedBot = traders.create({
    name: '静默测试机',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    dryRun: true,
    mode: 'portfolio_quant',
    telegramEnabled: false,
  });
  const sniperBot = traders.create({
    name: '动量狙击 · DS4.1 Flash',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 60,
    initialEquity: 300,
    paperStartingBalance: 300,
    dryRun: true,
    mode: 'momentum_sniper',
    telegramEnabled: true,
  });
  traders.setStatus(mutedBot.id, 'running');
  traders.setStatus(sniperBot.id, 'running');

  const now = Date.parse('2026-12-07T02:00:00.000Z'); // 北京时间 10:00

  // 1) 未开启 TG 开关的机器人全部被静默拦截，且不污染告警去重表
  assert.equal(
    notifier.notifyPositionOpen({
      traderId: mutedBot.id,
      traderName: mutedBot.name,
      dryRun: true,
      symbol: 'ETHUSDT',
      side: 'long',
      leverage: 3,
      entryPrice: 1500,
      notionalUsd: 30,
      stopLoss: 1450,
      takeProfit: 1600,
      equity: 100,
    }),
    false,
  );
  assert.equal(
    notifier.notifyTradeClosed({
      traderId: mutedBot.id,
      traderName: mutedBot.name,
      dryRun: true,
      symbol: 'ETHUSDT',
      side: 'long',
      leverage: 3,
      netPnl: -0.5,
      fee: 0.02,
      closeReason: 'stop_loss',
      holdMinutes: 30,
      equity: 99.5,
    }),
    false,
  );
  assert.equal(
    notifier.notifyCriticalAlert('breaker:shared', '静默机熔断', '回撤超限', now, {
      traderId: mutedBot.id,
      dryRun: true,
    }),
    false,
  );
  assert.equal(
    notifier.notifyFundTransfer({
      traderId: mutedBot.id,
      traderName: mutedBot.name,
      dryRun: true,
      netTransfer: 50,
      previousHwm: 100,
      nextHwm: 150,
      equity: 150,
    }),
    false,
  );
  await notifier.flushForTest();
  assert.equal(sent.length, 0, '关闭 TG 开关的机器人主动推送应全部被静默');

  // 2) 开启 TG 开关的模拟盘机器人（含动量狙击整点播报）全部正常放行，且同 dedupKey 告警不受静默机污染
  assert.equal(
    notifier.notifyCriticalAlert('breaker:shared', '狙击机告警', '测试穿透', now + 10_000, {
      traderId: sniperBot.id,
      dryRun: true,
    }),
    true,
  );
  assert.equal(
    notifier.notifyPositionOpen({
      traderId: sniperBot.id,
      traderName: sniperBot.name,
      dryRun: true,
      symbol: 'BTCUSDT',
      side: 'long',
      leverage: 6,
      entryPrice: 90000,
      notionalUsd: 180,
      stopLoss: 88000,
      takeProfit: 96000,
      equity: 300,
    }),
    true,
  );
  assert.equal(
    notifier.notifySniperUpdate(
      {
        traderId: sniperBot.id,
        traderName: sniperBot.name,
        dryRun: true,
        trigger: 'hourly_heartbeat',
        profileLabel: '平衡 · V2原版',
        cooldownActive: false,
        equityUsd: 300,
        openCount: 0,
        pendingCount: 0,
        heatPct: 0,
        maxHeatPct: 12,
        btcPrice: 89500,
        btcChg1hPct: 0.42,
        reportText: '整点播报：系统健康，权益 300.00 U，BTC 横盘整理，当前空仓等待 A+ 信号。',
      },
      now + 20_000,
    ),
    true,
  );
  await notifier.flushForTest();
  assert.equal(sent.length, 3);
  assert.ok(sent[2]!.text.includes('整点播报'));
  assert.ok(sent[2]!.text.includes('300.00'));

  // 3) 每日早报只包含开启 TG 开关的机器人，彻底屏蔽静默机
  sent.length = 0;
  assert.equal(await notifier.maybeSendDailyReport(now), true);
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes('动量狙击 · DS4.1 Flash'));
  assert.ok(!sent[0]!.text.includes('静默测试机'), '每日早报不得混入未开启 TG 开关的机器人');

  // 4) 全部机器人关闭 TG 开关后，事件雷达与每日早报均保持完全静默
  traders.setTelegramEnabled(sniperBot.id, false);
  assert.equal(
    notifier.notifyMarketEvent(
      {
        id: 'ev-delist-1',
        category: 'exchange_delist',
        severity: 'critical',
        scope: 'symbol',
        symbols: ['XYZUSDT'],
        tag: '⚠下架风险',
        title: '某合约下架公告',
        detail: '官方公告下架提醒',
        source: 'binance_cms',
        evidenceTitle: 'Binance Futures Will Delist XYZUSDT',
        evidenceUrl: null,
        verifiedBy: 'deterministic',
        eventAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
        detectedAt: new Date(now).toISOString(),
      },
      now,
    ),
    false,
  );
});

test('TelegramNotifier 瞬态网络闪断与 429 自动退避重试补发，4xx 确定性错误不盲目重试', async () => {
  // 1) 瞬态判定与退避纯函数边界
  assert.equal(isTransientTelegramDeliveryError(0), true);
  assert.equal(isTransientTelegramDeliveryError(undefined), true);
  assert.equal(isTransientTelegramDeliveryError(408), true);
  assert.equal(isTransientTelegramDeliveryError(429), true);
  assert.equal(isTransientTelegramDeliveryError(502), true);
  assert.equal(isTransientTelegramDeliveryError(503), true);
  assert.equal(isTransientTelegramDeliveryError(400), false);
  assert.equal(isTransientTelegramDeliveryError(401), false);
  assert.equal(isTransientTelegramDeliveryError(403), false);
  assert.equal(isTransientTelegramDeliveryError(404), false);
  assert.equal(computeTelegramRetryDelayMs(1500), 1500);
  assert.equal(computeTelegramRetryDelayMs(1500, 3), 3000);
  assert.equal(computeTelegramRetryDelayMs(1500, 120), 30000);

  // 1b) 展开 fetch failed 背后的 AggregateError 真实根因
  const v4Err = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', address: '149.154.166.110', port: 443 });
  const v6Err = Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH', address: '2001:67c:4e8:f004::9', port: 443 });
  const aggCause = new AggregateError([v4Err, v6Err], '');
  const fetchErr = new TypeError('fetch failed', { cause: aggCause });
  const formatted = formatTelegramFetchError(fetchErr);
  assert.ok(formatted.includes('ETIMEDOUT 149.154.166.110:443') && formatted.includes('ENETUNREACH'));
  assert.equal(formatTelegramFetchError(new Error('plain timeout')), 'plain timeout');

  // 2) 复现平仓通知先 sendPhoto fetch failed、首次文字回退也 fetch failed，经退避重试后最终送达
  const attempts: string[] = [];
  const sleeps: number[] = [];
  let callIndex = 0;
  const notifier = new TelegramNotifier(vault, {
    retryDelaysMs: [1500, 4000, 10000],
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async (url) => {
      const method = url.split('/').pop() ?? '';
      attempts.push(method);
      callIndex += 1;
      // 前 3 次均抛网络闪断（1: sendPhoto, 2: 首次 sendMessage 回退, 3: 第 1 次重试）
      if (callIndex <= 3) {
        throw new Error('fetch failed');
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  notifier.saveSettings({
    enabled: true,
    botToken: '123456789:RETRY_TEST_SECRET',
    chatId: '987654321',
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });

  const retryModel = aiModels.create({
    provider: 'openai',
    label: 'm',
    model: 'gpt-4o',
    baseUrl: '',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 2,
  });
  const retryBot = traders.create({
    name: '印钞机',
    exchangeAccountId: null,
    aiModelId: retryModel.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 60,
    dryRun: false,
    mode: 'ai_managed',
    telegramEnabled: true,
  });

  assert.equal(
    notifier.notifyTradeClosed({
      traderId: retryBot.id,
      traderName: '印钞机',
      dryRun: false,
      symbol: 'WLFIUSDT',
      side: 'short',
      leverage: 10,
      netPnl: -2.05,
      fee: 0.08,
      closeReason: 'stop_loss',
      holdMinutes: 117,
      equity: 60.22,
    }),
    true,
  );
  await notifier.flushForTest();
  assert.deepEqual(attempts, ['sendPhoto', 'sendMessage', 'sendMessage', 'sendMessage']);
  assert.deepEqual(sleeps, [1500, 4000]);
  assert.equal(notifier.getSettings().lastError, null);
  assert.ok(notifier.getSettings().lastSentAt !== null);

  // 3) 429 Too Many Requests 尊重 parameters.retry_after 后重试成功
  attempts.length = 0;
  sleeps.length = 0;
  let rateCalls = 0;
  const rateNotifier = new TelegramNotifier(vault, {
    retryDelaysMs: [1500, 4000],
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async (url) => {
      const method = url.split('/').pop() ?? '';
      attempts.push(method);
      rateCalls += 1;
      if (rateCalls === 1) {
        return {
          ok: false,
          status: 429,
          text: async () => '{"ok":false,"description":"Too Many Requests","parameters":{"retry_after":3}}',
        };
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  assert.equal(rateNotifier.notifyCriticalAlert('retry-429', '限流恢复测试', '测试 429 退避'), true);
  await rateNotifier.flushForTest();
  assert.deepEqual(attempts, ['sendMessage', 'sendMessage']);
  assert.deepEqual(sleeps, [3000]);
  assert.equal(rateNotifier.getSettings().lastError, null);

  // 4) 403 Forbidden 等确定性错误立即结束，不浪费退避重试
  attempts.length = 0;
  sleeps.length = 0;
  const authFailNotifier = new TelegramNotifier(vault, {
    retryDelaysMs: [1500, 4000, 10000],
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async (url) => {
      attempts.push(url.split('/').pop() ?? '');
      return {
        ok: false,
        status: 403,
        text: async () => '{"ok":false,"description":"Forbidden: bot was blocked by the user"}',
      };
    },
  });
  assert.equal(authFailNotifier.notifyCriticalAlert('fail-403', '权限拒绝测试', '403 不重试'), true);
  await authFailNotifier.flushForTest();
  assert.deepEqual(attempts, ['sendMessage']);
  assert.deepEqual(sleeps, []);
  assert.ok((authFailNotifier.getSettings().lastError ?? '').includes('403'));
});

test('notifyV4RebalanceSummary 输出保证金优先单卡汇总、零 PNG、零 #id 且严格遵循开关与免打扰', async () => {
  assert.equal(TG_V4_REBALANCE_TP_LABEL, '再平衡落袋');
  assert.equal(tgV4RegimeEmoji('高波防御', false), '🛡️');
  assert.equal(tgV4RegimeEmoji('强趋势驱动', true), '🛡️');
  assert.equal(tgV4RegimeEmoji('强趋势驱动', false), '🚀');
  assert.equal(tgV4RegimeEmoji('震荡套利收息', false), '🌾');
  assert.equal(tgV4RegimeEmoji('均衡复合增长', false), '⚖️');

  // 防止 V4 组合例行 6-12 币换仓触发逐腿开平仓通知风暴与 PNG 渲染尖峰，统一收敛为 1 张纯文本/富卡片汇总
  const sampleInput: V4RebalanceSummaryNotifyInput = {
    traderId: 42,
    traderName: 'V4 旗舰组合 <A&B>',
    dryRun: true,
    profileLabel: '智能动态 · 旗舰',
    cycleNumber: 18,
    equityUsd: 1052.456,
    grossLeverage: 1.854,
    maxGrossLeverage: 2.2,
    netExposurePct: 14.256,
    regimeLabel: '震荡套利收息',
    postureSummary: '行情震荡且资金费分化，自动侧重套利收息',
    realizedVolPct: 34.52,
    targetVolPct: 40,
    drawdownBrakeLabel: '轻度减速',
    drawdownBrakeScale: 0.75,
    sleevesRefreshed: ['资金费', '趋势', '动量'],
    openCount: 2,
    addCount: 1,
    reduceCount: 1,
    closeCount: 1,
    holdCount: 6,
    makerFillRatePct: 78.5,
    estimatedFeeSavedUsd: 1.423,
    openAccruedFundingUsd: 3.854,
    netOffsetTotalUsd: 180.5,
    topChanges: [
      { symbol: 'BTCUSDT', actionLabel: '新开多', marginUsd: 95.5, sleeveTag: '趋势' },
      { symbol: 'ETHUSDT', actionLabel: '加多', marginUsd: 62.25, sleeveTag: '多引擎共振' },
      { symbol: 'SOLUSDT', actionLabel: '新开空', marginUsd: 48.0, sleeveTag: '资金费' },
      { symbol: 'DOGEUSDT', actionLabel: '减空', marginUsd: 31.1, sleeveTag: '动量' },
      { symbol: 'XRPUSDT', actionLabel: '清仓空', marginUsd: 24.4, sleeveTag: '资金费' },
      { symbol: 'ADAUSDT', actionLabel: '新开多', marginUsd: 15.0, sleeveTag: '动量' },
    ],
  };

  const nowMs = Date.parse('2026-12-29T02:00:00.000Z'); // 北京时间 10:00（非免打扰）
  const pillsCard = formatV4RebalanceSummary(sampleInput, nowMs, 'pills');
  const barCard = formatV4RebalanceSummary(sampleInput, nowMs, 'bar');

  assertBalancedTelegramHtml(pillsCard.text);
  assert.equal(isWithinTelegramRichLimits(pillsCard.richMessage), true);
  assert.equal(isWithinTelegramRichLimits(barCard.richMessage), true);
  assert.ok(!JSON.stringify(pillsCard.richMessage).includes('"type":"marked"'));
  assert.ok(!JSON.stringify(barCard.richMessage).includes('"type":"marked"'));

  const flatPills = flattenRichMessageText(pillsCard.richMessage);
  for (const rendered of [pillsCard.text, flatPills]) {
    assert.ok(rendered.includes('[模拟]'), '必须显式标注 [模拟] 徽章');
    assert.ok(!rendered.includes('#42'), '绝不能泄露内部机器人编号 #42');
    assert.ok(rendered.includes('智能动态 · 旗舰'));
    assert.ok(rendered.includes('震荡套利收息') && rendered.includes('自动侧重套利收息'));
    assert.ok(rendered.includes('34.52%') && rendered.includes('40.00%'), '波动率应保留 2 位小数');
    assert.ok(rendered.includes('轻度减速 75%'), '回撤制动状态应清晰展示');
    assert.ok(rendered.includes('1.85x') && rendered.includes('2.20x') && rendered.includes('+14.26%'));
    assert.ok(rendered.includes('资金费 + 趋势 + 动量'));
    assert.ok(rendered.includes('新开 2') && rendered.includes('清仓 1') && rendered.includes('持有 6'));
    assert.ok(rendered.includes('挂单率 78.50%') && rendered.includes('省费 $1.42') && rendered.includes('轧差免换手 $180.50'));
    assert.ok(rendered.includes('+$3.85'), '持仓未结资金费应保留 2 位小数并带正负号');
    assert.ok(rendered.includes('$1052.46'), '账户权益应保留 2 位小数');
    assert.ok(rendered.includes('占用保证金') && rendered.includes('$95.50') && rendered.includes('多引擎共振'));
    assert.ok(!rendered.includes('ADA'), 'Top-5 变动应严格截断至前 5 项，不包含第 6 项 ADA');
    assert.ok(rendered.includes('另有 1 项变动'));
  }
  assert.ok(flatPills.includes('V4 旗舰组合 <A&B>'), '富卡片应原样展示完整 traderName');
  assert.ok(pillsCard.text.includes('V4 旗舰组合 &lt;A&amp;B&gt;'), 'HTML 回退文本必须正确转义尖括号与 &');

  // 验证 HTML 主卡片内各行前导 emoji 互不重复，杜绝视觉刷屏
  const cardMatch = /<blockquote>([\s\S]*?)<\/blockquote>/.exec(pillsCard.text);
  assert.ok(cardMatch);
  const leadingIcons = cardMatch[1]!
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean);
  assert.equal(new Set(leadingIcons).size, leadingIcons.length, `卡片内各行 emoji 不得重复：${leadingIcons.join(', ')}`);

  // 验证实盘 [实盘] 徽章与通道守卫（liveOnly / events.fills / quietHours / 零 PNG sendPhoto）
  const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (url, init) => {
      const method = url.split('/').pop() ?? '';
      sent.push({
        method,
        body: init?.body instanceof Uint8Array ? {} : (JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>),
      });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  notifier.saveSettings({
    enabled: true,
    botToken: '123456789:V4_REBAL_TEST_SECRET',
    chatId: '987654321',
    liveOnly: true,
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: true,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });

  const rebalModel = aiModels.create({
    provider: 'openai',
    label: 'm-rebal',
    model: 'gpt-4o',
    baseUrl: '',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 2,
  });
  const rebalBot = traders.create({
    name: 'V4 旗舰组合 <A&B>',
    exchangeAccountId: null,
    aiModelId: rebalModel.id,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    dryRun: false,
    mode: 'portfolio_quant',
    telegramEnabled: false,
  });
  const rebalInput = { ...sampleInput, traderId: rebalBot.id };

  // 1) 未开启机器人级 TG 开关时拦截调仓汇总
  assert.equal(notifier.notifyV4RebalanceSummary(rebalInput, nowMs), false);
  traders.setTelegramEnabled(rebalBot.id, true);
  // 2) 免打扰时段（北京时间 00:30）拦截非危急调仓汇总
  const bj0030 = Date.parse('2026-12-28T16:30:00.000Z');
  assert.equal(notifier.notifyV4RebalanceSummary({ ...rebalInput, dryRun: false }, bj0030), false);
  // 3) 非免打扰调仓汇总正常发出，走 sendRichMessage（绝不发 sendPhoto），并携带 focus 回调
  assert.equal(notifier.notifyV4RebalanceSummary({ ...rebalInput, dryRun: false }, nowMs), true);
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.method, 'sendRichMessage', 'V4 调仓汇总必须零 PNG 走文字/富卡片通道');
  assert.ok(
    flattenRichMessageText(sent[0]!.body.rich_message as TelegramInputRichMessage).includes('[实盘]'),
  );
  assert.ok(JSON.stringify(sent[0]!.body.reply_markup).includes(`focus:pos:${rebalBot.id}`));
  assert.ok(JSON.stringify(sent[0]!.body.reply_markup).includes(`focus:ov:${rebalBot.id}`));

  // 4) events.fills=false 时不推送
  notifier.saveSettings({
    enabled: true,
    chatId: '987654321',
    liveOnly: false,
    events: { fills: false, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });
  assert.equal(notifier.notifyV4RebalanceSummary(rebalInput, nowMs), false);

  // 5) 每日早报聚焦 V4 组合量化机器人时附带 V4.5 档位、市场姿态、三引擎、回撤制动与未结资金费
  const v4Bot = traders.create({
    name: 'V4 早报测试组合',
    exchangeAccountId: null,
    aiModelId: rebalModel.id,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    dryRun: false,
    mode: 'portfolio_quant',
    telegramEnabled: true,
  });
  traders.setTelegramEnabled(rebalBot.id, false);
  traders.setAgentConfig(v4Bot.id, JSON.stringify({ managedRiskProfile: 'adaptive' }));
  traders.setStatus(v4Bot.id, 'running');
  settings.set(
    `v4_portfolio_state:${v4Bot.id}`,
    JSON.stringify({
      version: 2,
      lastAppliedProfile: 'adaptive',
      cachedTrendWeights: { BTCUSDT: 0.3 },
      cachedCarryWeights: { ETHUSDT: 0.2, DOGEUSDT: -0.2 },
      cachedCsmomWeights: { SOLUSDT: 0.15 },
      regimeSnapshot: { regime: 'trending', regimeLabel: '强趋势驱动' },
      drawdownState: { brakeState: 'caution', brakeScale: 0.75, brakeLabel: '轻度减速' },
      openAccruedFundingUsd: 2.45,
    }),
  );
  sent.length = 0;
  notifier.saveSettings({
    enabled: true,
    chatId: '987654321',
    liveOnly: false,
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });
  assert.equal(await notifier.maybeSendDailyReport(nowMs), true);
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  const dailyFlat = flattenRichMessageText(sent[0]!.body.rich_message as TelegramInputRichMessage);
  assert.ok(dailyFlat.includes('V4 早报测试组合'));
  assert.ok(dailyFlat.includes('0 Token · 量化组合 · 智能动态 · 旗舰'));
  assert.ok(dailyFlat.includes('强趋势驱动') && dailyFlat.includes('轻度减速 75%'));
  assert.ok(dailyFlat.includes('资金费 1多1空 · 趋势 1多 · 动量 1多'));
  assert.ok(dailyFlat.includes('+$2.45'));
  assert.ok(!dailyFlat.includes(`#${v4Bot.id}`));
});

test('readV4TelegramSnapshot 挂单率与 Web /v4-state 同源、dryRun 回落遵循 env.dryRun 且早报模拟盘净值含未结资金费', async () => {
  clearV4OpenFundingCacheForTest();
  const model = aiModels.create({
    provider: 'openai',
    label: 'm',
    model: 'gpt-4o',
    baseUrl: '',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 2,
  });

  // 1) 挂单率优先级 1：名义金额加权 makerNotionalUsd / (makerNotionalUsd + takerNotionalUsd)（不得被单次 lastRebalanceMakerPct 覆盖）
  const v4Paper = traders.create({
    name: 'V4 挂单与资金费口径验证',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    dryRun: true,
    mode: 'portfolio_quant',
    telegramEnabled: true,
  });
  settings.set(
    `v4_portfolio_state:${v4Paper.id}`,
    JSON.stringify({
      version: 2,
      executionStats: {
        totalOrders: 15,
        makerFills: 6,
        makerPartialFills: 2,
        takerFallbacks: 2,
        urgentMarketOrders: 5,
        makerNotionalUsd: 750,
        takerNotionalUsd: 250,
        estimatedFeeSavedUsd: 1.5,
        lastRebalanceMakerPct: 100,
      },
    }),
  );
  const snapNotional = readV4TelegramSnapshot(v4Paper);
  assert.equal(snapNotional.makerFillRatePct, 75, '有成交名义时必须按名义加权计算，与 /v4-state 一致');

  // 2) 挂单率优先级 2：名义为 0 时按 (makerFills + makerPartialFills) / (makerFills + makerPartialFills + takerFallbacks)，排除 urgentMarketOrders
  settings.set(
    `v4_portfolio_state:${v4Paper.id}`,
    JSON.stringify({
      version: 2,
      executionStats: {
        totalOrders: 15,
        makerFills: 6,
        makerPartialFills: 2,
        takerFallbacks: 2,
        urgentMarketOrders: 5,
        makerNotionalUsd: 0,
        takerNotionalUsd: 0,
        estimatedFeeSavedUsd: 1.5,
        lastRebalanceMakerPct: 100,
      },
    }),
  );
  const snapOrders = readV4TelegramSnapshot(v4Paper);
  assert.equal(snapOrders.makerFillRatePct, 80, '名义为 0 时必须计入 makerPartialFills 且分母排除 urgentMarketOrders');

  // 3) 挂单率优先级 3：无名义且无 eligible 笔数时回落 lastRebalanceMakerPct
  settings.set(
    `v4_portfolio_state:${v4Paper.id}`,
    JSON.stringify({
      version: 2,
      executionStats: {
        totalOrders: 0,
        makerFills: 0,
        makerPartialFills: 0,
        takerFallbacks: 0,
        makerNotionalUsd: 0,
        takerNotionalUsd: 0,
        lastRebalanceMakerPct: 88.5,
      },
    }),
  );
  assert.equal(readV4TelegramSnapshot(v4Paper).makerFillRatePct, 88.5);

  // 4) resolveTelegramTraderPaperState：dryRun=undefined 遵循 env.dryRun；Gate 账户恒返回 isPaper=false
  assert.equal(
    resolveTelegramTraderPaperState({ dryRun: undefined, exchangeAccountId: null }).isPaper,
    env.dryRun,
  );
  const gateAcc = exchanges.create({
    exchange: 'gate',
    label: 'gate-testnet',
    apiKey: 'gate-key-1234567890',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });
  assert.deepEqual(
    resolveTelegramTraderPaperState({ dryRun: true, exchangeAccountId: gateAcc.id }),
    { isPaper: false, exchangeKey: 'gate' },
  );

  // 5) 每日早报（maybeSendDailyReport）：模拟盘净值与累计盈亏计入未结资金费 +$2.00；实盘严格为 0
  const nowMs = Date.parse('2026-12-29T02:00:00.000Z');
  const openedIso = new Date(nowMs - 24 * 3_600_000).toISOString();
  const posId = positions.insert({
    traderId: v4Paper.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    leverage: 3,
    liquidationPrice: 67,
    marginUsed: 333.33,
    stopLoss: 82,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'daily report parity test',
  });
  getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', openedIso, posId);
  traders.setStatus(v4Paper.id, 'running');
  settings.set('telegram_active_trader_id', String(v4Paper.id));
  await warmOpenFundingHistory({
    exchangeKey: 'binance',
    market: {
      fundingRateHistory: async () => [
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: -0.001 },
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.001 },
      ],
    } as unknown as MarketPort,
    symbols: ['SOLUSDT'],
    oldestOpenedAtMs: nowMs - 24 * 3_600_000,
    nowMs,
  });

  const sent: Array<{ text: string; html?: string }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        text?: string;
        rich_message?: TelegramInputRichMessage;
      };
      sent.push({
        text: body.rich_message ? flattenRichMessageText(body.rich_message) : String(body.text ?? ''),
        html: body.text,
      });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  notifier.saveSettings({
    enabled: true,
    botToken: '123456789:DAILY_PARITY_SECRET',
    chatId: '987654321',
    liveOnly: false,
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });

  assert.equal(await notifier.maybeSendDailyReport(nowMs), true);
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes('$1002.00'), `早报模拟盘净值应计入 +$2.00 未结资金费，实际：${sent[0]!.text}`);
  assert.ok(sent[0]!.text.includes('+$2.00'), `早报模拟盘累计收益与未结资金费应为 +$2.00，实际：${sent[0]!.text}`);

  // 6) 实盘早报（dryRun: false）：即便存在同名持仓与已预热资金费历史，净值仍严格为 $1000.00 零双计
  const v4Live = traders.create({
    name: 'V4 实盘早报零双计',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    dryRun: false,
    mode: 'portfolio_quant',
    telegramEnabled: true,
  });
  const livePosId = positions.insert({
    traderId: v4Live.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    leverage: 3,
    liquidationPrice: 67,
    marginUsed: 333.33,
    stopLoss: 82,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'live daily report zero double count',
  });
  getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', openedIso, livePosId);
  traders.setStatus(v4Live.id, 'running');
  settings.set('telegram_active_trader_id', String(v4Live.id));
  sent.length = 0;
  // 次日 10:00 触发另一份早报（先清空上一窗口的资金费缓存，避免 mergeHistoryPoints 叠加前一日结算点随真实时钟跨过 10:00Z 后漂移成 3/4 笔）
  clearV4OpenFundingCacheForTest();
  const nextDayMs = nowMs + 24 * 3_600_000;
  await warmOpenFundingHistory({
    exchangeKey: 'binance',
    market: {
      fundingRateHistory: async () => [
        { fundingTime: nextDayMs - 16 * 3_600_000, fundingRate: -0.001 },
        { fundingTime: nextDayMs - 8 * 3_600_000, fundingRate: -0.001 },
      ],
    } as unknown as MarketPort,
    symbols: ['SOLUSDT'],
    oldestOpenedAtMs: nowMs - 24 * 3_600_000,
    nowMs: nextDayMs,
  });
  assert.equal(await notifier.maybeSendDailyReport(nextDayMs), true);
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  const [liveSection = '', peerSection = ''] = sent[0]!.text.split('其他机器人');
  assert.ok(liveSection.includes('V4 实盘早报零双计'));
  assert.ok(liveSection.includes('$1000.00'), `实盘早报净值必须保持 $1000.00，实际：${liveSection}`);
  assert.ok(!liveSection.includes('$1002.00'), `实盘早报严禁双计纸面资金费，实际：${liveSection}`);
  assert.ok(!liveSection.includes('持仓未结资金费'), `实盘早报不应显示模拟盘未结资金费行，实际：${liveSection}`);
  assert.ok(peerSection.includes('$1002.00'), `同报中模拟盘队友行仍应准确包含 +$2.00 纸面未结资金费，实际：${peerSection}`);
});

test('V5 四引擎 flowAttn 快照、crisisBetaClampActive 护盾与分舱控波卡片渲染（零冗余、零重复图标、零 #id）', async () => {
  const model = aiModels.create({
    provider: 'openai',
    label: 'm',
    model: 'gpt-4o',
    baseUrl: '',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 2,
  });

  // 1) 存量 V4.5 三引擎状态（无 cachedFlowAttnWeights / 无危机护盾）：100% 向后兼容，不追加资金流与护盾噪声
  const legacyV4 = traders.create({
    name: 'V4.5 三引擎兼容',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    dryRun: true,
    mode: 'portfolio_quant',
  });
  settings.set(
    `v4_portfolio_state:${legacyV4.id}`,
    JSON.stringify({
      version: 2,
      lastAppliedProfile: 'balanced',
      cachedCarryWeights: { ETHUSDT: 0.25 },
      cachedTrendWeights: { BTCUSDT: 0.3 },
      cachedCsmomWeights: { SOLUSDT: -0.2 },
      regimeSnapshot: { regime: 'balanced_growth', regimeLabel: '均衡复合增长' },
    }),
  );
  const legacySnap = readV4TelegramSnapshot(legacyV4);
  assert.deepEqual(legacySnap.sleeves.flowAttn, { longCount: 0, shortCount: 0 });
  assert.equal(legacySnap.sleevesSummary, '资金费 1多 · 趋势 1多 · 动量 1空');
  assert.equal(legacySnap.crisisBetaClampActive, false);
  assert.equal(legacySnap.dirVolScale, null);
  assert.equal(legacySnap.neutVolScale, null);

  // 2) V5 四引擎状态（含 cachedFlowAttnWeights + Dual-Pod dirVolScale/neutVolScale + crisisBetaClampActive）
  const v5Bot = traders.create({
    name: 'V5 四引擎旗舰',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    dryRun: false,
    mode: 'portfolio_quant',
    telegramEnabled: true,
  });
  traders.setAgentConfig(v5Bot.id, JSON.stringify({ managedRiskProfile: 'adaptive' }));
  traders.setStatus(v5Bot.id, 'running');
  settings.set(
    `v4_portfolio_state:${v5Bot.id}`,
    JSON.stringify({
      version: 3,
      lastAppliedProfile: 'adaptive',
      cachedCarryWeights: { ETHUSDT: 0.22, DOGEUSDT: -0.18 },
      cachedTrendWeights: { BTCUSDT: 0.35 },
      cachedCsmomWeights: { SOLUSDT: 0.16 },
      cachedFlowAttnWeights: { SUIUSDT: 0.18, AVAXUSDT: 0.14, XRPUSDT: -0.15, SOLUSDT: 0.12 },
      crisisClampActive: false,
      regimeSnapshot: {
        regime: 'defensive',
        regimeLabel: '高波防御',
        postureSummary: '相关性急升，触发方向舱压缩',
        realizedVolPct: 42.3,
        targetVolPct: 40,
        dirVolScale: 0.58,
        neutVolScale: 1.45,
        crisisBetaClampActive: true,
        crisisBetaClampScale: 0.32,
      },
      drawdownState: {
        highWaterEquityUsd: 1120,
        currentDrawdownPct: 14.5,
        brakeState: 'caution',
        brakeScale: 0.78,
        brakeLabel: '轻度减速',
      },
    }),
  );

  const v5Snap = readV4TelegramSnapshot(v5Bot);
  assert.deepEqual(v5Snap.sleeves.flowAttn, { longCount: 3, shortCount: 1 });
  assert.equal(v5Snap.sleeveTagOf('SUIUSDT'), '资金流', '单资金流持仓应标注为「资金流」');
  assert.equal(v5Snap.sleeveTagOf('SOLUSDT'), '多引擎共振', '动量+资金流共振应标注为「多引擎共振」');
  assert.equal(v5Snap.sleevesSummary, '资金费 1多1空 · 趋势 1多 · 动量 1多 · 资金流 3多1空');
  assert.equal(v5Snap.crisisBetaClampActive, true, '应从 regimeSnapshot.crisisBetaClampActive 读取护盾激活态');
  assert.equal(v5Snap.dirVolScale, 0.58);
  assert.equal(v5Snap.neutVolScale, 1.45);

  // 2b) 顶层 v4_portfolio_state.crisisClampActive=true 同样能激活危机护盾标记（即使 regimeSnapshot 缺失）
  settings.set(
    `v4_portfolio_state:${legacyV4.id}`,
    JSON.stringify({
      version: 3,
      cachedFlowAttnWeights: { NEARUSDT: -0.2 },
      crisisClampActive: true,
    }),
  );
  const topClampSnap = readV4TelegramSnapshot(legacyV4);
  assert.equal(topClampSnap.crisisBetaClampActive, true);
  assert.deepEqual(topClampSnap.sleeves.flowAttn, { longCount: 0, shortCount: 1 });
  assert.equal(topClampSnap.sleeveTagOf('NEARUSDT'), '资金流');
  assert.ok(topClampSnap.sleevesSummary.includes('资金流 1空'));

  // 3) formatV4RebalanceSummary：常规周期（crisisBetaClampActive=false/未传）绝不渲染危机护盾，零多余膨胀
  const nowMs = Date.parse('2026-12-29T04:00:00.000Z');
  const normalInput: V4RebalanceSummaryNotifyInput = {
    traderId: v5Bot.id,
    traderName: 'V5 四引擎旗舰',
    dryRun: false,
    profileLabel: '智能动态 · 旗舰',
    cycleNumber: 24,
    equityUsd: 1088.126,
    grossLeverage: 2.145,
    maxGrossLeverage: 2.8,
    netExposurePct: 6.421,
    regimeLabel: '高波防御',
    postureSummary: '波动抬升自动控仓',
    realizedVolPct: 41.25,
    targetVolPct: 40,
    drawdownBrakeLabel: '轻度减速',
    drawdownBrakeScale: 0.78,
    crisisBetaClampActive: false,
    sleevesRefreshed: ['资金费', '趋势', '动量', '资金流'],
    openCount: 1,
    addCount: 1,
    reduceCount: 0,
    closeCount: 0,
    holdCount: 10,
    topChanges: [{ symbol: 'SUIUSDT', actionLabel: '新开多', marginUsd: 68.5, sleeveTag: '资金流' }],
  };
  const normalPills = formatV4RebalanceSummary(normalInput, nowMs, 'pills');
  assert.ok(!normalPills.text.includes('错向贝塔护盾触发'), '常规周期不得渲染危机护盾文案');
  assert.ok(!flattenRichMessageText(normalPills.richMessage).includes('错向贝塔护盾触发'));
  assert.ok(normalPills.text.includes('资金流'), '刷新引擎与变动标签应支持第 4 引擎资金流');
  assert.ok(normalPills.text.includes('🛡️ 姿态'), '常规高波防御姿态仍保留 🛡️ 图标');

  // 4) formatV4RebalanceSummary：crisisBetaClampActive=true 时在高波防御+回撤制动叠加态下仍严格保证卡片内零重复 emoji
  const crisisInput: V4RebalanceSummaryNotifyInput = {
    ...normalInput,
    crisisBetaClampActive: true,
    dirVolScale: 0.584,
    neutVolScale: 1.452,
  };
  const crisisPills = formatV4RebalanceSummary(crisisInput, nowMs, 'pills');
  const crisisBar = formatV4RebalanceSummary(crisisInput, nowMs, 'bar');
  assertBalancedTelegramHtml(crisisPills.text);
  assert.equal(isWithinTelegramRichLimits(crisisPills.richMessage), true);
  assert.equal(isWithinTelegramRichLimits(crisisBar.richMessage), true);
  assert.ok(!JSON.stringify(crisisPills.richMessage).includes('"type":"marked"'));
  assert.ok(!JSON.stringify(crisisBar.richMessage).includes('"type":"marked"'));

  for (const rendered of [
    crisisPills.text,
    flattenRichMessageText(crisisPills.richMessage),
    flattenRichMessageText(crisisBar.richMessage),
  ]) {
    assert.ok(rendered.includes('🛡️ 错向贝塔护盾触发'), `危机态必须清晰展示护盾提示：${rendered}`);
    assert.ok(rendered.includes('方向 0.58x / 中性 1.45x'), `分舱控波缩放应保留 2 位小数：${rendered}`);
    assert.ok(rendered.includes('$1088.13') && rendered.includes('$68.50'), '金额必须保持 2 位小数保证金口径');
    assert.ok(!rendered.includes(`#${v5Bot.id}`), '严禁泄露内部 #id');
  }

  // 防回归：即便姿态为「高波防御」且回撤制动激活，HTML 主卡片内所有行首 emoji 严格互异，且 🛡️ 只出现 1 次
  const crisisBlock = /<blockquote>([\s\S]*?)<\/blockquote>/.exec(crisisPills.text);
  assert.ok(crisisBlock);
  const leadingIcons = crisisBlock[1]!
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean);
  assert.equal(
    new Set(leadingIcons).size,
    leadingIcons.length,
    `危机护盾卡片内各行 emoji 绝不能重复：${leadingIcons.join(', ')}`,
  );
  const shieldOccurrences = [...crisisBlock[1]!.matchAll(/🛡️/g)].length;
  assert.equal(shieldOccurrences, 1, `主卡片内 🛡️ 只允许出现 1 次，实际出现 ${shieldOccurrences} 次`);

  // 5) 每日早报聚焦 V5 四引擎危机护盾机器人时展示四引擎结构与护盾提示且零 #id 泄露
  const sent: Array<{ text: string; html: string }> = [];
  const notifier = new TelegramNotifier(vault, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        text?: string;
        rich_message?: TelegramInputRichMessage;
      };
      sent.push({
        text: body.rich_message ? flattenRichMessageText(body.rich_message) : String(body.text ?? ''),
        html: String(body.text ?? ''),
      });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  notifier.saveSettings({
    enabled: true,
    botToken: '123456789:V5_DAILY_TEST_SECRET',
    chatId: '987654321',
    liveOnly: false,
    events: { fills: true, alerts: true, transfers: true, dailyReport: true },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });
  settings.set('telegram_active_trader_id', String(v5Bot.id));
  assert.equal(await notifier.maybeSendDailyReport(nowMs), true);
  await notifier.flushForTest();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.text.includes('四引擎结构'));
  assert.ok(sent[0]!.text.includes('资金流 3多1空'));
  assert.ok(sent[0]!.text.includes('🛡️ 错向贝塔护盾触发'));
  assert.ok(!sent[0]!.text.includes(`#${v5Bot.id}`));
});
