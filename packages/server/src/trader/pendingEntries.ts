/**
 * 限价挂单（pending entry）全生命周期管理（`packages/server/src/trader/pendingEntries.ts`）
 *
 * 从 `autoTrader.ts` 抽离的 7 个内聚方法：
 * - `settlePendingEntriesForTrader`：对账/周期前结算已成交或已失效挂单
 * - `promotePendingEntryForTrader`：将成交挂单转正为持仓并立即挂上保护单
 * - `expireStalePendingEntriesForTrader`：基于 ATR 自适应时限自动撤销超时未成交挂单
 * - `submitLimitEntryForTrader`：提交限价入场单（含 Post-Only GTX 重试与立即成交直转正）
 * - `executeCancelPendingForTrader`：模型主动撤单（含 -2011 竞态二次核查）
 * - `cancelAllPendingEntriesForTrader`：操作员全部平仓时批量撤单
 * - `verifyPostCancelPendingForTrader`：撤单返回 true 后复核真实成交量，防 -2011 丢仓
 */

import {
  normalizeSymbol,
  usesManagedRadar,
  type Decision,
  type ExecutionLogEntry,
  type MarketSnapshot,
  type StrategyConfig,
  type Trader,
} from '@aq/shared';
import type { SymbolRegistry } from '../binance/symbols.js';
import { createLogger } from '../logger.js';
import { managedThesisStore } from '../managed/thesis.js';
import type { MarketDataService } from '../market/service.js';
import {
  decisions as decisionStore,
  marginOf,
  orders as orderStore,
  positions as positionStore,
  TERMINAL_ORDER_STATUSES,
  tradeEvents,
} from '../store/repositories.js';
import { pickAtrSeries } from '../strategy/atrPeriod.js';
import type { BrokerPort } from './brokerPort.js';
import {
  BAR_MINUTES,
  pendingTimeoutMinutes,
  timeframeBarMinutes,
} from './pendingTimeout.js';
import {
  isPostOnlyRejectError,
  makeClientId,
  TERMINAL_GONE_STATUSES,
  type PlaceProtectionInput,
  type PlaceProtectionResult,
  type PositionRow,
  type RecordOrderInput,
  type TrySettleImmediateMakerTpInput,
} from './traderHelpers.js';

const log = createLogger('trader');

export interface PendingEntryContext {
  readonly traderId: number;
  readonly traderName: string;
  readonly traderMode: Trader['mode'];
  readonly isDryRun: boolean;
  readonly broker: BrokerPort;
  readonly registry: SymbolRegistry;
  readonly marketData: MarketDataService;
  effectiveConfig(): StrategyConfig;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
  recordOrder(input: RecordOrderInput): void;
  bindThesisOnOpen(params: {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    stopLoss: number | null;
    reasoning: string;
  }): void;
  savePendingThesis(params: {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    stopLoss: number | null;
    reasoning: string;
  }): void;
  feeForOrder(symbol: string, orderId: string): Promise<number>;
  placeProtection(input: PlaceProtectionInput): Promise<PlaceProtectionResult | null>;
  trySettleImmediateMakerTp(
    input: TrySettleImmediateMakerTpInput,
  ): Promise<{ settled: boolean; fillPrice: number; filledQty: number }>;
  flattenAndBook(
    symbol: string,
    quantity: number,
    side: 'long' | 'short',
    traderId: number,
    fallbackPrice: number,
  ): Promise<void>;
  executeOpen(
    decision: Decision,
    snapshot: MarketSnapshot | undefined,
    maxMarginUsd?: number,
  ): Promise<ExecutionLogEntry>;
  otherTraderOpenSymbolsOnAccount(): Set<string>;
  withExchangeWriteLock<T>(fn: () => Promise<T>): Promise<T>;
}

export async function verifyPostCancelPendingForTrader(
  ctx: PendingEntryContext,
  row: PositionRow,
  orderId: string,
  contextLabel: string,
): Promise<
  | { outcome: 'close' }
  | { outcome: 'preserve'; detail: string }
  | { outcome: 'promoted'; qty: number; price: number }
