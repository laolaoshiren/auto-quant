/**
 * Pure deterministic math calculators for `ai_native` mode.
 *
 * Design invariants:
 *  - ZERO I/O, ZERO network/DB access, ZERO randomness, ZERO caller-input mutation.
 *  - ZERO AI mental math: market scanning, rolling correlation/beta, multi-timeframe
 *    indicator summaries, tick/step-aligned trade sizing & fee-adjusted RR, and
 *    BTC shock portfolio stress testing are all computed here deterministically.
 *  - 1:1 RiskEngine alignment: liquidation distance (Step 6c), round-trip fee
 *    coverage (Step 6b), tick/step rounding, and strict stop/target side snapping
 *    mirror `packages/server/src/risk/engine.ts` and `packages/server/src/binance/symbols.ts`
 *    so plans approved here do not drift at execution time.
 */

import {
  isNonCryptoAsset,
  isStableBaseAsset,
  normalizeSymbol,
  type Kline,
} from '@aq/shared';

import {
  roundDownToStep,
  roundPrice,
  roundToStep,
  stepDecimals,
} from '../binance/symbols.js';
import { atr, ema, last, rsi, sma } from '../market/indicators.js';
import {
  filterRadarUniverse,
  type Ai500Archetype,
  type RadarUniverseRow,
} from '../radar/ai500.js';

/* -------------------------------------------------------------------------- */
/*  Shared constants & numeric helpers                                         */
/* -------------------------------------------------------------------------- */

/** Default 24h turnover floor (USDT) for `ai_native` universe scans. */
export const DEFAULT_MIN_VOL_24H_USD = 3_000_000;

/** Near-delisting exclusion window (7 days), matching `managed/cycle.ts`. */
export const DELISTING_EXCLUDE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimum aligned return pairs required for correlation/beta estimation. */
export const MIN_CORRELATION_SAMPLES = 10;

/** Variance floor filtering out flat series and IEEE-754 rounding dust. */
const VARIANCE_EPSILON = 1e-18;

/**
 * Conservative isolated maintenance-margin buffer (%) used by `RiskEngine` Step 6c:
 * `liqDistPct = 100 / leverage - 0.5`.
 */
export const RISK_ENGINE_ISOLATED_MMR_PCT = 0.5;

/** Default BTC shock percentages for `simulatePortfolioStress`. */
export const DEFAULT_PORTFOLIO_SHOCKS_PCT: readonly number[] = [-8, -5, -3, 3, 5, 8];

/** Default high-correlation threshold for pairwise portfolio alerts. */
export const DEFAULT_HIGH_CORRELATION_THRESHOLD = 0.7;

const FLOAT_TOLERANCE = 1e-9;

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return Math.max(lo, Math.min(hi, value));
}

function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON * Math.sign(value)) * factor) / factor;
  return normalizeZero(Number.isFinite(rounded) ? rounded : 0);
}

function round1(value: number): number {
  return roundTo(value, 1);
}

function round2(value: number): number {
  return roundTo(value, 2);
}

function round3(value: number): number {
  return roundTo(value, 3);
}

function round4(value: number): number {
  return roundTo(value, 4);
}

