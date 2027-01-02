/**
 * 止盈止损保护单与紧急平仓执行流（`packages/server/src/trader/protectionFlow.ts`）
 *
 * 从 `autoTrader.ts` 抽离的 11 个高内聚保护与应急平仓方法：
 * - `cancelSymbolOrdersRespectingPeersForTrader`：共享账户安全撤单（避免误杀同账户他机持仓单）
 * - `cancelAllProtectionForTrader`：同时扫描 Algo 与普通端点，按止损/止盈分类撤单并同步本地 orders
 * - `placeProtectionForTrader`：统一挂保护单入口（支持智能托管 Maker GTX→GTC 止盈与标准条件单）
 * - `replaceProtectionForTrader`：先撤旧再挂新，并同步写回本地保护单号
 * - `restoreProtectionForTrader`：撤单后下游失败时按本地价位恢复保护单（§2.6）
 * - `flattenAndBookForTrader`：保护单挂不上时立刻市价平仓并走统一入账口
 * - `executeAdjustForTrader`：模型调整止损/止盈（含只紧不松棘轮、tick 容差去重、失败回滚原止损）
 * - `hasLiveStopForTrader`：三态回查交易所活止损（`'yes' | 'no' | 'unknown'`）
 * - `emergencyFlattenForTrader`：紧急市价强平（含 -2022 干净对账、部分成交二次补平与余仓保护恢复）
 * - `trySettleImmediateMakerTpForTrader`：GTC 限价止盈挂单瞬间穿透成交时的立即结清
 * - `computeManagedWideTrailFloorsForTrader`：智能托管宽幅追踪地板计算
 */

import {
  exchangeErrorCode,
  isAiNative,
  isMomentumSniper,
  normalizeSymbol,
  usesManagedRadar,
  type CloseReason,
  type Decision,
  type ExecutionLogEntry,
  type MarketSnapshot,
  type OrderCancelSource,
  type PositionView,
  type StrategyConfig,
  type Trader,
} from '@aq/shared';
import type { ExchangePosition } from '../binance/broker.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type { BinanceAlgoOrderResponse, BinanceOrderResponse, BinanceUserTrade } from '../binance/types.js';
import { managedThesisStore } from '../managed/thesis.js';
import { resolveManagedBreakevenParams } from '../risk/breakeven.js';
import { isApprovedAdjust, type ManagedWideTrailFloor } from '../risk/engine.js';
import {
  orders as orderStore,
  positions as positionStore,
  TERMINAL_ORDER_STATUSES,
} from '../store/repositories.js';
import type { BrokerPort } from './brokerPort.js';
import { fallbackStopPrice, isProtectiveOrder } from './positionReconcile.js';
import {
  isNoPositionError,
  isPostOnlyRejectError,
  isReduceOnlyRejectError,
  makeClientId,
  type PlaceProtectionInput,
  type PlaceProtectionResult,
  type PositionRow,
  type RecordOrderInput,
  type TrySettleImmediateMakerTpInput,
} from './traderHelpers.js';

export interface ProtectionFlowContext {
  readonly traderId: number;
  readonly traderMode: Trader['mode'];
  readonly isDryRun: boolean;
  readonly broker: BrokerPort;
  readonly registry: SymbolRegistry;
  readonly lastManagedRadarBySymbol: ReadonlyMap<string, { atr15mPct?: number | null }>;
  readonly lastAtr15mBySymbol: ReadonlyMap<string, number>;
  effectiveConfig(): StrategyConfig;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  emitOnChange(
    key: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    stateKey?: string,
  ): void;
  recordOrder(input: RecordOrderInput): void;
  otherTraderOpenSymbolsOnAccount(): Set<string>;
  effectivePositions(symbol?: string): Promise<ExchangePosition[]>;
  feeForOrder(symbol: string, orderId: string): Promise<number>;
  settlementFeeOf(fills: readonly BinanceUserTrade[], symbol: string): number;
  dryRunRoundTripFee(exitPrice: number, quantity: number): { entryFee: number; exitFee: number };
  entryFeeExtra(entryFee: number | undefined): { entryFeeFallback: number } | undefined;
  bookClosedPosition(
    local: PositionRow,
    reason: CloseReason,
    exitPriceInput: number,
    exitFeeInput: number,
    closedAtInput?: string,
    extra?: { entryFeeFallback?: number; exitOrderId?: string | null },
  ): Promise<{ netPnl: number; grossPnl: number; exitPrice: number; quantity: number }>;
  bookVanishedPosition(local: PositionRow): Promise<void>;
  settleStaleOrders(
    onlySymbol?: string,
    options?: { ignoreGraceWindow?: boolean },
  ): Promise<number>;
  lastFillFor(
    symbol: string,
    position?: {
      side: 'long' | 'short';
      entryOrderId?: string | null;
      openedAt?: string | null;
      excludeOrderIds?: ReadonlySet<string> | readonly string[];
    },
  ): Promise<{ price: number; fee: number; orderId?: string | null }>;
  toPositionView(row: PositionRow, snapshots: Map<string, MarketSnapshot>): PositionView;
}

/** 同标的有其他机器人时，识别、复核与撤单必须使用相同的归属规则。 */
export function protectionOrderFilter(ctx: ProtectionFlowContext, symbol: string, newStopId?: string | null) {
  const shared = ctx.otherTraderOpenSymbolsOnAccount().has(symbol);
  const local = positionStore.getOpenBySymbol(ctx.traderId, symbol);
  const side = local ? (local.side === 'long' ? 'SELL' : 'BUY') : null;
  const stopIds = new Set<string>();
  const targetIds = new Set<string>();
  if (shared) {
    if (local?.stop_order_id) stopIds.add(local.stop_order_id);
    if (newStopId) stopIds.add(newStopId);
    if (local?.tp_order_id) targetIds.add(local.tp_order_id);
    for (const row of orderStore.unsettled(ctx.traderId, new Date(Date.now() + 60_000).toISOString())) {
      if (row.symbol !== symbol || !row.exchangeOrderId) continue;
      if (row.purpose === 'stop_loss') stopIds.add(row.exchangeOrderId);
      if (row.purpose === 'take_profit') targetIds.add(row.exchangeOrderId);
    }
  }
  return (o: BinanceAlgoOrderResponse | BinanceOrderResponse): boolean => {
    if (o.symbol && o.symbol !== symbol) return false;
    if (!isProtectiveOrder(o, side)) return false;
    if (!shared) return true;
    const id = String('algoId' in o ? o.algoId : o.orderId);
    const type = 'orderType' in o ? o.orderType : o.type;
    return type?.includes('STOP') ? stopIds.has(id) : targetIds.has(id);
  };
}

/** 仅撤本机保护单（当同账户他机也持有/挂单该标的时）或撤该标的全部挂单，避免误杀共享账户持仓单。 */
export async function cancelSymbolOrdersRespectingPeersForTrader(
  ctx: ProtectionFlowContext,
  symbol: string,
  cancelSource: OrderCancelSource,
  onWarn: (otherTraderOwns: boolean, message: string) => void,
): Promise<boolean> {
  if (!ctx.isDryRun && ctx.otherTraderOpenSymbolsOnAccount().has(symbol)) {
    try {
      // 共享账户只撤本机保护单，但逐张撤销失败必须向上传播。
      // 不得将交易所尚未确认撤销的保护单提前标记为已撤。
      await cancelAllProtectionForTrader(ctx, symbol, { stop: true, target: true }, true, cancelSource);
      return true;
    } catch (error) {
      onWarn(true, (error as Error).message);
      return false;
    }
  }
  try {
    await ctx.broker.cancelAllOrders(symbol);
    return true;
  } catch (error) {
    onWarn(false, (error as Error).message);
    return false;
  }
}

