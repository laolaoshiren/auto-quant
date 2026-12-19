/**
 * 纯量化多折滚动样本外回测（WFO）服务（`packages/server/src/backtest/wfoService.ts`）
 *
 * 设计纪律（对齐 ADR-0006 防过拟合 4 切分跨宇宙验证体系）：
 *   1. 1:1 复用 `managedReplay.ts` 的 `runWalkForwardReplay`，零前视偏差、含真实 8h 资金费、
 *      5bps Taker / 2bps Maker TP、3bps 滑点、逐仓强平与 CPPI 动态回撤降档；
 *   2. 严格保护线上实盘机器人：同时最多仅允许 1 个回测任务在途，每折之间 `setImmediate` 礼让事件循环，
 *      并发拉取上限为 3 并带 30 分钟内存缓存（重复对比参数 < 2 秒完成）；
 *   3. 内置防过拟合自动裁判（样本外正折数、DSR、Calmar、最大回撤恶化、ADR-0006 证伪参数区警示）。
 */

import { randomUUID } from 'node:crypto';
import {
  MANAGED_RISK_PROFILES,
  normalizeSymbol,
  type Kline,
  type ManagedRiskProfileId,
  type WfoBacktestJobSnapshot,
  type WfoBacktestParams,
  type WfoBacktestPresetCatalog,
  type WfoBacktestRequest,
  type WfoBacktestResult,
  type WfoCurvePoint,
  type WfoFalsifiedGuardHint,
  type WfoFoldView,
  type WfoOverfitVerdict,
  type WfoProfileResultView,
  type WfoTradeSample,
  type WfoUniversePresetView,
} from '@aq/shared';

import { createLogger } from '../logger.js';
import {
  QUANT_MIN_LIQ_TO_SL_MULTIPLE,
  QUANT_STOP_LOSS_ATR_MULTIPLE,
  QUANT_TAKE_PROFIT_R_MULTIPLE,
  QUANT_TIME_STOP_HOURS,
  QUANT_TIME_STOP_MIN_PROGRESS_R,
} from '../quant/decider.js';
import { AI500_DEFAULTS } from '../radar/ai500.js';
import { SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS } from '../risk/drawdownThrottle.js';
import {
  REALISTIC_STOP_SLIPPAGE_BPS,
  runWalkForwardReplayAsync,
  type ReplayDataset,
  type ReplayFundingPoint,
  type ReplayProfileConfig,
  type ReplaySymbolSeries,
  type WalkForwardReplayResult,
} from './managedReplay.js';

export { REALISTIC_STOP_SLIPPAGE_BPS };

const log = createLogger('backtest:wfo');

const FIFTEEN_MIN_MS = 15 * 60_000;
const FOUR_HOUR_MS = 4 * 3_600_000;
const WARMUP_BARS_15M = 120;
const WARMUP_BARS_4H = 60;
const FETCH_CONCURRENCY = 3;
const CACHE_TTL_MS = 30 * 60_000;
const MAX_CACHE_ENTRIES = 72;
const MAX_JOB_HISTORY = 12;
const MAX_CURVE_POINTS = 180;
const MAX_RECENT_TRADES = 40;
/** ADR-0006 三档统一 Stage 1.5 阶梯锁利基线（1.8R → 锁 +0.6R）。 */
const WFO_PROFIT_LOCK_TRIGGER_R = 1.8;
const WFO_PROFIT_LOCK_FLOOR_R = 0.6;

export const WFO_UNIVERSE_PRESETS: readonly WfoUniversePresetView[] = [
  {
    id: 'core_majors',
    name: '核心主流 6 币（极速）',
    description: 'BTC + 5 大高流动主流合约，适合快速初筛参数与结构验证',
    symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT'],
    estimatedSeconds: 5,
  },
  {
    id: 'set_a_12',
    name: '经典混合 12 币（Set A）',
    description: '主流 + 头部高流动山寨（对齐 ADR-0006 Set A 基线宇宙）',
    symbols: [
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'BNBUSDT',
      'XRPUSDT',
      'DOGEUSDT',
      'ADAUSDT',
      'AVAXUSDT',
      'LINKUSDT',
      'SUIUSDT',
      'NEARUSDT',
      'LTCUSDT',
    ],
    estimatedSeconds: 12,
  },
  {
    id: 'set_b_12',
    name: '独立山寨对照 12 币（Set B）',
    description: '高波独立山寨池 + BTC 宏观基准，用于跨宇宙样本外防过拟合复验',
    symbols: [
      'BTCUSDT',
      'ARBUSDT',
      'OPUSDT',
      'APTUSDT',
      'INJUSDT',
      'TIAUSDT',
      'ATOMUSDT',
      'FILUSDT',
      'UNIUSDT',
      'AAVEUSDT',
      'WLDUSDT',
      '1000PEPEUSDT',
    ],
    estimatedSeconds: 12,
  },
];