> {
  let postCancelOrder: Awaited<ReturnType<BrokerPort['getOrder']>> | undefined;
  try {
    postCancelOrder = await ctx.broker.getOrder(row.symbol, orderId);
  } catch (verifyError) {
    const detail = `${contextLabel}后回查 ${row.symbol}#${orderId} 状态异常（${(verifyError as Error).message}），保守保留 pending。`;
    ctx.emit('warn', detail);
    return { outcome: 'preserve', detail };
  }
  const postExecuted = Number(postCancelOrder?.executedQty ?? 0) || 0;
  if (postExecuted > 0) {
    const fillPrice = Number(postCancelOrder?.avgPrice) || row.entry_price;
    await promotePendingEntryForTrader(ctx, row, postExecuted, fillPrice);
    return { outcome: 'promoted', qty: postExecuted, price: fillPrice };
  }
  if (postCancelOrder === null && !ctx.isDryRun) {
    const livePos = await ctx.broker.getPositions(row.symbol).catch(() => null);
    if (livePos === null) {
      const detail = `${contextLabel}后 ${row.symbol}#${orderId} 查询返回空且无法核实交易所无持仓，保守保留 pending。`;
      ctx.emit('warn', detail);
      return { outcome: 'preserve', detail };
    }
    const matchedLive = livePos.find((p) => p.side === row.side && p.quantity > 0);
    if (matchedLive && !ctx.otherTraderOpenSymbolsOnAccount().has(row.symbol)) {
      const fillPrice = matchedLive.entryPrice > 0 ? matchedLive.entryPrice : row.entry_price;
      await promotePendingEntryForTrader(ctx, row, matchedLive.quantity, fillPrice);
      return { outcome: 'promoted', qty: matchedLive.quantity, price: fillPrice };
    }
  }
  return { outcome: 'close' };
}

export async function settlePendingEntriesForTrader(ctx: PendingEntryContext): Promise<void> {
  const traderId = ctx.traderId;
  const rows = positionStore.pending(traderId);
  if (rows.length === 0) return;

  for (const row of rows) {
    const orderId = row.entry_order_id;
    if (!orderId) {
      positionStore.close(row.id);
      ctx.emit('warn', `${row.symbol} 的待成交记录没有交易所单号，已作废该记录。`);
      continue;
    }

    let order: Awaited<ReturnType<BrokerPort['getOrder']>>;
    try {
      order = await ctx.broker.getOrder(row.symbol, orderId);
    } catch (error) {
      log.warn(`[${ctx.traderName}] 查询 ${row.symbol} 的挂单失败：${(error as Error).message}`);
      continue;
    }
    if (!order) continue;

    const executed = Number(order.executedQty) || 0;
    const isGone = TERMINAL_GONE_STATUSES.has(order.status);

    if (executed > 0) {
      let finalQty = executed;
      let finalAvg = Number(order.avgPrice) || row.entry_price;
      if (order.status === 'PARTIALLY_FILLED') {
        /* P0-3：部分成交转正前先撤未成交余单（吞掉已全成导致的 -2011），再重查权威最终成交量/均价。 */
        await ctx.broker.cancelOrder(row.symbol, orderId, 'order').catch(() => false);
        const finalOrder = await ctx.broker.getOrder(row.symbol, orderId).catch(() => null);
        if (finalOrder) {
          finalQty = Number(finalOrder.executedQty) || executed;
          finalAvg = Number(finalOrder.avgPrice) || finalAvg;
        }
      }
      await promotePendingEntryForTrader(ctx, row, finalQty, finalAvg);
    } else if (isGone) {
      positionStore.close(row.id);
      managedThesisStore.cancelPending(ctx.traderId, row.symbol);
      ctx.emit(
        'info',
        `${row.symbol} 的限价单已${order.status === 'EXPIRED' ? '过期' : '撤销'}（未成交），该入场作废。`,
      );
    }
  }
}

