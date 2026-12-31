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
import type { OrderBookDepthSnapshot } from '../binance/market.js';
import type { MarketPort } from '../market/port.js';
import type { SniperBtcContext, SniperRadarHit } from './radar.js';

export interface SniperMicrostructureCheck {
  name: string;
  pass: boolean;
  detail: string;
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

/** 统计最近 N 根已收盘 1H K 线的逆向拒绝长影线次数（影线占比 ≥ 45%）。 */
export function countOpposing1hRejectionWicks(
  k1h: readonly Kline[],
  side: 'long' | 'short',
  lookbackClosed = 3,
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
      if (upperWickPct >= 0.45) count += 1;
    } else {
      const lowerWickPct = (Math.min(k.open, k.close) - k.low) / range;
      if (lowerWickPct >= 0.45) count += 1;
    }
  }
  return count;
}

/**
 * 纯函数评估单个雷达候选的 6 点微观盘口与大盘节拍（实盘与离线回测共用，零副作用）。
 */
export function evaluateSniperMicrostructurePure(input: {
  hit: SniperRadarHit;
  btcContext: SniperBtcContext | null;
  depth: OrderBookDepthSnapshot | null;
}): SniperMicrostructureVerdict {
  const { hit, btcContext, depth } = input;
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

  // 5. 高信念现货领涨基差 + 顺向盘口加分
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
