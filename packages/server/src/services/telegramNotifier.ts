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
  type TelegramNotifyEvents,
  type TelegramNotifySettings,
  type TelegramNotifySettingsInput,
  type TelegramTestResult,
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

function fmtSignedUsd(v: number): string {
  const sign = v >= 0 ? '+' : '-';
  return `${sign}${Math.abs(v).toFixed(2)} U`;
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

  private async deliverRaw(
    token: string,
    chatId: string,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<{ ok: boolean; error?: string; latencyMs: number }> {
    const res = await this.callBotApi(token, 'sendMessage', {
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}), latencyMs: res.latencyMs };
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
      const stored = this.readStored();
      this.writeStored({ ...stored, lastSentAt: new Date().toISOString(), lastError: null });
    }
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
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

    const nowText = fmtBeijingTime(Date.now(), 'full');
    const text =
      `<b>✈️ AutoQuant · Telegram 推送测试成功</b>\n` +
      `时间：${escapeTelegramHtml(nowText)}（北京时间）\n` +
      `状态：已打通服务器直连推送与快捷指令，点击下方按钮即可随时查总览、持仓、诊断与管理机器人。`;

    const res = await this.deliverRaw(token, chatId, text, TELEGRAM_MAIN_KEYBOARD);
    if (res.ok) {
      this.writeStored({ ...stored, lastSentAt: new Date().toISOString(), lastError: null });
      return { ok: true, message: `测试消息已送达（耗时 ${res.latencyMs}ms）`, latencyMs: res.latencyMs };
    }
    this.writeStored({ ...stored, lastError: res.error ?? '发送失败' });
    return { ok: false, message: `发送失败：${res.error ?? '未知错误'}`, latencyMs: res.latencyMs };
  }

  private enqueue(text: string, critical: boolean, nowMs: number = Date.now()): boolean {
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
    this.queue.push({ text, critical });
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
          this.writeStored({ ...stored, lastSentAt: new Date().toISOString(), lastError: null });
        } else {
          log.warn(`Telegram 推送失败：${res.error}`);
          this.writeStored({ ...stored, lastError: res.error ?? '发送失败' });
        }
        if (this.queue.length > 0) {
          await new Promise((r) => setTimeout(r, SEND_SPACING_MS));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** 1. 开仓成交通知 */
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
    const tag = params.dryRun ? '模拟盘' : '实盘';
    const sideText = params.side === 'long' ? '🟢 开多' : '🔴 开空';
    const sl = params.stopLoss ? params.stopLoss.toPrecision(6) : '—';
    const tp = params.takeProfit ? params.takeProfit.toPrecision(6) : '—';
    const text =
      `<b>${sideText} · ${escapeTelegramHtml(params.symbol)} ${params.leverage}x</b>\n` +
      `机器人：${escapeTelegramHtml(params.traderName)}（${tag}）\n` +
      `入场价：<code>${params.entryPrice}</code> · 名义：<code>${params.notionalUsd.toFixed(1)} U</code>\n` +
      `保护位：SL <code>${sl}</code> / TP <code>${tp}</code>\n` +
      `当前权益：<code>${params.equity.toFixed(2)} U</code>`;
    return this.enqueue(text, false);
  }

  /** 2. 平仓成交通知 */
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
    const tag = params.dryRun ? '模拟盘' : '实盘';
    const icon = params.netPnl >= 0 ? '💰 盈利平仓' : '🛡️ 止损平仓';
    const sideLabel = params.side === 'long' ? '多' : '空';
    const reasonLabel = closeReasonLabel(params.closeReason, params.netPnl);
    const holdText =
      params.holdMinutes >= 60
        ? `${(params.holdMinutes / 60).toFixed(1)}h`
        : `${Math.max(1, Math.round(params.holdMinutes))}m`;
    const eqLine =
      params.equity !== undefined && Number.isFinite(params.equity)
        ? `\n当前权益：<code>${params.equity.toFixed(2)} U</code>`
        : '';
    const text =
      `<b>${icon} · ${escapeTelegramHtml(params.symbol)}（${sideLabel} ${params.leverage}x）</b>\n` +
      `机器人：${escapeTelegramHtml(params.traderName)}（${tag}）\n` +
      `净盈亏：<b>${fmtSignedUsd(params.netPnl)}</b>（手续费 ${params.fee.toFixed(3)} U）\n` +
      `平仓原因：${escapeTelegramHtml(reasonLabel)} · 持仓 ${holdText}${eqLine}`;
    return this.enqueue(text, false);
  }

  /** 3. 高危风控 / 熔断 / 异常停机告警（强制穿透免打扰，同 key 5 分钟防刷屏） */
  notifyCriticalAlert(dedupKey: string, title: string, detail: string, nowMs: number = Date.now()): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.alerts) return false;
    const lastAt = this.recentAlerts.get(dedupKey);
    if (lastAt !== undefined && nowMs - lastAt < ALERT_DEDUP_MS) return false;
    this.recentAlerts.set(dedupKey, nowMs);
    const text =
      `<b>🚨 ${escapeTelegramHtml(title)}</b>\n` +
      `${escapeTelegramHtml(detail)}\n` +
      `时间：${escapeTelegramHtml(fmtBeijingTime(nowMs, 'full'))}（北京时间）`;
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
    const dir = params.netTransfer >= 0 ? '📥 检测到外部入金' : '📤 检测到盈利提现 / 转出';
    const text =
      `<b>${dir}（已自动校准风控水位）</b>\n` +
      `机器人：${escapeTelegramHtml(params.traderName)}\n` +
      `资金变动：<b>${fmtSignedUsd(params.netTransfer)}</b>\n` +
      `高水位校准：<code>${params.previousHwm.toFixed(2)} U</code> → <code>${params.nextHwm.toFixed(2)} U</code>\n` +
      `当前余额：<code>${params.equity.toFixed(2)} U</code>`;
    return this.enqueue(text, true);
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

    const lines: string[] = [
      `<b>☀️ AutoQuant 每日早报（${escapeTelegramHtml(todayKey)}）</b>`,
      `统计口径：昨日北京时间 00:00–24:00`,
    ];

    let anyActive = false;
    for (const trader of allTraders) {
      const openPos = positionStore.open(trader.id);
      const recentTrades = tradeStore
        .list(trader.id, 200)
        .filter((t) => t.closedAt >= yesterdayStartIso && t.closedAt < todayStartIso);
      if (trader.status !== 'running' && openPos.length === 0 && recentTrades.length === 0) {
        continue;
      }
      anyActive = true;
      const net = recentTrades.reduce((s, t) => s + t.netPnl, 0);
      const fees = recentTrades.reduce((s, t) => s + t.fee + t.entryFee, 0);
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
      const retSign = retPct >= 0 ? '+' : '-';
      const tag = trader.dryRun ? '模拟' : '实盘';
      lines.push(
        `\n<b>${escapeTelegramHtml(trader.name)}</b>（${tag} · ${trader.mode}）\n` +
          `昨日：<b>${fmtSignedUsd(net)}</b>（${recentTrades.length} 笔 · 胜率 ${wr}% · 手续费 ${fees.toFixed(2)} U）\n` +
          `累计总盈亏：<b>${fmtSignedUsd(totalPnl)}（${retSign}${Math.abs(retPct).toFixed(2)}%）</b>· 现净值 <code>${eq.toFixed(2)} U</code> · 持仓 ${openPos.length} 笔`,
      );
    }

    if (!anyActive) {
      lines.push('\n昨日暂无活跃机器人或成交记录。');
    }

    // 先标记当日已发，防止重启或并发重入重复推送
    this.writeStored({ ...stored, lastDailyReportDate: todayKey });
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
