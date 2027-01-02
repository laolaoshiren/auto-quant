/**
 * 动量狙击（v2.0）全市场 Top-60 两段式三周期 A+ 雷达（`packages/server/src/sniper/radar.ts`）
 *
 * 忠实移植自实盘验证的 V2 双段式低权重雷达逻辑：
 *   - 仅扫描 USDT 永续合约中 24h 成交额 ≥ $80M 的前 60 大流动性标的，永久排除纸薄操纵币与稳定币/非加密资产；
 *   - Stage 1（1H 初筛，6 标的/批 + 150ms 温柔节流，零突发权重）：
 *     1H EMA9/EMA21 顺势排列 + 12 根 K 线方向效率 ≥ 0.48 + 1H ATR% ∈ [1.25%, 4.80%]
 *     + 1H RSI 未极端过热（多 ≤ 72 / 空 ≥ 28）+ 非拥挤资金费（空 ≥ -0.05% / 多 ≤ +0.08%）；
 *   - Stage 2（仅对 Stage 1 存活者拉 4H + 15m）：
 *     严格 4H = 1H = 15m 三周期同向 + 15m 效率 ≥ 0 + 当根 15m K 线朝趋势方向转绿/转红
 *     + 距 15m EMA9 ≤ 1.0%（绝不追高）+ 15m RSI ≤ 74 / ≥ 26；
 *   - 进程级按交易所共享 150 秒缓存 + 单飞去重：同机多台动量狙击机器人共享同一份雷达结果，零额外限流风险。
 */

import {
  isNonCryptoAsset,
  isStableBaseAsset,
  normalizeSymbol,
  type Kline,
  type MomentumSniperProfileSpec,
  type PositionSide,
} from '@aq/shared';
import type { BinancePremiumIndex, BinanceTicker24h } from '../binance/types.js';
import type { MarketPort } from '../market/port.js';

/** V2 实盘教训沉淀的永久纸薄/异常操纵黑名单。 */
export const SNIPER_EXCLUDED_SYMBOLS: ReadonlySet<string> = new Set([
  'RIVERUSDT',
  'VVVUSDT',
  'INITUSDT',
  'BTWUSDT',
]);

export type SniperBias = 'B' | 'S' | 'M';

export interface SniperStage1Hit {
  symbol: string;
  bias1h: 'B' | 'S';
  dirSign: 1 | -1;
  eff1h: number;
  atr1hPct: number;
  rsi1h: number;
  fundingPct: number;
  markPrice: number;
  indexPrice: number;
  basisPct: number | null;
  vol24hM: number;
  chg24hPct: number;
  k1h: Kline[];
}

export interface SniperRadarHit {
  symbol: string;
  side: PositionSide;
  dir: 'BBB' | 'SSS';
  chg24hPct: number;
  vol24hM: number;
  lastPrice: number;
  markPrice: number;
  indexPrice: number;
  basisPct: number | null;
  eff1h: number;
  eff15m: number;
  atr1hPct: number;
  rsi1h: number;
  rsi15m: number;
  distEma9Pct: number;
  fundingPct: number;
  score: number;
  k4h: Kline[];
  k1h: Kline[];
  k15m: Kline[];
}

export interface SniperBtcContext {
  price: number;
  chg15mPct: number;
  chg1hPct: number;
  bias4h: SniperBias;
  bias1h: SniperBias;
  bias15m: SniperBias;
  btc15mGreen: boolean;
  btc1hGreen: boolean;
  tapeAlert: 'none' | 'dump_guard' | 'squeeze_guard';
  /** 可选：BTC 4H 12 根 K 线方向效率（`[-1, 1]`），绝对值 `< 0.25` 表示低效震荡死水盘。 */
  eff4h?: number;
  /** 可选：BTC 1H ATR%（用于格局识别与极端波动告警）。 */
  atr1hPct?: number;
}

