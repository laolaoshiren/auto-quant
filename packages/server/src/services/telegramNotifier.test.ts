import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { aiModels, settings, traders } from '../store/repositories.js';
import {
  TelegramNotifier,
  beijingDateKeyOf,
  beijingHourOf,
  escapeTelegramHtml,
  fmtTgHoldMinutes,
  fmtTgPrice,
  fmtTgSignedPct,
  fmtTgSignedUsd,
  isWithinBeijingQuietHours,
  maskTelegramToken,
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
} from './telegramNotifier.js';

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
  db.exec('DELETE FROM trades; DELETE FROM positions; DELETE FROM traders; DELETE FROM ai_models; DELETE FROM settings;');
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

  // 同一 dedupKey 的高危告警 5 分钟内只发 1 次
  const now = Date.parse('2026-12-04T04:00:00.000Z');
  assert.equal(notifier.notifyCriticalAlert('cb:21', '触发单日亏损熔断', '亏损超 12%', now), true);
  assert.equal(notifier.notifyCriticalAlert('cb:21', '触发单日亏损熔断', '亏损超 12%', now + 30_000), false);
  await notifier.flushForTest();
  assert.equal(sent.length, 2);
  assertBalancedTelegramHtml(String(sent[0]!.body.text));
  assertBalancedTelegramHtml(String(sent[1]!.body.text));
});

test('TelegramNotifier 开仓与早报走极速动态文字卡，平仓保留单焦点战报海报且 HTML 严格配对', async () => {
  const sent: Array<{ method: string; text: string; markupJson: string }> = [];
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
        });
      } else {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string; reply_markup?: unknown };
        sent.push({
          method,
          text: String(body.text ?? ''),
          markupJson: body.reply_markup ? JSON.stringify(body.reply_markup) : '',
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

  // 1. 开仓通知：走极速 sendMessage 动态文字卡，带精确 focus:pos:21 回调
  assert.equal(
    notifier.notifyPositionOpen({
      traderId: 21,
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
      traderId: 21,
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
      traderName: '印钞机',
      netTransfer: 60,
      previousHwm: 42.85,
      nextHwm: 102.85,
      equity: 102.85,
    }),
    true,
  );

  // 4. 每日早报：走极速 sendMessage，聚焦主机器人并附按需简报图按钮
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
  });
  traders.setStatus(liveTrader.id, 'running');
  traders.setStatus(paperTrader.id, 'running');

  const bj0900 = Date.parse('2026-12-05T01:00:00.000Z');
  assert.equal(await notifier.maybeSendDailyReport(bj0900), true);
  await notifier.flushForTest();

  assert.equal(sent.length, 4);
  for (const msg of sent) {
    assertBalancedTelegramHtml(msg.text);
    assert.ok(!msg.text.includes('<i>'), '消息不得包含丑陋斜体中文标签');
  }

  // 开仓校验（极速纯文字卡，直接展示占用保证金而非裸名义价值）
  assert.equal(sent[0]!.method, 'sendMessage', '开仓推送应为毫秒级文字卡，不生成图片');
  assert.ok(sent[0]!.text.includes('📉 开空 SOL 15x'), '开仓首行应使用动态方向图标与短币种');
  assert.ok(sent[0]!.text.includes('保证金 <b>$12.36</b>'), '开仓推送应直接展示占用保证金（185.4 ÷ 15 = $12.36）');
  assert.ok(!sent[0]!.text.includes('$185'), '开仓推送不得直接裸展示名义价值 $185');
  assert.ok(sent[0]!.text.includes('65.9647'), '开仓价格应去除 JS 浮点长尾');
  assert.ok(!sent[0]!.text.includes('65.96467644846301'));
  assert.ok(sent[0]!.text.includes('印钞机 &lt;A&amp;B&gt;'));
  assert.ok(sent[0]!.text.includes('✨ 4.5R'), '高盈亏比应触发 ✨ 动态标注');
  assert.ok(sent[0]!.markupJson.includes('focus:pos:21'), '开仓按钮应精准跳转该机器人持仓');

  // 平仓校验（动态语义结果标题 + 精确跳转回调）
  assert.ok(sent[1]!.text.includes('🎯 <b>止盈命中 +$5.32</b>'), '平仓首行应按平仓原因动态显示语义标题');
  assert.ok(sent[1]!.text.includes('BTC ▼ 做空 17x'));
  assert.ok(sent[1]!.markupJson.includes('focus:trades:21'));

  // 入金校验
  assert.equal(sent[2]!.method, 'sendMessage');
  assert.ok(sent[2]!.text.includes('📥 入金 +$60.00'));
  assert.ok(sent[2]!.text.includes('$42.85'));
  assert.ok(sent[2]!.text.includes('$102.85'));

  // 早报校验（极速纯文字卡 + 按需简报图按钮）
  assert.equal(sent[3]!.method, 'sendMessage', '每日早报应走极速文字卡，按需再出图');
  assert.ok(sent[3]!.text.includes('每日早报'));
  assert.ok(sent[3]!.text.includes('印钞机'));
  assert.ok(!sent[3]!.text.includes('ai_managed'), '早报不得输出原始机器码 ai_managed');
  assert.ok(!sent[3]!.text.includes('· quant'), '早报不得输出原始机器码 quant');
  assert.ok(sent[3]!.markupJson.includes(`chart:rep:${liveTrader.id}`), '早报应附带按需简报图按钮');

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
