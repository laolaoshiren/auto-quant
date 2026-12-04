import type { CloseReason, PositionSide } from '@aq/shared';
import type {
  BinanceBroker,
  BrokerOptions,
  ExchangePosition,
  PlacedOrder,
} from '../binance/broker.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import type {
  BinanceAlgoOrderResponse,
  BinanceIncome,
  BinanceOrderResponse,
  BinanceTimeInForce,
  BinanceUserTrade,
} from '../binance/types.js';
import { createLogger } from '../logger.js';

const log = createLogger('sim:exchange');

/* -------------------------------------------------------------------------- */
/*  Trade log                                                                  */
/* -------------------------------------------------------------------------- */

export interface SimulatedFill {
  at: number;
  symbol: string;
  side: 'BUY' | 'SELL';
  purpose: 'entry' | 'exit' | 'stop_loss' | 'take_profit' | 'adjustment';
  type: string;
  quantity: number;
  price: number;
  fee: number;
  notional: number;
  /**
   * The exchange order id this fill belongs to.
   *
   * Carried so that `getUserTrades` returns ids the trading loop can match
   * against the order it just placed — which is how commission and realised PnL
   * get attached. A simulation that returned unrelated ids would silently make
   * every fee zero.
   */
  orderId: string;
  /** Populated on the closing side. */
  pnl?: number;
  closeReason?: CloseReason;
}

export interface SimulatedPriceStep {
  at: number;
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

/* -------------------------------------------------------------------------- */
/*  Position book                                                              */
/* -------------------------------------------------------------------------- */

interface SimConditionalOrder {
  kind: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  side: 'BUY' | 'SELL';
  quantity: string;
  triggerPrice: number;
  clientAlgoId: string;
  closePosition: boolean;
  reduceOnly: boolean;
  workingType: 'MARK_PRICE' | 'CONTRACT_PRICE';
  priceProtect: boolean;
  createTime: number;
}

interface ResolvedAlgoRecord {
  algoId: string;
  clientAlgoId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  orderType: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  quantity: string;
  triggerPrice: string;
  closePosition: boolean;
  reduceOnly: boolean;
  workingType: 'MARK_PRICE' | 'CONTRACT_PRICE';
  priceProtect: boolean;
  algoStatus: 'FINISHED' | 'CANCELED';
  createTime: number;
  updateTime: number;
  triggerTime: number;
}

interface SimRestingLimitOrder {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  limitPrice: number;
  timeInForce: BinanceTimeInForce;
  reduceOnly: boolean;
  createdAt: number;
  updateTime: number;
}

interface SimPosition {
  symbol: string;
  side: PositionSide;
  quantity: number;
  entryPrice: number;
  leverage: number;
  marginUsed: number;
  /** Resting conditional orders, keyed by the id we handed back. */
  protection: Map<string, SimConditionalOrder>;
  openedAt: number;
  peakPnlPercent: number;
}

export interface SimulatedExchangeOptions {
  registry: SymbolRegistry;
  startingBalance: number;
  /** Binance USDⓈ-M taker fee, as a fraction. */
  takerFeeRate?: number;
  /** How the triggering price is derived from a candle. */
  triggerMode?: 'intrabar' | 'close';
}

/**
 * A simulated USDⓈ-M futures exchange.
 *
 * This is not a stub: it maintains a real position book with margin, fills
 * market orders, and — critically — **actually triggers resting stop-loss and
 * take-profit orders when price crosses them**, using the intrabar high/low so
 * that a stop which would have been hit inside a candle is not missed.
 *
 * That behaviour is the whole point. The most dangerous class of bug in this
 * system is a position that opens but never gets its protection attached, or
 * protection that fires and is never booked as a trade. Neither can be found by
 * testing the risk engine in isolation — they only appear when price moves.
 */
export class SimulatedExchange {
  private balance: number;
  /**
   * 当前杠杆。
   *
   * **下单请求里没有这个字段** —— 币安的杠杆是另一个接口（`setLeverage`）
   * 设的，下单时它已经是账户状态的一部分。所以模拟器必须自己记着它，
   * 而不是在下单时从请求里读（原来那句 `const leverage = 3` 就是因为它读不到，
   * 只能写死 —— 于是机器人设成 5x，模拟器仍按 3x 记保证金）。
   */
  private defaultLeverage = 3;
  private readonly positions = new Map<string, SimPosition>();
  private readonly fills: SimulatedFill[] = [];
  private readonly feeRate: number;
  private readonly triggerMode: 'intrabar' | 'close';

