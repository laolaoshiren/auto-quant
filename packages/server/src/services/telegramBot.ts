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
  positions as positionStore,
  settings,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import type { TraderManager } from '../trader/manager.js';
import {
  escapeTelegramHtml,
  fmtTgHoldMinutes,
  fmtTgPrice,
  fmtTgShortTime,
  fmtTgSignedPct,
  fmtTgSignedUsd,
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

type InlineView = {
  text: string;
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] };
};

/** 紧凑止损/止盈合并一行，减少手机端纵向滚动；无止损醒目提醒。 */
function formatProtectionCompactLine(params: {
  isLong: boolean;
  entryPrice: number;
  markPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
}): string {
  const { isLong, entryPrice, markPrice, stopLoss, takeProfit } = params;

  let slPart: string;
  if (stopLoss === null || !Number.isFinite(stopLoss) || stopLoss <= 0) {
    slPart = `止损 ⚠️ <b>无止损</b>`;
  } else {
    const distPct = markPrice > 0 ? (Math.abs(markPrice - stopLoss) / markPrice) * 100 : null;
    let lockTag = '';
    if (entryPrice > 0) {
      const lockedPct = isLong
        ? (stopLoss - entryPrice) / entryPrice
        : (entryPrice - stopLoss) / entryPrice;
      if (lockedPct > 0.0015) {
        lockTag = ' 🔒锁盈';
      } else if (lockedPct >= -0.0015) {
        lockTag = ' 🔒保本';
      }
    }
    const distSuffix = distPct !== null ? ` (${distPct.toFixed(1)}%)` : '';
    slPart = `止损 <code>${fmtTgPrice(stopLoss)}</code>${lockTag}${distSuffix}`;
  }

  let tpPart: string;
  if (takeProfit === null || !Number.isFinite(takeProfit) || takeProfit <= 0) {
    tpPart = `止盈 —`;
  } else {
    const distPct = markPrice > 0 ? (Math.abs(takeProfit - markPrice) / markPrice) * 100 : null;
    const distSuffix = distPct !== null ? ` (${distPct.toFixed(1)}%)` : '';
    tpPart = `止盈 <code>${fmtTgPrice(takeProfit)}</code>${distSuffix}`;
  }

  return `${slPart} · ${tpPart}`;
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
    `<i>点下方按钮随时查账，发送指令时顶栏会提示「正在输入…」</i>`,
    '',
    tgCard([
      `<b>📊 账户总览</b> · 净值、总盈亏与今日表现`,
      `<b>📈 当前持仓</b> · 实时浮盈、保本锁盈与止盈止损`,
      `<b>🩺 交易诊断</b> · 胜率、盈亏比与手续费诊断`,
      `<b>📋 最近成交</b> · 最新 6 笔平仓明细`,
      `<b>🤖 机器人列表</b> · 运行状态与二次确认启停`,
      `<b>☀️ 今日简报</b> · 今日北京时间战报`,
    ]),
  ].join('\n');
  return { text, replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

async function renderOverview(deps: TelegramBotDeps): Promise<InlineView> {
  const list = traderStore.list();
  const timeTag = escapeTelegramHtml(fmtTgShortTime());
  const quickBar = inlineMarkup([
    [
      { text: '🔄 刷新', callback_data: 'ov:refresh' },
      { text: '📈 持仓', callback_data: 'nav:positions' },
      { text: '🩺 诊断', callback_data: 'nav:diagnostics' },
    ],
  ]);

  if (list.length === 0) {
    return {
      text: [`<b>📊 账户总览</b>  <i>${timeTag}</i>`, '', tgCard(['💤 暂无机器人，请先在控制台创建。'])].join('\n'),
      replyMarkup: quickBar,
    };
  }

  const openByTrader = new Map<number, ReturnType<typeof positionStore.open>>();
  const allOpenSymbols = new Set<string>();
  for (const t of list) {
    const open = positionStore.open(t.id);
    openByTrader.set(t.id, open);
    for (const p of open) allOpenSymbols.add(p.symbol);
  }
  const markMap = await fetchLiveMarkPrices(deps, allOpenSymbols);

  const todayStart = beijingDayStartIso();
  const rows = list.map((t) => {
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
    const todayTrades = tradeStore.list(t.id, 100).filter((tr) => tr.closedAt >= todayStart);
    const todayNet = todayTrades.reduce((s, tr) => s + tr.netPnl, 0);
    return {
      trader: t,
      isLive: t.dryRun === false,
      running,
      st,
      stats,
      unrealizedPnl,
      initial,
      equity,
      totalPnl,
      returnPct,
      openCount: open.length,
      todayCount: todayTrades.length,
      todayNet,
    };
  });

  // 实盘优先排序，手机首屏先看真金白银
  rows.sort((a, b) => Number(b.isLive) - Number(a.isLive) || a.trader.id - b.trader.id);

  const lines: string[] = [`<b>📊 账户总览</b>  <i>${timeTag}</i>`];

  // 仅存在活跃高危宏观/排雷事件时附加 1 行提示，平时 0 噪音
  const activeAlerts = (getSharedEventRadar()?.getActiveEvents() ?? []).filter(
    (ev) => ev.severity === 'critical' || (ev.scope === 'macro' && ev.severity === 'warn'),
  );
  if (activeAlerts.length > 0) {
    const topEv = activeAlerts[0]!;
    const more = activeAlerts.length > 1 ? ` +${activeAlerts.length - 1}` : '';
    lines.push(
      `${topEv.severity === 'critical' ? '🚨' : '⚠️'} <i>${escapeTelegramHtml(topEv.title)}${more}</i>`,
    );
  }

  // 仅当某组有 ≥ 2 台机器人时显示 1 行极简合计，避免单台机器人上下重复画两遍卡片
  const rollupLines: string[] = [];
  for (const group of [
    { label: '💼 实盘合计', items: rows.filter((r) => r.isLive) },
    { label: '🧪 模拟合计', items: rows.filter((r) => !r.isLive) },
  ]) {
    if (group.items.length < 2) continue;
    const gInitial = group.items.reduce((s, r) => s + r.initial, 0);
    const gEquity = group.items.reduce((s, r) => s + r.equity, 0);
    const gTotalPnl = group.items.reduce((s, r) => s + r.totalPnl, 0);
    const gOpenCount = group.items.reduce((s, r) => s + r.openCount, 0);
    const gRetPct = gInitial > 0 ? (gTotalPnl / gInitial) * 100 : 0;
    rollupLines.push(
      `${group.label} <b>${gEquity.toFixed(2)} U</b>（${tgPnlDot(gTotalPnl)}<b>${fmtTgSignedUsd(gTotalPnl)}</b> ${fmtTgSignedPct(gRetPct, 1)} · ${gOpenCount}仓）`,
    );
  }
  if (rollupLines.length > 0) {
    lines.push(rollupLines.join('\n'));
  }

  const traderBlocks = rows.map((r) => {
    const stateSuffix = r.running && r.st === 'running' ? '' : ` · ${traderStatusLabel(r.st)}`;
    const wrPart =
      r.stats.totalTrades > 0
        ? `胜率 ${Math.round(r.stats.winRatePercent)}%（${r.stats.totalTrades}笔）`
        : '暂无平仓';
    return [
      `${statusEmoji(r.st, r.running)} <b>${escapeTelegramHtml(r.trader.name)}</b>  <i>#${r.trader.id} · ${tgAccountTag(r.trader.dryRun)} · ${tgModeLabel(r.trader.mode)}${stateSuffix}</i>`,
      tgCard([
        `净值 <b>${r.equity.toFixed(2)} U</b>　总盈亏 ${tgPnlDot(r.totalPnl)} <b>${fmtTgSignedUsd(r.totalPnl)}</b> (${fmtTgSignedPct(r.returnPct, 1)})`,
        `浮盈 <code>${fmtTgSignedUsd(r.unrealizedPnl)}</code>　今日 <code>${fmtTgSignedUsd(r.todayNet)}</code>`,
        `持仓 <b>${r.openCount}</b> 笔 · ${wrPart}`,
      ]),
    ].join('\n');
  });

  lines.push('', traderBlocks.join('\n\n'));
  return { text: lines.join('\n'), replyMarkup: quickBar };
}

async function renderPositions(deps: TelegramBotDeps): Promise<InlineView> {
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
  openRows.sort((a, b) => Number(b.trader.dryRun === false) - Number(a.trader.dryRun === false) || a.trader.id - b.trader.id);

  const markMap = await fetchLiveMarkPrices(deps, allSymbols);
  const timeTag = escapeTelegramHtml(fmtTgShortTime());
  const replyMarkup = inlineMarkup([
    [
      { text: '🔄 刷新持仓', callback_data: 'pos:refresh' },
      { text: '📊 总览', callback_data: 'nav:overview' },
    ],
  ]);

  if (openRows.length === 0) {
    return {
      text: [
        `<b>📈 当前持仓</b>  <i>${timeTag}</i>`,
        '',
        tgCard(['💤 当前空仓，等待信号中。']),
      ].join('\n'),
      replyMarkup,
    };
  }

  let liveCount = 0;
  let liveUpnl = 0;
  let paperCount = 0;
  let paperUpnl = 0;

  const traderSections: string[] = [];

  for (const { trader, rows } of openRows) {
    let traderUpnl = 0;
    const itemBlocks: string[] = [];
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
      const sym = escapeTelegramHtml(tgShortSymbol(p.symbol));
      const dirWord = isLong ? '多' : '空';
      itemBlocks.push(
        [
          `${tgPnlDot(upnl)} <b>${sym}</b> ${dirWord} ${p.leverage}x　<b>${fmtTgSignedUsd(upnl)}</b> (${fmtTgSignedPct(roePct, 1)})`,
          `<code>${fmtTgPrice(p.entry_price)} → ${fmtTgPrice(mark)}</code> · 持 ${fmtTgHoldMinutes(holdMin)}`,
          formatProtectionCompactLine({
            isLong,
            entryPrice: p.entry_price,
            markPrice: mark,
            stopLoss: p.stop_loss,
            takeProfit: p.take_profit,
          }),
        ].join('\n'),
      );
    }

    if (trader.dryRun === false) {
      liveCount += rows.length;
      liveUpnl += traderUpnl;
    } else {
      paperCount += rows.length;
      paperUpnl += traderUpnl;
    }

    traderSections.push(
      [
        `${tgAccountBadge(trader.dryRun)} <b>${escapeTelegramHtml(trader.name)}</b>  <i>#${trader.id} · ${rows.length} 笔 · ${fmtTgSignedUsd(traderUpnl)}</i>`,
        tgCard([itemBlocks.join('\n\n')]),
      ].join('\n'),
    );
  }

  const summaryBits: string[] = [];
  if (liveCount > 0) summaryBits.push(`实盘 ${tgPnlDot(liveUpnl)} <b>${fmtTgSignedUsd(liveUpnl)}</b>`);
  if (paperCount > 0) summaryBits.push(`模拟 ${tgPnlDot(paperUpnl)} <b>${fmtTgSignedUsd(paperUpnl)}</b>`);

  const text = [
    `<b>📈 当前持仓 · ${liveCount + paperCount} 笔</b>  <i>${timeTag}</i>`,
    summaryBits.join('　｜　'),
    '',
    traderSections.join('\n\n'),
  ].join('\n');

  return { text, replyMarkup };
}

