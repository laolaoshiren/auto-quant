/**
 * AutoQuant V5 引擎 D：量价秩序流突破（`packages/server/src/v4/flowAttnSleeve.ts`）
 *
 * 1:1 严格对齐 V5 锁定蓝图（4 年 45 币 + 2Y-35 + U16 + 嵌套 WFO OOS 认证，0 额外 REST 权重，100% 严格因果，100% 多空对称）：
 *   - **子组件 D1（50%）— `TBFA-48/72`（Taker-Buy Flow Acceleration，纯主动买入成交额加速度）**：
 *     * 仅使用 4h K 线已有字段 `kline.takerBuyQuote`（0 价格收益、0 资金费）；
 *     * `score_i = 0.5 * ln(mean_48h(tbq_i) / mean_20d(tbq_i)) + 0.5 * ln(mean_72h(tbq_i) / mean_20d(tbq_i))`；
 *     * 排序 Top/Bottom `effK` + `2.5×` 迟滞保留 + `invVol = 1 / max(vol5d, vol20d, 0.005)` + 迭代注水封顶，基础杠杆 `1.0`。
 *   - **子组件 D2（50%）— `Engine E`（Beta-Zero 注意力-波动率突破 StatArb）**：
 *     * `upVolSurge_i = ln(max(0.1, (sum_{5d, r>0} quoteVol / 30) / (sum_{20d, r>0} quoteVol / 120)))`；
 *     * `volRatio_i = vol5d_i / max(vol20d_i, 0.005)`；
 *     * `score_i = 0.50 * z(upVolSurge_i) + 0.50 * z(volRatio_i)`（跨截面 z-score 钳制于 `[-3, +3]`）；
 *     * 连续 `|score| > 0.20` 逆波动加权注水封顶 + 24h EMA 权重平滑（`smoothAlpha = 0.60`）+ 严格因果 20d Vasicek 收缩 BTC Beta 中性化（`sum(w_i * beta_i) = 0`）。
 *   - **合并引擎 D**：`w_D(s) = 0.50 * w_TBFA(s) + 0.50 * w_EngineE(s)`（若某交易所缺失 `takerBuyQuote` 导致 TBFA 为空，自动优雅退化为 100% Engine E）。
 */

import { normalizeSymbol, type Kline } from '@aq/shared';

import {
  computeEffectiveVol4h,
  computeRealizedVolNd4h,
  waterfillLegWeights,
  zNormScores,
} from './carrySleeve.js';

const MIN_BAR_VOL = 0.005;
const FOUR_HOURS_MS = 4 * 3_600_000;
const MAX_CONSECUTIVE_BAR_GAP_MS = FOUR_HOURS_MS * 1.5;

/**
 * 计算跨截面公共最新已收盘 `openTime` 参考轴（取有效标的最新 `openTime` 的中位数），
 * 防止 4h 换仓边界上个别币种提前读入新棒或过期缓存币种造成截面错位。
 */
function resolveCrossSectionRefOpenTime(
  items: readonly FlowAttnSymbolInput[],
  minBars: number,
  btcBars?: readonly Kline[] | null,
): number | null {
  if (btcBars && btcBars.length >= minBars) {
    const t = btcBars[btcBars.length - 1]!.openTime;
    if (Number.isFinite(t) && t > 0) return t;
  }
  const latest: number[] = [];
  for (const it of items) {
    if (it.klines4h && it.klines4h.length >= minBars) {
      const t = it.klines4h[it.klines4h.length - 1]!.openTime;
      if (Number.isFinite(t) && t > 0) latest.push(t);
    }
  }
  if (latest.length === 0) return null;
  latest.sort((a, b) => a - b);
  return latest[Math.floor(latest.length / 2)]!;
}

/**
 * 截取严格 `openTime <= refOpenTime` 的前缀视图（零前视、避免边界竞态超前读取 1 根新棒）。
 */
function sliceBarsUpToOpenTime(
  bars: readonly Kline[],
  refOpenTime: number | null,
): readonly Kline[] {
  if (refOpenTime === null || bars.length === 0) return bars;
  if (bars[bars.length - 1]!.openTime <= refOpenTime) return bars;
  let end = bars.length - 1;
  while (end >= 0 && bars[end]!.openTime > refOpenTime) end -= 1;
  return end >= 0 ? bars.slice(0, end + 1) : [];
}

