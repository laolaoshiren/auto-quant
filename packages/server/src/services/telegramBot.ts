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
  fmtBeijingTime,
  traderStatusLabel,
  type Trader,
  type TraderMode,
} from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { env } from '../env.js';
import { createLogger } from '../logger.js';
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
  escapeTelegramHtml,
  TELEGRAM_MAIN_KEYBOARD,
  type TelegramInlineButton,
  type TelegramNotifier,
  type TelegramReplyMarkup,
} from './telegramNotifier.js';
import { buildTradeQualityReport } from './tradeQuality.js';

const log = createLogger('notify:telegram');

const POLL_TIMEOUT_SECONDS = 25;
const POLL_HTTP_TIMEOUT_MS = 35_000;
const STALE_MESSAGE_MAX_AGE_SECONDS = 180;
const MENU_BOOTSTRAPPED_KEY = 'telegram_menu_bootstrapped_chat';

const BOT_COMMANDS = [
  { command: 'start', description: '呼出底部快捷操作按钮' },
  { command: 'overview', description: '查看账户与全队运行总览' },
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

const MODE_CN: Record<TraderMode, string> = {
  ai_managed: '智能托管',
  quant: '纯量化',
  strategy: '固定策略',
};

function fmtSigned(v: number, digits = 2): string {
  const sign = v >= 0 ? '+' : '-';
  return `${sign}${Math.abs(v).toFixed(digits)} U`;
}

function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1000) return v.toFixed(2);
  if (v >= 1) return v.toFixed(4);
  return v.toPrecision(5);
}

function statusEmoji(status: string, running: boolean): string {
  if (running && status === 'running') return '🟢';
  if (status === 'starting') return '🟡';
  if (status === 'error' || status === 'safe_mode') return '🔴';
  return '⚪';
}

function tradeModeTag(t: Trader): string {
  return t.dryRun === false ? '实盘' : '模拟';
}

/* -------------------------------------------------------------------------- */
/*  Message Renderers                                                          */
/* -------------------------------------------------------------------------- */

