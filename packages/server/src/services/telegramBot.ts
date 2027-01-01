/**
 * Telegram 交互式机器人指令与快捷按钮控制器（`packages/server/src/services/telegramBot.ts`）
 *
 * 设计原则：
 *   1. 纯出站长轮询（`getUpdates`，走受控 `fetchGuarded`），零公网 Webhook 暴露面；
 *   2. 严格 `chat_id` 白名单鉴权：仅响应后台保存的唯一授权 `chatId`，其它任意会话静默忽略；
 *   3. 文本优先 + 秒级响应：全部 6 项常规视图走清爽动态语义文字卡片（<100ms 零渲染开销、数字可复制），
 *      走势图 / 简报图改为按需点击 `[ 🖼 走势图 ]` / `[ 🖼 简报图 ]` 单台生成，避免图片杂乱吃资源；
 *   4. 默认聚焦单台机器人：总览 / 持仓 / 诊断 / 成交 / 简报默认只展示 1 台当前关注机器人，
 *      卡片底部自带一键切换条（多台时自动出现）原地无刷屏切换；仅「机器人列表」默认展示全部；
 *   5. 所有写操作（启动 / 停止机器人）强制两步二次确认，杜绝手机误触影响实盘仓位；
 *   6. 全程非阻塞、异常隔离、优雅退避，进程关闭时立即 `AbortController` 取消在途长轮询。
 */

import { randomBytes } from 'node:crypto';
import {
  StrategyConfigSchema,
  beijingDayStartIso,
  inferMomentumSniperProfile,
  isAiNative,
  isMomentumSniper,
  isPortfolioAiAssistEnabled,
  isPortfolioQuant,
  isSniperAiConfirmEnabled,
  momentumSniperProfileFor,
  normalizeSymbol,
  traderStatusLabel,
  type AiModelConfig,
  type Trader,
} from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { createLogger } from '../logger.js';
import { getSharedEventRadar } from '../radar/eventRadar.js';
import {
  computeSniperPositionActiveHeatUsd,
  readSniperContext,
  readSniperState,
} from '../sniper/index.js';
import { aiSkippedOutcomes, aiTrajectories } from '../store/aiNativeStore.js';
import {
  aiModels,
  computeTraderStats,
  equity as equityStore,
  positions as positionStore,
  resolveExplicitDefaultAiModel,
  settings,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import {
  isAiManagedUsingPresetModel,
  isAiNativeUsingPresetModel,
} from '../trader/aiNativeCycle.js';
import type { TraderManager } from '../trader/manager.js';
import {
  buildDailyReportCardSvg,
  buildOverviewCardSvg,
  renderSvgToPngAsync,
  type DailyReportCardItem,
  type OverviewCardTrader,
} from './telegramCardRenderer.js';
import {
  computeTelegramPaperAccruedFunding,
  escapeTelegramHtml,
  fmtTgHoldMinutes,
  fmtTgPrice,
  fmtTgShortTime,
  fmtTgSignedPct,
  fmtTgSignedUsd,
  fmtTgUsd,
  formatV4BrakeText,
  getTelegramRichTheme,
  readV4TelegramSnapshot,
  setTelegramRichTheme,
  TELEGRAM_MAIN_KEYBOARD,
  tgAccountTag,
  tgBotStatusIcon,
  tgCard,
  tgCloseOutcomeMeta,
  tgDirLabel,
  TG_NO_FIXED_TP_LABEL,
  TG_V4_REBALANCE_TP_LABEL,
  tgFeeDragMeta,
  tgModeLabel,
  tgPfGradeMeta,
  tgPlaybookLabel,
  tgProgressBar,
  tgReturnEmoji,
  tgRoeEmoji,
  tgSection,
  tgShortBotName,
  tgShortSymbol,
  tgStopSafetyMeta,
  tgTodayMoodEmoji,
  tgV4RegimeEmoji,
  type TelegramInlineButton,
  type TelegramInputRichMessage,
  type TelegramNotifier,
  type TelegramReplyMarkup,
  type TelegramRichCardTheme,
  type V4TelegramSnapshot,
} from './telegramNotifier.js';
import {
  buildRichMessage,
  richButtonRow,
  richDataTable,
  richDetails,
  richDivider,
  richFooter,
  richHeading,
  richKvTable,
  richParagraph,
  richQuote,
  rtBold,
  rtPill,
  rtThemedPnl,
  TELEGRAM_NOOP_CALLBACK,
  telegramRichThemeLabel,
  tgCompactCloseLabel,
  tgCompactModelTag,
  tgDisambiguatedBotNames,
  tgPnlButtonStyle,
} from './telegramRich.js';
import { buildTradeQualityReport } from './tradeQuality.js';

const log = createLogger('notify:telegram');

const POLL_TIMEOUT_SECONDS = 25;
const POLL_HTTP_TIMEOUT_MS = 35_000;
const STALE_MESSAGE_MAX_AGE_SECONDS = 180;
const TYPING_HEARTBEAT_MS = 4_000;
const CONFIRM_TTL_MS = 60_000;
const MAX_PENDING_CONFIRMATIONS = 50;
const MENU_BOOTSTRAPPED_KEY = 'telegram_menu_bootstrapped_chat';
export const ACTIVE_TRADER_SETTINGS_KEY = 'telegram_active_trader_id';

const BOT_COMMANDS = [
  { command: 'start', description: '呼出底部快捷菜单' },
  { command: 'overview', description: '当前聚焦机器人总览' },
  { command: 'positions', description: '当前持仓与限价挂单' },
  { command: 'race', description: '多机赛马、持仓对比与模型横评' },
  { command: 'trades', description: '最近成交账本' },
  { command: 'diagnostics', description: '交易质量与反事实诊断' },
  { command: 'traders', description: '已开启 TG 的机器人与启停' },
  { command: 'report', description: '今日实时简报' },
  { command: 'notify', description: '按机器人管理 TG 通知开关' },
] as const;

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date?: number;
    chat: { id: number | string };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: {
      message_id: number;
      chat: { id: number | string };
    };
  };
}

export interface TelegramBotDeps {
  manager: Pick<
    TraderManager,
    'isRunning' | 'statusOf' | 'stopTrader' | 'prepareAndStartTraderAsync' | 'startTraderAsync'
  > &
    Partial<Pick<TraderManager, 'dryRunOf'>>;
  publicConnection?: Pick<ExchangeConnection, 'market'>;
}

type SingleViewKey = 'ov' | 'pos' | 'diag' | 'trades' | 'rep';
type RaceTabKey = 'pnl' | 'pos' | 'models';

type RenderedView = {
  text: string;
  richMessage?: TelegramInputRichMessage;
  replyMarkup: TelegramReplyMarkup;
};

type InlineView = {
  text: string;
  richMessage?: TelegramInputRichMessage;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
};

function inlineMarkup(rows: TelegramInlineButton[][]): { inline_keyboard: TelegramInlineButton[][] } {
  return { inline_keyboard: rows };
}

/** 仅读取已打开机器人级 Telegram 开关的机器人列表（未开启开关的机器人 TG 侧完全静默且不可见）。 */
function listTelegramEnabledTraders(): Trader[] {
  return traderStore.listTelegramEnabled();
}

function renderNoTelegramEnabledView(
  heading: string,
  timeText: string,
  extraButtons?: TelegramInlineButton[][],
): InlineView {
  const totalCount = traderStore.list().length;
  const msg =
    totalCount > 0
      ? `🔕 当前共 ${totalCount} 台机器人，均未开启 Telegram 开关。\n请在网页端「机器人列表」或「机器人详情页」打开对应机器人的 TG 开关，或点下方「🔔 订阅管理」按需开启。`
      : '☕ 暂无机器人，请先在控制台创建并开启其 TG 开关。';
  const rows: TelegramInlineButton[][] = [
    ...(extraButtons ?? []),
    [
      ...(totalCount > 0 ? [{ text: '🔔 订阅管理', callback_data: 'notify:manage', style: 'primary' as const }] : []),
      { text: '🔄 刷新', callback_data: 'ov:refresh' },
    ],
  ];
  return {
    text: [`<b>${escapeTelegramHtml(heading)}</b> · ${escapeTelegramHtml(timeText)}`, tgCard([escapeTelegramHtml(msg)])].join('\n'),
    richMessage: buildRichMessage([
      richHeading(heading),
      richParagraph(msg),
      richFooter(`更新 ${timeText} · 按机器人开关按需响应`),
    ]),
    replyMarkup: inlineMarkup(rows),
  };
}

/** 统一机器人排序：实盘优先，再按 ID 升序。 */
function sortTradersForDisplay(list: Trader[]): Trader[] {
  return [...list].sort(
    (a, b) => Number(b.dryRun === false) - Number(a.dryRun === false) || a.id - b.id,
  );
}

/**
 * 解析当前聚焦的单台机器人：
 *   1. 若传入合法 `explicitId`，持久化写入 `telegram_active_trader_id` 并返回；
 *   2. 否则读取上次选中的聚焦 ID（若仍存在）；
 *   3. 否则智能默认：运行中实盘 → 任意实盘 → 运行中模拟 → 列表首台。
 */
function resolveFocusedTrader(
  deps: TelegramBotDeps,
  list: Trader[],
  explicitId?: number,
): Trader | null {
  if (list.length === 0) return null;
  const sorted = sortTradersForDisplay(list);

  if (explicitId !== undefined && Number.isInteger(explicitId)) {
    const matched = sorted.find((t) => t.id === explicitId);
    if (matched) {
      settings.set(ACTIVE_TRADER_SETTINGS_KEY, String(matched.id));
      return matched;
    }
  }

  const savedRaw = settings.get(ACTIVE_TRADER_SETTINGS_KEY);
  const savedId = savedRaw ? Number(savedRaw) : NaN;
  if (Number.isInteger(savedId) && savedId > 0) {
    const matched = sorted.find((t) => t.id === savedId);
    if (matched) return matched;
  }

  const isBotRunning = (t: Trader): boolean =>
    deps.manager.isRunning(t.id) || t.status === 'running';

  return (
    sorted.find((t) => t.dryRun === false && isBotRunning(t)) ??
    sorted.find((t) => t.dryRun === false) ??
    sorted.find((t) => isBotRunning(t)) ??
    sorted[0]!
  );
}

/**
 * 生成单机器人视图底部的快速切换行（仅 1 台机器人时自动隐藏，零冗余）。
 * 使用 `tgDisambiguatedBotNames` 消除共享前缀碰撞（如多台 `AI 原生 · *` 赛马机），
 * 当前聚焦机器人以原生 `primary` 语义色高亮。
 */
function buildBotSwitcherRows(
  list: Trader[],
  activeId: number,
  viewKey: SingleViewKey,
): TelegramInlineButton[][] {
  if (list.length <= 1) return [];
  const sorted = sortTradersForDisplay(list).slice(0, 6);
  const labels = tgDisambiguatedBotNames(sorted, 10);
  const buttons: TelegramInlineButton[] = sorted.map((t) => {
    const short = labels.get(t.id) ?? tgShortBotName(t.name);
    const active = t.id === activeId;
    return {
      text: active ? `✦ ${short}` : short,
      callback_data: `sw:${viewKey}:${t.id}`,
      ...(active ? { style: 'primary' as const } : {}),
    };
  });
  const perRow = sorted.length === 4 ? 2 : 3;
  const rows: TelegramInlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += perRow) {
    rows.push(buttons.slice(i, i + perRow));
  }
  return rows;
}

/** 计算止损锁定状态（盈利锁盈 / 保本 / 常规 / 缺失）。 */
function resolveStopLockStatus(params: {
  isLong: boolean;
  entryPrice: number;
  stopLoss: number | null;
}): 'profit' | 'breakeven' | 'none' | 'missing' {
  const { isLong, entryPrice, stopLoss } = params;
  if (stopLoss === null || !Number.isFinite(stopLoss) || stopLoss <= 0) return 'missing';
  if (entryPrice <= 0) return 'none';
  const lockedPct = isLong
    ? (stopLoss - entryPrice) / entryPrice
    : (entryPrice - stopLoss) / entryPrice;
  if (lockedPct > 0.0015) return 'profit';
  if (lockedPct >= -0.0015) return 'breakeven';
  return 'none';
}

interface LivePositionSnapshot {
  pos: ReturnType<typeof positionStore.open>[number];
  symShort: string;
  isLong: boolean;
  mark: number;
  upnl: number;
  roePct: number;
  holdText: string;
  lockStatus: 'profit' | 'breakeven' | 'none' | 'missing';
  slDistPct: number | null;
  tpDistPct: number | null;
}

interface LiveTraderMetric {
  trader: Trader;
  isLive: boolean;
  running: boolean;
  st: ReturnType<TraderManager['statusOf']>;
  modelTag: { label: string; tiny: string; isFree: boolean };
  stats: ReturnType<typeof computeTraderStats>;
  openPositions: ReturnType<typeof positionStore.open>;
  pendingPositions: ReturnType<typeof positionStore.pending>;
  positionSnapshots: LivePositionSnapshot[];
  totalMarginUsed: number;
  unrealizedPnl: number;
  initial: number;
  equity: number;
  totalPnl: number;
  returnPct: number;
  todayTrades: ReturnType<typeof tradeStore.list>;
  todayNet: number;
  todayFee: number;
  todayWinRatePct: number;
  sparkline: number[];
}

function loadModelMap(): Map<number, AiModelConfig> {
  const map = new Map<number, AiModelConfig>();
  try {
    for (const m of aiModels.list()) map.set(m.id, m);
  } catch {
    /* 容错：单测或冷启动无模型记录时安全回落默认标签 */
  }
  return map;
}

function resolveTraderModelTag(
  trader: Trader,
  modelMap: ReadonlyMap<number, AiModelConfig>,
): { label: string; tiny: string; isFree: boolean } {
  const matched =
    typeof trader.aiModelId === 'number' && Number.isFinite(trader.aiModelId)
      ? modelMap.get(trader.aiModelId)
      : undefined;
  let defaultModelId: string | null = null;
  try {
    defaultModelId = resolveExplicitDefaultAiModel()?.model ?? null;
  } catch {
    defaultModelId = null;
  }
  const managedRiskProfile = isPortfolioQuant(trader.mode)
    ? readV4TelegramSnapshot(trader).profileId
    : isMomentumSniper(trader.mode)
      ? (() => {
          if (!trader.agentConfigJson) return inferMomentumSniperProfile(null);
          try {
            const p = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
            return inferMomentumSniperProfile(p.success ? p.data : null);
          } catch {
            return inferMomentumSniperProfile(null);
          }
        })()
      : trader.managedRiskProfile;
  const portfolioAiAssistEnabled = (() => {
    if (!isPortfolioQuant(trader.mode)) return false;
    if (trader.portfolioAiAssistEnabled === true) return true;
    if (!trader.agentConfigJson) return false;
    try {
      const p = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
      return p.success && isPortfolioAiAssistEnabled(p.data);
    } catch {
      return false;
    }
  })();
  const sniperAiConfirmEnabled = (() => {
    if (!isMomentumSniper(trader.mode)) return false;
    if (trader.sniperAiConfirmEnabled === true) return true;
    if (!trader.agentConfigJson) return false;
    try {
      const p = StrategyConfigSchema.safeParse(JSON.parse(trader.agentConfigJson));
      return p.success && isSniperAiConfirmEnabled(p.data);
    } catch {
      return false;
    }
  })();
  return tgCompactModelTag({
    mode: trader.mode,
    modelId: matched?.model ?? null,
    defaultModelId,
    managedRiskProfile,
    portfolioAiAssistEnabled,
    sniperAiConfirmEnabled,
    aiNativeUsePresetModel: isAiNative(trader.mode) ? isAiNativeUsingPresetModel(trader.id) : false,
    ...(trader.mode === 'ai_managed'
      ? { aiManagedUsePresetModel: isAiManagedUsingPresetModel(trader.id) }
      : {}),
  });
}

function positionMarginUsd(p: {
  margin_used: number;
  quantity: number;
  entry_price: number;
  leverage: number;
}): number {
  return p.margin_used > 0 ? p.margin_used : (p.quantity * p.entry_price) / Math.max(1, p.leverage);
}

/** 批量拉取实时行情价（供总览、持仓、简报、列表复用，确保各视图浮盈口径 100% 一致）。 */
async function fetchLiveMarkPrices(
  deps: TelegramBotDeps,
  symbols: ReadonlySet<string>,
): Promise<Map<string, number>> {
  const markMap = new Map<string, number>();
  if (symbols.size === 0 || !deps.publicConnection?.market?.ticker24h) {
    return markMap;
  }
  try {
    const tickers = await deps.publicConnection.market.ticker24h();
    for (const tk of tickers) {
      const px = Number(tk.lastPrice);
      if (symbols.has(tk.symbol) && Number.isFinite(px) && px > 0) {
        markMap.set(tk.symbol, px);
      }
    }
  } catch {
    /* 公共行情抖动时降级使用快照/入场价，不阻塞交互响应 */
  }
  return markMap;
}

