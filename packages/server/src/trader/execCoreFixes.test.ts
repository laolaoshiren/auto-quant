import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  STRATEGY_PRESETS,
  defaultStrategyConfig,
  type MarketSnapshot,
  type StrategyConfig,
} from '@aq/shared';
import type { BinanceBroker, ExchangePosition, PlacedOrder } from '../binance/broker.js';
import type { BinanceAlgoOrderResponse, BinanceIncome, BinanceOrderResponse, BinanceUserTrade } from '../binance/types.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import { setLogSink } from '../logger.js';
import type { MarketDataService } from '../market/service.js';
import { computeDynamicRiskThrottle, summarizeEffectiveTradeStreak } from '../risk/drawdownThrottle.js';
import {
  aiModels,
  decisions as decisionStore,
  equity as equityStore,
  exchanges,
  orders as orderStore,
  positions as positionStore,
  resetKeepLocalQuantityWarnDedupForTest,
  settings,
  strategies as strategyStore,
  traders,
  trades as tradeStore,
} from '../store/repositories.js';
import {
  AutoTrader,
  buildCppiStreakSamples,
  selectPersistedAtr15m,
  touchAtr15mCache,
  type DecisionModel,
} from './autoTrader.js';
import { bookClosedPositionForTrader, entryFeeForOrder, findRoundTripForPosition, type CloseBookingContext } from './closeBooking.js';
import { applyBreakevenGuardForTrader } from './mechanicalGuards.js';
import { managedThesisStore } from '../managed/thesis.js';
import {
  bookVanishedPositionForTrader,
  detectCloseReasonForPosition,
  ensureStopsOnOpenPositionsForTrader,
  lastFillForSymbol,
  reconcilePositionsForTrader,
} from './positionReconcile.js';
import type { ModelsDevLookup } from '../llm/modelsDev.js';
import { resolveModelTokenPricing } from './manager.js';
import {
  reconcileTradeHistoryForTrader,
  RECENT_CLOSE_INCOME_LAG_MS,
  RECONCILE_WINDOW_MS,
  shouldDeferRecentCloseLedgerAlert,
  type ReconcileSymbolFillCacheEntry,
} from './tradeHistoryReconcile.js';

let workDir: string;
let traderId = 0;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-exec-core-'));
  initDb(path.join(workDir, 'test.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

function baseConfig(): StrategyConfig {
  const base = { ...defaultStrategyConfig(), ...(STRATEGY_PRESETS[0]?.patch as Partial<StrategyConfig>) };
  return {
    ...base,
    riskControl: {
      ...base.riskControl,
      maxPositions: 4,
      minConfidence: 50,
      minRiskRewardRatio: 1.5,
      maxMarginUsage: 100,
      minPositionSize: 5,
      btcEthMaxPositionValueRatio: 10,
      altcoinMaxPositionValueRatio: 5,
      breakevenTriggerPercent: 1.5,
      trailingStopPercent: 1.0,
      requireStopLoss: true,
    },
    throttle: { minHoldMinutes: 0, reentryCooldownMinutes: 0, maxEntriesPerCycle: 5, maxEntriesPerHour: 20 },
    circuitBreaker: {
      maxDailyLossPercent: 0,
      maxTotalDrawdownPercent: 0,
      safeModeAfterFailures: 3,
      safeModeProbeCycles: 3,
    },
  };
}

beforeEach(() => {
  const db = initDb(path.join(workDir, 'test.sqlite'));
  db.exec(`
    DELETE FROM managed_theses; DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;
    DELETE FROM decision_records; DELETE FROM equity_snapshots;
    DELETE FROM trade_events; DELETE FROM traders; DELETE FROM strategies;
    DELETE FROM ai_models; DELETE FROM exchange_accounts;
  `);

  const acc = exchanges.create({
    exchange: 'binance',
    label: 'exec-core',
    apiKey: 'k',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });
  const mod = aiModels.create({
    provider: 'deepseek',
    label: 'm',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  const strat = strategyStore.create({
    name: 'exec-strat',
    description: '',
    config: baseConfig(),
    presetId: null,
  });
  traderId = traders.create({
    name: 'exec-bot',
    exchangeAccountId: acc.id,
    aiModelId: mod.id,
    strategyId: strat.id,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
  }).id;
});

function makeSnapshot(symbol = 'BTCUSDT', price = 68_000, isMajor = true): MarketSnapshot {
  return {
    symbol,
    sources: ['static'],
    price,
    quoteVolume24h: 1_000_000_000,
    priceChangePercent24h: 1,
    high24h: price * 1.02,
    low24h: price * 0.98,
    primary: {
      timeframe: '5m',
      klines: [],
      closes: [price],
      volumes: [1],
      ema: { '20': [price] },
      rsi: { '7': [55] },
      atr: { '14': [price * 0.005] },
      macd: null,
    },
    isMajor,
    timeframes: [],
    derivatives: {
      openInterest: 1000,
      openInterestUsd: price * 1000,
      openInterestAvg: 900,
      openInterestChangePercent: { '1h': 2 },
      fundingRate: 0.0001,
      nextFundingTime: null,
      markPrice: price,
      indexPrice: price,
    },
    quant: null,
  };
}

const registryStub = {
  get: (sym: string) => ({
    symbol: sym,
    tickSize: sym === 'BTCUSDT' ? 0.1 : 0.01,
    stepSize: sym === 'BTCUSDT' ? 0.001 : 0.01,
    minQty: sym === 'BTCUSDT' ? 0.001 : 0.01,
    minNotional: 5,
    maxLeverage: 20,
    pricePrecision: sym === 'BTCUSDT' ? 1 : 2,
    quantityPrecision: sym === 'BTCUSDT' ? 3 : 2,
  }),
  minNotional: () => 5,
  notionalToQuantity: (sym: string, usd: number, px: number) => {
    const step = sym === 'BTCUSDT' ? 0.001 : 0.01;
    const raw = usd / px;
    return Number((Math.floor(raw / step + 1e-9) * step).toFixed(4));
  },
  roundQuantityUp: (sym: string, qty: number) => {
    const step = sym === 'BTCUSDT' ? 0.001 : 0.01;
    return Number((Math.ceil(qty / step - 1e-9) * step).toFixed(4));
  },
  roundLimitPrice: (sym: string, px: number, dir: 'up' | 'down' | 'nearest' = 'nearest') => {
    const tick = sym === 'BTCUSDT' ? 0.1 : 0.01;
    const q = px / tick;
    const rounded =
      dir === 'up' ? Math.ceil(q - 1e-9) : dir === 'down' ? Math.floor(q + 1e-9) : Math.round(q);
    return Number((rounded * tick).toFixed(4));
  },
  roundPriceValue: (sym: string, px: number, dir: 'up' | 'down' | 'nearest' = 'nearest') => {
    const tick = sym === 'BTCUSDT' ? 0.1 : 0.01;
    const q = px / tick;
    const rounded =
      dir === 'up' ? Math.ceil(q - 1e-9) : dir === 'down' ? Math.floor(q + 1e-9) : Math.round(q);
    return Number((rounded * tick).toFixed(4));
  },
  roundTriggerPrice: (
    sym: string,
    px: number,
    _type: string,
    _side: string,
    _mark: number,
  ) => {
    const tick = sym === 'BTCUSDT' ? 0.1 : 0.01;
    return Number((Math.round(px / tick) * tick).toFixed(4));
  },
  isValidTrigger: (triggerPrice: number, type: string, side: string, marketPrice: number) => {
    if (!(triggerPrice > 0) || !(marketPrice > 0)) return false;
    const isStop = type === 'STOP' || type === 'STOP_MARKET';
    const mustBeBelow = isStop ? side === 'SELL' : side === 'BUY';
    return mustBeBelow ? triggerPrice < marketPrice : triggerPrice > marketPrice;
  },
} as unknown as SymbolRegistry;

class ExecBrokerMock {
  markPrice = 68_000;
  positions: ExchangePosition[] = [];
  placed: Array<Parameters<BinanceBroker['placeOrder']>[0]> = [];
  cancelled: Array<{ symbol: string; id: string; kind: 'order' | 'algo' }> = [];
  algoOrders = new Map<string, BinanceAlgoOrderResponse>();
  openRegularOrders = new Map<string, BinanceOrderResponse>();
  ordersById = new Map<string, BinanceOrderResponse>();
  userTrades: BinanceUserTrade[] = [];
  nextId = 100;

  onPlaceOrder?: (
    req: Parameters<BinanceBroker['placeOrder']>[0],
    attemptIndex: number,
  ) => PlacedOrder | Promise<PlacedOrder>;
  onGetOpenAlgoOrders?: (symbol?: string) => Promise<BinanceAlgoOrderResponse[]>;
  onCancelOrder?: (symbol: string, id: string, kind: 'order' | 'algo') => Promise<boolean>;
  onGetPositions?: (symbol?: string) => Promise<ExchangePosition[]>;

  async getAccountState() {
    return {
      equity: 1000,
      walletBalance: 1000,
      availableBalance: 800,
      unrealizedPnl: 0,
      marginUsed: 200,
      openOrderMargin: 0,
    };
  }
  async getPositions(symbol?: string) {
    if (this.onGetPositions) return this.onGetPositions(symbol);
    return symbol ? this.positions.filter((p) => p.symbol === symbol) : [...this.positions];
  }
  async setLeverage(_s: string, l: number) {
    return { ok: true, leverage: l };
  }
  async setMarginType() {
    return true;
  }
  async ensureOneWayMode() {
    return { changed: false, warning: null };
  }
  async getMaxLeverage() {
    return null;
  }
  async getMarkPrice() {
    return this.markPrice;
  }
  async getOpenOrders(symbol?: string) {
    return [...this.openRegularOrders.values()].filter((o) => !symbol || o.symbol === symbol);
  }
  async getOpenAlgoOrders(symbol?: string) {
    if (this.onGetOpenAlgoOrders) return this.onGetOpenAlgoOrders(symbol);
    return [...this.algoOrders.values()].filter(
      (o) => o.algoStatus === 'NEW' && (!symbol || o.symbol === symbol),
    );
  }
  async getAlgoOrder(id: string | number) {
    return this.algoOrders.get(String(id)) ?? 'not-found';
  }
  async getOrder(_symbol: string, id: string | number) {
    return this.ordersById.get(String(id)) ?? this.openRegularOrders.get(String(id)) ?? null;
  }
  async getUserTrades() {
    return this.userTrades;
  }
  async getIncome(): Promise<BinanceIncome[]> {
    return [];
  }
  async cancelOrder(symbol: string, id: string, kind: 'order' | 'algo' = 'order') {
    this.cancelled.push({ symbol, id, kind });
    if (this.onCancelOrder) return this.onCancelOrder(symbol, id, kind);
    if (kind === 'algo') this.algoOrders.delete(String(id));
    else this.openRegularOrders.delete(String(id));
    return true;
  }
  async cancelAllOrders(symbol: string) {
    for (const [id, o] of this.algoOrders.entries()) {
      if (o.symbol === symbol) this.algoOrders.delete(id);
    }
    for (const [id, o] of this.openRegularOrders.entries()) {
      if (o.symbol === symbol) this.openRegularOrders.delete(id);
    }
  }
  async placeOrder(req: Parameters<BinanceBroker['placeOrder']>[0]): Promise<PlacedOrder> {
    const idx = this.placed.length;
    this.placed.push(req);
    if (this.onPlaceOrder) return this.onPlaceOrder(req, idx);
    return this.executeDefaultPlaceOrder(req);
  }
  async executeDefaultPlaceOrder(req: Parameters<BinanceBroker['placeOrder']>[0]): Promise<PlacedOrder> {
    const id = String(this.nextId++);
    if (req.type === 'STOP_MARKET' || req.type === 'TAKE_PROFIT_MARKET') {
      const trig = registryStub.roundPriceValue(req.symbol, req.triggerPrice ?? 0, 'nearest');
      const raw: BinanceAlgoOrderResponse = {
        algoId: id,
        clientAlgoId: req.clientOrderId ?? id,
        algoType: 'CONDITIONAL',
        orderType: req.type,
        symbol: req.symbol,
        side: req.side,
        positionSide: 'BOTH',
        timeInForce: 'GTC',
        quantity: String(req.quantity ?? 0),
        algoStatus: 'NEW',
        triggerPrice: String(trig),
        price: '0',
        closePosition: req.closePosition ?? true,
        reduceOnly: req.reduceOnly ?? false,
        workingType: 'MARK_PRICE',
        priceProtect: false,
        createTime: 0,
        updateTime: 0,
        triggerTime: 0,
      };
      this.algoOrders.set(id, raw);
      return {
        kind: 'algo',
        id,
        clientId: raw.clientAlgoId,
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        status: 'NEW',
        avgPrice: 0,
        executedQty: 0,
        triggerPrice: trig,
        terminal: false,
        raw,
      };
    }

    if (req.type === 'LIMIT') {
      const roundedPx = registryStub.roundLimitPrice(req.symbol, req.price ?? 0, req.side === 'BUY' ? 'down' : 'up');
      const qty = req.quantity ?? 0;
      const isIoc = req.timeInForce === 'IOC';
      const iocTouched =
        isIoc &&
        this.markPrice > 0 &&
        (req.side === 'BUY' ? roundedPx >= this.markPrice : roundedPx <= this.markPrice);
      const status = iocTouched ? 'FILLED' : isIoc ? 'EXPIRED' : 'NEW';
      const fillPx = iocTouched ? this.markPrice : 0;
      const raw: BinanceOrderResponse = {
        orderId: Number(id),
        clientOrderId: req.clientOrderId ?? id,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status,
        price: String(roundedPx),
        origQty: String(qty),
        executedQty: iocTouched ? String(qty) : '0',
        avgPrice: iocTouched ? String(fillPx) : '0',
        timeInForce: req.timeInForce ?? 'GTC',
        reduceOnly: req.reduceOnly ?? false,
        positionSide: 'BOTH',
        stopPrice: '0',
        closePosition: false,
        cumQty: iocTouched ? String(qty) : '0',
        cumQuote: iocTouched ? String(qty * fillPx) : '0',
        origType: 'LIMIT',
        workingType: 'CONTRACT_PRICE',
        priceProtect: false,
        updateTime: 0,
      };
      if (status === 'NEW') this.openRegularOrders.set(id, raw);
      this.ordersById.set(id, raw);
      if (iocTouched && !req.reduceOnly) {
        this.positions.push({
          symbol: req.symbol,
          side: req.side === 'BUY' ? 'long' : 'short',
          quantity: qty,
          entryPrice: fillPx,
          markPrice: fillPx,
          leverage: 3,
          liquidationPrice: null,
          unrealizedPnl: 0,
          unrealizedPnlPercent: 0,
          marginUsed: (qty * fillPx) / 3,
          notional: qty * fillPx,
          marginType: 'cross',
        });
      }
      return {
        kind: 'order',
        id,
        clientId: raw.clientOrderId,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status,
        avgPrice: fillPx,
        executedQty: iocTouched ? qty : 0,
        price: roundedPx,
        terminal: status !== 'NEW',
        raw,
      };
    }

    const qty = req.quantity ?? 0;
    if (req.reduceOnly) {
      this.positions = this.positions
        .map((p) => (p.symbol === req.symbol ? { ...p, quantity: Math.max(0, p.quantity - qty) } : p))
        .filter((p) => p.quantity > 1e-9);
    } else {
      this.positions.push({
        symbol: req.symbol,
        side: req.side === 'BUY' ? 'long' : 'short',
        quantity: qty,
        entryPrice: this.markPrice,
        markPrice: this.markPrice,
        leverage: 3,
        liquidationPrice: null,
        unrealizedPnl: 0,
        unrealizedPnlPercent: 0,
        marginUsed: (qty * this.markPrice) / 3,
        notional: qty * this.markPrice,
        marginType: 'cross',
      });
    }
    return {
      kind: 'order',
      id,
      clientId: req.clientOrderId ?? id,
      symbol: req.symbol,
      side: req.side,
      type: 'MARKET',
      status: 'FILLED',
      avgPrice: this.markPrice,
      executedQty: qty,
      terminal: true,
      raw: {} as BinanceOrderResponse,
    };
  }
  async waitForFill(placed: PlacedOrder) {
    return placed;
  }
}

function buildTrader(
  broker: ExecBrokerMock,
  model: DecisionModel,
  mode: 'strategy' | 'ai_managed' = 'strategy',
  snapshots: MarketSnapshot[] = [makeSnapshot('BTCUSDT', 68_000, true)],
): AutoTrader {
  const row = traders.get(traderId)!;
  const strat = strategyStore.get(row.strategyId!)!;
  const marketData = {
    buildSnapshots: async () => snapshots,
    getOiRanking: async () => [],
    fullMarketOverview: async () => [],
    topRankings: async () => undefined,
    getKlines: async () => [],
    markPricesOf: async () => new Map<string, number>(),
  } as unknown as MarketDataService;

  return new AutoTrader({
    trader: { ...row, mode },
    config: strat.config,
    registry: registryStub,
    market: {} as never,
    marketData,
    broker: broker as unknown as BinanceBroker,
    model,
  });
}

test('★★★ P0-1：LLM 推理在写锁外执行 —— 250ms 慢模型等待期间 applyExchangeFill / closeManually / runGuardTick 立即完成不被阻塞', async () => {
  const broker = new ExecBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 2266,
    stopLoss: 66_000,
    takeProfit: 72_000,
    stopOrderId: 'sl-1',
    tpOrderId: 'tp-1',
    openReasoning: 'existing',
  });
  broker.positions.push({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 68_000,
    markPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    unrealizedPnl: 0,
    unrealizedPnlPercent: 0,
    marginUsed: 2266,
    notional: 6800,
    marginType: 'cross',
  });

  let releaseModel!: () => void;
  let modelStarted!: () => void;
  const modelEntered = new Promise<void>((r) => {
    modelStarted = r;
  });
  const trader = buildTrader(broker, {
    async complete() {
      modelStarted();
      await new Promise<void>((r) => {
        releaseModel = r;
      });
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"hold","reasoning":"ok"}]</decision>',
        latencyMs: 250,
        usage: { promptTokens: 10, completionTokens: 10 },
      };
    },
  });

  const cyclePromise = trader.runOnce();
  await modelEntered;

  // 在 LLM 阻塞期间，applyExchangeFill 与 closeManually 必须立刻抢占运行（不等待 releaseModel）
  let fillFinished = false;
  let closeFinished = false;
  await Promise.race([
    (async () => {
      await trader.applyExchangeFill();
      fillFinished = true;
      await trader.closeManually('BTCUSDT');
      closeFinished = true;
    })(),
    new Promise((_resolve, reject) =>
      setTimeout(() => reject(new Error('写操作被 LLM 推理卡死阻塞！')), 100),
    ),
  ]);

  assert.equal(fillFinished, true, 'applyExchangeFill 必须在 LLM 等待期间执行完成');
  assert.equal(closeFinished, true, 'closeManually 必须在 LLM 等待期间执行完成');
  assert.equal(positionStore.open(traderId).length, 0, '手工平仓必须已完成记账');

  releaseModel();
  await cyclePromise;
});

