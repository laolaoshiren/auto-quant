/**
 * 交易循环无状态工具、类型契约与辅助读写函数（`packages/server/src/trader/traderHelpers.ts`）
 *
 * 从 `autoTrader.ts` 抽离的零实例状态代码，由 `autoTrader.ts` 原样 re-export，
 * 保证既有调用方与单测导入路径 100% 兼容、零行为差异。
 */

import {
  exchangeErrorCode,
  normalizeSymbol,
  type Decision,
  type ExecutionLogEntry,
  type StrategyConfig,
  type TradeRecord,
  type Trader,
} from '@aq/shared';
import type { SymbolRegistry } from '../binance/symbols.js';
import { getDb } from '../db/index.js';
import type { ChatMessage, ToolCall, ToolChoice, ToolSpec } from '../llm/types.js';
import { createLogger } from '../logger.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import type { ClosedTradeOutcomeSample } from '../risk/drawdownThrottle.js';
import { positions as positionStore, settings } from '../store/repositories.js';
import type { WatchlistEntry } from '../strategy/watchlist.js';
import type { BrokerPort } from './brokerPort.js';

export type PositionRow = ReturnType<typeof positionStore.open>[number];

export interface RecordOrderInput {
  traderId: number;
  exchangeOrderId: string | null;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: string;
  purpose: 'entry' | 'exit' | 'stop_loss' | 'take_profit' | 'adjustment';
  quantity: number;
  price: number | null;
  triggerPrice: number | null;
  status: string;
  avgPrice: number | null;
  filledQty: number;
  /** Commission reported by the exchange, when known. */
  fee?: number;
  error?: string | null;
  raw?: unknown;
  marginUsed?: number;
}

export interface PlaceProtectionInput {
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  triggerPrice: number;
  purpose: 'stop_loss' | 'take_profit';
  traderId: number;
  quantity: number;
  skipPreCancel?: boolean;
  onFailure?: (reason: string) => void;
}

export interface PlaceProtectionResult {
  id: string;
  triggerPrice: number | null;
  price: number | null;
  filledImmediately?: boolean;
  executedQty?: number;
  avgPrice?: number;
}

export interface TrySettleImmediateMakerTpInput {
  symbol: string;
  tpRes: {
    id: string;
    triggerPrice: number | null;
    price: number | null;
    executedQty?: number;
    avgPrice?: number;
  };
  expectedQty: number;
  storedStop: number | null;
  cancelStopFirst: boolean;
  fallbackPrice: number;
}

const log = createLogger('trader');

/** 例行对账回看窗口：30 天（更早成交由周期性深对账兜底）。 */
export const RECONCILE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** 一轮决策的硬超时上限（60 分钟）；超过后强制释放执行锁。 */
export const CYCLE_HARD_TIMEOUT_MS = 60 * 60_000;

/** 允许“被中止但尚未完全退出”的僵尸轮次上限。 */
export const MAX_ZOMBIE_CYCLES = 2;

/** 两次 AI 策略参数改动的最小冷却间隔（30 分钟）。 */
export const PARAM_CHANGE_MIN_INTERVAL_MS = 30 * 60_000;

/** 一小时内允许的 AI 参数改动上限。 */
export const PARAM_CHANGE_MAX_PER_HOUR = 2;

/** 账本对账容差：绝对下限 + 权益 0.1%，取较大者。 */
export const LEDGER_GAP_TOLERANCE_ABS = 0.01;
export const LEDGER_GAP_TOLERANCE_RELATIVE = 0.001;

export function ledgerGapTolerance(equity: number): number {
  const relative =
    Number.isFinite(equity) && equity > 0 ? equity * LEDGER_GAP_TOLERANCE_RELATIVE : 0;
  return Math.max(LEDGER_GAP_TOLERANCE_ABS, relative);
}

/** 每多少个对账回合执行一次全生命周期深对账。 */
export const FULL_RECONCILE_EVERY_PASSES = 24;

/** 一个决策周期内模型最多主动索要补充数据的轮次上限。 */
export const MAX_DATA_ROUNDS = 3;

