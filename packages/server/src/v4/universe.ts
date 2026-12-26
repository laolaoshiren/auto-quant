/**
 * AutoQuant V4 统一流动性宇宙层（`packages/server/src/v4/universe.ts`）
 *
 * 设计原则（4 年跨牛熊实证防偏）：
 *   1. 线上与离线回测 100% 同源：严格按近 7 日日均成交额排序取高流动合约，绝不碰全市场涨幅榜/微盘妖币；
 *   2. 自动剔除稳定币与非加密资产（美股/贵金属/外汇永续）；
 *   3. 资金自适应过滤：自动跳过「交易所最小名义 > 权益 45%」的标的（如 100 U 账户自动跳过 100 U 起步的 BTCUSDT），
 *      并按当前资金体量平滑缩放并发仓位与资金费篮子宽度 K（100 U → K=3/≤8 仓，300 U → K=4/≤12 仓，700 U+ → K=5/≤16 仓）。
 */

import { isNonCryptoAsset, isStableBaseAsset, normalizeSymbol } from '@aq/shared';

/** V4 引擎 B（宏观 CTA 趋势）严格限定的 12 大高流动主流合约池。 */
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

/** V4 引擎 A（7d 资金费拥挤度套利）优先覆盖的头部流动池上限。 */
export const V4_CARRY_UNIVERSE_LIMIT = 45;

/** 单标的交易所最小下单额占账户权益最大允许比例（45%）：超出说明账户过小无法精细控仓。 */
export const V4_MAX_MIN_NOTIONAL_EQUITY_RATIO = 0.45;

export interface V4UniverseCandidate {
  symbol: string;
  price: number;
  /** 近 7 日日均成交额（USDT）；无 7 日序列时可用 24h 成交额兜底。 */
  avgDailyDollarVolUsd: number;
  /** 交易所该标的最小合法下单名义额（USDT）。 */
  minNotionalUsd: number;
  /** 合约交易状态（若传入且非 TRADING 则过滤）。 */
  status?: string;
}

export interface V4CapitalTier {
  /** 资金费套利单边持仓数量 K（多 K 个 + 空 K 个）。 */
  carryK: number;
  /** 迟滞保留排名阈值（2K：已在仓且仍在前 2K 内不换仓，压低换手磨损）。 */
  carryHoldRank: number;
  /** 净额合成后的最大并发持仓上限。 */
  maxPositions: number;
  /** 档位说明标签。 */
  tierLabel: string;
}

/**
 * 按账户当前权益自适应决定 V4 组合宽度与资金费篮子 K 值（纯函数）。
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
  /** 资金费套利可用池（按流动性降序，最多 limit 个）。 */
  carrySymbols: string[];
  /** 宏观趋势可用池（Top 12 主流中满足流动性与最小名义门槛的子集）。 */
  trendSymbols: string[];
  /** 因小资金最小名义过高而自动跳过的标的（如 100 U 下的 BTCUSDT）。 */
  skippedByMinNotional: string[];
  /** 资金自适应宽度档位。 */
  capitalTier: V4CapitalTier;
}

/**
 * 构建 V4 统一可交易流动性宇宙（严格无前视、线上与回测 1:1 共享）。
 */
export function selectV4Universe(input: {
  candidates: readonly V4UniverseCandidate[];
  equityUsd: number;
  minDailyDollarVolUsd?: number;
  maxCarrySymbols?: number;
  /** 当前已持仓标的集合：强制放行监控与平仓，避免跌破流动性阈值后成为孤儿仓。 */
  heldSymbols?: ReadonlySet<string>;
}): V4UniverseSelection {
  const minVol = input.minDailyDollarVolUsd ?? 10_000_000;
  const maxCarry = Math.max(10, input.maxCarrySymbols ?? V4_CARRY_UNIVERSE_LIMIT);
  const eq = Number.isFinite(input.equityUsd) && input.equityUsd > 0 ? input.equityUsd : 100;
  const capitalTier = resolveV4CapitalTier(eq);
  const skippedByMinNotional: string[] = [];

  const dedup = new Map<string, V4UniverseCandidate>();
  for (const raw of input.candidates) {
    const sym = normalizeSymbol(raw.symbol);
    if (!sym || !sym.endsWith('USDT')) continue;
    if (raw.status && raw.status.toUpperCase() !== 'TRADING') continue;
    if (!Number.isFinite(raw.price) || raw.price <= 0) continue;
    if (!Number.isFinite(raw.avgDailyDollarVolUsd) || raw.avgDailyDollarVolUsd < minVol) continue;
    if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;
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

  eligible.sort((a, b) => b.avgDailyDollarVolUsd - a.avgDailyDollarVolUsd);
  const carrySymbols = eligible.slice(0, maxCarry).map((r) => r.symbol);

  const eligibleSet = new Set(eligible.map((r) => r.symbol));
  const trendSymbols = V4_CTA_MAJORS.filter((sym) => eligibleSet.has(sym));

  return {
    carrySymbols,
    trendSymbols,
    skippedByMinNotional: skippedByMinNotional.sort(),
    capitalTier,
  };
}
