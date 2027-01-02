/**
 * 动量狙击（v2.0）入场前 6 点微观盘口与大盘节拍门禁（`packages/server/src/sniper/microstructure.ts`）
 *
 * 完整量化实现 V2 Playbook §3.2 必过 6 点核查清单：
 *   1. 纸薄盘口硬拒（Top-20 合并深度 < $12,000 或点差 > 10 bps；细跳动币自动扩容至 Top-50 复核防误杀）；
 *   2. 反向厚卖/买墙 + 连续 1H 拒绝长影线硬拒（多头 Top-20 Imb < -25% 且近 3 根 1H 出现 ≥2 根 ≥45% 上影线，或极端卖墙 < -55%）；
 *   3. BTC 实时急砸/轧空节拍门禁（BTC 当根 15m 急跌或 1H+15m 同步转红时禁做多接飞刀；反之禁逆势摸顶空）；
 *   4. 死水横盘盒与拥挤资金费硬拒（|eff15m| < 0.05 或空头资金费 < -0.03% / 多头 > +0.06%）；
 *   5. 现货领涨负基差（mark < index）与顺向厚盘口高信念加分（提升排序优先级）。
 */

import type { Kline } from '@aq/shared';
import { estimateBookSlippage, type OrderBookDepthSnapshot } from '../binance/market.js';
import type { BinanceOpenInterestHist } from '../binance/types.js';
import type { MarketPort } from '../market/port.js';
import { sniperRsi, type SniperBtcContext, type SniperRadarHit } from './radar.js';

export interface SniperMicrostructureCheck {
  name: string;
  pass: boolean;
  detail: string;
}

/** 实时 L2 价带深度、冲击滑点、1m/5m 主动买卖流与资金费倒计时分析包（1:1 对齐并超越原版 `microstructure.mjs`）。 */
export interface SniperOrderbookMicrostructureAnalysis {
  depthBands: {
    bidUsd5bps: number;
    askUsd5bps: number;
    totalUsd5bps: number;
    imb5bpsPct: number;
    bidUsd10bps: number;
    askUsd10bps: number;
    totalUsd10bps: number;
    imb10bpsPct: number;
  } | null;
  impactSlippage: {
    refNotionalUsd: number;
    longSlipBps: number;
    shortSlipBps: number;
    longThinLevel: 'ok' | 'caution' | 'thin';
    shortThinLevel: 'ok' | 'caution' | 'thin';
  } | null;
  markVsLastBps: number | null;
  shortTermFlow: {
    source: 'agg_trades' | 'kline_1m';
    delta1mPct: number | null;
    delta5mPct: number | null;
    takerBuyShare1mPct: number | null;
    takerBuyShare5mPct: number | null;
    vol1mUsd: number | null;
    vol5mUsd: number | null;
  } | null;
  fundingCountdown: {
    fundingPct: number | null;
    nextFundingTimeMs: number | null;
    minutesToFunding: number | null;
    hardAlertLong: boolean;
    hardAlertShort: boolean;
    alertText: string | null;
  };
  oiDynamics: {
    latestOiUsd: number | null;
    oiChange1hPct: number | null;
    oiChange4hPct: number | null;
  };
}

/** H2 纯算法结构门禁可配置选项（离线消融与生产共用单一真相）。 */
export interface SniperMicrostructureGateOptions {
  /** 单根 1H 极端逆向拒收影线拦截阈值（例如 `0.65` = 单根 ≥65% 逆向影线即拦；`0` 关闭）。 */
  singleOpposingWickThreshold?: number;
  /** 1D/4H 关键阻力/支撑距最低 R 倍数（`< minPivotHeadroomR` 拦截；`0` 关闭）。 */
  minPivotHeadroomR?: number;
  /** 4H RSI 极端过热拦截上限（多头 `> maxRsi4h`，空头 `< 100 - maxRsi4h`；`0` 关闭）。 */
  maxRsi4h?: number;
  /** 15m 主动买盘占比（做多下限 / 做空 `1 - min` 上限）衰减拦截（例如 `0.45`；`0` 关闭）。 */
  minTakerShare15m?: number;
  /** BTC 4H 低效死水震荡门禁（`|btcContext.eff4h| < minBtc4hEff` 且 `bias4h==='M'` 时拦截；`0` 关闭）。 */
  minBtc4hEffInChop?: number;
  /** 候选标的可选 1D K 线（用于计算 1D/4H 关键枢轴距）。 */
  k1d?: readonly Kline[];
  /** 可选：单笔预期止损距离百分比（用于把枢轴阻力距换算为 R 倍数，缺省按 `max(2.0, atr1hPct * 1.05)`）。 */
  estSlPct?: number;
}

export interface SniperMicrostructureVerdict {
  approved: boolean;
  /** 仅针对纸薄盘口（<$12k）与极端点差（>10 bps）的物理硬地板：AI 指挥官模式下只用此地板预过滤垃圾币，避免漏掉可 WAIT/限价回踩的潜力标的。 */
  liquiditySafe: boolean;
  liquidityRejectReasons: string[];
  rejectReasons: string[];
  bonusScore: number;
  adjustedScore: number;
  top20DepthUsd: number | null;
  top20Imb: number | null;
  spreadBps: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  depth: OrderBookDepthSnapshot | null;
  checks: SniperMicrostructureCheck[];
}