test('★★★ P0-2 & P1-3：hasLiveStop 三态、executeAdjust 恢复 safe prevStop，且未实质改动侧跳过撤单', async () => {
  const broker = new ExecBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 2266,
    stopLoss: 66_000,
    takeProfit: 72_000,
    stopOrderId: 'sl-old',
    tpOrderId: 'tp-old',
    openReasoning: 'init',
  });
  broker.positions.push({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 68_000,
    markPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    unrealizedPnl: 0,
    unrealizedPnlPercent: 0,
    marginUsed: 2266,
    notional: 6800,
    marginType: 'cross',
  });
  broker.algoOrders.set('sl-old', {
    algoId: 'sl-old',
    clientAlgoId: 'sl',
    algoType: 'CONDITIONAL',
    orderType: 'STOP_MARKET',
    symbol: 'BTCUSDT',
    side: 'SELL',
    positionSide: 'BOTH',
    timeInForce: 'GTC',
    quantity: '0',
    algoStatus: 'NEW',
    triggerPrice: '66000',
    price: '0',
    closePosition: true,
    reduceOnly: false,
    workingType: 'MARK_PRICE',
    priceProtect: false,
    createTime: 0,
    updateTime: 0,
    triggerTime: 0,
  });
  broker.openRegularOrders.set('tp-old', {
    orderId: 999,
    clientOrderId: 'tp',
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'LIMIT',
    status: 'NEW',
    price: '72000',
    origQty: '0.1',
    executedQty: '0',
    avgPrice: '0',
    timeInForce: 'GTX',
    reduceOnly: true,
    positionSide: 'BOTH',
    stopPrice: '0',
    closePosition: false,
    cumQty: '0',
    cumQuote: '0',
    origType: 'LIMIT',
    workingType: 'CONTRACT_PRICE',
    priceProtect: false,
    updateTime: 0,
  });

  // 1) P1-3：两微调都在容差内（SL 差 0.05 <= tick*0.51，TP 差 0.04），完全跳过撤单与重挂
  const noopAdjust = `<decision>[{"symbol":"BTCUSDT","action":"adjust_protection","stop_loss":66000.05,"take_profit":72000.04,"reasoning":"tiny noise"}]</decision>`;
  const t1 = buildTrader(broker, {
    async complete() {
      return { text: noopAdjust, latencyMs: 10, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  await t1.runOnce();
  assert.equal(broker.cancelled.length, 0, '容差内未实质变化时不得撤单');
  assert.equal(broker.placed.length, 0, '容差内未实质变化时不得重挂');

  // 2) P1-3 只改 TP、不改 SL：只撤常规 Maker LIMIT TP，绝不撤 sl-old；且新 TP 失败后不强平
  const tpOnlyAdjust = `<decision>[{"symbol":"BTCUSDT","action":"adjust_protection","stop_loss":66000,"take_profit":73000,"reasoning":"raise tp"}]</decision>`;
  const t2 = buildTrader(broker, {
    async complete() {
      return { text: tpOnlyAdjust, latencyMs: 10, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  await t2.runOnce();
  assert.equal(broker.cancelled.some((c) => c.id === 'sl-old'), false, '未改 SL 时绝不撤掉活止损');
  assert.equal(broker.cancelled.some((c) => c.id === '999'), true, '改 TP 时必须撤掉旧 Maker LIMIT TP');
  assert.equal(broker.positions.length, 1);

  // 3) P0-2：改止损失败（-2021）时恢复 safe prevStop；之后回查 hasLiveStop 遇 502 返回 'unknown'，因为有 stopOrderId 绝不强平
  let failNewStopOnce = true;
  broker.onPlaceOrder = async (req) => {
    if (req.type === 'STOP_MARKET' && failNewStopOnce) {
      failNewStopOnce = false;
      throw new Error('Binance -2021: Order would immediately trigger');
    }
    broker.onPlaceOrder = undefined;
    return broker.executeDefaultPlaceOrder(req);
  };
  let callCount = 0;
  broker.onGetOpenAlgoOrders = async (sym) => {
    callCount += 1;
    // 第1次在 executeAdjust precheck、第2次在 cancelAllProtection、第3次在 hasLiveStop
    if (callCount >= 3) {
      throw new Error('HTTP 502 Bad Gateway');
    }
    return [...broker.algoOrders.values()].filter((o) => o.algoStatus === 'NEW' && (!sym || o.symbol === sym));
  };
  const slRaise = `<decision>[{"symbol":"BTCUSDT","action":"adjust_protection","stop_loss":66500,"reasoning":"tighten stop"}]</decision>`;
  const t3 = buildTrader(broker, {
    async complete() {
      return { text: slRaise, latencyMs: 10, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  const liveState = await (t3 as unknown as { hasLiveStop: (s: string, e: number | null) => Promise<string> }).hasLiveStop('BTCUSDT', 66000);
  assert.equal(liveState, 'yes', '有活止损时 hasLiveStop 应返回 yes');
  const emptyState = await (t3 as unknown as { hasLiveStop: (s: string, e: number | null) => Promise<string> }).hasLiveStop('ETHUSDT', 3000);
  assert.equal(emptyState, 'no', '无活止损且无错误时 hasLiveStop 应返回 no');

  // 强制 next hasLiveStop 抛错验证三态返回 'unknown'
  const origFn = broker.onGetOpenAlgoOrders;
  broker.onGetOpenAlgoOrders = async () => {
    throw new Error('HTTP 502 Bad Gateway');
  };
  assert.equal(
    await (t3 as unknown as { hasLiveStop: (s: string, e: number | null) => Promise<string> }).hasLiveStop('BTCUSDT', 66000),
    'unknown',
    '网络异常时 hasLiveStop 必须返回 unknown 而非 false',
  );
  broker.onGetOpenAlgoOrders = origFn;
  callCount = 0;

  await t3.runOnce();
  const stillPos = positionStore.open(traderId).find((p) => p.symbol === 'BTCUSDT');
  assert.ok(stillPos, '恢复安全侧 prevStop + hasLiveStop=unknown 时绝不可强平仓位');
  assert.equal(stillPos.stop_loss, 66_000, '必须恢复到原来的安全侧 prevStop=66000');
  assert.equal(
    broker.placed.some((p) => p.type === 'MARKET' && p.reduceOnly),
    false,
    '不得触发紧急市价强平',
  );
});

test('★★★ P0-3 & P1-7 & P1-1：PARTIALLY_FILLED 先撤余单重查再转正，pending 先于外部收养，tpOrderId 为空时 takeProfit 落库 null', async () => {
  const broker = new ExecBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 3000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 2000,
    stopLoss: 2900,
    takeProfit: 3200,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'pullback limit',
    status: 'pending',
    entryOrderId: 'ord-partial-1',
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: 'ord-partial-1',
    clientOrderId: 'cid-p1',
    symbol: 'ETHUSDT',
    side: 'BUY',
    type: 'LIMIT',
    purpose: 'entry',
    quantity: 2,
    price: 3000,
    stopPrice: null,
    status: 'NEW',
  });

  // 第一次 getOrder 看到 PARTIALLY_FILLED (1.2)，撤单时假设又成交到 1.4 并在重查返回 CANCELED + executedQty=1.4
  let orderQueryCount = 0;
  broker.getOrder = async () => {
    orderQueryCount += 1;
    return {
      orderId: 1,
      clientOrderId: 'cid-p1',
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'LIMIT',
      status: orderQueryCount === 1 ? 'PARTIALLY_FILLED' : 'CANCELED',
      price: '3000',
      origQty: '2',
      executedQty: orderQueryCount === 1 ? '1.2' : '1.4',
      avgPrice: '2998',
      timeInForce: 'GTC',
      reduceOnly: false,
      positionSide: 'BOTH',
      stopPrice: '0',
      closePosition: false,
      cumQty: '0',
      cumQuote: '0',
      origType: 'LIMIT',
      workingType: 'CONTRACT_PRICE',
      priceProtect: false,
      updateTime: 0,
    };
  };
  broker.positions.push({
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 1.4,
    entryPrice: 2998,
    markPrice: 3005,
    leverage: 3,
    liquidationPrice: null,
    unrealizedPnl: 0,
    unrealizedPnlPercent: 0,
    marginUsed: 1400,
    notional: 4207,
    marginType: 'cross',
  });
  // 让止盈挂单失败一次以验证 P1-1：tpOrderId === null 时 positions.take_profit 必须落库 null
  broker.onPlaceOrder = async (req) => {
    if (req.type === 'TAKE_PROFIT_MARKET') {
      throw new Error('TP temporarily rejected');
    }
    return broker.executeDefaultPlaceOrder(req);
  };

  // 通过 reconcilePositionsForTrader 直接走 P1-7（先匹配 pending 再禁止误收养）+ P0-3（先撤余单重查 1.4）
  const notes: string[] = [];
  await reconcilePositionsForTrader({
    traderId,
    exchangeAccountId: 1,
    isDryRun: false,
    exchangePositions: broker.positions,
    getFallbackStopLossPercent: () => 2.5,
    getOpenOrders: (s) => broker.getOpenOrders(s),
    getOpenAlgoOrders: (s) => broker.getOpenAlgoOrders(s),
    getOrder: (s, id) => broker.getOrder(s, id),
    cancelOrder: (s, id, k) => broker.cancelOrder(s, id, k),
    replacePositionProtection: async (params) => {
      const stopRes = params.stop
        ? await broker.placeOrder({
            symbol: params.symbol,
            side: 'SELL',
            type: 'STOP_MARKET',
            triggerPrice: params.stop,
            closePosition: true,
          })
        : null;
      const tpRes = params.target
        ? await broker
            .placeOrder({
              symbol: params.symbol,
              side: 'SELL',
              type: 'TAKE_PROFIT_MARKET',
              triggerPrice: params.target,
              closePosition: true,
            })
            .catch(() => null)
        : null;
      positionStore.setProtection(
        params.traderId,
        params.symbol,
        stopRes ? (stopRes.triggerPrice ?? params.stop) : null,
        tpRes ? (tpRes.triggerPrice ?? params.target) : null,
        stopRes?.id ?? null,
        tpRes?.id ?? null,
      );
      return { stopPlaced: Boolean(stopRes), targetPlaced: Boolean(tpRes), failures: [] };
    },
    bookVanishedPosition: async () => undefined,
    ensureStopsOnOpenPositions: async () => undefined,
    emit: (_lvl, msg) => notes.push(msg),
  });

  assert.equal(broker.cancelled.some((c) => c.id === 'ord-partial-1' && c.kind === 'order'), true, 'PARTIALLY_FILLED 必须先撤余单');
  const openEth = positionStore.getOpenBySymbol(traderId, 'ETHUSDT');
  assert.ok(openEth, 'pending 行必须被转正为 open');
  assert.equal(openEth.quantity, 1.4, '必须采用撤单后重查的权威最终成交量 1.4');
  assert.equal(openEth.entry_price, 2998);
  assert.equal(openEth.stop_loss, 2900, '必须沿用 pending 计划止损而非 2.5% 兜底');
  assert.equal(openEth.tp_order_id, null);
  assert.equal(openEth.take_profit, null, 'tpOrderId 为空时 take_profit 必须落库 null');
  assert.equal(notes.some((m) => m.includes('收养')), false, '命中 pending 行不得触发外部仓位收养警告');

  // P0-3 漂移同步：交易所增至 1.8、均价 3001 → reconcilePositionsForTrader 同步
  broker.positions[0]!.quantity = 1.8;
  broker.positions[0]!.entryPrice = 3001;
  await reconcilePositionsForTrader({
    traderId,
    exchangeAccountId: 1,
    isDryRun: false,
    exchangePositions: broker.positions,
    getFallbackStopLossPercent: () => 2.5,
    getOpenOrders: (s) => broker.getOpenOrders(s),
    getOpenAlgoOrders: (s) => broker.getOpenAlgoOrders(s),
    replacePositionProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
    bookVanishedPosition: async () => undefined,
    ensureStopsOnOpenPositions: async () => undefined,
    emit: (_lvl, msg) => notes.push(msg),
  });
  const synced = positionStore.getOpenBySymbol(traderId, 'ETHUSDT')!;
  assert.equal(synced.quantity, 1.8);
  assert.equal(synced.entry_price, 3001);
});

test('★★★ P1-1 roundStopPrice 标记价护栏 & P1-8 -2022 空仓干净平仓路由', async () => {
  const broker = new ExecBrokerMock();
  broker.markPrice = 68_000;
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 2266,
    stopLoss: 66_000,
    takeProfit: null,
    stopOrderId: 'sl-be',
    tpOrderId: null,
    openReasoning: 'be-test',
  });
  // markPrice 刚比 breakeven 高一点，如果 roundStopPrice 被外部实现向上取整碰线时触发护栏退回 1 tick
  await applyBreakevenGuardForTrader({
    traderId,
    mode: 'strategy',
    threshold: 1.0,
    getTrailPercent: () => 0,
    roundStopPrice: (sym, side, _px, mark) => {
      // 模拟向上取整恰好触碰 mark 的边界场景 → verify skip / safe guard
      return mark ? registryStub.roundPriceValue(sym, mark - 0.1, side === 'long' ? 'down' : 'up') : 68_200;
    },
    getEffectivePositions: async () => [
      {
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.1,
        entryPrice: 68_000,
        markPrice: 68_300,
        leverage: 3,
        liquidationPrice: null,
        unrealizedPnl: 30,
        unrealizedPnlPercent: 1.5,
        marginUsed: 2266,
        notional: 6830,
        marginType: 'cross',
      },
    ],
    toPositionView: (local) => ({
      id: local.id,
      traderId,
      symbol: local.symbol,
      side: 'long',
      quantity: local.quantity,
      entryPrice: local.entry_price,
      markPrice: 68_300,
      unrealizedPnl: 30,
      unrealizedPnlPercent: 1.5,
      leverage: 3,
      liquidationPrice: null,
      notional: 6830,
      marginUsed: local.margin_used,
      stopLoss: local.stop_loss,
      takeProfit: local.take_profit,
      stopOrderId: local.stop_order_id,
      tpOrderId: local.tp_order_id,
      openedAt: local.opened_at,
      holdMinutes: 5,
      openReasoning: '',
      peakPnlPercent: 1.5,
    }),
    cancelAllStopProtection: async () => 1,
    cancelAlgoOrder: async () => true,
    placeStopOrder: async (p) => {
      const res = await broker.placeOrder({
        symbol: p.symbol,
        side: p.side,
        type: 'STOP_MARKET',
        triggerPrice: p.triggerPrice,
        quantity: p.quantity,
        closePosition: true,
      });
      return { id: res.id, triggerPrice: res.triggerPrice ?? p.triggerPrice };
    },
    flattenPosition: async () => null,
    bookClosedPosition: async () => undefined,
    emit: () => undefined,
    emitOnChange: () => undefined,
    clearStateNotice: () => undefined,
  });
  const afterBe = positionStore.getOpenBySymbol(traderId, 'BTCUSDT')!;
  assert.ok(afterBe.stop_loss !== null && afterBe.stop_loss < 68_300, '止损必须落在标记价安全侧');

  // P1-8：executeClose 遇 -2022 且交易所确认已空仓 → 干净对账结算，绝不 restoreProtection 或抛错
  let restoredProtectionCalled = false;
  broker.positions = []; // 交易所已无持仓
  broker.userTrades = [
    {
      id: 777,
      orderId: 888,
      symbol: 'BTCUSDT',
      side: 'SELL',
      price: '68400',
      qty: '0.1',
      commission: '0.27',
      commissionAsset: 'USDT',
      realizedPnl: '40',
      time: Date.now(),
    } as unknown as BinanceUserTrade,
  ];
  broker.onPlaceOrder = async (req) => {
    if (req.reduceOnly) {
      throw new Error('Binance API -2022: ReduceOnly Order is rejected');
    }
    if (req.type === 'STOP_MARKET') restoredProtectionCalled = true;
    return ExecBrokerMock.prototype.placeOrder.call(broker, req);
  };
  const t = buildTrader(broker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"close_long","reasoning":"exit"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });
  await (
    t as unknown as {
      executeClose: (d: unknown, reason: string) => Promise<{ status: string; detail: string }>;
    }
  ).executeClose({ symbol: 'BTCUSDT', action: 'close_long', reasoning: 'exit' }, 'model_decision').then((res) => {
    assert.equal(res.status, 'ok', '-2022 空仓必须路由至干净对账并正常返回 ok');
  });
  assert.equal(restoredProtectionCalled, false, '-2022 确认空仓后绝不可调用 restoreProtection');
  assert.equal(positionStore.open(traderId).length, 0);
});

test('退出明细延迟时不得套用此前同量同价的已平回合，保留本笔实际盈亏与返佣', async () => {
  const symbol = 'SOLUSDT';
  positionStore.insert({
    traderId, symbol, side: 'long', quantity: 1, entryPrice: 100, leverage: 3,
    liquidationPrice: null, marginUsed: 100 / 3, stopLoss: 95, takeProfit: 115,
    stopOrderId: null, tpOrderId: null, openReasoning: 'test', entryOrderId: '103',
  });
  const local = positionStore.getOpenBySymbol(traderId, symbol)!;
  const now = Date.parse(local.opened_at);
  const fills = [
    { id: 1, orderId: 101, side: 'BUY', price: '100', realizedPnl: '0', time: now - 7200000 },
    { id: 2, orderId: 102, side: 'SELL', price: '115', realizedPnl: '15', time: now - 3600000 },
    { id: 3, orderId: 103, side: 'BUY', price: '100', realizedPnl: '0', time: now },
  ].map((f) => ({
    ...f, symbol, qty: '1', quoteQty: f.price, positionSide: 'BOTH', marginAsset: 'USDT',
    commission: '-0.02', commissionAsset: 'USDT', maker: true, buyer: f.side === 'BUY',
  } as BinanceUserTrade));
  const ctx: CloseBookingContext = {
    trader: traders.get(traderId)!, isDryRun: false, effectiveConfig: () => baseConfig(),
    getUserTrades: async () => fills, getIncome: async () => [], getMarkPrice: async () => 90,
    settlementFeeOf: (items) => items.reduce((sum, f) => sum + Number(f.commission), 0),
    emit: () => undefined,
  };
  assert.equal(await findRoundTripForPosition(ctx, local), null, '同向但首单号不同');
  assert.equal(await findRoundTripForPosition(ctx, { ...local, side: 'short', entry_order_id: null }), null,
    '没有首单号也必须检查方向');
  assert.equal(await entryFeeForOrder(ctx, symbol, '103'), -0.02);
  const closed = await bookClosedPositionForTrader(ctx, local, 'manual', 90, -0.04, undefined, { exitOrderId: '104' });
  assert.equal(closed.grossPnl, -10);
  assert.equal(closed.netPnl, -9.96);
  const [trade] = tradeStore.list(traderId, 10);
  assert.equal(trade?.exitFee, -0.04);
  assert.equal(tradeStore.feesOf(trade!.id).exitFee, -0.04);
});

test('★★★ P1-5：加仓 + 部分减仓 + 终平 + openEntryCostsForAccount 精确闭合开仓费，零 gap', async () => {
  const row = traders.get(traderId)!;
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 3, // 初始开 1 + 加仓 2 = 3
    entryPrice: 60_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 60_000,
    stopLoss: 58_000,
    takeProfit: 65_000,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'add+reduce',
    entryOrderId: '101',
  });
  const pos = positionStore.getOpenBySymbol(traderId, 'BTCUSDT')!;
  orderStore.insert({
    traderId,
    exchangeOrderId: '101',
    clientOrderId: 'c-e1',
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    purpose: 'entry',
    quantity: 1,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    filledQty: 1,
    avgPrice: 60_000,
    fee: 1.2,
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: '102',
    clientOrderId: 'c-e2',
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    purpose: 'entry',
    quantity: 2,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    filledQty: 2,
    avgPrice: 60_000,
    fee: 2.4,
  });
  // 总开仓费 = 1.2 + 2.4 = 3.6；模拟按 cutQty/currentQty = 1/3 减仓分摊 1.2
  const totalFee = positionStore.sumEntryFeesForPosition(traderId, 'BTCUSDT', pos.opened_at, pos.entry_order_id);
  const alloc1 = (totalFee - (pos.booked_partial_entry_fee ?? 0)) * (1 / 3);
  assert.ok(Math.abs(alloc1 - 1.2) < 1e-9);
  tradeStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 60_000,
    exitPrice: 61_000,
    leverage: 3,
    grossPnl: 1000,
    entryFee: alloc1,
    exitFee: 1.22,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt: pos.opened_at,
    closedAt: new Date(Date.now() + 1000).toISOString(),
  });
  positionStore.resize(traderId, 'BTCUSDT', {
    quantity: 2,
    entryPrice: 60_000,
    marginUsed: 40_000,
    addRealizedPartialPnl: 1000,
    addBookedPartialQty: 1,
    addBookedPartialEntryFee: alloc1,
  });

  // 仍在持仓中时，openPositions 的 openEntryCostsForAccount 减去已分摊 1.2 = 2.4，总账校验零 gap
  const openPosAcc = positionStore.openForAccount(row.exchangeAccountId!);
  const bookedPartial = openPosAcc.reduce((s, p) => s + Math.max(0, Number(p.booked_partial_entry_fee) || 0), 0);
  const remainingOpenCost = Math.max(0, orderStore.openEntryCostsForAccount(openPosAcc) - bookedPartial);
  assert.ok(
    Math.abs(remainingOpenCost - 2.4) < 1e-9,
    `未平持仓未记账开仓费应为 2.4（3.6 - 1.2），实际 ${remainingOpenCost}`,
  );
  // 用 reconcileTradeHistoryForTrader 验证真实账户总账校验（ledgerGap）零差额
  const openT0 = new Date(pos.opened_at).getTime();
  const ledgerBroker = new ExecBrokerMock();
  ledgerBroker.positions = [
    {
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 2,
      entryPrice: 60_000,
      markPrice: 61_000,
      leverage: 3,
      liquidationPrice: null,
      unrealizedPnl: 2000,
      unrealizedPnlPercent: 5,
      marginUsed: 40_000,
      notional: 122_000,
      marginType: 'cross',
    },
  ];
  const ledgerResult = await reconcileTradeHistoryForTrader({
    trader: row,
    isDryRun: false,
    registry: registryStub,
    reversedTripNotices: new Set(),
    isRunning: () => true,
    isCycleInFlight: () => false,
    getReconcilePasses: () => 0,
    incrementReconcilePasses: () => undefined,
    emit: () => undefined,
    emitOnChange: () => undefined,
    clearStateNotice: () => undefined,
    reportForeignFees: () => undefined,
    leverageFor: () => 3,
    getAccountState: () => ledgerBroker.getAccountState(),
    getPositions: (s) => ledgerBroker.getPositions(s),
    getUserTrades: async () => [],
    getIncome: async () => [
      { symbol: 'BTCUSDT', incomeType: 'REALIZED_PNL', income: '1000', asset: 'USDT', info: '', tranId: '1', time: openT0 + 1000, tradeId: 't-p1' },
      { symbol: 'BTCUSDT', incomeType: 'COMMISSION', income: '-1.2', asset: 'USDT', info: '', tranId: '2', time: openT0 + 10, tradeId: 'c-e1' },
      { symbol: 'BTCUSDT', incomeType: 'COMMISSION', income: '-2.4', asset: 'USDT', info: '', tranId: '3', time: openT0 + 20, tradeId: 'c-e2' },
      { symbol: 'BTCUSDT', incomeType: 'COMMISSION', income: '-1.22', asset: 'USDT', info: '', tranId: '4', time: openT0 + 1000, tradeId: 'c-x1' },
    ],
    settleStaleOrders: async () => 0,
    bookVanishedPosition: async () => undefined,
    recordEquity: () => undefined,
  });
  assert.ok(ledgerResult !== undefined, 'reconcileTradeHistoryForTrader 必须正常完成');
  const ledgerCheckRaw = settings.get(`ledger_check:${row.id}`);
  assert.ok(ledgerCheckRaw, 'reconcileTradeHistoryForTrader 必须写入 ledger_check 记录');
  const ledgerCheck = JSON.parse(ledgerCheckRaw) as { gap: number; openEntryFees: number };
  assert.ok(
    Math.abs(ledgerCheck.openEntryFees - 2.4) < 1e-6,
    `ledger_check.openEntryFees 应为 2.4，实际 ${ledgerCheck.openEntryFees}`,
  );
  assert.ok(
    Math.abs(ledgerCheck.gap) < 1e-6,
    `ledger_check.gap 应为 0，实际 ${ledgerCheck.gap}`,
  );

  // 最终平仓剩余 2 枚（交易所往返重建总开仓费 = 3.6）：closeBooking 必须结算剩余精确 2.4
  const afterPartial = positionStore.getOpenBySymbol(traderId, 'BTCUSDT')!;
  const openT = new Date(pos.opened_at).getTime();
  const broker = new ExecBrokerMock();
  broker.userTrades = [
    {
      id: 1,
      orderId: 101,
      symbol: 'BTCUSDT',
      side: 'BUY',
      price: '60000',
      qty: '1',
      commission: '1.2',
      commissionAsset: 'USDT',
      realizedPnl: '0',
      time: openT + 100,
    } as unknown as BinanceUserTrade,
    {
      id: 2,
      orderId: 102,
      symbol: 'BTCUSDT',
      side: 'BUY',
      price: '60000',
      qty: '2',
      commission: '2.4',
      commissionAsset: 'USDT',
      realizedPnl: '0',
      time: openT + 200,
    } as unknown as BinanceUserTrade,
    {
      id: 3,
      orderId: 103,
      symbol: 'BTCUSDT',
      side: 'SELL',
      price: '61000',
      qty: '1',
      commission: '1.22',
      commissionAsset: 'USDT',
      realizedPnl: '1000',
      time: openT + 1000,
    } as unknown as BinanceUserTrade,
    {
      id: 4,
      orderId: 104,
      symbol: 'BTCUSDT',
      side: 'SELL',
      price: '62000',
      qty: '2',
      commission: '2.48',
      commissionAsset: 'USDT',
      realizedPnl: '4000',
      time: openT + 2000,
    } as unknown as BinanceUserTrade,
  ];
  await bookClosedPositionForTrader(
    {
      trader: row,
      isDryRun: false,
      effectiveConfig: () => baseConfig(),
      getUserTrades: async () => broker.userTrades,
      getIncome: async () => [],
      getMarkPrice: async () => 62_000,
      settlementFeeOf: () => 0,
      emit: () => undefined,
    },
    afterPartial,
    'take_profit',
    62_000,
    2.48,
    new Date(openT + 2000).toISOString(),
  );

  const allTrades = tradeStore.list(traderId, 10);
  const sumEntryFees = allTrades.reduce((s, tr) => s + tr.entryFee, 0);
  assert.ok(
    Math.abs(sumEntryFees - 3.6) < 1e-9,
    `加仓+减仓+终平全部入场手续费之和必须精确等于 3.6（实际 ${sumEntryFees}，零账本 gap）`,
  );
});

test('★★★ P1-9 CPPI：归并 manual_partial + 终平并关联 realizedR，防御档真实趋势盈利可恢复 step-up', () => {
  const openedAt = '2026-12-01T01:00:00.000Z';
  const db = getDb();
  // 先造 5 笔历史亏损（进入 defense 档），再造一笔：部分止盈 +$1.00 + 终平 +$0.80（初始风险 $1.00 → 总 +1.8R >= +1.2R）
  for (let i = 0; i < 5; i += 1) {
    tradeStore.insert({
      traderId,
      symbol: `LOSS${i}USDT`,
      side: 'long',
      quantity: 1,
      entryPrice: 100,
      exitPrice: 98,
      leverage: 2,
      grossPnl: -2,
      entryFee: 0,
      exitFee: 0,
      fundingFee: 0,
      closeReason: 'stop_loss',
      openedAt: `2026-11-30T0${i}:00:00.000Z`,
      closedAt: `2026-11-30T0${i}:30:00.000Z`,
      entryOrderId: `loss-e-${i}`,
    });
  }
  const part = tradeStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 0.5,
    entryPrice: 100,
    exitPrice: 102,
    leverage: 3,
    grossPnl: 1.0,
    entryFee: 0,
    exitFee: 0,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt,
    closedAt: '2026-12-01T02:00:00.000Z',
    entryOrderId: null,
  });
  const fin = tradeStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 0.5,
    entryPrice: 100,
    exitPrice: 101.6,
    leverage: 3,
    grossPnl: 0.8,
    entryFee: 0,
    exitFee: 0,
    fundingFee: 0,
    closeReason: 'take_profit',
    openedAt,
    closedAt: '2026-12-01T03:00:00.000Z',
    entryOrderId: 'sol-entry-1',
  });
  assert.ok(part.id > 0 && fin.id > 0);
  db.run(
    `INSERT INTO managed_theses
       (trader_id, symbol, side, entry_price, initial_stop_loss, entry_basis, status, closed_trade_id, realized_net_pnl, realized_r, created_at, updated_at)
     VALUES (?, 'SOLUSDT', 'long', 100, 99, 'trend', 'closed', ?, 1.8, 1.8, ?, '2026-12-01T03:00:00.000Z')`,
    traderId,
    fin.id,
    openedAt,
  );

  const samples = buildCppiStreakSamples(traderId, tradeStore.list(traderId, 40));
  assert.equal(samples.length, 6, 'manual_partial 与终平必须归并成同一条 Round-Trip');
  assert.ok(Math.abs(samples[0]!.netPnl - 1.8) < 1e-9);
  assert.ok(typeof samples[0]!.realizedR === 'number' && samples[0]!.realizedR >= 1.79);

  const streak = summarizeEffectiveTradeStreak(samples, 1000, 3.5);
  assert.equal(streak.consecutiveLosses, 0);
  assert.equal(streak.trendRecoveryConfirmed, true, '归并后总盈亏 ≥ +1.2R 必须确认趋势恢复');

  const throttle = computeDynamicRiskThrottle({
    dailyLossPercent: 0,
    totalDrawdownPercent: 18, // historical drawdown >= defenseDdRatio (60% of 25% = 15%) -> defense -> step up to caution
    consecutiveLosses: streak.consecutiveLosses,
    trendRecoveryConfirmed: streak.trendRecoveryConfirmed,
    maxDailyLossPercent: 10,
    maxTotalDrawdownPercent: 25,
  });
  assert.equal(throttle.regime, 'caution', 'CPPI 防御档经趋势盈利确认后必须阶梯恢复至 caution');
  assert.ok(
    throttle.reasons.some((r) => /恢复|步进|caution/i.test(r)) || throttle.scale === 0.8,
    '恢复步进档位缩放系数必须从 0.65 恢复为 0.8',
  );
});

