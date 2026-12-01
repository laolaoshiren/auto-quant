/**
 * AI500 全市场无偏前瞻 Rank-IC 评估引擎（`packages/server/src/radar/rankIc.ts`）
 *
 * 设计目的：
 *   旧版成交归因只观测「被选入高分且被 LLM 选中开仓」的截断样本（selection bias），导致因子相关性失真。
 *   本模块以严格纯函数、零 I/O 方式，对全市场扫描池的每个时间截面计算 AI500 综合分及 6 维因子对未来
 *   T+4h / T+12h 风险调整顺向收益（`directionalReturnPct / max(atr15mPct, 0.25)`）的横截面 Spearman Rank-IC，
 *   并按机会原型（archetype）与 BTC 4h 宏观格局（btcRegime）分层评估，最终输出去偏、有界、总和恒为 100
 *   的因子权重建议。
 */

import {
  DEFAULT_AI500_WEIGHTS,
  type Ai500Archetype,
  type Ai500BtcRegime,
  type Ai500DimensionScores,
  type Ai500Weights,
  type RadarBias,
} from './ai500.js';

/* -------------------------------------------------------------------------- */
/*  Public Types & Constants                                                   */
/* -------------------------------------------------------------------------- */

export type RankIcFactorKey = keyof Ai500DimensionScores;
export type RankIcMetricKey = 'score' | RankIcFactorKey;
export type ForwardHorizon = '4h' | '12h';

export const RANK_IC_FACTOR_KEYS: readonly RankIcFactorKey[] = [
  'trend',
  'breakout',
  'oiFlow',
  'takerFlow',
  'funding',
  'alphaPosition',
] as const;

export const RANK_IC_METRIC_KEYS: readonly RankIcMetricKey[] = [
  'score',
  ...RANK_IC_FACTOR_KEYS,
] as const;

export const RANK_IC_METRIC_LABELS: Readonly<Record<RankIcMetricKey, string>> = {
  score: 'AI500综合分',
  trend: '多周期趋势',
  breakout: '放量突破',
  oiFlow: 'OI资金流',
  takerFlow: 'Taker净流',
  funding: '费率风控',
  alphaPosition: 'RS与位置',
} as const;

export interface ForwardSnapshotRow {
  /** 时间截面标识（如 cycleId / 扫描时间戳），同截面内标的归为一组计算横截面 Rank-IC。 */
  cycleKey?: string;
  /** 可选毫秒时间戳；当 `cycleKey` 缺省时作为截面分组键。 */
  timestampMs?: number;
  symbol: string;
  bias: RadarBias;
  score: number;
  dimensions: Ai500DimensionScores;
  archetype?: Ai500Archetype | null;
  archetypeScore?: number | null;
  btcRegime?: Ai500BtcRegime | null;
  /** 扫描时刻 15m ATR 百分比（%），用于风险调整收益 `directionalReturnPct / max(atr15mPct, 0.25)`。 */
  atr15mPct: number;
  /** 未来 T+4h 顺向收益率（%，已按 bias 方向对齐）。 */
  forwardReturn4hPct?: number | null;
  /** 未来 T+12h 顺向收益率（%，已按 bias 方向对齐）。 */
  forwardReturn12hPct?: number | null;
  /** 可选原始未对齐 T+4h 涨跌幅（%），当 `forwardReturn4hPct` 缺省时自动按 `bias` 对齐。 */
  rawReturn4hPct?: number | null;
  /** 可选原始未对齐 T+12h 涨跌幅（%），当 `forwardReturn12hPct` 缺省时自动按 `bias` 对齐。 */
  rawReturn12hPct?: number | null;
  /** 可选前瞻窗口最大顺向浮盈 MFE（%）。 */
  mfePct?: number | null;
  /** 可选前瞻窗口最大逆向浮亏 MAE（%）。 */
  maePct?: number | null;
  /** 是否被贴墙过滤标记。 */
  wallBlocked?: boolean;
}

export interface RankIcStats {
  /** 参与计算的有效横截面数 */
  cycles: number;
  /** 横截面 Rank-IC 均值 */
  meanIc: number;
  /** 横截面 Rank-IC 样本标准差 */
  stdIc: number;
  /** 信息比率 ICIR = meanIc / stdIc（钳制在 [-10, 10] 防 0 方差溢出） */
  icir: number;
  /** 正 IC 截面占比（0–100%） */
  positiveRatePct: number;
}