export async function cancelAllProtectionForTrader(
  ctx: ProtectionFlowContext,
  symbol: string,
  kinds: { stop: boolean; target: boolean },
  throwOnError = false,
  cancelSource: OrderCancelSource = 'system_guard',
): Promise<number> {
  if (ctx.isDryRun) {
    orderStore.cancelOpenProtectionBySymbol(ctx.traderId, symbol, kinds, cancelSource);
    return 0;
  }

  const isStopKind = (kind: string): boolean => kind.includes('STOP');
  const isTargetKind = (kind: string, reduceOnly?: boolean): boolean =>
    kind.includes('TAKE_PROFIT') || (kind === 'LIMIT' && reduceOnly === true);
  const wanted = (kind: string, reduceOnly?: boolean): boolean =>
    (kinds.stop && isStopKind(kind)) || (kinds.target && isTargetKind(kind, reduceOnly));
  const accepts = protectionOrderFilter(ctx, symbol);
  let cancelled = 0;
  let cancelledStop = 0;
  let cancelledTarget = 0;
  let failedStop = 0;
  let failedTarget = 0;
  const failures: string[] = [];
  try {
    const [regular, algo] = await Promise.all([
      ctx.broker.getOpenOrders(symbol),
      ctx.broker.getOpenAlgoOrders(symbol),
    ]);

    for (const order of algo) {
      const kind = String((order as { orderType?: string }).orderType ?? '');
      if (!wanted(kind)) continue;
      const id = String((order as { algoId?: string | number }).algoId ?? '');
      if (id === '') continue;
      if (!accepts(order)) continue;
      let errMsg: string | null = null;
      const ok = await ctx.broker.cancelOrder(symbol, id, 'algo').catch((err) => {
        errMsg = (err as Error)?.message ?? String(err);
        return false;
      });
      if (ok) {
        cancelled += 1;
        if (isStopKind(kind)) cancelledStop += 1;
        if (isTargetKind(kind)) cancelledTarget += 1;
      } else {
        if (isStopKind(kind)) failedStop += 1;
        if (isTargetKind(kind)) failedTarget += 1;
        failures.push(errMsg ? `撤销旧保护单 #${id} 失败（${errMsg}）` : `撤销旧保护单 #${id} 失败`);
      }
    }

    for (const order of regular) {
      const kind = String((order as { type?: string }).type ?? '');
      const reduceOnly = Boolean((order as { reduceOnly?: boolean }).reduceOnly);
      if (!wanted(kind, reduceOnly)) continue;
      const id = String((order as { orderId?: string | number }).orderId ?? '');
      if (id === '') continue;
      if (!accepts(order)) continue;
      let errMsg: string | null = null;
      const ok = await ctx.broker.cancelOrder(symbol, id, 'order').catch((err) => {
        errMsg = (err as Error)?.message ?? String(err);
        return false;
      });
      if (ok) {
        cancelled += 1;
        if (isStopKind(kind)) cancelledStop += 1;
        if (isTargetKind(kind, reduceOnly)) cancelledTarget += 1;
      } else {
        if (isStopKind(kind)) failedStop += 1;
        if (isTargetKind(kind, reduceOnly)) failedTarget += 1;
        failures.push(errMsg ? `撤销旧保护单 #${id} 失败（${errMsg}）` : `撤销旧保护单 #${id} 失败`);
      }
    }
  } catch (error) {
    if (throwOnError) throw error;
  }
  const localKinds = {
    stop: cancelledStop > 0 && failedStop === 0,
    target: cancelledTarget > 0 && failedTarget === 0,
  };
  if (localKinds.stop || localKinds.target) {
    orderStore.cancelOpenProtectionBySymbol(ctx.traderId, symbol, localKinds, cancelSource);
  }
  const dupeParts: string[] = [];
  if (cancelledStop > 1) dupeParts.push(`${cancelledStop} 张止损单`);
  if (cancelledTarget > 1) dupeParts.push(`${cancelledTarget} 张止盈单`);
  if (dupeParts.length > 0) {
    ctx.emitOnChange(
      `protection-dupes:${symbol}`,
      'warn',
      `${symbol} 上原本有 ${dupeParts.join('、')}同时存活，已一并撤掉后重挂 —— ` +
        '重复会让"止损上移"实际不生效（更差的那张可能先被触发）。',
    );
  }
  if (failures.length > 0 && throwOnError) {
    throw new Error(failures.join('；'));
  }
  return cancelled;
}

export interface PlaceProtectionOptions extends PlaceProtectionInput {
  /** 显式强制走 `LIMIT GTX`（被动 Maker，遇 `-5022` 回退 `GTC`），供 `momentum_sniper` 原生 45% Maker TP1 使用。 */
  forceMakerLimit?: boolean;
  /** 先挂新止损遇 `-4130` 触发预期回退时静默降级为 info，避免误报 error 告警。 */
  quietOnDuplicateStop?: boolean;
}

function isDuplicateConditionalStopError(message: string): boolean {
  return exchangeErrorCode(message) === '-4130' || /-4130\b/.test(message);
}

export async function placeProtectionForTrader(
  ctx: ProtectionFlowContext,
  input: PlaceProtectionOptions,
): Promise<PlaceProtectionResult | null> {
  const isStop = input.purpose === 'stop_loss';

  const useMakerTp =
    !isStop &&
    (usesManagedRadar(ctx.traderMode) || input.forceMakerLimit === true) &&
    input.quantity > 0;
  const roundMakerPrice = (raw: number): number => {
    if (typeof ctx.registry?.roundLimitPrice === 'function') {
      try {
        return ctx.registry.roundLimitPrice(input.symbol, raw, input.side === 'SELL' ? 'up' : 'down');
      } catch {
        return raw;
      }
    }
    return raw;
  };
  const makerLimitPrice = roundMakerPrice(input.triggerPrice);

  let lastClientOrderId = makeClientId(input.purpose, input.symbol);
  let lastAttemptType: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET' | 'LIMIT' = useMakerTp ? 'LIMIT' : input.type;
  try {
    if (!input.skipPreCancel) {
      await cancelAllProtectionForTrader(ctx, input.symbol, { stop: isStop, target: !isStop }, true);
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const clientOrderId = makeClientId(input.purpose, input.symbol);
      lastClientOrderId = clientOrderId;
      const isLimitMaker = useMakerTp && attempt <= 1;
      const attemptType: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET' | 'LIMIT' = isLimitMaker ? 'LIMIT' : input.type;
      lastAttemptType = attemptType;
      try {
        const placed = await ctx.broker.placeOrder(
          isLimitMaker
            ? {
                symbol: input.symbol,
                side: input.side,
                type: 'LIMIT',
                quantity: input.quantity,
                price: makerLimitPrice,
                reduceOnly: true,
                timeInForce: attempt === 0 ? 'GTX' : 'GTC',
                clientOrderId,
              }
            : {
                symbol: input.symbol,
                side: input.side,
                type: input.type,
                triggerPrice: input.triggerPrice,
                closePosition: true,
                workingType: 'MARK_PRICE',
                priceProtect: ctx.effectiveConfig().riskControl.priceProtectOnStop,
                clientOrderId,
              },
        );

        const authoritativeTrigger =
          !isLimitMaker
            ? (placed.triggerPrice !== undefined && Number.isFinite(placed.triggerPrice) && placed.triggerPrice > 0
                ? placed.triggerPrice
                : input.triggerPrice)
            : null;
        const authoritativePrice =
          isLimitMaker
            ? (placed.price !== undefined && Number.isFinite(placed.price) && placed.price > 0
                ? placed.price
                : makerLimitPrice)
            : null;

        if (isLimitMaker && placed.terminal && !(placed.executedQty > 0)) {
          if (attempt === 0) {
            throw new Error(
              `Post Only maker TP canceled immediately (${placed.status || 'CANCELED'})`,
            );
          }
          const terminalStatus = placed.status || 'CANCELED';
          ctx.recordOrder({
            traderId: input.traderId,
            exchangeOrderId: placed.id || null,
            clientOrderId,
            symbol: input.symbol,
            side: input.side,
            type: attemptType,
            purpose: input.purpose,
            quantity: input.quantity,
            price: authoritativePrice,
            triggerPrice: authoritativeTrigger,
            status: terminalStatus,
            avgPrice: null,
            filledQty: 0,
            raw: placed.raw,
            error: `Maker 止盈单被交易所直接终结（${terminalStatus}，成交量 0）`,
          });
          input.onFailure?.(`Maker 止盈被交易所直接终结（${terminalStatus}）`);
          return null;
        }

        const isFilledImmediately =
          isLimitMaker &&
          attempt > 0 &&
          (placed.status === 'FILLED' || (placed.terminal && placed.executedQty > 0));

        ctx.recordOrder({
          traderId: input.traderId,
          exchangeOrderId: placed.id,
          clientOrderId,
          symbol: input.symbol,
          side: input.side,
          type: attemptType,
          purpose: input.purpose,
          quantity: input.quantity,
          price: authoritativePrice,
          triggerPrice: authoritativeTrigger,
          status: placed.status,
          avgPrice: placed.avgPrice > 0 ? placed.avgPrice : null,
          filledQty: placed.executedQty > 0 ? placed.executedQty : 0,
          raw: placed.raw,
        });

        // 条件单即使有单号也可能已失效。保留真实回执，不把终态交给上层当作活止损。
        if (isStop && !ctx.isDryRun && (placed.terminal || placed.status !== 'NEW' || !placed.id)) {
          const reason = `${input.symbol} 止损未处于有效挂单状态（${placed.status}）。`;
          ctx.emit('error', reason);
          input.onFailure?.(reason);
          return null;
        }
        return {
          id: placed.id,
          triggerPrice: authoritativeTrigger,
          price: authoritativePrice,
          ...(isFilledImmediately
            ? {
                filledImmediately: true,
                executedQty: placed.executedQty > 0 ? placed.executedQty : input.quantity,
                avgPrice:
                  placed.avgPrice > 0
                    ? placed.avgPrice
                    : (authoritativePrice ?? input.triggerPrice),
              }
            : {}),
        };
      } catch (attemptError) {
        const msg = (attemptError as Error).message;
        const isPostOnlyReject = isLimitMaker && isPostOnlyRejectError(msg);
        if (isPostOnlyReject && attempt === 0) {
          ctx.emit(
            'info',
            `${input.symbol} 被动 Maker 止盈 ${makerLimitPrice} 触发 Post-Only 限制（-5022），自动回退 GTC LIMIT reduceOnly 兜底。`,
          );
          continue;
        }
        throw attemptError;
      }
    }
    return null;
  } catch (error) {
    const reason = (error as Error).message;
    const isNoPosition = isNoPositionError(reason);
    const isQuietDupStop =
      input.quietOnDuplicateStop === true && isStop && isDuplicateConditionalStopError(reason);
    if (!isQuietDupStop) {
      ctx.emit(
        isNoPosition ? 'warn' : 'error',
        `为 ${input.symbol} 挂 ${input.purpose === 'stop_loss' ? '止损' : '止盈'}（${lastAttemptType === 'LIMIT' ? `限价 ${makerLimitPrice}` : `触发价 ${input.triggerPrice}`}）失败：${reason}${isNoPosition ? '（交易所仓位可能已触发止盈/止损平仓）' : ''}`,
      );
    }
    input.onFailure?.(reason);
    ctx.recordOrder({
      traderId: input.traderId,
      exchangeOrderId: null,
      clientOrderId: lastClientOrderId,
      symbol: input.symbol,
      side: input.side,
      type: lastAttemptType,
      purpose: input.purpose,
      quantity: input.quantity,
      price: lastAttemptType === 'LIMIT' ? makerLimitPrice : null,
      triggerPrice: lastAttemptType === 'LIMIT' ? null : input.triggerPrice,
      status: 'REJECTED',
      avgPrice: null,
      filledQty: 0,
      error: reason,
    });
    return null;
  }
}

