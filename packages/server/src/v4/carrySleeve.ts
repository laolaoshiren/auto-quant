/**
 * AutoQuant V5 引擎 A：Carry 3.0 跨截面资金费夏普持久度 + 24h 连续重叠分批套利（`packages/server/src/v4/carrySleeve.ts`）
 *
 * V5 实证升级要点（4Y-45 + 2Y-35 + U16 + 6 相位日内对称 + 嵌套 WFO 认证）：
 *   1. 资金费夏普持久度融合评分：
 *      - `rawCarry = 0.40 * clamp(f3 * 7/3, ±5%) + 0.60 * clamp(f7, ±5%)`；
 *      - `fSharpe = rawCarry / max(std_f7d * 21, fFloor)`（`fFloor = 0.0015`），识别结构性粘性费率与单棒噪声；
 *      - `score = 0.50 * z(rawCarry) + 0.50 * z(fSharpe)`（跨截面 z-score 钳制于 `[-3, +3]`）；
 *   2. 连续 24h 重叠分批模式（`continuous: true, trancheAlpha: 0.35`）：
 *      - 选取多空两端满足 `|z| > 0.25` 的前 `min(floor(N/3), effK+3)` 标的，按 `|z| * invVol` 迭代注水封顶，
 *        每日与前一日分批权重做 `trancheAlpha = 0.35` EMA 平滑并归零已止损/新拦截标的，彻底消除 72h 相位彩票与日内悬崖；
 *      - 兼容 V4.5 离散迟滞模式（当未传入 `continuous` / `prevTrancheWeights` / `trancheAlpha` 时保持离散 Top/Bottom K 迟滞输出）；
 *   3. 完整保留 V4.5 非对称崩盘/死猫跳过滤、有效波动率 `max(vol5d, vol20d)` 与单腿注水封顶。
 */

import type { Kline } from '@aq/shared';

export const V4_CARRY_FUNDING_WINDOW_MS = 7 * 24 * 3_600_000;
export const V4_CARRY_FUNDING_SHORT_WINDOW_MS = 3 * 24 * 3_600_000;
export const V4_CARRY_BASE_GROSS = 1.2;
export const V4_CARRY_MIN_BARS_4H = 180;
export const V5_CARRY_WFSH = 0.50;
export const V5_CARRY_FFLOOR = 0.0015;
export const V5_CARRY_TRANCHE_ALPHA = 0.35;

/**
 * Carry 3.0 逼空/操纵排雷硬护栏（多宇宙 4Y-45 / 2Y-35 / U16 / Strict-U10 / Live-105d OOS 实证高原中心）：
 *   1. `maxDailyVol = 0.18`：日化有效波动 ≥ 18%（~344% 年化，1σ 日波动已超灾难止损下限，禁止 Carry 捡芝麻扛炮弹）；
 *   2. `maxAbsSingleFunding = 0.0050` / `emergencyFundingCount3d = 24` / `7d = 56`：
 *      币安启用 1h 紧急高频结算或单期资金费触及 ≥50bp 极值时属极端逼空/操纵态，双边阻断；
 *   3. `parabolicShortRet7d = 0.50` / `parabolicBothRet7d = 0.70`：
 *      对称补齐 `blockShort` 盲区，禁止在 +50% 抛物线逼空中逆势做空 Carry，+70% 垂直拉升双边回避。
 */
export interface CarryMinefieldGuardConfig {
  enabled?: boolean;
  maxDailyVol?: number;
  maxAbsSingleFunding?: number;
  emergencyFundingCount3d?: number;
  emergencyFundingCount7d?: number;
  max4hRange5d?: number | null;
  parabolicShortRet7d?: number;
  parabolicBothRet7d?: number;
}