test('★★★ Switch B：ai_managed GTX 限价回退/拒追 + 被动 Maker LIMIT TP + 市价滑点漂移门禁 + 常规 TP 识别与对账', async () => {
  const broker = new ExecBrokerMock();
  broker.markPrice = 68_000;

  // 1) 止血 A：ai_managed 2.0 全面禁止被动限价接飞刀（风控前置硬拦，绝不发单也不会静默变市价）
  broker.onPlaceOrder = async () => {
    throw new Error('不应发出限价或市价订单');
  };
  const limitRejectTrader = buildTrader(
    broker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"limit","limit_price":67900,"leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":71000,"confidence":85,"reasoning":"pullback"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    'ai_managed',
  );
  await limitRejectTrader.runOnce();
  assert.equal(broker.placed.length, 0, '止血 A：ai_managed 被动限价新开仓必须在风控层硬拦截，不发单');
  assert.ok(
    (decisionStore.list(traderId, 5)[0]?.executionLog ?? []).some(
      (e) => e.status === 'rejected' && e.detail.includes('禁限价接刀'),
    ),
    '禁限价接刀拦截必须写入执行审计日志',
  );

  // 2) 市价入场滑点漂移门禁：主流 >0.8% 直接拦截并记录 REJECTED
  broker.placed = [];
  broker.onPlaceOrder = undefined;
  broker.markPrice = 68_650; // relative to snapshot 68_000 -> +0.956% > 0.8%
  const driftTrader = buildTrader(
    broker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":72000,"confidence":85,"reasoning":"chase"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    'ai_managed',
    [makeSnapshot('BTCUSDT', 68_000, true)],
  );
  await driftTrader.runOnce();
  assert.equal(broker.placed.length, 0, '漂移超 0.8% 时绝不发出 MARKET 下单');
  assert.ok(
    (decisionStore.list(traderId, 5)[0]?.executionLog ?? []).some(
      (e) => e.status === 'rejected' && e.detail.includes('漂移'),
    ),
    '漂移拦截必须写入执行审计日志',
  );

  // 3) ai_managed 开仓成功时 TP 升级为 Maker LIMIT (reduceOnly: true, timeInForce: GTX, quantity)，且 -5022 自动回退 GTC LIMIT reduceOnly
  broker.placed = [];
  broker.markPrice = 68_100; // within +0.15% drift gate
  let gtxTpRejectedOnce = false;
  broker.onPlaceOrder = async (req) => {
    if (req.type === 'LIMIT' && req.reduceOnly && req.timeInForce === 'GTX' && !gtxTpRejectedOnce) {
      gtxTpRejectedOnce = true;
      throw new Error('Binance API -5022: Post Only order rejected');
    }
    return broker.executeDefaultPlaceOrder(req);
  };
  const makerTpTrader = buildTrader(
    broker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":72000,"confidence":85,"reasoning":"valid entry"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    'ai_managed',
    [makeSnapshot('BTCUSDT', 68_000, true)],
  );
  await makerTpTrader.runOnce();
  const tpOrders = broker.placed.filter((p) => p.type === 'LIMIT' && p.reduceOnly === true);
  assert.equal(tpOrders.length, 2, '首次 GTX Maker TP 被 -5022 拒后必须回退 GTC LIMIT reduceOnly');
  assert.equal(tpOrders[0]!.timeInForce, 'GTX');
  assert.equal(tpOrders[1]!.timeInForce, 'GTC');
  assert.ok((tpOrders[1]!.quantity ?? 0) > 0);

  // 4) ensureStopsOnOpenPositionsForTrader 与 detectCloseReasonForPosition 必须正确识别常规 LIMIT reduceOnly 止盈单
  const openPos = positionStore.getOpenBySymbol(traderId, 'BTCUSDT')!;
  let replaceCalled = false;
  await ensureStopsOnOpenPositionsForTrader({
    traderId,
    traderName: 'exec-bot',
    isDryRun: false,
    exchangePositions: broker.positions,
    getFallbackStopLossPercent: () => 2.5,
    getMinRiskRewardRatio: () => 1.5,
    getBreakevenTriggerPercent: () => 1.5,
    getRequireTakeProfit: () => true,
    getOpenOrders: (s) => broker.getOpenOrders(s),
    getOpenAlgoOrders: (s) => broker.getOpenAlgoOrders(s),
    replacePositionProtection: async () => {
      replaceCalled = true;
      return { stopPlaced: true, targetPlaced: true, failures: [] };
    },
    emit: () => undefined,
    logWarn: () => undefined,
  });
  assert.equal(replaceCalled, false, '已有 Algo SL + Maker LIMIT reduceOnly TP 且数量一致时绝不重复替换');

  const tpOrderId = openPos.tp_order_id!;
  broker.ordersById.set(tpOrderId, {
    ...(broker.openRegularOrders.get(tpOrderId) ?? ({} as BinanceOrderResponse)),
    status: 'FILLED',
  });
  const reason = await detectCloseReasonForPosition({
    symbol: 'BTCUSDT',
    stopOrderId: openPos.stop_order_id,
    tpOrderId,
    exitPrice: 72_000,
    entryPrice: openPos.entry_price,
    stopLoss: openPos.stop_loss,
    takeProfit: openPos.take_profit,
    getAlgoOrder: () => Promise.resolve('not-found'),
    getOrder: (s, id) => broker.getOrder(s, id),
    getUserTrades: async () => [],
  });
  assert.equal(reason, 'take_profit', '常规 Maker LIMIT reduceOnly 止盈成交后 detectCloseReason 必须识别为 take_profit');
});

