/**
 * AutoQuant V5 机构组合状态持久化 V3（`packages/server/src/v4/stateStore.ts`）
 *
 * 复用现有 SQLite `settings` 表（零 SQLite schema 破坏性迁移），按 `traderId` 隔离持久化：
 *   - 四引擎（Trend 24h / Carry 3.0 24h 分批 / CSMOM 24h / FlowAttn 24h）上次换仓时刻、缓存权重与迟滞名单；
 *   - Carry 3.0 24h 重叠分批权重（`prevCarryTrancheWeights`）、Engine E 平滑权重（`prevEngineEWeights`）、
 *     TBFA 迟滞名单（`heldTbfaLongs` / `heldTbfaShorts`）、引擎 D 缓存权重（`cachedFlowAttnWeights`）；
 *   - 观察态市场姿态与 Dual-Pod 分舱控波快照（`regimeSnapshot`）、危机反向 Beta 钳制状态（`crisisClampActive`）、
 *     平滑回撤制动高水位状态（`drawdownState`）；
 *   - Maker-First 智能执行质量与省费累计统计（`executionStats` 含 `urgentMarketNotionalUsd`）及资金自适应跳过名单；
 *   - 100% 向后兼容存量线上 `version: 1` 与 `version: 2` SQLite JSON 行，缺失的新字段自动补安全零/空默认值。
 */

import {
  isPortfolioQuantProfileId,
  type PortfolioQuantProfileId,
  type V4AiOverlayAction,
  type V4AiOverlayAdjustment,
  type V4AiOverlayStatus,
  type V4DrawdownBrakeState,
  type V4RegimeId,
} from '@aq/shared';
import { netPnlOf } from '../binance/income.js';
import { settings } from '../store/repositories.js';

const KEY_PREFIX = 'v4_portfolio_state:';

export interface PersistedV4RegimeSnapshot {
  regime: V4RegimeId;
  regimeLabel: string;
  postureSummary: string;
  meanAbsTrendSignal: number;
  realizedVolPct: number | null;
  targetVolPct: number | null;
  volScale: number;
  netBetaToBtc: number | null;
  /** Dual-Pod 方向舱波动缩放系数（V5 可选）。 */
  dirVolScale?: number | null;
  /** Dual-Pod 市场中性舱波动缩放系数（V5 可选）。 */
  neutVolScale?: number | null;
  /** 危机反向 BTC Beta 钳制是否生效（V5 可选）。 */
  crisisBetaClampActive?: boolean;
  /** 危机反向 BTC Beta 钳制乘数（V5 可选）。 */
  crisisBetaClampScale?: number | null;
  /** 近 72h 跨截面平均两两相关性（V5 可选）。 */
  corr72h?: number | null;
  computedAtMs: number;
}

export interface PersistedV4DrawdownState {
  highWaterEquityUsd: number;
  currentDrawdownPct: number;
  brakeState: V4DrawdownBrakeState;
  brakeScale: number;
  brakeLabel: string;
  updatedAtMs: number;
}

export const V4_AI_HISTORY_MAX_ENTRIES = 30;
export const V4_ATTRIBUTION_WINDOW_DAYS = 30;

export type V4SleeveId = 'trend' | 'carry' | 'csmom' | 'flowAttn';

export interface PersistedV4ScaledSleeves {
  trend: Record<string, number>;
  carry: Record<string, number>;
  csmom: Record<string, number>;
  flowAttn: Record<string, number>;
}

export interface PersistedV4SleeveNumericMap {
  trend: number;
  carry: number;
  csmom: number;
  flowAttn: number;
}

export interface PersistedV4SleeveAttributionBucket {
  realizedPnlUsd: number;
  fundingPnlUsd: number;
  feeUsd: number;
  netPnlUsd: number;
  turnoverUsd: number;
  tradeCount: number;
}

export interface PersistedV4SleeveAttributionDay {
  /** UTC 日期键 YYYY-MM-DD。 */
  day: string;
  sleeves: Record<V4SleeveId, PersistedV4SleeveAttributionBucket>;
  totalTurnoverUsd: number;
  totalFeeUsd: number;
  totalGrossPnlUsd: number;
  totalFundingPnlUsd: number;
  totalNetPnlUsd: number;
}

export interface PersistedV4SleeveAttribution {
  windowDays: number;
  updatedAtMs: number;
  sleeves: Record<V4SleeveId, PersistedV4SleeveAttributionBucket>;
  totalTurnoverUsd: number;
  totalFeeUsd: number;
  totalGrossPnlUsd: number;
  totalFundingPnlUsd: number;
  totalNetPnlUsd: number;
  dailyBuckets: PersistedV4SleeveAttributionDay[];
}

