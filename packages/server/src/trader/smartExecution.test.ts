import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';
import {
  buildMomentumSniperDefaultConfig,
  buildPortfolioQuantDefaultConfig,
  defaultStrategyConfig,
  type Decision,
  type MarketSnapshot,
  type PortfolioQuantStateView,
  type SniperStateView,
} from '@aq/shared';
import { MarketPulseTracker } from '../radar/marketPulse.js';
import { BinanceMarketData, type BookTickerSnapshot } from '../binance/market.js';
import { BinanceBroker, type ExchangePosition, type PlaceOrderRequest, type PlacedOrder } from '../binance/broker.js';
import type { BinanceRest } from '../binance/rest.js';
import {
  getSharedMarketStreams,
  OrderFillBus,
  resetSharedMarketStreamsForTest,
  SharedMarketStreams,
} from '../radar/sharedMarketStreams.js';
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
  computeAdaptivePassivePeg,
  computeAdverseDriftBps,
  computeOrderBookImbalance,
  computePassivePegPrice,
  executeConcurrentMakerBatch,
  executeMakerFirstOrder,
  executeSmartOrder,
  fetchLiveBbo,
  PAPER_MAKER_FEE_RATE,
  PaperOrderBookMatcher,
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
  assert.equal(reqsB.length, 4, 'V5：首次 + 最多 2 次 -5022 退 tick 重试（共 3 次 GTX）+ 1 次 MARKET 兜底');
  assert.deepEqual(
    reqsB.map((r) => [r.type, r.price]),
    [
      ['LIMIT', 100.05],
      ['LIMIT', 100.06],
      ['LIMIT', 100.07],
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
  let canceled1 = false;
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
          avgPrice: 68140,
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
    cancelOrder: async () => {
      canceled1 = true;
      return true;
    },
    getOrder: async (_sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: 'BTCUSDT',
        side: 'BUY',
        status: canceled1 ? 'CANCELED' : 'NEW',
        executedQty: '0',
        origQty: '0.002',
        price: '68000',
      }),
    getMarkPrice: async () => 68140,
  });

  const market = makeBaseMarket(async () => {
    bboStep += 1;
    // 第 2 次拉 BBO 上移 +140 (+20.6bp：超过 BTC 15bp 重挂漂移封顶，但仍在 35bp 入场市价兜底上限内)
    return bboStep === 1
      ? { bidPrice: 68000, askPrice: 68001 }
      : { bidPrice: 68140, askPrice: 68141 };
  });

  const res = await executeMakerFirstOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: { ...broker, getMarkPrice: async () => 68140 },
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

  assert.equal(placedReqs.length, 2, '超 15bp 漂移封顶跳过重挂，窗口末 20.6bp <= 35bp 转 MARKET 兜底');
  assert.equal(placedReqs[1]!.type, 'MARKET');
  assert.equal(res.outcome, 'taker_fallback');
  assert.equal(res.driftCapped, true);

  // V5 防追插针顶：当 BTC 逆向飙升 +44bp (> 35bp 入场追单上限) 时，拒发市价单并返回 skipped
  const spikeReqs: PlaceOrderRequest[] = [];
  let spikeBboCall = 0;
  const spikeRes = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: makeBaseBroker({
        placeOrder: async (req) => {
          spikeReqs.push(req);
          return makePlacedOrder({
            id: '9399',
            symbol: req.symbol,
            side: req.side,
            type: req.type,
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
      }),
      market: makeBaseMarket(async () => {
        spikeBboCall += 1;
        return spikeBboCall === 1
          ? { bidPrice: 68000, askPrice: 68001 }
          : { bidPrice: 68300, askPrice: 68301 };
      }),
      registry: reg,
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0,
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
  assert.equal(spikeReqs.length, 1, '超 35bp 入场追顶上限时严禁补发 MARKET 单');
  assert.equal(spikeRes.outcome, 'skipped');
  assert.equal(spikeRes.filledQty, 0);
  assert.equal(spikeRes.driftCapped, true);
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

/* -------------------------------------------------------------------------- */
/*  6. V5 Smart Execution 2.0 Comprehensive Tests                             */
/* -------------------------------------------------------------------------- */

test('★★★ V5 自适应 OBI 1-Tick 盘口内改善（computeAdaptivePassivePeg）严格 Post-Only 与 OBI 门控', () => {
  const reg = makeRegistry();
  // SOL tickSize = 0.01；5-tick spread (100.00 / 100.05)
  assert.equal(computeOrderBookImbalance(60, 40), 0.2);
  assert.equal(computeOrderBookImbalance(undefined, 40), null);
  assert.ok(Math.abs(computeAdverseDriftBps('BUY', 100, 100.2) - 20) < 1e-9);
  assert.ok(Math.abs(computeAdverseDriftBps('SELL', 100, 99.8) - 20) < 1e-9);

  // BUY: spreadTicks=5 >= 2 && OBI=0.2 >= -0.35 -> 改善 1 tick 到 100.01 (< 100.05)
  const buyImp = computeAdaptivePassivePeg(reg, 'SOLUSDT', 'BUY', {
    bidPrice: 100.0,
    askPrice: 100.05,
    bidQty: 60,
    askQty: 40,
  });
  assert.equal(buyImp.pegPrice, 100.01);
  assert.equal(buyImp.improvedInsideSpread, true);
  assert.equal(buyImp.spreadTicks, 5);

  // BUY: 极端卖压 OBI = -0.60 < -0.35 -> 拒绝前插，保守贴 bestBid=100.00
  const buyAdverseObi = computeAdaptivePassivePeg(reg, 'SOLUSDT', 'BUY', {
    bidPrice: 100.0,
    askPrice: 100.05,
    bidQty: 20,
    askQty: 80,
  });
  assert.equal(buyAdverseObi.pegPrice, 100.0);
  assert.equal(buyAdverseObi.improvedInsideSpread, false);

  // SELL: spreadTicks=5 >= 2 && OBI=-0.2 <= +0.35 -> 改善 1 tick 到 100.04 (> 100.00)
  const sellImp = computeAdaptivePassivePeg(reg, 'SOLUSDT', 'SELL', {
    bidPrice: 100.0,
    askPrice: 100.05,
    bidQty: 40,
    askQty: 60,
  });
  assert.equal(sellImp.pegPrice, 100.04);
  assert.equal(sellImp.improvedInsideSpread, true);

  // SELL: 极端买压 OBI = +0.60 > +0.35 -> 拒绝前插，保守贴 bestAsk=100.05
  const sellAdverseObi = computeAdaptivePassivePeg(reg, 'SOLUSDT', 'SELL', {
    bidPrice: 100.0,
    askPrice: 100.05,
    bidQty: 80,
    askQty: 20,
  });
  assert.equal(sellAdverseObi.pegPrice, 100.05);
  assert.equal(sellAdverseObi.improvedInsideSpread, false);

  // 1-tick 价差（100.00 / 100.01）严禁前插（否则必撞 -5022）
  const oneTick = computeAdaptivePassivePeg(reg, 'SOLUSDT', 'BUY', {
    bidPrice: 100.0,
    askPrice: 100.01,
    bidQty: 80,
    askQty: 20,
  });
  assert.equal(oneTick.pegPrice, 100.0);
  assert.equal(oneTick.improvedInsideSpread, false);
  assert.equal(oneTick.spreadTicks, 1);
});

test('★★★ V5 -5022 刷新最新 BBO（bypassCache=true）后再退 1 tick 重试，避免陈旧缓存连续拒单', async () => {
  const seenBypassFlags: boolean[] = [];
  const placedPrices: number[] = [];
  let bboReads = 0;

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedPrices.push(req.price ?? 0);
      if (placedPrices.length === 1) {
        throw new BinanceApiError(-5022, 'Post Only order rejected', 400, null, '/fapi/v1/order');
      }
      return makePlacedOrder({
        id: '9801',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'FILLED',
        executedQty: req.quantity ?? 0,
        avgPrice: req.price ?? 0,
        price: req.price,
      });
    },
  });

  const res = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market: makeBaseMarket(),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.02,
      sleep: async () => {},
      bookTickerSource: (_sym, opts) => {
        bboReads += 1;
        seenBypassFlags.push(Boolean(opts?.bypassCache));
        // 首次读到 100.00/100.05；撞 -5022 后刷新盘口发现已跌到 99.90/99.93！
        if (bboReads === 1) {
          return { bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 };
        }
        return { bidPrice: 99.9, askPrice: 99.93, bidQty: 50, askQty: 50 };
      },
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

  // 首次 inside-spread = 100.01 撞 -5022 -> bypassCache=true 刷新到 99.90 -> 退 1 tick 到 99.89 一次成交！
  assert.deepEqual(seenBypassFlags, [false, true]);
  assert.deepEqual(placedPrices, [100.01, 99.89]);
  assert.equal(res.outcome, 'maker_full');
  assert.deepEqual(res.filledOrderIds, ['9801']);
});

