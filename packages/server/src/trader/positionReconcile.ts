/**
 * 持仓对账与缺失保护单巡检恢复模块（从 `autoTrader.ts` 阶段 2 纯搬抽出，行为零变化）：
 * - 持仓对账与外部手工仓位收养（`reconcilePositionsForTrader`）
 * - 缺失保护单周期巡检与自动补挂（`ensureStopsOnOpenPositionsForTrader`）
 * - 已消失持仓的平仓归因与出场价恢复（`bookVanishedPositionForTrader`、`detectCloseReasonForPosition`、`reasonFromPrice`、`lastFillForSymbol`）
 * - 兜底止损价公式单一来源（`fallbackStopPrice`）
 */
import type { CloseReason } from '@aq/shared';

import type { ExchangePosition } from '../binance/broker.js';
import type { BinanceAlgoOrderResponse, BinanceUserTrade } from '../binance/types.js';
import { getDb } from '../db/index.js';
import { positions as positionStore } from '../store/repositories.js';

type PositionRow = ReturnType<typeof positionStore.open>[number];

/** 旧订单可能缺字段；明确非平仓的条件委托、异向委托与终态委托不能充当保护。 */
export function isProtectiveOrder(
  order: { side?: string; algoStatus?: string; closePosition?: boolean; reduceOnly?: boolean },
  exitSide: 'BUY' | 'SELL' | null,
): boolean {
  if (exitSide && order.side && order.side !== exitSide) return false;
  if (order.algoStatus && order.algoStatus !== 'NEW') return false;
  return order.closePosition !== false || order.reduceOnly !== false;
}

export interface ReplaceProtectionParams {
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  stop: number | null;
  target: number | null;
  traderId: number;
  preserveStop?: { stop: number | null; stopOrderId: string | null };
  preserveTarget?: { target: number | null; tpOrderId: string | null };
}

export interface ReplaceProtectionOutcome {
  stopPlaced: boolean;
  targetPlaced: boolean;
  failures: string[];
}

/**
 * 按**兜底比例**算一个止损价：`基准价 ± 基准价 × 比例%`。
 *
 * §5.4 金额/价格算式单一来源：收养与补挂用 `entryPrice`，加仓用成交价，减仓用减仓价。
 */
export function fallbackStopPrice(
  referencePrice: number,
  isLong: boolean,
  percent: number,
): number {
  const distance = referencePrice * (percent / 100);
  return isLong ? referencePrice - distance : referencePrice + distance;
}

/**
 * 实盘持仓对账：刷新存活仓位峰值浮盈、记账已消失仓位、收养外部手工仓位、最后巡检缺失保护单。
 *
 * 注意：模拟盘早退（`settleDryRunPositions`）在调用方 `AutoTrader.reconcilePositions` 入口处执行。
 */
