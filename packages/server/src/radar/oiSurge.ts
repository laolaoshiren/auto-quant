/**
 * 限流安全版全市场 OI 飙升榜（`packages/server/src/radar/oiSurge.ts`）
 *
 * 设计红线与架构：
 *   - **严禁**调用高权重 `/futures/data/openInterestHist` 轮询全市场（防止触发币安 `-1003` 限流风暴）；
 *   - 仅后台错峰轮询低权重 `/fapi/v1/openInterest?symbol=...`（每币 weight 1），
 *     严格限制在 `Vol24h >= $10M` 的 Top 80–100 个流动非稳定币 USDT 永续合约；
 *   - 滑动 60 秒窗口硬限速 `<= 25 weight/min`（默认 2.5s 间隔错峰单币轮询 = 24 req/min）；
 *   - 单请求走 `fetchGuarded` + 3s 超时 + Fail-Open，有界内存（< 3 MB）。
 */

import { isNonCryptoAsset, isStableBaseAsset, normalizeSymbol } from '@aq/shared';

import type { BinanceEndpoints } from '../binance/endpoints.js';
import { fetchGuarded } from '../llm/http.js';
import { createLogger } from '../logger.js';

const log = createLogger('radar:oiSurge');

/* -------------------------------------------------------------------------- */
/*  Constants & Public Types                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_OI_SURGE_REST_BASE = 'https://fapi.binance.com';
export const OI_SURGE_MIN_QUOTE_VOLUME_24H = 10_000_000;
export const OI_SURGE_MAX_UNIVERSE_SYMBOLS = 100;
export const OI_SURGE_MAX_WEIGHT_PER_MINUTE = 25;
export const OI_SURGE_DEFAULT_POLL_INTERVAL_MS = 2_500;
export const OI_SURGE_TIMEOUT_MS = 3_000;

const FIFTEEN_MIN_MS = 15 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const TWO_HOURS_MS = 2 * ONE_HOUR_MS;
const FRESH_SAMPLE_MAX_AGE_MS = 15 * 60_000;
const MAX_TRACKED_SYMBOLS = 120;
const MAX_SAMPLES_PER_SYMBOL = 32;
const ONE_MINUTE_MS = 60_000;

export interface OiSurgeUniverseRow {
  symbol: string;
  quoteVolume24h: number;
  price?: number;
}

export interface OiSurgeSignal {
  symbol: string;
  oi: number;
  oiUsd: number | null;
  surge15mPct: number | null;
  surge1hPct: number | null;
  surgeScore: number;
  updatedAtMs: number;
}

export interface OiSurgeSnapshot {
  symbol: string;
  oi: number;
  oiUsd: number | null;
  surge15mPct: number | null;
  surge1hPct: number | null;
  sampleCount: number;
  updatedAtMs: number;
}

export interface OiSurgeQueryOptions {
  /** 返回最多多少个 OI 飙升标的（默认 8）。 */
  limit?: number;
  /** 近 15m OI 增幅阈值（%，默认 3.0）。 */
  minSurge15mPct?: number;
  /** 近 1h OI 增幅阈值（%，默认 6.0）。 */
  minSurge1hPct?: number;
  /** 当前时间戳（ms，缺省用 `Date.now()`）。 */
  nowMs?: number;
}

export interface OiSurgeFetchResponse {
  ok: boolean;
  status?: number;
  json(): Promise<unknown>;
}

export type OiSurgeFetchFn = (url: string, init?: RequestInit) => Promise<OiSurgeFetchResponse>;

export interface OiSurgePollerOptions {
  restBase?: string;
  pollIntervalMs?: number;
  maxWeightPerMinute?: number;
  maxUniverseSymbols?: number;
  minQuoteVolume24h?: number;
  timeoutMs?: number;
  fetchImpl?: OiSurgeFetchFn;
  now?: () => number;
}

