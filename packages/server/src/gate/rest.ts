/**
 * Gate.io API v4 的 HTTP 客户端（USDT 本位永续）。
 *
 * ## 职责边界（与 `binance/rest.ts` 同一条纪律）
 *
 * 这一层只做四件事：**签名、发请求、错误映射、并发限制**。
 * 上层（`account.ts` / `orders.ts`）只拿领域对象，永远看不到签名。
 *
 * ## Gate 的签名形式（与币安完全不同，容易写错）
 *
 * ```
 *   签名字符串 = METHOD + "\n"
 *              + URL    + "\n"     ← 是 path（含 /api/v4），不含协议与域名
 *              + QUERY  + "\n"     ← 参数字符串（无参数时为空串）
 *              + HexEncode(SHA512(requestBody)) + "\n"   ← 无 body 时是空串的 SHA512
 *              + Timestamp                       ← **秒级**
 *   签名 = HexEncode(HMAC_SHA512(secret, 签名字符串))
 * ```
 *
 * 请求头：`KEY`、`Timestamp`、`SIGN`。时间戳超过约 60 秒就会被拒
 * （`INVALID_HEADER_VALUE` / `REQUEST_EXPIRED`），所以这里每次请求都取当前时间，
 * 不做缓存 —— 跟币安那种"同步一次服务器时间再用偏移"的策略不同（Gate 是
 * 请求级时间戳，同步一次的收益很小）。
 */
import { createHash, createHmac } from 'node:crypto';
import { createLogger } from '../logger.js';
import { resolveGateEndpoints, type GateEnvironment } from './endpoints.js';
import { GateApiError, type GateErrorBody } from './types.js';

const log = createLogger('gate:rest');

/** 单次请求超时。与币安那层一致（交易所列表接口通常 < 1 秒）。 */
export const GATE_TIMEOUT_MS = 15_000;

/** 同时在途的请求上限（Gate 对私有接口有限频；并发太高会撞 `TOO_MANY_REQUESTS`）。 */
export const GATE_MAX_IN_FLIGHT = 6;

/** 定期自动重校服务器时间周期（30 分钟），防止主机时钟慢漂触发 `REQUEST_EXPIRED`。 */
export const GATE_TIME_SYNC_INTERVAL_MS = 30 * 60_000;

/** 默认重试次数（429 限流、REQUEST_EXPIRED 时钟漂移、GET 瞬时 5xx）。 */
export const GATE_DEFAULT_MAX_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 将 Gate 特有错误标签补齐为本系统交易循环可识别的统一错误语义：
 * - `ORDER_POC_IMMEDIATE` → `-5022: Post Only`（触发退让与 GTC 回退）
 * - `POSITION_NOT_FOUND` / reduce-only 拒单 → `-4509`（条件单）或 `-2022`（平仓/减仓单）
 * - `DUAL_MODE` 等持仓模式冲突 → `-4061`
 */
export function gateSemanticSuffix(label: string, detail: string, path: string): string {
  const combined = `${label} ${detail}`;
  if (/^ORDER_POC_IMMEDIATE$/i.test(label) || /\bORDER_POC_IMMEDIATE\b/i.test(combined)) {
    return ' [-5022: Post Only order rejected]';
  }
  const isPriceOrder = path.includes('/price_orders');
  if (
    /^(?:POSITION_NOT_FOUND|NO_POSITION|POSITION_EMPTY)$/i.test(label) ||
    /\bPOSITION_NOT_FOUND\b/i.test(combined)
  ) {
    return isPriceOrder
      ? ' [-4509: Time in Force (TIF) GTE can only be used with open positions]'
      : ' [-2022: ReduceOnly Order is rejected]';
  }
  if (
    /^(?:ORDER_)?REDUCE_(?:ONLY|EXCEEDED|ONLY_CONFLICT)$/i.test(label) ||
    /\bREDUCE_EXCEEDED\b/i.test(combined)
  ) {
    return isPriceOrder
      ? ' [-4509: Time in Force (TIF) GTE can only be used with open positions]'
      : ' [-2022: ReduceOnly Order is rejected]';
  }
  if (/DUAL_(?:POSITION_)?MODE|MISMATCH_POSITION_MODE/i.test(label)) {
    return " [-4061: Order's position side does not match user's setting]";
  }
  return '';
}

