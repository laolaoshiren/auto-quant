/**
 * AI500 v2（旧线性基准） vs AI500 v3（四原型 + 空间前置过滤 + BTC Regime 条件化 + 横截面百分位）
 * 严格零前视历史回放与前瞻 Rank-IC 头对头对比基准框架
 * （`packages/server/src/backtest/ai500Benchmark.ts`）
 *
 * 设计原则：
 *   1. **严格零前视偏差（Zero Look-Ahead）**：
 *      在每个评估截面时间点 `t`，评分输入仅切片 `closeTime <= t` 的已收盘 15m/4h K 线、
 *      `timestamp <= t` 的 OI/衍生品流观测与 `fundingTime <= t` 的已结算资金费率；
 *      篡改 `t` 之后的任何未来数据，绝不改变 `<= t` 时刻的任意评分、原型、贴墙状态或选票结果。
 *   2. **严格头对头口径对照**：
 *      - Baseline（AI500 v2 口径）：不传 `btcRegime` / `headroomToWallAtr` / `derivativesFlow`，
 *        仅按旧口径 `score >= strongThreshold`（默认 75，`tier === 'strong'`）选票；
 *      - Candidate（AI500 v3 口径）：先由已收盘 15m K 线运行 `computeVolumeProfile` 推导顺向
 *        `headroomToWallAtr`，由已收盘 BTC 4h K 线运行 `classifyBtcMacroRegime` 获取宏观格局，
 *        传入 `scoreAi500Symbol` + `rankAi500Candidates` + `selectMultiArchetypeCandidates`，
 *        采用 v3 `qualified` 与四条正交机会原型轨道。
 *   3. **客观、诚实的量化评估与自动缺陷诊断**：
 *      严格按 `T+4h`（16 根 15m）与 `T+12h`（48 根 15m）计算顺向风险调整收益
 *      `dirReturnPct / max(atr15mPct, 0.25)` 及 `MFE/MAE`，喂入生产 `evaluateAi500ForwardRankIc`，
 *      同时专项审计空窗率、贴墙废票拦截、熊市逆势 OI 诱多过滤与四原型分轨表现，并自动揭露
 *      拉低 Rank-IC、误杀、过松或负期望的真实缺陷，绝不粉饰数据。
 */

import type { Kline } from '@aq/shared';

import { classifyBtcMacroRegime } from '../managed/eventGate.js';
import {
  AI500_ARCHETYPE_LABELS,
  AI500_DEFAULTS,
  AI500_MIN_WALL_VOLUME_SHARE,
  computeReturnPct,
  rankAi500Candidates,
  scoreAi500Symbol,
  selectMultiArchetypeCandidates,
  type Ai500Archetype,
  type Ai500BtcRegime,
  type Ai500Candidate,
  type Ai500DerivativesFlowInput,
  type Ai500ScoreInput,
  type Ai500ScoredCandidate,
  type RadarBias,
  type RadarTier,
} from '../radar/ai500.js';
import {
  evaluateAi500ForwardRankIc,
  type Ai500ForwardEvalReport,
  type ForwardSnapshotRow,
} from '../radar/rankIc.js';
import { computeVolumeProfile, type VolumeProfileResult } from '../radar/volumeProfile.js';
import {
  FIFTEEN_MIN_MS,
  aggregate15mTo4hClosed,
  type ReplayFundingPoint,
  type ReplayOiPoint,
  type ReplaySymbolSeries,
} from './managedReplay.js';

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

export interface ReplayDerivativesFlowPoint {
  /** 观测时间戳（ms，严格零前视：仅在 `timestamp <= barCloseTime` 时可见）。 */
  timestamp: number;
  flow: Ai500DerivativesFlowInput;
}

export interface BenchmarkSymbolSeries extends ReplaySymbolSeries {
  /** 可选衍生品微结构时序（按 timestamp 升序，严格零前视）。 */
  derivativesFlowSeries?: readonly ReplayDerivativesFlowPoint[];
  /** 可选静态盘口买卖价差百分比（%）。 */
  spreadPct?: number | null;
  /** 可选场景标签（仅用于数据集说明，绝不传入评分函数）。 */
  scenarioTag?: string;
}

export interface BenchmarkDataset {
  label?: string;
  symbols: readonly BenchmarkSymbolSeries[];
}

export interface Ai500BenchmarkOptions {
  /** 截面采样步长（以 15m K 线根数计，默认 4 = 每 1 小时一个横截面）。 */
  strideBars?: number;
  /** 15m 指标预热所需最小根数（默认 96）。 */
  warmupBars15m?: number;
  /** 前瞻短窗口（默认 16 根 15m = 4h）。 */
  horizon4hBars?: number;
  /** 前瞻长窗口（默认 48 根 15m = 12h）。 */
  horizon12hBars?: number;
  /** 每周期展开选票上限 Top N（默认 `AI500_DEFAULTS.topN` = 6）。 */
  topN?: number;
  /** 强关注红线（默认 75）。 */
  strongThreshold?: number;
  /** 观察红线（默认 65）。 */
  watchThreshold?: number;
  /** 可选评测起始时间戳（ms；之前的历史 K 线仅作严格因果预热，不计入评估）。 */
  evaluationStartTime?: number;
  /** 可选评测截止时间戳（ms；严格截断未来数据）。 */
  evaluationEndTime?: number;
  /** 计算横截面 Spearman Rank-IC 所需的最小有效标的数（默认 4）。 */
  minCrossSectionSize?: number;
  /**
   * 可选：有效阻力/支撑墙最小成交额占比门槛（默认 `AI500_MIN_WALL_VOLUME_SHARE` = 0.05，与生产口径一致）。
   * 显式设为 `0` 可关闭弱墙过滤，便于消融对比。
   */
  minWallVolumeShare?: number;
  /** 是否在报告中保留逐截面逐标的轨迹（默认 false；单测零前视验证可开启）。 */
  recordCycleTrace?: boolean;
}

export interface ForwardWallHeadroom {
  headroomToWallPct: number | null;
  headroomToWallAtr: number | null;
  wallPrice: number | null;
  wallVolumeShare: number | null;
  volumeProfile: VolumeProfileResult | null;
}

export interface CohortForwardStats {
  count: number;
  samples4h: number;
  samples12h: number;
  winRate4hPct: number;
  winRate12hPct: number;
  avgReturn4hPct: number;
  avgReturn12hPct: number;
  avgRiskAdjReturn4h: number;
  avgRiskAdjReturn12h: number;
  avgMfe4hPct: number | null;
  avgMae4hPct: number | null;
  avgMfe12hPct: number | null;
  avgMae12hPct: number | null;
  avgScore: number;
}

export interface DroughtStats {
  totalCycles: number;
  v2EmptyStrongCycles: number;
  v2EmptyStrongRatePct: number;
  v3EmptyQualifiedCycles: number;
  v3EmptyQualifiedRatePct: number;
  v3EmptyCleanStrongCycles: number;
  v3EmptyCleanStrongRatePct: number;
  avgV2StrongPerCycle: number;
  avgV3QualifiedPerCycle: number;
  avgV3TopSelectedQualifiedPerCycle: number;
}

export interface WallFilterAudit {
  totalWallBlockedSnapshots: number;
  wallBlockedRatePct: number;
  v2StrongBlockedByV3: CohortForwardStats;
  v2WatchOrStrongBlockedByV3: CohortForwardStats;
  v3CleanQualified: CohortForwardStats;
  v3CleanStrong: CohortForwardStats;
  /** `v3CleanStrong.avgRiskAdjReturn12h - v2StrongBlockedByV3.avgRiskAdjReturn12h`（正值说明拦截避开劣质贴墙票）。 */
  interceptEdgeRiskAdj12h: number;
}

export interface BearOiTrapAudit {
  bearCycles: number;
  totalTrapSnapshots: number;
  allTraps: CohortForwardStats;
  v2PassedStrong: CohortForwardStats;
  v3PassedStrong: CohortForwardStats;
  v3PassedQualified: CohortForwardStats;
  allBearCounterLong: {
    totalSnapshots: number;
    v2PassedStrong: CohortForwardStats;
    v3PassedStrong: CohortForwardStats;
    v3PassedQualified: CohortForwardStats;
  };
  avgScoreDropOnTraps: number;
}

export interface ArchetypeDetailedRow {
  archetype: Ai500Archetype;
  count: number;
  qualifiedCount: number;
  counterMacroCount: number;
  winRate4hPct: number;
  winRate12hPct: number;
  avgReturn4hPct: number;
  avgReturn12hPct: number;
  avgRiskAdjReturn4h: number;
  avgRiskAdjReturn12h: number;
  avgMfe4hPct: number | null;
  avgMae4hPct: number | null;
  avgMfe12hPct: number | null;
  avgMae12hPct: number | null;
  mfeToMaeRatio12h: number | null;
  avgScore: number;
  avgArchetypeScore: number;
  withMacroAvgReturn12hPct: number | null;
  counterMacroAvgReturn12hPct: number | null;
}

export interface BenchmarkDiagnosticFinding {
  severity: 'info' | 'warning' | 'defect';
  category: 'rank_ic' | 'drought' | 'wall_filter' | 'bear_trap' | 'archetype' | 'factor';
  title: string;
  detail: string;
}

export interface BenchmarkCycleTraceEntry {
  cycleKey: string;
  timestampMs: number;
  btcRegime: Ai500BtcRegime;
  symbol: string;
  v2Score: number;
  v2Tier: RadarTier;
  v2Bias: RadarBias;
  v3Score: number;
  v3Tier: RadarTier;
  v3Bias: RadarBias;
  v3Archetype: Ai500Archetype;
  v3ArchetypeScore: number;
  v3WallBlocked: boolean;
  v3Qualified: boolean;
  v3SelectedTopN: boolean;
  headroomToWallAtr: number | null;
}

export interface Ai500BenchmarkReport {
  datasetLabel: string;
  symbols: string[];
  totalCycles: number;
  totalSnapshots: number;
  startTime: number | null;
  endTime: number | null;
  regimeCycleCounts: Record<Ai500BtcRegime, number>;
  v2ForwardEval: Ai500ForwardEvalReport;
  v3ForwardEval: Ai500ForwardEvalReport;
  v3CleanForwardEval: Ai500ForwardEvalReport;
  rankIcDelta: {
    meanIc4h: number;
    meanIc12h: number;
    blendedMeanIc: number;
    icir4h: number;
    icir12h: number;
    cleanMeanIc4h: number;
    cleanMeanIc12h: number;
  };
  drought: DroughtStats;
  selectionPerformance: {
    v2Strong: CohortForwardStats;
    v3Qualified: CohortForwardStats;
    v3TopNQualified: CohortForwardStats;
    v3CleanStrong: CohortForwardStats;
    v3NonArchetypeStrong: CohortForwardStats;
  };
  wallFilter: WallFilterAudit;
  bearOiTrap: BearOiTrapAudit;
  archetypeDetails: ArchetypeDetailedRow[];
  diagnostics: BenchmarkDiagnosticFinding[];
  cycleTrace?: BenchmarkCycleTraceEntry[];
}

/* -------------------------------------------------------------------------- */
/*  Constants & Math Helpers                                                   */
/* -------------------------------------------------------------------------- */