function formatPriceLevel(value: number | null, priceDecimals?: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (
    priceDecimals !== undefined &&
    Number.isInteger(priceDecimals) &&
    priceDecimals >= 0 &&
    priceDecimals <= 20
  ) {
    return normalizeZero(Number(value.toFixed(priceDecimals)));
  }
  return normalizeZero(Number(value.toPrecision(8)));
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function computeRangePosPct(price: number, low: number, high: number): number | null {
  if (!isPositiveFinite(price) || !isFiniteNumber(low) || !isFiniteNumber(high)) return null;
  const span = high - low;
  if (!Number.isFinite(span) || span <= 0) return null;
  return round2(clamp(((price - low) / span) * 100, 0, 100));
}

/* -------------------------------------------------------------------------- */
/*  1. Market Universe Scanner                                                 */
/* -------------------------------------------------------------------------- */

export type MarketScanPreset =
  | 'momentum'
  | 'range_low'
  | 'range_high'
  | 'funding_extreme'
  | 'oi_surge'
  | 'rs_strong'
  | 'rs_weak'
  | 'top_volume'
  | 'custom';

export type MarketScanFundingSign = 'pos' | 'neg' | 'any';

export type MarketScanCustomSort =
  | 'volume'
  | 'change_desc'
  | 'change_asc'
  | 'abs_change'
  | 'funding_abs'
  | 'oi_change'
  | 'rs_desc'
  | 'rs_asc'
  | 'range_asc'
  | 'range_desc'
  | 'ai500_score';

export interface MarketScanRow extends Omit<RadarUniverseRow, 'fundingRate'> {
  /** Funding rate as decimal (e.g. `0.0001` = `0.01%`), matching `RadarUniverseRow`. */
  fundingRate?: number | null;
  /** Optional pre-scaled funding rate in percent (e.g. `0.01` = `0.01%`). Takes precedence over `fundingRate`. */
  fundingRatePct?: number | null;
  /** Optional 1h price change (%). */
  change1hPct?: number | null;
  /** Optional 4h price change (%). */
  change4hPct?: number | null;
  /** Optional open-interest change (%). */
  oiChangePct?: number | null;
  /** Optional 15m WS pulse tag. */
  pulseTag?: string | null;
  /** Optional AI500 composite score (0..100). */
  ai500Score?: number | null;
  /** Optional AI500 archetype label. */
  ai500Archetype?: Ai500Archetype | string | null;
  /** Scheduled delivery/delisting epoch ms (`0` or far-future placeholder for active perps). */
  deliveryDate?: number | null;
  /** Explicit delisting flag (e.g. from announcements or exchange status). */
  isDelisting?: boolean;
  /** Contract status (when provided, must equal `'TRADING'` case-insensitively). */
  status?: string | null;
  /** Optional explicit quote asset (when provided, must equal `'USDT'`). */
  quoteAsset?: string | null;
}

export interface MarketScanOptions {
  preset?: MarketScanPreset;
  /** Minimum 24h quote volume in USDT (default `3_000_000`). */
  minVol24hUsd?: number;
  minChangePct?: number;
  maxChangePct?: number;
  fundingSign?: MarketScanFundingSign;
  minOpenInterestUsd?: number;
  excludeSymbols?: Iterable<string>;
  /** Explicit near-delisting symbol set to exclude. */
  delistingSymbols?: Iterable<string>;
  /** Max items to return, clamped to `1..20` (default `12`). */
  limit?: number;
  /** Optional BTC 24h change (%) override; otherwise inferred from `BTCUSDT` in `rows`. */
  btcChange24hPct?: number | null;
  /** Reference epoch ms for `deliveryDate` delisting check (default `Date.now()`). */
  nowMs?: number;
  /** Override for near-delisting window in ms (default 7 days). */
  delistingWindowMs?: number;
  /** Sort criterion used when `preset === 'custom'` (default `'volume'`). */
  sortBy?: MarketScanCustomSort;
}

export interface MarketScanItem {
  symbol: string;
  price: number;
  change24hPct: number;
  change1hPct?: number;
  change4hPct?: number;
  rsVsBtc24hPct: number | null;
  quoteVolume24hUsd: number;
  openInterestUsd: number | null;
  oiChangePct?: number;
  fundingRatePct: number | null;
  rangePos24hPct: number | null;
  pulseTag?: string;
  ai500Score?: number;
  ai500Archetype?: Ai500Archetype | string;
}

export interface MarketScanResult {
  preset: MarketScanPreset;
  totalInput: number;
  eligibleCount: number;
  matchedCount: number;
  btcChange24hPct: number | null;
  items: MarketScanItem[];
}

function isUsdtPerpSymbol(normalizedSymbol: string, quoteAsset?: string | null): boolean {
  if (typeof quoteAsset === 'string' && quoteAsset.trim().length > 0) {
    if (quoteAsset.trim().toUpperCase() !== 'USDT') return false;
  }
  return normalizedSymbol.endsWith('USDT') && normalizedSymbol.length > 4;
}

function isDelistingCandidateRow(
  row: MarketScanRow,
  normalizedSymbol: string,
  delistingSet: ReadonlySet<string>,
  delistingCutoffMs: number,
): boolean {
  if (row.isDelisting === true) return true;
  if (delistingSet.has(normalizedSymbol)) return true;
  if (typeof row.status === 'string' && row.status.trim().length > 0) {
    if (row.status.trim().toUpperCase() !== 'TRADING') return true;
  }
  if (isPositiveFinite(row.deliveryDate) && row.deliveryDate < delistingCutoffMs) {
    return true;
  }
  return false;
}

function resolveFundingRatePct(row: MarketScanRow): number | null {
  if (isFiniteNumber(row.fundingRatePct)) {
    return round4(row.fundingRatePct);
  }
  if (isFiniteNumber(row.fundingRate)) {
    return round4(row.fundingRate * 100);
  }
  return null;
}

function momentumCompositeScore(item: MarketScanItem): number {
  const absChangePart = Math.min(Math.abs(item.change24hPct), 60) * 1.2;
  const volPart = Math.max(0, Math.log10(Math.max(item.quoteVolume24hUsd, 1)) - 6) * 8;
  const ai500Part = item.ai500Score !== undefined ? item.ai500Score * 0.45 : 0;
  return absChangePart + volPart + ai500Part;
}

function compareByVolumeThenSymbol(a: MarketScanItem, b: MarketScanItem): number {
  if (b.quoteVolume24hUsd !== a.quoteVolume24hUsd) {
    return b.quoteVolume24hUsd - a.quoteVolume24hUsd;
  }
  return a.symbol.localeCompare(b.symbol);
}

function sortCustomItems(items: MarketScanItem[], sortBy: MarketScanCustomSort): MarketScanItem[] {
  const copy = [...items];
  copy.sort((a, b) => {
    let cmp = 0;
    switch (sortBy) {
      case 'change_desc':
        cmp = b.change24hPct - a.change24hPct;
        break;
      case 'change_asc':
        cmp = a.change24hPct - b.change24hPct;
        break;
      case 'abs_change':
        cmp = Math.abs(b.change24hPct) - Math.abs(a.change24hPct);
        break;
      case 'funding_abs': {
        const fa = a.fundingRatePct !== null ? Math.abs(a.fundingRatePct) : -1;
        const fb = b.fundingRatePct !== null ? Math.abs(b.fundingRatePct) : -1;
        cmp = fb - fa;
        break;
      }
      case 'oi_change': {
        const oa = a.oiChangePct ?? Number.NEGATIVE_INFINITY;
        const ob = b.oiChangePct ?? Number.NEGATIVE_INFINITY;
        cmp = ob - oa;
        break;
      }
      case 'rs_desc':
        cmp = (b.rsVsBtc24hPct ?? b.change24hPct) - (a.rsVsBtc24hPct ?? a.change24hPct);
        break;
      case 'rs_asc':
        cmp = (a.rsVsBtc24hPct ?? a.change24hPct) - (b.rsVsBtc24hPct ?? b.change24hPct);
        break;
      case 'range_asc': {
        const ra = a.rangePos24hPct ?? Number.POSITIVE_INFINITY;
        const rb = b.rangePos24hPct ?? Number.POSITIVE_INFINITY;
        cmp = ra - rb;
        break;
      }
      case 'range_desc': {
        const ra = a.rangePos24hPct ?? Number.NEGATIVE_INFINITY;
        const rb = b.rangePos24hPct ?? Number.NEGATIVE_INFINITY;
        cmp = rb - ra;
        break;
      }
      case 'ai500_score': {
        const sa = a.ai500Score ?? Number.NEGATIVE_INFINITY;
        const sb = b.ai500Score ?? Number.NEGATIVE_INFINITY;
        cmp = sb - sa;
        break;
      }
      case 'volume':
      default:
        cmp = 0;
        break;
    }
    return cmp !== 0 ? cmp : compareByVolumeThenSymbol(a, b);
  });
  return copy;
}

/**
 * Scan and deterministically rank the USDT perpetual universe across 9 presets.
 *
 * Reuses `filterRadarUniverse` (`radar/ai500.ts`) and `normalizeSymbol` /
 * `isStableBaseAsset` / `isNonCryptoAsset` (`@aq/shared`), excluding non-USDT,
 * stablecoin bases, non-crypto TradFi assets, and near-delisting contracts.
 */
export function scanMarketUniverse(
  rows: readonly MarketScanRow[],
  options: MarketScanOptions = {},
): MarketScanResult {
  const preset: MarketScanPreset = options.preset ?? 'momentum';
  const minVol24hUsd = isFiniteNumber(options.minVol24hUsd)
    ? Math.max(0, options.minVol24hUsd)
    : DEFAULT_MIN_VOL_24H_USD;
  const rawLimit = isFiniteNumber(options.limit) ? Math.trunc(options.limit) : 12;
  const limit = Math.max(1, Math.min(20, rawLimit));
  const fundingSign: MarketScanFundingSign = options.fundingSign ?? 'any';
  const nowMs = isFiniteNumber(options.nowMs) ? options.nowMs : Date.now();
  const delistingWindowMs = isNonNegativeFinite(options.delistingWindowMs)
    ? options.delistingWindowMs
    : DELISTING_EXCLUDE_WINDOW_MS;
  const delistingCutoffMs = nowMs + delistingWindowMs;

  const excludeSet = new Set<string>();
  if (options.excludeSymbols) {
    for (const sym of options.excludeSymbols) {
      if (typeof sym === 'string' && sym.trim().length > 0) {
        excludeSet.add(normalizeSymbol(sym));
      }
    }
  }

  const delistingSet = new Set<string>();
  if (options.delistingSymbols) {
    for (const sym of options.delistingSymbols) {
      if (typeof sym === 'string' && sym.trim().length > 0) {
        delistingSet.add(normalizeSymbol(sym));
      }
    }
  }

  // Extract BTC 24h benchmark from unfiltered input so excluding BTCUSDT keeps RS accurate.
  let btcChange24hPct: number | null = isFiniteNumber(options.btcChange24hPct)
    ? round2(options.btcChange24hPct)
    : null;
  if (btcChange24hPct === null) {
    for (const row of rows) {
      if (typeof row.symbol !== 'string') continue;
      if (normalizeSymbol(row.symbol) === 'BTCUSDT' && isFiniteNumber(row.changePercent24h)) {
        btcChange24hPct = round2(row.changePercent24h);
        break;
      }
    }
  }

  // Normalize rows and drop non-USDT, delisting candidates, duplicates, and excluded symbols.
  const prefiltered: Array<RadarUniverseRow & { readonly __source: MarketScanRow }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.symbol !== 'string') continue;
    const sym = normalizeSymbol(row.symbol);
    if (!sym || seen.has(sym)) continue;
    if (!isUsdtPerpSymbol(sym, row.quoteAsset)) continue;
    if (isDelistingCandidateRow(row, sym, delistingSet, delistingCutoffMs)) continue;
    if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;
    if (excludeSet.has(sym)) continue;
    seen.add(sym);
    prefiltered.push({
      symbol: sym,
      price: row.price,
      quoteVolume24h: row.quoteVolume24h,
      changePercent24h: row.changePercent24h,
      high24h: row.high24h,
      low24h: row.low24h,
      fundingRate: isFiniteNumber(row.fundingRate) ? row.fundingRate : null,
      openInterestUsd: isNonNegativeFinite(row.openInterestUsd) ? row.openInterestUsd : null,
      __source: row,
    });
  }

  // Reuse AI500 base liquidity + asset-class filter (explicit minOpenInterestUsd is enforced below).
  const liquidRows = filterRadarUniverse(prefiltered, {
    minQuoteVolume24h: minVol24hUsd,
    minOpenInterestUsd: 0,
    excludeStablecoins: true,
    excludeNonCrypto: true,
  }) as Array<RadarUniverseRow & { readonly __source: MarketScanRow }>;

  const minChangePct = isFiniteNumber(options.minChangePct) ? options.minChangePct : null;
  const maxChangePct = isFiniteNumber(options.maxChangePct) ? options.maxChangePct : null;
  const minOiUsd =
    isFiniteNumber(options.minOpenInterestUsd) && options.minOpenInterestUsd > 0
      ? options.minOpenInterestUsd
      : null;

  const eligible: MarketScanItem[] = [];
  for (const wrapped of liquidRows) {
    const src = wrapped.__source;
    const change24hPct = round2(wrapped.changePercent24h);
    const fundingRatePct = resolveFundingRatePct(src);
    const openInterestUsd = isNonNegativeFinite(src.openInterestUsd)
      ? round2(src.openInterestUsd)
      : null;

    if (minChangePct !== null && wrapped.changePercent24h < minChangePct) continue;
    if (maxChangePct !== null && wrapped.changePercent24h > maxChangePct) continue;
    if (fundingSign === 'pos' && !(fundingRatePct !== null && fundingRatePct > 0)) continue;
    if (fundingSign === 'neg' && !(fundingRatePct !== null && fundingRatePct < 0)) continue;
    if (minOiUsd !== null && !(openInterestUsd !== null && src.openInterestUsd! >= minOiUsd)) {
      continue;
    }

    const item: MarketScanItem = {
      symbol: wrapped.symbol,
      price: normalizeZero(wrapped.price),
      change24hPct,
      rsVsBtc24hPct:
        btcChange24hPct !== null ? round2(wrapped.changePercent24h - btcChange24hPct) : null,
      quoteVolume24hUsd: round2(wrapped.quoteVolume24h),
      openInterestUsd,
      fundingRatePct,
      rangePos24hPct: computeRangePosPct(wrapped.price, wrapped.low24h, wrapped.high24h),
    };

    if (isFiniteNumber(src.change1hPct)) item.change1hPct = round2(src.change1hPct);
    if (isFiniteNumber(src.change4hPct)) item.change4hPct = round2(src.change4hPct);
    if (isFiniteNumber(src.oiChangePct)) item.oiChangePct = round2(src.oiChangePct);
    if (typeof src.pulseTag === 'string' && src.pulseTag.trim().length > 0) {
      item.pulseTag = src.pulseTag.trim();
    }
    if (isFiniteNumber(src.ai500Score)) {
      item.ai500Score = round1(clamp(src.ai500Score, 0, 100));
    }
    if (typeof src.ai500Archetype === 'string' && src.ai500Archetype.trim().length > 0) {
      item.ai500Archetype = src.ai500Archetype.trim();
    }

    eligible.push(item);
  }

  let matched: MarketScanItem[];
  switch (preset) {
    case 'range_low':
      matched = eligible
        .filter((it) => it.rangePos24hPct !== null && it.rangePos24hPct <= 25)
        .sort(
          (a, b) =>
            (a.rangePos24hPct ?? 100) - (b.rangePos24hPct ?? 100) ||
            compareByVolumeThenSymbol(a, b),
        );
      break;
    case 'range_high':
      matched = eligible
        .filter((it) => it.rangePos24hPct !== null && it.rangePos24hPct >= 75)
        .sort(
          (a, b) =>
            (b.rangePos24hPct ?? 0) - (a.rangePos24hPct ?? 0) ||
            compareByVolumeThenSymbol(a, b),
        );
      break;
    case 'funding_extreme':
      matched = eligible
        .filter((it) => it.fundingRatePct !== null)
        .sort(
          (a, b) =>
            Math.abs(b.fundingRatePct ?? 0) - Math.abs(a.fundingRatePct ?? 0) ||
            compareByVolumeThenSymbol(a, b),
        );
      break;
    case 'oi_surge':
      matched = eligible
        .filter((it) => it.oiChangePct !== undefined)
        .sort(
          (a, b) =>
            (b.oiChangePct ?? Number.NEGATIVE_INFINITY) -
              (a.oiChangePct ?? Number.NEGATIVE_INFINITY) ||
            compareByVolumeThenSymbol(a, b),
        );
      break;
    case 'rs_strong':
      matched = [...eligible].sort(
        (a, b) =>
          (b.rsVsBtc24hPct ?? b.change24hPct) - (a.rsVsBtc24hPct ?? a.change24hPct) ||
          compareByVolumeThenSymbol(a, b),
      );
      break;
    case 'rs_weak':
      matched = [...eligible].sort(
        (a, b) =>
          (a.rsVsBtc24hPct ?? a.change24hPct) - (b.rsVsBtc24hPct ?? b.change24hPct) ||
          compareByVolumeThenSymbol(a, b),
      );
      break;
    case 'top_volume':
      matched = [...eligible].sort(compareByVolumeThenSymbol);
      break;
    case 'custom':
      matched = sortCustomItems(eligible, options.sortBy ?? 'volume');
      break;
    case 'momentum':
    default:
      matched = [...eligible].sort(
        (a, b) =>
          momentumCompositeScore(b) - momentumCompositeScore(a) ||
          compareByVolumeThenSymbol(a, b),
      );
      break;
  }

  return {
    preset,
    totalInput: rows.length,
    eligibleCount: eligible.length,
    matchedCount: matched.length,
    btcChange24hPct,
    items: matched.slice(0, limit),
  };
}

