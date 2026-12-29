import { createHmac } from 'node:crypto';
import { createLogger } from '../logger.js';
import { resolveEndpoints, type BinanceEndpoints, type BinanceEnvironment } from './endpoints.js';
import { BinanceApiError, type BinanceErrorBody } from './types.js';

const log = createLogger('binance:rest');

/**
 * Documented fallback ceiling for USDⓈ-M futures request weight.
 *
 * **Production is 2400/min; testnet/demo is 6000/min.** Hardcoding the testnet
 * figure on production earns a 429 and then an IP ban, so this is only a
 * starting value — `bootstrapExchange()` overwrites it from the live
 * `exchangeInfo.rateLimits` array before any trading begins.
 */
export const WEIGHT_LIMIT_DEFAULT = 2400;
/** Start throttling once this fraction of the budget is consumed. */
const WEIGHT_SOFT_LIMIT = 0.75;

/**
 * How many requests this client is willing to have *in flight* at once.
 *
 * This is the part of the weight budget that a header alone cannot enforce.
 * `captureWeight()` can only report what Binance has already counted, so a
 * `Promise.all` that fans out 40 klines calls evaluates every one of them
 * against the same stale header and all 40 leave at once — the 75% soft limit
 * is simply not consulted. Measured weight on a `coinPoolLimit: 30` strategy
 * with four timeframes is ~120 requests per cycle (30 symbols × 4) plus 40 more
 * from `getOiRanking`, so an unbounded fan-out can cross a 2400/min budget in a
 * single cycle. The only backstop left in that situation is Binance's own 429,
 * and a 418 after it is an IP ban.
 *
 * Bounding the width does not cost accuracy — the same requests still go out,
 * just paced — and it converts "burst that trips the limit" into "burst that
 * finishes a few seconds later".
 */
export const MAX_IN_FLIGHT_REQUESTS = 6;

/**
 * 进程级共享出口 IP 最大并发请求数（多台同机 V5 机器人共享 2400 w/min 限额）。
 * 12 路总并发中固定预留 4 路快车道（Fast-Lane）给下单/撤单/查单/保护单等高优先级交易请求，
 * 后台行情/K 线/OI 请求最多占 8 路，确保任何多机器人行情扇出绝不阻塞交易与止损。
 */
export const SHARED_IP_MAX_IN_FLIGHT = 12;
export const SHARED_IP_TRADING_FAST_LANE_SLOTS = 4;

interface SharedSlotWaiter {
  priority: boolean;
  canProceed: () => boolean;
  grant: () => void;
}

/** 规范化按出口域名分桶的键名（去尾斜杠、统一小写）。 */
export function normalizeGovernorBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').toLowerCase() || 'default';
}

/**
 * 进程级按 `baseUrl` 共享的币安出口 IP 限流与并发闸门。
 *
 * 多台同机机器人（10-12 台）虽然各自持有独立的 `BinanceRest`（独立 API Key），
 * 但出口公网 IP 共享同一个 `2400 w/min` 限额。将 `usedWeight1m`、`weightWindowStart`、
 * `weightLimitPerMinute`、`weightPauseWarnState` 与 IP 级并发信号量上移至此处后，
 * 任意机器人收到的 `X-MBX-USED-WEIGHT-1M` 响应头会立即保护全服所有同域名客户端。
 */
export class SharedIpRateGovernor {
  usedWeight1m = 0;
  weightLimitPerMinute = WEIGHT_LIMIT_DEFAULT;
  weightWindowStart = 0;
  weightPauseWarnState: WeightPauseWarnState = {
    lastWarnAt: 0,
    suppressedUntil: 0,
    suppressedCount: 0,
  };

  readonly maxInFlight: number;
  readonly fastLaneSlots: number;
  readonly maxBackgroundInFlight: number;

  private inFlight = 0;
  private backgroundInFlight = 0;
  private priorityInFlight = 0;
  private readonly waiters: SharedSlotWaiter[] = [];

  constructor(
    readonly baseUrlKey: string,
    maxInFlight = SHARED_IP_MAX_IN_FLIGHT,
    fastLaneSlots = SHARED_IP_TRADING_FAST_LANE_SLOTS,
  ) {
    this.maxInFlight = Math.max(1, Math.floor(maxInFlight));
    this.fastLaneSlots = Math.max(0, Math.min(this.maxInFlight - 1, Math.floor(fastLaneSlots)));
    this.maxBackgroundInFlight = Math.max(1, this.maxInFlight - this.fastLaneSlots);
  }

  get inFlightCount(): number {
    return this.inFlight;
  }

  get backgroundInFlightCount(): number {
    return this.backgroundInFlight;
  }

  get priorityInFlightCount(): number {
    return this.priorityInFlight;
  }

  canAcquire(priority: boolean): boolean {
    if (this.inFlight >= this.maxInFlight) return false;
    if (!priority && this.backgroundInFlight >= this.maxBackgroundInFlight) return false;
    return true;
  }

  takeSlot(priority: boolean): void {
    this.inFlight += 1;
    if (priority) this.priorityInFlight += 1;
    else this.backgroundInFlight += 1;
  }

