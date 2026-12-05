/**
 * Telegram 主动通知中心（`packages/server/src/services/telegramNotifier.ts`）
 *
 * 安全与可靠性硬底线：
 *   1. Bot Token 全程使用 `Vault`（AES-256-GCM）加密持久化在 `settings` 表，绝不以明文返回前端或打印日志；
 *   2. 所有出站请求严格走 `fetchGuarded`（满足 SSRF / DNS-rebinding 防护守卫），仅访问官方 `https://api.telegram.org`；
 *   3. 交易热路径完全异步非阻塞（有界队列 + 150ms 限流间隔 + 8s 超时 + 告警去重冷却），任何网络异常只记 warn，绝不抛穿或阻塞下单/平仓；
 *   4. 支持夜间免打扰（北京时间），但高危风控/熔断/停机告警强制穿透免打扰。
 */

import {
  BEIJING_OFFSET_MS,
  beijingDayStartIso,
  closeReasonLabel,
  fmtBeijingTime,
  type EventRadarItem,
  type TelegramNotifyEvents,
  type TelegramNotifySettings,
  type TelegramNotifySettingsInput,
  type TelegramTestResult,
  type TraderMode,
} from '@aq/shared';

import type { Vault } from '../crypto/vault.js';
import { fetchGuarded } from '../llm/http.js';
import { createLogger } from '../logger.js';
import {
  computeTraderStats,
  positions as positionStore,
  settings,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';

const log = createLogger('notify:telegram');

const SETTINGS_KEY = 'telegram_notify_config';
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const MAX_QUEUE_SIZE = 50;
const SEND_SPACING_MS = 150;
const REQUEST_TIMEOUT_MS = 8_000;
const ALERT_DEDUP_MS = 5 * 60_000;
const MARKET_EVENT_DEDUP_MS = 6 * 3_600_000;

/** 常驻在 Telegram 输入框下方的 6 枚快捷操作按钮（2 行 × 3 列）。 */
export const TELEGRAM_MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '📊 账户总览' }, { text: '📈 当前持仓' }, { text: '🩺 交易诊断' }],
    [{ text: '📋 最近成交' }, { text: '🤖 机器人列表' }, { text: '☀️ 今日简报' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
} as const;

export type TelegramInlineButton = {
  text: string;
  callback_data: string;
};

export type TelegramReplyMarkup =
  | typeof TELEGRAM_MAIN_KEYBOARD
  | { inline_keyboard: TelegramInlineButton[][] };

interface StoredTelegramConfig {
  enabled: boolean;
  botTokenEnc: string;
  chatId: string;
  events: TelegramNotifyEvents;
  dailyReportHourBeijing: number;
  quietHoursEnabled: boolean;
  quietStartHourBeijing: number;
  quietEndHourBeijing: number;
  lastDailyReportDate: string | null;
  lastSentAt: string | null;
  lastError: string | null;
}

const DEFAULT_EVENTS: TelegramNotifyEvents = {
  fills: true,
  alerts: true,
  transfers: true,
  dailyReport: true,
};

const DEFAULT_STORED: StoredTelegramConfig = {
  enabled: false,
  botTokenEnc: '',
  chatId: '',
  events: { ...DEFAULT_EVENTS },
  dailyReportHourBeijing: 8,
  quietHoursEnabled: false,
  quietStartHourBeijing: 23,
  quietEndHourBeijing: 8,
  lastDailyReportDate: null,
  lastSentAt: null,
  lastError: null,
};

export interface TelegramFetchLike {
  (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

/* -------------------------------------------------------------------------- */
/*  Pure Helpers (exported for unit tests)                                     */
/* -------------------------------------------------------------------------- */

export function maskTelegramToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 10) return '••••••';
  return `${trimmed.slice(0, 6)}•••${trimmed.slice(-4)}`;
}

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function beijingHourOf(nowMs: number): number {
  return new Date(nowMs + BEIJING_OFFSET_MS).getUTCHours();
}

export function beijingDateKeyOf(nowMs: number): string {
  const d = new Date(nowMs + BEIJING_OFFSET_MS);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * 判断当前北京时间是否落在免打扰时段内（支持跨午夜，例如 23 → 8）。
 */
export function isWithinBeijingQuietHours(
  nowMs: number,
  startHour: number,
  endHour: number,
): boolean {
  const s = ((Math.trunc(startHour) % 24) + 24) % 24;
  const e = ((Math.trunc(endHour) % 24) + 24) % 24;
  if (s === e) return false;
  const h = beijingHourOf(nowMs);
  if (s < e) return h >= s && h < e;
  return h >= s || h < e;
}

function clampHour(raw: number, fallback: number): number {
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(23, Math.trunc(raw)));
}

/** 策略模式中文名称（统一用于交互指令与主动早报）。 */
export const TG_MODE_LABELS: Record<TraderMode, string> = {
  ai_managed: '智能托管',
  quant: '纯量化',
  strategy: '固定策略',
};

export function tgModeLabel(mode: TraderMode): string {
  return TG_MODE_LABELS[mode] ?? mode;
}

/** 盈亏极性圆点：正绿 / 负红 / 零灰。 */
export function tgPnlDot(v: number, eps = 0.005): string {
  if (!Number.isFinite(v) || Math.abs(v) < eps) return '⚪';
  return v > 0 ? '🟢' : '🔴';
}

/** 账户资金属性徽章（用于分组标题）。 */
export function tgAccountBadge(dryRun: boolean | null | undefined): string {
  return dryRun === false ? '💼实盘' : '🧪模拟';
}

/** 轻量资金属性纯文字标签（用于副标题，避免单行堆积多个 emoji）。 */
export function tgAccountTag(dryRun: boolean | null | undefined): string {
  return dryRun === false ? '实盘' : '模拟';
}

/** 精简合约标的名（去尾部 USDT，如 `BTCUSDT` → `BTC`，手机窄屏更直观不折行）。 */
export function tgShortSymbol(symbol: string): string {
  const trimmed = symbol.trim().toUpperCase();
  if (trimmed.length > 4 && trimmed.endsWith('USDT')) {
    return trimmed.slice(0, -4);
  }
  return trimmed || symbol;
}

/** 带符号金额格式化，自动消除 `-0.00 U` 伪负号。 */
export function fmtTgSignedUsd(v: number, digits = 2): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  const sign = safe >= 0 ? '+' : '-';
  return `${sign}${Math.abs(safe).toFixed(digits)} U`;
}

