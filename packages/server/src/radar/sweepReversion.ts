/**
 * 正交震荡剧本 B：箱体扫损回收反转内核（`packages/server/src/radar/sweepReversion.ts`）
 *
 * 与 `ai500.ts` `squeeze`（依赖极端费率/强平）正交分工：
 *   - 核心信号为纯 15m 已收盘 K 线 + `takerBuyQuote`（严格零前视，可离线独立回测）；
 *   - 可选叠加 `!forceOrder@arr` 1h 强平偏斜度作为加分增强（缺失时无缝降级）；
 *   - 多空严格对称，严禁在 `dead_chop` 触发，严禁在 `trend_bull`/`trend_bear` 中逆势触发。
 */

import type { Kline } from '@aq/shared';

import type { MarketRegimeV2 } from '../managed/eventGate.js';
import { atr, last } from '../market/indicators.js';
import { computeVolumeProfile } from './volumeProfile.js';

/* -------------------------------------------------------------------------- */
/*  Constants & Public Types                                                   */
/* -------------------------------------------------------------------------- */

export const SWEEP_BOX_LOOKBACK_BARS = 20;
export const SWEEP_MIN_WICK_RATIO = 0.42;
export const SWEEP_MIN_VOL_RATIO = 1.4;
export const SWEEP_LOCAL_ER_MAX = 0.32;
export const SWEEP_MIN_TARGET_ATR = 2.0;
export const SWEEP_STOP_EXTRA_ATR = 0.4;
export const SWEEP_MIN_RR = 1.8;
export const SWEEP_MAX_RR = 2.5;
export const SWEEP_TIME_STOP_HOURS = 8;

export interface SweepReversionInput {
  symbol: string;
  klines15m: readonly Kline[];
  klines4h?: readonly Kline[];
  marketRegime?: MarketRegimeV2 | null;
  /** 可选 1h 强平偏斜度 ∈ [-1, 1]：(shortLiqUsd - longLiqUsd) / totalLiqUsd。 */
  liquidationImbalance1h?: number | null;
  /** 可选当前时间戳（ms）：仅消费 `closeTime <= nowMs` 的已收盘 K 线，严格零前视。 */
  nowMs?: number;
  /** 最低触发总分（默认 62）。 */
  minScore?: number;
}

export interface SweepReversionSignal {
  symbol: string;
  side: 'long' | 'short';
  score: number;
  stopLoss: number;
  takeProfit: number;
  stopDistancePct: number;
  rrRatio: number;
  timeStopHours: 8;
  playbook: 'sweep_reversion';
  reason: string;
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function roundPrice(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1000) return Math.round(v * 100) / 100;
  if (v >= 10) return Math.round(v * 10_000) / 10_000;
  if (v >= 1) return Math.round(v * 100_000) / 100_000;
  return Math.round(v * 1_000_000) / 1_000_000;
}

function safeQuoteVolume(k: Kline): number {
  if (Number.isFinite(k.quoteVolume) && k.quoteVolume >= 0) return k.quoteVolume;
  if (Number.isFinite(k.volume) && k.volume >= 0 && Number.isFinite(k.close) && k.close > 0) {
    return k.volume * k.close;
  }
  return 0;
}

function barTakerBuyRatio(k: Kline): number | null {
  if (Number.isFinite(k.quoteVolume) && k.quoteVolume > 0 && Number.isFinite(k.takerBuyQuote)) {
    return clamp(k.takerBuyQuote / k.quoteVolume, 0, 1);
  }
  if (Number.isFinite(k.volume) && k.volume > 0 && Number.isFinite(k.takerBuyBase)) {
    return clamp(k.takerBuyBase / k.volume, 0, 1);
  }
  return null;
}

function filterClosedValidBars(klines: readonly Kline[], nowMs?: number): Kline[] {
  const out: Kline[] = [];
  for (const k of klines) {
    if (
      !Number.isFinite(k.open) ||
      !Number.isFinite(k.high) ||
      !Number.isFinite(k.low) ||
      !Number.isFinite(k.close) ||
      k.open <= 0 ||
      k.high <= 0 ||
      k.low <= 0 ||
      k.close <= 0 ||
      k.high < k.low
    ) {
      continue;
    }
    if (nowMs !== undefined && Number.isFinite(nowMs) && k.closeTime > nowMs) continue;
    out.push(k);
  }
  return out;
}

/** 计算 Kaufman 效率比 ER ∈ [0, 1]（严格零前视）。 */
export function computeEfficiencyRatio(
  klines: readonly Kline[],
  lookback = 12,
  nowMs?: number,
): number | null {
  const bars = filterClosedValidBars(klines, nowMs);
  const lb = Math.max(4, Math.min(30, Math.floor(lookback)));
  if (bars.length < lb + 1) return null;
  const end = bars[bars.length - 1]!.close;
  const start = bars[bars.length - 1 - lb]!.close;
  let pathSum = 0;
  for (let i = bars.length - lb; i < bars.length; i += 1) {
    pathSum += Math.abs(bars[i]!.close - bars[i - 1]!.close);
  }
  if (!(pathSum > 0)) return 0;
  return clamp(Math.abs(end - start) / pathSum, 0, 1);
}

