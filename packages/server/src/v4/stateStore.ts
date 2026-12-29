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
    estimatedFeeSavedUsd: 0,
    lastRebalanceMakerPct: null,
    updatedAtMs: 0,
  };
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
    estimatedFeeSavedUsd: toFiniteNumber(o.estimatedFeeSavedUsd, 0),
    lastRebalanceMakerPct: toNullableFiniteNumber(o.lastRebalanceMakerPct),
    updatedAtMs: toFiniteNumber(o.updatedAtMs, 0),
  };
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
    executionStats: {
      ...state.executionStats,
      urgentMarketNotionalUsd: urgentNotional,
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