const EMPTY_CONTENT_RETRY_PROMPT =
  '你上一条回复**正文是空的** —— 输出预算被思考吃光了，一个字都没写出来。' +
  '这次**不要写 `<reasoning>` 块、也不要复述任何材料**。' +
  '直接输出 `<decision>` 块（`<decision>` 与 `</decision>` 之间是一个 JSON 数组）：' +
  '要做动作就写那几个对象，不做动作就写 `[]`。' +
  '**这是硬要求：没有 `<decision>` 块这一轮就算失败，什么都不会被执行。**';

const TRUNCATED_RETRY_PROMPT =
  '你上一条回复里**没有 `<decision>` 块**（很可能是因为思考太长、把输出预算用完了）。' +
  '请**直接给出结论**：先写 `<reasoning>`（简短即可），然后立刻写 `<decision>` 块。' +
  '如果你这一轮不打算做任何动作，`<decision>` 里写一个空数组 `[]` 就够了 —— **不要省略这个块**。';

const EMPTY_CONTENT_BUDGET_MULTIPLIER = 4;
const MAX_OUTPUT_BUDGET_TOKENS = 131_072;

export function boostedOutputBudgetFor(currentBudget: number | undefined): number | undefined {
  if (typeof currentBudget !== 'number' || !Number.isFinite(currentBudget) || currentBudget <= 0) {
    return undefined;
  }
  return Math.min(currentBudget * EMPTY_CONTENT_BUDGET_MULTIPLIER, MAX_OUTPUT_BUDGET_TOKENS);
}

export function emptyContentRetryPlan(input: {
  text: string;
  outputBudgetTokens: number | undefined;
}): {
  firstTextEmpty: boolean;
  retryPrompt: string;
  maxTokens: number | undefined;
  note: string;
} {
  const firstTextEmpty = input.text.trim().length === 0;
  if (!firstTextEmpty) {
    return {
      firstTextEmpty: false,
      retryPrompt: TRUNCATED_RETRY_PROMPT,
      maxTokens: undefined,
      note: '',
    };
  }

  const maxTokens = boostedOutputBudgetFor(input.outputBudgetTokens);
  return {
    firstTextEmpty: true,
    retryPrompt: EMPTY_CONTENT_RETRY_PROMPT,
    maxTokens,
    note:
      maxTokens === undefined
        ? '模型这一轮正文为空（输出预算被思考吃光）—— 重试时会要求它跳过思维链直接给决策块。' +
          '（读不到当前输出预算，所以这次没能加大它。）'
        : `模型这一轮正文为空（输出预算被思考吃光）—— 重试时把输出预算从 ` +
          `${input.outputBudgetTokens} 加到 ${maxTokens}，并要求它跳过思维链直接给决策块。`,
  };
}

/** 限价入场对账用：已终止/不在挂单簿上的交易所订单状态集合（必须先查 executedQty > 0 再判此表）。 */
export const TERMINAL_GONE_STATUSES: ReadonlySet<string> = new Set([
  'CANCELED',
  'EXPIRED',
  'EXPIRED_IN_MATCH',
  'REJECTED',
]);

/* -------------------------------------------------------------------------- */
/*  Injected model & trader dependency contracts                               */
/* -------------------------------------------------------------------------- */

export interface DecisionModel {
  complete(
    systemPrompt: string,
    userPrompt: string,
    options?: {
      signal?: AbortSignal;
      maxTokens?: number;
      tools?: readonly { name: string; description: string; parameters: Record<string, unknown> }[];
    },
  ): Promise<{
    text: string;
    latencyMs: number;
    ttftMs?: number | null;
    usage: {
      promptTokens: number | null;
      completionTokens: number | null;
      cachedTokens?: number | null;
      reasoningTokens?: number | null;
    };
    toolCalls?: readonly { id: string; name: string; arguments: string }[];
  }>;

  outputBudgetTokens?: number;