/* -------------------------------------------------------------------------- */
/*  Core Detector (Pure, Zero-Lookahead, Symmetric)                            */
/* -------------------------------------------------------------------------- */

/**
 * 识别 15m 箱体扫损回收反转信号（多空对称，纯函数零 I/O）。
 * 未满足任一结构、环境或空间条件时返回 `null`。
 */
export function detectSweepReversion(input: SweepReversionInput): SweepReversionSignal | null {
  const regime = input.marketRegime ?? null;
  if (regime === 'dead_chop') return null;

  const k15 = filterClosedValidBars(input.klines15m, input.nowMs);
  if (k15.length < SWEEP_BOX_LOOKBACK_BARS + 1) return null;

  // 环境门禁：需处于全市场活跃震荡（range_active）或个币 4h 局部箱体（ER < 0.32）
  const localEr4h =
    input.klines4h && input.klines4h.length > 0
      ? computeEfficiencyRatio(input.klines4h, 12, input.nowMs)
      : null;
  const isMarketRange = regime === 'range_active';
  const hasLocalBox = localEr4h !== null && localEr4h < SWEEP_LOCAL_ER_MAX;
  if (!isMarketRange && !hasLocalBox) return null;

  const signalBar = k15[k15.length - 1]!;
  const prevBar = k15[k15.length - 2]!;
  const boxBars = k15.slice(-(SWEEP_BOX_LOOKBACK_BARS + 1), -1);

  const range = signalBar.high - signalBar.low;
  if (!(range > 0)) return null;

  const boxHigh = Math.max(...boxBars.map((k) => k.high));
  const boxLow = Math.min(...boxBars.map((k) => k.low));
  if (!(boxHigh > boxLow)) return null;

  const upperWickRatio = clamp(
    (signalBar.high - Math.max(signalBar.open, signalBar.close)) / range,
    0,
    1,
  );
  const lowerWickRatio = clamp(
    (Math.min(signalBar.open, signalBar.close) - signalBar.low) / range,
    0,
    1,
  );
  const closeFromHighRatio = clamp((signalBar.high - signalBar.close) / range, 0, 1);
  const closeFromLowRatio = clamp((signalBar.close - signalBar.low) / range, 0, 1);

  const sweptHighAndReclaimed =
    signalBar.high > boxHigh &&
    signalBar.close < boxHigh &&
    upperWickRatio >= SWEEP_MIN_WICK_RATIO &&
    closeFromHighRatio >= 0.55;

  const sweptLowAndReclaimed =
    signalBar.low < boxLow &&
    signalBar.close > boxLow &&
    lowerWickRatio >= SWEEP_MIN_WICK_RATIO &&
    closeFromLowRatio >= 0.55;

  // 若同一根巨幅画门线同时刺破上下沿，直接放弃避免双向扫损噪音
  if (sweptHighAndReclaimed === sweptLowAndReclaimed) return null;

  const side: 'long' | 'short' = sweptLowAndReclaimed ? 'long' : 'short';
  const dir = side === 'long' ? 1 : -1;

  // 趋势市中严格禁止逆势触发
  if (regime === 'trend_bull' && side === 'short') return null;
  if (regime === 'trend_bear' && side === 'long') return null;

  // 量能 / Taker 主动流拐头确认（至少满足其一）
  const avgVol20 =
    boxBars.reduce((s, k) => s + safeQuoteVolume(k), 0) / boxBars.length;
  const volRatio15m = avgVol20 > 0 ? safeQuoteVolume(signalBar) / avgVol20 : 1;
  const volConfirmed = volRatio15m >= SWEEP_MIN_VOL_RATIO;

  const buyRatioLast = barTakerBuyRatio(signalBar);
  const buyRatioPrev = barTakerBuyRatio(prevBar);
  const takerTurnConfirmed =
    buyRatioLast !== null &&
    (side === 'long'
      ? buyRatioLast >= 0.54 ||
        (buyRatioPrev !== null && buyRatioLast >= 0.52 && buyRatioLast - buyRatioPrev >= 0.03)
      : buyRatioLast <= 0.46 ||
        (buyRatioPrev !== null && buyRatioLast <= 0.48 && buyRatioPrev - buyRatioLast >= 0.03));

  if (!volConfirmed && !takerTurnConfirmed) return null;

  // Wilder ATR(14) 与止损/目标几何
  const atrSeries = atr(k15, Math.min(14, Math.max(5, k15.length - 1)));
  const atrVal = last(atrSeries);
  if (atrVal === null || !Number.isFinite(atrVal) || atrVal <= 0) return null;

  const entry = signalBar.close;
  const stopLossRaw =
    side === 'long'
      ? signalBar.low - SWEEP_STOP_EXTRA_ATR * atrVal
      : signalBar.high + SWEEP_STOP_EXTRA_ATR * atrVal;
  const stopDist = dir * (entry - stopLossRaw);
  if (!(stopDist > 0) || !Number.isFinite(stopDist)) return null;
  const stopDistancePct = (stopDist / entry) * 100;

  // 筹码中轴 POC / 对侧 VA 目标空间评估（仅使用箱体 20 根，零前视）
  const vp = computeVolumeProfile(boxBars, entry);
  const boxMid = (boxHigh + boxLow) / 2;
  const pocTarget = vp && Number.isFinite(vp.poc) ? vp.poc : boxMid;
  const oppVaTarget = vp
    ? side === 'long'
      ? vp.vah
      : vp.val
    : side === 'long'
      ? boxHigh
      : boxLow;

  const pocDist = dir * (pocTarget - entry);
  const oppVaDist = dir * (oppVaTarget - entry);
  const bestSpace = Math.max(pocDist, oppVaDist);

  // 距 POC / 对侧 VA 目标空间至少 2.0×ATR15m，且满足 1.8R 可达性（绝不把 TP 虚构到箱体外）
  if (bestSpace < SWEEP_MIN_TARGET_ATR * atrVal) return null;
  if (bestSpace < SWEEP_MIN_RR * stopDist) return null;

  const usePoc = pocDist >= SWEEP_MIN_TARGET_ATR * atrVal && pocDist >= SWEEP_MIN_RR * stopDist;
  const anchorLabel = usePoc ? 'POC' : side === 'long' ? 'VAH' : 'VAL';
  const anchorDist = usePoc ? pocDist : oppVaDist;
  const targetDist = clamp(anchorDist, SWEEP_MIN_RR * stopDist, SWEEP_MAX_RR * stopDist);
  const takeProfitRaw = entry + dir * targetDist;
  const rrRatio = targetDist / stopDist;

  // 综合评分（纯 15m 结构 + 量能 + Taker + 空间 + 环境 + 可选强平流加分）
  const wickRatio = side === 'long' ? lowerWickRatio : upperWickRatio;
  const sweepDepthAtr =
    side === 'long' ? (boxLow - signalBar.low) / atrVal : (signalBar.high - boxHigh) / atrVal;

  let score = 52;
  score += wickRatio >= 0.65 ? 12 : wickRatio >= 0.52 ? 8 : 4;
  if (sweepDepthAtr >= 0.25) score += 6;
  if (volRatio15m >= 2.2) score += 12;
  else if (volRatio15m >= 1.8) score += 9;
  else if (volRatio15m >= SWEEP_MIN_VOL_RATIO) score += 6;

  if (takerTurnConfirmed) {
    const strongTaker =
      buyRatioLast !== null && (side === 'long' ? buyRatioLast >= 0.56 : buyRatioLast <= 0.44);
    score += strongTaker ? 8 : 4;
  }

  score += bestSpace >= 3.0 * atrVal ? 8 : 4;
  if (isMarketRange && hasLocalBox) score += 6;
  else score += 3;

  const liqImb =
    input.liquidationImbalance1h !== undefined &&
    input.liquidationImbalance1h !== null &&
    Number.isFinite(input.liquidationImbalance1h)
      ? clamp(input.liquidationImbalance1h, -1, 1)
      : null;
  let liqNote = '';
  if (liqImb !== null) {
    const alignedLiq = liqImb * dir;
    if (alignedLiq >= 0.35) {
      score += 8;
      liqNote = ` · 强平共振(${liqImb >= 0 ? '+' : ''}${Math.round(liqImb * 100)}%)`;
    } else if (alignedLiq >= 0.15) {
      score += 4;
      liqNote = ` · 强平轻度共振`;
    }
  }

  const finalScore = Math.round(clamp(score, 0, 100));
  const minScore = input.minScore ?? 62;
  if (finalScore < minScore) return null;

  const dirCn = side === 'long' ? '扫低回收做多' : '扫高回收做空';
  const confirmParts: string[] = [];
  if (volConfirmed) confirmParts.push(`放量${volRatio15m.toFixed(1)}x`);
  if (takerTurnConfirmed && buyRatioLast !== null) {
    confirmParts.push(
      side === 'long'
        ? `主动买${Math.round(buyRatioLast * 100)}%`
        : `主动卖${Math.round((1 - buyRatioLast) * 100)}%`,
    );
  }
  const erText = localEr4h !== null ? ` · 4hER=${localEr4h.toFixed(2)}` : '';
  const reason =
    `${dirCn}(影线${Math.round(wickRatio * 100)}%, ${confirmParts.join('+')}, ` +
    `目标${anchorLabel} ${(bestSpace / atrVal).toFixed(1)}×ATR/${round2(rrRatio).toFixed(2)}R${erText}${liqNote})`;

  return {
    symbol: input.symbol,
    side,
    score: finalScore,
    stopLoss: roundPrice(stopLossRaw),
    takeProfit: roundPrice(takeProfitRaw),
    stopDistancePct: round2(stopDistancePct),
    rrRatio: round2(rrRatio),
    timeStopHours: SWEEP_TIME_STOP_HOURS,
    playbook: 'sweep_reversion',
    reason,
  };
}