export interface TbfaSleeveParams {
  w1Bars: number;
  w2Bars: number;
  baseBars: number;
  minBars: number;
  holdMult: number;
  capMult: number;
  baseGross: number;
}

export const V5_TBFA_DEFAULTS: Readonly<TbfaSleeveParams> = {
  w1Bars: 12,       // 48h (12 × 4h bars)
  w2Bars: 18,       // 72h (18 × 4h bars)
  baseBars: 120,    // 20d own-history takerBuyQuote baseline
  minBars: 180,     // 30d listing maturity
  holdMult: 2.5,
  capMult: 1.35,
  baseGross: 1.0,
};

export const V5_ENGINE_E_DEFAULTS = {
  fastBars: 30,     // 5d (30 × 4h bars)
  slowBars: 120,    // 20d (120 × 4h bars)
  wUpVol: 0.50,
  wVolRatio: 0.50,
  smoothAlpha: 0.60,
  betaNeutral: true,
  baseGross: 1.0,
  minBars: 180,
} as const;

export const V5_FLOW_ATTN_BASE_GROSS = 1.0;

export interface FlowAttnSymbolInput {
  symbol: string;
  /** 已收盘 4h K 线（升序，生产要求 ≥ 180 根即 30 天成熟度）。 */
  klines4h: readonly Kline[];
}

export interface TbfaDiagnosticRow {
  symbol: string;
  score: number;
  volEff: number;
  rankDesc: number;
  weight: number;
  hysteresis: 'entered' | 'kept' | 'exited' | 'none';
}

export interface TbfaSleeveResult {
  weights: Map<string, number>;
  heldLongs: string[];
  heldShorts: string[];
  diagnostics: TbfaDiagnosticRow[];
  eligibleCount: number;
}

export interface EngineEDiagnosticRow {
  symbol: string;
  upVolSurge: number;
  volRatio: number;
  score: number;
  volEff: number;
  beta20d: number;
  weight: number;
}

export interface EngineESleeveResult {
  weights: Map<string, number>;
  diagnostics: EngineEDiagnosticRow[];
  eligibleCount: number;
}

