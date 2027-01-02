/**
 * AutoQuant V5 组合风险引擎：Dual-Pod 分舱事前协方差控波 + 方向优先平滑回撤制动 + 危机反向 Beta 钳制
 * （`packages/server/src/v4/portfolioRisk.ts`）
 *
 * 1:1 严格对齐 V5 锁定蓝图（4Y-45 + 2Y-35 + U16 + 嵌套 WFO OOS 认证）：
 *   1. **Separated Dual-Pod Hierarchical Risk-Budgeting（`computeDualPodPortfolioRiskScaling`）**：
 *      - **方向舱（Trend 3.0）**：独立目标波动封顶 `0.40 × targetPortAnnVol`，缩放钳制于 `[0.35, 1.00]`（永不放大低信念震荡噪声）；
 *      - **市场中性舱（Carry 3.0 + CSMOM 5d + FlowAttn）**：因果对角逆波动率风险预算（`56% / 22% / 22%`），
 *        目标波动 `0.94 × targetPortAnnVol`，缩放钳制于 `[0.45, 2.80]`；
 *      - **组合级事前协方差上限**：合并两舱保留完整同币多空内部净额轧差，若 `exAntePortVol > 1.05 × target × ddPort` 则等比压缩；
 *   2. **方向优先非对称平滑回撤制动（Directional-First Smooth DD Brake）**：
 *      - 组合/方向/中性三路独立地板：`ddBrakeFloor`（0.50–0.55）、`ddBrakeDirFloor`（0.20–0.22）、`ddBrakeNeutFloor`（0.72–0.78），
 *        回撤期优先压低方向性 Beta 敞口并保住市场中性套利收息引擎；
 *   3. **合并后危机反向 Beta 钳制（Post-Merge Wrong-Way Crisis Beta Clamp）**：
 *      - 严格在 `portCap` 之后执行（绝不被中性舱反填！）：当近 72h Top-15 液体合约平均两两相关性 `corr72h > 0.72`
 *        且 `|retBTC72h| >= 4%` 且组合净 BTC Beta 站错方向（`> +0.12` 于暴跌 或 `< -0.12` 于暴涨）时，
 *        仅对方向舱乘以 `clamp(0.12 / |netBeta|, 0.25, 1.0)`；
 *   4. **100% 保留 V4.5 `computePortfolioRiskScaling` 与 `computeExAntePortfolioVol` 导出以向后兼容存量调用方。**
 */

import {
  normalizeSymbol,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  type Kline,
  type V4DrawdownBrakeState,
  type V4RegimeId,
} from '@aq/shared';

const BARS_PER_YEAR_4H = 6 * 365;
const MIN_EX_ANTE_VALID_BARS = 18;
const DEFAULT_FALLBACK_ANN_VOL = 0.25;
const MIN_EX_ANTE_ANN_VOL = 0.10;
const MIN_DIR_EX_ANTE_ANN_VOL = 0.06;
const MIN_NEUT_EX_ANTE_ANN_VOL = 0.08;

export const V5_CRISIS_CLAMP_DEFAULTS = {
  enabled: true,
  corrWindowBars: 18,      // 72h (18 × 4h bars)
  corrThreshold: 0.72,     // 跨截面相关性飙升阈值
  btcRetThreshold: 0.04,   // |72h BTC 对数收益| >= 4% 恐慌波动
  betaCap: 0.12,           // 反向净 BTC Beta 上限
  minDirMult: 0.25,        // 平滑下限，避免归零引发反手锯齿
} as const;

export interface ExAntePortfolioVolResult {
  /** 最终事前组合年化波动率估计（小数，如 0.35 表示 35%）。 */
  exAnteAnnVol: number;
  /** 近 20 日（120 根 4h）合成组合年化波动率；样本不足为 `null`。 */
  sigma20d: number | null;
  /** 近 5 日（30 根 4h）合成组合年化波动率；样本不足为 `null`。 */
  sigma5d: number | null;
  /** 20 日窗口内有效对齐的 4h 收益棒数。 */
  validBars20d: number;
  /** 组合对 BTCUSDT 的加权净 Beta（最近 120 根 4h；缺 BTC K 线或样本不足为 `null`）。 */
  netBetaToBtc: number | null;
}

export interface PortfolioRiskProfileInput {
  targetPortAnnVol: number;
  minVolScale: number;
  maxVolScale: number;
  ddBrakeStartPct: number;
  ddBrakeEndPct: number;
  ddBrakeFloor: number;
  maxTotalDrawdownPercent?: number;
}

export interface PortfolioRiskScalingInput {
  rawWeights: ReadonlyMap<string, number>;
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>;
  profile: PortfolioRiskProfileInput;
  equityUsd: number;
  prevHighWaterUsd: number;
  meanAbsTrendSignal: number;
  /** 熔断器是否已阻断新开仓（用于标注 `circuit_breaker` 制动状态）。 */
  circuitBreakerBlocked?: boolean;
}

export interface PortfolioRiskScalingResult {
  exAnteAnnVol: number;
  /** 事前组合年化波动率百分比（如 35.4 表示 35.4%）。 */
  realizedVolPct: number;
  /** 当前档位目标年化波动率百分比（如 40.0 表示 40.0%）。 */
  targetVolPct: number;
  volTargetScale: number;
  highWaterEquityUsd: number;
  /** 当前相对高水位的回撤百分比（%，非负）。 */
  currentDrawdownPct: number;
  ddBrakeScale: number;
  /** 最终风险缩放倍数：`volTargetScale * ddBrakeScale`。 */
  effectiveRiskScale: number;
  netBetaToBtc: number | null;
  regime: V4RegimeId;
  regimeLabel: string;
  postureSummary: string;
  drawdownBrakeState: V4DrawdownBrakeState;
  drawdownBrakeLabel: string;
  meanAbsTrendSignal: number;
}

