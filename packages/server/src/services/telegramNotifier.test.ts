import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { settings } from '../store/repositories.js';
import {
  TelegramNotifier,
  beijingDateKeyOf,
  beijingHourOf,
  escapeTelegramHtml,
  isWithinBeijingQuietHours,
  maskTelegramToken,
} from './telegramNotifier.js';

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
  db.exec('DELETE FROM settings;');
});

test('maskTelegramToken / escapeTelegramHtml / isWithinBeijingQuietHours 纯函数边界准确', () => {
  assert.equal(maskTelegramToken('123456789:ABCDEFGH_1234'), '123456•••1234');
  assert.equal(maskTelegramToken('short'), '••••••');
  assert.equal(escapeTelegramHtml('<script>&"a"'), '&lt;script&gt;&amp;"a"');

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
      sent.push({ url, body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> });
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
});