export interface PersistedV4AiHistoryEntry {
  evaluatedAtMs: number;
  cycleNumber?: number;
  mode: 'rebalance' | 'event_defense';
  status: V4AiOverlayStatus;
  modelLabel: string;
  portfolioRiskMultiplier: number;
  marketRegimeVerdict: string;
  summary: string;
  adjustments: V4AiOverlayAdjustment[];
  vetoCount: number;
  cutCount: number;
  boostCount: number;
  equityAtEvalUsd?: number | null;
  evalPrices?: Record<string, number>;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface PersistedV4ExecutionStats {
  totalOrders: number;
  makerFills: number;
  makerPartialFills: number;
  takerFallbacks: number;
  urgentMarketOrders: number;
  makerNotionalUsd: number;
  takerNotionalUsd: number;
  /** 紧急市价单累计名义金额（USDT，V5 可选以向后兼容 V2 构造器，读出恒补数值）。 */
  urgentMarketNotionalUsd?: number;
  /** 因入场滑点漂移超限被拦截的腿数（可选，向后兼容旧状态）。 */
  driftCappedCount?: number;
  /** 因预检查/保证金不足等跳过的开仓腿数（可选，向后兼容旧状态）。 */
  skippedOpenCount?: number;
  estimatedFeeSavedUsd: number;
  lastRebalanceMakerPct: number | null;
  updatedAtMs: number;
}

export interface PersistedV4AiOverlaySnapshot {
  enabled: boolean;
  modelLabel: string;
  status: V4AiOverlayStatus;
  portfolioRiskMultiplier: number;
  marketRegimeVerdict: string;
  summary: string;
  adjustments: V4AiOverlayAdjustment[];
  vetoCount: number;
  cutCount: number;
  boostCount: number;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  evaluatedAtMs: number;
  eventTriggered: boolean;
  error: string | null;
}

export interface PersistedV4PortfolioState {
  version: 3;
  lastTrendRebalanceMs: number;
  lastCarryRebalanceMs: number;
  lastCsmomRebalanceMs: number;
  lastFlowAttnRebalanceMs: number;
  lastAppliedProfile: PortfolioQuantProfileId | null;
  heldCarryLongs: string[];
  heldCarryShorts: string[];
  heldCsmomLongs: string[];
  heldCsmomShorts: string[];
  heldTbfaLongs: string[];
  heldTbfaShorts: string[];
  cachedTrendWeights: Record<string, number>;
  cachedCarryWeights: Record<string, number>;
  cachedCsmomWeights: Record<string, number>;
  cachedFlowAttnWeights: Record<string, number>;
  prevCarryTrancheWeights: Record<string, number>;
  prevEngineEWeights: Record<string, number>;
  crisisClampActive: boolean;
  urgentMarketNotionalUsd: number;
  regimeSnapshot: PersistedV4RegimeSnapshot | null;
  drawdownState: PersistedV4DrawdownState | null;
  executionStats: PersistedV4ExecutionStats;
  skippedByMinNotional: string[];
  /** 最近一轮真实入参 `rebalancer` 的四引擎已缩放权重（P0-3 同源持久化，可选以向后兼容旧写端）。 */
  scaledSleeves?: PersistedV4ScaledSleeves | null;
  /** 最近一轮经 `rebalancer` 截断、保证金守恒与 RedistOnly 后的真实净目标权重。 */
  finalTargetWeights?: Record<string, number>;
  /** 最近一轮 Dual-Pod 四引擎相对原始权重的最终有效乘数。 */
  sleeveEffectiveScales?: PersistedV4SleeveNumericMap | null;
  /** 最近一轮 Dual-Pod 四引擎真实有效预算占比（总和 1.0）。 */
  effectiveBudgetShares?: PersistedV4SleeveNumericMap | null;
  /** 近 30 日滚动逐引擎已实现/资金费/手续费/换手归因快照。 */
  sleeveAttribution?: PersistedV4SleeveAttribution;
  /** 近期 AI 叠加层干预历史（最多保留最近 30 条）。 */
  aiHistory?: PersistedV4AiHistoryEntry[];
  aiOverlaySnapshot?: PersistedV4AiOverlaySnapshot | null;
  lastAiEventDefenseMs?: number;
  lastUpdatedAt: string;
}

/**
 * @public 公共契约：允许 V2 与 V3 调用方写入 `writeV4PortfolioState`（缺省 V3 字段自动补安全空/零值并归一化落盘 `version: 3`）。
 */
export type PersistedV4PortfolioStateInput = Omit<
  PersistedV4PortfolioState,
  | 'version'
  | 'lastFlowAttnRebalanceMs'
  | 'heldTbfaLongs'
  | 'heldTbfaShorts'
  | 'cachedFlowAttnWeights'
  | 'prevCarryTrancheWeights'
  | 'prevEngineEWeights'
  | 'crisisClampActive'
  | 'urgentMarketNotionalUsd'
> & {
  version?: 2 | 3;
  lastFlowAttnRebalanceMs?: number;
  heldTbfaLongs?: string[];
  heldTbfaShorts?: string[];
  cachedFlowAttnWeights?: Record<string, number>;
  prevCarryTrancheWeights?: Record<string, number>;
  prevEngineEWeights?: Record<string, number>;
  crisisClampActive?: boolean;
  urgentMarketNotionalUsd?: number;
};

export function emptyV4ExecutionStats(): PersistedV4ExecutionStats {
  return {
    totalOrders: 0,
    makerFills: 0,
    makerPartialFills: 0,
    takerFallbacks: 0,
    urgentMarketOrders: 0,
    makerNotionalUsd: 0,
    takerNotionalUsd: 0,
    urgentMarketNotionalUsd: 0,
    driftCappedCount: 0,
    skippedOpenCount: 0,
    estimatedFeeSavedUsd: 0,
    lastRebalanceMakerPct: null,
    updatedAtMs: 0,
  };
}

function emptyAttributionBucket(): PersistedV4SleeveAttributionBucket {
  return {
    realizedPnlUsd: 0,
    fundingPnlUsd: 0,
    feeUsd: 0,
    netPnlUsd: 0,
    turnoverUsd: 0,
    tradeCount: 0,
  };
}

function emptyAttributionSleeves(): Record<V4SleeveId, PersistedV4SleeveAttributionBucket> {
  return {
    trend: emptyAttributionBucket(),
    carry: emptyAttributionBucket(),
    csmom: emptyAttributionBucket(),
    flowAttn: emptyAttributionBucket(),
  };
}

export function emptyV4SleeveAttribution(
  windowDays = V4_ATTRIBUTION_WINDOW_DAYS,
): PersistedV4SleeveAttribution {
  return {
    windowDays,
    updatedAtMs: 0,
    sleeves: emptyAttributionSleeves(),
    totalTurnoverUsd: 0,
    totalFeeUsd: 0,
    totalGrossPnlUsd: 0,
    totalFundingPnlUsd: 0,
    totalNetPnlUsd: 0,
    dailyBuckets: [],
  };
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function utcDayKey(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  return new Date(safeMs).toISOString().slice(0, 10);
}

function recomputeAttributionTotals(
  dailyBuckets: PersistedV4SleeveAttributionDay[],
  windowDays: number,
  updatedAtMs: number,
): PersistedV4SleeveAttribution {
  const sleeves = emptyAttributionSleeves();
  let totalTurnoverUsd = 0;
  let totalFeeUsd = 0;
  let totalGrossPnlUsd = 0;
  let totalFundingPnlUsd = 0;
  let totalNetPnlUsd = 0;

  for (const bucket of dailyBuckets) {
    totalTurnoverUsd += bucket.totalTurnoverUsd;
    totalFeeUsd += bucket.totalFeeUsd;
    totalGrossPnlUsd += bucket.totalGrossPnlUsd;
    totalFundingPnlUsd += bucket.totalFundingPnlUsd;
    totalNetPnlUsd += bucket.totalNetPnlUsd;
    for (const id of ['trend', 'carry', 'csmom', 'flowAttn'] as const) {
      const src = bucket.sleeves[id];
      const dst = sleeves[id];
      dst.realizedPnlUsd += src.realizedPnlUsd;
      dst.fundingPnlUsd += src.fundingPnlUsd;
      dst.feeUsd += src.feeUsd;
      dst.netPnlUsd += src.netPnlUsd;
      dst.turnoverUsd += src.turnoverUsd;
      dst.tradeCount += src.tradeCount;
    }
  }

  for (const id of ['trend', 'carry', 'csmom', 'flowAttn'] as const) {
    const dst = sleeves[id];
    dst.realizedPnlUsd = round4(dst.realizedPnlUsd);
    dst.fundingPnlUsd = round4(dst.fundingPnlUsd);
    dst.feeUsd = round4(dst.feeUsd);
    dst.netPnlUsd = round4(dst.netPnlUsd);
    dst.turnoverUsd = round4(dst.turnoverUsd);
  }

  return {
    windowDays,
    updatedAtMs,
    sleeves,
    totalTurnoverUsd: round4(totalTurnoverUsd),
    totalFeeUsd: round4(totalFeeUsd),
    totalGrossPnlUsd: round4(totalGrossPnlUsd),
    totalFundingPnlUsd: round4(totalFundingPnlUsd),
    totalNetPnlUsd: round4(totalNetPnlUsd),
    dailyBuckets,
  };
}

/**
 * 纯函数：根据最近一轮 Dual-Pod `scaledSleeves` 的真实总权占比计算各引擎有效预算占比（总和 1.0）。
 */
export function computeEffectiveBudgetSharesFromScaledSleeves(
  scaled:
    | PersistedV4ScaledSleeves
    | {
        trend: ReadonlyMap<string, number>;
        carry: ReadonlyMap<string, number>;
        csmom?: ReadonlyMap<string, number>;
        flowAttn?: ReadonlyMap<string, number>;
      },
): PersistedV4SleeveNumericMap {
  const grossOf = (
    src: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
  ): number => {
    if (!src) return 0;
    let sum = 0;
    if (src instanceof Map) {
      for (const v of src.values()) if (Number.isFinite(v)) sum += Math.abs(v);
    } else {
      for (const v of Object.values(src)) if (typeof v === 'number' && Number.isFinite(v)) sum += Math.abs(v);
    }
    return sum;
  };
  const t = grossOf(scaled.trend);
  const c = grossOf(scaled.carry);
  const m = grossOf(scaled.csmom);
  const f = grossOf(scaled.flowAttn);
  const total = t + c + m + f;
  if (!(total > 1e-9)) {
    return { trend: 0, carry: 0, csmom: 0, flowAttn: 0 };
  }
  return {
    trend: round4(t / total),
    carry: round4(c / total),
    csmom: round4(m / total),
    flowAttn: round4(f / total),
  };
}

/**
 * 纯函数：增量记录一笔成交/平仓/资金费事件到 30d 滚动逐引擎归因快照，并自动淘汰超窗天数。
 */
export function recordV4SleeveAttributionEvent(
  prev: PersistedV4SleeveAttribution | null | undefined,
  event: {
    /** 四引擎权重归因占比（自动归一化；若全为空默认归入 carry）。 */
    sleeveShares: Partial<Record<V4SleeveId, number>>;
    /** 价差毛盈亏（不含手续费与资金费，USDT）。 */
    realizedPnlUsd?: number;
    /** 净资金费收益（收息为正，USDT）。 */
    fundingPnlUsd?: number;
    /** 手续费支出（非负，USDT）。 */
    feeUsd?: number;
    /** 名义成交额（非负，USDT）。 */
    turnoverUsd?: number;
    /** 计入成交笔数（默认 1）。 */
    tradeCount?: number;
  },
  nowMs = Date.now(),
): PersistedV4SleeveAttribution {
  const windowDays = Math.max(1, Math.floor(prev?.windowDays ?? V4_ATTRIBUTION_WINDOW_DAYS));
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const day = utcDayKey(safeNow);
  const cutoffDay = utcDayKey(safeNow - (windowDays - 1) * 86_400_000);

  const rawShares: Record<V4SleeveId, number> = {
    trend: Math.max(0, toFiniteNumber(event.sleeveShares.trend, 0)),
    carry: Math.max(0, toFiniteNumber(event.sleeveShares.carry, 0)),
    csmom: Math.max(0, toFiniteNumber(event.sleeveShares.csmom, 0)),
    flowAttn: Math.max(0, toFiniteNumber(event.sleeveShares.flowAttn, 0)),
  };
  const shareSum = rawShares.trend + rawShares.carry + rawShares.csmom + rawShares.flowAttn;
  const shares: Record<V4SleeveId, number> =
    shareSum > 1e-9
      ? {
          trend: rawShares.trend / shareSum,
          carry: rawShares.carry / shareSum,
          csmom: rawShares.csmom / shareSum,
          flowAttn: rawShares.flowAttn / shareSum,
        }
      : { trend: 0, carry: 1, csmom: 0, flowAttn: 0 };

  const realizedDelta = toFiniteNumber(event.realizedPnlUsd, 0);
  const fundingPnl = toFiniteNumber(event.fundingPnlUsd, 0);
  const fee = Math.max(0, toFiniteNumber(event.feeUsd, 0));
  const turnover = Math.max(0, toFiniteNumber(event.turnoverUsd, 0));
  const trades = Math.max(0, Math.floor(toFiniteNumber(event.tradeCount, 1)));
  const netPnl = netPnlOf({ grossPnl: realizedDelta, fee, fundingFee: fundingPnl });

  const byDay = new Map<string, PersistedV4SleeveAttributionDay>();
  for (const b of prev?.dailyBuckets ?? []) {
    if (b.day >= cutoffDay) {
      byDay.set(b.day, {
        day: b.day,
        sleeves: {
          trend: { ...b.sleeves.trend },
          carry: { ...b.sleeves.carry },
          csmom: { ...b.sleeves.csmom },
          flowAttn: { ...b.sleeves.flowAttn },
        },
        totalTurnoverUsd: b.totalTurnoverUsd,
        totalFeeUsd: b.totalFeeUsd,
        totalGrossPnlUsd: b.totalGrossPnlUsd,
        totalFundingPnlUsd: b.totalFundingPnlUsd,
        totalNetPnlUsd: b.totalNetPnlUsd,
      });
    }
  }

  let cur = byDay.get(day);
  if (!cur) {
    cur = {
      day,
      sleeves: emptyAttributionSleeves(),
      totalTurnoverUsd: 0,
      totalFeeUsd: 0,
      totalGrossPnlUsd: 0,
      totalFundingPnlUsd: 0,
      totalNetPnlUsd: 0,
    };
    byDay.set(day, cur);
  }

  cur.totalTurnoverUsd = round4(cur.totalTurnoverUsd + turnover);
  cur.totalFeeUsd = round4(cur.totalFeeUsd + fee);
  cur.totalGrossPnlUsd = round4(cur.totalGrossPnlUsd + realizedDelta);
  cur.totalFundingPnlUsd = round4(cur.totalFundingPnlUsd + fundingPnl);
  cur.totalNetPnlUsd = round4(cur.totalNetPnlUsd + netPnl);

  for (const id of ['trend', 'carry', 'csmom', 'flowAttn'] as const) {
    const sh = shares[id];
    if (!(sh > 0)) continue;
    const dst = cur.sleeves[id];
    dst.realizedPnlUsd = round4(dst.realizedPnlUsd + realizedDelta * sh);
    dst.fundingPnlUsd = round4(dst.fundingPnlUsd + fundingPnl * sh);
    dst.feeUsd = round4(dst.feeUsd + fee * sh);
    dst.netPnlUsd = round4(dst.netPnlUsd + netPnl * sh);
    dst.turnoverUsd = round4(dst.turnoverUsd + turnover * sh);
    if (trades > 0 && sh >= 0.05) dst.tradeCount += trades;
  }

  const sorted = [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-windowDays);
  return recomputeAttributionTotals(sorted, windowDays, safeNow);
}

/**
 * 纯函数：追加一条 AI 叠加层干预记录并严格保留最近 `maxEntries`（默认 30）条。
 */
export function appendV4AiHistory(
  prev: readonly PersistedV4AiHistoryEntry[] | null | undefined,
  entry: PersistedV4AiHistoryEntry,
  maxEntries = V4_AI_HISTORY_MAX_ENTRIES,
): PersistedV4AiHistoryEntry[] {
  const limit = Math.max(1, Math.floor(maxEntries));
  const next = [...(prev ?? []), entry];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export function emptyV4PortfolioState(): PersistedV4PortfolioState {
  return {
    version: 3,
    lastTrendRebalanceMs: 0,
    lastCarryRebalanceMs: 0,
    lastCsmomRebalanceMs: 0,
    lastFlowAttnRebalanceMs: 0,
    lastAppliedProfile: null,
    heldCarryLongs: [],
    heldCarryShorts: [],
    heldCsmomLongs: [],
    heldCsmomShorts: [],
    heldTbfaLongs: [],
    heldTbfaShorts: [],
    cachedTrendWeights: {},
    cachedCarryWeights: {},
    cachedCsmomWeights: {},
    cachedFlowAttnWeights: {},
    prevCarryTrancheWeights: {},
    prevEngineEWeights: {},
    crisisClampActive: false,
    urgentMarketNotionalUsd: 0,
    regimeSnapshot: null,
    drawdownState: null,
    executionStats: emptyV4ExecutionStats(),
    skippedByMinNotional: [],
    scaledSleeves: null,
    finalTargetWeights: {},
    sleeveEffectiveScales: null,
    effectiveBudgetShares: null,
    sleeveAttribution: emptyV4SleeveAttribution(),
    aiHistory: [],
    aiOverlaySnapshot: null,
    lastAiEventDefenseMs: 0,
    lastUpdatedAt: '',
  };
}

function toFiniteNumber(raw: unknown, fallback = 0): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

function toNullableFiniteNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

function toWeightRecord(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) > 1e-8) {
      out[k] = v;
    }
  }
  return out;
}

