/**
 * AutoQuant V5 — 进程级零 REST 权重共享行情与订单推送总线（`packages/server/src/radar/sharedMarketStreams.ts`）
 *
 * 三大核心能力（单进程共享，支持 10–12 台 V5 机器人 0 `418/429` 运行）：
 *   1. **0-Weight `!markPrice@arr@1s` 标记价 + 资金费率缓存**：
 *      实时缓存全市场 400+ USDT-M 永续合约的 `markPrice`、`indexPrice`、`nextFundingRate`、`nextFundingTime`，
 *      供 `BinanceBroker.getMarkPrice()`、`fetchPremiumIndexShared()` 与资金费时钟排序零权重读取；
 *   2. **引用计数定向 `@bookTicker` 盘口管理（严格封顶 `<= 65` 路）**：
 *      仅按需订阅活跃调仓/持仓标的的 `<sym>@bookTicker`（绝不使用全市场 `!bookTicker` 防止 JSON.parse CPU 飙升），
 *      通过 `acquireBookTickers(ownerId, symbols)` / `releaseBookTickers(ownerId)` 自动增减引用计数与动态 `SUBSCRIBE`/`UNSUBSCRIBE`；
 *   3. **实时 `OrderFillBus`（桥接 `BinanceUserDataStream.onOrderUpdate`）**：
 *      实盘 Maker-First 挂单在 WS `ORDER_TRADE_UPDATE` 到达后 `< 50ms` 内直接唤醒，零 `GET /fapi/v1/order` 轮询；
 *      手续费严格经 `isSettlementAsset(o.N)` 过滤（绝不将 BNB 等非结算资产混入 USDT 手续费）。
 *
 * 单测与离线环境安全守卫：
 *   在 `NODE_TEST_CONTEXT` / `NODE_ENV=test` / `AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH=true` 下绝不建立任何真实外连 WS，
 *   但保留全部内存状态与 `ingest*` / `publishOrderUpdate` 方法以支持确定性离线单元测试。
 */

import WebSocket from 'ws';
import { normalizeSymbol } from '@aq/shared';

import {
  buildMarketStreamUrl,
  resolveEndpoints,
  type BinanceEndpoints,
} from '../binance/endpoints.js';
import { isSettlementAsset } from '../binance/income.js';
import type { BookTickerSnapshot } from '../binance/market.js';
import type {
  BinanceOrderSide,
  BinanceOrderStatus,
  BinancePremiumIndex,
  BinanceWsOrderTradeEvent,
} from '../binance/types.js';
import { ResilientStream, type StreamState } from '../binance/ws.js';
import { createLogger } from '../logger.js';

// 复用已注册在 LOG_SCOPE_LABELS 的 scope（遵循 domain.test.ts P2 #11 守卫）。
const log = createLogger('binance:ws');

/* -------------------------------------------------------------------------- */
/*  Constants & Types                                                          */
/* -------------------------------------------------------------------------- */

/** 定向 `@bookTicker` 单连接严格上限（避免 CPU 过载，覆盖 45-65 活跃标的）。 */
export const MAX_TARGETED_BOOK_TICKER_STREAMS = 65;
export const DEFAULT_MARK_PRICE_MAX_AGE_MS = 5_000;
export const DEFAULT_BOOK_TICKER_MAX_AGE_MS = 5_000;

const STALE_CACHE_PRUNE_MS = 5 * 60_000;
const STALE_CACHE_TTL_MS = 30 * 60_000;
const ORDER_BUS_CACHE_TTL_MS = 5 * 60_000;
const ORDER_BUS_MAX_ENTRIES_PER_TRADER = 500;

const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'FILLED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
  'EXPIRED_IN_MATCH',
]);

/** Binance `!markPrice@arr@1s` 单条原始帧结构。 */
export interface BinanceMarkPriceItem {
  e?: string;
  E?: number;
  s: string;
  p: string | number;
  i?: string | number;
  P?: string | number;
  r?: string | number;
  T?: number;
}

/** Binance `<symbol>@bookTicker` 单条原始帧结构。 */
export interface BinanceBookTickerWsItem {
  e?: string;
  u?: number;
  E?: number;
  T?: number;
  s: string;
  b: string | number;
  B: string | number;
  a: string | number;
  A: string | number;
}

/** 缓存的标的最新标记价与下一次资金费率信息（0 REST 权重）。 */
export interface MarkPriceInfo {
  symbol: string;
  markPrice: number;
  indexPrice: number;
  estimatedSettlePrice: number;
  nextFundingRate: number;
  /** 与 `BinancePremiumIndex.lastFundingRate` 同义的数值口径。 */
  lastFundingRate: number;
  nextFundingTime: number;
  eventTimeMs: number;
  updatedAtMs: number;
}

/** 标的一段时间窗口内的标记价极值水位（供模拟盘与实盘 `STOP_MARKET` 1:1 同步触发，0 REST 权重）。 */
export interface MarkPriceRangeWindow {
  symbol: string;
  minMark: number;
  maxMark: number;
  lastMark: number;
  samples: number;
  firstAtMs: number;
  updatedAtMs: number;
}

interface MarkHistoryRing {
  times: Float64Array;
  prices: Float64Array;
  head: number;
  count: number;
}

/** 单标的合并槽位：把原 4 次哈希查找（rawCache / markBySymbol / ring / listeners）折叠为 1 次 Map 查找。 */
interface MarkSymbolSlot {
  symbol: string;
  info: MarkPriceInfo;
  ring: MarkHistoryRing;
  listeners: Set<(info: MarkPriceInfo) => void> | null;
}

/** 每标的保留最近 90 秒 1s 标记价样本（400 币总内存 < 600 KB，零每秒 GC 分配）。 */
export const MARK_HISTORY_RING_CAPACITY = 90;
/** 缓存的实时盘口 BBO 快照（扩展自 `BookTickerSnapshot`，含单调序列号）。 */
export interface SharedBookTickerSnapshot extends BookTickerSnapshot {
  symbol: string;
  bidPrice: number;
  bidQty: number;
  askPrice: number;
  askQty: number;
  eventTimeMs: number;
  updatedAtMs: number;
  seq: number;
}