function isGateTimestampError(error: GateApiError): boolean {
  if (/^(?:REQUEST_EXPIRED|INVALID_TIMESTAMP)$/i.test(error.label)) return true;
  if (/^INVALID_HEADER_VALUE$/i.test(error.label) && /timestamp/i.test(error.message)) return true;
  return /\bREQUEST_EXPIRED\b|gap between request Timestamp|timestamp.*expired/i.test(error.message);
}

function isGateRateLimited(error: GateApiError): boolean {
  return error.status === 429 || /^TOO_MANY_REQUESTS$/i.test(error.label);
}

function isGatePriorityTradingRequest(method: GateHttpMethod, path: string): boolean {
  if (method !== 'POST' && method !== 'DELETE') return false;
  return /^\/futures\/usdt\/(?:orders|price_orders|positions|dual_mode)(?:\/|$)/i.test(path);
}

/**
 * 空字符串的 SHA512 hex。
 *
 * Gate 文档把它当常量给出来；这里**自己算**而不是抄常量 —— 抄错一位的话
 * 所有无 body 的 GET 请求都会签名失败，而错误信息只会说"签名不匹配"，
 * 排查方向会被带偏。
 */
export const EMPTY_BODY_SHA512 = createHash('sha512').update('').digest('hex');

export type GateHttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface GateRestOptions {
  apiKey: string;
  apiSecret: string;
  environment?: GateEnvironment | string | null;
  /** 测试注入用。默认全局 `fetch`。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 429 / REQUEST_EXPIRED / GET 瞬时故障的最大重试次数（默认 3）。 */
  maxRetries?: number;
  /** 指数退避基数毫秒数（默认 300ms；测试可调小避免等待）。 */
  retryDelayMs?: number;
}

/** 已排序并编码好的查询串（签名与请求 URL 用同一份，避免两处不一致）。 */
export function buildQueryString(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  const parts: string[] = [];
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join('&');
}

/**
 * 计算 Gate API v4 的签名字符串（不含 HMAC）。
 *
 * 单独导出来是为了**能直接测**：签名串拼错时，HMAC 结果一定是错的，
 * 但"错在哪一段"只有把中间值拿出来才看得见。
 */
export function gateSignString(input: {
  method: GateHttpMethod;
  /** 含 `/api/v4` 前缀的 path，例如 `/api/v4/futures/usdt/accounts`。 */
  url: string;
  query: string;
  /** 原始请求体文本（无 body 时传空串）。 */
  body: string;
  /** **秒级**时间戳。 */
  timestamp: number;
}): string {
  const bodyHash = input.body === '' ? EMPTY_BODY_SHA512 : createHash('sha512').update(input.body).digest('hex');
  return [input.method.toUpperCase(), input.url, input.query, bodyHash, String(input.timestamp)].join('\n');
}

/** 对签名字符串做 HMAC-SHA512，返回 hex。 */
export function gateSignature(input: {
  method: GateHttpMethod;
  url: string;
  query: string;
  body: string;
  timestamp: number;
  secret: string;
}): string {
  return createHmac('sha512', input.secret).update(gateSignString(input)).digest('hex');
}

/**
 * 保留 Gate 响应里超过 `Number.MAX_SAFE_INTEGER`（16 位）的 64 位整数 ID 精度（2026-11-24 实测 P0 修复）。
 *
 * 实测 Gate 测试网 `/futures/usdt/orders` 返回 17 位整数（如 `29836347847423509`），
 * `/futures/usdt/price_orders` 返回 19 位整数（如 `2120981814880239616`）。
 * 裸 `JSON.parse` 会按 IEEE-754 float64 舍入末位（`...509` → `...508`，`...616` → `...600`），
 * 随后 `GET`/`DELETE /price_orders/{id}` 全打向不存在的单号返回 404，而 `cancelOrder` 又把 404
 * 当成"已撤"——导致旧条件单与限价单永远撤不掉、在 Gate 侧无限堆积。
 *
 * 优先用 ECMAScript `JSON.parse` reviver 的 `context.source`（Node 22 原生支持，语法感知不误伤字符串）；
 * 若运行时无 `context.source`，降级到正则预处理（同 `binance/rest.ts` 的 `preserveBigIds`）。
 */
export function preserveGateBigIds(text: string): string {
  return text.replace(/"([A-Za-z0-9_]*[Ii]d)"\s*:\s*(\d{15,})/g, '"$1":"$2"');
}