/* -------------------------------------------------------------------------- */
/*  2. Rolling Correlation & Beta                                              */
/* -------------------------------------------------------------------------- */

export interface CorrelationBetaResult {
  correlation: number | null;
  beta: number | null;
  sampleCount: number;
}

function computeReturnPairStats(
  seriesA: readonly number[],
  seriesB: readonly number[],
  maxPairs?: number,
): CorrelationBetaResult {
  const alignedLen = Math.min(seriesA.length, seriesB.length);
  const take =
    maxPairs !== undefined && Number.isFinite(maxPairs)
      ? Math.min(alignedLen, Math.max(0, Math.floor(maxPairs)))
      : alignedLen;
  if (take <= 0) return { correlation: null, beta: null, sampleCount: 0 };

  const startA = seriesA.length - take;
  const startB = seriesB.length - take;

  const validA: number[] = [];
  const validB: number[] = [];
  for (let i = 0; i < take; i += 1) {
    const a = seriesA[startA + i];
    const b = seriesB[startB + i];
    if (isFiniteNumber(a) && isFiniteNumber(b)) {
      validA.push(a);
      validB.push(b);
    }
  }

  const sampleCount = validA.length;
  if (sampleCount < MIN_CORRELATION_SAMPLES) {
    return { correlation: null, beta: null, sampleCount };
  }

  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    sumA += validA[i]!;
    sumB += validB[i]!;
  }
  const meanA = sumA / sampleCount;
  const meanB = sumB / sampleCount;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const da = validA[i]! - meanA;
    const db = validB[i]! - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }

  if (!Number.isFinite(varB) || varB <= VARIANCE_EPSILON) {
    return { correlation: null, beta: null, sampleCount };
  }

  const beta = round3(cov / varB);
  if (!Number.isFinite(varA) || varA <= VARIANCE_EPSILON) {
    return { correlation: null, beta, sampleCount };
  }

  const denom = Math.sqrt(varA * varB);
  const correlation =
    Number.isFinite(denom) && denom > 0 ? round3(clamp(cov / denom, -1, 1)) : null;

  return { correlation, beta, sampleCount };
}

/**
 * Compute trailing rolling Pearson correlation `r` and simple-return Beta (`cov / var`)
 * of a symbol relative to BTC, aligned from the tail of both close-price arrays.
 *
 * Requires at least `10` valid simple-return pairs; otherwise returns `null` stats.
 */
export function computeRollingCorrelationAndBeta(
  symCloses: readonly number[],
  btcCloses: readonly number[],
  window = 36,
): CorrelationBetaResult {
  if (!isFiniteNumber(window) || window < 1) {
    return { correlation: null, beta: null, sampleCount: 0 };
  }
  const maxPairs = Math.floor(window);
  const alignedLen = Math.min(symCloses.length, btcCloses.length);
  const pairSpan = Math.min(maxPairs, Math.max(0, alignedLen - 1));
  if (pairSpan <= 0) {
    return { correlation: null, beta: null, sampleCount: 0 };
  }

  const symOffset = symCloses.length - alignedLen;
  const btcOffset = btcCloses.length - alignedLen;
  const startIdx = alignedLen - pairSpan;

  const symReturns: number[] = [];
  const btcReturns: number[] = [];
  for (let k = startIdx; k < alignedLen; k += 1) {
    const sPrev = symCloses[symOffset + k - 1];
    const sCurr = symCloses[symOffset + k];
    const bPrev = btcCloses[btcOffset + k - 1];
    const bCurr = btcCloses[btcOffset + k];
    if (
      isPositiveFinite(sPrev) &&
      isPositiveFinite(sCurr) &&
      isPositiveFinite(bPrev) &&
      isPositiveFinite(bCurr)
    ) {
      const sr = (sCurr - sPrev) / sPrev;
      const br = (bCurr - bPrev) / bPrev;
      if (Number.isFinite(sr) && Number.isFinite(br)) {
        symReturns.push(sr);
        btcReturns.push(br);
      }
    }
  }

  return computeReturnPairStats(symReturns, btcReturns);
}

/* -------------------------------------------------------------------------- */
/*  3. Multi-Timeframe Compact Indicator Summary                               */
/* -------------------------------------------------------------------------- */

export interface SymbolIndicatorsSummaryOptions {
  /** Bollinger band SMA/stddev window (default `20`). */
  bbPeriod?: number;
  /** Bollinger band stddev multiplier (default `2`). */
  bbStdDev?: number;
  /** Kaufman efficiency ratio lookback `k` (default `14`). */
  erLookback?: number;
  /** Prior-bars baseline length for `volRatio` (default `20`). */
  volLookback?: number;
  /** Trailing-bars window for `recentHigh`/`recentLow`/`rangePosPct` (default `20`). */
  rangeLookback?: number;
  /** Optional fixed decimal places for price-level outputs (preserves 8 sig figs when omitted). */
  priceDecimals?: number;
}

export interface TimeframeIndicatorSummary {
  barCount: number;
  close: number | null;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  distEma20Atr: number | null;
  rsi14: number | null;
  atr14: number | null;
  atrPct: number | null;
  bbUpper: number | null;
  bbMid: number | null;
  bbLower: number | null;
  bbWidthPct: number | null;
  bbPosPct: number | null;
  efficiencyRatio: number | null;
  volRatio: number | null;
  recentHigh: number | null;
  recentLow: number | null;
  rangePosPct: number | null;
}