export async function reconcilePositionsForTrader(input: {
  traderId: number;
  exchangeAccountId: number | null | undefined;
  isDryRun: boolean;
  exchangePositions: ExchangePosition[];
  getFallbackStopLossPercent: () => number;
  getOpenOrders?: (symbol: string) => Promise<unknown[]>;
  getOpenAlgoOrders: (symbol: string) => Promise<BinanceAlgoOrderResponse[]>;
  getOrder?: (symbol: string, orderId: string) => Promise<{ status?: string; executedQty?: string | number; avgPrice?: string | number } | null>;
  cancelOrder?: (symbol: string, orderId: string, kind?: 'order' | 'algo') => Promise<boolean>;
  promotePendingEntry?: (row: PositionRow, executedQty: number, avgPrice: number) => Promise<void>;
  replacePositionProtection: (params: ReplaceProtectionParams) => Promise<ReplaceProtectionOutcome>;
  bookVanishedPosition: (local: PositionRow) => Promise<void>;
  ensureStopsOnOpenPositions: (exchangePositions: ExchangePosition[]) => Promise<void>;
  emit: (level: 'info' | 'warn' | 'error', message: string) => void;
}): Promise<void> {
  const traderId = input.traderId;
  const exchangeBySymbol = new Map(input.exchangePositions.map((p) => [p.symbol, p]));
  const localOpen = positionStore.open(traderId);
  const accountId = input.exchangeAccountId;
  const otherTraderOpenSymbols =
    typeof accountId === 'number' && accountId > 0
      ? positionStore.openSymbolsForOtherTradersOnAccount(accountId, traderId)
      : new Set<string>();
  const replacedOppositeSymbols = new Set<string>();

  for (const local of localOpen) {
    const live = exchangeBySymbol.get(local.symbol);
    if (live) {
      if (live.side !== local.side) {
        if (otherTraderOpenSymbols.has(local.symbol)) {
          input.emit(
            'warn',
            `${local.symbol} 方向发生漂移（本地 ${local.side} vs 交易所 ${live.side}），但同账户其它机器人持有该标的，暂不自动结清旧方向或收养新方向。`,
          );
          continue;
        }
        input.emit(
          'warn',
          `${local.symbol} 持仓方向漂移（本地 ${local.side} → 交易所 ${live.side}），先结清旧方向账本再收养新持仓。`,
        );
        await input.bookVanishedPosition(local);
        if (!positionStore.getOpenBySymbol(traderId, local.symbol)) {
          replacedOppositeSymbols.add(local.symbol);
        }
        continue;
      }

      // Still open: ratchet the peak profit used by the drawdown guard.
      positionStore.updatePeak(traderId, local.symbol, live.unrealizedPnlPercent);
      /* P0-3：检测并同步交易所实际持仓数量 / 入场均价漂移至本地 positions（若有未结清 PARTIALLY_FILLED 平仓尝试，保留局部数量待历史对账核销，避免丢腿）。 */
      const hasUnbookedPartialExit =
        getDb().get<{ id: number }>(
          `SELECT id FROM orders
           WHERE trader_id = ? AND symbol = ? AND purpose = 'exit'
             AND status = 'PARTIALLY_FILLED'
             AND julianday(created_at) >= julianday(?) - 0.0001
           LIMIT 1`,
          traderId,
          local.symbol,
          local.opened_at,
        ) !== undefined;
      const qtyDrifted =
        !hasUnbookedPartialExit &&
        live.quantity > 0 &&
        Math.abs(live.quantity - local.quantity) > Math.max(1e-8, local.quantity * 1e-4);
      const nextEntry = live.entryPrice > 0 ? live.entryPrice : local.entry_price;
      const entryDrifted =
        live.entryPrice > 0 &&
        Math.abs(live.entryPrice - local.entry_price) > Math.max(1e-9, local.entry_price * 1e-4);
      if (qtyDrifted || entryDrifted) {
        const nextQty = qtyDrifted ? live.quantity : local.quantity;
        const nextMargin =
          live.marginUsed > 0 && qtyDrifted
            ? live.marginUsed
            : (nextQty * nextEntry) / Math.max(1, local.leverage);
        positionStore.resize(traderId, local.symbol, {
          quantity: nextQty,
          entryPrice: nextEntry,
          marginUsed: nextMargin,
        });
        input.emit(
          'warn',
          `${local.symbol} 持仓数量/均价漂移已同步至交易所真实值：数量 ${local.quantity} → ${nextQty}，均价 ${local.entry_price} → ${nextEntry}。`,
        );
      }
      continue;
    }

    await input.bookVanishedPosition(local);
  }

  // Positions opened outside the bot (a manual trade) are adopted rather than
  // ignored: the model should manage what is actually there.
  // 多机器人共用同一交易所账户时，先排除已被同账户其它机器人持有的标的，
  // 绝不抢占他机仓位或撤改其保护单。
  for (const live of input.exchangePositions) {
    if (!replacedOppositeSymbols.has(live.symbol) && localOpen.some((p) => p.symbol === live.symbol)) {
      continue;
    }
    if (otherTraderOpenSymbols.has(live.symbol)) continue;

    /*
     * P1-7：收养未知交易所仓位前先查本地 pending 行，命中同标的同方向限价挂单时
     * 直接按该 pending 行的预设 SL/TP 转正并挂保护单，避免被当成外部手工仓位挂错 2.5% 兜底止损。
     */
    const pendingMatch = positionStore
      .pending(traderId)
      .find((p) => p.symbol === live.symbol && p.side === live.side);
    if (pendingMatch) {
      let finalQty = live.quantity;
      let actualEntry = live.entryPrice > 0 ? live.entryPrice : pendingMatch.entry_price;
      let shouldPromotePending = true;
      if (pendingMatch.entry_order_id && input.getOrder) {
        const ord = await input.getOrder(live.symbol, String(pendingMatch.entry_order_id)).catch(() => null);
        const execQty = ord ? Number(ord.executedQty) || 0 : 0;
        if (ord?.status === 'NEW' && execQty === 0) {
          // 交易所上的同向仓位是外部/手工开的，本地 LIMIT 挂单仍 0 成交挂在盘口！
          // 绝不可把未成交挂单误标为 FILLED 转正（否则盘口挂单继续存活，后续触价会直接翻倍加仓）。
          shouldPromotePending = false;
          input.emit(
            'warn',
            `仓位对账发现 ${live.symbol} 存在同向交易所持仓，但本地限价入场单 #${pendingMatch.entry_order_id} 仍为 NEW（0 成交）—— 不将其误转正，改按独立持仓收养保护。`,
          );
        } else if (ord?.status === 'PARTIALLY_FILLED') {
          const canceled = await input.cancelOrder?.(live.symbol, String(pendingMatch.entry_order_id), 'order').catch(() => false);
          if (!canceled) {
            input.emit(
              'warn',
              `${live.symbol} 部分成交入场单 #${pendingMatch.entry_order_id} 撤余单未确认成功，按交易所当前实仓数量同步保护。`,
            );
          }
          const finalOrd = await input.getOrder(live.symbol, String(pendingMatch.entry_order_id)).catch(() => null);
          if (finalOrd && Number(finalOrd.executedQty) > 0) {
            finalQty = Math.max(live.quantity, Number(finalOrd.executedQty));
            actualEntry = Number(finalOrd.avgPrice) || actualEntry;
          }
        } else if (ord && execQty > 0) {
          finalQty = Math.max(live.quantity, execQty);
          actualEntry = Number(ord.avgPrice) || actualEntry;
        }
      }
      if (shouldPromotePending) {
        if (input.promotePendingEntry) {
          await input.promotePendingEntry(pendingMatch, finalQty, actualEntry);
        } else {
          const actualMargin =
            live.marginUsed > 0
              ? live.marginUsed
              : (finalQty * actualEntry) / Math.max(1, pendingMatch.leverage);
          positionStore.promote(
            traderId,
            live.symbol,
            { quantity: finalQty, entryPrice: actualEntry, marginUsed: actualMargin },
            pendingMatch.id,
          );
          input.emit(
            'info',
            `仓位对账命中本地待成交限价单 ${live.symbol}，已按预设保护位（止损 ${pendingMatch.stop_loss ?? '无'} / 止盈 ${pendingMatch.take_profit ?? '无'}）转正并挂单。`,
          );
          await input.replacePositionProtection({
            symbol: live.symbol,
            side: live.side,
            quantity: finalQty,
            stop: pendingMatch.stop_loss,
            target: pendingMatch.take_profit,
            traderId,
          });
        }
        continue;
      }
    }

    let existingStop: { price: number; orderId: string } | null = null;
    let existingTarget: { price: number; orderId: string } | null = null;
    if (!input.isDryRun) {
      try {
        const [openAlgos, openRegular] = await Promise.all([
          input.getOpenAlgoOrders(live.symbol),
          input.getOpenOrders ? input.getOpenOrders(live.symbol).catch(() => []) : Promise.resolve([]),
        ]);
        for (const o of openAlgos) {
          if (!isProtectiveOrder(o, live.side === 'long' ? 'SELL' : 'BUY')) continue;
          const kind = String((o as { orderType?: string }).orderType ?? '');
          const trigger = Number((o as { triggerPrice?: string | number }).triggerPrice ?? 0);
          const id = String((o as { algoId?: string | number }).algoId ?? '');
          if (!(trigger > 0)) continue;
          if (!existingStop && kind.includes('STOP')) existingStop = { price: trigger, orderId: id };
          if (!existingTarget && kind.includes('TAKE_PROFIT')) {
            existingTarget = { price: trigger, orderId: id };
          }
        }
        if (!existingTarget) {
          const expectedExitSide = live.side === 'long' ? 'SELL' : 'BUY';
          for (const o of openRegular) {
            const type = String((o as { type?: unknown }).type ?? '');
            const reduceOnly = (o as { reduceOnly?: unknown }).reduceOnly === true;
            const side = String((o as { side?: unknown }).side ?? '');
            const price = Number((o as { price?: unknown }).price ?? 0);
            const id = String((o as { orderId?: string | number }).orderId ?? '');
            if (
              type === 'LIMIT' &&
              reduceOnly &&
              price > 0 &&
              (side === '' || side === expectedExitSide)
            ) {
              existingTarget = { price, orderId: id };
              break;
            }
          }
        }
      } catch {
        /* 查询失败按无已有保护单处理，走下方兜底补挂 */
      }
    }

    input.emit(
      'warn',
      `发现一个未被记录的 ${live.symbol} ${live.side === 'long' ? '多头' : '空头'} 持仓，已收养它以便模型可以管理。`,
    );
    positionStore.insert({
      traderId,
      symbol: live.symbol,
      side: live.side,
      quantity: live.quantity,
      entryPrice: live.entryPrice,
      leverage: live.leverage,
      liquidationPrice: live.liquidationPrice,
      marginUsed: live.marginUsed,
      stopLoss: existingStop?.price ?? null,
      takeProfit: existingTarget?.price ?? null,
      stopOrderId: existingStop?.orderId ?? null,
      tpOrderId: existingTarget?.orderId ?? null,
      openReasoning: '收养：该仓位是在机器人之外开立的。',
    });

    if (existingStop !== null) {
      input.emit(
        'info',
        `收养的 ${live.symbol} 在交易所侧已有止损 ${existingStop.price}` +
          `${existingTarget ? ` 与止盈 ${existingTarget.price}` : ''}，已直接同步至本地记录（保留原手工保护单，不覆盖）。`,
      );
      continue;
    }

    const fallbackPercent = input.getFallbackStopLossPercent();
    const adoptedStop = fallbackStopPrice(live.entryPrice, live.side === 'long', fallbackPercent);

    const protection = await input.replacePositionProtection({
      symbol: live.symbol,
      side: live.side,
      quantity: live.quantity,
      stop: adoptedStop,
      /* 已有手工止盈时传 target: null 并由 preserveTarget 原样保留单号与价位，不撤改交易所原单。 */
      target: null,
      traderId,
      ...(existingTarget
        ? { preserveTarget: { target: existingTarget.price, tpOrderId: existingTarget.orderId } }
        : {}),
    });

    if (protection.stopPlaced) {
      input.emit(
        'info',
        `已为收养的 ${live.symbol} 挂上兜底止损 ${adoptedStop.toFixed(6)}（按 ${fallbackPercent}%）—— 这是系统挑的价位，建议让模型按真实失效位调整一次。`,
      );
    } else {
      input.emit(
        'error',
        `收养的 ${live.symbol} 仓位**没能挂上止损**（${protection.failures.join('；') || '原因未知'}）—— ` +
          '它现在没有交易所侧保护。这是你手动开的仓，系统不会替你平掉，请手动处理。',
      );
    }
  }

  /*
   * 最后再统一检查一遍"持仓还在、但交易所侧没有止损"。
   * 放在收养之后：收养路径刚刚挂过保护单，这一遍不会重复挂。
   */
  await input.ensureStopsOnOpenPositions(input.exchangePositions);
}

