import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';
import {
  buildPortfolioQuantDefaultConfig,
  defaultStrategyConfig,
  type Decision,
  type MarketSnapshot,
} from '@aq/shared';
import { BinanceMarketData, type BookTickerSnapshot } from '../binance/market.js';
import type { ExchangePosition, PlaceOrderRequest, PlacedOrder } from '../binance/broker.js';
import { SymbolRegistry } from '../binance/symbols.js';
import {
  BinanceApiError,
  type BinanceExchangeInfo,
  type BinanceOrderResponse,
} from '../binance/types.js';
import { closeDb, initDb } from '../db/index.js';
import { GateMarket } from '../gate/market.js';
import type { GateContractRegistry } from '../gate/account.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import {
  aiModels,
  exchanges,
  orders as orderStore,
  positions as positionStore,
  strategies as strategyStore,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { AutoTrader } from './autoTrader.js';
import type { BrokerPort } from './brokerPort.js';
import { buildTraderEquitySnapshot } from './equityRecord.js';
import {
  computePassivePegPrice,
  executeMakerFirstOrder,
  fetchLiveBbo,
  PAPER_MAKER_FEE_RATE,
  shouldUseMakerFirst,
  stepPassiveOneTick,
  type SmartExecutionContext,
  type SmartExecutionTelemetryEvent,
} from './smartExecution.js';
import type { RecordOrderInput } from './traderHelpers.js';

function makeRegistry(): SymbolRegistry {
  return new SymbolRegistry([
    {
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      status: 'TRADING',
      pricePrecision: 1,
      quantityPrecision: 3,
      tickSize: 0.1,
      stepSize: 0.001,
      minQty: 0.001,
      maxQty: 1000,
      minNotional: 100,
      contractSize: 1,
    },
    {
      symbol: 'SOLUSDT',
      baseAsset: 'SOL',
      quoteAsset: 'USDT',
      status: 'TRADING',
      pricePrecision: 2,
      quantityPrecision: 1,
      tickSize: 0.01,
      stepSize: 0.1,
      minQty: 0.1,
      maxQty: 10000,
      minNotional: 5,
      contractSize: 1,
    },
  ]);
}

function makeOrderResponse(
  overrides: Partial<BinanceOrderResponse> & {
    orderId: string | number;
    symbol: string;
    side: 'BUY' | 'SELL';
    status: BinanceOrderResponse['status'];
  },
): BinanceOrderResponse {
  return {
    clientOrderId: overrides.clientOrderId ?? 'cid-1',
    cumQty: overrides.cumQty ?? overrides.executedQty ?? '0',
    cumQuote: overrides.cumQuote ?? '0',
    executedQty: overrides.executedQty ?? '0',
    orderId: overrides.orderId,
    avgPrice: overrides.avgPrice ?? '0',
    origQty: overrides.origQty ?? '1',
    price: overrides.price ?? '0',
    reduceOnly: overrides.reduceOnly ?? false,
    side: overrides.side,
    positionSide: 'BOTH',
    status: overrides.status,
    stopPrice: '0',
    closePosition: false,
    symbol: overrides.symbol,
    timeInForce: overrides.timeInForce ?? 'GTX',
    type: overrides.type ?? 'LIMIT',
    origType: overrides.type ?? 'LIMIT',
    updateTime: Date.now(),
    workingType: 'MARK_PRICE',
    priceProtect: false,
  };
}

function makePlacedOrder(
  overrides: Partial<PlacedOrder> & { id: string; symbol: string; side: 'BUY' | 'SELL' },
): PlacedOrder {
  const status = overrides.status ?? 'NEW';
  const raw =
    overrides.raw ??
    makeOrderResponse({
      orderId: overrides.id,
      symbol: overrides.symbol,
      side: overrides.side,
      status: status as BinanceOrderResponse['status'],
      executedQty: String(overrides.executedQty ?? 0),
      avgPrice: String(overrides.avgPrice ?? 0),
      price: String(overrides.price ?? 0),
    });
  return {
    kind: overrides.kind ?? 'order',
    id: overrides.id,
    clientId: overrides.clientId ?? `cid-${overrides.id}`,
    symbol: overrides.symbol,
    side: overrides.side,
    type: overrides.type ?? 'LIMIT',
    status,
    executedQty: overrides.executedQty ?? 0,
    avgPrice: overrides.avgPrice ?? 0,
    ...(overrides.price !== undefined ? { price: overrides.price } : {}),
    ...(overrides.triggerPrice !== undefined ? { triggerPrice: overrides.triggerPrice } : {}),
    terminal: overrides.terminal ?? ['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'].includes(status),
    raw,
  };
}

function makeBaseMarket(bookTicker?: MarketPort['bookTicker']): MarketPort {
  return {
    klines: async () => [],
    fetchClosedKlines: async () => [],
    ticker24h: async () => [],
    premiumIndex: async () => [],
    openInterest: async () => null,
    openInterestHist: async () => [],
    takerBuySellVolume: async () => [],
    longShortRatio: async () => [],
    ...(bookTicker ? { bookTicker } : {}),
  };
}

