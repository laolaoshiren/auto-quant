/**
 * AutoQuant V4 引擎 A：跨截面 7 日资金费拥挤度套利（`packages/server/src/v4/carrySleeve.ts`）
 *
 * 4 年实证结论（2023–2026，45 币真实资金费，延迟 4h，16bp 双边成本）：
 *   - 484 个不重叠 72h 窗口：总胜率 61.2%（t=3.59），纯价格胜率 58.9%（t=2.56），资金费胜率 99.6%（t=17.02）；
 *   - 4/4 年全正（+28% / +43% / +66% / +54%），年化 +47%，夏普 2.06，回撤 22.6%；
 *   - 16 个完全未见新世代币池（WIF/TIA/ENA/ONDO/STRK/PEPE 等）零调参 2 年 +97.8%（夏普 1.32）。
 *
 * 底层经济学逻辑：
 *   - 做空 7 日累计资金费最高的 K 个合约（杠杆多头最拥挤 → 收 8h 资金费 + 吃多头踩踏回吐）；
 *   - 做多 7 日累计资金费最低/最负的 K 个合约（空头最拥挤 → 收负费率倒贴 + 吃轧空反弹）；
 *   - 多空按 20 日实现波动率倒数分别归一对冲（零大盘方向暴露），并采用 2K 迟滞缓冲区抑制换手磨损。
 */

import type { Kline } from '@aq/shared';

export const V4_CARRY_FUNDING_WINDOW_MS = 7 * 24 * 3_600_000;
export const V4_CARRY_BASE_GROSS = 1.2;
const MIN_BAR_VOL = 0.005;

export interface FundingPoint {
  fundingTime: number;
  fundingRate: number;
}

export interface CarrySymbolInput {
  symbol: string;
  /** 已收盘 4h K 线（升序，用于计算 20 日实现波动率；至少 105 根）。 */
  klines4h: readonly Kline[];
  /** 历史资金费序列（任意顺序，内部自动按秒去重并截取 `(nowMs - 7d, nowMs]` 严格因果窗口）。 */
  fundingHistory: readonly FundingPoint[];
  /** 缺失历史序列时的最近一次资金费率兜底（仅兜底用，正常路径使用完整 7d 历史）。 */
  fallbackFundingRate?: number | null;
}

export interface CarryDiagnosticRow {
  symbol: string;
  /** 7 日累计资金费率（小数，如 0.0045 表示 7 天累计 +0.45%）。 */
  funding7d: number;
  /** 7 日有效结算次数。 */
  fundingCount: number;
  /** 20 日 4h 对数收益波动率。 */
  vol20d: number;
  /** 升序排名（0 = 全池最低/最负资金费）。 */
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
  /** 完整诊断排序表（按 7d 资金费升序）。 */
  diagnostics: CarryDiagnosticRow[];
  /** 有效参与排名的标的数。 */
  eligibleCount: number;
}

/**
 * 计算严格因果的 7 日累计资金费（按秒级时间戳去重，只计入 `fundingTime <= nowMs`）。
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
 * 计算 20 日（120 根 4h）对数收益标准差（严格基于已收盘 K 线，至少 60 根有效样本）。
 */
export function computeRealizedVol20d4h(klines4h: readonly Kline[]): number | null {
  const slice = klines4h.slice(-121);
  if (slice.length < 61) return null;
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
  if (n < 60) return null;
  const mean = sum / n;
  return Math.sqrt(Math.max(1e-12, sum2 / n - mean * mean));
}

/**
 * 计算引擎 A（7d 跨截面资金费拥挤度套利）目标权重与最新迟滞持仓名单（纯函数）。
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
}): CarrySleeveResult {
  const k = Math.max(1, Math.floor(input.k));
  const holdRank = Math.max(k, Math.floor(input.holdRank));
  const baseGross = input.baseGross ?? V4_CARRY_BASE_GROSS;

  const ranked: Array<{
    symbol: string;
    funding7d: number;
    fundingCount: number;
    vol20d: number;
    invVol: number;
  }> = [];

  for (const item of input.items) {
    const vol20d = computeRealizedVol20d4h(item.klines4h);
    if (vol20d === null) continue;
    const trailing = computeTrailingFundingSum(item.fundingHistory, input.nowMs);
    let funding7d = trailing.sum;
    let fundingCount = trailing.count;
    if (fundingCount === 0) {
      // 极少数交易所历史接口短暂失败时按 21 次 8h 结算近似兜底，若连当前费率都没有则剔除
      if (
        item.fallbackFundingRate !== undefined &&
        item.fallbackFundingRate !== null &&
        Number.isFinite(item.fallbackFundingRate)
      ) {
        funding7d = item.fallbackFundingRate * 21;
        fundingCount = 1;
      } else {
        continue;
      }
    }
    ranked.push({
      symbol: item.symbol,
      funding7d,
      fundingCount,
      vol20d,
      invVol: 1 / Math.max(vol20d, MIN_BAR_VOL),
    });
  }

  // 升序排列：index 0 = 资金费最低/最负（做多），index N-1 = 资金费最高（做空）；同值按字典序确定性打破平局
  ranked.sort((a, b) => (a.funding7d !== b.funding7d ? a.funding7d - b.funding7d : a.symbol.localeCompare(b.symbol)));

  const n = ranked.length;
  if (n < k * 2 + 2) {
    return {
      weights: new Map(),
      heldLongs: [],
      heldShorts: [],
      diagnostics: ranked.map((r, idx) => ({
        symbol: r.symbol,
        funding7d: r.funding7d,
        fundingCount: r.fundingCount,
        vol20d: r.vol20d,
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

  // 迟滞保留：已在多头且仍处于前 holdRank 内 → 保留；已在空头且仍处于后 holdRank 内 → 保留
  const nextLongSet = new Set<string>();
  const nextShortSet = new Set<string>();
  for (const sym of input.prevHeldLongs) {
    const idx = rankMap.get(sym);
    if (idx !== undefined && idx < holdRank && nextLongSet.size < k) {
      nextLongSet.add(sym);
    }
  }
  for (const sym of input.prevHeldShorts) {
    const idx = rankMap.get(sym);
    if (idx !== undefined && idx >= n - holdRank && !nextLongSet.has(sym) && nextShortSet.size < k) {
      nextShortSet.add(sym);
    }
  }

  // 补齐空槽至 K 个
  for (let i = 0; i < n && nextLongSet.size < k; i += 1) {
    const sym = ranked[i]!.symbol;
    if (!nextShortSet.has(sym)) nextLongSet.add(sym);
  }
  for (let i = n - 1; i >= 0 && nextShortSet.size < k; i -= 1) {
    const sym = ranked[i]!.symbol;
    if (!nextLongSet.has(sym)) nextShortSet.add(sym);
  }

  const longs = [...nextLongSet].map((s) => rowMap.get(s)!);
  const shorts = [...nextShortSet].map((s) => rowMap.get(s)!);
  const sumInvL = longs.reduce((acc, r) => acc + r.invVol, 0);
  const sumInvS = shorts.reduce((acc, r) => acc + r.invVol, 0);

  const weights = new Map<string, number>();
  const halfGross = baseGross / 2;
  if (sumInvL > 0) {
    for (const r of longs) weights.set(r.symbol, +(r.invVol / sumInvL) * halfGross);
  }
  if (sumInvS > 0) {
    for (const r of shorts) weights.set(r.symbol, -(r.invVol / sumInvS) * halfGross);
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
      funding7d: r.funding7d,
      fundingCount: r.fundingCount,
      vol20d: r.vol20d,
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
