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
  appendV4AiHistory,
  buildV4RebalancePlan,
  clampAndApplyV4AiOverlay,
  computeCarrySleeveWeights,
  computeCsmomSleeveWeights,
  computeDailyVol4h,
  computeDualPodPortfolioRiskScaling,
  computeEffectiveBudgetSharesFromScaledSleeves,
  computeEffectiveMinNotionalUsd,
  computeExAntePortfolioVol,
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
  recordV4SleeveAttributionEvent,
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
  type PersistedV4ScaledSleeves,
  type PersistedV4SleeveNumericMap,
  type V4AiCandidateBrief,
  type V4AiOverlayOutcome,
  type V4SleeveId,
  type V4TargetAllocation,
  type V4UniverseCandidate,
} from '../v4/index.js';
import type { BrokerPort } from './brokerPort.js';
import type { CycleFailurePhase } from './cycleFailures.js';
import {
  evaluateFourSleevePhaseLock,
  evaluatePrimaryRebalanceSlot,
  FUNDING_BLACKOUT_MAX_DELAY_MS,
  FUNDING_BLACKOUT_POST_MS,
  FUNDING_BLACKOUT_PRE_MS,
  FUNDING_SETTLEMENT_INTERVAL_MS,
  PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
} from './cycleSchedule.js';
import {
  PAPER_MAKER_FEE_RATE,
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
  /** 可选预热交易所真实杠杆上限回调（缺省时自动按 `broker.getMaxLeverage` 首轮预热并缓存）。 */
  prefetchLeverageCaps?: (symbols: readonly string[]) => Promise<void>;
  /** 可选实时盘口微结构提供器（缺省在币安流下零权重读取共享 `@bookTicker` 缓存）。 */
  getOrderBookMicrostructure?: (
    symbol: string,
  ) => { spreadBps: number | null; topDepthUsd: number | null } | null;
  /** 可选短退避重试钩子：当本 `UTC 04:00` 槽位仍有引擎未补齐时通知宿主短退避同槽补齐。 */
  requestShortRetry?: (delayMs: number, reason: string) => void;
}

/** 单轮 V4 多腿调仓累计 Maker 耐心上限（90s）：串行回退路径防 16–20 腿调仓把停机/守卫拖到 4–5 分钟。 */
export const V4_CYCLE_MAKER_PATIENCE_BUDGET_MS = 90_000;

/** 异常资金费率门槛（5bp）：命中资金费黑窗与临近结算微排序。 */
const FUNDING_SHOCK_RATE_THRESHOLD = 0.0005; // 5 bp
/** 临近 8h 结算资金费平仓微排序观察窗（结算前 10 分钟）。 */
export const FUNDING_MICRO_ORDER_WINDOW_MS = 10 * 60_000;
/** 收息 `>= 5bp` 平仓腿允许延后等待至结算后 `T+20s` 的最大结算前剩余时长（90s）。 */
export const FUNDING_RECEIVER_DEFER_MAX_WAIT_MS = 90_000;
/** `UTC 04:00` 主调仓槽位定时器早触发容差（60s，防止微抖提前几秒漏判或双发）。 */
const PRIMARY_SLOT_EARLY_TOLERANCE_MS = 60_000;
/** 单引擎首轮失败的同轮短退避补齐间隔（生产 2s，测试环境 0ms）。 */
const SLEEVE_IN_CYCLE_RETRY_DELAY_MS = 2_000;
/** 启动/首轮预热 `leverageBracket` 的进程内缓存 TTL（6h）。 */
const LEVERAGE_CAP_CACHE_TTL_MS = 6 * 3_600_000;

/**
 * 纯函数判定是否命中资金费结算冲击黑窗（`[T-15s, T+20s]` around 00:00/08:00/16:00 UTC 且存在 `|nextFundingRate| >= 5bp` 标的）。
 * 返回需要等待的毫秒数（最大 `FUNDING_BLACKOUT_MAX_DELAY_MS = PRE + POST = 35,000ms`，绝不在 `T+8s` 冲击窗内醒来）；未命中返回 0。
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
    delayMs: Math.min(FUNDING_BLACKOUT_MAX_DELAY_MS, Math.ceil(rawWaitMs)),
    shockSymbols,
  };
}

/**
 * 纯函数：由一档实时盘口快照计算点差（bps）与顶档双边深度（USDT）；缺失或非法时安全返回 `null`。
 */
export function computeOrderBookMicrostructure(
  bbo: { bidPrice: number; askPrice: number; bidQty?: number; askQty?: number } | null | undefined,
): { spreadBps: number | null; topDepthUsd: number | null } {
  if (!bbo || !Number.isFinite(bbo.bidPrice) || !Number.isFinite(bbo.askPrice)) {
    return { spreadBps: null, topDepthUsd: null };
  }
  if (!(bbo.bidPrice > 0) || !(bbo.askPrice >= bbo.bidPrice)) {
    return { spreadBps: null, topDepthUsd: null };
  }
  const mid = (bbo.bidPrice + bbo.askPrice) / 2;
  const spreadBps =
    mid > 0 ? Math.round(((bbo.askPrice - bbo.bidPrice) / mid) * 10_000 * 100) / 100 : null;
  const bidQty =
    typeof bbo.bidQty === 'number' && Number.isFinite(bbo.bidQty) && bbo.bidQty > 0
      ? bbo.bidQty
      : 0;
  const askQty =
    typeof bbo.askQty === 'number' && Number.isFinite(bbo.askQty) && bbo.askQty > 0
      ? bbo.askQty
      : 0;
  const topDepthUsd =
    bidQty > 0 || askQty > 0
      ? Math.round((bidQty * bbo.bidPrice + askQty * bbo.askPrice) * 100) / 100
      : null;
  return { spreadBps, topDepthUsd };
}

export interface FundingExitPartition {
  /** 临近结算且付息 `>= 5bp` 的优先平仓/减仓腿（按付息率降序，抢在结算前平仓免付息）。 */
  payerUrgentExits: Decision[];
  /** 常规平仓/减仓腿（`|rate| < 5bp` 或非临近结算窗口）。 */
  normalExits: Decision[];
  /** 临近结算且收息 `>= 5bp` 的延后平仓/减仓腿（按收息率升序，延后至结算后 `T+20s` 平仓先收息）。 */
  receiverDeferredExits: Decision[];
  /** 若需显式等待至结算后 `T+20s` 再平收息仓，返回目标时间戳（ms）；否则返回 `null`。 */
  deferUntilMs: number | null;
}

/**
 * 纯函数（#312 P1-3 H2）：临近 8h 资金费结算（`00:00/08:00/16:00 UTC` 前 `<= windowMs`）时对 `|rate| >= 5bp` 平仓/减仓腿微排序：
 * - 付息方（多头遇 `rate >= +5bp` 或空头遇 `rate <= -5bp`）归入 `payerUrgentExits` 优先结算前执行；
 * - 收息方（多头遇 `rate <= -5bp` 或空头遇 `rate >= +5bp`）归入 `receiverDeferredExits`，
 *   当距结算 `<= maxDeferWaitMs`（默认 90s）时延后至 `T + 20s` 结算后执行以落袋收息。
 */