export interface DualPodRiskProfileInput {
  targetPortAnnVol: number;
  ctaScale: number;
  carryScale?: number;
  csmomScale?: number;
  flowAttnScale?: number;
  dirVolCapShare?: number;
  dirMinScale?: number;
  dirMaxScale?: number;
  neutTargetMult?: number;
  neutMinScale?: number;
  neutMaxScale?: number;
  portVolCeilingMult?: number;
  neutBudgetShares?: {
    carry: number;
    csmom: number;
    flowAttn: number;
  };
  ddBrakeStartPct: number;
  ddBrakeEndPct: number;
  ddBrakeFloor: number;
  ddBrakeDirFloor?: number;
  ddBrakeNeutFloor?: number;
  maxTotalDrawdownPercent?: number;
}

export interface CrisisBetaClampConfig {
  enabled?: boolean;
  corrWindowBars?: number;
  corrThreshold?: number;
  btcRetThreshold?: number;
  betaCap?: number;
  minDirMult?: number;
}

export interface DualPodRiskScalingInput {
  trendWeights: ReadonlyMap<string, number>;
  carryWeights: ReadonlyMap<string, number>;
  csmomWeights?: ReadonlyMap<string, number>;
  flowAttnWeights?: ReadonlyMap<string, number>;
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>;
  /** 用于 72h 跨截面相关性计算的头部流动性标的列表（默认取前 15 个）。 */
  topLiquidSymbols?: readonly string[];
  profile: DualPodRiskProfileInput;
  equityUsd: number;
  prevHighWaterUsd: number;
  meanAbsTrendSignal: number;
  circuitBreakerBlocked?: boolean;
  crisisClamp?: CrisisBetaClampConfig;
}

export interface DualPodScaledSleeves {
  trend: Map<string, number>;
  carry: Map<string, number>;
  csmom: Map<string, number>;
  flowAttn: Map<string, number>;
}

export interface DualPodRiskScalingResult extends PortfolioRiskScalingResult {
  /** Dual-Pod 合并后的最终目标权重（含方向舱/中性舱独立控波、非对称回撤制动、组合上限与危机 Beta 钳制）。 */
  finalWeights: Map<string, number>;
  /** 逐引擎已缩放目标权重（四引擎逐币相加精确等于 `finalWeights`，供调仓器与 UI 精确归因）。 */
  scaledSleeves: DualPodScaledSleeves;
  /** 各子引擎相对原始权重的最终有效乘数。 */
  sleeveEffectiveScales: {
    trend: number;
    carry: number;
    csmom: number;
    flowAttn: number;
  };
  /** Dual-Pod 方向舱波动缩放系数（[0.35, 1.00] 或无方向权重时为 0）。 */
  dirVolScale: number;
  /** Dual-Pod 方向舱回撤制动系数。 */
  dirDdScale: number;
  /** Dual-Pod 市场中性舱波动缩放系数（[0.45, 2.80]）。 */
  neutVolScale: number;
  /** Dual-Pod 市场中性舱回撤制动系数。 */
  neutDdScale: number;
  /** 合并后组合事前协方差上限缩放系数（<= 1.0）。 */
  portCapScale: number;
  /** 合并前（`portCapScale` 前）组合事前年化波动率。 */
  preCapExAnteAnnVol: number;
  /** 方向舱事前年化波动率。 */
  dirExAnteAnnVol: number;
  /** 市场中性舱事前年化波动率。 */
  neutExAnteAnnVol: number;
  /** 危机反向 BTC Beta 钳制是否生效。 */
  crisisBetaClampActive: boolean;
  /** 危机反向 BTC Beta 钳制方向舱乘数（1.0 = 未触发，[0.25, 1.0]）。 */
  crisisBetaClampScale: number;
  /** 近 72h Top-15 液体合约平均两两相关性（样本不足为 `null`）。 */
  corr72h: number | null;
  /** 近 72h BTC 对数收益率（缺 BTC K 线为 `null`）。 */
  btcRet72h: number | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function stdOf(values: readonly number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  let sum = 0;
  let sum2 = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i]!;
    sum += v;
    sum2 += v * v;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sum2 / n - mean * mean));
}

function normalizeKlineMap(
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>,
): Map<string, readonly Kline[]> {
  const out = new Map<string, readonly Kline[]>();
  for (const [rawKey, bars] of klines4hBySym.entries()) {
    const sym = normalizeSymbol(rawKey);
    if (sym && bars && bars.length > 0) out.set(sym, bars);
  }
  return out;
}

function normalizeWeights(
  weights: ReadonlyMap<string, number> | undefined,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!weights) return out;
  for (const [rawSym, w] of weights.entries()) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-8) continue;
    const sym = normalizeSymbol(rawSym);
    if (!sym) continue;
    out.set(sym, (out.get(sym) ?? 0) + w);
  }
  return out;
}

const FOUR_HOURS_MS = 4 * 3_600_000;
const MAX_CONSECUTIVE_BAR_GAP_MS = FOUR_HOURS_MS * 1.5;

function buildAlignedLogReturnMap(
  bars: readonly Kline[],
  lookbackBars: number,
): Map<number, number> {
  const retByTs = new Map<number, number>();
  if (bars.length < 2) return retByTs;
  const startIdx = Math.max(1, bars.length - (lookbackBars + 4));
  for (let i = startIdx; i < bars.length; i += 1) {
    const prev = bars[i - 1]!;
    const cur = bars[i]!;
    const dt = cur.openTime - prev.openTime;
    if (dt <= 0 || dt > MAX_CONSECUTIVE_BAR_GAP_MS) continue;
    if (
      Number.isFinite(cur.close) &&
      Number.isFinite(prev.close) &&
      cur.close > 0 &&
      prev.close > 0
    ) {
      retByTs.set(cur.openTime, Math.log(cur.close / prev.close));
    }
  }
  return retByTs;
}

