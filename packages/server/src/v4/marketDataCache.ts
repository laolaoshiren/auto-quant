/**
 * AutoQuant V4.5 多机共享行情缓存层（`packages/server/src/v4/marketDataCache.ts`）
 *
 * 设计要点（#243 §1，保证 6+ 台 V4 机器人共享出口 IP 零限流风险）：
 *   1. **按交易所严格隔离键空间**：`${exchangeKey}` / `${exchangeKey}:${symbol}`，
 *      币安（`binance`）与 Gate（`gate`）绝不串数据；
 *   2. **并发单飞去重（Single-Flight）**：多台 V4 机器人整点同时醒来只发出 1 份 REST 请求；
 *   3. **边界对齐 TTL**：
 *      - `ticker24h` / `premiumIndex`：60s 短期共享缓存；
 *      - `klines4h`：对齐下一个 4h 收盘边界 + 15s 抖动，封顶 45m（确保新 4h 棒一收盘立即失效重拉）；
 *      - `funding7d`：对齐下一个整点 `:00:08` 资金费结算边界，封顶 45m；
 *   4. **单测零串扰**：`NODE_TEST_CONTEXT` 下默认绕过缓存（显式 `forceCacheInTest: true` 时可单测验证缓存行为），
 *      并提供 `clearV4MarketCacheForTest()` 供测试清理。
 */

import { normalizeSymbol, type Kline } from '@aq/shared';

import type { BinancePremiumIndex } from '../binance/types.js';
import type { MarketPort } from '../market/port.js';
import { getSharedMarketStreams } from '../radar/sharedMarketStreams.js';
import { V4_CARRY_FUNDING_WINDOW_MS, type FundingPoint } from './carrySleeve.js';

export const V4_TICKER_CACHE_TTL_MS = 60_000;
export const V4_PREMIUM_INDEX_CACHE_TTL_MS = 60_000;
export const V4_MAX_ALIGNED_CACHE_TTL_MS = 45 * 60_000;
/** 增量 K 线环形缓冲最大保留根数（覆盖冷启动 390 根 + 滚动增量缓冲）。 */
export const V4_KLINE_RING_MAX_BARS = 420;
/** 暖缓存增量刷新拉取根数（`limit=10` 在币安仅占 1 权重，相比 `limit=390` 的 2 权重直接腰斩 -50%）。 */
export const V4_KLINE_INCREMENTAL_LIMIT = 10;
/** 允许走增量拉取的最大缺失棒数上限（严格 `< 8` 根时用 `limit=10` 保底有重叠无缝拼接）。 */
export const V4_KLINE_INCREMENTAL_MAX_GAP_BARS = 8;

const FOUR_HOURS_MS = 4 * 3_600_000;
const ONE_HOUR_MS = 3_600_000;
const KLINE_4H_BOUNDARY_JITTER_MS = 15_000;
const KLINE_1H_BOUNDARY_JITTER_MS = 15_000;
const FUNDING_1H_SETTLE_OFFSET_MS = 8_000;

type Ticker24hRows = Awaited<ReturnType<MarketPort['ticker24h']>>;

/** 具备历史资金费查询能力的行情适配器结构扩展（币安与 Gate 均可选实现）。 */
export type FundingHistoryCapableMarket = MarketPort & {
  fundingRateHistory?: (
    symbol: string,
    startTime: number,
    endTime: number,
    limit?: number,
  ) => Promise<Array<{ fundingTime: number; fundingRate: number }>>;
};

export interface V4MarketCacheOptions {
  nowMs?: number;
  /** 强制跳过缓存（直打底层行情接口）。 */
  bypassCache?: boolean;
  /** 仅用于单测验证缓存/单飞/交易所隔离行为：在 `NODE_TEST_CONTEXT` 下仍启用缓存。 */
  forceCacheInTest?: boolean;
}

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

interface KlineCacheEntry extends CacheEntry<Kline[]> {
  /** 本条暖缓存已经覆盖到的请求深度（用于避免新币实际历史不足 limit 时反复冷拉）。 */
  requestedLimit: number;
}

const ticker24hCache = new Map<string, CacheEntry<Ticker24hRows>>();
const ticker24hInFlight = new Map<string, Promise<Ticker24hRows>>();

const premiumIndexCache = new Map<string, CacheEntry<BinancePremiumIndex[]>>();
const premiumIndexInFlight = new Map<string, Promise<BinancePremiumIndex[]>>();

const klines4hCache = new Map<string, KlineCacheEntry>();
const klines4hInFlight = new Map<string, Promise<Kline[]>>();

const klines1hCache = new Map<string, KlineCacheEntry>();
const klines1hInFlight = new Map<string, Promise<Kline[]>>();

