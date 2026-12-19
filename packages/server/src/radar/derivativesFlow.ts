/**
 * P2.2 真实衍生品流模块（`packages/server/src/radar/derivativesFlow.ts`）
 *
 * 纯公共数据源（无需 API Key），全程优雅降级、绝不阻塞交易主链路：
 *   1. Binance 永续公开强平流 WS（`wss://fstream.binance.com/ws/!forceOrder@arr`）：
 *      滑动统计各标的近 1h / 4h 多头强平额 `longLiqUsd` 与空头强平额 `shortLiqUsd`、总强平笔数，
 *      内置 `ResilientStream` 自动重连与有界内存清理；
 *   2. Binance 公开 REST 大户多空持仓比（`/futures/data/topLongShortPositionRatio?symbol=...&period=15m&limit=4`）、
 *      全市场散户账户多空比（`/futures/data/globalLongShortAccountRatio?symbol=...&period=15m&limit=4`）
 *      与主动买卖量比（`/futures/data/takerlongshortRatio?symbol=...&period=15m&limit=4`）：
 *      14 分钟 TTL 缓存 + 3 秒超时静默降级 `null` + 支持单元测试 mock 注入；
 *   3. `formatDerivativesFlowLine(flow)` 单行紧凑格式化，合成「聪明钱 vs 散户背离」结论供 Prompt 与看板展示。
 */

import { isNonCryptoAsset, isStableBaseAsset, normalizeSymbol } from '@aq/shared';

import { buildMarketStreamUrl, type BinanceEndpoints } from '../binance/endpoints.js';
import { ResilientStream, type StreamState } from '../binance/ws.js';
import { fetchGuarded } from '../llm/http.js';
import { createLogger } from '../logger.js';

const log = createLogger('radar:derivativesFlow');

/* -------------------------------------------------------------------------- */
/*  Constants & Public Types                                                   */
/* -------------------------------------------------------------------------- */

export const FORCE_ORDER_WS_URL = 'wss://fstream.binance.com/ws/!forceOrder@arr';
export const DEFAULT_FUTURES_DATA_REST_BASE = 'https://fapi.binance.com';
/** Step 4 REST 缓存寿命（14m：保证每轮 15m 周期主扫描刷新最新全量比例）。 */
export const DERIVATIVES_FLOW_CACHE_TTL_MS = 14 * 60_000;
/** Step 3 / 异动唤醒只读内存暖缓存窗（20m：跨轮次衔接防 Step 3 因 15m 间隔刚过期而丢尽大户/买卖比）。 */
export const DERIVATIVES_FLOW_WARM_CACHE_TTL_MS = 20 * 60_000;
export const DERIVATIVES_FLOW_ERROR_TTL_MS = 60_000;
export const DERIVATIVES_FLOW_TIMEOUT_MS = 3_000;

const ONE_HOUR_MS = 60 * 60_000;
const FOUR_HOURS_MS = 4 * ONE_HOUR_MS;
const PRUNE_INTERVAL_MS = 5 * 60_000;
const MAX_EVENTS_PER_SYMBOL = 2_000;
const MAX_TRACKED_SYMBOLS = 500;
const MAX_CACHE_ENTRIES = 250;

/** Binance `!forceOrder@arr` 单条强平推送帧。 */
export interface BinanceForceOrderItem {
  e?: string;
  E?: number;
  o: {
    s: string;
    /** `SELL` = 多头被强平卖出；`BUY` = 空头被强平买入平空。 */
    S: 'BUY' | 'SELL' | string;
    o?: string;
    f?: string;
    q: string | number;
    p: string | number;
    ap?: string | number;
    X?: string;
    l?: string | number;
    z?: string | number;
    T?: number;
  };
}

export type LiquidationDominance = 'short_squeeze' | 'long_flush' | 'balanced';

export interface LiquidationWindowStats {
  longLiqUsd: number;
  shortLiqUsd: number;
  totalLiqUsd: number;
  count: number;
  dominant: LiquidationDominance;
}

export interface LiquidationWindowSnapshot {
  symbol: string;
  window1h: LiquidationWindowStats;
  window4h: LiquidationWindowStats;
  updatedAtMs: number;
}

export interface TopTraderPositionRatio {
  ratio: number;
  /** 最新 15m 样本相对窗口首根（约 1h 前）的变化量。 */
  delta: number | null;
  longAccountPct: number | null;
  shortAccountPct: number | null;
  timestampMs: number;
}

export interface TakerLongShortRatio {
  buySellRatio: number;
  /** 最新 15m 样本相对窗口首根（约 1h 前）的变化量。 */
  delta: number | null;
  buyVol: number | null;
  sellVol: number | null;
  timestampMs: number;
}