export const SNIPER_MIN_TOP20_DEPTH_USD = 12_000;
export const SNIPER_MAX_SPREAD_BPS = 10;

/**
 * 5-Universe 严格零前视离线 WFO/OOS 验证通过的长横盘时间衰减默认参数：
 * 持仓 6h 仍处于 `INITIAL` 且最高顺向浮盈 `< 0.8R` 时触发（`close` 模式 5/5 宇宙 PF/收益/回撤全胜；
 * `tighten_sl` 至 `0.5R` 模式同样 5/5 宇宙全胜，实盘与回测共用单一纯函数真相）。
 */
export const SNIPER_STALE_TIME_STOP_HOURS = 6;
export const SNIPER_STALE_TIME_STOP_MIN_MFE_R = 0.8;
export const SNIPER_STALE_SL_TIGHTEN_R = 0.5;

export interface SniperStaleDecayInput {
  stage: 'INITIAL' | 'TP1_BANKED_BE' | 'SHELF2_LOCKED_TP1';
  side: 'long' | 'short';
  openedAtMs: number;
  nowMs: number;
  peakMfeR: number;
  entryPrice: number;
  initialSl: number;
  currentSl: number;
  markPrice: number;
  alreadyDecayed?: boolean;
  maxHours?: number;
  minMfeR?: number;
  action?: 'close' | 'tighten_sl' | 'reduce_half';
  tightenSlR?: number;
}

export interface SniperStaleDecayVerdict {
  triggered: boolean;
  action: 'none' | 'close' | 'tighten_sl' | 'reduce_half';
  heldHours: number;
  newStopLoss: number | null;
  reason: string | null;
}

/**
 * 评估处于 `INITIAL` 阶段的慢仓是否触发长横盘时间衰减保护（生产 30s 守卫与离线 `sniperReplay` 共用单一真相）。
 */
export function evaluateSniperStalePositionDecay(
  input: SniperStaleDecayInput,
): SniperStaleDecayVerdict {
  const {
    stage,
    side,
    openedAtMs,
    nowMs,
    peakMfeR,
    entryPrice,
    initialSl,
    currentSl,
    markPrice,
    alreadyDecayed = false,
    maxHours = SNIPER_STALE_TIME_STOP_HOURS,
    minMfeR = SNIPER_STALE_TIME_STOP_MIN_MFE_R,
    action = 'close',
    tightenSlR = SNIPER_STALE_SL_TIGHTEN_R,
  } = input;

  const heldHours =
    openedAtMs > 0 && nowMs > openedAtMs ? (nowMs - openedAtMs) / 3_600_000 : 0;
  if (
    stage !== 'INITIAL' ||
    alreadyDecayed ||
    !(maxHours > 0) ||
    heldHours < maxHours ||
    peakMfeR >= minMfeR
  ) {
    return {
      triggered: false,
      action: 'none',
      heldHours: Number(heldHours.toFixed(2)),
      newStopLoss: null,
      reason: null,
    };
  }

  if (action === 'tighten_sl') {
    const slAbs = Math.abs(entryPrice - initialSl);
    const isLong = side === 'long';
    const tightSl = isLong ? entryPrice - slAbs * tightenSlR : entryPrice + slAbs * tightenSlR;
    const validSide =
      slAbs > 0 &&
      (isLong
        ? tightSl < markPrice && tightSl > currentSl
        : tightSl > markPrice && tightSl < currentSl);
    return {
      triggered: true,
      action: 'tighten_sl',
      heldHours: Number(heldHours.toFixed(2)),
      newStopLoss: validSide ? tightSl : null,
      reason: `长横盘时间衰减：持仓 ${heldHours.toFixed(1)}h 最高浮盈仅 ${peakMfeR.toFixed(2)}R (<${minMfeR}R)，收紧止损至 ${tightenSlR}R`,
    };
  }

  return {
    triggered: true,
    action,
    heldHours: Number(heldHours.toFixed(2)),
    newStopLoss: null,
    reason:
      action === 'close'
        ? `长横盘时间止损：持仓 ${heldHours.toFixed(1)}h 仍处 INITIAL 且最高浮盈仅 ${peakMfeR.toFixed(2)}R (<${minMfeR}R)，主动平仓释放槽位与热力`
        : `长横盘时间衰减：持仓 ${heldHours.toFixed(1)}h 最高浮盈仅 ${peakMfeR.toFixed(2)}R (<${minMfeR}R)，主动减仓 50% 降险`,
  };
}

function sumLevelNotional(levels: ReadonlyArray<[number, number]>, limit: number): number {
  let total = 0;
  const n = Math.min(levels.length, limit);
  for (let i = 0; i < n; i += 1) {
    const [p, q] = levels[i]!;
    if (Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0) {
      total += p * q;
    }
  }
  return total;
}

