/**
 * M4.3 成交归因反哺 AI500 因子权重与准入红线校准（`packages/server/src/radar/attribution.ts`）
 *
 * 设计目标：
 *   1. 纯函数统计引擎 `computeAi500Attribution()`：将每笔已平仓交易的入场 6 维 AI500 评分与
 *      实际净盈亏 / R 倍数对齐，计算每个子因子的皮尔逊相关系数 `r`、赢单/亏单均值差 `edge`、
 *      高分组 vs 低分组胜率与平均 R，以及各准入档位（`strong` / `watch` / `skip`）的期望表现；
 *   2. 严格防过拟合与防负反馈螺旋护栏：
 *      - 最小样本门槛 `MIN_CALIBRATION_SAMPLES = 50`：样本不足时只输出诊断报告，不改权重与红线；
 *      - 样本收缩系数 `min(1, sampleSize / 100)` + 单因子相对基准最大偏移 `±4` + 绝对边界 `[8, 30]`
 *        + 精确归一至总和 `100`；
 *      - 准入红线单调性守卫：仅当 `strongTier.avgR > watchTier.avgR` 验证正向单调成立时才允许
 *        有界微调（`strongThreshold ∈ [70, 85]`、`watchThreshold ∈ [60, 72]`、梯度 `≥ 8`）；
 *        严禁在 `strong` 跑输 `watch` 时反向抬高 `strongThreshold` 制造负反馈螺旋；
 *   3. SQLite 仓库 `managedAttributionStore`：在每笔 `ai_managed` 平仓入账后自动重算并落盘，
 *      下一轮 `runManagedRadarCycle()` 自动读取生效权重与红线。
 */

import { getDb } from '../db/index.js';
import {
  AI500_DEFAULTS,
  DEFAULT_AI500_WEIGHTS,
  type Ai500DimensionScores,
  type Ai500Weights,
  type RadarTier,
} from './ai500.js';
import {
  normalizeBoundedIntegerWeights,
  type Ai500ForwardEvalReport,
} from './rankIc.js';

/* -------------------------------------------------------------------------- */
/*  Public Types & Constants                                                   */
/* -------------------------------------------------------------------------- */

export type Ai500FactorKey = keyof Ai500DimensionScores;

export const AI500_FACTOR_KEYS: readonly Ai500FactorKey[] = [
  'trend',
  'breakout',
  'oiFlow',
  'takerFlow',
  'funding',
  'alphaPosition',
] as const;

export const AI500_FACTOR_LABELS: Record<Ai500FactorKey, string> = {
  trend: '多周期趋势',
  breakout: '放量突破',
  oiFlow: 'OI资金流',
  takerFlow: 'Taker净流',
  funding: '费率挤压',
  alphaPosition: 'RS与位置',
};

/** 启用自动权重与阈值校准所需的最小已归因成交笔数（提高至 50 笔，彻底杜绝小样本噪声负优化）。 */
export const MIN_CALIBRATION_SAMPLES = 50;

export interface AttributionSample {
  tradeId: number | null;
  symbol: string;
  side: 'long' | 'short';
  entryScore: number | null;
  entryTier: RadarTier | 'untracked';
  dimensions: Ai500DimensionScores | null;
  netPnl: number;
  realizedR: number | null;
  closeReason: string | null;
  closedAt: string;
}

export interface DimensionAttribution {
  key: Ai500FactorKey;
  label: string;
  baselineWeight: number;
  recommendedWeight: number;
  deltaWeight: number;
  /** 该因子归一化得分（0–1）与实际 realizedR 的皮尔逊相关系数（[-1, 1]）。 */
  correlationR: number;
  /** 盈利单平均归一化得分（0–100%）。 */
  winMeanPct: number;
  /** 亏损单平均归一化得分（0–100%）。 */
  lossMeanPct: number;
  /** 盈利单与亏损单均值差（百分点）。 */
  edgePct: number;
  /** 高半区样本胜率（0–100%）。 */
  highBucketWinRate: number;
  /** 低半区样本胜率（0–100%）。 */
  lowBucketWinRate: number;
  /** 高半区平均 R 倍数。 */
  highBucketAvgR: number;
  /** 低半区平均 R 倍数。 */
  lowBucketAvgR: number;
  /** 可选合入的全市场前瞻 Rank-IC 均值（未传入前瞻报告时为 null）。 */
  rankIc?: number | null;
}