/** 归一化后的订单推送事件（由 `OrderFillBus` 聚合结算资产手续费后分发）。 */
export interface OrderFillUpdate {
  traderId: number;
  symbol: string;
  orderId: string;
  clientOrderId: string;
  side: BinanceOrderSide;
  status: BinanceOrderStatus;
  executionType: string;
  origQty: number;
  executedQty: number;
  avgPrice: number;
  lastFilledQty: number;
  lastFilledPrice: number;
  /** 仅累加结算资产（USDT/USDC 等，经 `isSettlementAsset` 校验）的累计成交手续费。 */
  settlementCommission: number;
  /** 非结算资产手续费（例如 BNB 抵扣），独立记录绝不混入 USDT `fee`。 */
  foreignCommissions: Record<string, number>;
  hasForeignCommission: boolean;
  isMaker: boolean;
  terminal: boolean;
  eventTimeMs: number;
  raw: BinanceWsOrderTradeEvent;
}

export interface SharedMarketStreamsStatus {
  running: boolean;
  disabled: boolean;
  markStreamState: StreamState;
  bookTickerStreamState: StreamState;
  cachedMarkSymbols: number;
  cachedBookTickerSymbols: number;
  subscribedBookTickerCount: number;
  bookTickerOwners: number;
  markFramesReceived: number;
  bookTickerFramesReceived: number;
}

/**
 * 判定当前进程是否禁止自动建立公开行情 WS 连接（单测或显式离线模式）。
 */
export function isSharedMarketStreamsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    Boolean(env.NODE_TEST_CONTEXT) ||
    env.NODE_ENV === 'test' ||
    env.AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH === 'true'
  );
}

function toFiniteNum(value: string | number | undefined | null): number {
  if (value === undefined || value === null) return Number.NaN;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : Number.NaN;
}

/* -------------------------------------------------------------------------- */
/*  Dynamic Subscription ResilientStream Subclass                              */
/* -------------------------------------------------------------------------- */

class DynamicSubscriptionStream extends ResilientStream {
  /** 在连接 OPEN 状态下向币安发送动态 SUBSCRIBE / UNSUBSCRIBE JSON 指令。 */
  sendJson(payload: unknown): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      log.debug(`[${this.options.name}] 动态订阅指令发送失败：${(error as Error).message}`);
      return false;
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  OrderFillBus (Bridged from BinanceUserDataStream.onOrderUpdate)            */
/* -------------------------------------------------------------------------- */

interface OrderBusEntry {
  update: OrderFillUpdate;
  seenTradeIds: Set<string>;
  updatedAtMs: number;
}

interface OrderTerminalWaiter {
  resolve: (update: OrderFillUpdate | null) => void;
  cleanup: () => void;
}

/**
 * 实盘订单终态推送总线（进程内共享，按 `traderId` 严格隔离）。
 *
 * `BinanceUserDataStream.onOrderUpdate` 收到 `ORDER_TRADE_UPDATE` 后直接调用
 * `publishOrderUpdate(traderId, event)`，唤醒挂在 `waitForOrderTerminal` 上的
 * Maker-First 协程（延迟 `< 50ms`，零 REST 轮询权重）。
 */
export class OrderFillBus {
  private readonly entriesByKey = new Map<string, OrderBusEntry>();
  private readonly keyByOrderId = new Map<string, string>();
  private readonly terminalWaiters = new Map<string, Set<OrderTerminalWaiter>>();
  private readonly updateListeners = new Map<string, Set<(update: OrderFillUpdate) => void>>();
  private readonly managedOrderKeys = new Map<number, Set<string>>();
  private readonly userStreamLiveByTrader = new Map<number, boolean>();

  private clientKey(traderId: number, clientOrderId: string): string {
    return `${traderId}:c:${clientOrderId}`;
  }

  private orderIdKey(traderId: number, orderId: string): string {
    return `${traderId}:i:${orderId}`;
  }

  /** 标记指定机器人的 Binance User Data WS 是否处于 `live` 状态（用于决定是否跳过 REST 轮询）。 */
  setUserStreamLive(traderId: number, live: boolean): void {
    this.userStreamLiveByTrader.set(traderId, live);
  }

  isUserStreamLive(traderId: number): boolean {
    return this.userStreamLiveByTrader.get(traderId) === true;
  }

  /** 标记某笔挂单正由 Smart Execution 2.0 主动托管（用于抑制冗余 `scheduleFillReconcile`）。 */
  markOrderManaged(traderId: number, orderId: string, clientOrderId?: string): void {
    let set = this.managedOrderKeys.get(traderId);
    if (!set) {
      set = new Set<string>();
      this.managedOrderKeys.set(traderId, set);
    }
    if (orderId) set.add(`i:${orderId}`);
    if (clientOrderId) set.add(`c:${clientOrderId}`);
  }

  unmarkOrderManaged(traderId: number, orderId: string, clientOrderId?: string): void {
    const set = this.managedOrderKeys.get(traderId);
    if (!set) return;
    if (orderId) set.delete(`i:${orderId}`);
    if (clientOrderId) set.delete(`c:${clientOrderId}`);
    if (set.size === 0) this.managedOrderKeys.delete(traderId);
  }

  isOrderManaged(traderId: number, orderIdOrClientOrderId: string): boolean {
    const set = this.managedOrderKeys.get(traderId);
    if (!set || !orderIdOrClientOrderId) return false;
    return set.has(`i:${orderIdOrClientOrderId}`) || set.has(`c:${orderIdOrClientOrderId}`);
  }