function isRegimeId(v: unknown): v is V4RegimeId {
  return (
    v === 'trending' || v === 'range_carry' || v === 'balanced_growth' || v === 'defensive'
  );
}

function isDrawdownBrakeState(v: unknown): v is V4DrawdownBrakeState {
  return (
    v === 'normal' || v === 'caution' || v === 'defensive' || v === 'circuit_breaker'
  );
}

function parseRegimeSnapshot(raw: unknown): PersistedV4RegimeSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!isRegimeId(o.regime)) return null;
  const dirVolScale = toNullableFiniteNumber(o.dirVolScale);
  const neutVolScale = toNullableFiniteNumber(o.neutVolScale);
  const crisisBetaClampScale = toNullableFiniteNumber(o.crisisBetaClampScale);
  const corr72h = toNullableFiniteNumber(o.corr72h);
  return {
    regime: o.regime,
    regimeLabel: typeof o.regimeLabel === 'string' ? o.regimeLabel : '',
    postureSummary: typeof o.postureSummary === 'string' ? o.postureSummary : '',
    meanAbsTrendSignal: toFiniteNumber(o.meanAbsTrendSignal, 0),
    realizedVolPct: toNullableFiniteNumber(o.realizedVolPct),
    targetVolPct: toNullableFiniteNumber(o.targetVolPct),
    volScale: toFiniteNumber(o.volScale, 1),
    netBetaToBtc: toNullableFiniteNumber(o.netBetaToBtc),
    ...(dirVolScale !== null ? { dirVolScale } : {}),
    ...(neutVolScale !== null ? { neutVolScale } : {}),
    ...(typeof o.crisisBetaClampActive === 'boolean'
      ? { crisisBetaClampActive: o.crisisBetaClampActive }
      : {}),
    ...(crisisBetaClampScale !== null ? { crisisBetaClampScale } : {}),
    ...(corr72h !== null ? { corr72h } : {}),
    computedAtMs: toFiniteNumber(o.computedAtMs, 0),
  };
}