export async function promotePendingEntryForTrader(
  ctx: PendingEntryContext,
  row: PositionRow,
  executedQty: number,
  avgPrice: number,
): Promise<void> {
  const traderId = ctx.traderId;
  const symbol = row.symbol;
  const isLong = row.side === 'long';
  const exitSide: 'BUY' | 'SELL' = isLong ? 'SELL' : 'BUY';

  const promoted = positionStore.promote(
    traderId,
    symbol,
    {
      quantity: executedQty,
      entryPrice: avgPrice,
      marginUsed: (executedQty * avgPrice) / Math.max(row.leverage, 1),
    },
    row.id,
  );
  tradeEvents.record(traderId, symbol, 'entry');
  ctx.bindThesisOnOpen({
    symbol,
    side: isLong ? 'long' : 'short',
    entryPrice: avgPrice,
    stopLoss: row.stop_loss,
    reasoning: row.open_reasoning,
  });

  const entryRow = row.entry_order_id
    ? orderStore.findByExchangeOrderId(traderId, String(row.entry_order_id))
    : null;
  if (entryRow) {
    const entryFee = await ctx.feeForOrder(symbol, String(row.entry_order_id));
    orderStore.update(entryRow.id, {
      status: 'FILLED',
      filledQty: executedQty,
      avgPrice,
      ...(entryFee !== 0 ? { fee: entryFee } : {}),
    });
  } else {
    log.warn(
      `[${ctx.traderName}] ${symbol} 的入场单 ${row.entry_order_id} 已成交，` +
        '但本地找不到对应的订单行，界面会继续把它显示为挂单。',
    );
  }

  const refresh = positionStore.getOpenBySymbol(traderId, symbol);
  if (!refresh) return;

  if (promoted.mergedIntoExisting) {
    const pendingStop = row.stop_loss;
    const pendingTarget = row.take_profit;
    if (pendingStop !== null && Number.isFinite(pendingStop) && pendingStop > 0) {
      const normalizedTarget =
        pendingTarget !== null && Number.isFinite(pendingTarget) && pendingTarget > 0
          ? pendingTarget
          : null;
      positionStore.setProtection(traderId, symbol, pendingStop, normalizedTarget);
      ctx.emit(
        'info',
        `${symbol} 的限价单成交时先被对账收养了 —— 已把限价单预设的保护价位写进账本` +
          `（止损 ${pendingStop.toFixed(6)}${normalizedTarget !== null ? `、止盈 ${normalizedTarget.toFixed(6)}` : '、止盈 追踪/无固定'}），` +
          '下一轮对账会据此替换兜底保护单。',
      );
      return;
    }
    ctx.emit(
      'warn',
      `${symbol} 的限价单成交时，本地已经有一行持仓记录（对账收养过）—— ` +
        '成交数据已合并到那一行（不再新增），保护单交给对账检查。',
    );
    return;
  }

  /*
   * M1.3（2026-11-24）：限价单成交转正前先核对最新标记价是否已穿越计划止损位，
   * 已穿越时直接平仓防裸仓，不再徒劳向交易所发出必吃 -2021 的条件单。
   */
  let stopOrderId: string | null = null;
  let storedStop: number | null = row.stop_loss ?? null;
  let stopAlreadyCrossed = false;
  if (row.stop_loss !== null && row.stop_loss > 0) {
    const markNow = await ctx.broker.getMarkPrice(symbol).catch(() => 0);
    if (
      markNow > 0 &&
      !ctx.registry.isValidTrigger(row.stop_loss, 'STOP_MARKET', exitSide, markNow)
    ) {
      stopAlreadyCrossed = true;
      ctx.emit(
        'error',
        `限价单成交时 ${symbol} 最新标记价 ${markNow} 已穿越计划止损位 ${row.stop_loss}（挂上去会立即触发），立即平仓止损防裸仓。`,
      );
    } else {
      const stopRes = await ctx.placeProtection({
        symbol,
        side: exitSide,
        type: 'STOP_MARKET',
        triggerPrice: row.stop_loss,
        purpose: 'stop_loss',
        traderId,
        quantity: executedQty,
      }).catch(() => null);
      if (stopRes) {
        stopOrderId = stopRes.id;
        storedStop = stopRes.triggerPrice ?? row.stop_loss ?? null;
      }
    }
  }

  const tpRes =
    !stopAlreadyCrossed && row.take_profit !== null && row.take_profit > 0
      ? await ctx.placeProtection({
          symbol,
          side: exitSide,
          type: 'TAKE_PROFIT_MARKET',
          triggerPrice: row.take_profit,
          purpose: 'take_profit',
          traderId,
          quantity: executedQty,
        }).catch(() => null)
      : null;
  if (tpRes?.filledImmediately) {
    const immediate = await ctx.trySettleImmediateMakerTp({
      symbol,
      tpRes,
      expectedQty: executedQty,
      storedStop,
      cancelStopFirst: Boolean(stopOrderId),
      fallbackPrice: row.take_profit ?? avgPrice,
    });
    if (immediate.settled) {
      ctx.emit(
        'info',
        `限价单成交：${symbol} ${isLong ? '多头' : '空头'} ${executedQty} @ ${avgPrice}，随后 GTC 限价止盈立即成交 @ ${immediate.fillPrice}，已结清平仓。`,
      );
      return;
    }
  }
  const tpOrderId = tpRes && !tpRes.filledImmediately ? tpRes.id : null;
  const storedTarget =
    tpRes && !tpRes.filledImmediately ? (tpRes.price ?? tpRes.triggerPrice ?? row.take_profit) : null;

  positionStore.setProtection(
    traderId,
    symbol,
    storedStop,
    storedTarget,
    stopOrderId,
    tpOrderId,
  );

  if (!stopOrderId) {
    ctx.emit(
      'error',
      `限价单成交后未能为 ${symbol} 挂上止损（计划 ${row.stop_loss}）—— 为避免留下无保护的敞口，立即平掉该仓位。`,
    );
    await ctx.flattenAndBook(
      symbol,
      executedQty,
      isLong ? 'long' : 'short',
      traderId,
      avgPrice,
    );
    return;
  }

  ctx.emit(
    'info',
    `限价单成交：${symbol} ${isLong ? '多头' : '空头'} ${executedQty} @ ${avgPrice}（挂在 ${row.entry_price}）—— 已按计划挂上保护单` +
      (tpOrderId ? '（含止盈）' : ''),
  );
}

