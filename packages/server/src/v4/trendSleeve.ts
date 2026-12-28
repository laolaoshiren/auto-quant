/**
 * AutoQuant V4.5 引擎 B：Trend 2.0 连续 Carver EWMAC + 多周期 Donchian 宏观趋势
 * （`packages/server/src/v4/trendSleeve.ts`）
 *
 * V4.5 实证升级要点（严格限定 Top 12 高流动主流合约，24h 刷新）：
 *   1. 用平滑连续信号替代 V4.0 离散 ±1 投票，彻底消除均线/中轴微幅穿越导致的锯齿换手磨损：
 *      - 3 档波动率归一化 Carver EWMAC（30/90、60/180、120/360 根 4h K 线，`tanh` 映射到 `[-1, +1]`）；
 *      - 4 档严格前序窗口连续 Donchian（60 / 120 / 240 / 360 根 4h K 线，线性位置钳制于 `[-1, +1]`）；
 *      - 合成信号 `0.5 * mean(f1,f2,f3) + 0.5 * mean(don60,don120,don240,don360) ∈ [-1, +1]`；
 *   2. 定仓严格采用 20 日实现波动率 `vol20d`（不取 `max(vol5d, vol20d)`，实证证明快波放大发生在突破起点会伤趋势夏普）；
 *   3. 导出 `meanAbsSignal` 供组合观察态市场姿态遥测（`portfolioRisk.ts`）直接读取，零额外计算。
 */

import type { Kline } from '@aq/shared';

import { computeRealizedVol20d4h } from './carrySleeve.js';

export const V4_TREND_TARGET_ANN_VOL = 0.35;
export const V4_TREND_MAX_SLEEVE_GROSS = 1.4;
export const V4_TREND_MIN_BARS_4H = 180;

const BARS_PER_YEAR_4H = 6 * 365;
const MIN_ANN_VOL = 0.25;
const MIN_BAR_VOL = 0.005;

export interface TrendSymbolInput {
  symbol: string;
  /** 已收盘 4h K 线（升序，至少 180 根；建议 ≥ 365 根以充分预热 60 日 EMA360 / Donchian360）。 */
  klines4h: readonly Kline[];
}

export interface TrendDiagnosticRow {
  symbol: string;
  /** 连续合成趋势信号 ∈ [-1, +1]。 */
  signal: number;
  /** 连续 EWMAC 与多周期 Donchian 分项明细（均在 [-1, +1]）。 */
  components: {
    f1: number;
    f2: number;
    f3: number;
    don60: number;
    don120: number;
    don240: number;
    don360: number;
  };
  /** 20 日年化实现波动率（小数，如 0.65 表示 65%）。 */
  annVol20d: number;
  /** 缩放后的引擎目标权重（正=多，负=空）。 */
  weight: number;
}

export interface TrendSleeveResult {
  weights: Map<string, number>;
  diagnostics: TrendDiagnosticRow[];
  eligibleCount: number;
  /** 有效主流标的趋势强度均值 `mean(|signal|)`，供观察态市场姿态分类器使用。 */
  meanAbsSignal: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** 确定性 EMA 终值计算（与回测脚本 1:1 同口径，零随机、零前视）。 */
export function computeEmaLast(values: readonly number[], period: number): number | null {
  if (values.length < period || period < 2) return null;
  const k = 2 / (period + 1);
  let prev = NaN;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    if (!Number.isFinite(v) || v <= 0) continue;
    prev = Number.isFinite(prev) ? v * k + prev * (1 - k) : v;
  }
  return Number.isFinite(prev) ? prev : null;
}

function continuousDonchian(
  bars: readonly Kline[],
  windowBars: number,
  lastClose: number,
  barPxVol: number,
): number | null {
  const end = bars.length - 1;
  if (end <= 0) return null;
  const start = Math.max(0, end - windowBars);
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = start; k < end; k += 1) {
    const h = bars[k]!.high;
    const l = bars[k]!.low;
    if (Number.isFinite(h) && h > hi) hi = h;
    if (Number.isFinite(l) && l < lo) lo = l;
  }
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
  const mid = (hi + lo) / 2;
  const halfSpan = Math.max((hi - lo) / 2, barPxVol);
  return clamp((lastClose - mid) / halfSpan, -1, 1);
}