export interface RankIcFactorReport {
  key: RankIcMetricKey;
  label: string;
  /** T+4h 风险调整顺向收益的横截面 Rank-IC 统计 */
  horizon4h: RankIcStats;
  /** T+12h 风险调整顺向收益的横截面 Rank-IC 统计 */
  horizon12h: RankIcStats;
  /** 综合聚合指标（4h 与 12h 均有效时 60%/40% 加权；单窗口有效时直接取该窗口） */
  cycles: number;
  meanIc: number;
  stdIc: number;
  icir: number;
  positiveRatePct: number;
}

export interface ArchetypeForwardReport {
  archetype: Ai500Archetype;
  count: number;
  /** T+4h 顺向胜率（0–100%） */
  winRate4hPct: number;
  /** T+12h 顺向胜率（0–100%） */
  winRate12hPct: number;
  /** T+4h 平均风险调整顺向收益 */
  avgRiskAdjReturn4h: number;
  /** T+12h 平均风险调整顺向收益 */
  avgRiskAdjReturn12h: number;
  /** T+4h 平均顺向收益率（%） */
  avgReturn4hPct: number;
  /** T+12h 平均顺向收益率（%） */
  avgReturn12hPct: number;
  /** 平均 MFE（%，无样本时为 null） */
  avgMfePct: number | null;
  /** 平均 MAE（%，无样本时为 null） */
  avgMaePct: number | null;
}

export interface RegimeRankIcReport {
  regime: Ai500BtcRegime | 'unknown';
  sampleCount: number;
  cycleCount: number;
  factors: RankIcFactorReport[];
  scoreIc: RankIcFactorReport;
}

export interface Ai500ForwardEvalReport {
  totalSnapshots: number;
  totalCycles: number;
  validCycles4h: number;
  validCycles12h: number;
  factors: RankIcFactorReport[];
  scoreIc: RankIcFactorReport;
  archetypes: ArchetypeForwardReport[];
  regimes: RegimeRankIcReport[];
  summaryLine: string;
}

export interface ForwardRankIcOptions {
  /** 单个横截面计算 Spearman Rank-IC 所需最小有效标的数（默认 4，最低 3）。 */
  minCrossSectionSize?: number;
  /** 是否排除 neutral 标的（默认 true）。 */
  excludeNeutral?: boolean;
  /** 是否排除 wallBlocked 标的（默认 false，保留全市场无偏评估）。 */
  excludeWallBlocked?: boolean;
}

export interface RankIcWeightRecommendOptions {
  /** 启用权重调整所需的最小有效截面数（默认 6）。 */
  minCycles?: number;
  /** 单因子权重下限（默认 8）。 */
  minWeight?: number;
  /** 单因子权重上限（默认 30）。 */
  maxWeight?: number;
  /** 单因子相对基准最大允许偏移（默认 6）。 */
  maxDelta?: number;
  /** 使用的前瞻窗口：blended（默认，60% 4h + 40% 12h）/ 4h / 12h。 */
  preferHorizon?: 'blended' | ForwardHorizon;
}

export interface RankIcWeightRecommendation {
  weights: Ai500Weights;
  baselineWeights: Ai500Weights;
  deltas: Record<RankIcFactorKey, number>;
  applied: boolean;
  reason: string;
  factorSignals: Record<RankIcFactorKey, number>;
}

/* -------------------------------------------------------------------------- */
/*  Math Helpers                                                               */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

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
  return Math.round(v * 10000) / 10000;
}

function mean(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function sampleStd(xs: readonly number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let acc = 0;
  for (const x of xs) {
    const d = x - m;
    acc += d * d;
  }
  return Math.sqrt(acc / (xs.length - 1));
}

/** 将数值数组映射为平均分数秩（midranks，妥善处理并列分值）。 */
function computeMidRanks(values: readonly number[]): number[] {
  const n = values.length;
  const indexed = values.map((v, idx) => ({ v, idx }));
  indexed.sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(n);

  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && indexed[j + 1]!.v === indexed[i]!.v) {
      j += 1;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      ranks[indexed[k]!.idx] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const vx = xs[i]! - mx;
    const vy = ys[i]! - my;
    num += vx * vy;
    dx += vx * vx;
    dy += vy * vy;
  }
  const denom = Math.sqrt(dx * dy);
  if (denom <= 1e-12) return 0;
  return clamp(num / denom, -1, 1);
}