export const WFO_FALSIFIED_HINTS: readonly WfoFalsifiedGuardHint[] = [
  {
    field: 'maxPositions',
    rule: '> 2',
    reason: 'ADR-0006 四切分证实并发 > 2 仓在高相关山寨行情下极易连扫满损（MP=3 仅 2/4 正、MP=6 仅 1/4 正）。',
  },
  {
    field: 'stopLossAtrMultiple',
    rule: '< 2.4',
    reason: '90d 4 宇宙 WFO 复验证实 < 2.4×ATR15m 窄止损极易被正常波动秒扫并放大手续费磨损（2.6–3.0×ATR15m 为全正宽高原）。',
  },
  {
    field: 'takeProfitRMultiple',
    rule: '< 3.5',
    reason: 'ADR-0006 四切分证实过早截断右尾（< 3.5R）会显著拉低 Calmar 与盈亏比。',
  },
  {
    field: 'enableDynamicDrawdownThrottle',
    rule: '= false',
    reason: '关闭 CPPI 回撤降档在 90d 全宇宙回测中曾导致最大回撤恶化至 76.7% 并由正转负。',
  },
  {
    field: 'timeStopHours',
    rule: '= 0 或 < 16',
    reason: '时间止损呈清晰倒 U 峰值（24h），过短会提前砍掉启动慢的趋势单，关闭会长期占槽。',
  },
];

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 10_000) / 10_000 : 0;
}