test('★★★ 2026-12-02 实盘 OPUSDT 回归：userTrades 延迟时 lastFillForSymbol 绝不把开仓腿当平仓价，bookVanishedPosition 从已触发保护单回读权威成交价', async () => {
  const openedAt = '2026-12-01T19:12:29.917Z';
  const openedMs = Date.parse(openedAt);
  const entryFill: BinanceUserTrade = {
    symbol: 'OPUSDT',
    id: '1',
    orderId: '21106684093',
    side: 'BUY',
    positionSide: 'BOTH',
    price: '0.0738',
    qty: '948.5',
    quoteQty: '69.9993',
    realizedPnl: '0',
    marginAsset: 'USDT',
    commission: '0.01399986',
    commissionAsset: 'USDT',
    time: openedMs,
    maker: true,
    buyer: true,
  };
  const oldSellFromPrevRound: BinanceUserTrade = {
    ...entryFill,
    id: '0',
    orderId: '21100000001',
    side: 'SELL',
    buyer: false,
    price: '0.0810',
    time: openedMs - 600_000,
  };

  // 1) /userTrades 尚未落盘平仓腿（只有上一回合旧卖单 + 本回合开仓买单）：必须返回 0 而不是 0.0738 / 0.0810
  const lagged = await lastFillForSymbol({
    symbol: 'OPUSDT',
    position: { side: 'long', entryOrderId: '21106684093', openedAt },
    getUserTrades: async () => [oldSellFromPrevRound, entryFill],
    settlementFeeOf: (fills) => fills.reduce((s, f) => s + Number(f.commission), 0),
  });
  assert.equal(lagged.price, 0, 'userTrades 延迟未含平仓腿时 price 必须为 0，绝不返回开仓价 0.0738');
  assert.equal(lagged.fee, 0, '绝不把开仓手续费 0.014 误报为平仓手续费');
  assert.equal(lagged.orderId, null);

  // 2) 同单多笔分片平仓成交到位后，按成交量加权均价并累加佣金
  const exitFillA: BinanceUserTrade = {
    ...entryFill,
    id: '2',
    orderId: '21107389372',
    side: 'SELL',
    buyer: false,
    price: '0.0723',
    qty: '448.5',
    commission: '0.0162',
    time: openedMs + 12_281_000,
  };
  const exitFillB: BinanceUserTrade = {
    ...entryFill,
    id: '3',
    orderId: '21107389372',
    side: 'SELL',
    buyer: false,
    price: '0.0722',
    qty: '500',
    commission: '0.0181',
    time: openedMs + 12_281_005,
  };
  const settled = await lastFillForSymbol({
    symbol: 'OPUSDT',
    position: { side: 'long', entryOrderId: '21106684093', openedAt },
    getUserTrades: async () => [oldSellFromPrevRound, entryFill, exitFillA, exitFillB],
    settlementFeeOf: (fills) => fills.reduce((s, f) => s + Number(f.commission), 0),
  });
  const expectedAvg = (0.0723 * 448.5 + 0.0722 * 500) / 948.5;
  assert.ok(Math.abs(settled.price - expectedAvg) < 1e-9, `应按量加权汇总均价，实得 ${settled.price}`);
  assert.ok(Math.abs(settled.fee - 0.0343) < 1e-9, `应累加同单分片佣金，实得 ${settled.fee}`);
  assert.equal(settled.orderId, '21107389372');

  // 3) bookVanishedPositionForTrader：当 userTrades 延迟返回 0 时，从已触发 Algo STOP_MARKET 读取 actualPrice 0.07225
  const localPos = {
    id: 1290,
    trader_id: traderId,
    symbol: 'OPUSDT',
    side: 'long',
    quantity: 948.5,
    entry_price: 0.0738,
    leverage: 10,
    liquidation_price: null,
    margin_used: 7,
    peak_pnl_percent: 0.8,
    stop_loss: 0.0722,
    take_profit: 0.0768,
    stop_order_id: '4000002231873784',
    tp_order_id: '21106717742',
    open_reasoning: '',
    opened_at: openedAt,
    status: 'open',
    realized_partial_pnl: 0,
    booked_partial_qty: 0,
    entry_order_id: '21106684093',
    wait_minutes: null,
    intel_keys: '[]',
    booked_partial_entry_fee: 0,
  } as ReturnType<typeof positionStore.open>[number];

  let bookedStop: { reason: string; exitPrice: number; fee: number; exitOrderId?: string | null } | null = null;
  await bookVanishedPositionForTrader({
    local: localPos,
    lastFillFor: async (symbol, pos) =>
      lastFillForSymbol({
        symbol,
        ...(pos ? { position: pos } : {}),
        getUserTrades: async () => [entryFill],
        settlementFeeOf: (fills) => fills.reduce((s, f) => s + Number(f.commission), 0),
      }),
    getMarkPrice: async () => 0.0719,
    getAlgoOrder: async (algoId) => {
      if (algoId === '4000002231873784') {
        return {
          algoId: '4000002231873784',
          clientAlgoId: 'stop_loss-op',
          algoType: 'CONDITIONAL',
          orderType: 'STOP_MARKET',
          symbol: 'OPUSDT',
          side: 'SELL',
          positionSide: 'BOTH',
          timeInForce: 'GTC',
          quantity: '948.5',
          algoStatus: 'FINISHED',
          triggerPrice: '0.0722',
          price: '0',
          closePosition: true,
          reduceOnly: true,
          workingType: 'MARK_PRICE',
          priceProtect: false,
          actualOrderId: '21107389372',
          actualPrice: '0.07225000',
          actualQty: '948.5',
          createTime: openedMs,
          updateTime: openedMs + 12_281_000,
          triggerTime: openedMs + 12_281_000,
        };
      }
      return 'not-found';
    },
    detectCloseReason: async () => 'external',
    bookClosedPosition: async (_row, reason, exitPrice, fee, _closedAt, exitOrderId) => {
      bookedStop = { reason, exitPrice, fee, exitOrderId };
    },
  });
  assert.ok(bookedStop !== null);
  assert.equal((bookedStop as { reason: string }).reason, 'stop_loss');
  assert.equal((bookedStop as { exitPrice: number }).exitPrice, 0.07225, '必须采用交易所止损单真实成交价 actualPrice');
  assert.equal((bookedStop as { fee: number }).fee, 0);
  assert.equal((bookedStop as { exitOrderId?: string | null }).exitOrderId, '21107389372');

  // 4) Switch B 常规 Maker LIMIT 止盈单成交且 userTrades 延迟时，从 getOrder 回读 avgPrice
  let bookedTp: { reason: string; exitPrice: number; exitOrderId?: string | null } | null = null;
  await bookVanishedPositionForTrader({
    local: localPos,
    lastFillFor: async () => ({ price: 0, fee: 0, orderId: null }),
    getMarkPrice: async () => 0.0765,
    getAlgoOrder: async () => 'not-found',
    getOrder: async (_sym, id) =>
      id === '21106717742'
        ? { orderId: '21106717742', status: 'FILLED', avgPrice: '0.0768000', price: '0.0768000' }
        : null,
    detectCloseReason: async () => 'external',
    bookClosedPosition: async (_row, reason, exitPrice, _fee, _closedAt, exitOrderId) => {
      bookedTp = { reason, exitPrice, exitOrderId };
    },
  });
  assert.ok(bookedTp !== null);
  assert.equal((bookedTp as { reason: string }).reason, 'take_profit');
  assert.equal((bookedTp as { exitPrice: number }).exitPrice, 0.0768);
  assert.equal((bookedTp as { exitOrderId?: string | null }).exitOrderId, '21106717742');
});