function parseDrawdownState(raw: unknown): PersistedV4DrawdownState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const hasHw =
    typeof o.highWaterEquityUsd === 'number' &&
    Number.isFinite(o.highWaterEquityUsd) &&
    o.highWaterEquityUsd >= 0;
  const hasBrake =
    isDrawdownBrakeState(o.brakeState) ||
    (typeof o.brakeScale === 'number' && Number.isFinite(o.brakeScale));
  if (!hasHw && !hasBrake) return null;
  return {
    highWaterEquityUsd: hasHw ? (o.highWaterEquityUsd as number) : 0,
    currentDrawdownPct: Math.max(0, toFiniteNumber(o.currentDrawdownPct, 0)),
    brakeState: isDrawdownBrakeState(o.brakeState) ? o.brakeState : 'normal',
    brakeScale: toFiniteNumber(o.brakeScale, 1),
    brakeLabel: typeof o.brakeLabel === 'string' ? o.brakeLabel : '正常 100%',
    updatedAtMs: toFiniteNumber(o.updatedAtMs, 0),
  };
}

function parseExecutionStats(raw: unknown): PersistedV4ExecutionStats {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyV4ExecutionStats();
  const o = raw as Record<string, unknown>;
  return {
    totalOrders: Math.max(0, Math.floor(toFiniteNumber(o.totalOrders, 0))),
    makerFills: Math.max(0, Math.floor(toFiniteNumber(o.makerFills, 0))),
    makerPartialFills: Math.max(0, Math.floor(toFiniteNumber(o.makerPartialFills, 0))),
    takerFallbacks: Math.max(0, Math.floor(toFiniteNumber(o.takerFallbacks, 0))),
    urgentMarketOrders: Math.max(0, Math.floor(toFiniteNumber(o.urgentMarketOrders, 0))),
    makerNotionalUsd: Math.max(0, toFiniteNumber(o.makerNotionalUsd, 0)),
    takerNotionalUsd: Math.max(0, toFiniteNumber(o.takerNotionalUsd, 0)),
    urgentMarketNotionalUsd: Math.max(0, toFiniteNumber(o.urgentMarketNotionalUsd, 0)),
    driftCappedCount: Math.max(0, Math.floor(toFiniteNumber(o.driftCappedCount, 0))),
    skippedOpenCount: Math.max(0, Math.floor(toFiniteNumber(o.skippedOpenCount, 0))),
    estimatedFeeSavedUsd: toFiniteNumber(o.estimatedFeeSavedUsd, 0),
    lastRebalanceMakerPct: toNullableFiniteNumber(o.lastRebalanceMakerPct),
    updatedAtMs: toFiniteNumber(o.updatedAtMs, 0),
  };
}