export interface GlobalLongShortAccountRatio {
  ratio: number;
  /** 最新 15m 样本相对窗口首根（约 1h 前）的变化量。 */
  delta: number | null;
  longAccountPct: number | null;
  shortAccountPct: number | null;
  timestampMs: number;
}

export type SmartMoneyRetailDivergence =
  | 'bullish_divergence'
  | 'bearish_divergence'
  | 'aligned'
  | 'neutral';

export interface TopLiquidationSymbolsOptions {
  /** 返回最多多少个强平活跃标的（默认 10）。 */
  limit?: number;
  /** 近 1h 总强平额下限（USDT，默认 50,000）。 */
  minTotalUsd1h?: number;
  /** 当前时间戳（ms，缺省用 `Date.now()`）。 */
  nowMs?: number;
}

export interface SymbolDerivativesFlow {
  symbol: string;
  liquidations: LiquidationWindowSnapshot | null;
  topTraderPositionRatio: TopTraderPositionRatio | null;
  /** 全市场散户账户多空比（可选，保持对旧夹具向后兼容）。 */
  globalLongShortRatio?: GlobalLongShortAccountRatio | null;
  takerLongShortRatio: TakerLongShortRatio | null;
  fetchedAtMs: number;
}

export interface DerivativesFlowFetchResponse {
  ok: boolean;
  status?: number;
  json(): Promise<unknown>;
}

export type DerivativesFlowFetchFn = (
  url: string,
  init?: RequestInit,
) => Promise<DerivativesFlowFetchResponse>;

export interface DerivativesFlowClientOptions {
  restBase?: string;
  ttlMs?: number;
  errorTtlMs?: number;
  timeoutMs?: number;
  fetchImpl?: DerivativesFlowFetchFn;
  now?: () => number;
}

export interface DerivativesFlowProvider {
  getSymbolFlow(symbol: string, nowMs?: number): Promise<SymbolDerivativesFlow | null>;
}