  /** Price currently being simulated, per symbol. */
  private readonly marks = new Map<string, number>();
  private readonly candles = new Map<string, SimulatedPriceStep>();
  /**
   * Final status of algo orders that are no longer resting.
   *
   * Modelled explicitly because it is the only way to tell which of a position's
   * two protection orders actually fired: Binance removes the survivor as well,
   * so "it is not in the open list" is equally true of both. Getting this wrong
   * books every take-profit as a stop loss.
   */
  private readonly resolvedAlgo = new Map<string, ResolvedAlgoRecord>();
  private readonly restingLimits = new Map<string, SimRestingLimitOrder>();
  private nextId = 700_000;
  /** Simulated wall-clock, advanced by the replay driver. */
  private now = Date.now();

  constructor(private readonly options: SimulatedExchangeOptions) {
    this.balance = options.startingBalance;
    this.feeRate = options.takerFeeRate ?? 0.0005;
    this.triggerMode = options.triggerMode ?? 'intrabar';
  }

  get log_(): readonly SimulatedFill[] {
    return this.fills;
  }

  get startBalance(): number {
    return this.options.startingBalance;
  }

  /* ---------------------------------------------------------------------- */
  /*  Price advance + protection triggering                                  */
  /* ---------------------------------------------------------------------- */

  private recordResolvedAlgo(
    id: string,
    symbol: string,
    order: SimConditionalOrder,
    algoStatus: 'FINISHED' | 'CANCELED',
    triggerTime: number,
  ): void {
    this.resolvedAlgo.set(id, {
      algoId: id,
      clientAlgoId: order.clientAlgoId,
      symbol,
      side: order.side,
      orderType: order.kind,
      quantity: order.quantity,
      triggerPrice: String(order.triggerPrice),
      closePosition: order.closePosition,
      reduceOnly: order.reduceOnly,
      workingType: order.workingType,
      priceProtect: order.priceProtect,
      algoStatus,
      createTime: order.createTime,
      updateTime: this.now,
      triggerTime,
    });
  }

  private cancelReduceOnlyLimits(symbol: string): void {
    for (const [oid, order] of this.restingLimits) {
      if (order.symbol === symbol && order.reduceOnly) {
        this.restingLimits.delete(oid);
      }
    }
  }

  private clearAllLimitsForSymbol(symbol: string): void {
    for (const [oid, order] of this.restingLimits) {
      if (order.symbol === symbol) {
        this.restingLimits.delete(oid);
      }
    }
  }

  /**
   * Advance the simulated market by one candle.
   *
   * The order of operations mirrors reality: the candle's high/low are examined
   * for a trigger **before** the close is adopted as the new mark, so a stop that
   * was breached mid-candle fires.
   */
  advance(step: SimulatedPriceStep): void {
    this.now = step.at;
    this.candles.set(step.symbol, step);
    this.marks.set(step.symbol, step.close);

    // 1) 保守顺序：先判条件单中的 STOP_MARKET 逆向止损（同根既穿 SL 又穿 TP 一律止损优先）
    const existing = this.positions.get(step.symbol);
    if (existing) {
      const stopHit = this.findStopTrigger(existing, step);
      if (stopHit) {
        this.closePosition(existing, stopHit.price, 'stop_loss', stopHit.orderId);
        return;
      }
    }

    // 2) 检查当前标的挂着的 LIMIT 委托单（含 Maker LIMIT reduceOnly 止盈单与限价开仓单）是否触价成交
    const low = this.triggerMode === 'intrabar' ? step.low : step.close;
    const high = this.triggerMode === 'intrabar' ? step.high : step.close;
    for (const [oid, order] of [...this.restingLimits.entries()]) {
      if (order.symbol !== step.symbol) continue;
      const touched =
        order.side === 'BUY' ? low <= order.limitPrice : high >= order.limitPrice;
      if (!touched) continue;

      this.restingLimits.delete(oid);
      this.executeTradeOrder({
        symbol: order.symbol,
        side: order.side,
        type: 'LIMIT',
        quantity: order.quantity,
        fillPrice: order.limitPrice,
        orderId: order.orderId,
        reduceOnly: order.reduceOnly,
        purposeOnClose: 'take_profit',
        closeReasonOnClose: 'take_profit',
      });
    }

    // 3) 若仓位仍存且有条件止盈（TAKE_PROFIT_MARKET），再判条件止盈触发
    const remaining = this.positions.get(step.symbol);
    if (!remaining) return;

    const tpHit = this.findTargetTrigger(remaining, step);
    if (tpHit) {
      this.closePosition(remaining, tpHit.price, 'take_profit', tpHit.orderId);
      return;
    }

    this.updatePeak(remaining, step.close);
  }