export function partitionAndOrderExitsByFunding(input: {
  exitDecisions: readonly Decision[];
  nowMs: number;
  openSideBySym: ReadonlyMap<string, 'long' | 'short'>;
  getFundingRate: (symbol: string) => number | null | undefined;
  windowMs?: number;
  maxDeferWaitMs?: number;
}): FundingExitPartition {
  const { exitDecisions, nowMs, openSideBySym, getFundingRate } = input;
  if (!Number.isFinite(nowMs) || exitDecisions.length === 0) {
    return {
      payerUrgentExits: [],
      normalExits: [...exitDecisions],
      receiverDeferredExits: [],
      deferUntilMs: null,
    };
  }
  const windowMs =
    typeof input.windowMs === 'number' && Number.isFinite(input.windowMs) && input.windowMs > 0
      ? input.windowMs
      : FUNDING_MICRO_ORDER_WINDOW_MS;
  const maxDeferWaitMs =
    typeof input.maxDeferWaitMs === 'number' &&
    Number.isFinite(input.maxDeferWaitMs) &&
    input.maxDeferWaitMs > 0
      ? input.maxDeferWaitMs
      : FUNDING_RECEIVER_DEFER_MAX_WAIT_MS;

  const prevSettlement = Math.floor(nowMs / FUNDING_SETTLEMENT_INTERVAL_MS) * FUNDING_SETTLEMENT_INTERVAL_MS;
  const nextSettlement = prevSettlement + FUNDING_SETTLEMENT_INTERVAL_MS;
  const msUntilNext = nextSettlement - nowMs;

  if (!(msUntilNext > 0 && msUntilNext <= windowMs)) {
    return {
      payerUrgentExits: [],
      normalExits: [...exitDecisions],
      receiverDeferredExits: [],
      deferUntilMs: null,
    };
  }

  const payerScored: Array<{ decision: Decision; payRate: number; idx: number }> = [];
  const normalExits: Decision[] = [];
  const receiverScored: Array<{ decision: Decision; payRate: number; idx: number }> = [];

  for (let i = 0; i < exitDecisions.length; i += 1) {
    const decision = exitDecisions[i]!;
    const sym = normalizeSymbol(decision.symbol) || decision.symbol;
    const side: 'long' | 'short' | undefined =
      decision.action === 'close_long'
        ? 'long'
        : decision.action === 'close_short'
          ? 'short'
          : openSideBySym.get(sym);
    const rate = getFundingRate(sym);
    if (!side || typeof rate !== 'number' || !Number.isFinite(rate)) {
      normalExits.push(decision);
      continue;
    }
    const signedPayRate = (side === 'long' ? 1 : -1) * rate;
    if (signedPayRate >= FUNDING_SHOCK_RATE_THRESHOLD) {
      payerScored.push({ decision, payRate: signedPayRate, idx: i });
    } else if (signedPayRate <= -FUNDING_SHOCK_RATE_THRESHOLD) {
      receiverScored.push({ decision, payRate: signedPayRate, idx: i });
    } else {
      normalExits.push(decision);
    }
  }

  payerScored.sort((a, b) => (b.payRate !== a.payRate ? b.payRate - a.payRate : a.idx - b.idx));
  receiverScored.sort((a, b) => (b.payRate !== a.payRate ? b.payRate - a.payRate : a.idx - b.idx));

  const receiverDeferredExits = receiverScored.map((x) => x.decision);
  const deferUntilMs =
    receiverDeferredExits.length > 0 && msUntilNext <= maxDeferWaitMs
      ? nextSettlement + FUNDING_BLACKOUT_POST_MS
      : null;

  return {
    payerUrgentExits: payerScored.map((x) => x.decision),
    normalExits,
    receiverDeferredExits,
    deferUntilMs,
  };
}

/** 按 `traderId` 隔离缓存已预热的交易所杠杆上限（避免首轮 5x 子账号 7x 腿被单腿硬砍）。 */
const warmedLeverageCapByTrader = new Map<
  number,
  Map<string, { cap: number | null; fetchedAtMs: number }>
>();

/** 单测隔离专用：清空 `portfolioQuantCycle` 进程内预热杠杆档位缓存。 */
export function clearV4LeverageCapCacheForTest(): void {
  warmedLeverageCapByTrader.clear();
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
  extraCounts?: { driftCappedCount?: number; skippedOpenCount?: number },
): PersistedV4ExecutionStats {
  const extraDrift = Math.max(0, Math.floor(extraCounts?.driftCappedCount ?? 0));
  const extraSkippedOpen = Math.max(0, Math.floor(extraCounts?.skippedOpenCount ?? 0));
  if (events.length === 0 && extraDrift === 0 && extraSkippedOpen === 0) return prev;
  let totalOrders = prev.totalOrders;
  let makerFills = prev.makerFills;
  let makerPartialFills = prev.makerPartialFills;
  let takerFallbacks = prev.takerFallbacks;
  let urgentMarketOrders = prev.urgentMarketOrders;
  let makerNotionalUsd = prev.makerNotionalUsd;
  let takerNotionalUsd = prev.takerNotionalUsd;
  let urgentMarketNotionalUsd = prev.urgentMarketNotionalUsd ?? 0;
  let driftCappedCount = prev.driftCappedCount ?? 0;
  let skippedOpenCount = prev.skippedOpenCount ?? 0;
  let estimatedFeeSavedUsd = prev.estimatedFeeSavedUsd;

  let batchMakerNotional = 0;
  let batchTotalNotional = 0;
  let batchMakerOrders = 0;
  let batchMakerEligible = 0;
  let eventSkippedCount = 0;

  for (const ev of events) {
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

    if (ev.outcome === 'skipped') {
      eventSkippedCount += 1;
      continue;
    }

    totalOrders += 1;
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

  driftCappedCount += Math.max(extraDrift, eventSkippedCount);
  skippedOpenCount += extraSkippedOpen;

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
    driftCappedCount,
    skippedOpenCount,
    estimatedFeeSavedUsd: Math.round(estimatedFeeSavedUsd * 10_000) / 10_000,
    lastRebalanceMakerPct,
    updatedAtMs: nowMs,
  };
}

type SleeveWeightSource =
  | PersistedV4ScaledSleeves
  | {
      trend: ReadonlyMap<string, number>;
      carry: ReadonlyMap<string, number>;
      csmom: ReadonlyMap<string, number>;
      flowAttn: ReadonlyMap<string, number>;
    };