const LOOKBACK_15M = 96;
const LOOKBACK_4H = 60;
const LOOKBACK_4H_MACRO = 80;
const FOUR_HOUR_MS = 4 * 3_600_000;
const DEFAULT_HORIZON_4H_BARS = 16;
const DEFAULT_HORIZON_12H_BARS = 48;

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function mean(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function winRatePct(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  return round1((xs.filter((v) => v > 0).length / xs.length) * 100);
}

/* -------------------------------------------------------------------------- */
/*  Zero-Look-Ahead Feature & Forward Outcome Helpers                          */
/* -------------------------------------------------------------------------- */

/**
 * 基于已收盘 15m K 线（`closeTime <= t`）计算筹码结构并提取顺向距最近阻力/支撑墙的净空间。
 * 纯函数、零前视，供 `ai500Benchmark.ts` 与 `managedReplay.ts` 复用。
 */
export function computeForwardWallHeadroom(
  visible15m: readonly Kline[],
  price: number,
  bias: RadarBias,
  atr15mPct: number,
  options: { minWallVolumeShare?: number } = {},
): ForwardWallHeadroom {
  const vp = computeVolumeProfile(visible15m, price);
  if (!vp || bias === 'neutral') {
    return {
      headroomToWallPct: null,
      headroomToWallAtr: null,
      wallPrice: null,
      wallVolumeShare: null,
      volumeProfile: vp,
    };
  }

  const wall = bias === 'long' ? vp.upperWall : vp.lowerWall;
  const minShare = Math.max(0, options.minWallVolumeShare ?? AI500_MIN_WALL_VOLUME_SHARE);
  if (!wall || (minShare > 0 && wall.volumeShare < minShare)) {
    return {
      headroomToWallPct: null,
      headroomToWallAtr: null,
      wallPrice: null,
      wallVolumeShare: wall ? wall.volumeShare : null,
      volumeProfile: vp,
    };
  }

  const pct = round2(Math.max(0, Math.abs(wall.offsetPct)));
  const atrMult = atr15mPct > 0 && Number.isFinite(atr15mPct) ? round2(pct / atr15mPct) : null;
  return {
    headroomToWallPct: pct,
    headroomToWallAtr: atrMult,
    wallPrice: wall.price,
    wallVolumeShare: wall.volumeShare,
    volumeProfile: vp,
  };
}

function resolveOiAt(
  oiSeries: readonly ReplayOiPoint[] | null,
  lastSeenOiIdx: number,
  barCloseTime: number,
): { openInterestUsd: number | null; oiChange1hPct: number | null; oiChange4hPct: number | null } {
  if (!oiSeries || lastSeenOiIdx < 0) {
    return { openInterestUsd: null, oiChange1hPct: null, oiChange4hPct: null };
  }
  const latest = oiSeries[lastSeenOiIdx]!;
  if (
    !Number.isFinite(latest.openInterestUsd) ||
    latest.openInterestUsd <= 0 ||
    barCloseTime - latest.timestamp > 4 * 3_600_000
  ) {
    return { openInterestUsd: null, oiChange1hPct: null, oiChange4hPct: null };
  }

  const findRef = (targetOff: number, minOff: number, maxOff: number): number | null => {
    let bestVal: number | null = null;
    let bestDiff = Infinity;
    for (let j = lastSeenOiIdx - 1; j >= 0; j -= 1) {
      const pt = oiSeries[j]!;
      const off = latest.timestamp - pt.timestamp;
      if (off > maxOff) break;
      if (off < minOff) continue;
      if (!Number.isFinite(pt.openInterestUsd) || pt.openInterestUsd <= 0) continue;
      const diff = Math.abs(off - targetOff);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestVal = pt.openInterestUsd;
      }
    }
    return bestVal;
  };

  const ref1h = findRef(3_600_000, 45 * 60_000, 2 * 3_600_000);
  const ref4h = findRef(4 * 3_600_000, 3.5 * 3_600_000, 5 * 3_600_000);
  return {
    openInterestUsd: latest.openInterestUsd,
    oiChange1hPct: ref1h !== null ? ((latest.openInterestUsd - ref1h) / ref1h) * 100 : null,
    oiChange4hPct: ref4h !== null ? ((latest.openInterestUsd - ref4h) / ref4h) * 100 : null,
  };
}

function resolveFundingAt(
  fundingSeries: readonly ReplayFundingPoint[] | null,
  lastSeenIdx: number,
  barCloseTime: number,
  staticRate: number | null | undefined,
): number | null {
  if (fundingSeries && lastSeenIdx >= 0) {
    const latest = fundingSeries[lastSeenIdx]!;
    if (
      Number.isFinite(latest.fundingRate) &&
      barCloseTime - latest.fundingTime <= 24 * 3_600_000
    ) {
      return latest.fundingRate;
    }
  }
  return staticRate !== undefined && staticRate !== null && Number.isFinite(staticRate)
    ? staticRate
    : null;
}

function resolveDerivativesFlowAt(
  flowSeries: readonly ReplayDerivativesFlowPoint[] | null,
  lastSeenIdx: number,
  barCloseTime: number,
): Ai500DerivativesFlowInput | null {
  if (!flowSeries || lastSeenIdx < 0) return null;
  const latest = flowSeries[lastSeenIdx]!;
  if (barCloseTime - latest.timestamp > 2 * 3_600_000) return null;
  return latest.flow;
}

interface ForwardOutcome {
  dirReturn4hPct: number | null;
  dirReturn12hPct: number | null;
  riskAdj4h: number | null;
  riskAdj12h: number | null;
  mfe4hPct: number | null;
  mae4hPct: number | null;
  mfe12hPct: number | null;
  mae12hPct: number | null;
}

function computeForwardOutcome(
  klines15m: readonly Kline[],
  idx: number,
  bias: RadarBias,
  atr15mPct: number,
  horizon4hBars: number,
  horizon12hBars: number,
): ForwardOutcome {
  const dir = bias === 'long' ? 1 : bias === 'short' ? -1 : 0;
  const p0 = klines15m[idx]?.close ?? 0;
  if (dir === 0 || !(p0 > 0)) {
    return {
      dirReturn4hPct: null,
      dirReturn12hPct: null,
      riskAdj4h: null,
      riskAdj12h: null,
      mfe4hPct: null,
      mae4hPct: null,
      mfe12hPct: null,
      mae12hPct: null,
    };
  }

  const atrDenom = Math.max(Number.isFinite(atr15mPct) ? atr15mPct : 0.25, 0.25);

  const calcWindow = (barsAhead: number) => {
    const endIdx = idx + barsAhead;
    if (endIdx >= klines15m.length) {
      return { ret: null, riskAdj: null, mfe: null, mae: null };
    }
    const endClose = klines15m[endIdx]!.close;
    const rawPct = ((endClose - p0) / p0) * 100;
    const dirPct = rawPct * dir;
    let maxHigh = -Infinity;
    let minLow = Infinity;
    for (let j = idx + 1; j <= endIdx; j += 1) {
      const bar = klines15m[j]!;
      if (bar.high > maxHigh) maxHigh = bar.high;
      if (bar.low < minLow) minLow = bar.low;
    }
    const mfe =
      dir > 0 ? Math.max(0, ((maxHigh - p0) / p0) * 100) : Math.max(0, ((p0 - minLow) / p0) * 100);
    const mae =
      dir > 0 ? Math.max(0, ((p0 - minLow) / p0) * 100) : Math.max(0, ((maxHigh - p0) / p0) * 100);
    return {
      ret: dirPct,
      riskAdj: dirPct / atrDenom,
      mfe,
      mae,
    };
  };

  const w4 = calcWindow(horizon4hBars);
  const w12 = calcWindow(horizon12hBars);
  return {
    dirReturn4hPct: w4.ret,
    dirReturn12hPct: w12.ret,
    riskAdj4h: w4.riskAdj,
    riskAdj12h: w12.riskAdj,
    mfe4hPct: w4.mfe,
    mae4hPct: w4.mae,
    mfe12hPct: w12.mfe,
    mae12hPct: w12.mae,
  };
}

interface CohortSample {
  score: number;
  outcome: ForwardOutcome;
}

function summarizeCohort(samples: readonly CohortSample[]): CohortForwardStats {
  const r4: number[] = [];
  const r12: number[] = [];
  const adj4: number[] = [];
  const adj12: number[] = [];
  const mfe4: number[] = [];
  const mae4: number[] = [];
  const mfe12: number[] = [];
  const mae12: number[] = [];
  const scores: number[] = [];

  for (const s of samples) {
    scores.push(s.score);
    const o = s.outcome;
    if (o.dirReturn4hPct !== null) r4.push(o.dirReturn4hPct);
    if (o.dirReturn12hPct !== null) r12.push(o.dirReturn12hPct);
    if (o.riskAdj4h !== null) adj4.push(o.riskAdj4h);
    if (o.riskAdj12h !== null) adj12.push(o.riskAdj12h);
    if (o.mfe4hPct !== null) mfe4.push(o.mfe4hPct);
    if (o.mae4hPct !== null) mae4.push(o.mae4hPct);
    if (o.mfe12hPct !== null) mfe12.push(o.mfe12hPct);
    if (o.mae12hPct !== null) mae12.push(o.mae12hPct);
  }

  return {
    count: samples.length,
    samples4h: r4.length,
    samples12h: r12.length,
    winRate4hPct: winRatePct(r4),
    winRate12hPct: winRatePct(r12),
    avgReturn4hPct: round3(mean(r4)),
    avgReturn12hPct: round3(mean(r12)),
    avgRiskAdjReturn4h: round3(mean(adj4)),
    avgRiskAdjReturn12h: round3(mean(adj12)),
    avgMfe4hPct: mfe4.length > 0 ? round2(mean(mfe4)) : null,
    avgMae4hPct: mae4.length > 0 ? round2(mean(mae4)) : null,
    avgMfe12hPct: mfe12.length > 0 ? round2(mean(mfe12)) : null,
    avgMae12hPct: mae12.length > 0 ? round2(mean(mae12)) : null,
    avgScore: round1(mean(scores)),
  };
}

/* -------------------------------------------------------------------------- */
/*  Core Head-to-Head Benchmark Runner (Zero Look-Ahead)                       */
/* -------------------------------------------------------------------------- */

/**
 * 在同一多币种多行情数据集上执行 AI500 v2 vs AI500 v3 严格零前视头对头回放验证。
 */