export async function trySettleImmediateMakerTpForTrader(
  ctx: ProtectionFlowContext,
  input: TrySettleImmediateMakerTpInput,
): Promise<{ settled: boolean; fillPrice: number; filledQty: number }> {
  const filledTpQty = input.tpRes.executedQty ?? input.expectedQty;
  const tpFillPrice = input.tpRes.avgPrice ?? input.tpRes.price ?? input.fallbackPrice;
  const liveAfterTp = !ctx.isDryRun
    ? await ctx.broker.getPositions(input.symbol).catch(() => null)
    : null;
  const isFlatNow =
    (liveAfterTp !== null && liveAfterTp.length === 0) ||
    filledTpQty >= input.expectedQty * (1 - 1e-4);
  if (!isFlatNow) {
    return { settled: false, fillPrice: tpFillPrice, filledQty: filledTpQty };
  }
  const traderId = ctx.traderId;
  if (input.cancelStopFirst) {
    await cancelAllProtectionForTrader(
      ctx,
      input.symbol,
      { stop: true, target: true },
      false,
      'system_reconcile',
    ).catch(() => undefined);
  }
  positionStore.setProtection(traderId, input.symbol, input.storedStop, null, null, null);
  const openNow = positionStore.getOpenBySymbol(traderId, input.symbol);
  if (openNow) {
    const tpFee = !ctx.isDryRun
      ? await ctx.feeForOrder(input.symbol, input.tpRes.id)
      : ctx.dryRunRoundTripFee(tpFillPrice, openNow.quantity).exitFee;
    const paperEntry = ctx.isDryRun
      ? ctx.dryRunRoundTripFee(openNow.entry_price, openNow.quantity).entryFee
      : undefined;
    await ctx.bookClosedPosition(
      openNow,
      'take_profit',
      tpFillPrice,
      tpFee,
      new Date().toISOString(),
      { ...ctx.entryFeeExtra(paperEntry), exitOrderId: input.tpRes.id },
    );
  }
  await ctx.settleStaleOrders(input.symbol, { ignoreGraceWindow: true }).catch(() => undefined);
  return { settled: true, fillPrice: tpFillPrice, filledQty: filledTpQty };
}

/**
 * 为 `momentum_sniper` 实盘挂出原生 45% `LIMIT GTX` `reduceOnly` Maker TP1 保护单（0ms 抓插针，费率 5bp → 2bp）：
 * - 严格 `skipPreCancel: true`，与既有的 `STOP_MARKET` SL 及 TP2 组成原生 3-Bracket，不误撤 SL / TP2；
 * - 模拟盘返回 `null`（由 `paperPositions.ts` 按 1s WS High/Low 区间与 2bp Maker 费率 1:1 精确结算，防 `staleOrders` 清理孤单）。
 */
export async function placeSniperMakerTp1ForTrader(
  ctx: ProtectionFlowContext,
  input: {
    symbol: string;
    side: 'long' | 'short';
    tp1Price: number;
    tp1Qty: number;
    traderId: number;
    onFailure?: (reason: string) => void;
  },
): Promise<PlaceProtectionResult | null> {
  if (ctx.isDryRun) return null;
  if (!(input.tp1Price > 0) || !(input.tp1Qty > 0)) return null;
  const exitSide: 'BUY' | 'SELL' = input.side === 'long' ? 'SELL' : 'BUY';
  return placeProtectionForTrader(ctx, {
    symbol: input.symbol,
    side: exitSide,
    type: 'TAKE_PROFIT_MARKET',
    triggerPrice: input.tp1Price,
    purpose: 'take_profit',
    traderId: input.traderId,
    quantity: input.tp1Qty,
    skipPreCancel: true,
    forceMakerLimit: true,
    onFailure: input.onFailure,
  });
}