  private findStopTrigger(
    position: SimPosition,
    step: SimulatedPriceStep,
  ): { price: number; orderId: string } | null {
    const isLong = position.side === 'long';
    const low = this.triggerMode === 'intrabar' ? step.low : step.close;
    const high = this.triggerMode === 'intrabar' ? step.high : step.close;

    for (const [id, order] of position.protection) {
      if (order.kind !== 'STOP_MARKET') continue;
      const breached = isLong ? low <= order.triggerPrice : high >= order.triggerPrice;
      if (breached) {
        const fillPrice = isLong
          ? Math.min(order.triggerPrice, step.open)
          : Math.max(order.triggerPrice, step.open);
        return { price: fillPrice, orderId: id };
      }
    }
    return null;
  }

  private findTargetTrigger(
    position: SimPosition,
    step: SimulatedPriceStep,
  ): { price: number; orderId: string } | null {
    const isLong = position.side === 'long';
    const low = this.triggerMode === 'intrabar' ? step.low : step.close;
    const high = this.triggerMode === 'intrabar' ? step.high : step.close;

    for (const [id, order] of position.protection) {
      if (order.kind !== 'TAKE_PROFIT_MARKET') continue;
      const breached = isLong ? high >= order.triggerPrice : low <= order.triggerPrice;
      if (breached) {
        return { price: order.triggerPrice, orderId: id };
      }
    }
    return null;
  }

  private updatePeak(position: SimPosition, markPrice: number): void {
    const pnlPercent = this.unrealizedPercent(position, markPrice);
    if (pnlPercent > position.peakPnlPercent) position.peakPnlPercent = pnlPercent;
  }

  private unrealizedPercent(position: SimPosition, markPrice: number): number {
    if (position.marginUsed <= 0) return 0;
    const isLong = position.side === 'long';
    const pnl = (isLong ? markPrice - position.entryPrice : position.entryPrice - markPrice) * position.quantity;
    return (pnl / position.marginUsed) * 100;
  }

  private closePosition(position: SimPosition, price: number, reason: CloseReason, orderId: string): void {
    const isLong = position.side === 'long';
    const pnl = (isLong ? price - position.entryPrice : position.entryPrice - price) * position.quantity;
    const fee = price * position.quantity * this.feeRate;

    // A stop or target closes the whole position via `closePosition=true`, so the
    // resting protection disappears with it: the one that fired is FINISHED and
    // any survivor is CANCELED.
    for (const [id, order] of position.protection) {
      const fired = id === orderId;
      this.recordResolvedAlgo(
        id,
        position.symbol,
        order,
        fired ? 'FINISHED' : 'CANCELED',
        fired ? this.now : 0,
      );
    }
    position.protection.clear();
    this.cancelReduceOnlyLimits(position.symbol);
    this.balance += pnl - fee;
    this.positions.delete(position.symbol);

    this.fills.push({
      at: this.now,
      symbol: position.symbol,
      side: isLong ? 'SELL' : 'BUY',
      purpose: reason === 'stop_loss' ? 'stop_loss' : 'take_profit',
      type: reason === 'stop_loss' ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET',
      quantity: position.quantity,
      price,
      fee,
      notional: price * position.quantity,
      orderId,
      pnl: pnl - fee,
      closeReason: reason,
    });

    log.info(
      `[sim] ${position.symbol} ${reason === 'stop_loss' ? '触发止损' : '触发止盈'} @ ${price} → ${pnl - fee >= 0 ? '+' : ''}${(pnl - fee).toFixed(2)} USDT`,
      { orderId },
    );
  }

  /* ---------------------------------------------------------------------- */
  /*  Broker surface                                                         */
  /* ---------------------------------------------------------------------- */

  /** Equity = realised balance + unrealised PnL at the current marks. */
  private equity(): number {
    let equity = this.balance;
    for (const position of this.positions.values()) {
      const mark = this.marks.get(position.symbol) ?? position.entryPrice;
      const isLong = position.side === 'long';
      equity += (isLong ? mark - position.entryPrice : position.entryPrice - mark) * position.quantity;
    }
    return equity;
  }

  private marginUsed(): number {
    let used = 0;
    for (const position of this.positions.values()) used += position.marginUsed;
    return used;
  }

  async getAccountState() {
    const equity = this.equity();
    const margin = this.marginUsed();
    return {
      equity,
      walletBalance: this.balance,
      availableBalance: Math.max(0, equity - margin),
      unrealizedPnl: equity - this.balance,
      marginUsed: margin,
      openOrderMargin: 0,
    };
  }