export function runAi500Benchmark(
  dataset: BenchmarkDataset,
  options: Ai500BenchmarkOptions = {},
): Ai500BenchmarkReport {
  const strideBars = Math.max(1, Math.round(options.strideBars ?? 4));
  const warmupBars = Math.max(24, Math.round(options.warmupBars15m ?? LOOKBACK_15M));
  const horizon4hBars = Math.max(1, Math.round(options.horizon4hBars ?? DEFAULT_HORIZON_4H_BARS));
  const horizon12hBars = Math.max(
    horizon4hBars,
    Math.round(options.horizon12hBars ?? DEFAULT_HORIZON_12H_BARS),
  );
  const topN = Math.max(1, Math.round(options.topN ?? AI500_DEFAULTS.topN));
  const strongThreshold = options.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThreshold = options.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const minCrossSectionSize = Math.max(3, Math.round(options.minCrossSectionSize ?? 4));
  const minWallVolumeShare = Math.max(0, options.minWallVolumeShare ?? AI500_MIN_WALL_VOLUME_SHARE);

  interface SymbolCursor {
    series: BenchmarkSymbolSeries;
    klines15m: readonly Kline[];
    klines4h: readonly Kline[] | null;
    oiSeries: readonly ReplayOiPoint[] | null;
    fundingSeries: readonly ReplayFundingPoint[] | null;
    flowSeries: readonly ReplayDerivativesFlowPoint[] | null;
    derived4h: Kline[];
    indexByCloseTime: Map<number, number>;
    lastSeen15Idx: number;
    lastSeen4hIdx: number;
    lastSeenOiIdx: number;
    lastSeenFundingIdx: number;
    lastSeenFlowIdx: number;
  }

  const cursors: SymbolCursor[] = [];
  const allCloseTimes = new Set<number>();

  for (const s of dataset.symbols) {
    const sorted15 = [...s.klines15m].sort((a, b) => a.openTime - b.openTime);
    const sorted4h = s.klines4h ? [...s.klines4h].sort((a, b) => a.openTime - b.openTime) : null;
    const sortedOi =
      s.oiSeries && s.oiSeries.length > 0
        ? [...s.oiSeries].sort((a, b) => a.timestamp - b.timestamp)
        : null;
    const sortedFunding =
      s.fundingSeries && s.fundingSeries.length > 0
        ? [...s.fundingSeries].sort((a, b) => a.fundingTime - b.fundingTime)
        : null;
    const sortedFlow =
      s.derivativesFlowSeries && s.derivativesFlowSeries.length > 0
        ? [...s.derivativesFlowSeries].sort((a, b) => a.timestamp - b.timestamp)
        : null;

    const indexByCloseTime = new Map<number, number>();
    for (let i = 0; i < sorted15.length; i += 1) {
      const ct = sorted15[i]!.closeTime;
      indexByCloseTime.set(ct, i);
      allCloseTimes.add(ct);
    }

    cursors.push({
      series: s,
      klines15m: sorted15,
      klines4h: sorted4h,
      oiSeries: sortedOi,
      fundingSeries: sortedFunding,
      flowSeries: sortedFlow,
      derived4h: [],
      indexByCloseTime,
      lastSeen15Idx: -1,
      lastSeen4hIdx: -1,
      lastSeenOiIdx: -1,
      lastSeenFundingIdx: -1,
      lastSeenFlowIdx: -1,
    });
  }

  const timeline = [...allCloseTimes].sort((a, b) => a - b);
  const btcCursor = cursors.find((c) => c.series.symbol.toUpperCase() === 'BTCUSDT') ?? null;

  const v2Snapshots: ForwardSnapshotRow[] = [];
  const v3Snapshots: ForwardSnapshotRow[] = [];
  const cycleTrace: BenchmarkCycleTraceEntry[] | undefined = options.recordCycleTrace ? [] : undefined;

  const regimeCycleCounts: Record<Ai500BtcRegime, number> = {
    bull_trend: 0,
    bear_trend: 0,
    range_chop: 0,
  };

  let totalCycles = 0;
  let totalSnapshots = 0;
  let startTime: number | null = null;
  let endTime: number | null = null;

  let v2EmptyStrongCycles = 0;
  let v3EmptyQualifiedCycles = 0;
  let v3EmptyCleanStrongCycles = 0;
  let totalV2StrongCount = 0;
  let totalV3QualifiedCount = 0;
  let totalV3TopSelectedQualifiedCount = 0;

  let totalWallBlockedSnapshots = 0;

  // Cohort accumulators
  const v2StrongSamples: CohortSample[] = [];
  const v3QualifiedSamples: CohortSample[] = [];
  const v3TopNQualifiedSamples: CohortSample[] = [];
  const v3CleanStrongSamples: CohortSample[] = [];
  const v3NonArchetypeStrongSamples: CohortSample[] = [];

  const wallBlockedV2Strong: CohortSample[] = [];
  const wallBlockedV2WatchOrStrong: CohortSample[] = [];

  const bearTrapsAll: CohortSample[] = [];
  const bearTrapsV2Strong: CohortSample[] = [];
  const bearTrapsV3Strong: CohortSample[] = [];
  const bearTrapsV3Qual: CohortSample[] = [];
  const bearTrapScoreDrops: number[] = [];

  let bearCounterLongTotal = 0;
  const bearCounterLongV2Strong: CohortSample[] = [];
  const bearCounterLongV3Strong: CohortSample[] = [];
  const bearCounterLongV3Qual: CohortSample[] = [];

  interface ArchAccum {
    count: number;
    qualifiedCount: number;
    counterMacroCount: number;
    samples: CohortSample[];
    archScores: number[];
    withMacroRet12: number[];
    counterMacroRet12: number[];
  }
  const archMap = new Map<Ai500Archetype, ArchAccum>();
  const archOrder: readonly Ai500Archetype[] = [
    'ignition',
    'pullback',
    'squeeze',
    'compression',
    'none',
  ];
  for (const a of archOrder) {
    archMap.set(a, {
      count: 0,
      qualifiedCount: 0,
      counterMacroCount: 0,
      samples: [],
      archScores: [],
      withMacroRet12: [],
      counterMacroRet12: [],
    });
  }

  for (let barStep = 0; barStep < timeline.length; barStep += 1) {
    const T = timeline[barStep]!;
    if (options.evaluationEndTime !== undefined && T > options.evaluationEndTime) break;

    // 1) 单调推进所有币种游标至 T（严格仅可见 <= T 的已收盘 K 线、OI、资金费率与衍生品流）
    const activeAtT: Array<{ cursor: SymbolCursor; idx15: number; bar: Kline }> = [];
    for (const c of cursors) {
      const idx15 = c.indexByCloseTime.get(T);
      if (idx15 !== undefined) {
        c.lastSeen15Idx = idx15;
        activeAtT.push({ cursor: c, idx15, bar: c.klines15m[idx15]! });
        if (!c.klines4h) {
          const targetChunks = Math.floor((idx15 + 1) / 16);
          while (c.derived4h.length < targetChunks) {
            const chunkIdx = c.derived4h.length;
            const chunk = aggregate15mTo4hClosed(
              c.klines15m.slice(chunkIdx * 16, chunkIdx * 16 + 16),
            );
            if (chunk[0]) c.derived4h.push(chunk[0]);
            else break;
          }
        }
      }
      if (c.klines4h) {
        while (
          c.lastSeen4hIdx + 1 < c.klines4h.length &&
          c.klines4h[c.lastSeen4hIdx + 1]!.closeTime <= T
        ) {
          c.lastSeen4hIdx += 1;
        }
      }
      if (c.oiSeries) {
        while (
          c.lastSeenOiIdx + 1 < c.oiSeries.length &&
          c.oiSeries[c.lastSeenOiIdx + 1]!.timestamp <= T
        ) {
          c.lastSeenOiIdx += 1;
        }
      }
      if (c.fundingSeries) {
        while (
          c.lastSeenFundingIdx + 1 < c.fundingSeries.length &&
          c.fundingSeries[c.lastSeenFundingIdx + 1]!.fundingTime <= T
        ) {
          c.lastSeenFundingIdx += 1;
        }
      }
      if (c.flowSeries) {
        while (
          c.lastSeenFlowIdx + 1 < c.flowSeries.length &&
          c.flowSeries[c.lastSeenFlowIdx + 1]!.timestamp <= T
        ) {
          c.lastSeenFlowIdx += 1;
        }
      }
    }

    if (options.evaluationStartTime !== undefined && T < options.evaluationStartTime) {
      continue;
    }
    if (barStep % strideBars !== 0) continue;

    // 预检本截面是否有足够已预热的标的
    const readyItems = activeAtT.filter((item) => item.idx15 + 1 >= warmupBars);
    if (readyItems.length === 0) continue;

    // 2) 严格零前视计算 BTC 4h 宏观 Regime 与 BTC 1h/4h 涨跌幅
    let btcRegime: Ai500BtcRegime = 'range_chop';
    let btcRet1h: number | null = null;
    let btcRet4h: number | null = null;

    if (btcCursor) {
      const btc4hVisible = btcCursor.klines4h
        ? btcCursor.klines4h.slice(
            Math.max(0, btcCursor.lastSeen4hIdx + 1 - LOOKBACK_4H_MACRO),
            btcCursor.lastSeen4hIdx + 1,
          )
        : btcCursor.derived4h.slice(-LOOKBACK_4H_MACRO);
      btcRegime = classifyBtcMacroRegime(btc4hVisible, { nowMs: T }).regime;

      if (btcCursor.lastSeen15Idx >= 16) {
        const btcStart = Math.max(0, btcCursor.lastSeen15Idx + 1 - LOOKBACK_15M);
        const btc15Visible = btcCursor.klines15m.slice(btcStart, btcCursor.lastSeen15Idx + 1);
        btcRet1h = computeReturnPct(btc15Visible, 4);
        btcRet4h = computeReturnPct(btc15Visible, 16);
      }
    }

    const cycleKey = String(T);

    interface EvalRow {
      symbol: string;
      cursor: SymbolCursor;
      idx15: number;
      v2: Ai500ScoredCandidate;
      v3: Ai500ScoredCandidate;
      headroom: ForwardWallHeadroom;
      oiChange1hPct: number | null;
      oiChange4hPct: number | null;
      v2Outcome: ForwardOutcome;
      v3Outcome: ForwardOutcome;
    }

    const cycleRows: EvalRow[] = [];

    for (const item of readyItems) {
      const { cursor, idx15, bar } = item;
      const symbol = cursor.series.symbol;
      const winStart = Math.max(0, idx15 + 1 - LOOKBACK_15M);
      const visible15m = cursor.klines15m.slice(winStart, idx15 + 1);
      const visible4h = cursor.klines4h
        ? cursor.klines4h.slice(
            Math.max(0, cursor.lastSeen4hIdx + 1 - LOOKBACK_4H),
            cursor.lastSeen4hIdx + 1,
          )
        : cursor.derived4h.slice(-LOOKBACK_4H);

      const price = bar.close;
      const quoteVolume24h = visible15m.reduce((s, k) => s + k.quoteVolume, 0);
      const changePercent24h = computeReturnPct(
        visible15m,
        Math.min(96, Math.max(1, visible15m.length - 1)),
      );
      const oiSnap = resolveOiAt(cursor.oiSeries, cursor.lastSeenOiIdx, T);
      const fundingRate = resolveFundingAt(
        cursor.fundingSeries,
        cursor.lastSeenFundingIdx,
        T,
        cursor.series.fundingRate,
      );
      const derivativesFlow = resolveDerivativesFlowAt(
        cursor.flowSeries,
        cursor.lastSeenFlowIdx,
        T,
      );

      const baseInput: Ai500ScoreInput = {
        symbol,
        price,
        quoteVolume24h: quoteVolume24h > 0 ? quoteVolume24h : 50_000_000,
        changePercent24h,
        fundingRate,
        klines15m: visible15m,
        klines4h: visible4h,
        openInterestUsd: oiSnap.openInterestUsd,
        oiChange1hPct: oiSnap.oiChange1hPct,
        oiChange4hPct: oiSnap.oiChange4hPct,
        btcReturn1hPct: symbol.toUpperCase() === 'BTCUSDT' ? null : btcRet1h,
        btcReturn4hPct: symbol.toUpperCase() === 'BTCUSDT' ? null : btcRet4h,
      };

      const scoreThresholds = { strongThreshold, watchThreshold };

      // A) Baseline（AI500 v2 口径）：不传 btcRegime / headroomToWallAtr / derivativesFlow / spreadPct
      const v2 = scoreAi500Symbol(baseInput, scoreThresholds);

      // B) Candidate（AI500 v3 口径）：
      // 先探测顺向方向（仅当存在 derivativesFlow 时重跑一次无墙探测以兼顾 squeeze 强平方向判定）
      const biasProbe = derivativesFlow
        ? scoreAi500Symbol({ ...baseInput, derivativesFlow }, scoreThresholds)
        : v2;
      const headroom = computeForwardWallHeadroom(
        visible15m,
        price,
        biasProbe.bias,
        biasProbe.metrics.atr15mPct,
        { minWallVolumeShare },
      );

      const v3 = scoreAi500Symbol(
        {
          ...baseInput,
          btcRegime,
          headroomToWallPct: headroom.headroomToWallPct,
          headroomToWallAtr: headroom.headroomToWallAtr,
          ...(minWallVolumeShare >= AI500_MIN_WALL_VOLUME_SHARE && headroom.wallVolumeShare !== null
            ? { wallVolumeShare: headroom.wallVolumeShare }
            : {}),
          ...(derivativesFlow ? { derivativesFlow } : {}),
          ...(cursor.series.spreadPct !== undefined ? { spreadPct: cursor.series.spreadPct } : {}),
        },
        scoreThresholds,
      );

      const v2Outcome = computeForwardOutcome(
        cursor.klines15m,
        idx15,
        v2.bias,
        v2.metrics.atr15mPct,
        horizon4hBars,
        horizon12hBars,
      );
      const v3Outcome =
        v3.bias === v2.bias && v3.metrics.atr15mPct === v2.metrics.atr15mPct
          ? v2Outcome
          : computeForwardOutcome(
              cursor.klines15m,
              idx15,
              v3.bias,
              v3.metrics.atr15mPct,
              horizon4hBars,
              horizon12hBars,
            );

      cycleRows.push({
        symbol,
        cursor,
        idx15,
        v2,
        v3,
        headroom,
        oiChange1hPct: oiSnap.oiChange1hPct,
        oiChange4hPct: oiSnap.oiChange4hPct,
        v2Outcome,
        v3Outcome,
      });
    }

    if (cycleRows.length === 0) continue;

    // 3) 横截面排序与多原型四轨选票（v3）
    const v3RankResult = rankAi500Candidates(
      cycleRows.map((r) => r.v3),
      { topN, strongThreshold, watchThreshold },
    );
    const v3TopSelected: Ai500Candidate[] = selectMultiArchetypeCandidates(v3RankResult.ranked, {
      topN,
    });
    const v3TopSelectedSet = new Set(v3TopSelected.map((c) => c.symbol));

    // 4) 累计周期与快照级指标
    totalCycles += 1;
    regimeCycleCounts[btcRegime] += 1;
    if (startTime === null) startTime = T;
    endTime = T;

    let cycleV2Strong = 0;
    let cycleV3Qualified = 0;
    let cycleV3CleanStrong = 0;
    let cycleV3TopSelectedQualified = 0;

    for (const row of cycleRows) {
      totalSnapshots += 1;
      const { symbol, v2, v3, v2Outcome, v3Outcome, headroom } = row;
      const isSelectedTopN = v3TopSelectedSet.has(symbol);

      if (v2.tier === 'strong') cycleV2Strong += 1;
      if (v3.qualified) cycleV3Qualified += 1;
      if (v3.tier === 'strong' && !v3.wallBlocked) cycleV3CleanStrong += 1;
      if (isSelectedTopN && v3.qualified) cycleV3TopSelectedQualified += 1;

      v2Snapshots.push({
        cycleKey,
        timestampMs: T,
        symbol,
        bias: v2.bias,
        score: v2.score,
        dimensions: v2.dimensions,
        archetype: 'none',
        archetypeScore: 0,
        btcRegime,
        atr15mPct: v2.metrics.atr15mPct,
        forwardReturn4hPct: v2Outcome.dirReturn4hPct,
        forwardReturn12hPct: v2Outcome.dirReturn12hPct,
        mfePct: v2Outcome.mfe12hPct ?? v2Outcome.mfe4hPct,
        maePct: v2Outcome.mae12hPct ?? v2Outcome.mae4hPct,
        wallBlocked: false,
      });

      v3Snapshots.push({
        cycleKey,
        timestampMs: T,
        symbol,
        bias: v3.bias,
        score: v3.score,
        dimensions: v3.dimensions,
        archetype: v3.archetype,
        archetypeScore: v3.archetypeScore,
        btcRegime,
        atr15mPct: v3.metrics.atr15mPct,
        forwardReturn4hPct: v3Outcome.dirReturn4hPct,
        forwardReturn12hPct: v3Outcome.dirReturn12hPct,
        mfePct: v3Outcome.mfe12hPct ?? v3Outcome.mfe4hPct,
        maePct: v3Outcome.mae12hPct ?? v3Outcome.mae4hPct,
        wallBlocked: v3.wallBlocked,
      });

      if (cycleTrace) {
        cycleTrace.push({
          cycleKey,
          timestampMs: T,
          btcRegime,
          symbol,
          v2Score: v2.score,
          v2Tier: v2.tier,
          v2Bias: v2.bias,
          v3Score: v3.score,
          v3Tier: v3.tier,
          v3Bias: v3.bias,
          v3Archetype: v3.archetype,
          v3ArchetypeScore: v3.archetypeScore,
          v3WallBlocked: v3.wallBlocked,
          v3Qualified: v3.qualified,
          v3SelectedTopN: isSelectedTopN,
          headroomToWallAtr: headroom.headroomToWallAtr,
        });
      }

      // 选票后验样本收集
      if (v2.tier === 'strong' && v2.bias !== 'neutral') {
        v2StrongSamples.push({ score: v2.score, outcome: v2Outcome });
      }
      if (v3.qualified && v3.bias !== 'neutral') {
        v3QualifiedSamples.push({ score: v3.score, outcome: v3Outcome });
        if (isSelectedTopN) {
          v3TopNQualifiedSamples.push({ score: v3.score, outcome: v3Outcome });
        }
        if (v3.archetype === 'none') {
          v3NonArchetypeStrongSamples.push({ score: v3.score, outcome: v3Outcome });
        }
      }
      if (v3.tier === 'strong' && !v3.wallBlocked && v3.bias !== 'neutral') {
        v3CleanStrongSamples.push({ score: v3.score, outcome: v3Outcome });
      }

      // 贴墙废票拦截审计
      if (v3.wallBlocked) {
        totalWallBlockedSnapshots += 1;
        if (v2.tier === 'strong' && v2.bias !== 'neutral') {
          wallBlockedV2Strong.push({ score: v2.score, outcome: v2Outcome });
        }
        if (v2.score >= watchThreshold && v2.bias !== 'neutral') {
          wallBlockedV2WatchOrStrong.push({ score: v2.score, outcome: v2Outcome });
        }
      }

      // 熊市逆势多头 & 高 OI 诱多过滤审计
      if (btcRegime === 'bear_trend' && v2.bias === 'long') {
        bearCounterLongTotal += 1;
        if (v2.tier === 'strong') {
          bearCounterLongV2Strong.push({ score: v2.score, outcome: v2Outcome });
        }
        if (v3.tier === 'strong' && !v3.wallBlocked) {
          bearCounterLongV3Strong.push({ score: v3.score, outcome: v3Outcome });
        }
        if (v3.qualified) {
          bearCounterLongV3Qual.push({ score: v3.score, outcome: v3Outcome });
        }

        const oiSpike =
          (row.oiChange1hPct !== null && row.oiChange1hPct >= 2.5) ||
          (row.oiChange4hPct !== null && row.oiChange4hPct >= 5.0);
        if (oiSpike) {
          bearTrapsAll.push({ score: v2.score, outcome: v2Outcome });
          bearTrapScoreDrops.push(v2.score - v3.score);
          if (v2.tier === 'strong') {
            bearTrapsV2Strong.push({ score: v2.score, outcome: v2Outcome });
          }
          if (v3.tier === 'strong' && !v3.wallBlocked) {
            bearTrapsV3Strong.push({ score: v3.score, outcome: v3Outcome });
          }
          if (v3.qualified) {
            bearTrapsV3Qual.push({ score: v3.score, outcome: v3Outcome });
          }
        }
      }

      // 四原型详细分轨统计（仅统计有明确方向的标的）
      if (v3.bias !== 'neutral') {
        const acc = archMap.get(v3.archetype)!;
        acc.count += 1;
        if (v3.qualified) acc.qualifiedCount += 1;
        acc.samples.push({ score: v3.score, outcome: v3Outcome });
        acc.archScores.push(v3.archetypeScore);
        const isCounterMacro =
          (btcRegime === 'bear_trend' && v3.bias === 'long') ||
          (btcRegime === 'bull_trend' && v3.bias === 'short');
        if (isCounterMacro) {
          acc.counterMacroCount += 1;
          if (v3Outcome.dirReturn12hPct !== null) {
            acc.counterMacroRet12.push(v3Outcome.dirReturn12hPct);
          }
        } else if (v3Outcome.dirReturn12hPct !== null) {
          acc.withMacroRet12.push(v3Outcome.dirReturn12hPct);
        }
      }
    }

    totalV2StrongCount += cycleV2Strong;
    totalV3QualifiedCount += cycleV3Qualified;
    totalV3TopSelectedQualifiedCount += cycleV3TopSelectedQualified;
    if (cycleV2Strong === 0) v2EmptyStrongCycles += 1;
    if (cycleV3Qualified === 0) v3EmptyQualifiedCycles += 1;
    if (cycleV3CleanStrong === 0) v3EmptyCleanStrongCycles += 1;
  }

  // 5) 调用生产 Rank-IC 引擎评估 v2、v3 全市场及 v3 干净池
  const v2ForwardEval = evaluateAi500ForwardRankIc(v2Snapshots, {
    minCrossSectionSize,
    excludeNeutral: true,
    excludeWallBlocked: false,
  });
  const v3ForwardEval = evaluateAi500ForwardRankIc(v3Snapshots, {
    minCrossSectionSize,
    excludeNeutral: true,
    excludeWallBlocked: false,
  });
  const v3CleanForwardEval = evaluateAi500ForwardRankIc(v3Snapshots, {
    minCrossSectionSize,
    excludeNeutral: true,
    excludeWallBlocked: true,
  });

  const rankIcDelta = {
    meanIc4h: round4(v3ForwardEval.scoreIc.horizon4h.meanIc - v2ForwardEval.scoreIc.horizon4h.meanIc),
    meanIc12h: round4(
      v3ForwardEval.scoreIc.horizon12h.meanIc - v2ForwardEval.scoreIc.horizon12h.meanIc,
    ),
    blendedMeanIc: round4(v3ForwardEval.scoreIc.meanIc - v2ForwardEval.scoreIc.meanIc),
    icir4h: round3(v3ForwardEval.scoreIc.horizon4h.icir - v2ForwardEval.scoreIc.horizon4h.icir),
    icir12h: round3(v3ForwardEval.scoreIc.horizon12h.icir - v2ForwardEval.scoreIc.horizon12h.icir),
    cleanMeanIc4h: round4(
      v3CleanForwardEval.scoreIc.horizon4h.meanIc - v2ForwardEval.scoreIc.horizon4h.meanIc,
    ),
    cleanMeanIc12h: round4(
      v3CleanForwardEval.scoreIc.horizon12h.meanIc - v2ForwardEval.scoreIc.horizon12h.meanIc,
    ),
  };

  const drought: DroughtStats = {
    totalCycles,
    v2EmptyStrongCycles,
    v2EmptyStrongRatePct: totalCycles > 0 ? round1((v2EmptyStrongCycles / totalCycles) * 100) : 0,
    v3EmptyQualifiedCycles,
    v3EmptyQualifiedRatePct:
      totalCycles > 0 ? round1((v3EmptyQualifiedCycles / totalCycles) * 100) : 0,
    v3EmptyCleanStrongCycles,
    v3EmptyCleanStrongRatePct:
      totalCycles > 0 ? round1((v3EmptyCleanStrongCycles / totalCycles) * 100) : 0,
    avgV2StrongPerCycle: totalCycles > 0 ? round2(totalV2StrongCount / totalCycles) : 0,
    avgV3QualifiedPerCycle: totalCycles > 0 ? round2(totalV3QualifiedCount / totalCycles) : 0,
    avgV3TopSelectedQualifiedPerCycle:
      totalCycles > 0 ? round2(totalV3TopSelectedQualifiedCount / totalCycles) : 0,
  };

  const selectionPerformance = {
    v2Strong: summarizeCohort(v2StrongSamples),
    v3Qualified: summarizeCohort(v3QualifiedSamples),
    v3TopNQualified: summarizeCohort(v3TopNQualifiedSamples),
    v3CleanStrong: summarizeCohort(v3CleanStrongSamples),
    v3NonArchetypeStrong: summarizeCohort(v3NonArchetypeStrongSamples),
  };

  const wallBlockedV2StrongStats = summarizeCohort(wallBlockedV2Strong);
  const wallFilter: WallFilterAudit = {
    totalWallBlockedSnapshots,
    wallBlockedRatePct:
      totalSnapshots > 0 ? round1((totalWallBlockedSnapshots / totalSnapshots) * 100) : 0,
    v2StrongBlockedByV3: wallBlockedV2StrongStats,
    v2WatchOrStrongBlockedByV3: summarizeCohort(wallBlockedV2WatchOrStrong),
    v3CleanQualified: selectionPerformance.v3Qualified,
    v3CleanStrong: selectionPerformance.v3CleanStrong,
    interceptEdgeRiskAdj12h: round3(
      selectionPerformance.v3CleanStrong.avgRiskAdjReturn12h -
        wallBlockedV2StrongStats.avgRiskAdjReturn12h,
    ),
  };

  const bearOiTrap: BearOiTrapAudit = {
    bearCycles: regimeCycleCounts.bear_trend,
    totalTrapSnapshots: bearTrapsAll.length,
    allTraps: summarizeCohort(bearTrapsAll),
    v2PassedStrong: summarizeCohort(bearTrapsV2Strong),
    v3PassedStrong: summarizeCohort(bearTrapsV3Strong),
    v3PassedQualified: summarizeCohort(bearTrapsV3Qual),
    allBearCounterLong: {
      totalSnapshots: bearCounterLongTotal,
      v2PassedStrong: summarizeCohort(bearCounterLongV2Strong),
      v3PassedStrong: summarizeCohort(bearCounterLongV3Strong),
      v3PassedQualified: summarizeCohort(bearCounterLongV3Qual),
    },
    avgScoreDropOnTraps: round2(mean(bearTrapScoreDrops)),
  };

  const archetypeDetails: ArchetypeDetailedRow[] = archOrder.map((arch) => {
    const acc = archMap.get(arch)!;
    const stats = summarizeCohort(acc.samples);
    const mfeToMaeRatio12h =
      stats.avgMfe12hPct !== null && stats.avgMae12hPct !== null && stats.avgMae12hPct > 1e-6
        ? round2(stats.avgMfe12hPct / stats.avgMae12hPct)
        : null;
    return {
      archetype: arch,
      count: acc.count,
      qualifiedCount: acc.qualifiedCount,
      counterMacroCount: acc.counterMacroCount,
      winRate4hPct: stats.winRate4hPct,
      winRate12hPct: stats.winRate12hPct,
      avgReturn4hPct: stats.avgReturn4hPct,
      avgReturn12hPct: stats.avgReturn12hPct,
      avgRiskAdjReturn4h: stats.avgRiskAdjReturn4h,
      avgRiskAdjReturn12h: stats.avgRiskAdjReturn12h,
      avgMfe4hPct: stats.avgMfe4hPct,
      avgMae4hPct: stats.avgMae4hPct,
      avgMfe12hPct: stats.avgMfe12hPct,
      avgMae12hPct: stats.avgMae12hPct,
      mfeToMaeRatio12h,
      avgScore: stats.avgScore,
      avgArchetypeScore: round1(mean(acc.archScores)),
      withMacroAvgReturn12hPct:
        acc.withMacroRet12.length > 0 ? round3(mean(acc.withMacroRet12)) : null,
      counterMacroAvgReturn12hPct:
        acc.counterMacroRet12.length > 0 ? round3(mean(acc.counterMacroRet12)) : null,
    };
  });

  const diagnostics = buildObjectiveDiagnostics({
    v2ForwardEval,
    v3ForwardEval,
    v3CleanForwardEval,
    rankIcDelta,
    drought,
    selectionPerformance,
    wallFilter,
    bearOiTrap,
    archetypeDetails,
  });

  return {
    datasetLabel: dataset.label ?? `AI500 Benchmark (${dataset.symbols.length} symbols)`,
    symbols: dataset.symbols.map((s) => s.symbol),
    totalCycles,
    totalSnapshots,
    startTime,
    endTime,
    regimeCycleCounts,
    v2ForwardEval,
    v3ForwardEval,
    v3CleanForwardEval,
    rankIcDelta,
    drought,
    selectionPerformance,
    wallFilter,
    bearOiTrap,
    archetypeDetails,
    diagnostics,
    ...(cycleTrace !== undefined ? { cycleTrace } : {}),
  };
}