export async function expireStalePendingEntriesForTrader(
  ctx: PendingEntryContext,
): Promise<number> {
  const traderId = ctx.traderId;
  const configBaseMinutes = ctx.effectiveConfig().riskControl.pendingEntryTimeoutMinutes;
  if (configBaseMinutes <= 0) return 0;

  const rows = positionStore.pending(traderId);
  if (rows.length === 0) return 0;

  const caps = await ctx.marketData
    .buildSnapshots(
      rows.map((r) => r.symbol),
      ctx.effectiveConfig().indicators,
      new Map(),
    )
    .catch(() => null);

  let expired = 0;
  for (const row of rows) {
    const waitedMinutes = (Date.now() - Date.parse(row.opened_at)) / 60_000;

    const snap = caps?.find((s) => s.symbol === row.symbol) ?? null;
    const mark = snap && Number.isFinite(snap.price) && snap.price > 0 ? snap.price : null;
    const atrSeries = pickAtrSeries(
      snap?.primary?.atr,
      ctx.effectiveConfig().indicators.atrPeriods,
    ).values;
    const atr =
      atrSeries && atrSeries.length > 0
        ? [...atrSeries].reverse().find((v): v is number => typeof v === 'number' && Number.isFinite(v)) ??
          null
        : null;
    const rowBaseMinutes = Math.max(configBaseMinutes, row.wait_minutes ?? 0);
    const primaryTimeframe = snap?.primary?.timeframe;
    const barMinutes = primaryTimeframe ? timeframeBarMinutes(primaryTimeframe) : BAR_MINUTES;
    const limitMinutes =
      mark !== null && atr !== null
        ? pendingTimeoutMinutes({
            baseMinutes: rowBaseMinutes,
            distancePercent: (Math.abs(row.entry_price - mark) / mark) * 100,
            atrPercent: (atr / mark) * 100,
            barMinutes,
          })
        : rowBaseMinutes;

    if (!(waitedMinutes >= limitMinutes)) continue;

    if (row.entry_order_id) {
      const live = await ctx.broker
        .getOrder(row.symbol, row.entry_order_id)
        .catch(() => null);
      if (live === null) {
        if (ctx.isDryRun) {
          positionStore.close(row.id);
          expired += 1;
          if (row.entry_order_id) {
            const entryOrder = orderStore.findByExchangeOrderId(
              traderId,
              String(row.entry_order_id),
            );
            if (entryOrder && !TERMINAL_ORDER_STATUSES.includes(entryOrder.status)) {
              orderStore.update(entryOrder.id, { status: 'CANCELED', cancelSource: 'system_timeout' });
            }
          }
          ctx.emit(
            'warn',
            `${row.symbol} 的模拟限价挂单已等满 ${Math.round(waitedMinutes)} 分钟，` +
              '而它不在本进程的模拟撮合账里（进程重启前的挂单不会保留）—— ' +
              '已作废该本地记录并释放入场名额。',
          );
          continue;
        }
        log.warn(
          `[${ctx.traderName}] ${row.symbol} 的挂单超时，但读不到它的状态 —— 本轮不撤，等下一轮确认。`,
        );
        continue;
      }
      if (Number(live.executedQty ?? 0) > 0) {
        ctx.emit(
          'info',
          `${row.symbol} 的限价挂单虽然等满了 ${Math.round(waitedMinutes)} 分钟，但它**其实已经成交**` +
            `（成交量 ${live.executedQty}）—— 不撤单、不关本地记录，交给对账把它转成持仓。`,
        );
        continue;
      }
    }

    try {
      if (row.entry_order_id) {
        const cancelled = await ctx.broker.cancelOrder(
          row.symbol,
          row.entry_order_id,
          'order',
        );
        if (!cancelled) {
          log.warn(
            `[${ctx.traderName}] ${row.symbol} 的挂单超时但交易所拒绝撤销 —— 保留本地记录，等下一轮重试。`,
          );
          continue;
        }
        const check = await verifyPostCancelPendingForTrader(ctx, row, row.entry_order_id, '超时撤单');
        if (check.outcome === 'preserve') {
          continue;
        }
        if (check.outcome === 'promoted') {
          ctx.emit(
            'info',
            `${row.symbol} 的限价挂单在超时撤单瞬间已成交（${check.qty}），已按原计划转为持仓并挂保护单。`,
          );
          continue;
        }
      }
    } catch (error) {
      log.warn(
        `[${ctx.traderName}] ${row.symbol} 的挂单超时但未能撤掉：${(error as Error).message}`,
      );
      continue;
    }

    positionStore.close(row.id);
    managedThesisStore.cancelPending(traderId, row.symbol);
    expired += 1;

    if (row.entry_order_id) {
      const entryOrder = orderStore.findByExchangeOrderId(traderId, String(row.entry_order_id));
      if (entryOrder && !TERMINAL_ORDER_STATUSES.includes(entryOrder.status)) {
        orderStore.update(entryOrder.id, { status: 'CANCELED', cancelSource: 'system_timeout' });
      }
    }

    const cancelDetail =
      `${row.symbol} 的限价挂单已等满 ${Math.round(waitedMinutes)} 分钟（上限 ${limitMinutes}）` +
      '仍未成交，已自动撤掉并释放该入场名额。';
    decisionStore.appendExecutionLog(traderId, {
      action: 'cancel_pending',
      symbol: row.symbol,
      status: 'ok',
      detail: cancelDetail,
    });
    ctx.emit('info', cancelDetail);
  }

  return expired;
}

