/**
 * AI500 v3 多原型四轨量化选币雷达（`packages/server/src/radar/ai500.ts`）
 *
 * 目标：在全市场数百个 USDT 永续合约中，通过纯确定性量化模型识别四类正交高盈亏比机会原型
 * （早期起爆 `ignition` / 强趋势缩量回踩 `pullback` / 极端挤压回收 `squeeze` / 波动压缩蓄势 `compression`），
 * 融合空间前置过滤（贴墙阻断）、BTC 4h Regime 条件化、衍生品微结构与横截面百分位排序，
 * 剔除低流动垃圾币、贴墙废票与已过度拉伸的追高陷阱，把高信噪比候选交给 `ai_managed` 大脑决策。
 *
 * 六维核心评分体系（满分 100，严格无前视偏差）：
 *   1. 多周期趋势共振（18 分）：1h + 15m 结构共振与动量加速为主，温和融合 4h 趋势（降低 4h EMA50 滞后权重）
 *   2. 放量真突破 & K 线实体饱满度（18 分）：量比放大 + 区间突破/低波蓄势扩张 + 过滤长影线插针与反砸派发
 *   3. 合约资金流共振（18 分）：价格方向与 OI 增仓同向确认，熊/牛逆势自动封顶防诱多/诱空
 *   4. Taker 主动买卖盘净流 & CVD（15 分）：按加密永续真实主动流分布校准（55%+ 满分、52.5%+ 优良）
 *   5. 资金费率非对称风控（13 分）：常规中性基线 + 严厉惩罚极端同向拥挤，轧空燃料转交 `squeeze` 原型确认
 *   6. 相对 BTC 超额强弱（RS Alpha）+ 启动位置与顺向空间（18 分）：强正相关核心因子，结合顺向距墙净空间加权
 */

import {
  CORE_MAJOR_SYMBOL_SET,
  isNonCryptoAsset,
  isStableBaseAsset,
  type Kline,
} from '@aq/shared';

import { atr, ema, last } from '../market/indicators.js';

/* -------------------------------------------------------------------------- */
/*  Public types                                                               */
/* -------------------------------------------------------------------------- */

export type RadarBias = 'long' | 'short' | 'neutral';

export type RadarTier = 'strong' | 'watch' | 'skip';

export type Ai500BtcRegime = 'bull_trend' | 'bear_trend' | 'range_chop';

export type Ai500Archetype = 'ignition' | 'pullback' | 'squeeze' | 'compression' | 'none';

export interface Ai500DerivativesFlowInput {
  /** 1h 强平偏斜度 ∈ [-1, 1]：(shortLiqUsd - longLiqUsd) / totalLiqUsd；正值偏空头强平（利多），负值偏多头强平（利空）。 */
  liquidationImbalance1h?: number | null;
  /** 大户多空持仓比（>1 多头占优，<1 空头占优）。 */
  topTraderLongShortRatio?: number | null;
  /** 大户多空持仓比变化百分比（%）。 */
  topTraderRatioChangePct?: number | null;
  /** 主动买卖量比（>1 主动买占优，<1 主动卖占优）。 */
  takerBuySellRatio?: number | null;
}

export interface RadarUniverseRow {
  symbol: string;
  price: number;
  quoteVolume24h: number;
  changePercent24h: number;
  high24h: number;
  low24h: number;
  fundingRate: number | null;
  openInterestUsd?: number | null;
}

export interface RadarLiquidityOptions {
  /** 24h 成交额硬下限（USDT，默认 20,000,000）。 */
  minQuoteVolume24h?: number;
  /** 持仓量硬下限（USDT，默认 8,000,000；若未提供 OI 则不因缺失误杀）。 */
  minOpenInterestUsd?: number;
  /** 是否排除稳定币（默认 true）。 */
  excludeStablecoins?: boolean;
  /** 是否排除非加密永续（美股/ETF/黄金/原油/股指等，默认 true）。 */
  excludeNonCrypto?: boolean;
  /** 永远豁免保留的标的（例如当前持仓、强制展开标的与核心主流池）。 */
  alwaysInclude?: ReadonlySet<string>;
}

export interface Ai500ScoreInput {
  symbol: string;
  price: number;
  quoteVolume24h: number;
  changePercent24h: number;
  fundingRate: number | null;
  /** 已收盘 15m K 线（建议 60–96 根，用于 15m 形态、Taker 流与聚合 1h 趋势）。 */
  klines15m: readonly Kline[];
  /** 已收盘 4h K 线（建议 30–60 根，用于大趋势背景）。 */
  klines4h: readonly Kline[];
  /** 可选已收盘 1h K 线；缺省时自动由 `klines15m` 每 4 根聚合。 */
  klines1h?: readonly Kline[];
  /** 可选当前合约持仓量（USDT）。 */
  openInterestUsd?: number | null;
  /** 可选 1h / 4h OI 变化百分比（如 +4.5 表示增仓 4.5%）。 */
  oiChange1hPct?: number | null;
  oiChange4hPct?: number | null;
  /** 市场基准 BTC 同窗口涨跌幅（%），用于计算相对强弱 RS Alpha。 */
  btcReturn1hPct?: number | null;
  btcReturn4hPct?: number | null;
  /** 可选 BTC 4h 宏观格局，用于条件化多空风控与震荡权重微调。 */
  btcRegime?: Ai500BtcRegime | null;
  /** 可选顺向距最近阻力/支撑墙的净空间，以 ATR15m 计（<0.8 触发贴墙过滤）。 */
  headroomToWallAtr?: number | null;
  /** 可选顺向距墙百分比空间（%）。 */
  headroomToWallPct?: number | null;
  /** 可选顺向阻力/支撑墙成交额占比（0–1）；若传入且 < `AI500_MIN_WALL_VOLUME_SHARE`（5%），视为弱噪点档位忽略贴墙扣分与阻断。 */
  wallVolumeShare?: number | null;
  /** 可选盘口买卖价差百分比（%，>0.12% 触发流动性惩罚）。 */
  spreadPct?: number | null;
  /** 可选衍生品微结构（强平偏斜、大户多空比与主动买卖比）。 */
  derivativesFlow?: Ai500DerivativesFlowInput | null;
}

export interface Ai500DimensionScores {
  /** 1. 多周期趋势共振（0–18） */
  trend: number;
  /** 2. 放量真突破 & 实体饱满度（0–18） */
  breakout: number;
  /** 3. 合约资金流 OI 共振（0–18） */
  oiFlow: number;
  /** 4. Taker 主动买卖盘净流 & CVD（0–15） */
  takerFlow: number;
  /** 5. 资金费率挤压与拥挤度（0–13） */
  funding: number;
  /** 6. RS Alpha + 启动位置性价比（0–18） */
  alphaPosition: number;
}

/** M4.3 六维因子权重配置（默认总和 = 100）。 */
export type Ai500Weights = Ai500DimensionScores;

export const DEFAULT_AI500_WEIGHTS: Readonly<Ai500Weights> = {
  trend: 18,
  breakout: 18,
  oiFlow: 18,
  takerFlow: 15,
  funding: 13,
  alphaPosition: 18,
} as const;

export interface Ai500Metrics {
  price: number;
  quoteVolume24h: number;
  change1hPct: number;
  change4hPct: number;
  change24hPct: number;
  rsAlpha1hPct?: number | null;
  rsAlpha4hPct: number | null;
  volRatio15m: number;
  bodyRatio15m: number;
  atr15mPct: number;
  distEma20Atr: number;
  /** 独立保留的防追高扣分值（0 表示无追高扣分，方便下游区分主浪与追高而不扭曲持仓监控）。 */
  overextendedPenalty?: number;
  takerBuyRatio1h: number;
  takerBuyRatio4h: number;
  cvdTrend: 'rising' | 'falling' | 'flat';
  openInterestUsd: number | null;
  oiChange1hPct: number | null;
  oiChange4hPct: number | null;
  fundingRatePct: number | null;
  headroomToWallPct?: number | null;
  spreadPct?: number | null;
}

export interface Ai500Candidate {
  symbol: string;
  /** 综合评分（0–100 整数） */
  score: number;
  /** 准入分级：strong（≥75）/ watch（65–74）/ skip（<65） */
  tier: RadarTier;
  /** 主导顺势方向（原生支持多空双向） */
  bias: RadarBias;
  dimensions: Ai500DimensionScores;
  metrics: Ai500Metrics;
  /** 简明结构化触发/警示标签 */
  tags: string[];
  /** 主导机会原型轨道（`scoreAi500Symbol` 恒填充） */
  archetype?: Ai500Archetype;
  /** 主导原型专属契合分（0–100，`scoreAi500Symbol` 恒填充） */
  archetypeScore?: number;
  /** 紧凑中文原型原因，供下游 Prompt 与日志展示 */
  archetypeReason?: string;
  /** 全扫描池横截面百分位 Rank（0–100，`rankAi500Candidates` 内计算） */
  crossSectionPercentile?: number;
  /** 全扫描池横截面 Z-score（`rankAi500Candidates` 内计算） */
  crossSectionZScore?: number;
  /** 顺向距最近阻力/支撑墙的净空间（ATR15m 倍数） */
  headroomToWallAtr?: number | null;
  /** 顺向净空间 < 0.8×ATR（且非弱噪点墙）时为 true */
  wallBlocked?: boolean;
  /** 满足可交易准入条件：非 compression、未 wallBlocked、非 counterMacro，且 (score >= strongThreshold 或 archetypeQualifies) */
  qualified?: boolean;
  /** 标的顺势方向是否与明确 BTC 4h 宏观趋势相反（bear_trend 做多 / bull_trend 做空） */
  counterMacro?: boolean;
}

/** `scoreAi500Symbol` 的强类型返回值（保证核心 v3 字段恒已填充，且完全兼容 `Ai500Candidate`）。 */
export interface Ai500ScoredCandidate extends Ai500Candidate {
  archetype: Ai500Archetype;
  archetypeScore: number;
  headroomToWallAtr: number | null;
  wallBlocked: boolean;
  qualified: boolean;
}

export interface MultiArchetypeSelectOptions {
  /** 最终保留 Top N（默认 `AI500_DEFAULTS.topN` = 6）。 */
  topN?: number;
  /** 核心主流常驻集合（默认 `@aq/shared` 的 `CORE_MAJOR_SYMBOL_SET`）。 */
  coreMajorSet?: ReadonlySet<string>;
  /** 核心主流保底名额（默认 2）。 */
  guaranteedCoreMajors?: number;
  /** 当非贴墙候选不足时最多允许回补的贴墙候选数（缺省时仅在非贴墙候选不足时顺延补齐）。 */
  maxWallBlocked?: number;
  /** 原型代表准入最低专属契合分（默认 68）。 */
  minArchetypeScore?: number;
  /** 观察预警原型（`compression`）在剩余空槽补入所需的最低综合分（默认 `AI500_DEFAULTS.watchThreshold` = 65）。 */
  watchThreshold?: number;
  /** 已在外部锁定展开、需排除出双轨雷达 Top N 配额的标的集合（如非核心主流的 forced / held / pending / noteTriggered）。 */
  excludeSymbols?: ReadonlySet<string>;
}

export interface Ai500RankOptions {
  /** 最终保留 Top N（默认 5，建议 3–5）。 */
  topN?: number;
  /** 强关注准入红线（默认 75）。 */
  strongThreshold?: number;
  /** 观察准入红线（默认 65）。 */
  watchThreshold?: number;
}

export const AI500_DEFAULTS = {
  minQuoteVolume24h: 20_000_000,
  minOpenInterestUsd: 8_000_000,
  strongThreshold: 75,
  watchThreshold: 65,
  topN: 6,
  prescreenLimit: 30,
} as const;

/**
 * 有效阻力/支撑筹码墙的统一最小成交额占比阈值（5%）。
 * 低于该占比的薄档位视为弱噪点影线档，忽略贴墙扣分与 `wallBlocked` 阻断；供下游 `managed/cycle.ts` 与 `backtest` 复用。
 */
export const AI500_MIN_WALL_VOLUME_SHARE = 0.05;

/** 可交易机会原型（`ignition` / `pullback` / `squeeze`）单独触发 `qualified = true` 的最低专属契合分门槛。 */
export const AI500_ARCHETYPE_QUALIFY_THRESHOLD = 74;

export const AI500_ARCHETYPE_LABELS: Readonly<Record<Ai500Archetype, string>> = {
  ignition: '早期起爆',
  pullback: '趋势回踩',
  squeeze: '挤压回收',
  compression: '波动压缩',
  none: '无原型',
} as const;

const ARCHETYPE_PRIORITY: Readonly<Record<Ai500Archetype, number>> = {
  ignition: 4,
  pullback: 3,
  squeeze: 2,
  compression: 1,
  none: 0,
};

const ACTIONABLE_ARCHETYPES: readonly Exclude<Ai500Archetype, 'none' | 'compression'>[] = [
  'ignition',
  'pullback',
  'squeeze',
];

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** 从 K 线尾部计算 N 根跨度的收盘价涨跌幅（%）。 */
export function computeReturnPct(klines: readonly Kline[], barsBack: number): number {
  if (klines.length < 2 || barsBack < 1) return 0;
  const end = klines[klines.length - 1]!.close;
  const startIdx = Math.max(0, klines.length - 1 - barsBack);
  const start = klines[startIdx]!.close;
  if (!Number.isFinite(end) || !Number.isFinite(start) || start <= 0) return 0;
  return ((end - start) / start) * 100;
}