function renderWelcome(): { text: string; replyMarkup: TelegramReplyMarkup } {
  const text =
    `<b>🤖 AutoQuant 交易控制台已就绪</b>\n\n` +
    `已为你启用底部快捷操作按钮，直接点击即可：\n` +
    `• <b>📊 账户总览</b>：全部机器人净值、今日盈亏与运行状态\n` +
    `• <b>📈 当前持仓</b>：实时持仓、浮盈与止损止盈位\n` +
    `• <b>🩺 交易诊断</b>：盈亏比、手续费吞噬、漏水口与反事实回验\n` +
    `• <b>📋 最近成交</b>：最新 6 笔平仓明细\n` +
    `• <b>🤖 机器人列表</b>：查看并安全启停机器人（带二次确认）\n` +
    `• <b>☀️ 今日简报</b>：随时查看今日北京时间战报`;
  return { text, replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

function fmtSignedPct(v: number): string {
  const sign = v >= 0 ? '+' : '-';
  return `${sign}${Math.abs(v).toFixed(2)}%`;
}

function renderOverview(deps: TelegramBotDeps): { text: string; replyMarkup: TelegramReplyMarkup } {
  const list = traderStore.list();
  if (list.length === 0) {
    return {
      text: '<b>📊 账户总览</b>\n暂无机器人，请先在控制台创建。',
      replyMarkup: TELEGRAM_MAIN_KEYBOARD,
    };
  }

  const todayStart = beijingDayStartIso();
  const rows = list.map((t) => {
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
    const equity = initial > 0 ? initial + totalPnl : stats.equity;
    const returnPct = initial > 0 ? (totalPnl / initial) * 100 : 0;
    const openCount = positionStore.open(t.id).length;
    const todayTrades = tradeStore.list(t.id, 100).filter((tr) => tr.closedAt >= todayStart);
    const todayNet = todayTrades.reduce((s, tr) => s + tr.netPnl, 0);
    return {
      trader: t,
      isLive: t.dryRun === false,
      running,
      st,
      stats,
      initial,
      equity,
      totalPnl,
      returnPct,
      openCount,
      todayCount: todayTrades.length,
      todayNet,
    };
  });

  const lines: string[] = [
    `<b>📊 AutoQuant 账户总览</b>`,
    `更新时间：${escapeTelegramHtml(fmtBeijingTime(Date.now(), 'full'))}（北京时间）`,
  ];

  // 实盘与模拟盘分口径汇总，严禁将模拟资金混入实盘总盈亏
  for (const group of [
    { label: '💼 实盘汇总', items: rows.filter((r) => r.isLive) },
    { label: '🧪 模拟盘汇总', items: rows.filter((r) => !r.isLive) },
  ]) {
    if (group.items.length === 0) continue;
    const gInitial = group.items.reduce((s, r) => s + r.initial, 0);
    const gEquity = group.items.reduce((s, r) => s + r.equity, 0);
    const gTotalPnl = group.items.reduce((s, r) => s + r.totalPnl, 0);
    const gTodayNet = group.items.reduce((s, r) => s + r.todayNet, 0);
    const gRetPct = gInitial > 0 ? (gTotalPnl / gInitial) * 100 : 0;
    lines.push(
      `\n<b>${group.label}（${group.items.length} 台）</b>\n` +
        `总盈亏：<b>${fmtSigned(gTotalPnl)}（${fmtSignedPct(gRetPct)}）</b>｜今日 ${fmtSigned(gTodayNet)}\n` +
        `总权益：<code>${gEquity.toFixed(2)} U</code>（本金 ${gInitial.toFixed(2)} U）`,
    );
  }

  for (const r of rows) {
    const modeLabel = MODE_CN[r.trader.mode] ?? r.trader.mode;
    const wrPart =
      r.stats.totalTrades > 0
        ? `${r.stats.totalTrades}笔 · 胜率 ${Math.round(r.stats.winRatePercent)}%`
        : '0笔';
    lines.push(
      `\n${statusEmoji(r.st, r.running)} <b>#${r.trader.id} ${escapeTelegramHtml(r.trader.name)}</b>` +
        `（${tradeModeTag(r.trader)} · ${modeLabel} · ${traderStatusLabel(r.st)}）\n` +
        `总盈亏：<b>${fmtSigned(r.totalPnl)}（${fmtSignedPct(r.returnPct)}）</b>· 权益 <code>${r.equity.toFixed(2)} U</code>\n` +
        `构成：已实现 ${fmtSigned(r.stats.realizedPnl)}（${wrPart}）+ 浮盈 ${fmtSigned(r.stats.unrealizedPnl)}\n` +
        `今日：<b>${fmtSigned(r.todayNet)}</b>（${r.todayCount} 笔）· 持仓 <b>${r.openCount}</b> 笔 · ${r.trader.cycleIntervalMinutes}m`,
    );
  }

  return { text: lines.join('\n'), replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

async function renderPositions(
  deps: TelegramBotDeps,
): Promise<{ text: string; replyMarkup: TelegramReplyMarkup }> {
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

  const markMap = new Map<string, number>();
  if (allSymbols.size > 0 && deps.publicConnection?.market?.ticker24h) {
    try {
      const tickers = await deps.publicConnection.market.ticker24h();
      for (const tk of tickers) {
        const px = Number(tk.lastPrice);
        if (allSymbols.has(tk.symbol) && Number.isFinite(px) && px > 0) {
          markMap.set(tk.symbol, px);
        }
      }
    } catch {
      /* 公共行情抖动时降级展示入场价，不阻塞响应 */
    }
  }

  const lines: string[] = [
    `<b>📈 当前实时持仓</b>`,
    `时间：${escapeTelegramHtml(fmtBeijingTime(Date.now(), 'full'))}`,
  ];

  if (openRows.length === 0) {
    lines.push('\n当前全部机器人均为空仓，等待雷达信号。');
  } else {
    for (const { trader, rows } of openRows) {
      lines.push(`\n<b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>（${tradeModeTag(trader)}）`);
      for (const p of rows) {
        const isLong = p.side === 'long';
        const mark = markMap.get(p.symbol) ?? p.entry_price;
        const upnl = (isLong ? mark - p.entry_price : p.entry_price - mark) * p.quantity;
        const pct =
          p.entry_price > 0
            ? ((isLong ? mark - p.entry_price : p.entry_price - mark) / p.entry_price) * 100 * p.leverage
            : 0;
        const holdH = Math.max(0.1, (Date.now() - Date.parse(p.opened_at)) / 3_600_000);
        const dir = isLong ? '🟢多' : '🔴空';
        lines.push(
          `${dir} <b>${escapeTelegramHtml(p.symbol)}</b> ${p.leverage}x · 持仓 ${holdH.toFixed(1)}h\n` +
            `  入场 <code>${fmtPrice(p.entry_price)}</code> → 现价 <code>${fmtPrice(mark)}</code>\n` +
            `  浮盈 <b>${fmtSigned(upnl)}</b>（${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%）\n` +
            `  保护 SL <code>${fmtPrice(p.stop_loss)}</code> / TP <code>${fmtPrice(p.take_profit)}</code>`,
        );
      }
    }
  }

  return {
    text: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: [[{ text: '🔄 刷新实时持仓', callback_data: 'pos:refresh' }]],
    },
  };
}

function renderRecentTrades(): { text: string; replyMarkup: TelegramReplyMarkup } {
  const list = traderStore.list();
  const merged: Array<{ trader: Trader; trade: ReturnType<typeof tradeStore.list>[number] }> = [];
  for (const t of list) {
    for (const tr of tradeStore.list(t.id, 6)) {
      merged.push({ trader: t, trade: tr });
    }
  }
  merged.sort((a, b) => (b.trade.closedAt > a.trade.closedAt ? 1 : -1));
  const top = merged.slice(0, 6);

  const lines: string[] = [`<b>📋 最近平仓成交（最新 ${top.length} 笔）</b>`];
  if (top.length === 0) {
    lines.push('\n暂无已平仓成交记录。');
  } else {
    for (const { trader, trade } of top) {
      const icon = trade.netPnl >= 0 ? '💰' : '🛡️';
      const dir = trade.side === 'long' ? '多' : '空';
      const reason = closeReasonLabel(trade.closeReason, trade.netPnl);
      lines.push(
        `\n${icon} <b>${escapeTelegramHtml(trade.symbol)}</b>（${dir} ${trade.leverage}x · #${trader.id} ${escapeTelegramHtml(trader.name)}）\n` +
          `  净盈亏 <b>${fmtSigned(trade.netPnl)}</b> · ${escapeTelegramHtml(reason)}\n` +
          `  平仓 ${escapeTelegramHtml(fmtBeijingTime(trade.closedAt, 'full'))}`,
      );
    }
  }
  return { text: lines.join('\n'), replyMarkup: TELEGRAM_MAIN_KEYBOARD };
}

function renderDiagnostics(targetTraderId?: number): { text: string; replyMarkup: TelegramReplyMarkup } {
  const list = traderStore.list();
  if (list.length === 0) {
    return { text: '<b>🩺 交易诊断</b>\n暂无机器人。', replyMarkup: TELEGRAM_MAIN_KEYBOARD };
  }

  const picked =
    (targetTraderId !== undefined ? list.find((t) => t.id === targetTraderId) : undefined) ??
    list.find((t) => t.dryRun === false && t.status === 'running') ??
    list.find((t) => t.status === 'running') ??
    list[0]!;

  const report = buildTradeQualityReport(picked.id);
  const { summary, byCloseReason, counterfactualSummary, insights } = report;

  const lines: string[] = [
    `<b>🩺 交易质量诊断 · #${picked.id} ${escapeTelegramHtml(picked.name)}</b>（${tradeModeTag(picked)}）`,
    `样本：<b>${summary.totalTrades}</b> 笔（${summary.wins} 胜 / ${summary.losses} 负 · 胜率 <b>${summary.winRatePct.toFixed(1)}%</b>）`,
    `净盈亏：<b>${fmtSigned(summary.netPnl)}</b>（毛额 ${fmtSigned(summary.grossPnl)}）`,
    `盈亏比：<b>${summary.payoffRatio.toFixed(2)} : 1</b> · PF <code>${summary.profitFactor.toFixed(2)}</code>`,
    `双边手续费：<code>${summary.totalFee.toFixed(2)} U</code>（吞噬 ${summary.feeDragPct.toFixed(1)}%）`,
  ];

  const topLeak = byCloseReason.find((r) => r.isLeak);
  if (topLeak) {
    lines.push(
      `⚠️ 最大漏水口：<b>${escapeTelegramHtml(topLeak.label)}</b>（${topLeak.count} 笔 · ${fmtSigned(topLeak.netPnl)}）`,
    );
  }
  if (counterfactualSummary.evaluatedCount > 0) {
    lines.push(
      `🔍 反事实回验（${counterfactualSummary.evaluatedCount} 笔）：及时躲坑 <b>${counterfactualSummary.savedLossCount}</b> / 过早下车 <b>${counterfactualSummary.cutWinnerCount}</b> / 中性 ${counterfactualSummary.neutralCount}`,
    );
  }
  if (insights.length > 0) {
    lines.push('\n<b>核心诊断结论：</b>');
    for (const ins of insights.slice(0, 3)) {
      const icon = ins.level === 'bad' ? '🔴' : ins.level === 'good' ? '🟢' : '🟡';
      lines.push(`${icon} ${escapeTelegramHtml(ins.title)}`);
    }
  }

  const switchButtons: TelegramInlineButton[] = list.slice(0, 6).map((t) => ({
    text: `${t.id === picked.id ? '✓ ' : ''}#${t.id} ${t.name.slice(0, 8)}`,
    callback_data: `diag:${t.id}`,
  }));
  const rows: TelegramInlineButton[][] = [];
  for (let i = 0; i < switchButtons.length; i += 2) {
    rows.push(switchButtons.slice(i, i + 2));
  }

  return {
    text: lines.join('\n'),
    replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : TELEGRAM_MAIN_KEYBOARD,
  };
}

function renderTradersControl(deps: TelegramBotDeps): { text: string; replyMarkup: TelegramReplyMarkup } {
  const list = traderStore.list();
  if (list.length === 0) {
    return {
      text: '<b>🤖 机器人管理</b>\n暂无机器人，请先在控制台创建。',
      replyMarkup: TELEGRAM_MAIN_KEYBOARD,
    };
  }

  const lines: string[] = [
    `<b>🤖 机器人列表与安全控制</b>`,
    `所有启动/停止操作均需二次确认，防止误触。`,
  ];
  const keyboard: TelegramInlineButton[][] = [];

  for (const t of list.slice(0, 8)) {
    const running = deps.manager.isRunning(t.id);
    const st = deps.manager.statusOf(t.id);
    const latest = equityStore.latest(t.id);
    const eq = latest?.equity ?? (t.paperStartingBalance > 0 ? t.paperStartingBalance : t.initialEquity);
    const openCount = positionStore.open(t.id).length;
    lines.push(
      `\n${statusEmoji(st, running)} <b>#${t.id} ${escapeTelegramHtml(t.name)}</b>` +
        `（${tradeModeTag(t)} · ${MODE_CN[t.mode] ?? t.mode}）\n` +
        `状态：${traderStatusLabel(st)} · 权益 <code>${eq.toFixed(2)} U</code> · 持仓 ${openCount}`,
    );

    const shortName = t.name.slice(0, 8);
    keyboard.push([
      running
        ? { text: `⏸ 停止 #${t.id} ${shortName}`, callback_data: `ask:stop:${t.id}` }
        : { text: `▶ 启动 #${t.id} ${shortName}`, callback_data: `ask:start:${t.id}` },
      { text: `🩺 诊断 #${t.id}`, callback_data: `diag:${t.id}` },
    ]);
  }

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } };
}

function renderTodayReport(deps: TelegramBotDeps): { text: string; replyMarkup: TelegramReplyMarkup } {
  const todayStart = beijingDayStartIso();
  const list = traderStore.list();
  const lines: string[] = [
    `<b>☀️ AutoQuant 今日实时简报</b>`,
    `统计窗口：今日北京时间 00:00 至今（${escapeTelegramHtml(fmtBeijingTime(Date.now(), 'full'))}）`,
  ];

  let any = false;
  for (const t of list) {
    const running = deps.manager.isRunning(t.id);
    const openPos = positionStore.open(t.id);
    const todayTrades = tradeStore.list(t.id, 200).filter((tr) => tr.closedAt >= todayStart);
    if (!running && openPos.length === 0 && todayTrades.length === 0) continue;
    any = true;
    const net = todayTrades.reduce((s, tr) => s + tr.netPnl, 0);
    const fee = todayTrades.reduce((s, tr) => s + tr.fee + tr.entryFee, 0);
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
    lines.push(
      `\n<b>#${t.id} ${escapeTelegramHtml(t.name)}</b>（${tradeModeTag(t)} · ${MODE_CN[t.mode] ?? t.mode}）\n` +
        `今日已平：<b>${fmtSigned(net)}</b>（${todayTrades.length} 笔 · 胜率 ${wr}% · 手续费 ${fee.toFixed(2)} U）\n` +
        `累计总盈亏：<b>${fmtSigned(totalPnl)}（${fmtSignedPct(retPct)}）</b>· 权益 <code>${eq.toFixed(2)} U</code>（浮盈 ${fmtSigned(stats.unrealizedPnl)}）· 持仓 ${openPos.length} 笔`,
    );
  }
  if (!any) {
    lines.push('\n今日暂无活跃机器人或成交记录。');
  }
  return { text: lines.join('\n'), replyMarkup: TELEGRAM_MAIN_KEYBOARD };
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
      await this.dispatchCallback(cb.id, cb.data ?? '', token, authorizedChatId);
      return true;
    }

    return false;
  }

  private async dispatchText(rawText: string, token: string, chatId: string): Promise<void> {
    const cmd = rawText.split(/\s+/)[0]?.toLowerCase().replace(/@.+$/, '') ?? '';

    if (cmd === '/overview' || rawText === '📊 账户总览') {
      const view = renderOverview(this.deps);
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
  }

  private async dispatchCallback(
    callbackId: string,
    data: string,
    token: string,
    chatId: string,
  ): Promise<void> {
    const answer = async (text?: string) => {
      await this.notifier.callBotApi(token, 'answerCallbackQuery', {
        callback_query_id: callbackId,
        ...(text ? { text } : {}),
      });
    };

    if (data === 'pos:refresh') {
      await answer('已刷新最新持仓');
      const view = await renderPositions(this.deps);
      await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
      return;
    }

    if (data.startsWith('diag:')) {
      const id = Number(data.slice(5));
      await answer('已切换诊断对象');
      const view = renderDiagnostics(Number.isInteger(id) ? id : undefined);
      await this.notifier.sendInteractiveMessage(token, chatId, view.text, view.replyMarkup);
      return;
    }

    if (data === 'cancel') {
      await answer('已取消操作');
      await this.notifier.sendInteractiveMessage(
        token,
        chatId,
        '已取消操作，未做任何改动。',
        TELEGRAM_MAIN_KEYBOARD,
      );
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
      await answer('请二次确认');
      const verb = action === 'stop' ? '停止' : '启动';
      const warn =
        trader.dryRun === false
          ? '\n🚨 <b>注意：该机器人为实盘资金模式！</b>'
          : '\n（模拟盘模式，无真实资金风险）';
      await this.notifier.sendInteractiveMessage(
        token,
        chatId,
        `<b>⚠️ 二次确认：${verb}机器人</b>\n确认要${verb} <b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>（${tradeModeTag(trader)}）吗？${warn}`,
        {
          inline_keyboard: [
            [
              { text: `✅ 确认${verb}`, callback_data: `do:${action}:${trader.id}` },
              { text: '❌ 取消', callback_data: 'cancel' },
            ],
          ],
        },
      );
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
        await this.deps.manager.stopTrader(id);
        await this.notifier.sendInteractiveMessage(
          token,
          chatId,
          `⏸ 已停止机器人 <b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>。`,
          TELEGRAM_MAIN_KEYBOARD,
        );
        return;
      }

      await answer('正在启动…');
      const dryRun = trader.dryRun ?? env.dryRun;
      const result =
        typeof this.deps.manager.prepareAndStartTraderAsync === 'function'
          ? await this.deps.manager.prepareAndStartTraderAsync(id, dryRun, { handoffPositions: false })
          : this.deps.manager.startTraderAsync(id, dryRun);
      if (result.ok) {
        await this.notifier.sendInteractiveMessage(
          token,
          chatId,
          `▶️ 已发起启动 <b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b>（${dryRun ? '模拟盘' : '实盘'}）。`,
          TELEGRAM_MAIN_KEYBOARD,
        );
      } else {
        await this.notifier.sendInteractiveMessage(
          token,
          chatId,
          `❌ 启动 <b>#${trader.id} ${escapeTelegramHtml(trader.name)}</b> 失败：${escapeTelegramHtml(result.error ?? '未知原因')}`,
          TELEGRAM_MAIN_KEYBOARD,
        );
      }
      return;
    }

    await answer();
  }
}