  /**
   * 写入一条来自 `BinanceUserDataStream` 的 `ORDER_TRADE_UPDATE` 事件，
   * 累加结算资产手续费并即时唤醒所有匹配等待者。
   */
  publishOrderUpdate(traderId: number, event: BinanceWsOrderTradeEvent): OrderFillUpdate | null {
    if (!event || event.e !== 'ORDER_TRADE_UPDATE' || !event.o) return null;
    const o = event.o;
    const symbol = normalizeSymbol(o.s) || String(o.s ?? '').toUpperCase();
    const orderId = o.i !== undefined && o.i !== null ? String(o.i) : '';
    const clientOrderId = typeof o.c === 'string' ? o.c : '';
    if (!symbol || (!clientOrderId && !orderId)) return null;

    const primaryKey = clientOrderId
      ? this.clientKey(traderId, clientOrderId)
      : this.orderIdKey(traderId, orderId);
    const idKey = orderId ? this.orderIdKey(traderId, orderId) : '';
    const existing = this.entriesByKey.get(primaryKey) ?? (idKey ? this.entriesByKey.get(this.keyByOrderId.get(idKey) ?? '') : undefined);

    const origQty = Math.max(0, toFiniteNum(o.q) || 0);
    const executedQty = Math.max(0, toFiniteNum(o.z) || 0);
    const avgPrice = Math.max(0, toFiniteNum(o.ap) || 0);
    const lastFilledQty = Math.max(0, toFiniteNum(o.l) || 0);
    const lastFilledPrice = Math.max(0, toFiniteNum(o.L) || 0);
    const status = o.X;
    const fullyExecuted = origQty > 0 && executedQty >= origQty * (1 - 1e-9);
    const terminal = TERMINAL_ORDER_STATUSES.has(status) || fullyExecuted;

    const seenTradeIds = existing ? existing.seenTradeIds : new Set<string>();
    let settlementCommission = existing ? existing.update.settlementCommission : 0;
    const foreignCommissions: Record<string, number> = existing
      ? { ...existing.update.foreignCommissions }
      : {};
    let hasForeignCommission = existing ? existing.update.hasForeignCommission : false;

    const rawFeeAmt = toFiniteNum(o.n);
    const feeAsset = typeof o.N === 'string' && o.N.trim().length > 0 ? o.N.trim().toUpperCase() : undefined;
    const tradeIdStr = o.t !== undefined && o.t !== null && String(o.t) !== '0' ? String(o.t) : '';
    const isTradeFill = o.x === 'TRADE' || lastFilledQty > 0;
    const isNewTradeFee =
      isTradeFill &&
      Number.isFinite(rawFeeAmt) &&
      rawFeeAmt > 0 &&
      (tradeIdStr === '' || !seenTradeIds.has(tradeIdStr));

    if (isNewTradeFee) {
      if (tradeIdStr) seenTradeIds.add(tradeIdStr);
      // 严格按 §2.5 / foreignFeeGuard 纪律仅将结算资产计入 settlementCommission
      if (isSettlementAsset(feeAsset)) {
        settlementCommission += rawFeeAmt;
      } else {
        const foreignKey = feeAsset ?? 'UNKNOWN';
        foreignCommissions[foreignKey] = (foreignCommissions[foreignKey] ?? 0) + rawFeeAmt;
        hasForeignCommission = true;
      }
    }

    const eventTimeMs =
      typeof event.T === 'number' && Number.isFinite(event.T) && event.T > 0
        ? event.T
        : typeof event.E === 'number' && Number.isFinite(event.E) && event.E > 0
          ? event.E
          : Date.now();

    const update: OrderFillUpdate = {
      traderId,
      symbol,
      orderId,
      clientOrderId,
      side: o.S,
      status,
      executionType: String(o.x ?? ''),
      origQty,
      executedQty: Math.max(existing?.update.executedQty ?? 0, executedQty),
      avgPrice: avgPrice > 0 ? avgPrice : existing?.update.avgPrice ?? 0,
      lastFilledQty,
      lastFilledPrice,
      settlementCommission,
      foreignCommissions,
      hasForeignCommission,
      isMaker: Boolean(o.m),
      terminal,
      eventTimeMs,
      raw: event,
    };

    const nowMs = Date.now();
    this.entriesByKey.set(primaryKey, { update, seenTradeIds, updatedAtMs: nowMs });
    if (idKey) {
      this.keyByOrderId.set(idKey, primaryKey);
    }
    this.pruneTraderEntries(traderId, nowMs);

    const lookupKeys = [primaryKey];
    if (idKey && idKey !== primaryKey) lookupKeys.push(idKey);

    for (const k of lookupKeys) {
      const listeners = this.updateListeners.get(k);
      if (listeners) {
        for (const fn of [...listeners]) {
          try {
            fn(update);
          } catch {
            /* 单个监听器异常绝不影响其它订阅者 */
          }
        }
      }
    }

    if (terminal) {
      for (const k of lookupKeys) {
        const waiters = this.terminalWaiters.get(k);
        if (!waiters || waiters.size === 0) continue;
        this.terminalWaiters.delete(k);
        for (const waiter of [...waiters]) {
          waiter.cleanup();
          waiter.resolve(update);
        }
      }
    }

    return update;
  }

  /** 读取最近缓存的订单状态（按 `clientOrderId` 或 `orderId` 查找）。 */
  getLatestOrderUpdate(
    traderId: number,
    clientOrderIdOrOrderId: string,
  ): OrderFillUpdate | null {
    if (!clientOrderIdOrOrderId) return null;
    const byClient = this.entriesByKey.get(this.clientKey(traderId, clientOrderIdOrOrderId));
    if (byClient) return byClient.update;
    const mapped = this.keyByOrderId.get(this.orderIdKey(traderId, clientOrderIdOrOrderId));
    if (mapped) {
      return this.entriesByKey.get(mapped)?.update ?? null;
    }
    return this.entriesByKey.get(this.orderIdKey(traderId, clientOrderIdOrOrderId))?.update ?? null;
  }

  /** 订阅单笔订单（按 `clientOrderId`）的实时增量更新（返回取消订阅函数）。 */
  subscribeOrderUpdates(
    traderId: number,
    clientOrderId: string,
    listener: (update: OrderFillUpdate) => void,
  ): () => void {
    const key = this.clientKey(traderId, clientOrderId);
    let set = this.updateListeners.get(key);
    if (!set) {
      set = new Set();
      this.updateListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.updateListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.updateListeners.delete(key);
    };
  }

  /**
   * 异步等待指定 `(traderId, clientOrderId)` 到达终态（`FILLED`/`CANCELED`/`EXPIRED`/`REJECTED`）。
   *
   * - 若终态事件在调用前已到达（HTTP 返回慢于 WS 推送），立刻在 `< 1ms` 内返回缓存终态；
   * - 若 `signal` 被触发或超过 `timeoutMs`，清理全部监听与定时器后返回 `null`（零内存泄漏）。
   */
  waitForOrderTerminal(
    traderId: number,
    clientOrderId: string,
    timeoutMs: number,
    signal?: AbortSignal,
    orderId?: string,
  ): Promise<OrderFillUpdate | null> {
    const cached =
      this.getLatestOrderUpdate(traderId, clientOrderId) ??
      (orderId ? this.getLatestOrderUpdate(traderId, orderId) : null);
    if (cached?.terminal) {
      return Promise.resolve(cached);
    }
    if (signal?.aborted || !(timeoutMs > 0)) {
      return Promise.resolve(null);
    }

    const keys = [this.clientKey(traderId, clientOrderId)];
    if (orderId) {
      const idK = this.orderIdKey(traderId, orderId);
      if (!keys.includes(idK)) keys.push(idK);
    }

    return new Promise<OrderFillUpdate | null>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const onAbort = () => {
        finish(null);
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        for (const k of keys) {
          const set = this.terminalWaiters.get(k);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) this.terminalWaiters.delete(k);
          }
        }
      };