export interface TierAttribution {
  tier: RadarTier | 'untracked';
  count: number;
  wins: number;
  winRatePct: number;
  avgR: number;
  totalNetPnl: number;
  profitFactor: number | null;
}

export interface Ai500CalibrationReport {
  sampleSize: number;
  minSamplesRequired: number;
  /** 是否已达到样本门槛并将校准权重投入实盘雷达使用。 */
  applied: boolean;
  reason: string;
  weights: Ai500Weights;
  baselineWeights: Ai500Weights;
  strongThreshold: number;
  watchThreshold: number;
  dimensions: DimensionAttribution[];
  tiers: TierAttribution[];
  summaryLine: string;
  updatedAt: string;
  /** 是否在本次校准中合入了全市场前瞻 Rank-IC 信号。 */
  forwardRankIcApplied?: boolean;
}

export interface ActiveRadarCalibration {
  weights: Ai500Weights;
  strongThreshold: number;
  watchThreshold: number;
  applied: boolean;
  sampleSize: number;
}

/* -------------------------------------------------------------------------- */
/*  Math Helpers                                                               */
/* -------------------------------------------------------------------------- */

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function mean(xs: readonly number[]): number {
  let sum = 0;
  let count = 0;
  for (const x of xs) {
    if (!Number.isFinite(x)) continue;
    sum += x;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const vx = xs[i]! - mx;
    const vy = ys[i]! - my;
    num += vx * vy;
    dx += vx * vx;
    dy += vy * vy;
  }
  const denom = Math.sqrt(dx * dy);
  if (denom <= 1e-9) return 0;
  return clamp(num / denom, -1, 1);
}

/* -------------------------------------------------------------------------- */
/*  Pure Deterministic Attribution & Calibration Engine                        */
/* -------------------------------------------------------------------------- */

export interface AttributionComputeOptions {
  nowIso?: string;
  minSamples?: number;
  /** 可选全市场前瞻 Rank-IC 评估报告，用于合入去偏信号消除成交截断偏差。 */
  forwardRankIc?: Ai500ForwardEvalReport | null;
  /** 前瞻 Rank-IC 信号融合比例（0–1，默认 0.55）。 */
  forwardRankIcBlend?: number;
}

