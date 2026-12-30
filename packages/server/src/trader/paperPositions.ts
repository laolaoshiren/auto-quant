/**
 * 模拟盘（dry-run / paper）持仓折算与止损止盈触发结算（从 `autoTrader.ts` 阶段 1 纯搬抽出，行为一致）。
 */
import { normalizeSymbol, type CloseReason, type PositionSide } from '@aq/shared';

import {
  applyPaperSlippage,
  paperStopSlippageRate,
  type ExchangePosition,
} from '../binance/broker.js';
import {
  normalizeMarginMode,
  orders as orderStore,
  positions as positionStore,
  TERMINAL_ORDER_STATUSES,
} from '../store/repositories.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import { getSharedMarketStreams } from '../radar/sharedMarketStreams.js';
import type { BrokerPort } from './brokerPort.js';

type PositionRow = ReturnType<typeof positionStore.open>[number];

export interface DryRunStopWatermarkAnchor {
  stopKey: string;
  anchoredAtMs: number;
}

interface DryRunMarkRange {
  minMark: number;
  maxMark: number;
  lastMark: number;
  samples: number;
}

/** 按优先级读取模拟盘实时标记价：Binance 优先共享 1s WS `markPrice`，次选 `marketPulse`，最终回落 `broker.getMarkPrice`。 */
async function resolvePaperMarkPrice(
  symbol: string,
  broker: BrokerPort,
  useSharedBinanceStreams: boolean,
  nowMs: number,
): Promise<number> {
  if (useSharedBinanceStreams) {
    const liveMark = getSharedMarketStreams().getLiveMarkInfo(symbol, 15_000, nowMs);
    if (liveMark && liveMark.markPrice > 0) return liveMark.markPrice;
  }
  const wsPrice = getSharedMarketPulse().getFreshPrice(symbol, 120_000);
  if (wsPrice !== null && wsPrice > 0) return wsPrice;
  return broker.getMarkPrice(symbol);
}

/** 模拟盘某个持仓在给定标记价下的保证金口径浮盈百分比。 */
export function dryRunUnrealizedPercent(local: PositionRow, mark: number): number {
  const isLong = local.side === 'long';
  const pnl = (isLong ? mark - local.entry_price : local.entry_price - mark) * local.quantity;
  const margin =
    local.margin_used > 0
      ? local.margin_used
      : (local.entry_price * local.quantity) / Math.max(1, local.leverage);
  return margin > 0 ? (pnl / margin) * 100 : 0;
}

/**
 * 计算模拟盘单仓的止损/止盈检测标记价：
 * - 优先使用共享 1s WS 标记价窗口极值 `[minMark, maxMark]`（消除 30s 定时抽样漏掉短针的问题）；
 * - 严格按建仓时间 + SL/TP 变更时间重锚，绝不使用历史旧针尖误触发新仓或刚收紧的止损。
 */
function resolveDryRunWatermarkMarks(input: {
  local: PositionRow;
  mark: number;
  nowMs: number;
  useSharedBinance: boolean;
  lastSettledAtMs?: number | null;
  stopWatermarkAnchorBySymbol?: Map<string, DryRunStopWatermarkAnchor>;
  markRangeProvider?: (symbol: string, sinceMs: number, nowMs: number) => DryRunMarkRange | null;
}): { stopCheckMark: number; targetCheckMark: number } {
  const { local, mark, nowMs, useSharedBinance } = input;
  const isLong = local.side === 'long';
  const parsedOpenedMs = Date.parse(local.opened_at);
  const openedFloorMs = Number.isFinite(parsedOpenedMs) ? parsedOpenedMs + 1_000 : nowMs;
  const stopKey = `${local.id}:${local.stop_loss ?? ''}:${local.take_profit ?? ''}`;
  let sinceMs = Math.max(input.lastSettledAtMs ?? nowMs - 35_000, openedFloorMs);

  if (input.stopWatermarkAnchorBySymbol) {
    const prevAnchor = input.stopWatermarkAnchorBySymbol.get(local.symbol);
    if (!prevAnchor) {
      input.stopWatermarkAnchorBySymbol.set(local.symbol, {
        stopKey,
        anchoredAtMs: openedFloorMs,
      });
      sinceMs = Math.max(input.lastSettledAtMs ?? nowMs - 35_000, openedFloorMs);
    } else if (prevAnchor.stopKey !== stopKey) {
      input.stopWatermarkAnchorBySymbol.set(local.symbol, {
        stopKey,
        anchoredAtMs: nowMs,
      });
      sinceMs = nowMs;
    } else {
      sinceMs = Math.max(input.lastSettledAtMs ?? prevAnchor.anchoredAtMs, prevAnchor.anchoredAtMs);
    }
  }

  let range: DryRunMarkRange | null = null;
  if (sinceMs < nowMs) {
    if (input.markRangeProvider) {
      range = input.markRangeProvider(local.symbol, sinceMs, nowMs);
    } else if (useSharedBinance) {
      range = getSharedMarketStreams().getLiveMarkRangeSince(local.symbol, sinceMs, 15_000, nowMs);
    }
  }

  if (!range || range.samples <= 0) {
    return { stopCheckMark: mark, targetCheckMark: mark };
  }
  return {
    stopCheckMark: isLong ? Math.min(mark, range.minMark) : Math.max(mark, range.maxMark),
    targetCheckMark: isLong ? Math.max(mark, range.maxMark) : Math.min(mark, range.minMark),
  };
}

