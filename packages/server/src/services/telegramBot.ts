/**
 * Telegram 交互式机器人指令与快捷按钮控制器（`packages/server/src/services/telegramBot.ts`）
 *
 * 设计原则：
 *   1. 纯出站长轮询（`getUpdates`，走受控 `fetchGuarded`），零公网 Webhook 暴露面；
 *   2. 严格 `chat_id` 白名单鉴权：仅响应后台保存的唯一授权 `chatId`，其它任意会话静默忽略；
 *   3. 底部常驻 6 枚快捷操作按钮（`TELEGRAM_MAIN_KEYBOARD`）+ `/` 命令菜单（`setMyCommands`），
 *      手机点一下即可查账户总览、当前持仓、交易诊断、最近成交、机器人列表与今日简报；
 *   4. 所有写操作（启动 / 停止机器人）强制两步二次确认，杜绝手机误触影响实盘仓位；
 *   5. 全程非阻塞、异常隔离、优雅退避，进程关闭时立即 `AbortController` 取消在途长轮询。
 */

import {
  beijingDayStartIso,
  closeReasonLabel,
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
  buildDiagnosticsCardSvg,
  buildOverviewCardSvg,
  buildPositionsCardSvg,
  buildRecentTradesCardSvg,
  buildTradersControlCardSvg,
  renderSvgToPngAsync,
  type DailyReportCardItem,
  type OverviewCardTrader,
  type PositionCardGroup,
  type PositionCardItem,
  type RecentTradeCardRow,
  type TradersControlCardItem,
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
  tgAccountBadge,
  tgAccountTag,
  tgCard,
  tgModeLabel,
  tgPnlDot,
  tgSection,
  tgShortSymbol,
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
const MENU_BOOTSTRAPPED_KEY = 'telegram_menu_bootstrapped_chat';

const BOT_COMMANDS = [
  { command: 'start', description: '呼出底部快捷操作按钮' },
  { command: 'overview', description: '查看账户与机器人总览' },
  { command: 'positions', description: '查看当前实时持仓与浮盈' },
  { command: 'diagnostics', description: '查看交易质量与反事实诊断' },
  { command: 'trades', description: '查看最近平仓成交明细' },
  { command: 'traders', description: '管理机器人（查看状态与启停）' },
  { command: 'report', description: '立即查看今日北京时间简报' },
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

function statusEmoji(status: string, running: boolean): string {
  if (running && status === 'running') return '🟢';
  if (status === 'starting') return '🟡';
  if (status === 'error' || status === 'safe_mode') return '🔴';
  return '⚪';
}

function inlineMarkup(rows: TelegramInlineButton[][]): { inline_keyboard: TelegramInlineButton[][] } {
  return { inline_keyboard: rows };
}

type RenderedView = {
  text: string;
  replyMarkup: TelegramReplyMarkup;
};

type CardView = {
  photo: Buffer | null;
  caption: string;
  fallbackText: string;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
};

/** 计算止损锁定状态（盈利锁盈 / 保本 / 常规 / 缺失），供卡片渲染与文字降级共用。 */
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

/** 紧凑止损/止盈合并一行（仅用于文字降级版，零蓝底 code 块）。 */
function formatProtectionCompactLine(params: {
  isLong: boolean;
  entryPrice: number;
  markPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
}): string {
  const { isLong, entryPrice, markPrice, stopLoss, takeProfit } = params;
  const lockStatus = resolveStopLockStatus({ isLong, entryPrice, stopLoss });

  let slPart: string;
  if (lockStatus === 'missing') {
    slPart = `止损  ⚠️ 未设止损`;
  } else {
    const distPct = markPrice > 0 ? (Math.abs(markPrice - stopLoss!) / markPrice) * 100 : null;
    const lockTag = lockStatus === 'profit' ? ' 🔒锁盈' : lockStatus === 'breakeven' ? ' 🔒保本' : '';
    const distSuffix = distPct !== null ? ` · 距 ${distPct.toFixed(1)}%` : '';
    slPart = `止损  ${fmtTgPrice(stopLoss)}${lockTag}${distSuffix}`;
  }

  let tpPart: string;
  if (takeProfit === null || !Number.isFinite(takeProfit) || takeProfit <= 0) {
    tpPart = `止盈  —`;
  } else {
    const distPct = markPrice > 0 ? (Math.abs(takeProfit - markPrice) / markPrice) * 100 : null;
    const distSuffix = distPct !== null ? ` · 距 ${distPct.toFixed(1)}%` : '';
    tpPart = `止盈  ${fmtTgPrice(takeProfit)}${distSuffix}`;
  }

  return `${slPart}\n${tpPart}`;
}

interface LiveTraderMetric {
  trader: Trader;
  isLive: boolean;
  running: boolean;
  st: ReturnType<TraderManager['statusOf']>;
  stats: ReturnType<typeof computeTraderStats>;
  openPositions: ReturnType<typeof positionStore.open>;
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

/** 统一拉取实时行情并计算所有机器人归属净值、浮盈、今日战绩与近期走势曲线，保证各视图口径 100% 一致。 */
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

  const rows = list.map((t): LiveTraderMetric => {
    const running = deps.manager.isRunning(t.id);
    const st = deps.manager.statusOf(t.id);
    const stats = computeTraderStats(t.id);
    const open = openByTrader.get(t.id) ?? [];
    let unrealizedPnl = stats.unrealizedPnl;
    if (open.length === 0) {
      unrealizedPnl = 0;
    } else if (markMap.size > 0 && open.every((p) => markMap.has(p.symbol))) {
      unrealizedPnl = open.reduce((sum, p) => {
        const mark = markMap.get(p.symbol)!;
        const delta = p.side === 'long' ? mark - p.entry_price : p.entry_price - mark;
        return sum + delta * p.quantity;
      }, 0);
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

  // 实盘优先排序，首屏先看真金白银
  rows.sort((a, b) => Number(b.isLive) - Number(a.isLive) || a.trader.id - b.trader.id);
  return rows;
}

/** 批量拉取实时行情价（供账户总览与持仓视图复用，确保两处实时浮盈口径一致）。 */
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

/* -------------------------------------------------------------------------- */
/*  Message Renderers                                                          */
/* -------------------------------------------------------------------------- */

function renderWelcome(): RenderedView {
  const text = [
    `<b>⚡ AutoQuant 交易助手</b>`,
    `已升级为深色金融卡片视图，点下方快捷按钮随时查看`,
    '',
    tgCard([
      `总览  净值走势、累计盈亏与今日战绩`,
      `持仓  实时浮盈、止盈止损进度与锁盈状态`,
      `诊断  胜率分布、盈亏比与反事实回溯`,
      `成交  最新 6 笔平仓账本明细`,
      `管理  机器人运行态与二次确认安全启停`,
      `简报  今日北京时间收益战报`,
    ]),
  ].join('\n');
  return { text, replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

async function renderOverview(deps: TelegramBotDeps): Promise<CardView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const quickBar = inlineMarkup([
    [
      { text: '🔄 刷新', callback_data: 'ov:refresh' },
      { text: '📈 持仓', callback_data: 'tab:positions' },
      { text: '🩺 诊断', callback_data: 'tab:diagnostics' },
    ],
  ]);

  if (list.length === 0) {
    const photo = await renderSvgToPngAsync(buildOverviewCardSvg({ timeText, rollups: [], traders: [] }));
    return {
      photo,
      caption: `<b>📊 账户总览</b>  ·  ${timeTag}\n暂无机器人，请先在控制台创建`,
      fallbackText: [`<b>📊 账户总览</b>  ·  ${timeTag}`, '', tgCard(['💤 暂无机器人，请先在控制台创建。'])].join('\n'),
      replyMarkup: quickBar,
    };
  }

  const rows = await collectLiveTraderMetrics(deps, list, { includeSparkline: true });

  // 仅存在活跃高危宏观/排雷事件时附加 1 行提示，平时 0 噪音
  const activeAlerts = (getSharedEventRadar()?.getActiveEvents() ?? []).filter(
    (ev) => ev.severity === 'critical' || (ev.scope === 'macro' && ev.severity === 'warn'),
  );
  const topEv = activeAlerts[0];
  const alertMore = activeAlerts.length > 1 ? ` +${activeAlerts.length - 1}` : '';
  const alertText = topEv ? `${topEv.title}${alertMore}` : undefined;

  const rollups: Array<{
    label: string;
    isLive: boolean;
    equity: number;
    totalPnl: number;
    returnPct: number;
    openCount: number;
  }> = [];
  for (const group of [
    { label: '实盘合计', isLive: true, items: rows.filter((r) => r.isLive) },
    { label: '模拟合计', isLive: false, items: rows.filter((r) => !r.isLive) },
  ]) {
    if (group.items.length < 2) continue;
    const gInitial = group.items.reduce((s, r) => s + r.initial, 0);
    const gEquity = group.items.reduce((s, r) => s + r.equity, 0);
    const gTotalPnl = group.items.reduce((s, r) => s + r.totalPnl, 0);
    const gOpenCount = group.items.reduce((s, r) => s + r.openPositions.length, 0);
    const gRetPct = gInitial > 0 ? (gTotalPnl / gInitial) * 100 : 0;
    rollups.push({
      label: group.label,
      isLive: group.isLive,
      equity: gEquity,
      totalPnl: gTotalPnl,
      returnPct: gRetPct,
      openCount: gOpenCount,
    });
  }

  const cardTraders: OverviewCardTrader[] = rows.map((r) => ({
    id: r.trader.id,
    name: r.trader.name,
    isLive: r.isLive,
    modeLabel: tgModeLabel(r.trader.mode),
    status: r.st,
    statusLabel: traderStatusLabel(r.st),
    running: r.running,
    equity: r.equity,
    totalPnl: r.totalPnl,
    returnPct: r.returnPct,
    unrealizedPnl: r.unrealizedPnl,
    todayNet: r.todayNet,
    todayTrades: r.todayTrades.length,
    openCount: r.openPositions.length,
    winRatePct: r.stats.winRatePercent,
    totalTrades: r.stats.totalTrades,
    sparkline: r.sparkline,
  }));

  const photo = await renderSvgToPngAsync(
    buildOverviewCardSvg({
      timeText,
      ...(alertText ? { alertText, alertCritical: topEv?.severity === 'critical' } : {}),
      rollups,
      traders: cardTraders,
    }),
  );

  const captionBits = rows
    .slice(0, 3)
    .map(
      (r) =>
        `${escapeTelegramHtml(r.trader.name)} <b>${fmtTgUsd(r.equity)}</b> (${fmtTgSignedPct(r.returnPct, 1)} · 浮 ${fmtTgSignedUsd(r.unrealizedPnl)})`,
    );
  const caption = [`<b>📊 账户总览</b>  ·  ${timeTag}`, captionBits.join('  |  ')].join('\n');

  const lines: string[] = [`<b>📊 账户总览</b>  ·  ${timeTag}`];
  if (alertText) {
    lines.push(`${topEv?.severity === 'critical' ? '🚨' : '⚠️'} ${escapeTelegramHtml(alertText)}`);
  }
  for (const g of rollups) {
    lines.push(
      `${g.isLive ? '💼' : '🧪'} ${g.label}  <b>${fmtTgUsd(g.equity)}</b> (${fmtTgSignedUsd(g.totalPnl)} · ${fmtTgSignedPct(g.returnPct, 1)} · ${g.openCount} 仓)`,
    );
  }
  const traderBlocks = rows.map((r) => {
    const stateSuffix = r.running && r.st === 'running' ? '' : ` · ${traderStatusLabel(r.st)}`;
    const wrPart =
      r.stats.totalTrades > 0
        ? `胜率 ${Math.round(r.stats.winRatePercent)}% (${r.stats.totalTrades} 笔)`
        : '暂无平仓';
    return [
      `${statusEmoji(r.st, r.running)} <b>${escapeTelegramHtml(r.trader.name)}</b>  #${r.trader.id} · ${tgAccountTag(r.trader.dryRun)} · ${tgModeLabel(r.trader.mode)}${stateSuffix}`,
      tgCard([
        `净值  <b>${fmtTgUsd(r.equity)}</b>`,
        `累计  ${tgPnlDot(r.totalPnl)} <b>${fmtTgSignedUsd(r.totalPnl)}</b> (${fmtTgSignedPct(r.returnPct, 1)})`,
        `浮盈  ${fmtTgSignedUsd(r.unrealizedPnl)} · ${r.openPositions.length} 持仓`,
        `今日  ${fmtTgSignedUsd(r.todayNet)} · ${wrPart}`,
      ]),
    ].join('\n');
  });
  lines.push('', traderBlocks.join('\n\n'));

  return { photo, caption, fallbackText: lines.join('\n'), replyMarkup: quickBar };
}

async function renderPositions(deps: TelegramBotDeps): Promise<CardView> {
  const list = traderStore.list();
  const openRows: Array<{ trader: Trader; rows: ReturnType<typeof positionStore.open> }> = [];
  const allSymbols = new Set<string>();
  for (const t of list) {
    const rows = positionStore.open(t.id);
    if (rows.length > 0) {
      openRows.push({ trader: t, rows });
      for (const r of rows) allSymbols.add(r.symbol);
    }
  }
  openRows.sort(
    (a, b) => Number(b.trader.dryRun === false) - Number(a.trader.dryRun === false) || a.trader.id - b.trader.id,
  );

  const markMap = await fetchLiveMarkPrices(deps, allSymbols);
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const replyMarkup = inlineMarkup([
    [
      { text: '🔄 刷新', callback_data: 'pos:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📋 成交', callback_data: 'tab:trades' },
    ],
  ]);

  if (openRows.length === 0) {
    const photo = await renderSvgToPngAsync(
      buildPositionsCardSvg({
        timeText,
        totalCount: 0,
        liveCount: 0,
        liveUpnl: 0,
        paperCount: 0,
        paperUpnl: 0,
        groups: [],
      }),
    );
    return {
      photo,
      caption: `<b>📈 当前持仓 · 0 笔</b>  ·  ${timeTag}\n当前空仓，正在等待雷达信号`,
      fallbackText: [`<b>📈 当前持仓</b>  ·  ${timeTag}`, '', tgCard(['💤 当前空仓，等待信号中。'])].join('\n'),
      replyMarkup,
    };
  }

  let liveCount = 0;
  let liveUpnl = 0;
  let paperCount = 0;
  let paperUpnl = 0;

  const cardGroups: PositionCardGroup[] = [];
  const traderSections: string[] = [];

  for (const { trader, rows } of openRows) {
    let traderUpnl = 0;
    const cardItems: PositionCardItem[] = [];
    const fallbackCards: string[] = [];

    for (const p of rows) {
      const isLong = p.side === 'long';
      const mark = markMap.get(p.symbol) ?? p.entry_price;
      const upnl = (isLong ? mark - p.entry_price : p.entry_price - mark) * p.quantity;
      traderUpnl += upnl;
      const roePct =
        p.entry_price > 0
          ? ((isLong ? mark - p.entry_price : p.entry_price - mark) / p.entry_price) * 100 * p.leverage
          : 0;
      const holdMin = Math.max(1, (Date.now() - Date.parse(p.opened_at)) / 60_000);
      const holdText = fmtTgHoldMinutes(holdMin);
      const symShort = tgShortSymbol(p.symbol);
      const entryText = fmtTgPrice(p.entry_price);
      const markText = fmtTgPrice(mark);
      const lockStatus = resolveStopLockStatus({
        isLong,
        entryPrice: p.entry_price,
        stopLoss: p.stop_loss,
      });
      const slDistPct =
        p.stop_loss && p.stop_loss > 0 && mark > 0 ? (Math.abs(mark - p.stop_loss) / mark) * 100 : null;
      const tpDistPct =
        p.take_profit && p.take_profit > 0 && mark > 0 ? (Math.abs(p.take_profit - mark) / mark) * 100 : null;

      cardItems.push({
        symbolShort: symShort,
        isLong,
        leverage: p.leverage,
        entryPriceText: entryText,
        markPriceText: markText,
        entryPrice: p.entry_price,
        markPrice: mark,
        unrealizedPnl: upnl,
        roePct,
        holdText,
        stopLoss: p.stop_loss,
        stopLossText: p.stop_loss ? fmtTgPrice(p.stop_loss) : '未设',
        slDistPct,
        lockStatus,
        takeProfit: p.take_profit,
        takeProfitText: p.take_profit ? fmtTgPrice(p.take_profit) : '—',
        tpDistPct,
      });

      const dirWord = isLong ? '做多' : '做空';
      fallbackCards.push(
        tgCard([
          `<b>${escapeTelegramHtml(symShort)} · ${dirWord} ${p.leverage}x</b>  ·  ${holdText}`,
          `浮盈  ${tgPnlDot(upnl)} <b>${fmtTgSignedUsd(upnl)}</b> (${fmtTgSignedPct(roePct, 1)})`,
          `价格  ${entryText} → ${markText}`,
          formatProtectionCompactLine({
            isLong,
            entryPrice: p.entry_price,
            markPrice: mark,
            stopLoss: p.stop_loss,
            takeProfit: p.take_profit,
          }),
        ]),
      );
    }

    if (trader.dryRun === false) {
      liveCount += rows.length;
      liveUpnl += traderUpnl;
    } else {
      paperCount += rows.length;
      paperUpnl += traderUpnl;
    }

    cardGroups.push({
      traderId: trader.id,
      traderName: trader.name,
      isLive: trader.dryRun === false,
      subtotalUpnl: traderUpnl,
      items: cardItems,
    });

    traderSections.push(
      [
        `${tgAccountBadge(trader.dryRun)} · <b>${escapeTelegramHtml(trader.name)}</b>  #${trader.id} · ${fmtTgSignedUsd(traderUpnl)}`,
        fallbackCards.join('\n'),
      ].join('\n'),
    );
  }

  const totalCount = liveCount + paperCount;
  const photo = await renderSvgToPngAsync(
    buildPositionsCardSvg({
      timeText,
      totalCount,
      liveCount,
      liveUpnl,
      paperCount,
      paperUpnl,
      groups: cardGroups,
    }),
  );

  const summaryBits: string[] = [];
  if (liveCount > 0) summaryBits.push(`实盘 ${tgPnlDot(liveUpnl)} <b>${fmtTgSignedUsd(liveUpnl)}</b>`);
  if (paperCount > 0) summaryBits.push(`模拟 ${tgPnlDot(paperUpnl)} <b>${fmtTgSignedUsd(paperUpnl)}</b>`);

  const caption = [`<b>📈 当前持仓 · ${totalCount} 笔</b>  ·  ${timeTag}`, summaryBits.join('  |  ')].join('\n');
  const fallbackText = [caption, '', traderSections.join('\n\n')].join('\n');

  return { photo, caption, fallbackText, replyMarkup };
}

async function renderRecentTrades(): Promise<CardView> {
  const list = traderStore.list();
  const merged: Array<{ trader: Trader; trade: ReturnType<typeof tradeStore.list>[number] }> = [];
  for (const t of list) {
    for (const tr of tradeStore.list(t.id, 6)) {
      merged.push({ trader: t, trade: tr });
    }
  }
  merged.sort((a, b) => (b.trade.closedAt > a.trade.closedAt ? 1 : -1));
  const top = merged.slice(0, 6);
  const timeText = fmtTgShortTime();

  const replyMarkup = inlineMarkup([
    [
      { text: '🔄 刷新', callback_data: 'trades:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📈 持仓', callback_data: 'tab:positions' },
    ],
  ]);

  if (top.length === 0) {
    const photo = await renderSvgToPngAsync(
      buildRecentTradesCardSvg({ timeText, sumNet: 0, wins: 0, losses: 0, rows: [] }),
    );
    return {
      photo,
      caption: `<b>📋 最近成交</b>  ·  ${escapeTelegramHtml(timeText)}\n暂无已平仓记录`,
      fallbackText: [`<b>📋 最近成交</b>`, '', tgCard(['💤 暂无已平仓记录。'])].join('\n'),
      replyMarkup,
    };
  }

  const sumNet = top.reduce((s, x) => s + x.trade.netPnl, 0);
  const wins = top.filter((x) => x.trade.netPnl > 0).length;
  const losses = top.length - wins;

  const cardRows: RecentTradeCardRow[] = [];
  const itemCards: string[] = [];

  for (const { trader, trade } of top) {
    const symShort = tgShortSymbol(trade.symbol);
    const isLong = trade.side === 'long';
    const reason = closeReasonLabel(trade.closeReason, trade.netPnl);
    // `trade.fee` 入库时已是双边总手续费（entryFee + exitFee）
    const totalFee = trade.fee ?? 0;
    const closedShort = fmtTgShortTime(trade.closedAt);

    cardRows.push({
      symbolShort: symShort,
      isLong,
      leverage: trade.leverage,
      netPnl: trade.netPnl,
      fee: totalFee,
      reasonLabel: reason,
      traderName: trader.name,
      timeText: closedShort,
    });

    itemCards.push(
      tgCard([
        `<b>${escapeTelegramHtml(symShort)} · ${isLong ? '做多' : '做空'} ${trade.leverage}x</b>  ${tgPnlDot(trade.netPnl)} <b>${fmtTgSignedUsd(trade.netPnl)}</b>`,
        `${escapeTelegramHtml(reason)} · 费 ${fmtTgUsd(totalFee)} · ${escapeTelegramHtml(trader.name)} · ${escapeTelegramHtml(closedShort)}`,
      ]),
    );
  }

  const photo = await renderSvgToPngAsync(
    buildRecentTradesCardSvg({
      timeText,
      sumNet,
      wins,
      losses,
      rows: cardRows,
    }),
  );

  const caption = [
    `<b>📋 最近成交 · 近 ${top.length} 笔</b>  ${tgPnlDot(sumNet)} <b>${fmtTgSignedUsd(sumNet)}</b>`,
    `${wins} 胜 ${losses} 负 · 最新 ${escapeTelegramHtml(cardRows[0]!.symbolShort)} ${fmtTgSignedUsd(cardRows[0]!.netPnl)} (${escapeTelegramHtml(cardRows[0]!.reasonLabel)})`,
  ].join('\n');

  const fallbackText = [
    `<b>📋 最近成交 · 近 ${top.length} 笔</b>  <b>${fmtTgSignedUsd(sumNet)}</b>`,
    '',
    itemCards.join('\n'),
  ].join('\n');

  return { photo, caption, fallbackText, replyMarkup };
}

async function renderDiagnostics(targetTraderId?: number): Promise<CardView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const fallbackMarkup = inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]);

  if (list.length === 0) {
    return {
      photo: null,
      caption: `<b>🩺 交易诊断</b>\n暂无机器人`,
      fallbackText: [`<b>🩺 交易诊断</b>`, '', tgCard(['💤 暂无机器人。'])].join('\n'),
      replyMarkup: fallbackMarkup,
    };
  }

  const picked =
    (targetTraderId !== undefined ? list.find((t) => t.id === targetTraderId) : undefined) ??
    list.find((t) => t.dryRun === false && t.status === 'running') ??
    list.find((t) => t.status === 'running') ??
    list[0]!;

  const report = buildTradeQualityReport(picked.id);
  const { summary, byCloseReason, counterfactualSummary, insights } = report;

  const cardNotes: Array<{ level: 'bad' | 'warn' | 'good' | 'info'; text: string }> = [];
  const textNotes: string[] = [];
  const topLeak = byCloseReason.find((r) => r.isLeak);
  if (topLeak) {
    cardNotes.push({
      level: 'warn',
      text: `漏水口：${topLeak.label}（${topLeak.count} 笔 · ${fmtTgSignedUsd(topLeak.netPnl)}）`,
    });
    textNotes.push(
      `⚠️ 漏水口：<b>${escapeTelegramHtml(topLeak.label)}</b> (${topLeak.count} 笔 · ${fmtTgSignedUsd(topLeak.netPnl)})`,
    );
  }
  if (counterfactualSummary.evaluatedCount > 0) {
    textNotes.push(
      `🔍 反事实：躲坑 <b>${counterfactualSummary.savedLossCount}</b> · 早下车 <b>${counterfactualSummary.cutWinnerCount}</b> · 中性 ${counterfactualSummary.neutralCount}`,
    );
  }
  for (const ins of insights.slice(0, 3)) {
    const level = ins.level === 'bad' ? 'bad' : ins.level === 'good' ? 'good' : 'warn';
    cardNotes.push({ level, text: ins.title });
    const icon = ins.level === 'bad' ? '🔴' : ins.level === 'good' ? '🟢' : '🟡';
    textNotes.push(`${icon} ${escapeTelegramHtml(ins.title)}`);
  }

  const photo = await renderSvgToPngAsync(
    buildDiagnosticsCardSvg({
      traderId: picked.id,
      traderName: picked.name,
      isLive: picked.dryRun === false,
      modeLabel: tgModeLabel(picked.mode),
      timeText,
      totalTrades: summary.totalTrades,
      wins: summary.wins,
      losses: summary.losses,
      netPnl: summary.netPnl,
      winRatePct: summary.winRatePct,
      payoffRatio: summary.payoffRatio,
      profitFactor: summary.profitFactor,
      totalFee: summary.totalFee,
      feeDragPct: summary.feeDragPct,
      ...(counterfactualSummary.evaluatedCount > 0
        ? {
            counterfactual: {
              evaluatedCount: counterfactualSummary.evaluatedCount,
              savedLossCount: counterfactualSummary.savedLossCount,
              cutWinnerCount: counterfactualSummary.cutWinnerCount,
              neutralCount: counterfactualSummary.neutralCount,
            },
          }
        : {}),
      notes: cardNotes,
    }),
  );

  const caption =
    summary.totalTrades === 0
      ? `<b>🩺 交易诊断 · ${escapeTelegramHtml(picked.name)}</b>\n暂无已平仓样本`
      : [
          `<b>🩺 交易诊断 · ${escapeTelegramHtml(picked.name)}</b>  ${tgPnlDot(summary.netPnl)} <b>${fmtTgSignedUsd(summary.netPnl)}</b>`,
          `胜率 ${summary.winRatePct.toFixed(1)}% · 盈亏比 ${summary.payoffRatio.toFixed(2)}:1 · PF ${summary.profitFactor.toFixed(2)} · 费率吞噬 ${summary.feeDragPct.toFixed(1)}%`,
        ].join('\n');

  const lines: string[] = [
    `<b>🩺 交易诊断 · ${escapeTelegramHtml(picked.name)}</b>`,
    `#${picked.id} · ${tgAccountTag(picked.dryRun)} · ${tgModeLabel(picked.mode)} · ${escapeTelegramHtml(timeText)}`,
    '',
  ];
  if (summary.totalTrades === 0) {
    lines.push(tgCard(['💤 暂无已平仓样本，成交后自动生成诊断。']));
  } else {
    lines.push(
      tgCard([
        `净利  ${tgPnlDot(summary.netPnl)} <b>${fmtTgSignedUsd(summary.netPnl)}</b> (${summary.totalTrades} 笔)`,
        `胜率  <b>${summary.winRatePct.toFixed(1)}%</b> (${summary.wins}胜 ${summary.losses}负)`,
        `盈亏  <b>${summary.payoffRatio.toFixed(2)}:1</b> · PF <b>${summary.profitFactor.toFixed(2)}</b>`,
        `费用  ${fmtTgUsd(summary.totalFee)} (吞噬 ${summary.feeDragPct.toFixed(1)}%)`,
      ]),
    );
  }
  if (textNotes.length > 0) {
    lines.push('', tgSection('重点观察'), tgCard(textNotes));
  }

  const switchButtons: TelegramInlineButton[] = list.slice(0, 6).map((t) => ({
    text: `${t.id === picked.id ? '✓ ' : ''}#${t.id} ${t.name.slice(0, 8)}`,
    callback_data: `diag:${t.id}`,
  }));
  const rows: TelegramInlineButton[][] = [];
  for (let i = 0; i < switchButtons.length; i += 2) {
    rows.push(switchButtons.slice(i, i + 2));
  }
  rows.push([
    { text: '🔄 刷新', callback_data: `diag:${picked.id}` },
    { text: '📊 总览', callback_data: 'tab:overview' },
  ]);

  return { photo, caption, fallbackText: lines.join('\n'), replyMarkup: inlineMarkup(rows) };
}

async function renderTradersControl(deps: TelegramBotDeps): Promise<CardView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  if (list.length === 0) {
    const photo = await renderSvgToPngAsync(
      buildTradersControlCardSvg({ timeText, runningCount: 0, totalCount: 0, items: [] }),
    );
    return {
      photo,
      caption: `<b>🤖 机器人管理</b>  ·  ${escapeTelegramHtml(timeText)}\n暂无机器人，请先在控制台创建`,
      fallbackText: [`<b>🤖 机器人列表</b>`, '', tgCard(['💤 暂无机器人，请先在控制台创建。'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'tab:overview' }]]),
    };
  }

  const rows = await collectLiveTraderMetrics(deps, list);
  const runningCount = rows.filter((r) => r.running).length;

  const cardItems: TradersControlCardItem[] = [];
  const itemCards: string[] = [];
  const keyboard: TelegramInlineButton[][] = [];

  for (const r of rows.slice(0, 8)) {
    const t = r.trader;
    cardItems.push({
      id: t.id,
      name: t.name,
      isLive: r.isLive,
      modeLabel: tgModeLabel(t.mode),
      cycleMinutes: t.cycleIntervalMinutes,
      status: r.st,
      statusLabel: traderStatusLabel(r.st),
      running: r.running,
      equity: r.equity,
      totalPnl: r.totalPnl,
      returnPct: r.returnPct,
      openCount: r.openPositions.length,
    });

    itemCards.push(
      tgCard([
        `${statusEmoji(r.st, r.running)} <b>#${t.id} ${escapeTelegramHtml(t.name)}</b>`,
        `模式  ${tgAccountTag(t.dryRun)} · ${tgModeLabel(t.mode)} · ${t.cycleIntervalMinutes}m`,
        `净值  <b>${fmtTgUsd(r.equity)}</b> (${fmtTgSignedPct(r.returnPct, 1)}) · ${r.openPositions.length} 仓`,
      ]),
    );

    const shortName = t.name.slice(0, 8);
    keyboard.push([
      r.running
        ? { text: `⏸ 停止 #${t.id} ${shortName}`, callback_data: `ask:stop:${t.id}` }
        : { text: `▶ 启动 #${t.id} ${shortName}`, callback_data: `ask:start:${t.id}` },
      { text: `🩺 诊断 #${t.id}`, callback_data: `diag:${t.id}` },
    ]);
  }

  keyboard.push([
    { text: '🔄 刷新列表', callback_data: 'traders:refresh' },
    { text: '📊 总览', callback_data: 'tab:overview' },
  ]);

  const photo = await renderSvgToPngAsync(
    buildTradersControlCardSvg({
      timeText,
      runningCount,
      totalCount: rows.length,
      items: cardItems,
    }),
  );

  const caption = [
    `<b>🤖 机器人管理</b>  ·  ${runningCount} 运行中 / 共 ${rows.length} 台`,
    `点下方按钮可直接查看诊断或安全启停（含二次确认）`,
  ].join('\n');

  const fallbackText = [
    `<b>🤖 机器人列表</b>  ·  ${runningCount}/${rows.length} 运行中`,
    '',
    itemCards.join('\n'),
  ].join('\n');

  return { photo, caption, fallbackText, replyMarkup: inlineMarkup(keyboard) };
}

async function renderTodayReport(deps: TelegramBotDeps): Promise<CardView> {
  const list = traderStore.list();
  const timeText = fmtTgShortTime();
  const timeTag = escapeTelegramHtml(timeText);
  const replyMarkup = inlineMarkup([
    [
      { text: '🔄 刷新', callback_data: 'report:refresh' },
      { text: '📊 总览', callback_data: 'tab:overview' },
      { text: '📈 持仓', callback_data: 'tab:positions' },
    ],
  ]);

  const allMetrics = await collectLiveTraderMetrics(deps, list);
  const activeMetrics = allMetrics.filter(
    (r) => r.running || r.openPositions.length > 0 || r.todayTrades.length > 0,
  );

  const cardItems: DailyReportCardItem[] = [];
  const liveBlocks: string[] = [];
  const paperBlocks: string[] = [];

  for (const r of activeMetrics) {
    cardItems.push({
      id: r.trader.id,
      name: r.trader.name,
      isLive: r.isLive,
      modeLabel: tgModeLabel(r.trader.mode),
      status: r.st,
      statusLabel: traderStatusLabel(r.st),
      running: r.running,
      periodNet: r.todayNet,
      periodTrades: r.todayTrades.length,
      periodWinRatePct: r.todayWinRatePct,
      periodFee: r.todayFee,
      equity: r.equity,
      totalPnl: r.totalPnl,
      returnPct: r.returnPct,
      openCount: r.openPositions.length,
    });

    const tradeMeta =
      r.todayTrades.length > 0
        ? `${r.todayTrades.length} 笔 · 胜率 ${r.todayWinRatePct}% · 费 ${fmtTgUsd(r.todayFee)}`
        : '无平仓';
    const block = [
      `${statusEmoji(r.st, r.running)} <b>${escapeTelegramHtml(r.trader.name)}</b>  #${r.trader.id} · ${tgModeLabel(r.trader.mode)}`,
      tgCard([
        `今日  ${tgPnlDot(r.todayNet)} <b>${fmtTgSignedUsd(r.todayNet)}</b> (${tradeMeta})`,
        `净值  <b>${fmtTgUsd(r.equity)}</b> (${fmtTgSignedPct(r.returnPct, 1)})`,
        `累计  ${fmtTgSignedUsd(r.totalPnl)} · ${r.openPositions.length} 持仓`,
      ]),
    ].join('\n');

    if (r.isLive) liveBlocks.push(block);
    else paperBlocks.push(block);
  }

  const photo = await renderSvgToPngAsync(
    buildDailyReportCardSvg({
      title: '今日简报',
      periodLabel: '今日已实现净盈亏',
      periodBadge: '00:00 至今',
      timeText,
      items: cardItems,
    }),
  );

  const capBits = cardItems
    .slice(0, 3)
    .map((i) => `${escapeTelegramHtml(i.name)} 今日 ${fmtTgSignedUsd(i.periodNet)} (净值 ${fmtTgUsd(i.equity)})`);
  const caption = [
    `<b>☀️ 今日简报</b>  ·  ${timeTag}`,
    capBits.length > 0 ? capBits.join('  |  ') : '今日暂无活跃机器人或成交记录',
  ].join('\n');

  const lines: string[] = [`<b>☀️ 今日简报</b>  ·  ${timeTag} · 00:00 至今`];
  if (liveBlocks.length === 0 && paperBlocks.length === 0) {
    lines.push('', tgCard(['💤 今日暂无活跃机器人或成交记录。']));
  } else {
    if (liveBlocks.length > 0) {
      lines.push('', tgSection('💼 实盘'), liveBlocks.join('\n\n'));
    }
    if (paperBlocks.length > 0) {
      lines.push('', tgSection('🧪 模拟盘'), paperBlocks.join('\n\n'));
    }
  }

  return { photo, caption, fallbackText: lines.join('\n'), replyMarkup };
}

/* -------------------------------------------------------------------------- */
/*  Controller (Long-Polling + Update Dispatcher)                              */
/* -------------------------------------------------------------------------- */

export class TelegramBotController {
  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private offset = 0;
  private commandsSyncedToken = '';
  private unsubConfig: (() => void) | null = null;

  constructor(
    private readonly notifier: TelegramNotifier,
    private readonly deps: TelegramBotDeps,
  ) {}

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
   * 处理单条 Telegram 更新（导出供单测直接调用验证鉴权与各命令/二次确认分支）。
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
      await this.dispatchCallback(cb.id, cb.data ?? '', token, authorizedChatId, cb.message?.message_id);
      return true;
    }

    return false;
  }

  /**
   * 实时顶栏状态反馈包装器：
   * 图片卡片发送时顶栏显示「正在发送图片…」（`upload_photo`），文字交互显示「正在输入…」（`typing`），
   * 每 4 秒续期一次直到响应发出（Telegram 原生 5 秒过期），彻底消除等待期间无反馈。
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

  private async sendCardView(token: string, chatId: string, view: CardView): Promise<void> {
    await this.notifier.sendInteractivePhoto(
      token,
      chatId,
      view.photo,
      view.caption,
      view.fallbackText,
      view.replyMarkup,
    );
  }

  private async dispatchText(rawText: string, token: string, chatId: string): Promise<void> {
    const cmd = rawText.split(/\s+/)[0]?.toLowerCase().replace(/@.+$/, '') ?? '';
    const isCardCommand =
      cmd === '/overview' ||
      rawText === '📊 账户总览' ||
      cmd === '/positions' ||
      rawText === '📈 当前持仓' ||
      cmd === '/diagnostics' ||
      rawText === '🩺 交易诊断' ||
      cmd === '/trades' ||
      rawText === '📋 最近成交' ||
      cmd === '/traders' ||
      rawText === '🤖 机器人列表' ||
      cmd === '/report' ||
      rawText === '☀️ 今日简报';

    await this.withChatAction(token, chatId, isCardCommand ? 'upload_photo' : 'typing', async () => {
      if (cmd === '/overview' || rawText === '📊 账户总览') {
        const view = await renderOverview(this.deps);
        await this.sendCardView(token, chatId, view);
        return;
      }
      if (cmd === '/positions' || rawText === '📈 当前持仓') {
        const view = await renderPositions(this.deps);
        await this.sendCardView(token, chatId, view);
        return;
      }
      if (cmd === '/diagnostics' || rawText === '🩺 交易诊断') {
        const view = await renderDiagnostics();
        await this.sendCardView(token, chatId, view);
        return;
      }
      if (cmd === '/trades' || rawText === '📋 最近成交') {
        const view = await renderRecentTrades();
        await this.sendCardView(token, chatId, view);
        return;
      }
      if (cmd === '/traders' || rawText === '🤖 机器人列表') {
        const view = await renderTradersControl(this.deps);
        await this.sendCardView(token, chatId, view);
        return;
      }
      if (cmd === '/report' || rawText === '☀️ 今日简报') {
        const view = await renderTodayReport(this.deps);
        await this.sendCardView(token, chatId, view);
        return;
      }

      // `/start`、`/help` 或任意其它输入 → 立即弹出帮助说明并挂载常驻底部快捷按钮
      const welcome = renderWelcome();
      await this.notifier.sendInteractiveMessage(token, chatId, welcome.text, welcome.replyMarkup);
    });
  }

  /**
   * 优先原地刷新当前卡片（图片卡走 `editMessageMedia` 原地换新图，文字卡走 `editMessageText`），
   * 若原消息类型不兼容（如点击旧版纯文字卡片上的刷新按钮）则无缝补发新版图片卡片。
   */
  private async updateInPlaceOrSend(
    token: string,
    chatId: string,
    messageId: number | undefined,
    view: CardView,
  ): Promise<{ notModified?: boolean }> {
    if (typeof messageId === 'number' && Number.isInteger(messageId) && messageId > 0) {
      if (view.photo && view.photo.length > 0) {
        const edited = await this.notifier.editInteractivePhoto(
          token,
          chatId,
          messageId,
          view.photo,
          view.caption,
          view.replyMarkup,
        );
        if (edited.ok) {
          return { ...(edited.notModified ? { notModified: true } : {}) };
        }
      } else {
        const edited = await this.notifier.editInteractiveMessage(
          token,
          chatId,
          messageId,
          view.fallbackText,
          view.replyMarkup,
        );
        if (edited.ok) {
          return { ...(edited.notModified ? { notModified: true } : {}) };
        }
      }
    }
    await this.sendCardView(token, chatId, view);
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
  ): Promise<void> {
    const answer = async (text?: string) => {
      await this.notifier.callBotApi(token, 'answerCallbackQuery', {
        callback_query_id: callbackId,
        ...(text ? { text } : {}),
      });
    };

    const isPhotoCallback =
      data.endsWith(':refresh') ||
      data.startsWith('tab:') ||
      data.startsWith('nav:') ||
      data.startsWith('diag:');

    await this.withChatAction(token, chatId, isPhotoCallback ? 'upload_photo' : 'typing', async () => {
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
        const view = await renderRecentTrades();
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新成交 ✓' : '已更新成交 ✓');
        return;
      }

      if (data === 'tab:diagnostics') {
        const view = await renderDiagnostics();
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新诊断 ✓' : '已打开诊断 ✓');
        return;
      }

      if (data === 'traders:refresh') {
        const view = await renderTradersControl(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新状态 ✓' : '已刷新列表 ✓');
        return;
      }

      if (data === 'report:refresh') {
        const view = await renderTodayReport(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新简报 ✓' : '已刷新简报 ✓');
        return;
      }

      // `nav:*` 来自历史推送卡片（开仓/平仓/早报），新发一张仪表盘卡片以免覆盖原成交记录
      if (data === 'nav:overview') {
        const view = await renderOverview(this.deps);
        await this.sendCardView(token, chatId, view);
        await answer('已打开总览');
        return;
      }

      if (data === 'nav:positions') {
        const view = await renderPositions(this.deps);
        await this.sendCardView(token, chatId, view);
        await answer('已打开持仓');
        return;
      }

      if (data === 'nav:trades') {
        const view = await renderRecentTrades();
        await this.sendCardView(token, chatId, view);
        await answer('已打开成交');
        return;
      }

      if (data === 'nav:diagnostics') {
        const view = await renderDiagnostics();
        await this.sendCardView(token, chatId, view);
        await answer('已打开诊断');
        return;
      }

      if (data.startsWith('diag:')) {
        const id = Number(data.slice(5));
        const view = await renderDiagnostics(Number.isInteger(id) ? id : undefined);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新诊断 ✓' : '已切换诊断 ✓');
        return;
      }

      if (data === 'cancel') {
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
        const verb = action === 'stop' ? '停止' : '启动';
        // 与 Web 控制路由（traderControlRoutes.ts）保持一致：历史 dry_run=NULL 默认固化为模拟盘，
        // 严禁确认卡片提示「模拟盘无真实资金风险」而实际执行时按 env.dryRun=false 启动实盘。
        const effectiveDryRun = trader.dryRun ?? true;
        const warn =
          effectiveDryRun === false
            ? '提示  🚨 当前为实盘资金模式，请确认'
            : '提示  模拟盘模式，无真实资金风险';
        const text = [
          `<b>⚠️ 二次确认 · ${verb} ${escapeTelegramHtml(trader.name)}</b>`,
          '',
          tgCard([
            `目标  #${trader.id} · ${tgAccountTag(effectiveDryRun)} · ${tgModeLabel(trader.mode)}`,
            warn,
          ]),
        ].join('\n');
        await this.notifier.sendInteractiveMessage(token, chatId, text, {
          inline_keyboard: [
            [
              { text: `✅ 确认${verb}`, callback_data: `do:${action}:${trader.id}` },
              { text: '❌ 取消', callback_data: 'cancel' },
            ],
          ],
        });
        await answer('请确认');
        return;
      }

      const doMatch = /^do:(start|stop):(\d+)$/.exec(data);
      if (doMatch) {
        const action = doMatch[1] as 'start' | 'stop';
        const id = Number(doMatch[2]);
        const trader = traderStore.get(id);
        if (!trader) {
          await answer('找不到该机器人');
          return;
        }
        if (action === 'stop') {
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
                `目标  #${trader.id} ${escapeTelegramHtml(trader.name)} (${tgAccountTag(trader.dryRun)})`,
                `状态  已安全停止`,
              ]),
            ].join('\n'),
            TELEGRAM_MAIN_KEYBOARD,
          );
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
                `目标  #${trader.id} ${escapeTelegramHtml(trader.name)} (${tgAccountTag(dryRun)})`,
                `状态  正在启动中…`,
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
                `目标  #${trader.id} ${escapeTelegramHtml(trader.name)}`,
                `原因  ${escapeTelegramHtml(result.error ?? '未知原因')}`,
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
