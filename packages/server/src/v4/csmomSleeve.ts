/**
 * AutoQuant V4.5 引擎 C：CSMOM 5d 跨截面动量（`packages/server/src/v4/csmomSleeve.ts`）
 *
 * 4 年实证 + 16 币未见新世代 + 相位不变性验证结论（#244 §5.4）：
 *   - 与 Carry 2.0 相关性 +0.08、与 Trend 2.0 相关性 +0.15，构成高度正交的第三 Alpha 引擎；
 *   - 24h 刷新（与 Trend 2.0 共享周期），无 skip-day 的纯 5 日（30 根 4h）风险调整对数收益：
 *     `score = ln(close[t] / close[t-30]) / max(volEff, 0.005)`；
 *   - 降序选前 `effK` 强势领涨做多、后 `effK` 弱势领跌做空；
 *   - 采用 `2.5 × effK`（封顶 `45% × N`）迟滞保留与迭代注水单腿权重封顶（`min(0.45, 1.35 / leg.length)`），
 *     有效抑制高换手磨损与单币集中度风险。
 */

import type { Kline } from '@aq/shared';

import {
  computeRealizedVol20d4h,
  computeRealizedVol5d4h,
  waterfillLegWeights,
} from './carrySleeve.js';

export const V4_CSMOM_BASE_GROSS = 1.0;
export const V4_CSMOM_LOOKBACK_BARS = 30;
export const V4_CSMOM_MIN_BARS_4H = 180;

const MIN_BAR_VOL = 0.005;

export interface CsmomSymbolInput {
  symbol: string;
  /** 已收盘 4h K 线（升序，要求 ≥ 180 根即 30 天成熟度）。 */
  klines4h: readonly Kline[];
}

export interface CsmomDiagnosticRow {
  symbol: string;
  /** 近 5 日（30 根 4h，零跳过）对数收益率 `ln(close[t] / close[t-30])`。 */
  ret5d: number;
  /** 5 日实现波动率。 */
  vol5d: number | null;
  /** 20 日实现波动率。 */
  vol20d: number;
  /** 有效波动率 `max(vol5d, vol20d)`。 */
  volEff: number;
  /** 风险调整动量得分 `ret5d / max(volEff, 0.005)`。 */
  score: number;
  /** 降序排名（0 = 全池最强动量做多候选）。 */
  rankDesc: number;
  /** 分配方向与权重（多正空负，0 表示未入选）。 */
  weight: number;
  /** 迟滞状态：`entered` / `kept` / `exited` / `none`。 */
  hysteresis: 'entered' | 'kept' | 'exited' | 'none';
}

export interface CsmomSleeveResult {
  /** 目标组合权重（正=多，负=空；多空两侧绝对值各占 `baseGross / 2`）。 */
  weights: Map<string, number>;
  /** 新的多头持仓名单（供持久化至下一轮迟滞缓冲）。 */
  heldLongs: string[];
  /** 新的空头持仓名单（供持久化至下一轮迟滞缓冲）。 */
  heldShorts: string[];
  /** 完整诊断排序表（按动量得分降序）。 */
  diagnostics: CsmomDiagnosticRow[];
  /** 有效参与排名的标的数。 */
  eligibleCount: number;
}

/**
 * 计算引擎 C（CSMOM 5d 跨截面动量）目标权重与最新迟滞持仓名单（纯函数）。
 */