function summarizeSingleTimeframe(
  klines: readonly Kline[],
  opts: Required<Omit<SymbolIndicatorsSummaryOptions, 'priceDecimals'>> & {
    priceDecimals?: number;
  },
): TimeframeIndicatorSummary {
  if (klines.length === 0) {
    return {
      barCount: 0,
      close: null,
      ema20: null,
      ema50: null,
      ema200: null,
      distEma20Atr: null,
      rsi14: null,
      atr14: null,
      atrPct: null,
      bbUpper: null,
      bbMid: null,
      bbLower: null,
      bbWidthPct: null,
      bbPosPct: null,
      efficiencyRatio: null,
      volRatio: null,
      recentHigh: null,
      recentLow: null,
      rangePosPct: null,
    };
  }

  const mutableKlines = [...klines];
  const closes = mutableKlines.map((k) => k.close);
  const rawClose = last(closes);
  const validClose = isPositiveFinite(rawClose) ? rawClose : null;

  const rawEma20 = last(ema(closes, 20));
  const rawEma50 = last(ema(closes, 50));
  const rawEma200 = last(ema(closes, 200));
  const rawRsi14 = last(rsi(closes, 14));
  const rawAtr14 = last(atr(mutableKlines, 14));

  const distEma20Atr =
    validClose !== null && rawEma20 !== null && rawAtr14 !== null && rawAtr14 > 0
      ? round3((validClose - rawEma20) / rawAtr14)
      : null;
  const atrPct =
    validClose !== null && rawAtr14 !== null && rawAtr14 >= 0
      ? round3((rawAtr14 / validClose) * 100)
      : null;

  // Bollinger Bands using population stddev aligned with trailing `sma(closes, bbPeriod)`.
  let rawBbMid: number | null = null;
  let rawBbUpper: number | null = null;
  let rawBbLower: number | null = null;
  let bbWidthPct: number | null = null;
  let bbPosPct: number | null = null;

  const smaSeries = sma(closes, opts.bbPeriod);
  let bbIdx = -1;
  for (let i = smaSeries.length - 1; i >= 0; i -= 1) {
    const val = smaSeries[i];
    if (val !== null && val !== undefined && Number.isFinite(val)) {
      bbIdx = i;
      rawBbMid = val;
      break;
    }
  }
  if (bbIdx >= opts.bbPeriod - 1 && rawBbMid !== null) {
    let winMin = Number.POSITIVE_INFINITY;
    let winMax = Number.NEGATIVE_INFINITY;
    let sqSum = 0;
    let validWindow = true;
    for (let i = bbIdx - opts.bbPeriod + 1; i <= bbIdx; i += 1) {
      const c = closes[i];
      if (!isFiniteNumber(c)) {
        validWindow = false;
        break;
      }
      if (c < winMin) winMin = c;
      if (c > winMax) winMax = c;
    }
    if (validWindow) {
      const isFlatWindow = winMax === winMin;
      if (isFlatWindow) {
        // Avoid rolling-sum IEEE-754 drift fabricating a phantom non-zero band on constant prices.
        rawBbMid = winMin;
        rawBbUpper = winMin;
        rawBbLower = winMin;
        bbWidthPct = winMin > 0 ? 0 : null;
        bbPosPct = null;
      } else {
        for (let i = bbIdx - opts.bbPeriod + 1; i <= bbIdx; i += 1) {
          const diff = closes[i]! - rawBbMid;
          sqSum += diff * diff;
        }
        const rawStd = Math.sqrt(sqSum / opts.bbPeriod);
        const std = rawStd <= Math.abs(rawBbMid) * 1e-12 ? 0 : rawStd;
        rawBbUpper = rawBbMid + opts.bbStdDev * std;
        rawBbLower = rawBbMid - opts.bbStdDev * std;
        if (rawBbMid > 0) {
          bbWidthPct = round3(((rawBbUpper - rawBbLower) / rawBbMid) * 100);
        }
        if (validClose !== null && std > 0 && rawBbUpper > rawBbLower) {
          bbPosPct = round2(
            clamp(((validClose - rawBbLower) / (rawBbUpper - rawBbLower)) * 100, 0, 100),
          );
        }
      }
    }
  }

  // Kaufman Efficiency Ratio: |close[n] - close[n - k]| / sum(|close[i] - close[i - 1]|).
  let efficiencyRatio: number | null = null;
  const validCloses = closes.filter((c) => isPositiveFinite(c));
  if (validCloses.length >= opts.erLookback + 1) {
    const n = validCloses.length - 1;
    const netMove = Math.abs(validCloses[n]! - validCloses[n - opts.erLookback]!);
    let pathSum = 0;
    for (let i = n - opts.erLookback + 1; i <= n; i += 1) {
      pathSum += Math.abs(validCloses[i]! - validCloses[i - 1]!);
    }
    efficiencyRatio = pathSum > 0 ? round3(clamp(netMove / pathSum, 0, 1)) : 0;
  }

  // Volume ratio: latest valid bar volume / average of up to `volLookback` prior valid bars
  // (mirrors `radar/ai500.ts` so a breakout spike does not dilute its own baseline).
  let volRatio: number | null = null;
  const validVols: number[] = [];
  for (const bar of mutableKlines) {
    if (isNonNegativeFinite(bar.volume)) validVols.push(bar.volume);
  }
  if (validVols.length >= 2) {
    const latestVol = validVols[validVols.length - 1]!;
    const baseStart = Math.max(0, validVols.length - 1 - opts.volLookback);
    const baseCount = validVols.length - 1 - baseStart;
    if (baseCount > 0) {
      let baseSum = 0;
      for (let i = baseStart; i < validVols.length - 1; i += 1) {
        baseSum += validVols[i]!;
      }
      const avgVol = baseSum / baseCount;
      if (avgVol > 0 && Number.isFinite(avgVol)) {
        volRatio = round3(latestVol / avgVol);
      }
    }
  }

  // Recent high / low and range position over trailing `rangeLookback` bars.
  const rangeStart = Math.max(0, mutableKlines.length - opts.rangeLookback);
  let rawRecentHigh: number | null = null;
  let rawRecentLow: number | null = null;
  for (let i = rangeStart; i < mutableKlines.length; i += 1) {
    const bar = mutableKlines[i]!;
    if (isPositiveFinite(bar.high)) {
      rawRecentHigh = rawRecentHigh === null ? bar.high : Math.max(rawRecentHigh, bar.high);
    }
    if (isPositiveFinite(bar.low)) {
      rawRecentLow = rawRecentLow === null ? bar.low : Math.min(rawRecentLow, bar.low);
    }
  }
  const rangePosPct =
    validClose !== null && rawRecentLow !== null && rawRecentHigh !== null
      ? computeRangePosPct(validClose, rawRecentLow, rawRecentHigh)
      : null;

  const pd = opts.priceDecimals;
  return {
    barCount: mutableKlines.length,
    close: formatPriceLevel(validClose, pd),
    ema20: formatPriceLevel(rawEma20, pd),
    ema50: formatPriceLevel(rawEma50, pd),
    ema200: formatPriceLevel(rawEma200, pd),
    distEma20Atr,
    rsi14: rawRsi14 !== null ? round2(rawRsi14) : null,
    atr14: formatPriceLevel(rawAtr14, pd),
    atrPct,
    bbUpper: formatPriceLevel(rawBbUpper, pd),
    bbMid: formatPriceLevel(rawBbMid, pd),
    bbLower: formatPriceLevel(rawBbLower, pd),
    bbWidthPct,
    bbPosPct,
    efficiencyRatio,
    volRatio,
    recentHigh: formatPriceLevel(rawRecentHigh, pd),
    recentLow: formatPriceLevel(rawRecentLow, pd),
    rangePosPct,
  };
}

/**
 * Compute compact multi-timeframe technical indicator summaries by reusing
 * `market/indicators.ts` primitives (EMA20/50/200, Wilder RSI14, Wilder ATR14, SMA).
 */