const HAS_JSON_PARSE_SOURCE = (() => {
  let supported = false;
  JSON.parse('1', ((_k: string, _v: unknown, ctx?: { source?: string }) => {
    supported = typeof ctx?.source === 'string';
    return _v;
  }) as Parameters<typeof JSON.parse>[1]);
  return supported;
})();

export function parseGateJson(text: string): unknown {
  if (HAS_JSON_PARSE_SOURCE) {
    return JSON.parse(
      text,
      ((_key: string, value: unknown, context?: { source?: string }) => {
        if (
          typeof value === 'number' &&
          !Number.isSafeInteger(value) &&
          typeof context?.source === 'string' &&
          /^-?\d+$/.test(context.source)
        ) {
          return context.source;
        }
        return value;
      }) as Parameters<typeof JSON.parse>[1],
    ) as unknown;
  }
  return JSON.parse(preserveGateBigIds(text)) as unknown;
}

/** 一个极简的并发闸门：超过上限就排队。 */
class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export class GateRest {
  readonly endpoints = resolveGateEndpoints(undefined);
  private readonly baseUrl: string;
  /** 签名用的 API 前缀（`/api/v4`）——从 base URL 的 path 里取，不硬编码。 */
  private readonly apiPrefix: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly gate = new Semaphore(GATE_MAX_IN_FLIGHT);
  /** `serverTime - localTime`（毫秒），由 `/spot/time` 或响应头 `Date` 校准。 */
  private timeOffsetMs = 0;
  private lastTimeSyncAt = 0;
  private syncTimeInFlight: Promise<number> | null = null;
  /** 触发限流或剩余配额耗尽时的本地解禁时间（ms）。 */
  private rateLimitResetAtMs = 0;