function computeSyntheticWindowSigma(
  activeWeights: ReadonlyArray<{ symbol: string; weight: number; bars: readonly Kline[] }>,
  windowBars: number,
  btcBars?: readonly Kline[],
): { sigma: number | null; validBars: number } {
  if (activeWeights.length === 0) return { sigma: null, validBars: 0 };

  // 选择严格因果 openTime 对齐轴：优先 BTCUSDT，否则选最新收盘且最长的活跃标的序列
  let refBars: readonly Kline[] | undefined =
    btcBars && btcBars.length >= Math.min(windowBars, MIN_EX_ANTE_VALID_BARS) + 1
      ? btcBars
      : undefined;
  if (!refBars) {
    let bestLastTs = -Infinity;
    let bestLen = 0;
    for (const item of activeWeights) {
      if (item.bars.length < 2) continue;
      const lastTs = item.bars[item.bars.length - 1]!.openTime;
      if (lastTs > bestLastTs || (lastTs === bestLastTs && item.bars.length > bestLen)) {
        bestLastTs = lastTs;
        bestLen = item.bars.length;
        refBars = item.bars;
      }
    }
  }
  if (!refBars || refBars.length < 2) {
    return { sigma: null, validBars: 0 };
  }

  const L = Math.min(windowBars, refBars.length - 1);
  const refTs: number[] = [];
  for (let i = refBars.length - L; i < refBars.length; i += 1) {
    refTs.push(refBars[i]!.openTime);
  }

  // 每个活跃标的按 openTime 精确索引对数收益（彻底消除 1-bar 缓存滞后导致的协方差错位失真）
  const perAssetRets = activeWeights.map((item) => ({
    weight: item.weight,
    retByTs: buildAlignedLogReturnMap(item.bars, windowBars),
  }));

  const returns: number[] = [];
  for (let idx = 0; idx < refTs.length; idx += 1) {
    const ts = refTs[idx]!;
    let rp = 0;
    let validTerms = 0;
    for (let i = 0; i < perAssetRets.length; i += 1) {
      const r = perAssetRets[i]!.retByTs.get(ts);
      if (r !== undefined && Number.isFinite(r)) {
        rp += perAssetRets[i]!.weight * r;
        validTerms += 1;
      }
    }
    if (validTerms > 0 && Number.isFinite(rp)) {
      returns.push(rp);
    }
  }
  if (returns.length < MIN_EX_ANTE_VALID_BARS) {
    return { sigma: null, validBars: returns.length };
  }
  return {
    sigma: stdOf(returns) * Math.sqrt(BARS_PER_YEAR_4H),
    validBars: returns.length,
  };
}

function computeNetBetaToBtc(
  activeWeights: ReadonlyArray<{ symbol: string; weight: number; bars: readonly Kline[] }>,
  btcBars: readonly Kline[] | undefined,
): number | null {
  if (!btcBars || btcBars.length < MIN_EX_ANTE_VALID_BARS + 1 || activeWeights.length === 0) {
    return null;
  }

  const btcRetByTs = buildAlignedLogReturnMap(btcBars, 120);
  if (btcRetByTs.size < MIN_EX_ANTE_VALID_BARS) {
    return null;
  }

  let totalBeta = 0;
  let computedAny = false;

  for (const item of activeWeights) {
    if (item.symbol === 'BTCUSDT') {
      totalBeta += item.weight;
      computedAny = true;
      continue;
    }
    if (item.bars.length < MIN_EX_ANTE_VALID_BARS + 1) continue;

    const symRetByTs = buildAlignedLogReturnMap(item.bars, 120);
    const rs: number[] = [];
    const rb: number[] = [];
    for (const [ts, rSym] of symRetByTs.entries()) {
      const rBtc = btcRetByTs.get(ts);
      if (rBtc !== undefined && Number.isFinite(rBtc) && Number.isFinite(rSym)) {
        rs.push(rSym);
        rb.push(rBtc);
      }
    }
    if (rs.length < MIN_EX_ANTE_VALID_BARS) continue;

    const m = rs.length;
    const meanS = rs.reduce((a, v) => a + v, 0) / m;
    const meanB = rb.reduce((a, v) => a + v, 0) / m;
    let cov = 0;
    let varB = 0;
    for (let i = 0; i < m; i += 1) {
      const ds = rs[i]! - meanS;
      const db = rb[i]! - meanB;
      cov += ds * db;
      varB += db * db;
    }
    if (varB > 1e-12) {
      totalBeta += item.weight * (cov / varB);
      computedAny = true;
    }
  }

  return computedAny && Number.isFinite(totalBeta) ? round3(totalBeta) : null;
}

function computeExAnteVolFromNormalizedMap(
  rawWeights: ReadonlyMap<string, number>,
  klineMap: ReadonlyMap<string, readonly Kline[]>,
  minAnnVol = MIN_EX_ANTE_ANN_VOL,
): ExAntePortfolioVolResult {
  const active: Array<{ symbol: string; weight: number; bars: readonly Kline[] }> = [];

  for (const [rawSym, w] of rawWeights.entries()) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-8) continue;
    const sym = normalizeSymbol(rawSym);
    if (!sym) continue;
    const bars = klineMap.get(sym);
    if (!bars || bars.length < 2) continue;
    active.push({ symbol: sym, weight: w, bars });
  }

  if (active.length === 0) {
    return {
      exAnteAnnVol: DEFAULT_FALLBACK_ANN_VOL,
      sigma20d: null,
      sigma5d: null,
      validBars20d: 0,
      netBetaToBtc: null,
    };
  }

  const btcBars = klineMap.get('BTCUSDT');
  const w20 = computeSyntheticWindowSigma(active, 120, btcBars);
  const w5 = computeSyntheticWindowSigma(active, 30, btcBars);

  let exAnteAnnVol: number;
  if (w20.sigma === null && w5.sigma === null) {
    exAnteAnnVol = DEFAULT_FALLBACK_ANN_VOL;
  } else {
    exAnteAnnVol = Math.max(w20.sigma ?? 0, 0.85 * (w5.sigma ?? 0), minAnnVol);
  }

  const netBetaToBtc = computeNetBetaToBtc(active, btcBars);

  return {
    exAnteAnnVol,
    sigma20d: w20.sigma,
    sigma5d: w5.sigma,
    validBars20d: w20.validBars,
    netBetaToBtc,
  };
}

