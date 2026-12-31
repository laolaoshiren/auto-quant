/**
 * 动量狙击（`momentum_sniper` · v2.0）独立执行周期与 30s 三段式止盈锁盈守卫
 * (`packages/server/src/trader/sniperCycle.ts`)
 *
 * 与 `portfolioQuantCycle.ts` / `aiNativeCycle.ts` 保持同等隔离与记账安全纪律：
 *   - 绝不直接调用 `broker.placeOrder`、`positionStore.close`、`tradeStore.insert` 或裸 `fetch`；
 *   - 所有开仓、TP1 45% 减仓落袋、BE+/Shelf2 保护单收紧 100% 委托 `AutoTrader` 统一落库与入账口；
 *   - 默认 0 Token 纯算法全自动狙击（两段式 Top-60 A+ 雷达 + 6 点微观盘口过滤 + 确定性结构止损/仓位审计），
 *     可选开启 AI 指挥官终审（仅对全部过关的极少数 A+ 信号做 1 次轻量放行/否决）；
 *   - 30 秒实时守卫接入共享 1s WS 标记价高低水位，严守 V2 铁律：
 *     绝不在 TP1 落袋前提前挪保本 → 触达 TP1 立刻 45% 减仓落袋并将 SL 收紧至 BE+（+0.15%）→
 *     触达 Shelf2（TP1 与 TP2 中点）立刻将 SL 锁死至 TP1 → 剩余 55% 奔跑至 TP2（+3.18R）。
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
  computeSniperPositionActiveHeatUsd,
  evaluateSniperAiGate,
  evaluateSniperMicrostructure,
  radarThresholdsFromProfile,
  readSniperState,
  reconcileSniperCooldownFromTrades,
  roundToStep,
  scanSniperRadarShared,
  writeSniperState,
  type PersistedSniperPositionPlan,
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
 * 30 秒动量狙击三段式推进守卫（严格遵守 V2 `TP1-First + Shelf2` 铁律）：
 *   1. `INITIAL` 阶段严禁提前挪保本；一旦触达 `tp1Price`，立刻减仓 45% 落袋现金并同步把止损抬升至 `BE+`（+0.15%），释放热力为 $0；
 *   2. `TP1_BANKED_BE` 阶段一旦触达 `shelf2Trigger`（TP1 与 TP2 中点），立刻把硬止损锁死在 `TP1` 价位；
 *   3. 任意已平仓的标的自动从持久化计划表移除，保持状态干净。
 */
