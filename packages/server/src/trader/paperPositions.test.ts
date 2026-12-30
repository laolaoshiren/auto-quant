/**
 * 模拟盘保护单触发结算行为测试（2026-12-04 巡检 #4 在 #22 HUSDT 实测抓获的 BUG 回归护栏）：
 *
 * 验证 `settleDryRunPositionsForTrader` 在标记价触发止损或止盈后：
 *   1. 将触发的那张保护单立即标记为 `FILLED` 并回填 `avgPrice` / `filledQty` / `fee`；
 *   2. 将同标的对侧未触发保护单立即标记为 `CANCELED`（`system_reconcile`），零幽灵 `NEW` 残留；
 *   3. 向 `bookClosedPosition` 透传 `triggeredOrderId`（写入 `trades.exit_order_id`）；
 *   4. 同轮同时穿过止损与止盈时保守止损优先（止损单 `FILLED`、止盈单 `CANCELED`）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { closeDb, initDb } from '../db/index.js';
import {
  aiModels,
  orders as orderStore,
  positions as positionStore,
  traders as traderStore,
} from '../store/repositories.js';
import type { BrokerPort } from './brokerPort.js';
import {
  settleDryRunPositionsForTrader,
  type DryRunStopWatermarkAnchor,
} from './paperPositions.js';

let workDir = '';
let traderId = 0;
let modelId = 0;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-paper-pos-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const mod = aiModels.create({
    provider: 'deepseek',
    label: 'paper-test-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  modelId = mod.id;
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const created = traderStore.create({
    name: `PaperTest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    mode: 'quant',
    initialEquity: 100,
    paperStartingBalance: 100,
    dryRun: true,
    cycleIntervalMinutes: 15,
  });
  traderId = created.id;
});

function fakeBrokerWithMarks(marks: Record<string, number>): BrokerPort {
  return {
    getMarkPrice: async (symbol: string) => marks[symbol] ?? 0,
  } as unknown as BrokerPort;
}

function seedPaperPositionWithProtections(input: {
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  stopOrderId: string;
  tpOrderId: string;
}) {
  const closeSide: 'BUY' | 'SELL' = input.side === 'long' ? 'SELL' : 'BUY';
  positionStore.insert({
    traderId,
    symbol: input.symbol,
    side: input.side,
    quantity: input.quantity,
    entryPrice: input.entryPrice,
    leverage: 9,
    liquidationPrice: null,
    marginUsed: (input.entryPrice * input.quantity) / 9,
    stopLoss: input.stopLoss,
    takeProfit: input.takeProfit,
    stopOrderId: input.stopOrderId,
    tpOrderId: input.tpOrderId,
    entryOrderId: `entry-${input.symbol}`,
    openReasoning: 'test',
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: input.stopOrderId,
    clientOrderId: `sl-${input.stopOrderId}`,
    symbol: input.symbol,
    side: closeSide,
    type: 'STOP_MARKET',
    purpose: 'stop_loss',
    quantity: input.quantity,
    price: null,
    stopPrice: input.stopLoss,
    status: 'NEW',
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: input.tpOrderId,
    clientOrderId: `tp-${input.tpOrderId}`,
    symbol: input.symbol,
    side: closeSide,
    type: 'LIMIT',
    purpose: 'take_profit',
    quantity: input.quantity,
    price: input.takeProfit,
    stopPrice: null,
    status: 'NEW',
  });
}

test('★★★ 模拟盘空头止损触发：止损单立刻标 FILLED 并回填价/量/费，止盈单立刻标 CANCELED，零 NEW 残留', async () => {
  seedPaperPositionWithProtections({
    symbol: 'HUSDT',
    side: 'short',
    quantity: 15070,
    entryPrice: 0.005635,
    stopLoss: 0.00528,
    takeProfit: 0.00459,
    stopOrderId: '179637959828804',
    tpOrderId: '179636275039403',
  });

  const bookedCalls: Array<{ reason: string; exitPrice: number; exitOrderId?: string | null }> = [];
  const remainingMarks = await settleDryRunPositionsForTrader({
    traderId,
    broker: fakeBrokerWithMarks({ HUSDT: 0.0052853 }),
    dryRunRoundTripFee: (exitPrice, qty) => {
      const total = exitPrice * qty * 0.001;
      return { entryFee: total / 2, exitFee: total / 2 };
    },
    bookClosedPosition: async (local, reason, exitPrice, _exitFee, _entryFee, exitOrderId) => {
      bookedCalls.push({ reason, exitPrice, exitOrderId });
      positionStore.close(local.id);
    },
    onInfo: () => undefined,
    onWarn: () => undefined,
  });

  assert.equal(remainingMarks.length, 0);
  assert.equal(bookedCalls.length, 1);
  assert.equal(bookedCalls[0]!.reason, 'stop_loss');
  const expectedSlFill = 0.00528 * (1 + 0.0012); // 山寨空头市价止损按默认 12bps 保守滑点上浮
  assert.ok(
    Math.abs(bookedCalls[0]!.exitPrice - expectedSlFill) < 1e-12,
    `空头止损应施加山寨保守滑点：预期 ${expectedSlFill}，实得 ${bookedCalls[0]!.exitPrice}`,
  );
  assert.equal(bookedCalls[0]!.exitOrderId, '179637959828804');

  const slOrder = orderStore.findByExchangeOrderId(traderId, '179637959828804');
  const tpOrder = orderStore.findByExchangeOrderId(traderId, '179636275039403');
  assert.ok(slOrder && tpOrder);
  assert.equal(slOrder.status, 'FILLED');
  assert.ok(Math.abs((slOrder.avgPrice ?? 0) - expectedSlFill) < 1e-12);
  assert.equal(slOrder.filledQty, 15070);
  assert.ok(Math.abs(slOrder.fee - expectedSlFill * 15070 * 0.0005) < 1e-9);
  assert.equal(tpOrder.status, 'CANCELED');
  assert.equal(tpOrder.cancelSource, 'system_reconcile');

  const stillOpen = orderStore.list(traderId, 20).filter((o) => o.status === 'NEW');
  assert.equal(stillOpen.length, 0, '平仓后不应残留任何 NEW 保护单');
});

test('★★★ 模拟盘多头止盈触发：止盈单立刻标 FILLED，止损单立刻标 CANCELED，并透传 tpOrderId', async () => {
  seedPaperPositionWithProtections({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 50000,
    stopLoss: 48500,
    takeProfit: 54000,
    stopOrderId: 'paper-sl-1',
    tpOrderId: 'paper-tp-1',
  });

  const bookedCalls: Array<{ reason: string; exitPrice: number; exitOrderId?: string | null }> = [];
  await settleDryRunPositionsForTrader({
    traderId,
    broker: fakeBrokerWithMarks({ BTCUSDT: 54120 }),
    dryRunRoundTripFee: (exitPrice, qty) => {
      const total = exitPrice * qty * 0.001;
      return { entryFee: total / 2, exitFee: total / 2 };
    },
    bookClosedPosition: async (local, reason, exitPrice, _exitFee, _entryFee, exitOrderId) => {
      bookedCalls.push({ reason, exitPrice, exitOrderId });
      positionStore.close(local.id);
    },
    onInfo: () => undefined,
    onWarn: () => undefined,
  });

  assert.equal(bookedCalls.length, 1);
  assert.equal(bookedCalls[0]!.reason, 'take_profit');
  assert.equal(bookedCalls[0]!.exitPrice, 54000);
  assert.equal(bookedCalls[0]!.exitOrderId, 'paper-tp-1');

  const slOrder = orderStore.findByExchangeOrderId(traderId, 'paper-sl-1');
  const tpOrder = orderStore.findByExchangeOrderId(traderId, 'paper-tp-1');
  assert.ok(slOrder && tpOrder);
  assert.equal(tpOrder.status, 'FILLED');
  assert.equal(tpOrder.avgPrice, 54000);
  assert.equal(tpOrder.filledQty, 0.01);
  assert.equal(slOrder.status, 'CANCELED');
  assert.equal(slOrder.cancelSource, 'system_reconcile');
});

test('★★★ 模拟盘同时穿过止损与止盈：保守止损优先（止损单 FILLED，止盈单 CANCELED）', async () => {
  seedPaperPositionWithProtections({
    symbol: 'ETHUSDT',
    side: 'short',
    quantity: 0.2,
    entryPrice: 3000,
    stopLoss: 2950,
    takeProfit: 2960,
    stopOrderId: 'paper-sl-both',
    tpOrderId: 'paper-tp-both',
  });

  const bookedCalls: Array<{ reason: string; exitOrderId?: string | null }> = [];
  await settleDryRunPositionsForTrader({
    traderId,
    broker: fakeBrokerWithMarks({ ETHUSDT: 2955 }),
    dryRunRoundTripFee: () => ({ entryFee: 0.3, exitFee: 0.3 }),
    bookClosedPosition: async (local, reason, _exitPrice, _exitFee, _entryFee, exitOrderId) => {
      bookedCalls.push({ reason, exitOrderId });
      positionStore.close(local.id);
    },
    onInfo: () => undefined,
    onWarn: () => undefined,
  });

  assert.equal(bookedCalls[0]!.reason, 'stop_loss');
  assert.equal(bookedCalls[0]!.exitOrderId, 'paper-sl-both');
  assert.equal(orderStore.findByExchangeOrderId(traderId, 'paper-sl-both')?.status, 'FILLED');
  assert.equal(orderStore.findByExchangeOrderId(traderId, 'paper-tp-both')?.status, 'CANCELED');
});

test('★★★ 模拟盘多头止损触发真实滑点：主流 BTC 按 -5bps 劣价成交，止盈 Maker 仍按挂单原价无滑点', async () => {
  seedPaperPositionWithProtections({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 90_000,
    stopLoss: 89_000,
    takeProfit: 95_000,
    stopOrderId: 'paper-btc-sl-long',
    tpOrderId: 'paper-btc-tp-long',
  });

  const bookedCalls: Array<{ reason: string; exitPrice: number }> = [];
  await settleDryRunPositionsForTrader({
    traderId,
    broker: fakeBrokerWithMarks({ BTCUSDT: 88_950 }),
    dryRunRoundTripFee: (exitPrice, qty) => {
      const total = exitPrice * qty * 0.001;
      return { entryFee: total / 2, exitFee: total / 2 };
    },
    bookClosedPosition: async (local, reason, exitPrice) => {
      bookedCalls.push({ reason, exitPrice });
      positionStore.close(local.id);
    },
    onInfo: () => undefined,
    onWarn: () => undefined,
  });

  assert.equal(bookedCalls.length, 1);
  assert.equal(bookedCalls[0]!.reason, 'stop_loss');
  const expectedBtcLongSl = 89_000 * (1 - 0.0005); // 88955.5
  assert.ok(
    Math.abs(bookedCalls[0]!.exitPrice - expectedBtcLongSl) < 1e-9,
    `主流多头市价止损应施加 -5bps 滑点：预期 ${expectedBtcLongSl}，实得 ${bookedCalls[0]!.exitPrice}`,
  );
  assert.ok(
    Math.abs((orderStore.findByExchangeOrderId(traderId, 'paper-btc-sl-long')?.avgPrice ?? 0) - expectedBtcLongSl) < 1e-9,
  );
});

test('★★★ 模拟盘 WS 标记价高低水位同步触发：现价已回落但 30s 窗口内瞬时插针穿止损必须同步止损，且改 SL 后重锚零误触发', async () => {
  const tOpen = Date.now() - 60_000;
  const tCheck1 = tOpen + 30_000;
  const tCheck2 = tOpen + 60_000;

  // 1) 空头 SL=1.6808，现价已回落到 1.65，但 30s 窗口内 WS 最高标记价触及 1.6850 -> 必须触发止损
  seedPaperPositionWithProtections({
    symbol: 'RIVERUSDT',
    side: 'short',
    quantity: 10,
    entryPrice: 1.3562,
    stopLoss: 1.6808,
    takeProfit: 1.1,
    stopOrderId: 'river-sl-wick',
    tpOrderId: 'river-tp-wick',
  });
  // 将开仓时间早于窗口起点
  const riverPos = positionStore.open(traderId).find((p) => p.symbol === 'RIVERUSDT')!;
  const anchors = new Map<string, DryRunStopWatermarkAnchor>();
  anchors.set('RIVERUSDT', {
    stopKey: `${riverPos.id}:${riverPos.stop_loss}:${riverPos.take_profit}`,
    anchoredAtMs: tOpen,
  });

  const infoLogs: string[] = [];
  const booked: Array<{ reason: string; exitPrice: number }> = [];
  const rangeQueries: Array<{ symbol: string; sinceMs: number; nowMs: number }> = [];
  await settleDryRunPositionsForTrader({
    traderId,
    broker: fakeBrokerWithMarks({ RIVERUSDT: 1.65 }),
    lastSettledAtMs: tCheck1,
    stopWatermarkAnchorBySymbol: anchors,
    nowMs: tCheck2,
    markRangeProvider: (symbol, sinceMs, nowMs) => {
      rangeQueries.push({ symbol, sinceMs, nowMs });
      return { minMark: 1.63, maxMark: 1.685, lastMark: 1.65, samples: 30 };
    },
    dryRunRoundTripFee: (exitPrice, qty) => ({
      entryFee: exitPrice * qty * 0.0005,
      exitFee: exitPrice * qty * 0.0005,
    }),
    bookClosedPosition: async (local, reason, exitPrice) => {
      booked.push({ reason, exitPrice });
      positionStore.close(local.id);
    },
    onInfo: (msg) => infoLogs.push(msg),
    onWarn: () => undefined,
  });

  assert.equal(rangeQueries.length, 1);
  assert.equal(rangeQueries[0]!.sinceMs, tCheck1);
  assert.equal(booked.length, 1);
  assert.equal(booked[0]!.reason, 'stop_loss');
  assert.ok(infoLogs.some((l) => l.includes('WS 窗口极值 1.685')));
  assert.equal(anchors.has('RIVERUSDT'), false, '平仓后应清理该标的锚点');

  // 2) 修改/收紧止损后，stopKey 变化必须将水位重锚至 nowMs，绝不拿修改前的历史旧针尖误触发新止损
  seedPaperPositionWithProtections({
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 150,
    stopLoss: 148,
    takeProfit: 170,
    stopOrderId: 'sol-sl-reanchor',
    tpOrderId: 'sol-tp-reanchor',
  });
  const solPos = positionStore.open(traderId).find((p) => p.symbol === 'SOLUSDT')!;
  const anchors2 = new Map<string, DryRunStopWatermarkAnchor>();
  // 模拟上一轮旧止损是 140，本轮刚被收紧到 148
  anchors2.set('SOLUSDT', {
    stopKey: `${solPos.id}:140:170`,
    anchoredAtMs: tOpen,
  });
  let providerCalledAfterEdit = false;
  const booked2: string[] = [];
  await settleDryRunPositionsForTrader({
    traderId,
    broker: fakeBrokerWithMarks({ SOLUSDT: 151 }),
    lastSettledAtMs: tCheck1,
    stopWatermarkAnchorBySymbol: anchors2,
    nowMs: tCheck2,
    markRangeProvider: () => {
      providerCalledAfterEdit = true;
      return { minMark: 145, maxMark: 152, lastMark: 151, samples: 30 };
    },
    dryRunRoundTripFee: () => ({ entryFee: 0.1, exitFee: 0.1 }),
    bookClosedPosition: async (_local, reason) => {
      booked2.push(reason);
    },
    onInfo: () => undefined,
    onWarn: () => undefined,
  });
  assert.equal(providerCalledAfterEdit, false, 'SL 刚变更的当拍应重锚至 nowMs，跳过修改前旧窗口');
  assert.equal(booked2.length, 0, '现价 151 高于新 SL 148，不应被修改前旧低点 145 误触发');
  assert.equal(anchors2.get('SOLUSDT')?.anchoredAtMs, tCheck2);
});
