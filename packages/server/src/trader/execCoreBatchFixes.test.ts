import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  defaultStrategyConfig,
  STRATEGY_PRESETS,
  type Kline,
  type MarketSnapshot,
  type StrategyConfig,
} from '@aq/shared';
import type { BinanceBroker, ExchangePosition, PlacedOrder } from '../binance/broker.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { BinanceAlgoOrderResponse, BinanceOrderResponse, BinanceUserTrade } from '../binance/types.js';
import { BinanceApiError } from '../binance/types.js';
import { Vault } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import type { MarketDataService } from '../market/service.js';
import { managedThesisStore } from '../managed/thesis.js';
import { getSharedDerivativesFlow } from '../radar/derivativesFlow.js';
import {
  aiModels,
  decisions as decisionStore,
  exchanges,
  orders as orderStore,
  positions as positionStore,
  strategies as strategyStore,
  tradeEvents,
  traders,
  trades as tradeStore,
} from '../store/repositories.js';
import { AutoTrader, type DecisionModel } from './autoTrader.js';
import { bookClosedPositionForTrader } from './closeBooking.js';
import { TraderManager } from './manager.js';
import { applyBreakevenGuardForTrader } from './mechanicalGuards.js';
import { reconcilePositionsForTrader } from './positionReconcile.js';
import { settleConfirmedProtectionOrders } from './staleOrders.js';

