/**
 * Telegram 主动通知中心（`packages/server/src/services/telegramNotifier.ts`）
 *
 * 安全与可靠性硬底线：
 *   1. Bot Token 全程使用 `Vault`（AES-256-GCM）加密持久化在 `settings` 表，绝不以明文返回前端或打印日志；
 *   2. 所有出站请求严格走 `fetchGuarded`（满足 SSRF / DNS-rebinding 防护守卫），仅访问官方 `https://api.telegram.org`；
 *   3. 交易热路径完全异步非阻塞（有界队列 + 150ms 限流间隔 + 8s 超时 + 告警去重冷却），任何网络异常只记 warn，绝不抛穿或阻塞下单/平仓；
 *   4. 支持夜间免打扰（北京时间），但高危风控/熔断/停机告警强制穿透免打扰。
 */

import { randomBytes } from 'node:crypto';
import {
  AiNativePlaybookLabels,
  BEIJING_OFFSET_MS,
  beijingDayStartIso,
  closeReasonLabel,
  fmtBeijingTime,
  isPortfolioQuant,
  isPortfolioQuantProfileId,
  normalizeAiNativePlaybook,
  portfolioQuantProfileFor,
  type AiNativePlaybookTag,
  type EventRadarItem,
  type PortfolioQuantProfileId,
  type TelegramNotifyEvents,
  type TelegramNotifySettings,
  type TelegramNotifySettingsInput,
  type TelegramTestResult,
  type Trader,
  type TraderMode,
} from '@aq/shared';

import type { Vault } from '../crypto/vault.js';
import { env } from '../env.js';
import { fetchGuarded } from '../llm/http.js';
import { createLogger } from '../logger.js';
import {
  computeTraderStats,
  exchanges,
  positions as positionStore,
  settings,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { computeOpenAccruedFundingSync } from '../v4/fundingAccrual.js';
import { readV4PortfolioState } from '../v4/stateStore.js';
import {
  buildTradeClosedCardSvg,
  renderSvgToPngAsync,
} from './telegramCardRenderer.js';
import {
  buildRichMessage,
  hasStyledInlineButtons,
  isTelegramNotModifiedError,
  isTelegramStyleError,
  isTelegramUneditableError,
  isWithinTelegramRichLimits,
  normalizeTelegramRichTheme,
  richButtonRow,
  richDataTable,
  richDivider,
  richFooter,
  richHeading,
  richKvTable,
  richParagraph,
  rtBold,
  rtPill,
  rtThemedPnl,
  stripInlineButtonStyles,
  TELEGRAM_NOOP_CALLBACK,
  TELEGRAM_RICH_THEME_KEY,
  telegramRichThemeLabel,
  tgDisambiguatedBotNames,
  tgPnlButtonStyle,
  type TelegramButtonStyle,
  type TelegramInputRichMessage,
  type TelegramRichCardTheme,
} from './telegramRich.js';

export type {
  TelegramButtonStyle,
  TelegramInputRichMessage,
  TelegramRichCardTheme,
} from './telegramRich.js';

/** 读取当前持久化的 Telegram 富卡片样式（默认 `'pills'` = 方案 A 鲜亮内联胶囊；可随时切 `'bar'` = 方案 D 顶部色条）。 */
export function getTelegramRichTheme(): TelegramRichCardTheme {
  try {
    return normalizeTelegramRichTheme(settings.get(TELEGRAM_RICH_THEME_KEY));
  } catch {
    return 'pills';
  }
}

/** 持久化切换 Telegram 富卡片样式（交互卡片与主动推送即时生效）。 */
export function setTelegramRichTheme(theme: TelegramRichCardTheme): TelegramRichCardTheme {
  const normalized = normalizeTelegramRichTheme(theme);
  settings.set(TELEGRAM_RICH_THEME_KEY, normalized);
  return normalized;
}

const log = createLogger('notify:telegram');

const SETTINGS_KEY = 'telegram_notify_config';
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const MAX_QUEUE_SIZE = 50;
const SEND_SPACING_MS = 150;
const REQUEST_TIMEOUT_MS = 8_000;
const ALERT_DEDUP_MS = 5 * 60_000;
const MARKET_EVENT_DEDUP_MS = 6 * 3_600_000;
const RICH_FALLBACK_WARN_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_500, 4_000, 10_000];
const MAX_RETRY_AFTER_MS = 30_000;

/** 判断 Telegram 推送失败是否属于可重试的瞬态网络/限流/服务端异常（400/401/403/404 确定性错误不重试）。 */
export function isTransientTelegramDeliveryError(status?: number): boolean {
  if (status === undefined || status === 0) return true;
  if (status === 408 || status === 429) return true;
  return status >= 500 && status <= 599;
}

/** 计算瞬态重试等待毫秒数（遇到 Telegram 429 `retry_after` 时按服务端要求退避，并设 30s 上限）。 */
export function computeTelegramRetryDelayMs(baseDelayMs: number, retryAfterSec?: number): number {
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? Math.trunc(baseDelayMs) : 0;
  if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(safeBase, Math.ceil(retryAfterSec * 1_000)));
  }
  return safeBase;
}

/** 展开 `TypeError: fetch failed` 背后的真实底层网络错误（含 `cause` 与 `AggregateError.errors`），避免日志只剩空泛的 `fetch failed`。 */
export function formatTelegramFetchError(error: unknown): string {
  const base = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  if (!cause || typeof cause !== 'object') {
    return base.slice(0, 180);
  }
  const c = cause as {
    code?: unknown;
    message?: unknown;
    address?: unknown;
    port?: unknown;
    errors?: unknown;
  };
  const details: string[] = [];
  if (Array.isArray(c.errors) && c.errors.length > 0) {
    for (const inner of c.errors.slice(0, 2)) {
      if (!inner || typeof inner !== 'object') continue;
      const item = inner as { code?: unknown; address?: unknown; port?: unknown; message?: unknown };
      const code = typeof item.code === 'string' && item.code ? item.code : '';
      const addr =
        typeof item.address === 'string' && item.address
          ? `${item.address}${typeof item.port === 'number' ? `:${item.port}` : ''}`
          : '';
      const part = [code, addr].filter(Boolean).join(' ') || (typeof item.message === 'string' ? item.message : '');
      if (part) details.push(part);
    }
  } else {
    const code = typeof c.code === 'string' && c.code ? c.code : '';
    const addr =
      typeof c.address === 'string' && c.address
        ? `${c.address}${typeof c.port === 'number' ? `:${c.port}` : ''}`
        : '';
    const part = [code, addr].filter(Boolean).join(' ') || (typeof c.message === 'string' ? c.message : '');
    if (part && part !== base) details.push(part);
  }
  if (details.length === 0) return base.slice(0, 180);
  return `${base} (${details.join('; ')})`.slice(0, 180);
}

/** 常驻在 Telegram 输入框下方的 7 枚紧凑快捷操作按钮（4 + 3，每枚 2 字防 360px 窄屏截断）。 */
export const TELEGRAM_MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '📊 总览' }, { text: '📈 持仓' }, { text: '🏁 赛马' }, { text: '📋 成交' }],
    [{ text: '🩺 诊断' }, { text: '🤖 列表' }, { text: '☀️ 简报' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
} as const;

export type TelegramInlineButton = {
  text: string;
  callback_data: string;
  /** Bot API 9.4+ 原生按钮语义色（省略为默认中性色；若被网关拒绝会自动剥离重试）。 */
  style?: TelegramButtonStyle;
};

export type TelegramReplyMarkup =
  | typeof TELEGRAM_MAIN_KEYBOARD
  | { inline_keyboard: TelegramInlineButton[][] };

interface StoredTelegramConfig {
  enabled: boolean;
  botTokenEnc: string;
  chatId: string;
  liveOnly: boolean;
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
  liveOnly: false,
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
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array;
      signal?: AbortSignal;
    },
  ): Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