/**
 * ⚠️ **持仓还在、交易所侧却没有任何止损/止盈的周期性检查与自动补挂**（§2.6）。
 *
 * 三条不肯定的地方都不动手：
 *   · 挂单列表读失败 → 跳过；
 *   · 止盈方向不对 → 只挂止损；
 *   · 止损落在标记价错误一侧 → 告警而不挂（避免立即市价触发）。
 */
export async function ensureStopsOnOpenPositionsForTrader(input: {
  traderId: number;
  traderName: string;
  isDryRun: boolean;
  exchangePositions: ExchangePosition[];
  getFallbackStopLossPercent: () => number;
  getMinRiskRewardRatio: () => number;
  getBreakevenTriggerPercent: () => number;
  getRequireTakeProfit: () => boolean;
  getOpenOrders: (symbol: string) => Promise<unknown[]>;
  getOpenAlgoOrders: (symbol: string) => Promise<unknown[]>;
  replacePositionProtection: (params: ReplaceProtectionParams) => Promise<ReplaceProtectionOutcome>;
  emit: (level: 'info' | 'warn' | 'error', message: string) => void;
  logWarn: (message: string) => void;
}): Promise<void> {
  /*
   * ⚠️ **模拟盘不走这条检查**（2026-11-09）：
   * 模拟盘的止损真相是本地 `positions.stop_loss`，触发由 `settleDryRunPositions()` 按标记价判。
   */
  if (input.isDryRun) return;

  const traderId = input.traderId;
  const liveBySymbol = new Map(input.exchangePositions.map((position) => [position.symbol, position]));
  /** 什么算"这个仓位有止损"。注意 `TRAILING_STOP_MARKET` 也是止损。 */
  const STOP_TYPES = new Set(['STOP', 'STOP_MARKET', 'TRAILING_STOP_MARKET']);
  /** 什么算"这个仓位有止盈"。止损与止盈分开判。 */
  const TARGET_TYPES = new Set(['TAKE_PROFIT', 'TAKE_PROFIT_MARKET']);

  for (const local of positionStore.open(traderId)) {
    const live = liveBySymbol.get(local.symbol);
    // 仓位已经不在交易所 —— 那是 `reconcilePositions()` 上面那一遍的事。
    if (!live) continue;

    let orderTypes: string[] = [];
    let liveStopPrice: number | null = null;
    let hasMakerTarget = false;
    let makerTargetQtyDrifted = false;
    const expectedExitSide = local.side === 'long' ? 'SELL' : 'BUY';
    try {
      const [regular, algo] = await Promise.all([
        input.getOpenOrders(local.symbol),
        input.getOpenAlgoOrders(local.symbol),
      ]);
      for (const order of regular) {
        const typeStr = String((order as { type?: unknown }).type ?? '');
        const reduceOnly = (order as { reduceOnly?: unknown }).reduceOnly === true;
        const side = String((order as { side?: unknown }).side ?? '');
        if (
          typeStr === 'LIMIT' &&
          reduceOnly &&
          (side === '' || side === expectedExitSide)
        ) {
          hasMakerTarget = true;
          const origQty = Number((order as { origQty?: unknown }).origQty ?? 0);
          if (
            origQty > 0 &&
            live.quantity > 0 &&
            Math.abs(origQty - live.quantity) > Math.max(1e-8, live.quantity * 1e-4)
          ) {
            makerTargetQtyDrifted = true;
          }
        }
      }
      const combined = [...regular, ...algo];
      orderTypes = combined.map((order) => {
        /*
         * ⚠️ **字段名有两个，必须都看**：普通委托用 `type`，Algo 条件单用 `orderType`。
         */
        const type =
          (order as { orderType?: unknown }).orderType ?? (order as { type?: unknown }).type;
        const typeStr = String(type ?? '');
        if (liveStopPrice === null && STOP_TYPES.has(typeStr)) {
          const trigger = Number(
            (order as { triggerPrice?: unknown }).triggerPrice ??
              (order as { stopPrice?: unknown }).stopPrice ??
              0,
          );
          if (Number.isFinite(trigger) && trigger > 0) liveStopPrice = trigger;
        }
        return typeStr;
      });
    } catch (error) {
      input.logWarn(
        `[${input.traderName}] ${local.symbol} 的挂单列表读取失败，本轮不检查保护单：${(error as Error).message}`,
      );
      continue;
    }

    const hasStop = orderTypes.some((type) => STOP_TYPES.has(type));
    const hasAlgoTarget = orderTypes.some((type) => TARGET_TYPES.has(type));
    const isLong = local.side === 'long';
    const mark = live.markPrice > 0 ? live.markPrice : live.entryPrice;
    const recordedTargetOkForQtyCheck =
      local.take_profit !== null &&
      local.take_profit > 0 &&
      (isLong ? local.take_profit > mark : local.take_profit < mark);
    const hasTarget =
      hasAlgoTarget || (hasMakerTarget && (!makerTargetQtyDrifted || !recordedTargetOkForQtyCheck));

    /* 本地记录的保护位优先（那是模型/系统当初认定的失效位）。 */
    const recordedOk =
      local.stop_loss !== null &&
      local.stop_loss > 0 &&
      (isLong ? local.stop_loss < mark : local.stop_loss > mark);

    const fallbackPercent = input.getFallbackStopLossPercent();
    const expectedFallbackStop = fallbackStopPrice(live.entryPrice, isLong, fallbackPercent);
    const liveIsFallbackStop =
      liveStopPrice !== null &&
      expectedFallbackStop > 0 &&
      Math.abs(liveStopPrice - expectedFallbackStop) / expectedFallbackStop <= 0.003;

    /*
     * 当限价单成交瞬间曾被对账抢先收养（open_reasoning 以「收养：」开头），随后 `promotePendingEntry`
     * 把限价单预设的真实止损/止盈写回账本，此时交易所侧仍挂着收养阶段的 2.5% 兜底止损（与账本止损偏离 > 0.2%）。
     * 仅在交易所活止损确仍停在系统兜底价位时替换（绝不覆盖人工在交易所主动挪过的止损），
     * 真正兑现「下一轮对账会据此替换兜底保护单」的承诺。
     */
    const needsAdoptedStopSync =
      hasStop &&
      recordedOk &&
      typeof local.open_reasoning === 'string' &&
      local.open_reasoning.startsWith('收养：') &&
      liveIsFallbackStop &&
      liveStopPrice !== null &&
      Math.abs(liveStopPrice - (local.stop_loss as number)) / (local.stop_loss as number) > 0.002;

    if (hasStop && hasTarget && !needsAdoptedStopSync) continue;

    let stopForRr: number;
    let stopToPlace: number | null = null;
    if (!hasStop || needsAdoptedStopSync) {
      if (recordedOk) {
        stopToPlace = local.stop_loss as number;
      } else {
        const candidateStop = fallbackStopPrice(live.entryPrice, isLong, fallbackPercent);
        if (!(isLong ? candidateStop < mark : candidateStop > mark)) {
          input.emit(
            'error',
            `${local.symbol} 的持仓在交易所侧没有任何止损，而按兜底比例（${fallbackPercent}%）算出的止损 ` +
              `${candidateStop.toFixed(6)} 已落在当前标记价 ${mark} 的**错误一侧** —— 挂上去会立即触发、等于未经决策的市价平仓，` +
              '因此不挂。请人工确认这个仓位。',
          );
          continue;
        }
        stopToPlace = candidateStop;
      }
      stopForRr = stopToPlace;
    } else {
      /* 交易所侧已有活的止损单：只用本地记录或兜底止损作盈亏比参考，绝不撤改活止损。 */
      stopForRr =
        local.stop_loss !== null && local.stop_loss > 0
          ? local.stop_loss
          : fallbackStopPrice(live.entryPrice, isLong, fallbackPercent);
    }

    const rr = Math.max(0.5, input.getMinRiskRewardRatio());
    /* 往返成本约 0.1%（单边 0.05% × 2），乘 3 倍安全边际 = 0.3%。 */
    const minTargetPercent = 0.3;
    /* 浮盈 ROE 百分比（含杠杆），与保本阈值 `breakevenTrigger` 同口径。 */
    const priceMovePercent = isLong
      ? ((mark - local.entry_price) / local.entry_price) * 100
      : ((local.entry_price - mark) / local.entry_price) * 100;
    const unrealizedPercent = priceMovePercent * Math.max(1, local.leverage);
    const breakevenTrigger = Math.max(1, input.getBreakevenTriggerPercent());
    /** 本地记录的目标位（方向必须还在现价之外）。 */
    const recordedTargetOk =
      local.take_profit !== null &&
      local.take_profit > 0 &&
      (isLong ? local.take_profit > mark : local.take_profit < mark);

    let target: number | null = !hasTarget && recordedTargetOk ? (local.take_profit as number) : null;

    /* 仅当策略要求必须设止盈（requireTakeProfit=true）时才自动兜底补目标；无止盈趋势单交给移动止损跟随。 */
    if (target === null && !hasTarget && input.getRequireTakeProfit()) {
      /*
       * 浮盈已超保本点就不补：那种仓位正在奔跑，补固定目标等于设天花板。
       */
      if (unrealizedPercent < breakevenTrigger) {
        const stopDistancePercent = (Math.abs(stopForRr - local.entry_price) / local.entry_price) * 100;
        const targetDistancePercent = Math.max(stopDistancePercent * rr, minTargetPercent);
        const candidate = isLong
          ? local.entry_price * (1 + targetDistancePercent / 100)
          : local.entry_price * (1 - targetDistancePercent / 100);
        if (isLong ? candidate > mark : candidate < mark) {
          target = candidate;
          input.emit(
            'info',
            `${local.symbol} 缺止盈，已按「止损 ${stopDistancePercent.toFixed(2)}% × 盈亏比 ${rr.toFixed(1)}」` +
              `补目标 ${candidate.toFixed(6)}（距离 ${targetDistancePercent.toFixed(2)}%，已确保覆盖往返成本）`,
          );
        } else {
          input.emit(
            'info',
            `${local.symbol} 缺止盈，但算出的目标落在现价错误一侧 —— 不补，交给移动止损。`,
          );
        }
      } else {
        input.emit(
          'info',
          `${local.symbol} 缺止盈，但浮盈 ${unrealizedPercent.toFixed(2)}% 已超保本点 ${breakevenTrigger}% —— ` +
            '不补固定目标（避免设天花板），交给移动止损跟随。',
        );
      }
    }

    /* 已有止损且无需替换兜底止损、本轮又决定不补固定止盈 → 完全跳过，不碰活止损、不误报无止损。 */
    if (hasStop && !needsAdoptedStopSync && target === null) continue;

    if (hasStop && !needsAdoptedStopSync && target !== null) {
      const protection = await input.replacePositionProtection({
        symbol: local.symbol,
        side: isLong ? 'long' : 'short',
        quantity: local.quantity,
        stop: null,
        target,
        traderId,
        preserveStop: { stop: local.stop_loss, stopOrderId: local.stop_order_id },
      });
      if (!protection.targetPlaced) {
        input.emit(
          'warn',
          `${local.symbol} 补挂止盈失败（${protection.failures.join('；') || '原因未知'}）—— 现有止损单未受影响。`,
        );
      }
      continue;
    }

    const protection = await input.replacePositionProtection({
      symbol: local.symbol,
      side: isLong ? 'long' : 'short',
      quantity: local.quantity,
      stop: stopToPlace,
      target: hasTarget ? null : target,
      traderId,
      ...(hasTarget
        ? { preserveTarget: { target: local.take_profit, tpOrderId: local.tp_order_id } }
        : {}),
    });

    if (protection.stopPlaced) {
      if (needsAdoptedStopSync) {
        input.emit(
          'info',
          `已将 ${local.symbol} 的收养兜底止损（${liveStopPrice}）替换为限价单预设止损 ${stopToPlace}` +
            `${protection.targetPlaced && target !== null ? `，并补挂预设止盈 ${target}` : ''}。`,
        );
      } else {
        input.emit(
          'warn',
          `⚠️ ${local.symbol} 的持仓在交易所侧**没有止损**，已自动重挂 ${stopToPlace}` +
            `（${recordedOk ? '用本地记录的保护位' : '用兜底比例'}${protection.targetPlaced ? '，止盈一并恢复' : ''}）` +
            '—— 它此前为什么消失值得查（撤单失败/被替换/交易所侧过期）。',
        );
      }
    } else {
      input.emit(
        'error',
        `${local.symbol} 的持仓没有任何交易所侧止损，且**重挂失败**` +
          `（${protection.failures.join('；') || '原因未知'}）—— 该仓位目前无保护，下一轮会再试。`,
      );
    }
  }
}

