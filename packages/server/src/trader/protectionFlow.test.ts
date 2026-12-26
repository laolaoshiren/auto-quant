import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { defaultStrategyConfig, type Decision } from '@aq/shared';
import type { BinanceAlgoOrderResponse } from '../binance/types.js';

import { closeDb, getDb, initDb } from '../db/index.js';
import {
  aiModels,
  exchanges,
  orders as orderStore,
  positions as positionStore,
  strategies,
  traders,
} from '../store/repositories.js';
import {
  cancelSymbolOrdersRespectingPeersForTrader,
  executeAdjustForTrader,
  hasLiveStopForTrader,
  recoverStopAfterCancelFailure,
  type ProtectionFlowContext,
} from './protectionFlow.js';

let workDir: string;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-prot-flow-'));
  initDb(path.join(workDir, 'prot.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  db.exec(
    'DELETE FROM orders; DELETE FROM positions; DELETE FROM traders; ' +
      'DELETE FROM strategies; DELETE FROM ai_models; DELETE FROM exchange_accounts;',
  );
});

function seedTrader(): number {
  const exId = exchanges.create({
    exchange: 'binance',
    label: 'test-ex',
    apiKey: 'k',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  }).id;
  const modelId = aiModels.create({
    provider: 'custom',
    label: 'test-model',
    model: 'm',
    baseUrl: 'https://example.invalid/v1',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  }).id;
  const stratId = strategies.create({
    name: 'test-strat',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  }).id;
  return traders.create({
    name: 'test-bot',
    exchangeAccountId: exId,
    aiModelId: modelId,
    strategyId: stratId,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    dryRun: false,
    mode: 'ai_managed',
  }).id;
}

function makeCtx(input: {
  traderId: number;
  peerSymbols: string[];
  algoOrders: Array<{ algoId: string; orderType: string }>;
  regularOrders: Array<{ orderId: string; type: string; reduceOnly: boolean }>;
  cancelImpl: (symbol: string, id: string, kind: 'algo' | 'order') => Promise<boolean>;
}): ProtectionFlowContext {
  const broker = {
    getOpenOrders: async () => input.regularOrders,
    getOpenAlgoOrders: async () => input.algoOrders,
    cancelOrder: input.cancelImpl,
    cancelAllOrders: async () => {
      throw new Error('should not call cancelAllOrders on shared account');
    },
  };
  return {
    traderId: input.traderId,
    traderMode: 'ai_managed',
    isDryRun: false,
    broker: broker as unknown as ProtectionFlowContext['broker'],
    registry: {} as ProtectionFlowContext['registry'],
    lastManagedRadarBySymbol: new Map(),
    lastAtr15mBySymbol: new Map(),
    effectiveConfig: () => defaultStrategyConfig(),
    emit: () => undefined,
    emitOnChange: () => undefined,
    recordOrder: () => undefined,
    otherTraderOpenSymbolsOnAccount: () => new Set(input.peerSymbols),
    effectivePositions: async () => [],
    feeForOrder: async () => 0,
    settlementFeeOf: () => 0,
    dryRunRoundTripFee: () => ({ entryFee: 0, exitFee: 0 }),
    entryFeeExtra: () => undefined,
    bookClosedPosition: async () => ({ netPnl: 0, grossPnl: 0, exitPrice: 0, quantity: 0 }),
    bookVanishedPosition: async () => undefined,
    settleStaleOrders: async () => 0,
    lastFillFor: async () => ({ price: 0, fee: 0 }),
    toPositionView: () => {
      throw new Error('unused');
    },
  };
}

function seedOrders(traderId: number, symbol: string): void {
  positionStore.insert({
    traderId,
    symbol,
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    leverage: 5,
    liquidationPrice: null,
    marginUsed: 20,
    stopLoss: 95,
    takeProfit: 115,
    stopOrderId: 'sl-own',
    tpOrderId: 'tp-own',
    openReasoning: 'test',
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: 'sl-own',
    clientOrderId: 'c-sl',
    symbol,
    side: 'SELL',
    type: 'STOP_MARKET',
    purpose: 'stop_loss',
    quantity: 1,
    price: null,
    stopPrice: 95,
    status: 'NEW',
    avgPrice: null,
    filledQty: 0,
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: 'tp-own',
    clientOrderId: 'c-tp',
    symbol,
    side: 'SELL',
    type: 'LIMIT',
    purpose: 'take_profit',
    quantity: 1,
    price: 115,
    stopPrice: null,
    status: 'NEW',
    avgPrice: null,
    filledQty: 0,
  });
}

function statusOf(traderId: number, exchangeOrderId: string): string | undefined {
  const row = getDb().get<{ status: string }>(
    'SELECT status FROM orders WHERE trader_id = ? AND exchange_order_id = ?',
    traderId,
    exchangeOrderId,
  );
  return row?.status;
}