test('★★★ V5 Queue Preservation（平静盘口/有利变动绝不撤单）+ 最大 4 次重挂与末 4s 冻结 + 平仓超 1.4x 漂移提前市价清仓', async () => {
  // Case A: 平静盘口 + 有利下跌（BUY 时 bestBid 从 100.00 跌向 99.98）绝不撤单丢队
  const placedCalm: PlaceOrderRequest[] = [];
  const canceledCalm: string[] = [];
  let pollIdx = 0;

  const calmRes = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: makeBaseBroker({
        placeOrder: async (req) => {
          placedCalm.push(req);
          return makePlacedOrder({
            id: `CALM-${placedCalm.length}`,
            symbol: req.symbol,
            side: req.side,
            type: req.type,
            status: 'NEW',
            price: req.price,
          });
        },
        cancelOrder: async (_s, id) => {
          canceledCalm.push(String(id));
          return true;
        },
        getOrder: async (_s, id) => {
          pollIdx += 1;
          // 第 5 次检查时成交（期间跨越多次 6s 重挂检查点）
          const done = pollIdx >= 5;
          return makeOrderResponse({
            orderId: id,
            symbol: 'SOLUSDT',
            side: 'BUY',
            status: done ? 'FILLED' : 'NEW',
            executedQty: done ? '1' : '0',
            avgPrice: done ? '100.00' : '0',
            origQty: '1',
            price: '100.00',
          });
        },
      }),
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.01 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.02,
      sleep: async () => {},
      repegIntervalMs: 6_000,
      freezeFinalMs: 4_000,
      userStreamRestFallbackMs: 4_000,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 1,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
      patienceMs: 35_000,
    },
  );
  assert.equal(placedCalm.length, 1, '平静盘口跨越多个 6s 检查点绝不撤单重挂');
  assert.equal(canceledCalm.length, 0);
  assert.equal(calmRes.outcome, 'maker_full');
  assert.equal(calmRes.repegCount, 0);

  // Case B: 温和逆向漂移（每次 +3bp，在 25bp 山寨上限内）最多重挂 4 次且末 4s 冻结不再重挂
  const placedRepeg: PlaceOrderRequest[] = [];
  const canceledRepeg = new Set<string>();
  let bboIdx = 0;
  const repegRes = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: makeBaseBroker({
        placeOrder: async (req) => {
          placedRepeg.push(req);
          const id = `RP-${placedRepeg.length}`;
          if (req.type === 'MARKET') {
            return makePlacedOrder({
              id,
              symbol: req.symbol,
              side: req.side,
              type: 'MARKET',
              status: 'FILLED',
              executedQty: req.quantity ?? 0,
              avgPrice: 100.18,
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
        cancelOrder: async (_s, id) => {
          canceledRepeg.add(String(id));
          return true;
        },
        getOrder: async (_s, id) =>
          makeOrderResponse({
            orderId: id,
            symbol: 'SOLUSDT',
            side: 'BUY',
            status: canceledRepeg.has(String(id)) ? 'CANCELED' : 'NEW',
            executedQty: '0',
            origQty: '1',
            price: '100',
          }),
        getMarkPrice: async () => 100.18,
      }),
      market: makeBaseMarket(async () => {
        // 每次上涨 0.03（+3bp）：6次检查最多 +18bp < 25bp，测试 maxRepegs=4 硬上限
        const px = Number((100 + bboIdx * 0.03).toFixed(2));
        bboIdx += 1;
        return { bidPrice: px, askPrice: Number((px + 0.01).toFixed(2)) };
      }),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.05,
      sleep: async () => {},
      repegIntervalMs: 6_000,
      maxRepegs: 4,
      freezeFinalMs: 4_000,
      userStreamRestFallbackMs: 2_000,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 1,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
      patienceMs: 40_000,
    },
  );
  // 1 初始 GTX + 最多 4 次重挂 GTX = 5 张 LIMIT + 1 张 MARKET = 6
  assert.equal(repegRes.repegCount, 4, '单腿最多重挂 4 次');
  assert.equal(placedRepeg.filter((r) => r.type === 'LIMIT').length, 5);
  assert.equal(placedRepeg.filter((r) => r.type === 'MARKET').length, 1);

  // Case C: 平仓腿（SELL exit）逆向大跌 > 1.4 × 15bp = 21bp（BTC 跌 30bp）时提前中止等待并市价清仓
  const exitReqs: PlaceOrderRequest[] = [];
  const exitCanceled = new Set<string>();
  let exitBboCalls = 0;
  const exitRes = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker: makeBaseBroker({
        placeOrder: async (req) => {
          exitReqs.push(req);
          const id = `EX-${exitReqs.length}`;
          return makePlacedOrder({
            id,
            symbol: req.symbol,
            side: req.side,
            type: req.type,
            status: req.type === 'MARKET' ? 'FILLED' : 'NEW',
            executedQty: req.type === 'MARKET' ? (req.quantity ?? 0) : 0,
            avgPrice: req.type === 'MARKET' ? 67790 : 0,
            price: req.price,
          });
        },
        cancelOrder: async (_s, id) => {
          exitCanceled.add(String(id));
          return true;
        },
        getOrder: async (_s, id) =>
          makeOrderResponse({
            orderId: id,
            symbol: 'BTCUSDT',
            side: 'SELL',
            status: exitCanceled.has(String(id)) ? 'CANCELED' : 'NEW',
            executedQty: '0',
            origQty: '0.01',
            price: '68001',
          }),
        getMarkPrice: async () => 67790,
      }),
      market: makeBaseMarket(async () => {
        exitBboCalls += 1;
        return exitBboCalls === 1
          ? { bidPrice: 68000, askPrice: 68001 }
          : { bidPrice: 67790, askPrice: 67791 }; // -30.9bp > 21bp (1.4 * 15bp)
      }),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.3,
      sleep: async () => {},
      repegIntervalMs: 6_000,
      userStreamRestFallbackMs: 2_000,
    },
    {
      symbol: 'BTCUSDT',
      side: 'SELL',
      quantity: 0.01,
      purpose: 'exit',
      reduceOnly: true,
      fallbackPrice: 68000,
      patienceMs: 35_000,
    },
  );
  assert.equal(exitRes.outcome, 'taker_fallback');
  assert.equal(exitRes.driftCapped, true);
  assert.ok((exitRes.waitedMs ?? 999_999) < 15_000, `平仓暴跌应提前清仓，实际等待 ${exitRes.waitedMs}ms`);
  assert.equal(exitReqs.length, 2, '1 次 GTX + 提前中止 1 次 MARKET，绝不追低重挂');
});

test('★★★ V5 实盘 OrderFillBus <50ms WS 唤醒：0 次 REST getOrder 轮询、直读 USDT 手续费、BNB 自动回落 feeForOrder', async () => {
  const bus = new OrderFillBus();
  bus.setUserStreamLive(1, true);
  let getOrderCalls = 0;
  let feeForOrderCalls = 0;
  let capturedClientId = '';

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      capturedClientId = req.clientOrderId ?? '';
      // 模拟币安 8ms 后通过 UserDataStream 推送 FILLED（含 USDT 结算资产手续费）
      setTimeout(() => {
        bus.publishOrderUpdate(1, {
          e: 'ORDER_TRADE_UPDATE',
          E: Date.now(),
          T: Date.now(),
          o: {
            s: req.symbol,
            c: capturedClientId,
            S: req.side,
            o: 'LIMIT',
            f: 'GTX',
            q: String(req.quantity),
            p: String(req.price),
            ap: String(req.price),
            sp: '0',
            x: 'TRADE',
            X: 'FILLED',
            i: '8389766285736312999',
            l: String(req.quantity),
            z: String(req.quantity),
            L: String(req.price),
            n: '0.04',
            N: 'USDT',
            T: Date.now(),
            t: '55001',
            b: '0',
            a: '0',
            m: true,
            R: false,
            wt: 'MARK_PRICE',
            ot: 'LIMIT',
            ps: 'BOTH',
            cp: false,
            AP: '0',
            cr: '0',
            rp: '0',
            pP: false,
            si: 0,
            ss: 0,
            V: 'NONE',
            pm: 'NONE',
            gtd: 0,
          },
        });
      }, 8);
      return makePlacedOrder({
        id: '8389766285736312999',
        clientId: capturedClientId,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    getOrder: async () => {
      getOrderCalls += 1;
      return null;
    },
  });

  const t0 = Date.now();
  const res = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => {
        feeForOrderCalls += 1;
        return 0.04;
      },
      orderFillBus: bus,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 2,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
      patienceMs: 5_000,
    },
  );
  const elapsed = Date.now() - t0;

  assert.equal(res.outcome, 'maker_full');
  assert.equal(getOrderCalls, 0, 'WS live 时必须 0 次 REST getOrder 轮询');
  assert.equal(feeForOrderCalls, 0, 'WS 已带权威 USDT 结算手续费时免打 userTrades REST');
  assert.ok(elapsed < 100, `WS 唤醒应 < 100ms（目标 < 50ms），实得 ${elapsed}ms`);
  assert.equal(res.totalFee, 0.04);
  assert.deepEqual(res.filledOrderIds, ['8389766285736312999']);
  assert.equal(bus.isOrderManaged(1, '8389766285736312999'), false, '结束后必须清理托管标记');
});