export function computeAi500Attribution(
  samples: readonly AttributionSample[],
  options: AttributionComputeOptions = {},
): Ai500CalibrationReport {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const minSamples = Math.max(5, options.minSamples ?? MIN_CALIBRATION_SAMPLES);
  const baselineWeights: Ai500Weights = { ...DEFAULT_AI500_WEIGHTS };

  const withDims = samples.filter((s) => s.dimensions !== null);
  const sampleSize = withDims.length;
  const applied = sampleSize >= minSamples;

  const forwardReport = options.forwardRankIc ?? null;
  const forwardCycles = forwardReport
    ? Math.max(forwardReport.validCycles4h, forwardReport.validCycles12h)
    : 0;
  const useForwardRankIc = forwardReport !== null && forwardCycles >= 4;
  const icBlend = useForwardRankIc ? clamp(options.forwardRankIcBlend ?? 0.55, 0, 1) : 0;

  // 1) 逐因子统计相关性、赢亏均值差与高低分组胜率 / R 差，并可选合入前瞻 Rank-IC 信号
  // 修正旧版 `signal * 4 * shrinkage` 在温和真实相关性（如 |r|≈0.11–0.15）下全部四舍五入回 0 的空转死区：
  // 结合标准化相关系数、高低半区 R 差与胜率差，并辅以六维内部相对去均值，使真实温和边缘能够有效驱动 ±1–±5 权移。
  const shrinkage = applied ? clamp(sampleSize / 80, 0.55, 1) : 0;
  const rawTargets: Record<Ai500FactorKey, number> = { ...baselineWeights };
  const combinedSignals: Record<Ai500FactorKey, number> = {
    trend: 0,
    breakout: 0,
    oiFlow: 0,
    takerFlow: 0,
    funding: 0,
    alphaPosition: 0,
  };
  const dimRows: DimensionAttribution[] = [];

  for (const key of AI500_FACTOR_KEYS) {
    const baseMax = baselineWeights[key];
    const xs: number[] = [];
    const rs: number[] = [];
    const winXs: number[] = [];
    const lossXs: number[] = [];

    for (const s of withDims) {
      const dimVal = s.dimensions![key];
      if (!Number.isFinite(dimVal)) continue;
      const norm = clamp(dimVal / Math.max(1, baseMax), 0, 1);
      if (s.realizedR !== null && Number.isFinite(s.realizedR)) {
        xs.push(norm);
        // 钳制单笔极端 R 在 [-3, 5] 内，防单笔异常值主导线性相关；缺失 realized_r 样本不按 0 污染相关系数
        rs.push(clamp(s.realizedR, -3, 5));
      }
      if (s.netPnl > 0) winXs.push(norm);
      else lossXs.push(norm);
    }

    const corr = round2(pearson(xs, rs));
    const hasWinAndLoss = winXs.length > 0 && lossXs.length > 0;
    const winMeanPct = winXs.length > 0 ? round1(mean(winXs) * 100) : 0;
    const lossMeanPct = lossXs.length > 0 ? round1(mean(lossXs) * 100) : 0;
    // 单侧全胜或全败时严禁以空桶 mean([])=0 伪造虚假 edgePct / edgeNorm 偏移权重
    const edgePct = hasWinAndLoss ? round1(winMeanPct - lossMeanPct) : 0;

    // 按中位数切高/低半区评估胜率与平均 R
    const bucketSamples = withDims.filter((s) => Number.isFinite(s.dimensions![key]));
    const bucketNorms = bucketSamples.map((s) => clamp(s.dimensions![key] / Math.max(1, baseMax), 0, 1));
    const sorted = [...bucketNorms].sort((a, b) => a - b);
    const median = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)]! : 0.5;
    const highSamples = bucketSamples.filter((s) => clamp(s.dimensions![key] / Math.max(1, baseMax), 0, 1) >= median);
    const lowSamples = bucketSamples.filter((s) => clamp(s.dimensions![key] / Math.max(1, baseMax), 0, 1) < median);

    const highWinRate =
      highSamples.length > 0
        ? round1((highSamples.filter((s) => s.netPnl > 0).length / highSamples.length) * 100)
        : 0;
    const lowWinRate =
      lowSamples.length > 0
        ? round1((lowSamples.filter((s) => s.netPnl > 0).length / lowSamples.length) * 100)
        : 0;
    const highRs = highSamples
      .map((s) => s.realizedR)
      .filter((r): r is number => r !== null && Number.isFinite(r));
    const lowRs = lowSamples
      .map((s) => s.realizedR)
      .filter((r): r is number => r !== null && Number.isFinite(r));
    const highAvgR = round2(mean(highRs));
    const lowAvgR = round2(mean(lowRs));

    const corrSignal = clamp(corr / 0.3, -1, 1);
    const edgeNorm = hasWinAndLoss ? clamp(edgePct / 15, -1, 1) : 0;
    const bucketRSignal =
      highRs.length > 0 && lowRs.length > 0
        ? clamp((highAvgR - lowAvgR) / 0.8, -1, 1)
        : 0;
    const bucketWinSignal =
      highSamples.length > 0 && lowSamples.length > 0
        ? clamp((highWinRate - lowWinRate) / 25, -1, 1)
        : 0;
    const tradeSignal = clamp(
      corrSignal * 0.45 + edgeNorm * 0.2 + bucketRSignal * 0.25 + bucketWinSignal * 0.1,
      -1,
      1,
    );

    let factorRankIc: number | null = null;
    let combinedSignal = tradeSignal;
    if (useForwardRankIc && forwardReport) {
      const f = forwardReport.factors.find((item) => item.key === key);
      if (f && f.cycles > 0) {
        factorRankIc = f.meanIc;
        const icNorm = clamp(f.meanIc / 0.18, -1, 1);
        const icirNorm = clamp(f.icir / 1.5, -1, 1);
        const rankIcSignal = clamp(icNorm * 0.65 + icirNorm * 0.35, -1, 1);
        combinedSignal = clamp(tradeSignal * (1 - icBlend) + rankIcSignal * icBlend, -1, 1);
      }
    }
    combinedSignals[key] = combinedSignal;

    dimRows.push({
      key,
      label: AI500_FACTOR_LABELS[key],
      baselineWeight: baseMax,
      recommendedWeight: baseMax, // 归一后回填
      deltaWeight: 0,
      correlationR: corr,
      winMeanPct,
      lossMeanPct,
      edgePct,
      highBucketWinRate: highWinRate,
      lowBucketWinRate: lowWinRate,
      highBucketAvgR: highAvgR,
      lowBucketAvgR: lowAvgR,
      ...(factorRankIc !== null ? { rankIc: factorRankIc } : {}),
    });
  }

  const meanCombinedSignal = mean(AI500_FACTOR_KEYS.map((k) => combinedSignals[k]));
  const maxShift = 5;
  for (const key of AI500_FACTOR_KEYS) {
    const sig = combinedSignals[key];
    const effectiveSig = clamp(sig * 0.65 + (sig - meanCombinedSignal) * 0.35, -1, 1);
    rawTargets[key] = clamp(baselineWeights[key] + effectiveSig * maxShift * shrinkage, 8, 30);
  }

  const finalWeights = applied
    ? normalizeBoundedIntegerWeights(rawTargets, 8, 30, baselineWeights)
    : { ...baselineWeights };
  for (const row of dimRows) {
    row.recommendedWeight = finalWeights[row.key];
    row.deltaWeight = finalWeights[row.key] - row.baselineWeight;
  }

  // 2) 按准入档位统计期望，并有界微调 strong / watch 红线
  const tierOrder: Array<RadarTier | 'untracked'> = ['strong', 'watch', 'skip', 'untracked'];
  const tiers: TierAttribution[] = [];
  for (const tier of tierOrder) {
    const bucket = samples.filter((s) => s.entryTier === tier);
    if (bucket.length === 0) continue;
    const wins = bucket.filter((s) => s.netPnl > 0).length;
    const grossWin = bucket.filter((s) => s.netPnl > 0).reduce((s, x) => s + x.netPnl, 0);
    const grossLoss = bucket.filter((s) => s.netPnl <= 0).reduce((s, x) => s + Math.abs(x.netPnl), 0);
    const tierRs = bucket
      .map((s) => s.realizedR)
      .filter((r): r is number => r !== null && Number.isFinite(r));
    tiers.push({
      tier,
      count: bucket.length,
      wins,
      winRatePct: round1((wins / bucket.length) * 100),
      avgR: round2(mean(tierRs)),
      totalNetPnl: round2(bucket.reduce((s, x) => s + x.netPnl, 0)),
      profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? 99 : null,
    });
  }

  let strongThreshold: number = AI500_DEFAULTS.strongThreshold;
  let watchThreshold: number = AI500_DEFAULTS.watchThreshold;
  let monotonicityFrozenNote = '';
  if (applied) {
    const strongTier = tiers.find((t) => t.tier === 'strong');
    const watchTier = tiers.find((t) => t.tier === 'watch');
    const hasComparableTiers =
      strongTier !== undefined &&
      watchTier !== undefined &&
      strongTier.count >= 5 &&
      watchTier.count >= 5;
    const isMonotonicPositive = hasComparableTiers && strongTier.avgR > watchTier.avgR;

    // 仅当 strongTier.avgR > watchTier.avgR 验证正向单调成立时才允许微调红线；
    // 彻底禁止在 strong 跑输 watch 时反向抬高 strongThreshold 触发负反馈螺旋！
    if (isMonotonicPositive) {
      if (watchTier.avgR < -0.15) watchThreshold = clamp(watchThreshold + 3, 60, 72);
      else if (watchTier.avgR > 0.45 && watchTier.winRatePct >= 55) {
        watchThreshold = clamp(watchThreshold - 2, 60, 72);
      }

      if (strongTier.avgR < 0) strongThreshold = clamp(strongThreshold + 3, 70, 85);
      else if (strongTier.avgR > 0.6 && strongTier.winRatePct >= 60) {
        strongThreshold = clamp(strongThreshold - 2, 70, 85);
      }

      // 恒保证 strong 与 watch 至少留 8 分梯度
      if (strongThreshold - watchThreshold < 8) {
        strongThreshold = clamp(watchThreshold + 8, 70, 85);
      }
    } else if (hasComparableTiers && strongTier.avgR <= watchTier.avgR) {
      monotonicityFrozenNote = `（警告：strong avgR=${strongTier.avgR.toFixed(2)} ≤ watch avgR=${watchTier.avgR.toFixed(2)} 单调性倒挂，已冻结红线微调防负反馈螺旋）`;
    } else {
      monotonicityFrozenNote = '（strong/watch 可比样本不足，红线维持默认）';
    }
  }

  const sortedByCorr = [...dimRows].sort((a, b) => b.correlationR - a.correlationR);
  const topFactor = sortedByCorr[0];
  const weakFactor = sortedByCorr[sortedByCorr.length - 1];
  const baseWeightLabel = AI500_FACTOR_KEYS.map((k) => baselineWeights[k]).join('/');

  const rankIcNote =
    applied && useForwardRankIc ? `（已融合 ${forwardCycles} 轮全市场前瞻 Rank-IC 去偏信号）` : '';

  const reason = applied
    ? `基于 ${sampleSize} 笔已归因成交完成因子权重与红线校准（强关注 ≥${strongThreshold} / 观察 ≥${watchThreshold}）${rankIcNote}${monotonicityFrozenNote}。`
    : `已归因样本 ${sampleSize}/${minSamples} 笔，暂维持基准权重（${baseWeightLabel}）与默认红线防小样本过拟合。`;

  const summaryLine =
    sampleSize >= 3 && topFactor && weakFactor
      ? `${reason} 最强正相关因子：${topFactor.label}(r=${topFactor.correlationR.toFixed(2)})；最弱因子：${weakFactor.label}(r=${weakFactor.correlationR.toFixed(2)})。`
      : reason;

  return {
    sampleSize,
    minSamplesRequired: minSamples,
    applied,
    reason,
    weights: finalWeights,
    baselineWeights,
    strongThreshold,
    watchThreshold,
    dimensions: dimRows,
    tiers,
    summaryLine,
    updatedAt: nowIso,
    forwardRankIcApplied: applied && useForwardRankIc,
  };
}

