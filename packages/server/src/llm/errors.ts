/**
 * Canonical error type and retryability classifier for the LLM layer.
 *
 * B.16 calls error normalisation "the highest-value adapter work": it is what
 * lets a single retry policy and a single circuit breaker serve every provider.
 * All the vendor-specific judgement therefore lives here rather than in the
 * adapters.
 */

/** Coarse failure classes; the retry decision keys off these, not off prose. */
export type LlmErrorKind =
  | 'auth'
  | 'permission'
  | 'bad_request'
  | 'not_found'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'overloaded'
  | 'server'
  | 'timeout'
  | 'content_filter'
  | 'abort'
  | 'unknown';

export class LlmError extends Error {
  override readonly name = 'LlmError';

  /**
   * Server-provided `Retry-After`, in milliseconds. Populated by the transport
   * and preferred over any locally computed backoff (B.14 rule 1).
   */
  retryAfterMs: number | null = null;

  /** Vendor-specific identifier, e.g. an HTTP status or MiniMax `status_code`. */
  readonly providerCode: string | number | null;

  /** Coarse class of the failure. */
  readonly kind: LlmErrorKind;

  constructor(
    message: string,
    readonly status: number | null,
    readonly provider: string,
    readonly retryable: boolean,
    readonly body?: unknown,
    options: { kind?: LlmErrorKind; providerCode?: string | number | null } = {},
  ) {
    super(message);
    // Keep `instanceof` working when compiled down: subclassing a built-in
    // loses the prototype link on some targets unless it is re-pinned.
    Object.setPrototypeOf(this, LlmError.prototype);
    this.kind = options.kind ?? 'unknown';
    this.providerCode = options.providerCode ?? status;
  }
}

/** True when the error is safe to retry after a backoff. */
export function isRetryable(error: unknown): boolean {
  return error instanceof LlmError && error.retryable;
}

/* -------------------------------------------------------------------------- */
/*  Quota-exhaustion detection                                                 */
/* -------------------------------------------------------------------------- */

/**
 * A 429 is not automatically transient. Several providers multiplex
 * "slow down" and "you are out of money" onto the same status, and retrying a
 * quota exhaustion is pure waste (B.14). These markers identify the permanent
 * case.
 */
const QUOTA_MARKERS = [
  'credit_balance_exhausted',
  'spend_limit_exceeded',
  'insufficient_balance',
  'insufficient_quota',
  'insufficient_credits',
  'insufficient credits',
  'exceeded_current_quota_error',
  'payment_required',
  'quota_exceeded',
  'quota exceeded',
  'billing_error',
  'credits exhausted',
  'credit exhausted',
  'out of credits',
  'out of credit',
  'usage limit exceeded',
  'credit balance',
  'not an available free model',
  '余额',
  '额度',
];

/** MiniMax `base_resp.status_code` values that map onto a canonical kind. */
const MINIMAX_CODES: Record<number, LlmErrorKind> = {
  1001: 'timeout',
  1002: 'rate_limit',
  1004: 'auth',
  1008: 'quota_exhausted',
  1024: 'server',
  1026: 'content_filter',
  1027: 'content_filter',
  1033: 'server',
  1039: 'bad_request',
  1041: 'rate_limit',
  2013: 'bad_request',
};

/**
 * Phrases that mean "try again in a moment", even when the provider wrapped them
 * in a 4xx.
 *
 * Observed live: a gateway returned **HTTP 400** with the body
 * `模型不可用：deepseek-flash` — literally "model unavailable" — for what was a
 * transient availability blip. The direct call succeeded seconds later. Because
 * 400 maps to `bad_request`, which is correctly non-retryable in general, the
 * request was abandoned and the operator saw a hard failure for a condition that
 * would have cleared on one retry.
 *
 * 4xx is still treated as permanent *by default*; only these explicit
 * availability phrases are exempt. That keeps a genuinely malformed request from
 * becoming a hot retry loop.
 */
const TRANSIENT_BAD_REQUEST_MARKERS = [
  '模型不可用',
  'model unavailable',
  'model not available',
  'no available',
  'temporarily unavailable',
  'overloaded',
  'try again',
  'please retry',
  'capacity',
  'busy',
];

