/**
 * 动量狙击（`momentum_sniper` · v2.0）事件驱动后台雷达、30s 三段式/限价单守护与多工具 AI 指挥官主循环
 * (`packages/server/src/trader/sniperCycle.ts`)
 *
 * 1:1 复刻原版 Antigravity Solo Commander V2 的真实运行范式：
 *   1. **0-Token 后台 3m 雷达守护（`runSniperBackgroundRadarTick`）**：
 *      - 每 180 秒静默扫描全市场 Top-60（跨机 150s 缓存），平时风平浪静 0 Token、不刷空周期；
 *      - 仅当发现流动性达标的 A+ 三周期共振信号，或检测到新成交平仓/待处理持仓事件时，立刻事件唤醒 AI 指挥官！
 *   2. **30s 机械持仓与回踩限价单守护（`applySniperPositionGuardForTrader`）**：
 *      - 限价回踩单成交 → 30s 内升格接管三段式守护并推送 `limit_filled` 事件；
 *      - 限价回踩单未成先触 TP1 踏空 / 破 SL 失效 / 超 120m → 自动撤单并推送 `limit_cancelled` 事件；
 *      - 实仓严格 TP1-First（TP1 前绝不提前移保本）→ 达 TP1 落袋 45% 转 BE+（推送 `tp1_filled`）→
 *        达 Shelf2 中点锁 SL 至 TP1（推送 `shelf2_locked`）→ 奔跑 TP2！
 *   3. **事件驱动 + 每小时整点播报主循环（`runMomentumSniperCycleForTrader`）**：
 *      - **AI 指挥官模式（默认）**：挂载 `contextStore.ts` 持久化连续多轮上下文（自动滚动压缩 + 高命中前缀缓存）
 *        与 `commanderAgent.ts` 9 个原生 Function-Calling 工具，自主看 1D–1m K 线、L2 盘口墙、BTC 实时盘面、
 *        调 `audit_trade_ticket` 试算、调 `place_sniper_order`（吃单或限价回踩）并写交易日记；
 *      - **0-Token 纯算法对照模式（可选关闭 AI）**：跳过 LLM，按 6 点微观门禁 + 确定性结构止损全自动执行。
 */

import {
  inferMomentumSniperProfile,
  isMajorSymbol,
  isSniperAiConfirmEnabled,
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  momentumSniperProfileFor,
  normalizeSymbol,
  type CloseReason,
  type Decision,
  type ExecutionLogEntry,
  type MarketSnapshot,
  type PositionView,
  type SniperRadarCandidateView,
  type StrategyConfig,
  type Trader,
  type TraderStatus,
} from '@aq/shared';

