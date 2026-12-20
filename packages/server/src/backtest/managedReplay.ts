/**
 * 智能托管 2.0 历史 K 线零前视偏差回放 / 回测沙箱引擎
 * （`packages/server/src/backtest/managedReplay.ts`）
 *
 * 设计目标（对标 Freqtrade 防前视偏差回测引擎，终结“盲打补丁”）：
 *   1. **严格零前视偏差**：逐根 15m 已收盘 K 线向前推进，t 时刻仅可见
 *      `klines15m.slice(0, i + 1)` 与 `closeTime <= t` 的已收盘 4h K 线；
 *   2. **直接复用生产纯函数**：`scoreAi500Symbol`、`computeVolumeProfile`、
 *      `shouldMoveStopToBreakeven`、`RiskEngine`、`unboundedAiManagedConfig`、
 *      `MANAGED_RISK_PROFILES`，确保离线验证与实盘决策口径一致；
 *   3. **保守撮合与精确成本闭环**：同根 K 线既穿 SL/MAE 又穿 TP 时按最保守止损结算，
 *      精确扣双边手续费与模拟滑点，保证 `finalEquity === initialEquity + sum(netPnl)`；
 *   4. **多策略并排对比 + AI500 分档单调性审计**：一键对比旧保守参数 vs 新进取参数，
 *      并按 `strong (≥75)` / `watch (65–74)` / `skip (<65)` 拆解胜率、avgR、PF 与净盈亏，
 *      直观检验 AI500 评分正向有效性。
 */

import {
  MANAGED_RISK_PROFILES,
  isMajorSymbol,
  unboundedAiManagedConfig,
  type Decision,
  type Kline,
  type ManagedRiskProfileId,
  type MarketSnapshot,
  type PositionSide,
  type PositionView,
  type StrategyConfig,
} from '@aq/shared';

import { netPnlOf } from '../binance/income.js';
import { atr, computeTimeframeIndicators, ema, last } from '../market/indicators.js';
import {
  AI500_DEFAULTS,
  AI500_MIN_WALL_VOLUME_SHARE,
  computeReturnPct,
  rankAi500Candidates,
  scoreAi500Symbol,
  selectMultiArchetypeCandidates,
  type Ai500Archetype,
  type Ai500Candidate,
  type Ai500ScoredCandidate,
  type Ai500Weights,
  type RadarTier,
} from '../radar/ai500.js';
import {
  classifyMarketRegimeV2,
  type MarketRegimeV2,
  type MarketRegimeV2Result,
} from '../managed/eventGate.js';
import { detectSweepReversion, type SweepReversionSignal } from '../radar/sweepReversion.js';
import { computeVolumeProfile, type VolumeProfileResult } from '../radar/volumeProfile.js';
import { shouldMoveStopToBreakeven } from '../risk/breakeven.js';
import {
  SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS,
  computeDynamicRiskThrottle,
  computeSameDirectionLossCooldown,
  summarizeEffectiveTradeStreak,
  type DynamicRiskThrottleTiers,
} from '../risk/drawdownThrottle.js';
import {
  MANAGED_GUARD_DEFAULTS,
  RiskEngine,
  type DirectionalExposureItem,
  type ManagedRadarGuardEntry,
  type RiskEnvironment,
} from '../risk/engine.js';

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

export interface ReplayOiPoint {
  /** OI 观测时间戳（ms，严格零前视：仅在 `timestamp <= barCloseTime` 时可见）。 */
  timestamp: number;
  /** 合约总持仓名义价值（USDT）。 */
  openInterestUsd: number;
}

export interface ReplayFundingPoint {
  /** 资金费结算时间戳（ms，通常为 00:00 / 08:00 / 16:00 UTC）。 */
  fundingTime: number;
  /** 当期已结算资金费率（小数，例如 `0.0001` = `+0.01%`）。 */
  fundingRate: number;
}

export type BtcMacroRegimeMode = 'off' | 'half_risk' | 'block_counter';

export interface BtcMacroRegimeState {
  regime: 'bull_trend' | 'bear_trend' | 'range_chop';
  trendDirection: 'up' | 'down' | 'flat';
  ema20: number | null;
  ema50: number | null;
  close: number | null;
  efficiencyRatio: number;
}

export interface ReplaySymbolSeries {
  symbol: string;
  /** 已收盘 15m K 线（按 openTime 升序）。 */
  klines15m: readonly Kline[];
  /** 可选已收盘 4h K 线（按 openTime 升序）；缺省时按已收盘 15m 无前视聚合。 */
  klines4h?: readonly Kline[];
  /** 可选交易所最小名义价值（USDT）。 */
  minNotional?: number;
  /** 可选下单数量步长（stepSize）。 */
  stepSize?: number;
  /** 可选静态资金费率（小数，例如 0.0001 = 0.01%）。 */
  fundingRate?: number | null;
  /** 可选历史 OI 时序（按 timestamp 升序；逐 bar 零前视喂给 `scoreAi500Symbol`）。 */
  oiSeries?: readonly ReplayOiPoint[];
  /** 可选真实 8h 资金费率历史时序（逐 bar 喂给 `scoreAi500Symbol`，且跨结算点精确结算多空现金流）。 */
  fundingSeries?: readonly ReplayFundingPoint[];
}

export interface ReplayDataset {
  symbols: readonly ReplaySymbolSeries[];
  /** 数据集名称/说明（例如 `30d Binance Futures (5 symbols)`）。 */
  label?: string;
}

export interface ReplayProfileConfig {
  /** 配置标识（用于程序化检索）。 */
  id: string;
  /** 中文展示名（用于对比表格）。 */
  name: string;
  /** 底层智能托管风险护栏档位（默认 `'balanced'`）。 */
  baseProfile?: ManagedRiskProfileId;
  /** 单笔交易风险预算（% 权益，例如 2.0 或 5.5）。 */
  riskPerTradePercent: number;
  /** 同方向合计最大初始止损风险上限（% 权益，例如 3.0 或 12.0）。 */
  maxDirectionalRiskPercent: number;
  /** AI500 最低入场评分门槛（0–100，例如 75 或 65）。 */
  minScoreThreshold: number;
  /** 是否允许观察档（<75 分）入场；false 时强制要求 ≥ max(minScoreThreshold, 75)。 */
  allowWatchTier: boolean;
  /** 触发保本止损所需的最小 R 倍数（0 表示关闭保本与追踪）。 */
  breakevenTriggerR: number;
  /** 触发保本所需的最小顺向价格幅度（%，默认 1.5）。 */
  minBreakevenPriceMovePct?: number;
  /** 保本位向盈利侧偏移的手续费缓冲（%，默认 0.12）。 */
  breakevenFeeBufferPct?: number;
  /** 可选 Stage 1.5 阶梯锁利触发 R（例如 1.75）。 */
  profitLockTriggerR?: number;
  /** 可选 Stage 1.5 阶梯锁利地板 R（例如 0.50）。 */
  profitLockFloorR?: number;
  /** 是否启用机构 CPPI 动态回撤与连亏自适应降档风控（默认 false 保持旧回放逐字节兼容）。 */
  enableDynamicDrawdownThrottle?: boolean;
  /** 可选自定义动态回撤降档阶梯（供网格 A/B 对比）。 */
  dynamicRiskTiers?: Partial<DynamicRiskThrottleTiers>;
  /** 启动自适应追踪止损所需的最小 R 倍数（例如 1.5 或 2.5）。 */
  trailingStartR: number;
  /** 自适应追踪止损的 ATR15m 倍数（例如 2.0 或 3.0）。 */
  trailingAtrMultiple: number;
  /** 追踪止损的最小价格回撤底线（%，例如 2.5 或 3.5）。 */
  trailingFloorPct: number;
  /** MAE 硬线相对初始止损距离的倍数（例如 0.95 表示比 SL 更紧 5%；2.0 表示 2×SL 灾难线；0 表示关闭）。 */
  maeMultipleOfSl: number;
  /** 论点时间止损小时数（到期仍 < timeStopMinProgressR 则离场；0 表示关闭）。 */
  timeStopHours: number;
  /** 时间止损到期时要求的最低 R 进展（默认 0.3）。 */
  timeStopMinProgressR?: number;
  /** 双边往返手续费率（小数，默认 0.001 = 0.10%，单边 0.05%）。 */
  roundTripFeeRate: number;
  /** 初始账户净值（USDT，例如 50 或 1000）。 */
  initialEquity: number;
  /** 最大允许杠杆上限（例如 10 或 20）。 */
  maxLeverage: number;
  /** 单边模拟滑点（bps，默认 3 = 0.03%）。 */
  slippageBps?: number;
  /** 可选：真实 `STOP_MARKET` 止损不利滑点（bps；实盘实测均值 21.6 bps，缺省沿用 `slippageBps` 兼容既有单测）。 */
  stopSlippageBps?: number;
  /** 最大同时持仓数（缺省取 `MANAGED_RISK_PROFILES[baseProfile].maxPositions`）。 */
  maxPositions?: number;
  /** 初始结构止损 ATR15m 倍数（默认 2.0）。 */
  stopLossAtrMultiple?: number;
  /** 初始止盈目标相对初始止损的 R 倍数（默认 3.5）。 */
  takeProfitRMultiple?: number;
  /** 同一标的平仓后的冷却 15m K 线数（默认 4 根 = 1h）。 */
  reentryCooldownBars?: number;
  /** 可选：盈利平仓后的分层再入冷却 15m K 线数（缺省等于 `reentryCooldownBars`）。 */
  profitReentryCooldownBars?: number;
  /** 入场撮合模式：`'auto'`（强关注市价 / 观察档 Maker 回踩限价）或 `'market'`（全达标市价，便于分档审计）。 */
  entryMode?: 'auto' | 'market';
  /** 指标预热所需的最小 15m K 线根数（默认 64）。 */
  warmupBars15m?: number;
  /** 可选覆盖全标的最小名义价值（USDT），用于特定小资金压力测试。 */
  minNotionalOverride?: number;
  /** 是否在结果中记录逐 bar 评分与决策轨迹（默认 false，单元测试可开启做前视偏差逐 bar 校验）。 */
  recordTrace?: boolean;
  /** 可选：启用逐仓保守强平线模拟（维持保证金缓冲 0.5%；默认 false 保持旧测试 100% 兼容）。 */
  simulateLiquidation?: boolean;
  /** 可选：Switch A 强平距相对初始止损距最小倍数护栏（如 2.5 表示 liqDist ≥ 2.5×SL，自动降杠杆；默认关闭）。 */
  minLiqToSlMultiple?: number;
  /** 可选：启用日亏 / 总回撤硬熔断模拟（默认 false 保持旧测试兼容）。 */
  enableCircuitBreaker?: boolean;
  /** 可选：启用熔断时的日亏熔断上限 %（缺省取 `MANAGED_RISK_PROFILES[baseProfile].maxDailyLossPercent`）。 */
  maxDailyLossPercent?: number;
  /** 可选：启用熔断时的总回撤熔断上限 %（缺省取 `MANAGED_RISK_PROFILES[baseProfile].maxTotalDrawdownPercent`）。 */
  maxTotalDrawdownPercent?: number;
  /** 可选：止盈 TP 改按 Maker 挂单费率（默认 2bps）结算以对比 Taker 5bps 真实摩擦（默认 false）。 */
  makerTakeProfit?: boolean;
  /** 可选：单边 Maker 费率（小数，默认 0.0002 = 2bps；仅 `makerTakeProfit` 启用时对 TP 出场生效）。 */
  makerFeeRate?: number;
  /** 可选：BTC 4h 宏观 Regime 门控（严格零前视按已收盘 BTC 4h EMA20/EMA50 判别；默认 `'off'`）。 */
  btcMacroRegimeMode?: BtcMacroRegimeMode;
  /** 可选：按 BTC 4h Regime 自适应切换 Stage 1.5 阶梯锁利（震荡市 1.55R→0.45R，趋势市保留 1.80R→0.60R；默认 false）。 */
  regimeAdaptiveProfitLock?: boolean;
  /** 可选：因果预热起点之后才开始开仓与记账的评测起始时间（ms，供 WFO 各折零冷启动使用）。 */
  evaluationStartTime?: number;
  /** 可选：评测截止时间（ms，严格截断未来数据）。 */
  evaluationEndTime?: number;
  /** 可选：启用 AI500 v3 全量链路（传入 btcRegime + 顺向 headroomToWallAtr + wallBlocked 拦截 + 四原型 qualified 准入 + 多原型排序；默认 false 保持旧回放逐字节兼容）。 */
  enableAi500V3?: boolean;
  /** 可选：启用 AI500 v3 时的筹码墙最小成交额占比门槛（默认 `AI500_MIN_WALL_VOLUME_SHARE` = 0.05，与生产对齐；传 `0` 可做消融）。 */
  minWallVolumeShare?: number;
  /** 可选（止血 B 回放开关）：硬拦截 `archetype === 'none' | 'compression'` 纯高分追高入场（默认 false 保持旧单测逐字节兼容）。 */
  blockNonTradableArchetypes?: boolean;
  /** 可选：仅在 BTC `range_chop` 震荡态下硬拦截 `none`/`compression`，趋势态放行强动量延续（用于消融对照）。 */
  blockNonTradableInChopOnly?: boolean;
  /** 可选：启用 AI500 v3 时仍要求 `score >= effectiveMinScore`（不放行 `<75` 观察档原型，用于消融对照）。 */
  requireMinScoreEvenIfQualified?: boolean;
  /** 可选：自定义 AI500 6 维因子权重（用于前瞻 Rank-IC 权重消融）。 */
  ai500Weights?: Partial<Ai500Weights>;
  /** 可选：BTC 4h `range_chop` 震荡态下的风险预算缩放（如 0.5 / 0.6；默认 1.0）。 */
  chopRiskScale?: number;
  /** 可选：BTC 4h `range_chop` 震荡态下的最大并发持仓数上限（如 1；缺省沿用 maxPositions）。 */
  chopMaxPositions?: number;
  /** 可选：BTC 4h `range_chop` 震荡态下的止盈 R 倍数覆盖（如 2.2；缺省沿用 takeProfitRMultiple）。 */
  chopTakeProfitRMultiple?: number;
  /** 可选：同方向（全部多头或全部空头）最大并发持仓数上限（如 1 表示最多 1 多 + 1 空，彻底杜绝同向高相关山寨堆叠）。 */
  maxSameSidePositions?: number;
  /** 可选（P0-3 验证）：保本/阶梯锁利新止损距现价的最小 ATR15m 呼吸空间（如 1.2；默认关闭）。 */
  minBreakevenBreathingAtr?: number;
  /** 可选：单标的 15m ATR% 上限（例如 2.0 / 2.5，过滤极端失控暴动币；默认关闭）。 */
  maxAtr15mPct?: number;
  /** 可选：BTC 4h `range_chop` 震荡态下跳过 `ignition` 放量追破原型（防假突破套牢；默认 false）。 */
  blockIgnitionInChop?: boolean;
  /** 可选（Phase 4 离线实验，默认 undefined = 1.0 关闭）：BTC 4h 处于 `range_chop` 且 `efficiencyRatio < 0.25` 时的单笔风险预算缩放 `(0, 1]`。 */
  rangeChopRiskScale?: number;
  /** 可选（Phase 4 离线实验，默认 undefined 关闭）：BTC 4h 处于 `range_chop` 且 `efficiencyRatio < 0.25` 时的最大并发持仓数上限（如 1）。 */
  rangeChopMaxPositions?: number;
  /** 可选（Phase 4 离线实验，默认 undefined = 1.0 关闭）：同方向已有 ≥1 个持仓且滚动 48 根 15m 收益 Pearson 相关性 `r >= threshold` 时的候选单笔风险预算缩放 `(0, 1]`。 */
  sameSideCorrelationScale?: number;
  /** 可选（Phase 4 离线实验，默认 `0.70`）：触发 `sameSideCorrelationScale` 的同向 48 根 15m 收益 Pearson 相关系数阈值。 */
  sameSideCorrelationThreshold?: number;
  /** 可选：单仓最大名义价值占权益倍数（如 `1.8`，90d 4 宇宙 WFO 4/4 胜；省略时不改变旧合成单测）。 */
  maxSingleNotionalRatio?: number;
  /** 可选：初始止损最小百分比地板（默认 `0.9`；生产 WFO 对齐 `MANAGED_RISK_PROFILES[tier].minInitialStopPct`）。 */
  minStopLossPct?: number;
  /** 可选：初始止损硬上限（%）；超过上限跳过入场，复现真实 `RiskEngine` 硬拦截（0 表示关闭；缺省 6.0%）。 */
  maxInitialStopPct?: number;
  /** 可选：保本移损绝对价格涨幅兜底（%），透传 `shouldMoveStopToBreakeven`。 */
  maxBreakevenPriceMovePct?: number;
  /** 可选：保本仓解锁的无风险奖励槽上限，透传 `RiskEngine.managedGuard.freeRollBonusSlots`。 */
  freeRollBonusSlots?: number;
  /** 可选：同方向连续实质止损冷却笔数与时长（分钟），与生产 `computeSameDirectionLossCooldown` 1:1 对齐；默认关闭保持旧测试兼容。 */
  sameDirectionLossCooldownStreak?: number;
  sameDirectionLossCooldownMinutes?: number;
  /** 可选：对齐 `decider.ts` 近端筹码峰 POC 禁设带外推 +0.15% 缓冲（默认 false 保持旧测试兼容）。 */
  enablePocStopGuard?: boolean;
  /** 可选：启用 Sweep 反转剧本（严格零前视，默认 false）。 */
  enableSweepReversion?: boolean;
  /** 可选：启用全市场格局识别器 V2（严格零前视，默认 false）。 */
  useRegimeV2?: boolean;
}

/** @public 平仓原因枚举（对外报告与测试断言复用）。 */
export type ReplayCloseReason =
  | 'stop_loss'
  | 'breakeven_stop'
  | 'trailing_stop'
  | 'take_profit'
  | 'mae_stop'
  | 'time_stop'
  | 'liquidation'
  | 'end_of_data';

export interface ReplayTrade {
  id: number;
  symbol: string;
  side: PositionSide;
  entryType: 'market' | 'limit';
  entryBarIndex: number;
  exitBarIndex: number;
  entryTime: number;
  exitTime: number;
  holdingHours: number;
  entryPrice: number;
  exitPrice: number;
  initialStopLoss: number;
  finalStopLoss: number;
  takeProfit: number | null;
  quantity: number;
  leverage: number;
  notionalUsd: number;
  /** 毛盈亏（扣手续费前，已含模拟滑点）。 */
  grossPnl: number;
  /** 双边手续费合计（entryFee + exitFee）。 */
  fee: number;
  /** 持仓期间跨 8h 结算点累计资金费（交易所口径：支出为负、收入为正；未传 fundingSeries 时为 0）。 */
  fundingFee: number;
  /** 净盈亏（严格等于 `grossPnl - fee + fundingFee`）。 */
  netPnl: number;
  /** 净 R 倍数（`netPnl / initialRiskUsd`）。 */
  rMultiple: number;
  /** 入场时 AI500 综合分（0–100）。 */
  entryScore: number;
  /** 入场时 AI500 标准分档（strong ≥ 75 / watch 65–74 / skip < 65）。 */
  entryTier: RadarTier;
  /** 可选：启用 AI500 v3 时记录入场主导机会原型。 */
  entryArchetype?: Ai500Archetype;
  /** 可选：启用 AI500 v3 时记录入场原型契合分。 */
  entryArchetypeScore?: number;
  /** 可选：区分趋势主剧本与震荡扫损回收剧本（缺省为 `'trend'`）。 */
  playbook?: 'trend' | 'sweep_reversion';
  closeReason: ReplayCloseReason;
}

export interface ReplayEquityPoint {
  time: number;
  equity: number;
  drawdownPct: number;
}

export interface ReplayBarTraceEntry {
  barIndex: number;
  time: number;
  symbol: string;
  score: number;
  tier: RadarTier;
  bias: Ai500Candidate['bias'];
  action: 'entered_market' | 'placed_limit' | 'skipped' | 'rejected';
  reason?: string;
  oiChange1hPct?: number | null;
  oiChange4hPct?: number | null;
  fundingRate?: number | null;
  btcMacroRegime?: BtcMacroRegimeState['regime'];
  archetype?: Ai500Archetype;
  archetypeScore?: number;
  wallBlocked?: boolean;
  qualified?: boolean;
  headroomToWallAtr?: number | null;
}

export interface TierAuditBucket {
  tier: RadarTier;
  label: string;
  trades: number;
  wins: number;
  winRatePct: number;
  avgR: number;
  profitFactor: number;
  netPnl: number;
  totalFees: number;
}

export interface Ai500MonotonicityAudit {
  buckets: Record<RadarTier, TierAuditBucket>;
  status: 'monotonic_positive' | 'inverted' | 'mixed' | 'insufficient';
  summary: string;
}