export interface OiSurgeStatus {
  running: boolean;
  universeSize: number;
  trackedSymbols: number;
  totalSamples: number;
  weightUsedLastMinute: number;
  lastSampleAtMs: number;
  lastErrorCount: number;
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function toFinitePositive(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function findReferenceSample(
  samples: readonly OiSample[],
  latestTs: number,
  targetAgoMs: number,
  minAgoMs: number,
  maxAgoMs: number,
): OiSample | null {
  let best: OiSample | null = null;
  let bestDist = Infinity;
  const targetTs = latestTs - targetAgoMs;
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const s = samples[i]!;
    const ago = latestTs - s.ts;
    if (ago < minAgoMs) continue;
    if (ago > maxAgoMs) break;
    const dist = Math.abs(s.ts - targetTs);
    if (dist < bestDist) {
      bestDist = dist;
      best = s;
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/*  1. Pure In-Memory OI Surge Rolling-Sample Tracker                          */
/* -------------------------------------------------------------------------- */

interface OiSample {
  ts: number;
  oi: number;
  oiUsd: number | null;
}

/**
 * 纯内存 OI 滚动增幅追踪器（零 I/O、有界内存，支持离线单元测试）。
 * 以合约张数 `oi` 计算增幅，避免纯价格波动制造假 OI 飙升。
 */
export class OiSurgeTracker {
  private readonly samplesBySymbol = new Map<string, OiSample[]>();
  private lastSampleAtMs = 0;

  ingestSample(
    symbol: string,
    oi: number,
    tsMs = Date.now(),
    price?: number | null,
  ): void {
    const norm = normalizeSymbol(symbol);
    if (!norm.endsWith('USDT')) return;
    if (isStableBaseAsset(norm) || isNonCryptoAsset(norm)) return;
    if (!Number.isFinite(oi) || oi <= 0) return;
    if (!Number.isFinite(tsMs) || tsMs <= 0) return;

    const oiUsd =
      price !== undefined && price !== null && Number.isFinite(price) && price > 0
        ? round2(oi * price)
        : null;

    let list = this.samplesBySymbol.get(norm);
    if (!list) {
      if (this.samplesBySymbol.size >= MAX_TRACKED_SYMBOLS) {
        this.evictOldestSymbol();
      }
      list = [];
      this.samplesBySymbol.set(norm, list);
    }

    if (list.length === 0 || tsMs > list[list.length - 1]!.ts) {
      list.push({ ts: tsMs, oi, oiUsd });
    } else if (tsMs === list[list.length - 1]!.ts) {
      list[list.length - 1] = { ts: tsMs, oi, oiUsd };
    } else {
      let insertAt = list.length;
      while (insertAt > 0 && list[insertAt - 1]!.ts > tsMs) {
        insertAt -= 1;
      }
      list.splice(insertAt, 0, { ts: tsMs, oi, oiUsd });
    }

    if (list.length > MAX_SAMPLES_PER_SYMBOL) {
      list.splice(0, list.length - MAX_SAMPLES_PER_SYMBOL);
    }
    if (tsMs > this.lastSampleAtMs) {
      this.lastSampleAtMs = tsMs;
    }
  }

  private evictOldestSymbol(): void {
    let oldestSym: string | null = null;
    let oldestTs = Infinity;
    for (const [sym, list] of this.samplesBySymbol) {
      const latest = list.length > 0 ? list[list.length - 1]!.ts : 0;
      if (latest < oldestTs) {
        oldestTs = latest;
        oldestSym = sym;
      }
    }
    if (oldestSym !== null) {
      this.samplesBySymbol.delete(oldestSym);
    }
  }

  prune(nowMs = Date.now()): void {
    const cutoff = nowMs - TWO_HOURS_MS;
    for (const [sym, list] of this.samplesBySymbol) {
      let firstKeep = 0;
      while (firstKeep < list.length && list[firstKeep]!.ts < cutoff) {
        firstKeep += 1;
      }
      if (firstKeep > 0) {
        list.splice(0, firstKeep);
      }
      if (list.length === 0) {
        this.samplesBySymbol.delete(sym);
      }
    }
  }

  getSnapshot(symbol: string, nowMs = Date.now()): OiSurgeSnapshot | null {
    const norm = normalizeSymbol(symbol);
    const list = this.samplesBySymbol.get(norm);
    if (!list || list.length === 0) return null;
    const latest = list[list.length - 1]!;
    if (nowMs - latest.ts > FRESH_SAMPLE_MAX_AGE_MS || latest.ts > nowMs + 60_000) {
      return null;
    }

    const ref15 = findReferenceSample(
      list,
      latest.ts,
      FIFTEEN_MIN_MS,
      8 * 60_000,
      25 * 60_000,
    );
    const ref1h = findReferenceSample(
      list,
      latest.ts,
      ONE_HOUR_MS,
      40 * 60_000,
      80 * 60_000,
    );

    const surge15mPct =
      ref15 && ref15.oi > 0 ? round2(((latest.oi - ref15.oi) / ref15.oi) * 100) : null;
    const surge1hPct =
      ref1h && ref1h.oi > 0 ? round2(((latest.oi - ref1h.oi) / ref1h.oi) * 100) : null;

    return {
      symbol: norm,
      oi: latest.oi,
      oiUsd: latest.oiUsd,
      surge15mPct,
      surge1hPct,
      sampleCount: list.length,
      updatedAtMs: latest.ts,
    };
  }

  getTopSurgeSignals(options: OiSurgeQueryOptions = {}): OiSurgeSignal[] {
    const limit = Math.max(1, Math.floor(options.limit ?? 8));
    const min15m = options.minSurge15mPct ?? 3.0;
    const min1h = options.minSurge1hPct ?? 6.0;
    const nowMs = options.nowMs ?? Date.now();
    const out: OiSurgeSignal[] = [];

    for (const sym of this.samplesBySymbol.keys()) {
      if (!sym.endsWith('USDT')) continue;
      if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;
      const snap = this.getSnapshot(sym, nowMs);
      if (!snap) continue;
      const hit15 = snap.surge15mPct !== null && snap.surge15mPct >= min15m;
      const hit1h = snap.surge1hPct !== null && snap.surge1hPct >= min1h;
      if (!hit15 && !hit1h) continue;

      const score = Math.max(
        (snap.surge15mPct ?? 0) * 1.6,
        snap.surge1hPct ?? 0,
      );
      out.push({
        symbol: snap.symbol,
        oi: snap.oi,
        oiUsd: snap.oiUsd,
        surge15mPct: snap.surge15mPct,
        surge1hPct: snap.surge1hPct,
        surgeScore: round2(score),
        updatedAtMs: snap.updatedAtMs,
      });
    }

    out.sort((a, b) => {
      if (b.surgeScore !== a.surgeScore) return b.surgeScore - a.surgeScore;
      return a.symbol.localeCompare(b.symbol);
    });
    return out.slice(0, limit);
  }

  getTopSurgeSymbols(options: OiSurgeQueryOptions = {}): string[] {
    return this.getTopSurgeSignals(options).map((s) => s.symbol);
  }

  getStats(): { trackedSymbols: number; totalSamples: number; lastSampleAtMs: number } {
    let totalSamples = 0;
    for (const list of this.samplesBySymbol.values()) {
      totalSamples += list.length;
    }
    return {
      trackedSymbols: this.samplesBySymbol.size,
      totalSamples,
      lastSampleAtMs: this.lastSampleAtMs,
    };
  }

  clear(): void {
    this.samplesBySymbol.clear();
    this.lastSampleAtMs = 0;
  }
}

/* -------------------------------------------------------------------------- */
/*  2. Staggered Low-Weight Poller (<= 25 weight/min) + Process Singleton      */
/* -------------------------------------------------------------------------- */

interface RawOpenInterestResponse {
  symbol?: string;
  openInterest?: string | number;
  time?: number;
}

export class OiSurgePoller {
  readonly tracker = new OiSurgeTracker();
  private restBase: string;
  private readonly pollIntervalMs: number;
  private readonly maxWeightPerMinute: number;
  private readonly maxUniverseSymbols: number;
  private readonly minQuoteVolume24h: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: OiSurgeFetchFn;
  private readonly nowFn: () => number;

  private universe: string[] = [];
  private priceBySymbol = new Map<string, number>();
  private cursor = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private inFlight = false;
  private requestTimestamps: number[] = [];
  private lastPruneAtMs = 0;
  private lastErrorCount = 0;

  constructor(options: OiSurgePollerOptions = {}) {
    this.restBase = (options.restBase ?? DEFAULT_OI_SURGE_REST_BASE).replace(/\/+$/, '');
    this.maxWeightPerMinute = Math.max(
      1,
      Math.min(OI_SURGE_MAX_WEIGHT_PER_MINUTE, Math.floor(options.maxWeightPerMinute ?? 24)),
    );
    const minSafeInterval = Math.ceil(ONE_MINUTE_MS / this.maxWeightPerMinute);
    this.pollIntervalMs = Math.max(
      minSafeInterval,
      Math.floor(options.pollIntervalMs ?? OI_SURGE_DEFAULT_POLL_INTERVAL_MS),
    );
    this.maxUniverseSymbols = Math.max(
      1,
      Math.min(OI_SURGE_MAX_UNIVERSE_SYMBOLS, Math.floor(options.maxUniverseSymbols ?? OI_SURGE_MAX_UNIVERSE_SYMBOLS)),
    );
    this.minQuoteVolume24h = Math.max(
      0,
      options.minQuoteVolume24h ?? OI_SURGE_MIN_QUOTE_VOLUME_24H,
    );
    this.timeoutMs = Math.max(100, options.timeoutMs ?? OI_SURGE_TIMEOUT_MS);
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) => fetchGuarded(url, init ?? {}) as Promise<OiSurgeFetchResponse>);
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** 更新错峰轮询候选池：仅保留 `Vol24h >= $10M` 的 Top 80–100 流动非稳定币/加密永续合约。 */
  updateUniverse(rows: readonly OiSurgeUniverseRow[]): void {
    const dedup = new Map<string, { quoteVolume24h: number; price?: number }>();
    for (const row of rows) {
      if (!row || typeof row.symbol !== 'string') continue;
      const sym = normalizeSymbol(row.symbol);
      if (!sym.endsWith('USDT')) continue;
      if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;
      if (!Number.isFinite(row.quoteVolume24h) || row.quoteVolume24h < this.minQuoteVolume24h) {
        continue;
      }
      const existing = dedup.get(sym);
      if (!existing || row.quoteVolume24h > existing.quoteVolume24h) {
        dedup.set(sym, { quoteVolume24h: row.quoteVolume24h, price: row.price });
      }
    }

    const sorted = [...dedup.entries()]
      .sort((a, b) => {
        if (b[1].quoteVolume24h !== a[1].quoteVolume24h) {
          return b[1].quoteVolume24h - a[1].quoteVolume24h;
        }
        return a[0].localeCompare(b[0]);
      })
      .slice(0, this.maxUniverseSymbols);

    this.universe = sorted.map(([sym]) => sym);
    const nextPrices = new Map<string, number>();
    for (const [sym, info] of sorted) {
      if (info.price !== undefined && Number.isFinite(info.price) && info.price > 0) {
        nextPrices.set(sym, info.price);
      }
    }
    this.priceBySymbol = nextPrices;
    if (this.cursor >= this.universe.length) {
      this.cursor = 0;
    }
  }

  private pruneWindow(nowMs: number): void {
    const cutoff = nowMs - ONE_MINUTE_MS;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0]! <= cutoff) {
      this.requestTimestamps.shift();
    }
  }

  /**
   * 尝试执行一次单标的低权重 `/fapi/v1/openInterest?symbol=...`（weight 1）轮询。
   * 若当前 60s 滑动窗已达上限（≤ 25 weight/min）或宇宙为空，则直接跳过返回 `false`。
   */
  async pollNext(): Promise<boolean> {
    if (this.inFlight || this.universe.length === 0) return false;
    if (process.env.AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH === 'true') return false;

    const nowMs = this.nowFn();
    this.pruneWindow(nowMs);
    if (this.requestTimestamps.length >= this.maxWeightPerMinute) {
      return false;
    }

    const symbol = this.universe[this.cursor % this.universe.length]!;
    this.cursor = (this.cursor + 1) % this.universe.length;
    this.requestTimestamps.push(nowMs);
    this.inFlight = true;

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      // 严禁改用 /futures/data/openInterestHist（高权重易引发 -1003 风暴）
      const url = `${this.restBase}/fapi/v1/openInterest?symbol=${encodeURIComponent(symbol)}`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      if (!res || !res.ok) {
        this.lastErrorCount += 1;
        return false;
      }
      const data = (await res.json()) as RawOpenInterestResponse;
      const oi = toFinitePositive(data?.openInterest);
      if (oi === null) return false;
      const ts =
        typeof data?.time === 'number' && Number.isFinite(data.time) && data.time > 0
          ? data.time
          : this.nowFn();
      this.tracker.ingestSample(symbol, oi, ts, this.priceBySymbol.get(symbol) ?? null);
      if (nowMs - this.lastPruneAtMs >= 5 * ONE_MINUTE_MS) {
        this.tracker.prune(nowMs);
        this.lastPruneAtMs = nowMs;
      }
      return true;
    } catch {
      this.lastErrorCount += 1;
      return false;
    } finally {
      clearTimeout(abortTimer);
      this.inFlight = false;
    }
  }