/** 统计最近 N 根已收盘 1H K 线的逆向拒绝长影线次数（影线占比 ≥ 阈值）。 */
export function countOpposing1hRejectionWicks(
  k1h: readonly Kline[],
  side: 'long' | 'short',
  lookbackClosed = 3,
  threshold = 0.45,
): number {
  if (k1h.length < 2) return 0;
  // 排除最后一根未收盘 K 线
  const closed = k1h.slice(0, -1).slice(-lookbackClosed);
  let count = 0;
  for (const k of closed) {
    const range = k.high - k.low;
    if (!(range > 0)) continue;
    if (side === 'long') {
      const upperWickPct = (k.high - Math.max(k.open, k.close)) / range;
      if (upperWickPct >= threshold) count += 1;
    } else {
      const lowerWickPct = (Math.min(k.open, k.close) - k.low) / range;
      if (lowerWickPct >= threshold) count += 1;
    }
  }
  return count;
}

/** 检测最近 N 根已收盘 1H K 线（含最新刚收完那根）是否出现单根极端逆向拒收影线（如 `Wk ≥ 65%`）。 */
export function maxOpposing1hWickRatio(
  k1h: readonly Kline[],
  side: 'long' | 'short',
  lookbackClosed = 2,
): number {
  if (k1h.length < 2) return 0;
  const closed = k1h.slice(0, -1).slice(-lookbackClosed);
  let maxWick = 0;
  for (const k of closed) {
    const range = k.high - k.low;
    if (!(range > 0)) continue;
    const w =
      side === 'long'
        ? (k.high - Math.max(k.open, k.close)) / range
        : (Math.min(k.open, k.close) - k.low) / range;
    if (w > maxWick) maxWick = w;
  }
  return maxWick;
}

/**
 * 计算现价距最近 4H / 1D 真实逆向波段枢轴阻力/支撑的净空间（以预期 R 距离计）。
 * 若上方/下方存在已确认波段拐点且距现价不足 `1.0R`，说明正贴大顶/大底冲锋。
 */
export function computeHigherTfPivotHeadroomR(input: {
  k4h: readonly Kline[];
  k1d?: readonly Kline[];
  side: 'long' | 'short';
  entryPrice: number;
  slDistPct: number;
}): { headroomR: number | null; nearestPivotPrice: number | null } {
  const { k4h, k1d, side, entryPrice, slDistPct } = input;
  if (!(entryPrice > 0) || !(slDistPct > 0)) {
    return { headroomR: null, nearestPivotPrice: null };
  }
  const slAbs = entryPrice * (slDistPct / 100);
  const candidates: number[] = [];

  const collectPivots = (bars: readonly Kline[], left: number, right: number) => {
    const closed = bars.length > 1 ? bars.slice(0, -1) : bars;
    for (let i = left; i < closed.length - right; i += 1) {
      const cur = closed[i]!;
      if (side === 'long') {
        let isH = true;
        for (let j = i - left; j <= i + right; j += 1) {
          if (j !== i && closed[j]!.high >= cur.high) {
            isH = false;
            break;
          }
        }
        if (isH && cur.high > entryPrice) candidates.push(cur.high);
      } else {
        let isL = true;
        for (let j = i - left; j <= i + right; j += 1) {
          if (j !== i && closed[j]!.low <= cur.low) {
            isL = false;
            break;
          }
        }
        if (isL && cur.low < entryPrice) candidates.push(cur.low);
      }
    }
  };

  if (k4h.length >= 8) collectPivots(k4h.slice(-48), 2, 2);
  if (k1d && k1d.length >= 6) collectPivots(k1d.slice(-20), 1, 1);

  if (candidates.length === 0) return { headroomR: null, nearestPivotPrice: null };
  const nearest =
    side === 'long' ? Math.min(...candidates) : Math.max(...candidates);
  const dist = Math.abs(nearest - entryPrice);
  return {
    headroomR: Number((dist / slAbs).toFixed(2)),
    nearestPivotPrice: nearest,
  };
}

/** 计算最近 N 根 15m K 线主动买盘成交额占比（`takerBuyQuote / quoteVolume ∈ [0, 1]`）。 */
export function computeTakerBuyShareFromKlines(
  klines: readonly Kline[],
  lookback = 3,
): number | null {
  if (klines.length === 0) return null;
  const slice = klines.slice(-lookback);
  let totalQ = 0;
  let buyQ = 0;
  for (const k of slice) {
    const q = k.quoteVolume > 0 ? k.quoteVolume : 0;
    const tbq = k.takerBuyQuote >= 0 ? k.takerBuyQuote : 0;
    if (q > 0 && tbq <= q * 1.01) {
      totalQ += q;
      buyQ += Math.min(q, tbq);
    }
  }
  if (!(totalQ > 0)) return null;
  return buyQ / totalQ;
}