function readSleeveWeight(
  source: SleeveWeightSource | null | undefined,
  sleeve: V4SleeveId,
  symbol: string,
): number {
  if (!source) return 0;
  const bucket = source[sleeve];
  const raw =
    bucket instanceof Map ? bucket.get(symbol) : (bucket as Record<string, number>)[symbol];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function resolveSymbolSleeveShares(
  symbol: string,
  side: 'long' | 'short' | undefined,
  sources: ReadonlyArray<SleeveWeightSource | null | undefined>,
): Partial<Record<V4SleeveId, number>> {
  const normSym = normalizeSymbol(symbol) || symbol;
  const sign = side === 'long' ? 1 : side === 'short' ? -1 : 0;
  for (const src of sources) {
    if (!src) continue;
    const raw: Record<V4SleeveId, number> = {
      trend: readSleeveWeight(src, 'trend', normSym),
      carry: readSleeveWeight(src, 'carry', normSym),
      csmom: readSleeveWeight(src, 'csmom', normSym),
      flowAttn: readSleeveWeight(src, 'flowAttn', normSym),
    };
    if (sign !== 0) {
      const aligned: Partial<Record<V4SleeveId, number>> = {};
      let alignedSum = 0;
      for (const id of ['trend', 'carry', 'csmom', 'flowAttn'] as const) {
        const w = raw[id];
        if (w * sign > 1e-8) {
          aligned[id] = Math.abs(w);
          alignedSum += Math.abs(w);
        }
      }
      if (alignedSum > 1e-8) return aligned;
    }
    const absShares: Partial<Record<V4SleeveId, number>> = {};
    let absSum = 0;
    for (const id of ['trend', 'carry', 'csmom', 'flowAttn'] as const) {
      const a = Math.abs(raw[id]);
      if (a > 1e-8) {
        absShares[id] = a;
        absSum += a;
      }
    }
    if (absSum > 1e-8) return absShares;
  }
  return { carry: 1 };
}

function isDriftCappedLogDetail(detail: string): boolean {
  return /逆向漂移超上限|entry_drift_capped|drift_capped|driftCapped/i.test(detail);
}

async function sleepWithAbort(ms: number, isStopping?: () => boolean): Promise<void> {
  let remaining = Math.max(0, Math.ceil(ms));
  while (remaining > 0 && !isStopping?.()) {
    const step = Math.min(200, remaining);
    await new Promise<void>((resolve) => setTimeout(resolve, step));
    remaining -= step;
  }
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
 * 执行一轮 AutoQuant V5 四引擎分舱控波全天候机构组合量化决策与调仓。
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
    /** 可选确定性当前时间戳（ms，缺省 `Date.now()`；用于精确测试 `UTC 04:00` 相位与资金费微排序）。 */
    nowMs?: number;
  },
): Promise<string> {
  const startedAt = Date.now();
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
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
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
      ? input.nowMs
      : startedAt;
  const exchangeKey = resolveExchangeKey(ctx);
  const profileId = inferPortfolioQuantProfile(config);
  const profileSpec = portfolioQuantProfileFor(profileId);

  /* --- 0. P0-1：UTC 04:00 主调仓槽锚定 + 四引擎同相锁（非换仓 4h 周期走零 REST 权重静默巡检） --- */
  const persisted = readV4PortfolioState(traderId);
  const heldSet = new Set(localPositions.map((p) => normalizeSymbol(p.symbol) ?? p.symbol));
  const recentTrades = tradeStore.list(traderId, 120);
  const csmomEnabled = profileSpec.csmomScale > 0;
  const flowAttnEnabled = profileSpec.flowAttnScale > 0;

  const phaseLock = evaluateFourSleevePhaseLock({
    nowMs,
    lastTrendRebalanceMs: persisted.lastTrendRebalanceMs,
    lastCarryRebalanceMs: persisted.lastCarryRebalanceMs,
    lastCsmomRebalanceMs: persisted.lastCsmomRebalanceMs,
    lastFlowAttnRebalanceMs: persisted.lastFlowAttnRebalanceMs,
    csmomEnabled,
    flowAttnEnabled,
    anchorUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
    earlyToleranceMs: PRIMARY_SLOT_EARLY_TOLERANCE_MS,
  });

  let needTrendRefresh = phaseLock.needTrend;
  const needCarryRefresh = phaseLock.needCarry;
  const needCsmomRefresh = phaseLock.needCsmom;
  const needFlowAttnRefresh = phaseLock.needFlowAttn;
  if (phaseLock.desynced) {
    ctx.emit(
      'info',
      `[量化组合] 检测到本槽位（${new Date(phaseLock.currentSlotMs).toISOString().slice(0, 16)}Z）存在未补齐引擎` +
        `（趋势=${needTrendRefresh ? '待补' : '就绪'} / 资金费=${needCarryRefresh ? '待补' : '就绪'} / ` +
        `动量=${needCsmomRefresh ? '待补' : '就绪'} / 资金流=${needFlowAttnRefresh ? '待补' : '就绪'}），将同槽补齐并锁回 UTC 04:00 同相`,
    );
  }
  // P1 冷升级相位锁（v1/v2 -> v3）：存量机器人首次刷新 CSMOM 或 FlowAttn 时同轮协同重算 Trend
  // （V4_CTA_MAJORS 已在 preScreenedSet，0 额外 REST 权重），使四引擎永久锁在同一 UTC 04:00 相位并立得 meanAbsTrendSignal。
  if (
    (persisted.lastCsmomRebalanceMs === 0 && needCsmomRefresh) ||
    (persisted.lastFlowAttnRebalanceMs === 0 && needFlowAttnRefresh)
  ) {
    needTrendRefresh = true;
  }
  const nextHoursForSlot = (lastMs: number): number => {
    const ev = evaluatePrimaryRebalanceSlot({
      nowMs,
      lastRebalanceMs: lastMs,
      anchorUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
      earlyToleranceMs: PRIMARY_SLOT_EARLY_TOLERANCE_MS,
    });
    return ev.due ? 0 : Math.max(0, (ev.nextSlotMs - nowMs) / 3_600_000);
  };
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

    const nextTrendHours = nextHoursForSlot(persisted.lastTrendRebalanceMs);
    const nextCarryHours = nextHoursForSlot(persisted.lastCarryRebalanceMs);
    const nextCsmomHours = csmomEnabled ? nextHoursForSlot(persisted.lastCsmomRebalanceMs) : 0;
    const nextFlowAttnHours = flowAttnEnabled
      ? nextHoursForSlot(persisted.lastFlowAttnRebalanceMs)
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
        `量化组合静默巡检期（锚定 UTC 04:00 主调仓槽，距下次四引擎同相调仓约 ${nextTrendHours.toFixed(1)}h / ` +
        `资金费 ${nextCarryHours.toFixed(1)}h / 资金流 ${nextFlowAttnHours.toFixed(1)}h），保持当前持仓与交易所硬止损不动。`,
    }));

    progress.systemPrompt = `AutoQuant 量化组合（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎分舱控波 · ${profileSpec.label} · 零 LLM）`;
    progress.userPrompt =
      '4h 中间巡检周期：未到 UTC 04:00 四引擎主调仓槽，零行情 REST 请求，仅核对净值与交易所保护单。';
    progress.cotTrace =
      `【量化组合 #${cycleNumber} · ${PORTFOLIO_QUANT_ENGINE_VERSION} 静默巡检】\n` +
      `档位：${profileSpec.label}（目标控波 ${Math.round(profileSpec.targetPortAnnVol * 100)}% · 总杠杆 ≤${profileSpec.maxGrossLeverage}x） · 当前净值：$${account.equity.toFixed(2)} · 活跃持仓：${localPositions.length} 个\n` +
      `距下次 UTC 04:00 四引擎调仓：趋势 ${nextTrendHours.toFixed(1)}h · 资金费 ${nextCarryHours.toFixed(1)}h · 动量 ${nextCsmomHours.toFixed(1)}h · 资金流 ${nextFlowAttnHours.toFixed(1)}h\n` +
      '说明：中间 4h 周期不重新拉取全市场行情、不发调仓单，防止灾难硬止损触发后过早接回下跌标的并节省 REST 权重。';
    progress.rawResponse = JSON.stringify({
      mode: 'portfolio_quant',
      engineVersion: 3,
      profile: profileSpec.id,
      patrolOnly: true,
      primarySlotUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
      currentSlotMs: phaseLock.currentSlotMs,
      nextSlotMs: phaseLock.nextSlotMs,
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
    stepSize?: number;
    minQty?: number;
    status: string;
    onboardDate?: number;
  }

  const lotStepSizeOfSym = (sym: string): number | null => {
    const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
    return info && Number.isFinite(info.stepSize) && info.stepSize > 0 ? info.stepSize : null;
  };

  const minQtyOfSym = (sym: string): number | null => {
    const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
    return info && Number.isFinite(info.minQty) && info.minQty > 0 ? info.minQty : null;
  };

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
    const effectiveMin = computeEffectiveMinNotionalUsd(baseMin, mark, info.stepSize, info.minQty);
    const minLot = Math.max(
      Number.isFinite(info.minQty) && info.minQty > 0 ? info.minQty : 0,
      Number.isFinite(info.stepSize) && info.stepSize > 0 ? info.stepSize : 0,
    );
    const lotFloorUsd =
      mark !== undefined && Number.isFinite(mark) && mark > 0 && minLot > 0
        ? Math.ceil(minLot * mark * 1.02 * 100) / 100
        : 0;
    return Math.max(effectiveMin, lotFloorUsd);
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
      ...(Number.isFinite(info.stepSize) && info.stepSize > 0 ? { stepSize: info.stepSize } : {}),
      ...(Number.isFinite(info.minQty) && info.minQty > 0 ? { minQty: info.minQty } : {}),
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

  const resolveMicrostructureFor = (
    sym: string,
  ): { spreadBps: number | null; topDepthUsd: number | null } | null => {
    if (typeof ctx.getOrderBookMicrostructure === 'function') {
      return ctx.getOrderBookMicrostructure(sym);
    }
    if (exchangeKey === 'binance') {
      const bbo = getSharedMarketStreams().getBookTicker(sym, 60_000, nowMs);
      if (bbo) return computeOrderBookMicrostructure(bbo);
    }
    return null;
  };

  const buildUniverseSelection = () => {
    const candidates: V4UniverseCandidate[] = [];
    for (const sym of preScreenedSet) {
      const row = stageAMap.get(sym);
      if (!row) continue;
      const isHeld = heldSet.has(sym);
      const bars = klines4hBySym.get(sym);
      const micro = resolveMicrostructureFor(sym);
      const microFields = {
        ...(micro && micro.spreadBps !== null ? { spreadBps: micro.spreadBps } : {}),
        ...(micro && micro.topDepthUsd !== null ? { topDepthUsd: micro.topDepthUsd } : {}),
      };
      const lotFields = {
        ...(row.stepSize !== undefined ? { stepSize: row.stepSize } : {}),
        ...(row.minQty !== undefined ? { minQty: row.minQty } : {}),
      };

      if (bars && bars.length > 0) {
        const medianDailyVol = computeMedianDailyDollarVol(bars);
        if (medianDailyVol === null && !isHeld) continue;
        candidates.push({
          symbol: sym,
          price: row.price,
          avgDailyDollarVolUsd: medianDailyVol ?? row.quoteVol24h,
          minNotionalUsd: row.minNotionalUsd,
          ...lotFields,
          ...microFields,
          status: row.status,
          bars4hCount: bars.length,
          ...(row.onboardDate !== undefined ? { onboardDate: row.onboardDate } : {}),
        });
      } else if (isHeld) {
        // 已持仓标的在单币 K 线失败时仍保留估值与退出通道，绝不造孤儿仓
        candidates.push({
          symbol: sym,
          price: row.price,
          avgDailyDollarVolUsd: Math.max(row.quoteVol24h, profileSpec.minDailyDollarVolUsd),
          minNotionalUsd: row.minNotionalUsd,
          ...lotFields,
          ...microFields,
          status: row.status,
          ...(row.onboardDate !== undefined ? { onboardDate: row.onboardDate } : {}),
        });
      }
      // 新开仓候选若 4h K 线失败或未拉取，绝不用 24h 成交量伪造 7d 中位量
    }

    const selection = selectV4Universe({
      candidates,
      equityUsd: account.equity,
      minDailyDollarVolUsd: profileSpec.minDailyDollarVolUsd,
      heldSymbols: heldSet,
      nowMs,
    });
    return { candidates, selection };
  };

  let { candidates: universeCandidates, selection: universe } = buildUniverseSelection();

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

  /* --- 3. 纯函数计算 V5 四引擎目标权重（Carry 3.0 24h 分批 + Trend 3.0 + CSMOM 5d + FlowAttn + 同槽短退避补齐） --- */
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

  const runDueSleeves = () => {
    const btcKlines4h = klines4hBySym.get('BTCUSDT') ?? null;

    if (needTrendRefresh && !trendRefreshed && universe.trendSymbols.length > 0) {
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

    if (needCsmomRefresh && !csmomRefreshed && universe.carrySymbols.length > 0) {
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

    if (needCarryRefresh && !carryRefreshed && universe.carrySymbols.length > 0) {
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

    if (needFlowAttnRefresh && !flowAttnRefreshed && universe.carrySymbols.length > 0) {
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
  };

  runDueSleeves();

  // P0-1 四引擎同相锁短退避同槽补齐：任一应刷新引擎首轮失败（如瞬间拉数缺失）时先短退避重试 1 次，力争同轮完成四引擎内部轧差
  const collectMissedDueSleeves = (): string[] => {
    const missed: string[] = [];
    if (needTrendRefresh && !trendRefreshed) missed.push('趋势');
    if (needCarryRefresh && !carryRefreshed) missed.push('资金费');
    if (needCsmomRefresh && !csmomRefreshed) missed.push('动量');
    if (needFlowAttnRefresh && !flowAttnRefreshed) missed.push('资金流');
    return missed;
  };

  const missedFirstPass = collectMissedDueSleeves();
  if (missedFirstPass.length > 0 && !ctx.isStopping?.()) {
    ctx.emit(
      'warn',
      `[量化组合] 本槽（${new Date(phaseLock.currentSlotMs).toISOString().slice(0, 16)}Z）部分引擎首轮未完成（${missedFirstPass.join('、')}），短退避同槽补齐重试`,
    );
    if (!isTestEnv) {
      await sleepWithAbort(SLEEVE_IN_CYCLE_RETRY_DELAY_MS, ctx.isStopping);
    }
    if (!ctx.isStopping?.()) {
      const missingKlineSyms = [...symbolsNeedingKlines].filter(
        (sym) => (klines4hBySym.get(sym)?.length ?? 0) < V4_MIN_LISTING_BARS_4H,
      );
      if (missingKlineSyms.length > 0) {
        await mapWithConcurrency(missingKlineSyms, 4, async (sym) => {
          try {
            const bars = await fetch4hKlinesShared(ctx.market, exchangeKey, sym, {
              nowMs,
              limit: 390,
              bypassCache: true,
            });
            if (bars.length > 0) klines4hBySym.set(sym, bars);
          } catch {
            /* 重试仍失败则保留旧槽位时间戳待下次短退避同槽补齐 */
          }
        });
        const rebuilt = buildUniverseSelection();
        universeCandidates = rebuilt.candidates;
        universe = rebuilt.selection;
      }
      if (needCarryRefresh && !carryRefreshed && universe.carrySymbols.length > 0) {
        const missingFundingSyms = universe.carrySymbols.filter(
          (sym) => (funding7dBySym.get(sym)?.length ?? 0) === 0,
        );
        if (missingFundingSyms.length > 0) {
          await mapWithConcurrency(missingFundingSyms, 4, async (sym) => {
            try {
              const rows = await fetch7dFundingShared(ctx.market, exchangeKey, sym, {
                nowMs,
                bypassCache: true,
              });
              if (rows.length > 0) funding7dBySym.set(sym, rows);
            } catch {
              /* 保留旧槽位时间戳待同槽补齐 */
            }
          });
        }
      }
      runDueSleeves();
    }
  }

  // 检查同槽补齐后是否仍有未完成引擎：严格保留旧时间戳绝不强行推进，防止单引擎永久失步
  const stillPendingSlotSleeves: string[] = [];
  if (
    evaluatePrimaryRebalanceSlot({
      nowMs,
      lastRebalanceMs: nextTrendMs,
      anchorUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
      earlyToleranceMs: PRIMARY_SLOT_EARLY_TOLERANCE_MS,
    }).due
  ) {
    stillPendingSlotSleeves.push('趋势');
  }
  if (
    evaluatePrimaryRebalanceSlot({
      nowMs,
      lastRebalanceMs: nextCarryMs,
      anchorUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
      earlyToleranceMs: PRIMARY_SLOT_EARLY_TOLERANCE_MS,
    }).due
  ) {
    stillPendingSlotSleeves.push('资金费');
  }
  if (
    csmomEnabled &&
    evaluatePrimaryRebalanceSlot({
      nowMs,
      lastRebalanceMs: nextCsmomMs,
      anchorUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
      earlyToleranceMs: PRIMARY_SLOT_EARLY_TOLERANCE_MS,
    }).due
  ) {
    stillPendingSlotSleeves.push('动量');
  }
  if (
    flowAttnEnabled &&
    evaluatePrimaryRebalanceSlot({
      nowMs,
      lastRebalanceMs: nextFlowAttnMs,
      anchorUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
      earlyToleranceMs: PRIMARY_SLOT_EARLY_TOLERANCE_MS,
    }).due
  ) {
    stillPendingSlotSleeves.push('资金流');
  }
  if (stillPendingSlotSleeves.length > 0) {
    const reason = `本槽（${new Date(phaseLock.currentSlotMs).toISOString().slice(0, 16)}Z）仍有引擎未补齐（${stillPendingSlotSleeves.join('、')}），保留旧槽位时间戳待短退避同槽补齐`;
    ctx.emit('warn', `[量化组合] ${reason}`);
    ctx.requestShortRetry?.(5 * 60_000, reason);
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

  // 剔除当前账户体量不再支持的最小下单额超标币种与实时盘口微结构不达标币种（已持仓豁免，保障退出跟踪）
  const skippedByMicrostructure = universe.skippedByMicrostructure ?? [];
  if (skippedByMicrostructure.length > 0) {
    ctx.emit(
      'info',
      `[量化组合] 实时盘口微结构地板拦截 ${skippedByMicrostructure.length} 个纸薄/宽点差新开候选：${skippedByMicrostructure.slice(0, 8).join('、')}`,
    );
  }
  const skippedSet = new Set([...effectiveSkippedByMinNotional, ...skippedByMicrostructure]);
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

  const alignedTargetVolPct = Math.round(profileSpec.targetPortAnnVol * 1000) / 10;
  let nextRegimeSnapshot: PersistedV4RegimeSnapshot = {
    regime: riskScaling.regime,
    regimeLabel: riskScaling.regimeLabel,
    postureSummary: riskScaling.postureSummary,
    meanAbsTrendSignal: riskScaling.meanAbsTrendSignal,
    realizedVolPct: riskScaling.realizedVolPct,
    targetVolPct: alignedTargetVolPct,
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
    scaledSleeves: persisted.scaledSleeves ?? null,
    finalTargetWeights: persisted.finalTargetWeights ?? {},
    sleeveEffectiveScales: persisted.sleeveEffectiveScales ?? null,
    effectiveBudgetShares: persisted.effectiveBudgetShares ?? null,
    sleeveAttribution: persisted.sleeveAttribution,
    aiHistory: persisted.aiHistory ?? [],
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
    const nextTrendHours = nextHoursForSlot(nextTrendMs);
    const nextCarryHours = nextHoursForSlot(nextCarryMs);
    const nextFlowAttnHours = flowAttnEnabled ? nextHoursForSlot(nextFlowAttnMs) : 0;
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

  /* --- 6.2 P1-3 H3：启动/首轮预热 `leverageBracket`（如端口提供，防 5x 子账号首轮 7x 腿被单腿硬砍） --- */
  let traderLeverageCache = warmedLeverageCapByTrader.get(traderId);
  if (!traderLeverageCache) {
    traderLeverageCache = new Map();
    warmedLeverageCapByTrader.set(traderId, traderLeverageCache);
  }
  const leverageWarmSyms = [...allRelevantSyms].filter((sym) => {
    const ctxCap = ctx.exchangeMaxLeverageOf(sym);
    if (ctxCap !== null && Number.isFinite(ctxCap) && ctxCap > 0) return false;
    const hit = traderLeverageCache!.get(sym);
    return !hit || nowMs - hit.fetchedAtMs >= LEVERAGE_CAP_CACHE_TTL_MS;
  });
  if (leverageWarmSyms.length > 0 && !ctx.isStopping?.()) {
    if (typeof ctx.prefetchLeverageCaps === 'function') {
      await ctx.prefetchLeverageCaps(leverageWarmSyms).catch(() => undefined);
    }
    const stillMissingCaps = leverageWarmSyms.filter((sym) => {
      const ctxCap = ctx.exchangeMaxLeverageOf(sym);
      return !(ctxCap !== null && Number.isFinite(ctxCap) && ctxCap > 0);
    });
    if (stillMissingCaps.length > 0 && typeof ctx.broker.getMaxLeverage === 'function') {
      await mapWithConcurrency(stillMissingCaps, 4, async (sym) => {
        try {
          const cap = await ctx.broker.getMaxLeverage(sym);
          traderLeverageCache!.set(sym, {
            cap: cap !== null && Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : null,
            fetchedAtMs: nowMs,
          });
        } catch {
          /* 杠杆档位读取失败绝不阻断主调仓周期 */
        }
      });
    }
  }
  const resolveExchangeMaxLeverage = (sym: string): number | null => {
    const norm = normalizeSymbol(sym) || sym;
    const fromCtx = ctx.exchangeMaxLeverageOf(norm);
    const cached = traderLeverageCache?.get(norm);
    const fromWarmed =
      cached && nowMs - cached.fetchedAtMs < LEVERAGE_CAP_CACHE_TTL_MS ? cached.cap : null;
    const validCtx = fromCtx !== null && Number.isFinite(fromCtx) && fromCtx > 0 ? fromCtx : null;
    const validWarmed =
      fromWarmed !== null && Number.isFinite(fromWarmed) && fromWarmed > 0 ? fromWarmed : null;
    if (validCtx !== null && validWarmed !== null) return Math.min(validCtx, validWarmed);
    return validCtx ?? validWarmed;
  };

  /* --- 6.5 可选 AI 投委协同叠加层（P0-4 原生四引擎签名 + 穿透死区 + 禁未审 B 表替补 + AI 历史落库） --- */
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
  let aiRiskMultApplied = 1.0;
  let aiVetoedSymbols: string[] = [];
  let aiAllowedTargetSymbols: Set<string> | null = null;
  let aiForceRebalanceSymbols: string[] = [];
  let aiForcePortfolioDefenseRebalance = false;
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
    // 先用纯数学底座做零副作用预演，精准识别哪些标的真会进入前 maxPositions 仓下单/调仓（A 表），哪些仅是候补（B 表）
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
      lotStepSizeOf: lotStepSizeOfSym,
      minQtyOf: minQtyOfSym,
      exchangeMaxLeverageOf: resolveExchangeMaxLeverage,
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
        flowAttnWeight: fC,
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

    const selectedPreviewSymbols = new Set<string>(
      candidates.filter((c) => c.selectionTier === 'selected').map((c) => c.symbol),
    );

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
      targetVolPct: alignedTargetVolPct,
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
        csmomWeights,
        flowAttnWeights,
        dualPodWeights: {
          trend: riskScaling.scaledSleeves.trend,
          carry: riskScaling.scaledSleeves.carry,
          csmom: riskScaling.scaledSleeves.csmom,
          flowAttn: riskScaling.scaledSleeves.flowAttn,
        },
        openSymbols: heldSet,
        rebalanceNeutralPods: true,
      });

      effectiveTrendWeights = clamped.trendWeights;
      effectiveCarryWeights = clamped.carryWeights;
      effectiveCsmomWeights = clamped.csmomWeights;
      effectiveFlowAttnWeights = clamped.flowAttnWeights;
      if (clamped.scaledDualPodWeights) {
        effectiveDualPodWeights = clamped.scaledDualPodWeights;
      }
      aiRiskMultApplied = clamped.portfolioRiskMultiplier;
      finalEffectiveRiskScale = riskScaling.effectiveRiskScale * clamped.portfolioRiskMultiplier;
      aiVetoedSymbols = clamped.vetoedSymbols;
      aiForceRebalanceSymbols = clamped.forceRebalanceSymbols;
      aiForcePortfolioDefenseRebalance = clamped.forcePortfolioDefenseRebalance;
      aiAllowedTargetSymbols = selectedPreviewSymbols.size > 0 ? selectedPreviewSymbols : null;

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
        `[量化组合 AI投委 · ${resolvedModelLabel}] ${aiOutcome.marketRegimeVerdict} · 风险乘数 ×${clamped.portfolioRiskMultiplier.toFixed(2)} · 否决 ${clamped.vetoCount} / 减半 ${clamped.cutCount} / 增权 ${clamped.boostCount}` +
          (clamped.forcePortfolioDefenseRebalance ? ' · 防御穿透死区' : '') +
          `（${(aiOutcome.latencyMs / 1000).toFixed(1)}s）`,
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

    const evalPrices: Record<string, number> = {};
    for (const adj of freshAiSnapshot.adjustments) {
      const px = priceBySym.get(adj.symbol);
      if (px !== undefined && Number.isFinite(px) && px > 0) evalPrices[adj.symbol] = px;
    }
    for (const sym of selectedPreviewSymbols) {
      if (Object.keys(evalPrices).length >= 24) break;
      const px = priceBySym.get(sym);
      if (px !== undefined && Number.isFinite(px) && px > 0) evalPrices[sym] = px;
    }
    const nextAiHistory = appendV4AiHistory(persistedStateToSave.aiHistory, {
      evaluatedAtMs: freshAiSnapshot.evaluatedAtMs || nowMs,
      cycleNumber,
      mode: overlayMode,
      status: freshAiSnapshot.status,
      modelLabel: freshAiSnapshot.modelLabel,
      portfolioRiskMultiplier: freshAiSnapshot.portfolioRiskMultiplier,
      marketRegimeVerdict: freshAiSnapshot.marketRegimeVerdict,
      summary: freshAiSnapshot.summary,
      adjustments: freshAiSnapshot.adjustments,
      vetoCount: freshAiSnapshot.vetoCount,
      cutCount: freshAiSnapshot.cutCount,
      boostCount: freshAiSnapshot.boostCount,
      equityAtEvalUsd: Math.round(account.equity * 100) / 100,
      ...(Object.keys(evalPrices).length > 0 ? { evalPrices } : {}),
      latencyMs: freshAiSnapshot.latencyMs,
      promptTokens: freshAiSnapshot.promptTokens,
      completionTokens: freshAiSnapshot.completionTokens,
    });

    persistedStateToSave = {
      ...persistedStateToSave,
      aiOverlaySnapshot: freshAiSnapshot,
      aiHistory: nextAiHistory,
      ...(eventDefenseTriggerSummary !== null ? { lastAiEventDefenseMs: nowMs } : {}),
      lastUpdatedAt: new Date(nowMs).toISOString(),
    };
    writeV4PortfolioState(traderId, persistedStateToSave);
  }

  const finalRebalanceProfileParams =
    aiRiskMultApplied < 0.9999
      ? {
          ...rebalanceProfileParams,
          maxGrossLeverage:
            Math.round(rebalanceProfileParams.maxGrossLeverage * aiRiskMultApplied * 1000) / 1000,
          maxSingleWeight:
            Math.round(rebalanceProfileParams.maxSingleWeight * aiRiskMultApplied * 1000) / 1000,
        }
      : rebalanceProfileParams;

  const plan = buildV4RebalancePlan({
    cycleNumber,
    equityUsd: account.equity,
    profile: finalRebalanceProfileParams,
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
    lotStepSizeOf: lotStepSizeOfSym,
    minQtyOf: minQtyOfSym,
    exchangeMaxLeverageOf: resolveExchangeMaxLeverage,
    ...(aiVetoedSymbols.length > 0 ? { vetoedSymbols: aiVetoedSymbols } : {}),
    ...(aiAllowedTargetSymbols ? { allowedTargetSymbols: aiAllowedTargetSymbols } : {}),
    ...(aiForceRebalanceSymbols.length > 0 ? { forceRebalanceSymbols: aiForceRebalanceSymbols } : {}),
    ...(aiForcePortfolioDefenseRebalance ? { forceDefenseReduce: true } : {}),
    allowRiskIncrease: eventDefenseTriggerSummary !== null ? false : allowRiskIncrease,
    trendRefreshed,
    carryRefreshed,
    csmomRefreshed,
    flowAttnRefreshed,
    regimeLabel: riskScaling.regimeLabel,
    skippedByMinNotional: effectiveSkippedByMinNotional,
  });

  /* --- 6.8 P0-3 & P1-3 H3：截断后真实事前波动回写 + 同源状态（scaledSleeves/finalTargetWeights/有效预算）持久化 --- */
  const finalTargetWeightsMap = new Map<string, number>();
  for (const alloc of plan.allocations) {
    if (alloc.action === 'close' || alloc.action === 'skip_min') continue;
    if (Number.isFinite(alloc.netWeight) && Math.abs(alloc.netWeight) > 1e-8) {
      finalTargetWeightsMap.set(alloc.symbol, alloc.netWeight);
    }
  }
  const postTruncVol =
    finalTargetWeightsMap.size > 0
      ? computeExAntePortfolioVol(finalTargetWeightsMap, klines4hBySym)
      : null;
  const postTruncRealizedVolPct = postTruncVol
    ? Math.round(postTruncVol.exAnteAnnVol * 1000) / 10
    : 0;
  const postTruncNetBeta = postTruncVol
    ? (postTruncVol.netBetaToBtc ?? riskScaling.netBetaToBtc)
    : 0;

  nextRegimeSnapshot = {
    ...nextRegimeSnapshot,
    realizedVolPct: postTruncRealizedVolPct,
    targetVolPct: alignedTargetVolPct,
    netBetaToBtc: postTruncNetBeta,
  };

  const persistedScaledSleeves: PersistedV4ScaledSleeves = {
    trend: weightMapToRecord(effectiveDualPodWeights.trend),
    carry: weightMapToRecord(effectiveDualPodWeights.carry),
    csmom: weightMapToRecord(effectiveDualPodWeights.csmom),
    flowAttn: weightMapToRecord(effectiveDualPodWeights.flowAttn),
  };
  const finalTargetWeightsRecord = weightMapToRecord(finalTargetWeightsMap);
  const sleeveEffectiveScales: PersistedV4SleeveNumericMap = {
    trend: Math.round(riskScaling.sleeveEffectiveScales.trend * aiRiskMultApplied * 1000) / 1000,
    carry: Math.round(riskScaling.sleeveEffectiveScales.carry * aiRiskMultApplied * 1000) / 1000,
    csmom: Math.round(riskScaling.sleeveEffectiveScales.csmom * aiRiskMultApplied * 1000) / 1000,
    flowAttn: Math.round(riskScaling.sleeveEffectiveScales.flowAttn * aiRiskMultApplied * 1000) / 1000,
  };
  const effectiveBudgetShares = computeEffectiveBudgetSharesFromScaledSleeves(persistedScaledSleeves);

  persistedStateToSave = {
    ...persistedStateToSave,
    regimeSnapshot: nextRegimeSnapshot,
    scaledSleeves: persistedScaledSleeves,
    finalTargetWeights: finalTargetWeightsRecord,
    sleeveEffectiveScales,
    effectiveBudgetShares,
    lastUpdatedAt: new Date(nowMs).toISOString(),
  };
  writeV4PortfolioState(traderId, persistedStateToSave);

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
    primarySlotUtcHour: PORTFOLIO_QUANT_PRIMARY_REBALANCE_UTC_HOUR,
    currentSlotMs: phaseLock.currentSlotMs,
    nextSlotMs: phaseLock.nextSlotMs,
    capitalTier: universe.capitalTier,
    regime: nextRegimeSnapshot,
    drawdown: nextDrawdownState,
    effectiveBudgetShares,
    sleeveEffectiveScales,
    crisisClampActive: riskScaling.crisisBetaClampActive,
    ...(freshAiSnapshot ? { aiOverlay: freshAiSnapshot } : {}),
    summary: {
      ...plan.summary,
      realizedVolPct: postTruncRealizedVolPct,
      targetAnnVolPct: alignedTargetVolPct,
      skippedByMinNotional: effectiveSkippedByMinNotional,
      skippedByMaturity: universe.skippedByMaturity,
      skippedByMicrostructure,
    },
    allocations: plan.allocations,
  });
  progress.decisions = allDecisions;
  progress.candidateSymbols = Array.from(allRelevantSyms).slice(0, 60);
  progress.aiLatencyMs = aiOutcome ? aiOutcome.latencyMs : Date.now() - startedAt;

  /* --- 7. 两段式风控审查与执行（P1-3 H2 异常资金费微排序 + P0-1 35s 黑窗 + 逐引擎 30d 归因） --- */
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
  const executedLegReceipts: Array<{
    symbol: string;
    action: Decision['action'];
    side: 'long' | 'short' | undefined;
    notionalUsd: number;
    executionPolicy: Decision['executionPolicy'];
  }> = [];

  const prevScaledSleevesForAttr: SleeveWeightSource = persisted.scaledSleeves ?? {
    trend: persisted.cachedTrendWeights,
    carry: persisted.cachedCarryWeights,
    csmom: persisted.cachedCsmomWeights,
    flowAttn: persisted.cachedFlowAttnWeights,
  };
  const maxTradeIdBefore = recentTrades.reduce((maxId, t) => Math.max(maxId, t.id), 0);

  const hasExecutable = plan.exitDecisions.length > 0 || plan.entryDecisions.length > 0;
  let finalEquityUsd = account.equity;

  if (hasExecutable) {
    // 清理本轮调仓前可能残留的智能执行事件，确保只统计本轮调仓腿
    ctx.drainSmartExecutionEvents?.();

    const getLiveOrFallbackFundingRate = (sym: string): number | null => {
      const norm = normalizeSymbol(sym) || sym;
      const liveInfo = getSharedMarketStreams().getLiveMarkInfo(norm);
      if (liveInfo && Number.isFinite(liveInfo.nextFundingRate)) {
        return liveInfo.nextFundingRate;
      }
      const fb = fundingFallbackBySym.get(norm);
      return typeof fb === 'number' && Number.isFinite(fb) ? fb : null;
    };

    const getLiveOrFallbackMarkInfo = (
      sym: string,
    ): Pick<MarkPriceInfo, 'nextFundingRate'> | null => {
      const rate = getLiveOrFallbackFundingRate(sym);
      return rate !== null ? { nextFundingRate: rate } : null;
    };

    const execClockMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
        ? input.nowMs
        : Date.now();
    const exitPartition = partitionAndOrderExitsByFunding({
      exitDecisions: plan.exitDecisions,
      nowMs: execClockMs,
      openSideBySym,
      getFundingRate: getLiveOrFallbackFundingRate,
    });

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
      const absNotional = Math.abs(decision.positionSizeUsd || 0);
      const marginUsd = Math.round((absNotional / lev) * 100) / 100;
      const sideHint: 'long' | 'short' | undefined =
        decision.action === 'open_long' || decision.action === 'close_long'
          ? 'long'
          : decision.action === 'open_short' || decision.action === 'close_short'
            ? 'short'
            : (openSideBySym.get(normSym) ?? freshPosMap.get(normSym)?.side);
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
      executedLegReceipts.push({
        symbol: normSym,
        action: decision.action,
        side: sideHint,
        notionalUsd: absNotional,
        executionPolicy: decision.executionPolicy,
      });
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
          exchangeMaxLeverageOf: resolveExchangeMaxLeverage,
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

    // Phase 1a（P1-3 H2）：临近结算且付息 >= 5bp 的平仓/减仓腿抢在结算前优先执行，免付异常资金费
    if (exitPartition.payerUrgentExits.length > 0) {
      ctx.emit(
        'info',
        `[量化组合] 临近 8h 资金费结算，优先结算前平/减付息≥5bp仓位（${exitPartition.payerUrgentExits.map((d) => d.symbol).join('、')}）`,
      );
      await runBatch('exit', exitPartition.payerUrgentExits, 0);
    }

    // P0-1 资金费结算冲击黑窗守卫（[T-15s, T+20s] 且 |nextFundingRate| >= 5bp，上限 PRE+POST=35s，绝不在 T+8s 醒来）
    if (!isTestEnv && !ctx.isStopping?.()) {
      const remainingPlannedSymbols = [
        ...new Set(
          [
            ...exitPartition.normalExits,
            ...exitPartition.receiverDeferredExits,
            ...plan.entryDecisions,
          ].map((d) => d.symbol),
        ),
      ];
      const blackout = computeFundingShockBlackoutDelayMs(
        Date.now(),
        remainingPlannedSymbols,
        getLiveOrFallbackMarkInfo,
      );
      if (blackout.delayMs > 0) {
        ctx.emit(
          'info',
          `[量化组合] 命中 8h 资金费冲击黑窗（${blackout.shockSymbols.slice(0, 5).join('、')} |rate|≥5bp），暂避 ${(blackout.delayMs / 1000).toFixed(1)}s 至 T+20s 后再执行调仓。`,
        );
        await sleepWithAbort(blackout.delayMs, ctx.isStopping);
      }
    }

    // Phase 1b & 1c：执行常规平/减；临近结算且收息 >= 5bp 的平/减腿延后至结算后 T+20s 收息落袋再平
    if (exitPartition.deferUntilMs === null) {
      const combinedRemainingExits = [
        ...exitPartition.normalExits,
        ...exitPartition.receiverDeferredExits,
      ];
      await runBatch('exit', combinedRemainingExits, 0);
    } else {
      await runBatch('exit', exitPartition.normalExits, 0);
      if (exitPartition.receiverDeferredExits.length > 0 && !ctx.isStopping?.()) {
        if (!isTestEnv) {
          const deferWaitMs = Math.min(
            FUNDING_RECEIVER_DEFER_MAX_WAIT_MS + FUNDING_BLACKOUT_POST_MS,
            Math.max(0, exitPartition.deferUntilMs - Date.now()),
          );
          if (deferWaitMs > 0) {
            ctx.emit(
              'info',
              `[量化组合] 临近 8h 资金费结算，收息≥5bp平仓腿（${exitPartition.receiverDeferredExits.map((d) => d.symbol).join('、')}）延后 ${(deferWaitMs / 1000).toFixed(1)}s 至结算后 T+20s 执行。`,
            );
            await sleepWithAbort(deferWaitMs, ctx.isStopping);
          }
        }
        await runBatch('exit', exitPartition.receiverDeferredExits, 0);
      }
    }

    // Phase 2：全部加仓与新开（含反手后新开），读取释放后的保证金并预留防并发 -2019（Maker 并发 40s + 即刻 SL）
    await runBatch('entry', plan.entryDecisions, 0);

    // 调仓收尾刷新账户与权益快照
    await ctx.withExchangeWriteLock(async () => {
      const endAccount = await ctx.broker.getAccountState();
      finalEquityUsd = endAccount.equity;
      const endPositions = await ctx.effectivePositions();
      await ctx.recordEquity(endAccount, endPositions);
    });

    // 汇总并持久化本轮 Maker-First 智能执行质量统计（含 driftCappedCount / skippedOpenCount）与 30d 逐引擎归因
    const postExecNowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
        ? input.nowMs
        : Date.now();
    const smartEvents = ctx.drainSmartExecutionEvents?.() ?? [];
    let batchDriftCappedCount = 0;
    let batchSkippedOpenCount = 0;
    for (const entry of executionLog) {
      if (entry.status !== 'skipped') continue;
      if (isDriftCappedLogDetail(entry.detail)) {
        batchDriftCappedCount += 1;
      } else if (
        entry.action === 'open_long' ||
        entry.action === 'open_short' ||
        entry.action === 'add_to_position'
      ) {
        batchSkippedOpenCount += 1;
      }
    }

    const updatedStats = accumulateSmartExecutionStats(
      persistedStateToSave.executionStats,
      smartEvents,
      postExecNowMs,
      {
        driftCappedCount: batchDriftCappedCount,
        skippedOpenCount: batchSkippedOpenCount,
      },
    );

    // P0-3 30d 滚动逐引擎归因（成交额、手续费、资金费、已实现盈亏；净额由 stateStore 内 netPnlOf 单一实现计算）
    let nextAttribution = persistedStateToSave.sleeveAttribution;
    const prevAttrUpdatedAtMs = persisted.sleeveAttribution?.updatedAtMs ?? 0;
    const attributedTradeIds = new Set<number>();

    // 1) 周期之间（如硬止损）产生的新平仓回合
    if (prevAttrUpdatedAtMs > 0) {
      for (const t of recentTrades) {
        if (attributedTradeIds.has(t.id)) continue;
        const closedAtMs = Date.parse(t.closedAt);
        if (!Number.isFinite(closedAtMs) || closedAtMs <= prevAttrUpdatedAtMs || closedAtMs > startedAt) {
          continue;
        }
        attributedTradeIds.add(t.id);
        const shares = resolveSymbolSleeveShares(t.symbol, t.side, [
          prevScaledSleevesForAttr,
          persistedScaledSleeves,
        ]);
        nextAttribution = recordV4SleeveAttributionEvent(
          nextAttribution,
          {
            sleeveShares: shares,
            realizedPnlUsd: t.pnl,
            fundingPnlUsd: t.fundingFee,
            feeUsd: t.fee,
            turnoverUsd: Math.abs(t.quantity * t.exitPrice),
            tradeCount: 1,
          },
          closedAtMs,
        );
      }
    }

    // 2) 本轮调仓平仓/减仓写入 tradeStore 的精确回合
    const postTrades = tradeStore.list(traderId, 60);
    const inCycleClosedBySym = new Map<string, number>();
    for (const t of postTrades) {
      if (t.id <= maxTradeIdBefore || attributedTradeIds.has(t.id)) continue;
      attributedTradeIds.add(t.id);
      const normSym = normalizeSymbol(t.symbol) || t.symbol;
      inCycleClosedBySym.set(normSym, (inCycleClosedBySym.get(normSym) ?? 0) + 1);
      const shares = resolveSymbolSleeveShares(normSym, t.side, [
        prevScaledSleevesForAttr,
        persistedScaledSleeves,
      ]);
      const closedAtMs = Date.parse(t.closedAt);
      nextAttribution = recordV4SleeveAttributionEvent(
        nextAttribution,
        {
          sleeveShares: shares,
          realizedPnlUsd: t.pnl,
          fundingPnlUsd: t.fundingFee,
          feeUsd: t.fee,
          turnoverUsd: Math.abs(t.quantity * t.exitPrice),
          tradeCount: 1,
        },
        Number.isFinite(closedAtMs) ? closedAtMs : postExecNowMs,
      );
    }

    // 3) 本轮开仓/加仓（及单测 mock 未写 tradeStore 的平/减腿）按实际智能执行名义与费率记录周转/手续费归因
    const smartEventsByKey = new Map<string, SmartExecutionTelemetryEvent[]>();
    for (const ev of smartEvents) {
      if (ev.outcome === 'skipped') continue;
      const key = `${normalizeSymbol(ev.symbol) || ev.symbol}:${ev.action}`;
      const list = smartEventsByKey.get(key) ?? [];
      list.push(ev);
      smartEventsByKey.set(key, list);
    }
    const takerFeeRate =
      Number.isFinite(config.riskControl.fallbackRoundTripFeeRate) &&
      config.riskControl.fallbackRoundTripFeeRate > 0
        ? config.riskControl.fallbackRoundTripFeeRate / 2
        : 0.0005;

    for (const leg of executedLegReceipts) {
      const isExitLeg = isCloseAction(leg.action) || leg.action === 'reduce_position';
      if (isExitLeg) {
        const coveredCount = inCycleClosedBySym.get(leg.symbol) ?? 0;
        if (coveredCount > 0) {
          inCycleClosedBySym.set(leg.symbol, coveredCount - 1);
          continue;
        }
      }
      const evKey = `${leg.symbol}:${leg.action}`;
      const matchedEvent = smartEventsByKey.get(evKey)?.shift();
      const makerNotional = matchedEvent?.makerNotionalUsd ?? 0;
      const takerNotional = matchedEvent?.takerNotionalUsd ?? 0;
      const urgentNotional = matchedEvent?.urgentMarketNotionalUsd ?? 0;
      const eventNotional = makerNotional + takerNotional + urgentNotional;
      const turnoverUsd = eventNotional > 0 ? eventNotional : leg.notionalUsd;
      const feeUsd =
        eventNotional > 0
          ? makerNotional * PAPER_MAKER_FEE_RATE + (takerNotional + urgentNotional) * takerFeeRate
          : turnoverUsd *
            (leg.executionPolicy === 'maker_first' ? PAPER_MAKER_FEE_RATE : takerFeeRate);
      const shares = resolveSymbolSleeveShares(
        leg.symbol,
        leg.side,
        isExitLeg
          ? [prevScaledSleevesForAttr, persistedScaledSleeves]
          : [persistedScaledSleeves, prevScaledSleevesForAttr],
      );
      nextAttribution = recordV4SleeveAttributionEvent(
        nextAttribution,
        {
          sleeveShares: shares,
          realizedPnlUsd: 0,
          fundingPnlUsd: 0,
          feeUsd,
          turnoverUsd,
          tradeCount: 1,
        },
        postExecNowMs,
      );
    }

    const statsChanged =
      smartEvents.length > 0 || batchDriftCappedCount > 0 || batchSkippedOpenCount > 0;
    const attributionChanged = nextAttribution !== persistedStateToSave.sleeveAttribution;
    if (statsChanged || attributionChanged) {
      persistedStateToSave = {
        ...persistedStateToSave,
        executionStats: updatedStats,
        urgentMarketNotionalUsd: updatedStats.urgentMarketNotionalUsd ?? 0,
        sleeveAttribution: nextAttribution,
        lastUpdatedAt: new Date(postExecNowMs).toISOString(),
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
          realizedVolPct: nextRegimeSnapshot.realizedVolPct ?? riskScaling.realizedVolPct,
          targetVolPct: nextRegimeSnapshot.targetVolPct ?? alignedTargetVolPct,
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
