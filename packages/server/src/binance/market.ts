import type { Kline, Timeframe } from '@aq/shared';
import { createLogger } from '../logger.js';
import type { BinanceRest } from './rest.js';
import { normalizeSymbol } from './symbols.js';
import type {
  BinanceBookTicker,
  BinanceKlineTuple,
  BinanceOpenInterest,
  BinanceOpenInterestHist,
  BinancePremiumIndex,
  BinanceTicker24h,
} from './types.js';

const log = createLogger('binance:market');

const DEPTH_CACHE_TTL_MS = 15_000;
const DEPTH_CACHE_MAX_ENTRIES = 200;
const BOOK_TICKER_CACHE_TTL_MS = 2_000;
const BOOK_TICKER_CACHE_MAX_ENTRIES = 200;
const VALID_BINANCE_DEPTH_LIMITS = [5, 10, 20, 50, 100, 500, 1000] as const;

type BookTickerCacheMap = Map<string, { value: BookTickerSnapshot; expiresAtMs: number }>;

/**
 * 进程级 BBO 共享缓存与并发单飞去重表（按 `${baseUrl}:${symbol}` 隔离主网/测试网）。
 * 多台同机机器人（实盘 + 模拟盘）在 08:00 调仓窗口共享 2s BBO，削减约 80% 公开 BBO 权重；
 * 在 `NODE_TEST_CONTEXT` 单测环境中自动退回实例级隔离，防止不同单测桩相互串扰。
 */
const sharedBookTickerCache: BookTickerCacheMap = new Map();
const sharedBookTickerInFlight = new Map<string, Promise<BookTickerSnapshot | null>>();

/** 清空进程级 `bookTicker` 共享缓存（仅供单测隔离使用）。 */
export function clearBinanceBookTickerCacheForTest(): void {
  sharedBookTickerCache.clear();
  sharedBookTickerInFlight.clear();
}

/** Lightweight top-of-book (BBO) snapshot for Maker-First passive pegging. */
export interface BookTickerSnapshot {
  bidPrice: number;
  askPrice: number;
  bidQty?: number;
  askQty?: number;
}

/** Normalized Binance USDⓈ-M order book depth snapshot (`[price, quantity]`). */
export interface OrderBookDepthSnapshot {
  symbol: string;
  /** Descending by price (best bid first). */
  bids: [number, number][];
  /** Ascending by price (best ask first). */
  asks: [number, number][];
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadBps: number;
  bidNotional05Pct: number;
  askNotional05Pct: number;
  bidNotional1Pct: number;
  askNotional1Pct: number;
  /** `(bid - ask) / (bid + ask)` within ±0.5% of mid price, clamped to `[-1, 1]`. */
  imbalance05Pct: number;
  fetchedAtMs: number;
}

export type ThinBookLevel = 'ok' | 'caution' | 'thin';

export interface BookSlippageEstimate {
  avgFillPrice: number;
  refPrice: number;
  slippageBps: number;
  estSlippageUsd: number;
  fullyFilled: boolean;
  thinBookLevel: ThinBookLevel;
}

/** Public market-data endpoints. No credentials required. */
export class BinanceMarketData {
  private readonly depthCache = new Map<
    string,
    { value: OrderBookDepthSnapshot; expiresAtMs: number }
  >();
  private readonly bookTickerCache: BookTickerCacheMap = new Map();
  private readonly bookTickerInFlight = new Map<string, Promise<BookTickerSnapshot | null>>();

  constructor(private readonly rest: BinanceRest) {}

  /** 按币安服务端时钟偏移校正后的当前毫秒时间戳（供 K 线分桶缓存与纯量化收盘对齐复用）。 */
  serverNowMs(): number {
    const fn = (this.rest as { serverNowMs?: () => number }).serverNowMs;
    if (typeof fn === 'function') {
      const t = fn.call(this.rest);
      if (Number.isFinite(t) && t > 0) return t;
    }
    return Date.now();
  }