/** 按 `openTime` 精确对齐计算两标的滚动 N 根 K 线对数/简单收益 Pearson 相关系数（`[-1, 1]`）。 */
export function computeAlignedReturnCorrelation(
  klinesA: readonly Kline[],
  klinesB: readonly Kline[],
  maxReturns = 48,
): number | null {
  if (klinesA.length < 10 || klinesB.length < 10) return null;
  const mapB = new Map<number, number>();
  for (const k of klinesB) mapB.set(k.openTime, k.close);
  const pairedA: number[] = [];
  const pairedB: number[] = [];
  for (const k of klinesA) {
    const cb = mapB.get(k.openTime);
    if (cb !== undefined && k.close > 0 && cb > 0) {
      pairedA.push(k.close);
      pairedB.push(cb);
    }
  }
  const nPrices = pairedA.length;
  if (nPrices < 10) return null;
  const start = Math.max(1, nPrices - maxReturns);
  const retA: number[] = [];
  const retB: number[] = [];
  for (let i = start; i < nPrices; i += 1) {
    retA.push((pairedA[i]! - pairedA[i - 1]!) / pairedA[i - 1]!);
    retB.push((pairedB[i]! - pairedB[i - 1]!) / pairedB[i - 1]!);
  }
  const n = retA.length;
  if (n < 8) return null;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i += 1) {
    meanA += retA[i]!;
    meanB += retB[i]!;
  }
  meanA /= n;
  meanB /= n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i += 1) {
    const da = retA[i]! - meanA;
    const db = retB[i]! - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  const denom = Math.sqrt(varA * varB);
  if (!(denom > 1e-12)) return null;
  return Number(Math.max(-1, Math.min(1, cov / denom)).toFixed(3));
}

function sumBandNotional(
  levels: ReadonlyArray<[number, number]>,
  mid: number,
  maxBps: number,
  side: 'bid' | 'ask',
): number {
  if (!(mid > 0)) return 0;
  const limitPx = side === 'bid' ? mid * (1 - maxBps / 10_000) : mid * (1 + maxBps / 10_000);
  let total = 0;
  for (const [p, q] of levels) {
    if (!Number.isFinite(p) || !Number.isFinite(q) || !(p > 0) || !(q > 0)) continue;
    if (side === 'bid' && p < limitPx) break;
    if (side === 'ask' && p > limitPx) break;
    total += p * q;
  }
  return total;
}

/**
 * 构建 1:1 对齐并超越原版 `microstructure.mjs` 的实时盘口微结构全特征分析包：
 *   1. `≤5bps` / `≤10bps` 价带深度与失衡 + 模拟下单冲击滑点（`estimateBookSlippage`）；
 *   2. `markVsLastBps`（标记价相对最新价偏离 bps）；
 *   3. 1m / 5m 主动买卖流 Delta（优先真实 `aggTrades`，降级 Binance 1m `Kline.takerBuyQuote`）；
 *   4. 资金费结算倒计时与硬警报（付息方 `>0.05%` 且 `<60m` 标红）；
 *   5. 预计算 `oiChange1hPct` / `oiChange4hPct`。
 */
