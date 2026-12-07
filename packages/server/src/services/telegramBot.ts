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
  beijingDayStartIso,
  traderStatusLabel,
  type Trader,
} from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { createLogger } from '../logger.js';
import { getSharedEventRadar } from '../radar/eventRadar.js';
import {
  computeTraderStats,
  equity as equityStore,
  positions as positionStore,
  settings,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import type { TraderManager } from '../trader/manager.js';
import {
  buildDailyReportCardSvg,
  buildOverviewCardSvg,
  renderSvgToPngAsync,
  type DailyReportCardItem,
  type OverviewCardTrader,
} from './telegramCardRenderer.js';
import {
  escapeTelegramHtml,
  fmtTgHoldMinutes,
  fmtTgPrice,
  fmtTgShortTime,
  fmtTgSignedPct,
  fmtTgSignedUsd,
  fmtTgUsd,
  TELEGRAM_MAIN_KEYBOARD,
  tgAccountTag,
  tgBotStatusIcon,
  tgCard,
  tgCloseOutcomeMeta,
  tgDirLabel,
  TG_NO_FIXED_TP_LABEL,
  tgFeeDragMeta,
  tgModeLabel,
  tgPfGradeMeta,
  tgProgressBar,
  tgReturnEmoji,
  tgRoeEmoji,
  tgSection,
  tgShortBotName,
  tgShortSymbol,
  tgStopSafetyMeta,
  tgTodayMoodEmoji,
  type TelegramInlineButton,
  type TelegramNotifier,
  type TelegramReplyMarkup,
} from './telegramNotifier.js';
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
  { command: 'start', description: '呼出底部快捷操作按钮' },
  { command: 'overview', description: '查看当前聚焦机器人总览' },
  { command: 'positions', description: '查看当前聚焦机器人实时持仓' },
  { command: 'diagnostics', description: '查看当前聚焦机器人交易诊断' },
  { command: 'trades', description: '查看当前聚焦机器人最近成交' },
  { command: 'traders', description: '查看全部机器人与安全启停' },
  { command: 'report', description: '查看当前聚焦机器人今日简报' },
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
  >;
  publicConnection?: Pick<ExchangeConnection, 'market'>;
}

type SingleViewKey = 'ov' | 'pos' | 'diag' | 'trades' | 'rep';

type RenderedView = {
  text: string;
  replyMarkup: TelegramReplyMarkup;
};

type InlineView = {
  text: string;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
};