test('★★★ 2026-12-02 回归：对账修正已平仓成交后必须同步刷新 managed_theses 归因净盈亏与 realized_r', () => {
  const openedAt = '2026-12-01T19:12:29.917Z';
  const trade = tradeStore.insert({
    traderId,
    symbol: 'OPUSDT',
    side: 'long',
    quantity: 948.5,
    entryPrice: 0.0738,
    exitPrice: 0.0738,
    leverage: 10,
    grossPnl: 0,
    entryFee: 0.014,
    exitFee: 0,
    fundingFee: 0,
    closeReason: 'stop_loss',
    openedAt,
    closedAt: '2026-12-01T22:37:16.533Z',
    source: 'bot',
    entryOrderId: '21106684093',
    exitOrderId: null,
    idempotent: false,
  });

  managedThesisStore.upsertActive({
    traderId,
    symbol: 'OPUSDT',
    side: 'long',
    entryPrice: 0.0738,
    initialStopLoss: 0.0722,
    entryBasis: '回踩多单测试',
    entryRadarScore: 78,
    entryTier: 'strong',
  });
  managedThesisStore.markClosedWithOutcome(traderId, 'OPUSDT', {
    tradeId: trade.id,
    netPnl: -0.014,
    exitPrice: 0.0738,
    closeReason: 'stop_loss',
  });

  const synced = managedThesisStore.syncClosedOutcomeForTrade(traderId, trade.id, {
    netPnl: -1.5184,
    exitPrice: 0.07225,
  });
  assert.equal(synced, true, '当对账修正净盈亏与出场价后应返回 true 并写回论点');

  const row = getDb().get<{ realized_net_pnl: number; realized_r: number }>(
    'SELECT realized_net_pnl, realized_r FROM managed_theses WHERE trader_id = ? AND closed_trade_id = ?',
    traderId,
    trade.id,
  );
  assert.ok(row !== undefined);
  assert.equal(row.realized_net_pnl, -1.52);
  assert.equal(row.realized_r, -0.97);

  // 幂等校验：数值未变时返回 false 不重复写库
  const noop = managedThesisStore.syncClosedOutcomeForTrade(traderId, trade.id, {
    netPnl: -1.5184,
    exitPrice: 0.07225,
  });
  assert.equal(noop, false);
});