/** 带符号百分比格式化，自动消除 `-0.00%` 伪负号。 */
export function fmtTgSignedPct(v: number, digits = 2): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  const sign = safe >= 0 ? '+' : '-';
  return `${sign}${Math.abs(safe).toFixed(digits)}%`;
}

function trimTrailingDecimals(fixed: string, minDecimals: number): string {
  const dotIdx = fixed.indexOf('.');
  if (dotIdx < 0) return fixed;
  let end = fixed.length;
  while (end > dotIdx + 1 + minDecimals && fixed[end - 1] === '0') {
    end--;
  }
  return end === dotIdx + 1 ? fixed.slice(0, dotIdx) : fixed.slice(0, end);
}

/**
 * 面向手机阅读的价格格式化：
 * 绝不出现 JS 浮点长尾（如 `65.96467644846301`）或科学计数法（如 `1.2e-5`）。
 */
export function fmtTgPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  if (v >= 100) return v.toFixed(2);
  if (v >= 1) return trimTrailingDecimals(v.toFixed(4), 2);
  if (v >= 0.01) return trimTrailingDecimals(v.toFixed(5), 4);
  if (v >= 1e-7) return trimTrailingDecimals(v.toFixed(8), 4);
  return v.toExponential(2);
}

/** 紧凑持仓时长：`42m` / `7.5h` / `1d 12h`。 */
export function fmtTgHoldMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 1) return '1m';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 24 * 60) return `${(minutes / 60).toFixed(1)}h`;
  const days = Math.floor(minutes / 1440);
  const remH = Math.round((minutes % 1440) / 60);
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
}

/** 紧凑北京时间 `MM-DD HH:mm`（用于卡片右上角与成交明细，减少折行）。 */
export function fmtTgShortTime(input: number | string = Date.now()): string {
  const full = fmtBeijingTime(input, 'full');
  // fmtBeijingTime(..., 'full') 输出 `YYYY-MM-DD HH:mm:ss`
  return full.length >= 16 ? full.slice(5, 16) : full;
}

