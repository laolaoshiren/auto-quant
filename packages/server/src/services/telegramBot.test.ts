import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { aiModels, positions, traders, trades } from '../store/repositories.js';
import { TelegramBotController } from './telegramBot.js';
import { TelegramNotifier } from './telegramNotifier.js';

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

test('TelegramBotController 全部 6 项视图卡片排版、保本锁盈标识与原地刷新回调正常', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-views-'));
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
      name: '纯量化对照',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 100,
      dryRun: true,
      mode: 'quant',
    });

    // 为实盘插入一笔已保本空单，为模拟盘插入一笔锁盈多单与一笔已平仓记录
    positions.insert({
      traderId: liveTrader.id,
      symbol: 'XRPUSDT',
      side: 'short',
      quantity: 50,
      entryPrice: 2.145,
      leverage: 15,
      liquidationPrice: null,
      marginUsed: 7.15,
      stopLoss: 2.145,
      takeProfit: 2.02,
      stopOrderId: 'sl-xrp',
      tpOrderId: 'tp-xrp',
      openReasoning: 'test',
    });
    positions.insert({
      traderId: paperTrader.id,
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 0.005,
      entryPrice: 50000,
      leverage: 15,
      liquidationPrice: null,
      marginUsed: 16.67,
      stopLoss: 50500,
      takeProfit: 54000,
      stopOrderId: 'sl-btc',
      tpOrderId: 'tp-btc',
      openReasoning: 'test',
    });
    trades.insert({
      traderId: paperTrader.id,
      symbol: 'SOLUSDT',
      side: 'short',
      quantity: 2,
      entryPrice: 150,
      exitPrice: 145,
      leverage: 10,
      grossPnl: 10,
      entryFee: 0.15,
      exitFee: 0.15,
      closeReason: 'take_profit',
      openedAt: new Date(Date.now() - 4 * 3_600_000).toISOString(),
      closedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    });

    const controller = new TelegramBotController(notifier, {
      manager: {
        isRunning: () => true,
        statusOf: () => 'running',
        stopTrader: async () => undefined,
        prepareAndStartTraderAsync: async () => ({ ok: true as const, preflight: [] }),
        startTraderAsync: () => ({ ok: true as const, preflight: [] }),
      },
      publicConnection: {
        market: {
          ticker24h: async () => [
            { symbol: 'XRPUSDT', lastPrice: '2.1000' },
            { symbol: 'BTCUSDT', lastPrice: '51200.00' },
          ],
        } as unknown as NonNullable<ConstructorParameters<typeof TelegramBotController>[1]['publicConnection']>['market'],
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const cmds = [
      '📊 账户总览',
      '📈 当前持仓',
      '🩺 交易诊断',
      '📋 最近成交',
      '🤖 机器人列表',
      '☀️ 今日简报',
    ];

    for (let i = 0; i < cmds.length; i++) {
      sent.length = 0;
      const ok = await controller.handleUpdate(
        {
          update_id: 100 + i,
          message: { message_id: 100 + i, date: nowSec, chat: { id: 10001 }, text: cmds[i] },
        },
        '123:TOKEN',
        '10001',
        nowSec,
      );
      assert.equal(ok, true);
      assert.equal(sent.length, 1);
      const html = String(sent[0]!.body.text);
      assertBalancedTelegramHtml(html);
      assert.ok(html.includes('<blockquote>'), `${cmds[i]} 应使用视觉卡片分区`);

      if (cmds[i] === '📈 当前持仓') {
        assert.ok(html.includes('🔒保本'), 'XRP 空单止损等于入场价应标识保本');
        assert.ok(html.includes('🔒锁盈'), 'BTC 多单止损高于入场价应标识锁盈');
        assert.ok(html.includes('💼实盘'), '应显示实盘浮盈汇总');
        assert.ok(html.includes('🧪模拟'), '应显示模拟浮盈汇总');
      }
      if (cmds[i] === '📋 最近成交') {
        assert.ok(html.includes('SOLUSDT'));
        assert.ok(html.includes('+9.70 U'));
        assert.ok(html.includes('0.30 U'), '成交明细应显示双边手续费');
      }
      if (cmds[i] === '☀️ 今日简报') {
        assert.ok(html.includes('💼 实盘'));
        assert.ok(html.includes('🧪 模拟盘'));
      }
    }

    // 原地刷新回调（ov:refresh）优先调用 editMessageText，不刷屏新发消息
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 200,
        callback_query: {
          id: 'cb-refresh',
          data: 'ov:refresh',
          message: { message_id: 88, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(
      sent.some((s) => s.method === 'editMessageText' && s.body.message_id === 88),
      '点击刷新按钮应原地编辑原卡片消息',
    );
    assert.ok(sent.some((s) => s.method === 'answerCallbackQuery'));
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