export interface ReplayReport {
  profileId: string;
  profileName: string;
  config: ReplayProfileConfig;
  initialEquity: number;
  finalEquity: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  grossProfit: number;
  grossLoss: number;
  totalFees: number;
  /** 全周期资金费净现金流合计（交易所口径：支出为负、收入为正）。 */
  totalFundingFee: number;
  /** 手续费占总毛利比例（`grossProfit > 0 ? totalFees / grossProfit : 0`）。 */
  feeToGrossProfitRatio: number;
  totalNetPnl: number;
  /** 净盈亏口径 Profit Factor（`netProfit / netLoss`；无亏损且有盈利时为 Infinity）。 */
  profitFactor: number;
  avgR: number;
  avgHoldingHours: number;
  /** 逐仓强平触发次数（仅 `simulateLiquidation: true` 时可能 > 0）。 */
  liquidationCount: number;
  /** 日亏熔断触发的北京时间自然日数（UTC+8，与生产 `realizedPnlToday` 日界一致）。 */
  circuitBreakerTriggeredDays: number;
  /** 是否触发了总回撤硬熔断停机。 */
  totalDrawdownHalted: boolean;
  closeReasonCounts: Record<ReplayCloseReason, number>;
  tierAudit: Ai500MonotonicityAudit;
  trades: ReplayTrade[];
  equityCurve: ReplayEquityPoint[];
  trace?: ReplayBarTraceEntry[];
}

export interface DeflatedSharpeStats {
  /** 观测到的单期（未年化）Sharpe。 */
  sharpePerPeriod: number;
  /** 多重比较零假设下 K 次试验期望最大单期 Sharpe 门槛 SR0。 */
  thresholdSharpePerPeriod: number;
  /** 有效收益样本数 N。 */
  samples: number;
  /** 多重比较试验变体数 K。 */
  trials: number;
  /** 收益分布偏度 γ3。 */
  skew: number;
  /** 收益分布峰度 γ4（正态分布 = 3）。 */
  kurtosis: number;
  /** 单期 Sharpe 标准误 SE(SR)（已含 1/√(N-1)）。 */
  seSharpe: number;
  /** 标准化检验统计量 z = (SR - SR0) / SE(SR)。 */
  zScore: number;
  /** Bailey & López de Prado (2014) Deflated Sharpe Ratio（0–1 概率，≥0.95 显著）。 */
  dsr: number;
}

export interface WalkForwardOptions {
  /** 滚动 OOS 折数（默认 3 折）。 */
  folds?: number;
  /** 多重比较校正的试验变体总数 K（默认 1）。 */
  trials?: number;
  /** 可选显式指定 OOS 评测起点时间戳（ms；缺省在初始 warmup 后启动）。 */
  oosStartTime?: number;
  /** 可选显式指定 OOS 评测终点时间戳（ms；缺省取末根 bar）。 */
  oosEndTime?: number;
}

export interface WalkForwardAsyncOptions extends WalkForwardOptions {
  /** 可选：每完成一折后回调（供服务端 WFO 任务按折更新进度）。 */
  onFoldComplete?: (completedFolds: number, totalFolds: number) => void;
}

export interface WalkForwardFoldReport {
  foldIndex: number;
  startTime: number;
  endTime: number;
  days: number;
  totalReturnPct: number;
  annualizedReturnPct: number;
  maxDrawdownPct: number;
  calmar: number;
  sharpe: number;
  totalTrades: number;
  winRatePct: number;
  profitFactor: number;
  avgR: number;
  tStat: number;
  totalFees: number;
  totalFundingFee: number;
  liquidationCount: number;
  dailyReturns: number[];
  report: ReplayReport;
}

export interface WalkForwardReplayResult {
  profileId: string;
  profileName: string;
  config: ReplayProfileConfig;
  trials: number;
  folds: WalkForwardFoldReport[];
  totalDays: number;
  compoundedReturnPct: number;
  meanFoldReturnPct: number;
  positiveFolds: number;
  annualizedReturnPct: number;
  stitchedMaxDrawdownPct: number;
  worstFoldMaxDrawdownPct: number;
  calmar: number;
  sharpe: number;
  totalTrades: number;
  winRatePct: number;
  profitFactor: number;
  avgR: number;
  tStat: number;
  dsr: number;
  dsrDetails: DeflatedSharpeStats;
  totalFees: number;
  totalFundingFee: number;
  liquidationCount: number;
}

export interface ReplayComparisonResult {
  datasetLabel: string;
  symbols: string[];
  barCount: number;
  startTime: number | null;
  endTime: number | null;
  reports: ReplayReport[];
  bestByReturn: string | null;
  bestByProfitFactor: string | null;
  lowestDrawdown: string | null;
}

/* -------------------------------------------------------------------------- */
/*  Internal State Types                                                       */
/* -------------------------------------------------------------------------- */

interface OpenSimPosition {
  id: number;
  symbol: string;
  side: PositionSide;
  entryType: 'market' | 'limit';
  entryBarIndex: number;
  entryTime: number;
  entryPrice: number;
  initialStopLoss: number;
  stopLoss: number;
  takeProfit: number | null;
  stopStage: 'initial' | 'breakeven' | 'trailing';
  maePrice: number | null;
  liquidationPrice: number | null;
  quantity: number;
  leverage: number;
  notionalUsd: number;
  marginUsed: number;
  entryFee: number;
  accumulatedFundingFee: number;
  nextFundingIdx: number;
  entryScore: number;
  entryTier: RadarTier;
  entryArchetype?: Ai500Archetype;
  entryArchetypeScore?: number;
  playbook?: 'trend' | 'sweep_reversion';
  timeStopHoursOverride?: number;
  peakPnlPercent: number;
}

interface PendingLimitOrder {
  symbol: string;
  side: PositionSide;
  limitPrice: number;
  stopLoss: number;
  takeProfit: number | null;
  quantity: number;
  leverage: number;
  notionalUsd: number;
  marginUsed: number;
  entryScore: number;
  entryTier: RadarTier;
  entryArchetype?: Ai500Archetype;
  entryArchetypeScore?: number;
  placedBarIndex: number;
  expiresAtTime: number;
}

/* -------------------------------------------------------------------------- */
/*  Constants & Preset Profiles                                                */
/* -------------------------------------------------------------------------- */

const FIFTEEN_MIN_MS = 15 * 60_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const LOOKBACK_15M = 96;
const LOOKBACK_4H = 60;
const LOOKBACK_4H_MACRO = 80;
const PENDING_LIMIT_TIMEOUT_MS = 45 * 60_000;
const ISOLATED_MMR = 0.005;
const DEFAULT_MAKER_FEE_RATE = 0.0002;
const EULER_GAMMA = 0.5772156649015329;
export const RANGE_CHOP_LOW_ER_THRESHOLD = 0.25;
export const DEFAULT_SAME_SIDE_CORR_THRESHOLD = 0.7;
export const SAME_SIDE_CORR_WINDOW_BARS = 48;
/** 真实 `STOP_MARKET` 止损不利滑点参考档（bps；实盘实测均值 21.6 bps，WFO 对比取 20 bps）。 */
export const REALISTIC_STOP_SLIPPAGE_BPS = 20;
const SAME_SIDE_CORR_MIN_SAMPLES = 12;

/**
 * 构建默认对比参数组：覆盖「旧保守 2% / 紧保本 / 0.95×SL MAE」vs
 * 「新平衡」vs「新进取」vs「AI500 全档位单调性审计」。
 * 其中 `v2_balanced` / `v2_aggressive` 直接从 `MANAGED_RISK_PROFILES` 读取现行生产参数并遵守 `ADR-0006` L60。
 */
export function buildDefaultReplayProfiles(initialEquity = 50): ReplayProfileConfig[] {
  const bal = MANAGED_RISK_PROFILES.balanced;
  const agg = MANAGED_RISK_PROFILES.aggressive;
  return [
    {
      id: 'legacy_conservative',
      name: '旧保守 (2%风险/观察65+/1R保本/0.95xMAE)',
      baseProfile: 'balanced',
      riskPerTradePercent: 2.0,
      maxDirectionalRiskPercent: 3.0,
      minScoreThreshold: 65,
      allowWatchTier: true,
      breakevenTriggerR: 1.0,
      minBreakevenPriceMovePct: 1.5,
      breakevenFeeBufferPct: 0.12,
      trailingStartR: 1.5,
      trailingAtrMultiple: 2.0,
      trailingFloorPct: 2.5,
      maeMultipleOfSl: 0.95,
      timeStopHours: 8,
      timeStopMinProgressR: 0.3,
      roundTripFeeRate: 0.001,
      initialEquity,
      maxLeverage: 10,
      slippageBps: 3,
      entryMode: 'auto',
    },
    {
      id: 'v2_balanced',
      name: `平衡档 (${bal.riskPerTradePercent}%风险/单仓≤${bal.maxSingleNotionalEquityRatio}×/止损${bal.minInitialStopPct}-${bal.maxInitialStopPct}%/1.2×ATR呼吸/CPPI/AI500v3)`,
      baseProfile: 'balanced',
      maxPositions: bal.maxPositions,
      riskPerTradePercent: bal.riskPerTradePercent,
      maxDirectionalRiskPercent: bal.maxDirectionalRiskPercent,
      maxSingleNotionalRatio: bal.maxSingleNotionalEquityRatio,
      minStopLossPct: bal.minInitialStopPct,
      maxInitialStopPct: bal.maxInitialStopPct,
      minScoreThreshold: AI500_DEFAULTS.strongThreshold,
      allowWatchTier: false,
      breakevenTriggerR: bal.breakevenTriggerR,
      minBreakevenPriceMovePct: 1.5,
      maxBreakevenPriceMovePct: bal.maxBreakevenPriceMovePct,
      breakevenFeeBufferPct: 0.12,
      profitLockTriggerR: 1.8,
      profitLockFloorR: 0.6,
      trailingStartR: bal.trailingStartR,
      trailingAtrMultiple: bal.trailingAtrMultiple,
      trailingFloorPct: bal.trailingFloorPct,
      maeMultipleOfSl: 2.0,
      timeStopHours: 16,
      timeStopMinProgressR: 0.3,
      minBreakevenBreathingAtr: 1.2,
      freeRollBonusSlots: bal.freeRollBonusSlots,
      reentryCooldownBars: Math.round(bal.reentryCooldownMinutes / 15),
      enableAi500V3: true,
      requireMinScoreEvenIfQualified: false,
      btcMacroRegimeMode: 'block_counter',
      makerTakeProfit: true,
      simulateLiquidation: true,
      enableCircuitBreaker: true,
      maxDailyLossPercent: bal.maxDailyLossPercent,
      maxTotalDrawdownPercent: bal.maxTotalDrawdownPercent,
      enableDynamicDrawdownThrottle: true,
      roundTripFeeRate: 0.001,
      initialEquity,
      maxLeverage: bal.altcoinMaxLeverage,
      slippageBps: 3,
      entryMode: 'market',
    },
    {
      id: 'v2_aggressive',
      name: `进取档 (${agg.riskPerTradePercent}%风险/单仓≤${agg.maxSingleNotionalEquityRatio}×/止损${agg.minInitialStopPct}-${agg.maxInitialStopPct}%/保本+${agg.freeRollBonusSlots}槽/1.0×ATR呼吸/CPPI/AI500v3)`,
      baseProfile: 'aggressive',
      maxPositions: agg.maxPositions,
      riskPerTradePercent: agg.riskPerTradePercent,
      maxDirectionalRiskPercent: agg.maxDirectionalRiskPercent,
      maxSingleNotionalRatio: agg.maxSingleNotionalEquityRatio,
      minStopLossPct: agg.minInitialStopPct,
      maxInitialStopPct: agg.maxInitialStopPct,
      minScoreThreshold: AI500_DEFAULTS.strongThreshold,
      allowWatchTier: false,
      breakevenTriggerR: agg.breakevenTriggerR,
      minBreakevenPriceMovePct: 1.5,
      maxBreakevenPriceMovePct: agg.maxBreakevenPriceMovePct,
      breakevenFeeBufferPct: 0.12,
      profitLockTriggerR: 1.8,
      profitLockFloorR: 0.6,
      trailingStartR: agg.trailingStartR,
      trailingAtrMultiple: agg.trailingAtrMultiple,
      trailingFloorPct: agg.trailingFloorPct,
      maeMultipleOfSl: 2.0,
      timeStopHours: 24,
      timeStopMinProgressR: 0.25,
      minBreakevenBreathingAtr: 1.0,
      freeRollBonusSlots: agg.freeRollBonusSlots,
      reentryCooldownBars: Math.round(agg.reentryCooldownMinutes / 15),
      enableAi500V3: true,
      requireMinScoreEvenIfQualified: false,
      btcMacroRegimeMode: 'block_counter',
      makerTakeProfit: true,
      simulateLiquidation: true,
      enableCircuitBreaker: true,
      maxDailyLossPercent: agg.maxDailyLossPercent,
      maxTotalDrawdownPercent: agg.maxTotalDrawdownPercent,
      enableDynamicDrawdownThrottle: true,
      roundTripFeeRate: 0.001,
      initialEquity,
      maxLeverage: agg.altcoinMaxLeverage,
      slippageBps: 3,
      entryMode: 'market',
    },
    {
      id: 'ai500_all_tiers_audit',
      name: 'AI500全档审计 (强/观察/跳过单调性对照)',
      baseProfile: 'aggressive',
      riskPerTradePercent: 3.5,
      maxDirectionalRiskPercent: 12.0,
      minScoreThreshold: 45,
      allowWatchTier: true,
      breakevenTriggerR: 1.5,
      minBreakevenPriceMovePct: 1.8,
      breakevenFeeBufferPct: 0.12,
      trailingStartR: 2.5,
      trailingAtrMultiple: 3.0,
      trailingFloorPct: 3.5,
      maeMultipleOfSl: 2.0,
      timeStopHours: 24,
      timeStopMinProgressR: 0.25,
      roundTripFeeRate: 0.001,
      initialEquity,
      maxLeverage: 15,
      slippageBps: 3,
      entryMode: 'market',
    },
  ];
}

/* -------------------------------------------------------------------------- */
/*  Pure Helper Functions (Zero Look-Ahead)                                    */
/* -------------------------------------------------------------------------- */

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function pearsonFromPairs(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n < 2 || n !== ys.length) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i]!;
    sumY += ys[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  if (!(varX > 1e-24) || !(varY > 1e-24)) return null;
  const denom = Math.sqrt(varX * varY);
  if (!(denom > 0) || !Number.isFinite(denom)) return null;
  return clamp(cov / denom, -1, 1);
}

/**
 * 计算两列 15m 已收盘 K 线在 `<= maxCloseTime` 窗口内的滚动简单收益率 Pearson 相关系数（严格零前视）。
 *
 * - 按 `closeTime` 精确对齐 `seriesA` 末尾 `windowReturns`（默认 48）个相邻收盘区间；
 * - 任一侧缺少对齐 bar、价格非正、有效样本数 `< minSamples`（默认 12）或收益方差近零时返回 `null`。
 */
export function computeTrailingReturnCorrelation(
  seriesA: readonly Kline[],
  seriesB: readonly Kline[],
  options: {
    windowReturns?: number;
    minSamples?: number;
    maxCloseTime?: number;
  } = {},
): number | null {
  const windowReturns = Math.max(2, Math.floor(options.windowReturns ?? SAME_SIDE_CORR_WINDOW_BARS));
  const minSamples = Math.max(2, Math.floor(options.minSamples ?? SAME_SIDE_CORR_MIN_SAMPLES));
  const maxCloseTime = options.maxCloseTime;

  let endIdxA = seriesA.length - 1;
  if (maxCloseTime !== undefined) {
    while (endIdxA >= 0 && seriesA[endIdxA]!.closeTime > maxCloseTime) {
      endIdxA -= 1;
    }
  }
  if (endIdxA < 1) return null;

  const indexByCloseB = new Map<number, number>();
  for (let i = 0; i < seriesB.length; i += 1) {
    const ct = seriesB[i]!.closeTime;
    if (maxCloseTime !== undefined && ct > maxCloseTime) break;
    indexByCloseB.set(ct, i);
  }

  const startIdxA = Math.max(1, endIdxA - windowReturns + 1);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let j = startIdxA; j <= endIdxA; j += 1) {
    const currA = seriesA[j]!;
    const prevA = seriesA[j - 1]!;
    if (!(prevA.close > 0) || !(currA.close > 0)) continue;
    const idxBCurr = indexByCloseB.get(currA.closeTime);
    const idxBPrev = indexByCloseB.get(prevA.closeTime);
    if (idxBCurr === undefined || idxBPrev === undefined) continue;
    const currB = seriesB[idxBCurr]!;
    const prevB = seriesB[idxBPrev]!;
    if (!(prevB.close > 0) || !(currB.close > 0)) continue;
    const retA = (currA.close - prevA.close) / prevA.close;
    const retB = (currB.close - prevB.close) / prevB.close;
    if (Number.isFinite(retA) && Number.isFinite(retB)) {
      xs.push(retA);
      ys.push(retB);
    }
  }

  if (xs.length < minSamples) return null;
  return pearsonFromPairs(xs, ys);
}

function beijingDayIndex(timestampMs: number): number {
  return Math.floor((timestampMs + BEIJING_OFFSET_MS) / 86_400_000);
}

/**
 * 将已收盘 15m K 线（仅含 `0..i`）严格无前视地聚合成已收盘 4h K 线（每满 16 根成 1 根）。
 *
 * 从头正向每 16 根切块，保证第 `k` 根 4h K 线仅依赖 `[16k .. 16k+15]`，
 * 追加未来 15m K 线绝不改变历史任何已生成 4h K 线（杜绝反推对齐导致的前视泄漏）。
 */
export function aggregate15mTo4hClosed(klines15mUpToNow: readonly Kline[]): Kline[] {
  const fullChunks = Math.floor(klines15mUpToNow.length / 16);
  if (fullChunks <= 0) return [];
  const out: Kline[] = [];
  for (let c = 0; c < fullChunks; c += 1) {
    const start = c * 16;
    const first = klines15mUpToNow[start]!;
    const endBar = klines15mUpToNow[start + 15]!;
    let high = first.high;
    let low = first.low;
    let volume = 0;
    let quoteVolume = 0;
    let trades = 0;
    let takerBuyBase = 0;
    let takerBuyQuote = 0;
    for (let j = start; j < start + 16; j += 1) {
      const k = klines15mUpToNow[j]!;
      if (k.high > high) high = k.high;
      if (k.low < low) low = k.low;
      volume += k.volume;
      quoteVolume += k.quoteVolume;
      trades += k.trades;
      takerBuyBase += k.takerBuyBase;
      takerBuyQuote += k.takerBuyQuote;
    }
    out.push({
      openTime: first.openTime,
      closeTime: endBar.closeTime,
      open: first.open,
      high,
      low,
      close: endBar.close,
      volume,
      quoteVolume,
      trades,
      takerBuyBase,
      takerBuyQuote,
    });
  }
  return out;
}

function defaultMinNotionalOf(symbol: string): number {
  const upper = symbol.toUpperCase();
  if (upper === 'BTCUSDT') return 50;
  if (upper === 'ETHUSDT') return 20;
  return 5;
}

function defaultStepSizeFor(price: number): number {
  if (price >= 10_000) return 0.001;
  if (price >= 500) return 0.001;
  if (price >= 50) return 0.01;
  if (price >= 1) return 0.1;
  if (price >= 0.05) return 1;
  return 10;
}

function floorToStep(rawQty: number, step: number): number {
  if (!(rawQty > 0) || !(step > 0)) return 0;
  const units = Math.floor((rawQty + 1e-12) / step);
  return Number((units * step).toPrecision(12));
}

function bumpOneStep(qty: number, step: number): number {
  if (!(step > 0)) return qty;
  return Number((qty + step).toPrecision(12));
}