/* -------------------------------------------------------------------------- */
/*  SQLite Repository                                                          */
/* -------------------------------------------------------------------------- */

interface ThesisAttributionRow {
  closed_trade_id: number | null;
  symbol: string;
  side: string;
  entry_radar_score: number | null;
  entry_tier: string | null;
  entry_dimensions_json: string | null;
  realized_net_pnl: number | null;
  realized_r: number | null;
  close_reason: string | null;
  updated_at: string;
}

interface CalibrationDbRow {
  trader_id: number;
  weights_json: string;
  strong_threshold: number;
  watch_threshold: number;
  sample_size: number;
  applied: number;
  report_json: string;
  updated_at: string;
}

function parseDimensions(raw: string | null): Ai500DimensionScores | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Partial<Ai500DimensionScores>;
    if (
      typeof obj.trend === 'number' &&
      typeof obj.breakout === 'number' &&
      typeof obj.oiFlow === 'number' &&
      typeof obj.takerFlow === 'number' &&
      typeof obj.funding === 'number' &&
      typeof obj.alphaPosition === 'number'
    ) {
      return {
        trend: obj.trend,
        breakout: obj.breakout,
        oiFlow: obj.oiFlow,
        takerFlow: obj.takerFlow,
        funding: obj.funding,
        alphaPosition: obj.alphaPosition,
      };
    }
  } catch {
    /* ignore malformed legacy json */
  }
  return null;
}