let workDir: string;
let traderId = 0;
let accountId = 0;
let modelId = 0;
let strategyId = 0;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-exec-batch-'));
  initDb(path.join(workDir, 'batch.sqlite'));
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
  const db = initDb(path.join(workDir, 'batch.sqlite'));
  db.exec(`
    DELETE FROM managed_theses; DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;
    DELETE FROM decision_records; DELETE FROM equity_snapshots; DELETE FROM runtime_logs;
    DELETE FROM trade_events; DELETE FROM traders; DELETE FROM strategies;
    DELETE FROM ai_models; DELETE FROM exchange_accounts;
  `);

  const acc = exchanges.create({
    exchange: 'binance',
    label: 'batch-acc',
    apiKey: 'k',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });
  accountId = acc.id;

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
  modelId = mod.id;

  const strat = strategyStore.create({
    name: 'batch-strat',
    description: '',
    config: baseConfig(),
    presetId: null,
  });
  strategyId = strat.id;

  traderId = traders.create({
    name: 'batch-bot',
    exchangeAccountId: accountId,
    aiModelId: modelId,
    strategyId,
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
      openInterestUsd: Math.max(50_000_000, price * 1000),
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

function makeKlines(count: number, startClose: number, step: number): Kline[] {
  const out: Kline[] = [];
  const baseTs = Date.now() - count * 15 * 60_000;
  for (let i = 0; i < count; i += 1) {
    const close = startClose + step * i;
    const open = i === 0 ? startClose : startClose + step * (i - 1);
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    out.push({
      openTime: baseTs + i * 15 * 60_000,
      open,
      high,
      low,
      close,
      volume: 1000 + i * 10,
      closeTime: baseTs + (i + 1) * 15 * 60_000 - 1,
      quoteVolume: (1000 + i * 10) * close,
      trades: 100,
      takerBuyBase: 500 + i * 5,
      takerBuyQuote: (500 + i * 5) * close,
    });
  }
  return out;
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
    return Number((Math.floor(usd / px / step + 1e-9) * step).toFixed(4));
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
  roundTriggerPrice: (sym: string, px: number) => {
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

class BatchBrokerMock {
  markPrice = 68_000;
  markPriceBySymbol = new Map<string, number>();
  private markPriceOf(symbol?: string): number {
    return (symbol ? this.markPriceBySymbol.get(symbol) : undefined) ?? this.markPrice;
  }
  equity = 1000;
  availableBalance = 800;
  positions: ExchangePosition[] = [];
  placed: Array<Parameters<BinanceBroker['placeOrder']>[0]> = [];
  cancelled: Array<{ symbol: string; id: string; kind: 'order' | 'algo' }> = [];
  cancelledSymbols: string[] = [];
  algoOrders = new Map<string, BinanceAlgoOrderResponse>();
  openRegularOrders = new Map<string, BinanceOrderResponse>();
  ordersById = new Map<string, BinanceOrderResponse>();
  userTrades: BinanceUserTrade[] = [];
  setLeverageCalls: Array<{ symbol: string; leverage: number }> = [];
  nextId = 500;

  onPlaceOrder?: (
    req: Parameters<BinanceBroker['placeOrder']>[0],
    attemptIndex: number,
  ) => PlacedOrder | Promise<PlacedOrder>;
  onGetOrder?: (symbol: string, id: string | number) => Promise<BinanceOrderResponse | null>;
  onGetOpenAlgoOrders?: (symbol?: string) => Promise<BinanceAlgoOrderResponse[]>;
  onGetOpenOrders?: (symbol?: string) => Promise<BinanceOrderResponse[]>;
  onGetPositions?: (symbol?: string) => Promise<ExchangePosition[]>;
  onCancelOrder?: (symbol: string, id: string, kind: 'order' | 'algo') => Promise<boolean>;
  onSetLeverage?: (symbol: string, leverage: number) => Promise<{ ok: boolean; leverage: number; note?: string }>;

  async getAccountState() {
    return {
      equity: this.equity,
      walletBalance: this.equity,
      availableBalance: this.availableBalance,
      unrealizedPnl: 0,
      marginUsed: 200,
      openOrderMargin: 0,
    };
  }
  async getPositions(symbol?: string) {
    if (this.onGetPositions) return this.onGetPositions(symbol);
    return symbol ? this.positions.filter((p) => p.symbol === symbol) : [...this.positions];
  }
  async setLeverage(symbol: string, leverage: number) {
    this.setLeverageCalls.push({ symbol, leverage });
    if (this.onSetLeverage) return this.onSetLeverage(symbol, leverage);
    return { ok: true, leverage };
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
  async getMarkPrice(symbol?: string) {
    return this.markPriceOf(symbol);
  }
  async getOpenOrders(symbol?: string) {
    if (this.onGetOpenOrders) return this.onGetOpenOrders(symbol);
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
  async getOrder(symbol: string, id: string | number) {
    if (this.onGetOrder) return this.onGetOrder(symbol, id);
    return this.ordersById.get(String(id)) ?? this.openRegularOrders.get(String(id)) ?? null;
  }
  async getUserTrades() {
    return this.userTrades;
  }
  async getIncome() {
    return [];
  }
  async cancelOrder(symbol: string, id: string | number, kind: 'order' | 'algo' = 'order') {
    const sid = String(id);
    this.cancelled.push({ symbol, id: sid, kind });
    if (this.onCancelOrder) return this.onCancelOrder(symbol, sid, kind);
    if (kind === 'algo') this.algoOrders.delete(sid);
    else this.openRegularOrders.delete(sid);
    return true;
  }
  async cancelAllOrders(symbol: string) {
    this.cancelledSymbols.push(symbol);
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
        algoId: Number(id),
        clientAlgoId: req.clientOrderId ?? id,
        algoType: 'CONDITIONAL',
        symbol: req.symbol,
        side: req.side,
        orderType: req.type,
        algoStatus: 'NEW',
        triggerPrice: String(trig),
        quantity: String(req.quantity ?? 0),
        positionSide: 'BOTH',
        timeInForce: 'GTC',
        price: '0',
        closePosition: Boolean(req.closePosition),
        reduceOnly: Boolean(req.reduceOnly),
        workingType: 'MARK_PRICE',
        priceProtect: false,
        createTime: Date.now(),
        updateTime: Date.now(),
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
        terminal: false,
        raw,
      };
    }
    if (req.type === 'LIMIT') {
      const raw: BinanceOrderResponse = {
        symbol: req.symbol,
        orderId: Number(id),
        clientOrderId: req.clientOrderId ?? id,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        price: String(req.price ?? 0),
        origQty: String(req.quantity ?? 0),
        executedQty: '0',
        avgPrice: '0',
        cumQty: '0',
        cumQuote: '0',
        reduceOnly: Boolean(req.reduceOnly),
        positionSide: 'BOTH',
        stopPrice: '0',
        closePosition: false,
        timeInForce: (req.timeInForce ?? 'GTC') as BinanceOrderResponse['timeInForce'],
        origType: 'LIMIT',
        updateTime: Date.now(),
        workingType: 'CONTRACT_PRICE',
        priceProtect: false,
      };
      this.openRegularOrders.set(id, raw);
      this.ordersById.set(id, raw);
      return {
        kind: 'order',
        id,
        clientId: raw.clientOrderId,
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'NEW',
        avgPrice: 0,
        executedQty: 0,
        terminal: false,
        raw,
      };
    }

    const qty = req.quantity ?? 0;
    const fillPx = this.markPriceOf(req.symbol);
    const raw: BinanceOrderResponse = {
      symbol: req.symbol,
      orderId: Number(id),
      clientOrderId: req.clientOrderId ?? id,
      side: req.side,
      type: 'MARKET',
      status: 'FILLED',
      price: '0',
      origQty: String(qty),
      executedQty: String(qty),
      avgPrice: String(fillPx),
      cumQty: String(qty),
      cumQuote: String(qty * fillPx),
      reduceOnly: Boolean(req.reduceOnly),
      positionSide: 'BOTH',
      stopPrice: '0',
      closePosition: false,
      timeInForce: 'GTC',
      origType: 'MARKET',
      updateTime: Date.now(),
      workingType: 'MARK_PRICE',
      priceProtect: false,
    };
    if (!req.reduceOnly && qty > 0) {
      const existing = this.positions.find((p) => p.symbol === req.symbol);
      const side = req.side === 'BUY' ? 'long' : 'short';
      if (!existing) {
        this.positions.push({
          symbol: req.symbol,
          side,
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
      } else {
        existing.quantity += qty;
      }
    } else if (req.reduceOnly) {
      const existing = this.positions.find((p) => p.symbol === req.symbol);
      if (existing) {
        existing.quantity = Math.max(0, existing.quantity - qty);
        if (existing.quantity <= 1e-12) {
          this.positions = this.positions.filter((p) => p.symbol !== req.symbol);
        }
      }
    }
    return {
      kind: 'order',
      id,
      clientId: raw.clientOrderId,
      symbol: req.symbol,
      side: req.side,
      type: 'MARKET',
      status: 'FILLED',
      avgPrice: fillPx,
      executedQty: qty,
      terminal: true,
      raw,
    };
  }
  async waitForFill(placed: PlacedOrder) {
    return placed;
  }
}

function buildTrader(
  broker: BatchBrokerMock,
  model: DecisionModel,
  opts?: {
    id?: number;
    mode?: 'strategy' | 'ai_managed';
    snapshots?: MarketSnapshot[];
    klinesBySymbol?: Map<string, Kline[]>;
    maxPositions?: number;
  },
): AutoTrader {
  const id = opts?.id ?? traderId;
  const row = traders.get(id)!;
  const cfg = row.strategyId ? { ...strategyStore.get(row.strategyId)!.config } : baseConfig();
  if (opts?.maxPositions !== undefined) {
    cfg.riskControl = { ...cfg.riskControl, maxPositions: opts.maxPositions };
  }
  const snapshots = opts?.snapshots ?? [makeSnapshot('BTCUSDT', 68_000, true)];
  const marketData = {
    buildSnapshots: async () => snapshots,
    buildSnapshot: async (sym: string) => snapshots.find((s) => s.symbol === sym) ?? makeSnapshot(sym, 100, false),
    getOiRanking: async () => [],
    fullMarketOverview: async () => [],
    topRankings: async () => undefined,
    getKlines: async (sym: string) => opts?.klinesBySymbol?.get(sym) ?? [],
    markPricesOf: async () => new Map(snapshots.map((s) => [s.symbol, s.price])),
  } as unknown as MarketDataService;

  return new AutoTrader({
    trader: { ...row, ...(opts?.mode ? { mode: opts.mode } : {}) },
    config: cfg,
    registry: registryStub,
    market: {} as never,
    marketData,
    broker: broker as unknown as BinanceBroker,
    model,
  });
}

test('★★★ #154 P0 #1：Step 9 锁内刷新最新状态防并发重开仓 + executeAdjust 内建只紧不松棘轮兜底 + Step 11.5 锁内刷新', async () => {
  const broker = new BatchBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: 'sl-initial',
    tpOrderId: 'tp-initial',
    openReasoning: 'initial',
    status: 'pending',
    entryOrderId: 'lim-pending-1',
  });
  broker.algoOrders.set('sl-initial', {
    algoId: 1001,
    symbol: 'BTCUSDT',
    side: 'SELL',
    orderType: 'STOP_MARKET',
    algoStatus: 'NEW',
    triggerPrice: '66000',
  } as never);
  broker.algoOrders.set('tp-initial', {
    algoId: 1002,
    symbol: 'BTCUSDT',
    side: 'SELL',
    orderType: 'TAKE_PROFIT_MARKET',
    algoStatus: 'NEW',
    triggerPrice: '74000',
  } as never);

  let releaseModel!: () => void;
  const waitingModel = new Promise<void>((resolve) => {
    releaseModel = resolve;
  });
  let modelCalled = false;

  const trader = buildTrader(broker, {
    async complete() {
      modelCalled = true;
      await waitingModel;
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":74000,"confidence":85,"reasoning":"double open attempt"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });

  const cyclePromise = trader.runOnce();
  while (!modelCalled) {
    await new Promise((r) => setTimeout(r, 10));
  }

  // LLM 等待期间，限价挂单在交易所成交转正且止损已被推升至 67500
  positionStore.promote(traderId, 'BTCUSDT', { quantity: 0.01, entryPrice: 68_000, marginUsed: 226.67 });
  positionStore.setProtection(traderId, 'BTCUSDT', 67_500, 74_000, 'sl-initial', 'tp-initial');
  broker.positions.push({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    markPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    unrealizedPnl: 0,
    unrealizedPnlPercent: 0,
    marginUsed: 226.67,
    notional: 680,
    marginType: 'cross',
  });

  releaseModel();
  await cyclePromise;

  assert.equal(broker.placed.length, 0, 'Step 9 刷新最新持仓后必须拒绝同标的重复开仓');

  // 验证 executeAdjust 内建「只紧不松」棘轮兜底：直接调用 executeAdjust 尝试把止损倒松至 66000
  const outcome = await (
    trader as unknown as {
      executeAdjust: (d: unknown) => Promise<{ status: string; detail: string }>;
    }
  ).executeAdjust({
    symbol: 'BTCUSDT',
    action: 'adjust_protection',
    stopLoss: 66_000,
    takeProfit: null,
    confidence: 80,
    reasoning: 'loosen attempt',
    leverage: 3,
    positionSizeUsd: 0,
    entryType: 'market',
    limitPrice: null,
    adjustments: [],
  });
  assert.equal(outcome.status, 'rejected', 'executeAdjust 必须由内建棘轮兜底拦截倒松止损');
  assert.equal(positionStore.getOpenBySymbol(traderId, 'BTCUSDT')?.stop_loss, 67_500);
});

test('★★★ #154 P0 #2：stopTrader 排空期间 reconcileTrader/closePosition/closeAllPositions 等待 drain 完成 + cancelAllPendingEntries 取写锁', async () => {
  const manager = new TraderManager(new Vault(Buffer.alloc(32, 1)));
  let releaseDrain!: () => void;
  const drainGate = new Promise<void>((resolve) => {
    releaseDrain = resolve;
  });
  let drainDone = false;
  let closeStartedBeforeDrain = false;

  const drainingPromise = drainGate.then(() => {
    drainDone = true;
  });
  const mgrInternal = manager as unknown as {
    stoppingTraders: Map<number, Promise<void>>;
    connections: Map<string, unknown>;
  };
  mgrInternal.stoppingTraders.set(traderId, drainingPromise);

  // 为停机后路径提供一个可观测假连接（键按 traderId:paper / traderId:live），检测 closeAllPositions 何时拿到执行权
  let cancelledCountCalled = 0;
  const fakeConn = {
    exchange: 'binance',
    environment: 'demo',
    exchangeAccountId: accountId,
    dryRun: true,
    registry: registryStub,
    market: {},
    broker: {
      getAccountState: async () => ({ equity: 1000, availableBalance: 800, marginUsed: 0 }),
      getPositions: async () => [],
      cancelOrder: async () => true,
      getOrder: async () => null,
      getOpenOrders: async () => [],
      getOpenAlgoOrders: async () => [],
    },
    async close() {},
  };
  mgrInternal.connections.set(`${traderId}:paper`, fakeConn);
  mgrInternal.connections.set(`${traderId}:live`, fakeConn);
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 72_000,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'pending',
    status: 'pending',
    entryOrderId: 'p-drain-1',
  });

  const origClose = positionStore.close.bind(positionStore);
  positionStore.close = (id: number) => {
    if (!drainDone) closeStartedBeforeDrain = true;
    cancelledCountCalled += 1;
    return origClose(id);
  };

  let closeAllDone = false;
  const opPromise = manager.closeAllPositions(traderId).then((r) => {
    closeAllDone = true;
    return r;
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(closeAllDone, false, 'stoppingTraders 排空未结束前不得提前执行 closeAllPositions');
  assert.equal(closeStartedBeforeDrain, false, '排空未结束前不得构造第二实例修改仓位/挂单');

  releaseDrain();
  const res = await opPromise;
  positionStore.close = origClose;
  assert.equal(closeAllDone, true);
  assert.equal(closeStartedBeforeDrain, false);
  assert.equal(cancelledCountCalled, 1, '排空结束后一次性实例正常关闭待成交行');
  assert.equal(res.cancelledPending, 1);
  assert.ok(res.failed.length === 0);

  // 验证 settleStaleOrderRecords 经由 withExchangeWriteLock 串行化 (#154 P2 #1)
  const sweepBroker = new BatchBrokerMock();
  const sweepTrader = buildTrader(sweepBroker, {
    async complete() {
      return { text: '<decision>[]</decision>', latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  let sweepLockReleased = false;
  let sweepEnteredDuringLock = false;
  const sweepHolder = (
    sweepTrader as unknown as { withExchangeWriteLock: <T>(fn: () => Promise<T>) => Promise<T> }
  ).withExchangeWriteLock(async () => {
    await new Promise((r) => setTimeout(r, 25));
    sweepLockReleased = true;
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: 'stale-lock-1',
    clientOrderId: 'cli-stale-lock-1',
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    purpose: 'stop_loss',
    quantity: 0.01,
    price: null,
    stopPrice: 66_000,
    status: 'NEW',
  });
  getDb().run(
    "UPDATE orders SET created_at = ? WHERE trader_id = ? AND exchange_order_id = 'stale-lock-1'",
    new Date(Date.now() - 5 * 60_000).toISOString(),
    traderId,
  );
  sweepBroker.onGetOpenAlgoOrders = async () => {
    if (!sweepLockReleased) sweepEnteredDuringLock = true;
    return [];
  };
  await Promise.all([sweepHolder, sweepTrader.settleStaleOrderRecords()]);
  assert.equal(sweepEnteredDuringLock, false, 'settleStaleOrderRecords 必须等待活跃写锁释放');

  // 验证 AutoTrader.cancelAllPendingEntries() 经由 withExchangeWriteLock 串行化
  const broker = new BatchBrokerMock();
  broker.markPriceBySymbol.set('ETHUSDT', 3000);
  const trader = buildTrader(broker, {
    async complete() {
      return { text: '<decision>[]</decision>', latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  let lockReleased = false;
  let ranDuringLock = false;
  const lockHolder = (
    trader as unknown as { withExchangeWriteLock: <T>(fn: () => Promise<T>) => Promise<T> }
  ).withExchangeWriteLock(async () => {
    await new Promise((r) => setTimeout(r, 30));
    lockReleased = true;
  });
  positionStore.insert({
    traderId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 3000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 100,
    stopLoss: 2900,
    takeProfit: 3200,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'p2',
    status: 'pending',
    entryOrderId: 'p-lock-2',
  });
  const cancelPromise = trader.cancelAllPendingEntries().then(() => {
    ranDuringLock = !lockReleased;
  });
  await Promise.all([lockHolder, cancelPromise]);
  assert.equal(ranDuringLock, false, 'cancelAllPendingEntries 必须等待活跃写锁释放后才能执行');
});

test('★★★ #154 P0 #3：同账户多机禁止共享标的开仓，且 executeClose 按 local.quantity 封顶及只撤本机保护单', async () => {
  const otherId = traders.create({
    name: 'other-bot',
    exchangeAccountId: accountId,
    aiModelId: modelId,
    strategyId,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
  }).id;

  // 其它机器人持有 BTCUSDT
  positionStore.insert({
    traderId: otherId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.05,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 1133,
    stopLoss: 66_000,
    takeProfit: 72_000,
    stopOrderId: 'other-sl-901',
    tpOrderId: 'other-tp-902',
    openReasoning: 'other open',
  });

  const broker = new BatchBrokerMock();
  broker.markPriceBySymbol.set('ETHUSDT', 3000);
  const trader = buildTrader(broker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":74000,"confidence":85,"reasoning":"conflict open"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });
  await trader.runOnce();
  assert.equal(broker.placed.length, 0, '同账户他机已持有 BTCUSDT 时不得发开仓单');
  assert.ok(
    decisionStore.list(traderId, 5)[0]?.executionLog.some(
      (e) => e.status === 'rejected' && e.detail.includes('同账户其它机器人'),
    ),
  );

  // 假设历史脏状态导致两机都持有 ETHUSDT：交易所净仓 0.30（本机 0.10 + 他机 0.20）
  positionStore.insert({
    traderId: otherId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 0.2,
    entryPrice: 3000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 200,
    stopLoss: 2900,
    takeProfit: 3200,
    stopOrderId: 'other-eth-sl',
    tpOrderId: 'other-eth-tp',
    openReasoning: 'other eth',
  });
  positionStore.insert({
    traderId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 3000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 100,
    stopLoss: 2900,
    takeProfit: 3200,
    stopOrderId: 'own-eth-sl',
    tpOrderId: 'own-eth-tp',
    openReasoning: 'own eth',
  });
  broker.markPrice = 3050;
  broker.positions.push({
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 0.3,
    entryPrice: 3000,
    markPrice: 3050,
    leverage: 3,
    liquidationPrice: null,
    unrealizedPnl: 15,
    unrealizedPnlPercent: 1.6,
    marginUsed: 300,
    notional: 915,
    marginType: 'cross',
  });
  broker.algoOrders.set('other-eth-sl', { algoId: 8801, symbol: 'ETHUSDT', orderType: 'STOP_MARKET', algoStatus: 'NEW' } as never);
  broker.algoOrders.set('own-eth-sl', { algoId: 8802, symbol: 'ETHUSDT', orderType: 'STOP_MARKET', algoStatus: 'NEW' } as never);
  // 用 string key 同时匹配 own-eth-sl（真实 ID 即是 string）
  broker.algoOrders.clear();
  broker.algoOrders.set('other-eth-sl', { algoId: 'other-eth-sl' as never, symbol: 'ETHUSDT', orderType: 'STOP_MARKET', algoStatus: 'NEW' } as never);
  broker.algoOrders.set('own-eth-sl', { algoId: 'own-eth-sl' as never, symbol: 'ETHUSDT', orderType: 'STOP_MARKET', algoStatus: 'NEW' } as never);

  await trader.closeManually('ETHUSDT');
  assert.equal(broker.cancelledSymbols.includes('ETHUSDT'), false, '他机也持有同标的时禁止账户级 cancelAllOrders 误杀他机保护单');
  assert.equal(broker.cancelled.some((c) => c.id === 'other-eth-sl'), false, '绝不撤掉他机止损单');
  assert.equal(broker.cancelled.some((c) => c.id === 'own-eth-sl'), true, '应撤掉本机自己的止损单');
  const closeOrder = broker.placed.find((p) => p.symbol === 'ETHUSDT' && p.type === 'MARKET');
  assert.equal(closeOrder?.quantity, 0.1, '平仓数量上限不得超过本机 local.quantity=0.1');
});

test('★★★ #154 P0 #4：executeAdjust 交易所无活止损/止盈时强制重置 skipStop=false 与 skipTarget=false，绝不跳过或误强平', async () => {
  const broker = new BatchBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: 'stale-sl-missing',
    tpOrderId: 'stale-tp-missing',
    openReasoning: 'test',
  });
  broker.positions.push({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    markPrice: 68_500,
    leverage: 3,
    liquidationPrice: null,
    unrealizedPnl: 5,
    unrealizedPnlPercent: 2,
    marginUsed: 226.67,
    notional: 685,
    marginType: 'cross',
  });
  // 交易所 algoOrders 与 openRegularOrders 均为空 —— 过时单号实际已失效！

  const trader = buildTrader(broker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"adjust_protection","stop_loss":66000,"take_profit":74000,"confidence":80,"reasoning":"refresh stale protection"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });

  await trader.runOnce();
  assert.ok(
    broker.placed.some((p) => p.type === 'STOP_MARKET' && p.symbol === 'BTCUSDT'),
    '交易所无活止损时 skipStop 必须重置为 false 并重挂 STOP_MARKET',
  );
  assert.ok(
    broker.placed.some((p) => (p.type === 'TAKE_PROFIT_MARKET' || p.type === 'LIMIT') && p.symbol === 'BTCUSDT'),
    '交易所无活止盈且 newTarget!=null 时 skipTarget 必须重置为 false 并重挂止盈',
  );
  assert.equal(
    broker.placed.some((p) => p.type === 'MARKET' && p.reduceOnly),
    false,
    '补挂有效保护单后不得误强平仓位',
  );
});

test('★★★ #154 P0 #5：executeAdd 在风控降档杠杆时调 setLeverage 并同步更新本地仓位杠杆', async () => {
  const broker = new BatchBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 15,
    liquidationPrice: null,
    marginUsed: 45.33,
    stopLoss: 66_000,
    takeProfit: 78_000,
    stopOrderId: 'sl-add-1',
    tpOrderId: 'tp-add-1',
    openReasoning: 'init',
  });
  broker.positions.push({
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    markPrice: 68_500,
    leverage: 15,
    liquidationPrice: null,
    unrealizedPnl: 5,
    unrealizedPnlPercent: 10,
    marginUsed: 45.33,
    notional: 685,
    marginType: 'cross',
  });

  // Step 6c: 止损距 ~12% → maxSafeLev ≈ floor(100 / (12 * 2.5)) = 3x，风控会把 15x 降到 3x
  const trader = buildTrader(broker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"add_to_position","leverage":15,"position_size_usd":200,"stop_loss":60000,"take_profit":95000,"confidence":85,"reasoning":"add with wide sl"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });
  // stop_loss 60000 低于 local.stop_loss 66000 会被 reviewAdd 保持 66000；为让风控按大止损距压低杠杆，直接把初始 stopLoss 设低到 60000
  positionStore.setProtection(traderId, 'BTCUSDT', 60_000, 95_000, 'sl-add-1', 'tp-add-1');
  await trader.runOnce();

  assert.ok(
    broker.setLeverageCalls.some((c) => c.symbol === 'BTCUSDT' && c.leverage < 15),
    `风控压低杠杆后 executeAdd 必须调用 setLeverage，实际调用：${JSON.stringify(broker.setLeverageCalls)}`,
  );
  const updated = positionStore.getOpenBySymbol(traderId, 'BTCUSDT');
  assert.ok(updated && updated.leverage < 15, `本地仓位 leverage 必须同步下调（实际 ${updated?.leverage}）`);
});

test('★★★ #154 P1 #1：cancelAllProtection 抛错时 applyBreakevenGuard 跳过移动止损，绝不撞 -4130 误强平', async () => {
  const posId = positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 76_000,
    stopOrderId: 'be-sl-1',
    tpOrderId: 'be-tp-1',
    openReasoning: 'be guard',
  });
  let placeCalls = 0;
  let flattenCalls = 0;
  const emits: Array<{ level: string; message: string }> = [];

  await applyBreakevenGuardForTrader({
    traderId,
    mode: 'strategy',
    threshold: 1.5,
    getEffectiveConfig: () => baseConfig(),
    getTrailPercent: () => 1.0,
    getAtr15mPct: () => null,
    roundStopPrice: (_s, _side, px) => px,
    getEffectivePositions: async () => [
      {
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.01,
        entryPrice: 68_000,
        markPrice: 70_000,
        leverage: 3,
        liquidationPrice: null,
        unrealizedPnl: 20,
        unrealizedPnlPercent: 8.8,
        marginUsed: 226.67,
        notional: 700,
        marginType: 'cross',
      },
    ],
    toPositionView: (local) => ({
      id: posId,
      traderId,
      symbol: local.symbol,
      side: 'long',
      quantity: local.quantity,
      entryPrice: local.entry_price,
      markPrice: 70_000,
      liquidationPrice: null,
      notional: 700,
      unrealizedPnl: 20,
      unrealizedPnlPercent: 8.8,
      leverage: local.leverage,
      marginUsed: local.margin_used,
      stopLoss: local.stop_loss,
      takeProfit: local.take_profit,
      stopOrderId: local.stop_order_id,
      tpOrderId: local.tp_order_id,
      openedAt: local.opened_at,
      holdMinutes: 20,
      openReasoning: '',
      peakPnlPercent: 8.8,
    }),
    cancelAllStopProtection: async () => {
      throw new Error('HTTP 503 cancel failed');
    },
    cancelAlgoOrder: async () => false,
    placeStopOrder: async () => {
      placeCalls += 1;
      return 'new-sl';
    },
    flattenPosition: async () => {
      flattenCalls += 1;
      return null;
    },
    bookClosedPosition: async () => undefined,
    emit: (level, message) => emits.push({ level, message }),
    emitOnChange: (_k, level, message) => emits.push({ level, message }),
    clearStateNotice: () => undefined,
  });

  assert.equal(placeCalls, 0, '撤旧止损抛错时不得盲挂新止损撞 -4130');
  assert.equal(flattenCalls, 0, '旧止损仍然存在，绝不得误强平健康仓位');
  assert.equal(positionStore.getOpenBySymbol(traderId, 'BTCUSDT')?.stop_loss, 66_000);
});

test('★★★ #154 P1 #2：executeCancelPending / cancelAllPendingEntries / expireStalePendingEntries 遇 getOrder 异常不误删 pending', async () => {
  const broker = new BatchBrokerMock();
  const seedPending = (sym: string, eid: string, ageMinutes = 0) => {
    positionStore.insert({
      traderId,
      symbol: sym,
      side: 'long',
      quantity: 0.01,
      entryPrice: 66_000,
      leverage: 3,
      liquidationPrice: null,
      marginUsed: 220,
      stopLoss: 64_000,
      takeProfit: 74_000,
      stopOrderId: null,
      tpOrderId: null,
      openReasoning: 'lim',
      status: 'pending',
      entryOrderId: eid,
      waitMinutes: 10,
    });
    if (ageMinutes > 0) {
      getDb().run(
        "UPDATE positions SET opened_at = ? WHERE trader_id = ? AND symbol = ? AND status = 'pending'",
        new Date(Date.now() - ageMinutes * 60_000).toISOString(),
        traderId,
        sym,
      );
    }
    orderStore.insert({
      traderId,
      exchangeOrderId: eid,
      clientOrderId: `cli-${eid}`,
      symbol: sym,
      side: 'BUY',
      type: 'LIMIT',
      purpose: 'entry',
      quantity: 0.01,
      price: 66_000,
      stopPrice: null,
      status: 'NEW',
    });
  };

  broker.onGetOrder = async () => {
    throw new Error('503 temporary error');
  };

  // 1) executeCancelPending
  seedPending('BTCUSDT', 'ord-cancel-err');
  const trader = buildTrader(broker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"cancel_pending","reasoning":"cancel"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });
  await trader.runOnce();
  assert.equal(positionStore.pending(traderId).length, 1, 'executeCancelPending 遇 getOrder 异常必须保留 pending');
  assert.equal(orderStore.findByExchangeOrderId(traderId, 'ord-cancel-err')?.status, 'NEW');

  // 2) cancelAllPendingEntries
  await trader.cancelAllPendingEntries();
  assert.equal(positionStore.pending(traderId).length, 1, 'cancelAllPendingEntries 遇 getOrder 异常必须保留 pending');

  // 3) expireStalePendingEntries
  getDb().run("UPDATE positions SET opened_at = ? WHERE trader_id = ? AND status = 'pending'", new Date(Date.now() - 600 * 60_000).toISOString(), traderId);
  await trader.runOnce();
  assert.equal(positionStore.pending(traderId).length, 1, 'expireStalePendingEntries 遇 getOrder 异常必须保留 pending');
});

test('★★★ #154 P1 #3 + #153 P1 #1：executeReduce 前置 getPositions 核实、effectivelyFlat 传 exitOrderId 且全平不写僵尸 active 论点', async () => {
  const broker = new BatchBrokerMock();

  // A. 前置 getPositions 发现已空仓时走干净平仓对账，不撞 cancelAllOrders/-4509
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.02,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 453,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: 'sl-r1',
    tpOrderId: 'tp-r1',
    openReasoning: 'reduce vanished',
  });
  // broker.positions 为空
  const traderVanish = buildTrader(broker, {
    async complete() {
      return { text: '<decision>[]</decision>', latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  const vanishRes = await (
    traderVanish as unknown as {
      executeReduce: (d: unknown) => Promise<{ status: string; detail: string }>;
    }
  ).executeReduce({
    symbol: 'BTCUSDT',
    action: 'reduce_position',
    positionSizeUsd: 680,
    quantity: 0.01,
    leverage: 3,
    stopLoss: null,
    takeProfit: null,
    confidence: 80,
    reasoning: 'reduce',
    entryType: 'market',
    limitPrice: null,
    adjustments: [],
  });
  assert.equal(vanishRes.status, 'ok');
  assert.equal(broker.cancelledSymbols.length, 0, '交易所已空仓时不应再发 cancelAllOrders 或减仓单');
  assert.equal(positionStore.open(traderId).length, 0);

  // B. effectivelyFlat 必须落库 exitOrderId，且在 runOnce 中全平式减仓后不得写僵尸 active thesis
  getDb().run('DELETE FROM managed_theses; DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;');
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: 'sl-r2',
    tpOrderId: 'tp-r2',
    openReasoning: 'thesis open',
  });
  managedThesisStore.upsertActive({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    entryPrice: 68_000,
    initialStopLoss: 66_000,
    entryBasis: 'trend',
  });
  broker.positions = [
    {
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 0.01,
      entryPrice: 68_000,
      markPrice: 69_000,
      leverage: 3,
      liquidationPrice: null,
      unrealizedPnl: 10,
      unrealizedPnlPercent: 4.4,
      marginUsed: 226.67,
      notional: 690,
      marginType: 'cross',
    },
  ];
  broker.markPrice = 69_000;
  // 在 broker.onPlaceOrder 中把减仓单 0.005 成交后让交易所持仓变空（触发 effectivelyFlat）
  broker.onPlaceOrder = async (req) => {
    const res = await broker.executeDefaultPlaceOrder(req);
    broker.positions = [];
    return res;
  };
  const r2 = await (
    traderVanish as unknown as {
      executeReduce: (d: unknown) => Promise<{ status: string }>;
    }
  ).executeReduce({
    symbol: 'BTCUSDT',
    action: 'reduce_position',
    positionSizeUsd: 345,
    quantity: 0.005,
    leverage: 3,
    stopLoss: null,
    takeProfit: null,
    confidence: 80,
    reasoning: 'flatten via reduce',
    entryType: 'market',
    limitPrice: null,
    adjustments: [],
  });
  assert.equal(r2.status, 'ok');
  const tradeRow = getDb().get<{ exit_order_id: string | null }>(
    'SELECT exit_order_id FROM trades WHERE trader_id = ? ORDER BY id DESC LIMIT 1',
    traderId,
  );
  assert.ok(tradeRow?.exit_order_id, 'effectivelyFlat 必须将 exitOrderId 写入 trades 表');

  // C. #153 P1 #1：ai_managed runOnce 中 update_thesis + full reduce_position（触发 effectivelyFlat）后绝不得写僵尸 active thesis
  getDb().run('DELETE FROM managed_theses; DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;');
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: 'sl-r3',
    tpOrderId: 'tp-r3',
    openReasoning: 'thesis step10',
  });
  broker.algoOrders.clear();
  broker.algoOrders.set('sl-r3', {
    algoId: 'sl-r3' as never,
    symbol: 'BTCUSDT',
    side: 'SELL',
    orderType: 'STOP_MARKET',
    algoStatus: 'NEW',
    triggerPrice: '66000',
  } as never);
  broker.algoOrders.set('tp-r3', {
    algoId: 'tp-r3' as never,
    symbol: 'BTCUSDT',
    side: 'SELL',
    orderType: 'TAKE_PROFIT_MARKET',
    algoStatus: 'NEW',
    triggerPrice: '74000',
  } as never);
  broker.positions = [
    {
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 0.01,
      entryPrice: 68_000,
      markPrice: 69_000,
      leverage: 3,
      liquidationPrice: null,
      unrealizedPnl: 10,
      unrealizedPnlPercent: 4.4,
      marginUsed: 226.67,
      notional: 690,
      marginType: 'cross',
    },
  ];
  broker.onPlaceOrder = async (req) => {
    const res = await broker.executeDefaultPlaceOrder(req);
    if (req.reduceOnly && req.type === 'MARKET') {
      broker.positions = [];
    }
    return res;
  };
  await buildTrader(
    broker,
    {
      async complete() {
        return { text: '<decision>[]</decision>', latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1 } };
      },
      async chat() {
        return {
          text: '',
          latencyMs: 1,
          usage: { promptTokens: 1, completionTokens: 1 },
          toolCalls: [
            {
              id: 'tc-ut-1',
              name: 'update_thesis',
              arguments: JSON.stringify({ symbol: 'BTCUSDT', entry_basis: 'should not become zombie active thesis' }),
            },
            {
              id: 'tc-fin-1',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: 'flatten via full reduce',
                decisions: [
                  {
                    symbol: 'BTCUSDT',
                    action: 'reduce_position',
                    position_size_usd: 345,
                    reduce_percent: 50,
                    leverage: 3,
                    confidence: 85,
                    reasoning: 'flatten via reduce step 10',
                  },
                ],
              }),
            },
          ],
        };
      },
    },
    { mode: 'ai_managed', snapshots: [makeSnapshot('BTCUSDT', 69_000, true)] },
  ).runOnce();
  assert.equal(positionStore.open(traderId).length, 0);
  assert.equal(
    managedThesisStore.getActive(traderId, 'BTCUSDT'),
    null,
    '全平式减仓（effectivelyFlat）结束后绝不得写入或残留 active 状态僵尸论点',
  );
});

test('★★★ #154 P1 #4：closeBooking 回退 wantedRemaining 不重复扣已记部分，且分批扣减精确 exitFee 并写回尾仓均价', async () => {
  const openedAt = '2026-12-01T00:00:00.000Z';
  const closedAt = '2026-12-01T02:00:00.000Z';

  // 场景 1：wantedRemaining 回退命中（authoritative 只包含剩余腿 60），绝不得再减 partialGross/partialEntryFee/partialExitFee
  const posId1 = positionStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 100,
    entryPrice: 100,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 3333,
    stopLoss: 95,
    takeProfit: 115,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'split',
    entryOrderId: 'sol-open-1',
  });
  getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', openedAt, posId1);
  tradeStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 40,
    entryPrice: 100,
    exitPrice: 105,
    leverage: 3,
    grossPnl: 200,
    entryFee: 2,
    exitFee: 0.5,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt,
    closedAt: '2026-12-01T01:00:00.000Z',
    source: 'bot',
    entryOrderId: null,
    exitOrderId: 'sol-part-1',
    idempotent: false,
  });
  positionStore.resize(traderId, 'SOLUSDT', {
    quantity: 60,
    entryPrice: 100,
    marginUsed: 2000,
    addRealizedPartialPnl: 200,
    addBookedPartialQty: 40,
    addBookedPartialEntryFee: 2,
  });
  const localRem = positionStore.getOpenBySymbol(traderId, 'SOLUSDT')!;
  const baseMs = Date.parse(openedAt);
  // 50 fills 窗口内仅剩剩余腿 60@100 -> 60@110（没有前 40），matched wantedRemaining
  const remFills: BinanceUserTrade[] = [
    { id: 1, orderId: 7001, symbol: 'SOLUSDT', side: 'BUY', price: '100', qty: '60', commission: '3', commissionAsset: 'USDT', realizedPnl: '0', time: baseMs } as never,
    { id: 2, orderId: 7002, symbol: 'SOLUSDT', side: 'SELL', price: '110', qty: '60', commission: '4', commissionAsset: 'USDT', realizedPnl: '600', time: baseMs + 60_000 } as never,
  ];
  const bookedRem = await bookClosedPositionForTrader(
    {
      trader: traders.get(traderId)!,
      effectiveConfig: () => baseConfig(),
      isDryRun: false,
      emit: () => undefined,
      getUserTrades: async () => remFills,
      getMarkPrice: async () => 110,
      getIncome: async () => [],
      settlementFeeOf: () => 4,
    },
    localRem,
    'take_profit',
    110,
    4,
    closedAt,
    { exitOrderId: '7002' },
  );
  assert.equal(bookedRem.grossPnl, 600, 'wantedRemaining 命中时不得二次扣减 partialGross=200');
  const solFinalTrade = tradeStore.list(traderId, 10).find((t) => t.closeReason === 'take_profit');
  assert.equal(solFinalTrade?.entryFee, 3, 'wantedRemaining 命中时不得二次扣减 partialEntryFee=2');
  assert.equal(solFinalTrade?.exitFee, 4, 'wantedRemaining 命中时不得按比例削减 exitFee=4');

  // 场景 2：wantedTotal 命中 + asymmetric fee（Maker 减仓 exitFee=0.2 vs Taker 终平 exitFee=5）
  // + alreadyBooked 时必须写回尾仓真实离场均价（非整腿混合均价）
  getDb().run('DELETE FROM trades; DELETE FROM positions;');
  const posId2 = positionStore.insert({
    traderId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 2000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 6666,
    stopLoss: 1900,
    takeProfit: 2200,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'split-2',
    entryOrderId: '8001',
  });
  getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', openedAt, posId2);
  tradeStore.insert({
    traderId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 4,
    entryPrice: 2000,
    exitPrice: 2100, // gross = 400
    leverage: 3,
    grossPnl: 400,
    entryFee: 1.6,
    exitFee: 0.2,
    fundingFee: 0,
    closeReason: 'manual_partial',
    openedAt,
    closedAt: '2026-12-01T01:00:00.000Z',
    source: 'bot',
    entryOrderId: null,
    exitOrderId: '8002',
    idempotent: false,
  });
  positionStore.resize(traderId, 'ETHUSDT', {
    quantity: 6,
    entryPrice: 2000,
    marginUsed: 4000,
    addRealizedPartialPnl: 400,
    addBookedPartialQty: 4,
    addBookedPartialEntryFee: 1.6,
  });
  // 先插入一笔未修正的尾仓记录（触发 alreadyBooked 分支，模拟历史对账曾先写入粗糙值）
  tradeStore.insert({
    traderId,
    symbol: 'ETHUSDT',
    side: 'long',
    quantity: 6,
    entryPrice: 2000,
    exitPrice: 2200,
    leverage: 3,
    grossPnl: 1100,
    entryFee: 0,
    exitFee: 0,
    fundingFee: 0,
    closeReason: 'take_profit',
    openedAt,
    closedAt,
    source: 'bot',
    entryOrderId: '8001',
    exitOrderId: '8003',
    idempotent: false,
  });
  const localEth = positionStore.getOpenBySymbol(traderId, 'ETHUSDT')!;
  const totalFills: BinanceUserTrade[] = [
    { id: 10, orderId: 8001, symbol: 'ETHUSDT', side: 'BUY', price: '2000', qty: '10', commission: '4', commissionAsset: 'USDT', realizedPnl: '0', time: baseMs } as never,
    { id: 11, orderId: 8002, symbol: 'ETHUSDT', side: 'SELL', price: '2100', qty: '4', commission: '0.2', commissionAsset: 'USDT', realizedPnl: '400', time: baseMs + 30_000 } as never,
    // 尾仓 6 枚在 2300 止盈（gross=1800, 整腿 blended exitPrice = (4*2100 + 6*2300)/10 = 2220）
    { id: 12, orderId: 8003, symbol: 'ETHUSDT', side: 'SELL', price: '2300', qty: '6', commission: '5', commissionAsset: 'USDT', realizedPnl: '1800', time: baseMs + 60_000 } as never,
  ];
  await bookClosedPositionForTrader(
    {
      trader: traders.get(traderId)!,
      effectiveConfig: () => baseConfig(),
      isDryRun: false,
      emit: () => undefined,
      getUserTrades: async () => totalFills,
      getMarkPrice: async () => 2300,
      getIncome: async () => [],
      settlementFeeOf: () => 5,
    },
    localEth,
    'take_profit',
    0,
    5,
    closedAt,
    { exitOrderId: '8003' },
  );
  const ethFinal = tradeStore.list(traderId, 10).find((t) => t.closeReason === 'take_profit')!;
  assert.equal(ethFinal.exitFee, 5, '必须精确扣除已记 manual_partial exitFee=0.2，保留尾仓真实 5.0（而非 5.2*0.6=3.12）');
  assert.ok(
    Math.abs(ethFinal.exitPrice - 2300) < 1e-6,
    `alreadyBooked 分支必须写入尾仓真实离场均价 2300，而非整腿混合均价 2220（实际 ${ethFinal.exitPrice}）`,
  );
});

