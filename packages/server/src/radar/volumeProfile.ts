/**
 * 筹码结构 & 清算簇代理引擎（`packages/server/src/radar/volumeProfile.ts`）
 *
 * 将最近 15m/1h 已收盘 K 线的成交额按价格区间分桶，预先算出：
 *   1. POC（筹码最密集价）及相对现价的 % 偏移
 *   2. Value Area（70% 成交额价值区 [VAL, VAH]）与现价所处区位
 *   3. 上方阻力墙（upperWall）& 下方支撑墙（lowerWall）
 *   4. 基于已收盘 K 线的真实局部波段高低点（swing highs/lows）与高成交量节点（POC / HVN）
 *      作为杠杆建仓锚点，向外投射 10x / 20x / 25x / 50x 止损/清算密集区（严格零前视，
 *      废除按现价硬乘 `1 ± 1/lev` 的无记忆投射）
 *
 * 所有计算纯函数、零 I/O，直接输出给 LLM 可读的结构化数字结论，避免让模型对着原始 K 线做心算。
 */

import type { Kline } from '@aq/shared';

/* -------------------------------------------------------------------------- */
/*  Public types                                                               */
/* -------------------------------------------------------------------------- */

export interface PriceWall {
  price: number;
  offsetPct: number;
  /** 该价位档位占总成交额的比例（0–1）。 */
  volumeShare: number;
}

export interface LiquidationZone {
  price: number;
  offsetPct: number;
  /** 磁吸目标方向：short_liq（上方空头止损/爆仓簇）或 long_liq（下方多头止损/爆仓簇）。 */
  kind: 'short_liq' | 'long_liq';
  /** 对应的代表性杠杆簇与建仓锚点标签（如 `20x空@POC` / `25x多@HVN` / `前高止损簇`）。 */
  leverageLabel: string;
  /** 杠杆建仓锚点价位（历史 POC / HVN 或局部波段极值，严禁使用现价无记忆投射）。 */
  anchorPrice?: number;
  /** 建仓锚点结构来源。 */
  anchorSource?: 'poc' | 'hvn' | 'swing_high' | 'swing_low';
  /** 结合成交量占比、杠杆热度与距现价贴近度计算的综合磁吸权重（越大越优先）。 */
  weight?: number;
}

export interface VolumeProfileResult {
  price: number;
  /** 筹码最密集价（Point of Control） */
  poc: number;
  pocOffsetPct: number;
  /** 70% 成交额价值区下沿与上沿 */
  val: number;
  vah: number;
  valOffsetPct: number;
  vahOffsetPct: number;
  /** 现价相对价值区的位置 */
  pricePosition: 'above_va' | 'inside_va' | 'below_va';
  /** 现价上方最密集的筹码阻力墙 */
  upperWall: PriceWall | null;
  /** 现价下方最密集的筹码支撑墙 */
  lowerWall: PriceWall | null;
  /** 上方最近空头清算/止损磁吸区（若存在） */
  nearestShortLiq: LiquidationZone | null;
  /** 下方最近多头清算/止损磁吸区（若存在） */
  nearestLongLiq: LiquidationZone | null;
  /** 全部去重后的清算磁吸区（按成交量权重与距现价贴近度综合降序排序） */
  liquidationZones: LiquidationZone[];
}

export interface VolumeProfileOptions {
  /** 价格分桶数量（默认 24 档）。 */
  bins?: number;
  /** 价值区覆盖比例（默认 0.70）。 */
  valueAreaRatio?: number;
  /** 支撑/阻力墙与现价的最小隔离百分比（默认 0.25%，避免把现价本身报成墙）。 */
  wallMinOffsetPct?: number;
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function offsetPct(target: number, current: number): number {
  if (!Number.isFinite(target) || !Number.isFinite(current) || current <= 0) return 0;
  return round2(((target - current) / current) * 100);
}

/** 根据价格量级格式化紧凑价格字符串（免出现 0.0000 或多余尾零）。 */
export function formatCompactPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0';
  if (price >= 1000) return price.toFixed(1);
  if (price >= 10) return price.toFixed(2);
  if (price >= 1) return price.toFixed(3);
  if (price >= 0.01) return price.toFixed(4);
  return price.toFixed(6);
}