function parseScaledSleeves(raw: unknown): PersistedV4ScaledSleeves | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    o.trend === undefined &&
    o.carry === undefined &&
    o.csmom === undefined &&
    o.flowAttn === undefined
  ) {
    return null;
  }
  return {
    trend: toWeightRecord(o.trend),
    carry: toWeightRecord(o.carry),
    csmom: toWeightRecord(o.csmom),
    flowAttn: toWeightRecord(o.flowAttn),
  };
}

function parseSleeveNumericMap(raw: unknown): PersistedV4SleeveNumericMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.trend !== 'number' &&
    typeof o.carry !== 'number' &&
    typeof o.csmom !== 'number' &&
    typeof o.flowAttn !== 'number'
  ) {
    return null;
  }
  return {
    trend: toFiniteNumber(o.trend, 0),
    carry: toFiniteNumber(o.carry, 0),
    csmom: toFiniteNumber(o.csmom, 0),
    flowAttn: toFiniteNumber(o.flowAttn, 0),
  };
}

function parseAttributionBucket(raw: unknown): PersistedV4SleeveAttributionBucket {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyAttributionBucket();
  const o = raw as Record<string, unknown>;
  return {
    realizedPnlUsd: toFiniteNumber(o.realizedPnlUsd, 0),
    fundingPnlUsd: toFiniteNumber(o.fundingPnlUsd, 0),
    feeUsd: Math.max(0, toFiniteNumber(o.feeUsd, 0)),
    netPnlUsd: toFiniteNumber(o.netPnlUsd, 0),
    turnoverUsd: Math.max(0, toFiniteNumber(o.turnoverUsd, 0)),
    tradeCount: Math.max(0, Math.floor(toFiniteNumber(o.tradeCount, 0))),
  };
}