test('★★★ #154 P1 #5 & #154 P1 #6：settleConfirmedProtectionOrders 清 <2m Maker LIMIT TP，且 GTC LIMIT TP 立即 FILLED 时结清不误强平', async () => {
  // 1) settleConfirmedProtectionOrders 支持 <2m 常规 LIMIT 止盈单
  const tpRowId = orderStore.insert({
    traderId,
    exchangeOrderId: 'maker-tp-lt2m',
    clientOrderId: 'tp-lt2m',
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'LIMIT',
    purpose: 'take_profit',
    quantity: 0.01,
    price: 71_000,
    stopPrice: null,
    status: 'NEW',
  });
  const settled = await settleConfirmedProtectionOrders({
    traderId,
    symbol: 'BTCUSDT',
    protectionOrderIds: ['maker-tp-lt2m'],
    getAlgoOrder: async () => 'not-found',
    getOrder: async (_s, id) =>
      id === 'maker-tp-lt2m'
        ? ({
            symbol: 'BTCUSDT',
            orderId: 9901,
            status: 'FILLED',
            executedQty: '0.01',
            avgPrice: '71050',
          } as never)
        : null,
  });
  assert.equal(settled, 1, '<2m ai_managed Maker LIMIT TP 确认 FILLED 必须立刻结清');
  assert.equal(orderStore.list(traderId, 10).find((o) => o.id === tpRowId)?.status, 'FILLED');

  // 2) executeClose 立即结清 <2m 未终态保护单（ignoreGraceWindow: true）
  const closeBroker = new BatchBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: 'sl-lt2m-close',
    tpOrderId: null,
    openReasoning: 'close <2m settle',
  });
  const closeOrderRowId = orderStore.insert({
    traderId,
    exchangeOrderId: 'sl-lt2m-close',
    clientOrderId: 'cli-sl-lt2m',
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    purpose: 'stop_loss',
    quantity: 0.01,
    price: null,
    stopPrice: 66_000,
    status: 'NEW',
  });
  closeBroker.positions = [
    {
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 0.01,
      entryPrice: 68_000,
      markPrice: 68_500,
      leverage: 3,
      liquidationPrice: null,
      unrealizedPnl: 5,
      unrealizedPnlPercent: 2,
      marginUsed: 226.67,
      notional: 685,
      marginType: 'cross',
    },
  ];
  await buildTrader(closeBroker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"close_long","reasoning":"exit now"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  }).runOnce();
  assert.equal(
    orderStore.list(traderId, 20).find((o) => o.id === closeOrderRowId)?.status,
    'CANCELED',
    'executeClose 必须绕过 2 分钟宽限立即结清 <2m 保护单',
  );

  // 3) executeAdjust：GTX -5022 -> GTC LIMIT reduceOnly 立即 FILLED 时直接结清平仓且不写入 tp_order_id 或误触发 emergencyFlatten
  getDb().run('DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;');
  const broker = new BatchBrokerMock();
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 69_700,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 232.33,
    stopLoss: 65_000,
    takeProfit: 74_000,
    stopOrderId: 'sl-gtctp',
    tpOrderId: 'tp-gtctp',
    openReasoning: 'gtc fill tp',
  });
  broker.algoOrders.set('sl-gtctp', { algoId: 'sl-gtctp' as never, symbol: 'BTCUSDT', orderType: 'STOP_MARKET', algoStatus: 'NEW', triggerPrice: '65000' } as never);
  broker.openRegularOrders.set('tp-gtctp', { orderId: 'tp-gtctp' as never, symbol: 'BTCUSDT', type: 'LIMIT', reduceOnly: true, side: 'SELL', price: '74000' } as never);
  broker.positions = [
    {
      symbol: 'BTCUSDT',
      side: 'long',
      quantity: 0.01,
      entryPrice: 69_700,
      markPrice: 70_000,
      leverage: 3,
      liquidationPrice: null,
      unrealizedPnl: 3,
      unrealizedPnlPercent: 1.29,
      marginUsed: 232.33,
      notional: 700,
      marginType: 'cross',
    },
  ];
  broker.markPrice = 70_000;

  broker.onPlaceOrder = async (req) => {
    if (req.type === 'LIMIT' && req.reduceOnly && req.timeInForce === 'GTX') {
      throw new Error('Binance (-5022): Post Only order would match');
    }
    if (req.type === 'LIMIT' && req.reduceOnly && req.timeInForce === 'GTC') {
      broker.positions = [];
      broker.algoOrders.clear();
      return {
        kind: 'order',
        id: 'tp-gtc-filled-1',
        clientId: req.clientOrderId ?? 'tp-gtc-filled-1',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'FILLED',
        avgPrice: 73_010,
        executedQty: req.quantity ?? 0.01,
        terminal: true,
        raw: { status: 'FILLED' } as never,
      };
    }
    return broker.executeDefaultPlaceOrder(req);
  };

  const managedTrader = buildTrader(
    broker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"BTCUSDT","action":"adjust_protection","stop_loss":68500,"take_profit":73000,"confidence":85,"reasoning":"lock tp immediately"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    { mode: 'ai_managed', snapshots: [makeSnapshot('BTCUSDT', 70_000, true)] },
  );
  await managedTrader.runOnce();

  assert.equal(positionStore.open(traderId).length, 0, 'GTC LIMIT 止盈立即成交后仓位必须结清');
  assert.equal(
    broker.placed.some((p) => p.type === 'MARKET' && p.reduceOnly),
    false,
    '止盈已立即成交结清，绝不可再发市价 emergencyFlatten',
  );
  assert.equal(tradeStore.list(traderId, 10)[0]?.closeReason, 'take_profit');
});