function fmtSignedPct(pct: number): string {
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

/* -------------------------------------------------------------------------- */
/*  Volume Profile & Liquidation Proxy                                         */
/* -------------------------------------------------------------------------- */

/**
 * 计算筹码分布（POC / VA / 上下墙）与杠杆清算磁吸代理区。
 */
export function computeVolumeProfile(
  klines: readonly Kline[],
  currentPrice?: number,
  options: VolumeProfileOptions = {},
): VolumeProfileResult | null {
  if (klines.length < 3) return null;

  const valid = klines.filter(
    (k) =>
      Number.isFinite(k.open) &&
      Number.isFinite(k.high) &&
      Number.isFinite(k.low) &&
      Number.isFinite(k.close) &&
      k.open > 0 &&
      k.high > 0 &&
      k.low > 0 &&
      k.close > 0 &&
      k.high >= k.low &&
      ((Number.isFinite(k.quoteVolume) && k.quoteVolume >= 0) ||
        (Number.isFinite(k.volume) && k.volume >= 0)),
  );
  if (valid.length < 3) return null;

  const price =
    currentPrice !== undefined && Number.isFinite(currentPrice) && currentPrice > 0
      ? currentPrice
      : valid[valid.length - 1]!.close;
  if (price <= 0) return null;

  const numBins = Math.max(8, Math.min(60, Math.round(options.bins ?? 24)));
  const vaRatio = Math.max(0.5, Math.min(0.9, options.valueAreaRatio ?? 0.7));
  const wallMinOffsetPct = options.wallMinOffsetPct ?? 0.25;

  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const k of valid) {
    if (k.low < minLow) minLow = k.low;
    if (k.high > maxHigh) maxHigh = k.high;
  }

  if (!valid.some((k) => barQuoteVolume(k) > 0)) return null;

  // 全平盘防御：构造微幅区间
  if (maxHigh - minLow < price * 1e-6) {
    return {
      price,
      poc: price,
      pocOffsetPct: 0,
      val: price,
      vah: price,
      valOffsetPct: 0,
      vahOffsetPct: 0,
      pricePosition: 'inside_va',
      upperWall: null,
      lowerWall: null,
      nearestShortLiq: null,
      nearestLongLiq: null,
      liquidationZones: [],
    };
  }

  const step = (maxHigh - minLow) / numBins;
  if (!Number.isFinite(step) || step <= 0) return null;
  const bucketVol = new Array<number>(numBins).fill(0);
  let totalVol = 0;

  const binOf = (p: number): number =>
    Math.max(0, Math.min(numBins - 1, Math.floor((p - minLow) / step)));

  for (const k of valid) {
    const vol = barQuoteVolume(k);
    if (!(vol > 0)) continue;
    totalVol += vol;

    const fullStart = binOf(k.low);
    const fullEnd = Math.max(fullStart, binOf(k.high));
    const bodyLow = Math.min(k.open, k.close);
    const bodyHigh = Math.max(k.open, k.close);
    const bodyStart = binOf(bodyLow);
    const bodyEnd = Math.max(bodyStart, binOf(bodyHigh));

    // 60% 成交额按实体区分配，40% 按全振幅分配（相比仅按收盘价分桶更贴合真实筹码分布）
    const fullSpan = Math.max(1, fullEnd - fullStart + 1);
    const bodySpan = Math.max(1, bodyEnd - bodyStart + 1);
    const fullShare = (vol * 0.4) / fullSpan;
    const bodyShare = (vol * 0.6) / bodySpan;
    if (!Number.isFinite(fullShare) || !Number.isFinite(bodyShare)) continue;

    for (let i = fullStart; i <= fullEnd; i += 1) bucketVol[i]! += fullShare;
    for (let i = bodyStart; i <= bodyEnd; i += 1) bucketVol[i]! += bodyShare;
  }
  if (!(totalVol > 0) || !Number.isFinite(totalVol)) return null;

  // 1) POC（最大成交额档位中心价）
  let pocIdx = 0;
  for (let i = 1; i < numBins; i += 1) {
    if (bucketVol[i]! > bucketVol[pocIdx]!) pocIdx = i;
  }
  const centerOf = (idx: number): number => minLow + (idx + 0.5) * step;
  const poc = centerOf(pocIdx);

  // 2) Value Area（从 POC 向两侧逐档扩张至累计成交额 >= 70%）
  let left = pocIdx;
  let right = pocIdx;
  let covered = bucketVol[pocIdx]!;
  const targetVol = totalVol * vaRatio;

  while (covered < targetVol && (left > 0 || right < numBins - 1)) {
    const leftVol = left > 0 ? bucketVol[left - 1]! : -1;
    const rightVol = right < numBins - 1 ? bucketVol[right + 1]! : -1;
    if (leftVol >= rightVol && left > 0) {
      left -= 1;
      covered += bucketVol[left]!;
    } else if (right < numBins - 1) {
      right += 1;
      covered += bucketVol[right]!;
    } else {
      break;
    }
  }

  const val = minLow + left * step;
  const vah = minLow + (right + 1) * step;
  const pricePosition: VolumeProfileResult['pricePosition'] =
    price > vah ? 'above_va' : price < val ? 'below_va' : 'inside_va';

  // 3) 上方阻力墙 & 下方支撑墙（现价外侧成交额最集中的单档）
  let bestUpperIdx = -1;
  let bestLowerIdx = -1;
  for (let i = 0; i < numBins; i += 1) {
    const c = centerOf(i);
    const off = ((c - price) / price) * 100;
    if (off >= wallMinOffsetPct) {
      if (bestUpperIdx === -1 || bucketVol[i]! > bucketVol[bestUpperIdx]!) bestUpperIdx = i;
    } else if (off <= -wallMinOffsetPct) {
      if (bestLowerIdx === -1 || bucketVol[i]! > bucketVol[bestLowerIdx]!) bestLowerIdx = i;
    }
  }

  const upperWall: PriceWall | null =
    bestUpperIdx >= 0 && totalVol > 0
      ? {
          price: centerOf(bestUpperIdx),
          offsetPct: offsetPct(centerOf(bestUpperIdx), price),
          volumeShare: round2(bucketVol[bestUpperIdx]! / totalVol),
        }
      : null;

  const lowerWall: PriceWall | null =
    bestLowerIdx >= 0 && totalVol > 0
      ? {
          price: centerOf(bestLowerIdx),
          offsetPct: offsetPct(centerOf(bestLowerIdx), price),
          volumeShare: round2(bucketVol[bestLowerIdx]! / totalVol),
        }
      : null;

  // 4) 清算/止损磁吸代理区：以真实已收盘波段高低点与 POC/HVN 为建仓锚点，投射 10x/20x/25x/50x 清算簇
  const liquidationZones = estimateLiquidationZones({
    klines: valid,
    currentPrice: price,
    pocIdx,
    bucketVol,
    totalVol,
    minLow,
    step,
    numBins,
  });
  const nearestShortLiq =
    liquidationZones.find((z) => z.kind === 'short_liq' && z.offsetPct > 0.3) ?? null;
  const nearestLongLiq =
    liquidationZones.find((z) => z.kind === 'long_liq' && z.offsetPct < -0.3) ?? null;

  return {
    price,
    poc,
    pocOffsetPct: offsetPct(poc, price),
    val,
    vah,
    valOffsetPct: offsetPct(val, price),
    vahOffsetPct: offsetPct(vah, price),
    pricePosition,
    upperWall,
    lowerWall,
    nearestShortLiq,
    nearestLongLiq,
    liquidationZones,
  };
}