function parseSleeveAttribution(raw: unknown): PersistedV4SleeveAttribution {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyV4SleeveAttribution();
  const o = raw as Record<string, unknown>;
  const windowDays = Math.max(
    1,
    Math.floor(toFiniteNumber(o.windowDays, V4_ATTRIBUTION_WINDOW_DAYS)),
  );
  const updatedAtMs = toFiniteNumber(o.updatedAtMs, 0);
  const dailyBuckets: PersistedV4SleeveAttributionDay[] = [];
  if (Array.isArray(o.dailyBuckets)) {
    for (const item of o.dailyBuckets) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const d = item as Record<string, unknown>;
      if (typeof d.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.day)) continue;
      const sl = (d.sleeves && typeof d.sleeves === 'object' ? d.sleeves : {}) as Record<
        string,
        unknown
      >;
      dailyBuckets.push({
        day: d.day,
        sleeves: {
          trend: parseAttributionBucket(sl.trend),
          carry: parseAttributionBucket(sl.carry),
          csmom: parseAttributionBucket(sl.csmom),
          flowAttn: parseAttributionBucket(sl.flowAttn),
        },
        totalTurnoverUsd: Math.max(0, toFiniteNumber(d.totalTurnoverUsd, 0)),
        totalFeeUsd: Math.max(0, toFiniteNumber(d.totalFeeUsd, 0)),
        totalGrossPnlUsd: toFiniteNumber(d.totalGrossPnlUsd, 0),
        totalFundingPnlUsd: toFiniteNumber(d.totalFundingPnlUsd, 0),
        totalNetPnlUsd: toFiniteNumber(d.totalNetPnlUsd, 0),
      });
    }
  }
  if (dailyBuckets.length > 0) {
    dailyBuckets.sort((a, b) => a.day.localeCompare(b.day));
    return recomputeAttributionTotals(dailyBuckets.slice(-windowDays), windowDays, updatedAtMs);
  }
  const sl = (o.sleeves && typeof o.sleeves === 'object' ? o.sleeves : {}) as Record<
    string,
    unknown
  >;
  return {
    windowDays,
    updatedAtMs,
    sleeves: {
      trend: parseAttributionBucket(sl.trend),
      carry: parseAttributionBucket(sl.carry),
      csmom: parseAttributionBucket(sl.csmom),
      flowAttn: parseAttributionBucket(sl.flowAttn),
    },
    totalTurnoverUsd: Math.max(0, toFiniteNumber(o.totalTurnoverUsd, 0)),
    totalFeeUsd: Math.max(0, toFiniteNumber(o.totalFeeUsd, 0)),
    totalGrossPnlUsd: toFiniteNumber(o.totalGrossPnlUsd, 0),
    totalFundingPnlUsd: toFiniteNumber(o.totalFundingPnlUsd, 0),
    totalNetPnlUsd: toFiniteNumber(o.totalNetPnlUsd, 0),
    dailyBuckets: [],
  };
}

function parsePriceRecord(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  let cnt = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      out[k] = v;
      cnt += 1;
    }
  }
  return cnt > 0 ? out : undefined;
}