/** 统一拉取实时行情并计算指定机器人列表的实时净值、浮盈、持仓快照与今日战绩。 */
async function collectLiveTraderMetrics(
  deps: TelegramBotDeps,
  list: Trader[],
  options?: { includeSparkline?: boolean },
): Promise<LiveTraderMetric[]> {
  const openByTrader = new Map<number, ReturnType<typeof positionStore.open>>();
  const pendingByTrader = new Map<number, ReturnType<typeof positionStore.pending>>();
  const allOpenSymbols = new Set<string>();
  for (const t of list) {
    const open = positionStore.open(t.id);
    openByTrader.set(t.id, open);
    pendingByTrader.set(t.id, positionStore.pending(t.id));
    for (const p of open) allOpenSymbols.add(p.symbol);
  }
  const modelMap = loadModelMap();
  const markMap = await fetchLiveMarkPrices(deps, allOpenSymbols);
  const todayStart = beijingDayStartIso();
  const nowMs = Date.now();

  const rows = list.map((t): LiveTraderMetric => {
    const running = deps.manager.isRunning(t.id);
    const st = deps.manager.statusOf(t.id);
    const modelTag = resolveTraderModelTag(t, modelMap);
    const open = openByTrader.get(t.id) ?? [];
    const pending = pendingByTrader.get(t.id) ?? [];
    const runtimeDryRun = deps.manager.dryRunOf?.(t.id) ?? null;
    const openAccruedFunding = computeTelegramPaperAccruedFunding(t, open, runtimeDryRun);
    const stats = computeTraderStats(
      t.id,
      openAccruedFunding !== 0 ? { accruedFunding: openAccruedFunding } : undefined,
    );

    const positionSnapshots: LivePositionSnapshot[] = open.map((p) => {
      const isLong = p.side === 'long';
      const mark = markMap.get(p.symbol) ?? p.entry_price;
      const upnl = (isLong ? mark - p.entry_price : p.entry_price - mark) * p.quantity;
      const roePct =
        p.entry_price > 0
          ? ((isLong ? mark - p.entry_price : p.entry_price - mark) / p.entry_price) * 100 * p.leverage
          : 0;
      const holdMin = Math.max(1, (nowMs - Date.parse(p.opened_at)) / 60_000);
      const lockStatus = resolveStopLockStatus({
        isLong,
        entryPrice: p.entry_price,
        stopLoss: p.stop_loss,
      });
      const slDistPct =
        p.stop_loss && p.stop_loss > 0 && mark > 0 ? (Math.abs(mark - p.stop_loss) / mark) * 100 : null;
      const tpDistPct =
        p.take_profit && p.take_profit > 0 && mark > 0 ? (Math.abs(p.take_profit - mark) / mark) * 100 : null;

      return {
        pos: p,
        symShort: tgShortSymbol(p.symbol),
        isLong,
        mark,
        upnl,
        roePct,
        holdText: fmtTgHoldMinutes(holdMin),
        lockStatus,
        slDistPct,
        tpDistPct,
      };
    });

    let unrealizedPnl = stats.unrealizedPnl;
    if (open.length === 0) {
      unrealizedPnl = 0;
    } else if (markMap.size > 0 && open.every((p) => markMap.has(p.symbol))) {
      unrealizedPnl = positionSnapshots.reduce((sum, s) => sum + s.upnl, 0);
    }

    const initial =
      stats.initialEquity > 0
        ? stats.initialEquity
        : t.paperStartingBalance > 0
          ? t.paperStartingBalance
          : 0;
    const totalPnl = stats.realizedPnl + openAccruedFunding + unrealizedPnl;
    const equity = initial > 0 ? initial + totalPnl : stats.equity;
    const returnPct = initial > 0 ? (totalPnl / initial) * 100 : 0;
    const todayTrades = tradeStore.list(t.id, 200).filter((tr) => tr.closedAt >= todayStart);
    const todayNet = todayTrades.reduce((s, tr) => s + tr.netPnl, 0);
    const todayFee = todayTrades.reduce((s, tr) => s + tr.fee, 0);
    const todayWins = todayTrades.filter((tr) => tr.netPnl > 0).length;
    const todayWinRatePct = todayTrades.length > 0 ? Math.round((todayWins / todayTrades.length) * 100) : 0;

    let sparkline: number[] = [];
    if (options?.includeSparkline) {
      const snaps = equityStore.list(t.id, 48);
      sparkline = snaps.map((s) => s.equity).filter((v) => Number.isFinite(v) && v > 0);
      if (Number.isFinite(equity) && equity > 0) {
        sparkline.push(equity);
      }
    }

    const totalMarginUsed = open.reduce((sum, p) => sum + positionMarginUsd(p), 0);

    return {
      trader: t,
      isLive: t.dryRun === false,
      running,
      st,
      modelTag,
      stats,
      openPositions: open,
      pendingPositions: pending,
      positionSnapshots,
      totalMarginUsed,
      unrealizedPnl,
      initial,
      equity,
      totalPnl,
      returnPct,
      todayTrades,
      todayNet,
      todayFee,
      todayWinRatePct,
      sparkline,
    };
  });

  rows.sort((a, b) => Number(b.isLive) - Number(a.isLive) || a.trader.id - b.trader.id);
  return rows;
}

/* -------------------------------------------------------------------------- */
/*  Instant Text View Renderers (Single-Bot Focus + Dynamic Semantics)         */
/* -------------------------------------------------------------------------- */