interface LiquidationAnchorContext {
  klines: readonly Kline[];
  currentPrice: number;
  pocIdx: number;
  bucketVol: readonly number[];
  totalVol: number;
  minLow: number;
  step: number;
  numBins: number;
}

interface RawLiquidationCandidate {
  price: number;
  kind: 'short_liq' | 'long_liq';
  leverageLabel: string;
  anchorPrice: number;
  anchorSource: 'poc' | 'hvn' | 'swing_high' | 'swing_low';
  rawWeight: number;
}

/** 常见永续合约逐仓杠杆维护保证金清算距离（≈ 1/lev - mmr）与市场热度权重。 */
const LEVERAGE_LIQ_TIERS: ReadonlyArray<{ label: string; dist: number; popularity: number }> = [
  { label: '50x', dist: 0.016, popularity: 0.75 },
  { label: '25x', dist: 0.036, popularity: 0.95 },
  { label: '20x', dist: 0.045, popularity: 1.0 },
  { label: '10x', dist: 0.095, popularity: 0.85 },
];

function clampWeight(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function barQuoteVolume(k: Kline): number {
  if (Number.isFinite(k.quoteVolume) && k.quoteVolume > 0) return k.quoteVolume;
  if (Number.isFinite(k.volume) && k.volume > 0) {
    const typicalPrice =
      Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close)
        ? (k.high + k.low + k.close) / 3
        : Number.isFinite(k.close) && k.close > 0
          ? k.close
          : 0;
    if (Number.isFinite(typicalPrice) && typicalPrice > 0) {
      const est = k.volume * typicalPrice;
      if (Number.isFinite(est) && est > 0) return est;
    }
  }
  return 0;
}