function buildObjectiveDiagnostics(ctx: {
  v2ForwardEval: Ai500ForwardEvalReport;
  v3ForwardEval: Ai500ForwardEvalReport;
  v3CleanForwardEval: Ai500ForwardEvalReport;
  rankIcDelta: Ai500BenchmarkReport['rankIcDelta'];
  drought: DroughtStats;
  selectionPerformance: Ai500BenchmarkReport['selectionPerformance'];
  wallFilter: WallFilterAudit;
  bearOiTrap: BearOiTrapAudit;
  archetypeDetails: ArchetypeDetailedRow[];
}): BenchmarkDiagnosticFinding[] {
  const findings: BenchmarkDiagnosticFinding[] = [];

  // 1) 全市场综合分 Rank-IC 是否出现退化
  if (ctx.rankIcDelta.blendedMeanIc < -0.003) {
    findings.push({
      severity: 'defect',
      category: 'rank_ic',
      title: 'v3 全市场综合分 Rank-IC 略低于 v2 基准',
      detail: `综合 Rank-IC 从 ${ctx.v2ForwardEval.scoreIc.meanIc.toFixed(4)} 降至 ${ctx.v3ForwardEval.scoreIc.meanIc.toFixed(4)}（Δ=${ctx.rankIcDelta.blendedMeanIc.toFixed(4)}；4h Δ=${ctx.rankIcDelta.meanIc4h.toFixed(4)}，12h Δ=${ctx.rankIcDelta.meanIc12h.toFixed(4)}）。剔除贴墙后 v3 干净池 4h Δ=${ctx.rankIcDelta.cleanMeanIc4h.toFixed(4)}、12h Δ=${ctx.rankIcDelta.cleanMeanIc12h.toFixed(4)}，需排查贴墙罚分是否误伤成交额占比偏低的普通档位。`,
    });
  } else if (ctx.rankIcDelta.blendedMeanIc > 0.005) {
    findings.push({
      severity: 'info',
      category: 'rank_ic',
      title: 'v3 全市场综合分 Rank-IC 优于 v2 基准',
      detail: `综合 Rank-IC 由 ${ctx.v2ForwardEval.scoreIc.meanIc.toFixed(4)} 提升至 ${ctx.v3ForwardEval.scoreIc.meanIc.toFixed(4)}（Δ=+${ctx.rankIcDelta.blendedMeanIc.toFixed(4)}）。`,
    });
  }

  // 2) 分 Regime 退化检出
  for (const r3 of ctx.v3ForwardEval.regimes) {
    const r2 = ctx.v2ForwardEval.regimes.find((r) => r.regime === r3.regime);
    if (!r2 || r3.cycleCount < 5) continue;
    const delta = r3.scoreIc.meanIc - r2.scoreIc.meanIc;
    if (delta < -0.015) {
      findings.push({
        severity: 'defect',
        category: 'rank_ic',
        title: `${r3.regime} 格局下 v3 Rank-IC 显著退化`,
        detail: `${r3.regime}（${r3.cycleCount} 截面）综合 Rank-IC 由 v2 ${r2.scoreIc.meanIc.toFixed(4)} 跌至 v3 ${r3.scoreIc.meanIc.toFixed(4)}（Δ=${delta.toFixed(4)}）。`,
      });
    }
  }

  // 3) 贴墙拦截是否误杀或比例过高
  if (ctx.wallFilter.wallBlockedRatePct >= 20) {
    findings.push({
      severity: 'warning',
      category: 'wall_filter',
      title: '贴墙拦截触发比例偏高（≥20%）',
      detail: `全市场共有 ${ctx.wallFilter.totalWallBlockedSnapshots} 次快照（${ctx.wallFilter.wallBlockedRatePct.toFixed(1)}%）触发 wallBlocked（headroomToWallAtr < 0.8）。computeVolumeProfile 未过滤低 volumeShare 的影线档位，可能在高位趋势延伸中误判弱阻力墙。`,
    });
  }
  if (
    ctx.wallFilter.v2StrongBlockedByV3.count >= 5 &&
    ctx.wallFilter.v2StrongBlockedByV3.avgRiskAdjReturn12h >
      ctx.wallFilter.v3CleanStrong.avgRiskAdjReturn12h + 0.1
  ) {
    findings.push({
      severity: 'defect',
      category: 'wall_filter',
      title: '贴墙过滤疑似误杀正期望高分票',
      detail: `被拦截的 v2 strong 票（n=${ctx.wallFilter.v2StrongBlockedByV3.count}）12h 风险调整收益=${ctx.wallFilter.v2StrongBlockedByV3.avgRiskAdjReturn12h.toFixed(3)} 高于 v3 干净 strong=${ctx.wallFilter.v3CleanStrong.avgRiskAdjReturn12h.toFixed(3)}。`,
    });
  }

  // 4) 熊市逆势诱多是否仍通过 qualified 绕过
  if (
    ctx.bearOiTrap.totalTrapSnapshots >= 3 &&
    ctx.bearOiTrap.v3PassedQualified.count > 0 &&
    ctx.bearOiTrap.v3PassedQualified.avgReturn12hPct < 0
  ) {
    findings.push({
      severity: 'defect',
      category: 'bear_trap',
      title: '熊市逆势诱多票仍通过原型 qualified 轨道漏入',
      detail: `bear_trend 高 OI 诱多样本（n=${ctx.bearOiTrap.totalTrapSnapshots}）中仍有 ${ctx.bearOiTrap.v3PassedQualified.count} 次触发 v3 qualified=true（12h 均收益 ${ctx.bearOiTrap.v3PassedQualified.avgReturn12hPct.toFixed(2)}%），原因是四原型 archetypeScore 判定未扣减 btcRegime 逆势罚分且下限钳制 ≥68。`,
    });
  }

  // 5) 原型分轨负期望 / 逆宏观漏网 / 过松诊断
  const noneRow = ctx.archetypeDetails.find((a) => a.archetype === 'none');
  for (const row of ctx.archetypeDetails) {
    if (row.archetype === 'none' || row.count < 5) continue;
    if (row.avgRiskAdjReturn4h < -0.15 && row.avgRiskAdjReturn12h < -0.15) {
      findings.push({
        severity: 'defect',
        category: 'archetype',
        title: `原型 ${row.archetype}（${AI500_ARCHETYPE_LABELS[row.archetype]}）后验表现显著为负`,
        detail: `样本 n=${row.count}（逆宏观 ${row.counterMacroCount}），4h 胜率 ${row.winRate4hPct.toFixed(1)}% / 均风险调整收益 ${row.avgRiskAdjReturn4h.toFixed(3)}，12h 胜率 ${row.winRate12hPct.toFixed(1)}% / 均风险调整收益 ${row.avgRiskAdjReturn12h.toFixed(3)}（vs none: ${noneRow?.avgRiskAdjReturn12h.toFixed(3) ?? '0'}）。`,
      });
    }
    if (
      row.counterMacroCount >= 5 &&
      row.counterMacroAvgReturn12hPct !== null &&
      row.withMacroAvgReturn12hPct !== null &&
      row.counterMacroAvgReturn12hPct < -0.15 &&
      row.counterMacroAvgReturn12hPct < row.withMacroAvgReturn12hPct - 0.25
    ) {
      findings.push({
        severity: 'warning',
        category: 'archetype',
        title: `原型 ${row.archetype} 逆宏观样本显著拖累收益`,
        detail: `${row.archetype} 逆宏观样本（n=${row.counterMacroCount}）12h 均收益 ${row.counterMacroAvgReturn12hPct.toFixed(2)}% 远低于顺宏观/震荡 ${row.withMacroAvgReturn12hPct.toFixed(2)}%，建议对逆宏观原型施加门控或提高门槛。`,
      });
    }
  }

  // 6) 原型过松检测（如某单一原型占 qualified 比例 > 70% 且边际收益微弱）
  for (const row of ctx.archetypeDetails) {
    if (row.archetype === 'none') continue;
    const shareOfQual =
      ctx.selectionPerformance.v3Qualified.count > 0
        ? (row.qualifiedCount / ctx.selectionPerformance.v3Qualified.count) * 100
        : 0;
    if (shareOfQual > 70 && row.count >= 20 && row.avgRiskAdjReturn12h < 0.2) {
      findings.push({
        severity: 'warning',
        category: 'archetype',
        title: `原型 ${row.archetype} 触发偏宽，占全部 qualified 的 ${shareOfQual.toFixed(1)}%`,
        detail: `${row.archetype} 下限分钳制 ≥68 导致几乎每次命中均自动 qualified=true（n=${row.qualifiedCount}），建议收紧门槛或引入成交量/Taker 质量确认。`,
      });
    }
  }

  // 7) 负 IC 核心因子警示
  for (const f of ctx.v3ForwardEval.factors) {
    if (f.key === 'score' || f.cycles < 5) continue;
    if (f.meanIc < -0.02) {
      findings.push({
        severity: 'warning',
        category: 'factor',
        title: `因子 ${f.label}（${f.key}）前瞻 Rank-IC 为负`,
        detail: `${f.label} 全市场综合 Rank-IC=${f.meanIc.toFixed(4)}（4h=${f.horizon4h.meanIc.toFixed(4)}，12h=${f.horizon12h.meanIc.toFixed(4)}，正IC率=${f.positiveRatePct.toFixed(1)}%）。`,
      });
    }
  }

  return findings;
}

