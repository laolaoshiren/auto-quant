/**
 * AI 原生（实验）模式（`ai_native`）单周期执行编排与辅助模块（`packages/server/src/trader/aiNativeCycle.ts`）。
 *
 * 与 `ai_managed` / `quant` / `strategy` 主链路完全隔离：
 * - 零 `broker.placeOrder` / 零 `positionStore.close` / 零 raw SQL：所有真实下单与平仓入账均委托 `AutoTrader` 既有方法；
 * - 组装 15 个确定性工具箱依赖（全市场 ~522 USDT 永续快照、按需 K 线、20 档盘口深度、衍生品资金流、0ms 情报中枢、战绩归因）；
 * - 将 `discoveredSymbols` 与决策标的注册进本轮快照表，让 `RiskEngine` 仅以 `env.aiNativeGuard`（非 `managedGuard`）审单；
 * - 持久化 `ai_trajectories`（自动 2,000 条有界裁剪）与 `ai_skipped_outcomes`（最多 3 条）；
 * - 提供 `ai_native` 模拟盘薄盘滑点估算（§8.4，仅 `dryRun && mode === 'ai_native'`）、持仓 `playbook` 跨重启记忆与低频 10 笔 / 72h 统计反思触发。
 */

import {
  AI_NATIVE_SAFETY_BOUNDS,
  isAdjustAction,
  isCancelPendingAction,
  isCloseAction,
  isMajorSymbol,
  isOpenAction,
  isResizeAction,
  isSkipAction,
  normalizeAiNativePlaybook,
  normalizeSymbol,
  type AiNativePlaybookTag,
  type AiTrajectoryRiskVerdict,
  type CloseReason,
  type Decision,
  type DecisionAction,
  type ExecutionLogEntry,
  type MarketSnapshot,
  type PositionView,
  type StrategyConfig,
  type Timeframe,
  type Trader,
  type TraderStatus,
} from '@aq/shared';

import type { AccountState } from '../binance/account.js';
import type { ExchangePosition } from '../binance/broker.js';
import {
  estimateBookSlippage,
  type OrderBookDepthSnapshot,
} from '../binance/market.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { BinancePremiumIndex } from '../binance/types.js';
import { eventBus } from '../events.js';
import { createLogger } from '../logger.js';
import type { ManagedChatModel } from '../managed/engine.js';
import { managedNotesStore } from '../managed/notes.js';
import { managedThesisStore } from '../managed/thesis.js';
import type { MarketPort } from '../market/port.js';
import { getSharedDerivativesFlow } from '../radar/derivativesFlow.js';
import { getSharedIntelHub } from '../radar/intelHub.js';
import {
  checkCircuitBreakers,
  computeDirectionalRiskSummary,
  type AiNativeRiskGuardContext,
  type DirectionalExposureItem,
  type RiskEngine,
} from '../risk/engine.js';
import { tradeCounterfactualsStore } from '../services/tradeQuality.js';
import { agentMemory } from '../store/agentStore.js';
import {
  MAX_TRAJECTORIES_PER_TRADER,
  aiPlaybookRules,
  aiSkippedOutcomes,
  aiTrajectories,
  createTrajectoryRegimeLookup,
  earliestRegimeSinceIso,
} from '../store/aiNativeStore.js';
import {
  aiModels,
  exchanges,
  positions as positionStore,
  resolveExplicitDefaultAiModel,
  settings,
  tradeEvents,
  trades as tradeStore,
} from '../store/repositories.js';
import { averageRoundTripCostPercent } from '../strategy/costs.js';
import type { MarketScanRow } from '../ainative/calculators.js';
import {
  applyAiNativePendingThesisUpdate,
  runAiNativeCycle,
  type AiNativeEngineDeps,
} from '../ainative/engine.js';
import {
  AI_NATIVE_SYSTEM_PROMPT,
  type AiNativePendingEntryView,
} from '../ainative/prompt.js';
import {
  runPlaybookReflection,
  shouldRunPlaybookReflection,
} from '../ainative/reflection.js';
import {
  defaultQueryTrackRecord,
  type AiNativeScheduledCheck,
} from '../ainative/tools.js';
import type { BrokerPort } from './brokerPort.js';
import type { CycleFailurePhase } from './cycleFailures.js';
import {
  isHedgeModeError,
  type CycleProgress,
  type DecisionModel,
  type PositionRow,
} from './traderHelpers.js';

const log = createLogger('trader:agent');

/** 模拟盘薄盘市价单滑点硬上限（bps = 1.50%），防止异常脏盘口把模拟成交价拉偏失真。 */
const MAX_PAPER_SLIPPAGE_BPS = 150;
/** 当 20 档盘口深度不足以吃满模拟名义金额时的保守附加滑点下限（bps = 0.25%）。 */
const PARTIAL_DEPTH_MIN_SLIPPAGE_BPS = 25;

/** 进行中的周期性统计反思去重表（按 traderId 防并发重入）。 */
const reflectionInFlight = new Set<number>();

type MarketWithOptionalDepth = MarketPort & {
  orderBookDepth?: (symbol: string, limit?: number) => Promise<OrderBookDepthSnapshot | null>;
};

/* -------------------------------------------------------------------------- */
/*  Open Position Playbook Persistence (`settings` KV, zero schema change)     */
/* -------------------------------------------------------------------------- */

function posPlaybookSettingsKey(traderId: number): string {
  return `ai_native_pos_playbooks:${traderId}`;
}