/**
 * 机构级清算/止损磁吸区估算（严格零前视，彻底废除按现价硬乘 `1 ± 1/lev` 的无记忆投射）：
 *   1. 从已收盘 K 线提取真实筹码建仓锚点：POC（最高成交额节点）+ 显著局部高成交量节点（HVN）；
 *   2. 从已收盘 K 线提取真实局部 3-bar 波段高/低点（swing highs/lows）及窗口极值，并校验后续 K 线是否已扫清；
 *   3. 仅以这些真实历史建仓锚点向外投射 10x / 20x / 25x / 50x 止损与清算密集区（仅保留仍位于现价外侧的未触发簇）；
 *   4. 合并同侧 0.8% 以内的重叠区并累加成交量权重，最终按「成交量权重 / 距现价距离」综合磁吸度降序排列。
 */
function estimateLiquidationZones(ctx: LiquidationAnchorContext): LiquidationZone[] {
  const { klines, currentPrice, pocIdx, bucketVol, totalVol, minLow, step, numBins } = ctx;
  const n = klines.length;
  if (n < 3 || !(currentPrice > 0) || !(totalVol > 0)) return [];

  const centerOf = (idx: number): number => minLow + (idx + 0.5) * step;
  const raw: RawLiquidationCandidate[] = [];

  const pushIfActive = (cand: RawLiquidationCandidate): void => {
    if (!Number.isFinite(cand.price) || cand.price <= 0) return;
    const off = ((cand.price - currentPrice) / currentPrice) * 100;
    if (cand.kind === 'short_liq') {
      if (off <= 0.3 || off > 25) return;
    } else {
      if (off >= -0.3 || off < -25) return;
    }
    raw.push(cand);
  };

  // --- A) 筹码节点锚点：POC + 最多 2 个显著局部 HVN（高成交量节点） ---
  const meanBucketShare = 1 / numBins;
  const pocShare = bucketVol[pocIdx]! / totalVol;
  const volumeAnchors: Array<{ price: number; source: 'poc' | 'hvn'; volWeight: number; tag: string }> = [
    {
      price: centerOf(pocIdx),
      source: 'poc',
      volWeight: clampWeight((pocShare / meanBucketShare) * 1.15, 0.8, 4.5),
      tag: 'POC',
    },
  ];

  const hvnCandidates: Array<{ idx: number; vol: number }> = [];
  for (let i = 0; i < numBins; i += 1) {
    if (i === pocIdx) continue;
    const v = bucketVol[i]!;
    if (!(v > 0)) continue;
    const leftV = i > 0 ? bucketVol[i - 1]! : -1;
    const rightV = i < numBins - 1 ? bucketVol[i + 1]! : -1;
    if (v >= leftV && v >= rightV && v / totalVol >= meanBucketShare * 1.25) {
      hvnCandidates.push({ idx: i, vol: v });
    }
  }
  hvnCandidates.sort((a, b) => b.vol - a.vol);
  const acceptedBins = [pocIdx];
  for (const hvn of hvnCandidates) {
    if (volumeAnchors.length >= 3) break; // POC + 最多 2 个 HVN
    if (acceptedBins.some((b) => Math.abs(b - hvn.idx) < 2)) continue;
    acceptedBins.push(hvn.idx);
    const share = hvn.vol / totalVol;
    volumeAnchors.push({
      price: centerOf(hvn.idx),
      source: 'hvn',
      volWeight: clampWeight(share / meanBucketShare, 0.6, 4.0),
      tag: 'HVN',
    });
  }

  for (const anchor of volumeAnchors) {
    for (const tier of LEVERAGE_LIQ_TIERS) {
      const w = anchor.volWeight * tier.popularity;
      pushIfActive({
        price: anchor.price * (1 + tier.dist),
        kind: 'short_liq',
        leverageLabel: `${tier.label}空@${anchor.tag}`,
        anchorPrice: anchor.price,
        anchorSource: anchor.source,
        rawWeight: w,
      });
      pushIfActive({
        price: anchor.price * (1 - tier.dist),
        kind: 'long_liq',
        leverageLabel: `${tier.label}多@${anchor.tag}`,
        anchorPrice: anchor.price,
        anchorSource: anchor.source,
        rawWeight: w,
      });
    }
  }

  // --- B) 真实已收盘局部波段高低点（swing highs/lows）+ 后续已扫清过滤 ---
  const barVols = klines.map(barQuoteVolume);
  const avgBarVol = barVols.reduce((s, v) => s + v, 0) / n;
  const localVolWeightOf = (idx: number): number => {
    const start = Math.max(0, idx - 1);
    const end = Math.min(n - 1, idx + 1);
    let sum = 0;
    for (let j = start; j <= end; j += 1) sum += barVols[j]!;
    const meanLocal = sum / (end - start + 1);
    return clampWeight(avgBarVol > 0 ? meanLocal / avgBarVol : 1, 0.5, 3.0);
  };

  // O(n) 后缀极值：仅用于判定该波段极值之后是否已有更晚的已收盘 K 线扫穿对应止损/清算位（严格只用已收盘 klines）
  const suffixMaxHigh = new Array<number>(n).fill(-Infinity);
  const suffixMinLow = new Array<number>(n).fill(Infinity);
  for (let i = n - 2; i >= 0; i -= 1) {
    suffixMaxHigh[i] = Math.max(suffixMaxHigh[i + 1]!, klines[i + 1]!.high);
    suffixMinLow[i] = Math.min(suffixMinLow[i + 1]!, klines[i + 1]!.low);
  }

  interface SwingAnchor {
    price: number;
    idx: number;
    volWeight: number;
    isWindowExtreme: boolean;
  }

  const rawSwingHighs: SwingAnchor[] = [];
  const rawSwingLows: SwingAnchor[] = [];
  let maxHighIdx = 0;
  let minLowIdx = 0;
  for (let i = 0; i < n; i += 1) {
    if (klines[i]!.high >= klines[maxHighIdx]!.high) maxHighIdx = i;
    if (klines[i]!.low <= klines[minLowIdx]!.low) minLowIdx = i;
  }

  for (let i = 1; i < n - 1; i += 1) {
    const prev = klines[i - 1]!;
    const curr = klines[i]!;
    const next = klines[i + 1]!;
    if (curr.high >= prev.high && curr.high >= next.high) {
      rawSwingHighs.push({
        price: curr.high,
        idx: i,
        volWeight: localVolWeightOf(i),
        isWindowExtreme: i === maxHighIdx,
      });
    }
    if (curr.low <= prev.low && curr.low <= next.low) {
      rawSwingLows.push({
        price: curr.low,
        idx: i,
        volWeight: localVolWeightOf(i),
        isWindowExtreme: i === minLowIdx,
      });
    }
  }
  if (!rawSwingHighs.some((s) => s.idx === maxHighIdx)) {
    rawSwingHighs.push({
      price: klines[maxHighIdx]!.high,
      idx: maxHighIdx,
      volWeight: localVolWeightOf(maxHighIdx),
      isWindowExtreme: true,
    });
  }
  if (!rawSwingLows.some((s) => s.idx === minLowIdx)) {
    rawSwingLows.push({
      price: klines[minLowIdx]!.low,
      idx: minLowIdx,
      volWeight: localVolWeightOf(minLowIdx),
      isWindowExtreme: true,
    });
  }

  const selectTopSwings = (swings: SwingAnchor[], limit: number): SwingAnchor[] => {
    const ranked = [...swings].sort((a, b) => {
      if (a.isWindowExtreme !== b.isWindowExtreme) return a.isWindowExtreme ? -1 : 1;
      const scoreA = a.volWeight * (1 + 0.25 * (a.idx / Math.max(1, n - 1)));
      const scoreB = b.volWeight * (1 + 0.25 * (b.idx / Math.max(1, n - 1)));
      return scoreB - scoreA;
    });
    const picked: SwingAnchor[] = [];
    for (const s of ranked) {
      if (picked.length >= limit) break;
      if (picked.some((p) => Math.abs(p.price - s.price) / Math.max(p.price, 1e-12) < 0.006)) {
        continue;
      }
      picked.push(s);
    }
    return picked;
  };

  const swingHighs = selectTopSwings(rawSwingHighs, 3);
  const swingLows = selectTopSwings(rawSwingLows, 3);

  for (const sh of swingHighs) {
    const postMax = suffixMaxHigh[sh.idx]!;
    const postMin = suffixMinLow[sh.idx]!;
    const extremeBoost = sh.isWindowExtreme ? 1.2 : 1.0;

    // 1) 波段前高外侧 +0.35%：空头密集止损扫荡位（未被后续 K 线扫穿才有效）
    const stopSweep = sh.price * 1.0035;
    if (postMax < stopSweep) {
      pushIfActive({
        price: stopSweep,
        kind: 'short_liq',
        leverageLabel: sh.isWindowExtreme ? '前高止损簇' : '波高止损簇',
        anchorPrice: sh.price,
        anchorSource: 'swing_high',
        rawWeight: sh.volWeight * 1.25 * extremeBoost,
      });
    }
    // 2) 波段前高做空防守盘的上方清算位 & 追高被套多头的下方清算位
    for (const tier of LEVERAGE_LIQ_TIERS) {
      const shortLiq = sh.price * (1 + tier.dist);
      if (postMax < shortLiq) {
        pushIfActive({
          price: shortLiq,
          kind: 'short_liq',
          leverageLabel: `${tier.label}空@波高`,
          anchorPrice: sh.price,
          anchorSource: 'swing_high',
          rawWeight: sh.volWeight * tier.popularity * 0.9 * extremeBoost,
        });
      }
      const trappedLongLiq = sh.price * (1 - tier.dist);
      if (postMin > trappedLongLiq) {
        pushIfActive({
          price: trappedLongLiq,
          kind: 'long_liq',
          leverageLabel: `${tier.label}多@波高`,
          anchorPrice: sh.price,
          anchorSource: 'swing_high',
          rawWeight: sh.volWeight * tier.popularity * 0.75 * extremeBoost,
        });
      }
    }
  }

  for (const sl of swingLows) {
    const postMax = suffixMaxHigh[sl.idx]!;
    const postMin = suffixMinLow[sl.idx]!;
    const extremeBoost = sl.isWindowExtreme ? 1.2 : 1.0;

    // 1) 波段前低外侧 -0.35%：多头密集止损扫荡位（未被后续 K 线扫穿才有效）
    const stopSweep = sl.price * 0.9965;
    if (postMin > stopSweep) {
      pushIfActive({
        price: stopSweep,
        kind: 'long_liq',
        leverageLabel: sl.isWindowExtreme ? '前低止损簇' : '波低止损簇',
        anchorPrice: sl.price,
        anchorSource: 'swing_low',
        rawWeight: sl.volWeight * 1.25 * extremeBoost,
      });
    }
    // 2) 波段前低抄底多头的下方清算位 & 破位追空被套空头的上方清算位
    for (const tier of LEVERAGE_LIQ_TIERS) {
      const longLiq = sl.price * (1 - tier.dist);
      if (postMin > longLiq) {
        pushIfActive({
          price: longLiq,
          kind: 'long_liq',
          leverageLabel: `${tier.label}多@波低`,
          anchorPrice: sl.price,
          anchorSource: 'swing_low',
          rawWeight: sl.volWeight * tier.popularity * 0.9 * extremeBoost,
        });
      }
      const trappedShortLiq = sl.price * (1 + tier.dist);
      if (postMax < trappedShortLiq) {
        pushIfActive({
          price: trappedShortLiq,
          kind: 'short_liq',
          leverageLabel: `${tier.label}空@波低`,
          anchorPrice: sl.price,
          anchorSource: 'swing_low',
          rawWeight: sl.volWeight * tier.popularity * 0.75 * extremeBoost,
        });
      }
    }
  }

  if (raw.length === 0) return [];

  // --- C) 同侧 0.8% 重叠簇按成交量加权合并（高权重锚点优先成核，累加共振密度） ---
  raw.sort((a, b) => b.rawWeight - a.rawWeight);

  interface MergedCluster {
    price: number;
    kind: 'short_liq' | 'long_liq';
    leverageLabel: string;
    anchorPrice: number;
    anchorSource: 'poc' | 'hvn' | 'swing_high' | 'swing_low';
    totalWeight: number;
  }

  const clusters: MergedCluster[] = [];
  for (const cand of raw) {
    const existing = clusters.find(
      (c) =>
        c.kind === cand.kind &&
        Math.abs(c.price - cand.price) / Math.max(c.price, 1e-12) < 0.008,
    );
    if (existing) {
      const nextWeight = existing.totalWeight + cand.rawWeight;
      existing.price =
        (existing.price * existing.totalWeight + cand.price * cand.rawWeight) / nextWeight;
      existing.totalWeight = nextWeight;
    } else {
      clusters.push({
        price: cand.price,
        kind: cand.kind,
        leverageLabel: cand.leverageLabel,
        anchorPrice: cand.anchorPrice,
        anchorSource: cand.anchorSource,
        totalWeight: cand.rawWeight,
      });
    }
  }

  // --- D) 结合「成交量权重」与「距现价距离」综合磁吸强度降序排序 ---
  const scored = clusters.map((c) => {
    const off = offsetPct(c.price, currentPrice);
    const magnetScore = c.totalWeight / (1 + Math.abs(off) / 3.0);
    return {
      zone: {
        price: c.price,
        offsetPct: off,
        kind: c.kind,
        leverageLabel: c.leverageLabel,
        anchorPrice: c.anchorPrice,
        anchorSource: c.anchorSource,
        weight: round2(magnetScore),
      } satisfies LiquidationZone,
      magnetScore,
    };
  });

  scored.sort((a, b) => {
    if (Math.abs(b.magnetScore - a.magnetScore) > 1e-6) {
      return b.magnetScore - a.magnetScore;
    }
    return Math.abs(a.zone.offsetPct) - Math.abs(b.zone.offsetPct);
  });

  return scored.slice(0, 12).map((s) => s.zone);
}