/**
 * 计算两序列的 Spearman 秩相关系数（含并列平均秩处理，返回 `[-1, 1]`）。
 * 有效配对数少于 3 或任一序列为常数时安全返回 `0`。
 */
export function spearmanRankCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  const cleanX: number[] = [];
  const cleanY: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const x = xs[i]!;
    const y = ys[i]!;
    if (Number.isFinite(x) && Number.isFinite(y)) {
      cleanX.push(x);
      cleanY.push(y);
    }
  }
  if (cleanX.length < 3) return 0;
  const rankX = computeMidRanks(cleanX);
  const rankY = computeMidRanks(cleanY);
  return pearsonCorrelation(rankX, rankY);
}

/* -------------------------------------------------------------------------- */
/*  Internal Helpers for Forward Evaluation                                    */
/* -------------------------------------------------------------------------- */

function resolveCycleKey(row: ForwardSnapshotRow): string {
  if (row.cycleKey && row.cycleKey.trim().length > 0) return row.cycleKey.trim();
  if (row.timestampMs !== undefined && Number.isFinite(row.timestampMs)) {
    return String(row.timestampMs);
  }
  return 'default';
}

function resolveDirectionalReturn(
  row: ForwardSnapshotRow,
  horizon: ForwardHorizon,
): number | null {
  const direct = horizon === '4h' ? row.forwardReturn4hPct : row.forwardReturn12hPct;
  if (direct !== undefined && direct !== null && Number.isFinite(direct)) {
    return direct;
  }
  const raw = horizon === '4h' ? row.rawReturn4hPct : row.rawReturn12hPct;
  if (raw !== undefined && raw !== null && Number.isFinite(raw)) {
    if (row.bias === 'long') return raw;
    if (row.bias === 'short') return -raw;
  }
  return null;
}

function computeRiskAdjReturn(directionalReturnPct: number, atr15mPct: number): number {
  const denom = Math.max(Number.isFinite(atr15mPct) ? atr15mPct : 0.25, 0.25);
  return directionalReturnPct / denom;
}

function extractMetricValue(row: ForwardSnapshotRow, key: RankIcMetricKey): number {
  if (key === 'score') return row.score;
  return row.dimensions[key];
}

function summarizeIcSeries(ics: readonly number[]): RankIcStats {
  const cycles = ics.length;
  if (cycles === 0) {
    return { cycles: 0, meanIc: 0, stdIc: 0, icir: 0, positiveRatePct: 0 };
  }
  const m = mean(ics);
  const sd = cycles >= 2 ? sampleStd(ics) : 0;
  let icir = 0;
  if (cycles >= 2) {
    if (sd > 1e-6) {
      icir = clamp(round3(m / sd), -10, 10);
    } else if (Math.abs(m) > 1e-6) {
      icir = Math.sign(m) * 10;
    }
  } else {
    icir = round3(m);
  }
  const positiveRatePct = round1((ics.filter((v) => v > 0).length / cycles) * 100);
  return {
    cycles,
    meanIc: round4(m),
    stdIc: round4(sd),
    icir,
    positiveRatePct,
  };
}

