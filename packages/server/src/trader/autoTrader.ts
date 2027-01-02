import { AsyncLocalStorage } from 'node:async_hooks';
import {
  AI_NATIVE_SAFETY_BOUNDS,
  clampAiManagedHardLimits,
  clampAiNativeConfig,
  clampMomentumSniperConfig,
  clampPortfolioQuantConfig,
  closeReasonLabel,
  CORE_MAJOR_SYMBOL_SET,
  inferManagedRiskProfile,
  isAiNative,
  isMomentumSniper,
  isPortfolioQuant,
  isSniperAiConfirmEnabled,
  MOMENTUM_SNIPER_RADAR_INTERVAL_SECONDS,
  isNonCryptoAsset,
  isStableBaseAsset,
  isCloseAction,
  isAdjustAction,
  isCancelPendingAction,
  isSkipAction,
  isResizeAction,
  isOpenAction,
  isPositionStopAtBreakeven,
  MANAGED_RISK_PROFILES,
  normalizeSymbol,
  exchangeErrorCode,
  StrategyConfigSchema,
  type CloseReason,
  type CircuitBreakerReading,
  type Decision,
  type EquitySnapshot,
  type ExecutionLogEntry,
  type ManagedStageStep,
  type MarketSnapshot,
  type OrderCancelSource,
  type OrderRecord,
  type PositionView,
  type StrategyConfig,
  type Trader,
  type TraderStatus,
  type Kline,
  type Timeframe,
} from '@aq/shared';
import type { ExchangePosition } from '../binance/broker.js';
import type { BookTickerSnapshot } from '../binance/market.js';
import type { BrokerPort } from './brokerPort.js';
import type { PositionSide } from '@aq/shared';
import type { AccountState } from '../binance/account.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { MarketPort } from '../market/port.js';
import { getDb } from '../db/index.js';
import { BinanceApiError, type BinanceIncome, type BinanceUserTrade } from '../binance/types.js';
import { eventBus } from '../events.js';
import { createLogger } from '../logger.js';
import { getTelegramNotifier } from '../services/telegramNotifier.js';
import { getSharedIntelHub, type IntelBriefResult } from '../radar/intelHub.js';
import type { AiNativeScheduledCheck } from '../ainative/tools.js';
import {
  applyAiNativePaperSlippage,
  maybeTriggerAiNativePlaybookReflection,
  readAiNativePositionPlaybook,
  runAiNativeCycleForTrader,
} from './aiNativeCycle.js';
import { runPortfolioQuantCycleForTrader } from './portfolioQuantCycle.js';
import {
  applySniperPositionGuardForTrader,
  runMomentumSniperCycleForTrader,
  runSniperBackgroundRadarTick,
  SNIPER_WATCH_NOTE_TTL_MS,
  syncClosedSniperTradesForTrader,
  type SniperWakeEvent,
} from './sniperCycle.js';
import { LlmError } from '../llm/errors.js';
import type { MarketDataService } from '../market/service.js';
import {
  computeDynamicRiskThrottle,
  formatDynamicRiskThrottleNote,
  summarizeEffectiveTradeStreak,
  type ClosedTradeOutcomeSample,
  type DynamicRiskThrottleResult,
} from '../risk/drawdownThrottle.js';
import {
  resolveManagedBreakevenParams,
  shouldMoveStopToBreakeven,
} from '../risk/breakeven.js';
import {
  checkCircuitBreakers,
  RiskEngine,
  shouldCloseForDrawdown,
  type CircuitBreakerVerdict,
  type ManagedEntryGuardContext,
  type ManagedWideTrailFloor,
} from '../risk/engine.js';
import {
  computeSameDirectionLossCooldown,
  type DirectionLossCooldownMap,
} from '../risk/drawdownThrottle.js';
import {
  computeTrailingReturnCorrelation,
  RANGE_CHOP_LOW_ER_THRESHOLD,
} from '../backtest/managedReplay.js';
import { selectCandidates } from '../strategy/coins.js';
import { parseDecisionResponse, hasDecisionBlock, sortDecisions } from '../strategy/parser.js';
import {
  extractToolCalls,
  runDecisionTool,
  type DecisionToolDeps,
} from './decisionTools.js';
import {
  buildSystemPrompt,
  buildUserPrompt,
  buildUserPromptParts,
  closeReasonBreakdown,
  PROMPT_PERFORMANCE_WINDOW_HOURS,
  PROMPT_RECENT_CLOSE_COUNT,
  promptTokenBudget,
  summariseRules,
  type PromptMemory,
  type PromptLesson,
  type PromptPosition,
  type PromptContext,
  type PromptRejection,
} from '../strategy/prompt.js';
import { last } from '../market/indicators.js';
import { isAiDriven, isMajorSymbol, usesManagedRadar, type DecisionAction, type TradeRecord } from '@aq/shared';
import { agentMemory } from '../store/agentStore.js';
import {
  attributedEquity,
  aiModels,
  decisions as decisionStore,
  equity as equityStore,
  exchanges,
  marginOf,
  normalizeMarginMode,
  orderIdIn,
  shouldTrustReconciledQuantity,
  orders as orderStore,
  ownUnrealizedPnlOf,
  positions as positionStore,
  resolveOrderMarginUsed,
  runInTransaction,
  settings,
  TERMINAL_ORDER_STATUSES,
  tradeEvents,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { rankPlatformHistory } from '../strategy/platformHistory.js';
import { applyAgentPatch } from './configPatch.js';
import { rankConsensus } from '../strategy/consensus.js';
import {
  applyReconciledTransfersForTrader,
  computeCircuitBreakerReading,
  resolveCircuitBreakerHighWaterForTrader,
  type CircuitBreakerStateContext,
} from './circuitBreakerState.js';
import {
  cancelAllPendingEntriesForTrader,
  executeCancelPendingForTrader,
  expireStalePendingEntriesForTrader,
  promotePendingEntryForTrader,
  settlePendingEntriesForTrader,
  submitLimitEntryForTrader,
  type PendingEntryContext,
} from './pendingEntries.js';
import {
  cancelAllProtectionForTrader,
  cancelSymbolOrdersRespectingPeersForTrader,
  computeManagedWideTrailFloorsForTrader,
  emergencyFlattenForTrader,
  executeAdjustForTrader,
  flattenAndBookForTrader,
  hasLiveStopForTrader,
  placeProtectionForTrader,
  placeSniperMakerTp1ForTrader,
  protectionOrderFilter,
  recoverStopAfterCancelFailure,
  replaceProtectionForTrader,
  restoreProtectionForTrader,
  trySettleImmediateMakerTpForTrader,
  type ProtectionFlowContext,
} from './protectionFlow.js';
import {
  alignDelayToBarCloseMs,
  alignPortfolioQuantDelayToBarCloseMs,
  clampNextCheckMinutes,
  nextCheckBoundsForMode,
  nextCycleDelayMs,
} from './cycleSchedule.js';
import {
  describeBreaker,
  describeCycleFailure,
  type CycleFailurePhase,
} from './cycleFailures.js';
import {
  buildTraderEquitySnapshot,
  recordTraderEquity,
} from './equityRecord.js';
import {
  buildDryRunExchangePositions,
  dryRunUnrealizedPercent,
  settleDryRunPositionsForTrader,
  type DryRunStopWatermarkAnchor,
} from './paperPositions.js';
import {
  buildPromptMemory as buildTraderPromptMemory,
  buildPromptPositions as buildTraderPromptPositions,
  PROMPT_LESSON_LIMIT,
  selectPromptLessons,
  toPositionView as buildPositionView,
  type PromptLessonLike,
} from './promptBuilders.js';
import {
  applyBreakevenGuardForTrader,
  applyDrawdownGuardForTrader,
  applyThesisHardGuardForTrader,
  runMechanicalGuardTick,
} from './mechanicalGuards.js';
import {
  ORDER_SETTLE_GRACE_MS,
  resolveFinalOrderStatus,
  settleConfirmedProtectionOrders,
  settleStaleOrdersForTrader,
} from './staleOrders.js';
import {
  bookVanishedPositionForTrader,
  detectCloseReasonForPosition,
  ensureStopsOnOpenPositionsForTrader,
  fallbackStopPrice,
  lastFillForSymbol,
  reasonFromPrice as inferReasonFromPrice,
  reconcilePositionsForTrader,
} from './positionReconcile.js';
import {
  bookClosedPositionForTrader,
  commissionsForWindow,
  dryRunRoundTripFeeForTrader,
  entryFeeExtra as entryFeeExtraHelper,
  entryFeeForOrder,
  findRoundTripForPosition,
  fundingForWindow,
  type CloseBookingContext,
} from './closeBooking.js';
import {
  BATCH_PLACE_CONCURRENCY,
  executeConcurrentMakerBatch,
  executeMakerFirstOrder,
  shouldUseMakerFirst,
  V5_ENTRY_PATIENCE_MS,
  V5_EXIT_PATIENCE_MS,
  type ConcurrentMakerLegSpec,
  type SmartExecutionContext,
  type SmartExecutionResult,
  type SmartExecutionTelemetryEvent,
} from './smartExecution.js';
import { getSharedMarketStreams } from '../radar/sharedMarketStreams.js';
import {
  appendSniperJournal,
  readSniperState,
  writeSniperState,
} from '../sniper/index.js';
import {
  reconcileTradeHistoryForTrader,
  type ReconcileSymbolFillCacheEntry,
  type TradeHistoryReconcileResult,
} from './tradeHistoryReconcile.js';
import {
  addNullableUsage,
  boostedOutputBudgetFor,
  buildCppiStreakSamples,
  CONSENSUS_LIMIT,
  CYCLE_HARD_TIMEOUT_MS,
  emptyContentRetryPlan,
  FULL_RECONCILE_EVERY_PASSES,
  isHedgeModeError,
  isReduceOnlyRejectError,
  LEDGER_GAP_TOLERANCE_ABS,
  LEDGER_GAP_TOLERANCE_RELATIVE,
  ledgerGapTolerance,
  makeClientId,
  MARKET_DATA_UNAVAILABLE_MESSAGE,
  MAX_DATA_ROUNDS,
  MAX_ZOMBIE_CYCLES,
  PARAM_CHANGE_MAX_PER_HOUR,
  PARAM_CHANGE_MIN_INTERVAL_MS,
  parseExchangeErrorCode,
  parseIntelKeysOf,
  readForeignActivity,
  readWatchlist,
  RECONCILE_WINDOW_MS,
  selectPersistedAtr15m,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  touchAtr15mCache,
  WATCHLIST_MAX_SIZE,
  WATCHLIST_TTL_ROUNDS,
  watchlistKey,
  writeWatchlist,
  type AgentHook,
  type AutoTraderDeps,
  type CycleProgress,
  type DecisionModel,
  type PlaceProtectionInput,
  type PlaceProtectionResult,
  type PositionRow,
  type RecordOrderInput,
  type ReviewTradeFacts,
  type TrySettleImmediateMakerTpInput,
} from './traderHelpers.js';

export {
  boostedOutputBudgetFor,
  buildCppiStreakSamples,
  CYCLE_HARD_TIMEOUT_MS,
  describeBreaker,
  describeCycleFailure,
  emptyContentRetryPlan,
  LEDGER_GAP_TOLERANCE_ABS,
  LEDGER_GAP_TOLERANCE_RELATIVE,
  ledgerGapTolerance,
  makeClientId,
  MAX_DATA_ROUNDS,
  MAX_ZOMBIE_CYCLES,
  ORDER_SETTLE_GRACE_MS,
  PARAM_CHANGE_MAX_PER_HOUR,
  PARAM_CHANGE_MIN_INTERVAL_MS,
  parseIntelKeysOf,
  PROMPT_LESSON_LIMIT,
  readForeignActivity,
  readWatchlist,
  selectPersistedAtr15m,
  selectPromptLessons,
  touchAtr15mCache,
  watchlistKey,
  writeWatchlist,
  type AgentHook,
  type AutoTraderDeps,
  type CycleFailurePhase,
  type DecisionModel,
  type PromptLessonLike,
  type ReviewTradeFacts,
};
import { averageRoundTripCostPercent } from '../strategy/costs.js';
import { entryFillStats } from '../strategy/entryStats.js';
import {
  addToWatchlist,
  decayWatchlist,
  watchlistSymbols,
  type WatchlistEntry,
} from '../strategy/watchlist.js';
import {
  reconstructRoundTrips,
  roundTripKey,
  roundTripQueryKey,
  type ReconstructedTrade,
} from './roundTrips.js';
import {
  commissionsInFills,
  commissionsInWindow,
  fundingInWindow,
  fundingSince,
  isSettlementAsset,
  netPnlOf,
  realizedInFills,
  realizedInWindow,
  settlementCommissionOf,
} from '../binance/income.js';
import {
  countFundingSettlements,
  estimatePaperFundingFee,
} from '../binance/paperWallet.js';
import {
  AI500_DEFAULTS,
  computeReturnPct,
  type Ai500Archetype,
  type Ai500DimensionScores,
  type RadarBias,
  type RadarTier,
} from '../radar/ai500.js';
import { managedAttributionStore } from '../radar/attribution.js';
import { RadarDeltaTracker } from '../radar/deltaTracker.js';
import { getSharedDerivativesFlow, getSharedForceOrderStream } from '../radar/derivativesFlow.js';
import { computeVolumeProfile, formatVolumeProfileLine } from '../radar/volumeProfile.js';
import {
  ANOMALY_SYMBOL_COOLDOWN_MS,
  ANOMALY_WAKE_DELAY_MS,
  ANOMALY_WATCH_DEFAULT_SECONDS,
  scanManagedAnomaly,
  shouldRunAnomalyScan,
  type ManagedAnomalyTrigger,
  type ShockWakeRecord,
} from '../managed/anomalyWake.js';
import { runQuantDecisionCycle } from '../quant/decider.js';
import {
  ALT_SCAN_MIN_OI_USD,
  ALT_SCAN_MIN_QUOTE_VOLUME_24H,
  evaluateManagedLlmGate,
  runManagedRadarCycle,
  scoreAi500WithVolumeProfile,
  toAi500DerivativesFlow,
  type ManagedCycleResult,
} from '../managed/cycle.js';
import {
  applyPendingThesisUpdate,
  runManagedAgenticLoop,
  type PendingThesisPlan,
  type PendingThesisUpdate,
} from '../managed/engine.js';
import { managedNotesStore, type ManagedNote } from '../managed/notes.js';
import {
  evaluateNotePriceTriggers,
  isNoteTriggerCandidateEligible,
  type NoteTriggerPriceSnapshot,
} from '../managed/noteTrigger.js';
import { buildManagedPrompts } from '../managed/prompt.js';
import { managedRadarStore } from '../managed/radarStore.js';
import { managedThesisStore } from '../managed/thesis.js';
import { getSharedEventRadar } from '../radar/eventRadar.js';
import type { ChatMessage, ToolCall, ToolChoice, ToolSpec } from '../llm/types.js';

const log = createLogger('trader');

/**
 * 将 `intelHub.queryBrief()` 的 0ms 内存快照压成 1 行极简宏观摘要（无有效情报返回 `null`）。
 */
function formatManagedIntelSummary(brief: IntelBriefResult | null | undefined): string | null {
  if (!brief || !brief.enabled) return null;
  const parts: string[] = [];
  if (brief.sentiment && Number.isFinite(brief.sentiment.value)) {
    const delta =
      brief.sentiment.delta1d !== null && Number.isFinite(brief.sentiment.delta1d)
        ? `(${brief.sentiment.delta1d >= 0 ? '+' : ''}${Math.round(brief.sentiment.delta1d)})`
        : '';
    parts.push(`恐慌贪婪 ${Math.round(brief.sentiment.value)}${delta}`);
  }
  const topMacro =
    brief.macro.find((m) => m.severity === 'critical' || m.severity === 'warn') ?? brief.macro[0];
  if (topMacro) {
    const label = topMacro.kind === 'active' ? '进行中宏观' : '即将宏观';
    const title = topMacro.title.trim().slice(0, 28);
    parts.push(`${label}: ${title}`);
  }
  const critAnnouncements = brief.announcements.filter(
    (a) => a.severity === 'critical' || a.severity === 'warn',
  );
  if (critAnnouncements.length > 0) {
    parts.push(`高危公告 ${critAnnouncements.length}条`);
  }
  const critNews = brief.news.filter((n) => n.severity === 'critical' || n.severity === 'warn');
  if (critNews.length > 0) {
    parts.push(`重要快讯 ${critNews.length}条`);
  }
  if (parts.length === 0) return null;
  const line = parts.join(' · ');
  return line.length > 180 ? `${line.slice(0, 177)}...` : line;
}

export interface AutoTraderRuntimeDeps extends AutoTraderDeps {
  /** 可选：显式指定交易所标识（如 `'binance'` / `'gate'`）；缺省时按 `trader.exchangeAccountId` 查库与行情实例特征自动识别。 */
  exchangeKey?: string;
  /** 可选：模拟盘未平仓位已结算未平资金费提供者（仅 dryRun 生效，缺省 0）。 */
  getOpenAccruedFunding?: (traderId: number, positions: readonly PositionRow[]) => number;
  /** 可选：智能执行（Maker-First / 紧急市价）单腿遥测钩子，供 V4 周期汇总持久化 `executionStats`。 */
  onSmartExecution?: (event: SmartExecutionTelemetryEvent) => void;
}

export class AutoTrader {
  private timer: NodeJS.Timeout | null = null;
  /** M2.3：智能托管 2.0 雷达 15m 环比增量追踪器（每个机器人实例独立维护）。 */
  private readonly radarDeltaTracker = new RadarDeltaTracker();
  /** M3.1/M4.3：最近一轮雷达标的入场基准指标、六维因子与 AI500 v3 原型/空间状态缓存，供风控护栏与成交归因使用。 */
  private lastManagedRadarBySymbol = new Map<
    string,
    {
      score: number;
      tier: RadarTier;
      bias?: RadarBias;
      dimensions: Ai500DimensionScores;
      oiUsd: number | null;
      takerBuyRatio1h: number;
      archetype?: Ai500Archetype;
      archetypeScore?: number;
      headroomToWallAtr?: number | null;
      wallBlocked?: boolean;
      qualified?: boolean;
      atr15mPct?: number | null;
      poc?: number | null;
      change4hPct?: number | null;
      change24hPct?: number | null;
      distEma20Atr?: number | null;
      fundingRate?: number | null;
    }
  >();
  /** 智能托管 2.0：按标的缓存最新 15m ATR%（供 30s 守卫计算 max(2.0×ATR15m, 2.5%) 自适应追踪距）。 */
  private lastAtr15mBySymbol = new Map<string, number>();
  /** AQ-2020：手动平仓中的标的集合，用于与决策周期互斥防并发竞态。 */
  private manualCloseInFlight = new Set<string>();
  /** M3.4：三段式 `finalize` 附带的新开仓初始论点暂存，成交后即时绑定 `managed_theses`。 */
  private pendingThesisPlans = new Map<string, PendingThesisPlan>();

  /**
   * **回撤守卫实时监控**（2026-11-10 用户服务器实测后新增，每 30 秒）。
   *
   * 原来回撤守卫只在每个决策周期开头跑一次（生产 15–45 分钟一次）。实测的后果：
   * 峰值浮盈到过 +4.46% 的仓位，到下一个检查点时价格已经回落并**转为亏损** ——
   * 于是"浮盈回吐 50% 就落袋"变成了"在 -1.96% 处平仓"，用户看到的是一连串小亏。
   * 这个定时器把同一套机械判断提到 30 秒一次，浮盈一过激活线、回吐到阈值就平，
   * 不再等下一个周期。周期与它对同一笔仓位并发平仓的概率极低，且 `executeClose`
   * 走的是同一套撤单/记账路径；出错只影响一个 tick。
   */
  private guardWatchTimer: NodeJS.Timeout | null = null;
  private guardInFlight = false;
  private guardPromise: Promise<void> | null = null;
  /** 事件驱动 1s 标记价推送守卫：活跃持仓/限价单/狙击 WAIT 条件穿价即刻触发（<5ms），30s 定时仅作兜底。 */
  private markGuardTargets = new Map<
    string,
    {
      hasOpen: boolean;
      openSide: 'long' | 'short';
      openStopLoss: number | null;
      openTakeProfit: number | null;
      sniperTriggerPrice: number | null;
      hasPending: boolean;
      pendingSide: 'long' | 'short';
      pendingEntryPrice: number;
      pendingStopLoss: number | null;
      sniperPendingTp1MissPrice: number | null;
      sniperWatchTriggerPrice: number | null;
      sniperWatchTriggerSide: 'above' | 'below' | null;
      sniperWatchInvalidatePrice: number | null;
      sniperWatchSide: 'long' | 'short';
      sniperWatchNoteAtMs: number;
      sniperWatchNoteText: string;
    }
  >();
  private markGuardUnsubs = new Map<string, () => void>();
  private lastPushGuardTriggerMs = 0;
  /** `momentum_sniper` 1s WS 结构化 `WAIT` 条件触发按标的防抖时间戳表（60s 防重复唤醒）。 */
  private sniperWatchWakeCooldownBySymbol = new Map<string, number>();
  /**
   * 交易所侧写操作与状态对账的 FIFO 异步互斥队列（P0-1）。
   * 串行化所有交易所写动作及关联账本状态变更，同时把 40–119s 的 LLM 推理彻底留在锁外。
   */
  private exchangeWriteTail: Promise<void> = Promise.resolve();
  private exchangeWriteDepth = 0;
  private readonly writeLockCtx = new AsyncLocalStorage<boolean>();
  /** 智能托管 2.0 轻量异动雷达监控（每 3 分钟纯数学扫描，零 LLM 成本，重大异动提前唤醒）。 */
  private anomalyWatchTimer: NodeJS.Timeout | null = null;
  private anomalyScanInFlight = false;
  private lastCycleFinishedAtMs = 0;
  private lastCycleFinishedServerMs: number | null = null;
  private lastManagedLlmAtMs = 0;
  private lastAnomalyWakeAtMs = 0;
  private lastEntryAnomalyWakeAtMs = 0;
  private anomalyCooldownBySymbol = new Map<string, number>();
  /** 记录已唤醒过的 15m 冲击 K 线（防同一根急拉/急砸 K 线每 6 分钟重复轰炸 LLM）。 */
  private anomalyShockHandledBySymbol = new Map<string, ShockWakeRecord>();
  /** 异动雷达触发唤醒时缓存的标的，下一轮雷达扫描强制展开（防吞标的 BUG），用后立即清空。 */
  private pendingAnomalyForcedSymbols = new Set<string>();
  /** 观察笔记价位直连触发唤醒缓存的标的（单轮消费，同时并入 forcedSymbols 展开三周期 K 线）。 */
  private pendingNoteTriggeredSymbols = new Set<string>();
  /** `ai_native` 当前审计周期记录 ID（供 `ai_trajectories` / `ai_skipped_outcomes` 关联）。 */
  private currentDecisionRecordId: number | null = null;
  /** `ai_native` 自主预约提前复查单次定时器（`schedule_next_check`，3..60 分钟，下轮开始或 `stop()` 时清理）。 */
  private aiNativeScheduledTimer: NodeJS.Timeout | null = null;
  private aiNativeScheduledAtMs: number | null = null;
  private lastAiNativeScheduleArmedAtMs = 0;
  /** `ai_native` Tier-1 重大情报唤醒退订回调（`stop()` 时释放防泄漏）。 */
  private aiNativeIntelUnsub: (() => void) | null = null;
  private lastAiNativeIntelWakeAtMs = 0;
  /** `ai_native` 待消费唤醒原因（`ai_scheduled` / `intel_critical` 等）。 */
  private pendingAiNativeWakeReason: { reason: string; detail?: string } | null = null;
  /** `momentum_sniper` 后台 0-Token 3 分钟全市场雷达定时器（独立于每小时整点播报，命中即瞬间事件唤醒 AI 指挥官）。 */
  private sniperRadarWatchTimer: NodeJS.Timeout | null = null;
  private sniperRadarScanInFlight = false;
  private pendingSniperWake: SniperWakeEvent | null = null;
  private running = false;
  /**
   * 模型这一轮要求的"下次什么时候再看盘"（分钟）。
   *
   * ⚠️ **为什么要有实例字段**：它由**决策解析**产生（`tick` 的中段），
   * 而真正用来排期的是 `finally` —— 那里拿不到 `parsed` 的局部作用域。
   *
   * 每轮开始前必须清空，否则"这一轮它没提要求"会**继承上一轮的要求**，
   * 而那是一个很难在日志里看出来的错误（行为上表现为"偶尔莫名其妙地变慢"）。
   */
  private requestedNextCheckMinutes: number | undefined;
  private cycleInFlight = false;
  /**
   * 当前那一轮的 `AbortController`。
   *
   * ⚠️ 存在的理由：**硬超时必须真的取消那一轮**，而不只是放弃等待它。
   * 见 `inCycle` 里那段说明 —— 只放锁会让卡住的轮次变成永久持着
   * 138K 字符提示词的僵尸，累积起来把进程拖死。
   */
  private abortCurrentCycle: AbortController | null = null;

  /**
   * **操作员已请求停止**（2026-10-21 实盘抓到的 BUG：停止后 3 分钟还在开仓）。
   *
   * `stop()` 原来只做 `abortCurrentCycle.abort()` —— 那中断的是**在途 HTTP 请求**，
   * 而 `ai_team` 的一轮决策要跑 2-5 分钟，循环会接着跑完剩下步骤（包括下单）。
   *
   * ⚠️ **单向**：一旦置位不再清除。这台实例被丢弃，下次启动是新建的。
   * 双向开关会让"停止中又启动"的竞态重新打开。
   */
  private stopRequested = false;

  /**
   * **本轮开始时**是否已经有停止请求 —— 在 `runCycle` 开头取的状态快照。
   *
   * ## 为什么是快照，而不是"轮次开始时刻 vs 停止时刻"的墙钟比较
   *
   * 这里原来存的是 `cycleStartedAt = Date.now()`，判据写成
   * `cycleStartedAt < stopRequestedAt`。**毫秒粒度不是因果顺序**：
   * `start()` 之后立刻 `stop()` 时，这两个 `Date.now()` 完全可能落在
   * **同一毫秒** —— 于是"停止前就在跑的那一轮"被判成"停止之后才开始的"，
   * 整轮决策被跳过、**保护单根本没挂**（违反 §2.6）。
   *
   * 实测形态：`npm test` 全量（2126 条、并行、机器负载高）时
   * `autoTrader.test.ts` 的 "stopping a trader waits for the cycle already in
   * flight" 偶发红，而单独跑必绿；把 `Date.now()` 固定成同一个值可以 100% 复现。
   *
   * 而停止判据真正关心的是**先后关系**，不是时刻差 —— 带停止请求的
   * "停止前 / 停止后"二分，在**轮次开始那一刻**取一个快照就是精确的：
   *
   *   · 此刻还没有人请求停止 ⇒ 这一轮属于"停止前就在跑" ⇒ 把保护单挂完；
   *   · 此刻已有停止请求     ⇒ 这一轮是"停止之后才开始的" ⇒ 一个单都不下。
   *
   * 与时间比较的语义完全一致，只是不再有粒度歧义。见执行循环里那段判据。
   */
  private cycleStartedAfterStopRequest = false;
  /**
   * 有多少轮"超时了但还没真正结束"。
   *
   * ## 为什么需要这个计数
   *
   * `abort()` 是请求取消，不是保证终止 —— 如果某个 `work()` 卡在非网络的
   * `await` 上，它可能不理会 abort。那时唯一的安全阀是**不再开始新轮**：
   * 宁可短暂停摆（状态可查、错误会写进记录），
   * 也不要让一个不断累积的内存泄漏把整个进程拖死（**那在界面上看不见**）。
   */
  private zombieCycles = 0;

  /**
   * 每个"状态位"最近一次记下的文案。
   *
   * 用于 `emitOnChange()`：状态没变就不再记。键是状态位名（例如 `circuit-breaker`），
   * 值是上次记的文案 —— 文案变了（例如亏损比例变了）也算变化，会重新记一条，
   * 这样操作者既不会被重复刷屏，也不会漏掉数值的实质变化。
   */
  private stateNotices = new Map<string, string>();

  /**
   * 已经设过的**保证金模式**（symbol → 模式）。
   *
   * 存在的理由：`setMarginType` 要在**零持仓零挂单**时才能调，而一个标的的模式
   * 设好之后就不该反复调（每次都是一次签名请求，而且 `-4046` 重复设置虽然无害，
   * 但那是白花权重）。只在新标的、或模式配置变了时才真正打这一枪。
   *
   * 只活在进程内：**重启后重新设一遍是对的** —— 交易所侧可能被别的东西改回去。
   */
  /**
   * 仅用于本地订单记录补齐「保证金模式」显示列的缓存（启动时从历史 orders 表预热）。
   * 绝不拿它跳过交易所侧 `setMarginType()` 调用 —— 进程重启后必须以 `verifiedExchangeMarginMode` 为准。
   */
  private marginSet = new Map<string, string>();
  /** 本进程内已向交易所真实确认过的保证金模式（重启归零，确保 Gate/Binance 均先确认模式再设杠杆）。 */
  private verifiedExchangeMarginMode = new Map<string, string>();

  /**
   * 已经**告警过**的"方向反了的重建回合"（键 = `入场单→出场单`）。
   *
   * ⚠️ 同一个反向回合**每一轮对账都会再遇到一次**：它的成因是"成交历史的窗口起点落在
   * 持仓中间"（`getUserTrades(symbol, 500)` 拿不到窗口起点时的持仓），而这个起点
   * 在我们能读到的历史里是**固定的** —— 所以每一轮都会重建出同一个反向回合、
   * 每一轮都会被丢弃、每一轮都会想告警一次。
   *
   * 丢弃是对的（那种回合的价格/方向/盈亏全都不可信）；但**每轮刷一条 WARN**
   * 会让日志看起来像在持续出错，而且会把真正的新问题淹掉。
   * 所以：**同一个键只 WARN 一次**，之后降为 debug。
   */
  private reversedTripNotices = new Set<string>();
  /** 已经告警过的"重建腿边界存疑"（键 = `trade#<id>:<entry>→<exit>`），同一历史单后续对账降为 debug。 */
  private boundaryKeptNotices = new Set<string>();
  /** 进程内按标的增量成交缓存，避免每 15m 对账对历史冷币重复发多段 `/fapi/v1/userTrades` 触发 -1003 限流。 */
  private reconcileFillCache = new Map<string, ReconcileSymbolFillCacheEntry>();

  /**
   * 交易所允许的最大杠杆（symbol → 值）。**本进程缓存**，由周期开头预取。
   *
   * 为什么要有它：`RiskEnvironment` 的字段都是**同步**的（风控引擎不 await），
   * 而档位要从交易所读。所以取数发生在周期开头（`prefetchLeverageCaps`），
   * 这里只存结果给引擎同步查。
   *
   * 为什么缓存不用失效：档位是**交易所对账户的授信**，几分钟内不会变，
   * 而它变化时（比如开户满 30 天）下一轮重启或下一次预取自然会取到新的。
   * 每轮重取也不贵（weight 1），但没必要为每个候选各取一次。
   */
  private leverageCapCache = new Map<string, number>();
  /**
   * 非 `null` 时**本轮不下任何单** —— 账户处于双向持仓模式。
   *
   * ## 为什么需要它
   *
   * 双向模式（Hedge Mode）下币安要求每张单都带 `positionSide: 'LONG' | 'SHORT'`，
   * 而这个机器人一律发 `'BOTH'`，于是**每一笔下单都被拒**：`-4061`。
   * **平仓单也一样**（`reduceOnly` 不豁免 `positionSide`），所以是彻底瘫持。
   *
   * 原来 `ensurePositionMode()` 检测得到、但只记日志不阻止，周期照跑 ——
   * 从"账户被改"到"人看到日志"最多 30 分钟，这期间每次决策都白跑。
   *
   * ## 两条设置它的路径
   *
   * 1. **主动检查**（每 10 轮一次，为了不扰动模拟盘的墙钟）
   * 2. **下单失败时识别 `-4061`** —— 这一条才是关键：
   *    它让机器人**在第一次失败时就知道**，而不是再等最多 30 分钟。
   */
  private positionModeBlocked: string | null = null;
  /**
   * 已经跑过多少次对账。决定这一次是「例行浅对账」还是「全量深对账」。
   *
   * 见 `reconcileTradeHistory()`：浅对账只覆盖最近有活动的标的与账目，
   * 深对账才扫全生命周期。计数器是进程内的 —— 重启后第一次对账一定是深对账
   * （`0 % N === 0`），正好覆盖「停机期间发生的平仓」。
   */
  private reconcilePasses = 0;
  /**
   * Resolves when the cycle that currently holds `cycleInFlight` has finished.
   *
   * The flag alone is enough to keep the timer from overlapping itself, but two
   * other things mutate the same books — an operator stopping the trader and the
   * `/reconcile` endpoint — and both used to act while a cycle was mid-flight.
   * Stop could return while the cycle was still placing orders (the process then
   * exited and shut down without closing it), and reconcile ran a **second**
   * `AutoTrader` in parallel with the live one, so both could read the same
   * position and book the same close twice.
   *
   * Holding the promise makes "is a cycle running?" an awaitable question, which
   * is what lets shutdown and reconciliation serialise against it instead of
   * guessing.
   */
  private cyclePromise: Promise<void> | null = null;
  private cycleNumber: number;
  private consecutiveFailures = 0;
  private status: TraderStatus = 'stopped';
  private readonly risk = new RiskEngine();
  /** 本周期累计的智能执行单腿遥测（供 V4 周期汇总持久化 `executionStats`）。 */
  private cycleSmartExecutions: SmartExecutionTelemetryEvent[] = [];
  /** 停机信号控制器（`stop()` 瞬间 0ms 唤醒所有挂单协程并并行撤单复核）。 */
  private readonly stopAbortController = new AbortController();
  /** V5 活跃 Maker GTX 挂单按标的索引（供 30s 止损守卫与手工平仓 0ms 精准抢占并等待撤单结算排空）。 */
  private readonly activeMakerLegs = new Map<
    string,
    { controller: AbortController; done: Promise<void>; resolveDone: () => void }
  >();

  constructor(private readonly deps: AutoTraderRuntimeDeps) {
    // Resume numbering so the audit trail stays continuous across restarts.
    this.cycleNumber = deps.trader.lastCycleNumber;
    this.consecutiveFailures = deps.trader.consecutiveFailures;
    // 默认就是策略配置；AI 模式下每个周期开头会被刷成 AI 下发的那份。
    this.activeConfig = deps.config;

    /*
     * ⚠️ **候选池的大小由这一行决定。**
     *
     * 提示词预算原来硬编码 6 万，而候选池 = 预算 ÷ 每个候选的字符成本 ——
     * 一个 4 周期策略因此**只能看到 7 个标的**。实测某机器人连续 15 轮候选池
     * 都是 7 个、15 轮 0 决策，而它挂的模型能吃 100 万 token。
     *
     * 现在按模型自己报的输入上限算（`promptTokenBudget` 会 clamp 到
     * `[6万, 20万]`：下限保住既有行为，上限是成本）。
     *
     * 在这里算一次而不是每轮算：`aiModelId` 是机器人的属性，运行期不会变。
     */
    const modelLimit =
      deps.modelInputTokenLimit !== undefined && deps.modelInputTokenLimit > 0
        ? deps.modelInputTokenLimit
        : (aiModels.get(deps.trader.aiModelId)?.inputTokenLimit ?? 0);
    this.promptBudget = promptTokenBudget(modelLimit);

    /*
     * ⚠️ **把"每个标的已确认的保证金模式"从数据库恢复**（2026-10-18 修）。
     *
     * `marginSet` 原本只活在内存里，重启就清空。而 `recordOrder` 用它决定订单记录里
     * 「保证金模式」那一列写什么 —— 于是**每次部署之后，平仓/止损单的模式列就变成空白**。
     * 实测（线上 #11）：exit 37 笔缺 21、stop_loss 132 笔缺 12、entry 103 笔缺 0；
     * 同一标的 TIAUSDT 19 笔有值 9 笔无值 —— 正是"重启前 / 重启后"的分界。
     *
     * ## 这条只影响显示，不改变任何设置行为
     *
     * · `executeOpen` 里那段 `if (this.marginSet.get(symbol) !== wantedMode)` 仍然照旧：
     *   恢复出来的值等于想设的值时**跳过那次调用**（省一次权重）——
     *   而如果交易所侧被别处改过，下一次真正想改时仍会打到交易所。
     * · 拿不到（新标的、或历史订单里没有该标的）就保持空 Map，行为与改动前一致。
     *
     * 用 try/catch 兜住：**启动流程不能因为一个"显示用的缓存"而失败**。
     */
    try {
      for (const [symbol, mode] of orderStore.latestMarginTypeBySymbol(deps.trader.id)) {
        this.marginSet.set(symbol, mode === 'cross' ? 'crossed' : 'isolated');
      }
    } catch {
      /* 读不到就当作空 —— 与改动前一致，只是那一列会空。 */
    }
  }

  /**
   * 这一轮组装提示词用的 token 预算（见构造函数里的说明）。
   *
   * 它同时决定三件事：候选池能放多少个、选币阶段裁多少、以及最终发出去的请求多大。
   */
  private readonly promptBudget: number;

  /**
   * **本周期生效的配置** —— 交易路径全部读它，不再直接读 `this.deps.config`。
   *
   * 为什么要有这个字段而不是每次访问都调 `agent.configOverride()`：
   *
   *  - 那样每周期会读**六次**数据库并解析六次 JSON（配置在交易路径上被读六处）；
   *  - 更要紧的是，**同一周期内读到不同的配置会让行为无法解释** ——
   *    比如风控按 A 配置放行、下单按 B 配置取整。一次刷新、周期内不变，才可推理。
   */
  private activeConfig: StrategyConfig;

  /**
   * 最近一次跑周期时的**账户权益与历史最高水位**，供控制台回答
   * "它为什么一单都不开"。
   *
   * ## 为什么记这一份而不是让 `/stats` 自己算
   *
   * 周期里本来就在算这两个数（熔断器要用）。而 `/stats` 自己算要两趟查询
   * （今日已实现盈亏、历史最高水位），而这个端点每 5–12 秒被每个机器人拉一次 ——
   * `node:sqlite` 是同步的，那些查询会跑在**驱动交易循环的同一条事件循环**上。
   *
   * ## 它为什么不是"上一轮的结论"
   *
   * 只记**输入**（权益与高水位），不记裁决结果 —— 裁决在读取时用
   * `this.activeConfig` 重算，这样熔断解除（例如入金）之后控制台会立刻反映出来，
   * 而不是挂着一条过期的"被熔断"直到下个周期。
   */
  private lastBreakerInput: { equity: number; highWater: number } | null = null;

  /**
   * 刷新本周期生效的配置，并在 AI 模式下触发一次审视判断。
   *
   * `deps.agent` 不存在时这里**什么都不做** —— 老机器人的行为不受任何影响。
   */
  /**
   * BUG-1/BUG-2 修复：`ai_managed` 直接独立读取数据库 `agent_config_json` 并钳制三档硬上限，
   * 不再经由旧 1.0 `AgentRuntime.configOverride()`（避免被旧 1.0 隔离开关误伤或启动竞态回退）。
   */
  private syncManagedConfigFromDb(): void {
    const mode = this.deps.trader.mode;
    if (
      !usesManagedRadar(mode) &&
      !isAiNative(mode) &&
      !isPortfolioQuant(mode) &&
      !isMomentumSniper(mode)
    ) {
      return;
    }
    try {
      const raw = traderStore.get(this.deps.trader.id)?.agentConfigJson;
      if (typeof raw === 'string' && raw.length > 0) {
        const parsed = StrategyConfigSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          if (isPortfolioQuant(mode)) {
            this.activeConfig = clampPortfolioQuantConfig(parsed.data);
          } else if (isMomentumSniper(mode)) {
            this.activeConfig = clampMomentumSniperConfig(parsed.data);
          } else if (isAiNative(mode)) {
            this.activeConfig = clampAiNativeConfig(parsed.data);
          } else {
            this.activeConfig = clampAiManagedHardLimits(parsed.data);
          }
        }
      }
    } catch {
      /* 损坏 JSON 时保持当前 activeConfig，不阻断启动/周期 */
    }
  }

  private refreshAgentState(): void {
    if (
      usesManagedRadar(this.deps.trader.mode) ||
      isAiNative(this.deps.trader.mode) ||
      isPortfolioQuant(this.deps.trader.mode) ||
      isMomentumSniper(this.deps.trader.mode)
    ) {
      this.syncManagedConfigFromDb();
      return;
    }
    const agent = this.deps.agent;
    if (!agent) return;
    const override = agent.configOverride();
    if (override) this.activeConfig = override;
    // 不 await：审视可能跑几十秒，不能把 3 分钟的周期撑长。
    agent.triggerReview();
  }

  /* ---------------------------------------------------------------------- */
  /*  Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  get currentStatus(): TraderStatus {
    return this.status;
  }

  /**
   * 这个实例此刻是不是在**纸面模式**下跑 —— 由 broker 决定。
   *
   * ## 为什么必须能读出来
   *
   * `dryRun` 是**每次启动时传进去的参数**（`POST /traders/:id/start` 的 body，
   * 默认 `true`），**不持久化**。也就是说"这台机器人现在花的是真钱还是假钱"
   * 在启动之后**只存在于运行中的实例里** —— 数据库、列表、页头都看不到。
   *
   * 实测代价（本轮部署之后）：用 API 启动时忘了带 `{"dryRun": false}`，
   * 机器人以纸面模式跑了一整轮（开仓、挂保护单、被强制平仓，全是模拟的），
   * 而顶栏那个徽章读的是**进程级**的 `env.dryRun`，它显示「实盘」。
   * 两个说法不一致，而**没有任何一处**能看出这个机器人在模拟。
   */
  get isDryRun(): boolean {
    return this.deps.broker.isDryRun;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.setStatus('starting', null);

    // BUG-1 修复：在启动 30s 保护守卫之前立即同步一次持久化配置，彻底消除重启窗口期回退默认配置的风险。
    this.syncManagedConfigFromDb();
    this.loadPersistedAnomalyCooldowns();
    this.loadPersistedAtr15m();

    const mode = await this.deps.broker.ensureOneWayMode().catch((error) => ({
      changed: false,
      warning: `无法读取持仓模式：${(error as Error).message}`,
    }));
    if (mode.warning) this.emit('warn', mode.warning);

    this.setStatus('running', null);
    this.emit('info', `机器人「${this.deps.trader.name}」已启动`);

    /*
     * ── 首次决策：**看上次决策过了多久**，而不是无条件立刻跑 ──────────────
     *
     * ## 用户报的问题（2026-10-12）
     *
     * > 「你改代码的时候（提交更新部署代码到服务器后，服务器会重启对吧，
     * >  这时候运行中的机器人会被停止-启动，导致**决策周期刷新**……
     * >  就例如我运行中的赚大钱，**这一分钟才运行了 AI 分析，你下一分钟更新了程序，
     * >  机器人会被重新启动又马上进行分析**，你自己看着修，
     * >  不要为了机器人正常而影响你更新，**应该是两全其美**」
     *
     * ## 原来的写法为什么错
     *
     * 原来这里是无条件的：
     *
     *     void this.tick();            // ← 每次启动都立刻跑一轮
     *     this.scheduleNextCycle();
     *
     * 那句注释写的是「Run the first cycle immediately so the operator is not left waiting」
     * —— 对**操作员手动点启动**是对的（他想马上看到结果），
     * 但对**部署重启**是错的：机器人一分钟前刚跑完，重启后又跑一轮。
     *
     * 后果不只是"多花一次 AI 调用"：**决策周期被打乱**（AI 可能说"5 分钟后再看"，
     * 却被重启打断），而且每次部署都这样，累积起来就是"一直在重复分析同一段行情"。
     *
     * ## 修法：按 `lastCycleAt` 算剩余时间
     *
     * · **从没跑过**（`lastCycleAt` 为空）→ 立刻跑（首次启动，操作员在等）；
     * · **距上次不足一个周期** → 只排定时器等**剩余**时间（不重复分析）；
     * · **已超过一个周期**（停机很久）→ 立刻跑（行情已经变了，该看新的）。
     *
     * ⚠️ 这才叫"两全其美"：**操作员手动启动仍立刻看到结果**（新机器人或停机已久），
     * 而**部署重启不会打断正在跑的节奏**。
     *
     * ## 为什么用 `lastCycleAt` 而不是"进程内是否跑过"
     *
     * `lastCycleAt` 是**落库的**（`traders.last_cycle_at`），所以它跨重启有效 ——
     * 而"进程内标记"在重启后就丢了，等于没修。
     */
    const lastCycleAtMs = this.deps.trader.lastCycleAt
      ? new Date(this.deps.trader.lastCycleAt).getTime()
      : null;
    if (lastCycleAtMs !== null && Number.isFinite(lastCycleAtMs)) {
      this.lastCycleFinishedAtMs = lastCycleAtMs;
      this.lastCycleFinishedServerMs = lastCycleAtMs;
    }
    const cycleMs = Math.max(1, this.deps.trader.cycleIntervalMinutes) * 60_000;
    const elapsedMs = lastCycleAtMs === null ? Number.POSITIVE_INFINITY : Date.now() - lastCycleAtMs;

    /* 回撤守卫实时监控（每 30 秒）—— 见 `guardWatchTimer` 的说明。 */
    this.startGuardWatch();
    /* 智能托管 2.0 轻量异动雷达监控（每 3 分钟）—— 重大行情提前唤醒。 */
    this.startAnomalyWatch();
    /* AI 原生（实验）Tier-1 突发情报事件唤醒订阅（≥ 5 分钟防抖，stop() 自动退订）。 */
    this.startAiNativeIntelSubscription();
    /* 动量狙击（v2.0）后台 0-Token 3m A+ 雷达守护（命中或持仓事件即瞬间唤醒 AI 指挥官）。 */
    this.startSniperRadarWatch();

    if (elapsedMs >= cycleMs) {
      /* 从没跑过，或者停机超过一个周期 —— 立刻跑（操作员在等 / 行情已变）。 */
      void this.tick();
      this.scheduleNextCycle();
    } else {
      /*
       * 距上次不足一个周期 —— **只等剩余时间**，不重复分析。
       *
       * 日志要说清"为什么没有立刻跑"，否则操作员会以为启动卡住了
       *（这正是原来那句注释想避免的体验问题）。
       */
      const isPortfolio = this.deps.trader.mode === 'portfolio_quant';
      const isQuant = this.deps.trader.mode === 'quant' || isPortfolio;
      const isSniper = this.deps.trader.mode === 'momentum_sniper';
      const isClockAligned = isQuant || isSniper;
      const localNowMs = Date.now();
      const alignNowMs = isClockAligned ? this.marketNowMs() : localNowMs;
      const waitMs = isPortfolio
        ? alignPortfolioQuantDelayToBarCloseMs(
            alignNowMs,
            this.deps.trader.cycleIntervalMinutes,
            {
              traderId: this.deps.trader.id,
              lastCycleAtMs,
            },
          )
        : isClockAligned
          ? alignDelayToBarCloseMs(
              alignNowMs,
              this.deps.trader.cycleIntervalMinutes,
              undefined,
              lastCycleAtMs,
            )
          : cycleMs - elapsedMs;
      const targetIso = new Date(localNowMs + waitMs).toISOString().slice(11, 19);
      this.emit(
        'info',
        isSniper
          ? `动量狙击按整点播报对齐（+${this.deps.trader.cycleIntervalMinutes}m 周期）—— 距上次唤醒 ${Math.max(0, Math.floor(elapsedMs / 60_000))} 分钟，约 ${Math.ceil(waitMs / 60_000)} 分钟后（UTC ${targetIso}）整点播报（期间 3m 后台雷达命中即唤醒）。`
          : isQuant
            ? `纯量化按 ${this.deps.trader.cycleIntervalMinutes}m K 线收盘对齐（+3s）—— 距上次决策 ${Math.max(0, Math.floor(elapsedMs / 60_000))} 分钟，约 ${Math.ceil(waitMs / 60_000)} 分钟后（UTC ${targetIso}）执行下一轮。`
            : `距上次决策仅 ${Math.max(0, Math.floor(elapsedMs / 60_000))} 分钟（周期 ${this.deps.trader.cycleIntervalMinutes} 分钟）` +
                ` —— 不重复分析，约 ${Math.ceil(waitMs / 60_000)} 分钟后进行下一轮。`,
      );
      this.nextCycleAt = localNowMs + waitMs;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.nextCycleAt = null;
        void this.tick();
        this.scheduleNextCycle();
      }, waitMs);
    }
  }

  /**
   * **下一轮决策的预定触发时刻**（epoch 毫秒；没有排程时为 `null`）。
   *
   * ## 为什么由服务端给，而不是让界面自己算
   *
   * 用户 2026-10-07 的要求：「能在这里加入一个倒计时吗？让我明显知道下一轮决策剩余周期」。
   *
   * 界面自己算只能拿"上一轮的时间 + 配置里的周期"，而**实际延迟还取决于两件界面看不到的事**：
   *
   *   · **模型自己要求的间隔**（`requestedMinutes`）—— 它可以说"这个突破正在形成，5 分钟后再叫我"，
   *     也可以说"这行情没意思，一小时后再看"。那**不是配置值**。
   *   · **失败时的短重试** —— 上游 5xx 之后不该白等一整个周期。
   *
   * 两者都只在 `scheduleNextCycle()` 里算得出来。所以**在排出定时器的那一刻**把
   * 真实触发时刻记下来，由 API 带给界面 —— 界面只负责每秒刷新显示，不做推算。
   * **推算出来的倒计时会骗人**（模型说 5 分钟、界面显示 60 分钟），那比没有倒计时更糟。
   */
  public nextCycleAt: number | null = null;

  /**
   * 排下一次周期 —— **用自续期的 `setTimeout` 链，不用 `setInterval`。**
   *
   * ## 为什么必须换掉 `setInterval`
   *
   * 原来这里是一句 `setInterval(() => tick(), cycleIntervalMinutes * 60_000)`，
   * 间隔在**启动那一刻读一次就固定住了**。
   *
   * 于是「决策周期由 AI 调整」这件事在**结构上不可能** ——
   * AI 就算改了那个值，也要等机器人重启才生效，而重启不是它能做的。
   * 用户实测看到的「每次 AI 周期还都是 3 分钟」，根因就在这里。
   *
   * **自续期的写法让每一轮都重新读一次当前值**，AI 改完下一轮就生效。
   *
   * ## 为什么是"跑完再排下一次"，而不是"先排好再跑"
   *
   * 周期本身耗时不定（模型调用几秒到几十秒）。固定间隔的 `setInterval`
   * 在周期比间隔还长时会**重叠执行** —— 那意味着同一时间有两个决策在跑，
   * 而它们会读同一份持仓、可能各下一单。**串行是这里唯一安全的选择。**
   */
  /** 优先使用交易所服务端校正时钟（对齐 K 线收盘），未提供时回退本地时钟。 */
  private marketNowMs(): number {
    const fn = (this.deps.market as { serverNowMs?: () => number }).serverNowMs;
    if (typeof fn === 'function') {
      const t = fn.call(this.deps.market);
      if (Number.isFinite(t) && t > 0) return t;
    }
    return Date.now();
  }

  private scheduleNextCycle(retrySoon = false, requestedMinutes?: number): void {
    if (this.timer) clearTimeout(this.timer);
    /*
     * 每次排期都**重新读**数据库里的值 —— 那是 AI 改完之后的真实值。
     *
     * 读失败时退回启动时那份（`deps.trader`），不让一次数据库抖动
     * 把周期变成 NaN 或 0 而疯狂空转。
     */
    let minutes = this.deps.trader.cycleIntervalMinutes;
    let mode: string = this.deps.trader.mode;
    try {
      const fresh = traderStore.get(this.deps.trader.id);
      if (fresh) {
        if (Number.isFinite(fresh.cycleIntervalMinutes)) {
          minutes = fresh.cycleIntervalMinutes;
        }
        mode = fresh.mode;
      }
    } catch {
      /* 用启动时那份 */
    }
    /*
     * ⚠️ **失败的轮次用短间隔重试**（`retrySoon`）——
     *
     * 用户 2026-10-01 的截图：控制台上连着两条「失败 · AI 服务不可用」（#542、#543），
     * 而那是**上游偶发**故障（同轮内的 2 次重试都撞上同一段窗口）。
     * 系统原来的行为是"失败 → 等一整个周期（30 分钟）"，
     * 于是**服务商抖动几分钟，代价是一小时**。
     *
     * 实测同一份日志：`#1777` 下一轮就成功了 —— 上游恢复得很快，
     * 只是没人早一点再问它一次。
     *
     * 这不是退避（那会掩盖问题、拖慢恢复），而是**只提前、不推后**：
     * 正常轮次仍按 AI 设定的周期走，见 `cycleSchedule.ts`。
     */
    /*
     * ⚠️ **模型自己要求的"下次什么时候再看"优先**（`requestedMinutes`）。
     *
     * 用户 2026-10-02 的原话：
     *
     *   「不是系统喂给 AI 什么，AI 就只能**定时定点**的去做，这不是智能，
     *     也不是 AI，这是传统机器人了。」
     *   「会像真人一样，**决定何时做什么事情**。」
     *
     * 在此之前这一行只有配置里的周期 —— 它没法说"这个突破正在形成，5 分钟后再叫我"，
     * 也没法说"这行情没意思，一小时后再看"。而**这两件事都是交易判断本身**。
     *
     * 边界与"失败时取较小者"的规则都在 `nextCycleDelayMs` 里（单一处）。
     * 传 `undefined` 表示它没提这个要求 —— 那是**不同的意图**，不能当成 0。
     */
    const delayMs = nextCycleDelayMs({
      failed: retrySoon,
      cycleIntervalMinutes: minutes,
      mode,
      traderId: this.deps.trader.id,
      ...(mode === 'quant' || mode === 'portfolio_quant' || mode === 'momentum_sniper'
        ? {
            nowMs: this.marketNowMs(),
            lastCycleAtMs: this.lastCycleFinishedServerMs,
          }
        : {}),
      ...(requestedMinutes === undefined ? {} : { requestedMinutes }),
    });
    /* 记下真实触发时刻供界面倒计时；若本轮已预约更早的 `ai_native` 提前复查定时器，保留较早者。 */
    const nowMs = Date.now();
    const normalNext = nowMs + delayMs;
    this.nextCycleAt =
      this.aiNativeScheduledTimer !== null &&
      this.aiNativeScheduledAtMs !== null &&
      this.aiNativeScheduledAtMs > nowMs
        ? Math.min(normalNext, this.aiNativeScheduledAtMs)
        : normalNext;
    this.timer = setTimeout(() => {
      /*
       * ⚠️ **触发时立刻清空** —— 否则一轮正在跑的时候，界面会拿"已经过去的那个时刻"
       * 继续算，显示成 `0:00` 并一直不动。清空之后组件不渲染（`null` → 不显示），
       * 等这一轮跑完排出下一次时再出现。
       */
      this.nextCycleAt = null;
      void this.tick();
    }, delayMs);
  }


  /**
   * **事件驱动的提前唤醒** —— 让"不等定时"这件事真正落地。
   * ## 用户的要求（这是本方法存在的理由）
   *
   * > 「系统**不再是像现在这样定时去工作**，而是持续、并发的工作，增加盈利的可能」
   * > 「举例子：总管委派子代理去做市场调研……然后做相应的动作
   * >  （**开仓、平仓、调仓**等等）」
   *
   * ## 缺的到底是哪一块
   *
   * 系统已经有两者：
   *   · **AI 可以要求"下次什么时候再看"**（1–120 分钟，见 `cycleSchedule.ts`）；
   *   · **成交后立刻对齐账本**（`manager.scheduleFillReconcile`）。
   *
   * 但没有的是：**成交（尤其是止损被打掉）之后，决策循环并不知道**。
   * 账本已经对了，而团队要等到下一个周期（最长 120 分钟）才重新评估。
   * 那意味着：**仓位已经没了，团队还在按"持有"思考。**
   *
   * ## 为什么只对 `ai_team` 开启（刻意的边界）
   *
   * 用户有一条硬约束：
   *
   * > 「你现在的更新迭代**不要影响我现在实盘跑的机器人**：赚大钱」
   *
   * `#10 赚大钱` 是 `ai_managed`。对它在成交后插一次额外决策**会改变它的行为**
   *（多一次模型调用、可能多一次调仓判断）—— 而那正是用户说不要的。
   *
   * 所以门开在**新模式**上：`ai_team` 拿到事件驱动，现有模式的行为**逐字节不变**。
   * 等新模式的这套机制在真实盘上验证够了，再考虑是否推广。
   *
   * ## 防死循环（这是必须的，不是可选的）
   *
   * 调研里 MAST 分类法的实测数据：**步骤重复占 15.7%**。
   * 而"成交 → 唤醒 → 决策 → 又成交 → 又唤醒"正是最典型的重复形状。
   * 三道闸：
   *
   *   ① **最小间隔** `EARLY_WAKE_MIN_GAP_MS` —— 上一次唤醒太近就不理；
   *   ② **只提前不推后** —— 已经排在更早的时刻时什么都不做；
   *   ③ **在飞轮次不打断** —— `cycleInFlight` 时不重排（否则会把正在跑的轮次切碎）。
   */
  /* ---------------------------------------------------------------------- */
  /*  回撤守卫实时监控                                                        */
  /* ---------------------------------------------------------------------- */

  /** 启动实时回撤/保本守卫（事件驱动 1s 标记价穿价 <5ms 触发 + 30s 定时兜底，可用 `AQ_GUARD_WATCH_SECONDS` 调）。 */
  private startGuardWatch(): void {
    if (this.guardWatchTimer !== null) return;
    const raw = Number(process.env.AQ_GUARD_WATCH_SECONDS ?? '');
    const seconds = Number.isFinite(raw) && raw >= 5 ? Math.min(raw, 300) : 30;
    const timer = setInterval(() => {
      if (!this.running) return;
      void this.runGuardTick();
    }, seconds * 1000);
    /* 不因为这个定时器把进程吊住 —— 它是可丢弃的。 */
    timer.unref();
    this.guardWatchTimer = timer;
    this.syncMarkGuardSubscriptions();
    this.emit('info', `回撤守卫实时监控已启动（1s 穿价事件直推 + 每 ${seconds} 秒兜底检查）。`);
  }

  /**
   * 将当前在途持仓、待成交限价单以及 `momentum_sniper` 结构化 `WAIT` 观察条件同步到进程级 `!markPrice@arr@1s` 推送总线。
   * 仅对实际持有/挂单/活跃观察的少数标的注册回调，空仓无观察时零订阅、零 CPU 占用。
   */
  private syncMarkGuardSubscriptions(): void {
    if (!this.running || !this.isBinanceExchange()) {
      this.clearMarkGuardSubscriptions();
      return;
    }
    try {
      const openLocals = positionStore.open(this.deps.trader.id);
      const pendingLocals = positionStore.pending(this.deps.trader.id);
      const isSniper = isMomentumSniper(this.deps.trader.mode);
      const sniperState = isSniper ? readSniperState(this.deps.trader.id) : null;
      const nowMs = Date.now();
      const activeWatchNotes: Array<{
        symbol: string;
        side: 'long' | 'short';
        triggerPrice: number | null;
        triggerSide: 'above' | 'below' | null;
        invalidatePrice: number | null;
        atMs: number;
        note: string;
      }> = [];
      if (sniperState) {
        for (const [rawSym, note] of Object.entries(sniperState.watchNotes)) {
          if (!note || note.action === 'reject') continue;
          const ageMs = nowMs - note.atMs;
          if (ageMs < 0 || ageMs >= SNIPER_WATCH_NOTE_TTL_MS) continue;
          const sym = normalizeSymbol(note.symbol || rawSym);
          if (!sym) continue;
          const trigPx =
            typeof note.triggerPrice === 'number' && Number.isFinite(note.triggerPrice) && note.triggerPrice > 0
              ? note.triggerPrice
              : null;
          const trigSide =
            trigPx !== null && (note.triggerSide === 'above' || note.triggerSide === 'below')
              ? note.triggerSide
              : null;
          const invPx =
            typeof note.invalidatePrice === 'number' &&
            Number.isFinite(note.invalidatePrice) &&
            note.invalidatePrice > 0
              ? note.invalidatePrice
              : null;
          if ((trigPx !== null && trigSide !== null) || invPx !== null) {
            activeWatchNotes.push({
              symbol: sym,
              side: note.side === 'short' ? 'short' : 'long',
              triggerPrice: trigSide !== null ? trigPx : null,
              triggerSide: trigSide,
              invalidatePrice: invPx,
              atMs: note.atMs,
              note: note.note,
            });
          }
        }
      }

      if (openLocals.length === 0 && pendingLocals.length === 0 && activeWatchNotes.length === 0) {
        this.clearMarkGuardSubscriptions();
        return;
      }

      const nextTargets = new Map<
        string,
        {
          hasOpen: boolean;
          openSide: 'long' | 'short';
          openStopLoss: number | null;
          openTakeProfit: number | null;
          sniperTriggerPrice: number | null;
          hasPending: boolean;
          pendingSide: 'long' | 'short';
          pendingEntryPrice: number;
          pendingStopLoss: number | null;
          sniperPendingTp1MissPrice: number | null;
          sniperWatchTriggerPrice: number | null;
          sniperWatchTriggerSide: 'above' | 'below' | null;
          sniperWatchInvalidatePrice: number | null;
          sniperWatchSide: 'long' | 'short';
          sniperWatchNoteAtMs: number;
          sniperWatchNoteText: string;
        }
      >();

      for (const row of openLocals) {
        const sym = normalizeSymbol(row.symbol);
        if (!sym) continue;
        const plan = sniperState?.positions[sym];
        let sniperTriggerPrice: number | null = null;
        if (plan) {
          if (plan.stage === 'INITIAL' && plan.tp1Price > 0) {
            sniperTriggerPrice = plan.tp1Price;
          } else if (plan.stage === 'TP1_BANKED_BE' && plan.shelf2Trigger > 0) {
            sniperTriggerPrice = plan.shelf2Trigger;
          }
        }
        nextTargets.set(sym, {
          hasOpen: true,
          openSide: row.side === 'short' ? 'short' : 'long',
          openStopLoss:
            row.stop_loss !== null && Number.isFinite(row.stop_loss) && row.stop_loss > 0
              ? row.stop_loss
              : null,
          openTakeProfit:
            row.take_profit !== null && Number.isFinite(row.take_profit) && row.take_profit > 0
              ? row.take_profit
              : null,
          sniperTriggerPrice,
          hasPending: false,
          pendingSide: 'long',
          pendingEntryPrice: 0,
          pendingStopLoss: null,
          sniperPendingTp1MissPrice: null,
          sniperWatchTriggerPrice: null,
          sniperWatchTriggerSide: null,
          sniperWatchInvalidatePrice: null,
          sniperWatchSide: 'long',
          sniperWatchNoteAtMs: 0,
          sniperWatchNoteText: '',
        });
      }

      for (const pend of pendingLocals) {
        const sym = normalizeSymbol(pend.symbol);
        if (!sym) continue;
        const pPlan = sniperState?.pendingPlans[sym];
        const tp1Miss = pPlan && pPlan.tp1Price > 0 ? pPlan.tp1Price : null;
        const pSl =
          pend.stop_loss !== null && Number.isFinite(pend.stop_loss) && pend.stop_loss > 0
            ? pend.stop_loss
            : pPlan && pPlan.initialSl > 0
              ? pPlan.initialSl
              : null;
        const existing = nextTargets.get(sym);
        if (existing) {
          existing.hasPending = true;
          existing.pendingSide = pend.side === 'short' ? 'short' : 'long';
          existing.pendingEntryPrice = pend.entry_price > 0 ? pend.entry_price : 0;
          existing.pendingStopLoss = pSl;
          existing.sniperPendingTp1MissPrice = tp1Miss;
        } else {
          nextTargets.set(sym, {
            hasOpen: false,
            openSide: 'long',
            openStopLoss: null,
            openTakeProfit: null,
            sniperTriggerPrice: null,
            hasPending: true,
            pendingSide: pend.side === 'short' ? 'short' : 'long',
            pendingEntryPrice: pend.entry_price > 0 ? pend.entry_price : 0,
            pendingStopLoss: pSl,
            sniperPendingTp1MissPrice: tp1Miss,
            sniperWatchTriggerPrice: null,
            sniperWatchTriggerSide: null,
            sniperWatchInvalidatePrice: null,
            sniperWatchSide: 'long',
            sniperWatchNoteAtMs: 0,
            sniperWatchNoteText: '',
          });
        }
      }

      for (const watch of activeWatchNotes) {
        const existing = nextTargets.get(watch.symbol);
        if (existing) {
          existing.sniperWatchTriggerPrice = watch.triggerPrice;
          existing.sniperWatchTriggerSide = watch.triggerSide;
          existing.sniperWatchInvalidatePrice = watch.invalidatePrice;
          existing.sniperWatchSide = watch.side;
          existing.sniperWatchNoteAtMs = watch.atMs;
          existing.sniperWatchNoteText = watch.note;
        } else {
          nextTargets.set(watch.symbol, {
            hasOpen: false,
            openSide: 'long',
            openStopLoss: null,
            openTakeProfit: null,
            sniperTriggerPrice: null,
            hasPending: false,
            pendingSide: 'long',
            pendingEntryPrice: 0,
            pendingStopLoss: null,
            sniperPendingTp1MissPrice: null,
            sniperWatchTriggerPrice: watch.triggerPrice,
            sniperWatchTriggerSide: watch.triggerSide,
            sniperWatchInvalidatePrice: watch.invalidatePrice,
            sniperWatchSide: watch.side,
            sniperWatchNoteAtMs: watch.atMs,
            sniperWatchNoteText: watch.note,
          });
        }
      }

      this.markGuardTargets = nextTargets;
      const streams = getSharedMarketStreams();
      for (const [sym, unsub] of this.markGuardUnsubs) {
        if (!nextTargets.has(sym)) {
          unsub();
          this.markGuardUnsubs.delete(sym);
        }
      }
      for (const sym of nextTargets.keys()) {
        if (!this.markGuardUnsubs.has(sym)) {
          const unsub = streams.onMarkPriceUpdate(sym, (info) => {
            this.onWatchedMarkTick(sym, info.markPrice);
          });
          this.markGuardUnsubs.set(sym, unsub);
        }
      }
    } catch {
      /* 同步失败时仍由 30s 定时器兜底 */
    }
  }

  private clearMarkGuardSubscriptions(): void {
    for (const unsub of this.markGuardUnsubs.values()) {
      unsub();
    }
    this.markGuardUnsubs.clear();
    this.markGuardTargets.clear();
  }

  /**
   * 1s 标记价热路径回调（纯浮点比较 ~30ns，0 DB/REST/堆分配）：
   * 1) `momentum_sniper` 结构化 `WAIT` 条件：触及 `invalidatePrice` 自动清除；突破 `triggerPrice` <1ms 立即唤醒；
   * 2) 实盘/模拟盘触及 SL / TP / 狙击 TP1 / Shelf2 / 限价单成交或失效线时瞬间拉起守卫。
   */
  private onWatchedMarkTick(symbol: string, markPrice: number): void {
    if (!this.running || !(markPrice > 0)) return;
    const target = this.markGuardTargets.get(symbol);
    if (!target) return;

    // 1. 动量狙击 1s WS 结构化 WAIT 价格条件检查（零分配热路径）
    const watchInv = target.sniperWatchInvalidatePrice;
    const watchTrig = target.sniperWatchTriggerPrice;
    const watchTrigSide = target.sniperWatchTriggerSide;
    let watchInvalidated = false;
    if (watchInv !== null) {
      const invalidated =
        watchTrig !== null
          ? watchInv < watchTrig
            ? markPrice <= watchInv
            : markPrice >= watchInv
          : target.sniperWatchSide === 'long'
            ? markPrice <= watchInv
            : markPrice >= watchInv;
      if (invalidated) {
        watchInvalidated = true;
        target.sniperWatchInvalidatePrice = null;
        target.sniperWatchTriggerPrice = null;
        target.sniperWatchTriggerSide = null;
        try {
          const st = readSniperState(this.deps.trader.id);
          if (st.watchNotes[symbol]) {
            delete st.watchNotes[symbol];
            appendSniperJournal(
              st,
              {
                kind: 'note',
                symbol,
                summary: `1s WS 观察条件失效：标记价 ${markPrice} 触及失效价 ${watchInv}，已自动清除 WAIT 笔记`,
              },
              this.deps.trader.id,
            );
            st.updatedAtMs = Date.now();
            writeSniperState(this.deps.trader.id, st);
          }
        } catch {
          /* 状态清理失败不影响热路径 */
        }
        this.emit(
          'info',
          `[动量狙击 · WAIT失效清除] ${symbol} 标记价 ${markPrice} 触及失效价 ${watchInv}，已自动移除观察条件。`,
        );
        this.syncMarkGuardSubscriptions();
      }
    }
    if (!watchInvalidated && watchTrig !== null && watchTrigSide !== null) {
      const watchCrossed =
        watchTrigSide === 'above' ? markPrice >= watchTrig : markPrice <= watchTrig;
      if (watchCrossed) {
        const nowMs = Date.now();
        const prevWakeMs = this.sniperWatchWakeCooldownBySymbol.get(symbol) ?? 0;
        const watchSide = target.sniperWatchSide;
        const watchText = target.sniperWatchNoteText;
        target.sniperWatchTriggerPrice = null;
        target.sniperWatchTriggerSide = null;
        target.sniperWatchInvalidatePrice = null;
        try {
          const st = readSniperState(this.deps.trader.id);
          const curNote = st.watchNotes[symbol];
          if (curNote) {
            delete curNote.triggerPrice;
            delete curNote.triggerSide;
            delete curNote.invalidatePrice;
            st.updatedAtMs = nowMs;
            writeSniperState(this.deps.trader.id, st);
          }
        } catch {
          /* 状态更新失败不阻断即时唤醒 */
        }
        if (nowMs - prevWakeMs >= 60_000) {
          this.sniperWatchWakeCooldownBySymbol.set(symbol, nowMs);
          this.scheduleSniperWake({
            kind: 'radar_hit',
            watchTrigger: {
              symbol,
              side: watchSide,
              markPrice,
              triggerPrice: watchTrig,
              triggerSide: watchTrigSide,
              note: watchText,
            },
            detail: `WAIT条件触发 ${symbol} 标记价 ${markPrice} ${watchTrigSide === 'above' ? '突破' : '跌破'} ${watchTrig}${watchText ? `（${watchText.slice(0, 60)}）` : ''}`,
          });
        }
      }
    }

    if (this.guardInFlight) return;

    let crossed = false;
    if (target.hasPending) {
      const isLong = target.pendingSide === 'long';
      if (
        target.pendingEntryPrice > 0 &&
        (isLong ? markPrice <= target.pendingEntryPrice : markPrice >= target.pendingEntryPrice)
      ) {
        crossed = true;
      } else if (
        target.pendingStopLoss !== null &&
        (isLong ? markPrice <= target.pendingStopLoss : markPrice >= target.pendingStopLoss)
      ) {
        crossed = true;
      } else if (
        target.sniperPendingTp1MissPrice !== null &&
        (isLong
          ? markPrice >= target.sniperPendingTp1MissPrice
          : markPrice <= target.sniperPendingTp1MissPrice)
      ) {
        crossed = true;
      }
    }

    if (!crossed && target.hasOpen) {
      const isLong = target.openSide === 'long';
      if (
        target.openStopLoss !== null &&
        (isLong ? markPrice <= target.openStopLoss : markPrice >= target.openStopLoss)
      ) {
        crossed = true;
      } else if (
        target.openTakeProfit !== null &&
        (isLong ? markPrice >= target.openTakeProfit : markPrice <= target.openTakeProfit)
      ) {
        crossed = true;
      } else if (
        target.sniperTriggerPrice !== null &&
        (isLong ? markPrice >= target.sniperTriggerPrice : markPrice <= target.sniperTriggerPrice)
      ) {
        crossed = true;
      }
    }

    if (!crossed) return;
    const nowMs = Date.now();
    if (nowMs - this.lastPushGuardTriggerMs < 1_000) return;
    this.lastPushGuardTriggerMs = nowMs;
    void this.runGuardTick();
  }

  /** 启动动量狙击后台 0-Token 雷达监控（每 180 秒静默扫描，命中 A+ 或持仓事件才瞬间唤醒 AI）。 */
  private startSniperRadarWatch(): void {
    if (this.sniperRadarWatchTimer !== null) return;
    if (this.deps.trader.mode !== 'momentum_sniper') return;
    const raw = Number(process.env.AQ_SNIPER_RADAR_SECONDS ?? '');
    const seconds =
      Number.isFinite(raw) && raw >= 15
        ? Math.min(raw, 900)
        : MOMENTUM_SNIPER_RADAR_INTERVAL_SECONDS;
    const timer = setInterval(() => {
      void this.runSniperRadarWatchTick();
    }, seconds * 1000);
    timer.unref();
    this.sniperRadarWatchTimer = timer;
    this.emit(
      'info',
      `动量狙击后台 0-Token 雷达守护已启动（每 ${seconds} 秒扫描 Top-60，命中 A+ 信号或持仓事件即刻唤醒；无事件按 ${this.deps.trader.cycleIntervalMinutes}m 整点播报）。`,
    );
  }

  private stopSniperRadarWatch(): void {
    if (this.sniperRadarWatchTimer !== null) {
      clearInterval(this.sniperRadarWatchTimer);
      this.sniperRadarWatchTimer = null;
    }
    this.pendingSniperWake = null;
  }

  private scheduleSniperWake(wake: SniperWakeEvent): void {
    if (!this.running) return;
    this.pendingSniperWake = wake;
    if (this.cycleInFlight) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delayMs = 1500;
    const wakeActor = isSniperAiConfirmEnabled(this.effectiveConfig())
      ? '立即激活 AI 指挥官处理'
      : '立即触发 0-Token 纯算法审计执行';
    this.emit('info', `[动量狙击事件唤醒] ${wake.detail ?? wake.kind} —— ${wakeActor}。`);
    this.nextCycleAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextCycleAt = null;
      void this.tick();
    }, delayMs);
  }

  private async runSniperRadarWatchTick(): Promise<void> {
    if (!this.running || this.cycleInFlight || this.sniperRadarScanInFlight) return;
    if (this.deps.trader.mode !== 'momentum_sniper') return;
    this.sniperRadarScanInFlight = true;
    try {
      const wake = await runSniperBackgroundRadarTick({
        trader: this.deps.trader,
        config: this.effectiveConfig(),
        market: this.deps.market,
        registry: this.deps.registry,
        isInCooldown: (sym) => this.isInCooldown(sym),
      });
      if (wake && this.running && !this.cycleInFlight) {
        this.scheduleSniperWake(wake);
      } else if (this.running && !this.cycleInFlight) {
        // 每 3 分钟后台雷达静默巡航时顺手刷新权益快照（内置 30m 空仓去重；有持仓时实时绘制浮盈曲线）
        try {
          const [acc, pos] = await Promise.all([
            this.deps.broker.getAccountState(),
            this.effectivePositions(),
          ]);
          await this.recordEquity(acc, pos);
        } catch {
          /* 静默跳过 */
        }
      }
    } catch (err) {
      log.debug(`[${this.deps.trader.name}] 动量狙击后台雷达扫描跳过：${(err as Error).message}`);
    } finally {
      this.sniperRadarScanInFlight = false;
    }
  }

  /** 停止实时回撤/保本守卫（`stop()` 时调用）。 */
  private stopGuardWatch(): void {
    if (this.guardWatchTimer !== null) {
      clearInterval(this.guardWatchTimer);
      this.guardWatchTimer = null;
    }
    this.clearMarkGuardSubscriptions();
  }

  /* ---------------------------------------------------------------------- */
  /*  智能托管 2.0 轻量异动雷达提前唤醒（每 3 分钟，零 LLM 成本）                */
  /* ---------------------------------------------------------------------- */

  private startAnomalyWatch(): void {
    if (this.anomalyWatchTimer !== null) return;
    let mode: string = this.deps.trader.mode;
    try {
      const fresh = traderStore.get(this.deps.trader.id);
      if (fresh) mode = fresh.mode;
    } catch {
      /* 读失败用启动快照 */
    }
    if (mode !== 'ai_managed' && mode !== 'ai_native') return;

    const raw = Number(process.env.AQ_ANOMALY_WATCH_SECONDS ?? '');
    const seconds =
      Number.isFinite(raw) && raw >= 15 ? Math.min(raw, 900) : ANOMALY_WATCH_DEFAULT_SECONDS;
    const timer = setInterval(() => {
      void this.runAnomalyScanTick();
    }, seconds * 1000);
    timer.unref();
    this.anomalyWatchTimer = timer;
    // P2.2：真实非测试环境启动共享强平流 WS（非阻塞，失败自动降级；单测/模拟盘跳过以免挂死进程退出）
    if (
      !process.env.NODE_TEST_CONTEXT &&
      process.env.NODE_ENV !== 'test' &&
      process.env.AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH !== 'true' &&
      !this.isDryRun &&
      !getSharedForceOrderStream().getStatus().running
    ) {
      void getSharedForceOrderStream()
        .start()
        .catch((error) => {
          log.warn(
            `[${this.deps.trader.name}] 公开强平流 WS 启动跳过（自动静默降级）：${(error as Error).message}`,
          );
        });
    }
    this.emit('info', `异动雷达监控已启动（每 ${seconds} 秒纯数学轻量扫描，重大行情提前唤醒）。`);
  }

  private anomalyCooldownKey(): string {
    return `managed:anomaly_cooldown:${this.deps.trader.id}`;
  }

  private atr15mCacheKey(): string {
    return `managed_atr15m:${this.deps.trader.id}`;
  }

  /** 启动时恢复持久化 15m ATR 缓存，防止服务重启后首轮前追踪止损退化为固定 3.5%。 */
  private loadPersistedAtr15m(): void {
    try {
      const raw = settings.get(this.atr15mCacheKey());
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, number>;
      for (const [sym, val] of Object.entries(parsed)) {
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
          touchAtr15mCache(this.lastAtr15mBySymbol, sym, val);
        }
      }
    } catch {
      /* ATR 缓存损坏时忽略 */
    }
  }

  private persistAtr15m(): void {
    try {
      if (this.lastAtr15mBySymbol.size === 0) return;
      const traderId = this.deps.trader.id;
      const pinned: string[] = [];
      try {
        for (const p of positionStore.open(traderId)) pinned.push(p.symbol);
        for (const p of positionStore.pending(traderId)) pinned.push(p.symbol);
      } catch {
        /* 查持仓失败时仍按 LRU 尾部落盘 */
      }
      const out = selectPersistedAtr15m(this.lastAtr15mBySymbol, pinned, 120);
      if (Object.keys(out).length === 0) return;
      settings.set(this.atr15mCacheKey(), JSON.stringify(out));
    } catch {
      /* 持久化失败不阻断交易 */
    }
  }

  /** BUG-9 修复：从 settings 恢复未过期的标的异动冷却表，避免部署重启后短时间内重复唤醒同一标的。 */
  private loadPersistedAnomalyCooldowns(): void {
    try {
      const raw = settings.get(this.anomalyCooldownKey());
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, number>;
      const now = Date.now();
      for (const [sym, until] of Object.entries(parsed)) {
        if (typeof until === 'number' && Number.isFinite(until) && until > now) {
          this.anomalyCooldownBySymbol.set(sym, until);
        }
      }
    } catch {
      /* 冷却表损坏时忽略 */
    }
  }

  private persistAnomalyCooldowns(): void {
    try {
      const now = Date.now();
      const active: Record<string, number> = {};
      for (const [sym, until] of this.anomalyCooldownBySymbol) {
        if (until > now) active[sym] = until;
      }
      settings.set(this.anomalyCooldownKey(), JSON.stringify(active));
    } catch {
      /* 持久化失败不阻断交易 */
    }
  }

  private stopAnomalyWatch(): void {
    if (this.anomalyWatchTimer !== null) {
      clearInterval(this.anomalyWatchTimer);
      this.anomalyWatchTimer = null;
    }
    this.pendingAnomalyForcedSymbols.clear();
    this.pendingNoteTriggeredSymbols.clear();
    this.persistAnomalyCooldowns();
    this.persistAtr15m();
  }

  private async runAnomalyScanTick(): Promise<void> {
    let mode: string = this.deps.trader.mode;
    try {
      const fresh = traderStore.get(this.deps.trader.id);
      if (fresh) mode = fresh.mode;
    } catch {
      /* ignore */
    }

    const nowMs = Date.now();
    const gate = shouldRunAnomalyScan({
      mode,
      running: this.running,
      cycleInFlight: this.cycleInFlight,
      scanInFlight: this.anomalyScanInFlight,
      nowMs,
      lastCycleFinishedAtMs: this.lastCycleFinishedAtMs,
      lastAnomalyWakeAtMs: this.lastAnomalyWakeAtMs,
      nextCycleAtMs: this.nextCycleAt,
    });
    if (!gate.run) return;

    this.anomalyScanInFlight = true;
    try {
      const traderId = this.deps.trader.id;
      const openPos = positionStore.open(traderId);
      const pendingOrders = positionStore.pending(traderId);
      const heldSymbols = openPos.map((p) => p.symbol);
      const pendingSymbols = pendingOrders.map((o) => o.symbol);

      let calibration:
        | { weights?: Partial<import('../radar/ai500.js').Ai500Weights>; strongThreshold?: number; watchThreshold?: number }
        | undefined;
      try {
        const activeCal = managedAttributionStore.getActiveOptions(traderId);
        if (activeCal.applied) {
          calibration = {
            weights: activeCal.weights,
            strongThreshold: activeCal.strongThreshold,
            watchThreshold: activeCal.watchThreshold,
          };
        }
      } catch {
        /* 校准读取异常不阻断异动扫描 */
      }

      let activeNotes: readonly ManagedNote[] = [];
      try {
        activeNotes = managedNotesStore.listActive(traderId);
      } catch {
        /* 笔记读取异常不阻断异动扫描 */
      }

      const scanNowMs = Date.now();
      const effectiveCfg = this.effectiveConfig();
      const reentryCooldownUntilBySymbol = new Map<string, number>();
      const reentryMinutes = effectiveCfg.throttle.reentryCooldownMinutes;
      if (reentryMinutes > 0) {
        try {
          const windowMs = reentryMinutes * 60_000;
          const sinceIso = new Date(scanNowMs - windowMs).toISOString();
          for (const row of tradeEvents.recentExitsSince(traderId, sinceIso)) {
            const sym = normalizeSymbol(row.symbol);
            const cdMinutes = this.reentryCooldownMinutesForSymbol(sym, effectiveCfg, row.created_at);
            const untilMs = new Date(row.created_at).getTime() + cdMinutes * 60_000;
            if (cdMinutes > 0 && Number.isFinite(untilMs) && untilMs > scanNowMs) {
              reentryCooldownUntilBySymbol.set(sym, untilMs);
            }
          }
        } catch {
          /* 再入冷却读取异常不阻断异动扫描 */
        }
      }

      const cooledDirections = new Set<'long' | 'short'>();
      if (usesManagedRadar(this.deps.trader.mode)) {
        try {
          const latestEq = equityStore.latest(traderId)?.equity ?? this.deps.trader.initialEquity;
          const recentClosedForCooldown = tradeStore.list(traderId, 60);
          const dirCd = computeSameDirectionLossCooldown(
            recentClosedForCooldown
              .filter((t) => t.closeReason !== 'manual_partial')
              .map((t) => ({
                side: t.side === 'short' ? ('short' as const) : ('long' as const),
                netPnl: t.netPnl,
                closedAtMs: Date.parse(t.closedAt),
              })),
            scanNowMs,
            latestEq,
            effectiveCfg.riskControl.riskPerTradePercent,
          );
          if (dirCd.long && dirCd.long.untilMs > scanNowMs) cooledDirections.add('long');
          if (dirCd.short && dirCd.short.untilMs > scanNowMs) cooledDirections.add('short');
        } catch {
          /* 同向连亏冷却读取异常不阻断异动扫描 */
        }
      }

      const freeRolledCount = openPos.filter((p) =>
        isPositionStopAtBreakeven({
          side: p.side === 'short' ? 'short' : 'long',
          entryPrice: p.entry_price,
          stopLoss: p.stop_loss,
        }),
      ).length;

      const trigger = await scanManagedAnomaly({
        config: effectiveCfg,
        marketData: this.deps.marketData,
        market: this.deps.market,
        heldSymbols,
        pendingSymbols,
        freeRolledCount,
        cooldownUntilBySymbol: this.anomalyCooldownBySymbol,
        handledShockBySymbol: this.anomalyShockHandledBySymbol,
        reentryCooldownUntilBySymbol,
        activeNotes,
        calibration,
        ...(cooledDirections.size > 0 ? { cooledDirections } : {}),
        lastEntryWakeAtMs: this.lastEntryAnomalyWakeAtMs,
        nextCycleAtMs: this.nextCycleAt,
        nowMs: scanNowMs,
      });
      if (!trigger) return;
      if (!this.running || this.cycleInFlight) return;
      this.scheduleAnomalyWake(trigger);
    } catch (error) {
      log.debug(`[${this.deps.trader.name}] 轻量异动雷达扫描跳过：${(error as Error).message}`);
    } finally {
      this.anomalyScanInFlight = false;
    }
  }

  private scheduleAnomalyWake(trigger: ManagedAnomalyTrigger): void {
    const now = Date.now();
    for (const [sym, until] of this.anomalyCooldownBySymbol) {
      if (until <= now) this.anomalyCooldownBySymbol.delete(sym);
    }
    this.lastAnomalyWakeAtMs = now;
    if (trigger.kind === 'note_price_trigger' || trigger.kind === 'breakout_ignition') {
      this.lastEntryAnomalyWakeAtMs = now;
    }
    const triggerSym = normalizeSymbol(trigger.symbol);
    if (
      (trigger.kind === 'position_shock' || trigger.kind === 'btc_shock') &&
      trigger.shockBarOpenTime !== undefined
    ) {
      for (const [sym, rec] of this.anomalyShockHandledBySymbol) {
        if (now - rec.barOpenTime > 6 * 3_600_000) this.anomalyShockHandledBySymbol.delete(sym);
      }
      this.anomalyShockHandledBySymbol.set(triggerSym, {
        barOpenTime: trigger.shockBarOpenTime,
        multiple: trigger.shockMultiple ?? 0,
      });
    }
    this.anomalyCooldownBySymbol.set(triggerSym, now + ANOMALY_SYMBOL_COOLDOWN_MS);
    this.pendingAnomalyForcedSymbols.add(triggerSym);
    if (trigger.kind === 'note_price_trigger') {
      this.pendingNoteTriggeredSymbols.add(triggerSym);
    }
    this.persistAnomalyCooldowns();

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delaySec = Math.round(ANOMALY_WAKE_DELAY_MS / 1000);
    this.emit(
      'info',
      `[异动雷达唤醒] ${trigger.reason} —— 不等原定周期，${delaySec} 秒后提前唤醒决策。`,
    );
    this.nextCycleAt = now + ANOMALY_WAKE_DELAY_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextCycleAt = null;
      void this.tick();
    }, ANOMALY_WAKE_DELAY_MS);
  }

  /**
   * 一次实时守卫检查：先回撤守卫（平仓，落袋），再保本止损（移止损，让赢的单继续跑）。
   * 顺序与周期里那两步一致（见 `runCycle` 的 "Mechanical protections"）。
   *
   * 并发保护：与 `cycleInFlight` 互斥，且自身不可重入；同时暴露 `guardPromise` 给
   * `inCycle()` 与 `waitForIdle()` 等待，防止 30s 定时器和主循环并发对同一持仓平仓/改单。
   */
  private async runGuardTick(): Promise<void> {
    if (!this.running || this.guardInFlight) return;
    this.guardInFlight = true;
    let done: () => void = () => undefined;
    this.guardPromise = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      // P1 修复：锁外先对即将被 30s 守卫触及的活跃 Maker GTX 腿执行抢占 + 排空等待（零死锁，避免锁内 fire-and-forget 竞态）
      await this.preemptGuardAffectedActiveMakerLegs('guard_tick');
      await this.withExchangeWriteLock(() =>
        runMechanicalGuardTick({
          traderId: this.deps.trader.id,
          mode: this.deps.trader.mode,
          settlePendingEntries: () => this.settlePendingEntries(),
          settleDryRunPositions: this.isDryRun ? () => this.settleDryRunPositions() : undefined,
          applySniperGuard: isMomentumSniper(this.deps.trader.mode)
            ? async () => {
                const n = await applySniperPositionGuardForTrader({
                  traderId: this.deps.trader.id,
                  isDryRun: this.isDryRun,
                  isBinanceExchange: this.isBinanceExchange(),
                  broker: this.deps.broker,
                  registry: this.deps.registry,
                  emit: (level, message) => this.emit(level, message),
                  executeClose: (dec, rsn) => this.executeClose(dec, rsn),
                  executeReduce: (dec) => this.executeReduce(dec),
                  executeCancelPending: (dec) => this.executeCancelPending(dec),
                  replaceProtection: (input) => this.replaceProtection(input),
                  placeSniperMakerTp1: (input) => this.placeSniperMakerTp1(input),
                  onNativeMakerTp1Filled: (input) => this.syncSniperNativeTp1Fill(input),
                });
                if (n > 0 && isSniperAiConfirmEnabled(this.effectiveConfig())) {
                  this.scheduleSniperWake({
                    kind: 'position_event',
                    detail: `30s 机械守护触发 ${n} 项持仓/限价里程碑事件`,
                  });
                }
                return n;
              }
            : undefined,
          applyDrawdownGuard: () => this.applyDrawdownGuard(),
          applyThesisHardGuard: () => this.applyThesisHardGuard(),
          applyBreakevenGuard: () => this.applyBreakevenGuard(),
          emit: (level, message) => this.emit(level, message),
        }),
      );
    } catch {
      /* 单次失败不影响下一轮；既有止损单仍然有效。 */
    } finally {
      this.guardInFlight = false;
      this.guardPromise = null;
      if (this.running) this.syncMarkGuardSubscriptions();
      done();
    }
  }

  /**
   * Stop the loop and **wait for the cycle already running** to finish.
   *
   * Returning while a cycle is mid-flight is what let a shutdown land between
   * "entry filled" and "stop placed": the process exited, the timer was already
   * cleared so nothing would retry, and the account was left holding an
   * unprotected leveraged position (§2.6). Waiting here means the protection
   * order is either in place or the position has been flattened before `stop()`
   * resolves — which is the state shutdown needs in order to be safe.
   */
  /**
   * @param reason 停止原因，写进日志。
   * @param persist 是否把 `stopped` 写进数据库。
   *
   * `persist: false` 是给**进程关闭**用的，不是给"操作员点了停止"用的，
   * 这个区分很关键：
   *
   * `resumePersisted()` 只恢复 `running` / `safe_mode` / `error`，**刻意不恢复
   * `stopped`** —— 因为那被当作操作员的决定，自动启动它等于代码推翻人。
   *
   * 但关闭流程也会走 `stop()`。如果它照样写 `stopped`，那么**每一次部署或重启
   * 都会把所有机器人变成"操作员手动停止"**，重启后不再恢复 —— 机器人就此静默
   * 停摆，而控制台上看不出任何异常（状态显示为 stopped，像是有人点过）。
   *
   * 这个 bug 真实发生过：加了优雅停机之后，一次部署就静默停掉了正在跑的机器人。
   * 关闭是进程行为，不是人的决定，所以它不该留下"人的决定"这个痕迹。
   */
  async stop(reason = '操作员手动停止', persist = true): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopGuardWatch();
    this.stopAnomalyWatch();
    this.stopSniperRadarWatch();
    this.clearAiNativeScheduledCheck();
    this.stopAiNativeIntelSubscription();
    /*
     * ⚠️ **先把在途那一轮掐断，再去等它结束（2026-10-10，用户报的卡顿）。**
     *
     * 用户的原话：「机器人启动\停止，用户点击以后应该是瞬间完成……如果点了停止按钮，
     * 如果此时有运行中的 AI 请求也应该是立即终止」。
     *
     * 原来这里直接 `await waitForIdle()` —— 而那一轮可能正卡在一次 LLM 调用上
     * （实测单轮 1.8–9.9 分钟，硬超时更是 60 分钟），于是"点停止"要干等
     * 最多 `waitForIdle` 的 60 秒。**操作员点的是"停"，得到的却是"再等等"。**
     *
     * `abortCurrentCycle` 本来就有 —— 硬超时那条路径一直在用它真的拆掉在途请求
     *（见 `inCycle` 里那段注释：abort 会把 `work()` 掀掉）。所以这里只是
     * **让操作员的意图走同一条路**，而不是新造一个取消机制。
     *
     * 为什么可以安全地掐：那一轮此刻要么还没下单（纯 LLM 等待），要么在等交易所回执。
     * abort 影响的是 HTTP 等待，**不会撤销已经发出的下单请求** —— 已成交的仓位
     * 仍由对账与保护单兜住（`waitForIdle` 之后仍然照常等它收尾）。
     *
     * ---
     *
     * ## ⚠️ 但**进程关闭不能掐**（2026-10-12 修正，用户要求的"两全其美"）
     *
     * 用户的原话：
     *
     * > 「你改代码的时候（提交更新部署代码到服务器后，服务器会重启对吧，
     * >  这时候运行中的机器人会被停止-启动……**这个你得自己看着修**……
     * >  不要为了机器人正常而影响你更新，**应该是两全其美**」
     *
     * 实测证据（生产日志）：
     *
     * ```
     *   01:08:33  停止时上一轮决策未在时限内结束，可能留下未挂保护单的仓位
     *   01:08:41  机器人已启动（实盘）      ← 部署在 01:08 打断了一轮决策
     * ```
     *
     * **掐断正是那个窗口的成因**：一轮跑到"入场已成交、保护单还没挂"时被掐掉，
     * 循环也停了（`this.running = false`），于是**没有任何人会去补那张保护单** ——
     * 直到下一次启动对账才补上。中间那段就是**裸奔窗口**。
     *
     * 而"操作员点停止"与"部署重启"是**两种不同的意图**：
     *
     * | 场景 | 谁在等 | 该怎么做 |
     * |---|---|---|
     * | 操作员点停止（`persist=true`）| **人**在屏幕前等 | **立刻掐断**（要快）|
     * | 部署/进程关闭（`persist=false`）| **没人**在等 | **让它跑完**（可以等）|
     *
     * 所以掐断只在 `persist === true` 时做。
     */
    /*
     * ⚠️ **置位必须发生在 abort 之前**：abort 触发的错误处理可能先跑完，
     * 而在那个窗口里循环仍会认为"没被要求停止"。
     */
    this.stopRequested = true;
    if (!this.stopAbortController.signal.aborted) {
      this.stopAbortController.abort('stop');
    }
    this.abortAllActiveMakerLegs('stop');
    if (persist) {
      this.abortCurrentCycle?.abort('lifecycle');
    }
    const drained = await this.waitForIdle(persist ? 60_000 : SHUTDOWN_DRAIN_TIMEOUT_MS);
    if (!drained) {
      /*
       * The wait is bounded so a wedged exchange call cannot hang shutdown
       * forever — but a timeout must be **loud**, because the state it leaves is
       * the dangerous one: the cycle may be sitting between "entry filled" and
       * "stop placed", and the next cycle that would have fixed it can never run
       * now that the loop is stopped. That needs a human.
       */
      this.emit(
        'error',
        `停止时上一轮决策未在时限内结束，可能留下未挂保护单的仓位。请人工核对交易所持仓与挂单。`,
      );
    }
    if (persist) this.setStatus('stopped', null);
    this.emit('info', `机器人「${this.deps.trader.name}」已停止（${reason}）`);
  }

  /**
   * **立刻中止在途的那一轮决策**（拆掉正在等待的 LLM 请求）。
   *
   * 给操作员的"停止"用：那条路径不该干等一轮跑完（见 `stop()` 里的说明）。
   * 幂等，没有在途轮次时是空操作。
   */
  abortInFlightCycle(): void {
    this.abortAllActiveMakerLegs('lifecycle');
    this.abortCurrentCycle?.abort('lifecycle');
  }

  /**
   * Resolve once no cycle is running.
   *
   * `timeoutMs` bounds the wait so shutdown can never hang forever on a stuck
   * exchange call — but it returns `false` in that case rather than pretending
   * the cycle finished, so the caller can say so in the log.
   *
   * ## ⚠️ 超时定时器必须被清掉（2026-11-09，测试进程被拖住 60 秒）
   *
   * 原来这里是 `Promise.race([pending, new Promise(resolve => setTimeout(...))])`。
   * 竞速的一方赢了**不会取消另一方** —— 那个 `setTimeout` 仍然挂在事件循环上，
   * 一直到 `timeoutMs` 才释放。而 `timeoutMs` 默认是 **60 秒**。
   *
   * 实测代价：`npx tsx --test` 只跑一条用 `stop()` 的用例，两个被测用例本身
   * 合计 0.6 秒，**整个测试进程却要 60.19 秒才退出**（日志里的
   * `duration_ms: 60188`）—— 因为 `stop()` 调了两次 `waitForIdle`，留下两个
   * 60 秒的定时器在撑着事件循环。生产侧的停机路径同样会被拖住（`stopAll()` 里
   * 每个机器人一次），只是那里通常紧接着 `process.exit()`，所以没暴露出来。
   *
   * 所以改成手动清理：谁先完成谁 `clearTimeout`，一次调用最多只留一个
   * **确定会被释放**的定时器。
   */
  private withExchangeWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    this.exchangeWriteDepth += 1;
    const prev = this.exchangeWriteTail;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.exchangeWriteTail = next;
    return prev
      .then(() => this.writeLockCtx.run(true, fn))
      .finally(() => {
        this.exchangeWriteDepth -= 1;
        release();
      });
  }

  private withReusedExchangeWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.writeLockCtx.getStore() === true) {
      return fn();
    }
    return this.withExchangeWriteLock(fn);
  }

  private otherTraderOpenSymbolsOnAccount(): Set<string> {
    const accountId = this.deps.trader.exchangeAccountId;
    if (this.isDryRun || typeof accountId !== 'number' || accountId <= 0) {
      return new Set<string>();
    }
    return positionStore.openSymbolsForOtherTradersOnAccount(accountId, this.deps.trader.id);
  }

  async waitForIdle(timeoutMs = 60_000): Promise<boolean> {
    const inflight: Array<Promise<void>> = [];
    if (this.cyclePromise) inflight.push(this.cyclePromise);
    if (this.guardPromise) inflight.push(this.guardPromise);
    if (this.exchangeWriteDepth > 0) inflight.push(this.exchangeWriteTail);
    if (inflight.length === 0) return true;
    const pending =
      inflight.length === 1 ? inflight[0]! : Promise.allSettled(inflight).then(() => undefined);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (idle: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(idle);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      pending.then(
        () => finish(true),
        () => finish(true),
      );
    });
  }

  private setStatus(status: TraderStatus, error: string | null): void {
    this.status = status;
    traderStore.setStatus(this.deps.trader.id, status, error);
    eventBus.publish({
      type: 'trader_status',
      traderId: this.deps.trader.id,
      status,
      ...(error ? { detail: error } : {}),
    });
  }

  /**
   * 记一条属于本机器人的日志。
   *
   * ⚠️ **只走 logger 这一条路径**，不要在这里再 `runtimeLogs.write()` 与
   * `eventBus.publish()` 一次。
   *
   * 原来三样都做，而 `log[level]()` 会触发全局 sink（`server.ts` 的
   * `setLogSink`），sink 同样写库、同样推事件 —— 于是**一条日志变成两条库记录
   * 加两个前端事件**，界面上同一句话出现两遍。而且两条记录的归属还对不上：
   * sink 那条 `trader_id = NULL`（并带上 scope 前缀），这里那条才有真实 id。
   *
   * 现在把归属通过 `meta` 交给 sink，由它统一落盘与推送：
   *   · `traderId` —— 这条日志属于哪个机器人
   *   · `raw`      —— 不带机器人名前缀的原文（stdout 仍用带前缀的版本，
   *                   数据库与界面里则由 `trader_id` 表达归属，不必重复写名字）
   */
  private emit(level: 'info' | 'warn' | 'error', message: string): void {
    log[level](`[${this.deps.trader.name}] ${message}`, {
      traderId: this.deps.trader.id,
      raw: message,
    });
    /*
     * ⚠️ **一轮里发生的每一件事，顺带作为"当前步骤"推给界面（2026-10-10）。**
     *
     * ## 为什么挂在 `emit` 上，而不是在一轮的六个节点各写一次
     *
     * `emit` 本来就是"这一轮发生了什么"的唯一出口 —— 取数、模型调用与重试、
     * 执行、挂保护单、对账**全都走它**。挂在六个节点上意味着六处各自漂移；
     * 挂在这里则**自动覆盖未来新增的每一个步骤**，一行都不用改。
     *
     * ## 归属哪一轮：用 `cyclePromise` 判断，不加任何状态位
     *
     * `cyclePromise` 非空**恰好等价于**"有一轮在跑"（`inCycle` 里赋值、`finally` 清）。
     * 所以不需要额外的 set/clear，也就没有"异常路径忘了清"的那种 bug ——
     * 轮次外的日志（启动、对账、错误）不会被误当成某轮的步骤。
     *
     * **不落库**：它只活到这一轮结束（结论由 `decision` 事件带 `executionLog` 落库）。
     */
    if (this.cyclePromise !== null) {
      eventBus.publish({
        type: 'cycle_step',
        traderId: this.deps.trader.id,
        cycleNumber: this.cycleNumber,
        level,
        message,
        at: new Date().toISOString(),
      });
    }
  }

  /**
   * 只在**状态发生变化**时记一条，状态没变就不记。
   *
   * 用于"每个周期都成立"的状态（熔断生效、候选池被预算裁剪）。它们**每轮都会
   * 再次成立**，按事件每轮写一次的结果是：日志被同一句话填满，真正的异常被埋掉
   * —— 一个每轮都响的警告等于没有警告。
   *
   * 只在**进入**该状态时记一次；状态解除后再进入会重新记一次（这正是操作者
   * 需要知道的两个时刻：什么时候开始的、什么时候结束的）。
   *
   * `key` 用来区分不同的状态位（同一个机器人可能同时有多条这类状态）。
   */
  /*
   * `level` 含 `'error'`：有些**持续成立**的状态本身就是错误的，而不是"注意一下"。
   *
   * 加这条的直接原因是总账校验（`ledger-gap`）—— 「平台的账与交易所对不上」
   * 意味着账本不可信、而 AI 正照着它决策。把这种状态降级成 `warn` 只是为了让
   * 它挤进旧签名，那是**让告警去迁就类型**，正好反了。
   */
  /**
   * 只在**状态变化**时记一条 —— 同一个 key 下内容没变就不再记。
   *
   * ## ⚠️ `stateKey`：比较用的键**不必**等于写进日志的那句话
   *
   * 原来这里拿**整条 `message`** 当比较键。那对"文本固定"的告警是对的，但对
   * **句子里带数字**的那种就失效了：数字每轮都在变，于是"状态没变就不再记"
   * 永远不成立。
   *
   * 实测的代价：总账校验那条告警的差额在 `0.0119` 与 `0.0202` 之间来回，
   * 于是它**每一轮都写一条 error** —— 从 17:17 一直刷到 18:32，上百条。
   * 而它要说的其实是同一件事（"有持仓，所以差一个未平仓的持有成本"）。
   * **一个每轮都响的告警等于没有告警**，这个文件里已经为同一件事写过三回注释。
   *
   * 所以调用方可以传一个**不含数字的稳定键**（比如 `'ledger-gap'`）；
   * 状态真正解除时由 `clearStateNotice()` 清掉，下次进入会重新记一条。
   */
  private emitOnChange(
    key: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    stateKey?: string,
  ): void {
    const probe = stateKey ?? message;
    if (this.stateNotices.get(key) === probe) return;
    this.stateNotices.set(key, probe);
    this.emit(level, message);
  }

  /** 状态解除：下一次再进入时会重新记一条。 */
  private clearStateNotice(key: string): void {
    this.stateNotices.delete(key);
  }

  /**
   * 确保账户处于**单向持仓模式**，偏离了就改回来。
   *
   * 为什么每个周期都查一遍而不是只在启动时查：见 `runCycleBody` 里调用处的注释 ——
   * 简言之，这个模式只可能被机器人之外的东西改回去，而"下不了单但状态显示
   * running"是最危险的一种故障形态。
   *
   * 日志只在**状态变化**时写：正常（本来就是单向）时一次都不写。
   */

  /**
   * 预取交易所对这批标的**实际允许**的最大杠杆。
   *
   * ## 为什么值得每轮取一次
   *
   * 官方口径：能设的最大杠杆 = min(名义价值所在档的 `initialLeverage`, 账户级限制,
   * symbol 上限)。而**账户级那一项对子账户是硬的** —— 官方 FAQ：普通用户
   * 2025-08-12 之后新建的子账户，合约杠杆**不超过 5x**。
   *
   * 也就是说：**同一份策略配置，跑在主账户上能用 20x，跑在子账户上只能 5x。**
   * 在此之前引擎只认配置值，于是模型提 20x 会被交易所拒（`-4203`/`-4209`），
   * 而它收到一句**自己无法预先算出来**的拒绝。
   *
   * ## 取舍
   *
   * `weight 1`／次，一个周期最多几个标的 —— 与"模型反复提一个注定被拒的杠杆、
   * 白烧一整轮决策"相比，这个成本可以忽略。读失败什么都不做（引擎退回只用配置上限），
   * **不会让交易停下来**。
   */
  private async prefetchLeverageCaps(symbols: readonly string[]): Promise<void> {
    const unique = [...new Set(symbols)];
    await Promise.all(
      unique.map(async (symbol) => {
        /* 同一个进程里取过一次就够了：这是交易所对账户的授信，不会几分钟就变。 */
        if (this.leverageCapCache.has(symbol)) return;
        const cap = await this.deps.broker.getMaxLeverage(symbol).catch(() => null);
        if (cap !== null && cap > 0) this.leverageCapCache.set(symbol, cap);
      }),
    );
  }

  /**
   * 参数改动的频率闸门：返回 `null` 表示放行，否则返回**要如实回喂给模型**的拒绝原因。
   *
   * 完整理由见 `applyPatch` 里那段说明 —— 一句话：决策轮每 30 分钟一轮、
   * 每轮可调 3 次，没有闸门时一天能改 144 次，参数会振荡而任何改动都来不及被验证。
   *
   * 记账放在 `settings` 里（同一前缀 `param_change:`），所以**重启不清零** ——
   * 否则一次重启就等于把配额重置，而那正是"频繁部署让抖动更严重"的形态。
   */
  private paramChangeGate(traderId: number): string | null {
    const now = Date.now();
    const recent = this.recentParamChanges(traderId, now);

    const last = recent[0];
    if (last !== undefined && now - last < PARAM_CHANGE_MIN_INTERVAL_MS) {
      const waited = Math.round((now - last) / 60_000);
      return (
        `距离上一次参数改动只过了 ${waited} 分钟（下限 ` +
        `${Math.round(PARAM_CHANGE_MIN_INTERVAL_MS / 60_000)} 分钟）—— ` +
        '请先把上一次改动的结果看完再动它：改完立刻再改，等于两次都没被检验过。'
      );
    }
    if (recent.length >= PARAM_CHANGE_MAX_PER_HOUR) {
      return (
        `这一小时已经改过 ${recent.length} 次参数（上限 ${PARAM_CHANGE_MAX_PER_HOUR}）—— ` +
        '参数不是主要矛盾，先把注意力放回这一轮的行情上。'
      );
    }
    return null;
  }

  /** 最近一小时内**成功**的参数改动时间戳（新→旧）。 */
  private recentParamChanges(traderId: number, now: number): number[] {
    try {
      const raw = settings.get(`param_change_log:${traderId}`);
      if (!raw) return [];
      const parsed = JSON.parse(String(raw)) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((t) => Number(t))
        .filter((t) => Number.isFinite(t) && now - t < 60 * 60_000)
        .sort((a, b) => b - a);
    } catch {
      /* 读不到就当"没改过"—— 少一层限制好过让整个决策失败。 */
      return [];
    }
  }

  /** 记一次成功的参数改动（供下一轮的闸门判断）。 */
  private noteParamChange(traderId: number): void {
    const now = Date.now();
    const recent = this.recentParamChanges(traderId, now);
    settings.set(`param_change_log:${traderId}`, JSON.stringify([now, ...recent].slice(0, 20)));
  }

  private async ensurePositionMode(): Promise<void> {
    const mode = await this.deps.broker.ensureOneWayMode().catch((error) => ({
      changed: false,
      warning: `无法读取持仓模式：${(error as Error).message}`,
    }));

    if (mode.changed) {
      this.emit('warn', '账户此前处于双向持仓模式，已自动改回单向 —— 否则每一笔下单都会被交易所拒绝（-4061）。');
      this.positionModeBlocked = null;
      this.clearStateNotice('hedge-mode');
      return;
    }
    if (mode.warning) {
      /*
       * ⚠️ **不只是记一条日志，还要真的拦住下单。**
       *
       * 这里原来只有 `emitOnChange(...)` + `return` —— 周期照跑，
       * 于是每一笔决策都带着 `positionSide: 'BOTH'` 撞上 `-4061`。
       * 那三行的注释早就写明了「下不了单但状态显示 running 是最危险的一种故障形态」，
       * 而当时的实现只做到了"记录"。
       */
      this.positionModeBlocked = mode.warning;
      // 改不了（有持仓或挂单）——这是**持续成立**的状态，按变化记一次。
      this.emitOnChange('hedge-mode', 'warn', mode.warning);
      return;
    }
    this.positionModeBlocked = null;
    this.clearStateNotice('hedge-mode');
  }

  /**
   * Mark a cycle as in flight for its whole duration.
   *
   * One place owns the flag and the promise so they can never disagree: the flag
   * is what stops the timer from overlapping itself, and the promise is what lets
   * `stop()` and the reconcile endpoint wait for the cycle to finish instead of
   * writing the books underneath it.
   *
   * ## ⚠️ 为什么必须有硬超时（2026-10-02 实测：卡了 8.5 小时）
   *
   * 在此之前这里是一个**无超时**的包装 —— 而 `tick()` 的第一句是
   * `if (this.cycleInFlight) return;`：**它直接返回，并且不排下一次**。
   *
   * 所以只要有一个 `await` 永远不 resolve（网络连接半死、流读不到 EOS、
   * 上游网关既不回包也不断开），就会发生这件事：
   *
   *   1. `cycleInFlight` 永远是 `true`；
   *   2. 每次 `tick` 都在第一句返回，**不排下一次**；
   *   3. 于是机器人"看起来在跑"（状态 `running`），而**实际上一轮都不再发生**。
   *
   * 实测形态：`decision_records` 从 02:06 起再没有新条目，而日志里
   * 05:22 / 06:28 / 08:23 / 09:12 都还在打 "524 重试" ——
   * **八小时半里它每 30 分钟只是"被叫醒、发现上一轮还在、然后什么都不做"。**
   *
   * `AbortSignal.timeout` 管得住 `fetch` 本身，但"读到流结束"那一步在某类连接上
   * 不保证被 abort 唤醒。**一个无超时的等待没有义务去分辨是哪种情况** ——
   * 所以这里给它一个上限：宁可让已经卡住的轮次被释放（最坏是两轮重叠，
   * 而保护单在交易所侧兜底），也不要让整个机器人静默停摆。
   */
  private async inCycle<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.cycleInFlight = true;
    let done: () => void = () => undefined;
    this.cyclePromise = new Promise<void>((resolve) => {
      done = resolve;
    });
    /*
     * ⚠️ **超时必须真的取消那一轮，而不是只放锁。**
     *
     * ## 第一版留下的隐患（2026-10-02 服务器故障当天发现）
     *
     * 第一版只是 `Promise.race([work(), timeout])` —— 超时后 `finally` 释放了
     * `cycleInFlight`，**而 `work()` 仍在后台跑**。当时的注释写的是
     * 「最坏是两轮重叠，而保护单在交易所侧兜底」—— 那句话只算了**交易风险**，
     * 没算**内存**：
     *
     *   · 一轮的提示词是 138K 字符量级 + LLM 响应 + 工具数据；
     *   · 若那一轮**永远不结束**（它正是被判定为"卡住"才超时的），
     *     它就永久持着这些内存；
     *   · 而每一轮超时都会再留下一个。今天 524 超时频繁 →
     *     **僵尸轮次累积 → 内存耗尽**。
     *
     * 这与"释放执行锁"的初衷相反：加超时是为了**避免停摆**，
     * 而它顺带引入了一条**新的崩溃路径**。
     *
     * ## 现在的做法
     *
     * 给 `work()` 传一个 `AbortSignal`，超时时 `abort()` ——
     * LLM 客户端本来就接 `AbortSignal`（它用 `AbortSignal.timeout` 管单次调用），
     * 所以这一次中止会真的把在途请求拆掉、让 `work()` 抛错并退出。
     *
     * `this.zombieCycles` 是**兜底**：即使某个 `work()` 仍然没有响应 `abort`
     * （例如卡在非网络的位置），它也会被计数；达到上限时**不再开始新轮** ——
     * 宁可短暂停摆（用户看得见、上一轮的错误会写进状态），
     * 也不要让进程被一个不断累积的泄漏拖死（那是**看不见**的）。
     */
    this.abortCurrentCycle = new AbortController();
    const signal = this.abortCurrentCycle.signal;
    let timer: NodeJS.Timeout | null = null;
    try {
      /* 若 30s 实时守卫此刻正在跑，等它收尾再开始本轮（cycleInFlight 已置位，不会起新守卫）。 */
      if (this.guardPromise !== null) {
        await this.guardPromise.catch(() => undefined);
      }
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          /* 真的取消在途请求 —— 不只是放弃等待。 */
          this.abortCurrentCycle?.abort('timeout');
          /*
           * 记一笔"僵尸"：abort 是请求取消而不是保证终止。
           * 若那一轮之后真的结束了，`work()` 的 `.finally` 会把它减回来。
           */
          this.noteZombieCycle();
          reject(
            new Error(
              `一轮决策超过 ${Math.round((this.deps.cycleHardTimeoutMs ?? CYCLE_HARD_TIMEOUT_MS) / 60_000)} ` +
                '分钟仍未结束，已中止该轮并释放执行锁（下一轮照常排期）。',
            ),
          );
        }, this.deps.cycleHardTimeoutMs ?? CYCLE_HARD_TIMEOUT_MS);
      });
      return await Promise.race([
        work(signal).finally(() => {
          /*
           * 那一轮真的结束了 —— 如果它曾被记成僵尸，这里撤销。
           * 正常路径下 `zombieCycles` 根本不会被加过，这个减法是无害的。
           */
          if (this.zombieCycles > 0) this.zombieCycles -= 1;
        }),
        timeout,
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      this.cycleInFlight = false;
      this.cyclePromise = null;
      this.abortCurrentCycle = null;
      if (this.running) this.syncMarkGuardSubscriptions();
      done();
    }
  }

  /**
   * 记账"一轮超时了、而它还在后台跑"。
   *
   * 与 `inCycle` 分开写，是因为它要在**超时那一刻**记账，
   * 而 `inCycle` 的 `finally` 是**立刻**执行的（`Promise.race` 抛了就走到 finally）——
   * 两者之间隔着"那一轮实际上还在不在"。
   */
  private noteZombieCycle(): void {
    this.zombieCycles += 1;
    this.emit(
      'warn',
      `有一轮决策被中止后仍未真正结束（当前 ${this.zombieCycles} 轮）。` +
        '达到 2 轮时系统会暂停开启新轮 —— 短暂停摆好过内存被累积的僵尸轮次拖死。',
    );
  }

  /**
   * 熔断器**此刻**的读数 —— 让控制台能回答"它为什么一单都不开"。
   *
   * ## 为什么需要它
   *
   * 熔断生效时，`runCycle` 会**跳过整个决策周期**（连模型都不问），只把原因写进
   * 那一轮的 `executionLog`。于是操作员看到的是：状态 **running**、决策流里一条
   * `skipped`、权益一动不动 —— 而页面上的任何一处都没有说"它被熔断了、怎么解除"。
   * 实测这件事在生产上静默持续了 15 个周期。
   *
   * ## 为什么用当前配置重算，而不是回放上一轮的结论
   *
   * 熔断可能因为**外部原因**解除（入金、或 AI 调高上限）。回放旧结论会让控制台
   * 挂着一条过期的"被熔断"，而操作员刚往账户里打了钱。
   *
   * 还没跑过任何周期时返回"未熔断" —— 那时确实没有可判定的输入，
   * 而不是"确认没有熔断"。
   */
  private circuitBreakerCtx(): CircuitBreakerStateContext {
    return {
      traderId: this.deps.trader.id,
      traderName: this.deps.trader.name,
      isDryRun: this.isDryRun,
      broker: this.deps.broker,
      lastBreakerInput: this.lastBreakerInput,
      effectiveConfig: () => this.effectiveConfig(),
      emit: (level, message) => this.emit(level, message),
    };
  }

  /** 熔断器此刻读数（委托 `circuitBreakerState.ts`，统一走 `effectiveConfig()`）。 */
  circuitBreakerReading(): CircuitBreakerReading {
    return computeCircuitBreakerReading(this.circuitBreakerCtx());
  }

  /** 获取经出入金流水校正后的已实现高水位（委托 `circuitBreakerState.ts`）。 */
  private async resolveCircuitBreakerHighWater(
    config: StrategyConfig,
    account: AccountState,
    options?: { allowNetworkSync?: boolean },
  ): Promise<number> {
    return resolveCircuitBreakerHighWaterForTrader(
      this.circuitBreakerCtx(),
      config,
      account,
      options,
    );
  }

  /** 将对账顺带拉取的交易所 `TRANSFER` 流水幂等同步至高水位状态（委托 `circuitBreakerState.ts`）。 */
  private applyReconciledTransfers(
    events: readonly BinanceIncome[],
    account: AccountState | null,
  ): void {
    applyReconciledTransfersForTrader(this.circuitBreakerCtx(), events, account);
  }

  /**
   * **本轮真正生效的配置** —— 所有地方都该读它，而不是 `activeConfig`。
   *
   * ## 为什么需要这个函数（2026-10-19 实盘两次踩坑）
   *
   * 我先后把 JEV 的覆盖写在两个地方，两次都漏了别的消费者：
   * ```
   *   第一次写在 riskConfig  → 熔断读 config，没生效（连续 4 轮白跳）
   *   第二次写在决策循环里  → circuitBreakerReading 读 activeConfig，横幅仍显示旧值
   * ```
   * 根因是同一个：**"覆盖配置"这件事没有一个统一入口**，
   * 于是每个读配置的地方都得记得自己覆盖一次 —— 漏一处就是一个 bug。
   *
   * ⇒ 现在有唯一入口：`effectiveConfig()`。
   *   `activeConfig` 只在"装配期"用，运行期一律走这里。
   */
  private startAiNativeIntelSubscription(): void {
    if (!isAiNative(this.deps.trader.mode) || this.aiNativeIntelUnsub !== null) return;
    const DEBOUNCE_MS = 5 * 60_000;
    const WAKE_DELAY_MS = 5_000;
    this.aiNativeIntelUnsub = getSharedIntelHub().onCriticalEvent((events) => {
      if (!this.running || events.length === 0) return;
      const now = Date.now();
      if (this.lastAiNativeIntelWakeAtMs > 0 && now - this.lastAiNativeIntelWakeAtMs < DEBOUNCE_MS) {
        return;
      }
      const top = events[0]!;
      const title = (top.title || '突发高危情报').slice(0, 80);
      this.lastAiNativeIntelWakeAtMs = now;
      this.pendingAiNativeWakeReason = {
        reason: `intel_critical: ${title}`,
        detail: `${top.source} · ${top.eventAtBeijing}${top.symbols.length > 0 ? ` · ${top.symbols.slice(0, 5).join(',')}` : ''}`,
      };
      for (const s of top.symbols.slice(0, 6)) {
        const norm = normalizeSymbol(s);
        if (norm) this.pendingAnomalyForcedSymbols.add(norm);
      }
      if (this.cycleInFlight) return;
      this.clearAiNativeScheduledCheck();
      this.emit('info', `[AI原生·情报唤醒] ${title} —— 5 秒后提前触发决策复查。`);
      this.aiNativeScheduledAtMs = now + WAKE_DELAY_MS;
      this.nextCycleAt = this.aiNativeScheduledAtMs;
      const t = setTimeout(() => {
        this.aiNativeScheduledTimer = null;
        this.aiNativeScheduledAtMs = null;
        if (!this.running || this.cycleInFlight) return;
        this.nextCycleAt = null;
        void this.tick();
      }, WAKE_DELAY_MS);
      t.unref?.();
      this.aiNativeScheduledTimer = t;
    });
  }

  private stopAiNativeIntelSubscription(): void {
    if (this.aiNativeIntelUnsub) {
      try {
        this.aiNativeIntelUnsub();
      } catch {
        /* ignore */
      }
      this.aiNativeIntelUnsub = null;
    }
    this.pendingAiNativeWakeReason = null;
  }

  private clearAiNativeScheduledCheck(): void {
    if (this.aiNativeScheduledTimer !== null) {
      clearTimeout(this.aiNativeScheduledTimer);
      this.aiNativeScheduledTimer = null;
    }
    this.aiNativeScheduledAtMs = null;
  }

  private armAiNativeScheduledCheck(check: AiNativeScheduledCheck): void {
    if (!this.running || !isAiNative(this.deps.trader.mode)) return;
    const minM = AI_NATIVE_SAFETY_BOUNDS.minScheduleCheckMinutes;
    const maxM = AI_NATIVE_SAFETY_BOUNDS.maxScheduleCheckMinutes;
    const delayMin = Math.max(
      minM,
      Math.min(maxM, Number.isFinite(check.delayMinutes) ? Math.round(check.delayMinutes) : minM),
    );
    const delayMs = delayMin * 60_000;
    const now = Date.now();
    const minDebounceMs = minM * 60_000;
    const effectiveDelayMs =
      this.lastAiNativeScheduleArmedAtMs > 0 && now - this.lastAiNativeScheduleArmedAtMs < minDebounceMs
        ? Math.max(delayMs, minDebounceMs)
        : delayMs;
    this.clearAiNativeScheduledCheck();
    this.lastAiNativeScheduleArmedAtMs = now;
    const targetAt = now + effectiveDelayMs;
    this.aiNativeScheduledAtMs = targetAt;
    if (this.nextCycleAt === null || targetAt < this.nextCycleAt) {
      this.nextCycleAt = targetAt;
    }
    const cleanReason = (check.reason || '自主复查').slice(0, 120);
    for (const s of check.watchSymbols.slice(0, 6)) {
      const norm = normalizeSymbol(s);
      if (norm) this.pendingAnomalyForcedSymbols.add(norm);
    }
    this.emit(
      'info',
      `[AI原生·自主预约] ${Math.round(effectiveDelayMs / 60_000)} 分钟后提前复查：${cleanReason}` +
        (check.watchSymbols.length > 0 ? `（关注 ${check.watchSymbols.slice(0, 5).join(', ')}）` : ''),
    );
    const timer = setTimeout(() => {
      this.aiNativeScheduledTimer = null;
      this.aiNativeScheduledAtMs = null;
      if (!this.running || this.cycleInFlight) return;
      this.pendingAiNativeWakeReason = {
        reason: `ai_scheduled: ${cleanReason}`,
        ...(check.watchSymbols.length > 0
          ? { detail: `关注标的：${check.watchSymbols.slice(0, 6).join(', ')}` }
          : {}),
      };
      this.nextCycleAt = null;
      void this.tick();
    }, effectiveDelayMs);
    timer.unref?.();
    this.aiNativeScheduledTimer = timer;
  }

  private effectiveConfig(): StrategyConfig {
    if (usesManagedRadar(this.deps.trader.mode)) return clampAiManagedHardLimits(this.activeConfig);
    if (isAiNative(this.deps.trader.mode)) return clampAiNativeConfig(this.activeConfig);
    if (isPortfolioQuant(this.deps.trader.mode)) return clampPortfolioQuantConfig(this.activeConfig);
    if (isMomentumSniper(this.deps.trader.mode)) return clampMomentumSniperConfig(this.activeConfig);
    return this.activeConfig;
  }

  /**
   * 运行中安全热更新配置（名称 / 周期 / 起始权益 / 策略配置或智能托管风险护栏）。
   *
   * 仅替换内存里的元数据与 `activeConfig` 不可变引用，不中断当前在途决策、不改动交易所侧
   * 已有持仓与挂单；新配置将在下一轮决策周期立即生效，并写一条运行日志留痕。
   */
  applyLiveConfigUpdate(patch: {
    name?: string;
    cycleIntervalMinutes?: number;
    initialEquity?: number;
    strategyId?: number | null;
    config?: StrategyConfig;
    note?: string;
  }): void {
    if (patch.name !== undefined) this.deps.trader.name = patch.name;
    if (patch.cycleIntervalMinutes !== undefined) {
      this.deps.trader.cycleIntervalMinutes = patch.cycleIntervalMinutes;
    }
    if (patch.initialEquity !== undefined) this.deps.trader.initialEquity = patch.initialEquity;
    if (patch.strategyId !== undefined) this.deps.trader.strategyId = patch.strategyId;
    if (patch.config !== undefined) {
      const next = usesManagedRadar(this.deps.trader.mode)
        ? clampAiManagedHardLimits(patch.config)
        : isAiNative(this.deps.trader.mode)
          ? clampAiNativeConfig(patch.config)
          : isPortfolioQuant(this.deps.trader.mode)
            ? clampPortfolioQuantConfig(patch.config)
            : isMomentumSniper(this.deps.trader.mode)
              ? clampMomentumSniperConfig(patch.config)
              : patch.config;
      this.activeConfig = next;
    }
    if (patch.note) {
      this.emit('info', patch.note);
    }
  }

  /**
   * 让操作员**现在**就要一次策略审视。
   *
   * ## 为什么需要它
   *
   * `triggerReview` 从写下那天起就带着 `'manual'` 这条分支，`orchestrator.ts`
   * 的注释也写着"强制唤醒（操作员点"立即分析"）"—— **但那条路径从来不可达**：
   * 三个生产调用点（本文件的 `refreshAgentState`、`manager.ts` 的接线）全都没传参数，
   * 于是永远走 `'cycle'`。注释在描述一个不存在的能力。
   *
   * 后果不是"少一个按钮"，而是**操作员在等一个不会发生的审视**：AI 只在事件
   * （连亏、被拒、新结果）或 60 分钟兜底时才醒，想让它"现在就看一眼"没有任何办法。
   * 而"AI 睡着了/它到底在想什么"恰恰是操作员最需要能确认的事。
   *
   * ## 它不绕过什么
   *
   * 让路的是冷却与事件判据（那是操作员的明确意图）；**每小时预算照旧** ——
   * 否则一个手滑的连点就能把当天的 LLM 预算烧光。
   *
   * ## 为什么返回一个"请求已发出"而不是结果
   *
   * 审视是**异步**的（可能跑几十秒），而且它仍然可能被预算挡下。所以这里只能说
   * "请求已经发出、去哪里看结果"，**不能说"它正在审视"** —— 那是编造。
   */
  requestAgentReview(): { accepted: boolean; note: string } {
    if (
      this.deps.trader.mode === 'quant' ||
      this.deps.trader.mode === 'portfolio_quant' ||
      this.deps.trader.mode === 'momentum_sniper'
    ) {
      return {
        accepted: false,
        note: '量化引擎由确定性数学规则执行，零 LLM 调用，无需触发 AI 策略审视。',
      };
    }
    if (this.deps.trader.mode === 'ai_managed') {
      return {
        accepted: false,
        note: '智能托管 2.0 已由 AI500 雷达、持仓论点、反例衰减笔记与归因校准闭环接管，不再触发旧 1.0 策略师改参。',
      };
    }
    if (this.deps.trader.mode === 'ai_native') {
      return {
        accepted: false,
        note: 'AI 原生模式通过多轮工具调用与每 10 笔 / 72h 延迟反事实统计反思自进化策略手册，无需触发旧 1.0 策略师改参。',
      };
    }
    const agent = this.deps.agent;
    if (!agent) {
      return { accepted: false, note: '这个机器人不是 AI 托管模式 —— 它没有可审视的策略。' };
    }
    agent.triggerReview('manual');
    return {
      accepted: true,
      note: '已请求一次策略审视。它异步执行、且仍受每小时调用预算限制 —— 结果会出现在「最近决策」面板。',
    };
  }

  /**
   * Run exactly one cycle, outside the timer.
   *
   * Used by the console's "run now" action and by integration tests. Unlike
   * `tick()` it does not swallow failures, so a caller sees the real error.
   */
  async runOnce(): Promise<string> {
    if (this.cycleInFlight) throw new Error('上一轮决策尚未结束，请稍后再试。');
    if (this.deps.trader.mode === 'momentum_sniper' && !this.pendingSniperWake) {
      this.pendingSniperWake = { kind: 'manual_trigger', detail: '操作员手动触发即时巡检' };
    }
    return this.inCycle(async (signal) => {
      this.cycleNumber += 1;
      const summary = await this.runCycle(this.cycleNumber, signal);
      traderStore.recordCycle(this.deps.trader.id, this.cycleNumber, 0);
      /*
       * ⚠️ 与 `tick()` 成功分支同一处遗漏 —— `error` 也必须能回到 `running`。
       * 这两行是同一个判断的两份拷贝，理由见那一处的注释。
       */
      if (this.status === 'safe_mode' || this.status === 'error') {
        this.setStatus('running', null);
      }
      /*
       * 手动「立即分析」跑完后同步重置下一次定时周期，避免距定时轮次只剩几十秒时
       * 连续撞出两轮决策白耗 Token（不影响手动单次调用已停止的测试实例）。
       */
      const requested = this.requestedNextCheckMinutes;
      this.requestedNextCheckMinutes = undefined;
      this.lastCycleFinishedAtMs = Date.now();
      this.lastCycleFinishedServerMs = this.marketNowMs();
      if (this.running) {
        this.scheduleNextCycle(false, requested);
      }
      return summary;
    });
  }

  /**
   * **结清"交易所已不再挂着"的本地委托行** —— 供外部节奏调用。
   *
   * ## 为什么需要这个公开入口（2026-10-14 线上实测抓到的 BUG）
   *
   * `settleStaleOrders()` 原来只挂在**决策周期的对账**里。而线上 `#11`
   * （团队模式）实测：**36 条本地 `NEW` 委托，而交易所侧 0 条**
   *（`/fapi/v1/openOrders` 与 `/fapi/v1/openAlgoOrders` 都查过）。
   *
   * 逐条复刻它的判据，**它本来能结清全部 36 条**：
   * ```
   *   ① candidates（够老 + 非终态）      : 36 条
   *   ② activeProtectionIds（open 持仓）:  0 个
   *   ③ 交易所挂着                       :  0 条 → 可结清 36
   * ```
   * 也就是说**逻辑是对的，只是从未被执行** —— 因为团队模式的决策周期
   * 又慢又长，而结清挂在周期的对账那一步里。
   *
   * 所以给它一个**独立于决策周期**的入口，由 `manager` 的**自检循环**
   *（每 30 分钟，那条路径即使决策卡住也一定会跑）调用。
   *
   * ⚠️ 它只改账：既不撤单、也不重挂保护单，唯一依据是交易所自己说那张单还在不在
   *（见 `settleStaleOrders()` 的完整说明）。
   */
  async settleStaleOrderRecords(): Promise<number> {
    return this.settleStaleOrders();
  }

  /**
   * Run the ledger reconciliation pass, serialised against any running cycle.
   *
   * The `/reconcile` endpoint used to build a **second** `AutoTrader` over the
   * same exchange account and let it run while the live one was mid-cycle. Both
   * then reconciled the same position concurrently: both could see the position
   * gone, both could book the close, and one of them could close the local row
   * the other had just closed. Two writers, one ledger.
   *
   * Serialising means an in-flight cycle finishes (and books what it is going to
   * book) before the correction pass reads the ledger — so the pass corrects
   * rather than races.
   */
  async runReconcile(): Promise<{
    recovered: number;
    corrected: number;
    correctedAttempted: number;
    correctedKept: number;
    funding: number;
  }> {
    const idle = await this.waitForIdle();
    if (!idle) {
      // The cycle is stuck on something slow rather than finished. Skipping is
      // safe: the cycle reconciles at its own head, and this pass is a repair,
      // not a source of truth. Racing it would be the actual damage.
      this.emit('warn', '上一轮决策未在等待时限内结束，本次对账跳过，避免与交易周期并发写账。');
      /*
       * ══════════════════════════════════════════════════════════════════════
       *  ⚠️⚠️ **但"结清陈旧委托"必须照跑**（2026-10-14 线上实测抓到的 BUG）
       * ══════════════════════════════════════════════════════════════════════
       *
       * ## 事故：团队模式的委托列表在骗人（本地 36 条"已挂单"，交易所 0 条）
       *
       * 线上实测（`#11`）：
       * ```
       *   本地 orders 表 status='NEW'  : 36 条
       *   交易所 /fapi/v1/openOrders   :  0 条
       *   交易所 /fapi/v1/openAlgoOrders: 0 条（9 个标的逐个查）
       * ```
       * 用户看到的是「当前委托 28 · 已挂单（待对账）」，而**交易所一张都没有**。
       *
       * ## 为什么只有团队模式出问题
       *
       * ```
       *   #10（ai_managed）: 本地 NEW 4 条 · 持仓 2   ← 正常
       *   #11（团队）      : 本地 NEW 36 条 · 持仓 0  ← 全是孤儿
       * ```
       * 因为**团队模式的决策慢**（多智能体讨论 3–5 分钟）：
       * ```
       *   决策跑不完 → `cycleInFlight` 长期为真 → 这个 `!idle` 分支一直命中
       *   → reconcileTradeHistory() 整个被跳过
       *   → 挂在它里面的 settleStaleOrders() 永不执行
       *   → 孤儿委托永远不被结清
       * ```
       * 实测日志：#11 的对账**只跑过 2 次、跳过 1 次**，而 `settleStaleOrders`
       * 的结清日志**一条都没有**。
       *
       * ## 为什么结清可以安全地跑（而整个对账不能）
       *
       * `settleStaleOrders()` 的契约（见它的注释）：
       * ```
       *   · 只改账 —— 既不补撤单、也不重挂保护单
       *   · 唯一依据是【交易所自己】说这张单还在不在
       *   · 它读挂单列表、把交易所已不挂着的本地行写成终态
       * ```
       * 也就是说它**不写任何"交易所侧的事实"**，只写"本地记录的最终状态"。
       * 而上面那个 `!idle` 守卫的目的是"**避免与交易周期并发写账**" ——
       * 那指的是**成交与持仓的账**（`trades` / `positions`），
       * 而委托行的终态是**幂等的**（`orders.update()` 只把它推向终态，
       * 重复执行结果相同）。
       *
       * ⚠️ 保守起见仍然**只跑这一件事**，不跑 `reconcileTradeHistory()` 的其余部分 ——
       * 那些确实会与周期竞争（它们改 `trades` / `positions`）。
       */
      await this.settleStaleOrders().catch((error) => {
        log.warn(
          `[${this.deps.trader.name}] 对账被跳过时结清陈旧委托失败（不影响本周期交易）：${(error as Error).message}`,
        );
      });
      return { recovered: 0, corrected: 0, correctedAttempted: 0, correctedKept: 0, funding: 0 };
    }
    return this.withExchangeWriteLock(() => this.reconcileTradeHistory());
  }

  /**
   * 交易所刚推来一条**成交** —— 现在就把账本对齐，而不是等下一个周期。
   *
   * ## 为什么需要它（实测故障，不是设想）
   *
   * 用户数据流此前是**纯告警**：`onOrderUpdate` 只写一行日志，账本完全由每
   * `cycleIntervalMinutes`（生产里 45 分钟）一轮的周期对账刷新。于是：
   *
   *  · **交易所侧的止损/止盈触发后，账本死在上一轮周期那一刻。** 控制台在最长
   *    45 分钟里显示「当前持仓 0、委托全部待对账」，历史成交里也没有那一笔。
   *    实测 21:17:15 与 21:27:38 两笔保本止损成交，直到 21:46 操作员手动点
   *    「对账」才入账 —— 界面那 26 分钟里说的是**已经不存在的事**。
   *  · 更贵的是**入场限价单成交**：转正与挂保护单在同一段代码里
   *    （`settlePendingEntries`），而它只在周期开头跑。也就是说从成交到挂上
   *    交易所侧止损之间，敞口是**裸的**，时长等于"到下一个周期还有多久"。
   *    实测 HYPEUSDT 那一笔成交后近半小时没有任何保护单。
   *
   * 记账本身没有实时性问题，缺的只是一个**触发** —— 推送早就在手上了。
   *
   * ## 为什么不是让 WS 回调直接写库
   *
   * 因为那就成了「两个写者一个账本」。这里走 `waitForIdle()`，与
   * `runReconcile()` 同一条理由：周期正在跑时**直接返回**，它自己在这一遍里
   * 会做完全同样的事；抢进去只会让两边互相覆盖。套接字断掉也只是退回原来的
   * 行为（下一个周期对账），不会更差。
   *
   * ## 为什么这里不判断"机器人是否在运行"
   *
   * 调用方（`TraderManager.scheduleFillReconcile`）拿的是 `running` 表里的实例，
   * 停机会把还没到点的触发一并取消 —— 所以"只对运行中的机器人做"这条约束已经
   * 在唯一调用点上成立了。这里再判一次是**第二份拷贝**，而它的代价是"成交后
   * 对齐一次"这件事没法被直接调用与验证。对账本身幂等且串行，停机时多对齐一次
   * 也不是坏事。
   */
  async applyExchangeFill(): Promise<void> {
    await this.withExchangeWriteLock(async () => {
      const exchangePositions = await this.effectivePositions().catch((error) => {
        log.warn(
          `[${this.deps.trader.name}] 成交后对齐账本时读持仓失败（下一个周期仍会补上）：${(error as Error).message}`,
        );
        return null;
      });
      if (!exchangePositions) return;

      await this.reconcileAgainstExchange(exchangePositions).catch((error) => {
        log.warn(
          `[${this.deps.trader.name}] 成交后对齐账本失败（下一个周期仍会补上）：${(error as Error).message}`,
        );
      });
    });
  }

  /**
   * 把本地账本对齐到交易所 —— 周期开头那一遍的两个对账步骤，单独成一段。
   *
   * ## 为什么要抽出来
   *
   * 因为它现在有**两个触发时机**：周期开头，以及交易所推来成交的时候
   * （`applyExchangeFill`）。两处要做的必须是同一件事，而这一串的顺序是
   * **被理由锁死的**，不是随手排的：
   *
   *  · `settlePendingEntries` 必须排在 `reconcilePositions` **之前** ——
   *    前者知道那张单是我们自己挂的、以及当初打算用的止损止盈，后者只能看到
   *    "多了一个仓位"、保护单要靠猜。对调会让仓位**没有任何保护单**。
   *  · `reconcilePositions` 必须排在 `reconcileTradeHistory` **之前** ——
   *    前者能用本地仓位行定出真实的平仓原因（止损 / 止盈 / 模型主动），后者
   *    只能记成「对账补录」。对调会让真实原因永远丢失。
   *
   * 抄一份到别处就意味着这两条约束迟早只在一边成立，所以这里只留一份。
   */
  private async reconcileAgainstExchange(exchangePositions: ExchangePosition[]): Promise<void> {
    await this.settlePendingEntries().catch((error) => {
      log.warn(`[${this.deps.trader.name}] 待成交对账失败（不影响本周期其余工作）：${(error as Error).message}`);
    });
    await this.reconcilePositions(exchangePositions);

    // 历史兜底：只负责"仓位那一遍解释不了"的部分 ——
    // 进程没在跑的时候发生的平仓。它可能无事可做，这是正常的。
    await this.reconcileTradeHistory(false).catch((error) => {
      log.warn(`[${this.deps.trader.name}] 成交对账失败（不影响本周期交易）：${(error as Error).message}`);
    });
  }

  /* ---------------------------------------------------------------------- */
  /*  Cycle driver                                                           */
  /* ---------------------------------------------------------------------- */

  private async tick(): Promise<void> {
    if (!this.running) return;
    // A cycle that overruns its interval must not overlap the next one — that
    // would double-count positions and duplicate orders.
    if (this.cycleInFlight) {
      this.emit('warn', '上一轮决策仍在执行，跳过本次调度');
      return;
    }
    /*
     * ⚠️ **僵尸轮次太多时不要再开新轮。**
     *
     * `inCycle` 的硬超时会 `abort()` 掉在途请求并释放执行锁；而 `abort` 是
     * **请求取消、不是保证终止**。如果某个 `work()` 卡在不理会 abort 的位置，
     * 它就永久持着那一轮的提示词（138K 字符量级）与响应。
     *
     * 累积的后果是**进程被内存拖死** —— 而那种故障在界面上看不见
     * （状态还是 running、日志还在打），比"暂停开新轮"危险得多。
     * 所以这里宁可短暂停摆：错误会写进状态、你能看见并处理。
     */
    if (this.zombieCycles >= MAX_ZOMBIE_CYCLES) {
      this.emitOnChange(
        'zombie-cycles',
        'error',
        `已有 ${this.zombieCycles} 轮决策被中止后仍未结束（上限 ${MAX_ZOMBIE_CYCLES}），` +
          '本轮不再开始新的决策 —— 继续累积会把进程的内存耗尽。' +
          '请检查数据库日志里最近那几轮的中止记录，必要时重启服务。',
      );
      return;
    }
    this.clearStateNotice('zombie-cycles');

    const traderId = this.deps.trader.id;
    /*
     * ⚠️ **这一轮是否失败** —— `finally` 里的排期据此决定用"正常周期"还是"短间隔重试"。
     * 上游偶发的 5xx/限流不该让机器人白等一整个周期（见 `scheduleNextCycle`）。
     */
    let failed = false;
    /*
     * ⚠️ **每轮开始清空"它要求的下次间隔"。**
     *
     * 如果不清：这一轮在**解析之前**就失败时（模型调用失败、行情拉不到），
     * `finally` 会读到**上一轮**留下的值 —— 于是"这轮什么都没问出来"却按
     * 上一轮的要求排期。行为上表现为"偶尔莫名其妙地变快或变慢"，
     * 而日志里看不出任何异常。
     */
    this.requestedNextCheckMinutes = undefined;

    let cycleSignal: AbortSignal | undefined;
    try {
      await this.inCycle(async (signal) => {
        cycleSignal = signal;
        this.cycleNumber += 1;
        eventBus.publish({
          type: 'cycle_start',
          traderId,
          cycleNumber: this.cycleNumber,
          timestamp: new Date().toISOString(),
        });

        const summary = await this.runCycle(this.cycleNumber, signal);
        this.consecutiveFailures = 0;
        traderStore.recordCycle(traderId, this.cycleNumber, 0);
        /*
         * ⚠️ **成功一轮就要回到 `running` —— `error` 也必须能回来。**
         *
         * 这里原来只认 `safe_mode`：
         *
         *     if (this.status === 'safe_mode') this.setStatus('running', null);
         *
         * 而 `error` 是**单次**失败的标记（连续失败到阈值才升到 `safe_mode`，
         * 见下面 `catch` 里那两个分支）。于是路径是：**一次瞬时的模型输出截断
         * → 状态被设成 `error` → 永远回不去**，只有"重启机器人"能清掉它。
         *
         * 实测后果：机器人一直在正常跑（每 45 分钟一轮、不断产出决策），
         * 而 `/traders/9` 顶部挂着一条红色大横幅说它出了故障 ——
         * **界面与事实不符**，而且是一条自己不会消失的告警。
         *
         * `safe_mode` 同样该在这里恢复：一轮成功就说明"反复失败"的那个条件
         * 已经不成立了。原来只列出它的名字，是因为写这行的时候只想到了它。
         */
        if (this.status === 'safe_mode' || this.status === 'error') {
          this.setStatus('running', null);
        }

        eventBus.publish({
          type: 'cycle_end',
          traderId,
          cycleNumber: this.cycleNumber,
          summary,
          success: true,
        });
      });
    } catch (error) {
      /*
       * ⚠️ **被我们主动取消的一轮不算失败**（2026-11-10 用户截图：
       * 决策流里满屏「AI 服务不可用：Aborted: This operation was aborted」，
       * 还累计成「2 次连续失败」，看起来像模型服务挂了）。
       *
       * 取消来自我们自己的生命周期：服务重启 / 手动停止机器人 / 切换周期时，
       * 会 abort 在途的模型请求（必须取消，否则僵尸请求继续烧 token 并占着上下文）。
       * 把它记成"AI 服务不可用"会让**每一次正常重启**看起来像上游故障，
       * 还会污染连续失败计数、甚至误触发安全模式。
       *
       * 处理：只记一条 info，不递增失败数、不切 error 状态、不发 cycle_end ——
       * 这一轮本来就没有结论，不该出现在"失败"里。`finally` 仍会排下一轮。
       */
      /*
       * **判据只用错误文案，不看 `stopRequested`**。
       *
       * 取消失败有两种来源：进程终止/`stop()` 主动 abort 在途请求 → fetch 抛
       * `Aborted: This operation was aborted`；两种都会在消息里出现 abort。
       * 而 `stopRequested` 会在 `stop()` 时置真 —— 用它会把"停止之前就已经失败的
       * 那一轮"也误判成中断（实测：单测里成功恢复链的 error 断言因此失败）。
       */
      /*
       * 只把“本轮自己的 AbortSignal 被生命周期（stop / abortInFlightCycle）主动中止”
       * 视作非失败中断；不要用宽泛正则 `/aborted|abort/i` 误吞上游真实超时（ECONNABORTED /
       * AbortError）或硬超时，否则连续故障无法计入 consecutiveFailures 与 safe_mode。
       */
      const aborted =
        cycleSignal?.aborted === true && cycleSignal.reason === 'lifecycle';
      if (aborted) {
        this.emit('info', `第 #${this.cycleNumber} 轮被中断（服务重启或手动停止），本轮不计入失败。`);
        return;
      }

      this.consecutiveFailures += 1;
      /* ⚠️ 标记这一轮失败了：`finally` 里据此用**短间隔**重试（见 `scheduleNextCycle`）。 */
      failed = true;
      const message = (error as Error).message;
      this.emit('error', `第 #${this.cycleNumber} 轮决策失败：${message}`);
      traderStore.recordCycle(traderId, this.cycleNumber, this.consecutiveFailures);

      /*
       * ⚠️ **运行期读配置一律走 `effectiveConfig()`**（2026-11-09 统一）。
       * 这是"连续失败到阈值就进安全模式"的判据，属于运行期行为；
       * 直接读 `activeConfig` 会让 JEV 覆盖（以及将来新增的覆盖）对这道门失效。
       */
      const threshold = this.effectiveConfig().circuitBreaker.safeModeAfterFailures;
      if (this.consecutiveFailures >= threshold) {
        // Repeated failures usually mean a rejected key, an exhausted balance or
        // a model outage. Stop opening new positions until something changes.
        this.setStatus('safe_mode', message);
        this.emit('error', `连续失败 ${this.consecutiveFailures} 次，已进入安全模式`);
        getTelegramNotifier()?.notifyCriticalAlert(
          `safe_mode:${traderId}`,
          `机器人进入安全模式（${this.deps.trader.name}）`,
          `连续失败 ${this.consecutiveFailures} 轮，已暂停开新仓。最近错误：${message.slice(0, 180)}`,
          undefined,
          { traderId, dryRun: this.isDryRun },
        );
      } else {
        this.setStatus('error', message);
      }

      eventBus.publish({
        type: 'cycle_end',
        traderId,
        cycleNumber: this.cycleNumber,
        summary: message,
        success: false,
      });
    } finally {
      /*
       * **跑完再排下一次** —— 见 `scheduleNextCycle`。
       *
       * 排在这里（`finally`）而不是成功分支里：一轮失败也必须继续跑，
       * 否则一次网络抖动会让机器人永远停在那里，而状态还显示 `running`。
       */
      /*
       * ⚠️ **把"它要求的间隔"交给排期，并立刻清空。**
       *
       * 清空是必须的：下一轮如果它没提这个要求，`undefined` 应当意味着
       * "退回配置周期"，而不是继承上一轮留下的值 —— 后者表现为
       * "偶尔莫名其妙地变慢"，而那种 bug 在日志里几乎看不出来。
       */
      const requested = this.requestedNextCheckMinutes;
      this.requestedNextCheckMinutes = undefined;
      this.lastCycleFinishedAtMs = Date.now();
      this.lastCycleFinishedServerMs = this.marketNowMs();
      if (this.running && isMomentumSniper(this.deps.trader.mode)) {
        this.syncMarkGuardSubscriptions();
      }
      if (this.running) {
        if (this.deps.trader.mode === 'momentum_sniper' && this.pendingSniperWake !== null) {
          const queued = this.pendingSniperWake;
          this.scheduleSniperWake(queued);
        } else {
          this.scheduleNextCycle(failed, requested);
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  One full decision cycle                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * 跑一个周期，并保证**无论发生什么都写出恰好一条审计记录**。
   *
   * ## 为什么落库点必须在这里
   *
   * 原来写记录是周期里的第 11 步，位置在模型调用与执行**之后**，而且硬编码
   * `success: true, error: null`。于是任何一种中途失败 —— 模型调用抛错（欠费、
   * 被服务商拒绝、网络故障）、交易所拒单、行情取不到 —— 都会直接退出
   * `runCycle()`，**一条记录都不写**：决策流里什么都看不到。实盘上正在发生的就是
   * 这件事，一个欠费的模型供应商让每一轮都失败，而操作员在控制台上看不到任何迹象；
   * `decision_records.success` / `error` 两列从一开始就在，只是从来没有被写过。
   *
   * 现在的结构是：
   *
   *   1–12 步本体（`runCycleBody`）→ 把已经拿到的内容填进 `progress`
   *   第 11 步落库                → 本方法里**唯一**的一次 `decisionStore.log()`
   *   失败继续抛                  → `tick()` 的连续失败计数与安全模式不变
   *
   * 唯一的那次写入放在本体**之后**，是为了让"一个周期恰好一条记录"成为结构性
   * 保证：本体抛错也好、正常结束也好，都走同一个落库点。第 12 步（刷新与权益快照）
   * 因此排在落库之前执行；它只做对账与展示快照、不下任何单，所以
   * "先减少风险、后增加风险"的顺序（§2.9）没有变化。
   */
  private async runCycle(cycleNumber: number, signal?: AbortSignal): Promise<string> {
    const traderId = this.deps.trader.id;
    /*
     * **本轮开始时**是否已有停止请求 —— 取状态快照，不做任何时间比较。
     * 见 `cycleStartedAfterStopRequest` 字段的注释（那里记了墙钟判据的 flaky 事故）。
     *
     * ⚠️ 用**成员变量**而不是往下传参数：`runCycleBody` 的签名已经很长，
     * 而这个值只被一个地方读（执行循环里的停止判据）。
     */
    this.cycleStartedAfterStopRequest = this.stopRequested;

    /*
     * 本轮**已经拿到的东西**，边走边填。
     *
     * 记录必须做到"部分成功也留痕"：如果行情与模型调用都成功了、只有执行那一步抛了，
     * 提示词、思维链、决策与执行日志还是要照样落库。等最后再拼一个完整对象做不到
     * 这一点 —— 任何一步抛错都会把后面所有字段一起丢掉，而操作员看到的又会是一条
     * "什么都没发生"的失败，正是本次要修的那个观测空洞的另一种形态。
     */
    const progress: CycleProgress = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      decisions: [],
      rawResponse: '',
      executionLog: [],
      candidateSymbols: [],
      error: null,
      aiLatencyMs: 0,
      aiTtftMs: null,
      promptTokens: null,
      completionTokens: null,
      cachedTokens: null,
      reasoningTokens: null,
      dataRequests: [],
    };

    /** 失败发生在哪一段。只在错误类型本身说明不了问题时才用得上（见 `describeCycleFailure`）。 */
    const state = { phase: 'bookkeeping' as CycleFailurePhase };
    /** 抛出的原始错误：记录落库之后要原样继续抛出去。 */
    let thrown: unknown = null;
    let summary: string | null = null;

    /*
     * ══════════════════════════════════════════════════════════════════════════
     *  ⚠️ **先落一行"本轮已开始"，轮次末尾再补成终态**（2026-10-17，方案 A）
     * ══════════════════════════════════════════════════════════════════════════
     *
     * ## 事故：订单真实存在，审计记录不存在
     *
     * 实测（`#10`，两个部署窗口）：
     *
     * ```text
     *   05:49:16 SIGTERM ← 部署；该轮已下 ZECUSDT SELL LIMIT（orders #2005, 05:46:47）
     *   06:04:02 SIGTERM ← 部署；该轮已下 INJUSDT BUY LIMIT（orders #2012, 06:00:14）
     *   decision_records ：停在 813（05:21:04）      ← 两个真实订单、零条审计记录
     * ```
     *
     * 机制：落库原来**只在轮次末尾**（本方法第 11 步，全文件唯一一次
     * `decisionStore.log()`），而一轮实测 **1304 秒（21.7 分钟）**
     * （`decision_records.ai_latency_ms`），`SHUTDOWN_DRAIN_TIMEOUT_MS` 只有 **3 分钟** ——
     * 排空等不到一轮跑完。于是**每次部署都吃掉一整轮 + 丢那一轮的全部审计**，
     * 而订单是真的发出去了。事后无法回答"这笔单为什么下"（§2.2 的留痕）。
     *
     * ## 为什么这样改（而不是改调度器或拉长排空）
     *
     * · **不改 `tick()` / `scheduleNextCycle()`**：动态验证已证明"早退 + 无条件排下一次"
     *   是对的（`void this.tick()` 之后紧跟 `scheduleNextCycle()`）；动它只会引入重复调度。
     * · **不拉长 `SHUTDOWN_DRAIN_TIMEOUT_MS`**：一轮 21.7 分钟，拉长会让**部署挂 21 分钟**，
     *   而 systemd 的 `TimeoutStopSec` 会先杀掉进程 —— 等于把问题从"丢记录"换成"部署卡住"。
     * · 所以**只改落库时机**：先写一行 pending，末尾 UPDATE 成终态。
     *
     * ## 三个必须守住的点
     *
     * ① **一轮一行**：`begin()` 用 `(trader_id, cycle_number)` 作幂等键
     *    （`decisions.findByCycle()`）；末尾只 `finish()` 那一行，**不再 insert**。
     * ② **终态更新失败不得静默**：`finish()` 返回 `{ updated }`，`false` 说明那一行
     *    已经不在了（被裁剪 / id 拿错）—— 见下面那段 warn。
     * ③ **正常路径逐字段等价**：`finish()` 的入参与原来 `log()` 的入参一一对应，
     *    写的是同一批列。区别只有一个：`timestamp` 现在记的是**轮次开始时刻**
     *    （原来记的是结束时刻），这恰恰是更准确的口径 —— 它让"这一轮什么时候开始的"
     *    在提前落库那一刻就确定下来，也让 `last_cycle_at` 与它不再混为一谈。
     *
     * ⚠️ **`pending` 行本身的价值**：一次消掉两个观测空洞 ——
     *   · 审计链：订单与"它属于哪一轮"能对上（`cycle_number` 已在行里）；
     *   · 停摆判据：能看到"这一轮正在进行中"，而不是"八小时没有新记录"。
     */
    const audit = decisionStore.begin({ traderId, cycleNumber });
    if (!audit.created) {
      /*
       * 同一 `cycle_number` 已经有行了。正常路径不该发生（周期号单调递增），
       * 它意味着**上一轮没用 `finish()` 收尾就被打断、而本轮复用了同一个号**
       * （例如进程重启后从 `last_cycle_number` 继续）。这时**复用那一行**而不是插第二行 ——
       * "一轮一行"是不变量，宁可覆盖一个未完成的形状。
       */
      log.warn(
        `[${this.deps.trader.name}] 第 #${cycleNumber} 轮已有一行审计记录（#${audit.id}），本次复用它而不是新增一行 —— ` +
          '通常意味着上一轮在收尾之前就被打断了（进程重启 / SIGTERM）。',
      );
    }

    this.currentDecisionRecordId = audit.id;
    try {
      summary = await this.runCycleBody(cycleNumber, progress, state, signal);
    } catch (error) {
      thrown = error;
      /*
       * **被主动取消（服务重启 / 手动停止）不写成"失败"。**
       *
       * 2026-11-10 用户截图：决策流里两条红色「失败 · AI 服务不可用：
       * Aborted: This operation was aborted」—— 那其实是我们在重启服务时
       * 主动 abort 了在途请求。把它写成"AI 服务不可用"会让重启看起来像上游挂了。
       *
       * 这里只负责记录文案（前端据此显示灰色「已中断」）；"不计入连续失败"
       * 由外层 catch 处理（它还会决定是否切 error / 安全模式）。
       */
      const aborted =
        signal?.aborted === true || /aborted|abort/i.test((error as Error).message ?? '');
      progress.error = aborted
        ? '本轮被中断（服务重启或手动停止），没有结论。'
        : describeCycleFailure(error, state.phase);
    } finally {
      this.currentDecisionRecordId = null;
    }

    /* --- 11. Persist the audit record ------------------------------------ */
    // 没有硬编码的 `success`：`progress.error` 非空就是失败。"一个周期恰好一条"
    // 由"本方法只有一个写入点"保证，而不是靠调用方自觉。
    //
    // ⚠️ 2026-10-17 起这里**不再 insert**，而是把开头那一行补成终态 —— 见上面
    // `decisionStore.begin()` 那段事故说明。字段与入参逐项对应，没有少任何一列。
    const finished = decisionStore.finish({
      id: audit.id,
      ...progress,
      success: progress.error === null,
    });
    if (!finished.updated) {
      /*
       * ⚠️ **这一行没能被补完 —— 必须留痕，不能静默。**
       *
       * 两种成因：① 它被裁剪掉了（保留上限 500 行 + 每 50 次写裁一次，
       * 一轮 21 分钟的机器人不会撞上，但长期卡死再恢复时可能）；
       * ② id 被别处改写。
       *
       * 无论哪种，事实都是**这一轮的终态（决策/执行/耗时）没有落库**，
       * 而 `begin()` 那行会永久停在"进行中"的形状。用 warn 说出来，
       * 否则又变成"审计记录悄悄不完整"—— 那正是本任务要消灭的东西。
       */
      log.warn(
        `[${this.deps.trader.name}] 第 #${cycleNumber} 轮的审计记录（#${audit.id}）在收尾时已不存在 —— ` +
          '本轮的决策与执行日志**没有落库**。通常是这一行被保留策略裁掉了；' +
          '若反复出现，请检查 decision_records 的保留上限与实际周期长度。',
      );
    }

    const recordId = audit.id;
    const record = decisionStore.get(recordId);
    if (record) eventBus.publish({ type: 'decision', traderId, record });

    /*
     * 失败要**继续抛出去**。
     *
     * `tick()` 的连续失败计数、安全模式，以及操作员在日志里看到的那句话，全都建立
     * 在"runCycle 会抛错"这个前提上。在这里吞掉异常等于顺手改掉了失败策略 ——
     * 本次改动只负责把失败**记录下来**，不负责改变机器人的行为（不加退避、不熔断、
     * 不猜重试次数：供应商欠费时每一轮重试本来就是对的，充值后自然会恢复）。
     */
    if (thrown) throw thrown;
    return summary ?? '';
  }

  /**
   * 一个完整决策周期的 1–12 步本体。
   *
   * 与 `runCycle()` 分成两个方法，是为了让"记录恰好写一条"成为**结构性**保证：
   * 落库点在 `runCycle()` 里，且只有一个，本体无论抛错还是正常结束都经过它。
   * 写在一个方法里的话，异常路径就必须在本体中间再补一次写入，而"一个周期写两条"
   * 或"一条都不写"又会重新变成可能。
   *
   * 本体只额外做一件事：把已经拿到的内容填进 `progress`。行情为空这类
   * "什么也没做、但不是异常"的结束方式，把说明写进 `progress.error` 后正常返回 ——
   * **刻意不抛错**，因为抛错会推进 `tick()` 的连续失败计数并可能把机器人送进安全
   * 模式，那是行为变更；这里只补记录。
   */
  private async runCycleBody(
    cycleNumber: number,
    progress: CycleProgress,
    state: { phase: CycleFailurePhase },
    signal?: AbortSignal,
  ): Promise<string> {
    const traderId = this.deps.trader.id;

    /*
     * --- 0. AI 托管：刷新本周期生效的配置，并问一次"要不要审视" --------
     *
     * ⚠️ **必须在读配置之前**，而且只能在这里刷一次。
     *
     * 顺序错了（比如放在下面那行之后）会导致本周期用旧配置跑，
     * 而下一周期又突然换新 —— 那种"配置晚一拍生效"的行为很难追，
     * 因为每一轮看起来都正常。
     *
     * `deps.agent` 不存在时这个调用什么都没做，所以老机器人不受影响。
     */
    this.refreshAgentState();
    /*
     * ══════════════════════════════════════════════════════════════════════════
     *  ⚠️⚠️ **JEV 模式的熔断阈值必须在这里覆盖**（2026-10-19 实盘抓到）
     * ══════════════════════════════════════════════════════════════════════════
     *
     * ## 我犯的错
     *
     * 我把 `circuitBreaker` 的覆盖写进了 `riskConfig`（第 4597 行那个），
     * 而**熔断读的是 `config`（这一行）** —— 两个不同的对象：
     *
     * ```
     *   config      → checkCircuitBreakers(config, ...)   熔断用这个
     *   riskConfig  → this.risk.review(decisions, {...})  风控引擎用那个
     * ```
     * ⇒ 用户在界面上把熔断从 5% 改成 30%，**界面上显示 30%，实际仍按 5% 拦**。
     *
     * ## 实盘症状
     *
     * ```
     *   10:45 部署（熔断 5% → 30%）
     *   10:54 周期15  skip_cycle「上限 5%」   ← 还在按 5% 拦
     *   11:09 周期16  skip_cycle「上限 5%」
     *   ⇒ 一天里连续 4 轮白白跳过，Jev 一次都没被问
     * ```
     *
     * ## 修法
     *
     * 在 `config` 这一层就覆盖 —— 它是本轮所有下游（熔断、风控、提示词）
     * 共同的源头。**覆盖在源头，就不会有"某条路径忘了"的洞。**
     */
    const config = this.effectiveConfig();

    /* --- 1..3.5. Authoritative state + reconcile + mechanical guards (inside write lock) --- */
    await this.preemptGuardAffectedActiveMakerLegs('cycle_guard');
    const { account, closedByGuard } = await this.withExchangeWriteLock(async () => {
      /* --- 1. Authoritative account state ---------------------------------- */
      const nextAccount = await this.deps.broker.getAccountState();

      /* --- 2a. 持仓模式自愈 ------------------------------------------------- */
      await this.ensurePositionMode();

      /* --- 2. Reconcile local records against reality ---------------------- */
      const exchangePositions = await this.effectivePositions();
      await this.reconcileAgainstExchange(exchangePositions);

      /* --- 3. Mechanical protections --------------------------------------- */
      let nextClosedByGuard = await this.applyDrawdownGuard();
      if (usesManagedRadar(this.deps.trader.mode)) {
        const thesisClosed = await this.applyThesisHardGuard().catch((error) => {
          log.warn(`[${this.deps.trader.name}] 持仓论点硬检查失败（不影响本周期交易）：${(error as Error).message}`);
          return 0;
        });
        nextClosedByGuard += thesisClosed;
      }
      await this.applyBreakevenGuard().catch((error) => {
        // 机械保护失败不该让整个周期失败 —— 既有的止损单仍然有效。
        log.warn(`[${this.deps.trader.name}] 保本止损检查失败（不影响本周期交易）：${(error as Error).message}`);
      });

      /* --- 3.5 挂太久的限价入场单 ------------------------------------------- */
      await this.expireStalePendingEntries().catch((error) => {
        log.warn(`[${this.deps.trader.name}] 挂单超时检查失败（不影响本周期其余工作）：${(error as Error).message}`);
      });

      return { account: nextAccount, closedByGuard: nextClosedByGuard };
    });

    /* --- 4. Circuit breakers --------------------------------------------- */
    /*
     * The watermark is the *realised* peak, not the mark-to-market peak.
     *
     * `account.equity` is margin balance, so it carries the open positions'
     * unrealised PnL. Feeding that into the watermark made one unrealised spike
     * permanent: price wicks up, the watermark records the wick, price comes
     * back, and every following cycle reports a drawdown that never happened —
     * so `maxTotalDrawdownPercent` blocks every new entry for good, with only a
     * log line to say why.
     *
     * The current figure stays `account.equity` on purpose: an *open* loss is
     * real money at risk, and a guard that only noticed closed losses would let
     * the account bleed through a single losing position. What must not inflate
     * the peak is unrealised *profit*.
     */
    const highWater = await this.resolveCircuitBreakerHighWater(config, account);
    const dailyRealizedPnl = tradeStore.realizedPnlToday(traderId);
    const breaker = checkCircuitBreakers(config, account.equity, {
      dailyRealizedPnl,
      highWaterEquity: highWater,
    });
    /*
     * 留下这一份输入，供 `/stats` 回答"它为什么一单都不开" —— 见字段上的说明。
     * 只记输入、不记结论：结论在读取时按**当前**配置重算。
     */
    this.lastBreakerInput = { equity: account.equity, highWater };
    if (breaker.blocked) {
      const wasBlocked = this.stateNotices.has('circuit-breaker');
      // 每轮都成立的**状态**，按 breaker.kind 去重（避免浮盈每跳 0.01% 重复刷屏同一条熔断告警）。
      this.emitOnChange('circuit-breaker', 'warn', breaker.reason, breaker.kind);
      if (!wasBlocked) {
        getTelegramNotifier()?.notifyCriticalAlert(
          `breaker:${traderId}:${breaker.kind ?? 'tripped'}`,
          `触发风控熔断（${this.deps.trader.name}）`,
          `${breaker.reason}\n当前权益：${account.equity.toFixed(2)} U（高水位 ${highWater.toFixed(2)} U）`,
          undefined,
          { traderId, dryRun: this.isDryRun },
        );
      }
    } else {
      // 解除：先记一条"恢复"，再清掉状态，这样"什么时候恢复的"也有记录。
      if (this.stateNotices.has('circuit-breaker')) {
        this.clearStateNotice('circuit-breaker');
        this.emit('info', '熔断已解除，恢复正常决策。');
      }
    }

    // 机构级动态回撤与连亏自适应降档风控（CPPI，仅 ai_managed 生效）：
    // 禁止满风险一路撞向日亏/总回撤硬熔断墙，按 35%/60% 熔断线或 3/5 连亏平滑缩容至 80%/65%。
    let managedDynamicThrottle: DynamicRiskThrottleResult | null = null;
    let managedDirectionCooldown: DirectionLossCooldownMap = {};
    if (usesManagedRadar(this.deps.trader.mode)) {
      const dailyLossPercent =
        account.equity > 0 && dailyRealizedPnl < 0
          ? (Math.abs(dailyRealizedPnl) / account.equity) * 100
          : 0;
      const totalDrawdownPercent =
        highWater > 0 ? Math.max(0, ((highWater - account.equity) / highWater) * 100) : 0;
      const recentClosedForThrottle = tradeStore.list(traderId, 60);
      managedDirectionCooldown = computeSameDirectionLossCooldown(
        recentClosedForThrottle
          .filter((t) => t.closeReason !== 'manual_partial')
          .map((t) => ({
            side: t.side === 'short' ? ('short' as const) : ('long' as const),
            netPnl: t.netPnl,
            closedAtMs: Date.parse(t.closedAt),
          })),
        Date.now(),
        account.equity,
        config.riskControl.riskPerTradePercent,
      );
      const streakSamples = buildCppiStreakSamples(traderId, recentClosedForThrottle);
      const streakSummary = summarizeEffectiveTradeStreak(
        streakSamples,
        account.equity,
        config.riskControl.riskPerTradePercent,
      );
      managedDynamicThrottle = computeDynamicRiskThrottle({
        dailyLossPercent,
        totalDrawdownPercent,
        consecutiveLosses: streakSummary.consecutiveLosses,
        trendRecoveryConfirmed: streakSummary.trendRecoveryConfirmed,
        maxDailyLossPercent: config.circuitBreaker.maxDailyLossPercent,
        maxTotalDrawdownPercent: config.circuitBreaker.maxTotalDrawdownPercent,
      });
      const baseMaxDirPct =
        MANAGED_RISK_PROFILES[inferManagedRiskProfile(config)].maxDirectionalRiskPercent;
      const throttleNote = formatDynamicRiskThrottleNote(
        managedDynamicThrottle,
        config.riskControl.riskPerTradePercent,
        baseMaxDirPct,
      );
      if (throttleNote) {
        this.emitOnChange(
          'managed-dynamic-throttle',
          'warn',
          `[智能托管2.0] ${throttleNote}`,
          `${managedDynamicThrottle.regime}:${Math.round(managedDynamicThrottle.scale * 100)}`,
        );
      } else if (this.stateNotices.has('managed-dynamic-throttle')) {
        this.clearStateNotice('managed-dynamic-throttle');
        this.emit('info', '[智能托管2.0] 回撤与连亏状态已修复，单笔与同向风险预算自动恢复 100% 满档。');
      }
    }

    /* --- 5. Refresh state after the guard's closes ----------------------- */
    const livePositions = await this.effectivePositions();
    const localPositions = positionStore.open(traderId);

    /*
     * 熔断生效 + 手上没有任何仓位 = 本轮**不可能**有任何可执行的动作，
     * 因此跳过这一轮的全部昂贵工作。
     *
     * 为什么以前不是这样：熔断在步骤 4 检查，却到步骤 8 才真正拦截决策 ——
     * 中间隔着"抓 11 个标的的行情（每个约 5,159 tokens）+ 构建 5.8 万 token
     * 提示词 + 请求模型"。于是熔断生效期间，每个周期都在**付费生成一批注定被
     * 丢弃的决策**。实测：约 134 万 tokens/小时，产出为零，而熔断按"单日"
     * 计算，可能持续数小时。
     *
     * ⚠️ 条件必须是「**且没有任何仓位**」，不能只看熔断：
     * 熔断只拦新开仓，**不拦平仓**。有仓位时模型必须继续跑，因为它的决策里
     * 可能有平仓 —— 那时省下的钱会变成没平掉的风险敞口。
     *
     * 本地与交易所两边的持仓都为空才跳过：两边不一致时保守地照常跑，
     * 宁可多花一次调用的钱，也不要跳过一轮本该处理的对账/平仓。
     *
     * 早退方式与"行情为空"一致：写进 `progress.error` 后**正常返回**，
     * 不抛错，所以连续失败计数与安全模式完全不受影响。
     */
    /*
     * 每小时开仓额度是否已用满。
     *
     * 在**跳过判据之前**读，而不是等到组装提示词时 —— 判据要用它。
     * 只能读一次：分头读会得到两个可能不一致的数字，而"模型看到 2/3、
     * 风控按 3/3"这种不一致会让模型提出注定被拒的请求。
     */
    const entriesLastHour = tradeEvents.entriesThisHour(traderId);
    const quotaExhausted = entriesLastHour >= config.throttle.maxEntriesPerHour;

    if ((breaker.blocked || quotaExhausted) && livePositions.length === 0 && localPositions.length === 0) {
      await this.recordEquity(account, livePositions);
      /*
       * ⚠️ 说明写进 `executionLog`，**不写 `progress.error`**。
       *
       * `progress.error` 的契约是「非空即代表本轮失败」（`success: progress.error === null`）。
       * 而熔断拦住开仓**不是失败，是系统在正常工作** —— 往失败字段里塞正常状态，
       * 会让成功率统计虚低、让监控把正常状态报成故障，然后有人去追一个不存在的
       * 问题。这类"语义用错字段"的代价，比一次多花的模型调用钱更贵。
       *
       * `executionLog` 是记录"这一轮实际发生了什么"的地方，而 `skipped`
       * 正是它的合法取值之一（与熔断拒绝决策时用的是同一个状态）。
       */
      /*
       * 说清**是哪个条件**触发的跳过，并给出解除它的条件。
       *
       * ⚠️ **三种情况的解除方式各不相同，不能合并成一句。**
       *
       * 这段注释原来写的是"两个条件"（熔断 / 额度）—— 但**熔断自己就有两种**，
       * 而它们的解除方式完全不同：
       *
       *   · `daily_loss`     —— 按单日结算，跨过零点自动恢复
       *   · `total_drawdown` —— **没有"按日"这个概念**：它比较的是历史最高水位与
       *     当前权益，要等权益涨回门槛以内才解除。**而空仓时权益不会自己变化，
       *     所以它不会自行恢复** —— 需要操作员处理
       *   · 额度            —— 按小时滚动
       *
       * 实测代价：一个被**总回撤**熔断的机器人，连续 15 个周期每一轮都在
       * `executionLog` 里写着「熔断按单日结算，跨过零点后自动恢复」。
       * 那句错误的信息会让操作员**安心地不去处理**，而它永远不会恢复 ——
       * 这比不写原因更糟。
       */
      /*
       * 一句话说清"为什么被拦、以及怎么解除"。
       *
       * `describeBreaker` 与 `/stats` 那边共用 —— **两处必须说同一件事**，
       * 否则操作员会在面板上看到一种说法、在决策流里看到另一种。
       */
      const why = breaker.blocked
        ? describeBreaker(breaker, config)
        : `本小时开仓额度已用满（${entriesLastHour} / ${config.throttle.maxEntriesPerHour} 笔），` +
          '额度按小时滚动，最迟下一个整点恢复。';

      progress.executionLog = [
        {
          action: 'skip_cycle',
          symbol: '—',
          status: 'skipped',
          detail:
            `${why}且当前没有任何持仓。` +
            '本轮没有向模型提问、也没有下单 —— 此时模型不可能给出任何可执行的动作，' +
            '跳过请求是为了不产生无谓的 token 开销。',
        },
      ];
      return breaker.blocked ? '熔断生效且空仓，本轮跳过模型请求。' : '本小时额度已满且空仓，本轮跳过模型请求。';
    }

    /* --- 5.4 量化组合（portfolio_quant · 四引擎 Dual-Pod 控波，默认零 LLM，可选 AI 投委协同） --- */
    if (this.deps.trader.mode === 'portfolio_quant') {
      const boundModelRow =
        typeof this.deps.trader.aiModelId === 'number' && this.deps.trader.aiModelId > 0
          ? aiModels.get(this.deps.trader.aiModelId)
          : undefined;
      return runPortfolioQuantCycleForTrader(
        {
          trader: this.deps.trader,
          isDryRun: this.isDryRun,
          status: this.status,
          model: this.deps.model,
          modelLabel: boundModelRow?.model || boundModelRow?.label || undefined,
          market: this.deps.market,
          broker: this.deps.broker,
          registry: this.deps.registry,
          risk: this.risk,
          positionModeBlocked: this.positionModeBlocked,
          setPositionModeBlocked: (reason) => {
            this.positionModeBlocked = reason;
          },
          emit: (level, message) => this.emit(level, message),
          withExchangeWriteLock: (work) => this.withExchangeWriteLock(work),
          effectivePositions: (sym) => this.effectivePositions(sym),
          toPositionView: (row, snaps) => this.toPositionView(row, snaps),
          resolveCircuitBreakerHighWater: (cfg, acc) => this.resolveCircuitBreakerHighWater(cfg, acc),
          exchangeMaxLeverageOf: (sym) => this.leverageCapCache.get(sym) ?? null,
          reconcilePositions: (pos) => this.reconcilePositions(pos),
          recordEquity: (acc, pos) => this.recordEquity(acc, pos),
          executeClose: (dec, rsn) => this.executeClose(dec, rsn),
          executeAdd: (dec) => this.executeAdd(dec),
          executeReduce: (dec) => this.executeReduce(dec),
          executeOpen: (dec, snap, avail) => this.executeOpen(dec, snap, avail),
          executeSmartBatch: (batchInput) => this.executeV5SmartBatch(batchInput),
          drainSmartExecutionEvents: () => this.drainSmartExecutionEvents(),
          isStopping: () => this.stopRequested,
        },
        {
          cycleNumber,
          config,
          account,
          highWater,
          dailyRealizedPnl,
          livePositions,
          localPositions,
          entriesLastHour,
          progress,
          state,
        },
      );
    }

    /* --- 5.45 动量狙击（v2.0 · Solo Commander V2 事件驱动多工具代理）独立执行分支 --- */
    if (this.deps.trader.mode === 'momentum_sniper') {
      const consumedWake = this.pendingSniperWake;
      this.pendingSniperWake = null;
      const boundModelRow =
        typeof this.deps.trader.aiModelId === 'number' && this.deps.trader.aiModelId > 0
          ? aiModels.get(this.deps.trader.aiModelId)
          : undefined;
      return runMomentumSniperCycleForTrader(
        {
          trader: this.deps.trader,
          isDryRun: this.isDryRun,
          isBinanceExchange: this.isBinanceExchange(),
          status: this.status,
          model: this.deps.model,
          modelLabel: boundModelRow?.model || boundModelRow?.label || undefined,
          market: this.deps.market,
          broker: this.deps.broker,
          registry: this.deps.registry,
          risk: this.risk,
          positionModeBlocked: this.positionModeBlocked,
          setPositionModeBlocked: (reason) => {
            this.positionModeBlocked = reason;
          },
          emit: (level, message) => this.emit(level, message),
          withExchangeWriteLock: (work) => this.withExchangeWriteLock(work),
          effectivePositions: (sym) => this.effectivePositions(sym),
          toPositionView: (row, snaps) => this.toPositionView(row, snaps),
          resolveCircuitBreakerHighWater: (cfg, acc) => this.resolveCircuitBreakerHighWater(cfg, acc),
          isInCooldown: (sym) => this.isInCooldown(sym),
          exchangeMaxLeverageOf: (sym) => this.leverageCapCache.get(sym) ?? null,
          reconcilePositions: (pos) => this.reconcilePositions(pos),
          recordEquity: (acc, pos) => this.recordEquity(acc, pos),
          executeClose: (dec, rsn) => this.executeClose(dec, rsn),
          executeReduce: (dec) => this.executeReduce(dec),
          executeCancelPending: (dec) => this.executeCancelPending(dec),
          executeOpen: (dec, snap, avail) => this.executeOpen(dec, snap, avail),
          executeCrossingLimit: (dec, snap, avail, meta) =>
            this.executeCrossingLimit(dec, snap, avail, meta),
          replaceProtection: (input) => this.replaceProtection(input),
          placeSniperMakerTp1: (input) => this.placeSniperMakerTp1(input),
          onNativeMakerTp1Filled: (input) => this.syncSniperNativeTp1Fill(input),
          isStopping: () => this.stopRequested,
        },
        {
          cycleNumber,
          config,
          account,
          highWater,
          dailyRealizedPnl,
          livePositions,
          localPositions,
          entriesLastHour,
          progress,
          state,
          wakeEvent: consumedWake,
          signal,
        },
      );
    }

    /* --- 5.5 AI 原生（实验）独立执行分支（零 Switch C 休眠，零改动 ai_managed/quant/strategy） --- */
    if (this.deps.trader.mode === 'ai_native') {
      this.clearAiNativeScheduledCheck();
      const wakeOverride = this.pendingAiNativeWakeReason;
      this.pendingAiNativeWakeReason = null;
      const forcedSymbols = new Set<string>([
        ...this.pendingAnomalyForcedSymbols,
        ...this.pendingNoteTriggeredSymbols,
      ]);
      const hadNoteTrigger = this.pendingNoteTriggeredSymbols.size > 0;
      const hadAnomalyPulse = this.pendingAnomalyForcedSymbols.size > 0;
      this.pendingAnomalyForcedSymbols.clear();
      this.pendingNoteTriggeredSymbols.clear();
      const triggerReason =
        wakeOverride?.reason ??
        (hadNoteTrigger ? 'note_price_trigger' : hadAnomalyPulse ? 'market_pulse' : 'scheduled');
      const triggerDetail =
        wakeOverride?.detail ??
        (forcedSymbols.size > 0 ? `关注标的：${Array.from(forcedSymbols).slice(0, 6).join(', ')}` : null);
      return runAiNativeCycleForTrader(
        {
          trader: this.deps.trader,
          isDryRun: this.isDryRun,
          status: this.status,
          model: this.deps.model,
          market: this.deps.market,
          broker: this.deps.broker,
          registry: this.deps.registry,
          risk: this.risk,
          lastAtr15mBySymbol: this.lastAtr15mBySymbol,
          positionModeBlocked: this.positionModeBlocked,
          setPositionModeBlocked: (reason) => {
            this.positionModeBlocked = reason;
          },
          decisionRecordId: this.currentDecisionRecordId,
          triggerReason,
          triggerDetail,
          forcedSymbols,
          emit: (level, message) => this.emit(level, message),
          withExchangeWriteLock: (work) => this.withExchangeWriteLock(work),
          effectivePositions: (sym) => this.effectivePositions(sym),
          toPositionView: (row, snaps) => this.toPositionView(row, snaps),
          resolveCircuitBreakerHighWater: (cfg, acc) => this.resolveCircuitBreakerHighWater(cfg, acc),
          isInCooldown: (sym) => this.isInCooldown(sym),
          exchangeMaxLeverageOf: (sym) => this.leverageCapCache.get(sym) ?? null,
          settlePendingEntries: () => this.settlePendingEntries(),
          reconcilePositions: (pos) => this.reconcilePositions(pos),
          recordEquity: (acc, pos) => this.recordEquity(acc, pos),
          executeCancelPending: (dec) => this.executeCancelPending(dec),
          executeClose: (dec, rsn) => this.executeClose(dec, rsn),
          executeAdjust: (dec) => this.executeAdjust(dec),
          executeAdd: (dec) => this.executeAdd(dec),
          executeReduce: (dec) => this.executeReduce(dec),
          executeOpen: (dec, snap, avail) => this.executeOpen(dec, snap, avail),
          armScheduledCheck: (check) => this.armAiNativeScheduledCheck(check),
        },
        {
          cycleNumber,
          config,
          account,
          highWater,
          dailyRealizedPnl,
          livePositions,
          localPositions,
          entriesLastHour,
          progress,
          state,
          signal,
        },
      );
    }

    /* --- 6. Candidate universe + market snapshots ------------------------ */
    // 从这里到快照就绪之间抛出的都是普通 `Error`（行情层不发明错误类型），
    // 失败说明里的类别全靠这个阶段标记。
    state.phase = 'market';
    const held = localPositions.map((p) => p.symbol);
    const pendingEntriesPre = positionStore.pending(traderId);
    const pendingSymbolsPre = pendingEntriesPre.map((p) => p.symbol);

    const useManagedRadar = usesManagedRadar(this.deps.trader.mode);
    const canScanManagedUniverse =
      useManagedRadar &&
      config.coinSource.sourceType !== 'static' &&
      typeof (this.deps.marketData as { getUniverseOverview?: unknown }).getUniverseOverview ===
        'function';

    const watchedBefore = readWatchlist(traderId);
    const watched = watchlistSymbols(watchedBefore);
    if (watchedBefore.length > 0) writeWatchlist(traderId, decayWatchlist(watchedBefore));

    /*
     * 工程优化：`ai_managed` 走全市场 AI500 雷达独立扫描时，不再冗余执行旧版
     * `fullMarketOverview + topRankings + selectCandidates`（其结果在 2.0 Prompt 中完全弃用）。
     */
    const marketOverview = canScanManagedUniverse
      ? []
      : await this.deps.marketData.fullMarketOverview().catch((error) => {
          log.warn(`全市场概览拉取失败（本轮不渲染这一段）：${(error as Error).message}`);
          return [];
        });
    const rankings = canScanManagedUniverse
      ? undefined
      : await this.deps.marketData
          .topRankings({ minQuoteVolume24h: config.coinSource.minQuoteVolume24h })
          .catch((error) => {
            log.warn(`市场聚焦榜拉取失败（本轮不渲染这一段）：${(error as Error).message}`);
            return undefined;
          });

    const consensusSymbols = rankings
      ? rankConsensus({
          boards: [
            { label: '成交额', symbols: rankings.quoteVolume.map((r) => r.symbol) },
            { label: '涨幅', symbols: rankings.gainers.map((r) => r.symbol) },
            { label: '跌幅', symbols: rankings.losers.map((r) => r.symbol) },
            { label: '波动率', symbols: rankings.volatility.map((r) => r.symbol) },
            { label: '资金费极值', symbols: rankings.fundingExtreme.map((r) => r.symbol) },
          ],
          limit: CONSENSUS_LIMIT,
        })
          .filter((r) => r.boards >= 2)
          .map((r) => r.symbol)
      : [];

    const selection = canScanManagedUniverse
      ? {
          symbols: [...new Set([...held, ...pendingSymbolsPre])],
          sourcesBySymbol: new Map<string, string[]>(),
          trimmedFrom: null as number | null,
        }
      : await selectCandidates(config, this.deps.marketData, {
          mustInclude: held,
          preferred: [...consensusSymbols, ...watched],
          budgetTokens: this.promptBudget,
          onFunnelReport: (stages, survivors) => {
            const detail = stages
              .map((s) => `${s.name}: ${s.input}→${s.output}（淘汰 ${s.dropped}）`)
              .join(' · ');
            this.emit('info', `[漏斗] ${detail} · 最终 ${survivors} 个候选`);
          },
        });

    let snapshots: MarketSnapshot[] = canScanManagedUniverse
      ? []
      : await this.deps.marketData.buildSnapshots(
          selection.symbols,
          config.indicators,
          selection.sourcesBySymbol,
        );

    let managedRadar: ManagedCycleResult | null = null;
    let managedForcedSymbols: string[] = [];
    let managedNoteTriggeredSymbols = new Set<string>();
    const managedNoteBiasBySymbol = new Map<string, ManagedNote['bias']>();
    let managedCalibration:
      | { weights?: Partial<Ai500DimensionScores>; strongThreshold?: number; watchThreshold?: number }
      | undefined;
    if (useManagedRadar) {
      try {
        const activeCal = managedAttributionStore.getActiveOptions(traderId);
        if (activeCal.applied) {
          managedCalibration = {
            weights: activeCal.weights,
            strongThreshold: activeCal.strongThreshold,
            watchThreshold: activeCal.watchThreshold,
          };
        }
      } catch {
        /* 校准读取异常不阻断雷达主循环 */
      }
      let activeNotesForCycle: readonly ManagedNote[] = [];
      try {
        activeNotesForCycle = managedNotesStore.listActive(traderId);
      } catch {
        /* 笔记读取异常不阻断雷达主循环 */
      }
      const wakeNoteSymbols = Array.from(this.pendingNoteTriggeredSymbols);
      this.pendingNoteTriggeredSymbols.clear();
      const forcedSymbols = Array.from(
        new Set([...this.pendingAnomalyForcedSymbols, ...wakeNoteSymbols]),
      );
      managedForcedSymbols = forcedSymbols;
      this.pendingAnomalyForcedSymbols.clear();
      const cycleReentryCooldownUntil = new Map<string, number>();
      const cycleReentryMinutes = config.throttle.reentryCooldownMinutes;
      if (cycleReentryMinutes > 0 && activeNotesForCycle.length > 0) {
        const nowTs = Date.now();
        for (const n of activeNotesForCycle) {
          const sym = normalizeSymbol(n.symbol);
          const lastExit = tradeEvents.lastFor(traderId, sym, 'exit');
          if (!lastExit) continue;
          const cdMinutes = this.reentryCooldownMinutesForSymbol(sym, config, lastExit);
          if (cdMinutes <= 0) continue;
          const untilMs = new Date(lastExit).getTime() + cdMinutes * 60_000;
          if (Number.isFinite(untilMs) && untilMs > nowTs) {
            cycleReentryCooldownUntil.set(sym, untilMs);
          }
        }
      }
      managedRadar = await runManagedRadarCycle({
        config,
        market: this.deps.market,
        marketData: this.deps.marketData,
        registry: this.deps.registry,
        deltaTracker: this.radarDeltaTracker,
        heldSymbols: held,
        pendingSymbols: pendingSymbolsPre,
        forcedSymbols,
        watchedSymbols: watched,
        existingSnapshots: snapshots,
        leverageCaps: this.leverageCapCache,
        calibration: managedCalibration,
        activeNotes: activeNotesForCycle,
        noteTriggeredSymbols: wakeNoteSymbols,
        reentryCooldownUntilBySymbol: cycleReentryCooldownUntil,
        expandAllActionableForQuant: this.deps.trader.mode === 'quant',
        skip1mKlines: this.deps.trader.mode === 'quant',
      });
      if (managedRadar.snapshots.length > 0) {
        snapshots = managedRadar.snapshots;
      } else if (canScanManagedUniverse && selection.symbols.length > 0) {
        // 极端网络抖动兜底：雷达扫描未产快照时退回既有选币快照
        snapshots = await this.deps.marketData.buildSnapshots(
          selection.symbols,
          config.indicators,
          selection.sourcesBySymbol,
        );
      }
      this.emit('info', managedRadar.radarSummaryLine);

      // 常规周期纯内存笔记价位触达检测（严格复用本轮雷达流动性 + AI500 ≥ 65 / 非贴墙 / 非逆宏观 / 同向准入过滤）
      const radarCandBySym = new Map<string, (typeof managedRadar.radarLeaderboard)[number]>();
      for (const c of managedRadar.radarLeaderboard) {
        radarCandBySym.set(c.symbol, c);
      }
      for (const d of managedRadar.dossiers) {
        radarCandBySym.set(d.symbol, d.radar);
      }
      const noteBiasBySym = managedNoteBiasBySymbol;
      for (const n of activeNotesForCycle) {
        const norm = normalizeSymbol(n.symbol);
        if (norm && !noteBiasBySym.has(norm)) noteBiasBySym.set(norm, n.bias);
      }
      const strongThrForNoteSync =
        managedCalibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
      managedNoteTriggeredSymbols = new Set<string>(managedRadar.noteTriggeredSymbols);
      for (const sym of wakeNoteSymbols) {
        const norm = normalizeSymbol(sym);
        const cand = norm ? radarCandBySym.get(norm) : undefined;
        if (
          norm &&
          cand &&
          isNoteTriggerCandidateEligible(cand, noteBiasBySym.get(norm), {
            strongThreshold: strongThrForNoteSync,
            requireTradable: true,
          })
        ) {
          managedNoteTriggeredSymbols.add(norm);
        }
      }
      if (activeNotesForCycle.length > 0 && radarCandBySym.size > 0) {
        const priceBySym = new Map<string, NoteTriggerPriceSnapshot>();
        for (const s of snapshots) {
          if (!radarCandBySym.has(s.symbol)) continue;
          const lastBar = s.primary.klines[s.primary.klines.length - 1];
          if (Number.isFinite(s.price) && s.price > 0) {
            priceBySym.set(s.symbol, {
              price: s.price,
              barHigh: lastBar?.high,
              barLow: lastBar?.low,
            });
          }
        }
        for (const d of managedRadar.dossiers) {
          const last15 = d.klines['15m'][d.klines['15m'].length - 1];
          const p = d.radar.metrics.price;
          if (Number.isFinite(p) && p > 0) {
            priceBySym.set(d.symbol, {
              price: p,
              barHigh: last15?.high ?? priceBySym.get(d.symbol)?.barHigh,
              barLow: last15?.low ?? priceBySym.get(d.symbol)?.barLow,
            });
          }
        }
        for (const c of managedRadar.radarLeaderboard) {
          if (!priceBySym.has(c.symbol) && Number.isFinite(c.metrics.price) && c.metrics.price > 0) {
            priceBySym.set(c.symbol, { price: c.metrics.price });
          }
        }
        const liveMatches = evaluateNotePriceTriggers({
          notes: activeNotesForCycle,
          priceBySymbol: priceBySym,
          heldSymbols: new Set(held),
          pendingSymbols: new Set(pendingSymbolsPre),
          cooldownUntilBySymbol: cycleReentryCooldownUntil,
          nowMs: Date.now(),
        });
        for (const m of liveMatches) {
          const norm = normalizeSymbol(m.note.symbol);
          const cand = norm ? radarCandBySym.get(norm) : undefined;
          if (
            norm &&
            cand &&
            isNoteTriggerCandidateEligible(cand, m.note.bias, {
              strongThreshold: strongThrForNoteSync,
              requireTradable: true,
            })
          ) {
            managedNoteTriggeredSymbols.add(norm);
            noteBiasBySym.set(norm, m.note.bias);
          }
        }
      }

      // M3：同步雷达快照、反例笔记过期清理与活跃持仓默认论点绑定
      try {
        const dossierBySym = new Map(managedRadar.dossiers.map((d) => [d.symbol, d]));
        const radarMap = new Map<
          string,
          {
            score: number;
            tier: RadarTier;
            bias?: RadarBias;
            dimensions: Ai500DimensionScores;
            oiUsd: number | null;
            takerBuyRatio1h: number;
            archetype?: Ai500Archetype;
            archetypeScore?: number;
            headroomToWallAtr?: number | null;
            wallBlocked?: boolean;
            qualified?: boolean;
            atr15mPct?: number | null;
            poc?: number | null;
            change4hPct?: number | null;
            change24hPct?: number | null;
            distEma20Atr?: number | null;
            fundingRate?: number | null;
          }
        >();
        const hasAnyKlineData = managedRadar.dossiers.some(
          (d) => d.klines['15m'].length > 0 || d.klines['4h'].length > 0,
        );
        if (hasAnyKlineData) {
          for (const d of managedRadar.dossiers) {
            radarMap.set(d.symbol, {
              score: d.radar.score,
              tier: d.radar.tier,
              bias: d.radar.bias,
              dimensions: d.radar.dimensions,
              oiUsd: d.radar.metrics.openInterestUsd,
              takerBuyRatio1h: d.radar.metrics.takerBuyRatio1h,
              archetype: d.radar.archetype,
              archetypeScore: d.radar.archetypeScore,
              headroomToWallAtr: d.radar.headroomToWallAtr ?? null,
              wallBlocked: d.radar.wallBlocked ?? false,
              qualified: d.radar.qualified ?? false,
              atr15mPct: Number.isFinite(d.radar.metrics.atr15mPct) ? d.radar.metrics.atr15mPct : null,
              poc:
                typeof d.volumeProfile?.poc === 'number' && Number.isFinite(d.volumeProfile.poc)
                  ? d.volumeProfile.poc
                  : null,
              change4hPct: Number.isFinite(d.radar.metrics.change4hPct) ? d.radar.metrics.change4hPct : null,
              change24hPct: Number.isFinite(d.radar.metrics.change24hPct) ? d.radar.metrics.change24hPct : null,
              distEma20Atr: Number.isFinite(d.radar.metrics.distEma20Atr) ? d.radar.metrics.distEma20Atr : null,
              fundingRate:
                d.radar.metrics.fundingRatePct !== null && Number.isFinite(d.radar.metrics.fundingRatePct)
                  ? d.radar.metrics.fundingRatePct / 100
                  : null,
            });
            if (Number.isFinite(d.radar.metrics.atr15mPct) && d.radar.metrics.atr15mPct > 0) {
              touchAtr15mCache(this.lastAtr15mBySymbol, d.symbol, d.radar.metrics.atr15mPct);
            }
          }
          for (const c of managedRadar.radarLeaderboard) {
            radarMap.set(c.symbol, {
              score: c.score,
              tier: c.tier,
              bias: c.bias,
              dimensions: c.dimensions,
              oiUsd: c.metrics.openInterestUsd,
              takerBuyRatio1h: c.metrics.takerBuyRatio1h,
              archetype: c.archetype,
              archetypeScore: c.archetypeScore,
              headroomToWallAtr: c.headroomToWallAtr ?? null,
              wallBlocked: c.wallBlocked ?? false,
              qualified: c.qualified ?? false,
              atr15mPct: Number.isFinite(c.metrics.atr15mPct) ? c.metrics.atr15mPct : null,
              poc: radarMap.get(c.symbol)?.poc ?? null,
              change4hPct: Number.isFinite(c.metrics.change4hPct) ? c.metrics.change4hPct : null,
              change24hPct: Number.isFinite(c.metrics.change24hPct) ? c.metrics.change24hPct : null,
              distEma20Atr: Number.isFinite(c.metrics.distEma20Atr) ? c.metrics.distEma20Atr : null,
              fundingRate:
                c.metrics.fundingRatePct !== null && Number.isFinite(c.metrics.fundingRatePct)
                  ? c.metrics.fundingRatePct / 100
                  : null,
            });
            if (Number.isFinite(c.metrics.atr15mPct) && c.metrics.atr15mPct > 0) {
              touchAtr15mCache(this.lastAtr15mBySymbol, c.symbol, c.metrics.atr15mPct);
            }
          }
        }
        this.lastManagedRadarBySymbol = radarMap;
        this.persistAtr15m();
        managedRadarStore.save({
          traderId,
          btcBenchmark: managedRadar.btcBenchmarkLine,
          summary: managedRadar.radarSummaryLine,
          items: managedRadar.radarLeaderboard.map((c) => {
            const d = dossierBySym.get(c.symbol);
            return {
              symbol: c.symbol,
              score: c.score,
              tier: c.tier,
              bias: c.bias,
              price: c.metrics.price,
              change4hPct: c.metrics.change4hPct,
              dimensions: c.dimensions,
              tags: c.tags,
              vpSummary: d?.volumeProfile ? formatVolumeProfileLine(d.volumeProfile) : null,
              deltaState: d?.delta.state ?? null,
              scoreDelta: d?.delta.scoreDelta ?? null,
              archetype: c.archetype,
              archetypeScore: c.archetypeScore,
              crossSectionPercentile: c.crossSectionPercentile,
              headroomToWallAtr: c.headroomToWallAtr ?? null,
              wallBlocked: c.wallBlocked ?? false,
              qualified: c.qualified ?? false,
            };
          }),
        });
        const activePool = new Set<string>([
          ...held,
          ...pendingSymbolsPre,
          ...managedRadar.dossiers.map((d) => d.symbol),
          ...managedRadar.radarLeaderboard.map((c) => c.symbol),
          ...managedNoteTriggeredSymbols,
        ]);
        managedNotesStore.syncPoolAndPrune(traderId, activePool, Date.now(), new Set(held));
        managedThesisStore.closeMissingPositions(traderId, new Set(held));
        for (const pos of localPositions) {
          if (!managedThesisStore.getActive(traderId, pos.symbol)) {
            const r = this.lastManagedRadarBySymbol.get(pos.symbol);
            const posSide: 'long' | 'short' = pos.side === 'short' ? 'short' : 'long';
            const lossSideInitialSl =
              pos.stop_loss !== null &&
              Number.isFinite(pos.stop_loss) &&
              pos.stop_loss > 0 &&
              (posSide === 'long' ? pos.stop_loss < pos.entry_price : pos.stop_loss > pos.entry_price)
                ? pos.stop_loss
                : pos.entry_price;
            managedThesisStore.upsertActive({
              traderId,
              symbol: pos.symbol,
              side: posSide,
              entryPrice: pos.entry_price,
              initialStopLoss: lossSideInitialSl,
              entryBasis: pos.open_reasoning || '既有持仓自动补建论点',
              entryRadarScore: r?.score ?? null,
              entryOiUsd: r?.oiUsd ?? null,
              entryTakerBuyRatio: r?.takerBuyRatio1h ?? null,
              entryDimensions: r?.dimensions ?? null,
              entryTier: r?.tier ?? null,
            });
          }
        }
      } catch {
        /* 持久化观测辅助失败不阻断交易主循环 */
      }

      // 开关 C：事件驱动 LLM 降本门控 —— 空仓、无挂单、非异动唤醒、无笔记触发、无可执行原型达标且有效可交易雷达最高分 < 70 时跳过本轮 LLM，
      // 保留 60 分钟保底心跳，砍掉无效空转 token 开销（与风控准入同步：剔除 wallBlocked / counterMacro / compression）。
      const pendingCountNow = positionStore.pending(traderId).length;
      const topRadarScore = managedRadar.radarLeaderboard.reduce((max, item) => {
        if (item.wallBlocked === true || item.counterMacro === true) return max;
        if (item.archetype === 'compression') return max;
        return Number.isFinite(item.score) && item.score > max ? item.score : max;
      }, 0);
      const tradableQualifiedCount = managedRadar.radarLeaderboard.filter(
        (item) =>
          item.qualified === true &&
          item.wallBlocked !== true &&
          item.counterMacro !== true &&
          item.archetype !== 'compression',
      ).length;
      const llmGate =
        this.deps.trader.mode === 'quant'
          ? { runLlm: true, reason: 'open_positions' as const, nextHeartbeatInMs: 0 }
          : evaluateManagedLlmGate({
              openPositionsCount: livePositions.length + localPositions.length,
              pendingEntriesCount: pendingCountNow,
              isAnomalyWake: managedForcedSymbols.length > 0,
              topRadarScore,
              qualifiedRadarCount: tradableQualifiedCount,
              noteTriggeredCount: managedNoteTriggeredSymbols.size,
              lastLlmAtMs: this.lastManagedLlmAtMs,
              nowMs: Date.now(),
            });
      if (!llmGate.runLlm) {
        const nextHbMin = Math.max(1, Math.ceil(llmGate.nextHeartbeatInMs / 60_000));
        const skipDetail =
          `[事件驱动跳过] 空仓无挂单、无异动/笔记触发、无原型达标且全市场雷达最高分 ${topRadarScore} < 70，` +
          `本轮跳过 LLM 推理以节省算力（距下次 60 分钟保底心跳约 ${nextHbMin} 分钟）。`;
        this.emit('info', skipDetail);
        await this.recordEquity(account, livePositions);
        progress.executionLog = [
          {
            action: 'skip_cycle',
            symbol: '—',
            status: 'skipped',
            detail: skipDetail,
          },
        ];
        return `空仓低分（最高 ${topRadarScore} < 70），事件驱动跳过本轮 LLM。`;
      }
    }

    /*
     * --- 预取交易所的杠杆上限 --------------------------------------------
     *
     * 风控引擎的 `exchangeMaxLeverageOf` 是**同步**的（引擎不 await），所以档位
     * 必须在进入风控之前取好 —— 放到"用到时再取"已经晚了，那时在引擎内部。
     *
     * **只为本轮候选取**：一个周期最多几个请求（weight 1/次），而它决定
     * "模型提的杠杆到底能不能设" —— 子账户是 5x、名义价值分档还会更低。
     * 读失败不影响任何事（引擎退回只用配置上限）。
     */
    await this.prefetchLeverageCaps(snapshots.map((s) => s.symbol));
    // 预取完交易所真实杠杆上限后，同步回填本轮新上榜标的的档案 maxLeverage，避免首轮 Prompt 仍展示配置虚高杠杆
    if (managedRadar) {
      for (const dossier of managedRadar.dossiers) {
        const cap = this.leverageCapCache.get(dossier.symbol);
        if (cap !== undefined && Number.isFinite(cap) && cap > 0) {
          dossier.maxLeverage =
            dossier.maxLeverage !== null &&
            dossier.maxLeverage !== undefined &&
            Number.isFinite(dossier.maxLeverage)
              ? Math.min(dossier.maxLeverage, cap)
              : cap;
        }
      }
    }

    /*
     * ⚠️ **把"交易所对这个账户的实际授信"交给模型**（不只是喂给风控钳制）。
     *
     * 币安：`能设的最大杠杆 = min(名义档位 initialLeverage, 账户级限制, symbol 上限)`，
     * 而**账户级那一项对子账户是硬的** —— 新建子账户不超过 5x，主账户通常远高于此。
     * 这个数原来只喂给风控引擎（下面的 `exchangeMaxLeverageOf`），**从没进过提示词**，
     * 于是模型只看到配置里写死的 5x，永远不会想到"交易所允许更高，我可以调上去"。
     *
     * 用户 2026-10-01 准备换主账户，明确要求"不要 AI 不知道能挂更高"。
     *
     * 只报**本轮候选**的授信（不是缓存里所有历史标的）：提示词里多一行无关标的
     * 就多一分噪声，而模型只会对候选下注。
     */
    const leverageCaps: Record<string, number> = {};
    for (const s of snapshots) {
      const cap = this.leverageCapCache.get(s.symbol);
      if (cap !== undefined && cap > 0) leverageCaps[s.symbol] = cap;
    }

    /*
     * 候选评分门槛 —— 在**构建提示词之前**筛掉不值得看的标的。
     *
     * 实测单次决策的提示词是 69,678 字符 / 48,005 tokens，而其中相当一部分是陪跑的。
     * 门槛为 0 时这条完全不动（既有策略行为不变）。
     *
     * ⚠️ 没有分数的快照**放行**，不是滤掉：
     * 那种情况说明评分路径没跑到（比如调用点不同），
     * 而**宁可多看一个，也不要把可能的机会静默丢掉** —— 后者是看不见的损失。
     *
     * 被滤掉的写进进度与决策记录，**不是静默丢弃** ——
     * 门槛太严会让机器人不交易，而那正是这个系统里最难发现的一类失效。
     */
    const gate = config.coinSource.minScore;
    let gateDropped: string[] = [];
    if (gate > 0) {
      /*
       * ⚠️ **持仓标的永远不参与评分门槛。**
       *
       * 门槛回答的是"这个标的值不值得**开**新仓"，而"要不要继续持有/平掉"
       * 是另一个问题 —— 那个决定必须基于真实行情，不该因为"它现在的分数低"
       * 而连看都不看。
       *
       * 原来的写法会把持仓标的也滤掉，后果是一串连锁：
       *
       *   1. 被滤掉的标的不在 `snapshots` 里 → `snapshotBySymbol` 里没有它；
       *   2. `toPositionView()` 取不到快照，`markPrice` **回落到开仓价**
       *      （`snapshot?.price ?? row.entry_price`），于是**未实现盈亏算成 0**；
       *   3. 模型看到的是"这笔持仓浮盈 +0.00"，而它可能正在亏 —— **假事实**；
       *   4. 若所有候选都被滤掉，`snapshots.length === 0` 会直接早退，
       *      **那一轮连持仓都不管**。
       *
       * 门槛越严，这个洞越容易踩到 —— 而"机器人不交易"正是这个系统里
       * 最难发现的一类失效（见下面 gateDropped 的注释）。
       */
      const heldSymbols = new Set(held);
      const kept = snapshots.filter(
        (s) => heldSymbols.has(s.symbol) || (s.score ? s.score.total >= gate : true),
      );
      gateDropped = snapshots
        .filter((s) => !heldSymbols.has(s.symbol) && s.score && s.score.total < gate)
        .map((s) => s.symbol);
      if (gateDropped.length > 0) {
        this.emitOnChange(
          `score-gate:${gate}`,
          'info',
          `评分门槛 ${gate}：滤掉 ${gateDropped.length} 个标的（${gateDropped.slice(0, 6).join('、')}${gateDropped.length > 6 ? ' 等' : ''}），保留 ${kept.length} 个。持仓标的不参与门槛。`,
        );
      }
      snapshots = kept;
    }

    /*
     * ⚠️ **标上"当前账户规模能不能开这个标的"** —— 见 `MarketSnapshot.tradability`。
     *
     * 实测（2026-09-30）：`#1462` 里模型提 BTCUSDT 被交易所下限直接拒掉
     * （「仓位名义价值 $20.00 低于最低要求 $50.00」），而 BTC 每轮都在候选**第一位**、
     * 拿着约 10KB 的完整多周期序列 —— 那些数据它永远用不上。
     * 标上之后 `prompt.ts` 只给它摘要并写明原因：大盘背景还在，浪费没了。
     */
    this.annotateTradability(snapshots, account.equity);

    progress.candidateSymbols = snapshots.map((s) => s.symbol);

    if (snapshots.length === 0) {
      await this.recordEquity(account, livePositions);
      /*
       * 行情为空同样要留下记录 —— 这是本次修复要补的观测空洞的第二种形态：
       * 一个什么都没做的周期在决策流里也必须看得见。写进 `progress.error`
       * 之后**正常返回**而不是抛错，连续失败计数与安全模式因此完全不变。
       *
       * ## ⚠️ 但"没有行情"有三个完全不同的原因，不能只报一句话
       *
       * 原来这里一律写 `MARKET_DATA_UNAVAILABLE_MESSAGE`，而那段话把原因归给
       * 「通常是交易所行情接口暂时不可用……请检查网络与交易所连通性」。
       *
       * 实测代价：一个新建的机器人，币种来源是默认的「固定清单」而清单是**空的**
       * —— 它每轮都选不出任何标的，日志却说"检查网络"。而那段话把操作员（以及
       * 读同一份日志的 AI）指向了错误的方向：网络是通的，是**配置从来没被填过**。
       *
       * 三种原因要操作员做的事完全不同，所以分开报：
       *   · 选币本身为空 + 固定清单为空 → **去填清单**（配置问题）
       *   · 选币本身为空 + 其它来源     → **去放宽门槛**（门槛问题）
       *   · 选出了标的但拿不到行情     → 这才是网络/接口问题
       */
      const source = config.coinSource;
      const staticListEmpty = source.sourceType === 'static' && source.staticCoins.length === 0;
      if (selection.symbols.length === 0) {
        progress.error = staticListEmpty
          ? '选币结果为空：币种来源是「固定清单」，而清单里一个币种都没有 —— 到「策略工作室」把清单填上，' +
            '或把来源改成「币池」。这不是行情接口的问题，下一轮也不会自己好转。'
          : `选币结果为空：来源「${source.sourceType}」本轮没有选出任何标的` +
            `（24h 成交额门槛 ${source.minQuoteVolume24h}、持仓量门槛 ${source.minOpenInterestUsd} —— ` +
            '可能是门槛把全部候选滤掉了）。到「策略工作室」放宽门槛。';
      } else if (gateDropped.length > 0 && gateDropped.length >= selection.symbols.length) {
        progress.error =
          `选币选出了 ${selection.symbols.length} 个标的，但全被评分门槛 ${gate} 滤掉 —— ` +
          '门槛设得比这批标的的实际得分还高，机器人会一直不交易。把「候选评分门槛」调低或设为 0（关闭）。';
      } else {
        progress.error = MARKET_DATA_UNAVAILABLE_MESSAGE;
      }
      return '没有可用的行情数据，本轮未产生任何决策。';
    }

    const snapshotBySymbol = new Map(snapshots.map((s) => [s.symbol, s]));

    /* --- 7. Ask the model ------------------------------------------------ */
    const promptPositions = this.buildPromptPositions(localPositions, snapshotBySymbol);
    const isManagedMode = usesManagedRadar(this.deps.trader.mode);
    // 智能托管 2.0 提示词不消费 oiRanking 与传统撤单回溯 5×500 K 线，直接跳过省掉每轮 6 次串行 REST 延迟
    const oiRanking =
      !isManagedMode && config.indicators.enableOiRanking
        ? await this.deps.marketData.getOiRanking(15).catch(() => [])
        : [];

    /*
     * ⚠️ 第 0 层「全景」与第 1 层「聚焦」的取数**已经在前面（6.0）做完了** ——
     * 因为"共识标的"要用榜，而共识要在选币之前算出来。
     * 两个都在 `marketOverview` / `rankings` 变量里，这里不再重复取。
     */

    /*
     * 最近成交**只读一次**，两个用途共用：按标的聚合的「本平台历史」，以及往返成本。
     * 分头读会多打一次库，而且两份数据理论上可能不一致。
     */
    const recentTrades = tradeStore.list(traderId, 500);

    /*
     * ⚠️ **第 1 层第七个维度「本平台历史」**：按标的聚合本平台自己的成交。
     *
     * 它是八个维度里唯一"关于自己"的 —— 交易所只给市场数据，而"我在这里做过几笔、
     * 结果如何"只有平台知道。样本量门槛 3 笔：更少的样本里，胜率只是噪声。
     * 上限 6 行（两端各 3）：再多会挤掉真正该看的东西。
     */
    const platformHistory = rankPlatformHistory({
      trades: recentTrades.map((t) => ({ symbol: t.symbol, netPnl: t.netPnl })),
      minTrades: 3,
      limit: 6,
    });

    /*
     * ⚠️ **往返成本**：模型那类「保本/锁盈上移」规则的判据是**价格浮盈 %**，
     * 而它把止损移到"比入场价好一点点"时，那"一点点"必须覆盖这个数 ——
     * 否则被扫掉就是净亏，与方向判断对不对无关（那是算术）。
     *
     * 实测 2026-09-30 ZECUSDT：止损上移到只锁 0.048%，而往返成本 0.070%
     * → 毛 +0.0042、手续费 0.0148 → **净 -0.0106**。
     * 模型自己的复盘两次都写了这条教训，但**决策那一刻它手里没有这个数字**。
     */
    const roundTripCostPercent = averageRoundTripCostPercent(
      recentTrades.map((t) => ({ entryPrice: t.entryPrice, quantity: t.quantity, fee: t.fee })),
    );

    /*
     * ⚠️ **挂单成交统计**：模型看不到自己的挂单成效。
     *
     * 用户 2026-10-01 观察到「每次开单都是限价单…经常挂了都无法成交…好像在浪费时间和 token」，
     * 而真实数据证实了：**限价入场单撤单率 64%**（78 撤 / 44 成交），市价单 100% 成交。
     *
     * 它知道"挂满 N 分钟会自动撤"这条规则，但从没看到"我过去挂的单六成都没成交" ——
     * 于是每轮都在重复"挂回踩位 → 超时撤掉 → 下一轮再挂"。
     */
    const entryOrders = orderStore
      .list(traderId, 300)
      .filter((o) => o.purpose === 'entry')
      .map((o) => ({
        type: o.type,
        status: o.status,
        waitMinutes:
          o.createdAt && o.updatedAt
            ? (Date.parse(o.updatedAt) - Date.parse(o.createdAt)) / 60_000
            : null,
      }));
    /*
     * ⚠️ **被撤的限价单：撤单之后价格有没有回到那个挂价位。**
     *
     * ## 这是 2026-10-02 补的一列，它推翻了一句原来写在提示词里的结论
     *
     * 原文说被撤是因为"挂价离当时的市价偏远"。而实测最近 10 张被撤的限价单：
     *
     *     未触及（撤对了）        2 张
     *     撤后价格又回到挂价位    8 张   ← **80%**
     *
     * **它挂的价大多数是对的，是撤得太早。** 它撤单的理由永远是「45 分钟时限内
     * 预期走不到」—— 而现实给了 24 小时。
     *
     * ## 代价与上限
     *
     * 每张要一次 K 线请求，所以**只查最近 3 张**（一轮最多 3 个请求，
     * 相对 2400/分钟的权重上限可以忽略）。查不到就跳过 —— 统计少一张样本，
     * 也好过让这一轮因为一个附加统计而失败。
     */
    const canceledChecks: Array<{ wouldFill: boolean }> = [];
    if (!isManagedMode) {
      for (const order of orderStore
        .list(traderId, 300)
        .filter(
          (o) =>
            o.purpose === 'entry' &&
            String(o.type).toUpperCase() === 'LIMIT' &&
            String(o.status).toUpperCase() === 'CANCELED' &&
            typeof o.price === 'number' &&
            o.price > 0 &&
            o.updatedAt,
        )
        .slice(0, 5)) {
        try {
          const since = Date.parse(String(order.updatedAt));
          const candles = await this.deps.marketData.getKlines(
            String(order.symbol),
            '15m' as Timeframe,
            500,
          );
          const after = candles.filter((k) => Number(k.closeTime) >= since);
          if (after.length === 0) continue;
          const limitPrice = Number(order.price);
          canceledChecks.push({
            wouldFill: after.some((k) => limitPrice >= k.low && limitPrice <= k.high),
          });
        } catch {
          /* 读不到就少一个样本 —— 不让一个附加统计影响这一轮。 */
        }
      }
    }
    const entryStats = entryFillStats(entryOrders, canceledChecks);

    /*
     * ⚠️ **连续多少轮没开过一次仓** —— 从最近的决策记录倒着数。
     *
     * 模型每次亏损复盘都会加一条"这种情况别做"（那是对的），而**规则只增不减**：
     * 可做集合随时间单调收缩。实测 2026-10-01 连续 10+ 轮 0 开仓、最近一次成交在 21 小时前，
     * 而它**看不见这件事** —— 每一轮的思考都是局部的。
     *
     * 上限 40 轮：再往前数没有意义（那超出了提示词要提醒的范围），
     * 而且 `decisionStore.list` 本身有分页上限。
     */
    let idleCycles = 0;
    for (const record of decisionStore.list(traderId, 40)) {
      const taken = (record.decisions ?? []).some((x) => String(x.action).startsWith('open'));
      if (taken) break;
      idleCycles += 1;
    }
    const idleSince = decisionStore.list(traderId, Math.max(1, idleCycles))[idleCycles - 1];
    const idleNetPnl =
      idleSince === undefined
        ? undefined
        : recentTrades
            .filter((t) => t.closedAt !== null && Date.parse(String(t.closedAt)) >= Date.parse(String(idleSince.timestamp)))
            .reduce((sum, t) => sum + t.netPnl, 0);

    /*
     * 本小时的已开仓数只读一次，两处用同一个数：提示词的「本周期约束」区块与风控的
     * `entriesLastHour`。分头读会得到两个可能不一致的数字，而模型看到 2/3、风控按 3/3
     * 拒绝，正是"看不见的约束"换一种形态。
     */
    // 已在步骤 4 之前读取（跳过判据要用），此处不再重复读 —— 分头读会得到两个可能不一致的数字。
    const memory = this.buildPromptMemory(
      traderId,
      config,
      entriesLastHour,
      snapshots.map((s) => s.symbol),
    );

    const promptContext = {
      traderName: this.deps.trader.name,
      cycleNumber,
      now: new Date(),
      config,
      /*
       * **交易所对这个标的的最小名义额**（2026-10-12 修一个真 BUG）。
       *
       * 提示词里有一段"帮你把风险规则联立算一遍"，它原来把最低名义
       * **硬编码成 20** —— 而真实风控用的是
       * `max(minPositionSize, minNotionalOf(symbol))`（交易所下限按 symbol 查）。
       *
       * 后果实测（`#11`，权益 20.75、`minPositionSize=12`）：
       * ```
       *   提示词算出 0.415 ÷ (20 × 1.5) = 止损上限 1.38%
       *   真实口径   0.415 ÷ (12 × 1.5) = 止损上限 2.31%
       * ```
       * **低估 40%** → 模型得出"上限 < 下限（1.5×ATR）"→ **连续 11+ 轮零决策**。
       *
       * ⚠️ 用**与风控引擎同一个数据源**（`registry`）—— 两处口径必须一致，
       * 否则又会分叉出同类 BUG（本项目在"两处各算一遍"上踩过多次）。
       */
      minNotionalOf: (symbol: string) => this.deps.registry.minNotional(symbol),
      /*
       * ⚠️ **AI 托管时不能替它预设交易性格。**
       *
       * `buildSystemPrompt` 会按这个标志决定第 2 段写什么：非托管时注入写死的
       * `MODE_GUIDANCE`（「模式：稳健……保住本金压倒一切」），托管时改成
       * 「交易风格 —— 由你自己判断」。
       *
       * 实测 `#9` 修之前的样子：角色句说「对资金保持保守」、MODE_GUIDANCE 又说
       * 一遍「稳健/保住本金压倒一切」、而它自己写的 `entryStandards` 里还抄了
       * 第三遍 —— **三层都在替它回答一个本该它自己回答的问题。**
       *
       * ── ⚠️⚠️ **`ai_team` 也必须算"托管"**（2026-10-13 修一个真 BUG）────────
       *
       * ## 原来写的是 `mode === 'ai_managed'` —— 于是 `ai_team` 被漏掉了
       *
       * 后果（实测 `#11`，55 轮零决策后抓到的）：
       * ```
       *   system_prompt 含"由你自己判断"? **false**
       *   system_prompt 含"稳健"?        **true**   ← conservative 那段确实生效了
       * ```
       * 也就是说团队模式的机器人一直在吃**系统写死的"稳健"性格**：
       * ```
       *   「保住本金压倒一切。宁可交易更少、质量更高。」
       *   「当信号互相冲突时，正确的动作是 `wait`。」
       *   「错过一波行情不花一分钱；一笔糟糕的入场不是。」
       * ```
       * **而裁决官正是引用了它**（原文）：
       * > 「账户与模式不允许赌：权益仅20.75U、**conservative**、逐仓、无持仓……
       * >  **40轮空仓不是必须打破的错误。**」
       *
       * ## 为什么这是 BUG 而不是"配置如此"
       *
       * 用户的需求 ③ 明确说了：
       * > 「系统**不再设置内置风控**（我的想法是既然都要做这么智能了，
       * >  那么**风格也应该由一个智能体来负责**，而不是系统内置简单风控规则）」
       *
       * `tradingMode` 是**系统预设的风格档**（稳健/进取/短线）——
       * 让团队模式吃它，等于**系统替智能体回答了"该多保守"这个问题**。
       * 而 `defaultAiTeamConfig()` 里那些数值（`minConfidence: 0`、
       * `minRiskRewardRatio: 0`、`maxMarginUsage: 100`）**全都放开了** ——
       * 说明本意就是"不预设"，**只有这一段文本漏了**。
       *
       * ## 修法：两种托管模式都走"由你自己判断"
       *
       * ```
       *   ai_managed → 风格由你自己判断
       *   ai_team    → 风格由你自己判断（团队里那由**风控官**负责把关）
       *   strategy   → 仍然按 tradingMode 注入（固定策略需要它，行为不变）
       * ```
       * ⚠️ **`strategy` 模式的行为逐字节不变** —— 那是写死策略的人真的选了那一档。
       */
      aiManaged: this.deps.trader.mode === 'ai_managed',
      account: {
        equity: account.equity,
        availableBalance: account.availableBalance,
        unrealizedPnl: account.unrealizedPnl,
        marginUsed: account.marginUsed,
        /*
         * ⚠️ **待成交的限价入场也要占名额。**
         *
         * `livePositions` 是**交易所已经存在的仓位** —— 而一张挂着的限价单
         * 一根都没成交，所以它不在里面。但**它是已经承诺出去的风险**：
         * 价格一过来它就变成持仓，而那时可能已经有 `maxPositions` 个仓位了。
         *
         * 不加这一项的话，`maxPositions: 3` 管不住「3 个挂单 + 3 个持仓 = 6 个敞口」。
         * 挂单与持仓在"占多少风险额度"这件事上**是同一件事**，只是时间不同。
         */
        positionCount: livePositions.length + positionStore.pending(traderId).length,
        /*
         * 外部交易活动 —— 见 `PromptAccountInfo` 上的说明。
         *
         * 读的是**最近一次对账的结论**（存在 `settings` 里），而不是本轮
         * 对账的返回值：对账不一定每轮都跑，而模型每轮都需要知道这件事。
         */
        ...readForeignActivity(traderId),
      },
      positions: promptPositions,
      candidates: snapshots,
      oiRanking,
      marketOverview,
      rankings,
      /*
       * 「持仓量增长」维度是否开着 —— 关着时渲染层会告诉模型"这个能力存在、怎么开"。
       * 这里如实传配置值：**不替模型打开它**（那是它的判断），只是不把能力藏起来。
       */
      oiRankingEnabled: config.indicators.enableOiRanking,
      platformHistory,
      /*
       * ⚠️ **周期长度是"事实"，必须告诉模型** —— 它的时间类规则要按这个尺度换算。
       * 实测（2026-09-30）：它写的「入场后第一次醒来检查」在本机器人 30 分钟周期下
       * 变成了"开仓就平"（BTC 上 78.7% 的情况下 30 分钟内根本涨不到 0.25%）。
       */
      cycleIntervalMinutes: this.deps.trader.cycleIntervalMinutes,
      /*
       * ⚠️ 往返成本要进提示词的**持仓区块**：模型的锁盈规则用价格 % 做判据，
       * 而"止损锁住的浮盈是否覆盖成本"决定了它是净赚还是净亏。见上面取数处的说明。
       */
      roundTripCostPercent,
      /* 交易所对这个账户的实际杠杆授信 —— 换主账户后它会变高，模型要据此决定是否调高配置。 */
      leverageCaps,
      /* 挂单成交统计 —— 让它看见自己的挂单成效，而不是每轮重复同一个动作。 */
      entryStats,
      /* 连续观望的轮数 —— 规则只增不减会让它最终排除一切，这个事实要摆出来。 */
      idleCycles,
      ...(idleNetPnl === undefined ? {} : { idleNetPnl }),
      /*
       * 它自己的规则规模 —— 模型没有刻度：只写不删，也看不到"我的规则多大了"。
       * 实测 9 天内从 1,841 涨到 9,618 字符（5.2 倍），同期开单率 48% → 8%。
       */
      /* ⚠️ 运行期读配置走 `effectiveConfig()` —— 见 `effectiveConfig()` 的说明。 */
      ...summariseRules(this.effectiveConfig().promptSections),
      memory,
      /*
       * ⚠️ **选币阶段裁掉了多少，必须告诉模型。**
       *
       * `selectCandidates` 会返回 `trimmedFrom`（按候选上限截断前的数量），
       * 但在这之前它被直接丢掉了 —— 于是模型看到"候选标的（11 个）"，
       * 而配置里其实是 25 个，**它无从知道池子被裁过**。
       *
       * 更糟的是提示词第 9 条明确鼓动它"如果连续几轮在同样的标的上找不到机会，
       * 问题可能在你选标的的方式"—— 于是它会在一个**被静默裁过的池子**上
       * 做归因，然后去改一个本来没问题的参数。
       */
      universeTrimmedFrom: selection.trimmedFrom,
      /*
       * ⚠️ **待成交的限价单要进提示词。**
       *
       * 没有它，模型**不知道自己在等什么** —— 它会为一笔已经挂好的入场重复提案，
       * 或者干脆忘了这件事。而持仓那一区读的是 `positionStore.open()`
       * （只含已成交），所以挂单必须单独传。
       *
       * `waitingMinutes` 用 `opened_at` 算：那一列在挂单时写的是**挂出时刻**，
       * 所以它就是"等了多久"。
       */
      pendingEntries: positionStore.pending(traderId).map((row) => ({
        symbol: row.symbol,
        side: row.side === 'long' ? ('long' as const) : ('short' as const),
        quantity: row.quantity,
        limitPrice: row.entry_price,
        waitingMinutes: Math.max(0, (Date.now() - Date.parse(row.opened_at)) / 60_000),
        stopLoss: row.stop_loss,
        takeProfit: row.take_profit,
        reasoning: row.open_reasoning,
        waitMinutes: row.wait_minutes ?? null,
      })),
    };

    let systemPrompt: string;
    let stablePrompt: string;
    let volatilePrompt: string;
    let userPrompt: string;
    let managedRenderedDossierSymbols: string[] = [];
    let quantCycleResult: ReturnType<typeof runQuantDecisionCycle> | null = null;

    if (this.deps.trader.mode === 'quant' && managedRadar) {
      const cooldownSymbols = new Set<string>();
      for (const d of managedRadar.dossiers) {
        if (!d.isHeld && this.isInCooldown(d.symbol)) {
          cooldownSymbols.add(d.symbol);
        }
      }
      const quantBtcMacro = managedRadar.btcMacroRegime ?? null;
      const quantProfileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(promptContext.config)];
      const quantLowErChop =
        quantProfileSpec.chopLowErMaxPositions < promptContext.config.riskControl.maxPositions &&
        quantBtcMacro !== null &&
        quantBtcMacro.regime === 'range_chop' &&
        quantBtcMacro.efficiencyRatio < RANGE_CHOP_LOW_ER_THRESHOLD;
      quantCycleResult = runQuantDecisionCycle({
        cycleNumber,
        now: promptContext.now,
        config: promptContext.config,
        accountEquity: promptContext.account.equity,
        availableBalance: promptContext.account.availableBalance,
        openPositions: promptContext.positions.map((p) => p.position),
        pendingSymbols: promptContext.pendingEntries.map((p) => p.symbol),
        dossiers: managedRadar.dossiers,
        radarLeaderboard: managedRadar.radarLeaderboard,
        btcMacroRegime: quantBtcMacro,
        marketRegimeV2: managedRadar.marketRegimeV2 ?? null,
        btcBenchmarkLine: managedRadar.btcBenchmarkLine,
        dynamicRiskThrottle: managedDynamicThrottle,
        cooldownSymbols,
        directionCooldown: managedDirectionCooldown,
        ...(quantLowErChop ? { effectiveMaxPositions: quantProfileSpec.chopLowErMaxPositions } : {}),
        roundTripFeeRate:
          memory.performance.roundTripFeeRate ?? config.riskControl.fallbackRoundTripFeeRate,
        strongThreshold: managedCalibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold,
        minNotionalOf: (symbol) => this.deps.registry.minNotional(symbol),
        exchangeMaxLeverageOf: (symbol) => this.leverageCapCache.get(symbol) ?? null,
      });
      systemPrompt = quantCycleResult.systemPrompt;
      stablePrompt = '';
      volatilePrompt = quantCycleResult.userPrompt;
      userPrompt = quantCycleResult.userPrompt;
      this.emit(
        'info',
        `[纯量化引擎] 确定性评估完成（${quantCycleResult.latencyMs}ms · 0 Token · 产出 ${quantCycleResult.decisions.length} 条记录）`,
      );
    } else if (this.deps.trader.mode === 'ai_managed' && managedRadar) {
      const thesesBySymbol = new Map(
        managedThesisStore.listActive(traderId).map((t) => [t.symbol, t]),
      );
      const managedNotes = managedNotesStore.listActive(traderId);
      const recentTradesForCount = tradeStore.list(traderId, 40);
      const partialCloseCountBySymbol = new Map<string, number>();
      const addCountBySymbol = new Map<string, number>();
      const lastAddBySymbol = new Map<string, { price: number; atMs: number }>();
      let earliestOpenIso: string | null = null;
      for (const item of promptContext.positions) {
        const sym = item.position.symbol;
        const openedAt = item.position.openedAt;
        if (openedAt && (earliestOpenIso === null || openedAt < earliestOpenIso)) {
          earliestOpenIso = openedAt;
        }
        const count = recentTradesForCount.filter(
          (t) =>
            t.symbol === sym &&
            t.closeReason === 'manual_partial' &&
            t.openedAt === openedAt,
        ).length;
        if (count > 0) partialCloseCountBySymbol.set(sym, count);
      }
      if (earliestOpenIso) {
        const openedAtBySym = new Map(
          promptContext.positions.map((item) => [item.position.symbol, item.position.openedAt]),
        );
        for (const s of orderStore.listScaleIns(traderId, earliestOpenIso)) {
          const posOpenedAt = openedAtBySym.get(s.symbol);
          if (posOpenedAt && s.createdAt >= posOpenedAt) {
            addCountBySymbol.set(s.symbol, (addCountBySymbol.get(s.symbol) ?? 0) + 1);
            if (!lastAddBySymbol.has(s.symbol)) {
              const atMs = Date.parse(s.createdAt);
              if (Number.isFinite(atMs) && atMs > 0 && s.price > 0) {
                lastAddBySymbol.set(s.symbol, { price: s.price, atMs });
              }
            }
          }
        }
      }
      const cooldownSymbols = new Set<string>();
      for (const d of managedRadar.dossiers) {
        if (!d.isHeld && this.isInCooldown(d.symbol)) {
          cooldownSymbols.add(d.symbol);
        }
      }
      const relevantEventSymbols = Array.from(
        new Set([
          ...managedRadar.dossiers.map((d) => d.symbol),
          ...promptContext.positions.map((p) => p.position.symbol),
        ]),
      );
      const externalEventCtx = getSharedEventRadar()?.buildPromptEventContext(relevantEventSymbols) ?? null;
      const intelBrief = getSharedIntelHub().queryBrief({ scope: 'all', limit: 6 });
      const intelSummary = formatManagedIntelSummary(intelBrief);

      const managedBundle = buildManagedPrompts({
        traderName: promptContext.traderName,
        cycleNumber: promptContext.cycleNumber,
        now: promptContext.now,
        config: promptContext.config,
        account: promptContext.account,
        positions: promptContext.positions,
        pendingEntries: promptContext.pendingEntries,
        dossiers: managedRadar.dossiers,
        radarLeaderboard: managedRadar.radarLeaderboard,
        btcBenchmarkLine: managedRadar.btcBenchmarkLine,
        cycleIntervalMinutes: promptContext.cycleIntervalMinutes ?? this.deps.trader.cycleIntervalMinutes,
        roundTripCostPercent: promptContext.roundTripCostPercent,
        idleCycles: promptContext.idleCycles,
        memory: promptContext.memory,
        thesesBySymbol,
        partialCloseCountBySymbol,
        addCountBySymbol,
        lastAddBySymbol,
        managedNotes,
        enableAgenticProtocol: typeof this.deps.model.chat === 'function',
        calibration: managedCalibration,
        derivativesFlowBySymbol: managedRadar.derivativesFlowBySymbol,
        dynamicRiskThrottle: managedDynamicThrottle,
        directionCooldown: managedDirectionCooldown,
        macroRegimeSummary: managedRadar.macroRegimeSummary ?? null,
        marketRegimeV2Summary: managedRadar.marketRegimeV2Summary ?? null,
        marketRegimeV2: managedRadar.marketRegimeV2 ?? null,
        intelSummary,
        externalEventSummary: externalEventCtx?.summaryLine ?? null,
        externalEventTagsBySymbol: externalEventCtx?.perSymbolTag,
        forcedSymbols: managedForcedSymbols,
        noteTriggeredSymbols: managedNoteTriggeredSymbols,
        cooldownSymbols,
      });
      systemPrompt = managedBundle.systemPrompt;
      stablePrompt = managedBundle.stablePrompt;
      volatilePrompt = managedBundle.volatilePrompt;
      userPrompt = managedBundle.userPrompt;
      managedRenderedDossierSymbols = managedBundle.renderedDossierSymbols;
      this.emit(
        'info',
        `[智能托管2.0] 精简 Prompt 就绪：${managedBundle.stats.userChars} 字符（展开 ${managedBundle.stats.expandedSymbols} 标的，K 线 4h:${managedBundle.stats.barsPerTf['4h']}/15m:${managedBundle.stats.barsPerTf['15m']}/1m:${managedBundle.stats.barsPerTf['1m']}）`,
      );
    } else {
      systemPrompt = buildSystemPrompt(promptContext);
      /*
       * ⚠️ **拆成「稳定段 / 占位 / 变动段」三条消息 —— 缓存命中率就靠这一步。**
       *
       * 原来这里是一句 `buildUserPrompt(ctx, budget)` 拼出**一整条** user 消息，
       * 而它的第一行是 `时间：<ISO>` —— 每轮都不同，于是从第一个字符起前缀就分叉，
       * 整条消息（4.7 万 token）全部按全价计费。实测 `cached_tokens 2304 / prompt_tokens 49394`
       * —— **只有 system 那一段命中了 5%**。
       *
       * 拆开之后前缀变成：`system` + `稳定段`，两者都只在**成交之后**才变，
       * 于是连续多轮之间逐字节相同、进缓存。中间那条 assistant 占位是必要的：
       * 它让最后一条仍是 `user`，模型看到的仍是"一轮新的输入"，而不是两段连贯的
       * 用户指令叠在一起。
       */
      const parts = buildUserPromptParts(promptContext, this.promptBudget);
      stablePrompt = parts.stable;
      volatilePrompt = parts.volatile;
      userPrompt = stablePrompt.length > 0 ? `${stablePrompt}\n\n${volatilePrompt}` : volatilePrompt;
    }

    const promptForModel = userPrompt;

    /*
     * 提示词在**发请求之前**就填进进度对象：这是"部分成功也留痕"的关键一步 ——
     * 模型调用抛错（欠费 / 被拒 / 网络）时，操作员仍然能拿到这一轮原本要问什么。
     */
    progress.systemPrompt = systemPrompt;
    progress.userPrompt = promptForModel;

    /*
     * ⚠️ **前缀稳定性是缓存命中的全部前提** —— 这里曾经用一段临时诊断
     * （段落级哈希 + 段首行）确认过它，结论记在这里，诊断本身已删除：
     *
     *   · **provider 的行为**（直接实验）：前缀不变命中 **97%**，前缀分叉归零。
     *     只改尾部、只在前缀末尾加空格都不影响；但把 `system` 改一个字符就归零。
     *   · **修复前**：`cached_tokens` 稳定在 **8,192–8,448** —— 那大致就是
     *     `systemPrompt` 的大小，也就是说 `stable` 段**从没进过缓存**。
     *     根因是「最近平仓」把时间渲染成「3 小时前」（`now` 每轮都变）。
     *   · **修复后**：`cached_tokens` 升到 **9,856**（system + stable 都命中）。
     *
     * 所以：**`stable` 段里绝不允许出现"相对于现在"的东西**（相对时间、
     * 轮次、计数器、余额）。每轮变的内容一律放 `volatile`。
     * 用例在 `prompt.test.ts` 的「stable 段必须与「现在几点」无关」。
     *
     * 另外记一个不是 bug 的事实：这块提示词的**大头是行情数据**
     * （`volatile` 约 21 万字符 / 12.4 万 token），而它每轮都在变、**物理上
     * 无法缓存**。所以整体命中率只能是 `(system+stable)/总量 ≈ 6%` 这个量级 ——
     * 想再提高只能减少行情数据，而那会削弱判断。**能力优先，所以到此为止。**
     */

    const startedAt = Date.now();
    state.phase = 'model';
    /*
     * 有 `chat` 就用它（真客户端有），没有就回落到 `complete`（测试桩）。
     *
     * 回落不是"降级"而是为了不改动已有的桩：`complete` 内部本来就是
     * `chat([system, user])`，两条消息也能跑，只是缓存命中差一些。
     */
    const baseMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: systemPrompt },
      ...(stablePrompt.length > 0
        ? [
            { role: 'user' as const, content: stablePrompt },
            /*
             * 占位回复。它的内容不重要（模型不会把它当成指令），重要的是
             * **它把最后一条推回 `user`** —— 否则两条 `user` 会连成一段，
             * 而 `stable` 与 `volatile` 的语义边界就消失了。
             */
            { role: 'assistant' as const, content: '（已读取当前状态与历史。）' },
          ]
        : []),
      { role: 'user', content: volatilePrompt },
    ];
    const klineInspectedSymbols = new Set<string>();
    this.pendingThesisPlans.clear();

    const useManagedAgenticEngine =
      this.deps.trader.mode === 'ai_managed' &&
      managedRadar !== null &&
      typeof this.deps.model.chat === 'function';

    let managedStageTrace: string[] = [];
    let managedStageSteps: ManagedStageStep[] = [];
    const ttftSamples: number[] = [];
    const pushTtft = (ms: number | null | undefined): void => {
      if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) ttftSamples.push(ms);
    };
    const averageTtft = (): number | null =>
      ttftSamples.length > 0
        ? Math.round(ttftSamples.reduce((sum, v) => sum + v, 0) / ttftSamples.length)
        : null;
    let response: {
      text: string;
      latencyMs: number;
      ttftMs?: number | null;
      usage: {
        promptTokens: number | null;
        completionTokens: number | null;
        cachedTokens?: number | null;
        reasoningTokens?: number | null;
      };
    };

    let usedManagedAgenticLoop = false;
    let deferredThesisUpdates = new Map<string, PendingThesisUpdate>();
    if (quantCycleResult !== null) {
      usedManagedAgenticLoop = true;
      this.pendingThesisPlans = quantCycleResult.pendingThesisPlans;
      response = {
        text: quantCycleResult.rawResponse,
        latencyMs: quantCycleResult.latencyMs,
        ttftMs: null,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          reasoningTokens: 0,
        },
      };
    } else if (useManagedAgenticEngine && this.deps.model.chat && managedRadar) {
      usedManagedAgenticLoop = true;
      const heldSetForEngine = new Set(held);
      const pendingSymbolsForEngine = positionStore.pending(traderId).map((row) => row.symbol);
      const engineResult = await runManagedAgenticLoop({
        traderId,
        model: { chat: this.deps.model.chat.bind(this.deps.model) },
        baseMessages,
        openPositions: promptPositions.map((p) => p.position),
        pendingSymbols: pendingSymbolsForEngine,
        candidateSymbols: managedRenderedDossierSymbols.filter(
          (sym) => !heldSetForEngine.has(sym),
        ),
        expandedSymbols: managedRenderedDossierSymbols,
        getKlines: async (symbol, timeframe, count) => {
          const rows = (await this.deps.marketData.getKlines(symbol, timeframe, count)) as Kline[];
          if (rows.length > 0) {
            const norm = normalizeSymbol(symbol);
            if (norm) klineInspectedSymbols.add(norm);
          }
          return rows;
        },
        onStageEvent: (_stage, detail) => {
          this.emit('info', `[三段决策] ${detail}`);
        },
        signal,
      });
      this.pendingThesisPlans = engineResult.pendingThesisPlans;
      deferredThesisUpdates = engineResult.pendingThesisUpdates ?? new Map();
      this.lastManagedLlmAtMs = Date.now();
      managedStageTrace = engineResult.stageTrace;
      managedStageSteps = engineResult.stageSteps;
      for (const sample of engineResult.ttftSamples) pushTtft(sample);
      response = {
        text: engineResult.text,
        latencyMs: engineResult.latencyMs,
        ttftMs: engineResult.ttftMs,
        usage: engineResult.usage,
      };
    } else {
      response = this.deps.model.chat
        ? await this.deps.model.chat(baseMessages, { signal })
        : await this.deps.model.complete(systemPrompt, promptForModel, { signal });
      if (this.deps.trader.mode === 'ai_managed') {
        this.lastManagedLlmAtMs = Date.now();
      }
      pushTtft(response.ttftMs);
    }

    /*
     * ── 按需取数：模型可以在给结论之前主动要数据 ─────────────────────────
     *
     * ## 为什么要有这一段
     *
     * 在此之前，这个周期开始时批量取好的那些数据就是模型的**全部世界** ——
     * 它看了 1h 觉得没机会，而 1m 图上刚放量突破，**它没有任何办法去要那张图**。
     * 真人交易员是反过来的：先扫一眼候选，**再针对性地去翻**那个让他起疑的
     * 币、那个关键周期的图。
     *
     * ## 为什么是"最多 3 轮"而不是无限
     *
     * 每要一次都是一次完整的模型调用（**实测单次输入 10 万+ token**），
     * 而这一步发生在**决策周期的热路径上**。无限轮次会让一轮决策的耗时和成本
     * 失控。3 轮足够覆盖"先要 1m 确认启动、再要 4h 确认结构"这种正常需求，
     * 而提示词里也明确告诉它"最多 3 次，一次要够"。
     *
     * ## token 用量必须累计
     *
     * `progress` 里的用量是给操作员看"这一轮花了多少"的。只记最后一次调用
     * 会让**要了数据的那几轮凭空消失** —— 而那恰好是最贵的那几轮。
     */
    let finalResponse = response;
    const toolDeps: DecisionToolDeps = {
      klines: async (symbol, timeframe, count) => {
        const rows = (await this.deps.marketData.getKlines(
          symbol,
          timeframe as Timeframe,
          count,
        )) as Kline[];
        if (this.deps.trader.mode === 'ai_managed' && rows.length > 0) {
          const norm = normalizeSymbol(symbol);
          if (norm) klineInspectedSymbols.add(norm);
        }
        return rows;
      },
      candidates: async () => snapshots.map((s) => s.symbol),
      /*
       * 第 3 层「索取」：**按模型自己的条件筛全市场**。
       * 走全市场快照的缓存，所以它每多要一次筛选，代价只有那几行文本。
       */
      screenSymbols: (criteria) => this.deps.marketData.screenSymbolsForModel(criteria),
      /*
       * 第 3 层「索取」的下半段：**点名**。
       *
       * 收下就写回 `settings`，下一轮 `selectCandidates` 会把它们并进 `mustInclude`。
       * 装不下时如实回报 `rejected` —— 假装记下会让模型下一轮直接找不到，
       * 而它会以为自己看过了（比当场被拒更糟）。
       */
      requestDeepAnalysis: async ({ symbols, reason }) => {
        const current = readWatchlist(traderId);
        const next = addToWatchlist({
          current,
          symbols,
          ...(reason ? { reason } : {}),
          ttlRounds: WATCHLIST_TTL_ROUNDS,
          maxSize: WATCHLIST_MAX_SIZE,
        });
        writeWatchlist(traderId, next);

        const acceptedSet = new Set(watchlistSymbols(next));
        const accepted: string[] = [];
        const rejected: string[] = [];
        for (const raw of symbols) {
          const symbol = raw.trim().toUpperCase();
          if (!symbol) continue;
          (acceptedSet.has(symbol) ? accepted : rejected).push(symbol);
        }
        return { accepted, rejected };
      },
      /*
       * ⚠️ **改自己的参数 —— 决策轮的这条通道是 2026-10-02 为一个死锁加的。**
       *
       * 实测：账户所有者写了"单笔风险可以用到权益 5%"（见于 `customPrompt`），
       * 而它在 `#1836` 的思考里说：
       *
       * > 「账户所有者要求把单笔风险预算改为 5%，**但本轮无 `set_params` 工具可用**，
       * >   按现有 2% 预算执行」
       *
       * 决策轮看得到指示、却没有改规则的权限；复盘轮有权限、而它用另一套 system
       * 提示词、看不到那份指示 —— **模型被夹在中间，只能一直用 2% 熬着。**
       *
       * **守卫与落库都走同一套既有路径**（`applyAgentPatch` + `traders.saveAgentConfig`），
       * 所以结构性上限（杠杆/名义/保证金/持仓数）仍由代码强制，被钳制时如实回喂。
       * 这不是给模型开旁路，而是把**它本来就有的权限**接到它做决策的地方。
       */
      applyPatch: async (patch, reason) => {
        /*
         * ⚠️ **配额：同一小时内最多改 N 次，且两次之间至少隔 M 分钟。**
         *
         * ## 为什么需要它
         *
         * 这条通道是 2026-10-02 才接到决策轮的（在那之前它只在复盘轮、
         * 且受 `callsThisHour` 的小时预算约束）。决策轮的 `set_params`
         * **本来没有任何频率限制**：它在按需取数的循环里，每轮最多 3 次，
         * 每 30 分钟一轮 —— 一天理论上可以改 **144 次**。
         *
         * 复盘轮不存在这个问题：它一次审视改一次、然后**等结果**
         * （`agent_experiments` 就是为验证那次改动而记的）。
         * 决策轮如果每轮都顺手改一下，参数会**振荡** ——
         * 而"改完立刻又改"让任何改动都来不及经过一轮完整交易去验证。
         *
         * ## 它不限制"能不能改"，只限制"改得多频繁"
         *
         * 用户的原则是"模型是大脑"，所以这里**不判断改什么、也不要求理由充分**
         * （那是它自己的事）。拦的只是**频率** —— 与限流同类，
         * 属于系统的职责，而不是对判断的干预。
         *
         * 被拦时**如实回喂**（与 `clamps` 同一个理由）：不告诉它，
         * 它会以为改成了、并在下一轮基于一个错误前提继续推理。
         */
        /*
         * ⚠️ **固定策略机器人不能走这条通道**（2026-11-11 审查）。
         *
         * 工具目录对所有模式都渲染 `set_params`，而这里原来不看模式就
         * `setAgentConfig()`。`AgentRuntime.isEnabled()` 的判据之一是
         * "`agent_config_json` 非空" —— 于是固定策略机器人的模型调一次，
         * 这一列就非空，之后每个周期都用那份配置覆盖策略参数：
         * 界面仍显示固定策略、策略工坊里的修改不再生效，而且全仓库
         * 没有任何地方把这一列写回 NULL（只能手改数据库）。
         *
         * 模式在创建时固定（PATCH 拒绝改 mode），所以读启动时那份就够了。
         * 如实回喂原因 —— 不告诉它，它会以为改成了。
         */
        if (!isAiDriven(this.deps.trader.mode)) {
          return {
            applied: false,
            rejected:
              '这台机器人是固定策略模式，参数由策略工坊里的策略决定，set_params 在这里不可用 —— 请按现有参数决策。',
            clamps: [],
          };
        }
        const gate = this.paramChangeGate(traderId);
        if (gate !== null) {
          return { applied: false, rejected: gate, clamps: [] };
        }

        /*
         * ⚠️ **这里必须读 `activeConfig`，不能读 `effectiveConfig()`**
         *（2026-11-09 加结构守卫时逐处判定）。
         *
         * `applyAgentPatch()` 的结果会被 `setAgentConfig()` **持久化**。若基于
         * `effectiveConfig()`（JEV 模式下它含**瞬态**覆盖，例如
         * `circuitBreaker.maxDailyLossPercent`）来打补丁，那些临时覆盖值会被
         * 写进策略配置 —— 于是"JEV 模式今天用 30%"变成"这个机器人的策略被永久
         * 改成 30%"，切回别的模式也不会恢复。装配期读原始配置才是对的。
         */
        const current = this.activeConfig;
        const result = applyAgentPatch(current, patch);
        if (result.rejected === null) {
          /*
           * 落库走 `setAgentConfig`（AI 模式靠"这一列非空"判定），
           * 与复盘轮的 `ports.saveConfig` 是同一条路径。
           */
          traderStore.setAgentConfig(traderId, JSON.stringify(result.config));
          this.activeConfig = result.config;
          /*
           * ⚠️ **审计也要落一条** —— 否则它下一轮回看自己的历史时看不到这次调整，
           * 而"AI 调了参但历史里没有"正是复盘轮 `recordExperiment` 存在的原因。
           * 这里记进 `settings`（与账本检查同一个稳定键前缀），保证可追溯。
           */
          settings.set(
            `param_change:${traderId}:${Date.now()}`,
            JSON.stringify({ at: new Date().toISOString(), reason, patch, clamps: result.clamps }),
          );
          /* 记进频率闸门的账本 —— 只有**成功**的改动才算，被守卫拒绝的不占配额。 */
          this.noteParamChange(traderId);
          log.info(`[${this.deps.trader.name}] 决策轮里改了参数：${reason}`, {
            patch,
            clamps: result.clamps,
          });
        } else {
          log.warn(`[${this.deps.trader.name}] 决策轮里的参数改动被守卫拒绝`, {
            reason,
            patch,
            rejected: result.rejected,
          });
        }
        return {
          applied: result.rejected === null,
          rejected: result.rejected,
          clamps: result.clamps,
        };
      },
    };

    /*
     * 用量从**第一次调用**起累加。
     *
     * 用一个独立的累加器而不是直接改 `response.usage` —— 后者是模型客户端返回的
     * 对象，改它会让"这一轮的真实用量"和"最后一次调用的用量"这两个不同的东西
     * 混成一个，而账目恰恰要能分开看。
     */
    let totalLlmLatencyMs = response.latencyMs > 0 ? response.latencyMs : 0;
    let totalPrompt = response.usage.promptTokens;
    let totalCompletion = response.usage.completionTokens;
    let totalCached: number | null = response.usage.cachedTokens ?? null;
    let totalReasoning: number | null = response.usage.reasoningTokens ?? null;
    const dataRequests: string[] = [];
    const toolConversation = [...baseMessages];
    let completeHistory = promptForModel;

    /*
     * 智能托管 2.0 已通过结构化三段式 function-calling 循环（runManagedAgenticLoop）完成决策时，
     * 关闭旧版正文 XML `<tool>...</tool>` 提取通道，杜绝外部文本间接注入 `set_params`。
     */
    const allowLegacyXmlTools = !usedManagedAgenticLoop;
    for (let dataRound = 1; allowLegacyXmlTools && dataRound <= MAX_DATA_ROUNDS; dataRound += 1) {
      const calls = extractToolCalls(finalResponse.text);
      if (calls.length === 0) break;

      const outcomes = await Promise.all(calls.map((call) => runDecisionTool(call, toolDeps)));
      const summaries = outcomes.map((o) => o.summary);
      dataRequests.push(...summaries);

      this.emit(
        'info',
        `按需取数 #${dataRound}：${summaries.join('、')}（这一轮还会再问一次模型）`,
      );

      const extra =
        `你要的数据：\n\n${outcomes.map((o) => o.text).join('\n\n')}\n\n` +
        '现在给出你的最终结论 —— 输出 `<reasoning>` 与 `<decision>` 两个块。' +
        (dataRound >= MAX_DATA_ROUNDS
          ? '**取数次数已经用完，不要再写工具调用。**'
          : `还可以再要 ${MAX_DATA_ROUNDS - dataRound} 次数据，或者直接给结论。`);

      /*
       * 累加保留每一轮的模型回复与工具返回（不丢失前一轮要到的数据），
       * 且始终沿用带占位 assistant 的前缀（避免连续两条 user 消息并保持缓存前缀一致）。
       */
      toolConversation.push(
        { role: 'assistant', content: finalResponse.text },
        { role: 'user', content: extra },
      );
      completeHistory = `${completeHistory}\n\n${finalResponse.text}\n\n${extra}`;

      const followUp = this.deps.model.chat
        ? await this.deps.model.chat(toolConversation, { signal })
        : await this.deps.model.complete(systemPrompt, completeHistory, { signal });

      if (followUp.latencyMs > 0) totalLlmLatencyMs += followUp.latencyMs;
      pushTtft(followUp.ttftMs);
      totalPrompt = addNullableUsage(totalPrompt, followUp.usage.promptTokens);
      totalCompletion = addNullableUsage(totalCompletion, followUp.usage.completionTokens);
      totalCached = addNullableUsage(totalCached, followUp.usage.cachedTokens);
      totalReasoning = addNullableUsage(totalReasoning, followUp.usage.reasoningTokens);

      finalResponse = followUp;
    }

    progress.promptTokens = totalPrompt;
    progress.completionTokens = totalCompletion;
    progress.cachedTokens = totalCached;
    progress.reasoningTokens = totalReasoning;
    /*
     * 延迟：统一按「本轮所有 LLM 调用累计纯耗时」累加（含智能托管 2.0 多轮 function calling、
     * 按需取数多轮及下方执行回执追问），不混入中间交易所 K 线/行情拉取耗时；仅在桩模型返回 0 时回落端到端。
     */
    progress.aiLatencyMs = totalLlmLatencyMs > 0 ? totalLlmLatencyMs : Date.now() - startedAt;
    progress.aiTtftMs = averageTtft();
    progress.dataRequests = dataRequests;

    /*
     * ⚠️ **把最终那次回复交回去给下面的解析用。**
     *
     * 循环里每一轮的结果在 `finalResponse`；而下面 8.Parse 读的是 `response.text`。
     * 少了这一行，**要过数据的那一轮会被判成"没有 `<decision>` 块"** ——
     * 因为 `response` 还是第一轮那条只带 `<tool>` 的回复。
     * （实测：这条路径第一次跑就踩了，用例当场抓到。）
     */
    response = finalResponse;

    /* --- 8. Parse -------------------------------------------------------- */
    state.phase = 'parse';
    /*
     * ⚠️ **没有 `<decision>` 块 = 这一轮失败，不能往下走。**
     *
     * `parseDecisionResponse` 找不到 `<decision>` 时会**逐步放宽**：先试围栏代码块、
     * 再试"整段回复里第一个括号配平的区域"。那是为诊断路径设计的宽容（健康检查要能
     * 回答"模型到底吐了什么"），但**交易路径用它会出事**：
     *
     *   · 模型在 `<reasoning>` 里写一个示例或假设性的 JSON（很常见），而响应又被
     *     输出长度截断、没写出真正的 `<decision>` —— 那段散文里的 JSON 会被当成
     *     真实提案送进风控。而系统提示词自己就带着**两份字段完整、confidence 82/78
     *     的范例**，只要方向恰好成立，**它可能真的开出一笔仓**。
     *   · 兜底只试**第一个**配平区域。推理里先出现 `RSI[14]` 这种方括号时，
     *     它会返回 `[14]` 并放弃继续找后面真正的决策数组。
     *
     * 判据函数 `hasDecisionBlock()` 早就写好了，但**只有健康检查用它** ——
     * 交易路径一次都没用。同一个失败在诊断里被判失败、在交易里被判成功，
     * 这本身就是信号：**该信的是那个更严的判据。**
     *
     * 抛错而不是"当作 0 条决策"：后者会让这一轮记成 `success`、把
     * `consecutiveFailures` 清零，**安全模式因此永远不触发**（而健康检查那边
     * 判它是失败）。截断是模型失败的一种，就该按失败计数。
     */
    if (!hasDecisionBlock(response.text)) {
      /*
       * ⚠️ **先重试一次，再判失败。**
       *
       * 实测两次截断（`#104`、`#119`）的 `completionTokens` **都正好是 16,384**
       * —— 那是输出上限，而其中约 15,000 是**思考**。也就是说：**思考把输出预算
       * 吃光，正文一个字都没写出来。**
       *
       * 原来的处理是直接抛错、这一轮跳过。而实测两次都发生在**轮次稀少的时段**
       * （45 分钟一轮），等于白等一整轮。**而重试一次的成本远低于等 45 分钟**：
       * 这类截断是**一次性**的（换一次生成通常就正常了），不是模型"不会做"。
       *
       * ## 重试时说什么
       *
       * 一句**具体的**要求，而不是"再试一次"：明确告诉它**上一条没有产出结论**、
       * 以及**这次要直接给**。与工具回执那段用的是同一个手法 ——
       * 把"哪里不对"说清楚，比说"请重试"有用得多。
       *
       * ## 第二次仍然失败才按失败计数
       *
       * 截断是模型失败的一种，**必须按失败计数**（否则安全模式永远不触发）。
       * 所以这里只是"多给一次机会"，不是"把失败藏起来"：两次都没有 `<decision>`
       * 就照旧抛错。用量两次都累加 —— 那两笔钱都花了。
       */
      /*
       * ⚠️ **两种失败要模型做的事不一样，提示词与预算也必须分开。**
       *
       * 判断本身收在 `emptyContentRetryPlan()` 里（纯函数，可单测）：
       * · 正文**完全为空** → 预算被思维链吃光 → 换 `EMPTY_CONTENT_RETRY_PROMPT`
       *   （不写思维链、不复述材料、立刻给决策块）**并且放大输出预算**；
       * · 有内容、只是没写到 `<decision>` → 沿用原来那句、**逐字节不变、不动预算**。
       */
      const plan = emptyContentRetryPlan({
        text: response.text,
        outputBudgetTokens: this.deps.model.outputBudgetTokens,
      });
      const retryPrompt = plan.retryPrompt;
      const retryBudget = plan.maxTokens;
      /* 空正文时把"预算从多少加到多少"如实说出来 —— 那是这一轮为什么失败的排障入口。 */
      if (plan.firstTextEmpty) this.emit('warn', plan.note);
      /* 只在真的算得出来时才覆盖；`undefined` 表示"不传这个字段"（行为不变）。 */
      const retryOptions: { signal?: AbortSignal; maxTokens?: number } =
        retryBudget === undefined ? { signal } : { signal, maxTokens: retryBudget };

      let retry: typeof response;
      try {
        retry = this.deps.model.chat
          ? await this.deps.model.chat(
              [
                { role: 'system', content: systemPrompt },
                ...(stablePrompt.length > 0
                  ? [
                      { role: 'user' as const, content: stablePrompt },
                      { role: 'assistant' as const, content: '（已读取当前状态与历史。）' },
                    ]
                  : []),
                { role: 'user', content: volatilePrompt },
                { role: 'assistant', content: response.text || '（上一条回复为空。）' },
                { role: 'user', content: retryPrompt },
              ],
              retryOptions,
            )
          : await this.deps.model.complete(
              systemPrompt,
              `${userPrompt}\n\n${retryPrompt}`,
              retryOptions,
            );
      } catch (error) {
        log.warn(`[${this.deps.trader.name}] 截断后的重试调用失败：${(error as Error).message}`);
        retry = response;
      }

      /* 重试的用量照常累加 —— 不管它成不成功，那笔钱都花了。 */
      totalPrompt = (totalPrompt ?? 0) + (retry.usage.promptTokens ?? 0);
      totalCompletion = (totalCompletion ?? 0) + (retry.usage.completionTokens ?? 0);
      totalCached = (totalCached ?? 0) + (retry.usage.cachedTokens ?? 0);
      totalReasoning = (totalReasoning ?? 0) + (retry.usage.reasoningTokens ?? 0);

      /* 保留第一次那份用于诊断 —— 第二次也失败时它的长度是判断依据。 */
      const firstText = response.text;
      response = retry;

      if (hasDecisionBlock(response.text)) {
        log.info(
          `[${this.deps.trader.name}] 第一次回复没有 <decision> 块（输出被截断），重试后拿到了结论。`,
        );
        this.emit('warn', '模型这一轮第一次回复被截断，已自动重试并拿到结论。');
      } else {
        /*
         * 第二次仍然没有 —— 照旧抛错，而且**把两次的长度一起报出来**：
         * 那是判断"是不是该去调大输出上限"的唯一依据。
         */
        throw new Error(
          '这一轮模型的输出被截断了，没有形成任何交易决策（重试一次仍然如此）—— 已安全跳过。' +
            `持仓与已经挂出的委托不受影响。两次输出分别 ${firstText.length} 与 ${response.text.length} 字符；` +
            '反复出现请把该模型的「最大输出 Token」调大。',
        );
      }
    }
    /*
     * M1.2（2026-11-24）：智能托管在按需取数轮主动拉取了 K 线的池外标的，
     * 经过交易所合约存在性 + 非稳定币 + 24h 成交额流动性门槛三重校验后，
     * 热加入本周期 `snapshots` / `snapshotBySymbol` / `candidateSymbols`，
     * 使其既能通过解析器候选池检查，又能走完整 `RiskEngine` 硬风控审查。
     */
    if (this.deps.trader.mode === 'ai_managed' && klineInspectedSymbols.size > 0) {
      const MAX_HOT_ADD = 5;
      const outOfPool = [...klineInspectedSymbols]
        .filter((sym) => !snapshotBySymbol.has(sym))
        .slice(0, MAX_HOT_ADD);
      const hotAdded: MarketSnapshot[] = [];
      let btcReturn1hPct: number | null = null;
      let btcReturn4hPct: number | null = null;
      if (outOfPool.length > 0) {
        const btcK15 = await this.deps.marketData
          .getKlines('BTCUSDT', '15m', 20)
          .catch(() => snapshotBySymbol.get('BTCUSDT')?.primary.klines ?? []);
        btcReturn1hPct = btcK15.length > 0 ? computeReturnPct(btcK15, 4) : null;
        if (btcK15.length >= 17) {
          btcReturn4hPct = computeReturnPct(btcK15, 16);
        } else {
          const btcK4h = await this.deps.marketData.getKlines('BTCUSDT', '4h', 5).catch(() => []);
          btcReturn4hPct = btcK4h.length > 0 ? computeReturnPct(btcK4h, 1) : null;
        }
        if ((btcReturn1hPct === null || btcReturn4hPct === null) && managedRadar?.btcBenchmarkLine) {
          const m1h = /\b1h\s+([+-]?\d+(?:\.\d+)?)%/.exec(managedRadar.btcBenchmarkLine);
          const m4h = /\b4h\s+([+-]?\d+(?:\.\d+)?)%/.exec(managedRadar.btcBenchmarkLine);
          if (btcReturn1hPct === null && m1h) btcReturn1hPct = Number(m1h[1]);
          if (btcReturn4hPct === null && m4h) btcReturn4hPct = Number(m4h[1]);
        }
      }
      for (const sym of outOfPool) {
        if (!this.deps.registry.get(sym)) continue;
        if (config.coinSource.excludeStablecoins && isStableBaseAsset(sym)) continue;
        if (isNonCryptoAsset(sym)) continue;
        const snap = await this.deps.marketData
          .buildSnapshot(sym, config.indicators, ['ai_discovered'])
          .catch(() => null);
        if (!snap) continue;
        const minVol = CORE_MAJOR_SYMBOL_SET.has(sym) ? 0 : ALT_SCAN_MIN_QUOTE_VOLUME_24H;
        if (minVol > 0 && snap.quoteVolume24h < minVol) {
          this.emit(
            'info',
            `AI 自选标的 ${sym} 的 24h 成交额 $${(snap.quoteVolume24h / 1e6).toFixed(1)}M 低于门槛 $${(minVol / 1e6).toFixed(0)}M，未加入本轮可执行池。`,
          );
          continue;
        }
        // P0-1 防绕过护栏：热加池外标的必须同步核验 OI ≥ $8M（非主流）并计算完整 AI500 评分写入 lastManagedRadarBySymbol，
        // 严防无原型/贴墙/薄盘标的借 get_klines 逃脱止血 B / Switch B / 呼吸空间硬门禁。
        const oiUsd =
          snap.derivatives.openInterestUsd !== null && snap.derivatives.openInterestUsd > 0
            ? snap.derivatives.openInterestUsd
            : snap.derivatives.openInterest !== null &&
                snap.derivatives.openInterest > 0 &&
                snap.price > 0
              ? snap.derivatives.openInterest * snap.price
              : null;
        const minOi = CORE_MAJOR_SYMBOL_SET.has(sym) ? 0 : ALT_SCAN_MIN_OI_USD;
        if (minOi > 0 && oiUsd !== null && oiUsd < minOi) {
          this.emit(
            'info',
            `AI 自选标的 ${sym} 的 OI $${(oiUsd / 1e6).toFixed(1)}M 低于门槛 $${(minOi / 1e6).toFixed(0)}M，未加入本轮可执行池。`,
          );
          continue;
        }
        const [k15Hot, k4hHot, flowHotRaw] = await Promise.all([
          this.deps.marketData.getKlines(sym, '15m', 96).catch(() => snap.primary.klines),
          this.deps.marketData.getKlines(sym, '4h', 60).catch(() => []),
          managedRadar?.derivativesFlowBySymbol?.get(sym) !== undefined
            ? Promise.resolve(managedRadar.derivativesFlowBySymbol.get(sym) ?? null)
            : getSharedDerivativesFlow()
                .getSymbolFlow(sym, Date.now(), { skipRest: true })
                .catch(() => null),
        ]);
        if (k15Hot.length >= 20 && snap.price > 0) {
          const vpHot = computeVolumeProfile(k15Hot, snap.price);
          const hotScored = scoreAi500WithVolumeProfile(
            {
              symbol: sym,
              price: snap.price,
              quoteVolume24h: snap.quoteVolume24h,
              changePercent24h: snap.priceChangePercent24h,
              fundingRate: snap.derivatives.fundingRate,
              klines15m: k15Hot,
              klines4h: k4hHot,
              openInterestUsd: oiUsd,
              oiChange1hPct: snap.derivatives.openInterestChangePercent['1h'] ?? null,
              oiChange4hPct: snap.derivatives.openInterestChangePercent['4h'] ?? null,
              btcReturn1hPct,
              btcReturn4hPct,
              derivativesFlow: toAi500DerivativesFlow(flowHotRaw),
              btcRegime: managedRadar?.btcMacroRegime?.regime ?? null,
              volumeProfile: vpHot,
            },
            managedCalibration ?? {},
          );
          this.lastManagedRadarBySymbol.set(sym, {
            score: hotScored.score,
            tier: hotScored.tier,
            bias: hotScored.bias,
            dimensions: hotScored.dimensions,
            oiUsd: hotScored.metrics.openInterestUsd,
            takerBuyRatio1h: hotScored.metrics.takerBuyRatio1h,
            archetype: hotScored.archetype,
            archetypeScore: hotScored.archetypeScore,
            headroomToWallAtr: hotScored.headroomToWallAtr ?? null,
            wallBlocked: hotScored.wallBlocked ?? false,
            qualified: hotScored.qualified ?? false,
            atr15mPct: Number.isFinite(hotScored.metrics.atr15mPct) ? hotScored.metrics.atr15mPct : null,
            poc: typeof vpHot?.poc === 'number' && Number.isFinite(vpHot.poc) ? vpHot.poc : null,
            change4hPct: Number.isFinite(hotScored.metrics.change4hPct) ? hotScored.metrics.change4hPct : null,
            change24hPct: Number.isFinite(hotScored.metrics.change24hPct) ? hotScored.metrics.change24hPct : null,
            distEma20Atr: Number.isFinite(hotScored.metrics.distEma20Atr) ? hotScored.metrics.distEma20Atr : null,
            fundingRate:
              snap.derivatives.fundingRate !== null && Number.isFinite(snap.derivatives.fundingRate)
                ? snap.derivatives.fundingRate
                : null,
          });
          if (Number.isFinite(hotScored.metrics.atr15mPct) && hotScored.metrics.atr15mPct > 0) {
            touchAtr15mCache(this.lastAtr15mBySymbol, sym, hotScored.metrics.atr15mPct);
          }
        }
        snapshots.push(snap);
        snapshotBySymbol.set(snap.symbol, snap);
        hotAdded.push(snap);
      }
      if (hotAdded.length > 0) {
        this.annotateTradability(hotAdded, account.equity);
        progress.candidateSymbols = snapshots.map((s) => s.symbol);
        this.emit(
          'info',
          `AI 自选标的已热加入本轮可执行池（通过合约与流动性校验）：${hotAdded.map((s) => s.symbol).join('、')}`,
        );
      }
    }

    const openPositionMap = new Map<string, 'long' | 'short'>(
      localPositions.map((p) => [p.symbol, p.side as 'long' | 'short']),
    );
    const parsed = parseDecisionResponse(response.text, {
      candidateSymbols: new Set(snapshots.map((s) => s.symbol)),
      openPositions: openPositionMap,
      allowUnlistedCloses: true,
      /*
       * ⚠️ **挂单的标的也要豁免"必须在候选池里"那条。**
       *
       * 一条挂单最需要被撤的时候，往往正是它**掉出候选池**的时候 ——
       * 那意味着这一轮它不再是个机会，而当初挂它的理由也就不成立了。
       * 不传这个的话：标的掉出候选池 → 撤不掉 → 它一直占着持仓名额。
       */
      pendingSymbols: new Set(positionStore.pending(traderId).map((p) => p.symbol)),
    });

    progress.cotTrace = parsed.cotTrace;
    progress.decisions = parsed.decisions;
    progress.rawResponse = parsed.rawResponse;

    /*
     * ⚠️ **模型自己要求的"下次什么时候再看盘"**（`next_check_in_minutes`）。
     *
     * 用户 2026-10-02：「不是系统喂给 AI 什么，AI 就只能定时定点的去做…
     * 会像真人一样，**决定何时做什么事情**。」
     *
     * 赋值而不是 `??=`：`undefined`（它这轮没提）必须**覆盖**掉上一轮的值。
     * 边界钳制在 `nextCycleDelayMs` 里做，这里只如实转交。
     */
    this.requestedNextCheckMinutes = parsed.nextCheckInMinutes;
    if (parsed.nextCheckInMinutes !== undefined) {
      /* 不在这里报"配置周期"是多少 —— 那一行会在 `scheduleNextCycle` 里重新读库，
         这里拿到的可能是启动时的旧值，写进日志就是一条不准确的事实。 */
      log.info(
        `[${this.deps.trader.name}] 模型要求 ${parsed.nextCheckInMinutes} 分钟后再看盘。`,
      );
    }

    const executionLog: ExecutionLogEntry[] = parsed.rejected.map((r) => ({
      action: r.action,
      symbol: r.symbol,
      status: 'rejected' as const,
      detail: r.reason,
    }));
    // 同一个数组对象：下面每 push 一条，进度对象里也是最新的（step 10 的失败条目同理）。
    progress.executionLog = executionLog;

    /*
     * ⚠️ **"模型主动去要了数据"必须落进审计日志 —— 否则它翻历史查不到。**
     *
     * 用户 2026-10-02：「我打开网页，就能方便快捷**看到模型在做什么**」。
     *
     * 而"它动手去挖数据"是**最直接的"它在主动工作"的证据**：在此之前这条信息
     * 只走 `this.emit('info', …)`（实时事件流）—— 页面刷新之后就没了，
     * 历史里一条都查不到。于是操作员无法分辨这两种轮次：
     *
     *   · "它只是把系统喂的 20 个候选看了一遍"（被动）；
     *   · "它自己决定去拉 XRP 的 15m 与 1h"（主动）。
     *
     * 而这两种轮次正是用户那条判断的分界线（「系统喂给 AI 什么，AI 就只能
     * 定时定点的去做…这不是智能」）。所以它值得一个稳定的审计条目。
     *
     * `status: 'data'` 而不是 `'ok'`：`'ok'` 会被执行摘要算成"开仓 N"，
     * 而取数是**纯读取** —— 记成开仓会让界面出现一个不存在的仓位。
     */
    for (const request of dataRequests) {
      executionLog.push({
        action: 'wait',
        symbol: '-',
        status: 'data',
        detail: `模型主动取数：${request}`,
      });
    }
    if (managedStageTrace.length > 0) {
      executionLog.push({
        action: 'wait',
        symbol: '-',
        status: 'data',
        detail: `三段式决策轨迹：${managedStageTrace.join(' → ')}`,
        ...(managedStageSteps.length > 0 ? { stageSteps: managedStageSteps } : {}),
      });
    }

    /*
     * ⚠️ **"它自己定了下次什么时候看盘"必须让操作员看得见。**
     *
     * 用户 2026-10-02 的两条要求是连在一起的：
     *
     *   「会像真人一样，**决定何时做什么事情**」（能力）
     *   「我打开网页，就能方便快捷看到模型在做什么」（可见性）
     *
     * 这条新能力如果只写进服务器日志，操作员根本无从判断"它到底有没有在用这个自由" ——
     * 而那正是用户抱怨过的情况：**"要我去点开看大段的思考过程"**。
     *
     * ## 为什么走 `emit` 而不是 `executionLog`
     *
     * 我第一版是往 `executionLog` 里 push 一条 `{status:'ok'}` 的 —— **那是错的**：
     * `summarizeExecution` 把 `ok` 算作"开仓 N"，于是界面上会显示"开仓 1"
     * 而实际上一笔单都没下。那正是这个项目反复在消灭的那类矛盾：
     * **一个字段说"做成了"，另一个字段说"什么都没有"。**
     *
     * `emit('info', …)` 是**事件流**（界面实时日志），与执行结果完全解耦 ——
     * 同一轮里"按需取数"那条通知走的就是这条路。
     */
    if (parsed.nextCheckInMinutes !== undefined) {
      const latestTraderRow = traderStore.get(traderId);
      const currentMode = latestTraderRow?.mode ?? this.deps.trader.mode;
      const configuredInterval =
        latestTraderRow?.cycleIntervalMinutes ?? this.deps.trader.cycleIntervalMinutes;
      const clamped = clampNextCheckMinutes(
        parsed.nextCheckInMinutes,
        nextCheckBoundsForMode(currentMode),
      );
      this.emit(
        'info',
        `它自己定了下一轮的观察时间：${parsed.nextCheckInMinutes} 分钟后` +
          (clamped !== parsed.nextCheckInMinutes ? `（已钳到 ${clamped} 分钟）` : '') +
          (clamped === configuredInterval ? '（与常规周期一致）。' : ' —— 没有等配置的周期。'),
      );
    }

    /* --- 9. Hard risk review + 10. Execute (single authoritative lock) ---- */
    state.phase = 'risk';
    const orderedDecisions = sortDecisions(parsed.decisions);

    let entriesTaken = 0;
    let exitsTaken = closedByGuard;
    let limitSubmissions = 0;
    let cancelsTaken = 0;
    let cooldownBlocked = 0;
    let riskRejectedCount = 0;
    const modeBlocked = this.positionModeBlocked;
    const failedCancelPending = new Set<string>();
    let accountForFollowUp = {
      equity: account.equity,
      availableBalance: account.availableBalance,
      marginUsed: account.marginUsed,
    };
    let guardForFollowUp: ManagedEntryGuardContext | undefined;

    await this.withExchangeWriteLock(async () => {
      /*
       * P0-1：Step 7 等待 LLM（1–35+ 分钟）期间已释放写锁，`applyBreakevenGuard` /
       * `applyExchangeFill` 可能已改写仓位、止损或把挂单转正。
       * 因此必须在写锁内刷新权威账户、本地/交易所持仓与挂单，再做风控审查并立即执行，
       * 杜绝持 Step 1/5 过期快照放行重复开仓或用旧 SL 倒松止损。
       */
      const freshAccount = await this.deps.broker.getAccountState().catch(() => account);
      const freshLivePositions = await this.effectivePositions().catch(() => livePositions);
      const freshLocalPositions = positionStore.open(traderId);
      const freshPendingRows = positionStore.pending(traderId);
      const freshEntriesLastHour = tradeEvents.entriesThisHour(traderId);
      const freshDailyRealizedPnl = tradeStore.realizedPnlToday(traderId);
      const freshHighWater = await this.resolveCircuitBreakerHighWater(config, freshAccount);
      const freshBreaker = checkCircuitBreakers(config, freshAccount.equity, {
        dailyRealizedPnl: freshDailyRealizedPnl,
        highWaterEquity: freshHighWater,
      });
      this.lastBreakerInput = { equity: freshAccount.equity, highWater: freshHighWater };
      accountForFollowUp = {
        equity: freshAccount.equity,
        availableBalance: freshAccount.availableBalance,
        marginUsed: freshAccount.marginUsed,
      };

      const otherTraderOpenSymbols = this.otherTraderOpenSymbolsOnAccount();
      const gatedDecisions: Decision[] = [];
      for (const decision of orderedDecisions) {
        if (isOpenAction(decision.action)) {
          const normSym = normalizeSymbol(decision.symbol);
          if (otherTraderOpenSymbols.has(normSym)) {
            riskRejectedCount += 1;
            executionLog.push({
              action: decision.action,
              symbol: normSym,
              status: 'rejected',
              detail: `同账户其它机器人已持有或挂单 ${normSym}，单向持仓模式下禁止共享同一标的开仓。`,
            });
            continue;
          }
          const cdMinutes = this.activeCooldownMinutes(decision.symbol, config);
          if (cdMinutes !== null) {
            cooldownBlocked += 1;
            const cdLabel =
              cdMinutes < config.throttle.reentryCooldownMinutes ? '盈利出场再入冷却' : '再入冷却';
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: `该标的处于${cdLabel}期（平仓后 ${cdMinutes} 分钟内不可再入场）。`,
            });
            continue;
          }
        }
        gatedDecisions.push(decision);
      }

      const wideTrailFloorBySymbol = this.computeManagedWideTrailFloors(
        traderId,
        config,
        freshLocalPositions,
        snapshotBySymbol,
      );

      const sameSideCorrelationBySymbol = new Map<string, { long?: number; short?: number }>();
      if (usesManagedRadar(this.deps.trader.mode) && freshLocalPositions.length > 0 && managedRadar?.dossiers) {
        const klines15mBySym = new Map<string, readonly Kline[]>();
        for (const d of managedRadar.dossiers) {
          if (d.klines['15m'].length >= 13) klines15mBySym.set(d.symbol, d.klines['15m']);
        }
        for (const d of managedRadar.dossiers) {
          if (d.isHeld) continue;
          const candKlines = klines15mBySym.get(d.symbol);
          if (!candKlines) continue;
          let maxLong: number | undefined;
          let maxShort: number | undefined;
          for (const pos of freshLocalPositions) {
            if (pos.symbol === d.symbol) continue;
            const posKlines = klines15mBySym.get(pos.symbol);
            if (!posKlines) continue;
            const corr = computeTrailingReturnCorrelation(candKlines, posKlines);
            if (corr === null) continue;
            if (pos.side === 'long') {
              maxLong = maxLong === undefined ? corr : Math.max(maxLong, corr);
            } else {
              maxShort = maxShort === undefined ? corr : Math.max(maxShort, corr);
            }
          }
          if (maxLong !== undefined || maxShort !== undefined) {
            sameSideCorrelationBySymbol.set(d.symbol, {
              ...(maxLong !== undefined ? { long: maxLong } : {}),
              ...(maxShort !== undefined ? { short: maxShort } : {}),
            });
          }
        }
      }

      const btcMacro = managedRadar?.btcMacroRegime ?? null;
      const activeProfileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(config)];
      const isLowEfficiencyChop =
        activeProfileSpec.chopLowErMaxPositions < config.riskControl.maxPositions &&
        btcMacro !== null &&
        btcMacro.regime === 'range_chop' &&
        Number.isFinite(btcMacro.efficiencyRatio) &&
        btcMacro.efficiencyRatio < RANGE_CHOP_LOW_ER_THRESHOLD;

      const freshAddCountBySymbol = new Map<string, number>();
      const freshLastAddBySymbol = new Map<string, { price: number; atMs: number }>();
      if (usesManagedRadar(this.deps.trader.mode) && freshLocalPositions.length > 0) {
        let earliestFreshOpen: string | null = null;
        const freshOpenedBySym = new Map<string, string>();
        for (const p of freshLocalPositions) {
          freshOpenedBySym.set(p.symbol, p.opened_at);
          if (earliestFreshOpen === null || p.opened_at < earliestFreshOpen) {
            earliestFreshOpen = p.opened_at;
          }
        }
        if (earliestFreshOpen) {
          for (const s of orderStore.listScaleIns(traderId, earliestFreshOpen)) {
            const posOpened = freshOpenedBySym.get(s.symbol);
            if (posOpened && s.createdAt >= posOpened) {
              freshAddCountBySymbol.set(s.symbol, (freshAddCountBySymbol.get(s.symbol) ?? 0) + 1);
              if (!freshLastAddBySymbol.has(s.symbol)) {
                const atMs = Date.parse(s.createdAt);
                if (Number.isFinite(atMs) && atMs > 0 && s.price > 0) {
                  freshLastAddBySymbol.set(s.symbol, { price: s.price, atMs });
                }
              }
            }
          }
        }
      }

      const managedGuard: ManagedEntryGuardContext | undefined =
        usesManagedRadar(this.deps.trader.mode)
          ? {
              radarBySymbol: this.lastManagedRadarBySymbol,
              atr15mBySymbol: this.lastAtr15mBySymbol,
              ...(wideTrailFloorBySymbol.size > 0 ? { wideTrailFloorBySymbol } : {}),
              ...(freshAddCountBySymbol.size > 0 ? { addCountBySymbol: freshAddCountBySymbol } : {}),
              ...(freshLastAddBySymbol.size > 0 ? { lastAddBySymbol: freshLastAddBySymbol } : {}),
              strongThreshold: managedCalibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold,
              noteTriggeredSymbols: managedNoteTriggeredSymbols,
              noteTriggeredBiasBySymbol: managedNoteBiasBySymbol,
              requireRadarEntryForOpen: this.lastManagedRadarBySymbol.size > 0,
              maxDirectionalRiskPercent:
                MANAGED_RISK_PROFILES[inferManagedRiskProfile(config)].maxDirectionalRiskPercent,
              ...(managedDynamicThrottle && managedDynamicThrottle.scale < 0.999
                ? {
                    dynamicRiskScale: managedDynamicThrottle.scale,
                    dynamicRiskLabel: `${managedDynamicThrottle.regime === 'defense' ? '深度防御' : '震荡警戒'} ${Math.round(managedDynamicThrottle.scale * 100)}%`,
                  }
                : {}),
              ...(btcMacro
                ? {
                    macroTrendDirection: btcMacro.trendDirection,
                    macroRegimeLabel: btcMacro.summary,
                    blockCounterMacroRegime: true,
                    ...(isLowEfficiencyChop
                      ? {
                          effectiveMaxPositions: activeProfileSpec.chopLowErMaxPositions,
                          chopRegimeLabel: `BTC 4h 低效震荡 (ER=${btcMacro.efficiencyRatio.toFixed(2)}<${RANGE_CHOP_LOW_ER_THRESHOLD})`,
                        }
                      : {}),
                  }
                : {}),
              ...(managedRadar?.marketRegimeV2
                ? {
                    marketRegimeV2: managedRadar.marketRegimeV2.regime,
                    marketRegimeV2RiskScale: managedRadar.marketRegimeV2.riskScale,
                    marketRegimeV2Label: managedRadar.marketRegimeV2.summary,
                  }
                : {}),
              ...(sameSideCorrelationBySymbol.size > 0 ? { sameSideCorrelationBySymbol } : {}),
              ...(managedDirectionCooldown.long || managedDirectionCooldown.short
                ? { directionCooldown: managedDirectionCooldown }
                : {}),
              pendingExposures: freshPendingRows.map((p) => ({
                symbol: p.symbol,
                side: p.side === 'long' ? ('long' as const) : ('short' as const),
                entryPrice: p.entry_price,
                stopLoss: p.stop_loss,
                quantity: p.quantity,
              })),
            }
          : undefined;
      guardForFollowUp = managedGuard;

      const verdict = this.risk.review(gatedDecisions, {
        config,
        account: {
          equity: freshAccount.equity,
          availableBalance: freshAccount.availableBalance,
          marginUsed: freshAccount.marginUsed,
          positionCount: freshLivePositions.length + freshPendingRows.length,
        },
        positions: new Map(
          freshLocalPositions.map((p) => [p.symbol, this.toPositionView(p, snapshotBySymbol)]),
        ),
        pendingSymbols: new Set(freshPendingRows.map((p) => p.symbol)),
        pendingMarginBySymbol: new Map(
          freshPendingRows.map((p) => {
            const margin =
              Number.isFinite(p.margin_used) && p.margin_used > 0
                ? p.margin_used
                : p.leverage > 0
                  ? (p.entry_price * p.quantity) / p.leverage
                  : 0;
            return [p.symbol, Math.max(0, margin)] as const;
          }),
        ),
        snapshots: snapshotBySymbol,
        minNotionalOf: (symbol) => this.deps.registry.minNotional(symbol),
        quantityFor: (symbol, notionalUsd, price) =>
          this.deps.registry.notionalToQuantity(symbol, notionalUsd, price),
        quantityUpFor: (symbol, quantity) => this.deps.registry.roundQuantityUp(symbol, quantity),
        tickSizeOf: (symbol) => this.deps.registry.get(symbol)?.tickSize ?? null,
        entriesThisCycle: 0,
        entriesLastHour: freshEntriesLastHour,
        roundTripFeeRate:
          memory.performance.roundTripFeeRate ?? config.riskControl.fallbackRoundTripFeeRate,
        minRiskBudgetRatio: usesManagedRadar(this.deps.trader.mode) ? 0.35 : 0.5,
        managedGuard,
        exchangeMaxLeverageOf: (symbol) => this.leverageCapCache.get(symbol) ?? null,
      });

      riskRejectedCount += verdict.rejected.length;
      for (const rejection of verdict.rejected) {
        const detail =
          rejection.decision.action === 'reduce_position'
            ? `${rejection.reason}（本次减仓未执行，当前持仓数量 100% 未变。）`
            : rejection.reason;
        if (rejection.decision.action === 'reduce_position') {
          this.emit('warn', `[减仓未执行] ${rejection.decision.symbol}：${detail}`);
        }
        executionLog.push({
          action: rejection.decision.action,
          symbol: rejection.decision.symbol,
          status: 'rejected',
          detail,
        });
      }

      const adjustmentsByDecision = new Map<string, string[]>();
      for (const approved of verdict.approved) {
        if (approved.adjustments.length > 0) {
          adjustmentsByDecision.set(`${approved.action}:${approved.symbol}`, approved.adjustments);
        }
      }
      if (adjustmentsByDecision.size > 0) {
        progress.decisions = parsed.decisions.map((d) => {
          const adjustments = adjustmentsByDecision.get(`${d.action}:${d.symbol}`);
          return adjustments ? { ...d, adjustments } : d;
        });
      }

      /* --- 10. Execute --------------------------------------------------- */
      state.phase = 'execute';

      for (const decision of verdict.approved) {
        if (this.cycleStartedAfterStopRequest) {
          progress.executionLog.push({
            action: decision.action,
            symbol: decision.symbol,
            status: 'skipped',
            detail:
              '操作员已请求停止 —— 这一轮是在停止之后开始的，不执行任何下单' +
              '（停止前已在跑的那一轮会各自把保护单挂完）。',
          });
          continue;
        }

        if (modeBlocked !== null) {
          progress.executionLog.push({
            action: decision.action,
            symbol: decision.symbol,
            status: 'rejected',
            detail:
              `${modeBlocked}本轮没有任何下单 —— 在双向持仓模式下，` +
              '开仓、平仓与保护单都会因为 positionSide 不匹配而被交易所拒绝（-4061）。' +
              '请到交易所端把持仓模式改回「单向持仓」，机器人会在下一次检查时自动恢复。',
          });
          continue;
        }

        if (decision.action === 'hold' || decision.action === 'wait' || isSkipAction(decision.action)) {
          continue;
        }

        if (
          !isOpenAction(decision.action) &&
          !isCloseAction(decision.action) &&
          !isAdjustAction(decision.action) &&
          !isResizeAction(decision.action) &&
          !isCancelPendingAction(decision.action) &&
          !isSkipAction(decision.action)
        ) {
          executionLog.push({
            action: decision.action,
            symbol: decision.symbol,
            status: 'failed',
            detail: `不认识的决策动作「${decision.action}」—— 已拒绝执行。`,
          });
          continue;
        }

        const isRiskIncreasing = (action: DecisionAction): boolean =>
          isOpenAction(action) || action === 'add_to_position';

        if (isRiskIncreasing(decision.action)) {
          if (freshBreaker.blocked) {
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: freshBreaker.reason,
            });
            continue;
          }
          if (this.status === 'safe_mode') {
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: '当前处于安全模式，在模型恢复正常之前禁止开新仓与加仓。',
            });
            continue;
          }
        }

        if (isOpenAction(decision.action)) {
          const cdMinutes = this.activeCooldownMinutes(decision.symbol, config);
          if (cdMinutes !== null) {
            cooldownBlocked += 1;
            const cdLabel =
              cdMinutes < config.throttle.reentryCooldownMinutes ? '盈利出场再入冷却' : '再入冷却';
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: `该标的处于${cdLabel}期（平仓后 ${cdMinutes} 分钟内不可再入场）。`,
            });
            continue;
          }
        }

        try {
          if (isCancelPendingAction(decision.action)) {
            const outcome = await this.executeCancelPending(decision);
            executionLog.push(outcome);
            if (outcome.status === 'ok') cancelsTaken += 1;
            else failedCancelPending.add(decision.symbol);
          } else if (isCloseAction(decision.action)) {
            const outcome = await this.executeClose(decision, 'model_decision');
            executionLog.push(outcome);
            if (outcome.status === 'ok') exitsTaken += 1;
          } else if (isAdjustAction(decision.action)) {
            const outcome = await this.executeAdjust(decision);
            executionLog.push(outcome);
          } else if (decision.action === 'add_to_position') {
            const outcome = await this.executeAdd(decision);
            executionLog.push(outcome);
            if (outcome.status === 'ok') {
              entriesTaken += 1;
              const pendingUpd = deferredThesisUpdates.get(decision.symbol);
              if (pendingUpd) {
                try {
                  applyPendingThesisUpdate(pendingUpd);
                } catch {
                  /* 论点同步异常不阻断交易主流程 */
                }
                deferredThesisUpdates.delete(decision.symbol);
              }
            }
          } else if (decision.action === 'reduce_position') {
            const outcome = await this.executeReduce(decision);
            executionLog.push(outcome);
            if (outcome.status === 'ok') {
              const pendingUpd = deferredThesisUpdates.get(decision.symbol);
              if (pendingUpd) {
                /* 全平式减仓后仓位与论点已结清，不可再回写新论点产生僵尸 active 行。 */
                const stillOpen = positionStore.getOpenBySymbol(traderId, decision.symbol);
                if (stillOpen) {
                  try {
                    applyPendingThesisUpdate(pendingUpd);
                  } catch {
                    /* 论点同步异常不阻断交易主流程 */
                  }
                }
                deferredThesisUpdates.delete(decision.symbol);
              }
            }
          } else {
            if (failedCancelPending.has(decision.symbol)) {
              executionLog.push({
                action: decision.action,
                symbol: decision.symbol,
                status: 'skipped',
                detail: `同轮撤掉 ${decision.symbol} 旧挂单未成功，为防双倍敞口已跳过本次重新开仓。`,
              });
              continue;
            }
            const outcome = await this.executeOpen(
              decision,
              snapshotBySymbol.get(decision.symbol),
              freshAccount.availableBalance,
            );
            executionLog.push(outcome);
            if (outcome.status === 'ok') entriesTaken += 1;
            if (outcome.status === 'submitted') limitSubmissions += 1;
          }
        } catch (error) {
          if (isCancelPendingAction(decision.action)) {
            failedCancelPending.add(decision.symbol);
          }
          const detail = (error as Error).message;
          this.emit('error', `${decision.action} ${decision.symbol} 执行失败：${detail}`);
          executionLog.push({
            action: decision.action,
            symbol: decision.symbol,
            status: 'failed',
            detail,
          });

          if (isHedgeModeError(detail) && this.positionModeBlocked === null) {
            this.positionModeBlocked =
              '账户当前是双向持仓模式（Hedge Mode），而本机器人只按单向持仓模式下单。';
            this.emit(
              'error',
              '账户已被改成**双向持仓模式**，这个机器人无法在这种模式下交易：' +
                '它一律发送 positionSide=BOTH，而双向模式要求 LONG/SHORT，' +
                '于是每一笔下单（包括平仓单）都会被交易所拒绝（-4061）。' +
                '**已停止下单**，请到交易所端把持仓模式改回「单向持仓」；' +
                '改回之后机器人会在下一次检查时自动恢复。',
            );
          }
        }
      }
    });

    /*
     * --- 11.5 执行回执 ----------------------------------------------------
     *
     * 把"刚才真的发生了什么"（成交价、成交量、失败原因）交回给模型，
     * 让它**在成交之后**再决定一次 —— 而这一轮只允许调保护位与撤单。
     *
     * ⚠️ **放在落库（第 11 步）之后、刷新（第 12 步）之前**：回执可能改掉保护位，
     * 而随后第 12 步的持仓快照要反映那个改动。
     */
    const followed = await this.followUpAfterExecution({
      systemPrompt,
      stablePrompt,
      volatilePrompt,
      log: executionLog,
      progress,
      ttftSamples,
      snapshots: snapshotBySymbol,
      signal,
      /*
       * ⚠️ 账户读数要传进去（外部 issue #117）：回执里的 `adjust_protection`
       * 现在**要过风控引擎**，而引擎的判据需要账户（保证金占用等）。
       * 用本轮刚读到的权威值，而不是在这里重新拉一遍。
       */
      account: accountForFollowUp,
      managedGuard: guardForFollowUp,
    }).catch((error) => {
      log.warn(`[${this.deps.trader.name}] 执行回执失败（不影响已完成的下单）：${(error as Error).message}`);
      return [] as ExecutionLogEntry[];
    });
    if (followed.length > 0) {
      executionLog.push(...followed);
      /* 回执里撤掉的单、改了的保护位都算"这一轮做过的事"，摘要要说实话。 */
      cancelsTaken += followed.filter((f) => f.action === 'cancel_pending' && f.status === 'ok').length;
    }

    /* --- 12. Refresh and snapshot ---------------------------------------- */
    /*
     * 第 12 步排在落库（第 11 步）之前，见 `runCycle()` 的说明：这样它自己抛错时
     * 也会写成一条失败记录，而不是留下一条写着"成功"的记录。它只做对账与展示
     * 快照，不下任何单。
     *
     * 阶段标记回到 `bookkeeping`：这里读到的是交易所的持仓 / 账户，抛错意味着对账
     * 失败，而不是"订单被拒"。
     */
    state.phase = 'bookkeeping';
    // 顺序硬约束（见 reconcileAgainstExchange 注释）：
    // 若限价挂单恰好在本轮 LLM 决策期间成交，必须先由 `settlePendingEntries()` 按原定止损/止盈转正，
    // 再跑 `reconcilePositions()`；否则后者会把刚成交的限价单误当成"外部手工仓位"收养并挂错 2.5% 兜底止损、丢掉止盈。
    await this.withExchangeWriteLock(async () => {
      await this.settlePendingEntries().catch((error) => {
        log.warn(`[${this.deps.trader.name}] 周期收尾待成交对账失败（不影响其余收尾）：${(error as Error).message}`);
      });
      const finalPositions = await this.effectivePositions().catch(() => livePositions);
      await this.reconcilePositions(finalPositions);

      const finalAccount = await this.deps.broker.getAccountState().catch(() => account);
      await this.recordEquity(finalAccount, finalPositions);

      eventBus.publish({
        type: 'positions',
        traderId,
        positions: positionStore
          .open(traderId)
          .map((p) => this.toPositionView(p, snapshotBySymbol)),
      });
    });

    const parts = [
      `${parsed.decisions.length} 条决策`,
      `开仓 ${entriesTaken}`,
      `平仓 ${exitsTaken}`,
    ];
    /* 挂单单独报 —— 它既不是"开仓"也不是"什么都没做"。 */
    if (limitSubmissions > 0) parts.push(`挂单 ${limitSubmissions}（等成交）`);
    /* 撤单也单独报 —— 它没有产生任何成交，不是"平仓"。 */
    if (cancelsTaken > 0) parts.push(`撤单 ${cancelsTaken}`);
    if (cooldownBlocked > 0) parts.push(`${cooldownBlocked} 条被冷却期拦截`);
    const rejectedCount = parsed.rejected.length + riskRejectedCount;
    if (rejectedCount > 0) parts.push(`${rejectedCount} 条被拒绝`);

    return parts.join('，');
  }

  /* ---------------------------------------------------------------------- */
  /*  Position reconciliation                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Reconcile local position records with the exchange.
   *
   * Positions can disappear without us ever receiving a user-data event — the
   * exchange-side stop or target fires, or the position is liquidated. If that
   * is not detected the bot believes it holds something it does not, and every
   * subsequent decision is built on a false premise.
   */
  /**
   * **结清待成交的限价入场单。**
   *
   * ## 它是「挂单」与「成交」之间唯一的连接
   *
   * `submitLimitEntry` 挂出一张限价单、留一行 `status='pending'` 就结束了 ——
   * 那时**没有任何仓位**。这个方法是另一半：拿那一行的 `entry_order_id` 去问
   * 交易所，按答案分三种处理。
   *
   * ## ⚠️ 为什么它必须排在 `reconcilePositions` **之前**
   *
   * 两者都会看到"交易所上多了一个仓位"，但**知道的东西不一样**：
   *
   *   · 这里知道**那张单是我们自己挂的**（`entry_order_id`）、以及当初打算用的
   *     止损止盈（存在那一行 pending 上）；
   *   · `reconcilePositions` 只能看到"多了一个仓位"，说不出它是怎么来的 ——
   *     它会把仓位收养进来（那是它的兜底职责），但**保护单要靠猜**。
   *
   * 先跑这里，仓位就带着它的止损止盈转正；后跑的话，`reconcilePositions`
   * 已经收养过它了，而这次转正会找不到 `pending` 行 —— 结果是那个仓位
   * **没有任何保护单，也没人知道它本该有一个**。那就是 §2.6 说的最糟状态。
   *
   * ## 三种答案
   *
   * | 交易所说 | 处理 |
   * | --- | --- |
   * | 成交了（`executedQty > 0`）| 转正 + **同一段代码里立刻挂保护单** |
   * | 撤单 / 过期 / 拒绝 | 关掉那一行 —— **它从未成为过持仓** |
   * | 还挂着 / 读不到 | 什么都不做，下一轮再问 |
   */
  private pendingEntryCtx(): PendingEntryContext {
    return {
      traderId: this.deps.trader.id,
      traderName: this.deps.trader.name,
      traderMode: this.deps.trader.mode,
      isDryRun: this.isDryRun,
      broker: this.deps.broker,
      registry: this.deps.registry,
      marketData: this.deps.marketData,
      effectiveConfig: () => this.effectiveConfig(),
      emit: (level, message) => this.emit(level, message),
      recordOrder: (input) => this.recordOrder(input),
      bindThesisOnOpen: (params) => this.bindThesisOnOpen(params),
      savePendingThesis: (params) => this.savePendingThesis(params),
      feeForOrder: (symbol, orderId) => this.feeForOrder(symbol, orderId),
      placeProtection: (input) => this.placeProtection(input),
      trySettleImmediateMakerTp: (input) => this.trySettleImmediateMakerTp(input),
      flattenAndBook: (symbol, quantity, side, traderId, fallbackPrice) =>
        this.flattenAndBook(symbol, quantity, side, traderId, fallbackPrice),
      executeOpen: (decision, snapshot, maxMarginUsd) =>
        this.executeOpen(decision, snapshot, maxMarginUsd),
      otherTraderOpenSymbolsOnAccount: () => this.otherTraderOpenSymbolsOnAccount(),
      withExchangeWriteLock: (fn) => this.withExchangeWriteLock(fn),
    };
  }

  /** 结算待成交限价挂单（委托 `pendingEntries.ts`）。 */
  private async settlePendingEntries(): Promise<void> {
    return settlePendingEntriesForTrader(this.pendingEntryCtx());
  }

  /**
   * 撤掉某个标的上、**指定类别**的全部存活保护单，返回撤掉的张数。
   *
   * ⚠️ **为什么撤"全部同类"而不是"DB 里记的那一张"、以及它为什么必须存在**，
   * 见 `replaceProtection` 顶部的说明。一句话：`positionStore` 只记得最后一次
   * 的 `stop_order_id`，上移过 N 次就留下 N-1 张**不在 DB 里、却在交易所侧
   * 仍然有效**的孤儿单。
   *
   * ⚠️ **`kinds` 是必需的，不能"全撤"。** 调用方可能只重挂止损（例如
   * `adjust_protection`），那时撤掉止盈就等于**把它永久删掉**——
   * 实测被测试当场抓住过（见 `replaceProtection` 里的说明）。
   *
   * ## 两个端点都要查
   *
   * 止损/止盈挂在币安的 **Algo** 端点（`/fapi/v1/algoOrder`），而历史上也出现过
   * 落在普通端点上的保护单（见 `STOP_TYPES` 那一段的说明）。只查一个端点会漏。
   *
   * ## 这里的失败一律吞掉
   *
   * `broker.cancelOrder` 把"已经成交/已撤销"（`-2011`）当成成功返回 `true` ——
   * 这对它是正确的语义，所以调用方拿到 `false` 通常意味着真正的网络问题。
   * **但那不该阻断接下来挂新单**：旧单多半已经不在，挂新单才是把一个无保护
   * 仓位救回来的动作。
   */
  private protectionFlowCtx(): ProtectionFlowContext {
    return {
      traderId: this.deps.trader.id,
      traderMode: this.deps.trader.mode,
      isDryRun: this.isDryRun,
      broker: this.deps.broker,
      registry: this.deps.registry,
      lastManagedRadarBySymbol: this.lastManagedRadarBySymbol,
      lastAtr15mBySymbol: this.lastAtr15mBySymbol,
      effectiveConfig: () => this.effectiveConfig(),
      emit: (level, message) => this.emit(level, message),
      emitOnChange: (key, level, message, stateKey) =>
        this.emitOnChange(key, level, message, stateKey),
      recordOrder: (input) => this.recordOrder(input),
      otherTraderOpenSymbolsOnAccount: () => this.otherTraderOpenSymbolsOnAccount(),
      effectivePositions: (symbol) => this.effectivePositions(symbol),
      feeForOrder: (symbol, orderId) => this.feeForOrder(symbol, orderId),
      settlementFeeOf: (fills, symbol) => this.settlementFeeOf(fills, symbol),
      dryRunRoundTripFee: (exitPrice, quantity) => this.dryRunRoundTripFee(exitPrice, quantity),
      entryFeeExtra: (entryFee) => this.entryFeeExtra(entryFee),
      bookClosedPosition: (local, reason, exitPrice, exitFee, closedAt, extra) =>
        this.bookClosedPosition(local, reason, exitPrice, exitFee, closedAt, extra),
      bookVanishedPosition: (local) => this.bookVanishedPosition(local),
      settleStaleOrders: (onlySymbol, options) => this.settleStaleOrders(onlySymbol, options),
      lastFillFor: (symbol, position) => this.lastFillFor(symbol, position),
      toPositionView: (row, snapshots) => this.toPositionView(row, snapshots),
    };
  }

  /** 共享账户安全撤单（委托 `protectionFlow.ts`）。 */
  private async cancelSymbolOrdersRespectingPeers(
    symbol: string,
    cancelSource: OrderCancelSource,
    onWarn: (otherTraderOwns: boolean, message: string) => void,
  ): Promise<boolean> {
    return cancelSymbolOrdersRespectingPeersForTrader(
      this.protectionFlowCtx(),
      symbol,
      cancelSource,
      onWarn,
    );
  }

  /** 分类撤销止损/止盈保护单（委托 `protectionFlow.ts`）。 */
  private async cancelAllProtection(
    symbol: string,
    kinds: { stop: boolean; target: boolean },
    throwOnError = false,
    cancelSource: OrderCancelSource = 'system_guard',
  ): Promise<number> {
    return cancelAllProtectionForTrader(
      this.protectionFlowCtx(),
      symbol,
      kinds,
      throwOnError,
      cancelSource,
    );
  }

  /**
   * 非结算资产计价的手续费**必须单独报告**，不能静默并进 USDT 口径（§2.5）。
   *
   * 触发条件是用户开了币安的 **BNB 手续费抵扣**：这时成交明细的
   * `commissionAsset` 是 `BNB`、`commission` 是 BNB 的币数量（约 0.0001 量级），
   * 与 USDT 金额（约 0.07 量级）差三个数量级。混进 `fee` 会让成本被严重低估。
   *
   * ## 为什么要发日志而不是只把它丢掉
   *
   * 「账本净额」与「交易所流水」之间会因此出现一段**方向固定的小差额**
   * （平台侧少扣了那笔 BNB 费）。不告诉操作员，他会以为那是又一个漏记 bug；
   * 而这条日志把它变成一句可解释的事实。
   */
  private reportForeignFees(
    symbol: string,
    foreign: ReadonlyArray<{ asset: string; amount: number }>,
  ): void {
    if (foreign.length === 0) return;
    const parts = foreign.map((f) => `${f.amount.toFixed(8)} ${f.asset}`).join('、');
    this.emit(
      'warn',
      `${symbol} 的成交手续费里有非结算资产计价的部分（${parts}），**未计入** USDT 口径的 fee —— ` +
        '这是币安的 BNB 手续费抵扣。它会让账本净额比交易所流水略好一点点，' +
        '对账时别把它当成漏记。',
    );
  }

  /**
   * 一组成交里**结算资产计价**的手续费合计。
   *
   * 非结算资产（BNB 抵扣）会被排除并单独报告 —— 见 `settlementCommissionOf()`。
   */
  private settlementFeeOf(fills: readonly BinanceUserTrade[], symbol: string): number {
    const { fee, foreign } = settlementCommissionOf(fills);
    this.reportForeignFees(symbol, foreign);
    return fee;
  }

  /**
   * 某张订单的**成交手续费合计**（按结算资产计价，支出为正）。
   *
   * 币安的 `GET /fapi/v1/order` 不返回佣金，只有成交明细（`userTrades`）里有，
   * 所以限价单成交后要回填 `orders.fee` 就只能从这里取。
   *
   * 匹配用 `orderIdIn()` —— 它宽容处理**历史行被 `Number()` 改写过后三位**的问题
   * （见该函数的说明）。取不到返回 0：宁可这一项缺一点，也不要让调用方抛出去
   * （它在"挂保护单"的主路径上，抛出去会留下一个没有止损的仓位）。
   */
  private async feeForOrder(symbol: string, orderId: string): Promise<number> {
    try {
      const fills = await this.deps.broker.getUserTrades(symbol, 50);
      const wanted = new Set([orderId]);
      const matched = fills.filter((fill) => orderIdIn(String(fill.orderId), wanted));
      /*
       * ⚠️ 不能直接累加 `commission`：BNB 抵扣时它是 BNB 数量，不是 USDT
       * 金额（§2.5，见 `settlementCommissionOf()`）。
       */
      return this.settlementFeeOf(matched, symbol);
    } catch {
      return 0;
    }
  }

  /**
   * 把一行待成交转成真正的持仓，**并在同一段代码里挂上保护单**。
   *
   * 这两个动作必须连着做：中间任何 `await` 抛出去，都会留下一个**没有止损的
   * 杠杆仓位**。所以保护单挂失败时走的是"立刻平仓"那条路（§2.6），
   * 而不是"下一轮再试"。
   */
  /** 将成交限价挂单转正并立即挂保护单（委托 `pendingEntries.ts`）。 */
  private async promotePendingEntry(
    row: PositionRow,
    executedQty: number,
    avgPrice: number,
  ): Promise<void> {
    return promotePendingEntryForTrader(this.pendingEntryCtx(), row, executedQty, avgPrice);
  }

  /** 基于 ATR 自适应时限撤销超时未成交限价挂单（委托 `pendingEntries.ts`；狙击模式或超时≤0跳过，交由狙击守卫 120m+TP1踏空/SL失效单口管辖）。 */
  private async expireStalePendingEntries(): Promise<number> {
    const timeoutMinutes = this.effectiveConfig().riskControl.pendingEntryTimeoutMinutes;
    if (!(timeoutMinutes > 0) || isMomentumSniper(this.deps.trader.mode)) return 0;
    return expireStalePendingEntriesForTrader(this.pendingEntryCtx());
  }

  /** 持仓对账与外部仓位收养（模拟盘早退，实盘委托 `positionReconcile.ts`，行为逐字节一致）。 */
  private async reconcilePositions(exchangePositions: ExchangePosition[]): Promise<void> {
    if (this.isDryRun) {
      await this.settleDryRunPositions();
      return;
    }

    await reconcilePositionsForTrader({
      traderId: this.deps.trader.id,
      exchangeAccountId: this.deps.trader.exchangeAccountId,
      isDryRun: this.isDryRun,
      exchangePositions,
      getFallbackStopLossPercent: () => this.effectiveConfig().riskControl.fallbackStopLossPercent,
      getOpenOrders: (symbol) => this.deps.broker.getOpenOrders(symbol),
      getOpenAlgoOrders: (symbol) => this.deps.broker.getOpenAlgoOrders(symbol),
      getOrder: (symbol, orderId) => this.deps.broker.getOrder(symbol, orderId),
      cancelOrder: (symbol, orderId, kind) => this.deps.broker.cancelOrder(symbol, orderId, kind),
      replacePositionProtection: (params) => this.replaceProtection(params),
      bookVanishedPosition: async (local) => {
        await this.bookVanishedPosition(local);
      },
      promotePendingEntry: (row, executedQty, avgPrice) =>
        this.promotePendingEntry(row, executedQty, avgPrice),
      ensureStopsOnOpenPositions: (positions) => this.ensureStopsOnOpenPositions(positions),
      emit: (level, message) => this.emit(level, message),
    });
  }

  /**
   * **这个机器人当前的持仓 —— 按模式选真相来源。**
   *
   * ## 为什么必须有这一层（2026-10-15 线上实测抓到）
   *
   * `BinanceBroker.getPositions()` **没有 dryRun 守卫** —— 它直接查交易所。
   * 而模拟盘的成交是本地模拟的、**从不真的下单**，所以那个账户上
   * **从来没有它的仓位** → 恒返回空数组。
   *
   * 于是每一个读它的地方都在模拟盘上静默失效：
   * ```
   *   · reconcilePositions   → 把每个本地持仓判成"已消失"并平掉
   *                            （实测持有时间 p50 仅 3.8 分钟，0/37 超过一个周期）
   *   · applyDrawdownGuard   → 空列表 → 回撤守卫【从不触发】
   *   · applyBreakevenGuard  → 空列表 → 保本/移动止损【从不触发】
   *   · recordEquity         → 浮盈恒 0 → 权益曲线是平的
   * ```
   * 而这些都是**静默**的：没有报错、没有告警，界面上看起来一切正常。
   *
   * ## 修法：模拟盘用本地状态合成
   *
   * 模拟盘里"交易所有什么"这个问题的正确答案就是**本地持仓** ——
   * 因为那些仓位本来就是本地模拟出来的。所以这里按本地 `positions` 行
   * 加上**真实标记价**（行情是真实事实，不是模拟的）合成 `ExchangePosition[]`。
   *
   * ⚠️ 这样修的好处是**一处生效、处处生效**：上面四个调用点都改调它，
   * 而不是各写一个 `if (isDryRun)` 分支（那正是"只做一半"的温床 ——
   * 本项目为此吃过四次亏）。
   *
   * ⚠️ **实盘完全不变**：直接转发 `getPositions()`。
   */
  private async effectivePositions(symbol?: string): Promise<ExchangePosition[]> {
    if (!this.isDryRun) return this.deps.broker.getPositions(symbol);
    return buildDryRunExchangePositions({
      traderId: this.deps.trader.id,
      broker: this.deps.broker,
      symbol,
      useSharedBinanceStreams: this.isBinanceExchange(),
    });
  }

  /** 上次完成模拟盘保护单结算的时间戳（ms）与各持仓 SL/TP 重锚表（供 WS 极值水位防漏针）。 */
  private lastDryRunSettleAtMs: number | null = null;
  private readonly dryRunStopWatermarkAnchors = new Map<string, DryRunStopWatermarkAnchor>();

  /** 模拟盘持仓结算（委托 `paperPositions.ts`，币安自动接入共享 1s WS 标记价高低水位；狙击模式 1:1 结算 45% Maker TP1）。 */
  private async settleDryRunPositions(): Promise<void> {
    const settleNowMs = Date.now();
    const marks = await settleDryRunPositionsForTrader({
      traderId: this.deps.trader.id,
      traderMode: this.deps.trader.mode,
      registry: this.deps.registry,
      broker: this.deps.broker,
      useSharedBinanceStreams: this.isBinanceExchange(),
      lastSettledAtMs: this.lastDryRunSettleAtMs,
      stopWatermarkAnchorBySymbol: this.dryRunStopWatermarkAnchors,
      nowMs: settleNowMs,
      dryRunRoundTripFee: (exitPrice, quantity) => this.dryRunRoundTripFee(exitPrice, quantity),
      bookClosedPosition: (local, reason, exitPrice, exitFee, entryFeeFallback, exitOrderId) => {
        this.preemptActiveMakerLeg(local.symbol, 'dry_run_stop_settle');
        return this.bookClosedPosition(local, reason, exitPrice, exitFee, undefined, {
          entryFeeFallback,
          ...(exitOrderId ? { exitOrderId } : {}),
        });
      },
      onSniperTp1Settled: (ev) => {
        if (isSniperAiConfirmEnabled(this.effectiveConfig())) {
          this.scheduleSniperWake({
            kind: 'position_event',
            detail: `${ev.symbol} 模拟盘原生 Maker TP1(${ev.tp1Price}) 已成交并移止损至 BE+(${ev.bePlusSl})`,
          });
        }
      },
      onInfo: (msg) => this.emit('info', msg),
      onWarn: (msg) => this.emit('warn', msg),
    });
    this.lastDryRunSettleAtMs = settleNowMs;
    if (marks.length === 0) {
      this.markPriceSnapshot.clear();
      return;
    }
    this.rememberMarkPrices(marks);
  }

  /** 最近一次读到的标记价快照（symbol → markPrice），供模拟盘钱包同步折算浮盈。 */
  private markPriceSnapshot = new Map<string, number>();

  /** 最近一次的标记价快照（只读，供模拟盘钱包折算浮盈）。 */
  paperMarkPrices(): ReadonlyMap<string, number> {
    return this.markPriceSnapshot;
  }

  private rememberMarkPrices(rows: ReadonlyArray<{ symbol: string; markPrice: number }>): void {
    const next = new Map<string, number>();
    for (const row of rows) {
      if (Number.isFinite(row.markPrice) && row.markPrice > 0) next.set(row.symbol, row.markPrice);
    }
    this.markPriceSnapshot = next;
  }

  private dryRunUnrealizedPercent(local: PositionRow, mark: number): number {
    return dryRunUnrealizedPercent(local, mark);
  }

  /** 缺失保护单周期巡检与补挂（委托 `positionReconcile.ts`，行为逐字节一致）。 */
  private async ensureStopsOnOpenPositions(exchangePositions: ExchangePosition[]): Promise<void> {
    await ensureStopsOnOpenPositionsForTrader({
      traderId: this.deps.trader.id,
      traderName: this.deps.trader.name,
      isDryRun: this.isDryRun,
      exchangePositions,
      getFallbackStopLossPercent: () => this.effectiveConfig().riskControl.fallbackStopLossPercent,
      getMinRiskRewardRatio: () => this.effectiveConfig().riskControl.minRiskRewardRatio,
      getBreakevenTriggerPercent: () => this.effectiveConfig().riskControl.breakevenTriggerPercent,
      getRequireTakeProfit: () => this.effectiveConfig().riskControl.requireTakeProfit,
      getOpenOrders: async (symbol) => (await this.deps.broker.getOpenOrders(symbol))
        .filter(protectionOrderFilter(this.protectionFlowCtx(), symbol)),
      getOpenAlgoOrders: async (symbol) => (await this.deps.broker.getOpenAlgoOrders(symbol))
        .filter(protectionOrderFilter(this.protectionFlowCtx(), symbol)),
      replacePositionProtection: (params) => this.replaceProtection(params),
      emit: (level, message) => this.emit(level, message),
      logWarn: (message) => log.warn(message),
    });
  }

  /** 已消失持仓的归因与记账（委托 `positionReconcile.ts`，并立即结清该标的残留保护单）。 */
  private async bookVanishedPosition(local: PositionRow): Promise<void> {
    await bookVanishedPositionForTrader({
      local,
      lastFillFor: (symbol, position) => this.lastFillFor(symbol, position),
      getMarkPrice: (symbol) => this.deps.broker.getMarkPrice(symbol),
      getAlgoOrder: (id) => this.deps.broker.getAlgoOrder(id),
      getOrder: (sym, id) => this.deps.broker.getOrder(sym, id),
      detectCloseReason: (symbol, stopOrderId, tpOrderId, exitPrice, entryPrice, stopLoss, takeProfit) =>
        this.detectCloseReason(symbol, stopOrderId, tpOrderId, exitPrice, entryPrice, stopLoss, takeProfit),
      bookClosedPosition: async (row, reason, exitPrice, fee, closedAt, exitOrderId) => {
        await this.bookClosedPosition(
          row,
          reason,
          exitPrice,
          fee,
          closedAt,
          exitOrderId ? { exitOrderId } : undefined,
        );
      },
    });
    if (!this.isDryRun) {
      const protectionIds = [local.stop_order_id, local.tp_order_id].filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      );
      if (protectionIds.length > 0) {
        const [openAlgos, openRegular] = await Promise.all([
          this.deps.broker.getOpenAlgoOrders(local.symbol).catch(() => []),
          this.deps.broker.getOpenOrders(local.symbol).catch(() => []),
        ]);
        const liveAlgoIds = new Set(
          openAlgos.map((o) => String((o as { algoId?: string | number }).algoId ?? '')),
        );
        const liveRegIds = new Set(
          openRegular.map((o) => String((o as { orderId?: string | number }).orderId ?? '')),
        );
        for (const protId of protectionIds) {
          const kind = liveAlgoIds.has(protId) ? 'algo' : liveRegIds.has(protId) ? 'order' : null;
          if (!kind) continue;
          const canceled = await this.deps.broker
            .cancelOrder(local.symbol, protId, kind)
            .catch((err) => {
              log.warn(
                `[${this.deps.trader.name}] 仓位已消失但撤残留保护单 ${local.symbol}#${protId} 异常：${(err as Error).message}`,
              );
              return false;
            });
          if (canceled) {
            const localRow = orderStore.findByExchangeOrderId(this.deps.trader.id, protId);
            if (localRow) {
              orderStore.update(localRow.id, {
                status: 'CANCELED',
                cancelSource: 'system_reconcile',
              });
            }
          } else {
            log.warn(
              `[${this.deps.trader.name}] 仓位已消失但交易所未确认撤销残留保护单 ${local.symbol}#${protId}，保留本地状态待后续核对。`,
            );
          }
        }
        /*
         * 立即把交易所已明确返回终态（FINISHED/TRIGGERED/EXPIRED/CANCELED）的保护单落库，
         * 避免移动止损刚改价 <2 分钟就触发止损时被 `ORDER_SETTLE_GRACE_MS` 跳过、
         * 导致界面长时间显示「持仓 0 · 止损单仍为已挂单」（2026-11-26 #21 SSVUSDT #4033 实测）。
         */
        await settleConfirmedProtectionOrders({
          traderId: this.deps.trader.id,
          symbol: local.symbol,
          protectionOrderIds: protectionIds,
          getAlgoOrder: (id) => this.deps.broker.getAlgoOrder(id),
          getOrder: (sym, id) => this.deps.broker.getOrder(sym, id),
        }).catch((error) => {
          log.warn(
            `[${this.deps.trader.name}] 消失持仓 ${local.symbol} 回读保护单终态失败：${(error as Error).message}`,
          );
        });
      }
    }
    await this.settleStaleOrders(local.symbol).catch((error) => {
      log.warn(
        `[${this.deps.trader.name}] 消失持仓 ${local.symbol} 结清保护单记录失败：${(error as Error).message}`,
      );
    });
  }

  /** 判定消失持仓的平仓原因（委托 `positionReconcile.ts`，行为逐字节一致）。 */
  private async detectCloseReason(
    symbol: string,
    stopOrderId: string | null,
    tpOrderId: string | null,
    exitPrice: number,
    entryPrice: number,
    stopLoss: number | null,
    takeProfit: number | null,
  ): Promise<CloseReason> {
    return detectCloseReasonForPosition({
      symbol,
      stopOrderId,
      tpOrderId,
      exitPrice,
      entryPrice,
      stopLoss,
      takeProfit,
      getAlgoOrder: (algoId) => this.deps.broker.getAlgoOrder(algoId),
      getOrder: (sym, orderId) => this.deps.broker.getOrder(sym, orderId),
      getUserTrades: (sym, limit) => this.deps.broker.getUserTrades(sym, limit),
    });
  }

  private reasonFromPrice(
    exitPrice: number,
    stopLoss: number | null,
    takeProfit: number | null,
  ): CloseReason | null {
    return inferReasonFromPrice(exitPrice, stopLoss, takeProfit);
  }

  private async lastFillFor(
    symbol: string,
    position?: {
      side: 'long' | 'short';
      entryOrderId?: string | null;
      openedAt?: string | null;
      excludeOrderIds?: ReadonlySet<string> | readonly string[];
    },
  ): Promise<{ price: number; fee: number; orderId?: string | null }> {
    const partialIds = position?.openedAt
      ? tradeStore.bookedPartialExitOrderIds(this.deps.trader.id, symbol, position.openedAt)
      : null;
    let mergedExcluded: Set<string> | undefined;
    if (partialIds && partialIds.size > 0) {
      mergedExcluded = new Set(partialIds);
    }
    if (position?.excludeOrderIds) {
      mergedExcluded ??= new Set<string>();
      for (const id of position.excludeOrderIds) mergedExcluded.add(String(id));
    }
    return lastFillForSymbol({
      symbol,
      ...(position
        ? {
            position: {
              ...position,
              ...(mergedExcluded && mergedExcluded.size > 0
                ? { excludeOrderIds: mergedExcluded }
                : {}),
            },
          }
        : {}),
      getUserTrades: (sym, limit) => this.deps.broker.getUserTrades(sym, limit),
      settlementFeeOf: (fills, sym) => this.settlementFeeOf(fills, sym),
    });
  }

  /**
   * 这一张开仓单**实际付掉的手续费**（按订单号把多笔成交的佣金加起来）。
   *
   * ## 为什么开仓也要查一次
   *
   * 币安的下单响应里**不含佣金**，要另外查成交明细。平仓路径早就这么做了
   * （`lastFillFor`），而开仓路径从来没查过 —— 于是 `orders.fee` 对每一张开仓单
   * 都是 `0`，带来两个后果：
   *
   *  1. **订单列表的「手续费」列对开仓单永远是 0** —— 界面与事实不符；
   *  2. **总账校验无法把"未平仓的持有成本"加到平台侧**（它要读这个字段），
   *     于是那个差额被报成"账本可能有漏记或重复记账"，而且每轮报一次。
   *
   * 按**交易所订单号**（`orderId`）筛而不是"取最后一笔"：市价单可能拆成多笔成交
   * （`lastFillFor` 只取最后一笔，对平仓够用，因为那里同时要的是最新价）。
   * 佣金是**支出**，币安报成负数，这里取绝对值 —— 与 `orders.fee` 的语义
   * （"付了多少"的正数）一致。
   *
   * ## ⚠️ 不能按 `clientOrderId` 筛 —— 那个字段在响应里根本不存在
   *
   * 这里原来按 `f.clientOrderId` 过滤，而 `BinanceUserTrade`（`types.ts`）
   * **没有这个字段**（`/fapi/v1/userTrades` 的真实响应字段表里也没有它）。
   * 于是 `mine.length` 恒为 0、函数**恒返回 0**：
   *
   *   · `orders.fee` 对每一张开仓单都是 0 → 订单列表的「手续费」列永远空着；
   *   · 总账校验读不到"未平仓的持有成本"，那条差额告警每轮都报；
   *   · 而且 `detectCloseReason` 里同一个 `clientOrderId` 过滤也恒不命中
   *     （爆仓会被记成普通止损）。
   *
   * 换成 `f.orderId`（真实存在，且同一订单的多笔成交共用它）之后，
   * "这笔开仓到底付了多少佣金"才第一次真的取得回来。
   */
  private closeBookingCtx(): CloseBookingContext {
    const marketWithFunding = this.deps.market as MarketPort & {
      fundingRateHistory?: (
        symbol: string,
        startTime: number,
        endTime: number,
        limit?: number,
      ) => Promise<Array<{ fundingTime: number; fundingRate: number }>>;
    };
    return {
      trader: this.deps.trader,
      isDryRun: this.isDryRun,
      effectiveConfig: () => this.effectiveConfig(),
      emit: (level, message) => this.emit(level, message),
      settlementFeeOf: (fills, symbol) => this.settlementFeeOf(fills, symbol),
      getUserTrades: (symbol, limit) => this.deps.broker.getUserTrades(symbol, limit),
      getIncome: (opts) => this.deps.broker.getIncome(opts),
      getMarkPrice: (symbol) => this.deps.broker.getMarkPrice(symbol),
      getFundingRate: this.deps.marketData.getFundingRate
        ? (symbol) => this.deps.marketData.getFundingRate!(symbol)
        : undefined,
      getFundingHistory:
        typeof marketWithFunding.fundingRateHistory === 'function'
          ? (symbol, startTime, endTime) =>
              marketWithFunding.fundingRateHistory!(symbol, startTime, endTime, 1000)
          : undefined,
      agent: this.deps.agent,
      ...(isAiNative(this.deps.trader.mode)
        ? {
            onAiNativeTradeClosed: () =>
              maybeTriggerAiNativePlaybookReflection({
                traderId: this.deps.trader.id,
                traderName: this.deps.trader.name,
                model: this.deps.model,
                emit: (level, message) => this.emit(level, message),
              }),
          }
        : {}),
    };
  }

  private async entryFeeFor(symbol: string, orderId: string): Promise<number> {
    return entryFeeForOrder(this.closeBookingCtx(), symbol, orderId);
  }

  private dryRunRoundTripFee(exitPrice: number, quantity: number): { entryFee: number; exitFee: number } {
    return dryRunRoundTripFeeForTrader(this.closeBookingCtx(), exitPrice, quantity);
  }

  private entryFeeExtra(entryFee: number | undefined): { entryFeeFallback: number } | undefined {
    return entryFeeExtraHelper(entryFee);
  }

  /** Persist a trade and mark the local position closed. */
  private async bookClosedPosition(
    local: PositionRow,
    reason: CloseReason,
    exitPriceInput: number,
    exitFeeInput: number,
    closedAtInput?: string,
    extra?: { entryFeeFallback?: number; exitOrderId?: string | null },
  ): Promise<{ netPnl: number; grossPnl: number; exitPrice: number; quantity: number }> {
    const booked = await bookClosedPositionForTrader(
      this.closeBookingCtx(),
      local,
      reason,
      exitPriceInput,
      exitFeeInput,
      closedAtInput,
      extra,
    );
    if (isMomentumSniper(this.deps.trader.mode)) {
      try {
        syncClosedSniperTradesForTrader(this.deps.trader.id);
      } catch {
        /* 狙击日记秒级同步失败不阻断已入账的平仓主流程 */
      }
    }
    return booked;
  }

  private async fundingFor(
    symbol: string,
    openedAt: string,
    closedAt: string,
    paperCtx?: { side: 'long' | 'short'; notional: number },
  ): Promise<number> {
    return fundingForWindow(this.closeBookingCtx(), symbol, openedAt, closedAt, paperCtx);
  }

  private async commissionsFor(
    symbol: string,
    openedAt: string,
    closedAt: string,
  ): Promise<{ entryFee: number; exitFee: number } | null> {
    return commissionsForWindow(this.closeBookingCtx(), symbol, openedAt, closedAt);
  }

  private async findRoundTrip(local: PositionRow): Promise<ReconstructedTrade | null> {
    return findRoundTripForPosition(this.closeBookingCtx(), local);
  }
  /* ---------------------------------------------------------------------- */
  /*  Ledger reconciliation                                                  */
  /* ---------------------------------------------------------------------- */

  /**
   * Rebuild the trade ledger from the exchange's fill history.
   *
   * This is the fix for the failure that made the console disagree with the
   * account. Live bookkeeping can only observe a close while it is running, so a
   * position whose exchange-side stop or target fires during downtime — or
   * between cycles, right before the trader is stopped — is never recorded. On
   * the live test account that lost a **+0.6563** round-trip entirely and left
   * the console reporting a loss on a profitable account.
   *
   * Reconstruction is idempotent: a round-trip already on the books is *corrected*
   * from the exchange's figures rather than duplicated, which also repairs the
   * historical fees that were captured on the exit leg only.
   *
   * Runs at start and at the head of every cycle, so the ledger converges on the
   * exchange's regardless of what the runtime managed to witness.
   *
   * `full` chooses the **time window**, and the distinction is about cost, not
   * correctness. Every pass asks one `/fapi/v1/userTrades` question per symbol in
   * scope (up to 500 fills each), and re-reads local history through
   * `trades.ledger()` / `trades.tradedSymbols()` — so a pass whose window is
   * "everything this trader ever did" gets more expensive every week it runs,
   * while answering a question whose answer can only have changed for symbols
   * that traded recently.
   *
   *  · `full: true`  — window from the trader's creation. Used by the
   *    operator-triggered `/reconcile`, and once every
   *    `FULL_RECONCILE_EVERY_PASSES` passes. This is the pass that recovers a
   *    close the process slept through.
   *  · `full: false` — window of `RECONCILE_WINDOW_MS`. Used by the routine
   *    cycle. Anything it skips is still inside the *next* deep pass's window, so
   *    nothing becomes permanently invisible.
   *
   * The deep pass deliberately still runs: skipping it entirely would leave a
   * symbol that traded once and then went quiet unrecoverable forever, which is
   * exactly the bug this whole method exists for.
   */
  async reconcileTradeHistory(full = true): Promise<TradeHistoryReconcileResult> {
    return reconcileTradeHistoryForTrader(
      {
        trader: this.deps.trader,
        isDryRun: this.isDryRun,
        registry: this.deps.registry,
        reversedTripNotices: this.reversedTripNotices,
        boundaryKeptNotices: this.boundaryKeptNotices,
        reconcileFillCache: this.reconcileFillCache,
        isRunning: () => this.running,
        isCycleInFlight: () => this.cycleInFlight,
        getReconcilePasses: () => this.reconcilePasses,
        incrementReconcilePasses: () => {
          this.reconcilePasses += 1;
        },
        emit: (level, message) => this.emit(level, message),
        emitOnChange: (key, level, message, stateKey) => this.emitOnChange(key, level, message, stateKey),
        clearStateNotice: (key) => this.clearStateNotice(key),
        reportForeignFees: (symbol, foreign) => this.reportForeignFees(symbol, foreign),
        leverageFor: (symbol) => this.leverageFor(symbol),
        getAccountState: () => this.deps.broker.getAccountState(),
        getPositions: (symbol) => this.deps.broker.getPositions(symbol),
        getUserTrades: (symbol, limit, startTime) =>
          this.deps.broker.getUserTrades(symbol, limit, startTime),
        getIncome: (opts) => this.deps.broker.getIncome(opts),
        settleStaleOrders: (onlySymbol, options) => this.settleStaleOrders(onlySymbol, options),
        bookVanishedPosition: (local) => this.bookVanishedPosition(local),
        recordEquity: (account, positions) => this.recordEquity(account, positions),
        onTransferEvents: (events, account) => this.applyReconciledTransfers(events, account),
      },
      full,
    );
  }

  /* ---------------------------------------------------------------------- */
  /*  Stale order records                                                    */
  /* ---------------------------------------------------------------------- */

  /** 结清陈旧挂单记录（委托 `staleOrders.ts`，行为逐字节一致）。 */
  private async settleStaleOrders(
    onlySymbol?: string,
    options?: { ignoreGraceWindow?: boolean },
  ): Promise<number> {
    return this.withReusedExchangeWriteLock(() =>
      settleStaleOrdersForTrader({
        traderId: this.deps.trader.id,
        traderName: this.deps.trader.name,
        isDryRun: this.isDryRun,
        onlySymbol,
        ignoreGraceWindow: options?.ignoreGraceWindow,
        getOpenOrders: (symbol) => this.deps.broker.getOpenOrders(symbol),
        getOpenAlgoOrders: (symbol) => this.deps.broker.getOpenAlgoOrders(symbol),
        finalStatusOf: (row) => this.finalStatusOf(row),
        emit: (level, message) => this.emit(level, message),
        logWarn: (message) => log.warn(message),
      }),
    );
  }

  /** 查询已不在挂单列表的委托终态（委托 `staleOrders.ts`，行为逐字节一致）。 */
  private async finalStatusOf(
    row: OrderRecord,
  ): Promise<{ status: string; filledQty?: number; avgPrice?: number; rawResponse?: unknown } | null> {
    return resolveFinalOrderStatus({
      row,
      getAlgoOrder: (exchangeOrderId) => this.deps.broker.getAlgoOrder(exchangeOrderId),
      getOrder: (symbol, exchangeOrderId) => this.deps.broker.getOrder(symbol, exchangeOrderId),
    });
  }

  /**
   * Leverage to record on a reconciled trade.
   *
   * The exchange's fill history carries prices and sizes but not the leverage
   * that was set, and leverage only affects the *percentage* return — never the
   * absolute PnL, which comes from the exchange. Preferring the live position's
   * leverage keeps the percentage honest for anything still open; otherwise the
   * strategy's configured default is the best available answer.
   */
  private leverageFor(symbol: string): number {
    const open = positionStore.open(this.deps.trader.id).find((p) => p.symbol === symbol);
    if (open && open.leverage > 0) return open.leverage;

    /*
     * ⚠️ **2026-10-05 修复：这一级原来缺失，百分比因此虚高约 40 倍。**
     *
     * 原来只有两级 —— "开着的仓位 → 配置上限"。而**"仓位已经平掉"正是对账的常态**
     * （对账补录的就是**已经结束**的回合），所以绝大多数重建出来的成交都拿到
     * `altcoinMaxLeverage` 去当杠杆。用户看到的就是那些百分比：
     *
     * ```text
     * #217 SUIUSDT  net +0.44  显示 +156.05%   真实（3x）应为 +4.05%
     * #215 QNTUSDT  net -1.19  显示 -278.75%   真实（3x）应为 -6.39%
     * #214 SANDUSDT net -1.70  显示 -428.62%   真实（2x）应为 -6.86%
     * ```
     *
     * **而这个错误被当天的另一处改动放大了**：`altcoinMaxLeverage` 从 5 改成 125
     * （用户要求"智能托管不设边界"）→ 虚高倍数从约 2 倍变成约 40 倍，
     * 他这才在界面上看出荒谬。
     *
     * `positions` 保留着**已平的行、且带着当时的真实杠杆** —— 那就是答案。
     * 顺序因此是"开着的 → 最近一行（含已平）→ 配置上限"，
     * 最后一级只在"这个标的从来没有过仓位"时才走到（真正的兜底）。
     */
    const last = positionStore.lastBySymbol(this.deps.trader.id, symbol);
    if (last && last.leverage > 0) return last.leverage;

    /*
     * ⚠️ **用 `effectiveConfig()`**（2026-10-20，与回撤守卫/保本阈值同一批）。
     * `activeConfig` 是装配期的原始配置，JEV 模式下它不是本轮生效的那份。
     */
    const risk = this.effectiveConfig().riskControl;
    return isMajorSymbol(symbol) ? risk.btcEthMaxLeverage : risk.altcoinMaxLeverage;
  }

  /**
   * 给每个候选标上「**当前账户规模下能不能真的开出仓**」。
   *
   * ## 为什么需要它（实测：每轮都在给模型看一个它开不了的标的）
   *
   * BTCUSDT 的交易所最小名义是 **$50**，而账户约 22 USDT 时模型按风险算出的名义只有 **$20** ——
   * 实测 `#1462` 就是被这句拒掉的：「仓位名义价值 $20.00 低于最低要求 $50.00」。
   *
   * 而 `coins.ts` 把 BTCUSDT **无条件**放进候选池（它提供「大盘背景」），于是它每轮都排在
   * **第一位**、拿到约 10KB 的完整多周期序列 —— 那些数据模型永远用不上，
   * 却占着提示词预算，还让它以为"BTC 是一个可以做的候选"。
   *
   * 判据是"**上限够不够得着下限**"：本账户对该标的的名义上限（`ratio × 权益`）
   * 必须 ≥ 交易所的最小名义。够不着就标 `ok: false`，渲染层据此只给摘要 + 写明原因。
   *
   * 注意这**不是**在替模型设限（风控照旧独立裁决）：它只是把"一个已经确定的物理事实"
   * 提前告诉模型，省掉一轮必然被拒的提案和那 10KB 的行情。
   */
  private annotateTradability(snaps: MarketSnapshot[], equity: number): void {
    const rc = this.effectiveConfig().riskControl;
    for (const snap of snaps) {
      let minNotional = 0;
      try {
        minNotional = this.deps.registry.minNotional(snap.symbol);
      } catch {
        /* 查不到下限（标的刚下架等）→ 不标，按可交易处理，交给风控照常裁决。 */
        continue;
      }
      const ratio = snap.isMajor ? rc.btcEthMaxPositionValueRatio : rc.altcoinMaxPositionValueRatio;
      const cap = ratio * equity;
      if (minNotional > 0 && cap > 0 && minNotional > cap) {
        snap.tradability = {
          ok: false,
          minNotional,
          reason:
            `交易所最小名义 $${minNotional}，而权益 $${equity.toFixed(2)} × ${ratio} = ` +
            `$${cap.toFixed(2)} 是你这个账户规模的上限 —— 够不着`,
        };
      } else {
        /*
         * 可做 —— 但**把最小名义一起带上**。实测 `#1462`：模型对 BTCUSDT 提了 $20，
         * 而交易所下限是 $50 → 被拒。BTC 对这个账户其实能做（上限 ≈ $110），
         * 它只是不知道"起步就要 $50"。这句话属于**事实**，无条件写给它是正确的。
         */
        snap.tradability = { ok: true, minNotional: minNotional > 0 ? minNotional : undefined };
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Drawdown guard                                                         */
  /* ---------------------------------------------------------------------- */

  /** 回撤守卫（委托 `mechanicalGuards.ts`，行为逐字节一致）。 */
  private async applyDrawdownGuard(): Promise<number> {
    return applyDrawdownGuardForTrader({
      traderId: this.deps.trader.id,
      getEffectivePositions: () => this.effectivePositions(),
      toPositionView: (local) => this.toPositionView(local, new Map()),
      getEffectiveConfig: () => this.effectiveConfig(),
      closePosition: (decision, reason) => {
        this.preemptActiveMakerLeg(decision.symbol, 'drawdown_guard');
        return this.executeClose(decision, reason);
      },
      emit: (level, message) => this.emit(level, message),
    });
  }

  /** M3.1 持仓论点 30 秒确定性机器硬检查（委托 `mechanicalGuards.ts`，行为逐字节一致）。 */
  private async applyThesisHardGuard(): Promise<number> {
    return applyThesisHardGuardForTrader({
      traderId: this.deps.trader.id,
      mode: this.deps.trader.mode,
      getEffectivePositions: () => this.effectivePositions(),
      getMarkPrice: (symbol) => this.deps.broker.getMarkPrice(symbol),
      closePosition: (decision, reason) => {
        this.preemptActiveMakerLeg(decision.symbol, 'drawdown_guard');
        return this.executeClose(decision, reason);
      },
      emit: (level, message) => this.emit(level, message),
    });
  }

  /** BUG-5 修复：限价挂单提交时持久化 `status='pending'` 论点与雷达 6 维快照，跨周期/重启不丢。 */
  private savePendingThesis(params: {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    stopLoss: number | null;
    reasoning: string;
  }): void {
    if (!usesManagedRadar(this.deps.trader.mode) && !isAiNative(this.deps.trader.mode)) return;
    try {
      const sym = normalizeSymbol(params.symbol);
      const plan = this.pendingThesisPlans.get(sym);
      const radarSnap = this.lastManagedRadarBySymbol.get(sym);
      managedThesisStore.savePending({
        traderId: this.deps.trader.id,
        symbol: sym,
        side: params.side,
        entryPrice: params.entryPrice,
        initialStopLoss: params.stopLoss ?? params.entryPrice,
        entryBasis: plan?.entryBasis || params.reasoning,
        addTrigger: plan?.addTrigger,
        reduceTarget: plan?.reduceTarget,
        invalidation: plan?.invalidation,
        timeStopHours: plan?.timeStopHours,
        minProgressR: plan?.minProgressR,
        maxAdverseExcursionPct: plan?.maxAdverseExcursionPct,
        entryRadarScore: radarSnap?.score ?? null,
        entryOiUsd: radarSnap?.oiUsd ?? null,
        entryTakerBuyRatio: radarSnap?.takerBuyRatio1h ?? null,
        entryDimensions: radarSnap?.dimensions ?? null,
        entryTier: radarSnap?.tier ?? null,
      });
    } catch {
      /* 持久化草稿异常不阻断挂单链路 */
    }
  }

  /** M3.1：新开仓成交后立即为 `ai_managed` 仓位落库绑定结构化论点（优先内存本轮计划，回退库内 pending 持久化草稿）。 */
  private bindThesisOnOpen(params: {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    stopLoss: number | null;
    reasoning: string;
  }): void {
    if (!usesManagedRadar(this.deps.trader.mode) && !isAiNative(this.deps.trader.mode)) return;
    try {
      const sym = normalizeSymbol(params.symbol);
      const plan = this.pendingThesisPlans.get(sym);
      this.pendingThesisPlans.delete(sym);
      const persistedPending = managedThesisStore.consumePending(this.deps.trader.id, sym);
      const radarSnap = this.lastManagedRadarBySymbol.get(sym);
      managedThesisStore.upsertActive({
        traderId: this.deps.trader.id,
        symbol: sym,
        side: params.side,
        entryPrice: params.entryPrice,
        initialStopLoss: params.stopLoss ?? persistedPending?.initialStopLoss ?? params.entryPrice,
        entryBasis: plan?.entryBasis || persistedPending?.entryBasis || params.reasoning,
        addTrigger: plan?.addTrigger ?? (persistedPending?.addTrigger || undefined),
        reduceTarget: plan?.reduceTarget ?? (persistedPending?.reduceTarget || undefined),
        invalidation: plan?.invalidation ?? (persistedPending?.invalidation || undefined),
        timeStopHours: plan?.timeStopHours,
        timeStopAt:
          plan?.timeStopHours === undefined ? (persistedPending?.timeStopAt ?? undefined) : undefined,
        minProgressR: plan?.minProgressR ?? persistedPending?.minProgressR,
        maxAdverseExcursionPct:
          plan?.maxAdverseExcursionPct ?? (persistedPending?.maxAdverseExcursionPct ?? undefined),
        entryRadarScore: radarSnap?.score ?? persistedPending?.entryRadarScore ?? null,
        entryOiUsd: radarSnap?.oiUsd ?? persistedPending?.entryOiUsd ?? null,
        entryTakerBuyRatio: radarSnap?.takerBuyRatio1h ?? persistedPending?.entryTakerBuyRatio ?? null,
        entryDimensions: radarSnap?.dimensions ?? persistedPending?.entryDimensions ?? null,
        entryTier: radarSnap?.tier ?? persistedPending?.entryTier ?? null,
      });
    } catch {
      /* 论点落库异常不阻断主成交链路 */
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Breakeven guard                                                        */
  /* ---------------------------------------------------------------------- */

  /** 保本 / 移动止损守卫（委托 `mechanicalGuards.ts`；`ai_managed` 走 R 倍数 + ATR 自适应口径）。 */
  private async applyBreakevenGuard(): Promise<number> {
    const threshold = this.effectiveConfig().riskControl.breakevenTriggerPercent;

    return applyBreakevenGuardForTrader({
      traderId: this.deps.trader.id,
      mode: this.deps.trader.mode,
      threshold,
      getEffectiveConfig: () => this.effectiveConfig(),
      getTrailPercent: () => this.effectiveConfig().riskControl.trailingStopPercent,
      getAtr15mPct: (sym) => this.lastAtr15mBySymbol.get(normalizeSymbol(sym)) ?? null,
      roundStopPrice: (sym, side, price, markPrice) => {
        try {
          let rounded = this.deps.registry.roundPriceValue(sym, price, side === 'long' ? 'up' : 'down');
          const tick = this.deps.registry.get(sym)?.tickSize ?? 0;
          if (markPrice !== undefined && Number.isFinite(markPrice) && markPrice > 0) {
            if (side === 'long' && rounded >= markPrice) {
              const stepped = tick > 0 ? this.deps.registry.roundPriceValue(sym, markPrice - tick, 'down') : 0;
              if (stepped > 0 && stepped < markPrice) rounded = stepped;
            } else if (side === 'short' && rounded <= markPrice) {
              const stepped = tick > 0 ? this.deps.registry.roundPriceValue(sym, markPrice + tick, 'up') : 0;
              if (stepped > 0 && stepped > markPrice) rounded = stepped;
            }
          }
          return rounded;
        } catch {
          return price;
        }
      },
      getEffectivePositions: () => this.effectivePositions(),
      toPositionView: (local) => this.toPositionView(local, new Map()),
      cancelAllStopProtection: (symbol) => {
        this.preemptActiveMakerLeg(symbol, 'breakeven_guard');
        return this.cancelAllProtection(symbol, { stop: true, target: false }, true, 'system_guard');
      },
      recoverStopAfterCancelFailure: (local) => recoverStopAfterCancelFailure(this.protectionFlowCtx(), local),
      cancelAlgoOrder: (symbol, orderId) => this.deps.broker.cancelOrder(symbol, orderId, 'algo'),
      placeStopOrder: (params) =>
        this.placeProtection({
          symbol: params.symbol,
          side: params.side,
          type: 'STOP_MARKET',
          triggerPrice: params.triggerPrice,
          purpose: 'stop_loss',
          traderId: params.traderId,
          quantity: params.quantity,
          skipPreCancel: true,
        }),
      flattenPosition: (symbol, quantity, exitSide, traderId) =>
        this.emergencyFlatten(symbol, quantity, exitSide, traderId),
      settleIfVanished: async (local) => {
        if (this.isDryRun) return false;
        const livePositions = await this.deps.broker.getPositions(local.symbol).catch(() => null);
        if (livePositions !== null && livePositions.length === 0) {
          const stillOpen = positionStore.getOpenBySymbol(this.deps.trader.id, local.symbol);
          if (stillOpen) {
            await this.bookVanishedPosition(stillOpen);
            await this.settleStaleOrders(local.symbol, { ignoreGraceWindow: true }).catch(() => undefined);
          }
          this.emit(
            'info',
            `${local.symbol} 移动止损期间已在交易所平仓（多为触发止盈/止损），已转入常规平仓记账。`,
          );
          return true;
        }
        return false;
      },
      bookClosedPosition: (still, reason, avgPrice, fee, closedAt, entryFee) =>
        this.bookClosedPosition(still, reason, avgPrice, fee, closedAt, this.entryFeeExtra(entryFee)),
      emit: (level, message) => this.emit(level, message),
      emitOnChange: (key, level, message) => this.emitOnChange(key, level, message),
      clearStateNotice: (key) => this.clearStateNotice(key),
    });
  }


  /* ---------------------------------------------------------------------- */
  /*  Execution                                                              */
  /* ---------------------------------------------------------------------- */

  /** 读取并清空本周期累计的智能执行单腿遥测（供 V4 周期汇总写入 `executionStats`）。 */
  drainSmartExecutionEvents(): SmartExecutionTelemetryEvent[] {
    if (this.cycleSmartExecutions.length === 0) return [];
    const events = this.cycleSmartExecutions;
    this.cycleSmartExecutions = [];
    return events;
  }

  /** 登记某个标的当前活跃的 Maker GTX 挂单控制器与排空 Promise，供 30s 守卫 / 手工平仓 / 停机精准抢占并等待结算收尾。 */
  private registerActiveMakerLeg(
    symbol: string,
    controller: AbortController,
    externalDone?: Promise<void>,
  ): () => void {
    const norm = normalizeSymbol(symbol) || symbol;
    const prev = this.activeMakerLegs.get(norm);
    if (prev && prev.controller !== controller && !prev.controller.signal.aborted) {
      prev.controller.abort('superseded');
    }
    let resolveDone!: () => void;
    const internalDone = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const done = externalDone
      ? Promise.allSettled([internalDone, externalDone]).then(() => undefined)
      : internalDone;
    const entry = { controller, done, resolveDone };
    this.activeMakerLegs.set(norm, entry);
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      if (this.activeMakerLegs.get(norm) === entry) {
        this.activeMakerLegs.delete(norm);
      }
      resolveDone();
    };
  }

  /** 非阻塞抢占取消指定标的正在锁外等待的活跃 Maker GTX 挂单（锁内二次兜底，不提前删除登记项以供外层排空）。 */
  private preemptActiveMakerLeg(symbol: string, reason = 'preempted'): boolean {
    const norm = normalizeSymbol(symbol) || symbol;
    const active = this.activeMakerLegs.get(norm);
    if (!active) return false;
    if (!active.controller.signal.aborted) {
      active.controller.abort(reason);
    }
    return true;
  }

  private awaitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
    const cap = Math.max(1, timeoutMs);
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, cap);
      timer.unref?.();
      promise.then(finish, finish);
    });
  }

  /**
   * 抢占取消指定标的正在锁外等待的活跃 Maker GTX 挂单，并等待其撤单复核与 `onLegSettled` 完整落账（带超时上限）。
   *
   * ⚠️ **零死锁不变量**：绝不可在已持有 `withExchangeWriteLock` 时 await `entry.done`
   * （被中止的 Maker 腿在 `onLegSettled` 中同样需要获取 `withExchangeWriteLock`）。
   */
  private async preemptAndDrainActiveMakerLeg(
    symbol: string,
    reason = 'preempted',
    timeoutMs = 5_000,
  ): Promise<void> {
    const norm = normalizeSymbol(symbol) || symbol;
    const entry = this.activeMakerLegs.get(norm);
    if (!entry) return;
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(reason);
    }
    if (this.writeLockCtx.getStore() === true) return;
    await this.awaitWithTimeout(entry.done, timeoutMs);
  }

  /** 并行抢占取消全部（或指定标的集合的）活跃 Maker GTX 挂单，并在写锁外等待其撤单与结算排空。 */
  private async preemptAndDrainAllActiveMakerLegs(
    reason = 'preempted',
    symbols?: Iterable<string>,
    timeoutMs = 5_000,
  ): Promise<void> {
    const entries: Array<{ controller: AbortController; done: Promise<void> }> = [];
    if (symbols) {
      const seen = new Set<string>();
      for (const raw of symbols) {
        const norm = normalizeSymbol(raw) || raw;
        if (seen.has(norm)) continue;
        seen.add(norm);
        const entry = this.activeMakerLegs.get(norm);
        if (entry) entries.push(entry);
      }
    } else {
      entries.push(...this.activeMakerLegs.values());
    }
    if (entries.length === 0) return;
    for (const entry of entries) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
    }
    if (this.writeLockCtx.getStore() === true) return;
    const allDone = Promise.allSettled(entries.map((e) => e.done)).then(() => undefined);
    await this.awaitWithTimeout(allDone, timeoutMs);
  }

  /**
   * 锁外预检 30s 机械守卫（回撤守卫 / 模拟盘止损止盈结算 / 保本移动止损 / 论点硬检查）将触及哪些持仓标的，
   * 仅对同时存在活跃 Maker GTX 挂单且即将触发守卫的标的执行「抢占 + 排空等待」，再进入 `withExchangeWriteLock`。
   */
  private async preemptGuardAffectedActiveMakerLegs(reason = 'guard_tick'): Promise<void> {
    if (this.activeMakerLegs.size === 0) return;
    if (this.writeLockCtx.getStore() === true) return;

    const traderId = this.deps.trader.id;
    const openWithActiveMaker = positionStore
      .open(traderId)
      .filter((p) => this.activeMakerLegs.has(normalizeSymbol(p.symbol) || p.symbol));
    if (openWithActiveMaker.length === 0) return;

    const cfg = this.effectiveConfig();
    const drawdownEnabled = Boolean(cfg.drawdownGuard?.enabled && cfg.drawdownGuard.activationPercent > 0);
    const breakevenEnabled = cfg.riskControl.breakevenTriggerPercent > 0;
    const isManagedV2 = usesManagedRadar(this.deps.trader.mode);
    if (!this.isDryRun && !drawdownEnabled && !breakevenEnabled && !isManagedV2) return;

    const livePositions = await this.effectivePositions().catch(() => [] as ExchangePosition[]);
    const liveBySymbol = new Map(livePositions.map((p) => [p.symbol, p]));
    const affected = new Set<string>();
    const configuredTrail = cfg.riskControl.trailingStopPercent;
    const managedParams = isManagedV2 ? resolveManagedBreakevenParams(cfg, configuredTrail) : null;

    for (const local of openWithActiveMaker) {
      const norm = normalizeSymbol(local.symbol) || local.symbol;
      const live = liveBySymbol.get(local.symbol);
      const mark = live?.markPrice ?? 0;

      if (this.isDryRun && mark > 0) {
        const isLong = local.side === 'long';
        const hitStop =
          local.stop_loss !== null &&
          local.stop_loss > 0 &&
          (isLong ? mark <= local.stop_loss : mark >= local.stop_loss);
        const hitTp =
          local.take_profit !== null &&
          local.take_profit > 0 &&
          (isLong ? mark >= local.take_profit : mark <= local.take_profit);
        if (hitStop || hitTp) {
          affected.add(norm);
          continue;
        }
      }

      if (live && drawdownEnabled) {
        const peakPnlPercent = Math.max(local.peak_pnl_percent ?? 0, live.unrealizedPnlPercent);
        const view: PositionView = {
          ...this.toPositionView(local, new Map()),
          markPrice: live.markPrice,
          unrealizedPnl: live.unrealizedPnl,
          unrealizedPnlPercent: live.unrealizedPnlPercent,
          peakPnlPercent,
        };
        if (shouldCloseForDrawdown(view, cfg).close) {
          affected.add(norm);
          continue;
        }
      }

      if (live && breakevenEnabled) {
        const activeThesis = isManagedV2 ? managedThesisStore.getActive(traderId, local.symbol) : null;
        const beVerdict = shouldMoveStopToBreakeven({
          side: local.side === 'short' ? 'short' : 'long',
          entryPrice: local.entry_price,
          currentStop: local.stop_loss,
          markPrice: live.markPrice,
          unrealizedPnlPercent: live.unrealizedPnlPercent,
          triggerPercent: cfg.riskControl.breakevenTriggerPercent,
          trailPercent: managedParams ? managedParams.trailFloorPct : configuredTrail,
          ...(managedParams
            ? {
                breakevenTriggerR: managedParams.breakevenTriggerR,
                minBreakevenPriceMovePct: managedParams.minBreakevenPriceMovePct,
                maxBreakevenPriceMovePct: managedParams.maxBreakevenPriceMovePct,
                breakevenFeeBufferPct: managedParams.breakevenFeeBufferPct,
                minBreakevenBreathingAtr: managedParams.minBreakevenBreathingAtr,
                profitLockTriggerR: managedParams.profitLockTriggerR,
                profitLockFloorR: managedParams.profitLockFloorR,
                trailTriggerR: managedParams.trailTriggerR,
                initialStopLoss: activeThesis?.initialStopLoss ?? local.stop_loss,
                atr15mPct: this.lastAtr15mBySymbol.get(norm) ?? null,
                trailAtrMultiplier: managedParams.trailAtrMultiplier,
              }
            : {}),
        });
        if (beVerdict.move && beVerdict.newStop !== null) {
          affected.add(norm);
          continue;
        }
      }

      if (isManagedV2 && managedThesisStore.getActive(traderId, local.symbol)) {
        affected.add(norm);
      }
    }

    if (affected.size > 0) {
      await this.preemptAndDrainAllActiveMakerLegs(reason, affected);
    }
  }

  /** 停机或周期中止时并行唤醒并取消全部活跃 Maker GTX 挂单。 */
  private abortAllActiveMakerLegs(reason = 'stop'): void {
    for (const entry of this.activeMakerLegs.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
    }
  }

  /** 解析当前机器人绑定的交易所标识（用于隔离 Binance 专属 SharedMarketStreams，杜绝 Gate.io 跨所污染）。 */
  private resolveExchangeKey(): string {
    const explicit = this.deps.exchangeKey?.trim().toLowerCase();
    if (explicit) return explicit;
    const accountId = this.deps.trader.exchangeAccountId;
    if (typeof accountId === 'number' && accountId > 0) {
      try {
        const acc = exchanges.get(accountId);
        const kind = acc?.exchange?.trim().toLowerCase();
        if (kind) return kind;
      } catch {
        /* 查库失败时回落实例特征 */
      }
    }
    if (this.deps.market?.constructor?.name === 'GateMarket') {
      return 'gate';
    }
    return 'binance';
  }

  private isBinanceExchange(): boolean {
    return this.resolveExchangeKey() === 'binance';
  }

  private smartExecutionCtx(): SmartExecutionContext {
    const exchangeKey = this.resolveExchangeKey();
    const isBinance = exchangeKey === 'binance';
    const marketBookTicker = this.deps.market.bookTicker as
      | ((symbol: string, options?: { bypassCache?: boolean }) => Promise<BookTickerSnapshot | null>)
      | undefined;
    return {
      traderId: this.deps.trader.id,
      isDryRun: this.isDryRun,
      broker: this.deps.broker,
      market: this.deps.market,
      registry: this.deps.registry,
      effectiveConfig: () => this.effectiveConfig(),
      emit: (level, message) => this.emit(level, message),
      recordOrder: (input) => this.recordOrder(input),
      feeForOrder: (symbol, orderId) => this.feeForOrder(symbol, orderId),
      shouldAbort: () => this.stopRequested,
      signal: this.stopAbortController.signal,
      exchangeKey,
      useSharedBinanceStreams: isBinance,
      ...(isBinance
        ? { orderFillBus: getSharedMarketStreams().orderFillBus }
        : {
            bookTickerSource: async (sym, opts) =>
              typeof marketBookTicker === 'function'
                ? ((await marketBookTicker.call(
                    this.deps.market,
                    sym,
                    opts?.bypassCache ? { bypassCache: true } : undefined,
                  )) ?? null)
                : null,
          }),
    };
  }

  /** 检查原 `closePosition: true` 止损单是否价位未变且仍在交易所活跃（用于 Maker-First 加减仓免去冗余撤重挂）。 */
  private async isUnchangedClosePositionStopLive(
    symbol: string,
    localStop: number | null,
    localStopOrderId: string | null,
    nextStop: number | null,
  ): Promise<boolean> {
    if (
      localStop === null ||
      nextStop === null ||
      !(localStop > 0) ||
      !localStopOrderId ||
      Math.abs(nextStop - localStop) > Math.max(localStop * 1e-8, 1e-12)
    ) {
      return false;
    }
    if (this.isDryRun) return true;
    try {
      const algos = await this.deps.broker.getOpenAlgoOrders(symbol);
      return algos.some((o) => {
        const id = String((o as { algoId?: string | number }).algoId ?? '');
        const kind = String((o as { orderType?: string }).orderType ?? '');
        const status = String((o as { algoStatus?: string }).algoStatus ?? '');
        const closePos = Boolean((o as { closePosition?: boolean }).closePosition);
        return (
          id === localStopOrderId &&
          kind.includes('STOP') &&
          closePos &&
          (status === 'NEW' || status === '')
        );
      });
    } catch {
      return false;
    }
  }

  private recordSmartExecutionTelemetry(event: SmartExecutionTelemetryEvent): void {
    this.cycleSmartExecutions.push(event);
    if (this.cycleSmartExecutions.length > 200) {
      this.cycleSmartExecutions.splice(0, this.cycleSmartExecutions.length - 200);
    }
    try {
      this.deps.onSmartExecution?.(event);
    } catch {
      /* 遥测回调异常绝不阻断交易主流程 */
    }
  }

  private buildSmartExecutionNote(smart: SmartExecutionResult): string {
    const saved =
      smart.estimatedFeeSavedUsd > 0
        ? `，预估省费 $${smart.estimatedFeeSavedUsd.toFixed(4)}`
        : '';
    const ambig = smart.ambiguous ? '，撤后状态不明已按实成量立即挂止损待对账' : '';
    return `（Maker优先: ${smart.outcome}${saved}${ambig}）`;
  }

  /** Market-close an entire position, then cancel its leftover protection. */
  private async executeClose(
    decision: Decision,
    reason: CloseReason,
    preExecuted?: { smartResult: SmartExecutionResult; expectedQty: number },
  ): Promise<ExecutionLogEntry> {
    const traderId = this.deps.trader.id;
    const symbol = normalizeSymbol(decision.symbol);
    const local = positionStore.getOpenBySymbol(traderId, symbol);
    if (!local) {
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail: '本地没有该持仓的记录，无法平仓。',
      };
    }

    const clientOrderId = makeClientId('exit', symbol);
    const side: 'BUY' | 'SELL' = local.side === 'long' ? 'SELL' : 'BUY';

    /* P0-3 & P1-8：实盘平仓前查交易所实际持仓量，空仓直接路由干净对账，绝不对残仓/空仓错发数量。 */
    let closeQty = preExecuted ? preExecuted.expectedQty : local.quantity;
    if (!preExecuted && !this.isDryRun) {
      const livePositions = await this.deps.broker.getPositions(symbol).catch(() => null);
      if (livePositions !== null && livePositions.length === 0) {
        await this.bookVanishedPosition(local);
        await this.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
        return {
          action: decision.action,
          symbol,
          status: 'ok',
          detail: `${symbol} 在交易所侧已无持仓，已按干净平仓对账结清本地记录。`,
        };
      }
      if (livePositions && livePositions[0] && livePositions[0].quantity > 0) {
        closeQty = Math.min(local.quantity, livePositions[0].quantity);
      }
    }

    const useMakerFirst = preExecuted !== undefined || shouldUseMakerFirst(decision, reason);

    // 常规市价平仓沿用「先撤保护再市价平」；Maker-First 例行调仓平仓绝不在 15s 等待期提前撤除
    // closePosition: true 止损（§2.6 零裸仓窗口），待成交结清后再撤除残留保护单。
    if (!useMakerFirst) {
      await this.cancelSymbolOrdersRespectingPeers(symbol, 'model_adjust', (otherOwned, msg) => {
        this.emit(
          'warn',
          otherOwned
            ? `${symbol} 平仓前撤本机保护单失败（${msg}），仍然继续平仓。`
            : `${symbol} 平仓前撤单失败（${msg}），仍然继续平仓。`,
        );
      });
    }

    try {
      let filledQty = 0;
      let exitPrice = 0;
      let fee = 0;
      let paperEntryFee: number | undefined;
      let exitOrderId = '';
      let exitStatus = 'NEW';
      let smartResult: SmartExecutionResult | null = null;

      if (useMakerFirst) {
        if (preExecuted) {
          smartResult = preExecuted.smartResult;
        } else {
          const legController = new AbortController();
          const unregisterLeg = this.registerActiveMakerLeg(symbol, legController);
          try {
            smartResult = await executeMakerFirstOrder(this.smartExecutionCtx(), {
              symbol,
              side,
              quantity: closeQty,
              purpose: 'exit',
              isEntry: false,
              reduceOnly: true,
              fallbackPrice: local.entry_price,
              clientOrderIdPrefix: 'exit',
              signal: legController.signal,
            });
          } finally {
            unregisterLeg();
          }
        }
        filledQty = smartResult.filledQty;
        exitOrderId = smartResult.orderId;
        exitStatus = smartResult.status;

        if (!(filledQty > 0)) {
          this.emit(
            'warn',
            `${symbol} Maker 优先平仓在 ${exitStatus} 状态下没有确认成交（原有止损全程保持未撤），本次不记账并等待下一轮对账。`,
          );
          return {
            action: decision.action,
            symbol,
            status: 'failed',
            detail: `Maker 优先平仓未确认成交（状态 ${exitStatus}），未记账，原保护单保持有效。`,
            ...(exitOrderId ? { orderId: exitOrderId } : {}),
          };
        }

        exitPrice = smartResult.avgPrice || (await this.deps.broker.getMarkPrice(symbol));
        fee = smartResult.totalFee;
        if (this.isDryRun) {
          paperEntryFee = this.dryRunRoundTripFee(exitPrice, filledQty).entryFee;
        }
      } else {
        const placed = await this.deps.broker.placeOrder({
          symbol,
          side,
          type: 'MARKET',
          quantity: closeQty,
          reduceOnly: true,
          clientOrderId,
        });

        const filled = await this.deps.broker.waitForFill(placed);
        filledQty = filled.executedQty;
        exitOrderId = filled.id;
        exitStatus = filled.status;

        if (!(filledQty > 0)) {
          this.recordOrder({
            traderId,
            exchangeOrderId: filled.id,
            clientOrderId,
            symbol,
            side,
            type: 'MARKET',
            purpose: 'exit',
            quantity: closeQty,
            price: null,
            triggerPrice: null,
            status: filled.status,
            avgPrice: filled.avgPrice || null,
            filledQty: 0,
            raw: filled.raw,
          });
          await this.restoreProtection(local, traderId, symbol);
          this.emit(
            'warn',
            `${symbol} 的平仓单在 ${filled.status} 状态下没有确认成交，本次不记账并已尝试恢复原有保护单；仓位仍按本地记录保留，下一轮对账会以交易所的实际持仓为准。`,
          );
          return {
            action: decision.action,
            symbol,
            status: 'failed',
            detail: `平仓单未确认成交（状态 ${filled.status}），未记账，已尝试恢复保护单并等待对账。`,
            orderId: filled.id,
          };
        }

        const rawExitPrice = filled.avgPrice || (await this.deps.broker.getMarkPrice(symbol));
        exitPrice =
          this.isDryRun && isAiNative(this.deps.trader.mode)
            ? (
                await applyAiNativePaperSlippage({
                  market: this.deps.market,
                  symbol,
                  side,
                  basePrice: rawExitPrice,
                  notionalUsd: filledQty * rawExitPrice,
                })
              ).fillPrice
            : rawExitPrice;

        if (this.isDryRun) {
          const estimate = this.dryRunRoundTripFee(exitPrice, filledQty);
          fee = estimate.exitFee;
          paperEntryFee = estimate.entryFee;
        } else {
          try {
            const fills = await this.deps.broker.getUserTrades(symbol, 10);
            fee = this.settlementFeeOf(
              fills.filter((fill) => String(fill.orderId) === filled.id),
              symbol,
            );
          } catch {
            /* leave the fee at zero rather than fail the close */
          }
        }

        this.recordOrder({
          traderId,
          exchangeOrderId: filled.id,
          clientOrderId,
          symbol,
          side,
          type: 'MARKET',
          purpose: 'exit',
          quantity: closeQty,
          price: null,
          triggerPrice: null,
          status: filled.status,
          avgPrice: exitPrice,
          filledQty,
          fee,
          raw: filled.raw,
        });
      }

      if (filledQty < closeQty * (1 - 1e-6)) {
        const remainingQty = Math.max(0, closeQty - filledQty);
        const isLong = local.side === 'long';
        const refPrice = exitPrice > 0 ? exitPrice : local.entry_price;
        const stopValid =
          local.stop_loss !== null &&
          local.stop_loss > 0 &&
          (isLong ? local.stop_loss < refPrice : local.stop_loss > refPrice);
        const stopForRestore = stopValid
          ? local.stop_loss
          : fallbackStopPrice(
              refPrice,
              isLong,
              this.effectiveConfig().riskControl.fallbackStopLossPercent,
            );
        if (!useMakerFirst || !stopValid) {
          await this.restoreProtection(
            { ...local, quantity: remainingQty, stop_loss: stopForRestore },
            traderId,
            symbol,
          );
        }
        this.emit(
          'warn',
          `${symbol} 只成交了 ${filledQty}/${closeQty}，已立即为剩余敞口 ${remainingQty} 补挂保护单，本地记录保留由下一轮对账与后续平仓处理。`,
        );
        return {
          action: decision.action,
          symbol,
          status: 'failed',
          detail: `平仓单只成交 ${filledQty}/${closeQty}，已为剩余敞口补挂保护单，未按全平记账，等待对账。`,
          orderId: exitOrderId,
        };
      }

      // Maker-First 全平确认后立即撤除原 closePosition: true 保护单，防空仓残单反向开仓。
      if (useMakerFirst) {
        await this.cancelSymbolOrdersRespectingPeers(symbol, 'model_adjust', (otherOwned, msg) => {
          this.emit(
            'warn',
            otherOwned
              ? `${symbol} Maker 平仓后撤本机保护单失败（${msg}），交由对账继续清理。`
              : `${symbol} Maker 平仓后撤单失败（${msg}），交由对账继续清理。`,
          );
        });
      }

      const booked = await this.bookClosedPosition(
        local,
        reason,
        exitPrice,
        fee,
        new Date().toISOString(),
        { ...this.entryFeeExtra(paperEntryFee), exitOrderId: exitOrderId || null },
      );

      await this.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch((error) => {
        log.warn(
          `[${this.deps.trader.name}] ${symbol} 平仓后结清本地委托记录失败：${(error as Error).message}`,
        );
      });

      if (smartResult) {
        this.recordSmartExecutionTelemetry({
          symbol,
          action: decision.action,
          purpose: 'exit',
          policy: 'maker_first',
          makerQty: smartResult.makerQty,
          takerQty: smartResult.takerQty,
          makerNotionalUsd: smartResult.makerNotionalUsd,
          takerNotionalUsd: smartResult.takerNotionalUsd,
          urgentMarketNotionalUsd: smartResult.urgentMarketNotionalUsd,
          estimatedFeeSavedUsd: smartResult.estimatedFeeSavedUsd,
          outcome: smartResult.outcome,
          atMs: Date.now(),
        });
      } else if (isPortfolioQuant(this.deps.trader.mode)) {
        this.recordSmartExecutionTelemetry({
          symbol,
          action: decision.action,
          purpose: 'exit',
          policy: 'market',
          makerQty: 0,
          takerQty: filledQty,
          makerNotionalUsd: 0,
          takerNotionalUsd: 0,
          urgentMarketNotionalUsd: filledQty * exitPrice,
          estimatedFeeSavedUsd: 0,
          outcome: 'urgent_market',
          atMs: Date.now(),
        });
      }

      return {
        action: decision.action,
        symbol,
        status: 'ok',
        detail:
          `已按 ${exitPrice} 平掉${local.side === 'long' ? '多头' : '空头'} ${filledQty}，净盈亏 ${booked.netPnl >= 0 ? '+' : ''}${booked.netPnl.toFixed(4)} USDT。` +
          (smartResult ? this.buildSmartExecutionNote(smartResult) : ''),
        orderId: exitOrderId,
        notionalUsd: filledQty * exitPrice,
        marginUsed:
          local.margin_used > 0
            ? local.margin_used
            : (filledQty * exitPrice) / Math.max(local.leverage, 1),
      };
    } catch (error) {
      const errMsg = (error as Error).message;
      const isReduceOnlyRejected = isReduceOnlyRejectError(errMsg);
      if (isReduceOnlyRejected && !this.isDryRun) {
        const liveAfterReject = await this.deps.broker.getPositions(symbol).catch(() => null);
        if (liveAfterReject !== null && liveAfterReject.length === 0) {
          await this.bookVanishedPosition(local);
          await this.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
          return {
            action: decision.action,
            symbol,
            status: 'ok',
            detail: `${symbol} 平仓遇 -2022 后确认交易所已空仓，已干净结清本地账本。`,
          };
        }
      }
      if (!useMakerFirst) {
        this.recordOrder({
          traderId,
          exchangeOrderId: null,
          clientOrderId,
          symbol,
          side,
          type: 'MARKET',
          purpose: 'exit',
          quantity: closeQty,
          price: null,
          triggerPrice: null,
          status: 'REJECTED',
          avgPrice: null,
          filledQty: 0,
          error: errMsg,
        });
        /* 平仓前已撤掉旧保护单，下单失败必须立即尝试恢复原有保护，避免仓位裸奔。 */
        await this.restoreProtection(local, traderId, symbol);
      }
      throw error;
    }
  }

  /**
   * **限价入场**：挂单，这一轮不建仓。
   *
   * ## 它为什么和市价开仓是两条路
   *
   * 市价那条：下单 → 等成交 → 建仓 → 挂保护单，四步连着做完，一轮之内仓位就成立了。
   *
   * 限价这条：**下单之后就结束了**。单挂在交易所上等价格过来，可能几分钟、
   * 也可能几小时 —— 而这一轮**不建仓**，只在 `positions` 里留一行
   * `status='pending'`（`open()` 看不到它，风控与权益也不把它算作持仓）。
   *
   * ## 为什么 `stopLoss` / `takeProfit` 现在就存下来
   *
   * 挂单时**挂不了保护单**（还没有仓位，`closePosition` 的条件单会被拒）。
   * 但成交那一刻必须立刻挂上 —— 所以决策里的止损止盈要先存在那一行 pending 上，
   * 等 `settlePendingEntries` 转正时直接拿来用。**不给的话，成交之后就是裸仓。**
   *
   * ## 返回 `submitted`（不是 `filled`）
   *
   * 状态名要说实话：这一轮**没有成交**，只有一个挂出去的委托。执行摘要里
   * 它必须和"已开仓"分开显示 —— 否则界面又会变成"显示有持仓而实际没有"。
   */
  /** 提交限价入场单（委托 `pendingEntries.ts`）。 */
  private async submitLimitEntry(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    ctx: {
      traderId: number;
      symbol: string;
      side: 'BUY' | 'SELL';
      quantity: number;
      price: number;
      clientOrderId: string;
      maxMarginUsd?: number;
    },
  ): Promise<ExecutionLogEntry> {
    return submitLimitEntryForTrader(this.pendingEntryCtx(), decision, snapshot, ctx);
  }

  /** 模型主动撤销未成交限价入场单（委托 `pendingEntries.ts`）。 */
  private async executeCancelPending(decision: Decision): Promise<ExecutionLogEntry> {
    return executeCancelPendingForTrader(this.pendingEntryCtx(), decision);
  }

  /** 全部平仓时批量撤掉全部未成交限价入场单（委托 `pendingEntries.ts`）。 */
  async cancelAllPendingEntries(): Promise<number> {
    return cancelAllPendingEntriesForTrader(this.pendingEntryCtx());
  }

  /**
   * **执行回执：把"刚才真的发生了什么"交回给模型，让它再决定一次。**
   *
   * ## 它补的是哪一环
   *
   * 在此之前这个循环是：
   *
   *     模型决策 → 风控 → 执行 → 记账 → 下一轮（45 分钟后）
   *
   * 也就是说**模型看不见自己动手之后发生了什么**。而有两件事只有执行完才知道：
   *
   *   · **成交价**。止损是按**决策时那个价**算出来的，而实际成交价可能差
   *     0.5% —— 止损距离跟着变，而那笔的风险画像就不一样了。真实交易员是
   *     成交之后按**实际入场价**去定保护位的。
   *   · **拒绝**。风控把它压了多少、交易所为什么拒 —— 那些现在只进执行日志，
   *     模型要等下一轮才（可能）看到。
   *
   * ## ⚠️ 为什么只允许"调保护位"与"撤单"
   *
   * 这是**刻意的限制**，它让这一轮的成本与风险都可控：
   *
   *   · 那正是**最需要回执的场景**（成交价出来了 → 按真实价定止损）；
   *   · 而这两个动作**只降低风险或持平**，不会让敞口在一轮之内反复膨胀；
   *   · 放它开新仓的话，一轮可能开出好几笔 —— 而每追问一次都是一次完整的
   *     模型调用（实测单次输入 10 万+ token），成本与敞口会一起失控。
   *
   * ## 只在"真的执行了动作"时才追问
   *
   * 大多数轮次模型什么都不做（`wait` / `hold`）。那种情况下没有回执可言 ——
   * 追问一次就是白花一次完整调用的钱，而结论只会是"我什么都没做"。
   *
   * **只追问一轮**，不递归：回执本身再产生"要不要再回执"的疑问时，
   * 答案是"不"。一轮足够拿到成交价并调整保护位。
   */
  private async followUpAfterExecution(input: {
    systemPrompt: string;
    stablePrompt: string;
    volatilePrompt: string;
    /** 这一轮已经产生的执行结果（含风控拒绝）。 */
    log: ExecutionLogEntry[];
    /** 本周期用过的行情快照，用来给回执里的价位提供上下文。 */
    progress: CycleProgress;
    /** 本轮前序 LLM 调用的首字延迟样本，回执追问并入后重新计算全局均值。 */
    ttftSamples?: number[];
    /**
     * 本轮的行情快照（按 symbol）。
     *
     * ⚠️ **回执里的 `adjust_protection` 要过风控引擎**（外部 issue #117），
     * 而引擎的棘轮校验需要 `positions`（当前止损）与 `snapshots`（现价）——
     * 所以它必须传进来，而不是在这个方法里重新拉一遍（那会多一轮网络请求，
     * 也可能与刚才执行时用的价格不一致）。
     */
    snapshots: Map<string, MarketSnapshot>;
    /**
     * 本轮的**权威**账户读数（交易所侧）。
     *
     * ⚠️ 回执里的 `adjust_protection` 要过风控引擎（外部 issue #117），
     * 而引擎的判据需要账户（保证金占用、可用余额）。用它而不是在这里重拉 ——
     * 重拉会多一次网络请求，也可能与刚才执行时用的读数不一致。
     */
    account: { equity: number; availableBalance: number; marginUsed: number };
    /** 智能托管 2.0 风控上下文（确保回执轮 adjust_protection 同步走 1.2×ATR 呼吸空间硬护栏）。 */
    managedGuard?: ManagedEntryGuardContext;
    /** 周期取消信号：手动停止或硬超时时同步中止执行回执的在途模型请求。 */
    signal?: AbortSignal;
  }): Promise<ExecutionLogEntry[]> {
    const traderId = this.deps.trader.id;

    /*
     * 挑出"模型需要立刻知道结果"的那些：
     *   1. 真实成交（`open_*` / `add_to_position` 且 `status === 'ok'`）→ 按真实成交价校准止损止盈；
     *   2. 执行失败（`status === 'failed'`）或非观望类风控拒绝（`status === 'rejected'`）→ 及时告知模型原因。
     *
     * ⚠️ 纯限价挂单提交（`status === 'submitted'`）与纯撤挂单（`cancel_pending` + `ok`）
     *    不触发追问：限价单尚未成交无需校准保护位，立刻再问一次模型既浪费调用又容易诱导模型
     *    在十几秒后把刚挂的新单自己撤掉（2026-11-25 实盘周期 #36/#37 两次实测）。
     */
    const happened = input.log.filter((entry) => {
      if (entry.status === 'failed') return true;
      if (entry.status === 'skipped' && entry.action === 'reduce_position') return true;
      if (
        entry.status === 'ok' &&
        (entry.action === 'open_long' ||
          entry.action === 'open_short' ||
          entry.action === 'add_to_position')
      ) {
        return true;
      }
      if (
        entry.status === 'rejected' &&
        entry.action !== 'wait' &&
        entry.action !== 'hold' &&
        entry.action !== 'skip'
      ) {
        return true;
      }
      return false;
    });
    if (happened.length === 0) return [];

    /*
     * P0-2 降本提速（仅智能托管 2.0 生效，保持固定策略既有追问契约不变）：
     * 执行回执轮白名单仅允许 `adjust_protection` / `cancel_pending`。
     * 当智能托管当前既无任何持仓也无任何挂单时（例如空仓新开仓被止血 B 或 Switch B 风控拒单），
     * 模型在这一轮物理上什么都做不了，直接跳过避免白耗 30–120s 延迟与全价输入 Token。
     */
    if (
      this.deps.trader.mode === 'quant' ||
      this.deps.trader.mode === 'portfolio_quant' ||
      this.deps.trader.mode === 'momentum_sniper'
    ) {
      return [];
    }
    if (this.deps.trader.mode === 'ai_managed') {
      const openNow = positionStore.open(traderId);
      const pendingNow = positionStore.pending(traderId);
      if (openNow.length === 0 && pendingNow.length === 0) return [];
    }

    const summary = happened
      .map((entry) => {
        const head =
          entry.status === 'ok'
            ? '✅ 已执行'
            : entry.status === 'submitted'
              ? '⧗ 已挂单（未成交）'
              : entry.status === 'skipped'
                ? entry.action === 'reduce_position'
                  ? '⊘ 已跳过（**本次减仓未执行，当前持仓数量 100% 未变**）'
                  : '⊘ 已跳过（**没有执行**）'
                : entry.status === 'rejected'
                  ? entry.action === 'reduce_position'
                    ? '⊘ 被风控拒绝（**本次减仓未执行，当前持仓数量 100% 未变**）'
                    : '⊘ 被风控拒绝（**没有执行**）'
                  : '⚠️ 执行失败';
        return `${head} ${entry.action} ${entry.symbol}\n   ${entry.detail}`;
      })
      .join('\n');

    /* 当前持仓与挂单的**最新**状态 —— 回执里的价位要能对上真实情况。 */
    const positions = positionStore
      .open(traderId)
      .map(
        (p) =>
          `${p.symbol} ${p.side === 'long' ? '多头' : '空头'} 数量 ${p.quantity} 入场 ${p.entry_price}` +
          ` 止损 ${p.stop_loss ?? '无'} 止盈 ${p.take_profit ?? '无'}`,
      )
      .join('\n');
    const pending = positionStore
      .pending(traderId)
      .map((p) => `${p.symbol} 挂单 ${p.entry_price}（未成交）`)
      .join('\n');

    const feedback = [
      '# 你刚才的动作结果如下',
      '',
      summary,
      '',
      '## 现在的真实状态',
      positions ? `持仓：\n${positions}` : '持仓：无',
      pending ? `挂单：\n${pending}` : '',
      '',
      '## 你现在可以做什么',
      '',
      '**只能用这两个动作**（它们不增加敞口，所以这一轮不再走那批开仓上限）：',
      '',
      '- `adjust_protection` —— **按上面的真实成交价**重新考虑止损止盈。',
      '  决策时的价位与成交价可能不同，止损距离跟着变；**这是你唯一一次在成交后',
      '  修正它的机会**，而它必须仍满足盈亏比与手续费门槛。',
      '  ⚠️ **止损只能向有利方向移动**：多头只能往上、空头只能往下。',
      '  反向移动是**主动扩大风险**（把已经锁到的浮盈交出去），风控会直接拒绝 ——',
      '  所以不要把止损往回挪，那一次调用会被记成 `rejected` 并原样回给你看。',
      '- `cancel_pending` —— 撤掉上面的挂单（如果你认为它不该再等了）。',
      '',
      '**改不了的就别写**：不要开新仓、不要加仓、不要减仓平仓 —— 那些下一轮再说。',
      '如果你认为**不需要调整**，返回空数组 `[]` 即可（那是一个完全正常的答案）。',
      '',
      '输出格式与之前**完全一样**（`<reasoning>` + `<decision>`）。',
    ]
      .filter((part) => part !== '')
      .join('\n');

    let text: string;
    let usage: {
      promptTokens: number | null;
      completionTokens: number | null;
      cachedTokens?: number | null;
      reasoningTokens?: number | null;
    };
    let followUpLatencyMs = 0;
    let followUpTtftMs: number | null | undefined;
    try {
      /*
       * 与主调用同一个消息形状（system + 稳定段 + 变动段 + 回执），
       * **前缀完全一致** —— 那让这一轮的输入能命中缓存，成本是未命中价的 1/50。
       */
      const callOpts = input.signal ? { signal: input.signal } : undefined;
      const response = this.deps.model.chat
        ? await this.deps.model.chat(
            [
              { role: 'system', content: input.systemPrompt },
              ...(input.stablePrompt.length > 0
                ? [
                    { role: 'user' as const, content: input.stablePrompt },
                    { role: 'assistant' as const, content: '（已读取当前状态与历史。）' },
                  ]
                : []),
              { role: 'user', content: input.volatilePrompt },
              { role: 'assistant', content: '（已给出决策。）' },
              { role: 'user', content: feedback },
            ],
            callOpts,
          )
        : await this.deps.model.complete(
            input.systemPrompt,
            `${input.volatilePrompt}\n\n${feedback}`,
            callOpts,
          );
      text = response.text;
      usage = response.usage;
      followUpLatencyMs = response.latencyMs;
      followUpTtftMs = response.ttftMs;
    } catch (error) {
      /*
       * 追问失败**不影响已经完成的事** —— 单已经下了、仓位已经建了、记账已经做了。
       * 这一轮只是少了"事后微调保护位"的机会，下一轮的机械保护仍然在兜底。
       */
      log.warn(`[${this.deps.trader.name}] 执行回执追问失败（不影响已完成的下单）：${(error as Error).message}`);
      return [];
    }

    /* token、耗时与首字延迟样本必须完整累计 —— 否则触发回执追问时统计会漏掉一整次模型调用。 */
    if (followUpLatencyMs > 0) {
      input.progress.aiLatencyMs += followUpLatencyMs;
    }
    if (typeof followUpTtftMs === 'number' && Number.isFinite(followUpTtftMs) && followUpTtftMs > 0) {
      const samples = input.ttftSamples ?? (input.progress.aiTtftMs ? [input.progress.aiTtftMs] : []);
      samples.push(followUpTtftMs);
      input.progress.aiTtftMs = Math.round(samples.reduce((sum, v) => sum + v, 0) / samples.length);
    }
    input.progress.promptTokens = addNullableUsage(input.progress.promptTokens, usage.promptTokens);
    input.progress.completionTokens = addNullableUsage(
      input.progress.completionTokens,
      usage.completionTokens,
    );
    input.progress.cachedTokens = addNullableUsage(
      input.progress.cachedTokens,
      usage.cachedTokens ?? null,
    );
    input.progress.reasoningTokens = addNullableUsage(
      input.progress.reasoningTokens,
      usage.reasoningTokens ?? null,
    );

    /*
     * ⚠️ **追问就记 —— 不管模型有没有真的调整。**
     *
     * 我第一版只在"模型确实调了什么"时才 emit，于是：
     *
     *   · **回执发生了、而模型回了空数组**（那是一个完全正常的答案）；
     *   · **回执压根没发生**（比如某个筛选条件把它排除了）
     *
     * ——**这两种情况在日志里长得一模一样**。而实测我正是靠日志判断"回执有没有
     * 上线"，于是那一条 0 条的日志让我怀疑了两轮。
     *
     * 那正是这个项目反复在修的那类问题：**一个观察不到的机制，等于无法验证的机制。**
     */
    this.emit(
      'info',
      `执行回执已追问（${happened.length} 条结果交回给模型）：${happened
        .map((h) => `${h.status}:${h.action} ${h.symbol}`)
        .join('、')}`,
    );

    /*
     * ⚠️ **回执路径同样需要「有决策块」这道闸门 —— 主路径有，这里原来漏了。**
     *
     * `parseDecisionResponse` 找不到 `<decision>` 时会**逐步放宽**（先试围栏代码块、
     * 再试第一个平衡的 JSON）。而这一次的回复里**带着系统提示词自己的范例**：
     * 模型在 `<reasoning>` 里回显、引用、或改写示例 JSON 是常态（提示词里就有
     * 三份完整的 `adjust_protection` / `cancel_pending` 范例）。
     *
     * 于是一段被截断的回复（回执输出很容易撞上长度上限）会让**推理文字里的
     * 范例 JSON 变成真实指令**：`adjust_protection` 会去移保护位、`cancel_pending`
     * 会真的撤单。白名单挡得住开仓，挡不住这两个 —— 而它们都会动真实挂单。
     *
     * 主路径（`analyze()`）早就用 `hasDecisionBlock()` 挡住了同一件事，
     * 这里补上同一道判据：**没有决策块 = 这一轮没有任何指令**。
     */
    if (!hasDecisionBlock(text)) {
      this.emit(
        'info',
        '执行回执的回复里没有决策块 —— 本轮不执行任何调整（避免把推理里回显的范例 JSON 当成指令）。',
      );
      return [];
    }

    const parsed = parseDecisionResponse(text, {
      candidateSymbols: new Set(positionStore.open(traderId).map((p) => p.symbol)),
      openPositions: new Map(positionStore.open(traderId).map((p) => [p.symbol, p.side as 'long' | 'short'])),
      allowUnlistedCloses: true,
      pendingSymbols: new Set(positionStore.pending(traderId).map((p) => p.symbol)),
    });

    /*
     * ⚠️ **只执行白名单里的两个动作。**
     *
     * 模型可能仍然写了开仓（提示词说了不要，但它不一定照做）。**静默丢弃它**
     * 而不是报错：这一轮的定位就是"事后微调"，而一条超出范围的决策
     * 没有产生任何后果 —— 记成 failed 反而会污染决策流。
     */
    const followed: ExecutionLogEntry[] = [];

    /*
     * ⚠️ **回执里的 `adjust_protection` 必须先过风控引擎**（外部 issue #117）。
     *
     * ## 这里原来跳过风控
     *
     * 主决策路径是 `this.risk.review(gatedDecisions, …)` → 只执行 `verdict.approved`。
     * 而回执这一轮直接 `await this.executeAdjust(decision)` —— **从未经过风控**。
     *
     * ## 为什么这条特别要紧
     *
     * `RiskEngine.reviewAdjust()` 对 `adjust_protection` 有两条**别的层都没有**的校验 ——
     * 棘轮（ratchet）：
     *
     * ```
     *   多头止损只能往上移（往下 = 主动扩大风险）
     *   空头止损只能往下移
     * ```
     *
     * 它保护的是**已经锁到的浮盈**。允许反向移动意味着模型一句话就能把
     * 靠 `applyBreakevenGuard` / 移动止损攒下来的保护**放松掉**。
     *
     * 而回执这一轮恰恰是"模型刚看完成交回报、情绪与上下文最浓"的时刻
     *（见本方法的头部注释），也是**唯一能改动止损止盈的两条路之一** ——
     * 它绕过了唯一一道方向校验。
     *
     * 且 `executeAdjust()` 内部**不记账 `adjustments`**，所以事后审计里
     * 看不出"风控曾经钳制过它" —— 违反 README 的「每一次钳制都留下记录」。
     *
     * ## 为什么只审查 adjust（而不审 cancel）
     *
     * `cancel_pending` **只降低风险**（撤掉一张挂着的入场单 = 释放一个已承诺的敞口），
     * 风控里也是"总是通过"（见 `review()` 里 `isCancelPendingAction` 那条）。
     * 所以它不必过引擎 —— 但**前提是这个判断在提示词里是准的**，见下面那处修正。
     */
    const adjustDecisions = parsed.decisions.filter((d) => isAdjustAction(d.action));
    const cancelDecisions = parsed.decisions.filter(
      (d) => !isAdjustAction(d.action) && isCancelPendingAction(d.action),
    );
    if (adjustDecisions.length > 0 || cancelDecisions.length > 0) {
      await this.withExchangeWriteLock(async () => {
        const effConfig = this.effectiveConfig();
        const freshAccount = await this.deps.broker.getAccountState().catch(() => input.account);
        const freshPositions = positionStore.open(traderId);

        let freshManagedGuard = input.managedGuard;
        if (usesManagedRadar(this.deps.trader.mode) && input.managedGuard) {
          const wideTrailFloorBySymbol = this.computeManagedWideTrailFloors(
            traderId,
            effConfig,
            freshPositions,
            input.snapshots,
          );
          freshManagedGuard = {
            ...input.managedGuard,
            wideTrailFloorBySymbol,
          };
        }

        const adjustVerdict =
          adjustDecisions.length > 0
            ? this.risk.review(adjustDecisions, {
                config: effConfig,
                account: {
                  equity: freshAccount.equity,
                  availableBalance: freshAccount.availableBalance,
                  marginUsed: freshAccount.marginUsed,
                  positionCount: freshPositions.length,
                },
                positions: new Map(
                  freshPositions.map((p) => [p.symbol, this.toPositionView(p, input.snapshots)]),
                ),
                snapshots: input.snapshots,
                minNotionalOf: (symbol) => this.deps.registry.minNotional(symbol),
                quantityFor: (symbol, notionalUsd, price) =>
                  this.deps.registry.notionalToQuantity(symbol, notionalUsd, price),
                quantityUpFor: (symbol, quantity) =>
                  this.deps.registry.roundQuantityUp(symbol, quantity),
                tickSizeOf: (symbol) => this.deps.registry.get(symbol)?.tickSize ?? null,
                entriesThisCycle: 0,
                entriesLastHour: 0,
                roundTripFeeRate: null,
                managedGuard: freshManagedGuard,
              })
            : { approved: [], rejected: [] };

        for (const rejection of adjustVerdict.rejected) {
          followed.push({
            action: rejection.decision.action,
            symbol: rejection.decision.symbol,
            status: 'rejected',
            detail: rejection.reason,
          } as ExecutionLogEntry);
        }

        for (const decision of adjustVerdict.approved) {
          if (isAdjustAction(decision.action)) {
            followed.push(await this.executeAdjust(decision));
          }
        }

        for (const decision of cancelDecisions) {
          followed.push(await this.executeCancelPending(decision));
        }
      });
    }

    for (const decision of parsed.decisions) {
      if (isAdjustAction(decision.action) || isCancelPendingAction(decision.action)) continue;
      if (
        isSkipAction(decision.action) ||
        decision.action === 'hold' ||
        decision.action === 'wait'
      ) {
        /*
         * ⚠️ **"什么都没做"不该被报成"越界"。**
         *
         * 这一轮只允许调保护位与撤单，别的动作都会被下面那条日志记成
         * "不在允许范围内，已忽略"。而 `skip` / `hold` / `wait` **本来就没有动作** ——
         * 报它们越界，等于把"我看了一圈、没有需要调的"说成一次违规。
         *
         * 提示词现在要求模型对**每一个候选标的**都留一条（不做的用 `skip`，
         * 带 `setup_score`），所以这一轮正常就会有十几条 —— 全报出来的话，
         * 日志里真正该被看见的那一两条会被淹掉。
         */
      } else {
        this.emit(
          'info',
          `执行回执那一轮里模型提出了 ${decision.action} ${decision.symbol} —— 该动作不在这一轮允许的范围内（只能调保护位或撤单），已忽略。`,
        );
      }
    }

    if (followed.length > 0) {
      this.emit(
        'info',
        `执行回执：模型在成交后主动调整了 ${followed.filter((f) => f.status === 'ok').length} 处（只能调保护位或撤单）。`,
      );
    }

    return followed;
  }

  /** Market-enter, then immediately place exchange-side protection. */
  private async executeOpen(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    maxMarginUsd?: number,
    preExecuted?: { smartResult: SmartExecutionResult; quantity: number },
  ): Promise<ExecutionLogEntry> {
    const traderId = this.deps.trader.id;
    const symbol = normalizeSymbol(decision.symbol);
    const isLong = decision.action === 'open_long';

    if (!preExecuted && !snapshot) {
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail: '该标的没有可用的行情快照。',
      };
    }

    if (!preExecuted && this.otherTraderOpenSymbolsOnAccount().has(symbol)) {
      return {
        action: decision.action,
        symbol,
        status: 'rejected',
        detail: `同账户其它机器人已持有或挂单 ${symbol}，单向持仓模式下禁止共享同一标的开仓。`,
      };
    }

    let price = snapshot?.price ?? preExecuted?.smartResult.avgPrice ?? 0;
    let quantity = preExecuted?.quantity ?? 0;
    let resolvedMarkBefore = price;

    if (!preExecuted) {
      /* --- Margin mode FIRST (before setLeverage, critical for Gate & post-restart safety) --- */
      const wantedMode =
        decision.marginMode ?? this.effectiveConfig().riskControl.marginMode;
      if (this.verifiedExchangeMarginMode.get(symbol) !== wantedMode) {
        const ok = await this.deps.broker.setMarginType(
          symbol,
          wantedMode === 'isolated' ? 'ISOLATED' : 'CROSSED',
        );
        if (ok) {
          this.verifiedExchangeMarginMode.set(symbol, wantedMode);
          this.marginSet.set(symbol, wantedMode);
        } else {
          this.emit(
            'warn',
            `${symbol} 的保证金模式未能设为${wantedMode === 'isolated' ? '逐仓' : '全仓'}（该标的可能已有持仓或挂单）—— 本次开仓继续，但这一仓的损失上限按当前模式计算。`,
          );
        }
      }

      /* --- Leverage -------------------------------------------------------- */
      const leverageResult = await this.deps.broker.setLeverage(symbol, decision.leverage);
      if (leverageResult.note) this.emit('warn', leverageResult.note);

      if (!leverageResult.ok) {
        return {
          action: decision.action,
          symbol,
          status: 'skipped',
          detail:
            `${symbol} 的杠杆未能设为风控批准的 ${decision.leverage}x` +
            `${leverageResult.note ? `（${leverageResult.note}）` : ''} —— ` +
            '无法确认实际杠杆与保证金占用，本笔不开。',
        };
      }
      const actualLeverage = Number(leverageResult.leverage);
      if (Number.isFinite(actualLeverage) && actualLeverage > 0 && actualLeverage < decision.leverage) {
        const ratio = actualLeverage / decision.leverage;
        const scaledUsd = decision.positionSizeUsd * ratio;
        const cached = this.leverageCapCache.get(symbol);
        if (cached === undefined || actualLeverage < cached) {
          this.leverageCapCache.set(symbol, actualLeverage);
        }
        this.emit(
          'warn',
          `${symbol} 交易所只接受 ${actualLeverage}x（风控批准 ${decision.leverage}x）—— ` +
            `名义已按比例从 $${decision.positionSizeUsd.toFixed(2)} 缩到 $${scaledUsd.toFixed(2)}，` +
            '保证金占用不超过风控核定值。',
        );
        const scaled: Decision = { ...decision, leverage: actualLeverage, positionSizeUsd: scaledUsd };
        delete scaled.quantity;
        decision = scaled;
      }

      /* --- Size ------------------------------------------------------------ */
      price = await this.deps.broker.getMarkPrice(symbol).catch(() => snapshot!.price);
      if (!(price > 0)) {
        return { action: decision.action, symbol, status: 'skipped', detail: '没有可用价格。' };
      }

      const sizingPrice =
        decision.entryType === 'limit' && (decision.limitPrice ?? 0) > 0
          ? (decision.limitPrice as number)
          : price;
      if (decision.quantity && decision.quantity > 0) {
        quantity = decision.quantity;
      } else {
        quantity = this.deps.registry.notionalToQuantity(symbol, decision.positionSizeUsd, sizingPrice);
      }
      const minNotional = this.deps.registry.minNotional(symbol);
      if (minNotional > 0 && quantity > 0 && quantity * sizingPrice < minNotional) {
        const bumped = this.deps.registry.roundQuantityUp(symbol, quantity);
        const bumpedMargin = (bumped * sizingPrice) / Math.max(1, decision.leverage);
        const withinMarginBudget =
          maxMarginUsd === undefined || !Number.isFinite(maxMarginUsd) || bumpedMargin <= maxMarginUsd;
        if (bumped > quantity && bumped * sizingPrice >= minNotional && withinMarginBudget) {
          this.emit(
            'info',
            `${symbol} 的数量按挂单价 ${sizingPrice} 向下取整后只有 $${(quantity * sizingPrice).toFixed(4)}` +
              `（低于交易所下限 $${minNotional}）—— 已上取一档到 ${bumped}（$${(bumped * sizingPrice).toFixed(4)}）。`,
          );
          quantity = bumped;
        }
      }
      if (quantity <= 0) {
        return {
          action: decision.action,
          symbol,
          status: 'rejected',
          detail: `名义价值 ${decision.positionSizeUsd.toFixed(2)} 在价格 ${price} 下取整后为 0 张。`,
        };
      }
    }

    const clientOrderId = makeClientId('entry', symbol);
    const side: 'BUY' | 'SELL' = isLong ? 'BUY' : 'SELL';

    if (decision.entryType === 'limit' && !preExecuted && (decision.limitPrice ?? 0) > 0) {
      return this.submitLimitEntry(decision, snapshot!, {
        traderId,
        symbol,
        side,
        quantity,
        price,
        clientOrderId,
        maxMarginUsd,
      });
    }

    const rejectBeforeMarketPlace = (detail: string) => {
      this.emit('warn', `${symbol} ${detail}`);
      this.recordOrder({
        traderId,
        exchangeOrderId: null,
        clientOrderId,
        symbol,
        side,
        type: 'MARKET',
        purpose: 'entry',
        quantity,
        price: null,
        triggerPrice: null,
        status: 'REJECTED',
        avgPrice: null,
        filledQty: 0,
        error: detail,
      });
      return { action: decision.action, symbol, status: 'rejected' as const, detail };
    };

    if (!preExecuted) {
      const markBefore = await this.deps.broker.getMarkPrice(symbol).catch(() => 0);
      resolvedMarkBefore = markBefore;
      if (decision.stopLoss && decision.stopLoss > 0) {
        const exitSide: 'BUY' | 'SELL' = isLong ? 'SELL' : 'BUY';
        if (
          markBefore > 0 &&
          !this.deps.registry.isValidTrigger(decision.stopLoss, 'STOP_MARKET', exitSide, markBefore)
        ) {
          return rejectBeforeMarketPlace(
            `开仓前止损已失效：触发价 ${decision.stopLoss} 位于当前标记价 ${markBefore} 的错误一侧` +
              '（挂上去会立即触发），说明这笔的入场论点在执行前已被市场否定，**本次不开仓**。' +
              '（这样比"开了再立刻平掉"少付一次往返手续费。）',
          );
        }
      }

      /* Switch B：市价入场前重查实时标记价，拦截不利滑点追单及反向逼近止损导致缓冲塌缩的失真单。 */
      const refPrice = snapshot!.price;
      const minNotional = this.deps.registry.minNotional(symbol);
      if (markBefore > 0 && refPrice > 0) {
        const adverseDrift = isLong ? markBefore - refPrice : refPrice - markBefore;
        const adverseDriftPct = (adverseDrift / refPrice) * 100;
        const maxDriftPct = isMajorSymbol(symbol) ? 0.8 : 1.5;
        const stopDist = decision.stopLoss && decision.stopLoss > 0 ? Math.abs(refPrice - decision.stopLoss) : 0;
        const stopEaten = stopDist > 0 && adverseDrift > stopDist * 0.5;
        if (adverseDriftPct > maxDriftPct || stopEaten) {
          return rejectBeforeMarketPlace(
            `市价入场滑点漂移门禁拦截：决策参考价 ${refPrice}，实时标记价 ${markBefore}，` +
              `不利漂移 ${adverseDriftPct.toFixed(2)}%（阈值 ${maxDriftPct}%` +
              `${stopDist > 0 ? `，已侵蚀止损距 ${((adverseDrift / stopDist) * 100).toFixed(1)}% / 上限 50%` : ''}）—— 拒绝追单。`,
          );
        }

        const towardSlDrift = -adverseDrift;
        const towardSlDriftPct = (towardSlDrift / refPrice) * 100;
        const maxTowardSlDriftPct = maxDriftPct * 1.5;
        const slBufferCollapsed = stopDist > 0 && towardSlDrift > stopDist * 0.5;
        if (towardSlDrift > 0 && (slBufferCollapsed || towardSlDriftPct > maxTowardSlDriftPct)) {
          return rejectBeforeMarketPlace(
            `市价入场反向逼近止损门禁拦截：决策参考价 ${refPrice}，实时标记价 ${markBefore}，` +
              `向止损方向漂移 ${towardSlDriftPct.toFixed(2)}%（阈值 ${maxTowardSlDriftPct.toFixed(2)}%` +
              `${stopDist > 0 ? `，已压缩止损缓冲 ${((towardSlDrift / stopDist) * 100).toFixed(1)}% / 上限 50%` : ''}）—— 入场论点已失真，拒绝发单。`,
          );
        }

        if (decision.stopLoss && decision.stopLoss > 0) {
          const oldStopDist = Math.abs(refPrice - decision.stopLoss);
          const liveStopDist = Math.abs(markBefore - decision.stopLoss);
          if (adverseDrift > 0 && oldStopDist > 0 && liveStopDist > oldStopDist * 1.01) {
            const scaledNotional = quantity * (oldStopDist / liveStopDist) * markBefore;
            const shrunkQty = this.deps.registry.notionalToQuantity(symbol, scaledNotional, markBefore);
            if (shrunkQty <= 0 || (minNotional > 0 && shrunkQty * markBefore < minNotional)) {
              return rejectBeforeMarketPlace(
                `市价入场不利漂移缩量后低于最小下单额：参考价 ${refPrice} → 标记价 ${markBefore}，` +
                  `按风险上限等比收紧数量 ${quantity} → ${shrunkQty} 后名义低于 $${minNotional}，拒绝超风险开仓。`,
              );
            }
            if (shrunkQty < quantity) {
              this.emit(
                'info',
                `${symbol} 市价不利漂移（${refPrice} → ${markBefore}），自动收紧下单数量 ${quantity} → ${shrunkQty} 以严守单笔风险上限。`,
              );
              quantity = shrunkQty;
            }
          }
        }
      }
    }

    /* 智能托管实盘吃单滑点保护：改发带 0.25%(主流)/0.30%(山寨) 上限的可成交 LIMIT IOC，薄盘砸超直接撤销不接盘。 */
    const useMakerFirst = preExecuted !== undefined || shouldUseMakerFirst(decision);
    const iocSlipCapRate = isMajorSymbol(symbol) ? 0.0025 : 0.003;
    let entryOrderType: 'MARKET' | 'LIMIT' = 'MARKET';
    let entryLimitPrice: number | null = null;
    if (
      !useMakerFirst &&
      usesManagedRadar(this.deps.trader.mode) &&
      !this.isDryRun &&
      resolvedMarkBefore > 0 &&
      typeof this.deps.registry.roundLimitPrice === 'function' &&
      this.deps.registry.get(symbol)
    ) {
      const rawCap = isLong ? resolvedMarkBefore * (1 + iocSlipCapRate) : resolvedMarkBefore * (1 - iocSlipCapRate);
      let capped = this.deps.registry.roundLimitPrice(symbol, rawCap, isLong ? 'down' : 'up');
      if (!(capped > 0) || (isLong ? capped < resolvedMarkBefore : capped > resolvedMarkBefore)) {
        capped = this.deps.registry.roundLimitPrice(symbol, rawCap, isLong ? 'up' : 'down');
      }
      if (capped > 0) {
        entryOrderType = 'LIMIT';
        entryLimitPrice = capped;
      }
    }

    try {
      let filledQty = 0;
      let entryPrice = price;
      let entryOrderId = '';
      let smartResult: SmartExecutionResult | null = null;

      if (useMakerFirst) {
        if (preExecuted) {
          smartResult = preExecuted.smartResult;
        } else {
          const legController = new AbortController();
          const unregisterLeg = this.registerActiveMakerLeg(symbol, legController);
          try {
            smartResult = await executeMakerFirstOrder(this.smartExecutionCtx(), {
              symbol,
              side,
              quantity,
              purpose: 'entry',
              isEntry: true,
              reduceOnly: false,
              leverage: decision.leverage,
              fallbackPrice: resolvedMarkBefore > 0 ? resolvedMarkBefore : price,
              clientOrderIdPrefix: 'entry',
              signal: legController.signal,
            });
          } finally {
            unregisterLeg();
          }
        }
        filledQty = smartResult.filledQty;
        entryPrice = smartResult.avgPrice || price;
        entryOrderId = smartResult.firstFilledOrderId || smartResult.orderId;

        if (!(filledQty > 0)) {
          this.emit(
            'warn',
            `${symbol} Maker 优先开仓在 ${smartResult.status} 状态下没有确认成交，本次不建仓；下一轮对账会以交易所的实际持仓为准。`,
          );
          return {
            action: decision.action,
            symbol,
            status: smartResult.outcome === 'skipped' ? 'skipped' : 'failed',
            detail: `Maker 优先开仓未确认成交（状态 ${smartResult.status}），未建仓，等待对账。`,
            ...(entryOrderId ? { orderId: entryOrderId } : {}),
          };
        }

        // P0 零裸仓修复：撤后状态不明但已知 filledQty > 0，仍必须继续插入持仓并挂出+验证 STOP_MARKET！
        if (smartResult.ambiguous) {
          this.emit(
            'warn',
            `[P0零裸仓保护] ${symbol} Maker 入场撤后状态不明（${smartResult.ambiguousReason ?? '待对账'}），` +
              `仍按已确认成交量 ${filledQty} 立即建仓并挂出 STOP_MARKET 保护单！`,
          );
        }
      } else {
        const placed = await this.deps.broker.placeOrder(
          entryOrderType === 'LIMIT' && entryLimitPrice !== null
            ? {
                symbol,
                side,
                type: 'LIMIT',
                quantity,
                price: entryLimitPrice,
                timeInForce: 'IOC',
                clientOrderId,
              }
            : {
                symbol,
                side,
                type: 'MARKET',
                quantity,
                clientOrderId,
              },
        );

        const filled = await this.deps.broker.waitForFill(placed);

        /*
         * ⚠️ **不能拿「请求的数量」冒充「成交的数量」。**
         *
         * 现在的做法：**交易所说什么就是什么**。它报了 0 就按 0 记，并把这一笔
         * 标成失败交给对账；绝不用本地的意图去填补交易所的事实。
         */
        filledQty = filled.executedQty;
        entryOrderId = filled.id;
        const rawEntryPrice = filled.avgPrice || price;
        const entrySlip =
          this.isDryRun && isAiNative(this.deps.trader.mode) && filledQty > 0
            ? await applyAiNativePaperSlippage({
                market: this.deps.market,
                symbol,
                side,
                basePrice: rawEntryPrice,
                notionalUsd: filledQty * rawEntryPrice,
              })
            : { fillPrice: rawEntryPrice, slippageBps: 0 };
        entryPrice = entrySlip.fillPrice;
        if (entrySlip.slippageBps > 0) {
          this.emit(
            'info',
            `[AI原生·模拟滑点] ${symbol} 市价开仓计入盘口滑点 ${entrySlip.slippageBps.toFixed(1)} bps（${rawEntryPrice} → ${entryPrice}）`,
          );
        }

        if (!(filledQty > 0)) {
          const iocSlipSkipped =
            entryOrderType === 'LIMIT' &&
            (filled.status === 'EXPIRED' ||
              filled.status === 'EXPIRED_IN_MATCH' ||
              filled.status === 'CANCELED');
          this.recordOrder({
            traderId,
            exchangeOrderId: filled.id,
            clientOrderId,
            symbol,
            side,
            type: entryOrderType,
            purpose: 'entry',
            quantity,
            price: entryLimitPrice,
            triggerPrice: null,
            status: filled.status,
            avgPrice: null,
            filledQty: 0,
            raw: filled.raw,
          });
          if (iocSlipSkipped) {
            const capPctText = (iocSlipCapRate * 100).toFixed(2);
            this.emit(
              'warn',
              `[IOC滑点保护] ${symbol} 盘口吃单滑点超过上限 ${capPctText}%（限价 ${entryLimitPrice}，标记价 ${resolvedMarkBefore}），委托已自动撤销，本次未建仓。`,
            );
            return {
              action: decision.action,
              symbol,
              status: 'skipped',
              detail: `IOC 滑点保护撤单（上限 ${capPctText}%，限价 ${entryLimitPrice}，标记价 ${resolvedMarkBefore}），拒绝薄盘追滑。`,
              orderId: filled.id,
            };
          }
          this.emit(
            'warn',
            `${symbol} 的开仓单在 ${filled.status} 状态下没有确认成交，本次不建仓；下一轮对账会以交易所的实际持仓为准。`,
          );
          return {
            action: decision.action,
            symbol,
            status: 'failed',
            detail: `开仓单未确认成交（状态 ${filled.status}），未建仓，等待对账。`,
            orderId: filled.id,
          };
        }

        /*
         * ⚠️ **开仓手续费要自己查一次** —— 下单响应里没有它，而订单列表要显示、
         * 总账校验也要用它。见 `entryFeeFor` 的说明。
         */
        const entryFee = await this.entryFeeFor(symbol, filled.id);
        const margin = marginOf(entryPrice, filledQty, decision.leverage);

        this.recordOrder({
          traderId,
          exchangeOrderId: filled.id,
          clientOrderId,
          symbol,
          side,
          type: entryOrderType,
          purpose: 'entry',
          quantity,
          price: entryLimitPrice,
          triggerPrice: null,
          status: filled.status,
          avgPrice: entryPrice,
          filledQty,
          fee: entryFee,
          marginUsed: margin,
          raw: filled.raw,
        });
      }

      const notional = filledQty * entryPrice;
      const margin = marginOf(entryPrice, filledQty, decision.leverage);

      /*
       * Record the position **before** protection is attempted.
       *
       * If the stop cannot be established, the position is immediately flattened,
       * and that flatten is a real account event that must be booked in `trades`
       * (§2.3). The booking path needs a local row to close, and — more
       * importantly — an unprotected position that exists at the exchange must
       * never be invisible to the local books: that is exactly the state in which
       * a stop-out would go unrecorded and the console would claim a PnL the
       * account does not have. Nothing here trades without the stop: the only
       * difference is that the row exists one step earlier.
       */
      const openPosition = {
        traderId,
        symbol,
        side: (isLong ? 'long' : 'short') as 'long' | 'short',
        quantity: filledQty,
        entryPrice,
        leverage: decision.leverage,
        liquidationPrice: null,
        marginUsed: margin,
        stopLoss: null as number | null,
        takeProfit: null as number | null,
        stopOrderId: null as string | null,
        tpOrderId: null as string | null,
        openReasoning: decision.reasoning,
        /*
         * **情报归因**（见 `db/schema.ts` M17）—— 归因链的中间一环。
         *
         * 与限价那条路径同一个字段、同一个来源（裁决官标注 + 已校验）。
         * **两条开仓路径都要写它** —— 否则市价开仓的成交会永远没有归因，
         * 而 `signalHealth` 会以为"这个消息面信号从没被用过"。
         */
        ...(decision.intelKeys !== undefined ? { intelKeys: decision.intelKeys } : {}),
        /*
         * ⚠️ **入场单号必须落在这里**（2026-10-03 实测抓到）。
         *
         * 这一行原来没有 `entryOrderId`，于是市价开的仓位在 `positions` 里
         * `entry_order_id` 是 NULL。而总账校验的"未平仓持有成本"恰恰是**按它**
         * 去 `orders.fee` 求和的（`openEntryCosts(traderId, entryOrderIds)`）——
         * 取不到 ⇒ 那一项恒为 0 ⇒ 「账目与交易所对不上」每轮报一次**假差额**。
         *
         * 实测现场：`#286`（ZECUSDT 市价空）`entry_order_id = NULL`，而它对应的
         * 订单 `#1010` 明明记着 `fee = 0.0393888` —— 而 `ledger_check` 的
         * `openEntryFees = 0`、`gap = 0.039389`，**与那笔手续费一字不差**。
         *
         * （限价单那条路径（`promotePendingEntry`）本来就有单号，所以这个洞只在
         * 市价开仓上；两处都写才是对的。）
         */
        entryOrderId: entryOrderId || null,
      };
      positionStore.insert(openPosition);
      this.bindThesisOnOpen({
        symbol: openPosition.symbol,
        side: openPosition.side,
        entryPrice: openPosition.entryPrice,
        stopLoss: decision.stopLoss ?? openPosition.stopLoss,
        reasoning: openPosition.openReasoning,
      });

      /* --- Exchange-side protection ------------------------------------- */
      // Order matters: the stop goes on first and is verified. If protection
      // cannot be placed the position is closed immediately rather than left
      // naked — an unprotected leveraged position is the worst state to be in.
      const exitSide: 'BUY' | 'SELL' = isLong ? 'SELL' : 'BUY';

      /*
       * ⚠️ **挂这一批保护单之前，先撤掉该标的已有的条件单。**
       *
       * 币安不允许同一仓位存在两张条件单，而**最容易踩的形态是"上一张单已经过期了"**
       * —— 过期的 Algo 单在交易所那边仍然占着名额。实测三次完全相同的序列：
       * 开仓挂上保护单 → 交易所报 `EXPIRED` → 模型想移动保护位 → 重挂撞 `-4130`
       * → 判成"保护单缺失" → **把仓位提前平掉**（三次都恰好盈利，纯属运气）。
       *
       * 撤单必须在**这一批之前**、而不是在 `placeProtection` 内部：那一次调用
       * 要连着挂止损和止盈，在内部撤会把刚挂好的止损一起撤掉（实测报过
       * 「没有可触发的止损单」）。
       */
      await this.cancelSymbolOrdersRespectingPeers(symbol, 'model_adjust', (otherOwned, msg) => {
        this.emit(
          'warn',
          otherOwned
            ? `${symbol} 挂保护单前撤本机旧单失败（不影响后续尝试）：${msg}`
            : `${symbol} 挂保护单前撤旧单失败（不影响后续尝试）：${msg}`,
        );
      });

      let stopOrderId: string | null = null;
      let storedStop: number | null = decision.stopLoss && decision.stopLoss > 0 ? decision.stopLoss : null;
      let stopFailureDetail = '止损挂单失败，已立即平掉该仓位。';

      if (decision.stopLoss && decision.stopLoss > 0) {
        /*
         * A stop that sits on the *wrong* side of the current market is not a
         * stopped-out trade, it is a trade whose thesis died: the mark price
         * already crossed the level the risk engine approved. Binance rejects
         * such an order with `-2021 Order would immediately trigger`, and a
         * stop that triggers the instant it is placed protects nothing at all —
         * it is a market exit with extra steps.
         *
         * This is what the price drift between the risk engine's snapshot and
         * execution produces. `roundTriggerPrice` must not paper over it by
         * nudging the trigger to the other side of the market: that would silently
         * place a stop at a *different* level than the one the risk engine sized
         * the trade around, i.e. it would widen the stop to make the order
         * placeable. §4.2 forbids exactly that.
         *
         * So the answer is the honest one: the entry's thesis is already
         * invalidated, flatten it now. That is a loss either way — the price has
         * already moved through the stop — and paying one market exit is strictly
         * better than holding an unprotected leveraged position while pretending
         * a stop exists.
         */
        const markNow = await this.deps.broker.getMarkPrice(symbol).catch(() => 0);
        if (
          markNow > 0 &&
          !this.deps.registry.isValidTrigger(decision.stopLoss, 'STOP_MARKET', exitSide, markNow)
        ) {
          stopFailureDetail =
            `止损触发价 ${decision.stopLoss} 已位于当前标记价 ${markNow} 的错误一侧（挂上去会立即触发、等于没有保护），` +
            '入场逻辑已失效，已立即平掉该仓位。';
          this.emit('error', `${symbol} ${stopFailureDetail}`);
          this.recordOrder({
            traderId,
            exchangeOrderId: null,
            clientOrderId: makeClientId('stop_loss', symbol),
            symbol,
            side: exitSide,
            type: 'STOP_MARKET',
            purpose: 'stop_loss',
            quantity: filledQty,
            price: null,
            triggerPrice: decision.stopLoss,
            status: 'REJECTED',
            avgPrice: null,
            filledQty: 0,
            error: stopFailureDetail,
          });
        } else {
          const stopRes = await this.placeProtection({
            symbol,
            side: exitSide,
            type: 'STOP_MARKET',
            triggerPrice: decision.stopLoss,
            purpose: 'stop_loss',
            traderId,
            quantity: filledQty,
          });
          if (stopRes) {
            stopOrderId = stopRes.id;
            storedStop = stopRes.triggerPrice ?? decision.stopLoss;
          }
        }
      }

      if (!stopOrderId && this.effectiveConfig().riskControl.requireStopLoss) {
        this.emit(
          'error',
          `无法为 ${symbol} 挂上止损。为避免留下无保护的杠杆敞口，立即平掉该仓位。`,
        );
        const flatten = await this.emergencyFlatten(symbol, filledQty, exitSide, traderId);
        const localPosition = positionStore.getOpenBySymbol(traderId, symbol);
        if (localPosition && flatten) {
          await this.bookClosedPosition(
            localPosition,
            'protection_unavailable',
            flatten.avgPrice,
            flatten.fee,
            new Date().toISOString(),
            this.entryFeeExtra(flatten.entryFee),
          );
        } else if (localPosition) {
          this.emit(
            'warn',
            `${symbol} 的紧急平仓未获确认，本轮不记账（本地持仓保留），交给下一轮对账处理。`,
          );
        } else if (flatten) {
          this.emit(
            'info',
            `${symbol} 保护失败后的紧急平仓已由对账干净结清本地账本。`,
          );
        } else {
          this.emit(
            'error',
            `${symbol} 已紧急平仓，但本地找不到对应的持仓记录，这一笔无法入账。`,
          );
        }
        return {
          action: decision.action,
          symbol,
          status: 'failed',
          detail: stopFailureDetail,
        };
      }

      let tpOrderId: string | null = null;
      let storedTarget: number | null = null;
      if (decision.takeProfit && decision.takeProfit > 0) {
        const tpRes = await this.placeProtection({
          symbol,
          side: exitSide,
          type: 'TAKE_PROFIT_MARKET',
          triggerPrice: decision.takeProfit,
          purpose: 'take_profit',
          traderId,
          quantity: filledQty,
        });
        if (tpRes?.filledImmediately) {
          const immediate = await this.trySettleImmediateMakerTp({
            symbol,
            tpRes,
            expectedQty: filledQty,
            storedStop,
            cancelStopFirst: Boolean(stopOrderId),
            fallbackPrice: decision.takeProfit,
          });
          if (immediate.settled) {
            tradeEvents.record(traderId, symbol, 'entry');
            this.emit(
              'info',
              `已开仓 ${symbol} ${isLong ? '多头' : '空头'} ${filledQty} @ ${entryPrice}，GTC 限价止盈立即成交 @ ${immediate.fillPrice}，已结清平仓。`,
            );
            return {
              action: decision.action,
              symbol,
              status: 'ok',
              detail: `已开仓 ${filledQty} @ ${entryPrice} 且止盈限价单立即成交 @ ${immediate.fillPrice}，已结清回合。`,
              orderId: entryOrderId,
              notionalUsd: notional,
              marginUsed: margin,
              ...(decision.adjustments.length > 0 ? { adjustments: decision.adjustments } : {}),
            };
          }
        } else if (tpRes) {
          tpOrderId = tpRes.id;
          storedTarget = tpRes.price ?? tpRes.triggerPrice ?? decision.takeProfit;
        }
      }

      positionStore.setProtection(
        traderId,
        symbol,
        storedStop,
        tpOrderId ? storedTarget : null,
        stopOrderId,
        tpOrderId,
      );

      tradeEvents.record(traderId, symbol, 'entry');

      if (smartResult) {
        this.recordSmartExecutionTelemetry({
          symbol,
          action: decision.action,
          purpose: 'entry',
          policy: 'maker_first',
          makerQty: smartResult.makerQty,
          takerQty: smartResult.takerQty,
          makerNotionalUsd: smartResult.makerNotionalUsd,
          takerNotionalUsd: smartResult.takerNotionalUsd,
          urgentMarketNotionalUsd: smartResult.urgentMarketNotionalUsd,
          estimatedFeeSavedUsd: smartResult.estimatedFeeSavedUsd,
          outcome: smartResult.outcome,
          atMs: Date.now(),
        });
      } else if (isPortfolioQuant(this.deps.trader.mode)) {
        this.recordSmartExecutionTelemetry({
          symbol,
          action: decision.action,
          purpose: 'entry',
          policy: 'market',
          makerQty: 0,
          takerQty: filledQty,
          makerNotionalUsd: 0,
          takerNotionalUsd: 0,
          urgentMarketNotionalUsd: notional,
          estimatedFeeSavedUsd: 0,
          outcome: 'urgent_market',
          atMs: Date.now(),
        });
      }

      this.emit(
        'info',
        `已开仓 ${symbol} ${isLong ? '多头' : '空头'} ${filledQty} @ ${entryPrice}（${decision.leverage}x，保证金 $${margin.toFixed(2)}）止损 ${storedStop ?? '无'} 止盈 ${(tpOrderId ? storedTarget : null) ?? '无'}` +
          (smartResult ? this.buildSmartExecutionNote(smartResult) : ''),
      );

      // V4 组合量化例行调仓跳过逐腿 TG 推送（防 10 腿刷屏，由周期汇总卡统一播报）。
      if (!isPortfolioQuant(this.deps.trader.mode)) {
        getTelegramNotifier()?.notifyPositionOpen({
          traderId,
          traderName: this.deps.trader.name,
          dryRun: this.isDryRun,
          symbol,
          side: isLong ? 'long' : 'short',
          leverage: decision.leverage,
          entryPrice,
          notionalUsd: notional,
          marginUsed: margin,
          stopLoss: storedStop ?? null,
          takeProfit: tpOrderId ? (storedTarget ?? null) : null,
          equity: equityStore.latest(traderId)?.equity ?? this.deps.trader.initialEquity,
          ...(decision.playbook ? { playbook: decision.playbook } : {}),
        });
      }

      const adjustments =
        decision.adjustments.length > 0 ? ` 运行时调整：${decision.adjustments.join(' ')}` : '';

      return {
        action: decision.action,
        symbol,
        status: 'ok',
        detail:
          `已开仓${isLong ? '多头' : '空头'} ${filledQty} @ ${entryPrice}。` +
          (smartResult ? this.buildSmartExecutionNote(smartResult) : '') +
          adjustments,
        orderId: entryOrderId,
        notionalUsd: notional,
        marginUsed: margin,
        ...(decision.adjustments.length > 0 ? { adjustments: decision.adjustments } : {}),
      };
    } catch (error) {
      if (!useMakerFirst) {
        this.recordOrder({
          traderId,
          exchangeOrderId: null,
          clientOrderId,
          symbol,
          side,
          type: 'MARKET',
          purpose: 'entry',
          quantity,
          price: null,
          triggerPrice: null,
          status: 'REJECTED',
          avgPrice: null,
          filledQty: 0,
          error: (error as Error).message,
        });
      }
      throw error;
    }
  }

  /**
   * Place a `closePosition=true` stop or target on the Algo Order API.
   *
   * `closePosition` is preferred over a sized `reduceOnly` order because it
   * always covers the full position however the size drifts, and cannot be left
   * behind as a partial residual. Binance forbids combining it with `quantity`,
   * which the broker strips automatically.
   */
  /**
   * 挂一张保护单（止损或止盈）。
   *
   * ## ⚠️ 调用方必须在**挂这一批之前**先撤掉该标的的旧条件单
   *
   * 币安不允许同一仓位存在两张条件单 —— 撞上就是 `-4130`（原文：「该仓位已有
   * 止损或止盈单，不能重复挂」）。而**最容易踩的形态是"上一张单已经过期了"**：
   * 实测三次完全相同的序列：
   *
   * ```
   * 06:22:17  stop_loss    EXPIRED   单号 3000002207017212   ← 交易所报"已过期"
   *    ...    （2 小时 52 分后，模型决定移动保护位）
   * 09:14:37  stop_loss    REJECTED  -4130「已有止损单」      ← 挂不上
   * 09:14:38  exit         FILLED                            ← 判"保护单缺失"→ 立即平仓
   * ```
   *
   * 也就是说：**过期的 Algo 单在交易所那边仍然占着那个名额**，而本地看它
   * `EXPIRED` 就以为可以挂新的了。于是连续三次"移动保护位"都变成**把仓位提前
   * 平掉**（三次都恰好是盈利的，纯属运气）。
   *
   * **但不能在这个函数里撤** —— 它被调用 8 次，而其中 4 次是"止损 + 止盈"
   * 成对出现的：在挂止盈时撤一次，会把**刚刚挂好的止损**一起撤掉。实测这么写过
   * 一次，测试立刻报「没有可触发的止损单」。撤单属于**批次**，不属于单张。
   *
   * `replaceProtection` 那条路径（保本止损）一直是"先撤旧、再挂新"，
   * 开仓路径与另外两处漏了 —— 撤单加在它们的**第一张之前**。
   */
  /** 统一挂保护单入口（委托 `protectionFlow.ts`）。 */
  private async placeProtection(
    input: PlaceProtectionInput,
  ): Promise<PlaceProtectionResult | null> {
    return placeProtectionForTrader(this.protectionFlowCtx(), input);
  }

  /** 为 `momentum_sniper` 实盘挂出原生 `LIMIT GTX` 45% reduceOnly Maker TP1（委托 `protectionFlow.ts`）。 */
  private async placeSniperMakerTp1(input: {
    symbol: string;
    side: 'long' | 'short';
    tp1Price: number;
    tp1Qty: number;
    traderId: number;
    onFailure?: (reason: string) => void;
  }): Promise<PlaceProtectionResult | null> {
    return placeSniperMakerTp1ForTrader(this.protectionFlowCtx(), input);
  }

  /**
   * 实盘原生 `LIMIT GTX` 45% Maker TP1 成交后的幂等账本同步：
   * - 更新 `orders` 为 FILLED（回填交易所 2bp Maker 费）；
   * - 委托 `executeReduce(..., preExecuted)` 单一写账入口记入 `manual_partial` 成交并原子更新剩余仓位与 BE+ 保护（严守 `closeBookingLedger`）。
   */
  private async syncSniperNativeTp1Fill(input: {
    symbol: string;
    orderId: string;
    filledQty: number;
    avgPrice: number;
    preFillQty: number;
    bePlusSl: number;
    tp2Price: number;
  }): Promise<void> {
    const traderId = this.deps.trader.id;
    const sym = normalizeSymbol(input.symbol);
    const local = positionStore.getOpenBySymbol(traderId, sym);
    if (!local || !(input.filledQty > 0)) return;

    let alreadyBooked = false;
    try {
      alreadyBooked =
        getDb().get<{ id: number }>(
          'SELECT id FROM trades WHERE trader_id = ? AND exit_order_id = ? LIMIT 1',
          traderId,
          input.orderId,
        ) !== undefined;
    } catch {
      alreadyBooked = false;
    }

    const exitFee = !this.isDryRun ? await this.feeForOrder(sym, input.orderId) : 0;
    const tp1OrderRow = orderStore.findByExchangeOrderId(traderId, input.orderId);
    if (tp1OrderRow && !TERMINAL_ORDER_STATUSES.includes(tp1OrderRow.status)) {
      orderStore.update(tp1OrderRow.id, {
        status: 'FILLED',
        avgPrice: input.avgPrice,
        filledQty: input.filledQty,
        ...(exitFee !== 0 ? { fee: exitFee } : {}),
      });
    }
    if (alreadyBooked) return;

    // 若对账先一步将 local.quantity 缩减到余仓量，先复原到成交前数量再由 executeReduce 统一扣减并入账
    if (input.preFillQty > local.quantity + input.filledQty * 0.5) {
      positionStore.resize(traderId, sym, {
        quantity: input.preFillQty,
        entryPrice: local.entry_price,
        marginUsed: (input.preFillQty * local.entry_price) / Math.max(local.leverage, 1),
      });
    }

    const makerNotional = input.filledQty * input.avgPrice;
    const syntheticSmart: SmartExecutionResult = {
      orderId: input.orderId,
      firstFilledOrderId: input.orderId,
      filledOrderIds: [input.orderId],
      filledQty: input.filledQty,
      avgPrice: input.avgPrice,
      makerQty: input.filledQty,
      takerQty: 0,
      makerNotionalUsd: makerNotional,
      takerNotionalUsd: 0,
      urgentMarketNotionalUsd: 0,
      totalFee: exitFee,
      estimatedFeeSavedUsd: makerNotional * 0.0003,
      status: 'FILLED',
      outcome: 'maker_full',
      driftCapped: false,
      ambiguous: false,
    };

    await this.executeReduce(
      {
        symbol: sym,
        action: 'reduce_position',
        leverage: local.leverage,
        positionSizeUsd: Number(makerNotional.toFixed(2)),
        quantity: input.filledQty,
        stopLoss: input.bePlusSl > 0 ? input.bePlusSl : local.stop_loss,
        takeProfit: input.tp2Price > 0 ? input.tp2Price : local.take_profit,
        confidence: 100,
        riskUsd: 0,
        reasoning: `原生 LIMIT GTX Maker TP1(${input.avgPrice}) 45% 成交同步`,
        reducePercent: 45,
        reduceQuantity: input.filledQty,
        setupScore: null,
        setupScoreBasis: '',
        adjustments: [],
      },
      {
        smartResult: syntheticSmart,
        expectedQty: input.filledQty,
        refPrice: input.avgPrice,
      },
    );
  }

  /**
   * 动量狙击（#314 P0-2）跨盘口限价入场（`crossing_limit`）：
   * - 以 `meta.limitCapPrice`（封顶 `maxSlipTicks` / `≤maxSlipBps` 滑点）提交 `LIMIT GTC` 订单；
   * - 正常盘口立即吃单成交（滑点硬封顶）并即刻挂出止损 + 止盈保护单（零裸仓）；
   * - 遭遇突发垂直尖刺导致现价已跑过 `limitCapPrice` 时**不追单**，自动静默保留为回踩限价挂单（返回 `submitted` 写入 `pending`），
   *   交由狙击 30s 守卫按 TP1 踏空 / SL 失效 / 120m 超时闭环托管。
   */
  private async executeCrossingLimit(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    maxMarginUsd: number | undefined,
    meta: { maxSlipTicks: number; maxSlipBps: number; limitCapPrice: number },
  ): Promise<ExecutionLogEntry> {
    const traderId = this.deps.trader.id;
    const symbol = normalizeSymbol(decision.symbol);
    const isLong = decision.action === 'open_long';
    const side: 'BUY' | 'SELL' = isLong ? 'BUY' : 'SELL';
    const exitSide: 'BUY' | 'SELL' = isLong ? 'SELL' : 'BUY';

    if (!snapshot) {
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail: '该标的没有可用的行情快照。',
      };
    }
    if (this.otherTraderOpenSymbolsOnAccount().has(symbol)) {
      return {
        action: decision.action,
        symbol,
        status: 'rejected',
        detail: `同账户其它机器人已持有或挂单 ${symbol}，单向持仓模式下禁止共享同一标的开仓。`,
      };
    }

    const wantedMode = decision.marginMode ?? this.effectiveConfig().riskControl.marginMode;
    if (this.verifiedExchangeMarginMode.get(symbol) !== wantedMode) {
      const ok = await this.deps.broker.setMarginType(
        symbol,
        wantedMode === 'isolated' ? 'ISOLATED' : 'CROSSED',
      );
      if (ok) {
        this.verifiedExchangeMarginMode.set(symbol, wantedMode);
        this.marginSet.set(symbol, wantedMode);
      }
    }

    const leverageResult = await this.deps.broker.setLeverage(symbol, decision.leverage);
    if (leverageResult.note) this.emit('warn', leverageResult.note);
    if (!leverageResult.ok) {
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail: `${symbol} 的杠杆未能设为风控批准的 ${decision.leverage}x，本笔跨盘口限价不开。`,
      };
    }
    const actualLeverage = Number(leverageResult.leverage);
    if (Number.isFinite(actualLeverage) && actualLeverage > 0 && actualLeverage < decision.leverage) {
      const ratio = actualLeverage / decision.leverage;
      const scaledUsd = decision.positionSizeUsd * ratio;
      const cached = this.leverageCapCache.get(symbol);
      if (cached === undefined || actualLeverage < cached) {
        this.leverageCapCache.set(symbol, actualLeverage);
      }
      const scaled: Decision = { ...decision, leverage: actualLeverage, positionSizeUsd: scaledUsd };
      delete scaled.quantity;
      decision = scaled;
    }

    const markBefore = await this.deps.broker.getMarkPrice(symbol).catch(() => snapshot.price);
    const refPrice = markBefore > 0 ? markBefore : snapshot.price;
    if (!(refPrice > 0)) {
      return { action: decision.action, symbol, status: 'skipped', detail: '没有可用价格。' };
    }

    const rawCap = meta.limitCapPrice > 0 ? meta.limitCapPrice : (decision.limitPrice ?? refPrice);
    const capPrice =
      typeof this.deps.registry.roundLimitPrice === 'function'
        ? this.deps.registry.roundLimitPrice(symbol, rawCap, isLong ? 'down' : 'up') || rawCap
        : rawCap;

    let quantity =
      decision.quantity && decision.quantity > 0
        ? decision.quantity
        : this.deps.registry.notionalToQuantity(symbol, decision.positionSizeUsd, capPrice);
    const minNotional = this.deps.registry.minNotional(symbol);
    if (minNotional > 0 && quantity > 0 && quantity * capPrice < minNotional) {
      const bumped = this.deps.registry.roundQuantityUp(symbol, quantity);
      const bumpedMargin = (bumped * capPrice) / Math.max(1, decision.leverage);
      const withinBudget =
        maxMarginUsd === undefined || !Number.isFinite(maxMarginUsd) || bumpedMargin <= maxMarginUsd;
      if (bumped > quantity && bumped * capPrice >= minNotional && withinBudget) {
        quantity = bumped;
      }
    }
    if (quantity <= 0) {
      return {
        action: decision.action,
        symbol,
        status: 'rejected',
        detail: `跨盘口限价名义 ${decision.positionSizeUsd.toFixed(2)} 在价格 ${capPrice} 下取整后为 0 张。`,
      };
    }

    const clientOrderId = makeClientId('entry', symbol);
    if (
      decision.stopLoss &&
      decision.stopLoss > 0 &&
      markBefore > 0 &&
      !this.deps.registry.isValidTrigger(decision.stopLoss, 'STOP_MARKET', exitSide, markBefore)
    ) {
      const detail = `跨盘口限价开仓前止损已失效：止损 ${decision.stopLoss} 已位于标记价 ${markBefore} 的错误一侧，本次不开仓。`;
      this.emit('warn', `${symbol} ${detail}`);
      this.recordOrder({
        traderId,
        exchangeOrderId: null,
        clientOrderId,
        symbol,
        side,
        type: 'LIMIT',
        purpose: 'entry',
        quantity,
        price: capPrice,
        triggerPrice: null,
        status: 'REJECTED',
        avgPrice: null,
        filledQty: 0,
        error: detail,
      });
      return { action: decision.action, symbol, status: 'rejected', detail };
    }

    try {
      const placed = await this.deps.broker.placeOrder({
        symbol,
        side,
        type: 'LIMIT',
        quantity,
        price: capPrice,
        timeInForce: 'GTC',
        clientOrderId,
      });
      const authoritativeLimitPrice =
        placed.price !== undefined && Number.isFinite(placed.price) && placed.price > 0
          ? placed.price
          : capPrice;

      let filledQty = Number(placed.executedQty) || 0;
      let fillPrice = placed.avgPrice > 0 ? placed.avgPrice : authoritativeLimitPrice;
      let finalStatus = placed.status;

      // 若刚下单部分成交（非终态），立刻撤除未成交余单并回读权威最终成交量，保证仓位口径精确
      if (filledQty > 0 && !placed.terminal) {
        await this.deps.broker.cancelOrder(symbol, placed.id, 'order').catch(() => false);
        const finalOrd = await this.deps.broker.getOrder(symbol, placed.id).catch(() => null);
        if (finalOrd) {
          filledQty = Number(finalOrd.executedQty) || filledQty;
          fillPrice = Number(finalOrd.avgPrice) || fillPrice;
          finalStatus = finalOrd.status || finalStatus;
        }
      }

      if (placed.terminal && !(filledQty > 0)) {
        const detail = `跨盘口限价单被交易所直接终结（${finalStatus}，成交量 0），未建仓。`;
        this.recordOrder({
          traderId,
          exchangeOrderId: placed.id || null,
          clientOrderId,
          symbol,
          side,
          type: 'LIMIT',
          purpose: 'entry',
          quantity,
          price: authoritativeLimitPrice,
          triggerPrice: null,
          status: finalStatus || 'CANCELED',
          avgPrice: null,
          filledQty: 0,
          raw: placed.raw,
          error: detail,
        });
        return { action: decision.action, symbol, status: 'skipped', detail, orderId: placed.id };
      }

      // 情形 1：价格已出现垂直尖刺越过 limitCapPrice，GTC 未立即吃单 → 自动转为回踩限价挂单（不追单！）
      if (!(filledQty > 0)) {
        const pendMargin = marginOf(authoritativeLimitPrice, quantity, decision.leverage);
        this.recordOrder({
          traderId,
          exchangeOrderId: placed.id,
          clientOrderId,
          symbol,
          side,
          type: 'LIMIT',
          purpose: 'entry',
          quantity,
          price: authoritativeLimitPrice,
          triggerPrice: null,
          status: 'NEW',
          avgPrice: 0,
          filledQty: 0,
          fee: 0,
          marginUsed: pendMargin,
          raw: placed.raw,
        });
        positionStore.insert({
          traderId,
          symbol,
          side: isLong ? 'long' : 'short',
          quantity,
          entryPrice: authoritativeLimitPrice,
          leverage: decision.leverage,
          liquidationPrice: null,
          marginUsed: pendMargin,
          stopLoss: decision.stopLoss,
          takeProfit: decision.takeProfit,
          stopOrderId: null,
          tpOrderId: null,
          openReasoning: decision.reasoning,
          status: 'pending',
          entryOrderId: placed.id,
          waitMinutes: decision.waitMinutes ?? null,
        });
        this.emit(
          'info',
          `[跨盘口限价 → 回踩挂单] ${symbol} 盘口已跑过封顶价 ${authoritativeLimitPrice}（上限 ${meta.maxSlipBps}bps），拒绝追尖刺并自动转为回踩限价挂单等待成交。`,
        );
        return {
          action: decision.action,
          symbol,
          status: 'submitted',
          detail: `跨盘口限价 ${authoritativeLimitPrice} 未追尖刺，已自动转为回踩限价挂单等待成交。`,
          orderId: placed.id,
          notionalUsd: quantity * authoritativeLimitPrice,
          marginUsed: pendMargin,
        };
      }

      // 情形 2：正常盘口内立即跨盘口成交（滑点硬封顶 ≤ limitCapPrice）→ 立刻建仓并挂出 SL + TP2！
      const entryFee = await this.entryFeeFor(symbol, placed.id);
      const notional = filledQty * fillPrice;
      const margin = marginOf(fillPrice, filledQty, decision.leverage);
      this.recordOrder({
        traderId,
        exchangeOrderId: placed.id,
        clientOrderId,
        symbol,
        side,
        type: 'LIMIT',
        purpose: 'entry',
        quantity,
        price: authoritativeLimitPrice,
        triggerPrice: null,
        status: finalStatus === 'NEW' ? 'FILLED' : finalStatus,
        avgPrice: fillPrice,
        filledQty,
        fee: entryFee,
        marginUsed: margin,
        raw: placed.raw,
      });

      positionStore.insert({
        traderId,
        symbol,
        side: isLong ? 'long' : 'short',
        quantity: filledQty,
        entryPrice: fillPrice,
        leverage: decision.leverage,
        liquidationPrice: null,
        marginUsed: margin,
        stopLoss: null,
        takeProfit: null,
        stopOrderId: null,
        tpOrderId: null,
        openReasoning: decision.reasoning,
        entryOrderId: placed.id || null,
      });

      await this.cancelSymbolOrdersRespectingPeers(symbol, 'model_adjust', (otherOwned, msg) => {
        this.emit(
          'warn',
          otherOwned
            ? `${symbol} 跨盘口限价挂保护单前撤本机旧单失败（不影响后续尝试）：${msg}`
            : `${symbol} 跨盘口限价挂保护单前撤旧单失败（不影响后续尝试）：${msg}`,
        );
      });

      let stopOrderId: string | null = null;
      let storedStop: number | null = decision.stopLoss && decision.stopLoss > 0 ? decision.stopLoss : null;
      if (decision.stopLoss && decision.stopLoss > 0) {
        const markNow = await this.deps.broker.getMarkPrice(symbol).catch(() => 0);
        if (
          markNow > 0 &&
          !this.deps.registry.isValidTrigger(decision.stopLoss, 'STOP_MARKET', exitSide, markNow)
        ) {
          this.emit(
            'error',
            `${symbol} 跨盘口限价成交后标记价 ${markNow} 已穿越止损 ${decision.stopLoss}，立即平仓防裸仓。`,
          );
        } else {
          const stopRes = await this.placeProtection({
            symbol,
            side: exitSide,
            type: 'STOP_MARKET',
            triggerPrice: decision.stopLoss,
            purpose: 'stop_loss',
            traderId,
            quantity: filledQty,
          });
          if (stopRes) {
            stopOrderId = stopRes.id;
            storedStop = stopRes.triggerPrice ?? decision.stopLoss;
          }
        }
      }

      if (!stopOrderId && this.effectiveConfig().riskControl.requireStopLoss) {
        await this.flattenAndBook(symbol, filledQty, isLong ? 'long' : 'short', traderId, fillPrice);
        return {
          action: decision.action,
          symbol,
          status: 'failed',
          detail: '跨盘口限价成交后未能挂上止损保护单，已按 §2.6 立即平仓。',
          orderId: placed.id,
        };
      }

      let tpOrderId: string | null = null;
      let storedTarget: number | null = null;
      if (decision.takeProfit && decision.takeProfit > 0) {
        const tpRes = await this.placeProtection({
          symbol,
          side: exitSide,
          type: 'TAKE_PROFIT_MARKET',
          triggerPrice: decision.takeProfit,
          purpose: 'take_profit',
          traderId,
          quantity: filledQty,
        });
        if (tpRes && !tpRes.filledImmediately) {
          tpOrderId = tpRes.id;
          storedTarget = tpRes.price ?? tpRes.triggerPrice ?? decision.takeProfit;
        }
      }

      positionStore.setProtection(
        traderId,
        symbol,
        storedStop,
        tpOrderId ? storedTarget : null,
        stopOrderId,
        tpOrderId,
      );
      tradeEvents.record(traderId, symbol, 'entry');

      getTelegramNotifier()?.notifyPositionOpen({
        traderId,
        traderName: this.deps.trader.name,
        dryRun: this.isDryRun,
        symbol,
        side: isLong ? 'long' : 'short',
        leverage: decision.leverage,
        entryPrice: fillPrice,
        notionalUsd: notional,
        marginUsed: margin,
        stopLoss: storedStop ?? null,
        takeProfit: tpOrderId ? (storedTarget ?? null) : null,
        equity: equityStore.latest(traderId)?.equity ?? this.deps.trader.initialEquity,
      });

      this.emit(
        'info',
        `[跨盘口限价成交] ${symbol} ${isLong ? '多头' : '空头'} ${filledQty} @ ${fillPrice}（封顶 ${authoritativeLimitPrice}，${decision.leverage}x，SL ${storedStop ?? '无'}，TP2 ${storedTarget ?? '无'}）`,
      );
      return {
        action: decision.action,
        symbol,
        status: 'ok',
        detail: `跨盘口限价立即成交 ${filledQty} @ ${fillPrice}（封顶 ${authoritativeLimitPrice}）。`,
        orderId: placed.id,
        notionalUsd: notional,
        marginUsed: margin,
      };
    } catch (error) {
      this.recordOrder({
        traderId,
        exchangeOrderId: null,
        clientOrderId,
        symbol,
        side,
        type: 'LIMIT',
        purpose: 'entry',
        quantity,
        price: capPrice,
        triggerPrice: null,
        status: 'REJECTED',
        avgPrice: null,
        filledQty: 0,
        error: (error as Error).message,
      });
      throw error;
    }
  }

  /**
   * Last-resort market exit used when protection could not be established.
   *
   * Returns what the exchange confirmed — or `null` when the flatten itself
   * failed, in which case the caller must still book the entry, because the
   * position may well exist at the exchange unprotected.

  /* ---------------------------------------------------------------------- */
  /*  加仓 / 减仓                                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * 加仓：在一个已有持仓上再买一部分。
   *
   * ## 三个必须做对的地方
   *
   * 1. **均价要重算成加权平均** —— `(旧均价×旧数量 + 新价×新数量) / 总数量`。
   *    只改数量的话，平仓时的盈亏算错，而那个数字会成为永久的账面记录。
   * 2. **保护单要按新数量重挂。** 原来的止损单只覆盖旧数量 ——
   *    加仓之后**多出来的那部分是裸的**。这是加仓最危险的一步：
   *    敞口变大而保护没跟上。
   * 3. 顺序照 §2.7：**先撤旧单，再按新数量挂新单**（币安不允许两张条件单并存）。
   */
  private async executeAdd(
    decision: Decision,
    preExecuted?: {
      smartResult: SmartExecutionResult;
      quantity: number;
      effectiveLeverage: number;
      side?: 'BUY' | 'SELL';
    },
  ): Promise<ExecutionLogEntry> {
    const traderId = this.deps.trader.id;
    const local = positionStore.getOpenBySymbol(traderId, decision.symbol);
    if (!local) {
      // P1 纵深防御：若并发 Maker 加仓已产生真实成交，但结算时原持仓已被手工平仓/守卫平掉，
      // 严禁静默返回 failed 留下无止损裸仓——立即触发紧急市价平仓核清残余成交量！
      if (preExecuted && preExecuted.smartResult.filledQty > 0) {
        const symbol = normalizeSymbol(decision.symbol) || decision.symbol;
        const residualQty = preExecuted.smartResult.filledQty;
        const filledId =
          preExecuted.smartResult.firstFilledOrderId || preExecuted.smartResult.orderId;
        const recordedAdd = filledId
          ? orderStore.findByExchangeOrderId(traderId, filledId)
          : undefined;
        const lastClosed = positionStore.lastBySymbol(traderId, decision.symbol);
        let addSide: 'BUY' | 'SELL' =
          preExecuted.side ??
          (recordedAdd?.side === 'SELL'
            ? 'SELL'
            : recordedAdd?.side === 'BUY'
              ? 'BUY'
              : lastClosed?.side === 'short'
                ? 'SELL'
                : 'BUY');
        if (!this.isDryRun) {
          const liveNow = await this.deps.broker.getPositions(symbol).catch(() => null);
          if (liveNow && liveNow[0] && liveNow[0].quantity > 0) {
            addSide = liveNow[0].side === 'short' ? 'SELL' : 'BUY';
          }
        }
        const exitSide: 'BUY' | 'SELL' = addSide === 'BUY' ? 'SELL' : 'BUY';
        this.emit(
          'error',
          `[P0零裸仓保护] ${symbol} 并发 Maker 加仓已成交 ${residualQty}，但结算时本地原持仓已平仓消失；` +
            `为杜绝无止损裸仓残留，立即触发紧急市价平仓核清！`,
        );
        const flattened = await this.emergencyFlatten(
          symbol,
          residualQty,
          exitSide,
          traderId,
          'protection_failure',
        );
        if (flattened) {
          const fillPx =
            preExecuted.smartResult.avgPrice > 0
              ? preExecuted.smartResult.avgPrice
              : flattened.avgPrice;
          this.emit(
            'warn',
            `[P0零裸仓保护] ${symbol} 并发加仓残留成交 ${residualQty}（约 @ ${fillPx}）已完成紧急市价平仓 @ ${flattened.avgPrice}，零裸仓残留。`,
          );
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'failed',
            detail: `${symbol} 并发加仓结算时原持仓已平，已对残留成交 ${residualQty} 执行紧急市价平仓 @ ${flattened.avgPrice}（零裸仓）。`,
          };
        }
        this.emit(
          'error',
          `[P0严重告警] ${symbol} 并发加仓残留成交 ${residualQty} 紧急平仓失败！交易所可能残留无止损裸仓，急需对账与人工核查！`,
        );
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `${symbol} 并发加仓结算时原持仓已平，且对残留成交 ${residualQty} 的紧急平仓失败，需立刻对账核查！`,
        };
      }
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'failed',
        detail: `${decision.symbol} 没有持仓，不能加仓。`,
      };
    }

    let price = preExecuted?.smartResult.avgPrice || local.entry_price;
    let effectiveLeverage = preExecuted?.effectiveLeverage ?? local.leverage;
    let addQty = preExecuted?.quantity ?? 0;

    if (!preExecuted) {
      const mark = await this.deps.broker.getMarkPrice(decision.symbol).catch(() => 0);
      price = mark > 0 ? mark : local.entry_price;
      if (!(price > 0)) {
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `${decision.symbol} 拿不到价格，无法加仓。`,
        };
      }

      const wantedLeverage =
        Number.isFinite(decision.leverage) && decision.leverage > 0
          ? decision.leverage
          : local.leverage;
      if (wantedLeverage !== local.leverage) {
        const leverageResult = await this.deps.broker.setLeverage(decision.symbol, wantedLeverage);
        if (leverageResult.note) this.emit('warn', leverageResult.note);
        if (!leverageResult.ok) {
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'skipped',
            detail:
              `${decision.symbol} 加仓需将杠杆设为风控核定的 ${wantedLeverage}x，但交易所设置失败` +
              `${leverageResult.note ? `（${leverageResult.note}）` : ''}，为防高杠杆超过强平安全线已跳过本次加仓。`,
          };
        }
        const actualLeverage = Number(leverageResult.leverage);
        effectiveLeverage =
          Number.isFinite(actualLeverage) && actualLeverage > 0 ? actualLeverage : wantedLeverage;
        if (effectiveLeverage < wantedLeverage) {
          const cached = this.leverageCapCache.get(decision.symbol);
          if (cached === undefined || effectiveLeverage < cached) {
            this.leverageCapCache.set(decision.symbol, effectiveLeverage);
          }
          const ratio = effectiveLeverage / wantedLeverage;
          const scaled: Decision = {
            ...decision,
            leverage: effectiveLeverage,
            positionSizeUsd: decision.positionSizeUsd * ratio,
          };
          delete scaled.quantity;
          decision = scaled;
          this.emit(
            'warn',
            `${decision.symbol} 加仓杠杆被交易所进一步钳至 ${effectiveLeverage}x（风控批准 ${wantedLeverage}x），拟加名义等比缩至 $${decision.positionSizeUsd.toFixed(2)}。`,
          );
        }
      }

      // P1-2：优先采用 RiskEngine 按交易所 stepSize 精确核准的 decision.quantity，避免市价微抖重算造成超额加仓或跳单
      addQty =
        typeof decision.quantity === 'number' && Number.isFinite(decision.quantity) && decision.quantity > 0
          ? decision.quantity
          : this.deps.registry.notionalToQuantity(
              decision.symbol,
              decision.positionSizeUsd,
              price,
            );
      if (!(addQty > 0)) {
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'skipped',
          detail: `拟加仓名义 $${decision.positionSizeUsd.toFixed(2)} 按步长取整后为 0，没有可下数量。`,
        };
      }
    }

    const useMakerFirst = preExecuted !== undefined || shouldUseMakerFirst(decision);

    /* ① 常规市价加仓先撤旧保护单；Maker-First 期间绝不提前撤除 closePosition: true 止损（§2.6 零裸仓窗口）。 */
    if (!useMakerFirst) {
      try {
        if (!this.isDryRun && this.otherTraderOpenSymbolsOnAccount().has(decision.symbol)) {
          await this.cancelAllProtection(
            decision.symbol,
            { stop: true, target: true },
            true,
            'model_adjust',
          );
        } else {
          await this.deps.broker.cancelAllOrders(decision.symbol);
          orderStore.cancelOpenProtectionBySymbol(
            this.deps.trader.id,
            decision.symbol,
            {
              stop: true,
              target: true,
            },
            'model_adjust',
          );
        }
      } catch (error) {
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `撤不掉现有的保护单（${(error as Error).message}），已放弃本次加仓。` +
            await recoverStopAfterCancelFailure(this.protectionFlowCtx(), local),
        };
      }
    }

    /* ② 买入/卖出这一部分（Maker-First 走同步有界 Post-Only 状态机；其余沿用原路径）。 */
    const side: 'BUY' | 'SELL' = local.side === 'long' ? 'BUY' : 'SELL';
    const isLongAdd = local.side === 'long';
    const clientOrderId = makeClientId('add', decision.symbol);
    let filledId = '';
    let fillPrice = price;
    const addIocSlipCapRate = isMajorSymbol(decision.symbol) ? 0.0025 : 0.003;
    let addOrderType: 'MARKET' | 'LIMIT' = 'MARKET';
    let addLimitPrice: number | null = null;
    if (
      !useMakerFirst &&
      usesManagedRadar(this.deps.trader.mode) &&
      !this.isDryRun &&
      price > 0 &&
      typeof this.deps.registry.roundLimitPrice === 'function' &&
      this.deps.registry.get(decision.symbol)
    ) {
      const rawCap = isLongAdd ? price * (1 + addIocSlipCapRate) : price * (1 - addIocSlipCapRate);
      let capped = this.deps.registry.roundLimitPrice(decision.symbol, rawCap, isLongAdd ? 'down' : 'up');
      if (!(capped > 0) || (isLongAdd ? capped < price : capped > price)) {
        capped = this.deps.registry.roundLimitPrice(decision.symbol, rawCap, isLongAdd ? 'up' : 'down');
      }
      if (capped > 0) {
        addOrderType = 'LIMIT';
        addLimitPrice = capped;
      }
    }
    let filledAddQty = 0;
    let smartResult: SmartExecutionResult | null = null;
    try {
      if (useMakerFirst) {
        if (preExecuted) {
          smartResult = preExecuted.smartResult;
        } else {
          const legController = new AbortController();
          const unregisterLeg = this.registerActiveMakerLeg(decision.symbol, legController);
          try {
            smartResult = await executeMakerFirstOrder(this.smartExecutionCtx(), {
              symbol: decision.symbol,
              side,
              quantity: addQty,
              purpose: 'entry',
              isEntry: true,
              reduceOnly: false,
              leverage: effectiveLeverage,
              fallbackPrice: price,
              clientOrderIdPrefix: 'add',
              signal: legController.signal,
            });
          } finally {
            unregisterLeg();
          }
        }
        filledId = smartResult.orderId;
        fillPrice = smartResult.avgPrice || price;
        filledAddQty = smartResult.filledQty;
        if (!(filledAddQty > 0)) {
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: smartResult.outcome === 'skipped' ? 'skipped' : 'failed',
            detail: `Maker 优先加仓在 ${smartResult.status} 状态下没有确认成交（原有止损全程保持未撤），本次不加仓；等待下一轮对账。`,
          };
        }
        if (smartResult.ambiguous) {
          this.emit(
            'warn',
            `[P0零裸仓保护] ${decision.symbol} Maker 加仓撤后状态不明（${smartResult.ambiguousReason ?? '待对账'}），` +
              `仍按已确认成交量 ${filledAddQty} 更新持仓并核查 STOP_MARKET 保护单覆盖新仓位！`,
          );
        }
      } else {
        const placed = await this.deps.broker.placeOrder(
          addOrderType === 'LIMIT' && addLimitPrice !== null
            ? {
                symbol: decision.symbol,
                side,
                type: 'LIMIT',
                quantity: addQty,
                price: addLimitPrice,
                timeInForce: 'IOC',
                clientOrderId,
              }
            : {
                symbol: decision.symbol,
                side,
                type: 'MARKET',
                quantity: addQty,
                clientOrderId,
              },
        );
        const filled = await this.deps.broker.waitForFill(placed);
        filledId = filled.id;
        const rawAddFillPrice = Number(filled.avgPrice) || price;
        filledAddQty = filled.executedQty;
        fillPrice =
          this.isDryRun && isAiNative(this.deps.trader.mode) && filledAddQty > 0
            ? (
                await applyAiNativePaperSlippage({
                  market: this.deps.market,
                  symbol: decision.symbol,
                  side,
                  basePrice: rawAddFillPrice,
                  notionalUsd: filledAddQty * rawAddFillPrice,
                })
              ).fillPrice
            : rawAddFillPrice;
        if (!(filledAddQty > 0)) {
          await this.restoreProtection(local, traderId, decision.symbol);
          const addIocSkipped =
            addOrderType === 'LIMIT' && (filled.status === 'EXPIRED' || filled.status === 'CANCELED');
          if (addIocSkipped) {
            const capPctText = (addIocSlipCapRate * 100).toFixed(2);
            this.emit(
              'warn',
              `[IOC滑点保护] ${decision.symbol} 加仓盘口吃单滑点超过上限 ${capPctText}%（限价 ${addLimitPrice}，标记价 ${price}），已撤销并恢复原保护单。`,
            );
            return {
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: `加仓 IOC 滑点保护撤单（上限 ${capPctText}%，限价 ${addLimitPrice}，标记价 ${price}），已恢复原保护单。`,
            };
          }
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'failed',
            detail: `加仓单在 ${filled.status} 状态下没有确认成交，本次不加仓；下一轮对账会以交易所的实际持仓为准。`,
          };
        }
      }
    } catch (error) {
      if (!useMakerFirst) {
        /*
         * 加仓失败时**旧保护单已经撤了** —— 仓位此刻是裸的。
         * 按 §2.6：立刻把它补回来，而不是留一个没有止损的敞口。
         */
        await this.restoreProtection(local, traderId, decision.symbol);
      }
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'failed',
        detail: useMakerFirst
          ? `Maker 优先加仓失败（${(error as Error).message}），原有止损全程保持未撤。`
          : `加仓下单失败（${(error as Error).message}），已尝试恢复原有保护。`,
      };
    }

    const newQty = local.quantity + filledAddQty;
    const newEntry = (local.entry_price * local.quantity + fillPrice * filledAddQty) / newQty;

    const addMargin = marginOf(fillPrice, filledAddQty, effectiveLeverage);
    if (!useMakerFirst) {
      // V5 模拟盘市价加仓手续费对齐：记录模拟 takerFee（而非 0），防止平仓 sumEntryFeesForPosition 漏记加仓腿手续费
      const addFee = this.isDryRun
        ? filledAddQty * fillPrice * (this.effectiveConfig().riskControl.fallbackRoundTripFeeRate / 2)
        : await this.entryFeeFor(decision.symbol, filledId);
      this.recordOrder({
        traderId,
        exchangeOrderId: filledId,
        clientOrderId,
        symbol: decision.symbol,
        side,
        type: addOrderType,
        purpose: 'entry',
        quantity: filledAddQty,
        price: addLimitPrice,
        triggerPrice: null,
        status: 'FILLED',
        avgPrice: fillPrice,
        filledQty: filledAddQty,
        fee: addFee,
        marginUsed: addMargin,
      });
    }

    /* ③ 更新本地持仓：数量、加权均价与降档后的杠杆一起同步。 */
    positionStore.resize(traderId, decision.symbol, {
      quantity: newQty,
      entryPrice: newEntry,
      marginUsed: (newQty * newEntry) / Math.max(effectiveLeverage, 1),
    });
    if (effectiveLeverage !== local.leverage) {
      try {
        getDb().run('UPDATE positions SET leverage = ? WHERE id = ?', effectiveLeverage, local.id);
      } catch {
        /* 非 sqlite 桩环境忽略 */
      }
      this.emit(
        'info',
        `${decision.symbol} 加仓已按风控同步降低杠杆：${local.leverage}x → ${effectiveLeverage}x。`,
      );
    }

    /*
     * ⚠️ **加仓也要写"入场事件"。**
     *
     * 小时节流（`throttle.maxEntriesPerHour`）是从 `trade_events` 里数 `entry` 的
     * （`tradeEvents.entriesThisHour()`，见 `runCycle` 里读 `entriesLastHour` 那行）。
     * 原来只有 `executeOpen` 写它，加仓不写 —— 于是"每小时最多 N 笔"对加仓
     * **完全无效**：模型可以在一小时里加十几次仓，而计数一直是 0。
     *
     * 同一件事的另一半是 `reviewAdd` 拿不到滚动的周期计数（已另修）。两处合起来，
     * 节流对加仓才真的成立 —— 而提示词一直告诉模型「加仓与新开仓共用同一批上限」。
     *
     * 加仓就是一笔新的入场：它让敞口变大，就该占这个额度。
     */
    tradeEvents.record(traderId, decision.symbol, 'entry');

    /*
     * ④ 按新数量重挂保护 —— 用模型给的新价位（如果给了），否则沿用旧的。
     *
     * ⚠️ **"本地没有止损"必须在这里补上，不能让它变成"挂单失败"。**
     *
     * 收养进来的外部持仓，本地记录里 `stop_loss` 是 `null`（收养时不补挂 ——
     * 见 `positionStore.insert` 那段）。而一次加仓会把本地值原样传下去：
     *
     *     stop: decision.stopLoss ?? local.stop_loss      → null
     *
     * `replaceProtection` 只在 `stop > 0` 时才真的去挂单，于是 `stopPlaced`
     * 为 false —— 而调用方的判据是「加仓成功但保护挂不上」，按 §2.6
     * **把整个仓位市价平掉**。
     *
     * 结果是：一个正常持有中的仓位，**因为一条合规的加仓指令被全平**。
     * 而提示词还告诉模型「保护单会按新数量自动重挂，你不需要操心这两件事」——
     * 照做的模型根本不会在加仓里再给一次止损。
     *
     * 所以缺止损时按**与新开仓完全相同的兜底比例**补一个：`§2.6` 要的是
     * "不能有裸的杠杆敞口"，而平掉整个仓位是那条规则为"**挂单真的失败**"
     * 准备的处置 —— 两件事不该共用一条路径。
     */
    let stopForProtection = decision.stopLoss ?? local.stop_loss;
    /* 棘轮兜底（风控已按同一规则处理，这里防本地记录与风控视图不一致）：加仓不放松本地已有止损。 */
    if (
      stopForProtection !== null &&
      stopForProtection > 0 &&
      local.stop_loss !== null &&
      local.stop_loss > 0 &&
      (local.side === 'long'
        ? local.stop_loss < fillPrice && stopForProtection < local.stop_loss
        : local.stop_loss > fillPrice && stopForProtection > local.stop_loss)
    ) {
      stopForProtection = local.stop_loss;
    }
    if (stopForProtection === null || !(stopForProtection > 0)) {
      const fallbackPercent = this.effectiveConfig().riskControl.fallbackStopLossPercent;
      stopForProtection = fallbackStopPrice(fillPrice, local.side === 'long', fallbackPercent);
      this.emit(
        'warn',
        `${decision.symbol} 加仓时本地没有止损记录（可能是收养的仓位），已按兜底比例 ${fallbackPercent}% 补挂 ${stopForProtection.toFixed(6)} —— 请按你自己的失效位调一次。`,
      );
    }

    const targetForAddProtection = decision.takeProfit ?? local.take_profit;
    const keepLiveAddStop =
      useMakerFirst &&
      (await this.isUnchangedClosePositionStopLive(
        decision.symbol,
        local.stop_loss,
        local.stop_order_id,
        stopForProtection,
      ));
    const protection =
      keepLiveAddStop && targetForAddProtection === null && local.take_profit === null
        ? { stopPlaced: true, targetPlaced: false, settledImmediately: false, failures: [] as string[] }
        : await this.replaceProtection({
            symbol: decision.symbol,
            side: local.side === 'long' ? 'long' : 'short',
            quantity: newQty,
            stop: keepLiveAddStop ? null : stopForProtection,
            target: targetForAddProtection,
            traderId,
            ...(keepLiveAddStop
              ? { preserveStop: { stop: local.stop_loss, stopOrderId: local.stop_order_id } }
              : {}),
          });

    if (protection.settledImmediately) {
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'ok',
        detail: `加仓 ${filledAddQty} @ ${fillPrice} 后止盈单当场穿越盘口成交，整仓已自动止盈结清并撤销残留止损单。`,
      };
    }

    if (!protection.stopPlaced) {
      /*
       * 加仓成功但保护挂不上 —— 敞口变大了却没有止损。
       * 按 §2.6 平掉**整个仓位**（不是只平掉刚加的那部分：
       * 原来那部分此刻也没有保护了）。
       */
      await this.flattenAndBook(decision.symbol, newQty, local.side === 'long' ? 'long' : 'short', traderId, fillPrice);
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'failed',
        detail: `加仓后保护单挂不上（${protection.failures.join('；') || '原因未知'}），已按 §2.6 立即平掉整个仓位。`,
      };
    }

    if (usesManagedRadar(this.deps.trader.mode)) {
      /* 加仓并重挂保护成功后同步更新活跃论点的加权均价与基准风险单元（initialStopLoss）。 */
      managedThesisStore.updateOnAdd(traderId, decision.symbol, newEntry, stopForProtection);
    }

    if (smartResult) {
      this.recordSmartExecutionTelemetry({
        symbol: normalizeSymbol(decision.symbol),
        action: decision.action,
        purpose: 'entry',
        policy: 'maker_first',
        makerQty: smartResult.makerQty,
        takerQty: smartResult.takerQty,
        makerNotionalUsd: smartResult.makerNotionalUsd,
        takerNotionalUsd: smartResult.takerNotionalUsd,
        urgentMarketNotionalUsd: smartResult.urgentMarketNotionalUsd,
        estimatedFeeSavedUsd: smartResult.estimatedFeeSavedUsd,
        outcome: smartResult.outcome,
        atMs: Date.now(),
      });
    } else if (isPortfolioQuant(this.deps.trader.mode)) {
      this.recordSmartExecutionTelemetry({
        symbol: normalizeSymbol(decision.symbol),
        action: decision.action,
        purpose: 'entry',
        policy: 'market',
        makerQty: 0,
        takerQty: filledAddQty,
        makerNotionalUsd: 0,
        takerNotionalUsd: 0,
        urgentMarketNotionalUsd: filledAddQty * fillPrice,
        estimatedFeeSavedUsd: 0,
        outcome: 'urgent_market',
        atMs: Date.now(),
      });
    }

    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'ok',
      detail:
        `加仓 ${filledAddQty} @ ${fillPrice}，均价 ${local.entry_price} → ${newEntry}，` +
        `总数量 ${newQty}，保护单已按新数量重挂。` +
        (smartResult ? this.buildSmartExecutionNote(smartResult) : ''),
      notionalUsd: filledAddQty * fillPrice,
      marginUsed: addMargin,
    };
  }

  /**
   * 减仓：平掉一个已有持仓的一部分。
   *
   * ## 记账是这个方法里唯一复杂的地方
   *
   * 卖掉的那一部分必须**当场记账**（交易所已经实现了盈亏）。
   * 而仓位最终平掉时 `findRoundTrip()` 会把整段往返再算一遍 ——
   * 所以这里把已记的部分写进 `positions.realized_partial_pnl` /
   * `booked_partial_qty`，最终平仓时减掉（迁移 M8）。
   *
   * ## 均价不变
   *
   * 卖掉一部分不改变剩余部分当初的买入价 —— 那正是"加权平均"的含义。
   * 改它会让剩余部分的盈亏算错。
   */
  private async executeReduce(
    decision: Decision,
    preExecuted?: { smartResult: SmartExecutionResult; expectedQty: number; refPrice: number },
  ): Promise<ExecutionLogEntry> {
    const traderId = this.deps.trader.id;
    const local = positionStore.getOpenBySymbol(traderId, decision.symbol);
    if (!local) {
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'failed',
        detail: `${decision.symbol} 没有持仓，无法减仓。`,
      };
    }

    const otherTraderOwns = !this.isDryRun && this.otherTraderOpenSymbolsOnAccount().has(decision.symbol);
    let liveCapQty = local.quantity;
    let refPrice = preExecuted?.refPrice || local.entry_price;
    let reduceQty = preExecuted?.expectedQty ?? 0;

    if (!preExecuted) {
      if (!this.isDryRun) {
        const liveBefore = await this.deps.broker.getPositions(decision.symbol).catch(() => null);
        if (liveBefore !== null && liveBefore.length === 0) {
          await this.bookVanishedPosition(local);
          await this.settleStaleOrders(decision.symbol, { ignoreGraceWindow: true }).catch(() => undefined);
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'ok',
            detail: `${decision.symbol} 减仓前核查交易所已无持仓，已按干净平仓对账结清本地记录。`,
          };
        }
        if (liveBefore && liveBefore[0] && liveBefore[0].quantity > 0 && !otherTraderOwns) {
          liveCapQty = Math.min(local.quantity, liveBefore[0].quantity);
        }
      }

      const mark = await this.deps.broker.getMarkPrice(decision.symbol).catch(() => 0);
      refPrice = mark > 0 ? mark : local.entry_price;

      // P1-2：优先采用 RiskEngine.reviewReduce 按 stepSize 与余仓 minQty 精确核准的 decision.quantity，防粉尘残仓或静默跳单
      const rawReduceQty =
        typeof decision.quantity === 'number' &&
        Number.isFinite(decision.quantity) &&
        decision.quantity > 0 &&
        decision.quantity < local.quantity
          ? decision.quantity
          : this.deps.registry.notionalToQuantity(
              decision.symbol,
              decision.positionSizeUsd,
              refPrice > 0 ? refPrice : local.entry_price,
            );
      reduceQty = Math.min(rawReduceQty, liveCapQty);
      if (!(reduceQty > 0) || (reduceQty >= local.quantity && liveCapQty >= local.quantity)) {
        const detail =
          `拟减数量 ${reduceQty} 不合法（持仓 ${local.quantity}），本次减仓未执行，当前持仓数量 100% 未变（仍持有 ${local.quantity}）` +
          `—— 要全部平掉请用 close_${local.side}。`;
        this.emit('warn', `[减仓未执行] ${decision.symbol}：${detail}`);
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'skipped',
          detail,
        };
      }
    }

    const useMakerFirst = preExecuted !== undefined || shouldUseMakerFirst(decision);

    /* ① 常规市价减仓先撤保护单；Maker-First 期间绝不提前撤除 closePosition: true 止损（§2.6 零裸仓窗口）。 */
    if (!useMakerFirst) {
      try {
        if (otherTraderOwns) {
          await this.cancelAllProtection(
            decision.symbol,
            { stop: true, target: true },
            true,
            'model_adjust',
          );
        } else {
          await this.deps.broker.cancelAllOrders(decision.symbol);
          orderStore.cancelOpenProtectionBySymbol(
            this.deps.trader.id,
            decision.symbol,
            {
              stop: true,
              target: true,
            },
            'model_adjust',
          );
        }
      } catch (error) {
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `撤不掉现有的保护单（${(error as Error).message}），已放弃本次减仓。` +
            await recoverStopAfterCancelFailure(this.protectionFlowCtx(), local),
        };
      }
    }

    /* ② reduceOnly 平掉这一部分（Maker-First 走同步有界 Post-Only 状态机；其余沿用原路径）。 */
    const side: 'BUY' | 'SELL' = local.side === 'long' ? 'SELL' : 'BUY';
    const clientOrderId = makeClientId('reduce', decision.symbol);
    let filledId = '';
    let exitPrice = refPrice;
    let filledReduceQty = 0;
    let smartResult: SmartExecutionResult | null = null;
    try {
      if (useMakerFirst) {
        if (preExecuted) {
          smartResult = preExecuted.smartResult;
        } else {
          const legController = new AbortController();
          const unregisterLeg = this.registerActiveMakerLeg(decision.symbol, legController);
          try {
            smartResult = await executeMakerFirstOrder(this.smartExecutionCtx(), {
              symbol: decision.symbol,
              side,
              quantity: reduceQty,
              purpose: 'exit',
              isEntry: false,
              reduceOnly: true,
              fallbackPrice: refPrice,
              clientOrderIdPrefix: 'reduce',
              signal: legController.signal,
            });
          } finally {
            unregisterLeg();
          }
        }
        filledId = smartResult.orderId;
        exitPrice = smartResult.avgPrice || refPrice;
        filledReduceQty = smartResult.filledQty;
        if (!(filledReduceQty > 0)) {
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'failed',
            detail: `Maker 优先减仓在 ${smartResult.status} 状态下没有确认成交（原有止损全程保持未撤），本次不减仓；等待下一轮对账。`,
          };
        }
      } else {
        const placed = await this.deps.broker.placeOrder({
          symbol: decision.symbol,
          side,
          type: 'MARKET',
          quantity: reduceQty,
          reduceOnly: true,
          clientOrderId,
        });
        const filled = await this.deps.broker.waitForFill(placed);
        filledId = filled.id;
        const rawReduceExitPrice = Number(filled.avgPrice) || refPrice;
        const qtyForSlip = Number(filled.executedQty) || reduceQty;
        exitPrice =
          this.isDryRun && isAiNative(this.deps.trader.mode) && qtyForSlip > 0
            ? (
                await applyAiNativePaperSlippage({
                  market: this.deps.market,
                  symbol: decision.symbol,
                  side,
                  basePrice: rawReduceExitPrice,
                  notionalUsd: qtyForSlip * rawReduceExitPrice,
                })
              ).fillPrice
            : rawReduceExitPrice;
        filledReduceQty = filled.executedQty;
        if (!(filledReduceQty > 0)) {
          await this.restoreProtection(local, traderId, decision.symbol);
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'failed',
            detail: `减仓单在 ${filled.status} 状态下没有确认成交，本次不减仓；下一轮对账会以交易所的实际持仓为准。`,
          };
        }
      }
    } catch (error) {
      const errMsg = (error as Error).message;
      if (isReduceOnlyRejectError(errMsg) && !this.isDryRun) {
        const liveAfterReject = await this.deps.broker.getPositions(decision.symbol).catch(() => null);
        if (liveAfterReject !== null && liveAfterReject.length === 0) {
          await this.bookVanishedPosition(local);
          await this.settleStaleOrders(decision.symbol, { ignoreGraceWindow: true }).catch(
            () => undefined,
          );
          return {
            action: decision.action,
            symbol: decision.symbol,
            status: 'ok',
            detail: `${decision.symbol} 减仓遇 -2022 后确认交易所已空仓，已干净结清本地账本。`,
          };
        }
      }
      if (!useMakerFirst) {
        await this.restoreProtection(local, traderId, decision.symbol);
      }
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'failed',
        detail: useMakerFirst
          ? `Maker 优先减仓失败（${errMsg}），原有止损全程保持未撤。`
          : `减仓下单失败（${errMsg}），已尝试恢复原有保护。`,
      };
    }

    const isLong = local.side === 'long';
    const grossPnl =
      (isLong ? exitPrice - local.entry_price : local.entry_price - exitPrice) * filledReduceQty;
    let exitFee = 0;
    let paperEntryFee: number | undefined;
    if (smartResult) {
      exitFee = smartResult.totalFee;
      if (this.isDryRun) {
        paperEntryFee = this.dryRunRoundTripFee(exitPrice, filledReduceQty).entryFee;
      }
    } else if (this.isDryRun) {
      const estimate = this.dryRunRoundTripFee(exitPrice, filledReduceQty);
      exitFee = estimate.exitFee;
      paperEntryFee = estimate.entryFee;
    } else {
      try {
        const fills = await this.deps.broker.getUserTrades(decision.symbol, 10);
        exitFee = this.settlementFeeOf(
          fills.filter((f) => String(f.orderId) === filledId),
          decision.symbol,
        );
      } catch {
        /* 拿不到手续费就记 0，对账会补 */
      }
    }

    if (!useMakerFirst) {
      this.recordOrder({
        traderId,
        exchangeOrderId: filledId,
        clientOrderId,
        symbol: decision.symbol,
        side,
        type: 'MARKET',
        purpose: 'exit',
        quantity: filledReduceQty,
        price: null,
        triggerPrice: null,
        status: 'FILLED',
        avgPrice: exitPrice,
        filledQty: filledReduceQty,
        fee: exitFee,
      });
    }

    /*
     * ③ 当场记这一笔部分平仓。
     */
    let remaining = local.quantity - filledReduceQty;
    const minStepQty = this.deps.registry.get(decision.symbol)?.minQty ?? 0;
    let exchangeNowFlat = false;
    if (!this.isDryRun && !otherTraderOwns) {
      const liveAfter = await this.deps.broker.getPositions(decision.symbol).catch(() => null);
      if (liveAfter !== null && liveAfter.length === 0) {
        exchangeNowFlat = true;
      } else if (liveAfter && liveAfter[0] && liveAfter[0].quantity > 0 && liveAfter[0].quantity < remaining) {
        remaining = liveAfter[0].quantity;
      }
    }
    const effectivelyFlat =
      exchangeNowFlat || remaining <= 1e-12 || (minStepQty > 0 && remaining < minStepQty);
    if (effectivelyFlat) {
      if (useMakerFirst) {
        await this.cancelSymbolOrdersRespectingPeers(
          decision.symbol,
          'model_adjust',
          (otherOwned, msg) => {
            this.emit(
              'warn',
              otherOwned
                ? `${decision.symbol} Maker 减仓归零后撤本机保护单失败（${msg}），交由对账清理。`
                : `${decision.symbol} Maker 减仓归零后撤单失败（${msg}），交由对账清理。`,
            );
          },
        );
      }
      const booked = await this.bookClosedPosition(
        local,
        useMakerFirst ? 'model_decision' : 'manual',
        exitPrice,
        exitFee,
        new Date().toISOString(),
        { ...this.entryFeeExtra(paperEntryFee), exitOrderId: filledId || null },
      );
      await this.settleStaleOrders(decision.symbol, { ignoreGraceWindow: true }).catch(
        () => undefined,
      );
      if (smartResult) {
        this.recordSmartExecutionTelemetry({
          symbol: normalizeSymbol(decision.symbol),
          action: decision.action,
          purpose: 'exit',
          policy: 'maker_first',
          makerQty: smartResult.makerQty,
          takerQty: smartResult.takerQty,
          makerNotionalUsd: smartResult.makerNotionalUsd,
          takerNotionalUsd: smartResult.takerNotionalUsd,
          urgentMarketNotionalUsd: smartResult.urgentMarketNotionalUsd,
          estimatedFeeSavedUsd: smartResult.estimatedFeeSavedUsd,
          outcome: smartResult.outcome,
          atMs: Date.now(),
        });
      }
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'ok',
        detail:
          `减仓 ${filledReduceQty} @ ${exitPrice} 已覆盖全部剩余持仓，按全平入账，净 ${booked.netPnl >= 0 ? '+' : ''}${booked.netPnl.toFixed(4)} USDT。` +
          (smartResult ? this.buildSmartExecutionNote(smartResult) : ''),
      };
    }

    /*
     * P1-5：汇总该持仓 opened_at 以来全部 purpose='entry' 已成交订单手续费，
     * 按 cutQty / currentQty 精确分摊本次减仓开仓费（模拟盘若已实记 Maker/Taker 开仓费同样优先使用）。
     */
    let allocatedEntryFee = paperEntryFee ?? 0;
    let shouldBookPartialEntryFee = !this.isDryRun;
    if (!this.isDryRun) {
      const totalEntryFee = positionStore.sumEntryFeesForPosition(
        traderId,
        decision.symbol,
        local.opened_at,
        local.entry_order_id,
      );
      const alreadyBookedEntryFee = local.booked_partial_entry_fee ?? 0;
      const remainingEntryFee = totalEntryFee - alreadyBookedEntryFee;
      if (remainingEntryFee !== 0 && local.quantity > 0) {
        const ratio = Math.min(1, filledReduceQty / local.quantity);
        allocatedEntryFee = remainingEntryFee * ratio;
      }
    } else if (local.entry_order_id) {
      const primaryEntryOrder = orderStore.findByExchangeOrderId(
        traderId,
        String(local.entry_order_id),
      );
      if (primaryEntryOrder && Number(primaryEntryOrder.fee) > 0) {
        const totalEntryFee = positionStore.sumEntryFeesForPosition(
          traderId,
          decision.symbol,
          local.opened_at,
          local.entry_order_id,
        );
        const alreadyBookedEntryFee = local.booked_partial_entry_fee ?? 0;
        const remainingEntryFee = Math.max(0, totalEntryFee - alreadyBookedEntryFee);
        if (remainingEntryFee > 0 && local.quantity > 0) {
          const ratio = Math.min(1, filledReduceQty / local.quantity);
          allocatedEntryFee = remainingEntryFee * ratio;
          shouldBookPartialEntryFee = true;
        }
      }
    }

    const partialPlaybook = isAiNative(this.deps.trader.mode)
      ? (decision.playbook ?? readAiNativePositionPlaybook(traderId, decision.symbol))
      : null;
    const netPnl = netPnlOf({ grossPnl, fee: exitFee + allocatedEntryFee, fundingFee: 0 });
    runInTransaction(() => {
      tradeStore.insert({
        traderId,
        symbol: decision.symbol,
        side: local.side === 'long' ? 'long' : 'short',
        quantity: filledReduceQty,
        entryPrice: local.entry_price,
        exitPrice,
        leverage: local.leverage,
        grossPnl,
        entryFee: allocatedEntryFee,
        exitFee,
        fundingFee: 0,
        closeReason: 'manual_partial',
        openedAt: local.opened_at,
        closedAt: new Date().toISOString(),
        source: 'bot',
        entryOrderId: null,
        exitOrderId: filledId,
        ...(partialPlaybook !== null ? { playbook: partialPlaybook } : {}),
        idempotent: false,
      });

      /* ④ 更新持仓：数量减、均价不变、已记部分毛盈亏/数量/分摊开仓费原子累加。 */
      positionStore.resize(traderId, decision.symbol, {
        quantity: remaining,
        entryPrice: local.entry_price,
        marginUsed: (remaining * local.entry_price) / Math.max(local.leverage, 1),
        addRealizedPartialPnl: grossPnl,
        addBookedPartialQty: filledReduceQty,
        ...(shouldBookPartialEntryFee && allocatedEntryFee !== 0
          ? { addBookedPartialEntryFee: allocatedEntryFee }
          : {}),
      });
    });

    /*
     * ⑤ 按剩余数量重挂保护。
     *
     * ⚠️ 与加仓同一处陷阱：收养进来的持仓本地 `stop_loss` 是 `null`，
     * 原样传下去会让 `stopPlaced` 为 false —— 而调用方按 §2.6 把**剩余部分
     * 全部平掉**。一笔合规的减仓指令因此把仓位清空。
     *
     * 减仓让敞口变小，用"平掉剩余"来处置"本地缺一条止损记录"就更过头了：
     * 那条规则是为「保护单**真的挂不上**」准备的。缺记录时按兜底比例补一个。
     */
    let stopForProtection = decision.stopLoss ?? local.stop_loss;
    /* 棘轮兜底（风控已按同一规则处理，这里防本地记录与风控视图不一致）：减仓不放松本地已有止损。 */
    if (
      stopForProtection !== null &&
      stopForProtection > 0 &&
      local.stop_loss !== null &&
      local.stop_loss > 0 &&
      (isLong ? stopForProtection < local.stop_loss : stopForProtection > local.stop_loss)
    ) {
      stopForProtection = local.stop_loss;
    }
    if (stopForProtection === null || !(stopForProtection > 0)) {
      const fallbackPercent = this.effectiveConfig().riskControl.fallbackStopLossPercent;
      stopForProtection = fallbackStopPrice(exitPrice, local.side === 'long', fallbackPercent);
      this.emit(
        'warn',
        `${decision.symbol} 减仓时本地没有止损记录（可能是收养的仓位），已按兜底比例 ${fallbackPercent}% 补挂 ${stopForProtection.toFixed(6)} —— 请按你自己的失效位调一次。`,
      );
    }

    const targetForReduceProtection = decision.takeProfit ?? local.take_profit;
    const keepLiveReduceStop =
      useMakerFirst &&
      (await this.isUnchangedClosePositionStopLive(
        decision.symbol,
        local.stop_loss,
        local.stop_order_id,
        stopForProtection,
      ));
    const protection =
      keepLiveReduceStop && targetForReduceProtection === null && local.take_profit === null
        ? { stopPlaced: true, targetPlaced: false, settledImmediately: false, failures: [] as string[] }
        : await this.replaceProtection({
            symbol: decision.symbol,
            side: isLong ? 'long' : 'short',
            quantity: remaining,
            stop: keepLiveReduceStop ? null : stopForProtection,
            target: targetForReduceProtection,
            traderId,
            ...(keepLiveReduceStop
              ? { preserveStop: { stop: local.stop_loss, stopOrderId: local.stop_order_id } }
              : {}),
          });

    if (protection.settledImmediately) {
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'ok',
        detail: `减仓 ${filledReduceQty} @ ${exitPrice} 后剩余仓位止盈单当场穿越盘口成交，已全部止盈结清。`,
      };
    }

    if (!protection.stopPlaced) {
      await this.flattenAndBook(decision.symbol, remaining, local.side === 'long' ? 'long' : 'short', traderId, exitPrice);
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'failed',
        detail: `减仓 ${filledReduceQty} 已成交，但剩余部分的保护单挂不上（${protection.failures.join('；') || '原因未知'}），已按 §2.6 平掉剩余 ${remaining}。`,
      };
    }

    if (smartResult) {
      this.recordSmartExecutionTelemetry({
        symbol: normalizeSymbol(decision.symbol),
        action: decision.action,
        purpose: 'exit',
        policy: 'maker_first',
        makerQty: smartResult.makerQty,
        takerQty: smartResult.takerQty,
        makerNotionalUsd: smartResult.makerNotionalUsd,
        takerNotionalUsd: smartResult.takerNotionalUsd,
        urgentMarketNotionalUsd: smartResult.urgentMarketNotionalUsd,
        estimatedFeeSavedUsd: smartResult.estimatedFeeSavedUsd,
        outcome: smartResult.outcome,
        atMs: Date.now(),
      });
    } else if (isPortfolioQuant(this.deps.trader.mode)) {
      this.recordSmartExecutionTelemetry({
        symbol: normalizeSymbol(decision.symbol),
        action: decision.action,
        purpose: 'exit',
        policy: 'market',
        makerQty: 0,
        takerQty: filledReduceQty,
        makerNotionalUsd: 0,
        takerNotionalUsd: 0,
        urgentMarketNotionalUsd: filledReduceQty * exitPrice,
        estimatedFeeSavedUsd: 0,
        outcome: 'urgent_market',
        atMs: Date.now(),
      });
    }

    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'ok',
      detail:
        `减仓 ${filledReduceQty} @ ${exitPrice}，本笔平仓净 ${netPnl >= 0 ? '+' : ''}${netPnl.toFixed(4)} USDT（${this.isDryRun ? '模拟盘：含按往返费率估算的两侧手续费' : allocatedEntryFee !== 0 ? '含按比例分摊开仓费' : '不含开仓费'}），` +
        `剩余 ${remaining}，保护单已按剩余数量重挂。` +
        (smartResult ? this.buildSmartExecutionNote(smartResult) : ''),
    };
  }

  /**
   * V5 并发入场前短锁准备（`executeOpen` 前半段：设保证金模式/杠杆、算数量、校止损触发侧与漂移门禁）。
   * 绝不持锁发 Maker 单或睡眠，准备完毕立即释放写锁。
   */
  private async prepareOpenForMaker(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    maxMarginUsd?: number,
  ): Promise<
    | { ok: false; outcome: ExecutionLogEntry }
    | { ok: true; decision: Decision; quantity: number; fallbackPrice: number }
  > {
    const traderId = this.deps.trader.id;
    const symbol = normalizeSymbol(decision.symbol);
    const isLong = decision.action === 'open_long';

    if (!snapshot) {
      return {
        ok: false,
        outcome: { action: decision.action, symbol, status: 'skipped', detail: '该标的没有可用的行情快照。' },
      };
    }

    if (this.otherTraderOpenSymbolsOnAccount().has(symbol)) {
      return {
        ok: false,
        outcome: {
          action: decision.action,
          symbol,
          status: 'rejected',
          detail: `同账户其它机器人已持有或挂单 ${symbol}，单向持仓模式下禁止共享同一标的开仓。`,
        },
      };
    }

    const wantedMode = decision.marginMode ?? this.effectiveConfig().riskControl.marginMode;
    if (this.verifiedExchangeMarginMode.get(symbol) !== wantedMode) {
      const ok = await this.deps.broker.setMarginType(
        symbol,
        wantedMode === 'isolated' ? 'ISOLATED' : 'CROSSED',
      );
      if (ok) {
        this.verifiedExchangeMarginMode.set(symbol, wantedMode);
        this.marginSet.set(symbol, wantedMode);
      } else {
        this.emit(
          'warn',
          `${symbol} 的保证金模式未能设为${wantedMode === 'isolated' ? '逐仓' : '全仓'}（该标的可能已有持仓或挂单）—— 本次开仓继续，但这一仓的损失上限按当前模式计算。`,
        );
      }
    }

    const leverageResult = await this.deps.broker.setLeverage(symbol, decision.leverage);
    if (leverageResult.note) this.emit('warn', leverageResult.note);
    if (!leverageResult.ok) {
      return {
        ok: false,
        outcome: {
          action: decision.action,
          symbol,
          status: 'skipped',
          detail:
            `${symbol} 的杠杆未能设为风控批准的 ${decision.leverage}x` +
            `${leverageResult.note ? `（${leverageResult.note}）` : ''} —— 无法确认实际杠杆与保证金占用，本笔不开。`,
        },
      };
    }

    let preparedDecision = decision;
    const actualLeverage = Number(leverageResult.leverage);
    if (Number.isFinite(actualLeverage) && actualLeverage > 0 && actualLeverage < preparedDecision.leverage) {
      const ratio = actualLeverage / preparedDecision.leverage;
      const scaledUsd = preparedDecision.positionSizeUsd * ratio;
      const cached = this.leverageCapCache.get(symbol);
      if (cached === undefined || actualLeverage < cached) {
        this.leverageCapCache.set(symbol, actualLeverage);
      }
      this.emit(
        'warn',
        `${symbol} 交易所只接受 ${actualLeverage}x（风控批准 ${preparedDecision.leverage}x）—— ` +
          `名义已按比例从 $${preparedDecision.positionSizeUsd.toFixed(2)} 缩到 $${scaledUsd.toFixed(2)}，` +
          '保证金占用不超过风控核定值。',
      );
      const scaled: Decision = { ...preparedDecision, leverage: actualLeverage, positionSizeUsd: scaledUsd };
      delete scaled.quantity;
      preparedDecision = scaled;
    }

    const price = await this.deps.broker.getMarkPrice(symbol).catch(() => snapshot.price);
    if (!(price > 0)) {
      return {
        ok: false,
        outcome: { action: preparedDecision.action, symbol, status: 'skipped', detail: '没有可用价格。' },
      };
    }

    let quantity =
      preparedDecision.quantity && preparedDecision.quantity > 0
        ? preparedDecision.quantity
        : this.deps.registry.notionalToQuantity(symbol, preparedDecision.positionSizeUsd, price);
    if (
      quantity > 0 &&
      maxMarginUsd !== undefined &&
      Number.isFinite(maxMarginUsd) &&
      maxMarginUsd > 0
    ) {
      const estMargin = (quantity * price) / Math.max(1, preparedDecision.leverage);
      if (estMargin > maxMarginUsd * 1.001) {
        quantity = this.deps.registry.notionalToQuantity(
          symbol,
          maxMarginUsd * Math.max(1, preparedDecision.leverage),
          price,
        );
      }
    }
    const minNotional = this.deps.registry.minNotional(symbol);
    if (minNotional > 0 && quantity > 0 && quantity * price < minNotional) {
      const bumped = this.deps.registry.roundQuantityUp(symbol, quantity);
      const bumpedMargin = (bumped * price) / Math.max(1, preparedDecision.leverage);
      const withinMarginBudget =
        maxMarginUsd === undefined || !Number.isFinite(maxMarginUsd) || bumpedMargin <= maxMarginUsd;
      if (bumped > quantity && bumped * price >= minNotional && withinMarginBudget) {
        quantity = bumped;
      }
    }
    if (quantity <= 0) {
      return {
        ok: false,
        outcome: {
          action: preparedDecision.action,
          symbol,
          status: 'rejected',
          detail: `名义价值 ${preparedDecision.positionSizeUsd.toFixed(2)} 在价格 ${price} 下取整后为 0 张。`,
        },
      };
    }

    const side: 'BUY' | 'SELL' = isLong ? 'BUY' : 'SELL';
    const rejectBefore = (detail: string) => {
      this.emit('warn', `${symbol} ${detail}`);
      this.recordOrder({
        traderId,
        exchangeOrderId: null,
        clientOrderId: makeClientId('entry', symbol),
        symbol,
        side,
        type: 'MARKET',
        purpose: 'entry',
        quantity,
        price: null,
        triggerPrice: null,
        status: 'REJECTED',
        avgPrice: null,
        filledQty: 0,
        error: detail,
      });
      return {
        ok: false as const,
        outcome: { action: preparedDecision.action, symbol, status: 'rejected' as const, detail },
      };
    };

    const markBefore = await this.deps.broker.getMarkPrice(symbol).catch(() => price);
    if (preparedDecision.stopLoss && preparedDecision.stopLoss > 0) {
      const exitSide: 'BUY' | 'SELL' = isLong ? 'SELL' : 'BUY';
      if (
        markBefore > 0 &&
        !this.deps.registry.isValidTrigger(preparedDecision.stopLoss, 'STOP_MARKET', exitSide, markBefore)
      ) {
        return rejectBefore(
          `开仓前止损已失效：触发价 ${preparedDecision.stopLoss} 位于当前标记价 ${markBefore} 的错误一侧，本次不开仓。`,
        );
      }
    }

    const refPrice = snapshot.price;
    if (markBefore > 0 && refPrice > 0) {
      const adverseDrift = isLong ? markBefore - refPrice : refPrice - markBefore;
      const adverseDriftPct = (adverseDrift / refPrice) * 100;
      const maxDriftPct = isMajorSymbol(symbol) ? 0.8 : 1.5;
      const stopDist =
        preparedDecision.stopLoss && preparedDecision.stopLoss > 0
          ? Math.abs(refPrice - preparedDecision.stopLoss)
          : 0;
      if (adverseDriftPct > maxDriftPct || (stopDist > 0 && adverseDrift > stopDist * 0.5)) {
        return rejectBefore(
          `入场滑点漂移门禁拦截：参考价 ${refPrice}，标记价 ${markBefore}，不利漂移 ${adverseDriftPct.toFixed(2)}%，拒绝追单。`,
        );
      }
    }

    return {
      ok: true,
      decision: preparedDecision,
      quantity,
      fallbackPrice: markBefore > 0 ? markBefore : price,
    };
  }

  /** V5 并发加仓前短锁准备（检查持仓、同步风控降档杠杆与精确数量）。 */
  private async prepareAddForMaker(decision: Decision): Promise<
    | { ok: false; outcome: ExecutionLogEntry }
    | {
        ok: true;
        decision: Decision;
        quantity: number;
        effectiveLeverage: number;
        side: 'BUY' | 'SELL';
        fallbackPrice: number;
      }
  > {
    const traderId = this.deps.trader.id;
    const local = positionStore.getOpenBySymbol(traderId, decision.symbol);
    if (!local) {
      return {
        ok: false,
        outcome: {
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `${decision.symbol} 没有持仓，不能加仓。`,
        },
      };
    }

    const mark = await this.deps.broker.getMarkPrice(decision.symbol).catch(() => 0);
    const price = mark > 0 ? mark : local.entry_price;
    if (!(price > 0)) {
      return {
        ok: false,
        outcome: {
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `${decision.symbol} 拿不到价格，无法加仓。`,
        },
      };
    }

    let preparedDecision = decision;
    const wantedLeverage =
      Number.isFinite(preparedDecision.leverage) && preparedDecision.leverage > 0
        ? preparedDecision.leverage
        : local.leverage;
    let effectiveLeverage = local.leverage;
    if (wantedLeverage !== local.leverage) {
      const leverageResult = await this.deps.broker.setLeverage(preparedDecision.symbol, wantedLeverage);
      if (leverageResult.note) this.emit('warn', leverageResult.note);
      if (!leverageResult.ok) {
        return {
          ok: false,
          outcome: {
            action: preparedDecision.action,
            symbol: preparedDecision.symbol,
            status: 'skipped',
            detail: `${preparedDecision.symbol} 加仓调整杠杆至 ${wantedLeverage}x 失败，已跳过本次加仓。`,
          },
        };
      }
      const actualLeverage = Number(leverageResult.leverage);
      effectiveLeverage =
        Number.isFinite(actualLeverage) && actualLeverage > 0 ? actualLeverage : wantedLeverage;
      if (effectiveLeverage < wantedLeverage) {
        const cached = this.leverageCapCache.get(preparedDecision.symbol);
        if (cached === undefined || effectiveLeverage < cached) {
          this.leverageCapCache.set(preparedDecision.symbol, effectiveLeverage);
        }
        const ratio = effectiveLeverage / wantedLeverage;
        const scaled: Decision = {
          ...preparedDecision,
          leverage: effectiveLeverage,
          positionSizeUsd: preparedDecision.positionSizeUsd * ratio,
        };
        delete scaled.quantity;
        preparedDecision = scaled;
      }
    }

    const addQty =
      typeof preparedDecision.quantity === 'number' &&
      Number.isFinite(preparedDecision.quantity) &&
      preparedDecision.quantity > 0
        ? preparedDecision.quantity
        : this.deps.registry.notionalToQuantity(
            preparedDecision.symbol,
            preparedDecision.positionSizeUsd,
            price,
          );
    if (!(addQty > 0)) {
      return {
        ok: false,
        outcome: {
          action: preparedDecision.action,
          symbol: preparedDecision.symbol,
          status: 'skipped',
          detail: `拟加仓名义 $${preparedDecision.positionSizeUsd.toFixed(2)} 按步长取整后为 0，没有可下数量。`,
        },
      };
    }

    return {
      ok: true,
      decision: preparedDecision,
      quantity: addQty,
      effectiveLeverage,
      side: local.side === 'long' ? 'BUY' : 'SELL',
      fallbackPrice: price,
    };
  }

  /**
   * V5 Smart Execution 2.0 并发两段式批量执行器（供 `portfolioQuantCycle.ts` 接入）。
   *
   * - 紧急市价腿先行（短锁执行，不污染 Maker 成交率统计）；
   * - 非紧急 Maker 腿全并发锁外运行（`executeConcurrentMakerBatch`：平仓 35s / 入场 40s，初始放置并发 6）；
   * - 仅在 `< 250ms` 准备阶段与 `< 300ms` 结算阶段获取 `withExchangeWriteLock`，绝不持锁睡眠；
   * - 入场腿启用事前保证金预留（`availableMarginUsd`）防多腿并发 `-2019`；单腿成交瞬间立刻建仓并挂出 `STOP_MARKET`；
   * - 全部活跃 Maker 腿注册进 `this.activeMakerLegs`，30s 止损守卫/手工平仓/停机可 0ms 精准抢占。
   */
  private async executeV5SmartBatch(input: {
    phase: 'exit' | 'entry';
    decisions: readonly Decision[];
    snapshots: Map<string, MarketSnapshot>;
    availableMarginUsd?: number;
    freshHighWater: number;
    config: StrategyConfig;
    patienceMs?: number;
  }): Promise<Array<{ decision: Decision; outcome: ExecutionLogEntry }>> {
    const traderId = this.deps.trader.id;
    const total = input.decisions.length;
    const resultsByIndex = new Array<{ decision: Decision; outcome: ExecutionLogEntry }>(total);
    if (total === 0) return [];

    const isExitPhase = input.phase === 'exit';
    const forceMarket = input.patienceMs === 0;
    const urgentItems: Array<{ index: number; decision: Decision }> = [];
    const makerItems: Array<{ index: number; decision: Decision }> = [];

    for (let i = 0; i < total; i += 1) {
      const dec = input.decisions[i]!;
      const makerEligible =
        !forceMarket && shouldUseMakerFirst(dec, isExitPhase ? 'model_decision' : undefined);
      if (makerEligible) {
        makerItems.push({ index: i, decision: dec });
      } else {
        urgentItems.push({
          index: i,
          decision:
            forceMarket && dec.executionPolicy === 'maker_first'
              ? { ...dec, executionPolicy: 'market' }
              : dec,
        });
      }
    }

    // 1) 紧急市价腿优先执行（短锁逐笔完成，立即释放保证金与仓位）
    for (const item of urgentItems) {
      const dec = item.decision;
      if (this.stopRequested) {
        resultsByIndex[item.index] = {
          decision: dec,
          outcome: { action: dec.action, symbol: dec.symbol, status: 'skipped', detail: '检测到停机请求，跳过剩余调仓腿。' },
        };
        continue;
      }
      if (this.positionModeBlocked !== null) {
        resultsByIndex[item.index] = {
          decision: dec,
          outcome: { action: dec.action, symbol: dec.symbol, status: 'skipped', detail: this.positionModeBlocked },
        };
        continue;
      }
      await this.withExchangeWriteLock(async () => {
        if (this.stopRequested) {
          resultsByIndex[item.index] = {
            decision: dec,
            outcome: { action: dec.action, symbol: dec.symbol, status: 'skipped', detail: '检测到停机请求，跳过剩余调仓腿。' },
          };
          return;
        }
        const riskIncreasing = isOpenAction(dec.action) || dec.action === 'add_to_position';
        let availForOpen: number | undefined;
        if (riskIncreasing) {
          const latestAcct = await this.deps.broker.getAccountState();
          availForOpen = latestAcct.availableBalance;
          const legDailyPnl = tradeStore.realizedPnlToday(traderId);
          const legBreaker = checkCircuitBreakers(input.config, latestAcct.equity, {
            highWaterEquity: input.freshHighWater,
            dailyRealizedPnl: legDailyPnl,
          });
          if (legBreaker.blocked || this.status === 'safe_mode') {
            resultsByIndex[item.index] = {
              decision: dec,
              outcome: {
                action: dec.action,
                symbol: dec.symbol,
                status: 'skipped',
                detail: legBreaker.blocked ? legBreaker.reason : '当前处于安全模式，暂停新开与加仓。',
              },
            };
            return;
          }
        }
        const normSym = normalizeSymbol(dec.symbol) || dec.symbol;
        try {
          let outcome: ExecutionLogEntry;
          if (isCloseAction(dec.action)) {
            outcome = await this.executeClose(dec, 'model_decision');
          } else if (dec.action === 'reduce_position') {
            outcome = await this.executeReduce(dec);
          } else if (dec.action === 'add_to_position') {
            outcome = await this.executeAdd(dec);
          } else {
            outcome = await this.executeOpen(dec, input.snapshots.get(normSym), availForOpen);
          }
          resultsByIndex[item.index] = { decision: dec, outcome };
        } catch (error) {
          const detail = (error as Error).message;
          this.emit('error', `[量化组合] ${dec.action} ${dec.symbol} 执行失败：${detail}`);
          resultsByIndex[item.index] = {
            decision: dec,
            outcome: { action: dec.action, symbol: dec.symbol, status: 'failed', detail },
          };
          if (isHedgeModeError(detail) && this.positionModeBlocked === null) {
            this.positionModeBlocked =
              '账户当前是双向持仓模式（Hedge Mode），而本机器人只按单向持仓模式下单。';
          }
        }
      });
    }

    // 2) 非紧急 Maker 腿全并发锁外执行（短锁准备 → 锁外并发监控 → 成交瞬间短锁结算与即刻 SL 保护）
    if (makerItems.length > 0) {
      const isBinance = this.isBinanceExchange();
      interface V5BatchLegMeta {
        originalIndex: number;
        decision: Decision;
        preparedDecision: Decision;
        preparedQuantity: number;
        preparedEffectiveLeverage: number;
        preparedRefPrice: number;
        preparedSide: 'BUY' | 'SELL';
        preSettledOutcome?: ExecutionLogEntry;
      }

      const legs: ConcurrentMakerLegSpec<V5BatchLegMeta>[] = makerItems.map(({ index, decision }) => {
        const normSym = normalizeSymbol(decision.symbol) || decision.symbol;
        const snap = input.snapshots.get(normSym);
        const local = positionStore.getOpenBySymbol(traderId, normSym);
        const isEntryLeg = isOpenAction(decision.action) || decision.action === 'add_to_position';
        const fallbackPrice = snap?.price || local?.entry_price || 0;
        let side: 'BUY' | 'SELL';
        let prefix: string;
        if (decision.action === 'open_long') {
          side = 'BUY';
          prefix = 'entry';
        } else if (decision.action === 'open_short') {
          side = 'SELL';
          prefix = 'entry';
        } else if (decision.action === 'close_long') {
          side = 'SELL';
          prefix = 'exit';
        } else if (decision.action === 'close_short') {
          side = 'BUY';
          prefix = 'exit';
        } else if (decision.action === 'add_to_position') {
          side = local?.side === 'short' ? 'SELL' : 'BUY';
          prefix = 'add';
        } else {
          side = local?.side === 'short' ? 'BUY' : 'SELL';
          prefix = 'reduce';
        }
        const initialQty =
          isCloseAction(decision.action) && local
            ? local.quantity
            : typeof decision.quantity === 'number' && decision.quantity > 0
              ? decision.quantity
              : fallbackPrice > 0
                ? this.deps.registry.notionalToQuantity(normSym, decision.positionSizeUsd, fallbackPrice)
                : 0;
        const lev = Math.max(1, decision.leverage || local?.leverage || 1);

        return {
          id: `${input.phase}-${normSym}-${index}`,
          estimatedNotionalUsd: Math.abs(decision.positionSizeUsd || initialQty * fallbackPrice),
          input: {
            symbol: normSym,
            side,
            quantity: initialQty,
            purpose: isEntryLeg ? 'entry' : 'exit',
            isEntry: isEntryLeg,
            reduceOnly: !isEntryLeg,
            leverage: lev,
            fallbackPrice,
            clientOrderIdPrefix: prefix,
          },
          meta: {
            originalIndex: index,
            decision,
            preparedDecision: decision,
            preparedQuantity: initialQty,
            preparedEffectiveLeverage: lev,
            preparedRefPrice: fallbackPrice,
            preparedSide: side,
          },
        };
      });

      const batchPatienceMs =
        typeof input.patienceMs === 'number' && Number.isFinite(input.patienceMs) && input.patienceMs > 0
          ? input.patienceMs
          : isExitPhase
            ? V5_EXIT_PATIENCE_MS
            : V5_ENTRY_PATIENCE_MS;

      await executeConcurrentMakerBatch<V5BatchLegMeta>(this.smartExecutionCtx(), legs, {
        placeConcurrency: BATCH_PLACE_CONCURRENCY,
        batchPatienceMs,
        signal: this.stopAbortController.signal,
        ...(input.phase === 'entry' && input.availableMarginUsd !== undefined
          ? { availableMarginUsd: input.availableMarginUsd }
          : {}),
        ...(isBinance ? { bookTickerOwnerId: `v5-${input.phase}-${traderId}` } : {}),
        onBeforeLeg: async (leg, beforeCtx) => {
          const meta = leg.meta!;
          const dec = meta.decision;
          const normSym = normalizeSymbol(dec.symbol) || dec.symbol;
          const legMaxMarginUsd =
            beforeCtx?.maxLegMarginUsd ?? beforeCtx?.reservedMarginUsd ?? input.availableMarginUsd;
          return this.withExchangeWriteLock(async () => {
            if (this.stopRequested) {
              meta.preSettledOutcome = {
                action: dec.action,
                symbol: normSym,
                status: 'skipped',
                detail: '检测到停机请求，跳过剩余调仓腿。',
              };
              return { proceed: false, skipReason: 'stopping' };
            }
            if (this.positionModeBlocked !== null) {
              meta.preSettledOutcome = {
                action: dec.action,
                symbol: normSym,
                status: 'skipped',
                detail: this.positionModeBlocked,
              };
              return { proceed: false, skipReason: 'position_mode_blocked' };
            }

            if (isCloseAction(dec.action)) {
              const local = positionStore.getOpenBySymbol(traderId, normSym);
              if (!local) {
                meta.preSettledOutcome = {
                  action: dec.action,
                  symbol: normSym,
                  status: 'skipped',
                  detail: '本地没有该持仓的记录，无法平仓。',
                };
                return { proceed: false, skipReason: 'no_local_position' };
              }
              let closeQty = local.quantity;
              if (!this.isDryRun) {
                const livePositions = await this.deps.broker.getPositions(normSym).catch(() => null);
                if (livePositions !== null && livePositions.length === 0) {
                  await this.bookVanishedPosition(local);
                  await this.settleStaleOrders(normSym, { ignoreGraceWindow: true }).catch(() => undefined);
                  meta.preSettledOutcome = {
                    action: dec.action,
                    symbol: normSym,
                    status: 'ok',
                    detail: `${normSym} 在交易所侧已无持仓，已按干净平仓对账结清本地记录。`,
                  };
                  return { proceed: false, skipReason: 'already_flat' };
                }
                if (livePositions && livePositions[0] && livePositions[0].quantity > 0) {
                  closeQty = Math.min(local.quantity, livePositions[0].quantity);
                }
              }
              meta.preparedQuantity = closeQty;
              meta.preparedRefPrice = local.entry_price;
              return {
                proceed: true,
                inputOverride: {
                  quantity: closeQty,
                  side: local.side === 'long' ? 'SELL' : 'BUY',
                  fallbackPrice: local.entry_price,
                },
              };
            }

            if (dec.action === 'reduce_position') {
              const local = positionStore.getOpenBySymbol(traderId, normSym);
              if (!local) {
                meta.preSettledOutcome = {
                  action: dec.action,
                  symbol: normSym,
                  status: 'failed',
                  detail: `${normSym} 没有持仓，无法减仓。`,
                };
                return { proceed: false, skipReason: 'no_local_position' };
              }
              const otherTraderOwns = !this.isDryRun && this.otherTraderOpenSymbolsOnAccount().has(normSym);
              let liveCapQty = local.quantity;
              if (!this.isDryRun) {
                const liveBefore = await this.deps.broker.getPositions(normSym).catch(() => null);
                if (liveBefore !== null && liveBefore.length === 0) {
                  await this.bookVanishedPosition(local);
                  await this.settleStaleOrders(normSym, { ignoreGraceWindow: true }).catch(() => undefined);
                  meta.preSettledOutcome = {
                    action: dec.action,
                    symbol: normSym,
                    status: 'ok',
                    detail: `${normSym} 减仓前核查交易所已无持仓，已按干净平仓对账结清本地记录。`,
                  };
                  return { proceed: false, skipReason: 'already_flat' };
                }
                if (liveBefore && liveBefore[0] && liveBefore[0].quantity > 0 && !otherTraderOwns) {
                  liveCapQty = Math.min(local.quantity, liveBefore[0].quantity);
                }
              }
              const mark = await this.deps.broker.getMarkPrice(normSym).catch(() => 0);
              const refPrice = mark > 0 ? mark : local.entry_price;
              const rawReduceQty =
                typeof dec.quantity === 'number' &&
                Number.isFinite(dec.quantity) &&
                dec.quantity > 0 &&
                dec.quantity < local.quantity
                  ? dec.quantity
                  : this.deps.registry.notionalToQuantity(
                      normSym,
                      dec.positionSizeUsd,
                      refPrice > 0 ? refPrice : local.entry_price,
                    );
              const reduceQty = Math.min(rawReduceQty, liveCapQty);
              if (!(reduceQty > 0) || (reduceQty >= local.quantity && liveCapQty >= local.quantity)) {
                meta.preSettledOutcome = {
                  action: dec.action,
                  symbol: normSym,
                  status: 'skipped',
                  detail: `拟减数量 ${reduceQty} 不合法（持仓 ${local.quantity}），本次减仓未执行。`,
                };
                return { proceed: false, skipReason: 'invalid_reduce_qty' };
              }
              meta.preparedQuantity = reduceQty;
              meta.preparedRefPrice = refPrice;
              return {
                proceed: true,
                inputOverride: {
                  quantity: reduceQty,
                  side: local.side === 'long' ? 'SELL' : 'BUY',
                  fallbackPrice: refPrice,
                },
              };
            }

            // 入场 / 加仓短锁检查熔断与安全模式
            const latestAcct = await this.deps.broker.getAccountState();
            const legDailyPnl = tradeStore.realizedPnlToday(traderId);
            const legBreaker = checkCircuitBreakers(input.config, latestAcct.equity, {
              highWaterEquity: input.freshHighWater,
              dailyRealizedPnl: legDailyPnl,
            });
            if (legBreaker.blocked || this.status === 'safe_mode') {
              meta.preSettledOutcome = {
                action: dec.action,
                symbol: normSym,
                status: 'skipped',
                detail: legBreaker.blocked ? legBreaker.reason : '当前处于安全模式，暂停新开与加仓。',
              };
              return { proceed: false, skipReason: 'circuit_breaker' };
            }

            if (dec.action === 'add_to_position') {
              const prep = await this.prepareAddForMaker(dec);
              if (!prep.ok) {
                meta.preSettledOutcome = prep.outcome;
                return { proceed: false, skipReason: 'add_prep_skipped' };
              }
              meta.preparedDecision = prep.decision;
              meta.preparedQuantity = prep.quantity;
              meta.preparedEffectiveLeverage = prep.effectiveLeverage;
              meta.preparedRefPrice = prep.fallbackPrice;
              meta.preparedSide = prep.side;
              return {
                proceed: true,
                inputOverride: {
                  quantity: prep.quantity,
                  side: prep.side,
                  leverage: prep.effectiveLeverage,
                  fallbackPrice: prep.fallbackPrice,
                },
              };
            }

            const prep = await this.prepareOpenForMaker(
              dec,
              input.snapshots.get(normSym),
              legMaxMarginUsd,
            );
            if (!prep.ok) {
              meta.preSettledOutcome = prep.outcome;
              return { proceed: false, skipReason: 'open_prep_skipped' };
            }
            meta.preparedDecision = prep.decision;
            meta.preparedQuantity = prep.quantity;
            meta.preparedEffectiveLeverage = prep.decision.leverage;
            meta.preparedRefPrice = prep.fallbackPrice;
            return {
              proceed: true,
              inputOverride: {
                quantity: prep.quantity,
                leverage: prep.decision.leverage,
                fallbackPrice: prep.fallbackPrice,
              },
            };
          });
        },
        onLegActive: (symbol, abortLeg) => {
          const ctrl = new AbortController();
          ctrl.signal.addEventListener('abort', () => abortLeg(), { once: true });
          return this.registerActiveMakerLeg(symbol, ctrl);
        },
        onLegSettled: async (legResult) => {
          const meta = legResult.meta!;
          const dec = meta.preparedDecision;
          const normSym = normalizeSymbol(dec.symbol) || dec.symbol;
          if (meta.preSettledOutcome) {
            resultsByIndex[meta.originalIndex] = { decision: meta.decision, outcome: meta.preSettledOutcome };
            return;
          }
          if (!legResult.result) {
            if (legResult.status === 'skipped') {
              const detail =
                legResult.skipReason === 'insufficient_pre_reserved_margin'
                  ? `${normSym} 并发入场保证金预留不足，已跳过以防 -2019 撞单。`
                  : legResult.skipReason === 'aborted'
                    ? '检测到停机或抢占中止，跳过该 Maker 调仓腿。'
                    : `${normSym} 跳过（${legResult.skipReason ?? 'skipped'}）。`;
              resultsByIndex[meta.originalIndex] = {
                decision: dec,
                outcome: { action: dec.action, symbol: normSym, status: 'skipped', detail },
              };
              return;
            }
            const errMsg = legResult.error ?? 'Smart Execution 批量腿执行失败';
            this.emit('error', `[量化组合] ${dec.action} ${normSym} 并发执行失败：${errMsg}`);
            if (isHedgeModeError(errMsg) && this.positionModeBlocked === null) {
              this.positionModeBlocked =
                '账户当前是双向持仓模式（Hedge Mode），而本机器人只按单向持仓模式下单。';
            }
            resultsByIndex[meta.originalIndex] = {
              decision: dec,
              outcome: { action: dec.action, symbol: normSym, status: 'failed', detail: errMsg },
            };
            return;
          }

          const smartRes = legResult.result;
          if (smartRes.filledQty <= 0 && (smartRes.outcome === 'skipped' || legResult.status === 'skipped')) {
            const detail = smartRes.driftCapped
              ? `${normSym} Maker 耐心窗结束时逆向漂移超上限，拒绝市价追顶跳过。`
              : `${normSym} Maker 挂单已撤（未成交，状态 ${smartRes.status}）。`;
            resultsByIndex[meta.originalIndex] = {
              decision: dec,
              outcome: { action: dec.action, symbol: normSym, status: 'skipped', detail },
            };
            return;
          }

          // 单腿成交瞬间立刻短锁结算并挂出 STOP_MARKET（绝不等兄弟腿！）
          await this.withExchangeWriteLock(async () => {
            try {
              let outcome: ExecutionLogEntry;
              if (isCloseAction(dec.action)) {
                outcome = await this.executeClose(dec, 'model_decision', {
                  smartResult: smartRes,
                  expectedQty: meta.preparedQuantity,
                });
              } else if (dec.action === 'reduce_position') {
                outcome = await this.executeReduce(dec, {
                  smartResult: smartRes,
                  expectedQty: meta.preparedQuantity,
                  refPrice: meta.preparedRefPrice,
                });
              } else if (dec.action === 'add_to_position') {
                outcome = await this.executeAdd(dec, {
                  smartResult: smartRes,
                  quantity: meta.preparedQuantity,
                  effectiveLeverage: meta.preparedEffectiveLeverage,
                  side: meta.preparedSide,
                });
              } else {
                outcome = await this.executeOpen(dec, input.snapshots.get(normSym), undefined, {
                  smartResult: smartRes,
                  quantity: meta.preparedQuantity,
                });
              }
              resultsByIndex[meta.originalIndex] = { decision: dec, outcome };
            } catch (error) {
              const detail = (error as Error).message;
              this.emit('error', `[量化组合] ${dec.action} ${normSym} 结算失败：${detail}`);
              resultsByIndex[meta.originalIndex] = {
                decision: dec,
                outcome: { action: dec.action, symbol: normSym, status: 'failed', detail },
              };
            }
          });
        },
      });
    }

    return resultsByIndex.filter((r): r is { decision: Decision; outcome: ExecutionLogEntry } => Boolean(r));
  }

  /**
   * 按给定数量重挂保护单（**先撤后挂由调用方完成**）。
   *
   * 返回止损有没有挂上 —— **那一个是"仓位是否受保护"的判据**。
   * 止盈挂了更好，没挂不构成"裸仓"。
   */
  /** 重挂保护单并同步写回本地单号（委托 `protectionFlow.ts`）。 */
  private async replaceProtection(input: {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    stop: number | null;
    target: number | null;
    traderId: number;
    preserveStop?: { stop: number | null; stopOrderId: string | null };
    preserveTarget?: { target: number | null; tpOrderId: string | null };
  }): Promise<{
    stopPlaced: boolean;
    targetPlaced: boolean;
    settledImmediately?: boolean;
    failures: string[];
  }> {
    return replaceProtectionForTrader(this.protectionFlowCtx(), input);
  }

  /** 用本地记录里的价位恢复保护单（委托 `protectionFlow.ts`）。 */
  private async restoreProtection(
    local: {
      symbol: string;
      side: string;
      quantity: number;
      stop_loss: number | null;
      take_profit: number | null;
    },
    traderId: number,
    symbol: string,
  ): Promise<void> {
    return restoreProtectionForTrader(this.protectionFlowCtx(), local, traderId, symbol);
  }

  /** 平掉整个仓位并记账（委托 `protectionFlow.ts`）。 */
  private async flattenAndBook(
    symbol: string,
    quantity: number,
    side: 'long' | 'short',
    traderId: number,
    fallbackPrice: number,
  ): Promise<void> {
    return flattenAndBookForTrader(
      this.protectionFlowCtx(),
      symbol,
      quantity,
      side,
      traderId,
      fallbackPrice,
    );
  }

  /** 执行调整保护位（委托 `protectionFlow.ts`）。 */
  private async executeAdjust(decision: Decision): Promise<ExecutionLogEntry> {
    return executeAdjustForTrader(this.protectionFlowCtx(), decision);
  }

  /** 三态回查交易所活止损（委托 `protectionFlow.ts`）。 */
  private async hasLiveStop(
    symbol: string,
    expectedStop: number | null,
  ): Promise<'yes' | 'no' | 'unknown'> {
    return hasLiveStopForTrader(this.protectionFlowCtx(), symbol, expectedStop);
  }

  /* ---------------------------------------------------------------------- */

  /**
   * 操作员在控制台上手工平掉一个持仓。
   *
   * ## 为什么它必须随时可用
   *
   * 这里原本**没有**这个能力：控制台上的「平仓」按钮只弹一个说明弹窗，
   * 理由是"机器人自己在管理持仓，控制台不该和它抢"。
   *
   * **那个理由把"代码整洁"放在了"操作员对自己资金的控制权"前面。**
   * 一个止不住手的操作员是被困住的 —— 无论机器人当时在做什么，
   * **人都必须能立刻退出。这是最高权限，不该被任何设计考量限制。**
   *
   * ## 顺序不可颠倒（§2.7）
   *
   * **先撤该标的的全部挂单，再市价平仓。**
   *
   * 保护单是 `closePosition=true` 的条件单，**手动平仓后它会继续存活**，
   * 然后朝反方向开出一个新仓 —— 操作员以为自己平掉了，实际开了一个反向仓。
   * 这个坑在 `executeClose` 的注释里记着，这里必须重复一遍。
   *
   * ## 记账（§2.3）
   *
   * 平完必须走 `bookClosedPosition` —— 那是唯一算净额的地方。
   * 少记这一笔会让平台账面比账户好看，而那正是 §2.5 存在的理由。
   *
   * @returns 成交均价与手续费；没有本地持仓时返回 null
   */
  async closeManually(symbol: string): Promise<{ avgPrice: number; fee: number } | null> {
    const norm = normalizeSymbol(symbol);
    /*
     * AQ-2020 修复：与在途决策周期及同标的并发手工平仓互斥。
     * 先加同标的平仓锁，再在写锁外抢占并等待活跃 Maker GTX 腿完成撤单核查与结算，
     * 最后进入写锁执行手工平仓（零死锁，杜绝部分加仓成交遗留为裸仓）。
     */
    if (this.manualCloseInFlight.has(norm)) {
      throw new Error(`${norm} 正在执行手工平仓，请勿重复操作。`);
    }
    this.manualCloseInFlight.add(norm);
    try {
      // P1 修复：在获取 withExchangeWriteLock 之前先抢占并等待活跃 Maker GTX 腿排空（零死锁！）
      await this.preemptAndDrainActiveMakerLeg(norm, 'manual_close');
      return await this.withExchangeWriteLock(async () => {
        // 锁内二次非阻塞抢占兜底（防排空与进锁极短缝隙新起挂单）
        this.preemptActiveMakerLeg(norm, 'manual_close');
        const traderId = this.deps.trader.id;
        const local = positionStore.getOpenBySymbol(traderId, symbol);
        if (!local) return null;

        // 模拟盘先核验标记价再撤本地挂单，避免读价失败时把仍在持仓的本地保护单误标为 CANCELED
        let paperMark = 0;
        if (this.isDryRun) {
          paperMark = await this.deps.broker.getMarkPrice(symbol).catch(() => 0);
          if (!(paperMark > 0)) {
            throw new Error(
              `${symbol} 手工平仓失败：模拟盘读不到标记价，无法结算（不会编造价格）。请稍后重试。`,
            );
          }
        }

        // ① 先撤单 —— 这一条不能颠倒，见上面的说明；若同账户他机持有/挂单同标的，仅撤本机保护单。
        let cancelFailed = false;
        if (
          !(await this.cancelSymbolOrdersRespectingPeers(
            symbol,
            'manual',
            (otherOwned, msg) => {
              /*
               * 撤单失败**不阻断平仓**：一个撤不掉的保护单是麻烦，
               * 而一个平不掉的亏损仓位是危险。**两害相权，先平。**
               */
              this.emit(
                'warn',
                otherOwned
                  ? `${symbol} 手工平仓前撤本机保护单失败（${msg}），仍然继续平仓。`
                  : `${symbol} 手工平仓前撤单失败（${msg}），仍然继续平仓。`,
              );
            },
          ))
        ) {
          cancelFailed = true;
        }

        if (!cancelFailed) {
          const cleared = orderStore.cancelOpenBySymbol(traderId, symbol);
          if (cleared > 0) {
            this.emit(
              'info',
              `${symbol} 手工平仓：已一并结清 ${cleared} 张本地挂单记录（交易所侧已撤销）。`,
            );
          }
        }

        // ② 市价平仓。
        const exitSide: 'BUY' | 'SELL' = local.side === 'long' ? 'SELL' : 'BUY';

        let flatten: { avgPrice: number; fee: number; entryFee?: number } | null;
        if (this.isDryRun) {
          const mark = paperMark;
          const estimate = this.dryRunRoundTripFee(mark, local.quantity);
          flatten = { avgPrice: mark, fee: estimate.exitFee, entryFee: estimate.entryFee };
          // AQ-2008：模拟盘手工平仓同步写 exit 订单行，确保 orders 表与 trades.fee 总账一致
          const paperManualId = `paper-manual-exit-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          this.recordOrder({
            traderId,
            exchangeOrderId: paperManualId,
            clientOrderId: paperManualId,
            symbol,
            side: exitSide,
            type: 'MARKET',
            purpose: 'exit',
            quantity: local.quantity,
            price: mark,
            triggerPrice: null,
            status: 'FILLED',
            avgPrice: mark,
            filledQty: local.quantity,
            fee: estimate.exitFee,
            raw: { dryRun: true, manualClose: true, avgPrice: mark },
          });
        } else {
          flatten = await this.emergencyFlatten(symbol, local.quantity, exitSide, traderId, 'manual');
          if (!flatten) {
            // 保护单已在步骤①撤销：若平仓失败且仓位仍在，必须立即恢复原止损/止盈保护，绝不可让杠杆仓裸奔！
            const stillOpen = positionStore.getOpenBySymbol(traderId, symbol);
            if (stillOpen) {
              const liveNow = await this.deps.broker.getPositions(symbol).catch(() => null);
              if (liveNow === null || liveNow.length > 0) {
                await this.restoreProtection(stillOpen, traderId, symbol).catch((restoreErr) => {
                  this.emit(
                    'error',
                    `${symbol} 手工平仓失败后恢复保护单同样失败（${(restoreErr as Error).message}），请立刻前往交易所手动核查！`,
                  );
                });
              }
            }
            throw new Error(`${symbol} 手工平仓失败：交易所没有接受平仓单（已尝试恢复原保护单）。`);
          }
        }

        // ③ 记账 —— 唯一算净额的地方。
        const still = positionStore.getOpenBySymbol(traderId, symbol);
        if (still) {
          await this.bookClosedPosition(
            still,
            'manual',
            flatten.avgPrice,
            flatten.fee,
            new Date().toISOString(),
            this.entryFeeExtra(flatten.entryFee),
          );
        }

        this.emit('info', `操作员手工平仓 ${symbol} @ ${flatten.avgPrice}。`);
        return flatten;
      });
    } finally {
      this.manualCloseInFlight.delete(norm);
    }
  }

  /** 紧急市价平仓（委托 `protectionFlow.ts`）。 */
  private async emergencyFlatten(
    symbol: string,
    quantity: number,
    side: 'BUY' | 'SELL',
    traderId: number,
    context: 'manual' | 'protection_failure' = 'protection_failure',
  ): Promise<{ avgPrice: number; fee: number; entryFee?: number } | null> {
    return emergencyFlattenForTrader(
      this.protectionFlowCtx(),
      symbol,
      quantity,
      side,
      traderId,
      context,
    );
  }

  /* ---------------------------------------------------------------------- */
  /*  Helpers                                                                */
  /* ---------------------------------------------------------------------- */

  private async trySettleImmediateMakerTp(input: TrySettleImmediateMakerTpInput): Promise<{
    settled: boolean;
    fillPrice: number;
    filledQty: number;
  }> {
    return trySettleImmediateMakerTpForTrader(this.protectionFlowCtx(), input);
  }

  private computeManagedWideTrailFloors(
    traderId: number,
    config: StrategyConfig,
    localPositions: readonly PositionRow[],
    snapshots: Map<string, MarketSnapshot>,
  ): Map<string, ManagedWideTrailFloor> {
    return computeManagedWideTrailFloorsForTrader(
      this.protectionFlowCtx(),
      traderId,
      config,
      localPositions,
      snapshots,
    );
  }

  private latestClosedTradeForCooldown(
    traderId: number,
    symbol: string,
  ): { net_pnl: number; close_reason: string; closed_at: string } | undefined {
    try {
      const norm = normalizeSymbol(symbol);
      return getDb().get<{ net_pnl: number; close_reason: string; closed_at: string }>(
        'SELECT net_pnl, close_reason, closed_at FROM trades WHERE trader_id = ? AND symbol = ? ORDER BY closed_at DESC, id DESC LIMIT 1',
        traderId,
        norm,
      );
    } catch {
      return undefined;
    }
  }

  private reentryCooldownMinutesForSymbol(
    symbol: string,
    config = this.effectiveConfig(),
    exitCreatedAt?: string,
  ): number {
    const lossMinutes = config.throttle.reentryCooldownMinutes;
    if (!(lossMinutes > 0)) return 0;
    const profileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(config)];
    const profitMinutes = Math.min(lossMinutes, profileSpec.profitReentryCooldownMinutes);
    if (profitMinutes >= lossMinutes) return lossMinutes;
    const latest = this.latestClosedTradeForCooldown(this.deps.trader.id, symbol);
    if (
      latest &&
      Number.isFinite(latest.net_pnl) &&
      latest.net_pnl > 0 &&
      (latest.close_reason === 'take_profit' ||
        latest.close_reason === 'manual_partial' ||
        latest.close_reason === 'stop_loss')
    ) {
      if (exitCreatedAt) {
        const exitMs = Date.parse(exitCreatedAt);
        const tradeMs = Date.parse(latest.closed_at);
        if (!Number.isFinite(exitMs) || !Number.isFinite(tradeMs) || tradeMs < exitMs - 5 * 60_000) {
          return lossMinutes;
        }
      }
      return profitMinutes;
    }
    return lossMinutes;
  }

  private activeCooldownMinutes(symbol: string, config = this.effectiveConfig()): number | null {
    const lossMinutes = config.throttle.reentryCooldownMinutes;
    if (!(lossMinutes > 0)) return null;
    const lastExit = tradeEvents.lastFor(this.deps.trader.id, symbol, 'exit');
    if (!lastExit) return null;
    const minutes = this.reentryCooldownMinutesForSymbol(symbol, config, lastExit);
    if (!(minutes > 0)) return null;
    return Date.now() - new Date(lastExit).getTime() < minutes * 60_000 ? minutes : null;
  }

  private isInCooldown(symbol: string): boolean {
    /* ⚠️ 同上 —— 节流参数在 JEV 模式下也可能被覆盖。 */
    return this.activeCooldownMinutes(symbol) !== null;
  }

  /**
   * 组装提示词里的「记忆」区块（提案 §2 的三块）。
   *
   * ## 为什么全部在 SQL 里做（§4 的 O(1)）
   *
   * 三块内容分别来自：一个**固定时间窗口**的聚合、**固定 5 笔**逐笔明细、以及计数与
   * 时间差。进提示词的只有这些结果，所以提示词大小与 `trades` 里有多少行无关 ——
   * 这是"跑满一年后单轮 token 数与第一天相同"这条承诺的实现方式。把成交行拉进
   * JavaScript 再自己 reduce 也能算出同样的数，但每轮的记忆开销会随历史长度线性上升，
   * 而 `node:sqlite` 是同步的：那笔开销直接压在交易循环所在的事件循环上。
   *
   * ## 为什么"当时的理由"必须和结果一起给模型
   *
   * 它看不到自己刚在 4 分钟前平掉了一笔、今天已经开了 7 笔、连续用同一个理由在同一个
   * 标的上反复进出。把理由与结果并排放，是它唯一能形成"我某个判断模式不奏效"的机制：
   * 只看结果它不知道自己错在哪，只看理由它不知道那个理由已经失败过。
   */
  private buildPromptMemory(
    traderId: number,
    config: StrategyConfig,
    entriesThisHour: number,
    _symbols?: readonly string[],
  ): PromptMemory {
    return buildTraderPromptMemory(traderId, config, entriesThisHour);
  }

  private buildPromptPositions(
    localPositions: PositionRow[],
    snapshots: Map<string, MarketSnapshot>,
  ): PromptPosition[] {
    return buildTraderPromptPositions(localPositions, snapshots);
  }

  private toPositionView(row: PositionRow, snapshots: Map<string, MarketSnapshot>): PositionView {
    return buildPositionView(row, snapshots);
  }

  private recordOrder(input: RecordOrderInput): void {
    /*
     * 保证金的那一个数**只在这里定**，insert 与下面的事件用同一个值 ——
     * 否则"刷新后是 123、实时推送补进来的那一行却是空的"这种不一致会出现。
     *
     * 判断本身（谁能当保证金、开仓单为什么**不许**回落到持仓行、0 为什么等于
     * "不知道"）在 `resolveOrderMarginUsed()` 里，那是纯函数、有单元测试；
     * 这里只负责把**它需要的两样输入**取来：调用方给的值，与该标的当前持仓行的
     * `margin_used`（`positions.margin_used` 是保证金的单一事实源，不改、不重算）。
     *
     * 开仓单不查持仓：那一刻它要建的持仓还不存在，查到的只会是**别人的仓位**。
     */
    const position =
      input.purpose === 'entry'
        ? undefined
        : positionStore.getOpenBySymbol(input.traderId, input.symbol);
    const marginUsed = resolveOrderMarginUsed({
      purpose: input.purpose,
      override: input.marginUsed,
      positionMargin: position?.margin_used,
    });

    /*
     * ── 保证金模式（全仓 / 逐仓）──────────────────────────────────────────
     *
     * 取的是**本进程最近一次成功应用到该标的**的模式：`setMarginType()` 只有拿到交易所
     * 的 ok 才写进 `marginSet`（见 `executeOpen` 里那一段），所以它记的是交易所**确认过**
     * 的配置，而不是我们"想设成"的配置。
     *
     * ⚠️ **它不是从交易所重新读回来的当前值**，所以有两种如实为空的路径 ——
     * 都由界面显示 `—`，**不要在这里补一个 `?? 'cross'`**（币安的默认是全仓，但
     * "默认是"与"我们读到了"是两件事，与 `marginUsed` 那条"0 不等于不知道"同一纪律）：
     *
     *   · 这台进程从来没为该标的设成功过（仓位是进程启动前建的、或那次
     *     `setMarginType` 被 `-4048` 挡回来）→ `NULL`；
     *   · 进程设成功之后，有人在零持仓时手工把该标的改成别的模式 → 这一列记的仍然是
     *     我们那次设置的结果。真正的"当前值"由 `/positions` 实时读 `positionRisk`
     *     （`PositionView.marginType`），界面拿它**兜底**，所以这个偏差不会让界面说谎。
     *
     * `marginSet` 里存的是**配置的写法**（`'isolated' | 'crossed'`），而这一列只认
     * `'cross' | 'isolated'` —— 收口在 `normalizeMarginMode()`。
     */
    const marginType = normalizeMarginMode(this.marginSet.get(input.symbol));

    const id = orderStore.insert({
      traderId: input.traderId,
      exchangeOrderId: input.exchangeOrderId,
      clientOrderId: input.clientOrderId,
      symbol: input.symbol,
      side: input.side,
      type: input.type,
      purpose: input.purpose,
      quantity: input.quantity,
      price: input.price,
      stopPrice: input.triggerPrice,
      status: input.status,
      avgPrice: input.avgPrice,
      filledQty: input.filledQty,
      fee: input.fee ?? 0,
      marginUsed,
      marginType,
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.raw !== undefined ? { rawResponse: input.raw } : {}),
    });

    /*
     * ⚠️ **手续费兜底：成交了却没带 fee 的单，异步去交易所查一次并回填。**
     *
     * ## 为什么必须有这一层（2026-10-07 实测：账本比交易所多算 0.496 USDT）
     *
     * 用户看到「起始 100.05、现在 100.84，却显示 +$1.29」——账本净额比交易所
     * 流水少了整整 0.496。逐笔追下去，**33 张已成交的平仓单 `fee = 0`**
     * （止损/止盈由**交易所**触发，系统只在事后对账里知道它成交了，那一刻没有
     * 手续费数据）。而 `trades.fee` 又没有别的来源，只好拿开仓费顶替 ——
     * 于是 11 笔呈现精确的 `fee = 2 × entry_fee`，净盈亏被多扣一份手续费。
     *
     * ## 为什么放在这里而不是各个调用点
     *
     * `recordOrder` 是**所有下单路径的唯一落库口**（开仓、平仓、止损、止盈、
     * 对账补录都走它）。在调用点各补一次，就是同一个修复复制五份 ——
     * 而本仓库已经因为"同一个算式有五份副本"吃过大亏（见 `netPnlOf` 的注释）。
     *
     * ## 为什么是异步的、而且不 await
     *
     * 它挂在一条**已经执行完的平仓**后面：手续费只是记账，取不到绝不能拖慢或
     * 影响平仓本身。查到了就 UPDATE 回填（界面与总账校验下一轮都能看到），
     * 查不到就维持 0 —— 与改动前的行为一致，只是**多了一次可能的修正**。
     */
    if (input.fee === undefined && input.exchangeOrderId && /FILLED/i.test(input.status)) {
      void this.feeForOrder(input.symbol, String(input.exchangeOrderId))
        .then((resolved) => {
          if (Number.isFinite(resolved) && resolved !== 0) orderStore.update(id, { fee: resolved });
        })
        .catch(() => {
          /* 查不到就保持 0：手续费不该让任何交易路径失败 */
        });
    }

    eventBus.publish({
      type: 'order',
      traderId: input.traderId,
      order: {
        id,
        traderId: input.traderId,
        exchangeOrderId: input.exchangeOrderId,        clientOrderId: input.clientOrderId,
        symbol: input.symbol,
        side: input.side,
        type: input.type,
        purpose: input.purpose,
        quantity: input.quantity,
        price: input.price,
        stopPrice: input.triggerPrice,
        status: input.status,
        avgPrice: input.avgPrice,
        filledQty: input.filledQty,
        fee: input.fee ?? 0,
        error: input.error ?? null,
        /* 与刚落库的那一行是同一个数（`null` → 事件里用 `undefined`）。 */
        ...(marginUsed === null ? {} : { marginUsed }),
        /*
         * 同上：字段缺失 = "不知道"，界面显示 `—`。
         *
         * 事件里必须带上它：`useTablePaging` 只把**新 id** 的行并进列表、不按字段合并，
         * 所以漏传会让刚推送进来的那一行在界面上是 `—`，直到 15 秒后那次轮询才补上 ——
         * 而"同一行先空后满"正是操作员最容易读成"这张单的模式和别的不一样"的样子。
         */
        ...(marginType === null ? {} : { marginType }),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
  }

  /** 组装归属权益快照（委托 `equityRecord.ts`，模拟盘透传未结资金费提供者）。 */
  private buildEquitySnapshot(
    account: AccountState,
    exchangePositions: ExchangePosition[],
  ): Promise<EquitySnapshot> {
    return buildTraderEquitySnapshot({
      traderId: this.deps.trader.id,
      account,
      exchangePositions,
      marketData: this.deps.marketData,
      onWarn: (msg) => this.emit('warn', msg),
      isDryRun: this.isDryRun,
      ...(this.deps.getOpenAccruedFunding
        ? { getOpenAccruedFunding: this.deps.getOpenAccruedFunding }
        : {}),
    });
  }

  /** 构建、去重、落库并广播机器人权益快照（委托 `equityRecord.ts`，模拟盘透传未结资金费提供者）。 */
  private recordEquity(
    account: AccountState,
    exchangePositions: ExchangePosition[],
  ): Promise<void> {
    return recordTraderEquity({
      traderId: this.deps.trader.id,
      account,
      exchangePositions,
      marketData: this.deps.marketData,
      onWarn: (msg) => this.emit('warn', msg),
      isDryRun: this.isDryRun,
      ...(this.deps.getOpenAccruedFunding
        ? { getOpenAccruedFunding: this.deps.getOpenAccruedFunding }
        : {}),
    });
  }
}