test('★★★ V5 确定性零 RNG PaperOrderBookMatcher：严格穿价、盘口内 Queue #1 (>=500ms 驻留) 与排队耗尽触价', () => {
  // 1) Rule A: 严格穿价立即成（含连续 minTradePrice 水印）
  const mCross = new PaperOrderBookMatcher({
    symbol: 'BTCUSDT',
    side: 'BUY',
    pegPrice: 95_000,
    orderNotionalUsd: 500,
    initialBid: 95_000,
    initialAsk: 95_000.1,
    initialBidQty: 1,
    initialAskQty: 1,
    placedAtMs: 1_000,
  });
  assert.equal(mCross.onTick({ nowMs: 1_200, bidPrice: 95_000, askPrice: 95_000.1, lastPrice: 95_000 }).filled, false);
  const crossRes = mCross.onTick({ nowMs: 1_400, minTradePrice: 94_999.9 });
  assert.equal(crossRes.filled, true);
  assert.equal(crossRes.reason, 'strict_cross');

  // 2) Rule B1: 盘口内改善（Queue #1）在 < 500ms 驻留前不成交，>= 500ms 后首次触价即成
  const mInside = new PaperOrderBookMatcher({
    symbol: 'SOLUSDT',
    side: 'BUY',
    pegPrice: 100.01,
    orderNotionalUsd: 200,
    initialBid: 100.0,
    initialAsk: 100.05,
    placedAtMs: 10_000,
    insideSpreadDwellMs: 500,
  });
  assert.equal(mInside.placedInsideSpread, true);
  assert.equal(mInside.onTick({ nowMs: 10_300, lastPrice: 100.01 }).filled, false, '未满 500ms 驻留不得成');
  const insideFill = mInside.onTick({ nowMs: 10_500, lastPrice: 100.01 });
  assert.equal(insideFill.filled, true);
  assert.equal(insideFill.reason, 'inside_spread_touch');

  // 3) Rule B2: 贴盘挂单（1-tick BTC）按 clamp(topLevelUsd, $2k, $250k) + orderNotional 与 OBI 份额消耗队列
  const mQueue = new PaperOrderBookMatcher({
    symbol: 'BTCUSDT',
    side: 'BUY',
    pegPrice: 100_000,
    orderNotionalUsd: 1_000,
    initialBid: 100_000,
    initialAsk: 100_000.1,
    initialBidQty: 0.1, // topLevelUsd = $10,000（在 $2k..$250k 内）-> queueAheadUsd = $11,000
    initialAskQty: 0.1, // OBI = 0 -> directionalShare = 0.5
    placedAtMs: 20_000,
  });
  assert.equal(mQueue.queueAheadUsd, 11_000);
  // 触价成交 $10,000 × 0.5 = $5,000 < $11,000 -> 仍在排队
  const q1 = mQueue.onTick({ nowMs: 21_000, lastPrice: 100_000, deltaQuoteVolUsd: 10_000 });
  assert.equal(q1.filled, false);
  assert.equal(q1.touchedVolUsd, 5_000);
  // 再触价成交 $12,000 × 0.5 = $6,000 -> 累计 $11,000 >= $11,000 -> 确定性队列耗尽成交！
  const q2 = mQueue.onTick({ nowMs: 22_000, lastPrice: 100_000, deltaQuoteVolUsd: 12_000 });
  assert.equal(q2.filled, true);
  assert.equal(q2.reason, 'queue_cleared');
});

test('★★★ V5 MANDATORY P0 FIX：入场撤后不明且 unknownExecQty > 0 返回结构化 { ambiguous: true, filledQty }，绝不裸抛丢止损', async () => {
  const placedReqs: PlaceOrderRequest[] = [];
  const recorded: RecordOrderInput[] = [];
  const warns: string[] = [];

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      placedReqs.push(req);
      return makePlacedOrder({
        id: '9777',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async () => false,
    getOrder: async (_sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: 'SOLUSDT',
        side: 'BUY',
        // 二次撤单后仍显示 PARTIALLY_FILLED（stillLive 撤后不明），但明确已成交 1.2 SOL！
        status: 'PARTIALLY_FILLED',
        executedQty: '1.2',
        avgPrice: '100.00',
        origQty: '2',
        price: '100.00',
      }),
  });

  const res = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: false,
      broker,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: (level, msg) => {
        if (level === 'warn') warns.push(msg);
      },
      recordOrder: (r) => recorded.push(r),
      feeForOrder: async () => 0.024,
      sleep: async () => {},
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 2,
      purpose: 'entry',
      reduceOnly: false,
      leverage: 2,
      fallbackPrice: 100,
    },
  );

  assert.equal(placedReqs.length, 1, '撤后不明绝不可补发市价单（防双倍成交）');
  assert.equal(res.ambiguous, true, '必须返回结构化 ambiguous: true 供调用方立刻挂 STOP_MARKET');
  assert.ok(res.ambiguousReason && res.ambiguousReason.includes('撤后状态不明'));
  assert.equal(res.filledQty, 1.2);
  assert.equal(res.makerQty, 1.2);
  assert.equal(res.takerQty, 0);
  assert.equal(res.avgPrice, 100);
  assert.equal(res.firstFilledOrderId, '9777');
  assert.deepEqual(res.filledOrderIds, ['9777']);
  assert.equal(res.outcome, 'maker_partial_only');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.filledQty, 1.2);
  assert.ok(warns.length >= 1);
});

test('★★★ V5 BinanceBroker.simulateLimit() -5022 改用实时 BBO 校验，消除 markPrice 基差噪声误拒', async () => {
  const rest = {} as unknown as BinanceRest;
  const market = {
    // 模拟永续基差噪声：markPrice=99.90 低于盘口 bestBid=100.00 / bestAsk=100.05
    async premiumIndex() {
      return [{ symbol: 'SOLUSDT', markPrice: '99.90' }];
    },
    async ticker24h() {
      return [{ symbol: 'SOLUSDT', lastPrice: '100.00' }];
    },
    async bookTicker() {
      return { bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 };
    },
  } as unknown as BinanceMarketData;

  const broker = new BinanceBroker(rest, market, makeRegistry(), { dryRun: true });

  // 旧代码按 markPrice=99.90 会对 BUY limit=100.00 误抛 -5022；新代码按 bestAsk=100.05 正确放行 NEW！
  const passiveBuy = await broker.placeOrder({
    symbol: 'SOLUSDT',
    side: 'BUY',
    type: 'LIMIT',
    quantity: 1,
    price: 100.0,
    timeInForce: 'GTX',
  });
  assert.equal(passiveBuy.status, 'NEW');

  // 盘口内 1-tick 改善 BUY 100.01 < bestAsk 100.05 同样放行 NEW
  const insideBuy = await broker.placeOrder({
    symbol: 'SOLUSDT',
    side: 'BUY',
    type: 'LIMIT',
    quantity: 1,
    price: 100.01,
    timeInForce: 'GTX',
  });
  assert.equal(insideBuy.status, 'NEW');

  // BUY >= bestAsk (100.05) 必须精确抛 -5022
  await assert.rejects(
    () =>
      broker.placeOrder({
        symbol: 'SOLUSDT',
        side: 'BUY',
        type: 'LIMIT',
        quantity: 1,
        price: 100.05,
        timeInForce: 'GTX',
      }),
    /-5022|Post Only/i,
  );

  // SELL <= bestBid (100.00) 必须精确抛 -5022
  await assert.rejects(
    () =>
      broker.placeOrder({
        symbol: 'SOLUSDT',
        side: 'SELL',
        type: 'LIMIT',
        quantity: 1,
        price: 100.0,
        timeInForce: 'GTX',
      }),
    /-5022|Post Only/i,
  );
});