/**
 * 消失持仓的平仓成交过滤上下文：
 * 币安 `/fapi/v1/userTrades` 存在数秒最终一致性延迟，仓位刚被交易所止损/止盈单打掉时，
 * `fills` 尾部可能还是这笔仓位自己的【开仓成交】。传入持仓方向、开仓单号与开仓时刻后，
 * `lastFillForSymbol` 绝不会把开仓腿误当平仓价返回（2026-12-02 #21 OPUSDT #1001 实盘事故）。
 */
export interface LastFillPositionContext {
  side: 'long' | 'short';
  entryOrderId?: string | null;
  openedAt?: string | null;
  /** 已经单独入账的部分平仓单号（如 `manual_partial`），`/userTrades` 延迟时绝不拿它当本次终平价。 */
  excludeOrderIds?: ReadonlySet<string> | readonly string[];
}

export interface LastFillResult {
  price: number;
  fee: number;
  orderId?: string | null;
}

/**
 * 当 `/fapi/v1/userTrades` 尚未落盘时，直接从已触发的交易所保护单回读权威成交价与单号：
 * - 条件单（STOP_MARKET / TAKE_PROFIT_MARKET）：`actualPrice` / `actualOrderId` / `triggerTime`
 * - Switch B 常规 Maker LIMIT 止盈单：`avgPrice` / `price` / `orderId`
 */