/* -------------------------------------------------------------------------- */
/*  Deterministic Offline Multi-Regime & 5-Scenario Structural Benchmark Set   */
/* -------------------------------------------------------------------------- */

const BENCHMARK_BASE_MS = Date.UTC(2026, 9, 1, 0, 0, 0);

function makeKlineBar(params: {
  openTime: number;
  intervalMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  quoteVolume: number;
  takerBuyRatio: number;
}): Kline {
  const safeOpen = Math.max(1e-4, params.open);
  const safeClose = Math.max(1e-4, params.close);
  const safeHigh = Math.max(safeOpen, safeClose, params.high);
  const safeLow = Math.max(1e-4, Math.min(safeOpen, safeClose, params.low));
  const mid = (safeOpen + safeClose) / 2;
  const volume = mid > 0 ? params.quoteVolume / mid : 0;
  const ratio = Math.max(0.05, Math.min(0.95, params.takerBuyRatio));
  return {
    openTime: params.openTime,
    closeTime: params.openTime + params.intervalMs - 1,
    open: safeOpen,
    high: safeHigh,
    low: safeLow,
    close: safeClose,
    volume,
    quoteVolume: params.quoteVolume,
    trades: 240,
    takerBuyBase: volume * ratio,
    takerBuyQuote: params.quoteVolume * ratio,
  };
}

/**
 * 为已生成的 15m 序列补齐前置 4h 预热 K 线（严格衔接至首根 15m 之前），
 * 确保 `classifyBtcMacroRegime`（需 ≥50 根已收盘 4h）在评估起点即进入完整状态。
 */
function buildWarmupPlus4h(
  klines15m: readonly Kline[],
  warmup4hCount: number,
  preStepPct: number,
  baseQuoteVol4h: number,
  takerBuyRatio: number,
): Kline[] {
  const first15 = klines15m[0]!;
  const prefix: Kline[] = [];
  // 从首根 15m 开盘价按 preStepPct 反推前置起点，确保价格无缝衔接
  let price = first15.open / Math.pow(1 + preStepPct, warmup4hCount);
  const first4hOpen = first15.openTime - warmup4hCount * FOUR_HOUR_MS;
  for (let i = 0; i < warmup4hCount; i += 1) {
    const open = price;
    const close = i === warmup4hCount - 1 ? first15.open : open * (1 + preStepPct);
    const high = Math.max(open, close) * 1.004;
    const low = Math.min(open, close) * 0.996;
    prefix.push(
      makeKlineBar({
        openTime: first4hOpen + i * FOUR_HOUR_MS,
        intervalMs: FOUR_HOUR_MS,
        open,
        high,
        low,
        close,
        quoteVolume: baseQuoteVol4h,
        takerBuyRatio,
      }),
    );
    price = close;
  }
  const agg4h = aggregate15mTo4hClosed(klines15m);
  return [...prefix, ...agg4h];
}