function makeBaseBroker(overrides: Partial<BrokerPort> = {}): BrokerPort {
  return {
    isDryRun: false,
    getAccountState: async () => ({
      equity: 1000,
      walletBalance: 1000,
      availableBalance: 1000,
      unrealizedPnl: 0,
      marginUsed: 0,
      openOrderMargin: 0,
    }),
    isHedgeMode: async () => false,
    ensureOneWayMode: async () => ({ changed: false, warning: null }),
    getPositions: async () => [],
    getMaxLeverage: async () => 20,
    setLeverage: async (_sym, lev) => ({ ok: true, leverage: lev }),
    setMarginType: async () => true,
    placeOrder: async (req) =>
      makePlacedOrder({
        id: '100',
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        status: req.type === 'MARKET' ? 'FILLED' : 'NEW',
        executedQty: req.type === 'MARKET' ? (req.quantity ?? 0) : 0,
        avgPrice: req.type === 'MARKET' ? 100 : 0,
        price: req.price,
      }),
    getOpenOrders: async () => [],
    getOrder: async () => null,
    getOpenAlgoOrders: async () => [],
    getAlgoOrder: async () => null,
    waitForFill: async (o) => o,
    cancelOrder: async () => true,
    cancelAllOrders: async () => undefined,
    getUserTrades: async () => [],
    getIncome: async () => [],
    getMarkPrice: async () => 100,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*  1. onboardDate + bookTicker (Binance & Gate)                              */
/* -------------------------------------------------------------------------- */

test('★★★ SymbolRegistry.fromExchangeInfo 零权重透传 onboardDate', () => {
  const info: BinanceExchangeInfo = {
    exchangeFilters: [],
    rateLimits: [],
    serverTime: Date.now(),
    symbols: [
      {
        symbol: 'NEWCOINUSDT',
        pair: 'NEWCOINUSDT',
        contractType: 'PERPETUAL',
        deliveryDate: 4133404800000,
        onboardDate: 1760000000000,
        status: 'TRADING',
        baseAsset: 'NEWCOIN',
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        pricePrecision: 4,
        quantityPrecision: 1,
        baseAssetPrecision: 8,
        quotePrecision: 8,
        underlyingType: 'COIN',
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0.0001' },
          { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1', maxQty: '100000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
        orderTypes: ['LIMIT', 'MARKET'],
        timeInForce: ['GTC', 'GTX'],
      },
    ],
  };

  const registry = SymbolRegistry.fromExchangeInfo(info);
  assert.equal(registry.get('NEWCOINUSDT')?.onboardDate, 1760000000000);
});

test('★★★ BinanceMarketData.bookTicker 与 GateMarket.bookTicker 支持 2s 缓存且异常返回 null', async () => {
  let binanceCalls = 0;
  let clock = 1_000_000;
  const fakeBinanceRest = {
    serverNowMs: () => clock,
    publicGet: async (pathUrl: string) => {
      binanceCalls += 1;
      assert.equal(pathUrl, '/fapi/v1/ticker/bookTicker');
      if (binanceCalls === 3) throw new Error('network timeout');
      return {
        symbol: 'BTCUSDT',
        bidPrice: '68000.1',
        bidQty: '12.5',
        askPrice: '68000.2',
        askQty: '9.4',
      };
    },
  };
  const bMarket = new BinanceMarketData(fakeBinanceRest as never);

  const first = await bMarket.bookTicker('btcusdt');
  assert.deepEqual(first, { bidPrice: 68000.1, askPrice: 68000.2, bidQty: 12.5, askQty: 9.4 });
  const second = await bMarket.bookTicker('BTCUSDT');
  assert.deepEqual(second, first);
  assert.equal(binanceCalls, 1, '2s 缓存内应命中，不重复打 REST');

  clock += 2_500;
  await bMarket.bookTicker('BTCUSDT');
  assert.equal(binanceCalls, 2, '超过 2s 后应刷新 BBO');

  clock += 2_500;
  assert.equal(await bMarket.bookTicker('BTCUSDT'), null, '网络异常时 fail-open 返回 null');

  let gateCalls = 0;
  const fakeGateRest = {
    serverNowMs: () => clock,
    publicGet: async (pathUrl: string, params: Record<string, unknown>) => {
      gateCalls += 1;
      assert.equal(pathUrl, '/futures/usdt/order_book');
      assert.equal(params.contract, 'SOL_USDT');
      assert.equal(params.limit, 1);
      if (gateCalls === 2) throw new Error('gate down');
      return {
        bids: [{ p: '150.10', s: 40 }],
        asks: [{ p: '150.12', s: 25 }],
      };
    },
  };
  const gMarket = new GateMarket(fakeGateRest as never, {} as GateContractRegistry);
  const gFirst = await gMarket.bookTicker('SOLUSDT');
  assert.deepEqual(gFirst, { bidPrice: 150.1, askPrice: 150.12, bidQty: 40, askQty: 25 });
  assert.deepEqual(await gMarket.bookTicker('SOLUSDT'), gFirst);
  assert.equal(gateCalls, 1, 'Gate bookTicker 2s 内应命中缓存');

  clock += 2_500;
  assert.equal(await gMarket.bookTicker('SOLUSDT'), null, 'Gate 异常时 fail-open 返回 null');
});

/* -------------------------------------------------------------------------- */
/*  2. Eligibility & Passive Peg helpers                                      */
/* -------------------------------------------------------------------------- */

test('★★★ shouldUseMakerFirst 严格守住紧急度分级与 opt-in 契约', () => {
  const baseDecision: Decision = {
    symbol: 'SOLUSDT',
    action: 'open_long',
    leverage: 2,
    positionSizeUsd: 100,
    stopLoss: 90,
    takeProfit: null,
    confidence: 80,
    riskUsd: 5,
    reducePercent: null,
    reduceQuantity: null,
    reasoning: 'V4_OPEN',
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
  };

  assert.equal(shouldUseMakerFirst(baseDecision), false, '未设 executionPolicy 不得触发');
  assert.equal(shouldUseMakerFirst({ ...baseDecision, executionPolicy: 'market' }), false);
  assert.equal(shouldUseMakerFirst({ ...baseDecision, executionPolicy: 'maker_first' }), true);
  assert.equal(
    shouldUseMakerFirst({ ...baseDecision, executionPolicy: 'maker_first', entryType: 'limit' }),
    false,
    '异步限价挂单不得误入同步 Maker-First',
  );
  assert.equal(
    shouldUseMakerFirst({ ...baseDecision, executionPolicy: 'maker_first' }, 'model_decision'),
    true,
  );
  assert.equal(
    shouldUseMakerFirst({ ...baseDecision, executionPolicy: 'maker_first' }, 'stop_loss'),
    false,
    '止损必须立即市价',
  );
  assert.equal(
    shouldUseMakerFirst({ ...baseDecision, executionPolicy: 'maker_first' }, 'manual'),
    false,
    '人工平仓必须立即市价',
  );
  assert.equal(
    shouldUseMakerFirst(
      { ...baseDecision, executionPolicy: 'maker_first', reasoning: 'V4_FLIP_CLOSE 反手先平' },
      'model_decision',
    ),
    false,
    'V4_FLIP_CLOSE 必须立即市价',
  );
  assert.equal(
    shouldUseMakerFirst(
      { ...baseDecision, executionPolicy: 'maker_first', reasoning: 'V4_CLOSE_DUST 防尘清仓' },
      'model_decision',
    ),
    false,
    'V4_CLOSE_DUST 必须立即市价',
  );
  assert.equal(
    shouldUseMakerFirst(
      {
        ...baseDecision,
        executionPolicy: 'maker_first',
        reasoning: '例行调仓',
        setupScoreBasis: 'V4_FLIP_CLOSE',
      },
      'model_decision',
    ),
    false,
    'setupScoreBasis 携带 V4_FLIP_CLOSE 必须立即市价',
  );
  assert.equal(
    shouldUseMakerFirst(
      {
        ...baseDecision,
        executionPolicy: 'maker_first',
        reasoning: '例行调仓',
        setupScoreBasis: 'V4_CLOSE_DUST',
      },
      'model_decision',
    ),
    false,
    'setupScoreBasis 携带 V4_CLOSE_DUST 必须立即市价',
  );

  const reg = makeRegistry();
  assert.equal(computePassivePegPrice(reg, 'SOLUSDT', 'BUY', { bidPrice: 100.126, askPrice: 100.144 }), 100.12);
  assert.equal(computePassivePegPrice(reg, 'SOLUSDT', 'SELL', { bidPrice: 100.126, askPrice: 100.144 }), 100.15);
  assert.equal(stepPassiveOneTick(reg, 'SOLUSDT', 'BUY', 100.12), 100.11);
  assert.equal(stepPassiveOneTick(reg, 'SOLUSDT', 'SELL', 100.15), 100.16);
});

/* -------------------------------------------------------------------------- */
/*  3. Live State Machine Tests                                               */
/* -------------------------------------------------------------------------- */

test('★★★ 实盘 GTX 首次挂单全成（maker_full）：0 市价兜底、精确记录省费与订单', async () => {
  const placedReqs: PlaceOrderRequest[] = [];
  const recorded: RecordOrderInput[] = [];
  let pollCount = 0;

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      return makePlacedOrder({
        id: '9001',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    getOrder: async (_sym, id) => {
      pollCount += 1;
      return makeOrderResponse({
        orderId: id,
        symbol: 'SOLUSDT',
        side: 'BUY',
        status: pollCount >= 2 ? 'FILLED' : 'NEW',
        executedQty: pollCount >= 2 ? '2' : '0',
        avgPrice: pollCount >= 2 ? '100.00' : '0',
        origQty: '2',
        price: '100.00',
      });
    },
  });

  const ctx: SmartExecutionContext = {
    traderId: 1,
    isDryRun: false,
    broker,
    market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
    registry: makeRegistry(),
    effectiveConfig: () => defaultStrategyConfig(),
    emit: () => {},
    recordOrder: (row) => recorded.push(row),
    feeForOrder: async () => 0.04,
    sleep: async () => {},
  };

  const res = await executeMakerFirstOrder(ctx, {
    symbol: 'SOLUSDT',
    side: 'BUY',
    quantity: 2,
    purpose: 'entry',
    reduceOnly: false,
    leverage: 2,
    fallbackPrice: 100.02,
  });

  assert.equal(res.outcome, 'maker_full');
  assert.equal(res.filledQty, 2);
  assert.equal(res.makerQty, 2);
  assert.equal(res.takerQty, 0);
  assert.equal(res.avgPrice, 100);
  assert.equal(res.totalFee, 0.04);
  // 200 notional × (5bp - 2bp) = 0.06 USDT 省费
  assert.ok(Math.abs(res.estimatedFeeSavedUsd - 0.06) < 1e-9);
  assert.equal(placedReqs.length, 1);
  assert.equal(placedReqs[0]!.type, 'LIMIT');
  assert.equal(placedReqs[0]!.timeInForce, 'GTX');
  assert.equal(placedReqs[0]!.price, 100);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.status, 'FILLED');
  assert.equal(recorded[0]!.fee, 0.04);
});

test('★★★ 实盘 -5022 向被动侧退 1 tick 重试一次成功；连撞两次 -5022 记 REJECTED 直转市价兜底', async () => {
  // Case A: 首次撞 -5022，退 1 tick 成功成交
  const pricesA: number[] = [];
  const recordedA: RecordOrderInput[] = [];
  const brokerA = makeBaseBroker({
    placeOrder: async (req) => {
      if (req.type === 'LIMIT') {
        pricesA.push(req.price ?? 0);
        if (pricesA.length === 1) {
          throw new BinanceApiError(-5022, 'Post Only order rejected', 400, null, '/fapi/v1/order');
        }
        return makePlacedOrder({
          id: '9002',
          symbol: req.symbol,
          side: req.side,
          type: 'LIMIT',
          status: 'FILLED',
          executedQty: req.quantity ?? 0,
          avgPrice: req.price ?? 0,
          price: req.price,
        });
      }
      throw new Error('should not hit MARKET');
    },
  });
  const resA = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: brokerA,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: (r) => recordedA.push(r),
      feeForOrder: async () => 0.02,
      sleep: async () => {},
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 1,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
    },
  );
  assert.deepEqual(pricesA, [100.0, 99.99], 'BUY 撞 -5022 必须向下退 1 tick');
  assert.equal(resA.outcome, 'maker_full');
  assert.equal(resA.avgPrice, 99.99);
  assert.equal(recordedA.length, 1);

  // Case B: 两次均撞 -5022 -> 落库 REJECTED 后直转 MARKET 兜底
  const reqsB: PlaceOrderRequest[] = [];
  const recordedB: RecordOrderInput[] = [];
  const brokerB = makeBaseBroker({
    placeOrder: async (req) => {
      reqsB.push(req);
      if (req.type === 'LIMIT') {
        throw new BinanceApiError(-5022, 'Post Only order rejected', 400, null, '/fapi/v1/order');
      }
      return makePlacedOrder({
        id: '9003',
        symbol: req.symbol,
        side: req.side,
        type: 'MARKET',
        status: 'FILLED',
        executedQty: req.quantity ?? 0,
        avgPrice: 100.06,
      });
    },
    getMarkPrice: async () => 100.05,
  });
  const resB = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: brokerB,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: (r) => recordedB.push(r),
      feeForOrder: async () => 0.05,
      sleep: async () => {},
    },
    {
      symbol: 'SOLUSDT',
      side: 'SELL',
      quantity: 1,
      purpose: 'exit',
      reduceOnly: true,
      fallbackPrice: 100.05,
    },
  );
  assert.equal(reqsB.length, 3, '2 次 GTX + 1 次 MARKET 兜底');
  assert.deepEqual(
    reqsB.map((r) => [r.type, r.price]),
    [
      ['LIMIT', 100.05],
      ['LIMIT', 100.06],
      ['MARKET', undefined],
    ],
  );
  assert.equal(resB.outcome, 'taker_fallback');
  assert.equal(resB.takerQty, 1);
  assert.equal(resB.makerQty, 0);
  assert.equal(resB.estimatedFeeSavedUsd, 0);
  assert.equal(recordedB.some((r) => r.status === 'REJECTED' && r.type === 'LIMIT'), true);
  assert.equal(recordedB.some((r) => r.status === 'FILLED' && r.type === 'MARKET'), true);
});

