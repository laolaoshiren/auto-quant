/**
 * 动量狙击（`momentum_sniper` · v2.0）独立执行周期与 30s 三段式止盈/限价单守卫
 * (`packages/server/src/trader/sniperCycle.ts`)
 *
 * 1:1 复刻实盘验证的 Solo Commander V2 完整架构，同时保持与 `auto-quant` 记账/风控/限流完全同源：
 *   - 绝不直接调用 `broker.placeOrder`、`positionStore.close`、`tradeStore.insert` 或裸 `fetch`；
 *   - 所有市价开仓、回踩平台限价挂单、撤单、TP1 45% 减仓落袋、BE+/Shelf2 保护单收紧 100% 委托 `AutoTrader` 统一落库与入账口；
 *   - **默认模式（Solo Commander V2 AI 指挥官操盘 · `sniperAiConfirm.enabled === true`）**：
 *     平时 3m 全市场 Top-60 雷达 0-Token 静默扫描；仅在扫出流动性达标的 A+ 三周期共振标的时才唤醒绑定 AI 模型，
 *     喂入完整 `1D/4H/1H/15m/1m` K 线、Swing Pivots、Top-5/20/50 盘口墙、BTC 四周期节拍、衍生品 OI/主动买卖比、
 *     当前在途热力与上轮 WAIT 观察备忘，由 AI 亲自裁决 `ENTER_NOW / ENTER_LIMIT / WAIT / REJECT` 并指定结构止损位 SL，
 *     再由确定性 `solo_tools` 硬审计锁死风险与强平距，开仓后 100% 交由 30s 机械 TP1→BE+→Shelf2 托管；
 *   - **可选 0-Token 纯算法对照模式（`sniperAiConfirm.enabled === false`）**：
 *     跳过 LLM，全部由 6 点微观盘口规则 + 确定性结构止损审计全自动执行。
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
  auditSniperTicket,
  buildSniperCommanderBriefing,
  computeSniperPositionActiveHeatUsd,
  evaluateSniperCommander,
  evaluateSniperMicrostructure,
  fetchSniperBtcFullTape,
  radarThresholdsFromProfile,
  readSniperState,
  reconcileSniperCooldownFromTrades,
  roundToStep,
  scanSniperRadarShared,
  writeSniperState,
  type PersistedSniperPendingPlan,
  type PersistedSniperPositionPlan,
  type SniperBtcFullTape,
} from '../sniper/index.js';
import {
  exchanges,
  positions as positionStore,
  trades as tradeStore,
} from '../store/repositories.js';
import type { BrokerPort } from './brokerPort.js';
import type { CycleFailurePhase } from './cycleFailures.js';
import type { DecisionModel } from './traderHelpers.js';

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
  promptTokens?: number | null;
  completionTokens?: number | null;
  cachedTokens?: number | null;
  reasoningTokens?: number | null;
  error: string | null;
}

export interface SniperGuardContext {
  traderId: number;
  isDryRun: boolean;
  isBinanceExchange: boolean;
  broker: BrokerPort;
  registry: SymbolRegistry;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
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
  replaceProtection(input: {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    stop: number | null;
    target: number | null;
    traderId: number;
  }): Promise<{ stopPlaced: boolean; targetPlaced: boolean; failures: string[] }>;
  isStopping?: () => boolean;
}

const SNIPER_WATCH_NOTE_TTL_MS = 45 * 60_000;
const SNIPER_LIMIT_MAX_WAIT_MINUTES = 120;

function resolveExchangeKey(ctx: MomentumSniperCycleContext): string {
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
 * 30 秒动量狙击三段式推进 + 回踩限价单守卫（严格遵守 V2 `TP1-First + Shelf2` 与 `resting_api_bracket.mjs` 铁律）：
 *   1. 若回踩限价单（`pendingPlans`）刚在交易所成交转正为实仓，立刻将计划升格至 `positions` 接管三段式守护；
 *   2. 对尚未成交的回踩限价单执行 `resting_api_bracket.mjs` 自动撤单门禁：
 *      - 成交前已先触达 TP1（踏空）→ 自动撤单释放热力；
 *      - 成交前已跌破/涨破初始 SL（结构失效）→ 自动撤单释放热力；
 *      - 超过等待时限（默认 120m）→ 自动撤单释放槽位；
 *   3. `INITIAL` 阶段严禁提前挪保本；触达 `tp1Price` 立刻减仓 45% 落袋并抬升止损至 `BE+`（+0.15%），热力归零；
 *   4. `TP1_BANKED_BE` 阶段触达 `shelf2Trigger`（TP1 与 TP2 中点）立刻将硬止损锁死在 `TP1` 价位。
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

  // 0a. 刚由限价挂单成交转正为持仓的标的，立刻把 pendingPlan 升格为 active position plan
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
      dirty = true;
      ctx.emit(
        'info',
        `[动量狙击 · 限价成交] ${sym} 回踩限价单已按 ${local.entry_price} 成交，三段式 TP1(${pPlan.tp1Price})→BE+→Shelf2(${pPlan.shelf2Trigger})→TP2(${pPlan.tp2Price}) 守护已接管。`,
      );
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

      const tp1Missed = isLong
        ? extremes.high >= pPlan.tp1Price
        : extremes.low <= pPlan.tp1Price;
      const slInvalid = isLong
        ? extremes.low <= pPlan.initialSl
        : extremes.high >= pPlan.initialSl;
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
          dirty = true;
          actions += 1;
          ctx.emit('info', `[动量狙击 · 限价门禁撤单] ${sym}：${cancelReason}`);
        }
      }
    }
  }

  if (openLocals.length === 0) {
    if (dirty) {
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

    // 阶段 1：INITIAL → 触达 TP1 才减仓 45% 落袋并抬升止损至 BE+（绝不提前挪保本）
    if (plan.stage === 'INITIAL') {
      const hitTp1 = isLong ? favorableHigh >= plan.tp1Price : favorableHigh <= plan.tp1Price;
      if (hitTp1) {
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
            state.stats.tp1BankedCount += 1;
            actions += 1;
            ctx.emit(
              'info',
              `[动量狙击 · TP1落袋] ${sym} 触达 TP1=${plan.tp1Price}，已减仓 ${plan.tp1Qty} 落袋现金并把止损抬至 BE+=${plan.bePlusSl}（剩余奔跑 TP2=${plan.tp2Price}，组合热力归零）。`,
            );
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
              state.stats.tp1BankedCount += 1;
              actions += 1;
              ctx.emit(
                'info',
                `[动量狙击 · TP1转BE+] ${sym} 触达 TP1=${plan.tp1Price}，已将止损抬升至 BE+=${plan.bePlusSl}（小仓全量奔跑 TP2=${plan.tp2Price}）。`,
              );
            }
          } else {
            plan.stage = 'TP1_BANKED_BE';
            plan.tp1FilledAtMs = nowMs;
          }
        }
        state.updatedAtMs = nowMs;
        writeSniperState(ctx.traderId, state);
        continue;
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
            ctx.emit(
              'info',
              `[动量狙击 · Shelf2锁盈] ${sym} 突破中继位 ${plan.shelf2Trigger}，硬止损已锁定至 TP1=${plan.tp1Price}（全速冲刺 TP2=${plan.tp2Price}）。`,
            );
          }
        } else {
          plan.stage = 'SHELF2_LOCKED_TP1';
          plan.shelf2TrailedAtMs = nowMs;
        }
        state.updatedAtMs = nowMs;
        writeSniperState(ctx.traderId, state);
      }
    }
  }

  if (dirty) {
    state.updatedAtMs = nowMs;
    writeSniperState(ctx.traderId, state);
  }
  return actions;
}

/**
 * 动量狙击（`momentum_sniper` · v2.0）主循环（默认每 3 分钟一次）：
 * 1. 先跑三段式 TP1/Shelf2 推进与回踩限价单转正/撤单守卫，确保最新热力与槽位准确；
 * 2. 0-Token 扫描全市场 Top-60 两段式 4H=1H=15m A+ 雷达（进程共享 150s 缓存）；
 * 3. 若命中 A+ 标的：
 *    - **AI 指挥官模式（默认）**：过滤纸薄垃圾币后拉取完整 1D–1m K 线 + 盘口墙 + BTC 节拍，
 *      唤醒绑定模型裁决 `ENTER_NOW / ENTER_LIMIT / WAIT / REJECT` 并指定结构 SL，再过 `solo_tools` 硬审计执行；
 *    - **0-Token 纯算法对照模式**：全自动 6 点微观门禁 + 确定性结构止损审计 + 市价开仓。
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
    signal?: AbortSignal;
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
    signal,
  } = args;

  const traderId = ctx.trader.id;
  const nowMs = Date.now();
  const profileId = inferMomentumSniperProfile(config);
  const profile = momentumSniperProfileFor(profileId);
  const aiCommanderEnabled = isSniperAiConfirmEnabled(config);
  const exchangeKey = resolveExchangeKey(ctx);

  progress.systemPrompt = `${MOMENTUM_SNIPER_BRAND_NAME} ${MOMENTUM_SNIPER_ENGINE_VERSION}（${profile.label}${aiCommanderEnabled ? ` · AI 指挥官${ctx.modelLabel ? `(${ctx.modelLabel})` : ''}` : ' · 0 Token 纯算法对照'}）`;
  progress.userPrompt = `周期 #${cycleNumber} · 权益 ${account.equity.toFixed(2)} U · 档位 ${profile.shortLabel}`;

  // 1. 先执行三段式 TP1/Shelf2 推进与回踩限价单守卫，确保最新阶段与热力释放立刻生效
  await ctx.withExchangeWriteLock(() =>
    applySniperPositionGuardForTrader(
      {
        traderId,
        isDryRun: ctx.isDryRun,
        isBinanceExchange: ctx.isBinanceExchange,
        broker: ctx.broker,
        registry: ctx.registry,
        emit: ctx.emit,
        executeReduce: ctx.executeReduce,
        executeCancelPending: ctx.executeCancelPending,
        replaceProtection: ctx.replaceProtection,
      },
      nowMs,
    ),
  );

  // 2. 重载最新持仓、待成交限价单、账本冷却状态与组合热力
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

  // 清理已过期观察备忘（> 45m）与已平仓计划
  for (const [sym, note] of Object.entries(sniperState.watchNotes)) {
    if (!note || nowMs - note.atMs > SNIPER_WATCH_NOTE_TTL_MS) {
      delete sniperState.watchNotes[sym];
    }
  }
  const openSymbolSet = new Set(freshLocals.map((p) => normalizeSymbol(p.symbol)));
  const pendingSymbolSet = new Set(freshPendings.map((p) => normalizeSymbol(p.symbol)));
  for (const sym of Object.keys(sniperState.positions)) {
    if (!openSymbolSet.has(normalizeSymbol(sym))) {
      const closed = recentTrades.find(
        (t) => normalizeSymbol(t.symbol) === sym && t.closeReason === 'take_profit',
      );
      if (closed) sniperState.stats.tp2GrandSlamCount += 1;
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
  // 将在途待成交限价回踩挂单也计入热力与槽位预算，防重复超额开仓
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
  const riskModeLabel = sniperState.cooldownActive
    ? `冷却降档(${profile.cooldownRiskPct}%风险)`
    : `标准狙击(${profile.targetRiskPct}%风险)`;

  // 3. 熔断与槽位检查
  const breaker = checkCircuitBreakers(config, account.equity, {
    highWaterEquity: highWater,
    dailyRealizedPnl,
  });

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

  // 4. 运行共享全市场 Top-60 两段式 A+ 雷达（0 Token）
  cycleState.phase = 'market';
  const excludeSymbols = new Set<string>([...openSymbolSet, ...pendingSymbolSet]);
  for (const row of localPositions) {
    excludeSymbols.add(normalizeSymbol(row.symbol));
  }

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
    sniperState.lastBtcContext = {
      price: scan.btcContext.price,
      chg15mPct: scan.btcContext.chg15mPct,
      chg1hPct: scan.btcContext.chg1hPct,
      bias1h: scan.btcContext.bias1h,
      bias15m: scan.btcContext.bias15m,
      tapeAlert: scan.btcContext.tapeAlert,
    };
  }

  const traceLines: string[] = [
    `[动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION}] ${profile.label} | ${aiCommanderEnabled ? 'Solo Commander V2 AI 操盘' : '0 Token 纯算法对照'} | ${riskModeLabel} | 连亏 ${sniperState.consecutiveLosses} | 持仓 ${freshLocals.length}（免费奔跑 ${freeRolledCount}）+ 挂单 ${freshPendings.length} | 热力 ${openHeatPct.toFixed(1)}% / ${maxHeatPct.toFixed(1)}%`,
    `[全市场雷达 0-Token] 扫描 ${scan.universeCount} 币 → Stage1(1H) ${scan.stage1Count} 币 → Stage2(4H=1H=15m) 命中 ${scan.hits.length} 币${scan.fromCache ? '（共享缓存）' : ''}`,
  ];
  if (scan.btcContext) {
    traceLines.push(
      `[BTC节拍] ${scan.btcContext.price.toFixed(1)} | 4H=${scan.btcContext.bias4h} 1H=${scan.btcContext.bias1h}(${scan.btcContext.chg1hPct >= 0 ? '+' : ''}${scan.btcContext.chg1hPct.toFixed(2)}%) 15m=${scan.btcContext.bias15m}(${scan.btcContext.chg15mPct >= 0 ? '+' : ''}${scan.btcContext.chg15mPct.toFixed(2)}%) | 警报=${scan.btcContext.tapeAlert}`,
    );
  }

  const candidateViews: SniperRadarCandidateView[] = [];
  const eligibleHits = scan.hits.filter((h) => !ctx.isInCooldown(h.symbol));
  progress.candidateSymbols = eligibleHits.slice(0, 8).map((h) => h.symbol);

  if (eligibleHits.length === 0) {
    sniperState.lastRadarCandidates = [];
    sniperState.updatedAtMs = nowMs;
    writeSniperState(traderId, sniperState);
    progress.cotTrace =
      traceLines.join('\n') +
      '\n[结论] 当前全市场无符合 V2 三周期 A+ 标准的标的，0 Token 静默等待下一轮扫描。';
    progress.rawResponse = JSON.stringify({
      mode: 'momentum_sniper',
      aiCommander: aiCommanderEnabled,
      hits: 0,
      cooldown: sniperState.cooldownActive,
      openHeatPct: Number(openHeatPct.toFixed(2)),
    });
    return `雷达静默（0 A+ 信号 · 0 Token，热力 ${openHeatPct.toFixed(1)}%/${maxHeatPct}%）`;
  }

  // 5. 逐个核验前排 A+ 雷达命中
  let entriesThisCycle = 0;
  let limitsThisCycle = 0;
  let aiCallsThisCycle = 0;
  let rollingHeatUsd = openHeatUsd;
  let rollingNotionalUsd = openNotionalUsd;
  let rollingMarginUsd = openMarginUsd;
  let rollingAvailUsd = account.availableBalance;
  let rollingActiveSlots = activeRiskPositions;
  let rollingLongRisk = activeLongRiskCount;
  let rollingShortRisk = activeShortRiskCount;
  const maxSameDirActive = 2;
  const maxEntriesThisCycle = Math.max(1, config.throttle.maxEntriesPerCycle || 2);
  const maxAiCallsPerCycle = 3;

  let btcFullTape: SniperBtcFullTape | null = null;
  const aiBriefingLogs: string[] = [];
  const aiRawLogs: string[] = [];
  let aiSystemPromptCaptured: string | null = null;

  for (const hit of eligibleHits.slice(0, 6)) {
    if (ctx.isStopping?.()) break;

    const sameDirFull =
      (hit.side === 'long' && rollingLongRisk >= maxSameDirActive) ||
      (hit.side === 'short' && rollingShortRisk >= maxSameDirActive);

    const slotAvailable =
      canOpenNew &&
      !sameDirFull &&
      entriesThisCycle + limitsThisCycle < maxEntriesThisCycle &&
      rollingActiveSlots < maxPositions &&
      rollingHeatUsd < maxHeatUsd - account.equity * 0.01;

    if (!slotAvailable) {
      candidateViews.push({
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
        top20DepthUsd: null,
        top20Imb: null,
        spreadBps: null,
        status: 'slot_full',
        aiAction: null,
        entryType: null,
        detail: breaker.blocked
          ? '风控熔断生效'
          : sameDirFull
            ? `同向风险仓已满（≤${maxSameDirActive} 仓防同向共振回撤）`
            : '仓位/热力槽位已满',
        suggestedSl: null,
        suggestedTp1: null,
        suggestedTp2: null,
        netRrTaker: null,
      });
      continue;
    }

    // 5a. 拉取 L2 Top-50 深度并计算 6 点微观特征
    const micro = await evaluateSniperMicrostructure({
      market: ctx.market,
      hit,
      btcContext: scan.btcContext,
    });

    // AI 指挥官模式下仅用「纸薄盘口/极端点差」物理硬地板 0-Token 过滤垃圾币；纯算法模式执行全部 6 点硬门禁
    const preBlocked = aiCommanderEnabled ? !micro.liquiditySafe : !micro.approved;
    if (preBlocked) {
      sniperState.stats.microRejects += 1;
      const reason = (aiCommanderEnabled ? micro.liquidityRejectReasons : micro.rejectReasons).join('；');
      traceLines.push(`[微观拦截] ${hit.symbol} ${hit.side.toUpperCase()} (分 ${hit.score})：${reason}`);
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
    const marketRefPrice =
      hit.side === 'long'
        ? (micro.bestAsk ?? hit.lastPrice)
        : (micro.bestBid ?? hit.lastPrice);
    const symSpec = {
      symbol: hit.symbol,
      tickSize: symInfo?.tickSize ?? marketRefPrice * 1e-4,
      stepSize: symInfo?.stepSize ?? 0.001,
      minQty: symInfo?.minQty ?? 0.001,
      minNotional: symInfo?.minNotional ?? 5,
      maxLeverage: ctx.exchangeMaxLeverageOf(hit.symbol),
    };

    // 5b. 构造确定性 solo_tools 参考底单
    const refAudit = auditSniperTicket({
      symbol: hit.symbol,
      side: hit.side,
      entryPrice: marketRefPrice,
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
      spec: symSpec,
    });

    let finalAudit = refAudit;
    let useLimitEntry = false;
    let commanderAction: 'ENTER_NOW' | 'ENTER_LIMIT' | 'WAIT' | 'REJECT' | null = null;
    let commanderConfidence = Math.min(99, Math.max(75, Math.round(micro.adjustedScore)));
    let commanderThesis = '';

    // 5c. 完整 Solo Commander V2 AI 指挥官深度看盘与裁决（默认开启；每轮最多研判 3 枚）
    if (aiCommanderEnabled) {
      if (aiCallsThisCycle >= maxAiCallsPerCycle) {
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
          status: 'radar_only',
          aiAction: null,
          entryType: null,
          detail: '本轮 AI 指挥官已研判前 3 枚高分候选，顺延观察',
          suggestedSl: refAudit.sl,
          suggestedTp1: refAudit.tp1,
          suggestedTp2: refAudit.tp2,
          netRrTaker: refAudit.netRrTaker,
        });
        continue;
      }

      if (!btcFullTape) {
        btcFullTape = await fetchSniperBtcFullTape(ctx.market, scan.btcContext);
      }

      const briefing = await buildSniperCommanderBriefing({
        market: ctx.market,
        hit,
        micro,
        depth: micro.depth,
        refAudit,
        btcTape: btcFullTape,
        profile,
        account: {
          equity: account.equity,
          availableBalance: rollingAvailUsd,
          cooldownActive: sniperState.cooldownActive,
          consecutiveLosses: sniperState.consecutiveLosses,
          openHeatUsd: rollingHeatUsd,
          maxHeatPct,
          activeRiskSlots: rollingActiveSlots,
          maxPositions,
          freeRolledCount,
          openPositions: Object.values(sniperState.positions),
          pendingPlans: Object.values(sniperState.pendingPlans),
        },
        previousWatchNote: sniperState.watchNotes[hit.symbol] ?? null,
        nowMs,
      });

      cycleState.phase = 'model';
      aiCallsThisCycle += 1;
      const aiRes = await evaluateSniperCommander({
        model: ctx.model,
        briefing,
        timeoutSeconds: config.sniperAiConfirm?.timeoutSeconds ?? 45,
        fallbackOnError: config.sniperAiConfirm?.fallbackOnError ?? 'reject',
        signal,
      });

      aiSystemPromptCaptured = aiRes.systemPrompt;
      aiBriefingLogs.push(briefing.promptText);
      aiRawLogs.push(`[${hit.symbol}] ${aiRes.rawResponse || aiRes.thesis}`);

      progress.aiLatencyMs += aiRes.latencyMs;
      if (aiRes.promptTokens !== null) {
        progress.promptTokens = (progress.promptTokens ?? 0) + aiRes.promptTokens;
      }
      if (aiRes.completionTokens !== null) {
        progress.completionTokens = (progress.completionTokens ?? 0) + aiRes.completionTokens;
      }
      if (aiRes.cachedTokens !== null) {
        progress.cachedTokens = (progress.cachedTokens ?? 0) + aiRes.cachedTokens;
      }
      if (aiRes.reasoningTokens !== null) {
        progress.reasoningTokens = (progress.reasoningTokens ?? 0) + aiRes.reasoningTokens;
      }

      commanderAction = aiRes.action;
      commanderConfidence = aiRes.confidence;
      commanderThesis = aiRes.thesis;

      if (aiRes.thinking) {
        traceLines.push(`[AI 指挥官思考 · ${hit.symbol}]\n${aiRes.thinking.slice(0, 1200)}`);
      }

      if (aiRes.action === 'WAIT') {
        sniperState.stats.aiWaits += 1;
        sniperState.watchNotes[hit.symbol] = {
          symbol: hit.symbol,
          side: hit.side,
          note: aiRes.watchNote ?? aiRes.thesis,
          price: hit.lastPrice,
          atMs: nowMs,
        };
        traceLines.push(
          `[AI 观察等待] ${hit.symbol} ${hit.side.toUpperCase()}（置信 ${aiRes.confidence}%）：${aiRes.thesis}${aiRes.watchNote ? ` | 备忘：${aiRes.watchNote}` : ''}`,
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
          status: 'ai_wait',
          aiAction: 'WAIT',
          entryType: null,
          detail: aiRes.watchNote ?? aiRes.thesis,
          suggestedSl: aiRes.stopLoss ?? refAudit.sl,
          suggestedTp1: refAudit.tp1,
          suggestedTp2: refAudit.tp2,
          netRrTaker: refAudit.netRrTaker,
        });
        continue;
      }

      if (aiRes.action === 'REJECT') {
        sniperState.stats.aiRejects += 1;
        delete sniperState.watchNotes[hit.symbol];
        traceLines.push(
          `[AI 指挥官否决] ${hit.symbol} ${hit.side.toUpperCase()}（置信 ${aiRes.confidence}%）：${aiRes.thesis}`,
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
          status: 'ai_rejected',
          aiAction: 'REJECT',
          entryType: null,
          detail: aiRes.thesis,
          suggestedSl: aiRes.stopLoss ?? refAudit.sl,
          suggestedTp1: refAudit.tp1,
          suggestedTp2: refAudit.tp2,
          netRrTaker: refAudit.netRrTaker,
        });
        continue;
      }

      // AI 决定 ENTER_NOW 或 ENTER_LIMIT → 用 AI 亲自指定的 entryPrice / stopLoss / leverage 重新过确定性 solo_tools 硬审计
      delete sniperState.watchNotes[hit.symbol];
      let chosenEntry = marketRefPrice;
      if (aiRes.action === 'ENTER_LIMIT' && aiRes.entryPrice !== null) {
        const isLong = hit.side === 'long';
        const isStrictlyPassive = isLong
          ? aiRes.entryPrice < marketRefPrice * 0.9997
          : aiRes.entryPrice > marketRefPrice * 1.0003;
        const limitDistPct = Math.abs(aiRes.entryPrice - marketRefPrice) / marketRefPrice;
        if (isStrictlyPassive && limitDistPct <= 0.03) {
          useLimitEntry = true;
          chosenEntry = roundToStep(aiRes.entryPrice, symSpec.tickSize, isLong ? 'floor' : 'ceil');
        } else if (!isStrictlyPassive && limitDistPct <= 0.005) {
          // AI 限价贴近现价或略穿盘口：按 ENTER_NOW 吃单避免错过行情
          useLimitEntry = false;
          chosenEntry = marketRefPrice;
        } else {
          sniperState.stats.auditRejects += 1;
          const badLimitMsg = `AI 指定限价 ${aiRes.entryPrice} 相对现价 ${marketRefPrice} 偏离异常（${(limitDistPct * 100).toFixed(2)}%），拦截挂单`;
          traceLines.push(`[风控审计拦截] ${hit.symbol}：${badLimitMsg}`);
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
            aiAction: aiRes.action,
            entryType: 'limit',
            detail: badLimitMsg,
            suggestedSl: aiRes.stopLoss ?? refAudit.sl,
            suggestedTp1: refAudit.tp1,
            suggestedTp2: refAudit.tp2,
            netRrTaker: refAudit.netRrTaker,
          });
          continue;
        }
      }

      finalAudit = auditSniperTicket({
        symbol: hit.symbol,
        side: hit.side,
        entryPrice: chosenEntry,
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
        spec: symSpec,
        overrideSl: aiRes.stopLoss,
        overrideLeverage: aiRes.leverage,
        overrideTp1R: aiRes.tp1R,
        overrideTp2R: aiRes.tp2R,
        overrideMinSlPct: 1.5, // 对齐 Playbook V2 §3.3：AI 精选结构止损硬地板 1.50%
      });
    }

    if (!finalAudit.approved) {
      sniperState.stats.auditRejects += 1;
      const reason = finalAudit.fails.join('；');
      traceLines.push(
        `[风控审计拦截] ${hit.symbol} ${hit.side.toUpperCase()}（${aiCommanderEnabled ? 'AI 提案未过 solo_tools 审计' : '纯算法底单'}）：${reason}`,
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
        status: 'audit_rejected',
        aiAction: commanderAction,
        entryType: useLimitEntry ? 'limit' : 'market',
        detail: reason,
        suggestedSl: finalAudit.sl,
        suggestedTp1: finalAudit.tp1,
        suggestedTp2: finalAudit.tp2,
        netRrTaker: finalAudit.netRrTaker,
      });
      continue;
    }

    // 5d. 通过全部门禁与 solo_tools 硬审计 → 委托 AutoTrader 统一写锁开仓（市价或回踩平台限价）
    cycleState.phase = 'execute';
    const decision: Decision = {
      symbol: hit.symbol,
      action: hit.side === 'long' ? 'open_long' : 'open_short',
      entryType: useLimitEntry ? 'limit' : 'market',
      limitPrice: useLimitEntry ? finalAudit.entry : null,
      leverage: finalAudit.leverage,
      positionSizeUsd: finalAudit.notionalUsd,
      quantity: finalAudit.qty,
      stopLoss: finalAudit.sl,
      takeProfit: finalAudit.tp2,
      confidence: commanderConfidence,
      riskUsd: finalAudit.worstRiskUsd,
      reasoning:
        `${aiCommanderEnabled ? `[AI指挥官 ${useLimitEntry ? '限价回踩' : '立刻狙击'}] ${commanderThesis} | ` : ''}` +
        `动量狙击 V2 A+ (${hit.dir} 分=${micro.adjustedScore}, eff1H=${hit.eff1h}, ATR=${hit.atr1hPct}%, ` +
        `dSL=${finalAudit.dSlPct}%, LiqRatio=${finalAudit.liqToSlRatio}x, NetRR=${finalAudit.netRrTaker}:1, ` +
        `TP1=${finalAudit.tp1}[45%→BE+] / Shelf2=${finalAudit.shelf2Trigger}[→TP1] / TP2=${finalAudit.tp2})`,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: Math.min(100, Math.round(micro.adjustedScore)),
      setupScoreBasis: `${hit.dir} eff1=${hit.eff1h} eff15=${hit.eff15m} ATR=${hit.atr1hPct}%`,
      adjustments: [],
    };
    progress.decisions.push(decision);

    const snap = buildMinimalSnapshot({
      symbol: hit.symbol,
      price: marketRefPrice,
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
      rollingHeatUsd += finalAudit.worstRiskUsd;
      rollingNotionalUsd += finalAudit.notionalUsd;
      rollingMarginUsd += finalAudit.initialMarginUsd;
      rollingAvailUsd = Math.max(0, rollingAvailUsd - finalAudit.initialMarginUsd);
      rollingActiveSlots += 1;
      if (hit.side === 'long') rollingLongRisk += 1;
      else rollingShortRisk += 1;

      const openedRow = positionStore.getOpenBySymbol(traderId, hit.symbol);
      const pendingRow = !openedRow
        ? positionStore.pending(traderId).find((p) => normalizeSymbol(p.symbol) === hit.symbol)
        : undefined;

      if (openedRow) {
        entriesThisCycle += 1;
        sniperState.stats.entriesPlaced += 1;
        const actualEntry = openedRow.entry_price;
        const actualQty = openedRow.quantity;
        const tick = symSpec.tickSize;
        const step = symSpec.stepSize;
        const beBuf = profile.bePlusBufferPct / 100;
        const actualBePlus = roundToStep(
          hit.side === 'long' ? actualEntry * (1 + beBuf) : actualEntry * (1 - beBuf),
          tick,
          hit.side === 'long' ? 'ceil' : 'floor',
        );
        const actualTp1Qty =
          finalAudit.tp1Qty > 0
            ? Math.min(actualQty, roundToStep(actualQty * profile.tp1Weight, step, 'floor'))
            : 0;

        const plan: PersistedSniperPositionPlan = {
          symbol: hit.symbol,
          side: hit.side,
          stage: 'INITIAL',
          entryPrice: actualEntry,
          initialQty: actualQty,
          tp1Qty: actualTp1Qty,
          leverage: openedRow.leverage,
          initialSl: openedRow.stop_loss ?? finalAudit.sl,
          bePlusSl: actualBePlus,
          tp1Price: finalAudit.tp1,
          shelf2Trigger: finalAudit.shelf2Trigger,
          tp2Price: openedRow.take_profit ?? finalAudit.tp2,
          initialRiskUsd: finalAudit.worstRiskUsd,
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

        traceLines.push(
          `[狙击开仓] ${hit.symbol} ${hit.side.toUpperCase()} @ ${actualEntry} | ${plan.leverage}x逐仓 数量=${actualQty} | SL=${plan.initialSl} TP1=${plan.tp1Price}(45%→BE+${plan.bePlusSl}) Shelf2=${plan.shelf2Trigger} TP2=${plan.tp2Price} | NetRR=${finalAudit.netRrTaker}:1`,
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
          aiAction: commanderAction,
          entryType: 'market',
          detail: `已开仓 @ ${actualEntry}（${plan.leverage}x 逐仓，NetRR ${finalAudit.netRrTaker}:1）`,
          suggestedSl: plan.initialSl,
          suggestedTp1: plan.tp1Price,
          suggestedTp2: plan.tp2Price,
          netRrTaker: finalAudit.netRrTaker,
        });
      } else if (pendingRow || useLimitEntry) {
        limitsThisCycle += 1;
        sniperState.stats.limitEntriesPlaced += 1;
        const pendPlan: PersistedSniperPendingPlan = {
          symbol: hit.symbol,
          side: hit.side,
          limitPrice: pendingRow?.entry_price ?? finalAudit.entry,
          qty: pendingRow?.quantity ?? finalAudit.qty,
          tp1Qty: finalAudit.tp1Qty,
          leverage: pendingRow?.leverage ?? finalAudit.leverage,
          initialSl: finalAudit.sl,
          bePlusSl: finalAudit.bePlusSl,
          tp1Price: finalAudit.tp1,
          shelf2Trigger: finalAudit.shelf2Trigger,
          tp2Price: finalAudit.tp2,
          initialRiskUsd: finalAudit.worstRiskUsd,
          radarScore: micro.adjustedScore,
          atr1hPct: hit.atr1hPct,
          basisPct: hit.basisPct,
          top20Imb: micro.top20Imb,
          thesis: commanderThesis || '回踩突破平台被动限价接货',
          placedAtMs: nowMs,
          maxWaitMinutes: SNIPER_LIMIT_MAX_WAIT_MINUTES,
        };
        sniperState.pendingPlans[hit.symbol] = pendPlan;

        traceLines.push(
          `[限价挂单] ${hit.symbol} ${hit.side.toUpperCase()} 挂单 @ ${pendPlan.limitPrice} | ${pendPlan.leverage}x逐仓 数量=${pendPlan.qty} | SL=${pendPlan.initialSl} TP1=${pendPlan.tp1Price} TP2=${pendPlan.tp2Price}（30s 自动监控成交与踏空撤单）`,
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
          status: 'limit_placed',
          aiAction: commanderAction,
          entryType: 'limit',
          detail: `回踩限价挂单 @ ${pendPlan.limitPrice}（SL ${pendPlan.initialSl} / TP1 ${pendPlan.tp1Price}）`,
          suggestedSl: pendPlan.initialSl,
          suggestedTp1: pendPlan.tp1Price,
          suggestedTp2: pendPlan.tp2Price,
          netRrTaker: finalAudit.netRrTaker,
        });
      }
    } else {
      traceLines.push(`[开仓未成] ${hit.symbol} ${hit.side.toUpperCase()}：${outcome.detail}`);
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
        aiAction: commanderAction,
        entryType: useLimitEntry ? 'limit' : 'market',
        detail: outcome.detail,
        suggestedSl: finalAudit.sl,
        suggestedTp1: finalAudit.tp1,
        suggestedTp2: finalAudit.tp2,
        netRrTaker: finalAudit.netRrTaker,
      });
    }
  }

  sniperState.lastRadarCandidates = candidateViews.slice(0, 10);
  sniperState.updatedAtMs = nowMs;
  writeSniperState(traderId, sniperState);

  if (aiSystemPromptCaptured) {
    progress.systemPrompt = aiSystemPromptCaptured;
  }
  if (aiBriefingLogs.length > 0) {
    progress.userPrompt = aiBriefingLogs.join('\n\n========================================\n\n');
  }
  progress.cotTrace = traceLines.join('\n');
  progress.rawResponse =
    aiRawLogs.length > 0
      ? aiRawLogs.join('\n---\n')
      : JSON.stringify({
          mode: 'momentum_sniper',
          aiCommander: aiCommanderEnabled,
          profile: profileId,
          riskMode: sniperState.cooldownActive ? 'COOLDOWN_TURBO' : 'NORMAL_TURBO',
          hits: scan.hits.length,
          entriesThisCycle,
          limitsThisCycle,
          openHeatPct: Number(((rollingHeatUsd / Math.max(1, account.equity)) * 100).toFixed(2)),
        });

  const finalHeatPct = ((rollingHeatUsd / Math.max(1, account.equity)) * 100).toFixed(1);
  if (entriesThisCycle > 0 || limitsThisCycle > 0) {
    const parts: string[] = [];
    if (entriesThisCycle > 0) parts.push(`成交 ${entriesThisCycle} 笔`);
    if (limitsThisCycle > 0) parts.push(`挂回踩限价单 ${limitsThisCycle} 笔`);
    return `动量狙击${parts.join(' + ')}（热力 ${finalHeatPct}%/${maxHeatPct}%）`;
  }
  return `雷达命中 ${scan.hits.length} 币，经${aiCommanderEnabled ? ' AI 指挥官研判' : '微观/风控筛选'}后本轮等待（热力 ${openHeatPct.toFixed(1)}%/${maxHeatPct}%）`;
}