export async function replaceProtectionForTrader(
  ctx: ProtectionFlowContext,
  input: {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    stop: number | null;
    target: number | null;
    traderId: number;
    preserveStop?: { stop: number | null; stopOrderId: string | null };
    preserveTarget?: { target: number | null; tpOrderId: string | null };
    /** 优先先挂新 `STOP_MARKET` 再撤旧单（零裸窗，撞 `-4130` 优雅回退先撤后挂）；`momentum_sniper` 默认开启。 */
    preferPlaceBeforeCancel?: boolean;
  },
): Promise<{
  stopPlaced: boolean;
  targetPlaced: boolean;
  settledImmediately?: boolean;
  failures: string[];
}> {
  const exitSide: 'BUY' | 'SELL' = input.side === 'long' ? 'SELL' : 'BUY';
  let stopOrderId: string | null = input.preserveStop?.stopOrderId ?? null;
  let tpOrderId: string | null = input.preserveTarget?.tpOrderId ?? null;
  let placedStopPrice: number | null = null;
  let placedTargetPrice: number | null = null;
  let keptUntouchedOldStop: { stop: number | null; stopOrderId: string | null } | null = null;
  const failures: string[] = [];

  const hasValidStop = input.stop !== null && Number.isFinite(input.stop) && input.stop > 0;
  const hasValidTarget = input.target !== null && Number.isFinite(input.target) && input.target > 0;
  const usePlaceBeforeCancel =
    !ctx.isDryRun && (input.preferPlaceBeforeCancel ?? isMomentumSniper(ctx.traderMode));

  if (hasValidStop) {
    const stopPrice = input.stop as number;
    if (usePlaceBeforeCancel) {
      const localBefore = positionStore.getOpenBySymbol(input.traderId, input.symbol);
      const accepts = protectionOrderFilter(ctx, input.symbol);
      const oldStops: Array<{ id: string; endpoint: 'algo' | 'order' }> = [];
      const seenOldIds = new Set<string>();
      try {
        const [openReg, openAlgo] = await Promise.all([
          ctx.broker.getOpenOrders(input.symbol).catch(() => []),
          ctx.broker.getOpenAlgoOrders(input.symbol).catch(() => []),
        ]);
        for (const order of openAlgo) {
          const kind = String((order as { orderType?: string }).orderType ?? '');
          const id = String((order as { algoId?: string | number }).algoId ?? '');
          if (id && kind.includes('STOP') && accepts(order) && !seenOldIds.has(id)) {
            seenOldIds.add(id);
            oldStops.push({ id, endpoint: 'algo' });
          }
        }
        for (const order of openReg) {
          const kind = String((order as { type?: string }).type ?? '');
          const id = String((order as { orderId?: string | number }).orderId ?? '');
          if (id && kind.includes('STOP') && accepts(order) && !seenOldIds.has(id)) {
            seenOldIds.add(id);
            oldStops.push({ id, endpoint: 'order' });
          }
        }
      } catch {
        /* 快照失败仍可尝试先挂新止损 */
      }

      const firstAttemptErrors: string[] = [];
      const firstRes = await placeProtectionForTrader(ctx, {
        symbol: input.symbol,
        side: exitSide,
        type: 'STOP_MARKET',
        triggerPrice: stopPrice,
        purpose: 'stop_loss',
        traderId: input.traderId,
        quantity: input.quantity,
        skipPreCancel: true,
        quietOnDuplicateStop: true,
        onFailure: (reason) => firstAttemptErrors.push(reason),
      }).catch((error) => {
        firstAttemptErrors.push((error as Error).message);
        return null;
      });

      if (firstRes?.id) {
        stopOrderId = firstRes.id;
        placedStopPrice = firstRes.triggerPrice ?? null;
        // 零裸窗：新止损已挂牢后再精准撤除旧止损单，绝不误伤刚挂好的新单
        for (const old of oldStops) {
          if (old.id === firstRes.id) continue;
          const cancelled = await ctx.broker
            .cancelOrder(input.symbol, old.id, old.endpoint)
            .catch(() => false);
          if (cancelled) {
            const oldRow = orderStore.findByExchangeOrderId(input.traderId, old.id);
            if (oldRow && !TERMINAL_ORDER_STATUSES.includes(oldRow.status)) {
              orderStore.update(oldRow.id, { status: 'CANCELED', cancelSource: 'system_guard' });
            }
          }
        }
      } else if (firstAttemptErrors.some((msg) => isDuplicateConditionalStopError(msg))) {
        ctx.emit(
          'info',
          `${input.symbol} 先挂新止损触及交易所 -4130 单止损槽位限制，优雅回退至先撤旧再挂新。`,
        );
        const fallbackRes = await placeProtectionForTrader(ctx, {
          symbol: input.symbol,
          side: exitSide,
          type: 'STOP_MARKET',
          triggerPrice: stopPrice,
          purpose: 'stop_loss',
          traderId: input.traderId,
          quantity: input.quantity,
          skipPreCancel: false,
          onFailure: (reason) => failures.push(`止损：${reason}`),
        }).catch((error) => {
          failures.push(`止损：${(error as Error).message}`);
          return null;
        });
        stopOrderId = fallbackRes?.id ?? null;
        placedStopPrice = fallbackRes?.triggerPrice ?? null;
      } else {
        for (const reason of firstAttemptErrors) failures.push(`止损：${reason}`);
        stopOrderId = null;
        placedStopPrice = null;
        if (oldStops.length > 0 && localBefore?.stop_order_id) {
          // 旧止损从未被撤销，保留本地原有保护记录防失真
          keptUntouchedOldStop = {
            stop: localBefore.stop_loss,
            stopOrderId: localBefore.stop_order_id,
          };
        }
      }
    } else {
      const stopRes = await placeProtectionForTrader(ctx, {
        symbol: input.symbol,
        side: exitSide,
        type: 'STOP_MARKET',
        triggerPrice: stopPrice,
        purpose: 'stop_loss',
        traderId: input.traderId,
        quantity: input.quantity,
        onFailure: (reason) => failures.push(`止损：${reason}`),
      }).catch((error) => {
        failures.push(`止损：${(error as Error).message}`);
        return null;
      });
      stopOrderId = stopRes?.id ?? null;
      placedStopPrice = stopRes?.triggerPrice ?? null;
    }
  }
  if (hasValidTarget) {
    const targetPrice = input.target as number;
    const tpRes = await placeProtectionForTrader(ctx, {
      symbol: input.symbol,
      side: exitSide,
      type: 'TAKE_PROFIT_MARKET',
      triggerPrice: targetPrice,
      purpose: 'take_profit',
      traderId: input.traderId,
      quantity: input.quantity,
      onFailure: (reason) => failures.push(`止盈：${reason}`),
    }).catch((error) => {
      failures.push(`止盈：${(error as Error).message}`);
      return null;
    });
    if (tpRes?.filledImmediately) {
      const storedStopForSettle = hasValidStop
        ? (stopOrderId ? (placedStopPrice ?? input.stop) : (keptUntouchedOldStop?.stop ?? null))
        : (input.preserveStop?.stop ?? null);
      const immediate = await trySettleImmediateMakerTpForTrader(ctx, {
        symbol: input.symbol,
        tpRes,
        expectedQty: input.quantity,
        storedStop: storedStopForSettle,
        cancelStopFirst: Boolean(stopOrderId || keptUntouchedOldStop?.stopOrderId),
        fallbackPrice: targetPrice,
      });
      if (immediate.settled) {
        return {
          stopPlaced: true,
          targetPlaced: true,
          settledImmediately: true,
          failures,
        };
      }
    }
    tpOrderId = tpRes && !tpRes.filledImmediately ? tpRes.id : null;
    placedTargetPrice =
      tpRes && !tpRes.filledImmediately
        ? (tpRes.price ?? tpRes.triggerPrice ?? targetPrice)
        : null;
  }

  const storedStop = hasValidStop
    ? (stopOrderId ? (placedStopPrice ?? input.stop) : (keptUntouchedOldStop?.stop ?? null))
    : (input.preserveStop?.stop ?? null);
  const storedStopOrderId = hasValidStop
    ? (stopOrderId ?? keptUntouchedOldStop?.stopOrderId ?? null)
    : (input.preserveStop?.stopOrderId ?? null);
  const storedTarget = hasValidTarget
    ? (tpOrderId ? (placedTargetPrice ?? input.target) : null)
    : (input.preserveTarget?.target ?? null);

  positionStore.setProtection(
    input.traderId,
    input.symbol,
    storedStop,
    storedTarget,
    storedStopOrderId,
    tpOrderId,
  );

  return {
    stopPlaced: Boolean(stopOrderId),
    targetPlaced: Boolean(tpOrderId),
    settledImmediately: false,
    failures,
  };
}

export async function restoreProtectionForTrader(
  ctx: ProtectionFlowContext,
  local: {
    symbol: string;
    side: string;
    quantity: number;
    stop_loss: number | null;
    take_profit: number | null;
  },
  traderId: number,
  symbol: string,
): Promise<void> {
  await replaceProtectionForTrader(ctx, {
    symbol,
    side: local.side === 'long' ? 'long' : 'short',
    quantity: local.quantity,
    stop: local.stop_loss,
    target: local.take_profit,
    traderId,
  }).catch((error) => {
    ctx.emit(
      'error',
      `${symbol} 恢复保护单失败（${(error as Error).message}）—— 该仓位目前可能没有止损，请检查。`,
    );
  });
}

export async function flattenAndBookForTrader(
  ctx: ProtectionFlowContext,
  symbol: string,
  quantity: number,
  side: 'long' | 'short',
  traderId: number,
  _fallbackPrice: number,
): Promise<void> {
  const exitSide: 'BUY' | 'SELL' = side === 'long' ? 'SELL' : 'BUY';
  const flatten = await emergencyFlattenForTrader(ctx, symbol, quantity, exitSide, traderId).catch(
    () => null,
  );
  const still = positionStore.getOpenBySymbol(traderId, symbol);
  if (still && flatten) {
    await ctx.bookClosedPosition(
      still,
      'protection_unavailable',
      flatten.avgPrice,
      flatten.fee,
      new Date().toISOString(),
      ctx.entryFeeExtra(flatten.entryFee),
    );
  } else if (still) {
    ctx.emit(
      'warn',
      `${symbol} 的紧急平仓未获确认，本轮不记账（本地持仓保留），交给下一轮对账处理。`,
    );
  }
}

export async function hasLiveStopForTrader(
  ctx: ProtectionFlowContext,
  symbol: string,
  expectedStop: number | null,
  newStopId?: string | null,
): Promise<'yes' | 'no' | 'unknown'> {
  const accepts = protectionOrderFilter(ctx, symbol, newStopId);
  return ctx.broker
    .getOpenAlgoOrders(symbol)
    .then((orders): 'yes' | 'no' => {
      const found = orders.some((o) => {
        const kind = String((o as { orderType?: string }).orderType ?? '');
        if (!kind.includes('STOP') || !accepts(o)) return false;
        const trigger = Number((o as { triggerPrice?: string | number }).triggerPrice ?? 0);
        if (!(trigger > 0)) return false;
        if (expectedStop === null) return true;
        const symInfo =
          typeof ctx.registry?.get === 'function' ? ctx.registry.get(symbol) : undefined;
        const tick = symInfo && Number.isFinite(symInfo.tickSize) && symInfo.tickSize > 0 ? symInfo.tickSize : 0;
        let targetStop = expectedStop;
        if (tick > 0 && typeof ctx.registry?.roundPriceValue === 'function') {
          try {
            targetStop = ctx.registry.roundPriceValue(symbol, expectedStop, 'nearest');
          } catch {
            targetStop = expectedStop;
          }
        }
        const tol = Math.max(tick * 1.5, expectedStop * 5e-4, 1e-9);
        return Math.abs(trigger - targetStop) <= tol || Math.abs(trigger - expectedStop) <= tol;
      });
      return found ? 'yes' : 'no';
    })
    .catch((): 'unknown' => 'unknown');
}