/**
 * 计算引擎 B（Trend 2.0 连续 Carver EWMAC + 多周期 Donchian）目标权重（纯函数）。
 */
export function computeTrendSleeveWeights(input: {
  items: readonly TrendSymbolInput[];
  targetAnnVol?: number;
  maxSleeveGross?: number;
}): TrendSleeveResult {
  const targetAnnVol = input.targetAnnVol ?? V4_TREND_TARGET_ANN_VOL;
  const maxSleeveGross = input.maxSleeveGross ?? V4_TREND_MAX_SLEEVE_GROSS;

  const prepared: Array<{
    symbol: string;
    signal: number;
    components: TrendDiagnosticRow['components'];
    annVol20d: number;
  }> = [];

  for (const item of input.items) {
    const bars = item.klines4h;
    if (bars.length < V4_TREND_MIN_BARS_4H) continue;
    const closes = bars.map((b) => b.close);
    const lastClose = closes[closes.length - 1]!;
    if (!Number.isFinite(lastClose) || lastClose <= 0) continue;

    // 严格使用 vol20d（不混用 vol5d），1:1 对齐 #244 §5.3 实证结论
    const vol20d = computeRealizedVol20d4h(bars);
    if (vol20d === null) continue;
    const barPxVol = lastClose * Math.max(vol20d, MIN_BAR_VOL);

    const e30 = computeEmaLast(closes, 30);
    const e90 = computeEmaLast(closes, 90);
    const e60 = computeEmaLast(closes, 60);
    const e180 = computeEmaLast(closes, 180);
    const slowP = Math.min(360, closes.length);
    const fastSlowP = Math.min(120, Math.floor(slowP / 3));
    const eFastSlow = computeEmaLast(closes, fastSlowP);
    const eSlow = computeEmaLast(closes, slowP);
    if (
      e30 === null ||
      e90 === null ||
      e60 === null ||
      e180 === null ||
      eFastSlow === null ||
      eSlow === null
    ) {
      continue;
    }

    const f1 = Math.tanh(((e30 - e90) / (barPxVol * Math.sqrt(30))) * 2.2);
    const f2 = Math.tanh(((e60 - e180) / (barPxVol * Math.sqrt(60))) * 2.0);
    const f3 = Math.tanh(((eFastSlow - eSlow) / (barPxVol * Math.sqrt(120))) * 1.8);

    const don60 = continuousDonchian(bars, 60, lastClose, barPxVol);
    const don120 = continuousDonchian(bars, 120, lastClose, barPxVol);
    const don240 = continuousDonchian(bars, 240, lastClose, barPxVol);
    const don360 = continuousDonchian(bars, 360, lastClose, barPxVol);
    if (don60 === null || don120 === null || don240 === null || don360 === null) continue;

    const signal = 0.5 * ((f1 + f2 + f3) / 3) + 0.5 * ((don60 + don120 + don240 + don360) / 4);
    const annVol20d = Math.max(MIN_ANN_VOL, vol20d * Math.sqrt(BARS_PER_YEAR_4H));

    prepared.push({
      symbol: item.symbol,
      signal,
      components: { f1, f2, f3, don60, don120, don240, don360 },
      annVol20d,
    });
  }

  const n = prepared.length;
  if (n === 0) {
    return { weights: new Map(), diagnostics: [], eligibleCount: 0, meanAbsSignal: 0 };
  }

  const meanAbsSignal = prepared.reduce((acc, p) => acc + Math.abs(p.signal), 0) / n;

  const rawWeights = prepared.map((p) => ({
    ...p,
    rawW: ((p.signal * (targetAnnVol / p.annVol20d)) / n) * Math.sqrt(n / 2.2),
  }));
  const gross = rawWeights.reduce((acc, r) => acc + Math.abs(r.rawW), 0);
  const scale = gross > maxSleeveGross ? maxSleeveGross / gross : 1;

  const weights = new Map<string, number>();
  const diagnostics: TrendDiagnosticRow[] = rawWeights.map((r) => {
    const w = r.rawW * scale;
    if (Math.abs(w) > 1e-6) weights.set(r.symbol, w);
    return {
      symbol: r.symbol,
      signal: r.signal,
      components: r.components,
      annVol20d: r.annVol20d,
      weight: w,
    };
  });

  diagnostics.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return { weights, diagnostics, eligibleCount: n, meanAbsSignal };
}