function inlineMarkup(rows: TelegramInlineButton[][]): { inline_keyboard: TelegramInlineButton[][] } {
  return { inline_keyboard: rows };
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
 */
function buildBotSwitcherRows(
  list: Trader[],
  activeId: number,
  viewKey: SingleViewKey,
): TelegramInlineButton[][] {
  if (list.length <= 1) return [];
  const sorted = sortTradersForDisplay(list).slice(0, 6);
  const buttons: TelegramInlineButton[] = sorted.map((t) => {
    const short = tgShortBotName(t.name);
    return {
      text: t.id === activeId ? `✦ ${short}` : short,
      callback_data: `sw:${viewKey}:${t.id}`,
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
  stats: ReturnType<typeof computeTraderStats>;
  openPositions: ReturnType<typeof positionStore.open>;
  positionSnapshots: LivePositionSnapshot[];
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
  const allOpenSymbols = new Set<string>();
  for (const t of list) {
    const open = positionStore.open(t.id);
    openByTrader.set(t.id, open);
    for (const p of open) allOpenSymbols.add(p.symbol);
  }
  const markMap = await fetchLiveMarkPrices(deps, allOpenSymbols);
  const todayStart = beijingDayStartIso();
  const nowMs = Date.now();

  const rows = list.map((t): LiveTraderMetric => {
    const running = deps.manager.isRunning(t.id);
    const st = deps.manager.statusOf(t.id);
    const stats = computeTraderStats(t.id);
    const open = openByTrader.get(t.id) ?? [];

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
    const totalPnl = stats.realizedPnl + unrealizedPnl;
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

    return {
      trader: t,
      isLive: t.dryRun === false,
      running,
      st,
      stats,
      openPositions: open,
      positionSnapshots,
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

function renderWelcome(): RenderedView {
  const text = [
    `<b>⚡ AutoQuant 交易助手</b>`,
    `清爽秒回模式 · 默认聚焦单台机器人，底部按钮一键切换`,
    '',
    tgCard([
      `📊 总览  实时净值、累计收益、胜率条与持仓速览`,
      `📈 持仓  逐笔浮盈热度、止损锁盈雷达与止盈距离`,
      `🩺 诊断  盈亏比评级、费率损耗与反事实复盘`,
      `📋 成交  最近 6 笔平仓账本与动态结果标签`,
      `🤖 列表  全部机器人总览、切换关注与二次确认启停`,
      `☀️ 简报  今日实时战报（支持按需生成深色走势图）`,
    ]),
  ].join('\n');
  return { text, replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

/** 1. 账户总览（单机器人聚焦，秒发文字 + 底部切换条 + 按需走势图按钮） */
async function renderOverview(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);

  const focused = resolveFocusedTrader(deps, list, explicitId);
  if (!focused) {
    return {
      text: [`<b>📊 账户总览</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无机器人，请先在控制台创建'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '🔄 刷新', callback_data: 'ov:refresh' }]]),
    };
  }

  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  if (!m) {
    return {
      text: [`<b>📊 账户总览</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无数据'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '🔄 刷新', callback_data: 'ov:refresh' }]]),
    };
  }

  const retIcon = tgReturnEmoji(m.returnPct);
  const botIcon = tgBotStatusIcon(m.st, m.running, m.isLive);
  const stateSuffix = m.running && m.st === 'running' ? '' : ` · ${traderStatusLabel(m.st)}`;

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
      ? `${floatIcon} 浮盈  <b>${fmtTgSignedUsd(m.unrealizedPnl)}</b>  ·  持仓 ${m.openPositions.length} 笔`
      : `☕ 浮盈  <b>$0.00</b>  ·  当前空仓`;

  const todayMood = tgTodayMoodEmoji(m.todayNet, m.todayTrades.length, m.openPositions.length);
  const todaySuffix =
    m.todayTrades.length > 0
      ? `(${m.todayTrades.length}笔 · 胜率 ${m.todayWinRatePct}%)`
      : m.openPositions.length > 0
        ? '·  持仓运行中'
        : '·  空仓静候';

  const card1 = tgCard([
    `💰 净值  <b>${fmtTgUsd(m.equity)}</b>${m.initial > 0 ? `  (初始 ${fmtTgUsd(m.initial)})` : ''}`,
    `${retIcon} 累计  <b>${fmtTgSignedUsd(m.totalPnl)}</b>  (${fmtTgSignedPct(m.returnPct, 1)})`,
    floatLine,
    `${todayMood} 今日  <b>${fmtTgSignedUsd(m.todayNet)}</b>  ${todaySuffix}`,
  ]);

  const card2Lines: string[] = [];
  if (m.stats.totalTrades > 0) {
    card2Lines.push(
      `🎯 战绩  <b>${m.stats.winRatePercent.toFixed(1)}%</b>  ${tgProgressBar(m.stats.winRatePercent, 10)}  (${m.stats.totalTrades}笔)`,
    );
  } else {
    card2Lines.push(`🎯 战绩  暂无已平仓样本`);
  }

  if (m.positionSnapshots.length > 0) {
    const sortedPos = [...m.positionSnapshots].sort((a, b) => Math.abs(b.upnl) - Math.abs(a.upnl));
    const peek = sortedPos
      .slice(0, 3)
      .map((s) => `${escapeTelegramHtml(s.symShort)} ${tgRoeEmoji(s.roePct)} ${fmtTgSignedUsd(s.upnl)}`)
      .join('  ·  ');
    const extra = sortedPos.length > 3 ? ` +${sortedPos.length - 3}` : '';
    card2Lines.push(`📌 仓位  ${peek}${extra}`);
  }

  const lines: string[] = [
    `${retIcon} <b>${escapeTelegramHtml(m.trader.name)}</b>  ·  ${botIcon} ${tgAccountTag(m.trader.dryRun)} · ${tgModeLabel(m.trader.mode)}`,
    `更新时间 ${timeTag}${stateSuffix}`,
  ];
  if (topEv) {
    lines.push(`${topEv.severity === 'critical' ? '🚨' : '⚠️'} ${escapeTelegramHtml(`${topEv.title}${alertMore}`)}`);
  }
  lines.push('', card1, '', tgCard(card2Lines));

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, m.trader.id, 'ov'),
    [
      { text: '🔄 刷新', callback_data: 'ov:refresh' },
      { text: '📈 持仓', callback_data: 'tab:positions' },
      { text: '🩺 诊断', callback_data: 'tab:diagnostics' },
    ],
    [
      { text: '📋 成交', callback_data: 'tab:trades' },
      { text: '☀️ 简报', callback_data: 'tab:report' },
      { text: '🖼 走势图', callback_data: `chart:ov:${m.trader.id}` },
    ],
  ];

  return { text: lines.join('\n'), replyMarkup: inlineMarkup(keyboard) };
}

/** 2. 当前持仓（单机器人聚焦，每仓一张动态语义卡片，一眼看清浮盈热度与止损安全度） */
async function renderPositions(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return {
      text: [`<b>📈 当前持仓</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无机器人'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  const snaps = m?.positionSnapshots ?? [];
  const totalUpnl = m?.unrealizedPnl ?? 0;
  const botIcon = m ? tgBotStatusIcon(m.st, m.running, m.isLive) : '⚡';

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, focused.id, 'pos'),
    [
      { text: '🔄 刷新', callback_data: 'pos:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📋 成交', callback_data: 'tab:trades' },
    ],
  ];

  if (snaps.length === 0) {
    return {
      text: [
        `<b>📈 ${escapeTelegramHtml(focused.name)} · 当前持仓</b>`,
        `${botIcon} ${tgAccountTag(focused.dryRun)} · ${timeTag}`,
        '',
        tgCard(['☕ 当前空仓，正在等待高确定性信号']),
      ].join('\n'),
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
        : `${slMeta.emoji} 止损  ${fmtTgPrice(p.stop_loss)}  (${slMeta.label}${s.slDistPct !== null ? ` · 距 ${s.slDistPct.toFixed(1)}%` : ''})`;
    const tpLine =
      p.take_profit !== null && Number.isFinite(p.take_profit) && p.take_profit > 0
        ? `🎯 止盈  ${fmtTgPrice(p.take_profit)}${s.tpDistPct !== null ? `  (距 ${s.tpDistPct.toFixed(1)}%)` : ''}`
        : `🎯 止盈  ${TG_NO_FIXED_TP_LABEL}`;

    const posMargin =
      p.margin_used > 0 ? p.margin_used : (p.quantity * p.entry_price) / Math.max(1, p.leverage);

    return tgCard([
      `<b>${escapeTelegramHtml(s.symShort)}</b>  ${tgDirLabel(s.isLong)} ${p.leverage}x  ·  持 ${s.holdText}`,
      `💼 保证金  <b>${fmtTgUsd(posMargin)}</b>  ·  ${roeIcon} <b>${fmtTgSignedUsd(s.upnl)}</b> (${fmtTgSignedPct(s.roePct, 1)})`,
      `📍 价格  ${fmtTgPrice(p.entry_price)} → ${fmtTgPrice(s.mark)}`,
      slLine,
      tpLine,
    ]);
  });

  const subHead = `${botIcon} ${tgAccountTag(focused.dryRun)} · 浮盈 <b>${fmtTgSignedUsd(totalUpnl)}</b> · ${timeTag}`;
  const text = [
    `<b>📈 ${escapeTelegramHtml(focused.name)} · 当前持仓 (${snaps.length})</b>`,
    subHead,
    '',
    cards.join('\n\n'),
  ].join('\n');

  return { text, replyMarkup: inlineMarkup(keyboard) };
}

/** 3. 交易诊断（单机器人聚焦，PF 评级 + 胜率条 + 费率损耗 + 重点观察） */
async function renderDiagnostics(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return {
      text: [`<b>🩺 交易诊断</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无机器人'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const running = deps.manager.isRunning(focused.id);
  const st = deps.manager.statusOf(focused.id);
  const botIcon = tgBotStatusIcon(st, running, focused.dryRun === false);
  const report = buildTradeQualityReport(focused.id);
  const { summary, byCloseReason, counterfactualSummary, insights } = report;
  const pfMeta = tgPfGradeMeta(summary.profitFactor, summary.totalTrades);
  const feeMeta = tgFeeDragMeta(summary.feeDragPct);

  const lines: string[] = [
    `${pfMeta.emoji} <b>${escapeTelegramHtml(focused.name)} · 交易诊断</b>  (${pfMeta.label})`,
    `${botIcon} ${tgAccountTag(focused.dryRun)} · ${tgModeLabel(focused.mode)} · ${timeTag}`,
    '',
  ];

  if (summary.totalTrades === 0) {
    lines.push(tgCard(['☕ 暂无已平仓样本，成交后自动生成诊断']));
  } else {
    lines.push(
      tgCard([
        `💰 净利  <b>${fmtTgSignedUsd(summary.netPnl)}</b>  (共 ${summary.totalTrades} 笔)`,
        `🎯 胜率  <b>${summary.winRatePct.toFixed(1)}%</b>  ${tgProgressBar(summary.winRatePct, 10)}  (${summary.wins}胜 ${summary.losses}负)`,
        `⚖️ 盈亏  <b>${summary.payoffRatio.toFixed(2)}:1</b>  ·  PF <b>${summary.profitFactor.toFixed(2)}</b>`,
        `${feeMeta.emoji} 费用  <b>${fmtTgUsd(summary.totalFee)}</b>  (吞噬 ${summary.feeDragPct.toFixed(1)}% · ${feeMeta.label})`,
      ]),
    );
  }

  const notes: string[] = [];
  const topLeak = byCloseReason.find((r) => r.isLeak);
  if (topLeak) {
    notes.push(
      `🕳️ 漏水口  <b>${escapeTelegramHtml(topLeak.label)}</b> (${topLeak.count}笔 · ${fmtTgSignedUsd(topLeak.netPnl)})`,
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
  }
  if (notes.length > 0) {
    lines.push('', tgSection('🔎 重点观察'), tgCard(notes));
  }

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, focused.id, 'diag'),
    [
      { text: '🔄 刷新', callback_data: 'diag:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📋 成交', callback_data: 'tab:trades' },
    ],
  ];

  return { text: lines.join('\n'), replyMarkup: inlineMarkup(keyboard) };
}

/** 4. 最近成交（单机器人聚焦，最新 6 笔平仓账本 + 动态结果表情） */
async function renderRecentTrades(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return {
      text: [`<b>📋 最近成交</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无机器人'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const running = deps.manager.isRunning(focused.id);
  const st = deps.manager.statusOf(focused.id);
  const botIcon = tgBotStatusIcon(st, running, focused.dryRun === false);
  const top = tradeStore.list(focused.id, 6);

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
      replyMarkup: inlineMarkup(keyboard),
    };
  }

  const sumNet = top.reduce((s, tr) => s + tr.netPnl, 0);
  const wins = top.filter((tr) => tr.netPnl > 0).length;
  const losses = top.length - wins;

  const cards = top.map((tr) => {
    const symShort = tgShortSymbol(tr.symbol);
    const isLong = tr.side === 'long';
    const outcome = tgCloseOutcomeMeta(tr.closeReason, tr.netPnl);
    // `tr.fee` 入库时已是双边总手续费（entryFee + exitFee）
    const totalFee = tr.fee ?? 0;
    const closedShort = fmtTgShortTime(tr.closedAt);
    return tgCard([
      `${outcome.emoji} <b>${escapeTelegramHtml(symShort)}</b>  ${tgDirLabel(isLong)} ${tr.leverage}x  ·  <b>${fmtTgSignedUsd(tr.netPnl)}</b>`,
      `${escapeTelegramHtml(outcome.label)} · 费 ${fmtTgUsd(totalFee)} · ${escapeTelegramHtml(closedShort)}`,
    ]);
  });

  const text = [
    `<b>📋 ${escapeTelegramHtml(focused.name)} · 最近成交 (近 ${top.length} 笔)</b>`,
    `${botIcon} ${tgAccountTag(focused.dryRun)} · 合计 <b>${fmtTgSignedUsd(sumNet)}</b> · ${wins}胜 ${losses}负`,
    '',
    cards.join('\n\n'),
  ].join('\n');

  return { text, replyMarkup: inlineMarkup(keyboard) };
}

/** 5. 今日简报（单机器人聚焦，秒发文字 + 底部切换条 + 按需简报图按钮） */
async function renderTodayReport(deps: TelegramBotDeps, explicitId?: number): Promise<InlineView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const focused = resolveFocusedTrader(deps, list, explicitId);

  if (!focused) {
    return {
      text: [`<b>☀️ 今日简报</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无机器人'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const [m] = await collectLiveTraderMetrics(deps, [focused]);
  if (!m) {
    return {
      text: [`<b>☀️ 今日简报</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无数据'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const botIcon = tgBotStatusIcon(m.st, m.running, m.isLive);
  const mood = tgTodayMoodEmoji(m.todayNet, m.todayTrades.length, m.openPositions.length);
  const retIcon = tgReturnEmoji(m.returnPct);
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
      `${mood} 今日  <b>${fmtTgSignedUsd(m.todayNet)}</b>  (${m.todayTrades.length}笔 · 胜率 ${m.todayWinRatePct}%)`,
    );
    cardLines.push(`💎 费用  <b>${fmtTgUsd(m.todayFee)}</b>  ·  当前持仓 ${m.openPositions.length} 笔`);
  } else {
    cardLines.push(
      `${mood} 今日  <b>$0.00</b>  ·  ${m.openPositions.length > 0 ? `暂无平仓 (持仓 ${m.openPositions.length} 笔)` : '暂无平仓 · 当前空仓'}`,
    );
  }
  cardLines.push(`💰 净值  <b>${fmtTgUsd(m.equity)}</b>  (${retIcon} ${fmtTgSignedPct(m.returnPct, 1)})`);
  cardLines.push(
    `${floatIcon} 浮盈  <b>${fmtTgSignedUsd(m.unrealizedPnl)}</b>  ·  累计 ${fmtTgSignedUsd(m.totalPnl)}`,
  );

  const text = [
    `<b>☀️ ${escapeTelegramHtml(m.trader.name)} · 今日简报</b>`,
    `${botIcon} ${tgAccountTag(m.trader.dryRun)} · 00:00 至今 · ${timeTag}`,
    '',
    tgCard(cardLines),
  ].join('\n');

  const keyboard: TelegramInlineButton[][] = [
    ...buildBotSwitcherRows(list, m.trader.id, 'rep'),
    [
      { text: '🔄 刷新', callback_data: 'report:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '🖼 简报图', callback_data: `chart:rep:${m.trader.id}` },
    ],
  ];

  return { text, replyMarkup: inlineMarkup(keyboard) };
}

/**
 * 6. 机器人列表（唯一默认展示全部机器人的视图）
 *    防误触分层设计：
 *    - 默认浏览态（`manageMode = false`）只放安全只读按钮（一键切换查看），零启停危险按钮；
 *    - 仅当用户主动点击 `[ ⚙️ 启停控制 ]` 进入控制态（`manageMode = true`）才展开启停入口，
 *      且点击后仍强制走「60 秒一次性口令二次确认 + 实盘/持仓风险提示」。
 */
async function renderTradersControl(
  deps: TelegramBotDeps,
  options?: { manageMode?: boolean },
): Promise<InlineView> {
  const manageMode = options?.manageMode === true;
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);

  if (list.length === 0) {
    return {
      text: [`<b>🤖 机器人列表</b>  ·  ${timeTag}`, '', tgCard(['☕ 暂无机器人，请先在控制台创建'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const focused = resolveFocusedTrader(deps, list);
  const rows = await collectLiveTraderMetrics(deps, list);
  const runningCount = rows.filter((r) => r.running).length;

  const itemCards: string[] = [];
  const viewButtons: TelegramInlineButton[] = [];
  const manageButtons: TelegramInlineButton[][] = [];

  for (const r of rows.slice(0, 8)) {
    const t = r.trader;
    const isFocused = focused?.id === t.id;
    const botIcon = tgBotStatusIcon(r.st, r.running, r.isLive);
    const retIcon = tgReturnEmoji(r.returnPct);
    const stateSuffix = r.running && r.st === 'running' ? '' : ` · ${traderStatusLabel(r.st)}`;
    const floatSuffix = r.openPositions.length > 0 ? ` (浮 ${fmtTgSignedUsd(r.unrealizedPnl)})` : '';

    itemCards.push(
      tgCard([
        `${botIcon} <b>#${t.id} ${escapeTelegramHtml(t.name)}</b>${isFocused ? '  ✦ 当前关注' : ''}`,
        `${tgAccountTag(t.dryRun)} · ${tgModeLabel(t.mode)} · ${t.cycleIntervalMinutes}m${stateSuffix}`,
        `💰 <b>${fmtTgUsd(r.equity)}</b>  (${retIcon} ${fmtTgSignedPct(r.returnPct, 1)})  ·  ${r.openPositions.length} 仓${floatSuffix}`,
      ]),
    );

    const short = tgShortBotName(t.name);
    viewButtons.push({
      text: isFocused ? `✦ ${short}` : `👁 ${short}`,
      callback_data: `pick:ov:${t.id}`,
    });
    manageButtons.push([
      r.running
        ? { text: `⏸ 停止 #${t.id} ${short}`, callback_data: `ask:stop:${t.id}` }
        : { text: `▶ 启动 #${t.id} ${short}`, callback_data: `ask:start:${t.id}` },
    ]);
  }

  const keyboard: TelegramInlineButton[][] = [];
  if (manageMode) {
    keyboard.push(...manageButtons);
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
      { text: '🔄 刷新', callback_data: 'traders:refresh' },
      { text: '⚙️ 启停控制', callback_data: 'traders:manage' },
      { text: '📊 回总览', callback_data: 'tab:overview' },
    ]);
  }

  const headerTitle = manageMode
    ? `<b>⚙️ 机器人启停控制</b>  ·  ${runningCount}/${rows.length} 运行中`
    : `<b>🤖 机器人列表</b>  ·  ${runningCount}/${rows.length} 运行中`;
  const subHint = manageMode
    ? `🔒 所有启停均需 60 秒内二次确认 · ${timeTag}`
    : `点下方按钮一键切换查看 · 启停已收进「⚙️ 启停控制」防误触 · ${timeTag}`;

  const text = [headerTitle, subHint, '', itemCards.join('\n\n')].join('\n');

  return { text, replyMarkup: inlineMarkup(keyboard) };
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
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
} | null> {
  const list = traderStore.list();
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
  const caption = `${retIcon} <b>${escapeTelegramHtml(m.trader.name)} · 净值走势图</b>  ·  <b>${fmtTgUsd(m.equity)}</b> (${fmtTgSignedPct(m.returnPct, 1)})`;
  const textView = await renderOverview(deps, m.trader.id);
  return {
    photo,
    caption,
    fallbackText: textView.text,
    replyMarkup: inlineMarkup([[{ text: '📊 回到文字总览', callback_data: `focus:ov:${m.trader.id}` }]]),
  };
}

async function renderOnDemandReportChart(
  deps: TelegramBotDeps,
  traderId: number,
): Promise<{
  photo: Buffer | null;
  caption: string;
  fallbackText: string;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
} | null> {
  const list = traderStore.list();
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

  const caption = `☀️ <b>${escapeTelegramHtml(m.trader.name)} · 今日简报图</b>  ·  今日 ${fmtTgSignedUsd(m.todayNet)} · 净值 ${fmtTgUsd(m.equity)}`;
  const textView = await renderTodayReport(deps, m.trader.id);
  return {
    photo,
    caption,
    fallbackText: textView.text,
    replyMarkup: inlineMarkup([[{ text: '☀️ 回到文字简报', callback_data: `focus:rep:${m.trader.id}` }]]),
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
      log.info('已同步 Telegram 机器人指令菜单（7 项快捷指令）。');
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
      if (cmd === '/overview' || rawText === '📊 账户总览') {
        const view = await renderOverview(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/positions' || rawText === '📈 当前持仓') {
        const view = await renderPositions(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/diagnostics' || rawText === '🩺 交易诊断') {
        const view = await renderDiagnostics(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/trades' || rawText === '📋 最近成交') {
        const view = await renderRecentTrades(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/traders' || rawText === '🤖 机器人列表') {
        const view = await renderTradersControl(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/report' || rawText === '☀️ 今日简报') {
        const view = await renderTodayReport(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }

      // `/start`、`/help` 或任意其它输入 → 立即弹出帮助说明并挂载常驻底部快捷按钮
      const welcome = renderWelcome();
      await this.notifier.sendInteractiveMessage(token, chatId, welcome.text, welcome.replyMarkup);
    });
  }

  /**
   * 优先原地更新当前文字卡片（`editMessageText`），零刷屏；
   * 若原消息不可编辑（例如点击旧版图片卡上的刷新按钮），自动无缝补发新版文字卡片。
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
      );
      if (edited.ok) {
        return { ...(edited.notModified ? { notModified: true } : {}) };
      }
    }
    await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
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

    const isChartCallback = data.startsWith('chart:');

    await this.withChatAction(token, chatId, isChartCallback ? 'upload_photo' : 'typing', async () => {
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
        const view = await this.renderSingleView(viewKey, id);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        const label = target ? tgShortBotName(target.name) : `#${id}`;
        await answer(res.notModified ? `当前已是 ${label}` : `已切换至 ${label} ✓`);
        return;
      }

      // 3. 来自推送通知 / 图表消息的聚焦跳转（`focus:*`）→ 锁定该机器人并新发文字卡片，不覆盖原记录
      const focusMatch = /^focus:(ov|pos|diag|trades|rep):(\d+)$/.exec(data);
      if (focusMatch) {
        const viewKey = focusMatch[1] as SingleViewKey;
        const id = Number(focusMatch[2]);
        const view = await this.renderSingleView(viewKey, id);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        await answer('已打开 ✓');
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
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        await answer('已打开总览');
        return;
      }

      if (data === 'nav:positions') {
        const view = await renderPositions(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        await answer('已打开持仓');
        return;
      }

      if (data === 'nav:trades') {
        const view = await renderRecentTrades(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        await answer('已打开成交');
        return;
      }

      if (data === 'nav:diagnostics') {
        const view = await renderDiagnostics(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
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
        const isCurrentlyRunning = this.deps.manager.isRunning(id);
        if (action === 'stop' && !isCurrentlyRunning) {
          await answer(`#${trader.id} 已经是停止状态`);
          return;
        }
        if (action === 'start' && isCurrentlyRunning) {
          await answer(`#${trader.id} 已经在运行中`);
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
        const text = [
          `<b>⚠️ 二次确认 · ${verb} ${escapeTelegramHtml(trader.name)}</b>`,
          `⏱️ 本次确认 60 秒内有效，超时自动作废`,
          '',
          tgCard([
            `📌 目标  #${trader.id} · ${tgAccountTag(effectiveDryRun)} · ${tgModeLabel(trader.mode)}`,
            openHint,
            warn,
          ]),
        ].join('\n');
        // 取消放左侧安全位，危险确认放右侧，防止拇指连点误触
        await this.notifier.sendInteractiveMessage(token, chatId, text, {
          inline_keyboard: [
            [
              { text: '❌ 取消操作', callback_data: `cancel:${nonce}` },
              { text: `⚠️ 确认${verb} #${trader.id}`, callback_data: `confirm:${nonce}` },
            ],
          ],
        });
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
        if (action === 'stop') {
          if (!this.deps.manager.isRunning(id)) {
            await this.editStatusOrSend(
              token,
              chatId,
              messageId,
              `💤 <b>#${trader.id} ${escapeTelegramHtml(trader.name)} 已处于停止状态</b>，无需重复操作。`,
            );
            await answer('已是停止状态');
            return;
          }
          await answer('正在停止…');
          await this.editStatusOrSend(
            token,
            chatId,
            messageId,
            `⏳ <b>正在停止 #${trader.id} ${escapeTelegramHtml(trader.name)}…</b>`,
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
                `📌 目标  #${trader.id} ${escapeTelegramHtml(trader.name)} (${tgAccountTag(trader.dryRun)})`,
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
            `⚡ <b>#${trader.id} ${escapeTelegramHtml(trader.name)} 已在运行中</b>，无需重复启动。`,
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
          `⏳ <b>正在启动 #${trader.id} ${escapeTelegramHtml(trader.name)}…</b>`,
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
                `📌 目标  #${trader.id} ${escapeTelegramHtml(trader.name)} (${tgAccountTag(dryRun)})`,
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
                `📌 目标  #${trader.id} ${escapeTelegramHtml(trader.name)}`,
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