/**
 * 批撤非原子：止损已撤、止盈撤失败也会抛错。此时放弃原操作，
 * 先查实有无本机止损；只补缺失的止损，不再撤单或覆盖仍在场的止盈。
 */
export async function recoverStopAfterCancelFailure(
  ctx: ProtectionFlowContext,
  local: PositionRow,
): Promise<string> {
  if (ctx.isDryRun) return '模拟仓沿用本地保护位。';
  const { symbol, stop_loss: stop, stop_order_id: oldId } = local;
  const warnUnknown = (reason: string) => {
    const detail = `${symbol} ${reason}，无法确认止损保护，请立即核查交易所。`;
    ctx.emit('error', detail);
    return detail;
  };
  let state = await hasLiveStopForTrader(ctx, symbol, null);
  if (state !== 'yes' && oldId) {
    const previous = await ctx.broker.getAlgoOrder(oldId).catch(() => null);
    if (previous && previous !== 'not-found' && previous.algoStatus === 'NEW' &&
        previous.orderType?.includes('STOP') && Number(previous.triggerPrice) > 0 &&
        protectionOrderFilter(ctx, symbol)(previous)) {
      state = 'yes';
    } else if (previous === 'not-found' || (previous && previous.algoStatus !== 'NEW')) {
      state = 'no';
    }
  }
  if (state === 'yes') return '已回查确认本机止损仍在。';
  if (state === 'unknown') return warnUnknown('撤单后回查失败');

  const positions = await ctx.effectivePositions(symbol).catch(() => null);
  if (positions?.length === 0) {
    await ctx.bookVanishedPosition(local);
    await ctx.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
    return '交易所已空仓，已转入平仓对账。';
  }
  const live = positions?.find((p) => p.symbol === symbol && p.side === local.side && p.quantity > 0);
  if (positions && !live) return warnUnknown('持仓方向或数量与本地不符');
  const quantity = live ? Math.min(local.quantity, live.quantity) : local.quantity;
  const mark = live?.markPrice ?? 0;
  const isLong = local.side === 'long';
  if (stop !== null && stop > 0 && (mark <= 0 || (isLong ? stop < mark : stop > mark))) {
    const restored = await placeProtectionForTrader(ctx, {
      traderId: ctx.traderId, symbol, quantity, side: isLong ? 'SELL' : 'BUY',
      type: 'STOP_MARKET', purpose: 'stop_loss', triggerPrice: stop, skipPreCancel: true,
    });
    // 给交易所挂单列表短暂同步时间；回执丢失或单号冲突时也要核实是否已有止损。
    const price = restored?.triggerPrice ?? stop;
    const check = () => hasLiveStopForTrader(ctx, symbol, restored ? price : null, restored?.id);
    let confirmed = await check();
    if (confirmed === 'no' && restored) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      confirmed = await check();
    }
    if (restored && confirmed !== 'no') {
      positionStore.setProtection(ctx.traderId, symbol, price, local.take_profit, restored.id, local.tp_order_id);
      await ctx.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
      if (confirmed === 'unknown') return warnUnknown('止损补挂已受理但回查失败');
      ctx.emit('warn', `${symbol} 撤单部分失败，已补回原止损 ${price}。`);
      return '已补回原止损。';
    }
    if (restored) confirmed = await hasLiveStopForTrader(ctx, symbol, null, restored.id);
    if (confirmed === 'yes') return '已回查确认本机止损仍在。';
    if (confirmed === 'unknown') return warnUnknown('止损补挂结果未知');
  }
  if (!live) return warnUnknown('止损缺失且持仓读取失败');
  if (!ctx.effectiveConfig().riskControl.requireStopLoss && stop === null) return '未设置止损。';
  ctx.emit('error', `${symbol} 撤单失败后已确认止损缺失且无法恢复，尝试紧急平仓。`);
  await flattenAndBookForTrader(ctx, symbol, quantity, isLong ? 'long' : 'short', ctx.traderId, mark);
  return positionStore.getOpenBySymbol(ctx.traderId, symbol)
    ? '紧急平仓未确认，请立即核查交易所。'
    : '止损无法恢复，已紧急平仓。';
}