function buildFactorReportsForSubset(
  rows: readonly ForwardSnapshotRow[],
  minCrossSectionSize: number,
): {
  factors: RankIcFactorReport[];
  scoreIc: RankIcFactorReport;
  totalCycles: number;
  validCycles4h: number;
  validCycles12h: number;
} {
  const byCycle = new Map<string, ForwardSnapshotRow[]>();
  for (const row of rows) {
    const key = resolveCycleKey(row);
    const list = byCycle.get(key);
    if (list) list.push(row);
    else byCycle.set(key, [row]);
  }

  const ics4h: Record<RankIcMetricKey, number[]> = {
    score: [],
    trend: [],
    breakout: [],
    oiFlow: [],
    takerFlow: [],
    funding: [],
    alphaPosition: [],
  };
  const ics12h: Record<RankIcMetricKey, number[]> = {
    score: [],
    trend: [],
    breakout: [],
    oiFlow: [],
    takerFlow: [],
    funding: [],
    alphaPosition: [],
  };

  let validCycles4h = 0;
  let validCycles12h = 0;

  for (const cycleRows of byCycle.values()) {
    const valid4h: Array<{ row: ForwardSnapshotRow; riskAdj: number }> = [];
    const valid12h: Array<{ row: ForwardSnapshotRow; riskAdj: number }> = [];

    for (const row of cycleRows) {
      const r4 = resolveDirectionalReturn(row, '4h');
      if (r4 !== null) {
        valid4h.push({ row, riskAdj: computeRiskAdjReturn(r4, row.atr15mPct) });
      }
      const r12 = resolveDirectionalReturn(row, '12h');
      if (r12 !== null) {
        valid12h.push({ row, riskAdj: computeRiskAdjReturn(r12, row.atr15mPct) });
      }
    }

    if (valid4h.length >= minCrossSectionSize) {
      validCycles4h += 1;
      const ys = valid4h.map((item) => item.riskAdj);
      for (const key of RANK_IC_METRIC_KEYS) {
        const xs = valid4h.map((item) => extractMetricValue(item.row, key));
        ics4h[key].push(spearmanRankCorrelation(xs, ys));
      }
    }

    if (valid12h.length >= minCrossSectionSize) {
      validCycles12h += 1;
      const ys = valid12h.map((item) => item.riskAdj);
      for (const key of RANK_IC_METRIC_KEYS) {
        const xs = valid12h.map((item) => extractMetricValue(item.row, key));
        ics12h[key].push(spearmanRankCorrelation(xs, ys));
      }
    }
  }

  const factors: RankIcFactorReport[] = RANK_IC_METRIC_KEYS.map((key) => {
    const h4 = summarizeIcSeries(ics4h[key]);
    const h12 = summarizeIcSeries(ics12h[key]);

    let cycles = 0;
    let meanIc = 0;
    let stdIc = 0;
    let icir = 0;
    let positiveRatePct = 0;

    if (h4.cycles > 0 && h12.cycles > 0) {
      cycles = Math.max(h4.cycles, h12.cycles);
      meanIc = round4(h4.meanIc * 0.6 + h12.meanIc * 0.4);
      stdIc = round4(h4.stdIc * 0.6 + h12.stdIc * 0.4);
      icir = round3(h4.icir * 0.6 + h12.icir * 0.4);
      positiveRatePct = round1(h4.positiveRatePct * 0.6 + h12.positiveRatePct * 0.4);
    } else if (h4.cycles > 0) {
      cycles = h4.cycles;
      meanIc = h4.meanIc;
      stdIc = h4.stdIc;
      icir = h4.icir;
      positiveRatePct = h4.positiveRatePct;
    } else if (h12.cycles > 0) {
      cycles = h12.cycles;
      meanIc = h12.meanIc;
      stdIc = h12.stdIc;
      icir = h12.icir;
      positiveRatePct = h12.positiveRatePct;
    }

    return {
      key,
      label: RANK_IC_METRIC_LABELS[key],
      horizon4h: h4,
      horizon12h: h12,
      cycles,
      meanIc,
      stdIc,
      icir,
      positiveRatePct,
    };
  });

  const scoreIc = factors[0]!;
  return {
    factors,
    scoreIc,
    totalCycles: byCycle.size,
    validCycles4h,
    validCycles12h,
  };
}

/* -------------------------------------------------------------------------- */
/*  Public Evaluation & Weight Recommendation APIs                             */
/* -------------------------------------------------------------------------- */

/**
 * 对全市场扫描快照执行无偏前瞻 Rank-IC 评估：
 *   1. 按时间截面计算 `score` 及 6 维因子对 T+4h / T+12h 风险调整顺向收益的 Spearman Rank-IC；
 *   2. 按机会原型 `archetype` 统计样本数、胜率、平均风险调整收益、平均 MFE / MAE；
 *   3. 按 BTC 4h 宏观格局 `btcRegime` 分层输出 Rank-IC。
 */