/**
 * 计算事前协方差组合年化波动率与对 BTC 净 Beta（纯函数，零前视，复杂度 O(120 × M)）。
 */
export function computeExAntePortfolioVol(
  rawWeights: ReadonlyMap<string, number>,
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>,
  minAnnVol = MIN_EX_ANTE_ANN_VOL,
): ExAntePortfolioVolResult {
  const klineMap = normalizeKlineMap(klines4hBySym);
  return computeExAnteVolFromNormalizedMap(rawWeights, klineMap, minAnnVol);
}

/**
 * 严格因果的近 `windowBars` 根 4h K 线跨截面平均两两相关性（精确 O(N × win) 恒等式）：
 * `mean_{i != j} corr(r_i, r_j) = (Var(sum_i z_i) - N) / (N * (N - 1))`
 * 有效标的 < 4 或有效窗口 < 6 时返回 `null`。
 */
export function computeCrossSectionalCorrelation4h(
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>,
  symbols: readonly string[],
  windowBars: number = V5_CRISIS_CLAMP_DEFAULTS.corrWindowBars,
): number | null {
  const win = Math.max(6, Math.floor(windowBars));
  const klineMap = normalizeKlineMap(klines4hBySym);
  const normSyms: string[] = [];
  const seen = new Set<string>();
  for (const raw of symbols) {
    const s = normalizeSymbol(raw);
    if (s && !seen.has(s) && klineMap.has(s)) {
      seen.add(s);
      normSyms.push(s);
    }
  }
  if (normSyms.length < 4) return null;

  // 选取最长有效序列（优先 BTCUSDT）的最后 win 个 openTime 作为严格因果时间对齐轴
  let refBars = klineMap.get('BTCUSDT');
  if (!refBars || refBars.length < win + 1) {
    refBars = undefined;
    for (const s of normSyms) {
      const b = klineMap.get(s)!;
      if (!refBars || b.length > refBars.length) refBars = b;
    }
  }
  if (!refBars || refBars.length < 7) return null;

  const L = Math.min(win, refBars.length - 1);
  if (L < 6) return null;
  const refTs: number[] = [];
  for (let i = refBars.length - L; i < refBars.length; i += 1) {
    refTs.push(refBars[i]!.openTime);
  }

  const minValidCnt = Math.max(6, Math.floor(win * 0.75));
  const validZ: Float64Array[] = [];

  for (const sym of normSyms) {
    const bars = klineMap.get(sym)!;
    if (bars.length < minValidCnt + 1) continue;
    const retByTs = new Map<number, number>();
    const startIdx = Math.max(1, bars.length - (win + 4));
    for (let i = startIdx; i < bars.length; i += 1) {
      const c0 = bars[i - 1]!.close;
      const c1 = bars[i]!.close;
      if (Number.isFinite(c0) && Number.isFinite(c1) && c0 > 0 && c1 > 0) {
        retByTs.set(bars[i]!.openTime, Math.log(c1 / c0));
      }
    }

    const lr = new Float64Array(L).fill(NaN);
    let s = 0;
    let s2 = 0;
    let cnt = 0;
    for (let idx = 0; idx < L; idx += 1) {
      const r = retByTs.get(refTs[idx]!);
      if (r !== undefined && Number.isFinite(r)) {
        lr[idx] = r;
        s += r;
        s2 += r * r;
        cnt += 1;
      }
    }
    if (cnt < minValidCnt) continue;
    const mean = s / cnt;
    const sd = Math.sqrt(Math.max(0, s2 / cnt - mean * mean));
    if (sd < 1e-8) continue;

    const z = new Float64Array(L);
    for (let idx = 0; idx < L; idx += 1) {
      z[idx] = Number.isFinite(lr[idx]!) ? (lr[idx]! - mean) / sd : 0;
    }
    validZ.push(z);
  }

  const N = validZ.length;
  if (N < 4) return null;

  let sumS = 0;
  let sumS2 = 0;
  for (let idx = 0; idx < L; idx += 1) {
    let agg = 0;
    for (let i = 0; i < N; i += 1) agg += validZ[i]![idx]!;
    sumS += agg;
    sumS2 += agg * agg;
  }
  const meanAgg = sumS / L;
  const varAgg = Math.max(0, sumS2 / L - meanAgg * meanAgg);
  return round3(clamp((varAgg - N) / (N * (N - 1)), -1, 1));
}

/**
 * 计算 BTCUSDT 近 `windowBars` 根 4h K 线的对数收益率（如 `windowBars = 18` 即 72h 收益）。
 */
export function computeBtcLogReturn4h(
  btcBars: readonly Kline[] | null | undefined,
  windowBars: number = V5_CRISIS_CLAMP_DEFAULTS.corrWindowBars,
): number | null {
  const win = Math.max(1, Math.floor(windowBars));
  if (!btcBars || btcBars.length <= win) return null;
  const c1 = btcBars[btcBars.length - 1]!.close;
  const c0 = btcBars[btcBars.length - 1 - win]!.close;
  if (!Number.isFinite(c1) || !Number.isFinite(c0) || c1 <= 0 || c0 <= 0) return null;
  return Math.log(c1 / c0);
}

function evalLinearDrawdownBrake(
  currentDrawdownPct: number,
  startPct: number,
  endPct: number,
  floorScale: number,
): number {
  const safeFloor = clamp(Number.isFinite(floorScale) ? floorScale : 0.55, 0.1, 1.0);
  if (currentDrawdownPct <= startPct) return 1.0;
  const span = Math.max(1, endPct - startPct);
  const frac = Math.min(1, (currentDrawdownPct - startPct) / span);
  return 1 - frac * (1 - safeFloor);
}