test('★★★ 实盘反 -2011 竞态：撤单返回 false 但撤后 getOrder 复核已成交 -> 绝不重复下单/超量补单', async () => {
  const placedReqs: PlaceOrderRequest[] = [];
  const recorded: RecordOrderInput[] = [];
  let cancelCalled = false;

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      return makePlacedOrder({
        id: '9010',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    getOrder: async (_sym, id) => {
      // 轮询期间回报 NEW，但撤单瞬间撮合引擎其实已全成（-2011 经典竞态）
      if (!cancelCalled) {
        return makeOrderResponse({
          orderId: id,
          symbol: 'SOLUSDT',
          side: 'BUY',
          status: 'NEW',
          executedQty: '0',
          origQty: '2',
          price: '100.00',
        });
      }
      return makeOrderResponse({
        orderId: id,
        symbol: 'SOLUSDT',
        side: 'BUY',
        status: 'FILLED',
        executedQty: '2',
        avgPrice: '100.00',
        origQty: '2',
        price: '100.00',
      });
    },
    cancelOrder: async () => {
      cancelCalled = true;
      return false; // 模拟 -2011 Unknown order（因已全成）
    },
  });

  const res = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: (r) => recorded.push(r),
      feeForOrder: async () => 0.04,
      sleep: async () => {},
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 2,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
    },
  );

  assert.equal(cancelCalled, true);
  assert.equal(placedReqs.length, 1, '撤后复核已全成时绝不可再发重定价单或市价单');
  assert.equal(res.outcome, 'maker_full');
  assert.equal(res.filledQty, 2);
  assert.equal(res.makerQty, 2);
  assert.equal(res.takerQty, 0);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.status, 'FILLED');
});

test('★★★ 实盘 1 次重定价 + 部分成交后市价补齐（maker_partial_plus_taker）与加权均价计算', async () => {
  const placedReqs: PlaceOrderRequest[] = [];
  const recorded: RecordOrderInput[] = [];
  const canceledIds: string[] = [];
  let bboCall = 0;

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      const id = `910${placedReqs.length}`;
      if (req.type === 'MARKET') {
        return makePlacedOrder({
          id,
          symbol: req.symbol,
          side: req.side,
          type: 'MARKET',
          status: 'FILLED',
          executedQty: req.quantity ?? 0,
          avgPrice: 100.2,
        });
      }
      return makePlacedOrder({
        id,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async (_sym, id) => {
      canceledIds.push(String(id));
      return true;
    },
    getOrder: async (_sym, id) => {
      const idStr = String(id);
      // Attempt 0 (#9101)：撤后复核发现部分成交 0.4 @ 100.00
      if (idStr === '9101') {
        const done = canceledIds.includes('9101');
        return makeOrderResponse({
          orderId: idStr,
          symbol: 'SOLUSDT',
          side: 'BUY',
          status: done ? 'CANCELED' : 'PARTIALLY_FILLED',
          executedQty: '0.4',
          avgPrice: '100.00',
          origQty: '1',
          price: '100.00',
        });
      }
      // Attempt 1 (#9102)：重定价 100.10（+10bp < 40bp 预算），超时未成
      return makeOrderResponse({
        orderId: idStr,
        symbol: 'SOLUSDT',
        side: 'BUY',
        status: canceledIds.includes('9102') ? 'CANCELED' : 'NEW',
        executedQty: '0',
        origQty: '0.6',
        price: '100.10',
      });
    },
    getMarkPrice: async () => 100.2,
  });

  const market = makeBaseMarket(async () => {
    bboCall += 1;
    return bboCall === 1
      ? { bidPrice: 100.0, askPrice: 100.05 }
      : { bidPrice: 100.1, askPrice: 100.15 }; // +10bp 在 40bp 预算内
  });

  const res = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market,
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: (r) => recorded.push(r),
      feeForOrder: async (_sym, id) => (id === '9101' ? 0.008 : 0.03),
      sleep: async () => {},
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 1.0,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100.0,
    },
  );

  assert.equal(placedReqs.length, 3, 'Attempt 0 GTX + Attempt 1 重定价 GTX + Step 3 MARKET');
  assert.equal(placedReqs[0]!.quantity, 1.0);
  assert.equal(placedReqs[0]!.price, 100.0);
  assert.equal(placedReqs[1]!.quantity, 0.6);
  assert.equal(placedReqs[1]!.price, 100.1);
  assert.equal(placedReqs[2]!.type, 'MARKET');
  assert.equal(placedReqs[2]!.quantity, 0.6);

  assert.equal(res.outcome, 'maker_partial_plus_taker');
  assert.equal(res.firstFilledOrderId, '9101', 'firstFilledOrderId 必须锚定首笔实际成交的 Attempt 0 挂单');
  assert.equal(res.orderId, '9103', 'orderId 保留末笔成交单号');
  assert.ok(Math.abs(res.filledQty - 1.0) < 1e-9);
  assert.ok(Math.abs(res.makerQty - 0.4) < 1e-9);
  assert.ok(Math.abs(res.takerQty - 0.6) < 1e-9);
  const expectedAvg = (0.4 * 100.0 + 0.6 * 100.2) / 1.0;
  assert.ok(Math.abs(res.avgPrice - expectedAvg) < 1e-9);
  assert.ok(Math.abs(res.totalFee - 0.038) < 1e-9);
  assert.ok(Math.abs(res.estimatedFeeSavedUsd - 40 * 0.0003) < 1e-9);
  assert.equal(recorded.length, 3, '每笔下单均有独立 recordOrder 落库');
});