export function computeSymbolIndicatorsSummary(
  klinesByTf:
    | Readonly<Record<string, readonly Kline[] | undefined>>
    | ReadonlyMap<string, readonly Kline[]>,
  opts: SymbolIndicatorsSummaryOptions = {},
): Record<string, TimeframeIndicatorSummary> {
  const normalizedOpts = {
    bbPeriod:
      isFiniteNumber(opts.bbPeriod) && opts.bbPeriod >= 2 ? Math.trunc(opts.bbPeriod) : 20,
    bbStdDev: isPositiveFinite(opts.bbStdDev) ? opts.bbStdDev : 2,
    erLookback:
      isFiniteNumber(opts.erLookback) && opts.erLookback >= 1 ? Math.trunc(opts.erLookback) : 14,
    volLookback:
      isFiniteNumber(opts.volLookback) && opts.volLookback >= 1 ? Math.trunc(opts.volLookback) : 20,
    rangeLookback:
      isFiniteNumber(opts.rangeLookback) && opts.rangeLookback >= 1
        ? Math.trunc(opts.rangeLookback)
        : 20,
    priceDecimals: opts.priceDecimals,
  };

  const out: Record<string, TimeframeIndicatorSummary> = {};
  if (klinesByTf instanceof Map) {
    for (const [tf, klines] of klinesByTf.entries()) {
      out[tf] = summarizeSingleTimeframe(klines ?? [], normalizedOpts);
    }
  } else {
    for (const [tf, klines] of Object.entries(klinesByTf)) {
      if (klines === undefined) continue;
      out[tf] = summarizeSingleTimeframe(klines, normalizedOpts);
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*  4. Trade Plan Sizing, Liquidation & Fee-Adjusted RR Calculator             */
/* -------------------------------------------------------------------------- */

export type TradeSide = 'long' | 'short';

export type TradeEntryType = 'market' | 'limit';

export interface TradePlanSymbolRules {
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  maxLeverage?: number | null;
}

export interface TradePlanInput {
  symbol: string;
  side: TradeSide;
  entryType: TradeEntryType;
  markPrice: number;
  entryPrice?: number | null;
  stopLoss: number;
  takeProfit?: number | null;
  equityUsd: number;
  availableMarginUsd: number;
  existingRiskUsd: number;
  /** Target net risk per trade as % of equity (`0.2..5`). */
  riskPct: number;
  preferredLeverage?: number | null;
  /** Hard configured max leverage (default `20`). */
  maxLeverage?: number;
  /** Hard single-trade risk ceiling as % of equity (default `5`). */
  maxSingleRiskPct?: number;
  /** Hard total-portfolio stop risk ceiling as % of equity (default `20`). */
  maxTotalRiskPct?: number;
  /** Minimum isolated `liqDistPct / slDistPct` ratio (default `2.5`, matching `RiskEngine` Step 6c). */
  minLiqToSlMultiple?: number;
  /** Minimum `slDistPct / roundTripFeePct` ratio (default `3`, matching `RiskEngine` Step 6b; `0` disables). */
  minStopLossFeeMultiple?: number;
  /** Taker fee rate as decimal (default `0.0005` = `0.05%`). */
  takerFeeRate?: number;
  /** Maker fee rate as decimal (default `0.0002` = `0.02%`). */
  makerFeeRate?: number;
  /** Estimated one-way market execution slippage in bps (default `3` = `0.03%`). */
  estSlippageBps?: number;
  /** Maintenance margin rate as decimal (default `0.004`; Step 6c enforces conservative floor `0.005` = `0.5%`). */
  maintMarginRate?: number;
  symbolRules: TradePlanSymbolRules;
}

export interface TradePlanCalculation {
  quantity: number;
  notionalUsd: number;
  marginUsed: number;
  effectiveLeverage: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number | null;
  slDistPct: number;
  tpDistPct: number | null;
  estLiquidationPrice: number;
  liqToSlMultiple: number;
  entryFeeUsd: number;
  exitSlFeeUsd: number;
  exitTpFeeUsd: number | null;
  estSlippageUsd: number;
  grossRiskUsd: number;
  netRiskUsd: number;
  netRiskPctOfEquity: number;
  netRewardUsd: number | null;
  netRiskRewardRatio: number | null;
  feeShareOfRiskPct: number;
  seatbeltPass: boolean;
  warnings: string[];
  blockers: string[];
  suggestedFix?: string;
}

function rejectedTradePlan(
  blockers: string[],
  warnings: string[],
  suggestedFix?: string,
  partial: Partial<TradePlanCalculation> = {},
): TradePlanCalculation {
  const result: TradePlanCalculation = {
    quantity: 0,
    notionalUsd: 0,
    marginUsed: 0,
    effectiveLeverage: 0,
    entryPrice: 0,
    stopLoss: 0,
    takeProfit: null,
    slDistPct: 0,
    tpDistPct: null,
    estLiquidationPrice: 0,
    liqToSlMultiple: 0,
    entryFeeUsd: 0,
    exitSlFeeUsd: 0,
    exitTpFeeUsd: null,
    estSlippageUsd: 0,
    grossRiskUsd: 0,
    netRiskUsd: 0,
    netRiskPctOfEquity: 0,
    netRewardUsd: null,
    netRiskRewardRatio: null,
    feeShareOfRiskPct: 0,
    ...partial,
    seatbeltPass: false,
    warnings,
    blockers,
  };
  if (suggestedFix) result.suggestedFix = suggestedFix;
  return result;
}

function snapProtectionToValidSide(
  rawPrice: number,
  entryPrice: number,
  mustBeBelow: boolean,
  tickSize: number,
  priceDecimals: number,
): number {
  let snapped = roundToStep(rawPrice, tickSize, priceDecimals);
  if (mustBeBelow) {
    if (!(snapped < entryPrice)) {
      let candidate = roundPrice(entryPrice, tickSize, priceDecimals, 'down');
      if (candidate >= entryPrice) {
        candidate = roundToStep(candidate - tickSize, tickSize, priceDecimals);
      }
      snapped = candidate;
    }
  } else if (!(snapped > entryPrice)) {
    let candidate = roundPrice(entryPrice, tickSize, priceDecimals, 'up');
    if (candidate <= entryPrice) {
      candidate = roundToStep(candidate + tickSize, tickSize, priceDecimals);
    }
    snapped = candidate;
  }
  return normalizeZero(snapped);
}

/**
 * Compute exact tick/step-aligned order size, margin, safe leverage (with automatic
 * Step 6c down-leveraging), conservative isolated liquidation price, fee + slippage
 * drag, net risk/reward ratio, and hard seatbelt pre-check results.
 */
export function buildTradePlanCalculation(input: TradePlanInput): TradePlanCalculation {
  const warnings: string[] = [];
  const blockers: string[] = [];
  const fixes: string[] = [];

  const sym = typeof input.symbol === 'string' && input.symbol.trim() ? normalizeSymbol(input.symbol) : 'UNKNOWN';
  const isLong = input.side === 'long';
  const rules = input.symbolRules;

  if (
    !rules ||
    !isPositiveFinite(rules.tickSize) ||
    !isPositiveFinite(rules.stepSize) ||
    !isNonNegativeFinite(rules.minQty) ||
    !isNonNegativeFinite(rules.minNotional)
  ) {
    blockers.push(`${sym} 交易所精度规则无效（tickSize/stepSize/minQty/minNotional 必须为合法有限值）。`);
    return rejectedTradePlan(blockers, warnings, '请刷新 exchangeInfo 确认该标的合约规则后再计算。');
  }

  const maxLeverage = isPositiveFinite(input.maxLeverage) ? Math.floor(input.maxLeverage) : 20;
  const maxSingleRiskPct = isPositiveFinite(input.maxSingleRiskPct) ? input.maxSingleRiskPct : 5;
  const maxTotalRiskPct = isPositiveFinite(input.maxTotalRiskPct) ? input.maxTotalRiskPct : 20;
  const minLiqToSlMultiple = isNonNegativeFinite(input.minLiqToSlMultiple)
    ? input.minLiqToSlMultiple
    : 2.5;
  const minStopLossFeeMultiple = isNonNegativeFinite(input.minStopLossFeeMultiple)
    ? input.minStopLossFeeMultiple
    : 3;
  const takerFeeRate = isNonNegativeFinite(input.takerFeeRate) ? input.takerFeeRate : 0.0005;
  const makerFeeRate = isNonNegativeFinite(input.makerFeeRate) ? input.makerFeeRate : 0.0002;
  const estSlippageBps = isNonNegativeFinite(input.estSlippageBps) ? input.estSlippageBps : 3;
  const maintMarginRate = isNonNegativeFinite(input.maintMarginRate) ? input.maintMarginRate : 0.004;

  const symMaxLev = isPositiveFinite(rules.maxLeverage) ? Math.floor(rules.maxLeverage) : maxLeverage;
  const hardMaxLev = Math.min(maxLeverage, symMaxLev);
  if (hardMaxLev < 1) {
    blockers.push(`${sym} 可用最大杠杆无效（< 1x）。`);
    return rejectedTradePlan(blockers, warnings, '请确认账户及标的杠杆上限 ≥ 1x。');
  }

  if (!isPositiveFinite(input.markPrice)) {
    blockers.push(`${sym} 标记价格无效（${String(input.markPrice)}），必须为正有限数。`);
  }
  if (!isPositiveFinite(input.equityUsd)) {
    blockers.push(`账户权益无效（${String(input.equityUsd)}），无法计算风险仓位。`);
  }
  if (!isNonNegativeFinite(input.availableMarginUsd)) {
    blockers.push(`可用保证金无效（${String(input.availableMarginUsd)}）。`);
  }
  if (!isNonNegativeFinite(input.existingRiskUsd)) {
    blockers.push(`现有组合止损风险无效（${String(input.existingRiskUsd)}）。`);
  }
  if (!isPositiveFinite(input.riskPct)) {
    blockers.push(`目标单笔风险比例 riskPct 无效（${String(input.riskPct)}），必须大于 0。`);
  }

  const isLimitOrder = input.entryType === 'limit';
  if (
    isLimitOrder &&
    input.entryPrice !== undefined &&
    input.entryPrice !== null &&
    !isPositiveFinite(input.entryPrice)
  ) {
    blockers.push(`${sym} 限价单挂单价无效（${String(input.entryPrice)}），必须为正有限数。`);
  }

  if (!isPositiveFinite(input.stopLoss)) {
    blockers.push(`${sym} 必须提供正有限止损价 stopLoss（强制硬止损安全带）。`);
  }

  const hasTakeProfit = input.takeProfit !== undefined && input.takeProfit !== null;
  if (hasTakeProfit && !isPositiveFinite(input.takeProfit)) {
    blockers.push(`${sym} 止盈价 takeProfit 无效（${String(input.takeProfit)}），须为正数或 null。`);
  }

  if (blockers.length > 0) {
    return rejectedTradePlan(blockers, warnings, '请修正无效的数值输入后重新调用下单计算器。');
  }

  const priceDecimals = stepDecimals(String(rules.tickSize));
  const qtyDecimals = stepDecimals(String(rules.stepSize));

  const rawEntry =
    isLimitOrder && isPositiveFinite(input.entryPrice) ? input.entryPrice : input.markPrice;
  let entryPrice = roundToStep(rawEntry, rules.tickSize, priceDecimals);
  if (!(entryPrice > 0)) {
    entryPrice = roundPrice(rawEntry, rules.tickSize, priceDecimals, 'up');
  }
  if (!(entryPrice > 0)) {
    blockers.push(`${sym} 入场价按 tickSize=${rules.tickSize} 取整后无效。`);
    return rejectedTradePlan(blockers, warnings, '请检查标的价格与 tickSize 是否匹配。');
  }

  // Validate stop-loss side BEFORE tick snapping so wrong-side stops are never silently dragged across entry.
  const rawStopValidSide = isLong ? input.stopLoss < rawEntry : input.stopLoss > rawEntry;
  if (!rawStopValidSide) {
    blockers.push(
      isLong
        ? `${sym} 多头止损无效：止损价 ${input.stopLoss} 未低于入场价 ${rawEntry}。`
        : `${sym} 空头止损无效：止损价 ${input.stopLoss} 未高于入场价 ${rawEntry}。`,
    );
    const fixSide = isLong ? `低于 ${entryPrice}` : `高于 ${entryPrice}`;
    return rejectedTradePlan(blockers, warnings, `请将 stopLoss 调整至${fixSide}的有效结构失效位。`, {
      entryPrice,
    });
  }

  const stopLoss = snapProtectionToValidSide(
    input.stopLoss,
    entryPrice,
    isLong,
    rules.tickSize,
    priceDecimals,
  );
  if (!(stopLoss > 0) || (isLong ? !(stopLoss < entryPrice) : !(stopLoss > entryPrice))) {
    blockers.push(`${sym} 止损价按 tickSize=${rules.tickSize} 取整后无法落在入场价 ${entryPrice} 的安全侧。`);
    return rejectedTradePlan(blockers, warnings, '请拉开止损与入场价的距离（至少多个 tick）。', {
      entryPrice,
    });
  }

  let takeProfit: number | null = null;
  if (hasTakeProfit) {
    const rawTp = input.takeProfit as number;
    const rawTpValidSide = isLong ? rawTp > rawEntry : rawTp < rawEntry;
    if (!rawTpValidSide) {
      blockers.push(
        isLong
          ? `${sym} 多头止盈无效：止盈价 ${rawTp} 未高于入场价 ${rawEntry}。`
          : `${sym} 空头止盈无效：止盈价 ${rawTp} 未低于入场价 ${rawEntry}。`,
      );
      const fixSide = isLong ? `高于 ${entryPrice}` : `低于 ${entryPrice}`;
      return rejectedTradePlan(
        blockers,
        warnings,
        `请将 takeProfit 调整至${fixSide}，或设为 null 使用无固定止盈追踪模式。`,
        { entryPrice, stopLoss },
      );
    }
    const snappedTp = snapProtectionToValidSide(
      rawTp,
      entryPrice,
      !isLong,
      rules.tickSize,
      priceDecimals,
    );
    if (!(snappedTp > 0) || (isLong ? !(snappedTp > entryPrice) : !(snappedTp < entryPrice))) {
      blockers.push(`${sym} 止盈价按 tickSize=${rules.tickSize} 取整后无法落在盈利侧。`);
      return rejectedTradePlan(blockers, warnings, '请拉开止盈与入场价的距离或设为 null。', {
        entryPrice,
        stopLoss,
      });
    }
    takeProfit = snappedTp;
  }

  // RiskEngine M1.3: limit entry whose planned stop is already breached by current markPrice.
  if (isLimitOrder) {
    if (isLong && input.markPrice <= stopLoss) {
      blockers.push(
        `限价多单止损已失效：当前市价 ${input.markPrice} 已低于或触及计划止损价 ${stopLoss}。`,
      );
      fixes.push('当前价位已跌破止损论点失效，请放弃挂单或重新评估更低支撑位。');
    } else if (!isLong && input.markPrice >= stopLoss) {
      blockers.push(
        `限价空单止损已失效：当前市价 ${input.markPrice} 已高于或触及计划止损价 ${stopLoss}。`,
      );
      fixes.push('当前价位已突破止损论点失效，请放弃挂单或重新评估更高阻力位。');
    }
  }

  const limitImmediatelyMarketable =
    isLimitOrder && (isLong ? entryPrice >= input.markPrice : entryPrice <= input.markPrice);
  if (limitImmediatelyMarketable) {
    warnings.push(
      `限价挂单价 ${entryPrice} 已触及/穿透当前市价 ${input.markPrice}，将作为吃单（Taker）立即成交，已按 Taker 费率与滑点估算。`,
    );
  }

  const slDistPrice = Math.abs(entryPrice - stopLoss);
  const slDistPctRaw = (slDistPrice / entryPrice) * 100;
  const slDistPct = round4(slDistPctRaw);
  const tpDistPrice = takeProfit !== null ? Math.abs(takeProfit - entryPrice) : null;
  const tpDistPct = tpDistPrice !== null ? round4((tpDistPrice / entryPrice) * 100) : null;

  // Step 6b: stop distance must cover K × conservative round-trip fee (matching RiskEngine).
  const roundTripFeeRate = takerFeeRate * 2;
  const minStopDistPct = roundTripFeeRate * minStopLossFeeMultiple * 100;
  if (minStopLossFeeMultiple > 0 && slDistPctRaw + FLOAT_TOLERANCE < minStopDistPct) {
    const minStopPrice = isLong
      ? roundPrice(entryPrice * (1 - minStopDistPct / 100), rules.tickSize, priceDecimals, 'down')
      : roundPrice(entryPrice * (1 + minStopDistPct / 100), rules.tickSize, priceDecimals, 'up');
    blockers.push(
      `止损距离 ${slDistPctRaw.toFixed(3)}% 不足往返手续费（${(roundTripFeeRate * 100).toFixed(4)}%）的 ${minStopLossFeeMultiple} 倍（需 ≥ ${minStopDistPct.toFixed(4)}%）。`,
    );
    fixes.push(
      `将 stopLoss 放宽至 ${isLong ? '≤' : '≥'} ${minStopPrice}（距离 ≥ ${minStopDistPct.toFixed(2)}%）。`,
    );
  } else if (limitImmediatelyMarketable && minStopLossFeeMultiple > 0) {
    const marketStopDistPct = (Math.abs(input.markPrice - stopLoss) / input.markPrice) * 100;
    if (marketStopDistPct + FLOAT_TOLERANCE < minStopDistPct) {
      blockers.push(
        `立即成交型限价单止损缓冲不足：按市价 ${input.markPrice} 到止损 ${stopLoss} 仅 ${marketStopDistPct.toFixed(3)}%（需 ≥ ${minStopDistPct.toFixed(4)}%）。`,
      );
      fixes.push('将限价单改挂在被动回踩/反抽位，或适度放宽止损距离。');
    }
  }

  // Step 3 + Step 6c: select leverage and auto-lower to guarantee liqDistPct >= minLiqToSlMultiple × SL.
  const requestedLev = isPositiveFinite(input.preferredLeverage)
    ? Math.round(input.preferredLeverage)
    : hardMaxLev;
  let effectiveLeverage = Math.max(1, Math.min(requestedLev, hardMaxLev));
  if (isPositiveFinite(input.preferredLeverage) && Math.round(input.preferredLeverage) > hardMaxLev) {
    warnings.push(
      `请求杠杆 ${Math.round(input.preferredLeverage)}x 超过上限，已压至 ${hardMaxLev}x。`,
    );
  }

  const conservativeMmrPct = Math.max(RISK_ENGINE_ISOLATED_MMR_PCT, maintMarginRate * 100);
  if (minLiqToSlMultiple > 0 && slDistPctRaw > 0) {
    const requiredLiqDistPct = slDistPctRaw * minLiqToSlMultiple;
    const currentLiqDistPct = 100 / effectiveLeverage - conservativeMmrPct;
    if (currentLiqDistPct + FLOAT_TOLERANCE < requiredLiqDistPct) {
      const maxSafeLev = Math.floor(100 / (requiredLiqDistPct + conservativeMmrPct));
      if (maxSafeLev < 1) {
        effectiveLeverage = 1;
        const maxAllowedSlPct = Math.max(0, (100 - conservativeMmrPct) / minLiqToSlMultiple);
        blockers.push(
          `止损距离 ${slDistPctRaw.toFixed(2)}% 过宽，即使 1x 杠杆逐仓保守强平距（${(100 - conservativeMmrPct).toFixed(2)}%）也无法满足 ≥ ${minLiqToSlMultiple}×SL（需 ≥ ${requiredLiqDistPct.toFixed(2)}%）。`,
        );
        fixes.push(`将止损距离收紧至 ≤ ${maxAllowedSlPct.toFixed(2)}% 以内。`);
      } else if (maxSafeLev < effectiveLeverage) {
        warnings.push(
          `为满足逐仓强平距 ≥ ${minLiqToSlMultiple}×SL（需 ≥ ${requiredLiqDistPct.toFixed(2)}%），杠杆已自动从 ${effectiveLeverage}x 下调至 ${maxSafeLev}x。`,
        );
        effectiveLeverage = maxSafeLev;
      }
    }
  }

  const liqDistPct = Math.max(0, 100 / effectiveLeverage - conservativeMmrPct);
  const liqToSlMultiple = slDistPctRaw > 0 ? round3(liqDistPct / slDistPctRaw) : 0;
  const rawLiqPrice = isLong
    ? Math.max(0, entryPrice * (1 - liqDistPct / 100))
    : entryPrice * (1 + liqDistPct / 100);
  const estLiquidationPrice =
    rawLiqPrice > 0
      ? roundPrice(rawLiqPrice, rules.tickSize, priceDecimals, isLong ? 'up' : 'down')
      : 0;

  // Risk bounds & fee/slippage-inclusive sizing.
  if (input.riskPct < 0.2) {
    warnings.push(`单笔风险 ${input.riskPct.toFixed(2)}% 低于建议下限 0.20%，仓位偏小易受手续费磨损。`);
  }
  if (input.riskPct > maxSingleRiskPct + FLOAT_TOLERANCE) {
    blockers.push(
      `单笔目标风险 ${input.riskPct.toFixed(2)}% 超过硬上限 ${maxSingleRiskPct.toFixed(2)}%。`,
    );
    fixes.push(`将 riskPct 下调至 ≤ ${maxSingleRiskPct}%。`);
  }

  const isTakerEntry = !isLimitOrder || limitImmediatelyMarketable;
  const entryFeeRate = isTakerEntry ? takerFeeRate : makerFeeRate;
  const slipRate = estSlippageBps / 10_000;
  const entrySlipRate = isTakerEntry ? slipRate : 0;
  const slSlipRate = slipRate; // STOP_MARKET exit always crosses spread.

  const unitEntryFee = entryPrice * entryFeeRate;
  const unitExitSlFee = stopLoss * takerFeeRate;
  const unitEntrySlip = entryPrice * entrySlipRate;
  const unitSlSlip = stopLoss * slSlipRate;
  const unitNetRisk = slDistPrice + unitEntryFee + unitExitSlFee + unitEntrySlip + unitSlSlip;

  const targetRiskUsd = input.equityUsd * (input.riskPct / 100);
  const rawQty = unitNetRisk > 0 ? targetRiskUsd / unitNetRisk : 0;
  const quantity = roundDownToStep(rawQty, rules.stepSize, qtyDecimals);
  const notionalUsdRaw = quantity * entryPrice;
  const marginUsedRaw = effectiveLeverage > 0 ? notionalUsdRaw / effectiveLeverage : 0;

  const entryFeeRaw = quantity * unitEntryFee;
  const exitSlFeeRaw = quantity * unitExitSlFee;
  const exitTpFeeRaw = takeProfit !== null ? quantity * takeProfit * makerFeeRate : null;
  const entrySlipRaw = quantity * unitEntrySlip;
  const slSlipRaw = quantity * unitSlSlip;
  const estSlippageRaw = entrySlipRaw + slSlipRaw;

  const grossRiskRaw = quantity * slDistPrice;
  const netRiskRaw = grossRiskRaw + entryFeeRaw + exitSlFeeRaw + estSlippageRaw;
  const netRiskPctOfEquityRaw = (netRiskRaw / input.equityUsd) * 100;

  const netRewardRaw =
    tpDistPrice !== null && exitTpFeeRaw !== null
      ? quantity * tpDistPrice - entryFeeRaw - exitTpFeeRaw - entrySlipRaw
      : null;
  const netRiskRewardRatio =
    netRewardRaw !== null && netRiskRaw > 0 ? round3(netRewardRaw / netRiskRaw) : null;
  const feeShareOfRiskPct =
    netRiskRaw > 0 ? round2(((entryFeeRaw + exitSlFeeRaw) / netRiskRaw) * 100) : 0;

  // Minimum tradability checks (`minQty` & `minNotional`).
  const minQtyForNotional = rules.minNotional > 0 ? rules.minNotional / entryPrice : 0;
  const minRequiredRawQty = Math.max(rules.minQty, minQtyForNotional);
  const minValidSteps = Math.ceil(minRequiredRawQty / rules.stepSize - FLOAT_TOLERANCE);
  const minValidQty = normalizeZero(Number((Math.max(1, minValidSteps) * rules.stepSize).toFixed(qtyDecimals)));
  const minRequiredRiskPct = ((minValidQty * unitNetRisk) / input.equityUsd) * 100;

  if (quantity <= 0 || quantity + FLOAT_TOLERANCE < rules.minQty) {
    blockers.push(
      `${sym} 按 stepSize=${rules.stepSize} 向下取整后数量为 ${quantity}，低于最小下单量 ${rules.minQty}。`,
    );
    fixes.push(
      minRequiredRiskPct <= maxSingleRiskPct
        ? `将 riskPct 提高至至少 ${minRequiredRiskPct.toFixed(2)}% 或收紧止损以达到最小数量 ${minValidQty}。`
        : `最小合规数量 ${minValidQty} 需冒 ${minRequiredRiskPct.toFixed(2)}% 风险（超 ${maxSingleRiskPct}% 上限），请收紧止损或换更低门槛标的。`,
    );
  } else if (notionalUsdRaw + FLOAT_TOLERANCE < rules.minNotional) {
    blockers.push(
      `${sym} 名义价值 $${notionalUsdRaw.toFixed(2)} 低于交易所最小名义 $${rules.minNotional.toFixed(2)}。`,
    );
    fixes.push(
      minRequiredRiskPct <= maxSingleRiskPct
        ? `将 riskPct 提高至至少 ${minRequiredRiskPct.toFixed(2)}%（数量 ${minValidQty}，名义 $${(minValidQty * entryPrice).toFixed(2)}）或适度收紧止损。`
        : `达到最小名义 $${rules.minNotional.toFixed(2)} 需冒 ${minRequiredRiskPct.toFixed(2)}% 风险（超 ${maxSingleRiskPct}% 上限），请收紧止损或换标的。`,
    );
  }

  // Available margin check.
  if (marginUsedRaw > input.availableMarginUsd + FLOAT_TOLERANCE) {
    const maxAffordableNotional = input.availableMarginUsd * effectiveLeverage;
    const maxAffordableQty = roundDownToStep(
      maxAffordableNotional / entryPrice,
      rules.stepSize,
      qtyDecimals,
    );
    const maxAffordableRiskPct = ((maxAffordableQty * unitNetRisk) / input.equityUsd) * 100;
    blockers.push(
      `所需保证金 $${marginUsedRaw.toFixed(2)} 超过可用保证金 $${input.availableMarginUsd.toFixed(2)}（当前杠杆 ${effectiveLeverage}x）。`,
    );
    fixes.push(
      maxAffordableQty > 0 && maxAffordableQty * entryPrice >= rules.minNotional
        ? `将 riskPct 降至 ≤ ${maxAffordableRiskPct.toFixed(2)}%（适配可用保证金），或先平仓释放保证金。`
        : '当前可用保证金不足以覆盖最小合规仓位，请先减仓/平仓释放保证金。',
    );
  } else if (
    input.availableMarginUsd > 0 &&
    marginUsedRaw >= input.availableMarginUsd * 0.8 &&
    quantity > 0
  ) {
    warnings.push(
      `本笔将占用剩余可用保证金的 ${((marginUsedRaw / input.availableMarginUsd) * 100).toFixed(1)}%，请注意预留缓冲。`,
    );
  }

  // Portfolio total stop-risk ceiling check.
  const maxTotalRiskUsd = input.equityUsd * (maxTotalRiskPct / 100);
  const projectedTotalRiskUsd = input.existingRiskUsd + netRiskRaw;
  if (projectedTotalRiskUsd > maxTotalRiskUsd + FLOAT_TOLERANCE) {
    const remainingRiskUsd = Math.max(0, maxTotalRiskUsd - input.existingRiskUsd);
    const remainingRiskPct = (remainingRiskUsd / input.equityUsd) * 100;
    blockers.push(
      `组合总止损风险将达 $${projectedTotalRiskUsd.toFixed(2)}（${((projectedTotalRiskUsd / input.equityUsd) * 100).toFixed(2)}%），超过硬上限 ${maxTotalRiskPct.toFixed(1)}%（$${maxTotalRiskUsd.toFixed(2)}）。`,
    );
    fixes.push(
      remainingRiskPct > 0.01
        ? `当前剩余总风险额度仅 $${remainingRiskUsd.toFixed(2)}（${remainingRiskPct.toFixed(2)}%），请下调 riskPct 或先收紧已有仓位止损。`
        : '组合总风险额度已满，请先平仓或将已有仓位止损移至保本位后再开新仓。',
    );
  }

  // Soft execution-quality warnings.
  if (feeShareOfRiskPct >= 20) {
    warnings.push(
      `往返手续费占净风险比例高达 ${feeShareOfRiskPct.toFixed(1)}%，建议改用被动限价或适度放宽结构止损。`,
    );
  }
  if (netRewardRaw !== null && netRewardRaw <= 0 && quantity > 0) {
    warnings.push(
      `扣除手续费与预估滑点后，止盈净收益为 $${netRewardRaw.toFixed(4)}（≤ 0），止盈目标过近。`,
    );
  } else if (netRiskRewardRatio !== null && netRiskRewardRatio < 1.2 && quantity > 0) {
    warnings.push(
      `扣费后净盈亏比仅 ${netRiskRewardRatio.toFixed(2)}R（< 1.2R），请确认胜率足以支撑正期望。`,
    );
  }

  const result: TradePlanCalculation = {
    quantity: normalizeZero(quantity),
    notionalUsd: round2(notionalUsdRaw),
    marginUsed: round2(marginUsedRaw),
    effectiveLeverage,
    entryPrice: normalizeZero(entryPrice),
    stopLoss: normalizeZero(stopLoss),
    takeProfit: takeProfit !== null ? normalizeZero(takeProfit) : null,
    slDistPct,
    tpDistPct,
    estLiquidationPrice: normalizeZero(estLiquidationPrice),
    liqToSlMultiple,
    entryFeeUsd: round4(entryFeeRaw),
    exitSlFeeUsd: round4(exitSlFeeRaw),
    exitTpFeeUsd: exitTpFeeRaw !== null ? round4(exitTpFeeRaw) : null,
    estSlippageUsd: round4(estSlippageRaw),
    grossRiskUsd: round4(grossRiskRaw),
    netRiskUsd: round4(netRiskRaw),
    netRiskPctOfEquity: round3(netRiskPctOfEquityRaw),
    netRewardUsd: netRewardRaw !== null ? round4(netRewardRaw) : null,
    netRiskRewardRatio,
    feeShareOfRiskPct,
    seatbeltPass: blockers.length === 0,
    warnings,
    blockers,
  };

  if (fixes.length > 0) {
    result.suggestedFix = fixes.join(' ');
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/*  5. Portfolio Correlation & BTC Shock Stress Simulator                      */
/* -------------------------------------------------------------------------- */

export type CorrelationPairRelation = 'amplified_risk' | 'hedged';

export interface StressPositionInput {
  symbol: string;
  side: TradeSide;
  notionalUsd: number;
  entryPrice: number;
  markPrice: number;
  stopLoss: number | null;
  marginUsed: number;
  betaToBtc?: number | null;
}

export interface PortfolioStressInput {
  equityUsd: number;
  openPositions: readonly StressPositionInput[];
  proposed?: readonly StressPositionInput[];
  returnsBySymbol?:
    | ReadonlyMap<string, readonly number[]>
    | Readonly<Record<string, readonly number[] | undefined>>;
  /** BTC shock percentages to simulate (default `[-8, -5, -3, 3, 5, 8]`). */
  shocksPct?: readonly number[];
  /** Threshold for flagging high-correlation pairs (default `0.70`). */
  highCorrelationThreshold?: number;
  /** Benchmark symbol key in `returnsBySymbol` (default `'BTCUSDT'`). */
  btcSymbol?: string;
  /** Fallback beta when neither explicit `betaToBtc` nor sufficient returns exist (default `1.0`). */
  defaultAltBeta?: number;
}

export interface HighCorrelationPair {
  symbolA: string;
  sideA: TradeSide;
  symbolB: string;
  sideB: TradeSide;
  correlation: number;
  sampleCount: number;
  relation: CorrelationPairRelation;
}

export interface StressScenarioPosition {
  symbol: string;
  side: TradeSide;
  source: 'open' | 'proposed';
  betaToBtc: number;
  shockedPrice: number;
  stoppedOut: boolean;
  pnlUsd: number;
}

export interface PortfolioStressScenario {
  shockPct: number;
  totalPnlUsd: number;
  totalPnlPct: number;
  stoppedOutCount: number;
  stoppedOutSymbols: string[];
  positions: StressScenarioPosition[];
}

export interface PortfolioStressResult {
  totalMarginUsed: number;
  marginUtilizationPct: number;
  totalNotionalUsd: number;
  grossLeverage: number;
  netBtcBetaNotionalUsd: number;
  netBtcBetaRatio: number;
  highCorrelationPairs: HighCorrelationPair[];
  totalWorstCaseStopRiskUsd: number;
  totalWorstCaseStopRiskPct: number;
  scenarios: PortfolioStressScenario[];
}

interface NormalizedStressPosition {
  symbol: string;
  side: TradeSide;
  source: 'open' | 'proposed';
  notionalUsd: number;
  markPrice: number;
  stopLoss: number | null;
  marginUsed: number;
  beta: number;
}

function buildNormalizedReturnsMap(
  input: PortfolioStressInput['returnsBySymbol'],
): Map<string, readonly number[]> {
  const map = new Map<string, readonly number[]>();
  if (!input) return map;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      if (typeof k === 'string' && Array.isArray(v)) {
        map.set(normalizeSymbol(k), v);
      }
    }
  } else {
    for (const [k, v] of Object.entries(input)) {
      if (Array.isArray(v)) {
        map.set(normalizeSymbol(k), v);
      }
    }
  }
  return map;
}

function resolvePositionBeta(
  pos: StressPositionInput,
  normalizedSymbol: string,
  btcSymbol: string,
  returnsMap: ReadonlyMap<string, readonly number[]>,
  defaultAltBeta: number,
): number {
  if (isFiniteNumber(pos.betaToBtc)) return round3(pos.betaToBtc);
  if (normalizedSymbol === btcSymbol) return 1;
  const symRet = returnsMap.get(normalizedSymbol);
  const btcRet = returnsMap.get(btcSymbol);
  if (symRet && btcRet) {
    const stats = computeReturnPairStats(symRet, btcRet);
    if (stats.beta !== null) return stats.beta;
  }
  return round3(defaultAltBeta);
}

/**
 * Simulate combined open + proposed portfolio exposure: margin utilization, gross
 * leverage, net BTC-equivalent beta notional, high-correlation pair warnings
 * (`amplified_risk` vs `hedged`), worst-case simultaneous stop risk, and BTC
 * price shock scenarios with stop-loss clamping.
 */
export function simulatePortfolioStress(input: PortfolioStressInput): PortfolioStressResult {
  const safeEquity = isPositiveFinite(input.equityUsd) ? input.equityUsd : 0;
  const btcSymbol = normalizeSymbol(input.btcSymbol ?? 'BTCUSDT');
  const defaultAltBeta = isFiniteNumber(input.defaultAltBeta) ? input.defaultAltBeta : 1;
  const highCorrThr = isFiniteNumber(input.highCorrelationThreshold)
    ? clamp(input.highCorrelationThreshold, 0, 1)
    : DEFAULT_HIGH_CORRELATION_THRESHOLD;

  const returnsMap = buildNormalizedReturnsMap(input.returnsBySymbol);

  const combined: NormalizedStressPosition[] = [];
  const ingest = (
    list: readonly StressPositionInput[] | undefined,
    source: 'open' | 'proposed',
  ): void => {
    if (!list) return;
    for (const pos of list) {
      if (!pos || typeof pos.symbol !== 'string') continue;
      if (!isPositiveFinite(pos.notionalUsd) || !isPositiveFinite(pos.markPrice)) continue;
      const symbol = normalizeSymbol(pos.symbol);
      if (!symbol) continue;
      const stopLoss = isPositiveFinite(pos.stopLoss) ? pos.stopLoss : null;
      const marginUsed = isNonNegativeFinite(pos.marginUsed) ? pos.marginUsed : 0;
      const beta = resolvePositionBeta(pos, symbol, btcSymbol, returnsMap, defaultAltBeta);
      combined.push({
        symbol,
        side: pos.side === 'short' ? 'short' : 'long',
        source,
        notionalUsd: pos.notionalUsd,
        markPrice: pos.markPrice,
        stopLoss,
        marginUsed,
        beta,
      });
    }
  };

  ingest(input.openPositions, 'open');
  ingest(input.proposed, 'proposed');

  let totalMarginRaw = 0;
  let totalNotionalRaw = 0;
  let netBtcBetaNotionalRaw = 0;
  let totalWorstCaseStopRiskRaw = 0;

  for (const pos of combined) {
    const dir = pos.side === 'long' ? 1 : -1;
    totalMarginRaw += pos.marginUsed;
    totalNotionalRaw += pos.notionalUsd;
    netBtcBetaNotionalRaw += dir * pos.notionalUsd * pos.beta;

    if (pos.stopLoss !== null) {
      const adverseFrac =
        pos.side === 'long'
          ? Math.max(0, (pos.markPrice - pos.stopLoss) / pos.markPrice)
          : Math.max(0, (pos.stopLoss - pos.markPrice) / pos.markPrice);
      totalWorstCaseStopRiskRaw += adverseFrac * pos.notionalUsd;
    } else {
      // Unprotected position: bounded by posted isolated margin when known, else notional.
      totalWorstCaseStopRiskRaw += pos.marginUsed > 0 ? pos.marginUsed : pos.notionalUsd;
    }
  }

  // Pairwise high-correlation detection (r >= highCorrThr).
  const highCorrelationPairs: HighCorrelationPair[] = [];
  for (let i = 0; i < combined.length; i += 1) {
    const a = combined[i]!;
    for (let j = i + 1; j < combined.length; j += 1) {
      const b = combined[j]!;
      let corr: number | null = null;
      let sampleCount = 0;

      if (a.symbol === b.symbol) {
        corr = 1;
        sampleCount = returnsMap.get(a.symbol)?.length ?? 0;
      } else {
        const retA = returnsMap.get(a.symbol);
        const retB = returnsMap.get(b.symbol);
        if (retA && retB) {
          const stats = computeReturnPairStats(retA, retB);
          corr = stats.correlation;
          sampleCount = stats.sampleCount;
        }
      }

      if (corr !== null && corr + FLOAT_TOLERANCE >= highCorrThr) {
        highCorrelationPairs.push({
          symbolA: a.symbol,
          sideA: a.side,
          symbolB: b.symbol,
          sideB: b.side,
          correlation: corr,
          sampleCount,
          relation: a.side === b.side ? 'amplified_risk' : 'hedged',
        });
      }
    }
  }

  highCorrelationPairs.sort((a, b) => {
    if (b.correlation !== a.correlation) return b.correlation - a.correlation;
    if (a.relation !== b.relation) return a.relation === 'amplified_risk' ? -1 : 1;
    const symCmp = a.symbolA.localeCompare(b.symbolA);
    return symCmp !== 0 ? symCmp : a.symbolB.localeCompare(b.symbolB);
  });

  const shocks = (input.shocksPct ?? DEFAULT_PORTFOLIO_SHOCKS_PCT).filter((s) => isFiniteNumber(s));
  const scenarios: PortfolioStressScenario[] = shocks.map((shockPct) => {
    let scenarioPnlRaw = 0;
    const stoppedOutSymbols: string[] = [];
    const scenarioPositions: StressScenarioPosition[] = [];

    for (const pos of combined) {
      const rawShockedPrice = Math.max(0, pos.markPrice * (1 + (shockPct / 100) * pos.beta));
      let effectivePrice = rawShockedPrice;
      let stoppedOut = false;

      if (pos.stopLoss !== null) {
        if (pos.side === 'long') {
          if (pos.stopLoss >= pos.markPrice) {
            // Stop already breached at current mark; do not fabricate phantom profit.
            stoppedOut = true;
            effectivePrice = Math.min(rawShockedPrice, pos.markPrice);
          } else if (rawShockedPrice <= pos.stopLoss * (1 + FLOAT_TOLERANCE)) {
            stoppedOut = true;
            effectivePrice = pos.stopLoss;
          }
        } else {
          if (pos.stopLoss <= pos.markPrice) {
            stoppedOut = true;
            effectivePrice = Math.max(rawShockedPrice, pos.markPrice);
          } else if (rawShockedPrice >= pos.stopLoss * (1 - FLOAT_TOLERANCE)) {
            stoppedOut = true;
            effectivePrice = pos.stopLoss;
          }
        }
      }

      const dir = pos.side === 'long' ? 1 : -1;
      let posPnlRaw = dir * ((effectivePrice - pos.markPrice) / pos.markPrice) * pos.notionalUsd;
      // Unprotected isolated position loss is capped at posted margin when known.
      if (pos.stopLoss === null && pos.marginUsed > 0 && posPnlRaw < -pos.marginUsed) {
        posPnlRaw = -pos.marginUsed;
      }

      scenarioPnlRaw += posPnlRaw;
      if (stoppedOut) stoppedOutSymbols.push(pos.symbol);

      scenarioPositions.push({
        symbol: pos.symbol,
        side: pos.side,
        source: pos.source,
        betaToBtc: pos.beta,
        shockedPrice: formatPriceLevel(effectivePrice) ?? 0,
        stoppedOut,
        pnlUsd: round2(posPnlRaw),
      });
    }

    return {
      shockPct: normalizeZero(shockPct),
      totalPnlUsd: round2(scenarioPnlRaw),
      totalPnlPct: safeEquity > 0 ? round2((scenarioPnlRaw / safeEquity) * 100) : 0,
      stoppedOutCount: stoppedOutSymbols.length,
      stoppedOutSymbols,
      positions: scenarioPositions,
    };
  });

  return {
    totalMarginUsed: round2(totalMarginRaw),
    marginUtilizationPct: safeEquity > 0 ? round2((totalMarginRaw / safeEquity) * 100) : 0,
    totalNotionalUsd: round2(totalNotionalRaw),
    grossLeverage: safeEquity > 0 ? round3(totalNotionalRaw / safeEquity) : 0,
    netBtcBetaNotionalUsd: round2(netBtcBetaNotionalRaw),
    netBtcBetaRatio: safeEquity > 0 ? round3(netBtcBetaNotionalRaw / safeEquity) : 0,
    highCorrelationPairs,
    totalWorstCaseStopRiskUsd: round2(totalWorstCaseStopRiskRaw),
    totalWorstCaseStopRiskPct:
      safeEquity > 0 ? round2((totalWorstCaseStopRiskRaw / safeEquity) * 100) : 0,
    scenarios,
  };
}