function classifyDrawdownBrakeState(input: {
  currentDrawdownPct: number;
  startPct: number;
  ddBrakeScale: number;
  floorScale: number;
  circuitBreakerBlocked: boolean;
  maxTotalDrawdownPercent?: number;
}): { state: V4DrawdownBrakeState; label: string } {
  const cbHit =
    input.circuitBreakerBlocked ||
    (input.maxTotalDrawdownPercent !== undefined &&
      input.maxTotalDrawdownPercent > 0 &&
      input.currentDrawdownPct >= input.maxTotalDrawdownPercent);

  if (cbHit) {
    return { state: 'circuit_breaker', label: '熔断禁开' };
  }
  if (input.currentDrawdownPct <= input.startPct || input.ddBrakeScale >= 0.9999) {
    return { state: 'normal', label: '正常 100%' };
  }
  if (input.ddBrakeScale <= input.floorScale + (1 - input.floorScale) * 0.45) {
    return { state: 'defensive', label: `深度减速 ${Math.round(input.ddBrakeScale * 100)}%` };
  }
  return { state: 'caution', label: `平滑减速 ${Math.round(input.ddBrakeScale * 100)}%` };
}

/**
 * 计算 V5 Dual-Pod 分舱事前控波、方向优先非对称回撤制动与合并后危机反向 Beta 钳制（纯函数，100% 因果）。
 */