  chat?(
    messages: ChatMessage[],
    options?: {
      signal?: AbortSignal;
      maxTokens?: number;
      tools?: readonly ToolSpec[];
      toolChoice?: ToolChoice;
    },
  ): Promise<{
    text: string;
    latencyMs: number;
    ttftMs?: number | null;
    usage: {
      promptTokens: number | null;
      completionTokens: number | null;
      cachedTokens?: number | null;
      reasoningTokens?: number | null;
    };
    toolCalls?: ToolCall[];
    reasoningContent?: string;
    thinkingBlocks?: unknown[];
  }>;
}

export interface AutoTraderDeps {
  trader: Trader;
  config: StrategyConfig;
  registry: SymbolRegistry;
  market: MarketPort;
  marketData: MarketDataService;
  broker: BrokerPort;
  model: DecisionModel;
  modelInputTokenLimit?: number;
  cycleHardTimeoutMs?: number;
  agent?: AgentHook;
}

export interface ReviewTradeFacts {
  tradeId: number;
  symbol: string;
  closeReason: string;
  netPnl: number;
  grossPnl: number;
  fee: number;
  peakPnlPercent: number;
  leverage: number;
  holdMinutes: number;
  entryPrice: number;
  exitPrice: number;
  openedAt: string;
  stopLoss: number | null;
  takeProfit: number | null;
  side?: 'long' | 'short';
  initialStopLoss?: number | null;
  roundNetPnl?: number | null;
  realizedR?: number | null;
}

export interface AgentHook {
  configOverride: () => StrategyConfig | null;
  triggerReview: (reason?: 'cycle' | 'manual') => void;
  settleOnly: () => void;
  reviewTrade: (trade: ReviewTradeFacts) => void;
}

export interface CycleProgress {
  systemPrompt: string;
  userPrompt: string;
  cotTrace: string;
  decisions: Decision[];
  rawResponse: string;
  executionLog: ExecutionLogEntry[];
  candidateSymbols: string[];
  error: string | null;
  aiLatencyMs: number;
  aiTtftMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  dataRequests: string[];
}

export const MARKET_DATA_UNAVAILABLE_MESSAGE =
  '行情数据不可用：本轮没有任何可用行情快照（选币为空，或所有候选标的的行情都取不到），' +
  '因此没有向模型提问、也没有下单。通常是交易所行情接口暂时不可用，机器人会在下一轮自动重试；' +
  '若连续多轮如此，请检查网络与交易所连通性。';

export const SHUTDOWN_DRAIN_TIMEOUT_MS = 3 * 60_000;

/* -------------------------------------------------------------------------- */
/*  Stateless parsing, cache & CPPI streak helpers                             */
/* -------------------------------------------------------------------------- */

export function parseIntelKeysOf(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((k): k is string => typeof k === 'string' && k.length > 0);
  } catch {
    return [];
  }
}

export function touchAtr15mCache(
  cache: Map<string, number>,
  symbol: string,
  val: number,
  maxSize = 200,
): void {
  if (!Number.isFinite(val) || val <= 0) return;
  const sym = normalizeSymbol(symbol);
  cache.delete(sym);
  cache.set(sym, val);
  if (cache.size > maxSize) {
    const excess = cache.size - maxSize;
    let dropped = 0;
    for (const k of cache.keys()) {
      cache.delete(k);
      dropped += 1;
      if (dropped >= excess) break;
    }
  }
}

export function selectPersistedAtr15m(
  cache: ReadonlyMap<string, number>,
  pinnedSymbols: Iterable<string>,
  maxEntries = 120,
): Record<string, number> {
  const out: Record<string, number> = {};
  const pinnedSet = new Set<string>();
  for (const raw of pinnedSymbols) {
    const sym = normalizeSymbol(raw);
    const val = cache.get(sym);
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      out[sym] = val;
      pinnedSet.add(sym);
    }
  }
  const remaining = Math.max(0, maxEntries - pinnedSet.size);
  if (remaining > 0) {
    const tail = Array.from(cache.entries())
      .filter(([sym, val]) => !pinnedSet.has(sym) && Number.isFinite(val) && val > 0)
      .slice(-remaining);
    for (const [sym, val] of tail) {
      out[sym] = val;
    }
  }
  return out;
}

