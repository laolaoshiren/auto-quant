/**
 * AutoQuant V5 统一流动性宇宙层 & 小资金平权引擎（`packages/server/src/v4/universe.ts`）
 *
 * 设计原则（4Y-45 + 2Y-35 + U16 + $100U/$250U 小资金平权实证认证）：
 *   1. 线上与离线回测 100% 同源：使用近 7 日（42 根已收盘 4h K 线按 6 根分桶）中位日均成交额，
 *      彻底免疫单日拉盘尖峰，绝不碰微盘妖币；
 *   2. 30 天上市成熟度硬闸门：`bars4hCount >= 180` 且（若有）`nowMs - onboardDate >= 30d`
 *      （当前已持仓标的豁免，永不丢弃已有仓位的退出跟踪）；
 *   3. 自动剔除稳定币与非加密资产（美股/贵金属/外汇永续）；
 *   4. **V5 小资金平权（Small-Capital Parity）**：
 *      - 全局单标的最小名义上限收紧至 `25%`（`V4_MAX_MIN_NOTIONAL_EQUITY_RATIO = 0.25`），干净跳过不可精细下单的高门槛合约（如 $100U 跳过 BTCUSDT）；
 *      - 全分散宽度平权：`< $250U → K=5 / hold=10 / maxPos=14`，`>= $250U → K=5 / hold=10 / maxPos=16`；
 *      - `< $250U` 中性引擎池优先过滤 `minNotional <= max($10, 12% × equity)`（不足 14 币自动回退全池），
 *        让 $100U 账户在 Carry / CSMOM / FlowAttn 上实现 91%+ 复利平权且 0 碎单报废。
 */

import { isNonCryptoAsset, isStableBaseAsset, normalizeSymbol, type Kline } from '@aq/shared';

/** V5 引擎 B（宏观 CTA 趋势 3.0）严格限定的 12 大高流动主流合约池。 */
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

/** V5 中性引擎（Carry 3.0 / CSMOM 5d / FlowAttn）优先覆盖的头部流动池上限。 */
export const V4_CARRY_UNIVERSE_LIMIT = 45;

/** 单标的交易所最小下单额占账户权益最大允许比例（V5 锁定 25%）：超出说明账户过小无法精细控仓。 */
export const V4_MAX_MIN_NOTIONAL_EQUITY_RATIO = 0.25;

/** V5 小资金平权阈值（USDT）：低于 250U 启用 14 仓全分散平权与中性池最小名义优先过滤。 */
export const V5_SMALL_CAP_EQUITY_THRESHOLD_USD = 250;

/** V5 小资金中性池过滤回退门槛：过滤后不足 14 个标的时自动回退至完整池。 */
export const V5_SMALL_CAP_MIN_NEUTRAL_POOL = 14;

/** V4.5/V5 上市成熟度硬门槛：至少 180 根已收盘 4h K 线（30 天）。 */
export const V4_MIN_LISTING_BARS_4H = 180;

/** V4.5/V5 上市成熟度毫秒门槛：至少上市满 30 天。 */
export const V4_MIN_LISTING_AGE_MS = 30 * 24 * 3_600_000;

/** 可选实时盘口微结构点差上限（bps）：仅当调用方传入 `spreadBps` 时生效，拦截纸薄操纵盘口。 */
export const V5_MAX_LIVE_SPREAD_BPS = 25;

/** 可选实时盘口近端深度下限（USDT）：仅当调用方传入 `topDepthUsd` 时生效。 */
export const V5_MIN_LIVE_TOP_DEPTH_USD = 15_000;

/**
 * 计算单标的真实可执行最小下单名义额（USDT）：
 * 同时计入交易所 `minNotional` 与 1 手合约步长价值 `max(stepSize, minQty) * price * 1.01`，
 * 彻底消除如 `AVAXUSDT (minNotional=$5, stepSize=1)` 在小资金账户下取整为 0 张拒单的边界 BUG。
 */