      const finish = (result: OrderFillUpdate | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const waiter: OrderTerminalWaiter = {
        resolve: finish,
        cleanup,
      };

      for (const k of keys) {
        let set = this.terminalWaiters.get(k);
        if (!set) {
          set = new Set();
          this.terminalWaiters.set(k, set);
        }
        set.add(waiter);
      }

      if (signal) {
        if (signal.aborted) {
          finish(null);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);
    });
  }

  private pruneTraderEntries(traderId: number, nowMs: number): void {
    const prefixC = `${traderId}:c:`;
    const prefixI = `${traderId}:i:`;
    const traderKeys: string[] = [];
    for (const [k, entry] of this.entriesByKey) {
      if (!k.startsWith(prefixC) && !k.startsWith(prefixI)) continue;
      if (nowMs - entry.updatedAtMs > ORDER_BUS_CACHE_TTL_MS) {
        this.entriesByKey.delete(k);
        if (entry.update.orderId) {
          this.keyByOrderId.delete(this.orderIdKey(traderId, entry.update.orderId));
        }
      } else {
        traderKeys.push(k);
      }
    }
    if (traderKeys.length > ORDER_BUS_MAX_ENTRIES_PER_TRADER) {
      const overflow = traderKeys.length - ORDER_BUS_MAX_ENTRIES_PER_TRADER;
      for (let i = 0; i < overflow; i += 1) {
        const oldest = traderKeys[i]!;
        const entry = this.entriesByKey.get(oldest);
        this.entriesByKey.delete(oldest);
        if (entry?.update.orderId) {
          this.keyByOrderId.delete(this.orderIdKey(traderId, entry.update.orderId));
        }
      }
    }
  }

  clear(): void {
    for (const set of this.terminalWaiters.values()) {
      for (const waiter of [...set]) {
        waiter.cleanup();
        waiter.resolve(null);
      }
    }
    this.terminalWaiters.clear();
    this.updateListeners.clear();
    this.entriesByKey.clear();
    this.keyByOrderId.clear();
    this.managedOrderKeys.clear();
    this.userStreamLiveByTrader.clear();
  }
}

/* -------------------------------------------------------------------------- */
/*  SharedMarketStreams Coordinator                                            */
/* -------------------------------------------------------------------------- */

export class SharedMarketStreams {
  readonly orderFillBus = new OrderFillBus();

  private readonly rawSymbolCache = new Map<string, string>();
  /** 稳态 1Hz 热路径单次查找表（raw Binance symbol → 合并槽位），避免 4 次 Map.get。 */
  private readonly markSlotByRaw = new Map<string, MarkSymbolSlot>();
  private readonly markSlotByNorm = new Map<string, MarkSymbolSlot>();
  private readonly markListeners = new Map<string, Set<(info: MarkPriceInfo) => void>>();
  private readonly bookTickerBySymbol = new Map<string, SharedBookTickerSnapshot>();
  private readonly bookTickerListeners = new Map<
    string,
    Set<(snap: SharedBookTickerSnapshot) => void>
  >();

  /** `ownerId -> Set<SYMBOL>` 引用计数归属表。 */
  private readonly ownerBookTickerSets = new Map<string, Set<string>>();
  /** `SYMBOL -> refCount`（总唯一标的数严格封顶 `<= MAX_TARGETED_BOOK_TICKER_STREAMS`）。 */
  private readonly bookTickerRefCounts = new Map<string, number>();

  private endpoints: BinanceEndpoints | null = null;
  private markStream: ResilientStream | null = null;
  private bookTickerStream: DynamicSubscriptionStream | null = null;
  private running = false;
  private wsReqId = 1;
  private bookTickerSeq = 0;
  private markFramesReceived = 0;
  private bookTickerFramesReceived = 0;
  private lastPruneAtMs = 0;