function buildStrategyConfigForProfile(profile: ReplayProfileConfig): StrategyConfig {
  const baseId: ManagedRiskProfileId = profile.baseProfile ?? 'balanced';
  const base = unboundedAiManagedConfig(baseId);
  const spec = MANAGED_RISK_PROFILES[baseId];
  const maxLev = clamp(Math.round(profile.maxLeverage), 1, 125);
  const maxPositions = Math.max(1, Math.round(profile.maxPositions ?? spec.maxPositions));

  return {
    ...base,
    name: profile.name,
    riskControl: {
      ...base.riskControl,
      maxPositions,
      btcEthMaxLeverage: maxLev,
      altcoinMaxLeverage: maxLev,
      defaultLeverage: Math.min(base.riskControl.defaultLeverage, maxLev),
      btcEthMaxPositionValueRatio: Math.max(spec.btcEthMaxPositionValueRatio, maxLev),
      altcoinMaxPositionValueRatio: Math.max(spec.altcoinMaxPositionValueRatio, Math.min(maxLev, 12)),
      maxMarginUsage: spec.maxMarginUsage,
      minPositionSize: profile.minNotionalOverride ?? 5,
      minRiskRewardRatio: 1.5,
      minConfidence: 0,
      riskPerTradePercent: clamp(profile.riskPerTradePercent, 0.1, 20),
      marginBasedLimit: false,
      requireStopLoss: true,
      requireTakeProfit: false,
      minStopLossFeeMultiple: 3,
      breakevenTriggerPercent: profile.breakevenTriggerR > 0 ? 5 : 0,
      trailingStopPercent: Math.max(0, profile.trailingFloorPct),
      fallbackRoundTripFeeRate: Math.max(0, profile.roundTripFeeRate),
    },
    drawdownGuard: {
      ...base.drawdownGuard,
      enabled: false,
    },
    throttle: {
      ...base.throttle,
      minHoldMinutes: 0,
      maxEntriesPerCycle: maxPositions,
      maxEntriesPerHour: Math.max(12, maxPositions * 2),
    },
    circuitBreaker: {
      ...base.circuitBreaker,
      maxDailyLossPercent: 0,
      maxTotalDrawdownPercent: 0,
    },
  };
}

function buildMinimalSnapshot(
  symbol: string,
  visible15m: readonly Kline[],
  price: number,
  config: StrategyConfig,
): MarketSnapshot {
  const slice = visible15m.slice(-60);
  const tf15 = computeTimeframeIndicators('15m', [...slice], config.indicators);
  const last96 = visible15m.slice(-96);
  const quoteVolume24h = last96.reduce((s, k) => s + k.quoteVolume, 0);
  const high24h = last96.length > 0 ? Math.max(...last96.map((k) => k.high)) : price;
  const low24h = last96.length > 0 ? Math.min(...last96.map((k) => k.low)) : price;
  const change24h = computeReturnPct(visible15m, Math.min(96, Math.max(1, visible15m.length - 1)));

  return {
    symbol,
    sources: ['backtest'],
    price,
    quoteVolume24h,
    priceChangePercent24h: change24h,
    high24h,
    low24h,
    primary: tf15,
    isMajor: isMajorSymbol(symbol),
    timeframes: [tf15],
    derivatives: {
      openInterest: null,
      openInterestUsd: null,
      openInterestAvg: null,
      openInterestChangePercent: {},
      fundingRate: null,
      nextFundingTime: null,
      markPrice: price,
      indexPrice: price,
    },
    quant: null,
  };
}

function toPositionView(pos: OpenSimPosition, markPrice: number): PositionView {
  const grossUnrealized =
    pos.side === 'long'
      ? (markPrice - pos.entryPrice) * pos.quantity
      : (pos.entryPrice - markPrice) * pos.quantity;
  const roePct = pos.marginUsed > 0 ? (grossUnrealized / pos.marginUsed) * 100 : 0;

  return {
    id: pos.id,
    traderId: 0,
    symbol: pos.symbol,
    side: pos.side,
    quantity: pos.quantity,
    entryPrice: pos.entryPrice,
    markPrice,
    leverage: pos.leverage,
    liquidationPrice: pos.liquidationPrice,
    unrealizedPnl: grossUnrealized,
    unrealizedPnlPercent: roePct,
    peakPnlPercent: Math.max(pos.peakPnlPercent, roePct),
    marginUsed: pos.marginUsed,
    notional: pos.quantity * markPrice,
    stopLoss: pos.stopLoss,
    takeProfit: pos.takeProfit,
    openedAt: new Date(pos.entryTime).toISOString(),
    openReasoning: `ai500=${pos.entryScore}(${pos.entryTier})`,
  };
}

/**
 * 基于已收盘 K 线、ATR15m 与筹码结构（Volume Profile）推导结构化止损与止盈目标。
 * 纯函数、零前视。
 */
function deriveStructuralLevels(input: {
  side: PositionSide;
  entryPrice: number;
  atr15m: number;
  volumeProfile: VolumeProfileResult | null;
  profile: ReplayProfileConfig;
}): { stopLoss: number; takeProfit: number } {
  const { side, entryPrice, atr15m, volumeProfile, profile } = input;
  const isLong = side === 'long';
  const slAtrMult = profile.stopLossAtrMultiple ?? 2.0;
  const tpRMult = Math.max(1.6, profile.takeProfitRMultiple ?? 3.5);

  // 下限 ≥ max(minStopLossPct, 4×双边手续费) 以确保覆盖成本并通过风控 §6b
  const configuredMinSl =
    profile.minStopLossPct !== undefined && Number.isFinite(profile.minStopLossPct) && profile.minStopLossPct > 0
      ? profile.minStopLossPct
      : 0.9;
  const minSlPct = Math.max(configuredMinSl, profile.roundTripFeeRate * 100 * 4);
  const maxSlPct = Math.max(minSlPct, 6.0);
  const hasExplicitMaxSlCap =
    profile.maxInitialStopPct !== undefined &&
    Number.isFinite(profile.maxInitialStopPct) &&
    profile.maxInitialStopPct > 0;

  const atrSlPct = entryPrice > 0 ? ((atr15m * slAtrMult) / entryPrice) * 100 : 2.0;
  // 显式指定 maxInitialStopPct 时不提前钳制到 6.0%，让超限宽止损真实透传 RiskEngine 硬拦截
  let slPct = hasExplicitMaxSlCap
    ? Math.max(minSlPct, atrSlPct)
    : clamp(atrSlPct, minSlPct, maxSlPct);

  // 若筹码分布给出了合理距离内的支撑/阻力墙，把止损锚在墙外侧 0.25% 防扫损
  if (volumeProfile) {
    const wall = isLong ? volumeProfile.lowerWall : volumeProfile.upperWall;
    if (wall) {
      const wallDistPct = Math.abs(wall.offsetPct) + 0.25;
      if (wallDistPct >= minSlPct && wallDistPct <= maxSlPct) {
        slPct = hasExplicitMaxSlCap
          ? Math.max(minSlPct, (slPct + wallDistPct) / 2)
          : clamp((slPct + wallDistPct) / 2, minSlPct, maxSlPct);
      }
    }
    if (profile.enablePocStopGuard) {
      const poc = volumeProfile.poc;
      const atr15mPct = entryPrice > 0 && atr15m > 0 ? (atr15m / entryPrice) * 100 : 1.0;
      if (typeof poc === 'number' && Number.isFinite(poc) && poc > 0 && entryPrice > 0) {
        const wallProximityPct = Math.min(2.5, Math.max(0.8, atr15mPct));
        const candidateStop = isLong ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
        const tuckedInsideLong = isLong && poc < entryPrice && candidateStop >= poc;
        const tuckedInsideShort = !isLong && poc > entryPrice && candidateStop <= poc;
        if (tuckedInsideLong || tuckedInsideShort) {
          const gapPct = (Math.abs(poc - candidateStop) / entryPrice) * 100;
          if (gapPct <= wallProximityPct) {
            const pocDistPct = (Math.abs(entryPrice - poc) / entryPrice) * 100;
            slPct = Math.max(slPct, pocDistPct + 0.15);
          }
        }
      }
    }
  }

  const slDist = entryPrice * (slPct / 100);
  const stopLoss = isLong ? entryPrice - slDist : entryPrice + slDist;

  let tpDist = slDist * tpRMult;
  if (volumeProfile) {
    const liqTarget = isLong ? volumeProfile.nearestShortLiq : volumeProfile.nearestLongLiq;
    if (liqTarget) {
      const liqDist = Math.abs(liqTarget.price - entryPrice);
      if (liqDist >= slDist * 2.2 && liqDist <= slDist * 5.5) {
        tpDist = Math.max(tpDist, liqDist);
      }
    }
  }

  const rawTp = isLong ? entryPrice + tpDist : entryPrice - tpDist;
  const takeProfit = Math.max(entryPrice * 0.05, rawTp);
  return { stopLoss, takeProfit };
}

function computeMaePrice(
  side: PositionSide,
  entryPrice: number,
  initialStopLoss: number,
  maeMultipleOfSl: number,
): number | null {
  if (!(maeMultipleOfSl > 0) || !Number.isFinite(maeMultipleOfSl)) return null;
  const slDist = Math.abs(entryPrice - initialStopLoss);
  if (!(slDist > 0)) return null;
  const maeDist = slDist * maeMultipleOfSl;
  const price = side === 'long' ? entryPrice - maeDist : entryPrice + maeDist;
  return price > 0 ? price : null;
}

/**
 * 逐仓保守强平价计算（维持保证金缓冲 0.5%，并纳入已结算累计资金费对逐仓保证金的影响）。
 */
function computeIsolatedLiquidationPrice(
  pos: Pick<OpenSimPosition, 'side' | 'entryPrice' | 'leverage' | 'notionalUsd' | 'marginUsed' | 'accumulatedFundingFee'>,
): number {
  const effectiveMargin = Math.max(0, pos.marginUsed + pos.accumulatedFundingFee);
  const marginRatio =
    pos.notionalUsd > 0 ? effectiveMargin / pos.notionalUsd : 1 / Math.max(1, pos.leverage);
  const liqDist = Math.max(0.002, marginRatio - ISOLATED_MMR);
  return pos.side === 'long'
    ? Math.max(1e-12, pos.entryPrice * (1 - liqDist))
    : pos.entryPrice * (1 + liqDist);
}

/**
 * 严格零前视 BTC 4h 宏观 Regime 分类器（基于已收盘 BTC 4h K 线的 EMA20 / EMA50 与 Kaufman 效率比 ER）。
 *   - 样本 ≥ 50 根 4h 时严格采用 `EMA20 / EMA50`；
 *   - 样本在 [12, 49] 时自适应缩短慢快周期以兼容短窗口单测；
 *   - 样本 < 12 返回中性 `range_chop`。
 */
export function classifyBtc4hMacroRegime(closedBtc4h: readonly Kline[]): BtcMacroRegimeState {
  const n = closedBtc4h.length;
  if (n < 12) {
    return {
      regime: 'range_chop',
      trendDirection: 'flat',
      ema20: null,
      ema50: null,
      close: n > 0 ? closedBtc4h[n - 1]!.close : null,
      efficiencyRatio: 0,
    };
  }

  const closes = closedBtc4h.map((k) => k.close);
  const close = closes[n - 1]!;
  const slowPeriod = n >= 50 ? 50 : n;
  const fastPeriod = n >= 50 ? 20 : Math.max(4, Math.floor(slowPeriod * 0.4));

  const ema20 = last(ema(closes, fastPeriod));
  const ema50 = last(ema(closes, slowPeriod));

  const erWindow = Math.min(12, n - 1);
  const netMove = Math.abs(closes[n - 1]! - closes[n - 1 - erWindow]!);
  let pathLen = 0;
  for (let i = n - erWindow; i < n; i += 1) {
    pathLen += Math.abs(closes[i]! - closes[i - 1]!);
  }
  const efficiencyRatio = pathLen > 0 ? clamp(netMove / pathLen, 0, 1) : 0;

  if (ema20 === null || ema50 === null || !(ema50 > 0)) {
    return {
      regime: 'range_chop',
      trendDirection: 'flat',
      ema20,
      ema50,
      close,
      efficiencyRatio: round4(efficiencyRatio),
    };
  }

  const spreadPct = ((ema20 - ema50) / ema50) * 100;
  const isBull =
    ema20 > ema50 &&
    close > ema50 &&
    (close >= ema20 * 0.995 || spreadPct >= 0.8) &&
    (efficiencyRatio >= 0.22 || spreadPct >= 1.2);
  const isBear =
    ema20 < ema50 &&
    close < ema50 &&
    (close <= ema20 * 1.005 || spreadPct <= -0.8) &&
    (efficiencyRatio >= 0.22 || spreadPct <= -1.2);

  if (isBull) {
    return {
      regime: 'bull_trend',
      trendDirection: 'up',
      ema20,
      ema50,
      close,
      efficiencyRatio: round4(efficiencyRatio),
    };
  }
  if (isBear) {
    return {
      regime: 'bear_trend',
      trendDirection: 'down',
      ema20,
      ema50,
      close,
      efficiencyRatio: round4(efficiencyRatio),
    };
  }
  return {
    regime: 'range_chop',
    trendDirection: 'flat',
    ema20,
    ema50,
    close,
    efficiencyRatio: round4(efficiencyRatio),
  };
}

/**
 * 严格零前视查询 barCloseTime 时刻可见的最新 OI 及 1h / 4h OI 变化率（%）。
 * 仅读取 `0 .. lastSeenOiIdx`（全部满足 `timestamp <= barCloseTime`）。
 */
function resolveOiMetricsAt(
  oiSeries: readonly ReplayOiPoint[] | null,
  lastSeenOiIdx: number,
  barCloseTime: number,
): { openInterestUsd: number | null; oiChange1hPct: number | null; oiChange4hPct: number | null } {
  if (!oiSeries || lastSeenOiIdx < 0) {
    return { openInterestUsd: null, oiChange1hPct: null, oiChange4hPct: null };
  }
  const latest = oiSeries[lastSeenOiIdx]!;
  // 若最新 OI 观测早于当前 bar 超过 4 小时（例如 90d 前 60 天未覆盖 OI 窗口），视作缺失不造假
  if (
    !Number.isFinite(latest.openInterestUsd) ||
    latest.openInterestUsd <= 0 ||
    barCloseTime - latest.timestamp > 4 * 3_600_000
  ) {
    return { openInterestUsd: null, oiChange1hPct: null, oiChange4hPct: null };
  }

  const findRef = (targetOffsetMs: number, minOffsetMs: number, maxOffsetMs: number): number | null => {
    const targetTs = latest.timestamp - targetOffsetMs;
    const earliestTs = latest.timestamp - maxOffsetMs;
    const latestTs = latest.timestamp - minOffsetMs;
    let bestVal: number | null = null;
    let bestDiff = Infinity;
    for (let j = lastSeenOiIdx - 1; j >= 0; j -= 1) {
      const pt = oiSeries[j]!;
      if (pt.timestamp < earliestTs) break;
      if (pt.timestamp > latestTs) continue;
      if (!Number.isFinite(pt.openInterestUsd) || pt.openInterestUsd <= 0) continue;
      const diff = Math.abs(pt.timestamp - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestVal = pt.openInterestUsd;
      }
    }
    return bestVal;
  };

  const ref1h = findRef(3_600_000, 45 * 60_000, 2 * 3_600_000);
  const ref4h = findRef(4 * 3_600_000, 3.5 * 3_600_000, 5 * 3_600_000);

  return {
    openInterestUsd: latest.openInterestUsd,
    oiChange1hPct: ref1h !== null ? ((latest.openInterestUsd - ref1h) / ref1h) * 100 : null,
    oiChange4hPct: ref4h !== null ? ((latest.openInterestUsd - ref4h) / ref4h) * 100 : null,
  };
}

/**
 * 保守撮合检查单根 15m K 线对持仓的触发顺序：
 *   0. 若启用 `simulateLiquidation`，先判逐仓保守强平线（跳空直穿或强平线比 SL/MAE 更紧时优先触发强平）；
 *   1. 再判逆向保护（SL / 保本 / 追踪 / MAE），同根既穿 SL 又穿 TP 一律按止损结算；
 *   2. 若 MAE 比 SL 更紧（如旧参数 `0.95×SL`），价格下行/上行先触 MAE 则按 MAE 结算；
 *   3. 再判止盈 TP；
 *   4. 最后判时间止损（收盘价）。
 */
function checkBarExitForPosition(
  pos: OpenSimPosition,
  bar: Kline,
  profile: ReplayProfileConfig,
): { reason: ReplayCloseReason; exitPrice: number } | null {
  const isLong = pos.side === 'long';
  const slip = Math.max(0, profile.slippageBps ?? 3) / 10_000;
  const stopSlip =
    profile.stopSlippageBps !== undefined && Number.isFinite(profile.stopSlippageBps)
      ? Math.max(0, profile.stopSlippageBps) / 10_000
      : slip;

  const slReason: ReplayCloseReason =
    pos.stopStage === 'trailing'
      ? 'trailing_stop'
      : pos.stopStage === 'breakeven'
        ? 'breakeven_stop'
        : 'stop_loss';

  if (isLong) {
    // 0) 逐仓保守强平线模拟
    if (profile.simulateLiquidation) {
      const liqPrice = computeIsolatedLiquidationPrice(pos);
      const effectiveNearestStop =
        pos.maePrice !== null && pos.stopStage === 'initial'
          ? Math.max(pos.stopLoss, pos.maePrice)
          : pos.stopLoss;
      const liqBeforeStop = liqPrice >= effectiveNearestStop;
      if (bar.open <= liqPrice || (liqBeforeStop && bar.low <= liqPrice)) {
        const bankruptcy = Math.max(1e-12, pos.entryPrice * (1 - 1 / Math.max(1, pos.leverage)));
        const rawFill = Math.min(bar.open, liqPrice) * (1 - slip);
        return { reason: 'liquidation', exitPrice: Math.max(bankruptcy, rawFill) };
      }
    }

    // 1) 逆向保护：比较 stopLoss 与 maePrice 谁离入场更近（更高价先被跌穿）；STOP_MARKET 出场使用 stopSlip
    const maeTriggersBeforeSl =
      pos.maePrice !== null && pos.stopStage === 'initial' && pos.maePrice > pos.stopLoss;
    if (maeTriggersBeforeSl && bar.low <= pos.maePrice!) {
      const rawFill = Math.min(bar.open, pos.maePrice!);
      return { reason: 'mae_stop', exitPrice: Math.max(1e-12, rawFill * (1 - stopSlip)) };
    }
    // 灾难跳空直接穿破 MAE（仅当开盘已越过 MAE 线时）
    if (pos.maePrice !== null && bar.open <= pos.maePrice) {
      return { reason: 'mae_stop', exitPrice: Math.max(1e-12, bar.open * (1 - stopSlip)) };
    }
    if (bar.low <= pos.stopLoss) {
      const rawFill = Math.min(bar.open, pos.stopLoss);
      return { reason: slReason, exitPrice: Math.max(1e-12, rawFill * (1 - stopSlip)) };
    }
    // 2) 止盈 TP（限价止盈，保守按挂单价成交）
    if (pos.takeProfit !== null && bar.high >= pos.takeProfit) {
      const rawFill = Math.max(bar.open, pos.takeProfit);
      return { reason: 'take_profit', exitPrice: rawFill };
    }
  } else {
    // 0) 逐仓保守强平线模拟（空头逆向上涨）
    if (profile.simulateLiquidation) {
      const liqPrice = computeIsolatedLiquidationPrice(pos);
      const effectiveNearestStop =
        pos.maePrice !== null && pos.stopStage === 'initial'
          ? Math.min(pos.stopLoss, pos.maePrice)
          : pos.stopLoss;
      const liqBeforeStop = liqPrice <= effectiveNearestStop;
      if (bar.open >= liqPrice || (liqBeforeStop && bar.high >= liqPrice)) {
        const bankruptcy = pos.entryPrice * (1 + 1 / Math.max(1, pos.leverage));
        const rawFill = Math.max(bar.open, liqPrice) * (1 + slip);
        return { reason: 'liquidation', exitPrice: Math.min(bankruptcy, rawFill) };
      }
    }

    // Short: 逆向上涨，更低价的逆向线先被涨穿；STOP_MARKET 出场使用 stopSlip
    const maeTriggersBeforeSl =
      pos.maePrice !== null && pos.stopStage === 'initial' && pos.maePrice < pos.stopLoss;
    if (maeTriggersBeforeSl && bar.high >= pos.maePrice!) {
      const rawFill = Math.max(bar.open, pos.maePrice!);
      return { reason: 'mae_stop', exitPrice: rawFill * (1 + stopSlip) };
    }
    if (pos.maePrice !== null && bar.open >= pos.maePrice) {
      return { reason: 'mae_stop', exitPrice: bar.open * (1 + stopSlip) };
    }
    if (bar.high >= pos.stopLoss) {
      const rawFill = Math.max(bar.open, pos.stopLoss);
      return { reason: slReason, exitPrice: rawFill * (1 + stopSlip) };
    }
    if (pos.takeProfit !== null && bar.low <= pos.takeProfit) {
      const rawFill = Math.min(bar.open, pos.takeProfit);
      return { reason: 'take_profit', exitPrice: Math.max(1e-12, rawFill) };
    }
  }

  // 3) 时间止损（收盘评估：仅未达到最低 R 进展时触发；支持单笔剧本覆盖如 sweep_reversion 8h）
  const effectiveTimeStopHours = pos.timeStopHoursOverride ?? profile.timeStopHours;
  if (effectiveTimeStopHours > 0) {
    const heldMs = bar.closeTime - pos.entryTime;
    if (heldMs >= effectiveTimeStopHours * 3_600_000) {
      const initialRisk = Math.abs(pos.entryPrice - pos.initialStopLoss);
      const favMove = isLong ? bar.close - pos.entryPrice : pos.entryPrice - bar.close;
      const currentR = initialRisk > 0 ? favMove / initialRisk : 0;
      const minR = profile.timeStopMinProgressR ?? 0.3;
      if (currentR < minR) {
        const fill = isLong ? bar.close * (1 - slip) : bar.close * (1 + slip);
        return { reason: 'time_stop', exitPrice: Math.max(1e-12, fill) };
      }
    }
  }

  return null;
}