export const V5_CARRY_MINEFIELD_DEFAULTS: Readonly<Required<Omit<CarryMinefieldGuardConfig, 'max4hRange5d'>> & { max4hRange5d: number | null }> = {
  enabled: true,
  maxDailyVol: 0.18,
  maxAbsSingleFunding: 0.0050,
  emergencyFundingCount3d: 24,
  emergencyFundingCount7d: 56,
  max4hRange5d: null,
  parabolicShortRet7d: 0.50,
  parabolicBothRet7d: 0.70,
};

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
  /** Carry 3.0 资金费夏普持久度综合得分：`0.50 * z(rawCarry) + 0.50 * z(fSharpe)`（`wFSh=0` 时退化为 z(rawCarry)）。 */
  score: number;
  /** 原始多周期资金费混合值：`0.40 * clamp(f3*7/3, ±0.05) + 0.60 * clamp(f7, ±0.05)`。 */
  rawCarry: number;
  /** 资金费夏普比率：`rawCarry / max(fundingStd7d * 21, fFloor)`。 */
  fSharpe: number;
  /** 近 7 日资金费标准差（样本 < 6 时为 `null`）。 */
  fundingStd7d: number | null;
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

/**
 * 跨截面 z-score 标准化（钳制于 `[-3, +3]`；样本 < 3 返回全 0）。
 */