  /**
   * 启动进程级共享 `!markPrice@arr@1s` 与按需定向 `@bookTicker` WS。
   * 单测或离线环境变量开启时静默跳过联网，零外部副作用。
   */
  async start(endpoints?: BinanceEndpoints): Promise<void> {
    if (isSharedMarketStreamsDisabled()) {
      return;
    }
    if (this.running) return;
    this.endpoints = endpoints ?? resolveEndpoints('production');
    this.running = true;

    const activeEndpoints = this.endpoints;
    const markUrl = buildMarketStreamUrl(activeEndpoints, ['!markPrice@arr@1s']);
    const stream = new ResilientStream({
      name: 'shared-mark-price',
      url: () => markUrl,
      watchedStreams: () => ['!markPrice@arr@1s'],
      stalenessWindowMs: 45_000,
      onData: (_streamName, payload) => {
        if (Array.isArray(payload)) {
          this.ingestMarkPriceBatch(payload as BinanceMarkPriceItem[]);
        }
      },
      onStateChange: (state, detail) => {
        if (state === 'live') {
          log.info(`[shared-mark-price] 全市场标记价/资金费流已就绪（${activeEndpoints.label} · 0 REST 权重）`);
        } else if (state === 'reconnecting') {
          log.debug(`[shared-mark-price] 标记价流重连中（${detail}）`);
        }
      },
    });
    this.markStream = stream;
    try {
      await stream.start();
    } catch (error) {
      log.warn(`[shared-mark-price] 启动失败（自动回退 REST 通道）：${(error as Error).message}`);
    }

    if (this.bookTickerRefCounts.size > 0) {
      await this.ensureBookTickerStreamStarted();
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    const prevMark = this.markStream;
    const prevBook = this.bookTickerStream;
    this.markStream = null;
    this.bookTickerStream = null;
    await Promise.all([
      prevMark ? prevMark.stop().catch(() => undefined) : Promise.resolve(),
      prevBook ? prevBook.stop().catch(() => undefined) : Promise.resolve(),
    ]);
  }

  /* ------------------------------ Mark Price ------------------------------ */

  /** 缓存常见原始合约名到标准大写名，消除 1Hz × 500 标的正则开销。 */
  private resolveNormalizedSymbol(raw: string): string {
    const hit = this.rawSymbolCache.get(raw);
    if (hit !== undefined) return hit;
    const norm = normalizeSymbol(raw);
    if (this.rawSymbolCache.size < 2048) {
      this.rawSymbolCache.set(raw, norm);
    }
    return norm;
  }

  /**
   * 吞入 `!markPrice@arr@1s` 数组帧（支持离线单元测试直接喂数据）。
   *
   * 稳态热路径零堆分配：
   * - 复用 `rawSymbolCache` 跳过正则归一化；
   * - 原地覆写已有 `MarkPriceInfo` 槽位（消除 500 对象/秒 ≈ 4,320 万对象/天 GC 压力）；
   * - 仅对存在活跃订阅者的标的执行 O(1) 实时推送（无订阅时仅 1 次整数判零）。
   */
  ingestMarkPriceBatch(items: readonly BinanceMarkPriceItem[], nowMs = Date.now()): void {
    if (!Array.isArray(items) || items.length === 0) return;
    this.markFramesReceived += 1;

    for (let idx = 0, len = items.length; idx < len; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      const rawSym = item.s;
      if (typeof rawSym !== 'string') continue;

      const rawP = item.p;
      const markPrice = typeof rawP === 'number' ? rawP : rawP === '' ? Number.NaN : +rawP;
      if (!(markPrice > 0) || !Number.isFinite(markPrice)) continue;

      const rawI = item.i;
      const indexNum =
        rawI === undefined || rawI === null || rawI === ''
          ? Number.NaN
          : typeof rawI === 'number'
            ? rawI
            : +rawI;
      const safeIndex = indexNum > 0 && Number.isFinite(indexNum) ? indexNum : markPrice;

      const rawSettle = item.P;
      const settleNum =
        rawSettle === undefined || rawSettle === null || rawSettle === ''
          ? Number.NaN
          : typeof rawSettle === 'number'
            ? rawSettle
            : +rawSettle;
      const safeSettle = settleNum > 0 && Number.isFinite(settleNum) ? settleNum : 0;

      const rawR = item.r;
      const fundNum =
        rawR === undefined || rawR === null || rawR === ''
          ? Number.NaN
          : typeof rawR === 'number'
            ? rawR
            : +rawR;
      const safeFunding = Number.isFinite(fundNum) ? fundNum : 0;

      const rawT = item.T;
      const nextFundingTime =
        typeof rawT === 'number' && Number.isFinite(rawT) && rawT > 0 ? rawT : 0;
      const rawE = item.E;
      const eventTimeMs =
        typeof rawE === 'number' && Number.isFinite(rawE) && rawE > 0 ? rawE : nowMs;

      // 稳态 99.99% 命中：单次 Map.get 拿到 info + ring + listeners，0 正则、0 堆分配
      let slot = this.markSlotByRaw.get(rawSym);
      if (slot !== undefined) {
        const info = slot.info;
        info.markPrice = markPrice;
        info.indexPrice = safeIndex;
        info.estimatedSettlePrice = safeSettle;
        info.nextFundingRate = safeFunding;
        info.lastFundingRate = safeFunding;
        info.nextFundingTime = nextFundingTime;
        info.eventTimeMs = eventTimeMs;
        info.updatedAtMs = nowMs;

        const ring = slot.ring;
        const head = ring.head;
        ring.times[head] = nowMs;
        ring.prices[head] = markPrice;
        ring.head = head + 1 === MARK_HISTORY_RING_CAPACITY ? 0 : head + 1;
        if (ring.count < MARK_HISTORY_RING_CAPACITY) ring.count += 1;

        const listeners = slot.listeners;
        if (listeners !== null) {
          for (const fn of listeners) {
            try {
              fn(info);
            } catch {
              /* ignore */
            }
          }
        }
        continue;
      }

      const symbol = this.resolveNormalizedSymbol(rawSym);
      if (!symbol) continue;

      slot = this.markSlotByNorm.get(symbol);
      if (slot === undefined) {
        const info: MarkPriceInfo = {
          symbol,
          markPrice,
          indexPrice: safeIndex,
          estimatedSettlePrice: safeSettle,
          nextFundingRate: safeFunding,
          lastFundingRate: safeFunding,
          nextFundingTime,
          eventTimeMs,
          updatedAtMs: nowMs,
        };
        const ring: MarkHistoryRing = {
          times: new Float64Array(MARK_HISTORY_RING_CAPACITY),
          prices: new Float64Array(MARK_HISTORY_RING_CAPACITY),
          head: 1,
          count: 1,
        };
        ring.times[0] = nowMs;
        ring.prices[0] = markPrice;
        slot = {
          symbol,
          info,
          ring,
          listeners: this.markListeners.get(symbol) ?? null,
        };
        this.markSlotByNorm.set(symbol, slot);
      } else {
        const info = slot.info;
        info.markPrice = markPrice;
        info.indexPrice = safeIndex;
        info.estimatedSettlePrice = safeSettle;
        info.nextFundingRate = safeFunding;
        info.lastFundingRate = safeFunding;
        info.nextFundingTime = nextFundingTime;
        info.eventTimeMs = eventTimeMs;
        info.updatedAtMs = nowMs;
        const ring = slot.ring;
        const head = ring.head;
        ring.times[head] = nowMs;
        ring.prices[head] = markPrice;
        ring.head = head + 1 === MARK_HISTORY_RING_CAPACITY ? 0 : head + 1;
        if (ring.count < MARK_HISTORY_RING_CAPACITY) ring.count += 1;
      }
      if (this.markSlotByRaw.size < 2048) {
        this.markSlotByRaw.set(rawSym, slot);
      }
      const listeners = slot.listeners;
      if (listeners !== null) {
        for (const fn of listeners) {
          try {
            fn(slot.info);
          } catch {
            /* ignore */
          }
        }
      }
    }

    if (nowMs - this.lastPruneAtMs >= STALE_CACHE_PRUNE_MS) {
      this.pruneStaleCaches(nowMs);
      this.lastPruneAtMs = nowMs;
    }
  }

  /**
   * 订阅指定标的的 1s 实时标记价推送（O(1) 分发，供 `AutoTrader` 突破 30s 轮询拐杖，
   * 在标的价格触及 SL / TP / 动量狙击 TP1 / Shelf2 / 限价单入场线时 `< 5ms` 立刻触发守卫）。
   */
  onMarkPriceUpdate(
    symbol: string,
    listener: (info: MarkPriceInfo) => void,
  ): () => void {
    const sym = this.resolveNormalizedSymbol(symbol);
    if (!sym) return () => {};
    let set = this.markListeners.get(sym);
    if (!set) {
      set = new Set();
      this.markListeners.set(sym, set);
      const existingSlot = this.markSlotByNorm.get(sym);
      if (existingSlot !== undefined) existingSlot.listeners = set;
    }
    set.add(listener);
    return () => {
      const cur = this.markListeners.get(sym);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.markListeners.delete(sym);
        const existingSlot = this.markSlotByNorm.get(sym);
        if (existingSlot !== undefined) existingSlot.listeners = null;
      }
    };
  }