function parseAiHistory(raw: unknown): PersistedV4AiHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PersistedV4AiHistoryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const adjustments: V4AiOverlayAdjustment[] = [];
    if (Array.isArray(o.adjustments)) {
      for (const aItem of o.adjustments) {
        if (!aItem || typeof aItem !== 'object') continue;
        const a = aItem as Record<string, unknown>;
        if (typeof a.symbol !== 'string' || !a.symbol.trim() || !isAiOverlayAction(a.action)) continue;
        adjustments.push({
          symbol: a.symbol.trim(),
          action: a.action,
          multiplier: toFiniteNumber(a.multiplier, 1),
          evidenceTag: typeof a.evidenceTag === 'string' ? a.evidenceTag : 'quant_core',
          reason: typeof a.reason === 'string' ? a.reason : '',
        });
      }
    }
    const evalPrices = parsePriceRecord(o.evalPrices);
    const equityAtEvalUsd = toNullableFiniteNumber(o.equityAtEvalUsd);
    const cycleNumber = toNullableFiniteNumber(o.cycleNumber);
    out.push({
      evaluatedAtMs: toFiniteNumber(o.evaluatedAtMs, 0),
      ...(cycleNumber !== null ? { cycleNumber: Math.floor(cycleNumber) } : {}),
      mode: o.mode === 'event_defense' ? 'event_defense' : 'rebalance',
      status: isAiOverlayStatus(o.status) ? o.status : 'idle',
      modelLabel: typeof o.modelLabel === 'string' ? o.modelLabel : '',
      portfolioRiskMultiplier: toFiniteNumber(o.portfolioRiskMultiplier, 1),
      marketRegimeVerdict: typeof o.marketRegimeVerdict === 'string' ? o.marketRegimeVerdict : '',
      summary: typeof o.summary === 'string' ? o.summary : '',
      adjustments,
      vetoCount: Math.max(0, Math.floor(toFiniteNumber(o.vetoCount, 0))),
      cutCount: Math.max(0, Math.floor(toFiniteNumber(o.cutCount, 0))),
      boostCount: Math.max(0, Math.floor(toFiniteNumber(o.boostCount, 0))),
      ...(equityAtEvalUsd !== null ? { equityAtEvalUsd } : {}),
      ...(evalPrices ? { evalPrices } : {}),
      latencyMs: Math.max(0, Math.floor(toFiniteNumber(o.latencyMs, 0))),
      promptTokens: toNullableFiniteNumber(o.promptTokens),
      completionTokens: toNullableFiniteNumber(o.completionTokens),
    });
  }
  return out.length > V4_AI_HISTORY_MAX_ENTRIES
    ? out.slice(out.length - V4_AI_HISTORY_MAX_ENTRIES)
    : out;
}

function isAiOverlayStatus(v: unknown): v is V4AiOverlayStatus {
  return (
    v === 'applied' ||
    v === 'event_defense' ||
    v === 'fallback' ||
    v === 'skipped' ||
    v === 'idle'
  );
}

function isAiOverlayAction(v: unknown): v is V4AiOverlayAction {
  return v === 'veto' || v === 'cut_half' || v === 'boost' || v === 'keep';
}

function parseAiOverlaySnapshot(raw: unknown): PersistedV4AiOverlaySnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.enabled !== 'boolean') return null;
  const adjustments: V4AiOverlayAdjustment[] = [];
  if (Array.isArray(o.adjustments)) {
    for (const item of o.adjustments) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      if (typeof a.symbol !== 'string' || !a.symbol.trim() || !isAiOverlayAction(a.action)) continue;
      adjustments.push({
        symbol: a.symbol.trim(),
        action: a.action,
        multiplier: toFiniteNumber(a.multiplier, 1),
        evidenceTag: typeof a.evidenceTag === 'string' ? a.evidenceTag : 'quant_core',
        reason: typeof a.reason === 'string' ? a.reason : '',
      });
    }
  }
  return {
    enabled: o.enabled,
    modelLabel: typeof o.modelLabel === 'string' ? o.modelLabel : '',
    status: isAiOverlayStatus(o.status) ? o.status : 'idle',
    portfolioRiskMultiplier: toFiniteNumber(o.portfolioRiskMultiplier, 1),
    marketRegimeVerdict: typeof o.marketRegimeVerdict === 'string' ? o.marketRegimeVerdict : '',
    summary: typeof o.summary === 'string' ? o.summary : '',
    adjustments,
    vetoCount: Math.max(0, Math.floor(toFiniteNumber(o.vetoCount, 0))),
    cutCount: Math.max(0, Math.floor(toFiniteNumber(o.cutCount, 0))),
    boostCount: Math.max(0, Math.floor(toFiniteNumber(o.boostCount, 0))),
    latencyMs: Math.max(0, Math.floor(toFiniteNumber(o.latencyMs, 0))),
    promptTokens: toNullableFiniteNumber(o.promptTokens),
    completionTokens: toNullableFiniteNumber(o.completionTokens),
    evaluatedAtMs: toFiniteNumber(o.evaluatedAtMs, 0),
    eventTriggered: o.eventTriggered === true,
    error: typeof o.error === 'string' ? o.error : null,
  };
}

/**
 * 读取指定机器人的 V5 组合持久化状态（100% 向后兼容存量 `version: 1` 与 `version: 2` 行）。
 */