/** 模拟盘本地持仓折算为与 `broker.getPositions()` 同形状的持仓列表。 */
export async function buildDryRunExchangePositions(input: {
  traderId: number;
  broker: BrokerPort;
  symbol?: string;
  useSharedBinanceStreams?: boolean;
  nowMs?: number;
}): Promise<ExchangePosition[]> {
  const open = positionStore
    .open(input.traderId)
    .filter((p) => input.symbol === undefined || p.symbol === normalizeSymbol(input.symbol));
  if (open.length === 0) return [];
  const nowMs = input.nowMs ?? Date.now();
  const useSharedBinance = input.useSharedBinanceStreams === true;

  let marginBySymbol = new Map<string, string>();
  try {
    marginBySymbol = orderStore.latestMarginTypeBySymbol(input.traderId);
  } catch {
    /* 读不到就回落全仓 */
  }

  const out: ExchangePosition[] = [];
  for (const local of open) {
    let mark = 0;
    try {
      mark = await resolvePaperMarkPrice(local.symbol, input.broker, useSharedBinance, nowMs);
    } catch {
      /* 读不到标记价时用入场价兜底（浮盈按 0），保留持仓可见性 */
    }
    const price = mark > 0 ? mark : local.entry_price;
    const isLong = local.side === 'long';
    const pnl = (isLong ? price - local.entry_price : local.entry_price - price) * local.quantity;
    const margin =
      local.margin_used > 0
        ? local.margin_used
        : (local.entry_price * local.quantity) / Math.max(1, local.leverage);
    const resolvedMarginType = normalizeMarginMode(marginBySymbol.get(local.symbol)) ?? 'cross';

    out.push({
      symbol: local.symbol,
      side: local.side as PositionSide,
      quantity: local.quantity,
      entryPrice: local.entry_price,
      markPrice: price,
      leverage: local.leverage,
      liquidationPrice: local.liquidation_price ?? null,
      unrealizedPnl: pnl,
      unrealizedPnlPercent: margin > 0 ? (pnl / margin) * 100 : 0,
      marginUsed: margin,
      notional: price * local.quantity,
      marginType: resolvedMarginType,
    });
  }
  return out;
}

/**
 * 模拟盘持仓保护单结算：对照实时标记价与共享 1s WS 窗口极值 `[minMark, maxMark]`
 * 检查止损/止盈触发（同时穿过时保守止损优先，彻底消除 30s 轮询错开导致的瞬时插针漏检与多机不同步），
 * 返回本轮仍存活持仓的标记价列表供模拟盘钱包折算浮盈。
 */
