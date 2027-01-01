import type { CircuitBreakerReading, StrategyConfig } from '@aq/shared';
import type { AccountState } from '../binance/account.js';
import type { BinanceIncome } from '../binance/types.js';
import { createLogger } from '../logger.js';
import { checkCircuitBreakers } from '../risk/engine.js';
import {
  applyTransfersToHighWaterState,
  computeTransferScanStartMs,
  initHighWaterState,
  normalizeResetAt,
  type PersistedHighWaterState,
  type TransferIncomeEvent,
} from '../risk/highWaterMark.js';
import { getTelegramNotifier } from '../services/telegramNotifier.js';
import {
  equity as equityStore,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import type { BrokerPort } from './brokerPort.js';
import { describeBreaker } from './cycleFailures.js';

const log = createLogger('trader');

export interface CircuitBreakerStateContext {
  readonly traderId: number;
  readonly traderName: string;
  readonly isDryRun: boolean;
  readonly broker: Pick<BrokerPort, 'getIncome'>;
  readonly lastBreakerInput: { equity: number; highWater: number } | null;
  effectiveConfig(): StrategyConfig;
  emit(level: 'info' | 'warn' | 'error', message: string): void;
}

/**
 * 熔断器**此刻**的读数 —— 让控制台能回答"它为什么一单都不开"。
 *
 * 用当前 `effectiveConfig()` 重算（而不是回放上一轮的结论），保证外部入金或配置热更新后
 * 界面横幅与决策循环说的是同一件事。
 */
export function computeCircuitBreakerReading(ctx: CircuitBreakerStateContext): CircuitBreakerReading {
  const input = ctx.lastBreakerInput;
  if (!input) return { blocked: false, kind: 'none', reason: '', drawdownPercent: 0 };

  const drawdownPercent =
    input.highWater > 0 ? Math.max(0, ((input.highWater - input.equity) / input.highWater) * 100) : 0;
  const config = ctx.effectiveConfig();
  const verdict = checkCircuitBreakers(config, input.equity, {
    dailyRealizedPnl: tradeStore.realizedPnlToday(ctx.traderId),
    highWaterEquity: input.highWater,
  });

  return {
    blocked: verdict.blocked,
    kind: verdict.kind,
    // 与 `executionLog` 用的是同一个函数 —— 两处必须说同一件事。
    reason: describeBreaker(verdict, config),
    drawdownPercent: Math.round(drawdownPercent * 100) / 100,
  };
}

function loadOrInitHighWaterState(
  traderId: number,
  resetAt: string | null | undefined,
  currentRealized: number,
  nowMs: number,
): { state: PersistedHighWaterState; initialized: boolean; baselinePeak: number } {
  const normalizedReset = normalizeResetAt(resetAt);
  const existing = equityStore.readHighWaterState(traderId);
  if (existing && existing.resetAt === normalizedReset) {
    return { state: existing, initialized: false, baselinePeak: existing.hwm };
  }
  const { peak, peakTimestamp } = equityStore.realizedHighWaterMarkWithTimestamp(
    traderId,
    normalizedReset,
  );
  const parsedPeakMs = peakTimestamp ? Date.parse(peakTimestamp) : NaN;
  const peakTimestampMs = Number.isFinite(parsedPeakMs) && parsedPeakMs > 0 ? parsedPeakMs : null;
  const state = initHighWaterState({
    baselinePeak: peak,
    peakTimestampMs,
    currentRealized,
    resetAt: normalizedReset,
    nowMs,
  });
  return { state, initialized: true, baselinePeak: peak };
}

/**
 * 实盘出入金流水命中后幂等同步 `traders.initial_equity`（与高水位同源、每笔 `tranId` 仅计一次）：
 * 保证机器人列表与详情页的「归属权益 = 初始本金 + 已实现净盈亏 + 持仓浮盈」与真实账户权益一致，
 * 且绝不把入金误算为交易利润。
 */
function syncInitialEquityOnTransfer(
  traderId: number,
  appliedCount: number,
  deltaUsd: number,
): void {
  if (appliedCount <= 0 || !Number.isFinite(deltaUsd) || Math.abs(deltaUsd) < 1e-6) return;
  const current = traderStore.get(traderId);
  if (!current || !Number.isFinite(current.initialEquity)) return;
  const nextInitial = Math.max(0, Math.round((current.initialEquity + deltaUsd) * 1e6) / 1e6);
  traderStore.update(traderId, { initialEquity: nextInitial });
}

function emitTransferHighWaterNotice(
  ctx: Pick<CircuitBreakerStateContext, 'traderId' | 'traderName' | 'emit' | 'isDryRun'>,
  appliedCount: number,
  deltaUsd: number,
  previousHwm: number,
  nextHwm: number,
  currentEquity: number,
): void {
  if (appliedCount <= 0 || Math.abs(nextHwm - previousHwm) <= 1e-6) return;
  if (deltaUsd < 0) {
    ctx.emit(
      'info',
      `检测到账户出金 ${deltaUsd.toFixed(2)} USDT，已自动按比例校正熔断高水位：$${previousHwm.toFixed(2)} → $${nextHwm.toFixed(2)}（避免提现误触回撤熔断或缩仓）。`,
    );
  } else if (deltaUsd > 0) {
    ctx.emit(
      'info',
      `检测到账户入金 +${deltaUsd.toFixed(2)} USDT，已自动同步熔断高水位：$${previousHwm.toFixed(2)} → $${nextHwm.toFixed(2)}。`,
    );
  }
  getTelegramNotifier()?.notifyFundTransfer({
    traderId: ctx.traderId,
    traderName: ctx.traderName,
    dryRun: ctx.isDryRun,
    netTransfer: deltaUsd,
    previousHwm,
    nextHwm,
    equity: currentEquity,
  });
}

/**
 * 获取经交易所 `TRANSFER`（出入金）校正后的已实现高水位，供熔断与 CPPI 回撤计算统一使用。
 * 仅在冷启动存在潜在出金、已实现余额实质变动或临近 CPPI/熔断线时按需查询 `/income?incomeType=TRANSFER`，
 * 平稳周期零额外 API 权重，且异常降级不中断主循环。
 */
export async function resolveCircuitBreakerHighWaterForTrader(
  ctx: CircuitBreakerStateContext,
  config: StrategyConfig,
  account: AccountState,
  options?: { allowNetworkSync?: boolean },
): Promise<number> {
  const traderId = ctx.traderId;
  const nowMs = Date.now();
  const rawRealized = account.equity - account.unrealizedPnl;
  const currentRealized = Number.isFinite(rawRealized)
    ? Math.max(0, rawRealized)
    : Math.max(0, Number.isFinite(account.equity) ? account.equity : 0);

  const { state, initialized, baselinePeak } = loadOrInitHighWaterState(
    traderId,
    config.circuitBreaker.watermarkResetAt,
    currentRealized,
    nowMs,
  );
  const postSince =
    state.lastAdjustmentMs > 0 ? new Date(state.lastAdjustmentMs + 1).toISOString() : state.resetAt;
  const postPeak = equityStore.realizedHighWaterMark(traderId, postSince);
  const prelimHwm = Math.max(state.hwm, postPeak, currentRealized);
  const prelimDdPct =
    prelimHwm > 0 && Number.isFinite(account.equity)
      ? Math.max(0, ((prelimHwm - account.equity) / prelimHwm) * 100)
      : 0;
  const maxDd = config.circuitBreaker.maxTotalDrawdownPercent;
  const balanceJump = Math.abs(currentRealized - state.lastRealizedBalance);
  const jumpThreshold = Math.max(0.5, Math.abs(state.lastRealizedBalance) * 0.005);

  const needsTransferSync =
    !ctx.isDryRun &&
    options?.allowNetworkSync !== false &&
    typeof ctx.broker.getIncome === 'function' &&
    ((initialized && baselinePeak > currentRealized + 0.5) ||
      (!initialized && balanceJump > jumpThreshold) ||
      (maxDd > 0 && prelimDdPct >= maxDd * 0.35));

  let transfers: TransferIncomeEvent[] = [];
  let fetchSucceeded = false;
  if (needsTransferSync) {
    const startTime = computeTransferScanStartMs(state, nowMs);
    try {
      transfers = await ctx.broker.getIncome({
        startTime,
        incomeType: 'TRANSFER',
      });
      fetchSucceeded = true;
    } catch (error) {
      log.debug(
        `[${ctx.traderName}] 查询出入金流水失败，暂沿用既有高水位：${(error as Error).message}`,
      );
    }
  }

  const res = applyTransfersToHighWaterState(state, {
    currentRealized,
    snapshotPeakAfterAdjustment: postPeak,
    transfers,
    fetchSucceeded,
    nowMs,
  });
  if (initialized || res.changed) {
    equityStore.writeHighWaterState(traderId, res.nextState);
  }
  syncInitialEquityOnTransfer(traderId, res.appliedCount, res.deltaUsd);
  emitTransferHighWaterNotice(
    ctx,
    res.appliedCount,
    res.deltaUsd,
    res.previousHwm,
    res.nextHwm,
    account.equity,
  );
  return res.nextHwm;
}

/** 将对账阶段已顺带拉取的交易所 `TRANSFER` 流水幂等同步至高水位状态（零额外 API 权重）。 */
export function applyReconciledTransfersForTrader(
  ctx: CircuitBreakerStateContext,
  events: readonly BinanceIncome[],
  account: AccountState | null,
): void {
  if (ctx.isDryRun || events.length === 0) return;
  const traderId = ctx.traderId;
  const nowMs = Date.now();
  const config = ctx.effectiveConfig();
  const latestSnap = account ? null : equityStore.latest(traderId);
  const rawRealized = account
    ? account.equity - account.unrealizedPnl
    : latestSnap
      ? latestSnap.accountEquity - latestSnap.accountUnrealizedPnl
      : NaN;
  if (!Number.isFinite(rawRealized) || rawRealized < 0) return;

  const { state, initialized } = loadOrInitHighWaterState(
    traderId,
    config.circuitBreaker.watermarkResetAt,
    rawRealized,
    nowMs,
  );
  const postSince =
    state.lastAdjustmentMs > 0 ? new Date(state.lastAdjustmentMs + 1).toISOString() : state.resetAt;
  const postPeak = equityStore.realizedHighWaterMark(traderId, postSince);
  const res = applyTransfersToHighWaterState(state, {
    currentRealized: rawRealized,
    snapshotPeakAfterAdjustment: postPeak,
    transfers: events,
    fetchSucceeded: true,
    nowMs,
  });
  if (initialized || res.changed) {
    equityStore.writeHighWaterState(traderId, res.nextState);
  }
  syncInitialEquityOnTransfer(traderId, res.appliedCount, res.deltaUsd);
  emitTransferHighWaterNotice(
    ctx,
    res.appliedCount,
    res.deltaUsd,
    res.previousHwm,
    res.nextHwm,
    account?.equity ?? latestSnap?.accountEquity ?? rawRealized,
  );
}