function buildTierAudit(trades: readonly ReplayTrade[]): Ai500MonotonicityAudit {
  const specs: Array<{ tier: RadarTier; label: string }> = [
    { tier: 'strong', label: 'strong (≥75)' },
    { tier: 'watch', label: 'watch (65–74)' },
    { tier: 'skip', label: 'skip (<65)' },
  ];

  const buckets = {} as Record<RadarTier, TierAuditBucket>;
  for (const spec of specs) {
    const group = trades.filter((t) => t.entryTier === spec.tier);
    const count = group.length;
    const wins = group.filter((t) => t.netPnl > 0).length;
    const netWin = group.reduce((s, t) => s + (t.netPnl > 0 ? t.netPnl : 0), 0);
    const netLoss = group.reduce((s, t) => s + (t.netPnl < 0 ? Math.abs(t.netPnl) : 0), 0);
    const netPnl = group.reduce((s, t) => s + t.netPnl, 0);
    const totalFees = group.reduce((s, t) => s + t.fee, 0);
    const avgR = count > 0 ? group.reduce((s, t) => s + t.rMultiple, 0) / count : 0;
    const profitFactor = netLoss > 0 ? netWin / netLoss : netWin > 0 ? Number.POSITIVE_INFINITY : 0;

    buckets[spec.tier] = {
      tier: spec.tier,
      label: spec.label,
      trades: count,
      wins,
      winRatePct: count > 0 ? round2((wins / count) * 100) : 0,
      avgR: round4(avgR),
      profitFactor: Number.isFinite(profitFactor) ? round2(profitFactor) : profitFactor,
      netPnl: round4(netPnl),
      totalFees: round4(totalFees),
    };
  }

  // 检查存在样本的档位之间是否单调正向（strong avgR > watch avgR > skip avgR）
  const active = (['strong', 'watch', 'skip'] as const)
    .map((tier) => buckets[tier])
    .filter((b) => b.trades > 0);

  if (active.length < 2) {
    return {
      buckets,
      status: 'insufficient',
      summary:
        active.length === 1
          ? `仅 ${active[0]!.label} 有 ${active[0]!.trades} 笔成交（avgR=${active[0]!.avgR.toFixed(2)}R），需多档样本方可判单调性。`
          : '无成交样本，无法审计 AI500 分档单调性。',
    };
  }

  let allHigherBetter = true;
  let allInverted = true;
  for (let i = 0; i < active.length - 1; i += 1) {
    const hi = active[i]!;
    const lo = active[i + 1]!;
    if (!(hi.avgR > lo.avgR)) allHigherBetter = false;
    if (!(hi.avgR < lo.avgR)) allInverted = false;
  }

  if (allHigherBetter) {
    return {
      buckets,
      status: 'monotonic_positive',
      summary: `AI500 评分正向单调有效：${active.map((b) => `${b.tier}=${b.avgR.toFixed(2)}R`).join(' > ')}。`,
    };
  }
  if (allInverted) {
    return {
      buckets,
      status: 'inverted',
      summary: `AI500 评分出现倒挂警告：${active.map((b) => `${b.tier}=${b.avgR.toFixed(2)}R`).join(' < ')}，需重新校准因子权重！`,
    };
  }
  return {
    buckets,
    status: 'mixed',
    summary: `AI500 评分分档呈混合分布：${active.map((b) => `${b.tier}=${b.avgR.toFixed(2)}R`).join(' / ')}。`,
  };
}

/* -------------------------------------------------------------------------- */
/*  Core Replay Engine (Strict Zero Look-Ahead)                                */
/* -------------------------------------------------------------------------- */

/**
 * 在给定的多币种历史 K 线数据集上，以严格零前视偏差逐根 15m K 线回放策略表现。
 */
