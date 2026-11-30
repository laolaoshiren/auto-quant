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
import { atr, computeTimeframeIndicators, last } from '../market/indicators.js';
import {
  AI500_DEFAULTS,
  computeReturnPct,
  scoreAi500Symbol,
  type Ai500Candidate,
  type RadarTier,
} from '../radar/ai500.js';
import { computeVolumeProfile, type VolumeProfileResult } from '../radar/volumeProfile.js';
import { shouldMoveStopToBreakeven } from '../risk/breakeven.js';
import {
  computeDynamicRiskThrottle,
  summarizeEffectiveTradeStreak,
  type DynamicRiskThrottleTiers,
} from '../risk/drawdownThrottle.js';
import {
  RiskEngine,
  type DirectionalExposureItem,
  type RiskEnvironment,
} from '../risk/engine.js';

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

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
  /** 最大同时持仓数（缺省取 `MANAGED_RISK_PROFILES[baseProfile].maxPositions`）。 */
  maxPositions?: number;
  /** 初始结构止损 ATR15m 倍数（默认 2.0）。 */
  stopLossAtrMultiple?: number;
  /** 初始止盈目标相对初始止损的 R 倍数（默认 3.5）。 */
  takeProfitRMultiple?: number;
  /** 同一标的平仓后的冷却 15m K 线数（默认 4 根 = 1h）。 */
  reentryCooldownBars?: number;
  /** 入场撮合模式：`'auto'`（强关注市价 / 观察档 Maker 回踩限价）或 `'market'`（全达标市价，便于分档审计）。 */
  entryMode?: 'auto' | 'market';
  /** 指标预热所需的最小 15m K 线根数（默认 64）。 */
  warmupBars15m?: number;
  /** 可选覆盖全标的最小名义价值（USDT），用于特定小资金压力测试。 */
  minNotionalOverride?: number;
  /** 是否在结果中记录逐 bar 评分与决策轨迹（默认 false，单元测试可开启做前视偏差逐 bar 校验）。 */
  recordTrace?: boolean;
}

/** @public 平仓原因枚举（对外报告与测试断言复用）。 */
export type ReplayCloseReason =
  | 'stop_loss'
  | 'breakeven_stop'
  | 'trailing_stop'
  | 'take_profit'
  | 'mae_stop'
  | 'time_stop'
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
  /** 净盈亏（严格等于 `grossPnl - fee`）。 */
  netPnl: number;
  /** 净 R 倍数（`netPnl / initialRiskUsd`）。 */
  rMultiple: number;
  /** 入场时 AI500 综合分（0–100）。 */
  entryScore: number;
  /** 入场时 AI500 标准分档（strong ≥ 75 / watch 65–74 / skip < 65）。 */
  entryTier: RadarTier;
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
  /** 手续费占总毛利比例（`grossProfit > 0 ? totalFees / grossProfit : 0`）。 */
  feeToGrossProfitRatio: number;
  totalNetPnl: number;
  /** 净盈亏口径 Profit Factor（`netProfit / netLoss`；无亏损且有盈利时为 Infinity）。 */
  profitFactor: number;
  avgR: number;
  avgHoldingHours: number;
  closeReasonCounts: Record<ReplayCloseReason, number>;
  tierAudit: Ai500MonotonicityAudit;
  trades: ReplayTrade[];
  equityCurve: ReplayEquityPoint[];
  trace?: ReplayBarTraceEntry[];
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
  quantity: number;
  leverage: number;
  notionalUsd: number;
  marginUsed: number;
  entryFee: number;
  entryScore: number;
  entryTier: RadarTier;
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
  placedBarIndex: number;
  expiresAtTime: number;
}

/* -------------------------------------------------------------------------- */
/*  Constants & Preset Profiles                                                */
/* -------------------------------------------------------------------------- */

const FIFTEEN_MIN_MS = 15 * 60_000;
const LOOKBACK_15M = 96;
const LOOKBACK_4H = 60;
const PENDING_LIMIT_TIMEOUT_MS = 45 * 60_000;