test('★★★ V5 executeConcurrentMakerBatch：10 腿并发监控、紧急市价分离统计、快腿 0ms 即刻回调、保证金预留与 AbortSignal 瞬时取消', async () => {
  const streams = new SharedMarketStreams();
  const bus = new OrderFillBus();
  bus.setUserStreamLive(1, true);

  let activePlace = 0;
  let maxActivePlace = 0;
  const settledOrder: string[] = [];
  const executionPhaseOrder: string[] = [];
  const canceledOrderIds: string[] = [];

  const reg = new SymbolRegistry(
    Array.from({ length: 10 }, (_, idx) => ({
      symbol: `SYM${idx}USDT`,
      baseAsset: `SYM${idx}`,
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
    })),
  );

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      activePlace += 1;
      maxActivePlace = Math.max(maxActivePlace, activePlace);
      await new Promise((r) => setTimeout(r, 3));
      activePlace -= 1;

      const id = `B-${req.symbol}-${req.type}`;
      executionPhaseOrder.push(`${req.type}:${req.symbol}`);

      if (req.type === 'MARKET') {
        return makePlacedOrder({
          id,
          clientId: req.clientOrderId ?? id,
          symbol: req.symbol,
          side: req.side,
          type: 'MARKET',
          status: 'FILLED',
          executedQty: req.quantity ?? 0,
          avgPrice: 100,
        });
      }

      // SYM1 最快（5ms 成交），SYM2 较慢（45ms 成交），其余 15ms 成交
      const fillDelayMs = req.symbol === 'SYM1USDT' ? 5 : req.symbol === 'SYM2USDT' ? 45 : 15;
      setTimeout(() => {
        bus.publishOrderUpdate(1, {
          e: 'ORDER_TRADE_UPDATE',
          E: Date.now(),
          T: Date.now(),
          o: {
            s: req.symbol,
            c: req.clientOrderId ?? id,
            S: req.side,
            o: 'LIMIT',
            f: 'GTX',
            q: String(req.quantity),
            p: String(req.price),
            ap: String(req.price),
            sp: '0',
            x: 'TRADE',
            X: 'FILLED',
            i: id,
            l: String(req.quantity),
            z: String(req.quantity),
            L: String(req.price),
            n: '0.02',
            N: 'USDT',
            T: Date.now(),
            t: `T-${id}`,
            b: '0',
            a: '0',
            m: true,
            R: false,
            wt: 'MARK_PRICE',
            ot: 'LIMIT',
            ps: 'BOTH',
            cp: false,
            AP: '0',
            cr: '0',
            rp: '0',
            pP: false,
            si: 0,
            ss: 0,
            V: 'NONE',
            pm: 'NONE',
            gtd: 0,
          },
        });
      }, fillDelayMs);

      return makePlacedOrder({
        id,
        clientId: req.clientOrderId ?? id,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async (_sym, id) => {
      canceledOrderIds.push(String(id));
      return true;
    },
    getOrder: async (sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: sym,
        side: 'BUY',
        status: 'CANCELED',
        executedQty: '0',
        origQty: '1',
        price: '100',
      }),
    getMarkPrice: async () => 100,
  });

  const baseCtx: SmartExecutionContext = {
    traderId: 1,
    isDryRun: false,
    broker,
    market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 })),
    registry: reg,
    effectiveConfig: () => defaultStrategyConfig(),
    emit: () => {},
    recordOrder: () => {},
    feeForOrder: async () => 0.02,
    orderFillBus: bus,
  };

  // 1) 1 条紧急市价腿 + 6 条 Maker 入场腿 + 1 条超出保证金池的入场腿（每条 notional=$100, lev=2 -> 需 $51 含 1.02 缓冲）
  //    保证金池 = $310 -> 放行 6 条 entry ($306)，第 7 条 entry (SYM7) 必须被确定性跳过！
  const batchRes = await executeConcurrentMakerBatch(
    baseCtx,
    [
      {
        id: 'urgent-0',
        urgentMarket: true,
        input: {
          symbol: 'SYM0USDT',
          side: 'SELL',
          quantity: 1,
          purpose: 'exit',
          reduceOnly: true,
          fallbackPrice: 100,
        },
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `entry-${i + 1}`,
        input: {
          symbol: `SYM${i + 1}USDT`,
          side: 'BUY' as const,
          quantity: 1,
          purpose: 'entry' as const,
          reduceOnly: false,
          leverage: 2,
          fallbackPrice: 100,
        },
      })),
    ],
    {
      placeConcurrency: 3,
      batchPatienceMs: 2_000,
      availableMarginUsd: 310,
      marginReserveBuffer: 1.02,
      bookTickerOwnerId: 'batch-owner-1',
      sharedStreams: streams,
      onLegSettled: (r) => {
        settledOrder.push(r.symbol);
      },
    },
  );

  // 断言：紧急市价腿最先发出，独立计入 urgentMarketNotionalUsd 且不污染 Maker 成交率
  assert.equal(executionPhaseOrder[0], 'MARKET:SYM0USDT');
  assert.equal(batchRes.summary.urgentMarketNotionalUsd, 100);
  assert.equal(batchRes.summary.takerNotionalUsd, 0);
  assert.equal(batchRes.summary.makerFillRatePct, 100);

  // 断言：并发放置度严格 <= 3
  assert.ok(maxActivePlace <= 3, `初始放置并发度应 <= 3，实得 ${maxActivePlace}`);

  // 断言：SYM7 被保证金预留门禁确定性跳过，不发单
  const sym7 = batchRes.legs.find((l) => l.symbol === 'SYM7USDT');
  assert.equal(sym7?.status, 'skipped');
  assert.equal(sym7?.skipReason, 'insufficient_pre_reserved_margin');

  // 断言：快腿 SYM1 在慢腿 SYM2 之前即刻触发 onLegSettled（0ms 等待兄弟腿）
  assert.ok(
    settledOrder.indexOf('SYM1USDT') < settledOrder.indexOf('SYM2USDT'),
    `快腿 SYM1 应先于慢腿 SYM2 结算：${settledOrder.join(' -> ')}`,
  );

  // 断言：finally 已自动释放 @bookTicker 引用计数
  assert.equal(streams.getSubscribedBookTickerSymbols().length, 0);

  // 2) 测试单标的抢占（onLegActive）与批次级 AbortSignal 瞬时唤醒
  const batchAc = new AbortController();
  const quietBus = new OrderFillBus();
  quietBus.setUserStreamLive(2, true);
  const quietBroker = makeBaseBroker({
    placeOrder: async (req) =>
      makePlacedOrder({
        id: `Q-${req.symbol}`,
        clientId: req.clientOrderId ?? `Q-${req.symbol}`,
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        status: 'NEW',
        price: req.price,
      }),
    cancelOrder: async (_s, id) => {
      canceledOrderIds.push(String(id));
      return true;
    },
    getOrder: async (sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: sym,
        side: 'BUY',
        status: 'CANCELED',
        executedQty: '0',
        origQty: '1',
        price: '100',
      }),
  });

  const tAbort0 = Date.now();
  const activeAborts = new Map<string, () => void>();
  const abortedBatch = await executeConcurrentMakerBatch(
    { ...baseCtx, traderId: 2, broker: quietBroker, orderFillBus: quietBus },
    [
      {
        input: {
          symbol: 'SYM8USDT',
          side: 'BUY',
          quantity: 1,
          purpose: 'entry',
          reduceOnly: false,
          fallbackPrice: 100,
        },
      },
      {
        input: {
          symbol: 'SYM9USDT',
          side: 'BUY',
          quantity: 1,
          purpose: 'entry',
          reduceOnly: false,
          fallbackPrice: 100,
        },
      },
    ],
    {
      batchPatienceMs: 10_000,
      signal: batchAc.signal,
      bookTickerOwnerId: 'batch-abort-test',
      sharedStreams: streams,
      onLegActive: (sym, abortLeg) => {
        activeAborts.set(sym, abortLeg);
        if (sym === 'SYM8USDT') {
          // 单标的抢占 SYM8，随后触发整批 SIGTERM AbortSignal
          setTimeout(() => abortLeg(), 5);
          setTimeout(() => batchAc.abort(), 15);
        }
      },
    },
  );
  const abortElapsed = Date.now() - tAbort0;

  assert.ok(abortElapsed < 500, `AbortSignal 必须瞬时唤醒并并行撤单（<500ms），实得 ${abortElapsed}ms`);
  assert.equal(abortedBatch.summary.aborted, true);
  assert.equal(abortedBatch.summary.okLegs, 0);
  assert.equal(abortedBatch.summary.takerNotionalUsd, 0, '停机撤单绝不触发市价兜底');
  assert.ok(canceledOrderIds.includes('Q-SYM8USDT'));
  assert.ok(canceledOrderIds.includes('Q-SYM9USDT'));
  assert.equal(streams.getSubscribedBookTickerSymbols().length, 0);
});

/* -------------------------------------------------------------------------- */
/*  7. Wave 2D Execution Safety Regression Tests (P0 REST Fallback + P1 Gate) */
/* -------------------------------------------------------------------------- */

test('★★★ P0 回归(a)：传入生产形态 orderFillBus 但 isUserStreamLive=false（Gate.io / 币安 WS 断连）时 REST getOrder 立刻轮询捕获成交，不等 40s 超时', async () => {
  const bus = new OrderFillBus();
  // 显式保持未 live（生产中 Gate.io 无币安 UserDataStream 或币安 WS 断开时均为 false）
  assert.equal(bus.isUserStreamLive(77), false);

  let getOrderCalls = 0;
  let feeForOrderCalls = 0;
  const broker = makeBaseBroker({
    placeOrder: async (req) =>
      makePlacedOrder({
        id: 'REST-FB-1',
        clientId: req.clientOrderId ?? 'rest-fb-1',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      }),
    getOrder: async (_sym, id) => {
      getOrderCalls += 1;
      return makeOrderResponse({
        orderId: id,
        symbol: 'SOLUSDT',
        side: 'BUY',
        // 首次 REST 轮询即发现已在交易所成交
        status: 'FILLED',
        executedQty: '2',
        avgPrice: '100.01',
        origQty: '2',
        price: '100.01',
      });
    },
  });

  const t0 = Date.now();
  const res = await executeSmartOrder(
    {
      traderId: 77,
      isDryRun: false,
      broker,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => {
        feeForOrderCalls += 1;
        return 0.04;
      },
      // 生产形态：ctx 与 input 同时注入 orderFillBus
      orderFillBus: bus,
      repegIntervalMs: 6_000,
      userStreamRestFallbackMs: 15,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 2,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
      patienceMs: 5_000,
      orderFillBus: bus,
    },
  );
  const elapsed = Date.now() - t0;

  assert.equal(res.outcome, 'maker_full');
  assert.equal(res.filledQty, 2);
  assert.equal(res.makerQty, 2);
  assert.equal(res.takerQty, 0);
  assert.ok(getOrderCalls >= 1, `isUserStreamLive=false 时必须执行 REST getOrder 轮询，实得 ${getOrderCalls}`);
  assert.equal(feeForOrderCalls, 1);
  assert.ok(elapsed < 1_000, `应在首次 REST 轮询内立即检出成交（<< 5s/40s 耐心窗），实耗时 ${elapsed}ms`);
});