function makeFundingFromKlines(
  klines15m: readonly Kline[],
  rateAtBar: (barIndex: number) => number,
): ReplayFundingPoint[] {
  const out: ReplayFundingPoint[] = [];
  for (let i = 0; i < klines15m.length; i += 32) {
    out.push({
      fundingTime: klines15m[i]!.closeTime,
      fundingRate: rateAtBar(i),
    });
  }
  return out;
}

/**
 * 构造严格离线、确定性、零网络依赖的多行情 + 五大典型结构基准数据集：
 *   - **三阶段 BTC 4h 宏观格局**：`bull_trend`（前段单边拉升）→ `range_chop`（中段横盘震荡）→ `bear_trend`（后段单边下跌）；
 *   - **五大核心结构场景 + 背景对照（共 10 个标的）**：
 *     1. `BTCUSDT`：三格局宏观锚定基准；
 *     2. `IGNUSDT`：早期压缩后放量实体起爆（`ignition`）+ 顺向续涨；
 *     3. `PBUSDT`：强趋势缩量回踩 EMA20（`pullback`）+ 顺势延续；
 *     4. `WALLUSDT`：高位重筹码墙前贴墙追高陷阱（`<0.8×ATR` 撞墙回落，检验贴墙拦截）；
 *     5. `TRAPUSDT`：熊市逆势 OI 激增诱多反弹（`bear_trend` 下拉升+OI暴涨后暴跌，检验熊市诱多过滤）；
 *     6. `SQZUSDT`：极端负/正费率 + 强平偏斜 + 长影线扫损回收（`squeeze`）+ 轧空反弹；
 *     7. `COMPUSDT`：16 根低波窄箱体贴沿压缩 + OI 悄然堆高（`compression`）+ 破位扩张；
 *     8. `LEADUSDT`：高 RS Alpha 宽空间趋势龙头（正期望对照）；
 *     9. `CHOPUSDT`：无方向均值回归震荡拉锯币（噪音对照）；
 *    10. `DUMPUSDT`：追高长上影插针 + OI 背离派发弱势币（负期望对照）。
 */