export function analyzeSniperOrderbookMicrostructure(input: {
  depth: OrderBookDepthSnapshot | null;
  markPrice?: number | null;
  lastPrice?: number | null;
  fundingRateDecimal?: number | null;
  nextFundingTimeMs?: number | null;
  orderNotionalUsd?: number;
  k1m?: readonly Kline[];
  aggTrades?: ReadonlyArray<{ price: number; qty: number; isBuyerMaker: boolean; time: number }>;
  oiHist?: readonly Pick<BinanceOpenInterestHist, 'sumOpenInterestValue' | 'timestamp'>[];
  nowMs?: number;
}): SniperOrderbookMicrostructureAnalysis {
  const {
    depth,
    markPrice,
    lastPrice,
    fundingRateDecimal,
    nextFundingTimeMs,
    orderNotionalUsd = 600,
    k1m = [],
    aggTrades,
    oiHist = [],
    nowMs = Date.now(),
  } = input;

  let depthBands: SniperOrderbookMicrostructureAnalysis['depthBands'] = null;
  let impactSlippage: SniperOrderbookMicrostructureAnalysis['impactSlippage'] = null;
  if (depth && depth.bids.length > 0 && depth.asks.length > 0) {
    const mid = depth.midPrice > 0 ? depth.midPrice : (depth.bestBid + depth.bestAsk) / 2;
    const b5 = sumBandNotional(depth.bids, mid, 5, 'bid');
    const a5 = sumBandNotional(depth.asks, mid, 5, 'ask');
    const t5 = b5 + a5;
    const b10 = sumBandNotional(depth.bids, mid, 10, 'bid');
    const a10 = sumBandNotional(depth.asks, mid, 10, 'ask');
    const t10 = b10 + a10;
    depthBands = {
      bidUsd5bps: Math.round(b5),
      askUsd5bps: Math.round(a5),
      totalUsd5bps: Math.round(t5),
      imb5bpsPct: t5 > 0 ? Number((((b5 - a5) / t5) * 100).toFixed(1)) : 0,
      bidUsd10bps: Math.round(b10),
      askUsd10bps: Math.round(a10),
      totalUsd10bps: Math.round(t10),
      imb10bpsPct: t10 > 0 ? Number((((b10 - a10) / t10) * 100).toFixed(1)) : 0,
    };
    const slipLong = estimateBookSlippage(depth, 'long', orderNotionalUsd);
    const slipShort = estimateBookSlippage(depth, 'short', orderNotionalUsd);
    impactSlippage = {
      refNotionalUsd: Math.round(orderNotionalUsd),
      longSlipBps: Number(slipLong.slippageBps.toFixed(2)),
      shortSlipBps: Number(slipShort.slippageBps.toFixed(2)),
      longThinLevel: slipLong.thinBookLevel,
      shortThinLevel: slipShort.thinBookLevel,
    };
  }

  const refLast =
    lastPrice && lastPrice > 0
      ? lastPrice
      : k1m.length > 0
        ? k1m[k1m.length - 1]!.close
        : depth?.midPrice ?? null;
  const markVsLastBps =
    markPrice && markPrice > 0 && refLast && refLast > 0
      ? Number((((markPrice - refLast) / refLast) * 10_000).toFixed(2))
      : null;

  let shortTermFlow: SniperOrderbookMicrostructureAnalysis['shortTermFlow'] = null;
  if (aggTrades && aggTrades.length > 0) {
    const cut1m = nowMs - 60_000;
    const cut5m = nowMs - 5 * 60_000;
    let b1 = 0;
    let s1 = 0;
    let b5 = 0;
    let s5 = 0;
    for (const tr of aggTrades) {
      const usd = tr.price * tr.qty;
      if (!(usd > 0)) continue;
      if (tr.time >= cut5m) {
        if (tr.isBuyerMaker) s5 += usd;
        else b5 += usd;
      }
      if (tr.time >= cut1m) {
        if (tr.isBuyerMaker) s1 += usd;
        else b1 += usd;
      }
    }
    const t1 = b1 + s1;
    const t5 = b5 + s5;
    shortTermFlow = {
      source: 'agg_trades',
      delta1mPct: t1 > 0 ? Number((((b1 - s1) / t1) * 100).toFixed(1)) : null,
      delta5mPct: t5 > 0 ? Number((((b5 - s5) / t5) * 100).toFixed(1)) : null,
      takerBuyShare1mPct: t1 > 0 ? Number(((b1 / t1) * 100).toFixed(1)) : null,
      takerBuyShare5mPct: t5 > 0 ? Number(((b5 / t5) * 100).toFixed(1)) : null,
      vol1mUsd: Math.round(t1),
      vol5mUsd: Math.round(t5),
    };
  } else if (k1m.length > 0) {
    const calcKlineFlow = (bars: readonly Kline[]) => {
      let tot = 0;
      let buy = 0;
      for (const k of bars) {
        if (k.quoteVolume > 0) {
          tot += k.quoteVolume;
          buy += Math.min(k.quoteVolume, Math.max(0, k.takerBuyQuote));
        }
      }
      const sell = Math.max(0, tot - buy);
      return {
        tot,
        deltaPct: tot > 0 ? Number((((buy - sell) / tot) * 100).toFixed(1)) : null,
        buySharePct: tot > 0 ? Number(((buy / tot) * 100).toFixed(1)) : null,
      };
    };
    const f1 = calcKlineFlow(k1m.slice(-1));
    const f5 = calcKlineFlow(k1m.slice(-5));
    shortTermFlow = {
      source: 'kline_1m',
      delta1mPct: f1.deltaPct,
      delta5mPct: f5.deltaPct,
      takerBuyShare1mPct: f1.buySharePct,
      takerBuyShare5mPct: f5.buySharePct,
      vol1mUsd: Math.round(f1.tot),
      vol5mUsd: Math.round(f5.tot),
    };
  }

  const fundingPct =
    typeof fundingRateDecimal === 'number' && Number.isFinite(fundingRateDecimal)
      ? Number((fundingRateDecimal * 100).toFixed(4))
      : null;
  const minutesToFunding =
    typeof nextFundingTimeMs === 'number' && Number.isFinite(nextFundingTimeMs) && nextFundingTimeMs > 0
      ? Math.max(0, Math.round((nextFundingTimeMs - nowMs) / 60_000))
      : null;
  const hardAlertLong =
    fundingPct !== null && minutesToFunding !== null && fundingPct > 0.05 && minutesToFunding < 60;
  const hardAlertShort =
    fundingPct !== null && minutesToFunding !== null && fundingPct < -0.05 && minutesToFunding < 60;
  const alertText = hardAlertLong
    ? `⚠️ 资金费硬警报：做多将在 ${minutesToFunding} 分钟内支付高额费率 (+${fundingPct.toFixed(4)}%)`
    : hardAlertShort
      ? `⚠️ 资金费硬警报：做空将在 ${minutesToFunding} 分钟内支付高额费率 (${fundingPct.toFixed(4)}%)`
      : null;

  let latestOiUsd: number | null = null;
  let oiChange1hPct: number | null = null;
  let oiChange4hPct: number | null = null;
  const sortedOi = [...oiHist]
    .map((x) => ({ ts: Number(x.timestamp), val: Number(x.sumOpenInterestValue) }))
    .filter((x) => Number.isFinite(x.ts) && Number.isFinite(x.val) && x.val > 0)
    .sort((a, b) => a.ts - b.ts);
  if (sortedOi.length > 0) {
    const lastOi = sortedOi[sortedOi.length - 1]!;
    latestOiUsd = Math.round(lastOi.val);
    if (sortedOi.length >= 2) {
      const prev1h = sortedOi[sortedOi.length - 2]!;
      oiChange1hPct = Number((((lastOi.val - prev1h.val) / prev1h.val) * 100).toFixed(2));
    }
    if (sortedOi.length >= 5) {
      const prev4h = sortedOi[sortedOi.length - 5]!;
      oiChange4hPct = Number((((lastOi.val - prev4h.val) / prev4h.val) * 100).toFixed(2));
    } else if (sortedOi.length >= 2) {
      const firstOi = sortedOi[0]!;
      oiChange4hPct = Number((((lastOi.val - firstOi.val) / firstOi.val) * 100).toFixed(2));
    }
  }

  return {
    depthBands,
    impactSlippage,
    markVsLastBps,
    shortTermFlow,
    fundingCountdown: {
      fundingPct,
      nextFundingTimeMs: nextFundingTimeMs ?? null,
      minutesToFunding,
      hardAlertLong,
      hardAlertShort,
      alertText,
    },
    oiDynamics: {
      latestOiUsd,
      oiChange1hPct,
      oiChange4hPct,
    },
  };
}

