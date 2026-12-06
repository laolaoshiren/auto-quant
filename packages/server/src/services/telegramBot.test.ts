import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Vault } from '../crypto/vault.js';
import { closeDb, initDb } from '../db/index.js';
import { aiModels, positions, settings, traders, trades } from '../store/repositories.js';
import { ACTIVE_TRADER_SETTINGS_KEY, TelegramBotController } from './telegramBot.js';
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

/** 从 mock fetch 请求体提取文本与按钮（兼容 JSON sendMessage 与 multipart sendPhoto）。 */
function parseMockTelegramCall(
  url: string,
  init?: { body?: string | Uint8Array },
): { method: string; body: Record<string, unknown>; text: string; markupJson: string; isPhoto: boolean } {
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
    return { method, body, text, markupJson: field('reply_markup'), isPhoto: true };
  }
  const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  return {
    method,
    body: parsed,
    text: String(parsed.text ?? ''),
    markupJson: parsed.reply_markup ? JSON.stringify(parsed.reply_markup) : '',
    isPhoto: false,
  };
}

test('TelegramBotController 严格校验 chat_id 白名单、响应 /start 底部按钮与二次确认启停', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const vault = new Vault(randomBytes(32));

    const sent: Array<ReturnType<typeof parseMockTelegramCall>> = [];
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
    let stopCalls = 0;
    const controller = new TelegramBotController(notifier, {
      manager: {
        isRunning: () => true,
        statusOf: () => 'running',
        stopTrader: async (id: number) => {
          stoppedId = id;
          stopCalls += 1;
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

    // 2. 授权 chatId 发送 /start → 先发 typing 顶栏反馈，再返回欢迎语 + 底部常驻 6 按钮键盘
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

    // 3. 点击「📊 账户总览」→ 走极速文字卡（typing + sendMessage），单机器人不展示多余切换按钮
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
    assert.equal(sent[0]?.body.action, 'typing');
    assert.equal(sent[1]?.method, 'sendMessage', '账户总览应走毫秒级文字卡而非默认发图');
    assert.ok(sent[1]!.text.includes('量化一号'));
    assert.ok(!sent[1]!.markupJson.includes('sw:ov:'), '仅 1 台机器人时不应显示冗余切换按钮');
    assert.ok(sent[1]!.markupJson.includes(`chart:ov:${trader.id}`), '总览底部应提供按需走势图按钮');

    // 4. 点击停止回调 → 先弹出二次确认（一次性口令 + 60 秒过期 + 取消在左防连点误触），绝不直接停机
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
    const askMsg = sent.find((s) => s.method === 'sendMessage' && s.text.includes('二次确认'));
    assert.ok(askMsg, '应弹出 60 秒二次确认卡片');
    assert.ok(askMsg.text.includes('60 秒内有效'));
    const askRow = (askMsg.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard[0]!;
    assert.ok(askRow[0]!.text.includes('取消'), '取消按钮应排在左侧安全位防连点误触');
    assert.ok(askRow[1]!.callback_data.startsWith('confirm:'), '确认按钮必须绑定一次性随机口令');
    const confirmCb = askRow[1]!.callback_data;

    // 4.5 历史旧版无口令 do:stop:<id> 按钮一律拒收，彻底杜绝翻看聊天记录误触停机
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 40,
        callback_query: {
          id: 'cb-legacy',
          data: `do:stop:${trader.id}`,
          message: { message_id: 10, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(stoppedId, null, '旧版 do:stop 按钮绝不能触发停机');
    assert.ok(sent.some((s) => s.method === 'editMessageText' && s.text.includes('已升级失效')));

    // 4.6 超过 60 秒后误点过期确认口令 → 自动作废且绝不触发停机
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 41,
        callback_query: {
          id: 'cb-expired',
          data: confirmCb,
          message: { message_id: 11, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 65,
    );
    assert.equal(stoppedId, null, '超时确认口令绝不能触发停机');
    assert.ok(sent.some((s) => s.method === 'editMessageText' && s.text.includes('超过 60 秒')));

    // 5. 重新发起并在 60 秒内点击确认停止 → 原地展示进度态并停止，重复点击同一口令被拒收
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 49,
        callback_query: {
          id: 'cb-ask-2',
          data: `ask:stop:${trader.id}`,
          message: { message_id: 10, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 70,
    );
    const askMsg2 = sent.find((s) => s.method === 'sendMessage' && s.text.includes('二次确认'))!;
    const confirmCb2 = (
      askMsg2.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
    ).inline_keyboard[0]![1]!.callback_data;

    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 50,
        callback_query: {
          id: 'cb-2',
          data: confirmCb2,
          message: { message_id: 11, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 75,
    );
    assert.equal(stoppedId, trader.id);
    assert.equal(stopCalls, 1);
    assert.equal(sent[0]?.method, 'sendChatAction');
    const edits = sent.filter((s) => s.method === 'editMessageText' && s.body.message_id === 11);
    assert.ok(edits.some((e) => e.text.includes('正在停止')), '点击确认停止后应立即原地展示进度态');
    assert.ok(edits.some((e) => e.text.includes('已停止机器人')), '停止完成后应原地更新为结果卡片');

    // 同一口令二次重放必须被拒收，防抖/防重复执行
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 51,
        callback_query: {
          id: 'cb-replay',
          data: confirmCb2,
          message: { message_id: 11, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 76,
    );
    assert.equal(stopCalls, 1, '一次性确认口令不得被二次重放');
    assert.ok(sent.some((s) => s.method === 'editMessageText' && s.text.includes('已使用或已失效')));
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramBotController 单机器人默认聚焦、一键持久化切换、动态语义排版与按需出图', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-views-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const vault = new Vault(randomBytes(32));

    const sent: Array<ReturnType<typeof parseMockTelegramCall>> = [];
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
      name: '纯量化对照 · 进取',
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
      assert.equal(sent.length, 2, `${cmds[i]} 应先发 typing 再秒回文字卡`);
      assert.equal(sent[0]!.method, 'sendChatAction');
      assert.equal(sent[0]!.body.action, 'typing');
      assert.equal(sent[1]!.method, 'sendMessage', `${cmds[i]} 默认应发极速文字卡而非图片`);
      const html = sent[1]!.text;
      assertBalancedTelegramHtml(html);
      assert.ok(!html.includes('<i>'), `${cmds[i]} 文案不得使用斜体中文标签`);

      if (cmds[i] === '📊 账户总览') {
        // 默认只聚焦实盘「印钞机」，绝不把模拟盘 BTC / +$6.00 混杂进来
        assert.ok(html.includes('印钞机'));
        assert.ok(html.includes('+$2.25'), '账户总览应使用实时行情浮盈（XRP 空单 +$2.25）');
        assert.ok(html.includes('XRP'), '总览内应带持仓速览');
        assert.ok(!html.includes('纯量化对照'), '总览正文不得混杂未聚焦机器人');
        assert.ok(!html.includes('+$6.00'), '总览不得混入另一台机器人的浮盈');
        assert.ok(sent[1]!.markupJson.includes(`sw:ov:${paperTrader.id}`), '多机器人时底部应提供一键切换按钮');
      }
      if (cmds[i] === '📈 当前持仓') {
        assert.ok(html.includes('XRP') && html.includes('+$2.25'));
        assert.ok(html.includes('🛡️') && html.includes('已保本'), '保本止损应使用动态 🛡️ 护盾标签');
        assert.ok(!html.includes('BTC'), '默认持仓只展示当前聚焦机器人，不混杂另一台持仓');
      }
      if (cmds[i] === '📋 最近成交') {
        // 印钞机暂无平仓，不会把纯量化对照的 SOL 成交混进来
        assert.ok(html.includes('印钞机'));
        assert.ok(html.includes('暂无已平仓记录'));
        assert.ok(!html.includes('SOL'));
      }
      if (cmds[i] === '🤖 机器人列表') {
        // 只有列表视图默认展示全部机器人，且默认浏览态零启停危险按钮（收进「⚙️ 启停控制」防误触）
        assert.ok(html.includes('印钞机') && html.includes('✦ 当前关注'));
        assert.ok(html.includes('纯量化对照'));
        assert.ok(sent[1]!.markupJson.includes(`pick:ov:${paperTrader.id}`));
        assert.ok(sent[1]!.markupJson.includes('traders:manage'), '列表底部应提供启停控制入口');
        assert.ok(!sent[1]!.markupJson.includes('ask:stop:'), '默认列表浏览态不得直接暴露停止危险按钮');
        assert.ok(!sent[1]!.markupJson.includes('ask:start:'), '默认列表浏览态不得直接暴露启动按钮');
      }
      if (cmds[i] === '☀️ 今日简报') {
        assert.ok(html.includes('印钞机'));
        assert.ok(!html.includes('纯量化对照'), '今日简报默认只展示单台聚焦机器人');
        assert.ok(sent[1]!.markupJson.includes(`chart:rep:${liveTrader.id}`));
      }
    }

    // 点击底部切换条（sw:pos:<paperId>）→ 持久化切换默认焦点，并原地编辑消息展示模拟盘 BTC 锁盈多单！
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 200,
        callback_query: {
          id: 'cb-sw-paper',
          data: `sw:pos:${paperTrader.id}`,
          message: { message_id: 88, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(settings.get(ACTIVE_TRADER_SETTINGS_KEY), String(paperTrader.id), '切换后应持久化聚焦机器人 ID');
    const swEdit = sent.find((s) => s.method === 'editMessageText' && s.body.message_id === 88);
    assert.ok(swEdit, '切换机器人应原地编辑消息，零刷屏');
    assert.ok(swEdit.text.includes('纯量化对照'));
    assert.ok(swEdit.text.includes('BTC') && swEdit.text.includes('+$6.00'));
    assert.ok(swEdit.text.includes('🔐') && swEdit.text.includes('已锁盈'), '锁盈止损应显示 🔐 动态安全图标');
    assert.ok(!swEdit.text.includes('XRP'));

    // 切换焦点后直接点「📋 最近成交」→ 自动记住纯量化对照，直接看到 SOL 🎯 止盈命中 +$9.70！
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 201,
        message: { message_id: 201, date: nowSec, chat: { id: 10001 }, text: '📋 最近成交' },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(sent[1]?.method, 'sendMessage');
    assert.ok(sent[1]!.text.includes('纯量化对照'));
    assert.ok(sent[1]!.text.includes('🎯') && sent[1]!.text.includes('SOL') && sent[1]!.text.includes('+$9.70'));

    // 按需点击「🖼 走势图」（chart:ov:<liveId>）→ 仅此时才发 upload_photo 并渲染单台深色 PNG 图
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 202,
        callback_query: {
          id: 'cb-chart-ov',
          data: `chart:ov:${liveTrader.id}`,
          message: { message_id: 88, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(sent[0]?.method, 'sendChatAction');
    assert.equal(sent[0]?.body.action, 'upload_photo', '按需生成走势图时顶栏应提示正在发送图片');
    const chartMsg = sent.find((s) => s.method === 'sendPhoto' || s.method === 'sendMessage');
    assert.ok(chartMsg, '按需走势图应成功发出');
    assert.ok(chartMsg.text.includes('印钞机'));
    assert.ok(!chartMsg.text.includes('纯量化对照'), '按需走势图只渲染当前单台机器人');

    // 原地刷新回调（ov:refresh）走 typing + editMessageText 原地刷新
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 203,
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
    assert.equal(sent[0]?.body.action, 'typing');
    assert.ok(sent.some((s) => s.method === 'editMessageText' && s.body.message_id === 88));
    assert.ok(sent.some((s) => s.method === 'answerCallbackQuery'));

    // 取消回调原地收起确认按钮，不留僵尸按钮
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 204,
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
      sent.some((s) => s.method === 'editMessageText' && s.body.message_id === 89 && s.text.includes('已取消操作')),
      '点击取消应原地移除确认按钮并提示已取消',
    );
    // 主动点击「⚙️ 启停控制」（traders:manage）才原地展开启停按钮，且停止带实盘持仓时显式提示持仓风险
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 205,
        callback_query: {
          id: 'cb-manage',
          data: 'traders:manage',
          message: { message_id: 90, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const manageEdit = sent.find((s) => s.method === 'editMessageText' && s.body.message_id === 90);
    assert.ok(manageEdit, '点击启停控制应原地展开控制按钮');
    assert.ok(manageEdit.markupJson.includes(`ask:stop:${liveTrader.id}`));

    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 206,
        callback_query: {
          id: 'cb-ask-live-stop',
          data: `ask:stop:${liveTrader.id}`,
          message: { message_id: 90, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const liveWarnMsg = sent.find((s) => s.method === 'sendMessage' && s.text.includes('二次确认'));
    assert.ok(liveWarnMsg);
    assert.ok(liveWarnMsg.text.includes('实盘资金'), '实盘停机确认必须标明实盘资金风险');
    assert.ok(liveWarnMsg.text.includes('XRP'), '持仓中停机确认必须列出未平仓标的与后果');
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