async function recoverFromFiredProtection(input: {
  symbol: string;
  stopOrderId: string | null;
  tpOrderId: string | null;
  getAlgoOrder?: (algoId: string) => Promise<BinanceAlgoOrderResponse | null | 'not-found'>;
  getOrder?: (
    symbol: string,
    orderId: string,
  ) => Promise<{
    orderId?: string | number;
    status?: string;
    avgPrice?: string | number;
    price?: string | number;
    updateTime?: number;
  } | null>;
}): Promise<{
  reason: CloseReason | null;
  exitPrice: number;
  exitOrderId: string | null;
  closedAt?: string;
}> {
  const { symbol, stopOrderId, tpOrderId, getAlgoOrder, getOrder } = input;
  if (!getAlgoOrder && !getOrder) {
    return { reason: null, exitPrice: 0, exitOrderId: null };
  }
  const fired = (status: string | undefined): boolean =>
    status === 'FINISHED' || status === 'TRIGGERED' || status === 'FILLED';
  const [stopOrder, tpOrder] = await Promise.all([
    stopOrderId && getAlgoOrder ? getAlgoOrder(stopOrderId).catch(() => null) : Promise.resolve(null),
    tpOrderId && getAlgoOrder ? getAlgoOrder(tpOrderId).catch(() => null) : Promise.resolve(null),
  ]);
  if (stopOrder && stopOrder !== 'not-found' && fired(stopOrder.algoStatus)) {
    const actualPrice = Number(stopOrder.actualPrice) || 0;
    const triggerMs = Number(stopOrder.triggerTime) || Number(stopOrder.updateTime) || 0;
    return {
      reason: 'stop_loss',
      exitPrice: actualPrice > 0 ? actualPrice : 0,
      exitOrderId: stopOrder.actualOrderId ? String(stopOrder.actualOrderId) : null,
      ...(triggerMs > 0 ? { closedAt: new Date(triggerMs).toISOString() } : {}),
    };
  }
  if (tpOrder && tpOrder !== 'not-found' && fired(tpOrder.algoStatus)) {
    const actualPrice = Number(tpOrder.actualPrice) || 0;
    const triggerMs = Number(tpOrder.triggerTime) || Number(tpOrder.updateTime) || 0;
    return {
      reason: 'take_profit',
      exitPrice: actualPrice > 0 ? actualPrice : 0,
      exitOrderId: tpOrder.actualOrderId ? String(tpOrder.actualOrderId) : null,
      ...(triggerMs > 0 ? { closedAt: new Date(triggerMs).toISOString() } : {}),
    };
  }
  if ((tpOrder === null || tpOrder === 'not-found') && tpOrderId && getOrder) {
    const regTp = await getOrder(symbol, tpOrderId).catch(() => null);
    if (regTp && fired(regTp.status)) {
      const avg = Number(regTp.avgPrice) || Number(regTp.price) || 0;
      const updateMs = Number(regTp.updateTime) || 0;
      return {
        reason: 'take_profit',
        exitPrice: avg > 0 ? avg : 0,
        exitOrderId: regTp.orderId !== undefined ? String(regTp.orderId) : tpOrderId,
        ...(updateMs > 0 ? { closedAt: new Date(updateMs).toISOString() } : {}),
      };
    }
  }
  return { reason: null, exitPrice: 0, exitOrderId: null };
}

