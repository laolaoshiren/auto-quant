import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Vault } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import type { MarketPort } from '../market/port.js';
import { aiTrajectories } from '../store/aiNativeStore.js';
import { aiModels, positions, settings, traders, trades } from '../store/repositories.js';
import { clearV4OpenFundingCacheForTest, warmOpenFundingHistory } from '../v4/index.js';
import { ACTIVE_TRADER_SETTINGS_KEY, TelegramBotController } from './telegramBot.js';
import {
  getTelegramRichTheme,
  TelegramNotifier,
  type TelegramInputRichMessage,
} from './telegramNotifier.js';
import { flattenRichMessageText, TELEGRAM_NOOP_CALLBACK } from './telegramRich.js';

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
  const rich = parsed.rich_message as TelegramInputRichMessage | undefined;
  return {
    method,
    body: parsed,
    text: rich ? flattenRichMessageText(rich) : String(parsed.text ?? ''),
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
      telegramEnabled: true,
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
    assert.equal(sent[1]?.method, 'sendRichMessage');
    assert.ok((sent[1]?.body.reply_markup as { keyboard?: unknown[] })?.keyboard?.length === 2);

    // 3. 点击旧版「📊 账户总览」按钮文本仍完全兼容 → 走原生富卡片，单机器人不展示多余切换按钮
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
    assert.equal(sent[1]?.method, 'sendRichMessage', '账户总览应走毫秒级原生富卡片而非默认发图');
    assert.ok(sent[1]!.text.includes('量化一号'));
    assert.ok(!sent[1]!.markupJson.includes('sw:ov:'), '仅 1 台机器人时不应显示冗余切换按钮');
    assert.ok(sent[1]!.markupJson.includes(`chart:ov:${trader.id}`), '总览底部应提供按需走势图按钮');

    // 4. 点击停止回调 → 先弹出二次确认（一次性口令 + 60 秒过期 + 取消在左中性色 + 确认在右 danger 红色）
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
    const askMsg = sent.find((s) => s.method === 'sendRichMessage' && s.text.includes('二次确认'));
    assert.ok(askMsg, '应弹出 60 秒二次确认卡片');
    assert.ok(askMsg.text.includes('60 秒内有效'));
    const askRow = (
      askMsg.body.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string; style?: string }>>;
      }
    ).inline_keyboard[0]!;
    assert.ok(askRow[0]!.text.includes('取消'), '取消按钮应排在左侧安全位防连点误触');
    assert.equal(askRow[0]!.style, undefined, '取消按钮应保持默认中性色');
    assert.ok(askRow[1]!.callback_data.startsWith('confirm:'), '确认按钮必须绑定一次性随机口令');
    assert.equal(askRow[1]!.style, 'danger', '停止确认按钮应标为原生 danger 红色');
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
    const askMsg2 = sent.find((s) => s.method === 'sendRichMessage' && s.text.includes('二次确认'))!;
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
      '📊 总览',
      '📈 持仓',
      '🏁 赛马',
      '🩺 诊断',
      '📋 成交',
      '🤖 列表',
      '☀️ 简报',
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
      assert.equal(sent.length, 2, `${cmds[i]} 应先发 typing 再秒回原生富卡片`);
      assert.equal(sent[0]!.method, 'sendChatAction');
      assert.equal(sent[0]!.body.action, 'typing');
      assert.equal(sent[1]!.method, 'sendRichMessage', `${cmds[i]} 默认应发极速原生富卡片而非图片`);
      const html = sent[1]!.text;
      if (!sent[1]!.body.rich_message) {
        assertBalancedTelegramHtml(html);
        assert.ok(!html.includes('<i>'), `${cmds[i]} 文案不得使用斜体中文标签`);
      }

      if (cmds[i] === '📊 总览') {
        // 默认只聚焦实盘「印钞机」，绝不把模拟盘 BTC / +$6.00 混杂进来
        assert.ok(html.includes('印钞机'));
        assert.ok(html.includes('+$2.25'), '账户总览应使用实时行情浮盈（XRP 空单 +$2.25）');
        assert.ok(html.includes('XRP'), '总览内应带持仓速览');
        assert.ok(!html.includes('纯量化对照'), '总览正文不得混杂未聚焦机器人');
        assert.ok(!html.includes('+$6.00'), '总览不得混入另一台机器人的浮盈');
        assert.ok(sent[1]!.markupJson.includes(`sw:ov:${paperTrader.id}`), '多机器人时底部应提供一键切换按钮');
        assert.ok(sent[1]!.markupJson.includes('"style":"primary"'), '当前聚焦机器人按钮应标为 primary');
      }
      if (cmds[i] === '📈 持仓') {
        assert.ok(html.includes('XRP') && html.includes('+$2.25'));
        assert.ok(html.includes('🛡️') && html.includes('已保本'), '保本止损应使用动态 🛡️ 护盾标签');
        assert.ok(!html.includes('BTC'), '默认持仓只展示当前聚焦机器人，不混杂另一台持仓');
      }
      if (cmds[i] === '🏁 赛马') {
        assert.ok(html.includes('收益赛马榜'));
        assert.ok(html.includes('印钞机') && html.includes('纯量化对照'));
        assert.ok(sent[1]!.markupJson.includes('race:pos') && sent[1]!.markupJson.includes('race:models'));
      }
      if (cmds[i] === '📋 成交') {
        // 印钞机暂无平仓，不会把纯量化对照的 SOL 成交混进来
        assert.ok(html.includes('印钞机'));
        assert.ok(html.includes('暂无已平仓记录'));
        assert.ok(!html.includes('SOL'));
      }
      if (cmds[i] === '🤖 列表') {
        // 默认列表浏览态零启停危险按钮（收进「⚙️ 启停控制」防误触）
        assert.ok(html.includes('印钞机') && html.includes('✦'));
        assert.ok(html.includes('纯量化对照'));
        assert.ok(sent[1]!.markupJson.includes(`pick:ov:${paperTrader.id}`));
        assert.ok(sent[1]!.markupJson.includes('traders:manage'), '列表底部应提供启停控制入口');
        assert.ok(!sent[1]!.markupJson.includes('ask:stop:'), '默认列表浏览态不得直接暴露停止危险按钮');
        assert.ok(!sent[1]!.markupJson.includes('ask:start:'), '默认列表浏览态不得直接暴露启动按钮');
      }
      if (cmds[i] === '☀️ 简报') {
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
    assert.equal(sent[1]?.method, 'sendRichMessage');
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
    assert.ok(manageEdit.markupJson.includes('"style":"danger"'), '运行中机器人的停止按钮应标为 danger');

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
    const liveWarnMsg = sent.find((s) => s.method === 'sendRichMessage' && s.text.includes('二次确认'));
    assert.ok(liveWarnMsg);
    assert.ok(liveWarnMsg.text.includes('实盘资金'), '实盘停机确认必须标明实盘资金风险');
    assert.ok(liveWarnMsg.text.includes('XRP'), '持仓中停机确认必须列出未平仓标的与后果');
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramBotController /race 三 Tab 原地切换、同前缀赛马机消歧与免费/未计价/TP=追踪展示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-race-'));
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

    const freeModel = aiModels.create({
      provider: 'openai',
      label: 'Hy4 Free',
      model: 'workbuddy-ai/hy4flash-free',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 2,
    });
    const m4Model = aiModels.create({
      provider: 'openai',
      label: 'MiniMax M4',
      model: 'workbuddy/minimax-m4',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 2,
    });

    const botA = traders.create({
      name: 'AI 原生 · MiniMax M4',
      exchangeAccountId: null,
      aiModelId: m4Model.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 50,
      dryRun: true,
      mode: 'ai_native',
      telegramEnabled: true,
    });
    const botB = traders.create({
      name: 'AI 原生 · Hy4 Flash',
      exchangeAccountId: null,
      aiModelId: freeModel.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 50,
      dryRun: true,
      mode: 'ai_native',
      telegramEnabled: true,
    });

    // 为 botB 插入一笔 TP=null 的限价挂单（追踪止盈）
    positions.insert({
      traderId: botB.id,
      symbol: 'ETHUSDT',
      side: 'long',
      quantity: 0.03,
      entryPrice: 1470,
      leverage: 10,
      liquidationPrice: null,
      marginUsed: 4.41,
      stopLoss: 1445,
      takeProfit: null,
      stopOrderId: null,
      tpOrderId: null,
      openReasoning: 'limit bid',
      status: 'pending',
      entryOrderId: 'ord-eth-1',
    });

    aiTrajectories.insert({
      traderId: botA.id,
      decisionRecordId: null,
      cycleNumber: 1,
      modelId: 'workbuddy/minimax-m4',
      regime: 'range',
      briefJson: '{}',
      toolTrace: [],
      reasoning: 'wait',
      decisions: [],
      riskVerdicts: [],
      promptTokens: 1000,
      completionTokens: 100,
      reasoningTokens: 0,
      cachedTokens: 800,
      costUsd: 0,
      latencyMs: 52_000,
      toolCallCount: 8,
      roundsUsed: 4,
    });
    aiTrajectories.insert({
      traderId: botB.id,
      decisionRecordId: null,
      cycleNumber: 1,
      modelId: 'workbuddy-ai/hy4flash-free',
      regime: 'range',
      briefJson: '{}',
      toolTrace: [],
      reasoning: 'wait',
      decisions: [],
      riskVerdicts: [],
      promptTokens: 1000,
      completionTokens: 100,
      reasoningTokens: 0,
      cachedTokens: 600,
      costUsd: 0,
      latencyMs: 61_000,
      toolCallCount: 6,
      roundsUsed: 3,
    });

    const controller = new TelegramBotController(notifier, {
      manager: {
        isRunning: () => true,
        statusOf: () => 'running',
        stopTrader: async () => undefined,
        prepareAndStartTraderAsync: async () => ({ ok: true as const, preflight: [] }),
        startTraderAsync: () => ({ ok: true as const, preflight: [] }),
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. /race 默认收益榜：同前缀机器名消歧（MiniMax M4 / Hy4 Flash）
    await controller.handleUpdate(
      { update_id: 301, message: { message_id: 301, date: nowSec, chat: { id: 10001 }, text: '/race' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const raceMsg = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(raceMsg.text.includes('MiniMax') && raceMsg.text.includes('Hy4'));
    assert.ok(raceMsg.text.includes('1挂'), '限价挂单应显示 1挂');
    const raceTabs = (
      raceMsg.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; style?: string }>> }
    ).inline_keyboard[0]!;
    assert.equal(raceTabs[0]!.style, 'primary');
    assert.equal(raceTabs[1]!.style, undefined);

    // 2. 切到 race:pos → 原地展示 ETH 限价挂单与 TP=追踪
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 302,
        callback_query: { id: 'cb-rp', data: 'race:pos', message: { message_id: 301, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const posEdit = sent.find((s) => s.method === 'editMessageText')!;
    assert.ok(posEdit.text.includes('ETH') && posEdit.text.includes('1470') && posEdit.text.includes('追踪'));

    // 3. 切到 race:models → Hy4 显示「免费」，MiniMax M4 显示「未计价」，均速显示 52s / 61s
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 303,
        callback_query: { id: 'cb-rm', data: 'race:models', message: { message_id: 301, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const modelEdit = sent.find((s) => s.method === 'editMessageText')!;
    assert.ok(modelEdit.text.includes('52s') && modelEdit.text.includes('未计价'));
    assert.ok(modelEdit.text.includes('61s') && modelEdit.text.includes('免费'));

    // 4. 总览底部切换条消歧：不再出现两个相同的「AI 原生」按钮
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 304, message: { message_id: 304, date: nowSec, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const ovMsg = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(ovMsg.markupJson.includes('MiniMax M4') && ovMsg.markupJson.includes('Hy4 Flash'));

    // 5. 主题默认方案 A (pills，零 <mark>)，支持 /theme 切到方案 D (bar) 并即时生效，ui:noop 静默不发 typing
    assert.equal(getTelegramRichTheme(), 'pills');
    const rawOvA = JSON.stringify(ovMsg.body.rich_message);
    assert.ok(!rawOvA.includes('"type":"marked"'), '正式卡片严禁使用低对比度 <mark>');

    // 装饰型胶囊点击 ui:noop / demo:noop → 仅 answerCallbackQuery，零 typing 闪烁
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 305,
        callback_query: { id: 'cb-noop', data: TELEGRAM_NOOP_CALLBACK, message: { message_id: 304, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.deepEqual(sent.map((s) => s.method), ['answerCallbackQuery']);

    // /theme 打开样式选择器 → 切换为方案 D (bar)
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 306, message: { message_id: 306, date: nowSec, chat: { id: 10001 }, text: '/theme' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(sent[1]!.text.includes('方案 A · 鲜亮胶囊'));

    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 307,
        callback_query: { id: 'cb-bar', data: 'theme:set:bar', message: { message_id: 306, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(getTelegramRichTheme(), 'bar');

    // 切到 D 后 /overview 渲染顶部 buttons 色条与 link 轻链，且零 <mark>
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 308, message: { message_id: 308, date: nowSec, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const rawOvD = JSON.stringify(sent[1]!.body.rich_message);
    assert.ok(rawOvD.includes('"type":"buttons"'), '方案 D 应包含顶部色条 buttons 块');
    assert.ok(rawOvD.includes('"style":"link"'), '方案 D 应包含无边框 link 轻链');
    assert.ok(!rawOvD.includes('"type":"marked"'));

    // 控制抽屉内 theme:toggle:manage 一键切回方案 A
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 309,
        callback_query: { id: 'cb-tog', data: 'theme:toggle:manage', message: { message_id: 308, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(getTelegramRichTheme(), 'pills');

    // /notify 打开按机器人 TG 订阅管理面板 → 点击关闭 botB → 验证落库生效且 /race 不再展示 botB → 再点恢复
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 310, message: { message_id: 310, date: nowSec, chat: { id: 10001 }, text: '/notify' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(sent[1]!.text.includes('机器人 TG 按需订阅'));
    assert.ok(!JSON.stringify(sent[1]!.body.rich_message).includes('"type":"marked"'));

    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 311,
        callback_query: {
          id: 'cb-botb-off',
          data: `notify:bot:${botB.id}`,
          message: { message_id: 310, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(traders.get(botB.id)?.telegramEnabled, false);

    // 关闭后，尝试通过历史按钮切到 botB 或启停 botB 必须被拦下
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 312,
        callback_query: {
          id: 'cb-sw-disabled',
          data: `sw:ov:${botB.id}`,
          message: { message_id: 310, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(
      sent.some((c) => c.method === 'answerCallbackQuery' && String(c.body.text ?? '').includes('未开启 TG')),
      '未开启 TG 开关的机器人应被交互拦截',
    );

    // 再次点击恢复 botB 的 TG 开关
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 313,
        callback_query: {
          id: 'cb-botb-on',
          data: `notify:bot:${botB.id}`,
          message: { message_id: 310, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.equal(traders.get(botB.id)?.telegramEnabled, true);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramBotController V4.5 机构组合总览/持仓/简报/赛马展示与全链路零 #id 泄露守卫', async () => {
  // 覆盖 V4.5 新增的市场姿态、三引擎结构、回撤制动、再平衡落袋止盈标签，以及防历史 #id 编号泄露回归
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-v45-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const vault = new Vault(randomBytes(32));
    const sent: Array<ReturnType<typeof parseMockTelegramCall>> = [];
    let rejectRich = false;

    const notifier = new TelegramNotifier(vault, {
      fetchImpl: async (url, init) => {
        const call = parseMockTelegramCall(url, init);
        sent.push(call);
        if (rejectRich && (call.method === 'sendRichMessage' || (call.method === 'editMessageText' && call.body.rich_message))) {
          return {
            ok: false,
            status: 400,
            text: async () => '{"ok":false,"description":"Bad Request: unsupported rich_message"}',
          };
        }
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

    const v4Trader = traders.create({
      name: 'V4 旗舰自适应组合',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      dryRun: true,
      mode: 'portfolio_quant',
      telegramEnabled: true,
    });
    traders.setAgentConfig(v4Trader.id, JSON.stringify({ managedRiskProfile: 'adaptive' }));

    // 写入 V4.5 v2 持久化状态（含市场姿态、三引擎权重、回撤制动、智能挂单与未结资金费）
    settings.set(
      `v4_portfolio_state:${v4Trader.id}`,
      JSON.stringify({
        version: 2,
        lastTrendRebalanceMs: Date.now() - 3_600_000,
        lastCarryRebalanceMs: Date.now() - 6 * 3_600_000,
        lastCsmomRebalanceMs: Date.now() - 3_600_000,
        lastAppliedProfile: 'adaptive',
        heldCarryLongs: ['ETHUSDT', 'SOLUSDT'],
        heldCarryShorts: ['DOGEUSDT'],
        cachedTrendWeights: { BTCUSDT: 0.35, ETHUSDT: 0.25 },
        cachedCarryWeights: { ETHUSDT: 0.22, SOLUSDT: 0.18, DOGEUSDT: -0.25 },
        cachedCsmomWeights: { BTCUSDT: 0.12, AVAXUSDT: -0.15 },
        regimeSnapshot: {
          regime: 'range_carry',
          regimeLabel: '震荡套利收息',
          postureSummary: '趋势动能放缓，自动侧重资金费收息',
          realizedVolPct: 33.4,
          targetVolPct: 40,
          volScale: 1.15,
        },
        drawdownState: {
          currentDrawdownPct: 14.5,
          brakeState: 'caution',
          brakeScale: 0.75,
          brakeLabel: '轻度减速',
        },
        executionStats: {
          totalOrders: 20,
          makerFills: 16,
          takerFallbacks: 4,
          estimatedFeeSavedUsd: 2.35,
        },
        openAccruedFundingUsd: 4.18,
        lastUpdatedAt: new Date().toISOString(),
      }),
    );

    // 持仓：无固定止盈（V4 必须渲染「再平衡落袋」而非「追踪 / 无固定」）
    positions.insert({
      traderId: v4Trader.id,
      symbol: 'ETHUSDT',
      side: 'long',
      quantity: 0.2,
      entryPrice: 3000,
      leverage: 3,
      liquidationPrice: null,
      marginUsed: 200,
      stopLoss: 2460,
      takeProfit: null,
      stopOrderId: 'sl-v4-eth',
      tpOrderId: null,
      openReasoning: 'V4 rebalance',
    });
    positions.insert({
      traderId: v4Trader.id,
      symbol: 'DOGEUSDT',
      side: 'short',
      quantity: 1000,
      entryPrice: 0.2,
      leverage: 3,
      liquidationPrice: null,
      marginUsed: 66.67,
      stopLoss: 0.244,
      takeProfit: null,
      stopOrderId: null,
      tpOrderId: null,
      openReasoning: 'V4 limit',
      status: 'pending',
      entryOrderId: 'ord-v4-doge',
    });

    let running = true;
    const controller = new TelegramBotController(notifier, {
      manager: {
        isRunning: () => running,
        statusOf: () => (running ? 'running' : 'stopped'),
        stopTrader: async () => {
          running = false;
        },
        prepareAndStartTraderAsync: async () => {
          running = true;
          return { ok: true as const, preflight: [] };
        },
        startTraderAsync: () => {
          running = true;
          return { ok: true as const, preflight: [] };
        },
      },
      publicConnection: {
        market: {
          ticker24h: async () => [{ symbol: 'ETHUSDT', lastPrice: '3120.00' }],
        } as unknown as NonNullable<ConstructorParameters<typeof TelegramBotController>[1]['publicConnection']>['market'],
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const idLeak = `#${v4Trader.id}`;

    // 1. /overview：展示 0 Token · V4 机构组合 · 智能动态 · 旗舰 + 市场姿态 + 三引擎 + 回撤制动 + 挂单省费 + 未结资金费
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 401, message: { message_id: 401, date: nowSec, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const ovRich = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(ovRich.text.includes('V4 旗舰自适应组合'));
    assert.ok(ovRich.text.includes('0 Token · 量化组合 · 智能动态 · 旗舰'));
    assert.ok(ovRich.text.includes('震荡套利收息') && ovRich.text.includes('自动侧重资金费收息'));
    assert.ok(ovRich.text.includes('资金费 2多1空 · 趋势 2多 · 动量 1多1空'));
    assert.ok(ovRich.text.includes('轻度减速 75%'), '激活中的回撤制动必须在总览显式提醒');
    assert.ok(ovRich.text.includes('挂单率 80.00%') && ovRich.text.includes('省费 $2.35'));
    assert.ok(ovRich.text.includes('+$4.18'), '未结资金费应在总览可见');
    assert.ok(!ovRich.text.includes(idLeak), '总览不得泄露内部编号');

    // 2. /positions：V4 仓位与挂单止盈显示「再平衡落袋」且绝不出现「追踪 / 无固定」，同时带引擎归因（ETH=多引擎共振）
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 402, message: { message_id: 402, date: nowSec, chat: { id: 10001 }, text: '/positions' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const posRich = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(posRich.text.includes('再平衡落袋'), 'V4 持仓止盈列必须展示「再平衡落袋」');
    assert.ok(!posRich.text.includes('追踪 / 无固定'), 'V4 持仓不得退回通用「追踪 / 无固定」');
    assert.ok(posRich.text.includes('多引擎共振'), '同时被趋势和资金费选中的 ETH 应标注多引擎共振');
    assert.ok(posRich.text.includes('震荡套利收息') && posRich.text.includes('轻度减速 75%'));
    assert.ok(!posRich.text.includes(idLeak));

    // 3. /report：今日简报聚焦 V4 机器人时附带姿态、三引擎、制动与未结资金费
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 403, message: { message_id: 403, date: nowSec, chat: { id: 10001 }, text: '/report' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const repRich = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(repRich.text.includes('智能动态 · 旗舰'));
    assert.ok(repRich.text.includes('震荡套利收息'));
    assert.ok(repRich.text.includes('资金费 2多1空 · 趋势 2多 · 动量 1多1空'));
    assert.ok(repRich.text.includes('轻度减速 75%'));
    assert.ok(repRich.text.includes('+$4.18'));
    assert.ok(!repRich.text.includes(idLeak));

    // 4. /race (models tab)：展示紧凑 V4 档位短签 V4·动态
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 404,
        callback_query: { id: 'cb-v4-race', data: 'race:models', message: { message_id: 403, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const raceModelEdit = sent.find((s) => s.method === 'editMessageText')!;
    assert.ok(raceModelEdit.text.includes('组合·动态'));

    // 5. 切为 HTML 回退路径，验证 /traders、启停管理、二次确认与执行进度全链路零 #id 泄露且 HTML 严格配对
    rejectRich = true;
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 405, message: { message_id: 405, date: nowSec, chat: { id: 10001 }, text: '/traders' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const tradersHtml = sent.find((s) => s.method === 'sendMessage')!;
    assertBalancedTelegramHtml(tradersHtml.text);
    assert.ok(tradersHtml.text.includes('V4 旗舰自适应组合'));
    assert.ok(!tradersHtml.text.includes(idLeak), '机器人列表 HTML 不得包含内部 #id');
    assert.ok(!tradersHtml.markupJson.includes(`"text":"⏸ 停止 ${idLeak}`));

    // 展开启停控制
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 406,
        callback_query: { id: 'cb-v4-mgr', data: 'traders:manage', message: { message_id: 405, chat: { id: 10001 } } },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const mgrHtml = sent.find((s) => s.method === 'editMessageText' && typeof s.body.text === 'string')!;
    assertBalancedTelegramHtml(mgrHtml.text);
    assert.ok(!mgrHtml.text.includes(idLeak), '启停控制视图不得泄露 #id');
    assert.ok(!mgrHtml.markupJson.includes(`停止 ${idLeak}`), '启停按钮文案不得泄露 #id');

    // 触发停止二次确认 → 必须使用精确 trader.name，零 #id，且保留 60 秒口令 + 左侧取消 + 右侧 danger 确认
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 407,
        callback_query: {
          id: 'cb-v4-ask-stop',
          data: `ask:stop:${v4Trader.id}`,
          message: { message_id: 405, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const askHtml = sent.find((s) => s.method === 'sendMessage')!;
    assertBalancedTelegramHtml(askHtml.text);
    assert.ok(askHtml.text.includes('V4 旗舰自适应组合'), '停止确认卡片必须展示精确 trader.name');
    assert.ok(!askHtml.text.includes(idLeak), '停止确认卡片严禁泄露 #id');
    const askRow = (
      askHtml.body.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string; style?: string }>>;
      }
    ).inline_keyboard[0]!;
    assert.ok(askRow[0]!.text.includes('取消') && askRow[0]!.style === undefined);
    assert.ok(!askRow[1]!.text.includes(idLeak), '确认停止按钮文案不得泄露 #id');
    assert.equal(askRow[1]!.style, 'danger');
    const stopNonceCb = askRow[1]!.callback_data;

    // 执行确认停止 → 进度态与完成态均展示精确 trader.name 且零 #id
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 408,
        callback_query: {
          id: 'cb-v4-cfm-stop',
          data: stopNonceCb,
          message: { message_id: 406, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 5,
    );
    const stopEdits = sent.filter((s) => s.method === 'editMessageText' && typeof s.body.text === 'string');
    assert.ok(stopEdits.length >= 2);
    for (const e of stopEdits) {
      assertBalancedTelegramHtml(e.text);
      assert.ok(e.text.includes('V4 旗舰自适应组合'));
      assert.ok(!e.text.includes(idLeak), `停止过程与结果不得泄露 #id：${e.text}`);
    }

    // 触发启动二次确认 → 执行确认启动同样零 #id
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 409,
        callback_query: {
          id: 'cb-v4-ask-start',
          data: `ask:start:${v4Trader.id}`,
          message: { message_id: 405, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 10,
    );
    const askStartHtml = sent.find((s) => s.method === 'sendMessage')!;
    assertBalancedTelegramHtml(askStartHtml.text);
    assert.ok(askStartHtml.text.includes('V4 旗舰自适应组合'));
    assert.ok(!askStartHtml.text.includes(idLeak), '启动确认卡片严禁泄露 #id');
    const startRow = (
      askStartHtml.body.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string; style?: string }>>;
      }
    ).inline_keyboard[0]!;
    assert.ok(!startRow[1]!.text.includes(idLeak), '确认启动按钮文案不得泄露 #id');
    assert.equal(startRow[1]!.style, 'success');

    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 410,
        callback_query: {
          id: 'cb-v4-cfm-start',
          data: startRow[1]!.callback_data,
          message: { message_id: 407, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec + 12,
    );
    const startEdits = sent.filter((s) => s.method === 'editMessageText' && typeof s.body.text === 'string');
    assert.ok(startEdits.length >= 2);
    for (const e of startEdits) {
      assertBalancedTelegramHtml(e.text);
      assert.ok(e.text.includes('V4 旗舰自适应组合'));
      assert.ok(!e.text.includes(idLeak), `启动过程与结果不得泄露 #id：${e.text}`);
    }

    // 6. 验证总览 HTML 回退卡片使用 🏦（而非 💎）展示未结资金费，避免与低费损 💎 碰撞
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 411, message: { message_id: 411, date: nowSec + 15, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec + 15,
    );
    const ovHtml = sent.find((s) => s.method === 'sendMessage')!;
    assertBalancedTelegramHtml(ovHtml.text);
    assert.ok(ovHtml.text.includes('🏦 未结资金费'), '总览卡片未结资金费应使用 🏦 避免与 💎 费损碰撞');
    assert.ok(!ovHtml.text.includes('💎 未结资金费'));
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramBotController 模拟盘净值/累计盈亏与实时未结资金费 1:1 守恒，实盘严格 0 双计', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-funding-parity-'));
  try {
    clearV4OpenFundingCacheForTest();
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
    const paperV4 = traders.create({
      name: 'V4 模拟资金费一致',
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
    const liveV4 = traders.create({
      name: 'V4 实盘零双计',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      dryRun: false,
      mode: 'portfolio_quant',
      telegramEnabled: true,
    });

    const nowMs = Date.now();
    const openedIso = new Date(nowMs - 24 * 3_600_000).toISOString();
    for (const bot of [paperV4, liveV4]) {
      const pid = positions.insert({
        traderId: bot.id,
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
        openReasoning: 'V4 funding parity test',
      });
      getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', openedIso, pid);
    }

    // 预热 SOLUSDT 负资金费历史：多头 1000U × (-0.001) × 2 次结算 → +$2.00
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
          // 现价等于入场价（浮盈 $0），净值变化纯粹反映纸面未结资金费 +$2.00
          ticker24h: async () => [{ symbol: 'SOLUSDT', lastPrice: '100.00' }],
        } as unknown as NonNullable<ConstructorParameters<typeof TelegramBotController>[1]['publicConnection']>['market'],
      },
    });

    const nowSec = Math.floor(nowMs / 1000);

    // 1. 聚焦模拟盘：净值 $1002.00、累计 +$2.00、未结资金费 +$2.00 与 Web 1:1 一致
    settings.set(ACTIVE_TRADER_SETTINGS_KEY, String(paperV4.id));
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 501, message: { message_id: 501, date: nowSec, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const paperOv = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(paperOv.text.includes('$1002.00'), `模拟盘净值应计入 +$2.00 未结资金费，实际：${paperOv.text}`);
    assert.ok(paperOv.text.includes('+$2.00'), `模拟盘累计与未结资金费应为 +$2.00，实际：${paperOv.text}`);

    // 2. 聚焦实盘：净值保持 $1000.00，绝不双计纸面未结资金费
    settings.set(ACTIVE_TRADER_SETTINGS_KEY, String(liveV4.id));
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 502, message: { message_id: 502, date: nowSec, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    const liveOv = sent.find((s) => s.method === 'sendRichMessage')!;
    assert.ok(liveOv.text.includes('$1000.00'), `实盘净值必须保持 $1000.00 零双计，实际：${liveOv.text}`);
    assert.ok(!liveOv.text.includes('$1002.00'), '实盘净值严禁双计未结资金费');
    assert.ok(!liveOv.text.includes('持仓未结资金费'), '实盘总览不应显示纸面未结资金费行');
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramBotController V5 四引擎文案 + crisisBetaClampActive 护盾与 🛡️ 去重 + 存量 v1/v2 三引擎向后兼容', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-v5-surface-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const vault = new Vault(randomBytes(32));
    const sent: Array<ReturnType<typeof parseMockTelegramCall>> = [];
    let rejectRich = false;

    const notifier = new TelegramNotifier(vault, {
      fetchImpl: async (url, init) => {
        const call = parseMockTelegramCall(url, init);
        sent.push(call);
        if (rejectRich && (call.method === 'sendRichMessage' || (call.method === 'editMessageText' && call.body.rich_message))) {
          return {
            ok: false,
            status: 400,
            text: async () => '{"ok":false,"description":"Bad Request: unsupported rich_message"}',
          };
        }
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

    const v5CrisisBot = traders.create({
      name: 'V5 危机防御组合',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      dryRun: true,
      mode: 'portfolio_quant',
      telegramEnabled: true,
    });
    traders.setAgentConfig(v5CrisisBot.id, JSON.stringify({ managedRiskProfile: 'adaptive' }));
    settings.set(
      `v4_portfolio_state:${v5CrisisBot.id}`,
      JSON.stringify({
        version: 3,
        lastTrendRebalanceMs: Date.now() - 3_600_000,
        lastCarryRebalanceMs: Date.now() - 3_600_000,
        lastCsmomRebalanceMs: Date.now() - 3_600_000,
        lastFlowAttnRebalanceMs: Date.now() - 3_600_000,
        lastAppliedProfile: 'adaptive',
        cachedTrendWeights: { BTCUSDT: 0.30 },
        cachedCarryWeights: { ETHUSDT: 0.25, DOGEUSDT: -0.25 },
        cachedCsmomWeights: { SOLUSDT: 0.15, XRPUSDT: -0.15 },
        cachedFlowAttnWeights: { AVAXUSDT: 0.20, ADAUSDT: -0.20 },
        crisisClampActive: true,
        regimeSnapshot: {
          regime: 'defensive',
          regimeLabel: '危机防御',
          postureSummary: '72h 跨截面相关性飙升，方向舱已钳制',
          meanAbsTrendSignal: 0.48,
          realizedVolPct: 37.2,
          targetVolPct: 40,
          volScale: 1.45,
          dirVolScale: 0.55,
          neutVolScale: 1.45,
          crisisBetaClampActive: true,
          crisisBetaClampScale: 0.35,
          corr72h: 0.81,
          computedAtMs: Date.now(),
        },
        drawdownState: {
          highWaterEquityUsd: 1050,
          currentDrawdownPct: 4.8,
          brakeState: 'normal',
          brakeScale: 1,
          brakeLabel: '正常 100%',
          updatedAtMs: Date.now(),
        },
        executionStats: {
          totalOrders: 10,
          makerFills: 8,
          takerFallbacks: 2,
          estimatedFeeSavedUsd: 1.25,
        },
        lastUpdatedAt: new Date().toISOString(),
      }),
    );

    positions.insert({
      traderId: v5CrisisBot.id,
      symbol: 'AVAXUSDT',
      side: 'long',
      quantity: 10,
      entryPrice: 30,
      leverage: 3,
      liquidationPrice: 20,
      marginUsed: 100,
      stopLoss: 24,
      takeProfit: null,
      stopOrderId: 'sl-v5-avax',
      tpOrderId: null,
      openReasoning: 'V5 flow_attn',
    });

    const v5CalmBot = traders.create({
      name: 'V5 常态四引擎',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      dryRun: true,
      mode: 'portfolio_quant',
      telegramEnabled: true,
    });
    traders.setAgentConfig(v5CalmBot.id, JSON.stringify({ managedRiskProfile: 'adaptive' }));
    settings.set(
      `v4_portfolio_state:${v5CalmBot.id}`,
      JSON.stringify({
        version: 3,
        lastTrendRebalanceMs: Date.now() - 3_600_000,
        lastCarryRebalanceMs: Date.now() - 3_600_000,
        lastCsmomRebalanceMs: Date.now() - 3_600_000,
        lastFlowAttnRebalanceMs: Date.now() - 3_600_000,
        lastAppliedProfile: 'adaptive',
        cachedTrendWeights: { BTCUSDT: 0.25 },
        cachedCarryWeights: { ETHUSDT: 0.25, DOGEUSDT: -0.25 },
        cachedCsmomWeights: { SOLUSDT: 0.15, XRPUSDT: -0.15 },
        cachedFlowAttnWeights: { AVAXUSDT: 0.20 },
        crisisClampActive: false,
        regimeSnapshot: {
          regime: 'balanced_growth',
          regimeLabel: '均衡复合增长',
          postureSummary: 'Dual-Pod 均衡运行',
          meanAbsTrendSignal: 0.45,
          realizedVolPct: 35.0,
          targetVolPct: 40,
          volScale: 1.2,
          dirVolScale: 0.7,
          neutVolScale: 1.2,
          crisisBetaClampActive: false,
          crisisBetaClampScale: 1.0,
          corr72h: 0.45,
          computedAtMs: Date.now(),
        },
        lastUpdatedAt: new Date().toISOString(),
      }),
    );

    const legacyV2Bot = traders.create({
      name: 'V4.5 存量三引擎',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      dryRun: true,
      mode: 'portfolio_quant',
      telegramEnabled: true,
    });
    settings.set(
      `v4_portfolio_state:${legacyV2Bot.id}`,
      JSON.stringify({
        version: 2,
        lastTrendRebalanceMs: Date.now() - 3_600_000,
        lastCarryRebalanceMs: Date.now() - 3_600_000,
        lastCsmomRebalanceMs: Date.now() - 3_600_000,
        lastAppliedProfile: 'balanced',
        cachedTrendWeights: { BTCUSDT: 0.25 },
        cachedCarryWeights: { ETHUSDT: 0.25, DOGEUSDT: -0.25 },
        cachedCsmomWeights: { SOLUSDT: 0.15 },
        regimeSnapshot: {
          regime: 'balanced_growth',
          regimeLabel: '均衡复合增长',
          postureSummary: '三引擎运行',
          realizedVolPct: 31.0,
          targetVolPct: 32,
          volScale: 1.0,
          computedAtMs: Date.now(),
        },
        lastUpdatedAt: new Date().toISOString(),
      }),
    );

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
          ticker24h: async () => [{ symbol: 'AVAXUSDT', lastPrice: '31.50' }],
        } as unknown as NonNullable<ConstructorParameters<typeof TelegramBotController>[1]['publicConnection']>['market'],
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    let updateId = 600;
    const ask = async (cmd: string, wantHtml: boolean) => {
      rejectRich = wantHtml;
      sent.length = 0;
      updateId += 1;
      await controller.handleUpdate(
        { update_id: updateId, message: { message_id: updateId, date: nowSec, chat: { id: 10001 }, text: cmd } },
        '123:TOKEN',
        '10001',
        nowSec,
      );
      const msg = sent.find((s) => s.method === (wantHtml ? 'sendMessage' : 'sendRichMessage'))!;
      assert.ok(msg, `${cmd} (${wantHtml ? 'HTML' : 'Rich'}) 应有输出`);
      if (wantHtml) assertBalancedTelegramHtml(msg.text);
      return msg.text;
    };

    // 1. V5 危机护盾触发：/overview, /positions, /report 在 Rich + HTML 均展示「四引擎」+「🛡️ 错向贝塔护盾触发」，且单卡仅 1 枚 🛡️
    settings.set(ACTIVE_TRADER_SETTINGS_KEY, String(v5CrisisBot.id));
    for (const cmd of ['/overview', '/positions', '/report'] as const) {
      for (const wantHtml of [false, true] as const) {
        const out = await ask(cmd, wantHtml);
        assert.ok(out.includes('四引擎'), `${cmd} (${wantHtml ? 'HTML' : 'Rich'}) 应显示四引擎：${out}`);
        assert.equal(out.includes('三引擎'), false, `${cmd} 不得残留三引擎`);
        assert.ok(out.includes('资金流 1多1空'), `${cmd} 应包含第 4 引擎资金流计数`);
        assert.ok(out.includes('🛡️ 错向贝塔护盾触发'), `${cmd} 危机触发时必须展示错向贝塔护盾提示`);
        const shieldCount = (out.match(/🛡️/g) ?? []).length;
        assert.equal(shieldCount, 1, `${cmd} (${wantHtml ? 'HTML' : 'Rich'}) 防御姿态与危机护盾不得重复渲染两个 🛡️`);
        assert.ok(out.includes('🧭'), `${cmd} 防御姿态在危机护盾触发时应回退 🧭 实现 🛡️ 去重`);
      }
    }

    // 2. V5 常态四引擎（crisisBetaClampActive: false）：显示「四引擎」，严格零护盾行噪音
    settings.set(ACTIVE_TRADER_SETTINGS_KEY, String(v5CalmBot.id));
    for (const cmd of ['/overview', '/positions', '/report'] as const) {
      const richOut = await ask(cmd, false);
      assert.ok(richOut.includes('四引擎'), `${cmd} 常态 V5 应显示四引擎`);
      assert.equal(richOut.includes('三引擎'), false);
      assert.equal(richOut.includes('错向贝塔护盾触发'), false, `${cmd} 常规态严禁渲染危机护盾噪音`);
      assert.equal(richOut.includes('危机护盾'), false);
    }

    // 3. 存量 v2 三引擎（无 flowAttn、无危机护盾）：优雅显示「三引擎」，零护盾噪音
    settings.set(ACTIVE_TRADER_SETTINGS_KEY, String(legacyV2Bot.id));
    for (const cmd of ['/overview', '/positions', '/report'] as const) {
      const htmlOut = await ask(cmd, true);
      assert.ok(htmlOut.includes('三引擎'), `${cmd} 存量 v2 应向后兼容显示三引擎`);
      assert.equal(htmlOut.includes('四引擎'), false);
      assert.equal(htmlOut.includes('错向贝塔护盾触发'), false);
    }
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramBotController 严格按机器人级 telegramEnabled 隔离响应，并支持动量狙击总览遥测', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tgbot-optin-'));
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
      provider: 'custom',
      label: 'magpie',
      model: 'workbuddy/deepseek-v4.1-flash',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 1,
    });
    const mutedA = traders.create({
      name: '量化组合 · 100U 平衡',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 240,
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
      telegramEnabled: false,
    });

    const controller = new TelegramBotController(notifier, {
      manager: {
        isRunning: () => true,
        statusOf: () => 'running',
        stopTrader: async () => undefined,
        prepareAndStartTraderAsync: async () => ({ ok: true as const, preflight: [] }),
        startTraderAsync: () => ({ ok: true as const, preflight: [] }),
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. 0 台开启 TG 时，/overview 与 /traders 返回空状态引导，不泄露任何已关机/静默机
    sent.length = 0;
    await controller.handleUpdate(
      { update_id: 1, message: { message_id: 1, date: nowSec, chat: { id: 10001 }, text: '/overview' } },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(sent[1]!.text.includes('均未开启 Telegram 开关'));
    assert.equal(sent[1]!.text.includes('量化组合'), false);

    // 2. 仅打开 动量狙击 · DS4.1 Flash 的 TG 开关 → /overview、/traders、/race 只出现它，完全隐藏 mutedA
    traders.setTelegramEnabled(sniperBot.id, true);
    for (const cmd of ['/overview', '/traders', '/race'] as const) {
      sent.length = 0;
      await controller.handleUpdate(
        { update_id: 10, message: { message_id: 10, date: nowSec, chat: { id: 10001 }, text: cmd } },
        '123:TOKEN',
        '10001',
        nowSec,
      );
      const out = sent[1]!.text;
      if (cmd === '/race') {
        assert.ok(out.includes('动量狙击'), `${cmd} 应响应已开启 TG 开关的机器人`);
      } else {
        assert.ok(out.includes('动量狙击 · DS4.1 Flash'), `${cmd} 应响应已开启 TG 开关的机器人`);
      }
      assert.equal(out.includes('量化组合'), false, `${cmd} 绝不能响应或暴露未开启 TG 开关的机器人`);
      if (cmd === '/overview') {
        assert.ok(out.includes('狙击档位 / 热力'), '动量狙击总览应展示热力与上下文记忆指标');
      }
    }

    // 3. 尝试用旧回调停掉未开启 TG 的 mutedA 必须被拒绝
    sent.length = 0;
    await controller.handleUpdate(
      {
        update_id: 20,
        callback_query: {
          id: 'cb-ask-muted',
          data: `ask:stop:${mutedA.id}`,
          message: { message_id: 20, chat: { id: 10001 } },
        },
      },
      '123:TOKEN',
      '10001',
      nowSec,
    );
    assert.ok(
      sent.some((c) => c.method === 'answerCallbackQuery' && String(c.body.text ?? '').includes('已关闭 TG 通知')),
      '已关闭 TG 通知的机器人必须拒绝启停回调',
    );
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