export async function executeAdjustForTrader(
  ctx: ProtectionFlowContext,
  decision: Decision,
): Promise<ExecutionLogEntry> {
  const traderId = ctx.traderId;
  const local = positionStore.getOpenBySymbol(traderId, decision.symbol);

  if (!local) {
    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'failed',
      detail: `${decision.symbol} 没有持仓，无法调整保护位。`,
    };
  }

  let newStop =
    decision.stopLoss !== null && Number.isFinite(decision.stopLoss) && decision.stopLoss > 0
      ? decision.stopLoss
      : null;
  const newTarget =
    decision.takeProfit !== null && Number.isFinite(decision.takeProfit) && decision.takeProfit > 0
      ? decision.takeProfit
      : null;
  const prevStop = local.stop_loss;
  const prevTarget =
    local.take_profit !== null && Number.isFinite(local.take_profit) && local.take_profit > 0
      ? local.take_profit
      : null;
  const entryPrice = local.entry_price;

  if (newStop === null && newTarget === null) {
    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'skipped',
      detail: '既没给止损也没给止盈，没有可执行的变化。',
    };
  }

  /*
   * 常规模式（strategy / ai_managed / quant）执行层强制只紧不松棘轮；
   * `ai_native` 模式经 `RiskEngine.reviewAdjust` 审核放行（已校验 ≤5% 单笔 / ≤20% 总风险 / ≥2.5×SL 强平距）
   * 的安全带内小幅放宽允许执行（未经 RiskEngine 标记 `isApprovedAdjust` 的直调仍受棘轮保护）。
   */
  const allowApprovedAiNativeWiden = isAiNative(ctx.traderMode) && isApprovedAdjust(decision);
  if (
    !allowApprovedAiNativeWiden &&
    newStop !== null &&
    prevStop !== null &&
    Number.isFinite(prevStop) &&
    prevStop > 0
  ) {
    const isLongPos = local.side === 'long';
    const loosened = isLongPos ? newStop < prevStop - 1e-12 : newStop > prevStop + 1e-12;
    if (loosened) {
      const targetUnchanged =
        newTarget === null ||
        (prevTarget !== null && Number.isFinite(prevTarget) && Math.abs(newTarget - prevTarget) <= 1e-12);
      if (targetUnchanged) {
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'rejected',
          detail: `执行层只紧不松棘轮拦截：${decision.symbol} ${isLongPos ? '多头' : '空头'}当前止损 ${prevStop}，拒绝倒松至 ${newStop}。`,
          previousStopLoss: prevStop,
          previousTakeProfit: prevTarget,
          entryPrice,
        };
      }
      ctx.emit(
        'warn',
        `${decision.symbol} 调整止损（${newStop}）比本地已有止损（${prevStop}）更松，棘轮兜底保持原止损 ${prevStop} 仅继续更新止盈。`,
      );
      newStop = prevStop;
    }
  }

  const livePositions = await ctx.effectivePositions(local.symbol).catch(() => null);
  if (livePositions !== null && livePositions.length === 0) {
    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'skipped',
      detail:
        `${decision.symbol} 在交易所侧已经没有持仓（可能刚被平掉）—— ` +
        '不需要调整保护位，也**不会**留下无保护敞口；本地记录交给对账结清。',
    };
  }

  const exitSide: 'BUY' | 'SELL' = local.side === 'long' ? 'SELL' : 'BUY';

  let skipStop = isApprovedAdjust(decision) && decision.stopChanged === false && Boolean(local.stop_order_id);
  let skipTarget = isApprovedAdjust(decision) && decision.targetChanged === false && Boolean(local.tp_order_id);
  let liveStopId: string | null = null;
  let liveStopPrice: number | null = null;
  let liveTargetId: string | null = null;
  let liveTargetPrice: number | null = null;

  if (!ctx.isDryRun) {
    const [openAlgos, openRegular] = await Promise.all([
      ctx.broker.getOpenAlgoOrders(decision.symbol).catch(() => null),
      ctx.broker.getOpenOrders(decision.symbol).catch(() => null),
    ]);
    const tick = ctx.registry?.get(decision.symbol)?.tickSize ?? 0;
    const accepts = protectionOrderFilter(ctx, decision.symbol);

    if (openAlgos) {
      const liveStop = openAlgos.find((o) =>
        accepts(o) && String(o.orderType ?? '').includes('STOP'),
      );
      if (liveStop) {
        const trig = Number((liveStop as { triggerPrice?: string | number }).triggerPrice ?? 0);
        if (trig > 0) {
          liveStopPrice = trig;
          liveStopId = String((liveStop as { algoId?: string | number }).algoId ?? '') || null;
        }
      }
    }

    const liveTpAlgo = openAlgos?.find((o) =>
      accepts(o) && String(o.orderType ?? '').includes('TAKE_PROFIT'),
    );
    const liveTpReg = openRegular?.find((o) => {
      const kind = String((o as { type?: string }).type ?? '');
      const reduceOnly = Boolean((o as { reduceOnly?: boolean }).reduceOnly);
      return kind === 'LIMIT' && reduceOnly && accepts(o);
    });
    if (liveTpAlgo) {
      const trig = Number((liveTpAlgo as { triggerPrice?: string | number }).triggerPrice ?? 0);
      if (trig > 0) {
        liveTargetPrice = trig;
        liveTargetId = String((liveTpAlgo as { algoId?: string | number }).algoId ?? '') || null;
      }
    } else if (liveTpReg) {
      const lim = Number((liveTpReg as { price?: string | number }).price ?? 0);
      const origQty = Number((liveTpReg as { origQty?: string | number }).origQty ?? 0);
      const qtyMatches = origQty <= 0 || Math.abs(origQty - local.quantity) <= local.quantity * 1e-4;
      if (lim > 0 && qtyMatches) {
        liveTargetPrice = lim;
        liveTargetId = String((liveTpReg as { orderId?: string | number }).orderId ?? '') || null;
      }
    }

    if (openAlgos !== null && liveStopId === null) {
      skipStop = false;
    }
    if (openAlgos !== null && openRegular !== null && liveTargetId === null && newTarget !== null) {
      skipTarget = false;
    }

    if (newStop !== null && liveStopPrice !== null && liveStopPrice > 0) {
      const tol = Math.max(tick * 0.51, liveStopPrice * 5e-5, 1e-12);
      if (Math.abs(newStop - liveStopPrice) <= tol) {
        skipStop = true;
      }
    }
    if (newTarget !== null && liveTargetPrice !== null && liveTargetPrice > 0) {
      const tol = Math.max(tick * 0.51, liveTargetPrice * 5e-5, 1e-12);
      if (Math.abs(newTarget - liveTargetPrice) <= tol) {
        skipTarget = true;
      }
    }

    const stopDone = newStop === null || skipStop;
    const targetDone = newTarget === null || skipTarget;
    if (stopDone && targetDone) {
      const keptStop = newStop !== null && liveStopPrice !== null ? liveStopPrice : local.stop_loss;
      const keptStopId = newStop !== null && liveStopId ? liveStopId : local.stop_order_id;
      const keptTarget = newTarget !== null && liveTargetPrice !== null ? liveTargetPrice : local.take_profit;
      const keptTargetId = newTarget !== null && liveTargetId ? liveTargetId : local.tp_order_id;
      if (
        keptStop !== local.stop_loss ||
        keptStopId !== local.stop_order_id ||
        keptTarget !== local.take_profit ||
        keptTargetId !== local.tp_order_id
      ) {
        positionStore.setProtection(
          traderId,
          decision.symbol,
          keptStop,
          keptTarget,
          keptStopId,
          keptTargetId,
        );
      }
      return {
        action: decision.action,
        symbol: decision.symbol,
        status: 'ok',
        detail: '保护位未发生实质变化（差异在 tick 容差内），已跳过撤单并保留现有挂单。',
        previousStopLoss: prevStop,
        previousTakeProfit: prevTarget,
        entryPrice,
      };
    }
  }

  const cancelStop = newStop !== null && !skipStop;
  const cancelTarget = newTarget !== null && !skipTarget;
  try {
    if (cancelStop || cancelTarget) {
      await cancelAllProtectionForTrader(
        ctx,
        decision.symbol,
        { stop: cancelStop, target: cancelTarget },
        true,
        'model_adjust',
      );
    }
  } catch (error) {
    const why = (error as Error).message;
    const recovery = cancelStop ? await recoverStopAfterCancelFailure(ctx, local) : '本次仅调整止盈。';
    ctx.emit('warn', `${decision.symbol} 调整保护位时撤旧单失败（${why}）。${recovery}`);
    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'failed',
      detail: `撤旧保护单失败，已放弃本次调整（${why}）。${recovery}`,
    };
  }

  let stopOrderId: string | null = skipStop ? (liveStopId ?? local.stop_order_id) : null;
  let effectiveStop: number | null = skipStop ? (liveStopPrice ?? newStop) : newStop;
  let restoredPrevStop = false;
  let tpOrderId: string | null = skipTarget ? (liveTargetId ?? local.tp_order_id) : null;
  let effectiveTarget: number | null = skipTarget ? (liveTargetPrice ?? newTarget) : newTarget;
  const placed: string[] = [];
  const failed: string[] = [];

  if (newStop !== null && skipStop) {
    placed.push(`止损 ${effectiveStop}（保留现有挂单）`);
  } else if (newStop !== null) {
    const stopRes = await placeProtectionForTrader(ctx, {
      symbol: decision.symbol,
      side: exitSide,
      type: 'STOP_MARKET',
      triggerPrice: newStop,
      purpose: 'stop_loss',
      traderId,
      quantity: local.quantity,
      skipPreCancel: true,
      onFailure: (reason) => failed.push(`止损：${reason}`),
    }).catch((error) => {
      failed.push(`止损：${(error as Error).message}`);
      return null;
    });
    if (stopRes) {
      stopOrderId = stopRes.id;
      effectiveStop = stopRes.triggerPrice ?? newStop;
      if (prevStop !== null && Number.isFinite(prevStop) && prevStop > 0) {
        const delta = effectiveStop - prevStop;
        const pct = (delta / prevStop) * 100;
        if (Math.abs(delta) <= 1e-12) {
          placed.push(`止损 ${effectiveStop}（维持不变）`);
        } else {
          const sign = delta > 0 ? '+' : '';
          placed.push(`止损 ${prevStop} → ${effectiveStop}（${sign}${Number(delta.toPrecision(4))} / ${sign}${pct.toFixed(2)}%）`);
        }
      } else {
        placed.push(`止损 ${effectiveStop}`);
      }
    } else if (prevStop !== null && Number.isFinite(prevStop) && prevStop > 0) {
      const markNow = await ctx.broker.getMarkPrice(decision.symbol).catch(() => 0);
      const prevStopSafe =
        markNow <= 0 ||
        (typeof ctx.registry?.isValidTrigger === 'function'
          ? ctx.registry.isValidTrigger(prevStop, 'STOP_MARKET', exitSide, markNow)
          : local.side === 'long'
            ? prevStop < markNow
            : prevStop > markNow);
      if (prevStopSafe) {
        const restoredRes = await placeProtectionForTrader(ctx, {
          symbol: decision.symbol,
          side: exitSide,
          type: 'STOP_MARKET',
          triggerPrice: prevStop,
          purpose: 'stop_loss',
          traderId,
          quantity: local.quantity,
          skipPreCancel: true,
          onFailure: (reason) => failed.push(`恢复原止损：${reason}`),
        }).catch(() => null);
        if (restoredRes) {
          stopOrderId = restoredRes.id;
          effectiveStop = restoredRes.triggerPrice ?? prevStop;
          restoredPrevStop = true;
          ctx.emit(
            'warn',
            `${decision.symbol} 新止损挂单失败，已自动恢复原安全侧止损 ${effectiveStop}，仓位受保护未触发强平。`,
          );
        }
      }
    }
  }

  if (newTarget !== null && skipTarget) {
    placed.push(`止盈 ${effectiveTarget}（保留现有挂单）`);
  } else if (newTarget !== null) {
    const tpRes = await placeProtectionForTrader(ctx, {
      symbol: decision.symbol,
      side: exitSide,
      type: 'TAKE_PROFIT_MARKET',
      triggerPrice: newTarget,
      purpose: 'take_profit',
      traderId,
      quantity: local.quantity,
      skipPreCancel: true,
      onFailure: (reason) => failed.push(`止盈：${reason}`),
    }).catch((error) => {
      failed.push(`止盈：${(error as Error).message}`);
      return null;
    });
    if (tpRes?.filledImmediately) {
      const immediate = await trySettleImmediateMakerTpForTrader(ctx, {
        symbol: decision.symbol,
        tpRes,
        expectedQty: local.quantity,
        storedStop: stopOrderId ? (effectiveStop ?? newStop) : local.stop_loss,
        cancelStopFirst: true,
        fallbackPrice: newTarget,
      });
      if (immediate.settled) {
        return {
          action: decision.action,
          symbol: decision.symbol,
          status: 'ok',
          detail: `止盈调整以 GTC 限价立即成交 @ ${immediate.fillPrice}（${immediate.filledQty}），已直接按止盈平仓结清（不写入失效止盈单号或误强平）。`,
          previousStopLoss: prevStop,
          previousTakeProfit: prevTarget,
          entryPrice,
        };
      }
      tpOrderId = null;
      effectiveTarget = null;
      placed.push(`止盈部分立即成交 @ ${immediate.fillPrice}`);
    } else if (tpRes) {
      tpOrderId = tpRes.id;
      effectiveTarget = tpRes.price ?? tpRes.triggerPrice ?? newTarget;
      if (prevTarget !== null && Number.isFinite(prevTarget) && prevTarget > 0) {
        const delta = effectiveTarget - prevTarget;
        const pct = (delta / prevTarget) * 100;
        if (Math.abs(delta) <= 1e-12) {
          placed.push(`止盈 ${effectiveTarget}（维持不变）`);
        } else {
          const sign = delta > 0 ? '+' : '';
          placed.push(`止盈 ${prevTarget} → ${effectiveTarget}（${sign}${Number(delta.toPrecision(4))} / ${sign}${pct.toFixed(2)}%）`);
        }
      } else {
        placed.push(`止盈 ${effectiveTarget}`);
      }
    }
  }

  const survivingStop =
    newStop !== null ? (stopOrderId ? effectiveStop : local.stop_loss) : local.stop_loss;
  const expectedStopOrderId = newStop !== null ? stopOrderId : local.stop_order_id;
  let protectionState: 'yes' | 'no' | 'unknown' = ctx.isDryRun
    ? survivingStop !== null && survivingStop > 0
      ? 'yes'
      : 'no'
    : await hasLiveStopForTrader(ctx, decision.symbol, survivingStop ?? null, expectedStopOrderId);

  if (protectionState === 'no' && !ctx.isDryRun && newStop !== null && stopOrderId !== null) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    protectionState = await hasLiveStopForTrader(ctx, decision.symbol, survivingStop ?? null, expectedStopOrderId);
  }

  if (protectionState === 'unknown' && expectedStopOrderId !== null) {
    ctx.emit(
      'warn',
      `${decision.symbol} 调整保护位后回查交易所止损遇到临时异常（unknown），但已拿到有效止损单号 ${expectedStopOrderId}，保留仓位不强平。`,
    );
  }

  const mustFlatten =
    protectionState === 'no' ||
    (protectionState === 'unknown' && expectedStopOrderId === null);

  if (mustFlatten) {
    ctx.emit(
      'error',
      `${decision.symbol} 调整保护位后没有有效的止损，为避免留下无保护的敞口，立即平仓。`,
    );
    const flatten = await emergencyFlattenForTrader(
      ctx,
      decision.symbol,
      local.quantity,
      exitSide,
      traderId,
    ).catch(() => null);
    const still = positionStore.getOpenBySymbol(traderId, decision.symbol);
    if (still && flatten) {
      await ctx.bookClosedPosition(
        still,
        'protection_unavailable',
        flatten.avgPrice,
        flatten.fee,
        new Date().toISOString(),
        ctx.entryFeeExtra(flatten.entryFee),
      );
    } else if (still) {
      ctx.emit(
        'warn',
        `${decision.symbol} 的紧急平仓未获确认，本轮不记账（本地持仓保留），交给下一轮对账处理。`,
      );
    }
    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'failed',
      detail: `新保护单没挂上（拟设止损=${String(newStop)}、止盈=${String(newTarget)}；${failed.join('、') || '没有挂单尝试'}），已按 §2.6 立即平仓，不留无保护敞口。`,
    };
  }

  const storedStop =
    newStop !== null
      ? (stopOrderId ? (effectiveStop ?? newStop) : local.stop_loss)
      : local.stop_loss;
  const storedStopOrderId =
    newStop !== null ? stopOrderId : local.stop_order_id;
  const storedTarget =
    newTarget !== null
      ? (tpOrderId ? (effectiveTarget ?? newTarget) : null)
      : prevTarget;
  const storedTpOrderId =
    newTarget !== null
      ? tpOrderId
      : (prevTarget !== null ? local.tp_order_id : null);
  positionStore.setProtection(
    traderId,
    decision.symbol,
    storedStop,
    storedTarget,
    storedStopOrderId,
    storedTpOrderId,
  );

  if (failed.length > 0 || restoredPrevStop) {
    return {
      action: decision.action,
      symbol: decision.symbol,
      status: 'failed',
      detail: restoredPrevStop
        ? `${failed.join('、')}（已保留/恢复原安全侧止损 ${storedStop}，仓位未强平${placed.length > 0 ? `；已挂：${placed.join('、')}` : ''}）。`
        : `${failed.join('、')} 没挂上（已挂：${placed.join('、')}）。`,
      previousStopLoss: prevStop,
      previousTakeProfit: prevTarget,
      entryPrice,
    };
  }

  return {
    action: decision.action,
    symbol: decision.symbol,
    status: 'ok',
    detail: `已调整保护位：${placed.join('、')}。`,
    previousStopLoss: prevStop,
    previousTakeProfit: prevTarget,
    entryPrice,
  };
}

