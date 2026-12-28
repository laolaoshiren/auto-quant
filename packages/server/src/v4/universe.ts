/**
 * AutoQuant V4.5 统一流动性宇宙层 2.0（`packages/server/src/v4/universe.ts`）
 *
 * 设计原则（4 年跨牛熊实证 + 16 币未见新世代防偏）：
 *   1. 线上与离线回测 100% 同源：使用近 7 日（42 根已收盘 4h K 线按 6 根分桶）中位日均成交额，
 *      彻底免疫单日拉盘尖峰，绝不碰微盘妖币；
 *   2. 30 天上市成熟度硬闸门：`bars4hCount >= 180` 且（若有）`nowMs - onboardDate >= 30d`
 *      （当前已持仓标的豁免，永不丢弃已有仓位的退出跟踪）；
 *   3. 自动剔除稳定币与非加密资产（美股/贵金属/外汇永续）；
 *   4. 资金自适应过滤：自动跳过「交易所最小名义 > 权益 45%」的标的（如 100 U 账户自动跳过 BTCUSDT），
 *      并按当前资金体量平滑缩放并发仓位与篮子宽度 K（<300U → K=3/≤8仓，300–700U → K=4/≤12仓，≥700U → K=5/≤16仓）。
 */

import { isNonCryptoAsset, isStableBaseAsset, normalizeSymbol, type Kline } from '@aq/shared';

/** V4 引擎 B（宏观 CTA 趋势 2.0）严格限定的 12 大高流动主流合约池。 */
export const V4_CTA_MAJORS: readonly string[] = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'BCHUSDT',
  'SUIUSDT',
] as const;

export const V4_CTA_MAJOR_SET: ReadonlySet<string> = new Set(V4_CTA_MAJORS);

/** V4 引擎 A（资金费套利）与引擎 C（CSMOM 5d）优先覆盖的头部流动池上限。 */
export const V4_CARRY_UNIVERSE_LIMIT = 45;

/** 单标的交易所最小下单额占账户权益最大允许比例（45%）：超出说明账户过小无法精细控仓。 */
export const V4_MAX_MIN_NOTIONAL_EQUITY_RATIO = 0.45;

/** V4.5 上市成熟度硬门槛：至少 180 根已收盘 4h K 线（30 天）。 */
export const V4_MIN_LISTING_BARS_4H = 180;

/** V4.5 上市成熟度毫秒门槛：至少上市满 30 天。 */
export const V4_MIN_LISTING_AGE_MS = 30 * 24 * 3_600_000;

/**
 * 计算近 7 日中位日均成交额（USDT，免疫单日拉盘尖峰）。
 *
 * - 当 `klines4h.length >= 42`：取末尾 42 根已收盘 4h K 线，按连续 6 根划为 7 个自然日桶
 *   `D_d = sum(quoteVolume)`，升序排列后取中位数 `D[3]`；
 * - 当 `6 <= klines4h.length < 42`：降级为按可用天数折算的日均成交额 `sum(quoteVolume) / (len / 6)`；
 * - 当 `< 6` 根（不足 1 日）或无有效成交额数据：返回 `null`。
 */
export function computeMedianDailyDollarVol(klines4h: readonly Kline[]): number | null {
  const len = klines4h.length;
  if (len < 6) return null;

  if (len >= 42) {
    const tail = klines4h.slice(-42);
    const buckets: number[] = [];
    let validBars = 0;
    for (let d = 0; d < 7; d += 1) {
      let daySum = 0;
      for (let j = 0; j < 6; j += 1) {
        const qv = tail[d * 6 + j]!.quoteVolume;
        if (Number.isFinite(qv) && qv >= 0) {
          daySum += qv;
          validBars += 1;
        }
      }
      buckets.push(daySum);
    }
    if (validBars === 0) return null;
    buckets.sort((a, b) => a - b);
    return buckets[3]!;
  }

  let total = 0;
  let validBars = 0;
  for (let i = 0; i < len; i += 1) {
    const qv = klines4h[i]!.quoteVolume;
    if (Number.isFinite(qv) && qv >= 0) {
      total += qv;
      validBars += 1;
    }
  }
  if (validBars === 0) return null;
  const days = len / 6;
  return total / days;
}

export interface V4UniverseCandidate {
  symbol: string;
  price: number;
  /** 近 7 日中位日均成交额（USDT）；兼容旧调用方传入 7d 均量或 24h 成交额。 */
  avgDailyDollarVolUsd: number;
  /** 交易所该标的最小合法下单名义额（USDT）。 */
  minNotionalUsd: number;
  /** 合约交易状态（若传入且非 TRADING 则过滤）。 */
  status?: string;
  /** 已收盘 4h K 线根数（提供且 `< 180` 时视为上市未满 30 天予以过滤，已持仓豁免）。 */
  bars4hCount?: number;
  /** 交易所合约上线时间戳（ms；提供且距 `nowMs` 不足 30 天时过滤，已持仓豁免）。 */
  onboardDate?: number;
}

export interface V4CapitalTier {
  /** 资金费套利/动量单边持仓数量 K（多 K 个 + 空 K 个）。 */
  carryK: number;
  /** 迟滞保留排名阈值（2K：已在仓且仍在前 2K 内不换仓，压低换手磨损）。 */
  carryHoldRank: number;
  /** 净额合成后的最大并发持仓上限。 */
  maxPositions: number;
  /** 档位说明标签。 */
  tierLabel: string;
}