export function computeDualPodPortfolioRiskScaling(
  input: DualPodRiskScalingInput,
): DualPodRiskScalingResult {
  const { profile } = input;
  const klineMap = normalizeKlineMap(input.klines4hBySym);

  const trendNorm = normalizeWeights(input.trendWeights);
  const carryNorm = normalizeWeights(input.carryWeights);
  const csmomNorm = normalizeWeights(input.csmomWeights);
  const flowNorm = normalizeWeights(input.flowAttnWeights);

  const targetAnnVol =
    Number.isFinite(profile.targetPortAnnVol) && profile.targetPortAnnVol > 0
      ? profile.targetPortAnnVol
      : 0.40;
  const ctaScale =
    Number.isFinite(profile.ctaScale) && profile.ctaScale >= 0 ? profile.ctaScale : 0.60;
  const dirVolCapShare =
    profile.dirVolCapShare !== undefined && Number.isFinite(profile.dirVolCapShare) && profile.dirVolCapShare > 0
      ? profile.dirVolCapShare
      : 0.40;
  const dirMinScale =
    profile.dirMinScale !== undefined && Number.isFinite(profile.dirMinScale)
      ? profile.dirMinScale
      : 0.35;
  const dirMaxScale =
    profile.dirMaxScale !== undefined && Number.isFinite(profile.dirMaxScale)
      ? profile.dirMaxScale
      : 1.00;
  const neutTargetMult =
    profile.neutTargetMult !== undefined && Number.isFinite(profile.neutTargetMult) && profile.neutTargetMult > 0
      ? profile.neutTargetMult
      : 0.94;
  const neutMinScale =
    profile.neutMinScale !== undefined && Number.isFinite(profile.neutMinScale)
      ? profile.neutMinScale
      : 0.45;
  const neutMaxScale =
    profile.neutMaxScale !== undefined && Number.isFinite(profile.neutMaxScale)
      ? profile.neutMaxScale
      : 2.80;
  const portVolCeilingMult =
    profile.portVolCeilingMult !== undefined && Number.isFinite(profile.portVolCeilingMult) && profile.portVolCeilingMult > 0
      ? profile.portVolCeilingMult
      : 1.05;

  const budgets = {
    carry: profile.neutBudgetShares?.carry ?? 0.56,
    csmom: profile.neutBudgetShares?.csmom ?? 0.22,
    flowAttn: profile.neutBudgetShares?.flowAttn ?? 0.22,
  };

  // 1. 方向优先非对称平滑回撤制动
  const safeEq = Number.isFinite(input.equityUsd) && input.equityUsd > 0 ? input.equityUsd : 0;
  const safePrevHw =
    Number.isFinite(input.prevHighWaterUsd) && input.prevHighWaterUsd > 0
      ? input.prevHighWaterUsd
      : 0;
  const highWaterEquityUsd = Math.max(safePrevHw, safeEq);
  const currentDrawdownPct =
    highWaterEquityUsd > 0 && safeEq > 0
      ? Math.max(0, ((highWaterEquityUsd - safeEq) / highWaterEquityUsd) * 100)
      : 0;

  const startPct = Number.isFinite(profile.ddBrakeStartPct) ? profile.ddBrakeStartPct : 12;
  const endPct = Number.isFinite(profile.ddBrakeEndPct) ? profile.ddBrakeEndPct : 26;
  const portFloor = clamp(Number.isFinite(profile.ddBrakeFloor) ? profile.ddBrakeFloor : 0.55, 0.1, 1.0);
  const dirFloor = clamp(
    profile.ddBrakeDirFloor !== undefined && Number.isFinite(profile.ddBrakeDirFloor)
      ? profile.ddBrakeDirFloor
      : 0.22,
    0.1,
    1.0,
  );
  const neutFloor = clamp(
    profile.ddBrakeNeutFloor !== undefined && Number.isFinite(profile.ddBrakeNeutFloor)
      ? profile.ddBrakeNeutFloor
      : 0.78,
    0.1,
    1.0,
  );

  const portDdScale = evalLinearDrawdownBrake(currentDrawdownPct, startPct, endPct, portFloor);
  const dirDdScale = evalLinearDrawdownBrake(currentDrawdownPct, startPct, endPct, dirFloor);
  const neutDdScale = evalLinearDrawdownBrake(currentDrawdownPct, startPct, endPct, neutFloor);

  // 2. 方向舱（Directional Pod — Trend 3.0，独立控波封顶，绝不放大震荡低信念噪声）
  const dirVolCap = targetAnnVol * dirVolCapShare;
  const rawTrend = new Map<string, number>();
  if (ctaScale > 0) {
    for (const [s, w] of trendNorm.entries()) rawTrend.set(s, w * ctaScale);
  }
  const dirExAnteAnnVol = computeExAnteVolFromNormalizedMap(
    rawTrend,
    klineMap,
    MIN_DIR_EX_ANTE_ANN_VOL,
  ).exAnteAnnVol;
  const dirVolScale =
    rawTrend.size > 0 ? clamp(dirVolCap / dirExAnteAnnVol, dirMinScale, dirMaxScale) : 0;
  const dirW = new Map<string, number>();
  for (const [s, w] of rawTrend.entries()) {
    dirW.set(s, w * dirVolScale * dirDdScale);
  }

  // 3. 市场中性舱（Market-Neutral Pod — 3-Sleeve 因果对角逆波动率风险预算 56/22/22）
  const neutTargetVol = targetAnnVol * neutTargetMult;
  const neutSleeves: Array<{
    id: 'carry' | 'csmom' | 'flowAttn';
    w: Map<string, number>;
    budget: number;
  }> = [];

  if (carryNorm.size > 0 && (profile.carryScale ?? 1) > 0 && budgets.carry > 0) {
    neutSleeves.push({ id: 'carry', w: carryNorm, budget: budgets.carry });
  }
  if (csmomNorm.size > 0 && (profile.csmomScale ?? 1) > 0 && budgets.csmom > 0) {
    neutSleeves.push({ id: 'csmom', w: csmomNorm, budget: budgets.csmom });
  }
  if (flowNorm.size > 0 && (profile.flowAttnScale ?? 1) > 0 && budgets.flowAttn > 0) {
    neutSleeves.push({ id: 'flowAttn', w: flowNorm, budget: budgets.flowAttn });
  }

  const innerScales = { carry: 0, csmom: 0, flowAttn: 0 };
  const preNeut = new Map<string, number>();
  let neutExAnteAnnVol = DEFAULT_FALLBACK_ANN_VOL;
  let neutVolScale = 1.0;

  if (neutSleeves.length > 0) {
    const bSum = neutSleeves.reduce((a, sl) => a + sl.budget, 0) || 1;
    for (const sl of neutSleeves) {
      const sv = computeExAnteVolFromNormalizedMap(
        sl.w,
        klineMap,
        MIN_NEUT_EX_ANTE_ANN_VOL,
      ).exAnteAnnVol;
      const sc = (sl.budget / bSum) * (neutTargetVol / sv);
      innerScales[sl.id] = sc;
      for (const [s, w] of sl.w.entries()) {
        preNeut.set(s, (preNeut.get(s) ?? 0) + w * sc);
      }
    }
    neutExAnteAnnVol = computeExAnteVolFromNormalizedMap(
      preNeut,
      klineMap,
      MIN_NEUT_EX_ANTE_ANN_VOL,
    ).exAnteAnnVol;
    neutVolScale = clamp(neutTargetVol / neutExAnteAnnVol, neutMinScale, neutMaxScale);
  }

  const neutW = new Map<string, number>();
  for (const [s, w] of preNeut.entries()) {
    neutW.set(s, w * neutVolScale * neutDdScale);
  }

  // 4. 组合级事前协方差上限（保留完整跨舱内部净额抵消）
  const combined = new Map<string, number>(neutW);
  for (const [s, w] of dirW.entries()) {
    combined.set(s, (combined.get(s) ?? 0) + w);
  }
  const preCapVolInfo = computeExAnteVolFromNormalizedMap(
    combined,
    klineMap,
    MIN_EX_ANTE_ANN_VOL,
  );
  const preCapExAnteAnnVol = preCapVolInfo.exAnteAnnVol;
  const effTarget = targetAnnVol * portDdScale;
  const portCapScale =
    preCapExAnteAnnVol > effTarget * portVolCeilingMult
      ? (effTarget * portVolCeilingMult) / preCapExAnteAnnVol
      : 1.0;

  // 5. 合并后危机反向 BTC Beta 钳制（严格位于 portCap 之后，中性舱绝不反填！）
  const ww = {
    enabled: input.crisisClamp?.enabled ?? V5_CRISIS_CLAMP_DEFAULTS.enabled,
    corrWindowBars: input.crisisClamp?.corrWindowBars ?? V5_CRISIS_CLAMP_DEFAULTS.corrWindowBars,
    corrThreshold: input.crisisClamp?.corrThreshold ?? V5_CRISIS_CLAMP_DEFAULTS.corrThreshold,
    btcRetThreshold: input.crisisClamp?.btcRetThreshold ?? V5_CRISIS_CLAMP_DEFAULTS.btcRetThreshold,
    betaCap: input.crisisClamp?.betaCap ?? V5_CRISIS_CLAMP_DEFAULTS.betaCap,
    minDirMult: input.crisisClamp?.minDirMult ?? V5_CRISIS_CLAMP_DEFAULTS.minDirMult,
  };

  const topSyms = (
    input.topLiquidSymbols && input.topLiquidSymbols.length > 0
      ? input.topLiquidSymbols
      : [...klineMap.keys()]
  ).slice(0, 15);
  const corr72h = computeCrossSectionalCorrelation4h(klineMap, topSyms, ww.corrWindowBars);
  const btcRet72h = computeBtcLogReturn4h(klineMap.get('BTCUSDT'), ww.corrWindowBars);

  let crisisBetaClampActive = false;
  let crisisBetaClampScale = 1.0;

  if (
    ww.enabled &&
    dirW.size > 0 &&
    corr72h !== null &&
    corr72h > ww.corrThreshold &&
    btcRet72h !== null &&
    Math.abs(btcRet72h) >= ww.btcRetThreshold
  ) {
    const scaledCombined = new Map<string, number>();
    for (const [s, w] of combined.entries()) scaledCombined.set(s, w * portCapScale);
    const preClampBeta = computeExAnteVolFromNormalizedMap(
      scaledCombined,
      klineMap,
      MIN_EX_ANTE_ANN_VOL,
    ).netBetaToBtc;

    const isWrongWay =
      preClampBeta !== null &&
      ((btcRet72h < -ww.btcRetThreshold && preClampBeta > ww.betaCap) ||
        (btcRet72h > ww.btcRetThreshold && preClampBeta < -ww.betaCap));
    if (isWrongWay && preClampBeta !== null) {
      crisisBetaClampScale = clamp(ww.betaCap / Math.abs(preClampBeta), ww.minDirMult, 1.0);
      crisisBetaClampActive = true;
    }
  }

  // 6. 构造逐引擎最终缩放权重（四引擎逐币求和精确等于 finalWeights）
  const trendMult = ctaScale * dirVolScale * dirDdScale * portCapScale * crisisBetaClampScale;
  const carryMult = innerScales.carry * neutVolScale * neutDdScale * portCapScale;
  const csmomMult = innerScales.csmom * neutVolScale * neutDdScale * portCapScale;
  const flowAttnMult = innerScales.flowAttn * neutVolScale * neutDdScale * portCapScale;

  const scaledTrend = new Map<string, number>();
  const scaledCarry = new Map<string, number>();
  const scaledCsmom = new Map<string, number>();
  const scaledFlowAttn = new Map<string, number>();
  const finalWeights = new Map<string, number>();

  const applySleeve = (
    src: ReadonlyMap<string, number>,
    mult: number,
    dest: Map<string, number>,
  ) => {
    if (!(mult > 0)) return;
    for (const [s, w] of src.entries()) {
      const scaled = w * mult;
      if (Math.abs(scaled) > 1e-10) {
        dest.set(s, scaled);
        finalWeights.set(s, (finalWeights.get(s) ?? 0) + scaled);
      }
    }
  };

  applySleeve(trendNorm, trendMult, scaledTrend);
  applySleeve(carryNorm, carryMult, scaledCarry);
  applySleeve(csmomNorm, csmomMult, scaledCsmom);
  applySleeve(flowNorm, flowAttnMult, scaledFlowAttn);

  for (const [s, w] of [...finalWeights.entries()]) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-10) finalWeights.delete(s);
  }

  const postVolInfo = computeExAnteVolFromNormalizedMap(
    finalWeights,
    klineMap,
    MIN_EX_ANTE_ANN_VOL,
  );
  const exAnteAnnVol = postVolInfo.exAnteAnnVol;
  const volTargetScale = neutVolScale * portCapScale;
  const effectiveRiskScale = volTargetScale * portDdScale;

  const ddBrakeMeta = classifyDrawdownBrakeState({
    currentDrawdownPct,
    startPct,
    ddBrakeScale: portDdScale,
    floorScale: portFloor,
    circuitBreakerBlocked: Boolean(input.circuitBreakerBlocked),
    maxTotalDrawdownPercent: profile.maxTotalDrawdownPercent,
  });

  const meanAbsTrendSignal =
    Number.isFinite(input.meanAbsTrendSignal) && input.meanAbsTrendSignal >= 0
      ? input.meanAbsTrendSignal
      : 0;

  let regime: V4RegimeId;
  let regimeLabel: string;
  let postureSummary: string;

  if (crisisBetaClampActive) {
    regime = 'defensive';
    regimeLabel = '危机防御';
    postureSummary =
      `72h 跨截面相关性 ${(corr72h! * 100).toFixed(0)}% 飙升且 BTC 剧烈反向波动，` +
      `已触发危机反向 Beta 钳制（方向舱缩放 ${Math.round(crisisBetaClampScale * 100)}%，中性舱不受影响）`;
  } else if (portDdScale < 0.92 || preCapExAnteAnnVol > targetAnnVol * 1.25) {
    regime = 'defensive';
    regimeLabel = '高波防御';
    postureSummary =
      portDdScale < 0.92
        ? `当前回撤 ${currentDrawdownPct.toFixed(1)}% 触发方向优先制动（方向 ${Math.round(dirDdScale * 100)}% / 中性 ${Math.round(neutDdScale * 100)}%），收紧方向敞口保中性收息`
        : `合并组合事前年化波动 ${(preCapExAnteAnnVol * 100).toFixed(0)}% 高于目标 ${(targetAnnVol * 100).toFixed(0)}%，组合上限自动压缩至 ${Math.round(portCapScale * 100)}%`;
  } else if (meanAbsTrendSignal >= 0.55) {
    regime = 'trending';
    regimeLabel = '强趋势驱动';
    postureSummary = '主流趋势共振且相关性温和，Dual-Pod 方向舱与三大中性引擎协同复利';
  } else if (meanAbsTrendSignal < 0.40) {
    regime = 'range_carry';
    regimeLabel = '震荡套利收息';
    postureSummary = '行情偏震荡，中性舱（Carry 56% / CSMOM 22% / 量价流突破 22%）主导稳健收息';
  } else {
    regime = 'balanced_growth';
    regimeLabel = '均衡复合增长';
    postureSummary = `量化组合四引擎（${PORTFOLIO_QUANT_ENGINE_VERSION}）Dual-Pod 分舱控波均衡协同，按目标波动稳步复利`;
  }

  return {
    finalWeights,
    scaledSleeves: {
      trend: scaledTrend,
      carry: scaledCarry,
      csmom: scaledCsmom,
      flowAttn: scaledFlowAttn,
    },
    sleeveEffectiveScales: {
      trend: round3(trendMult),
      carry: round3(carryMult),
      csmom: round3(csmomMult),
      flowAttn: round3(flowAttnMult),
    },
    exAnteAnnVol,
    preCapExAnteAnnVol,
    dirExAnteAnnVol,
    neutExAnteAnnVol,
    realizedVolPct: round1(exAnteAnnVol * 100),
    targetVolPct: round1(targetAnnVol * 100),
    volTargetScale: round3(volTargetScale),
    dirVolScale: round3(dirVolScale),
    dirDdScale: round3(dirDdScale),
    neutVolScale: round3(neutVolScale),
    neutDdScale: round3(neutDdScale),
    portCapScale: round3(portCapScale),
    highWaterEquityUsd,
    currentDrawdownPct: round1(currentDrawdownPct),
    ddBrakeScale: round3(portDdScale),
    effectiveRiskScale: round3(effectiveRiskScale),
    netBetaToBtc: postVolInfo.netBetaToBtc,
    crisisBetaClampActive,
    crisisBetaClampScale: round3(crisisBetaClampScale),
    corr72h,
    btcRet72h: btcRet72h !== null ? round3(btcRet72h) : null,
    regime,
    regimeLabel,
    postureSummary,
    drawdownBrakeState: ddBrakeMeta.state,
    drawdownBrakeLabel: ddBrakeMeta.label,
    meanAbsTrendSignal,
  };
}