/**
 * P1-9：将同一仓位的 `manual_partial` 与终平按 `entryOrderId`（或同标连续开平窗）
 * 归并为完整 Round-Trip 净盈亏，并关联 `managed_theses.realized_r`（或 `netPnl / actualRiskUsd`）
 * 喂给 `summarizeEffectiveTradeStreak`，避免分批减仓拆散连胜/R 倍数导致防御档 `steppedUp` 失效。
 */
export function buildCppiStreakSamples(
  traderId: number,
  recentClosedNewestFirst: readonly TradeRecord[],
): ClosedTradeOutcomeSample[] {
  if (recentClosedNewestFirst.length === 0) return [];

  let thesisRows: Array<{
    closed_trade_id: number | null;
    symbol: string;
    entry_price: number;
    initial_stop_loss: number;
    realized_r: number | null;
    updated_at: string;
    created_at: string;
  }> = [];
  let posRows: Array<{
    symbol: string;
    entry_price: number;
    stop_loss: number | null;
    opened_at: string;
    entry_order_id: string | null;
    status: string;
  }> = [];
  const entryOrderIdByTradeId = new Map<number, string | null>();
  try {
    const db = getDb();
    thesisRows = db.all<typeof thesisRows[number]>(
      `SELECT closed_trade_id, symbol, entry_price, initial_stop_loss, realized_r, updated_at, created_at
       FROM managed_theses
       WHERE trader_id = ? AND status = 'closed'
       ORDER BY id DESC
       LIMIT 60`,
      traderId,
    );
    posRows = db.all<typeof posRows[number]>(
      `SELECT symbol, entry_price, stop_loss, opened_at, entry_order_id, status
       FROM positions
       WHERE trader_id = ?
       ORDER BY id DESC
       LIMIT 60`,
      traderId,
    );
    const tradeOrderRows = db.all<{ id: number; entry_order_id: string | null }>(
      `SELECT id, entry_order_id
       FROM trades
       WHERE trader_id = ?
       ORDER BY id DESC
       LIMIT 80`,
      traderId,
    );
    for (const r of tradeOrderRows) {
      entryOrderIdByTradeId.set(r.id, r.entry_order_id);
    }
  } catch {
    /* 测试桩未初始化 sqlite 时降级纯内存归并 */
  }

  const openPosKeys = new Set(
    posRows
      .filter((p) => p.status === 'open' || p.status === 'pending')
      .map((p) => `${p.symbol}::${p.opened_at}`),
  );

  interface RoundTripGroup {
    key: string;
    symbol: string;
    openedAt: string;
    closedAt: string;
    maxId: number;
    hasFinal: boolean;
    hasPartial: boolean;
    netPnl: number;
    totalQty: number;
    entryOrderId: string | null;
    entryPrice: number;
    tradeIds: number[];
  }

  const groupsByKey = new Map<string, RoundTripGroup>();
  const keyBySymbolOpened = new Map<string, string>();
  const finalGroups: RoundTripGroup[] = [];

  for (const t of recentClosedNewestFirst) {
    if (t.closeReason === 'manual_partial') continue;
    const tradeEntryOrderId = entryOrderIdByTradeId.get(t.id) ?? null;
    const key = tradeEntryOrderId ? `order:${tradeEntryOrderId}` : `trade:${t.id}`;
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        symbol: t.symbol,
        openedAt: t.openedAt,
        closedAt: t.closedAt,
        maxId: t.id,
        hasFinal: true,
        hasPartial: false,
        netPnl: 0,
        totalQty: 0,
        entryOrderId: tradeEntryOrderId,
        entryPrice: t.entryPrice,
        tradeIds: [],
      };
      groupsByKey.set(key, group);
      finalGroups.push(group);
    }
    group.netPnl += t.netPnl;
    group.totalQty += t.quantity;
    group.maxId = Math.max(group.maxId, t.id);
    if (t.closedAt > group.closedAt) group.closedAt = t.closedAt;
    if (t.openedAt < group.openedAt) group.openedAt = t.openedAt;
    group.tradeIds.push(t.id);
    if (t.openedAt) {
      keyBySymbolOpened.set(`${t.symbol}::${t.openedAt}`, key);
    }
  }

  for (const t of recentClosedNewestFirst) {
    if (t.closeReason !== 'manual_partial') continue;
    const symOpenKey = `${t.symbol}::${t.openedAt}`;
    const tradeEntryOrderId = entryOrderIdByTradeId.get(t.id) ?? null;
    let targetKey =
      (tradeEntryOrderId ? `order:${tradeEntryOrderId}` : undefined) ??
      keyBySymbolOpened.get(symOpenKey);
    if (!targetKey) {
      const matchedWindow = finalGroups.find(
        (g) => g.symbol === t.symbol && t.closedAt >= g.openedAt && t.closedAt <= g.closedAt,
      );
      if (matchedWindow) targetKey = matchedWindow.key;
    }
    if (!targetKey) {
      if (openPosKeys.has(symOpenKey)) continue;
      targetKey = `pos:${symOpenKey}`;
    }
    let group = groupsByKey.get(targetKey);
    if (!group) {
      group = {
        key: targetKey,
        symbol: t.symbol,
        openedAt: t.openedAt,
        closedAt: t.closedAt,
        maxId: t.id,
        hasFinal: false,
        hasPartial: true,
        netPnl: 0,
        totalQty: 0,
        entryOrderId: tradeEntryOrderId,
        entryPrice: t.entryPrice,
        tradeIds: [],
      };
      groupsByKey.set(targetKey, group);
    } else {
      group.hasPartial = true;
    }
    group.netPnl += t.netPnl;
    group.totalQty += t.quantity;
    group.maxId = Math.max(group.maxId, t.id);
    if (t.closedAt > group.closedAt) group.closedAt = t.closedAt;
    if (t.openedAt < group.openedAt) group.openedAt = t.openedAt;
    group.tradeIds.push(t.id);
  }

  const thesisByTradeId = new Map<number, (typeof thesisRows)[number]>();
  for (const th of thesisRows) {
    if (th.closed_trade_id !== null) thesisByTradeId.set(th.closed_trade_id, th);
  }

  const orderedGroups = [...groupsByKey.values()]
    .sort((a, b) => b.closedAt.localeCompare(a.closedAt) || b.maxId - a.maxId)
    .slice(0, 20);

  return orderedGroups.map((g) => {
    let thesis: (typeof thesisRows)[number] | undefined;
    for (const id of g.tradeIds) {
      thesis = thesisByTradeId.get(id);
      if (thesis) break;
    }
    if (!thesis) {
      thesis = thesisRows.find(
        (th) =>
          th.symbol === g.symbol &&
          (th.created_at === g.openedAt ||
            (th.updated_at !== '' &&
              Math.abs(Date.parse(th.updated_at) - Date.parse(g.closedAt)) <= 120_000)),
      );
    }

    const pos = posRows.find(
      (p) =>
        p.symbol === g.symbol &&
        ((g.entryOrderId !== null && p.entry_order_id === g.entryOrderId) ||
          p.opened_at === g.openedAt),
    );

    let realizedR: number | undefined;
    if (!g.hasPartial && thesis && typeof thesis.realized_r === 'number' && Number.isFinite(thesis.realized_r)) {
      realizedR = thesis.realized_r;
    } else {
      const stop = thesis?.initial_stop_loss ?? pos?.stop_loss ?? null;
      const entry = thesis?.entry_price ?? pos?.entry_price ?? g.entryPrice;
      if (stop !== null && stop > 0 && entry > 0 && g.totalQty > 0) {
        const actualRiskUsd = Math.abs(entry - stop) * g.totalQty;
        if (actualRiskUsd > 1e-9) {
          realizedR = g.netPnl / actualRiskUsd;
        }
      }
      if (realizedR === undefined && thesis && typeof thesis.realized_r === 'number' && Number.isFinite(thesis.realized_r)) {
        realizedR = thesis.realized_r;
      }
    }

    return realizedR !== undefined
      ? { netPnl: g.netPnl, realizedR }
      : { netPnl: g.netPnl };
  });
}