export async function submitLimitEntryForTrader(
  ctx: PendingEntryContext,
  decision: Decision,
  snapshot: MarketSnapshot | undefined,
  input: {
    traderId: number;
    symbol: string;
    side: 'BUY' | 'SELL';
    quantity: number;
    price: number;
    clientOrderId: string;
    maxMarginUsd?: number;
  },
): Promise<ExecutionLogEntry> {
  const { traderId, symbol, side, quantity, price, clientOrderId, maxMarginUsd } = input;
  const rawLimitPrice = decision.limitPrice ?? 0;
  const symInfo = typeof ctx.registry?.get === 'function' ? ctx.registry.get(symbol) : undefined;
  const tickSize = symInfo && Number.isFinite(symInfo.tickSize) && symInfo.tickSize > 0 ? symInfo.tickSize : 0;
  const roundLimit = (raw: number): number => {
    if (typeof ctx.registry?.roundLimitPrice === 'function') {
      try {
        return ctx.registry.roundLimitPrice(symbol, raw, side === 'BUY' ? 'down' : 'up');
      } catch {
        return raw;
      }
    }
    return raw;
  };
  const limitPrice = roundLimit(rawLimitPrice);
  const usePostOnly = usesManagedRadar(ctx.traderMode);

  if (decision.stopLoss && decision.stopLoss > 0 && price > 0) {
    const exitSide: 'BUY' | 'SELL' = side === 'BUY' ? 'SELL' : 'BUY';
    if (!ctx.registry.isValidTrigger(decision.stopLoss, 'STOP_MARKET', exitSide, price)) {
      const detail =
        `挂限价单前止损已失效：计划止损 ${decision.stopLoss} 已位于当前标记价 ${price} 的错误一侧，` +
        '入场论点已被市场否定，本次不挂单。';
      ctx.emit('warn', `${symbol} ${detail}`);
      ctx.recordOrder({
        traderId,
        exchangeOrderId: null,
        clientOrderId,
        symbol,
        side,
        type: 'LIMIT',
        purpose: 'entry',
        quantity,
        price: limitPrice,
        triggerPrice: null,
        status: 'REJECTED',
        avgPrice: null,
        filledQty: 0,
        error: detail,
      });
      return {
        action: decision.action,
        symbol,
        status: 'failed',
        detail,
      };
    }
  }

  const wouldFillImmediately = side === 'BUY' ? limitPrice >= price : limitPrice <= price;
  if (wouldFillImmediately) {
    if (usePostOnly) {
      const detail =
        `被动回踩限价 ${limitPrice} 相对于市价 ${price} 会立即吃单` +
        '（违反 Post-Only 挂单纪律），已跳过本次挂单，绝不静默转为高滑点市价追单。';
      ctx.emit('warn', `${symbol} ${detail}`);
      ctx.recordOrder({
        traderId,
        exchangeOrderId: null,
        clientOrderId,
        symbol,
        side,
        type: 'LIMIT',
        purpose: 'entry',
        quantity,
        price: limitPrice,
        triggerPrice: null,
        status: 'REJECTED',
        avgPrice: null,
        filledQty: 0,
        error: detail,
      });
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail,
      };
    }
    ctx.emit(
      'warn',
      `${symbol} 的限价 ${limitPrice} 相对于市价 ${price} 会立即成交（${side === 'BUY' ? '买价高于市价' : '卖价低于市价'}）—— 这已经不是"挂单等成交"了。已按市价开仓处理。`,
    );
    return ctx.executeOpen({ ...decision, entryType: 'market', limitPrice: null }, snapshot, maxMarginUsd);
  }

  try {
    let placed: Awaited<ReturnType<BrokerPort['placeOrder']>> | null = null;
    let activeLimitPrice = limitPrice;
    let activeClientOrderId = clientOrderId;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const candidate = await ctx.broker.placeOrder({
          symbol,
          side,
          type: 'LIMIT',
          quantity,
          price: activeLimitPrice,
          timeInForce: usePostOnly ? 'GTX' : 'GTC',
          clientOrderId: activeClientOrderId,
        });
        if (usePostOnly && candidate.terminal && !(candidate.executedQty > 0)) {
          throw new Error(
            `Post Only limit order canceled immediately (${candidate.status || 'CANCELED'})`,
          );
        }
        placed = candidate;
        break;
      } catch (placeErr) {
        const msg = (placeErr as Error).message;
        const isPostOnlyReject = usePostOnly && isPostOnlyRejectError(msg);
        if (isPostOnlyReject && attempt === 0 && tickSize > 0) {
          const stepped = side === 'BUY' ? activeLimitPrice - tickSize : activeLimitPrice + tickSize;
          const nextPrice = stepped > 0 ? roundLimit(stepped) : 0;
          if (nextPrice > 0 && nextPrice !== activeLimitPrice) {
            activeLimitPrice = nextPrice;
            activeClientOrderId = makeClientId('entry', symbol);
            ctx.emit(
              'info',
              `${symbol} 被动限价 ${limitPrice} 触发 Post-Only 立即吃单拦截（-5022），向被动侧微退 1 tick 至 ${activeLimitPrice} 重试。`,
            );
            continue;
          }
        }
        if (isPostOnlyReject) {
          const detail =
            `被动回踩限价单被 Post-Only（-5022）拒绝：限价 ${activeLimitPrice} 会立即吃单，` +
            '已跳过本次挂单（绝不静默转为高滑点市价追单）。';
          ctx.emit('warn', `${symbol} ${detail}`);
          ctx.recordOrder({
            traderId,
            exchangeOrderId: null,
            clientOrderId: activeClientOrderId,
            symbol,
            side,
            type: 'LIMIT',
            purpose: 'entry',
            quantity,
            price: activeLimitPrice,
            triggerPrice: null,
            status: 'REJECTED',
            avgPrice: null,
            filledQty: 0,
            error: detail,
          });
          return {
            action: decision.action,
            symbol,
            status: 'skipped',
            detail,
          };
        }
        throw placeErr;
      }
    }
    if (!placed) {
      throw new Error('限价单提交未收到交易所响应');
    }
    if (placed.terminal && !(placed.executedQty > 0)) {
      const terminalStatus = placed.status || 'CANCELED';
      const detail = `限价入场单被交易所直接终结（${terminalStatus}，成交量 0），未写入待成交挂单。`;
      ctx.emit('warn', `${symbol} ${detail}`);
      ctx.recordOrder({
        traderId,
        exchangeOrderId: placed.id || null,
        clientOrderId: activeClientOrderId,
        symbol,
        side,
        type: 'LIMIT',
        purpose: 'entry',
        quantity,
        price: activeLimitPrice,
        triggerPrice: null,
        status: terminalStatus,
        avgPrice: null,
        filledQty: 0,
        raw: placed.raw,
        error: detail,
      });
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail,
      };
    }
    const authoritativeLimitPrice =
      placed.price !== undefined && Number.isFinite(placed.price) && placed.price > 0
        ? placed.price
        : activeLimitPrice;

    const margin = marginOf(authoritativeLimitPrice, quantity, decision.leverage);

    ctx.recordOrder({
      traderId,
      exchangeOrderId: placed.id,
      clientOrderId: activeClientOrderId,
      symbol,
      side,
      type: 'LIMIT',
      purpose: 'entry',
      quantity,
      price: authoritativeLimitPrice,
      triggerPrice: null,
      status: 'NEW',
      avgPrice: 0,
      filledQty: 0,
      fee: 0,
      marginUsed: margin,
    });

    const insertedId = positionStore.insert({
      traderId,
      symbol,
      side: decision.action === 'open_long' ? 'long' : 'short',
      quantity,
      entryPrice: authoritativeLimitPrice,
      leverage: decision.leverage,
      liquidationPrice: null,
      marginUsed: margin,
      stopLoss: decision.stopLoss,
      takeProfit: decision.takeProfit,
      stopOrderId: null,
      tpOrderId: null,
      openReasoning: decision.reasoning,
      ...(decision.intelKeys !== undefined ? { intelKeys: decision.intelKeys } : {}),
      status: 'pending',
      entryOrderId: placed.id,
      waitMinutes: decision.waitMinutes ?? null,
    });

    ctx.savePendingThesis({
      symbol,
      side: decision.action === 'open_long' ? 'long' : 'short',
      entryPrice: authoritativeLimitPrice,
      stopLoss: decision.stopLoss ?? null,
      reasoning: decision.reasoning,
    });

    if (placed.terminal && placed.executedQty > 0) {
      const actualPrice = placed.avgPrice > 0 ? placed.avgPrice : authoritativeLimitPrice;
      const pendingRow = positionStore.pending(traderId).find((p) => p.id === insertedId);
      if (!pendingRow) {
        ctx.emit(
          'error',
          `${symbol} 的限价单已立即成交，但本地找不到刚写入的待成交行（id=${insertedId}）—— 已交给对账处理，请人工核对交易所持仓与账本。`,
        );
      } else {
        ctx.emit(
          'info',
          `${symbol} 的限价单已立即成交（${placed.executedQty} @ ${actualPrice}），直接转正并挂保护单。`,
        );
        await promotePendingEntryForTrader(ctx, pendingRow, placed.executedQty, actualPrice);
      }
      return {
        action: decision.action,
        symbol,
        status: pendingRow ? 'ok' : 'failed',
        detail: pendingRow
          ? `限价单 ${authoritativeLimitPrice} 已立即成交（${placed.executedQty} @ ${actualPrice}）。`
          : `限价单已成交，但本地待成交行丢失（id=${insertedId}），已交给对账。`,
      };
    }

    ctx.emit(
      'info',
      `已挂限价单 ${symbol} ${decision.action === 'open_long' ? '做多' : '做空'} ${quantity} @ ${authoritativeLimitPrice}（现价 ${price}，${decision.leverage}x）—— 成交后会自动挂上止损 ${decision.stopLoss ?? '无'} 与止盈 ${decision.takeProfit ?? '无'}。`,
    );

    return {
      action: decision.action,
      symbol,
      status: 'submitted',
      detail: `已挂限价单 @ ${authoritativeLimitPrice}（现价 ${price}），等待成交；成交后自动挂保护单。`,
    };
  } catch (error) {
    return {
      action: decision.action,
      symbol,
      status: 'failed',
      detail: `限价挂单失败（${(error as Error).message}）。`,
    };
  }
}