export function runManagedReplay(
  dataset: ReplayDataset,
  profile: ReplayProfileConfig,
): ReplayReport {
  const initialEquity = profile.initialEquity;
  const oneWayFeeRate = Math.max(0, profile.roundTripFeeRate) / 2;
  const makerOneWayFeeRate = Math.max(0, profile.makerFeeRate ?? DEFAULT_MAKER_FEE_RATE);
  const slip = Math.max(0, profile.slippageBps ?? 3) / 10_000;
  const warmupBars = Math.max(20, profile.warmupBars15m ?? 64);
  const cooldownBars = Math.max(0, profile.reentryCooldownBars ?? 4);
  const entryMode = profile.entryMode ?? 'auto';
  const btcMacroMode: BtcMacroRegimeMode = profile.btcMacroRegimeMode ?? 'off';
  const effectiveMinScore = profile.allowWatchTier
    ? profile.minScoreThreshold
    : Math.max(profile.minScoreThreshold, AI500_DEFAULTS.strongThreshold);

  const baseSpec = MANAGED_RISK_PROFILES[profile.baseProfile ?? 'balanced'];
  const cbMaxDailyLossPct = profile.maxDailyLossPercent ?? baseSpec.maxDailyLossPercent;
  const cbMaxTotalDdPct = profile.maxTotalDrawdownPercent ?? baseSpec.maxTotalDrawdownPercent;

  // Phase 4 默认关闭防御开关：仅在显式传入合法参数时启用，缺省/undefined 保持与基线逐比特一致
  const rangeChopRiskScale =
    profile.rangeChopRiskScale !== undefined &&
    Number.isFinite(profile.rangeChopRiskScale) &&
    profile.rangeChopRiskScale > 0 &&
    profile.rangeChopRiskScale < 1
      ? profile.rangeChopRiskScale
      : null;
  const rangeChopMaxPositions =
    profile.rangeChopMaxPositions !== undefined &&
    Number.isFinite(profile.rangeChopMaxPositions) &&
    Math.floor(profile.rangeChopMaxPositions) >= 1
      ? Math.floor(profile.rangeChopMaxPositions)
      : null;
  const sameSideCorrelationScale =
    profile.sameSideCorrelationScale !== undefined &&
    Number.isFinite(profile.sameSideCorrelationScale) &&
    profile.sameSideCorrelationScale > 0 &&
    profile.sameSideCorrelationScale < 1
      ? profile.sameSideCorrelationScale
      : null;
  const sameSideCorrelationThreshold =
    profile.sameSideCorrelationThreshold !== undefined &&
    Number.isFinite(profile.sameSideCorrelationThreshold)
      ? clamp(profile.sameSideCorrelationThreshold, -1, 1)
      : DEFAULT_SAME_SIDE_CORR_THRESHOLD;
  const hasLowErRangeChopSwitch = rangeChopRiskScale !== null || rangeChopMaxPositions !== null;

  const strategyConfig = buildStrategyConfigForProfile(profile);
  const riskEngine = new RiskEngine();

  // 为每个币种建立独立游标与时间索引（严格仅向右推进，零前视）
  interface SymbolCursor {
    series: ReplaySymbolSeries;
    klines15m: readonly Kline[];
    klines4h: readonly Kline[] | null;
    oiSeries: readonly ReplayOiPoint[] | null;
    fundingSeries: readonly ReplayFundingPoint[] | null;
    derived4h: Kline[];
    indexByCloseTime: Map<number, number>;
    lastSeen15Idx: number;
    lastSeen4hIdx: number;
    lastSeenOiIdx: number;
    lastSeenFundingIdx: number;
  }

  const cursors: SymbolCursor[] = [];
  const allCloseTimes = new Set<number>();

  for (const s of dataset.symbols) {
    const sorted15 = [...s.klines15m].sort((a, b) => a.openTime - b.openTime);
    const sorted4h =
      s.klines4h && s.klines4h.length > 0
        ? [...s.klines4h].sort((a, b) => a.openTime - b.openTime)
        : null;
    const sortedOi =
      s.oiSeries && s.oiSeries.length > 0
        ? [...s.oiSeries].sort((a, b) => a.timestamp - b.timestamp)
        : null;
    const sortedFunding =
      s.fundingSeries && s.fundingSeries.length > 0
        ? [...s.fundingSeries].sort((a, b) => a.fundingTime - b.fundingTime)
        : null;
    const indexByCloseTime = new Map<number, number>();
    for (let i = 0; i < sorted15.length; i += 1) {
      const ct = sorted15[i]!.closeTime;
      indexByCloseTime.set(ct, i);
      allCloseTimes.add(ct);
    }
    cursors.push({
      series: s,
      klines15m: sorted15,
      klines4h: sorted4h,
      oiSeries: sortedOi,
      fundingSeries: sortedFunding,
      derived4h: [],
      indexByCloseTime,
      lastSeen15Idx: -1,
      lastSeen4hIdx: -1,
      lastSeenOiIdx: -1,
      lastSeenFundingIdx: -1,
    });
  }

  const timeline = [...allCloseTimes].sort((a, b) => a - b);
  const cursorBySymbol = new Map(cursors.map((c) => [c.series.symbol.toUpperCase(), c]));
  const btcCursor = cursorBySymbol.get('BTCUSDT') ?? null;

  let walletBalance = initialEquity;
  let nextPositionId = 1;
  let nextTradeId = 1;

  const openPositions = new Map<string, OpenSimPosition>();
  const pendingLimits = new Map<string, PendingLimitOrder>();
  const cooldownUntilBar = new Map<string, number>();

  const trades: ReplayTrade[] = [];
  const equityCurve: ReplayEquityPoint[] = [];
  const trace: ReplayBarTraceEntry[] | undefined = profile.recordTrace ? [] : undefined;

  let mtmHighWaterEquity = initialEquity;
  let realizedHighWaterEquity = initialEquity;
  let maxDrawdownPct = 0;
  let currentBeijingDay = -1;
  let dayStartEquity = initialEquity;
  let dailyBreakerTrippedBeijingDay = -1;
  let circuitBreakerTriggeredDays = 0;
  let totalDrawdownHalted = false;
  let lastEvaluatedTime = 0;
  let lastEvaluatedBarIdx = 0;

  /**
   * 已实现钱包权益（与生产 `account.equity - account.unrealizedPnl` 对齐）：
   * 仅计入已平仓净盈亏、已发生入场手续费与已结算 8h 资金费，严格排除未实现浮盈，
   * 避免盘中浮盈插针永久抬高 HWM 导致误触发总回撤熔断或 CPPI 降档。
   */
  const computeRealizedEquity = (): number => {
    let eq = walletBalance;
    for (const pos of openPositions.values()) {
      eq += -pos.entryFee + pos.accumulatedFundingFee;
    }
    return eq;
  };

  const syncRealizedHighWater = (): void => {
    const realizedEq = computeRealizedEquity();
    if (realizedEq > realizedHighWaterEquity) {
      realizedHighWaterEquity = realizedEq;
    }
  };

  const closePosition = (
    pos: OpenSimPosition,
    exitPrice: number,
    exitTime: number,
    exitBarIndex: number,
    reason: ReplayCloseReason,
  ): void => {
    const exitNotional = pos.quantity * exitPrice;
    const exitFeeRate =
      profile.makerTakeProfit && reason === 'take_profit' ? makerOneWayFeeRate : oneWayFeeRate;
    const exitFee = exitNotional * exitFeeRate;
    const totalFee = pos.entryFee + exitFee;
    const grossPnl =
      pos.side === 'long'
        ? (exitPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - exitPrice) * pos.quantity;
    const fundingFee = pos.accumulatedFundingFee;
    const netPnl = netPnlOf({ grossPnl, fee: totalFee, fundingFee });
    const initialRiskUsd = Math.abs(pos.entryPrice - pos.initialStopLoss) * pos.quantity;
    const rMultiple = initialRiskUsd > 0 ? netPnl / initialRiskUsd : 0;
    const holdingHours = Math.max(0, (exitTime - pos.entryTime) / 3_600_000);

    walletBalance += netPnl;
    openPositions.delete(pos.symbol);
    syncRealizedHighWater();
    const effectiveCooldownBars =
      netPnl > 0 &&
      profile.profitReentryCooldownBars !== undefined &&
      Number.isFinite(profile.profitReentryCooldownBars)
        ? Math.max(0, profile.profitReentryCooldownBars)
        : cooldownBars;
    cooldownUntilBar.set(pos.symbol, exitBarIndex + effectiveCooldownBars);

    trades.push({
      id: nextTradeId++,
      symbol: pos.symbol,
      side: pos.side,
      entryType: pos.entryType,
      entryBarIndex: pos.entryBarIndex,
      exitBarIndex,
      entryTime: pos.entryTime,
      exitTime,
      holdingHours: round4(holdingHours),
      entryPrice: pos.entryPrice,
      exitPrice,
      initialStopLoss: pos.initialStopLoss,
      finalStopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      quantity: pos.quantity,
      leverage: pos.leverage,
      notionalUsd: round4(pos.notionalUsd),
      grossPnl,
      fee: totalFee,
      fundingFee,
      netPnl,
      rMultiple,
      entryScore: pos.entryScore,
      entryTier: pos.entryTier,
      ...(pos.entryArchetype !== undefined ? { entryArchetype: pos.entryArchetype } : {}),
      ...(pos.entryArchetypeScore !== undefined
        ? { entryArchetypeScore: pos.entryArchetypeScore }
        : {}),
      ...(pos.playbook !== undefined ? { playbook: pos.playbook } : {}),
      closeReason: reason,
    });
  };

  const computeMarkToMarketEquity = (latestPrices: ReadonlyMap<string, number>): number => {
    let eq = walletBalance;
    for (const pos of openPositions.values()) {
      const mark = latestPrices.get(pos.symbol) ?? pos.entryPrice;
      const unreal =
        pos.side === 'long'
          ? (mark - pos.entryPrice) * pos.quantity
          : (pos.entryPrice - mark) * pos.quantity;
      eq += unreal - pos.entryFee + pos.accumulatedFundingFee;
    }
    return eq;
  };

  const totalUsedMargin = (): number => {
    let used = 0;
    for (const pos of openPositions.values()) used += pos.marginUsed;
    for (const pend of pendingLimits.values()) used += pend.marginUsed;
    return used;
  };

  const resolveLatestFundingRate = (cursor: SymbolCursor, barCloseTime: number): number | null => {
    if (cursor.fundingSeries && cursor.lastSeenFundingIdx >= 0) {
      const latest = cursor.fundingSeries[cursor.lastSeenFundingIdx]!;
      if (
        Number.isFinite(latest.fundingRate) &&
        barCloseTime - latest.fundingTime <= 24 * 3_600_000
      ) {
        return latest.fundingRate;
      }
    }
    return cursor.series.fundingRate ?? null;
  };

  const computeCursorCorrelationAt = (
    cand: SymbolCursor,
    peer: SymbolCursor,
    maxCloseTime: number,
  ): number | null => {
    let candEnd = cand.lastSeen15Idx;
    while (candEnd >= 0 && cand.klines15m[candEnd]!.closeTime > maxCloseTime) {
      candEnd -= 1;
    }
    if (candEnd < 1 || peer.lastSeen15Idx < 1) return null;
    const startIdx = Math.max(1, candEnd - SAME_SIDE_CORR_WINDOW_BARS + 1);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let j = startIdx; j <= candEnd; j += 1) {
      const currA = cand.klines15m[j]!;
      const prevA = cand.klines15m[j - 1]!;
      if (!(prevA.close > 0) || !(currA.close > 0)) continue;
      const idxBCurr = peer.indexByCloseTime.get(currA.closeTime);
      const idxBPrev = peer.indexByCloseTime.get(prevA.closeTime);
      if (
        idxBCurr === undefined ||
        idxBPrev === undefined ||
        idxBCurr > peer.lastSeen15Idx ||
        idxBPrev > peer.lastSeen15Idx
      ) {
        continue;
      }
      const currB = peer.klines15m[idxBCurr]!;
      const prevB = peer.klines15m[idxBPrev]!;
      if (currB.closeTime > maxCloseTime || prevB.closeTime > maxCloseTime) continue;
      if (!(prevB.close > 0) || !(currB.close > 0)) continue;
      const retA = (currA.close - prevA.close) / prevA.close;
      const retB = (currB.close - prevB.close) / prevB.close;
      if (Number.isFinite(retA) && Number.isFinite(retB)) {
        xs.push(retA);
        ys.push(retB);
      }
    }
    if (xs.length < SAME_SIDE_CORR_MIN_SAMPLES) return null;
    return pearsonFromPairs(xs, ys);
  };

  const latestPrices = new Map<string, number>();

  for (let barStep = 0; barStep < timeline.length; barStep += 1) {
    const T = timeline[barStep]!;
    if (profile.evaluationEndTime !== undefined && T > profile.evaluationEndTime) break;

    // 0) 推进各币种游标到当前时间点 T（严格只读 closeTime / timestamp / fundingTime <= T）
    const activeBarsThisStep = new Map<string, { cursor: SymbolCursor; bar: Kline; idx15: number }>();
    for (const c of cursors) {
      const idx15 = c.indexByCloseTime.get(T);
      if (idx15 !== undefined) {
        c.lastSeen15Idx = idx15;
        const bar = c.klines15m[idx15]!;
        latestPrices.set(c.series.symbol, bar.close);
        activeBarsThisStep.set(c.series.symbol, { cursor: c, bar, idx15 });

        if (!c.klines4h) {
          // 增量追加已满 16 根的 4h K 线块，与 aggregate15mTo4hClosed(klines15m.slice(0, idx15 + 1)) 严格等价且 O(1)
          const targetChunks = Math.floor((idx15 + 1) / 16);
          while (c.derived4h.length < targetChunks) {
            const chunkIdx = c.derived4h.length;
            const chunk = aggregate15mTo4hClosed(
              c.klines15m.slice(chunkIdx * 16, chunkIdx * 16 + 16),
            );
            if (chunk[0]) c.derived4h.push(chunk[0]);
            else break;
          }
        }
      }
      if (c.klines4h) {
        while (
          c.lastSeen4hIdx + 1 < c.klines4h.length &&
          c.klines4h[c.lastSeen4hIdx + 1]!.closeTime <= T
        ) {
          c.lastSeen4hIdx += 1;
        }
      }
      if (c.oiSeries) {
        while (
          c.lastSeenOiIdx + 1 < c.oiSeries.length &&
          c.oiSeries[c.lastSeenOiIdx + 1]!.timestamp <= T
        ) {
          c.lastSeenOiIdx += 1;
        }
      }
      if (c.fundingSeries) {
        while (
          c.lastSeenFundingIdx + 1 < c.fundingSeries.length &&
          c.fundingSeries[c.lastSeenFundingIdx + 1]!.fundingTime <= T
        ) {
          c.lastSeenFundingIdx += 1;
        }
      }
    }

    // 因果预热前缀：仅推进历史游标与 4h EMA50，不交易不记账
    if (profile.evaluationStartTime !== undefined && T < profile.evaluationStartTime) {
      continue;
    }
    lastEvaluatedTime = T;
    lastEvaluatedBarIdx = barStep;

    const stepBeijingDay = beijingDayIndex(T);
    if (stepBeijingDay !== currentBeijingDay) {
      currentBeijingDay = stepBeijingDay;
      dayStartEquity = computeMarkToMarketEquity(latestPrices);
    }

    // 计算当前 bar 严格零前视 BTC 4h 宏观 Regime（仅在需要时计算）
    let btcRegime: BtcMacroRegimeState | null = null;
    if (
      btcCursor &&
      (btcMacroMode !== 'off' ||
        profile.regimeAdaptiveProfitLock ||
        profile.enableAi500V3 ||
        profile.useRegimeV2 ||
        profile.enableSweepReversion ||
        profile.recordTrace ||
        hasLowErRangeChopSwitch)
    ) {
      const btc4hVisible = btcCursor.klines4h
        ? btcCursor.klines4h.slice(
            Math.max(0, btcCursor.lastSeen4hIdx + 1 - LOOKBACK_4H_MACRO),
            btcCursor.lastSeen4hIdx + 1,
          )
        : btcCursor.derived4h.slice(-LOOKBACK_4H_MACRO);
      btcRegime = classifyBtc4hMacroRegime(btc4hVisible);
    }

    // 1) 先撮合已有待成交 Maker 限价挂单（在上一根或更早挂出，检查本根 bar 是否触价成交）
    for (const [symbol, pend] of [...pendingLimits.entries()]) {
      const active = activeBarsThisStep.get(symbol);
      if (!active) continue;
      const { cursor, bar } = active;
      if (T > pend.expiresAtTime) {
        pendingLimits.delete(symbol);
        continue;
      }
      const touched =
        pend.side === 'long' ? bar.low <= pend.limitPrice : bar.high >= pend.limitPrice;
      if (!touched) continue;

      pendingLimits.delete(symbol);
      if (openPositions.has(symbol)) continue;

      const fillPrice = pend.limitPrice;
      const fillNotional = pend.quantity * fillPrice;
      const entryFee = fillNotional * oneWayFeeRate;
      const newPos: OpenSimPosition = {
        id: nextPositionId++,
        symbol,
        side: pend.side,
        entryType: 'limit',
        entryBarIndex: barStep,
        entryTime: bar.openTime,
        entryPrice: fillPrice,
        initialStopLoss: pend.stopLoss,
        stopLoss: pend.stopLoss,
        takeProfit: pend.takeProfit,
        stopStage: 'initial',
        maePrice: computeMaePrice(pend.side, fillPrice, pend.stopLoss, profile.maeMultipleOfSl),
        liquidationPrice: null,
        quantity: pend.quantity,
        leverage: pend.leverage,
        notionalUsd: fillNotional,
        marginUsed: fillNotional / pend.leverage,
        entryFee,
        accumulatedFundingFee: 0,
        nextFundingIdx: cursor.lastSeenFundingIdx + 1,
        entryScore: pend.entryScore,
        entryTier: pend.entryTier,
        ...(pend.entryArchetype !== undefined ? { entryArchetype: pend.entryArchetype } : {}),
        ...(pend.entryArchetypeScore !== undefined
          ? { entryArchetypeScore: pend.entryArchetypeScore }
          : {}),
        peakPnlPercent: 0,
      };
      if (profile.simulateLiquidation) {
        newPos.liquidationPrice = computeIsolatedLiquidationPrice(newPos);
      }
      openPositions.set(symbol, newPos);

      // 保守处理：若成交当根 K 线同时打穿止损/MAE/强平，按逆向保护结算（绝不假定先涨后跌）
      const sameBarExit = checkBarExitForPosition(newPos, bar, profile);
      if (sameBarExit && sameBarExit.reason !== 'take_profit') {
        closePosition(newPos, sameBarExit.exitPrice, bar.closeTime, barStep, sameBarExit.reason);
      }
    }

    // 2) 对本根之前已持有的仓位：先按真实 8h 资金费结算点结算现金流，再执行保守出场撮合与收盘后保本/追踪移损
    for (const [symbol, pos] of [...openPositions.entries()]) {
      if (pos.entryBarIndex === barStep) continue; // 本根刚成交的限价单已在上面保守核验
      const active = activeBarsThisStep.get(symbol);
      if (!active) continue;
      const { cursor, bar, idx15 } = active;

      // 2a) 跨过真实 8h 资金费结算点（pos.entryTime < f.fundingTime <= bar.closeTime）：
      //     多头付正费率（负现金流）、空头收正费率（正现金流），严格与 netPnl / finalEquity 对平
      if (cursor.fundingSeries && cursor.lastSeenFundingIdx >= 0) {
        while (pos.nextFundingIdx <= cursor.lastSeenFundingIdx) {
          const f = cursor.fundingSeries[pos.nextFundingIdx]!;
          pos.nextFundingIdx += 1;
          if (f.fundingTime <= pos.entryTime) continue;
          if (!Number.isFinite(f.fundingRate) || f.fundingRate === 0) continue;
          const refPrice = f.fundingTime <= bar.openTime + 60_000 ? bar.open : bar.close;
          const settleNotional = pos.quantity * refPrice;
          const cashflow =
            pos.side === 'long'
              ? -settleNotional * f.fundingRate
              : settleNotional * f.fundingRate;
          pos.accumulatedFundingFee += cashflow;
        }
        if (profile.simulateLiquidation) {
          pos.liquidationPrice = computeIsolatedLiquidationPrice(pos);
        }
      }

      // 2b) 保守出场撮合（强平 > SL/MAE > TP > 时间止损）
      const exit = checkBarExitForPosition(pos, bar, profile);
      if (exit) {
        closePosition(pos, exit.exitPrice, bar.closeTime, barStep, exit.reason);
        continue;
      }

      // 2c) 存活过本根后，更新峰值浮盈并用收盘价调用生产 `shouldMoveStopToBreakeven` 棘轮移损（下一根生效）
      const closeUnreal =
        pos.side === 'long'
          ? (bar.close - pos.entryPrice) * pos.quantity
          : (pos.entryPrice - bar.close) * pos.quantity;
      const closeRoePct = pos.marginUsed > 0 ? (closeUnreal / pos.marginUsed) * 100 : 0;
      if (closeRoePct > pos.peakPnlPercent) pos.peakPnlPercent = closeRoePct;

      if (profile.breakevenTriggerR > 0) {
        const winStart = Math.max(0, idx15 + 1 - LOOKBACK_15M);
        const visible15m = cursor.klines15m.slice(winStart, idx15 + 1);
        const atrVal = last(atr([...visible15m], Math.min(14, Math.max(3, visible15m.length - 1))));
        const atr15mPct = atrVal !== null && bar.close > 0 ? (atrVal / bar.close) * 100 : null;

        // 震荡自适应 Stage 1.5 锁利：震荡市切 1.55R→0.45R，趋势市保留 1.80R→0.60R（或配置值）
        let effProfitLockTriggerR = profile.profitLockTriggerR;
        let effProfitLockFloorR = profile.profitLockFloorR;
        if (profile.regimeAdaptiveProfitLock && btcRegime !== null) {
          if (btcRegime.regime === 'range_chop') {
            effProfitLockTriggerR = 1.55;
            effProfitLockFloorR = 0.45;
          } else {
            effProfitLockTriggerR = profile.profitLockTriggerR ?? 1.8;
            effProfitLockFloorR = profile.profitLockFloorR ?? 0.6;
          }
        }

        const verdict = shouldMoveStopToBreakeven({
          side: pos.side,
          entryPrice: pos.entryPrice,
          currentStop: pos.stopLoss,
          markPrice: bar.close,
          unrealizedPnlPercent: closeRoePct,
          triggerPercent: 5,
          trailPercent: profile.trailingFloorPct,
          minStepPercent: 0.15,
          breakevenTriggerR: profile.breakevenTriggerR,
          minBreakevenPriceMovePct: profile.minBreakevenPriceMovePct ?? 1.5,
          ...(profile.maxBreakevenPriceMovePct !== undefined
            ? { maxBreakevenPriceMovePct: profile.maxBreakevenPriceMovePct }
            : {}),
          breakevenFeeBufferPct: profile.breakevenFeeBufferPct ?? 0.12,
          profitLockTriggerR: effProfitLockTriggerR,
          profitLockFloorR: effProfitLockFloorR,
          trailTriggerR: profile.trailingStartR,
          initialStopLoss: pos.initialStopLoss,
          atr15mPct,
          trailAtrMultiplier: profile.trailingAtrMultiple,
          minBreakevenBreathingAtr: profile.minBreakevenBreathingAtr,
        });

        if (verdict.move && verdict.newStop !== null) {
          const feeBuf = (profile.breakevenFeeBufferPct ?? 0.12) / 100;
          const beRef =
            pos.side === 'long'
              ? pos.entryPrice * (1 + feeBuf)
              : pos.entryPrice * (1 - feeBuf);
          const pastBe =
            pos.side === 'long'
              ? verdict.newStop > beRef * 1.0002
              : verdict.newStop < beRef * 0.9998;
          pos.stopLoss = verdict.newStop;
          pos.stopStage = pastBe ? 'trailing' : 'breakeven';
        }
      }
    }

    // 2.5) 检查日亏/总回撤硬熔断（启用时仅阻断新开仓并撤挂单，现有持仓止损保护继续运作）
    //      与生产 `autoTrader.ts` 对齐：高水位仅由已实现钱包权益推进（排除未实现浮盈虚高），
    //      当前权益保留 MTM 口径以便及时拦截未平仓浮亏，日界按北京时间（UTC+8）切换。
    syncRealizedHighWater();
    if (profile.enableCircuitBreaker) {
      const eqCheck = computeMarkToMarketEquity(latestPrices);
      const dailyLossPct =
        dayStartEquity > 0 ? Math.max(0, ((dayStartEquity - eqCheck) / dayStartEquity) * 100) : 0;
      const totalDdPct =
        realizedHighWaterEquity > 0
          ? Math.max(0, ((realizedHighWaterEquity - eqCheck) / realizedHighWaterEquity) * 100)
          : 0;
      if (!totalDrawdownHalted && cbMaxTotalDdPct > 0 && totalDdPct >= cbMaxTotalDdPct) {
        totalDrawdownHalted = true;
        pendingLimits.clear();
      }
      if (
        cbMaxDailyLossPct > 0 &&
        dailyLossPct >= cbMaxDailyLossPct &&
        dailyBreakerTrippedBeijingDay !== stepBeijingDay
      ) {
        dailyBreakerTrippedBeijingDay = stepBeijingDay;
        circuitBreakerTriggeredDays += 1;
        pendingLimits.clear();
      }
    }

    // 3) 评估本根收盘后的新开仓信号（严格仅读取 0..idx15、已收盘 4h、<= T 的历史 OI 与资金费率）
    let btcRet1h: number | null = null;
    let btcRet4h: number | null = null;
    if (btcCursor && btcCursor.lastSeen15Idx >= 16) {
      const btcStart = Math.max(0, btcCursor.lastSeen15Idx + 1 - LOOKBACK_15M);
      const btcSlice = btcCursor.klines15m.slice(btcStart, btcCursor.lastSeen15Idx + 1);
      btcRet1h = computeReturnPct(btcSlice, 4);
      btcRet4h = computeReturnPct(btcSlice, 16);
    }

    interface ScoredOpportunity {
      symbol: string;
      cursor: SymbolCursor;
      bar: Kline;
      visible15m: readonly Kline[];
      visible4h: readonly Kline[];
      candidate: Ai500ScoredCandidate;
      volumeProfile: VolumeProfileResult | null;
      oiChange1hPct: number | null;
      oiChange4hPct: number | null;
      fundingRate: number | null;
    }

    const useAi500V3 = profile.enableAi500V3 === true;
    const minWallShare = Math.max(0, profile.minWallVolumeShare ?? AI500_MIN_WALL_VOLUME_SHARE);
    const opportunities: ScoredOpportunity[] = [];
    const radarBySymbol = new Map<string, ManagedRadarGuardEntry>();
    const atr15mBySymbol = new Map<string, number>();

    for (const [symbol, active] of activeBarsThisStep.entries()) {
      const { cursor, bar, idx15 } = active;
      if (idx15 + 1 < warmupBars) continue;

      // 严格仅切片至 idx15（含），绝不触碰 idx15 + 1 及之后
      const winStart = Math.max(0, idx15 + 1 - LOOKBACK_15M);
      const visible15m = cursor.klines15m.slice(winStart, idx15 + 1);

      const visible4h: readonly Kline[] = cursor.klines4h
        ? cursor.klines4h.slice(
            Math.max(0, cursor.lastSeen4hIdx + 1 - LOOKBACK_4H),
            cursor.lastSeen4hIdx + 1,
          )
        : cursor.derived4h.slice(-LOOKBACK_4H);

      const quoteVolume24h = visible15m.reduce((s, k) => s + k.quoteVolume, 0);
      const changePercent24h = computeReturnPct(
        visible15m,
        Math.min(96, Math.max(1, visible15m.length - 1)),
      );
      const oiSnap = resolveOiMetricsAt(cursor.oiSeries, cursor.lastSeenOiIdx, T);
      const latestFunding = resolveLatestFundingRate(cursor, T);

      const baseScoreInput = {
        symbol,
        price: bar.close,
        quoteVolume24h: quoteVolume24h > 0 ? quoteVolume24h : 50_000_000,
        changePercent24h,
        fundingRate: latestFunding,
        klines15m: visible15m,
        klines4h: visible4h,
        openInterestUsd: oiSnap.openInterestUsd,
        oiChange1hPct: oiSnap.oiChange1hPct,
        oiChange4hPct: oiSnap.oiChange4hPct,
        btcReturn1hPct: symbol.toUpperCase() === 'BTCUSDT' ? null : btcRet1h,
        btcReturn4hPct: symbol.toUpperCase() === 'BTCUSDT' ? null : btcRet4h,
      };

      const scoreOpts = profile.ai500Weights ? { weights: profile.ai500Weights } : undefined;
      let candidate: Ai500ScoredCandidate;
      let precomputedVp: VolumeProfileResult | null = null;
      if (useAi500V3) {
        const probe = scoreAi500Symbol(baseScoreInput, scoreOpts);
        precomputedVp = computeVolumeProfile(visible15m, bar.close);
        const rawWall =
          probe.bias === 'long'
            ? precomputedVp?.upperWall ?? null
            : probe.bias === 'short'
              ? precomputedVp?.lowerWall ?? null
              : null;
        const wall = rawWall && (minWallShare <= 0 || rawWall.volumeShare >= minWallShare) ? rawWall : null;
        const headroomToWallPct = wall ? Math.max(0, Math.abs(wall.offsetPct)) : null;
        const headroomToWallAtr =
          headroomToWallPct !== null && probe.metrics.atr15mPct > 0
            ? headroomToWallPct / probe.metrics.atr15mPct
            : null;
        candidate = scoreAi500Symbol(
          {
            ...baseScoreInput,
            btcRegime: btcRegime?.regime ?? null,
            headroomToWallPct,
            headroomToWallAtr,
            ...(minWallShare >= AI500_MIN_WALL_VOLUME_SHARE && wall !== null
              ? { wallVolumeShare: wall.volumeShare }
              : {}),
          },
          scoreOpts,
        );
      } else {
        candidate = scoreAi500Symbol(baseScoreInput, scoreOpts);
      }

      radarBySymbol.set(symbol, {
        score: candidate.score,
        tier: candidate.tier,
        bias: candidate.bias,
        archetype: candidate.archetype,
        archetypeScore: candidate.archetypeScore,
        headroomToWallAtr: candidate.headroomToWallAtr ?? null,
        wallBlocked: candidate.wallBlocked === true,
        qualified: candidate.qualified === true,
        atr15mPct: candidate.metrics.atr15mPct,
        fundingRate: latestFunding,
      });
      if (Number.isFinite(candidate.metrics.atr15mPct) && candidate.metrics.atr15mPct > 0) {
        atr15mBySymbol.set(symbol, candidate.metrics.atr15mPct);
      }
      opportunities.push({
        symbol,
        cursor,
        bar,
        visible15m,
        visible4h,
        candidate,
        volumeProfile: precomputedVp,
        oiChange1hPct: oiSnap.oiChange1hPct,
        oiChange4hPct: oiSnap.oiChange4hPct,
        fundingRate: latestFunding,
      });
    }

    // 选票排序：v3 走横截面百分位 + 多原型四轨排序，v2 保持纯按综合分降序
    if (useAi500V3 && opportunities.length > 0) {
      const oppBySymbol = new Map(opportunities.map((o) => [o.symbol, o]));
      const rankedResult = rankAi500Candidates(
        opportunities.map((o) => o.candidate),
        {
          topN: Math.max(AI500_DEFAULTS.topN, opportunities.length),
          strongThreshold: AI500_DEFAULTS.strongThreshold,
          watchThreshold: AI500_DEFAULTS.watchThreshold,
        },
      );
      const selected = selectMultiArchetypeCandidates(rankedResult.ranked, {
        topN: Math.max(AI500_DEFAULTS.topN, opportunities.length),
      });
      const orderedOpps: ScoredOpportunity[] = [];
      const seen = new Set<string>();
      for (const c of selected) {
        const opp = oppBySymbol.get(c.symbol);
        if (opp && !seen.has(c.symbol)) {
          orderedOpps.push(opp);
          seen.add(c.symbol);
        }
      }
      for (const opp of opportunities) {
        if (!seen.has(opp.symbol)) orderedOpps.push(opp);
      }
      opportunities.length = 0;
      opportunities.push(...orderedOpps);
    } else {
      opportunities.sort((a, b) => b.candidate.score - a.candidate.score);
    }

    // V3 严格零前视全市场格局识别器 V2（仅当 profile.useRegimeV2 === true 时启用）
    let btcRegimeV2: MarketRegimeV2Result | null = null;
    if (profile.useRegimeV2 && btcCursor) {
      let bUp = 0;
      let bTotal = 0;
      for (const opp of opportunities) {
        const last4h = opp.visible4h[opp.visible4h.length - 1];
        if (!last4h || last4h.closeTime > T || !(last4h.open > 0) || !Number.isFinite(last4h.close)) continue;
        bTotal += 1;
        if (last4h.close > last4h.open) bUp += 1;
      }
      const atrVals = [...atr15mBySymbol.values()].filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
      const medianAtr =
        atrVals.length === 0
          ? null
          : atrVals.length % 2 === 1
            ? atrVals[Math.floor(atrVals.length / 2)]!
            : (atrVals[atrVals.length / 2 - 1]! + atrVals[atrVals.length / 2]!) / 2;
      const btc4hVisible = btcCursor.klines4h
        ? btcCursor.klines4h.slice(
            Math.max(0, btcCursor.lastSeen4hIdx + 1 - LOOKBACK_4H_MACRO),
            btcCursor.lastSeen4hIdx + 1,
          )
        : btcCursor.derived4h.slice(-LOOKBACK_4H_MACRO);
      btcRegimeV2 = classifyMarketRegimeV2({
        btcKlines4h: btc4hVisible,
        universeBreadth4hUpRatio: bTotal >= 4 ? bUp / bTotal : null,
        universeMedianAtr15mPct: medianAtr,
        nowMs: T,
      });
    }

    const breakerActive =
      profile.enableCircuitBreaker === true &&
      (totalDrawdownHalted || dailyBreakerTrippedBeijingDay === stepBeijingDay);

    for (const opp of opportunities) {
      const { symbol, cursor, bar, visible15m, candidate } = opp;
      if (openPositions.has(symbol) || pendingLimits.has(symbol)) continue;

      const pushTrace = (
        action: ReplayBarTraceEntry['action'],
        reason?: string,
      ): void => {
        if (!trace) return;
        trace.push({
          barIndex: barStep,
          time: T,
          symbol,
          score: candidate.score,
          tier: candidate.tier,
          bias: candidate.bias,
          action,
          ...(reason !== undefined ? { reason } : {}),
          ...(cursor.oiSeries
            ? { oiChange1hPct: opp.oiChange1hPct, oiChange4hPct: opp.oiChange4hPct }
            : {}),
          ...(cursor.fundingSeries ? { fundingRate: opp.fundingRate } : {}),
          ...(btcRegime !== null ? { btcMacroRegime: btcRegime.regime } : {}),
          ...(useAi500V3
            ? {
                archetype: candidate.archetype,
                archetypeScore: candidate.archetypeScore,
                wallBlocked: candidate.wallBlocked,
                qualified: candidate.qualified,
                headroomToWallAtr: candidate.headroomToWallAtr,
              }
            : {}),
        });
      };

      if (breakerActive) {
        pushTrace(
          'skipped',
          totalDrawdownHalted ? 'total_dd_circuit_breaker' : 'daily_circuit_breaker',
        );
        continue;
      }

      if (profile.useRegimeV2 && btcRegimeV2?.regime === 'dead_chop') {
        pushTrace('skipped', 'regime_v2_dead_chop');
        continue;
      }

      const coolUntil = cooldownUntilBar.get(symbol) ?? -1;
      if (barStep < coolUntil) {
        pushTrace('skipped', 'cooldown');
        continue;
      }

      if (candidate.bias === 'neutral') {
        pushTrace('skipped', 'neutral_bias');
        continue;
      }
      if (useAi500V3) {
        if (candidate.wallBlocked) {
          pushTrace('skipped', 'wall_blocked');
          continue;
        }
        if (candidate.archetype === 'compression') {
          pushTrace('skipped', 'compression_only');
          continue;
        }
        const isNonTradableArch = candidate.archetype === 'none';
        if (profile.blockNonTradableArchetypes && isNonTradableArch) {
          pushTrace('skipped', 'non_tradable_archetype');
          continue;
        }
        if (
          profile.blockNonTradableInChopOnly &&
          btcRegime?.regime === 'range_chop' &&
          isNonTradableArch
        ) {
          pushTrace('skipped', 'chop_non_tradable_archetype');
          continue;
        }
        if (profile.requireMinScoreEvenIfQualified && candidate.score < effectiveMinScore) {
          pushTrace('skipped', 'below_min_score');
          continue;
        }
        if (!candidate.qualified && candidate.score < effectiveMinScore) {
          pushTrace('skipped', 'below_min_score');
          continue;
        }
      } else if (candidate.score < effectiveMinScore) {
        pushTrace('skipped', 'below_min_score');
        continue;
      }

      if (
        profile.chopMaxPositions !== undefined &&
        profile.chopMaxPositions > 0 &&
        btcRegime?.regime === 'range_chop' &&
        openPositions.size + pendingLimits.size >= profile.chopMaxPositions
      ) {
        pushTrace('skipped', 'chop_max_positions');
        continue;
      }

      const isLowErRangeChop =
        hasLowErRangeChopSwitch &&
        btcRegime !== null &&
        btcRegime.regime === 'range_chop' &&
        btcRegime.efficiencyRatio < RANGE_CHOP_LOW_ER_THRESHOLD;

      if (
        rangeChopMaxPositions !== null &&
        isLowErRangeChop &&
        openPositions.size + pendingLimits.size >= rangeChopMaxPositions
      ) {
        pushTrace('skipped', 'range_chop_max_positions');
        continue;
      }

      const equityNow = computeMarkToMarketEquity(latestPrices);
      if (!(equityNow > 0)) break;

      const side: PositionSide = candidate.bias;
      const isLong = side === 'long';

      // 可选：同方向连亏冷却（与生产 computeSameDirectionLossCooldown 1:1 对齐）
      if (
        profile.sameDirectionLossCooldownMinutes !== undefined &&
        profile.sameDirectionLossCooldownMinutes > 0 &&
        trades.length > 0
      ) {
        const dirCd = computeSameDirectionLossCooldown(
          trades
            .slice(-16)
            .reverse()
            .map((t) => ({ side: t.side, netPnl: t.netPnl, realizedR: t.rMultiple, closedAtMs: t.exitTime })),
          T,
          equityNow,
          profile.riskPerTradePercent,
          {
            streakThreshold:
              profile.sameDirectionLossCooldownStreak ?? SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.streakThreshold,
            cooldownMinutes: profile.sameDirectionLossCooldownMinutes,
          },
        );
        const activeCd = isLong ? dirCd.long : dirCd.short;
        if (activeCd && activeCd.untilMs > T) {
          pushTrace('skipped', 'same_direction_loss_cooldown');
          continue;
        }
      }

      if (profile.maxSameSidePositions !== undefined && profile.maxSameSidePositions > 0) {
        let sameSideCount = 0;
        for (const p of openPositions.values()) {
          if (p.side === side) sameSideCount += 1;
        }
        for (const l of pendingLimits.values()) {
          if (l.side === side) sameSideCount += 1;
        }
        if (sameSideCount >= profile.maxSameSidePositions) {
          pushTrace('skipped', 'max_same_side_positions');
          continue;
        }
      }

      // BTC 4h 宏观 Regime 逆势门控（off / half_risk / block_counter）
      let macroRiskScale = 1.0;
      if (btcMacroMode !== 'off' && btcRegime !== null) {
        const isCounterMacro =
          (btcRegime.regime === 'bull_trend' && side === 'short') ||
          (btcRegime.regime === 'bear_trend' && side === 'long');
        if (isCounterMacro) {
          if (btcMacroMode === 'block_counter') {
            pushTrace('skipped', 'counter_btc_macro_regime');
            continue;
          }
          if (btcMacroMode === 'half_risk') {
            macroRiskScale = 0.5;
          }
        }
      }

      if (
        profile.blockIgnitionInChop &&
        btcRegime?.regime === 'range_chop' &&
        candidate.archetype === 'ignition'
      ) {
        pushTrace('skipped', 'chop_ignition_blocked');
        continue;
      }

      const atrVal =
        last(atr([...visible15m], Math.min(14, Math.max(3, visible15m.length - 1)))) ??
        bar.close * 0.015;
      if (
        profile.maxAtr15mPct !== undefined &&
        profile.maxAtr15mPct > 0 &&
        bar.close > 0 &&
        (atrVal / bar.close) * 100 > profile.maxAtr15mPct
      ) {
        pushTrace('skipped', 'atr15m_too_high');
        continue;
      }
      const vp = opp.volumeProfile ?? computeVolumeProfile(visible15m, bar.close);

      // 观察/偏弱档在 auto 模式下走回踩 Maker 限价单（非动量起爆/挤压原型才挂回踩限价），强关注或 market 模式走市价
      const isMomentumArchetype =
        candidate.archetype === 'ignition' || candidate.archetype === 'squeeze';
      const useLimitEntry =
        entryMode === 'auto' &&
        candidate.score < AI500_DEFAULTS.strongThreshold &&
        !isMomentumArchetype;
      let plannedEntry = bar.close;
      if (useLimitEntry) {
        const pullback = Math.min(bar.close * 0.0025, atrVal * 0.25);
        plannedEntry = isLong
          ? Math.max(1e-12, bar.close - pullback)
          : bar.close + pullback;
      }

      const effectiveProfileForLevels =
        profile.chopTakeProfitRMultiple !== undefined &&
        profile.chopTakeProfitRMultiple > 0 &&
        btcRegime?.regime === 'range_chop'
          ? { ...profile, takeProfitRMultiple: profile.chopTakeProfitRMultiple }
          : profile;
      const { stopLoss, takeProfit } = deriveStructuralLevels({
        side,
        entryPrice: plannedEntry,
        atr15m: atrVal,
        volumeProfile: vp,
        profile: effectiveProfileForLevels,
      });

      let effectiveRiskPct = profile.riskPerTradePercent;
      let effectiveMaxDirPct = profile.maxDirectionalRiskPercent;
      if (
        profile.chopRiskScale !== undefined &&
        profile.chopRiskScale > 0 &&
        profile.chopRiskScale < 1 &&
        btcRegime?.regime === 'range_chop'
      ) {
        effectiveRiskPct *= profile.chopRiskScale;
        effectiveMaxDirPct *= profile.chopRiskScale;
      }
      if (profile.enableDynamicDrawdownThrottle) {
        const dailyLossPct =
          dayStartEquity > 0 ? Math.max(0, ((dayStartEquity - equityNow) / dayStartEquity) * 100) : 0;
        const totalDdPct =
          realizedHighWaterEquity > 0
            ? Math.max(0, ((realizedHighWaterEquity - equityNow) / realizedHighWaterEquity) * 100)
            : 0;
        const recentClosedDesc = trades
          .slice(-12)
          .reverse()
          .map((t) => ({ netPnl: t.netPnl, realizedR: t.rMultiple }));
        const streakSummary = summarizeEffectiveTradeStreak(
          recentClosedDesc,
          equityNow,
          profile.riskPerTradePercent,
        );
        const throttle = computeDynamicRiskThrottle({
          dailyLossPercent: dailyLossPct,
          totalDrawdownPercent: totalDdPct,
          consecutiveLosses: streakSummary.consecutiveLosses,
          trendRecoveryConfirmed: streakSummary.trendRecoveryConfirmed,
          maxDailyLossPercent: cbMaxDailyLossPct,
          maxTotalDrawdownPercent: cbMaxTotalDdPct,
          tiers: profile.dynamicRiskTiers,
        });
        effectiveRiskPct *= throttle.scale;
        effectiveMaxDirPct *= throttle.scale;
      }

      // 叠加 BTC 4h 宏观 Regime 逆势半风险缩放（若启用 Regime V2 则同步叠加全市场风险系数）
      if (macroRiskScale < 1) {
        effectiveRiskPct *= macroRiskScale;
        effectiveMaxDirPct *= macroRiskScale;
      }
      if (profile.useRegimeV2 && btcRegimeV2 !== null && btcRegimeV2.riskScale < 1) {
        effectiveRiskPct *= btcRegimeV2.riskScale;
        effectiveMaxDirPct *= btcRegimeV2.riskScale;
      }

      // 可选 Phase 4 防御 1：BTC 4h 低效率震荡态（range_chop 且 ER < 0.25）单笔风险预算缩放
      if (rangeChopRiskScale !== null && isLowErRangeChop) {
        effectiveRiskPct *= rangeChopRiskScale;
      }

      // 可选 Phase 4 防御 2：同向持仓 48 根 15m 收益 Pearson 相关性降权（严格仅读 <= T 已收盘 bar）
      if (sameSideCorrelationScale !== null && openPositions.size > 0) {
        let maxSameSideCorr: number | null = null;
        for (const openPos of openPositions.values()) {
          if (openPos.side !== side) continue;
          const peerCursor = cursorBySymbol.get(openPos.symbol.toUpperCase());
          if (!peerCursor) continue;
          const r = computeCursorCorrelationAt(cursor, peerCursor, T);
          if (r !== null && (maxSameSideCorr === null || r > maxSameSideCorr)) {
            maxSameSideCorr = r;
          }
        }
        if (maxSameSideCorr !== null && maxSameSideCorr >= sameSideCorrelationThreshold) {
          effectiveRiskPct *= sameSideCorrelationScale;
        }
      }

      const riskUsd = (equityNow * effectiveRiskPct) / 100;
      const slDist = Math.abs(plannedEntry - stopLoss);
      let targetNotional = slDist > 0 ? (riskUsd / slDist) * plannedEntry : equityNow * 0.5;
      if (
        profile.maxSingleNotionalRatio !== undefined &&
        Number.isFinite(profile.maxSingleNotionalRatio) &&
        profile.maxSingleNotionalRatio > 0 &&
        equityNow > 0
      ) {
        targetNotional = Math.min(targetNotional, equityNow * profile.maxSingleNotionalRatio);
      }

      // 可选 Switch A 强平距 ≥ N×SL 硬约束自动降杠杆
      let plannedLeverage = strategyConfig.riskControl.altcoinMaxLeverage;
      if (profile.minLiqToSlMultiple && profile.minLiqToSlMultiple > 0 && plannedEntry > 0) {
        const stopDistPct = (slDist / plannedEntry) * 100;
        const maxSafeLev = Math.floor(100 / (stopDistPct * profile.minLiqToSlMultiple + 0.5));
        if (maxSafeLev < 1) {
          pushTrace('rejected', 'liq_distance_too_tight');
          continue;
        }
        plannedLeverage = Math.min(plannedLeverage, maxSafeLev);
      }

      const decision: Decision = {
        symbol,
        action: isLong ? 'open_long' : 'open_short',
        leverage: plannedLeverage,
        positionSizeUsd: targetNotional,
        entryType: useLimitEntry ? 'limit' : 'market',
        limitPrice: useLimitEntry ? plannedEntry : null,
        stopLoss,
        takeProfit,
        confidence: candidate.score,
        riskUsd,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: `AI500=${candidate.score}(${candidate.tier})`,
        setupScore: candidate.score,
        setupScoreBasis: 'ai500_replay',
        adjustments: [],
      };

      const usedMargin = totalUsedMargin();
      const positionsMap = new Map<string, PositionView>();
      for (const [sym, p] of openPositions.entries()) {
        positionsMap.set(sym, toPositionView(p, latestPrices.get(sym) ?? p.entryPrice));
      }
      const pendingExposures: DirectionalExposureItem[] = [...pendingLimits.values()].map((pe) => ({
        symbol: pe.symbol,
        side: pe.side,
        entryPrice: pe.limitPrice,
        stopLoss: pe.stopLoss,
        quantity: pe.quantity,
      }));

      const snapshots = new Map<string, MarketSnapshot>([
        [symbol, buildMinimalSnapshot(symbol, visible15m, bar.close, strategyConfig)],
      ]);

      const stepSize = cursor.series.stepSize ?? defaultStepSizeFor(bar.close);
      const minNotional =
        profile.minNotionalOverride ?? cursor.series.minNotional ?? defaultMinNotionalOf(symbol);

      const riskEnv: RiskEnvironment = {
        config: strategyConfig,
        account: {
          equity: equityNow,
          availableBalance: Math.max(0, equityNow - usedMargin),
          marginUsed: usedMargin,
          positionCount: openPositions.size + pendingLimits.size,
        },
        positions: positionsMap,
        pendingSymbols: new Set(pendingLimits.keys()),
        snapshots,
        minNotionalOf: () => minNotional,
        quantityFor: (_sym, notionalUsd, px) => (px > 0 ? floorToStep(notionalUsd / px, stepSize) : 0),
        quantityUpFor: (_sym, qty) => bumpOneStep(qty, stepSize),
        entriesThisCycle: 0,
        entriesLastHour: 0,
        roundTripFeeRate: profile.roundTripFeeRate,
        minLiquidationToStopMultiple: profile.minLiqToSlMultiple ?? 0,
        managedGuard: {
          radarBySymbol,
          atr15mBySymbol,
          strongThreshold: entryMode === 'market' ? effectiveMinScore : AI500_DEFAULTS.strongThreshold,
          enforceWatchTierGuard: false,
          watchTierMode: profile.allowWatchTier || entryMode === 'auto' ? 'half_risk' : 'block',
          allowPassiveLimitEntry: entryMode === 'auto',
          watchMaxRiskPercent: Math.max(0.5, profile.riskPerTradePercent * 0.5),
          watchMaxLeverageMajor: Math.min(10, profile.maxLeverage),
          watchMaxLeverageAlt: Math.min(8, profile.maxLeverage),
          maxDirectionalRiskPercent: effectiveMaxDirPct,
          minInitialStopAtr15m: Math.max(
            0.5,
            Math.min(
              MANAGED_GUARD_DEFAULTS.minInitialStopAtr15m,
              (profile.stopLossAtrMultiple ?? 2.0) * 0.85,
            ),
          ),
          minInitialStopPct:
            profile.minStopLossPct !== undefined &&
            Number.isFinite(profile.minStopLossPct) &&
            profile.minStopLossPct >= 0
              ? profile.minStopLossPct
              : 0.9,
          maxInitialStopPct:
            profile.maxInitialStopPct !== undefined &&
            Number.isFinite(profile.maxInitialStopPct) &&
            profile.maxInitialStopPct >= 0
              ? profile.maxInitialStopPct
              : 6.0,
          ...(profile.freeRollBonusSlots !== undefined && Number.isFinite(profile.freeRollBonusSlots)
            ? { freeRollBonusSlots: Math.max(0, Math.floor(profile.freeRollBonusSlots)) }
            : {}),
          maxSingleNotionalEquityRatio:
            profile.maxSingleNotionalRatio !== undefined &&
            Number.isFinite(profile.maxSingleNotionalRatio) &&
            profile.maxSingleNotionalRatio >= 0
              ? profile.maxSingleNotionalRatio
              : 0,
          pendingExposures,
        },
      };

      const verdict = riskEngine.review([decision], riskEnv);
      const approved = verdict.approved[0];
      if (!approved || !approved.quantity || approved.quantity <= 0 || approved.stopLoss === null) {
        pushTrace('rejected', verdict.rejected[0]?.reason ?? 'risk_rejected');
        continue;
      }

      if (approved.entryType === 'limit' && (approved.limitPrice ?? 0) > 0) {
        const limitPx = approved.limitPrice as number;
        const limitNotional = approved.quantity * limitPx;
        pendingLimits.set(symbol, {
          symbol,
          side,
          limitPrice: limitPx,
          stopLoss: approved.stopLoss,
          takeProfit: approved.takeProfit,
          quantity: approved.quantity,
          leverage: approved.leverage,
          notionalUsd: limitNotional,
          marginUsed: limitNotional / Math.max(1, approved.leverage),
          entryScore: candidate.score,
          entryTier: candidate.tier,
          ...(useAi500V3
            ? {
                entryArchetype: candidate.archetype,
                entryArchetypeScore: candidate.archetypeScore,
              }
            : {}),
          placedBarIndex: barStep,
          expiresAtTime: T + PENDING_LIMIT_TIMEOUT_MS,
        });
        pushTrace('placed_limit');
      } else {
        const fillPrice = isLong ? bar.close * (1 + slip) : bar.close * (1 - slip);
        const fillNotional = approved.quantity * fillPrice;
        const entryFee = fillNotional * oneWayFeeRate;

        // 保证止损位于实际滑点成交价的安全一侧
        const safeSl = isLong
          ? Math.min(approved.stopLoss, fillPrice * 0.999)
          : Math.max(approved.stopLoss, fillPrice * 1.001);
        const safeTp =
          approved.takeProfit !== null
            ? isLong
              ? Math.max(approved.takeProfit, fillPrice * 1.001)
              : Math.min(approved.takeProfit, fillPrice * 0.999)
            : null;

        const openedPos: OpenSimPosition = {
          id: nextPositionId++,
          symbol,
          side,
          entryType: 'market',
          entryBarIndex: barStep,
          entryTime: T,
          entryPrice: fillPrice,
          initialStopLoss: safeSl,
          stopLoss: safeSl,
          takeProfit: safeTp,
          stopStage: 'initial',
          maePrice: computeMaePrice(side, fillPrice, safeSl, profile.maeMultipleOfSl),
          liquidationPrice: null,
          quantity: approved.quantity,
          leverage: approved.leverage,
          notionalUsd: fillNotional,
          marginUsed: fillNotional / Math.max(1, approved.leverage),
          entryFee,
          accumulatedFundingFee: 0,
          nextFundingIdx: cursor.lastSeenFundingIdx + 1,
          entryScore: candidate.score,
          entryTier: candidate.tier,
          ...(useAi500V3
            ? {
                entryArchetype: candidate.archetype,
                entryArchetypeScore: candidate.archetypeScore,
              }
            : {}),
          peakPnlPercent: 0,
        };
        if (profile.simulateLiquidation) {
          openedPos.liquidationPrice = computeIsolatedLiquidationPrice(openedPos);
        }
        openPositions.set(symbol, openedPos);
        pushTrace('entered_market');
      }
    }

    // 3.5) 可选 P2 正交震荡剧本 B：箱体扫损回收反转（严格零前视，默认关闭）
    if (profile.enableSweepReversion && !breakerActive) {
      const regimeForSweep: MarketRegimeV2 = btcRegimeV2
        ? btcRegimeV2.regime
        : btcRegime?.regime === 'bull_trend'
          ? 'trend_bull'
          : btcRegime?.regime === 'bear_trend'
            ? 'trend_bear'
            : 'range_active';
      const allowSweep = btcRegimeV2 ? btcRegimeV2.sweepWeight > 0 : regimeForSweep !== 'dead_chop';
      if (allowSweep) {
        const sweepHits: Array<{ opp: ScoredOpportunity; sig: SweepReversionSignal }> = [];
        for (const opp of opportunities) {
          if (openPositions.has(opp.symbol) || pendingLimits.has(opp.symbol)) continue;
          const coolUntil = cooldownUntilBar.get(opp.symbol) ?? -1;
          if (barStep < coolUntil) continue;
          const sig = detectSweepReversion({
            symbol: opp.symbol,
            klines15m: opp.visible15m,
            klines4h: opp.visible4h,
            marketRegime: regimeForSweep,
            nowMs: T,
          });
          if (sig) sweepHits.push({ opp, sig });
        }
        sweepHits.sort((a, b) => b.sig.score - a.sig.score);

        for (const { opp, sig } of sweepHits) {
          const { symbol, cursor, bar, visible15m } = opp;
          if (openPositions.has(symbol) || pendingLimits.has(symbol)) continue;
          if (
            profile.chopMaxPositions !== undefined &&
            profile.chopMaxPositions > 0 &&
            btcRegime?.regime === 'range_chop' &&
            openPositions.size + pendingLimits.size >= profile.chopMaxPositions
          ) {
            break;
          }
          const isLowErRangeChop =
            hasLowErRangeChopSwitch &&
            btcRegime !== null &&
            btcRegime.regime === 'range_chop' &&
            btcRegime.efficiencyRatio < RANGE_CHOP_LOW_ER_THRESHOLD;
          if (
            rangeChopMaxPositions !== null &&
            isLowErRangeChop &&
            openPositions.size + pendingLimits.size >= rangeChopMaxPositions
          ) {
            break;
          }
          const equityNow = computeMarkToMarketEquity(latestPrices);
          if (!(equityNow > 0)) break;
          const side: PositionSide = sig.side;
          const isLong = side === 'long';
          if (
            profile.sameDirectionLossCooldownMinutes !== undefined &&
            profile.sameDirectionLossCooldownMinutes > 0 &&
            trades.length > 0
          ) {
            const dirCd = computeSameDirectionLossCooldown(
              trades
                .slice(-16)
                .reverse()
                .map((t) => ({ side: t.side, netPnl: t.netPnl, realizedR: t.rMultiple, closedAtMs: t.exitTime })),
              T,
              equityNow,
              profile.riskPerTradePercent,
              {
                streakThreshold:
                  profile.sameDirectionLossCooldownStreak ?? SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.streakThreshold,
                cooldownMinutes: profile.sameDirectionLossCooldownMinutes,
              },
            );
            const activeCd = isLong ? dirCd.long : dirCd.short;
            if (activeCd && activeCd.untilMs > T) continue;
          }
          if (profile.maxSameSidePositions !== undefined && profile.maxSameSidePositions > 0) {
            let sameSideCount = 0;
            for (const p of openPositions.values()) if (p.side === side) sameSideCount += 1;
            for (const l of pendingLimits.values()) if (l.side === side) sameSideCount += 1;
            if (sameSideCount >= profile.maxSameSidePositions) continue;
          }

          let effectiveRiskPct = profile.riskPerTradePercent * (btcRegimeV2 ? btcRegimeV2.riskScale : 1);
          let effectiveMaxDirPct = profile.maxDirectionalRiskPercent * (btcRegimeV2 ? btcRegimeV2.riskScale : 1);
          if (profile.enableDynamicDrawdownThrottle) {
            const dailyLossPct =
              dayStartEquity > 0 ? Math.max(0, ((dayStartEquity - equityNow) / dayStartEquity) * 100) : 0;
            const totalDdPct =
              realizedHighWaterEquity > 0
                ? Math.max(0, ((realizedHighWaterEquity - equityNow) / realizedHighWaterEquity) * 100)
                : 0;
            const recentClosedDesc = trades
              .slice(-12)
              .reverse()
              .map((t) => ({ netPnl: t.netPnl, realizedR: t.rMultiple }));
            const streakSummary = summarizeEffectiveTradeStreak(
              recentClosedDesc,
              equityNow,
              profile.riskPerTradePercent,
            );
            const throttle = computeDynamicRiskThrottle({
              dailyLossPercent: dailyLossPct,
              totalDrawdownPercent: totalDdPct,
              consecutiveLosses: streakSummary.consecutiveLosses,
              trendRecoveryConfirmed: streakSummary.trendRecoveryConfirmed,
              maxDailyLossPercent: cbMaxDailyLossPct,
              maxTotalDrawdownPercent: cbMaxTotalDdPct,
              tiers: profile.dynamicRiskTiers,
            });
            effectiveRiskPct *= throttle.scale;
            effectiveMaxDirPct *= throttle.scale;
          }
          if (rangeChopRiskScale !== null && isLowErRangeChop) {
            effectiveRiskPct *= rangeChopRiskScale;
          }
          if (sameSideCorrelationScale !== null && openPositions.size > 0) {
            let maxSameSideCorr: number | null = null;
            for (const openPos of openPositions.values()) {
              if (openPos.side !== side) continue;
              const peerCursor = cursorBySymbol.get(openPos.symbol.toUpperCase());
              if (!peerCursor) continue;
              const r = computeCursorCorrelationAt(cursor, peerCursor, T);
              if (r !== null && (maxSameSideCorr === null || r > maxSameSideCorr)) {
                maxSameSideCorr = r;
              }
            }
            if (maxSameSideCorr !== null && maxSameSideCorr >= sameSideCorrelationThreshold) {
              effectiveRiskPct *= sameSideCorrelationScale;
            }
          }

          const plannedEntry = bar.close;
          const slDist = Math.abs(plannedEntry - sig.stopLoss);
          if (!(slDist > 0)) continue;
          const riskUsd = (equityNow * effectiveRiskPct) / 100;
          let targetNotional = (riskUsd / slDist) * plannedEntry;
          if (
            profile.maxSingleNotionalRatio !== undefined &&
            Number.isFinite(profile.maxSingleNotionalRatio) &&
            profile.maxSingleNotionalRatio > 0 &&
            equityNow > 0
          ) {
            targetNotional = Math.min(targetNotional, equityNow * profile.maxSingleNotionalRatio);
          }
          let plannedLeverage = strategyConfig.riskControl.altcoinMaxLeverage;
          if (profile.minLiqToSlMultiple && profile.minLiqToSlMultiple > 0 && plannedEntry > 0) {
            const stopDistPct = (slDist / plannedEntry) * 100;
            const maxSafeLev = Math.floor(100 / (stopDistPct * profile.minLiqToSlMultiple + 0.5));
            if (maxSafeLev < 1) continue;
            plannedLeverage = Math.min(plannedLeverage, maxSafeLev);
          }
          const decision: Decision = {
            symbol,
            action: isLong ? 'open_long' : 'open_short',
            leverage: plannedLeverage,
            positionSizeUsd: targetNotional,
            entryType: 'market',
            limitPrice: null,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            confidence: sig.score,
            riskUsd,
            reducePercent: null,
            reduceQuantity: null,
            reasoning: sig.reason,
            setupScore: sig.score,
            setupScoreBasis: 'sweep_reversion_replay',
            adjustments: [],
          };
          const usedMargin = totalUsedMargin();
          const positionsMap = new Map<string, PositionView>();
          for (const [sym, p] of openPositions.entries()) {
            positionsMap.set(sym, toPositionView(p, latestPrices.get(sym) ?? p.entryPrice));
          }
          const pendingExposures: DirectionalExposureItem[] = [...pendingLimits.values()].map((pe) => ({
            symbol: pe.symbol,
            side: pe.side,
            entryPrice: pe.limitPrice,
            stopLoss: pe.stopLoss,
            quantity: pe.quantity,
          }));
          const snapshots = new Map<string, MarketSnapshot>([
            [symbol, buildMinimalSnapshot(symbol, visible15m, bar.close, strategyConfig)],
          ]);
          const stepSize = cursor.series.stepSize ?? defaultStepSizeFor(bar.close);
          const minNotional =
            profile.minNotionalOverride ?? cursor.series.minNotional ?? defaultMinNotionalOf(symbol);
          const verdict = riskEngine.review([decision], {
            config: strategyConfig,
            account: {
              equity: equityNow,
              availableBalance: Math.max(0, equityNow - usedMargin),
              marginUsed: usedMargin,
              positionCount: openPositions.size + pendingLimits.size,
            },
            positions: positionsMap,
            pendingSymbols: new Set(pendingLimits.keys()),
            snapshots,
            minNotionalOf: () => minNotional,
            quantityFor: (_sym, notionalUsd, px) => (px > 0 ? floorToStep(notionalUsd / px, stepSize) : 0),
            quantityUpFor: (_sym, qty) => bumpOneStep(qty, stepSize),
            entriesThisCycle: 0,
            entriesLastHour: 0,
            roundTripFeeRate: profile.roundTripFeeRate,
            minLiquidationToStopMultiple: profile.minLiqToSlMultiple ?? 0,
            managedGuard: {
              playbook: 'sweep_reversion',
              radarBySymbol,
              atr15mBySymbol,
              strongThreshold: 62,
              enforceWatchTierGuard: false,
              watchTierMode: 'half_risk',
              allowPassiveLimitEntry: false,
              watchMaxRiskPercent: Math.max(0.5, profile.riskPerTradePercent * 0.5),
              watchMaxLeverageMajor: Math.min(10, profile.maxLeverage),
              watchMaxLeverageAlt: Math.min(8, profile.maxLeverage),
              maxDirectionalRiskPercent: effectiveMaxDirPct,
              minInitialStopAtr15m: 1.0,
              minInitialStopPct: 0.8,
              maxInitialStopPct: Math.min(4.5, profile.maxInitialStopPct ?? 6.0),
              ...(profile.freeRollBonusSlots !== undefined && Number.isFinite(profile.freeRollBonusSlots)
                ? { freeRollBonusSlots: Math.max(0, Math.floor(profile.freeRollBonusSlots)) }
                : {}),
              maxSingleNotionalEquityRatio:
                profile.maxSingleNotionalRatio !== undefined &&
                Number.isFinite(profile.maxSingleNotionalRatio) &&
                profile.maxSingleNotionalRatio >= 0
                  ? profile.maxSingleNotionalRatio
                  : 0,
              pendingExposures,
            },
          });
          const approved = verdict.approved[0];
          if (!approved || !approved.quantity || approved.quantity <= 0 || approved.stopLoss === null) continue;
          const fillPrice = isLong ? bar.close * (1 + slip) : bar.close * (1 - slip);
          const fillNotional = approved.quantity * fillPrice;
          const entryFee = fillNotional * oneWayFeeRate;
          const safeSl = isLong
            ? Math.min(approved.stopLoss, fillPrice * 0.999)
            : Math.max(approved.stopLoss, fillPrice * 1.001);
          const safeTp =
            approved.takeProfit !== null
              ? isLong
                ? Math.max(approved.takeProfit, fillPrice * 1.001)
                : Math.min(approved.takeProfit, fillPrice * 0.999)
              : null;
          const openedPos: OpenSimPosition = {
            id: nextPositionId++,
            symbol,
            side,
            entryType: 'market',
            entryBarIndex: barStep,
            entryTime: T,
            entryPrice: fillPrice,
            initialStopLoss: safeSl,
            stopLoss: safeSl,
            takeProfit: safeTp,
            stopStage: 'initial',
            maePrice: computeMaePrice(side, fillPrice, safeSl, profile.maeMultipleOfSl),
            liquidationPrice: null,
            quantity: approved.quantity,
            leverage: approved.leverage,
            notionalUsd: fillNotional,
            marginUsed: fillNotional / Math.max(1, approved.leverage),
            entryFee,
            accumulatedFundingFee: 0,
            nextFundingIdx: cursor.lastSeenFundingIdx + 1,
            entryScore: sig.score,
            entryTier: sig.score >= 75 ? 'strong' : 'watch',
            playbook: 'sweep_reversion',
            timeStopHoursOverride: sig.timeStopHours,
            peakPnlPercent: 0,
          };
          if (profile.simulateLiquidation) {
            openedPos.liquidationPrice = computeIsolatedLiquidationPrice(openedPos);
          }
          openPositions.set(symbol, openedPos);
        }
      }
    }

    // 4) 记录本根收盘时的逐 bar 盯市净值与最大回撤（曲线报告保留 MTM 峰谷回撤口径）
    const mtmEquity = computeMarkToMarketEquity(latestPrices);
    if (mtmEquity > mtmHighWaterEquity) mtmHighWaterEquity = mtmEquity;
    const ddPct = mtmHighWaterEquity > 0 ? ((mtmHighWaterEquity - mtmEquity) / mtmHighWaterEquity) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    equityCurve.push({
      time: T,
      equity: mtmEquity,
      drawdownPct: round4(ddPct),
    });
  }

  // 5) 回测结束强制按末根收盘价平掉所有未结持仓，确保净值闭环：`finalEquity === initialEquity + sum(netPnl)`
  const lastTime =
    lastEvaluatedTime > 0
      ? lastEvaluatedTime
      : timeline.length > 0
        ? timeline[timeline.length - 1]!
        : 0;
  const lastBarIdx = lastEvaluatedTime > 0 ? lastEvaluatedBarIdx : Math.max(0, timeline.length - 1);
  for (const pos of [...openPositions.values()]) {
    const px = latestPrices.get(pos.symbol) ?? pos.entryPrice;
    const exitPrice = pos.side === 'long' ? Math.max(1e-12, px * (1 - slip)) : px * (1 + slip);
    closePosition(pos, exitPrice, lastTime, lastBarIdx, 'end_of_data');
  }
  pendingLimits.clear();

  // 更新最终净值点与最大回撤
  if (walletBalance > mtmHighWaterEquity) mtmHighWaterEquity = walletBalance;
  const finalDd = mtmHighWaterEquity > 0 ? ((mtmHighWaterEquity - walletBalance) / mtmHighWaterEquity) * 100 : 0;
  if (finalDd > maxDrawdownPct) maxDrawdownPct = finalDd;
  if (equityCurve.length > 0) {
    equityCurve[equityCurve.length - 1] = {
      time: lastTime,
      equity: walletBalance,
      drawdownPct: round4(finalDd),
    };
  }

  // 6) 汇总绩效统计与 AI500 分档单调性审计
  const totalTrades = trades.length;
  const winningTrades = trades.filter((t) => t.netPnl > 0).length;
  const losingTrades = trades.filter((t) => t.netPnl < 0).length;
  const winRatePct = totalTrades > 0 ? round2((winningTrades / totalTrades) * 100) : 0;

  let grossProfit = 0;
  let grossLoss = 0;
  let netWinSum = 0;
  let netLossSum = 0;
  let totalFees = 0;
  let totalFundingFee = 0;
  let totalNetPnl = 0;
  let sumR = 0;
  let sumHoldHours = 0;

  const closeReasonCounts: Record<ReplayCloseReason, number> = {
    stop_loss: 0,
    breakeven_stop: 0,
    trailing_stop: 0,
    take_profit: 0,
    mae_stop: 0,
    time_stop: 0,
    liquidation: 0,
    end_of_data: 0,
  };

  for (const t of trades) {
    if (t.grossPnl > 0) grossProfit += t.grossPnl;
    else if (t.grossPnl < 0) grossLoss += Math.abs(t.grossPnl);

    if (t.netPnl > 0) netWinSum += t.netPnl;
    else if (t.netPnl < 0) netLossSum += Math.abs(t.netPnl);

    totalFees += t.fee;
    totalFundingFee += t.fundingFee;
    totalNetPnl += t.netPnl;
    sumR += t.rMultiple;
    sumHoldHours += t.holdingHours;
    closeReasonCounts[t.closeReason] += 1;
  }

  const finalEquity = initialEquity + totalNetPnl;
  const totalReturnPct = initialEquity > 0 ? ((finalEquity - initialEquity) / initialEquity) * 100 : 0;
  const feeToGrossProfitRatio = grossProfit > 0 ? totalFees / grossProfit : 0;
  const profitFactor =
    netLossSum > 0 ? netWinSum / netLossSum : netWinSum > 0 ? Number.POSITIVE_INFINITY : 0;
  const avgR = totalTrades > 0 ? sumR / totalTrades : 0;
  const avgHoldingHours = totalTrades > 0 ? sumHoldHours / totalTrades : 0;

  return {
    profileId: profile.id,
    profileName: profile.name,
    config: profile,
    initialEquity,
    finalEquity,
    totalReturnPct: round2(totalReturnPct),
    maxDrawdownPct: round2(maxDrawdownPct),
    totalTrades,
    winningTrades,
    losingTrades,
    winRatePct,
    grossProfit,
    grossLoss,
    totalFees,
    totalFundingFee,
    feeToGrossProfitRatio: round4(feeToGrossProfitRatio),
    totalNetPnl,
    profitFactor: Number.isFinite(profitFactor) ? round2(profitFactor) : profitFactor,
    avgR: round4(avgR),
    avgHoldingHours: round2(avgHoldingHours),
    liquidationCount: closeReasonCounts.liquidation,
    circuitBreakerTriggeredDays,
    totalDrawdownHalted,
    closeReasonCounts,
    tierAudit: buildTierAudit(trades),
    trades,
    equityCurve,
    ...(trace !== undefined ? { trace } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/*  Multi-Profile Comparison & Report Formatter                                */
/* -------------------------------------------------------------------------- */

/**
 * 在同一份多币种历史 K 线数据集上并排运行多套策略参数并生成横向对比报告。
 */
export function compareReplayProfiles(
  dataset: ReplayDataset,
  profiles: readonly ReplayProfileConfig[],
): ReplayComparisonResult {
  const reports = profiles.map((p) => runManagedReplay(dataset, p));
  const symbols = dataset.symbols.map((s) => s.symbol);

  let startTime: number | null = null;
  let endTime: number | null = null;
  const allTimes = new Set<number>();
  for (const s of dataset.symbols) {
    for (const k of s.klines15m) {
      allTimes.add(k.closeTime);
      if (startTime === null || k.openTime < startTime) startTime = k.openTime;
      if (endTime === null || k.closeTime > endTime) endTime = k.closeTime;
    }
  }

  let bestByReturn: string | null = null;
  let bestReturnVal = -Infinity;
  let bestByProfitFactor: string | null = null;
  let bestPfVal = -Infinity;
  let lowestDrawdown: string | null = null;
  let bestDdVal = Infinity;

  for (const r of reports) {
    if (r.totalReturnPct > bestReturnVal) {
      bestReturnVal = r.totalReturnPct;
      bestByReturn = r.profileId;
    }
    const pfScore = Number.isFinite(r.profitFactor)
      ? r.profitFactor
      : r.totalTrades > 0 && r.totalNetPnl > 0
        ? 999
        : 0;
    if (pfScore > bestPfVal) {
      bestPfVal = pfScore;
      bestByProfitFactor = r.profileId;
    }
    if (r.maxDrawdownPct < bestDdVal) {
      bestDdVal = r.maxDrawdownPct;
      lowestDrawdown = r.profileId;
    }
  }

  return {
    datasetLabel: dataset.label ?? `${symbols.join(',')} (${allTimes.size} bars)`,
    symbols,
    barCount: allTimes.size,
    startTime,
    endTime,
    reports,
    bestByReturn,
    bestByProfitFactor,
    lowestDrawdown,
  };
}

function fmtPf(pf: number): string {
  if (!Number.isFinite(pf)) return '∞';
  return pf.toFixed(2);
}

function fmtSigned(v: number, digits = 2, suffix = ''): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

/**
 * 将并排回测结果格式化为清晰的中文终端对比报表（含核心指标对比 + 平仓归因 + AI500 分档单调性审计）。
 */
export function formatReplayComparisonTable(comparison: ReplayComparisonResult): string {
  const lines: string[] = [];
  const startIso = comparison.startTime ? new Date(comparison.startTime).toISOString().slice(0, 16) : 'N/A';
  const endIso = comparison.endTime ? new Date(comparison.endTime).toISOString().slice(0, 16) : 'N/A';
  const spanDays =
    comparison.startTime !== null && comparison.endTime !== null
      ? ((comparison.endTime - comparison.startTime) / 86_400_000).toFixed(1)
      : '0.0';

  lines.push('================================================================================');
  lines.push(`智能托管 2.0 历史 K 线零前视回测对比报告 — ${comparison.datasetLabel}`);
  lines.push(
    `标的: ${comparison.symbols.join(', ')} | 时间跨度: ${startIso} ~ ${endIso} UTC (${spanDays} 天 / ${comparison.barCount} 根 15m)`,
  );
  lines.push('================================================================================');
  lines.push('');

  lines.push('【一、多策略核心绩效并排对比】');
  lines.push(
    '| 策略配置 | 起始→最终($) | 总收益% | MaxDD% | 笔数 | 胜率% | 毛利/毛损($) | 手续费($) | 费/毛利 | 净盈亏($) | PF | 均R | 均持仓(h) |',
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');

  for (const r of comparison.reports) {
    const feePctStr =
      r.grossProfit > 0 ? `${(r.feeToGrossProfitRatio * 100).toFixed(1)}%` : r.totalFees > 0 ? '∞' : '0.0%';
    lines.push(
      `| ${r.profileName} | ${r.initialEquity.toFixed(2)}→${r.finalEquity.toFixed(2)} | ${fmtSigned(r.totalReturnPct, 2, '%')} | -${r.maxDrawdownPct.toFixed(2)}% | ${r.totalTrades} | ${r.winRatePct.toFixed(1)}% | +${r.grossProfit.toFixed(2)}/-${r.grossLoss.toFixed(2)} | ${r.totalFees.toFixed(2)} | ${feePctStr} | ${fmtSigned(r.totalNetPnl, 2)} | ${fmtPf(r.profitFactor)} | ${fmtSigned(r.avgR, 2, 'R')} | ${r.avgHoldingHours.toFixed(1)}h |`,
    );
  }
  lines.push('');

  lines.push('【二、平仓原因分布】');
  lines.push('| 策略配置 | 止损SL | 保本BE | 追踪Trail | 止盈TP | MAE硬线 | 时间止损 | 强平Liq | 期末结算 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of comparison.reports) {
    const c = r.closeReasonCounts;
    lines.push(
      `| ${r.profileName} | ${c.stop_loss} | ${c.breakeven_stop} | ${c.trailing_stop} | ${c.take_profit} | ${c.mae_stop} | ${c.time_stop} | ${c.liquidation} | ${c.end_of_data} |`,
    );
  }
  lines.push('');

  lines.push('【三、AI500 评分分档单调性审计（strong ≥ 75 / watch 65–74 / skip < 65）】');
  for (const r of comparison.reports) {
    lines.push(`▶ ${r.profileName} — 判定: [${r.tierAudit.status}] ${r.tierAudit.summary}`);
    lines.push('  | 分档 | 笔数 | 胜率% | 均R | PF | 净盈亏($) | 手续费($) |');
    lines.push('  |---|---:|---:|---:|---:|---:|---:|');
    for (const tier of ['strong', 'watch', 'skip'] as const) {
      const b = r.tierAudit.buckets[tier];
      lines.push(
        `  | ${b.label} | ${b.trades} | ${b.winRatePct.toFixed(1)}% | ${fmtSigned(b.avgR, 2, 'R')} | ${fmtPf(b.profitFactor)} | ${fmtSigned(b.netPnl, 2)} | ${b.totalFees.toFixed(2)} |`,
      );
    }
  }

  lines.push('');
  lines.push(
    `综合领先：最高收益=[${comparison.bestByReturn ?? 'N/A'}] · 最高PF=[${comparison.bestByProfitFactor ?? 'N/A'}] · 最低回撤=[${comparison.lowestDrawdown ?? 'N/A'}]`,
  );
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/*  Institutional Statistics: Deflated Sharpe Ratio (2014) & Walk-Forward WFO  */
/* -------------------------------------------------------------------------- */

/** 标准正态分布 CDF（Abramowitz & Stegun 7.1.26，精度 ~1e-7）。 */
function normalCdf(x: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(x)) / Math.SQRT2);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-((x / Math.SQRT2) ** 2));
  const erf = x >= 0 ? y : -y;
  return 0.5 * (1 + erf);
}

/** 标准正态分布分位数函数 Φ⁻¹(p)（Acklam 近似，精度 ~1e-9）。 */
function normalInv(p: number): number {
  const clampedP = Math.max(1e-12, Math.min(1 - 1e-12, p));
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (clampedP < pl) {
    const q = Math.sqrt(-2 * Math.log(clampedP));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (clampedP > 1 - pl) {
    const q = Math.sqrt(-2 * Math.log(1 - clampedP));
    return -(
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  const q = clampedP - 0.5;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

/**
 * Bailey & López de Prado (2014) Deflated Sharpe Ratio（DSR，严格无重复 `√(N-1)` 缩放）：
 *
 *   Var(SR) = (1 - γ3·SR + ((γ4 - 1) / 4)·SR²) / (N - 1)
 *   SE(SR)  = √Var(SR)                              // 已含 1 / √(N - 1)
 *   SR0     = SE(SR) · [ (1 - γ)·Φ⁻¹(1 - 1/K) + γ·Φ⁻¹(1 - 1/(K·e)) ]
 *   z       = (SR - SR0) / SE(SR)                   // 严禁再乘 √(N - 1)！
 *   DSR     = Φ(z)
 */
export function computeDeflatedSharpeRatio(
  returns: readonly number[],
  trials = 1,
): DeflatedSharpeStats {
  const k = Math.max(1, Math.round(Number.isFinite(trials) ? trials : 1));
  const clean = returns.filter((r) => Number.isFinite(r));
  const n = clean.length;
  if (n < 4) {
    return {
      sharpePerPeriod: 0,
      thresholdSharpePerPeriod: 0,
      samples: n,
      trials: k,
      skew: 0,
      kurtosis: 3,
      seSharpe: 0,
      zScore: 0,
      dsr: 0,
    };
  }

  const mean = clean.reduce((s, r) => s + r, 0) / n;
  let sumSq = 0;
  for (const r of clean) sumSq += (r - mean) ** 2;
  const sampleVar = sumSq / (n - 1);
  const sampleSd = Math.sqrt(sampleVar);
  const popSd = Math.sqrt(sumSq / n);
  if (!(sampleSd > 1e-12) || !(popSd > 1e-12)) {
    return {
      sharpePerPeriod: 0,
      thresholdSharpePerPeriod: 0,
      samples: n,
      trials: k,
      skew: 0,
      kurtosis: 3,
      seSharpe: 0,
      zScore: 0,
      dsr: 0,
    };
  }

  const sharpePerPeriod = mean / sampleSd;
  let m3 = 0;
  let m4 = 0;
  for (const r of clean) {
    const z = (r - mean) / popSd;
    const z2 = z * z;
    m3 += z2 * z;
    m4 += z2 * z2;
  }
  const skew = m3 / n;
  const kurtosis = m4 / n;

  // Bailey & López de Prado (2014) Eq. (2): varSr 已除以 (n - 1)，seSharpe 直接为标准误
  const rawVarSr =
    (1 - skew * sharpePerPeriod + ((kurtosis - 1) / 4) * sharpePerPeriod ** 2) / (n - 1);
  const varSr = Number.isFinite(rawVarSr) && rawVarSr > 1e-12 ? rawVarSr : 1 / (n - 1);
  const seSharpe = Math.sqrt(varSr);

  const expectedMaxMultiplier =
    k < 2
      ? 0
      : (1 - EULER_GAMMA) * normalInv(1 - 1 / k) + EULER_GAMMA * normalInv(1 - 1 / (k * Math.E));
  const thresholdSharpePerPeriod = seSharpe * expectedMaxMultiplier;
  const zScore = (sharpePerPeriod - thresholdSharpePerPeriod) / seSharpe;
  const dsr = normalCdf(zScore);

  return {
    sharpePerPeriod: round4(sharpePerPeriod),
    thresholdSharpePerPeriod: round4(thresholdSharpePerPeriod),
    samples: n,
    trials: k,
    skew: round4(skew),
    kurtosis: round4(kurtosis),
    seSharpe: round4(seSharpe),
    zScore: round4(zScore),
    dsr: round4(dsr),
  };
}

function extractUtcDailyReturnEntries(
  equityCurve: readonly ReplayEquityPoint[],
  initialEquity: number,
): Array<{ utcDay: number; ret: number }> {
  if (equityCurve.length === 0 || !(initialEquity > 0)) return [];
  const dayLastEquity = new Map<number, number>();
  for (const pt of equityCurve) {
    const utcDay = Math.floor(pt.time / 86_400_000);
    dayLastEquity.set(utcDay, pt.equity);
  }
  const daysSorted = [...dayLastEquity.keys()].sort((a, b) => a - b);
  const dailyEntries: Array<{ utcDay: number; ret: number }> = [];
  let prev = initialEquity;
  for (const day of daysSorted) {
    const eq = dayLastEquity.get(day)!;
    const ret = prev > 0 ? (eq - prev) / prev : 0;
    dailyEntries.push({ utcDay: day, ret });
    prev = eq;
  }
  return dailyEntries;
}

function extractUtcDailyReturns(
  equityCurve: readonly ReplayEquityPoint[],
  initialEquity: number,
): number[] {
  return extractUtcDailyReturnEntries(equityCurve, initialEquity).map((e) => e.ret);
}

function computeAnnualizedSharpe(dailyReturns: readonly number[]): number {
  const n = dailyReturns.length;
  if (n < 2) return 0;
  const mean = dailyReturns.reduce((s, r) => s + r, 0) / n;
  let sumSq = 0;
  for (const r of dailyReturns) sumSq += (r - mean) ** 2;
  const sd = Math.sqrt(sumSq / (n - 1));
  if (!(sd > 1e-12)) return 0;
  return (mean / sd) * Math.sqrt(365);
}

function computeRMultipleTStat(trades: readonly ReplayTrade[]): number {
  const n = trades.length;
  if (n < 2) return 0;
  const mean = trades.reduce((s, t) => s + t.rMultiple, 0) / n;
  let sumSq = 0;
  for (const t of trades) sumSq += (t.rMultiple - mean) ** 2;
  const sd = Math.sqrt(sumSq / (n - 1));
  if (!(sd > 1e-12)) return 0;
  return mean / (sd / Math.sqrt(n));
}

function computeAnnualizedReturnPct(equityMultiple: number, days: number): number {
  if (!(days > 0)) return 0;
  if (!(equityMultiple > 0)) return -100;
  const raw = (Math.pow(equityMultiple, 365 / days) - 1) * 100;
  return Number.isFinite(raw) ? raw : equityMultiple >= 1 ? 999_999 : -100;
}

function computeCalmarRatio(annualizedReturnPct: number, maxDrawdownPct: number): number {
  if (maxDrawdownPct > 1e-9) {
    return annualizedReturnPct / maxDrawdownPct;
  }
  if (annualizedReturnPct > 0) return Number.POSITIVE_INFINITY;
  if (annualizedReturnPct < 0) return Number.NEGATIVE_INFINITY;
  return 0;
}

interface WalkForwardPlan {
  trials: number;
  effectiveFolds: number;
  foldWindows: Array<{ foldStart: number; foldEnd: number }>;
}

interface WalkForwardFoldExecution {
  foldReport: WalkForwardFoldReport;
  dailyEntries: Array<{ utcDay: number; ret: number }>;
}

function prepareWalkForwardPlan(
  dataset: ReplayDataset,
  profile: ReplayProfileConfig,
  options: WalkForwardOptions,
): WalkForwardPlan {
  const requestedFolds = Math.max(1, Math.round(options.folds ?? 3));
  const trials = Math.max(1, Math.round(options.trials ?? 1));
  const warmupBars = Math.max(20, profile.warmupBars15m ?? 64);

  const allCloseTimes = new Set<number>();
  for (const s of dataset.symbols) {
    for (const k of s.klines15m) allCloseTimes.add(k.closeTime);
  }
  const timeline = [...allCloseTimes].sort((a, b) => a - b);

  const defaultOosStart =
    timeline.length > 0
      ? timeline[Math.min(warmupBars, Math.max(0, timeline.length - 1))]!
      : 0;
  const oosStart = options.oosStartTime ?? defaultOosStart;
  const oosEnd = options.oosEndTime ?? (timeline.length > 0 ? timeline[timeline.length - 1]! : 0);
  const oosTimeline = timeline.filter((t) => t >= oosStart && t <= oosEnd);

  const effectiveFolds = Math.min(requestedFolds, Math.max(1, oosTimeline.length));
  const foldWindows: Array<{ foldStart: number; foldEnd: number }> = [];

  for (let f = 0; f < effectiveFolds; f += 1) {
    const startIdx = Math.floor((f * oosTimeline.length) / effectiveFolds);
    const endIdx = Math.max(
      startIdx,
      Math.floor(((f + 1) * oosTimeline.length) / effectiveFolds) - 1,
    );
    const foldStart = oosTimeline[startIdx] ?? oosStart;
    const foldEnd = oosTimeline[endIdx] ?? oosEnd;
    foldWindows.push({ foldStart, foldEnd });
  }

  return { trials, effectiveFolds, foldWindows };
}

function executeWalkForwardFold(params: {
  dataset: ReplayDataset;
  profile: ReplayProfileConfig;
  foldIdx: number;
  effectiveFolds: number;
  foldStart: number;
  foldEnd: number;
}): WalkForwardFoldExecution {
  const { dataset, profile, foldIdx, effectiveFolds, foldStart, foldEnd } = params;

  // 严格因果截断：只传入 <= foldEnd 的 K 线、OI 与资金费率，物理杜绝跨折前视泄漏
  const foldDataset: ReplayDataset = {
    label: `${dataset.label ?? 'WFO'} [Fold ${foldIdx + 1}/${effectiveFolds}]`,
    symbols: dataset.symbols.map((s) => ({
      ...s,
      klines15m: s.klines15m.filter((k) => k.closeTime <= foldEnd),
      ...(s.klines4h ? { klines4h: s.klines4h.filter((k) => k.closeTime <= foldEnd) } : {}),
      ...(s.oiSeries ? { oiSeries: s.oiSeries.filter((p) => p.timestamp <= foldEnd) } : {}),
      ...(s.fundingSeries
        ? { fundingSeries: s.fundingSeries.filter((p) => p.fundingTime <= foldEnd) }
        : {}),
    })),
  };

  const report = runManagedReplay(foldDataset, {
    ...profile,
    evaluationStartTime: foldStart,
    evaluationEndTime: foldEnd,
  });

  const spanDays = Math.max(1 / 24, (foldEnd - foldStart + FIFTEEN_MIN_MS) / 86_400_000);
  const eqMult = report.initialEquity > 0 ? report.finalEquity / report.initialEquity : 1;
  const annRet = computeAnnualizedReturnPct(eqMult, spanDays);
  const calmar = computeCalmarRatio(annRet, report.maxDrawdownPct);
  const dailyEntries = extractUtcDailyReturnEntries(report.equityCurve, report.initialEquity);
  const dailyReturns = dailyEntries.map((e) => e.ret);
  const sharpe = computeAnnualizedSharpe(dailyReturns);
  const tStat = computeRMultipleTStat(report.trades);

  return {
    dailyEntries,
    foldReport: {
      foldIndex: foldIdx + 1,
      startTime: foldStart,
      endTime: foldEnd,
      days: round2(spanDays),
      totalReturnPct: report.totalReturnPct,
      annualizedReturnPct: round2(annRet),
      maxDrawdownPct: report.maxDrawdownPct,
      calmar: Number.isFinite(calmar) ? round2(calmar) : calmar,
      sharpe: round2(sharpe),
      totalTrades: report.totalTrades,
      winRatePct: report.winRatePct,
      profitFactor: report.profitFactor,
      avgR: report.avgR,
      tStat: round2(tStat),
      totalFees: report.totalFees,
      totalFundingFee: report.totalFundingFee,
      liquidationCount: report.liquidationCount,
      dailyReturns,
      report,
    },
  };
}

function aggregateWalkForwardFolds(params: {
  profile: ReplayProfileConfig;
  trials: number;
  foldReports: WalkForwardFoldReport[];
  foldDailyEntryLists: Array<Array<{ utcDay: number; ret: number }>>;
}): WalkForwardReplayResult {
  const { profile, trials, foldReports, foldDailyEntryLists } = params;

  // 拼接所有 OOS 折的复利净值曲线与逐日收益
  let compoundedScale = 1.0;
  let stitchedPeak = 1.0;
  let stitchedMaxDrawdownPct = 0;
  let worstFoldMaxDrawdownPct = 0;
  let totalDays = 0;
  let positiveFolds = 0;
  let sumFoldReturnPct = 0;
  const dailyReturnByUtcDay = new Map<number, number>();
  const allTrades: ReplayTrade[] = [];

  for (let i = 0; i < foldReports.length; i += 1) {
    const fr = foldReports[i]!;
    const foldBaseEq = fr.report.initialEquity > 0 ? fr.report.initialEquity : 1;
    for (const pt of fr.report.equityCurve) {
      const stitchedEq = compoundedScale * (pt.equity / foldBaseEq);
      if (stitchedEq > stitchedPeak) stitchedPeak = stitchedEq;
      const dd = stitchedPeak > 0 ? ((stitchedPeak - stitchedEq) / stitchedPeak) * 100 : 0;
      if (dd > stitchedMaxDrawdownPct) stitchedMaxDrawdownPct = dd;
    }
    const foldMult = fr.report.finalEquity / foldBaseEq;
    compoundedScale = Math.max(0, compoundedScale * foldMult);
    if (compoundedScale > stitchedPeak) stitchedPeak = compoundedScale;
    const endDd = stitchedPeak > 0 ? ((stitchedPeak - compoundedScale) / stitchedPeak) * 100 : 0;
    if (endDd > stitchedMaxDrawdownPct) stitchedMaxDrawdownPct = endDd;

    if (fr.maxDrawdownPct > worstFoldMaxDrawdownPct) worstFoldMaxDrawdownPct = fr.maxDrawdownPct;
    totalDays += fr.days;
    if (fr.totalReturnPct > 0) positiveFolds += 1;
    sumFoldReturnPct += fr.totalReturnPct;
    // 跨折切分点若落在同一 UTC 日内，按日内两段复利合并为一个完整日收益，防止同日被拆成两个样本虚增 Sharpe/DSR 样本量
    for (const entry of foldDailyEntryLists[i] ?? []) {
      const prev = dailyReturnByUtcDay.get(entry.utcDay);
      dailyReturnByUtcDay.set(
        entry.utcDay,
        prev === undefined ? entry.ret : (1 + prev) * (1 + entry.ret) - 1,
      );
    }
    allTrades.push(...fr.report.trades);
  }
  const allDailyReturns = [...dailyReturnByUtcDay.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ret]) => ret);

  const compoundedReturnPct = (compoundedScale - 1) * 100;
  const meanFoldReturnPct = foldReports.length > 0 ? sumFoldReturnPct / foldReports.length : 0;
  const annualizedReturnPct = computeAnnualizedReturnPct(compoundedScale, Math.max(1 / 24, totalDays));
  const calmar = computeCalmarRatio(annualizedReturnPct, stitchedMaxDrawdownPct);
  const sharpe = computeAnnualizedSharpe(allDailyReturns);

  const totalTrades = allTrades.length;
  const wins = allTrades.filter((t) => t.netPnl > 0).length;
  const winRatePct = totalTrades > 0 ? round2((wins / totalTrades) * 100) : 0;
  let netWin = 0;
  let netLoss = 0;
  let totalFees = 0;
  let totalFundingFee = 0;
  let liquidationCount = 0;
  let sumR = 0;
  for (const t of allTrades) {
    if (t.netPnl > 0) netWin += t.netPnl;
    else if (t.netPnl < 0) netLoss += Math.abs(t.netPnl);
    totalFees += t.fee;
    totalFundingFee += t.fundingFee;
    if (t.closeReason === 'liquidation') liquidationCount += 1;
    sumR += t.rMultiple;
  }
  const profitFactor =
    netLoss > 0 ? netWin / netLoss : netWin > 0 ? Number.POSITIVE_INFINITY : 0;
  const avgR = totalTrades > 0 ? sumR / totalTrades : 0;
  const tStat = computeRMultipleTStat(allTrades);

  const dsrSeries = allDailyReturns.length >= 4 ? allDailyReturns : allTrades.map((t) => t.rMultiple);
  const dsrDetails = computeDeflatedSharpeRatio(dsrSeries, trials);

  return {
    profileId: profile.id,
    profileName: profile.name,
    config: profile,
    trials,
    folds: foldReports,
    totalDays: round2(totalDays),
    compoundedReturnPct: round2(compoundedReturnPct),
    meanFoldReturnPct: round2(meanFoldReturnPct),
    positiveFolds,
    annualizedReturnPct: round2(annualizedReturnPct),
    stitchedMaxDrawdownPct: round2(stitchedMaxDrawdownPct),
    worstFoldMaxDrawdownPct: round2(worstFoldMaxDrawdownPct),
    calmar: Number.isFinite(calmar) ? round2(calmar) : calmar,
    sharpe: round2(sharpe),
    totalTrades,
    winRatePct,
    profitFactor: Number.isFinite(profitFactor) ? round2(profitFactor) : profitFactor,
    avgR: round4(avgR),
    tStat: round2(tStat),
    dsr: dsrDetails.dsr,
    dsrDetails,
    totalFees,
    totalFundingFee,
    liquidationCount,
  };
}

/**
 * 机构级滚动多折 Walk-Forward Out-of-Sample（WFO）回放验证（同步版，供 CLI 与单测调用）：
 *   - 将 OOS 区间切分为 `folds` 个互不重叠的连续样本外窗口；
 *   - 每一折严格截断未来数据（仅喂入 `<= foldEnd` 的 K 线 / OI / 资金费率），
 *     并以 `evaluationStartTime = foldStart` 利用历史前缀完成 15m/4h EMA50 零前视预热；
 *   - 输出各折 OOS 收益、MaxDD、Calmar、年化 Sharpe、均 R、`t`-stat，
 *     并在跨折拼接的完整 OOS 收益曲线上用 Bailey & López de Prado (2014) 公式计算多重比较校正 DSR。
 */
export function runWalkForwardReplay(
  dataset: ReplayDataset,
  profile: ReplayProfileConfig,
  options: WalkForwardOptions = {},
): WalkForwardReplayResult {
  const plan = prepareWalkForwardPlan(dataset, profile, options);
  const foldReports: WalkForwardFoldReport[] = [];
  const foldDailyEntryLists: Array<Array<{ utcDay: number; ret: number }>> = [];

  for (let f = 0; f < plan.foldWindows.length; f += 1) {
    const win = plan.foldWindows[f]!;
    const { foldReport, dailyEntries } = executeWalkForwardFold({
      dataset,
      profile,
      foldIdx: f,
      effectiveFolds: plan.effectiveFolds,
      foldStart: win.foldStart,
      foldEnd: win.foldEnd,
    });
    foldReports.push(foldReport);
    foldDailyEntryLists.push(dailyEntries);
  }

  return aggregateWalkForwardFolds({
    profile,
    trials: plan.trials,
    foldReports,
    foldDailyEntryLists,
  });
}

/**
 * 异步礼让事件循环版多折 WFO 回放验证（供服务端共享事件循环调用）：
 * 与同步 `runWalkForwardReplay` 计算结果逐字段完全一致，但在每折执行前通过
 * `setImmediate` 交出事件循环，防止多折回测阻塞线上实盘 30s 止损巡检与健康检查。
 */
export async function runWalkForwardReplayAsync(
  dataset: ReplayDataset,
  profile: ReplayProfileConfig,
  options: WalkForwardAsyncOptions = {},
): Promise<WalkForwardReplayResult> {
  const plan = prepareWalkForwardPlan(dataset, profile, options);
  const foldReports: WalkForwardFoldReport[] = [];
  const foldDailyEntryLists: Array<Array<{ utcDay: number; ret: number }>> = [];

  for (let f = 0; f < plan.foldWindows.length; f += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const win = plan.foldWindows[f]!;
    const { foldReport, dailyEntries } = executeWalkForwardFold({
      dataset,
      profile,
      foldIdx: f,
      effectiveFolds: plan.effectiveFolds,
      foldStart: win.foldStart,
      foldEnd: win.foldEnd,
    });
    foldReports.push(foldReport);
    foldDailyEntryLists.push(dailyEntries);
    options.onFoldComplete?.(f + 1, plan.effectiveFolds);
  }

  return aggregateWalkForwardFolds({
    profile,
    trials: plan.trials,
    foldReports,
    foldDailyEntryLists,
  });
}

export { FIFTEEN_MIN_MS };