import type { AccountState } from '../binance/account.js';
import type { ExchangePosition } from '../binance/broker.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { MarketPort } from '../market/port.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import { getSharedMarketStreams } from '../radar/sharedMarketStreams.js';
import { checkCircuitBreakers, type RiskEngine } from '../risk/engine.js';
import {
  appendSniperJournal,
  auditSniperTicket,
  computeSniperPositionActiveHeatUsd,
  evaluateSniperMicrostructure,
  evaluateSniperStalePositionDecay,
  radarThresholdsFromProfile,
  readSniperContext,
  readSniperState,
  reconcileSniperCooldownFromTrades,
  roundToStep,
  runSniperCommanderAgent,
  scanSniperRadarShared,
  sniperAtrPct,
  sniperEfficiency,
  sniperEma,
  sniperRsi,
  writeSniperState,
  type PersistedSniperPositionPlan,
  type PersistedSniperState,
  type PersistedSniperWatchNote,
  type SniperBtcContext,
  type SniperMicrostructureVerdict,
  type SniperRadarHit,
  type SniperWakeTriggerKind,
} from '../sniper/index.js';
import {
  exchanges,
  positions as positionStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { getTelegramNotifier } from '../services/telegramNotifier.js';
import type { BrokerPort } from './brokerPort.js';
import type { CycleFailurePhase } from './cycleFailures.js';
import type { DecisionModel, PlaceProtectionResult } from './traderHelpers.js';

type PositionRow = ReturnType<typeof positionStore.open>[number];

interface CycleProgress {
  systemPrompt: string;
  userPrompt: string;
  cotTrace: string;
  rawResponse: string;
  decisions: Decision[];
  candidateSymbols: string[];
  executionLog: ExecutionLogEntry[];
  aiLatencyMs: number;
  aiTtftMs?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  cachedTokens?: number | null;
  reasoningTokens?: number | null;
  error: string | null;
}

export interface SniperWakeEvent {
  kind: SniperWakeTriggerKind;
  hits?: SniperRadarHit[];
  btcContext?: SniperBtcContext | null;
  /** 后台雷达已验 0-Token L2 微观盘口结果缓存（key = normalizeSymbol），主循环复用避免重复拉盘口。 */
  microVerdicts?: Record<string, SniperMicrostructureVerdict>;
  /** 1s WS `WAIT` 结构化价格条件触发上下文（<1ms 唤醒后直拉该标的 K 线构建候选）。 */
  watchTrigger?: {
    symbol: string;
    side: 'long' | 'short';
    markPrice: number;
    triggerPrice: number;
    triggerSide: 'above' | 'below';
    note: string;
  };
  detail?: string;
}

export interface SniperGuardContext {
  traderId: number;
  isDryRun: boolean;
  isBinanceExchange: boolean;
  broker: BrokerPort;
  registry: SymbolRegistry;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  executeClose?: (decision: Decision, reason: CloseReason) => Promise<ExecutionLogEntry>;
  executeReduce(decision: Decision): Promise<ExecutionLogEntry>;
  executeCancelPending?: (decision: Decision) => Promise<ExecutionLogEntry>;
  replaceProtection(input: {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    stop: number | null;
    target: number | null;
    traderId: number;
  }): Promise<{ stopPlaced: boolean; targetPlaced: boolean; failures: string[] }>;
  placeSniperMakerTp1?: (input: {
    symbol: string;
    side: 'long' | 'short';
    tp1Price: number;
    tp1Qty: number;
    traderId: number;
    onFailure?: (reason: string) => void;
  }) => Promise<PlaceProtectionResult | null>;
  onNativeMakerTp1Filled?: (input: {
    symbol: string;
    orderId: string;
    filledQty: number;
    avgPrice: number;
    preFillQty: number;
    bePlusSl: number;
    tp2Price: number;
  }) => Promise<void>;
}

export interface MomentumSniperCycleContext {
  trader: Trader;
  isDryRun: boolean;
  isBinanceExchange: boolean;
  status: TraderStatus;
  model?: DecisionModel;
  modelLabel?: string;
  market: MarketPort;
  broker: BrokerPort;
  registry: SymbolRegistry;
  risk: RiskEngine;
  exchangeKey?: string;
  positionModeBlocked: string | null;
  setPositionModeBlocked(reason: string | null): void;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  withExchangeWriteLock<T>(work: () => Promise<T>): Promise<T>;
  effectivePositions(symbol?: string): Promise<ExchangePosition[]>;
  toPositionView(row: PositionRow, snapshots: Map<string, MarketSnapshot>): PositionView;
  resolveCircuitBreakerHighWater(config: StrategyConfig, account: AccountState): Promise<number>;
  isInCooldown(symbol: string): boolean;
  exchangeMaxLeverageOf(symbol: string): number | null;
  reconcilePositions(livePositions: ExchangePosition[]): Promise<void>;
  recordEquity(account: AccountState, livePositions: ExchangePosition[]): Promise<void>;
  executeClose(decision: Decision, reason: CloseReason): Promise<ExecutionLogEntry>;
  executeReduce(decision: Decision): Promise<ExecutionLogEntry>;
  executeCancelPending?: (decision: Decision) => Promise<ExecutionLogEntry>;
  executeOpen(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    availableBalance: number,
  ): Promise<ExecutionLogEntry>;
  executeCrossingLimit?: (
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    availableBalance: number,
    meta: { maxSlipTicks: number; maxSlipBps: number; limitCapPrice: number },
  ) => Promise<ExecutionLogEntry>;
  replaceProtection(input: {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    stop: number | null;
    target: number | null;
    traderId: number;
  }): Promise<{ stopPlaced: boolean; targetPlaced: boolean; failures: string[] }>;
  placeSniperMakerTp1?: (input: {
    symbol: string;
    side: 'long' | 'short';
    tp1Price: number;
    tp1Qty: number;
    traderId: number;
    onFailure?: (reason: string) => void;
  }) => Promise<PlaceProtectionResult | null>;
  onNativeMakerTp1Filled?: (input: {
    symbol: string;
    orderId: string;
    filledQty: number;
    avgPrice: number;
    preFillQty: number;
    bePlusSl: number;
    tp2Price: number;
  }) => Promise<void>;
  isStopping?: () => boolean;
}

export const SNIPER_WATCH_NOTE_TTL_MS = 45 * 60_000;
/** 空仓 0-Token 确定性整点模板下，触发一次完整 AI 宏观巡检的最大间隔（6 小时）。 */
export const SNIPER_EMPTY_HEARTBEAT_AI_INTERVAL_MS = 6 * 3_600_000;
/**
 * 同一标的同方向刚被 AI 审单 `WAIT` / `REJECT` 后，在后台 3 分钟雷达中静默去重 30 分钟
 * （对齐原版手动盘拒绝后 `--exclude` 暂避纪律，杜绝 3 分钟原地连环唤醒烧 Token）；
 * 若价格较上次审单价位移 ≥ 1.0%（真突破或真回踩触发区）、触及结构化 `triggerPrice` 或方向反转，立即穿透冷却唤醒。
 */
const SNIPER_WAIT_REWAKE_COOLDOWN_MS = 30 * 60_000;
const SNIPER_WAIT_REWAKE_MOVE_PCT = 1.0;

export function isSniperHitSuppressedByWatchNote(
  hit: Pick<SniperRadarHit, 'symbol' | 'side' | 'lastPrice'>,
  watchNotes: Readonly<Record<string, PersistedSniperWatchNote>>,
  nowMs: number,
): boolean {
  const sym = normalizeSymbol(hit.symbol);
  const note = watchNotes[sym];
  if (!note) return false;
  if (note.side !== hit.side) return false;
  const ageMs = nowMs - note.atMs;
  if (ageMs < 0 || ageMs >= SNIPER_WAIT_REWAKE_COOLDOWN_MS) return false;
  if (
    typeof note.triggerPrice === 'number' &&
    note.triggerPrice > 0 &&
    hit.lastPrice > 0 &&
    (note.triggerSide === 'above' || note.triggerSide === 'below')
  ) {
    const crossed =
      note.triggerSide === 'above'
        ? hit.lastPrice >= note.triggerPrice
        : hit.lastPrice <= note.triggerPrice;
    return !crossed;
  }
  if (note.price > 0 && hit.lastPrice > 0) {
    const movePct = (Math.abs(hit.lastPrice - note.price) / note.price) * 100;
    if (movePct >= SNIPER_WAIT_REWAKE_MOVE_PCT) return false;
  }
  return true;
}

function resolveExchangeKey(ctx: Pick<MomentumSniperCycleContext, 'exchangeKey' | 'trader'>): string {
  if (ctx.exchangeKey) return ctx.exchangeKey;
  if (ctx.trader.exchangeAccountId !== null && ctx.trader.exchangeAccountId !== undefined) {
    try {
      const acc = exchanges.get(ctx.trader.exchangeAccountId);
      if (acc?.exchange) return acc.exchange;
    } catch {
      /* 忽略只读查询失败 */
    }
  }
  return 'binance';
}

function buildMinimalSnapshot(input: {
  symbol: string;
  price: number;
  markPrice: number;
  fundingRate: number;
  vol24hUsd: number;
  chg24hPct: number;
  atr1hPct: number;
}): MarketSnapshot {
  const atrAbs = input.price * (input.atr1hPct / 100);
  return {
    symbol: input.symbol,
    sources: ['momentum_sniper'],
    price: input.price,
    quoteVolume24h: input.vol24hUsd,
    priceChangePercent24h: input.chg24hPct,
    high24h: input.price,
    low24h: input.price,
    primary: {
      timeframe: '1h',
      klines: [],
      closes: [input.price],
      volumes: [0],
      ema: {},
      rsi: {},
      atr: { 14: [atrAbs] },
      macd: null,
    },
    isMajor: isMajorSymbol(input.symbol),
    timeframes: [],
    derivatives: {
      openInterest: null,
      openInterestUsd: null,
      openInterestAvg: null,
      openInterestChangePercent: {},
      fundingRate: input.fundingRate,
      nextFundingTime: null,
      markPrice: input.markPrice > 0 ? input.markPrice : input.price,
      indexPrice: input.markPrice > 0 ? input.markPrice : input.price,
    },
    quant: null,
  };
}

async function resolveGuardMarkExtremes(input: {
  symbol: string;
  broker: BrokerPort;
  isBinance: boolean;
  sinceMs: number;
  nowMs: number;
}): Promise<{ mark: number; high: number; low: number } | null> {
  const { symbol, broker, isBinance, sinceMs, nowMs } = input;
  let mark = 0;
  if (isBinance) {
    const live = getSharedMarketStreams().getLiveMarkInfo(symbol, 15_000, nowMs);
    if (live && live.markPrice > 0) mark = live.markPrice;
  }
  if (!(mark > 0)) {
    const ws = getSharedMarketPulse().getFreshPrice(symbol, 60_000);
    if (ws !== null && ws > 0) mark = ws;
  }
  if (!(mark > 0)) {
    mark = await broker.getMarkPrice(symbol).catch(() => 0);
  }
  if (!(mark > 0)) return null;

  let high = mark;
  let low = mark;
  if (isBinance && sinceMs < nowMs) {
    const range = getSharedMarketStreams().getLiveMarkRangeSince(symbol, sinceMs, 15_000, nowMs);
    if (range && range.samples > 0) {
      high = Math.max(high, range.maxMark);
      low = Math.min(low, range.minMark);
    }
  }
  return { mark, high, low };
}

/**
 * 检测新近结算的平仓成交并入队 `position_closed` 事件 + 原子递增 `tp2GrandSlamCount` + 秒级落盘 `journal.md`：
 * - 修复首笔平仓被 `lastNotifiedTradeId === 0` 静默吞掉的 BUG：
 *   仅当机器人完全未初始化过（`lastWakeAtMs === 0 && entriesPlaced === 0 && totalScans === 0`）才把历史老账静音置水位；
 *   只要已启动运行过，首笔平仓起即刻入队唤醒 AI 复盘与写日记；
 * - 按 `closeReason === 'take_profit'` 原子累加 `tp2GrandSlamCount`（先于持仓 plan 清理执行，彻底修复恒为 0 的 BUG）；
 * - 同步把在途 `plan` 持续追踪的 `peakMfeR / worstMaeR / minDistToTp1Pct` 与 `holdHours / netPnlUsd / closeReason`
 *   写入 `PersistedSniperPendingEvent`，供 AI 复盘与 `lessons.md` 自进化建立在硬指标之上。
 */
export function syncClosedSniperTrades(
  traderId: number,
  sniperState: PersistedSniperState,
  nowMs: number,
): number {
  const recentTrades = tradeStore.list(traderId, 20);
  const maxTradeId = recentTrades.reduce((mx, t) => Math.max(mx, t.id), 0);
  if (maxTradeId <= sniperState.lastNotifiedTradeId) return 0;

  const isLegacyUnseeded =
    sniperState.lastNotifiedTradeId === 0 &&
    sniperState.lastWakeAtMs === 0 &&
    sniperState.stats.entriesPlaced === 0 &&
    sniperState.stats.totalScans === 0;
  if (isLegacyUnseeded) {
    sniperState.lastNotifiedTradeId = maxTradeId;
    return 0;
  }

  const freshClosed = recentTrades
    .filter((t) => t.id > sniperState.lastNotifiedTradeId)
    .sort((a, b) => a.id - b.id);
  let emittedCount = 0;
  for (const t of freshClosed) {
    // TP1 45% 分批减仓已由 `tp1_filled` 事件与 `tp1` 日记记录，不重复伪造全仓平仓事件
    if (t.closeReason === 'manual_partial') continue;
    const sym = normalizeSymbol(t.symbol);
    if (t.closeReason === 'take_profit') {
      sniperState.stats.tp2GrandSlamCount += 1;
    }
    const plan = sniperState.positions[sym];
    const openedMs = Date.parse(t.openedAt);
    const closedMs = Date.parse(t.closedAt);
    const holdHours =
      Number.isFinite(openedMs) && Number.isFinite(closedMs) && closedMs >= openedMs
        ? Number(((closedMs - openedMs) / 3_600_000).toFixed(2))
        : null;
    const net = Number(t.netPnl.toFixed(2));
    const displayReason = t.closeReason === 'thesis_time_stop' ? 'time_stop' : t.closeReason;
    const detail = `${t.side.toUpperCase()} 平仓（原因=${displayReason}），净盈亏 ${net >= 0 ? '+' : ''}${net} U（开 ${t.entryPrice} → 平 ${t.exitPrice}）`;
    sniperState.pendingEvents.push({
      id: `trade-${t.id}`,
      atMs: nowMs,
      kind: 'position_closed',
      symbol: sym,
      detail,
      peakMfeR: plan?.peakMfeR ?? null,
      worstMaeR: plan?.worstMaeR ?? null,
      holdHours,
      minDistToTp1Pct: plan?.minDistToTp1Pct ?? null,
      netPnlUsd: net,
      closeReason: displayReason,
    });
    appendSniperJournal(
      sniperState,
      {
        kind: 'close',
        symbol: t.symbol,
        summary: detail,
        atMs: nowMs,
      },
      traderId,
    );
    emittedCount += 1;
  }
  sniperState.lastNotifiedTradeId = maxTradeId;
  sniperState.pendingEvents = sniperState.pendingEvents.slice(-12);
  return emittedCount;
}

/**
 * 独立平仓记账后的秒级同步入口（供 `AutoTrader.bookClosedPosition` 立即落盘 `journal.md` 与 `tp2GrandSlamCount`）。
 * 对 0-Token 纯算法模式同样在毫秒级写入 `journal.md`，不再延迟到下个整点或 3m 雷达。
 */
export function syncClosedSniperTradesForTrader(traderId: number, nowMs = Date.now()): number {
  const sniperState = readSniperState(traderId);
  const count = syncClosedSniperTrades(traderId, sniperState, nowMs);
  if (count > 0) {
    sniperState.updatedAtMs = nowMs;
    writeSniperState(traderId, sniperState);
  }
  return count;
}

/**
 * 实盘建仓/限价转正后立即挂载原生 `LIMIT GTX` 45% reduceOnly Maker TP1 并写回 `plan.tp1OrderId`。
 * 若挂单瞬间穿越盘口立即成交（`filledImmediately`），立即推进 `TP1_BANKED_BE` 并移 SL 至 `bePlusSl`。
 */
async function armSniperMakerTp1IfNeeded(input: {
  traderId: number;
  isDryRun: boolean;
  plan: PersistedSniperPositionPlan;
  localQty: number;
  state: PersistedSniperState;
  nowMs: number;
  emit: (level: 'info' | 'warn' | 'error', message: string) => void;
  placeSniperMakerTp1?: SniperGuardContext['placeSniperMakerTp1'];
  onNativeMakerTp1Filled?: SniperGuardContext['onNativeMakerTp1Filled'];
  replaceProtection: SniperGuardContext['replaceProtection'];
}): Promise<boolean> {
  const { traderId, isDryRun, plan, localQty, state, nowMs } = input;
  if (
    isDryRun ||
    typeof input.placeSniperMakerTp1 !== 'function' ||
    plan.stage !== 'INITIAL' ||
    !(plan.tp1Price > 0) ||
    !(plan.tp1Qty > 0) ||
    plan.tp1OrderId ||
    localQty <= plan.tp1Qty
  ) {
    return false;
  }

  const tp1Res = await input
    .placeSniperMakerTp1({
      symbol: plan.symbol,
      side: plan.side,
      tp1Price: plan.tp1Price,
      tp1Qty: plan.tp1Qty,
      traderId,
    })
    .catch(() => null);
  if (!tp1Res?.id) return false;

  if (tp1Res.filledImmediately) {
    const filledQty = tp1Res.executedQty ?? plan.tp1Qty;
    const avgPrice = tp1Res.avgPrice ?? tp1Res.price ?? plan.tp1Price;
    if (typeof input.onNativeMakerTp1Filled === 'function') {
      await input
        .onNativeMakerTp1Filled({
          symbol: plan.symbol,
          orderId: tp1Res.id,
          filledQty,
          avgPrice,
          preFillQty: Math.max(plan.initialQty, localQty),
          bePlusSl: plan.bePlusSl,
          tp2Price: plan.tp2Price,
        })
        .catch(() => undefined);
    }
    const freshLocal = positionStore.getOpenBySymbol(traderId, plan.symbol);
    const remQty = freshLocal ? freshLocal.quantity : Math.max(0, localQty - filledQty);
    const alreadyMovedSl =
      freshLocal?.stop_loss !== null &&
      freshLocal?.stop_loss !== undefined &&
      (plan.side === 'long'
        ? freshLocal.stop_loss >= plan.bePlusSl - 1e-12
        : freshLocal.stop_loss <= plan.bePlusSl + 1e-12);
    if (remQty > 0 && !alreadyMovedSl) {
      await input
        .replaceProtection({
          symbol: plan.symbol,
          side: plan.side,
          quantity: remQty,
          stop: plan.bePlusSl,
          target: plan.tp2Price,
          traderId,
        })
        .catch(() => undefined);
    }
    plan.stage = 'TP1_BANKED_BE';
    plan.tp1FilledAtMs = nowMs;
    plan.tp1OrderId = null;
    plan.minDistToTp1Pct = 0;
    state.stats.tp1BankedCount += 1;
    const detail = `原生 Maker TP1(${plan.tp1Price}) 挂单即成 ${filledQty}@${avgPrice}，已推进至 TP1_BANKED_BE 并将 SL 抬至 BE+=${plan.bePlusSl}`;
    state.pendingEvents.push({
      id: `tp1-${plan.symbol}-${nowMs}`,
      atMs: nowMs,
      kind: 'tp1_filled',
      symbol: plan.symbol,
      detail,
      peakMfeR: plan.peakMfeR ?? null,
      worstMaeR: plan.worstMaeR ?? null,
      minDistToTp1Pct: 0,
    });
    appendSniperJournal(state, { kind: 'tp1', symbol: plan.symbol, summary: detail, atMs: nowMs }, traderId);
    input.emit('info', `[动量狙击 · 原生 TP1 即成] ${plan.symbol} ${detail}`);
    return true;
  }

  plan.tp1OrderId = tp1Res.id;
  input.emit(
    'info',
    `[动量狙击 · 3-Bracket Maker TP1] ${plan.symbol} 已挂原生 LIMIT GTX 45%(${plan.tp1Qty}) @ ${tp1Res.price ?? plan.tp1Price}（单号 #${tp1Res.id}）`,
  );
  return true;
}

/** 根据 1s WS `WAIT` 结构化价格触发事件即时拉取单一标的 K 线构建 `SniperRadarHit`（零全市场扫描延迟）。 */
async function buildWatchTriggerRadarHit(input: {
  market: MarketPort;
  watchTrigger: NonNullable<SniperWakeEvent['watchTrigger']>;
}): Promise<SniperRadarHit> {
  const { market, watchTrigger } = input;
  const sym = normalizeSymbol(watchTrigger.symbol);
  const [k4h, k1h, k15m, tickers, prems] = await Promise.all([
    market.klines(sym, '4h', 30).catch(() => []),
    market.klines(sym, '1h', 30).catch(() => []),
    market.klines(sym, '15m', 30).catch(() => []),
    market.ticker24h(sym).catch(() => []),
    market.premiumIndex(sym).catch(() => []),
  ]);
  const ticker = Array.isArray(tickers) ? tickers[0] : tickers;
  const prem = Array.isArray(prems) ? prems[0] : prems;
  const lastPrice = Number(ticker?.lastPrice ?? 0) || watchTrigger.markPrice;
  const markPrice = Number(prem?.markPrice ?? 0) || watchTrigger.markPrice;
  const indexPrice = Number(prem?.indexPrice ?? 0) || markPrice;
  const vol24hM = Number(((Number(ticker?.quoteVolume ?? 0) || 0) / 1_000_000).toFixed(1));
  const chg24hPct = Number((Number(ticker?.priceChangePercent ?? 0) || 0).toFixed(2));
  const fundingPct = Number(((Number(prem?.lastFundingRate ?? 0) || 0) * 100).toFixed(4));
  const basisPct =
    indexPrice > 0 ? Number((((markPrice - indexPrice) / indexPrice) * 100).toFixed(4)) : null;
  const c1h = k1h.map((k) => k.close);
  const c15m = k15m.map((k) => k.close);
  const eff1h = k1h.length >= 6 ? Number(sniperEfficiency(k1h, 8).toFixed(2)) : 0.5;
  const eff15m = k15m.length >= 6 ? Number(sniperEfficiency(k15m, 8).toFixed(2)) : 0.2;
  const atr1hPct = k1h.length >= 16 ? Number(sniperAtrPct(k1h, 14).toFixed(2)) : 2.0;
  const rsi1h = c1h.length >= 16 ? Number(sniperRsi(c1h, 14).toFixed(1)) : 55;
  const rsi15m = c15m.length >= 16 ? Number(sniperRsi(c15m, 14).toFixed(1)) : 55;
  const ema9 = c15m.length >= 9 ? sniperEma(c15m, 9) : lastPrice;
  const distEma9Pct = ema9 > 0 ? Number((((lastPrice - ema9) / ema9) * 100).toFixed(2)) : 0;

  return {
    symbol: sym,
    side: watchTrigger.side,
    dir: watchTrigger.side === 'long' ? 'BBB' : 'SSS',
    score: 50,
    lastPrice,
    markPrice,
    indexPrice,
    chg24hPct,
    vol24hM,
    eff1h,
    eff15m,
    atr1hPct,
    rsi1h,
    rsi15m,
    distEma9Pct,
    fundingPct,
    basisPct,
    k4h,
    k1h,
    k15m,
  };
}

/**
 * 后台 0-Token 每 3 分钟静默雷达守护（对齐原版 `radar_watch.mjs --interval 180`）：
 * - 0 LLM 调用、0 空决策日志；
 * - 仅在检测到新持仓/平仓事件，或发现流动性达标的 A+ 雷达信号且尚有槽位与热力时，返回 `SniperWakeEvent` 通知 `AutoTrader` 立刻唤醒！
 */
export async function runSniperBackgroundRadarTick(input: {
  trader: Trader;
  config: StrategyConfig;
  market: MarketPort;
  registry: SymbolRegistry;
  isInCooldown: (symbol: string) => boolean;
  exchangeKey?: string;
  nowMs?: number;
}): Promise<SniperWakeEvent | null> {
  const { trader, config, market, registry, isInCooldown, nowMs = Date.now() } = input;
  const traderId = trader.id;
  const profile = momentumSniperProfileFor(inferMomentumSniperProfile(config));
  const aiEnabled = isSniperAiConfirmEnabled(config);
  const sniperState = readSniperState(traderId);

  // 1. 先检查是否有待处理的持仓事件或新近结算的平仓成交
  const closedCount = syncClosedSniperTrades(traderId, sniperState, nowMs);
  if (closedCount > 0) {
    sniperState.updatedAtMs = nowMs;
    writeSniperState(traderId, sniperState);
    if (aiEnabled) {
      return { kind: 'position_event', detail: `检测到 ${closedCount} 笔新平仓成交` };
    }
  }
  if (aiEnabled && sniperState.pendingEvents.length > 0) {
    return {
      kind: 'position_event',
      detail: `待复盘持仓事件 ${sniperState.pendingEvents.length} 条`,
    };
  }

  // 2. 静默运行 0-Token Top-60 两段式雷达（跨机共享 150s 缓存，合并 AI 自进化黑名单）
  const openLocals = positionStore.open(traderId);
  const pendingLocals = positionStore.pending(traderId);
  const excludeSymbols = new Set<string>([
    ...openLocals.map((p) => normalizeSymbol(p.symbol)),
    ...pendingLocals.map((p) => normalizeSymbol(p.symbol)),
    ...(sniperState.excludedSymbols ?? []).map((s) => normalizeSymbol(s)),
  ]);
  const allowedPerps = new Set(registry.all().map((s) => normalizeSymbol(s.symbol)));
  const scan = await scanSniperRadarShared({
    exchangeKey: resolveExchangeKey({ trader, exchangeKey: input.exchangeKey }),
    market,
    thresholds: radarThresholdsFromProfile(profile),
    allowedPerpetualSymbols: allowedPerps.size > 0 ? allowedPerps : undefined,
    excludeSymbols,
    nowMs,
  });

  sniperState.stats.totalScans += 1;
  sniperState.stats.radarHits += scan.hits.length;
  sniperState.lastRadarScanAtMs = nowMs;
  if (scan.btcContext) {
    sniperState.lastBtcContext = {
      price: scan.btcContext.price,
      chg15mPct: scan.btcContext.chg15mPct,
      chg1hPct: scan.btcContext.chg1hPct,
      bias4h: scan.btcContext.bias4h,
      bias1h: scan.btcContext.bias1h,
      bias15m: scan.btcContext.bias15m,
      tapeAlert: scan.btcContext.tapeAlert,
    };
  }

  const eligibleHits = scan.hits.filter(
    (h) =>
      !isInCooldown(h.symbol) &&
      (!aiEnabled || !isSniperHitSuppressedByWatchNote(h, sniperState.watchNotes, nowMs)),
  );
  if (eligibleHits.length === 0) {
    sniperState.lastRadarCandidates = [];
    sniperState.updatedAtMs = nowMs;
    writeSniperState(traderId, sniperState);
    return null;
  }

  // 3. 核查槽位是否允许新开仓（免费奔跑 BE+ 仓位不占风险槽位）
  let freeRolled = 0;
  for (const row of openLocals) {
    const sym = normalizeSymbol(row.symbol);
    const heat = computeSniperPositionActiveHeatUsd({
      side: row.side === 'short' ? 'short' : 'long',
      entryPrice: row.entry_price,
      quantity: row.quantity,
      stopLoss: row.stop_loss,
      plan: sniperState.positions[sym],
    });
    if (heat <= 1e-6) freeRolled += 1;
  }
  const maxSlots = sniperState.cooldownActive ? profile.cooldownMaxPositions : profile.maxPositions;
  const activeRiskSlots = Math.max(0, openLocals.length - freeRolled) + pendingLocals.length;
  if (activeRiskSlots >= maxSlots || openLocals.length + pendingLocals.length >= maxSlots + 1) {
    sniperState.lastRadarCandidates = eligibleHits.slice(0, 6).map((h) => ({
      symbol: h.symbol,
      side: h.side,
      dir: h.dir,
      score: h.score,
      lastPrice: h.lastPrice,
      chg24hPct: h.chg24hPct,
      vol24hM: h.vol24hM,
      eff1h: h.eff1h,
      eff15m: h.eff15m,
      atr1hPct: h.atr1hPct,
      rsi1h: h.rsi1h,
      rsi15m: h.rsi15m,
      distEma9Pct: h.distEma9Pct,
      fundingPct: h.fundingPct,
      basisPct: h.basisPct,
      top20DepthUsd: null,
      top20Imb: null,
      spreadBps: null,
      status: 'slot_full',
      aiAction: null,
      entryType: null,
      detail: '仓位/热力槽位已满（后台 0-Token 静默观察）',
      suggestedSl: null,
      suggestedTp1: null,
      suggestedTp2: null,
      netRrTaker: null,
    }));
    sniperState.updatedAtMs = nowMs;
    writeSniperState(traderId, sniperState);
    return null;
  }

  // 4. 在唤醒 AI 前用 0-Token 流动性地板并发过滤纸薄垃圾币（5× 串行 RTT 压降至 1× RTT）
  const topCandidates = eligibleHits.slice(0, 5);
  const microChecks = await Promise.all(
    topCandidates.map(async (hit) => ({
      hit,
      micro: await evaluateSniperMicrostructure({
        market,
        hit,
        btcContext: scan.btcContext,
      }),
    })),
  );
  const liquidHits: SniperRadarHit[] = [];
  const microVerdicts: Record<string, SniperMicrostructureVerdict> = {};
  for (const { hit, micro } of microChecks) {
    const okToWake = aiEnabled ? micro.liquiditySafe : micro.approved;
    if (okToWake) {
      liquidHits.push(hit);
      microVerdicts[normalizeSymbol(hit.symbol)] = micro;
    } else {
      sniperState.stats.microRejects += 1;
    }
  }

  sniperState.updatedAtMs = nowMs;
  writeSniperState(traderId, sniperState);

  if (liquidHits.length === 0) return null;
  return {
    kind: 'radar_hit',
    hits: liquidHits,
    btcContext: scan.btcContext,
    microVerdicts,
    detail: `雷达命中 ${liquidHits.map((h) => `${h.symbol}(${h.side.toUpperCase()} 分${h.score})`).join('、')}`,
  };
}

/**
 * 30 秒动量狙击三段式推进 + 回踩限价单守卫（严格遵守 V2 `TP1-First + Shelf2` 与 `resting_api_bracket.mjs` 铁律）：
 */
export async function applySniperPositionGuardForTrader(
  ctx: SniperGuardContext,
  nowMs = Date.now(),
): Promise<number> {
  const openLocals = positionStore.open(ctx.traderId);
  const pendingLocals = positionStore.pending(ctx.traderId);
  const state = readSniperState(ctx.traderId);
  const openSet = new Set(openLocals.map((p) => normalizeSymbol(p.symbol)));
  const pendingSet = new Set(pendingLocals.map((p) => normalizeSymbol(p.symbol)));

  let dirty = false;
  let actions = 0;

  // 0. 立即检测刚由 30s 止损/止盈结算产生的新平仓成交，秒级入队并唤醒 AI 复盘（不等 3m 雷达或整点）
  const freshClosedCount = syncClosedSniperTrades(ctx.traderId, state, nowMs);
  if (freshClosedCount > 0) {
    dirty = true;
    actions += freshClosedCount;
  }

  // 0a. 刚由限价挂单成交转正为持仓的标的，立刻把 pendingPlan 升格为 active position plan；
  //     若发现脱离计划的孤儿持仓/孤儿限价单（例如热修前遗留或重启后恢复），也自动按库内价格结构反推收编，确保 30s 守护零盲区！
  for (const local of openLocals) {
    const sym = normalizeSymbol(local.symbol);
    if (!state.positions[sym] && state.pendingPlans[sym]) {
      const pPlan = state.pendingPlans[sym]!;
      const isLong = local.side === 'long';
      const symInfo = ctx.registry.get(sym);
      const tick = symInfo?.tickSize ?? local.entry_price * 1e-4;
      const step = symInfo?.stepSize ?? 0.001;
      const bePlusSl = roundToStep(
        isLong ? local.entry_price * 1.0015 : local.entry_price * 0.9985,
        tick,
        isLong ? 'ceil' : 'floor',
      );
      const tp1Qty =
        pPlan.tp1Qty > 0
          ? Math.min(local.quantity, roundToStep(local.quantity * 0.45, step, 'floor'))
          : 0;
      state.positions[sym] = {
        symbol: sym,
        side: pPlan.side,
        stage: 'INITIAL',
        entryPrice: local.entry_price,
        initialQty: local.quantity,
        tp1Qty,
        leverage: local.leverage,
        initialSl: local.stop_loss ?? pPlan.initialSl,
        bePlusSl,
        tp1Price: pPlan.tp1Price,
        shelf2Trigger: pPlan.shelf2Trigger,
        tp2Price: local.take_profit ?? pPlan.tp2Price,
        initialRiskUsd: pPlan.initialRiskUsd,
        radarScore: pPlan.radarScore,
        atr1hPct: pPlan.atr1hPct,
        basisPct: pPlan.basisPct,
        top20Imb: pPlan.top20Imb,
        openedAtMs: nowMs,
        lastGuardAtMs: nowMs,
        tp1FilledAtMs: null,
        shelf2TrailedAtMs: null,
      };
      delete state.pendingPlans[sym];
      const msg = `回踩限价单已按 ${local.entry_price} 成交，三段式 TP1(${pPlan.tp1Price})→BE+→Shelf2(${pPlan.shelf2Trigger})→TP2(${pPlan.tp2Price}) 守护已接管`;
      state.pendingEvents.push({
        id: `limit-filled-${sym}-${nowMs}`,
        atMs: nowMs,
        kind: 'limit_filled',
        symbol: sym,
        detail: msg,
      });
      appendSniperJournal(state, { kind: 'entry', symbol: sym, summary: msg, atMs: nowMs }, ctx.traderId);
      await armSniperMakerTp1IfNeeded({
        traderId: ctx.traderId,
        isDryRun: ctx.isDryRun,
        plan: state.positions[sym]!,
        localQty: local.quantity,
        state,
        nowMs,
        emit: ctx.emit,
        placeSniperMakerTp1: ctx.placeSniperMakerTp1,
        onNativeMakerTp1Filled: ctx.onNativeMakerTp1Filled,
        replaceProtection: ctx.replaceProtection,
      });
      dirty = true;
      actions += 1;
      ctx.emit('info', `[动量狙击 · 限价成交] ${sym} ${msg}`);
    } else if (!state.positions[sym] && local.entry_price > 0 && local.stop_loss && local.stop_loss > 0) {
      const isLong = local.side === 'long';
      const rDist = Math.abs(local.entry_price - local.stop_loss);
      if (rDist > 0) {
        const symInfo = ctx.registry.get(sym);
        const tick = symInfo?.tickSize ?? local.entry_price * 1e-4;
        const step = symInfo?.stepSize ?? 0.001;
        const tp1Price = roundToStep(
          isLong ? local.entry_price + rDist * 1.28 : local.entry_price - rDist * 1.28,
          tick,
          isLong ? 'floor' : 'ceil',
        );
        const tp2Price =
          local.take_profit && local.take_profit > 0
            ? local.take_profit
            : roundToStep(
                isLong ? local.entry_price + rDist * 3.18 : local.entry_price - rDist * 3.18,
                tick,
                isLong ? 'floor' : 'ceil',
              );
        const shelf2Trigger = roundToStep((tp1Price + tp2Price) / 2, tick, isLong ? 'floor' : 'ceil');
        const bePlusSl = roundToStep(
          isLong ? local.entry_price * 1.0015 : local.entry_price * 0.9985,
          tick,
          isLong ? 'ceil' : 'floor',
        );
        const tp1Qty = Math.min(local.quantity, roundToStep(local.quantity * 0.45, step, 'floor'));
        const openedMs = Date.parse(local.opened_at) || nowMs;
        state.positions[sym] = {
          symbol: sym,
          side: isLong ? 'long' : 'short',
          stage: 'INITIAL',
          entryPrice: local.entry_price,
          initialQty: local.quantity,
          tp1Qty,
          leverage: local.leverage,
          initialSl: local.stop_loss,
          bePlusSl,
          tp1Price,
          shelf2Trigger,
          tp2Price,
          initialRiskUsd: Number((rDist * local.quantity).toFixed(4)),
          radarScore: 0,
          atr1hPct: 0,
          basisPct: null,
          top20Imb: null,
          openedAtMs: openedMs,
          lastGuardAtMs: nowMs,
          tp1FilledAtMs: null,
          shelf2TrailedAtMs: null,
        };
        dirty = true;
        ctx.emit(
          'info',
          `[动量狙击 · 守护收编] 自动接管在途持仓 ${sym}（TP1 ${tp1Price} → BE+ ${bePlusSl} → Shelf2 ${shelf2Trigger} → TP2 ${tp2Price}）`,
        );
      }
    }
  }

  // 0a-2. 自动收编脱离 pendingPlans 的在途限价单（确保 TP1 踏空 / SL 失效 / 超时自动撤单零遗漏）
  for (const pend of pendingLocals) {
    const sym = normalizeSymbol(pend.symbol);
    if (!state.pendingPlans[sym] && pend.entry_price > 0 && pend.stop_loss && pend.stop_loss > 0) {
      const isLong = pend.side === 'long';
      const rDist = Math.abs(pend.entry_price - pend.stop_loss);
      if (rDist > 0) {
        const symInfo = ctx.registry.get(sym);
        const tick = symInfo?.tickSize ?? pend.entry_price * 1e-4;
        const step = symInfo?.stepSize ?? 0.001;
        const tp1Price = roundToStep(
          isLong ? pend.entry_price + rDist * 1.28 : pend.entry_price - rDist * 1.28,
          tick,
          isLong ? 'floor' : 'ceil',
        );
        const tp2Price =
          pend.take_profit && pend.take_profit > 0
            ? pend.take_profit
            : roundToStep(
                isLong ? pend.entry_price + rDist * 3.18 : pend.entry_price - rDist * 3.18,
                tick,
                isLong ? 'floor' : 'ceil',
              );
        const shelf2Trigger = roundToStep((tp1Price + tp2Price) / 2, tick, isLong ? 'floor' : 'ceil');
        const bePlusSl = roundToStep(
          isLong ? pend.entry_price * 1.0015 : pend.entry_price * 0.9985,
          tick,
          isLong ? 'ceil' : 'floor',
        );
        const tp1Qty = Math.min(pend.quantity, roundToStep(pend.quantity * 0.45, step, 'floor'));
        const placedMs = Date.parse(pend.opened_at) || nowMs;
        state.pendingPlans[sym] = {
          symbol: sym,
          side: isLong ? 'long' : 'short',
          limitPrice: pend.entry_price,
          qty: pend.quantity,
          tp1Qty,
          leverage: pend.leverage,
          initialSl: pend.stop_loss,
          bePlusSl,
          tp1Price,
          shelf2Trigger,
          tp2Price,
          initialRiskUsd: Number((rDist * pend.quantity).toFixed(4)),
          radarScore: 0,
          atr1hPct: 0,
          basisPct: null,
          top20Imb: null,
          thesis: '30s 守护自动收编在途限价挂单',
          placedAtMs: placedMs,
          maxWaitMinutes: 120,
        };
        dirty = true;
        ctx.emit(
          'info',
          `[动量狙击 · 限价收编] 自动接管限价挂单 ${sym} @ ${pend.entry_price}（TP1 踏空线 ${tp1Price} / SL 失效线 ${pend.stop_loss}）`,
        );
      }
    }
  }

  // 0b. 清理已消失的开仓/限价计划
  for (const sym of Object.keys(state.positions)) {
    if (!openSet.has(normalizeSymbol(sym))) {
      delete state.positions[sym];
      dirty = true;
    }
  }
  for (const sym of Object.keys(state.pendingPlans)) {
    if (!pendingSet.has(normalizeSymbol(sym))) {
      delete state.pendingPlans[sym];
      dirty = true;
    }
  }

  // 0c. 对在途限价回踩挂单执行 resting_api_bracket.mjs 自动撤单门禁（TP1 踏空 / SL 失效 / 超时）
  if (pendingLocals.length > 0 && typeof ctx.executeCancelPending === 'function') {
    for (const pend of pendingLocals) {
      const sym = normalizeSymbol(pend.symbol);
      const pPlan = state.pendingPlans[sym];
      if (!pPlan) continue;
      const isLong = pend.side === 'long';
      const extremes = await resolveGuardMarkExtremes({
        symbol: sym,
        broker: ctx.broker,
        isBinance: ctx.isBinanceExchange,
        sinceMs: pPlan.placedAtMs,
        nowMs,
      });
      if (!extremes) continue;

      const tp1Missed = isLong ? extremes.high >= pPlan.tp1Price : extremes.low <= pPlan.tp1Price;
      const slInvalid = isLong ? extremes.low <= pPlan.initialSl : extremes.high >= pPlan.initialSl;
      const timedOut = nowMs - pPlan.placedAtMs >= pPlan.maxWaitMinutes * 60_000;

      if (tp1Missed || slInvalid || timedOut) {
        const cancelReason = tp1Missed
          ? `未成交前已先触达 TP1(${pPlan.tp1Price})，避免踏空追单自动撤单`
          : slInvalid
            ? `未成交前已触发结构止损位 SL(${pPlan.initialSl})，入场论点失效自动撤单`
            : `回踩平台限价单等待已满 ${pPlan.maxWaitMinutes} 分钟仍未成交，自动撤单释放槽位`;
        const cancelDec: Decision = {
          symbol: sym,
          action: 'cancel_pending',
          leverage: pend.leverage,
          positionSizeUsd: 0,
          stopLoss: null,
          takeProfit: null,
          confidence: 100,
          riskUsd: 0,
          reasoning: cancelReason,
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: '',
          adjustments: [],
        };
        const res = await ctx.executeCancelPending(cancelDec);
        if (res.status === 'ok' || res.status === 'skipped') {
          delete state.pendingPlans[sym];
          state.pendingEvents.push({
            id: `limit-cancel-${sym}-${nowMs}`,
            atMs: nowMs,
            kind: 'limit_cancelled',
            symbol: sym,
            detail: cancelReason,
          });
          appendSniperJournal(state, { kind: 'note', symbol: sym, summary: cancelReason, atMs: nowMs }, ctx.traderId);
          dirty = true;
          actions += 1;
          ctx.emit('info', `[动量狙击 · 限价门禁撤单] ${sym}：${cancelReason}`);
        }
      }
    }
  }

  if (openLocals.length === 0) {
    if (dirty) {
      state.pendingEvents = state.pendingEvents.slice(-12);
      state.updatedAtMs = nowMs;
      writeSniperState(ctx.traderId, state);
    }
    return actions;
  }

  for (const local of openLocals) {
    const sym = normalizeSymbol(local.symbol);
    const plan = state.positions[sym];
    if (!plan) continue;
    const isLong = local.side === 'long';
    const sinceMs = Math.max(plan.lastGuardAtMs || 0, plan.openedAtMs + 1_000);
    const extremes = await resolveGuardMarkExtremes({
      symbol: sym,
      broker: ctx.broker,
      isBinance: ctx.isBinanceExchange,
      sinceMs,
      nowMs,
    });
    if (!extremes) continue;

    plan.lastGuardAtMs = nowMs;
    dirty = true;

    const favorableHigh = isLong ? extremes.high : extremes.low;
    const adverseExtreme = isLong ? extremes.low : extremes.high;

    // 持续刷新反事实硬指标（peakMfeR / worstMaeR / minDistToTp1Pct），供 6h 时间衰减与平仓 AI 复盘使用
    const rDist = Math.abs(plan.entryPrice - plan.initialSl);
    if (rDist > 0) {
      const favR = (isLong ? favorableHigh - plan.entryPrice : plan.entryPrice - favorableHigh) / rDist;
      const advR = (isLong ? plan.entryPrice - adverseExtreme : adverseExtreme - plan.entryPrice) / rDist;
      plan.peakMfeR = Number(Math.max(plan.peakMfeR ?? 0, Math.max(0, favR)).toFixed(3));
      plan.worstMaeR = Number(Math.max(plan.worstMaeR ?? 0, Math.max(0, advR)).toFixed(3));
    }
    if (plan.tp1Price > 0 && plan.entryPrice > 0) {
      const rawDistToTp1Pct = isLong
        ? ((plan.tp1Price - favorableHigh) / plan.entryPrice) * 100
        : ((favorableHigh - plan.tp1Price) / plan.entryPrice) * 100;
      const clampedDistPct = Math.max(0, Number(rawDistToTp1Pct.toFixed(3)));
      plan.minDistToTp1Pct =
        plan.minDistToTp1Pct === undefined || plan.minDistToTp1Pct === null
          ? clampedDistPct
          : Math.min(plan.minDistToTp1Pct, clampedDistPct);
    }

    // 阶段 1：INITIAL → 原生 Maker TP1 同步 / 触达 TP1 落袋 45% 转 BE+（绝不提前挪保本）+ 6h 长横盘时间止损
    if (plan.stage === 'INITIAL') {
      // 1a. 实盘：若尚未挂出原生 `LIMIT GTX` 45% Maker TP1，补挂并记录 tp1OrderId；若已挂，先核验交易所成交态
      let restingNativeTp1Alive = false;
      if (!ctx.isDryRun) {
        if (!plan.tp1OrderId && plan.tp1Qty > 0 && typeof ctx.placeSniperMakerTp1 === 'function') {
          const armedOrFilled = await armSniperMakerTp1IfNeeded({
            traderId: ctx.traderId,
            isDryRun: ctx.isDryRun,
            plan,
            localQty: local.quantity,
            state,
            nowMs,
            emit: ctx.emit,
            placeSniperMakerTp1: ctx.placeSniperMakerTp1,
            onNativeMakerTp1Filled: ctx.onNativeMakerTp1Filled,
            replaceProtection: ctx.replaceProtection,
          });
          if (armedOrFilled && plan.stage !== 'INITIAL') {
            actions += 1;
            state.pendingEvents = state.pendingEvents.slice(-12);
            state.updatedAtMs = nowMs;
            writeSniperState(ctx.traderId, state);
            continue;
          }
        }
        if (plan.tp1OrderId) {
          const tp1Order = await ctx.broker.getOrder(sym, plan.tp1OrderId).catch(() => null);
          const execQty = Number(tp1Order?.executedQty ?? 0) || 0;
          if (
            tp1Order &&
            (tp1Order.status === 'FILLED' || (plan.tp1Qty > 0 && execQty >= plan.tp1Qty * 0.99))
          ) {
            const fillQty = execQty > 0 ? execQty : plan.tp1Qty;
            const fillPx = Number(tp1Order.avgPrice) || plan.tp1Price;
            if (typeof ctx.onNativeMakerTp1Filled === 'function') {
              await ctx
                .onNativeMakerTp1Filled({
                  symbol: sym,
                  orderId: plan.tp1OrderId,
                  filledQty: fillQty,
                  avgPrice: fillPx,
                  preFillQty: Math.max(plan.initialQty, local.quantity),
                  bePlusSl: plan.bePlusSl,
                  tp2Price: plan.tp2Price,
                })
                .catch(() => undefined);
            }
            const freshLocal = positionStore.getOpenBySymbol(ctx.traderId, sym) ?? local;
            const alreadyMovedSl =
              freshLocal.stop_loss !== null &&
              freshLocal.stop_loss !== undefined &&
              (isLong
                ? freshLocal.stop_loss >= plan.bePlusSl - 1e-12
                : freshLocal.stop_loss <= plan.bePlusSl + 1e-12);
            const prot = alreadyMovedSl
              ? { stopPlaced: true, targetPlaced: true, failures: [] as string[] }
              : await ctx.replaceProtection({
                  symbol: sym,
                  side: isLong ? 'long' : 'short',
                  quantity: freshLocal.quantity,
                  stop: plan.bePlusSl,
                  target: plan.tp2Price,
                  traderId: ctx.traderId,
                });
            plan.stage = 'TP1_BANKED_BE';
            plan.tp1FilledAtMs = nowMs;
            plan.tp1OrderId = null;
            plan.minDistToTp1Pct = 0;
            state.stats.tp1BankedCount += 1;
            actions += 1;
            const detail = `原生 LIMIT GTX Maker TP1 已成交 ${fillQty}@${fillPx}（2bp 省费 60%），SL 已${prot.stopPlaced ? `抬至 BE+=${plan.bePlusSl}` : `待补抬至 BE+=${plan.bePlusSl}`}，组合热力归零`;
            state.pendingEvents.push({
              id: `tp1-${sym}-${nowMs}`,
              atMs: nowMs,
              kind: 'tp1_filled',
              symbol: sym,
              detail,
              peakMfeR: plan.peakMfeR ?? null,
              worstMaeR: plan.worstMaeR ?? null,
              minDistToTp1Pct: 0,
            });
            appendSniperJournal(state, { kind: 'tp1', symbol: sym, summary: detail, atMs: nowMs }, ctx.traderId);
            ctx.emit('info', `[动量狙击 · 原生 Maker TP1 成交] ${sym} ${detail}`);
            state.pendingEvents = state.pendingEvents.slice(-12);
            state.updatedAtMs = nowMs;
            writeSniperState(ctx.traderId, state);
            continue;
          }
          if (
            tp1Order &&
            (tp1Order.status === 'CANCELED' ||
              tp1Order.status === 'EXPIRED' ||
              tp1Order.status === 'REJECTED')
          ) {
            plan.tp1OrderId = null;
          } else if (tp1Order && tp1Order.status === 'NEW') {
            restingNativeTp1Alive = true;
          }
        }
      }

      const hitTp1 = isLong ? favorableHigh >= plan.tp1Price : favorableHigh <= plan.tp1Price;
      const deeplyPastTp1 =
        hitTp1 &&
        plan.tp1Price > 0 &&
        (isLong
          ? extremes.mark >= plan.tp1Price * 1.0025
          : extremes.mark <= plan.tp1Price * 0.9975);
      if (hitTp1 && (!restingNativeTp1Alive || deeplyPastTp1)) {
        if (restingNativeTp1Alive && plan.tp1OrderId) {
          await ctx.broker.cancelOrder(sym, plan.tp1OrderId, 'order').catch(() => false);
          plan.tp1OrderId = null;
        }
        const minQty = ctx.registry.get(sym)?.minQty ?? 0;
        const canSplitReduce =
          plan.tp1Qty > 0 &&
          local.quantity > plan.tp1Qty + Math.max(minQty, 1e-12) &&
          local.quantity - plan.tp1Qty >= minQty;

        if (canSplitReduce) {
          const reduceDec: Decision = {
            symbol: sym,
            action: 'reduce_position',
            leverage: local.leverage,
            positionSizeUsd: Number((plan.tp1Qty * extremes.mark).toFixed(2)),
            quantity: plan.tp1Qty,
            stopLoss: plan.bePlusSl,
            takeProfit: plan.tp2Price,
            confidence: 100,
            riskUsd: 0,
            reasoning: `动量狙击 V2 触达 TP1(${plan.tp1Price})，落袋 45% 现金并将止损抬至 BE+(${plan.bePlusSl})`,
            reducePercent: 45,
            reduceQuantity: plan.tp1Qty,
            setupScore: null,
            setupScoreBasis: '',
            adjustments: [],
          };
          const res = await ctx.executeReduce(reduceDec);
          if (res.status === 'ok') {
            plan.stage = 'TP1_BANKED_BE';
            plan.tp1FilledAtMs = nowMs;
            plan.tp1OrderId = null;
            plan.minDistToTp1Pct = 0;
            state.stats.tp1BankedCount += 1;
            actions += 1;
            const detail = `触达 TP1=${plan.tp1Price}，已减仓 45%(${plan.tp1Qty}) 落袋并将 SL 抬至 BE+=${plan.bePlusSl}，组合热力归零`;
            state.pendingEvents.push({
              id: `tp1-${sym}-${nowMs}`,
              atMs: nowMs,
              kind: 'tp1_filled',
              symbol: sym,
              detail,
              peakMfeR: plan.peakMfeR ?? null,
              worstMaeR: plan.worstMaeR ?? null,
              minDistToTp1Pct: 0,
            });
            appendSniperJournal(state, { kind: 'tp1', symbol: sym, summary: detail, atMs: nowMs }, ctx.traderId);
            ctx.emit('info', `[动量狙击 · TP1落袋] ${sym} ${detail}`);
          }
        } else {
          const shouldTighten =
            local.stop_loss === null ||
            (isLong ? plan.bePlusSl > local.stop_loss : plan.bePlusSl < local.stop_loss);
          if (shouldTighten) {
            const prot = await ctx.replaceProtection({
              symbol: sym,
              side: isLong ? 'long' : 'short',
              quantity: local.quantity,
              stop: plan.bePlusSl,
              target: plan.tp2Price,
              traderId: ctx.traderId,
            });
            if (prot.stopPlaced) {
              plan.stage = 'TP1_BANKED_BE';
              plan.tp1FilledAtMs = nowMs;
              plan.tp1OrderId = null;
              plan.minDistToTp1Pct = 0;
              state.stats.tp1BankedCount += 1;
              actions += 1;
              const detail = `触达 TP1=${plan.tp1Price}，已将止损抬升至 BE+=${plan.bePlusSl}（小仓全量奔跑 TP2=${plan.tp2Price}）`;
              state.pendingEvents.push({
                id: `tp1-${sym}-${nowMs}`,
                atMs: nowMs,
                kind: 'tp1_filled',
                symbol: sym,
                detail,
                peakMfeR: plan.peakMfeR ?? null,
                worstMaeR: plan.worstMaeR ?? null,
                minDistToTp1Pct: 0,
              });
              appendSniperJournal(state, { kind: 'tp1', symbol: sym, summary: detail, atMs: nowMs }, ctx.traderId);
              ctx.emit('info', `[动量狙击 · TP1转BE+] ${sym} ${detail}`);
            }
          } else {
            plan.stage = 'TP1_BANKED_BE';
            plan.tp1FilledAtMs = nowMs;
            plan.tp1OrderId = null;
            plan.minDistToTp1Pct = 0;
          }
        }
        state.pendingEvents = state.pendingEvents.slice(-12);
        state.updatedAtMs = nowMs;
        writeSniperState(ctx.traderId, state);
        continue;
      }

      // 1b. #322 5/5 宇宙 WFO 胜出项：长横盘 6h 时间衰减保护（仍处 INITIAL 且 peakMfeR < 0.8R → 时间止损平仓）
      const decay = evaluateSniperStalePositionDecay({
        stage: plan.stage,
        side: plan.side,
        openedAtMs: plan.openedAtMs,
        nowMs,
        peakMfeR: plan.peakMfeR ?? 0,
        entryPrice: plan.entryPrice,
        initialSl: plan.initialSl,
        currentSl: local.stop_loss ?? plan.initialSl,
        markPrice: extremes.mark,
        alreadyDecayed: plan.timeDecayed === true,
        action: 'close',
      });
      if (decay.triggered && decay.action === 'close' && typeof ctx.executeClose === 'function') {
        const reasonText = decay.reason ?? `持仓满 ${decay.heldHours}h 仍处 INITIAL 且 MFE < 0.8R，触发时间止损`;
        const closeDec: Decision = {
          symbol: sym,
          action: isLong ? 'close_long' : 'close_short',
          leverage: local.leverage,
          positionSizeUsd: 0,
          stopLoss: null,
          takeProfit: null,
          confidence: 100,
          riskUsd: 0,
          reasoning: `[time_stop] ${reasonText}`,
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'sniper_6h_time_stop',
          adjustments: [],
        };
        const closeRes = await ctx.executeClose(closeDec, 'thesis_time_stop');
        if (closeRes.status === 'ok') {
          plan.timeDecayed = true;
          plan.tp1OrderId = null;
          const recentAfter = tradeStore.list(ctx.traderId, 5);
          const closedTrade = recentAfter.find(
            (t) => normalizeSymbol(t.symbol) === sym && t.id > state.lastNotifiedTradeId,
          );
          if (closedTrade && closedTrade.id > state.lastNotifiedTradeId) {
            state.lastNotifiedTradeId = closedTrade.id;
          }
          const netPnlUsd = closedTrade ? Number(closedTrade.netPnl.toFixed(2)) : null;
          const detail = `[time_stop] ${reasonText}${netPnlUsd !== null ? `（净盈亏 ${netPnlUsd >= 0 ? '+' : ''}${netPnlUsd} U）` : ''}`;
          state.pendingEvents.push({
            id: `time-stop-${sym}-${nowMs}`,
            atMs: nowMs,
            kind: 'position_closed',
            symbol: sym,
            detail,
            peakMfeR: plan.peakMfeR ?? 0,
            worstMaeR: plan.worstMaeR ?? 0,
            holdHours: decay.heldHours,
            minDistToTp1Pct: plan.minDistToTp1Pct ?? null,
            netPnlUsd,
            closeReason: 'time_stop',
          });
          appendSniperJournal(
            state,
            { kind: 'close', symbol: sym, summary: detail, atMs: nowMs },
            ctx.traderId,
          );
          if (!positionStore.getOpenBySymbol(ctx.traderId, sym)) {
            delete state.positions[sym];
          }
          actions += 1;
          ctx.emit('info', `[动量狙击 · 6h时间止损] ${sym} ${detail}`);
          state.pendingEvents = state.pendingEvents.slice(-12);
          state.updatedAtMs = nowMs;
          writeSniperState(ctx.traderId, state);
          continue;
        }
      }
    }

    // 阶段 2：TP1_BANKED_BE → 触达 Shelf2（TP1 与 TP2 中点）立刻把硬止损锁死在 TP1
    if (plan.stage === 'TP1_BANKED_BE') {
      const hitShelf2 = isLong
        ? favorableHigh >= plan.shelf2Trigger
        : favorableHigh <= plan.shelf2Trigger;
      if (hitShelf2) {
        const freshLocal = positionStore.getOpenBySymbol(ctx.traderId, sym);
        if (!freshLocal) continue;
        const shouldTighten =
          freshLocal.stop_loss === null ||
          (isLong ? plan.tp1Price > freshLocal.stop_loss : plan.tp1Price < freshLocal.stop_loss);
        if (shouldTighten) {
          const prot = await ctx.replaceProtection({
            symbol: sym,
            side: isLong ? 'long' : 'short',
            quantity: freshLocal.quantity,
            stop: plan.tp1Price,
            target: plan.tp2Price,
            traderId: ctx.traderId,
          });
          if (prot.stopPlaced) {
            plan.stage = 'SHELF2_LOCKED_TP1';
            plan.shelf2TrailedAtMs = nowMs;
            state.stats.shelf2LockedCount += 1;
            actions += 1;
            const detail = `突破中继位 Shelf2=${plan.shelf2Trigger}，硬止损已锁定至 TP1=${plan.tp1Price}（冲刺 TP2=${plan.tp2Price}）`;
            state.pendingEvents.push({
              id: `shelf2-${sym}-${nowMs}`,
              atMs: nowMs,
              kind: 'shelf2_locked',
              symbol: sym,
              detail,
            });
            appendSniperJournal(state, { kind: 'shelf2', symbol: sym, summary: detail, atMs: nowMs }, ctx.traderId);
            ctx.emit('info', `[动量狙击 · Shelf2锁盈] ${sym} ${detail}`);
          }
        } else {
          plan.stage = 'SHELF2_LOCKED_TP1';
          plan.shelf2TrailedAtMs = nowMs;
        }
        state.pendingEvents = state.pendingEvents.slice(-12);
        state.updatedAtMs = nowMs;
        writeSniperState(ctx.traderId, state);
      }
    }
  }

  if (dirty) {
    state.pendingEvents = state.pendingEvents.slice(-12);
    state.updatedAtMs = nowMs;
    writeSniperState(ctx.traderId, state);
  }
  return actions;
}

/**
 * 动量狙击（`momentum_sniper` · v2.0）主执行入口（由事件唤醒或整点定时播报触发）。
 */
export async function runMomentumSniperCycleForTrader(
  ctx: MomentumSniperCycleContext,
  args: {
    cycleNumber: number;
    config: StrategyConfig;
    account: AccountState;
    highWater: number;
    dailyRealizedPnl: number;
    livePositions: ExchangePosition[];
    localPositions: PositionRow[];
    entriesLastHour: number;
    progress: CycleProgress;
    state: { phase: CycleFailurePhase };
    wakeEvent?: SniperWakeEvent | null;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<string> {
  const {
    cycleNumber,
    config,
    account,
    highWater,
    dailyRealizedPnl,
    localPositions,
    entriesLastHour,
    progress,
    state: cycleState,
    wakeEvent,
    signal,
  } = args;

  const traderId = ctx.trader.id;
  const nowMs = args.nowMs ?? Date.now();
  const profileId = inferMomentumSniperProfile(config);
  const profile = momentumSniperProfileFor(profileId);
  const aiCommanderEnabled = isSniperAiConfirmEnabled(config);
  const exchangeKey = resolveExchangeKey(ctx);

  // 1. 先执行三段式 TP1/Shelf2 推进、6h 时间衰减与回踩限价单守卫
  await ctx.withExchangeWriteLock(() =>
    applySniperPositionGuardForTrader(
      {
        traderId,
        isDryRun: ctx.isDryRun,
        isBinanceExchange: ctx.isBinanceExchange,
        broker: ctx.broker,
        registry: ctx.registry,
        emit: ctx.emit,
        executeClose: ctx.executeClose,
        executeReduce: ctx.executeReduce,
        executeCancelPending: ctx.executeCancelPending,
        replaceProtection: ctx.replaceProtection,
        placeSniperMakerTp1: ctx.placeSniperMakerTp1,
        onNativeMakerTp1Filled: ctx.onNativeMakerTp1Filled,
      },
      nowMs,
    ),
  );

  // 2. 重载持仓、限价单、账本冷却状态与新近结算成交事件（统一走 syncClosedSniperTrades 单一实现）
  const freshLocals = positionStore.open(traderId);
  const freshPendings = positionStore.pending(traderId);
  const sniperState = readSniperState(traderId);
  const recentTrades = tradeStore.list(traderId, 40);
  const cooldownRecon = reconcileSniperCooldownFromTrades(
    recentTrades,
    account.equity,
    profile.targetRiskPct,
    profile.cooldownRiskPct,
  );
  sniperState.cooldownActive = cooldownRecon.cooldownActive;
  sniperState.consecutiveLosses = cooldownRecon.consecutiveLosses;

  syncClosedSniperTrades(traderId, sniperState, nowMs);

  // 清理过期观察备忘与已消失计划
  for (const [sym, note] of Object.entries(sniperState.watchNotes)) {
    if (!note || nowMs - note.atMs > SNIPER_WATCH_NOTE_TTL_MS) {
      delete sniperState.watchNotes[sym];
    }
  }
  const openSymbolSet = new Set(freshLocals.map((p) => normalizeSymbol(p.symbol)));
  const pendingSymbolSet = new Set(freshPendings.map((p) => normalizeSymbol(p.symbol)));
  for (const sym of Object.keys(sniperState.positions)) {
    if (!openSymbolSet.has(normalizeSymbol(sym))) {
      delete sniperState.positions[sym];
    }
  }
  for (const sym of Object.keys(sniperState.pendingPlans)) {
    if (!pendingSymbolSet.has(normalizeSymbol(sym))) {
      delete sniperState.pendingPlans[sym];
    }
  }

  let openHeatUsd = 0;
  let openNotionalUsd = 0;
  let openMarginUsd = 0;
  let freeRolledCount = 0;
  let activeLongRiskCount = 0;
  let activeShortRiskCount = 0;
  for (const row of freshLocals) {
    const sym = normalizeSymbol(row.symbol);
    const plan = sniperState.positions[sym];
    const side = row.side === 'short' ? 'short' : 'long';
    const heat = computeSniperPositionActiveHeatUsd({
      side,
      entryPrice: row.entry_price,
      quantity: row.quantity,
      stopLoss: row.stop_loss,
      plan,
    });
    if (heat <= 1e-6) freeRolledCount += 1;
    else if (side === 'long') activeLongRiskCount += 1;
    else activeShortRiskCount += 1;
    openHeatUsd += heat;
    const notional = Math.abs(row.entry_price * row.quantity);
    openNotionalUsd += notional;
    openMarginUsd += row.margin_used > 0 ? row.margin_used : notional / Math.max(1, row.leverage);
  }
  for (const pend of freshPendings) {
    const sym = normalizeSymbol(pend.symbol);
    const pPlan = sniperState.pendingPlans[sym];
    const side = pend.side === 'short' ? 'short' : 'long';
    const pendNotional = Math.abs(pend.entry_price * pend.quantity);
    const pendHeat =
      pPlan?.initialRiskUsd ??
      (pend.stop_loss ? Math.abs(pend.entry_price - pend.stop_loss) * pend.quantity : pendNotional * 0.03);
    openHeatUsd += pendHeat;
    openNotionalUsd += pendNotional;
    openMarginUsd += pend.margin_used > 0 ? pend.margin_used : pendNotional / Math.max(1, pend.leverage);
    if (side === 'long') activeLongRiskCount += 1;
    else activeShortRiskCount += 1;
  }

  const maxPositions = sniperState.cooldownActive
    ? profile.cooldownMaxPositions
    : profile.maxPositions;
  const maxHeatPct = sniperState.cooldownActive ? profile.cooldownHeatPct : profile.maxHeatPct;
  const maxHeatUsd = account.equity * (maxHeatPct / 100);
  const openHeatPct = account.equity > 0 ? (openHeatUsd / account.equity) * 100 : 0;

  const breaker = checkCircuitBreakers(config, account.equity, {
    highWaterEquity: highWater,
    dailyRealizedPnl,
  });

  // 3. 确定本轮唤醒原因（事件驱动 vs 启动自检 vs 每小时整点播报）
  const resolvedTrigger: SniperWakeTriggerKind =
    wakeEvent?.kind ??
    (sniperState.pendingEvents.length > 0
      ? 'position_event'
      : cycleNumber === 1
        ? 'startup_check'
        : 'hourly_heartbeat');

  // 4. 按唤醒类型决定是否复用或即时刷新 0-Token Top-60 雷达
  cycleState.phase = 'market';
  let eligibleHits: SniperRadarHit[] = [];
  let btcContext: SniperBtcContext | null =
    wakeEvent?.btcContext ??
    (sniperState.lastBtcContext
      ? {
          price: sniperState.lastBtcContext.price,
          chg15mPct: sniperState.lastBtcContext.chg15mPct,
          chg1hPct: sniperState.lastBtcContext.chg1hPct,
          // 必须保留真实 4H 偏置（老快照缺字段时保守降级为中性 'M'，严禁用 bias1h 冒充 bias4h 误杀顺势信号）
          bias4h: sniperState.lastBtcContext.bias4h ?? 'M',
          bias1h: sniperState.lastBtcContext.bias1h,
          bias15m: sniperState.lastBtcContext.bias15m,
          btc15mGreen: sniperState.lastBtcContext.chg15mPct >= 0,
          btc1hGreen: sniperState.lastBtcContext.chg1hPct >= 0,
          tapeAlert: sniperState.lastBtcContext.tapeAlert,
        }
      : null);

  if (wakeEvent?.kind === 'radar_hit' && wakeEvent.hits && wakeEvent.hits.length > 0) {
    eligibleHits = wakeEvent.hits.filter(
      (h) => !openSymbolSet.has(h.symbol) && !pendingSymbolSet.has(h.symbol) && !ctx.isInCooldown(h.symbol),
    );
  } else if (wakeEvent?.kind === 'radar_hit' && wakeEvent.watchTrigger) {
    const trigSym = normalizeSymbol(wakeEvent.watchTrigger.symbol);
    if (!openSymbolSet.has(trigSym) && !pendingSymbolSet.has(trigSym) && !ctx.isInCooldown(trigSym)) {
      const triggeredHit = await buildWatchTriggerRadarHit({
        market: ctx.market,
        watchTrigger: wakeEvent.watchTrigger,
      });
      eligibleHits = [triggeredHit];
    }
  } else if (
    !aiCommanderEnabled ||
    resolvedTrigger === 'startup_check' ||
    resolvedTrigger === 'manual_trigger' ||
    resolvedTrigger === 'radar_hit'
  ) {
    const excludeSymbols = new Set<string>([
      ...openSymbolSet,
      ...pendingSymbolSet,
      ...(sniperState.excludedSymbols ?? []).map((s) => normalizeSymbol(s)),
    ]);
    for (const row of localPositions) excludeSymbols.add(normalizeSymbol(row.symbol));
    const allowedPerps = new Set(ctx.registry.all().map((s) => normalizeSymbol(s.symbol)));
    const scan = await scanSniperRadarShared({
      exchangeKey,
      market: ctx.market,
      thresholds: radarThresholdsFromProfile(profile),
      allowedPerpetualSymbols: allowedPerps.size > 0 ? allowedPerps : undefined,
      excludeSymbols,
      nowMs,
    });
    sniperState.stats.totalScans += 1;
    sniperState.stats.radarHits += scan.hits.length;
    sniperState.lastRadarScanAtMs = nowMs;
    if (scan.btcContext) {
      btcContext = scan.btcContext;
      sniperState.lastBtcContext = {
        price: scan.btcContext.price,
        chg15mPct: scan.btcContext.chg15mPct,
        chg1hPct: scan.btcContext.chg1hPct,
        bias4h: scan.btcContext.bias4h,
        bias1h: scan.btcContext.bias1h,
        bias15m: scan.btcContext.bias15m,
        tapeAlert: scan.btcContext.tapeAlert,
      };
    }
    eligibleHits = scan.hits.filter((h) => !ctx.isInCooldown(h.symbol));
  }

  progress.candidateSymbols = eligibleHits.slice(0, 8).map((h) => h.symbol);
  sniperState.lastWakeTrigger = resolvedTrigger;
  sniperState.lastWakeAtMs = nowMs;

  /* ---------------------------------------------------------------------- */
  /*  分支 A-0：空仓 0-Token 确定性整点模板（#314 P0-3，立砍 ≥50% 闲时 Token）  */
  /* ---------------------------------------------------------------------- */
  if (
    aiCommanderEnabled &&
    ctx.model &&
    resolvedTrigger === 'hourly_heartbeat' &&
    freshLocals.length === 0 &&
    freshPendings.length === 0 &&
    sniperState.pendingEvents.length === 0
  ) {
    const persistedCtx = readSniperContext(traderId);
    const lastAiCheckAtMs =
      persistedCtx.totalWakeups > 0 && persistedCtx.updatedAtMs > 0 ? persistedCtx.updatedAtMs : 0;
    const elapsedSinceAiMs = lastAiCheckAtMs > 0 ? nowMs - lastAiCheckAtMs : Number.POSITIVE_INFINITY;
    if (elapsedSinceAiMs >= 0 && elapsedSinceAiMs < SNIPER_EMPTY_HEARTBEAT_AI_INTERVAL_MS) {
      const readWsMark = (sym: string): number | null => {
        if (ctx.isBinanceExchange) {
          const live = getSharedMarketStreams().getLiveMarkInfo(sym, 60_000, nowMs);
          if (live && live.markPrice > 0) return live.markPrice;
        }
        const pulse = getSharedMarketPulse().getFreshPrice(sym, 120_000);
        if (pulse !== null && pulse > 0) return pulse;
        if (sym === 'BTCUSDT' && btcContext && btcContext.price > 0) return btcContext.price;
        return null;
      };
      const fmtPx = (px: number | null): string =>
        px !== null && Number.isFinite(px) && px > 0
          ? px >= 100
            ? `$${px.toFixed(1)}`
            : `$${px.toFixed(3)}`
          : 'N/A';
      const btcPx = readWsMark('BTCUSDT');
      const ethPx = readWsMark('ETHUSDT');
      const solPx = readWsMark('SOLUSDT');
      const activeWatchCount = Object.keys(sniperState.watchNotes).length;
      const nextAiHours = Math.max(
        0.1,
        (SNIPER_EMPTY_HEARTBEAT_AI_INTERVAL_MS - elapsedSinceAiMs) / 3_600_000,
      ).toFixed(1);
      const btcBiasStr = btcContext
        ? `（BTC ${btcContext.bias4h}/${btcContext.bias1h}/${btcContext.bias15m}）`
        : '';
      const reportText = [
        `整点播报（0-Token 空仓模板）｜档位=${profile.shortLabel}｜权益=${account.equity.toFixed(2)} U（可用 ${account.availableBalance.toFixed(2)} U）｜冷却=${sniperState.cooldownActive ? '是' : '否'}`,
        `大盘快照：BTC ${fmtPx(btcPx)} / ETH ${fmtPx(ethPx)} / SOL ${fmtPx(solPx)}${btcBiasStr}｜持仓 0 · 挂单 0 · 活跃观察 ${activeWatchCount}`,
        `后台 3m 雷达持续静默巡航中（命中 A+ 或持仓事件立即唤醒 AI；距下次 6h 宏观巡检约 ${nextAiHours}h）。`,
      ].join('\n');

      appendSniperJournal(
        sniperState,
        {
          kind: 'heartbeat',
          symbol: null,
          summary: reportText.replace(/\s+/g, ' ').slice(0, 220),
          atMs: nowMs,
        },
        traderId,
      );
      sniperState.updatedAtMs = nowMs;
      writeSniperState(traderId, sniperState);

      getTelegramNotifier()?.notifySniperUpdate({
        traderId,
        traderName: ctx.trader.name,
        dryRun: ctx.isDryRun,
        trigger: resolvedTrigger,
        profileLabel: profile.shortLabel,
        cooldownActive: sniperState.cooldownActive,
        equityUsd: account.equity,
        openCount: 0,
        pendingCount: 0,
        heatPct: 0,
        maxHeatPct,
        btcPrice: btcPx ?? btcContext?.price ?? null,
        btcChg1hPct: btcContext?.chg1hPct ?? null,
        reportText,
      });

      try {
        const endAccount = await ctx.broker.getAccountState().catch(() => account);
        const endPositions = await ctx.effectivePositions().catch(() => args.livePositions);
        await ctx.recordEquity(endAccount, endPositions);
      } catch {
        /* 权益快照失败不阻断决策闭环 */
      }

      progress.systemPrompt = `${MOMENTUM_SNIPER_BRAND_NAME} ${MOMENTUM_SNIPER_ENGINE_VERSION}（空仓 0-Token 确定性整点模板）`;
      progress.userPrompt = `周期 #${cycleNumber} · 触发=hourly_heartbeat · 空仓无事件（距上次 AI 巡检 ${(elapsedSinceAiMs / 3_600_000).toFixed(1)}h < 6h）`;
      progress.cotTrace = `[Solo Commander V2 · 空仓 0-Token 确定性整点模板] 0 持仓 / 0 挂单 / 0 待处理事件，直读共享 WS 行情并跳过 LLM（不写对话上下文，保住前缀缓存与压缩周期）\n\n${reportText}`;
      progress.rawResponse = reportText;
      progress.decisions = [];
      progress.executionLog = [];
      progress.aiLatencyMs = 0;
      progress.aiTtftMs = null;
      progress.promptTokens = 0;
      progress.completionTokens = 0;
      progress.cachedTokens = 0;
      progress.reasoningTokens = 0;

      return reportText.split('\n')[0]!.slice(0, 160);
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  分支 A：Solo Commander V2 完整多工具持久化上下文 AI 指挥官（默认模式）    */
  /* ---------------------------------------------------------------------- */
  if (aiCommanderEnabled && ctx.model) {
    cycleState.phase = 'model';
    const pendingSnapshot = [...sniperState.pendingEvents];
    sniperState.pendingEvents = [];

    const agentRes = await runSniperCommanderAgent({
      traderId,
      traderName: ctx.trader.name,
      trigger: resolvedTrigger,
      model: ctx.model,
      market: ctx.market,
      registry: ctx.registry,
      profile,
      sniperState,
      equity: account.equity,
      availableBalance: account.availableBalance,
      maxPositions,
      maxHeatPct,
      maxEntriesThisCycle: Math.max(1, config.throttle.maxEntriesPerCycle || 2),
      breakerBlocked: breaker.blocked,
      breakerReason: breaker.blocked ? (breaker.reason ?? '风控熔断生效') : null,
      positionModeBlocked: ctx.positionModeBlocked,
      radarHits: eligibleHits,
      btcContext,
      recentTrades,
      pendingEvents: pendingSnapshot,
      todayRealizedPnlUsd: dailyRealizedPnl,
      highWaterEquityUsd: highWater,
      dailyLossLimitPct: config.circuitBreaker.maxDailyLossPercent,
      exchangeMaxLeverageOf: ctx.exchangeMaxLeverageOf,
      isInCooldown: ctx.isInCooldown,
      executeOpen: (dec, snap, avail) =>
        ctx.withExchangeWriteLock(() => ctx.executeOpen(dec, snap, avail)),
      executeCrossingLimit: ctx.executeCrossingLimit
        ? (dec, snap, avail, meta) =>
            ctx.withExchangeWriteLock(() => ctx.executeCrossingLimit!(dec, snap, avail, meta))
        : undefined,
      executeModifyPending: ctx.executeCancelPending
        ? ({ symbol, decision, snapshot, availableBalance, reason }) =>
            ctx.withExchangeWriteLock(async () => {
              const normSym = normalizeSymbol(symbol);
              const cancelDec: Decision = {
                symbol: normSym,
                action: 'cancel_pending',
                leverage: decision.leverage,
                positionSizeUsd: 0,
                stopLoss: null,
                takeProfit: null,
                confidence: 100,
                riskUsd: 0,
                reasoning: `改价前置撤单：${reason}`,
                reducePercent: null,
                reduceQuantity: null,
                setupScore: null,
                setupScoreBasis: '',
                adjustments: [],
              };
              const cancelRes = await ctx.executeCancelPending!(cancelDec);
              // 竞态兜底：若撤旧单瞬间原挂单已成交转正，绝不再下新单防仓位翻倍
              if (positionStore.getOpenBySymbol(traderId, normSym)) {
                delete sniperState.pendingPlans[normSym];
                sniperState.updatedAtMs = Date.now();
                writeSniperState(traderId, sniperState);
                return {
                  action: decision.action,
                  symbol: normSym,
                  status: 'skipped' as const,
                  detail: `改价撤旧单时发现 ${normSym} 原限价单已成交转正，已中止重挂防重复开仓。`,
                };
              }
              if (cancelRes.status !== 'ok' && cancelRes.status !== 'skipped') {
                return {
                  action: decision.action,
                  symbol: normSym,
                  status: 'failed' as const,
                  detail: `撤旧限价单失败（${cancelRes.detail}），已中止改价防重复挂单。`,
                };
              }
              delete sniperState.pendingPlans[normSym];
              const openRes = await ctx.executeOpen(decision, snapshot, availableBalance);
              if (openRes.status !== 'ok' && openRes.status !== 'submitted') {
                sniperState.updatedAtMs = Date.now();
                writeSniperState(traderId, sniperState);
              }
              return openRes;
            })
        : undefined,
      executeCancelPending: ctx.executeCancelPending
        ? (dec) => ctx.withExchangeWriteLock(() => ctx.executeCancelPending!(dec))
        : undefined,
      timeoutSeconds: config.sniperAiConfirm?.timeoutSeconds ?? 240,
      signal,
      nowMs,
    });

    // 实盘建仓后为所有新开 INITIAL 仓位立即补挂原生 `LIMIT GTX` 45% Maker TP1 并记录 `tp1OrderId`
    if (!ctx.isDryRun && typeof ctx.placeSniperMakerTp1 === 'function') {
      for (const plan of Object.values(sniperState.positions)) {
        if (plan.stage !== 'INITIAL' || plan.tp1OrderId || !(plan.tp1Qty > 0)) continue;
        const openRow = positionStore.getOpenBySymbol(traderId, plan.symbol);
        if (!openRow) continue;
        await ctx.withExchangeWriteLock(() =>
          armSniperMakerTp1IfNeeded({
            traderId,
            isDryRun: ctx.isDryRun,
            plan,
            localQty: openRow.quantity,
            state: sniperState,
            nowMs: Date.now(),
            emit: ctx.emit,
            placeSniperMakerTp1: ctx.placeSniperMakerTp1,
            onNativeMakerTp1Filled: ctx.onNativeMakerTp1Filled,
            replaceProtection: ctx.replaceProtection,
          }),
        );
      }
    }

    // 若本机已开启 TG 开关，推送整点播报 / 持仓里程碑 / 限价单动态（常规市价开平仓由通用成交通知推送，绝不重复）
    const shouldPushSniperTg =
      resolvedTrigger === 'hourly_heartbeat' ||
      resolvedTrigger === 'position_event' ||
      resolvedTrigger === 'startup_check' ||
      agentRes.limitsPlaced > 0;
    if (shouldPushSniperTg) {
      const latestOpen = positionStore.open(traderId);
      const latestPending = positionStore.pending(traderId);
      getTelegramNotifier()?.notifySniperUpdate({
        traderId,
        traderName: ctx.trader.name,
        dryRun: ctx.isDryRun,
        trigger: resolvedTrigger,
        profileLabel: profile.shortLabel,
        cooldownActive: sniperState.cooldownActive,
        equityUsd: account.equity,
        openCount: latestOpen.length,
        pendingCount: latestPending.length,
        heatPct: openHeatPct,
        maxHeatPct,
        btcPrice: btcContext?.price ?? null,
        btcChg1hPct: btcContext?.chg1hPct ?? null,
        reportText: agentRes.finalReport,
      });
    }

    // 合并雷达候选更新供驾驶舱展示
    if (eligibleHits.length > 0) {
      sniperState.lastRadarCandidates = eligibleHits.slice(0, 10).map((hit) => {
        const upd = agentRes.candidateUpdates.get(hit.symbol);
        return {
          symbol: hit.symbol,
          side: hit.side,
          dir: hit.dir,
          score: hit.score,
          lastPrice: hit.lastPrice,
          chg24hPct: hit.chg24hPct,
          vol24hM: hit.vol24hM,
          eff1h: hit.eff1h,
          eff15m: hit.eff15m,
          atr1hPct: hit.atr1hPct,
          rsi1h: hit.rsi1h,
          rsi15m: hit.rsi15m,
          distEma9Pct: hit.distEma9Pct,
          fundingPct: hit.fundingPct,
          basisPct: hit.basisPct,
          top20DepthUsd: upd?.top20DepthUsd ?? null,
          top20Imb: upd?.top20Imb ?? null,
          spreadBps: upd?.spreadBps ?? null,
          status: upd?.status ?? 'radar_only',
          aiAction: upd?.aiAction ?? null,
          entryType: upd?.entryType ?? null,
          detail: upd?.detail ?? 'AI 指挥官已核验',
          suggestedSl: upd?.suggestedSl ?? null,
          suggestedTp1: upd?.suggestedTp1 ?? null,
          suggestedTp2: upd?.suggestedTp2 ?? null,
          netRrTaker: upd?.netRrTaker ?? null,
        };
      });
    }

    sniperState.updatedAtMs = Date.now();
    writeSniperState(traderId, sniperState);

    try {
      const endAccount = await ctx.broker.getAccountState().catch(() => account);
      const endPositions = await ctx.effectivePositions().catch(() => args.livePositions);
      await ctx.recordEquity(endAccount, endPositions);
    } catch {
      /* 权益快照失败不阻断决策闭环 */
    }

    const triggerZhMap: Record<SniperWakeTriggerKind, string> = {
      radar_hit: '雷达命中唤醒',
      position_event: '持仓事件唤醒',
      hourly_heartbeat: '整点状态播报',
      startup_check: '启动自检',
      manual_trigger: '人工即时巡检',
    };

    const cotParts: string[] = [
      `[Solo Commander V2 · ${triggerZhMap[resolvedTrigger]}] 模型=${ctx.modelLabel ?? '默认'} | 档位=${profile.shortLabel} | 权益=${account.equity.toFixed(2)}U | 冷却=${sniperState.cooldownActive ? '是' : '否'} | 工具调用=${agentRes.toolTrace.length}次`,
    ];
    if (agentRes.toolTrace.length > 0) {
      cotParts.push(
        '--- 自主工具调用轨迹 ---\n' +
          agentRes.toolTrace
            .map((t, idx) => `  #${idx + 1} [R${t.round}] ${t.tool} (${t.durationMs}ms) → ${t.resultSummary}`)
            .join('\n'),
      );
    }
    if (agentRes.thinkingBlocks.length > 0) {
      cotParts.push(
        '--- AI 思考链路 ---\n' +
          agentRes.thinkingBlocks.map((b) => b.slice(0, 1200)).join('\n---\n'),
      );
    }
    cotParts.push('--- 指挥官播报 ---\n' + agentRes.finalReport);

    progress.systemPrompt = agentRes.systemPrompt;
    progress.userPrompt = agentRes.userEventText;
    progress.cotTrace = cotParts.join('\n\n');
    progress.rawResponse = agentRes.finalReport;
    progress.decisions = agentRes.decisions;
    progress.executionLog = agentRes.executionLog;
    progress.aiLatencyMs = agentRes.latencyMs;
    progress.aiTtftMs = agentRes.ttftMs ?? null;
    progress.promptTokens = agentRes.promptTokens;
    progress.completionTokens = agentRes.completionTokens;
    progress.cachedTokens = agentRes.cachedTokens;
    progress.reasoningTokens = agentRes.reasoningTokens;

    const firstLine = agentRes.finalReport
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    return (firstLine || `[${triggerZhMap[resolvedTrigger]}] 巡检完毕`).slice(0, 160);
  }

  /* ---------------------------------------------------------------------- */
  /*  分支 B：0-Token 纯算法对照模式（`sniperAiConfirm.enabled === false`）     */
  /* ---------------------------------------------------------------------- */
  progress.systemPrompt = `${MOMENTUM_SNIPER_BRAND_NAME} ${MOMENTUM_SNIPER_ENGINE_VERSION}（${profile.label} · 0 Token 纯算法对照）`;
  progress.userPrompt = `周期 #${cycleNumber} · 触发=${resolvedTrigger} · 权益 ${account.equity.toFixed(2)} U`;

  const activeRiskPositions = Math.max(0, freshLocals.length - freeRolledCount) + freshPendings.length;
  const remainingSlots = Math.max(0, maxPositions - activeRiskPositions);
  const hardPosLimitReached = freshLocals.length + freshPendings.length >= maxPositions + 1;
  const remainingHeatUsd = Math.max(0, maxHeatUsd - openHeatUsd);
  const canOpenNew =
    !breaker.blocked &&
    !ctx.positionModeBlocked &&
    remainingSlots > 0 &&
    !hardPosLimitReached &&
    remainingHeatUsd >= account.equity * 0.01 &&
    entriesLastHour < config.throttle.maxEntriesPerHour;

  const traceLines: string[] = [
    `[动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION} · 0 Token 纯算法对照] ${profile.label} | 触发=${resolvedTrigger} | 持仓 ${freshLocals.length}（免费奔跑 ${freeRolledCount}）| 热力 ${openHeatPct.toFixed(1)}% / ${maxHeatPct.toFixed(1)}%`,
  ];

  const candidateViews: SniperRadarCandidateView[] = [];
  let entriesThisCycle = 0;
  let rollingHeatUsd = openHeatUsd;
  let rollingNotionalUsd = openNotionalUsd;
  let rollingMarginUsd = openMarginUsd;
  let rollingAvailUsd = account.availableBalance;
  let rollingActiveSlots = activeRiskPositions;
  let rollingLongRisk = activeLongRiskCount;
  let rollingShortRisk = activeShortRiskCount;
  const maxEntriesThisCycle = Math.max(1, config.throttle.maxEntriesPerCycle || 2);

  for (const hit of eligibleHits.slice(0, 6)) {
    if (ctx.isStopping?.()) break;
    const sameDirFull =
      (hit.side === 'long' && rollingLongRisk >= 2) ||
      (hit.side === 'short' && rollingShortRisk >= 2);
    const slotAvailable =
      canOpenNew &&
      !sameDirFull &&
      entriesThisCycle < maxEntriesThisCycle &&
      rollingActiveSlots < maxPositions &&
      rollingHeatUsd < maxHeatUsd - account.equity * 0.01;
    if (!slotAvailable) continue;

    const cachedMicro = wakeEvent?.microVerdicts?.[normalizeSymbol(hit.symbol)];
    const micro =
      cachedMicro ??
      (await evaluateSniperMicrostructure({
        market: ctx.market,
        hit,
        btcContext,
      }));
    if (!micro.approved) {
      sniperState.stats.microRejects += 1;
      const reason = micro.rejectReasons.join('；');
      traceLines.push(`[微观拦截] ${hit.symbol} ${hit.side.toUpperCase()}：${reason}`);
      candidateViews.push({
        symbol: hit.symbol,
        side: hit.side,
        dir: hit.dir,
        score: micro.adjustedScore,
        lastPrice: hit.lastPrice,
        chg24hPct: hit.chg24hPct,
        vol24hM: hit.vol24hM,
        eff1h: hit.eff1h,
        eff15m: hit.eff15m,
        atr1hPct: hit.atr1hPct,
        rsi1h: hit.rsi1h,
        rsi15m: hit.rsi15m,
        distEma9Pct: hit.distEma9Pct,
        fundingPct: hit.fundingPct,
        basisPct: hit.basisPct,
        top20DepthUsd: micro.top20DepthUsd,
        top20Imb: micro.top20Imb,
        spreadBps: micro.spreadBps,
        status: 'micro_rejected',
        aiAction: null,
        entryType: null,
        detail: reason,
        suggestedSl: null,
        suggestedTp1: null,
        suggestedTp2: null,
        netRrTaker: null,
      });
      continue;
    }

    const symInfo = ctx.registry.get(hit.symbol);
    const entryPrice =
      hit.side === 'long' ? (micro.bestAsk ?? hit.lastPrice) : (micro.bestBid ?? hit.lastPrice);
    const audit = auditSniperTicket({
      symbol: hit.symbol,
      side: hit.side,
      entryPrice,
      k1h: hit.k1h,
      k15m: hit.k15m,
      atr1hPct: hit.atr1hPct,
      vol24hM: hit.vol24hM,
      equity: account.equity,
      availableBalance: rollingAvailUsd,
      openHeatUsd: rollingHeatUsd,
      openNotionalUsd: rollingNotionalUsd,
      openMarginUsd: rollingMarginUsd,
      cooldownActive: sniperState.cooldownActive,
      profile,
      spec: {
        symbol: hit.symbol,
        tickSize: symInfo?.tickSize ?? entryPrice * 1e-4,
        stepSize: symInfo?.stepSize ?? 0.001,
        minQty: symInfo?.minQty ?? 0.001,
        minNotional: symInfo?.minNotional ?? 5,
        maxLeverage: ctx.exchangeMaxLeverageOf(hit.symbol),
      },
    });
    if (!audit.approved) {
      sniperState.stats.auditRejects += 1;
      candidateViews.push({
        symbol: hit.symbol,
        side: hit.side,
        dir: hit.dir,
        score: micro.adjustedScore,
        lastPrice: hit.lastPrice,
        chg24hPct: hit.chg24hPct,
        vol24hM: hit.vol24hM,
        eff1h: hit.eff1h,
        eff15m: hit.eff15m,
        atr1hPct: hit.atr1hPct,
        rsi1h: hit.rsi1h,
        rsi15m: hit.rsi15m,
        distEma9Pct: hit.distEma9Pct,
        fundingPct: hit.fundingPct,
        basisPct: hit.basisPct,
        top20DepthUsd: micro.top20DepthUsd,
        top20Imb: micro.top20Imb,
        spreadBps: micro.spreadBps,
        status: 'audit_rejected',
        aiAction: null,
        entryType: 'market',
        detail: audit.fails.join('；'),
        suggestedSl: audit.sl,
        suggestedTp1: audit.tp1,
        suggestedTp2: audit.tp2,
        netRrTaker: audit.netRrTaker,
      });
      continue;
    }

    cycleState.phase = 'execute';
    const decision: Decision = {
      symbol: hit.symbol,
      action: hit.side === 'long' ? 'open_long' : 'open_short',
      leverage: audit.leverage,
      positionSizeUsd: audit.notionalUsd,
      quantity: audit.qty,
      stopLoss: audit.sl,
      takeProfit: audit.tp2,
      confidence: Math.min(99, Math.max(75, Math.round(micro.adjustedScore))),
      riskUsd: audit.worstRiskUsd,
      reasoning: `动量狙击 V2 纯算法 (${hit.dir} 分=${micro.adjustedScore}, SL=${audit.sl}, TP1=${audit.tp1}, TP2=${audit.tp2}, NetRR=${audit.netRrTaker}:1)`,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: Math.min(100, Math.round(micro.adjustedScore)),
      setupScoreBasis: `${hit.dir} eff1=${hit.eff1h} ATR=${hit.atr1hPct}%`,
      adjustments: [],
    };
    progress.decisions.push(decision);
    const snap = buildMinimalSnapshot({
      symbol: hit.symbol,
      price: entryPrice,
      markPrice: hit.markPrice,
      fundingRate: hit.fundingPct / 100,
      vol24hUsd: hit.vol24hM * 1_000_000,
      chg24hPct: hit.chg24hPct,
      atr1hPct: hit.atr1hPct,
    });
    const outcome = await ctx.withExchangeWriteLock(() =>
      ctx.executeOpen(decision, snap, rollingAvailUsd),
    );
    progress.executionLog.push(outcome);
    if (outcome.status === 'ok') {
      entriesThisCycle += 1;
      sniperState.stats.entriesPlaced += 1;
      rollingHeatUsd += audit.worstRiskUsd;
      rollingNotionalUsd += audit.notionalUsd;
      rollingMarginUsd += audit.initialMarginUsd;
      rollingAvailUsd = Math.max(0, rollingAvailUsd - audit.initialMarginUsd);
      rollingActiveSlots += 1;
      if (hit.side === 'long') rollingLongRisk += 1;
      else rollingShortRisk += 1;

      const openedRow = positionStore.getOpenBySymbol(traderId, hit.symbol);
      const actualEntry = openedRow?.entry_price ?? audit.entry;
      const actualQty = openedRow?.quantity ?? audit.qty;
      const tick = symInfo?.tickSize ?? actualEntry * 1e-4;
      const step = symInfo?.stepSize ?? 0.001;
      const beBuf = profile.bePlusBufferPct / 100;
      const plan: PersistedSniperPositionPlan = {
        symbol: hit.symbol,
        side: hit.side,
        stage: 'INITIAL',
        entryPrice: actualEntry,
        initialQty: actualQty,
        tp1Qty:
          audit.tp1Qty > 0
            ? Math.min(actualQty, roundToStep(actualQty * profile.tp1Weight, step, 'floor'))
            : 0,
        leverage: openedRow?.leverage ?? audit.leverage,
        initialSl: openedRow?.stop_loss ?? audit.sl,
        bePlusSl: roundToStep(
          hit.side === 'long' ? actualEntry * (1 + beBuf) : actualEntry * (1 - beBuf),
          tick,
          hit.side === 'long' ? 'ceil' : 'floor',
        ),
        tp1Price: audit.tp1,
        shelf2Trigger: audit.shelf2Trigger,
        tp2Price: openedRow?.take_profit ?? audit.tp2,
        initialRiskUsd: audit.worstRiskUsd,
        radarScore: micro.adjustedScore,
        atr1hPct: hit.atr1hPct,
        basisPct: hit.basisPct,
        top20Imb: micro.top20Imb,
        openedAtMs: nowMs,
        lastGuardAtMs: nowMs,
        tp1FilledAtMs: null,
        shelf2TrailedAtMs: null,
      };
      sniperState.positions[hit.symbol] = plan;
      if (!ctx.isDryRun && typeof ctx.placeSniperMakerTp1 === 'function') {
        await ctx.withExchangeWriteLock(() =>
          armSniperMakerTp1IfNeeded({
            traderId,
            isDryRun: ctx.isDryRun,
            plan,
            localQty: actualQty,
            state: sniperState,
            nowMs: Date.now(),
            emit: ctx.emit,
            placeSniperMakerTp1: ctx.placeSniperMakerTp1,
            onNativeMakerTp1Filled: ctx.onNativeMakerTp1Filled,
            replaceProtection: ctx.replaceProtection,
          }),
        );
      }
      appendSniperJournal(
        sniperState,
        {
          kind: 'entry',
          symbol: hit.symbol,
          summary: `纯算法开仓 ${hit.side.toUpperCase()} @ ${actualEntry} (${plan.leverage}x, SL=${plan.initialSl}, TP1=${plan.tp1Price})`,
          atMs: nowMs,
        },
        traderId,
      );
      candidateViews.push({
        symbol: hit.symbol,
        side: hit.side,
        dir: hit.dir,
        score: micro.adjustedScore,
        lastPrice: hit.lastPrice,
        chg24hPct: hit.chg24hPct,
        vol24hM: hit.vol24hM,
        eff1h: hit.eff1h,
        eff15m: hit.eff15m,
        atr1hPct: hit.atr1hPct,
        rsi1h: hit.rsi1h,
        rsi15m: hit.rsi15m,
        distEma9Pct: hit.distEma9Pct,
        fundingPct: hit.fundingPct,
        basisPct: hit.basisPct,
        top20DepthUsd: micro.top20DepthUsd,
        top20Imb: micro.top20Imb,
        spreadBps: micro.spreadBps,
        status: 'entered',
        aiAction: null,
        entryType: 'market',
        detail: `已开仓 @ ${actualEntry}（${plan.leverage}x 逐仓，NetRR ${audit.netRrTaker}:1）`,
        suggestedSl: plan.initialSl,
        suggestedTp1: plan.tp1Price,
        suggestedTp2: plan.tp2Price,
        netRrTaker: audit.netRrTaker,
      });
    }
  }

  sniperState.pendingEvents = [];
  if (candidateViews.length > 0) sniperState.lastRadarCandidates = candidateViews.slice(0, 10);
  sniperState.updatedAtMs = Date.now();
  writeSniperState(traderId, sniperState);

  try {
    const endAccount = await ctx.broker.getAccountState().catch(() => account);
    const endPositions = await ctx.effectivePositions().catch(() => args.livePositions);
    await ctx.recordEquity(endAccount, endPositions);
  } catch {
    /* 权益快照失败不阻断决策闭环 */
  }

  progress.cotTrace = traceLines.join('\n');
  progress.rawResponse = JSON.stringify({
    mode: 'momentum_sniper',
    aiCommander: false,
    trigger: resolvedTrigger,
    entriesThisCycle,
  });

  if (entriesThisCycle > 0) {
    return `动量狙击（0-Token）成交 ${entriesThisCycle} 笔（热力 ${((rollingHeatUsd / Math.max(1, account.equity)) * 100).toFixed(1)}%/${maxHeatPct}%）`;
  }
  return `整点巡检完毕（0-Token · 持仓 ${freshLocals.length}，热力 ${openHeatPct.toFixed(1)}%/${maxHeatPct}%）`;
}