  async getPositions(symbol?: string): Promise<ExchangePosition[]> {
    const rows: ExchangePosition[] = [];
    for (const position of this.positions.values()) {
      if (symbol && position.symbol !== symbol) continue;
      const mark = this.marks.get(position.symbol) ?? position.entryPrice;
      const isLong = position.side === 'long';
      const unrealized = (isLong ? mark - position.entryPrice : position.entryPrice - mark) * position.quantity;
      rows.push({
        symbol: position.symbol,
        side: position.side,
        quantity: position.quantity,
        entryPrice: position.entryPrice,
        markPrice: mark,
        leverage: position.leverage,
        liquidationPrice: isLong ? position.entryPrice * 0.6 : position.entryPrice * 1.4,
        unrealizedPnl: unrealized,
        unrealizedPnlPercent: position.marginUsed > 0 ? (unrealized / position.marginUsed) * 100 : 0,
        marginUsed: position.marginUsed,
        notional: mark * position.quantity,
        marginType: 'cross',
      });
    }
    return rows;
  }

  async setLeverage(_symbol: string, leverage: number) {
    this.defaultLeverage = leverage;
    return { ok: true, leverage };
  }

  async setMarginType() {
    return true;
  }

  async isHedgeMode() {
    return false;
  }

  async ensureOneWayMode() {
    return { changed: false, warning: null };
  }