test('★★★ 2026-12-03 回归：Switch B 市价入场反向逼近止损门禁拦截缓冲塌缩单，同时放行温和有利回踩', async () => {
  // 1) 复现 PIEVERSEUSDT 场景：决策参考价 2.675、SL 2.79（止损距 4.30%），执行前标的反抽拉爆至 2.748（向 SL 漂移 2.73%、压缩缓冲 63.5% > 50%）→ 必须硬拒且 0 下单
  const blockedBroker = new ExecBrokerMock();
  blockedBroker.markPrice = 2.748;
  const blockedTrader = buildTrader(
    blockedBroker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"PIEVERSEUSDT","action":"open_short","entry_type":"market","leverage":8,"position_size_usd":31,"stop_loss":2.79,"take_profit":2.44,"confidence":75,"reasoning":"fade bounce"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    'ai_managed',
    [makeSnapshot('PIEVERSEUSDT', 2.675, false)],
  );
  await blockedTrader.runOnce();
  assert.equal(blockedBroker.placed.length, 0, '向止损方向压缩超过 50% 缓冲时绝不发市价单');
  assert.ok(
    (decisionStore.list(traderId, 5)[0]?.executionLog ?? []).some(
      (e) => e.status === 'rejected' && e.detail.includes('逼近止损'),
    ),
    '反向逼近止损门禁拦截必须写入执行审计日志 REJECTED',
  );

  // 2) 温和有利回踩：参考价 2.675、SL 2.79，实时 mark=2.70（向 SL 漂移 +0.93% < 2.25% 且仅压缩 21.7% < 50%）→ 正常放行
  const cleanBroker = new ExecBrokerMock();
  cleanBroker.markPrice = 2.7;
  const okTrader = buildTrader(
    cleanBroker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"PIEVERSEUSDT","action":"open_short","entry_type":"market","leverage":8,"position_size_usd":31,"stop_loss":2.79,"take_profit":2.44,"confidence":75,"reasoning":"mild pullback short"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    'ai_managed',
    [makeSnapshot('PIEVERSEUSDT', 2.675, false)],
  );
  await okTrader.runOnce();
  const iocShort = cleanBroker.placed.find(
    (p) => p.symbol === 'PIEVERSEUSDT' && p.type === 'LIMIT' && p.timeInForce === 'IOC' && p.side === 'SELL',
  );
  assert.ok(iocShort, '温和有利回踩（未触发塌缩与漂移上限）在 ai_managed 实盘必须以带滑点上限的 LIMIT IOC 开空');
  assert.ok(
    (iocShort!.price ?? 0) >= 2.7 * (1 - 0.0031) && (iocShort!.price ?? 0) <= 2.7,
    `山寨空单 IOC 滑点保护价应落在 [2.6916, 2.70]，实得 ${iocShort!.price}`,
  );
});

test('★ 2026-12-03 回归：历史边界存疑同一笔不再每轮重复 WARN 刷屏，新撞边界仍立即告警', async () => {
  resetKeepLocalQuantityWarnDedupForTest();
  const row = traders.get(traderId)!;
  const nowMs = Date.now();
  const tOpen = nowMs + 10_000;
  const tClose = nowMs + 20_000;

  orderStore.insert({
    traderId,
    exchangeOrderId: '9001',
    clientOrderId: 'c-9001',
    symbol: 'SSVUSDT',
    side: 'BUY',
    type: 'MARKET',
    purpose: 'entry',
    quantity: 16.6,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    filledQty: 16.6,
    avgPrice: 2.71,
    fee: 0.01,
  });

  tradeStore.insert({
    traderId,
    symbol: 'SSVUSDT',
    side: 'long',
    quantity: 16.6,
    entryPrice: 2.71,
    exitPrice: 2.72,
    leverage: 10,
    grossPnl: 0.166,
    entryFee: 0.01,
    exitFee: 0.01,
    fundingFee: 0,
    closeReason: 'stop_loss',
    openedAt: new Date(tOpen).toISOString(),
    closedAt: new Date(tClose).toISOString(),
    source: 'bot',
    entryOrderId: '9001',
    exitOrderId: '9002',
  });

  const userTrades: BinanceUserTrade[] = [
    {
      id: 90001,
      orderId: 9001,
      symbol: 'SSVUSDT',
      side: 'BUY',
      price: '2.71',
      qty: '2.96',
      commission: '0.005',
      commissionAsset: 'USDT',
      realizedPnl: '0',
      time: tOpen,
    } as unknown as BinanceUserTrade,
    {
      id: 90002,
      orderId: 9002,
      symbol: 'SSVUSDT',
      side: 'SELL',
      price: '2.72',
      qty: '2.96',
      commission: '0.005',
      commissionAsset: 'USDT',
      realizedPnl: '0.0296',
      time: tClose,
    } as unknown as BinanceUserTrade,
  ];

  const broker = new ExecBrokerMock();
  const warns: string[] = [];
  const reversedTripNotices = new Set<string>();
  const boundaryKeptNotices = new Set<string>();
  const runPass = () =>
    reconcileTradeHistoryForTrader({
      trader: row,
      isDryRun: false,
      registry: registryStub,
      reversedTripNotices,
      boundaryKeptNotices,
      isRunning: () => true,
      isCycleInFlight: () => false,
      getReconcilePasses: () => 0,
      incrementReconcilePasses: () => undefined,
      emit: () => undefined,
      emitOnChange: () => undefined,
      clearStateNotice: () => undefined,
      reportForeignFees: () => undefined,
      leverageFor: () => 10,
      getAccountState: () => broker.getAccountState(),
      getPositions: (s) => broker.getPositions(s),
      getUserTrades: async (sym) => userTrades.filter((t) => t.symbol === sym),
      getIncome: async () => [],
      settleStaleOrders: async () => 0,
      bookVanishedPosition: async () => undefined,
      recordEquity: () => undefined,
    });

  setLogSink((level, _scope, msg) => {
    if (level === 'warn') warns.push(msg);
  });
  try {
    const r1 = await runPass();
    assert.equal(r1.correctedKept, 1);
    assert.equal(r1.corrected, 0);
    assert.ok(warns.some((w) => w.includes('对账算出的成交量')), '首次命中边界存疑必须 WARN');
    assert.ok(warns.some((w) => w.includes('本轮对账尝试修正')), '首次全保留必须 WARN');

    warns.length = 0;
    const r2 = await runPass();
    assert.equal(r2.correctedKept, 1);
    assert.equal(r2.corrected, 0);
    assert.equal(warns.length, 0, '同一历史边界存疑单后续轮次不得重复 WARN 刷屏');

    // 新增另一笔不同的边界存疑回合时，仍必须立刻 WARN
    orderStore.insert({
      traderId,
      exchangeOrderId: '9101',
      clientOrderId: 'c-9101',
      symbol: 'STRKUSDT',
      side: 'BUY',
      type: 'MARKET',
      purpose: 'entry',
      quantity: 500,
      price: null,
      stopPrice: null,
      status: 'FILLED',
      filledQty: 500,
      avgPrice: 0.1,
      fee: 0.01,
    });
    tradeStore.insert({
      traderId,
      symbol: 'STRKUSDT',
      side: 'long',
      quantity: 500,
      entryPrice: 0.1,
      exitPrice: 0.11,
      leverage: 10,
      grossPnl: 5,
      entryFee: 0.01,
      exitFee: 0.01,
      fundingFee: 0,
      closeReason: 'stop_loss',
      openedAt: new Date(tOpen + 60_000).toISOString(),
      closedAt: new Date(tClose + 60_000).toISOString(),
      source: 'bot',
      entryOrderId: '9101',
      exitOrderId: '9102',
    });
    userTrades.push(
      {
        id: 91001,
        orderId: 9101,
        symbol: 'STRKUSDT',
        side: 'BUY',
        price: '0.1',
        qty: '100',
        commission: '0.005',
        commissionAsset: 'USDT',
        realizedPnl: '0',
        time: tOpen + 60_000,
      } as unknown as BinanceUserTrade,
      {
        id: 91002,
        orderId: 9102,
        symbol: 'STRKUSDT',
        side: 'SELL',
        price: '0.11',
        qty: '100',
        commission: '0.005',
        commissionAsset: 'USDT',
        realizedPnl: '1',
        time: tClose + 60_000,
      } as unknown as BinanceUserTrade,
    );

    warns.length = 0;
    const r3 = await runPass();
    assert.equal(r3.correctedKept, 2);
    assert.ok(
      warns.some((w) => w.includes('（100）') && w.includes('（500）')),
      '新撞边界存疑回合仍须 WARN',
    );
    assert.ok(warns.some((w) => w.includes('本轮对账尝试修正')), '有新边界存疑时汇总告警仍须触发');
    assert.ok(
      !warns.some((w) => w.includes('（2.96）') || w.includes('（16.6）')),
      '已静默的旧边界单不得再产生 WARN',
    );
  } finally {
    setLogSink(null);
  }
});

test('★ 2026-12-03 回归：减仓后触发止盈且 /userTrades 延迟时，排除已记 manual_partial 并准确记为 take_profit', async () => {
  const row = traders.get(traderId)!;
  const openMs = Date.now() - 3600_000;
  const partialMs = openMs + 1800_000;
  const closeMs = Date.now() - 5_000;
  const openedAt = new Date(openMs).toISOString();
  const partialAt = new Date(partialMs).toISOString();

  positionStore.insert({
    traderId,
    symbol: 'XRPUSDT',
    side: 'short',
    quantity: 98.6,
    entryPrice: 0.9201,
    leverage: 10,
    liquidationPrice: null,
    marginUsed: 9.072186,
    stopLoss: 0.9315,
    takeProfit: 0.854,
    stopOrderId: '4000002239085571',
    tpOrderId: '170066385078',
    openReasoning: 'short breakdown',
    entryOrderId: '170029494766',
  });
  // 对齐 opened_at 以便 bookedPartialExitOrderIds 命中同回合容差
  getDb().run('UPDATE positions SET opened_at = ? WHERE trader_id = ? AND symbol = ?', openedAt, traderId, 'XRPUSDT');

  tradeStore.insert({
    traderId,
    symbol: 'XRPUSDT',
    side: 'short',
    quantity: 29.5,
    entryPrice: 0.9201,
    exitPrice: 0.8828,
    leverage: 10,
    grossPnl: 1.10035,
    entryFee: 0.013571475,
    exitFee: 0.0130213,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt,
    closedAt: partialAt,
    source: 'bot',
    entryOrderId: null,
    exitOrderId: '170064630581',
    idempotent: false,
  });
  positionStore.resize(traderId, 'XRPUSDT', {
    quantity: 69.1,
    entryPrice: 0.9201,
    marginUsed: 6.357891,
    addRealizedPartialPnl: 1.10035,
    addBookedPartialQty: 29.5,
    addBookedPartialEntryFee: 0.013571475,
  });
  positionStore.setProtection(traderId, 'XRPUSDT', 0.8905, 0.854, '4000002239085571', '170066385078');
  const local = positionStore.getOpenBySymbol(traderId, 'XRPUSDT')!;

  // 模拟币安 /userTrades 尚未同步止盈单 170066385078，尾部仍停留在旧的减仓单 170064630581
  const laggedFills: BinanceUserTrade[] = [
    {
      id: 1,
      orderId: 170029494766,
      symbol: 'XRPUSDT',
      side: 'SELL',
      price: '0.9201',
      qty: '98.6',
      commission: '-0.04536',
      commissionAsset: 'USDT',
      realizedPnl: '0',
      time: openMs,
    } as unknown as BinanceUserTrade,
    {
      id: 2,
      orderId: 170064630581,
      symbol: 'XRPUSDT',
      side: 'BUY',
      price: '0.8828',
      qty: '29.5',
      commission: '-0.01302',
      commissionAsset: 'USDT',
      realizedPnl: '1.10035',
      time: partialMs,
    } as unknown as BinanceUserTrade,
  ];
  const getUserTrades = async () => laggedFills;
  const settlementFeeOf = (fills: readonly BinanceUserTrade[]) =>
    Math.abs(fills.reduce((s, f) => s + Number(f.commission), 0));

  await bookVanishedPositionForTrader({
    local,
    lastFillFor: async (symbol, pos) => {
      const partialIds = pos?.openedAt
        ? tradeStore.bookedPartialExitOrderIds(traderId, symbol, pos.openedAt)
        : undefined;
      return lastFillForSymbol({
        symbol,
        ...(pos
          ? { position: { ...pos, ...(partialIds && partialIds.size > 0 ? { excludeOrderIds: partialIds } : {}) } }
          : {}),
        getUserTrades,
        settlementFeeOf,
      });
    },
    getMarkPrice: async () => 0.854,
    getAlgoOrder: async () => 'not-found',
    getOrder: async (_sym, id) =>
      id === '170066385078'
        ? { orderId: '170066385078', status: 'FILLED', avgPrice: '0.854', price: '0.854', updateTime: closeMs }
        : null,
    detectCloseReason: (sym, stopOrderId, tpOrderId, exitPrice, entryPrice, stopLoss, takeProfit) =>
      detectCloseReasonForPosition({
        symbol: sym,
        stopOrderId,
        tpOrderId,
        exitPrice,
        entryPrice,
        stopLoss,
        takeProfit,
        getAlgoOrder: async () => 'not-found',
        getOrder: async (_s, id) => (id === '170066385078' ? { status: 'FILLED' } : null),
        getUserTrades,
      }),
    bookClosedPosition: async (posRow, reason, exitPrice, fee, closedAt, exitOrderId) => {
      await bookClosedPositionForTrader(
        {
          trader: row,
          isDryRun: false,
          effectiveConfig: () => baseConfig(),
          emit: () => undefined,
          settlementFeeOf,
          getUserTrades,
          getIncome: async () => [],
          getMarkPrice: async () => 0.854,
        },
        posRow,
        reason,
        exitPrice,
        fee,
        closedAt,
        exitOrderId ? { exitOrderId } : undefined,
      );
    },
  });

  const rows = tradeStore.list(traderId, 10);
  assert.equal(rows.length, 2, '止盈终平必须新增一行，绝不可被旧 manual_partial 吞并');
  const finalTrade = rows.find((t) => t.closeReason !== 'manual_partial');
  assert.ok(finalTrade, '必须新增最终止盈平仓成交');
  const finalDbRow = getDb().get<{ exit_order_id: string | null }>(
    'SELECT exit_order_id FROM trades WHERE id = ?',
    finalTrade!.id,
  );
  assert.equal(finalDbRow?.exit_order_id, '170066385078', '必须保留真实止盈单号 170066385078');
  assert.equal(finalTrade!.closeReason, 'take_profit');
  assert.equal(finalTrade!.source, 'bot');
  assert.equal(finalTrade!.exitPrice, 0.854);
  assert.equal(finalTrade!.quantity, 69.1);
  assert.equal(positionStore.open(traderId).length, 0, '本地持仓必须关闭');
});

