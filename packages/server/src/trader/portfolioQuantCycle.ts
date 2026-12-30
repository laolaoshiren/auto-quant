/**
 * AutoQuant V5 四引擎分舱控波全天候机构组合量化执行周期（`packages/server/src/trader/portfolioQuantCycle.ts`）
 *
 * 与 `aiNativeCycle.ts` 保持同等隔离纪律：
 *   - 默认零 LLM、零 Token、零 AI500 15m 追涨依赖（可选 AI 投委协同默认关闭）；
 *   - 宇宙 2.0 两段式构建 + V5 小资金平权（30d 成熟度 + 7d 中位日均量 + 25% 全局门槛 + <$250U 中性池优筛）；
 *   - 四引擎净额合成（Carry 3.0 24h 重叠分批 + Trend 3.0 BTC 先验 + CSMOM 5d + 引擎 D 量价秩序流突破）
 *     + Dual-Pod 分舱控波 + 方向优先回撤制动 + 合并后危机反向 Beta 钳制；
 *   - 波动自适应灾难硬止损（16%–24%）+ 4× 安全逐仓杠杆 + P0 `safeAddStopPct` 零强平铁律；
 *   - Smart Execution 2.0 资金费冲击黑窗保护 + 两段式并发 Maker 批量执行（先平/减 35s → 再加/开 40s 保证金预留 + 0ms 单腿 SL）。
 */

import {
  inferPortfolioQuantProfile,
  isCloseAction,
  isMajorSymbol,
  isNonCryptoAsset,
  isOpenAction,
  isPortfolioAiAssistEnabled,
  isPortfolioEventDefenseEnabled,
  isResizeAction,
  isStableBaseAsset,
  normalizeSymbol,
  PORTFOLIO_QUANT_ENGINE_VERSION,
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
import { getSharedForceOrderStream } from '../radar/derivativesFlow.js';
import { getSharedEventRadar } from '../radar/eventRadar.js';
import { getSharedIntelHub, type IntelBriefResult } from '../radar/intelHub.js';
import { getSharedMarketStreams, type MarkPriceInfo } from '../radar/sharedMarketStreams.js';
import { checkCircuitBreakers, type RiskEngine } from '../risk/engine.js';
import {
  getTelegramNotifier,
  type V4RebalanceSummaryNotifyInput,
} from '../services/telegramNotifier.js';
import {
  exchanges,
  positions as positionStore,
  trades as tradeStore,
} from '../store/repositories.js';
import {
  buildV4RebalancePlan,
  clampAndApplyV4AiOverlay,
  computeCarrySleeveWeights,
  computeCsmomSleeveWeights,
  computeDailyVol4h,
  computeDualPodPortfolioRiskScaling,
  computeFlowAttnSleeveWeights,
  computeMedianDailyDollarVol,
  computeOpenAccruedFundingSync,
  computeTrendSleeveWeights,
  detectCriticalV4PatrolTrigger,
  evaluateV4AiOverlay,
  fetch4hKlinesShared,
  fetch7dFundingShared,
  fetchPremiumIndexShared,
  fetchTicker24hShared,
  mapWithConcurrency,
  normalizeV4ExchangeKey,
  readV4PortfolioState,
  recordToWeightMap,
  selectV4Universe,
  summarizeKlineStatsForAi,
  V4_CTA_MAJORS,
  V4_MIN_LISTING_AGE_MS,
  V4_MIN_LISTING_BARS_4H,
  warmOpenFundingHistory,
  weightMapToRecord,
  writeV4PortfolioState,
  type FundingPoint,
  type PersistedV4AiOverlaySnapshot,
  type PersistedV4DrawdownState,
  type PersistedV4ExecutionStats,
  type PersistedV4PortfolioState,
  type PersistedV4RegimeSnapshot,
  type V4AiCandidateBrief,
  type V4AiOverlayOutcome,
  type V4TargetAllocation,
  type V4UniverseCandidate,
} from '../v4/index.js';
import type { BrokerPort } from './brokerPort.js';
import type { CycleFailurePhase } from './cycleFailures.js';
import {
  V5_ENTRY_PATIENCE_MS,
  V5_EXIT_PATIENCE_MS,
  type SmartExecutionTelemetryEvent,
} from './smartExecution.js';
import type { DecisionModel } from './traderHelpers.js';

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
  promptTokens?: number | null;
  completionTokens?: number | null;
  cachedTokens?: number | null;
  reasoningTokens?: number | null;
  error: string | null;
}

export interface PortfolioQuantCycleContext {
  trader: Trader;
  isDryRun: boolean;
  status: TraderStatus;
  /** 可选绑定模型：仅当 `portfolioAiAssist.enabled === true` 时在换仓或高危事件避险时调用。 */
  model?: DecisionModel;
  /** 绑定模型展示名（用于落库快照与通知，缺省时回落 `'AI'`）。 */
  modelLabel?: string;
  market: MarketPort;
  broker: BrokerPort;
  registry: SymbolRegistry;
  risk: RiskEngine;
  /** 可选显式交易所键（`binance` / `gate`），缺省时按 `trader.exchangeAccountId` 自动推导。 */
  exchangeKey?: string;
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
  /** V5 Smart Execution 2.0 并发两段式批量执行入口（生产由 AutoTrader 注入；缺省时自动兼容回退至逐腿回调）。 */
  executeSmartBatch?: (input: {
    phase: 'exit' | 'entry';
    decisions: readonly Decision[];
    snapshots: Map<string, MarketSnapshot>;
    availableMarginUsd?: number;
    freshHighWater: number;
    config: StrategyConfig;
    patienceMs?: number;
  }) => Promise<Array<{ decision: Decision; outcome: ExecutionLogEntry }>>;
  /** 读取并清空本轮调仓期间记录的 Maker-First 智能执行单腿遥测。 */
  drainSmartExecutionEvents?: () => SmartExecutionTelemetryEvent[];
  /** 可选停机信号（接入 `AutoTrader.stopRequested`）：收到停机请求时在每条调仓腿开始前优雅中止。 */
  isStopping?: () => boolean;
  /** 可选单轮调仓累计 Maker 挂单耐心总预算（默认 90s）；超额后剩余非紧急腿切换市价直达。 */
  makerPatienceBudgetMs?: number;
}

/** 单轮 V4 多腿调仓累计 Maker 耐心上限（90s）：串行回退路径防 16–20 腿调仓把停机/守卫拖到 4–5 分钟。 */
export const V4_CYCLE_MAKER_PATIENCE_BUDGET_MS = 90_000;

/** V5 资金费冲击黑窗参数：8h 整点（00:00/08:00/16:00 UTC）前后 `[T-15s, T+20s]` 且 `|nextFundingRate| >= 5bp`。 */
const FUNDING_SETTLEMENT_INTERVAL_MS = 8 * 3_600_000;
const FUNDING_BLACKOUT_PRE_MS = 15_000;
const FUNDING_BLACKOUT_POST_MS = 20_000;
const FUNDING_SHOCK_RATE_THRESHOLD = 0.0005; // 5 bp

/**
 * 纯函数判定是否命中资金费结算冲击黑窗（`[T-15s, T+20s]` around 00:00/08:00/16:00 UTC 且存在 `|nextFundingRate| >= 5bp` 标的）。
 * 返回需要等待的毫秒数（最大 20,000ms）；未命中返回 0。
 */
export function computeFundingShockBlackoutDelayMs(
  nowMs: number,
  symbols: readonly string[],
  getMarkInfo: (symbol: string) => Pick<MarkPriceInfo, 'nextFundingRate'> | null = (sym) =>
    getSharedMarketStreams().getLiveMarkInfo(sym),
): { delayMs: number; shockSymbols: string[] } {
  if (!Number.isFinite(nowMs) || symbols.length === 0) {
    return { delayMs: 0, shockSymbols: [] };
  }
  const prevSettlement = Math.floor(nowMs / FUNDING_SETTLEMENT_INTERVAL_MS) * FUNDING_SETTLEMENT_INTERVAL_MS;
  const nextSettlement = prevSettlement + FUNDING_SETTLEMENT_INTERVAL_MS;
  const msSincePrev = nowMs - prevSettlement;
  const msUntilNext = nextSettlement - nowMs;

  let rawWaitMs = 0;
  if (msSincePrev >= 0 && msSincePrev < FUNDING_BLACKOUT_POST_MS) {
    rawWaitMs = FUNDING_BLACKOUT_POST_MS - msSincePrev;
  } else if (msUntilNext > 0 && msUntilNext <= FUNDING_BLACKOUT_PRE_MS) {
    rawWaitMs = msUntilNext + FUNDING_BLACKOUT_POST_MS;
  }
  if (!(rawWaitMs > 0)) return { delayMs: 0, shockSymbols: [] };

  const shockSymbols: string[] = [];
  for (const rawSym of symbols) {
    const sym = normalizeSymbol(rawSym);
    if (!sym) continue;
    const info = getMarkInfo(sym);
    if (info && Number.isFinite(info.nextFundingRate) && Math.abs(info.nextFundingRate) >= FUNDING_SHOCK_RATE_THRESHOLD) {
      shockSymbols.push(sym);
    }
  }
  if (shockSymbols.length === 0) return { delayMs: 0, shockSymbols: [] };
  return {
    delayMs: Math.min(FUNDING_BLACKOUT_POST_MS, Math.ceil(rawWaitMs)),
    shockSymbols,
  };
}

/** 按交易所隔离缓存最近一次看到的标的最新资金费率（0 REST 权重供 `/v4-state` 估算日收息）。 */
const latestFundingRatesByExchange = new Map<string, Map<string, number>>();

export function getCachedV4FundingRates(exchangeKey: string): ReadonlyMap<string, number> {
  return latestFundingRatesByExchange.get(normalizeV4ExchangeKey(exchangeKey)) ?? new Map();
}

const STAGE_A_PRESCREEN_TOP_N = 65;
const STAGE_A_VOL_FACTOR = 0.4;

function resolveExchangeKey(ctx: PortfolioQuantCycleContext): string {
  if (ctx.exchangeKey) return normalizeV4ExchangeKey(ctx.exchangeKey);
  if (ctx.trader.exchangeAccountId !== null && ctx.trader.exchangeAccountId !== undefined) {
    try {
      const acc = exchanges.get(ctx.trader.exchangeAccountId);
      if (acc?.exchange) return normalizeV4ExchangeKey(acc.exchange);
    } catch {
      /* 忽略只读查找失败，默认 binance */
    }
  }
  return 'binance';
}

function isHedgeModeError(message: string): boolean {
  return message.includes('-4061') || /position side does not match/i.test(message);
}