  releaseSlot(priority: boolean): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (priority) this.priorityInFlight = Math.max(0, this.priorityInFlight - 1);
    else this.backgroundInFlight = Math.max(0, this.backgroundInFlight - 1);
    this.drainWaiters();
  }

  enqueueWaiter(waiter: SharedSlotWaiter): void {
    this.waiters.push(waiter);
  }

  /**
   * 原子唤醒同时满足「IP 并发上限 + 实例自身并发上限」的等待者。
   * 永远先放行交易快车道（`priority === true`），再放行后台行情等待者，绝不持空槽阻塞或死锁。
   */
  drainWaiters(): void {
    let progressed = true;
    while (progressed && this.waiters.length > 0) {
      progressed = false;
      // 1) 优先扫描高优先级交易快车道等待者（FIFO）
      for (let i = 0; i < this.waiters.length; i += 1) {
        const w = this.waiters[i]!;
        if (!w.priority) continue;
        if (this.canAcquire(true) && w.canProceed()) {
          this.waiters.splice(i, 1);
          this.takeSlot(true);
          w.grant();
          progressed = true;
          break;
        }
      }
      if (progressed) continue;
      // 2) 再扫描普通行情等待者（FIFO，受 maxBackgroundInFlight 约束）
      for (let i = 0; i < this.waiters.length; i += 1) {
        const w = this.waiters[i]!;
        if (w.priority) continue;
        if (this.canAcquire(false) && w.canProceed()) {
          this.waiters.splice(i, 1);
          this.takeSlot(false);
          w.grant();
          progressed = true;
          break;
        }
      }
    }
  }

  currentUsedWeight1m(nowMs = Date.now()): number {
    return Math.round(decayWeight(this.usedWeight1m, this.weightWindowStart, nowMs));
  }

  reset(): void {
    this.usedWeight1m = 0;
    this.weightLimitPerMinute = WEIGHT_LIMIT_DEFAULT;
    this.weightWindowStart = 0;
    this.weightPauseWarnState = {
      lastWarnAt: 0,
      suppressedUntil: 0,
      suppressedCount: 0,
    };
    this.inFlight = 0;
    this.backgroundInFlight = 0;
    this.priorityInFlight = 0;
    this.waiters.length = 0;
  }
}

const sharedIpGovernors = new Map<string, SharedIpRateGovernor>();

/** 获取按规范化 `baseUrl` 隔离的进程级共享 IP 限流器。 */
export function getSharedIpRateGovernor(baseUrl: string): SharedIpRateGovernor {
  const key = normalizeGovernorBaseUrl(baseUrl);
  let gov = sharedIpGovernors.get(key);
  if (!gov) {
    gov = new SharedIpRateGovernor(key);
    sharedIpGovernors.set(key, gov);
  }
  return gov;
}