export interface SniperRadarFeatureOptions {
  /** H1 消融开关：效率路径分母使用实体 `|C-O|`（默认）或全振幅 `H-L`（抗上下插针虚高）。 */
  efficiencyMode?: 'body' | 'full_range';
  /** H1 消融开关：近 6 根已收盘 1H K 线的平均实体/全振幅占比下限（默认 0 关闭）。 */
  minBodyToRange1h?: number;
  /** H1 消融开关：15m 确认要求前 1 根已收盘 K 线同样顺势（防未收盘 15m 开头闪烁，默认 false）。 */
  require15mClosedConfirm?: boolean;
  /** H1 消融开关：当根 15m 实体占全振幅比例下限（默认 0 关闭）。 */
  min15mBarBodyRatio?: number;
}

export interface SniperMarketRegimeSnapshot {
  btcPrice: number;
  btcBias4h: SniperBias;
  btcBias1h: SniperBias;
  btcBias15m: SniperBias;
  btcEff4h: number;
  btcFullRangeEff4h: number;
  btcAtr1hPct: number;
  regime: 'trend' | 'chop' | 'crash_vol';
  top60Breadth: {
    sampleCount: number;
    up24hCount: number;
    down24hCount: number;
    pctPositive24h: number;
    medianChg24hPct: number;
    aboveEma21Count?: number;
    aboveEma21Sample?: number;
    pctAboveEma21?: number | null;
  };
}

export interface SniperRadarScanResult {
  scannedAtMs: number;
  universeCount: number;
  stage1Count: number;
  hits: SniperRadarHit[];
  btcContext: SniperBtcContext | null;
  fromCache: boolean;
}

export interface SniperRadarThresholds {
  minVol24hM: number;
  minEff1h: number;
  minAtr1hPct: number;
  maxAtr1hPct: number;
  maxDistEma9Pct: number;
}

export function radarThresholdsFromProfile(
  profile: Pick<
    MomentumSniperProfileSpec,
    'minVol24hM' | 'minEff1h' | 'minAtr1hPct' | 'maxAtr1hPct' | 'maxDistEma9Pct'
  >,
): SniperRadarThresholds {
  return {
    minVol24hM: profile.minVol24hM,
    minEff1h: profile.minEff1h,
    minAtr1hPct: profile.minAtr1hPct,
    maxAtr1hPct: profile.maxAtr1hPct,
    maxDistEma9Pct: profile.maxDistEma9Pct,
  };
}

/* -------------------------------------------------------------------------- */
/*  Pure Indicator Math (1:1 Parity with V2 Radar)                             */
/* -------------------------------------------------------------------------- */

export function sniperEma(values: readonly number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    e = values[i]! * k + e * (1 - k);
  }
  return e;
}

export function sniperAtrPct(klines: readonly Kline[], period = 14): number {
  if (klines.length <= period) return 0;
  let sum = 0;
  for (let i = klines.length - period; i < klines.length; i += 1) {
    const cur = klines[i]!;
    const prevClose = klines[i - 1]!.close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    sum += tr;
  }
  const lastClose = klines[klines.length - 1]!.close;
  if (!(lastClose > 0)) return 0;
  return (sum / period / lastClose) * 100;
}

export function sniperEfficiency(klines: readonly Kline[], lookback = 12): number {
  const len = klines.length;
  if (len < 2) return 0;
  const start = len > lookback ? len - lookback : 0;
  const net = klines[len - 1]!.close - klines[start]!.open;
  let path = 0;
  for (let i = start; i < len; i += 1) {
    const bar = klines[i]!;
    path += Math.abs(bar.close - bar.open);
  }
  return path > 0 ? net / path : 0;
}