export async function executeCancelPendingForTrader(
  ctx: PendingEntryContext,
  decision: Decision,
): Promise<ExecutionLogEntry> {
  const traderId = ctx.traderId;
  const symbol = normalizeSymbol(decision.symbol);

  const row = positionStore.pending(traderId).find((p) => p.symbol === symbol);
  if (!row) {
    return {
      action: decision.action,
      symbol,
      status: 'skipped',
      detail: `${symbol} 没有等待成交的挂单（可能已经成交或被撤销）。`,
    };
  }

  const orderId = row.entry_order_id;
  if (!orderId) {
    positionStore.close(row.id);
    return {
      action: decision.action,
      symbol,
      status: 'ok',
      detail: `${symbol} 的待成交记录没有交易所单号，已作废。`,
    };
  }

  let cancelFailure: string | null = null;
  try {
    const cancelled = await ctx.broker.cancelOrder(symbol, orderId, 'order');
    if (!cancelled) cancelFailure = '交易所拒绝了撤单请求（返回 false，未抛错）';
  } catch (error) {
    cancelFailure = (error as Error).message;
  }

  if (cancelFailure !== null) {
    const order = await ctx.broker.getOrder(symbol, orderId).catch(() => null);
    const executed = Number(order?.executedQty ?? 0) || 0;
    if (executed > 0) {
      await promotePendingEntryForTrader(ctx, row, executed, Number(order?.avgPrice) || row.entry_price);
      return {
        action: decision.action,
        symbol,
        status: 'skipped',
        detail:
          `撤单时发现 ${symbol} 那张单已经成交（${executed}）—— 撤不了，` +
          '已按原计划转为持仓并挂上模型预设保护单。',
      };
    }
    return {
      action: decision.action,
      symbol,
      status: 'failed',
      detail: `撤销 ${symbol} 的挂单失败（${cancelFailure}）；本地记录保留，下一轮继续尝试。`,
    };
  }

  const check = await verifyPostCancelPendingForTrader(ctx, row, String(orderId), '撤单');
  if (check.outcome === 'preserve') {
    return {
      action: decision.action,
      symbol,
      status: 'skipped',
      detail: check.detail,
    };
  }
  if (check.outcome === 'promoted') {
    return {
      action: decision.action,
      symbol,
      status: 'skipped',
      detail:
        `撤单前 ${symbol} 的限价挂单已成交（${check.qty} @ ${check.price}），` +
        '已按原计划转为持仓并挂上模型预设止损/止盈。',
    };
  }

  positionStore.close(row.id);
  managedThesisStore.cancelPending(traderId, symbol);
  const cancelledEntry = orderStore.findByExchangeOrderId(traderId, String(orderId));
  if (cancelledEntry && !TERMINAL_ORDER_STATUSES.includes(cancelledEntry.status)) {
    orderStore.update(cancelledEntry.id, { status: 'CANCELED', cancelSource: 'model_cancel' });
  }
  ctx.emit('info', `已撤掉 ${symbol} 的限价挂单（挂在 ${row.entry_price}，未成交），释放该入场名额。`);

  return {
    action: decision.action,
    symbol,
    status: 'ok',
    detail: `已撤掉 ${symbol} 的限价挂单（挂单价 ${row.entry_price}）—— 该入场作废，名额已释放。`,
  };
}