function renderRecentTrades(): InlineView {
  const list = traderStore.list();
  const merged: Array<{ trader: Trader; trade: ReturnType<typeof tradeStore.list>[number] }> = [];
  for (const t of list) {
    for (const tr of tradeStore.list(t.id, 6)) {
      merged.push({ trader: t, trade: tr });
    }
  }
  merged.sort((a, b) => (b.trade.closedAt > a.trade.closedAt ? 1 : -1));
  const top = merged.slice(0, 6);

  const replyMarkup = inlineMarkup([
    [
      { text: '🔄 刷新成交', callback_data: 'trades:refresh' },
      { text: '📊 总览', callback_data: 'nav:overview' },
    ],
  ]);

  if (top.length === 0) {
    return {
      text: [`<b>📋 最近成交</b>`, '', tgCard(['💤 暂无已平仓记录。'])].join('\n'),
      replyMarkup,
    };
  }

  const sumNet = top.reduce((s, x) => s + x.trade.netPnl, 0);
  const itemBlocks = top.map(({ trader, trade }) => {
    const sym = escapeTelegramHtml(tgShortSymbol(trade.symbol));
    const dirWord = trade.side === 'long' ? '多' : '空';
    const reason = closeReasonLabel(trade.closeReason, trade.netPnl);
    // `trade.fee` 入库时已是双边总手续费（entryFee + exitFee）
    const totalFee = trade.fee ?? 0;
    return [
      `${tgPnlDot(trade.netPnl)} <b>${sym}</b> ${dirWord} ${trade.leverage}x　<b>${fmtTgSignedUsd(trade.netPnl)}</b>`,
      `<i>${escapeTelegramHtml(reason)} · 费 ${totalFee.toFixed(2)} U · #${trader.id} ${escapeTelegramHtml(trader.name)} · ${escapeTelegramHtml(fmtTgShortTime(trade.closedAt))}</i>`,
    ].join('\n');
  });

  return {
    text: [
      `<b>📋 最近成交 · 近 ${top.length} 笔</b>  <b>${fmtTgSignedUsd(sumNet)}</b>`,
      '',
      tgCard([itemBlocks.join('\n\n')]),
    ].join('\n'),
    replyMarkup,
  };
}