export function evaluateAi500ForwardRankIc(
  snapshots: readonly ForwardSnapshotRow[],
  options: ForwardRankIcOptions = {},
): Ai500ForwardEvalReport {
  const minCrossSectionSize = Math.max(3, options.minCrossSectionSize ?? 4);
  const excludeNeutral = options.excludeNeutral ?? true;
  const excludeWallBlocked = options.excludeWallBlocked ?? false;

  const filtered = snapshots.filter((row) => {
    if (excludeNeutral && row.bias === 'neutral') return false;
    if (excludeWallBlocked && row.wallBlocked === true) return false;
    return true;
  });

  const overall = buildFactorReportsForSubset(filtered, minCrossSectionSize);

  // 按 archetype 分组统计胜率、风险调整收益、MFE/MAE
  const archetypeOrder: readonly Ai500Archetype[] = [
    'ignition',
    'pullback',
    'squeeze',
    'compression',
    'none',
  ];
  const archetypes: ArchetypeForwardReport[] = [];
  for (const arch of archetypeOrder) {
    const bucket = filtered.filter((r) => (r.archetype ?? 'none') === arch);
    if (bucket.length === 0) continue;

    const r4List: number[] = [];
    const r4RiskAdj: number[] = [];
    const r12List: number[] = [];
    const r12RiskAdj: number[] = [];
    const mfeList: number[] = [];
    const maeList: number[] = [];

    for (const r of bucket) {
      const ret4 = resolveDirectionalReturn(r, '4h');
      if (ret4 !== null) {
        r4List.push(ret4);
        r4RiskAdj.push(computeRiskAdjReturn(ret4, r.atr15mPct));
      }
      const ret12 = resolveDirectionalReturn(r, '12h');
      if (ret12 !== null) {
        r12List.push(ret12);
        r12RiskAdj.push(computeRiskAdjReturn(ret12, r.atr15mPct));
      }
      if (r.mfePct !== undefined && r.mfePct !== null && Number.isFinite(r.mfePct)) {
        mfeList.push(r.mfePct);
      }
      if (r.maePct !== undefined && r.maePct !== null && Number.isFinite(r.maePct)) {
        maeList.push(r.maePct);
      }
    }

    archetypes.push({
      archetype: arch,
      count: bucket.length,
      winRate4hPct:
        r4List.length > 0 ? round1((r4List.filter((v) => v > 0).length / r4List.length) * 100) : 0,
      winRate12hPct:
        r12List.length > 0
          ? round1((r12List.filter((v) => v > 0).length / r12List.length) * 100)
          : 0,
      avgRiskAdjReturn4h: round3(mean(r4RiskAdj)),
      avgRiskAdjReturn12h: round3(mean(r12RiskAdj)),
      avgReturn4hPct: round2(mean(r4List)),
      avgReturn12hPct: round2(mean(r12List)),
      avgMfePct: mfeList.length > 0 ? round2(mean(mfeList)) : null,
      avgMaePct: maeList.length > 0 ? round2(mean(maeList)) : null,
    });
  }

  // 按 BTC Regime 分层计算前瞻 Rank-IC
  const regimeOrder: ReadonlyArray<Ai500BtcRegime | 'unknown'> = [
    'bull_trend',
    'bear_trend',
    'range_chop',
    'unknown',
  ];
  const regimes: RegimeRankIcReport[] = [];
  for (const regime of regimeOrder) {
    const bucket = filtered.filter((r) => (r.btcRegime ?? 'unknown') === regime);
    if (bucket.length === 0) continue;
    const sub = buildFactorReportsForSubset(bucket, minCrossSectionSize);
    regimes.push({
      regime,
      sampleCount: bucket.length,
      cycleCount: sub.totalCycles,
      factors: sub.factors,
      scoreIc: sub.scoreIc,
    });
  }

  const dimFactors = overall.factors.filter((f) => f.key !== 'score');
  const sortedDims = [...dimFactors].sort((a, b) => b.meanIc - a.meanIc);
  const bestDim = sortedDims[0];
  const worstDim = sortedDims[sortedDims.length - 1];

  const summaryLine =
    overall.validCycles4h === 0 && overall.validCycles12h === 0
      ? `前瞻 Rank-IC 有效截面不足（共 ${filtered.length} 条快照，${overall.totalCycles} 个截面）。`
      : `全市场前瞻评估（${filtered.length} 条快照 / 4h有效截面 ${overall.validCycles4h} / 12h有效截面 ${overall.validCycles12h}）：综合分 Rank-IC=${overall.scoreIc.meanIc.toFixed(3)}（ICIR=${overall.scoreIc.icir.toFixed(2)}，正IC率=${overall.scoreIc.positiveRatePct.toFixed(1)}%）；最强因子 ${bestDim?.label ?? '-'}(${(bestDim?.meanIc ?? 0).toFixed(3)})，最弱因子 ${worstDim?.label ?? '-'}(${(worstDim?.meanIc ?? 0).toFixed(3)})。`;

  return {
    totalSnapshots: filtered.length,
    totalCycles: overall.totalCycles,
    validCycles4h: overall.validCycles4h,
    validCycles12h: overall.validCycles12h,
    factors: overall.factors,
    scoreIc: overall.scoreIc,
    archetypes,
    regimes,
    summaryLine,
  };
}