  start(endpoints?: BinanceEndpoints): void {
    if (this.running) return;
    if (endpoints?.rest) {
      this.restBase = endpoints.rest.replace(/\/+$/, '');
    }
    this.running = true;
    this.timer = setInterval(() => {
      void this.pollNext();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    log.info(
      `[oi-surge] 限流安全 OI 飙升榜已启动（/fapi/v1/openInterest · ≤${this.maxWeightPerMinute} weight/min · 上限 ${this.maxUniverseSymbols} 标的）`,
    );
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getTopSurgeSignals(options: OiSurgeQueryOptions = {}): OiSurgeSignal[] {
    return this.tracker.getTopSurgeSignals(options);
  }

  getTopSurgeSymbols(options: OiSurgeQueryOptions = {}): string[] {
    return this.tracker.getTopSurgeSymbols(options);
  }

  getStatus(): OiSurgeStatus {
    const nowMs = this.nowFn();
    this.pruneWindow(nowMs);
    const stats = this.tracker.getStats();
    return {
      running: this.running,
      universeSize: this.universe.length,
      trackedSymbols: stats.trackedSymbols,
      totalSamples: stats.totalSamples,
      weightUsedLastMinute: this.requestTimestamps.length,
      lastSampleAtMs: stats.lastSampleAtMs,
      lastErrorCount: this.lastErrorCount,
    };
  }

  clear(): void {
    this.universe = [];
    this.priceBySymbol.clear();
    this.cursor = 0;
    this.requestTimestamps = [];
    this.lastPruneAtMs = 0;
    this.lastErrorCount = 0;
    this.tracker.clear();
  }
}

const sharedOiSurge = new OiSurgePoller();

/** 获取进程级共享 OI 飙升榜单例。 */
export function getSharedOiSurge(): OiSurgePoller {
  return sharedOiSurge;
}

/** 启动进程级共享限流安全 OI 飙升榜轮询器。 */
export function startSharedOiSurge(endpoints?: BinanceEndpoints): void {
  sharedOiSurge.start(endpoints);
}

/** 停止进程级共享 OI 飙升榜轮询器。 */
export function stopSharedOiSurge(): void {
  sharedOiSurge.stop();
}