function fmtLatencyCompact(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

function fmtCostCompact(costUsd: number, isFree: boolean, hasCycles: boolean): string {
  if (isFree) return '免费';
  if (!hasCycles) return '—';
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '未计价';
  if (costUsd < 0.01) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

function renderThemePicker(): InlineView {
  const theme = getTelegramRichTheme();
  const isPills = theme === 'pills';
  const text = [
    `<b>🎨 卡片配色样式</b>`,
    `当前：<b>${escapeTelegramHtml(telegramRichThemeLabel(theme))}</b>（交互卡片与主动推送同步生效）`,
    tgCard([
      `A · 鲜亮胶囊：盈亏数字与关键标签在表格内直显绿/红/蓝胶囊`,
      `D · 顶部色条：标题下鲜亮 KPI 色条 + 极简干爽表格 + 轻链跳转`,
    ]),
  ].join('\n');

  const richMessage = buildRichMessage([
    richHeading('🎨 卡片配色样式'),
    richParagraph(`当前使用：${telegramRichThemeLabel(theme)} · 交互卡片与主动推送同步生效`),
    !isPills
      ? richButtonRow([
          { text: '示例 · 实盘', style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          { text: '盈利 +$4.63', style: 'success', callback_data: TELEGRAM_NOOP_CALLBACK },
          { text: '亏损 -$0.45', style: 'danger', callback_data: TELEGRAM_NOOP_CALLBACK },
        ])
      : null,
    richKvTable([
      [
        '方案 A · 鲜亮胶囊',
        isPills ? rtPill('当前使用', 'primary') : '表格内红/绿/蓝胶囊',
      ],
      [
        '方案 D · 顶部色条',
        !isPills ? rtBold('✦ 当前使用') : '顶部色条 + 干爽表格 + 轻链',
      ],
    ]),
    richFooter('随时发 /theme 或在「列表 → 启停控制」内一键切换 · 已彻底移除低对比度 <mark>'),
  ]);

  return {
    text,
    richMessage,
    replyMarkup: inlineMarkup([
      [
        {
          text: isPills ? '✦ A · 鲜亮胶囊' : 'A · 鲜亮胶囊',
          callback_data: 'theme:set:pills',
          ...(isPills ? { style: 'primary' as const } : {}),
        },
        {
          text: !isPills ? '✦ D · 顶部色条' : 'D · 顶部色条',
          callback_data: 'theme:set:bar',
          ...(!isPills ? { style: 'primary' as const } : {}),
        },
      ],
      [
        { text: '📊 看总览', callback_data: 'tab:overview' },
        { text: '🏁 看赛马', callback_data: 'tab:race' },
      ],
    ]),
  };
}

/** 机器人级 TG 通知按需订阅管理面板（仅开启开关的机器人才推送通知并在 TG 中响应）。 */
export function renderNotifyScopePicker(): InlineView {
  const theme = getTelegramRichTheme();
  const all = sortTradersForDisplay(traderStore.list());
  const enabledList = all.filter((t) => t.telegramEnabled === true);
  const nameMap = tgDisambiguatedBotNames(
    all.map((t) => ({ id: t.id, name: t.name })),
    12,
  );
  const timeText = fmtTgShortTime();

  const textLines = [
    `<b>🔔 机器人 TG 按需订阅</b> · 已开 <b>${enabledList.length}/${all.length}</b> 台`,
    `只有打开 TG 开关的机器人才推送通知并在 Telegram 内响应（与网页端列表/详情页实时同步）`,
    tgCard(
      all.length > 0
        ? all.slice(0, 12).map((t) => {
            const on = t.telegramEnabled === true;
            return `${on ? '🔔' : '🔕'} <b>${escapeTelegramHtml(t.name)}</b> · ${tgAccountTag(t.dryRun)} · ${on ? '已开启' : '已静默'}`;
          })
        : ['☕ 暂无机器人'],
    ),
  ];

  const richMessage = buildRichMessage([
    richHeading(`🔔 机器人 TG 按需订阅 · ${enabledList.length}/${all.length} 已开`),
    richParagraph('只有开启 TG 开关的机器人会推送通知与响应指令；其余静默防刷屏。'),
    theme === 'bar'
      ? richButtonRow([
          {
            text: `🔔 已开 ${enabledList.length}/${all.length}`,
            style: enabledList.length > 0 ? 'success' : 'primary',
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          { text: '与网页端实时同步', callback_data: TELEGRAM_NOOP_CALLBACK },
        ])
      : null,
    all.length > 0
      ? richDataTable(
          [
            { text: '机器人', align: 'left' },
            { text: '类型', align: 'left' },
            { text: 'TG 状态', align: 'right' },
          ],
          all.slice(0, 12).map((t) => {
            const on = t.telegramEnabled === true;
            return [
              nameMap.get(t.id) ?? tgShortBotName(t.name, 10),
              tgAccountTag(t.dryRun),
              on
                ? theme === 'pills'
                  ? rtPill('🔔 已开启', 'success')
                  : rtBold('🔔 已开启')
                : '🔕 已静默',
            ];
          }),
        )
      : richParagraph('☕ 暂无机器人，请先在控制台创建。'),
    richFooter(`更新 ${timeText} · 点下方按钮即可开关，网页端列表/详情页同步生效`),
  ]);

  const rows: TelegramInlineButton[][] = [];
  const toggleBtns: TelegramInlineButton[] = all.slice(0, 12).map((t) => {
    const on = t.telegramEnabled === true;
    const short = nameMap.get(t.id) ?? tgShortBotName(t.name, 10);
    return {
      text: `${on ? '🔔' : '🔕'} ${short}`,
      callback_data: `notify:bot:${t.id}`,
      ...(on ? { style: 'success' as const } : {}),
    };
  });
  for (let i = 0; i < toggleBtns.length; i += 2) {
    rows.push(toggleBtns.slice(i, i + 2));
  }
  rows.push([
    { text: '📊 看总览', callback_data: 'tab:overview' },
    { text: '🤖 列表', callback_data: 'traders:refresh' },
  ]);

  return {
    text: textLines.join('\n'),
    richMessage,
    replyMarkup: inlineMarkup(rows),
  };
}

function renderWelcome(): RenderedView {
  const theme = getTelegramRichTheme();
  const text = [
    `<b>⚡ AutoQuant 交易助手</b>`,
    `原生卡片实时刷新 · 下拉通知直显核心数据`,
    tgCard([
      `📊 总览  净值、累计收益与持仓速览`,
      `📈 持仓  逐仓保证金、浮盈与止盈止损`,
      `🏁 赛马  多机收益、持仓对比与模型横评`,
      `📋 成交  最近 8 笔平仓账本`,
      `🩺 诊断  盈亏比、费率损耗与反事实复盘`,
      `🤖 列表  已开启 TG 的机器人与安全启停`,
      `☀️ 简报  今日实时战报与走势图`,
      `🔔 订阅  发 /notify 按机器人开关 TG 通知`,
      `🎨 样式  发 /theme 切换 A 鲜亮胶囊 / D 顶部色条`,
    ]),
  ].join('\n');

  const richMessage = buildRichMessage([
    richHeading('⚡ AutoQuant 交易助手'),
    richParagraph('默认聚焦单台机器人 · 推送下拉直显关键数字，点进可看完整表格。'),
    theme === 'bar'
      ? richButtonRow([
          { text: telegramRichThemeLabel(theme), style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          { text: '7 键快捷菜单', style: 'success', callback_data: TELEGRAM_NOOP_CALLBACK },
        ])
      : null,
    richKvTable([
      ['📊 总览', '净值、收益与持仓速览'],
      ['📈 持仓', '保证金、浮盈与止盈止损'],
      ['🏁 赛马', '多机收益、仓位与模型横评'],
      ['📋 成交', '近期平仓净盈亏账本'],
      ['🩺 诊断', '盈亏比、费率与反事实复盘'],
      ['🤖 列表', '全部机器人与安全启停'],
      ['☀️ 简报', '今日战报与按需走势图'],
    ]),
    richFooter(`当前 ${telegramRichThemeLabel(theme)} · /notify 切推送范围 · /theme 切样式`),
  ]);

  return { text, richMessage, replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

/** 解析 V4/V5 卡片公共文案与图标元信息（动态切换四引擎/三引擎，危机护盾触发时对 🛡️ 严格去重）。 */
function resolveV4CardMeta(v4: V4TelegramSnapshot | null): {
  hasFlowAttn: boolean;
  engineLabel: '四引擎' | '三引擎';
  engineKvLabel: '四引擎结构' | '三引擎结构';
  crisisActive: boolean;
  regimeEmoji: string;
} {
  const hasFlowAttn = Boolean(
    v4 && v4.sleeves.flowAttn.longCount + v4.sleeves.flowAttn.shortCount > 0,
  );
  const crisisActive = v4?.crisisBetaClampActive === true;
  const rawEmoji = v4 ? tgV4RegimeEmoji(v4.regimeLabel, v4.brakeActive) : '🧭';
  // 危机护盾触发时将 🛡️ 专属留给「🛡️ 错向贝塔护盾触发」，杜绝单卡内两个 🛡️ 重复
  const regimeEmoji = crisisActive && rawEmoji === '🛡️' ? '🧭' : rawEmoji;
  return {
    hasFlowAttn,
    engineLabel: hasFlowAttn ? '四引擎' : '三引擎',
    engineKvLabel: hasFlowAttn ? '四引擎结构' : '三引擎结构',
    crisisActive,
    regimeEmoji,
  };
}

/** 1. 账户总览（单机器人聚焦，原生紧凑 KPI 表 + 持仓速览 + 折叠限价挂单） */
async function renderOverview(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);

  const focused = resolveFocusedTrader(deps, list, explicitId);
  if (!focused) {
    return renderNoTelegramEnabledView('📊 账户总览', timeText);
  }

  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  if (!m) {
    return {
      text: [`<b>📊 账户总览</b> · ${timeTag}`, tgCard(['☕ 暂无数据'])].join('\n'),
      richMessage: buildRichMessage([
        richHeading('📊 账户总览'),
        richParagraph('☕ 暂无数据'),
        richFooter(`更新 ${timeText}`),
      ]),
      replyMarkup: inlineMarkup([[{ text: '🔄 刷新', callback_data: 'ov:refresh' }]]),
    };
  }

  const retIcon = tgReturnEmoji(m.returnPct);
  const botIcon = tgBotStatusIcon(m.st, m.running, m.isLive);
  const stateSuffix = m.running && m.st === 'running' ? '' : ` · ${traderStatusLabel(m.st)}`;
  const isV4 = isPortfolioQuant(m.trader.mode);
  const v4 = isV4 ? readV4TelegramSnapshot(m.trader) : null;
  const isSniper = isMomentumSniper(m.trader.mode);
  const sniperMeta = (() => {
    if (!isSniper) return null;
    const st = readSniperState(m.trader.id);
    const ctxMem = readSniperContext(m.trader.id);
    let profId = inferMomentumSniperProfile(null);
    if (m.trader.agentConfigJson) {
      try {
        const parsed = StrategyConfigSchema.safeParse(JSON.parse(m.trader.agentConfigJson));
        if (parsed.success) profId = inferMomentumSniperProfile(parsed.data);
      } catch {
        /* 容错 */
      }
    }
    const spec = momentumSniperProfileFor(profId);
    let heatUsd = 0;
    for (const p of m.openPositions) {
      const sym = normalizeSymbol(p.symbol);
      heatUsd += computeSniperPositionActiveHeatUsd({
        side: p.side === 'short' ? 'short' : 'long',
        entryPrice: p.entry_price,
        quantity: p.quantity,
        stopLoss: p.stop_loss,
        plan: st.positions[sym],
      });
    }
    for (const pend of m.pendingPositions) {
      const sym = normalizeSymbol(pend.symbol);
      heatUsd += st.pendingPlans[sym]?.initialRiskUsd ?? 0;
    }
    const maxHeatPct = st.cooldownActive ? spec.cooldownHeatPct : spec.maxHeatPct;
    const heatPct = m.equity > 0 ? (heatUsd / m.equity) * 100 : 0;
    return {
      profileLabel: spec.shortLabel,
      cooldownActive: st.cooldownActive,
      consecutiveLosses: st.consecutiveLosses,
      heatPct,
      maxHeatPct,
      totalScans: st.stats.totalScans,
      totalWakeups: ctxMem.totalWakeups,
      compactedTurnCount: ctxMem.compactedTurnCount,
      lessonsCount: st.lessons.length,
    };
  })();
  const v4Meta = resolveV4CardMeta(v4);
  const v4BrakeText = v4 ? formatV4BrakeText(v4.brakeLabel, v4.brakeScale) : null;
  const v4RegimeEmoji = v4Meta.regimeEmoji;
  const v4ExecParts: string[] = [];
  if (v4?.makerFillRatePct !== null && v4?.makerFillRatePct !== undefined) {
    v4ExecParts.push(`挂单率 ${v4.makerFillRatePct.toFixed(2)}%`);
  }
  if (v4?.estimatedFeeSavedUsd !== null && v4?.estimatedFeeSavedUsd !== undefined && v4.estimatedFeeSavedUsd > 0.005) {
    v4ExecParts.push(`省费 ${fmtTgUsd(v4.estimatedFeeSavedUsd)}`);
  }
  const modeAndModelLine = isV4
    ? `${botIcon} ${tgAccountTag(m.trader.dryRun)} · ${m.modelTag.label}${stateSuffix}`
    : `${botIcon} ${tgAccountTag(m.trader.dryRun)} · ${tgModeLabel(m.trader.mode)} · ${m.modelTag.label}${stateSuffix}`;

  // 仅存在活跃高危宏观/排雷事件时附加 1 行提示，平时 0 噪音
  const activeAlerts = (getSharedEventRadar()?.getActiveEvents() ?? []).filter(
    (ev) => ev.severity === 'critical' || (ev.scope === 'macro' && ev.severity === 'warn'),
  );
  const topEv = activeAlerts[0];
  const alertMore = activeAlerts.length > 1 ? ` +${activeAlerts.length - 1}` : '';

  const floatIcon =
    m.openPositions.length === 0
      ? '☕'
      : m.unrealizedPnl > 0.005
        ? '🌊'
        : m.unrealizedPnl < -0.005
          ? '🟠'
          : '⚖️';
  const floatLine =
    m.openPositions.length > 0
      ? `${floatIcon} 浮盈  <b>${fmtTgSignedUsd(m.unrealizedPnl)}</b> · 持仓 ${m.openPositions.length} 笔`
      : `☕ 浮盈  <b>$0.00</b> · 当前空仓`;

  const todayMood = tgTodayMoodEmoji(m.todayNet, m.todayTrades.length, m.openPositions.length);
  const todaySuffix =
    m.todayTrades.length > 0
      ? `(${m.todayTrades.length}笔 · 胜率 ${m.todayWinRatePct}%)`
      : m.openPositions.length > 0
        ? '· 持仓中'
        : m.pendingPositions.length > 0
          ? `· ${m.pendingPositions.length}笔挂单`
          : '· 空仓';

  const card1 = tgCard([
    `💰 净值  <b>${fmtTgUsd(m.equity)}</b>${m.initial > 0 ? ` (本 ${fmtTgUsd(m.initial)})` : ''}`,
    `${retIcon} 累计  <b>${fmtTgSignedUsd(m.totalPnl)}</b> (${fmtTgSignedPct(m.returnPct, 1)})`,
    floatLine,
    `${todayMood} 今日  <b>${fmtTgSignedUsd(m.todayNet)}</b> ${todaySuffix}`,
  ]);

  const card2Lines: string[] = [];
  if (v4) {
    if (v4.regimeLabel) {
      card2Lines.push(
        `${v4RegimeEmoji} 姿态  <b>${escapeTelegramHtml(v4.regimeLabel)}</b>${v4.postureSummary ? ` · ${escapeTelegramHtml(v4.postureSummary)}` : ''}`,
      );
    } else {
      card2Lines.push(
        `🏛️ 档位  <b>${escapeTelegramHtml(v4.profileLabel)}</b> · 上限 ${v4.maxGrossLeverage.toFixed(1)}x`,
      );
    }
    card2Lines.push(`🧩 ${v4Meta.engineLabel}  ${escapeTelegramHtml(v4.sleevesSummary)}`);
    if (v4Meta.crisisActive) {
      card2Lines.push('🛡️ 错向贝塔护盾触发');
    }
    if (v4.brakeActive && v4BrakeText) {
      card2Lines.push(
        `⚠️ 制动  <b>${escapeTelegramHtml(v4BrakeText)}</b>${v4.currentDrawdownPct !== null ? ` (回撤 ${v4.currentDrawdownPct.toFixed(2)}%)` : ''}`,
      );
    }
    if (v4.realizedVolPct !== null) {
      card2Lines.push(
        `📐 控波  实际 ${v4.realizedVolPct.toFixed(2)}% / 目标 ${v4.targetVolPct.toFixed(2)}%`,
      );
    }
    if (v4ExecParts.length > 0) {
      card2Lines.push(`⚡ 挂单  ${escapeTelegramHtml(v4ExecParts.join(' · '))}`);
    }
    if (v4.openAccruedFundingUsd !== null) {
      card2Lines.push(`🏦 未结资金费  <b>${fmtTgSignedUsd(v4.openAccruedFundingUsd)}</b>`);
    }
  }
  if (sniperMeta) {
    card2Lines.push(
      `🎯 狙击  <b>${escapeTelegramHtml(sniperMeta.profileLabel)}</b>${sniperMeta.cooldownActive ? ' · ❄️冷却档' : ''} · 热力 ${sniperMeta.heatPct.toFixed(1)}%/${sniperMeta.maxHeatPct}%`,
    );
    card2Lines.push(
      `🧠 记忆  唤醒 ${sniperMeta.totalWakeups}次 · 压缩 ${sniperMeta.compactedTurnCount}轮 · 雷达 ${sniperMeta.totalScans}扫${sniperMeta.lessonsCount > 0 ? ` · 守则 ${sniperMeta.lessonsCount}` : ''}`,
    );
  }
  if (m.stats.totalTrades > 0) {
    card2Lines.push(
      `🎯 战绩  <b>${m.stats.winRatePercent.toFixed(1)}%</b> ${tgProgressBar(m.stats.winRatePercent, 10)} (${m.stats.totalTrades}笔)`,
    );
  } else {
    card2Lines.push(`🎯 战绩  暂无已平仓样本`);
  }

  const sortedPos = [...m.positionSnapshots].sort((a, b) => Math.abs(b.upnl) - Math.abs(a.upnl));
  if (sortedPos.length > 0) {
    const peek = sortedPos
      .slice(0, 3)
      .map((s) => `${escapeTelegramHtml(s.symShort)} ${tgRoeEmoji(s.roePct)} ${fmtTgSignedUsd(s.upnl)}`)
      .join(' · ');
    const extra = sortedPos.length > 3 ? ` +${sortedPos.length - 3}` : '';
    card2Lines.push(`📌 仓位  ${peek}${extra}`);
  }

  const lines: string[] = [
    `${retIcon} <b>${escapeTelegramHtml(m.trader.name)} · ${fmtTgUsd(m.equity)}</b> (${fmtTgSignedPct(m.returnPct, 1)})`,
    escapeTelegramHtml(modeAndModelLine),
  ];
  if (topEv) {
    lines.push(`${topEv.severity === 'critical' ? '🚨' : '⚠️'} ${escapeTelegramHtml(`${topEv.title}${alertMore}`)}`);
  }
  lines.push('', card1, '', tgCard(card2Lines));

  const theme = getTelegramRichTheme();
  const wins = m.stats.wins;
  const losses = Math.max(0, m.stats.totalTrades - wins);
  const retStyle = tgPnlButtonStyle(m.totalPnl);
  const floatStyle = tgPnlButtonStyle(m.unrealizedPnl);

  const holdingsTable =
    sortedPos.length > 0
      ? richDataTable(
          [
            { text: '持仓标的', align: 'left' },
            { text: '保证金', align: 'right' },
            { text: '浮盈', align: 'right' },
          ],
          sortedPos.slice(0, 5).map((s) => [
            `${s.isLong ? '▲' : '▼'} ${s.symShort} ${s.pos.leverage}x`,
            fmtTgUsd(positionMarginUsd(s.pos)),
            rtThemedPnl(theme, fmtTgSignedUsd(s.upnl), s.upnl),
          ]),
        )
      : null;

  const pendingNoTpLabel = isV4 ? TG_V4_REBALANCE_TP_LABEL : '追踪';
  const pendingBlock =
    m.pendingPositions.length > 0
      ? richDetails(`⏳ 限价挂单 (${m.pendingPositions.length})`, [
          richDataTable(
            [
              { text: '标的', align: 'left' },
              { text: '保证金', align: 'right' },
              { text: '挂单价', align: 'right' },
              { text: '止盈', align: 'right' },
            ],
            m.pendingPositions.slice(0, 6).map((p) => [
              `${p.side === 'long' ? '▲' : '▼'} ${tgShortSymbol(p.symbol)} ${p.leverage}x`,
              fmtTgUsd(positionMarginUsd(p)),
              fmtTgPrice(p.entry_price),
              p.take_profit && p.take_profit > 0
                ? fmtTgPrice(p.take_profit)
                : theme === 'pills'
                  ? rtPill(pendingNoTpLabel, 'primary')
                  : pendingNoTpLabel,
            ]),
          ),
        ])
      : null;

  const richMessage = buildRichMessage([
    richHeading(`${retIcon} ${m.trader.name} · ${fmtTgUsd(m.equity)}`),
    richParagraph(modeAndModelLine),
    theme === 'bar'
      ? richButtonRow([
          {
            text: v4
              ? v4.regimeLabel
                ? `${v4RegimeEmoji} ${v4.regimeLabel}`
                : `量化组合 · ${v4.profileShortLabel}`
              : `${tgAccountTag(m.trader.dryRun)} · ${tgModeLabel(m.trader.mode)}`,
            style: v4?.brakeActive ? 'danger' : 'primary',
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          {
            text: `累计 ${fmtTgSignedPct(m.returnPct, 1)}`,
            ...(retStyle ? { style: retStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          {
            text: m.openPositions.length > 0 ? `浮盈 ${fmtTgSignedUsd(m.unrealizedPnl)}` : '当前空仓',
            ...(m.openPositions.length > 0 && floatStyle ? { style: floatStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
        ])
      : null,
    topEv
      ? richQuote([`${topEv.severity === 'critical' ? '🚨' : '⚠️'} ${topEv.title}${alertMore}`])
      : null,
    richKvTable([
      [
        '净值',
        m.initial > 0
          ? [rtBold(fmtTgUsd(m.equity)), ` (本 ${fmtTgUsd(m.initial)})`]
          : rtBold(fmtTgUsd(m.equity)),
      ],
      [
        '累计收益',
        theme === 'pills'
          ? rtThemedPnl(theme, `${fmtTgSignedUsd(m.totalPnl)} · ${fmtTgSignedPct(m.returnPct, 1)}`, m.totalPnl)
          : [rtBold(fmtTgSignedUsd(m.totalPnl)), ` (${fmtTgSignedPct(m.returnPct, 1)})`],
      ],
      [
        '浮动盈亏',
        m.openPositions.length > 0
          ? [
              rtThemedPnl(theme, fmtTgSignedUsd(m.unrealizedPnl), m.unrealizedPnl, { dotOnBar: false }),
              ` · ${m.openPositions.length}仓 / ${fmtTgUsd(m.totalMarginUsed)}`,
            ]
          : '$0.00 · 空仓',
      ],
      [
        '今日战绩',
        m.todayTrades.length > 0
          ? [
              rtThemedPnl(theme, fmtTgSignedUsd(m.todayNet), m.todayNet, { dotOnBar: false }),
              ` (${m.todayTrades.length}笔 · ${m.todayWinRatePct}%)`,
            ]
          : [rtBold(fmtTgSignedUsd(m.todayNet)), ` ${todaySuffix}`],
      ],
      v4
        ? [
            '市场姿态',
            v4.regimeLabel
              ? [
                  rtBold(`${v4RegimeEmoji} ${v4.regimeLabel}`),
                  v4.postureSummary ? ` · ${v4.postureSummary}` : '',
                ]
              : rtBold(v4.profileLabel),
          ]
        : null,
      v4 ? [v4Meta.engineKvLabel, v4.sleevesSummary] : null,
      v4Meta.crisisActive
        ? [
            '危机护盾',
            theme === 'pills'
              ? rtPill('🛡️ 错向贝塔护盾触发', 'danger')
              : rtBold('🛡️ 错向贝塔护盾触发'),
          ]
        : null,
      v4?.brakeActive && v4BrakeText
        ? [
            '回撤制动',
            theme === 'pills'
              ? rtPill(`⚠️ ${v4BrakeText}`, 'danger')
              : rtBold(`⚠️ ${v4BrakeText}`),
          ]
        : null,
      v4 && v4.realizedVolPct !== null
        ? ['波动控仓', `实际 ${v4.realizedVolPct.toFixed(2)}% / 目标 ${v4.targetVolPct.toFixed(2)}%`]
        : null,
      v4 && v4ExecParts.length > 0 ? ['智能挂单', v4ExecParts.join(' · ')] : null,
      v4 && v4.openAccruedFundingUsd !== null
        ? [
            '持仓未结资金费',
            rtThemedPnl(theme, fmtTgSignedUsd(v4.openAccruedFundingUsd), v4.openAccruedFundingUsd, {
              dotOnBar: false,
            }),
          ]
        : null,
      sniperMeta
        ? [
            '狙击档位 / 热力',
            `${sniperMeta.profileLabel}${sniperMeta.cooldownActive ? ' (冷却)' : ''} · 热力 ${sniperMeta.heatPct.toFixed(1)}%/${sniperMeta.maxHeatPct}%`,
          ]
        : null,
      sniperMeta
        ? [
            '上下文记忆',
            `唤醒 ${sniperMeta.totalWakeups} 次 · 压缩 ${sniperMeta.compactedTurnCount} 轮 · 雷达 ${sniperMeta.totalScans} 扫`,
          ]
        : null,
      [
        '历史胜率',
        m.stats.totalTrades > 0
          ? [rtBold(`${m.stats.winRatePercent.toFixed(1)}%`), ` · ${wins}胜 ${losses}负`]
          : '暂无已平仓',
      ],
    ]),
    holdingsTable ? richDivider() : null,
    holdingsTable,
    pendingBlock,
    theme === 'bar'
      ? richButtonRow([
          { text: '看持仓 →', style: 'link', callback_data: 'tab:positions' },
          { text: '看成交 →', style: 'link', callback_data: 'tab:trades' },
          { text: '看诊断 →', style: 'link', callback_data: 'tab:diagnostics' },
        ])
      : null,
    richFooter(
      sortedPos.length > 5
        ? `更新 ${timeText} · 保证金口径 · 另有 ${sortedPos.length - 5} 仓请点「持仓」`
        : `更新 ${timeText} · 保证金口径`,
    ),
  ]);

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, m.trader.id, 'ov'),
    [
      { text: '📈 持仓', callback_data: 'tab:positions' },
      ...(list.length > 1
        ? [{ text: '🏁 赛马', callback_data: 'tab:race' }]
        : [{ text: '🩺 诊断', callback_data: 'tab:diagnostics' }]),
      { text: '📋 成交', callback_data: 'tab:trades' },
    ],
    [
      ...(list.length > 1
        ? [{ text: '🩺 诊断', callback_data: 'tab:diagnostics' }]
        : [{ text: '☀️ 简报', callback_data: 'tab:report' }]),
      { text: '🖼 走势图', callback_data: `chart:ov:${m.trader.id}` },
      { text: '🔄 刷新', callback_data: 'ov:refresh' },
    ],
  ];

  return { text: lines.join('\n'), richMessage, replyMarkup: inlineMarkup(keyboard) };
}

/** 2. 当前持仓（单机器人聚焦，4 列紧凑总表 + 逐仓可展开止盈止损 + 限价挂单） */
async function renderPositions(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return renderNoTelegramEnabledView('📈 当前持仓', timeText);
  }

  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  const snaps = m?.positionSnapshots ?? [];
  const pending = m?.pendingPositions ?? [];
  const totalUpnl = m?.unrealizedPnl ?? 0;
  const totalMargin = m?.totalMarginUsed ?? 0;
  const botIcon = m ? tgBotStatusIcon(m.st, m.running, m.isLive) : '⚡';
  const isV4 = isPortfolioQuant(focused.mode);
  const v4 = isV4 ? readV4TelegramSnapshot(focused) : null;
  const v4Meta = resolveV4CardMeta(v4);
  const v4BrakeText = v4 ? formatV4BrakeText(v4.brakeLabel, v4.brakeScale) : null;
  const v4RegimeEmoji = v4Meta.regimeEmoji;
  const noTpLabel = isV4 ? TG_V4_REBALANCE_TP_LABEL : TG_NO_FIXED_TP_LABEL;
  const pendingNoTpLabel = isV4 ? TG_V4_REBALANCE_TP_LABEL : '追踪';

  const v4ContextLines: string[] = [];
  if (v4) {
    v4ContextLines.push(
      v4.regimeLabel
        ? `${v4RegimeEmoji} ${v4.regimeLabel}${v4.postureSummary ? ` · ${v4.postureSummary}` : ''}`
        : `🏛️ ${v4.profileLabel}`,
    );
    v4ContextLines.push(`🧩 ${v4Meta.engineLabel}：${v4.sleevesSummary}`);
    if (v4Meta.crisisActive) {
      v4ContextLines.push('🛡️ 错向贝塔护盾触发');
    }
    if (v4.brakeActive && v4BrakeText) {
      v4ContextLines.push(`⚠️ 回撤制动生效：${v4BrakeText}`);
    }
    if (v4.openAccruedFundingUsd !== null) {
      v4ContextLines.push(`🏦 持仓未结资金费：${fmtTgSignedUsd(v4.openAccruedFundingUsd)}`);
    }
  }

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, focused.id, 'pos'),
    [
      { text: '🔄 刷新', callback_data: 'pos:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📋 成交', callback_data: 'tab:trades' },
    ],
  ];

  const theme = getTelegramRichTheme();
  const pendingBlock =
    pending.length > 0
      ? richDetails(
          `⏳ 限价挂单 (${pending.length})`,
          [
            richDataTable(
              [
                { text: '标的', align: 'left' },
                { text: '保证金', align: 'right' },
                { text: '挂单价', align: 'right' },
                { text: '止盈', align: 'right' },
              ],
              pending.slice(0, 8).map((p) => [
                `${p.side === 'long' ? '▲' : '▼'} ${tgShortSymbol(p.symbol)} ${p.leverage}x`,
                fmtTgUsd(positionMarginUsd(p)),
                fmtTgPrice(p.entry_price),
                p.take_profit && p.take_profit > 0
                  ? fmtTgPrice(p.take_profit)
                  : theme === 'pills'
                    ? rtPill(pendingNoTpLabel, 'primary')
                    : pendingNoTpLabel,
              ]),
            ),
          ],
          snaps.length === 0,
        )
      : null;

  if (snaps.length === 0) {
    const emptyTextLines = [
      `<b>📈 ${escapeTelegramHtml(focused.name)} · 当前持仓</b>`,
      `${botIcon} ${tgAccountTag(focused.dryRun)} · ${timeTag}`,
      '',
      tgCard([
        ...v4ContextLines.map((l) => escapeTelegramHtml(l)),
        pending.length > 0
          ? `⏳ 当前空仓 · 等待 ${pending.length} 笔限价挂单成交`
          : '☕ 当前空仓，正在等待高确定性信号',
      ]),
    ];
    if (pending.length > 0) {
      emptyTextLines.push(
        tgCard(
          pending.slice(0, 5).map(
            (p) =>
              `${p.side === 'long' ? '▲' : '▼'} <b>${escapeTelegramHtml(tgShortSymbol(p.symbol))}</b> ${p.leverage}x · 保 ${fmtTgUsd(positionMarginUsd(p))} · 价 ${fmtTgPrice(p.entry_price)} · 盈 ${p.take_profit && p.take_profit > 0 ? fmtTgPrice(p.take_profit) : noTpLabel}`,
          ),
        ),
      );
    }
    return {
      text: emptyTextLines.join('\n'),
      richMessage: buildRichMessage([
        richHeading(`📈 ${focused.name} · 当前空仓`),
        richParagraph(
          `${botIcon} ${tgAccountTag(focused.dryRun)}${pending.length > 0 ? ` · ${pending.length} 笔限价挂单等待中` : ' · 等待高确定性信号'}`,
        ),
        v4ContextLines.length > 0 ? richQuote(v4ContextLines) : null,
        pendingBlock,
        richFooter(`更新 ${timeText} · 保证金口径`),
      ]),
      replyMarkup: inlineMarkup(keyboard),
    };
  }

  const cards = snaps.map((s) => {
    const p = s.pos;
    const roeIcon = tgRoeEmoji(s.roePct);
    const slMeta = tgStopSafetyMeta({ lockStatus: s.lockStatus, slDistPct: s.slDistPct });
    const slLine =
      s.lockStatus === 'missing'
        ? `🚨 止损  <b>未设止损</b>`
        : `${slMeta.emoji} 止损  ${fmtTgPrice(p.stop_loss)} (${slMeta.label}${s.slDistPct !== null ? ` · 距 ${s.slDistPct.toFixed(1)}%` : ''})`;
    const tpLine =
      p.take_profit !== null && Number.isFinite(p.take_profit) && p.take_profit > 0
        ? `🎯 止盈  ${fmtTgPrice(p.take_profit)}${s.tpDistPct !== null ? ` (距 ${s.tpDistPct.toFixed(1)}%)` : ''}`
        : `🎯 止盈  ${noTpLabel}`;
    const sleeveLine = v4 ? `🧩 引擎  ${escapeTelegramHtml(v4.sleeveTagOf(p.symbol))}` : '';
    const posMargin = positionMarginUsd(p);

    return tgCard([
      `<b>${escapeTelegramHtml(s.symShort)}</b> ${tgDirLabel(s.isLong)} ${p.leverage}x · 持 ${s.holdText}`,
      `💼 保证金 <b>${fmtTgUsd(posMargin)}</b> · ${roeIcon} <b>${fmtTgSignedUsd(s.upnl)}</b> (${fmtTgSignedPct(s.roePct, 1)})`,
      `📍 价格 ${fmtTgPrice(p.entry_price)} → ${fmtTgPrice(s.mark)}`,
      sleeveLine,
      slLine,
      tpLine,
    ]);
  });

  const subHead = `${botIcon} ${tgAccountTag(focused.dryRun)} · 浮盈 <b>${fmtTgSignedUsd(totalUpnl)}</b> · ${timeTag}`;
  const textParts = [
    `<b>📈 ${escapeTelegramHtml(focused.name)} · 持仓 (${snaps.length})</b>`,
    subHead,
  ];
  if (v4ContextLines.length > 0) {
    textParts.push(tgCard(v4ContextLines.map((l) => escapeTelegramHtml(l))));
  }
  textParts.push('', cards.join('\n\n'));
  const text = textParts.join('\n');

  const summaryTable = richDataTable(
    [
      { text: '标的', align: 'left' },
      { text: '保证金', align: 'right' },
      { text: '现价', align: 'right' },
      { text: '浮盈', align: 'right' },
    ],
    snaps.map((s) => [
      `${s.isLong ? '▲' : '▼'} ${s.symShort}`,
      fmtTgUsd(positionMarginUsd(s.pos)),
      fmtTgPrice(s.mark),
      rtThemedPnl(theme, fmtTgSignedUsd(s.upnl), s.upnl),
    ]),
  );

  const detailBlocks = snaps.map((s) => {
    const p = s.pos;
    const roeIcon = tgRoeEmoji(s.roePct);
    const slMeta = tgStopSafetyMeta({ lockStatus: s.lockStatus, slDistPct: s.slDistPct });
    const hasTp = p.take_profit !== null && Number.isFinite(p.take_profit) && p.take_profit > 0;
    const slVal =
      s.lockStatus === 'missing'
        ? theme === 'pills'
          ? rtPill('🚨 未设止损', 'danger')
          : rtBold('🚨 未设止损')
        : `${fmtTgPrice(p.stop_loss)} (${slMeta.label}${s.slDistPct !== null ? ` · 距 ${s.slDistPct.toFixed(1)}%` : ''})`;
    const tpVal = hasTp
      ? `${fmtTgPrice(p.take_profit)}${s.tpDistPct !== null ? ` (距 ${s.tpDistPct.toFixed(1)}%)` : ''}`
      : theme === 'pills'
        ? rtPill(noTpLabel, 'primary')
        : noTpLabel;

    return richDetails(
      `${roeIcon} ${s.symShort} ${s.isLong ? '多' : '空'} ${p.leverage}x · ${fmtTgSignedPct(s.roePct, 1)} · ${slMeta.emoji} ${slMeta.label}`,
      [
        richKvTable([
          ['占用保证金', rtBold(fmtTgUsd(positionMarginUsd(p)))],
          ['开仓 → 现价', `${fmtTgPrice(p.entry_price)} → ${fmtTgPrice(s.mark)}`],
          v4 ? ['引擎归因', v4.sleeveTagOf(p.symbol)] : null,
          ['止损保护', slVal],
          ['止盈目标', tpVal],
          ['持仓时长', s.holdText],
        ]),
      ],
      s.lockStatus === 'missing',
    );
  });

  const upnlStyle = tgPnlButtonStyle(totalUpnl);
  const richMessage = buildRichMessage([
    richHeading(`📈 ${focused.name} · 持仓 (${snaps.length})`),
    richParagraph(
      `${botIcon} ${tgAccountTag(focused.dryRun)} · 保证金 ${fmtTgUsd(totalMargin)} · 浮盈 ${fmtTgSignedUsd(totalUpnl)}`,
    ),
    theme === 'bar'
      ? richButtonRow([
          { text: `${snaps.length} 仓 · ${fmtTgUsd(totalMargin)}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          {
            text: `浮盈 ${fmtTgSignedUsd(totalUpnl)}`,
            ...(upnlStyle ? { style: upnlStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          ...(v4?.brakeActive && v4BrakeText
            ? [{ text: `⚠️ ${v4BrakeText}`, style: 'danger' as const, callback_data: TELEGRAM_NOOP_CALLBACK }]
            : pending.length > 0
              ? [{ text: `${pending.length} 挂单`, callback_data: TELEGRAM_NOOP_CALLBACK }]
              : []),
        ])
      : null,
    v4ContextLines.length > 0 ? richQuote(v4ContextLines) : null,
    summaryTable,
    richDivider(),
    ...detailBlocks,
    pendingBlock ? richDivider() : null,
    pendingBlock,
    theme === 'bar'
      ? richButtonRow([
          { text: '回总览 →', style: 'link', callback_data: 'tab:overview' },
          { text: '看成交 →', style: 'link', callback_data: 'tab:trades' },
        ])
      : null,
    richFooter(`更新 ${timeText} · 点击单行展开止盈止损`),
  ]);

  return { text, richMessage, replyMarkup: inlineMarkup(keyboard) };
}

/** 2.5 多机赛马对比（3 个原生原地切换 Tab：收益榜 / 持仓对比 / 模型表现） */
async function renderRace(deps: TelegramBotDeps, tab: RaceTabKey = 'pnl'): Promise<InlineView> {
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);

  const tabRow: TelegramInlineButton[] = [
    { text: '收益榜', callback_data: 'race:pnl', ...(tab === 'pnl' ? { style: 'primary' as const } : {}) },
    { text: '持仓对比', callback_data: 'race:pos', ...(tab === 'pos' ? { style: 'primary' as const } : {}) },
    { text: '模型表现', callback_data: 'race:models', ...(tab === 'models' ? { style: 'primary' as const } : {}) },
  ];
  const navRow: TelegramInlineButton[] = [
    { text: '🔄 刷新', callback_data: `race:${tab}` },
    { text: '🤖 列表', callback_data: 'traders:refresh' },
    { text: '📊 回总览', callback_data: 'tab:overview' },
  ];
  const markup = inlineMarkup([tabRow, navRow]);

  if (list.length === 0) {
    return renderNoTelegramEnabledView('🏁 多机赛马', timeText, [tabRow]);
  }

  const theme = getTelegramRichTheme();
  const rows = await collectLiveTraderMetrics(deps, list);
  const nameMap = tgDisambiguatedBotNames(
    rows.map((r) => ({ id: r.trader.id, name: r.trader.name })),
    10,
  );
  const tinyNameMap = tgDisambiguatedBotNames(
    rows.map((r) => ({ id: r.trader.id, name: r.trader.name })),
    8,
  );
  const runningCount = rows.filter((r) => r.running).length;
  const liveRows = rows.filter((r) => r.isLive).sort((a, b) => b.returnPct - a.returnPct || a.trader.id - b.trader.id);
  const paperRows = rows.filter((r) => !r.isLive).sort((a, b) => b.returnPct - a.returnPct || a.trader.id - b.trader.id);
  const rankedRows = [...liveRows, ...paperRows];

  if (tab === 'pos') {
    const openEntries = rankedRows.flatMap((r) =>
      r.positionSnapshots.map((s) => ({
        bot: tinyNameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name),
        isLive: r.isLive,
        snap: s,
      })),
    );
    const pendingEntries = rankedRows.flatMap((r) =>
      r.pendingPositions.map((p) => ({
        bot: tinyNameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name),
        pos: p,
      })),
    );
    const totalMargin = openEntries.reduce((s, e) => s + positionMarginUsd(e.snap.pos), 0);

    const openTable =
      openEntries.length > 0
        ? richDataTable(
            [
              { text: '机器人', align: 'left' },
              { text: '标的', align: 'left' },
              { text: '保证金', align: 'right' },
              { text: '浮盈', align: 'right' },
            ],
            openEntries.slice(0, 14).map((e) => [
              e.isLive ? `⚡ ${e.bot}` : e.bot,
              `${e.snap.isLong ? '▲' : '▼'} ${e.snap.symShort}`,
              fmtTgUsd(positionMarginUsd(e.snap.pos)),
              rtThemedPnl(theme, fmtTgSignedUsd(e.snap.upnl), e.snap.upnl),
            ]),
          )
        : null;

    const pendingTable =
      pendingEntries.length > 0
        ? richDataTable(
            [
              { text: '机器人', align: 'left' },
              { text: '挂单', align: 'left' },
              { text: '价格', align: 'right' },
              { text: '止盈', align: 'right' },
            ],
            pendingEntries.slice(0, 12).map((e) => [
              e.bot,
              `${e.pos.side === 'long' ? '▲' : '▼'} ${tgShortSymbol(e.pos.symbol)}`,
              fmtTgPrice(e.pos.entry_price),
              e.pos.take_profit && e.pos.take_profit > 0
                ? fmtTgPrice(e.pos.take_profit)
                : theme === 'pills'
                  ? rtPill('追踪', 'primary')
                  : '追踪',
            ]),
          )
        : null;

    const fallbackLines = [
      `<b>🏁 全站持仓对比</b> · ${openEntries.length} 仓 / ${pendingEntries.length} 挂单`,
      `占用保证金 <b>${fmtTgUsd(totalMargin)}</b> · ${timeTag}`,
      '',
      openEntries.length > 0
        ? tgCard(
            openEntries.slice(0, 10).map(
              (e) =>
                `${escapeTelegramHtml(e.bot)} · ${e.snap.isLong ? '▲' : '▼'} <b>${escapeTelegramHtml(e.snap.symShort)}</b> · 保 ${fmtTgUsd(positionMarginUsd(e.snap.pos))} · <b>${fmtTgSignedUsd(e.snap.upnl)}</b>`,
            ),
          )
        : tgCard(['☕ 当前全部机器人均为空仓']),
    ];

    const totalUpnlAll = openEntries.reduce((s, e) => s + e.snap.upnl, 0);
    const totalUpnlStyle = tgPnlButtonStyle(totalUpnlAll);
    const richMessage = buildRichMessage([
      richHeading(`🏁 全站持仓对比 · ${openEntries.length} 仓`),
      richParagraph(
        `占用保证金 ${fmtTgUsd(totalMargin)} · 限价挂单 ${pendingEntries.length} 笔`,
      ),
      theme === 'bar'
        ? richButtonRow([
            { text: `${openEntries.length} 仓 · ${fmtTgUsd(totalMargin)}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
            ...(openEntries.length > 0
              ? [
                  {
                    text: `合浮 ${fmtTgSignedUsd(totalUpnlAll)}`,
                    ...(totalUpnlStyle ? { style: totalUpnlStyle } : {}),
                    callback_data: TELEGRAM_NOOP_CALLBACK,
                  },
                ]
              : []),
            { text: `挂单 ${pendingEntries.length}`, callback_data: TELEGRAM_NOOP_CALLBACK },
          ])
        : null,
      openTable ?? richParagraph('☕ 当前全部机器人均为空仓。'),
      openTable && pendingTable ? richDivider() : null,
      pendingTable,
      richFooter(`更新 ${timeText} · 便于一眼发现同向扎堆仓位`),
    ]);

    return { text: fallbackLines.join('\n'), richMessage, replyMarkup: markup };
  }

  if (tab === 'models') {
    const modelRows = rankedRows.map((r) => {
      const bot = tinyNameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name);
      const aiNative = isAiNative(r.trader.mode);
      let cycles = 0;
      let avgLatencyMs: number | null = null;
      let totalCost = 0;
      let skipTotal = 0;
      if (aiNative) {
        const summaries = aiTrajectories.listSummaries(r.trader.id, { limit: 200 });
        cycles = summaries.length;
        const lats = summaries
          .map((s) => s.latencyMs)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
        avgLatencyMs = lats.length > 0 ? lats.reduce((a, b) => a + b, 0) / lats.length : null;
        totalCost = summaries.reduce((s, x) => s + (typeof x.costUsd === 'number' && Number.isFinite(x.costUsd) ? x.costUsd : 0), 0);
        try {
          skipTotal = aiSkippedOutcomes.summarize(r.trader.id).total;
        } catch {
          skipTotal = 0;
        }
      }
      return { r, bot, aiNative, cycles, avgLatencyMs, totalCost, skipTotal };
    });

    const perfTable = richDataTable(
      [
        { text: '机器人', align: 'left' },
        { text: '轮次', align: 'right' },
        { text: '均速', align: 'right' },
        { text: '费用', align: 'right' },
      ],
      modelRows.slice(0, 10).map((x) => {
        if (x.r.trader.mode === 'quant' || x.r.trader.mode === 'portfolio_quant') {
          return [
            x.bot,
            x.r.trader.mode === 'portfolio_quant' ? x.r.modelTag.tiny : '纯量化',
            '0ms',
            theme === 'pills' ? rtPill('免费', 'success') : '免费',
          ];
        }
        if (!x.aiNative) {
          return [`${x.r.isLive ? '⚡ ' : ''}${x.bot}`, '托管', '—', '—'];
        }
        const costText = fmtCostCompact(x.totalCost, x.r.modelTag.isFree, x.cycles > 0);
        return [
          x.bot,
          `${x.cycles}`,
          fmtLatencyCompact(x.avgLatencyMs),
          theme === 'pills' && x.r.modelTag.isFree ? rtPill(costText, 'success') : costText,
        ];
      }),
    );

    const qualityDetails = richDetails('📊 成交胜率与观望记录', [
      richDataTable(
        [
          { text: '机器人', align: 'left' },
          { text: '成交 / 胜率', align: 'right' },
          { text: '放弃考察', align: 'right' },
        ],
        modelRows.slice(0, 10).map((x) => [
          x.bot,
          x.r.stats.totalTrades > 0
            ? `${x.r.stats.totalTrades}笔 · ${x.r.stats.winRatePercent.toFixed(0)}%`
            : '0 笔',
          x.aiNative ? `${x.skipTotal} 次` : '—',
        ]),
      ),
    ]);

    const fallbackLines = [
      `<b>🏁 模型表现横评</b> · ${timeTag}`,
      tgCard(
        modelRows.slice(0, 8).map((x) =>
          x.aiNative
            ? `${escapeTelegramHtml(x.bot)} · ${x.cycles}轮 · 均 ${fmtLatencyCompact(x.avgLatencyMs)} · ${fmtCostCompact(x.totalCost, x.r.modelTag.isFree, x.cycles > 0)}`
            : `${escapeTelegramHtml(x.bot)} · ${escapeTelegramHtml(x.r.modelTag.label)}`,
        ),
      ),
    ];

    const richMessage = buildRichMessage([
      richHeading('🏁 模型表现横评'),
      richParagraph(`近 200 轮决策节奏与 API 费用 · ${runningCount}/${rows.length} 运行中`),
      perfTable,
      qualityDetails,
      richFooter(`更新 ${timeText} · 免费通道标「免费」，未录入定价标「未计价」`),
    ]);

    return { text: fallbackLines.join('\n'), richMessage, replyMarkup: markup };
  }

  // 默认 Tab：收益榜 (`race:pnl`)
  const posCell = (r: LiveTraderMetric): string => {
    const o = r.openPositions.length;
    const p = r.pendingPositions.length;
    if (o > 0 && p > 0) return `${o}·${p}挂`;
    if (o > 0) return `${o}仓`;
    if (p > 0) return `${p}挂`;
    return '空仓';
  };

  let paperRank = 0;
  const boardTable = richDataTable(
    [
      { text: '机器人', align: 'left' },
      { text: '净值', align: 'right' },
      { text: '收益', align: 'right' },
      { text: '仓位', align: 'right' },
    ],
    rankedRows.slice(0, 10).map((r) => {
      const label = tinyNameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name);
      const prefix = r.isLive ? '⚡ ' : `${++paperRank}. `;
      return [
        `${prefix}${label}`,
        rtBold(fmtTgUsd(r.equity)),
        rtThemedPnl(theme, fmtTgSignedPct(r.returnPct, 1), r.returnPct, { eps: 0.05 }),
        posCell(r),
      ];
    }),
  );

  const detailTable = richDetails('📌 模型与盈亏明细', [
    richDataTable(
      [
        { text: '机器人', align: 'left' },
        { text: '模型', align: 'left' },
        { text: '累计 / 浮盈', align: 'right' },
      ],
      rankedRows.slice(0, 10).map((r) => [
        nameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name),
        r.modelTag.tiny,
        `${fmtTgSignedUsd(r.totalPnl)} / ${fmtTgSignedUsd(r.unrealizedPnl)}`,
      ]),
    ),
  ]);

  const leader = paperRows[0] ?? liveRows[0];
  const leaderHint = leader
    ? ` · 领跑 ${fmtTgSignedPct(leader.returnPct, 1)}`
    : '';
  const fallbackLines = [
    `<b>🏁 收益赛马榜</b>${leaderHint}`,
    `${runningCount}/${rows.length} 运行中 · 实盘 ${liveRows.length} · 模拟 ${paperRows.length} · ${timeTag}`,
    '',
    tgCard(
      rankedRows.slice(0, 8).map((r) => {
        const label = nameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name);
        return `${r.isLive ? '⚡' : '🧪'} <b>${escapeTelegramHtml(label)}</b> · ${fmtTgUsd(r.equity)} (${fmtTgSignedPct(r.returnPct, 1)}) · ${posCell(r)}`;
      }),
    ),
  ];

  const liveMain = liveRows[0];
  const liveStyle = liveMain ? tgPnlButtonStyle(liveMain.returnPct, 0.05) : undefined;
  const leadPaper = paperRows[0];
  const leadStyle = leadPaper ? tgPnlButtonStyle(leadPaper.returnPct, 0.05) : undefined;
  const richMessage = buildRichMessage([
    richHeading(`🏁 收益赛马榜${leaderHint}`),
    richParagraph(`${runningCount}/${rows.length} 运行中 · 实盘 ${liveRows.length} · 模拟 ${paperRows.length}`),
    theme === 'bar'
      ? richButtonRow([
          { text: `运行 ${runningCount}/${rows.length}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          ...(liveMain
            ? [
                {
                  text: `实盘 ${fmtTgSignedPct(liveMain.returnPct, 1)}`,
                  ...(liveStyle ? { style: liveStyle } : {}),
                  callback_data: TELEGRAM_NOOP_CALLBACK,
                },
              ]
            : []),
          ...(leadPaper
            ? [
                {
                  text: `模拟#1 ${fmtTgSignedPct(leadPaper.returnPct, 1)}`,
                  ...(leadStyle ? { style: leadStyle } : {}),
                  callback_data: TELEGRAM_NOOP_CALLBACK,
                },
              ]
            : []),
        ])
      : null,
    boardTable,
    detailTable,
    theme === 'bar'
      ? richButtonRow([
          { text: '持仓对比 →', style: 'link', callback_data: 'race:pos' },
          { text: '模型表现 →', style: 'link', callback_data: 'race:models' },
        ])
      : null,
    richFooter(`更新 ${timeText} · ⚡ 为实盘，序号为模拟盘按收益率排序`),
  ]);

  return { text: fallbackLines.join('\n'), richMessage, replyMarkup: markup };
}

/** 3. 交易诊断（单机器人聚焦，KPI 表 + 洞察引用 + 折叠归因/剧本/反事实） */
async function renderDiagnostics(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return renderNoTelegramEnabledView('🩺 交易诊断', timeText);
  }

  const running = deps.manager.isRunning(focused.id);
  const st = deps.manager.statusOf(focused.id);
  const botIcon = tgBotStatusIcon(st, running, focused.dryRun === false);
  const report = buildTradeQualityReport(focused.id);
  const { summary, byCloseReason, byPlaybook, counterfactualSummary, insights } = report;
  const pfMeta = tgPfGradeMeta(summary.profitFactor, summary.totalTrades);
  const feeMeta = tgFeeDragMeta(summary.feeDragPct);

  const lines: string[] = [
    `${pfMeta.emoji} <b>${escapeTelegramHtml(focused.name)} · 交易诊断</b> (${pfMeta.label})`,
    `${botIcon} ${tgAccountTag(focused.dryRun)} · ${tgModeLabel(focused.mode)} · ${timeTag}`,
    '',
  ];

  if (summary.totalTrades === 0) {
    lines.push(tgCard(['☕ 暂无已平仓样本，成交后自动生成诊断']));
  } else {
    lines.push(
      tgCard([
        `💰 净利  <b>${fmtTgSignedUsd(summary.netPnl)}</b> (共 ${summary.totalTrades} 笔)`,
        `🎯 胜率  <b>${summary.winRatePct.toFixed(1)}%</b> ${tgProgressBar(summary.winRatePct, 10)} (${summary.wins}胜 ${summary.losses}负)`,
        `⚖️ 盈亏  <b>${summary.payoffRatio.toFixed(2)}:1</b> · PF <b>${summary.profitFactor.toFixed(2)}</b>`,
        `${feeMeta.emoji} 费用  <b>${fmtTgUsd(summary.totalFee)}</b> (吞噬 ${summary.feeDragPct.toFixed(1)}% · ${feeMeta.label})`,
      ]),
    );
  }

  const notes: string[] = [];
  const plainInsights: string[] = [];
  const topLeak = byCloseReason.find((r) => r.isLeak);
  if (topLeak) {
    notes.push(
      `🕳️ 漏水口  <b>${escapeTelegramHtml(topLeak.label)}</b> (${topLeak.count}笔 · ${fmtTgSignedUsd(topLeak.netPnl)})`,
    );
    plainInsights.push(
      `🕳️ 最大漏水口：${topLeak.label} (${topLeak.count}笔 · ${fmtTgSignedUsd(topLeak.netPnl)})`,
    );
  }
  if (counterfactualSummary.evaluatedCount > 0) {
    notes.push(
      `🧭 反事实  躲坑 <b>${counterfactualSummary.savedLossCount}</b> · 早下车 <b>${counterfactualSummary.cutWinnerCount}</b> · 中性 ${counterfactualSummary.neutralCount}`,
    );
    const cfParts: string[] = [];
    if ((counterfactualSummary.stopLossEvaluated ?? 0) > 0) {
      cfParts.push(
        `真止损 躲${counterfactualSummary.stopLossSavedLoss ?? 0}/早${counterfactualSummary.stopLossCutWinner ?? 0}`,
      );
    }
    if ((counterfactualSummary.trailStopEvaluated ?? 0) > 0) {
      cfParts.push(
        `移动锁盈 躲${counterfactualSummary.trailStopSavedLoss ?? 0}/早${counterfactualSummary.trailStopCutWinner ?? 0}`,
      );
    }
    if (counterfactualSummary.modelCloseEvaluated > 0) {
      cfParts.push(
        `AI平 躲${counterfactualSummary.modelCloseSavedLoss}/早${counterfactualSummary.modelCloseCutWinner}`,
      );
    }
    if (cfParts.length > 0) {
      notes.push(`   └ ${cfParts.join(' · ')}`);
    }
  }
  for (const ins of insights.slice(0, 3)) {
    const icon = ins.level === 'bad' ? '🚨' : ins.level === 'good' ? '✨' : '⚠️';
    notes.push(`${icon} ${escapeTelegramHtml(ins.title)}`);
    plainInsights.push(`${icon} ${ins.title}`);
  }
  if (notes.length > 0) {
    lines.push('', tgSection('🔎 重点观察'), tgCard(notes));
  }

  let skippedSummary: ReturnType<typeof aiSkippedOutcomes.summarize> | null = null;
  if (isAiNative(focused.mode)) {
    try {
      const s = aiSkippedOutcomes.summarize(focused.id);
      if (s.total > 0) skippedSummary = s;
    } catch {
      skippedSummary = null;
    }
  }

  const reasonDetails =
    byCloseReason.length > 0
      ? richDetails('📌 按平仓原因拆解', [
          richDataTable(
            [
              { text: '原因', align: 'left' },
              { text: '笔数', align: 'right' },
              { text: '净盈亏', align: 'right' },
            ],
            byCloseReason.slice(0, 8).map((r) => [
              r.isLeak ? `🕳️ ${r.label}` : r.label,
              `${r.count}`,
              rtBold(fmtTgSignedUsd(r.netPnl)),
            ]),
          ),
        ])
      : null;

  const playbookDetails =
    byPlaybook && byPlaybook.length > 0
      ? richDetails('🏷️ 策略剧本归因', [
          richDataTable(
            [
              { text: '剧本', align: 'left' },
              { text: '胜率', align: 'right' },
              { text: '净盈亏', align: 'right' },
            ],
            byPlaybook.slice(0, 8).map((pb) => [
              pb.label,
              `${pb.winRate.toFixed(0)}% (${pb.trades})`,
              rtBold(fmtTgSignedUsd(pb.netPnl)),
            ]),
          ),
        ])
      : null;

  const cfRows: Array<[string, string] | null> = [];
  if (counterfactualSummary.evaluatedCount > 0) {
    cfRows.push([
      '平仓复盘',
      `躲坑 ${counterfactualSummary.savedLossCount} · 早下车 ${counterfactualSummary.cutWinnerCount} · 中性 ${counterfactualSummary.neutralCount}`,
    ]);
    if ((counterfactualSummary.stopLossEvaluated ?? 0) > 0) {
      cfRows.push([
        '硬止损',
        `躲 ${counterfactualSummary.stopLossSavedLoss ?? 0} / 早 ${counterfactualSummary.stopLossCutWinner ?? 0}`,
      ]);
    }
    if ((counterfactualSummary.trailStopEvaluated ?? 0) > 0) {
      cfRows.push([
        '移动锁盈',
        `躲 ${counterfactualSummary.trailStopSavedLoss ?? 0} / 早 ${counterfactualSummary.trailStopCutWinner ?? 0}`,
      ]);
    }
    if (counterfactualSummary.modelCloseEvaluated > 0) {
      cfRows.push([
        'AI 主动平',
        `躲 ${counterfactualSummary.modelCloseSavedLoss} / 早 ${counterfactualSummary.modelCloseCutWinner}`,
      ]);
    }
  }
  if (skippedSummary) {
    const evalDone = skippedSummary.dodgedLoss + skippedSummary.missedWinner + skippedSummary.neutral;
    cfRows.push([
      '放弃考察',
      evalDone > 0
        ? `共 ${skippedSummary.total} · 躲 ${skippedSummary.dodgedLoss} / 踏空 ${skippedSummary.missedWinner}`
        : `共 ${skippedSummary.total} 次（待 +4h 回填）`,
    ]);
  }
  const cfDetails = cfRows.length > 0 ? richDetails('🧭 反事实复盘', [richKvTable(cfRows)]) : null;

  const theme = getTelegramRichTheme();
  const netDiagStyle = tgPnlButtonStyle(summary.netPnl);
  const richMessage = buildRichMessage([
    richHeading(`${pfMeta.emoji} ${focused.name} · 交易诊断`),
    richParagraph(`${botIcon} ${tgAccountTag(focused.dryRun)} · ${tgModeLabel(focused.mode)} · 评级 ${pfMeta.label}`),
    theme === 'bar' && summary.totalTrades > 0
      ? richButtonRow([
          { text: `评级 ${pfMeta.label}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          {
            text: `净利 ${fmtTgSignedUsd(summary.netPnl)}`,
            ...(netDiagStyle ? { style: netDiagStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          { text: `胜率 ${summary.winRatePct.toFixed(1)}%`, callback_data: TELEGRAM_NOOP_CALLBACK },
        ])
      : null,
    summary.totalTrades === 0
      ? richParagraph('☕ 暂无已平仓样本，成交后自动生成诊断。')
      : richKvTable([
          [
            '累计净利',
            [rtThemedPnl(theme, fmtTgSignedUsd(summary.netPnl), summary.netPnl, { dotOnBar: false }), ` (${summary.totalTrades}笔)`],
          ],
          ['胜率', [rtBold(`${summary.winRatePct.toFixed(1)}%`), ` · ${summary.wins}胜 ${summary.losses}负`]],
          ['盈亏比 · PF', [rtBold(`${summary.payoffRatio.toFixed(2)}:1`), ` · PF ${summary.profitFactor.toFixed(2)}`]],
          [
            '手续费',
            [rtBold(fmtTgUsd(summary.totalFee)), ` (${summary.feeDragPct.toFixed(1)}% · ${feeMeta.label})`],
          ],
        ]),
    plainInsights.length > 0 ? richQuote(plainInsights) : null,
    reasonDetails || playbookDetails || cfDetails ? richDivider() : null,
    reasonDetails,
    playbookDetails,
    cfDetails,
    richFooter(`更新 ${timeText} · 展开下方查看归因明细`),
  ]);

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, focused.id, 'diag'),
    [
      { text: '🔄 刷新', callback_data: 'diag:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📋 成交', callback_data: 'tab:trades' },
    ],
  ];

  return { text: lines.join('\n'), richMessage, replyMarkup: inlineMarkup(keyboard) };
}

/** 4. 最近成交（单机器人聚焦，最新 8 笔原生 4 列账本表 + 折叠手续费与剧本明细） */
async function renderRecentTrades(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return renderNoTelegramEnabledView('📋 最近成交', timeText);
  }

  const running = deps.manager.isRunning(focused.id);
  const st = deps.manager.statusOf(focused.id);
  const botIcon = tgBotStatusIcon(st, running, focused.dryRun === false);
  const top = tradeStore.list(focused.id, 8);

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, focused.id, 'trades'),
    [
      { text: '🔄 刷新', callback_data: 'trades:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📈 持仓', callback_data: 'tab:positions' },
    ],
  ];

  if (top.length === 0) {
    return {
      text: [
        `<b>📋 ${escapeTelegramHtml(focused.name)} · 最近成交</b>`,
        `${botIcon} ${tgAccountTag(focused.dryRun)} · ${timeTag}`,
        '',
        tgCard(['☕ 暂无已平仓记录']),
      ].join('\n'),
      richMessage: buildRichMessage([
        richHeading(`📋 ${focused.name} · 最近成交`),
        richParagraph(`${botIcon} ${tgAccountTag(focused.dryRun)} · ☕ 暂无已平仓记录`),
        richFooter(`更新 ${timeText}`),
      ]),
      replyMarkup: inlineMarkup(keyboard),
    };
  }

  const sumNet = top.reduce((s, tr) => s + tr.netPnl, 0);
  const sumFee = top.reduce((s, tr) => s + (tr.fee ?? 0), 0);
  const wins = top.filter((tr) => tr.netPnl > 0).length;
  const losses = top.length - wins;

  const cards = top.slice(0, 6).map((tr) => {
    const symShort = tgShortSymbol(tr.symbol);
    const isLong = tr.side === 'long';
    const outcome = tgCloseOutcomeMeta(tr.closeReason, tr.netPnl);
    // `tr.fee` 入库时已是双边总手续费（entryFee + exitFee）
    const totalFee = tr.fee ?? 0;
    const closedShort = fmtTgShortTime(tr.closedAt);
    return tgCard([
      `${outcome.emoji} <b>${escapeTelegramHtml(symShort)}</b> ${tgDirLabel(isLong)} ${tr.leverage}x · <b>${fmtTgSignedUsd(tr.netPnl)}</b>`,
      `${escapeTelegramHtml(outcome.label)} · 费 ${fmtTgUsd(totalFee)} · ${escapeTelegramHtml(closedShort)}`,
    ]);
  });

  const text = [
    `<b>📋 ${escapeTelegramHtml(focused.name)} · 最近成交 (近 ${top.length} 笔)</b>`,
    `${botIcon} ${tgAccountTag(focused.dryRun)} · 合计 <b>${fmtTgSignedUsd(sumNet)}</b> · ${wins}胜 ${losses}负`,
    '',
    cards.join('\n\n'),
  ].join('\n');

  const theme = getTelegramRichTheme();
  const ledgerTable = richDataTable(
    [
      { text: '标的', align: 'left' },
      { text: '结果', align: 'left' },
      { text: '净盈亏', align: 'right' },
      { text: '时间', align: 'right' },
    ],
    top.map((tr) => {
      const symShort = tgShortSymbol(tr.symbol);
      const outcome = tgCloseOutcomeMeta(tr.closeReason, tr.netPnl);
      const shortLabel = tgCompactCloseLabel(tr.closeReason, tr.netPnl);
      return [
        `${tr.side === 'long' ? '▲' : '▼'} ${symShort}`,
        `${outcome.emoji} ${shortLabel}`,
        rtThemedPnl(theme, fmtTgSignedUsd(tr.netPnl), tr.netPnl),
        fmtTgShortTime(tr.closedAt),
      ];
    }),
  );

  const feeDetails = richDetails(`🧾 手续费与明细（合计 ${fmtTgUsd(sumFee)}）`, [
    richDataTable(
      [
        { text: '标的', align: 'left' },
        { text: '原因 / 剧本', align: 'left' },
        { text: '费用', align: 'right' },
      ],
      top.map((tr) => {
        const outcome = tgCloseOutcomeMeta(tr.closeReason, tr.netPnl);
        const pb = tgPlaybookLabel((tr as { playbook?: string | null }).playbook);
        return [
          `${tgShortSymbol(tr.symbol)} ${tr.leverage}x`,
          pb ? `${outcome.label} · ${pb}` : outcome.label,
          fmtTgUsd(tr.fee ?? 0),
        ];
      }),
    ),
  ]);

  const sumStyle = tgPnlButtonStyle(sumNet);
  const richMessage = buildRichMessage([
    richHeading(`📋 ${focused.name} · 成交 ${fmtTgSignedUsd(sumNet)}`),
    richParagraph(`${botIcon} ${tgAccountTag(focused.dryRun)} · 近 ${top.length} 笔 · ${wins}胜 ${losses}负`),
    theme === 'bar'
      ? richButtonRow([
          { text: `近 ${top.length} 笔`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          {
            text: `合计 ${fmtTgSignedUsd(sumNet)}`,
            ...(sumStyle ? { style: sumStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          { text: `${wins}胜 ${losses}负`, callback_data: TELEGRAM_NOOP_CALLBACK },
        ])
      : null,
    ledgerTable,
    feeDetails,
    richFooter(`更新 ${timeText} · 净盈亏已扣双边手续费`),
  ]);

  return { text, richMessage, replyMarkup: inlineMarkup(keyboard) };
}

/** 5. 今日简报（单机器人聚焦，原生 KPI 表 + 按需深色简报图按钮） */
async function renderTodayReport(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return renderNoTelegramEnabledView('☀️ 今日简报', timeText);
  }

  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  if (!m) {
    return {
      text: [`<b>☀️ 今日简报</b> · ${timeTag}`, tgCard(['☕ 暂无数据'])].join('\n'),
      richMessage: buildRichMessage([
        richHeading('☀️ 今日简报'),
        richParagraph('☕ 暂无数据'),
        richFooter(`更新 ${timeText}`),
      ]),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const botIcon = tgBotStatusIcon(m.st, m.running, m.isLive);
  const mood = tgTodayMoodEmoji(m.todayNet, m.todayTrades.length, m.openPositions.length);
  const retIcon = tgReturnEmoji(m.returnPct);
  const v4 = isPortfolioQuant(m.trader.mode) ? readV4TelegramSnapshot(m.trader) : null;
  const v4Meta = resolveV4CardMeta(v4);
  const v4BrakeText = v4 ? formatV4BrakeText(v4.brakeLabel, v4.brakeScale) : null;
  const v4RegimeEmoji = v4Meta.regimeEmoji;
  const v4ExecParts: string[] = [];
  if (v4?.makerFillRatePct !== null && v4?.makerFillRatePct !== undefined) {
    v4ExecParts.push(`挂单率 ${v4.makerFillRatePct.toFixed(2)}%`);
  }
  if (v4?.estimatedFeeSavedUsd !== null && v4?.estimatedFeeSavedUsd !== undefined && v4.estimatedFeeSavedUsd > 0.005) {
    v4ExecParts.push(`省费 ${fmtTgUsd(v4.estimatedFeeSavedUsd)}`);
  }
  const floatIcon =
    m.openPositions.length === 0
      ? '☕'
      : m.unrealizedPnl > 0.005
        ? '🌊'
        : m.unrealizedPnl < -0.005
          ? '🟠'
          : '⚖️';

  const cardLines: string[] = [];
  if (m.todayTrades.length > 0) {
    cardLines.push(
      `${mood} 今日  <b>${fmtTgSignedUsd(m.todayNet)}</b> (${m.todayTrades.length}笔 · 胜率 ${m.todayWinRatePct}%)`,
    );
    cardLines.push(`💎 费用  <b>${fmtTgUsd(m.todayFee)}</b> · 当前持仓 ${m.openPositions.length} 笔`);
  } else {
    cardLines.push(
      `${mood} 今日  <b>$0.00</b> · ${m.openPositions.length > 0 ? `暂无平仓 (持仓 ${m.openPositions.length} 笔)` : '暂无平仓 · 当前空仓'}`,
    );
  }
  cardLines.push(`💰 净值  <b>${fmtTgUsd(m.equity)}</b> (${retIcon} ${fmtTgSignedPct(m.returnPct, 1)})`);
  cardLines.push(
    `${floatIcon} 浮盈  <b>${fmtTgSignedUsd(m.unrealizedPnl)}</b> · 累计 ${fmtTgSignedUsd(m.totalPnl)}`,
  );
  if (v4) {
    if (v4.regimeLabel) {
      cardLines.push(
        `${v4RegimeEmoji} 姿态  <b>${escapeTelegramHtml(v4.regimeLabel)}</b>${v4.postureSummary ? ` · ${escapeTelegramHtml(v4.postureSummary)}` : ''}`,
      );
    } else {
      cardLines.push(`🏛️ 档位  <b>${escapeTelegramHtml(v4.profileLabel)}</b>`);
    }
    cardLines.push(`🧩 ${v4Meta.engineLabel}  ${escapeTelegramHtml(v4.sleevesSummary)}`);
    if (v4Meta.crisisActive) {
      cardLines.push('🛡️ 错向贝塔护盾触发');
    }
    if (v4.brakeActive && v4BrakeText) {
      cardLines.push(`⚠️ 制动  <b>${escapeTelegramHtml(v4BrakeText)}</b>`);
    }
    if (v4ExecParts.length > 0) {
      cardLines.push(`⚡ 挂单  ${escapeTelegramHtml(v4ExecParts.join(' · '))}`);
    }
    if (v4.openAccruedFundingUsd !== null) {
      cardLines.push(`🏦 未结资金费  <b>${fmtTgSignedUsd(v4.openAccruedFundingUsd)}</b>`);
    }
  }

  const text = [
    `<b>☀️ ${escapeTelegramHtml(m.trader.name)} · 今日 ${fmtTgSignedUsd(m.todayNet)}</b>`,
    `${botIcon} ${tgAccountTag(m.trader.dryRun)} · 00:00 至今 · ${timeTag}`,
    '',
    tgCard(cardLines),
  ].join('\n');

  const theme = getTelegramRichTheme();
  const tdStyle = tgPnlButtonStyle(m.todayNet);
  const flStyle = tgPnlButtonStyle(m.unrealizedPnl);
  const totStyle = tgPnlButtonStyle(m.totalPnl);
  const richMessage = buildRichMessage([
    richHeading(`☀️ ${m.trader.name} · 今日 ${fmtTgSignedUsd(m.todayNet)}`),
    richParagraph(`${botIcon} ${tgAccountTag(m.trader.dryRun)} · 00:00 至今 · ${m.modelTag.label}`),
    theme === 'bar'
      ? richButtonRow([
          {
            text: `今日 ${fmtTgSignedUsd(m.todayNet)}`,
            ...(tdStyle ? { style: tdStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          {
            text: `浮盈 ${fmtTgSignedUsd(m.unrealizedPnl)}`,
            ...(flStyle ? { style: flStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
          {
            text: `累计 ${fmtTgSignedPct(m.returnPct, 1)}`,
            ...(totStyle ? { style: totStyle } : {}),
            callback_data: TELEGRAM_NOOP_CALLBACK,
          },
        ])
      : null,
    richKvTable([
      [
        '今日已实现',
        m.todayTrades.length > 0
          ? [
              rtThemedPnl(theme, fmtTgSignedUsd(m.todayNet), m.todayNet, { dotOnBar: false }),
              ` (${m.todayTrades.length}笔 · ${m.todayWinRatePct}%)`,
            ]
          : '$0.00 · 暂无平仓',
      ],
      m.todayTrades.length > 0 ? ['今日费用', fmtTgUsd(m.todayFee)] : null,
      ['当前净值', [rtBold(fmtTgUsd(m.equity)), ` (${fmtTgSignedPct(m.returnPct, 1)})`]],
      [
        '浮动盈亏',
        m.openPositions.length > 0
          ? [
              rtThemedPnl(theme, fmtTgSignedUsd(m.unrealizedPnl), m.unrealizedPnl, { dotOnBar: false }),
              ` · ${m.openPositions.length}仓`,
            ]
          : '$0.00 · 空仓',
      ],
      ['累计收益', rtThemedPnl(theme, fmtTgSignedUsd(m.totalPnl), m.totalPnl, { dotOnBar: false })],
      v4
        ? [
            '市场姿态',
            v4.regimeLabel
              ? [
                  rtBold(`${v4RegimeEmoji} ${v4.regimeLabel}`),
                  v4.postureSummary ? ` · ${v4.postureSummary}` : '',
                ]
              : rtBold(v4.profileLabel),
          ]
        : null,
      v4 ? [v4Meta.engineKvLabel, v4.sleevesSummary] : null,
      v4Meta.crisisActive
        ? [
            '危机护盾',
            theme === 'pills'
              ? rtPill('🛡️ 错向贝塔护盾触发', 'danger')
              : rtBold('🛡️ 错向贝塔护盾触发'),
          ]
        : null,
      v4?.brakeActive && v4BrakeText
        ? [
            '回撤制动',
            theme === 'pills' ? rtPill(`⚠️ ${v4BrakeText}`, 'danger') : rtBold(`⚠️ ${v4BrakeText}`),
          ]
        : null,
      v4 && v4ExecParts.length > 0 ? ['智能挂单', v4ExecParts.join(' · ')] : null,
      v4 && v4.openAccruedFundingUsd !== null
        ? [
            '持仓未结资金费',
            rtThemedPnl(theme, fmtTgSignedUsd(v4.openAccruedFundingUsd), v4.openAccruedFundingUsd, {
              dotOnBar: false,
            }),
          ]
        : null,
    ]),
    richFooter(`更新 ${timeText} · 点「简报图」可按需生成深色海报`),
  ]);

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, m.trader.id, 'rep'),
    [
      { text: '🔄 刷新', callback_data: 'report:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '🖼 简报图', callback_data: `chart:rep:${m.trader.id}` },
    ],
  ];

  return { text, richMessage, replyMarkup: inlineMarkup(keyboard) };
}

/**
 * 6. 机器人列表（展示全部机器人 + 4 层防误触启停分层）
 *    - 默认浏览态（`manageMode = false`）只放安全只读按钮（一键切换查看），零启停危险按钮；
 *    - 仅当用户主动点击 `[ ⚙️ 启停控制 ]` 进入控制态（`manageMode = true`）才展开启停入口
 *      （启动 `success` 绿 / 停止 `danger` 红），点击后仍强制走「60 秒一次性口令二次确认 + 取消在左」。
 */
async function renderTradersControl(
  deps: TelegramBotDeps,
  options?: { manageMode?: boolean },
): Promise<InlineView> {
  const manageMode = options?.manageMode === true;
  const allTotal = traderStore.list().length;
  const list = listTelegramEnabledTraders();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);

  if (list.length === 0) {
    return renderNoTelegramEnabledView('🤖 机器人列表', timeText);
  }

  const focused = resolveFocusedTrader(deps, list);
  const theme = getTelegramRichTheme();
  const rows = await collectLiveTraderMetrics(deps, list);
  const visible = rows.slice(0, 8);
  const nameMap = tgDisambiguatedBotNames(
    visible.map((r) => ({ id: r.trader.id, name: r.trader.name })),
    10,
  );
  const tinyNameMap = tgDisambiguatedBotNames(
    visible.map((r) => ({ id: r.trader.id, name: r.trader.name })),
    8,
  );
  const runningCount = rows.filter((r) => r.running).length;

  const itemCards: string[] = [];
  const viewButtons: TelegramInlineButton[] = [];
  const manageButtons: TelegramInlineButton[][] = [];

  for (const r of visible) {
    const t = r.trader;
    const isFocused = focused?.id === t.id;
    const botIcon = tgBotStatusIcon(r.st, r.running, r.isLive);
    const retIcon = tgReturnEmoji(r.returnPct);
    const stateSuffix = r.running && r.st === 'running' ? '' : ` · ${traderStatusLabel(r.st)}`;
    const floatSuffix = r.openPositions.length > 0 ? ` (浮 ${fmtTgSignedUsd(r.unrealizedPnl)})` : '';

    const modeLabelLine = isPortfolioQuant(t.mode)
      ? `${tgAccountTag(t.dryRun)} · ${escapeTelegramHtml(r.modelTag.label)} · ${t.cycleIntervalMinutes}m${stateSuffix}`
      : `${tgAccountTag(t.dryRun)} · ${tgModeLabel(t.mode)} · ${escapeTelegramHtml(r.modelTag.label)} · ${t.cycleIntervalMinutes}m${stateSuffix}`;

    itemCards.push(
      tgCard([
        `${botIcon} <b>${escapeTelegramHtml(t.name)}</b>${isFocused ? ' ✦ 当前关注' : ''}`,
        modeLabelLine,
        `💰 <b>${fmtTgUsd(r.equity)}</b> (${retIcon} ${fmtTgSignedPct(r.returnPct, 1)}) · ${r.openPositions.length} 仓${floatSuffix}`,
      ]),
    );

    const short = nameMap.get(t.id) ?? tgShortBotName(t.name);
    viewButtons.push({
      text: isFocused ? `✦ ${short}` : short,
      callback_data: `pick:ov:${t.id}`,
      ...(isFocused ? { style: 'primary' as const } : {}),
    });
    manageButtons.push([
      r.running
        ? { text: `⏸ 停止 ${short}`, callback_data: `ask:stop:${t.id}`, style: 'danger' }
        : { text: `▶ 启动 ${short}`, callback_data: `ask:start:${t.id}`, style: 'success' },
    ]);
  }

  const nextThemeBtnLabel = theme === 'pills' ? '🎨 切D色条' : '🎨 切A胶囊';
  const keyboard: TelegramInlineButton[][] = [];
  if (manageMode) {
    keyboard.push(...manageButtons);
    keyboard.push([
      {
        text: `🔔 订阅管理 (${rows.length}/${allTotal})`,
        callback_data: 'notify:manage',
        style: 'primary',
      },
      { text: nextThemeBtnLabel, callback_data: 'theme:toggle:manage' },
    ]);
    keyboard.push([
      { text: '↩️ 返回列表', callback_data: 'traders:refresh' },
      { text: '🔄 刷新', callback_data: 'traders:manage' },
    ]);
  } else {
    const perRow = viewButtons.length === 4 ? 2 : 3;
    for (let i = 0; i < viewButtons.length; i += perRow) {
      keyboard.push(viewButtons.slice(i, i + perRow));
    }
    keyboard.push([
      ...(rows.length > 1
        ? [{ text: '🏁 赛马', callback_data: 'tab:race' }]
        : [{ text: '📊 回总览', callback_data: 'tab:overview' }]),
      { text: '⚙️ 启停控制', callback_data: 'traders:manage' },
      { text: '🔄 刷新', callback_data: 'traders:refresh' },
    ]);
  }

  const headerTitle = manageMode
    ? `<b>⚙️ 机器人启停控制</b> · ${runningCount}/${rows.length} 运行中`
    : `<b>🤖 机器人列表</b> · ${runningCount}/${rows.length} 运行中`;
  const subHint = manageMode
    ? `🔒 所有启停均需 60 秒内二次确认 · ${timeTag}`
    : `点下方按钮一键切换聚焦 · 启停已收进「⚙️ 启停控制」防误触 · ${timeTag}`;

  const text = [headerTitle, subHint, '', itemCards.join('\n\n')].join('\n');

  const fleetTable = manageMode
    ? richDataTable(
        [
          { text: '机器人', align: 'left' },
          { text: '状态', align: 'left' },
          { text: '仓位', align: 'right' },
          { text: '净值', align: 'right' },
        ],
        visible.map((r) => [
          tinyNameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name),
          r.running ? (r.isLive ? '⚡实盘' : '🧪运行') : `💤${traderStatusLabel(r.st)}`,
          r.openPositions.length > 0 ? rtBold(`${r.openPositions.length}仓`) : '空仓',
          fmtTgUsd(r.equity),
        ]),
      )
    : richDataTable(
        [
          { text: '机器人', align: 'left' },
          { text: '模型', align: 'left' },
          { text: '净值', align: 'right' },
          { text: '收益', align: 'right' },
        ],
        visible.map((r) => {
          const isFocused = focused?.id === r.trader.id;
          const icon = tgBotStatusIcon(r.st, r.running, r.isLive);
          const lbl = tinyNameMap.get(r.trader.id) ?? tgShortBotName(r.trader.name);
          return [
            `${isFocused ? '✦' : icon} ${lbl}`,
            r.modelTag.tiny,
            rtBold(fmtTgUsd(r.equity)),
            rtThemedPnl(theme, fmtTgSignedPct(r.returnPct, 1), r.returnPct, { eps: 0.05 }),
          ];
        }),
      );

  const metaDetails = !manageMode
    ? richDetails('📌 名称、模式与持仓详情', [
        richDataTable(
          [
            { text: '机器人名称', align: 'left' },
            { text: '模式 · 周期', align: 'left' },
            { text: '仓位', align: 'right' },
          ],
          visible.map((r) => [
            r.trader.name,
            `${tgAccountTag(r.trader.dryRun)} · ${r.trader.cycleIntervalMinutes}m`,
            r.openPositions.length > 0
              ? `${r.openPositions.length}仓 (${fmtTgSignedUsd(r.unrealizedPnl)})`
              : r.pendingPositions.length > 0
                ? `${r.pendingPositions.length}挂单`
                : '空仓',
          ]),
        ),
      ])
    : null;

  const richMessage = buildRichMessage([
    richHeading(manageMode ? `⚙️ 启停控制 · ${runningCount}/${rows.length} 运行中` : `🤖 机器人列表 · ${runningCount}/${rows.length} 运行中`),
    richParagraph(
      manageMode
        ? '🔒 绿=启动 · 红=停止 · 每次操作均需 60 秒二次确认'
        : '✦ 为当前关注 · 点下方蓝色/灰色按钮切换，启停已隔离防误触',
    ),
    theme === 'bar'
      ? richButtonRow([
          { text: `运行 ${runningCount}/${rows.length}`, style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
          { text: telegramRichThemeLabel(theme), callback_data: TELEGRAM_NOOP_CALLBACK },
        ])
      : null,
    fleetTable,
    metaDetails,
    richFooter(
      `更新 ${timeText} · 已接入 TG ${rows.length}/${allTotal} 台 · ${telegramRichThemeLabel(theme)}`,
    ),
  ]);

  return { text, richMessage, replyMarkup: inlineMarkup(keyboard) };
}

/* -------------------------------------------------------------------------- */
/*  On-Demand Single-Bot Dark PNG Chart Renderers                              */
/* -------------------------------------------------------------------------- */

async function renderOnDemandOverviewChart(
  deps: TelegramBotDeps,
  traderId: number,
): Promise<{
  photo: Buffer | null;
  caption: string;
  fallbackText: string;
  fallbackRich?: TelegramInputRichMessage;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
} | null> {
  const list = listTelegramEnabledTraders();
  if (!list.some((t) => t.id === traderId)) return null;
  const focused = resolveFocusedTrader(deps, list, traderId);
  if (!focused) return null;

  const timeText = fmtTgShortTime();
  const [m] = await collectLiveTraderMetrics(deps, [focused], { includeSparkline: true });
  if (!m) return null;

  const cardTrader: OverviewCardTrader = {
    id: m.trader.id,
    name: m.trader.name,
    isLive: m.isLive,
    modeLabel: tgModeLabel(m.trader.mode),
    status: m.st,
    statusLabel: traderStatusLabel(m.st),
    running: m.running,
    equity: m.equity,
    totalPnl: m.totalPnl,
    returnPct: m.returnPct,
    unrealizedPnl: m.unrealizedPnl,
    todayNet: m.todayNet,
    todayTrades: m.todayTrades.length,
    openCount: m.openPositions.length,
    winRatePct: m.stats.winRatePercent,
    totalTrades: m.stats.totalTrades,
    sparkline: m.sparkline,
  };

  const photo = await renderSvgToPngAsync(
    buildOverviewCardSvg({
      timeText,
      rollups: [],
      traders: [cardTrader],
    }),
  );

  const retIcon = tgReturnEmoji(m.returnPct);
  const caption = `${retIcon} <b>${escapeTelegramHtml(m.trader.name)} · 净值走势图</b> · <b>${fmtTgUsd(m.equity)}</b> (${fmtTgSignedPct(m.returnPct, 1)})`;
  const textView = await renderOverview(deps, m.trader.id);
  return {
    photo,
    caption,
    fallbackText: textView.text,
    fallbackRich: textView.richMessage,
    replyMarkup: inlineMarkup([
      [{ text: '📊 回到总览', callback_data: `focus:ov:${m.trader.id}`, style: 'primary' }],
    ]),
  };
}

async function renderOnDemandReportChart(
  deps: TelegramBotDeps,
  traderId: number,
): Promise<{
  photo: Buffer | null;
  caption: string;
  fallbackText: string;
  fallbackRich?: TelegramInputRichMessage;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
} | null> {
  const list = listTelegramEnabledTraders();
  if (!list.some((t) => t.id === traderId)) return null;
  const focused = resolveFocusedTrader(deps, list, traderId);
  if (!focused) return null;

  const timeText = fmtTgShortTime();
  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  if (!m) return null;

  const item: DailyReportCardItem = {
    id: m.trader.id,
    name: m.trader.name,
    isLive: m.isLive,
    modeLabel: tgModeLabel(m.trader.mode),
    status: m.st,
    statusLabel: traderStatusLabel(m.st),
    running: m.running,
    periodNet: m.todayNet,
    periodTrades: m.todayTrades.length,
    periodWinRatePct: m.todayWinRatePct,
    periodFee: m.todayFee,
    equity: m.equity,
    totalPnl: m.totalPnl,
    returnPct: m.returnPct,
    openCount: m.openPositions.length,
  };

  const photo = await renderSvgToPngAsync(
    buildDailyReportCardSvg({
      title: `${m.trader.name} · 今日简报`,
      periodLabel: '今日已实现净盈亏',
      periodBadge: '00:00 至今',
      timeText,
      items: [item],
    }),
  );

  const caption = `☀️ <b>${escapeTelegramHtml(m.trader.name)} · 今日简报图</b> · 今日 ${fmtTgSignedUsd(m.todayNet)} · 净值 ${fmtTgUsd(m.equity)}`;
  const textView = await renderTodayReport(deps, m.trader.id);
  return {
    photo,
    caption,
    fallbackText: textView.text,
    fallbackRich: textView.richMessage,
    replyMarkup: inlineMarkup([
      [{ text: '☀️ 回到简报', callback_data: `focus:rep:${m.trader.id}`, style: 'primary' }],
    ]),
  };
}

/* -------------------------------------------------------------------------- */
/*  Controller (Long-Polling + Update Dispatcher)                              */
/* -------------------------------------------------------------------------- */

interface PendingConfirmation {
  action: 'start' | 'stop';
  traderId: number;
  expiresAtMs: number;
}

export class TelegramBotController {
  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private offset = 0;
  private commandsSyncedToken = '';
  private unsubConfig: (() => void) | null = null;
  private readonly pendingConfirmations = new Map<string, PendingConfirmation>();

  constructor(
    private readonly notifier: TelegramNotifier,
    private readonly deps: TelegramBotDeps,
  ) {}

  private createConfirmationToken(
    action: 'start' | 'stop',
    traderId: number,
    nowMs: number,
  ): string {
    for (const [k, v] of this.pendingConfirmations) {
      if (v.expiresAtMs <= nowMs) this.pendingConfirmations.delete(k);
    }
    while (this.pendingConfirmations.size >= MAX_PENDING_CONFIRMATIONS) {
      const oldest = this.pendingConfirmations.keys().next().value;
      if (oldest === undefined) break;
      this.pendingConfirmations.delete(oldest);
    }
    const nonce = randomBytes(6).toString('hex');
    this.pendingConfirmations.set(nonce, {
      action,
      traderId,
      expiresAtMs: nowMs + CONFIRM_TTL_MS,
    });
    return nonce;
  }

  private consumeConfirmationToken(
    nonce: string,
    nowMs: number,
  ): { ok: true; entry: PendingConfirmation } | { ok: false; expired: boolean } {
    const entry = this.pendingConfirmations.get(nonce);
    if (!entry) return { ok: false, expired: false };
    this.pendingConfirmations.delete(nonce);
    if (entry.expiresAtMs <= nowMs) return { ok: false, expired: true };
    return { ok: true, entry };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubConfig = this.notifier.onConfigChanged(() => {
      // 配置更新（换 Token 或启用/停用）时立刻打断当前长轮询，立即生效
      this.commandsSyncedToken = '';
      this.abortController?.abort();
    });
    this.loopPromise = this.pollLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.unsubConfig?.();
    this.unsubConfig = null;
    this.abortController?.abort();
    if (this.loopPromise) {
      await this.loopPromise.catch(() => undefined);
      this.loopPromise = null;
    }
  }

  private async ensureCommandsAndWelcome(token: string, chatId: string): Promise<void> {
    if (this.commandsSyncedToken === token) return;
    const res = await this.notifier.callBotApi(token, 'setMyCommands', {
      commands: BOT_COMMANDS,
    });
    if (res.ok) {
      this.commandsSyncedToken = token;
      log.info(`已同步 Telegram 机器人指令菜单（${BOT_COMMANDS.length} 项快捷指令）。`);
    }
    // 每个 chatId 首次接入交互式菜单时自动送出一次底部按钮，后续重启绝不重复打扰
    const bootstrappedFor = settings.get(MENU_BOOTSTRAPPED_KEY) ?? '';
    if (bootstrappedFor !== chatId) {
      const welcome = renderWelcome();
      const sent = await this.notifier.sendInteractiveMessage(
        token,
        chatId,
        welcome.text,
        welcome.replyMarkup,
        welcome.richMessage,
      );
      if (sent.ok) {
        settings.set(MENU_BOOTSTRAPPED_KEY, chatId);
      }
    }
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = 2_000;
    while (this.running) {
      const creds = this.notifier.getCredentials();
      if (!creds.enabled || !creds.token || !creds.chatId) {
        await this.sleepInterruptible(5_000);
        continue;
      }

      try {
        await this.ensureCommandsAndWelcome(creds.token, creds.chatId);
        if (!this.running) break;
        this.abortController = new AbortController();
        const res = await this.notifier.callBotApi<TelegramUpdate[]>(
          creds.token,
          'getUpdates',
          {
            offset: this.offset,
            timeout: POLL_TIMEOUT_SECONDS,
            allowed_updates: ['message', 'callback_query'],
          },
          { timeoutMs: POLL_HTTP_TIMEOUT_MS, signal: this.abortController.signal },
        );

        if (!this.running) break;

        if (!res.ok) {
          if (res.status === 409) {
            log.warn('Telegram 长轮询冲突（HTTP 409，可能有另一实例在轮询同 Token），稍后重试。');
            backoffMs = 8_000;
          } else if (res.error && !res.error.includes('aborted')) {
            log.debug(`Telegram getUpdates 暂不可用：${res.error}`);
            backoffMs = Math.min(20_000, backoffMs * 2);
          }
          await this.sleepInterruptible(backoffMs);
          continue;
        }

        backoffMs = 2_000;
        const updates = Array.isArray(res.result) ? res.result : [];
        for (const upd of updates) {
          if (typeof upd.update_id === 'number' && upd.update_id >= this.offset) {
            this.offset = upd.update_id + 1;
          }
          await this.handleUpdate(upd, creds.token, creds.chatId);
        }
      } catch {
        await this.sleepInterruptible(backoffMs);
      }
    }
  }

  private async sleepInterruptible(ms: number): Promise<void> {
    if (!this.running) return;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  /**
   * 处理单条 Telegram 更新（导出供单测直接调用验证鉴权、单机聚焦、切换与二次确认分支）。
   */
  async handleUpdate(
    update: TelegramUpdate,
    token: string,
    authorizedChatId: string,
    nowSec: number = Math.floor(Date.now() / 1000),
  ): Promise<boolean> {
    if (update.message) {
      const incomingChatId = String(update.message.chat.id);
      if (incomingChatId !== authorizedChatId) return false;
      // 忽略早于 3 分钟的历史积压消息，避免服务重启后回放旧指令
      if (
        typeof update.message.date === 'number' &&
        nowSec - update.message.date > STALE_MESSAGE_MAX_AGE_SECONDS
      ) {
        return false;
      }
      const rawText = (update.message.text ?? '').trim();
      if (!rawText) return false;
      await this.dispatchText(rawText, token, authorizedChatId);
      return true;
    }

    if (update.callback_query) {
      const cb = update.callback_query;
      const incomingChatId = cb.message ? String(cb.message.chat.id) : '';
      if (incomingChatId !== authorizedChatId) return false;
      await this.dispatchCallback(
        cb.id,
        cb.data ?? '',
        token,
        authorizedChatId,
        cb.message?.message_id,
        nowSec * 1000,
      );
      return true;
    }

    return false;
  }

  /**
   * 实时顶栏状态反馈包装器：
   * 常规指令与切换显示「正在输入…」（`typing`），仅按需生成走势/简报图时显示「正在发送图片…」（`upload_photo`），
   * 每 4 秒续期一次直到响应发出，彻底消除等待期间无反馈。
   */
  private async withChatAction<T>(
    token: string,
    chatId: string,
    action: 'typing' | 'upload_photo',
    work: () => Promise<T>,
  ): Promise<T> {
    await this.notifier.sendChatAction(token, chatId, action).catch(() => false);
    const timer = setInterval(() => {
      void this.notifier.sendChatAction(token, chatId, action).catch(() => false);
    }, TYPING_HEARTBEAT_MS);
    timer.unref?.();
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  private async renderSingleView(viewKey: SingleViewKey, explicitId?: number): Promise<InlineView> {
    switch (viewKey) {
      case 'ov':
        return renderOverview(this.deps, explicitId);
      case 'pos':
        return renderPositions(this.deps, explicitId);
      case 'diag':
        return renderDiagnostics(this.deps, explicitId);
      case 'trades':
        return renderRecentTrades(this.deps, explicitId);
      case 'rep':
        return renderTodayReport(this.deps, explicitId);
    }
  }

  private async dispatchText(rawText: string, token: string, chatId: string): Promise<void> {
    const cmd = rawText.split(/\s+/)[0]?.toLowerCase().replace(/@.+$/, '') ?? '';

    await this.withChatAction(token, chatId, 'typing', async () => {
      if (cmd === '/overview' || rawText === '📊 总览' || rawText === '📊 账户总览') {
        const view = await renderOverview(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/positions' || rawText === '📈 持仓' || rawText === '📈 当前持仓') {
        const view = await renderPositions(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/race' || rawText === '🏁 赛马' || rawText === '🏁 赛马对比') {
        const view = await renderRace(this.deps, 'pnl');
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/diagnostics' || rawText === '🩺 诊断' || rawText === '🩺 交易诊断') {
        const view = await renderDiagnostics(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/trades' || rawText === '📋 成交' || rawText === '📋 最近成交') {
        const view = await renderRecentTrades(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/traders' || rawText === '🤖 列表' || rawText === '🤖 机器人列表') {
        const view = await renderTradersControl(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/report' || rawText === '☀️ 简报' || rawText === '☀️ 今日简报') {
        const view = await renderTodayReport(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/notify' || cmd === '/liveonly' || cmd === '/mute' || rawText === '🔔 推送范围') {
        const view = renderNotifyScopePicker();
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }
      if (cmd === '/theme' || cmd === '/style' || rawText === '🎨 切换样式') {
        const view = renderThemePicker();
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        return;
      }

      // `/start`、`/help` 或任意其它输入 → 立即弹出帮助说明并挂载常驻底部快捷按钮
      const welcome = renderWelcome();
      await this.notifier.sendInteractiveMessage(
        token,
        chatId,
        welcome.text,
        welcome.replyMarkup,
        welcome.richMessage,
      );
    });
  }

  /**
   * 优先原地更新当前卡片（`editMessageText` 原生 `rich_message`，支持经典文本↔富卡片无缝互转），零刷屏；
   * 若原消息不可编辑（例如点击旧版图片卡上的刷新按钮），自动无缝补发新版卡片。
   */
  private async updateInPlaceOrSend(
    token: string,
    chatId: string,
    messageId: number | undefined,
    view: InlineView,
  ): Promise<{ notModified?: boolean }> {
    if (typeof messageId === 'number' && Number.isInteger(messageId) && messageId > 0) {
      const edited = await this.notifier.editInteractiveMessage(
        token,
        chatId,
        messageId,
        view.text,
        view.replyMarkup,
        view.richMessage,
      );
      if (edited.ok) {
        return { ...(edited.notModified ? { notModified: true } : {}) };
      }
    }
    await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
    return {};
  }

  /** 原地更新进度/结果状态文案（移除旧按钮防重复点击），失败时回退发新消息。 */
  private async editStatusOrSend(
    token: string,
    chatId: string,
    messageId: number | undefined,
    htmlText: string,
    fallbackMarkup?: TelegramReplyMarkup,
  ): Promise<void> {
    if (typeof messageId === 'number' && Number.isInteger(messageId) && messageId > 0) {
      const edited = await this.notifier.editInteractiveMessage(token, chatId, messageId, htmlText, {
        inline_keyboard: [],
      });
      if (edited.ok) return;
    }
    await this.notifier.sendInteractiveMessage(token, chatId, htmlText, fallbackMarkup);
  }

  private async dispatchCallback(
    callbackId: string,
    data: string,
    token: string,
    chatId: string,
    messageId?: number,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const answer = async (text?: string) => {
      await this.notifier.callBotApi(token, 'answerCallbackQuery', {
        callback_query_id: callbackId,
        ...(text ? { text } : {}),
      });
    };

    // 装饰型鲜亮内联胶囊（方案 A 数值胶囊 / 方案 D 顶栏徽章）点按静默 ack，不闪烁 typing、零副作用
    if (data === TELEGRAM_NOOP_CALLBACK || data === 'demo:noop') {
      await answer();
      return;
    }

    const isChartCallback = data.startsWith('chart:');

    await this.withChatAction(token, chatId, isChartCallback ? 'upload_photo' : 'typing', async () => {
      // 0. 机器人级 TG 按需订阅管理（原地切换单台机器人开关，实时与网页端同步）
      if (data === 'notify:manage' || data === 'notify:toggle:manage' || /^notify:set:(live|all)$/.test(data)) {
        const view = renderNotifyScopePicker();
        await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer('已打开机器人 TG 订阅管理 🔔');
        return;
      }
      const notifyBotMatch = /^notify:bot:(\d+)$/.exec(data);
      if (notifyBotMatch) {
        const id = Number(notifyBotMatch[1]);
        const target = traderStore.get(id);
        if (!target) {
          await answer('找不到该机器人');
          return;
        }
        const nextEnabled = target.telegramEnabled !== true;
        traderStore.setTelegramEnabled(id, nextEnabled);
        const view = renderNotifyScopePicker();
        await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(`${target.name}：${nextEnabled ? '已开启 TG 通知 🔔' : '已关闭 TG 通知 🔕'}`);
        return;
      }
      // 0.5 卡片配色样式切换（A 鲜亮胶囊 ↔ D 顶部色条，持久化并对后续推送即时生效）
      const themeSetMatch = /^theme:set:(pills|bar)$/.exec(data);
      if (themeSetMatch) {
        const next = setTelegramRichTheme(themeSetMatch[1] as TelegramRichCardTheme);
        const view = renderThemePicker();
        await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(`已切换为 ${telegramRichThemeLabel(next)} ✓`);
        return;
      }
      const themeToggleMatch = /^theme:toggle:(traders|manage|ov|race)$/.exec(data);
      if (themeToggleMatch) {
        const next: TelegramRichCardTheme = getTelegramRichTheme() === 'pills' ? 'bar' : 'pills';
        setTelegramRichTheme(next);
        const src = themeToggleMatch[1];
        const view =
          src === 'manage'
            ? await renderTradersControl(this.deps, { manageMode: true })
            : src === 'traders'
              ? await renderTradersControl(this.deps, { manageMode: false })
              : src === 'race'
                ? await renderRace(this.deps, 'pnl')
                : await renderOverview(this.deps);
        await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(`已切换为 ${telegramRichThemeLabel(next)} ✓`);
        return;
      }
      // 1. 按需生成单台机器人深色走势图 / 简报图
      const chartMatch = /^chart:(ov|rep):(\d+)$/.exec(data);
      if (chartMatch) {
        const kind = chartMatch[1] as 'ov' | 'rep';
        const id = Number(chartMatch[2]);
        const rendered =
          kind === 'ov'
            ? await renderOnDemandOverviewChart(this.deps, id)
            : await renderOnDemandReportChart(this.deps, id);
        if (!rendered) {
          await answer('找不到该机器人');
          return;
        }
        await this.notifier.sendInteractivePhoto(
          token,
          chatId,
          rendered.photo,
          rendered.caption,
          rendered.fallbackText,
          rendered.replyMarkup,
          rendered.fallbackRich,
        );
        await answer(kind === 'ov' ? '走势图已送达 ✓' : '简报图已送达 ✓');
        return;
      }

      // 2. 卡片底部一键切换机器人（`sw:*`）或从列表点「查看」（`pick:*`）→ 保存焦点并原地切换
      const swMatch = /^(?:sw|pick):(ov|pos|diag|trades|rep):(\d+)$/.exec(data);
      if (swMatch) {
        const viewKey = swMatch[1] as SingleViewKey;
        const id = Number(swMatch[2]);
        const target = traderStore.get(id);
        if (!target || target.telegramEnabled !== true) {
          await answer('该机器人未开启 TG 通知');
          return;
        }
        const view = await this.renderSingleView(viewKey, id);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        const allNames = tgDisambiguatedBotNames(listTelegramEnabledTraders(), 10);
        const label = allNames.get(target.id) ?? tgShortBotName(target.name);
        await answer(res.notModified ? `当前已是 ${label}` : `已切换至 ${label} ✓`);
        return;
      }

      // 3. 来自推送通知 / 图表消息的聚焦跳转（`focus:*`）→ 锁定该机器人并新发卡片，不覆盖原记录
      const focusMatch = /^focus:(ov|pos|diag|trades|rep):(\d+)$/.exec(data);
      if (focusMatch) {
        const viewKey = focusMatch[1] as SingleViewKey;
        const id = Number(focusMatch[2]);
        const target = traderStore.get(id);
        if (!target || target.telegramEnabled !== true) {
          await answer('该机器人已关闭 TG 通知');
          return;
        }
        const view = await this.renderSingleView(viewKey, id);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        await answer('已打开 ✓');
        return;
      }

      // 3.5 多机赛马 3 Tab 原地切换（`race:pnl|pos|models` / `tab:race`）
      const raceMatch = /^race:(pnl|pos|models)$/.exec(data);
      if (raceMatch || data === 'tab:race') {
        const raceTab = (raceMatch ? raceMatch[1] : 'pnl') as RaceTabKey;
        const view = await renderRace(this.deps, raceTab);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        const labelMap: Record<RaceTabKey, string> = {
          pnl: '收益榜',
          pos: '持仓对比',
          models: '模型表现',
        };
        await answer(res.notModified ? `已是最新${labelMap[raceTab]} ✓` : `已更新${labelMap[raceTab]} ✓`);
        return;
      }

      // 4. 同消息内刷新与标签页切换（原地更新，零刷屏）
      if (data === 'ov:refresh' || data === 'tab:overview') {
        const view = await renderOverview(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新数据 ✓' : '已更新总览 ✓');
        return;
      }

      if (data === 'pos:refresh' || data === 'tab:positions') {
        const view = await renderPositions(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新持仓 ✓' : '已更新持仓 ✓');
        return;
      }

      if (data === 'trades:refresh' || data === 'tab:trades') {
        const view = await renderRecentTrades(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新成交 ✓' : '已更新成交 ✓');
        return;
      }

      if (data === 'diag:refresh' || data === 'tab:diagnostics') {
        const view = await renderDiagnostics(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新诊断 ✓' : '已更新诊断 ✓');
        return;
      }

      if (data === 'traders:refresh') {
        const view = await renderTradersControl(this.deps, { manageMode: false });
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新状态 ✓' : '已刷新列表 ✓');
        return;
      }

      if (data === 'traders:manage') {
        const view = await renderTradersControl(this.deps, { manageMode: true });
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已在启停控制模式' : '已展开启停控制（需二次确认）');
        return;
      }

      if (data === 'report:refresh' || data === 'tab:report') {
        const view = await renderTodayReport(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新简报 ✓' : '已更新简报 ✓');
        return;
      }

      // 5. 兼容历史推送消息上的 `nav:*` 与 `diag:<id>` 回调
      if (data === 'nav:overview') {
        const view = await renderOverview(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        await answer('已打开总览');
        return;
      }

      if (data === 'nav:positions') {
        const view = await renderPositions(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        await answer('已打开持仓');
        return;
      }

      if (data === 'nav:race') {
        const view = await renderRace(this.deps, 'pnl');
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        await answer('已打开赛马榜');
        return;
      }

      if (data === 'nav:trades') {
        const view = await renderRecentTrades(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        await answer('已打开成交');
        return;
      }

      if (data === 'nav:diagnostics') {
        const view = await renderDiagnostics(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup, view.richMessage);
        await answer('已打开诊断');
        return;
      }

      if (data.startsWith('diag:')) {
        const id = Number(data.slice(5));
        const view = await renderDiagnostics(this.deps, Number.isInteger(id) ? id : undefined);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新诊断 ✓' : '已切换诊断 ✓');
        return;
      }

      // 6. 二次确认安全启停（一次性口令 + 60 秒硬过期 + 实时状态与持仓防误触校验）
      const cancelMatch = /^cancel(?::([a-f0-9]+))?$/.exec(data);
      if (cancelMatch) {
        if (cancelMatch[1]) {
          this.pendingConfirmations.delete(cancelMatch[1]);
        }
        await this.editStatusOrSend(
          token,
          chatId,
          messageId,
          '↩️ 已取消操作，未做任何改动。',
          TELEGRAM_MAIN_KEYBOARD,
        );
        await answer('已取消');
        return;
      }

      const askMatch = /^ask:(start|stop):(\d+)$/.exec(data);
      if (askMatch) {
        const action = askMatch[1] as 'start' | 'stop';
        const id = Number(askMatch[2]);
        const trader = traderStore.get(id);
        if (!trader) {
          await answer('找不到该机器人');
          return;
        }
        if (trader.telegramEnabled !== true) {
          await answer('该机器人已关闭 TG 通知，请先开启后再操作');
          return;
        }
        const isCurrentlyRunning = this.deps.manager.isRunning(id);
        if (action === 'stop' && !isCurrentlyRunning) {
          await answer(`${trader.name} 已经是停止状态`);
          return;
        }
        if (action === 'start' && isCurrentlyRunning) {
          await answer(`${trader.name} 已经在运行中`);
          return;
        }

        const verb = action === 'stop' ? '停止' : '启动';
        // 与 Web 控制路由（traderControlRoutes.ts）保持一致：历史 dry_run=NULL 默认固化为模拟盘，
        // 严禁确认卡片提示「模拟盘无真实资金风险」而实际执行时按 env.dryRun=false 启动实盘。
        const effectiveDryRun = trader.dryRun ?? true;
        const openPos = positionStore.open(id);
        const openHint =
          action === 'stop' && openPos.length > 0
            ? `📌 持仓  当前持有 <b>${openPos.length} 笔</b>（${openPos.map((p) => escapeTelegramHtml(tgShortSymbol(p.symbol))).join(' / ')}），停机不平仓但将暂停巡检`
            : '';
        const warn =
          effectiveDryRun === false
            ? '🚨 风险  当前为<b>实盘资金</b>，请核对后再确认'
            : '🧪 提示  模拟盘模式，无真实资金风险';
        const nonce = this.createConfirmationToken(action, trader.id, nowMs);
        const confirmBtnName =
          trader.name.length <= 12 ? trader.name : tgShortBotName(trader.name, 10);
        const text = [
          `<b>⚠️ 二次确认 · ${verb} ${escapeTelegramHtml(trader.name)}</b>`,
          `⏱️ 本次确认 60 秒内有效，超时自动作废`,
          '',
          tgCard([
            `📌 目标  ${escapeTelegramHtml(trader.name)} · ${tgAccountTag(effectiveDryRun)} · ${tgModeLabel(trader.mode)}`,
            openHint,
            warn,
          ]),
        ].join('\n');
        const openSyms = openPos.map((p) => tgShortSymbol(p.symbol)).join(' / ');
        const theme = getTelegramRichTheme();
        const confirmRich = buildRichMessage([
          richHeading(`⚠️ 二次确认 · ${verb} ${trader.name}`),
          richParagraph(
            effectiveDryRun === false
              ? `🚨 实盘资金 · 本次确认 60 秒内有效，超时自动作废`
              : `🧪 模拟盘 · 本次确认 60 秒内有效，超时自动作废`,
          ),
          theme === 'bar'
            ? richButtonRow([
                effectiveDryRun === false
                  ? { text: '🚨 实盘资金', style: 'danger', callback_data: TELEGRAM_NOOP_CALLBACK }
                  : { text: '🧪 模拟盘', style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
                { text: '60 秒有效', callback_data: TELEGRAM_NOOP_CALLBACK },
              ])
            : null,
          richKvTable([
            ['操作目标', rtBold(trader.name)],
            ['模式', `${tgAccountTag(effectiveDryRun)} · ${tgModeLabel(trader.mode)}`],
            action === 'stop' && openPos.length > 0
              ? ['在持仓位', rtBold(`${openPos.length} 笔 (${openSyms})`)]
              : null,
            [
              '风险提示',
              effectiveDryRun === false
                ? theme === 'pills'
                  ? rtPill('🚨 实盘资金，请核对后确认', 'danger')
                  : rtBold('🚨 实盘资金，请核对后确认')
                : '模拟盘模式，无真实资金风险',
            ],
          ]),
          action === 'stop' && openPos.length > 0
            ? richQuote(['停机不会自动平仓，但会暂停本机后续巡检与移动止损更新。'])
            : null,
          richFooter('安全位：左侧取消 · 右侧确认（一次性口令）'),
        ]);
        // 取消放左侧安全位（默认中性色），危险确认放右侧（停机 danger 红 / 启动 success 绿），防止拇指连点误触
        await this.notifier.sendInteractiveMessage(
          token,
          chatId,
          text,
          {
            inline_keyboard: [
              [
                { text: '取消操作', callback_data: `cancel:${nonce}` },
                {
                  text: `确认${verb} ${confirmBtnName}`,
                  callback_data: `confirm:${nonce}`,
                  style: action === 'stop' ? 'danger' : 'success',
                },
              ],
            ],
          },
          confirmRich,
        );
        await answer('请在 60 秒内二次确认');
        return;
      }

      // 历史旧版无口令 `do:start/stop:<id>` 按钮一律拒绝，彻底杜绝翻看聊天记录误触停机
      if (/^do:(start|stop):\d+$/.test(data)) {
        await this.editStatusOrSend(
          token,
          chatId,
          messageId,
          '⌛ 该历史确认按钮已升级失效，未执行任何操作。如需启停请从「🤖 机器人列表 → ⚙️ 启停控制」重新发起。',
        );
        await answer('旧确认按钮已失效');
        return;
      }

      const confirmMatch = /^confirm:([a-f0-9]+)$/.exec(data);
      if (confirmMatch) {
        const consumed = this.consumeConfirmationToken(confirmMatch[1]!, nowMs);
        if (!consumed.ok) {
          const reasonText = consumed.expired
            ? '⌛ 该确认已超过 60 秒自动作废，未做任何改动。'
            : '⌛ 该确认已使用或已失效，未做任何改动。';
          await this.editStatusOrSend(token, chatId, messageId, reasonText);
          await answer(consumed.expired ? '确认已超时作废' : '确认已失效');
          return;
        }
        const { action, traderId: id } = consumed.entry;
        const trader = traderStore.get(id);
        if (!trader) {
          await answer('找不到该机器人');
          return;
        }
        if (trader.telegramEnabled !== true) {
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            `🔕 <b>${escapeTelegramHtml(trader.name)} 已关闭 TG 通知</b>，未执行启停操作。`,
          );
          await answer('该机器人已关闭 TG 通知');
          return;
        }
        if (action === 'stop') {
          if (!this.deps.manager.isRunning(id)) {
            await this.editStatusOrSend(
              token,
              chatId,
              messageId,
              `💤 <b>${escapeTelegramHtml(trader.name)} 已处于停止状态</b>，无需重复操作。`,
            );
            await answer('已是停止状态');
            return;
          }
          await answer('正在停止…');
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            `⏳ <b>正在停止 ${escapeTelegramHtml(trader.name)}…</b>`,
          );
          await this.deps.manager.stopTrader(id);
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            [
              `<b>⏸ 已停止机器人</b>`,
              '',
              tgCard([
                `📌 目标  ${escapeTelegramHtml(trader.name)} (${tgAccountTag(trader.dryRun)})`,
                `💤 状态  已安全停止`,
              ]),
            ].join('\n'),
            TELEGRAM_MAIN_KEYBOARD,
          );
          return;
        }

        if (this.deps.manager.isRunning(id)) {
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            `⚡ <b>${escapeTelegramHtml(trader.name)} 已在运行中</b>，无需重复启动。`,
          );
          await answer('已在运行中');
          return;
        }

        await answer('正在启动…');
        const dryRun = trader.dryRun ?? true;
        if (trader.dryRun === undefined) {
          traderStore.setDryRun(id, dryRun);
        }
        await this.editStatusOrSend(
          token,
          chatId,
          messageId,
          `⏳ <b>正在启动 ${escapeTelegramHtml(trader.name)}…</b>`,
        );
        const result =
          typeof this.deps.manager.prepareAndStartTraderAsync === 'function'
            ? await this.deps.manager.prepareAndStartTraderAsync(id, dryRun, { handoffPositions: false })
            : this.deps.manager.startTraderAsync(id, dryRun);
        if (result.ok) {
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            [
              `<b>▶️ 已发起启动</b>`,
              '',
              tgCard([
                `📌 目标  ${escapeTelegramHtml(trader.name)} (${tgAccountTag(dryRun)})`,
                `⏳ 状态  正在启动中…`,
              ]),
            ].join('\n'),
            TELEGRAM_MAIN_KEYBOARD,
          );
        } else {
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            [
              `<b>❌ 启动失败</b>`,
              '',
              tgCard([
                `📌 目标  ${escapeTelegramHtml(trader.name)}`,
                `🚨 原因  ${escapeTelegramHtml(result.error ?? '未知原因')}`,
              ]),
            ].join('\n'),
            TELEGRAM_MAIN_KEYBOARD,
          );
        }
        return;
      }

      await answer();
    });
  }
}