/**
 * 将浮点权重严格归一为 `[minW, maxW]` 内且总和恒为 100 的整数权重。
 */
export function normalizeBoundedIntegerWeights(
  raw: Record<RankIcFactorKey, number>,
  minW = 8,
  maxW = 30,
  baseline?: Ai500Weights,
): Ai500Weights {
  const clamped: Record<RankIcFactorKey, number> = {
    trend: clamp(raw.trend, minW, maxW),
    breakout: clamp(raw.breakout, minW, maxW),
    oiFlow: clamp(raw.oiFlow, minW, maxW),
    takerFlow: clamp(raw.takerFlow, minW, maxW),
    funding: clamp(raw.funding, minW, maxW),
    alphaPosition: clamp(raw.alphaPosition, minW, maxW),
  };

  const sumRaw = RANK_IC_FACTOR_KEYS.reduce((s, k) => s + clamped[k], 0);
  const scaled: Record<RankIcFactorKey, number> = { ...clamped };
  if (sumRaw > 0) {
    for (const k of RANK_IC_FACTOR_KEYS) {
      scaled[k] = clamp((clamped[k] / sumRaw) * 100, minW, maxW);
    }
  }

  const rounded: Ai500Weights = {
    trend: Math.round(scaled.trend),
    breakout: Math.round(scaled.breakout),
    oiFlow: Math.round(scaled.oiFlow),
    takerFlow: Math.round(scaled.takerFlow),
    funding: Math.round(scaled.funding),
    alphaPosition: Math.round(scaled.alphaPosition),
  };

  let diff = 100 - RANK_IC_FACTOR_KEYS.reduce((s, k) => s + rounded[k], 0);
  const order = [...RANK_IC_FACTOR_KEYS].sort((a, b) => {
    if (baseline) {
      const aDelta = scaled[a] - baseline[a];
      const bDelta = scaled[b] - baseline[b];
      const aAligned = diff > 0 ? aDelta >= 0 : aDelta <= 0;
      const bAligned = diff > 0 ? bDelta >= 0 : bDelta <= 0;
      if (aAligned !== bAligned) return aAligned ? -1 : 1;
    }
    return diff > 0
      ? scaled[b] - rounded[b] - (scaled[a] - rounded[a])
      : scaled[a] - rounded[a] - (scaled[b] - rounded[b]);
  });

  let guard = 0;
  while (diff !== 0 && guard < 32) {
    let moved = false;
    for (const k of order) {
      if (diff === 0) break;
      if (diff > 0 && rounded[k] < maxW) {
        rounded[k] += 1;
        diff -= 1;
        moved = true;
      } else if (diff < 0 && rounded[k] > minW) {
        rounded[k] -= 1;
        diff += 1;
        moved = true;
      }
    }
    if (!moved) break;
    guard += 1;
  }

  return rounded;
}

/**
 * 基于去偏全市场前瞻 Rank-IC 报告，输出有界、总和恒为 100 的六维因子权重建议。
 * 彻底摆脱「仅用已成交截断样本」导致的选择性偏差。
 */