/**
 * 计算 V4.5 组合事前控波缩放、平滑回撤制动系数与观察态市场姿态遥测（纯函数，保留向后兼容）。
 */
export function computePortfolioRiskScaling(
  input: PortfolioRiskScalingInput,
): PortfolioRiskScalingResult {
  const { rawWeights, klines4hBySym, profile } = input;
  const volInfo = computeExAntePortfolioVol(rawWeights, klines4hBySym);
  const exAnteAnnVol = volInfo.exAnteAnnVol;

  const targetAnnVol =
    Number.isFinite(profile.targetPortAnnVol) && profile.targetPortAnnVol > 0
      ? profile.targetPortAnnVol
      : 0.32;
  const minVolScale = Number.isFinite(profile.minVolScale) ? profile.minVolScale : 0.50;
  const maxVolScale = Number.isFinite(profile.maxVolScale) ? profile.maxVolScale : 1.55;
  const volTargetScale = clamp(targetAnnVol / exAnteAnnVol, minVolScale, maxVolScale);

  const safeEq = Number.isFinite(input.equityUsd) && input.equityUsd > 0 ? input.equityUsd : 0;
  const safePrevHw =
    Number.isFinite(input.prevHighWaterUsd) && input.prevHighWaterUsd > 0
      ? input.prevHighWaterUsd
      : 0;
  const highWaterEquityUsd = Math.max(safePrevHw, safeEq);
  const currentDrawdownPct =
    highWaterEquityUsd > 0 && safeEq > 0
      ? Math.max(0, ((highWaterEquityUsd - safeEq) / highWaterEquityUsd) * 100)
      : 0;

  const startPct = Number.isFinite(profile.ddBrakeStartPct) ? profile.ddBrakeStartPct : 12;
  const endPct = Number.isFinite(profile.ddBrakeEndPct) ? profile.ddBrakeEndPct : 26;
  const floorScale = clamp(
    Number.isFinite(profile.ddBrakeFloor) ? profile.ddBrakeFloor : 0.55,
    0.1,
    1.0,
  );

  const ddBrakeScale = evalLinearDrawdownBrake(currentDrawdownPct, startPct, endPct, floorScale);
  const effectiveRiskScale = volTargetScale * ddBrakeScale;

  const ddBrakeMeta = classifyDrawdownBrakeState({
    currentDrawdownPct,
    startPct,
    ddBrakeScale,
    floorScale,
    circuitBreakerBlocked: Boolean(input.circuitBreakerBlocked),
    maxTotalDrawdownPercent: profile.maxTotalDrawdownPercent,
  });

  const meanAbsTrendSignal =
    Number.isFinite(input.meanAbsTrendSignal) && input.meanAbsTrendSignal >= 0
      ? input.meanAbsTrendSignal
      : 0;

  let regime: V4RegimeId;
  let regimeLabel: string;
  let postureSummary: string;

  if (ddBrakeScale < 0.92 || exAnteAnnVol > targetAnnVol * 1.25) {
    regime = 'defensive';
    regimeLabel = '高波防御';
    postureSummary =
      ddBrakeScale < 0.92
        ? `当前回撤 ${currentDrawdownPct.toFixed(1)}% 触发平滑制动（风险缩放 ${Math.round(ddBrakeScale * 100)}%），自动收紧组合敞口`
        : `组合事前年化波动 ${(exAnteAnnVol * 100).toFixed(0)}% 高于目标 ${(targetAnnVol * 100).toFixed(0)}%，自动降杠控波防守`;
  } else if (meanAbsTrendSignal >= 0.55) {
    regime = 'trending';
    regimeLabel = '强趋势驱动';
    postureSummary = '主流趋势方向一致且组合波动温和，三引擎顺势放大复利敞口';
  } else if (meanAbsTrendSignal < 0.40) {
    regime = 'range_carry';
    regimeLabel = '震荡套利收息';
    postureSummary = '行情偏震荡，组合自动侧重资金费套利收息与 5d 跨截面动量轮动';
  } else {
    regime = 'balanced_growth';
    regimeLabel = '均衡复合增长';
    postureSummary = '宏观趋势、资金费套利与跨截面动量三引擎均衡协同，按目标波动稳步复利';
  }

  return {
    exAnteAnnVol,
    realizedVolPct: round1(exAnteAnnVol * 100),
    targetVolPct: round1(targetAnnVol * 100),
    volTargetScale,
    highWaterEquityUsd,
    currentDrawdownPct: round1(currentDrawdownPct),
    ddBrakeScale,
    effectiveRiskScale,
    netBetaToBtc: volInfo.netBetaToBtc,
    regime,
    regimeLabel,
    postureSummary,
    drawdownBrakeState: ddBrakeMeta.state,
    drawdownBrakeLabel: ddBrakeMeta.label,
    meanAbsTrendSignal,
  };
}