test('★★★ #154 P1 #8 + P0 #8 + P1 #20：isInCooldown 前置于 review 不占批内额度，Gate ORDER_POC_IMMEDIATE 与中文 -4061 识别正常', async () => {
  // 配置 maxPositions = 1，reentryCooldownMinutes = 60；BTCUSDT 处于冷却期、ETHUSDT 未冷却
  const strat = strategyStore.get(strategyId)!;
  strategyStore.update(strategyId, {
    config: {
      ...strat.config,
      riskControl: { ...strat.config.riskControl, maxPositions: 1 },
      throttle: { ...strat.config.throttle, reentryCooldownMinutes: 60 },
    },
  });
  tradeEvents.record(traderId, 'BTCUSDT', 'exit');

  const broker = new BatchBrokerMock();
  broker.markPriceBySymbol.set('ETHUSDT', 3000);
  const trader = buildTrader(
    broker,
    {
      async complete() {
        return {
          text:
            '<decision>[' +
            '{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":74000,"confidence":85,"reasoning":"cooled"},' +
            '{"symbol":"ETHUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":2900,"take_profit":3300,"confidence":85,"reasoning":"fresh"}' +
            ']</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    {
      snapshots: [makeSnapshot('BTCUSDT', 68_000, true), makeSnapshot('ETHUSDT', 3000, true)],
      maxPositions: 1,
    },
  );
  await trader.runOnce();

  const ethOpened = positionStore.open(traderId).find((p) => p.symbol === 'ETHUSDT');
  assert.ok(ethOpened, '被冷却的 BTCUSDT 不应占掉批内 maxPositions=1 名额，ETHUSDT 必须正常开仓');
  assert.equal(
    broker.placed.some((p) => p.symbol === 'BTCUSDT'),
    false,
  );

  // 清空上一阶段持仓与冷却记录，确保 -4061 与 Gate POC 用例直达 executeOpen
  getDb().run('DELETE FROM positions; DELETE FROM trade_events;');
  strategyStore.update(strategyId, {
    config: {
      ...strat.config,
      riskControl: { ...strat.config.riskControl, maxPositions: 2 },
      throttle: { ...strat.config.throttle, reentryCooldownMinutes: 0 },
    },
  });

  // 验证 BinanceApiError 中文 -4061 触发 positionModeBlocked
  const err4061 = new BinanceApiError(-4061, "Order's position side does not match", 400, null, '/fapi/v1/order');
  const trader4061 = buildTrader(
    new BatchBrokerMock(),
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":74000,"confidence":85,"reasoning":"trigger 4061"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    },
    { snapshots: [makeSnapshot('BTCUSDT', 68_000, true)] },
  );
  (trader4061 as unknown as { deps: { broker: BatchBrokerMock } }).deps.broker.onPlaceOrder = async () => {
    throw err4061;
  };
  await trader4061.runOnce();
  assert.ok(
    (trader4061 as unknown as { positionModeBlocked: string | null }).positionModeBlocked !== null,
    'BinanceApiError 中文格式（币安错误码 -4061）必须触发双向持仓熔断锁定',
  );

  // 验证 Gate ORDER_POC_IMMEDIATE / HTTP 200 CANCELED (0 executedQty) 不写入虚空 pending 行
  const gateBroker = new BatchBrokerMock();
  gateBroker.markPriceBySymbol.set('SOLUSDT', 100);
  gateBroker.onPlaceOrder = async (req) => {
    if (req.type === 'LIMIT' && req.timeInForce === 'GTX') {
      return {
        kind: 'order',
        id: 'gate-poc-cancel',
        clientId: req.clientOrderId ?? 'gate-poc-cancel',
        symbol: req.symbol,
        side: req.side,
        type: 'LIMIT',
        status: 'CANCELED',
        avgPrice: 0,
        executedQty: 0,
        terminal: true,
        raw: { finish_as: 'poc' } as never,
      };
    }
    return gateBroker.executeDefaultPlaceOrder(req);
  };
  const pendingBefore = positionStore.pending(traderId).length;
  await buildTrader(
    gateBroker,
    {
      async complete() {
        return {
          text: '<decision>[{"symbol":"SOLUSDT","action":"open_long","entry_type":"limit","limit_price":99,"leverage":3,"position_size_usd":200,"stop_loss":95,"take_profit":110,"confidence":85,"reasoning":"gate poc"}]</decision>',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
      async chat() {
        return {
          text: '',
          latencyMs: 5,
          usage: { promptTokens: 1, completionTokens: 1 },
          toolCalls: [
            {
              id: 'tc-fin-poc',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: 'gate poc limit entry',
                decisions: [
                  {
                    symbol: 'SOLUSDT',
                    action: 'open_long',
                    entry_type: 'limit',
                    limit_price: 99,
                    leverage: 3,
                    position_size_usd: 200,
                    stop_loss: 95,
                    take_profit: 110,
                    confidence: 85,
                    reasoning: 'gate poc',
                  },
                ],
              }),
            },
          ],
        };
      },
    },
    { mode: 'ai_managed', snapshots: [makeSnapshot('SOLUSDT', 100, false)] },
  ).runOnce();
  assert.equal(
    positionStore.pending(traderId).length,
    pendingBefore,
    'Gate GTX finish_as:poc 返回 CANCELED（0 成交）不得建虚空 pending 行',
  );
});

test('★★★ #153 P1 #4 & #154 P2 #2/#4：get_klines 热加传 btcReturn/flow，positionReconcile 处理 live.side!==local.side，删 pendingFillReconcile', async () => {
  // 1) #154 P2 #4: pendingFillReconcile 已从 autoTrader.ts 彻底移除
  const autoSrc = readFileSync(new URL('./autoTrader.ts', import.meta.url), 'utf8');
  assert.equal(/\bpendingFillReconcile\b/.test(autoSrc), false, '死字段 pendingFillReconcile 必须被彻底删除');

  // 2) #154 P2 #2: positionReconcile 当 live.side !== local.side 时结清旧方向并收养新方向
  positionStore.insert({
    traderId,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.01,
    entryPrice: 68_000,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 226.67,
    stopLoss: 66_000,
    takeProfit: 74_000,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'old long',
  });
  const flipBroker = new BatchBrokerMock();
  flipBroker.positions = [
    {
      symbol: 'BTCUSDT',
      side: 'short',
      quantity: 0.02,
      entryPrice: 68_500,
      markPrice: 68_500,
      leverage: 3,
      liquidationPrice: null,
      unrealizedPnl: 0,
      unrealizedPnlPercent: 0,
      marginUsed: 456,
      notional: 1370,
      marginType: 'cross',
    },
  ];
  await reconcilePositionsForTrader({
    traderId,
    exchangeAccountId: accountId,
    isDryRun: false,
    exchangePositions: flipBroker.positions,
    getFallbackStopLossPercent: () => 2.5,
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () => [],
    getOrder: async () => null,
    cancelOrder: async () => true,
    replacePositionProtection: async () => ({ stopPlaced: true, targetPlaced: false, failures: [] }),
    bookVanishedPosition: async (local) => {
      positionStore.close(local.id);
    },
    ensureStopsOnOpenPositions: async () => undefined,
    emit: () => undefined,
  });
  const afterFlip = positionStore.getOpenBySymbol(traderId, 'BTCUSDT');
  assert.equal(afterFlip?.side, 'short', 'live.side !== local.side 时必须先结清旧方向再收养反向持仓');
  assert.equal(afterFlip?.quantity, 0.02);

  // 3) #153 P1 #4: get_klines 热加池外币重算 AI500 传入 btcReturn1hPct/btcReturn4hPct/derivativesFlow
  const altKlines = makeKlines(30, 10, 0.25); // 明显强于 BTC
  const btcKlines = makeKlines(30, 68_000, -150); // BTC 明显下跌
  const flowSvc = getSharedDerivativesFlow();
  const origGetSymbolFlow = flowSvc.getSymbolFlow.bind(flowSvc);
  let flowHotSkipRest: boolean | undefined;
  flowSvc.getSymbolFlow = async (sym: string, _nowMs?: number, opts?: { skipRest?: boolean }) => {
    if (sym === 'AVAXUSDT') {
      flowHotSkipRest = opts?.skipRest;
      return {
        symbol: 'AVAXUSDT',
        liquidations: null,
        topTraderPositionRatio: { ratio: 1.85, delta: 0.15, longAccountPct: 65, shortAccountPct: 35, timestampMs: Date.now() },
        takerLongShortRatio: { buySellRatio: 1.4, delta: 0.1, buyVol: 1000, sellVol: 700, timestampMs: Date.now() },
        fetchedAtMs: Date.now(),
      };
    }
    return null;
  };

  const brokerHot = new BatchBrokerMock();
  const klinesBySymbol = new Map<string, Kline[]>([
    ['BTCUSDT', btcKlines],
    ['AVAXUSDT', altKlines],
  ]);
  let toolRound = 0;
  const traderHot = buildTrader(
    brokerHot,
    {
      async complete() {
        return { text: '<decision>[]</decision>', latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1 } };
      },
      async chat() {
        toolRound += 1;
        if (toolRound === 1) {
          return {
            text: '',
            latencyMs: 1,
            usage: { promptTokens: 1, completionTokens: 1 },
            toolCalls: [
              {
                id: 'tc-klines-avax',
                name: 'get_klines',
                arguments: JSON.stringify({ symbol: 'AVAXUSDT', timeframe: '15m', count: 48 }),
              },
            ],
          };
        }
        return {
          text: '',
          latencyMs: 1,
          usage: { promptTokens: 1, completionTokens: 1 },
          toolCalls: [
            {
              id: 'tc-finalize-hot',
              name: 'finalize',
              arguments: JSON.stringify({ summary: 'inspected avax', decisions: [] }),
            },
          ],
        };
      },
    },
    {
      mode: 'ai_managed',
      snapshots: [makeSnapshot('BTCUSDT', 63_650, true), makeSnapshot('AVAXUSDT', 17.25, false)],
      klinesBySymbol,
    },
  );
  // 确保走完热加路径（即使 snapshots 已含 BTCUSDT，移出 AVAXUSDT 让它成为 outOfPool）
  const avaxMarket = (traderHot as unknown as { deps: { marketData: MarketDataService } }).deps.marketData;
  (avaxMarket as unknown as { buildSnapshots: () => Promise<MarketSnapshot[]> }).buildSnapshots = async () => [
    makeSnapshot('BTCUSDT', 63_650, true),
  ];

  await traderHot.runOnce();
  flowSvc.getSymbolFlow = origGetSymbolFlow;

  const radarEntry = (
    traderHot as unknown as {
      lastManagedRadarBySymbol: Map<
        string,
        {
          dimensions?: { alphaPosition?: number; takerFlow?: number };
        }
      >;
    }
  ).lastManagedRadarBySymbol.get('AVAXUSDT');
  assert.ok(radarEntry, '热加池外币 AVAXUSDT 必须写入 lastManagedRadarBySymbol');
  assert.equal(flowHotSkipRest, true, '热加币衍生品流回退读取必须带 { skipRest: true }');
  assert.ok(
    (radarEntry.dimensions?.alphaPosition ?? 0) > 5,
    `传入 btcReturn1hPct/4hPct 后 alphaPosition 得分应高于中性 5 分（实际 ${radarEntry.dimensions?.alphaPosition}）`,
  );
  assert.ok(
    (radarEntry.dimensions?.takerFlow ?? 0) > 0,
    `传入 derivativesFlow 后 takerFlow 得分应大于 0（实际 ${radarEntry.dimensions?.takerFlow}）`,
  );

  // 4) #154 P2 #3: executeOpen 挂止损失败后 emergencyFlatten 遇 -2022 自动结清时不得误报"本地找不到对应的持仓记录" error
  getDb().run('DELETE FROM runtime_logs; DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;');
  const open2022Broker = new BatchBrokerMock();
  open2022Broker.onPlaceOrder = async (req) => {
    if (req.type === 'STOP_MARKET') {
      throw new Error('Binance (-2021): stop failed');
    }
    if (req.type === 'MARKET' && req.reduceOnly) {
      open2022Broker.positions = [];
      throw new Error('Binance (-2022): ReduceOnly Order is rejected');
    }
    return open2022Broker.executeDefaultPlaceOrder(req);
  };
  const open2022Logs: Array<{ level: string; msg: string }> = [];
  const open2022Trader = buildTrader(open2022Broker, {
    async complete() {
      return {
        text: '<decision>[{"symbol":"BTCUSDT","action":"open_long","entry_type":"market","leverage":3,"position_size_usd":300,"stop_loss":66000,"take_profit":74000,"confidence":85,"reasoning":"open 2022 test"}]</decision>',
        latencyMs: 5,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    },
  });
  const origEmit = (open2022Trader as unknown as { emit: (l: 'info' | 'warn' | 'error', m: string) => void }).emit.bind(open2022Trader);
  (open2022Trader as unknown as { emit: (l: 'info' | 'warn' | 'error', m: string) => void }).emit = (l, m) => {
    open2022Logs.push({ level: l, msg: m });
    origEmit(l, m);
  };
  await open2022Trader.runOnce();
  assert.equal(
    open2022Logs.some((l) => l.level === 'error' && l.msg.includes('本地找不到对应的持仓记录')),
    false,
    '-2022 已通过 bookVanishedPosition 干净结清后不得误报 error',
  );
  assert.equal(positionStore.open(traderId).length, 0);
});

test('★★★ 分层再入冷却（进取档 profitReentryCooldownMinutes=20 / 止损冷却 60）：盈利出场与亏损出场解耦且旧成交 fail-closed', async () => {
  getDb().run('DELETE FROM trade_events; DELETE FROM trades; DELETE FROM orders; DELETE FROM positions;');
  const strat = strategyStore.get(strategyId)!;
  strategyStore.update(strategyId, {
    config: {
      ...strat.config,
      managedRiskProfile: 'aggressive',
      riskControl: {
        ...strat.config.riskControl,
        maxPositions: 6,
        btcEthMaxLeverage: 30,
        altcoinMaxLeverage: 15,
      },
      throttle: {
        ...strat.config.throttle,
        reentryCooldownMinutes: 60,
      },
    },
  });

  const nowMs = Date.now();
  const min25Ago = new Date(nowMs - 25 * 60_000).toISOString();
  const min10Ago = new Date(nowMs - 10 * 60_000).toISOString();
  const hr3Ago = new Date(nowMs - 180 * 60_000).toISOString();
  const openedAgo = new Date(nowMs - 200 * 60_000).toISOString();

  const seedExit = (sym: string, closedAt: string, closeReason: string, netPnl: number, eventAt = closedAt) => {
    getDb().run(
      `INSERT INTO trades (trader_id, symbol, side, quantity, entry_price, exit_price, leverage, pnl, pnl_percent, fee, close_reason, opened_at, closed_at, hold_minutes, entry_fee, funding_fee, net_pnl, source)
       VALUES (?, ?, 'long', 1, 100, ?, 5, ?, 1, 0, ?, ?, ?, 10, 0, 0, ?, 'bot')`,
      traderId,
      sym,
      netPnl >= 0 ? 105 : 95,
      netPnl,
      closeReason,
      openedAgo,
      closedAt,
      netPnl,
    );
    getDb().run(
      "INSERT INTO trade_events (trader_id, symbol, kind, created_at) VALUES (?, ?, 'exit', ?)",
      traderId,
      sym,
      eventAt,
    );
  };

  // 1) take_profit 盈利出场 25m 前 → 进取档 20m 冷却已过期，应放行
  seedExit('TPWINUSDT', min25Ago, 'take_profit', 12);
  // 2) stop_loss 锁盈出场 10m 前 → 仍在 20m 盈利冷却期内，应拦截并提示 20 分钟
  seedExit('SLWINUSDT', min10Ago, 'stop_loss', 4);
  // 3) manual_partial 盈利出场 25m 前 → 20m 已过期，应放行
  seedExit('MPWINUSDT', min25Ago, 'manual_partial', 6);
  // 4) stop_loss 亏损出场 25m 前 → 仍在 60m 止损冷却期内，应拦截并提示 60 分钟
  seedExit('SLLOSEUSDT', min25Ago, 'stop_loss', -8);
  // 5) model_decision 盈利出场 25m 前 → 非白名单盈利出场原因，严守 60m
  seedExit('MDWINUSDT', min25Ago, 'model_decision', 5);
  // 6) 陈旧盈利成交（3h 前）但存在 25m 前新 exit 事件 → fail-closed 严守 60m
  seedExit('STALEUSDT', hr3Ago, 'take_profit', 15, min25Ago);

  const trader = buildTrader(new BatchBrokerMock(), {
    async complete() {
      return { text: '<decision>[]</decision>', latencyMs: 5, usage: { promptTokens: 1, completionTokens: 1 } };
    },
  });
  const activeCooldownMinutes = (trader as unknown as {
    activeCooldownMinutes: (symbol: string) => number | null;
  }).activeCooldownMinutes.bind(trader);

  assert.equal(activeCooldownMinutes('TPWINUSDT'), null, 'take_profit 盈利出场 25m 后应解除 20m 冷却');
  assert.equal(activeCooldownMinutes('SLWINUSDT'), 20, '锁盈 stop_loss 10m 前应走 20m 盈利冷却');
  assert.equal(activeCooldownMinutes('MPWINUSDT'), null, 'manual_partial 盈利出场 25m 后应解除 20m 冷却');
  assert.equal(activeCooldownMinutes('SLLOSEUSDT'), 60, '亏损 stop_loss 25m 前仍须严守 60m 冷却');
  assert.equal(activeCooldownMinutes('MDWINUSDT'), 60, 'model_decision 盈利出场仍须严守 60m 冷却');
  assert.equal(activeCooldownMinutes('STALEUSDT'), 60, '旧盈利成交配新 exit 事件须 fail-closed 回退 60m');

  // 清理恢复
  getDb().run('DELETE FROM trade_events; DELETE FROM trades;');
  strategyStore.update(strategyId, { config: strat.config });
});