const funding7dCache = new Map<string, CacheEntry<FundingPoint[]>>();
const funding7dInFlight = new Map<string, Promise<FundingPoint[]>>();

export function normalizeV4ExchangeKey(exchangeKey?: string | null): string {
  const raw = typeof exchangeKey === 'string' ? exchangeKey.trim().toLowerCase() : '';
  return raw || 'binance';
}

function symbolCacheKey(exchangeKey: string, symbol: string): string {
  const ex = normalizeV4ExchangeKey(exchangeKey);
  const sym = normalizeSymbol(symbol) || symbol.trim().toUpperCase();
  return `${ex}:${sym}`;
}

function shouldBypassCache(options?: V4MarketCacheOptions): boolean {
  if (options?.bypassCache) return true;
  if (options?.forceCacheInTest) return false;
  return Boolean(process.env.NODE_TEST_CONTEXT);
}

/**
 * 计算 4h K 线缓存过期时刻：对齐下一个 UTC 4h 收盘边界 + 15s 抖动，封顶 45 分钟。
 */
export function computeNext4hCacheExpiryMs(
  nowMs: number,
  jitterMs = KLINE_4H_BOUNDARY_JITTER_MS,
): number {
  const nextBoundary = (Math.floor(nowMs / FOUR_HOURS_MS) + 1) * FOUR_HOURS_MS + Math.max(0, jitterMs);
  return Math.min(nextBoundary, nowMs + V4_MAX_ALIGNED_CACHE_TTL_MS);
}

/**
 * 计算 1h K 线缓存过期时刻：对齐下一个 UTC 1h 收盘边界 + 15s 抖动，封顶 45 分钟。
 */
export function computeNext1hCacheExpiryMs(
  nowMs: number,
  jitterMs = KLINE_1H_BOUNDARY_JITTER_MS,
): number {
  const nextBoundary = (Math.floor(nowMs / ONE_HOUR_MS) + 1) * ONE_HOUR_MS + Math.max(0, jitterMs);
  return Math.min(nextBoundary, nowMs + V4_MAX_ALIGNED_CACHE_TTL_MS);
}

/**
 * 将增量 K 线按 `openTime` 去重合并进有界环形缓冲（升序排列，保留最新 `maxBars` 根）。
 */
export function mergeKlineRingBuffer(
  existing: readonly Kline[],
  incoming: readonly Kline[],
  maxBars = V4_KLINE_RING_MAX_BARS,
): Kline[] {
  const byOpenTime = new Map<number, Kline>();
  for (const bar of existing) {
    if (bar && Number.isFinite(bar.openTime) && bar.openTime > 0) {
      byOpenTime.set(bar.openTime, bar);
    }
  }
  for (const bar of incoming) {
    if (bar && Number.isFinite(bar.openTime) && bar.openTime > 0) {
      byOpenTime.set(bar.openTime, bar);
    }
  }
  const merged = [...byOpenTime.values()].sort((a, b) => a.openTime - b.openTime);
  const cap = Math.max(1, Math.floor(maxBars));
  return merged.length > cap ? merged.slice(-cap) : merged;
}

/**
 * 计算历史资金费缓存过期时刻：对齐下一个 UTC 整点 `:00:08` 结算边界，封顶 45 分钟。
 */
export function computeNext1hFundingCacheExpiryMs(
  nowMs: number,
  settleOffsetMs = FUNDING_1H_SETTLE_OFFSET_MS,
  maxTtlMs = V4_MAX_ALIGNED_CACHE_TTL_MS,
): number {
  const offset = Math.max(0, settleOffsetMs);
  const curHourBoundary = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS + offset;
  const nextBoundary = nowMs < curHourBoundary ? curHourBoundary : curHourBoundary + ONE_HOUR_MS;
  return Math.min(nextBoundary, nowMs + Math.max(1_000, maxTtlMs));
}

/**
 * 共享单飞拉取全市场 24h Ticker（按交易所隔离，60s TTL）。
 */
export async function fetchTicker24hShared(
  market: MarketPort,
  exchangeKey: string,
  options?: V4MarketCacheOptions,
): Promise<Ticker24hRows> {
  const nowMs = options?.nowMs ?? Date.now();
  if (shouldBypassCache(options)) {
    return market.ticker24h().catch(() => []);
  }
  const key = normalizeV4ExchangeKey(exchangeKey);
  const hit = ticker24hCache.get(key);
  if (hit && hit.expiresAtMs > nowMs && hit.value.length > 0) {
    return hit.value;
  }
  const inflight = ticker24hInFlight.get(key);
  if (inflight) return inflight;

  const req = market
    .ticker24h()
    .then((rows) => {
      if (rows.length > 0) {
        const storedAt = options?.nowMs ?? Date.now();
        ticker24hCache.set(key, {
          value: rows,
          expiresAtMs: storedAt + V4_TICKER_CACHE_TTL_MS,
        });
      }
      return rows;
    })
    .catch(() => [])
    .finally(() => {
      ticker24hInFlight.delete(key);
    });
  ticker24hInFlight.set(key, req);
  return req;
}