/**
 * 纯函数评估单个雷达候选的 6 点微观盘口与大盘节拍（实盘与离线回测共用，零副作用）。
 */
export function evaluateSniperMicrostructurePure(input: {
  hit: SniperRadarHit;
  btcContext: SniperBtcContext | null;
  depth: OrderBookDepthSnapshot | null;
  gates?: SniperMicrostructureGateOptions;
}): SniperMicrostructureVerdict {
  const { hit, btcContext, depth, gates } = input;
  const isLong = hit.side === 'long';
  const checks: SniperMicrostructureCheck[] = [];
  const liquidityRejectReasons: string[] = [];
  const rejectReasons: string[] = [];
  let bonusScore = 0;

  let top20DepthUsd: number | null = null;
  let top20Imb: number | null = null;
  let spreadBps: number | null = null;
  let bestBid: number | null = null;
  let bestAsk: number | null = null;

  // 1. 盘口深度与点差门禁（纸薄操纵币硬拒）
  if (depth && depth.bids.length > 0 && depth.asks.length > 0) {
    const levelCount = Math.min(20, Math.max(depth.bids.length, depth.asks.length));
    const bidUsd = sumLevelNotional(depth.bids, levelCount);
    const askUsd = sumLevelNotional(depth.asks, levelCount);
    const totalTop20 = bidUsd + askUsd;
    const totalAll = sumLevelNotional(depth.bids, 50) + sumLevelNotional(depth.asks, 50);
    // 细跳动高流动性大盘币（如 ZEC 0.01 tick）Top-20 跨度不足 0.05%，参考全量深度防误杀
    const bidSpanPct =
      depth.bestBid > 0 && depth.bids.length >= 20
        ? ((depth.bestBid - depth.bids[19]![0]) / depth.bestBid) * 100
        : 1;
    const effectiveDepthUsd = bidSpanPct < 0.05 ? Math.max(totalTop20, totalAll) : totalTop20;

    top20DepthUsd = Math.round(effectiveDepthUsd);
    top20Imb = totalTop20 > 0 ? Number(((bidUsd - askUsd) / totalTop20).toFixed(3)) : 0;
    spreadBps = Number(depth.spreadBps.toFixed(2));
    bestBid = depth.bestBid;
    bestAsk = depth.bestAsk;

    const depthOk = effectiveDepthUsd >= SNIPER_MIN_TOP20_DEPTH_USD;
    checks.push({
      name: '盘口深度 ≥ $12k',
      pass: depthOk,
      detail: `Top20 $${Math.round(effectiveDepthUsd)} (Bid $${Math.round(bidUsd)} / Ask $${Math.round(askUsd)})`,
    });
    if (!depthOk) {
      const msg = `纸薄盘口（深度 $${Math.round(effectiveDepthUsd)} < $${SNIPER_MIN_TOP20_DEPTH_USD}）`;
      liquidityRejectReasons.push(msg);
      rejectReasons.push(msg);
    }

    const spreadOk = depth.spreadBps <= SNIPER_MAX_SPREAD_BPS;
    checks.push({
      name: '盘口点差 ≤ 10 bps',
      pass: spreadOk,
      detail: `${depth.spreadBps.toFixed(2)} bps`,
    });
    if (!spreadOk) {
      const msg = `盘口点差过大（${depth.spreadBps.toFixed(2)} bps > ${SNIPER_MAX_SPREAD_BPS} bps）`;
      liquidityRejectReasons.push(msg);
      rejectReasons.push(msg);
    }
  } else {
    checks.push({
      name: '盘口深度检查',
      pass: true,
      detail: '深度接口不可用（降级按 24h 成交额 ≥ $80M 放行）',
    });
  }

  // 2. 反向厚挂单墙 + 1H 连续拒绝长影线门禁（V2 铁律：近 3 根 1H 出现 ≥2 根 ≥45% 逆向拒绝影线直接拦截，不依赖盘口接口）
  const opposingWicks = countOpposing1hRejectionWicks(hit.k1h, hit.side, 3);
  const repeatedRejectionWicks = opposingWicks >= 2;
  const opposingWallWithWick =
    top20Imb !== null &&
    ((isLong && top20Imb < -0.25 && opposingWicks >= 1) ||
      (!isLong && top20Imb > 0.25 && opposingWicks >= 1));
  const extremeOpposingWall =
    top20Imb !== null && ((isLong && top20Imb < -0.55) || (!isLong && top20Imb > 0.55));
  const wallOk = !repeatedRejectionWicks && !opposingWallWithWick && !extremeOpposingWall;
  checks.push({
    name: '反向厚墙与拒绝影线',
    pass: wallOk,
    detail: `Imb=${top20Imb !== null ? `${(top20Imb * 100).toFixed(1)}%` : 'N/A'}, 1H逆向影线=${opposingWicks}/3`,
  });
  if (!wallOk) {
    rejectReasons.push(
      extremeOpposingWall
        ? `遭遇极端反向压单墙（Imb ${(top20Imb! * 100).toFixed(1)}%）`
        : repeatedRejectionWicks
          ? `1H 连续长影线拒涨/拒跌（${opposingWicks}/3 根 ≥45% 逆向影线）`
          : `贴近反向压单墙且 1H 出现拒绝影线（Imb ${(top20Imb! * 100).toFixed(1)}%, 影线 ${opposingWicks}/3）`,
    );
  }

  // 3. BTC 实时大盘节拍 + 4H/1H 宏观顺风门禁（禁逆 BTC 4H+1H 同步单边趋势开山寨仓）
  let btcOk = true;
  let btcDetail = 'BTC 节拍中性';
  if (btcContext) {
    const btcMacroBearHeadwind = isLong && btcContext.bias4h === 'S' && btcContext.bias1h === 'S';
    const btcMacroBullHeadwind = !isLong && btcContext.bias4h === 'B' && btcContext.bias1h === 'B';
    if (isLong && btcContext.tapeAlert === 'dump_guard') {
      btcOk = false;
      btcDetail = `BTC 急砸拦截（15m ${btcContext.chg15mPct.toFixed(2)}%, 1H ${btcContext.chg1hPct.toFixed(2)}%）`;
      rejectReasons.push(btcDetail);
    } else if (!isLong && btcContext.tapeAlert === 'squeeze_guard') {
      btcOk = false;
      btcDetail = `BTC 轧空急拉拦截（15m +${btcContext.chg15mPct.toFixed(2)}%, 1H ${btcContext.chg1hPct.toFixed(2)}%）`;
      rejectReasons.push(btcDetail);
    } else if (btcMacroBearHeadwind) {
      btcOk = false;
      btcDetail = 'BTC 4H+1H 同步空头趋势，拦截逆势做多';
      rejectReasons.push(btcDetail);
    } else if (btcMacroBullHeadwind) {
      btcOk = false;
      btcDetail = 'BTC 4H+1H 同步多头趋势，拦截逆势做空';
      rejectReasons.push(btcDetail);
    } else {
      btcDetail = `BTC ${btcContext.bias4h}/${btcContext.bias1h}/${btcContext.bias15m} · 15m ${btcContext.chg15mPct >= 0 ? '+' : ''}${btcContext.chg15mPct.toFixed(2)}%`;
    }
  }
  checks.push({ name: 'BTC 大盘节拍同步', pass: btcOk, detail: btcDetail });

  // 4. 死水横盘盒与拥挤资金费拦截
  const eff15Ok = Math.abs(hit.eff15m) >= 0.05;
  checks.push({
    name: '15m 有效推进非死水盒',
    pass: eff15Ok,
    detail: `eff15m=${hit.eff15m.toFixed(2)}`,
  });
  if (!eff15Ok) {
    rejectReasons.push(`15m 陷入死水横盘盒（|eff15m|=${Math.abs(hit.eff15m).toFixed(2)} < 0.05）`);
  }

  const fundingOk = isLong ? hit.fundingPct <= 0.06 : hit.fundingPct >= -0.03;
  checks.push({
    name: '资金费未拥挤',
    pass: fundingOk,
    detail: `${hit.fundingPct >= 0 ? '+' : ''}${hit.fundingPct.toFixed(4)}%`,
  });
  if (!fundingOk) {
    rejectReasons.push(
      `资金费过度拥挤（${hit.fundingPct >= 0 ? '+' : ''}${hit.fundingPct.toFixed(4)}%）`,
    );
  }

  // 5. 可选 H2 结构增强门禁（单根极端逆向拒收影线 / 1D-4H 关键枢轴距 / 4H RSI 过热 / 15m 主动买卖衰减 / BTC 低效死水盘）
  if (gates?.singleOpposingWickThreshold && gates.singleOpposingWickThreshold > 0) {
    const maxWick = maxOpposing1hWickRatio(hit.k1h, hit.side, 2);
    const pass = maxWick < gates.singleOpposingWickThreshold;
    checks.push({
      name: `1H 单根逆向影线 < ${Math.round(gates.singleOpposingWickThreshold * 100)}%`,
      pass,
      detail: `近2根最大逆向影线=${(maxWick * 100).toFixed(0)}%`,
    });
    if (!pass) {
      rejectReasons.push(
        `1H 出现单根极端逆向拒收影线（${(maxWick * 100).toFixed(0)}% ≥ ${Math.round(gates.singleOpposingWickThreshold * 100)}%）`,
      );
    }
  }

  if (gates?.maxRsi4h && gates.maxRsi4h > 0 && hit.k4h.length >= 16) {
    const rsi4h = sniperRsi(hit.k4h.map((k) => k.close), 14);
    const pass = isLong ? rsi4h <= gates.maxRsi4h : rsi4h >= 100 - gates.maxRsi4h;
    checks.push({
      name: `4H RSI 未极端过热`,
      pass,
      detail: `RSI4H=${rsi4h.toFixed(1)}`,
    });
    if (!pass) {
      rejectReasons.push(`4H RSI 极端过热（RSI4H=${rsi4h.toFixed(1)}）`);
    }
  }

  if (gates?.minPivotHeadroomR && gates.minPivotHeadroomR > 0) {
    const estSlPct = gates.estSlPct ?? Math.max(2.0, Math.min(3.5, hit.atr1hPct * 1.05));
    const { headroomR, nearestPivotPrice } = computeHigherTfPivotHeadroomR({
      k4h: hit.k4h,
      k1d: gates.k1d,
      side: hit.side,
      entryPrice: hit.lastPrice,
      slDistPct: estSlPct,
    });
    const pass = headroomR === null || headroomR >= gates.minPivotHeadroomR;
    checks.push({
      name: `1D/4H 枢轴空间 ≥ ${gates.minPivotHeadroomR}R`,
      pass,
      detail: headroomR !== null ? `${headroomR}R (阻力/支撑=${nearestPivotPrice})` : '无近端压制',
    });
    if (!pass) {
      rejectReasons.push(
        `贴近 1D/4H 关键枢轴阻力/支撑（净空间仅 ${headroomR}R < ${gates.minPivotHeadroomR}R）`,
      );
    }
  }

  if (gates?.minTakerShare15m && gates.minTakerShare15m > 0) {
    const buyShare = computeTakerBuyShareFromKlines(hit.k15m, 3);
    if (buyShare !== null) {
      const dirShare = isLong ? buyShare : 1 - buyShare;
      const pass = dirShare >= gates.minTakerShare15m;
      checks.push({
        name: `15m 主动流顺势占比 ≥ ${Math.round(gates.minTakerShare15m * 100)}%`,
        pass,
        detail: `顺向主动占比=${(dirShare * 100).toFixed(1)}%`,
      });
      if (!pass) {
        rejectReasons.push(
          `15m 主动买卖流衰减（顺向仅 ${(dirShare * 100).toFixed(1)}% < ${Math.round(gates.minTakerShare15m * 100)}%）`,
        );
      }
    }
  }

  if (
    gates?.minBtc4hEffInChop &&
    gates.minBtc4hEffInChop > 0 &&
    btcContext &&
    btcContext.bias4h === 'M' &&
    btcContext.eff4h !== undefined
  ) {
    const pass = Math.abs(btcContext.eff4h) >= gates.minBtc4hEffInChop;
    checks.push({
      name: `BTC 4H 非死水震荡`,
      pass,
      detail: `BTC 4H eff=${btcContext.eff4h.toFixed(2)}`,
    });
    if (!pass) {
      rejectReasons.push(
        `BTC 4H 处于低效死水震荡（|eff4h|=${Math.abs(btcContext.eff4h).toFixed(2)} < ${gates.minBtc4hEffInChop}）`,
      );
    }
  }

  // 6. 高信念现货领涨基差 + 顺向盘口加分
  if (isLong && hit.basisPct !== null && hit.basisPct < -0.02) {
    bonusScore += 4.0;
  } else if (!isLong && hit.basisPct !== null && hit.basisPct > 0.02) {
    bonusScore += 3.0;
  }
  if (top20Imb !== null) {
    if (isLong && top20Imb >= 0.12) bonusScore += 3.0;
    if (!isLong && top20Imb <= -0.12) bonusScore += 3.0;
  }

  return {
    approved: rejectReasons.length === 0,
    liquiditySafe: liquidityRejectReasons.length === 0,
    liquidityRejectReasons,
    rejectReasons,
    bonusScore: Number(bonusScore.toFixed(1)),
    adjustedScore: Number((hit.score + bonusScore).toFixed(1)),
    top20DepthUsd,
    top20Imb,
    spreadBps,
    bestBid,
    bestAsk,
    depth,
    checks,
  };
}

/**
 * 实时拉取单个雷达候选的 L2 盘口深度（单次 Top-50 拉取，权重与 Top-20 相同且同时覆盖细跳动大盘币与挂单墙检测）并执行 6 点微观门禁。
 */
export async function evaluateSniperMicrostructure(input: {
  market: MarketPort;
  hit: SniperRadarHit;
  btcContext: SniperBtcContext | null;
}): Promise<SniperMicrostructureVerdict> {
  let depth: OrderBookDepthSnapshot | null = null;
  if (typeof input.market.orderBookDepth === 'function') {
    depth = await input.market.orderBookDepth(input.hit.symbol, 50).catch(() => null);
  }
  return evaluateSniperMicrostructurePure({
    hit: input.hit,
    btcContext: input.btcContext,
    depth,
  });
}