export async function emergencyFlattenForTrader(
  ctx: ProtectionFlowContext,
  symbol: string,
  quantity: number,
  side: 'BUY' | 'SELL',
  traderId: number,
  context: 'manual' | 'protection_failure' = 'protection_failure',
): Promise<{ avgPrice: number; fee: number; entryFee?: number } | null> {
  let totalFilled = 0;
  let weightedNotional = 0;
  let totalFee = 0;
  let totalEntryFee: number | undefined;
  let lastAvgPrice = 0;
  let targetQty = quantity;

  try {
    if (!ctx.isDryRun) {
      const livePositions = await ctx.broker.getPositions(symbol).catch(() => null);
      if (livePositions !== null && livePositions.length === 0) {
        const local = positionStore.getOpenBySymbol(traderId, symbol);
        if (local) {
          await ctx.bookVanishedPosition(local);
          await ctx.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
        }
        const fill = await ctx.lastFillFor(
          symbol,
          local
            ? {
                side: local.side === 'short' ? 'short' : 'long',
                entryOrderId: local.entry_order_id,
                openedAt: local.opened_at,
              }
            : { side: side === 'SELL' ? 'long' : 'short' },
        ).catch(() => ({ price: 0, fee: 0 }));
        ctx.emit('info', `${symbol} 平仓前核查交易所已空仓，已干净结清本地账本。`);
        return {
          avgPrice: fill.price > 0 ? fill.price : (local?.entry_price ?? 0),
          fee: fill.fee,
        };
      }
      if (livePositions && livePositions[0] && livePositions[0].quantity > 0) {
        targetQty = Math.min(quantity, livePositions[0].quantity);
      }
    }

    let lastStatus = '';
    let lastError: string | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remainingToClose = targetQty - totalFilled;
      if (remainingToClose <= targetQty * 1e-6) break;

      const clientOrderId = makeClientId('flatten', symbol);
      let filled;
      try {
        const placed = await ctx.broker.placeOrder({
          symbol,
          side,
          type: 'MARKET',
          quantity: remainingToClose,
          reduceOnly: true,
          clientOrderId,
        });
        filled = await ctx.broker.waitForFill(placed);
      } catch (attemptError) {
        lastError = (attemptError as Error).message;
        const isReduceOnlyRejected = isReduceOnlyRejectError(lastError);
        if (isReduceOnlyRejected && !ctx.isDryRun) {
          const liveAfter = await ctx.broker.getPositions(symbol).catch(() => null);
          if (liveAfter !== null && liveAfter.length === 0) {
            const local = positionStore.getOpenBySymbol(traderId, symbol);
            if (local) {
              await ctx.bookVanishedPosition(local);
              await ctx.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
            }
            const avgPrice =
              totalFilled > 0 && weightedNotional > 0
                ? weightedNotional / totalFilled
                : lastAvgPrice ||
                  (
                    await ctx.lastFillFor(
                      symbol,
                      local
                        ? {
                            side: local.side === 'short' ? 'short' : 'long',
                            entryOrderId: local.entry_order_id,
                            openedAt: local.opened_at,
                          }
                        : { side: side === 'SELL' ? 'long' : 'short' },
                    ).catch(() => ({ price: 0, fee: 0 }))
                  ).price ||
                  (local?.entry_price ?? 0);
            ctx.emit('info', `${symbol} 平仓遇 -2022 后确认交易所已空仓，已干净结清本地账本。`);
            return {
              avgPrice,
              fee: totalFee,
              ...(totalEntryFee !== undefined ? { entryFee: totalEntryFee } : {}),
            };
          }
        }
        if (totalFilled > 0) break;
        throw attemptError;
      }
      const executedQty = Number(filled.executedQty) || 0;
      lastStatus = filled.status;

      if (!(executedQty > 0)) {
        if (attempt === 0) {
          ctx.emit(
            'error',
            `${symbol} 的紧急平仓没有被交易所确认成交（status=${filled.status}、executedQty=${filled.executedQty}）` +
              '—— 仓位可能仍然是开的，这一笔不记账，留给下一轮对账处理。需要人工确认交易所侧状态。',
          );
          return null;
        }
        break;
      }

      let fee = 0;
      let entryFee: number | undefined;
      if (ctx.isDryRun) {
        const estimate = ctx.dryRunRoundTripFee(filled.avgPrice, executedQty);
        fee = estimate.exitFee;
        entryFee = estimate.entryFee;
      } else {
        try {
          const fills = await ctx.broker.getUserTrades(symbol, 10);
          fee = ctx.settlementFeeOf(
            fills.filter((fill) => String(fill.orderId) === filled.id),
            symbol,
          );
        } catch {
          /* leave the fee at zero rather than fail the flatten */
        }
      }

      ctx.recordOrder({
        traderId,
        exchangeOrderId: filled.id,
        clientOrderId,
        symbol,
        side,
        type: 'MARKET',
        purpose: 'exit',
        quantity: remainingToClose,
        price: null,
        triggerPrice: null,
        status: filled.status,
        avgPrice: filled.avgPrice,
        filledQty: executedQty,
        fee,
        raw: filled.raw,
      });

      totalFilled += executedQty;
      if (filled.avgPrice > 0) {
        weightedNotional += executedQty * filled.avgPrice;
        lastAvgPrice = filled.avgPrice;
      }
      totalFee += fee;
      if (entryFee !== undefined) {
        totalEntryFee = (totalEntryFee ?? 0) + entryFee;
      }
    }

    if (totalFilled < targetQty * (1 - 1e-6)) {
      const remainingQty = Math.max(0, targetQty - totalFilled);
      const local = positionStore.getOpenBySymbol(traderId, symbol);
      if (local && remainingQty > 0) {
        const isLong = local.side === 'long';
        const refPrice = lastAvgPrice > 0 ? lastAvgPrice : local.entry_price;
        const stopValid =
          local.stop_loss !== null &&
          local.stop_loss > 0 &&
          (isLong ? local.stop_loss < refPrice : local.stop_loss > refPrice);
        const stopForRestore = stopValid
          ? local.stop_loss
          : fallbackStopPrice(
              refPrice,
              isLong,
              ctx.effectiveConfig().riskControl.fallbackStopLossPercent,
            );
        await restoreProtectionForTrader(
          ctx,
          { ...local, quantity: remainingQty, stop_loss: stopForRestore },
          traderId,
          symbol,
        );
      }
      ctx.emit(
        'error',
        `${symbol} 的紧急平仓仅部分成交（${totalFilled}/${targetQty}，末次状态=${lastStatus}${lastError ? `，二次补平错误=${lastError}` : ''}）` +
          '—— 剩余敞口仍在交易所，已尝试为剩余敞口补挂保护单，本地持仓保留不按全平记账，请人工确认。',
      );
      return null;
    }

    const avgPrice = totalFilled > 0 && weightedNotional > 0 ? weightedNotional / totalFilled : lastAvgPrice;
    await cancelSymbolOrdersRespectingPeersForTrader(ctx, symbol, 'system_guard', (otherOwned, msg) => {
      ctx.emit(
        'warn',
        otherOwned
          ? `${symbol} 已市价平掉，但本机残余挂单未能撤净（${msg}）—— 需要留意交易所侧。`
          : `${symbol} 已市价平掉，但残余挂单未能撤净（${msg}）—— 需要留意交易所侧。`,
      );
    });
    ctx.emit(
      context === 'manual' ? 'info' : 'warn',
      context === 'manual'
        ? `已市价平掉 ${symbol}（手工平仓）。`
        : `因保护单挂单失败，已市价平掉 ${symbol}。`,
    );
    return {
      avgPrice,
      fee: totalFee,
      ...(totalEntryFee !== undefined ? { entryFee: totalEntryFee } : {}),
    };
  } catch (error) {
    const errMsg = (error as Error).message;
    const isReduceOnlyRejected = isReduceOnlyRejectError(errMsg);
    if (isReduceOnlyRejected && !ctx.isDryRun) {
      const liveAfter = await ctx.broker.getPositions(symbol).catch(() => null);
      if (liveAfter !== null && liveAfter.length === 0) {
        const local = positionStore.getOpenBySymbol(traderId, symbol);
        if (local) {
          await ctx.bookVanishedPosition(local);
          await ctx.settleStaleOrders(symbol, { ignoreGraceWindow: true }).catch(() => undefined);
        }
        const fill = await ctx.lastFillFor(
          symbol,
          local
            ? {
                side: local.side === 'short' ? 'short' : 'long',
                entryOrderId: local.entry_order_id,
                openedAt: local.opened_at,
              }
            : { side: side === 'SELL' ? 'long' : 'short' },
        ).catch(() => ({ price: 0, fee: 0 }));
        ctx.emit('info', `${symbol} 平仓遇 -2022 后确认交易所已空仓，已干净结清本地账本。`);
        return {
          avgPrice: fill.price > 0 ? fill.price : (local?.entry_price ?? 0),
          fee: fill.fee,
        };
      }
    }
    ctx.emit(
      'error',
      `${symbol} 紧急平仓失败：${errMsg}。需要人工介入。`,
    );
    return null;
  }
}

