/**
 * 机构级智能执行引擎（Post-Only Maker-First 同步有界调仓状态机）。
 *
 * ## 设计契约（零侵入 · 零异步幽灵挂单 · 零裸仓窗口）
 *
 * 1. **Opt-in 触发**：仅当 `decision.executionPolicy === 'maker_first'` 时启用；
 *    `strategy` / `ai_managed` / `quant` / `ai_native` 及 `npm run sim` 18/18 逐字节不经过本模块。
 * 2. **紧急性分级**：灾难止损 / 强平 / 人工平仓 / `emergencyFlatten` / `V4_FLIP_CLOSE` /
 *    `V4_CLOSE_DUST` 强制跳过本模块，走 100% 立即市价。
 * 3. **同步有界（单腿总耐心 ≤ 15s）**：
 *    - Attempt 0（8s，轮询 `2s → 3s → 3s`）：读实时 BBO 挂被动 `LIMIT GTX`；
 *      撞 `-5022` 向被动侧退 1 tick 重试一次，再撞则记 `REJECTED` 直转市价兜底；
 *    - 可选 1 次重定价（7s，轮询 `2s → 2s → 3s`）：8s 后未全成且 BBO 移动仍在滑点预算内
 *      （主流 25bp / 山寨 40bp）且余量满足 `minNotional`（或 `reduceOnly`）→
 *      先撤单 + **强制撤后 `getOrder` 复核真实成交量**（反 `-2011` 竞态）+ `recordOrder` 记终态 → 重挂；
 *    - Step 3 确定性市价兜底：撤单复核后若 `remainingQty > 0` 且合法（`reduceOnly` 或 `≥ minNotional`），
 *      发 `MARKET` + `waitForFill` + `recordOrder`；部分成交后余量不足 `minNotional`（仅开仓）则按实成量返回。
 * 4. **真实模拟盘撮合（绝不伪造 100% Maker）**：
 *    模拟盘读实时公开 `bookTicker` / WS 脉冲价，仅在耐心窗内出现**严格穿价**
 *    （BUY: `livePrice < pegPrice`；SELL: `livePrice > pegPrice`）时判 Maker 成交（2bp），
 *    否则确定性回落模拟 `MARKET`（5bp + 滑点）。
 * 5. **守卫纪律**：
 *    - 所有 `broker.placeOrder(` 均位于 `export async function` 内且与 `ctx.recordOrder(` 严格配对；
 *    - 绝不直接调用 `positionStore.close(` 或 `tradeStore.insert(`；
 *    - 绝不直接累加 `fill.commission`，一律委托 `ctx.feeForOrder`。
 */

import {
  isMajorSymbol,
  normalizeSymbol,
  type CloseReason,
  type Decision,
  type StrategyConfig,
} from '@aq/shared';
import type { BookTickerSnapshot } from '../binance/market.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import { marginOf } from '../store/repositories.js';
import type { MarketPort } from '../market/port.js';
import type { BrokerPort } from './brokerPort.js';
import {
  isHedgeModeError,
  isPostOnlyRejectError,
  isReduceOnlyRejectError,
  makeClientId,
  parseExchangeErrorCode,
  TERMINAL_GONE_STATUSES,
  type RecordOrderInput,
} from './traderHelpers.js';

/** 模拟盘与省费估算统一 Maker 费率口径（2 bps = 0.02%，对齐主流合约 VIP0 Maker）。 */
export const PAPER_MAKER_FEE_RATE = 0.0002;

/** Attempt 0 轮询时间表（2s + 3s + 3s = 8s）。 */
export const MAKER_POLL_ATTEMPT0_MS: readonly number[] = [2_000, 3_000, 3_000];
/** Attempt 1 重定价轮询时间表（2s + 2s + 3s = 7s；总耐心 8s + 7s = 15s）。 */
export const MAKER_POLL_ATTEMPT1_MS: readonly number[] = [2_000, 2_000, 3_000];
/** `NODE_TEST_CONTEXT` 单测模式默认快轮询间隔（10ms × 3 = 30ms），保持全套单测极速完成。 */
export const MAKER_POLL_TEST_MS: readonly number[] = [10, 10, 10];

let paperMakerOrderSeq = 0;

/** 重定价允许的最大不利滑点预算（bps）：主流 25bp / 山寨 40bp。 */
export const MAKER_MAX_SLIP_BPS_MAJOR = 25;
export const MAKER_MAX_SLIP_BPS_ALT = 40;

export type SmartExecutionOutcome =
  | 'maker_full'
  | 'maker_partial_plus_taker'
  | 'taker_fallback'
  | 'maker_partial_only';

export interface SmartExecutionTelemetryEvent {
  symbol: string;
  action: Decision['action'];
  purpose: 'entry' | 'exit';
  policy: 'maker_first' | 'market';
  makerQty: number;
  takerQty: number;
  makerNotionalUsd: number;
  takerNotionalUsd: number;
  estimatedFeeSavedUsd: number;
  outcome: SmartExecutionOutcome | 'urgent_market';
  atMs: number;
}