/** 累加可空 token 用量：服务商未回报该字段（null/undefined）时保留 null，不误记为 0。 */
export function addNullableUsage(prev: number | null, next: number | null | undefined): number | null {
  if (next === null || next === undefined || !Number.isFinite(next)) return prev;
  return (prev ?? 0) + next;
}

export function parseExchangeErrorCode(message: string): string | null {
  const fromShared = exchangeErrorCode(message);
  if (fromShared !== null) return fromShared;
  const matched = /(?:币安错误码?\s*|错误码\s*|[：:（(\s])(-\d{4})\b/.exec(message);
  return matched?.[1] ?? null;
}

export function isHedgeModeError(message: string): boolean {
  return parseExchangeErrorCode(message) === '-4061' || /Hedge Mode|-4061\b/i.test(message);
}

export function isPostOnlyRejectError(message: string): boolean {
  return (
    parseExchangeErrorCode(message) === '-5022' ||
    /\b-5022\b|Post Only|ORDER_POC_IMMEDIATE/i.test(message)
  );
}

export function isReduceOnlyRejectError(message: string): boolean {
  return (
    parseExchangeErrorCode(message) === '-2022' ||
    /\b-2022\b|ReduceOnly Order is rejected|POSITION_NOT_FOUND|NO_POSITION/i.test(message)
  );
}

export function isNoPositionError(message: string): boolean {
  return (
    parseExchangeErrorCode(message) === '-4509' ||
    /\b-4509\b|can only be used with open positions|POSITION_NOT_FOUND|NO_POSITION/i.test(message)
  );
}

/* -------------------------------------------------------------------------- */
/*  Client order IDs, model watchlist & foreign activity                       */
/* -------------------------------------------------------------------------- */

export function makeClientId(prefix: string, symbol: string): string {
  const stamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  const safeSymbol = symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, 14) || 'X';
  return `${prefix}-${stamp}${random}-${safeSymbol}`.slice(0, 36);
}

