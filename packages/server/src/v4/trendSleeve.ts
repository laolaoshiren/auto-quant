/**
 * AutoQuant V4 引擎 B：Top 12 主流多周期宏观 CTA 趋势（`packages/server/src/v4/trendSleeve.ts`）
 *
 * 4 年实证结论（2023–2026，严格因果，16bp 吃单费 + 真实资金费）：
 *   - 避开 15m–3d 短线噪音区，在 Top 12 高流动主流币上融合 4 条慢速趋势信号（EMA 5d/15d + 10d/30d + 20d/60d + 20d Donchian 中轴）；
 *   - 按 20 日实现波动率目标定仓（Volatility Targeting）；
 *   - 与引擎 A（7d 资金费套利）日收益相关性 -0.09：大牛（2023/2024）与深熊（2026 +92%, Q4 +64%）捕获肥尾主趋势，
 *     震荡年由引擎 A 托底，合体实现 15/16 季度盈利。
 */

import type { Kline } from '@aq/shared';

import { computeRealizedVol20d4h } from './carrySleeve.js';

export const V4_TREND_TARGET_ANN_VOL = 0.35;
export const V4_TREND_MAX_SLEEVE_GROSS = 1.4;
const BARS_PER_YEAR_4H = 6 * 365;
const MIN_ANN_VOL = 0.25;

export interface TrendSymbolInput {
  symbol: string;
  /** 已收盘 4h K 线（升序，建议 ≥ 365 根以充分预热 60 日 EMA360）。 */
  klines4h: readonly Kline[];
}

export interface TrendDiagnosticRow {
  symbol: string;
  /** 4 条慢速信号等权融合分 ∈ [-1, +1]（步长 0.5）。 */
  signal: number;
  votes: {
    ema5_15d: 1 | -1;
    ema10_30d: 1 | -1;
    ema20_60d: 1 | -1;
    donchian20d: 1 | -1;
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

/**
 * 计算引擎 B（多周期宏观 CTA 趋势）目标权重（纯函数，线上与 4 年回测 1:1 共享）。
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
    votes: TrendDiagnosticRow['votes'];
    annVol20d: number;
  }> = [];

  for (const item of input.items) {
    const bars = item.klines4h;
    // 至少需要 180 根 4h K 线（30 天）；不足 360 根时慢线用可用长度兜底（不因次新主流崩溃）
    if (bars.length < 180) continue;
    const closes = bars.map((b) => b.close);
    const lastClose = closes[closes.length - 1]!;
    if (!Number.isFinite(lastClose) || lastClose <= 0) continue;

    const vol20d = computeRealizedVol20d4h(bars);
    if (vol20d === null) continue;

    const e30 = computeEmaLast(closes, 30);
    const e90 = computeEmaLast(closes, 90);
    const e60 = computeEmaLast(closes, 60);
    const e180 = computeEmaLast(closes, 180);
    const slowP = Math.min(360, closes.length);
    const fastSlowP = Math.min(120, Math.floor(slowP / 3));
    const e120 = computeEmaLast(closes, fastSlowP);
    const e360 = computeEmaLast(closes, slowP);
    if (e30 === null || e90 === null || e60 === null || e180 === null || e120 === null || e360 === null) {
      continue;
    }

    // 20 日（120 根 4h）Donchian 通道中轴（不含当前未收盘棒，使用历史前 120 根极值）
    const donStart = Math.max(0, bars.length - 121);
    const donEnd = bars.length - 1;
    let hi20 = -Infinity;
    let lo20 = Infinity;
    for (let k = donStart; k < donEnd; k += 1) {
      if (bars[k]!.high > hi20) hi20 = bars[k]!.high;
      if (bars[k]!.low < lo20) lo20 = bars[k]!.low;
    }
    if (!Number.isFinite(hi20) || !Number.isFinite(lo20)) continue;

    const ema5_15d: 1 | -1 = e30 > e90 ? 1 : -1;
    const ema10_30d: 1 | -1 = e60 > e180 ? 1 : -1;
    const ema20_60d: 1 | -1 = e120 > e360 ? 1 : -1;
    const donchian20d: 1 | -1 = lastClose > (hi20 + lo20) / 2 ? 1 : -1;
    const signal = (ema5_15d + ema10_30d + ema20_60d + donchian20d) / 4;
    const annVol20d = Math.max(MIN_ANN_VOL, vol20d * Math.sqrt(BARS_PER_YEAR_4H));

    prepared.push({
      symbol: item.symbol,
      signal,
      votes: { ema5_15d, ema10_30d, ema20_60d, donchian20d },
      annVol20d,
    });
  }

  const n = prepared.length;
  if (n === 0) {
    return { weights: new Map(), diagnostics: [], eligibleCount: 0 };
  }

  const rawWeights = prepared.map((p) => ({
    ...p,
    rawW: (p.signal * (targetAnnVol / p.annVol20d)) / n * Math.sqrt(n / 2.2),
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
      votes: r.votes,
      annVol20d: r.annVol20d,
      weight: w,
    };
  });

  diagnostics.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return { weights, diagnostics, eligibleCount: n };
}