function readPlaybookMap(traderId: number): Record<string, AiNativePlaybookTag> {
  try {
    const raw = settings.get(posPlaybookSettingsKey(traderId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, AiNativePlaybookTag> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const sym = normalizeSymbol(k);
      const tag = typeof v === 'string' ? normalizeAiNativePlaybook(v) : null;
      if (sym && tag) out[sym] = tag;
    }
    return out;
  } catch {
    return {};
  }
}

function writePlaybookMap(traderId: number, map: Record<string, AiNativePlaybookTag>): void {
  try {
    settings.set(posPlaybookSettingsKey(traderId), JSON.stringify(map));
  } catch {
    /* 持久化失败不阻断交易 */
  }
}

/** 读取某 `ai_native` 机器人当前持仓/挂单记录的策略剧本标签（跨重启保留）。 */
export function readAiNativePositionPlaybook(
  traderId: number,
  symbol: string,
): AiNativePlaybookTag | null {
  const norm = normalizeSymbol(symbol);
  if (!norm) return null;
  const map = readPlaybookMap(traderId);
  return map[norm] ?? null;
}

/** 记录某 `ai_native` 机器人开仓/加仓/限价挂单对应的策略剧本标签。 */
export function rememberAiNativePositionPlaybook(
  traderId: number,
  symbol: string,
  playbook: string | null | undefined,
): void {
  const norm = normalizeSymbol(symbol);
  const tag = normalizeAiNativePlaybook(playbook);
  if (!norm || !tag) return;
  const map = readPlaybookMap(traderId);
  if (map[norm] === tag) return;
  map[norm] = tag;
  writePlaybookMap(traderId, map);
}

/** 全平或撤单作废后清理该标的缓存的策略剧本标签。 */
export function clearAiNativePositionPlaybook(traderId: number, symbol: string): void {
  const norm = normalizeSymbol(symbol);
  if (!norm) return;
  const map = readPlaybookMap(traderId);
  if (!(norm in map)) return;
  delete map[norm];
  writePlaybookMap(traderId, map);
}

/* -------------------------------------------------------------------------- */
/*  Paper Trading Thin-Book Slippage Realism (§8.4)                            */
/* -------------------------------------------------------------------------- */

/**
 * 仅用于 `ai_native` 模拟盘（`dryRun`）市价单的 L2 盘口滑点估算（Fail-Open）：
 * - 买入（`BUY`）向不利高价偏移，卖出（`SELL`）向不利低价偏移；
 * - 复用 `BinanceMarketData.orderBookDepth(symbol, 20)` 的 15 秒内存缓存；
 * - 深度不可用、异常或为 `null` 时原样返回 `basePrice`（0 bps）。
 */
export async function applyAiNativePaperSlippage(input: {
  market: MarketPort;
  symbol: string;
  side: 'BUY' | 'SELL';
  basePrice: number;
  notionalUsd: number;
}): Promise<{ fillPrice: number; slippageBps: number; thinBookLevel?: string }> {
  const { basePrice, notionalUsd, side } = input;
  if (!Number.isFinite(basePrice) || basePrice <= 0 || !Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    return { fillPrice: basePrice, slippageBps: 0 };
  }
  const depthFn = (input.market as MarketWithOptionalDepth).orderBookDepth;
  if (typeof depthFn !== 'function') {
    return { fillPrice: basePrice, slippageBps: 0 };
  }
  try {
    const book = await depthFn.call(input.market, input.symbol, 20);
    if (!book) return { fillPrice: basePrice, slippageBps: 0 };
    const est = estimateBookSlippage(book, side === 'BUY' ? 'long' : 'short', notionalUsd);
    let bps = Number.isFinite(est.slippageBps) && est.slippageBps > 0 ? est.slippageBps : 0;
    if (!est.fullyFilled) {
      bps = Math.max(bps, PARTIAL_DEPTH_MIN_SLIPPAGE_BPS);
    }
    bps = Math.min(MAX_PAPER_SLIPPAGE_BPS, Math.max(0, bps));
    if (bps <= 0) {
      return { fillPrice: basePrice, slippageBps: 0, thinBookLevel: est.thinBookLevel };
    }
    const factor = side === 'BUY' ? 1 + bps / 10_000 : Math.max(0.5, 1 - bps / 10_000);
    return {
      fillPrice: Number((basePrice * factor).toPrecision(12)),
      slippageBps: Math.round(bps * 100) / 100,
      thinBookLevel: est.thinBookLevel,
    };
  } catch {
    return { fillPrice: basePrice, slippageBps: 0 };
  }
}

/* -------------------------------------------------------------------------- */
/*  Periodic 10-Trade / 72h Statistical Playbook Reflection                    */
/* -------------------------------------------------------------------------- */

function reflectionSettingsKey(traderId: number): string {
  return `ai_native_last_reflection:${traderId}`;
}

interface StoredReflectionCursor {
  atMs: number;
  closedCount: number;
}

function readReflectionCursor(traderId: number): StoredReflectionCursor | null {
  try {
    const raw = settings.get(reflectionSettingsKey(traderId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredReflectionCursor>;
    if (typeof parsed.atMs === 'number' && Number.isFinite(parsed.atMs)) {
      return {
        atMs: parsed.atMs,
        closedCount:
          typeof parsed.closedCount === 'number' && Number.isFinite(parsed.closedCount)
            ? Math.max(0, Math.trunc(parsed.closedCount))
            : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeReflectionCursor(traderId: number, cursor: StoredReflectionCursor): void {
  try {
    settings.set(reflectionSettingsKey(traderId), JSON.stringify(cursor));
  } catch {
    /* ignore */
  }
}

function toManagedChatModel(model: DecisionModel): ManagedChatModel | null {
  if (typeof model.chat !== 'function') return null;
  const chatFn = model.chat.bind(model);
  return {
    chat: (messages, options) => chatFn(messages, options),
  };
}

/**
 * 每次 `ai_native` 平仓入账后异步检查是否达到 10 笔新平仓或 72 小时统计反思门槛；
 * 满足条件时 fire-and-forget 调用 `runPlaybookReflection`，所有异常均被捕获记录，绝不阻塞交易或产生未处理拒绝。
 */
export function maybeTriggerAiNativePlaybookReflection(input: {
  traderId: number;
  traderName: string;
  model: DecisionModel;
  emit: (level: 'info' | 'warn' | 'error', message: string) => void;
  nowMs?: number;
}): void {
  const { traderId, traderName, model, emit } = input;
  if (reflectionInFlight.has(traderId)) return;
  const chatModel = toManagedChatModel(model);
  if (!chatModel) return;

  try {
    const nowMs = input.nowMs ?? Date.now();
    const recentClosed = tradeStore.list(traderId, 200);
    if (recentClosed.length === 0) return;

    const cursor = readReflectionCursor(traderId);
    const sinceIso = cursor ? new Date(cursor.atMs).toISOString() : null;
    const closedTradesSinceLast = sinceIso
      ? recentClosed.filter((t) => t.closedAt > sinceIso).length
      : recentClosed.length;
    const earliestMs = Date.parse(recentClosed[recentClosed.length - 1]!.closedAt);
    const anchorMs = cursor ? cursor.atMs : (Number.isFinite(earliestMs) ? earliestMs : nowMs);
    const hoursSinceLast = Math.max(0, (nowMs - anchorMs) / 3_600_000);

    if (!shouldRunPlaybookReflection({ closedTradesSinceLast, hoursSinceLast })) {
      return;
    }

    const totalClosedCount = (cursor?.closedCount ?? 0) + closedTradesSinceLast;
    reflectionInFlight.add(traderId);
    writeReflectionCursor(traderId, { atMs: nowMs, closedCount: totalClosedCount });

    const sampleTrades = recentClosed.slice(0, 100);
    const cfs = tradeCounterfactualsStore.listByTrader(traderId, undefined, 200);
    const skipped = aiSkippedOutcomes.list(traderId, { limit: 100 });
    const regimeSinceIso = earliestRegimeSinceIso([
      ...sampleTrades.map((t) => t.openedAt),
      ...skipped.map((s) => s.createdAt),
    ]);
    const regimeLookup = createTrajectoryRegimeLookup(
      aiTrajectories.listRegimeIndex(traderId, {
        limit: MAX_TRAJECTORIES_PER_TRADER,
        ...(regimeSinceIso ? { sinceIso: regimeSinceIso } : {}),
      }),
    );
    const activeRules = aiPlaybookRules.listActive(traderId);
    const verifiedLessons = agentMemory
      .recent(traderId, 20)
      .filter((m) => m.verifiedByCf)
      .slice(0, 10)
      .map((m) => m.lesson);

    void runPlaybookReflection(
      { model: chatModel },
      {
        traderId,
        trades: sampleTrades.map((t) => ({
          id: t.id,
          symbol: t.symbol,
          side: t.side,
          pnl: t.pnl,
          fee: t.fee,
          netPnl: t.netPnl,
          playbook: t.playbook ?? null,
          regime: regimeLookup.atTimestamp(t.openedAt),
        })),
        counterfactuals: cfs.map((c) => ({
          tradeId: c.tradeId,
          verdict: c.verdict,
          delta4hPct: c.delta4hPct,
          delta12hPct: c.delta12hPct,
        })),
        skippedOutcomes: skipped.map((s) => ({
          intendedSide: s.intendedSide,
          playbook: s.playbook,
          regime: regimeLookup.forSkipped(s),
          verdict: s.verdict,
          delta4hPct: s.delta4hPct,
          delta12hPct: s.delta12hPct,
        })),
        activeRules,
        verifiedLessons,
      },
    )
      .then((res) => {
        if (res.ok) {
          emit(
            'info',
            `[AI原生·统计反思] 累计新平仓 ${closedTradesSinceLast} 笔（${hoursSinceLast.toFixed(1)}h），` +
              `策略手册生效 ${res.applied.length} 项、拒绝 ${res.rejected.length} 项。${res.summary.slice(0, 160)}`,
          );
        } else {
          log.warn(`[${traderName}] ai_native 周期统计反思未成功：${res.error ?? res.summary}`);
        }
      })
      .catch((err) => {
        log.warn(
          `[${traderName}] ai_native 周期统计反思异常（已忽略）：${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        reflectionInFlight.delete(traderId);
      });
  } catch (err) {
    log.warn(
      `[${traderName}] ai_native 周期统计反思触发检查异常（已忽略）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/*  Universe & Synthetic Snapshot Builders                                     */
/* -------------------------------------------------------------------------- */

/** `settings` 键：标记 `ai_native` 机器人未显式挑选模型、默认跟随「AI 模型」中星标的全局默认模型。 */
export function aiNativeUsePresetModelKey(traderId: number): string {
  return `ai_native_use_preset_model:${traderId}`;
}

export function isAiNativeUsingPresetModel(traderId: number): boolean {
  try {
    return settings.get(aiNativeUsePresetModelKey(traderId)) === '1';
  } catch {
    return false;
  }
}

export function setAiNativeUsingPresetModel(traderId: number, usePreset: boolean): void {
  try {
    settings.set(aiNativeUsePresetModelKey(traderId), usePreset ? '1' : '0');
  } catch {
    /* ignore */
  }
}

/**
 * `settings` 键：标记 `ai_managed` 机器人显式选用了「AI 模型」列表里的指定模型（缺省跟随全局默认 ⭐ 模型）。
 *
 * 采用「缺省 = 跟随全局默认、显式 `'1'` = 独立绑定」的反相存储，确保既有 `ai_managed` 机器人
 * 零迁移、不被历史占位 `ai_model_id` 污染。
 */
export function aiManagedUseCustomModelKey(traderId: number): string {
  return `ai_managed_use_custom_model:${traderId}`;
}

export function isAiManagedUsingPresetModel(traderId: number): boolean {
  try {
    return settings.get(aiManagedUseCustomModelKey(traderId)) !== '1';
  } catch {
    return true;
  }
}

export function setAiManagedUsingPresetModel(traderId: number, usePreset: boolean): void {
  try {
    settings.set(aiManagedUseCustomModelKey(traderId), usePreset ? '0' : '1');
  } catch {
    /* ignore */
  }
}

export function aiNativeLiveAckKey(traderId: number): string {
  return `ai_native_live_ack:${traderId}`;
}

export function hasAiNativeLiveAck(traderId: number): boolean {
  try {
    return settings.get(aiNativeLiveAckKey(traderId)) === '1';
  } catch {
    return false;
  }
}

export function setAiNativeLiveAck(traderId: number, acked: boolean): void {
  try {
    settings.set(aiNativeLiveAckKey(traderId), acked ? '1' : '0');
  } catch {
    /* ignore */
  }
}

/**
 * 统一实盘确认硬门禁校验（供 HTTP 路由、`TraderManager.startTrader`、`startTraderAsync`、
 * `prepareAndStartTraderAsync`、Telegram 启动与重启自动恢复共用，杜绝任何旁路绕过）。
 * 返回 `null` 表示放行；返回中文错误文案表示必须阻断。
 */
export function checkAiNativeLiveAckError(
  trader: Pick<Trader, 'id' | 'mode' | 'exchangeAccountId'>,
  dryRun: boolean,
): string | null {
  if (trader.mode !== 'ai_native' || dryRun || trader.exchangeAccountId === null) {
    return null;
  }
  const boundAccount = exchanges.get(trader.exchangeAccountId);
  if (boundAccount && !boundAccount.testnet && !hasAiNativeLiveAck(trader.id)) {
    return '「AI 原生（实验）」模式尚未完成实盘风险确认，禁止启动真实资金交易。请在控制台编辑或启动时显式确认（experimentalLiveAck: true）。';
  }
  return null;
}

function resolveAiNativeModelId(trader: Trader): string {
  if (isAiNativeUsingPresetModel(trader.id)) {
    try {
      const explicit = resolveExplicitDefaultAiModel();
      if (explicit?.model?.trim()) return explicit.model.trim();
    } catch {
      /* ignore */
    }
    return '';
  }
  if (typeof trader.aiModelId === 'number' && trader.aiModelId > 0) {
    try {
      const row = aiModels.get(trader.aiModelId);
      if (row?.model && row.model.trim().length > 0) {
        return row.model.trim();
      }
    } catch {
      /* ignore */
    }
  }
  try {
    const explicit = resolveExplicitDefaultAiModel();
    if (explicit?.model?.trim()) return explicit.model.trim();
  } catch {
    /* ignore */
  }
  return '';
}

function buildMinimalMarketSnapshot(input: {
  symbol: string;
  price: number;
  row?: MarketScanRow;
  premium?: BinancePremiumIndex | null;
}): MarketSnapshot {
  const { symbol, price, row, premium } = input;
  const markPrice = premium ? Number(premium.markPrice) || price : price;
  const indexPrice = premium ? Number(premium.indexPrice) || price : price;
  const fundingRate = premium
    ? (Number.isFinite(Number(premium.lastFundingRate)) ? Number(premium.lastFundingRate) : null)
    : (row?.fundingRate ?? null);
  const nextFundingTime = premium && Number.isFinite(premium.nextFundingTime) ? premium.nextFundingTime : null;

  return {
    symbol,
    sources: ['ai_native_universe'],
    price,
    quoteVolume24h: row?.quoteVolume24h ?? 0,
    priceChangePercent24h: row?.changePercent24h ?? 0,
    high24h: row?.high24h && row.high24h > 0 ? row.high24h : price,
    low24h: row?.low24h && row.low24h > 0 ? row.low24h : price,
    primary: {
      timeframe: '15m',
      klines: [],
      closes: [price],
      volumes: [0],
      ema: {},
      rsi: {},
      atr: {},
      macd: null,
    },
    isMajor: isMajorSymbol(symbol),
    timeframes: [],
    derivatives: {
      openInterest: null,
      openInterestUsd: row?.openInterestUsd ?? null,
      openInterestAvg: null,
      openInterestChangePercent: {},
      fundingRate,
      nextFundingTime,
      markPrice,
      indexPrice,
    },
    quant: null,
  };
}

function pendingExposureItemsOf(
  pendingRows: readonly PositionRow[],
): {
  symbols: Set<string>;
  marginBySymbol: Map<string, number>;
  exposures: DirectionalExposureItem[];
  briefViews: AiNativePendingEntryView[];
} {
  const symbols = new Set<string>();
  const marginBySymbol = new Map<string, number>();
  const exposures: DirectionalExposureItem[] = [];
  const briefViews: AiNativePendingEntryView[] = [];
  for (const row of pendingRows) {
    const norm = normalizeSymbol(row.symbol);
    symbols.add(norm);
    const margin =
      Number.isFinite(row.margin_used) && row.margin_used > 0
        ? row.margin_used
        : (row.entry_price * row.quantity) / Math.max(1, row.leverage);
    if (Number.isFinite(margin) && margin > 0) {
      marginBySymbol.set(norm, (marginBySymbol.get(norm) ?? 0) + margin);
    }
    const side = row.side === 'short' ? 'short' : 'long';
    if (row.entry_price > 0 && row.quantity > 0) {
      exposures.push({
        symbol: norm,
        side,
        entryPrice: row.entry_price,
        stopLoss: row.stop_loss,
        quantity: row.quantity,
      });
    }
    briefViews.push({
      symbol: norm,
      side,
      limitPrice: row.entry_price,
      notionalUsd: row.entry_price > 0 && row.quantity > 0 ? row.entry_price * row.quantity : null,
      leverage: row.leverage,
      stopLoss: row.stop_loss,
      takeProfit: row.take_profit,
      createdAt: row.opened_at,
    });
  }
  return { symbols, marginBySymbol, exposures, briefViews };
}

/* -------------------------------------------------------------------------- */
/*  Main `ai_native` Cycle Delegation                                          */
/* -------------------------------------------------------------------------- */

export interface AiNativeCycleContext {
  readonly trader: Trader;
  readonly isDryRun: boolean;
  readonly status: TraderStatus;
  readonly model: DecisionModel;
  readonly market: MarketPort;
  readonly broker: BrokerPort;
  readonly registry: SymbolRegistry;
  readonly risk: RiskEngine;
  readonly lastAtr15mBySymbol: ReadonlyMap<string, number>;
  readonly positionModeBlocked: string | null;
  setPositionModeBlocked(reason: string): void;
  readonly decisionRecordId: number | null;
  readonly triggerReason: string;
  readonly triggerDetail?: string | null;
  readonly forcedSymbols: ReadonlySet<string>;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  withExchangeWriteLock<T>(work: () => Promise<T>): Promise<T>;
  effectivePositions(symbol?: string): Promise<ExchangePosition[]>;
  toPositionView(row: PositionRow, snapshots: Map<string, MarketSnapshot>): PositionView;
  resolveCircuitBreakerHighWater(config: StrategyConfig, account: AccountState): Promise<number>;
  isInCooldown(symbol: string): boolean;
  exchangeMaxLeverageOf(symbol: string): number | null;
  settlePendingEntries(): Promise<void>;
  reconcilePositions(exchangePositions: ExchangePosition[]): Promise<void>;
  recordEquity(account: AccountState, livePositions: ExchangePosition[]): Promise<void>;
  executeCancelPending(decision: Decision): Promise<ExecutionLogEntry>;
  executeClose(decision: Decision, reason: CloseReason): Promise<ExecutionLogEntry>;
  executeAdjust(decision: Decision): Promise<ExecutionLogEntry>;
  executeAdd(decision: Decision): Promise<ExecutionLogEntry>;
  executeReduce(decision: Decision): Promise<ExecutionLogEntry>;
  executeOpen(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    availableBalance: number,
  ): Promise<ExecutionLogEntry>;
  armScheduledCheck(check: AiNativeScheduledCheck): void;
}

export async function runAiNativeCycleForTrader(
  ctx: AiNativeCycleContext,
  input: {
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
    livePositions,
    localPositions,
    entriesLastHour,
    progress,
    state,
    signal,
  } = input;
  const traderId = ctx.trader.id;

  const chatModel = toManagedChatModel(ctx.model);
  if (!chatModel) {
    const errMsg = 'AI 原生模式要求所选模型支持原生 Function Calling（chat 接口不可用）。';
    progress.error = errMsg;
    ctx.emit('error', errMsg);
    return errMsg;
  }

  /* --- 1. Fetch全市场 USDT 永续快照（单轮复用，零重复 REST 权重） --- */
  state.phase = 'market';
  let premiumBySymbol = new Map<string, BinancePremiumIndex>();
  let universeRows: MarketScanRow[] = [];
  const rowBySymbol = new Map<string, MarketScanRow>();

  const loadUniverseRows = async (): Promise<readonly MarketScanRow[]> => {
    if (universeRows.length > 0) return universeRows;
    const [tickers, premiums] = await Promise.all([
      ctx.market.ticker24h().catch(() => []),
      ctx.market.premiumIndex().catch(() => []),
    ]);
    premiumBySymbol = new Map<string, BinancePremiumIndex>();
    for (const p of premiums) {
      const sym = normalizeSymbol(p.symbol);
      if (sym) premiumBySymbol.set(sym, p);
    }
    const built: MarketScanRow[] = [];
    for (const t of tickers) {
      const sym = normalizeSymbol(t.symbol);
      if (!sym) continue;
      const price = Number(t.lastPrice);
      const quoteVolume24h = Number(t.quoteVolume);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quoteVolume24h)) continue;
      const info = typeof ctx.registry.get === 'function' ? ctx.registry.get(sym) : undefined;
      const prem = premiumBySymbol.get(sym);
      const fundingRate =
        prem && Number.isFinite(Number(prem.lastFundingRate)) ? Number(prem.lastFundingRate) : null;
      const high24h = Number(t.highPrice);
      const low24h = Number(t.lowPrice);
      const changePercent24h = Number(t.priceChangePercent);
      const row: MarketScanRow = {
        symbol: sym,
        price,
        quoteVolume24h,
        changePercent24h: Number.isFinite(changePercent24h) ? changePercent24h : 0,
        high24h: Number.isFinite(high24h) && high24h > 0 ? high24h : price,
        low24h: Number.isFinite(low24h) && low24h > 0 ? low24h : price,
        fundingRate,
        ...(info ? { status: info.status, quoteAsset: info.quoteAsset } : {}),
      };
      built.push(row);
      rowBySymbol.set(sym, row);
    }
    universeRows = built;
    return universeRows;
  };

  await loadUniverseRows();

  const snapshotBySymbol = new Map<string, MarketSnapshot>();
  const ensureSnapshot = async (rawSymbol: string): Promise<MarketSnapshot | undefined> => {
    const sym = normalizeSymbol(rawSymbol);
    if (!sym) return undefined;
    const cached = snapshotBySymbol.get(sym);
    if (cached && cached.price > 0) return cached;
    const row = rowBySymbol.get(sym);
    let prem: BinancePremiumIndex | null = premiumBySymbol.get(sym) ?? null;
    let price = row?.price ?? (prem ? Number(prem.markPrice) : 0);
    if (!(price > 0)) {
      const mark = await ctx.broker.getMarkPrice(sym).catch(() => 0);
      if (Number.isFinite(mark) && mark > 0) price = mark;
    }
    if (!prem && price > 0) {
      const fetchedPrem = await ctx.market.premiumIndex(sym).catch(() => []);
      if (fetchedPrem[0]) {
        prem = fetchedPrem[0];
        premiumBySymbol.set(sym, prem);
      }
    }
    if (!(price > 0)) return undefined;
    const snap = buildMinimalMarketSnapshot({ symbol: sym, price, row, premium: prem });
    snapshotBySymbol.set(sym, snap);
    return snap;
  };

  const pendingRows = positionStore.pending(traderId);
  const hotPool = new Set<string>(['BTCUSDT', 'ETHUSDT', ...ctx.forcedSymbols]);
  for (const p of localPositions) hotPool.add(normalizeSymbol(p.symbol));
  for (const p of pendingRows) hotPool.add(normalizeSymbol(p.symbol));
  await Promise.all(Array.from(hotPool).map((sym) => ensureSnapshot(sym)));

  const openPosViews = localPositions.map((row) => ctx.toPositionView(row, snapshotBySymbol));
  const pendingInfo = pendingExposureItemsOf(pendingRows);
  const initialRiskSummary = computeDirectionalRiskSummary(
    openPosViews,
    pendingInfo.exposures,
    account.equity,
    config.riskControl.fallbackStopLossPercent,
  );
  const existingRiskUsd = initialRiskSummary.longRiskUsd + initialRiskSummary.shortRiskUsd;

  const recentTradesForCost = tradeStore.list(traderId, 40);
  const observedRoundTripPct = averageRoundTripCostPercent(
    recentTradesForCost.map((t) => ({ entryPrice: t.entryPrice, quantity: t.quantity, fee: t.fee })),
  );
  const observedRoundTripRate =
    observedRoundTripPct !== null && Number.isFinite(observedRoundTripPct) && observedRoundTripPct > 0
      ? observedRoundTripPct / 100
      : null;
  const effectiveRoundTripRate =
    observedRoundTripRate ?? config.riskControl.fallbackRoundTripFeeRate;

  const activeTheses = new Map(
    managedThesisStore.listActive(traderId).map((t) => [normalizeSymbol(t.symbol), t]),
  );
  const activeNotes = managedNotesStore.listActive(traderId);
  const activePlaybookRules = aiPlaybookRules.listActive(traderId);
  const intelBrief = getSharedIntelHub().queryBrief({ scope: 'all', limit: 10 });

  const dailyLossPct =
    account.equity > 0 && dailyRealizedPnl < 0
      ? (Math.abs(dailyRealizedPnl) / account.equity) * 100
      : 0;
  const drawdownPct =
    highWater > 0 ? Math.max(0, ((highWater - account.equity) / highWater) * 100) : 0;
  const initialBreaker = checkCircuitBreakers(config, account.equity, {
    dailyRealizedPnl,
    highWaterEquity: highWater,
  });

  const maxLev = Math.min(
    AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
    Math.max(1, Math.min(config.riskControl.btcEthMaxLeverage, config.riskControl.altcoinMaxLeverage)),
  );
  const maxSingleRiskPct = Math.min(
    AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct,
    Math.max(0.1, config.riskControl.riskPerTradePercent),
  );
  const minVol24h = Math.max(
    AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd,
    config.coinSource.minQuoteVolume24h,
  );
  const modelId = resolveAiNativeModelId(ctx.trader);

  const discoveredHot = new Set<string>();
  const depthFn = (ctx.market as MarketWithOptionalDepth).orderBookDepth;
  const engineDeps: AiNativeEngineDeps = {
    model: chatModel,
    getUniverseRows: loadUniverseRows,
    getKlines: (symbol: string, timeframe: Timeframe, count: number) =>
      ctx.market.klines(normalizeSymbol(symbol), timeframe, count),
    getOrderBookDepth: async (symbol: string, limit = 20) => {
      if (typeof depthFn !== 'function') return null;
      return depthFn.call(ctx.market, normalizeSymbol(symbol), limit).catch(() => null);
    },
    getSymbolInfo: (symbol: string) =>
      typeof ctx.registry.get === 'function' ? (ctx.registry.get(normalizeSymbol(symbol)) ?? null) : null,
    getMarkPrice: async (symbol: string) => {
      const sym = normalizeSymbol(symbol);
      const prem = premiumBySymbol.get(sym);
      const pMark = prem ? Number(prem.markPrice) : 0;
      if (Number.isFinite(pMark) && pMark > 0) return pMark;
      const row = rowBySymbol.get(sym);
      if (row && row.price > 0) return row.price;
      const m = await ctx.broker.getMarkPrice(sym).catch(() => 0);
      return Number.isFinite(m) && m > 0 ? m : null;
    },
    getPremiumIndex: async (symbol: string) => {
      const sym = normalizeSymbol(symbol);
      const cached = premiumBySymbol.get(sym);
      if (cached) return cached;
      const rows = await ctx.market.premiumIndex(sym).catch(() => []);
      if (rows[0]) {
        premiumBySymbol.set(sym, rows[0]);
        return rows[0];
      }
      return null;
    },
    getDerivativesFlow: (symbol: string) =>
      getSharedDerivativesFlow()
        .getSymbolFlow(normalizeSymbol(symbol))
        .catch(() => null),
    getGlobalLongShortRatio: (symbol: string, period: '15m' | '1h' = '1h', limit = 12) =>
      ctx.market.longShortRatio(normalizeSymbol(symbol), period, limit).catch(() => []),
    getOpenInterestHist: (symbol: string, period: '15m' | '1h' = '1h', limit = 12) =>
      ctx.market.openInterestHist(normalizeSymbol(symbol), period, limit).catch(() => []),
    queryIntelBrief: (q) => getSharedIntelHub().queryBrief(q),
    queryTrackRecord: (tid, filter) => defaultQueryTrackRecord(tid, filter),
    notesStore: managedNotesStore,
    thesisStore: managedThesisStore,
    playbookStore: aiPlaybookRules,
    onSymbolDiscovered: (symbol: string) => {
      const norm = normalizeSymbol(symbol);
      if (norm) discoveredHot.add(norm);
    },
  };

  /* --- 2. Execute multi-round native Function Calling cycle --- */
  state.phase = 'model';
  const result = await runAiNativeCycle(engineDeps, {
    traderId,
    modelId,
    briefInput: {
      cycleNumber,
      triggerReason: ctx.triggerReason,
      triggerDetail: ctx.triggerDetail ?? null,
      account: {
        equityUsd: account.equity,
        availableMarginUsd: account.availableBalance,
        marginUsedUsd: account.marginUsed,
        openRiskUsd: existingRiskUsd,
        maxPositions: config.riskControl.maxPositions,
        maxLeverage: maxLev,
        maxSingleRiskPct,
        maxTotalRiskPct: AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct,
        circuitBreaker: {
          dailyLossPct,
          maxDailyLossPct: config.circuitBreaker.maxDailyLossPercent,
          drawdownPct,
          maxDrawdownPct: config.circuitBreaker.maxTotalDrawdownPercent,
          dailyHalted: initialBreaker.blocked && initialBreaker.kind === 'daily_loss',
          drawdownHalted: initialBreaker.blocked && initialBreaker.kind === 'total_drawdown',
        },
      },
      universeRows,
      openPositions: openPosViews,
      thesesBySymbol: activeTheses,
      atr15mBySymbol: ctx.lastAtr15mBySymbol,
      pendingEntries: pendingInfo.briefViews,
      notes: activeNotes,
      playbookRules: activePlaybookRules,
      intelBrief,
    },
    equityUsd: account.equity,
    availableMarginUsd: account.availableBalance,
    existingRiskUsd,
    openPositions: openPosViews,
    pendingSymbols: Array.from(pendingInfo.symbols),
    maxLeverage: maxLev,
    maxSingleRiskPct,
    maxTotalRiskPct: AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct,
    minStopLossFeeMultiple: config.riskControl.minStopLossFeeMultiple,
    minLiqToSlMultiple: AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple,
    takerFeeRate: effectiveRoundTripRate / 2,
    makerFeeRate: Math.max(0.0001, effectiveRoundTripRate * 0.2),
    signal,
    ...(ctx.model.outputBudgetTokens !== undefined
      ? { maxTokens: ctx.model.outputBudgetTokens }
      : {}),
    onRoundEvent: (ev) => {
      if (ev.toolNames.length > 0) {
        log.debug(
          `[${ctx.trader.name}] ai_native 第 ${ev.round} 轮${ev.forcedFinalize ? '（强制finalize）' : ''}：${ev.toolNames.join(', ')}`,
        );
      }
    },
  });

  if (result.degradedReason) {
    ctx.emit(
      'warn',
      `[AI原生] 第 #${cycleNumber} 轮未收到正常 finalize（${result.degradedReason}），已按安全不变量保持现有持仓观望。`,
    );
  } else {
    ctx.emit(
      'info',
      `[AI原生] 多轮决策完成（${result.roundsUsed} 轮 · ${result.toolCallsUsed} 次工具 · ${result.latencyMs}ms · 产出 ${result.decisions.length} 条决策）`,
    );
  }

  /* --- 3. Register discovered & decision symbols into snapshot map --- */
  const allRelevantSymbols = new Set<string>([
    ...hotPool,
    ...discoveredHot,
    ...result.discoveredSymbols.map((s) => normalizeSymbol(s)),
    ...result.decisions.map((d) => normalizeSymbol(d.symbol)),
  ]);
  await Promise.all(Array.from(allRelevantSymbols).map((sym) => ensureSnapshot(sym)));

  const quoteVolume24hBySymbol = new Map<string, number>();
  for (const [sym, row] of rowBySymbol) {
    quoteVolume24hBySymbol.set(sym, row.quoteVolume24h);
  }

  progress.systemPrompt = AI_NATIVE_SYSTEM_PROMPT;
  progress.userPrompt = result.briefJson;
  progress.cotTrace = result.reasoning;
  progress.rawResponse = result.text;
  progress.decisions = result.decisions;
  progress.candidateSymbols = Array.from(allRelevantSymbols).filter(Boolean).slice(0, 60);
  progress.aiLatencyMs = result.latencyMs;
  progress.aiTtftMs = result.ttftMs;
  progress.promptTokens = result.usage.promptTokens;
  progress.completionTokens = result.usage.completionTokens;
  progress.cachedTokens = result.usage.cachedTokens;
  progress.reasoningTokens = result.usage.reasoningTokens;

  /* --- 4. RiskEngine review (aiNativeGuard ONLY) & Execution --- */
  state.phase = 'execute';
  const executionLog: ExecutionLogEntry[] = [];
  progress.executionLog = executionLog;
  const riskVerdicts: AiTrajectoryRiskVerdict[] = [];
  let entriesTaken = 0;
  let exitsTaken = 0;
  let limitSubmissions = 0;
  let cancelsTaken = 0;
  let cooldownBlocked = 0;
  let riskRejectedCount = 0;
  const deferredTheses = new Map(result.pendingThesisUpdates);

  await ctx.withExchangeWriteLock(async () => {
    const freshAccount = await ctx.broker.getAccountState().catch(() => account);
    const freshLocal = positionStore.open(traderId);
    const freshPending = positionStore.pending(traderId);
    const freshPendingInfo = pendingExposureItemsOf(freshPending);
    const freshPosMap = new Map<string, PositionView>(
      freshLocal.map((r) => [normalizeSymbol(r.symbol), ctx.toPositionView(r, snapshotBySymbol)]),
    );
    const freshHighWater = await ctx
      .resolveCircuitBreakerHighWater(config, freshAccount)
      .catch(() => highWater);
    const freshDailyPnl = tradeStore.realizedPnlToday(traderId);
    const freshBreaker = checkCircuitBreakers(config, freshAccount.equity, {
      dailyRealizedPnl: freshDailyPnl,
      highWaterEquity: freshHighWater,
    });

    const aiNativeGuard: AiNativeRiskGuardContext = {
      enabled: true,
      maxSingleTradeRiskPct: maxSingleRiskPct,
      maxTotalRiskPct: AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct,
      minQuoteVolume24hUsd: minVol24h,
      quoteVolume24hBySymbol,
      pendingExposures: freshPendingInfo.exposures,
      allowOptionalTakeProfit: true,
    };

    const verdict = ctx.risk.review(result.decisions, {
      config,
      account: {
        equity: freshAccount.equity,
        availableBalance: freshAccount.availableBalance,
        marginUsed: freshAccount.marginUsed,
        positionCount: freshLocal.length + freshPending.length,
      },
      positions: freshPosMap,
      pendingSymbols: freshPendingInfo.symbols,
      pendingMarginBySymbol: freshPendingInfo.marginBySymbol,
      snapshots: snapshotBySymbol,
      minNotionalOf: (sym) => ctx.registry.minNotional(sym),
      quantityFor: (sym, notionalUsd, price) =>
        ctx.registry.notionalToQuantity(sym, notionalUsd, price),
      quantityUpFor: (sym, qty) => ctx.registry.roundQuantityUp(sym, qty),
      entriesThisCycle: 0,
      entriesLastHour,
      roundTripFeeRate: observedRoundTripRate,
      exchangeMaxLeverageOf: (sym) => ctx.exchangeMaxLeverageOf(sym),
      tickSizeOf: (sym) => ctx.registry.get(sym)?.tickSize ?? null,
      minLiquidationToStopMultiple: AI_NATIVE_SAFETY_BOUNDS.minLiqToSlMultiple,
      aiNativeGuard,
    });

    for (const r of verdict.rejected) {
      riskRejectedCount += 1;
      riskVerdicts.push({
        symbol: r.decision.symbol,
        action: r.decision.action,
        approved: false,
        reason: r.reason,
      });
      executionLog.push({
        action: r.decision.action,
        symbol: r.decision.symbol,
        status: 'rejected',
        detail: r.reason,
      });
    }

    const failedCancelPending = new Set<string>();
    const isRiskIncreasing = (action: DecisionAction): boolean =>
      isOpenAction(action) || action === 'add_to_position';

    for (const decision of verdict.approved) {
      riskVerdicts.push({
        symbol: decision.symbol,
        action: decision.action,
        approved: true,
        ...(decision.adjustments.length > 0 ? { adjustments: decision.adjustments } : {}),
      });

      if (decision.action === 'hold' || decision.action === 'wait' || isSkipAction(decision.action)) {
        continue;
      }

      if (
        !isOpenAction(decision.action) &&
        !isCloseAction(decision.action) &&
        !isAdjustAction(decision.action) &&
        !isResizeAction(decision.action) &&
        !isCancelPendingAction(decision.action)
      ) {
        executionLog.push({
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail: `不认识的决策动作「${decision.action}」—— 已拒绝执行。`,
        });
        continue;
      }

      if (ctx.positionModeBlocked !== null) {
        executionLog.push({
          action: decision.action,
          symbol: decision.symbol,
          status: 'skipped',
          detail: ctx.positionModeBlocked,
        });
        continue;
      }

      if (isRiskIncreasing(decision.action)) {
        if (freshBreaker.blocked) {
          executionLog.push({
            action: decision.action,
            symbol: decision.symbol,
            status: 'skipped',
            detail: freshBreaker.reason,
          });
          continue;
        }
        if (ctx.status === 'safe_mode') {
          executionLog.push({
            action: decision.action,
            symbol: decision.symbol,
            status: 'skipped',
            detail: '当前处于安全模式，在模型恢复正常之前禁止开新仓与加仓。',
          });
          continue;
        }
      }

      const normSym = normalizeSymbol(decision.symbol);
      if (isOpenAction(decision.action) && ctx.isInCooldown(normSym)) {
        cooldownBlocked += 1;
        executionLog.push({
          action: decision.action,
          symbol: decision.symbol,
          status: 'skipped',
          detail: `该标的处于再入冷却期（平仓后 ${config.throttle.reentryCooldownMinutes} 分钟内不可再入场）。`,
        });
        continue;
      }

      try {
        if (isCancelPendingAction(decision.action)) {
          const outcome = await ctx.executeCancelPending(decision);
          executionLog.push(outcome);
          if (outcome.status === 'ok') {
            cancelsTaken += 1;
            clearAiNativePositionPlaybook(traderId, normSym);
          } else {
            failedCancelPending.add(normSym);
          }
        } else if (isCloseAction(decision.action)) {
          if (decision.playbook) {
            rememberAiNativePositionPlaybook(traderId, normSym, decision.playbook);
          }
          const outcome = await ctx.executeClose(decision, 'model_decision');
          executionLog.push(outcome);
          if (outcome.status === 'ok') exitsTaken += 1;
        } else if (isAdjustAction(decision.action)) {
          const outcome = await ctx.executeAdjust(decision);
          executionLog.push(outcome);
        } else if (decision.action === 'add_to_position') {
          if (decision.playbook) {
            rememberAiNativePositionPlaybook(traderId, normSym, decision.playbook);
          }
          const outcome = await ctx.executeAdd(decision);
          executionLog.push(outcome);
          if (outcome.status === 'ok') {
            entriesTaken += 1;
            const pendingUpd = deferredTheses.get(normSym);
            const openRow = positionStore.getOpenBySymbol(traderId, normSym);
            if (pendingUpd && openRow) {
              try {
                applyAiNativePendingThesisUpdate(pendingUpd, {
                  side: openRow.side === 'short' ? 'short' : 'long',
                  entryPrice: openRow.entry_price,
                  initialStopLoss: openRow.stop_loss ?? decision.stopLoss ?? openRow.entry_price,
                });
              } catch {
                /* 论点同步异常不阻断交易 */
              }
              deferredTheses.delete(normSym);
            }
          }
        } else if (decision.action === 'reduce_position') {
          const outcome = await ctx.executeReduce(decision);
          executionLog.push(outcome);
          if (outcome.status === 'ok') {
            const pendingUpd = deferredTheses.get(normSym);
            const stillOpen = positionStore.getOpenBySymbol(traderId, normSym);
            if (pendingUpd && stillOpen) {
              try {
                applyAiNativePendingThesisUpdate(pendingUpd, {
                  side: stillOpen.side === 'short' ? 'short' : 'long',
                  entryPrice: stillOpen.entry_price,
                  initialStopLoss: stillOpen.stop_loss ?? stillOpen.entry_price,
                });
              } catch {
                /* ignore */
              }
            }
            deferredTheses.delete(normSym);
          }
        } else {
          if (failedCancelPending.has(normSym)) {
            executionLog.push({
              action: decision.action,
              symbol: decision.symbol,
              status: 'skipped',
              detail: `同轮撤掉 ${normSym} 旧挂单未成功，为防双倍敞口已跳过本次重新开仓。`,
            });
            continue;
          }
          if (decision.playbook) {
            rememberAiNativePositionPlaybook(traderId, normSym, decision.playbook);
          }
          const outcome = await ctx.executeOpen(
            decision,
            snapshotBySymbol.get(normSym),
            freshAccount.availableBalance,
          );
          executionLog.push(outcome);
          if (outcome.status === 'ok') {
            entriesTaken += 1;
            const pendingUpd = deferredTheses.get(normSym);
            const openRow = positionStore.getOpenBySymbol(traderId, normSym);
            if (pendingUpd && openRow) {
              try {
                applyAiNativePendingThesisUpdate(pendingUpd, {
                  side: openRow.side === 'short' ? 'short' : 'long',
                  entryPrice: openRow.entry_price,
                  initialStopLoss: openRow.stop_loss ?? decision.stopLoss ?? openRow.entry_price,
                });
              } catch {
                /* ignore */
              }
              deferredTheses.delete(normSym);
            }
          } else if (outcome.status === 'submitted') {
            limitSubmissions += 1;
            const pendingUpd = deferredTheses.get(normSym);
            if (pendingUpd) {
              try {
                managedThesisStore.savePending({
                  traderId,
                  symbol: normSym,
                  side: decision.action === 'open_short' ? 'short' : 'long',
                  entryPrice: decision.limitPrice ?? snapshotBySymbol.get(normSym)?.price ?? 0,
                  initialStopLoss: decision.stopLoss ?? decision.limitPrice ?? 0,
                  entryBasis: pendingUpd.entryBasis,
                  addTrigger: pendingUpd.addTrigger,
                  reduceTarget: pendingUpd.reduceTarget,
                  invalidation: pendingUpd.invalidation,
                  timeStopHours: pendingUpd.timeStopHours,
                  minProgressR: pendingUpd.minProgressR,
                  maxAdverseExcursionPct: pendingUpd.maxAdverseExcursionPct,
                  nowMs: pendingUpd.nowMs,
                });
              } catch {
                /* ignore */
              }
              deferredTheses.delete(normSym);
            }
          } else {
            clearAiNativePositionPlaybook(traderId, normSym);
          }
        }
      } catch (error) {
        if (isCancelPendingAction(decision.action)) {
          failedCancelPending.add(normSym);
        }
        const detail = (error as Error).message;
        ctx.emit('error', `${decision.action} ${decision.symbol} 执行失败：${detail}`);
        executionLog.push({
          action: decision.action,
          symbol: decision.symbol,
          status: 'failed',
          detail,
        });
        if (isHedgeModeError(detail) && ctx.positionModeBlocked === null) {
          ctx.setPositionModeBlocked(
            '账户当前是双向持仓模式（Hedge Mode），而本机器人只按单向持仓模式下单。',
          );
        }
      }
    }
  });

  /* --- 5. Persist trajectory (bounded 2,000) & skipped candidates (<= 3) --- */
  try {
    aiTrajectories.insert({
      traderId,
      decisionRecordId: ctx.decisionRecordId,
      cycleNumber,
      modelId,
      regime: result.regime,
      briefJson: result.briefJson,
      toolTrace: result.toolTrace,
      reasoning: result.reasoning,
      decisions: result.decisions,
      riskVerdicts,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      reasoningTokens: result.usage.reasoningTokens,
      cachedTokens: result.usage.cachedTokens,
      costUsd: result.usage.costUsd,
      latencyMs: result.latencyMs,
      toolCallCount: result.toolCallsUsed,
      roundsUsed: result.roundsUsed,
    });
  } catch (err) {
    log.warn(
      `[${ctx.trader.name}] 写入 ai_trajectories 失败（不影响交易）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (result.skippedCandidates.length > 0) {
    try {
      const skippedBatch = [];
      for (const cand of result.skippedCandidates.slice(0, 3)) {
        const sym = normalizeSymbol(cand.symbol);
        if (!sym) continue;
        const refPrice =
          typeof cand.refPrice === 'number' && Number.isFinite(cand.refPrice) && cand.refPrice > 0
            ? cand.refPrice
            : (rowBySymbol.get(sym)?.price ?? snapshotBySymbol.get(sym)?.price ?? 0);
        if (!(refPrice > 0)) continue;
        skippedBatch.push({
          traderId,
          decisionRecordId: ctx.decisionRecordId,
          cycleNumber,
          symbol: sym,
          intendedSide: cand.assumedSide,
          playbook: cand.playbook,
          refPrice,
          reason: cand.reason,
        });
      }
      if (skippedBatch.length > 0) {
        aiSkippedOutcomes.insertBatch(skippedBatch);
      }
    } catch (err) {
      log.warn(
        `[${ctx.trader.name}] 写入 ai_skipped_outcomes 失败（不影响交易）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /* --- 6. AI self-scheduling (`schedule_next_check`) --- */
  if (result.scheduledCheck) {
    ctx.armScheduledCheck(result.scheduledCheck);
  }

  /* --- 7. Reconcile & equity snapshot --- */
  state.phase = 'bookkeeping';
  await ctx.withExchangeWriteLock(async () => {
    await ctx.settlePendingEntries().catch((error) => {
      log.warn(
        `[${ctx.trader.name}] 周期收尾待成交对账失败（不影响其余收尾）：${(error as Error).message}`,
      );
    });
    const finalPositions = await ctx.effectivePositions().catch(() => livePositions);
    await ctx.reconcilePositions(finalPositions);
    const finalAccount = await ctx.broker.getAccountState().catch(() => account);
    await ctx.recordEquity(finalAccount, finalPositions);

    eventBus.publish({
      type: 'positions',
      traderId,
      positions: positionStore
        .open(traderId)
        .map((p) => ctx.toPositionView(p, snapshotBySymbol)),
    });
  });

  const parts = [
    `${result.decisions.length} 条决策（${result.toolCallsUsed} 次工具）`,
    `开仓 ${entriesTaken}`,
    `平仓 ${exitsTaken}`,
  ];
  if (limitSubmissions > 0) parts.push(`挂单 ${limitSubmissions}（等成交）`);
  if (cancelsTaken > 0) parts.push(`撤单 ${cancelsTaken}`);
  if (cooldownBlocked > 0) parts.push(`${cooldownBlocked} 条被冷却期拦截`);
  if (riskRejectedCount > 0) parts.push(`${riskRejectedCount} 条被拒绝`);

  return parts.join('，');
}