export function computeEffectiveMinNotionalUsd(
  minNotionalUsd: number,
  price?: number | null,
  stepSize?: number | null,
  minQty?: number | null,
): number {
  const base =
    Number.isFinite(minNotionalUsd) && minNotionalUsd > 0 ? Math.max(5, minNotionalUsd) : 6;
  if (price === undefined || price === null || !Number.isFinite(price) || price <= 0) return base;
  const qtyFloor = Math.max(
    stepSize !== undefined && stepSize !== null && Number.isFinite(stepSize) && stepSize > 0
      ? stepSize
      : 0,
    minQty !== undefined && minQty !== null && Number.isFinite(minQty) && minQty > 0 ? minQty : 0,
  );
  if (!(qtyFloor > 0)) return base;
  return Math.max(base, qtyFloor * price * 1.01);
}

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
  /** 可选：交易所最小数量步长（LOT_SIZE.stepSize，用于拦截如 AVAXUSDT 1 张 > $5 造成的 0 张取整拒单）。 */
  stepSize?: number;
  /** 可选：交易所最小下单数量（LOT_SIZE.minQty）。 */
  minQty?: number;
  /** 可选：实时盘口买卖点差（bps；提供且超 `maxSpreadBps` 时视为纸薄操纵盘口过滤，已持仓豁免）。 */
  spreadBps?: number | null;
  /** 可选：实时近端盘口深度（USDT；提供且低于 `minTopDepthUsd` 时过滤，已持仓豁免）。 */
  topDepthUsd?: number | null;
  /** 合约交易状态（若传入且非 TRADING 则过滤）。 */
  status?: string;
  /** 已收盘 4h K 线根数（提供且 `< 180` 时视为上市未满 30 天予以过滤，已持仓豁免）。 */
  bars4hCount?: number;
  /** 交易所合约上线时间戳（ms；提供且距 `nowMs` 不足 30 天时过滤，已持仓豁免）。 */
  onboardDate?: number;
}

export interface V4CapitalTier {
  /** 中性引擎（Carry / CSMOM / FlowAttn）单边持仓数量 K（多 K 个 + 空 K 个）。 */
  carryK: number;
  /** 迟滞保留排名阈值（2K：已在仓且仍在前 2K 内不换仓，压低换手磨损）。 */
  carryHoldRank: number;
  /** 净额合成后的最大并发持仓上限。 */
  maxPositions: number;
  /** 档位说明标签。 */
  tierLabel: string;
}

/**
 * 按账户当前权益自适应决定 V5 组合宽度与篮子 K 值（纯函数，小资金平权）：
 * - `< $250U`：`K=5 / hold=10 / maxPos=14`（配合 Dual-Pod 2x+ 总杠杆与 RedistOnly 实现 91%+ 小资金复利平权）；
 * - `>= $250U`：`K=5 / hold=10 / maxPos=16`（完整机构分散度）。
 */
export function resolveV4CapitalTier(equityUsd: number): V4CapitalTier {
  const eq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 100;
  if (eq < V5_SMALL_CAP_EQUITY_THRESHOLD_USD) {
    return {
      carryK: 5,
      carryHoldRank: 10,
      maxPositions: 14,
      tierLabel: '小资金平权档(<250U · K=5/≤14仓)',
    };
  }
  return {
    carryK: 5,
    carryHoldRank: 10,
    maxPositions: 16,
    tierLabel: '标准全分散档(≥250U · K=5/≤16仓)',
  };
}

/**
 * V5 小资金中性引擎池过滤（pure）：
 * 对 `< $250U` 账户优先筛选 `minNotional <= max($10, 12% × equity)` 的易成交合约；
 * 若满足条件的标的不足 14 个，自动回退返回原始全池避免信号池枯竭。
 */
export function filterSmallCapNeutralPool(
  symbols: readonly string[],
  equityUsd: number,
  minNotionalOf: (symbol: string) => number,
): string[] {
  const eq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 100;
  if (eq >= V5_SMALL_CAP_EQUITY_THRESHOLD_USD) return [...symbols];
  const cap = Math.max(10, eq * 0.12);
  const filtered = symbols.filter((s) => {
    const raw = minNotionalOf(s);
    const effMin = Number.isFinite(raw) && raw > 0 ? Math.max(5, raw) : 6;
    return effMin <= cap;
  });
  return filtered.length >= V5_SMALL_CAP_MIN_NEUTRAL_POOL ? filtered : [...symbols];
}

export interface V4UniverseSelection {
  /** 中性引擎（Carry 3.0 / CSMOM 5d / FlowAttn）可用池（已对 <$250U 应用小资金最小名义优先过滤，按流动性降序）。 */
  carrySymbols: string[];
  /** 全部通过全局门槛的头部流动池（未做 <$250U 中性过滤，供 72h 危机相关性遥测使用）。 */
  liquidSymbols: string[];
  /** 宏观趋势可用池（Top 12 主流中满足流动性、成熟度与全局 25% 最小名义门槛的子集）。 */
  trendSymbols: string[];
  /** 因小资金最小名义过高（> 25% 权益）而自动跳过的标的（如 100 U 下的 BTCUSDT）。 */
  skippedByMinNotional: string[];
  /** 因上市未满 30 天（`<180` 根 4h K 线或 `onboardDate < 30d`）而跳过的次新标的。 */
  skippedByMaturity: string[];
  /** 因实时盘口点差过大或深度纸薄而跳过的微结构高危标的（可选字段有传入时生效）。 */
  skippedByMicrostructure?: string[];
  /** 资金自适应宽度档位。 */
  capitalTier: V4CapitalTier;
}