function renderDiagnostics(targetTraderId?: number): InlineView {
  const list = traderStore.list();
  const fallbackMarkup = inlineMarkup([
    [{ text: '📊 总览', callback_data: 'nav:overview' }],
  ]);

  if (list.length === 0) {
    return {
      text: [`<b>🩺 交易诊断</b>`, '', tgCard(['💤 暂无机器人。'])].join('\n'),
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

  const lines: string[] = [
    `<b>🩺 交易诊断 · ${escapeTelegramHtml(picked.name)}</b>`,
    `<i>#${picked.id} · ${tgAccountTag(picked.dryRun)} · ${tgModeLabel(picked.mode)} · ${escapeTelegramHtml(fmtTgShortTime())}</i>`,
    '',
  ];

  if (summary.totalTrades === 0) {
    lines.push(tgCard(['💤 暂无已平仓样本，成交后自动生成诊断。']));
  } else {
    lines.push(
      tgCard([
        `净盈亏 ${tgPnlDot(summary.netPnl)} <b>${fmtTgSignedUsd(summary.netPnl)}</b>（${summary.totalTrades}笔 · ${summary.wins}胜${summary.losses}负）`,
        `胜率 <b>${summary.winRatePct.toFixed(1)}%</b>　盈亏比 <b>${summary.payoffRatio.toFixed(2)}:1</b>　PF <b>${summary.profitFactor.toFixed(2)}</b>`,
        `手续费 <code>${summary.totalFee.toFixed(2)} U</code>（吞噬 ${summary.feeDragPct.toFixed(1)}%）`,
      ]),
    );
  }

  const notes: string[] = [];
  const topLeak = byCloseReason.find((r) => r.isLeak);
  if (topLeak) {
    notes.push(
      `⚠️ 漏水口：<b>${escapeTelegramHtml(topLeak.label)}</b>（${topLeak.count}笔 · ${fmtTgSignedUsd(topLeak.netPnl)}）`,
    );
  }
  if (counterfactualSummary.evaluatedCount > 0) {
    notes.push(
      `🔍 反事实：躲坑 <b>${counterfactualSummary.savedLossCount}</b> · 早下车 <b>${counterfactualSummary.cutWinnerCount}</b> · 中性 ${counterfactualSummary.neutralCount}`,
    );
  }
  for (const ins of insights.slice(0, 3)) {
    const icon = ins.level === 'bad' ? '🔴' : ins.level === 'good' ? '🟢' : '🟡';
    notes.push(`${icon} ${escapeTelegramHtml(ins.title)}`);
  }
  if (notes.length > 0) {
    lines.push('', tgSection('重点观察'), tgCard(notes));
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
    { text: '🔄 刷新诊断', callback_data: `diag:${picked.id}` },
    { text: '📊 总览', callback_data: 'nav:overview' },
  ]);

  return { text: lines.join('\n'), replyMarkup: inlineMarkup(rows) };
}

function renderTradersControl(deps: TelegramBotDeps): InlineView {
  const list = traderStore.list();
  if (list.length === 0) {
    return {
      text: [`<b>🤖 机器人列表</b>`, '', tgCard(['💤 暂无机器人，请先在控制台创建。'])].join('\n'),
      replyMarkup: inlineMarkup([[{ text: '📊 总览', callback_data: 'nav:overview' }]]),
    };
  }

  const sorted = [...list].sort(
    (a, b) => Number(b.dryRun === false) - Number(a.dryRun === false) || a.id - b.id,
  );
  const runningCount = sorted.filter((t) => deps.manager.isRunning(t.id)).length;

  const itemBlocks: string[] = [];
  const keyboard: TelegramInlineButton[][] = [];

  for (const t of sorted.slice(0, 8)) {
    const running = deps.manager.isRunning(t.id);
    const st = deps.manager.statusOf(t.id);
    const stats = computeTraderStats(t.id);
    const initial =
      stats.initialEquity > 0
        ? stats.initialEquity
        : t.paperStartingBalance > 0
          ? t.paperStartingBalance
          : 0;
    const totalPnl = stats.realizedPnl + stats.unrealizedPnl;
    const eq = initial > 0 ? initial + totalPnl : stats.equity;
    const retPct = initial > 0 ? (totalPnl / initial) * 100 : 0;
    const openCount = positionStore.open(t.id).length;

    itemBlocks.push(
      [
        `${statusEmoji(st, running)} <b>#${t.id} ${escapeTelegramHtml(t.name)}</b>  <i>${tgAccountTag(t.dryRun)} · ${tgModeLabel(t.mode)} · ${t.cycleIntervalMinutes}m</i>`,
        `${traderStatusLabel(st)} · 净值 <b>${eq.toFixed(2)} U</b> (${fmtTgSignedPct(retPct, 1)}) · ${openCount} 仓`,
      ].join('\n'),
    );

    const shortName = t.name.slice(0, 8);
    keyboard.push([
      running
        ? { text: `⏸ 停止 #${t.id} ${shortName}`, callback_data: `ask:stop:${t.id}` }
        : { text: `▶ 启动 #${t.id} ${shortName}`, callback_data: `ask:start:${t.id}` },
      { text: `🩺 诊断 #${t.id}`, callback_data: `diag:${t.id}` },
    ]);
  }

  keyboard.push([
    { text: '🔄 刷新列表', callback_data: 'traders:refresh' },
    { text: '📊 总览', callback_data: 'nav:overview' },
  ]);

  const text = [
    `<b>🤖 机器人列表</b>  <i>${runningCount} 运行中 / 共 ${sorted.length} 台 · ${escapeTelegramHtml(fmtTgShortTime())}</i>`,
    '',
    tgCard([itemBlocks.join('\n\n')]),
  ].join('\n');

  return { text, replyMarkup: inlineMarkup(keyboard) };
}

function renderTodayReport(deps: TelegramBotDeps): InlineView {
  const todayStart = beijingDayStartIso();
  const list = traderStore.list();
  const timeTag = escapeTelegramHtml(fmtTgShortTime());
  const replyMarkup = inlineMarkup([
    [
      { text: '🔄 刷新简报', callback_data: 'report:refresh' },
      { text: '📊 总览', callback_data: 'nav:overview' },
    ],
  ]);

  const liveBlocks: string[] = [];
  const paperBlocks: string[] = [];

  for (const t of list) {
    const running = deps.manager.isRunning(t.id);
    const openPos = positionStore.open(t.id);
    const todayTrades = tradeStore.list(t.id, 200).filter((tr) => tr.closedAt >= todayStart);
    if (!running && openPos.length === 0 && todayTrades.length === 0) continue;

    const net = todayTrades.reduce((s, tr) => s + tr.netPnl, 0);
    // `tr.fee` 入库时已是双边总手续费（entryFee + exitFee）
    const fee = todayTrades.reduce((s, tr) => s + tr.fee, 0);
    const wins = todayTrades.filter((tr) => tr.netPnl > 0).length;
    const wr = todayTrades.length > 0 ? Math.round((wins / todayTrades.length) * 100) : 0;
    const stats = computeTraderStats(t.id);
    const initial =
      stats.initialEquity > 0
        ? stats.initialEquity
        : t.paperStartingBalance > 0
          ? t.paperStartingBalance
          : 0;
    const totalPnl = stats.realizedPnl + stats.unrealizedPnl;
    const eq = initial > 0 ? initial + totalPnl : stats.equity;
    const retPct = initial > 0 ? (totalPnl / initial) * 100 : 0;
    const st = deps.manager.statusOf(t.id);
    const tradeMeta =
      todayTrades.length > 0
        ? `${todayTrades.length}笔 · 胜率 ${wr}% · 费 ${fee.toFixed(2)} U`
        : '无平仓';

    const block = [
      `${statusEmoji(st, running)} <b>${escapeTelegramHtml(t.name)}</b>  <i>#${t.id} · ${tgModeLabel(t.mode)}</i>`,
      tgCard([
        `今日 ${tgPnlDot(net)} <b>${fmtTgSignedUsd(net)}</b>（${tradeMeta}）`,
        `净值 <b>${eq.toFixed(2)} U</b>　累计 <b>${fmtTgSignedUsd(totalPnl)}</b> (${fmtTgSignedPct(retPct, 1)})`,
        `持仓 <b>${openPos.length}</b> 笔 · ${traderStatusLabel(st)}`,
      ]),
    ].join('\n');

    if (t.dryRun === false) liveBlocks.push(block);
    else paperBlocks.push(block);
  }

  const lines: string[] = [
    `<b>☀️ 今日简报</b>  <i>${timeTag} · 00:00 至今</i>`,
  ];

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

  return { text: lines.join('\n'), replyMarkup };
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
   * 收到消息/按钮后立即向 Telegram 顶栏发送 `typing`（显示「正在输入…」），
   * 并每 4 秒续期一次直到响应发出（Telegram 原生 5 秒过期），彻底消除等待期间无反馈。
   */
  private async withTyping<T>(token: string, chatId: string, work: () => Promise<T>): Promise<T> {
    await this.notifier.sendChatAction(token, chatId, 'typing').catch(() => false);
    const timer = setInterval(() => {
      void this.notifier.sendChatAction(token, chatId, 'typing').catch(() => false);
    }, TYPING_HEARTBEAT_MS);
    timer.unref?.();
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  private async dispatchText(rawText: string, token: string, chatId: string): Promise<void> {
    await this.withTyping(token, chatId, async () => {
      const cmd = rawText.split(/\s+/)[0]?.toLowerCase().replace(/@.+$/, '') ?? '';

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
        const view = renderDiagnostics();
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/trades' || rawText === '📋 最近成交') {
        const view = renderRecentTrades();
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/traders' || rawText === '🤖 机器人列表') {
        const view = renderTradersControl(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }
      if (cmd === '/report' || rawText === '☀️ 今日简报') {
        const view = renderTodayReport(this.deps);
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        return;
      }

      // `/start`、`/help` 或任意其它输入 → 立即弹出帮助说明并挂载常驻底部快捷按钮
      const welcome = renderWelcome();
      await this.notifier.sendInteractiveMessage(token, chatId, welcome.text, welcome.replyMarkup);
    });
  }

  /** 优先原地刷新当前消息卡片（避免点刷新刷屏）；编辑失败时自动回退为新消息。 */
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
  ): Promise<void> {
    const answer = async (text?: string) => {
      await this.notifier.callBotApi(token, 'answerCallbackQuery', {
        callback_query_id: callbackId,
        ...(text ? { text } : {}),
      });
    };

    await this.withTyping(token, chatId, async () => {
      if (data === 'ov:refresh') {
        const view = await renderOverview(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新数据 ✓' : '已刷新总览 ✓');
        return;
      }

      if (data === 'pos:refresh') {
        const view = await renderPositions(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新持仓 ✓' : '已刷新持仓 ✓');
        return;
      }

      if (data === 'trades:refresh') {
        const view = renderRecentTrades();
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新成交 ✓' : '已刷新成交 ✓');
        return;
      }

      if (data === 'traders:refresh') {
        const view = renderTradersControl(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新状态 ✓' : '已刷新列表 ✓');
        return;
      }

      if (data === 'report:refresh') {
        const view = renderTodayReport(this.deps);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新简报 ✓' : '已刷新简报 ✓');
        return;
      }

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
        const view = renderRecentTrades();
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        await answer('已打开成交');
        return;
      }

      if (data === 'nav:diagnostics') {
        const view = renderDiagnostics();
        await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
        await answer('已打开诊断');
        return;
      }

      if (data.startsWith('diag:')) {
        const id = Number(data.slice(5));
        const view = renderDiagnostics(Number.isInteger(id) ? id : undefined);
        const res = await this.updateInPlaceOrSend(token, chatId, messageId, view);
        await answer(res.notModified ? '已是最新诊断 ✓' : '已切换诊断 ✓');
        return;
      }

      if (data === 'cancel') {
        await this.editStatusOrSend(
          token,
          chatId,
          messageId,
          '↩️ <i>已取消操作，未做任何改动。</i>',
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
            ? '🚨 <b>注意：当前为实盘资金模式</b>'
            : '<i>模拟盘，无真实资金风险</i>';
        const text = [
          `<b>⚠️ 二次确认 · ${verb} #${trader.id} ${escapeTelegramHtml(trader.name)}</b>`,
          '',
          tgCard([
            `${tgAccountBadge(effectiveDryRun)} · ${tgModeLabel(trader.mode)}`,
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
              tgCard([`<b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>（${tgAccountTag(trader.dryRun)}）已安全停止。`]),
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
              tgCard([`<b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>（${tgAccountTag(dryRun)}）启动中…`]),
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
                `<b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>`,
                `原因：${escapeTelegramHtml(result.error ?? '未知原因')}`,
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