  constructor(options: GateRestOptions) {
    const endpoints = resolveGateEndpoints(options.environment);
    this.endpoints = endpoints;
    this.baseUrl = endpoints.rest.replace(/\/+$/, '');
    this.apiPrefix = new URL(this.baseUrl).pathname.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? GATE_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? GATE_DEFAULT_MAX_RETRIES);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 300);
  }

  /** 按服务端时钟偏移校正后的当前毫秒时间戳。 */
  serverNowMs(): number {
    return Date.now() + this.timeOffsetMs;
  }

  /**
   * 同步 Gate 服务器时钟（单飞锁 + 不占并发槽位，避免并发 `REQUEST_EXPIRED` 死锁）。
   * 优先查公开接口 `GET /spot/time`；若该端点不可用或返回异常，退回 HTTP 响应头 `Date`。
   */
  async syncTime(force = false, fallbackServerMs?: number): Promise<number> {
    if (this.syncTimeInFlight) {
      return this.syncTimeInFlight;
    }
    const now = Date.now();
    if (!force && this.lastTimeSyncAt > 0 && now - this.lastTimeSyncAt < 60_000) {
      return this.timeOffsetMs;
    }
    const task = (async (): Promise<number> => {
      const before = Date.now();
      let serverMs: number | undefined;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/spot/time`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        const text = await res.text();
        if (res.ok && text.trim() !== '') {
          try {
            const data = parseGateJson(text) as { server_time?: number | string };
            const rawTime = Number(data?.server_time);
            if (Number.isFinite(rawTime) && rawTime > 0) {
              serverMs = rawTime < 1e12 ? rawTime * 1000 : rawTime;
            }
          } catch {
            /* ignore non-JSON */
          }
        }
        if (serverMs === undefined) {
          const dateHeader = res.headers.get('date');
          if (dateHeader) {
            const parsedDate = Date.parse(dateHeader);
            if (Number.isFinite(parsedDate) && parsedDate > 0) serverMs = parsedDate;
          }
        }
      } catch {
        /* 探针失败时回落到调用方带入的响应头 Date */
      } finally {
        clearTimeout(timer);
      }
      if (serverMs === undefined && fallbackServerMs !== undefined && Number.isFinite(fallbackServerMs)) {
        serverMs = fallbackServerMs;
      }
      if (serverMs !== undefined) {
        const after = Date.now();
        const rtt = Math.max(0, after - before);
        this.timeOffsetMs = serverMs + Math.floor(rtt / 2) - after;
        this.lastTimeSyncAt = after;
        if (Math.abs(this.timeOffsetMs) > 5_000) {
          log.warn(`[gate] 检测到时钟偏移 ${this.timeOffsetMs}ms —— 请求签名时间戳已按服务端校正`);
        }
      }
      return this.timeOffsetMs;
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

  /** 公开接口（行情/合约信息），不需要签名。 */
  async publicGet<T>(path: string, params?: Record<string, unknown>): Promise<T> {
    return this.request<T>('GET', path, { params });
  }

  /**
   * 私有接口（账户/持仓/订单）。
   *
   * 默认签名；`signed: false` 只留给真正的公开端点（账号相关永远不会用它）。
   */
  async signed<T>(
    method: GateHttpMethod,
    path: string,
    options: { params?: Record<string, unknown>; body?: unknown } = {},
  ): Promise<T> {
    return this.request<T>(method, path, { ...options, signed: true });
  }

  private async request<T>(
    method: GateHttpMethod,
    path: string,
    options: { params?: Record<string, unknown>; body?: unknown; signed?: boolean },
  ): Promise<T> {
    /*
     * ⚠️ **path 里的 `?query` 必须拆出来**（2026-11-11 联调实测的 401）。
     *
     * Gate 的签名把「URL」与「QUERY」当**两段**：
     *   签名 URL 段 = path（不含 `?`），QUERY 段 = 参数字符串。
     * 如果调用方把 `?status=open` 直接拼进 path，签名 URL 段会带上它、
     * 而 QUERY 段为空 —— Gate 算出来的签名自然不匹配，返回
     * `INVALID_SIGNATURE`（实测 `/futures/usdt/orders?status=open` 就是这样失败的）。
     *
     * 这里统一拆开：path 保留 `?` 之前的部分，query 与 `params` 合并后
     * 再按同一份排序规则拼接 —— 调用方怎么写都不会签错。
     */
    const [rawPath, inlineQuery] = path.split('?');
    const inlineParams: Record<string, string> = {};
    if (inlineQuery) {
      for (const part of inlineQuery.split('&')) {
        if (part === '') continue;
        const [key, ...rest] = part.split('=');
        if (key) inlineParams[decodeURIComponent(key)] = decodeURIComponent(rest.join('='));
      }
    }
    const mergedParams = { ...inlineParams, ...(options.params ?? {}) };
    const normalized = rawPath!.startsWith('/') ? rawPath! : `/${rawPath}`;
    const query = buildQueryString(mergedParams);
    const bodyText = options.body === undefined ? '' : JSON.stringify(options.body);
    const url = `${this.baseUrl}${normalized}${query ? `?${query}` : ''}`;

    const baseHeaders: Record<string, string> = { Accept: 'application/json' };
    if (bodyText !== '') baseHeaders['Content-Type'] = 'application/json';

    /*
     * ⚠️ **签名必须在拿到并发槽之后、真正发出请求前计算**（2026-11-23 修复）。
     *
     * 原实现在 `this.gate.run()` 外面提前取 `Timestamp` 并计算 `SIGN`：
     * 高并发下多个慢请求排队超过 60 秒时，出队时签名已经过期被 Gate 拒成
     * `REQUEST_EXPIRED`。挪进队列内部后，每个请求发出前才生成实时时间戳。
     *
     * 退避休眠（429 / 5xx）必须在释放并发槽 `this.gate.run()` **之外**执行，
     * 防止多个 429 占满 6 个槽位死锁高优先级撤单/平仓请求。
     */
    const isPriority = isGatePriorityTradingRequest(method, normalized);
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (!isPriority && this.rateLimitResetAtMs > Date.now()) {
        const waitMs = Math.min(5_000, this.rateLimitResetAtMs - Date.now());
        if (waitMs > 0) await sleep(waitMs);
      }

      let retryAfterMs = 0;
      let responseDateMs: number | undefined;
      try {
        return await this.gate.run(async () => {
          if (
            options.signed &&
            this.lastTimeSyncAt > 0 &&
            Date.now() - this.lastTimeSyncAt >= GATE_TIME_SYNC_INTERVAL_MS
          ) {
            await this.syncTime(false).catch(() => undefined);
          }
          const headers: Record<string, string> = { ...baseHeaders };
          if (options.signed) {
            const timestamp = Math.floor((Date.now() + this.timeOffsetMs) / 1000);
            headers.KEY = this.apiKey;
            headers.Timestamp = String(timestamp);
            headers.SIGN = gateSignature({
              method,
              url: `${this.apiPrefix}${normalized}`,
              query,
              body: bodyText,
              timestamp,
              secret: this.apiSecret,
            });
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);
          try {
            const response = await this.fetchImpl(url, {
              method,
              headers,
              body: bodyText === '' ? undefined : bodyText,
              signal: controller.signal,
            });
            const dateHeader = response.headers.get('date');
            if (dateHeader) {
              const parsedDate = Date.parse(dateHeader);
              if (Number.isFinite(parsedDate) && parsedDate > 0) responseDateMs = parsedDate;
            }
            const headerDelayMs = this.captureRateLimit(response.headers);
            const text = await response.text();
            let parsed: unknown = null;
            if (text.trim() !== '') {
              try {
                parsed = parseGateJson(text);
              } catch {
                /* 非 JSON 响应按原始文本处理（网关 502 时就是 HTML）。 */
              }
            }
            if (!response.ok) {
              if (response.status === 429) {
                retryAfterMs = headerDelayMs;
              }
              const error = (parsed ?? {}) as GateErrorBody;
              const detail = error.detail ?? error.message ?? text.slice(0, 200);
              const label = error.label ?? '';
              const semantic = gateSemanticSuffix(label, detail, normalized);
              throw new GateApiError(
                `Gate API ${method} ${normalized} 失败（HTTP ${response.status}${label ? ` · ${label}` : ''}）：${detail}${semantic}`,
                response.status,
                label,
              );
            }
            return parsed as T;
          } catch (error) {
            if (error instanceof GateApiError) throw error;
            const message = (error as Error).name === 'AbortError'
              ? `Gate API ${method} ${normalized} 超时（${this.timeoutMs}ms）`
              : `Gate API ${method} ${normalized} 请求失败：${(error as Error).message}`;
            log.warn(message);
            throw new GateApiError(message, 0);
          } finally {
            clearTimeout(timer);
          }
        });
      } catch (error) {
        lastError = error;
        if (error instanceof GateApiError && attempt < this.maxRetries) {
          if (isGateTimestampError(error)) {
            log.warn(`[gate] ${method} ${normalized} 触发时间戳误差（${error.label || error.message}），重新校时后重试`);
            await this.syncTime(true, responseDateMs);
            continue;
          }
          if (isGateRateLimited(error)) {
            const backoffMs =
              retryAfterMs > 0
                ? retryAfterMs
                : Math.min(30_000, this.retryDelayMs * 2 ** attempt);
            this.rateLimitResetAtMs = Math.max(this.rateLimitResetAtMs, Date.now() + backoffMs);
            log.warn(`[gate] ${method} ${normalized} 触发限流（429），等待 ${backoffMs}ms 后重试`);
            if (backoffMs > 0) await sleep(backoffMs);
            continue;
          }
          if (method === 'GET' && (error.status >= 500 || (error.status === 0 && !/超时/.test(error.message)))) {
            const backoffMs = Math.min(10_000, this.retryDelayMs * 2 ** attempt);
            log.warn(`[gate] GET ${normalized} 瞬时故障（status=${error.status}），${backoffMs}ms 后重试`);
            if (backoffMs > 0) await sleep(backoffMs);
            continue;
          }
        }
        throw error;
      }
    }

    throw lastError instanceof Error ? lastError : new Error(`Gate API ${method} ${normalized} 失败`);
  }

  private captureRateLimit(headers: Headers): number {
    const retryAfterRaw = headers.get('retry-after');
    if (retryAfterRaw) {
      const sec = Number.parseFloat(retryAfterRaw);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.min(30_000, Math.ceil(sec * 1000));
      }
    }
    const remainRaw = headers.get('x-gate-ratelimit-requests-remain');
    const resetRaw = headers.get('x-gate-ratelimit-reset-timestamp');
    const remain = remainRaw !== null ? Number.parseInt(remainRaw, 10) : Number.NaN;
    const resetSec = resetRaw !== null ? Number.parseFloat(resetRaw) : Number.NaN;
    if (Number.isFinite(resetSec) && resetSec > 0) {
      const delayMs = Math.ceil(resetSec * 1000 - this.serverNowMs());
      if (delayMs > 0 && Number.isFinite(remain) && remain <= 0) {
        const bounded = Math.min(30_000, delayMs + 50);
        this.rateLimitResetAtMs = Math.max(this.rateLimitResetAtMs, Date.now() + bounded);
        return bounded;
      }
    }
    return 0;
  }
}