/**
 * Book a local position the exchange no longer holds, and close the row.
 */
export async function bookVanishedPositionForTrader(input: {
  local: PositionRow;
  lastFillFor: (symbol: string, position?: LastFillPositionContext) => Promise<LastFillResult>;
  getMarkPrice: (symbol: string) => Promise<number>;
  getAlgoOrder?: (algoId: string) => Promise<BinanceAlgoOrderResponse | null | 'not-found'>;
  getOrder?: (
    symbol: string,
    orderId: string,
  ) => Promise<{
    orderId?: string | number;
    status?: string;
    avgPrice?: string | number;
    price?: string | number;
    updateTime?: number;
  } | null>;
  detectCloseReason: (
    symbol: string,
    stopOrderId: string | null,
    tpOrderId: string | null,
    exitPrice: number,
    entryPrice: number,
    stopLoss: number | null,
    takeProfit: number | null,
  ) => Promise<CloseReason>;
  bookClosedPosition: (
    local: PositionRow,
    reason: CloseReason,
    exitPrice: number,
    fee: number,
    closedAt?: string,
    exitOrderId?: string | null,
  ) => Promise<unknown>;
}): Promise<void> {
  const { local } = input;
  const fill = await input.lastFillFor(local.symbol, {
    side: local.side === 'short' ? 'short' : 'long',
    entryOrderId: local.entry_order_id,
    openedAt: local.opened_at,
  });

  /*
   * 优先级：① 严格过滤后的平仓成交（方向反向、非开仓单、时间晚于开仓）；
   * ② 若 `/userTrades` 延迟尚未可见，立刻从已触发的交易所止损/止盈单读取 `actualPrice`/`avgPrice`；
   * ③ 再兜底实时标记价（绝不把开仓价当成平仓价写账并污染复盘记忆）。
   */
  const prot =
    fill.price > 0
      ? { reason: null as CloseReason | null, exitPrice: 0, exitOrderId: null as string | null, closedAt: undefined }
      : await recoverFromFiredProtection({
          symbol: local.symbol,
          stopOrderId: local.stop_order_id,
          tpOrderId: local.tp_order_id,
          ...(input.getAlgoOrder ? { getAlgoOrder: input.getAlgoOrder } : {}),
          ...(input.getOrder ? { getOrder: input.getOrder } : {}),
        });

  const exitPrice =
    fill.price > 0
      ? fill.price
      : prot.exitPrice > 0
        ? prot.exitPrice
        : await input.getMarkPrice(local.symbol).catch(() => 0);

  const reason =
    prot.reason ??
    (await input.detectCloseReason(
      local.symbol,
      local.stop_order_id,
      local.tp_order_id,
      exitPrice,
      local.entry_price,
      local.stop_loss,
      local.take_profit,
    ));
  const exitOrderId = fill.orderId ?? prot.exitOrderId ?? null;
  await input.bookClosedPosition(local, reason, exitPrice, fill.fee, prot.closedAt, exitOrderId);
}

