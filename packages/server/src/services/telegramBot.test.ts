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

/** 从 mock fetch 请求体提取文本（兼容 JSON sendMessage 与 multipart sendPhoto / editMessageMedia）。 */
function parseMockTelegramCall(
  url: string,
  init?: { body?: string | Uint8Array },
): { method: string; body: Record<string, unknown>; text: string; isPhoto: boolean } {
  const method = url.split('/').pop() ?? '';
  if (init?.body instanceof Uint8Array) {
    const raw = Buffer.from(init.body).toString('utf8');
    const field = (name: string): string => {
      const m = new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n------AQTelegram`).exec(raw);
      return m?.[1] ?? '';
    };
    const body: Record<string, unknown> = {
      chat_id: field('chat_id'),
      message_id: field('message_id') ? Number(field('message_id')) : undefined,
      caption: field('caption'),
      media: field('media'),
    };
    let text = String(body.caption ?? '');
    if (!text && body.media) {
      try {
        const parsed = JSON.parse(String(body.media)) as { caption?: string };
        text = parsed.caption ?? '';
      } catch {
        text = '';
      }
    }
    return { method, body, text, isPhoto: true };
  }
  const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  return { method, body: parsed, text: String(parsed.text ?? ''), isPhoto: false };
}

test('TelegramBotController 严格校验 chat_id 白名单、响应 /start 底部按钮与二次确认启停', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const vault = new Vault(randomBytes(32));

    const sent: Array<{ method: string; body: Record<string, unknown>; text: string; isPhoto: boolean }> = [];
    const notifier = new TelegramNotifier(vault, {
      fetchImpl: async (url, init) => {
        sent.push(parseMockTelegramCall(url, init));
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

    // 2. 授权 chatId 发送 /start → 先发 sendChatAction(typing) 顶栏反馈，再返回欢迎语 + 底部常驻 6 按钮键盘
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
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.method, 'sendChatAction');
    assert.equal(sent[0]?.body.action, 'typing');
    assert.equal(sent[1]?.method, 'sendMessage');
    assert.ok((sent[1]?.body.reply_markup as { keyboard?: unknown[] })?.keyboard?.length === 2);

    // 3. 点击「📊 账户总览」→ 先发 upload_photo 顶栏反馈，再发深色卡片图（或文字降级）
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
    assert.equal(sent[0]?.method, 'sendChatAction');
    assert.equal(sent[0]?.body.action, 'upload_photo');
    const ovMsg = sent.find((s) => s.method === 'sendPhoto' || s.method === 'sendMessage');
    assert.ok(ovMsg);
    assert.ok(ovMsg.text.includes('量化一号'));
    assert.ok(ovMsg.text.includes('账户总览'));
    assert.ok(!ovMsg.text.includes('模拟合计'), '单台模拟盘不应重复展示合计行');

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
    assert.equal(sent[0]?.method, 'sendChatAction');
    assert.ok(sent.some((s) => s.method === 'sendMessage' && String(s.body.text).includes('二次确认')));

    // 5. 点击确认停止 → 先原地更新为「⏳ 正在停止…」，执行完毕后再原地更新为「⏸ 已停止机器人」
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
    assert.equal(sent[0]?.method, 'sendChatAction');
    const edits = sent.filter((s) => s.method === 'editMessageText' && s.body.message_id === 11);
    assert.ok(edits.some((e) => String(e.body.text).includes('正在停止')), '点击确认停止后应立即原地展示进度态');
    assert.ok(edits.some((e) => String(e.body.text).includes('已停止机器人')), '停止完成后应原地更新为结果卡片');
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

    const sent: Array<{ method: string; body: Record<string, unknown>; text: string; isPhoto: boolean }> = [];
    const notifier = new TelegramNotifier(vault, {
      fetchImpl: async (url, init) => {
        sent.push(parseMockTelegramCall(url, init));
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
      assert.equal(sent.length, 2, `${cmds[i]} 应先发 upload_photo 顶栏状态再发深色卡片图`);
      assert.equal(sent[0]!.method, 'sendChatAction');
      assert.equal(sent[0]!.body.action, 'upload_photo');
      assert.ok(
        sent[1]!.method === 'sendPhoto' || sent[1]!.method === 'sendMessage',
        `${cmds[i]} 应走 sendPhoto（或无字体时自动降级 sendMessage）`,
      );
      const html = sent[1]!.text;
      assertBalancedTelegramHtml(html);
      assert.ok(!html.includes('<i>'), `${cmds[i]} 摘要/文案不得使用斜体中文标签`);

      if (cmds[i] === '📊 账户总览') {
        // 总览与持仓共享实时标价：XRP 空 (2.145-2.100)*50 = +$2.25，BTC 多 (51200-50000)*0.005 = +$6.00
        assert.ok(html.includes('+$2.25'), '账户总览应使用实时行情浮盈（与当前持仓口径一致）');
        assert.ok(html.includes('+$6.00'));
      }
      if (cmds[i] === '📈 当前持仓') {
        assert.ok(html.includes('+$2.25'), '实盘浮盈汇总应准确');
        assert.ok(html.includes('+$6.00'), '模拟浮盈汇总应准确');
        assert.ok(html.includes('实盘'));
        assert.ok(html.includes('模拟'));
      }
      if (cmds[i] === '📋 最近成交') {
        assert.ok(html.includes('SOL'));
        assert.ok(html.includes('+$9.70'));
      }
      if (cmds[i] === '☀️ 今日简报') {
        assert.ok(html.includes('印钞机'));
        assert.ok(html.includes('纯量化对照'));
      }
    }

    // 原地刷新回调（ov:refresh）先发 upload_photo，再优先调用 editMessageMedia 原地换新图，不刷屏新发消息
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
    assert.equal(sent[0]?.method, 'sendChatAction');
    assert.equal(sent[0]?.body.action, 'upload_photo');
    assert.ok(
      sent.some(
        (s) => (s.method === 'editMessageMedia' || s.method === 'editMessageText') && s.body.message_id === 88,
      ),
      '点击刷新按钮应原地更新原卡片消息',
    );
    assert.ok(sent.some((s) => s.method === 'answerCallbackQuery'));

    // 卡片内 tab 切换（tab:positions）原地替换卡片，不刷屏
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 202,
        callback_query: {
          id: 'cb-tab-pos',
          data: 'tab:positions',
          message: { message_id: 88, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(
      sent.some(
        (s) => (s.method === 'editMessageMedia' || s.method === 'editMessageText') && s.body.message_id === 88,
      ),
      '点击卡片下方切换标签应原地更新卡片',
    );

    // 取消回调原地收起确认按钮，不留僵尸按钮
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 201,
        callback_query: {
          id: 'cb-cancel',
          data: 'cancel',
          message: { message_id: 89, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(
      sent.some((s) => s.method === 'editMessageText' && s.body.message_id === 89 && String(s.body.text).includes('已取消操作')),
      '点击取消应原地移除确认按钮并提示已取消',
    );
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