export async function settleDryRunPositionsForTrader(input: {
  traderId: number;
  broker: BrokerPort;
  dryRunRoundTripFee: (exitPrice: number, quantity: number) => { entryFee: number; exitFee: number };
  bookClosedPosition: (
    local: PositionRow,
    reason: CloseReason,
    exitPrice: number,
    exitFee: number,
    entryFeeFallback: number,
    exitOrderId?: string | null,
  ) => Promise<unknown>;
  onInfo: (message: string) => void;
  onWarn: (message: string) => void;
  /** 仅币安模拟盘启用共享 `!markPrice@arr@1s` 水位检测（Gate.io 严格隔离）。 */
  useSharedBinanceStreams?: boolean;
  /** 上一次完成模拟盘结算的时间戳（ms），用于限定窗口极值起点。 */
  lastSettledAtMs?: number | null;
  /** 每标的止损/止盈锚点表：新开仓或修改 SL/TP 后自动重锚，杜绝用旧针尖误触新止损。 */
  stopWatermarkAnchorBySymbol?: Map<string, DryRunStopWatermarkAnchor>;
  /** 可选窗口极值提供器（供离线单测注入，未传时币安路径直读 `SharedMarketStreams.getLiveMarkRangeSince`）。 */
  markRangeProvider?: (symbol: string, sinceMs: number, nowMs: number) => DryRunMarkRange | null;
  nowMs?: number;
}): Promise<Array<{ symbol: string; markPrice: number }>> {
  const open = positionStore.open(input.traderId);
  if (open.length === 0) {
    input.stopWatermarkAnchorBySymbol?.clear();
    return [];
  }

  const nowMs = input.nowMs ?? Date.now();
  const useSharedBinance = input.useSharedBinanceStreams === true;
  const openSymbols = new Set(open.map((p) => p.symbol));
  if (input.stopWatermarkAnchorBySymbol) {
    for (const sym of input.stopWatermarkAnchorBySymbol.keys()) {
      if (!openSymbols.has(sym)) input.stopWatermarkAnchorBySymbol.delete(sym);
    }
  }

  const marks: Array<{ symbol: string; markPrice: number }> = [];

  for (const local of open) {
    let mark = 0;
    try {
      mark = await resolvePaperMarkPrice(local.symbol, input.broker, useSharedBinance, nowMs);
    } catch (error) {
      input.onWarn(
        `模拟盘读不到 ${local.symbol} 的标记价（${(error as Error).message}），本轮不结算它。`,
      );
      continue;
    }
    if (!(mark > 0)) continue;

    const isLong = local.side === 'long';
    const stop = local.stop_loss;
    const target = local.take_profit;

    const { stopCheckMark, targetCheckMark } = resolveDryRunWatermarkMarks({
      local,
      mark,
      nowMs,
      useSharedBinance,
      lastSettledAtMs: input.lastSettledAtMs,
      stopWatermarkAnchorBySymbol: input.stopWatermarkAnchorBySymbol,
      markRangeProvider: input.markRangeProvider,
    });

    const hitStop =
      stop !== null && stop > 0 && (isLong ? stopCheckMark <= stop : stopCheckMark >= stop);
    const hitTarget =
      target !== null &&
      target > 0 &&
      (isLong ? targetCheckMark >= target : targetCheckMark <= target);

    if (!hitStop && !hitTarget) {
      marks.push({ symbol: local.symbol, markPrice: mark });
      positionStore.updatePeak(input.traderId, local.symbol, dryRunUnrealizedPercent(local, mark));
      continue;
    }

    const reason: CloseReason = hitStop ? 'stop_loss' : 'take_profit';
    const triggerMark = hitStop ? stopCheckMark : targetCheckMark;
    const wickNote =
      triggerMark !== mark ? `（WS 窗口极值 ${triggerMark}，现价 ${mark}）` : `${mark}`;
    const stopSlipRate = hitStop ? paperStopSlippageRate(local.symbol) : 0;
    const exitPrice = hitStop
      ? applyPaperSlippage(stop as number, isLong ? 'SELL' : 'BUY', stopSlipRate)
      : (target as number);
    const triggeredOrderId = hitStop ? local.stop_order_id : local.tp_order_id;

    input.onInfo(
      `[模拟盘] ${local.symbol} ${isLong ? '多头' : '空头'} 的` +
        `${hitStop ? '止损' : '止盈'} ${hitStop ? stop : target} 已被标记价 ${wickNote} 触发，` +
        (hitStop && stopSlipRate > 0
          ? `按含 ${(stopSlipRate * 100).toFixed(2)}% 模拟止损滑点成交价 ${exitPrice} 结算。`
          : `按触发价 ${exitPrice} 结算。`),
    );

    input.stopWatermarkAnchorBySymbol?.delete(local.symbol);

    const { entryFee, exitFee } = input.dryRunRoundTripFee(exitPrice, local.quantity);
    await input.bookClosedPosition(
      local,
      reason,
      exitPrice,
      exitFee,
      entryFee,
      triggeredOrderId,
    );

    try {
      /*
       * 模拟盘保护单触发后必须立即结清本地 orders 表（2026-12-04 巡检 #4 在 #22 HUSDT 实测抓获）：
       * 1) 触发的那张止损/止盈单标记为 FILLED 并回填成交均价/数量/平仓手续费，
       *    避免随后的 `settleStaleOrdersForTrader` 把已真实触发的保护单误覆写为 CANCELED；
       * 2) 同标的对侧未触发保护单立即标为 CANCELED（system_reconcile），
       *    消除平仓后长达 15 分钟的「空仓仍残留 2 张活跃挂单」幽灵委托。
       */
      if (triggeredOrderId) {
        const triggeredRow = orderStore.findByExchangeOrderId(
          input.traderId,
          String(triggeredOrderId),
        );
        if (triggeredRow && !TERMINAL_ORDER_STATUSES.includes(triggeredRow.status)) {
          orderStore.update(triggeredRow.id, {
            status: 'FILLED',
            avgPrice: exitPrice,
            filledQty: local.quantity,
            fee: exitFee,
          });
        }
      }
      orderStore.cancelOpenProtectionBySymbol(
        input.traderId,
        local.symbol,
        { stop: true, target: true },
        'system_reconcile',
      );
    } catch {
      /* 本地保护单展示态回写失败不阻断已入账的平仓主流程 */
    }
  }

  return marks;
}