test('★ 2026-12-03 回归：findDuplicate(excludePartial: true) 不会被 manual_partial 同单号误判重复', () => {
  const openedAt = '2026-12-03T05:04:02.671Z';
  const part = tradeStore.insert({
    traderId,
    symbol: 'XRPUSDT',
    side: 'short',
    quantity: 29.5,
    entryPrice: 0.9201,
    exitPrice: 0.8828,
    leverage: 10,
    grossPnl: 1.1,
    entryFee: 0.01,
    exitFee: 0.01,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt,
    closedAt: '2026-12-03T10:35:36.890Z',
    source: 'bot',
    exitOrderId: '170064630581',
    idempotent: false,
  });

  assert.equal(
    tradeStore.findDuplicate({
      traderId,
      symbol: 'XRPUSDT',
      quantity: 69.1,
      entryPrice: 0.9201,
      exitPrice: 0.854,
      openedAt,
      closedAt: '2026-12-03T12:10:03.242Z',
      exitOrderId: '170064630581',
      excludePartial: true,
    }),
    null,
    'excludePartial=true 时不得命中 manual_partial 行',
  );
  assert.equal(
    tradeStore.findDuplicate({
      traderId,
      symbol: 'XRPUSDT',
      quantity: 98.6,
      entryPrice: 0.9201,
      exitPrice: 0.8626,
      openedAt,
      closedAt: '2026-12-03T12:10:03.242Z',
      exitOrderIds: ['170064630581', '170066385078'],
    }),
    part.id,
    '对账整腿默认不设 excludePartial 时仍按 exitOrderIds 识别已入账部分',
  );
});

test('★ 2026-12-03 回归：历史对账补录减仓剩余尾仓时，识别 orders.purpose 为 take_profit 且写真实尾仓出场价', async () => {
  const row = traders.get(traderId)!;
  const baseMs = Date.now() + 10_000;
  const openIso = new Date(baseMs).toISOString();
  const partialIso = new Date(baseMs + 30_000).toISOString();

  orderStore.insert({
    traderId,
    exchangeOrderId: '170029494766',
    clientOrderId: 'entry-xrp',
    symbol: 'XRPUSDT',
    side: 'SELL',
    type: 'MARKET',
    purpose: 'entry',
    quantity: 98.6,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    filledQty: 98.6,
    avgPrice: 0.9201,
    fee: 0.045,
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: '170064630581',
    clientOrderId: 'reduce-xrp',
    symbol: 'XRPUSDT',
    side: 'BUY',
    type: 'MARKET',
    purpose: 'exit',
    quantity: 29.5,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    filledQty: 29.5,
    avgPrice: 0.8828,
    fee: 0.013,
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: '170066385078',
    clientOrderId: 'tp-xrp',
    symbol: 'XRPUSDT',
    side: 'BUY',
    type: 'LIMIT',
    purpose: 'take_profit',
    quantity: 69.1,
    price: 0.854,
    stopPrice: null,
    status: 'FILLED',
    filledQty: 69.1,
    avgPrice: 0.854,
    fee: 0.012,
  });

  tradeStore.insert({
    traderId,
    symbol: 'XRPUSDT',
    side: 'short',
    quantity: 29.5,
    entryPrice: 0.9201,
    exitPrice: 0.8828,
    leverage: 10,
    grossPnl: 1.10035,
    entryFee: 0.013571475,
    exitFee: 0.0130213,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt: openIso,
    closedAt: partialIso,
    source: 'bot',
    entryOrderId: null,
    exitOrderId: '170064630581',
    idempotent: false,
  });

  const userTrades: BinanceUserTrade[] = [
    {
      id: 1,
      orderId: 170029494766,
      symbol: 'XRPUSDT',
      side: 'SELL',
      price: '0.9201',
      qty: '98.6',
      commission: '-0.04536',
      commissionAsset: 'USDT',
      realizedPnl: '0',
      time: baseMs,
    } as unknown as BinanceUserTrade,
    {
      id: 2,
      orderId: 170064630581,
      symbol: 'XRPUSDT',
      side: 'BUY',
      price: '0.8828',
      qty: '29.5',
      commission: '-0.0130213',
      commissionAsset: 'USDT',
      realizedPnl: '1.10035',
      time: baseMs + 30_000,
    } as unknown as BinanceUserTrade,
    {
      id: 3,
      orderId: 170066385078,
      symbol: 'XRPUSDT',
      side: 'BUY',
      price: '0.854',
      qty: '69.1',
      commission: '-0.0118',
      commissionAsset: 'USDT',
      realizedPnl: '4.56751',
      time: baseMs + 60_000,
    } as unknown as BinanceUserTrade,
  ];

  const broker = new ExecBrokerMock();
  const res = await reconcileTradeHistoryForTrader({
    trader: row,
    isDryRun: false,
    registry: registryStub,
    reversedTripNotices: new Set<string>(),
    isRunning: () => true,
    isCycleInFlight: () => false,
    getReconcilePasses: () => 0,
    incrementReconcilePasses: () => undefined,
    emit: () => undefined,
    emitOnChange: () => undefined,
    clearStateNotice: () => undefined,
    reportForeignFees: () => undefined,
    leverageFor: () => 10,
    getAccountState: () => broker.getAccountState(),
    getPositions: () => Promise.resolve([]),
    getUserTrades: async (sym) => userTrades.filter((t) => t.symbol === sym),
    getIncome: async () => [],
    settleStaleOrders: async () => 0,
    bookVanishedPosition: async () => undefined,
    recordEquity: () => undefined,
  });

  assert.equal(res.recovered, 1);
  const rem = tradeStore.list(traderId, 10).find((t) => t.closeReason !== 'manual_partial');
  assert.ok(rem, '必须补录剩余尾仓平仓');
  const remDbRow = getDb().get<{ exit_order_id: string | null }>(
    'SELECT exit_order_id FROM trades WHERE id = ?',
    rem!.id,
  );
  assert.equal(remDbRow?.exit_order_id, '170066385078');
  assert.equal(rem!.closeReason, 'take_profit', 'orders.purpose=take_profit 时补录原因必须准确为 take_profit');
  assert.equal(rem!.source, 'reconciled');
  assert.ok(Math.abs(rem!.exitPrice - 0.854) < 1e-4, `尾仓离场价必须为 0.854（实际 ${rem!.exitPrice}）`);
  assert.ok(Math.abs(rem!.quantity - 69.1) < 1e-6);
});

test('★ 2026-12-03 回归：移动止损遇仓位刚被平仓（-4509）时，settleIfVanished 结清账本且绝不恢复旧止损或紧急强平', async () => {
  positionStore.insert({
    traderId,
    symbol: 'XRPUSDT',
    side: 'short',
    quantity: 69.1,
    entryPrice: 0.9201,
    leverage: 10,
    liquidationPrice: null,
    marginUsed: 6.357891,
    stopLoss: 0.8905,
    takeProfit: 0.854,
    stopOrderId: '4000002239085571',
    tpOrderId: '170066385078',
    openReasoning: 'short',
  });

  let placeCalls = 0;
  let flattenCalls = 0;
  let vanishedChecks = 0;
  const emitted: Array<{ level: string; message: string }> = [];

  await applyBreakevenGuardForTrader({
    traderId,
    mode: 'strategy',
    threshold: 1.0,
    getTrailPercent: () => 1.0,
    getEffectivePositions: async () => [
      {
        symbol: 'XRPUSDT',
        side: 'short',
        quantity: 69.1,
        entryPrice: 0.9201,
        markPrice: 0.86,
        leverage: 10,
        liquidationPrice: null,
        unrealizedPnl: 4.15,
        unrealizedPnlPercent: 65,
        marginUsed: 6.357891,
        notional: 59.4,
        marginType: 'isolated',
      },
    ],
    toPositionView: (local) => ({
      id: local.id,
      traderId,
      symbol: local.symbol,
      side: 'short',
      quantity: local.quantity,
      entryPrice: local.entry_price,
      markPrice: 0.86,
      unrealizedPnl: 4.15,
      unrealizedPnlPercent: 65,
      leverage: 10,
      liquidationPrice: null,
      notional: 59.4,
      marginUsed: local.margin_used,
      stopLoss: local.stop_loss,
      takeProfit: local.take_profit,
      stopOrderId: local.stop_order_id,
      tpOrderId: local.tp_order_id,
      openedAt: local.opened_at,
      holdMinutes: 60,
      openReasoning: '',
      peakPnlPercent: 65,
    }),
    cancelAllStopProtection: async () => 1,
    cancelAlgoOrder: async () => true,
    placeStopOrder: async () => {
      placeCalls += 1;
      return null; // 模拟挂新止损遇 -4509 失败
    },
    settleIfVanished: async () => {
      vanishedChecks += 1;
      return true;
    },
    flattenPosition: async () => {
      flattenCalls += 1;
      return null;
    },
    bookClosedPosition: async () => undefined,
    emit: (level, message) => {
      emitted.push({ level, message });
    },
    emitOnChange: (_k, level, message) => {
      emitted.push({ level, message });
    },
    clearStateNotice: () => undefined,
  });

  assert.equal(placeCalls, 1, '挂新止损失败后命中 settleIfVanished，不得再次尝试挂恢复旧止损');
  assert.equal(vanishedChecks, 1);
  assert.equal(flattenCalls, 0, '已平仓时不得触发 emergencyFlatten');
  assert.ok(
    emitted.every((e) => e.level !== 'error'),
    `已触发止盈平仓场景不得报 error，实际：${JSON.stringify(emitted)}`,
  );
});

test('★ 集成回归：reconcileTradeHistoryForTrader 在常规与深扫路径均向 getUserTrades 透传 startTime（since）', async () => {
  // 让 trader 创建于 45 天前，以确保 routine (30d 窗口) 与 deep (createdSince) 有明确区分
  const createdMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
  getDb().run('UPDATE traders SET created_at = ? WHERE id = ?', new Date(createdMs).toISOString(), traderId);
  const row = traders.get(traderId)!;

  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 60000,
    leverage: 10,
    liquidationPrice: null,
    marginUsed: 60,
    stopLoss: 58000,
    takeProfit: 64000,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'test',
  });

  const capturedStartTimes: Array<{ sym: string; limit?: number; startTime?: number }> = [];
  const broker = new ExecBrokerMock();
  const baseCtx = {
    trader: row,
    isDryRun: false,
    registry: registryStub,
    reversedTripNotices: new Set<string>(),
    isRunning: () => true,
    isCycleInFlight: () => false,
    getReconcilePasses: () => 1, // non-zero so full=false stays routine
    incrementReconcilePasses: () => undefined,
    emit: () => undefined,
    emitOnChange: () => undefined,
    clearStateNotice: () => undefined,
    reportForeignFees: () => undefined,
    leverageFor: () => 10,
    getAccountState: () => broker.getAccountState(),
    getPositions: () => Promise.resolve([]),
    getUserTrades: async (sym: string, limit?: number, startTime?: number) => {
      capturedStartTimes.push({ sym, limit, startTime });
      return [];
    },
    getIncome: async () => [],
    settleStaleOrders: async () => 0,
    bookVanishedPosition: async () => undefined,
    recordEquity: () => undefined,
  };

  await reconcileTradeHistoryForTrader(baseCtx, false);
  await reconcileTradeHistoryForTrader(baseCtx, true);

  assert.equal(capturedStartTimes.length, 2);
  const routineCall = capturedStartTimes[0]!;
  const deepCall = capturedStartTimes[1]!;
  assert.equal(routineCall.limit, 500);
  assert.equal(deepCall.limit, 500);
  assert.equal(typeof routineCall.startTime, 'number');
  assert.equal(typeof deepCall.startTime, 'number');
  assert.ok(Number.isFinite(routineCall.startTime!));
  assert.ok(Number.isFinite(deepCall.startTime!));
  // Routine uses 30d window, deep uses createdSince (45d ago)
  assert.ok(
    routineCall.startTime! > deepCall.startTime! + 10 * 24 * 60 * 60 * 1000,
    `routine startTime (${routineCall.startTime}) 应显著晚于 45 天前的 deep startTime (${deepCall.startTime})`,
  );
  assert.ok(
    Math.abs(routineCall.startTime! - (Date.now() - RECONCILE_WINDOW_MS)) < 60_000,
  );
  assert.ok(Math.abs(deepCall.startTime! - (createdMs - 60_000)) < 5_000);
});