/**
 * **未归类的网关错误文案**的被动观测钩子（2026-10-18 · magpie 依赖治理）。
 *
 * ## 它解决什么问题
 *
 * magpie 自动更新、一天多版。如果它把某句错误文案换了措辞（例如把
 * `模型不可用` 改成 `该模型暂不可用`），上面那个 `TRANSIENT_BAD_REQUEST_MARKERS`
 * 就会匹配不上 —— 于是一个**本可重试**的 400 被判成 `bad_request`（不可重试），
 * 那一次请求被放弃，操作员看到硬失败。
 *
 * **这个仓库已经为此付过两次代价**（见上面那段注释）。
 *
 * ## 为什么是"被动"而不是"主动探测"
 *
 * 主动探测要制造故障（发一个必然失败的请求），那既花额度又会污染日志。
 * 而**真实流量里本来就有失败** —— 只需要在分类的那一刻顺手记一笔：
 * **"这条 4xx 落到了 bad_request，但它的文案我们一个都不认识"**。
 *
 * 这正是性价比最高的一条：
 * ```
 *   不需要制造故障  →  零成本
 *   文案一改就能发现 →  升级当天就有信号
 *   不改任何判定     →  零风险
 * ```
 *
 * ## 为什么默认关闭
 *
 * 它会在**每一次未归类的 4xx** 上调用回调。虽然只是记日志，但"多写几行日志"
 * 本身就是行为变化（这个仓库的纪律：默认值必须让"什么都没设"等于"完全不动"）。
 */
let unrecognizedErrorSink: ((detail: { status: number; body: string }) => void) | null = null;

/**
 * 注册"未归类的网关错误文案"的接收器。
 *
 * ⚠️ 传 `null` 取消注册。**不注册时完全不产生副作用**（连字符串拼接都不做）。
 */
export function setUnrecognizedErrorSink(
  sink: ((detail: { status: number; body: string }) => void) | null,
): void {
  unrecognizedErrorSink = sink;
}

export function kindForStatus(status: number | null, haystack = ''): LlmErrorKind {
  if (status === null) return 'unknown';
  const lower = haystack.toLowerCase();
  if (status === 402) return 'quota_exhausted';
  if (status >= 400 && lower.length > 0 && QUOTA_MARKERS.some((m) => lower.includes(m))) {
    return 'quota_exhausted';
  }
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 504) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status === 529) return 'overloaded';
  if (status === 503 || status === 502) {
    return lower.includes('overload') || lower.includes('no provider')
      ? 'overloaded'
      : 'server';
  }
  // 501 (not implemented) and 505 (version unsupported) are client/protocol
  // problems, not transient server faults, so they must not be retried (B.14).
  if (status === 501 || status === 505) return 'bad_request';
  if (status >= 500) return 'server';
  if (status >= 400) {
    const transient = TRANSIENT_BAD_REQUEST_MARKERS.some((m) => lower.includes(m.toLowerCase()));
    if (transient) return 'overloaded';
    /*
     * ⚠️ **落进 bad_request 说明"这句文案我们不认识"**（2026-10-18）。
     *
     * 这是"magpie 换了措辞"的唯一被动信号：如果它本来是可用性短语
     *（该重试），改成我们没登记的写法后就会掉进这里，被当成不可重试。
     *
     * 只在注册了 sink 时才做事（默认不注册 ⇒ 零开销、零行为变化）。
     */
    unrecognizedErrorSink?.({ status, body: haystack.slice(0, 200) });
    return 'bad_request';
  }
  return 'unknown';
}