export interface SmartExecutionContext {
  readonly traderId: number;
  readonly isDryRun: boolean;
  readonly broker: BrokerPort;
  readonly market: MarketPort;
  readonly registry: SymbolRegistry;
  effectiveConfig(): StrategyConfig;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  recordOrder(input: RecordOrderInput): void;
  feeForOrder(symbol: string, orderId: string): Promise<number>;
  /** 可选自定义等待函数（供单测注入，生产默认 `setTimeout`）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 可选停机/中止谓词（轮询等待与重挂前检查；命中时先撤挂单复核真实成交再安全退出）。 */
  shouldAbort?: () => boolean;
  /** 可选模拟盘实时成交价提供者（供单测确定性注入；生产默认 WS 脉冲 → bookTicker → markPrice）。 */
  getPaperLivePrice?: (symbol: string) => Promise<number | null> | number | null;
  /** 可选轮询时间表覆盖（供单测控制超时行为）。 */
  pollScheduleAttempt0Ms?: readonly number[];
  pollScheduleAttempt1Ms?: readonly number[];
}

export interface SmartExecutionInput {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  purpose: 'entry' | 'exit';
  reduceOnly: boolean;
  fallbackPrice: number;
  leverage?: number;
  clientOrderIdPrefix?: string;
  maxSlipBps?: number;
}

export interface SmartExecutionResult {
  orderId: string;
  /** 本次智能执行中首笔产生真实成交（`executedQty > 0`）的交易所单号，供 `positions.entry_order_id` 对齐 `reconstructRoundTrips`。 */
  firstFilledOrderId: string;
  filledQty: number;
  avgPrice: number;
  makerQty: number;
  takerQty: number;
  makerNotionalUsd: number;
  takerNotionalUsd: number;
  totalFee: number;
  estimatedFeeSavedUsd: number;
  outcome: SmartExecutionOutcome;
  status: string;
  raw?: unknown;
}

export interface LiveBboQuote {
  bidPrice: number;
  askPrice: number;
  source: 'bookTicker' | 'depth' | 'markFallback';
}

const URGENT_MAKER_BYPASS_TAG = /\b(?:V4_FLIP_CLOSE|V4_CLOSE_DUST)\b/i;

/** 判定该条决策是否应启用 Post-Only Maker-First 智能执行（严守紧急度分级红线）。 */
export function shouldUseMakerFirst(decision: Decision, closeReason?: CloseReason): boolean {
  if (decision.executionPolicy !== 'maker_first') return false;
  if (decision.entryType === 'limit') return false;
  if (closeReason !== undefined && closeReason !== 'model_decision') return false;
  if (
    URGENT_MAKER_BYPASS_TAG.test(decision.reasoning ?? '') ||
    URGENT_MAKER_BYPASS_TAG.test(decision.setupScoreBasis ?? '')
  ) {
    return false;
  }
  return true;
}

/** 读取实时 BBO：优先轻量 `bookTicker`，回落 L2 `orderBookDepth(sym, 5)`，最终回落 `markPrice ± 1 tick`。 */
export async function fetchLiveBbo(
  ctx: Pick<SmartExecutionContext, 'market' | 'broker' | 'registry'>,
  symbol: string,
  fallbackPrice: number,
): Promise<LiveBboQuote | null> {
  const sym = normalizeSymbol(symbol);
  if (!sym) return null;

  if (typeof ctx.market.bookTicker === 'function') {
    const ticker: BookTickerSnapshot | null = await ctx.market.bookTicker(sym).catch(() => null);
    if (
      ticker &&
      Number.isFinite(ticker.bidPrice) &&
      ticker.bidPrice > 0 &&
      Number.isFinite(ticker.askPrice) &&
      ticker.askPrice > 0 &&
      ticker.bidPrice <= ticker.askPrice
    ) {
      return { bidPrice: ticker.bidPrice, askPrice: ticker.askPrice, source: 'bookTicker' };
    }
  }

  const depthMarket = ctx.market as MarketPort & {
    orderBookDepth?: (
      s: string,
      limit?: number,
    ) => Promise<{ bestBid: number; bestAsk: number } | null>;
  };
  if (typeof depthMarket.orderBookDepth === 'function') {
    const depth = await depthMarket.orderBookDepth(sym, 5).catch(() => null);
    if (
      depth &&
      Number.isFinite(depth.bestBid) &&
      depth.bestBid > 0 &&
      Number.isFinite(depth.bestAsk) &&
      depth.bestAsk > 0 &&
      depth.bestBid <= depth.bestAsk
    ) {
      return { bidPrice: depth.bestBid, askPrice: depth.bestAsk, source: 'depth' };
    }
  }

  const mark =
    (await ctx.broker.getMarkPrice(sym).catch(() => 0)) ||
    (Number.isFinite(fallbackPrice) && fallbackPrice > 0 ? fallbackPrice : 0);
  if (!(mark > 0)) return null;

  const tick = ctx.registry.get(sym)?.tickSize ?? 0;
  if (tick > 0 && Number.isFinite(tick)) {
    const bidPrice = Math.max(tick, mark - tick);
    const askPrice = mark + tick;
    return { bidPrice, askPrice, source: 'markFallback' };
  }
  return { bidPrice: mark * 0.9999, askPrice: mark * 1.0001, source: 'markFallback' };
}