/**
 * 将筹码结构与清算磁吸区格式化成单行高信息密度结论，直接喂给 LLM。
 */
export function formatVolumeProfileLine(vp: VolumeProfileResult): string {
  const posCn =
    vp.pricePosition === 'above_va'
      ? '价值区上方'
      : vp.pricePosition === 'below_va'
        ? '价值区下方'
        : '价值区内';

  const parts: string[] = [
    `POC ${formatCompactPrice(vp.poc)}(${fmtSignedPct(vp.pocOffsetPct)})`,
    `VA[${formatCompactPrice(vp.val)}~${formatCompactPrice(vp.vah)},${posCn}]`,
  ];

  const STRONG_WALL_MIN_SHARE = 0.05;
  if (vp.upperWall) {
    const sharePct = Math.round(vp.upperWall.volumeShare * 100);
    if (vp.upperWall.volumeShare >= STRONG_WALL_MIN_SHARE) {
      parts.push(
        `上阻力墙 ${formatCompactPrice(vp.upperWall.price)}(${fmtSignedPct(vp.upperWall.offsetPct)},占${sharePct}%)`,
      );
    } else {
      parts.push(
        `弱阻力 ${formatCompactPrice(vp.upperWall.price)}(${fmtSignedPct(vp.upperWall.offsetPct)},占${sharePct}%·非硬墙)`,
      );
    }
  }
  if (vp.lowerWall) {
    const sharePct = Math.round(vp.lowerWall.volumeShare * 100);
    if (vp.lowerWall.volumeShare >= STRONG_WALL_MIN_SHARE) {
      parts.push(
        `下支撑墙 ${formatCompactPrice(vp.lowerWall.price)}(${fmtSignedPct(vp.lowerWall.offsetPct)},占${sharePct}%)`,
      );
    } else {
      parts.push(
        `弱支撑 ${formatCompactPrice(vp.lowerWall.price)}(${fmtSignedPct(vp.lowerWall.offsetPct)},占${sharePct}%·非硬墙)`,
      );
    }
  }
  const liqParts: string[] = [];
  if (vp.nearestShortLiq) {
    liqParts.push(
      `上${formatCompactPrice(vp.nearestShortLiq.price)}(${fmtSignedPct(vp.nearestShortLiq.offsetPct)},${vp.nearestShortLiq.leverageLabel})`,
    );
  }
  if (vp.nearestLongLiq) {
    liqParts.push(
      `下${formatCompactPrice(vp.nearestLongLiq.price)}(${fmtSignedPct(vp.nearestLongLiq.offsetPct)},${vp.nearestLongLiq.leverageLabel})`,
    );
  }
  if (liqParts.length > 0) parts.push(`清算磁吸(强平燃料·非阻力墙) ${liqParts.join(' / ')}`);

  return parts.join(' · ');
}