/** 抗插针全振幅方向效率（`net / sum(high - low)`）：长上下影剧烈拉锯币无法借小实体虚高通过。 */
export function sniperFullRangeEfficiency(klines: readonly Kline[], lookback = 12): number {
  const len = klines.length;
  if (len < 2) return 0;
  const start = len > lookback ? len - lookback : 0;
  const net = klines[len - 1]!.close - klines[start]!.open;
  let path = 0;
  for (let i = start; i < len; i += 1) {
    const bar = klines[i]!;
    path += Math.max(0, bar.high - bar.low);
  }
  return path > 0 ? net / path : 0;
}

/** 计算最近 N 根已收盘 K 线的平均实体/全振幅占比（`[0, 1]`），衡量价格推进的干净程度。 */
export function sniperBodyToRangeRatio(klines: readonly Kline[], lookbackClosed = 6): number {
  if (klines.length < 2) return 0;
  const end = klines.length - 1; // 排除最后一根未收盘 K 线
  const start = Math.max(0, end - lookbackClosed);
  let sum = 0;
  let count = 0;
  for (let i = start; i < end; i += 1) {
    const k = klines[i]!;
    const range = k.high - k.low;
    if (!(range > 0)) continue;
    sum += Math.abs(k.close - k.open) / range;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

/** 纯函数计算全市场格局与 Top-60 宽度快照（供 AI `get_market_regime` 工具与离线回测共用）。 */
export function computeSniperMarketRegime(input: {
  btc4h: readonly Kline[];
  btc1h: readonly Kline[];
  btc15m: readonly Kline[];
  tickers24h?: readonly Pick<BinanceTicker24h, 'symbol' | 'quoteVolume' | 'priceChangePercent'>[];
  aboveEma21Stats?: { above: number; total: number } | null;
}): SniperMarketRegimeSnapshot {
  const { btc4h, btc1h, btc15m, tickers24h = [], aboveEma21Stats } = input;
  const btcPrice =
    btc15m.length > 0
      ? btc15m[btc15m.length - 1]!.close
      : btc1h.length > 0
        ? btc1h[btc1h.length - 1]!.close
        : 0;
  const btcBias4h = btc4h.length >= 22 ? sniperBias(btc4h) : 'M';
  const btcBias1h = btc1h.length >= 22 ? sniperBias(btc1h) : 'M';
  const btcBias15m = btc15m.length >= 22 ? sniperBias(btc15m) : 'M';
  const btcEff4h = btc4h.length >= 4 ? Number(sniperEfficiency(btc4h, 12).toFixed(3)) : 0;
  const btcFullRangeEff4h =
    btc4h.length >= 4 ? Number(sniperFullRangeEfficiency(btc4h, 12).toFixed(3)) : 0;
  const btcAtr1hPct = btc1h.length >= 15 ? Number(sniperAtrPct(btc1h, 14).toFixed(2)) : 0;

  let btcChg24hPct = 0;
  if (btc1h.length >= 25) {
    const ref = btc1h[btc1h.length - 25]!.close;
    if (ref > 0 && btcPrice > 0) btcChg24hPct = ((btcPrice - ref) / ref) * 100;
  }

  let regime: SniperMarketRegimeSnapshot['regime'] = 'chop';
  if (btcAtr1hPct >= 1.25 || Math.abs(btcChg24hPct) >= 4.0) {
    regime = 'crash_vol';
  } else if (btcBias4h !== 'M' && Math.abs(btcEff4h) >= 0.30) {
    regime = 'trend';
  }

  const eligibleTickers = [...tickers24h]
    .filter((t) => {
      const sym = normalizeSymbol(t.symbol);
      return Boolean(sym && sym.endsWith('USDT') && !isStableBaseAsset(sym) && !isNonCryptoAsset(sym));
    })
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume))
    .slice(0, 60);

  const chgs: number[] = [];
  let up24hCount = 0;
  let down24hCount = 0;
  for (const t of eligibleTickers) {
    const c = Number(t.priceChangePercent);
    if (!Number.isFinite(c)) continue;
    chgs.push(c);
    if (c > 0) up24hCount += 1;
    else if (c < 0) down24hCount += 1;
  }
  chgs.sort((a, b) => a - b);
  const medianChg24hPct =
    chgs.length === 0
      ? 0
      : chgs.length % 2 === 1
        ? chgs[Math.floor(chgs.length / 2)]!
        : (chgs[chgs.length / 2 - 1]! + chgs[chgs.length / 2]!) / 2;

  return {
    btcPrice,
    btcBias4h,
    btcBias1h,
    btcBias15m,
    btcEff4h,
    btcFullRangeEff4h,
    btcAtr1hPct,
    regime,
    top60Breadth: {
      sampleCount: chgs.length,
      up24hCount,
      down24hCount,
      pctPositive24h: chgs.length > 0 ? Number(((up24hCount / chgs.length) * 100).toFixed(1)) : 50,
      medianChg24hPct: Number(medianChg24hPct.toFixed(2)),
      ...(aboveEma21Stats && aboveEma21Stats.total > 0
        ? {
            aboveEma21Count: aboveEma21Stats.above,
            aboveEma21Sample: aboveEma21Stats.total,
            pctAboveEma21: Number(((aboveEma21Stats.above / aboveEma21Stats.total) * 100).toFixed(1)),
          }
        : { pctAboveEma21: null }),
    },
  };
}