/**
 * 按账户当前权益自适应决定 V4 组合宽度与资金费/动量篮子 K 值（纯函数）。
 * 保证 100 U 小资金不会碎成过小名义额被拒，同时 1,000 U+ 资金吃满完整分散度红利。
 */
export function resolveV4CapitalTier(equityUsd: number): V4CapitalTier {
  const eq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 100;
  if (eq < 300) {
    return { carryK: 3, carryHoldRank: 6, maxPositions: 8, tierLabel: '小资金紧凑档(<300U · K=3/≤8仓)' };
  }
  if (eq < 700) {
    return { carryK: 4, carryHoldRank: 8, maxPositions: 12, tierLabel: '中资金均衡档(300–700U · K=4/≤12仓)' };
  }
  return { carryK: 5, carryHoldRank: 10, maxPositions: 16, tierLabel: '标准全分散档(≥700U · K=5/≤16仓)' };
}

export interface V4UniverseSelection {
  /** 资金费套利与跨截面动量可用池（按流动性降序，最多 limit 个）。 */
  carrySymbols: string[];
  /** 宏观趋势可用池（Top 12 主流中满足流动性、成熟度与最小名义门槛的子集）。 */
  trendSymbols: string[];
  /** 因小资金最小名义过高而自动跳过的标的（如 100 U 下的 BTCUSDT）。 */
  skippedByMinNotional: string[];
  /** 因上市未满 30 天（`<180` 根 4h K 线或 `onboardDate < 30d`）而跳过的次新标的。 */
  skippedByMaturity: string[];
  /** 资金自适应宽度档位。 */
  capitalTier: V4CapitalTier;
}

/**
 * 构建 V4.5 统一可交易流动性宇宙（严格无前视、线上与回测 1:1 共享）。
 */
export function selectV4Universe(input: {
  candidates: readonly V4UniverseCandidate[];
  equityUsd: number;
  minDailyDollarVolUsd?: number;
  maxCarrySymbols?: number;
  /** 当前时间戳（ms），用于 `onboardDate` 30 天上市成熟度校验。 */
  nowMs?: number;
  /** 当前已持仓标的集合：豁免成熟度新开过滤，确保永不从退出跟踪中丢失。 */
  heldSymbols?: ReadonlySet<string>;
}): V4UniverseSelection {
  const minVol = input.minDailyDollarVolUsd ?? 10_000_000;
  const maxCarry = Math.max(10, input.maxCarrySymbols ?? V4_CARRY_UNIVERSE_LIMIT);
  const eq = Number.isFinite(input.equityUsd) && input.equityUsd > 0 ? input.equityUsd : 100;
  const capitalTier = resolveV4CapitalTier(eq);
  const skippedByMinNotional: string[] = [];
  const skippedByMaturity: string[] = [];

  const heldNorm = new Set<string>();
  if (input.heldSymbols) {
    for (const rawHeld of input.heldSymbols) {
      const norm = normalizeSymbol(rawHeld);
      if (norm) heldNorm.add(norm);
    }
  }

  const nowMs =
    input.nowMs !== undefined && Number.isFinite(input.nowMs) && input.nowMs > 0
      ? input.nowMs
      : undefined;

  const dedup = new Map<string, V4UniverseCandidate>();
  for (const raw of input.candidates) {
    const sym = normalizeSymbol(raw.symbol);
    if (!sym || !sym.endsWith('USDT')) continue;
    if (raw.status && raw.status.toUpperCase() !== 'TRADING') continue;
    if (!Number.isFinite(raw.price) || raw.price <= 0) continue;
    if (!Number.isFinite(raw.avgDailyDollarVolUsd) || raw.avgDailyDollarVolUsd < minVol) continue;
    if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;

    const isHeld = heldNorm.has(sym);
    if (!isHeld) {
      const immatureBars =
        raw.bars4hCount !== undefined &&
        Number.isFinite(raw.bars4hCount) &&
        raw.bars4hCount < V4_MIN_LISTING_BARS_4H;
      const immatureOnboard =
        raw.onboardDate !== undefined &&
        Number.isFinite(raw.onboardDate) &&
        raw.onboardDate > 0 &&
        nowMs !== undefined &&
        nowMs - raw.onboardDate < V4_MIN_LISTING_AGE_MS;
      if (immatureBars || immatureOnboard) {
        skippedByMaturity.push(sym);
        continue;
      }
    }

    dedup.set(sym, { ...raw, symbol: sym });
  }

  const eligible: V4UniverseCandidate[] = [];
  for (const row of dedup.values()) {
    const minN = Number.isFinite(row.minNotionalUsd) && row.minNotionalUsd > 0 ? row.minNotionalUsd : 6;
    if (minN > eq * V4_MAX_MIN_NOTIONAL_EQUITY_RATIO) {
      skippedByMinNotional.push(row.symbol);
      continue;
    }
    eligible.push(row);
  }

  eligible.sort((a, b) =>
    b.avgDailyDollarVolUsd !== a.avgDailyDollarVolUsd
      ? b.avgDailyDollarVolUsd - a.avgDailyDollarVolUsd
      : a.symbol.localeCompare(b.symbol),
  );
  const carrySymbols = eligible.slice(0, maxCarry).map((r) => r.symbol);

  const eligibleSet = new Set(eligible.map((r) => r.symbol));
  const trendSymbols = V4_CTA_MAJORS.filter((sym) => eligibleSet.has(sym));

  return {
    carrySymbols,
    trendSymbols,
    skippedByMinNotional: skippedByMinNotional.sort(),
    skippedByMaturity: [...new Set(skippedByMaturity)].sort(),
    capitalTier,
  };
}