export async function applySniperPositionGuardForTrader(
  ctx: SniperGuardContext,
  nowMs = Date.now(),
): Promise<number> {
  const openLocals = positionStore.open(ctx.traderId);
  const state = readSniperState(ctx.traderId);
  const openSet = new Set(openLocals.map((p) => normalizeSymbol(p.symbol)));

  let dirty = false;
  for (const sym of Object.keys(state.positions)) {
    if (!openSet.has(normalizeSymbol(sym))) {
      delete state.positions[sym];
      dirty = true;
    }
  }

  if (openLocals.length === 0) {
    if (dirty) {
      state.updatedAtMs = nowMs;
      writeSniperState(ctx.traderId, state);
    }
    return 0;
  }

  let actions = 0;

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
          (local.quantity - plan.tp1Qty) >= minQty;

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
          // 极小本金无法拆分两张合法单时，直接在 TP1 价位将整仓止损抬升至 BE+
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
        // 立刻写回，避免后续异常丢状态；且本轮若已经冲过 Shelf2，可顺延 30s 后检查避免同帧连改两次止损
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
 * 1. 对账连亏冷却状态 + 先跑一次三段式 TP1/Shelf2 推进，释放已转 BE+ 仓位的热力；
 * 2. 扫描全市场 Top-60 两段式 4H=1H=15m A+ 雷达（进程共享 150s 缓存）；
 * 3. 对前 3 枚高分候选执行 6 点微观盘口门禁 + 确定性结构止损/仓位审计 + 可选 AI 终审；
 * 4. 全部通过即通过 `AutoTrader.executeOpen` 原子开仓并绑定三段式持仓计划。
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
  const aiConfirmEnabled = isSniperAiConfirmEnabled(config);
  const exchangeKey = resolveExchangeKey(ctx);

  progress.systemPrompt = `${MOMENTUM_SNIPER_BRAND_NAME} ${MOMENTUM_SNIPER_ENGINE_VERSION}（${profile.label}${aiConfirmEnabled ? ' + AI 终审' : ' · 0 Token 纯算法'}）`;
  progress.userPrompt = `周期 #${cycleNumber} · 权益 ${account.equity.toFixed(2)} U · 档位 ${profile.shortLabel}`;

  // 1. 先执行三段式 TP1/Shelf2 推进，确保最新阶段与热力释放立刻生效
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
        replaceProtection: ctx.replaceProtection,
      },
      nowMs,
    ),
  );

  // 2. 重载最新持仓、账本冷却状态与组合热力
  const freshLocals = positionStore.open(traderId);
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

  // 清理已平仓计划并累计 TP2 全胜统计
  const openSymbolSet = new Set(freshLocals.map((p) => normalizeSymbol(p.symbol)));
  for (const sym of Object.keys(sniperState.positions)) {
    if (!openSymbolSet.has(normalizeSymbol(sym))) {
      const closed = recentTrades.find(
        (t) => normalizeSymbol(t.symbol) === sym && t.closeReason === 'take_profit',
      );
      if (closed) sniperState.stats.tp2GrandSlamCount += 1;
      delete sniperState.positions[sym];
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

  const activeRiskPositions = Math.max(0, freshLocals.length - freeRolledCount);
  const remainingSlots = Math.max(0, maxPositions - activeRiskPositions);
  const hardPosLimitReached = freshLocals.length >= maxPositions + 1;
  const remainingHeatUsd = Math.max(0, maxHeatUsd - openHeatUsd);
  const canOpenNew =
    !breaker.blocked &&
    !ctx.positionModeBlocked &&
    remainingSlots > 0 &&
    !hardPosLimitReached &&
    remainingHeatUsd >= account.equity * 0.01 &&
    entriesLastHour < config.throttle.maxEntriesPerHour;

  // 4. 运行共享全市场 Top-60 两段式 A+ 雷达
  cycleState.phase = 'market';
  const excludeSymbols = new Set<string>(openSymbolSet);
  for (const pending of positionStore.pending(traderId)) {
    excludeSymbols.add(normalizeSymbol(pending.symbol));
  }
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
    `[动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION}] ${profile.label} | ${riskModeLabel} | 连亏 ${sniperState.consecutiveLosses} | 在途持仓 ${freshLocals.length}（免费奔跑 ${freeRolledCount}）| 热力 ${openHeatPct.toFixed(1)}% / ${maxHeatPct.toFixed(1)}%`,
    `[全市场雷达] 扫描 ${scan.universeCount} 币 → Stage1(1H) ${scan.stage1Count} 币 → Stage2(4H=1H=15m) 命中 ${scan.hits.length} 币${scan.fromCache ? '（共享缓存）' : ''}`,
  ];
  if (scan.btcContext) {
    traceLines.push(
      `[BTC节拍] ${scan.btcContext.price.toFixed(1)} | 15m ${scan.btcContext.chg15mPct >= 0 ? '+' : ''}${scan.btcContext.chg15mPct.toFixed(2)}% | 1H ${scan.btcContext.chg1hPct >= 0 ? '+' : ''}${scan.btcContext.chg1hPct.toFixed(2)}% | 警报=${scan.btcContext.tapeAlert}`,
    );
  }

  const candidateViews: SniperRadarCandidateView[] = [];
  const eligibleHits = scan.hits.filter((h) => !ctx.isInCooldown(h.symbol));
  progress.candidateSymbols = eligibleHits.slice(0, 8).map((h) => h.symbol);

  if (eligibleHits.length === 0) {
    sniperState.lastRadarCandidates = [];
    sniperState.updatedAtMs = nowMs;
    writeSniperState(traderId, sniperState);
    progress.cotTrace = traceLines.join('\n') + '\n[结论] 当前无符合 V2 三周期 A+ 标准的标的，宁缺毋滥继续等待。';
    progress.rawResponse = JSON.stringify({
      mode: 'momentum_sniper',
      hits: 0,
      cooldown: sniperState.cooldownActive,
      openHeatPct: Number(openHeatPct.toFixed(2)),
    });
    return `雷达静默（0 A+ 信号，热力 ${openHeatPct.toFixed(1)}%/${maxHeatPct}%）`;
  }

  // 5. 逐个核验前 4 枚高分雷达命中（6 点微观盘口 + 确定性仓位审计 + 可选 AI 终审）
  let entriesThisCycle = 0;
  let rollingHeatUsd = openHeatUsd;
  let rollingNotionalUsd = openNotionalUsd;
  let rollingMarginUsd = openMarginUsd;
  let rollingAvailUsd = account.availableBalance;
  let rollingActiveSlots = activeRiskPositions;
  let rollingLongRisk = activeLongRiskCount;
  let rollingShortRisk = activeShortRiskCount;
  const maxSameDirActive = 2;
  const maxEntriesThisCycle = Math.max(1, config.throttle.maxEntriesPerCycle || 2);

  for (const hit of eligibleHits.slice(0, 6)) {
    if (ctx.isStopping?.()) break;

    const sameDirFull =
      (hit.side === 'long' && rollingLongRisk >= maxSameDirActive) ||
      (hit.side === 'short' && rollingShortRisk >= maxSameDirActive);

    const slotAvailable =
      canOpenNew &&
      !sameDirFull &&
      entriesThisCycle < maxEntriesThisCycle &&
      rollingActiveSlots < maxPositions &&
      rollingHeatUsd < maxHeatUsd - account.equity * 0.01;

    // 即使槽位已满，也记录前排雷达候选供驾驶舱展示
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

    // 5a. 6 点微观盘口与 BTC 节拍门禁
    const micro = await evaluateSniperMicrostructure({
      market: ctx.market,
      hit,
      btcContext: scan.btcContext,
    });
    if (!micro.approved) {
      sniperState.stats.microRejects += 1;
      const reason = micro.rejectReasons.join('；');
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
        detail: reason,
        suggestedSl: null,
        suggestedTp1: null,
        suggestedTp2: null,
        netRrTaker: null,
      });
      continue;
    }

    // 5b. 确定性结构止损/仓位/强平比/净盈亏比审计（与 solo_tools.mjs 逐项对齐）
    const symInfo = ctx.registry.get(hit.symbol);
    const entryPrice =
      hit.side === 'long'
        ? (micro.bestAsk ?? hit.lastPrice)
        : (micro.bestBid ?? hit.lastPrice);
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
      const reason = audit.fails.join('；');
      traceLines.push(`[风控审计拦截] ${hit.symbol} ${hit.side.toUpperCase()}：${reason}`);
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
        detail: reason,
        suggestedSl: audit.sl,
        suggestedTp1: audit.tp1,
        suggestedTp2: audit.tp2,
        netRrTaker: audit.netRrTaker,
      });
      continue;
    }

    // 5c. 可选 AI 指挥官终审（默认关闭 = 0 Token）
    let aiNote = '';
    if (aiConfirmEnabled) {
      cycleState.phase = 'model';
      const aiRes = await evaluateSniperAiGate({
        model: ctx.model,
        hit,
        micro,
        audit,
        btcContext: scan.btcContext,
        timeoutSeconds: config.sniperAiConfirm?.timeoutSeconds ?? 20,
        fallbackOnError: config.sniperAiConfirm?.fallbackOnError ?? 'approve',
        signal,
      });
      progress.aiLatencyMs += aiRes.latencyMs;
      if (aiRes.promptTokens !== null) {
        progress.promptTokens = (progress.promptTokens ?? 0) + aiRes.promptTokens;
      }
      if (aiRes.completionTokens !== null) {
        progress.completionTokens = (progress.completionTokens ?? 0) + aiRes.completionTokens;
      }
      if (!aiRes.approved) {
        sniperState.stats.aiRejects += 1;
        traceLines.push(`[AI终审否决] ${hit.symbol} ${hit.side.toUpperCase()}：${aiRes.reason}`);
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
          detail: aiRes.reason,
          suggestedSl: audit.sl,
          suggestedTp1: audit.tp1,
          suggestedTp2: audit.tp2,
          netRrTaker: audit.netRrTaker,
        });
        continue;
      }
      aiNote = ` | AI终审放行：${aiRes.reason}`;
    }

    // 5d. 通过全部 3 道门禁 → 执行开仓（通过 AutoTrader 统一写锁与落库/保护单路径）
    cycleState.phase = 'execute';
    const decision: Decision = {
      symbol: hit.symbol,
      action: hit.side === 'long' ? 'open_long' : 'open_short',
      leverage: audit.leverage,
      positionSizeUsd: audit.notionalUsd,
      stopLoss: audit.sl,
      takeProfit: audit.tp2,
      confidence: Math.min(99, Math.max(75, Math.round(micro.adjustedScore))),
      riskUsd: audit.worstRiskUsd,
      reasoning:
        `动量狙击 V2 A+ (${hit.dir} 分=${micro.adjustedScore}, eff1H=${hit.eff1h}, ATR=${hit.atr1hPct}%, ` +
        `dSL=${audit.dSlPct}%, LiqRatio=${audit.liqToSlRatio}x, NetRR=${audit.netRrTaker}:1, ` +
        `TP1=${audit.tp1}[45%→BE+] / Shelf2=${audit.shelf2Trigger}[→TP1] / TP2=${audit.tp2})${aiNote}`,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: Math.min(100, Math.round(micro.adjustedScore)),
      setupScoreBasis: `${hit.dir} eff1=${hit.eff1h} eff15=${hit.eff15m} ATR=${hit.atr1hPct}%`,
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

      // 按实际成交均价与数量绑定三段式计划（消除模拟/吃单微小价差偏移）
      const openedRow = positionStore.getOpenBySymbol(traderId, hit.symbol);
      const actualEntry = openedRow?.entry_price ?? audit.entry;
      const actualQty = openedRow?.quantity ?? audit.qty;
      const tick = symInfo?.tickSize ?? actualEntry * 1e-4;
      const step = symInfo?.stepSize ?? 0.001;
      const beBuf = profile.bePlusBufferPct / 100;
      const actualBePlus = roundToStep(
        hit.side === 'long' ? actualEntry * (1 + beBuf) : actualEntry * (1 - beBuf),
        tick,
        hit.side === 'long' ? 'ceil' : 'floor',
      );
      const actualTp1Qty =
        audit.tp1Qty > 0 ? Math.min(actualQty, roundToStep(actualQty * profile.tp1Weight, step, 'floor')) : 0;

      const plan: PersistedSniperPositionPlan = {
        symbol: hit.symbol,
        side: hit.side,
        stage: 'INITIAL',
        entryPrice: actualEntry,
        initialQty: actualQty,
        tp1Qty: actualTp1Qty,
        leverage: openedRow?.leverage ?? audit.leverage,
        initialSl: openedRow?.stop_loss ?? audit.sl,
        bePlusSl: actualBePlus,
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

      traceLines.push(
        `[狙击开仓] ${hit.symbol} ${hit.side.toUpperCase()} @ ${actualEntry} | ${plan.leverage}x逐仓 数量=${actualQty} | SL=${plan.initialSl} TP1=${plan.tp1Price}(45%→BE+${plan.bePlusSl}) Shelf2=${plan.shelf2Trigger} TP2=${plan.tp2Price} | NetRR=${audit.netRrTaker}:1`,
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
        detail: `已开仓 @ ${actualEntry}（${plan.leverage}x 逐仓，NetRR ${audit.netRrTaker}:1）`,
        suggestedSl: plan.initialSl,
        suggestedTp1: plan.tp1Price,
        suggestedTp2: plan.tp2Price,
        netRrTaker: audit.netRrTaker,
      });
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
        detail: outcome.detail,
        suggestedSl: audit.sl,
        suggestedTp1: audit.tp1,
        suggestedTp2: audit.tp2,
        netRrTaker: audit.netRrTaker,
      });
    }
  }

  sniperState.lastRadarCandidates = candidateViews.slice(0, 10);
  sniperState.updatedAtMs = nowMs;
  writeSniperState(traderId, sniperState);

  progress.cotTrace = traceLines.join('\n');
  progress.rawResponse = JSON.stringify({
    mode: 'momentum_sniper',
    profile: profileId,
    riskMode: sniperState.cooldownActive ? 'COOLDOWN_TURBO' : 'NORMAL_TURBO',
    hits: scan.hits.length,
    entriesThisCycle,
    openHeatPct: Number(((rollingHeatUsd / Math.max(1, account.equity)) * 100).toFixed(2)),
  });

  if (entriesThisCycle > 0) {
    return `动量狙击成交 ${entriesThisCycle} 笔 A+ 信号（热力 ${((rollingHeatUsd / Math.max(1, account.equity)) * 100).toFixed(1)}%/${maxHeatPct}%）`;
  }
  return `雷达命中 ${scan.hits.length} 币，经微观/风控筛选后本轮静默等待（热力 ${openHeatPct.toFixed(1)}%/${maxHeatPct}%）`;
}