/**
 * 收集某引擎自上次换仓以来已经触发灾难硬止损（或强平）且当前已空仓的标的。
 * 用于在同一换仓周期内剔除缓存目标权重，杜绝跨引擎换仓 / 热切档位时对已止损标的"接飞刀"重新开仓。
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

function triggerNonBlockingOpenFundingWarm(
  ctx: PortfolioQuantCycleContext,
  exchangeKey: string,
  openRows: readonly PositionRow[],
  nowMs: number,
): void {
  if (!ctx.isDryRun || openRows.length === 0) return;
  let oldestOpenedAtMs = nowMs;
  const syms: string[] = [];
  for (const row of openRows) {
    syms.push(row.symbol);
    const ms = Date.parse(row.opened_at);
    if (Number.isFinite(ms) && ms > 0 && ms < oldestOpenedAtMs) oldestOpenedAtMs = ms;
  }
  void warmOpenFundingHistory({
    exchangeKey,
    market: ctx.market,
    symbols: syms,
    oldestOpenedAtMs,
    nowMs,
  }).catch(() => undefined);
}

function accumulateSmartExecutionStats(
  prev: PersistedV4ExecutionStats,
  events: readonly SmartExecutionTelemetryEvent[],
  nowMs: number,
): PersistedV4ExecutionStats {
  if (events.length === 0) return prev;
  let totalOrders = prev.totalOrders;
  let makerFills = prev.makerFills;
  let makerPartialFills = prev.makerPartialFills;
  let takerFallbacks = prev.takerFallbacks;
  let urgentMarketOrders = prev.urgentMarketOrders;
  let makerNotionalUsd = prev.makerNotionalUsd;
  let takerNotionalUsd = prev.takerNotionalUsd;
  let urgentMarketNotionalUsd = prev.urgentMarketNotionalUsd ?? 0;
  let estimatedFeeSavedUsd = prev.estimatedFeeSavedUsd;

  let batchMakerNotional = 0;
  let batchTotalNotional = 0;
  let batchMakerOrders = 0;
  let batchMakerEligible = 0;

  for (const ev of events) {
    totalOrders += 1;
    const mNotional =
      Number.isFinite(ev.makerNotionalUsd) && ev.makerNotionalUsd > 0 ? ev.makerNotionalUsd : 0;
    const tNotional =
      Number.isFinite(ev.takerNotionalUsd) && ev.takerNotionalUsd > 0 ? ev.takerNotionalUsd : 0;
    const uNotional =
      typeof ev.urgentMarketNotionalUsd === 'number' &&
      Number.isFinite(ev.urgentMarketNotionalUsd) &&
      ev.urgentMarketNotionalUsd > 0
        ? ev.urgentMarketNotionalUsd
        : 0;
    if (Number.isFinite(ev.estimatedFeeSavedUsd)) {
      estimatedFeeSavedUsd += ev.estimatedFeeSavedUsd;
    }

    if (ev.outcome === 'urgent_market') {
      urgentMarketOrders += 1;
      // 紧急市价单（V4_FLIP_CLOSE / V4_CLOSE_DUST 等）独立记入 urgentMarketNotionalUsd，绝不污染 Maker 成交率分母
      urgentMarketNotionalUsd += uNotional > 0 ? uNotional : tNotional;
    } else {
      makerNotionalUsd += mNotional;
      takerNotionalUsd += tNotional;
      urgentMarketNotionalUsd += uNotional;
      batchMakerEligible += 1;
      batchMakerNotional += mNotional;
      batchTotalNotional += mNotional + tNotional;
      if (ev.outcome === 'maker_full') {
        makerFills += 1;
        batchMakerOrders += 1;
      } else if (
        ev.outcome === 'maker_partial_plus_taker' ||
        ev.outcome === 'maker_partial_only'
      ) {
        makerPartialFills += 1;
        batchMakerOrders += 1;
      } else if (ev.outcome === 'taker_fallback') {
        takerFallbacks += 1;
      }
    }
  }

  const lastRebalanceMakerPct =
    batchTotalNotional > 0
      ? Math.round((batchMakerNotional / batchTotalNotional) * 1000) / 10
      : batchMakerEligible > 0
        ? Math.round((batchMakerOrders / batchMakerEligible) * 1000) / 10
        : prev.lastRebalanceMakerPct;

  return {
    totalOrders,
    makerFills,
    makerPartialFills,
    takerFallbacks,
    urgentMarketOrders,
    makerNotionalUsd: Math.round(makerNotionalUsd * 100) / 100,
    takerNotionalUsd: Math.round(takerNotionalUsd * 100) / 100,
    urgentMarketNotionalUsd: Math.round(urgentMarketNotionalUsd * 100) / 100,
    estimatedFeeSavedUsd: Math.round(estimatedFeeSavedUsd * 10_000) / 10_000,
    lastRebalanceMakerPct,
    updatedAtMs: nowMs,
  };
}

function resolveMakerFillRatePct(stats: PersistedV4ExecutionStats): number | null {
  const notionalSum = stats.makerNotionalUsd + stats.takerNotionalUsd;
  if (notionalSum > 0) {
    return Math.round((stats.makerNotionalUsd / notionalSum) * 1000) / 10;
  }
  const eligible = stats.makerFills + stats.makerPartialFills + stats.takerFallbacks;
  if (eligible > 0) {
    return Math.round(((stats.makerFills + stats.makerPartialFills) / eligible) * 1000) / 10;
  }
  return stats.lastRebalanceMakerPct;
}

function sleeveTagForAllocation(alloc: V4TargetAllocation | undefined): string {
  if (!alloc) return '组合再平衡';
  const active: string[] = [];
  if (Math.abs(alloc.carryContribution) >= 0.005) active.push('资金费');
  if (Math.abs(alloc.trendContribution) >= 0.005) active.push('趋势');
  if (Math.abs(alloc.csmomContribution) >= 0.005) active.push('动量');
  if (Math.abs(alloc.flowAttnContribution) >= 0.005) active.push('资金流');
  if (active.length >= 2) return '多引擎共振';
  return active[0] ?? '清退';
}

function actionLabelForDecision(
  decision: Decision,
  sideHint?: 'long' | 'short',
): string {
  switch (decision.action) {
    case 'open_long':
      return '新开多';
    case 'open_short':
      return '新开空';
    case 'close_long':
      return '清仓多';
    case 'close_short':
      return '清仓空';
    case 'add_to_position':
      return sideHint === 'short' ? '加空' : '加多';
    case 'reduce_position':
      return sideHint === 'short' ? '减空' : '减多';
    default:
      return decision.action;
  }
}

function formatV4IntelBriefText(brief: IntelBriefResult | null | undefined): string | null {
  if (!brief || !brief.enabled) return null;
  const lines: string[] = [];
  if (brief.sentiment && Number.isFinite(brief.sentiment.value)) {
    const d1 =
      brief.sentiment.delta1d !== null && Number.isFinite(brief.sentiment.delta1d)
        ? `（24h ${brief.sentiment.delta1d >= 0 ? '+' : ''}${Math.round(brief.sentiment.delta1d)}）`
        : '';
    lines.push(
      `恐慌贪婪指数=${Math.round(brief.sentiment.value)}（${brief.sentiment.classification}）${d1}`,
    );
  }
  const activeMacro = brief.macro.filter(
    (m) => m.severity === 'critical' || m.severity === 'warn',
  );
  if (activeMacro.length > 0) {
    lines.push(
      '宏观日历: ' +
        activeMacro
          .slice(0, 3)
          .map((m) => `[${m.severity}] ${m.title.slice(0, 48)}`)
          .join('；'),
    );
  }
  const alerts = [
    ...brief.announcements.filter((a) => a.severity === 'critical' || a.severity === 'warn'),
    ...brief.news.filter((n) => n.severity === 'critical' || n.severity === 'warn'),
  ];
  if (alerts.length > 0) {
    lines.push(
      '重点公告/快讯: ' +
        alerts
          .slice(0, 4)
          .map((x) => `[${x.severity}] ${x.title.slice(0, 56)}`)
          .join('；'),
    );
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

function formatV4DerivativesFlowText(symbols: readonly string[], nowMs: number): string | null {
  try {
    const stream = getSharedForceOrderStream();
    const bits: string[] = [];
    for (const sym of symbols) {
      const snap = stream.getSnapshot(sym, nowMs);
      if (!snap || snap.window1h.totalLiqUsd < 200_000) continue;
      const dom =
        snap.window1h.dominant === 'short_squeeze'
          ? '空头踩踏'
          : snap.window1h.dominant === 'long_flush'
            ? '多头强平'
            : '多空双爆';
      bits.push(`${sym}: 1h爆仓$${(snap.window1h.totalLiqUsd / 1_000_000).toFixed(2)}M(${dom})`);
      if (bits.length >= 6) break;
    }
    return bits.length > 0 ? bits.join('；') : null;
  } catch {
    return null;
  }
}

function buildMinimalSnapshot(
  symbol: string,
  price: number,
  quoteVolume24h: number,
  fundingRate: number | null,
  klines4h?: readonly Kline[],
): MarketSnapshot {
  const high24h =
    klines4h && klines4h.length > 0 ? Math.max(...klines4h.slice(-6).map((k) => k.high)) : price;
  const low24h =
    klines4h && klines4h.length > 0 ? Math.min(...klines4h.slice(-6).map((k) => k.low)) : price;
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
 * 执行一轮 V4.5 三引擎全天候机构组合量化决策与调仓。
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
  const exchangeKey = resolveExchangeKey(ctx);
  const profileId = inferPortfolioQuantProfile(config);
  const profileSpec = portfolioQuantProfileFor(profileId);

  /* --- 0. 先判是否处于非换仓 4h 中间周期（零 REST 权重静默巡检） --- */
  const persisted = readV4PortfolioState(traderId);
  const heldSet = new Set(localPositions.map((p) => normalizeSymbol(p.symbol) ?? p.symbol));
  const recentTrades = tradeStore.list(traderId, 120);
  const trendIntervalMs = profileSpec.trendRebalanceHours * 3_600_000;
  const carryIntervalMs = profileSpec.carryRebalanceHours * 3_600_000;
  const csmomEnabled = profileSpec.csmomScale > 0;
  const csmomIntervalMs = profileSpec.csmomRebalanceHours * 3_600_000;
  const flowAttnEnabled = profileSpec.flowAttnScale > 0;
  const flowAttnIntervalMs = profileSpec.flowAttnRebalanceHours * 3_600_000;
  const jitterMs = 10 * 60_000;

  let needTrendRefresh =
    persisted.lastTrendRebalanceMs <= 0 ||
    nowMs - persisted.lastTrendRebalanceMs >= trendIntervalMs - jitterMs;
  const needCarryRefresh =
    persisted.lastCarryRebalanceMs <= 0 ||
    nowMs - persisted.lastCarryRebalanceMs >= carryIntervalMs - jitterMs;
  const needCsmomRefresh =
    csmomEnabled &&
    (persisted.lastCsmomRebalanceMs <= 0 ||
      nowMs - persisted.lastCsmomRebalanceMs >= csmomIntervalMs - jitterMs);
  const needFlowAttnRefresh =
    flowAttnEnabled &&
    (persisted.lastFlowAttnRebalanceMs <= 0 ||
      nowMs - persisted.lastFlowAttnRebalanceMs >= flowAttnIntervalMs - jitterMs);
  // P1 冷升级相位锁（v1/v2 -> v3）：存量机器人首次刷新 CSMOM 或 FlowAttn 时同轮协同重算 Trend
  // （V4_CTA_MAJORS 已在 preScreenedSet，0 额外 REST 权重），使四引擎永久锁在同一 24h 相位并立得 meanAbsTrendSignal。
  if (
    (persisted.lastCsmomRebalanceMs === 0 && needCsmomRefresh) ||
    (persisted.lastFlowAttnRebalanceMs === 0 && needFlowAttnRefresh)
  ) {
    needTrendRefresh = true;
  }
  const targetVolPctExpected = Math.round(profileSpec.targetPortAnnVol * 100);
  const prevTargetVolPct = persisted.regimeSnapshot?.targetVolPct;
  const profileSpecUpgraded =
    typeof prevTargetVolPct === 'number' &&
    Number.isFinite(prevTargetVolPct) &&
    Math.round(prevTargetVolPct) !== targetVolPctExpected;
  const profileChangedEarly =
    (persisted.lastAppliedProfile !== null && persisted.lastAppliedProfile !== profileSpec.id) ||
    profileSpecUpgraded;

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
  const stoppedSinceCsmom = collectStoppedSymbolsSince(
    recentTrades,
    persisted.lastCsmomRebalanceMs,
    heldSet,
  );
  const stoppedSinceFlowAttn = collectStoppedSymbolsSince(
    recentTrades,
    persisted.lastFlowAttnRebalanceMs,
    heldSet,
  );

  const aiAssistOn = isPortfolioAiAssistEnabled(config);
  const eventDefenseOn = aiAssistOn && isPortfolioEventDefenseEnabled(config);
  let eventDefenseTriggerSummary: string | null = null;

  if (
    !needTrendRefresh &&
    !needCarryRefresh &&
    !needCsmomRefresh &&
    !needFlowAttnRefresh &&
    !profileChangedEarly
  ) {
    // 若开启可选 AI 投委 + 4h 突发高危事件避险，0ms 内存检测是否命中高危宏观/持仓下架/黑客事件
    if (eventDefenseOn && ctx.model && localPositions.length > 0) {
      const radarEvents = getSharedEventRadar()?.getSnapshot(nowMs)?.activeEvents;
      const intelMacro = getSharedIntelHub().queryBrief({ scope: 'macro', limit: 6 }, nowMs)?.macro;
      const trigger = detectCriticalV4PatrolTrigger({
        openSymbols: heldSet,
        lastEventDefenseMs: persisted.lastAiEventDefenseMs ?? 0,
        nowMs,
        eventItems: radarEvents,
        intelMacroItems: intelMacro,
      });
      if (trigger.triggered) {
        eventDefenseTriggerSummary = trigger.summary;
        ctx.emit(
          'warn',
          `[量化组合 AI投委] 4h 巡检检测到高危外部事件，唤醒防御性复核：${trigger.summary}`,
        );
      }
    }
  }

  if (
    !needTrendRefresh &&
    !needCarryRefresh &&
    !needCsmomRefresh &&
    !needFlowAttnRefresh &&
    !profileChangedEarly &&
    eventDefenseTriggerSummary === null
  ) {
    // 静默巡检期零行情 REST 权重：同步剔除四引擎（含 Carry 分批、Engine E 与 TBFA 迟滞名单）中本周期已触发硬止损的缓存标的，防后续换仓接飞刀
    const patrolTrendWeights = recordToWeightMap(persisted.cachedTrendWeights);
    const patrolCarryWeights = recordToWeightMap(persisted.cachedCarryWeights);
    const patrolPrevCarryTrancheWeights = recordToWeightMap(persisted.prevCarryTrancheWeights);
    const patrolCsmomWeights = recordToWeightMap(persisted.cachedCsmomWeights);
    const patrolFlowAttnWeights = recordToWeightMap(persisted.cachedFlowAttnWeights);
    const patrolPrevEngineEWeights = recordToWeightMap(persisted.prevEngineEWeights);
    const patrolPruned: string[] = [];
    for (const sym of stoppedSinceTrend) {
      if (patrolTrendWeights.delete(sym)) patrolPruned.push(sym);
    }
    for (const sym of stoppedSinceCarry) {
      const d1 = patrolCarryWeights.delete(sym);
      const d2 = patrolPrevCarryTrancheWeights.delete(sym);
      if (d1 || d2) patrolPruned.push(sym);
    }
    for (const sym of stoppedSinceCsmom) {
      if (patrolCsmomWeights.delete(sym)) patrolPruned.push(sym);
    }
    for (const sym of stoppedSinceFlowAttn) {
      const d1 = patrolFlowAttnWeights.delete(sym);
      const d2 = patrolPrevEngineEWeights.delete(sym);
      if (d1 || d2) patrolPruned.push(sym);
    }
    const patrolHeldCarryLongs = persisted.heldCarryLongs.filter(
      (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
    );
    const patrolHeldCarryShorts = persisted.heldCarryShorts.filter(
      (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
    );
    const patrolHeldCsmomLongs = persisted.heldCsmomLongs.filter(
      (s) => !stoppedSinceCsmom.has(normalizeSymbol(s)),
    );
    const patrolHeldCsmomShorts = persisted.heldCsmomShorts.filter(
      (s) => !stoppedSinceCsmom.has(normalizeSymbol(s)),
    );
    const patrolHeldTbfaLongs = persisted.heldTbfaLongs.filter(
      (s) => !stoppedSinceFlowAttn.has(normalizeSymbol(s)),
    );
    const patrolHeldTbfaShorts = persisted.heldTbfaShorts.filter(
      (s) => !stoppedSinceFlowAttn.has(normalizeSymbol(s)),
    );
    const patrolHysteresisChanged =
      patrolHeldCarryLongs.length !== persisted.heldCarryLongs.length ||
      patrolHeldCarryShorts.length !== persisted.heldCarryShorts.length ||
      patrolHeldCsmomLongs.length !== persisted.heldCsmomLongs.length ||
      patrolHeldCsmomShorts.length !== persisted.heldCsmomShorts.length ||
      patrolHeldTbfaLongs.length !== persisted.heldTbfaLongs.length ||
      patrolHeldTbfaShorts.length !== persisted.heldTbfaShorts.length;

    if (patrolPruned.length > 0 || patrolHysteresisChanged) {
      writeV4PortfolioState(traderId, {
        ...persisted,
        version: 3,
        heldCarryLongs: patrolHeldCarryLongs,
        heldCarryShorts: patrolHeldCarryShorts,
        heldCsmomLongs: patrolHeldCsmomLongs,
        heldCsmomShorts: patrolHeldCsmomShorts,
        heldTbfaLongs: patrolHeldTbfaLongs,
        heldTbfaShorts: patrolHeldTbfaShorts,
        cachedTrendWeights: weightMapToRecord(patrolTrendWeights),
        cachedCarryWeights: weightMapToRecord(patrolCarryWeights),
        prevCarryTrancheWeights: weightMapToRecord(patrolPrevCarryTrancheWeights),
        cachedCsmomWeights: weightMapToRecord(patrolCsmomWeights),
        cachedFlowAttnWeights: weightMapToRecord(patrolFlowAttnWeights),
        prevEngineEWeights: weightMapToRecord(patrolPrevEngineEWeights),
        lastUpdatedAt: new Date(nowMs).toISOString(),
      });
      if (patrolPruned.length > 0) {
        const uniq = [...new Set(patrolPruned)];
        ctx.emit(
          'info',
          `[量化组合] 巡检同步剔除本周期已触发硬止损的缓存标的（${uniq.join('、')}），本换仓周期内不再接回`,
        );
      }
    }

    // 非阻塞后台预热模拟盘开放持仓资金费历史（空仓 0 请求，单飞 + 15m/整点缓存保护）
    triggerNonBlockingOpenFundingWarm(ctx, exchangeKey, localPositions, nowMs);

    const nextTrendHours = Math.max(
      0,
      (persisted.lastTrendRebalanceMs + trendIntervalMs - nowMs) / 3_600_000,
    );
    const nextCarryHours = Math.max(
      0,
      (persisted.lastCarryRebalanceMs + carryIntervalMs - nowMs) / 3_600_000,
    );
    const nextCsmomHours = csmomEnabled
      ? Math.max(0, (persisted.lastCsmomRebalanceMs + csmomIntervalMs - nowMs) / 3_600_000)
      : 0;
    const nextFlowAttnHours = flowAttnEnabled
      ? Math.max(0, (persisted.lastFlowAttnRebalanceMs + flowAttnIntervalMs - nowMs) / 3_600_000)
      : 0;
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
      reasoning:
        `量化组合静默巡检期（距下次 24h 四引擎调仓约 ${nextTrendHours.toFixed(1)}h / ` +
        `资金费 ${nextCarryHours.toFixed(1)}h / 资金流 ${nextFlowAttnHours.toFixed(1)}h），保持当前持仓与交易所硬止损不动。`,
    }));

    progress.systemPrompt = `AutoQuant 量化组合（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎分舱控波 · ${profileSpec.label} · 零 LLM）`;
    progress.userPrompt =
      '4h 中间巡检周期：未到 24h 四引擎换仓点，零行情 REST 请求，仅核对净值与交易所保护单。';
    progress.cotTrace =
      `【量化组合 #${cycleNumber} · ${PORTFOLIO_QUANT_ENGINE_VERSION} 静默巡检】\n` +
      `档位：${profileSpec.label}（目标控波 ${Math.round(profileSpec.targetPortAnnVol * 100)}% · 总杠杆 ≤${profileSpec.maxGrossLeverage}x） · 当前净值：$${account.equity.toFixed(2)} · 活跃持仓：${localPositions.length} 个\n` +
      `距下次 24h 四引擎调仓：趋势 ${nextTrendHours.toFixed(1)}h · 资金费 ${nextCarryHours.toFixed(1)}h · 动量 ${nextCsmomHours.toFixed(1)}h · 资金流 ${nextFlowAttnHours.toFixed(1)}h\n` +
      '说明：中间 4h 周期不重新拉取全市场行情、不发调仓单，防止灾难硬止损触发后过早接回下跌标的并节省 REST 权重。';
    progress.rawResponse = JSON.stringify({
      mode: 'portfolio_quant',
      engineVersion: 3,
      profile: profileSpec.id,
      patrolOnly: true,
      nextTrendHours: Number(nextTrendHours.toFixed(2)),
      nextCsmomHours: Number(nextCsmomHours.toFixed(2)),
      nextCarryHours: Number(nextCarryHours.toFixed(2)),
      nextFlowAttnHours: Number(nextFlowAttnHours.toFixed(2)),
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
      `[量化组合 #${cycleNumber}] 静默巡检（持仓 ${localPositions.length} 个，距四引擎换仓 ${nextTrendHours.toFixed(1)}h / 资金费 ${nextCarryHours.toFixed(1)}h）`;
    ctx.emit('info', patrolMsg);
    return patrolMsg;
  }

  /* --- 1. Universe 2.0 Stage A：全市场共享缓存预筛（0 额外权重成熟度 + 24h 量初筛 Top 65） --- */
  state.phase = 'market';
  const [tickers, premiums] = await Promise.all([
    fetchTicker24hShared(ctx.market, exchangeKey, { nowMs }),
    fetchPremiumIndexShared(ctx.market, exchangeKey, { nowMs }),
  ]);

  const premiumBySym = new Map<string, BinancePremiumIndex>();
  const fundingRateCache =
    latestFundingRatesByExchange.get(exchangeKey) ?? new Map<string, number>();
  for (const p of premiums) {
    const sym = normalizeSymbol(p.symbol);
    if (!sym) continue;
    premiumBySym.set(sym, p);
    const rate = Number(p.lastFundingRate);
    if (Number.isFinite(rate)) fundingRateCache.set(sym, rate);
  }
  if (fundingRateCache.size > 0) {
    latestFundingRatesByExchange.set(exchangeKey, fundingRateCache);
  }

  const priceBySym = new Map<string, number>();
  const qvolBySym = new Map<string, number>();
  const fundingFallbackBySym = new Map<string, number | null>();

  interface StageACandidate {
    symbol: string;
    price: number;
    quoteVol24h: number;
    minNotionalUsd: number;
    status: string;
    onboardDate?: number;
  }

  const safeMinNotionalOf = (sym: string): number => {
    const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
    if (!info) return 10;
    let baseMin = 10;
    try {
      baseMin = ctx.registry.minNotional(sym);
    } catch {
      baseMin = 10;
    }
    // 物理最小可下单名义 = max(MIN_NOTIONAL, max(minQty, stepSize) * markPrice * 1.02)
    // 防止类似 AVAXUSDT（MIN_NOTIONAL=5 但 stepSize=1、单价 ~$9）在小资金账户被取整为 0 张拒单
    const mark = priceBySym.get(sym);
    const minLot = Math.max(
      Number.isFinite(info.minQty) && info.minQty > 0 ? info.minQty : 0,
      Number.isFinite(info.stepSize) && info.stepSize > 0 ? info.stepSize : 0,
    );
    const lotFloorUsd =
      mark !== undefined && Number.isFinite(mark) && mark > 0 && minLot > 0
        ? Math.ceil(minLot * mark * 1.02 * 100) / 100
        : 0;
    return Math.max(baseMin, lotFloorUsd);
  };

  const stageAMap = new Map<string, StageACandidate>();
  const stageAVolQualified: StageACandidate[] = [];
  const stageAVolFloor = profileSpec.minDailyDollarVolUsd * STAGE_A_VOL_FACTOR;

  for (const t of tickers) {
    const sym = normalizeSymbol(t.symbol);
    if (!sym) continue;
    const price = Number(t.lastPrice);
    const quoteVol = Number(t.quoteVolume);
    if (!Number.isFinite(price) || price <= 0) continue;
    const prem = premiumBySym.get(sym);
    const markPrice =
      prem && Number.isFinite(Number(prem.markPrice)) && Number(prem.markPrice) > 0
        ? Number(prem.markPrice)
        : price;
    const fRate =
      prem && Number.isFinite(Number(prem.lastFundingRate)) ? Number(prem.lastFundingRate) : null;
    priceBySym.set(sym, markPrice);
    qvolBySym.set(sym, Number.isFinite(quoteVol) ? quoteVol : 0);
    fundingFallbackBySym.set(sym, fRate);

    // 只纳入 SymbolRegistry 已登记的 TRADING USDT 永续，自动跳过交割合约/稳定币/非加密/30d 次新币（持仓豁免）
    const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
    if (!info || info.status !== 'TRADING') continue;
    if (
      typeof info.deliveryDate === 'number' &&
      info.deliveryDate > 0 &&
      info.deliveryDate - nowMs < 7 * 24 * 3_600_000
    ) {
      continue;
    }
    if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;
    const isHeld = heldSet.has(sym);
    if (
      !isHeld &&
      typeof info.onboardDate === 'number' &&
      info.onboardDate > 0 &&
      nowMs - info.onboardDate < V4_MIN_LISTING_AGE_MS
    ) {
      continue;
    }

    const row: StageACandidate = {
      symbol: sym,
      price: markPrice,
      quoteVol24h: Number.isFinite(quoteVol) ? quoteVol : 0,
      minNotionalUsd: safeMinNotionalOf(sym),
      status: info.status,
      ...(typeof info.onboardDate === 'number' && info.onboardDate > 0
        ? { onboardDate: info.onboardDate }
        : {}),
    };
    stageAMap.set(sym, row);
    if (row.quoteVol24h >= stageAVolFloor) {
      stageAVolQualified.push(row);
    }
  }

  stageAVolQualified.sort((a, b) =>
    b.quoteVol24h !== a.quoteVol24h ? b.quoteVol24h - a.quoteVol24h : a.symbol.localeCompare(b.symbol),
  );
  const preScreenedSet = new Set<string>(
    stageAVolQualified.slice(0, STAGE_A_PRESCREEN_TOP_N).map((r) => r.symbol),
  );
  for (const major of V4_CTA_MAJORS) {
    if (stageAMap.has(major)) preScreenedSet.add(major);
  }
  for (const held of heldSet) {
    if (stageAMap.has(held)) preScreenedSet.add(held);
  }

  /* --- 2. Universe 2.0 Stage B：按需拉取共享 4h K 线（390 根）并计算真 7d 中位量 + 30d 成熟度 --- */
  const symbolsNeedingKlines = new Set<string>();
  if (needCarryRefresh || needCsmomRefresh || needFlowAttnRefresh) {
    for (const sym of preScreenedSet) symbolsNeedingKlines.add(sym);
  } else {
    for (const major of V4_CTA_MAJORS) {
      if (stageAMap.has(major)) symbolsNeedingKlines.add(major);
    }
    for (const held of heldSet) {
      if (stageAMap.has(held)) symbolsNeedingKlines.add(held);
    }
  }
  // 无论本轮刷新哪几个引擎，均将缓存权重中通过 Stage A 交易/成熟度检查（或已持仓）的标的并入 4h K 线拉取集，
  // 确保 Dual-Pod 事前控波与 dailyVolOf 绝不因缓存标的缺 K 线而低估组合波动率。
  const unionCachedKlineSymbols = (weightsRec: Record<string, number>) => {
    for (const rawSym of Object.keys(weightsRec)) {
      const sym = normalizeSymbol(rawSym);
      if (sym && stageAMap.has(sym)) symbolsNeedingKlines.add(sym);
    }
  };
  unionCachedKlineSymbols(persisted.cachedTrendWeights);
  unionCachedKlineSymbols(persisted.cachedCarryWeights);
  unionCachedKlineSymbols(persisted.prevCarryTrancheWeights);
  if (csmomEnabled) unionCachedKlineSymbols(persisted.cachedCsmomWeights);
  if (flowAttnEnabled) {
    unionCachedKlineSymbols(persisted.cachedFlowAttnWeights);
    unionCachedKlineSymbols(persisted.prevEngineEWeights);
  }

  const klines4hBySym = new Map<string, Kline[]>();
  const funding7dBySym = new Map<string, FundingPoint[]>();

  if (symbolsNeedingKlines.size > 0) {
    const klineSyms = [...symbolsNeedingKlines];
    await mapWithConcurrency(klineSyms, 4, async (sym) => {
      try {
        const bars = await fetch4hKlinesShared(ctx.market, exchangeKey, sym, {
          nowMs,
          limit: 390,
        });
        if (bars.length > 0) klines4hBySym.set(sym, bars);
      } catch (err) {
        ctx.emit('warn', `[量化组合] 拉取 ${sym} 4h K线失败：${(err as Error).message}`);
      }
    });
  }

  const universeCandidates: V4UniverseCandidate[] = [];
  for (const sym of preScreenedSet) {
    const row = stageAMap.get(sym);
    if (!row) continue;
    const isHeld = heldSet.has(sym);
    const bars = klines4hBySym.get(sym);

    if (bars && bars.length > 0) {
      const medianDailyVol = computeMedianDailyDollarVol(bars);
      if (medianDailyVol === null && !isHeld) continue;
      universeCandidates.push({
        symbol: sym,
        price: row.price,
        avgDailyDollarVolUsd: medianDailyVol ?? row.quoteVol24h,
        minNotionalUsd: row.minNotionalUsd,
        status: row.status,
        bars4hCount: bars.length,
        ...(row.onboardDate !== undefined ? { onboardDate: row.onboardDate } : {}),
      });
    } else if (isHeld) {
      // 已持仓标的在单币 K 线失败时仍保留估值与退出通道，绝不造孤儿仓
      universeCandidates.push({
        symbol: sym,
        price: row.price,
        avgDailyDollarVolUsd: Math.max(row.quoteVol24h, profileSpec.minDailyDollarVolUsd),
        minNotionalUsd: row.minNotionalUsd,
        status: row.status,
        ...(row.onboardDate !== undefined ? { onboardDate: row.onboardDate } : {}),
      });
    }
    // 新开仓候选若 4h K 线失败或未拉取，绝不用 24h 成交量伪造 7d 中位量
  }

  const universe = selectV4Universe({
    candidates: universeCandidates,
    equityUsd: account.equity,
    minDailyDollarVolUsd: profileSpec.minDailyDollarVolUsd,
    heldSymbols: heldSet,
    nowMs,
  });

  if (needCarryRefresh && universe.carrySymbols.length > 0) {
    await mapWithConcurrency(universe.carrySymbols, 4, async (sym) => {
      try {
        const rows = await fetch7dFundingShared(ctx.market, exchangeKey, sym, { nowMs });
        funding7dBySym.set(sym, rows);
      } catch (err) {
        ctx.emit('warn', `[量化组合] 拉取 ${sym} 7d 资金费历史失败：${(err as Error).message}`);
      }
    });
  }

  /* --- 3. 纯函数计算 V5 四引擎目标权重（Carry 3.0 24h 分批 + Trend 3.0 + CSMOM 5d + FlowAttn） --- */
  let trendWeights = recordToWeightMap(persisted.cachedTrendWeights);
  let carryWeights = recordToWeightMap(persisted.cachedCarryWeights);
  let nextPrevCarryTrancheWeights = recordToWeightMap(persisted.prevCarryTrancheWeights);
  let csmomWeights = csmomEnabled
    ? recordToWeightMap(persisted.cachedCsmomWeights)
    : new Map<string, number>();
  let flowAttnWeights = flowAttnEnabled
    ? recordToWeightMap(persisted.cachedFlowAttnWeights)
    : new Map<string, number>();
  let nextPrevEngineEWeights = flowAttnEnabled
    ? recordToWeightMap(persisted.prevEngineEWeights)
    : new Map<string, number>();
  let nextHeldCarryLongs = persisted.heldCarryLongs;
  let nextHeldCarryShorts = persisted.heldCarryShorts;
  let nextHeldCsmomLongs = csmomEnabled ? persisted.heldCsmomLongs : [];
  let nextHeldCsmomShorts = csmomEnabled ? persisted.heldCsmomShorts : [];
  let nextHeldTbfaLongs = flowAttnEnabled ? persisted.heldTbfaLongs : [];
  let nextHeldTbfaShorts = flowAttnEnabled ? persisted.heldTbfaShorts : [];
  let nextTrendMs = persisted.lastTrendRebalanceMs;
  let nextCarryMs = persisted.lastCarryRebalanceMs;
  let nextCsmomMs = persisted.lastCsmomRebalanceMs;
  let nextFlowAttnMs = persisted.lastFlowAttnRebalanceMs;
  let meanAbsTrendSignal = persisted.regimeSnapshot?.meanAbsTrendSignal ?? 0;
  let trendRefreshed = false;
  let carryRefreshed = false;
  let csmomRefreshed = false;
  let flowAttnRefreshed = false;

  const btcKlines4h = klines4hBySym.get('BTCUSDT') ?? null;

  if (needTrendRefresh && universe.trendSymbols.length > 0) {
    const trendInputs = universe.trendSymbols
      .map((sym) => ({ symbol: sym, klines4h: klines4hBySym.get(sym) ?? [] }))
      .filter((x) => x.klines4h.length >= V4_MIN_LISTING_BARS_4H);
    if (trendInputs.length > 0) {
      const res = computeTrendSleeveWeights({
        items: trendInputs,
        btcKlines4h,
      });
      trendWeights = res.weights;
      meanAbsTrendSignal = res.meanAbsSignal;
      nextTrendMs = nowMs;
      trendRefreshed = true;
    }
  }

  if (needCsmomRefresh && universe.carrySymbols.length > 0) {
    const csmomInputs = universe.carrySymbols
      .map((sym) => ({ symbol: sym, klines4h: klines4hBySym.get(sym) ?? [] }))
      .filter((x) => x.klines4h.length >= V4_MIN_LISTING_BARS_4H);
    if (csmomInputs.length >= 6) {
      const res = computeCsmomSleeveWeights({
        items: csmomInputs,
        k: universe.capitalTier.carryK,
        prevHeldLongs: persisted.heldCsmomLongs.filter(
          (s) => !stoppedSinceCsmom.has(normalizeSymbol(s)),
        ),
        prevHeldShorts: persisted.heldCsmomShorts.filter(
          (s) => !stoppedSinceCsmom.has(normalizeSymbol(s)),
        ),
      });
      if (res.weights.size > 0) {
        csmomWeights = res.weights;
        nextHeldCsmomLongs = res.heldLongs;
        nextHeldCsmomShorts = res.heldShorts;
        nextCsmomMs = nowMs;
        csmomRefreshed = true;
      }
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
      .filter((x) => x.klines4h.length >= V4_MIN_LISTING_BARS_4H);
    if (carryInputs.length >= 6) {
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
        continuous: true,
        prevTrancheWeights: recordToWeightMap(persisted.prevCarryTrancheWeights),
        trancheAlpha: profileSpec.carryTrancheAlpha,
        stoppedSymbols: stoppedSinceCarry,
      });
      if (res.weights.size > 0) {
        carryWeights = res.weights;
        nextPrevCarryTrancheWeights = new Map(res.weights);
        nextHeldCarryLongs = res.heldLongs;
        nextHeldCarryShorts = res.heldShorts;
        nextCarryMs = nowMs;
        carryRefreshed = true;
      }
    }
  }

  if (needFlowAttnRefresh && universe.carrySymbols.length > 0) {
    const flowAttnInputs = universe.carrySymbols
      .map((sym) => ({ symbol: sym, klines4h: klines4hBySym.get(sym) ?? [] }))
      .filter((x) => x.klines4h.length >= V4_MIN_LISTING_BARS_4H);
    if (flowAttnInputs.length >= 6) {
      const res = computeFlowAttnSleeveWeights({
        items: flowAttnInputs,
        k: universe.capitalTier.carryK,
        btcKlines4h,
        prevHeldTbfaLongs: persisted.heldTbfaLongs.filter(
          (s) => !stoppedSinceFlowAttn.has(normalizeSymbol(s)),
        ),
        prevHeldTbfaShorts: persisted.heldTbfaShorts.filter(
          (s) => !stoppedSinceFlowAttn.has(normalizeSymbol(s)),
        ),
        prevEngineEWeights: recordToWeightMap(persisted.prevEngineEWeights),
        stoppedSymbols: stoppedSinceFlowAttn,
      });
      if (res.weights.size > 0) {
        flowAttnWeights = res.weights;
        nextPrevEngineEWeights = new Map(res.engineEWeights);
        nextHeldTbfaLongs = res.heldTbfaLongs;
        nextHeldTbfaShorts = res.heldTbfaShorts;
        nextFlowAttnMs = nowMs;
        flowAttnRefreshed = true;
      }
    }
  }

  // 防同周期止损后"接飞刀"：未刷新的缓存引擎（含 Carry 分批、Engine E 与 TBFA 迟滞名单）中，
  // 凡在本周期内已触发灾难硬止损/强平的标的强制剔除，禁止跨引擎换仓或热切档位时接回。
  const prunedStopped: string[] = [];
  if (!trendRefreshed) {
    for (const sym of stoppedSinceTrend) {
      if (trendWeights.delete(sym)) prunedStopped.push(sym);
    }
  }
  if (!carryRefreshed) {
    for (const sym of stoppedSinceCarry) {
      const d1 = carryWeights.delete(sym);
      const d2 = nextPrevCarryTrancheWeights.delete(sym);
      if (d1 || d2) prunedStopped.push(sym);
    }
    nextHeldCarryLongs = nextHeldCarryLongs.filter(
      (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
    );
    nextHeldCarryShorts = nextHeldCarryShorts.filter(
      (s) => !stoppedSinceCarry.has(normalizeSymbol(s)),
    );
  }
  if (!csmomRefreshed && csmomEnabled) {
    for (const sym of stoppedSinceCsmom) {
      if (csmomWeights.delete(sym)) prunedStopped.push(sym);
    }
    nextHeldCsmomLongs = nextHeldCsmomLongs.filter(
      (s) => !stoppedSinceCsmom.has(normalizeSymbol(s)),
    );
    nextHeldCsmomShorts = nextHeldCsmomShorts.filter(
      (s) => !stoppedSinceCsmom.has(normalizeSymbol(s)),
    );
  }
  if (!flowAttnRefreshed && flowAttnEnabled) {
    for (const sym of stoppedSinceFlowAttn) {
      const d1 = flowAttnWeights.delete(sym);
      const d2 = nextPrevEngineEWeights.delete(sym);
      if (d1 || d2) prunedStopped.push(sym);
    }
    nextHeldTbfaLongs = nextHeldTbfaLongs.filter(
      (s) => !stoppedSinceFlowAttn.has(normalizeSymbol(s)),
    );
    nextHeldTbfaShorts = nextHeldTbfaShorts.filter(
      (s) => !stoppedSinceFlowAttn.has(normalizeSymbol(s)),
    );
  }
  const hysteresisPruned =
    (!carryRefreshed &&
      (nextHeldCarryLongs.length !== persisted.heldCarryLongs.length ||
        nextHeldCarryShorts.length !== persisted.heldCarryShorts.length)) ||
    (!csmomRefreshed &&
      csmomEnabled &&
      (nextHeldCsmomLongs.length !== persisted.heldCsmomLongs.length ||
        nextHeldCsmomShorts.length !== persisted.heldCsmomShorts.length)) ||
    (!flowAttnRefreshed &&
      flowAttnEnabled &&
      (nextHeldTbfaLongs.length !== persisted.heldTbfaLongs.length ||
        nextHeldTbfaShorts.length !== persisted.heldTbfaShorts.length));
  if (prunedStopped.length > 0) {
    const uniq = [...new Set(prunedStopped)];
    ctx.emit(
      'info',
      `[量化组合] 已剔除同周期硬止损标的（${uniq.join('、')}），禁止在跨引擎换仓时重新接回`,
    );
  }

  // P1 冷升级 / 未刷新缓存成熟度硬闸门：剔除未刷新缓存权重中未持仓且未通过 Stage A（非 TRADING / <30d 上市成熟度）
  // 或 4h K 线不足 180 根的标的，严禁从旧缓存中对 <30d 次新币新开仓。
  const prunedIneligible: string[] = [];
  const isUnheldIneligible = (sym: string): boolean => {
    if (heldSet.has(sym)) return false;
    if (!stageAMap.has(sym)) return true;
    const bars = klines4hBySym.get(sym);
    return !bars || bars.length < V4_MIN_LISTING_BARS_4H;
  };
  if (!trendRefreshed) {
    for (const sym of [...trendWeights.keys()]) {
      if (isUnheldIneligible(sym)) {
        trendWeights.delete(sym);
        prunedIneligible.push(sym);
      }
    }
  }
  if (!carryRefreshed) {
    const prunedCarryIneligible = new Set<string>();
    for (const sym of [...carryWeights.keys()]) {
      if (isUnheldIneligible(sym)) {
        carryWeights.delete(sym);
        prunedCarryIneligible.add(sym);
        prunedIneligible.push(sym);
      }
    }
    for (const sym of [...nextPrevCarryTrancheWeights.keys()]) {
      if (isUnheldIneligible(sym)) {
        nextPrevCarryTrancheWeights.delete(sym);
        prunedCarryIneligible.add(sym);
      }
    }
    if (prunedCarryIneligible.size > 0) {
      nextHeldCarryLongs = nextHeldCarryLongs.filter(
        (s) => !prunedCarryIneligible.has(normalizeSymbol(s)),
      );
      nextHeldCarryShorts = nextHeldCarryShorts.filter(
        (s) => !prunedCarryIneligible.has(normalizeSymbol(s)),
      );
    }
  }
  if (!csmomRefreshed && csmomEnabled) {
    const prunedCsmomIneligible = new Set<string>();
    for (const sym of [...csmomWeights.keys()]) {
      if (isUnheldIneligible(sym)) {
        csmomWeights.delete(sym);
        prunedCsmomIneligible.add(sym);
        prunedIneligible.push(sym);
      }
    }
    if (prunedCsmomIneligible.size > 0) {
      nextHeldCsmomLongs = nextHeldCsmomLongs.filter(
        (s) => !prunedCsmomIneligible.has(normalizeSymbol(s)),
      );
      nextHeldCsmomShorts = nextHeldCsmomShorts.filter(
        (s) => !prunedCsmomIneligible.has(normalizeSymbol(s)),
      );
    }
  }
  if (!flowAttnRefreshed && flowAttnEnabled) {
    const prunedFlowIneligible = new Set<string>();
    for (const sym of [...flowAttnWeights.keys()]) {
      if (isUnheldIneligible(sym)) {
        flowAttnWeights.delete(sym);
        prunedFlowIneligible.add(sym);
        prunedIneligible.push(sym);
      }
    }
    for (const sym of [...nextPrevEngineEWeights.keys()]) {
      if (isUnheldIneligible(sym)) {
        nextPrevEngineEWeights.delete(sym);
        prunedFlowIneligible.add(sym);
      }
    }
    if (prunedFlowIneligible.size > 0) {
      nextHeldTbfaLongs = nextHeldTbfaLongs.filter(
        (s) => !prunedFlowIneligible.has(normalizeSymbol(s)),
      );
      nextHeldTbfaShorts = nextHeldTbfaShorts.filter(
        (s) => !prunedFlowIneligible.has(normalizeSymbol(s)),
      );
    }
  }
  if (prunedIneligible.length > 0) {
    const uniq = [...new Set(prunedIneligible)];
    ctx.emit(
      'info',
      `[量化组合] 已剔除未通过成熟度/可交易性校验的未持仓缓存标的（${uniq.join('、')}）`,
    );
  }

  // 当本轮既未刷新 Carry、CSMOM 也未刷新 FlowAttn（如仅 Trend 刷新或热切档位）时，保留存量 skippedByMinNotional，
  // 仅更新本轮实际评估过候选集合内的标的，绝不用 Trend-only 小子集覆写全市场跳过列表。
  const evaluatedCandidateSet = new Set(universeCandidates.map((c) => c.symbol));
  const effectiveSkippedByMinNotional =
    carryRefreshed || csmomRefreshed || flowAttnRefreshed
      ? universe.skippedByMinNotional
      : [
          ...new Set([
            ...persisted.skippedByMinNotional.filter((s) => !evaluatedCandidateSet.has(s)),
            ...universe.skippedByMinNotional,
          ]),
        ].sort();

  // 剔除当前账户体量不再支持的最小下单额超标币种（如小资金账户跳过高 minNotional 合约）
  const skippedSet = new Set(effectiveSkippedByMinNotional);
  for (const sym of skippedSet) {
    if (!heldSet.has(sym)) {
      trendWeights.delete(sym);
      carryWeights.delete(sym);
      nextPrevCarryTrancheWeights.delete(sym);
      csmomWeights.delete(sym);
      flowAttnWeights.delete(sym);
      nextPrevEngineEWeights.delete(sym);
    }
  }

  /* --- 4. V5 Dual-Pod 分舱事前协方差控波 + 方向优先回撤制动 + 合并后危机反向 Beta 钳制 --- */
  const breakerInitial = checkCircuitBreakers(config, account.equity, {
    highWaterEquity: highWater,
    dailyRealizedPnl,
  });
  const allowRiskIncrease = !breakerInitial.blocked && ctx.status !== 'safe_mode';

  const riskScaling = computeDualPodPortfolioRiskScaling({
    trendWeights,
    carryWeights,
    csmomWeights,
    flowAttnWeights,
    klines4hBySym,
    topLiquidSymbols: universe.liquidSymbols,
    profile: {
      targetPortAnnVol: profileSpec.targetPortAnnVol,
      ctaScale: profileSpec.ctaScale,
      carryScale: profileSpec.carryScale,
      csmomScale: profileSpec.csmomScale,
      flowAttnScale: profileSpec.flowAttnScale,
      dirVolCapShare: profileSpec.dirVolCapShare,
      dirMinScale: profileSpec.dirMinScale,
      dirMaxScale: profileSpec.dirMaxScale,
      neutTargetMult: profileSpec.neutTargetMult,
      neutMinScale: profileSpec.neutMinScale,
      neutMaxScale: profileSpec.neutMaxScale,
      portVolCeilingMult: profileSpec.portVolCeilingMult,
      neutBudgetShares: profileSpec.neutBudgetShares,
      ddBrakeStartPct: profileSpec.ddBrakeStartPct,
      ddBrakeEndPct: profileSpec.ddBrakeEndPct,
      ddBrakeFloor: profileSpec.ddBrakeFloor,
      ddBrakeDirFloor: profileSpec.ddBrakeDirFloor,
      ddBrakeNeutFloor: profileSpec.ddBrakeNeutFloor,
      maxTotalDrawdownPercent: profileSpec.maxTotalDrawdownPercent,
    },
    equityUsd: account.equity,
    prevHighWaterUsd: Math.max(highWater, persisted.drawdownState?.highWaterEquityUsd ?? 0),
    meanAbsTrendSignal,
    circuitBreakerBlocked: breakerInitial.blocked,
  });

  const nextRegimeSnapshot: PersistedV4RegimeSnapshot = {
    regime: riskScaling.regime,
    regimeLabel: riskScaling.regimeLabel,
    postureSummary: riskScaling.postureSummary,
    meanAbsTrendSignal: riskScaling.meanAbsTrendSignal,
    realizedVolPct: riskScaling.realizedVolPct,
    targetVolPct: riskScaling.targetVolPct,
    volScale: riskScaling.volTargetScale,
    netBetaToBtc: riskScaling.netBetaToBtc,
    dirVolScale: riskScaling.dirVolScale,
    neutVolScale: riskScaling.neutVolScale,
    crisisBetaClampActive: riskScaling.crisisBetaClampActive,
    crisisBetaClampScale: riskScaling.crisisBetaClampScale,
    corr72h: riskScaling.corr72h,
    computedAtMs: nowMs,
  };

  const nextDrawdownState: PersistedV4DrawdownState = {
    highWaterEquityUsd: riskScaling.highWaterEquityUsd,
    currentDrawdownPct: riskScaling.currentDrawdownPct,
    brakeState: riskScaling.drawdownBrakeState,
    brakeScale: riskScaling.ddBrakeScale,
    brakeLabel: riskScaling.drawdownBrakeLabel,
    updatedAtMs: nowMs,
  };

  const profileChanged =
    (persisted.lastAppliedProfile !== null && persisted.lastAppliedProfile !== profileSpec.id) ||
    profileSpecUpgraded;
  const shouldExecuteRebalance =
    trendRefreshed ||
    carryRefreshed ||
    csmomRefreshed ||
    flowAttnRefreshed ||
    profileChanged ||
    eventDefenseTriggerSummary !== null;

  let persistedStateToSave: PersistedV4PortfolioState = {
    version: 3,
    lastTrendRebalanceMs: nextTrendMs,
    lastCarryRebalanceMs: nextCarryMs,
    lastCsmomRebalanceMs: nextCsmomMs,
    lastFlowAttnRebalanceMs: nextFlowAttnMs,
    lastAppliedProfile: profileSpec.id,
    heldCarryLongs: nextHeldCarryLongs,
    heldCarryShorts: nextHeldCarryShorts,
    heldCsmomLongs: nextHeldCsmomLongs,
    heldCsmomShorts: nextHeldCsmomShorts,
    heldTbfaLongs: nextHeldTbfaLongs,
    heldTbfaShorts: nextHeldTbfaShorts,
    cachedTrendWeights: weightMapToRecord(trendWeights),
    cachedCarryWeights: weightMapToRecord(carryWeights),
    cachedCsmomWeights: weightMapToRecord(csmomWeights),
    cachedFlowAttnWeights: weightMapToRecord(flowAttnWeights),
    prevCarryTrancheWeights: weightMapToRecord(nextPrevCarryTrancheWeights),
    prevEngineEWeights: weightMapToRecord(nextPrevEngineEWeights),
    crisisClampActive: riskScaling.crisisBetaClampActive,
    urgentMarketNotionalUsd:
      persisted.executionStats.urgentMarketNotionalUsd ?? persisted.urgentMarketNotionalUsd ?? 0,
    regimeSnapshot: nextRegimeSnapshot,
    drawdownState: nextDrawdownState,
    executionStats: persisted.executionStats,
    skippedByMinNotional: effectiveSkippedByMinNotional,
    aiOverlaySnapshot: persisted.aiOverlaySnapshot ?? null,
    lastAiEventDefenseMs: persisted.lastAiEventDefenseMs ?? 0,
    lastUpdatedAt: new Date(nowMs).toISOString(),
  };

  if (
    shouldExecuteRebalance ||
    persisted.lastAppliedProfile === null ||
    prunedStopped.length > 0 ||
    prunedIneligible.length > 0 ||
    hysteresisPruned
  ) {
    writeV4PortfolioState(traderId, persistedStateToSave);
  }

  /* --- 5. 若所有应刷新引擎因数据不足未能产出有效更新，退回静默巡检 --- */
  if (!shouldExecuteRebalance) {
    triggerNonBlockingOpenFundingWarm(ctx, exchangeKey, localPositions, nowMs);
    const nextTrendHours = Math.max(0, (nextTrendMs + trendIntervalMs - nowMs) / 3_600_000);
    const nextCarryHours = Math.max(0, (nextCarryMs + carryIntervalMs - nowMs) / 3_600_000);
    const nextFlowAttnHours = flowAttnEnabled
      ? Math.max(0, (nextFlowAttnMs + flowAttnIntervalMs - nowMs) / 3_600_000)
      : 0;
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
      reasoning:
        `量化组合静默巡检期（距下次 24h 四引擎调仓约 ${nextTrendHours.toFixed(1)}h / ` +
        `资金费 ${nextCarryHours.toFixed(1)}h / 资金流 ${nextFlowAttnHours.toFixed(1)}h），保持当前持仓与交易所硬止损不动。`,
    }));

    progress.systemPrompt = `AutoQuant 量化组合（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎分舱控波 · ${profileSpec.label} · 零 LLM · ${universe.capitalTier.tierLabel}）`;
    progress.userPrompt = '4h 中间巡检周期：未触发有效引擎换仓，仅核对净值与交易所保护单，不发调仓单。';
    progress.cotTrace =
      `【量化组合 #${cycleNumber} · ${PORTFOLIO_QUANT_ENGINE_VERSION} 静默巡检】\n` +
      `档位：${profileSpec.label}（总杠杆 ≤${profileSpec.maxGrossLeverage}x） · 当前净值：$${account.equity.toFixed(2)} · 活跃持仓：${localPositions.length} 个\n` +
      `距下次 24h 趋势/资金费/资金流调仓：约 ${nextTrendHours.toFixed(1)} 小时 / ${nextCarryHours.toFixed(1)} 小时 / ${nextFlowAttnHours.toFixed(1)} 小时`;
    progress.rawResponse = JSON.stringify({
      mode: 'portfolio_quant',
      engineVersion: 3,
      profile: profileSpec.id,
      patrolOnly: true,
      nextTrendHours: Number(nextTrendHours.toFixed(2)),
      nextCarryHours: Number(nextCarryHours.toFixed(2)),
      nextFlowAttnHours: Number(nextFlowAttnHours.toFixed(2)),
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
      `[量化组合 #${cycleNumber}] 静默巡检（持仓 ${localPositions.length} 个，距四引擎换仓 ${nextTrendHours.toFixed(1)}h / 资金费 ${nextCarryHours.toFixed(1)}h）`;
    ctx.emit('info', patrolMsg);
    return patrolMsg;
  }

  /* --- 6. 组装行情快照并生成 V5 四引擎两段式净额调仓计划 --- */
  const snapshotBySymbol = new Map<string, MarketSnapshot>();
  const allRelevantSyms = new Set<string>([
    ...heldSet,
    ...trendWeights.keys(),
    ...carryWeights.keys(),
    ...csmomWeights.keys(),
    ...flowAttnWeights.keys(),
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

  const openViews = localPositions.map((row) => ctx.toPositionView(row, snapshotBySymbol));
  const openSideBySym = new Map<string, 'long' | 'short'>();
  const openViewBySym = new Map<string, PositionView>();
  for (const view of openViews) {
    const norm = normalizeSymbol(view.symbol);
    if (norm) {
      openSideBySym.set(norm, view.side);
      openViewBySym.set(norm, view);
    }
  }

  /* --- 6.5 可选 AI 投委协同叠加层（默认关闭 = 0 Token；开启时跨四引擎严格有界钳制 + Fail-Open） --- */
  let effectiveTrendWeights: Map<string, number> = trendWeights;
  let effectiveCarryWeights: Map<string, number> = carryWeights;
  let effectiveCsmomWeights: Map<string, number> = csmomWeights;
  let effectiveFlowAttnWeights: Map<string, number> = flowAttnWeights;
  let effectiveDualPodWeights: {
    trend: Map<string, number>;
    carry: Map<string, number>;
    csmom: Map<string, number>;
    flowAttn: Map<string, number>;
  } = {
    trend: riskScaling.scaledSleeves.trend,
    carry: riskScaling.scaledSleeves.carry,
    csmom: riskScaling.scaledSleeves.csmom,
    flowAttn: riskScaling.scaledSleeves.flowAttn,
  };
  let finalEffectiveRiskScale = riskScaling.effectiveRiskScale;
  let aiOutcome: V4AiOverlayOutcome | null = null;
  let freshAiSnapshot: PersistedV4AiOverlaySnapshot | null = null;

  const effectiveMaxMarginUsage =
    Number.isFinite(config.riskControl.maxMarginUsage) && config.riskControl.maxMarginUsage > 0
      ? Math.min(config.riskControl.maxMarginUsage, profileSpec.maxMarginUsage)
      : profileSpec.maxMarginUsage;
  const effectiveMaxPositions = Math.min(
    config.riskControl.maxPositions,
    universe.capitalTier.maxPositions,
  );
  const rebalanceProfileParams = {
    profileId: profileSpec.id,
    label: profileSpec.label,
    maxGrossLeverage: profileSpec.maxGrossLeverage,
    ctaScale: profileSpec.ctaScale,
    carryScale: profileSpec.carryScale,
    csmomScale: profileSpec.csmomScale,
    flowAttnScale: profileSpec.flowAttnScale,
    maxSingleWeight: profileSpec.maxSingleWeight,
    catastropheStopPct: profileSpec.catastropheStopPct,
    catastropheStopVolMult: profileSpec.catastropheStopVolMult,
    catastropheStopMinPct: profileSpec.catastropheStopMinPct,
    catastropheStopMaxPct: profileSpec.catastropheStopMaxPct,
    defaultLeverage: profileSpec.defaultLeverage,
    maxLeverage: profileSpec.maxLeverage,
    deadbandRatio: profileSpec.deadbandRatio,
    minTradeDeltaUsd: profileSpec.minTradeDeltaUsd,
    maxMarginUsage: effectiveMaxMarginUsage,
    makerFirstEnabled: profileSpec.makerFirstEnabled,
  };
  const dailyVolOfSym = (sym: string): number | null => {
    const bars = klines4hBySym.get(sym);
    return bars && bars.length > 0 ? computeDailyVol4h(bars) : null;
  };

  if (aiAssistOn && ctx.model) {
    const overlayMode: 'rebalance' | 'event_defense' =
      eventDefenseTriggerSummary !== null ? 'event_defense' : 'rebalance';
    // 先用纯数学底座做零副作用预演，精准识别哪些标的真会进入前 maxPositions 仓下单/调仓，哪些仅是候补
    const previewPlan = buildV4RebalancePlan({
      cycleNumber,
      equityUsd: account.equity,
      profile: rebalanceProfileParams,
      maxPositions: effectiveMaxPositions,
      trendWeights: effectiveTrendWeights,
      carryWeights: effectiveCarryWeights,
      csmomWeights: effectiveCsmomWeights,
      flowAttnWeights: effectiveFlowAttnWeights,
      dualPodWeights: effectiveDualPodWeights,
      effectiveRiskScale: finalEffectiveRiskScale,
      dailyVolOf: dailyVolOfSym,
      openPositions: openViews,
      markPriceOf: (sym) => priceBySym.get(sym) ?? null,
      minNotionalOf: safeMinNotionalOf,
      exchangeMaxLeverageOf: (sym) => ctx.exchangeMaxLeverageOf(sym),
      allowRiskIncrease: eventDefenseTriggerSummary !== null ? false : allowRiskIncrease,
      trendRefreshed,
      carryRefreshed,
      csmomRefreshed,
      flowAttnRefreshed,
      regimeLabel: riskScaling.regimeLabel,
      skippedByMinNotional: effectiveSkippedByMinNotional,
    });
    const previewAllocBySym = new Map(
      previewPlan.allocations.map((a) => [normalizeSymbol(a.symbol) || a.symbol, a]),
    );

    const candidateSyms = new Set<string>([
      ...riskScaling.scaledSleeves.trend.keys(),
      ...riskScaling.scaledSleeves.carry.keys(),
      ...riskScaling.scaledSleeves.csmom.keys(),
      ...riskScaling.scaledSleeves.flowAttn.keys(),
      ...(overlayMode === 'event_defense' ? heldSet : []),
    ]);

    const candidates: V4AiCandidateBrief[] = [];
    for (const sym of candidateSyms) {
      const tC = riskScaling.scaledSleeves.trend.get(sym) ?? 0;
      const cC = riskScaling.scaledSleeves.carry.get(sym) ?? 0;
      const mC = riskScaling.scaledSleeves.csmom.get(sym) ?? 0;
      const fC = riskScaling.scaledSleeves.flowAttn.get(sym) ?? 0;
      const netW = tC + cC + mC + fC;
      const openView = openViewBySym.get(sym);
      if (Math.abs(netW) < 0.005 && !openView) continue;
      const bars = klines4hBySym.get(sym);
      const stats = summarizeKlineStatsForAi(bars);
      const dVol = bars && bars.length > 0 ? computeDailyVol4h(bars) : null;
      const fHist = funding7dBySym.get(sym);
      let funding7dPct: number | null = null;
      if (fHist && fHist.length > 0) {
        const sumF = fHist.reduce((acc, p) => acc + (Number.isFinite(p.fundingRate) ? p.fundingRate : 0), 0);
        funding7dPct = sumF * 100;
      } else {
        const fb = fundingFallbackBySym.get(sym);
        if (typeof fb === 'number' && Number.isFinite(fb)) funding7dPct = fb * 21 * 100;
      }
      const side: 'long' | 'short' =
        Math.abs(netW) >= 0.005 ? (netW >= 0 ? 'long' : 'short') : (openView?.side ?? 'long');
      const previewAlloc = previewAllocBySym.get(sym);
      let plannedAction: V4AiCandidateBrief['plannedAction'] = 'bench';
      let selectionTier: V4AiCandidateBrief['selectionTier'] = 'bench';
      if (previewAlloc && previewAlloc.action !== 'skip_min') {
        if (previewAlloc.action === 'open_long' || previewAlloc.action === 'open_short') {
          plannedAction = 'open';
          selectionTier = 'selected';
        } else if (previewAlloc.action === 'add') {
          plannedAction = 'add';
          selectionTier = 'selected';
        } else if (previewAlloc.action === 'reduce') {
          plannedAction = 'reduce';
          selectionTier = 'selected';
        } else if (previewAlloc.action === 'flip') {
          plannedAction = 'flip';
          selectionTier = 'selected';
        } else if (previewAlloc.action === 'hold') {
          plannedAction = 'hold';
          selectionTier = 'selected';
        } else if (previewAlloc.action === 'close') {
          plannedAction = 'close';
          selectionTier = 'bench';
        }
      }
      candidates.push({
        symbol: sym,
        side,
        netWeight: netW,
        trendContribution: tC,
        carryContribution: cC,
        csmomContribution: mC,
        flowAttnContribution: fC,
        ret24hPct: stats.ret24hPct,
        ret5dPct: stats.ret5dPct,
        ret7dPct: stats.ret7dPct,
        dd30dPct: stats.dd30dPct,
        dailyVolPct: dVol !== null ? dVol * 100 : null,
        funding7dPct,
        isOpen: openView !== undefined,
        openPnlPct: openView ? openView.unrealizedPnlPercent : null,
        selectionTier,
        plannedAction,
      });
    }

    // 优先把「拟入选」标的排在前面，确保事件雷达与爆仓流聚焦真实要交易的仓位
    const candList = [
      ...candidates.filter((c) => c.selectionTier === 'selected').map((c) => c.symbol),
      ...candidates.filter((c) => c.selectionTier !== 'selected').map((c) => c.symbol),
    ];
    const eventRadarContext =
      getSharedEventRadar()?.buildPromptEventContext(candList, nowMs)?.summaryLine ?? null;
    const intelBriefText = formatV4IntelBriefText(
      getSharedIntelHub().queryBrief({ scope: 'all', limit: 6 }, nowMs),
    );
    const derivativesFlowText = formatV4DerivativesFlowText(candList, nowMs);
    const resolvedModelLabel = ctx.modelLabel?.trim() || 'AI';

    aiOutcome = await evaluateV4AiOverlay({
      mode: overlayMode,
      cycleNumber,
      profileLabel: profileSpec.label,
      equityUsd: account.equity,
      currentDrawdownPct: riskScaling.currentDrawdownPct,
      realizedVolPct: riskScaling.realizedVolPct,
      targetVolPct: riskScaling.targetVolPct,
      volScale: riskScaling.volTargetScale,
      ddBrakeScale: riskScaling.ddBrakeScale,
      regimeLabel: riskScaling.regimeLabel,
      netBetaToBtc: riskScaling.netBetaToBtc,
      maxPositions: effectiveMaxPositions,
      candidates,
      eventRadarContext,
      intelBriefText,
      derivativesFlowText,
      criticalTriggerSummary: eventDefenseTriggerSummary,
      model: ctx.model,
      modelLabel: resolvedModelLabel,
      nowMs,
    });

    if (aiOutcome.status === 'applied' || aiOutcome.status === 'event_defense') {
      // 将第 4 引擎 FlowAttn 独有标的键以 0 权重并入 knownSymbols 检查集，确保四引擎全部标的均可接受 AI 有界钳制且不污染 csmom
      const csmomWithFlowKeys = new Map<string, number>(csmomWeights);
      for (const sym of flowAttnWeights.keys()) {
        if (!csmomWithFlowKeys.has(sym)) csmomWithFlowKeys.set(sym, 0);
      }
      const clamped = clampAndApplyV4AiOverlay({
        mode: overlayMode,
        payload: {
          portfolioRiskMultiplier: aiOutcome.portfolioRiskMultiplier,
          marketRegimeVerdict: aiOutcome.marketRegimeVerdict,
          summary: aiOutcome.summary,
          adjustments: aiOutcome.adjustments,
        },
        trendWeights,
        carryWeights,
        csmomWeights: csmomWithFlowKeys,
        openSymbols: heldSet,
      });
      const multBySym = new Map<string, number>();
      for (const adj of clamped.appliedAdjustments) {
        multBySym.set(adj.symbol, adj.multiplier);
      }
      const scaleWeightMap = (src: ReadonlyMap<string, number>, riskMult: number): Map<string, number> => {
        const out = new Map<string, number>();
        for (const [sym, w] of src.entries()) {
          const m = (multBySym.get(sym) ?? 1.0) * riskMult;
          const next = w * m;
          if (Number.isFinite(next) && Math.abs(next) > 1e-8) {
            out.set(sym, Math.sign(w) * Math.abs(next));
          }
        }
        return out;
      };

      effectiveTrendWeights = clamped.trendWeights;
      effectiveCarryWeights = clamped.carryWeights;
      effectiveCsmomWeights = clamped.csmomWeights;
      effectiveFlowAttnWeights = scaleWeightMap(flowAttnWeights, 1.0);
      effectiveDualPodWeights = {
        trend: scaleWeightMap(riskScaling.scaledSleeves.trend, clamped.portfolioRiskMultiplier),
        carry: scaleWeightMap(riskScaling.scaledSleeves.carry, clamped.portfolioRiskMultiplier),
        csmom: scaleWeightMap(riskScaling.scaledSleeves.csmom, clamped.portfolioRiskMultiplier),
        flowAttn: scaleWeightMap(riskScaling.scaledSleeves.flowAttn, clamped.portfolioRiskMultiplier),
      };
      finalEffectiveRiskScale = riskScaling.effectiveRiskScale * clamped.portfolioRiskMultiplier;
      freshAiSnapshot = {
        ...aiOutcome.snapshot,
        portfolioRiskMultiplier: clamped.portfolioRiskMultiplier,
        adjustments: clamped.appliedAdjustments,
        vetoCount: clamped.vetoCount,
        cutCount: clamped.cutCount,
        boostCount: clamped.boostCount,
      };
      ctx.emit(
        'info',
        `[量化组合 AI投委 · ${resolvedModelLabel}] ${aiOutcome.marketRegimeVerdict} · 风险乘数 ×${clamped.portfolioRiskMultiplier.toFixed(2)} · 否决 ${clamped.vetoCount} / 减半 ${clamped.cutCount} / 增权 ${clamped.boostCount}（${(aiOutcome.latencyMs / 1000).toFixed(1)}s）`,
      );
    } else {
      freshAiSnapshot = aiOutcome.snapshot;
      ctx.emit(
        'warn',
        `[量化组合 AI投委 · ${resolvedModelLabel}] ${aiOutcome.summary}`,
      );
    }

    if (aiOutcome.promptTokens !== null) progress.promptTokens = aiOutcome.promptTokens;
    if (aiOutcome.completionTokens !== null) progress.completionTokens = aiOutcome.completionTokens;
    if (aiOutcome.cachedTokens !== null) progress.cachedTokens = aiOutcome.cachedTokens;
    if (aiOutcome.reasoningTokens !== null) progress.reasoningTokens = aiOutcome.reasoningTokens;

    persistedStateToSave = {
      ...persistedStateToSave,
      aiOverlaySnapshot: freshAiSnapshot,
      ...(eventDefenseTriggerSummary !== null ? { lastAiEventDefenseMs: nowMs } : {}),
      lastUpdatedAt: new Date().toISOString(),
    };
    writeV4PortfolioState(traderId, persistedStateToSave);
  }

  const plan = buildV4RebalancePlan({
    cycleNumber,
    equityUsd: account.equity,
    profile: rebalanceProfileParams,
    maxPositions: effectiveMaxPositions,
    trendWeights: effectiveTrendWeights,
    carryWeights: effectiveCarryWeights,
    csmomWeights: effectiveCsmomWeights,
    flowAttnWeights: effectiveFlowAttnWeights,
    dualPodWeights: effectiveDualPodWeights,
    effectiveRiskScale: finalEffectiveRiskScale,
    dailyVolOf: dailyVolOfSym,
    openPositions: openViews,
    markPriceOf: (sym) => priceBySym.get(sym) ?? null,
    minNotionalOf: safeMinNotionalOf,
    exchangeMaxLeverageOf: (sym) => ctx.exchangeMaxLeverageOf(sym),
    allowRiskIncrease: eventDefenseTriggerSummary !== null ? false : allowRiskIncrease,
    trendRefreshed,
    carryRefreshed,
    csmomRefreshed,
    flowAttnRefreshed,
    regimeLabel: riskScaling.regimeLabel,
    skippedByMinNotional: effectiveSkippedByMinNotional,
  });

  const allDecisions: Decision[] = [
    ...plan.exitDecisions,
    ...plan.entryDecisions,
    ...plan.holdDecisions,
  ];
  progress.systemPrompt = aiOutcome
    ? aiOutcome.systemPrompt
    : `AutoQuant 量化组合（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎分舱控波 · ${profileSpec.label} · 零 LLM · ${universe.capitalTier.tierLabel}）`;
  progress.userPrompt = aiOutcome
    ? aiOutcome.userPrompt
    : `可用池：中性池 ${universe.carrySymbols.length} 币（K=${universe.capitalTier.carryK}，7d中位量+30d成熟度+小资金平权）/ 宏观趋势 ${universe.trendSymbols.length} 币（Top12主流）；` +
      `趋势 ${trendRefreshed ? '已重算' : '复用缓存'} · 资金费 ${carryRefreshed ? '已重算' : '复用缓存'} · 动量 ${csmomRefreshed ? '已重算' : '复用缓存'} · 资金流 ${flowAttnRefreshed ? '已重算' : '复用缓存'}；` +
      `Dual-Pod（方向 ${riskScaling.dirVolScale.toFixed(2)}x / 中性 ${riskScaling.neutVolScale.toFixed(2)}x · 危机钳制 ${riskScaling.crisisBetaClampActive ? `×${riskScaling.crisisBetaClampScale.toFixed(2)}` : '关'} · 回撤制动 ${riskScaling.ddBrakeScale.toFixed(2)}x · ${riskScaling.regimeLabel}）。`;
  progress.cotTrace = aiOutcome
    ? `${aiOutcome.cotTrace}\n\n${plan.auditReport}`
    : plan.auditReport;
  progress.rawResponse = JSON.stringify({
    mode: 'portfolio_quant',
    engineVersion: 3,
    profile: profileSpec.id,
    capitalTier: universe.capitalTier,
    regime: nextRegimeSnapshot,
    drawdown: nextDrawdownState,
    crisisClampActive: riskScaling.crisisBetaClampActive,
    ...(freshAiSnapshot ? { aiOverlay: freshAiSnapshot } : {}),
    summary: {
      ...plan.summary,
      skippedByMinNotional: effectiveSkippedByMinNotional,
      skippedByMaturity: universe.skippedByMaturity,
    },
    allocations: plan.allocations,
  });
  progress.decisions = allDecisions;
  progress.candidateSymbols = Array.from(allRelevantSyms).slice(0, 60);
  progress.aiLatencyMs = aiOutcome ? aiOutcome.latencyMs : Date.now() - startedAt;

  /* --- 7. 两段式风控审查与执行（先平/减释放保证金与槽位，再加/开） --- */
  state.phase = 'execute';
  const executionLog: ExecutionLogEntry[] = [];
  let exitsTaken = 0;
  let entriesTaken = 0;
  let openExecCount = 0;
  let addExecCount = 0;
  let reduceExecCount = 0;
  let closeExecCount = 0;
  let riskRejected = 0;

  const allocBySym = new Map<string, V4TargetAllocation>();
  for (const a of plan.allocations) allocBySym.set(a.symbol, a);
  const executedChanges: V4RebalanceSummaryNotifyInput['topChanges'] = [];

  const hasExecutable = plan.exitDecisions.length > 0 || plan.entryDecisions.length > 0;
  let finalEquityUsd = account.equity;

  if (hasExecutable) {
    // 清理本轮调仓前可能残留的智能执行事件，确保只统计本轮调仓腿
    ctx.drainSmartExecutionEvents?.();

    // V5 资金费结算冲击黑窗守卫（00:00/08:00/16:00 UTC 前后 [T-15s, T+20s] 且 |nextFundingRate| >= 5bp，仅非测试生产等待 ≤20s）
    const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
    if (!isTestEnv && !ctx.isStopping?.()) {
      const plannedSymbols = [
        ...new Set([...plan.exitDecisions, ...plan.entryDecisions].map((d) => d.symbol)),
      ];
      const blackout = computeFundingShockBlackoutDelayMs(Date.now(), plannedSymbols);
      if (blackout.delayMs > 0) {
        ctx.emit(
          'info',
          `[量化组合] 命中 8h 资金费冲击黑窗（${blackout.shockSymbols.slice(0, 5).join('、')} |rate|≥5bp），暂避 ${(blackout.delayMs / 1000).toFixed(1)}s 后再执行调仓。`,
        );
        let remaining = blackout.delayMs;
        while (remaining > 0 && !ctx.isStopping?.()) {
          const step = Math.min(200, remaining);
          await new Promise<void>((resolve) => setTimeout(resolve, step));
          remaining -= step;
        }
      }
    }

    const makerBudgetMs =
      typeof ctx.makerPatienceBudgetMs === 'number' &&
      Number.isFinite(ctx.makerPatienceBudgetMs) &&
      ctx.makerPatienceBudgetMs >= 0
        ? ctx.makerPatienceBudgetMs
        : V4_CYCLE_MAKER_PATIENCE_BUDGET_MS;
    let makerPatienceUsedMs = 0;
    let makerBudgetExhaustedNotified = false;
    let stoppedEarlyNotified = false;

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
      return { freshAccount, freshLocal, freshPosMap, freshBreaker, freshHighWater };
    };

    const recordStoppedRemaining = (remainingList: readonly Decision[]) => {
      if (remainingList.length === 0) return;
      if (!stoppedEarlyNotified) {
        stoppedEarlyNotified = true;
        ctx.emit(
          'info',
          `[量化组合] 检测到停机请求，已中止本轮剩余 ${remainingList.length} 腿调仓，已成交仓位保护单均已就位。`,
        );
      }
      for (const pending of remainingList) {
        executionLog.push({
          action: pending.action,
          symbol: pending.symbol,
          status: 'skipped',
          detail: '检测到停机请求，跳过剩余调仓腿。',
        });
      }
    };

    const recordBatchOutcome = (
      decision: Decision,
      outcome: ExecutionLogEntry,
      freshPosMap: Map<string, PositionView>,
    ) => {
      executionLog.push(outcome);
      if (outcome.status !== 'ok') return;
      const normSym = normalizeSymbol(decision.symbol) || decision.symbol;
      const lev = Math.max(1, decision.leverage || profileSpec.defaultLeverage);
      const marginUsd = Math.round((Math.abs(decision.positionSizeUsd || 0) / lev) * 100) / 100;
      const sideHint = openSideBySym.get(normSym) ?? freshPosMap.get(normSym)?.side;
      if (isCloseAction(decision.action)) {
        exitsTaken += 1;
        closeExecCount += 1;
      } else if (isResizeAction(decision.action) && decision.action === 'reduce_position') {
        exitsTaken += 1;
        reduceExecCount += 1;
      } else if (decision.action === 'add_to_position') {
        entriesTaken += 1;
        addExecCount += 1;
      } else if (isOpenAction(decision.action)) {
        entriesTaken += 1;
        openExecCount += 1;
      }
      executedChanges.push({
        symbol: normSym,
        actionLabel: actionLabelForDecision(decision, sideHint),
        marginUsd,
        sleeveTag: sleeveTagForAllocation(allocBySym.get(normSym)),
      });
    };

    const runBatch = async (
      phase: 'exit' | 'entry',
      batch: readonly Decision[],
      entriesAlreadyTaken: number,
    ) => {
      if (batch.length === 0) return;
      if (ctx.isStopping?.()) {
        recordStoppedRemaining(batch);
        return;
      }

      // 仅用短锁完成批次状态核对与风控审批（不持锁睡眠）
      const reviewResult = await ctx.withExchangeWriteLock(async () => {
        if (ctx.isStopping?.()) return null;
        const { freshAccount, freshLocal, freshPosMap, freshHighWater } = await readFreshState();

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
          // 对齐 V5 安全逐仓杠杆公式 floor(100 / (stopPct * 1.45 + 1.0))（最高 4x）：
          minLiquidationToStopMultiple: 1.4,
          // 量化组合由 rebalancer.ts 统一管控 16 币分散仓位、minNotional 与最小变动额；
          // 稳健档单币止损风险可低至 0.25%–0.4% 权益，传 0 避免单币风控下限误拒合法多空对冲腿
          minRiskBudgetRatio: 0,
        });
        return { verdict, freshPosMap, freshHighWater, availableBalance: freshAccount.availableBalance };
      });

      if (!reviewResult) {
        recordStoppedRemaining(batch);
        return;
      }

      const { verdict, freshPosMap, freshHighWater, availableBalance } = reviewResult;

      for (const r of verdict.rejected) {
        riskRejected += 1;
        executionLog.push({
          action: r.decision.action,
          symbol: r.decision.symbol,
          status: 'rejected',
          detail: r.reason,
        });
      }

      if (verdict.approved.length === 0) return;

      // V5 Smart Execution 2.0 并发两段式批量通道（生产由 AutoTrader 注入；单测 mock 未注入时无损回退串行回调）
      if (typeof ctx.executeSmartBatch === 'function') {
        const phasePatienceMs =
          makerBudgetMs === 0
            ? 0
            : phase === 'exit'
              ? V5_EXIT_PATIENCE_MS
              : V5_ENTRY_PATIENCE_MS;
        const batchOutcomes = await ctx.executeSmartBatch({
          phase,
          decisions: verdict.approved,
          snapshots: snapshotBySymbol,
          ...(phase === 'entry' ? { availableMarginUsd: availableBalance } : {}),
          freshHighWater,
          config,
          patienceMs: phasePatienceMs,
        });
        for (const item of batchOutcomes) {
          recordBatchOutcome(item.decision, item.outcome, freshPosMap);
        }
        return;
      }

      for (let i = 0; i < verdict.approved.length; i += 1) {
        const rawDecision = verdict.approved[i]!;
        if (ctx.isStopping?.()) {
          recordStoppedRemaining(verdict.approved.slice(i));
          break;
        }

        if (ctx.positionModeBlocked !== null) {
          executionLog.push({
            action: rawDecision.action,
            symbol: rawDecision.symbol,
            status: 'skipped',
            detail: ctx.positionModeBlocked,
          });
          continue;
        }

        // 串行兼容路径：累计 Maker 耐心达到上限（默认 90s）后剩余腿切立即市价直达
        let decision = rawDecision;
        if (decision.executionPolicy === 'maker_first' && makerPatienceUsedMs >= makerBudgetMs) {
          decision = { ...decision, executionPolicy: 'market' };
          if (!makerBudgetExhaustedNotified) {
            makerBudgetExhaustedNotified = true;
            ctx.emit(
              'info',
              `[量化组合] 本轮累计 Maker 挂单耗时已达 ${(makerBudgetMs / 1000).toFixed(0)}s 上限，剩余调仓腿自动切换立即市价执行。`,
            );
          }
        }
        const trackMakerElapsed = decision.executionPolicy === 'maker_first';
        const legStartedAt = Date.now();

        await ctx.withExchangeWriteLock(async () => {
          if (ctx.isStopping?.()) {
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: '检测到停机请求，跳过剩余调仓腿。',
            });
            return;
          }

          const riskIncreasing =
            isOpenAction(decision.action) || decision.action === 'add_to_position';
          let legAvailableBalance: number | null = null;
          if (riskIncreasing) {
            const latestAcct = await ctx.broker.getAccountState();
            legAvailableBalance = latestAcct.availableBalance;
            const legDailyPnl = tradeStore.realizedPnlToday(traderId);
            const legBreaker = checkCircuitBreakers(config, latestAcct.equity, {
              highWaterEquity: freshHighWater,
              dailyRealizedPnl: legDailyPnl,
            });
            if (legBreaker.blocked || ctx.status === 'safe_mode') {
              executionLog.push({
                action: decision.action,
                symbol: decision.symbol,
                status: 'skipped',
                detail: legBreaker.blocked
                  ? legBreaker.reason
                  : '当前处于安全模式，暂停新开与加仓。',
              });
              return;
            }
          }

          const normSym = normalizeSymbol(decision.symbol) || decision.symbol;

          try {
            if (isCloseAction(decision.action)) {
              const outcome = await ctx.executeClose(decision, 'model_decision');
              recordBatchOutcome(decision, outcome, freshPosMap);
            } else if (isResizeAction(decision.action) && decision.action === 'reduce_position') {
              const outcome = await ctx.executeReduce(decision);
              recordBatchOutcome(decision, outcome, freshPosMap);
            } else if (decision.action === 'add_to_position') {
              const outcome = await ctx.executeAdd(decision);
              recordBatchOutcome(decision, outcome, freshPosMap);
            } else if (isOpenAction(decision.action)) {
              const avail =
                legAvailableBalance ?? (await ctx.broker.getAccountState()).availableBalance;
              const outcome = await ctx.executeOpen(
                decision,
                snapshotBySymbol.get(normSym),
                avail,
              );
              recordBatchOutcome(decision, outcome, freshPosMap);
            }
          } catch (error) {
            const detail = (error as Error).message;
            ctx.emit('error', `[量化组合] ${decision.action} ${decision.symbol} 执行失败：${detail}`);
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
        });

        if (trackMakerElapsed) {
          makerPatienceUsedMs += Math.max(0, Date.now() - legStartedAt);
        }
      }
    };

    // Phase 1：全部清仓（含反手先平）与减仓（紧急市价先行 → Maker 并发 35s）
    await runBatch('exit', plan.exitDecisions, 0);
    // Phase 2：全部加仓与新开（含反手后新开），读取释放后的保证金并预留防并发 -2019（Maker 并发 40s + 即刻 SL）
    await runBatch('entry', plan.entryDecisions, 0);

    // 调仓收尾刷新账户与权益快照
    await ctx.withExchangeWriteLock(async () => {
      const endAccount = await ctx.broker.getAccountState();
      finalEquityUsd = endAccount.equity;
      const endPositions = await ctx.effectivePositions();
      await ctx.recordEquity(endAccount, endPositions);
    });

    // 汇总并持久化本轮 Maker-First 智能执行质量统计（含独立 urgentMarketNotionalUsd）
    const smartEvents = ctx.drainSmartExecutionEvents?.() ?? [];
    if (smartEvents.length > 0) {
      const updatedStats = accumulateSmartExecutionStats(
        persistedStateToSave.executionStats,
        smartEvents,
        Date.now(),
      );
      persistedStateToSave = {
        ...persistedStateToSave,
        executionStats: updatedStats,
        urgentMarketNotionalUsd: updatedStats.urgentMarketNotionalUsd ?? 0,
        lastUpdatedAt: new Date().toISOString(),
      };
      writeV4PortfolioState(traderId, persistedStateToSave);
    }
  } else {
    const endAccount = await ctx.broker.getAccountState();
    finalEquityUsd = endAccount.equity;
    const endPositions = await ctx.effectivePositions();
    await ctx.recordEquity(endAccount, endPositions);
  }

  // 非阻塞预热当前最新开放持仓的模拟盘历史资金费缓存
  const postOpenPositions = positionStore.open(traderId);
  triggerNonBlockingOpenFundingWarm(ctx, exchangeKey, postOpenPositions, Date.now());

  /* --- 8. Telegram v3 单张组合调仓汇总卡（仅在有实际调仓成交时发送，零逐腿刷屏） --- */
  if (exitsTaken > 0 || entriesTaken > 0) {
    try {
      const notifier = getTelegramNotifier();
      if (notifier) {
        const sleevesRefreshed: string[] = [];
        if (carryRefreshed) sleevesRefreshed.push('资金费');
        if (trendRefreshed) sleevesRefreshed.push('趋势');
        if (csmomRefreshed) sleevesRefreshed.push('动量');
        if (flowAttnRefreshed) sleevesRefreshed.push('资金流');
        if (sleevesRefreshed.length === 0 && profileChanged) {
          sleevesRefreshed.push(profileSpecUpgraded ? '档位参数升级' : '档位切换');
        }

        const openAccruedFundingUsd =
          ctx.isDryRun && postOpenPositions.length > 0
            ? computeOpenAccruedFundingSync({
                exchangeKey,
                positions: postOpenPositions,
              }).totalAccruedUsd
            : null;

        const topChanges = [...executedChanges]
          .sort((a, b) => b.marginUsd - a.marginUsd)
          .slice(0, 5);

        const execStats = persistedStateToSave.executionStats;
        notifier.notifyV4RebalanceSummary({
          traderId,
          traderName: ctx.trader.name,
          dryRun: ctx.isDryRun,
          profileLabel: profileSpec.label,
          cycleNumber,
          equityUsd: finalEquityUsd,
          grossLeverage: plan.summary.grossLeverage,
          maxGrossLeverage: profileSpec.maxGrossLeverage,
          netExposurePct: plan.summary.netExposure * 100,
          regimeLabel: riskScaling.regimeLabel,
          postureSummary: riskScaling.postureSummary,
          realizedVolPct: riskScaling.realizedVolPct,
          targetVolPct: riskScaling.targetVolPct,
          drawdownBrakeLabel: riskScaling.drawdownBrakeLabel,
          drawdownBrakeScale: riskScaling.ddBrakeScale,
          crisisBetaClampActive: riskScaling.crisisBetaClampActive,
          dirVolScale: riskScaling.dirVolScale,
          neutVolScale: riskScaling.neutVolScale,
          sleevesRefreshed,
          openCount: openExecCount,
          addCount: addExecCount,
          reduceCount: reduceExecCount,
          closeCount: closeExecCount,
          holdCount: plan.summary.holdCount,
          makerFillRatePct: resolveMakerFillRatePct(execStats),
          estimatedFeeSavedUsd: execStats.estimatedFeeSavedUsd,
          openAccruedFundingUsd,
          netOffsetTotalUsd: plan.summary.netOffsetTotalUsd,
          ...(freshAiSnapshot
            ? {
                aiOverlay: {
                  modelLabel: freshAiSnapshot.modelLabel,
                  status: freshAiSnapshot.status,
                  portfolioRiskMultiplier: freshAiSnapshot.portfolioRiskMultiplier,
                  marketRegimeVerdict: freshAiSnapshot.marketRegimeVerdict,
                  summary: freshAiSnapshot.summary,
                  vetoCount: freshAiSnapshot.vetoCount,
                  cutCount: freshAiSnapshot.cutCount,
                  boostCount: freshAiSnapshot.boostCount,
                  eventTriggered: freshAiSnapshot.eventTriggered,
                },
              }
            : {}),
          topChanges,
        });
      }
    } catch {
      /* Telegram 通知异常绝不阻断主交易周期 */
    }
  }

  progress.executionLog = executionLog;

  const aiTag = freshAiSnapshot
    ? ` · AI投委 ×${freshAiSnapshot.portfolioRiskMultiplier.toFixed(2)}(${freshAiSnapshot.status === 'fallback' ? '降级纯量化' : `否决${freshAiSnapshot.vetoCount}/减半${freshAiSnapshot.cutCount}/增权${freshAiSnapshot.boostCount}`})`
    : '';
  const summaryMsg =
    `[量化组合 #${cycleNumber}] 目标 ${plan.summary.targetCount} 币（总杠杆 ${plan.summary.grossLeverage.toFixed(2)}x，` +
    `净敞口 ${plan.summary.netExposure >= 0 ? '+' : ''}${(plan.summary.netExposure * 100).toFixed(1)}%，${riskScaling.regimeLabel}${aiTag}）：` +
    `平/减 ${exitsTaken} · 开/加 ${entriesTaken} · 静默持仓 ${plan.summary.holdCount}` +
    (riskRejected > 0 ? ` · 风控拒单 ${riskRejected}` : '');
  ctx.emit('info', summaryMsg);
  return summaryMsg;
}