/** 将 15m 已收盘 K 线每 4 根聚合成 1h K 线（免额外 API 权重，严格按时间对齐）。 */
export function aggregate15mTo1h(klines15m: readonly Kline[]): Kline[] {
  if (klines15m.length < 4) return [];
  const out: Kline[] = [];
  // 从末尾反推完整 4 根分组，确保最后一根 1h 与最新 15m 结束时间对齐
  const rem = klines15m.length % 4;
  for (let i = rem; i + 3 < klines15m.length; i += 4) {
    const a = klines15m[i]!;
    const b = klines15m[i + 1]!;
    const c = klines15m[i + 2]!;
    const d = klines15m[i + 3]!;
    out.push({
      openTime: a.openTime,
      closeTime: d.closeTime,
      open: a.open,
      high: Math.max(a.high, b.high, c.high, d.high),
      low: Math.min(a.low, b.low, c.low, d.low),
      close: d.close,
      volume: a.volume + b.volume + c.volume + d.volume,
      quoteVolume: a.quoteVolume + b.quoteVolume + c.quoteVolume + d.quoteVolume,
      trades: a.trades + b.trades + c.trades + d.trades,
      takerBuyBase: a.takerBuyBase + b.takerBuyBase + c.takerBuyBase + d.takerBuyBase,
      takerBuyQuote: a.takerBuyQuote + b.takerBuyQuote + c.takerBuyQuote + d.takerBuyQuote,
    });
  }
  return out;
}

/**
 * 计算单个周期的趋势方向分（-1 空头共振 … +1 多头共振）。
 * `reduceSlowLag = true` 用于 4h 周期：降低 4h EMA50（跨越 8.3 天）的滞后权重，
 * 提高 EMA9/EMA20 排列与近期斜率权重，防止新主浪起势早期被慢线否决。
 */
function timeframeTrendSignal(
  klines: readonly Kline[],
  options: { reduceSlowLag?: boolean } = {},
): number {
  const closes = klines.map((k) => k.close).filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < 10) return 0;
  const price = closes[closes.length - 1]!;
  const fastPeriod = Math.min(9, Math.max(3, Math.floor(closes.length / 3)));
  const midPeriod = Math.min(20, Math.max(5, Math.floor(closes.length / 2)));
  const slowPeriod = Math.min(50, closes.length);

  const emaFast = ema(closes, fastPeriod);
  const emaMid = ema(closes, midPeriod);
  const emaSlow = ema(closes, slowPeriod);

  const f = last(emaFast);
  const m = last(emaMid);
  const s = last(emaSlow);
  const mPrevIdx = Math.max(0, emaMid.length - 4);
  const mPrev = emaMid[mPrevIdx] ?? m;
  const fPrevIdx = Math.max(0, emaFast.length - 3);
  const fPrev = emaFast[fPrevIdx] ?? f;

  const fastMidW = options.reduceSlowLag ? 0.5 : 0.45;
  const priceMidW = options.reduceSlowLag ? 0.2 : 0.15;
  const slowW = options.reduceSlowLag ? 0.15 : 0.25;
  const slopeW = options.reduceSlowLag ? 0.35 : 0.3;

  let vote = 0;
  if (f !== null && m !== null) {
    if (price > f && f > m) vote += fastMidW;
    else if (price < f && f < m) vote -= fastMidW;
    else if (price > m) vote += priceMidW;
    else if (price < m) vote -= priceMidW;
  }
  if (m !== null && s !== null) {
    if (m > s) vote += slowW;
    else if (m < s) vote -= slowW;
  }
  if (m !== null && mPrev !== null && mPrev > 0) {
    const midSlopePct = ((m - mPrev) / mPrev) * 100;
    const fastSlopePct = f !== null && fPrev !== null && fPrev > 0 ? ((f - fPrev) / fPrev) * 100 : midSlopePct;
    const effSlope = options.reduceSlowLag ? midSlopePct * 0.55 + fastSlopePct * 0.45 : midSlopePct;
    if (effSlope > 0.12) vote += slopeW;
    else if (effSlope < -0.12) vote -= slopeW;
  }
  return clamp(vote, -1, 1);
}

/** 计算一段 K 线的 Taker 主动买入占比（0–1），无数据时中性返回 0.5。 */
function takerBuyRatioOf(slice: readonly Kline[]): number {
  let buy = 0;
  let total = 0;
  for (const k of slice) {
    if (k.quoteVolume > 0 && Number.isFinite(k.takerBuyQuote)) {
      buy += clamp(k.takerBuyQuote, 0, k.quoteVolume);
      total += k.quoteVolume;
    } else if (k.volume > 0 && Number.isFinite(k.takerBuyBase)) {
      buy += clamp(k.takerBuyBase, 0, k.volume);
      total += k.volume;
    }
  }
  return total > 0 ? buy / total : 0.5;
}

/** 从最近若干根 15m K 线判断主动净买盘 CVD 走势（校准至加密永续真实主动流区间）。 */
function detectCvdTrend(klines15m: readonly Kline[]): 'rising' | 'falling' | 'flat' {
  const window = klines15m.slice(-16);
  if (window.length < 6) return 'flat';
  const half = Math.floor(window.length / 2);
  const firstHalf = takerBuyRatioOf(window.slice(0, half));
  const secondHalf = takerBuyRatioOf(window.slice(half));
  const recentDelta = secondHalf - firstHalf;
  if (secondHalf >= 0.52 && recentDelta >= 0.01) return 'rising';
  if (secondHalf <= 0.48 && recentDelta <= -0.01) return 'falling';
  if (secondHalf >= 0.545) return 'rising';
  if (secondHalf <= 0.455) return 'falling';
  return 'flat';
}

/* -------------------------------------------------------------------------- */
/*  1. Liquidity filter & pre-screen                                           */
/* -------------------------------------------------------------------------- */

/**
 * 流动性与资产类别硬过滤：剔除稳定币、非加密永续（美股/ETF/黄金/原油/股指）、异常价格、低成交额及低持仓量垃圾币。
 * `alwaysInclude`（例如当前持仓、强制唤醒标的与核心主流池）会豁免过滤以防管理盲区。
 */
export function filterRadarUniverse(
  rows: readonly RadarUniverseRow[],
  options: RadarLiquidityOptions = {},
): RadarUniverseRow[] {
  const minVol = options.minQuoteVolume24h ?? AI500_DEFAULTS.minQuoteVolume24h;
  const minOi = options.minOpenInterestUsd ?? AI500_DEFAULTS.minOpenInterestUsd;
  const excludeStables = options.excludeStablecoins ?? true;
  const excludeNonCrypto = options.excludeNonCrypto ?? true;
  const always = options.alwaysInclude ?? new Set<string>();

  return rows.filter((row) => {
    if (!Number.isFinite(row.price) || row.price <= 0) return false;
    if (always.has(row.symbol)) return true;
    if (!Number.isFinite(row.changePercent24h)) return false;
    if (excludeStables && isStableBaseAsset(row.symbol)) return false;
    if (excludeNonCrypto && isNonCryptoAsset(row.symbol)) return false;
    if (!Number.isFinite(row.quoteVolume24h) || row.quoteVolume24h < minVol) return false;
    if (
      row.openInterestUsd !== undefined &&
      row.openInterestUsd !== null &&
      Number.isFinite(row.openInterestUsd) &&
      row.openInterestUsd < minOi
    ) {
      return false;
    }
    return true;
  });
}

/**
 * 从全市场过滤后的标的中，选出最多 `limit` 个高活跃候选进入深度 K 线打分阶段。
 *
 * 组合策略（抓早不抓晚，避免单一涨幅榜追高）：
 *   - 永远优先保留 `alwaysInclude`（当前持仓 + BTCUSDT）
 *   - 早期突破前沿队列（`byEarlyBreakout`）：24h 温和涨跌 2.5%–28%、价格贴近 24h 极值边缘（≥80% / ≤20%）、尚未拉爆
 *   - 成交额头部（流动性核心）
 *   - 24h 涨跌榜（排除 >95% 极端末期暴涨/暴跌币，放行 55%–95% 主浪真龙）
 *   - 非透支波动率 / 资金费率异动标的（排除 |24h|>95% 或振幅 >120% 的末期妖币霸榜）
 */
export function selectPrescreenSymbols(
  rows: readonly RadarUniverseRow[],
  options: {
    limit?: number;
    alwaysInclude?: ReadonlySet<string>;
    /** 来自全市场零 REST WS 脉冲雷达的突发点火提名（按脉冲强度降序，仅接受已过流动性过滤且非透支的标的）。 */
    pulseSymbols?: readonly string[];
    /** 来自限流安全 OI 飙升榜的异动提名（与 pulseSymbols 并列排在队列最前）。 */
    oiSurgeSymbols?: readonly string[];
    /** 来自 `!forceOrder@arr` 1h 强平榜的活跃提名（与 pulseSymbols 并列排在队列最前）。 */
    liqSurgeSymbols?: readonly string[];
  } = {},
): string[] {
  const limit = Math.max(1, options.limit ?? AI500_DEFAULTS.prescreenLimit);
  const always = options.alwaysInclude ?? new Set<string>();
  const picked = new Set<string>();

  const add = (sym: string): void => {
    if (picked.size < limit) picked.add(sym);
  };

  // 1) 必选标的（持仓、观察名单、BTC 基准）
  for (const sym of always) {
    if (rows.some((r) => r.symbol === sym)) picked.add(sym);
  }

  const ampPctOf = (r: RadarUniverseRow): number =>
    r.low24h > 0 ? ((r.high24h - r.low24h) / r.low24h) * 100 : 0;

  const isBlowoffRow = (r: RadarUniverseRow): boolean =>
    Math.abs(r.changePercent24h) > 95 || ampPctOf(r) > 120;

  const rangePos24h = (r: RadarUniverseRow): number => {
    const span = r.high24h - r.low24h;
    if (!Number.isFinite(span) || span <= 0) return 0.5;
    return clamp((r.price - r.low24h) / span, 0, 1);
  };

  // 2) 多维轮询取头：WS 脉冲 / OI 飙升 / 1h 强平提名 + 早期突破前沿排在最前，确保刚点火的暗马第一时间进深扫
  const rowBySymbol = new Map(rows.map((r) => [r.symbol, r]));
  const mapActiveQueue = (symbols?: readonly string[]): RadarUniverseRow[] => {
    const out: RadarUniverseRow[] = [];
    if (!symbols || symbols.length === 0) return out;
    for (const sym of symbols) {
      const row = rowBySymbol.get(sym);
      if (row && !isBlowoffRow(row)) {
        out.push(row);
      }
    }
    return out;
  };
  const byPulse = mapActiveQueue(options.pulseSymbols);
  const byOiSurge = mapActiveQueue(options.oiSurgeSymbols);
  const byLiqSurge = mapActiveQueue(options.liqSurgeSymbols);

  const byEarlyBreakout = [...rows]
    .filter((r) => {
      if (isBlowoffRow(r)) return false;
      const absChg = Math.abs(r.changePercent24h);
      const amp = ampPctOf(r);
      if (absChg < 2.5 || absChg > 28 || amp < 4 || amp > 38) return false;
      const pos = rangePos24h(r);
      return (r.changePercent24h > 0 && pos >= 0.8) || (r.changePercent24h < 0 && pos <= 0.2);
    })
    .sort((a, b) => {
      const scoreOf = (r: RadarUniverseRow): number => {
        const pos = rangePos24h(r);
        const extremity = r.changePercent24h > 0 ? pos : 1 - pos;
        const volWeight = Math.log10(Math.max(r.quoteVolume24h, 1_000_000));
        const momWeight = 1 + Math.min(Math.abs(r.changePercent24h), 18) / 25;
        return extremity * volWeight * momWeight;
      };
      return scoreOf(b) - scoreOf(a);
    });

  const byVolume = [...rows].sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
  const byGainers = [...rows]
    .filter((r) => r.changePercent24h > 0 && r.changePercent24h <= 95)
    .sort((a, b) => b.changePercent24h - a.changePercent24h);
  const byLosers = [...rows]
    .filter((r) => r.changePercent24h < 0 && r.changePercent24h >= -95)
    .sort((a, b) => a.changePercent24h - b.changePercent24h);
  const byAmplitude = [...rows]
    .filter((r) => !isBlowoffRow(r))
    .sort((a, b) => ampPctOf(b) - ampPctOf(a));
  const byFunding = [...rows]
    .filter((r) => !isBlowoffRow(r) && r.fundingRate !== null && Number.isFinite(r.fundingRate))
    .sort((a, b) => Math.abs(b.fundingRate ?? 0) - Math.abs(a.fundingRate ?? 0));

  const queues = [
    byPulse,
    byOiSurge,
    byLiqSurge,
    byEarlyBreakout,
    byVolume,
    byGainers,
    byLosers,
    byAmplitude,
    byFunding,
  ];
  let cursor = 0;
  while (picked.size < limit) {
    let addedInPass = false;
    for (const q of queues) {
      const item = q[cursor];
      if (item) {
        add(item.symbol);
        addedInPass = true;
      }
      if (picked.size >= limit) break;
    }
    if (!addedInPass) break;
    cursor += 1;
  }

  return [...picked];
}

/* -------------------------------------------------------------------------- */
/*  2. Core 6-Factor + Multi-Archetype AI500 v3 Scoring Engine (Pure)          */
/* -------------------------------------------------------------------------- */

/**
 * 对单个标的执行 AI500 v3 六维量化评分 + 四条正交机会原型判定（0–100，多空双向对称）。
 * 纯函数、零 I/O、零随机性，可直接离线回测与单元测试。
 */