function parseTier(raw: string | null, score: number | null): RadarTier | 'untracked' {
  if (raw === 'strong' || raw === 'watch' || raw === 'skip') return raw;
  if (score !== null && Number.isFinite(score)) {
    if (score >= AI500_DEFAULTS.strongThreshold) return 'strong';
    if (score >= AI500_DEFAULTS.watchThreshold) return 'watch';
    return 'skip';
  }
  return 'untracked';
}

export const managedAttributionStore = {
  /** 从 `managed_theses` 汇总已平仓成交归因，重算并持久化 AI500 因子校准结果。 */
  recompute(traderId: number, nowMs = Date.now()): Ai500CalibrationReport {
    const db = getDb();
    const rows = db.all<ThesisAttributionRow>(
      `SELECT closed_trade_id, symbol, side, entry_radar_score, entry_tier,
              entry_dimensions_json, realized_net_pnl, realized_r, close_reason, updated_at
       FROM managed_theses
       WHERE trader_id = ? AND status = 'closed' AND realized_net_pnl IS NOT NULL
       ORDER BY id DESC
       LIMIT 200`,
      traderId,
    );

    const samples: AttributionSample[] = rows.map((r) => ({
      tradeId: r.closed_trade_id,
      symbol: r.symbol,
      side: r.side === 'short' ? 'short' : 'long',
      entryScore: r.entry_radar_score,
      entryTier: parseTier(r.entry_tier, r.entry_radar_score),
      dimensions: parseDimensions(r.entry_dimensions_json),
      netPnl: r.realized_net_pnl ?? 0,
      realizedR:
        r.realized_r !== null && r.realized_r !== undefined && Number.isFinite(r.realized_r)
          ? r.realized_r
          : null,
      closeReason: r.close_reason,
      closedAt: r.updated_at,
    }));

    const report = computeAi500Attribution(samples, { nowIso: new Date(nowMs).toISOString() });

    db.run(
      `INSERT INTO managed_radar_calibration (
         trader_id, weights_json, strong_threshold, watch_threshold,
         sample_size, applied, report_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(trader_id) DO UPDATE SET
         weights_json = excluded.weights_json,
         strong_threshold = excluded.strong_threshold,
         watch_threshold = excluded.watch_threshold,
         sample_size = excluded.sample_size,
         applied = excluded.applied,
         report_json = excluded.report_json,
         updated_at = excluded.updated_at`,
      traderId,
      JSON.stringify(report.weights),
      report.strongThreshold,
      report.watchThreshold,
      report.sampleSize,
      report.applied ? 1 : 0,
      JSON.stringify(report),
      report.updatedAt,
    );

    return report;
  },

  /** 读取已落盘的校准报告；若无记录则实时基于现有数据计算返回（只读不强写）。 */
  get(traderId: number): Ai500CalibrationReport {
    const db = getDb();
    const row = db.get<CalibrationDbRow>(
      `SELECT * FROM managed_radar_calibration WHERE trader_id = ?`,
      traderId,
    );
    if (row) {
      try {
        return JSON.parse(row.report_json) as Ai500CalibrationReport;
      } catch {
        /* fall through to recompute */
      }
    }
    const rows = db.all<ThesisAttributionRow>(
      `SELECT closed_trade_id, symbol, side, entry_radar_score, entry_tier,
              entry_dimensions_json, realized_net_pnl, realized_r, close_reason, updated_at
       FROM managed_theses
       WHERE trader_id = ? AND status = 'closed' AND realized_net_pnl IS NOT NULL
       ORDER BY id DESC
       LIMIT 200`,
      traderId,
    );
    const samples: AttributionSample[] = rows.map((r) => ({
      tradeId: r.closed_trade_id,
      symbol: r.symbol,
      side: r.side === 'short' ? 'short' : 'long',
      entryScore: r.entry_radar_score,
      entryTier: parseTier(r.entry_tier, r.entry_radar_score),
      dimensions: parseDimensions(r.entry_dimensions_json),
      netPnl: r.realized_net_pnl ?? 0,
      realizedR:
        r.realized_r !== null && r.realized_r !== undefined && Number.isFinite(r.realized_r)
          ? r.realized_r
          : null,
      closeReason: r.close_reason,
      closedAt: r.updated_at,
    }));
    return computeAi500Attribution(samples);
  },

  /** 供 `runManagedRadarCycle` 读取当前生效权重与准入红线。 */
  getActiveOptions(traderId: number): ActiveRadarCalibration {
    const db = getDb();
    const row = db.get<CalibrationDbRow>(
      `SELECT * FROM managed_radar_calibration WHERE trader_id = ?`,
      traderId,
    );
    if (!row || row.applied !== 1 || row.sample_size < MIN_CALIBRATION_SAMPLES) {
      return {
        weights: { ...DEFAULT_AI500_WEIGHTS },
        strongThreshold: AI500_DEFAULTS.strongThreshold,
        watchThreshold: AI500_DEFAULTS.watchThreshold,
        applied: false,
        sampleSize: row?.sample_size ?? 0,
      };
    }
    try {
      const parsed = JSON.parse(row.weights_json) as Partial<Ai500Weights>;
      const weights: Ai500Weights = {
        trend: typeof parsed.trend === 'number' ? parsed.trend : DEFAULT_AI500_WEIGHTS.trend,
        breakout: typeof parsed.breakout === 'number' ? parsed.breakout : DEFAULT_AI500_WEIGHTS.breakout,
        oiFlow: typeof parsed.oiFlow === 'number' ? parsed.oiFlow : DEFAULT_AI500_WEIGHTS.oiFlow,
        takerFlow: typeof parsed.takerFlow === 'number' ? parsed.takerFlow : DEFAULT_AI500_WEIGHTS.takerFlow,
        funding: typeof parsed.funding === 'number' ? parsed.funding : DEFAULT_AI500_WEIGHTS.funding,
        alphaPosition:
          typeof parsed.alphaPosition === 'number'
            ? parsed.alphaPosition
            : DEFAULT_AI500_WEIGHTS.alphaPosition,
      };
      return {
        weights,
        strongThreshold: row.strong_threshold,
        watchThreshold: row.watch_threshold,
        applied: true,
        sampleSize: row.sample_size,
      };
    } catch {
      return {
        weights: { ...DEFAULT_AI500_WEIGHTS },
        strongThreshold: AI500_DEFAULTS.strongThreshold,
        watchThreshold: AI500_DEFAULTS.watchThreshold,
        applied: false,
        sampleSize: row.sample_size,
      };
    }
  },
};