export function recommendWeightsFromRankIc(
  report: Ai500ForwardEvalReport,
  baselineWeights: Ai500Weights = { ...DEFAULT_AI500_WEIGHTS },
  options: RankIcWeightRecommendOptions = {},
): RankIcWeightRecommendation {
  const minCycles = Math.max(2, options.minCycles ?? 6);
  const minWeight = options.minWeight ?? 8;
  const maxWeight = options.maxWeight ?? 30;
  const maxDelta = Math.max(1, options.maxDelta ?? 6);
  const preferHorizon = options.preferHorizon ?? 'blended';

  const baseline: Ai500Weights = { ...baselineWeights };
  const factorSignals: Record<RankIcFactorKey, number> = {
    trend: 0,
    breakout: 0,
    oiFlow: 0,
    takerFlow: 0,
    funding: 0,
    alphaPosition: 0,
  };
  const zeroDeltas: Record<RankIcFactorKey, number> = {
    trend: 0,
    breakout: 0,
    oiFlow: 0,
    takerFlow: 0,
    funding: 0,
    alphaPosition: 0,
  };

  const getStats = (f: RankIcFactorReport): RankIcStats => {
    if (preferHorizon === '4h') return f.horizon4h;
    if (preferHorizon === '12h') return f.horizon12h;
    return {
      cycles: f.cycles,
      meanIc: f.meanIc,
      stdIc: f.stdIc,
      icir: f.icir,
      positiveRatePct: f.positiveRatePct,
    };
  };

  let maxAvailableCycles = 0;
  const factorMap = new Map<RankIcFactorKey, RankIcStats>();
  for (const key of RANK_IC_FACTOR_KEYS) {
    const f = report.factors.find((item) => item.key === key);
    const stats = f
      ? getStats(f)
      : { cycles: 0, meanIc: 0, stdIc: 0, icir: 0, positiveRatePct: 0 };
    factorMap.set(key, stats);
    if (stats.cycles > maxAvailableCycles) maxAvailableCycles = stats.cycles;

    const icNorm = clamp(stats.meanIc / 0.18, -1, 1);
    const icirNorm = clamp(stats.icir / 1.5, -1, 1);
    factorSignals[key] = round3(clamp(icNorm * 0.65 + icirNorm * 0.35, -1, 1));
  }

  if (maxAvailableCycles < minCycles) {
    return {
      weights: baseline,
      baselineWeights: { ...baseline },
      deltas: zeroDeltas,
      applied: false,
      reason: `有效前瞻截面 ${maxAvailableCycles}/${minCycles}，维持基准权重防小样本噪声。`,
      factorSignals,
    };
  }

  const meanSignal = mean(RANK_IC_FACTOR_KEYS.map((k) => factorSignals[k]));
  const shrinkage = clamp(maxAvailableCycles / 20, 0.5, 1.0);
  const rawTargets: Record<RankIcFactorKey, number> = { ...baseline };

  for (const key of RANK_IC_FACTOR_KEYS) {
    const sig = factorSignals[key];
    // 兼顾绝对正负方向（60%）与六维内部相对优劣（40%），避免全体温和正 IC 或负 IC 时权重停滞
    const effectiveSig = clamp(sig * 0.6 + (sig - meanSignal) * 0.4, -1, 1);
    const delta = clamp(effectiveSig * maxDelta * shrinkage, -maxDelta, maxDelta);
    rawTargets[key] = clamp(baseline[key] + delta, minWeight, maxWeight);
  }

  const weights = normalizeBoundedIntegerWeights(rawTargets, minWeight, maxWeight, baseline);
  const deltas: Record<RankIcFactorKey, number> = {
    trend: weights.trend - baseline.trend,
    breakout: weights.breakout - baseline.breakout,
    oiFlow: weights.oiFlow - baseline.oiFlow,
    takerFlow: weights.takerFlow - baseline.takerFlow,
    funding: weights.funding - baseline.funding,
    alphaPosition: weights.alphaPosition - baseline.alphaPosition,
  };

  const shifted = RANK_IC_FACTOR_KEYS.filter((k) => deltas[k] !== 0)
    .map((k) => `${RANK_IC_METRIC_LABELS[k]}${deltas[k] > 0 ? '+' : ''}${deltas[k]}`)
    .join(' / ');

  return {
    weights,
    baselineWeights: { ...baseline },
    deltas,
    applied: true,
    reason: shifted
      ? `基于 ${maxAvailableCycles} 个全市场前瞻截面 Rank-IC 完成去偏权重校准（${shifted}）。`
      : `基于 ${maxAvailableCycles} 个全市场前瞻截面评估，各因子信号均衡，权重维持基准。`,
    factorSignals,
  };
}