test('★★★ 实盘开仓部分成交后余量低于 minNotional -> 不发非法粉尘市价单（maker_partial_only）', async () => {
  const placedReqs: PlaceOrderRequest[] = [];
  let canceled = false;
  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      return makePlacedOrder({
        id: '9201',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async () => {
      canceled = true;
      return true;
    },
    getOrder: async (_sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: 'BTCUSDT',
        side: 'BUY',
        status: canceled ? 'CANCELED' : 'PARTIALLY_FILLED',
        // 请求 0.003 BTC（~$204），已成 0.002 BTC（~$136），余量 0.001 BTC（~$68 < BTC minNotional $100）
        executedQty: '0.002',
        avgPrice: '68000.0',
        origQty: '0.003',
        price: '68000.0',
      }),
    getMarkPrice: async () => 68000,
  });

  const res = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market: makeBaseMarket(async () => ({ bidPrice: 68000, askPrice: 68000.5 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.0272,
      sleep: async () => {},
    },
    {
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.003,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 68000,
    },
  );

  assert.equal(placedReqs.length, 1, '余量低于 minNotional 时绝不补发粉尘 MARKET 单');
  assert.equal(res.outcome, 'maker_partial_only');
  assert.ok(Math.abs(res.filledQty - 0.002) < 1e-9);
  assert.equal(res.takerQty, 0);
});

test('★★★ 实盘 BBO 超出滑点预算（主流 > 25bp）时跳过重定价直转市价兜底，无 BBO 时回退 markPrice ± 1 tick', async () => {
  const reg = makeRegistry();
  const fallbackBbo = await fetchLiveBbo(
    {
      market: makeBaseMarket(async () => null),
      broker: makeBaseBroker({ getMarkPrice: async () => 100.0 }),
      registry: reg,
    },
    'SOLUSDT',
    100.0,
  );
  assert.equal(fallbackBbo?.source, 'markFallback');
  assert.ok(Math.abs((fallbackBbo?.bidPrice ?? 0) - 99.99) < 1e-9);
  assert.ok(Math.abs((fallbackBbo?.askPrice ?? 0) - 100.01) < 1e-9);

  const placedReqs: PlaceOrderRequest[] = [];
  let bboStep = 0;
  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      if (req.type === 'MARKET') {
        return makePlacedOrder({
          id: '9302',
          symbol: req.symbol,
          side: req.side,
          type: 'MARKET',
          status: 'FILLED',
          executedQty: req.quantity ?? 0,
          avgPrice: 68300,
        });
      }
      return makePlacedOrder({
        id: '9301',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    getOrder: async (_sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: 'BTCUSDT',
        side: 'BUY',
        status: 'CANCELED',
        executedQty: '0',
        origQty: '0.002',
        price: '68000',
      }),
    getMarkPrice: async () => 68300,
  });

  const market = makeBaseMarket(async () => {
    bboStep += 1;
    // 第 2 次拉 BBO 上移 +300 (+44bp > BTC 25bp 上限)
    return bboStep === 1
      ? { bidPrice: 68000, askPrice: 68001 }
      : { bidPrice: 68300, askPrice: 68301 };
  });

  const res = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market,
      registry: reg,
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.068,
      sleep: async () => {},
    },
    {
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.002,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 68000,
    },
  );

  assert.equal(placedReqs.length, 2, '超 25bp 预算应跳过 Attempt 1 重定价，仅 1 次 GTX + 1 次 MARKET');
  assert.equal(placedReqs[1]!.type, 'MARKET');
  assert.equal(res.outcome, 'taker_fallback');
});

test('★★★ P0 #1 撤单失败且撤后 getOrder 连续 null：中止市价兜底防双倍成交，并落库未终结单待对账', async () => {
  const placedReqs: PlaceOrderRequest[] = [];
  const recorded: RecordOrderInput[] = [];
  let getOrderCalls = 0;

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      return makePlacedOrder({
        id: '9401',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async () => false, // 模拟 -2011 或网络超时撤单失败
    getOrder: async () => {
      getOrderCalls += 1;
      return null; // 模拟撤后状态查询持续 5xx / timeout
    },
  });

  await assert.rejects(
    () =>
      executeMakerFirstOrder(
        {
          traderId: 1,
          isDryRun: false,
          broker,
          market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
          registry: makeRegistry(),
          effectiveConfig: () => defaultStrategyConfig(),
          emit: () => {},
          recordOrder: (r) => recorded.push(r),
          feeForOrder: async () => 0,
          sleep: async () => {},
        },
        {
          symbol: 'SOLUSDT',
          side: 'BUY',
          quantity: 2,
          purpose: 'entry',
          reduceOnly: false,
          fallbackPrice: 100,
        },
      ),
    /GTX 挂单撤后状态不明，为防双倍成交已中止市价兜底，待对账核实/,
  );

  assert.equal(placedReqs.length, 1, '撤后状态不明时严禁再发重定价单或 Step 3 MARKET 兜底');
  assert.ok(getOrderCalls >= 5, `轮询 3 次 + 撤后首次 + 2 次退避复核应至少 6 次，实得 ${getOrderCalls}`);
  assert.equal(recorded.length, 1, '必须落库该未终结 GTX 单，供 ownOrders 与 settleStaleOrders 对账');
  assert.equal(recorded[0]!.exchangeOrderId, '9401');
  assert.equal(recorded[0]!.status, 'NEW');
});

test('★★★ P1 #5 shouldAbort 中止信号：撤除在途 GTX、复核实成量并跳过重定价与市价兜底', async () => {
  // Case A: 轮询第 1 步命中停机信号，撤单确认 0 成交，绝不补市价单
  let abortFlagA = false;
  let sleepStepA = 0;
  const placedA: PlaceOrderRequest[] = [];
  const canceledA: string[] = [];
  const recordedA: RecordOrderInput[] = [];

  const resA = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: makeBaseBroker({
        placeOrder: async (req) => {
          placedA.push(req);
          return makePlacedOrder({
            id: '9501',
            symbol: req.symbol,
            side: req.side,
            type: 'LIMIT',
            status: 'NEW',
            price: req.price,
          });
        },
        cancelOrder: async (_sym, id) => {
          canceledA.push(String(id));
          return true;
        },
        getOrder: async (_sym, id) =>
          makeOrderResponse({
            orderId: id,
            symbol: 'SOLUSDT',
            side: 'BUY',
            status: canceledA.includes(String(id)) ? 'CANCELED' : 'NEW',
            executedQty: '0',
            origQty: '2',
            price: '100.00',
          }),
      }),
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: (r) => recordedA.push(r),
      feeForOrder: async () => 0,
      sleep: async () => {
        sleepStepA += 1;
        if (sleepStepA === 1) abortFlagA = true;
      },
      shouldAbort: () => abortFlagA,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 2,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
    },
  );

  assert.equal(placedA.length, 1, '中止后仅保留已挂 Attempt 0，绝不发 Attempt 1 或 MARKET');
  assert.deepEqual(canceledA, ['9501'], '在途 GTX 必须被干净撤单');
  assert.equal(resA.filledQty, 0);
  assert.equal(resA.status, 'CANCELED');
  assert.equal(recordedA.length, 1);
  assert.equal(recordedA[0]!.status, 'CANCELED');

  // Case B: 停机撤单复核发现已部分成交 0.8，按实成量返回 maker_partial_only 让调用方挂止损
  let abortFlagB = false;
  const placedB: PlaceOrderRequest[] = [];
  const canceledB: string[] = [];
  const resB = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: makeBaseBroker({
        placeOrder: async (req) => {
          placedB.push(req);
          return makePlacedOrder({
            id: '9502',
            symbol: req.symbol,
            side: req.side,
            type: 'LIMIT',
            status: 'NEW',
            price: req.price,
          });
        },
        cancelOrder: async (_sym, id) => {
          canceledB.push(String(id));
          return true;
        },
        getOrder: async (_sym, id) =>
          makeOrderResponse({
            orderId: id,
            symbol: 'SOLUSDT',
            side: 'BUY',
            status: canceledB.includes(String(id)) ? 'CANCELED' : 'PARTIALLY_FILLED',
            executedQty: '0.8',
            avgPrice: '100.00',
            origQty: '2',
            price: '100.00',
          }),
      }),
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.016,
      sleep: async () => {
        abortFlagB = true;
      },
      shouldAbort: () => abortFlagB,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 2,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
    },
  );
  assert.equal(placedB.length, 1, '部分成交后中止仍不得发 Step 3 MARKET');
  assert.equal(resB.outcome, 'maker_partial_only');
  assert.equal(resB.firstFilledOrderId, '9502');
  assert.ok(Math.abs(resB.filledQty - 0.8) < 1e-9);
});

test('★★★ P2 #8a BinanceMarketData.bookTicker 并发单飞去重合并同标的请求', async () => {
  let restCalls = 0;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const fakeRest = {
    baseUrl: 'https://fapi.binance.com',
    serverNowMs: () => 2_000_000,
    publicGet: async () => {
      restCalls += 1;
      await gate;
      return {
        symbol: 'ETHUSDT',
        bidPrice: '2500.1',
        bidQty: '10',
        askPrice: '2500.2',
        askQty: '12',
      };
    },
  };
  const m = new BinanceMarketData(fakeRest as never);
  const p1 = m.bookTicker('ETHUSDT');
  const p2 = m.bookTicker('ethusdt');
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(restCalls, 1, '并发同标的 bookTicker 必须单飞合并为 1 次 REST');
  assert.deepEqual(r1, r2);
  assert.equal(r1?.bidPrice, 2500.1);
});