/** 重置共享 IP 限流器状态（供单元测试隔离使用）。 */
export function resetSharedIpRateGovernorForTest(baseUrl?: string): void {
  if (baseUrl) {
    const key = normalizeGovernorBaseUrl(baseUrl);
    sharedIpGovernors.get(key)?.reset();
    sharedIpGovernors.delete(key);
  } else {
    for (const gov of sharedIpGovernors.values()) {
      gov.reset();
    }
    sharedIpGovernors.clear();
  }
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface BinanceRestOptions {
  apiKey?: string;
  apiSecret?: string;
  /** Which Binance deployment to talk to. Defaults to live. */
  environment?: BinanceEnvironment;
  /** Milliseconds the request stays valid on the server. Binance caps at 60000. */
  recvWindow?: number;
  timeoutMs?: number;
  maxRetries?: number;
  /** Override the fan-out ceiling. Defaults to `MAX_IN_FLIGHT_REQUESTS`. */
  maxInFlight?: number;
  /**
   * Whether to join the process-shared `SharedIpRateGovernor` keyed by normalized `baseUrl`.
   * Defaults to `true` in production and `false` in `NODE_TEST_CONTEXT` so isolated legacy unit
   * tests never cross-contaminate rate-limit state; pass `true` in tests to exercise IP sharing.
   */
  useSharedGovernor?: boolean;
}

interface RequestOptions {
  signed?: boolean;
  /** Extra attempts beyond the first. */
  retries?: number;
  /** Skip the shared weight gate (used by the time-sync probe itself). */
  skipWeightGate?: boolean;
  /**
   * Do not take a concurrency slot for this request.
   *
   * 🔴 **Only the time-sync probe may use this, and it must.**
   *
   * A `-1021` (clock drift) is answered by re-syncing the clock *from inside the
   * retry loop*, while that attempt is still holding its slot. If the probe also
   * needed a slot, the pathological case is a closed cycle: six in-flight signed
   * requests all get `-1021` at the same instant (a host clock step, a VM
   * migration), all six hold their slot, all six wait for a **seventh** slot that
   * can only be freed by themselves returning — and the whole REST client is
   * bricked: trading, reconciliation, cancellation, protection orders.
   *
   * The probe is weight 1 and needs no slot to be safe, so giving it a path that
   * cannot deadlock costs nothing.
   */
  skipSlot?: boolean;
  /**
   * Refuse to retry when the outcome of the first attempt is **unknown**.
   *
   * Order placement must use this. A transport timeout or a 5xx does not mean
   * "the order was not accepted" — it means "we do not know". Resending a market
   * order with the same `newClientOrderId` after the first one actually filled
   * opens a **second, unprotected** position (Binance only requires the id to be
   * unique among *open* orders, so a filled order does not block the resend).
   *
   * Errors that prove the request was **rejected before execution** (`-1021`
   * clock drift, `429`/`418` throttling) are still retried — those are safe, and
   * the `-1021` retry is what keeps a drifted clock from breaking every order.
   */
  avoidAmbiguousRetry?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ⚠️ **15 位以上的 id 必须以字符串形式解析，否则精度在解析那一刻就丢了。**
 *
 * 币安新版订单号是 **19 位**数字（实测 ETHUSDT 限价单：`8389766285736312000`），
 * 而 `Number.MAX_SAFE_INTEGER` 只有 `9007199254740991`（16 位）。
 * `JSON.parse` 会把它读成 `8389766285736310000` —— **从末几位起就是错的**。
 *
 * 后果不是"显示不准"，而是**拿它去撤单/查询时全部失配**：
 *
 *   · `DELETE /fapi/v1/order {orderId}` → 币安找不到这个单号 → 返回 `-2011`，
 *     而 `cancelOrder` 把 `-2011` 当成"它已经不在交易所了"= **撤单成功** ——
 *     于是系统以为撤掉了，**那张单其实还挂着**（§2.6 的最糟状态）。
 *   · `GET /fapi/v1/order {orderId}` → 查不到 → 对账结清不了 → **幽灵委托**。
 *   · `waitForFill` 轮询 → 永远看不到终态 → 平仓单被判"未确认成交" → 不记账。
 *
 * 实测代价（2026-09-27 ETHUSDT）：限价单被判「未成交，已自动撤掉」而它其实成交了；
 * 平仓单 10 秒内"没进入终态"；随后模型要调保护位时交易所直接回 `-4509
 * TIF GTE can only be used with open positions`（因为仓位早平了）。
 *
 * 所以解析前给这些数字**加引号**：保留原文，不做任何数值转换。
 * 字段名以 `Id`/`id` 结尾才处理 —— 时间戳（`updateTime`/`time`）保持数字不动。
 */
export function preserveBigIds(text: string): string {
  return text.replace(/"([A-Za-z]*[Ii]d)":(\d{15,})/g, '"$1":"$2"');
}

/**
 * 将有限数字格式化为不含科学计数法的十进制字符串。
 * JS 的 `String(7e-7)` 会输出 `"7e-7"`，币安接口按 `-1100`/`-1111` 拒单。
 */
export function formatPlainNumber(value: number): string {
  const str = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(str);
  if (!match) return str;
  const sign = match[1] ?? '';
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? '';
  const exp = Number(match[4]);
  const digits = `${intPart}${fracPart}`;
  if (exp < 0) {
    const zeros = -exp - intPart.length;
    if (zeros >= 0) return `${sign}0.${'0'.repeat(zeros)}${digits}`;
    const splitAt = intPart.length + exp;
    return `${sign}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }
  const pad = exp - fracPart.length;
  if (pad >= 0) return `${sign}${digits}${'0'.repeat(pad)}`;
  const splitAt = intPart.length + exp;
  return `${sign}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
}

/**
 * 高优先级交易/风控请求：跳过 75% 行情软限速（仍严格遵守 429/418 退避），
 * 避免行情 K 线/OI 轮询把权重打到 75% 后阻塞止损、撤单、紧急平仓及下单前置查询。
 */
export function isTradingPriorityRequest(method: HttpMethod, path: string): boolean {
  if (method === 'GET') {
    return /^\/fapi\/v\d+\/(?:premiumIndex|order|algoOrder)(?:$|\?)/i.test(path);
  }
  if (method !== 'POST' && method !== 'DELETE') return false;
  return /^\/fapi\/v\d+\/(?:order|algoOrder|allOpenOrders|algoOpenOrders|leverage|marginType|positionSide\/dual)(?:$|\?)/i.test(
    path,
  );
}

/** Binance resets `X-MBX-USED-WEIGHT-1M` on its own one-minute boundary. */
export const WEIGHT_WINDOW_MS = 60_000;

/** 权重软限速 `WARN` 最短合并间隔（ms）；实际抑制窗取 `max(本值, waitMs)`，防并发扇出刷屏。 */
export const WEIGHT_PAUSE_WARN_MIN_GAP_MS = 5_000;

export interface WeightPauseWarnState {
  lastWarnAt: number;
  suppressedUntil: number;
  suppressedCount: number;
}

/**
 * 判断本次权重软限速暂停是否应输出 `WARN` 日志（纯函数，便于单测）。
 *
 * 多个并发请求同时撞上 75% 软限速时仅由首个请求输出告警，同一暂停窗内的重复等待
 * 折叠计数；若同分钟窗口内再次触发则附带合并条数，跨窗或时钟回拨后自动清零。
 */
export function evaluateWeightPauseWarn(
  state: WeightPauseWarnState,
  nowMs: number,
  waitMs: number,
): { emit: boolean; coalesced: number; next: WeightPauseWarnState } {
  if (state.lastWarnAt > 0 && nowMs >= state.lastWarnAt && nowMs < state.suppressedUntil) {
    return {
      emit: false,
      coalesced: 0,
      next: {
        lastWarnAt: state.lastWarnAt,
        suppressedUntil: state.suppressedUntil,
        suppressedCount: state.suppressedCount + 1,
      },
    };
  }
  const sameWindow =
    state.lastWarnAt > 0 && nowMs >= state.lastWarnAt && nowMs - state.lastWarnAt <= WEIGHT_WINDOW_MS;
  const coalesced = sameWindow ? state.suppressedCount : 0;
  const cooldownMs = Math.max(WEIGHT_PAUSE_WARN_MIN_GAP_MS, Math.max(0, waitMs));
  return {
    emit: true,
    coalesced,
    next: {
      lastWarnAt: nowMs,
      suppressedUntil: nowMs + cooldownMs,
      suppressedCount: 0,
    },
  };
}

/** 定时自动重校服务器时间周期（30 分钟），防止主机时钟慢漂导致集中 `-1021`。 */
export const TIME_SYNC_INTERVAL_MS = 30 * 60_000;

/**
 * 签名时间戳安全裕量（-200ms）：币安对「超前服务器时间（> +1000ms）」极度敏感，
 * 对略微落后则有 `recvWindow`（5000ms）兜底；主动向安全侧回退 200ms 消除本地时钟抖动撞线。
 */
export const TIMESTAMP_SAFETY_BUFFER_MS = 200;

/**
 * 单次请求内允许阻塞重试等待的最长 Retry-After（15 秒）。
 * 超过此阈值或遭遇 HTTP 418 IP 封禁时必须立即失败，禁止在请求内 `sleep` 几十分钟
 * 拖死 HTTP 接口（如新建机器人弹窗的 `/api/exchange-accounts`）。
 */
export const MAX_INLINE_RATE_LIMIT_WAIT_MS = 15_000;

/** 本地记录的币安 IP 封禁冷却上限（防止异常头值锁死进程）。 */
const MAX_IP_BAN_COOLDOWN_MS = 60 * 60_000;

/**
 * 进程内按 `baseUrl` 共享的币安 418 / -1003 封禁冷却截止时刻。
 * 一旦收到币安 IP 封禁或长周期限流响应，冷却期内禁止任何客户端继续向同一域名
 * 外发请求，彻底阻断「轮询撞 418 → 2 分钟升级为 30 分钟/3 天封禁」的雪崩螺旋。
 */
const ipBanUntilByBaseUrl = new Map<string, number>();

export function clearBinanceIpBanCooldown(baseUrl?: string): void {
  if (baseUrl) {
    ipBanUntilByBaseUrl.delete(baseUrl);
  } else {
    ipBanUntilByBaseUrl.clear();
  }
}

export function getBinanceIpBanRemainingMs(baseUrl: string, nowMs = Date.now()): number {
  const until = ipBanUntilByBaseUrl.get(baseUrl) ?? 0;
  if (until <= nowMs) {
    if (until > 0) ipBanUntilByBaseUrl.delete(baseUrl);
    return 0;
  }
  return until - nowMs;
}

/**
 * 从币安 418 / -1003 错误中解析封禁冷却截止时刻（毫秒）；非长周期封禁返回 0。
 */
export function parseBinanceBanUntilMs(
  error: Pick<BinanceApiError, 'httpStatus' | 'code' | 'retryAfterSeconds' | 'message'>,
  nowMs = Date.now(),
): number {
  const isIpBan = error.httpStatus === 418;
  const msgMatch = /IP banned until\s+(\d{12,15})/i.exec(error.message);
  if (msgMatch) {
    const parsedUntil = Number(msgMatch[1]);
    if (Number.isFinite(parsedUntil) && parsedUntil > nowMs) {
      return Math.min(nowMs + MAX_IP_BAN_COOLDOWN_MS, parsedUntil + 1_000);
    }
  }
  const retrySec = error.retryAfterSeconds ?? 0;
  if (isIpBan || (error.code === -1003 && retrySec >= 10)) {
    const waitMs =
      retrySec > 0
        ? Math.min(MAX_IP_BAN_COOLDOWN_MS, retrySec * 1000)
        : 120_000;
    return nowMs + Math.max(5_000, waitMs);
  }
  return 0;
}

/**
 * 收到一条新的 `x-mbx-used-weight-1m` 读数时，本地窗口锚点该怎么走。
 *
 * 抽成注入时间的纯函数，与 `decayWeight()` 同一个理由（AGENTS.md §5.4：导出的纯函数
 * 优先于需要打桩的对象）——「币安换窗」这件事没法在测试里真等一分钟。
 *
 * 两个重锚条件，缺一个就会失明：
 *
 *  1. **读数下降**（`reading < previous`）：服务器计数器归零重启的唯一无歧义信号。
 *     用挂钟分钟当锚点是相位盲的——币安的分钟边界不是我们的，提前重置等于朝着我们
 *     想躲开的那个上限连发。
 *  2. **本地窗口已过期**（`now - windowStart >= WEIGHT_WINDOW_MS`）：
 *     ⚠️ 这是补上的第二个条件，缺了它本文件就有一个真实缺陷。只认"读数下降"时，
 *     **币安换窗后新窗口用量恰好 ≥ 本地记忆值** 的情形（`reading >= previous`）不触发
 *     重锚，锚点便一直停在旧窗口起点；`decayWeight()` 于是看到 `elapsed >= 60s` 直接
 *     返回 0，**把新窗口的真实用量整段忽略** —— 软限速对整个新窗口失明，只剩币安自己
 *     的 429 与 418 IP 封禁兜底（正是本文件顶部极力要避免的结局）。时间过期本身就是
 *     充分信号：币安窗口最多 60 秒，本地 60 秒后的读数必属新窗口。
 *
 * @param previousReading 上一次记账的读数（尚无读数时为 0）
 * @param windowStartMs   本地记录的窗口起点；0 = 从未收到过任何读数
 * @param nowMs           当前本地时间
 * @param reading         本条响应携带的读数
 * @returns 需要重锚时返回 `nowMs`，否则返回 0（调用方据此保持原锚点不动）。
 *          首次收到读数（`windowStartMs === 0`）一定重锚。
 */
export function reanchorWindow(
  previousReading: number,
  windowStartMs: number,
  nowMs: number,
  reading: number,
): number {
  const firstEver = windowStartMs === 0;
  const dropped = reading < previousReading;
  const stale = nowMs - windowStartMs >= WEIGHT_WINDOW_MS;
  return dropped || firstEver || stale ? nowMs : 0;
}

/**
 * How much of a weight reading we still believe is charged, `elapsedMs` into the
 * window it belongs to.
 *
 * **Why this is not just "the last observed reading".** The header is the only
 * thing that ever resets the counter, and several responses legitimately omit it
 * — a 429 is the important one, because that is exactly the moment the counter is
 * highest. With no decay the stale high reading survives indefinitely and every
 * subsequent request sleeps `min(remaining, 10s)`, so the trading loop stalls in
 * 10-second steps until some unrelated header-bearing response happens to arrive
 * and clears it. The old code's `weightResetAt` was meant to guard against that,
 * but it was overwritten by every header-bearing response, so it only postponed
 * the same stall.
 *
 * Decaying instead charges the last observed figure only for the part of the
 * window that has not elapsed. This **over**-estimates, never under-estimates, so
 * it errs toward slowing down rather than toward tripping the limit — exact
 * accounting is the server's job, ours is only to stay clear of it.
 *
 * A pure function with `elapsedMs` injected rather than calling `Date.now()`
 * inside, so the decay curve is unit-testable without waiting a real minute
 * (AGENTS.md §5.4: 导出的纯函数优先于需要打桩的对象).
 *
 * @param reading        the last `x-mbx-used-weight-1m` value, or 0 if none.
 * @param windowStartMs  local time at which that reading's window opened, or 0
 *                       when no header has ever been seen.
 * @param nowMs          current local time.
 */
export function decayWeight(reading: number, windowStartMs: number, nowMs: number): number {
  if (!(reading > 0)) return 0;
  if (windowStartMs === 0) {
    // Unanchored: no header has ever arrived, so there is nothing to decay
    // against. Trust the reading rather than throwing the budget away.
    return reading;
  }
  const elapsed = nowMs - windowStartMs;
  if (elapsed <= 0) return reading;
  if (elapsed >= WEIGHT_WINDOW_MS) return 0;
  return reading * (1 - elapsed / WEIGHT_WINDOW_MS);
}

/**
 * Low-level Binance USDⓈ-M Futures REST transport.
 *
 * Responsibilities kept here, and only here:
 *  - HMAC-SHA256 request signing with a live server-time offset
 *  - automatic recovery from `-1021` (timestamp drift) and 429/418 (throttling)
 *  - request-weight accounting from the `X-MBX-USED-WEIGHT-1M` header
 *  - admission control: at most `MAX_IN_FLIGHT_REQUESTS` concurrent requests,
 *    checked against the weight budget *before* each one leaves
 *
 * Everything above this file deals in domain objects, never in signatures.
 */
export class BinanceRest {
  readonly baseUrl: string;
  readonly endpoints: BinanceEndpoints;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly recvWindow: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  /** `serverTime - localTime`, in milliseconds. */
  private timeOffset = 0;
  private lastTimeSyncAt = 0;
  /** 单飞校时 Promise 锁：并发 `-1021` 或定时重校时共用同一个 `/fapi/v1/time` 探针。 */
  private syncTimeInFlight: Promise<number> | null = null;

  /** 进程级按 `baseUrl` 共享的出口 IP 权重与快车道并发闸门。 */
  private readonly governor: SharedIpRateGovernor;
  /** Requests currently in flight on THIS client instance, used to bound per-client fan-out width. */
  private inFlight = 0;
  private readonly maxInFlight: number;

  constructor(options: BinanceRestOptions = {}) {
    const environment: BinanceEnvironment = options.environment ?? 'production';
    this.endpoints = resolveEndpoints(environment);
    this.baseUrl = this.endpoints.rest;
    const useShared = options.useSharedGovernor ?? !process.env.NODE_TEST_CONTEXT;
    this.governor = useShared
      ? getSharedIpRateGovernor(this.baseUrl)
      : new SharedIpRateGovernor(normalizeGovernorBaseUrl(this.baseUrl));

    this.apiKey = options.apiKey ?? '';
    this.apiSecret = options.apiSecret ?? '';
    this.recvWindow = options.recvWindow ?? 5000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.maxInFlight = Math.max(1, options.maxInFlight ?? MAX_IN_FLIGHT_REQUESTS);
  }

  /** Most recent IP-shared weight reading, surfaced on the dashboard. */
  get usedWeight1m(): number {
    return this.governor.usedWeight1m;
  }

  set usedWeight1m(value: number) {
    this.governor.usedWeight1m = value;
  }

  /**
   * Per-minute weight budget shared per baseUrl. Seeded with the production figure
   * and replaced from `exchangeInfo.rateLimits` during bootstrap.
   */
  get weightLimitPerMinute(): number {
    return this.governor.weightLimitPerMinute;
  }

  set weightLimitPerMinute(value: number) {
    this.governor.weightLimitPerMinute = value;
  }

  private get weightWindowStart(): number {
    return this.governor.weightWindowStart;
  }

  private set weightWindowStart(value: number) {
    this.governor.weightWindowStart = value;
  }

  private get weightPauseWarnState(): WeightPauseWarnState {
    return this.governor.weightPauseWarnState;
  }

  private set weightPauseWarnState(value: WeightPauseWarnState) {
    this.governor.weightPauseWarnState = value;
  }

  /** 当前域名共享 IP 级总并发在途数（跨本进程所有同域名客户端）。 */
  get sharedInFlightCount(): number {
    return this.governor.inFlightCount;
  }

  /** 当前域名共享 IP 级最大总并发数。 */
  get sharedMaxInFlight(): number {
    return this.governor.maxInFlight;
  }

  get isTestnet(): boolean {
    return this.endpoints.isTestnet;
  }

  get hasCredentials(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  /**
   * 按分钟窗口衰减后的当前真实权重占用（供 `/api/system` 展示用）。
   * 避免闲置期间把几分钟前某次尖峰的旧 `usedWeight1m` 一直钉在界面上。
   */
  currentUsedWeight1m(nowMs = Date.now()): number {
    return Math.round(decayWeight(this.usedWeight1m, this.weightWindowStart, nowMs));
  }

  /** 按币安服务端时钟偏移校正后的当前毫秒时间戳。 */
  serverNowMs(): number {
    return Date.now() + this.timeOffset;
  }

  /* ---------------------------------------------------------------------- */
  /*  Time synchronisation                                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * Pin our clock to Binance's. A drift beyond `recvWindow` produces `-1021`
   * on every signed call, so this runs once at startup, periodically every
   * 30 minutes, and on demand (single-flight locked to prevent `-1021` storms).
   */
  async syncTime(force = false): Promise<number> {
    if (this.syncTimeInFlight) {
      return this.syncTimeInFlight;
    }
    const now = Date.now();
    if (!force && this.lastTimeSyncAt > 0 && now - this.lastTimeSyncAt < 60_000) {
      return this.timeOffset;
    }
    const task = (async (): Promise<number> => {
      const before = Date.now();
      /*
       * `skipSlot: true` —— 它必须在**不占并发槽位**的前提下发出。
       *
       * 这个探针是在 `-1021` 的重试分支里被调用的，而那一刻调用方**正握着槽位**。
       * 六个在途签名请求同时被时钟跳变打成 `-1021` 时，如果探针也要排队等槽位，
       * 就会出现"六个都持槽等第七个槽位、而槽位要等它们自己返回才释放"的闭环 ——
       * 整个 REST 客户端（交易、对账、撤单、挂保护单）永久卡死。
       * 探针权重只有 1，不占槽位不会影响限流。
       */
      const { serverTime } = await this.request<{ serverTime: number }>('GET', '/fapi/v1/time', {}, {
        retries: 2,
        skipWeightGate: true,
        skipSlot: true,
      });
      const after = Date.now();
      const rtt = after - before;
      // Assume the response was generated roughly halfway through the round trip.
      this.timeOffset = serverTime + Math.floor(rtt / 2) - after;
      this.lastTimeSyncAt = after;
      if (Math.abs(this.timeOffset) > 1000) {
        log.warn(`检测到时钟偏移 ${this.timeOffset}ms —— 本次请求已按校正后的时间戳签名`);
      }
      return this.timeOffset;
    })();
    this.syncTimeInFlight = task;
    try {
      return await task;
    } finally {
      if (this.syncTimeInFlight === task) {
        this.syncTimeInFlight = null;
      }
    }
  }

  private timestamp(): number {
    return Date.now() + this.timeOffset - TIMESTAMP_SAFETY_BUFFER_MS;
  }

  /* ---------------------------------------------------------------------- */
  /*  Public helpers                                                         */
  /* ---------------------------------------------------------------------- */

  async publicGet<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.request<T>('GET', path, params, {});
  }

  async signedRequest<T>(
    method: HttpMethod,
    path: string,
    params: Record<string, unknown> = {},
    options: { retries?: number; avoidAmbiguousRetry?: boolean } = {},
  ): Promise<T> {
    if (!this.hasCredentials) {
      throw new Error(`签名接口 ${path} 需要 API 凭据`);
    }
    return this.request<T>(method, path, params, {
      signed: true,
      retries: options.retries ?? this.maxRetries,
      ...(options.avoidAmbiguousRetry ? { avoidAmbiguousRetry: true } : {}),
    });
  }

  /**
   * A request that carries the API key but is **not** HMAC-signed.
   *
   * The `listenKey` endpoints are security type `USER_STREAM`: they authenticate
   * with the `X-MBX-APIKEY` header alone and take no `timestamp`/`signature`.
   * Sending a signature would be harmless but pointless, and omitting the key
   * yields a 401.
   */
  async keyedRequest<T>(
    method: HttpMethod,
    path: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.apiKey) throw new Error(`Endpoint ${path} requires an API key`);
    return this.request<T>(method, path, params, { retries: this.maxRetries });
  }

  /* ---------------------------------------------------------------------- */
  /*  Core transport                                                         */
  /* ---------------------------------------------------------------------- */

  private async request<T>(
    method: HttpMethod,
    path: string,
    params: Record<string, unknown>,
    options: RequestOptions,
  ): Promise<T> {
    const banRemainingMs = getBinanceIpBanRemainingMs(this.baseUrl);
    if (banRemainingMs > 0) {
      const remSec = Math.max(1, Math.ceil(banRemainingMs / 1000));
      throw new BinanceApiError(
        -1003,
        `IP 处于币安限流冷却期（剩余 ${remSec}s），已暂停外发请求以防封禁升级`,
        418,
        remSec,
        path,
      );
    }

    const retries = options.retries ?? 0;
    const isPriority = isTradingPriorityRequest(method, path);
    const bypassWeightSoftLimit = options.skipWeightGate === true || isPriority;
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      // Wait for weight budget OUTSIDE the concurrency slot so slow market-data
      // pacing never starves trading orders or other unblocked requests.
      //
      // The time-sync probe is the one exception — see `skipSlot`. Holding a slot
      // across it is what turns "clock drifted" into "client deadlocked".
      const holdsSlot = options.skipSlot !== true;
      let backoffMs = 0;
      if (holdsSlot) {
        await this.acquireSlotWithWeightGate(bypassWeightSoftLimit, isPriority);
      } else if (!bypassWeightSoftLimit) {
        await this.respectWeightBudget();
      }
      try {
        // 每 30 分钟自动无感重校一次服务器时钟（仅当已校过时且非探针自身），预防主机慢漂集中触发 -1021。
        if (
          options.signed === true &&
          path !== '/fapi/v1/time' &&
          this.lastTimeSyncAt > 0 &&
          Date.now() - this.lastTimeSyncAt >= TIME_SYNC_INTERVAL_MS
        ) {
          await this.syncTime(false).catch((syncErr) => {
            log.debug(`定期自动校时失败（沿用现有偏移继续请求）：${(syncErr as Error).message}`);
          });
        }
        const syncedBeforeAttempt = this.lastTimeSyncAt;
        try {
          return await this.attempt<T>(method, path, params, options.signed === true);
        } catch (error) {
          lastError = error;

          if (error instanceof BinanceApiError) {
            // Clock drift: re-sync (single-flight) and retry immediately — the request itself was fine.
            if (error.isTimestampError && attempt < retries) {
              log.warn(`签名时间戳被 ${path} 拒绝；重新校时后重试`);
              if (this.lastTimeSyncAt <= syncedBeforeAttempt) {
                await this.syncTime(true);
              }
              continue;
            }

            // Throttled: honour short Retry-After (<= 15s), but fail fast on HTTP 418
            // IP bans or long Retry-After so callers (e.g. UI routes) never hang for 30m.
            if (error.isRateLimited) {
              const banUntilMs = parseBinanceBanUntilMs(error);
              if (banUntilMs > 0) {
                const prev = ipBanUntilByBaseUrl.get(this.baseUrl) ?? 0;
                if (banUntilMs > prev) {
                  ipBanUntilByBaseUrl.set(this.baseUrl, banUntilMs);
                  const remSec = Math.max(1, Math.ceil((banUntilMs - Date.now()) / 1000));
                  log.warn(
                    `${path} 触发币安限流冷却（HTTP ${error.httpStatus} / 错误码 ${error.code}，剩余 ${remSec}s），已激活同域名熔断停止外发请求以防封禁升级`,
                  );
                }
                throw error;
              }
              const requestedWaitMs = error.retryAfterSeconds
                ? error.retryAfterSeconds * 1000
                : Math.min(MAX_INLINE_RATE_LIMIT_WAIT_MS, 2 ** attempt * 1000);
              if (attempt < retries && requestedWaitMs <= MAX_INLINE_RATE_LIMIT_WAIT_MS) {
                backoffMs = requestedWaitMs;
                log.warn(`${path} 被限流（错误码 ${error.code}）；等待 ${backoffMs}ms 后重试`);
              } else {
                throw error;
              }
            } else if (error.isFilterError || error.isSymbolError || error.isInsufficientMargin) {
              // Filter/validation/symbol problems are deterministic — retrying wastes weight.
              throw error;
            } else if (attempt < retries && (error.httpStatus === 500 || error.httpStatus === 503)) {
              if (options.avoidAmbiguousRetry) {
                /*
                 * A 5xx may well have been executed before the gateway failed —
                 * the answer is "unknown", not "rejected". Never resend an order on it.
                 */
                log.warn(
                  `${path} 返回 ${error.httpStatus} —— 这是"结果未知"，按约定不重发（避免重复下单）。`,
                );
                throw error;
              }
              backoffMs = 2 ** attempt * 500;
            } else {
              throw error;
            }
          } else if (attempt < retries) {
            // Transport-level failure (DNS, TLS, socket reset, timeout).
            if (options.avoidAmbiguousRetry) {
              /*
               * The request may have reached Binance and been filled; only the
               * response was lost. Resending is how one position becomes two.
               */
              log.warn(
                `${path} 网络传输错误（${(error as Error).message}）—— 这是"结果未知"，按约定不重发（避免重复下单）。`,
              );
              throw error;
            }
            backoffMs = 2 ** attempt * 500;
            log.warn(`${path} 网络传输错误（${(error as Error).message}）；${backoffMs}ms 后重试`);
          } else {
            throw error;
          }
        }
      } finally {
        /*
         * 必须在退避 `sleep(backoffMs)` 之前释放并发槽（2026-11-23 修复）：
         * 原实现在 try/catch 内 `await sleep(...)`，6 个并发请求同时撞 429 时会死锁
         * 全部并发槽位长达 30 秒，连止损/紧急平仓都被行情重试卡死。
         */
        if (holdsSlot) this.releaseSlot(isPriority);
      }
      if (backoffMs > 0) await sleep(backoffMs);
    }

    throw lastError instanceof Error ? lastError : new Error(`Request to ${path} failed`);
  }

  /**
   * 拿并发槽位，同时在槽位**外部**完成权重软限速等待：
   * 若入队拿到槽后发现权重已被其它响应推高到 75%+，立刻释放槽位再 sleep，
   * 绝不持槽休眠 10 秒而把止损/平仓等高优先级请求堵死在队列外。
   */
  private async acquireSlotWithWeightGate(
    bypassWeightSoftLimit: boolean,
    isPriority: boolean,
  ): Promise<void> {
    for (;;) {
      if (!bypassWeightSoftLimit) {
        await this.respectWeightBudget();
      }
      await this.acquireSlot(isPriority);
      if (bypassWeightSoftLimit) return;
      if (this.weightPauseMs() <= 0) return;
      this.releaseSlot(isPriority);
    }
  }

  /**
   * 原子申请「实例自身并发槽 + 同域名 IP 级共享并发槽（含 4 路交易快车道预留）」。
   * 只有当两道上限同时允许时才占用槽位，确保零空槽占压、零跨客户端饥饿与零死锁。
   */
  private async acquireSlot(isPriority: boolean): Promise<void> {
    if (this.inFlight < this.maxInFlight && this.governor.canAcquire(isPriority)) {
      this.inFlight += 1;
      this.governor.takeSlot(isPriority);
      return;
    }
    await new Promise<void>((resolve) => {
      this.governor.enqueueWaiter({
        priority: isPriority,
        canProceed: () => this.inFlight < this.maxInFlight,
        grant: () => {
          this.inFlight += 1;
          resolve();
        },
      });
    });
  }

  private releaseSlot(isPriority: boolean): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.governor.releaseSlot(isPriority);
  }

  /** Requests in flight right now. Exposed for tests and for the dashboard. */
  get inFlightCount(): number {
    return this.inFlight;
  }

  /** The configured fan-out ceiling, so the dashboard can show `n / max`. */
  get maxInFlightPerRequest(): number {
    return this.maxInFlight;
  }

  private async attempt<T>(
    method: HttpMethod,
    path: string,
    params: Record<string, unknown>,
    signed: boolean,
  ): Promise<T> {
    const search = new URLSearchParams();

    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          throw new Error(`Binance 请求参数 ${key} 非有限数值：${String(value)}`);
        }
        search.append(key, formatPlainNumber(value));
      } else {
        search.append(key, String(value));
      }
    }

    if (signed) {
      search.append('timestamp', String(this.timestamp()));
      search.append('recvWindow', String(this.recvWindow));
      // The signature must cover the exact parameter string that is transmitted,
      // so it is computed from `search` and appended last.
      const signature = createHmac('sha256', this.apiSecret).update(search.toString()).digest('hex');
      search.append('signature', signature);
    }

    const query = search.toString();
    const url = query ? `${this.baseUrl}${path}?${query}` : `${this.baseUrl}${path}`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'auto-quant/0.1',
    };
    if (this.apiKey) headers['X-MBX-APIKEY'] = this.apiKey;

    const response = await fetch(url, {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    this.captureWeight(response.headers);

    const text = await response.text();

    if (!response.ok) {
      throw this.toApiError(text, response, path);
    }

    if (!text) return undefined as T;

    try {
      return JSON.parse(preserveBigIds(text)) as T;
    } catch {
      throw new Error(`Binance returned non-JSON payload from ${path}: ${text.slice(0, 200)}`);
    }
  }

  private captureWeight(headers: Headers): void {
    const raw = headers.get('x-mbx-used-weight-1m');
    if (!raw) return;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return;
    /*
     * 重锚条件写在 `reanchorWindow()` 里（纯函数，可单测）：
     * 读数下降、或本地窗口已过期 —— 后者缺了会让整个新窗口失明。详见那个函数的注释。
     */
    const now = Date.now();
    const reanchor = reanchorWindow(this.usedWeight1m, this.weightWindowStart, now, parsed);
    if (reanchor > 0) this.weightWindowStart = reanchor;
    this.usedWeight1m = parsed;
  }

  /**
   * Weight we believe is still charged against the current window.
   *
   * **Why this is not just `usedWeight1m`.** The header is the only thing that
   * ever resets the counter, and several responses legitimately omit it — a 429
   * is the important one, because that is exactly the moment the counter is
   * highest. With no decay the stale high reading survives indefinitely and
   * every subsequent request sleeps `min(remaining, 10s)`, so the trading loop
   * stalls in 10-second steps until some unrelated header-bearing response
   * happens to arrive and clears it. On the *old* code `weightResetAt` was the
   * guard against that; it was overwritten by every header-bearing response,
   * which is the same bug on a longer leash.
   *
   * Decay instead: charge the last observed figure only for the part of the
   * window that has not elapsed yet. That is an *over*-estimate, never an
   * under-estimate, so it stays conservative in the safe direction — the exact
   * accounting is the server's job, ours is only to not trip it.
   */
  private decayedWeight(now: number): number {
    return decayWeight(this.usedWeight1m, this.weightWindowStart, now);
  }

  /**
   * 计算权重软限速需要暂停的毫秒数（纯判断，不休眠）。
   * 抽出来供 `acquireSlotWithWeightGate` 在拿槽后快速决定是否释放槽位退让。
   */
  private weightPauseMs(now = Date.now()): number {
    const charged = this.decayedWeight(now);
    if (charged <= 0) {
      if (this.usedWeight1m > 0) {
        // The window rolled over, so the previous reading is no longer charged.
        this.usedWeight1m = 0;
      }
      return 0;
    }

    /*
     * ⚠️ **严禁把衰减估算值 `charged` 写回 `this.usedWeight1m`（2026-11-23 P1 修复）**。
     *
     * `usedWeight1m` 是 `weightWindowStart` 时刻的真实服务端读数基准；每次放行前覆盖它
     * 却不改 `weightWindowStart`，会让并发请求反复乘衰减系数导致计数在毫秒内指数归零，
     * 软限速彻底失效并破坏 `reanchorWindow()` 的读数回落判据。
     */
    if (charged < this.weightLimitPerMinute * WEIGHT_SOFT_LIMIT) return 0;

    const remaining = Math.max(0, this.weightWindowStart + WEIGHT_WINDOW_MS - now);
    return Math.min(remaining, 10_000);
  }

  /** Proactively slow down before Binance starts rejecting us (always called OUTSIDE the slot). */
  private async respectWeightBudget(): Promise<void> {
    const now = Date.now();
    const waitMs = this.weightPauseMs(now);
    if (waitMs <= 0) return;

    const gate = evaluateWeightPauseWarn(this.weightPauseWarnState, now, waitMs);
    this.weightPauseWarnState = gate.next;
    if (gate.emit) {
      const charged = this.decayedWeight(now);
      const suffix =
        gate.coalesced > 0 ? ` (coalesced ${gate.coalesced} duplicate warnings)` : '';
      log.warn(
        `weight budget ~${Math.round(charged)}/${this.weightLimitPerMinute} consumed; pausing ${waitMs}ms${suffix}`,
      );
    }
    await sleep(waitMs);
  }

  private toApiError(text: string, response: Response, path: string): BinanceApiError {
    let code = response.status;
    let message = response.statusText || 'request failed';

    try {
      const body = JSON.parse(text) as BinanceErrorBody;
      if (typeof body.code === 'number') code = body.code;
      if (typeof body.msg === 'string') message = body.msg;
    } catch {
      if (text) message = text.slice(0, 300);
    }

    const retryAfter = response.headers.get('retry-after');
    const retryAfterSeconds = retryAfter ? Number.parseInt(retryAfter, 10) : null;

    return new BinanceApiError(
      code,
      message,
      response.status,
      Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : null,
      path,
    );
  }
}