function finiteOrZero(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

/** 根据生产风险护栏档位返回 1:1 对齐的纯量化基准参数。 */
export function buildBaselineWfoParams(profileId: ManagedRiskProfileId): WfoBacktestParams {
  const p = MANAGED_RISK_PROFILES[profileId];
  return {
    riskPerTradePercent: p.riskPerTradePercent,
    maxPositions: p.maxPositions,
    minScoreThreshold: AI500_DEFAULTS.strongThreshold,
    stopLossAtrMultiple: QUANT_STOP_LOSS_ATR_MULTIPLE,
    takeProfitRMultiple: QUANT_TAKE_PROFIT_R_MULTIPLE,
    breakevenTriggerR: p.breakevenTriggerR,
    trailingStartR: p.trailingStartR,
    timeStopHours: QUANT_TIME_STOP_HOURS,
    enableDynamicDrawdownThrottle: true,
    btcMacroRegimeMode: 'block_counter',
  };
}

export function getWfoPresetCatalog(): WfoBacktestPresetCatalog {
  return {
    universes: [...WFO_UNIVERSE_PRESETS],
    baselines: {
      conservative: buildBaselineWfoParams('conservative'),
      balanced: buildBaselineWfoParams('balanced'),
      aggressive: buildBaselineWfoParams('aggressive'),
    },
    falsifiedHints: [...WFO_FALSIFIED_HINTS],
  };
}

/**
 * Phase 4 离线防御实验可选开关（服务端内部类型，不改动 `@aq/shared` 契约；全部默认关闭 = undefined）。
 */
export interface WfoDefenseExperimentOptions {
  /** BTC 4h `range_chop` 且 `efficiencyRatio < 0.25` 时的单笔风险预算缩放 `(0, 1]`。 */
  rangeChopRiskScale?: number;
  /** BTC 4h `range_chop` 且 `efficiencyRatio < 0.25` 时的最大并发持仓数上限（如 1）。 */
  rangeChopMaxPositions?: number;
  /** 同方向已有持仓且 48 根 15m 收益 Pearson 相关性 `r >= threshold` 时的候选单笔风险缩放 `(0, 1]`。 */
  sameSideCorrelationScale?: number;
  /** 同向相关性降权的 Pearson `r` 阈值（默认 `0.70`）。 */
  sameSideCorrelationThreshold?: number;
  /** 可选：真实 `STOP_MARKET` 止损不利滑点（bps；对比实盘可使用 `REALISTIC_STOP_SLIPPAGE_BPS = 20`）。 */
  stopSlippageBps?: number;
  /** 可选：盈利平仓分层再入冷却 15m K 线数（缺省对齐 `MANAGED_RISK_PROFILES[tier].profitReentryCooldownMinutes`）。 */
  profitReentryCooldownBars?: number;
  /** 可选开关（默认 false）：箱体扫损回收反转剧本（ADR-0009 实测负期望，默认关闭）。 */
  enableSweepReversion?: boolean;
  /** 可选开关（默认 false）：全市场格局识别器 V2 门控（ADR-0009 3/4 宇宙胜出但震荡周与 Full_23 略退化，默认关闭）。 */
  useRegimeV2?: boolean;
}

/** 把用户参数映射为与生产纯量化 1:1 同口径的 `ReplayProfileConfig`。 */
export function buildProductionQuantReplayProfile(input: {
  id: string;
  name: string;
  baseProfile: ManagedRiskProfileId;
  initialEquity: number;
  params: WfoBacktestParams;
  defense?: WfoDefenseExperimentOptions;
}): ReplayProfileConfig {
  const tier = MANAGED_RISK_PROFILES[input.baseProfile];
  const { params, defense } = input;
  const maxDirRisk = round2(Math.max(params.riskPerTradePercent * params.maxPositions * 1.3, tier.maxDirectionalRiskPercent));
  const profitLockTriggerR = Math.max(params.breakevenTriggerR + 0.25, WFO_PROFIT_LOCK_TRIGGER_R);

  return {
    id: input.id,
    name: input.name,
    baseProfile: input.baseProfile,
    maxPositions: params.maxPositions,
    riskPerTradePercent: params.riskPerTradePercent,
    maxDirectionalRiskPercent: maxDirRisk,
    maxSingleNotionalRatio: tier.maxSingleNotionalEquityRatio,
    minScoreThreshold: params.minScoreThreshold,
    allowWatchTier: false,
    breakevenTriggerR: params.breakevenTriggerR,
    minBreakevenPriceMovePct: 1.5,
    maxBreakevenPriceMovePct: tier.maxBreakevenPriceMovePct,
    breakevenFeeBufferPct: 0.12,
    profitLockTriggerR,
    profitLockFloorR: WFO_PROFIT_LOCK_FLOOR_R,
    trailingStartR: Math.max(params.trailingStartR, profitLockTriggerR + 0.2),
    trailingAtrMultiple: tier.trailingAtrMultiple,
    trailingFloorPct: tier.trailingFloorPct,
    maeMultipleOfSl: 2.0,
    timeStopHours: params.timeStopHours,
    timeStopMinProgressR: QUANT_TIME_STOP_MIN_PROGRESS_R,
    minBreakevenBreathingAtr: input.baseProfile === 'aggressive' ? 1.0 : 1.2,
    freeRollBonusSlots: tier.freeRollBonusSlots,
    stopLossAtrMultiple: params.stopLossAtrMultiple,
    minStopLossPct: tier.minInitialStopPct,
    maxInitialStopPct: tier.maxInitialStopPct,
    takeProfitRMultiple: params.takeProfitRMultiple,
    reentryCooldownBars: Math.round(tier.reentryCooldownMinutes / 15),
    profitReentryCooldownBars:
      defense?.profitReentryCooldownBars ?? Math.round(tier.profitReentryCooldownMinutes / 15),
    enablePocStopGuard: true,
    sameDirectionLossCooldownStreak: SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.streakThreshold,
    sameDirectionLossCooldownMinutes: SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.cooldownMinutes,
    enableAi500V3: true,
    requireMinScoreEvenIfQualified: false,
    btcMacroRegimeMode: params.btcMacroRegimeMode,
    makerTakeProfit: true,
    simulateLiquidation: true,
    minLiqToSlMultiple: QUANT_MIN_LIQ_TO_SL_MULTIPLE,
    enableCircuitBreaker: true,
    maxDailyLossPercent: tier.maxDailyLossPercent,
    maxTotalDrawdownPercent: tier.maxTotalDrawdownPercent,
    enableDynamicDrawdownThrottle: params.enableDynamicDrawdownThrottle,
    roundTripFeeRate: 0.001,
    initialEquity: input.initialEquity,
    maxLeverage: tier.altcoinMaxLeverage,
    slippageBps: 3,
    entryMode: 'market',
    warmupBars15m: 64,
    ...(defense?.rangeChopRiskScale !== undefined
      ? { rangeChopRiskScale: defense.rangeChopRiskScale }
      : {}),
    ...(defense?.rangeChopMaxPositions !== undefined
      ? { rangeChopMaxPositions: defense.rangeChopMaxPositions }
      : {}),
    ...(defense?.sameSideCorrelationScale !== undefined
      ? { sameSideCorrelationScale: defense.sameSideCorrelationScale }
      : {}),
    ...(defense?.sameSideCorrelationThreshold !== undefined
      ? { sameSideCorrelationThreshold: defense.sameSideCorrelationThreshold }
      : {}),
    ...(defense?.stopSlippageBps !== undefined
      ? { stopSlippageBps: defense.stopSlippageBps }
      : {}),
    ...(defense?.enableSweepReversion !== undefined
      ? { enableSweepReversion: defense.enableSweepReversion }
      : {}),
    ...(defense?.useRegimeV2 !== undefined
      ? { useRegimeV2: defense.useRegimeV2 }
      : {}),
  };
}

/** 收集违反 ADR-0006 已证伪参数区的显式风险警示。 */
export function collectFalsifiedWarnings(params: WfoBacktestParams): string[] {
  const warnings: string[] = [];
  if (params.maxPositions > 2) {
    warnings.push(`当前并发上限 ${params.maxPositions} 仓处于 ADR-0006 证伪区（>2 仓易连扫），须跨宇宙复验`);
  }
  if (params.stopLossAtrMultiple < 2.4) {
    warnings.push(`当前止损 ${params.stopLossAtrMultiple}×ATR 低于 90d 4 宇宙 WFO 宽高原下界（2.4×ATR），警惕噪音秒扫`);
  }
  if (params.takeProfitRMultiple < 3.5) {
    warnings.push(`当前止盈 ${params.takeProfitRMultiple}R 偏窄，可能提前截断趋势右尾利润`);
  }
  if (!params.enableDynamicDrawdownThrottle) {
    warnings.push('已关闭 CPPI 动态回撤降档，极端震荡期回撤风险显著放大');
  }
  if (params.timeStopHours === 0 || params.timeStopHours < 16) {
    warnings.push(`时间止损设为 ${params.timeStopHours}h，偏离 24h 倒 U 稳定区`);
  }
  return warnings;
}

/** 纯函数：基于多折样本外成绩与相对基线增量，生成防过拟合裁判结论。 */
export function evaluateWfoOverfitVerdict(input: {
  compareMode: WfoBacktestRequest['compareMode'];
  profiles: readonly WfoProfileResultView[];
}): WfoOverfitVerdict {
  if (input.profiles.length === 0) {
    return {
      level: 'rejected',
      headline: '无有效回测结果',
      reasons: ['未产出可评估的回测折次。'],
      warnings: [],
    };
  }

  if (input.compareMode === 'three_profiles') {
    const sorted = [...input.profiles].sort((a, b) => b.calmar - a.calmar);
    const best = sorted[0]!;
    const allPositive = input.profiles.every(
      (p) => p.positiveFolds === p.foldsCount && p.compoundedReturnPct > 0,
    );
    const reasons = input.profiles.map(
      (p) =>
        `${p.name}：${p.positiveFolds}/${p.foldsCount} 折正收益，复利 ${p.compoundedReturnPct >= 0 ? '+' : ''}${p.compoundedReturnPct.toFixed(1)}%，最大回撤 ${p.stitchedMaxDrawdownPct.toFixed(1)}%，PF ${p.profitFactor.toFixed(2)}，Calmar ${p.calmar.toFixed(2)}`,
    );
    return {
      level: allPositive ? 'passed' : best.compoundedReturnPct > 0 ? 'caution' : 'rejected',
      headline: allPositive
        ? `三档全折样本外全正 · Calmar 领跑：${best.name}`
        : `三档分化 · 综合最优：${best.name}（${best.positiveFolds}/${best.foldsCount} 折正）`,
      reasons,
      warnings:
        best.totalTrades < 15
          ? ['样本成交笔数偏少（<15 笔），建议切 60–90 天并换 Set B 独立宇宙复验。']
          : [],
    };
  }

  const baseline = input.profiles.find((p) => p.isBaseline) ?? input.profiles[0]!;
  const variant = input.profiles.find((p) => !p.isBaseline) ?? baseline;
  const warnings = collectFalsifiedWarnings(variant.params);
  const reasons: string[] = [];

  const foldPassRatio = variant.foldsCount > 0 ? variant.positiveFolds / variant.foldsCount : 0;
  const retDelta = round2(variant.compoundedReturnPct - baseline.compoundedReturnPct);
  const ddDelta = round2(variant.stitchedMaxDrawdownPct - baseline.stitchedMaxDrawdownPct);
  const pfDelta = round2(variant.profitFactor - baseline.profitFactor);

  reasons.push(
    `样本外折次：${variant.positiveFolds}/${variant.foldsCount} 折为正（基线 ${baseline.positiveFolds}/${baseline.foldsCount} 折）`,
  );
  reasons.push(
    `复利收益 ${variant.compoundedReturnPct >= 0 ? '+' : ''}${variant.compoundedReturnPct.toFixed(1)}%（相对基线 ${retDelta >= 0 ? '+' : ''}${retDelta.toFixed(1)}pp） · 最大回撤 ${variant.stitchedMaxDrawdownPct.toFixed(1)}%（${ddDelta >= 0 ? '+' : ''}${ddDelta.toFixed(1)}pp）`,
  );
  reasons.push(
    `PF ${variant.profitFactor.toFixed(2)}（${pfDelta >= 0 ? '+' : ''}${pfDelta.toFixed(2)}） · Sharpe ${variant.sharpe.toFixed(2)} · DSR ${(variant.dsr * 100).toFixed(0)}% · 样本 ${variant.totalTrades} 笔`,
  );

  if (variant.totalTrades < 10) {
    warnings.push(`实验变体仅产生 ${variant.totalTrades} 笔样本成交（<10 笔），统计显著性不足。`);
  }
  if (variant.liquidationCount > 0) {
    warnings.push(`实验变体触发 ${variant.liquidationCount} 次逐仓强平，存在致命尾部爆仓风险！`);
  }

  const severeRegression =
    variant.compoundedReturnPct <= 0 ||
    variant.profitFactor < 1.0 ||
    variant.liquidationCount > 0 ||
    foldPassRatio < 0.6 ||
    ddDelta > 12;

  if (severeRegression) {
    return {
      level: 'rejected',
      headline: '未通过多折样本外检验 · 严禁直接上线实盘',
      reasons,
      warnings,
    };
  }

  const strongBeat =
    variant.positiveFolds === variant.foldsCount &&
    variant.totalTrades >= 15 &&
    variant.profitFactor >= Math.max(1.15, baseline.profitFactor - 0.03) &&
    ddDelta <= 5 &&
    (retDelta >= 0 || variant.calmar >= baseline.calmar);

  if (strongBeat && warnings.length === 0) {
    return {
      level: 'passed',
      headline: '通过多折样本外检验 · 建议再换 Set B 独立宇宙交叉确认后上线',
      reasons,
      warnings,
    };
  }

  return {
    level: 'caution',
    headline: '样本外表现中性或存在提示项 · 需扩大周期或跨宇宙复验',
    reasons,
    warnings,
  };
}

/** 拼接各折净值曲线并均匀抽稀至 ≤ MAX_CURVE_POINTS 点，保持前端 SVG 丝滑且包体可控。 */
function buildStitchedEquityCurve(
  wfo: WalkForwardReplayResult,
  initialEquity: number,
): WfoCurvePoint[] {
  const raw: WfoCurvePoint[] = [];
  let scale = initialEquity > 0 ? initialEquity : 100;
  let peak = scale;

  for (const fold of wfo.folds) {
    const foldInit = fold.report.initialEquity > 0 ? fold.report.initialEquity : 1;
    const pts = fold.report.equityCurve;
    for (const pt of pts) {
      const eq = scale * (pt.equity / foldInit);
      if (eq > peak) peak = eq;
      const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
      const ret = initialEquity > 0 ? ((eq - initialEquity) / initialEquity) * 100 : 0;
      raw.push({
        time: pt.time,
        equity: round2(eq),
        returnPct: round2(ret),
        drawdownPct: round2(dd),
      });
    }
    const mult = fold.report.finalEquity / foldInit;
    scale = Math.max(0, scale * mult);
  }

  if (raw.length <= MAX_CURVE_POINTS) return raw;
  const out: WfoCurvePoint[] = [];
  const step = (raw.length - 1) / (MAX_CURVE_POINTS - 1);
  for (let i = 0; i < MAX_CURVE_POINTS; i += 1) {
    const idx = Math.min(raw.length - 1, Math.round(i * step));
    out.push(raw[idx]!);
  }
  return out;
}

function toProfileResultView(input: {
  wfo: WalkForwardReplayResult;
  isBaseline: boolean;
  params: WfoBacktestParams;
  initialEquity: number;
}): WfoProfileResultView {
  const { wfo } = input;
  const closeReasonCounts: Record<string, number> = {};
  const allTrades: WfoTradeSample[] = [];
  let tradeSeq = 1;

  for (const fold of wfo.folds) {
    for (const [reason, count] of Object.entries(fold.report.closeReasonCounts)) {
      if (count > 0) closeReasonCounts[reason] = (closeReasonCounts[reason] ?? 0) + count;
    }
    for (const t of fold.report.trades) {
      allTrades.push({
        id: tradeSeq++,
        symbol: t.symbol,
        side: t.side,
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        holdingHours: round2(t.holdingHours),
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        leverage: t.leverage,
        netPnl: round4(t.netPnl),
        fee: round4(t.fee),
        fundingFee: round4(t.fundingFee),
        rMultiple: round2(t.rMultiple),
        entryScore: Math.round(t.entryScore),
        ...(t.entryArchetype ? { entryArchetype: t.entryArchetype } : {}),
        closeReason: t.closeReason,
      });
    }
  }

  const folds: WfoFoldView[] = wfo.folds.map((f) => ({
    foldIndex: f.foldIndex,
    startTime: f.startTime,
    endTime: f.endTime,
    days: round2(f.days),
    totalReturnPct: round2(f.totalReturnPct),
    maxDrawdownPct: round2(f.maxDrawdownPct),
    totalTrades: f.totalTrades,
    winRatePct: round2(f.winRatePct),
    profitFactor: Number.isFinite(f.profitFactor) ? round2(f.profitFactor) : 9.99,
    sharpe: round2(finiteOrZero(f.sharpe)),
    calmar: Number.isFinite(f.calmar) ? round2(f.calmar) : 9.99,
    avgR: round2(f.avgR),
    totalFees: round4(f.totalFees),
    totalFundingFee: round4(f.totalFundingFee),
    liquidationCount: f.liquidationCount,
  }));

  return {
    id: wfo.profileId,
    name: wfo.profileName,
    isBaseline: input.isBaseline,
    params: input.params,
    totalDays: round2(wfo.totalDays),
    foldsCount: wfo.folds.length,
    positiveFolds: wfo.positiveFolds,
    compoundedReturnPct: round2(wfo.compoundedReturnPct),
    meanFoldReturnPct: round2(wfo.meanFoldReturnPct),
    annualizedReturnPct: round2(finiteOrZero(wfo.annualizedReturnPct)),
    stitchedMaxDrawdownPct: round2(wfo.stitchedMaxDrawdownPct),
    worstFoldMaxDrawdownPct: round2(wfo.worstFoldMaxDrawdownPct),
    calmar: Number.isFinite(wfo.calmar) ? round2(wfo.calmar) : 9.99,
    sharpe: round2(finiteOrZero(wfo.sharpe)),
    dsr: round4(finiteOrZero(wfo.dsr)),
    tStat: round2(finiteOrZero(wfo.tStat)),
    totalTrades: wfo.totalTrades,
    winRatePct: round2(wfo.winRatePct),
    profitFactor: Number.isFinite(wfo.profitFactor) ? round2(wfo.profitFactor) : 9.99,
    avgR: round2(wfo.avgR),
    totalFees: round4(wfo.totalFees),
    totalFundingFee: round4(wfo.totalFundingFee),
    liquidationCount: wfo.liquidationCount,
    closeReasonCounts,
    folds,
    equityCurve: buildStitchedEquityCurve(wfo, input.initialEquity),
    recentTrades: allTrades.slice(-MAX_RECENT_TRADES).reverse(),
  };
}

export interface WfoHistoricalMarketReader {
  klinesInRange(
    symbol: string,
    interval: '15m' | '4h',
    startTime: number,
    endTime: number,
    limit?: number,
  ): Promise<Kline[]>;
  fundingRateHistory(
    symbol: string,
    startTime: number,
    endTime: number,
    limit?: number,
  ): Promise<ReplayFundingPoint[]>;
}

interface CachedSeriesEntry {
  series: ReplaySymbolSeries;
  fetchedAt: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class WfoBacktestService {
  private readonly jobs = new Map<string, WfoBacktestJobSnapshot>();
  private readonly jobOrder: string[] = [];
  private activeJobId: string | null = null;
  private readonly seriesCache = new Map<string, CachedSeriesEntry>();

  constructor(
    private readonly marketReader: () => WfoHistoricalMarketReader | null,
    private readonly customDatasetLoader?: (
      symbols: readonly string[],
      days: number,
      onProgress: (done: number, total: number, symbol: string) => void,
    ) => Promise<{ dataset: ReplayDataset; skippedSymbols: string[]; cacheHitRatio: number }>,
  ) {}

  listJobs(): WfoBacktestJobSnapshot[] {
    return this.jobOrder
      .map((id) => this.jobs.get(id))
      .filter((j): j is WfoBacktestJobSnapshot => Boolean(j))
      .map((j) => ({
        ...j,
        // 列表页不回传巨大交易明细数组，单查 /:id 时完整返回
        result: j.result
          ? {
              ...j.result,
              profiles: j.result.profiles.map((p) => ({
                ...p,
                recentTrades: [],
              })),
            }
          : null,
      }));
  }

  getJob(id: string): WfoBacktestJobSnapshot | null {
    return this.jobs.get(id) ?? null;
  }

  isRunning(): boolean {
    return this.activeJobId !== null;
  }

  startJob(
    request: WfoBacktestRequest,
    internalOptions?: { variantDefense?: WfoDefenseExperimentOptions },
  ): WfoBacktestJobSnapshot {
    if (this.activeJobId) {
      const running = this.jobs.get(this.activeJobId);
      const err = new Error(
        `已有回测任务正在运行（${running?.progressMessage ?? this.activeJobId}），请等待完成后再发起新任务。`,
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }

    const id = `wfo_${randomUUID().slice(0, 10)}`;
    const snapshot: WfoBacktestJobSnapshot = {
      id,
      status: 'queued',
      progressPct: 0,
      progressMessage: '已排队，准备拉取历史行情数据…',
      createdAt: new Date().toISOString(),
      finishedAt: null,
      request,
      result: null,
      error: null,
    };

    this.jobs.set(id, snapshot);
    this.jobOrder.unshift(id);
    while (this.jobOrder.length > MAX_JOB_HISTORY) {
      const oldest = this.jobOrder.pop();
      if (oldest && oldest !== this.activeJobId) this.jobs.delete(oldest);
    }

    this.activeJobId = id;
    void this.executeJob(id, request, internalOptions?.variantDefense);
    return snapshot;
  }

  private resolveUniverse(request: WfoBacktestRequest): { label: string; symbols: string[] } {
    if (request.universePreset === 'custom') {
      const cleaned = [
        ...new Set(
          (request.customSymbols ?? [])
            .map((s) => normalizeSymbol(s.trim().toUpperCase()))
            .filter((s): s is string => Boolean(s && /^[A-Z0-9]{3,20}$/.test(s))),
        ),
      ].slice(0, 16);
      if (!cleaned.includes('BTCUSDT')) cleaned.unshift('BTCUSDT');
      if (cleaned.length < 2) {
        throw new Error('自定义标的池至少需要包含除 BTCUSDT 之外的 1 个有效 USDT 合约（共 ≥ 2 币）。');
      }
      return {
        label: `自定义 ${cleaned.length} 币`,
        symbols: cleaned,
      };
    }

    const preset = WFO_UNIVERSE_PRESETS.find((u) => u.id === request.universePreset) ?? WFO_UNIVERSE_PRESETS[0]!;
    return {
      label: preset.name,
      symbols: [...preset.symbols],
    };
  }

  private async fetchSymbolSeries(
    reader: WfoHistoricalMarketReader,
    symbol: string,
    days: number,
    endTimeMs: number,
  ): Promise<{ series: ReplaySymbolSeries | null; cacheHit: boolean }> {
    const bucketHour = Math.floor(endTimeMs / 3_600_000);
    const cacheKey = `${symbol}:${days}:${bucketHour}`;
    const cached = this.seriesCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt <= CACHE_TTL_MS) {
      return { series: cached.series, cacheHit: true };
    }

    const totalBarsNeeded = days * 96 + WARMUP_BARS_15M;
    const startTimeMs = endTimeMs - totalBarsNeeded * FIFTEEN_MIN_MS;
    const klines15m: Kline[] = [];
    let cursor = startTimeMs;
    const maxPages = Math.ceil(totalBarsNeeded / 1400) + 2;

    for (let page = 0; page < maxPages && cursor < endTimeMs; page += 1) {
      const batch = await reader.klinesInRange(symbol, '15m', cursor, endTimeMs, 1500);
      if (batch.length === 0) break;
      for (const bar of batch) {
        if (bar.closeTime <= endTimeMs) klines15m.push(bar);
      }
      const lastBar = batch[batch.length - 1]!;
      const nextCursor = lastBar.closeTime + 1;
      if (nextCursor <= cursor || batch.length < 1500) break;
      cursor = nextCursor;
      await sleepMs(35);
    }

    // 去重并按 openTime 升序
    const byOpen = new Map<number, Kline>();
    for (const k of klines15m) byOpen.set(k.openTime, k);
    const sortedKlines = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime);
    if (sortedKlines.length < 160) {
      return { series: null, cacheHit: false };
    }

    // 同步拉取 60 根 4h 预热 K 线（对齐 scripts/backtest-managed.ts），
    // 确保 Fold 1 首根 bar 即具备 ≥50 根已收盘 4h K 线供 BTC 4h 宏观 Regime EMA20/EMA50 与 AI500 4h 指标使用
    const startTimeMs4h = Math.max(0, startTimeMs - WARMUP_BARS_4H * FOUR_HOUR_MS);
    const totalBars4hNeeded = Math.ceil((endTimeMs - startTimeMs4h) / FOUR_HOUR_MS) + 2;
    const klines4hRaw: Kline[] = [];
    let cursor4h = startTimeMs4h;
    const maxPages4h = Math.ceil(totalBars4hNeeded / 1400) + 2;

    try {
      for (let page = 0; page < maxPages4h && cursor4h < endTimeMs; page += 1) {
        const batch = await reader.klinesInRange(symbol, '4h', cursor4h, endTimeMs, 1500);
        if (batch.length === 0) break;
        for (const bar of batch) {
          if (bar.closeTime <= endTimeMs) klines4hRaw.push(bar);
        }
        const lastBar = batch[batch.length - 1]!;
        const nextCursor = lastBar.closeTime + 1;
        if (nextCursor <= cursor4h || batch.length < 1500) break;
        cursor4h = nextCursor;
        await sleepMs(35);
      }
    } catch (error) {
      log.warn(`WFO 拉取 ${symbol} 4h 预热 K 线失败，将回退至 15m 聚合：${(error as Error).message}`);
    }

    const byOpen4h = new Map<number, Kline>();
    for (const k of klines4hRaw) byOpen4h.set(k.openTime, k);
    const sortedKlines4h = [...byOpen4h.values()].sort((a, b) => a.openTime - b.openTime);

    const fundingSeries = await reader.fundingRateHistory(symbol, startTimeMs, endTimeMs, 1000);
    const series: ReplaySymbolSeries = {
      symbol,
      klines15m: sortedKlines,
      ...(sortedKlines4h.length > 0 ? { klines4h: sortedKlines4h } : {}),
      ...(fundingSeries.length > 0 ? { fundingSeries } : {}),
    };

    this.seriesCache.set(cacheKey, { series, fetchedAt: Date.now() });
    if (this.seriesCache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = this.seriesCache.keys().next().value;
      if (oldestKey) this.seriesCache.delete(oldestKey);
    }

    return { series, cacheHit: false };
  }

  private async loadDataset(
    symbols: readonly string[],
    days: number,
    onProgress: (done: number, total: number, symbol: string) => void,
  ): Promise<{ dataset: ReplayDataset; skippedSymbols: string[]; cacheHitRatio: number }> {
    if (this.customDatasetLoader) {
      return this.customDatasetLoader(symbols, days, onProgress);
    }

    const reader = this.marketReader();
    if (!reader) {
      throw new Error('公共行情数据源未就绪，暂时无法拉取历史 K 线。');
    }

    // 对齐到已收盘的 15m 边界，避免拉入未收盘半截 K 线
    const nowAligned = Math.floor(Date.now() / FIFTEEN_MIN_MS) * FIFTEEN_MIN_MS - 1;
    const loaded: ReplaySymbolSeries[] = [];
    const skippedSymbols: string[] = [];
    let cacheHits = 0;
    let finished = 0;

    let idx = 0;
    const worker = async () => {
      while (idx < symbols.length) {
        const myIdx = idx;
        idx += 1;
        const sym = symbols[myIdx]!;
        try {
          const { series, cacheHit } = await this.fetchSymbolSeries(reader, sym, days, nowAligned);
          if (cacheHit) cacheHits += 1;
          if (series) {
            loaded.push(series);
          } else {
            skippedSymbols.push(sym);
          }
        } catch (error) {
          log.warn(`WFO 拉取 ${sym} 历史数据失败，已跳过：${(error as Error).message}`);
          skippedSymbols.push(sym);
        } finally {
          finished += 1;
          onProgress(finished, symbols.length, sym);
        }
      }
    };

    const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, symbols.length) }, () => worker());
    await Promise.all(workers);

    const hasBtc = loaded.some((s) => s.symbol === 'BTCUSDT');
    if (!hasBtc || loaded.length < 2) {
      throw new Error('未能获取足够的历史 K 线数据（至少需包含 BTCUSDT 及 1 个以上合约）。');
    }

    // 按原始标的顺序排列，保证 BTCUSDT 稳定居中基准
    const order = new Map(symbols.map((s, i) => [s, i]));
    loaded.sort((a, b) => (order.get(a.symbol) ?? 999) - (order.get(b.symbol) ?? 999));

    return {
      dataset: {
        label: `${days}d Binance Futures (${loaded.length} symbols)`,
        symbols: loaded,
      },
      skippedSymbols,
      cacheHitRatio: symbols.length > 0 ? round2((cacheHits / symbols.length) * 100) : 0,
    };
  }

  private async executeJob(
    id: string,
    request: WfoBacktestRequest,
    variantDefense?: WfoDefenseExperimentOptions,
  ): Promise<void> {
    const startedAt = Date.now();
    const job = this.jobs.get(id);
    if (!job) {
      this.activeJobId = null;
      return;
    }

    try {
      const { label, symbols } = this.resolveUniverse(request);
      job.status = 'fetching';
      job.progressPct = 5;
      job.progressMessage = `正在加载 ${label}（${request.days} 天 15m K 线与 8h 资金费）…`;

      const { dataset, skippedSymbols, cacheHitRatio } = await this.loadDataset(
        symbols,
        request.days,
        (done, total, sym) => {
          job.progressPct = Math.min(50, Math.round(5 + (done / Math.max(1, total)) * 45));
          job.progressMessage = `已加载 ${done}/${total} 标的（${sym}）…`;
        },
      );

      job.status = 'running';
      job.progressPct = 55;

      const profilesToRun: Array<{
        id: string;
        name: string;
        baseProfile: ManagedRiskProfileId;
        isBaseline: boolean;
        params: WfoBacktestParams;
      }> = [];

      if (request.compareMode === 'three_profiles') {
        const meta: Array<{ id: ManagedRiskProfileId; label: string }> = [
          { id: 'conservative', label: '稳健档（ADR-0006 基线）' },
          { id: 'balanced', label: '平衡档（ADR-0006 基线）' },
          { id: 'aggressive', label: '进取档（ADR-0006 基线）' },
        ];
        for (const m of meta) {
          profilesToRun.push({
            id: `baseline_${m.id}`,
            name: m.label,
            baseProfile: m.id,
            isBaseline: m.id === request.baseProfile,
            params: buildBaselineWfoParams(m.id),
          });
        }
      } else {
        const baseParams = buildBaselineWfoParams(request.baseProfile);
        const variantParams: WfoBacktestParams = {
          ...baseParams,
          ...(request.variant ?? {}),
        };
        const tierLabel =
          request.baseProfile === 'conservative'
            ? '稳健档'
            : request.baseProfile === 'balanced'
              ? '平衡档'
              : '进取档';
        profilesToRun.push({
          id: `baseline_${request.baseProfile}`,
          name: `基线 · ${tierLabel}（现行生产）`,
          baseProfile: request.baseProfile,
          isBaseline: true,
          params: baseParams,
        });
        profilesToRun.push({
          id: `variant_${request.baseProfile}`,
          name: `实验变体 · ${tierLabel}`,
          baseProfile: request.baseProfile,
          isBaseline: false,
          params: variantParams,
        });
      }

      // 确定 OOS 评测起点（严格保留前方预热 K 线，仅在所选 days 窗口内切分 WFO）
      const btcSeries = dataset.symbols.find((s) => s.symbol === 'BTCUSDT') ?? dataset.symbols[0]!;
      const lastTime = btcSeries.klines15m[btcSeries.klines15m.length - 1]?.closeTime ?? Date.now();
      const firstTime = btcSeries.klines15m[0]?.openTime ?? lastTime;
      const oosStartTime = Math.max(
        firstTime + WARMUP_BARS_15M * FIFTEEN_MIN_MS,
        lastTime - request.days * 86_400_000,
      );

      const results: WfoProfileResultView[] = [];
      for (let i = 0; i < profilesToRun.length; i += 1) {
        const spec = profilesToRun[i]!;
        job.progressMessage = `正在执行 ${request.folds} 折 WFO 样本外回测（${i + 1}/${profilesToRun.length} · ${spec.name}）…`;
        job.progressPct = Math.min(95, 55 + Math.round((i / profilesToRun.length) * 40));
        await yieldEventLoop();

        const replayCfg = buildProductionQuantReplayProfile({
          id: spec.id,
          name: spec.name,
          baseProfile: spec.baseProfile,
          initialEquity: request.initialEquity,
          params: spec.params,
          ...(!spec.isBaseline && variantDefense ? { defense: variantDefense } : {}),
        });

        const profileSlice = 40 / Math.max(1, profilesToRun.length);
        const wfo = await runWalkForwardReplayAsync(dataset, replayCfg, {
          folds: request.folds,
          trials: profilesToRun.length,
          oosStartTime,
          oosEndTime: lastTime,
          onFoldComplete: (doneFolds, totalFolds) => {
            const pct = 55 + i * profileSlice + (doneFolds / Math.max(1, totalFolds)) * profileSlice;
            job.progressPct = Math.min(95, Math.round(pct));
            job.progressMessage = `正在执行 ${totalFolds} 折 WFO 样本外回测（${i + 1}/${profilesToRun.length} · ${spec.name} · 第 ${doneFolds}/${totalFolds} 折）…`;
          },
        });

        results.push(
          toProfileResultView({
            wfo,
            isBaseline: spec.isBaseline,
            params: spec.params,
            initialEquity: request.initialEquity,
          }),
        );
        await yieldEventLoop();
      }

      const verdict = evaluateWfoOverfitVerdict({
        compareMode: request.compareMode,
        profiles: results,
      });

      const finalResult: WfoBacktestResult = {
        compareMode: request.compareMode,
        baseProfile: request.baseProfile,
        universeLabel: label,
        symbolsLoaded: dataset.symbols.map((s) => s.symbol),
        skippedSymbols,
        days: request.days,
        folds: request.folds,
        initialEquity: request.initialEquity,
        dataStartTime: oosStartTime,
        dataEndTime: lastTime,
        cacheHitRatio,
        durationMs: Math.max(1, Date.now() - startedAt),
        profiles: results,
        verdict,
      };

      job.status = 'done';
      job.progressPct = 100;
      job.progressMessage = `回测完成（耗时 ${(finalResult.durationMs / 1000).toFixed(1)}s · 缓存命中 ${cacheHitRatio}%）`;
      job.finishedAt = new Date().toISOString();
      job.result = finalResult;
    } catch (error) {
      const message = (error as Error).message || '回测执行失败';
      log.warn(`WFO 回测任务 ${id} 失败：${message}`);
      job.status = 'failed';
      job.progressMessage = '回测失败';
      job.error = message;
      job.finishedAt = new Date().toISOString();
    } finally {
      if (this.activeJobId === id) this.activeJobId = null;
    }
  }
}