/* -------------------------------------------------------------------------- */
/*  4. Paper Mode Realistic Strict-Cross vs Fallback Fee Accuracy             */
/* -------------------------------------------------------------------------- */

test('★★★ 模拟盘严格穿价才计 Maker 2bp，触价不伪造 Maker；未穿价确定性回退市价 5bp', async () => {
  const cfg = defaultStrategyConfig();
  const expectedTakerRate = cfg.riskControl.fallbackRoundTripFeeRate / 2; // 0.0005 (5bp)

  // Case A: BUY 挂在 bestBid=100.00；前 2 次 livePrice=100.00（仅触价，不成交），第 3 次跌至 99.98（严格穿价 -> Maker 2bp）
  const buyTicks = [100.0, 100.0, 99.98];
  let buyIdx = 0;
  let marketCalledA = false;
  const recordedA: RecordOrderInput[] = [];

  const resA = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: true,
      broker: makeBaseBroker({
        isDryRun: true,
        placeOrder: async () => {
          marketCalledA = true;
          throw new Error('should not fall back to MARKET');
        },
      }),
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => cfg,
      emit: () => {},
      recordOrder: (r) => recordedA.push(r),
      feeForOrder: async () => 0,
      getPaperLivePrice: () => buyTicks[Math.min(buyIdx++, buyTicks.length - 1)]!,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 5,
      purpose: 'entry',
      reduceOnly: false,
      leverage: 2,
      fallbackPrice: 100.0,
    },
  );

  assert.equal(marketCalledA, false);
  assert.equal(buyIdx, 3, '前两次 100.00 仅触价不得成交，第 3 次 99.98 严格穿价才成交');
  assert.equal(resA.outcome, 'maker_full');
  assert.equal(resA.avgPrice, 100.0);
  assert.ok(Math.abs(resA.totalFee - 500 * PAPER_MAKER_FEE_RATE) < 1e-9, 'Maker 费率必须精确为 2bp');
  assert.ok(
    Math.abs(resA.estimatedFeeSavedUsd - 500 * (expectedTakerRate - PAPER_MAKER_FEE_RATE)) < 1e-9,
  );
  assert.equal(recordedA.length, 1);
  assert.equal(recordedA[0]!.status, 'FILLED');
  assert.ok(Math.abs((recordedA[0]!.fee ?? 0) - 500 * PAPER_MAKER_FEE_RATE) < 1e-9);

  // Case B: SELL 挂在 bestAsk=100.05；livePrice 始终等于 100.05（未严格 > 100.05）-> 不伪造 Maker，回退模拟 MARKET 5bp + 滑点
  let marketCalledB = false;
  const recordedB: RecordOrderInput[] = [];
  const resB = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: true,
      broker: makeBaseBroker({
        isDryRun: true,
        placeOrder: async (req) => {
          marketCalledB = true;
          assert.equal(req.type, 'MARKET');
          // 模拟 3bp 市价滑点
          return makePlacedOrder({
            id: 'dry-mkt-1',
            symbol: req.symbol,
            side: req.side,
            type: 'MARKET',
            status: 'FILLED',
            executedQty: req.quantity ?? 0,
            avgPrice: 99.97,
          });
        },
      }),
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => cfg,
      emit: () => {},
      recordOrder: (r) => recordedB.push(r),
      feeForOrder: async () => 0,
      getPaperLivePrice: () => 100.05,
    },
    {
      symbol: 'SOLUSDT',
      side: 'SELL',
      quantity: 5,
      purpose: 'exit',
      reduceOnly: true,
      fallbackPrice: 100.0,
    },
  );

  assert.equal(marketCalledB, true, '未严格穿价时必须确定性回退模拟市价单');
  assert.equal(resB.outcome, 'taker_fallback');
  assert.equal(resB.makerQty, 0);
  assert.equal(resB.takerQty, 5);
  assert.equal(resB.estimatedFeeSavedUsd, 0);
  assert.ok(Math.abs(resB.totalFee - 5 * 99.97 * expectedTakerRate) < 1e-9, '市价兜底必须收 5bp Taker 费');
  assert.equal(recordedB.some((r) => r.type === 'LIMIT' && r.status === 'CANCELED'), true);
  assert.equal(recordedB.some((r) => r.type === 'MARKET' && r.status === 'FILLED'), true);
});

/* -------------------------------------------------------------------------- */
/*  5. AutoTrader Integration: Zero Naked SL Window + Paper 2bp Ledger + -2022*/
/* -------------------------------------------------------------------------- */