/** Map a coarse kind onto the retry policy from B.14. */
export function isRetryableKind(kind: LlmErrorKind): boolean {
  switch (kind) {
    case 'rate_limit':
    case 'overloaded':
    case 'server':
    case 'timeout':
      return true;
    // Auth, permission, bad request, not found, quota exhaustion and content
    // filtering are all deterministic: a retry cannot change the outcome.
    case 'auth':
    case 'permission':
    case 'bad_request':
    case 'not_found':
    case 'quota_exhausted':
    case 'content_filter':
    case 'abort':
      return false;
    case 'unknown':
      // Ambiguous. Default to not retrying so an unrecognised permanent
      // failure cannot turn into a hot loop against the provider.
      return false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Error body extraction                                                      */
/* -------------------------------------------------------------------------- */

/** Every provider puts the useful sentence somewhere slightly different. */
export function extractMessage(body: unknown, fallback: string): string {
  if (typeof body === 'string') return body.trim() || fallback;
  if (body === null || typeof body !== 'object') return fallback;

  const record = body as Record<string, unknown>;

  const direct = record['message'] ?? record['detail'] ?? record['error_description'];
  if (typeof direct === 'string' && direct.trim() !== '') return direct;

  const error = record['error'];
  if (typeof error === 'string' && error.trim() !== '') return error;
  if (error !== null && typeof error === 'object') {
    const inner = error as Record<string, unknown>;
    const message = inner['message'] ?? inner['detail'];
    if (typeof message === 'string' && message.trim() !== '') return message;
  }

  const baseResp = record['base_resp'] ?? record['baseResp'];
  if (baseResp !== null && typeof baseResp === 'object') {
    const statusMsg = (baseResp as Record<string, unknown>)['status_msg'];
    if (typeof statusMsg === 'string' && statusMsg.trim() !== '') return statusMsg;
  }

  return fallback;
}

/** Flatten the body into a searchable haystack for the sub-type checks. */
export function bodyHaystack(body: unknown, rawText: string): string {
  let json = '';
  try {
    json = JSON.stringify(body) ?? '';
  } catch {
    json = '';
  }
  return `${rawText}\n${json}`.toLowerCase();
}

/* -------------------------------------------------------------------------- */
/*  Constructors                                                               */
/* -------------------------------------------------------------------------- */

/** Build an `LlmError` from an HTTP status plus whatever body came with it. */
export function classifyHttpError(
  provider: string,
  status: number,
  body: unknown,
  rawText = '',
): LlmError {
  const haystack = bodyHaystack(body, rawText);
  const kind = kindForStatus(status, haystack);
  const message = extractMessage(body, `HTTP ${status} from ${provider}`);
  return new LlmError(message, status, provider, isRetryableKind(kind), body, { kind });
}

/**
 * MiniMax reports failures inside an HTTP 200 body via `base_resp`. A generic
 * "2xx means success" check turns a rate limit, an auth failure or an empty
 * balance into a successful completion with empty content — the single most
 * dangerous provider behaviour in the research document (B.8).
 */
export function classifyMinimaxBaseResp(
  provider: string,
  body: unknown,
  httpStatus: number,
): LlmError | null {
  if (body === null || typeof body !== 'object') return null;
  const baseResp = (body as Record<string, unknown>)['base_resp'];
  if (baseResp === null || typeof baseResp !== 'object') return null;

  const record = baseResp as Record<string, unknown>;
  const code = record['status_code'] ?? record['statusCode'];
  const numeric = typeof code === 'number' ? code : typeof code === 'string' ? Number(code) : NaN;
  if (!Number.isFinite(numeric) || numeric === 0) return null;

  const kind: LlmErrorKind = MINIMAX_CODES[numeric] ?? 'unknown';
  const message = extractMessage(body, `MiniMax error ${numeric}`);
  return new LlmError(message, httpStatus, provider, isRetryableKind(kind), body, {
    kind,
    providerCode: numeric,
  });
}

/** A provider returned HTTP 200 but no usable assistant text. */
export function emptyCompletionError(provider: string, body: unknown): LlmError {
  return new LlmError(
    `No assistant text in ${provider} response`,
    null,
    provider,
    // An empty body is usually a transient reasoning-budget or moderation
    // artifact, so a bounded retry is reasonable.
    true,
    body,
    { kind: 'unknown' },
  );
}

export function timeoutError(provider: string, timeoutMs: number): LlmError {
  return new LlmError(
    `${provider} request exceeded ${timeoutMs}ms`,
    null,
    provider,
    true,
    undefined,
    { kind: 'timeout' },
  );
}

export function connectionError(provider: string, cause: unknown): LlmError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new LlmError(`Cannot reach ${provider}: ${message}`, null, provider, true, undefined, {
    kind: 'unknown',
  });
}

/** 打码任何可能混进异常或响应里的明文 API Key（尤其是 Gemini `?key=...`）。 */
export function redactApiKey(text: string, apiKey: string): string {
  let out = text.replace(/([?&]key=)[^&\s'"`)]+/gi, '$1***');
  if (apiKey) {
    out = out.split(apiKey).join('***');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) out = out.split(encoded).join('***');
  }
  return out;
}

function asErrorRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseHttpErrorStatus(value: unknown): number | null {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{3}$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  return Number.isInteger(num) && num >= 400 && num <= 599 ? num : null;
}

/**
 * 识别并分类 HTTP 200 响应体或 SSE 流内事件中的错误信封（`{"error":...}` /
 * `{"type":"error",...}`）及反代返回的 HTML 页面，避免它们退化为可重试的
 * `emptyCompletionError` 并触发 10 次无效重试。
 */
export function classifyErrorEnvelope(
  provider: string,
  body: unknown,
  httpStatus: number | null = 200,
): LlmError | null {
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed === '') return null;
    if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(trimmed)) {
      const lower = trimmed.toLowerCase();
      const kind: LlmErrorKind = QUOTA_MARKERS.some((m) => lower.includes(m))
        ? 'quota_exhausted'
        : /login|sign[\s-]?in|unauthorized|forbidden|access denied|\bauth\b/.test(lower)
          ? 'auth'
          : 'unknown';
      return new LlmError(
        `Unexpected HTML response from ${provider}: ${trimmed.slice(0, 160)}`,
        httpStatus ?? 200,
        provider,
        false,
        body,
        { kind },
      );
    }
    return null;
  }

  const root = asErrorRecord(body);
  if (!root) return null;

  const hasErrorField =
    'error' in root &&
    root['error'] !== undefined &&
    root['error'] !== null &&
    root['error'] !== false;
  const isTypeError = root['type'] === 'error';
  if (!hasErrorField && !isTypeError) return null;

  const errObj = asErrorRecord(root['error']);
  const inferredStatus =
    parseHttpErrorStatus(errObj?.['status']) ??
    parseHttpErrorStatus(errObj?.['status_code']) ??
    parseHttpErrorStatus(errObj?.['code']) ??
    parseHttpErrorStatus(root['status']) ??
    parseHttpErrorStatus(root['status_code']) ??
    parseHttpErrorStatus(root['code']);

  const providerCodeRaw =
    errObj?.['code'] ?? errObj?.['type'] ?? root['code'] ?? inferredStatus ?? httpStatus;
  const providerCode =
    typeof providerCodeRaw === 'string' || typeof providerCodeRaw === 'number'
      ? providerCodeRaw
      : null;

  const haystack = bodyHaystack(body, '');
  const typeHint = [errObj?.['type'], errObj?.['code'], errObj?.['status'], root['code']]
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .join(' ')
    .toLowerCase();

  let kind: LlmErrorKind;
  if (inferredStatus === 402 || QUOTA_MARKERS.some((m) => haystack.includes(m))) {
    kind = 'quota_exhausted';
  } else if (inferredStatus !== null) {
    kind = kindForStatus(inferredStatus, haystack);
  } else if (/billing|quota|payment|insufficient/.test(typeHint)) {
    kind = 'quota_exhausted';
  } else if (/auth|unauth|invalid_api_key|invalid.*key/.test(typeHint)) {
    kind = 'auth';
  } else if (/permission|forbidden/.test(typeHint)) {
    kind = 'permission';
  } else if (/not_found/.test(typeHint)) {
    kind = 'not_found';
  } else if (/invalid_request|bad_request|invalid_argument|failed_precondition/.test(typeHint)) {
    kind = kindForStatus(400, haystack);
  } else if (/rate_limit|too_many_requests|resource_exhausted/.test(typeHint)) {
    kind = kindForStatus(429, haystack);
  } else if (/overload|capacity|unavailable|busy/.test(typeHint)) {
    kind = 'overloaded';
  } else if (/timeout|deadline_exceeded/.test(typeHint)) {
    kind = 'timeout';
  } else if (/content_filter|moderation|safety|refusal/.test(typeHint)) {
    kind = 'content_filter';
  } else if (/api_error|server_error|internal/.test(typeHint)) {
    kind = 'server';
  } else if (TRANSIENT_BAD_REQUEST_MARKERS.some((m) => haystack.includes(m.toLowerCase()))) {
    kind = 'overloaded';
  } else {
    kind = 'unknown';
  }

  const status = inferredStatus ?? httpStatus ?? null;
  const message = extractMessage(body, `Error response from ${provider}`);
  return new LlmError(message, status, provider, isRetryableKind(kind), body, {
    kind,
    providerCode,
  });
}

/** Aborted by the *caller*, not by our timeout: never retry a cancelled call. */
export function abortError(provider: string, cause: unknown): LlmError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new LlmError(`Aborted: ${message}`, null, provider, false, undefined, { kind: 'abort' });
}