export function scoreAi500Symbol(
  input: Ai500ScoreInput,
  thresholds: {
    strongThreshold?: number;
    watchThreshold?: number;
    weights?: Partial<Ai500Weights>;
  } = {},
): Ai500ScoredCandidate {
  const strongThreshold = thresholds.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThreshold = thresholds.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const weights: Ai500Weights = {
    trend: thresholds.weights?.trend ?? DEFAULT_AI500_WEIGHTS.trend,
    breakout: thresholds.weights?.breakout ?? DEFAULT_AI500_WEIGHTS.breakout,
    oiFlow: thresholds.weights?.oiFlow ?? DEFAULT_AI500_WEIGHTS.oiFlow,
    takerFlow: thresholds.weights?.takerFlow ?? DEFAULT_AI500_WEIGHTS.takerFlow,
    funding: thresholds.weights?.funding ?? DEFAULT_AI500_WEIGHTS.funding,
    alphaPosition: thresholds.weights?.alphaPosition ?? DEFAULT_AI500_WEIGHTS.alphaPosition,
  };
  const weightSum =
    weights.trend +
    weights.breakout +
    weights.oiFlow +
    weights.takerFlow +
    weights.funding +
    weights.alphaPosition;
  const useCustomWeights =
    weightSum > 0 &&
    (weights.trend !== DEFAULT_AI500_WEIGHTS.trend ||
      weights.breakout !== DEFAULT_AI500_WEIGHTS.breakout ||
      weights.oiFlow !== DEFAULT_AI500_WEIGHTS.oiFlow ||
      weights.takerFlow !== DEFAULT_AI500_WEIGHTS.takerFlow ||
      weights.funding !== DEFAULT_AI500_WEIGHTS.funding ||
      weights.alphaPosition !== DEFAULT_AI500_WEIGHTS.alphaPosition);

  const k15 = input.klines15m;
  const k4h = input.klines4h;
  const k1h = input.klines1h && input.klines1h.length >= 10 ? input.klines1h : aggregate15mTo1h(k15);

  const last15 = k15[k15.length - 1];
  const prev15 = k15.length >= 2 ? k15[k15.length - 2] : undefined;
  const rawPrice =
    Number.isFinite(input.price) && input.price > 0
      ? input.price
      : (last15?.close ?? k4h[k4h.length - 1]?.close ?? 0);
  const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0;

  // 停盘 / 零波动冻结市场前置拦截：若最近 3 根已收盘 15m K 线全为零振幅（high <= low 或非有限）
  // 或全为零成交量/成交额，立即返回中性未达标（score=0），杜绝伪造 atrNow=1% / volRatio=1.0 / brokeDir=true 幽灵信号。
  const isBarFrozen = (k: Kline): boolean => {
    const zeroRange = !Number.isFinite(k.high) || !Number.isFinite(k.low) || k.high <= k.low;
    const zeroVol =
      !(Number.isFinite(k.quoteVolume) && k.quoteVolume > 0) &&
      !(Number.isFinite(k.volume) && k.volume > 0);
    return zeroRange || zeroVol;
  };
  const recentClosed15m = k15.slice(-3);
  if (recentClosed15m.length >= 3 && recentClosed15m.every((k) => isBarFrozen(k))) {
    const safeChange24h = Number.isFinite(input.changePercent24h) ? round1(input.changePercent24h) : 0;
    const safeQuoteVol24h = Number.isFinite(input.quoteVolume24h) ? input.quoteVolume24h : 0;
    const frozenOiUsd =
      input.openInterestUsd !== undefined &&
      input.openInterestUsd !== null &&
      Number.isFinite(input.openInterestUsd)
        ? input.openInterestUsd
        : null;
    const frozenOiCh1h =
      input.oiChange1hPct !== undefined &&
      input.oiChange1hPct !== null &&
      Number.isFinite(input.oiChange1hPct)
        ? round1(input.oiChange1hPct)
        : null;
    const frozenOiCh4h =
      input.oiChange4hPct !== undefined &&
      input.oiChange4hPct !== null &&
      Number.isFinite(input.oiChange4hPct)
        ? round1(input.oiChange4hPct)
        : null;
    const frozenFrPct =
      input.fundingRate !== null && Number.isFinite(input.fundingRate)
        ? Math.round(input.fundingRate * 100 * 10000) / 10000
        : null;
    return {
      symbol: input.symbol,
      score: 0,
      tier: 'skip',
      bias: 'neutral',
      archetype: 'none',
      archetypeScore: 0,
      headroomToWallAtr: null,
      wallBlocked: false,
      qualified: false,
      dimensions: {
        trend: 0,
        breakout: 0,
        oiFlow: 0,
        takerFlow: 0,
        funding: 0,
        alphaPosition: 0,
      },
      metrics: {
        price,
        quoteVolume24h: safeQuoteVol24h,
        change1hPct: 0,
        change4hPct: 0,
        change24hPct: safeChange24h,
        rsAlpha1hPct: null,
        rsAlpha4hPct: null,
        volRatio15m: 0,
        bodyRatio15m: 0,
        atr15mPct: 0,
        distEma20Atr: 0,
        overextendedPenalty: 0,
        takerBuyRatio1h: 0.5,
        takerBuyRatio4h: 0.5,
        cvdTrend: 'flat',
        openInterestUsd: frozenOiUsd,
        oiChange1hPct: frozenOiCh1h,
        oiChange4hPct: frozenOiCh4h,
        fundingRatePct: frozenFrPct,
      },
      tags: ['停盘/无波动警示'],
    };
  }

  const change1hPct = computeReturnPct(k15, 4);
  const change4hPct = k15.length >= 17 ? computeReturnPct(k15, 16) : computeReturnPct(k4h, 1);

  /* ── 公共波动、均线、箱体压缩与费率/OI 预计算（零前视） ─────────────────── */
  const closes15 = k15.map((k) => k.close).filter((c) => Number.isFinite(c) && c > 0);
  const ema20Series = closes15.length > 0 ? ema(closes15, Math.min(20, Math.max(5, closes15.length))) : [];
  const rawEma20Now = last(ema20Series);
  const ema20Now = rawEma20Now !== null && Number.isFinite(rawEma20Now) ? rawEma20Now : price;
  const atrSeries = atr([...k15], Math.min(14, Math.max(3, k15.length - 1)));
  const rawAtrNow = last(atrSeries);
  const atrNow = rawAtrNow !== null && Number.isFinite(rawAtrNow) ? rawAtrNow : price * 0.01;
  const rawAtrPrev = atrSeries.length >= 2 ? atrSeries[atrSeries.length - 2] : atrNow;
  const atrPrev =
    rawAtrPrev !== undefined && rawAtrPrev !== null && Number.isFinite(rawAtrPrev)
      ? rawAtrPrev
      : atrNow;
  const effectiveAtr = Number.isFinite(atrNow) && atrNow > 0 ? atrNow : price * 0.01;
  const atr15mPct = price > 0 && Number.isFinite(effectiveAtr) ? (effectiveAtr / price) * 100 : 1;
  const distEma20Atr =
    effectiveAtr > 0 && Number.isFinite(ema20Now) ? Math.abs(price - ema20Now) / effectiveAtr : 0;
  const distEma20PrevAtr =
    atrPrev > 0 && Number.isFinite(ema20Now) ? Math.abs(price - ema20Now) / atrPrev : distEma20Atr;
  // 记录 2 根前的 EMA20 偏离，用于区分「低波蓄势第 1–2 根真突破」与「高位连续多根透支」
  const rawPrev2Close = k15.length >= 3 ? k15[k15.length - 3]!.close : price;
  const prev2Close = Number.isFinite(rawPrev2Close) && rawPrev2Close > 0 ? rawPrev2Close : price;
  const rawPrev2Ema20 =
    ema20Series.length >= 3 ? ema20Series[ema20Series.length - 3] : ema20Now;
  const prev2Ema20 =
    rawPrev2Ema20 !== undefined && rawPrev2Ema20 !== null && Number.isFinite(rawPrev2Ema20)
      ? rawPrev2Ema20
      : ema20Now;
  const prev2DistAtr = effectiveAtr > 0 ? Math.abs(prev2Close - prev2Ema20) / effectiveAtr : 0;

  const oiUsd = input.openInterestUsd ?? null;
  const oiCh1h =
    input.oiChange1hPct !== undefined &&
    input.oiChange1hPct !== null &&
    Number.isFinite(input.oiChange1hPct)
      ? input.oiChange1hPct
      : null;
  const oiCh4h =
    input.oiChange4hPct !== undefined &&
    input.oiChange4hPct !== null &&
    Number.isFinite(input.oiChange4hPct)
      ? input.oiChange4hPct
      : null;
  const frPct =
    input.fundingRate !== null && Number.isFinite(input.fundingRate) ? input.fundingRate * 100 : null;
  const liqImb1h =
    input.derivativesFlow?.liquidationImbalance1h !== undefined &&
    input.derivativesFlow?.liquidationImbalance1h !== null &&
    Number.isFinite(input.derivativesFlow.liquidationImbalance1h)
      ? clamp(input.derivativesFlow.liquidationImbalance1h, -1, 1)
      : null;

  // 最近 12–16 根 15m 波动压缩箱体特征（用于 compression 原型及横盘蓄势方向归属）
  const finiteBarRange = (k: Kline): number =>
    Number.isFinite(k.high) && Number.isFinite(k.low) ? Math.max(k.high - k.low, 0) : 0;
  const compWindowLen = k15.length >= 16 ? 16 : k15.length >= 12 ? k15.length : 0;
  const compWindow = compWindowLen >= 12 ? k15.slice(-compWindowLen) : [];
  const compHighs = compWindow.map((k) => k.high).filter((v) => Number.isFinite(v));
  const compLows = compWindow.map((k) => k.low).filter((v) => Number.isFinite(v));
  const compHigh = compHighs.length > 0 ? Math.max(...compHighs) : price;
  const compLow = compLows.length > 0 ? Math.min(...compLows) : price;
  const compSpan = Math.max(0, compHigh - compLow);
  const compBoxWidthPct = price > 0 ? (compSpan / price) * 100 : 99;
  const compBoxWidthAtr = effectiveAtr > 0 ? compSpan / effectiveAtr : 99;
  const compPos = compSpan > 0 ? clamp((price - compLow) / compSpan, 0, 1) : 0.5;
  const compAvgRange =
    compWindow.length > 0
      ? compWindow.reduce((s, k) => s + finiteBarRange(k), 0) / compWindow.length
      : 0;
  const compRefWindow =
    compWindowLen >= 12 && k15.length >= compWindowLen + 8
      ? k15.slice(Math.max(0, k15.length - compWindowLen - 32), k15.length - compWindowLen)
      : [];
  const compRefAvgRange =
    compRefWindow.length >= 8
      ? compRefWindow.reduce((s, k) => s + finiteBarRange(k), 0) / compRefWindow.length
      : compAvgRange;
  const compRangeContraction =
    compRefAvgRange > 0 && compAvgRange > 0 ? compAvgRange / compRefAvgRange : 1;
  const isTightCompressionBox =
    compWindow.length >= 12 &&
    compSpan > 0 &&
    atr15mPct >= 0.25 &&
    atr15mPct <= 2.2 &&
    compBoxWidthAtr <= 4.2 &&
    compBoxWidthPct <= 4.0 &&
    (compRangeContraction <= 0.82 ||
      compBoxWidthAtr <= 3.2 ||
      compBoxWidthPct <= Math.max(atr15mPct * 3.0, 2.2));
  const oiQuietBuildup =
    (oiCh4h !== null && oiCh4h >= 1.5) || (oiCh1h !== null && oiCh1h >= 0.8);

  // 最新 15m 与前一根影线比例（兼用于 badRejection 与 squeeze 扫损回收确认）
  const last15OhlcValid =
    last15 !== undefined &&
    Number.isFinite(last15.open) &&
    Number.isFinite(last15.high) &&
    Number.isFinite(last15.low) &&
    Number.isFinite(last15.close);
  const prev15OhlcValid =
    prev15 !== undefined &&
    Number.isFinite(prev15.open) &&
    Number.isFinite(prev15.high) &&
    Number.isFinite(prev15.low) &&
    Number.isFinite(prev15.close);
  const lastRange = last15OhlcValid ? Math.max(last15.high - last15.low, 1e-12) : 1;
  const upperWickRatio = last15OhlcValid
    ? clamp((last15.high - Math.max(last15.open, last15.close)) / lastRange, 0, 1)
    : 0;
  const lowerWickRatio = last15OhlcValid
    ? clamp((Math.min(last15.open, last15.close) - last15.low) / lastRange, 0, 1)
    : 0;
  const prevRange = prev15OhlcValid ? Math.max(prev15.high - prev15.low, 1e-12) : 1;
  const prevUpperWickRatio = prev15OhlcValid
    ? clamp((prev15.high - Math.max(prev15.open, prev15.close)) / prevRange, 0, 1)
    : 0;
  const prevLowerWickRatio = prev15OhlcValid
    ? clamp((Math.min(prev15.open, prev15.close) - prev15.low) / prevRange, 0, 1)
    : 0;

  // --- 确定主导顺势方向（多空对称；加大 1h + 15m 结构共振与动量加速权重，降低 4h EMA50 滞后权重）---
  const sig4h = timeframeTrendSignal(k4h, { reduceSlowLag: true });
  const sig1h = timeframeTrendSignal(k1h);
  const sig15m = timeframeTrendSignal(k15);
  const compositeDir = sig4h * 0.25 + sig1h * 0.4 + sig15m * 0.35;

  let bias: RadarBias = 'neutral';
  if (compositeDir >= 0.16) bias = 'long';
  else if (compositeDir <= -0.16) bias = 'short';
  else if (sig4h >= 0.45 && sig1h >= 0.45) bias = 'long';
  else if (sig4h <= -0.45 && sig1h <= -0.45) bias = 'short';
  else if (Math.abs(change1hPct) >= 0.8) bias = change1hPct > 0 ? 'long' : 'short';
  else if (Math.abs(change4hPct) >= 1.2) bias = change4hPct > 0 ? 'long' : 'short';
  else if (isTightCompressionBox && oiQuietBuildup) {
    // 长期窄幅压缩箱体无显著均线斜率时，按贴近上/下沿推断蓄势方向
    if (compPos >= 0.75) bias = 'long';
    else if (compPos <= 0.25) bias = 'short';
  } else if (last15) {
    // 极端费率/顺向强平扫损回收且非对称长影线单针探底/探顶时允许确立回收方向（过滤对称十字星/纺锤线）
    // liqImb1h = (shortLiqUsd - longLiqUsd) / totalLiqUsd：正值空头爆仓利多，负值多头爆仓利空
    const longSqueezeSweep =
      lowerWickRatio >= 0.42 &&
      lowerWickRatio >= upperWickRatio * 1.8 &&
      (last15.close - last15.low) / lastRange >= 0.6 &&
      ((frPct !== null && frPct <= -0.025) || (liqImb1h !== null && liqImb1h >= 0.4));
    const shortSqueezeSweep =
      upperWickRatio >= 0.42 &&
      upperWickRatio >= lowerWickRatio * 1.8 &&
      (last15.high - last15.close) / lastRange >= 0.6 &&
      ((frPct !== null && frPct >= 0.025) || (liqImb1h !== null && liqImb1h <= -0.4));
    if (longSqueezeSweep && !shortSqueezeSweep) bias = 'long';
    else if (shortSqueezeSweep && !longSqueezeSweep) bias = 'short';
  }

  const dir = bias === 'long' ? 1 : bias === 'short' ? -1 : 0;
  const aligned1h = dir !== 0 ? change1hPct * dir : 0;
  const aligned4h = dir !== 0 ? change4hPct * dir : 0;
  const tags: string[] = [];

  /* ── 维度 1：多周期趋势共振 & 动量加速（0–18） ──────────────────────────── */
  let a4h = 0;
  let a1h = 0;
  let a15 = 0;
  let trendScore = 0;
  if (dir !== 0) {
    a4h = Math.max(0, sig4h * dir);
    a1h = Math.max(0, sig1h * dir);
    a15 = Math.max(0, sig15m * dir);
    // 权重：4h 25% + 1h 40% + 15m 35%（让主浪起势早期即获高分，不再等 4h EMA50 滞后走完 70–90% 才亮灯）
    trendScore = (a4h * 0.25 + a1h * 0.4 + a15 * 0.35) * 16.5;

    // 1h + 15m 动量加速度加分（捕捉 SOL/XMR/ZEC 等主浪早期起势）
    let momAccel = false;
    if (a1h >= 0.5 && a15 >= 0.5) {
      if (aligned1h >= 1.0 && (aligned4h <= 0 || aligned1h >= (aligned4h / 4) * 1.15)) {
        trendScore += 2.5;
        momAccel = true;
      } else if (aligned4h >= 2.0 && aligned1h >= 0.5) {
        trendScore += 1.5;
      } else if (aligned1h >= 0.5) {
        trendScore += 0.8;
      }
    }

    // 仅当 4h 明显强逆势（<-0.55）时温和扣分，避免刚反转时被滞后 4h EMA50 扼杀
    if (sig4h * dir < -0.55) trendScore = Math.max(0, trendScore - 2.5);
    if (a4h >= 0.45 && a1h >= 0.5 && a15 >= 0.45) {
      tags.push(dir > 0 ? '三周期多头共振' : '三周期空头共振');
    } else if (momAccel && a1h >= 0.65 && a15 >= 0.65) {
      tags.push(dir > 0 ? '主浪多头加速' : '主浪空头加速');
    }
  }
  trendScore = clamp(round1(trendScore), 0, DEFAULT_AI500_WEIGHTS.trend);

  /* ── 维度 2：放量真突破 & K 线实体饱满度（0–18） ─────────────────────── */
  let volRatio15m = 1;
  let bodyRatio15m = 0.5;
  let breakoutScore = 0;
  let badRejection = false;
  let distributionDump = false;
  let strongBreak = false;
  let squeezeExpansion = false;
  let goldenRetest = false;
  let candleDir = 0;

  if (k15.length >= 6 && last15) {
    const safeQv = (k: Kline): number =>
      Number.isFinite(k.quoteVolume) && k.quoteVolume >= 0 ? k.quoteVolume : 0;
    const baseWindow = k15.slice(-21, -1);
    const avgVol =
      baseWindow.length > 0
        ? baseWindow.reduce((s, k) => s + safeQv(k), 0) / baseWindow.length
        : safeQv(last15);
    const lastQv = safeQv(last15);
    const prevQv = k15.length >= 2 ? safeQv(k15[k15.length - 2]!) : lastQv;
    const recent2Avg = k15.length >= 2 ? (lastQv + prevQv) / 2 : lastQv;
    volRatio15m =
      avgVol > 0 && Number.isFinite(recent2Avg) ? Math.max(lastQv, recent2Avg) / avgVol : 1;

    // 最近 2 根合体或最新 1 根实体饱满度
    const range = Number.isFinite(lastRange) && lastRange > 0 ? lastRange : 1;
    const rawBody =
      Number.isFinite(last15.close) && Number.isFinite(last15.open)
        ? Math.abs(last15.close - last15.open) / range
        : 0.5;
    candleDir = last15.close >= last15.open ? 1 : -1;
    bodyRatio15m = Number.isFinite(rawBody) ? clamp(rawBody, 0, 1) : 0.5;

    // 区间位置 / 突破判断（相对前 20 根高低点）
    const baseHighs = baseWindow.map((k) => k.high).filter((v) => Number.isFinite(v));
    const baseLows = baseWindow.map((k) => k.low).filter((v) => Number.isFinite(v));
    const priorHigh =
      baseHighs.length > 0
        ? Math.max(...baseHighs)
        : Number.isFinite(last15.high)
          ? last15.high
          : price;
    const priorLow =
      baseLows.length > 0
        ? Math.min(...baseLows)
        : Number.isFinite(last15.low)
          ? last15.low
          : price;
    const priorSpan = Math.max(priorHigh - priorLow, price * 0.005);

    const brokeDir =
      dir > 0
        ? price >= priorHigh * 0.998 || (priorHigh - price) / priorSpan <= 0.15
        : dir < 0
          ? price <= priorLow * 1.002 || (price - priorLow) / priorSpan <= 0.15
          : false;

    strongBreak =
      dir > 0 ? price > priorHigh * 1.0005 : dir < 0 ? price < priorLow * 0.9995 : false;

    // 逆向插针惩罚：多头出现超长上影（>55% 振幅）或空头出现超长下影
    badRejection = (dir > 0 && upperWickRatio > 0.55) || (dir < 0 && lowerWickRatio > 0.55);

    // 近期放量反砸/派发检测：最近 3 根 15m 出现放量逆向大实体砸盘/拉盘，且现价距 3 根极值已回吐 ≥1.2×ATR
    if (dir !== 0 && k15.length >= 8 && effectiveAtr > 0) {
      const recent3 = k15.slice(-3);
      const recent3Highs = recent3.map((k) => k.high).filter((v) => Number.isFinite(v));
      const recent3Lows = recent3.map((k) => k.low).filter((v) => Number.isFinite(v));
      const recent3Extreme =
        dir > 0
          ? recent3Highs.length > 0
            ? Math.max(...recent3Highs)
            : price
          : recent3Lows.length > 0
            ? Math.min(...recent3Lows)
            : price;
      const pullOff = dir > 0 ? recent3Extreme - price : price - recent3Extreme;
      const hasHeavyCounterBar = recent3.some((bar) => {
        if (
          !Number.isFinite(bar.open) ||
          !Number.isFinite(bar.high) ||
          !Number.isFinite(bar.low) ||
          !Number.isFinite(bar.close)
        ) {
          return false;
        }
        const bRange = Math.max(bar.high - bar.low, 1e-12);
        const bBody = Math.abs(bar.close - bar.open);
        const bBodyRatio = bBody / bRange;
        const bDir = bar.close >= bar.open ? 1 : -1;
        const bVolRatio = avgVol > 0 ? safeQv(bar) / avgVol : 1;
        const reclaimed = dir > 0 ? price > bar.open : price < bar.open;
        return (
          bDir === -dir &&
          bVolRatio >= 1.6 &&
          bBodyRatio >= 0.55 &&
          bBody >= effectiveAtr * 0.85 &&
          !reclaimed
        );
      });
      distributionDump = hasHeavyCounterBar && pullOff >= effectiveAtr * 1.2;
    }

    // 突破后黄金缩量回踩确认（前一根放量实体真突破 + 当前根缩量窄幅回踩守住突破位，防误杀最佳二次上车点）
    if (
      dir !== 0 &&
      k15.length >= 8 &&
      !badRejection &&
      !distributionDump &&
      prev15 &&
      prev15OhlcValid &&
      last15OhlcValid
    ) {
      const prevBase = k15.slice(-22, -2);
      const prevBaseHighs = prevBase.map((k) => k.high).filter((v) => Number.isFinite(v));
      const prevBaseLows = prevBase.map((k) => k.low).filter((v) => Number.isFinite(v));
      if (prevBase.length >= 5 && prevBaseHighs.length > 0 && prevBaseLows.length > 0) {
        const prevPriorHigh = Math.max(...prevBaseHighs);
        const prevPriorLow = Math.min(...prevBaseLows);
        const prevBodyLen = Math.abs(prev15.close - prev15.open);
        const prevBodyRatio = prevBodyLen / prevRange;
        const prevDir = prev15.close >= prev15.open ? 1 : -1;
        const prevVolRatio = avgVol > 0 ? safeQv(prev15) / avgVol : 1;
        const prevBroke =
          dir > 0 ? prev15.close > prevPriorHigh * 1.0002 : prev15.close < prevPriorLow * 0.9998;
        const retestPullback = candleDir !== dir || rawBody < 0.45;
        const retestLowVol = safeQv(last15) <= safeQv(prev15) * 0.78;
        const retestHolding =
          dir > 0
            ? last15.close >= prevPriorHigh * 0.997 &&
              last15.close >= prev15.open + prevBodyLen * 0.4
            : last15.close <= prevPriorLow * 1.003 &&
              last15.close <= prev15.open - prevBodyLen * 0.4;
        const retestTight =
          Math.abs(last15.close - last15.open) <= Math.max(prevBodyLen * 0.55, effectiveAtr * 0.9);
        goldenRetest =
          prevBroke &&
          prevDir === dir &&
          prevVolRatio >= 1.7 &&
          prevBodyRatio >= 0.52 &&
          retestPullback &&
          retestLowVol &&
          retestHolding &&
          retestTight;
      }
    }

    // 放量分（0–7）
    const volPts =
      volRatio15m >= 2.2 ? 7 : volRatio15m >= 1.5 ? 5.5 : volRatio15m >= 1.15 ? 3.5 : volRatio15m >= 0.85 ? 2 : 0.5;
    // 突破/临界分（0–5.5）
    const levelPts = strongBreak ? 5.5 : goldenRetest ? 5 : brokeDir ? 4 : 1.5;
    // 实体饱满分（0–5.5）：同向饱满加分，黄金缩量回踩保分，长逆向影线/插针严扣
    let bodyPts = 0;
    if (dir !== 0 && candleDir === dir) {
      bodyPts = rawBody >= 0.65 ? 5.5 : rawBody >= 0.45 ? 4 : rawBody >= 0.25 ? 2 : 0.5;
    } else if (goldenRetest) {
      bodyPts = 4.5; // 前一根放量突破后的健康缩量回踩
    } else if (rawBody < 0.25) {
      bodyPts = 1; // 十字星犹豫
    } else {
      bodyPts = 1.5; // 普通逆向回调线
    }
    if (goldenRetest) {
      bodyPts = Math.max(bodyPts, 4.5);
    }

    // 低波蓄势箱体 → 首根放量扩张突破（抓主升/主跌第一根起爆点）
    const priorAvgRange =
      baseWindow.length > 0
        ? baseWindow.reduce((s, k) => s + finiteBarRange(k), 0) / baseWindow.length
        : range;
    const priorBoxPct = price > 0 ? (priorSpan / price) * 100 : 99;
    squeezeExpansion =
      dir !== 0 &&
      !badRejection &&
      !distributionDump &&
      baseWindow.length >= 12 &&
      strongBreak &&
      candleDir === dir &&
      volRatio15m >= 1.6 &&
      rawBody >= 0.55 &&
      atr15mPct >= 0.2 &&
      atr15mPct <= 4.5 &&
      priorAvgRange > 0 &&
      range >= priorAvgRange * 1.45 &&
      priorBoxPct <= Math.max(atr15mPct * 5.0, 4.5);

    breakoutScore = volPts + levelPts + bodyPts;
    if (squeezeExpansion) {
      breakoutScore += 2.5;
      tags.push('蓄势放量突破');
    } else if (goldenRetest) {
      tags.push('突破回踩确认');
    }

    if (distributionDump) {
      breakoutScore = Math.max(0, breakoutScore - 5);
      tags.push('放量反砸警惕');
    }
    if (badRejection) {
      breakoutScore = Math.max(0, breakoutScore - 6);
      tags.push(dir > 0 ? '长上影插针警惕' : '长下影插针警惕');
    } else if (!distributionDump && !squeezeExpansion && !goldenRetest && volRatio15m >= 1.5 && brokeDir && rawBody >= 0.5) {
      tags.push(`放量实体突破(${volRatio15m.toFixed(1)}x)`);
    } else if (volRatio15m < 0.7 && strongBreak) {
      breakoutScore = Math.max(0, breakoutScore - 4);
      tags.push('缩量假突破警惕');
    }
  }
  breakoutScore = clamp(round1(breakoutScore), 0, DEFAULT_AI500_WEIGHTS.breakout);

  /* ── 维度 3：合约资金流 OI 共振（0–18，叠加 BTC Regime 逆势封顶防诱多/诱空） */
  let oiFlowScore = 9; // 无 OI 数据时保持中性，不畸变

  if (oiCh1h !== null || oiCh4h !== null) {
    const ch1 = oiCh1h ?? 0;
    const ch4 = oiCh4h ?? ch1;
    const alignedMove = dir !== 0 && (change4hPct * dir > 0.25 || change1hPct * dir > 0.15);

    if (alignedMove) {
      // 真资金同向增仓：价格顺向走 + OI 同步扩张
      if (ch1 >= 3.0 || ch4 >= 6.0) {
        oiFlowScore = 18;
        tags.push(`OI增仓共振(${(ch4 >= ch1 ? ch4 : ch1) >= 0 ? '+' : ''}${(ch4 >= ch1 ? ch4 : ch1).toFixed(1)}%)`);
      } else if (ch1 >= 1.8 || ch4 >= 3.5) {
        oiFlowScore = 15.5;
        tags.push(`OI增仓共振(+${Math.max(ch1, ch4).toFixed(1)}%)`);
      } else if (ch1 >= 0.8 || ch4 >= 1.5) {
        oiFlowScore = 13;
        tags.push(`OI温和增仓(+${Math.max(ch1, ch4).toFixed(1)}%)`);
      } else if (ch1 >= 0 && ch4 >= -0.5) {
        oiFlowScore = 9.5;
      } else {
        // 价格动了但 OI 明显下降 → 空头回补/多头止损引发的空心波动
        oiFlowScore = ch4 <= -3 ? 1.5 : 4.5;
        tags.push('OI背离(空心波动)');
      }
    } else {
      // 蓄势阶段：价格未起爆但 OI 悄悄堆高
      oiFlowScore = ch4 >= 3.5 ? 13 : ch4 >= 1.5 ? 10.5 : ch4 >= 0 ? 8 : 5.5;
    }

    // 极低 OI 健康度微调
    if (oiUsd !== null && input.quoteVolume24h > 0 && oiUsd < AI500_DEFAULTS.minOpenInterestUsd) {
      oiFlowScore = Math.max(0, oiFlowScore - 3);
    }
  }

  // BTC 4h 宏观格局条件化：熊市逆势做多 / 牛市逆势做空抑制 OI 激增诱多/诱空加分
  const btcRegime = input.btcRegime ?? null;
  const isCounterMacroLong = btcRegime === 'bear_trend' && bias === 'long';
  const isCounterMacroShort = btcRegime === 'bull_trend' && bias === 'short';
  const isCounterMacro = isCounterMacroLong || isCounterMacroShort;
  let regimePenalty = 0;
  if (isCounterMacro) {
    oiFlowScore = Math.min(oiFlowScore, 12);
    const oiTrapSpike =
      (oiCh1h !== null && oiCh1h >= 2.5) || (oiCh4h !== null && oiCh4h >= 5.0);
    if (oiTrapSpike) {
      tags.push(isCounterMacroLong ? '熊市逆势诱多警惕' : '牛市逆势诱空警惕');
      regimePenalty = 5;
    } else {
      regimePenalty = 3;
    }
  }
  oiFlowScore = clamp(round1(oiFlowScore), 0, DEFAULT_AI500_WEIGHTS.oiFlow);

  /* ── 维度 4：Taker 主动买卖盘净流 & CVD（0–15，校准至真实永续分布） ─────── */
  const takerBuyRatio1h = takerBuyRatioOf(k15.slice(-4));
  const takerBuyRatio4h = takerBuyRatioOf(k15.slice(-16));
  const cvdTrend = detectCvdTrend(k15);
  let takerFlowScore = 7.5;
  let weightedFavorableTaker = 0.5;
  let cvdAligned = false;
  let cvdOpposite = false;

  if (dir !== 0 && k15.length >= 4) {
    // 统一成「顺向主动占比」：多头看买入占比，空头看卖出占比（1 - buyRatio）
    const fav1h = dir > 0 ? takerBuyRatio1h : 1 - takerBuyRatio1h;
    const fav4h = dir > 0 ? takerBuyRatio4h : 1 - takerBuyRatio4h;
    weightedFavorableTaker = fav1h * 0.65 + fav4h * 0.35;

    // 校准至加密永续真实有效区间：55%+ 满分档、52.5%+ 优良档（替代脱离现实的 59%）
    if (weightedFavorableTaker >= 0.55) takerFlowScore = 13.5;
    else if (weightedFavorableTaker >= 0.525) takerFlowScore = 11.5;
    else if (weightedFavorableTaker >= 0.505) takerFlowScore = 9.0;
    else if (weightedFavorableTaker >= 0.485) takerFlowScore = 6.0;
    else if (weightedFavorableTaker >= 0.465) takerFlowScore = 3.5;
    else takerFlowScore = 1.5; // 主动流向与趋势相反（出货/吸筹背离）

    cvdAligned = (dir > 0 && cvdTrend === 'rising') || (dir < 0 && cvdTrend === 'falling');
    cvdOpposite = (dir > 0 && cvdTrend === 'falling') || (dir < 0 && cvdTrend === 'rising');
    if (cvdAligned) takerFlowScore += 1.5;
    else if (cvdOpposite) takerFlowScore -= 2.5;

    if (weightedFavorableTaker >= 0.525) {
      tags.push(dir > 0 ? `Taker净买${Math.round(fav1h * 100)}%` : `Taker净卖${Math.round(fav1h * 100)}%`);
    } else if (weightedFavorableTaker < 0.475) {
      tags.push('主动买卖背离');
    }
  }
  takerFlowScore = clamp(round1(takerFlowScore), 0, DEFAULT_AI500_WEIGHTS.takerFlow);

  /* ── 维度 5：资金费率非对称风控惩罚项（0–13） ──────────────────────────── */
  // 实盘归因重校准：常规中性费率给基线（8.5–9），轻微有利微加（封顶 10.5，杜绝负费率无脑满分的过拟合）；
  // 核心作用是对同向极端拥挤费率做严厉惩罚（1.5–4 分），极端轧空燃料转交 `squeeze` 原型结合影线回收确认。
  let fundingScore = 8.5; // 无费率时中性基线
  let isFundingCrowded = false;

  if (frPct !== null && dir !== 0) {
    if (dir > 0) {
      if (frPct <= -0.025) {
        fundingScore = 10.5;
        tags.push(`负费率轧空(${frPct.toFixed(3)}%)`);
      } else if (frPct < 0) {
        fundingScore = 10;
      } else if (frPct <= 0.015) {
        fundingScore = 9;
      } else if (frPct <= 0.025) {
        fundingScore = 6.5;
      } else if (frPct <= 0.035) {
        fundingScore = 4;
        isFundingCrowded = true;
        tags.push(`多头拥挤(费率+${frPct.toFixed(3)}%)`);
      } else {
        fundingScore = 1.5;
        isFundingCrowded = true;
        tags.push(`多头拥挤(费率+${frPct.toFixed(3)}%)`);
      }
    } else {
      if (frPct >= 0.025) {
        fundingScore = 10.5;
        tags.push(`高正费率挤多(+${frPct.toFixed(3)}%)`);
      } else if (frPct > 0.005) {
        fundingScore = 10;
      } else if (frPct >= -0.015) {
        fundingScore = 9;
      } else if (frPct >= -0.025) {
        fundingScore = 6.5;
      } else if (frPct >= -0.035) {
        fundingScore = 4;
        isFundingCrowded = true;
        tags.push(`空头拥挤(费率${frPct.toFixed(3)}%)`);
      } else {
        fundingScore = 1.5;
        isFundingCrowded = true;
        tags.push(`空头拥挤(费率${frPct.toFixed(3)}%)`);
      }
    }
  }
  fundingScore = clamp(round1(fundingScore), 0, DEFAULT_AI500_WEIGHTS.funding);

  /* ── 空间前置过滤（顺向距阻力/支撑墙净空间，接入 wallVolumeShare 弱墙过滤）& 点差流动性惩罚 ─ */
  const rawWallVolumeShare =
    input.wallVolumeShare !== undefined &&
    input.wallVolumeShare !== null &&
    Number.isFinite(input.wallVolumeShare)
      ? input.wallVolumeShare
      : null;
  const isWeakWallNoise =
    rawWallVolumeShare !== null && rawWallVolumeShare < AI500_MIN_WALL_VOLUME_SHARE;

  const headroomToWallPct =
    !isWeakWallNoise &&
    input.headroomToWallPct !== undefined &&
    input.headroomToWallPct !== null &&
    Number.isFinite(input.headroomToWallPct)
      ? round2(Math.max(0, input.headroomToWallPct))
      : null;
  const rawHeadroomToWallAtr = !isWeakWallNoise
    ? input.headroomToWallAtr !== undefined &&
      input.headroomToWallAtr !== null &&
      Number.isFinite(input.headroomToWallAtr)
      ? Math.max(0, input.headroomToWallAtr)
      : headroomToWallPct !== null && atr15mPct > 0
        ? Math.max(0, headroomToWallPct / atr15mPct)
        : null
    : null;
  // 先用未四舍五入的真实 rawHeadroomToWallAtr 做贴墙硬拦截 (< 0.8) 与惩罚分级，防止 [0.75, 0.8) 经 round1 进位成 0.8 逃逸门禁
  const wallBlocked = rawHeadroomToWallAtr !== null && rawHeadroomToWallAtr < 0.8;
  const headroomToWallAtr =
    rawHeadroomToWallAtr !== null ? round1(rawHeadroomToWallAtr) : null;

  let wallPenalty = 0;
  let wallHeadroomBonus = 0;
  if (rawHeadroomToWallAtr !== null && headroomToWallAtr !== null) {
    if (rawHeadroomToWallAtr < 0.6) {
      wallPenalty = 10;
      tags.push(`贴墙无空间(${headroomToWallAtr.toFixed(1)}×ATR)`);
    } else if (rawHeadroomToWallAtr < 0.8) {
      wallPenalty = 6;
      tags.push(`贴墙无空间(${headroomToWallAtr.toFixed(1)}×ATR)`);
    } else if (rawHeadroomToWallAtr < 1.2) {
      wallPenalty = 2.5;
    } else if (rawHeadroomToWallAtr >= 2.5) {
      wallHeadroomBonus = 1.5;
      tags.push('顺向空间充裕');
    }
  }

  const spreadPct =
    input.spreadPct !== undefined &&
    input.spreadPct !== null &&
    Number.isFinite(input.spreadPct) &&
    input.spreadPct >= 0
      ? round2(input.spreadPct)
      : null;
  let spreadPenalty = 0;
  if (spreadPct !== null && spreadPct > 0.12) {
    spreadPenalty = clamp(round1(4 + ((spreadPct - 0.12) / 0.18) * 4), 4, 8);
    tags.push(`点差偏宽(${spreadPct.toFixed(2)}%)`);
  }

  /* ── 维度 6：相对 BTC 超额强弱（RS Alpha 1h+4h）+ 启动位置与净空间（0–18） ─ */
  const rsAlpha1hPct =
    input.btcReturn1hPct !== undefined && input.btcReturn1hPct !== null && Number.isFinite(input.btcReturn1hPct)
      ? round1(change1hPct - input.btcReturn1hPct)
      : null;
  const rsAlpha4hPct =
    input.btcReturn4hPct !== undefined && input.btcReturn4hPct !== null && Number.isFinite(input.btcReturn4hPct)
      ? round1(change4hPct - input.btcReturn4hPct)
      : null;

  // 子项 6a：RS Alpha（0–10），融合 1h 突发领涨/领跌（×1.2 灵敏度）与 4h 持续强弱，第一时间发现刚起势龙头
  let rsPts = 5;
  if ((rsAlpha4hPct !== null || rsAlpha1hPct !== null) && dir !== 0) {
    const alpha4h = rsAlpha4hPct !== null ? rsAlpha4hPct * dir : null;
    const alpha1h = rsAlpha1hPct !== null ? rsAlpha1hPct * dir : null;
    const effectiveAlpha =
      alpha4h !== null && alpha1h !== null
        ? Math.max(alpha4h, alpha1h * 1.2)
        : alpha4h !== null
          ? alpha4h
          : alpha1h! * 1.2;

    if (effectiveAlpha >= 4.0) {
      rsPts = 10;
    } else if (effectiveAlpha >= 2.2) {
      rsPts = 8.5;
    } else if (effectiveAlpha >= 1.0) {
      rsPts = 7;
    } else if (effectiveAlpha >= 0) {
      rsPts = 5;
    } else if (effectiveAlpha >= -1.5) {
      rsPts = 2.5;
    } else {
      rsPts = 0.5;
    }

    if (alpha1h !== null && alpha1h >= 2.0 && (alpha4h === null || alpha1h * 1.2 >= alpha4h)) {
      tags.push(`1h强势${dir > 0 ? '领涨' : '领跌'}(${rsAlpha1hPct! >= 0 ? '+' : ''}${rsAlpha1hPct!.toFixed(1)}%)`);
    } else if (alpha4h !== null && alpha4h >= 2.5) {
      tags.push(`跑${dir > 0 ? '赢' : '输'}BTC(${rsAlpha4hPct! >= 0 ? '+' : ''}${rsAlpha4hPct!.toFixed(1)}%)`);
    }
  }

  // 子项 6b：启动位置性价比（0–8）
  // 关键解耦：区分「低波蓄势第 1–2 根真突破扩张」与「高位连续多根透支追高」，彻底消除 breakout 与 distEma20Atr 互相绞杀
  const movedAlongDir = dir !== 0 ? (price - ema20Now) * dir > 0 : false;
  const abs24h = Math.abs(input.changePercent24h);
  const isFreshBreakout =
    dir !== 0 &&
    movedAlongDir &&
    !badRejection &&
    !distributionDump &&
    (strongBreak || squeezeExpansion || goldenRetest) &&
    (goldenRetest || (candleDir === dir && bodyRatio15m >= 0.48)) &&
    volRatio15m >= 1.5 &&
    prev2DistAtr <= 2.0 &&
    Math.abs(change4hPct) <= 22 &&
    abs24h <= 75;

  // 识别「缩量弱实体单根暴力插针」：单根巨幅影线会临时撑大 atrNow，需按前一根常规 ATR 识破追单陷阱（不影响放量实体真突破）
  const wickSpikeChase =
    movedAlongDir &&
    !isFreshBreakout &&
    bodyRatio15m < 0.35 &&
    volRatio15m < 1.0 &&
    distEma20PrevAtr > 3.5;

  const isTrendPullbackZone =
    dir !== 0 &&
    a4h >= 0.45 &&
    a1h >= 0.45 &&
    distEma20Atr <= 1.35 &&
    volRatio15m <= 1.2 &&
    !badRejection &&
    !distributionDump &&
    abs24h <= 45;

  let posPts = 4.5;
  if (movedAlongDir) {
    if (isFreshBreakout) {
      // 低波蓄势后的第 1–2 根真起爆棒：即使单根扩张导致 distEma20Atr 达 2–3.5×ATR 也不再被误杀到 0 分
      if (distEma20Atr <= 2.8) {
        posPts = 8;
      } else if (distEma20Atr <= 3.6) {
        posPts = 6.5;
      } else if (distEma20Atr <= 4.5) {
        posPts = 4;
      } else {
        posPts = 1.5;
        tags.push(`追单风险(${distEma20Atr.toFixed(1)}×ATR)`);
      }
    } else if (wickSpikeChase) {
      posPts = 1;
      tags.push(`追单风险(${distEma20PrevAtr.toFixed(1)}×ATR)`);
    } else if (distEma20Atr >= 0.25 && distEma20Atr <= 1.8) {
      posPts = 8; // 刚起爆或回踩均线起跳的黄金甜点
    } else if (distEma20Atr < 0.25) {
      posPts = isTrendPullbackZone ? 8 : 6;
    } else if (distEma20Atr <= 2.8) {
      posPts = 4.5;
    } else if (distEma20Atr <= 3.5) {
      posPts = 2.5;
    } else {
      // 高位连续拉伸透支才温和降位置分并标注追单风险
      posPts = 1;
      tags.push(`追单风险(${distEma20Atr.toFixed(1)}×ATR)`);
    }
  } else if (isTrendPullbackZone) {
    // 强趋势缩量回踩贴近或微探 EMA20，高盈亏比结构位给优厚位置分
    posPts = distEma20Atr <= 0.85 ? 8 : 7;
  } else {
    // 普通回调靠近均线下方但未破大结构，中等位置分
    posPts = distEma20Atr <= 1.5 ? 5.5 : 2;
  }
  const isHealthyMomentumWave =
    dir !== 0 &&
    movedAlongDir &&
    candleDir === dir &&
    bodyRatio15m >= 0.5 &&
    !badRejection &&
    !distributionDump &&
    weightedFavorableTaker >= 0.52 &&
    abs24h <= 95;
  if (abs24h > 60) {
    posPts = Math.min(posPts, isHealthyMomentumWave ? 5 : 3);
  }

  let alphaPositionScore = rsPts + posPts + wallHeadroomBonus;
  /*
   * 实盘校准（抓早不抓晚 + 解锁健康高弹性真龙）：
   *   1) 早期放量起爆加权（+2.5）：低波蓄势首根突破允许 distEma20Atr ≤ 3.0，常规允许 ≤ 1.8，
   *      温和放宽至 abs24h ≤ 75 / ATR15m ≤ 4.5%，保留严格反插针与反砸派发防线；
   *   2) 末期高波动 / 日内透支阶梯降权：
   *      · 健康放量实体主浪（bodyRatio15m ≥ 0.50、无插针/反砸、顺向 Taker ≥ 0.52、|24h| ≤ 95%）总惩罚封顶 -4；
   *      · 长影插针/缩量背离派发妖币维持 -12 ~ -20 重罚。
   */
  const earlyMaxDistAtr = isFreshBreakout ? 3.0 : 1.8;
  const earlyIgnition =
    dir !== 0 &&
    movedAlongDir &&
    !badRejection &&
    !distributionDump &&
    abs24h <= 75 &&
    volRatio15m >= 1.8 &&
    bodyRatio15m >= 0.5 &&
    distEma20Atr >= 0.25 &&
    distEma20Atr <= earlyMaxDistAtr &&
    atr15mPct >= 0.3 &&
    atr15mPct <= 4.5;
  if (earlyIgnition) {
    breakoutScore = clamp(round1(breakoutScore + 2.5), 0, DEFAULT_AI500_WEIGHTS.breakout);
    // 置顶于正向标签前列，避免被截断
    tags.unshift('早期放量起爆');
  }

  let lateBlowoffPenalty = 0;
  if (isHealthyMomentumWave) {
    if (atr15mPct > 4.5 && abs24h > 35) {
      lateBlowoffPenalty = 4;
      tags.push(`主浪高弹性延续(ATR ${atr15mPct.toFixed(1)}%)`);
    } else if (atr15mPct > 5.0 || abs24h > 60) {
      lateBlowoffPenalty = 3;
      tags.push(`主浪放量延续(${input.changePercent24h >= 0 ? '+' : ''}${round1(input.changePercent24h)}%)`);
    } else if (input.changePercent24h * dir >= 18) {
      tags.push(`24h大幅加速(${input.changePercent24h >= 0 ? '+' : ''}${round1(input.changePercent24h)}%)`);
    }
  } else {
    if (atr15mPct > 4.5 && abs24h > 35) {
      lateBlowoffPenalty += 12;
      tags.push(`高波动警示(ATR ${atr15mPct.toFixed(1)}%)`);
    } else if (atr15mPct > 5.0) {
      lateBlowoffPenalty += 6;
      tags.push(`高波动警示(ATR ${atr15mPct.toFixed(1)}%)`);
    }
    if (abs24h > 60) {
      lateBlowoffPenalty += 8;
      tags.push(`日内透支警示(${input.changePercent24h >= 0 ? '+' : ''}${round1(input.changePercent24h)}%)`);
    } else if (dir !== 0 && movedAlongDir && input.changePercent24h * dir >= 18) {
      tags.push(`24h大幅加速(${input.changePercent24h >= 0 ? '+' : ''}${round1(input.changePercent24h)}%)`);
    }
    lateBlowoffPenalty = Math.min(20, lateBlowoffPenalty);
  }

  // 独立保留的温和防追高扣分：仅在非首根真突破且已明显高位透支（或长影线插针过伸）时触发，避免扭曲持仓监控
  let overextendedPenalty = 0;
  if (movedAlongDir) {
    if (!isFreshBreakout) {
      if (distEma20Atr > 3.5 && Math.abs(change4hPct) > 8) {
        overextendedPenalty = 5;
      } else if (distEma20Atr > 4.0) {
        overextendedPenalty = 4;
      } else if (distEma20Atr > 3.5) {
        overextendedPenalty = 2.5;
      }
      if (badRejection && distEma20Atr > 2.5) {
        overextendedPenalty = Math.max(overextendedPenalty, 4);
        if (!tags.some((t) => t.startsWith('追单风险'))) {
          tags.push(`追单风险(${distEma20Atr.toFixed(1)}×ATR)`);
        }
      }
    } else if (distEma20Atr > 4.5) {
      overextendedPenalty = 3;
    }
  }
  alphaPositionScore = clamp(round1(alphaPositionScore), 0, DEFAULT_AI500_WEIGHTS.alphaPosition);

  /* ── 四条正交机会原型轨道判定（严格零前视） ──────────────────────────────── */
  interface ArchetypeMatch {
    archetype: Exclude<Ai500Archetype, 'none'>;
    score: number;
    reason: string;
  }
  const archetypeMatches: ArchetypeMatch[] = [];

  // 扫损顺向非对称长影线止跌/回收检测（供 squeeze 原型与衍生品流背离免误杀复用；过滤对称十字星/纺锤线）
  const squeezeReclaimWick =
    dir !== 0 &&
    !badRejection &&
    !distributionDump &&
    last15 !== undefined &&
    (dir > 0
      ? (lowerWickRatio >= 0.42 &&
          lowerWickRatio >= upperWickRatio * 1.8 &&
          (last15.close - last15.low) / lastRange >= 0.6) ||
        (prev15 !== undefined &&
          prevLowerWickRatio >= 0.45 &&
          prevLowerWickRatio >= prevUpperWickRatio * 1.8 &&
          last15.close > prev15.close &&
          candleDir > 0)
      : (upperWickRatio >= 0.42 &&
          upperWickRatio >= lowerWickRatio * 1.8 &&
          (last15.high - last15.close) / lastRange >= 0.6) ||
        (prev15 !== undefined &&
          prevUpperWickRatio >= 0.45 &&
          prevUpperWickRatio >= prevLowerWickRatio * 1.8 &&
          last15.close < prev15.close &&
          candleDir < 0));

  if (dir !== 0 && !wallBlocked && !badRejection && !distributionDump) {
    // 1) ignition（早期放量起爆；放开下限钳制，保留真起爆高召回，接入逆宏观折减）
    if ((earlyIgnition || squeezeExpansion) && distEma20Atr <= 2.8 && abs24h <= 75) {
      let s = 58;
      if (squeezeExpansion) s += 7;
      if (earlyIgnition) s += 6;
      s += volRatio15m >= 2.2 ? 7 : volRatio15m >= 1.8 ? 5 : 2;
      s += bodyRatio15m >= 0.7 ? 6 : bodyRatio15m >= 0.55 ? 4 : 1.5;
      s += distEma20Atr <= 1.8 ? 5 : distEma20Atr <= 2.4 ? 3 : 1;
      if ((oiCh1h ?? 0) >= 1.5 || (oiCh4h ?? 0) >= 3.0) s += 4;
      else if ((oiCh4h ?? 0) <= -2.5 || (oiCh1h ?? 0) <= -1.5) s -= 4;
      if (weightedFavorableTaker >= 0.525) s += 3;
      else if (weightedFavorableTaker < 0.485) s -= 5;
      if (headroomToWallAtr !== null && headroomToWallAtr >= 2.5) s += 2;
      if (isCounterMacro) s -= 14;
      const ignitionScore = Math.round(clamp(s, 45, 98));
      archetypeMatches.push({
        archetype: 'ignition',
        score: ignitionScore,
        reason: `${squeezeExpansion ? '蓄势首破起爆' : '早期放量起爆'}(量比${volRatio15m.toFixed(1)}x, 距EMA20 ${distEma20Atr.toFixed(1)}×ATR)${isCounterMacro ? '·逆宏观折减' : ''}`,
      });
    }

    // 2) pullback（强趋势缩量回踩 / 突破黄金回踩确认；放开下限钳制，收紧结构/缩量/Taker/OI/反阴跌与震荡过滤）
    const deepCounterBleed =
      !goldenRetest &&
      (aligned4h <= -0.3 ||
        aligned1h <= -1.8 ||
        (sig15m * dir <= -0.55 && aligned1h <= -0.8));
    if (
      (isTrendPullbackZone && atr15mPct <= 4.5 && !deepCounterBleed) ||
      (goldenRetest && abs24h <= 45 && atr15mPct <= 4.5)
    ) {
      let s = 54;
      const htfStrength = a4h + a1h;
      s +=
        htfStrength >= 1.65
          ? 10
          : htfStrength >= 1.35
            ? 7
            : htfStrength >= 1.1
              ? 4
              : htfStrength >= 0.9
                ? 1.5
                : 0;
      s += distEma20Atr <= 0.6 ? 6 : distEma20Atr <= 1.0 ? 4 : 1.5;
      s += goldenRetest
        ? 7
        : volRatio15m <= 0.72
          ? 6
          : volRatio15m <= 0.9
            ? 3.5
            : volRatio15m <= 1.05
              ? 1
              : -2;
      // 主动流与 CVD 确认：健康回踩不应伴随明显主动流背离或反砸派发
      if (weightedFavorableTaker >= 0.53) s += 5;
      else if (weightedFavorableTaker >= 0.51) s += 3;
      else if (weightedFavorableTaker >= 0.495) s += 1;
      else if (weightedFavorableTaker < 0.48) s -= 7;
      else s -= 3;
      if (cvdAligned) s += 2;
      else if (cvdOpposite) s -= 4;
      // OI 流确认：顺势增仓加分、空心撤离重扣
      if ((oiCh4h ?? 0) >= 2.0 || (oiCh1h ?? 0) >= 1.0) s += 4;
      else if ((oiCh4h ?? 0) >= 0.8 || (oiCh1h ?? 0) >= 0.4) s += 2;
      else if ((oiCh4h ?? 0) <= -2.5 || (oiCh1h ?? 0) <= -1.5) s -= 6;
      else if ((oiCh4h ?? 0) <= -1.0) s -= 2.5;
      // RS Alpha 与空间（温和加分，避免把已大幅拉伸的 rsPts>=8.5 追高票误抬成高分回踩）
      if (rsPts >= 7) s += 2;
      else if (rsPts <= 2.5) s -= 3;
      if (headroomToWallAtr !== null && headroomToWallAtr >= 2.5) s += 2;
      // 费率拥挤 / 4h 无有效位移 / 震荡市噪音抑制 / 逆宏观折减
      if (isFundingCrowded) s -= 6;
      if (!goldenRetest && aligned4h <= 0.25) s -= 3;
      if (btcRegime === 'range_chop' && !goldenRetest) {
        const strongChopPullback =
          volRatio15m <= 0.72 &&
          weightedFavorableTaker >= 0.515 &&
          ((oiCh4h ?? 0) >= 1.5 || (oiCh1h ?? 0) >= 0.8);
        s -= strongChopPullback ? 5 : 9;
      }
      if (isCounterMacro) s -= 14;
      const pullbackScore = Math.round(clamp(s, 45, 92));
      archetypeMatches.push({
        archetype: 'pullback',
        score: pullbackScore,
        reason: goldenRetest
          ? `突破后缩量回踩守位(量比${volRatio15m.toFixed(1)}x, 距EMA20 ${distEma20Atr.toFixed(1)}×ATR)${isCounterMacro ? '·逆宏观折减' : ''}`
          : `4h/1h强趋势缩量回踩EMA20(距均线${distEma20Atr.toFixed(1)}×ATR, 量比${volRatio15m.toFixed(1)}x)${isCounterMacro ? '·逆宏观折减' : ''}`,
      });
    }

    // 3) squeeze（极端费率 / 顺向强平挤压回收；严格按 dir 校验 liqImb1h 符号，放开下限钳制）
    const extremeAdverseFunding =
      frPct !== null && ((dir > 0 && frPct <= -0.025) || (dir < 0 && frPct >= 0.025));
    const alignedLiqImb1h = liqImb1h !== null ? liqImb1h * dir : null;
    const strongLiqSkew = alignedLiqImb1h !== null && alignedLiqImb1h >= 0.4;
    const adverseLiqConflict =
      alignedLiqImb1h !== null && alignedLiqImb1h <= -0.4 && !squeezeReclaimWick;
    const significantOiShift =
      (oiCh1h !== null && Math.abs(oiCh1h) >= 2.0) ||
      (oiCh4h !== null && Math.abs(oiCh4h) >= 4.0);
    if (
      !adverseLiqConflict &&
      (extremeAdverseFunding || strongLiqSkew) &&
      (squeezeReclaimWick || significantOiShift)
    ) {
      let s = 56;
      if (extremeAdverseFunding) {
        s += Math.abs(frPct!) >= 0.05 ? 10 : Math.abs(frPct!) >= 0.035 ? 8 : 6;
      }
      if (strongLiqSkew) s += alignedLiqImb1h! >= 0.65 ? 10 : 7;
      if (squeezeReclaimWick) s += 10;
      if (significantOiShift) s += 5;
      if (distEma20Atr <= 2.2) s += 3;
      if (headroomToWallAtr !== null && headroomToWallAtr >= 2.0) s += 2;
      if (weightedFavorableTaker >= 0.52) s += 3;
      else if (weightedFavorableTaker < 0.47 && !squeezeReclaimWick) s -= 5;
      // 逆宏观下仅极端确认（影线扫损回收或顺向强平偏斜）允许高分达标，纯费率+OI 弱挤压降权
      if (isCounterMacro && !squeezeReclaimWick && !strongLiqSkew) s -= 6;
      const squeezeScore = Math.round(clamp(s, 45, 96));
      const fuelParts: string[] = [];
      if (extremeAdverseFunding && frPct !== null) {
        fuelParts.push(`费率${frPct >= 0 ? '+' : ''}${frPct.toFixed(3)}%`);
      }
      if (strongLiqSkew && liqImb1h !== null) {
        fuelParts.push(`强平偏斜${liqImb1h >= 0 ? '+' : ''}${Math.round(liqImb1h * 100)}%`);
      }
      const confirmPart = squeezeReclaimWick ? '长影线扫损回收' : 'OI异动挤压';
      archetypeMatches.push({
        archetype: 'squeeze',
        score: squeezeScore,
        reason: `${fuelParts.join('+')}叠加${confirmPart}`,
      });
    }

    // 4) compression（低波窄幅箱体压缩蓄势预警：降级为观察原型，绝不单独触发 qualified；放开下限并接入逆宏观折减）
    const nearAlignedEdge = (dir > 0 && compPos >= 0.75) || (dir < 0 && compPos <= 0.25);
    if (isTightCompressionBox && nearAlignedEdge && oiQuietBuildup && abs24h <= 35) {
      const edgeDistRatio = dir > 0 ? Math.max(0, 1 - compPos) : Math.max(0, compPos);
      let s = 56;
      s += compBoxWidthAtr <= 2.4 ? 8 : compBoxWidthAtr <= 3.2 ? 5 : 2;
      s += compRangeContraction <= 0.65 ? 7 : compRangeContraction <= 0.8 ? 4 : 0;
      s += edgeDistRatio <= 0.1 ? 5 : edgeDistRatio <= 0.18 ? 3 : 1;
      s += (oiCh4h ?? 0) >= 3.5 || (oiCh1h ?? 0) >= 2.0 ? 6 : 3;
      if (a4h >= 0.35 || a1h >= 0.35) s += 3;
      if (weightedFavorableTaker >= 0.515) s += 2;
      else if (weightedFavorableTaker < 0.48) s -= 4;
      if (headroomToWallAtr !== null && headroomToWallAtr >= 2.5) s += 2;
      if (isCounterMacro) s -= 14;
      const compressionScore = Math.round(clamp(s, 45, 92));
      archetypeMatches.push({
        archetype: 'compression',
        score: compressionScore,
        reason: `${compWindow.length}根15m窄幅压缩(${compBoxWidthAtr.toFixed(1)}×ATR)贴${dir > 0 ? '上沿' : '下沿'}且OI堆高(观察预警)${isCounterMacro ? '·逆宏观折减' : ''}`,
      });
    }
  }

  // 主原型裁决：若已出现达标主动触发原型（ignition / squeeze，score >= AI500_ARCHETYPE_QUALIFY_THRESHOLD），
  // 说明盘口已结束纯蓄势阶段，剔除观察态 compression 防止窄幅箱体起爆瞬间被高分 compression 劫持导致风控硬拦截；
  // 同层内按 archetypeScore 降序，平手优先级 ignition > pullback > squeeze > compression（严格全序无环）。
  let archetype: Ai500Archetype = 'none';
  let archetypeScore = 0;
  let archetypeReason: string | undefined;
  if (archetypeMatches.length > 0) {
    const hasQualifiedActiveTrigger = archetypeMatches.some(
      (m) =>
        (m.archetype === 'ignition' || m.archetype === 'squeeze') &&
        m.score >= AI500_ARCHETYPE_QUALIFY_THRESHOLD,
    );
    const eligibleMatches = hasQualifiedActiveTrigger
      ? archetypeMatches.filter((m) => m.archetype !== 'compression')
      : archetypeMatches;
    eligibleMatches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return ARCHETYPE_PRIORITY[b.archetype] - ARCHETYPE_PRIORITY[a.archetype];
    });
    const bestMatch = eligibleMatches[0]!;
    archetype = bestMatch.archetype;
    archetypeScore = bestMatch.score;
    archetypeReason = bestMatch.reason;
  }

  // 震荡态（range_chop）仅对挤压回收（squeeze）减少追高失分并轻度加权；不再对 pullback 无条件加分以防震荡噪音泛滥
  if (btcRegime === 'range_chop' && archetype === 'squeeze') {
    archetypeScore = Math.min(98, archetypeScore + 3);
    if (distEma20Atr <= 2.5) {
      overextendedPenalty = Math.max(0, overextendedPenalty - 1.5);
    }
  }

  if (archetype !== 'none') {
    tags.push(`原型:${AI500_ARCHETYPE_LABELS[archetype]}`);
  }

  /* ── 衍生品微结构微调（±2.5，独立于核心 6 维防畸变归因） ─────────────────── */
  let derivativesAdj = 0;
  if (dir !== 0 && input.derivativesFlow) {
    const df = input.derivativesFlow;
    if (liqImb1h !== null) {
      const alignedLiq = liqImb1h * dir;
      if (alignedLiq >= 0.4) {
        derivativesAdj += 1.25;
      } else if (alignedLiq >= 0.2) {
        derivativesAdj += 0.6;
      } else if (alignedLiq <= -0.45 && !squeezeReclaimWick) {
        derivativesAdj -= 1.25;
      } else if (alignedLiq <= -0.25 && !squeezeReclaimWick) {
        derivativesAdj -= 0.6;
      }
    }
    if (
      df.topTraderRatioChangePct !== undefined &&
      df.topTraderRatioChangePct !== null &&
      Number.isFinite(df.topTraderRatioChangePct)
    ) {
      const alignedTopChg = df.topTraderRatioChangePct * dir;
      if (alignedTopChg >= 2.0) derivativesAdj += 1.0;
      else if (alignedTopChg >= 0.8) derivativesAdj += 0.5;
      else if (alignedTopChg <= -2.0) derivativesAdj -= 1.2;
      else if (alignedTopChg <= -0.8) derivativesAdj -= 0.6;
    }
    if (
      df.topTraderLongShortRatio !== undefined &&
      df.topTraderLongShortRatio !== null &&
      Number.isFinite(df.topTraderLongShortRatio) &&
      df.topTraderLongShortRatio > 0
    ) {
      const topRatio = df.topTraderLongShortRatio;
      if ((dir > 0 && topRatio >= 1.2) || (dir < 0 && topRatio <= 0.83)) {
        derivativesAdj += 0.35;
      } else if ((dir > 0 && topRatio <= 0.78) || (dir < 0 && topRatio >= 1.28)) {
        derivativesAdj -= 0.5;
      }
    }
    if (
      df.takerBuySellRatio !== undefined &&
      df.takerBuySellRatio !== null &&
      Number.isFinite(df.takerBuySellRatio) &&
      df.takerBuySellRatio > 0
    ) {
      const alignedTbs = dir > 0 ? df.takerBuySellRatio - 1 : 1 / df.takerBuySellRatio - 1;
      if (alignedTbs >= 0.15) derivativesAdj += 0.5;
      else if (alignedTbs <= -0.15) derivativesAdj -= 0.6;
    }
    derivativesAdj = clamp(round1(derivativesAdj), -2.5, 2.5);
    if (derivativesAdj >= 1.5) {
      tags.push('衍生品流共振');
    } else if (derivativesAdj <= -1.5) {
      tags.push('衍生品流背离警惕');
    }
  }

  /* ── BTC 震荡态动态权重偏移（无 btcRegime 或趋势态严格走原权重） ─────────── */
  let effectiveWeights: Ai500Weights = weights;
  let effectiveWeightSum = weightSum;
  let useWeightedTotal = useCustomWeights;
  if (btcRegime === 'range_chop' && weightSum > 0) {
    const trendTrim = Math.min(3, Math.max(0, weights.trend - 8));
    const breakoutTrim = Math.min(2, Math.max(0, weights.breakout - 8));
    effectiveWeights = {
      ...weights,
      trend: weights.trend - trendTrim,
      breakout: weights.breakout - breakoutTrim,
      alphaPosition: weights.alphaPosition + trendTrim + breakoutTrim,
    };
    effectiveWeightSum =
      effectiveWeights.trend +
      effectiveWeights.breakout +
      effectiveWeights.oiFlow +
      effectiveWeights.takerFlow +
      effectiveWeights.funding +
      effectiveWeights.alphaPosition;
    useWeightedTotal = true;
  }

  const totalPenalty =
    overextendedPenalty + lateBlowoffPenalty + wallPenalty + spreadPenalty + regimePenalty;

  let rawTotal =
    (useWeightedTotal
      ? ((trendScore / DEFAULT_AI500_WEIGHTS.trend) * effectiveWeights.trend +
          (breakoutScore / DEFAULT_AI500_WEIGHTS.breakout) * effectiveWeights.breakout +
          (oiFlowScore / DEFAULT_AI500_WEIGHTS.oiFlow) * effectiveWeights.oiFlow +
          (takerFlowScore / DEFAULT_AI500_WEIGHTS.takerFlow) * effectiveWeights.takerFlow +
          (fundingScore / DEFAULT_AI500_WEIGHTS.funding) * effectiveWeights.funding +
          (alphaPositionScore / DEFAULT_AI500_WEIGHTS.alphaPosition) *
            effectiveWeights.alphaPosition) *
        (100 / effectiveWeightSum)
      : trendScore +
        breakoutScore +
        oiFlowScore +
        takerFlowScore +
        fundingScore +
        alphaPositionScore) -
    totalPenalty +
    derivativesAdj;

  // 非追高原型结构补偿与合理总分保底：
  // 1) 强趋势缩量回踩 / 扫损回收因 15m 尚未放量突破在 breakout 维天然失分，按其余维度质量给予有界结构补偿，
  //    确保优质回踩（如三周期共振+强 Taker/OI）稳定高于弱震荡币，且不会被压死在 60 以下；
  // 2) 仅在无贴墙、无插针、无反砸、无高波透支且非费率拥挤时生效，严守所有风控扣分。
  if (
    !wallBlocked &&
    !badRejection &&
    !distributionDump &&
    lateBlowoffPenalty === 0 &&
    !isFundingCrowded
  ) {
    const riskDrag = spreadPenalty + regimePenalty + Math.max(0, -derivativesAdj);
    if (
      archetype === 'pullback' &&
      !isCounterMacro &&
      archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD
    ) {
      const qualityMult = takerFlowScore >= 9.5 || oiFlowScore >= 12 ? 1.0 : 0.55;
      const pullbackCredit = Math.max(0, Math.min(5.0, (12 - breakoutScore) * 0.5)) * qualityMult;
      const pullbackFloor =
        clamp(64 + (archetypeScore - AI500_ARCHETYPE_QUALIFY_THRESHOLD) * 0.35, 65, 71) - riskDrag;
      rawTotal = Math.max(rawTotal + pullbackCredit, pullbackFloor);
    } else if (
      archetype === 'squeeze' &&
      archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD &&
      squeezeReclaimWick
    ) {
      const squeezeCredit = Math.max(0, Math.min(4.0, (11 - breakoutScore) * 0.45));
      const squeezeFloor =
        clamp(63 + (archetypeScore - AI500_ARCHETYPE_QUALIFY_THRESHOLD) * 0.35, 64, 70) +
        (btcRegime === 'range_chop' ? 2 : 0) -
        riskDrag;
      rawTotal = Math.max(rawTotal + squeezeCredit, squeezeFloor);
    }
  }

  const score = Math.round(clamp(rawTotal, 0, 100));
  const tier: RadarTier =
    score >= strongThreshold ? 'strong' : score >= watchThreshold ? 'watch' : 'skip';
  const isSqueezeArchetype = archetype === 'squeeze';
  const archetypeWarningRe = isSqueezeArchetype
    ? /放量反砸|高波动警示|日内透支警示|追单风险|主动买卖背离/
    : /OI背离|放量反砸|高波动警示|日内透支警示|追单风险|主动买卖背离/;
  const minArchetypeTotalScore = isSqueezeArchetype
    ? Math.max(60, watchThreshold - 5)
    : watchThreshold;
  const hasArchetypeDisqualifyingWarning = tags.some((t) => archetypeWarningRe.test(t));
  const archetypeQualifies =
    !isCounterMacro &&
    score >= minArchetypeTotalScore &&
    !hasArchetypeDisqualifyingWarning &&
    archetype !== 'none' &&
    archetype !== 'compression' &&
    archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD;
  const qualified =
    !wallBlocked &&
    !isCounterMacro &&
    archetype !== 'compression' &&
    (score >= strongThreshold || archetypeQualifies);

  // 风险警示标签排在最前，原型标签紧随其后，确保警示与原型绝不会被截断
  const isWarning = (t: string): boolean => /风险|警惕|警示|背离|拥挤|贴墙|点差/.test(t);
  const isArchetypeTag = (t: string): boolean => t.startsWith('原型:');
  const orderedTags = [
    ...tags.filter(isWarning),
    ...tags.filter((t) => !isWarning(t) && isArchetypeTag(t)),
    ...tags.filter((t) => !isWarning(t) && !isArchetypeTag(t)),
  ].slice(0, 7);

  return {
    symbol: input.symbol,
    score,
    tier,
    bias,
    archetype,
    archetypeScore,
    ...(archetypeReason ? { archetypeReason } : {}),
    headroomToWallAtr,
    wallBlocked,
    qualified,
    ...(isCounterMacro ? { counterMacro: true } : {}),
    dimensions: {
      trend: trendScore,
      breakout: breakoutScore,
      oiFlow: oiFlowScore,
      takerFlow: takerFlowScore,
      funding: fundingScore,
      alphaPosition: alphaPositionScore,
    },
    metrics: {
      price,
      quoteVolume24h: input.quoteVolume24h,
      change1hPct: round1(change1hPct),
      change4hPct: round1(change4hPct),
      change24hPct: round1(input.changePercent24h),
      rsAlpha1hPct,
      rsAlpha4hPct,
      volRatio15m: round1(volRatio15m),
      bodyRatio15m: Math.round(bodyRatio15m * 100) / 100,
      atr15mPct: Math.round(atr15mPct * 100) / 100,
      distEma20Atr: round1(distEma20Atr),
      overextendedPenalty: round1(overextendedPenalty),
      takerBuyRatio1h: Math.round(takerBuyRatio1h * 1000) / 1000,
      takerBuyRatio4h: Math.round(takerBuyRatio4h * 1000) / 1000,
      cvdTrend,
      openInterestUsd: oiUsd,
      oiChange1hPct: oiCh1h !== null ? round1(oiCh1h) : null,
      oiChange4hPct: oiCh4h !== null ? round1(oiCh4h) : null,
      fundingRatePct: frPct !== null ? Math.round(frPct * 10000) / 10000 : null,
      ...(headroomToWallPct !== null ? { headroomToWallPct } : {}),
      ...(spreadPct !== null ? { spreadPct } : {}),
    },
    tags: orderedTags,
  };
}