  /** 读取内存缓存的标记价与下一次资金费率信息（超时返回 `null`）。 */
  getMarkInfo(
    symbol: string,
    maxAgeMs = DEFAULT_MARK_PRICE_MAX_AGE_MS,
    nowMs = Date.now(),
  ): MarkPriceInfo | null {
    const sym = this.resolveNormalizedSymbol(symbol);
    if (!sym) return null;
    const hit = this.markSlotByNorm.get(sym)?.info;
    if (!hit) return null;
    if (nowMs - hit.updatedAtMs > maxAgeMs) return null;
    return hit;
  }

  /** 仅当底层 `!markPrice@arr@1s` WS 连接 `live` 且数据新鲜时返回（供 broker/cache 无感回退）。 */
  getLiveMarkInfo(
    symbol: string,
    maxAgeMs = DEFAULT_MARK_PRICE_MAX_AGE_MS,
    nowMs = Date.now(),
  ): MarkPriceInfo | null {
    if (!this.running || this.markStream?.currentState !== 'live') return null;
    return this.getMarkInfo(symbol, maxAgeMs, nowMs);
  }

  /**
   * 读取 `sinceMs` 至今的 1s 标记价区间 `[minMark, maxMark]`（毫秒级精确过滤，零桶边界假触发）。
   * 若区间内无样本或最新样本已超过 `maxAgeMs`，返回 `null`。
   */
  getMarkRangeSince(
    symbol: string,
    sinceMs: number,
    maxAgeMs = 15_000,
    nowMs = Date.now(),
  ): MarkPriceRangeWindow | null {
    const sym = this.resolveNormalizedSymbol(symbol);
    if (!sym) return null;
    const ring = this.markSlotByNorm.get(sym)?.ring;
    if (!ring || ring.count === 0) return null;

    let minMark = Number.POSITIVE_INFINITY;
    let maxMark = 0;
    let lastMark = 0;
    let firstAtMs = Number.POSITIVE_INFINITY;
    let updatedAtMs = -1;
    let samples = 0;

    for (let i = 0; i < ring.count; i += 1) {
      const t = ring.times[i]!;
      const p = ring.prices[i]!;
      if (!(p > 0) || t < sinceMs || t > nowMs) continue;
      samples += 1;
      if (p < minMark) minMark = p;
      if (p > maxMark) maxMark = p;
      if (t < firstAtMs) firstAtMs = t;
      if (t >= updatedAtMs) {
        updatedAtMs = t;
        lastMark = p;
      }
    }

    if (samples === 0 || updatedAtMs < 0 || nowMs - updatedAtMs > maxAgeMs) return null;
    return {
      symbol: sym,
      minMark,
      maxMark,
      lastMark,
      samples,
      firstAtMs,
      updatedAtMs,
    };
  }

  /** 仅当底层 `!markPrice@arr@1s` WS 连接 `live` 且数据新鲜时返回 `sinceMs` 至今的标记价极值区间。 */
  getLiveMarkRangeSince(
    symbol: string,
    sinceMs: number,
    maxAgeMs = 15_000,
    nowMs = Date.now(),
  ): MarkPriceRangeWindow | null {
    if (!this.running || this.markStream?.currentState !== 'live') return null;
    return this.getMarkRangeSince(symbol, sinceMs, maxAgeMs, nowMs);
  }

  /** 获取全部新鲜标的的标记价与资金费缓存列表。 */
  getAllMarkInfos(
    maxAgeMs = DEFAULT_MARK_PRICE_MAX_AGE_MS,
    nowMs = Date.now(),
  ): MarkPriceInfo[] {
    const out: MarkPriceInfo[] = [];
    for (const slot of this.markSlotByNorm.values()) {
      if (nowMs - slot.info.updatedAtMs <= maxAgeMs) {
        out.push(slot.info);
      }
    }
    return out;
  }

  /** 导出 `BinancePremiumIndex[]` 形状快照（仅当 live WS 新鲜数据充足时供 `fetchPremiumIndexShared` 零权重使用）。 */
  toLivePremiumIndexRows(
    maxAgeMs = DEFAULT_MARK_PRICE_MAX_AGE_MS,
    nowMs = Date.now(),
  ): BinancePremiumIndex[] {
    if (!this.running || this.markStream?.currentState !== 'live') return [];
    const infos = this.getAllMarkInfos(maxAgeMs, nowMs);
    return infos.map((info) => ({
      symbol: info.symbol,
      markPrice: String(info.markPrice),
      indexPrice: String(info.indexPrice),
      estimatedSettlePrice: String(info.estimatedSettlePrice),
      lastFundingRate: String(info.lastFundingRate),
      nextFundingTime: info.nextFundingTime,
      interestRate: '0',
      time: info.eventTimeMs,
    }));
  }

  /* --------------------------- Targeted bookTicker ------------------------ */

  /**
   * 为指定 `ownerId` 声明所需订阅的 `@bookTicker` 标的集合（幂等替换该 owner 之前的集合）。
   *
   * 跨全部 owner 的唯一标的数严格封顶 `<= 65`（`MAX_TARGETED_BOOK_TICKER_STREAMS`）；
   * 超出上限的新标的会被跳过并返回实际纳入订阅的标的列表。
   */
  acquireBookTickers(ownerId: string, symbols: readonly string[]): string[] {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) return [];

    const normalizedWant: string[] = [];
    const seen = new Set<string>();
    for (const raw of symbols) {
      const sym = normalizeSymbol(raw);
      if (!sym || seen.has(sym)) continue;
      seen.add(sym);
      normalizedWant.push(sym);
    }

    const prevSet = this.ownerBookTickerSets.get(cleanOwner) ?? new Set<string>();
    const nextSet = new Set<string>();
    const toSubscribe: string[] = [];
    const toUnsubscribe: string[] = [];

    // 先释放该 owner 不再需要的标的（腾出额度给同次调用的新标的）
    for (const oldSym of prevSet) {
      if (!seen.has(oldSym)) {
        const nextCount = (this.bookTickerRefCounts.get(oldSym) ?? 1) - 1;
        if (nextCount <= 0) {
          this.bookTickerRefCounts.delete(oldSym);
          toUnsubscribe.push(oldSym);
        } else {
          this.bookTickerRefCounts.set(oldSym, nextCount);
        }
      }
    }

