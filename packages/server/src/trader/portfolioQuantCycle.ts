/**
 * AutoQuant V4 双引擎全天候组合量化执行周期（`packages/server/src/trader/portfolioQuantCycle.ts`）
 *
 * 与 `aiNativeCycle.ts` 保持同等隔离纪律：
 *   - 零 LLM、零 Token、零 AI500 15m 追涨依赖；
 *   - 严格两段式执行：先平仓 & 减仓（含反手先平，释放保证金与槽位）→ 再过 `RiskEngine` 执行加仓 & 新开；
 *   - 全程复用 `AutoTrader` 经实盘验证的 `executeClose` / `executeReduce` / `executeAdd` / `executeOpen`、
 *     交易所侧 Algo 硬止损、64 位单号保真、账本入账与对账闭环，绝不另造第二套下单路径。
 */

import {
  DEFAULT_MANAGED_RISK_PROFILE,
  isCloseAction,
  isMajorSymbol,
  isOpenAction,
  isResizeAction,
  normalizeSymbol,
  portfolioQuantProfileFor,
  type CloseReason,
  type Decision,
  type ExecutionLogEntry,
  type Kline,
  type MarketSnapshot,
  type PositionView,
  type StrategyConfig,
  type Trader,
  type TraderStatus,
} from '@aq/shared';

import type { AccountState } from '../binance/account.js';
import type { ExchangePosition } from '../binance/broker.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { BinancePremiumIndex } from '../binance/types.js';
import type { MarketPort } from '../market/port.js';
import { checkCircuitBreakers, type RiskEngine } from '../risk/engine.js';
import {
  positions as positionStore,
  trades as tradeStore,
} from '../store/repositories.js';
import {
  buildV4RebalancePlan,
  computeCarrySleeveWeights,
  computeTrendSleeveWeights,
  readV4PortfolioState,
  recordToWeightMap,
  selectV4Universe,
  V4_CARRY_FUNDING_WINDOW_MS,
  weightMapToRecord,
  writeV4PortfolioState,
  type FundingPoint,
} from '../v4/index.js';
import type { BrokerPort } from './brokerPort.js';
import type { CycleFailurePhase } from './cycleFailures.js';

type PositionRow = ReturnType<typeof positionStore.open>[number];

interface CycleProgress {
  systemPrompt: string;
  userPrompt: string;
  cotTrace: string;
  rawResponse: string;
  decisions: Decision[];
  candidateSymbols: string[];
  executionLog: ExecutionLogEntry[];
  aiLatencyMs: number;
  error: string | null;
}

export interface PortfolioQuantCycleContext {
  trader: Trader;
  isDryRun: boolean;
  status: TraderStatus;
  market: MarketPort;
  broker: BrokerPort;
  registry: SymbolRegistry;
  risk: RiskEngine;
  positionModeBlocked: string | null;
  setPositionModeBlocked(reason: string | null): void;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  withExchangeWriteLock<T>(work: () => Promise<T>): Promise<T>;
  effectivePositions(symbol?: string): Promise<ExchangePosition[]>;
  toPositionView(row: PositionRow, snapshots: Map<string, MarketSnapshot>): PositionView;
  resolveCircuitBreakerHighWater(config: StrategyConfig, account: AccountState): Promise<number>;
  exchangeMaxLeverageOf(symbol: string): number | null;
  reconcilePositions(livePositions: ExchangePosition[]): Promise<void>;
  recordEquity(account: AccountState, livePositions: ExchangePosition[]): Promise<void>;
  executeClose(decision: Decision, reason: CloseReason): Promise<ExecutionLogEntry>;
  executeAdd(decision: Decision): Promise<ExecutionLogEntry>;
  executeReduce(decision: Decision): Promise<ExecutionLogEntry>;
  executeOpen(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    availableBalance: number,
  ): Promise<ExecutionLogEntry>;
}

/** 跨多台 V4 机器人共享的 4h K 线与 7d 资金费历史短期缓存（20 分钟 TTL + 并发单飞去重，多机整点醒来只发 1 份请求）。 */
const V4_DATA_CACHE_TTL_MS = 20 * 60_000;
const V4_SNAPSHOT_CACHE_TTL_MS = 30_000;
const v4Klines4hCache = new Map<string, { value: Kline[]; expiresAtMs: number }>();
const v4Funding7dCache = new Map<string, { value: FundingPoint[]; expiresAtMs: number }>();
const v4Klines4hInFlight = new Map<string, Promise<Kline[]>>();
const v4Funding7dInFlight = new Map<string, Promise<FundingPoint[]>>();

let v4Ticker24hCache: { value: Awaited<ReturnType<MarketPort['ticker24h']>>; expiresAtMs: number } | null = null;
let v4Ticker24hInFlight: Promise<Awaited<ReturnType<MarketPort['ticker24h']>>> | null = null;
let v4PremiumIndexCache: { value: BinancePremiumIndex[]; expiresAtMs: number } | null = null;
let v4PremiumIndexInFlight: Promise<BinancePremiumIndex[]> | null = null;

type FundingHistoryCapableMarket = MarketPort & {
  fundingRateHistory?: (
    symbol: string,
    startTime: number,
    endTime: number,
    limit?: number,
  ) => Promise<Array<{ fundingTime: number; fundingRate: number }>>;
};