export interface FlowAttnSleeveResult {
  /** 融合后的引擎 D 目标权重（`0.5 * TBFA + 0.5 * EngineE`）。 */
  weights: Map<string, number>;
  /** 子组件 D1（TBFA-48/72）原始权重。 */
  tbfaWeights: Map<string, number>;
  /** 子组件 D2（Engine E）原始权重（用于持久化为下一轮 EMA 平滑起点 `prevEngineEWeights`）。 */
  engineEWeights: Map<string, number>;
  /** TBFA 多头迟滞名单。 */
  heldTbfaLongs: string[];
  /** TBFA 空头迟滞名单。 */
  heldTbfaShorts: string[];
  /** 有效参与计算的标的数（取两子组件较大值）。 */
  eligibleCount: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 严格因果的 20d 相对 BTCUSDT Beta 估计（按 `openTime` 精确对齐，Vasicek 收缩 15% 至 1.0 并钳制于 `[0.1, 2.5]`）。
 * 若 BTC K 线缺失或有效对齐样本 < 24，安全回退为 `1.0`。
 */
export function computeCausalBtcBetaMap(
  items: readonly FlowAttnSymbolInput[],
  btcBars: readonly Kline[] | null | undefined,
  windowBars = 120,
): Map<string, number> {
  const betaMap = new Map<string, number>();
  if (!btcBars || btcBars.length < 30) {
    for (const it of items) betaMap.set(it.symbol, 1.0);
    return betaMap;
  }

  const btcSlice = btcBars.slice(-(windowBars + 2));
  const btcRetByTs = new Map<number, number>();
  for (let i = 1; i < btcSlice.length; i += 1) {
    const dt = btcSlice[i]!.openTime - btcSlice[i - 1]!.openTime;
    if (dt <= 0 || dt > MAX_CONSECUTIVE_BAR_GAP_MS) continue;
    const c0 = btcSlice[i - 1]!.close;
    const c1 = btcSlice[i]!.close;
    if (Number.isFinite(c0) && Number.isFinite(c1) && c0 > 0 && c1 > 0) {
      btcRetByTs.set(btcSlice[i]!.openTime, Math.log(c1 / c0));
    }
  }

  const btcRefLatestTs = btcBars[btcBars.length - 1]!.openTime;

  for (const it of items) {
    if (normalizeSymbol(it.symbol) === 'BTCUSDT') {
      betaMap.set(it.symbol, 1.0);
      continue;
    }
    const rawBars = it.klines4h;
    if (!rawBars || rawBars.length < 30) {
      betaMap.set(it.symbol, 1.0);
      continue;
    }
    const alignedBars = sliceBarsUpToOpenTime(rawBars, btcRefLatestTs);
    if (alignedBars.length < 30) {
      betaMap.set(it.symbol, 1.0);
      continue;
    }
    const sl = alignedBars.slice(-(windowBars + 2));
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    let n = 0;
    for (let i = 1; i < sl.length; i += 1) {
      const dt = sl[i]!.openTime - sl[i - 1]!.openTime;
      if (dt <= 0 || dt > MAX_CONSECUTIVE_BAR_GAP_MS) continue;
      const c0 = sl[i - 1]!.close;
      const c1 = sl[i]!.close;
      const rx = btcRetByTs.get(sl[i]!.openTime);
      if (rx !== undefined && Number.isFinite(c0) && Number.isFinite(c1) && c0 > 0 && c1 > 0) {
        const ry = Math.log(c1 / c0);
        sx += rx;
        sy += ry;
        sxx += rx * rx;
        sxy += rx * ry;
        n += 1;
      }
    }
    if (n >= 24) {
      const mx = sx / n;
      const my = sy / n;
      const vx = sxx / n - mx * mx;
      const rawB = vx > 1e-12 ? (sxy / n - mx * my) / vx : 1.0;
      betaMap.set(it.symbol, clamp(0.85 * rawB + 0.15 * 1.0, 0.1, 2.5));
    } else {
      betaMap.set(it.symbol, 1.0);
    }
  }
  return betaMap;
}

/**
 * 对多空权重做精确 BTC Beta 中性化：`sum(w_i * beta_i) = 0`，
 * 单侧总权钳制在 `[0.35, 0.65] * targetGross` 避免极端单边偏斜。
 */
export function betaNeutralizeLongShort(
  weights: ReadonlyMap<string, number>,
  betaMap: ReadonlyMap<string, number>,
  targetGross: number,
): Map<string, number> {
  let sumL = 0;
  let sumS = 0;
  let betaL = 0;
  let betaS = 0;
  for (const [s, w] of weights.entries()) {
    const b = betaMap.get(s) ?? 1.0;
    if (w > 0) {
      sumL += w;
      betaL += w * b;
    } else if (w < 0) {
      sumS += -w;
      betaS += -w * b;
    }
  }
  if (sumL <= 1e-9 || sumS <= 1e-9 || betaL <= 1e-6 || betaS <= 1e-6) {
    return new Map(weights);
  }
  const avgBL = betaL / sumL;
  const avgBS = betaS / sumS;
  const gL = clamp(
    targetGross * (avgBS / (avgBL + avgBS)),
    targetGross * 0.35,
    targetGross * 0.65,
  );
  const gS = targetGross - gL;
  const out = new Map<string, number>();
  for (const [s, w] of weights.entries()) {
    if (w > 0) out.set(s, (w / sumL) * gL);
    else if (w < 0) out.set(s, (w / sumS) * gS);
  }
  return out;
}

/**
 * 计算子组件 D1：`TBFA-48/72`（Taker-Buy Flow Acceleration，纯主动买入流加速度，严格因果）。
 */
export function computeTbfaSleeveWeights(input: {
  items: readonly FlowAttnSymbolInput[];
  k: number;
  prevHeldLongs?: readonly string[];
  prevHeldShorts?: readonly string[];
  params?: Partial<TbfaSleeveParams>;
}): TbfaSleeveResult {
  const cfg = { ...V5_TBFA_DEFAULTS, ...(input.params ?? {}) };
  const k = Math.max(1, Math.floor(input.k));
  const refOpenTime = resolveCrossSectionRefOpenTime(input.items, cfg.minBars);
  const ranked: Array<{
    symbol: string;
    score: number;
    volEff: number;
    invVol: number;
  }> = [];

  for (const item of input.items) {
    const rawBars = item.klines4h;
    if (!rawBars || rawBars.length < cfg.minBars) continue;
    const bars = sliceBarsUpToOpenTime(rawBars, refOpenTime);
    if (bars.length < cfg.minBars) continue;
    const volEff = computeEffectiveVol4h(bars);
    if (volEff === null) continue;

    const end = bars.length - 1;
    const endTs = bars[end]!.openTime;
    const baseCutoffTs = endTs - cfg.baseBars * FOUR_HOURS_MS;
    const w1CutoffTs = endTs - cfg.w1Bars * FOUR_HOURS_MS;
    const w2CutoffTs = cfg.w2Bars > 0 ? endTs - cfg.w2Bars * FOUR_HOURS_MS : w1CutoffTs;

    let bSum = 0;
    let bCnt = 0;
    let w1Sum = 0;
    let w1Cnt = 0;
    let w2Sum = 0;
    let w2Cnt = 0;
    for (let i = Math.max(0, end - cfg.baseBars - 4); i <= end; i += 1) {
      const bar = bars[i]!;
      if (bar.openTime <= baseCutoffTs) continue;
      const tbq = bar.takerBuyQuote;
      if (Number.isFinite(tbq) && (tbq as number) > 0) {
        const val = tbq as number;
        bSum += val;
        bCnt += 1;
        if (bar.openTime > w1CutoffTs) {
          w1Sum += val;
          w1Cnt += 1;
        }
        if (bar.openTime > w2CutoffTs) {
          w2Sum += val;
          w2Cnt += 1;
        }
      }
    }
    if (bCnt < Math.floor(cfg.baseBars * 0.5)) continue;
    const avgBase = bSum / bCnt;

    const m1 = w1Cnt >= Math.max(1, Math.floor(cfg.w1Bars * 0.75)) ? w1Sum / w1Cnt : NaN;
    const m2 =
      cfg.w2Bars > 0
        ? w2Cnt >= Math.max(1, Math.floor(cfg.w2Bars * 0.75))
          ? w2Sum / w2Cnt
          : NaN
        : m1;
    if (!Number.isFinite(m1) || !Number.isFinite(m2) || m1 <= 0 || m2 <= 0) continue;

    const score = 0.5 * Math.log(m1 / avgBase) + 0.5 * Math.log(m2 / avgBase);
    ranked.push({
      symbol: item.symbol,
      score,
      volEff,
      invVol: 1 / Math.max(volEff, MIN_BAR_VOL),
    });
  }

  ranked.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.symbol.localeCompare(b.symbol)));
  const n = ranked.length;
  const effK = Math.max(2, Math.min(k, Math.floor(n / 4)));
  const effHold = Math.max(effK, Math.min(Math.round(effK * cfg.holdMult), Math.floor(n * 0.45)));

  if (n < 2 * effK + 2) {
    return {
      weights: new Map(),
      heldLongs: [],
      heldShorts: [],
      diagnostics: ranked.map((r, idx) => ({
        symbol: r.symbol,
        score: r.score,
        volEff: r.volEff,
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

  const prevHeldLongs = input.prevHeldLongs ?? [];
  const prevHeldShorts = input.prevHeldShorts ?? [];
  const prevLongSet = new Set(prevHeldLongs);
  const prevShortSet = new Set(prevHeldShorts);

  const nextL = new Set<string>();
  const nextS = new Set<string>();
  for (const sym of prevHeldLongs) {
    const idx = rankMap.get(sym);
    if (idx !== undefined && idx < effHold && nextL.size < effK) nextL.add(sym);
  }
  for (const sym of prevHeldShorts) {
    const idx = rankMap.get(sym);
    if (idx !== undefined && idx >= n - effHold && !nextL.has(sym) && nextS.size < effK) {
      nextS.add(sym);
    }
  }
  for (let i = 0; i < n && nextL.size < effK; i += 1) {
    const sym = ranked[i]!.symbol;
    if (!nextS.has(sym)) nextL.add(sym);
  }
  for (let i = n - 1; i >= 0 && nextS.size < effK; i -= 1) {
    const sym = ranked[i]!.symbol;
    if (!nextL.has(sym)) nextS.add(sym);
  }

  const longs = [...nextL].map((s) => rowMap.get(s)!);
  const shorts = [...nextS].map((s) => rowMap.get(s)!);
  const weights = new Map<string, number>();
  const half = cfg.baseGross / 2;
  if (longs.length > 0 && shorts.length > 0) {
    const wL = waterfillLegWeights(longs, Math.min(0.45, cfg.capMult / longs.length));
    const wS = waterfillLegWeights(shorts, Math.min(0.45, cfg.capMult / shorts.length));
    for (const [s, sh] of wL.entries()) weights.set(s, +sh * half);
    for (const [s, sh] of wS.entries()) weights.set(s, -sh * half);
  }

  const diagnostics: TbfaDiagnosticRow[] = ranked.map((r, idx) => {
    const w = weights.get(r.symbol) ?? 0;
    let hysteresis: TbfaDiagnosticRow['hysteresis'] = 'none';
    if (nextL.has(r.symbol)) {
      hysteresis = prevLongSet.has(r.symbol) ? 'kept' : 'entered';
    } else if (nextS.has(r.symbol)) {
      hysteresis = prevShortSet.has(r.symbol) ? 'kept' : 'entered';
    } else if (prevLongSet.has(r.symbol) || prevShortSet.has(r.symbol)) {
      hysteresis = 'exited';
    }
    return {
      symbol: r.symbol,
      score: r.score,
      volEff: r.volEff,
      rankDesc: idx,
      weight: w,
      hysteresis,
    };
  });

  return {
    weights,
    heldLongs: [...nextL],
    heldShorts: [...nextS],
    diagnostics,
    eligibleCount: n,
  };
}

/**
 * 计算子组件 D2：`Engine E`（Beta-Zero 跨截面注意力-波动率突破 StatArb，严格因果）。
 */
export function computeEngineEAttentionVolWeights(input: {
  items: readonly FlowAttnSymbolInput[];
  k: number;
  btcKlines4h?: readonly Kline[] | null;
  prevWeights?: ReadonlyMap<string, number> | null;
  stoppedSymbols?: ReadonlySet<string> | null;
  fastBars?: number;
  slowBars?: number;
  wUpVol?: number;
  wVolRatio?: number;
  smoothAlpha?: number;
  betaNeutral?: boolean;
  baseGross?: number;
  minBars?: number;
}): EngineESleeveResult {
  const fastBars = input.fastBars ?? V5_ENGINE_E_DEFAULTS.fastBars;
  const slowBars = input.slowBars ?? V5_ENGINE_E_DEFAULTS.slowBars;
  const wUpVol = input.wUpVol ?? V5_ENGINE_E_DEFAULTS.wUpVol;
  const wVolRatio = input.wVolRatio ?? V5_ENGINE_E_DEFAULTS.wVolRatio;
  const smoothAlpha = input.smoothAlpha ?? V5_ENGINE_E_DEFAULTS.smoothAlpha;
  const betaNeutral = input.betaNeutral ?? V5_ENGINE_E_DEFAULTS.betaNeutral;
  const baseGross = input.baseGross ?? V5_ENGINE_E_DEFAULTS.baseGross;
  const minBars = input.minBars ?? V5_ENGINE_E_DEFAULTS.minBars;
  const k = Math.max(1, Math.floor(input.k));

  const minReqBars = Math.max(minBars, slowBars + 1);
  const btcBarsForRef =
    input.btcKlines4h ??
    input.items.find((it) => normalizeSymbol(it.symbol) === 'BTCUSDT')?.klines4h ??
    null;
  const refOpenTime = resolveCrossSectionRefOpenTime(input.items, minReqBars, btcBarsForRef);

  const rows: Array<{
    symbol: string;
    upVolSurge: number;
    volRatio: number;
    volEff: number;
    invVol: number;
    score: number;
  }> = [];

  for (const item of input.items) {
    const rawBars = item.klines4h;
    if (!rawBars || rawBars.length < minReqBars) continue;
    const bars = sliceBarsUpToOpenTime(rawBars, refOpenTime);
    if (bars.length < minReqBars) continue;
    const vol20d = computeRealizedVolNd4h(bars, slowBars, Math.floor(slowBars * 0.5));
    if (vol20d === null) continue;
    const vol5d = computeRealizedVolNd4h(bars, fastBars, Math.floor(fastBars * 0.75));
    if (vol5d === null) continue;
    const volEff = Math.max(vol5d, vol20d, MIN_BAR_VOL);

    const end = bars.length - 1;
    const endTs = bars[end]!.openTime;
    const fastCutoffTs = endTs - fastBars * FOUR_HOURS_MS;
    const slowCutoffTs = endTs - slowBars * FOUR_HOURS_MS;
    let uF = 0;
    let uS = 0;
    for (let i = Math.max(1, end - slowBars - 4); i <= end; i += 1) {
      const cur = bars[i]!;
      const prev = bars[i - 1]!;
      if (cur.openTime <= slowCutoffTs) continue;
      const dt = cur.openTime - prev.openTime;
      if (dt <= 0 || dt > MAX_CONSECUTIVE_BAR_GAP_MS) continue;
      if (cur.close > prev.close) {
        const qv = Math.max(0, Number.isFinite(cur.quoteVolume) ? cur.quoteVolume : 0);
        uS += qv;
        if (cur.openTime > fastCutoffTs) uF += qv;
      }
    }
    const upVolSurge = uS > 0 ? Math.log(Math.max(0.1, (uF / fastBars) / (uS / slowBars))) : 0;
    const volRatio = vol5d / Math.max(vol20d, MIN_BAR_VOL);
    rows.push({
      symbol: item.symbol,
      upVolSurge,
      volRatio,
      volEff,
      invVol: 1 / volEff,
      score: 0,
    });
  }

  const n = rows.length;
  const effK = Math.max(2, Math.min(k, Math.floor(n / 4)));
  if (n < 2 * effK + 2) {
    return { weights: new Map(), diagnostics: [], eligibleCount: n };
  }

  const zU = zNormScores(rows.map((r) => r.upVolSurge));
  const zV = zNormScores(rows.map((r) => r.volRatio));
  for (let i = 0; i < n; i += 1) {
    rows[i]!.score = wUpVol * zU[i]! + wVolRatio * zV[i]!;
  }
  rows.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.symbol.localeCompare(b.symbol)));

  const topN = Math.min(Math.floor(n / 3), effK + 3);
  const ls = rows.slice(0, topN).filter((r) => r.score > 0.20);
  const ss = rows.slice(n - topN).filter((r) => r.score < -0.20);
  let rawW = new Map<string, number>();
  if (ls.length >= 2 && ss.length >= 2) {
    const wL = waterfillLegWeights(
      ls.map((r) => ({ symbol: r.symbol, invVol: r.score * r.invVol })),
      Math.min(0.45, 1.35 / ls.length),
    );
    const wS = waterfillLegWeights(
      ss.map((r) => ({ symbol: r.symbol, invVol: -r.score * r.invVol })),
      Math.min(0.45, 1.35 / ss.length),
    );
    for (const [s, sh] of wL.entries()) rawW.set(s, +sh * (baseGross / 2));
    for (const [s, sh] of wS.entries()) rawW.set(s, -sh * (baseGross / 2));
  }

  if (smoothAlpha < 1.0 && input.prevWeights && input.prevWeights.size > 0) {
    const eligSet = new Set(rows.map((r) => r.symbol));
    const sm = new Map<string, number>();
    let gross = 0;
    const unionSyms = new Set<string>([...rawW.keys(), ...input.prevWeights.keys()]);
    for (const s of unionSyms) {
      if ((input.stoppedSymbols && input.stoppedSymbols.has(s)) || !eligSet.has(s)) continue;
      const w = smoothAlpha * (rawW.get(s) ?? 0) + (1 - smoothAlpha) * (input.prevWeights.get(s) ?? 0);
      if (Math.abs(w) > 0.015) {
        sm.set(s, w);
        gross += Math.abs(w);
      }
    }
    if (gross > 1e-6) {
      rawW = new Map<string, number>();
      for (const [s, w] of sm.entries()) rawW.set(s, (w / gross) * baseGross);
    }
  }

  const btcBars =
    input.btcKlines4h ??
    input.items.find((it) => normalizeSymbol(it.symbol) === 'BTCUSDT')?.klines4h ??
    null;
  const betaMap = computeCausalBtcBetaMap(input.items, btcBars, slowBars);
  const finalWeights =
    betaNeutral && rawW.size >= 2 ? betaNeutralizeLongShort(rawW, betaMap, baseGross) : rawW;

  const diagnostics: EngineEDiagnosticRow[] = rows.map((r) => ({
    symbol: r.symbol,
    upVolSurge: r.upVolSurge,
    volRatio: r.volRatio,
    score: r.score,
    volEff: r.volEff,
    beta20d: betaMap.get(r.symbol) ?? 1.0,
    weight: finalWeights.get(r.symbol) ?? 0,
  }));

  return { weights: finalWeights, diagnostics, eligibleCount: n };
}

/**
 * 计算 V5 统一引擎 D（量价秩序流突破：`50% TBFA-48/72 + 50% Engine E`，严格因果，0 额外 API）。
 */
export function computeFlowAttnSleeveWeights(input: {
  items: readonly FlowAttnSymbolInput[];
  k: number;
  btcKlines4h?: readonly Kline[] | null;
  prevHeldTbfaLongs?: readonly string[];
  prevHeldTbfaShorts?: readonly string[];
  prevEngineEWeights?: ReadonlyMap<string, number> | null;
  stoppedSymbols?: ReadonlySet<string> | null;
  tbfaWeight?: number;
  engineEWeight?: number;
  baseGross?: number;
  minBars?: number;
}): FlowAttnSleeveResult {
  const baseGross = input.baseGross ?? V5_FLOW_ATTN_BASE_GROSS;
  const stopped = input.stoppedSymbols ?? null;
  const prevTbfaL = (input.prevHeldTbfaLongs ?? []).filter(
    (s) => !stopped || !stopped.has(s),
  );
  const prevTbfaS = (input.prevHeldTbfaShorts ?? []).filter(
    (s) => !stopped || !stopped.has(s),
  );

  const tbfa = computeTbfaSleeveWeights({
    items: input.items,
    k: input.k,
    prevHeldLongs: prevTbfaL,
    prevHeldShorts: prevTbfaS,
    params: {
      baseGross,
      ...(input.minBars !== undefined ? { minBars: input.minBars } : {}),
    },
  });

  const engineE = computeEngineEAttentionVolWeights({
    items: input.items,
    k: input.k,
    btcKlines4h: input.btcKlines4h,
    prevWeights: input.prevEngineEWeights,
    stoppedSymbols: stopped,
    baseGross,
    ...(input.minBars !== undefined ? { minBars: input.minBars } : {}),
  });

  const rawWT = input.tbfaWeight ?? 0.5;
  const rawWE = input.engineEWeight ?? 0.5;
  const hasTbfa = tbfa.weights.size > 0 && rawWT > 0;
  const hasEngE = engineE.weights.size > 0 && rawWE > 0;

  const weights = new Map<string, number>();
  if (hasTbfa && hasEngE) {
    const denom = rawWT + rawWE;
    const wT = rawWT / denom;
    const wE = rawWE / denom;
    for (const [s, w] of tbfa.weights.entries()) {
      weights.set(s, (weights.get(s) ?? 0) + wT * w);
    }
    for (const [s, w] of engineE.weights.entries()) {
      weights.set(s, (weights.get(s) ?? 0) + wE * w);
    }
  } else if (hasTbfa) {
    for (const [s, w] of tbfa.weights.entries()) weights.set(s, w);
  } else if (hasEngE) {
    for (const [s, w] of engineE.weights.entries()) weights.set(s, w);
  }

  for (const [s, w] of [...weights.entries()]) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-8) weights.delete(s);
  }

  return {
    weights,
    tbfaWeights: tbfa.weights,
    engineEWeights: engineE.weights,
    heldTbfaLongs: tbfa.heldLongs,
    heldTbfaShorts: tbfa.heldShorts,
    eligibleCount: Math.max(tbfa.eligibleCount, engineE.eligibleCount),
  };
}