export function readV4PortfolioState(traderId: number): PersistedV4PortfolioState {
  const raw = settings.get(`${KEY_PREFIX}${traderId}`);
  if (!raw) return emptyV4PortfolioState();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const regimeSnapshot = parseRegimeSnapshot(parsed.regimeSnapshot);
    const executionStats = parseExecutionStats(parsed.executionStats);
    const urgentMarketNotionalUsd = Math.max(
      0,
      toFiniteNumber(parsed.urgentMarketNotionalUsd, executionStats.urgentMarketNotionalUsd ?? 0),
    );
    executionStats.urgentMarketNotionalUsd = urgentMarketNotionalUsd;

    return {
      version: 3,
      lastTrendRebalanceMs: toFiniteNumber(parsed.lastTrendRebalanceMs, 0),
      lastCarryRebalanceMs: toFiniteNumber(parsed.lastCarryRebalanceMs, 0),
      lastCsmomRebalanceMs: toFiniteNumber(parsed.lastCsmomRebalanceMs, 0),
      lastFlowAttnRebalanceMs: toFiniteNumber(parsed.lastFlowAttnRebalanceMs, 0),
      lastAppliedProfile: isPortfolioQuantProfileId(parsed.lastAppliedProfile)
        ? parsed.lastAppliedProfile
        : null,
      heldCarryLongs: toStringArray(parsed.heldCarryLongs),
      heldCarryShorts: toStringArray(parsed.heldCarryShorts),
      heldCsmomLongs: toStringArray(parsed.heldCsmomLongs),
      heldCsmomShorts: toStringArray(parsed.heldCsmomShorts),
      heldTbfaLongs: toStringArray(parsed.heldTbfaLongs),
      heldTbfaShorts: toStringArray(parsed.heldTbfaShorts),
      cachedTrendWeights: toWeightRecord(parsed.cachedTrendWeights),
      cachedCarryWeights: toWeightRecord(parsed.cachedCarryWeights),
      cachedCsmomWeights: toWeightRecord(parsed.cachedCsmomWeights),
      cachedFlowAttnWeights: toWeightRecord(parsed.cachedFlowAttnWeights),
      prevCarryTrancheWeights: toWeightRecord(parsed.prevCarryTrancheWeights),
      prevEngineEWeights: toWeightRecord(parsed.prevEngineEWeights),
      crisisClampActive:
        typeof parsed.crisisClampActive === 'boolean'
          ? parsed.crisisClampActive
          : regimeSnapshot?.crisisBetaClampActive === true,
      urgentMarketNotionalUsd,
      regimeSnapshot,
      drawdownState: parseDrawdownState(parsed.drawdownState),
      executionStats,
      skippedByMinNotional: toStringArray(parsed.skippedByMinNotional),
      scaledSleeves: parseScaledSleeves(parsed.scaledSleeves),
      finalTargetWeights: toWeightRecord(parsed.finalTargetWeights),
      sleeveEffectiveScales: parseSleeveNumericMap(parsed.sleeveEffectiveScales),
      effectiveBudgetShares: parseSleeveNumericMap(parsed.effectiveBudgetShares),
      sleeveAttribution: parseSleeveAttribution(parsed.sleeveAttribution),
      aiHistory: parseAiHistory(parsed.aiHistory),
      aiOverlaySnapshot: parseAiOverlaySnapshot(parsed.aiOverlaySnapshot),
      lastAiEventDefenseMs: toFiniteNumber(parsed.lastAiEventDefenseMs, 0),
      lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' ? parsed.lastUpdatedAt : '',
    };
  } catch {
    return emptyV4PortfolioState();
  }
}

export function writeV4PortfolioState(
  traderId: number,
  state: PersistedV4PortfolioStateInput,
): void {
  const urgentNotional = Math.max(
    0,
    toFiniteNumber(state.urgentMarketNotionalUsd, state.executionStats.urgentMarketNotionalUsd ?? 0),
  );
  const scaledSleeves = parseScaledSleeves(state.scaledSleeves);
  const effectiveBudgetShares =
    parseSleeveNumericMap(state.effectiveBudgetShares) ??
    (scaledSleeves ? computeEffectiveBudgetSharesFromScaledSleeves(scaledSleeves) : null);
  const normalized: PersistedV4PortfolioState = {
    ...state,
    version: 3,
    lastFlowAttnRebalanceMs: toFiniteNumber(state.lastFlowAttnRebalanceMs, 0),
    heldTbfaLongs: toStringArray(state.heldTbfaLongs),
    heldTbfaShorts: toStringArray(state.heldTbfaShorts),
    cachedFlowAttnWeights: toWeightRecord(state.cachedFlowAttnWeights),
    prevCarryTrancheWeights: toWeightRecord(state.prevCarryTrancheWeights),
    prevEngineEWeights: toWeightRecord(state.prevEngineEWeights),
    crisisClampActive:
      typeof state.crisisClampActive === 'boolean'
        ? state.crisisClampActive
        : state.regimeSnapshot?.crisisBetaClampActive === true,
    urgentMarketNotionalUsd: urgentNotional,
    scaledSleeves,
    finalTargetWeights: toWeightRecord(state.finalTargetWeights),
    sleeveEffectiveScales: parseSleeveNumericMap(state.sleeveEffectiveScales),
    effectiveBudgetShares,
    sleeveAttribution: parseSleeveAttribution(state.sleeveAttribution),
    aiHistory: parseAiHistory(state.aiHistory),
    executionStats: {
      ...state.executionStats,
      urgentMarketNotionalUsd: urgentNotional,
      driftCappedCount: Math.max(0, Math.floor(toFiniteNumber(state.executionStats.driftCappedCount, 0))),
      skippedOpenCount: Math.max(0, Math.floor(toFiniteNumber(state.executionStats.skippedOpenCount, 0))),
    },
  };
  settings.set(`${KEY_PREFIX}${traderId}`, JSON.stringify(normalized));
}

export function clearV4PortfolioState(traderId: number): void {
  settings.set(`${KEY_PREFIX}${traderId}`, '');
}

export function recordToWeightMap(record: Readonly<Record<string, number>>): Map<string, number> {
  const m = new Map<string, number>();
  for (const [k, v] of Object.entries(record)) {
    if (Number.isFinite(v) && Math.abs(v) > 1e-8) m.set(k, v);
  }
  return m;
}

export function weightMapToRecord(map: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of map.entries()) {
    if (Number.isFinite(v) && Math.abs(v) > 1e-8) out[k] = v;
  }
  return out;
}