/** 计算被动贴盘挂单价：BUY 向下对齐 `bestBid`，SELL 向上对齐 `bestAsk`。 */
export function computePassivePegPrice(
  registry: SymbolRegistry,
  symbol: string,
  side: 'BUY' | 'SELL',
  bbo: Pick<LiveBboQuote, 'bidPrice' | 'askPrice'>,
): number {
  const raw = side === 'BUY' ? bbo.bidPrice : bbo.askPrice;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (registry.get(symbol)) {
    return registry.roundLimitPrice(symbol, raw, side === 'BUY' ? 'down' : 'up');
  }
  return raw;
}

/** 撞 `-5022`（Post-Only 将立即吃单）时向被动侧安全退 1 个 tick。 */
export function stepPassiveOneTick(
  registry: SymbolRegistry,
  symbol: string,
  side: 'BUY' | 'SELL',
  pegPrice: number,
): number {
  if (!Number.isFinite(pegPrice) || pegPrice <= 0) return 0;
  const info = registry.get(symbol);
  if (info && Number.isFinite(info.tickSize) && info.tickSize > 0) {
    const raw = side === 'BUY' ? pegPrice - info.tickSize : pegPrice + info.tickSize;
    if (!(raw > 0)) return 0;
    return registry.roundLimitPrice(symbol, raw, side === 'BUY' ? 'down' : 'up');
  }
  return side === 'BUY' ? pegPrice * 0.9999 : pegPrice * 1.0001;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepAbortable(
  ms: number,
  customSleep: ((ms: number) => Promise<void>) | undefined,
  shouldAbort: (() => boolean) | undefined,
): Promise<boolean> {
  if (shouldAbort?.()) return true;
  if (!(ms > 0)) return false;
  if (customSleep) {
    await customSleep(ms);
    return Boolean(shouldAbort?.());
  }
  const stepMs = 250;
  let remaining = ms;
  while (remaining > 0) {
    if (shouldAbort?.()) return true;
    const slice = Math.min(stepMs, remaining);
    await defaultSleep(slice);
    remaining -= slice;
  }
  return Boolean(shouldAbort?.());
}

function adverseSlipBpsOf(side: 'BUY' | 'SELL', initialRef: number, candidate: number): number {
  if (!(initialRef > 0) || !(candidate > 0)) return 0;
  return side === 'BUY'
    ? ((candidate - initialRef) / initialRef) * 10_000
    : ((initialRef - candidate) / initialRef) * 10_000;
}

function isFatalPlacementError(message: string): boolean {
  const code = parseExchangeErrorCode(message);
  return (
    isReduceOnlyRejectError(message) ||
    isHedgeModeError(message) ||
    code === '-2019' ||
    code === '-2018' ||
    code === '-1121' ||
    code === '-4141'
  );
}

function roundOrderQty(registry: SymbolRegistry, symbol: string, qty: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  if (registry.get(symbol)) {
    return registry.roundQuantity(symbol, qty);
  }
  return qty;
}

function safeMinNotional(registry: SymbolRegistry, symbol: string): number {
  return registry.get(symbol)?.minNotional ?? 0;
}

async function readPaperLiveCrossPrice(
  ctx: SmartExecutionContext,
  symbol: string,
  side: 'BUY' | 'SELL',
): Promise<number | null> {
  if (typeof ctx.getPaperLivePrice === 'function') {
    const injected = await ctx.getPaperLivePrice(symbol);
    return typeof injected === 'number' && Number.isFinite(injected) && injected > 0
      ? injected
      : null;
  }

  const wsPrice = getSharedMarketPulse().getFreshPrice(symbol, 15_000);
  if (typeof wsPrice === 'number' && Number.isFinite(wsPrice) && wsPrice > 0) {
    return wsPrice;
  }

  if (typeof ctx.market.bookTicker === 'function') {
    const bbo = await ctx.market.bookTicker(symbol).catch(() => null);
    if (bbo) {
      // BUY 限价单只有当卖一跌破挂价（ask < peg）才必然被穿透成交；SELL 只有买一涨破挂价（bid > peg）才被穿透成交。
      const crossPx = side === 'BUY' ? bbo.askPrice : bbo.bidPrice;
      if (Number.isFinite(crossPx) && crossPx > 0) return crossPx;
    }
  }

  const mark = await ctx.broker.getMarkPrice(symbol).catch(() => 0);
  return Number.isFinite(mark) && mark > 0 ? mark : null;
}

/**
 * 同步有界 Post-Only Maker-First 智能执行器（`<= 15s` 总耐心，绝不留异步幽灵挂单）。
 *
 * 所有下单路径（`LIMIT GTX` 与兜底 `MARKET`）均位于本导出函数内且每笔严格配对 `ctx.recordOrder`，
 * 满足 `orderRecordGuard` / `foreignFeeGuard` / `closeBookingGuard` / `closeBookingLedger` 全套静态守卫。
 */
export async function executeMakerFirstOrder(
  ctx: SmartExecutionContext,
  input: SmartExecutionInput,
): Promise<SmartExecutionResult> {
  const symbol = normalizeSymbol(input.symbol);
  const prefix = input.clientOrderIdPrefix ?? (input.purpose === 'entry' ? 'entry' : 'exit');
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);
  const sleep = ctx.sleep ?? defaultSleep;
  const schedule0 =
    ctx.pollScheduleAttempt0Ms ?? (isTestEnv ? MAKER_POLL_TEST_MS : MAKER_POLL_ATTEMPT0_MS);
  const schedule1 =
    ctx.pollScheduleAttempt1Ms ?? (isTestEnv ? MAKER_POLL_TEST_MS : MAKER_POLL_ATTEMPT1_MS);
  const maxSlipBps =
    input.maxSlipBps ??
    (isMajorSymbol(symbol) ? MAKER_MAX_SLIP_BPS_MAJOR : MAKER_MAX_SLIP_BPS_ALT);
  const minNotional = safeMinNotional(ctx.registry, symbol);
  const takerFeeRate = ctx.effectiveConfig().riskControl.fallbackRoundTripFeeRate / 2;
  const leverage = input.leverage && input.leverage > 0 ? input.leverage : 1;

  let remainingQty = input.quantity;
  let makerQty = 0;
  let makerNotional = 0;
  let makerFee = 0;
  let takerQty = 0;
  let takerNotional = 0;
  let takerFee = 0;
  let firstFilledOrderId = '';
  let lastOrderId = '';
  let lastStatus = 'NEW';
  let lastRaw: unknown;
  let aborted = Boolean(ctx.shouldAbort?.());

  if (aborted) {
    return {
      orderId: '',
      firstFilledOrderId: '',
      filledQty: 0,
      avgPrice: 0,
      makerQty: 0,
      takerQty: 0,
      makerNotionalUsd: 0,
      takerNotionalUsd: 0,
      totalFee: 0,
      estimatedFeeSavedUsd: 0,
      outcome: 'taker_fallback',
      status: 'CANCELED',
    };
  }

  const canLegallyOrder = (qty: number, refPrice: number): boolean => {
    const rounded = roundOrderQty(ctx.registry, symbol, qty);
    if (!(rounded > 0)) return false;
    if (input.reduceOnly || minNotional <= 0) return true;
    return refPrice > 0 && rounded * refPrice >= minNotional;
  };

  /* ---------------------------------------------------------------------- */
  /*  分支 A：模拟盘真实穿价撮合（绝不伪造 100% Maker，未穿价确定性回落市价）   */
  /* ---------------------------------------------------------------------- */
  if (ctx.isDryRun) {
    const bbo0 = await fetchLiveBbo(ctx, symbol, input.fallbackPrice);
    let currentPeg = bbo0 ? computePassivePegPrice(ctx.registry, symbol, input.side, bbo0) : 0;
    const initialRefPrice = currentPeg > 0 ? currentPeg : input.fallbackPrice;

    for (let attempt = 0; attempt < 2 && remainingQty > 0 && currentPeg > 0 && !aborted; attempt += 1) {
      if (ctx.shouldAbort?.()) {
        aborted = true;
        break;
      }
      const attemptQty = roundOrderQty(ctx.registry, symbol, remainingQty);
      if (!(attemptQty > 0)) break;

      const schedule = attempt === 0 ? schedule0 : schedule1;
      const clientOrderId = makeClientId(`${prefix}mk${attempt}`, symbol);
      const paperOrderId = String(Date.now() * 1000 + ((paperMakerOrderSeq += 1) % 1000));
      let crossedFill = false;

      for (const waitMs of schedule) {
        if (await sleepAbortable(waitMs, ctx.sleep, ctx.shouldAbort)) {
          aborted = true;
          break;
        }
        const livePrice = await readPaperLiveCrossPrice(ctx, symbol, input.side);
        const strictlyCrossed =
          livePrice !== null &&
          (input.side === 'BUY' ? livePrice < currentPeg : livePrice > currentPeg);
        if (strictlyCrossed) {
          const fillNotional = attemptQty * currentPeg;
          const fee = fillNotional * PAPER_MAKER_FEE_RATE;
          makerQty += attemptQty;
          makerNotional += fillNotional;
          makerFee += fee;
          remainingQty = Math.max(0, remainingQty - attemptQty);
          if (!firstFilledOrderId) firstFilledOrderId = paperOrderId;
          lastOrderId = paperOrderId;
          lastStatus = 'FILLED';
          ctx.recordOrder({
            traderId: ctx.traderId,
            exchangeOrderId: paperOrderId,
            clientOrderId,
            symbol,
            side: input.side,
            type: 'LIMIT',
            purpose: input.purpose,
            quantity: attemptQty,
            price: currentPeg,
            triggerPrice: null,
            status: 'FILLED',
            avgPrice: currentPeg,
            filledQty: attemptQty,
            fee,
            ...(input.purpose === 'entry'
              ? { marginUsed: marginOf(currentPeg, attemptQty, leverage) }
              : {}),
          });
          crossedFill = true;
          break;
        }
      }

      if (crossedFill) break;

      ctx.recordOrder({
        traderId: ctx.traderId,
        exchangeOrderId: paperOrderId,
        clientOrderId,
        symbol,
        side: input.side,
        type: 'LIMIT',
        purpose: input.purpose,
        quantity: attemptQty,
        price: currentPeg,
        triggerPrice: null,
        status: 'CANCELED',
        avgPrice: null,
        filledQty: 0,
        fee: 0,
      });

      if (aborted) {
        lastStatus = 'CANCELED';
        break;
      }

      if (attempt === 0 && remainingQty > 0) {
        const bboNext = await fetchLiveBbo(ctx, symbol, input.fallbackPrice);
        const nextPeg = bboNext
          ? computePassivePegPrice(ctx.registry, symbol, input.side, bboNext)
          : 0;
        const slipBps = adverseSlipBpsOf(input.side, initialRefPrice, nextPeg);
        if (
          nextPeg > 0 &&
          nextPeg !== currentPeg &&
          slipBps <= maxSlipBps &&
          canLegallyOrder(remainingQty, nextPeg)
        ) {
          currentPeg = nextPeg;
        } else {
          break;
        }
      }
    }
  } else {
    /* -------------------------------------------------------------------- */
    /*  分支 B：实盘 Post-Only LIMIT GTX（8s 首次 + 可选 7s 重定价）         */
    /* -------------------------------------------------------------------- */
    const bbo0 = await fetchLiveBbo(ctx, symbol, input.fallbackPrice);
    let currentPeg = bbo0 ? computePassivePegPrice(ctx.registry, symbol, input.side, bbo0) : 0;
    const initialRefPrice = currentPeg > 0 ? currentPeg : input.fallbackPrice;
    let stopMakerAttempts = false;

    for (
      let attempt = 0;
      attempt < 2 && remainingQty > 0 && currentPeg > 0 && !stopMakerAttempts && !aborted;
      attempt += 1
    ) {
      if (ctx.shouldAbort?.()) {
        aborted = true;
        break;
      }
      const attemptQty = roundOrderQty(ctx.registry, symbol, remainingQty);
      if (!(attemptQty > 0)) break;
      const schedule = attempt === 0 ? schedule0 : schedule1;

      let pegPrice = currentPeg;
      let activePlaced: Awaited<ReturnType<BrokerPort['placeOrder']>> | null = null;
      let activeClientId = '';
      let attemptSettled = false;

      // 撞 -5022（Post-Only 会立即吃单）时向被动侧退 1 tick 重试一次；再撞则落库 REJECTED 转 Step 3 市价
      for (let retreat = 0; retreat < 2; retreat += 1) {
        if (ctx.shouldAbort?.()) {
          aborted = true;
          break;
        }
        const clientOrderId = makeClientId(`${prefix}mk${attempt}r${retreat}`, symbol);
        activeClientId = clientOrderId;
        try {
          const placed = await ctx.broker.placeOrder({
            symbol,
            side: input.side,
            type: 'LIMIT',
            quantity: attemptQty,
            price: pegPrice,
            timeInForce: 'GTX',
            ...(input.reduceOnly ? { reduceOnly: true } : {}),
            clientOrderId,
          });

          const immediatelyRejectedAsGtx =
            (placed.terminal || TERMINAL_GONE_STATUSES.has(placed.status)) &&
            !(placed.executedQty > 0);
          if (immediatelyRejectedAsGtx) {
            if (retreat === 0) {
              ctx.recordOrder({
                traderId: ctx.traderId,
                exchangeOrderId: placed.id || null,
                clientOrderId,
                symbol,
                side: input.side,
                type: 'LIMIT',
                purpose: input.purpose,
                quantity: attemptQty,
                price: pegPrice,
                triggerPrice: null,
                status: placed.status || 'EXPIRED',
                avgPrice: null,
                filledQty: 0,
                raw: placed.raw,
                error: 'Post-Only GTX 触价即撤，退 1 tick 重挂',
              });
              const stepped = stepPassiveOneTick(ctx.registry, symbol, input.side, pegPrice);
              if (stepped > 0 && stepped !== pegPrice) {
                pegPrice = stepped;
                continue;
              }
            } else {
              ctx.recordOrder({
                traderId: ctx.traderId,
                exchangeOrderId: placed.id || null,
                clientOrderId,
                symbol,
                side: input.side,
                type: 'LIMIT',
                purpose: input.purpose,
                quantity: attemptQty,
                price: pegPrice,
                triggerPrice: null,
                status: placed.status || 'REJECTED',
                avgPrice: null,
                filledQty: 0,
                raw: placed.raw,
                error: 'Post-Only GTX 退 1 tick 后仍无法挂单，转市价兜底',
              });
            }
            stopMakerAttempts = true;
            break;
          }

          // 极少数撮合瞬间直接全成
          if (
            placed.status === 'FILLED' ||
            (placed.terminal && placed.executedQty >= attemptQty * (1 - 1e-6))
          ) {
            const execQty = placed.executedQty > 0 ? placed.executedQty : attemptQty;
            const execAvg = placed.avgPrice > 0 ? placed.avgPrice : pegPrice;
            const fee = await ctx.feeForOrder(symbol, placed.id);
            ctx.recordOrder({
              traderId: ctx.traderId,
              exchangeOrderId: placed.id,
              clientOrderId,
              symbol,
              side: input.side,
              type: 'LIMIT',
              purpose: input.purpose,
              quantity: attemptQty,
              price: pegPrice,
              triggerPrice: null,
              status: 'FILLED',
              avgPrice: execAvg,
              filledQty: execQty,
              fee,
              ...(input.purpose === 'entry'
                ? { marginUsed: marginOf(execAvg, execQty, leverage) }
                : {}),
              raw: placed.raw,
            });
            makerQty += execQty;
            makerNotional += execQty * execAvg;
            makerFee += fee;
            remainingQty = Math.max(0, remainingQty - execQty);
            if (!firstFilledOrderId && execQty > 0) firstFilledOrderId = placed.id;
            lastOrderId = placed.id;
            lastStatus = 'FILLED';
            lastRaw = placed.raw;
            attemptSettled = true;
            break;
          }

          activePlaced = placed;
          break;
        } catch (error) {
          const errMsg = (error as Error).message;
          if (isPostOnlyRejectError(errMsg)) {
            if (retreat === 0) {
              const stepped = stepPassiveOneTick(ctx.registry, symbol, input.side, pegPrice);
              if (stepped > 0 && stepped !== pegPrice) {
                pegPrice = stepped;
                continue;
              }
            }
            ctx.recordOrder({
              traderId: ctx.traderId,
              exchangeOrderId: null,
              clientOrderId,
              symbol,
              side: input.side,
              type: 'LIMIT',
              purpose: input.purpose,
              quantity: attemptQty,
              price: pegPrice,
              triggerPrice: null,
              status: 'REJECTED',
              avgPrice: null,
              filledQty: 0,
              error: errMsg,
            });
            stopMakerAttempts = true;
            break;
          }

          ctx.recordOrder({
            traderId: ctx.traderId,
            exchangeOrderId: null,
            clientOrderId,
            symbol,
            side: input.side,
            type: 'LIMIT',
            purpose: input.purpose,
            quantity: attemptQty,
            price: pegPrice,
            triggerPrice: null,
            status: 'REJECTED',
            avgPrice: null,
            filledQty: 0,
            error: errMsg,
          });
          if (isFatalPlacementError(errMsg)) {
            throw error;
          }
          stopMakerAttempts = true;
          break;
        }
      }

      if (attemptSettled) {
        if (remainingQty <= 1e-12 || roundOrderQty(ctx.registry, symbol, remainingQty) <= 0) {
          break;
        }
      } else if (activePlaced) {
        let lastKnownExecQty = activePlaced.executedQty > 0 ? activePlaced.executedQty : 0;
        let lastKnownAvgPrice = activePlaced.avgPrice > 0 ? activePlaced.avgPrice : pegPrice;
        let lastKnownRaw: unknown = activePlaced.raw;
        let terminalReached = false;

        for (const waitMs of schedule) {
          if (await sleepAbortable(waitMs, ctx.sleep, ctx.shouldAbort)) {
            aborted = true;
            break;
          }
          const latest = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
          if (!latest) continue;
          const execQty = Number(latest.executedQty) || 0;
          const execAvg = Number(latest.avgPrice) || lastKnownAvgPrice;
          if (execQty > lastKnownExecQty) {
            lastKnownExecQty = execQty;
            lastKnownAvgPrice = execAvg;
          }
          lastKnownRaw = latest;

          if (latest.status === 'FILLED' || TERMINAL_GONE_STATUSES.has(latest.status)) {
            const fee = execQty > 0 ? await ctx.feeForOrder(symbol, activePlaced.id) : 0;
            ctx.recordOrder({
              traderId: ctx.traderId,
              exchangeOrderId: activePlaced.id,
              clientOrderId: activeClientId,
              symbol,
              side: input.side,
              type: 'LIMIT',
              purpose: input.purpose,
              quantity: attemptQty,
              price: pegPrice,
              triggerPrice: null,
              status: latest.status,
              avgPrice: execQty > 0 ? execAvg : null,
              filledQty: execQty,
              fee,
              ...(input.purpose === 'entry' && execQty > 0
                ? { marginUsed: marginOf(execAvg, execQty, leverage) }
                : {}),
              raw: latest,
            });
            if (execQty > 0) {
              makerQty += execQty;
              makerNotional += execQty * execAvg;
              makerFee += fee;
              remainingQty = Math.max(0, remainingQty - execQty);
              if (!firstFilledOrderId) firstFilledOrderId = activePlaced.id;
              lastOrderId = activePlaced.id;
              lastStatus = latest.status;
              lastRaw = latest;
            }
            terminalReached = true;
            break;
          }
        }

        // 轮询结束仍未终态（或收到停机中止信号）：撤单 + 强制撤后 getOrder 复核真实成交量（反 -2011 竞态）+ 记终态
        if (!terminalReached) {
          let cancelOk = await ctx.broker
            .cancelOrder(symbol, activePlaced.id, 'order')
            .catch(() => false);
          let postCancel = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);

          if (!cancelOk && postCancel === null) {
            const verifyBackoffs = isTestEnv ? [10, 10] : [300, 600];
            for (const delayMs of verifyBackoffs) {
              await sleep(delayMs);
              const retried = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
              if (retried) {
                postCancel = retried;
                break;
              }
            }
          }

          if (
            postCancel &&
            (postCancel.status === 'NEW' || postCancel.status === 'PARTIALLY_FILLED')
          ) {
            await sleep(isTestEnv ? 10 : 150);
            const retryCancelOk = await ctx.broker
              .cancelOrder(symbol, activePlaced.id, 'order')
              .catch(() => false);
            let retryVerify = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
            if (!retryVerify && !retryCancelOk) {
              await sleep(isTestEnv ? 10 : 300);
              retryVerify = await ctx.broker.getOrder(symbol, activePlaced.id).catch(() => null);
            }
            if (retryVerify) {
              postCancel = retryVerify;
            } else {
              cancelOk = retryCancelOk;
              postCancel = null;
            }
          }

          // P0 防双倍成交 / 幽灵 GTX：撤单失败且撤后回查仍为 null，或二次撤单后挂单仍未终结时，严禁假设 0 成交并回退市价兜底
          const stillLive =
            postCancel !== null &&
            (postCancel.status === 'NEW' || postCancel.status === 'PARTIALLY_FILLED');
          if ((!cancelOk && postCancel === null) || stillLive) {
            const unknownExecQty = Math.max(
              lastKnownExecQty,
              Number(postCancel?.executedQty ?? 0) || 0,
            );
            const unknownExecAvg =
              Number(postCancel?.avgPrice) > 0 ? Number(postCancel?.avgPrice) : lastKnownAvgPrice;
            const unknownStatus =
              postCancel?.status ?? (unknownExecQty > 0 ? 'PARTIALLY_FILLED' : 'NEW');
            const unknownFee =
              unknownExecQty > 0
                ? await ctx.feeForOrder(symbol, activePlaced.id).catch(() => 0)
                : 0;
            const ambiguousError = `${symbol} GTX 挂单撤后状态不明，为防双倍成交已中止市价兜底，待对账核实`;
            ctx.recordOrder({
              traderId: ctx.traderId,
              exchangeOrderId: activePlaced.id,
              clientOrderId: activeClientId,
              symbol,
              side: input.side,
              type: 'LIMIT',
              purpose: input.purpose,
              quantity: attemptQty,
              price: pegPrice,
              triggerPrice: null,
              status: unknownStatus,
              avgPrice: unknownExecQty > 0 ? unknownExecAvg : null,
              filledQty: unknownExecQty,
              fee: unknownFee,
              ...(input.purpose === 'entry' && unknownExecQty > 0
                ? { marginUsed: marginOf(unknownExecAvg, unknownExecQty, leverage) }
                : {}),
              raw: postCancel ?? lastKnownRaw,
              error: ambiguousError,
            });
            ctx.emit('warn', ambiguousError);
            throw new Error(ambiguousError);
          }

          const finalExecQty = Math.max(
            lastKnownExecQty,
            Number(postCancel?.executedQty ?? 0) || 0,
          );
          const finalExecAvg =
            Number(postCancel?.avgPrice) > 0 ? Number(postCancel?.avgPrice) : lastKnownAvgPrice;
          const finalStatus =
            postCancel?.status ??
            (finalExecQty >= attemptQty * (1 - 1e-6) ? 'FILLED' : 'CANCELED');
          const fee = finalExecQty > 0 ? await ctx.feeForOrder(symbol, activePlaced.id) : 0;

          ctx.recordOrder({
            traderId: ctx.traderId,
            exchangeOrderId: activePlaced.id,
            clientOrderId: activeClientId,
            symbol,
            side: input.side,
            type: 'LIMIT',
            purpose: input.purpose,
            quantity: attemptQty,
            price: pegPrice,
            triggerPrice: null,
            status: finalStatus,
            avgPrice: finalExecQty > 0 ? finalExecAvg : null,
            filledQty: finalExecQty,
            fee,
            ...(input.purpose === 'entry' && finalExecQty > 0
              ? { marginUsed: marginOf(finalExecAvg, finalExecQty, leverage) }
              : {}),
            raw: postCancel ?? lastKnownRaw,
          });

          if (finalExecQty > 0) {
            makerQty += finalExecQty;
            makerNotional += finalExecQty * finalExecAvg;
            makerFee += fee;
            remainingQty = Math.max(0, remainingQty - finalExecQty);
            if (!firstFilledOrderId) firstFilledOrderId = activePlaced.id;
            lastOrderId = activePlaced.id;
            lastStatus = finalStatus;
            lastRaw = postCancel ?? lastKnownRaw;
          } else if (aborted) {
            lastStatus = finalStatus;
          }
        }
      }

      if (aborted) {
        break;
      }

      if (remainingQty <= 1e-12 || roundOrderQty(ctx.registry, symbol, remainingQty) <= 0) {
        break;
      }

      if (attempt === 0 && !stopMakerAttempts) {
        const bboNext = await fetchLiveBbo(ctx, symbol, input.fallbackPrice);
        const nextPeg = bboNext
          ? computePassivePegPrice(ctx.registry, symbol, input.side, bboNext)
          : 0;
        const slipBps = adverseSlipBpsOf(input.side, initialRefPrice, nextPeg);
        if (
          nextPeg > 0 &&
          nextPeg !== pegPrice &&
          slipBps <= maxSlipBps &&
          canLegallyOrder(remainingQty, nextPeg)
        ) {
          currentPeg = nextPeg;
        } else {
          break;
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Step 3：确定性市价兜底（实盘与模拟盘共用；中止退出时绝不继续发市价单）    */
  /* ---------------------------------------------------------------------- */
  const fallbackQty = roundOrderQty(ctx.registry, symbol, remainingQty);
  if (fallbackQty > 0 && !aborted && !ctx.shouldAbort?.()) {
    const refPrice =
      (await ctx.broker.getMarkPrice(symbol).catch(() => 0)) ||
      (makerQty > 0 ? makerNotional / makerQty : input.fallbackPrice);
    const partialRemainderTooSmall =
      makerQty > 0 &&
      !input.reduceOnly &&
      minNotional > 0 &&
      refPrice > 0 &&
      fallbackQty * refPrice < minNotional;

    if (!partialRemainderTooSmall) {
      const marketClientId = makeClientId(`${prefix}mkt`, symbol);
      try {
        const placed = await ctx.broker.placeOrder({
          symbol,
          side: input.side,
          type: 'MARKET',
          quantity: fallbackQty,
          ...(input.reduceOnly ? { reduceOnly: true } : {}),
          clientOrderId: marketClientId,
        });
        const filled = await ctx.broker.waitForFill(placed);
        const mktFilledQty = filled.executedQty;
        const mktAvgPrice = filled.avgPrice > 0 ? filled.avgPrice : refPrice;
        const mktFee =
          mktFilledQty > 0
            ? ctx.isDryRun
              ? mktFilledQty * mktAvgPrice * takerFeeRate
              : await ctx.feeForOrder(symbol, filled.id)
            : 0;

        ctx.recordOrder({
          traderId: ctx.traderId,
          exchangeOrderId: filled.id,
          clientOrderId: marketClientId,
          symbol,
          side: input.side,
          type: 'MARKET',
          purpose: input.purpose,
          quantity: fallbackQty,
          price: null,
          triggerPrice: null,
          status: filled.status,
          avgPrice: mktFilledQty > 0 ? mktAvgPrice : null,
          filledQty: mktFilledQty,
          fee: mktFee,
          ...(input.purpose === 'entry' && mktFilledQty > 0
            ? { marginUsed: marginOf(mktAvgPrice, mktFilledQty, leverage) }
            : {}),
          raw: filled.raw,
        });

        if (mktFilledQty > 0) {
          takerQty += mktFilledQty;
          takerNotional += mktFilledQty * mktAvgPrice;
          takerFee += mktFee;
          if (!firstFilledOrderId) firstFilledOrderId = filled.id;
          lastOrderId = filled.id;
          lastStatus = filled.status;
          lastRaw = filled.raw;
        } else if (makerQty === 0) {
          lastOrderId = filled.id;
          lastStatus = filled.status;
          lastRaw = filled.raw;
        }
      } catch (error) {
        const errMsg = (error as Error).message;
        ctx.recordOrder({
          traderId: ctx.traderId,
          exchangeOrderId: null,
          clientOrderId: marketClientId,
          symbol,
          side: input.side,
          type: 'MARKET',
          purpose: input.purpose,
          quantity: fallbackQty,
          price: null,
          triggerPrice: null,
          status: 'REJECTED',
          avgPrice: null,
          filledQty: 0,
          error: errMsg,
        });
        // 开仓/加仓若已有 Maker 部分成交且市价兜底失败：按已成量返回让调用方立即挂止损（§2.6 零裸仓）
        if (makerQty > 0 && !input.reduceOnly) {
          ctx.emit(
            'warn',
            `${symbol} Maker 部分成交 ${makerQty} 后市价补单失败（${errMsg}），将按实成量立即建立保护单。`,
          );
        } else {
          throw error;
        }
      }
    }
  }

  const filledQty = makerQty + takerQty;
  const totalNotional = makerNotional + takerNotional;
  const avgPrice = filledQty > 0 ? totalNotional / filledQty : 0;
  const totalFee = makerFee + takerFee;
  const estimatedFeeSavedUsd =
    makerNotional > 0
      ? Math.max(0, makerNotional * Math.max(0, takerFeeRate - PAPER_MAKER_FEE_RATE))
      : 0;

  let outcome: SmartExecutionOutcome;
  if (makerQty > 0 && takerQty === 0) {
    outcome = makerQty >= input.quantity * (1 - 1e-6) ? 'maker_full' : 'maker_partial_only';
  } else if (makerQty > 0 && takerQty > 0) {
    outcome = 'maker_partial_plus_taker';
  } else {
    outcome = 'taker_fallback';
  }

  return {
    orderId: lastOrderId,
    firstFilledOrderId,
    filledQty,
    avgPrice,
    makerQty,
    takerQty,
    makerNotionalUsd: makerNotional,
    takerNotionalUsd: takerNotional,
    totalFee,
    estimatedFeeSavedUsd,
    outcome,
    status: filledQty > 0 ? 'FILLED' : lastStatus,
    raw: lastRaw,
  };
}