test('★ 集成回归：resolveModelTokenPricing 尊重 models.dev 显式 0/0 免费定价且 cost=null 时仍走内置回退', () => {
  const zeroCostLookup: ModelsDevLookup = (name) => {
    if (name === 'vendor/custom-chat-zero-cost') {
      return {
        source: 'exact',
        score: 1,
        entry: {
          provider: 'vendor',
          id: 'custom-chat-zero-cost',
          name: 'Custom Chat',
          contextTokens: 128000,
          maxOutputTokens: 8192,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          knowledge: '2026-01',
          toolCall: true,
          structuredOutput: true,
          reasoning: false,
          canonicalId: 'vendor/custom-chat-zero-cost',
          modalities: { input: ['text'], output: ['text'] },
        },
      };
    }
    if (name === 'deepseek/deepseek-chat') {
      return {
        source: 'exact',
        score: 1,
        entry: {
          provider: 'deepseek',
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextTokens: 64000,
          maxOutputTokens: 8192,
          cost: null,
          knowledge: '2025-10',
          toolCall: true,
          structuredOutput: true,
          reasoning: false,
          canonicalId: 'deepseek/deepseek-chat',
          modalities: { input: ['text'], output: ['text'] },
        },
      };
    }
    return null;
  };

  // Explicit 0/0 free model without "-free" suffix must return free: true
  const freePricing = resolveModelTokenPricing('vendor/custom-chat-zero-cost', zeroCostLookup);
  assert.deepEqual(freePricing, {
    input: 0,
    cacheRead: 0,
    output: 0,
    source: 'models.dev (vendor/custom-chat-zero-cost)',
    free: true,
  });

  // Unknown cost (cost: null) must still fall back to built-in reference pricing
  const fallbackPricing = resolveModelTokenPricing('deepseek/deepseek-chat', zeroCostLookup);
  assert.ok(fallbackPricing && fallbackPricing.input > 0, 'cost=null 必须回退到内置参考定价');
});

test('★★★ 出入金高水位端到端回归：盈利后转出 50% 至现货绝不误触总回撤熔断，后续真实亏损仍准确熔断', async () => {
  const row = traders.get(traderId)!;
  const strat = strategyStore.get(row.strategyId!)!;
  strategyStore.update(strat.id, {
    config: {
      ...strat.config,
      circuitBreaker: {
        ...strat.config.circuitBreaker,
        maxDailyLossPercent: 0,
        maxTotalDrawdownPercent: 30,
      },
    },
  });

  // 历史高点快照：账户曾盈利至 2000 U
  const peakMs = Date.now() - 120_000;
  equityStore.insert({
    traderId,
    timestamp: new Date(peakMs).toISOString(),
    equity: 2000,
    availableBalance: 2000,
    unrealizedPnl: 0,
    marginUsed: 0,
    openPositions: 0,
    accountEquity: 2000,
    accountUnrealizedPnl: 0,
  });

  let currentWallet = 1000;
  let incomeFeed: BinanceIncome[] = [
    {
      symbol: '',
      incomeType: 'TRANSFER',
      income: '-1000',
      asset: 'USDT',
      time: peakMs + 30_000,
      info: 'TRANSFER',
      tranId: 90001,
      tradeId: '',
    },
  ];
  const broker = new ExecBrokerMock();
  broker.getAccountState = async () => ({
    equity: currentWallet,
    walletBalance: currentWallet,
    availableBalance: currentWallet,
    unrealizedPnl: 0,
    marginUsed: 0,
    openOrderMargin: 0,
  });
  broker.getIncome = async () => incomeFeed;

  const model: DecisionModel = {
    async complete() {
      return {
        text: '<decision>[]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  };

  const trader = buildTrader(broker, model, 'strategy');
  const logs: Array<{ level: string; message: string }> = [];
  const origEmit = (trader as unknown as { emit: (l: 'info' | 'warn' | 'error', m: string) => void }).emit.bind(trader);
  (trader as unknown as { emit: (l: 'info' | 'warn' | 'error', m: string) => void }).emit = (l, m) => {
    logs.push({ level: l, message: m });
    origEmit(l, m);
  };

  // 第 1 轮：刚转出 1000 U（2000 → 1000），若无出入金感知会误算 50% 回撤直接熔断
  await trader.runOnce();
  const reading1 = trader.circuitBreakerReading();
  assert.equal(reading1.blocked, false, '提现利润后不得误触总回撤熔断');
  assert.equal(reading1.drawdownPercent, 0, '盈利高点提现后回撤必须归零');
  assert.ok(
    logs.some((l) => l.level === 'info' && l.message.includes('检测到账户出金 -1000.00 USDT')),
    '必须留下可读的出金高水位校正日志',
  );
  assert.ok(Math.abs(equityStore.effectiveHighWaterMark(traderId) - 1000) < 1e-6);

  // 第 2 轮：即便老的 2000 U 快照仍在库里且本轮无新流水，高水位仍保持 1000 U
  incomeFeed = [];
  await trader.runOnce();
  const reading2 = trader.circuitBreakerReading();
  assert.equal(reading2.blocked, false);
  assert.equal(reading2.drawdownPercent, 0);

  // 第 3 轮：后续真实交易亏损 35%（1000 → 650，无出金流水），必须准确触发 30% 总回撤熔断
  currentWallet = 650;
  await trader.runOnce();
  const reading3 = trader.circuitBreakerReading();
  assert.equal(reading3.blocked, true, '后续真实交易亏损超过 30% 必须准确触发总回撤熔断');
  assert.equal(reading3.kind, 'total_drawdown');
  assert.ok(Math.abs(reading3.drawdownPercent - 35) < 0.01);
});

test('★★★ 2026-12-05 回归：ATR15m 缓存采用真实 LRU 并置顶持仓标的，绝不被轮询山寨币挤出导致重启后宽追踪退化为 3.5%', () => {
  const cache = new Map<string, number>();
  // 模拟最早扫描进缓存的持仓币与核心币
  touchAtr15mCache(cache, 'RIVERUSDT', 4.9);
  touchAtr15mCache(cache, 'ETHUSDT', 2.1);

  // 随后 AI500 连续轮询 130 个不同山寨币
  for (let i = 0; i < 130; i += 1) {
    touchAtr15mCache(cache, `ALT${i}USDT`, 1.5);
  }
  // RIVERUSDT 再次刷新 → 真实 LRU 必须移至队尾
  touchAtr15mCache(cache, 'riverusdt', 4.85);

  // 即使 ETHUSDT 未在最近 120 个内刷新，只要仍在持仓/挂单清单中，persist 仍必须置顶保留
  const persisted = selectPersistedAtr15m(cache, ['ETHUSDT', 'RIVERUSDT'], 80);
  assert.equal(Object.keys(persisted).length, 80);
  assert.equal(persisted.RIVERUSDT, 4.85, '持仓高波动币 RIVERUSDT 必须保留真实 4.85% ATR15m');
  assert.equal(persisted.ETHUSDT, 2.1, '已持仓但未进最近 80 轮榜的 ETHUSDT 也必须置顶保留');
  // 即使不靠 pin，刚刷新过的 RIVERUSDT 也在 LRU 队尾得以保留
  const lruOnly = selectPersistedAtr15m(cache, [], 10);
  assert.equal(lruOnly.RIVERUSDT, 4.85, 'touchAtr15mCache 必须把刷新过的旧键移到 Map 尾部（真 LRU）');
  assert.equal(lruOnly.ETHUSDT, undefined, '未刷新且未置顶的旧键才按 LRU 淘汰');
});

test('★★★ 线上回归（02:17 ETH / 13:01 NEAR）：刚平仓 15s 内暂缓总账差额 ERROR，消除币安 /fapi/v1/income 异步落盘假告警', () => {
  const closedAt = Date.UTC(2026, 11, 13, 5, 1, 25, 94);
  // 0.49s 与 1.7s 后（复现 13:01 NEAR 与 02:17 ETH 现场）：暂缓假告警
  assert.equal(shouldDeferRecentCloseLedgerAlert(closedAt, closedAt + 492), true);
  assert.equal(shouldDeferRecentCloseLedgerAlert(closedAt, closedAt + 1_743), true);
  assert.equal(
    shouldDeferRecentCloseLedgerAlert(closedAt, closedAt + RECENT_CLOSE_INCOME_LAG_MS - 1),
    true,
  );
  // 超过 15s 窗口后若差额仍存在，必须立刻放行真实 ERROR 告警
  assert.equal(
    shouldDeferRecentCloseLedgerAlert(closedAt, closedAt + RECENT_CLOSE_INCOME_LAG_MS),
    false,
  );
  assert.equal(shouldDeferRecentCloseLedgerAlert(0, closedAt + 500), false);
});

test('★★★ 线上回归（19:38 币安 -1003 限流根治）：reconcileFillCache 冷币零请求复用、活跃币增量短窗拉取、且隔离模拟盘标的', async () => {
  const createdMs = Date.now() - 25 * 24 * 60 * 60 * 1000;
  getDb().run(
    'UPDATE traders SET created_at = ?, dry_run = 0 WHERE id = ?',
    new Date(createdMs).toISOString(),
    traderId,
  );
  // 创建一台纯模拟机器人并写入只属于模拟盘的币种 SOLUSDT，实盘对账不得为模拟盘币发 /fapi/v1/userTrades
  const paperTrader = traders.create({
    name: 'paper-isolated-reconcile',
    mode: 'quant',
    aiModelId: traders.get(traderId)!.aiModelId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    dryRun: true,
    initialEquity: 50,
    exchangeAccountId: null,
  });
  tradeStore.insert({
    traderId: paperTrader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    exitPrice: 105,
    leverage: 5,
    grossPnl: 5,
    entryFee: 0.05,
    exitFee: 0.05,
    fundingFee: 0,
    closeReason: 'take_profit',
    openedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    closedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  });

  const liveRow = traders.get(traderId)!;
  const oldTradeAt = Date.now() - 12 * 24 * 60 * 60 * 1000;
  tradeStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 60_000,
    exitPrice: 61_000,
    leverage: 10,
    grossPnl: 10,
    entryFee: 0.3,
    exitFee: 0.3,
    fundingFee: 0,
    closeReason: 'take_profit',
    openedAt: new Date(oldTradeAt - 3_600_000).toISOString(),
    closedAt: new Date(oldTradeAt).toISOString(),
  });

  const fillCache = new Map<string, ReconcileSymbolFillCacheEntry>();
  const calls: Array<{ sym: string; startTime?: number }> = [];
  let incomeList: BinanceIncome[] = [
    {
      symbol: 'BTCUSDT',
      incomeType: 'REALIZED_PNL',
      income: '10',
      asset: 'USDT',
      info: '',
      time: oldTradeAt,
      tranId: '1',
      tradeId: '101',
    },
  ];

  const broker = new ExecBrokerMock();
  const makeCtx = () => ({
    trader: liveRow,
    isDryRun: false,
    registry: {
      get: (s: string) =>
        s === 'BTCUSDT' || s === 'SOLUSDT'
          ? { symbol: s, minNotional: 5, stepSize: 0.001, tickSize: 0.1 }
          : undefined,
    } as never,
    reversedTripNotices: new Set<string>(),
    reconcileFillCache: fillCache,
    isRunning: () => true,
    isCycleInFlight: () => false,
    getReconcilePasses: () => 1,
    incrementReconcilePasses: () => undefined,
    emit: () => undefined,
    emitOnChange: () => undefined,
    clearStateNotice: () => undefined,
    reportForeignFees: () => undefined,
    leverageFor: () => 10,
    getAccountState: () => broker.getAccountState(),
    getPositions: () => Promise.resolve([]),
    getUserTrades: async (sym: string, _limit?: number, startTime?: number) => {
      calls.push({ sym, startTime });
      return [];
    },
    getIncome: async () => incomeList,
    settleStaleOrders: async () => 0,
    bookVanishedPosition: async () => undefined,
    recordEquity: () => undefined,
  });

  // 1) 首轮冷启（routine）：仅扫实盘 BTCUSDT（绝不扫模拟盘 SOLUSDT），且 startTime 按最早 income 前移 24h 收窄（不再跨 25 天 4 段）
  await reconcileTradeHistoryForTrader(makeCtx(), false);
  assert.equal(calls.filter((c) => c.sym === 'SOLUSDT').length, 0, '模拟盘专属标的不得触发实盘 userTrades 请求');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.sym, 'BTCUSDT');
  assert.ok(
    Math.abs(calls[0]!.startTime! - (oldTradeAt - 24 * 3_600_000)) < 5_000,
    '冷启单币窗口须按首个 income 事件前移 24h 收窄，跳过前期空窗',
  );

  // 2) 第二轮常规对账（冷币无持仓、无新 income 事件）：必须 0 次 API 请求直接命中缓存
  calls.length = 0;
  await reconcileTradeHistoryForTrader(makeCtx(), false);
  assert.equal(calls.length, 0, '无新成交且无持仓的历史冷币必须零请求复用缓存');

  // 3) 出现一笔最新 income 事件：必须仅发 1 次增量短窗拉取（距上次拉取前移 5 分钟，而非回溯 25 天）
  incomeList = [
    ...incomeList,
    {
      symbol: 'BTCUSDT',
      incomeType: 'COMMISSION',
      income: '-0.05',
      asset: 'USDT',
      info: '',
      time: Date.now() + 1_000,
      tranId: '2',
      tradeId: '102',
    },
  ];
  await reconcileTradeHistoryForTrader(makeCtx(), false);
  assert.equal(calls.length, 1);
  assert.ok(
    Date.now() - calls[0]!.startTime! < 10 * 60_000,
    '活跃币有新事件时应走 <10 分钟增量短窗而非多段历史重扫',
  );

  // 4) 显式 full=true（手动 /reconcile）：必须强制全窗刷新
  calls.length = 0;
  await reconcileTradeHistoryForTrader(makeCtx(), true);
  assert.equal(calls.length, 1);
  assert.ok(Math.abs(calls[0]!.startTime! - (createdMs - 60_000)) < 5_000);
});
