/**
 * AutoQuant V4.5 引擎 A：Carry 2.0 跨截面多周期资金费拥挤度套利（`packages/server/src/v4/carrySleeve.ts`）
 *
 * V4.5 实证升级要点（4 年 45 币 + 16 币未见新世代 + 10 币小池全面验证）：
 *   1. 多周期因果资金费持久度评分：`0.40 * clamp(f3 * 7/3, ±5%) + 0.60 * clamp(f7, ±5%)`，
 *      既保留 7d 稳定拥挤度排序，又及时响应近 3d 费率反转并削平极端异常值；
 *   2. 有效波动率定仓：`volEff = max(vol5d, vol20d)`，遇突发暴波即时缩权；
 *   3. 迭代注水单腿集中度封顶（Water-Filling Leg Cap）：单腿单币占比封顶 `min(0.45, 1.35 / leg.length)`
 *      （K=5 → 27.0%、K=4 → 33.8%、K=3 → 45.0%），消除安静单币独占 40–59% 腿权重隐患；
 *   4. 非对称崩盘 / 死猫跳过滤器：
 *      - 仅阻断极端恐慌崩盘接飞刀做多（`(ret7d<-28% && dd30d<-40% && <EMA120) || (vol5/20>2.0 && ret7d<-18%)`），
 *        保留常规下跌轧空 Alpha；
 *      - 阻断滞后费率追空已大跌标的（`ret7d < -15%`），规避死猫跳亏损陷阱；
 *   5. 小宇宙自适应安全护栏：`effK = max(2, min(k, floor(N/4)))`、`effHold = max(effK, min(holdRank, floor(N*0.40)))`，
 *      10 币小池同样稳健出单不瘫痪。
 */

import type { Kline } from '@aq/shared';

export const V4_CARRY_FUNDING_WINDOW_MS = 7 * 24 * 3_600_000;
export const V4_CARRY_FUNDING_SHORT_WINDOW_MS = 3 * 24 * 3_600_000;
export const V4_CARRY_BASE_GROSS = 1.2;
export const V4_CARRY_MIN_BARS_4H = 180;

const MIN_BAR_VOL = 0.005;
const FUNDING_CLAMP_ABS = 0.05;

export interface FundingPoint {
  fundingTime: number;
  fundingRate: number;
}

export interface CarrySymbolInput {
  symbol: string;
  /** 已收盘 4h K 线（升序；生产默认要求 ≥ 180 根即 30 天成熟度）。 */
  klines4h: readonly Kline[];
  /** 历史资金费序列（任意顺序，内部自动按秒去重并截取严格因果窗口 `fundingTime <= nowMs`）。 */
  fundingHistory: readonly FundingPoint[];
  /** 缺失历史序列时的最近一次资金费率兜底（仅兜底用，正常路径使用完整 7d/3d 历史）。 */
  fallbackFundingRate?: number | null;
}

export interface CarryDiagnosticRow {
  symbol: string;
  /** 多周期资金费持久度综合得分：`0.40 * clamp(f3*7/3, ±0.05) + 0.60 * clamp(f7, ±0.05)`。 */
  score: number;
  /** 近 3 日累计资金费率（小数）。 */
  funding3d: number;
  /** 近 7 日累计资金费率（小数，如 0.0045 表示 7 天累计 +0.45%）。 */
  funding7d: number;
  /** 7 日有效结算次数。 */
  fundingCount: number;
  /** 5 日（30 根 4h）对数收益波动率。 */
  vol5d: number | null;
  /** 20 日（120 根 4h）对数收益波动率。 */
  vol20d: number;
  /** 有效波动率：`max(vol5d, vol20d)`（5d 不足时回退 `vol20d`）。 */
  volEff: number;
  /** 非对称崩盘/死猫跳过滤拦截方向：`long` / `short` / `both` / `null`。 */
  blockedSide: 'long' | 'short' | 'both' | null;
  /** 升序排名（0 = 全池最低/最负得分）。 */
  rankAsc: number;
  /** 分配方向与权重（多正空负，0 表示未入选）。 */
  weight: number;
  /** 迟滞状态：`entered` / `kept` / `exited` / `none`。 */
  hysteresis: 'entered' | 'kept' | 'exited' | 'none';
}