/**
 * 共享单飞拉取全市场标记价与资金费率快照（按交易所隔离，60s TTL；币安 live WS 就绪时 0 权重直读）。
 */
export async function fetchPremiumIndexShared(
  market: MarketPort,
  exchangeKey: string,
  options?: V4MarketCacheOptions,
): Promise<BinancePremiumIndex[]> {
  const nowMs = options?.nowMs ?? Date.now();
  const key = normalizeV4ExchangeKey(exchangeKey);
  if (shouldBypassCache(options)) {
    return market.premiumIndex().catch(() => []);
  }
  if (key === 'binance') {
    const wsRows = getSharedMarketStreams().toLivePremiumIndexRows(5_000, nowMs);
    if (wsRows.length >= 20) {
      return wsRows;
    }
  }
  const hit = premiumIndexCache.get(key);
  if (hit && hit.expiresAtMs > nowMs && hit.value.length > 0) {
    return hit.value;
  }
  const inflight = premiumIndexInFlight.get(key);
  if (inflight) return inflight;

  const req = market
    .premiumIndex()
    .then((rows) => {
      if (rows.length > 0) {
        const storedAt = options?.nowMs ?? Date.now();
        premiumIndexCache.set(key, {
          value: rows,
          expiresAtMs: storedAt + V4_PREMIUM_INDEX_CACHE_TTL_MS,
        });
      }
      return rows;
    })
    .catch(() => [])
    .finally(() => {
      premiumIndexInFlight.delete(key);
    });
  premiumIndexInFlight.set(key, req);
  return req;
}