/* -------------------------------------------------------------------------- */
/*  3. Cross-Sectional Ranking & Multi-Archetype Selection                     */
/* -------------------------------------------------------------------------- */

export interface Ai500RankResult {
  /** 全量排序结果（分值降序，含横截面百分位与 Z-score） */
  ranked: Ai500Candidate[];
  /** 最终入选 Top N（默认 6 个），用于展开三周期 K 线 */
  topCandidates: Ai500Candidate[];
  /** 强关注标的数（score >= strongThreshold） */
  strongCount: number;
  /** 观察标的数（watchThreshold <= score < strongThreshold） */
  watchCount: number;
}

/**
 * 按 AI500 综合分降序排列，计算全扫描池横截面百分位 Rank（0–100）与 Z-score，
 * 并选出 Top N 候选与各档位统计。
 */
export function rankAi500Candidates(
  candidates: readonly Ai500Candidate[],
  options: Ai500RankOptions = {},
): Ai500RankResult {
  const topN = Math.max(1, options.topN ?? AI500_DEFAULTS.topN);
  const strongThreshold = options.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThreshold = options.watchThreshold ?? AI500_DEFAULTS.watchThreshold;

  const sorted = [...candidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.metrics.quoteVolume24h - a.metrics.quoteVolume24h;
  });

  const n = sorted.length;
  const meanScore = n > 0 ? sorted.reduce((s, c) => s + c.score, 0) / n : 0;
  const variance =
    n > 0 ? sorted.reduce((s, c) => s + (c.score - meanScore) ** 2, 0) / n : 0;
  const stdScore = Math.sqrt(variance);

  const ranked: Ai500Candidate[] = sorted.map((c) => {
    let below = 0;
    let equal = 0;
    for (const other of sorted) {
      if (other.score < c.score) below += 1;
      else if (other.score === c.score) equal += 1;
    }
    const crossSectionPercentile =
      n <= 1 ? 50 : round1(clamp(((below + 0.5 * (equal - 1)) / (n - 1)) * 100, 0, 100));
    const crossSectionZScore = stdScore > 1e-6 ? round2((c.score - meanScore) / stdScore) : 0;
    const tier: RadarTier =
      c.score >= strongThreshold ? 'strong' : c.score >= watchThreshold ? 'watch' : 'skip';
    const wallBlocked = c.wallBlocked ?? false;
    const archetype = c.archetype ?? 'none';
    const archetypeScore = c.archetypeScore ?? 0;
    const isCounterMacro = c.counterMacro === true;
    const isSqueezeArchetype = archetype === 'squeeze';
    const archetypeWarningRe = isSqueezeArchetype
      ? /放量反砸|高波动警示|日内透支警示|追单风险|主动买卖背离/
      : /OI背离|放量反砸|高波动警示|日内透支警示|追单风险|主动买卖背离/;
    const minArchetypeTotalScore = isSqueezeArchetype
      ? Math.max(60, watchThreshold - 5)
      : watchThreshold;
    const hasArchetypeDisqualifyingWarning = (c.tags ?? []).some((t) =>
      archetypeWarningRe.test(t),
    );
    const archetypeQualifies =
      !isCounterMacro &&
      c.score >= minArchetypeTotalScore &&
      !hasArchetypeDisqualifyingWarning &&
      archetype !== 'none' &&
      archetype !== 'compression' &&
      archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD;
    const qualified =
      !wallBlocked &&
      !isCounterMacro &&
      archetype !== 'compression' &&
      (c.score >= strongThreshold || archetypeQualifies);

    return {
      ...c,
      tier,
      archetype,
      archetypeScore,
      wallBlocked,
      qualified,
      crossSectionPercentile,
      crossSectionZScore,
    };
  });

  const strongCount = ranked.filter((c) => c.tier === 'strong').length;
  const watchCount = ranked.filter((c) => c.tier === 'watch').length;

  return {
    ranked,
    topCandidates: ranked.slice(0, topN),
    strongCount,
    watchCount,
  };
}