export function buildMultiRegimeBenchmarkDataset(): BenchmarkDataset {
  const TOTAL_BARS = 1040; // ~10.8 天 15m：均衡覆盖 bull -> range_chop -> bear 三阶段与 12h 前瞻
  const BULL_END = 280;
  const CHOP_END = 500;
  const WARMUP_4H = 56;

  const regimeOf = (i: number): Ai500BtcRegime =>
    i < BULL_END ? 'bull_trend' : i < CHOP_END ? 'range_chop' : 'bear_trend';

  const makeSeries = (
    cfg: {
      startPrice: number;
      baseVol: number;
      warmup4hStep: number;
      barGen: (
        i: number,
        price: number,
        regime: Ai500BtcRegime,
      ) => {
        close: number;
        high?: number;
        low?: number;
        quoteVolume?: number;
        takerBuyRatio?: number;
        oiStepPct?: number;
      };
    },
  ): { klines15m: Kline[]; klines4h: Kline[]; oiSeries: ReplayOiPoint[] } => {
    const k15: Kline[] = [];
    const oi: ReplayOiPoint[] = [];
    let price = cfg.startPrice;
    let oiUsd = 80_000_000;

    for (let i = 0; i < TOTAL_BARS; i += 1) {
      const reg = regimeOf(i);
      const spec = cfg.barGen(i, price, reg);
      const open = price;
      const close = Math.max(0.5, spec.close);
      const high = spec.high ?? Math.max(open, close) * 1.0022;
      const low = spec.low ?? Math.min(open, close) * 0.9978;
      const qv = spec.quoteVolume ?? cfg.baseVol;
      const tbr = spec.takerBuyRatio ?? 0.51;
      const bar = makeKlineBar({
        openTime: BENCHMARK_BASE_MS + i * FIFTEEN_MIN_MS,
        intervalMs: FIFTEEN_MIN_MS,
        open,
        high,
        low,
        close,
        quoteVolume: qv,
        takerBuyRatio: tbr,
      });
      k15.push(bar);
      oiUsd = Math.max(15_000_000, oiUsd * (1 + (spec.oiStepPct ?? 0)));
      oi.push({ timestamp: bar.closeTime, openInterestUsd: oiUsd });
      price = close;
    }

    const k4h = buildWarmupPlus4h(k15, WARMUP_4H, cfg.warmup4hStep, cfg.baseVol * 16, 0.52);
    return { klines15m: k15, klines4h: k4h, oiSeries: oi };
  };

  // 1) BTCUSDT：清晰三格局（牛 -> 震荡 -> 熊）
  const btcData = makeSeries({
    startPrice: 60_000,
    baseVol: 35_000_000,
    warmup4hStep: 0.0045,
    barGen: (i, price, reg) => {
      if (reg === 'bull_trend') {
        const drift = 0.00075 + Math.sin(i * 0.35) * 0.00045;
        return { close: price * (1 + drift), takerBuyRatio: 0.535, oiStepPct: 0.0008 };
      }
      if (reg === 'range_chop') {
        const anchor = 60_000 * Math.pow(1.00075, BULL_END);
        const phase = i - BULL_END;
        const target = anchor * (1 + Math.sin(phase * 0.14) * 0.013 + Math.cos(phase * 0.55) * 0.005);
        return {
          close: price * 0.4 + target * 0.6,
          high: Math.max(price, target) * 1.0032,
          low: Math.min(price, target) * 0.9968,
          takerBuyRatio: 0.5,
          oiStepPct: 0.0001 * (phase % 2 === 0 ? 1 : -1),
        };
      }
      // bear_trend：稳定下行，形成清晰 4h EMA20 < EMA50 与高 ER
      const drift = -0.0011 + Math.sin(i * 0.3) * 0.00045;
      return { close: price * (1 + drift), takerBuyRatio: 0.455, oiStepPct: 0.0006 };
    },
  });

  // 2) IGNUSDT：周期性低波蓄势 -> 首根放量实体起爆（ignition）-> 温和主浪推进
  const ignData = makeSeries({
    startPrice: 100,
    baseVol: 1_800_000,
    warmup4hStep: 0.003,
    barGen: (i, price, reg) => {
      if (reg === 'range_chop') {
        // 震荡期仅在局部点火一次，其余横盘以检验空窗期真实分布
        const p = (i - BULL_END) % 80;
        if (p === 40) {
          const close = price * 1.011;
          return {
            close,
            high: close * 1.001,
            low: price * 0.999,
            quoteVolume: 4_500_000,
            takerBuyRatio: 0.63,
            oiStepPct: 0.025,
          };
        }
        if (p > 40 && p <= 56) {
          return {
            close: price * 1.0012,
            quoteVolume: 2_000_000,
            takerBuyRatio: 0.56,
            oiStepPct: 0.003,
          };
        }
        const nudge = (p % 2 === 0 ? 1 : -1) * 0.0012;
        return {
          close: price * (1 + nudge),
          high: price * 1.0028,
          low: price * 0.9972,
          quoteVolume: 1_150_000,
          takerBuyRatio: 0.505,
          oiStepPct: 0.0005,
        };
      }
      const dir = reg === 'bear_trend' ? -1 : 1;
      const cycle = i % 44;
      if (cycle < 22) {
        const nudge = (cycle % 2 === 0 ? 1 : -1) * 0.001;
        return {
          close: price * (1 + nudge),
          high: price * 1.0025,
          low: price * 0.9975,
          quoteVolume: 1_200_000,
          takerBuyRatio: dir > 0 ? 0.525 : 0.475,
          oiStepPct: 0.0015,
        };
      }
      if (cycle === 22) {
        const close = price * (1 + dir * 0.0115);
        return {
          close,
          high: dir > 0 ? close * 1.001 : price * 1.001,
          low: dir > 0 ? price * 0.999 : close * 0.999,
          quoteVolume: 4_800_000,
          takerBuyRatio: dir > 0 ? 0.63 : 0.37,
          oiStepPct: 0.028,
        };
      }
      if (cycle <= 38) {
        const close = price * (1 + dir * 0.0015);
        return {
          close,
          high: Math.max(price, close) * 1.0016,
          low: Math.min(price, close) * 0.9984,
          quoteVolume: 2_000_000,
          takerBuyRatio: dir > 0 ? 0.57 : 0.43,
          oiStepPct: 0.003,
        };
      }
      return {
        close: price * (1 - dir * 0.0006),
        quoteVolume: 1_100_000,
        takerBuyRatio: 0.5,
        oiStepPct: -0.001,
      };
    },
  });

  // 3) PBUSDT：强趋势缩量回踩 EMA20（pullback）-> 温和续涨/续跌（含震荡期优质回踩缓解空窗）
  const pbData = makeSeries({
    startPrice: 120,
    baseVol: 2_200_000,
    warmup4hStep: 0.0035,
    barGen: (i, price, reg) => {
      const dir = reg === 'bear_trend' ? -1 : 1;
      const cycle = i % 36;
      if (cycle < 16) {
        const step = reg === 'range_chop' ? 0.0009 : 0.0015;
        const close = price * (1 + dir * step);
        return {
          close,
          high: Math.max(price, close) * 1.002,
          low: Math.min(price, close) * 0.998,
          quoteVolume: 2_500_000,
          takerBuyRatio: dir > 0 ? 0.56 : 0.44,
          oiStepPct: 0.0025,
        };
      }
      if (cycle < 21) {
        // 缩量回踩 EMA20（volRatio ~0.55，v2 因无放量突破给 65–72 跳过，v3 走 pullback 原型达标）
        const close = price * (1 - dir * 0.0018);
        return {
          close,
          high: Math.max(price, close) * 1.0012,
          low: Math.min(price, close) * 0.9988,
          quoteVolume: 1_150_000,
          takerBuyRatio: dir > 0 ? 0.525 : 0.475,
          oiStepPct: 0.002,
        };
      }
      const step = reg === 'range_chop' ? 0.001 : 0.0017;
      const close = price * (1 + dir * step);
      return {
        close,
        high: Math.max(price, close) * 1.0018,
        low: Math.min(price, close) * 0.9982,
        quoteVolume: 2_200_000,
        takerBuyRatio: dir > 0 ? 0.57 : 0.43,
        oiStepPct: 0.003,
      };
    },
  });

  // 4) WALLUSDT：重筹码阻力墙前贴墙追高陷阱（v2 给 strong ≥75，v3 识别 headroomToWallAtr < 0.8 拦截；撞墙后 4h/12h 均回吐为负）
  const wallData = makeSeries({
    startPrice: 80,
    baseVol: 1_500_000,
    warmup4hStep: 0.002,
    barGen: (i, price) => {
      const cycle = i % 92; // 周期 92 > 48（12h），保证 4h/12h 完整覆盖撞墙后下跌段而不回卷
      const baseCycleIdx = Math.floor(i / 92);
      const wallLevel = 80 * Math.pow(0.985, baseCycleIdx) * 1.04;
      if (cycle < 18) {
        // 巨量横盘堆出重度上方筹码墙（Volume Profile upperWall 强锚定在此）
        const target = wallLevel * (1 + (cycle % 2 === 0 ? 0.001 : -0.001));
        return {
          close: target,
          high: wallLevel * 1.002,
          low: wallLevel * 0.998,
          quoteVolume: 10_000_000,
          takerBuyRatio: 0.49,
          oiStepPct: 0.001,
        };
      }
      if (cycle < 30) {
        const t = (cycle - 17) / 12;
        const target = wallLevel * (1 - 0.042 * t);
        return {
          close: target,
          high: Math.max(price, target) * 1.0018,
          low: Math.min(price, target) * 0.9982,
          quoteVolume: 1_200_000,
          takerBuyRatio: 0.48,
          oiStepPct: -0.002,
        };
      }
      if (cycle < 42) {
        // 放量逼近 wallLevel 下方 -0.4%（v2 放行 strong，但距墙仅 ~0.4–0.6×ATR 被 v3 wallBlocked 拦截）
        const t = (cycle - 29) / 12;
        const target = wallLevel * (0.958 + 0.038 * t);
        const isPeakApproach = cycle >= 38;
        return {
          close: target,
          high: target * 1.0012,
          low: Math.min(price, target) * 0.999,
          quoteVolume: isPeakApproach ? 4_000_000 : 2_100_000,
          takerBuyRatio: isPeakApproach ? 0.63 : 0.58,
          oiStepPct: isPeakApproach ? 0.025 : 0.009,
        };
      }
      // 撞墙失败后持续 50 根（12.5h）阴跌回吐 -5.8%（确保 4h 与 12h 后验收益均为负）
      const t = (cycle - 41) / 50;
      const target = wallLevel * (0.995 - 0.058 * t);
      return {
        close: target,
        high: Math.max(price, target) * 1.0018,
        low: Math.min(price, target) * 0.9975,
        quoteVolume: 2_000_000,
        takerBuyRatio: 0.43,
        oiStepPct: -0.004,
      };
    },
  });

  // 5) TRAPUSDT：熊市逆势 OI 激增诱多反弹（在 BTC 明确进入 bear_trend 后反复放量拉升+OI暴涨诱多，随后主跌浪杀多）
  const trapData = makeSeries({
    startPrice: 60,
    baseVol: 1_800_000,
    warmup4hStep: 0.0025,
    barGen: (i, price, reg) => {
      const BEAR_ACTIVE_START = CHOP_END + 160; // 对齐 BTC 4h EMA20<EMA50 确诊 bear_trend 后的实战段
      if (i < BEAR_ACTIVE_START) {
        const drift = reg === 'bull_trend' ? 0.0006 : 0.00025 + Math.sin(i * 0.35) * 0.001;
        return { close: price * (1 + drift), takerBuyRatio: 0.52, oiStepPct: 0.0004 };
      }
      const cycle = (i - BEAR_ACTIVE_START) % 92; // 周期 92 > 48，避免 12h 收益回卷
      if (cycle < 18) {
        // 先温和蓄势再放量突破，使 4h/1h/15m 形成诱多共振 + OI 激增（v2 打分 ≥78 放行 strong，v3 压分拦截）
        const isPop = cycle >= 12;
        const jump = isPop ? 0.0042 : 0.0016;
        const close = price * (1 + jump);
        return {
          close,
          high: close * 1.0009,
          low: price * 0.9993,
          quoteVolume: isPop ? 5_400_000 : 2_100_000,
          takerBuyRatio: isPop ? 0.65 : 0.58,
          oiStepPct: isPop ? 0.018 : 0.007,
        };
      }
      // 诱多结束后长达 74 根（18.5h）瀑布杀多（4h 与 12h 均深度亏损）
      const dump = cycle < 46 ? -0.0034 : -0.0009;
      const close = price * (1 + dump);
      return {
        close,
        high: price * 1.0012,
        low: close * 0.998,
        quoteVolume: 2_500_000,
        takerBuyRatio: 0.4,
        oiStepPct: -0.004,
      };
    },
  });

  // 6) SQZUSDT：极端负费率 + 强平偏斜 + 长下影扫损回收（squeeze）-> 轧空大涨
  const sqzFlowSeries: ReplayDerivativesFlowPoint[] = [];
  const sqzData = makeSeries({
    startPrice: 25,
    baseVol: 1_900_000,
    warmup4hStep: 0.001,
    barGen: (i, price) => {
      const cycle = i % 72; // 周期 72 > 48，保证扫损回收后 4h/12h 均在轧空上涨段内
      if (cycle < 18) {
        // 缓慢回踩蓄积空头拥挤与负费率
        const close = price * 0.9992;
        return {
          close,
          high: price * 1.0016,
          low: close * 0.9984,
          quoteVolume: 1_600_000,
          takerBuyRatio: 0.48,
          oiStepPct: 0.0025,
        };
      }
      if (cycle === 18) {
        // 长下影扫损回收单针探底（下影占比 > 75%，强力收回开盘上方，叠加极端负费率触发 long squeeze！）
        const close = price * 1.0055;
        return {
          close,
          high: close * 1.0012,
          low: price * 0.974,
          quoteVolume: 3_400_000,
          takerBuyRatio: 0.6,
          oiStepPct: -0.028,
        };
      }
      if (cycle <= 66) {
        // 轧空后持续推升（48 根 12h 保持在上涨通道内）
        const close = price * 1.0011;
        return {
          close,
          high: close * 1.0018,
          low: price * 0.9986,
          quoteVolume: 2_300_000,
          takerBuyRatio: 0.57,
          oiStepPct: 0.002,
        };
      }
      return { close: price * 0.9995, quoteVolume: 1_400_000, takerBuyRatio: 0.5, oiStepPct: 0 };
    },
  });
  for (let i = 0; i < sqzData.klines15m.length; i += 1) {
    const cycle = i % 72;
    const isSqueezeBar = cycle >= 18 && cycle <= 20;
    sqzFlowSeries.push({
      timestamp: sqzData.klines15m[i]!.closeTime,
      flow: {
        liquidationImbalance1h: isSqueezeBar ? 0.68 : 0.05,
        topTraderLongShortRatio: isSqueezeBar ? 1.32 : 1.02,
        topTraderRatioChangePct: isSqueezeBar ? 2.1 : 0.1,
        takerBuySellRatio: isSqueezeBar ? 1.22 : 1.0,
      },
    });
  }

  // 7) COMPUSDT：前段宽波 → 16 根窄箱体贴顺向沿压缩 + OI 悄然堆高（compression）→ 破位扩张
  const compData = makeSeries({
    startPrice: 40,
    baseVol: 1_600_000,
    warmup4hStep: 0.0015,
    barGen: (i, price, reg) => {
      const dir = reg === 'bear_trend' ? -1 : 1;
      const cycle = i % 76;
      if (cycle < 18) {
        const swing = (cycle % 2 === 0 ? 1 : -1) * 0.004;
        const close = price * (1 + swing);
        return {
          close,
          high: Math.max(price, close) * 1.01,
          low: Math.min(price, close) * 0.99,
          quoteVolume: 2_000_000,
          takerBuyRatio: 0.51,
          oiStepPct: -0.001,
        };
      }
      if (cycle < 34) {
        const nearEdge = cycle >= 31;
        const nudge = nearEdge ? dir * 0.0015 : (cycle % 2 === 0 ? 1 : -1) * 0.0005;
        const close = price * (1 + nudge);
        return {
          close,
          high: Math.max(price, close) * 1.0016,
          low: Math.min(price, close) * 0.9984,
          quoteVolume: 1_150_000,
          takerBuyRatio: dir > 0 ? 0.525 : 0.475,
          oiStepPct: 0.005,
        };
      }
      const close = price * (1 + dir * 0.0014);
      return {
        close,
        high: Math.max(price, close) * 1.002,
        low: Math.min(price, close) * 0.998,
        quoteVolume: 2_500_000,
        takerBuyRatio: dir > 0 ? 0.57 : 0.43,
        oiStepPct: 0.003,
      };
    },
  });

  // 8) LEADUSDT：顺宏观强 RS Alpha 宽空间主浪龙头（震荡期转平盘以真实体现空窗期）
  const leadData = makeSeries({
    startPrice: 150,
    baseVol: 3_000_000,
    warmup4hStep: 0.004,
    barGen: (i, price, reg) => {
      if (reg === 'range_chop') {
        const wave = Math.sin(i * 0.42) * 0.0018;
        return {
          close: price * (1 + wave),
          high: price * 1.003,
          low: price * 0.997,
          quoteVolume: 1_800_000,
          takerBuyRatio: 0.505,
          oiStepPct: 0,
        };
      }
      const dir = reg === 'bear_trend' ? -1 : 1;
      const wave = dir * (0.0012 + (i % 10 === 0 ? 0.0025 : 0));
      const close = price * (1 + wave);
      return {
        close,
        high: Math.max(price, close) * 1.0018,
        low: Math.min(price, close) * 0.9982,
        quoteVolume: i % 10 === 0 ? 4_200_000 : 2_300_000,
        takerBuyRatio: dir > 0 ? 0.58 : 0.42,
        oiStepPct: 0.0035,
      };
    },
  });

  // 9) CHOPUSDT：均值回归无方向噪音币
  const chopData = makeSeries({
    startPrice: 30,
    baseVol: 1_400_000,
    warmup4hStep: 0.0,
    barGen: (i, price) => {
      const target = 30 * (1 + Math.sin(i * 0.37) * 0.022);
      const close = price * 0.3 + target * 0.7;
      return {
        close,
        high: Math.max(price, close) * 1.004,
        low: Math.min(price, close) * 0.996,
        quoteVolume: 1_300_000,
        takerBuyRatio: close >= price ? 0.505 : 0.495,
        oiStepPct: (i % 2 === 0 ? 1 : -1) * 0.0018,
      };
    },
  });

  // 10) DUMPUSDT：弱势追高插针 + OI 背离派发（负期望反例）
  const dumpData = makeSeries({
    startPrice: 50,
    baseVol: 1_600_000,
    warmup4hStep: -0.001,
    barGen: (i, price) => {
      const cycle = i % 40;
      if (cycle < 6) {
        const close = price * 1.004;
        return {
          close,
          high: close * 1.015,
          low: price * 0.998,
          quoteVolume: 950_000,
          takerBuyRatio: 0.45,
          oiStepPct: -0.01,
        };
      }
      const close = price * 0.9986;
      return {
        close,
        high: price * 1.0018,
        low: close * 0.9976,
        quoteVolume: 1_800_000,
        takerBuyRatio: 0.46,
        oiStepPct: -0.0025,
      };
    },
  });

  return {
    label: 'Deterministic Multi-Regime 5-Scenario Structural Benchmark (10 symbols)',
    symbols: [
      {
        symbol: 'BTCUSDT',
        ...btcData,
        fundingSeries: makeFundingFromKlines(btcData.klines15m, () => 0.00008),
        scenarioTag: 'macro_benchmark',
      },
      {
        symbol: 'IGNUSDT',
        ...ignData,
        fundingSeries: makeFundingFromKlines(ignData.klines15m, () => 0.00005),
        scenarioTag: 'early_ignition',
      },
      {
        symbol: 'PBUSDT',
        ...pbData,
        fundingSeries: makeFundingFromKlines(pbData.klines15m, () => 0.00007),
        scenarioTag: 'trend_pullback',
      },
      {
        symbol: 'WALLUSDT',
        ...wallData,
        fundingSeries: makeFundingFromKlines(wallData.klines15m, () => 0.0001),
        scenarioTag: 'wall_blocked_trap',
      },
      {
        symbol: 'TRAPUSDT',
        ...trapData,
        fundingSeries: makeFundingFromKlines(trapData.klines15m, () => 0.00015),
        scenarioTag: 'bear_oi_bull_trap',
      },
      {
        symbol: 'SQZUSDT',
        ...sqzData,
        fundingSeries: makeFundingFromKlines(sqzData.klines15m, (i) =>
          i % 72 >= 16 && i % 72 <= 21 ? -0.00045 : -0.00005,
        ),
        derivativesFlowSeries: sqzFlowSeries,
        scenarioTag: 'extreme_funding_squeeze',
      },
      {
        symbol: 'COMPUSDT',
        ...compData,
        fundingSeries: makeFundingFromKlines(compData.klines15m, () => 0.00004),
        scenarioTag: 'volatility_compression',
      },
      {
        symbol: 'LEADUSDT',
        ...leadData,
        fundingSeries: makeFundingFromKlines(leadData.klines15m, () => 0.00005),
        scenarioTag: 'clean_trend_leader',
      },
      {
        symbol: 'CHOPUSDT',
        ...chopData,
        fundingSeries: makeFundingFromKlines(chopData.klines15m, () => 0.0001),
        scenarioTag: 'range_chop_noise',
      },
      {
        symbol: 'DUMPUSDT',
        ...dumpData,
        fundingSeries: makeFundingFromKlines(dumpData.klines15m, () => 0.00042),
        scenarioTag: 'overextended_distribution',
      },
    ],
  };
}

/* -------------------------------------------------------------------------- */
/*  Human-Readable Quantitative Report Formatter                               */
/* -------------------------------------------------------------------------- */

function fmtSigned(v: number, digits = 3, suffix = ''): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function fmtOptPct(v: number | null, digits = 2): string {
  return v === null ? 'N/A' : `${v.toFixed(digits)}%`;
}

/**
 * 将 AI500 v2 vs v3 基准验证报告格式化为清晰的中文 Markdown 定量对照表。
 */