  /**
   * Candlesticks. Binance caps `limit` at 1500 and returns them oldest-first.
   *
   * The final candle is *in progress*; callers that compute indicators must
   * decide explicitly whether to drop it (we do, see `fetchClosedKlines`).
   */
  async klines(symbol: string, interval: Timeframe, limit = 100): Promise<Kline[]> {
    const rows = await this.rest.publicGet<BinanceKlineTuple[]>('/fapi/v1/klines', {
      symbol: normalizeSymbol(symbol),
      interval,
      limit: Math.min(limit, 1500),
    });
    if (!Array.isArray(rows)) return [];
    const out: Kline[] = [];
    for (const row of rows) {
      const parsed = parseBinanceKline(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /** 按起止时间戳拉取历史 K 线（用于平仓后 +4h/+12h 反事实复盘回验）。 */
  async klinesInRange(
    symbol: string,
    interval: Timeframe,
    startTime: number,
    endTime: number,
    limit = 24,
  ): Promise<Kline[]> {
    const rows = await this.rest.publicGet<BinanceKlineTuple[]>('/fapi/v1/klines', {
      symbol: normalizeSymbol(symbol),
      interval,
      startTime: Math.max(0, Math.trunc(startTime)),
      endTime: Math.max(0, Math.trunc(endTime)),
      limit: Math.min(Math.max(1, Math.trunc(limit)), 1500),
    });
    if (!Array.isArray(rows)) return [];
    const out: Kline[] = [];
    for (const row of rows) {
      const parsed = parseBinanceKline(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /**
   * 按起止时间戳拉取历史 8h 资金费率序列（用于纯量化 WFO 回测还原真实持仓资金费现金流）。
   */
  async fundingRateHistory(
    symbol: string,
    startTime: number,
    endTime: number,
    limit = 1000,
  ): Promise<Array<{ fundingTime: number; fundingRate: number }>> {
    try {
      const rows = await this.rest.publicGet<
        Array<{ symbol: string; fundingRate: string; fundingTime: number }>
      >('/fapi/v1/fundingRate', {
        symbol: normalizeSymbol(symbol),
        startTime: Math.max(0, Math.trunc(startTime)),
        endTime: Math.max(0, Math.trunc(endTime)),
        limit: Math.min(Math.max(1, Math.trunc(limit)), 1000),
      });
      if (!Array.isArray(rows)) return [];
      const out: Array<{ fundingTime: number; fundingRate: number }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const fundingTime = Number(r.fundingTime);
        const fundingRate = Number(r.fundingRate);
        if (!Number.isFinite(fundingTime) || !Number.isFinite(fundingRate)) continue;
        out.push({ fundingTime, fundingRate });
      }
      out.sort((a, b) => a.fundingTime - b.fundingTime);
      return out;
    } catch (error) {
      log.debug(`fundingRateHistory failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Klines with the live, unfinished candle removed.
   *
   * Feeding a partial candle into EMA/RSI/MACD makes indicators jitter on every
   * poll and produces phantom crossovers, so every indicator path uses this.
   */
  async fetchClosedKlines(symbol: string, interval: Timeframe, limit = 100): Promise<Kline[]> {
    const rows = await this.klines(symbol, interval, limit + 1);
    if (rows.length === 0) return [];
    const serverNowFn = (this.rest as { serverNowMs?: () => number }).serverNowMs;
    const now = typeof serverNowFn === 'function' ? serverNowFn.call(this.rest) : Date.now();
    return rows.filter((k) => k.closeTime < now);
  }

  async ticker24h(symbol?: string): Promise<BinanceTicker24h[]> {
    const response = await this.rest.publicGet<BinanceTicker24h[] | BinanceTicker24h>(
      '/fapi/v1/ticker/24hr',
      symbol ? { symbol: normalizeSymbol(symbol) } : {},
    );
    const list = Array.isArray(response) ? response : response && typeof response === 'object' ? [response] : [];
    return list.filter(
      (row): row is BinanceTicker24h =>
        Boolean(row && typeof row === 'object' && typeof row.symbol === 'string' && row.symbol.length > 0),
    );
  }

  /**
   * Mark price, index price and the current funding rate.
   * With no symbol, Binance returns the whole universe in one weighted call.
   */
  async premiumIndex(symbol?: string): Promise<BinancePremiumIndex[]> {
    const response = await this.rest.publicGet<BinancePremiumIndex[] | BinancePremiumIndex>(
      '/fapi/v1/premiumIndex',
      symbol ? { symbol: normalizeSymbol(symbol) } : {},
    );
    const list = Array.isArray(response) ? response : response && typeof response === 'object' ? [response] : [];
    return list.filter(
      (row): row is BinancePremiumIndex =>
        Boolean(row && typeof row === 'object' && typeof row.symbol === 'string' && row.symbol.length > 0),
    );
  }

  async openInterest(symbol: string): Promise<number | null> {
    try {
      const response = await this.rest.publicGet<BinanceOpenInterest>('/fapi/v1/openInterest', {
        symbol: normalizeSymbol(symbol),
      });
      const value = Number(response.openInterest);
      return Number.isFinite(value) ? value : null;
    } catch (error) {
      log.debug(`openInterest failed for ${symbol}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Historical open interest. Only the last 30 days are available and the
   * granularity is limited (`5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `6h`, `12h`,
   * `1d`). Requesting more than 500 points in one call is rejected.
   */
  async openInterestHist(
    symbol: string,
    period: '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '6h' | '12h' | '1d' = '1h',
    limit = 48,
  ): Promise<BinanceOpenInterestHist[]> {
    try {
      const rows = await this.rest.publicGet<BinanceOpenInterestHist[]>('/futures/data/openInterestHist', {
        symbol: normalizeSymbol(symbol),
        period,
        limit: Math.min(limit, 500),
      });
      if (!Array.isArray(rows)) return [];
      return rows.filter(
        (r) =>
          Boolean(r && typeof r === 'object') &&
          Number.isFinite(Number(r.sumOpenInterest)) &&
          Number.isFinite(Number(r.timestamp)),
      );
    } catch (error) {
      log.debug(`openInterestHist failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Taker buy/sell volume, used as a free stand-in for paid order-flow feeds.
   * Returns rows oldest-first.
   */
  async takerBuySellVolume(
    symbol: string,
    period: '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '6h' | '12h' | '1d' = '1h',
    limit = 24,
  ): Promise<Array<{ buyVol: number; sellVol: number; timestamp: number }>> {
    try {
      // Payload: [{ buySellRatio, buyVol, sellVol, timestamp }, ...]
      const rows = await this.rest.publicGet<
        Array<{ buySellRatio: string; buyVol: string; sellVol: string; timestamp: number }>
      >('/futures/data/takerlongshortRatio', {
        symbol: normalizeSymbol(symbol),
        period,
        limit: Math.min(limit, 500),
      });
      if (!Array.isArray(rows)) return [];
      const out: Array<{ buyVol: number; sellVol: number; timestamp: number }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const ts = Number(r.timestamp);
        if (!Number.isFinite(ts)) continue;
        const buyVol = Number(r.buyVol);
        const sellVol = Number(r.sellVol);
        out.push({
          buyVol: Number.isFinite(buyVol) && buyVol >= 0 ? buyVol : 0,
          sellVol: Number.isFinite(sellVol) && sellVol >= 0 ? sellVol : 0,
          timestamp: ts,
        });
      }
      return out;
    } catch (error) {
      log.debug(`takerBuySellVolume failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Long/short account ratio — a useful sentiment input that costs one call.
   */
  async longShortRatio(
    symbol: string,
    period: '5m' | '15m' | '30m' | '1h' | '2h' | '4h' | '6h' | '12h' | '1d' = '1h',
    limit = 24,
  ): Promise<Array<{ longAccount: number; shortAccount: number; timestamp: number }>> {
    try {
      const rows = await this.rest.publicGet<
        Array<{ longAccount: string; shortAccount: string; timestamp: number }>
      >('/futures/data/globalLongShortAccountRatio', {
        symbol: normalizeSymbol(symbol),
        period,
        limit: Math.min(limit, 500),
      });
      if (!Array.isArray(rows)) return [];
      const out: Array<{ longAccount: number; shortAccount: number; timestamp: number }> = [];
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const longAccount = Number(r.longAccount);
        const shortAccount = Number(r.shortAccount);
        const timestamp = Number(r.timestamp);
        if (!Number.isFinite(longAccount) || !Number.isFinite(shortAccount) || !Number.isFinite(timestamp)) {
          continue;
        }
        out.push({ longAccount, shortAccount, timestamp });
      }
      return out;
    } catch (error) {
      log.debug(`longShortRatio failed for ${symbol}: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Lightweight top-of-book BBO (`/fapi/v1/ticker/bookTicker?symbol=...`, weight 2)
   * with a 2s bounded module-level single-flight cache (keyed by `${baseUrl}:${symbol}`,
   * falling back to per-instance isolation in `NODE_TEST_CONTEXT`). Fail-open (`null`) on error.
   */
  async bookTicker(symbol: string): Promise<BookTickerSnapshot | null> {
    const normalized = normalizeSymbol(symbol);
    if (!normalized) return null;
    const now = this.serverNowMs();
    const useShared = !process.env.NODE_TEST_CONTEXT;
    const cache = useShared ? sharedBookTickerCache : this.bookTickerCache;
    const inFlightMap = useShared ? sharedBookTickerInFlight : this.bookTickerInFlight;
    const rawBaseUrl = (this.rest as { baseUrl?: string }).baseUrl;
    const baseUrl = typeof rawBaseUrl === 'string' && rawBaseUrl.length > 0 ? rawBaseUrl : 'default';
    const key = useShared ? `${baseUrl}:${normalized}` : normalized;

    const cached = cache.get(key);
    if (cached) {
      if (cached.expiresAtMs > now) return cached.value;
      cache.delete(key);
    }

    const inflight = inFlightMap.get(key);
    if (inflight) {
      return inflight;
    }

    const req = (async (): Promise<BookTickerSnapshot | null> => {
      try {
        const response = await this.rest.publicGet<BinanceBookTicker>('/fapi/v1/ticker/bookTicker', {
          symbol: normalized,
        });
        if (!response || typeof response !== 'object') return null;
        const bidPrice = Number(response.bidPrice);
        const askPrice = Number(response.askPrice);
        if (
          !Number.isFinite(bidPrice) ||
          bidPrice <= 0 ||
          !Number.isFinite(askPrice) ||
          askPrice <= 0 ||
          bidPrice > askPrice
        ) {
          return null;
        }
        const bidQty = Number(response.bidQty);
        const askQty = Number(response.askQty);
        const snapshot: BookTickerSnapshot = {
          bidPrice,
          askPrice,
          ...(Number.isFinite(bidQty) && bidQty >= 0 ? { bidQty } : {}),
          ...(Number.isFinite(askQty) && askQty >= 0 ? { askQty } : {}),
        };
        this.putBookTickerCache(cache, key, snapshot, this.serverNowMs());
        return snapshot;
      } catch (error) {
        log.debug(`bookTicker failed for ${normalized}: ${(error as Error).message}`);
        return null;
      } finally {
        inFlightMap.delete(key);
      }
    })();

    inFlightMap.set(key, req);
    return req;
  }

  private putBookTickerCache(
    cache: BookTickerCacheMap,
    key: string,
    value: BookTickerSnapshot,
    nowMs: number,
  ): void {
    for (const [k, entry] of cache.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        cache.delete(k);
      }
    }
    cache.delete(key);
    while (cache.size >= BOOK_TICKER_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, { value, expiresAtMs: nowMs + BOOK_TICKER_CACHE_TTL_MS });
  }

  /**
   * Fetch live L2 order book depth (`/fapi/v1/depth`) with a 15s bounded cache
   * (max 200 entries; expired entries pruned automatically). Fail-open on error.
   */
  async orderBookDepth(symbol: string, limit = 20): Promise<OrderBookDepthSnapshot | null> {
    const normalized = normalizeSymbol(symbol);
    if (!normalized) return null;
    const safeLimit = normalizeDepthLimit(limit);
    const cacheKey = `${normalized}:${safeLimit}`;
    const now = this.serverNowMs();

    const cached = this.depthCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMs > now) return cached.value;
      this.depthCache.delete(cacheKey);
    }

    try {
      const response = await this.rest.publicGet<{
        bids?: unknown;
        asks?: unknown;
      }>('/fapi/v1/depth', {
        symbol: normalized,
        limit: safeLimit,
      });
      if (!response || typeof response !== 'object') return null;
      const snapshot = buildOrderBookDepthSnapshot(
        normalized,
        response.bids,
        response.asks,
        this.serverNowMs(),
      );
      if (!snapshot) return null;
      this.putDepthCache(cacheKey, snapshot, snapshot.fetchedAtMs);
      return snapshot;
    } catch (error) {
      log.debug(`orderBookDepth failed for ${normalized}: ${(error as Error).message}`);
      return null;
    }
  }

  private putDepthCache(key: string, value: OrderBookDepthSnapshot, nowMs: number): void {
    for (const [k, entry] of this.depthCache.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.depthCache.delete(k);
      }
    }
    this.depthCache.delete(key);
    while (this.depthCache.size >= DEPTH_CACHE_MAX_ENTRIES) {
      const oldest = this.depthCache.keys().next().value;
      if (oldest === undefined) break;
      this.depthCache.delete(oldest);
    }
    this.depthCache.set(key, { value, expiresAtMs: nowMs + DEPTH_CACHE_TTL_MS });
  }
}

function normalizeDepthLimit(requested: number): number {
  if (!Number.isFinite(requested) || requested <= 5) return 5;
  for (const allowed of VALID_BINANCE_DEPTH_LIMITS) {
    if (requested <= allowed) return allowed;
  }
  return 1000;
}

function parseDepthLevels(raw: unknown, direction: 'desc' | 'asc'): [number, number][] {
  if (!Array.isArray(raw)) return [];
  const levels: [number, number][] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const price = Number(row[0]);
    const qty = Number(row[1]);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
    levels.push([price, qty]);
  }
  levels.sort((a, b) => (direction === 'desc' ? b[0] - a[0] : a[0] - b[0]));
  return levels;
}

/** Normalized order book depth imbalance `(bid - ask) / (bid + ask)` in `[-1, 1]`. */
export function computeDepthImbalance(bidNotional: number, askNotional: number): number {
  if (
    !Number.isFinite(bidNotional) ||
    !Number.isFinite(askNotional) ||
    bidNotional < 0 ||
    askNotional < 0
  ) {
    return 0;
  }
  const total = bidNotional + askNotional;
  if (total <= 0) return 0;
  return Math.max(-1, Math.min(1, (bidNotional - askNotional) / total));
}

/** Build a validated `OrderBookDepthSnapshot` from raw `[price, qty]` arrays. */
export function buildOrderBookDepthSnapshot(
  symbol: string,
  rawBids: unknown,
  rawAsks: unknown,
  fetchedAtMs: number = Date.now(),
): OrderBookDepthSnapshot | null {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) return null;
  const bids = parseDepthLevels(rawBids, 'desc');
  const asks = parseDepthLevels(rawAsks, 'asc');
  const bestBid = bids[0]?.[0] ?? 0;
  const bestAsk = asks[0]?.[0] ?? 0;
  if (bestBid <= 0 || bestAsk <= 0) return null;

  const midPrice = (bestBid + bestAsk) / 2;
  const spreadBps = midPrice > 0 ? Math.max(0, ((bestAsk - bestBid) / midPrice) * 10_000) : 0;

  const bidFloor05 = midPrice * 0.995;
  const bidFloor1 = midPrice * 0.99;
  const askCeil05 = midPrice * 1.005;
  const askCeil1 = midPrice * 1.01;

  let bidNotional05Pct = 0;
  let bidNotional1Pct = 0;
  for (const [price, qty] of bids) {
    if (price < bidFloor1) break;
    const notional = price * qty;
    bidNotional1Pct += notional;
    if (price >= bidFloor05) bidNotional05Pct += notional;
  }

  let askNotional05Pct = 0;
  let askNotional1Pct = 0;
  for (const [price, qty] of asks) {
    if (price > askCeil1) break;
    const notional = price * qty;
    askNotional1Pct += notional;
    if (price <= askCeil05) askNotional05Pct += notional;
  }

  return {
    symbol: normalized,
    bids,
    asks,
    bestBid,
    bestAsk,
    midPrice,
    spreadBps,
    bidNotional05Pct,
    askNotional05Pct,
    bidNotional1Pct,
    askNotional1Pct,
    imbalance05Pct: computeDepthImbalance(bidNotional05Pct, askNotional05Pct),
    fetchedAtMs: Number.isFinite(fetchedAtMs) ? fetchedAtMs : Date.now(),
  };
}

/**
 * Pure market-order slippage simulator walking ask levels (`long`/buy) or bid
 * levels (`short`/sell) against mid price (`midPrice`, falling back to top-of-book).
 *
 * `thinBookLevel`:
 * - `'thin'`: partial fill (`!fullyFilled`) or `slippageBps >= 30`
 * - `'caution'`: `12 <= slippageBps < 30`
 * - `'ok'`: fully filled and `slippageBps < 12`
 */
export function estimateBookSlippage(
  book: Pick<OrderBookDepthSnapshot, 'bids' | 'asks' | 'bestBid' | 'bestAsk' | 'midPrice'>,
  side: 'long' | 'short',
  notionalUsd: number,
): BookSlippageEstimate {
  const levels = parseDepthLevels(side === 'long' ? book.asks : book.bids, side === 'long' ? 'asc' : 'desc');
  const fallbackTop = side === 'long' ? (book.bestAsk > 0 ? book.bestAsk : levels[0]?.[0] ?? 0) : (book.bestBid > 0 ? book.bestBid : levels[0]?.[0] ?? 0);
  const refPrice = Number.isFinite(book.midPrice) && book.midPrice > 0 ? book.midPrice : fallbackTop;

  if (levels.length === 0 || !Number.isFinite(refPrice) || refPrice <= 0) {
    return {
      avgFillPrice: 0,
      refPrice: 0,
      slippageBps: 0,
      estSlippageUsd: 0,
      fullyFilled: false,
      thinBookLevel: 'thin',
    };
  }

  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    return {
      avgFillPrice: refPrice,
      refPrice,
      slippageBps: 0,
      estSlippageUsd: 0,
      fullyFilled: true,
      thinBookLevel: 'ok',
    };
  }

  let remainingUsd = notionalUsd;
  let filledUsd = 0;
  let filledQty = 0;

  for (const [price, qty] of levels) {
    const levelUsd = price * qty;
    const takeUsd = Math.min(remainingUsd, levelUsd);
    filledUsd += takeUsd;
    filledQty += takeUsd / price;
    remainingUsd -= takeUsd;
    if (remainingUsd <= 1e-9) break;
  }

  const fullyFilled = remainingUsd <= 1e-6;
  const avgFillPrice = filledQty > 0 ? filledUsd / filledQty : 0;
  const rawSlipBps =
    avgFillPrice > 0
      ? side === 'long'
        ? ((avgFillPrice - refPrice) / refPrice) * 10_000
        : ((refPrice - avgFillPrice) / refPrice) * 10_000
      : 0;
  const slippageBps = Math.max(0, rawSlipBps);
  const estSlippageUsd = (filledUsd * slippageBps) / 10_000;

  const thinBookLevel: ThinBookLevel =
    !fullyFilled || slippageBps >= 30 ? 'thin' : slippageBps >= 12 ? 'caution' : 'ok';

  return {
    avgFillPrice,
    refPrice,
    slippageBps,
    estSlippageUsd,
    fullyFilled,
    thinBookLevel,
  };
}

function parseBinanceKline(row: unknown): Kline | null {
  if (!Array.isArray(row) || row.length < 11) return null;
  const openTime = Number(row[0]);
  const open = Number(row[1]);
  const high = Number(row[2]);
  const low = Number(row[3]);
  const close = Number(row[4]);
  const volume = Number(row[5]);
  const closeTime = Number(row[6]);
  const quoteVolume = Number(row[7]);
  const trades = Number(row[8]);
  const takerBuyBase = Number(row[9]);
  const takerBuyQuote = Number(row[10]);

  if (
    !Number.isFinite(openTime) ||
    !Number.isFinite(closeTime) ||
    openTime <= 0 ||
    closeTime < openTime ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0 ||
    high < low ||
    !Number.isFinite(volume) ||
    volume < 0 ||
    !Number.isFinite(quoteVolume) ||
    quoteVolume < 0 ||
    !Number.isFinite(trades) ||
    trades < 0 ||
    !Number.isFinite(takerBuyBase) ||
    takerBuyBase < 0 ||
    !Number.isFinite(takerBuyQuote) ||
    takerBuyQuote < 0
  ) {
    return null;
  }

  return {
    openTime,
    open,
    high,
    low,
    close,
    volume,
    closeTime,
    quoteVolume,
    trades,
    takerBuyBase,
    takerBuyQuote,
  };
}

/** Positional kline tuple → named object. */
export function toKline(row: BinanceKlineTuple): Kline {
  return {
    openTime: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeTime: Number(row[6]),
    quoteVolume: Number(row[7]),
    trades: Number(row[8]),
    takerBuyBase: Number(row[9]),
    takerBuyQuote: Number(row[10]),
  };
}