async function fetchTicker24hShared(market: MarketPort, nowMs: number) {
  if (process.env.NODE_TEST_CONTEXT) return market.ticker24h().catch(() => []);
  if (v4Ticker24hCache && v4Ticker24hCache.expiresAtMs > nowMs && v4Ticker24hCache.value.length > 0) {
    return v4Ticker24hCache.value;
  }
  if (v4Ticker24hInFlight) return v4Ticker24hInFlight;
  const req = market
    .ticker24h()
    .then((rows) => {
      if (rows.length > 0) {
        v4Ticker24hCache = { value: rows, expiresAtMs: Date.now() + V4_SNAPSHOT_CACHE_TTL_MS };
      }
      return rows;
    })
    .catch(() => [])
    .finally(() => {
      v4Ticker24hInFlight = null;
    });
  v4Ticker24hInFlight = req;
  return req;
}

async function fetchPremiumIndexShared(market: MarketPort, nowMs: number): Promise<BinancePremiumIndex[]> {
  if (process.env.NODE_TEST_CONTEXT) return market.premiumIndex().catch(() => []);
  if (v4PremiumIndexCache && v4PremiumIndexCache.expiresAtMs > nowMs && v4PremiumIndexCache.value.length > 0) {
    return v4PremiumIndexCache.value;
  }
  if (v4PremiumIndexInFlight) return v4PremiumIndexInFlight;
  const req = market
    .premiumIndex()
    .then((rows) => {
      if (rows.length > 0) {
        v4PremiumIndexCache = { value: rows, expiresAtMs: Date.now() + V4_SNAPSHOT_CACHE_TTL_MS };
      }
      return rows;
    })
    .catch(() => [])
    .finally(() => {
      v4PremiumIndexInFlight = null;
    });
  v4PremiumIndexInFlight = req;
  return req;
}

async function fetch4hKlinesCached(market: MarketPort, symbol: string, nowMs: number): Promise<Kline[]> {
  const hit = v4Klines4hCache.get(symbol);
  if (hit && hit.expiresAtMs > nowMs && hit.value.length >= 120) {
    return hit.value;
  }
  const inflight = v4Klines4hInFlight.get(symbol);
  if (inflight) return inflight;
  const req = market
    .fetchClosedKlines(symbol, '4h', 390)
    .then((bars) => {
      if (bars.length > 0) {
        v4Klines4hCache.set(symbol, { value: bars, expiresAtMs: Date.now() + V4_DATA_CACHE_TTL_MS });
      }
      return bars;
    })
    .finally(() => {
      v4Klines4hInFlight.delete(symbol);
    });
  v4Klines4hInFlight.set(symbol, req);
  return req;
}