test('★★★ P0 回归(b)：等待中途 isUserStreamLive 由 true 翻为 false（币安 WS 断流）时，下一拍自动切入 REST getOrder 轮询捕获成交', async () => {
  const bus = new OrderFillBus();
  bus.setUserStreamLive(88, true);

  let getOrderCalls = 0;
  let filledOnExchange = false;
  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      // 模拟挂单后 15ms 币安 UserDataStream 断流（true -> false），随后 35ms 挂单在交易所撮合成交（无 WS 推送）
      setTimeout(() => {
        bus.setUserStreamLive(88, false);
      }, 15);
      setTimeout(() => {
        filledOnExchange = true;
      }, 35);
      return makePlacedOrder({
        id: 'MID-DROP-1',
        clientId: req.clientOrderId ?? 'mid-drop-1',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    getOrder: async (_sym, id) => {
      getOrderCalls += 1;
      return makeOrderResponse({
        orderId: id,
        symbol: 'SOLUSDT',
        side: 'BUY',
        status: filledOnExchange ? 'FILLED' : 'NEW',
        executedQty: filledOnExchange ? '1.5' : '0',
        avgPrice: filledOnExchange ? '100.01' : '0',
        origQty: '1.5',
        price: '100.01',
      });
    },
  });

  const t0 = Date.now();
  const res = await executeSmartOrder(
    {
      traderId: 88,
      isDryRun: false,
      broker,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 })),
      registry: makeRegistry(),
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.03,
      orderFillBus: bus,
      repegIntervalMs: 25,
      userStreamRestFallbackMs: 15,
    },
    {
      symbol: 'SOLUSDT',
      side: 'BUY',
      quantity: 1.5,
      purpose: 'entry',
      reduceOnly: false,
      fallbackPrice: 100,
      patienceMs: 5_000,
      orderFillBus: bus,
    },
  );
  const elapsed = Date.now() - t0;

  assert.equal(res.outcome, 'maker_full');
  assert.equal(res.filledQty, 1.5);
  assert.ok(getOrderCalls >= 2, `WS 中途掉线后必须动态切回 REST 轮询直至检出成交，实得 ${getOrderCalls} 次`);
  assert.ok(elapsed < 1_000, `应在 WS 掉线后的后续 REST 轮询内迅速检出成交，实耗时 ${elapsed}ms`);
});