test('共享账户多保护单撤单：首单失败仍继续尝试次单、不误清本地失败单且传播告警', async () => {
  const traderId = seedTrader();
  const symbol = 'SOLUSDT';
  seedOrders(traderId, symbol);

  const attempted: string[] = [];
  const warnings: Array<{ otherOwned: boolean; msg: string }> = [];

  const ctx = makeCtx({
    traderId,
    peerSymbols: [symbol],
    algoOrders: [
      { algoId: 'sl-own', orderType: 'STOP_MARKET' },
      { algoId: 'sl-peer', orderType: 'STOP_MARKET' },
    ],
    regularOrders: [{ orderId: 'tp-own', type: 'LIMIT', reduceOnly: true }],
    cancelImpl: async (_sym, id) => {
      attempted.push(id);
      if (id === 'sl-own') throw new Error('network boom');
      return true;
    },
  });

  const ok = await cancelSymbolOrdersRespectingPeersForTrader(
    ctx,
    symbol,
    'manual',
    (otherOwned, msg) => warnings.push({ otherOwned, msg }),
  );

  assert.equal(ok, false);
  assert.deepEqual(attempted, ['sl-own', 'tp-own'], '首张止损撤失败后仍应尝试本机止盈，且绝不能碰同账户他机单 sl-peer');
  assert.equal(statusOf(traderId, 'sl-own'), 'NEW', '撤单失败的本地止损记录必须保持 NEW');
  assert.equal(statusOf(traderId, 'tp-own'), 'CANCELED', '撤单成功的本地止盈记录应更新为 CANCELED');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.otherOwned, true);
  assert.match(warnings[0]?.msg ?? '', /sl-own.*network boom/);
});

test('共享账户多保护单撤单：全部成功时同步清掉本地止损止盈并返回 true', async () => {
  const traderId = seedTrader();
  const symbol = 'ETHUSDT';
  seedOrders(traderId, symbol);

  const attempted: string[] = [];
  let warnCount = 0;

  const ctx = makeCtx({
    traderId,
    peerSymbols: [symbol],
    algoOrders: [
      { algoId: 'sl-own', orderType: 'STOP_MARKET' },
      { algoId: 'sl-peer', orderType: 'STOP_MARKET' },
    ],
    regularOrders: [{ orderId: 'tp-own', type: 'LIMIT', reduceOnly: true }],
    cancelImpl: async (_sym, id) => {
      attempted.push(id);
      return true;
    },
  });

  const ok = await cancelSymbolOrdersRespectingPeersForTrader(
    ctx,
    symbol,
    'manual',
    () => {
      warnCount += 1;
    },
  );

  assert.equal(ok, true);
  assert.deepEqual(attempted, ['sl-own', 'tp-own']);
  assert.equal(statusOf(traderId, 'sl-own'), 'CANCELED');
  assert.equal(statusOf(traderId, 'tp-own'), 'CANCELED');
  assert.equal(warnCount, 0);
});

// 查询每次都读取当前挂单，避免只看请求次数却漏掉撤旧成功后止损实际消失。
function setupAdjustment(shared: boolean) {
  const traderId = seedTrader();
  const symbol = 'SOLUSDT';
  seedOrders(traderId, symbol);
  const cancelled: string[] = [];
  const placed: string[] = [];
  const stops = new Map(shared ? [['sl-peer', 97], ['sl-own', 95]] : [['sl-own', 95]]);
  const ctx = makeCtx({
    traderId, peerSymbols: shared ? [symbol] : [],
    algoOrders: [],
    regularOrders: [{ orderId: 'tp-own', type: 'LIMIT', reduceOnly: true }],
    cancelImpl: async (_, id) => {
      cancelled.push(id);
      return stops.delete(id); // 止损撤成，止盈撤失败
    },
  });
  ctx.registry.get = () => undefined;
  ctx.effectivePositions = async () => [{
    symbol, side: 'long', quantity: 1, entryPrice: 100, markPrice: 101, leverage: 5,
    liquidationPrice: null, unrealizedPnl: 1, unrealizedPnlPercent: 5,
    marginUsed: 20, notional: 101, marginType: 'isolated',
  }];
  const algo = (id: string, price: number) => ({
    symbol, algoId: id, side: 'SELL', algoStatus: 'NEW', orderType: 'STOP_MARKET',
    triggerPrice: String(price), closePosition: true,
  } as BinanceAlgoOrderResponse);
  ctx.broker.getOpenAlgoOrders = async () => [...stops].map(([id, price]) => algo(id, price));
  ctx.broker.getAlgoOrder = async (id) => stops.has(String(id)) ? algo(String(id), stops.get(String(id))!) : 'not-found';
  ctx.broker.placeOrder = async (req) => {
    placed.push(req.type);
    assert.equal(req.type, 'STOP_MARKET');
    assert.equal(req.closePosition, true);
    assert.equal(req.side, 'SELL');
    stops.set('sl-new', req.triggerPrice!);
    return {
      kind: 'algo', id: 'sl-new', clientId: 'c-new', symbol, side: req.side, type: req.type,
      status: 'NEW', terminal: false, executedQty: 0, avgPrice: 0, triggerPrice: req.triggerPrice,
      raw: algo('sl-new', req.triggerPrice!),
    };
  };
  const decision: Decision = {
    symbol, action: 'adjust_protection', stopLoss: 97, takeProfit: 119,
    confidence: 90, reasoning: 'test', leverage: 5, positionSizeUsd: 0, riskUsd: 0,
    reducePercent: null, reduceQuantity: null, setupScore: null, setupScoreBasis: '', adjustments: [],
  };
  return { ctx, decision, cancelled, placed, stops, local: () => positionStore.getOpenBySymbol(traderId, symbol)! };
}