/**
 * 构建 V5 统一可交易流动性宇宙（严格无前视、线上与回测 1:1 共享）。
 */
export function selectV4Universe(input: {
  candidates: readonly V4UniverseCandidate[];
  equityUsd: number;
  minDailyDollarVolUsd?: number;
  maxCarrySymbols?: number;
  /** 可选覆盖单标的最小下单额占权益上限比例（默认 `V4_MAX_MIN_NOTIONAL_EQUITY_RATIO = 0.25`）。 */
  maxMinNotionalRatio?: number;
  /** 可选覆盖实时盘口最大允许点差（bps，默认 `V5_MAX_LIVE_SPREAD_BPS = 25`）。 */
  maxSpreadBps?: number;
  /** 可选覆盖实时盘口最小允许近端深度（USDT，默认 `V5_MIN_LIVE_TOP_DEPTH_USD = 15_000`）。 */
  minTopDepthUsd?: number;
  /** 当前时间戳（ms），用于 `onboardDate` 30 天上市成熟度校验。 */
  nowMs?: number;
  /** 当前已持仓标的集合：豁免成熟度与盘口微结构新开过滤，确保永不从退出跟踪中丢失。 */
  heldSymbols?: ReadonlySet<string>;
}): V4UniverseSelection {
  const minVol = input.minDailyDollarVolUsd ?? 10_000_000;
  const maxCarry = Math.max(10, input.maxCarrySymbols ?? V4_CARRY_UNIVERSE_LIMIT);
  const maxMinRatio =
    input.maxMinNotionalRatio !== undefined &&
    Number.isFinite(input.maxMinNotionalRatio) &&
    input.maxMinNotionalRatio > 0
      ? input.maxMinNotionalRatio
      : V4_MAX_MIN_NOTIONAL_EQUITY_RATIO;
  const maxSpreadBps =
    input.maxSpreadBps !== undefined && Number.isFinite(input.maxSpreadBps) && input.maxSpreadBps > 0
      ? input.maxSpreadBps
      : V5_MAX_LIVE_SPREAD_BPS;
  const minTopDepthUsd =
    input.minTopDepthUsd !== undefined &&
    Number.isFinite(input.minTopDepthUsd) &&
    input.minTopDepthUsd >= 0
      ? input.minTopDepthUsd
      : V5_MIN_LIVE_TOP_DEPTH_USD;
  const eq = Number.isFinite(input.equityUsd) && input.equityUsd > 0 ? input.equityUsd : 100;
  const capitalTier = resolveV4CapitalTier(eq);
  const skippedByMinNotional: string[] = [];
  const skippedByMaturity: string[] = [];
  const skippedByMicrostructure: string[] = [];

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
      const wideSpread =
        raw.spreadBps !== undefined &&
        raw.spreadBps !== null &&
        Number.isFinite(raw.spreadBps) &&
        raw.spreadBps > maxSpreadBps;
      const thinDepth =
        raw.topDepthUsd !== undefined &&
        raw.topDepthUsd !== null &&
        Number.isFinite(raw.topDepthUsd) &&
        raw.topDepthUsd < minTopDepthUsd;
      if (wideSpread || thinDepth) {
        skippedByMicrostructure.push(sym);
        continue;
      }
    }

    dedup.set(sym, { ...raw, symbol: sym });
  }

  const eligible: V4UniverseCandidate[] = [];
  const minNotionalBySym = new Map<string, number>();
  for (const row of dedup.values()) {
    const minN = computeEffectiveMinNotionalUsd(
      row.minNotionalUsd,
      row.price,
      row.stepSize,
      row.minQty,
    );
    if (minN > eq * maxMinRatio) {
      skippedByMinNotional.push(row.symbol);
      continue;
    }
    minNotionalBySym.set(row.symbol, minN);
    eligible.push(row);
  }

  eligible.sort((a, b) =>
    b.avgDailyDollarVolUsd !== a.avgDailyDollarVolUsd
      ? b.avgDailyDollarVolUsd - a.avgDailyDollarVolUsd
      : a.symbol.localeCompare(b.symbol),
  );
  const liquidSymbols = eligible.slice(0, maxCarry).map((r) => r.symbol);
  const carrySymbols = filterSmallCapNeutralPool(
    liquidSymbols,
    eq,
    (sym) => minNotionalBySym.get(sym) ?? 6,
  );

  const eligibleSet = new Set(eligible.map((r) => r.symbol));
  const trendSymbols = V4_CTA_MAJORS.filter((sym) => eligibleSet.has(sym));

  return {
    carrySymbols,
    liquidSymbols,
    trendSymbols,
    skippedByMinNotional: skippedByMinNotional.sort(),
    skippedByMaturity: [...new Set(skippedByMaturity)].sort(),
    skippedByMicrostructure: [...new Set(skippedByMicrostructure)].sort(),
    capitalTier,
  };
}