export function zNormScores(arr: readonly number[]): number[] {
  const n = arr.length;
  if (n < 3) return arr.map(() => 0);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += arr[i]!;
  const m = sum / n;
  let v = 0;
  for (let i = 0; i < n; i += 1) v += (arr[i]! - m) ** 2;
  const sd = Math.sqrt(v / Math.max(1, n - 1)) || 1e-9;
  return arr.map((x) => clamp((x - m) / sd, -3, 3));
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
 * 计算严格因果的滚动窗口累计资金费与标准差（按秒级时间戳去重，只计入 `(nowMs - windowMs, nowMs]`）。
 */
export function computeTrailingFundingStats(
  history: readonly FundingPoint[],
  nowMs: number,
  windowMs = V4_CARRY_FUNDING_WINDOW_MS,
): { sum: number; count: number; std: number | null; maxAbs: number } {
  const cutoff = nowMs - windowMs;
  const seenSec = new Set<number>();
  const vals: number[] = [];
  let sum = 0;
  let maxAbs = 0;
  for (const row of history) {
    if (!Number.isFinite(row.fundingTime) || !Number.isFinite(row.fundingRate)) continue;
    if (row.fundingTime > nowMs || row.fundingTime <= cutoff) continue;
    const secKey = Math.round(row.fundingTime / 1000);
    if (seenSec.has(secKey)) continue;
    seenSec.add(secKey);
    sum += row.fundingRate;
    const absRate = Math.abs(row.fundingRate);
    if (absRate > maxAbs) maxAbs = absRate;
    vals.push(row.fundingRate);
  }
  const n = vals.length;
  let std: number | null = null;
  if (n >= 6) {
    const m = sum / n;
    let s2 = 0;
    for (let i = 0; i < n; i += 1) s2 += (vals[i]! - m) ** 2;
    std = Math.sqrt(Math.max(1e-14, s2 / n));
  }
  return { sum, count: n, std, maxAbs };
}

/**
 * 计算严格因果的滚动窗口累计资金费（按秒级时间戳去重，只计入 `(nowMs - windowMs, nowMs]`）。
 */
export function computeTrailingFundingSum(
  history: readonly FundingPoint[],
  nowMs: number,
  windowMs = V4_CARRY_FUNDING_WINDOW_MS,
): { sum: number; count: number } {
  const { sum, count } = computeTrailingFundingStats(history, nowMs, windowMs);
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
 * 计算引擎 A（Carry 3.0 资金费夏普持久度 + 可选 24h 连续重叠分批套利）目标权重与最新持仓名单（纯函数）。
 *
 * 向后兼容语义：
 *   - 始终采用 Carry 3.0 资金费夏普持久度得分（`0.50 * z(rawCarry) + 0.50 * z(fSharpe)`）；
 *   - 当传入 `continuous: true`、或提供 `prevTrancheWeights` / `trancheAlpha` 时，自动启用 V5 24h 连续重叠分批模式
 *     （`|z| > 0.25` 连续选币 + `trancheAlpha = 0.35` EMA 平滑 + 归零已止损/新拦截标的）；
 *   - 未传入上述参数时，保持离散 Top-K/Bottom-K 迟滞模式以向后兼容存量调用方与旧测试。
 */
export function computeCarrySleeveWeights(input: {
  items: readonly CarrySymbolInput[];
  nowMs: number;
  k: number;
  holdRank: number;
  prevHeldLongs: readonly string[];
  prevHeldShorts: readonly string[];
  /** 引擎基础总杠杆（默认 1.2，即多头 +0.6 / 空头 -0.6）。 */
  baseGross?: number;
  /** Carry 3.0 资金费夏普权重（默认 0.50）。 */
  wFSh?: number;
  /** Carry 3.0 资金费标准差地板（默认 0.0015）。 */
  fFloor?: number;
  /** 是否启用 V5 连续 `|z|>0.25` 选币模式（提供 `prevTrancheWeights` 或 `trancheAlpha` 时默认 `true`，否则默认 `false`）。 */
  continuous?: boolean;
  /** 上一轮 24h 连续分批权重（提供后按 `trancheAlpha` 做重叠分批 EMA 平滑）。 */
  prevTrancheWeights?: ReadonlyMap<string, number> | null;
  /** 24h 重叠分批 EMA 平滑系数（启用连续分批模式时默认 0.35；设为 1.0 关闭平滑）。 */
  trancheAlpha?: number;
  /** 同周期已触发硬止损/强平的标的集合（EMA 平滑时强制清零禁止接飞刀）。 */
  stoppedSymbols?: ReadonlySet<string> | null;
  /** 可选覆盖 Carry 3.0 逼空/操纵排雷护栏（默认启用多宇宙实证锁定阈值）。 */
  minefieldGuard?: CarryMinefieldGuardConfig;
  /** 是否严格要求 30 天成熟度（默认 `true`，要求 ≥ 180 根 4h K 线；传 `false` 时允许旧测试 61 根起）。 */
  requireMaturity?: boolean;
  /** 显式覆盖最小 4h K 线数（默认 180；`requireMaturity: false` 时回落 61）。 */
  minBars?: number;
}): CarrySleeveResult {
  const k = Math.max(1, Math.floor(input.k));
  const holdRank = Math.max(k, Math.floor(input.holdRank));
  const baseGross = input.baseGross ?? V4_CARRY_BASE_GROSS;
  const wFSh = clamp(input.wFSh ?? V5_CARRY_WFSH, 0, 1);
  const fFloor =
    input.fFloor !== undefined && Number.isFinite(input.fFloor) && input.fFloor > 0
      ? input.fFloor
      : V5_CARRY_FFLOOR;
  const hasTrancheHint =
    input.prevTrancheWeights !== undefined || input.trancheAlpha !== undefined;
  const continuous = input.continuous ?? hasTrancheHint;
  const trancheAlpha = clamp(
    input.trancheAlpha ?? (continuous ? V5_CARRY_TRANCHE_ALPHA : 1.0),
    0.05,
    1.0,
  );
  const minBars =
    input.minBars !== undefined
      ? Math.max(61, Math.floor(input.minBars))
      : input.requireMaturity === false
        ? 61
        : V4_CARRY_MIN_BARS_4H;
  const guard = {
    enabled: input.minefieldGuard?.enabled ?? V5_CARRY_MINEFIELD_DEFAULTS.enabled,
    maxDailyVol: input.minefieldGuard?.maxDailyVol ?? V5_CARRY_MINEFIELD_DEFAULTS.maxDailyVol,
    maxAbsSingleFunding:
      input.minefieldGuard?.maxAbsSingleFunding ?? V5_CARRY_MINEFIELD_DEFAULTS.maxAbsSingleFunding,
    emergencyFundingCount3d:
      input.minefieldGuard?.emergencyFundingCount3d ??
      V5_CARRY_MINEFIELD_DEFAULTS.emergencyFundingCount3d,
    emergencyFundingCount7d:
      input.minefieldGuard?.emergencyFundingCount7d ??
      V5_CARRY_MINEFIELD_DEFAULTS.emergencyFundingCount7d,
    max4hRange5d:
      input.minefieldGuard?.max4hRange5d !== undefined
        ? input.minefieldGuard.max4hRange5d
        : V5_CARRY_MINEFIELD_DEFAULTS.max4hRange5d,
    parabolicShortRet7d:
      input.minefieldGuard?.parabolicShortRet7d ?? V5_CARRY_MINEFIELD_DEFAULTS.parabolicShortRet7d,
    parabolicBothRet7d:
      input.minefieldGuard?.parabolicBothRet7d ?? V5_CARRY_MINEFIELD_DEFAULTS.parabolicBothRet7d,
  };

  const ranked: Array<{
    symbol: string;
    rawCarry: number;
    fSharpe: number;
    score: number;
    funding3d: number;
    funding7d: number;
    fundingStd7d: number | null;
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

    const trailing7d = computeTrailingFundingStats(
      item.fundingHistory,
      input.nowMs,
      V4_CARRY_FUNDING_WINDOW_MS,
    );
    const trailing3d = computeTrailingFundingStats(
      item.fundingHistory,
      input.nowMs,
      V4_CARRY_FUNDING_SHORT_WINDOW_MS,
    );

    let funding7d = trailing7d.sum;
    let funding3d = trailing3d.sum;
    let fundingCount = trailing7d.count;
    const fundingStd7d = trailing7d.std;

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
    const rawCarry = 0.40 * f3Eq7 + 0.60 * f7Cl;
    const denomStd =
      fundingStd7d !== null ? Math.max(fundingStd7d * 21, fFloor) : Math.max(0.0002 * 21, fFloor);
    const fSharpe = rawCarry / denomStd;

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
    const dailyVol = volEff * Math.sqrt(6);

    // Carry 3.0 逼空/操纵排雷（极高日波 / 1h 紧急资金费或单期费率极值 / 可选极端 4h 插针 / 对称抛物线逼空）
    let max4hRange5dHit = false;
    if (guard.enabled && guard.max4hRange5d !== null && guard.max4hRange5d > 0) {
      const rStart = Math.max(0, bars.length - 30);
      for (let j = rStart; j <= lastIdx; j += 1) {
        const b = bars[j]!;
        if (b.open > 0 && Number.isFinite(b.high) && Number.isFinite(b.low)) {
          if ((b.high - b.low) / b.open >= guard.max4hRange5d) {
            max4hRange5dHit = true;
            break;
          }
        }
      }
    }
    const maxSingleFundingAbs =
      trailing7d.count > 0
        ? trailing7d.maxAbs
        : item.fallbackFundingRate !== undefined &&
            item.fallbackFundingRate !== null &&
            Number.isFinite(item.fallbackFundingRate)
          ? Math.abs(item.fallbackFundingRate)
          : 0;
    const isDistressedMinefield =
      guard.enabled &&
      (dailyVol >= guard.maxDailyVol ||
        trailing3d.count >= guard.emergencyFundingCount3d ||
        trailing7d.count >= guard.emergencyFundingCount7d ||
        maxSingleFundingAbs >= guard.maxAbsSingleFunding ||
        max4hRange5dHit ||
        ret7d > guard.parabolicBothRet7d);
    const isParabolicSqueezeShort = guard.enabled && ret7d > guard.parabolicShortRet7d;

    const blockLong =
      isDistressedMinefield ||
      (ret7d < -0.28 && dd30d < -0.40 && belowEma20d) ||
      (volRatio > 2.0 && ret7d < -0.18);
    const blockShort = isDistressedMinefield || ret7d < -0.15 || isParabolicSqueezeShort;
    const blockedSide: 'long' | 'short' | 'both' | null =
      blockLong && blockShort ? 'both' : blockLong ? 'long' : blockShort ? 'short' : null;

    ranked.push({
      symbol: item.symbol,
      rawCarry,
      fSharpe,
      score: rawCarry,
      funding3d,
      funding7d,
      fundingStd7d,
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

  const n = ranked.length;
  const effK = Math.max(2, Math.min(k, Math.floor(n / 4)));
  const effHold = Math.max(effK, Math.min(holdRank, Math.floor(n * 0.40)));

  // 计算 Carry 3.0 跨截面资金费夏普持久度综合得分：0.50 * z(rawCarry) + 0.50 * z(fSharpe)
  if (n >= 3) {
    const zRaw = zNormScores(ranked.map((r) => r.rawCarry));
    const zFsh = zNormScores(ranked.map((r) => r.fSharpe));
    for (let i = 0; i < n; i += 1) {
      ranked[i]!.score = (1 - wFSh) * zRaw[i]! + wFSh * zFsh[i]!;
    }
  }

  // 升序排列：index 0 = 资金费得分最低/最负（做多），index N-1 = 得分最高（做空）；平局按字典序打破
  ranked.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.symbol.localeCompare(b.symbol)));

  if (n < 2 * effK + 2) {
    return {
      weights: new Map(),
      heldLongs: [],
      heldShorts: [],
      diagnostics: ranked.map((r, idx) => ({
        symbol: r.symbol,
        score: r.score,
        rawCarry: r.rawCarry,
        fSharpe: r.fSharpe,
        fundingStd7d: r.fundingStd7d,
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
  const halfGross = baseGross / 2;

  let targetWeights = new Map<string, number>();
  const nextLongSet = new Set<string>();
  const nextShortSet = new Set<string>();

  if (continuous) {
    const topN = Math.min(Math.floor(n / 3), effK + 3);
    const ls = ranked.filter((r) => !r.blockLong && r.score < -0.25).slice(0, topN);
    const ss = ranked.filter((r) => !r.blockShort && r.score > 0.25).slice(-topN);
    if (ls.length >= 2 && ss.length >= 2) {
      const sharesL = waterfillLegWeights(
        ls.map((r) => ({ symbol: r.symbol, invVol: -r.score * r.invVol })),
        Math.min(0.45, 1.35 / ls.length),
      );
      const sharesS = waterfillLegWeights(
        ss.map((r) => ({ symbol: r.symbol, invVol: r.score * r.invVol })),
        Math.min(0.45, 1.35 / ss.length),
      );
      for (const [sym, share] of sharesL.entries()) targetWeights.set(sym, +share * halfGross);
      for (const [sym, share] of sharesS.entries()) targetWeights.set(sym, -share * halfGross);
      for (const r of ls) nextLongSet.add(r.symbol);
      for (const r of ss) nextShortSet.add(r.symbol);
    }
  } else {
    // 迟滞保留（被非对称过滤拦截的标的不得保留）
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
    if (longs.length > 0) {
      const legCapL = Math.min(0.45, 1.35 / longs.length);
      const sharesL = waterfillLegWeights(longs, legCapL);
      for (const [sym, share] of sharesL.entries()) {
        targetWeights.set(sym, +share * halfGross);
      }
    }
    if (shorts.length > 0) {
      const legCapS = Math.min(0.45, 1.35 / shorts.length);
      const sharesS = waterfillLegWeights(shorts, legCapS);
      for (const [sym, share] of sharesS.entries()) {
        targetWeights.set(sym, -share * halfGross);
      }
    }
  }

  let outWeights = targetWeights;
  if (trancheAlpha < 1.0 && input.prevTrancheWeights && input.prevTrancheWeights.size > 0) {
    const sm = new Map<string, number>();
    let gross = 0;
    const unionSyms = new Set<string>([...targetWeights.keys(), ...input.prevTrancheWeights.keys()]);
    for (const sym of unionSyms) {
      if (input.stoppedSymbols && input.stoppedSymbols.has(sym)) continue;
      const r = rowMap.get(sym);
      if (!r) continue;
      let pVal = input.prevTrancheWeights.get(sym) ?? 0;
      if ((pVal > 0 && r.blockLong) || (pVal < 0 && r.blockShort)) pVal = 0;
      const w = trancheAlpha * (targetWeights.get(sym) ?? 0) + (1 - trancheAlpha) * pVal;
      if (Math.abs(w) > 0.015) {
        sm.set(sym, w);
        gross += Math.abs(w);
      }
    }
    if (gross > 1e-6) {
      outWeights = new Map<string, number>();
      for (const [sym, w] of sm.entries()) {
        outWeights.set(sym, (w / gross) * baseGross);
      }
    }
  }

  const diagnostics: CarryDiagnosticRow[] = ranked.map((r, idx) => {
    const w = outWeights.get(r.symbol) ?? 0;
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
      rawCarry: r.rawCarry,
      fSharpe: r.fSharpe,
      fundingStd7d: r.fundingStd7d,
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
    weights: outWeights,
    heldLongs: [...nextLongSet],
    heldShorts: [...nextShortSet],
    diagnostics,
    eligibleCount: n,
  };
}