export function sniperRsi(closes: readonly number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i += 1) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

/** 零分配索引循环：直接从 `Kline[]` 尾部计算 EMA，与 `sniperEma(klines.map(k => k.close).slice(-tailLen), period)` 逐位等价。 */
function klineCloseEmaTail(klines: readonly Kline[], tailLen: number, period: number): number {
  const len = klines.length;
  if (len === 0) return 0;
  const start = len > tailLen ? len - tailLen : 0;
  const k = 2 / (period + 1);
  const oneMinusK = 1 - k;
  let e = klines[start]!.close;
  for (let i = start + 1; i < len; i += 1) {
    e = klines[i]!.close * k + e * oneMinusK;
  }
  return e;
}

/** 零分配索引循环：直接从 `Kline[]` 计算 RSI，与 `sniperRsi(klines.map(k => k.close), period)` 逐位等价。 */
function klineCloseRsi(klines: readonly Kline[], period = 14): number {
  const len = klines.length;
  if (len <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = len - period; i < len; i += 1) {
    const d = klines[i]!.close - klines[i - 1]!.close;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

export function sniperBias(klines: readonly Kline[]): SniperBias {
  if (klines.length < 22) return 'M';
  const e9 = klineCloseEmaTail(klines, 40, 9);
  const e21 = klineCloseEmaTail(klines, 60, 21);
  const last = klines[klines.length - 1]!.close;
  if (last > e9 && e9 > e21) return 'B';
  if (last < e9 && e9 < e21) return 'S';
  return 'M';
}

/* -------------------------------------------------------------------------- */
/*  Pure Stage 1 & Stage 2 Evaluators (Shared by Live Radar & Offline Backtest)*/
/* -------------------------------------------------------------------------- */

export function evaluateSniperStage1(input: {
  symbol: string;
  k1h: Kline[];
  fundingRateDecimal: number;
  markPrice: number;
  indexPrice: number;
  vol24hM: number;
  chg24hPct: number;
  thresholds: SniperRadarThresholds;
  options?: SniperRadarFeatureOptions;
}): SniperStage1Hit | null {
  const {
    symbol,
    k1h,
    fundingRateDecimal,
    markPrice,
    indexPrice,
    vol24hM,
    chg24hPct,
    thresholds,
    options,
  } = input;
  if (k1h.length < 25) return null;
  if (vol24hM < thresholds.minVol24hM) return null;

  const b1 = sniperBias(k1h);
  if (b1 === 'M') return null;

  const dirSign: 1 | -1 = b1 === 'B' ? 1 : -1;
  const eff1h =
    options?.efficiencyMode === 'full_range'
      ? sniperFullRangeEfficiency(k1h, 12)
      : sniperEfficiency(k1h, 12);
  const atr1hPct = sniperAtrPct(k1h, 14);
  if (dirSign * eff1h < thresholds.minEff1h) return null;
  if (atr1hPct < thresholds.minAtr1hPct || atr1hPct > thresholds.maxAtr1hPct) return null;
  if (options?.minBodyToRange1h && options.minBodyToRange1h > 0) {
    if (sniperBodyToRangeRatio(k1h, 6) < options.minBodyToRange1h) return null;
  }

  const rsi1h = klineCloseRsi(k1h, 14);
  if (b1 === 'B' && rsi1h > 72) return null;
  if (b1 === 'S' && rsi1h < 28) return null;

  const fundingPct = Number.isFinite(fundingRateDecimal) ? fundingRateDecimal * 100 : 0;
  if (b1 === 'S' && fundingPct < -0.05) return null;
  if (b1 === 'B' && fundingPct > 0.08) return null;

  const basisPct =
    Number.isFinite(markPrice) &&
    Number.isFinite(indexPrice) &&
    markPrice > 0 &&
    indexPrice > 0
      ? ((markPrice - indexPrice) / indexPrice) * 100
      : null;

  return {
    symbol,
    bias1h: b1,
    dirSign,
    eff1h,
    atr1hPct,
    rsi1h,
    fundingPct,
    markPrice,
    indexPrice,
    basisPct,
    vol24hM,
    chg24hPct,
    k1h,
  };
}

export function evaluateSniperStage2(input: {
  stage1: SniperStage1Hit;
  k4h: Kline[];
  k15m: Kline[];
  thresholds: SniperRadarThresholds;
  options?: SniperRadarFeatureOptions;
}): SniperRadarHit | null {
  const { stage1, k4h, k15m, thresholds, options } = input;
  if (k4h.length < 25 || k15m.length < 25) return null;

  const b4 = sniperBias(k4h);
  if (b4 !== stage1.bias1h) return null;

  const cur15 = k15m[k15m.length - 1]!;
  const prev15 = k15m[k15m.length - 2]!;
  const lastPrice = cur15.close;
  const e9_15 = klineCloseEmaTail(k15m, 40, 9);
  const e21_15 = klineCloseEmaTail(k15m, 60, 21);
  const b15: SniperBias =
    lastPrice > e9_15 && e9_15 > e21_15 ? 'B' : lastPrice < e9_15 && e9_15 < e21_15 ? 'S' : 'M';
  if (b15 !== stage1.bias1h) return null;

  const { dirSign } = stage1;
  const eff15m =
    options?.efficiencyMode === 'full_range'
      ? sniperFullRangeEfficiency(k15m, 12)
      : sniperEfficiency(k15m, 12);
  if (dirSign * eff15m < 0) return null;

  if (!(lastPrice > 0) || !(e9_15 > 0)) return null;

  // 当根 15m 必须朝顺势方向转色且站上/跌破前一根收盘，绝不接飞刀
  if (dirSign * (lastPrice - cur15.open) <= 0 || dirSign * (lastPrice - prev15.close) <= 0) {
    return null;
  }
  if (options?.require15mClosedConfirm) {
    if (dirSign * (prev15.close - prev15.open) <= 0) return null;
  }
  if (options?.min15mBarBodyRatio && options.min15mBarBodyRatio > 0) {
    const curRange = cur15.high - cur15.low;
    if (curRange > 0 && Math.abs(cur15.close - cur15.open) / curRange < options.min15mBarBodyRatio) {
      return null;
    }
  }

  const distEma9Pct = ((lastPrice - e9_15) / e9_15) * 100;
  if (Math.abs(distEma9Pct) > thresholds.maxDistEma9Pct) return null;

  const rsi15m = klineCloseRsi(k15m, 14);
  if (b4 === 'B' && rsi15m > 74) return null;
  if (b4 === 'S' && rsi15m < 26) return null;

  const score =
    dirSign * stage1.eff1h * 30 +
    dirSign * eff15m * 12 +
    Math.min(stage1.atr1hPct, 3.5) * 6 +
    (b4 === 'B' && stage1.fundingPct < 0 ? Math.min(Math.abs(stage1.fundingPct) * 400, 15) : 0) +
    (b4 === 'S' && stage1.fundingPct > 0 ? Math.min(stage1.fundingPct * 400, 10) : 0);

  return {
    symbol: stage1.symbol,
    side: b4 === 'B' ? 'long' : 'short',
    dir: b4 === 'B' ? 'BBB' : 'SSS',
    chg24hPct: Number(stage1.chg24hPct.toFixed(1)),
    vol24hM: Math.round(stage1.vol24hM),
    lastPrice,
    markPrice: stage1.markPrice > 0 ? stage1.markPrice : lastPrice,
    indexPrice: stage1.indexPrice > 0 ? stage1.indexPrice : lastPrice,
    basisPct: stage1.basisPct !== null ? Number(stage1.basisPct.toFixed(4)) : null,
    eff1h: Number(stage1.eff1h.toFixed(2)),
    eff15m: Number(eff15m.toFixed(2)),
    atr1hPct: Number(stage1.atr1hPct.toFixed(2)),
    rsi1h: Math.round(stage1.rsi1h),
    rsi15m: Math.round(rsi15m),
    distEma9Pct: Number(distEma9Pct.toFixed(2)),
    fundingPct: Number(stage1.fundingPct.toFixed(4)),
    score: Number(score.toFixed(1)),
    k4h,
    k1h: stage1.k1h,
    k15m,
  };
}

export function buildSniperBtcContext(
  k1h: readonly Kline[],
  k15m: readonly Kline[],
  k4h?: readonly Kline[],
): SniperBtcContext | null {
  if (k1h.length < 22 || k15m.length < 22) return null;
  const cur15 = k15m[k15m.length - 1]!;
  const cur1h = k1h[k1h.length - 1]!;
  if (!(cur15.open > 0) || !(cur1h.open > 0) || !(cur15.close > 0)) return null;

  const chg15mPct = ((cur15.close - cur15.open) / cur15.open) * 100;
  const chg1hPct = ((cur1h.close - cur1h.open) / cur1h.open) * 100;
  const btc15mGreen = cur15.close >= cur15.open;
  const btc1hGreen = cur1h.close >= cur1h.open;

  let tapeAlert: SniperBtcContext['tapeAlert'] = 'none';
  if (chg15mPct <= -0.35 || (!btc15mGreen && !btc1hGreen && chg15mPct <= -0.20)) {
    tapeAlert = 'dump_guard';
  } else if (chg15mPct >= 0.35 || (btc15mGreen && btc1hGreen && chg15mPct >= 0.20)) {
    tapeAlert = 'squeeze_guard';
  }

  const eff4h = k4h && k4h.length >= 4 ? Number(sniperEfficiency(k4h, 12).toFixed(3)) : undefined;
  const atr1hPct = k1h.length >= 15 ? Number(sniperAtrPct(k1h, 14).toFixed(2)) : undefined;

  return {
    price: cur15.close,
    chg15mPct: Number(chg15mPct.toFixed(3)),
    chg1hPct: Number(chg1hPct.toFixed(3)),
    bias4h: k4h && k4h.length >= 22 ? sniperBias(k4h) : 'M',
    bias1h: sniperBias(k1h),
    bias15m: sniperBias(k15m),
    btc15mGreen,
    btc1hGreen,
    tapeAlert,
    ...(eff4h !== undefined ? { eff4h } : {}),
    ...(atr1hPct !== undefined ? { atr1hPct } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/*  Process-Shared Cross-Trader Radar Cache (Zero Extra REST Burst)            */
/* -------------------------------------------------------------------------- */

const SHARED_RADAR_TTL_MS = 150_000;
/**
 * 无锁滑动并发池宽度（取消旧版 `BATCH_SIZE=6` 波次栅栏与 `150ms` 人为 sleep 拐杖）：
 * 60 个标的 × 1 权重 = 60/2400（仅占币安 1m 限流额度的 2.5%），并发 12 在实测 RTT 78ms 下
 * 逼近网络物理下界（~0.7s 完成全市场初筛，且任一 worker 遇到 418/429 立即全池熔断）。
 */
const RADAR_STAGE1_CONCURRENCY = 12;
const RADAR_STAGE2_CONCURRENCY = 8;

async function runConcurrentPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R | null>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = [];
  let nextIdx = 0;
  let rateLimitErr: unknown = null;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  const runWorker = async (): Promise<void> => {
    while (rateLimitErr === null) {
      const idx = nextIdx;
      if (idx >= items.length) return;
      nextIdx = idx + 1;
      try {
        const res = await worker(items[idx]!);
        if (res !== null) results.push(res);
      } catch (err) {
        if (isRateLimitError(err)) {
          rateLimitErr = err;
          return;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (rateLimitErr !== null) throw rateLimitErr;
  return results;
}

interface CachedRadarEntry {
  result: SniperRadarScanResult;
  expiresAtMs: number;
}

const sharedRadarCache = new Map<string, CachedRadarEntry>();
const sharedRadarInFlight = new Map<string, Promise<SniperRadarScanResult>>();

export function clearSniperRadarCacheForTest(): void {
  sharedRadarCache.clear();
  sharedRadarInFlight.clear();
}

function isEligibleSniperSymbol(
  symbol: string,
  allowedSymbols?: ReadonlySet<string>,
): boolean {
  const norm = normalizeSymbol(symbol);
  if (!norm || !norm.endsWith('USDT')) return false;
  if (SNIPER_EXCLUDED_SYMBOLS.has(norm)) return false;
  if (isStableBaseAsset(norm) || isNonCryptoAsset(norm)) return false;
  if (allowedSymbols && allowedSymbols.size > 0 && !allowedSymbols.has(norm)) return false;
  return true;
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(418|429|-1003)\b/.test(msg);
}

/**
 * 执行一次全市场 Top-60 两段式 A+ 雷达扫描（带 150s 进程共享缓存与单飞去重）。
 * 调用方传入自身的 `excludeSymbols`（如当前持仓/冷却币）在共享结果上做过滤，
 * 确保多台动量狙击机器人共用同一轮扫描结果且互不干扰。
 */
export async function scanSniperRadarShared(input: {
  exchangeKey: string;
  market: MarketPort;
  thresholds: SniperRadarThresholds;
  allowedPerpetualSymbols?: ReadonlySet<string>;
  excludeSymbols?: ReadonlySet<string>;
  nowMs?: number;
  bypassCache?: boolean;
}): Promise<SniperRadarScanResult> {
  const nowMs = input.nowMs ?? Date.now();
  const useCache = !input.bypassCache && !process.env.NODE_TEST_CONTEXT;
  const cacheKey = [
    input.exchangeKey || 'binance',
    input.thresholds.minVol24hM,
    input.thresholds.minEff1h,
    input.thresholds.minAtr1hPct,
    input.thresholds.maxAtr1hPct,
    input.thresholds.maxDistEma9Pct,
  ].join(':');

  const filterForCaller = (base: SniperRadarScanResult, fromCache: boolean): SniperRadarScanResult => {
    const excl = input.excludeSymbols;
    const hits =
      excl && excl.size > 0 ? base.hits.filter((h) => !excl.has(h.symbol)) : [...base.hits];
    return {
      ...base,
      hits,
      fromCache,
    };
  };

  if (useCache) {
    const cached = sharedRadarCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return filterForCaller(cached.result, true);
    }
    const inflight = sharedRadarInFlight.get(cacheKey);
    if (inflight) {
      const shared = await inflight;
      return filterForCaller(shared, true);
    }
  }

  const work = (async (): Promise<SniperRadarScanResult> => {
    const [tickers, prems, btc4h, btc1h, btc15m] = await Promise.all([
      input.market.ticker24h(),
      input.market.premiumIndex(),
      input.market.klines('BTCUSDT', '4h', 65).catch(() => [] as Kline[]),
      input.market.klines('BTCUSDT', '1h', 65).catch(() => [] as Kline[]),
      input.market.klines('BTCUSDT', '15m', 65).catch(() => [] as Kline[]),
    ]);

    const premMap = new Map<string, BinancePremiumIndex>();
    for (const p of prems) {
      const sym = normalizeSymbol(p.symbol);
      if (sym) premMap.set(sym, p);
    }

    const candidates: BinanceTicker24h[] = tickers
      .filter((t) => {
        const sym = normalizeSymbol(t.symbol);
        if (!isEligibleSniperSymbol(sym, input.allowedPerpetualSymbols)) return false;
        const volM = Number(t.quoteVolume) / 1_000_000;
        return Number.isFinite(volM) && volM >= input.thresholds.minVol24hM;
      })
      .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume))
      .slice(0, 60);

    // Stage 1: 1H 初筛（无锁滑动并发池，零波次空等与 sleep 拐杖，418/429 即刻全池中止）
    const stage1 = await runConcurrentPool(
      candidates,
      RADAR_STAGE1_CONCURRENCY,
      async (ticker): Promise<SniperStage1Hit | null> => {
        const sym = normalizeSymbol(ticker.symbol);
        const k1h = await input.market.klines(sym, '1h', 65);
        const prem = premMap.get(sym);
        return evaluateSniperStage1({
          symbol: sym,
          k1h,
          fundingRateDecimal: prem ? Number(prem.lastFundingRate) : 0,
          markPrice: prem ? Number(prem.markPrice) : Number(ticker.lastPrice),
          indexPrice: prem ? Number(prem.indexPrice) : Number(ticker.lastPrice),
          vol24hM: Number(ticker.quoteVolume) / 1_000_000,
          chg24hPct: Number(ticker.priceChangePercent),
          thresholds: input.thresholds,
        });
      },
    );

    // Stage 2: 仅对 Stage 1 存活者并发拉取 4H & 15m 校验三周期严格同向
    const hits = await runConcurrentPool(
      stage1,
      RADAR_STAGE2_CONCURRENCY,
      async (s1): Promise<SniperRadarHit | null> => {
        const [k4h, k15m] = await Promise.all([
          input.market.klines(s1.symbol, '4h', 65),
          input.market.klines(s1.symbol, '15m', 65),
        ]);
        return evaluateSniperStage2({
          stage1: s1,
          k4h,
          k15m,
          thresholds: input.thresholds,
        });
      },
    );

    hits.sort((a, b) => b.score - a.score);

    const result: SniperRadarScanResult = {
      scannedAtMs: nowMs,
      universeCount: candidates.length,
      stage1Count: stage1.length,
      hits,
      btcContext: buildSniperBtcContext(btc1h, btc15m, btc4h),
      fromCache: false,
    };

    if (useCache) {
      sharedRadarCache.set(cacheKey, {
        result,
        expiresAtMs: nowMs + SHARED_RADAR_TTL_MS,
      });
    }
    return result;
  })();

  if (useCache) {
    sharedRadarInFlight.set(cacheKey, work);
  }
  try {
    const res = await work;
    return filterForCaller(res, false);
  } finally {
    if (useCache) {
      sharedRadarInFlight.delete(cacheKey);
    }
  }
}