/**
 * 构建默认对比参数组：覆盖「旧保守 2% / 紧保本 / 0.95×SL MAE」vs
 * 「新平衡」vs「新进取 5.5% / +1.5R 保本 / +2.5R 追踪 / 灾难 MAE」vs
 * 「AI500 全档位单调性审计」。
 */
export function buildDefaultReplayProfiles(initialEquity = 50): ReplayProfileConfig[] {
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
      name: '新平衡 (3.5%风险/1.25R保本/1.55R锁利/CPPI)',
      baseProfile: 'balanced',
      riskPerTradePercent: 3.5,
      maxDirectionalRiskPercent: 8.0,
      minScoreThreshold: 75,
      allowWatchTier: false,
      breakevenTriggerR: 1.25,
      minBreakevenPriceMovePct: 1.5,
      breakevenFeeBufferPct: 0.12,
      profitLockTriggerR: 1.55,
      profitLockFloorR: 0.45,
      trailingStartR: 2.0,
      trailingAtrMultiple: 2.5,
      trailingFloorPct: 3.0,
      maeMultipleOfSl: 1.8,
      timeStopHours: 16,
      timeStopMinProgressR: 0.3,
      enableDynamicDrawdownThrottle: true,
      roundTripFeeRate: 0.001,
      initialEquity,
      maxLeverage: 15,
      slippageBps: 3,
      entryMode: 'auto',
    },
    {
      id: 'v2_aggressive',
      name: '新进取 (5.5%风险/1.5R保本/1.8R锁利/CPPI)',
      baseProfile: 'aggressive',
      riskPerTradePercent: 5.5,
      maxDirectionalRiskPercent: 12.0,
      minScoreThreshold: 75,
      allowWatchTier: false,
      breakevenTriggerR: 1.5,
      minBreakevenPriceMovePct: 1.8,
      breakevenFeeBufferPct: 0.12,
      profitLockTriggerR: 1.8,
      profitLockFloorR: 0.6,
      trailingStartR: 2.5,
      trailingAtrMultiple: 3.0,
      trailingFloorPct: 3.5,
      maeMultipleOfSl: 2.0,
      timeStopHours: 24,
      timeStopMinProgressR: 0.25,
      enableDynamicDrawdownThrottle: true,
      roundTripFeeRate: 0.001,
      initialEquity,
      maxLeverage: 20,
      slippageBps: 3,
      entryMode: 'auto',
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
    liquidationPrice: null,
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

  // 下限 ≥ max(0.9%, 4×双边手续费) 以确保覆盖成本并通过风控 §6b
  const minSlPct = Math.max(0.9, profile.roundTripFeeRate * 100 * 4);
  const maxSlPct = 6.0;

  const atrSlPct = entryPrice > 0 ? ((atr15m * slAtrMult) / entryPrice) * 100 : 2.0;
  let slPct = clamp(atrSlPct, minSlPct, maxSlPct);

  // 若筹码分布给出了合理距离内的支撑/阻力墙，把止损锚在墙外侧 0.25% 防扫损
  if (volumeProfile) {
    const wall = isLong ? volumeProfile.lowerWall : volumeProfile.upperWall;
    if (wall) {
      const wallDistPct = Math.abs(wall.offsetPct) + 0.25;
      if (wallDistPct >= minSlPct && wallDistPct <= maxSlPct) {
        slPct = clamp((slPct + wallDistPct) / 2, minSlPct, maxSlPct);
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
 * 保守撮合检查单根 15m K 线对持仓的触发顺序：
 *   1. 先判逆向保护（SL / 保本 / 追踪 / MAE），同根既穿 SL 又穿 TP 一律按止损结算；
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

  const slReason: ReplayCloseReason =
    pos.stopStage === 'trailing'
      ? 'trailing_stop'
      : pos.stopStage === 'breakeven'
        ? 'breakeven_stop'
        : 'stop_loss';

  if (isLong) {
    // 1) 逆向保护：比较 stopLoss 与 maePrice 谁离入场更近（更高价先被跌穿）
    const maeTriggersBeforeSl =
      pos.maePrice !== null && pos.stopStage === 'initial' && pos.maePrice > pos.stopLoss;
    if (maeTriggersBeforeSl && bar.low <= pos.maePrice!) {
      const rawFill = Math.min(bar.open, pos.maePrice!);
      return { reason: 'mae_stop', exitPrice: Math.max(1e-12, rawFill * (1 - slip)) };
    }
    // 灾难跳空直接穿破 MAE（仅当开盘已越过 MAE 线时）
    if (pos.maePrice !== null && bar.open <= pos.maePrice) {
      return { reason: 'mae_stop', exitPrice: Math.max(1e-12, bar.open * (1 - slip)) };
    }
    if (bar.low <= pos.stopLoss) {
      const rawFill = Math.min(bar.open, pos.stopLoss);
      return { reason: slReason, exitPrice: Math.max(1e-12, rawFill * (1 - slip)) };
    }
    // 2) 止盈 TP（限价止盈，保守按挂单价成交）
    if (pos.takeProfit !== null && bar.high >= pos.takeProfit) {
      const rawFill = Math.max(bar.open, pos.takeProfit);
      return { reason: 'take_profit', exitPrice: rawFill };
    }
  } else {
    // Short: 逆向上涨，更低价的逆向线先被涨穿
    const maeTriggersBeforeSl =
      pos.maePrice !== null && pos.stopStage === 'initial' && pos.maePrice < pos.stopLoss;
    if (maeTriggersBeforeSl && bar.high >= pos.maePrice!) {
      const rawFill = Math.max(bar.open, pos.maePrice!);
      return { reason: 'mae_stop', exitPrice: rawFill * (1 + slip) };
    }
    if (pos.maePrice !== null && bar.open >= pos.maePrice) {
      return { reason: 'mae_stop', exitPrice: bar.open * (1 + slip) };
    }
    if (bar.high >= pos.stopLoss) {
      const rawFill = Math.max(bar.open, pos.stopLoss);
      return { reason: slReason, exitPrice: rawFill * (1 + slip) };
    }
    if (pos.takeProfit !== null && bar.low <= pos.takeProfit) {
      const rawFill = Math.min(bar.open, pos.takeProfit);
      return { reason: 'take_profit', exitPrice: Math.max(1e-12, rawFill) };
    }
  }

  // 3) 时间止损（收盘评估：仅未达到最低 R 进展时触发）
  if (profile.timeStopHours > 0) {
    const heldMs = bar.closeTime - pos.entryTime;
    if (heldMs >= profile.timeStopHours * 3_600_000) {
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
  const slip = Math.max(0, profile.slippageBps ?? 3) / 10_000;
  const warmupBars = Math.max(20, profile.warmupBars15m ?? 64);
  const cooldownBars = Math.max(0, profile.reentryCooldownBars ?? 4);
  const entryMode = profile.entryMode ?? 'auto';
  const effectiveMinScore = profile.allowWatchTier
    ? profile.minScoreThreshold
    : Math.max(profile.minScoreThreshold, AI500_DEFAULTS.strongThreshold);

  const strategyConfig = buildStrategyConfigForProfile(profile);
  const riskEngine = new RiskEngine();

  // 为每个币种建立独立游标与时间索引（严格仅向右推进）
  interface SymbolCursor {
    series: ReplaySymbolSeries;
    klines15m: readonly Kline[];
    klines4h: readonly Kline[] | null;
    derived4h: Kline[];
    indexByCloseTime: Map<number, number>;
    lastSeen15Idx: number;
    lastSeen4hIdx: number;
  }

  const cursors: SymbolCursor[] = [];
  const allCloseTimes = new Set<number>();

  for (const s of dataset.symbols) {
    const sorted15 = [...s.klines15m].sort((a, b) => a.openTime - b.openTime);
    const sorted4h = s.klines4h ? [...s.klines4h].sort((a, b) => a.openTime - b.openTime) : null;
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
      derived4h: [],
      indexByCloseTime,
      lastSeen15Idx: -1,
      lastSeen4hIdx: -1,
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

  let highWaterEquity = initialEquity;
  let maxDrawdownPct = 0;
  let currentUtcDay = -1;
  let dayStartEquity = initialEquity;

  const closePosition = (
    pos: OpenSimPosition,
    exitPrice: number,
    exitTime: number,
    exitBarIndex: number,
    reason: ReplayCloseReason,
  ): void => {
    const exitNotional = pos.quantity * exitPrice;
    const exitFee = exitNotional * oneWayFeeRate;
    const totalFee = pos.entryFee + exitFee;
    const grossPnl =
      pos.side === 'long'
        ? (exitPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - exitPrice) * pos.quantity;
    const netPnl = netPnlOf({ grossPnl, fee: totalFee, fundingFee: 0 });
    const initialRiskUsd = Math.abs(pos.entryPrice - pos.initialStopLoss) * pos.quantity;
    const rMultiple = initialRiskUsd > 0 ? netPnl / initialRiskUsd : 0;
    const holdingHours = Math.max(0, (exitTime - pos.entryTime) / 3_600_000);

    walletBalance += netPnl;
    openPositions.delete(pos.symbol);
    cooldownUntilBar.set(pos.symbol, exitBarIndex + cooldownBars);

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
      netPnl,
      rMultiple,
      entryScore: pos.entryScore,
      entryTier: pos.entryTier,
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
      eq += unreal - pos.entryFee;
    }
    return eq;
  };

  const totalUsedMargin = (): number => {
    let used = 0;
    for (const pos of openPositions.values()) used += pos.marginUsed;
    for (const pend of pendingLimits.values()) used += pend.marginUsed;
    return used;
  };

  const latestPrices = new Map<string, number>();

  for (let barStep = 0; barStep < timeline.length; barStep += 1) {
    const T = timeline[barStep]!;

    // 0) 推进各币种游标到当前时间点 T（严格只读 closeTime <= T）
    const activeBarsThisStep = new Map<string, { cursor: SymbolCursor; bar: Kline; idx15: number }>();
    for (const c of cursors) {
      const idx15 = c.indexByCloseTime.get(T);
      if (idx15 !== undefined) {
        c.lastSeen15Idx = idx15;
        const bar = c.klines15m[idx15]!;
        latestPrices.set(c.series.symbol, bar.close);
        activeBarsThisStep.set(c.series.symbol, { cursor: c, bar, idx15 });
      }
      if (c.klines4h) {
        while (
          c.lastSeen4hIdx + 1 < c.klines4h.length &&
          c.klines4h[c.lastSeen4hIdx + 1]!.closeTime <= T
        ) {
          c.lastSeen4hIdx += 1;
        }
      }
    }

    const stepUtcDay = Math.floor(T / 86_400_000);
    if (stepUtcDay !== currentUtcDay) {
      currentUtcDay = stepUtcDay;
      dayStartEquity = computeMarkToMarketEquity(latestPrices);
    }

    // 1) 先撮合已有待成交 Maker 限价挂单（在上一根或更早挂出，检查本根 bar 是否触价成交）
    for (const [symbol, pend] of [...pendingLimits.entries()]) {
      const active = activeBarsThisStep.get(symbol);
      if (!active) continue;
      const { bar } = active;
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
        quantity: pend.quantity,
        leverage: pend.leverage,
        notionalUsd: fillNotional,
        marginUsed: fillNotional / pend.leverage,
        entryFee,
        entryScore: pend.entryScore,
        entryTier: pend.entryTier,
        peakPnlPercent: 0,
      };
      openPositions.set(symbol, newPos);

      // 保守处理：若成交当根 K 线同时打穿止损/MAE，按止损结算（绝不假定先涨后跌）
      const sameBarExit = checkBarExitForPosition(newPos, bar, profile);
      if (sameBarExit && sameBarExit.reason !== 'take_profit') {
        closePosition(newPos, sameBarExit.exitPrice, bar.closeTime, barStep, sameBarExit.reason);
      }
    }

    // 2) 对本根之前已持有的仓位执行保守出场撮合（SL/MAE > TP > 时间止损）与收盘后保本/追踪移损
    for (const [symbol, pos] of [...openPositions.entries()]) {
      if (pos.entryBarIndex === barStep) continue; // 本根刚成交的限价单已在上面保守核验
      const active = activeBarsThisStep.get(symbol);
      if (!active) continue;
      const { cursor, bar, idx15 } = active;

      const exit = checkBarExitForPosition(pos, bar, profile);
      if (exit) {
        closePosition(pos, exit.exitPrice, bar.closeTime, barStep, exit.reason);
        continue;
      }

      // 存活过本根后，更新峰值浮盈并用收盘价调用生产 `shouldMoveStopToBreakeven` 棘轮移损（下一根生效）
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
          breakevenFeeBufferPct: profile.breakevenFeeBufferPct ?? 0.12,
          profitLockTriggerR: profile.profitLockTriggerR,
          profitLockFloorR: profile.profitLockFloorR,
          trailTriggerR: profile.trailingStartR,
          initialStopLoss: pos.initialStopLoss,
          atr15mPct,
          trailAtrMultiplier: profile.trailingAtrMultiple,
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

    // 3) 评估本根收盘后的新开仓信号（严格仅读取 0..idx15 及已收盘 4h）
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
      candidate: Ai500Candidate;
    }

    const opportunities: ScoredOpportunity[] = [];
    const radarBySymbol = new Map<string, { score: number; tier: RadarTier }>();

    for (const [symbol, active] of activeBarsThisStep.entries()) {
      const { cursor, bar, idx15 } = active;
      if (idx15 + 1 < warmupBars) continue;

      // 严格仅切片至 idx15（含），绝不触碰 idx15 + 1 及之后
      const winStart = Math.max(0, idx15 + 1 - LOOKBACK_15M);
      const visible15m = cursor.klines15m.slice(winStart, idx15 + 1);

      let visible4h: readonly Kline[];
      if (cursor.klines4h) {
        visible4h = cursor.klines4h.slice(
          Math.max(0, cursor.lastSeen4hIdx + 1 - LOOKBACK_4H),
          cursor.lastSeen4hIdx + 1,
        );
      } else {
        // 增量追加已满 16 根的 4h K 线块，与 aggregate15mTo4hClosed(klines15m.slice(0, idx15 + 1)) 严格等价且 O(1)
        const targetChunks = Math.floor((idx15 + 1) / 16);
        while (cursor.derived4h.length < targetChunks) {
          const chunkIdx = cursor.derived4h.length;
          const chunk = aggregate15mTo4hClosed(
            cursor.klines15m.slice(chunkIdx * 16, chunkIdx * 16 + 16),
          );
          if (chunk[0]) cursor.derived4h.push(chunk[0]);
          else break;
        }
        visible4h = cursor.derived4h.slice(-LOOKBACK_4H);
      }

      const quoteVolume24h = visible15m.reduce((s, k) => s + k.quoteVolume, 0);
      const changePercent24h = computeReturnPct(
        visible15m,
        Math.min(96, Math.max(1, visible15m.length - 1)),
      );

      const candidate = scoreAi500Symbol({
        symbol,
        price: bar.close,
        quoteVolume24h: quoteVolume24h > 0 ? quoteVolume24h : 50_000_000,
        changePercent24h,
        fundingRate: cursor.series.fundingRate ?? null,
        klines15m: visible15m,
        klines4h: visible4h,
        btcReturn1hPct: symbol.toUpperCase() === 'BTCUSDT' ? null : btcRet1h,
        btcReturn4hPct: symbol.toUpperCase() === 'BTCUSDT' ? null : btcRet4h,
      });

      radarBySymbol.set(symbol, { score: candidate.score, tier: candidate.tier });
      opportunities.push({ symbol, cursor, bar, visible15m, candidate });
    }

    // 按 AI500 评分降序择优开仓
    opportunities.sort((a, b) => b.candidate.score - a.candidate.score);

    for (const opp of opportunities) {
      const { symbol, cursor, bar, visible15m, candidate } = opp;
      if (openPositions.has(symbol) || pendingLimits.has(symbol)) continue;

      const coolUntil = cooldownUntilBar.get(symbol) ?? -1;
      if (barStep < coolUntil) {
        trace?.push({
          barIndex: barStep,
          time: T,
          symbol,
          score: candidate.score,
          tier: candidate.tier,
          bias: candidate.bias,
          action: 'skipped',
          reason: 'cooldown',
        });
        continue;
      }

      if (candidate.bias === 'neutral' || candidate.score < effectiveMinScore) {
        trace?.push({
          barIndex: barStep,
          time: T,
          symbol,
          score: candidate.score,
          tier: candidate.tier,
          bias: candidate.bias,
          action: 'skipped',
          reason: candidate.bias === 'neutral' ? 'neutral_bias' : 'below_min_score',
        });
        continue;
      }

      const equityNow = computeMarkToMarketEquity(latestPrices);
      if (!(equityNow > 0)) break;

      const side: PositionSide = candidate.bias;
      const isLong = side === 'long';
      const atrVal =
        last(atr([...visible15m], Math.min(14, Math.max(3, visible15m.length - 1)))) ??
        bar.close * 0.015;
      const vp = computeVolumeProfile(visible15m, bar.close);

      // 观察/偏弱档在 auto 模式下走回踩 Maker 限价单（满足风控硬护栏），强关注或 market 模式走市价
      const useLimitEntry =
        entryMode === 'auto' && candidate.score < AI500_DEFAULTS.strongThreshold;
      let plannedEntry = bar.close;
      if (useLimitEntry) {
        const pullback = Math.min(bar.close * 0.0025, atrVal * 0.25);
        plannedEntry = isLong
          ? Math.max(1e-12, bar.close - pullback)
          : bar.close + pullback;
      }

      const { stopLoss, takeProfit } = deriveStructuralLevels({
        side,
        entryPrice: plannedEntry,
        atr15m: atrVal,
        volumeProfile: vp,
        profile,
      });

      let effectiveRiskPct = profile.riskPerTradePercent;
      let effectiveMaxDirPct = profile.maxDirectionalRiskPercent;
      if (profile.enableDynamicDrawdownThrottle) {
        const dailyLossPct =
          dayStartEquity > 0 ? Math.max(0, ((dayStartEquity - equityNow) / dayStartEquity) * 100) : 0;
        const totalDdPct =
          highWaterEquity > 0
            ? Math.max(0, ((highWaterEquity - equityNow) / highWaterEquity) * 100)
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
        const profileSpec = MANAGED_RISK_PROFILES[profile.baseProfile ?? 'balanced'];
        const throttle = computeDynamicRiskThrottle({
          dailyLossPercent: dailyLossPct,
          totalDrawdownPercent: totalDdPct,
          consecutiveLosses: streakSummary.consecutiveLosses,
          trendRecoveryConfirmed: streakSummary.trendRecoveryConfirmed,
          maxDailyLossPercent: profileSpec.maxDailyLossPercent,
          maxTotalDrawdownPercent: profileSpec.maxTotalDrawdownPercent,
          tiers: profile.dynamicRiskTiers,
        });
        effectiveRiskPct = profile.riskPerTradePercent * throttle.scale;
        effectiveMaxDirPct = profile.maxDirectionalRiskPercent * throttle.scale;
      }

      const riskUsd = (equityNow * effectiveRiskPct) / 100;
      const slDist = Math.abs(plannedEntry - stopLoss);
      const targetNotional = slDist > 0 ? (riskUsd / slDist) * plannedEntry : equityNow * 0.5;

      const decision: Decision = {
        symbol,
        action: isLong ? 'open_long' : 'open_short',
        leverage: strategyConfig.riskControl.altcoinMaxLeverage,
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
        managedGuard: {
          radarBySymbol,
          strongThreshold: entryMode === 'market' ? effectiveMinScore : AI500_DEFAULTS.strongThreshold,
          watchMaxRiskPercent: Math.max(0.5, profile.riskPerTradePercent * 0.5),
          watchMaxLeverageMajor: Math.min(10, profile.maxLeverage),
          watchMaxLeverageAlt: Math.min(8, profile.maxLeverage),
          maxDirectionalRiskPercent: effectiveMaxDirPct,
          pendingExposures,
        },
      };

      const verdict = riskEngine.review([decision], riskEnv);
      const approved = verdict.approved[0];
      if (!approved || !approved.quantity || approved.quantity <= 0 || approved.stopLoss === null) {
        trace?.push({
          barIndex: barStep,
          time: T,
          symbol,
          score: candidate.score,
          tier: candidate.tier,
          bias: candidate.bias,
          action: 'rejected',
          reason: verdict.rejected[0]?.reason ?? 'risk_rejected',
        });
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
          placedBarIndex: barStep,
          expiresAtTime: T + PENDING_LIMIT_TIMEOUT_MS,
        });
        trace?.push({
          barIndex: barStep,
          time: T,
          symbol,
          score: candidate.score,
          tier: candidate.tier,
          bias: candidate.bias,
          action: 'placed_limit',
        });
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

        openPositions.set(symbol, {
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
          quantity: approved.quantity,
          leverage: approved.leverage,
          notionalUsd: fillNotional,
          marginUsed: fillNotional / Math.max(1, approved.leverage),
          entryFee,
          entryScore: candidate.score,
          entryTier: candidate.tier,
          peakPnlPercent: 0,
        });
        trace?.push({
          barIndex: barStep,
          time: T,
          symbol,
          score: candidate.score,
          tier: candidate.tier,
          bias: candidate.bias,
          action: 'entered_market',
        });
      }
    }

    // 4) 记录本根收盘时的逐 bar 盯市净值与最大回撤
    const mtmEquity = computeMarkToMarketEquity(latestPrices);
    if (mtmEquity > highWaterEquity) highWaterEquity = mtmEquity;
    const ddPct = highWaterEquity > 0 ? ((highWaterEquity - mtmEquity) / highWaterEquity) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    equityCurve.push({
      time: T,
      equity: mtmEquity,
      drawdownPct: round4(ddPct),
    });
  }

  // 5) 回测结束强制按末根收盘价平掉所有未结持仓，确保净值闭环：`finalEquity === initialEquity + sum(netPnl)`
  const lastTime = timeline.length > 0 ? timeline[timeline.length - 1]! : 0;
  const lastBarIdx = Math.max(0, timeline.length - 1);
  for (const pos of [...openPositions.values()]) {
    const px = latestPrices.get(pos.symbol) ?? pos.entryPrice;
    const exitPrice = pos.side === 'long' ? Math.max(1e-12, px * (1 - slip)) : px * (1 + slip);
    closePosition(pos, exitPrice, lastTime, lastBarIdx, 'end_of_data');
  }
  pendingLimits.clear();

  // 更新最终净值点与最大回撤
  if (walletBalance > highWaterEquity) highWaterEquity = walletBalance;
  const finalDd = highWaterEquity > 0 ? ((highWaterEquity - walletBalance) / highWaterEquity) * 100 : 0;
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
    end_of_data: 0,
  };

  for (const t of trades) {
    if (t.grossPnl > 0) grossProfit += t.grossPnl;
    else if (t.grossPnl < 0) grossLoss += Math.abs(t.grossPnl);

    if (t.netPnl > 0) netWinSum += t.netPnl;
    else if (t.netPnl < 0) netLossSum += Math.abs(t.netPnl);

    totalFees += t.fee;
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
    feeToGrossProfitRatio: round4(feeToGrossProfitRatio),
    totalNetPnl,
    profitFactor: Number.isFinite(profitFactor) ? round2(profitFactor) : profitFactor,
    avgR: round4(avgR),
    avgHoldingHours: round2(avgHoldingHours),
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
  lines.push('| 策略配置 | 止损SL | 保本BE | 追踪Trail | 止盈TP | MAE硬线 | 时间止损 | 期末结算 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of comparison.reports) {
    const c = r.closeReasonCounts;
    lines.push(
      `| ${r.profileName} | ${c.stop_loss} | ${c.breakeven_stop} | ${c.trailing_stop} | ${c.take_profit} | ${c.mae_stop} | ${c.time_stop} | ${c.end_of_data} |`,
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

export { FIFTEEN_MIN_MS };