async function fetchIntervalKlinesShared(
  market: MarketPort,
  exchangeKey: string,
  symbol: string,
  interval: '1h' | '4h',
  intervalMs: number,
  cache: Map<string, KlineCacheEntry>,
  inFlight: Map<string, Promise<Kline[]>>,
  computeExpiryMs: (nowMs: number) => number,
  options?: V4MarketCacheOptions & { limit?: number },
): Promise<Kline[]> {
  const limit = Math.max(10, Math.floor(options?.limit ?? 390));
  const nowMs = options?.nowMs ?? Date.now();
  const normSym = normalizeSymbol(symbol) || symbol;
  if (shouldBypassCache(options)) {
    return market.fetchClosedKlines(normSym, interval, limit);
  }

  const key = symbolCacheKey(exchangeKey, normSym);
  const hit = cache.get(key);
  if (hit && hit.expiresAtMs > nowMs && hit.value.length > 0 && (hit.value.length >= limit || hit.requestedLimit >= limit)) {
    return hit.value.length > limit ? hit.value.slice(-limit) : hit.value;
  }
  const inflight = inFlight.get(key);
  if (inflight) return inflight;

  const ringCap = Math.max(V4_KLINE_RING_MAX_BARS, limit);
  const canIncremental = (() => {
    if (!hit || hit.value.length < limit) return false;
    const lastBar = hit.value[hit.value.length - 1];
    if (!lastBar) return false;
    const lastEndMs =
      lastBar.closeTime > lastBar.openTime ? lastBar.closeTime : lastBar.openTime + intervalMs;
    const gapBars = Math.max(0, Math.floor((nowMs - lastEndMs) / intervalMs));
    return gapBars < V4_KLINE_INCREMENTAL_MAX_GAP_BARS;
  })();

  const req = (async (): Promise<Kline[]> => {
    if (canIncremental && hit) {
      const incoming = await market.fetchClosedKlines(normSym, interval, V4_KLINE_INCREMENTAL_LIMIT);
      const lastBar = hit.value[hit.value.length - 1]!;
      const hasUnexpectedGap =
        incoming.length > 0 && incoming[0]!.openTime > lastBar.openTime + intervalMs * 2;
      if (!hasUnexpectedGap) {
        const merged =
          incoming.length > 0 ? mergeKlineRingBuffer(hit.value, incoming, ringCap) : hit.value;
        const storedAt = options?.nowMs ?? Date.now();
        cache.set(key, {
          value: merged,
          expiresAtMs: computeExpiryMs(storedAt),
          requestedLimit: Math.max(hit.requestedLimit, limit),
        });
        return merged.length > limit ? merged.slice(-limit) : merged;
      }
    }

    const bars = await market.fetchClosedKlines(normSym, interval, limit);
    if (bars.length > 0) {
      const storedAt = options?.nowMs ?? Date.now();
      const ring = hit?.value.length
        ? mergeKlineRingBuffer(hit.value, bars, ringCap)
        : bars.length > ringCap
          ? bars.slice(-ringCap)
          : bars;
      cache.set(key, {
        value: ring,
        expiresAtMs: computeExpiryMs(storedAt),
        requestedLimit: Math.max(hit?.requestedLimit ?? 0, limit),
      });
      return ring.length > limit ? ring.slice(-limit) : ring;
    }
    return bars;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, req);
  return req;
}

/**
 * 共享单飞拉取单标的已收盘 4h K 线（按 `${exchangeKey}:${symbol}` 隔离，TTL 对齐 4h 边界 + 15s 封顶 45m；
 * 暖缓存命中且缺口 `< 8` 根时走 `limit=10` 增量环形缓冲刷新，节省 50% REST 权重）。
 */
export async function fetch4hKlinesShared(
  market: MarketPort,
  exchangeKey: string,
  symbol: string,
  options?: V4MarketCacheOptions & { limit?: number },
): Promise<Kline[]> {
  return fetchIntervalKlinesShared(
    market,
    exchangeKey,
    symbol,
    '4h',
    FOUR_HOURS_MS,
    klines4hCache,
    klines4hInFlight,
    computeNext4hCacheExpiryMs,
    options,
  );
}

/**
 * 共享单飞拉取单标的已收盘 1h K 线（按 `${exchangeKey}:${symbol}` 隔离，TTL 对齐 1h 边界 + 15s 封顶 45m；
 * 暖缓存命中且缺口 `< 8` 根时走 `limit=10` 增量环形缓冲刷新，节省 50% REST 权重）。
 */
export async function fetch1hKlinesShared(
  market: MarketPort,
  exchangeKey: string,
  symbol: string,
  options?: V4MarketCacheOptions & { limit?: number },
): Promise<Kline[]> {
  return fetchIntervalKlinesShared(
    market,
    exchangeKey,
    symbol,
    '1h',
    ONE_HOUR_MS,
    klines1hCache,
    klines1hInFlight,
    computeNext1hCacheExpiryMs,
    options,
  );
}

/**
 * 共享单飞拉取单标的近 7 日历史资金费（按 `${exchangeKey}:${symbol}` 隔离，TTL 对齐整点 `:00:08` 封顶 45m）。
 */
export async function fetch7dFundingShared(
  market: MarketPort,
  exchangeKey: string,
  symbol: string,
  options?: V4MarketCacheOptions & { windowMs?: number; limit?: number },
): Promise<FundingPoint[]> {
  const capable = market as FundingHistoryCapableMarket;
  if (typeof capable.fundingRateHistory !== 'function') return [];

  const nowMs = options?.nowMs ?? Date.now();
  const windowMs = options?.windowMs ?? V4_CARRY_FUNDING_WINDOW_MS + 12 * 3_600_000;
  const limit = Math.max(10, Math.floor(options?.limit ?? 200));
  const normSym = normalizeSymbol(symbol) || symbol;
  const startTime = nowMs - windowMs;

  if (shouldBypassCache(options)) {
    return capable.fundingRateHistory(normSym, startTime, nowMs, limit);
  }

  const key = symbolCacheKey(exchangeKey, normSym);
  const hit = funding7dCache.get(key);
  if (hit && hit.expiresAtMs > nowMs) {
    return hit.value;
  }
  const inflight = funding7dInFlight.get(key);
  if (inflight) return inflight;

  const req = capable
    .fundingRateHistory(normSym, startTime, nowMs, limit)
    .then((rows) => {
      const storedAt = options?.nowMs ?? Date.now();
      funding7dCache.set(key, {
        value: rows,
        expiresAtMs: computeNext1hFundingCacheExpiryMs(storedAt),
      });
      return rows;
    })
    .finally(() => {
      funding7dInFlight.delete(key);
    });
  funding7dInFlight.set(key, req);
  return req;
}

/** 有界并发映射工具（默认 4 并发，避免突发 REST 权重尖峰）。 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        out[idx] = await worker(items[idx]!);
      }
    },
  );
  await Promise.all(runners);
  return out;
}

/** 清空所有 V4 共享行情缓存（仅供单测清理状态）。 */
export function clearV4MarketCacheForTest(): void {
  ticker24hCache.clear();
  ticker24hInFlight.clear();
  premiumIndexCache.clear();
  premiumIndexInFlight.clear();
  klines4hCache.clear();
  klines4hInFlight.clear();
  klines1hCache.clear();
  klines1hInFlight.clear();
  funding7dCache.clear();
  funding7dInFlight.clear();
}