export interface ForceOrderStreamStatus {
  running: boolean;
  streamState: StreamState;
  trackedSymbols: number;
  totalEventsBuffered: number;
  eventsReceived: number;
  lastEventAtMs: number;
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function toFiniteNum(v: string | number | undefined | null): number {
  if (v === undefined || v === null) return NaN;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function formatCompactUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0';
  if (usd >= 1_000_000_000) return `$${(usd / 1_000_000_000).toFixed(2)}B`;
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(0)}K`;
  return `$${Math.round(usd)}`;
}

function classifyDominance(longLiqUsd: number, shortLiqUsd: number): LiquidationDominance {
  const total = longLiqUsd + shortLiqUsd;
  if (total < 50_000) return 'balanced';
  if (shortLiqUsd >= longLiqUsd * 1.5 && shortLiqUsd > 0) return 'short_squeeze';
  if (longLiqUsd >= shortLiqUsd * 1.5 && longLiqUsd > 0) return 'long_flush';
  return 'balanced';
}

/* -------------------------------------------------------------------------- */
/*  1. Pure In-Memory Liquidation Sliding-Window Tracker                       */
/* -------------------------------------------------------------------------- */

interface LiquidationEventRecord {
  ts: number;
  side: 'long' | 'short';
  usd: number;
}

/**
 * 纯内存强平流滑动窗口追踪器（零 I/O，支持离线单元测试）。
 * 按标的保留近 4 小时强平明细，实时聚合 1h / 4h 多空强平额与总笔数，并自动清理过期数据。
 */
export class ForceOrderLiquidationTracker {
  private readonly eventsBySymbol = new Map<string, LiquidationEventRecord[]>();
  private eventsReceived = 0;
  private lastEventAtMs = 0;
  private lastPruneAtMs = 0;

  /** 吞入单条或批量 `!forceOrder@arr` 事件。 */
  ingest(
    payload: BinanceForceOrderItem | readonly BinanceForceOrderItem[],
    fallbackNowMs = Date.now(),
  ): void {
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || !item.o || typeof item.o.s !== 'string') continue;
      const symbol = normalizeSymbol(item.o.s);
      if (!symbol.endsWith('USDT')) continue;
      if (isStableBaseAsset(symbol) || isNonCryptoAsset(symbol)) continue;

      const rawSide = String(item.o.S ?? '').toUpperCase();
      // 币安强平语义：SELL = 强平多头仓位，BUY = 强平空头仓位
      const liqSide: 'long' | 'short' | null =
        rawSide === 'SELL' ? 'long' : rawSide === 'BUY' ? 'short' : null;
      if (!liqSide) continue;

      const avgPrice = toFiniteNum(item.o.ap);
      const orderPrice = toFiniteNum(item.o.p);
      const price = avgPrice > 0 ? avgPrice : orderPrice;
      const filledQty = toFiniteNum(item.o.z);
      const lastQty = toFiniteNum(item.o.l);
      const origQty = toFiniteNum(item.o.q);
      const qty = filledQty > 0 ? filledQty : lastQty > 0 ? lastQty : origQty;
      if (!(price > 0) || !(qty > 0)) continue;

      const usd = price * qty;
      if (!Number.isFinite(usd) || usd <= 0) continue;

      const ts =
        typeof item.o.T === 'number' && Number.isFinite(item.o.T) && item.o.T > 0
          ? item.o.T
          : typeof item.E === 'number' && Number.isFinite(item.E) && item.E > 0
            ? item.E
            : fallbackNowMs;

      // 忽略超出 4h 窗口的陈旧事件
      if (fallbackNowMs - ts > FOUR_HOURS_MS) continue;

      let list = this.eventsBySymbol.get(symbol);
      if (!list) {
        if (this.eventsBySymbol.size >= MAX_TRACKED_SYMBOLS) {
          this.evictOldestSymbol();
        }
        list = [];
        this.eventsBySymbol.set(symbol, list);
      }
      if (list.length === 0 || ts >= list[list.length - 1]!.ts) {
        list.push({ ts, side: liqSide, usd });
      } else {
        // 乱序帧按时间升序插回队列，确保 prune() 二分/线性前缀清理与 evictOldestSymbol() 始终精确
        let insertAt = list.length;
        while (insertAt > 0 && list[insertAt - 1]!.ts > ts) {
          insertAt -= 1;
        }
        list.splice(insertAt, 0, { ts, side: liqSide, usd });
      }
      if (list.length > MAX_EVENTS_PER_SYMBOL) {
        list.splice(0, list.length - MAX_EVENTS_PER_SYMBOL);
      }
      this.eventsReceived += 1;
      if (ts > this.lastEventAtMs) this.lastEventAtMs = ts;
    }

    if (fallbackNowMs - this.lastPruneAtMs >= PRUNE_INTERVAL_MS) {
      this.prune(fallbackNowMs);
      this.lastPruneAtMs = fallbackNowMs;
    }
  }

  /** 清理超过 4 小时的过期强平记录并回收空标的。 */
  prune(nowMs = Date.now()): void {
    const cutoff4h = nowMs - FOUR_HOURS_MS;
    for (const [sym, list] of this.eventsBySymbol) {
      let firstKeep = 0;
      while (firstKeep < list.length && list[firstKeep]!.ts < cutoff4h) {
        firstKeep += 1;
      }
      if (firstKeep > 0) {
        list.splice(0, firstKeep);
      }
      if (list.length === 0) {
        this.eventsBySymbol.delete(sym);
      }
    }
  }

  private evictOldestSymbol(): void {
    let oldestSym: string | null = null;
    let oldestTs = Infinity;
    for (const [sym, list] of this.eventsBySymbol) {
      const latest = list.length > 0 ? list[list.length - 1]!.ts : 0;
      if (latest < oldestTs) {
        oldestTs = latest;
        oldestSym = sym;
      }
    }
    if (oldestSym !== null) {
      this.eventsBySymbol.delete(oldestSym);
    }
  }

  /** 获取单个标的近 1h / 4h 的强平聚合快照；若近 4h 无强平记录返回 `null`。 */
  getSnapshot(symbol: string, nowMs = Date.now()): LiquidationWindowSnapshot | null {
    const norm = normalizeSymbol(symbol);
    const list = this.eventsBySymbol.get(norm);
    if (!list || list.length === 0) return null;

    const cutoff1h = nowMs - ONE_HOUR_MS;
    const cutoff4h = nowMs - FOUR_HOURS_MS;

    let long1h = 0;
    let short1h = 0;
    let count1h = 0;
    let long4h = 0;
    let short4h = 0;
    let count4h = 0;
    let latestTs = 0;
    let expiredPrefix = 0;

    for (let i = 0; i < list.length; i += 1) {
      const ev = list[i]!;
      if (ev.ts < cutoff4h) {
        if (expiredPrefix === i) expiredPrefix = i + 1;
        continue;
      }
      if (ev.ts > nowMs + 60_000) continue;
      count4h += 1;
      if (ev.side === 'long') long4h += ev.usd;
      else short4h += ev.usd;
      if (ev.ts >= cutoff1h) {
        count1h += 1;
        if (ev.side === 'long') long1h += ev.usd;
        else short1h += ev.usd;
      }
      if (ev.ts > latestTs) latestTs = ev.ts;
    }

    if (expiredPrefix > 0) {
      list.splice(0, expiredPrefix);
      if (list.length === 0) {
        this.eventsBySymbol.delete(norm);
        return null;
      }
    }

    if (count4h === 0) return null;

    const rLong1h = round2(long1h);
    const rShort1h = round2(short1h);
    const rLong4h = round2(long4h);
    const rShort4h = round2(short4h);

    return {
      symbol: norm,
      window1h: {
        longLiqUsd: rLong1h,
        shortLiqUsd: rShort1h,
        totalLiqUsd: round2(rLong1h + rShort1h),
        count: count1h,
        dominant: classifyDominance(rLong1h, rShort1h),
      },
      window4h: {
        longLiqUsd: rLong4h,
        shortLiqUsd: rShort4h,
        totalLiqUsd: round2(rLong4h + rShort4h),
        count: count4h,
        dominant: classifyDominance(rLong4h, rShort4h),
      },
      updatedAtMs: latestTs || nowMs,
    };
  }

  /**
   * 零额外网络请求：直接复用 `!forceOrder@arr` 滑动窗，按近 1h 总强平额降序返回活跃加密标的列表。
   */
  getTopLiquidationSymbols(options: TopLiquidationSymbolsOptions = {}): string[] {
    const limit = Math.max(1, Math.floor(options.limit ?? 10));
    const minTotalUsd1h = Math.max(0, options.minTotalUsd1h ?? 50_000);
    const nowMs = options.nowMs ?? Date.now();
    const ranked: Array<{ symbol: string; totalLiqUsd: number }> = [];

    for (const sym of [...this.eventsBySymbol.keys()]) {
      if (!sym.endsWith('USDT')) continue;
      if (isStableBaseAsset(sym) || isNonCryptoAsset(sym)) continue;
      const snap = this.getSnapshot(sym, nowMs);
      if (!snap) continue;
      const total = snap.window1h.totalLiqUsd;
      if (Number.isFinite(total) && total > 0 && total >= minTotalUsd1h) {
        ranked.push({ symbol: sym, totalLiqUsd: total });
      }
    }

    ranked.sort((a, b) => {
      if (b.totalLiqUsd !== a.totalLiqUsd) return b.totalLiqUsd - a.totalLiqUsd;
      return a.symbol.localeCompare(b.symbol);
    });
    return ranked.slice(0, limit).map((item) => item.symbol);
  }

  getStats(): {
    trackedSymbols: number;
    totalEventsBuffered: number;
    eventsReceived: number;
    lastEventAtMs: number;
  } {
    let totalEventsBuffered = 0;
    for (const list of this.eventsBySymbol.values()) {
      totalEventsBuffered += list.length;
    }
    return {
      trackedSymbols: this.eventsBySymbol.size,
      totalEventsBuffered,
      eventsReceived: this.eventsReceived,
      lastEventAtMs: this.lastEventAtMs,
    };
  }

  clear(): void {
    this.eventsBySymbol.clear();
    this.eventsReceived = 0;
    this.lastEventAtMs = 0;
    this.lastPruneAtMs = 0;
  }
}

/* -------------------------------------------------------------------------- */
/*  2. Resilient ForceOrder WS Stream                                          */
/* -------------------------------------------------------------------------- */

export class BinanceForceOrderStream {
  readonly tracker = new ForceOrderLiquidationTracker();
  private stream: ResilientStream | null = null;
  private running = false;

  /**
   * 启动公开强平流 WS（无需 API Key，失败或断线静默降级、绝不抛错影响主链路）。
   * 未传 `endpoints` 时默认连接 `wss://fstream.binance.com/ws/!forceOrder@arr`。
   */
  async start(endpoints?: BinanceEndpoints): Promise<void> {
    if (this.running) return;
    this.running = true;
    const url = endpoints
      ? buildMarketStreamUrl(endpoints, ['!forceOrder@arr'])
      : FORCE_ORDER_WS_URL;
    const label = endpoints?.label ?? '币安公开强平流';

    const stream = new ResilientStream({
      name: 'force-order',
      url: () => url,
      watchedStreams: () => ['!forceOrder@arr'],
      // 强平流是事件驱动的，平静行情可能数分钟无推送，按空闲事件流处理避免误判重连风暴
      stalenessWindowMs: 10 * 60_000,
      idleSilenceExpected: true,
      onData: (_streamName, payload) => {
        if (payload && typeof payload === 'object') {
          this.tracker.ingest(payload as BinanceForceOrderItem | readonly BinanceForceOrderItem[]);
        }
      },
      onStateChange: (state, detail) => {
        if (state === 'live') {
          log.info(`[force-order] 全市场公开强平流已就绪（${label}）`);
        } else if (state === 'reconnecting') {
          log.debug(`[force-order] 强平流重连中（${detail}），期间静默降级`);
        }
      },
    });
    this.stream = stream;
    try {
      await stream.start();
    } catch (error) {
      log.warn(`[force-order] 启动失败（不影响交易主链路，静默降级）：${(error as Error).message}`);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    const prev = this.stream;
    this.stream = null;
    if (prev) {
      await prev.stop().catch(() => undefined);
    }
  }

  getSnapshot(symbol: string, nowMs = Date.now()): LiquidationWindowSnapshot | null {
    return this.tracker.getSnapshot(symbol, nowMs);
  }

  getTopLiquidationSymbols(options: TopLiquidationSymbolsOptions = {}): string[] {
    return this.tracker.getTopLiquidationSymbols(options);
  }

  getStatus(): ForceOrderStreamStatus {
    const stats = this.tracker.getStats();
    return {
      running: this.running,
      streamState: this.stream?.currentState ?? 'idle',
      ...stats,
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  3. Public REST Fetcher (5m TTL Cache + 3s Timeout + Mock Injection)        */
/* -------------------------------------------------------------------------- */

interface RawTopPositionRow {
  symbol?: string;
  longShortRatio?: string | number;
  longAccount?: string | number;
  shortAccount?: string | number;
  timestamp?: number;
}

interface RawTakerRatioRow {
  buySellRatio?: string | number;
  buyVol?: string | number;
  sellVol?: string | number;
  timestamp?: number;
}

interface CachedRestFlow {
  topTraderPositionRatio: TopTraderPositionRatio | null;
  globalLongShortRatio: GlobalLongShortAccountRatio | null;
  takerLongShortRatio: TakerLongShortRatio | null;
  fetchedAtMs: number;
  expiresAtMs: number;
  warmUntilMs: number;
}

export class DerivativesFlowRestClient {
  private readonly restBase: string;
  private readonly ttlMs: number;
  private readonly warmTtlMs: number;
  private readonly errorTtlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: DerivativesFlowFetchFn;
  private readonly nowFn: () => number;
  private readonly cache = new Map<string, CachedRestFlow>();
  private readonly inFlight = new Map<string, Promise<CachedRestFlow>>();

  constructor(options: DerivativesFlowClientOptions = {}) {
    this.restBase = (options.restBase ?? DEFAULT_FUTURES_DATA_REST_BASE).replace(/\/+$/, '');
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DERIVATIVES_FLOW_CACHE_TTL_MS);
    this.warmTtlMs =
      options.ttlMs !== undefined
        ? this.ttlMs
        : Math.max(this.ttlMs, DERIVATIVES_FLOW_WARM_CACHE_TTL_MS);
    this.errorTtlMs = Math.max(1_000, options.errorTtlMs ?? DERIVATIVES_FLOW_ERROR_TTL_MS);
    this.timeoutMs = Math.max(100, options.timeoutMs ?? DERIVATIVES_FLOW_TIMEOUT_MS);
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) => fetchGuarded(url, init ?? {}) as Promise<DerivativesFlowFetchResponse>);
    this.nowFn = options.now ?? (() => Date.now());
  }

  private async fetchJsonWithTimeout(url: string): Promise<unknown | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      if (!res || !res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private parseTopPositionRatio(raw: unknown): TopTraderPositionRatio | null {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const rows = (raw as RawTopPositionRow[])
      .map((r) => ({
        ratio: toFiniteNum(r?.longShortRatio),
        longAccount: toFiniteNum(r?.longAccount),
        shortAccount: toFiniteNum(r?.shortAccount),
        ts: typeof r?.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : 0,
      }))
      .filter((r) => Number.isFinite(r.ratio) && r.ratio > 0)
      .sort((a, b) => a.ts - b.ts);

    if (rows.length === 0) return null;
    const latest = rows[rows.length - 1]!;
    const earliest = rows[0]!;
    const delta = rows.length >= 2 ? round3(latest.ratio - earliest.ratio) : null;

    return {
      ratio: round3(latest.ratio),
      delta,
      longAccountPct: Number.isFinite(latest.longAccount) ? round2(latest.longAccount * 100) : null,
      shortAccountPct: Number.isFinite(latest.shortAccount) ? round2(latest.shortAccount * 100) : null,
      timestampMs: latest.ts,
    };
  }

  private parseTakerLongShortRatio(raw: unknown): TakerLongShortRatio | null {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const rows = (raw as RawTakerRatioRow[])
      .map((r) => ({
        buySellRatio: toFiniteNum(r?.buySellRatio),
        buyVol: toFiniteNum(r?.buyVol),
        sellVol: toFiniteNum(r?.sellVol),
        ts: typeof r?.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : 0,
      }))
      .filter((r) => Number.isFinite(r.buySellRatio) && r.buySellRatio > 0)
      .sort((a, b) => a.ts - b.ts);

    if (rows.length === 0) return null;
    const latest = rows[rows.length - 1]!;
    const earliest = rows[0]!;
    const delta = rows.length >= 2 ? round3(latest.buySellRatio - earliest.buySellRatio) : null;

    return {
      buySellRatio: round3(latest.buySellRatio),
      delta,
      buyVol: Number.isFinite(latest.buyVol) ? round2(latest.buyVol) : null,
      sellVol: Number.isFinite(latest.sellVol) ? round2(latest.sellVol) : null,
      timestampMs: latest.ts,
    };
  }

  async getRestMetrics(
    symbol: string,
    nowMs = this.nowFn(),
  ): Promise<{
    topTraderPositionRatio: TopTraderPositionRatio | null;
    globalLongShortRatio: GlobalLongShortAccountRatio | null;
    takerLongShortRatio: TakerLongShortRatio | null;
    fetchedAtMs: number;
  }> {
    const norm = normalizeSymbol(symbol);
    const cached = this.cache.get(norm);
    if (cached && cached.expiresAtMs > nowMs) {
      return {
        topTraderPositionRatio: cached.topTraderPositionRatio,
        globalLongShortRatio: cached.globalLongShortRatio,
        takerLongShortRatio: cached.takerLongShortRatio,
        fetchedAtMs: cached.fetchedAtMs,
      };
    }

    const existingPromise = this.inFlight.get(norm);
    if (existingPromise) {
      const entry = await existingPromise;
      return {
        topTraderPositionRatio: entry.topTraderPositionRatio,
        globalLongShortRatio: entry.globalLongShortRatio,
        takerLongShortRatio: entry.takerLongShortRatio,
        fetchedAtMs: entry.fetchedAtMs,
      };
    }

    const work = (async (): Promise<CachedRestFlow> => {
      const qs = `symbol=${encodeURIComponent(norm)}&period=15m&limit=4`;
      const [topRaw, globalRaw, takerRaw] = await Promise.all([
        this.fetchJsonWithTimeout(`${this.restBase}/futures/data/topLongShortPositionRatio?${qs}`),
        this.fetchJsonWithTimeout(`${this.restBase}/futures/data/globalLongShortAccountRatio?${qs}`),
        this.fetchJsonWithTimeout(`${this.restBase}/futures/data/takerlongshortRatio?${qs}`),
      ]);

      const topTraderPositionRatio = this.parseTopPositionRatio(topRaw);
      const globalLongShortRatio = this.parseTopPositionRatio(globalRaw);
      const takerLongShortRatio = this.parseTakerLongShortRatio(takerRaw);
      const hasData =
        topTraderPositionRatio !== null ||
        globalLongShortRatio !== null ||
        takerLongShortRatio !== null;
      const doneMs = this.nowFn();
      const entry: CachedRestFlow = {
        topTraderPositionRatio,
        globalLongShortRatio,
        takerLongShortRatio,
        fetchedAtMs: doneMs,
        expiresAtMs: doneMs + (hasData ? this.ttlMs : this.errorTtlMs),
        warmUntilMs: doneMs + (hasData ? this.warmTtlMs : this.errorTtlMs),
      };

      if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(norm)) {
        const firstKey = this.cache.keys().next().value;
        if (firstKey !== undefined) this.cache.delete(firstKey);
      }
      this.cache.set(norm, entry);
      return entry;
    })();

    this.inFlight.set(norm, work);
    try {
      const entry = await work;
      return {
        topTraderPositionRatio: entry.topTraderPositionRatio,
        globalLongShortRatio: entry.globalLongShortRatio,
        takerLongShortRatio: entry.takerLongShortRatio,
        fetchedAtMs: entry.fetchedAtMs,
      };
    } finally {
      this.inFlight.delete(norm);
    }
  }

  peekCachedRestMetrics(
    symbol: string,
    nowMs = this.nowFn(),
  ): {
    topTraderPositionRatio: TopTraderPositionRatio | null;
    globalLongShortRatio: GlobalLongShortAccountRatio | null;
    takerLongShortRatio: TakerLongShortRatio | null;
    fetchedAtMs: number;
  } | null {
    const norm = normalizeSymbol(symbol);
    const cached = this.cache.get(norm);
    if (!cached || cached.warmUntilMs <= nowMs) return null;
    return {
      topTraderPositionRatio: cached.topTraderPositionRatio,
      globalLongShortRatio: cached.globalLongShortRatio,
      takerLongShortRatio: cached.takerLongShortRatio,
      fetchedAtMs: cached.fetchedAtMs,
    };
  }

  clearCache(): void {
    this.cache.clear();
  }
}

/* -------------------------------------------------------------------------- */
/*  4. Combined Service + Compact Formatter + Process Singleton                */
/* -------------------------------------------------------------------------- */

export class DerivativesFlowService implements DerivativesFlowProvider {
  readonly forceOrderStream: BinanceForceOrderStream;
  readonly restClient: DerivativesFlowRestClient;

