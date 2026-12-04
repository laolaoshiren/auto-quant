import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { aiModels, traders } from '../store/repositories.js';
import { TelegramBotController } from './telegramBot.js';
import { TelegramNotifier } from './telegramNotifier.js';

test('TelegramBotController 严格校验 chat_id 白名单、响应 /start 底部按钮与二次确认启停', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const vault = new Vault(randomBytes(32));

    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    const notifier = new TelegramNotifier(vault, {
      fetchImpl: async (url, init) => {
        const method = url.split('/').pop() ?? '';
        sent.push({ method, body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> });
        return { ok: true, status: 200, text: async () => '{"ok":true,"result":{}}' };
      },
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
    const trader = traders.create({
      name: '量化一号',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 100,
      dryRun: true,
      mode: 'quant',
    });

    let stoppedId: number | null = null;
    const controller = new TelegramBotController(notifier, {
      manager: {
        isRunning: () => true,
        statusOf: () => 'running',
        stopTrader: async (id: number) => {
          stoppedId = id;
        },
        prepareAndStartTraderAsync: async () => ({ ok: true as const, preflight: [] }),
        startTraderAsync: () => ({ ok: true as const, preflight: [] }),
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);

    // 1. 陌生 chatId 必须被静默拦截，零响应
    const blocked = await controller.handleUpdate(
      {
        update_id: 1,
        message: { message_id: 1, date: nowSec, chat: { id: 999999 }, text: '/start' },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(blocked, false);
    assert.equal(sent.length, 0);

    // 2. 授权 chatId 发送 /start → 返回欢迎语 + 底部常驻 6 按钮键盘
    const handledStart = await controller.handleUpdate(
      {
        update_id: 2,
        message: { message_id: 2, date: nowSec, chat: { id: 10001 }, text: '/start' },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(handledStart, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.method, 'sendMessage');
    assert.ok((sent[0]?.body.reply_markup as { keyboard?: unknown[] })?.keyboard?.length === 2);

    // 3. 点击「📊 账户总览」→ 包含机器人名与状态
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 3,
        message: { message_id: 3, date: nowSec, chat: { id: 10001 }, text: '📊 账户总览' },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(String(sent[0]?.body.text).includes('量化一号'));
    assert.ok(String(sent[0]?.body.text).includes('总盈亏'));
    assert.ok(String(sent[0]?.body.text).includes('模拟盘汇总'));

    // 4. 点击停止回调 → 先弹出二次确认，绝不直接停机
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 4,
        callback_query: {
          id: 'cb-1',
          data: `ask:stop:${trader.id}`,
          message: { message_id: 10, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(stoppedId, null);
    assert.ok(sent.some((s) => s.method === 'sendMessage' && String(s.body.text).includes('二次确认')));

    // 5. 点击确认停止 → 执行 stopTrader
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 5,
        callback_query: {
          id: 'cb-2',
          data: `do:stop:${trader.id}`,
          message: { message_id: 11, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(stoppedId, trader.id);
    assert.ok(sent.some((s) => s.method === 'sendMessage' && String(s.body.text).includes('已停止机器人')));
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