/** 构造标准 `multipart/form-data` 二进制请求体（用于 Telegram `sendPhoto` 与 `editMessageMedia`）。 */
export function buildTelegramMultipartBody(
  fields: Record<string, string>,
  file: { fieldName: string; filename: string; contentType: string; data: Buffer },
): { contentType: string; body: Buffer } {
  const boundary = `----AQTelegram${randomBytes(8).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const [key, val] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
        'utf8',
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      'utf8',
    ),
  );
  chunks.push(file.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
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
  ai_native: '🧪 AI 原生',
  portfolio_quant: '🏛️ 量化组合',
  momentum_sniper: '🎯 动量狙击',
};

export function tgModeLabel(mode: TraderMode): string {
  return TG_MODE_LABELS[mode] ?? mode;
}

/** 将可选 `ai_native` 剧本标签格式化为紧凑中文标签（无效或为空返回 `null`）。 */
export function tgPlaybookLabel(raw?: AiNativePlaybookTag | string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const known = normalizeAiNativePlaybook(trimmed);
  return known ? AiNativePlaybookLabels[known] : null;
}

/** 无固定止盈时的统一展示文案（供开仓通知与持仓卡片复用）。 */
export const TG_NO_FIXED_TP_LABEL = '追踪 / 无固定';

/** V4 组合量化无固定止盈时的专属展示文案（止盈由定时再平衡自动落袋）。 */
export const TG_V4_REBALANCE_TP_LABEL = '再平衡落袋';

/** V4 组合市场姿态动态语义图标（与 `🏛️` 标题、风控/执行/资金费图标互不重复）。 */
export function tgV4RegimeEmoji(regimeLabel?: string | null, brakeActive = false): string {
  const label = (regimeLabel ?? '').trim();
  if (brakeActive || label.includes('防御') || label.includes('防守') || label.includes('熔断')) {
    return '🛡️';
  }
  if (label.includes('趋势') || label.includes('顺势')) return '🚀';
  if (label.includes('套利') || label.includes('震荡') || label.includes('收息')) return '🌾';
  if (label.includes('均衡') || label.includes('复合') || label.includes('增长')) return '⚖️';
  return '🧭';
}

export interface V4RebalanceSummaryNotifyInput {
  traderId: number;
  traderName: string;
  dryRun: boolean;
  profileLabel: string;
  cycleNumber: number;
  equityUsd: number;
  grossLeverage: number;
  maxGrossLeverage: number;
  netExposurePct: number;
  regimeLabel?: string | null;
  postureSummary?: string | null;
  realizedVolPct?: number | null;
  targetVolPct?: number | null;
  drawdownBrakeLabel?: string | null;
  drawdownBrakeScale?: number | null;
  /** V5 危机反向 BTC Beta 钳制触发标记（仅 true 时渲染紧凑护盾提示，常规周期零噪音）。 */
  crisisBetaClampActive?: boolean;
  /** V5 Dual-Pod 方向舱波动缩放系数（可选，省略时不占用卡片行）。 */
  dirVolScale?: number | null;
  /** V5 Dual-Pod 市场中性舱波动缩放系数（可选，省略时不占用卡片行）。 */
  neutVolScale?: number | null;
  sleevesRefreshed: string[]; // e.g. ['趋势', '动量'] or ['资金费', '趋势', '动量', '资金流']
  openCount: number;
  addCount: number;
  reduceCount: number;
  closeCount: number;
  holdCount: number;
  makerFillRatePct?: number | null;
  estimatedFeeSavedUsd?: number | null;
  openAccruedFundingUsd?: number | null;
  netOffsetTotalUsd?: number | null;
  /** 若开启可选 V4 AI 投委协同，随单卡汇总一并展示本次复核结果（不发额外消息）。 */
  aiOverlay?: {
    modelLabel: string;
    status: string;
    portfolioRiskMultiplier: number;
    marketRegimeVerdict: string;
    summary: string;
    vetoCount: number;
    cutCount: number;
    boostCount: number;
    eventTriggered: boolean;
  };
  topChanges: Array<{
    symbol: string;
    actionLabel: string; // e.g. '新开多' / '清仓空' / '加多' / '减空'
    marginUsd: number;
    sleeveTag: string; // e.g. '资金费' / '趋势' / '动量' / '多引擎共振'
  }>;
}

export interface V4TelegramSnapshot {
  profileId: PortfolioQuantProfileId;
  profileLabel: string;
  profileShortLabel: string;
  maxGrossLeverage: number;
  targetVolPct: number;
  regimeLabel: string | null;
  postureSummary: string | null;
  realizedVolPct: number | null;
  brakeActive: boolean;
  brakeLabel: string | null;
  brakeScale: number | null;
  currentDrawdownPct: number | null;
  /** V5 危机反向 BTC Beta 钳制是否生效（从 `regimeSnapshot` / `v4_portfolio_state` 读取）。 */
  crisisBetaClampActive?: boolean;
  /** V5 Dual-Pod 方向舱波动缩放系数（可选）。 */
  dirVolScale?: number | null;
  /** V5 Dual-Pod 市场中性舱波动缩放系数（可选）。 */
  neutVolScale?: number | null;
  makerFillRatePct: number | null;
  estimatedFeeSavedUsd: number | null;
  openAccruedFundingUsd: number | null;
  sleeves: {
    carry: { longCount: number; shortCount: number };
    trend: { longCount: number; shortCount: number };
    csmom: { longCount: number; shortCount: number };
    flowAttn: { longCount: number; shortCount: number };
  };
  sleevesSummary: string;
  sleeveTagOf: (symbol: string) => string;
}

interface V4RegimeSnapshotCompat {
  regime?: unknown;
  regimeLabel?: unknown;
  postureSummary?: unknown;
  realizedVolPct?: unknown;
  targetVolPct?: unknown;
  drawdownBrakeState?: unknown;
  drawdownBrakeScale?: unknown;
  drawdownBrakeLabel?: unknown;
  dirVolScale?: unknown;
  neutVolScale?: unknown;
  crisisBetaClampActive?: unknown;
  crisisBetaClampScale?: unknown;
}

interface V4DrawdownStateCompat {
  currentDrawdownPct?: unknown;
  brakeState?: unknown;
  drawdownBrakeState?: unknown;
  brakeScale?: unknown;
  drawdownBrakeScale?: unknown;
  brakeLabel?: unknown;
  drawdownBrakeLabel?: unknown;
}

interface V4ExecutionStatsCompat {
  totalOrders?: unknown;
  makerFills?: unknown;
  makerPartialFills?: unknown;
  takerFallbacks?: unknown;
  makerNotionalUsd?: unknown;
  takerNotionalUsd?: unknown;
  estimatedFeeSavedUsd?: unknown;
  lastRebalanceMakerPct?: unknown;
}

interface V4PersistedStateCompat {
  version?: unknown;
  lastAppliedProfile?: unknown;
  cachedTrendWeights?: unknown;
  cachedCarryWeights?: unknown;
  cachedCsmomWeights?: unknown;
  cachedFlowAttnWeights?: unknown;
  cachedExtraWeights?: unknown;
  crisisClampActive?: unknown;
  crisisBetaClampActive?: unknown;
  regimeSnapshot?: V4RegimeSnapshotCompat | null;
  drawdownState?: V4DrawdownStateCompat | null;
  executionStats?: V4ExecutionStatsCompat | null;
  openAccruedFundingUsd?: unknown;
}

function asFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function asRecordObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asWeightRecord(v: unknown): Record<string, number> {
  const obj = asRecordObject(v);
  if (!obj) return {};
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'number' && Number.isFinite(val) && Math.abs(val) > 1e-8) {
      out[k] = val;
    }
  }
  return out;
}

function mapV4RegimeIdToLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  switch (raw.trim()) {
    case 'trending':
    case 'trend_bull':
    case 'trend_bear':
      return '强趋势驱动';
    case 'range_carry':
      return '震荡套利收息';
    case 'balanced_growth':
    case 'neutral':
      return '均衡复合增长';
    case 'defensive':
    case 'high_vol_defense':
      return '高波防御';
    default:
      return null;
  }
}

function mapV4BrakeStateToLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  switch (raw.trim()) {
    case 'circuit_breaker':
      return '熔断保护';
    case 'defensive':
      return '深度防护';
    case 'caution':
      return '轻度减速';
    case 'normal':
      return '正常';
    default:
      return null;
  }
}

function countSleeveSides(weights: Readonly<Record<string, number>>): {
  longCount: number;
  shortCount: number;
} {
  let longCount = 0;
  let shortCount = 0;
  for (const w of Object.values(weights)) {
    if (w > 0.005) longCount += 1;
    else if (w < -0.005) shortCount += 1;
  }
  return { longCount, shortCount };
}

function formatSleeveSideCount(c: { longCount: number; shortCount: number }): string {
  if (c.longCount === 0 && c.shortCount === 0) return '0';
  if (c.longCount > 0 && c.shortCount > 0) return `${c.longCount}多${c.shortCount}空`;
  return c.longCount > 0 ? `${c.longCount}多` : `${c.shortCount}空`;
}

export function formatV4BrakeText(label?: string | null, scale?: number | null): string | null {
  const cleanLabel = asNonEmptyString(label);
  const validScale = asFiniteNumber(scale);
  const hasScale = validScale !== null && validScale > 0;
  if (!cleanLabel && !hasScale) return null;
  const pct = hasScale ? `${Math.round(validScale * 100)}%` : '';
  if (cleanLabel && hasScale) {
    return cleanLabel.includes('%') ? cleanLabel : `${cleanLabel} ${pct}`;
  }
  if (cleanLabel) return cleanLabel;
  return validScale! < 0.99 ? `减速 ${pct}` : `正常 ${pct}`;
}

/**
 * 防御性解析 V4 机器人风险档位（依次检查 `trader.managedRiskProfile`、`agentConfigJson` 与 V4 持久化状态；
 * 缺省回落 `balanced`，避免老数据静默漂移）。
 */
export function resolveV4TraderProfileId(
  trader: Pick<Trader, 'id' | 'managedRiskProfile' | 'agentConfigJson'>,
  persistedProfile?: unknown,
): PortfolioQuantProfileId {
  if (isPortfolioQuantProfileId(trader.managedRiskProfile)) {
    return trader.managedRiskProfile;
  }
  if (trader.agentConfigJson) {
    try {
      const parsed = JSON.parse(trader.agentConfigJson) as { managedRiskProfile?: unknown };
      if (isPortfolioQuantProfileId(parsed.managedRiskProfile)) {
        return parsed.managedRiskProfile;
      }
    } catch {
      /* 忽略异常配置 JSON，安全回落 */
    }
  }
  if (isPortfolioQuantProfileId(persistedProfile)) {
    return persistedProfile;
  }
  return portfolioQuantProfileFor(null).id;
}

/**
 * 统一判定某个机器人是否为本地纸面撮合模拟盘（与 `traderDataRoutes.isPaperTrader` 同源）：
 * - Gate 账户无本地纸面撮合分支，恒返回 `isPaper: false`；
 * - 其余优先尊重运行时 `runtimeDryRun`，缺省遵循 `trader.dryRun ?? env.dryRun`（不硬编码 `?? true`）。
 */
export function resolveTelegramTraderPaperState(
  trader: Pick<Trader, 'dryRun' | 'exchangeAccountId'> | null | undefined,
  runtimeDryRun?: boolean | null,
): { isPaper: boolean; exchangeKey: 'binance' | 'gate' } {
  let exchangeKey: 'binance' | 'gate' = 'binance';
  if (trader && trader.exchangeAccountId !== null && trader.exchangeAccountId !== undefined) {
    try {
      const acc = exchanges.get(trader.exchangeAccountId);
      if (acc?.exchange === 'gate') exchangeKey = 'gate';
    } catch {
      /* 只读容错 */
    }
  }
  if (exchangeKey === 'gate') {
    return { isPaper: false, exchangeKey };
  }
  if (typeof runtimeDryRun === 'boolean') {
    return { isPaper: runtimeDryRun, exchangeKey };
  }
  return {
    isPaper: trader ? (trader.dryRun ?? env.dryRun) : false,
    exchangeKey,
  };
}

/**
 * 0ms 同步计算模拟盘在途持仓的未结资金费，用于让 Telegram 净值/累计盈亏与 Web 控制台完全同口径。
 * 实盘（`dryRun === false`）与 Gate 账户严格返回 `0`，绝不与交易所钱包余额重复计账。
 */
export function computeTelegramPaperAccruedFunding(
  trader: Pick<Trader, 'id' | 'dryRun' | 'exchangeAccountId'>,
  openPositions: readonly ReturnType<typeof positionStore.open>[number][],
  runtimeDryRun?: boolean | null,
  nowMs?: number,
): number {
  if (openPositions.length === 0) return 0;
  const { isPaper, exchangeKey } = resolveTelegramTraderPaperState(trader, runtimeDryRun);
  if (!isPaper) return 0;
  const accrued = computeOpenAccruedFundingSync({
    exchangeKey,
    positions: openPositions,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
  return Number.isFinite(accrued.totalAccruedUsd) ? accrued.totalAccruedUsd : 0;
}

/**
 * 零 REST 防御性读取 V4.5 / V5 组合状态快照（通过 `readV4PortfolioState` 主路径读取，
 * 同时兼容 v1/v2/v3 持久化结构，确保 `regimeSnapshot`/`drawdownState`/`executionStats`/
 * `cachedCsmomWeights`/`cachedFlowAttnWeights`/`crisisBetaClampActive` 均可安全编译与读取）。
 */
export function readV4TelegramSnapshot(
  trader: Pick<Trader, 'id' | 'managedRiskProfile' | 'agentConfigJson'>,
): V4TelegramSnapshot {
  let base: V4PersistedStateCompat = {};
  try {
    base = readV4PortfolioState(trader.id) as unknown as V4PersistedStateCompat;
  } catch {
    base = {};
  }

  // 同时防守性读取原始 JSON，兼容未带 regime id 的精简遥测块、v1/v2 遗留字段及顶层可选遥测键
  let rawV2: V4PersistedStateCompat | null = null;
  try {
    const raw = settings.get(`v4_portfolio_state:${trader.id}`);
    if (raw) {
      const parsed = asRecordObject(JSON.parse(raw));
      if (parsed) rawV2 = parsed as V4PersistedStateCompat;
    }
  } catch {
    rawV2 = null;
  }

  const persistedProfile =
    base.lastAppliedProfile ?? rawV2?.lastAppliedProfile ?? null;
  const profileId = resolveV4TraderProfileId(trader, persistedProfile);
  const spec = portfolioQuantProfileFor(profileId);

  const carryWeights = asWeightRecord(base.cachedCarryWeights ?? rawV2?.cachedCarryWeights);
  const trendWeights = asWeightRecord(base.cachedTrendWeights ?? rawV2?.cachedTrendWeights);
  const csmomWeights = asWeightRecord(
    base.cachedCsmomWeights ??
      base.cachedExtraWeights ??
      rawV2?.cachedCsmomWeights ??
      rawV2?.cachedExtraWeights,
  );
  const flowAttnWeights = asWeightRecord(
    base.cachedFlowAttnWeights ?? rawV2?.cachedFlowAttnWeights,
  );

  const regimeSnap = (base.regimeSnapshot ?? rawV2?.regimeSnapshot ?? null) as V4RegimeSnapshotCompat | null;
  const rawRegimeSnap = (rawV2?.regimeSnapshot ?? null) as V4RegimeSnapshotCompat | null;
  const ddState = (base.drawdownState ?? rawV2?.drawdownState ?? null) as V4DrawdownStateCompat | null;
  const execStats = (base.executionStats ?? rawV2?.executionStats ?? null) as V4ExecutionStatsCompat | null;

  const regimeLabel =
    asNonEmptyString(regimeSnap?.regimeLabel) ??
    asNonEmptyString(rawRegimeSnap?.regimeLabel) ??
    mapV4RegimeIdToLabel(regimeSnap?.regime ?? rawRegimeSnap?.regime);
  const postureSummary =
    asNonEmptyString(regimeSnap?.postureSummary) ??
    asNonEmptyString(rawRegimeSnap?.postureSummary);
  const realizedVolPct =
    asFiniteNumber(regimeSnap?.realizedVolPct) ??
    asFiniteNumber(rawRegimeSnap?.realizedVolPct);
  const targetVolPct =
    asFiniteNumber(regimeSnap?.targetVolPct) ??
    asFiniteNumber(rawRegimeSnap?.targetVolPct) ??
    Number((spec.targetPortAnnVol * 100).toFixed(2));
  const dirVolScale =
    asFiniteNumber(regimeSnap?.dirVolScale) ??
    asFiniteNumber(rawRegimeSnap?.dirVolScale);
  const neutVolScale =
    asFiniteNumber(regimeSnap?.neutVolScale) ??
    asFiniteNumber(rawRegimeSnap?.neutVolScale);
  const crisisBetaClampActive =
    base.crisisClampActive === true ||
    base.crisisBetaClampActive === true ||
    regimeSnap?.crisisBetaClampActive === true ||
    rawRegimeSnap?.crisisBetaClampActive === true ||
    rawV2?.crisisClampActive === true ||
    rawV2?.crisisBetaClampActive === true;

  const brakeScale =
    asFiniteNumber(ddState?.brakeScale) ??
    asFiniteNumber(ddState?.drawdownBrakeScale) ??
    asFiniteNumber(regimeSnap?.drawdownBrakeScale) ??
    asFiniteNumber(rawRegimeSnap?.drawdownBrakeScale);
  const brakeState =
    asNonEmptyString(ddState?.brakeState) ??
    asNonEmptyString(ddState?.drawdownBrakeState) ??
    asNonEmptyString(regimeSnap?.drawdownBrakeState) ??
    asNonEmptyString(rawRegimeSnap?.drawdownBrakeState);
  const brakeLabel =
    asNonEmptyString(ddState?.brakeLabel) ??
    asNonEmptyString(ddState?.drawdownBrakeLabel) ??
    asNonEmptyString(regimeSnap?.drawdownBrakeLabel) ??
    asNonEmptyString(rawRegimeSnap?.drawdownBrakeLabel) ??
    mapV4BrakeStateToLabel(brakeState);
  const brakeActive =
    (brakeScale !== null && brakeScale < 0.99) ||
    brakeState === 'caution' ||
    brakeState === 'defensive' ||
    brakeState === 'circuit_breaker';
  const currentDrawdownPct = asFiniteNumber(ddState?.currentDrawdownPct);

  const makerFills = Math.max(0, asFiniteNumber(execStats?.makerFills) ?? 0);
  const makerPartialFills = Math.max(0, asFiniteNumber(execStats?.makerPartialFills) ?? 0);
  const takerFallbacks = Math.max(0, asFiniteNumber(execStats?.takerFallbacks) ?? 0);
  const makerNotionalUsd = Math.max(0, asFiniteNumber(execStats?.makerNotionalUsd) ?? 0);
  const takerNotionalUsd = Math.max(0, asFiniteNumber(execStats?.takerNotionalUsd) ?? 0);
  const totalMakerTakerNotional = makerNotionalUsd + takerNotionalUsd;
  const makerEligibleOrders = makerFills + makerPartialFills + takerFallbacks;
  const makerFillRatePct =
    totalMakerTakerNotional > 0
      ? Number(((makerNotionalUsd / totalMakerTakerNotional) * 100).toFixed(1))
      : makerEligibleOrders > 0
        ? Number((((makerFills + makerPartialFills) / makerEligibleOrders) * 100).toFixed(1))
        : asFiniteNumber(execStats?.lastRebalanceMakerPct);
  const estimatedFeeSavedUsd = asFiniteNumber(execStats?.estimatedFeeSavedUsd);
  let openAccruedFundingUsd = asFiniteNumber(
    base.openAccruedFundingUsd ?? rawV2?.openAccruedFundingUsd,
  );
  if (openAccruedFundingUsd === null) {
    const openPos = positionStore.open(trader.id);
    if (openPos.length > 0) {
      const fullTrader = traderStore.get(trader.id);
      const { isPaper, exchangeKey } = resolveTelegramTraderPaperState(fullTrader);
      if (isPaper) {
        const accrued = computeOpenAccruedFundingSync({
          exchangeKey,
          positions: openPos,
        });
        if (accrued.totalSettlements > 0 || Math.abs(accrued.totalAccruedUsd) > 1e-9) {
          openAccruedFundingUsd = accrued.totalAccruedUsd;
        }
      }
    }
  }

  const carryCounts = countSleeveSides(carryWeights);
  const trendCounts = countSleeveSides(trendWeights);
  const csmomCounts = countSleeveSides(csmomWeights);
  const flowAttnCounts = countSleeveSides(flowAttnWeights);
  const flowAttnActiveCount = flowAttnCounts.longCount + flowAttnCounts.shortCount;
  const totalSleeveSignals =
    carryCounts.longCount +
    carryCounts.shortCount +
    trendCounts.longCount +
    trendCounts.shortCount +
    csmomCounts.longCount +
    csmomCounts.shortCount +
    flowAttnActiveCount;
  const sleevesSummary =
    totalSleeveSignals > 0
      ? `资金费 ${formatSleeveSideCount(carryCounts)} · 趋势 ${formatSleeveSideCount(trendCounts)} · 动量 ${formatSleeveSideCount(csmomCounts)}${flowAttnActiveCount > 0 ? ` · 资金流 ${formatSleeveSideCount(flowAttnCounts)}` : ''}`
      : '资金费 0 · 趋势 0 · 动量 0（待首次换仓）';

  const sleeveTagOf = (symbol: string): string => {
    const key = symbol.trim().toUpperCase();
    const active: string[] = [];
    if (Math.abs(carryWeights[key] ?? 0) >= 0.005) active.push('资金费');
    if (Math.abs(trendWeights[key] ?? 0) >= 0.005) active.push('趋势');
    if (Math.abs(csmomWeights[key] ?? 0) >= 0.005) active.push('动量');
    if (Math.abs(flowAttnWeights[key] ?? 0) >= 0.005) active.push('资金流');
    if (active.length >= 2) return '多引擎共振';
    return active[0] ?? '组合持仓';
  };

  return {
    profileId: spec.id,
    profileLabel: spec.label,
    profileShortLabel: spec.shortLabel,
    maxGrossLeverage: spec.maxGrossLeverage,
    targetVolPct,
    regimeLabel,
    postureSummary,
    realizedVolPct,
    brakeActive,
    brakeLabel,
    brakeScale,
    currentDrawdownPct,
    crisisBetaClampActive,
    dirVolScale,
    neutVolScale,
    makerFillRatePct,
    estimatedFeeSavedUsd,
    openAccruedFundingUsd,
    sleeves: {
      carry: carryCounts,
      trend: trendCounts,
      csmom: csmomCounts,
      flowAttn: flowAttnCounts,
    },
    sleevesSummary,
    sleeveTagOf,
  };
}

/** 格式化 V4.5 组合调仓汇总卡（纯文本 + 原生富卡片双轨，零 PNG 渲染、保证金优先、2 位小数）。 */
export function formatV4RebalanceSummary(
  input: V4RebalanceSummaryNotifyInput,
  nowMs: number = Date.now(),
  theme: TelegramRichCardTheme = getTelegramRichTheme(),
): { text: string; richMessage: TelegramInputRichMessage } {
  const acctBadge = input.dryRun === false ? '实盘' : '模拟';
  const timeText = fmtTgShortTime(nowMs);
  const safeGrossLev = Number.isFinite(input.grossLeverage) ? Math.max(0, input.grossLeverage) : 0;
  const safeMaxLev = Number.isFinite(input.maxGrossLeverage) ? Math.max(0, input.maxGrossLeverage) : 0;
  const openCount = Math.max(0, Math.trunc(input.openCount));
  const addCount = Math.max(0, Math.trunc(input.addCount));
  const reduceCount = Math.max(0, Math.trunc(input.reduceCount));
  const closeCount = Math.max(0, Math.trunc(input.closeCount));
  const holdCount = Math.max(0, Math.trunc(input.holdCount));

  const actionBriefParts: string[] = [];
  if (openCount > 0) actionBriefParts.push(`开${openCount}`);
  if (addCount > 0) actionBriefParts.push(`加${addCount}`);
  if (reduceCount > 0) actionBriefParts.push(`减${reduceCount}`);
  if (closeCount > 0) actionBriefParts.push(`平${closeCount}`);
  if (holdCount > 0 || actionBriefParts.length === 0) actionBriefParts.push(`持${holdCount}`);
  const actionBrief = actionBriefParts.join(' ');
  const actionsDetail = `新开 ${openCount} · 加仓 ${addCount} · 减仓 ${reduceCount} · 清仓 ${closeCount} · 持有 ${holdCount}`;

  const sleevesRefreshed = (input.sleevesRefreshed ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const sleevesText = sleevesRefreshed.length > 0 ? sleevesRefreshed.join(' + ') : '组合校准';

  const regimeLabel = asNonEmptyString(input.regimeLabel);
  const postureSummary = asNonEmptyString(input.postureSummary);
  const realizedVolPct = asFiniteNumber(input.realizedVolPct);
  const targetVolPct = asFiniteNumber(input.targetVolPct);
  const brakeScale = asFiniteNumber(input.drawdownBrakeScale);
  const brakeActive = brakeScale !== null && brakeScale < 0.99;
  const brakeText = formatV4BrakeText(input.drawdownBrakeLabel, brakeScale);
  const crisisClampActive = input.crisisBetaClampActive === true;
  const dirVolScale = asFiniteNumber(input.dirVolScale);
  const neutVolScale = asFiniteNumber(input.neutVolScale);
  const rawRegimeEmoji = tgV4RegimeEmoji(regimeLabel, brakeActive);
  // 危机护盾触发时将 🛡️ 专属留给「🛡️ 错向贝塔护盾触发」，杜绝单卡内两个 🛡️ 重复
  const regimeEmoji = crisisClampActive && rawRegimeEmoji === '🛡️' ? '🧭' : rawRegimeEmoji;

  let volText: string | null = null;
  if (realizedVolPct !== null && targetVolPct !== null) {
    volText = `实际 ${realizedVolPct.toFixed(2)}% / 目标 ${targetVolPct.toFixed(2)}%`;
  } else if (realizedVolPct !== null) {
    volText = `实际 ${realizedVolPct.toFixed(2)}%`;
  } else if (targetVolPct !== null) {
    volText = `目标 ${targetVolPct.toFixed(2)}%`;
  }

  const podVolParts: string[] = [];
  if (dirVolScale !== null && dirVolScale > 0) {
    podVolParts.push(`方向 ${dirVolScale.toFixed(2)}x`);
  }
  if (neutVolScale !== null && neutVolScale > 0) {
    podVolParts.push(`中性 ${neutVolScale.toFixed(2)}x`);
  }
  const podVolText = podVolParts.length > 0 ? podVolParts.join(' / ') : null;

  const execParts: string[] = [];
  const makerFillRatePct = asFiniteNumber(input.makerFillRatePct);
  const estimatedFeeSavedUsd = asFiniteNumber(input.estimatedFeeSavedUsd);
  const netOffsetTotalUsd = asFiniteNumber(input.netOffsetTotalUsd);
  if (makerFillRatePct !== null) {
    execParts.push(`挂单率 ${makerFillRatePct.toFixed(2)}%`);
  }
  if (estimatedFeeSavedUsd !== null) {
    execParts.push(`省费 ${fmtTgUsd(estimatedFeeSavedUsd)}`);
  }
  if (netOffsetTotalUsd !== null && netOffsetTotalUsd > 0.005) {
    execParts.push(`轧差免换手 ${fmtTgUsd(netOffsetTotalUsd)}`);
  }

  const openAccruedFundingUsd = asFiniteNumber(input.openAccruedFundingUsd);
  const top5 = (input.topChanges ?? []).slice(0, 5);
  const extraChangesCount = Math.max(0, (input.topChanges?.length ?? 0) - top5.length);

  const headingPlain = `🏛️ ${input.traderName} [${acctBadge}] · 量化组合调仓`;
  const pullSummary = `${input.profileLabel} · 权益 ${fmtTgUsd(input.equityUsd)} · 杠杆 ${safeGrossLev.toFixed(2)}x/${safeMaxLev.toFixed(2)}x · 净敞口 ${fmtTgSignedPct(input.netExposurePct, 2)} · ${actionBrief}`;

  // HTML 经典卡片：每行独立语义 emoji，绝不跨行重复，严格使用 verbatim traderName（零 #id）
  const htmlCardLines: string[] = [];
  if (regimeLabel || postureSummary) {
    const postureLine = regimeLabel
      ? `<b>${escapeTelegramHtml(regimeLabel)}</b>${postureSummary ? ` · ${escapeTelegramHtml(postureSummary)}` : ''}`
      : escapeTelegramHtml(postureSummary!);
    htmlCardLines.push(`${regimeEmoji} 姿态  ${postureLine}`);
  }
  if (volText || podVolText || brakeText) {
    const riskParts: string[] = [];
    if (volText) riskParts.push(`控波 ${volText}`);
    if (podVolText) riskParts.push(`分舱 ${podVolText}`);
    if (brakeText) riskParts.push(`制动 ${escapeTelegramHtml(brakeText)}`);
    htmlCardLines.push(`${brakeActive ? '⚠️' : '📐'} 风控  ${riskParts.join(' · ')}`);
  }
  if (crisisClampActive) {
    htmlCardLines.push('🛡️ 错向贝塔护盾触发');
  }
  htmlCardLines.push(
    `📊 敞口  总杠杆 <b>${safeGrossLev.toFixed(2)}x</b> / ${safeMaxLev.toFixed(2)}x · 净敞口 <b>${fmtTgSignedPct(input.netExposurePct, 2)}</b>`,
    `🔄 调仓  ${escapeTelegramHtml(sleevesText)} · ${actionsDetail}`,
  );
  if (execParts.length > 0) {
    htmlCardLines.push(`⚡ 执行  ${escapeTelegramHtml(execParts.join(' · '))}`);
  }
  if (openAccruedFundingUsd !== null) {
    const fundingIcon = openAccruedFundingUsd >= 0 ? '💎' : '💧';
    htmlCardLines.push(`${fundingIcon} 资金费  持仓未结 <b>${fmtTgSignedUsd(openAccruedFundingUsd)}</b>`);
  }
  const aiOverlayLine = input.aiOverlay
    ? input.aiOverlay.status === 'fallback'
      ? `降级纯量化 1.00x（${input.aiOverlay.modelLabel}）`
      : `${input.aiOverlay.eventTriggered ? '事件避险 · ' : ''}风险 ×${input.aiOverlay.portfolioRiskMultiplier.toFixed(2)} · 否决${input.aiOverlay.vetoCount}/减半${input.aiOverlay.cutCount}/增权${input.aiOverlay.boostCount}${input.aiOverlay.marketRegimeVerdict ? ` · ${input.aiOverlay.marketRegimeVerdict}` : ''}`
    : null;
  if (aiOverlayLine) {
    htmlCardLines.push(`🧠 AI 投委  ${escapeTelegramHtml(aiOverlayLine)}`);
  }
  htmlCardLines.push(
    `💰 权益  <b>${fmtTgUsd(input.equityUsd)}</b> · 第 ${input.cycleNumber} 轮 · ${escapeTelegramHtml(timeText)}`,
  );

  const htmlBlocks: string[] = [
    `<b>🏛️ ${escapeTelegramHtml(input.traderName)} [${acctBadge}] · 量化组合调仓</b>`,
    escapeTelegramHtml(pullSummary),
    tgCard(htmlCardLines),
  ];

  if (top5.length > 0) {
    const changeLines = [
      `📌 <b>Top${top5.length} 变动（占用保证金）</b>`,
      ...top5.map(
        (c) =>
          `• <b>${escapeTelegramHtml(tgShortSymbol(c.symbol))}</b> ${escapeTelegramHtml(c.actionLabel)} · 占用保证金 <b>${fmtTgUsd(c.marginUsd)}</b> · ${escapeTelegramHtml(c.sleeveTag)}`,
      ),
    ];
    if (extraChangesCount > 0) {
      changeLines.push(`… 另有 ${extraChangesCount} 项变动请点「看持仓」`);
    }
    htmlBlocks.push(tgCard(changeLines));
  }

  // 原生 Telegram RichMessage 卡片（支持方案 A pills / 方案 D bar，零 <mark>）
  const postureRichVal =
    regimeLabel && postureSummary
      ? [rtBold(`${regimeEmoji} ${regimeLabel}`), ` · ${postureSummary}`]
      : regimeLabel
        ? rtBold(`${regimeEmoji} ${regimeLabel}`)
        : postureSummary;

  const brakeRichVal = brakeText
    ? brakeActive
      ? theme === 'pills'
        ? rtPill(`⚠️ ${brakeText}`, 'danger')
        : rtBold(`⚠️ ${brakeText}`)
      : brakeText
    : null;

  const topChangesTable =
    top5.length > 0
      ? richDataTable(
          [
            { text: '标的', align: 'left' },
            { text: '动作', align: 'left' },
            { text: '占用保证金', align: 'right' },
            { text: '引擎', align: 'right' },
          ],
          top5.map((c) => [
            rtBold(tgShortSymbol(c.symbol)),
            c.actionLabel,
            rtBold(fmtTgUsd(c.marginUsd)),
            c.sleeveTag,
          ]),
        )
      : null;

  const richMessage = buildRichMessage([
    richHeading(headingPlain),
    richParagraph(pullSummary),
    theme === 'bar'
      ? richButtonRow([
          {
            text: `[${acctBadge}] ${input.profileLabel}`,
            style: input.dryRun === false ? 'danger' : 'primary',
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          regimeLabel
            ? {
                text: `${regimeEmoji} ${regimeLabel}`,
                ...(brakeActive ? { style: 'danger' as const } : { style: 'primary' as const }),
                callback_data: TELEGRAM_NOOP_CALLBACK,
              }
            : null,
          openAccruedFundingUsd !== null
            ? {
                text: `未结资金费 ${fmtTgSignedUsd(openAccruedFundingUsd)}`,
                ...(tgPnlButtonStyle(openAccruedFundingUsd)
                  ? { style: tgPnlButtonStyle(openAccruedFundingUsd)! }
                  : {}),
                callback_data: TELEGRAM_NOOP_CALLBACK,
              }
            : null,
        ])
      : null,
    richKvTable([
      ['档位 / 轮次', [rtBold(input.profileLabel), ` · 第 ${input.cycleNumber} 轮`]],
      postureRichVal ? ['市场姿态', postureRichVal] : null,
      volText ? ['波动控仓', volText] : null,
      podVolText ? ['分舱缩放', podVolText] : null,
      brakeRichVal ? ['回撤制动', brakeRichVal] : null,
      crisisClampActive
        ? [
            '危机护盾',
            theme === 'pills'
              ? rtPill('🛡️ 错向贝塔护盾触发', 'danger')
              : rtBold('🛡️ 错向贝塔护盾触发'),
          ]
        : null,
      [
        '杠杆 / 净敞口',
        [
          rtBold(`${safeGrossLev.toFixed(2)}x/${safeMaxLev.toFixed(2)}x`),
          ` · 净 ${fmtTgSignedPct(input.netExposurePct, 2)}`,
        ],
      ],
      ['刷新引擎', sleevesText],
      ['调仓明细', actionsDetail],
      execParts.length > 0 ? ['智能挂单', execParts.join(' · ')] : null,
      openAccruedFundingUsd !== null
        ? [
            '持仓未结资金费',
            rtThemedPnl(theme, fmtTgSignedUsd(openAccruedFundingUsd), openAccruedFundingUsd, {
              dotOnBar: false,
            }),
          ]
        : null,
      aiOverlayLine ? ['AI 投委协同', aiOverlayLine] : null,
      ['账户权益', rtBold(fmtTgUsd(input.equityUsd))],
    ]),
    topChangesTable ? richDivider() : null,
    topChangesTable,
    richFooter(
      `${timeText} · 占用保证金口径${extraChangesCount > 0 ? ` · 另有 ${extraChangesCount} 项变动` : ''}`,
    ),
  ]);

  return { text: htmlBlocks.join('\n'), richMessage };
}

/** 盈亏极性圆点：正绿 / 负红 / 零灰。 */
export function tgPnlDot(v: number, eps = 0.005): string {
  if (!Number.isFinite(v) || Math.abs(v) < eps) return '⚪';
  return v > 0 ? '🟢' : '🔴';
}

/** 账户累计收益率动态情绪图标（高收益火箭/火热、稳步上涨、横盘、回撤、深跌，告别清一色绿球）。 */
export function tgReturnEmoji(returnPct: number): string {
  if (!Number.isFinite(returnPct)) return '⚖️';
  if (returnPct >= 30) return '🚀';
  if (returnPct >= 10) return '🔥';
  if (returnPct > 0.5) return '📈';
  if (returnPct >= -0.5) return '⚖️';
  if (returnPct > -5) return '📉';
  return '🩸';
}

/** 单笔持仓 ROE 动态热度图标（大赚火箭/火热、小盈绿、持平白、轻回撤橙、深亏红，一眼分清轻重）。 */
export function tgRoeEmoji(roePct: number): string {
  if (!Number.isFinite(roePct)) return '⚪';
  if (roePct >= 25) return '🚀';
  if (roePct >= 10) return '🔥';
  if (roePct > 0.5) return '🟢';
  if (roePct >= -0.5) return '⚪';
  if (roePct > -10) return '🟠';
  return '🔴';
}

/** 方向纯几何箭头（不抢占红绿盈亏配色通道，让视觉重心落在收益与风险上）。 */
export function tgDirLabel(isLong: boolean): string {
  return isLong ? '▲ 做多' : '▼ 做空';
}

/** 止损安全雷达图标与语义短签（区分无止损告警 / 锁盈 / 保本 / 逼近警戒 / 安全缓冲）。 */
export function tgStopSafetyMeta(params: {
  lockStatus: 'profit' | 'breakeven' | 'none' | 'missing';
  slDistPct: number | null;
}): { emoji: string; label: string } {
  if (params.lockStatus === 'missing') return { emoji: '🚨', label: '未设止损' };
  if (params.lockStatus === 'profit') return { emoji: '🔐', label: '已锁盈' };
  if (params.lockStatus === 'breakeven') return { emoji: '🛡️', label: '已保本' };
  if (params.slDistPct !== null && params.slDistPct <= 1.2) return { emoji: '⚠️', label: '逼近止损' };
  if (params.slDistPct !== null && params.slDistPct <= 3.0) return { emoji: '🟡', label: '警戒' };
  return { emoji: '✅', label: '缓冲' };
}

/** 平仓结果动态语义图标与中文短签（一眼区分止盈命中、锁盈落袋、分批、保本、止损止血、主动离场）。 */
export function tgCloseOutcomeMeta(
  closeReason: string,
  netPnl: number,
): { emoji: string; label: string } {
  const r = closeReason.toLowerCase();
  if (r.includes('partial')) {
    return netPnl >= 0
      ? { emoji: '✂️', label: '分批落袋' }
      : { emoji: '✂️', label: '分批减仓' };
  }
  if (r.includes('take_profit') || r === 'tp') {
    return { emoji: '🎯', label: '止盈命中' };
  }
  if (r.includes('stop_loss') || r === 'sl' || r.includes('trailing')) {
    if (netPnl > 0.05) return { emoji: '🏆', label: '锁盈落袋' };
    if (netPnl >= -0.2) return { emoji: '🛡️', label: '保本撤退' };
    return { emoji: '🧯', label: '止损止血' };
  }
  if (r.includes('liquidat')) {
    return { emoji: '💥', label: '强制平仓' };
  }
  if (netPnl > 0.05) return { emoji: '✨', label: closeReasonLabel(closeReason, netPnl) };
  if (netPnl >= -0.2) return { emoji: '🛡️', label: '保本离场' };
  return { emoji: '🚪', label: closeReasonLabel(closeReason, netPnl) };
}

/** 费率吞噬健康度动态图标。 */
export function tgFeeDragMeta(feeDragPct: number): { emoji: string; label: string } {
  if (!Number.isFinite(feeDragPct) || feeDragPct < 15) return { emoji: '💎', label: '低损耗' };
  if (feeDragPct < 30) return { emoji: '🟡', label: '可控' };
  return { emoji: '💸', label: '偏高' };
}

/** 交易诊断 Profit Factor 动态评级图标。 */
export function tgPfGradeMeta(pf: number, totalTrades: number): { emoji: string; label: string } {
  if (totalTrades === 0) return { emoji: '🩺', label: '待积累' };
  if (!Number.isFinite(pf) || pf >= 2.0) return { emoji: '🏆', label: '优秀' };
  if (pf >= 1.2) return { emoji: '✨', label: '稳健' };
  if (pf >= 1.0) return { emoji: '⚖️', label: '持平' };
  return { emoji: '🩹', label: '待优化' };
}

/** 机器人状态动态图标（运行实盘闪电⚡ / 运行模拟烧瓶🧪 / 启动中⏳ / 异常🚨 / 休眠💤，绝不滥用🟢）。 */
export function tgBotStatusIcon(status: string, running: boolean, isLive: boolean): string {
  if (status === 'error' || status === 'safe_mode') return '🚨';
  if (status === 'starting') return '⏳';
  if (running && status === 'running') return isLive ? '⚡' : '🧪';
  return '💤';
}

/** 今日战绩动态图标（盈利钱袋 / 亏损雨天 / 持仓运行靶心 / 空仓静候咖啡）。 */
export function tgTodayMoodEmoji(todayNet: number, todayTrades: number, openCount: number): string {
  if (todayTrades > 0) {
    if (todayNet > 0.005) return '💰';
    if (todayNet < -0.005) return '🌧️';
    return '⚖️';
  }
  return openCount > 0 ? '🎯' : '☕';
}

/** 极简 10 格文本进度条（用于胜率等比例直观呈现，零图片开销）。 */
export function tgProgressBar(pct: number, width = 10): string {
  const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const filled = Math.round((clamped / 100) * width);
  return '▰'.repeat(filled) + '▱'.repeat(Math.max(0, width - filled));
}

/** 精简机器人按钮短名（如 `纯量化对照 · 进取` → `纯量化对照`），确保手机单排切换按钮不挤压截断。 */
export function tgShortBotName(name: string, maxChars = 7): string {
  const primary = name.split(/[·|｜/—-]/)[0]?.trim() || name.trim();
  if (primary.length <= maxChars) return primary;
  return `${primary.slice(0, Math.max(2, maxChars - 1))}…`;
}

/** 账户资金属性徽章（用于分组标题）。 */
export function tgAccountBadge(dryRun: boolean | null | undefined): string {
  return dryRun === false ? '💼 实盘' : '🧪 模拟';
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

/** 带符号金额格式化（统一 `$` 口径，自动消除 `-0.00` 伪负号，零值显示 `$0.00`）。 */
export function fmtTgSignedUsd(v: number, digits = 2): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  if (safe === 0) return `$${(0).toFixed(digits)}`;
  const sign = safe > 0 ? '+' : '-';
  return `${sign}$${Math.abs(safe).toFixed(digits)}`;
}

/** 无符号金额格式化（`$63.71`）。 */
export function fmtTgUsd(v: number, digits = 2): string {
  const safe = !Number.isFinite(v) || Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  return `$${safe.toFixed(digits)}`;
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
 * 面向手机阅读的价格格式化（与网页 `fmtPriceUsd` 一致省略小数末尾 `0`）：
 * 绝不出现 JS 浮点长尾（如 `65.96467644846301`）、多余尾零（如 `0.00390000`）或常见币科学计数法（如 `1.2e-5`）。
 */
export function fmtTgPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1000) return trimTrailingDecimals(v.toFixed(2), 0);
  if (v >= 100) return trimTrailingDecimals(v.toFixed(3), 0);
  if (v >= 1) return trimTrailingDecimals(v.toFixed(4), 0);
  if (v >= 0.01) return trimTrailingDecimals(v.toFixed(5), 0);
  if (v >= 1e-7) return trimTrailingDecimals(v.toFixed(8), 0);
  if (v >= 1e-11) {
    return trimTrailingDecimals(v.toFixed(Math.min(12, Math.floor(-Math.log10(v)) + 4)), 0);
  }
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
  private readonly queue: Array<{
    text: string;
    richMessage?: TelegramInputRichMessage;
    caption?: string;
    svg?: string;
    critical: boolean;
    replyMarkup?: TelegramReplyMarkup;
  }> = [];
  private draining = false;
  private readonly recentAlerts = new Map<string, number>();
  private lastRichFallbackWarnAt = 0;
  private readonly fetchImpl: TelegramFetchLike;
  private readonly retryDelaysMs: readonly number[];
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly configListeners = new Set<() => void>();

  constructor(
    private readonly vault: Vault,
    options?: {
      fetchImpl?: TelegramFetchLike;
      retryDelaysMs?: readonly number[];
      sleepImpl?: (ms: number) => Promise<void>;
    },
  ) {
    this.fetchImpl =
      options?.fetchImpl ??
      ((url, init) =>
        fetchGuarded(url, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body as RequestInit['body'],
          signal: init?.signal,
        }));
    this.retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleepImpl = options?.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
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
        liveOnly: Boolean(parsed.liveOnly),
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
      liveOnly: stored.liveOnly,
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
      liveOnly: input.liveOnly !== undefined ? Boolean(input.liveOnly) : prev.liveOnly,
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

  /** 读取当前是否开启「仅推送实盘机器人」（静默模拟盘主动通知）。 */
  isLiveOnly(): boolean {
    return this.readStored().liveOnly;
  }

  /** 原地切换「仅推送实盘机器人」开关（不改动 Token 与其他配置，即时生效）。 */
  setLiveOnly(liveOnly: boolean): boolean {
    const prev = this.readStored();
    const normalized = Boolean(liveOnly);
    this.writeStored({ ...prev, liveOnly: normalized });
    return normalized;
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
  ): Promise<{ ok: boolean; status: number; result?: T; error?: string; retryAfterSec?: number; latencyMs: number }> {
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
      let parsed: { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null =
        null;
      try {
        parsed = body
          ? (JSON.parse(body) as {
              ok?: boolean;
              result?: T;
              description?: string;
              parameters?: { retry_after?: number };
            })
          : null;
      } catch {
        parsed = null;
      }
      if (!res.ok || parsed?.ok === false) {
        const detail = parsed?.description
          ? `HTTP ${res.status} · ${parsed.description}`
          : body.trim()
            ? `HTTP ${res.status} · ${body.trim().slice(0, 140)}`
            : `HTTP ${res.status}`;
        const retryAfterSec = parsed?.parameters?.retry_after;
        return {
          ok: false,
          status: res.status,
          error: detail,
          ...(typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) ? { retryAfterSec } : {}),
          latencyMs,
        };
      }
      return { ok: true, status: res.status, result: parsed?.result, latencyMs };
    } catch (error) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      return { ok: false, status: 0, error: formatTelegramFetchError(error), latencyMs };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 通用 Telegram Bot API multipart 上传调用（用于 `sendPhoto` / `editMessageMedia`，同样走受控 `fetchGuarded`）。 */
  async callBotApiMultipart<T = unknown>(
    token: string,
    method: string,
    fields: Record<string, string>,
    file: { fieldName: string; filename: string; contentType: string; data: Buffer },
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; result?: T; error?: string; retryAfterSec?: number; latencyMs: number }> {
    const startedAt = Date.now();
    const timeoutMs = options?.timeoutMs ?? Math.max(REQUEST_TIMEOUT_MS, 15_000);
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${TELEGRAM_API_BASE}/bot${encodeURIComponent(token)}/${method}`;
      const built = buildTelegramMultipartBody(fields, file);
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': built.contentType },
        body: built.body,
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const body = await res.text().catch(() => '');
      let parsed: { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null =
        null;
      try {
        parsed = body
          ? (JSON.parse(body) as {
              ok?: boolean;
              result?: T;
              description?: string;
              parameters?: { retry_after?: number };
            })
          : null;
      } catch {
        parsed = null;
      }
      if (!res.ok || parsed?.ok === false) {
        const detail = parsed?.description
          ? `HTTP ${res.status} · ${parsed.description}`
          : body.trim()
            ? `HTTP ${res.status} · ${body.trim().slice(0, 140)}`
            : `HTTP ${res.status}`;
        const retryAfterSec = parsed?.parameters?.retry_after;
        return {
          ok: false,
          status: res.status,
          error: detail,
          ...(typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) ? { retryAfterSec } : {}),
          latencyMs,
        };
      }
      return { ok: true, status: res.status, result: parsed?.result, latencyMs };
    } catch (error) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      return { ok: false, status: 0, error: formatTelegramFetchError(error), latencyMs };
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

  /** Telegram Bot API 单条消息硬上限 4096 字符（图片 caption 上限 1024 字符）；超限时安全退回纯文本截断。 */
  private normalizePayloadForTelegram(
    htmlText: string,
    limit = 4096,
  ): { text: string; parseMode: 'HTML' | null } {
    if (htmlText.length <= limit) {
      return { text: htmlText, parseMode: 'HTML' };
    }
    const plain = htmlText
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const maxLen = Math.max(64, limit - 96);
    const truncated = plain.length > maxLen ? `${plain.slice(0, maxLen)}\n…（内容过长已自动截断）` : plain;
    return { text: truncated, parseMode: null };
  }

  private warnRichFallback(action: string, error?: string): void {
    const nowMs = Date.now();
    if (nowMs - this.lastRichFallbackWarnAt < RICH_FALLBACK_WARN_COOLDOWN_MS) return;
    this.lastRichFallbackWarnAt = nowMs;
    log.warn(`Telegram ${action} 降级为经典 HTML 发送：${error ?? '未知错误'}`);
  }

  private async deliverRaw(
    token: string,
    chatId: string,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
    richMessage?: TelegramInputRichMessage,
  ): Promise<{ ok: boolean; status: number; error?: string; retryAfterSec?: number; latencyMs: number }> {
    let activeMarkup = replyMarkup;

    if (richMessage && isWithinTelegramRichLimits(richMessage)) {
      const richRes = await this.callBotApi(token, 'sendRichMessage', {
        chat_id: chatId,
        rich_message: richMessage,
        ...(activeMarkup ? { reply_markup: activeMarkup } : {}),
      });
      if (richRes.ok) {
        return { ok: true, status: richRes.status, latencyMs: richRes.latencyMs };
      }
      if (richRes.status === 400 && isTelegramStyleError(richRes.error) && hasStyledInlineButtons(activeMarkup)) {
        activeMarkup = stripInlineButtonStyles(activeMarkup);
        const retryRich = await this.callBotApi(token, 'sendRichMessage', {
          chat_id: chatId,
          rich_message: richMessage,
          ...(activeMarkup ? { reply_markup: activeMarkup } : {}),
        });
        if (retryRich.ok) {
          return { ok: true, status: retryRich.status, latencyMs: retryRich.latencyMs };
        }
        if (retryRich.status !== 400 && retryRich.status !== 404) {
          return {
            ok: false,
            status: retryRich.status,
            ...(retryRich.error ? { error: retryRich.error } : {}),
            ...(retryRich.retryAfterSec !== undefined ? { retryAfterSec: retryRich.retryAfterSec } : {}),
            latencyMs: retryRich.latencyMs,
          };
        }
        this.warnRichFallback('sendRichMessage', retryRich.error);
      } else if (richRes.status === 400 || richRes.status === 404) {
        this.warnRichFallback('sendRichMessage', richRes.error);
      } else {
        return {
          ok: false,
          status: richRes.status,
          ...(richRes.error ? { error: richRes.error } : {}),
          ...(richRes.retryAfterSec !== undefined ? { retryAfterSec: richRes.retryAfterSec } : {}),
          latencyMs: richRes.latencyMs,
        };
      }
    }

    const payload = this.normalizePayloadForTelegram(htmlText, 4096);
    const res = await this.callBotApi(token, 'sendMessage', {
      chat_id: chatId,
      text: payload.text,
      ...(payload.parseMode ? { parse_mode: payload.parseMode } : {}),
      disable_web_page_preview: true,
      ...(activeMarkup ? { reply_markup: activeMarkup } : {}),
    });
    if (!res.ok && res.status === 400 && isTelegramStyleError(res.error) && hasStyledInlineButtons(activeMarkup)) {
      const stripped = stripInlineButtonStyles(activeMarkup);
      const retry = await this.callBotApi(token, 'sendMessage', {
        chat_id: chatId,
        text: payload.text,
        ...(payload.parseMode ? { parse_mode: payload.parseMode } : {}),
        disable_web_page_preview: true,
        ...(stripped ? { reply_markup: stripped } : {}),
      });
      return {
        ok: retry.ok,
        status: retry.status,
        ...(retry.error ? { error: retry.error } : {}),
        ...(retry.retryAfterSec !== undefined ? { retryAfterSec: retry.retryAfterSec } : {}),
        latencyMs: retry.latencyMs,
      };
    }
    return {
      ok: res.ok,
      status: res.status,
      ...(res.error ? { error: res.error } : {}),
      ...(res.retryAfterSec !== undefined ? { retryAfterSec: res.retryAfterSec } : {}),
      latencyMs: res.latencyMs,
    };
  }

  private async deliverPhotoRaw(
    token: string,
    chatId: string,
    photo: Buffer,
    captionHtml: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<{ ok: boolean; status: number; error?: string; retryAfterSec?: number; latencyMs: number }> {
    const cap = this.normalizePayloadForTelegram(captionHtml, 1024);
    const sendOnce = (markup?: TelegramReplyMarkup) => {
      const fields: Record<string, string> = {
        chat_id: chatId,
        caption: cap.text,
      };
      if (cap.parseMode) fields.parse_mode = cap.parseMode;
      if (markup) fields.reply_markup = JSON.stringify(markup);
      return this.callBotApiMultipart(
        token,
        'sendPhoto',
        fields,
        { fieldName: 'photo', filename: 'card.png', contentType: 'image/png', data: photo },
      );
    };
    const res = await sendOnce(replyMarkup);
    if (!res.ok && res.status === 400 && isTelegramStyleError(res.error) && hasStyledInlineButtons(replyMarkup)) {
      const retry = await sendOnce(stripInlineButtonStyles(replyMarkup));
      return {
        ok: retry.ok,
        status: retry.status,
        ...(retry.error ? { error: retry.error } : {}),
        ...(retry.retryAfterSec !== undefined ? { retryAfterSec: retry.retryAfterSec } : {}),
        latencyMs: retry.latencyMs,
      };
    }
    return {
      ok: res.ok,
      status: res.status,
      ...(res.error ? { error: res.error } : {}),
      ...(res.retryAfterSec !== undefined ? { retryAfterSec: res.retryAfterSec } : {}),
      latencyMs: res.latencyMs,
    };
  }

  /** 向 Telegram 聊天顶栏发送实时状态反馈（`typing` 显示「正在输入…」，`upload_photo` 显示「正在发送图片…」）。 */
  async sendChatAction(
    token: string,
    chatId: string,
    action: 'typing' | 'upload_photo' | 'upload_document' | 'find_location' = 'typing',
  ): Promise<boolean> {
    const res = await this.callBotApi(
      token,
      'sendChatAction',
      { chat_id: chatId, action },
      { timeoutMs: 3_000 },
    );
    return res.ok;
  }

  /** 立即发送一条带可选键盘/行内按钮的交互回复消息（优先原生 `sendRichMessage`，400/404 自动无损退回经典 HTML）。 */
  async sendInteractiveMessage(
    token: string,
    chatId: string,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
    richMessage?: TelegramInputRichMessage,
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await this.deliverRaw(token, chatId, htmlText, replyMarkup, richMessage);
    if (res.ok) {
      this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
    }
    return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
  }

  /** 发送深色金融卡片 PNG 图片 + 精简摘要；若无图或上传失败，无缝回退为原生富卡片/文字版，绝不丢失回复。 */
  async sendInteractivePhoto(
    token: string,
    chatId: string,
    photo: Buffer | null,
    captionHtml: string,
    fallbackHtml: string,
    replyMarkup?: TelegramReplyMarkup,
    fallbackRich?: TelegramInputRichMessage,
  ): Promise<{ ok: boolean; error?: string }> {
    if (photo && photo.length > 0) {
      const res = await this.deliverPhotoRaw(token, chatId, photo, captionHtml, replyMarkup);
      if (res.ok) {
        this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
        return { ok: true };
      }
      log.warn(`Telegram 图片卡片发送失败，自动降级为文字版：${res.error}`);
    }
    return this.sendInteractiveMessage(token, chatId, fallbackHtml, replyMarkup, fallbackRich);
  }

  /**
   * 原地刷新已有图片卡片（`editMessageMedia`）：点刷新或切换标签页时直接原地换新图，零刷屏！
   * 若 Telegram 返回 `message is not modified` 视为成功；其他失败交由调用方回退发送新卡片。
   */
  async editInteractivePhoto(
    token: string,
    chatId: string,
    messageId: number,
    photo: Buffer,
    captionHtml: string,
    replyMarkup?: { inline_keyboard: TelegramInlineButton[][] },
  ): Promise<{ ok: boolean; notModified?: boolean; error?: string }> {
    const cap = this.normalizePayloadForTelegram(captionHtml, 1024);
    const mediaObj: Record<string, unknown> = {
      type: 'photo',
      media: 'attach://card',
      caption: cap.text,
    };
    if (cap.parseMode) mediaObj.parse_mode = cap.parseMode;
    const sendOnce = (markup?: { inline_keyboard: TelegramInlineButton[][] }) => {
      const fields: Record<string, string> = {
        chat_id: chatId,
        message_id: String(messageId),
        media: JSON.stringify(mediaObj),
      };
      if (markup) fields.reply_markup = JSON.stringify(markup);
      return this.callBotApiMultipart(
        token,
        'editMessageMedia',
        fields,
        { fieldName: 'card', filename: 'card.png', contentType: 'image/png', data: photo },
      );
    };
    let res = await sendOnce(replyMarkup);
    if (!res.ok && res.status === 400 && isTelegramStyleError(res.error) && hasStyledInlineButtons(replyMarkup)) {
      res = await sendOnce(stripInlineButtonStyles(replyMarkup));
    }
    if (res.ok) {
      this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
      return { ok: true };
    }
    if (isTelegramNotModifiedError(res.error)) {
      return { ok: true, notModified: true };
    }
    return { ok: false, ...(res.error ? { error: res.error } : {}) };
  }

  /**
   * 原地刷新已有交互卡片（仅支持 InlineKeyboardMarkup，避免点击刷新/切换时刷屏）。
   * 优先使用 Bot API 10.1+ `rich_message` 原地编辑（支持文本↔富消息互转）；
   * 若返回 `message is not modified` 视为成功；400/404 自动降级经典 HTML 编辑；原消息不可编辑交由调用方补发新卡片。
   */
  async editInteractiveMessage(
    token: string,
    chatId: string,
    messageId: number,
    htmlText: string,
    replyMarkup?: { inline_keyboard: TelegramInlineButton[][] },
    richMessage?: TelegramInputRichMessage,
  ): Promise<{ ok: boolean; notModified?: boolean; error?: string }> {
    let activeMarkup = replyMarkup;

    if (richMessage && isWithinTelegramRichLimits(richMessage)) {
      const richRes = await this.callBotApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        rich_message: richMessage,
        ...(activeMarkup ? { reply_markup: activeMarkup } : {}),
      });
      if (richRes.ok) {
        this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
        return { ok: true };
      }
      if (isTelegramNotModifiedError(richRes.error)) {
        return { ok: true, notModified: true };
      }
      if (isTelegramUneditableError(richRes.error)) {
        return { ok: false, ...(richRes.error ? { error: richRes.error } : {}) };
      }
      if (richRes.status === 400 && isTelegramStyleError(richRes.error) && hasStyledInlineButtons(activeMarkup)) {
        activeMarkup = stripInlineButtonStyles(activeMarkup);
        const retryRich = await this.callBotApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          rich_message: richMessage,
          ...(activeMarkup ? { reply_markup: activeMarkup } : {}),
        });
        if (retryRich.ok) {
          this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
          return { ok: true };
        }
        if (isTelegramNotModifiedError(retryRich.error)) {
          return { ok: true, notModified: true };
        }
        if (isTelegramUneditableError(retryRich.error) || (retryRich.status !== 400 && retryRich.status !== 404)) {
          return { ok: false, ...(retryRich.error ? { error: retryRich.error } : {}) };
        }
        this.warnRichFallback('editMessageText(rich)', retryRich.error);
      } else if (richRes.status === 400 || richRes.status === 404) {
        this.warnRichFallback('editMessageText(rich)', richRes.error);
      } else {
        return { ok: false, ...(richRes.error ? { error: richRes.error } : {}) };
      }
    }

    const payload = this.normalizePayloadForTelegram(htmlText, 4096);
    let res = await this.callBotApi(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: payload.text,
      ...(payload.parseMode ? { parse_mode: payload.parseMode } : {}),
      disable_web_page_preview: true,
      ...(activeMarkup ? { reply_markup: activeMarkup } : {}),
    });
    if (!res.ok && res.status === 400 && isTelegramStyleError(res.error) && hasStyledInlineButtons(activeMarkup)) {
      const stripped = stripInlineButtonStyles(activeMarkup);
      res = await this.callBotApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: payload.text,
        ...(payload.parseMode ? { parse_mode: payload.parseMode } : {}),
        disable_web_page_preview: true,
        ...(stripped ? { reply_markup: stripped } : {}),
      });
    }
    if (res.ok) {
      this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
      return { ok: true };
    }
    if (isTelegramNotModifiedError(res.error)) {
      return { ok: true, notModified: true };
    }
    return { ok: false, ...(res.error ? { error: res.error } : {}) };
  }

  /**
   * 机器人级按需推送准入闸门：
   *   - 传入有效 `traderId` 时，严格要求该机器人在库内 `telegramEnabled === true` 才放行；
   *   - 仅当未传 `traderId` 时按 `traderName` 查找（若库内存在同名机器人则校验其开关；库为空时兼容孤立单测）。
   */
  private isTraderOptedInForPush(traderId?: number, traderName?: string): boolean {
    if (typeof traderId === 'number' && Number.isInteger(traderId) && traderId > 0) {
      return traderStore.get(traderId)?.telegramEnabled === true;
    }
    const all = traderStore.list();
    if (all.length === 0) return true;
    if (traderName) {
      const matched = all.find((t) => t.name === traderName);
      if (matched) return matched.telegramEnabled === true;
    }
    return all.some((t) => t.telegramEnabled === true);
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
    const allBots = traderStore.list();
    const enabledBots = allBots.filter((t) => t.telegramEnabled === true);
    const scopeLabel =
      enabledBots.length > 0
        ? `按机器人开关按需响应（已开启 ${enabledBots.length}/${allBots.length} 台）`
        : `按机器人开关按需响应（当前 0/${allBots.length} 台开启，请在网页列表或详情页打开）`;
    const text = [
      `<b>✈️ AutoQuant 已连接</b>  ·  ${escapeTelegramHtml(nowText)}`,
      `实时推送、原生富卡片与快捷菜单已就绪`,
      tgCard([
        `⚡ 状态  实时推送与交互指令已就绪`,
        `🔔 订阅  ${escapeTelegramHtml(scopeLabel)}`,
        `📌 提示  下拉通知直显关键数据，点进可看完整表格`,
      ]),
    ].join('\n');

    const theme = getTelegramRichTheme();
    const richMessage = buildRichMessage([
      richHeading('✈️ AutoQuant 已连接'),
      richParagraph(`实时推送与交互指令已就绪 · ${nowText}`),
      theme === 'bar'
        ? richButtonRow([
            { text: '已连接', style: 'success', callback_data: TELEGRAM_NOOP_CALLBACK },
            {
              text: `🔔 已开 ${enabledBots.length}/${allBots.length}`,
              style: enabledBots.length > 0 ? 'success' : 'primary',
              callback_data: TELEGRAM_NOOP_CALLBACK,
            },
            { text: telegramRichThemeLabel(theme), style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          ])
        : null,
      richKvTable([
        ['推送摘要', rtBold('锁屏 / 下拉直显核心数字')],
        [
          '订阅模式',
          theme === 'pills'
            ? rtPill(`🔔 已开 ${enabledBots.length}/${allBots.length} 台`, enabledBots.length > 0 ? 'success' : 'primary')
            : rtBold(scopeLabel),
        ],
        [
          '当前样式',
          theme === 'pills'
            ? rtPill(telegramRichThemeLabel(theme), 'primary')
            : rtBold(telegramRichThemeLabel(theme)),
        ],
        ['安全保护', '启停需 60 秒二次确认'],
      ]),
      richFooter('底部键盘已同步 · 发 /notify 管理机器人订阅 · /theme 切样式'),
    ]);

    const res = await this.deliverRaw(token, chatId, text, TELEGRAM_MAIN_KEYBOARD, richMessage);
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
    media?: { svg?: string; caption?: string; richMessage?: TelegramInputRichMessage },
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
    this.queue.push({
      text,
      critical,
      ...(replyMarkup ? { replyMarkup } : {}),
      ...(media?.svg ? { svg: media.svg } : {}),
      ...(media?.caption ? { caption: media.caption } : {}),
      ...(media?.richMessage ? { richMessage: media.richMessage } : {}),
    });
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
        let res: { ok: boolean; status: number; error?: string; retryAfterSec?: number; latencyMs: number };
        const photo = item.svg ? await renderSvgToPngAsync(item.svg) : null;
        if (photo && photo.length > 0) {
          res = await this.deliverPhotoRaw(token, stored.chatId, photo, item.caption ?? item.text, item.replyMarkup);
          if (!res.ok) {
            log.warn(`Telegram 图片推送失败，回退文字推送：${res.error}`);
            res = await this.deliverRaw(token, stored.chatId, item.text, item.replyMarkup, item.richMessage);
          }
        } else {
          res = await this.deliverRaw(token, stored.chatId, item.text, item.replyMarkup, item.richMessage);
        }
        let retriesDone = 0;
        while (
          !res.ok &&
          retriesDone < this.retryDelaysMs.length &&
          isTransientTelegramDeliveryError(res.status)
        ) {
          const waitMs = computeTelegramRetryDelayMs(this.retryDelaysMs[retriesDone]!, res.retryAfterSec);
          if (waitMs > 0) {
            await this.sleepImpl(waitMs);
          }
          const freshStored = this.readStored();
          if (!freshStored.enabled || !freshStored.chatId || !freshStored.botTokenEnc) {
            break;
          }
          const freshToken = this.vault.decryptOptional(freshStored.botTokenEnc);
          if (!freshToken) {
            break;
          }
          retriesDone += 1;
          res = await this.deliverRaw(
            freshToken,
            freshStored.chatId,
            item.text,
            item.replyMarkup,
            item.richMessage,
          );
          if (res.ok) {
            log.info(`Telegram 推送瞬态故障重试成功（第 ${retriesDone} 次重试，耗时 ${res.latencyMs}ms）`);
          }
        }
        if (res.ok) {
          this.patchStoredMeta({ lastSentAt: new Date().toISOString(), lastError: null });
        } else {
          const retryNote = retriesDone > 0 ? `（已重试 ${retriesDone} 次）` : '';
          log.warn(`Telegram 推送失败${retryNote}：${res.error}`);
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

  /** 1. 开仓成交通知（毫秒级清爽动态文字卡，直接展示占用保证金，一眼看清本金投入/止损/盈亏比） */
  notifyPositionOpen(params: {
    traderId?: number;
    traderName: string;
    dryRun: boolean;
    symbol: string;
    side: 'long' | 'short';
    leverage: number;
    entryPrice: number;
    notionalUsd: number;
    marginUsed?: number;
    stopLoss: number | null;
    takeProfit: number | null;
    equity: number;
    playbook?: AiNativePlaybookTag | string | null;
  }): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.fills) return false;
    if (!this.isTraderOptedInForPush(params.traderId, params.traderName)) return false;
    const nowMs = Date.now();
    const shortSym = tgShortSymbol(params.symbol);
    const sym = escapeTelegramHtml(shortSym);
    const isLong = params.side === 'long';
    const sideHead = isLong ? '📈 开多' : '📉 开空';
    const acctIcon = params.dryRun === false ? '⚡' : '🧪';
    const hasValidSl =
      typeof params.stopLoss === 'number' && Number.isFinite(params.stopLoss) && params.stopLoss > 0;
    const hasValidTp =
      typeof params.takeProfit === 'number' &&
      Number.isFinite(params.takeProfit) &&
      params.takeProfit > 0;
    const slPct =
      hasValidSl && params.entryPrice > 0
        ? (Math.abs(params.entryPrice - params.stopLoss!) / params.entryPrice) * 100
        : null;
    const tpPct =
      hasValidTp && params.entryPrice > 0
        ? (Math.abs(params.takeProfit! - params.entryPrice) / params.entryPrice) * 100
        : null;
    const rr =
      slPct !== null && slPct > 0.001 && tpPct !== null && tpPct > 0
        ? tpPct / slPct
        : null;

    const entryText = fmtTgPrice(params.entryPrice);
    const slText = hasValidSl ? fmtTgPrice(params.stopLoss!) : '未设';
    const tpText = hasValidTp ? fmtTgPrice(params.takeProfit!) : TG_NO_FIXED_TP_LABEL;
    const rrTag = rr !== null ? ` · ${rr >= 2.5 ? '✨ ' : ''}${rr.toFixed(1)}R` : '';

    const slLine = hasValidSl
      ? `🛡️ 止损  ${slText}${slPct !== null ? `  (-${slPct.toFixed(1)}%)` : ''}`
      : `🚨 止损  <b>未设止损</b>`;
    const tpLine = hasValidTp
      ? `🎯 止盈  ${tpText}${tpPct !== null ? `  (+${tpPct.toFixed(1)}%${rrTag})` : ''}`
      : `🎯 止盈  ${TG_NO_FIXED_TP_LABEL}`;
    const playbookLabel = tgPlaybookLabel(params.playbook);
    const playbookLine = playbookLabel ? `🏷️ 剧本  ${escapeTelegramHtml(playbookLabel)}` : '';

    const marginUsed =
      typeof params.marginUsed === 'number' && Number.isFinite(params.marginUsed) && params.marginUsed > 0
        ? params.marginUsed
        : params.notionalUsd / Math.max(1, params.leverage);

    const timeText = fmtTgShortTime(nowMs);
    const tpPullShort = hasValidTp
      ? `${tpText}${rr !== null ? ` (${rr.toFixed(1)}R)` : ''}`
      : '追踪';
    const slPullShort = hasValidSl ? slText : '未设!';
    const pullSummary = `${acctIcon} ${params.traderName}(${tgAccountTag(params.dryRun)}) · 价 ${entryText} · 损 ${slPullShort} · 盈 ${tpPullShort} · 权 ${fmtTgUsd(params.equity)}`;

    const text = [
      `<b>${sideHead} ${sym} ${params.leverage}x</b> · 保证金 <b>${fmtTgUsd(marginUsed)}</b>`,
      escapeTelegramHtml(pullSummary),
      tgCard([
        `📍 开仓  <b>${entryText}</b>`,
        slLine,
        tpLine,
        playbookLine,
        `💰 权益  <b>${fmtTgUsd(params.equity)}</b> · ${escapeTelegramHtml(timeText)}`,
      ]),
    ].join('\n');

    const theme = getTelegramRichTheme();
    const dirStyle: TelegramButtonStyle = isLong ? 'success' : 'danger';
    const dirPillText = `${isLong ? '▲ 做多' : '▼ 做空'} ${params.leverage}x`;
    const richMessage = buildRichMessage([
      richHeading(`${sideHead} ${shortSym} ${params.leverage}x · 保证金 ${fmtTgUsd(marginUsed)}`),
      richParagraph(pullSummary),
      theme === 'bar'
        ? richButtonRow([
            { text: dirPillText, style: dirStyle, callback_data: TELEGRAM_NOOP_CALLBACK },
            { text: `保证金 ${fmtTgUsd(marginUsed)}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
            {
              text: tgAccountTag(params.dryRun),
              ...(params.dryRun === false ? { style: 'danger' as const } : {}),
              callback_data: TELEGRAM_NOOP_CALLBACK,
            },
          ])
        : null,
      richKvTable([
        theme === 'pills' ? ['方向 / 保证金', [rtPill(dirPillText, dirStyle), ` · ${fmtTgUsd(marginUsed)}`]] : null,
        ['开仓价', rtBold(entryText)],
        [
          '止损保护',
          hasValidSl
            ? `${slText}${slPct !== null ? ` (-${slPct.toFixed(1)}%)` : ''}`
            : theme === 'pills'
              ? rtPill('🚨 未设止损', 'danger')
              : rtBold('🚨 未设止损'),
        ],
        [
          '止盈目标',
          hasValidTp
            ? `${tpText}${tpPct !== null ? ` (+${tpPct.toFixed(1)}%${rrTag})` : ''}`
            : theme === 'pills'
              ? rtPill(TG_NO_FIXED_TP_LABEL, 'primary')
              : TG_NO_FIXED_TP_LABEL,
        ],
        playbookLabel ? ['策略剧本', playbookLabel] : null,
        ['账户权益', rtBold(fmtTgUsd(params.equity))],
      ]),
      richFooter(`${timeText} · 保证金口径`),
    ]);

    const posCb = params.traderId ? `focus:pos:${params.traderId}` : 'nav:positions';
    const ovCb = params.traderId ? `focus:ov:${params.traderId}` : 'nav:overview';

    return this.enqueue(
      text,
      false,
      nowMs,
      {
        inline_keyboard: [
          [
            { text: '📈 看持仓', callback_data: posCb, style: 'primary' },
            { text: '📊 看总览', callback_data: ovCb },
          ],
        ],
      },
      { richMessage },
    );
  }

  /** 2. 平仓成交通知（单焦点深色战报海报 + 动态语义 2 行锁屏摘要，无图自动无损退文字） */
  notifyTradeClosed(params: {
    traderId?: number;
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
    playbook?: AiNativePlaybookTag | string | null;
  }): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.fills) return false;
    if (!this.isTraderOptedInForPush(params.traderId, params.traderName)) return false;
    const nowMs = Date.now();
    const shortSym = tgShortSymbol(params.symbol);
    const sym = escapeTelegramHtml(shortSym);
    const isLong = params.side === 'long';
    const dirTag = tgDirLabel(isLong);
    const outcome = tgCloseOutcomeMeta(params.closeReason, params.netPnl);
    const baseReasonLabel = closeReasonLabel(params.closeReason, params.netPnl);
    const playbookLabel = tgPlaybookLabel(params.playbook);
    const reasonLabel = playbookLabel ? `${baseReasonLabel} · ${playbookLabel}` : baseReasonLabel;
    const acctIcon = params.dryRun === false ? '⚡' : '🧪';
    const holdText = fmtTgHoldMinutes(params.holdMinutes);
    const playbookSuffix = playbookLabel ? ` · ${escapeTelegramHtml(playbookLabel)}` : '';
    const eqSummary =
      params.equity !== undefined && Number.isFinite(params.equity)
        ? ` · 权益 ${fmtTgUsd(params.equity)}`
        : '';

    const svg = buildTradeClosedCardSvg({
      traderName: params.traderName,
      isLive: params.dryRun === false,
      symbolShort: shortSym,
      isLong,
      leverage: params.leverage,
      netPnl: params.netPnl,
      fee: params.fee,
      reasonLabel,
      holdText,
      equity: params.equity,
      timeText: fmtTgShortTime(nowMs),
    });

    const eqPull =
      params.equity !== undefined && Number.isFinite(params.equity)
        ? ` · 权 ${fmtTgUsd(params.equity)}`
        : '';
    const caption = [
      `${outcome.emoji} <b>${escapeTelegramHtml(outcome.label)} ${fmtTgSignedUsd(params.netPnl)}</b> · ${sym} ${dirTag} ${params.leverage}x`,
      `${acctIcon} ${escapeTelegramHtml(params.traderName)}(${tgAccountTag(params.dryRun)})${playbookSuffix} · 持 ${holdText} · 费 ${fmtTgUsd(params.fee)}${eqPull}`,
    ].join('\n');

    const eqLine =
      params.equity !== undefined && Number.isFinite(params.equity)
        ? `💰 权益  <b>${fmtTgUsd(params.equity)}</b>`
        : '';

    const timeText = fmtTgShortTime(nowMs);
    const fallbackText = [
      `${outcome.emoji} <b>${escapeTelegramHtml(outcome.label)} ${fmtTgSignedUsd(params.netPnl)}</b> · ${sym} ${dirTag} ${params.leverage}x`,
      `${acctIcon} ${escapeTelegramHtml(params.traderName)}(${tgAccountTag(params.dryRun)}) · 持 ${holdText} · 费 ${fmtTgUsd(params.fee)}${eqSummary}`,
      tgCard([
        `📌 原因  ${escapeTelegramHtml(reasonLabel)}`,
        `⏱️ 时长  ${holdText} · 费用 ${fmtTgUsd(params.fee)} · ${escapeTelegramHtml(timeText)}`,
        eqLine,
      ]),
    ].join('\n');

    const tradesCb = params.traderId ? `focus:trades:${params.traderId}` : 'nav:trades';
    const ovCb = params.traderId ? `focus:ov:${params.traderId}` : 'nav:overview';

    return this.enqueue(
      fallbackText,
      false,
      nowMs,
      {
        inline_keyboard: [
          [
            { text: '📋 看成交', callback_data: tradesCb, style: 'primary' },
            { text: '📊 看总览', callback_data: ovCb },
          ],
        ],
      },
      { svg, caption },
    );
  }

  /**
   * 2.5 AutoQuant V4.5 组合调仓汇总卡（1 张纯文字/富卡片汇总，零 PNG 渲染、消除 10 腿通知风暴）。
   * 遵循与 `notifyPositionOpen` / `notifyTradeClosed` 一致的开关、`liveOnly`、免打扰与队列限流策略。
   */
  notifyV4RebalanceSummary(
    input: V4RebalanceSummaryNotifyInput,
    nowMs: number = Date.now(),
  ): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.fills) return false;
    if (!this.isTraderOptedInForPush(input.traderId, input.traderName)) return false;
    const { text, richMessage } = formatV4RebalanceSummary(input, nowMs, getTelegramRichTheme());
    return this.enqueue(
      text,
      false,
      nowMs,
      {
        inline_keyboard: [
          [
            { text: '📈 看持仓', callback_data: `focus:pos:${input.traderId}`, style: 'primary' },
            { text: '📊 看总览', callback_data: `focus:ov:${input.traderId}` },
          ],
        ],
      },
      { richMessage },
    );
  }

  /**
   * 2.6 动量狙击（Solo Commander V2）整点播报 / 持仓里程碑 / 限价单动态推送（严格受该机器人 TG 开关控制）。
   */
  notifySniperUpdate(
    input: {
      traderId: number;
      traderName: string;
      dryRun: boolean;
      trigger: 'radar_hit' | 'position_event' | 'hourly_heartbeat' | 'startup_check' | 'manual_trigger';
      profileLabel: string;
      cooldownActive: boolean;
      equityUsd: number;
      openCount: number;
      pendingCount: number;
      heatPct: number;
      maxHeatPct: number;
      btcPrice: number | null;
      btcChg1hPct: number | null;
      reportText: string;
    },
    nowMs: number = Date.now(),
  ): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.fills) return false;
    if (!this.isTraderOptedInForPush(input.traderId, input.traderName)) return false;

    const timeText = fmtTgShortTime(nowMs);
    const triggerHead: Record<typeof input.trigger, { emoji: string; label: string }> = {
      hourly_heartbeat: { emoji: '🕐', label: '整点播报' },
      position_event: { emoji: '⚡', label: '持仓动态' },
      radar_hit: { emoji: '🎯', label: '雷达狙击' },
      startup_check: { emoji: '🚀', label: '启动自检' },
      manual_trigger: { emoji: '🔎', label: '即时巡检' },
    };
    const meta = triggerHead[input.trigger];
    const cleanReport = input.reportText.trim().slice(0, 900);
    const btcPart =
      input.btcPrice && input.btcPrice > 0
        ? `BTC ${fmtTgPrice(input.btcPrice)}${input.btcChg1hPct !== null ? ` (${fmtTgSignedPct(input.btcChg1hPct, 2)})` : ''}`
        : null;
    const statusLine = `${tgAccountTag(input.dryRun)} · ${input.profileLabel}${input.cooldownActive ? ' · 冷却档' : ''} · 权益 ${fmtTgUsd(input.equityUsd)} · ${input.openCount}仓/${input.pendingCount}挂 · 热力 ${input.heatPct.toFixed(1)}%/${input.maxHeatPct}%`;

    const text = [
      `<b>${meta.emoji} ${escapeTelegramHtml(input.traderName)} · ${meta.label}</b>`,
      escapeTelegramHtml(statusLine),
      tgCard([
        escapeTelegramHtml(cleanReport),
        btcPart ? `🧭 ${escapeTelegramHtml(btcPart)} · ${escapeTelegramHtml(timeText)}` : `⏱️ ${escapeTelegramHtml(timeText)}`,
      ]),
    ].join('\n');

    const theme = getTelegramRichTheme();
    const richMessage = buildRichMessage([
      richHeading(`${meta.emoji} ${input.traderName} · ${meta.label}`),
      richParagraph(statusLine),
      richKvTable([
        ['账户权益', rtBold(fmtTgUsd(input.equityUsd))],
        [
          '仓位 / 热力',
          `${input.openCount} 仓 · ${input.pendingCount} 挂单 · 热力 ${input.heatPct.toFixed(1)}%/${input.maxHeatPct}%`,
        ],
        btcPart ? ['大盘参考', btcPart] : null,
      ]),
      richDivider(),
      richParagraph(cleanReport),
      richFooter(`${timeText} · Solo Commander V2`),
    ]);

    return this.enqueue(
      text,
      false,
      nowMs,
      {
        inline_keyboard: [
          [
            { text: '📈 看持仓', callback_data: `focus:pos:${input.traderId}`, style: 'primary' },
            { text: '📊 看总览', callback_data: `focus:ov:${input.traderId}` },
          ],
        ],
      },
      { richMessage },
    );
  }

  /** 3. 高危风控 / 熔断 / 异常停机告警（强制穿透免打扰，经典 HTML 保障锁屏/下拉通知直显原因，同 key 5 分钟防刷屏） */
  notifyCriticalAlert(
    dedupKey: string,
    title: string,
    detail: string,
    nowMs: number = Date.now(),
    options?: { traderId?: number; dryRun?: boolean; globalSystem?: boolean },
  ): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.alerts) return false;
    if (options?.globalSystem !== true && !this.isTraderOptedInForPush(options?.traderId)) {
      return false;
    }
    const lastAt = this.recentAlerts.get(dedupKey);
    if (lastAt !== undefined && nowMs - lastAt < ALERT_DEDUP_MS) return false;
    this.recentAlerts.set(dedupKey, nowMs);
    const text = [
      `<b>🚨 ${escapeTelegramHtml(title)}</b> · ${escapeTelegramHtml(fmtTgShortTime(nowMs))}`,
      tgCard([escapeTelegramHtml(detail)]),
    ].join('\n');
    return this.enqueue(text, true, nowMs);
  }

  /** 4. 外部充值 / 提现自动感知通知（前两行专为下拉通知直显净额、余额与水位变化） */
  notifyFundTransfer(params: {
    traderId?: number;
    traderName: string;
    dryRun?: boolean;
    netTransfer: number;
    previousHwm: number;
    nextHwm: number;
    equity: number;
  }): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.transfers) return false;
    if (!this.isTraderOptedInForPush(params.traderId, params.traderName)) return false;
    const nowMs = Date.now();
    const icon = params.netTransfer >= 0 ? '📥 入金' : '📤 提现';
    const summaryLine = `余额 ${fmtTgUsd(params.equity)} · 水位 ${fmtTgUsd(params.previousHwm)} → ${fmtTgUsd(params.nextHwm)}`;
    const text = [
      `<b>${icon} ${fmtTgSignedUsd(params.netTransfer)}</b> · ${escapeTelegramHtml(params.traderName)}`,
      escapeTelegramHtml(summaryLine),
      tgCard([
        `水位  ${fmtTgUsd(params.previousHwm)} → ${fmtTgUsd(params.nextHwm)}`,
        `余额  <b>${fmtTgUsd(params.equity)}</b>`,
      ]),
    ].join('\n');
    const theme = getTelegramRichTheme();
    const xferStyle = tgPnlButtonStyle(params.netTransfer);
    const richMessage = buildRichMessage([
      richHeading(`${icon} ${fmtTgSignedUsd(params.netTransfer)} · ${params.traderName}`),
      richParagraph(summaryLine),
      theme === 'bar'
        ? richButtonRow([
            {
              text: `${icon} ${fmtTgSignedUsd(params.netTransfer)}`,
              ...(xferStyle ? { style: xferStyle } : {}),
              callback_data: TELEGRAM_NOOP_CALLBACK,
            },
            { text: `余额 ${fmtTgUsd(params.equity)}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          ])
        : null,
      richKvTable([
        theme === 'pills'
          ? ['划转净额', rtThemedPnl(theme, fmtTgSignedUsd(params.netTransfer), params.netTransfer)]
          : null,
        ['高水位调整', `${fmtTgUsd(params.previousHwm)} → ${fmtTgUsd(params.nextHwm)}`],
        ['当前余额', rtBold(fmtTgUsd(params.equity))],
      ]),
      richFooter(fmtTgShortTime(nowMs)),
    ]);
    return this.enqueue(text, true, nowMs, undefined, { richMessage });
  }

  /**
   * 4.5 AI500 旁路事件排雷提醒（严格观察模式：仅作风险提示，绝不干涉自动下单；同事件 6h 去重防刷屏）。
   */
  notifyMarketEvent(event: EventRadarItem, nowMs: number = Date.now()): boolean {
    const stored = this.readStored();
    if (!stored.enabled || !stored.events.alerts) return false;
    const allBots = traderStore.list();
    if (allBots.length > 0 && !allBots.some((t) => t.telegramEnabled === true)) return false;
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
      `<b>${headIcon}${syms}</b> · ${escapeTelegramHtml(event.title)}`,
      tgCard([
        escapeTelegramHtml(event.detail),
        `来源 ${verifyLabel} · 有效至 ${escapeTelegramHtml(expShort)} · 观察模式`,
      ]),
    ].join('\n');

    return this.enqueue(text, event.severity === 'critical', nowMs);
  }

  /**
   * 5. 每日北京时间早报检查（由 `TraderManager` 定时巡检顺带调用，同一自然日绝不重复发送）。
   *    秒发清爽动态语义文字版（默认聚焦主机器人，底部附一键切换与按需简报图按钮）。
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
    const targetTraders = allTraders.filter((t) => t.telegramEnabled === true);
    if (targetTraders.length === 0) return false;

    const active = targetTraders
      .map((trader) => {
        const openPos = positionStore.open(trader.id);
        const recentTrades = tradeStore
          .list(trader.id, 200)
          .filter((t) => t.closedAt >= yesterdayStartIso && t.closedAt < todayStartIso);
        const isActive =
          trader.status === 'running' || openPos.length > 0 || recentTrades.length > 0;
        const net = recentTrades.reduce((s, t) => s + t.netPnl, 0);
        // `t.fee` 在入库时已是双边总手续费（entryFee + exitFee），不得再加一次 entryFee
        const fees = recentTrades.reduce((s, t) => s + t.fee, 0);
        const wins = recentTrades.filter((t) => t.netPnl > 0).length;
        const wr = recentTrades.length > 0 ? Math.round((wins / recentTrades.length) * 100) : 0;
        const openAccruedFunding = computeTelegramPaperAccruedFunding(
          trader,
          openPos,
          undefined,
          nowMs,
        );
        const stats = computeTraderStats(
          trader.id,
          openAccruedFunding !== 0 ? { accruedFunding: openAccruedFunding } : undefined,
        );
        const initial =
          stats.initialEquity > 0
            ? stats.initialEquity
            : trader.paperStartingBalance > 0
              ? trader.paperStartingBalance
              : 0;
        const totalPnl = stats.realizedPnl + openAccruedFunding + stats.unrealizedPnl;
        const eq = initial > 0 ? initial + totalPnl : stats.equity;
        const retPct = initial > 0 ? (totalPnl / initial) * 100 : 0;
        return {
          trader,
          isLive: trader.dryRun === false,
          isActive,
          openPos,
          recentTrades,
          net,
          fees,
          wr,
          eq,
          totalPnl,
          retPct,
        };
      })
      .filter((x) => x.isActive)
      .sort((a, b) => Number(b.isLive) - Number(a.isLive) || a.trader.id - b.trader.id);

    if (active.length === 0) return false;

    // 尊重用户当前关注的机器人（若无则优先实盘运行中机器人），避免多台机器人堆砌刷屏
    const savedFocusId = Number(settings.get('telegram_active_trader_id') ?? '');
    const primary =
      active.find((x) => x.trader.id === savedFocusId) ??
      active[0] ??
      null;
    const others = active.filter((x) => !primary || x.trader.id !== primary.trader.id);

    const nameMap = tgDisambiguatedBotNames(
      active.map((x) => ({ id: x.trader.id, name: x.trader.name })),
      10,
    );
    const shortNameOf = (id: number, fallback: string): string =>
      nameMap.get(id) ?? tgShortBotName(fallback);

    const lines: string[] = [];
    let richMessage: TelegramInputRichMessage;

    if (!primary) {
      lines.push(
        `<b>☀️ 每日早报</b> · ${escapeTelegramHtml(todayKey)}`,
        `昨日暂无活跃机器人或成交记录`,
        tgCard(['☕ 昨日暂无活跃机器人或成交记录']),
      );
      richMessage = buildRichMessage([
        richHeading(`☀️ 每日早报 · ${todayKey}`),
        richParagraph('☕ 昨日暂无活跃机器人或成交记录'),
      ]);
    } else {
      const mood = tgTodayMoodEmoji(primary.net, primary.recentTrades.length, primary.openPos.length);
      const retIcon = tgReturnEmoji(primary.retPct);
      const botIcon = tgBotStatusIcon(primary.trader.status, primary.trader.status === 'running', primary.isLive);
      const yTradePart =
        primary.recentTrades.length > 0
          ? `${primary.recentTrades.length}笔 · 胜率 ${primary.wr}% · 费 ${fmtTgUsd(primary.fees)}`
          : primary.openPos.length > 0
            ? '持仓未平'
            : '暂无平仓';
      const peerNote = others.length > 0 ? ` · 另${others.length}机运行` : '';
      const pullLine = `${tgAccountTag(primary.trader.dryRun)} · 净值 ${fmtTgUsd(primary.eq)} (${fmtTgSignedPct(primary.retPct, 1)}) · 昨日 ${yTradePart} · ${primary.openPos.length}仓${peerNote}`;

      const v4Snap = isPortfolioQuant(primary.trader.mode)
        ? readV4TelegramSnapshot(primary.trader)
        : null;
      const v4BrakeText = v4Snap ? formatV4BrakeText(v4Snap.brakeLabel, v4Snap.brakeScale) : null;
      const v4HasFlowAttn = Boolean(
        v4Snap && v4Snap.sleeves.flowAttn.longCount + v4Snap.sleeves.flowAttn.shortCount > 0,
      );
      const v4CrisisActive = v4Snap?.crisisBetaClampActive === true;
      const v4RawRegimeEmoji = v4Snap
        ? tgV4RegimeEmoji(v4Snap.regimeLabel, v4Snap.brakeActive)
        : '🧭';
      const v4RegimeEmoji =
        v4CrisisActive && v4RawRegimeEmoji === '🛡️' ? '🧭' : v4RawRegimeEmoji;
      const primaryModeText = v4Snap
        ? `0 Token · 量化组合 · ${v4Snap.profileLabel}`
        : tgModeLabel(primary.trader.mode);
      const primaryCardLines: string[] = [
        `${botIcon} <b>${escapeTelegramHtml(primary.trader.name)}</b> · ${tgAccountTag(primary.trader.dryRun)} · ${escapeTelegramHtml(primaryModeText)}`,
        `${mood} 昨日  <b>${fmtTgSignedUsd(primary.net)}</b> (${yTradePart})`,
        `💰 净值  <b>${fmtTgUsd(primary.eq)}</b> (${retIcon} ${fmtTgSignedPct(primary.retPct, 1)})`,
        `📌 累计  <b>${fmtTgSignedUsd(primary.totalPnl)}</b> · 持仓 ${primary.openPos.length} 笔`,
      ];
      if (v4Snap) {
        if (v4Snap.regimeLabel) {
          primaryCardLines.push(
            `${v4RegimeEmoji} 姿态  <b>${escapeTelegramHtml(v4Snap.regimeLabel)}</b>${v4Snap.brakeActive && v4BrakeText ? ` · ⚠️ ${escapeTelegramHtml(v4BrakeText)}` : ''}`,
          );
        } else if (v4Snap.brakeActive && v4BrakeText) {
          primaryCardLines.push(`⚠️ 制动  <b>${escapeTelegramHtml(v4BrakeText)}</b>`);
        }
        if (v4CrisisActive) {
          primaryCardLines.push('🛡️ 错向贝塔护盾触发');
        }
        primaryCardLines.push(
          `🧩 ${v4HasFlowAttn ? '四引擎' : '三引擎'}  ${escapeTelegramHtml(v4Snap.sleevesSummary)}`,
        );
        if (v4Snap.openAccruedFundingUsd !== null) {
          primaryCardLines.push(
            `🏦 未结资金费  <b>${fmtTgSignedUsd(v4Snap.openAccruedFundingUsd)}</b>`,
          );
        }
      }

      lines.push(
        `<b>☀️ 每日早报 · ${escapeTelegramHtml(primary.trader.name)} ${fmtTgSignedUsd(primary.net)}</b>`,
        escapeTelegramHtml(pullLine),
        tgCard(primaryCardLines),
      );

      if (others.length > 0) {
        const peerLines = others.slice(0, 4).map((o) => {
          const oIcon = tgBotStatusIcon(o.trader.status, o.trader.status === 'running', o.isLive);
          return `${oIcon} ${escapeTelegramHtml(shortNameOf(o.trader.id, o.trader.name))}  净值 ${fmtTgUsd(o.eq)} · 昨日 ${fmtTgSignedUsd(o.net)}`;
        });
        lines.push(tgCard(peerLines));
      }

      const theme = getTelegramRichTheme();
      const yStyle = tgPnlButtonStyle(primary.net);
      const tStyle = tgPnlButtonStyle(primary.totalPnl);
      const peerTable =
        others.length > 0
          ? richDataTable(
              [
                { text: '其他机器人', align: 'left' },
                { text: '净值', align: 'right' },
                { text: '昨日', align: 'right' },
              ],
              others.slice(0, 6).map((o) => {
                const oIcon = tgBotStatusIcon(o.trader.status, o.trader.status === 'running', o.isLive);
                return [
                  `${oIcon} ${shortNameOf(o.trader.id, o.trader.name)}`,
                  fmtTgUsd(o.eq),
                  rtThemedPnl(theme, fmtTgSignedUsd(o.net), o.net),
                ];
              }),
            )
          : null;

      richMessage = buildRichMessage([
        richHeading(`☀️ 每日早报 · ${primary.trader.name} ${fmtTgSignedUsd(primary.net)}`),
        richParagraph(pullLine),
        theme === 'bar'
          ? richButtonRow([
              {
                text: `${tgAccountTag(primary.trader.dryRun)} · ${tgModeLabel(primary.trader.mode)}`,
                style: 'primary',
                callback_data: TELEGRAM_NOOP_CALLBACK,
              },
              {
                text: `昨日 ${fmtTgSignedUsd(primary.net)}`,
                ...(yStyle ? { style: yStyle } : {}),
                callback_data: TELEGRAM_NOOP_CALLBACK,
              },
              {
                text: `累计 ${fmtTgSignedPct(primary.retPct, 1)}`,
                ...(tStyle ? { style: tStyle } : {}),
                callback_data: TELEGRAM_NOOP_CALLBACK,
              },
            ])
          : null,
        richKvTable([
          ['模式', `${tgAccountTag(primary.trader.dryRun)} · ${primaryModeText}`],
          [
            '昨日已实现',
            [rtThemedPnl(theme, fmtTgSignedUsd(primary.net), primary.net, { dotOnBar: false }), ` (${yTradePart})`],
          ],
          ['当前净值', [rtBold(fmtTgUsd(primary.eq)), ` (${fmtTgSignedPct(primary.retPct, 1)})`]],
          [
            '累计收益',
            [rtThemedPnl(theme, fmtTgSignedUsd(primary.totalPnl), primary.totalPnl, { dotOnBar: false }), ` · ${primary.openPos.length} 仓`],
          ],
          v4Snap?.regimeLabel
            ? ['市场姿态', rtBold(`${v4RegimeEmoji} ${v4Snap.regimeLabel}`)]
            : null,
          v4Snap ? [v4HasFlowAttn ? '四引擎结构' : '三引擎结构', v4Snap.sleevesSummary] : null,
          v4Snap?.brakeActive && v4BrakeText
            ? [
                '回撤制动',
                theme === 'pills' ? rtPill(`⚠️ ${v4BrakeText}`, 'danger') : rtBold(`⚠️ ${v4BrakeText}`),
              ]
            : null,
          v4CrisisActive
            ? [
                '危机护盾',
                theme === 'pills'
                  ? rtPill('🛡️ 错向贝塔护盾触发', 'danger')
                  : rtBold('🛡️ 错向贝塔护盾触发'),
              ]
            : null,
          v4Snap && v4Snap.openAccruedFundingUsd !== null
            ? [
                '持仓未结资金费',
                rtThemedPnl(theme, fmtTgSignedUsd(v4Snap.openAccruedFundingUsd), v4Snap.openAccruedFundingUsd, {
                  dotOnBar: false,
                }),
              ]
            : null,
        ]),
        peerTable ? richDivider() : null,
        peerTable,
        theme === 'bar'
          ? richButtonRow([
              {
                text: '看总览 →',
                style: 'link',
                callback_data: primary ? `focus:ov:${primary.trader.id}` : 'nav:overview',
              },
              ...(active.length > 1
                ? [{ text: '看赛马 →', style: 'link' as const, callback_data: 'nav:race' }]
                : []),
            ])
          : null,
        richFooter(`${todayKey} 昨日复盘 · 仅含已开启 TG 通知的机器人`),
      ]);
    }

    const kbRows: TelegramInlineButton[][] = [];
    if (active.length > 1) {
      const switchBtns: TelegramInlineButton[] = active.slice(0, 6).map((x) => {
        const isCurrent = Boolean(primary && x.trader.id === primary.trader.id);
        const label = shortNameOf(x.trader.id, x.trader.name);
        return {
          text: isCurrent ? `✦ ${label}` : label,
          callback_data: `focus:rep:${x.trader.id}`,
          ...(isCurrent ? { style: 'primary' as const } : {}),
        };
      });
      const perRow = switchBtns.length === 4 ? 2 : 3;
      for (let i = 0; i < switchBtns.length; i += perRow) {
        kbRows.push(switchBtns.slice(i, i + perRow));
      }
    }
    kbRows.push([
      {
        text: '📊 看总览',
        callback_data: primary ? `focus:ov:${primary.trader.id}` : 'nav:overview',
      },
      ...(active.length > 1 ? [{ text: '🏁 赛马', callback_data: 'nav:race' }] : []),
      ...(primary
        ? [{ text: '🖼 简报图', callback_data: `chart:rep:${primary.trader.id}` }]
        : []),
    ]);

    // 先标记当日已发（通过 patchStoredMeta 避免覆盖并发配置变更），防止重启或并发重入重复推送
    this.patchStoredMeta({ lastDailyReportDate: todayKey });
    this.enqueue(lines.join('\n'), true, nowMs, { inline_keyboard: kbRows }, { richMessage });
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