export async function cancelAllPendingEntriesForTrader(
  ctx: PendingEntryContext,
): Promise<number> {
  return ctx.withExchangeWriteLock(async () => {
    const traderId = ctx.traderId;
    let cancelled = 0;

    for (const row of positionStore.pending(traderId)) {
      const symbol = row.symbol;
      try {
        if (!row.entry_order_id) {
          positionStore.close(row.id);
          continue;
        }
        let cancelFailure: string | null = null;
        try {
          const ok = await ctx.broker.cancelOrder(symbol, row.entry_order_id, 'order');
          if (!ok) cancelFailure = '交易所拒绝了撤单请求（返回 false）';
        } catch (error) {
          cancelFailure = (error as Error).message;
        }

        if (cancelFailure !== null) {
          const order = await ctx.broker.getOrder(symbol, row.entry_order_id).catch(() => null);
          const executed = Number(order?.executedQty ?? 0) || 0;
          if (executed > 0) {
            await promotePendingEntryForTrader(ctx, row, executed, Number(order?.avgPrice) || row.entry_price);
            ctx.emit(
              'warn',
              `全部平仓时发现 ${symbol} 的挂单已经成交（${executed}）—— ` +
                '已按原计划转为持仓并挂上保护单（本次不平它）。',
            );
            continue;
          }
          ctx.emit('warn', `全部平仓时撤销 ${symbol} 的挂单失败（${cancelFailure}）—— 它仍然挂在交易所。`);
          continue;
        }

        const check = await verifyPostCancelPendingForTrader(
          ctx,
          row,
          String(row.entry_order_id),
          '全部平仓撤单',
        );
        if (check.outcome === 'preserve') {
          continue;
        }
        if (check.outcome === 'promoted') {
          ctx.emit(
            'warn',
            `全部平仓时发现 ${symbol} 的挂单在撤单前已成交（${check.qty}）—— ` +
              '已按原计划转为持仓并挂上保护单（本次不平它）。',
          );
          continue;
        }

        positionStore.close(row.id);
        managedThesisStore.cancelPending(traderId, symbol);
        const cancelledEntry = orderStore.findByExchangeOrderId(traderId, String(row.entry_order_id));
        if (cancelledEntry && !TERMINAL_ORDER_STATUSES.includes(cancelledEntry.status)) {
          orderStore.update(cancelledEntry.id, { status: 'CANCELED', cancelSource: 'manual' });
        }
        cancelled += 1;
      } catch (error) {
        ctx.emit('warn', `全部平仓时撤销 ${symbol} 的挂单出错：${(error as Error).message}`);
      }
    }

    if (cancelled > 0) {
      ctx.emit('info', `全部平仓：已撤掉 ${cancelled} 张还没成交的限价挂单。`);
    }
    return cancelled;
  });
}
