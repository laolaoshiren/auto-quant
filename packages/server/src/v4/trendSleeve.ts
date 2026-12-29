/**
 * AutoQuant V5 引擎 B：Trend 3.0 连续 Carver EWMAC + 多周期 Donchian + 因果 BTC 宏观先验收缩
 * （`packages/server/src/v4/trendSleeve.ts`）
 *
 * V5 实证升级要点（严格限定 Top 12 高流动主流合约，24h 刷新，100% 多空对称 `shortMult=1.00`）：
 *   1. 保留平滑连续信号（Carver EWMAC 30/90、60/180、120/360 + Donchian 60/120/240/360）与严格 `vol20d` 定仓；
 *   2. 对非 `BTCUSDT` 主流叠加严格因果 BTC 宏观收缩先验：
 *      `sig_i = (1 - btcPrior) * sig_i + btcPrior * sig_BTC`（锁定 `btcPrior = 0.25`），
 *      有效过滤单币假突破并提升跨牛熊方向一致性；当 BTC K 线缺失时自动优雅退化为原始单币信号；
 *   3. 导出 `meanAbsSignal` 供组合观察态市场姿态遥测（`portfolioRisk.ts`）直接读取，零额外计算。
 */

import { normalizeSymbol, type Kline } from '@aq/shared';

import { computeRealizedVol20d4h } from './carrySleeve.js';

export const V4_TREND_TARGET_ANN_VOL = 0.35;
export const V4_TREND_MAX_SLEEVE_GROSS = 1.4;
export const V4_TREND_MIN_BARS_4H = 180;
export const V5_TREND_BTC_PRIOR = 0.25;
export const V5_TREND_SHORT_MULT = 1.00;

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
  /** 融合 BTC 宏观收缩先验后的连续合成趋势信号 ∈ [-1, +1]。 */
  signal: number;
  /** 未施加 BTC 先验收缩前的原始单币连续趋势信号 ∈ [-1, +1]。 */
  rawSignal: number;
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

function computeRawTrendSignal(bars: readonly Kline[]): {
  signal: number;
  components: TrendDiagnosticRow['components'];
  vol20d: number;
} | null {
  if (bars.length < V4_TREND_MIN_BARS_4H) return null;
  const closes = bars.map((b) => b.close);
  const lastClose = closes[closes.length - 1]!;
  if (!Number.isFinite(lastClose) || lastClose <= 0) return null;

  // 严格使用 vol20d（不混用 vol5d），1:1 对齐实证结论
  const vol20d = computeRealizedVol20d4h(bars);
  if (vol20d === null) return null;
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
    return null;
  }

  const f1 = Math.tanh(((e30 - e90) / (barPxVol * Math.sqrt(30))) * 2.2);
  const f2 = Math.tanh(((e60 - e180) / (barPxVol * Math.sqrt(60))) * 2.0);
  const f3 = Math.tanh(((eFastSlow - eSlow) / (barPxVol * Math.sqrt(120))) * 1.8);

  const don60 = continuousDonchian(bars, 60, lastClose, barPxVol);
  const don120 = continuousDonchian(bars, 120, lastClose, barPxVol);
  const don240 = continuousDonchian(bars, 240, lastClose, barPxVol);
  const don360 = continuousDonchian(bars, 360, lastClose, barPxVol);
  if (don60 === null || don120 === null || don240 === null || don360 === null) return null;

  const signal = 0.5 * ((f1 + f2 + f3) / 3) + 0.5 * ((don60 + don120 + don240 + don360) / 4);
  return {
    signal,
    components: { f1, f2, f3, don60, don120, don240, don360 },
    vol20d,
  };
}

/**
 * 计算引擎 B（Trend 3.0 连续 Carver EWMAC + 多周期 Donchian + 因果 BTC 宏观先验收缩）目标权重（纯函数）。
 */
export function computeTrendSleeveWeights(input: {
  items: readonly TrendSymbolInput[];
  /** 可选显式传入 BTCUSDT 已收盘 4h K 线（未传时自动从 `items` 中查找 `BTCUSDT`；缺失时优雅回退无先验）。 */
  btcKlines4h?: readonly Kline[] | null;
  /** 因果 BTC 宏观先验收缩权重（默认 0.25，即 `0.75 * sig_i + 0.25 * sig_BTC`）。 */
  btcPrior?: number;
  /** 空头信号乘数（默认 1.00，严格 100% 多空对称）。 */
  shortMult?: number;
  targetAnnVol?: number;
  maxSleeveGross?: number;
}): TrendSleeveResult {
  const targetAnnVol = input.targetAnnVol ?? V4_TREND_TARGET_ANN_VOL;
  const maxSleeveGross = input.maxSleeveGross ?? V4_TREND_MAX_SLEEVE_GROSS;
  const btcPrior = clamp(
    input.btcPrior !== undefined && Number.isFinite(input.btcPrior)
      ? input.btcPrior
      : V5_TREND_BTC_PRIOR,
    0,
    1,
  );
  const shortMult =
    input.shortMult !== undefined && Number.isFinite(input.shortMult) && input.shortMult > 0
      ? input.shortMult
      : V5_TREND_SHORT_MULT;

  const btcBars =
    input.btcKlines4h ??
    input.items.find((it) => normalizeSymbol(it.symbol) === 'BTCUSDT')?.klines4h ??
    null;
  const btcInfo = btcBars ? computeRawTrendSignal(btcBars) : null;

  const prepared: Array<{
    symbol: string;
    signal: number;
    rawSignal: number;
    components: TrendDiagnosticRow['components'];
    annVol20d: number;
  }> = [];

  for (const item of input.items) {
    const info = computeRawTrendSignal(item.klines4h);
    if (!info) continue;

    let signal = info.signal;
    if (btcPrior > 0 && btcInfo !== null && normalizeSymbol(item.symbol) !== 'BTCUSDT') {
      signal = (1 - btcPrior) * signal + btcPrior * btcInfo.signal;
    }
    if (signal < 0 && shortMult !== 1.0) {
      signal *= shortMult;
    }
    const annVol20d = Math.max(MIN_ANN_VOL, info.vol20d * Math.sqrt(BARS_PER_YEAR_4H));

    prepared.push({
      symbol: item.symbol,
      signal,
      rawSignal: info.signal,
      components: info.components,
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
      rawSignal: r.rawSignal,
      components: r.components,
      annVol20d: r.annVol20d,
      weight: w,
    };
  });

  diagnostics.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return { weights, diagnostics, eligibleCount: n, meanAbsSignal };
}