test('★★★ P1 回归：Gate.io 机器人严禁读取或订阅币安 SharedMarketStreams，严格使用自有 bookTickerSource（含 -5022 bypassCache 与批量执行）', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'aq-gate-isolation-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  resetSharedMarketStreamsForTest();

  try {
    // 1) 向进程共享币安 SharedMarketStreams 注入截然不同的 SOLUSDT 盘口（$200.00 / $200.02），
    //    模拟同进程币安机器人已启动 SharedMarketStreams 时的跨所污染风险！
    const shared = getSharedMarketStreams();
    shared.ingestBookTicker({
      s: 'SOLUSDT',
      b: '200.00',
      B: '500',
      a: '200.02',
      A: '500',
      E: Date.now(),
      T: Date.now(),
    });

    // 1a) fetchLiveBbo 在 useSharedBinanceStreams=false / exchangeKey='gate' 下绝不读取币安共享流（即使 bypassCache=true）
    const gateBookCalls: Array<{ sym: string; bypassCache: boolean }> = [];
    const gateMarket = makeBaseMarket((async (sym: string, opts?: { bypassCache?: boolean }) => {
      gateBookCalls.push({ sym, bypassCache: Boolean(opts?.bypassCache) });
      return opts?.bypassCache
        ? { bidPrice: 99.9, askPrice: 99.95, bidQty: 40, askQty: 40 }
        : { bidPrice: 100.0, askPrice: 100.05, bidQty: 40, askQty: 40 };
    }) as MarketPort['bookTicker']);

    const bboNoShared = await fetchLiveBbo(
      {
        market: gateMarket,
        broker: makeBaseBroker({ getMarkPrice: async () => 100 }),
        registry: makeRegistry(),
        exchangeKey: 'gate',
      },
      'SOLUSDT',
      100,
      { bypassCache: true },
    );
    assert.ok(bboNoShared);
    assert.equal(bboNoShared!.bidPrice, 99.9, 'Gate fetchLiveBbo(bypassCache=true) 必须读 Gate 盘口，严禁读币安 200.00');
    assert.equal(bboNoShared!.askPrice, 99.95);
    assert.deepEqual(gateBookCalls[0], { sym: 'SOLUSDT', bypassCache: true });

    // 2) AutoTrader 绑定 Gate.io 账户跑 executeV5SmartBatch：
    //    - 零币安 @bookTicker 订阅（getSubscribedBookTickerSymbols().length === 0）
    //    - 首次挂单用 Gate BBO（100.01），撞 -5022 后以 bypassCache=true 刷新 Gate BBO 到 99.90 退 1 tick -> 99.89
    //    - 无币安 UserDataStream，自动走 REST getOrder 轮询立即检出成交
    const gateAccount = exchanges.create({
      exchange: 'gate',
      label: 'gate-v5-test',
      apiKey: 'gate-k',
      apiSecretEnc: 'v1:00:00:00',
      testnet: true,
      canTrade: true,
    });
    const model = aiModels.create({
      provider: 'deepseek',
      label: 'gate-v5-none',
      model: 'deepseek-chat',
      baseUrl: 'https://api.example.com',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const strategy = strategyStore.create({
      name: 'gate-v5-strat',
      description: '',
      config: buildPortfolioQuantDefaultConfig('adaptive'),
      presetId: null,
    });
    const gateTrader = traderStore.create({
      name: 'Gate-V5-Bot',
      strategyId: strategy.id,
      aiModelId: model.id,
      exchangeAccountId: gateAccount.id,
      cycleIntervalMinutes: 240,
      initialEquity: 1000,
      mode: 'portfolio_quant',
      dryRun: false,
    });

    // 就算进程单例上其它 ID 误置 live 或注入了币安 BBO，Gate 机器人也绝不触碰 sharedMarketStreams
    let acquireCalled = false;
    const origAcquire = shared.acquireBookTickers.bind(shared);
    shared.acquireBookTickers = (...args) => {
      acquireCalled = true;
      return origAcquire(...args);
    };

    const gtxPrices: number[] = [];
    let getOrderPolls = 0;
    const gateBroker = makeBaseBroker({
      isDryRun: false,
      getMarkPrice: async () => 100,
      placeOrder: async (req) => {
        if (req.type === 'STOP_MARKET') {
          return makePlacedOrder({
            id: 'GATE-SL-1',
            symbol: req.symbol,
            side: req.side,
            type: 'STOP_MARKET',
            status: 'NEW',
            triggerPrice: req.triggerPrice,
          } as never);
        }
        gtxPrices.push(req.price ?? 0);
        if (gtxPrices.length === 1) {
          throw new BinanceApiError(-5022, 'POC_FILL_IMMEDIATELY (-5022)', 400, null, '/futures/usdt/orders');
        }
        return makePlacedOrder({
          id: 'GATE-GTX-2',
          clientId: req.clientOrderId ?? 'gate-gtx-2',
          symbol: req.symbol,
          side: req.side,
          type: 'LIMIT',
          status: 'NEW',
          price: req.price,
        });
      },
      getOrder: async (_sym, id) => {
        getOrderPolls += 1;
        return makeOrderResponse({
          orderId: id,
          symbol: 'SOLUSDT',
          side: 'BUY',
          status: 'FILLED',
          executedQty: '2',
          avgPrice: '99.89',
          origQty: '2',
          price: '99.89',
        });
      },
      getUserTrades: async () => [
        {
          id: 101,
          orderId: 'GATE-GTX-2',
          symbol: 'SOLUSDT',
          side: 'BUY',
          price: '99.89',
          qty: '2',
          quoteQty: '199.78',
          realizedPnl: '0',
          commission: '0.0399',
          commissionAsset: 'USDT',
          marginAsset: 'USDT',
          time: Date.now(),
          buyer: true,
          maker: true,
          positionSide: 'BOTH',
        },
      ],
    });

    gateBookCalls.length = 0;
    const autoGate = new AutoTrader({
      trader: gateTrader,
      config: buildPortfolioQuantDefaultConfig('adaptive'),
      registry: makeRegistry(),
      market: gateMarket,
      marketData: { markPricesOf: async () => new Map([['SOLUSDT', 100]]) } as unknown as MarketDataService,
      broker: gateBroker,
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

    try {
      const batchOutcomes = await (
        autoGate as unknown as {
          executeV5SmartBatch(input: {
            phase: 'entry' | 'exit';
            decisions: readonly Decision[];
            snapshots: Map<string, MarketSnapshot>;
            availableMarginUsd?: number;
            freshHighWater: number;
            config: ReturnType<typeof buildPortfolioQuantDefaultConfig>;
            patienceMs?: number;
          }): Promise<Array<{ decision: Decision; outcome: { status: string; detail: string } }>>;
        }
      ).executeV5SmartBatch({
        phase: 'entry',
        decisions: [
          {
            symbol: 'SOLUSDT',
            action: 'open_long',
            leverage: 2,
            positionSizeUsd: 200,
            quantity: 2,
            executionPolicy: 'maker_first',
            stopLoss: 85,
            takeProfit: null,
            confidence: 100,
            riskUsd: 15,
            reducePercent: null,
            reduceQuantity: null,
            reasoning: 'GATE_V5_OPEN',
            setupScore: null,
            setupScoreBasis: 'V4_OPEN',
            adjustments: [],
          },
        ],
        snapshots: new Map([['SOLUSDT', snap]]),
        availableMarginUsd: 500,
        freshHighWater: 1000,
        config: buildPortfolioQuantDefaultConfig('adaptive'),
        patienceMs: 2_000,
      });

      assert.equal(batchOutcomes.length, 1);
      assert.equal(batchOutcomes[0]!.outcome.status, 'ok');
      assert.equal(acquireCalled, false, 'Gate.io 机器人严禁向币安 SharedMarketStreams 订阅 @bookTicker');
      assert.deepEqual(shared.getSubscribedBookTickerSymbols(), []);
      // Gate 盘口 100.00/100.05 -> 首次 inside-spread 100.01；撞 -5022 -> bypassCache=true 刷新 Gate 到 99.90 退 1 tick -> 99.89！
      // 若误读币安 SharedMarketStreams，价格会变成 200.00/200.01！
      assert.deepEqual(gtxPrices, [100.01, 99.89]);
      assert.deepEqual(gateBookCalls, [
        { sym: 'SOLUSDT', bypassCache: false },
        { sym: 'SOLUSDT', bypassCache: true },
      ]);
      assert.ok(getOrderPolls >= 1, 'Gate.io 必须走 REST getOrder 轮询检出成交');
      const pos = positionStore.getOpenBySymbol(gateTrader.id, 'SOLUSDT');
      assert.ok(pos);
      assert.equal(pos!.entry_price, 99.89);
      assert.equal(pos!.stop_order_id, 'GATE-SL-1');
    } finally {
      shared.acquireBookTickers = origAcquire;
    }
  } finally {
    resetSharedMarketStreamsForTest();
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/*  8. Stage 2A Regression Tests: Rule B2 Pulse Wiring + Margin Reclamation   */
/* -------------------------------------------------------------------------- */

test('★★★ P0-2：MarketPulseTracker.getSymbolPulseWindow 精确按游标聚合滚动成交额增量与高低价（零重复计账、零下单前污染）', () => {
  const tracker = new MarketPulseTracker();
  const t0 = Date.UTC(2027, 0, 2, 4, 0, 0);

  // 下单前历史帧（含一次低至 67990 的旧成交）
  tracker.ingestBatch(
    [{ s: 'BTCUSDT', c: '67990.0', o: '68000', h: '68100', l: '67900', q: '1000000000', E: t0 }],
    t0,
  );
  tracker.ingestBatch(
    [{ s: 'BTCUSDT', c: '68000.0', o: '68000', h: '68100', l: '67900', q: '1000040000', E: t0 + 1_000 }],
    t0 + 1_000,
  );

  // 滚动窗口读取（默认 5s）
  const winAll = tracker.getSymbolPulseWindow('btcusdt', { windowMs: 5_000, nowMs: t0 + 1_500 });
  assert.ok(winAll);
  assert.equal(winAll.deltaQuoteVolUsd, 40_000);
  assert.equal(winAll.minTradePrice, 67_990);
  assert.equal(winAll.maxTradePrice, 68_000);
  assert.equal(winAll.frameCount, 2);

  // 锚定下单游标（sinceSeq = winAll.cursorSeq）：无新帧时必须返回 0 增量与 null 高低价
  const emptyAfter = tracker.getSymbolPulseWindow('BTCUSDT', {
    sinceSeq: winAll.cursorSeq,
    nowMs: t0 + 2_000,
  });
  assert.ok(emptyAfter);
  assert.equal(emptyAfter.frameCount, 0);
  assert.equal(emptyAfter.deltaQuoteVolUsd, 0);
  assert.equal(emptyAfter.minTradePrice, null);
  assert.equal(emptyAfter.maxTradePrice, null);

  // 下单后新到两帧（同秒内瞬时下探 67999.8 后弹回 68000.1，累计成交额 +$85k）
  tracker.ingestBatch(
    [{ s: 'BTCUSDT', c: '67999.8', o: '68000', h: '68100', l: '67900', q: '1000090000', E: t0 + 2_500 }],
    t0 + 2_500,
  );
  tracker.ingestBatch(
    [{ s: 'BTCUSDT', c: '68000.1', o: '68000', h: '68100', l: '67900', q: '1000125000', E: t0 + 3_000 }],
    t0 + 3_000,
  );

  const delta1 = tracker.getSymbolPulseWindow('BTCUSDT', {
    sinceSeq: emptyAfter.cursorSeq,
    nowMs: t0 + 3_100,
  });
  assert.ok(delta1);
  assert.equal(delta1.frameCount, 2);
  assert.equal(delta1.deltaQuoteVolUsd, 85_000);
  assert.equal(delta1.minTradePrice, 67_999.8, '必须精准保留帧间低点，且绝不混入下单前的 67990');
  assert.equal(delta1.maxTradePrice, 68_000.1);
  assert.equal(delta1.lastPrice, 68_000.1);

  // 二次轮询推进游标后绝不重复计账
  const delta2 = tracker.getSymbolPulseWindow('BTCUSDT', {
    sinceSeq: delta1.cursorSeq,
    nowMs: t0 + 3_300,
  });
  assert.ok(delta2);
  assert.equal(delta2.frameCount, 0);
  assert.equal(delta2.deltaQuoteVolUsd, 0);
});

test('★★★ P0-2：模拟盘 1-tick 主流币 BTCUSDT 经 readPaperTick + WS onBookTickerUpdate 激活 Rule B2 (queue_cleared) 与帧间高低水位检测', async () => {
  const cfg = defaultStrategyConfig();

  // Case A：readPaperTick 接通 MarketPulseTracker，1-tick 价差（68000.0 / 68000.1）绝不穿价，靠真实触价成交额清空队头触发 Rule B2
  // 队头深度：bidQty=0.5 BTC @ 68000 = $34,000；orderNotional = 0.01 * 68000 = $680 → queueAhead = $34,680；
  // 均衡 OBI=0 → directionalShare = 0.5 → 需累计触价成交额 >= $69,360 才触发 queue_cleared！
  const pulseA = new MarketPulseTracker();
  const baseNowA = Date.now();
  // 下单前先喂一帧含极低旧价 67500 的历史帧，验证绝不会污染下单后的水位！
  pulseA.ingestBatch(
    [{ s: 'BTCUSDT', c: '67500.0', o: '68000', h: '68100', l: '67400', q: '500000000', E: baseNowA - 2_000 }],
    baseNowA - 2_000,
  );
  pulseA.ingestBatch(
    [{ s: 'BTCUSDT', c: '68000.1', o: '68000', h: '68100', l: '67400', q: '500010000', E: baseNowA - 500 }],
    baseNowA - 500,
  );

  let sleepStepA = 0;
  let marketFallbackA = false;
  const resA = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: true,
      broker: makeBaseBroker({
        isDryRun: true,
        placeOrder: async () => {
          marketFallbackA = true;
          throw new Error('Rule B2 应以 Maker 成交，绝不回落 MARKET');
        },
      }),
      market: makeBaseMarket(async () => ({
        bidPrice: 68_000.0,
        askPrice: 68_000.1,
        bidQty: 0.5,
        askQty: 0.5,
      })),
      registry: makeRegistry(),
      effectiveConfig: () => cfg,
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0,
      marketPulseTracker: pulseA,
      paperPollMs: 10,
      sleep: async () => {
        sleepStepA += 1;
        const ts = baseNowA + sleepStepA * 10;
        if (sleepStepA === 1) {
          // 首次触价 +$30k（share=0.5 → +$15k < $34,680，尚在排队）
          pulseA.ingestBatch(
            [{ s: 'BTCUSDT', c: '68000.0', o: '68000', h: '68100', l: '67400', q: '500040000', E: ts }],
            ts,
          );
        } else if (sleepStepA === 2) {
          // 第 2 拍无新成交，验证不重复累加之前 $30k
        } else if (sleepStepA === 3) {
          // 再来 +$45k 触价（累计有效消耗 $15k + $22.5k = $37.5k >= $34,680 → Rule B2 queue_cleared 确定性成交！）
          pulseA.ingestBatch(
            [{ s: 'BTCUSDT', c: '68000.0', o: '68000', h: '68100', l: '67400', q: '500085000', E: ts }],
            ts,
          );
        }
      },
    },
    {
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.01,
      purpose: 'entry',
      reduceOnly: false,
      leverage: 2,
      fallbackPrice: 68_000.0,
      patienceMs: 200,
    },
  );
  assert.equal(marketFallbackA, false);
  assert.equal(sleepStepA, 3, '第 1 拍未清队、第 2 拍无新量不重算、第 3 拍清队瞬间必须正好第 3 拍成交');
  assert.equal(resA.outcome, 'maker_full');
  assert.equal(resA.avgPrice, 68_000.0);
  assert.ok(Math.abs(resA.totalFee - 680 * PAPER_MAKER_FEE_RATE) < 1e-9);

  // Case B：WS onBookTickerUpdate 实时回调路径同样接通 MarketPulseTracker，帧间低水位 minTradePrice 瞬间唤醒成交
  const streamsB = new SharedMarketStreams();
  const pulseB = new MarketPulseTracker();
  const nowB = Date.now();
  streamsB.ingestBookTicker({
    s: 'BTCUSDT',
    b: '68000.0',
    B: '1.0',
    a: '68000.1',
    A: '1.0',
    E: nowB,
    T: nowB,
  });
  pulseB.ingestBatch(
    [{ s: 'BTCUSDT', c: '68000.1', o: '68000', h: '68100', l: '67900', q: '800000000', E: nowB }],
    nowB,
  );

  // 20ms 后推送瞬时下探 67999.9 又迅速弹回 68000.1 的两帧脉冲 + 1 帧 BBO 更新（BBO 仍维持 68000.0/68000.1 未穿价），
  // 验证 onBookTickerUpdate 消费 minTradePrice=67999.9 < 68000.0 零轮询瞬间唤醒成交！
  setTimeout(() => {
    const t = Date.now();
    pulseB.ingestBatch(
      [{ s: 'BTCUSDT', c: '67999.9', o: '68000', h: '68100', l: '67900', q: '800005000', E: t }],
      t,
    );
    pulseB.ingestBatch(
      [{ s: 'BTCUSDT', c: '68000.1', o: '68000', h: '68100', l: '67900', q: '800008000', E: t + 1 }],
      t + 1,
    );
    streamsB.ingestBookTicker({
      s: 'BTCUSDT',
      b: '68000.0',
      B: '1.0',
      a: '68000.1',
      A: '1.0',
      E: t + 2,
      T: t + 2,
    });
  }, 20);

  const tStartB = Date.now();
  const resB = await executeSmartOrder(
    {
      traderId: 1,
      isDryRun: true,
      broker: makeBaseBroker({ isDryRun: true, getMarkPrice: async () => 68_000.0 }),
      market: makeBaseMarket(async () => ({
        bidPrice: 68_000.0,
        askPrice: 68_000.1,
        bidQty: 1.0,
        askQty: 1.0,
      })),
      registry: makeRegistry(),
      effectiveConfig: () => cfg,
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0,
      sharedStreams: streamsB,
      marketPulseTracker: pulseB,
      paperPollMs: 1_500, // 故意拉长轮询间隔，证明由 WS onBookTickerUpdate + pulse 水位瞬时唤醒！
    },
    {
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.01,
      purpose: 'entry',
      reduceOnly: false,
      leverage: 2,
      fallbackPrice: 68_000.0,
      patienceMs: 3_000,
    },
  );
  const elapsedB = Date.now() - tStartB;
  assert.equal(resB.outcome, 'maker_full');
  assert.ok(elapsedB < 500, `WS onBookTickerUpdate 应立即消费帧间 minTradePrice 唤醒（<<1500ms），实耗 ${elapsedB}ms`);
});

test('★★★ P1-2：executeConcurrentMakerBatch 前序腿因 open_prep_skipped / entry_drift_capped / 异常 / 部分成交退还预扣保证金并透传单腿限额，防止尾腿饿死', async () => {
  const reg = new SymbolRegistry(
    ['LEG1USDT', 'LEG2USDT', 'LEG3USDT', 'LEG4USDT', 'LEG5USDT'].map((symbol) => ({
      symbol,
      baseAsset: symbol.replace('USDT', ''),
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
    })),
  );

  // 每腿名义 $100 @ 2x × 1.02 缓冲 = $51 保证金。
  // 保证金池仅 $105（仅够同时在途 2 腿 = $102）：
  //   - LEG1：onBeforeLeg 返回 open_prep_skipped → 立即退还 $51；
  //   - LEG2：盘中逆向飙升 +80bp 触发 entry_drift_capped（0 成交）→ 立即退还 $51；
  //   - LEG3：正常 Maker 全成（消耗 $51）；
  //   - LEG4（尾腿 1）：旧逻辑会直接被判 insufficient_pre_reserved_margin 饿死！新逻辑吃到退还保证金成功全成！
  //   - LEG5（尾腿 2）：LEG3 + LEG4 已耗 $102，余 $3 < $51 → 最终仍精确拦截 insufficient_pre_reserved_margin，严防 -2019！
  const bus = new OrderFillBus();
  bus.setUserStreamLive(99, true);
  const bboReads = new Map<string, number>();
  const beforeLimits = new Map<string, { reserved?: number; maxLeg?: number; remaining?: number }>();

  const broker = makeBaseBroker({
    placeOrder: async (req) => {
      const id = `M-${req.symbol}`;
      if (req.symbol === 'LEG2USDT') {
        // LEG2 保持 NEW 直至窗口结束，由 markPrice=100.80 (+80bp > 55bp) 触发 entry_drift_capped
        return makePlacedOrder({
          id,
          clientId: req.clientOrderId ?? id,
          symbol: req.symbol,
          side: req.side,
          type: 'LIMIT',
          status: 'NEW',
          price: req.price,
        });
      }
      // LEG3 / LEG4 8ms 后通过 WS 全成
      setTimeout(() => {
        bus.publishOrderUpdate(99, {
          e: 'ORDER_TRADE_UPDATE',
          E: Date.now(),
          T: Date.now(),
          o: {
            s: req.symbol,
            c: req.clientOrderId ?? id,
            S: req.side,
            o: 'LIMIT',
            f: 'GTX',
            q: String(req.quantity),
            p: String(req.price),
            ap: String(req.price),
            sp: '0',
            x: 'TRADE',
            X: 'FILLED',
            i: id,
            l: String(req.quantity),
            z: String(req.quantity),
            L: String(req.price),
            n: '0.02',
            N: 'USDT',
            T: Date.now(),
            t: `T-${id}`,
            b: '0',
            a: '0',
            m: true,
            R: false,
            wt: 'MARK_PRICE',
            ot: 'LIMIT',
            ps: 'BOTH',
            cp: false,
            AP: '0',
            cr: '0',
            rp: '0',
            pP: false,
            si: 0,
            ss: 0,
            V: 'NONE',
            pm: 'NONE',
            gtd: 0,
          },
        });
      }, 8);
      return makePlacedOrder({
        id,
        clientId: req.clientOrderId ?? id,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async () => true,
    getOrder: async (sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: sym,
        side: 'BUY',
        status: 'CANCELED',
        executedQty: '0',
        origQty: '1',
        price: '100',
      }),
    getMarkPrice: async (sym) => (sym === 'LEG2USDT' ? 100.8 : 100),
  });

  const market = makeBaseMarket(async (sym) => {
    const n = (bboReads.get(sym) ?? 0) + 1;
    bboReads.set(sym, n);
    if (sym === 'LEG2USDT' && n >= 2) {
      return { bidPrice: 100.8, askPrice: 100.85, bidQty: 50, askQty: 50 };
    }
    return { bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 };
  });

  const batchRes = await executeConcurrentMakerBatch(
    {
      traderId: 99,
      isDryRun: false,
      broker,
      market,
      registry: reg,
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.02,
      orderFillBus: bus,
      repegIntervalMs: 15,
      userStreamRestFallbackMs: 15,
    },
    ['LEG1USDT', 'LEG2USDT', 'LEG3USDT', 'LEG4USDT', 'LEG5USDT'].map((symbol) => ({
      id: `id-${symbol}`,
      input: {
        symbol,
        side: 'BUY' as const,
        quantity: 1,
        purpose: 'entry' as const,
        reduceOnly: false,
        leverage: 2,
        fallbackPrice: 100,
      },
    })),
    {
      batchPatienceMs: 60,
      availableMarginUsd: 105,
      marginReserveBuffer: 1.02,
      onBeforeLeg: async (leg, beforeCtx) => {
        beforeLimits.set(leg.input.symbol, {
          reserved: beforeCtx.reservedMarginUsd,
          maxLeg: beforeCtx.maxLegMarginUsd,
          remaining: beforeCtx.remainingMarginUsd,
        });
        if (leg.input.symbol === 'LEG1USDT') {
          return { proceed: false, skipReason: 'open_prep_skipped' };
        }
        return { proceed: true };
      },
    },
  );

  const bySym = new Map(batchRes.legs.map((l) => [l.symbol, l]));
  assert.equal(bySym.get('LEG1USDT')?.status, 'skipped');
  assert.equal(bySym.get('LEG1USDT')?.skipReason, 'open_prep_skipped');
  assert.equal(bySym.get('LEG2USDT')?.status, 'skipped');
  assert.equal(bySym.get('LEG2USDT')?.skipReason, 'entry_drift_capped');
  assert.equal(bySym.get('LEG3USDT')?.status, 'ok', 'LEG1 退还 $51 后 LEG3 必须立即发射并成交');
  assert.equal(bySym.get('LEG4USDT')?.status, 'ok', 'LEG2 漂移跳过退还 $51 后尾腿 LEG4 必须被唤醒并成交，绝不饿死');
  assert.equal(bySym.get('LEG5USDT')?.status, 'skipped');
  assert.equal(bySym.get('LEG5USDT')?.skipReason, 'insufficient_pre_reserved_margin');
  assert.equal(batchRes.summary.okLegs, 2);
  assert.equal(batchRes.summary.refundedMarginUsd, 102, 'LEG1 ($51) + LEG2 ($51) 合计应退还 $102');

  // 验证逐腿限额精确透传给 onBeforeLeg
  assert.equal(beforeLimits.get('LEG1USDT')?.maxLeg, 51);
  assert.equal(beforeLimits.get('LEG3USDT')?.maxLeg, 51);
  assert.equal(beforeLimits.get('LEG4USDT')?.reserved, 51);

  // Case B：前序腿异常抛错 + 部分成交（maker_partial_only）时同样精确退还未用保证金，解救尾腿
  // 保证金池 $80（buffer=1.02）：
  //   - ERRLEG（$100 @ 2x → 预扣 $51）：placeOrder 抛错 → 立即 100% 退还 $51；
  //   - PARTLEG（$100 @ 2x → 预扣 $51，余 $29）：仅成交 0.4（名义 $40 → 实耗 $20.4，退还 $30.6 → 余 $59.6）；
  //   - TAILLEG（$100 @ 2x → 需 $51 <= $59.6）：原本被堵在队列，拿到 PARTLEG 退还的 $30.6 后立即发射并全成！
  const reg2 = new SymbolRegistry(
    ['ERRLEGUSDT', 'PARTLEGUSDT', 'TAILLEGUSDT'].map((symbol) => ({
      symbol,
      baseAsset: symbol.replace('USDT', ''),
      quoteAsset: 'USDT',
      status: 'TRADING',
      pricePrecision: 2,
      quantityPrecision: 1,
      tickSize: 0.01,
      stepSize: 0.1,
      minQty: 0.1,
      maxQty: 10000,
      minNotional: 70, // 余量 0.6 * $100 = $60 < $70 → PARTLEG 形成 maker_partial_only 不追市价
      contractSize: 1,
    })),
  );
  const canceled2 = new Set<string>();
  const broker2 = makeBaseBroker({
    placeOrder: async (req) => {
      if (req.symbol === 'ERRLEGUSDT') {
        throw new Error('Binance -2019: Margin is insufficient');
      }
      if (req.symbol === 'TAILLEGUSDT') {
        return makePlacedOrder({
          id: 'T-OK',
          clientId: req.clientOrderId ?? 't-ok',
          symbol: req.symbol,
          side: req.side,
          type: 'LIMIT',
          status: 'FILLED',
          executedQty: req.quantity ?? 0,
          avgPrice: 100,
          price: req.price,
        });
      }
      return makePlacedOrder({
        id: 'P-1',
        clientId: req.clientOrderId ?? 'p-1',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: req.price,
      });
    },
    cancelOrder: async (_s, id) => {
      canceled2.add(String(id));
      return true;
    },
    getOrder: async (sym, id) =>
      makeOrderResponse({
        orderId: id,
        symbol: sym,
        side: 'BUY',
        status: canceled2.has(String(id)) ? 'CANCELED' : 'PARTIALLY_FILLED',
        executedQty: '0.4',
        avgPrice: '100',
        origQty: '1',
        price: '100',
      }),
    getMarkPrice: async () => 100,
  });

  const res2 = await executeConcurrentMakerBatch(
    {
      traderId: 100,
      isDryRun: false,
      broker: broker2,
      market: makeBaseMarket(async () => ({ bidPrice: 100.0, askPrice: 100.05, bidQty: 50, askQty: 50 })),
      registry: reg2,
      effectiveConfig: () => defaultStrategyConfig(),
      emit: () => {},
      recordOrder: () => {},
      feeForOrder: async () => 0.01,
      repegIntervalMs: 15,
      userStreamRestFallbackMs: 10,
    },
    ['ERRLEGUSDT', 'PARTLEGUSDT', 'TAILLEGUSDT'].map((symbol) => ({
      id: `id-${symbol}`,
      input: {
        symbol,
        side: 'BUY' as const,
        quantity: 1,
        purpose: 'entry' as const,
        reduceOnly: false,
        leverage: 2,
        fallbackPrice: 100,
      },
    })),
    {
      batchPatienceMs: 40,
      availableMarginUsd: 80,
      marginReserveBuffer: 1.02,
    },
  );
  const bySym2 = new Map(res2.legs.map((l) => [l.symbol, l]));
  assert.equal(bySym2.get('ERRLEGUSDT')?.status, 'failed');
  assert.equal(bySym2.get('PARTLEGUSDT')?.status, 'ok');
  assert.equal(bySym2.get('PARTLEGUSDT')?.result?.outcome, 'maker_partial_only');
  assert.equal(bySym2.get('TAILLEGUSDT')?.status, 'ok', '前序腿抛错+部分成交退还未用保证金后，尾腿必须成功执行');
  // ERRLEG 退 $51 + PARTLEG 退 ($51 - $20.4 = $30.6) = $81.6
  assert.equal(res2.summary.refundedMarginUsd, 81.6);
});

test('★★★ Stage 2A 共享契约核验：sniper 默认超时对齐 + 清理 v4 残留死字段 + /v4-state 与 /sniper-state 新扩展类型兼容', () => {
  const sniperCfg = buildMomentumSniperDefaultConfig('balanced');
  assert.equal(sniperCfg.riskControl.pendingEntryTimeoutMinutes, 0, '狙击模式必须关闭通用 30m 限价超时');
  assert.equal(sniperCfg.sniperAiConfirm?.timeoutSeconds, 240, '狙击 AI 指挥官超时必须对齐 240s');

  const v4Cfg = buildPortfolioQuantDefaultConfig('adaptive');
  assert.equal(v4Cfg.sniperAiConfirm, undefined, '组合量化默认配置不得残留死字段 sniperAiConfirm');

  // 编译与运行时形态检查：新可选扩展字段向后兼容
  const v4Extras: Pick<
    PortfolioQuantStateView,
    'effectiveBudgetShares' | 'sleeveAttribution' | 'aiHistory' | 'executionBreakdown' | 'positionDeviations'
  > = {
    effectiveBudgetShares: { carry: 0.4, trend: 0.28, csmom: 0.16, flow_attn: 0.16 },
    sleeveAttribution: [
      {
        sleeveId: 'carry',
        realizedGrossPnlUsd: 12.5,
        realizedNetPnlUsd: 18.2,
        fundingPnlUsd: 6.1,
        feeUsd: 0.4,
        feeToGrossPct: 3.2,
        turnoverUsd: 4_200,
        tradeCount: 14,
      },
    ],
    aiHistory: [
      {
        evaluatedAtMs: 1_700_000_000_000,
        status: 'applied',
        eventTriggered: false,
        portfolioRiskMultiplier: 0.85,
        marketRegimeVerdict: 'defensive',
        summary: '高波降杠杆',
        vetoCount: 0,
        cutCount: 1,
        boostCount: 0,
        adjustments: [],
      },
    ],
    executionBreakdown: {
      urgentMarketOrders: 1,
      urgentMarketNotionalUsd: 100,
      driftCappedCount: 2,
      partialFillCount: 3,
    },
    positionDeviations: [
      {
        symbol: 'BTCUSDT',
        source: 'trend',
        targetNotionalUsd: 300,
        currentNotionalUsd: 260,
        deviationUsd: -40,
        absDeviationUsd: 40,
        deviationPct: 13.33,
        inDeadband: true,
        status: 'deadband',
      },
    ],
  };
  assert.equal(v4Extras.effectiveBudgetShares?.carry, 0.4);
  assert.equal(v4Extras.executionBreakdown?.driftCappedCount, 2);

  const sniperExtras: Pick<
    SniperStateView,
    'btcContext' | 'lessons' | 'excludedSymbols' | 'watchNotes' | 'contextMemory' | 'tokenStats' | 'pendingEntries'
  > = {
    btcContext: {
      price: 88_000,
      chg15mPct: 0.25,
      chg1hPct: 0.8,
      bias4h: 'B',
      bias1h: 'B',
      bias15m: 'B',
      tapeAlert: 'none',
    },
    lessons: ['规避纸薄操纵币'],
    excludedSymbols: ['RIVERUSDT'],
    watchNotes: [
      {
        symbol: 'SOLUSDT',
        side: 'long',
        note: '等待回踩突破位',
        price: 180,
        at: '2027-01-02T04:00:00.000Z',
        action: 'wait',
        triggerPrice: 181.2,
        triggerSide: 'above',
        invalidatePrice: 177.5,
        cooldownRemainingSec: 0,
      },
    ],
    contextMemory: {
      turnCount: 8,
      compactedTurnCount: 12,
      hasCompactedSummary: true,
      totalWakeups: 20,
      lastWakeTrigger: 'radar_hit',
      lastWakeAt: '2027-01-02T04:00:00.000Z',
      activeChars: 16_200,
      maxChars: 48_000,
      lastCompactedAtMs: 1_700_000_000_000,
      activeMessages: 16,
    },
    tokenStats: {
      last24h: { promptTokens: 500_000, cachedTokens: 450_000, hitRatePct: 90, costUsd: 0.12 },
      total: { promptTokens: 1_500_000, cachedTokens: 1_350_000, hitRatePct: 90, costUsd: 0.36 },
    },
    pendingEntries: [
      {
        symbol: 'ETHUSDT',
        side: 'long',
        limitPrice: 3_200,
        markPrice: 3_216,
        qty: 0.5,
        leverage: 6,
        initialSl: 3_120,
        tp1Price: 3_302,
        tp2Price: 3_454,
        initialRiskUsd: 40,
        thesis: '回踩 EMA9',
        placedAt: '2027-01-02T03:45:00.000Z',
        elapsedMinutes: 15,
        maxWaitMinutes: 120,
        distToFillPct: 0.5,
        distToTp1Pct: 2.67,
        distToSlPct: 2.99,
      },
    ],
  };
  assert.equal(sniperExtras.btcContext?.bias4h, 'B');
  assert.equal(sniperExtras.pendingEntries[0]?.distToFillPct, 0.5);
});