/**
 * AI500 v3 多原型选票器：
 *   1. 优先过滤 `wallBlocked === true` 的贴墙无空间废票（除非非贴墙候选不足），并排除外部已锁定展开的 `excludeSymbols`；
 *   2. 保证核心主流池保底（默认 2 个，且置于前排保护段防止上游裁剪丢失）；
 *   3. 从非主流干净候选中按三条可交易原型（`ignition` / `pullback` / `squeeze`）
 *      各挑选 `archetypeScore >= 68` 的最优代表，确保机会结构多样性；
 *   4. 优先排入所有剩余 `qualified === true` / `tier === 'strong'` 非贴墙标的，绝不被观察原型抢位；
 *   5. 若仍有空槽，再补入 `score >= watchThreshold`（默认 65）且 `archetypeScore >= minArchetypeScore`
 *      的最优 `compression` 观察预警代表，剩余名额按综合分与横截面百分位顺延补齐至 `topN`，严格去重。
 */
export function selectMultiArchetypeCandidates(
  ranked: readonly Ai500Candidate[],
  options: MultiArchetypeSelectOptions = {},
): Ai500Candidate[] {
  const topN = Math.max(1, options.topN ?? AI500_DEFAULTS.topN);
  const coreMajorSet = options.coreMajorSet ?? CORE_MAJOR_SYMBOL_SET;
  const guaranteedCoreMajors = Math.max(0, Math.min(topN, options.guaranteedCoreMajors ?? 2));
  const minArchetypeScore = options.minArchetypeScore ?? AI500_ARCHETYPE_QUALIFY_THRESHOLD;
  const watchThreshold = options.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const excludeSymbols = options.excludeSymbols;
  const maxWallBlocked =
    options.maxWallBlocked !== undefined ? Math.max(0, options.maxWallBlocked) : topN;

  const compareByScoreAndPct = (a: Ai500Candidate, b: Ai500Candidate): number => {
    if (b.score !== a.score) return b.score - a.score;
    const pctDiff = (b.crossSectionPercentile ?? 0) - (a.crossSectionPercentile ?? 0);
    if (pctDiff !== 0) return pctDiff;
    return b.metrics.quoteVolume24h - a.metrics.quoteVolume24h;
  };

  const compareByArchetype = (a: Ai500Candidate, b: Ai500Candidate): number => {
    const archDiff = (b.archetypeScore ?? 0) - (a.archetypeScore ?? 0);
    if (archDiff !== 0) return archDiff;
    return compareByScoreAndPct(a, b);
  };

  // 去重、排除外部已展开标的并排序
  const dedupedMap = new Map<string, Ai500Candidate>();
  for (const c of ranked) {
    if (excludeSymbols?.has(c.symbol)) continue;
    const existing = dedupedMap.get(c.symbol);
    if (!existing || compareByScoreAndPct(c, existing) < 0) {
      dedupedMap.set(c.symbol, c);
    }
  }
  const allSorted = [...dedupedMap.values()].sort(compareByScoreAndPct);
  const cleanPool = allSorted.filter((c) => c.wallBlocked !== true);
  const blockedPool = allSorted.filter((c) => c.wallBlocked === true);

  const pickedSymbols = new Set<string>();
  const corePicks: Ai500Candidate[] = [];
  const otherCleanPicks: Ai500Candidate[] = [];
  const fallbackBlockedPicks: Ai500Candidate[] = [];

  const totalPicked = (): number =>
    corePicks.length + otherCleanPicks.length + fallbackBlockedPicks.length;

  // 1) 核心主流保底（优先从非贴墙干净池选取）
  for (const c of cleanPool) {
    if (corePicks.length >= guaranteedCoreMajors) break;
    if (coreMajorSet.has(c.symbol) && !pickedSymbols.has(c.symbol)) {
      corePicks.push(c);
      pickedSymbols.add(c.symbol);
    }
  }

  // 2) 非主流三条可交易原型多样性配额（仅 ignition / pullback / squeeze 且综合分 >= watchThreshold、无致命警示优先占位）
  const nonMajorClean = cleanPool.filter(
    (c) => !pickedSymbols.has(c.symbol) && !coreMajorSet.has(c.symbol),
  );
  for (const arch of ACTIONABLE_ARCHETYPES) {
    if (totalPicked() >= topN) break;
    const archWarningRe =
      arch === 'squeeze'
        ? /放量反砸|高波动警示|日内透支警示|追单风险|主动买卖背离/
        : /OI背离|放量反砸|高波动警示|日内透支警示|追单风险|主动买卖背离/;
    const archMinScore = arch === 'squeeze' ? Math.max(60, watchThreshold - 5) : watchThreshold;
    const bestForArch = nonMajorClean
      .filter(
        (c) =>
          !pickedSymbols.has(c.symbol) &&
          c.counterMacro !== true &&
          c.score >= archMinScore &&
          !(c.tags ?? []).some((t) => archWarningRe.test(t)) &&
          c.archetype === arch &&
          (c.archetypeScore ?? 0) >= minArchetypeScore,
      )
      .sort(compareByArchetype)[0];
    if (bestForArch) {
      otherCleanPicks.push(bestForArch);
      pickedSymbols.add(bestForArch.symbol);
    }
  }

  // 3) 优先排入所有剩余 qualified / strong 非贴墙标的，确保观察原型绝不挤占可交易席位
  for (const c of cleanPool) {
    if (totalPicked() >= topN) break;
    if (
      !pickedSymbols.has(c.symbol) &&
      c.archetype !== 'compression' &&
      (c.qualified === true || c.tier === 'strong')
    ) {
      otherCleanPicks.push(c);
      pickedSymbols.add(c.symbol);
    }
  }

  // 4) 仅在仍有剩余空槽时，补入 score >= watchThreshold 的最优 compression 观察预警代表
  if (totalPicked() < topN) {
    const bestCompression = nonMajorClean
      .filter(
        (c) =>
          !pickedSymbols.has(c.symbol) &&
          c.archetype === 'compression' &&
          c.score >= watchThreshold &&
          (c.archetypeScore ?? 0) >= minArchetypeScore,
      )
      .sort(compareByArchetype)[0];
    if (bestCompression) {
      otherCleanPicks.push(bestCompression);
      pickedSymbols.add(bestCompression.symbol);
    }
  }

  // 5) 干净池按综合分与横截面百分位顺延补齐至 topN
  for (const c of cleanPool) {
    if (totalPicked() >= topN) break;
    if (!pickedSymbols.has(c.symbol)) {
      otherCleanPicks.push(c);
      pickedSymbols.add(c.symbol);
    }
  }

  // 4) 仅当非贴墙干净候选不足时，按配额从贴墙池回补（优先补齐核心主流，再补高分）
  if (totalPicked() < topN && maxWallBlocked > 0 && blockedPool.length > 0) {
    const blockedBudget = Math.min(maxWallBlocked, topN - totalPicked());
    let usedBlocked = 0;

    if (corePicks.length < guaranteedCoreMajors) {
      let blockedCoreAdded = 0;
      for (const c of blockedPool) {
        if (
          usedBlocked >= blockedBudget ||
          corePicks.length + blockedCoreAdded >= guaranteedCoreMajors
        ) {
          break;
        }
        if (coreMajorSet.has(c.symbol) && !pickedSymbols.has(c.symbol)) {
          fallbackBlockedPicks.push(c);
          pickedSymbols.add(c.symbol);
          usedBlocked += 1;
          blockedCoreAdded += 1;
        }
      }
    }

    for (const c of blockedPool) {
      if (usedBlocked >= blockedBudget || totalPicked() >= topN) break;
      if (!pickedSymbols.has(c.symbol)) {
        fallbackBlockedPicks.push(c);
        pickedSymbols.add(c.symbol);
        usedBlocked += 1;
      }
    }
  }

  // 排序保护：确保核心主流保底块处于前 4 位（防止多持仓时被截断），贴墙回补永远垫底
  const sortedOthers = [...otherCleanPicks].sort(compareByScoreAndPct);
  const frontOtherCount =
    corePicks.length > 0 ? Math.min(sortedOthers.length, Math.max(2, 4 - corePicks.length)) : sortedOthers.length;
  const protectedBlock = [...sortedOthers.slice(0, frontOtherCount), ...corePicks].sort(
    compareByScoreAndPct,
  );
  const tailCleanBlock = sortedOthers.slice(frontOtherCount);

  return [...protectedBlock, ...tailCleanBlock, ...fallbackBlockedPicks].slice(0, topN);
}