/** 将内容包裹为 Telegram 原生左边框视觉卡片（`<blockquote>`）。 */
export function tgCard(lines: string[]): string {
  return `<blockquote>${lines.filter((l) => l.length > 0).join('\n')}</blockquote>`;
}

/** 简洁分组小标题（去掉冗余符号横线，窄屏视觉更干净）。 */
export function tgSection(title: string): string {
  return `<b>${title}</b>`;
}

/* -------------------------------------------------------------------------- */
/*  Notifier Service                                                           */
/* -------------------------------------------------------------------------- */

export class TelegramNotifier {
  private readonly queue: Array<{ text: string; critical: boolean; replyMarkup?: TelegramReplyMarkup }> = [];
  private draining = false;
  private readonly recentAlerts = new Map<string, number>();
  private readonly fetchImpl: TelegramFetchLike;
  private readonly configListeners = new Set<() => void>();

  constructor(
    private readonly vault: Vault,
    options?: { fetchImpl?: TelegramFetchLike },
  ) {
    this.fetchImpl =
      options?.fetchImpl ??
      ((url, init) =>
        fetchGuarded(url, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
          signal: init?.signal,
        }));
  }

  private readStored(): StoredTelegramConfig {
    try {
      const raw = settings.get(SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_STORED, events: { ...DEFAULT_EVENTS } };
      const parsed = JSON.parse(raw) as Partial<StoredTelegramConfig>;
      return {
        enabled: Boolean(parsed.enabled),
        botTokenEnc: typeof parsed.botTokenEnc === 'string' ? parsed.botTokenEnc : '',
        chatId: typeof parsed.chatId === 'string' ? parsed.chatId.trim() : '',
        events: {
          fills: parsed.events?.fills ?? DEFAULT_EVENTS.fills,
          alerts: parsed.events?.alerts ?? DEFAULT_EVENTS.alerts,
          transfers: parsed.events?.transfers ?? DEFAULT_EVENTS.transfers,
          dailyReport: parsed.events?.dailyReport ?? DEFAULT_EVENTS.dailyReport,
        },
        dailyReportHourBeijing: clampHour(parsed.dailyReportHourBeijing ?? 8, 8),
        quietHoursEnabled: Boolean(parsed.quietHoursEnabled),
        quietStartHourBeijing: clampHour(parsed.quietStartHourBeijing ?? 23, 23),
        quietEndHourBeijing: clampHour(parsed.quietEndHourBeijing ?? 8, 8),
        lastDailyReportDate:
          typeof parsed.lastDailyReportDate === 'string' ? parsed.lastDailyReportDate : null,
        lastSentAt: typeof parsed.lastSentAt === 'string' ? parsed.lastSentAt : null,
        lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      };
    } catch {
      return { ...DEFAULT_STORED, events: { ...DEFAULT_EVENTS } };
    }
  }

  private writeStored(next: StoredTelegramConfig): void {
    settings.set(SETTINGS_KEY, JSON.stringify(next));
  }

  getSettings(): TelegramNotifySettings {
    const stored = this.readStored();
    const plainToken = this.vault.decryptOptional(stored.botTokenEnc);
    return {
      enabled: stored.enabled,
      hasBotToken: plainToken.length > 0,
      botTokenMasked: maskTelegramToken(plainToken),
      chatId: stored.chatId,
      events: { ...stored.events },
      dailyReportHourBeijing: stored.dailyReportHourBeijing,
      quietHoursEnabled: stored.quietHoursEnabled,
      quietStartHourBeijing: stored.quietStartHourBeijing,
      quietEndHourBeijing: stored.quietEndHourBeijing,
      lastSentAt: stored.lastSentAt,
      lastError: stored.lastError,
    };
  }

  saveSettings(input: TelegramNotifySettingsInput): TelegramNotifySettings {
    const prev = this.readStored();
    let nextTokenEnc = prev.botTokenEnc;
    if (input.clearBotToken) {
      nextTokenEnc = '';
    } else if (typeof input.botToken === 'string' && input.botToken.trim().length > 0) {
      nextTokenEnc = this.vault.encrypt(input.botToken.trim());
    }
    const next: StoredTelegramConfig = {
      enabled: Boolean(input.enabled),
      botTokenEnc: nextTokenEnc,
      chatId: input.chatId.trim(),
      events: {
        fills: Boolean(input.events.fills),
        alerts: Boolean(input.events.alerts),
        transfers: Boolean(input.events.transfers),
        dailyReport: Boolean(input.events.dailyReport),
      },
      dailyReportHourBeijing: clampHour(input.dailyReportHourBeijing, 8),
      quietHoursEnabled: Boolean(input.quietHoursEnabled),
      quietStartHourBeijing: clampHour(input.quietStartHourBeijing, 23),
      quietEndHourBeijing: clampHour(input.quietEndHourBeijing, 8),
      lastDailyReportDate: prev.lastDailyReportDate,
      lastSentAt: prev.lastSentAt,
      lastError: null,
    };
    this.writeStored(next);
    for (const listener of this.configListeners) {
      try {
        listener();
      } catch {
        /* 监听器异常不阻断设置保存 */
      }
    }
    return this.getSettings();
  }

  /** 订阅配置变更事件（供交互式 Bot 长轮询器即时热启停，无需重启服务）。 */
  onConfigChanged(listener: () => void): () => void {
    this.configListeners.add(listener);
    return () => {
      this.configListeners.delete(listener);
    };
  }

  /** 内部读取解密后的 Telegram 凭据（绝不对外暴露给 HTTP 接口）。 */
  getCredentials(): { enabled: boolean; token: string; chatId: string } {
    const stored = this.readStored();
    return {
      enabled: stored.enabled,
      token: this.vault.decryptOptional(stored.botTokenEnc),
      chatId: stored.chatId,
    };
  }

  /** 通用 Telegram Bot API 调用（全部走受控 `fetchGuarded`）。 */
  async callBotApi<T = unknown>(
    token: string,
    method: string,
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; result?: T; error?: string; latencyMs: number }> {
    const startedAt = Date.now();
    const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/${method}`;
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const body = await res.text().catch(() => '');
      let parsed: { ok?: boolean; result?: T; description?: string } | null = null;
      try {
        parsed = body ? (JSON.parse(body) as { ok?: boolean; result?: T; description?: string }) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok || parsed?.ok === false) {
        const detail = parsed?.description
          ? `HTTP ${res.status} · ${parsed.description}`
          : body.trim()
            ? `HTTP ${res.status} · ${body.trim().slice(0, 140)}`
            : `HTTP ${res.status}`;
        return { ok: false, status: res.status, error: detail, latencyMs };
      }
      return { ok: true, status: res.status, result: parsed?.result, latencyMs };
    } catch (error) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, status: 0, error: msg.slice(0, 180), latencyMs };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 同步回读最新配置再打补丁，避免跨 await 写回陈旧配置把并发保存的开关/Token/日报日期覆盖掉。 */
  private patchStoredMeta(
    patch: Partial<Pick<StoredTelegramConfig, 'lastSentAt' | 'lastError' | 'lastDailyReportDate'>>,
  ): void {
    const fresh = this.readStored();
    this.writeStored({ ...fresh, ...patch });
  }

  /** Telegram Bot API 单条消息硬上限 4096 字符；超限时安全退回纯文本截断，避免 HTTP 400 整条丢弃。 */
  private normalizePayloadForTelegram(htmlText: string): { text: string; parseMode: 'HTML' | null } {
    if (htmlText.length <= 4096) {
      return { text: htmlText, parseMode: 'HTML' };
    }
    const plain = htmlText
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const maxLen = 4000;
    const truncated = plain.length > maxLen ? `${plain.slice(0, maxLen)}\n…（内容过长已自动截断）` : plain;
    return { text: truncated, parseMode: null };
  }

  private async deliverRaw(
    token: string,
    chatId: string,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<{ ok: boolean; error?: string; latencyMs: number }> {
    const payload = this.normalizePayloadForTelegram(htmlText);
    const res = await this.callBotApi(token, 'sendMessage', {
      chat_id: chatId,
      text: payload.text,
      ...(payload.parseMode ? { parse_mode: payload.parseMode } : {}),
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}), latencyMs: res.latencyMs };
  }

  /** 向 Telegram 聊天顶栏发送实时状态反馈（默认 `typing`，顶栏显示「正在输入…」）。 */
  async sendChatAction(
    token: string,
    chatId: string,
    action: 'typing' | 'upload_document' | 'find_location' = 'typing',
  ): Promise<boolean> {
    const res = await this.callBotApi(
      token,
      'sendChatAction',
      { chat_id: chatId, action },
      { timeoutMs: 3_000 },
    );
    return res.ok;
  }

  /** 立即发送一条带可选键盘/行内按钮的交互回复消息。 */
  async sendInteractiveMessage(
    token: string,
    chatId: string,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await this.deliverRaw(token, chatId, htmlText, replyMarkup);
    if (res.ok) {
      this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
    }
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
  }

  /**
   * 原地刷新已有交互卡片（仅支持 InlineKeyboardMarkup，避免点击刷新/切换时刷屏）。
   * 若 Telegram 返回 `message is not modified` 视为成功；其他失败交由调用方回退发送新消息。
   */
  async editInteractiveMessage(
    token: string,
    chatId: string,
    messageId: number,
    htmlText: string,
    replyMarkup?: { inline_keyboard: TelegramInlineButton[][] },
  ): Promise<{ ok: boolean; notModified?: boolean; error?: string }> {
    const payload = this.normalizePayloadForTelegram(htmlText);
    const res = await this.callBotApi(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: payload.text,
      ...(payload.parseMode ? { parse_mode: payload.parseMode } : {}),
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (res.ok) {
      this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
      return { ok: true };
    }
    if (res.error && res.error.toLowerCase().includes('message is not modified')) {
      return { ok: true, notModified: true };
    }
    return { ok: false, ...(res.error ? { error: res.error } : {}) };
  }

  async sendTestMessage(override?: { botToken?: string; chatId?: string }): Promise<TelegramTestResult> {
    const stored = this.readStored();
    const token =
      override?.botToken && override.botToken.trim().length > 0
        ? override.botToken.trim()
        : this.vault.decryptOptional(stored.botTokenEnc);
    const chatId =
      override?.chatId && override.chatId.trim().length > 0
        ? override.chatId.trim()
        : stored.chatId;

    if (!token) {
      return { ok: false, message: '请先填写 Telegram Bot Token（可向 @BotFather 申请）。', latencyMs: 0 };
    }
    if (!chatId) {
      return { ok: false, message: '请先填写 Chat ID（可向 @userinfobot 获取）。', latencyMs: 0 };
    }

    const nowText = fmtTgShortTime();
    const text = [
      `<b>✈️ AutoQuant 已连接</b>  <i>${escapeTelegramHtml(nowText)}</i>`,
      '',
      tgCard([
        `🟢 推送与交互指令已就绪`,
        `<i>点底部按钮随时查总览、持仓与诊断</i>`,
      ]),
    ].join('\n');

    const res = await this.deliverRaw(token, chatId, text, TELEGRAM_MAIN_KEYBOARD);
    if (res.ok) {
      this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
      return { ok: true, message: `测试消息已送达（耗时 ${res.latencyMs}ms）`, latencyMs: res.latencyMs };
    }
    this.patchStoredMeta({ lastError: res.error ?? '发送失败' });
    return { ok: false, message: `发送失败：${res.error ?? '未知错误'}`, latencyMs: res.latencyMs };
  }

  private enqueue(
    text: string,
    critical: boolean,
    nowMs: number = Date.now(),
    replyMarkup?: TelegramReplyMarkup,
  ): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.chatId || !stored.botTokenEnc) return false;
    if (
      !critical &&
      stored.quietHoursEnabled &&
      isWithinBeijingQuietHours(nowMs, stored.quietStartHourBeijing, stored.quietEndHourBeijing)
    ) {
      return false;
    }
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      if (!critical) return false;
      this.queue.shift();
    }
    this.queue.push({ text, critical, ...(replyMarkup ? { replyMarkup } : {}) });
    void this.drainQueue();
    return true;
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        const stored = this.readStored();
        if (!stored.enabled || !stored.chatId || !stored.botTokenEnc) continue;
        const token = this.vault.decryptOptional(stored.botTokenEnc);
        if (!token) continue;
        const res = await this.deliverRaw(token, stored.chatId, item.text, item.replyMarkup);
        if (res.ok) {
          this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
        } else {
          log.warn(`Telegram 推送失败：${res.error}`);
          this.patchStoredMeta({ lastError: res.error ?? '发送失败' });
        }
        if (this.queue.length > 0) {
          await new Promise((r) => setTimeout(r, SEND_SPACING_MS));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** 1. 开仓成交通知（结论置顶：方向 + 币种 + 杠杆 + 名义，卡片 3 行清晰可读） */
  notifyPositionOpen(params: {
    traderName: string;
    dryRun: boolean;
    symbol: string;
    side: 'long' | 'short';
    leverage: number;
    entryPrice: number;
    notionalUsd: number;
    stopLoss: number | null;
    takeProfit: number | null;
    equity: number;
  }): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.fills) return false;
    const sym = escapeTelegramHtml(tgShortSymbol(params.symbol));
    const sideText = params.side === 'long' ? '🟢 开多' : '🔴 开空';
    const slPct =
      params.stopLoss && params.entryPrice > 0
        ? (Math.abs(params.entryPrice - params.stopLoss) / params.entryPrice) * 100
        : null;
    const tpPct =
      params.takeProfit && params.entryPrice > 0
        ? (Math.abs(params.takeProfit - params.entryPrice) / params.entryPrice) * 100
        : null;
    const rr =
      slPct !== null && slPct > 0.001 && tpPct !== null && tpPct > 0
        ? tpPct / slPct
        : null;

    const slLine = params.stopLoss
      ? `止损 <code>${fmtTgPrice(params.stopLoss)}</code>${slPct !== null ? ` (-${slPct.toFixed(1)}%)` : ''}`
      : `止损 ⚠️ <b>未设止损</b>`;
    const tpLine = params.takeProfit
      ? `止盈 <code>${fmtTgPrice(params.takeProfit)}</code>${tpPct !== null ? ` (+${tpPct.toFixed(1)}%${rr !== null ? ` · ${rr.toFixed(1)}R` : ''})` : ''}`
      : `止盈 —`;

    const text = [
      `<b>${sideText} ${sym}</b> ${params.leverage}x · <b>${params.notionalUsd.toFixed(0)} U</b>`,
      `<i>${escapeTelegramHtml(params.traderName)} · ${tgAccountTag(params.dryRun)}</i>`,
      '',
      tgCard([
        `开仓 <code>${fmtTgPrice(params.entryPrice)}</code>　权益 <code>${params.equity.toFixed(2)} U</code>`,
        slLine,
        tpLine,
      ]),
    ].join('\n');
    return this.enqueue(text, false, Date.now(), {
      inline_keyboard: [
        [
          { text: '📈 看持仓', callback_data: 'nav:positions' },
          { text: '📊 总览', callback_data: 'nav:overview' },
        ],
      ],
    });
  }

  /** 2. 平仓成交通知（锁屏首行直出盈亏金额 + 币种方向，2 行卡片无废话） */
  notifyTradeClosed(params: {
    traderName: string;
    dryRun: boolean;
    symbol: string;
    side: 'long' | 'short';
    leverage: number;
    netPnl: number;
    fee: number;
    closeReason: string;
    holdMinutes: number;
    equity?: number;
  }): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.fills) return false;
    const isWin = params.netPnl >= 0;
    const sym = escapeTelegramHtml(tgShortSymbol(params.symbol));
    const dirWord = params.side === 'long' ? '多' : '空';
    const reasonLabel = closeReasonLabel(params.closeReason, params.netPnl);
    const headlineVerb = isWin ? '💰 平仓' : '🛡️ 止损';
    const holdText = fmtTgHoldMinutes(params.holdMinutes);
    const eqLine =
      params.equity !== undefined && Number.isFinite(params.equity)
        ? `最新权益 <b>${params.equity.toFixed(2)} U</b>`
        : '';

    const text = [
      `<b>${headlineVerb} ${fmtTgSignedUsd(params.netPnl)}</b> · ${sym} ${dirWord} ${params.leverage}x`,
      `<i>${escapeTelegramHtml(params.traderName)} · ${tgAccountTag(params.dryRun)} · ${escapeTelegramHtml(reasonLabel)}</i>`,
      '',
      tgCard([
        `持仓 <code>${holdText}</code>　手续费 <code>${params.fee.toFixed(2)} U</code>`,
        eqLine,
      ]),
    ].join('\n');
    return this.enqueue(text, false, Date.now(), {
      inline_keyboard: [
        [
          { text: '📋 看成交', callback_data: 'nav:trades' },
          { text: '📊 总览', callback_data: 'nav:overview' },
        ],
      ],
    });
  }

  /** 3. 高危风控 / 熔断 / 异常停机告警（强制穿透免打扰，同 key 5 分钟防刷屏） */
  notifyCriticalAlert(dedupKey: string, title: string, detail: string, nowMs: number = Date.now()): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.alerts) return false;
    const lastAt = this.recentAlerts.get(dedupKey);
    if (lastAt !== undefined && nowMs - lastAt < ALERT_DEDUP_MS) return false;
    this.recentAlerts.set(dedupKey, nowMs);
    const text = [
      `<b>🚨 ${escapeTelegramHtml(title)}</b>  <i>${escapeTelegramHtml(fmtTgShortTime(nowMs))}</i>`,
      '',
      tgCard([escapeTelegramHtml(detail)]),
    ].join('\n');
    return this.enqueue(text, true, nowMs);
  }

  /** 4. 外部充值 / 提现自动感知通知 */
  notifyFundTransfer(params: {
    traderName: string;
    netTransfer: number;
    previousHwm: number;
    nextHwm: number;
    equity: number;
  }): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.transfers) return false;
    const icon = params.netTransfer >= 0 ? '📥 入金' : '📤 提现';
    const text = [
      `<b>${icon} ${fmtTgSignedUsd(params.netTransfer)}</b> · ${escapeTelegramHtml(params.traderName)}`,
      '',
      tgCard([
        `高水位 <code>${params.previousHwm.toFixed(2)}</code> → <code>${params.nextHwm.toFixed(2)} U</code>`,
        `当前余额 <b>${params.equity.toFixed(2)} U</b>`,
      ]),
    ].join('\n');
    return this.enqueue(text, true);
  }

  /**
   * 4.5 AI500 旁路事件排雷提醒（严格观察模式：仅作风险提示，绝不干涉自动下单；同事件 6h 去重防刷屏）。
   */
  notifyMarketEvent(event: EventRadarItem, nowMs: number = Date.now()): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.alerts) return false;
    const dedupKey = `market_event:${event.id}`;
    const lastAt = this.recentAlerts.get(dedupKey);
    if (lastAt !== undefined && nowMs - lastAt < MARKET_EVENT_DEDUP_MS) return false;
    this.recentAlerts.set(dedupKey, nowMs);

    const headIcon =
      event.category === 'macro_calendar'
        ? '📆 宏观提醒'
        : event.category === 'exchange_delist'
          ? '🚨 币安下架'
          : event.category === 'security_hack'
            ? '🚨 安全预警'
            : event.category === 'regulatory'
              ? '⚠️ 监管风险'
              : '⚡ 市场异动';
    const syms =
      event.symbols.length > 0
        ? ` · ${escapeTelegramHtml(event.symbols.map(tgShortSymbol).join('/'))}`
        : '';
    const verifyLabel = event.verifiedBy === 'deterministic' ? '官方直采' : '快讯锚定';
    const expShort = fmtTgShortTime(event.expiresAt);

    const text = [
      `<b>${headIcon}${syms}</b>  <i>${escapeTelegramHtml(fmtTgShortTime(nowMs))}</i>`,
      '',
      tgCard([
        `<b>${escapeTelegramHtml(event.title)}</b>`,
        escapeTelegramHtml(event.detail),
        `<i>${verifyLabel} · 有效至 ${escapeTelegramHtml(expShort)} · 观察模式</i>`,
      ]),
    ].join('\n');

    return this.enqueue(text, event.severity === 'critical', nowMs);
  }

  /**
   * 5. 每日北京时间早报检查（由 `TraderManager` 定时巡检顺带调用，同一自然日绝不重复发送）。
   */
  async maybeSendDailyReport(nowMs: number = Date.now()): Promise<boolean> {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.dailyReport || !stored.chatId || !stored.botTokenEnc) {
      return false;
    }
    const todayKey = beijingDateKeyOf(nowMs);
    if (stored.lastDailyReportDate === todayKey) return false;
    if (beijingHourOf(nowMs) < stored.dailyReportHourBeijing) return false;

    const todayStartIso = beijingDayStartIso(nowMs);
    const yesterdayStartIso = new Date(Date.parse(todayStartIso) - 86_400_000).toISOString();
    const allTraders = traderStore.list();
    if (allTraders.length === 0) return false;

    type DailyItem = {
      isLive: boolean;
      block: string;
    };
    const items: DailyItem[] = [];

    for (const trader of allTraders) {
      const openPos = positionStore.open(trader.id);
      const recentTrades = tradeStore
        .list(trader.id, 200)
        .filter((t) => t.closedAt >= yesterdayStartIso && t.closedAt < todayStartIso);
      if (trader.status !== 'running' && openPos.length === 0 && recentTrades.length === 0) {
        continue;
      }
      const net = recentTrades.reduce((s, t) => s + t.netPnl, 0);
      // `t.fee` 在入库时已是双边总手续费（entryFee + exitFee），不得再加一次 entryFee
      const fees = recentTrades.reduce((s, t) => s + t.fee, 0);
      const wins = recentTrades.filter((t) => t.netPnl > 0).length;
      const wr = recentTrades.length > 0 ? Math.round((wins / recentTrades.length) * 100) : 0;
      const stats = computeTraderStats(trader.id);
      const initial =
        stats.initialEquity > 0
          ? stats.initialEquity
          : trader.paperStartingBalance > 0
            ? trader.paperStartingBalance
            : 0;
      const totalPnl = stats.realizedPnl + stats.unrealizedPnl;
      const eq = initial > 0 ? initial + totalPnl : stats.equity;
      const retPct = initial > 0 ? (totalPnl / initial) * 100 : 0;
      const yTradePart =
        recentTrades.length > 0
          ? `${recentTrades.length}笔 · 胜率 ${wr}% · 费 ${fees.toFixed(2)} U`
          : '无平仓';

      const block = [
        `<b>${escapeTelegramHtml(trader.name)}</b>  <i>#${trader.id} · ${tgModeLabel(trader.mode)}</i>`,
        tgCard([
          `昨日 ${tgPnlDot(net)} <b>${fmtTgSignedUsd(net)}</b>（${yTradePart}）`,
          `净值 <b>${eq.toFixed(2)} U</b>　累计 <b>${fmtTgSignedUsd(totalPnl)}</b> (${fmtTgSignedPct(retPct, 1)})`,
          `持仓 <b>${openPos.length}</b> 笔`,
        ]),
      ].join('\n');

      items.push({ isLive: trader.dryRun === false, block });
    }

    const lines: string[] = [
      `<b>☀️ 每日早报</b>  <i>${escapeTelegramHtml(todayKey)} · 昨日复盘</i>`,
    ];

    const liveItems = items.filter((i) => i.isLive);
    const paperItems = items.filter((i) => !i.isLive);

    if (items.length === 0) {
      lines.push('', tgCard(['💤 昨日暂无活跃机器人或成交记录。']));
    } else {
      if (liveItems.length > 0) {
        lines.push('', tgSection('💼 实盘'), liveItems.map((i) => i.block).join('\n\n'));
      }
      if (paperItems.length > 0) {
        lines.push('', tgSection('🧪 模拟盘'), paperItems.map((i) => i.block).join('\n\n'));
      }
    }

    // 先标记当日已发（通过 patchStoredMeta 避免覆盖并发配置变更），防止重启或并发重入重复推送
    this.patchStoredMeta({ lastDailyReportDate: todayKey });
    this.enqueue(lines.join('\n'), true, nowMs);
    return true;
  }

  /** 供测试等待后台队列排空。 */
  async flushForTest(): Promise<void> {
    while (this.draining || this.queue.length > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

let sharedNotifier: TelegramNotifier | null = null;

export function initTelegramNotifier(vault: Vault): TelegramNotifier {
  sharedNotifier = new TelegramNotifier(vault);
  return sharedNotifier;
}

export function getTelegramNotifier(): TelegramNotifier | null {
  return sharedNotifier;
}