export function computeCsmomSleeveWeights(input: {
  items: readonly CsmomSymbolInput[];
  k: number;
  prevHeldLongs: readonly string[];
  prevHeldShorts: readonly string[];
  /** 引擎基础总杠杆（默认 1.0，即多头 +0.5 / 空头 -0.5，后续再由档位 `csmomScale` 缩放）。 */
  baseGross?: number;
  /** 最小 4h K 线根数（默认 180 根即 30 天成熟度）。 */
  minBars?: number;
}): CsmomSleeveResult {
  const k = Math.max(1, Math.floor(input.k));
  const baseGross = input.baseGross ?? V4_CSMOM_BASE_GROSS;
  const minBars = Math.max(V4_CSMOM_LOOKBACK_BARS + 1, Math.floor(input.minBars ?? V4_CSMOM_MIN_BARS_4H));

  const ranked: Array<{
    symbol: string;
    ret5d: number;
    vol5d: number | null;
    vol20d: number;
    volEff: number;
    score: number;
    invVol: number;
  }> = [];

  for (const item of input.items) {
    const bars = item.klines4h;
    if (bars.length < minBars) continue;

    const vol20d = computeRealizedVol20d4h(bars);
    if (vol20d === null) continue;
    const vol5d = computeRealizedVol5d4h(bars);
    const volEff = vol5d !== null ? Math.max(vol5d, vol20d) : vol20d;

    const lastIdx = bars.length - 1;
    const cNow = bars[lastIdx]!.close;
    const cPrev = bars[lastIdx - V4_CSMOM_LOOKBACK_BARS]!.close;
    if (!Number.isFinite(cNow) || !Number.isFinite(cPrev) || cNow <= 0 || cPrev <= 0) continue;

    // 零跳过纯 5d 对数收益率（实证唯一通过相位不变性与未见币池检验的动量口径）
    const ret5d = Math.log(cNow / cPrev);
    const denom = Math.max(volEff, MIN_BAR_VOL);
    const score = ret5d / denom;
    const invVol = 1 / denom;

    ranked.push({
      symbol: item.symbol,
      ret5d,
      vol5d,
      vol20d,
      volEff,
      score,
      invVol,
    });
  }

  // 降序排列：index 0 = 最强领涨（做多），index N-1 = 最弱领跌（做空）；平局按字典序打破
  ranked.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.symbol.localeCompare(b.symbol)));

  const n = ranked.length;
  const effK = Math.max(2, Math.min(k, Math.floor(n / 4)));
  const effHold = Math.max(effK, Math.min(Math.round(effK * 2.5), Math.floor(n * 0.45)));

  if (n < 2 * effK + 2) {
    return {
      weights: new Map(),
      heldLongs: [],
      heldShorts: [],
      diagnostics: ranked.map((r, idx) => ({
        symbol: r.symbol,
        ret5d: r.ret5d,
        vol5d: r.vol5d,
        vol20d: r.vol20d,
        volEff: r.volEff,
        score: r.score,
        rankDesc: idx,
        weight: 0,
        hysteresis: 'none',
      })),
      eligibleCount: n,
    };
  }

  const rankMap = new Map<string, number>();
  const rowMap = new Map<string, (typeof ranked)[number]>();
  for (let i = 0; i < n; i += 1) {
    rankMap.set(ranked[i]!.symbol, i);
    rowMap.set(ranked[i]!.symbol, ranked[i]!);
  }

  const prevLongSet = new Set(input.prevHeldLongs);
  const prevShortSet = new Set(input.prevHeldShorts);

  // 迟滞保留：已在多头且仍在前 effHold 内 → 保留；已在空头且仍在后 effHold 内 → 保留
  const nextLongSet = new Set<string>();
  const nextShortSet = new Set<string>();
  for (const sym of input.prevHeldLongs) {
    const idx = rankMap.get(sym);
    if (idx !== undefined && idx < effHold && nextLongSet.size < effK) {
      nextLongSet.add(sym);
    }
  }
  for (const sym of input.prevHeldShorts) {
    const idx = rankMap.get(sym);
    if (idx !== undefined && idx >= n - effHold && !nextLongSet.has(sym) && nextShortSet.size < effK) {
      nextShortSet.add(sym);
    }
  }

  // 补齐空槽至 effK 个
  for (let i = 0; i < n && nextLongSet.size < effK; i += 1) {
    const sym = ranked[i]!.symbol;
    if (!nextShortSet.has(sym)) nextLongSet.add(sym);
  }
  for (let i = n - 1; i >= 0 && nextShortSet.size < effK; i -= 1) {
    const sym = ranked[i]!.symbol;
    if (!nextLongSet.has(sym)) nextShortSet.add(sym);
  }

  const longs = [...nextLongSet].map((s) => rowMap.get(s)!);
  const shorts = [...nextShortSet].map((s) => rowMap.get(s)!);

  const weights = new Map<string, number>();
  const halfGross = baseGross / 2;
  if (longs.length > 0) {
    const legCapL = Math.min(0.45, 1.35 / longs.length);
    const sharesL = waterfillLegWeights(longs, legCapL);
    for (const [sym, share] of sharesL.entries()) {
      weights.set(sym, +share * halfGross);
    }
  }
  if (shorts.length > 0) {
    const legCapS = Math.min(0.45, 1.35 / shorts.length);
    const sharesS = waterfillLegWeights(shorts, legCapS);
    for (const [sym, share] of sharesS.entries()) {
      weights.set(sym, -share * halfGross);
    }
  }

  const diagnostics: CsmomDiagnosticRow[] = ranked.map((r, idx) => {
    const w = weights.get(r.symbol) ?? 0;
    let hysteresis: CsmomDiagnosticRow['hysteresis'] = 'none';
    if (nextLongSet.has(r.symbol)) {
      hysteresis = prevLongSet.has(r.symbol) ? 'kept' : 'entered';
    } else if (nextShortSet.has(r.symbol)) {
      hysteresis = prevShortSet.has(r.symbol) ? 'kept' : 'entered';
    } else if (prevLongSet.has(r.symbol) || prevShortSet.has(r.symbol)) {
      hysteresis = 'exited';
    }
    return {
      symbol: r.symbol,
      ret5d: r.ret5d,
      vol5d: r.vol5d,
      vol20d: r.vol20d,
      volEff: r.volEff,
      score: r.score,
      rankDesc: idx,
      weight: w,
      hysteresis,
    };
  });

  return {
    weights,
    heldLongs: [...nextLongSet],
    heldShorts: [...nextShortSet],
    diagnostics,
    eligibleCount: n,
  };
}