test('止损撤成但止盈撤失败时，放弃调整并只恢复原止损', async () => {
  const { ctx, decision, cancelled, placed, stops, local } = setupAdjustment(false);
  const result = await executeAdjustForTrader(ctx, decision);
  assert.equal(result.status, 'failed');
  assert.deepEqual(cancelled, ['sl-own', 'tp-own']);
  assert.deepEqual(placed, ['STOP_MARKET']);
  assert.equal(stops.get('sl-new'), 95);
  assert.equal(local().stop_order_id, 'sl-new');
  assert.equal(local().tp_order_id, 'tp-own');
  assert.equal(statusOf(ctx.traderId, 'tp-own'), 'NEW');
});

test('共享账户同价他机止损排在首位时，不能认领或撤销该单', async () => {
  const { ctx, decision, cancelled, stops, local } = setupAdjustment(true);
  assert.equal(await hasLiveStopForTrader(ctx, decision.symbol, 97), 'no');
  const result = await executeAdjustForTrader(ctx, { ...decision, takeProfit: null });
  assert.equal(result.status, 'ok');
  assert.equal(local().stop_order_id, 'sl-new');
  assert.deepEqual(cancelled, ['sl-own']);
  assert.equal(stops.get('sl-peer'), 97);
});

test('撤单回查失败不等同于确认缺失，不能盲目补单或平仓', async () => {
  const { ctx, placed, local } = setupAdjustment(false);
  ctx.broker.getOpenAlgoOrders = async () => { throw new Error('timeout'); };
  ctx.broker.getAlgoOrder = async () => null;
  assert.match(await recoverStopAfterCancelFailure(ctx, local()), /无法确认/);
  assert.deepEqual(placed, []);
});

test('非平仓 STOP 不提供保护，不能掩盖本机止损缺失', async () => {
  const { ctx, local, placed, stops } = setupAdjustment(false);
  stops.delete('sl-own');
  const read = ctx.broker.getOpenAlgoOrders;
  ctx.broker.getOpenAlgoOrders = async () => [
    { algoId: 'entry', side: 'SELL', orderType: 'STOP_MARKET', algoStatus: 'NEW',
      triggerPrice: '95', closePosition: false, reduceOnly: false } as BinanceAlgoOrderResponse,
    ...await read(),
  ];
  await recoverStopAfterCancelFailure(ctx, local());
  assert.deepEqual(placed, ['STOP_MARKET']);
  assert.equal(local().stop_order_id, 'sl-new');
});

test('止损返回已过期的单号，回查确认无保护后才应急减险，不能误报恢复成功', async () => {
  const { ctx, stops, local } = setupAdjustment(false);
  stops.clear();
  const actions: string[] = [];
  ctx.broker.getPositions = ctx.effectivePositions;
  ctx.broker.waitForFill = async (order) => order;
  ctx.broker.getUserTrades = async () => [];
  ctx.broker.cancelAllOrders = async () => undefined;
  ctx.broker.placeOrder = async (req) => {
    actions.push(req.type);
    const exit = req.type === 'MARKET';
    if (exit) assert.ok(req.reduceOnly);
    return { id: exit ? 'exit' : 'expired', kind: exit ? 'order' : 'algo',
      clientId: 'test', symbol: req.symbol, type: req.type, side: req.side,
      status: exit ? 'FILLED' : 'EXPIRED', terminal: true, executedQty: exit ? 1 : 0,
      avgPrice: exit ? 101 : 0, raw: {} as BinanceAlgoOrderResponse };
  };
  let booked = 0;
  ctx.bookClosedPosition = async (position, reason) => {
    assert.equal(reason, 'protection_unavailable');
    booked++;
    positionStore.close(position.id);
    return { netPnl: 1, grossPnl: 1, exitPrice: 101, quantity: 1 };
  };
  const outcome = await recoverStopAfterCancelFailure(ctx, local());
  assert.deepEqual(actions, ['STOP_MARKET', 'MARKET']);
  assert.equal(booked, 1);
  assert.match(outcome, /紧急平仓/);
});