/**
 * Determine why a position vanished.
 *
 * The authoritative signal is each algo order's own final status — the one
 * that fired is `FINISHED`/`TRIGGERED`, the other is `CANCELED`. `'not-found'`
 * maps to `undefined` so we never fabricate a trigger and instead fall back to
 * exit-price comparison.
 */
export async function detectCloseReasonForPosition(input: {
  symbol: string;
  stopOrderId: string | null;
  tpOrderId: string | null;
  exitPrice: number;
  entryPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  getAlgoOrder: (algoId: string) => Promise<BinanceAlgoOrderResponse | null | 'not-found'>;
  getOrder?: (symbol: string, orderId: string) => Promise<{ status?: string } | null>;
  getUserTrades: (symbol: string, limit: number) => Promise<BinanceUserTrade[]>;
}): Promise<CloseReason> {
  const { symbol, stopOrderId, tpOrderId, exitPrice, stopLoss, takeProfit } = input;
  try {
    const [stopOrder, tpOrder] = await Promise.all([
      stopOrderId ? input.getAlgoOrder(stopOrderId) : Promise.resolve(null),
      tpOrderId ? input.getAlgoOrder(tpOrderId) : Promise.resolve(null),
    ]);

    const fired = (status: string | undefined): boolean =>
      status === 'FINISHED' || status === 'TRIGGERED' || status === 'FILLED';
    const dead = (status: string | undefined): boolean =>
      status === 'CANCELED' || status === 'EXPIRED' || status === 'REJECTED';

    /*
     * ⚠️ **先把状态抽出来再判**（`getAlgoOrder` 可能返回 `'not-found'`）：
     * `'not-found'` 映射成 `undefined`（落空），不拿分不清的答案猜止损或止盈。
     * 若止盈是 Switch B 的 Maker LIMIT reduceOnly 常规单，补充回查 `getOrder`。
     */
    const statusOf = (o: typeof stopOrder): string | undefined =>
      o === null || o === 'not-found' ? undefined : o.algoStatus;
    let tpStatus = statusOf(tpOrder);
    if (tpStatus === undefined && tpOrderId && input.getOrder) {
      const regTp = await input.getOrder(symbol, tpOrderId).catch(() => null);
      if (regTp?.status) tpStatus = regTp.status;
    }

    if (fired(statusOf(stopOrder))) return 'stop_loss';
    if (fired(tpStatus)) return 'take_profit';

    // Both cancelled: the position was closed some other way, so the levels
    // themselves are the tiebreaker.
    if (dead(statusOf(stopOrder)) && dead(tpStatus)) {
      const byPrice = reasonFromPrice(exitPrice, stopLoss, takeProfit);
      if (byPrice) return byPrice;
    }

    // Liquidation and ADL fills carry a recognisable client order id.
    const fills = await input.getUserTrades(symbol, 20);
    const latest = fills[fills.length - 1];
    if (latest) {
      const clientId = String((latest as { clientOrderId?: string }).clientOrderId ?? '');
      if (/autoclose|adl/i.test(clientId)) return 'liquidated';
    }

    const byPrice = reasonFromPrice(exitPrice, stopLoss, takeProfit);
    if (byPrice) return byPrice;

    return 'external';
  } catch {
    return 'external';
  }
}