    // 再逐一纳入新标的，严格执行全局 <= 65 上限
    for (const sym of normalizedWant) {
      if (prevSet.has(sym)) {
        nextSet.add(sym);
        continue;
      }
      const existingRef = this.bookTickerRefCounts.get(sym) ?? 0;
      if (existingRef > 0) {
        this.bookTickerRefCounts.set(sym, existingRef + 1);
        nextSet.add(sym);
      } else if (this.bookTickerRefCounts.size < MAX_TARGETED_BOOK_TICKER_STREAMS) {
        this.bookTickerRefCounts.set(sym, 1);
        nextSet.add(sym);
        toSubscribe.push(sym);
      }
    }

    if (nextSet.size > 0) {
      this.ownerBookTickerSets.set(cleanOwner, nextSet);
    } else {
      this.ownerBookTickerSets.delete(cleanOwner);
    }

    this.syncBookTickerSubscriptions(toSubscribe, toUnsubscribe);
    return [...nextSet];
  }

  /** 释放指定 `ownerId` 持有的全部 `@bookTicker` 引用；引用归零的标的自动退订。 */
  releaseBookTickers(ownerId: string): void {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) return;
    const prevSet = this.ownerBookTickerSets.get(cleanOwner);
    if (!prevSet) return;
    this.ownerBookTickerSets.delete(cleanOwner);

    const toUnsubscribe: string[] = [];
    for (const sym of prevSet) {
      const nextCount = (this.bookTickerRefCounts.get(sym) ?? 1) - 1;
      if (nextCount <= 0) {
        this.bookTickerRefCounts.delete(sym);
        toUnsubscribe.push(sym);
      } else {
        this.bookTickerRefCounts.set(sym, nextCount);
      }
    }
    this.syncBookTickerSubscriptions([], toUnsubscribe);
  }

  /** 当前全局已订阅的定向 `@bookTicker` 标的列表（排序后返回）。 */
  getSubscribedBookTickerSymbols(): string[] {
    return [...this.bookTickerRefCounts.keys()].sort();
  }

  /** 吞入单条 `<symbol>@bookTicker` 帧并实时广播给所有订阅该标的的回调。 */
  ingestBookTicker(item: BinanceBookTickerWsItem, nowMs = Date.now()): SharedBookTickerSnapshot | null {
    if (!item || typeof item.s !== 'string') return null;
    const symbol = normalizeSymbol(item.s);
    if (!symbol) return null;
    const bidPrice = toFiniteNum(item.b);
    const askPrice = toFiniteNum(item.a);
    const bidQty = toFiniteNum(item.B);
    const askQty = toFiniteNum(item.A);
    if (!(bidPrice > 0) || !(askPrice > 0) || bidPrice > askPrice) return null;

    const eventTimeMs =
      typeof item.T === 'number' && Number.isFinite(item.T) && item.T > 0
        ? item.T
        : typeof item.E === 'number' && Number.isFinite(item.E) && item.E > 0
          ? item.E
          : nowMs;

    this.bookTickerFramesReceived += 1;
    const snap: SharedBookTickerSnapshot = {
      symbol,
      bidPrice,
      bidQty: Number.isFinite(bidQty) && bidQty >= 0 ? bidQty : 0,
      askPrice,
      askQty: Number.isFinite(askQty) && askQty >= 0 ? askQty : 0,
      eventTimeMs,
      updatedAtMs: nowMs,
      seq: (this.bookTickerSeq += 1),
    };
    this.bookTickerBySymbol.set(symbol, snap);

    const listeners = this.bookTickerListeners.get(symbol);
    if (listeners) {
      for (const fn of [...listeners]) {
        try {
          fn(snap);
        } catch {
          /* ignore */
        }
      }
    }
    return snap;
  }

  /** 读取内存缓存的最新 BBO 快照（超时返回 `null`）。 */
  getBookTicker(
    symbol: string,
    maxAgeMs = DEFAULT_BOOK_TICKER_MAX_AGE_MS,
    nowMs = Date.now(),
  ): SharedBookTickerSnapshot | null {
    const sym = normalizeSymbol(symbol);
    if (!sym) return null;
    const hit = this.bookTickerBySymbol.get(sym);
    if (!hit) return null;
    if (nowMs - hit.updatedAtMs > maxAgeMs) return null;
    return hit;
  }

  /** 仅当定向 `@bookTicker` WS 连接 `live` 且快照新鲜时返回（供 broker/execution 无感回退）。 */
  getLiveBookTicker(
    symbol: string,
    maxAgeMs = DEFAULT_BOOK_TICKER_MAX_AGE_MS,
    nowMs = Date.now(),
  ): SharedBookTickerSnapshot | null {
    if (!this.running || this.bookTickerStream?.currentState !== 'live') return null;
    return this.getBookTicker(symbol, maxAgeMs, nowMs);
  }

  /** 订阅指定标的的实时内存 BBO 推送（供 `PaperOrderBookMatcher` 零轮询捕获穿价/排队成交）。 */
  onBookTickerUpdate(
    symbol: string,
    listener: (snap: SharedBookTickerSnapshot) => void,
  ): () => void {
    const sym = normalizeSymbol(symbol);
    if (!sym) return () => {};
    let set = this.bookTickerListeners.get(sym);
    if (!set) {
      set = new Set();
      this.bookTickerListeners.set(sym, set);
    }
    set.add(listener);
    return () => {
      const cur = this.bookTickerListeners.get(sym);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.bookTickerListeners.delete(sym);
    };
  }

  /* --------------------------- OrderFillBus Bridge ------------------------ */

  publishOrderUpdate(traderId: number, event: BinanceWsOrderTradeEvent): OrderFillUpdate | null {
    return this.orderFillBus.publishOrderUpdate(traderId, event);
  }

  waitForOrderTerminal(
    traderId: number,
    clientOrderId: string,
    timeoutMs: number,
    signal?: AbortSignal,
    orderId?: string,
  ): Promise<OrderFillUpdate | null> {
    return this.orderFillBus.waitForOrderTerminal(traderId, clientOrderId, timeoutMs, signal, orderId);
  }

  /* ---------------------------- Internal Helpers -------------------------- */

  private syncBookTickerSubscriptions(
    toSubscribe: readonly string[],
    toUnsubscribe: readonly string[],
  ): void {
    if (!this.running || !this.endpoints || isSharedMarketStreamsDisabled()) return;

    if (this.bookTickerRefCounts.size === 0) {
      const prev = this.bookTickerStream;
      this.bookTickerStream = null;
      if (prev) {
        void prev.stop().catch(() => undefined);
      }
      return;
    }

    if (!this.bookTickerStream) {
      void this.ensureBookTickerStreamStarted();
      return;
    }

    if (toUnsubscribe.length > 0) {
      this.bookTickerStream.sendJson({
        method: 'UNSUBSCRIBE',
        params: toUnsubscribe.map((s) => `${s.toLowerCase()}@bookTicker`),
        id: (this.wsReqId += 1),
      });
    }
    if (toSubscribe.length > 0) {
      this.bookTickerStream.sendJson({
        method: 'SUBSCRIBE',
        params: toSubscribe.map((s) => `${s.toLowerCase()}@bookTicker`),
        id: (this.wsReqId += 1),
      });
    }
  }

  private async ensureBookTickerStreamStarted(): Promise<void> {
    if (!this.running || !this.endpoints || isSharedMarketStreamsDisabled()) return;
    if (this.bookTickerStream || this.bookTickerRefCounts.size === 0) return;

    const endpoints = this.endpoints;
    const stream = new DynamicSubscriptionStream({
      name: 'shared-book-ticker',
      url: () => {
        const streams = this.getSubscribedBookTickerSymbols().map(
          (s) => `${s.toLowerCase()}@bookTicker`,
        );
        const safeStreams = streams.length > 0 ? streams : ['btcusdt@bookTicker'];
        return buildMarketStreamUrl(endpoints, safeStreams);
      },
      watchedStreams: () =>
        this.getSubscribedBookTickerSymbols().map((s) => `${s.toLowerCase()}@bookTicker`),
      stalenessWindowMs: 60_000,
      onOpen: () => {
        const current = this.getSubscribedBookTickerSymbols().map(
          (s) => `${s.toLowerCase()}@bookTicker`,
        );
        if (current.length > 0) {
          stream.sendJson({
            method: 'SUBSCRIBE',
            params: current,
            id: (this.wsReqId += 1),
          });
        }
      },
      onData: (_streamName, payload) => {
        if (payload && typeof payload === 'object' && 's' in payload && 'b' in payload && 'a' in payload) {
          this.ingestBookTicker(payload as BinanceBookTickerWsItem);
        }
      },
      onStateChange: (state, detail) => {
        if (state === 'live') {
          log.info(
            `[shared-book-ticker] 定向盘口流已就绪（${this.bookTickerRefCounts.size}/${MAX_TARGETED_BOOK_TICKER_STREAMS} 标的 · 0 REST 权重）`,
          );
        } else if (state === 'reconnecting') {
          log.debug(`[shared-book-ticker] 盘口流重连中（${detail}）`);
        }
      },
    });
    this.bookTickerStream = stream;
    try {
      await stream.start();
    } catch (error) {
      log.warn(`[shared-book-ticker] 启动失败（自动回退 REST bookTicker）：${(error as Error).message}`);
    }
  }

  private pruneStaleCaches(nowMs: number): void {
    let prunedAny = false;
    for (const [sym, slot] of this.markSlotByNorm) {
      if (nowMs - slot.info.updatedAtMs > STALE_CACHE_TTL_MS) {
        this.markSlotByNorm.delete(sym);
        prunedAny = true;
      }
    }
    if (prunedAny) {
      for (const [raw, slot] of this.markSlotByRaw) {
        if (!this.markSlotByNorm.has(slot.symbol)) {
          this.markSlotByRaw.delete(raw);
        }
      }
    }
    for (const [sym, snap] of this.bookTickerBySymbol) {
      if (!this.bookTickerRefCounts.has(sym) && nowMs - snap.updatedAtMs > STALE_CACHE_TTL_MS) {
        this.bookTickerBySymbol.delete(sym);
      }
    }
  }

  getStatus(): SharedMarketStreamsStatus {
    return {
      running: this.running,
      disabled: isSharedMarketStreamsDisabled(),
      markStreamState: this.markStream?.currentState ?? 'idle',
      bookTickerStreamState: this.bookTickerStream?.currentState ?? 'idle',
      cachedMarkSymbols: this.markSlotByNorm.size,
      cachedBookTickerSymbols: this.bookTickerBySymbol.size,
      subscribedBookTickerCount: this.bookTickerRefCounts.size,
      bookTickerOwners: this.ownerBookTickerSets.size,
      markFramesReceived: this.markFramesReceived,
      bookTickerFramesReceived: this.bookTickerFramesReceived,
    };
  }

  /** 重置全部内存状态（仅供单元测试隔离使用）。 */
  resetForTest(): void {
    this.running = false;
    this.endpoints = null;
    if (this.markStream) {
      void this.markStream.stop().catch(() => undefined);
      this.markStream = null;
    }
    if (this.bookTickerStream) {
      void this.bookTickerStream.stop().catch(() => undefined);
      this.bookTickerStream = null;
    }
    this.rawSymbolCache.clear();
    this.markSlotByRaw.clear();
    this.markSlotByNorm.clear();
    this.markListeners.clear();
    this.bookTickerBySymbol.clear();
    this.bookTickerListeners.clear();
    this.ownerBookTickerSets.clear();
    this.bookTickerRefCounts.clear();
    this.orderFillBus.clear();
    this.wsReqId = 1;
    this.bookTickerSeq = 0;
    this.markFramesReceived = 0;
    this.bookTickerFramesReceived = 0;
    this.lastPruneAtMs = 0;
  }
}

/* -------------------------------------------------------------------------- */
/*  Process Singleton                                                          */
/* -------------------------------------------------------------------------- */

const sharedMarketStreams = new SharedMarketStreams();

/** 获取进程级共享行情与订单推送总线单例。 */
export function getSharedMarketStreams(): SharedMarketStreams {
  return sharedMarketStreams;
}

/** 启动进程级共享 `!markPrice@arr@1s` 与按需 `@bookTicker` 流（单测/离线环境自动跳过）。 */
export async function startSharedMarketStreams(endpoints?: BinanceEndpoints): Promise<void> {
  await sharedMarketStreams.start(endpoints);
}

/** 优雅关闭进程级共享行情流。 */
export async function stopSharedMarketStreams(): Promise<void> {
  await sharedMarketStreams.stop();
}

/** 清空单例全部状态（仅供单元测试隔离调用）。 */
export function resetSharedMarketStreamsForTest(): void {
  sharedMarketStreams.resetForTest();
}