export function computeManagedWideTrailFloorsForTrader(
  ctx: ProtectionFlowContext,
  traderId: number,
  config: StrategyConfig,
  localPositions: readonly PositionRow[],
  snapshots: Map<string, MarketSnapshot>,
): Map<string, ManagedWideTrailFloor> {
  const out = new Map<string, ManagedWideTrailFloor>();
  if (
    !usesManagedRadar(ctx.traderMode) ||
    config.riskControl.breakevenTriggerPercent <= 0 ||
    localPositions.length === 0
  ) {
    return out;
  }
  const beParams = resolveManagedBreakevenParams(config, config.riskControl.trailingStopPercent);
  const activeThesesBySymbol = new Map(
    managedThesisStore.listActive(traderId).map((t) => [t.symbol, t]),
  );
  for (const localPos of localPositions) {
    const thesis = activeThesesBySymbol.get(localPos.symbol);
    const isLossSideSl = (sl: number | null | undefined): sl is number =>
      sl !== undefined &&
      sl !== null &&
      Number.isFinite(sl) &&
      sl > 0 &&
      (localPos.side === 'long' ? sl < localPos.entry_price : sl > localPos.entry_price);
    const initialSl = isLossSideSl(thesis?.initialStopLoss)
      ? thesis!.initialStopLoss
      : isLossSideSl(localPos.stop_loss)
        ? localPos.stop_loss
        : null;
    const initialRiskDist =
      initialSl !== null ? Math.abs(localPos.entry_price - initialSl) : 0;
    const posView = ctx.toPositionView(localPos, snapshots);
    const mark = posView.markPrice > 0 ? posView.markPrice : localPos.entry_price;
    const favorableDist =
      localPos.side === 'long' ? mark - localPos.entry_price : localPos.entry_price - mark;
    const curR = initialRiskDist > 0 ? favorableDist / initialRiskDist : 0;
    const peakR = Math.max(thesis?.peakR ?? 0, curR);
    if (peakR + 1e-9 >= beParams.trailTriggerR) {
      const atr15mPct =
        ctx.lastManagedRadarBySymbol.get(localPos.symbol)?.atr15mPct ??
        ctx.lastAtr15mBySymbol.get(normalizeSymbol(localPos.symbol)) ??
        0;
      const minTrailDistPct = Math.max(
        Math.max(0, atr15mPct) * beParams.trailAtrMultiplier,
        beParams.trailFloorPct,
      );
      if (minTrailDistPct > 0) {
        out.set(localPos.symbol, {
          peakR,
          trailTriggerR: beParams.trailTriggerR,
          minTrailDistPct,
          trailAtrMultiplier: beParams.trailAtrMultiplier,
          trailFloorPct: beParams.trailFloorPct,
        });
      }
    }
  }
  return out;
}