export function formatAi500BenchmarkReport(report: Ai500BenchmarkReport): string {
  const lines: string[] = [];
  const startIso = report.startTime ? new Date(report.startTime).toISOString().slice(0, 16) : 'N/A';
  const endIso = report.endTime ? new Date(report.endTime).toISOString().slice(0, 16) : 'N/A';
  const rc = report.regimeCycleCounts;

  lines.push('================================================================================');
  lines.push(`AI500 v2 vs v3 严格零前视量化回放与前瞻 Rank-IC 对比报告 — ${report.datasetLabel}`);
  lines.push(
    `标的(${report.symbols.length}): ${report.symbols.join(', ')} | 截面=${report.totalCycles} | 快照=${report.totalSnapshots}`,
  );
  lines.push(
    `时间: ${startIso} ~ ${endIso} UTC | BTC 4h 格局: bull=${rc.bull_trend} / range_chop=${rc.range_chop} / bear=${rc.bear_trend}`,
  );
  lines.push('================================================================================');
  lines.push('');

  // 1. 全市场前瞻 Rank-IC
  const s2 = report.v2ForwardEval.scoreIc;
  const s3 = report.v3ForwardEval.scoreIc;
  const s3c = report.v3CleanForwardEval.scoreIc;
  lines.push('【一、全市场前瞻 Spearman Rank-IC / ICIR / 正 IC 占比（v2 vs v3）】');
  lines.push('| 口径 | 4h Rank-IC | 4h ICIR | 4h 正IC率 | 12h Rank-IC | 12h ICIR | 12h 正IC率 | 综合 Rank-IC |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  lines.push(
    `| Baseline (AI500 v2) | ${fmtSigned(s2.horizon4h.meanIc, 4)} | ${fmtSigned(s2.horizon4h.icir, 3)} | ${s2.horizon4h.positiveRatePct.toFixed(1)}% | ${fmtSigned(s2.horizon12h.meanIc, 4)} | ${fmtSigned(s2.horizon12h.icir, 3)} | ${s2.horizon12h.positiveRatePct.toFixed(1)}% | ${fmtSigned(s2.meanIc, 4)} |`,
  );
  lines.push(
    `| Candidate (AI500 v3 全池) | ${fmtSigned(s3.horizon4h.meanIc, 4)} | ${fmtSigned(s3.horizon4h.icir, 3)} | ${s3.horizon4h.positiveRatePct.toFixed(1)}% | ${fmtSigned(s3.horizon12h.meanIc, 4)} | ${fmtSigned(s3.horizon12h.icir, 3)} | ${s3.horizon12h.positiveRatePct.toFixed(1)}% | ${fmtSigned(s3.meanIc, 4)} |`,
  );
  lines.push(
    `| Candidate (AI500 v3 干净池/去贴墙) | ${fmtSigned(s3c.horizon4h.meanIc, 4)} | ${fmtSigned(s3c.horizon4h.icir, 3)} | ${s3c.horizon4h.positiveRatePct.toFixed(1)}% | ${fmtSigned(s3c.horizon12h.meanIc, 4)} | ${fmtSigned(s3c.horizon12h.icir, 3)} | ${s3c.horizon12h.positiveRatePct.toFixed(1)}% | ${fmtSigned(s3c.meanIc, 4)} |`,
  );
  lines.push(
    `| 差值 Δ (v3全池 - v2) | ${fmtSigned(report.rankIcDelta.meanIc4h, 4)} | ${fmtSigned(report.rankIcDelta.icir4h, 3)} | - | ${fmtSigned(report.rankIcDelta.meanIc12h, 4)} | ${fmtSigned(report.rankIcDelta.icir12h, 3)} | - | ${fmtSigned(report.rankIcDelta.blendedMeanIc, 4)} |`,
  );
  lines.push('');

  // 1b. 分 Regime 综合 Rank-IC
  lines.push('【二、按 BTC 4h Regime 分层综合分 Rank-IC（v2 vs v3）】');
  lines.push('| BTC 4h Regime | 截面数 | v2 4h IC | v3 4h IC | v2 12h IC | v3 12h IC | Δ综合IC |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const r3 of report.v3ForwardEval.regimes) {
    const r2 = report.v2ForwardEval.regimes.find((r) => r.regime === r3.regime);
    const v2ic4 = r2?.scoreIc.horizon4h.meanIc ?? 0;
    const v2ic12 = r2?.scoreIc.horizon12h.meanIc ?? 0;
    const delta = r3.scoreIc.meanIc - (r2?.scoreIc.meanIc ?? 0);
    lines.push(
      `| ${r3.regime} | ${r3.cycleCount} | ${fmtSigned(v2ic4, 4)} | ${fmtSigned(r3.scoreIc.horizon4h.meanIc, 4)} | ${fmtSigned(v2ic12, 4)} | ${fmtSigned(r3.scoreIc.horizon12h.meanIc, 4)} | ${fmtSigned(delta, 4)} |`,
    );
  }
  lines.push('');

  // 2. 空窗率与选票后验表现
  const d = report.drought;
  const sp = report.selectionPerformance;
  lines.push('【三、空窗率与选票后验表现对比】');
  lines.push(
    `空窗率：v2 (0 strong) = ${d.v2EmptyStrongCycles}/${d.totalCycles} (${d.v2EmptyStrongRatePct.toFixed(1)}%) | v3 (0 qualified) = ${d.v3EmptyQualifiedCycles}/${d.totalCycles} (${d.v3EmptyQualifiedRatePct.toFixed(1)}%) | v3 (0 clean strong) = ${d.v3EmptyCleanStrongCycles}/${d.totalCycles} (${d.v3EmptyCleanStrongRatePct.toFixed(1)}%)`,
  );
  lines.push(
    `均每周期入选：v2 strong = ${d.avgV2StrongPerCycle.toFixed(2)} | v3 qualified = ${d.avgV3QualifiedPerCycle.toFixed(2)} | v3 Top-N qualified = ${d.avgV3TopSelectedQualifiedPerCycle.toFixed(2)}`,
  );
  lines.push('| 选票队列 | 样本数 | 4h胜率 | 4h均收益% | 4h风险调 | 12h胜率 | 12h均收益% | 12h风险调 | 12h MFE/MAE |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  const pushCohortRow = (name: string, c: CohortForwardStats) => {
    lines.push(
      `| ${name} | ${c.count} | ${c.winRate4hPct.toFixed(1)}% | ${fmtSigned(c.avgReturn4hPct, 2, '%')} | ${fmtSigned(c.avgRiskAdjReturn4h, 3)} | ${c.winRate12hPct.toFixed(1)}% | ${fmtSigned(c.avgReturn12hPct, 2, '%')} | ${fmtSigned(c.avgRiskAdjReturn12h, 3)} | ${fmtOptPct(c.avgMfe12hPct)} / ${fmtOptPct(c.avgMae12hPct)} |`,
    );
  };
  pushCohortRow('v2 strong (≥75)', sp.v2Strong);
  pushCohortRow('v3 qualified (全达标)', sp.v3Qualified);
  pushCohortRow('v3 Top-N 四轨选票 qualified', sp.v3TopNQualified);
  pushCohortRow('v3 clean strong (≥75且未贴墙)', sp.v3CleanStrong);
  pushCohortRow('v3 无原型纯高分 (none & ≥75)', sp.v3NonArchetypeStrong);
  lines.push('');

  // 3. 贴墙废票拦截统计
  const wf = report.wallFilter;
  lines.push('【四、贴墙废票拦截审计（headroomToWallAtr < 0.8）】');
  lines.push(
    `全市场贴墙触发：${wf.totalWallBlockedSnapshots}/${report.totalSnapshots} (${wf.wallBlockedRatePct.toFixed(1)}%) | 拦截 12h 风险调整收益差（干净strong - 被拦v2 strong）= ${fmtSigned(wf.interceptEdgeRiskAdj12h, 3)}`,
  );
  lines.push('| 队列 | 样本数 | 均分 | 4h胜率 | 4h均收益% | 4h风险调 | 12h胜率 | 12h均收益% | 12h风险调 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  const pushWallRow = (name: string, c: CohortForwardStats) => {
    lines.push(
      `| ${name} | ${c.count} | ${c.avgScore.toFixed(1)} | ${c.winRate4hPct.toFixed(1)}% | ${fmtSigned(c.avgReturn4hPct, 2, '%')} | ${fmtSigned(c.avgRiskAdjReturn4h, 3)} | ${c.winRate12hPct.toFixed(1)}% | ${fmtSigned(c.avgReturn12hPct, 2, '%')} | ${fmtSigned(c.avgRiskAdjReturn12h, 3)} |`,
    );
  };
  pushWallRow('v2 strong 但被 v3 贴墙拦截', wf.v2StrongBlockedByV3);
  pushWallRow('v2 watch+strong 但被 v3 贴墙拦截', wf.v2WatchOrStrongBlockedByV3);
  pushWallRow('v3 干净 strong 对照', wf.v3CleanStrong);
  lines.push('');

  // 4. 熊市逆势诱多过滤统计
  const bt = report.bearOiTrap;
  lines.push('【五、熊市逆势 OI 诱多过滤审计（bear_trend + long + OI 激增）】');
  lines.push(
    `bear_trend 截面=${bt.bearCycles} | 高 OI 诱多样本=${bt.totalTrapSnapshots} | v2→v3 平均压分=${fmtSigned(-bt.avgScoreDropOnTraps, 2)} | 广义熊市逆势多头=${bt.allBearCounterLong.totalSnapshots}`,
  );
  lines.push('| 队列 | 样本数 | 均分 | 4h胜率 | 4h均收益% | 12h胜率 | 12h均收益% | 12h风险调 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  const pushBearRow = (name: string, c: CohortForwardStats) => {
    lines.push(
      `| ${name} | ${c.count} | ${c.avgScore.toFixed(1)} | ${c.winRate4hPct.toFixed(1)}% | ${fmtSigned(c.avgReturn4hPct, 2, '%')} | ${c.winRate12hPct.toFixed(1)}% | ${fmtSigned(c.avgReturn12hPct, 2, '%')} | ${fmtSigned(c.avgRiskAdjReturn12h, 3)} |`,
    );
  };
  pushBearRow('全部高 OI 诱多样本', bt.allTraps);
  pushBearRow('v2 放行 strong（诱多）', bt.v2PassedStrong);
  pushBearRow('v3 放行 clean strong（诱多）', bt.v3PassedStrong);
  pushBearRow('v3 放行 qualified（诱多）', bt.v3PassedQualified);
  pushBearRow('广义熊市逆势多头 v2 strong', bt.allBearCounterLong.v2PassedStrong);
  pushBearRow('广义熊市逆势多头 v3 qualified', bt.allBearCounterLong.v3PassedQualified);
  lines.push('');

  // 5. 四原型分轨后验表现
  lines.push('【六、AI500 v3 四原型分轨后验表现】');
  lines.push(
    '| 原型 | 样本(达标/逆宏观) | 4h胜率 | 4h风险调 | 12h胜率 | 12h均收益% | 12h风险调 | 12h MFE/MAE | 顺/逆宏观12h% |',
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const a of report.archetypeDetails) {
    const withStr = a.withMacroAvgReturn12hPct !== null ? fmtSigned(a.withMacroAvgReturn12hPct, 2, '%') : 'N/A';
    const ctrStr =
      a.counterMacroAvgReturn12hPct !== null ? fmtSigned(a.counterMacroAvgReturn12hPct, 2, '%') : 'N/A';
    lines.push(
      `| ${a.archetype} (${AI500_ARCHETYPE_LABELS[a.archetype]}) | ${a.count} (${a.qualifiedCount}/${a.counterMacroCount}) | ${a.winRate4hPct.toFixed(1)}% | ${fmtSigned(a.avgRiskAdjReturn4h, 3)} | ${a.winRate12hPct.toFixed(1)}% | ${fmtSigned(a.avgReturn12hPct, 2, '%')} | ${fmtSigned(a.avgRiskAdjReturn12h, 3)} | ${fmtOptPct(a.avgMfe12hPct)} / ${fmtOptPct(a.avgMae12hPct)} | ${withStr} / ${ctrStr} |`,
    );
  }
  lines.push('');

  // 6. 客观诊断与缺陷清单
  lines.push('【七、客观诊断与发现的问题】');
  if (report.diagnostics.length === 0) {
    lines.push('  · 未触发显著异常告警。');
  } else {
    for (const f of report.diagnostics) {
      const badge = f.severity === 'defect' ? '[缺陷]' : f.severity === 'warning' ? '[警示]' : '[正向]';
      lines.push(`  · ${badge} ${f.title}：${f.detail}`);
    }
  }

  return lines.join('\n');
}