  async placeOrder(request: Parameters<BinanceBroker['placeOrder']>[0]): Promise<PlacedOrder> {
    const symbol = request.symbol;
    const id = String(this.nextId++);
    const mark = this.marks.get(symbol);
    if (!mark || mark <= 0) throw new Error(`模拟交易所没有 ${symbol} 的价格`);

    const isConditional =
      request.type === 'STOP_MARKET' || request.type === 'TAKE_PROFIT_MARKET';

    if (isConditional) {
      const position = this.positions.get(symbol);
      if (!position) throw new Error(`${symbol} 没有持仓，无法挂保护单`);
      if (!(request.triggerPrice && request.triggerPrice > 0)) {
        throw new Error('条件单缺少触发价');
      }

      // Binance rejects a stop on the wrong side of the market with -2021, and
      // the simulation mirrors that so the bot hits it in testing, not in
      // production.
      const isLong = position.side === 'long';
      const isStop = request.type === 'STOP_MARKET';
      const valid = isStop
        ? isLong
          ? request.triggerPrice < mark
          : request.triggerPrice > mark
        : isLong
          ? request.triggerPrice > mark
          : request.triggerPrice < mark;
      if (!valid) {
        throw new Error(
          `模拟交易所拒绝：触发价 ${request.triggerPrice} 会立即触发（标记价 ${mark}）`,
        );
      }

      /*
       * Snap the trigger price to the symbol's tick — the **broker's** job.
       *
       * This class stands in for `BinanceBroker` in the trading pipeline, so it
       * has to have the same contract. The real broker rounds quantity to
       * `stepSize` and trigger prices to `tickSize` before sending, precisely
       * because Binance answers `-1111 Precision is over the maximum defined for
       * this asset` otherwise and the stop is never placed.
       *
       * An earlier version of this method *rejected* off-tick prices instead of
       * rounding them. That modelled the wrong layer: Binance never sees an
       * off-tick price from a correct client, so the simulation became stricter
       * than reality and `npm run sim` failed 13/15 on scenarios the real system
       * handles fine.
       *
       * The regression guard for "did the broker forget to round?" lives where it
       * belongs — `binance/orders.test.ts` asserts that `BinanceBroker.placeOrder`
       * sends a tick-aligned trigger. Asserting it here would test the wrong code
       * path, since the simulation never calls the real broker.
       */
      const rawTrigger = request.triggerPrice;
      const triggerPrice = this.options.registry.roundTriggerPrice(
        symbol,
        rawTrigger,
        request.type,
        request.side,
        mark,
      );
      if (!(triggerPrice > 0)) {
        throw new Error(`模拟交易所拒绝：${symbol} 的触发价 ${rawTrigger} 取整后为 0`);
      }
      // The rounded value must still sit on the correct side of the market; this
      // mirrors the broker's post-rounding validation.
      if (!this.options.registry.isValidTrigger(triggerPrice, request.type, request.side, mark)) {
        throw new Error(
          `模拟交易所拒绝：触发价 ${triggerPrice} 会立即触发（标记价 ${mark}）（-2021）`,
        );
      }

      const clientAlgoId = request.clientOrderId ?? id;
      position.protection.set(id, {
        kind: request.type as 'STOP_MARKET' | 'TAKE_PROFIT_MARKET',
        side: request.side,
        quantity: String(request.quantity ?? 0),
        triggerPrice,
        clientAlgoId,
        closePosition: request.closePosition ?? false,
        reduceOnly: request.reduceOnly ?? false,
        workingType: request.workingType ?? 'MARK_PRICE',
        priceProtect: request.priceProtect ?? true,
        createTime: this.now,
      });

      const raw: BinanceAlgoOrderResponse = {
        algoId: Number(id),
        clientAlgoId,
        algoType: 'CONDITIONAL',
        orderType: request.type as BinanceAlgoOrderResponse['orderType'],
        symbol,
        side: request.side,
        positionSide: 'BOTH',
        timeInForce: 'GTC',
        quantity: String(request.quantity ?? 0),
        algoStatus: 'NEW',
        triggerPrice: String(triggerPrice),
        price: '0',
        closePosition: request.closePosition ?? false,
        reduceOnly: request.reduceOnly ?? false,
        workingType: request.workingType ?? 'MARK_PRICE',
        priceProtect: request.priceProtect ?? true,
        createTime: this.now,
        updateTime: this.now,
        triggerTime: 0,
      };
      return {
        kind: 'algo',
        id,
        clientId: raw.clientAlgoId,
        symbol,
        side: request.side,
        type: request.type,
        status: 'NEW',
        avgPrice: 0,
        executedQty: 0,
        terminal: false,
        raw,
      };
    }

    /* --- Market / limit --------------------------------------------------- */
    const quantity = request.quantity ?? 0;
    if (quantity <= 0) throw new Error('下单数量为 0');

    const isLimitOrder = request.type === 'LIMIT';
    if (isLimitOrder) {
      const rawLimit = request.price ?? 0;
      if (!(rawLimit > 0) || !Number.isFinite(rawLimit)) {
        throw new Error('限价单缺少有效委托价');
      }
      const limitPrice = this.options.registry.roundLimitPrice(symbol, rawLimit, 'nearest');
      const tif = request.timeInForce ?? 'GTC';
      const reduceOnly = request.reduceOnly ?? false;
      const existing = this.positions.get(symbol);
      const incomingIsLong = request.side === 'BUY';
      const sameDirection = existing ? (existing.side === 'long') === incomingIsLong : false;
      if (reduceOnly && (!existing || sameDirection)) {
        throw new Error('模拟交易所拒绝：当前无反向持仓，ReduceOnly Order is rejected (-2022)');
      }

      const touchedNow = request.side === 'BUY' ? limitPrice >= mark : limitPrice <= mark;
      if (tif === 'GTX' && touchedNow) {
        throw new Error(
          `模拟交易所拒绝：Post Only order will be rejected because it would immediately match (limit=${limitPrice}, mark=${mark}) (-5022)`,
        );
      }

      if (!touchedNow) {
        const clientOrderId = request.clientOrderId ?? id;
        this.restingLimits.set(id, {
          orderId: id,
          clientOrderId,
          symbol,
          side: request.side,
          quantity,
          limitPrice,
          timeInForce: tif,
          reduceOnly,
          createdAt: this.now,
          updateTime: this.now,
        });

        const raw: BinanceOrderResponse = {
          orderId: Number(id),
          clientOrderId,
          symbol,
          side: request.side,
          type: 'LIMIT',
          status: 'NEW',
          avgPrice: '0',
          executedQty: '0',
          origQty: String(quantity),
          price: String(limitPrice),
          cumQty: '0',
          cumQuote: '0',
          reduceOnly,
          positionSide: 'BOTH',
          stopPrice: '0',
          closePosition: false,
          timeInForce: tif,
          origType: 'LIMIT',
          updateTime: this.now,
          workingType: 'MARK_PRICE',
          priceProtect: false,
        };
        return {
          kind: 'order',
          id,
          clientId: clientOrderId,
          symbol,
          side: request.side,
          type: 'LIMIT',
          status: 'NEW',
          avgPrice: 0,
          executedQty: 0,
          terminal: false,
          raw,
        };
      }

      // 立即穿价可成交的非 GTX LIMIT 单：按不超过限价的实时对价成交
      const crossFillPrice =
        request.side === 'BUY' ? Math.min(mark, limitPrice) : Math.max(mark, limitPrice);
      const executedQty = this.executeTradeOrder({
        symbol,
        side: request.side,
        type: 'LIMIT',
        quantity,
        fillPrice: crossFillPrice,
        orderId: id,
        reduceOnly,
        purposeOnClose: 'exit',
        closeReasonOnClose: 'model_decision',
      });
      const raw: BinanceOrderResponse = {
        orderId: Number(id),
        clientOrderId: request.clientOrderId ?? id,
        symbol,
        side: request.side,
        type: 'LIMIT',
        status: 'FILLED',
        avgPrice: String(crossFillPrice),
        executedQty: String(executedQty),
        origQty: String(quantity),
        price: String(limitPrice),
        cumQty: String(executedQty),
        cumQuote: String(crossFillPrice * executedQty),
        reduceOnly,
        positionSide: 'BOTH',
        stopPrice: '0',
        closePosition: false,
        timeInForce: tif,
        origType: 'LIMIT',
        updateTime: this.now,
        workingType: 'MARK_PRICE',
        priceProtect: false,
      };
      return {
        kind: 'order',
        id,
        clientId: raw.clientOrderId,
        symbol,
        side: request.side,
        type: 'LIMIT',
        status: 'FILLED',
        avgPrice: crossFillPrice,
        executedQty,
        terminal: true,
        raw,
      };
    }

    const executedQty = this.executeTradeOrder({
      symbol,
      side: request.side,
      type: request.type,
      quantity,
      fillPrice: mark,
      orderId: id,
      reduceOnly: request.reduceOnly ?? false,
      purposeOnClose: 'exit',
      closeReasonOnClose: 'model_decision',
    });

    const raw: BinanceOrderResponse = {
      orderId: Number(id),
      clientOrderId: request.clientOrderId ?? id,
      symbol,
      side: request.side,
      type: request.type as BinanceOrderResponse['type'],
      status: 'FILLED',
      avgPrice: String(mark),
      executedQty: String(executedQty),
      origQty: String(quantity),
      price: '0',
      cumQty: String(executedQty),
      cumQuote: String(mark * executedQty),
      reduceOnly: request.reduceOnly ?? false,
      positionSide: 'BOTH',
      stopPrice: '0',
      closePosition: false,
      timeInForce: 'GTC',
      origType: request.type as BinanceOrderResponse['origType'],
      updateTime: this.now,
      workingType: 'MARK_PRICE',
      priceProtect: false,
    };

    return {
      kind: 'order',
      id,
      clientId: raw.clientOrderId,
      symbol,
      side: request.side,
      type: request.type,
      status: 'FILLED',
      avgPrice: mark,
      executedQty,
      terminal: true,
      raw,
    };
  }