/**
 * Infer the trigger from where the position actually exited.
 */
export function reasonFromPrice(
  exitPrice: number,
  stopLoss: number | null,
  takeProfit: number | null,
): CloseReason | null {
  if (!(exitPrice > 0)) return null;
  const toStop =
    stopLoss !== null && Number.isFinite(stopLoss) && stopLoss > 0
      ? Math.abs(exitPrice - stopLoss)
      : Number.POSITIVE_INFINITY;
  const toTarget =
    takeProfit !== null && Number.isFinite(takeProfit) && takeProfit > 0
      ? Math.abs(exitPrice - takeProfit)
      : Number.POSITIVE_INFINITY;
  if (toStop === Number.POSITIVE_INFINITY && toTarget === Number.POSITIVE_INFINITY) return null;
  return toStop <= toTarget ? 'stop_loss' : 'take_profit';
}

/**
 * The most recent fill for a symbol, used to recover the true exit price and
 * commission.
 *
 * 当提供 `position` 上下文时，严格过滤只取属于平仓腿的成交（方向必须与持仓相反、
 * `orderId !== entryOrderId`、成交时刻不早于开仓前 5s 容差），并对同一平仓单的多笔分片
 * 按成交量加权汇总均价与佣金；若因交易所 `/userTrades` 最终一致性延迟而尚无合格平仓成交，
 * 宁可返回 `{ price: 0, fee: 0, orderId: null }` 让上游回查保护单/标记价，也绝不误把开仓腿当成平仓价。
 */
export async function lastFillForSymbol(input: {
  symbol: string;
  position?: LastFillPositionContext;
  getUserTrades: (symbol: string, limit: number) => Promise<BinanceUserTrade[]>;
  settlementFeeOf: (fills: readonly BinanceUserTrade[], symbol: string) => number;
}): Promise<LastFillResult> {
  try {
    const fills = await input.getUserTrades(input.symbol, 20);
    if (fills.length === 0) return { price: 0, fee: 0, orderId: null };

    if (!input.position) {
      const latest = fills[fills.length - 1];
      if (latest) {
        return {
          price: Number(latest.price) || 0,
          /* 单笔成交同样要按结算资产口径：BNB 抵扣的 `commission` 不是 USDT。 */
          fee: input.settlementFeeOf([latest], input.symbol),
          orderId: latest.orderId !== undefined ? String(latest.orderId) : null,
        };
      }
      return { price: 0, fee: 0, orderId: null };
    }

    const expectedExitSide = input.position.side === 'long' ? 'SELL' : 'BUY';
    const entryOrderId = input.position.entryOrderId ? String(input.position.entryOrderId) : null;
    const openedAtMs = input.position.openedAt ? Date.parse(input.position.openedAt) : Number.NaN;
    const excluded = input.position.excludeOrderIds
      ? new Set(Array.from(input.position.excludeOrderIds, String))
      : null;

    const closingFills = fills.filter((f) => {
      const side = typeof f.side === 'string' ? f.side.toUpperCase() : '';
      if (side && side !== expectedExitSide) return false;
      if (entryOrderId && String(f.orderId) === entryOrderId) return false;
      if (excluded && f.orderId !== undefined && excluded.has(String(f.orderId))) return false;
      const fillTime = Number(f.time);
      if (Number.isFinite(openedAtMs) && Number.isFinite(fillTime) && fillTime > 0) {
        if (fillTime < openedAtMs - 5_000) return false;
      }
      return true;
    });

    const latest = closingFills[closingFills.length - 1];
    if (!latest) return { price: 0, fee: 0, orderId: null };

    const latestOrderId = latest.orderId !== undefined ? String(latest.orderId) : null;
    const group =
      latestOrderId !== null
        ? closingFills.filter((f) => String(f.orderId) === latestOrderId)
        : [latest];

    let totalQty = 0;
    let totalNotional = 0;
    for (const f of group) {
      const px = Number(f.price) || 0;
      const qty = Math.abs(Number(f.qty) || 0);
      if (px > 0 && qty > 0) {
        totalQty += qty;
        totalNotional += px * qty;
      }
    }
    const weightedPrice = totalQty > 0 ? totalNotional / totalQty : Number(latest.price) || 0;
    return {
      price: weightedPrice,
      /* 同单多笔分片统一按结算资产口径累加佣金：BNB 抵扣的 `commission` 不是 USDT。 */
      fee: input.settlementFeeOf(group, input.symbol),
      orderId: latestOrderId,
    };
  } catch {
    /* caller falls back to protection order or mark price */
  }
  return { price: 0, fee: 0, orderId: null };
}