export interface CarrySleeveResult {
  /** 目标组合权重（正=多，负=空；多空两侧绝对值各占 `baseGross / 2`）。 */
  weights: Map<string, number>;
  /** 新的多头持仓名单（供持久化至下一轮迟滞缓冲）。 */
  heldLongs: string[];
  /** 新的空头持仓名单（供持久化至下一轮迟滞缓冲）。 */
  heldShorts: string[];
  /** 完整诊断排序表（按综合得分升序）。 */
  diagnostics: CarryDiagnosticRow[];
  /** 有效参与排名的标的数。 */
  eligibleCount: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function emaLast(values: readonly number[], period: number): number | null {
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
 * 计算严格因果的滚动窗口累计资金费（按秒级时间戳去重，只计入 `(nowMs - windowMs, nowMs]`）。
 */
export function computeTrailingFundingSum(
  history: readonly FundingPoint[],
  nowMs: number,
  windowMs = V4_CARRY_FUNDING_WINDOW_MS,
): { sum: number; count: number } {
  const cutoff = nowMs - windowMs;
  const seenSec = new Set<number>();
  let sum = 0;
  let count = 0;
  for (const row of history) {
    if (!Number.isFinite(row.fundingTime) || !Number.isFinite(row.fundingRate)) continue;
    if (row.fundingTime > nowMs || row.fundingTime <= cutoff) continue;
    const secKey = Math.round(row.fundingTime / 1000);
    if (seenSec.has(secKey)) continue;
    seenSec.add(secKey);
    sum += row.fundingRate;
    count += 1;
  }
  return { sum, count };
}

/**
 * 通用 N 根 4h K 线对数收益实现波动率（纯函数，严格基于已收盘 K 线）。
 * - 5 日波动率：`computeRealizedVolNd4h(klines4h, 30, 24)`
 * - 20 日波动率：`computeRealizedVolNd4h(klines4h, 120, 60)`
 */
export function computeRealizedVolNd4h(
  klines4h: readonly Kline[],
  bars: number,
  minValid: number,
): number | null {
  const safeBars = Math.max(2, Math.floor(bars));
  const safeMin = Math.max(2, Math.floor(minValid));
  const slice = klines4h.slice(-(safeBars + 1));
  if (slice.length < safeMin + 1) return null;
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let i = 1; i < slice.length; i += 1) {
    const c0 = slice[i - 1]!.close;
    const c1 = slice[i]!.close;
    if (Number.isFinite(c0) && Number.isFinite(c1) && c0 > 0 && c1 > 0) {
      const r = Math.log(c1 / c0);
      sum += r;
      sum2 += r * r;
      n += 1;
    }
  }
  if (n < safeMin) return null;
  const mean = sum / n;
  return Math.sqrt(Math.max(1e-12, sum2 / n - mean * mean));
}

/**
 * 计算 5 日（30 根 4h，至少 24 根有效样本）对数收益标准差。
 */
export function computeRealizedVol5d4h(klines4h: readonly Kline[]): number | null {
  return computeRealizedVolNd4h(klines4h, 30, 24);
}

/**
 * 计算 20 日（120 根 4h，至少 60 根有效样本）对数收益标准差。
 */
export function computeRealizedVol20d4h(klines4h: readonly Kline[]): number | null {
  return computeRealizedVolNd4h(klines4h, 120, 60);
}

/**
 * 计算 V4.5 有效 4h 波动率：`max(vol5d, vol20d)`（5d 缺失时安全回退 `vol20d`）。
 */
export function computeEffectiveVol4h(klines4h: readonly Kline[]): number | null {
  const vol20d = computeRealizedVol20d4h(klines4h);
  if (vol20d === null) return null;
  const vol5d = computeRealizedVol5d4h(klines4h);
  return vol5d !== null ? Math.max(vol5d, vol20d) : vol20d;
}

/**
 * 计算日化有效波动率：`computeEffectiveVol4h(klines4h) * sqrt(6)`（供波动自适应灾难止损使用）。
 */
export function computeDailyVol4h(klines4h: readonly Kline[]): number | null {
  const volEff = computeEffectiveVol4h(klines4h);
  return volEff !== null ? volEff * Math.sqrt(6) : null;
}

/**
 * 迭代注水单腿权重分配（Water-Filling Per-Leg Cap）。
 *
 * 按逆波动率 `invVol` 分配单腿内部占比（总和为 1.0），对超过上限 `capShare`
 * （默认 `min(0.45, 1.35 / items.length)`，即 K=5 → 27.0%、K=4 → 33.75%、K=3 → 45.0%）
 * 的标的迭代封顶，并将溢出预算按比例再分配给其余未封顶标的。
 */
export function waterfillLegWeights(
  items: ReadonlyArray<{ symbol: string; invVol: number }>,
  capShare?: number,
): Map<string, number> {
  const out = new Map<string, number>();
  const n = items.length;
  if (n === 0) return out;

  const rawCap =
    capShare !== undefined && Number.isFinite(capShare) && capShare > 0
      ? capShare
      : Math.min(0.45, 1.35 / n);
  // 数学可行底线为 1/n（例如 K=2 时单腿 2 币各封顶 50% 以保证腿权重总和严格为 1.0）
  const cap = Math.max(1 / n, Math.min(1, rawCap));

  const fixed = new Map<string, number>();
  let remaining = items.map((it) => ({
    symbol: it.symbol,
    invVol: Number.isFinite(it.invVol) && it.invVol > 0 ? it.invVol : 1,
  }));
  let budget = 1;

  while (remaining.length > 0 && budget > 1e-12) {
    const sumInv = remaining.reduce((acc, r) => acc + r.invVol, 0);
    if (!(sumInv > 0)) {
      const equal = budget / remaining.length;
      for (const r of remaining) fixed.set(r.symbol, equal);
      budget = 0;
      break;
    }

    const cappedNow: typeof remaining = [];
    const uncapped: typeof remaining = [];
    for (const r of remaining) {
      const share = (r.invVol / sumInv) * budget;
      if (share > cap + 1e-12) {
        cappedNow.push(r);
      } else {
        uncapped.push(r);
      }
    }

    if (cappedNow.length === 0) {
      for (const r of remaining) {
        fixed.set(r.symbol, (r.invVol / sumInv) * budget);
      }
      budget = 0;
      break;
    }

    for (const r of cappedNow) {
      fixed.set(r.symbol, cap);
      budget -= cap;
    }
    remaining = uncapped;
  }

  const total = [...fixed.values()].reduce((acc, v) => acc + v, 0);
  if (total > 0) {
    for (const [sym, w] of fixed.entries()) {
      out.set(sym, w / total);
    }
  }
  return out;
}

/**
 * 计算引擎 A（Carry 2.0 跨截面多周期资金费拥挤度套利）目标权重与最新迟滞持仓名单（纯函数）。
 */
export function computeCarrySleeveWeights(input: {
  items: readonly CarrySymbolInput[];
  nowMs: number;
  k: number;
  holdRank: number;
  prevHeldLongs: readonly string[];
  prevHeldShorts: readonly string[];
  /** 引擎基础总杠杆（默认 1.2，即多头 +0.6 / 空头 -0.6，后续再由档位 `carryScale` 缩放）。 */
  baseGross?: number;
  /** 是否严格要求 30 天成熟度（默认 `true`，要求 ≥ 180 根 4h K 线；传 `false` 时允许旧测试 61 根起）。 */
  requireMaturity?: boolean;
  /** 显式覆盖最小 4h K 线数（默认 180；`requireMaturity: false` 时回落 61）。 */
  minBars?: number;
}): CarrySleeveResult {
  const k = Math.max(1, Math.floor(input.k));
  const holdRank = Math.max(k, Math.floor(input.holdRank));
  const baseGross = input.baseGross ?? V4_CARRY_BASE_GROSS;
  const minBars =
    input.minBars !== undefined
      ? Math.max(61, Math.floor(input.minBars))
      : input.requireMaturity === false
        ? 61
        : V4_CARRY_MIN_BARS_4H;

  const ranked: Array<{
    symbol: string;
    score: number;
    funding3d: number;
    funding7d: number;
    fundingCount: number;
    vol5d: number | null;
    vol20d: number;
    volEff: number;
    invVol: number;
    blockLong: boolean;
    blockShort: boolean;
    blockedSide: 'long' | 'short' | 'both' | null;
  }> = [];

  for (const item of input.items) {
    const bars = item.klines4h;
    if (bars.length < minBars) continue;

    const vol20d = computeRealizedVol20d4h(bars);
    if (vol20d === null) continue;
    const vol5d = computeRealizedVol5d4h(bars);
    const volEff = vol5d !== null ? Math.max(vol5d, vol20d) : vol20d;

    const lastIdx = bars.length - 1;
    const lastClose = bars[lastIdx]!.close;
    if (!Number.isFinite(lastClose) || lastClose <= 0) continue;

    const trailing7d = computeTrailingFundingSum(item.fundingHistory, input.nowMs, V4_CARRY_FUNDING_WINDOW_MS);
    const trailing3d = computeTrailingFundingSum(
      item.fundingHistory,
      input.nowMs,
      V4_CARRY_FUNDING_SHORT_WINDOW_MS,
    );

    let funding7d = trailing7d.sum;
    let funding3d = trailing3d.sum;
    let fundingCount = trailing7d.count;

    if (fundingCount === 0) {
      if (
        item.fallbackFundingRate !== undefined &&
        item.fallbackFundingRate !== null &&
        Number.isFinite(item.fallbackFundingRate)
      ) {
        funding7d = item.fallbackFundingRate * 21;
        funding3d = item.fallbackFundingRate * 9;
        fundingCount = 1;
      } else {
        continue;
      }
    }

    const f3Eq7 = clamp(funding3d * (7 / 3), -FUNDING_CLAMP_ABS, FUNDING_CLAMP_ABS);
    const f7Cl = clamp(funding7d, -FUNDING_CLAMP_ABS, FUNDING_CLAMP_ABS);
    const score = 0.40 * f3Eq7 + 0.60 * f7Cl;

    // 非对称崩盘 / 死猫跳过滤器（1:1 严格对齐实证公式）
    const ret7dBase = lastIdx >= 42 ? bars[lastIdx - 42]!.close : NaN;
    const ret7d = Number.isFinite(ret7dBase) && ret7dBase > 0 ? lastClose / ret7dBase - 1 : 0;

    const ddStart = Math.max(0, bars.length - 180);
    let maxHigh30d = -Infinity;
    for (let j = ddStart; j <= lastIdx; j += 1) {
      const h = bars[j]!.high;
      if (Number.isFinite(h) && h > maxHigh30d) maxHigh30d = h;
    }
    const dd30d = Number.isFinite(maxHigh30d) && maxHigh30d > 0 ? lastClose / maxHigh30d - 1 : 0;

    const closes = bars.map((b) => b.close);
    const ema120 = emaLast(closes, 120);
    const belowEma20d = ema120 !== null && lastClose < ema120;
    const volRatio = (vol5d ?? vol20d) / Math.max(vol20d, MIN_BAR_VOL);

    const blockLong =
      (ret7d < -0.28 && dd30d < -0.40 && belowEma20d) || (volRatio > 2.0 && ret7d < -0.18);
    const blockShort = ret7d < -0.15;
    const blockedSide: 'long' | 'short' | 'both' | null =
      blockLong && blockShort ? 'both' : blockLong ? 'long' : blockShort ? 'short' : null;

    ranked.push({
      symbol: item.symbol,
      score,
      funding3d,
      funding7d,
      fundingCount,
      vol5d,
      vol20d,
      volEff,
      invVol: 1 / Math.max(volEff, MIN_BAR_VOL),
      blockLong,
      blockShort,
      blockedSide,
    });
  }

  // 升序排列：index 0 = 资金费得分最低/最负（做多），index N-1 = 得分最高（做空）；平局按字典序打破
  ranked.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.symbol.localeCompare(b.symbol)));

  const n = ranked.length;
  const effK = Math.max(2, Math.min(k, Math.floor(n / 4)));
  const effHold = Math.max(effK, Math.min(holdRank, Math.floor(n * 0.40)));

  if (n < 2 * effK + 2) {
    return {
      weights: new Map(),
      heldLongs: [],
      heldShorts: [],
      diagnostics: ranked.map((r, idx) => ({
        symbol: r.symbol,
        score: r.score,
        funding3d: r.funding3d,
        funding7d: r.funding7d,
        fundingCount: r.fundingCount,
        vol5d: r.vol5d,
        vol20d: r.vol20d,
        volEff: r.volEff,
        blockedSide: r.blockedSide,
        rankAsc: idx,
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

  // 迟滞保留（被非对称过滤拦截的标的不得保留）
  const nextLongSet = new Set<string>();
  const nextShortSet = new Set<string>();
  for (const sym of input.prevHeldLongs) {
    const idx = rankMap.get(sym);
    const row = rowMap.get(sym);
    if (idx !== undefined && row && idx < effHold && !row.blockLong && nextLongSet.size < effK) {
      nextLongSet.add(sym);
    }
  }
  for (const sym of input.prevHeldShorts) {
    const idx = rankMap.get(sym);
    const row = rowMap.get(sym);
    if (
      idx !== undefined &&
      row &&
      idx >= n - effHold &&
      !row.blockShort &&
      !nextLongSet.has(sym) &&
      nextShortSet.size < effK
    ) {
      nextShortSet.add(sym);
    }
  }

  // 补齐空槽至 effK 个（跳过被过滤拦截的标的）
  for (let i = 0; i < n && nextLongSet.size < effK; i += 1) {
    const row = ranked[i]!;
    if (!nextShortSet.has(row.symbol) && !row.blockLong) {
      nextLongSet.add(row.symbol);
    }
  }
  for (let i = n - 1; i >= 0 && nextShortSet.size < effK; i -= 1) {
    const row = ranked[i]!;
    if (!nextLongSet.has(row.symbol) && !row.blockShort) {
      nextShortSet.add(row.symbol);
    }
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

  const diagnostics: CarryDiagnosticRow[] = ranked.map((r, idx) => {
    const w = weights.get(r.symbol) ?? 0;
    let hysteresis: CarryDiagnosticRow['hysteresis'] = 'none';
    if (nextLongSet.has(r.symbol)) {
      hysteresis = prevLongSet.has(r.symbol) ? 'kept' : 'entered';
    } else if (nextShortSet.has(r.symbol)) {
      hysteresis = prevShortSet.has(r.symbol) ? 'kept' : 'entered';
    } else if (prevLongSet.has(r.symbol) || prevShortSet.has(r.symbol)) {
      hysteresis = 'exited';
    }
    return {
      symbol: r.symbol,
      score: r.score,
      funding3d: r.funding3d,
      funding7d: r.funding7d,
      fundingCount: r.fundingCount,
      vol5d: r.vol5d,
      vol20d: r.vol20d,
      volEff: r.volEff,
      blockedSide: r.blockedSide,
      rankAsc: idx,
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