describe('AutoTrader Maker-First 零裸仓、模拟账本与未结资金费守恒集成测试', () => {
  let workDir: string;
  let traderId = 0;

  before(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'aq-smart-exec-'));
    initDb(path.join(workDir, 'test.sqlite'));
  });

  after(() => {
    closeDb();
    rmSync(workDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    const db = initDb(path.join(workDir, 'test.sqlite'));
    db.exec(`
      DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;
      DELETE FROM decision_records; DELETE FROM equity_snapshots;
      DELETE FROM trade_events; DELETE FROM traders; DELETE FROM strategies;
      DELETE FROM ai_models; DELETE FROM exchange_accounts;
    `);
    const account = exchanges.create({
      exchange: 'binance',
      label: 'v4-test',
      apiKey: 'k',
      apiSecretEnc: 'v1:00:00:00',
      testnet: true,
      canTrade: true,
    });
    const model = aiModels.create({
      provider: 'deepseek',
      label: 'v4-none',
      model: 'deepseek-chat',
      baseUrl: 'https://api.example.com',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 120,
      maxRetries: 3,
    });
    const strategy = strategyStore.create({
      name: 'v4-smart-exec-test',
      description: '',
      config: buildPortfolioQuantDefaultConfig('balanced'),
      presetId: null,
    });
    const trader = traderStore.create({
      name: 'V4-SmartExec-Bot',
      strategyId: strategy.id,
      aiModelId: model.id,
      exchangeAccountId: account.id,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      mode: 'portfolio_quant',
      dryRun: false,
    });
    traderId = trader.id;
  });

  test('★★★ 零裸仓窗口：Maker-First 加仓/减仓/例行平仓期间绝不提前撤除 closePosition 止损；-2022 干净对账', async () => {
    const callSeq: string[] = [];
    let orderSeq = 0;
    let liveQty = 2;

    const broker = makeBaseBroker({
      isDryRun: false,
      getPositions: async (sym): Promise<ExchangePosition[]> =>
        liveQty > 0
          ? [
              {
                symbol: sym ?? 'SOLUSDT',
                side: 'long',
                quantity: liveQty,
                entryPrice: 100,
                markPrice: 100,
                unrealizedPnl: 0,
                unrealizedPnlPercent: 0,
                leverage: 2,
                liquidationPrice: 55,
                marginType: 'isolated',
                marginUsed: 100,
                notional: liveQty * 100,
              },
            ]
          : [],
      getMarkPrice: async () => 100,
      getOpenAlgoOrders: async () => [
        {
          algoId: 'SL-LIVE-1',
          clientAlgoId: 'sl-live-1',
          algoType: 'CONDITIONAL',
          orderType: 'STOP_MARKET',
          symbol: 'SOLUSDT',
          side: 'SELL',
          positionSide: 'BOTH',
          timeInForce: 'GTC',
          quantity: '0',
          algoStatus: 'NEW',
          triggerPrice: '85',
          price: '0',
          closePosition: true,
          reduceOnly: false,
          workingType: 'MARK_PRICE',
          priceProtect: true,
          createTime: Date.now(),
          updateTime: Date.now(),
          triggerTime: 0,
        },
      ],
      cancelAllOrders: async () => {
        callSeq.push('cancelAllOrders');
      },
      cancelOrder: async (_sym, id, kind) => {
        callSeq.push(`cancelOrder:${kind}:${id}`);
        return true;
      },
      placeOrder: async (req) => {
        orderSeq += 1;
        callSeq.push(`placeOrder:${req.type}:${req.timeInForce ?? 'MKT'}`);
        if (req.type === 'STOP_MARKET') {
          return makePlacedOrder({
            id: `SL-${orderSeq}`,
            symbol: req.symbol,
            side: req.side,
            type: 'STOP_MARKET',
            status: 'NEW',
            triggerPrice: req.triggerPrice,
          } as never);
        }
        return makePlacedOrder({
          id: `ORD-${orderSeq}`,
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          status: 'FILLED',
          executedQty: req.quantity ?? 0,
          avgPrice: req.price ?? 100,
          price: req.price,
        });
      },
    });

    const telemetry: SmartExecutionTelemetryEvent[] = [];
    const traderRow = traderStore.get(traderId)!;
    const auto = new AutoTrader({
      trader: traderRow,
      config: buildPortfolioQuantDefaultConfig('balanced'),
      registry: makeRegistry(),
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      marketData: { markPricesOf: async () => new Map([['SOLUSDT', 100]]) } as unknown as MarketDataService,
      broker,
      model: { complete: async () => { throw new Error('no llm'); } },
      onSmartExecution: (ev) => telemetry.push(ev),
    });

    // 预置一个带活止损的本地持仓
    positionStore.insert({
      traderId,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 2,
      entryPrice: 100,
      leverage: 2,
      liquidationPrice: 55,
      marginUsed: 100,
      stopLoss: 85,
      takeProfit: null,
      stopOrderId: 'SL-LIVE-1',
      tpOrderId: null,
      openReasoning: 'V4_OPEN',
      entryOrderId: 'INIT-1',
    });

    // 1) Maker-First executeAdd：下单必须发生在撤旧止损之前！
    callSeq.length = 0;
    const addOutcome = await (
      auto as unknown as { executeAdd(d: Decision): Promise<{ status: string }> }
    ).executeAdd({
      symbol: 'SOLUSDT',
      action: 'add_to_position',
      leverage: 2,
      positionSizeUsd: 100,
      quantity: 1,
      executionPolicy: 'maker_first',
      stopLoss: 85,
      takeProfit: null,
      confidence: 80,
      riskUsd: 5,
      reducePercent: null,
      reduceQuantity: null,
      reasoning: 'V4_ADD',
      setupScore: null,
      setupScoreBasis: '',
      adjustments: [],
    });
    assert.equal(addOutcome.status, 'ok');
    const firstPlaceAdd = callSeq.findIndex((c) => c.startsWith('placeOrder:LIMIT:GTX'));
    const firstCancelAdd = callSeq.findIndex((c) => c.startsWith('cancel'));
    assert.ok(firstPlaceAdd >= 0, `应有 LIMIT GTX 加仓单，实际序列: ${callSeq.join(' -> ')}`);
    assert.equal(
      firstCancelAdd,
      -1,
      `P2 #9 止损价未变且 closePosition 止损存活时，Maker-First 加仓应跳过冗余撤重挂！实际序列: ${callSeq.join(' -> ')}`,
    );
    assert.equal(
      callSeq.includes('placeOrder:STOP_MARKET:MKT'),
      false,
      `止损价未变时不得重挂重复 STOP_MARKET！实际序列: ${callSeq.join(' -> ')}`,
    );

    // 2) Maker-First executeReduce：止损价未变且原 closePosition 止损存活，跳过冗余撤重挂！
    liveQty = 3;
    callSeq.length = 0;
    const reduceOutcome = await (
      auto as unknown as { executeReduce(d: Decision): Promise<{ status: string }> }
    ).executeReduce({
      symbol: 'SOLUSDT',
      action: 'reduce_position',
      leverage: 2,
      positionSizeUsd: 100,
      quantity: 1,
      executionPolicy: 'maker_first',
      stopLoss: 85,
      takeProfit: null,
      confidence: 80,
      riskUsd: 0,
      reducePercent: null,
      reduceQuantity: 1,
      reasoning: 'V4_REDUCE',
      setupScore: null,
      setupScoreBasis: '',
      adjustments: [],
    });
    assert.equal(reduceOutcome.status, 'ok');
    const firstPlaceReduce = callSeq.findIndex((c) => c.startsWith('placeOrder:LIMIT:GTX'));
    const firstCancelReduce = callSeq.findIndex((c) => c.startsWith('cancel'));
    assert.ok(firstPlaceReduce >= 0);
    assert.equal(
      firstCancelReduce,
      -1,
      `P2 #9 止损价未变且 closePosition 止损存活时，Maker-First 减仓应跳过冗余撤重挂！实际序列: ${callSeq.join(' -> ')}`,
    );

    // 2b) 若止损收紧（85 -> 88），Maker-First 减仓成交后仍必须撤旧挂新（且晚于 GTX 成交）
    liveQty = 2;
    callSeq.length = 0;
    const tightenOutcome = await (
      auto as unknown as { executeReduce(d: Decision): Promise<{ status: string }> }
    ).executeReduce({
      symbol: 'SOLUSDT',
      action: 'reduce_position',
      leverage: 2,
      positionSizeUsd: 50,
      quantity: 0.5,
      executionPolicy: 'maker_first',
      stopLoss: 88,
      takeProfit: null,
      confidence: 80,
      riskUsd: 0,
      reducePercent: null,
      reduceQuantity: 0.5,
      reasoning: 'V4_REDUCE_TIGHTEN',
      setupScore: null,
      setupScoreBasis: '',
      adjustments: [],
    });
    assert.equal(tightenOutcome.status, 'ok');
    const tightenGtxIdx = callSeq.findIndex((c) => c.startsWith('placeOrder:LIMIT:GTX'));
    const tightenCancelIdx = callSeq.findIndex((c) => c.startsWith('cancel'));
    assert.ok(tightenGtxIdx >= 0 && tightenCancelIdx > tightenGtxIdx, '止损变动时应在 GTX 成交后更新止损');
    assert.ok(callSeq.includes('placeOrder:STOP_MARKET:MKT'), '止损变动时必须挂出新 STOP_MARKET');

    // 3) Maker-First executeClose（reason='model_decision'）：下单必须发生在撤旧止损之前，平仓后再撤残留止损！
    liveQty = 2;
    callSeq.length = 0;
    const closeOutcome = await (
      auto as unknown as { executeClose(d: Decision, r: 'model_decision'): Promise<{ status: string }> }
    ).executeClose(
      {
        symbol: 'SOLUSDT',
        action: 'close_long',
        leverage: 2,
        positionSizeUsd: 0,
        executionPolicy: 'maker_first',
        stopLoss: null,
        takeProfit: null,
        confidence: 80,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: 'V4_REBALANCE 例行调仓平仓',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: [],
      },
      'model_decision',
    );
    assert.equal(closeOutcome.status, 'ok');
    const firstPlaceClose = callSeq.findIndex((c) => c.startsWith('placeOrder:LIMIT:GTX'));
    const firstCancelClose = callSeq.findIndex((c) => c.startsWith('cancel'));
    assert.ok(firstPlaceClose >= 0);
    assert.ok(
      firstCancelClose > firstPlaceClose,
      `Maker-First 平仓必须在成交后才撤残留保护单！实际序列: ${callSeq.join(' -> ')}`,
    );

    // 验证遥测收集器同时通过回调与 drain 暴露完整记录（add + reduce + reduce_tighten + close = 4）
    assert.equal(telemetry.length, 4);
    assert.equal(auto.drainSmartExecutionEvents().length, 4);
    assert.equal(auto.drainSmartExecutionEvents().length, 0);

    // 4) -2022 场景：等待期止损已触发（交易所空仓），Maker-First executeClose 遇 -2022 干净走 bookVanishedPosition
    positionStore.insert({
      traderId,
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 0.01,
      entryPrice: 68000,
      leverage: 2,
      liquidationPrice: 40000,
      marginUsed: 340,
      stopLoss: 62000,
      takeProfit: null,
      stopOrderId: 'SL-BTC-1',
      tpOrderId: null,
      openReasoning: 'V4_OPEN',
      entryOrderId: 'BTC-INIT-1',
    });
    let btcGetPosCalls = 0;
    const broker2022 = makeBaseBroker({
      isDryRun: false,
      getPositions: async (): Promise<ExchangePosition[]> => {
        btcGetPosCalls += 1;
        // 首次平前核查仍有仓位；下单瞬间止损触发遇 -2022，随后二次核查为空仓
        return btcGetPosCalls === 1
          ? [
              {
                symbol: 'BTCUSDT',
                side: 'long',
                quantity: 0.01,
                entryPrice: 68000,
                markPrice: 62000,
                unrealizedPnl: -60,
                unrealizedPnlPercent: -17.65,
                leverage: 2,
                liquidationPrice: 40000,
                marginType: 'isolated',
                marginUsed: 340,
                notional: 620,
              },
            ]
          : [];
      },
      getMarkPrice: async () => 62000,
      placeOrder: async () => {
        throw new BinanceApiError(-2022, 'ReduceOnly Order is rejected', 400, null, '/fapi/v1/order');
      },
    });
    const auto2022 = new AutoTrader({
      trader: traderRow,
      config: buildPortfolioQuantDefaultConfig('balanced'),
      registry: makeRegistry(),
      market: makeBaseMarket(async () => ({ bidPrice: 62000, askPrice: 62001 })),
      marketData: { markPricesOf: async () => new Map([['BTCUSDT', 62000]]) } as unknown as MarketDataService,
      broker: broker2022,
      model: { complete: async () => { throw new Error('no llm'); } },
    });
    const vanishedRes = await (
      auto2022 as unknown as { executeClose(d: Decision, r: 'model_decision'): Promise<{ status: string; detail: string }> }
    ).executeClose(
      {
        symbol: 'BTCUSDT',
        action: 'close_long',
        leverage: 2,
        positionSizeUsd: 0,
        executionPolicy: 'maker_first',
        stopLoss: null,
        takeProfit: null,
        confidence: 80,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: 'V4_REBALANCE',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: [],
      },
      'model_decision',
    );
    assert.equal(vanishedRes.status, 'ok');
    assert.match(vanishedRes.detail, /-2022/);
    assert.equal(positionStore.getOpenBySymbol(traderId, 'BTCUSDT'), undefined, '本地仓位应已被干净结清');
    assert.ok(
      tradeStore.list(traderId, 20).some((t) => t.symbol === 'BTCUSDT'),
      '应通过 bookVanishedPosition 补记 trades 行',
    );
  });

  test('★★★ 模拟盘 Maker-First 开平账本闭环：开仓实记 2bp 进 orders.fee，closeBooking 优先采信 2bp 而非 5bp fallback', async () => {
    const traderRow = { ...traderStore.get(traderId)!, dryRun: true };
    let bboPhase: 'open' | 'close' = 'open';
    let tickCount = 0;

    // 模拟盘严格穿价：open(BUY) 挂 100.00 后市场卖一跌破至 99.90；close(SELL) 挂 110.00 后市场买一涨破至 110.10
    const market = makeBaseMarket(async (): Promise<BookTickerSnapshot> => {
      tickCount += 1;
      if (bboPhase === 'open') {
        return tickCount === 1
          ? { bidPrice: 100.0, askPrice: 100.05 }
          : { bidPrice: 99.85, askPrice: 99.9 };
      }
      return tickCount === 1
        ? { bidPrice: 109.95, askPrice: 110.0 }
        : { bidPrice: 110.1, askPrice: 110.15 };
    });

    const broker = makeBaseBroker({
      isDryRun: true,
      getMarkPrice: async () => (bboPhase === 'open' ? 100.0 : 110.0),
      placeOrder: async (req) =>
        makePlacedOrder({
          id: `DRY-${req.type}-${Date.now()}`,
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          status: req.type === 'STOP_MARKET' ? 'NEW' : 'FILLED',
          executedQty: req.type === 'STOP_MARKET' ? 0 : (req.quantity ?? 0),
          avgPrice: req.type === 'STOP_MARKET' ? 0 : (bboPhase === 'open' ? 100 : 110),
          triggerPrice: req.triggerPrice,
        } as never),
    });

    const auto = new AutoTrader({
      trader: traderRow,
      config: buildPortfolioQuantDefaultConfig('balanced'),
      registry: makeRegistry(),
      market,
      marketData: {
        markPricesOf: async () => new Map([['SOLUSDT', bboPhase === 'open' ? 100 : 110]]),
      } as unknown as MarketDataService,
      broker,
      model: { complete: async () => { throw new Error('no llm'); } },
    });

    const snapshot: MarketSnapshot = {
      symbol: 'SOLUSDT',
      sources: ['v4_portfolio'],
      price: 100,
      quoteVolume24h: 100_000_000,
      priceChangePercent24h: 1,
      high24h: 105,
      low24h: 95,
      primary: {
        timeframe: '4h',
        klines: [],
        closes: [100],
        volumes: [1000],
        ema: {},
        rsi: {},
        atr: {},
        macd: null,
      },
      isMajor: false,
      timeframes: [],
      derivatives: {
        openInterest: null,
        openInterestUsd: null,
        openInterestAvg: null,
        openInterestChangePercent: {},
        fundingRate: 0,
        nextFundingTime: null,
        markPrice: 100,
        indexPrice: 100,
      },
      quant: null,
    };

    const openRes = await (
      auto as unknown as {
        executeOpen(d: Decision, s: MarketSnapshot, m?: number): Promise<{ status: string; orderId?: string }>;
      }
    ).executeOpen(
      {
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 2,
        positionSizeUsd: 200,
        quantity: 2,
        executionPolicy: 'maker_first',
        stopLoss: 85,
        takeProfit: null,
        confidence: 80,
        riskUsd: 10,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: 'V4_OPEN',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: [],
      },
      snapshot,
      500,
    );
    assert.equal(openRes.status, 'ok');
    assert.ok(openRes.orderId);
    const entryOrderRow = orderStore.findByExchangeOrderId(traderId, openRes.orderId!);
    assert.ok(entryOrderRow);
    // 200 USDT × 2bp = 0.04 USDT
    assert.ok(Math.abs(entryOrderRow.fee - 0.04) < 1e-9, `开仓单应实记 2bp=0.04，实得 ${entryOrderRow.fee}`);

    // 平仓同样走 Maker-First 严格穿价成交（220 USDT × 2bp = 0.044 USDT）
    bboPhase = 'close';
    tickCount = 0;
    const closeRes = await (
      auto as unknown as { executeClose(d: Decision, r: 'model_decision'): Promise<{ status: string }> }
    ).executeClose(
      {
        symbol: 'SOLUSDT',
        action: 'close_long',
        leverage: 2,
        positionSizeUsd: 0,
        executionPolicy: 'maker_first',
        stopLoss: null,
        takeProfit: null,
        confidence: 80,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: 'V4_REBALANCE',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: [],
      },
      'model_decision',
    );
    assert.equal(closeRes.status, 'ok');

    const [trade] = tradeStore.list(traderId, 5);
    assert.ok(trade);
    // 往返真实总费 = 开仓 0.04 (2bp) + 平仓 0.044 (2bp) = 0.084（远低于传统双边 5bp 的 0.22！）
    assert.ok(
      Math.abs(trade.fee - 0.084) < 1e-9,
      `Maker-First 双边模拟账本应精确省费（期望 0.084，实得 ${trade.fee}）`,
    );
    assert.ok(Math.abs(trade.netPnl - (20 - 0.084)) < 1e-9);
  });

  test('★★★ buildTraderEquitySnapshot 仅在 isDryRun=true 时叠加未结资金费，实盘绝不双计', async () => {
    positionStore.insert({
      traderId,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 2,
      entryPrice: 100,
      leverage: 2,
      liquidationPrice: 55,
      marginUsed: 100,
      stopLoss: 85,
      takeProfit: null,
      stopOrderId: 'SL-1',
      tpOrderId: null,
      openReasoning: 'V4_OPEN',
      entryOrderId: 'OPEN-1',
    });

    const commonDeps = {
      traderId,
      account: {
        equity: 1020,
        walletBalance: 1006,
        availableBalance: 920,
        unrealizedPnl: 14,
        marginUsed: 100,
        openOrderMargin: 0,
      },
      exchangePositions: [],
      marketData: { markPricesOf: async () => new Map([['SOLUSDT', 107]]) } as unknown as MarketDataService,
      onWarn: () => {},
      getOpenAccruedFunding: () => 6.0,
    };

    const paperSnap = await buildTraderEquitySnapshot({ ...commonDeps, isDryRun: true });
    // initial(1000) + realized(0) + accruedFunding(6) + unrealized(14) = 1020
    assert.equal(paperSnap.equity, 1020, '模拟盘归属权益应计入未平仓已结算资金费');

    const liveSnap = await buildTraderEquitySnapshot({ ...commonDeps, isDryRun: false });
    // 实盘绝不叠加 getOpenAccruedFunding：1000 + 0 + 14 = 1014
    assert.equal(liveSnap.equity, 1014, '实盘归属权益绝不可叠加未结资金费（防双计）');
  });

  test('★★★ P0 #2 实盘 maker_partial_plus_taker：entry_order_id 锚定首成单 M1，sumEntryFeesForPosition 完整计入部分成交 CANCELED 挂单费且不串入旧回合', async () => {
    const traderRow = traderStore.get(traderId)!;
    const canceledIds = new Set<string>();
    let orderSeq = 0;

    // 预插入一笔同标的在 10s 前已平仓的历史回合 + 旧开仓单（验证反手开仓绝不把旧开仓费串进新仓位）
    const oldClosedAt = new Date(Date.now() - 10_000).toISOString();
    const oldOrderCreatedAt = new Date(Date.now() - 15_000).toISOString();
    orderStore.insert({
      traderId,
      exchangeOrderId: 'OLD-ENTRY-0',
      clientOrderId: 'old-entry-0',
      symbol: 'SOLUSDT',
      side: 'BUY',
      type: 'MARKET',
      purpose: 'entry',
      quantity: 1,
      price: null,
      stopPrice: null,
      status: 'FILLED',
      avgPrice: 95,
      filledQty: 1,
      fee: 0.99,
    });
    // 把旧订单时间戳拉回到旧平仓之前
    initDb(path.join(workDir, 'test.sqlite')).run(
      'UPDATE orders SET created_at = ? WHERE exchange_order_id = ?',
      oldOrderCreatedAt,
      'OLD-ENTRY-0',
    );
    tradeStore.insert({
      traderId,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 1,
      entryPrice: 95,
      exitPrice: 98,
      leverage: 2,
      grossPnl: 3,
      entryFee: 0.99,
      exitFee: 0.05,
      fundingFee: 0,
      closeReason: 'model_decision',
      openedAt: oldOrderCreatedAt,
      closedAt: oldClosedAt,
    });

    const broker = makeBaseBroker({
      isDryRun: false,
      getMarkPrice: async () => 100.2,
      placeOrder: async (req) => {
        orderSeq += 1;
        if (req.type === 'STOP_MARKET') {
          return makePlacedOrder({
            id: `SL-${orderSeq}`,
            symbol: req.symbol,
            side: req.side,
            type: 'STOP_MARKET',
            status: 'NEW',
            triggerPrice: req.triggerPrice,
          } as never);
        }
        if (req.type === 'MARKET') {
          return makePlacedOrder({
            id: 'MKT-T2',
            symbol: req.symbol,
            side: req.side,
            type: 'MARKET',
            status: 'FILLED',
            executedQty: req.quantity ?? 0,
            avgPrice: 100.2,
          });
        }
        return makePlacedOrder({
          id: 'GTX-M1',
          symbol: req.symbol,
          side: req.side,
          type: 'LIMIT',
          status: 'NEW',
          price: req.price,
        });
      },
      cancelOrder: async (_sym, id) => {
        canceledIds.add(String(id));
        return true;
      },
      getOrder: async (_sym, id) =>
        makeOrderResponse({
          orderId: id,
          symbol: 'SOLUSDT',
          side: 'BUY',
          status: canceledIds.has(String(id)) ? 'CANCELED' : 'PARTIALLY_FILLED',
          executedQty: '0.4',
          avgPrice: '100.00',
          origQty: '1',
          price: '100.00',
        }),
      getUserTrades: async () => [
        {
          id: 1,
          orderId: 'GTX-M1',
          symbol: 'SOLUSDT',
          side: 'BUY',
          price: '100',
          qty: '0.4',
          quoteQty: '40',
          realizedPnl: '0',
          commission: '0.008',
          commissionAsset: 'USDT',
          marginAsset: 'USDT',
          time: Date.now(),
          buyer: true,
          maker: true,
          positionSide: 'BOTH',
        },
        {
          id: 2,
          orderId: 'MKT-T2',
          symbol: 'SOLUSDT',
          side: 'BUY',
          price: '100.2',
          qty: '0.6',
          quoteQty: '60.12',
          realizedPnl: '0',
          commission: '0.03',
          commissionAsset: 'USDT',
          marginAsset: 'USDT',
          time: Date.now(),
          buyer: true,
          maker: false,
          positionSide: 'BOTH',
        },
      ],
    });

    const auto = new AutoTrader({
      trader: traderRow,
      config: buildPortfolioQuantDefaultConfig('balanced'),
      registry: makeRegistry(),
      // 两次 BBO 相同 -> 跳过重定价，直接 Attempt 0 部分成 (0.4 @ GTX-M1 CANCELED) + Step 3 MARKET (0.6 @ MKT-T2 FILLED)
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      marketData: { markPricesOf: async () => new Map([['SOLUSDT', 100]]) } as unknown as MarketDataService,
      broker,
      model: { complete: async () => { throw new Error('no llm'); } },
    });

    const snap: MarketSnapshot = {
      symbol: 'SOLUSDT',
      sources: ['v4_portfolio'],
      price: 100,
      quoteVolume24h: 100_000_000,
      priceChangePercent24h: 0,
      high24h: 102,
      low24h: 98,
      primary: {
        timeframe: '4h',
        klines: [],
        closes: [100],
        volumes: [1000],
        ema: {},
        rsi: {},
        atr: {},
        macd: null,
      },
      isMajor: false,
      timeframes: [],
      derivatives: {
        openInterest: null,
        openInterestUsd: null,
        openInterestAvg: null,
        openInterestChangePercent: {},
        fundingRate: 0,
        nextFundingTime: null,
        markPrice: 100,
        indexPrice: 100,
      },
      quant: null,
    };

    const res = await (
      auto as unknown as {
        executeOpen(d: Decision, s: MarketSnapshot, m?: number): Promise<{ status: string; orderId?: string }>;
      }
    ).executeOpen(
      {
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 2,
        positionSizeUsd: 100,
        quantity: 1,
        executionPolicy: 'maker_first',
        stopLoss: 85,
        takeProfit: null,
        confidence: 80,
        riskUsd: 5,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: 'V4_OPEN',
        setupScore: null,
        setupScoreBasis: '',
        adjustments: [],
      },
      snap,
      500,
    );

    assert.equal(res.status, 'ok');
    const pos = positionStore.getOpenBySymbol(traderId, 'SOLUSDT')!;
    assert.ok(pos);
    assert.equal(
      pos.entry_order_id,
      'GTX-M1',
      'positions.entry_order_id 必须为首成单 GTX-M1，才能与 reconstructRoundTrips.firstEntryOrderId 精确对齐',
    );
    const m1Row = orderStore.findByExchangeOrderId(traderId, 'GTX-M1');
    assert.equal(m1Row?.status, 'CANCELED');
    assert.ok((m1Row?.filledQty ?? 0) > 0);

    // 模拟真实时间差：M1/T2 落库早于 positions.opened_at 数秒（但晚于 oldClosedAt）
    const openedMs = Date.parse(pos.opened_at);
    const db = initDb(path.join(workDir, 'test.sqlite'));
    db.run(
      'UPDATE orders SET created_at = ? WHERE exchange_order_id = ?',
      new Date(openedMs - 5_000).toISOString(),
      'GTX-M1',
    );
    db.run(
      'UPDATE orders SET created_at = ? WHERE exchange_order_id = ?',
      new Date(openedMs - 1_000).toISOString(),
      'MKT-T2',
    );

    const summedFee = positionStore.sumEntryFeesForPosition(
      traderId,
      'SOLUSDT',
      pos.opened_at,
      pos.entry_order_id,
    );
    assert.ok(
      Math.abs(summedFee - 0.038) < 1e-9,
      `sumEntryFeesForPosition 必须计入 CANCELED 部分成交单 M1(0.008) + 市价补单 T2(0.03) 且排除旧仓 OLD-ENTRY-0(0.99)，实得 ${summedFee}`,
    );

    // 同步验证 maker_partial_only（仅 1 笔 CANCELED 部分成交挂单、无市价补单）同样精确计费
    orderStore.insert({
      traderId,
      exchangeOrderId: 'GTX-ONLY-1',
      clientOrderId: 'gtx-only-1',
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'LIMIT',
      purpose: 'entry',
      quantity: 0.003,
      price: 68000,
      stopPrice: null,
      status: 'CANCELED',
      avgPrice: 68000,
      filledQty: 0.002,
      fee: 0.0272,
    });
    const partialOnlyOpenedAt = new Date(Date.now() + 2_000).toISOString();
    const partialOnlyFee = positionStore.sumEntryFeesForPosition(
      traderId,
      'BTCUSDT',
      partialOnlyOpenedAt,
      'GTX-ONLY-1',
    );
    assert.ok(
      Math.abs(partialOnlyFee - 0.0272) < 1e-9,
      `maker_partial_only 的 CANCELED 部分成交单费用必须被完整计入，实得 ${partialOnlyFee}`,
    );
  });
});