  private executeTradeOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: string;
    quantity: number;
    fillPrice: number;
    orderId: string;
    reduceOnly: boolean;
    purposeOnClose: SimulatedFill['purpose'];
    closeReasonOnClose: CloseReason;
  }): number {
    const { symbol, side, type, quantity, fillPrice, orderId } = params;
    const fee = fillPrice * quantity * this.feeRate;
    const existing = this.positions.get(symbol);
    const incomingIsLong = side === 'BUY';
    const sameDirection = existing ? (existing.side === 'long') === incomingIsLong : false;

    if (existing && sameDirection) {
      if (params.reduceOnly) return 0;
      const newQty = existing.quantity + quantity;
      const newEntry = (existing.entryPrice * existing.quantity + fillPrice * quantity) / newQty;
      this.balance -= fee;
      this.positions.set(symbol, {
        ...existing,
        quantity: newQty,
        entryPrice: newEntry,
        marginUsed: (newQty * newEntry) / existing.leverage,
      });
      this.fills.push({
        at: this.now,
        symbol,
        side,
        purpose: 'entry',
        type,
        quantity,
        price: fillPrice,
        fee,
        notional: fillPrice * quantity,
        orderId,
      });
      return quantity;
    }

    if (existing) {
      const closing = Math.min(quantity, existing.quantity);
      const isLong = existing.side === 'long';
      const pnl = (isLong ? fillPrice - existing.entryPrice : existing.entryPrice - fillPrice) * closing;
      const closingFee = fee * (closing / quantity);
      this.balance += pnl - closingFee;

      if (closing >= existing.quantity) {
        for (const [pid, order] of existing.protection) {
          this.recordResolvedAlgo(pid, symbol, order, 'CANCELED', 0);
        }
        existing.protection.clear();
        this.cancelReduceOnlyLimits(symbol);
        this.positions.delete(symbol);
      } else {
        const remaining = existing.quantity - closing;
        this.positions.set(symbol, {
          ...existing,
          quantity: remaining,
          marginUsed: (remaining * existing.entryPrice) / existing.leverage,
        });
      }

      this.fills.push({
        at: this.now,
        symbol,
        side,
        purpose: params.purposeOnClose,
        type,
        quantity: closing,
        price: fillPrice,
        fee: closingFee,
        notional: fillPrice * closing,
        orderId,
        pnl: pnl - closingFee,
        closeReason: params.closeReasonOnClose,
      });
      return closing;
    }

    if (params.reduceOnly) return 0;

    const leverage = this.defaultLeverage;
    this.balance -= fee;
    this.positions.set(symbol, {
      symbol,
      side: incomingIsLong ? 'long' : 'short',
      quantity,
      entryPrice: fillPrice,
      leverage,
      marginUsed: (fillPrice * quantity) / leverage,
      protection: new Map(),
      openedAt: this.now,
      peakPnlPercent: 0,
    });
    this.fills.push({
      at: this.now,
      symbol,
      side,
      purpose: 'entry',
      type,
      quantity,
      price: fillPrice,
      fee,
      notional: fillPrice * quantity,
      orderId,
    });
    return quantity;
  }

  async waitForFill(order: PlacedOrder) {
    return order;
  }

  /** Cancel every resting order for a symbol — both flavours, like the real broker. */
  async cancelAllOrders(symbol: string): Promise<void> {
    this.clearAllLimitsForSymbol(symbol);
    const position = this.positions.get(symbol);
    if (!position) return;
    for (const [id, order] of position.protection) {
      this.recordResolvedAlgo(id, symbol, order, 'CANCELED', 0);
    }
    position.protection.clear();
  }

  /**
   * Query one algo order by id, including ones that are no longer open.
   *
   * This is what lets the trading loop distinguish "the stop fired" from "the
   * target fired" after the position is gone.
   */
  async getAlgoOrder(algoId: string | number): Promise<BinanceAlgoOrderResponse | null> {
    const id = String(algoId);

    for (const position of this.positions.values()) {
      const order = position.protection.get(id);
      if (!order) continue;
      return {
        algoId,
        clientAlgoId: order.clientAlgoId,
        algoType: 'CONDITIONAL',
        orderType: order.kind,
        symbol: position.symbol,
        side: order.side,
        positionSide: 'BOTH',
        timeInForce: 'GTC',
        quantity: order.quantity,
        algoStatus: 'NEW',
        triggerPrice: String(order.triggerPrice),
        price: '0',
        closePosition: order.closePosition,
        reduceOnly: order.reduceOnly,
        workingType: order.workingType,
        priceProtect: order.priceProtect,
        createTime: order.createTime,
        updateTime: this.now,
        triggerTime: 0,
      };
    }

    const resolved = this.resolvedAlgo.get(id);
    if (!resolved) return null;

    return {
      algoId,
      clientAlgoId: resolved.clientAlgoId,
      algoType: 'CONDITIONAL',
      orderType: resolved.orderType,
      symbol: resolved.symbol,
      side: resolved.side,
      positionSide: 'BOTH',
      timeInForce: 'GTC',
      quantity: resolved.quantity,
      algoStatus: resolved.algoStatus,
      triggerPrice: resolved.triggerPrice,
      price: '0',
      closePosition: resolved.closePosition,
      reduceOnly: resolved.reduceOnly,
      workingType: resolved.workingType,
      priceProtect: resolved.priceProtect,
      createTime: resolved.createTime,
      updateTime: resolved.updateTime,
      triggerTime: resolved.triggerTime,
    };
  }

  /** 查询当前挂着的普通限价委托（含 Maker LIMIT reduceOnly 止盈单与挂单入场）。 */
  async getOpenOrders(symbol?: string): Promise<BinanceOrderResponse[]> {
    const rows: BinanceOrderResponse[] = [];
    for (const order of this.restingLimits.values()) {
      if (symbol && order.symbol !== symbol) continue;
      rows.push({
        orderId: Number(order.orderId),
        clientOrderId: order.clientOrderId,
        symbol: order.symbol,
        side: order.side,
        type: 'LIMIT',
        status: 'NEW',
        avgPrice: '0',
        executedQty: '0',
        origQty: String(order.quantity),
        price: String(order.limitPrice),
        cumQty: '0',
        cumQuote: '0',
        reduceOnly: order.reduceOnly,
        positionSide: 'BOTH',
        stopPrice: '0',
        closePosition: false,
        timeInForce: order.timeInForce,
        origType: 'LIMIT',
        updateTime: order.updateTime,
        workingType: 'MARK_PRICE',
        priceProtect: false,
      });
    }
    return rows;
  }

  async getOpenAlgoOrders(symbol?: string): Promise<BinanceAlgoOrderResponse[]> {
    const rows: BinanceAlgoOrderResponse[] = [];
    for (const position of this.positions.values()) {
      if (symbol && position.symbol !== symbol) continue;
      for (const [id, order] of position.protection) {
        rows.push({
          algoId: Number(id),
          clientAlgoId: order.clientAlgoId,
          algoType: 'CONDITIONAL',
          orderType: order.kind,
          symbol: position.symbol,
          side: order.side,
          positionSide: 'BOTH',
          timeInForce: 'GTC',
          quantity: order.quantity,
          algoStatus: 'NEW',
          triggerPrice: String(order.triggerPrice),
          price: '0',
          closePosition: order.closePosition,
          reduceOnly: order.reduceOnly,
          workingType: order.workingType,
          priceProtect: order.priceProtect,
          createTime: order.createTime,
          updateTime: this.now,
          triggerTime: 0,
        });
      }
    }
    return rows;
  }

  /** 按单号撤掉模拟器中挂着的普通限价单或保护条件单（撤条件单同步保留 CANCELED 终态）。 */
  async cancelOrder(symbol: string, orderId: string | number): Promise<boolean> {
    const id = String(orderId);
    const limitOrder = this.restingLimits.get(id);
    if (limitOrder && limitOrder.symbol === symbol) {
      this.restingLimits.delete(id);
      return true;
    }
    const position = this.positions.get(symbol);
    if (!position) return true;
    const cond = position.protection.get(id);
    if (cond) {
      this.recordResolvedAlgo(id, symbol, cond, 'CANCELED', 0);
      position.protection.delete(id);
    }
    return true;
  }

  /**
   * 回放里不存在资金费结算，所以**必须返回空数组**，而不是省略这个方法。
   *
   * `AutoTrader` 在平仓时会读一次 `/fapi/v1/income` 把资金费记进这一笔（§2.5）。
   * 方法缺失时每次平仓都会打一条 `getIncome is not a function` 的警告 ——
   * 降级行为本身是对的（记 0 并明确告警），但**模拟运行里刷出的一屏警告会把
   * 真正的问题淹掉**，而模拟的价值恰恰在于"出了异常一眼能看见"。
   *
   * 返回空数组表达的是"这段时间没有资金费"，语义正确，且与实际部署一致：
   * 一次 5 分钟的回放本来就跨不过 8 小时的结算点。
   */
  async getIncome(): Promise<BinanceIncome[]> {
    return [];
  }

  async getUserTrades(symbol: string, limit = 50): Promise<BinanceUserTrade[]> {
    return this.fills
      .filter((f) => f.symbol === symbol)
      .slice(-limit)
      .map((f) => ({
        symbol: f.symbol,
        id: Number(f.orderId),
        // Must match the id handed back from `placeOrder`, otherwise the trading
        // loop cannot attribute commission to the order it just sent.
        orderId: Number(f.orderId),
        side: f.side,
        positionSide: 'BOTH' as const,
        price: String(f.price),
        qty: String(f.quantity),
        quoteQty: String(f.notional),
        realizedPnl: String(f.pnl ?? 0),
        marginAsset: 'USDT',
        commission: String(f.fee),
        commissionAsset: 'USDT',
        time: f.at,
        maker: false,
        buyer: f.side === 'BUY',
      }));
  }

  async getMarkPrice(symbol: string): Promise<number> {
    return this.marks.get(symbol) ?? 0;
  }

  /**
   * 这个标的的杠杆上界 —— 模拟环境里给一个**宽松的上界**。
   *
   * ## ⚠️ 这个方法曾经**不存在**，而 CI 抓不到
   *
   * `simulate.ts` 把它当作 `BinanceBroker` 用，靠的是一句
   * `exchange as unknown as BinanceBroker` —— **类型断言把"缺方法"完全藏住了**：
   * 类型检查通过、单元测试通过，一直到**端到端模拟**才炸：
   *
   *     第 69 轮失败：this.deps.broker.getMaxLeverage is not a function
   *     7/18 项通过，11 项失败
   *
   * 补上它是为了**模拟能跑完**；但更该记住的是那个断言 —— 它让"这个桩不完整"
   * 这件事没有任何静态证据。（单元测试侧的 `FakeBroker` 实现了完整接口，
   * 所以它一直是对的。）
   *
   * ## 为什么返回 125 而不是 `null`
   *
   * 生产实现读 `leverageBracket` 的真实档位；读不到才返回 `null`（"不知道"），
   * 调用方据此退回"只用配置的上限"。模拟环境**故意给一个偏乐观的上界** ——
   * 那与生产注释里的取舍一致：「**宁可在这里给一个偏乐观的上界，也不要凭空
   * 收紧模型的可用空间**」。返回 `null` 也能跑，但会让模拟测不到杠杆钳制那一段。
   */
  async getMaxLeverage(_symbol: string): Promise<number | null> {
    return 125;
  }

  /** Latest candle, so a test can inspect what price the bot just saw. */
  lastCandle(symbol: string): SimulatedPriceStep | undefined {
    return this.candles.get(symbol);
  }

  /** Set a price without a candle, used for single-shot checks. */
  setMark(symbol: string, price: number): void {
    this.marks.set(symbol, price);
  }
}

export type { BrokerOptions };