async function fetch7dFundingCached(
  market: MarketPort,
  symbol: string,
  nowMs: number,
): Promise<FundingPoint[]> {
  const hit = v4Funding7dCache.get(symbol);
  if (hit && hit.expiresAtMs > nowMs) {
    return hit.value;
  }
  const inflight = v4Funding7dInFlight.get(symbol);
  if (inflight) return inflight;
  const capable = market as FundingHistoryCapableMarket;
  if (typeof capable.fundingRateHistory !== 'function') return [];
  const startTime = nowMs - V4_CARRY_FUNDING_WINDOW_MS - 12 * 3_600_000;
  const req = capable
    .fundingRateHistory(symbol, startTime, nowMs, 200)
    .then((rows) => {
      v4Funding7dCache.set(symbol, { value: rows, expiresAtMs: Date.now() + V4_DATA_CACHE_TTL_MS });
      return rows;
    })
    .finally(() => {
      v4Funding7dInFlight.delete(symbol);
    });
  v4Funding7dInFlight.set(symbol, req);
  return req;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      out[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return out;
}

function isHedgeModeError(message: string): boolean {
  return message.includes('-4061') || /position side does not match/i.test(message);
}

/**
 * 收集某引擎自上次换仓以来已经触发灾难硬止损（或强平）且当前已空仓的标的。
 * 用于在同一换仓周期内剔除缓存目标权重，杜绝 24h 趋势换仓 / 热切档位时对已止损标的"接飞刀"重新开仓。
 */
function collectStoppedSymbolsSince(
  recentTrades: ReadonlyArray<{ symbol: string; closeReason: string; closedAt: string }>,
  sinceMs: number,
  heldSet: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  if (!(sinceMs > 0)) return out;
  for (const t of recentTrades) {
    if (t.closeReason !== 'stop_loss' && t.closeReason !== 'liquidation') continue;
    const closedMs = Date.parse(t.closedAt);
    if (!Number.isFinite(closedMs) || closedMs <= sinceMs) continue;
    const sym = normalizeSymbol(t.symbol);
    if (!sym || heldSet.has(sym)) continue;
    out.add(sym);
  }
  return out;
}

function buildMinimalSnapshot(
  symbol: string,
  price: number,
  quoteVolume24h: number,
  fundingRate: number | null,
  klines4h?: readonly Kline[],
): MarketSnapshot {
  const high24h = klines4h && klines4h.length > 0 ? Math.max(...klines4h.slice(-6).map((k) => k.high)) : price;
  const low24h = klines4h && klines4h.length > 0 ? Math.min(...klines4h.slice(-6).map((k) => k.low)) : price;
  return {
    symbol,
    sources: ['v4_portfolio'],
    price,
    quoteVolume24h,
    priceChangePercent24h: 0,
    high24h,
    low24h,
    primary: {
      timeframe: '4h',
      klines: [],
      closes: [price],
      volumes: [0],
      ema: {},
      rsi: {},
      atr: {},
      macd: null,
    },
    isMajor: isMajorSymbol(symbol),
    timeframes: [],
    derivatives: {
      openInterest: null,
      openInterestUsd: null,
      openInterestAvg: null,
      openInterestChangePercent: {},
      fundingRate,
      nextFundingTime: null,
      markPrice: price,
      indexPrice: price,
    },
    quant: null,
  };
}

/**
 * 执行一轮 V4 双引擎全天候组合量化决策与调仓。
 */
export async function runPortfolioQuantCycleForTrader(
  ctx: PortfolioQuantCycleContext,
  input: {
    cycleNumber: number;
    config: StrategyConfig;
    account: AccountState;
    highWater: number;
    dailyRealizedPnl: number;
    livePositions: ExchangePosition[];
    localPositions: PositionRow[];
    entriesLastHour: number;
    progress: CycleProgress;
    state: { phase: CycleFailurePhase };
  },
): Promise<string> {
  const startedAt = Date.now();
  const {
    cycleNumber,
    config,
    account,
    highWater,
    dailyRealizedPnl,
    localPositions,
    entriesLastHour,
    progress,
    state,
  } = input;
  const traderId = ctx.trader.id;
  const nowMs = Date.now();
  const profileSpec = portfolioQuantProfileFor(
    config.managedRiskProfile ?? DEFAULT_MANAGED_RISK_PROFILE,
  );

  /* --- 0. 先判是否处于非换仓 4h 中间周期（零 REST 权重静默巡检） --- */
  const persisted = readV4PortfolioState(traderId);
  const heldSet = new Set(localPositions.map((p) => normalizeSymbol(p.symbol) ?? p.symbol));
  const recentTrades = tradeStore.list(traderId, 120);
  const trendIntervalMs = profileSpec.trendRebalanceHours * 3_600_000;
  const carryIntervalMs = profileSpec.carryRebalanceHours * 3_600_000;
  const jitterMs = 10 * 60_000;
  const needTrendRefresh =
    persisted.lastTrendRebalanceMs <= 0 ||
    nowMs - persisted.lastTrendRebalanceMs >= trendIntervalMs - jitterMs;
  const needCarryRefresh =
    persisted.lastCarryRebalanceMs <= 0 ||
    nowMs - persisted.lastCarryRebalanceMs >= carryIntervalMs - jitterMs;
  const profileChangedEarly =
    persisted.lastAppliedProfile !== null && persisted.lastAppliedProfile !== profileSpec.id;

  const stoppedSinceTrend = collectStoppedSymbolsSince(
    recentTrades,
    persisted.lastTrendRebalanceMs,
    heldSet,
  );
  const stoppedSinceCarry = collectStoppedSymbolsSince(
    recentTrades,
    persisted.lastCarryRebalanceMs,
    heldSet,
  );

  if (!needTrendRefresh && !needCarryRefresh && !profileChangedEarly) {
    // 静默巡检期零 REST 权重：顺手从持久化缓存剔除本周期已触发硬止损的标的，确保面板与后续 24h 换仓完全一致
    const patrolTrendWeights = recordToWeightMap(persisted.cachedTrendWeights);
    const patrolCarryWeights = recordToWeightMap(persisted.cachedCarryWeights);
    const patrolPruned: string[] = [];
    for (const sym of stoppedSinceTrend) {
      if (patrolTrendWeights.delete(sym)) patrolPruned.push(sym);
    }
    for (const sym of stoppedSinceCarry) {
      if (patrolCarryWeights.delete(sym)) patrolPruned.push(sym);
    }
    const patrolHeldLongs = persisted.heldCarryLongs.filter(
      (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
    );
    const patrolHeldShorts = persisted.heldCarryShorts.filter(
      (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
    );
    const patrolHysteresisChanged =
      patrolHeldLongs.length !== persisted.heldCarryLongs.length ||
      patrolHeldShorts.length !== persisted.heldCarryShorts.length;
    if (patrolPruned.length > 0 || patrolHysteresisChanged) {
      writeV4PortfolioState(traderId, {
        ...persisted,
        heldCarryLongs: patrolHeldLongs,
        heldCarryShorts: patrolHeldShorts,
        cachedTrendWeights: weightMapToRecord(patrolTrendWeights),
        cachedCarryWeights: weightMapToRecord(patrolCarryWeights),
        lastUpdatedAt: new Date(nowMs).toISOString(),
      });
      if (patrolPruned.length > 0) {
        const uniq = [...new Set(patrolPruned)];
        ctx.emit(
          'info',
          `[V4] 巡检同步剔除本周期已触发硬止损的缓存标的（${uniq.join('、')}），本换仓周期内不再接回`,
        );
      }
    }

    const nextTrendHours = Math.max(
      0,
      (persisted.lastTrendRebalanceMs + trendIntervalMs - nowMs) / 3_600_000,
    );
    const nextCarryHours = Math.max(
      0,
      (persisted.lastCarryRebalanceMs + carryIntervalMs - nowMs) / 3_600_000,
    );
    const holdDecisions: Decision[] = localPositions.map((row) => ({
      symbol: row.symbol,
      action: 'hold',
      positionSizeUsd: 0,
      leverage: row.leverage,
      stopLoss: row.stop_loss,
      takeProfit: null,
      confidence: 80,
      riskUsd: 0,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: null,
      setupScoreBasis: 'V4_PATROL',
      adjustments: [],
      reasoning: `V4 静默巡检期（距下次趋势 24h 调仓约 ${nextTrendHours.toFixed(1)}h / 资金费 72h 调仓约 ${nextCarryHours.toFixed(1)}h），保持当前持仓与交易所硬止损不动。`,
    }));

    progress.systemPrompt = `AutoQuant V4 自研双引擎组合量化（${profileSpec.label} · 零 LLM）`;
    progress.userPrompt = `4h 中间巡检周期：未到 24h 趋势或 72h 资金费换仓点，零行情 REST 请求，仅核对净值与交易所保护单。`;
    progress.cotTrace =
      `【AutoQuant V4 组合量化 #${cycleNumber} · 静默巡检】\n` +
      `档位：${profileSpec.label}（总杠杆 ≤${profileSpec.maxGrossLeverage}x） · 当前净值：$${account.equity.toFixed(2)} · 活跃持仓：${localPositions.length} 个\n` +
      `距下次 24h 趋势调仓：约 ${nextTrendHours.toFixed(1)} 小时 · 距下次 72h 资金费换仓：约 ${nextCarryHours.toFixed(1)} 小时\n` +
      `说明：中间 4h 周期不重新拉取全市场行情、不发调仓单，防止灾难硬止损触发后过早接回下跌标的并节省 REST 权重。`;
    progress.rawResponse = JSON.stringify({
      mode: 'portfolio_quant',
      profile: profileSpec.id,
      patrolOnly: true,
      nextTrendHours: Number(nextTrendHours.toFixed(2)),
      nextCarryHours: Number(nextCarryHours.toFixed(2)),
      openPositions: localPositions.length,
    });
    progress.decisions = holdDecisions;
    progress.candidateSymbols = localPositions.map((p) => p.symbol);
    progress.executionLog = [];
    progress.aiLatencyMs = Date.now() - startedAt;

    const endAccount = await ctx.broker.getAccountState();
    const endPositions = await ctx.effectivePositions();
    await ctx.recordEquity(endAccount, endPositions);

    const patrolMsg =
      `[V4组合量化 #${cycleNumber}] 静默巡检（持仓 ${localPositions.length} 个，距趋势换仓 ${nextTrendHours.toFixed(1)}h / 资金费换仓 ${nextCarryHours.toFixed(1)}h）`;
    ctx.emit('info', patrolMsg);
    return patrolMsg;
  }

  /* --- 1. 读取全市场 24h 行情与当前资金费（跨多台 V4 共享 30s 单飞缓存），构建统一流动性宇宙 --- */
  state.phase = 'market';
  const [tickers, premiums] = await Promise.all([
    fetchTicker24hShared(ctx.market, nowMs),
    fetchPremiumIndexShared(ctx.market, nowMs),
  ]);

  const premiumBySym = new Map<string, BinancePremiumIndex>();
  for (const p of premiums) {
    const sym = normalizeSymbol(p.symbol);
    if (sym) premiumBySym.set(sym, p);
  }

  const priceBySym = new Map<string, number>();
  const qvolBySym = new Map<string, number>();
  const fundingFallbackBySym = new Map<string, number | null>();
  const universeCandidates: Array<{
    symbol: string;
    price: number;
    avgDailyDollarVolUsd: number;
    minNotionalUsd: number;
    status?: string;
  }> = [];

  const safeMinNotionalOf = (sym: string): number => {
    const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
    if (!info) return 10;
    try {
      return ctx.registry.minNotional(sym);
    } catch {
      return 10;
    }
  };

  for (const t of tickers) {
    const sym = normalizeSymbol(t.symbol);
    if (!sym) continue;
    const price = Number(t.lastPrice);
    const quoteVol = Number(t.quoteVolume);
    if (!Number.isFinite(price) || price <= 0) continue;
    const prem = premiumBySym.get(sym);
    const markPrice = prem && Number.isFinite(Number(prem.markPrice)) && Number(prem.markPrice) > 0
      ? Number(prem.markPrice)
      : price;
    const fRate =
      prem && Number.isFinite(Number(prem.lastFundingRate)) ? Number(prem.lastFundingRate) : null;
    priceBySym.set(sym, markPrice);
    qvolBySym.set(sym, Number.isFinite(quoteVol) ? quoteVol : 0);
    fundingFallbackBySym.set(sym, fRate);

    // 只纳入 SymbolRegistry 已登记的可交易 USDT 永续合约，自动跳过交割合约/股票代币/下架标的
    const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
    if (!info || info.status !== 'TRADING') continue;
    if (
      typeof info.deliveryDate === 'number' &&
      info.deliveryDate > 0 &&
      info.deliveryDate - nowMs < 7 * 24 * 3_600_000
    ) {
      continue;
    }
    universeCandidates.push({
      symbol: sym,
      price: markPrice,
      avgDailyDollarVolUsd: Number.isFinite(quoteVol) ? quoteVol : 0,
      minNotionalUsd: safeMinNotionalOf(sym),
      status: info.status,
    });
  }

  const universe = selectV4Universe({
    candidates: universeCandidates,
    equityUsd: account.equity,
    minDailyDollarVolUsd: profileSpec.minDailyDollarVolUsd,
    heldSymbols: heldSet,
  });

  /* --- 2. 按需拉取 4h K 线与 7d 资金费历史（带 20m 缓存 + 并发单飞去重） --- */
  const symbolsNeedingKlines = new Set<string>();
  if (needTrendRefresh) {
    for (const sym of universe.trendSymbols) symbolsNeedingKlines.add(sym);
  }
  if (needCarryRefresh) {
    for (const sym of universe.carrySymbols) symbolsNeedingKlines.add(sym);
  }

  const klines4hBySym = new Map<string, Kline[]>();
  const funding7dBySym = new Map<string, FundingPoint[]>();

  if (symbolsNeedingKlines.size > 0) {
    const klineSyms = [...symbolsNeedingKlines];
    await mapWithConcurrency(klineSyms, 4, async (sym) => {
      try {
        const bars = await fetch4hKlinesCached(ctx.market, sym, nowMs);
        if (bars.length > 0) klines4hBySym.set(sym, bars);
      } catch (err) {
        ctx.emit('warn', `[V4] 拉取 ${sym} 4h K线失败：${(err as Error).message}`);
      }
    });
  }

  if (needCarryRefresh && universe.carrySymbols.length > 0) {
    await mapWithConcurrency(universe.carrySymbols, 4, async (sym) => {
      try {
        const rows = await fetch7dFundingCached(ctx.market, sym, nowMs);
        funding7dBySym.set(sym, rows);
      } catch (err) {
        ctx.emit('warn', `[V4] 拉取 ${sym} 7d 资金费历史失败：${(err as Error).message}`);
      }
    });
  }

  /* --- 3. 纯函数计算双引擎目标权重 --- */
  let trendWeights = recordToWeightMap(persisted.cachedTrendWeights);
  let carryWeights = recordToWeightMap(persisted.cachedCarryWeights);
  let nextHeldLongs = persisted.heldCarryLongs;
  let nextHeldShorts = persisted.heldCarryShorts;
  let nextTrendMs = persisted.lastTrendRebalanceMs;
  let nextCarryMs = persisted.lastCarryRebalanceMs;
  let trendRefreshed = false;
  let carryRefreshed = false;

  if (needTrendRefresh && universe.trendSymbols.length > 0) {
    const trendInputs = universe.trendSymbols
      .map((sym) => ({ symbol: sym, klines4h: klines4hBySym.get(sym) ?? [] }))
      .filter((x) => x.klines4h.length >= 180);
    if (trendInputs.length > 0) {
      const res = computeTrendSleeveWeights({ items: trendInputs });
      trendWeights = res.weights;
      nextTrendMs = nowMs;
      trendRefreshed = true;
    }
  }

  if (needCarryRefresh && universe.carrySymbols.length > 0) {
    const carryInputs = universe.carrySymbols
      .map((sym) => ({
        symbol: sym,
        klines4h: klines4hBySym.get(sym) ?? [],
        fundingHistory: funding7dBySym.get(sym) ?? [],
        fallbackFundingRate: fundingFallbackBySym.get(sym) ?? null,
      }))
      .filter((x) => x.klines4h.length >= 61);
    if (carryInputs.length >= universe.capitalTier.carryK * 2 + 2) {
      const res = computeCarrySleeveWeights({
        items: carryInputs,
        nowMs,
        k: universe.capitalTier.carryK,
        holdRank: universe.capitalTier.carryHoldRank,
        prevHeldLongs: persisted.heldCarryLongs.filter(
          (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
        ),
        prevHeldShorts: persisted.heldCarryShorts.filter(
          (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
        ),
      });
      if (res.weights.size > 0) {
        carryWeights = res.weights;
        nextHeldLongs = res.heldLongs;
        nextHeldShorts = res.heldShorts;
        nextCarryMs = nowMs;
        carryRefreshed = true;
      }
    }
  }

  // 防同周期止损后"接飞刀"：未刷新的缓存引擎中，凡在本周期内已触发灾难硬止损/强平的标的强制剔除，
  // 禁止在另一引擎换仓（如 24h 趋势刷新）或热切风险档位时被旧缓存权重重新开仓。
  const prunedStopped: string[] = [];
  if (!trendRefreshed) {
    for (const sym of stoppedSinceTrend) {
      if (trendWeights.delete(sym)) prunedStopped.push(sym);
    }
  }
  if (!carryRefreshed) {
    for (const sym of stoppedSinceCarry) {
      if (carryWeights.delete(sym)) prunedStopped.push(sym);
    }
    nextHeldLongs = nextHeldLongs.filter((s) => !stoppedSinceCarry.has(normalizeSymbol(s)));
    nextHeldShorts = nextHeldShorts.filter((s) => !stoppedSinceCarry.has(normalizeSymbol(s)));
  }
  const hysteresisPruned =
    !carryRefreshed &&
    (nextHeldLongs.length !== persisted.heldCarryLongs.length ||
      nextHeldShorts.length !== persisted.heldCarryShorts.length);
  if (prunedStopped.length > 0) {
    const uniq = [...new Set(prunedStopped)];
    ctx.emit(
      'info',
      `[V4] 已剔除同周期硬止损标的（${uniq.join('、')}），禁止在跨引擎换仓时重新接回`,
    );
  }

  // 剔除当前账户体量不再支持的最小下单额超标币种（如资金回撤到 <225U 时不再尝试新开 BTC）
  const skippedSet = new Set(universe.skippedByMinNotional);
  for (const sym of skippedSet) {
    if (!heldSet.has(sym)) {
      trendWeights.delete(sym);
      carryWeights.delete(sym);
    }
  }

  const profileChanged =
    persisted.lastAppliedProfile !== null && persisted.lastAppliedProfile !== profileSpec.id;
  const shouldExecuteRebalance = trendRefreshed || carryRefreshed || profileChanged;

  // 持久化最新双引擎权重、生效档位与迟滞名单
  if (
    trendRefreshed ||
    carryRefreshed ||
    profileChanged ||
    persisted.lastAppliedProfile === null ||
    prunedStopped.length > 0 ||
    hysteresisPruned
  ) {
    writeV4PortfolioState(traderId, {
      version: 1,
      lastTrendRebalanceMs: nextTrendMs,
      lastCarryRebalanceMs: nextCarryMs,
      lastAppliedProfile: profileSpec.id,
      heldCarryLongs: nextHeldLongs,
      heldCarryShorts: nextHeldShorts,
      cachedTrendWeights: weightMapToRecord(trendWeights),
      cachedCarryWeights: weightMapToRecord(carryWeights),
      lastUpdatedAt: new Date(nowMs).toISOString(),
    });
  }

  /* --- 4. 非换仓 4h 中间周期：静默巡检（避免灾难硬止损触发后 4h 内盲目接飞刀与无意义换手） --- */
  if (!shouldExecuteRebalance) {
    const nextTrendHours = Math.max(
      0,
      (nextTrendMs + trendIntervalMs - nowMs) / 3_600_000,
    );
    const nextCarryHours = Math.max(
      0,
      (nextCarryMs + carryIntervalMs - nowMs) / 3_600_000,
    );
    const holdDecisions: Decision[] = localPositions.map((row) => ({
      symbol: row.symbol,
      action: 'hold',
      positionSizeUsd: 0,
      leverage: row.leverage,
      stopLoss: row.stop_loss,
      takeProfit: null,
      confidence: 80,
      riskUsd: 0,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: null,
      setupScoreBasis: 'V4_PATROL',
      adjustments: [],
      reasoning: `V4 静默巡检期（距下次趋势 24h 调仓约 ${nextTrendHours.toFixed(1)}h / 资金费 72h 调仓约 ${nextCarryHours.toFixed(1)}h），保持当前持仓与交易所硬止损不动。`,
    }));

    progress.systemPrompt = `AutoQuant V4 自研双引擎组合量化（${profileSpec.label} · 零 LLM · ${universe.capitalTier.tierLabel}）`;
    progress.userPrompt = `4h 中间巡检周期：未到 24h 趋势或 72h 资金费换仓点，仅核对净值与交易所保护单，不发调仓单。`;
    progress.cotTrace =
      `【AutoQuant V4 组合量化 #${cycleNumber} · 静默巡检】\n` +
      `档位：${profileSpec.label}（总杠杆 ≤${profileSpec.maxGrossLeverage}x） · 当前净值：$${account.equity.toFixed(2)} · 活跃持仓：${localPositions.length} 个\n` +
      `距下次 24h 趋势调仓：约 ${nextTrendHours.toFixed(1)} 小时 · 距下次 72h 资金费换仓：约 ${nextCarryHours.toFixed(1)} 小时\n` +
      `说明：中间 4h 周期不重新开平仓，防止灾难硬止损触发后过早接回下跌标的，并与 4 年历史回测频率 1:1 对齐。`;
    progress.rawResponse = JSON.stringify({
      mode: 'portfolio_quant',
      profile: profileSpec.id,
      patrolOnly: true,
      nextTrendHours: Number(nextTrendHours.toFixed(2)),
      nextCarryHours: Number(nextCarryHours.toFixed(2)),
      openPositions: localPositions.length,
    });
    progress.decisions = holdDecisions;
    progress.candidateSymbols = localPositions.map((p) => p.symbol);
    progress.executionLog = [];
    progress.aiLatencyMs = Date.now() - startedAt;

    const endAccount = await ctx.broker.getAccountState();
    const endPositions = await ctx.effectivePositions();
    await ctx.recordEquity(endAccount, endPositions);

    const patrolMsg =
      `[V4组合量化 #${cycleNumber}] 静默巡检（持仓 ${localPositions.length} 个，距趋势换仓 ${nextTrendHours.toFixed(1)}h / 资金费换仓 ${nextCarryHours.toFixed(1)}h）`;
    ctx.emit('info', patrolMsg);
    return patrolMsg;
  }

  /* --- 5. 组装行情快照并生成两段式净额调仓计划 --- */
  const snapshotBySymbol = new Map<string, MarketSnapshot>();
  const allRelevantSyms = new Set<string>([
    ...heldSet,
    ...trendWeights.keys(),
    ...carryWeights.keys(),
  ]);
  for (const sym of allRelevantSyms) {
    const px = priceBySym.get(sym);
    if (px && px > 0) {
      snapshotBySymbol.set(
        sym,
        buildMinimalSnapshot(
          sym,
          px,
          qvolBySym.get(sym) ?? 0,
          fundingFallbackBySym.get(sym) ?? null,
          klines4hBySym.get(sym),
        ),
      );
    }
  }

  const breakerInitial = checkCircuitBreakers(config, account.equity, {
    highWaterEquity: highWater,
    dailyRealizedPnl,
  });
  const allowRiskIncrease = !breakerInitial.blocked && ctx.status !== 'safe_mode';

  const openViews = localPositions.map((row) => ctx.toPositionView(row, snapshotBySymbol));
  const plan = buildV4RebalancePlan({
    cycleNumber,
    equityUsd: account.equity,
    profile: {
      profileId: profileSpec.id,
      label: profileSpec.label,
      maxGrossLeverage: profileSpec.maxGrossLeverage,
      ctaScale: profileSpec.ctaScale,
      carryScale: profileSpec.carryScale,
      maxSingleWeight: profileSpec.maxSingleWeight,
      catastropheStopPct: profileSpec.catastropheStopPct,
      defaultLeverage: profileSpec.defaultLeverage,
      maxLeverage: profileSpec.maxLeverage,
      deadbandRatio: profileSpec.deadbandRatio,
      minTradeDeltaUsd: profileSpec.minTradeDeltaUsd,
    },
    maxPositions: Math.min(config.riskControl.maxPositions, universe.capitalTier.maxPositions),
    trendWeights,
    carryWeights,
    openPositions: openViews,
    markPriceOf: (sym) => priceBySym.get(sym) ?? null,
    minNotionalOf: safeMinNotionalOf,
    exchangeMaxLeverageOf: (sym) => ctx.exchangeMaxLeverageOf(sym),
    allowRiskIncrease,
    trendRefreshed,
    carryRefreshed,
    skippedByMinNotional: universe.skippedByMinNotional,
  });

  const allDecisions: Decision[] = [
    ...plan.exitDecisions,
    ...plan.entryDecisions,
    ...plan.holdDecisions,
  ];
  progress.systemPrompt = `AutoQuant V4 自研双引擎组合量化（${profileSpec.label} · 零 LLM · ${universe.capitalTier.tierLabel}）`;
  progress.userPrompt =
    `可用池：资金费 ${universe.carrySymbols.length} 币（K=${universe.capitalTier.carryK}）/ 宏观趋势 ${universe.trendSymbols.length} 币（Top12主流）；` +
    `趋势引擎 ${trendRefreshed ? '已重算' : '复用缓存'}，资金费引擎 ${carryRefreshed ? '已重算' : '复用缓存'}。`;
  progress.cotTrace = plan.auditReport;
  progress.rawResponse = JSON.stringify({
    mode: 'portfolio_quant',
    profile: profileSpec.id,
    capitalTier: universe.capitalTier,
    summary: plan.summary,
    allocations: plan.allocations,
  });
  progress.decisions = allDecisions;
  progress.candidateSymbols = Array.from(allRelevantSyms).slice(0, 60);
  progress.aiLatencyMs = Date.now() - startedAt;

  /* --- 5. 两段式风控审查与执行（先平/减释放保证金与槽位，再加/开） --- */
  state.phase = 'execute';
  const executionLog: ExecutionLogEntry[] = [];
  let exitsTaken = 0;
  let entriesTaken = 0;
  let riskRejected = 0;

  const hasExecutable = plan.exitDecisions.length > 0 || plan.entryDecisions.length > 0;
  if (hasExecutable) {
    await ctx.withExchangeWriteLock(async () => {
      const readFreshState = async () => {
        const freshAccount = await ctx.broker.getAccountState();
        const freshLive = await ctx.effectivePositions();
        await ctx.reconcilePositions(freshLive);
        const freshLocal = positionStore.open(traderId);
        const freshPosMap = new Map<string, PositionView>();
        for (const row of freshLocal) {
          freshPosMap.set(row.symbol, ctx.toPositionView(row, snapshotBySymbol));
        }
        const freshHighWater = await ctx
          .resolveCircuitBreakerHighWater(config, freshAccount)
          .catch(() => highWater);
        const freshDailyPnl = tradeStore.realizedPnlToday(traderId);
        const freshBreaker = checkCircuitBreakers(config, freshAccount.equity, {
          highWaterEquity: freshHighWater,
          dailyRealizedPnl: freshDailyPnl,
        });
        return { freshAccount, freshLocal, freshPosMap, freshBreaker };
      };

      const runBatch = async (batch: readonly Decision[], entriesAlreadyTaken: number) => {
        if (batch.length === 0) return;
        const { freshAccount, freshLocal, freshPosMap, freshBreaker } = await readFreshState();

        const verdict = ctx.risk.review([...batch], {
          config,
          account: {
            equity: freshAccount.equity,
            availableBalance: freshAccount.availableBalance,
            marginUsed: freshAccount.marginUsed,
            positionCount: freshLocal.length,
          },
          positions: freshPosMap,
          snapshots: snapshotBySymbol,
          minNotionalOf: (sym: string) => ctx.registry.minNotional(sym),
          quantityFor: (sym: string, notionalUsd: number, price: number) =>
            ctx.registry.notionalToQuantity(sym, notionalUsd, price),
          quantityUpFor: (sym: string, qty: number) => ctx.registry.roundQuantityUp(sym, qty),
          entriesThisCycle: entriesAlreadyTaken,
          entriesLastHour: entriesLastHour + entriesAlreadyTaken,
          roundTripFeeRate: config.riskControl.fallbackRoundTripFeeRate,
          exchangeMaxLeverageOf: (sym: string) => ctx.exchangeMaxLeverageOf(sym),
          tickSizeOf: (sym: string) => ctx.registry.get(sym)?.tickSize ?? null,
          minLiquidationToStopMultiple: 2.0,
          // 组合多币分散时单币风险可低至 0.5% 权益，允许低于单币风控下限比例
          minRiskBudgetRatio: 0.05,
        });

        for (const r of verdict.rejected) {
          riskRejected += 1;
          executionLog.push({
            action: r.decision.action,
            symbol: r.decision.symbol,
            status: 'rejected',
            detail: r.reason,
          });
        }

        for (const decision of verdict.approved) {

          if (ctx.positionModeBlocked !== null) {
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: ctx.positionModeBlocked,
            });
            continue;
          }

          const riskIncreasing = isOpenAction(decision.action) || decision.action === 'add_to_position';
          if (riskIncreasing && (freshBreaker.blocked || ctx.status === 'safe_mode')) {
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: freshBreaker.blocked
                ? freshBreaker.reason
                : '当前处于安全模式，暂停新开与加仓。',
            });
            continue;
          }

          try {
            if (isCloseAction(decision.action)) {
              const outcome = await ctx.executeClose(decision, 'model_decision');
              executionLog.push(outcome);
              if (outcome.status === 'ok') exitsTaken += 1;
            } else if (isResizeAction(decision.action) && decision.action === 'reduce_position') {
              const outcome = await ctx.executeReduce(decision);
              executionLog.push(outcome);
              if (outcome.status === 'ok') exitsTaken += 1;
            } else if (decision.action === 'add_to_position') {
              const outcome = await ctx.executeAdd(decision);
              executionLog.push(outcome);
              if (outcome.status === 'ok') entriesTaken += 1;
            } else if (isOpenAction(decision.action)) {
              const normSym = normalizeSymbol(decision.symbol);
              const latestAcct = await ctx.broker.getAccountState();
              const outcome = await ctx.executeOpen(
                decision,
                snapshotBySymbol.get(normSym),
                latestAcct.availableBalance,
              );
              executionLog.push(outcome);
              if (outcome.status === 'ok') entriesTaken += 1;
            }
          } catch (error) {
            const detail = (error as Error).message;
            ctx.emit('error', `[V4] ${decision.action} ${decision.symbol} 执行失败：${detail}`);
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'failed',
              detail,
            });
            if (isHedgeModeError(detail) && ctx.positionModeBlocked === null) {
              ctx.setPositionModeBlocked(
                '账户当前是双向持仓模式（Hedge Mode），而本机器人只按单向持仓模式下单。',
              );
            }
          }
        }
      };

      // 第一批：全部清仓（含反手先平）与减仓
      await runBatch(plan.exitDecisions, 0);
      // 第二批：全部加仓与新开（含反手后新开），读取最新释放后的保证金与空槽
      await runBatch(plan.entryDecisions, 0);

      // 调仓收尾刷新账户与权益快照
      const endAccount = await ctx.broker.getAccountState();
      const endPositions = await ctx.effectivePositions();
      await ctx.recordEquity(endAccount, endPositions);
    });
  } else {
    const endAccount = await ctx.broker.getAccountState();
    const endPositions = await ctx.effectivePositions();
    await ctx.recordEquity(endAccount, endPositions);
  }

  progress.executionLog = executionLog;

  const summaryMsg =
    `[V4组合量化 #${cycleNumber}] 目标 ${plan.summary.targetCount} 币（总杠杆 ${plan.summary.grossLeverage.toFixed(2)}x，` +
    `净敞口 ${plan.summary.netExposure >= 0 ? '+' : ''}${(plan.summary.netExposure * 100).toFixed(1)}%）：` +
    `平/减 ${exitsTaken} · 开/加 ${entriesTaken} · 静默持仓 ${plan.summary.holdCount}` +
    (riskRejected > 0 ? ` · 风控拒单 ${riskRejected}` : '');
  ctx.emit('info', summaryMsg);
  return summaryMsg;
}