export function watchlistKey(traderId: number): string {
  return `watchlist:${traderId}`;
}

export const WATCHLIST_TTL_ROUNDS = 3;
export const WATCHLIST_MAX_SIZE = 10;
export const CONSENSUS_LIMIT = 6;

export function readWatchlist(traderId: number): WatchlistEntry[] {
  try {
    const raw = settings.get(watchlistKey(traderId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((row) => row as Partial<WatchlistEntry>)
      .filter((row) => typeof row.symbol === 'string' && typeof row.remaining === 'number')
      .map((row) => ({
        symbol: String(row.symbol).toUpperCase(),
        remaining: Number(row.remaining),
        ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
      }));
  } catch (error) {
    log.warn(`点名清单读取失败（按"还没点过名"处理）：${(error as Error).message}`);
    return [];
  }
}

export function writeWatchlist(traderId: number, rows: readonly WatchlistEntry[]): void {
  settings.set(watchlistKey(traderId), JSON.stringify(rows));
}

export function readForeignActivity(traderId: number): {
  foreignRounds?: number;
  foreignNet?: number;
  ledgerGap?: number;
} {
  const out: { foreignRounds?: number; foreignNet?: number; ledgerGap?: number } = {};
  try {
    const raw = settings.get(`foreign_activity:${traderId}`);
    if (raw) {
      const parsed = JSON.parse(raw) as { rounds?: number; net?: number };
      if (typeof parsed.rounds === 'number' && parsed.rounds > 0) {
        out.foreignRounds = parsed.rounds;
        out.foreignNet = typeof parsed.net === 'number' ? parsed.net : 0;
      }
    }
  } catch {
    /* 读不出来就不带这一项 */
  }
  try {
    const raw = settings.get(`ledger_check:${traderId}`);
    if (raw) {
      const parsed = JSON.parse(raw) as { gap?: number; incomeReadFailed?: boolean };
      if (!parsed.incomeReadFailed && typeof parsed.gap === 'number') out.ledgerGap = parsed.gap;
    }
  } catch {
    /* 同上：留空，不要假装是 0 */
  }
  return out;
}