  constructor(options: DerivativesFlowClientOptions = {}) {
    this.forceOrderStream = new BinanceForceOrderStream();
    this.restClient = new DerivativesFlowRestClient(options);
  }

  async start(endpoints?: BinanceEndpoints): Promise<void> {
    await this.forceOrderStream.start(endpoints);
  }

  async stop(): Promise<void> {
    await this.forceOrderStream.stop();
  }

  getTopLiquidationSymbols(options: TopLiquidationSymbolsOptions = {}): string[] {
    return this.forceOrderStream.getTopLiquidationSymbols(options);
  }

  async getSymbolFlow(
    symbol: string,
    nowMs = Date.now(),
    options: { skipRest?: boolean } = {},
  ): Promise<SymbolDerivativesFlow | null> {
    const norm = normalizeSymbol(symbol);
    const liquidations = this.forceOrderStream.getSnapshot(norm, nowMs);
    if (options.skipRest) {
      // 只读未过期的暖内存缓存、绝不发 REST 请求，避免初筛阶段浪费权重同时让已缓存的大户/散户/买卖比进入 AI500 评分
      const cachedRest = this.restClient.peekCachedRestMetrics(norm, nowMs);
      const topRatio = cachedRest?.topTraderPositionRatio ?? null;
      const globalRatio = cachedRest?.globalLongShortRatio ?? null;
      const takerRatio = cachedRest?.takerLongShortRatio ?? null;
      if (!liquidations && !topRatio && !globalRatio && !takerRatio) return null;
      return {
        symbol: norm,
        liquidations,
        topTraderPositionRatio: topRatio,
        ...(globalRatio !== null ? { globalLongShortRatio: globalRatio } : {}),
        takerLongShortRatio: takerRatio,
        fetchedAtMs: cachedRest?.fetchedAtMs ?? nowMs,
      };
    }

    const rest = await this.restClient.getRestMetrics(norm, nowMs).catch(() => ({
      topTraderPositionRatio: null,
      globalLongShortRatio: null,
      takerLongShortRatio: null,
      fetchedAtMs: nowMs,
    }));

    if (
      !liquidations &&
      !rest.topTraderPositionRatio &&
      !rest.globalLongShortRatio &&
      !rest.takerLongShortRatio
    ) {
      return null;
    }

    return {
      symbol: norm,
      liquidations,
      topTraderPositionRatio: rest.topTraderPositionRatio,
      ...(rest.globalLongShortRatio !== null
        ? { globalLongShortRatio: rest.globalLongShortRatio }
        : {}),
      takerLongShortRatio: rest.takerLongShortRatio,
      fetchedAtMs: rest.fetchedAtMs,
    };
  }
}

/**
 * 合成「大户（聪明钱）持仓比 vs 全市场散户账户比」背离信号（纯函数零 I/O）。
 */
export function classifySmartMoneyDivergence(
  topTrader: TopTraderPositionRatio | null | undefined,
  globalRetail: GlobalLongShortAccountRatio | null | undefined,
): SmartMoneyRetailDivergence {
  if (!topTrader || !globalRetail) return 'neutral';
  const t = topTrader.ratio;
  const g = globalRetail.ratio;
  if (!Number.isFinite(t) || !Number.isFinite(g) || t <= 0 || g <= 0) return 'neutral';

  const td = topTrader.delta !== null && Number.isFinite(topTrader.delta) ? topTrader.delta : null;
  const gd =
    globalRetail.delta !== null && Number.isFinite(globalRetail.delta) ? globalRetail.delta : null;

  const bullOpposing =
    (t >= 1.15 && g <= 0.95) ||
    (t >= 1.2 && g <= 1.0 && t - g >= 0.35) ||
    (td !== null && gd !== null && td >= 0.1 && gd <= -0.1 && t > g);
  if (bullOpposing) return 'bullish_divergence';

  const bearOpposing =
    (t <= 0.95 && g >= 1.15) ||
    (t <= 1.0 && g >= 1.2 && g - t >= 0.35) ||
    (td !== null && gd !== null && td <= -0.1 && gd >= 0.1 && g > t);
  if (bearOpposing) return 'bearish_divergence';

  if ((t >= 1.1 && g >= 1.1) || (t <= 0.9 && g <= 0.9)) return 'aligned';
  return 'neutral';
}

/**
 * 将单个标的的衍生品流指标压缩为单行文本，供 Prompt / 审计看板直接引用。
 * 示例：`强平1h 多$1.2M/空$3.8M(轧空) · 大户多空比 1.62(+0.08) · 主动买卖比 1.18(+0.06)`
 * 当所有子项均缺失时返回 `null`。
 */
export function formatDerivativesFlowLine(flow: SymbolDerivativesFlow | null | undefined): string | null {
  if (!flow) return null;
  const parts: string[] = [];

  if (flow.liquidations) {
    const w1 = flow.liquidations.window1h;
    const w4 = flow.liquidations.window4h;
    const pick = w1.totalLiqUsd > 0 ? { label: '1h', stats: w1 } : w4.totalLiqUsd > 0 ? { label: '4h', stats: w4 } : null;
    if (pick) {
      const domTag =
        pick.stats.dominant === 'short_squeeze'
          ? '(轧空)'
          : pick.stats.dominant === 'long_flush'
            ? '(多杀多)'
            : '';
      parts.push(
        `强平${pick.label} 多${formatCompactUsd(pick.stats.longLiqUsd)}/空${formatCompactUsd(pick.stats.shortLiqUsd)}${domTag}`,
      );
    }
  }

  if (flow.topTraderPositionRatio) {
    const { ratio, delta } = flow.topTraderPositionRatio;
    const deltaText =
      delta !== null && Number.isFinite(delta)
        ? `(${delta >= 0 ? '+' : ''}${delta.toFixed(2)})`
        : '';
    parts.push(`大户多空比 ${ratio.toFixed(2)}${deltaText}`);
  }

  if (flow.globalLongShortRatio) {
    const { ratio, delta } = flow.globalLongShortRatio;
    const deltaText =
      delta !== null && Number.isFinite(delta)
        ? `(${delta >= 0 ? '+' : ''}${delta.toFixed(2)})`
        : '';
    parts.push(`散户多空比 ${ratio.toFixed(2)}${deltaText}`);
  }

  const divergence = classifySmartMoneyDivergence(
    flow.topTraderPositionRatio,
    flow.globalLongShortRatio,
  );
  if (divergence === 'bullish_divergence') {
    parts.push('聪明钱多/散户空(看多背离)');
  } else if (divergence === 'bearish_divergence') {
    parts.push('聪明钱空/散户多(看空背离)');
  }

  if (flow.takerLongShortRatio) {
    const { buySellRatio, delta } = flow.takerLongShortRatio;
    const deltaText =
      delta !== null && Number.isFinite(delta)
        ? `(${delta >= 0 ? '+' : ''}${delta.toFixed(2)})`
        : '';
    parts.push(`主动买卖比 ${buySellRatio.toFixed(2)}${deltaText}`);
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

const sharedDerivativesFlow = new DerivativesFlowService();

/** 获取进程级共享衍生品流单例（全服仅 1 条 `!forceOrder@arr` WS 连接 + 共享 5m REST 缓存）。 */
export function getSharedDerivativesFlow(): DerivativesFlowService {
  return sharedDerivativesFlow;
}

/** 获取进程级共享强平流 WS 单例（便捷别名，供生命周期挂载）。 */
export function getSharedForceOrderStream(): BinanceForceOrderStream {
  return sharedDerivativesFlow.forceOrderStream;
}

/** 启动进程级共享强平流 WS（非阻塞，失败不影响交易主链路）。 */
export async function startSharedDerivativesFlow(endpoints?: BinanceEndpoints): Promise<void> {
  await sharedDerivativesFlow.start(endpoints);
}

/** 优雅关闭进程级共享强平流 WS。 */
export async function stopSharedDerivativesFlow(): Promise<void> {
  await sharedDerivativesFlow.stop();
}
