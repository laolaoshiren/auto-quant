/**
 * 智能托管 2.0 开关 C（事件驱动 LLM 降本门控）& 开关 D（BTC 4h 宏观 Regime 分类器）
 * (`packages/server/src/managed/eventGate.ts`)
 *
 * 严格零 I/O 纯函数模块，零前视（仅消费已收盘 K 线），便于单元测试、回放与 `autoTrader.ts` 接入。
 */

import type { Kline } from '@aq/shared';

import { atr, ema, last } from '../market/indicators.js';
import { formatCompactPrice } from '../radar/volumeProfile.js';

/* -------------------------------------------------------------------------- */
/*  Switch C: Event-Driven LLM Cost-Reduction Gate                            */
/* -------------------------------------------------------------------------- */

export const DEFAULT_MIN_RADAR_SCORE_TO_WAKE = 70;
export const DEFAULT_LLM_HEARTBEAT_INTERVAL_MS = 60 * 60_000;

export interface ManagedLlmGateInput {
  /** 当前活跃持仓数量。 */
  openPositionsCount: number;
  /** 当前待成交限价挂单数量。 */
  pendingEntriesCount: number;
  /** 本轮是否由异动雷达提前唤醒触发。 */
  isAnomalyWake: boolean;
  /** 本轮 AI500 全市场雷达最高分（无有效标的时可传 0/null/undefined）。 */
  topRadarScore: number | null | undefined;
  /** 本轮 AI500 v3 达标候选数（三类交易原型起爆/回踩/挤压达标或强关注，且非贴墙、非逆宏观）；> 0 时放行唤醒 LLM。 */
  qualifiedRadarCount?: number;
  /** 本轮已触达观察笔记结构价位的标的数；> 0 时放行唤醒 LLM。 */
  noteTriggeredCount?: number;
  /** 上一次实际调用 LLM 的时间戳（毫秒；<= 0 表示尚未调用过）。 */
  lastLlmAtMs: number;
  /** 当前时间戳（毫秒）。 */
  nowMs: number;
  /** 空仓且无异动时触发 LLM 的最低雷达评分门槛（默认 70）。 */
  minRadarScoreToWake?: number;
  /** 空仓低分静默期保底心跳间隔（毫秒，默认 60 分钟）。 */
  heartbeatIntervalMs?: number;
}

export type ManagedLlmGateReason =
  | 'open_positions'
  | 'pending_entries'
  | 'anomaly_wake'
  | 'note_triggered'
  | 'first_cycle'
  | 'high_radar_score'
  | 'qualified_archetype'
  | 'heartbeat_due'
  | 'idle_low_radar';

export interface ManagedLlmGateResult {
  runLlm: boolean;
  reason: ManagedLlmGateReason;
  /** 跳过本次 LLM 时距下次保底心跳剩余毫秒数；放行时为 0。 */
  nextHeartbeatInMs: number;
}

/**
 * 开关 C：事件驱动 LLM 门控纯函数（在零持仓、零挂单、无异动且全市场最高分 < 70 的低迷时段
 * 跳过无效 LLM 推理调用，仅保留每小时保底心跳，预计节省 ~70% 无效 token 开销）。
 */
export function evaluateManagedLlmGate(input: ManagedLlmGateInput): ManagedLlmGateResult {
  const minRadarScore =
    input.minRadarScoreToWake !== undefined && Number.isFinite(input.minRadarScoreToWake)
      ? input.minRadarScoreToWake
      : DEFAULT_MIN_RADAR_SCORE_TO_WAKE;
  const heartbeatIntervalMs =
    input.heartbeatIntervalMs !== undefined &&
    Number.isFinite(input.heartbeatIntervalMs) &&
    input.heartbeatIntervalMs > 0
      ? input.heartbeatIntervalMs
      : DEFAULT_LLM_HEARTBEAT_INTERVAL_MS;

  if (input.openPositionsCount > 0) {
    return { runLlm: true, reason: 'open_positions', nextHeartbeatInMs: 0 };
  }
  if (input.pendingEntriesCount > 0) {
    return { runLlm: true, reason: 'pending_entries', nextHeartbeatInMs: 0 };
  }
  if (input.isAnomalyWake) {
    return { runLlm: true, reason: 'anomaly_wake', nextHeartbeatInMs: 0 };
  }
  const noteTriggeredCount =
    input.noteTriggeredCount !== undefined && Number.isFinite(input.noteTriggeredCount)
      ? input.noteTriggeredCount
      : 0;
  if (noteTriggeredCount > 0) {
    return { runLlm: true, reason: 'note_triggered', nextHeartbeatInMs: 0 };
  }
  if (!Number.isFinite(input.lastLlmAtMs) || input.lastLlmAtMs <= 0) {
    return { runLlm: true, reason: 'first_cycle', nextHeartbeatInMs: 0 };
  }

  const topScore =
    input.topRadarScore !== null &&
    input.topRadarScore !== undefined &&
    Number.isFinite(input.topRadarScore)
      ? input.topRadarScore
      : 0;
  if (topScore >= minRadarScore) {
    return { runLlm: true, reason: 'high_radar_score', nextHeartbeatInMs: 0 };
  }

  const qualifiedCount =
    input.qualifiedRadarCount !== undefined && Number.isFinite(input.qualifiedRadarCount)
      ? input.qualifiedRadarCount
      : 0;
  if (qualifiedCount > 0) {
    return { runLlm: true, reason: 'qualified_archetype', nextHeartbeatInMs: 0 };
  }

  const elapsedMs = Math.max(0, input.nowMs - input.lastLlmAtMs);
  if (elapsedMs >= heartbeatIntervalMs) {
    return { runLlm: true, reason: 'heartbeat_due', nextHeartbeatInMs: 0 };
  }

  return {
    runLlm: false,
    reason: 'idle_low_radar',
    nextHeartbeatInMs: Math.max(0, Math.round(heartbeatIntervalMs - elapsedMs)),
  };
}

/* -------------------------------------------------------------------------- */
/*  Switch D: BTC 4h Macro Regime Pure Classifier                             */
/* -------------------------------------------------------------------------- */

export type BtcMacroRegime = 'bull_trend' | 'bear_trend' | 'range_chop';
export type BtcMacroTrendDirection = 'up' | 'down' | 'flat';

export interface BtcMacroRegimeOptions {
  /** 可选当前时间戳（毫秒）：若传入，仅消费 `closeTime <= nowMs` 的已收盘 K 线，严格零前视。 */
  nowMs?: number;
  /** 逆明确 4h 趋势方向时的默认风险乘数（默认 0.5）。 */
  counterTrendRiskMultiplier?: number;
  /** Kaufman 效率比（ER）回看根数（默认 12 根 4h K 线 = 48 小时）。 */
  erLookback?: number;
  /** ATR 周期（默认 14）。 */
  atrPeriod?: number;
}

export interface BtcMacroRegimeResult {
  regime: BtcMacroRegime;
  trendDirection: BtcMacroTrendDirection;
  ema20: number;
  ema50: number;
  close: number;
  /** `(ema20 - ema50) / ema50 * 100`（带符号 %）。 */
  emaSpreadPct: number;
  /** Kaufman 效率比 ER ∈ [0, 1]（越高代表单边趋势越干净，越低代表拉锯震荡）。 */
  efficiencyRatio: number;
  /** 4h Wilder ATR 占收盘价百分比（%）。 */
  atr4hPct: number;
  /** 紧凑单行中文宏观 Regime 摘要（可直接注入 `managed/prompt.ts`）。 */
  summary: string;
  /** 给定开仓方向返回风险预算乘数：顺势/震荡返回 1.0，逆明确 4h 趋势默认返回 0.5。 */
  riskMultiplierFor(side: 'long' | 'short'): number;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * 开关 D：BTC 4h 宏观 Regime 零 I/O 纯函数分类器（严格零前视）。
 *
 * 判定维度（全部仅使用已收盘 4h K 线）：
 *   1. `EMA20` vs `EMA50` 排列及间距 `emaSpreadPct`；
 *   2. 收盘价 `close` 相对 `EMA20` / `EMA50` 的位置确认；
 *   3. 近期 Kaufman 效率比 `ER = |close[n-1] - close[n-1-L]| / sum(|close[i] - close[i-1]|)`；
 *   4. Wilder `ATR(14)` 相对波动率 `atr4hPct`。
 */
export function classifyBtcMacroRegime(
  klines4h: readonly Kline[],
  options: BtcMacroRegimeOptions = {},
): BtcMacroRegimeResult {
  const counterMult =
    options.counterTrendRiskMultiplier !== undefined &&
    Number.isFinite(options.counterTrendRiskMultiplier) &&
    options.counterTrendRiskMultiplier > 0 &&
    options.counterTrendRiskMultiplier <= 1
      ? options.counterTrendRiskMultiplier
      : 0.5;
  const erLookback = Math.max(4, Math.min(30, Math.round(options.erLookback ?? 12)));
  const atrPeriod = Math.max(5, Math.min(30, Math.round(options.atrPeriod ?? 14)));

  const nowMs = options.nowMs;
  const closedBars: Kline[] = [];
  for (const k of klines4h) {
    if (!Number.isFinite(k.close) || k.close <= 0) continue;
    if (nowMs !== undefined && Number.isFinite(nowMs) && k.closeTime > nowMs) continue;
    closedBars.push(k);
  }

  const closes = closedBars.map((k) => k.close);
  const lastClose = closes.length > 0 ? closes[closes.length - 1]! : 0;
  const ema20Val = last(ema(closes, 20));
  const ema50Val = last(ema(closes, 50));
  const atrVal = last(atr(closedBars, atrPeriod));
  const atr4hPct = atrVal !== null && lastClose > 0 ? round2((atrVal / lastClose) * 100) : 0;

  if (closedBars.length < 50 || ema20Val === null || ema50Val === null || lastClose <= 0) {
    const fallbackEma20 = ema20Val ?? lastClose;
    const fallbackEma50 = ema50Val ?? lastClose;
    return {
      regime: 'range_chop',
      trendDirection: 'flat',
      ema20: round2(fallbackEma20),
      ema50: round2(fallbackEma50),
      close: round2(lastClose),
      emaSpreadPct: 0,
      efficiencyRatio: 0,
      atr4hPct,
      summary: `震荡中性(range_chop · 样本不足 ${closedBars.length}/50 根已收盘 4h K线) · 多空均 1.0×`,
      riskMultiplierFor: () => 1.0,
    };
  }

  // Kaufman Efficiency Ratio (ER) over recent closed 4h bars
  const lookback = Math.min(erLookback, closes.length - 1);
  const netMove = Math.abs(closes[closes.length - 1]! - closes[closes.length - 1 - lookback]!);
  let pathSum = 0;
  for (let i = closes.length - lookback; i < closes.length; i += 1) {
    pathSum += Math.abs(closes[i]! - closes[i - 1]!);
  }
  const rawEr = pathSum > 0 ? Math.max(0, Math.min(1, netMove / pathSum)) : 0;
  const efficiencyRatio = round3(rawEr);

  const emaSpreadPct = round2(((ema20Val - ema50Val) / ema50Val) * 100);
  const isDeadFlat = atr4hPct < 0.15 && Math.abs(emaSpreadPct) < 0.35;

  let regime: BtcMacroRegime = 'range_chop';
  let trendDirection: BtcMacroTrendDirection = 'flat';

  const bullStructure =
    !isDeadFlat &&
    ema20Val > ema50Val &&
    lastClose > ema50Val &&
    lastClose > ema20Val &&
    ((emaSpreadPct >= 0.8 && rawEr >= 0.2) || (emaSpreadPct >= 0.35 && rawEr >= 0.3));

  const bearStructure =
    !isDeadFlat &&
    ema20Val < ema50Val &&
    lastClose < ema50Val &&
    lastClose < ema20Val &&
    ((emaSpreadPct <= -0.8 && rawEr >= 0.2) || (emaSpreadPct <= -0.35 && rawEr >= 0.3));

  if (bullStructure) {
    regime = 'bull_trend';
    trendDirection = 'up';
  } else if (bearStructure) {
    regime = 'bear_trend';
    trendDirection = 'down';
  }

  const spreadStr = `${emaSpreadPct >= 0 ? '+' : ''}${emaSpreadPct.toFixed(2)}%`;
  const ema20Str = formatCompactPrice(ema20Val);
  const ema50Str = formatCompactPrice(ema50Val);
  const closeStr = formatCompactPrice(lastClose);

  let summary: string;
  if (regime === 'bull_trend') {
    summary = `多头趋势(bull_trend · EMA20 ${ema20Str} > EMA50 ${ema50Str}, ${spreadStr}, 收盘 ${closeStr}, ER=${efficiencyRatio.toFixed(2)}, ATR4h=${atr4hPct.toFixed(2)}%) · 顺多放行(1.0×) / 逆空默认风控硬拦截(未开硬拦时降权 ${counterMult}×)`;
  } else if (regime === 'bear_trend') {
    summary = `空头趋势(bear_trend · EMA20 ${ema20Str} < EMA50 ${ema50Str}, ${spreadStr}, 收盘 ${closeStr}, ER=${efficiencyRatio.toFixed(2)}, ATR4h=${atr4hPct.toFixed(2)}%) · 顺空放行(1.0×) / 逆多默认风控硬拦截(未开硬拦时降权 ${counterMult}×)`;
  } else {
    summary = `震荡中性(range_chop · EMA20 ${ema20Str} / EMA50 ${ema50Str}, ${spreadStr}, 收盘 ${closeStr}, ER=${efficiencyRatio.toFixed(2)}, ATR4h=${atr4hPct.toFixed(2)}%) · 多空均放行(1.0×)`;
  }

  const riskMultiplierFor = (side: 'long' | 'short'): number => {
    if (regime === 'bull_trend') return side === 'short' ? counterMult : 1.0;
    if (regime === 'bear_trend') return side === 'long' ? counterMult : 1.0;
    return 1.0;
  };

  return {
    regime,
    trendDirection,
    ema20: round2(ema20Val),
    ema50: round2(ema50Val),
    close: round2(lastClose),
    emaSpreadPct,
    efficiencyRatio,
    atr4hPct,
    summary,
    riskMultiplierFor,
  };
}

/* -------------------------------------------------------------------------- */
/*  Market Regime V2: BTC 4h Macro + Universe Breadth + Median ATR15m          */
/* -------------------------------------------------------------------------- */

export type MarketRegimeV2 = 'trend_bull' | 'trend_bear' | 'range_active' | 'dead_chop';

export interface MarketRegimeV2Input {
  btcKlines4h: readonly Kline[];
  /** 全市场已收盘 4h 上涨标的占比 ∈ [0, 1]（可选）。 */
  universeBreadth4hUpRatio?: number | null;
  /** 全市场 15m Wilder ATR% 中位数（%，可选）。 */
  universeMedianAtr15mPct?: number | null;
  /** 可选当前时间戳（ms），严格零前视过滤未收盘 K 线。 */
  nowMs?: number;
  /** 透传给 `classifyBtcMacroRegime` 的逆势风险乘数（默认 0.5）。 */
  counterTrendRiskMultiplier?: number;
  erLookback?: number;
  atrPeriod?: number;
}

export interface MarketRegimeV2Result {
  regime: MarketRegimeV2;
  trendWeight: number;
  sweepWeight: number;
  riskScale: number;
  summary: string;
  btcMacro: BtcMacroRegimeResult;
}

/**
 * 全市场格局识别器 V2（零 I/O、严格零前视，保留 `classifyBtcMacroRegime` 100% 向后兼容）。
 * 综合 BTC 4h 宏观格局、全市场 4h 上涨广度与 15m ATR% 中位数，区分：
 *   - `trend_bull`: 趋势多头主浪（偏重趋势剧本，禁用逆势扫损反转）
 *   - `trend_bear`: 趋势空头主浪（偏重趋势空头，禁用逆势扫损反转）
 *   - `range_active`: 高活性震荡轮动（启用震荡扫损回收剧本 B，降低趋势追击权重）
 *   - `dead_chop`: 缩量死水横盘（显著降风险，关闭趋势与扫损剧本防磨损）
 */
export function classifyMarketRegimeV2(input: MarketRegimeV2Input): MarketRegimeV2Result {
  const btcMacro = classifyBtcMacroRegime(input.btcKlines4h, {
    nowMs: input.nowMs,
    counterTrendRiskMultiplier: input.counterTrendRiskMultiplier,
    erLookback: input.erLookback,
    atrPeriod: input.atrPeriod,
  });

  const rawBreadth = input.universeBreadth4hUpRatio;
  const breadthUp =
    rawBreadth !== undefined && rawBreadth !== null && Number.isFinite(rawBreadth)
      ? Math.max(0, Math.min(1, rawBreadth))
      : null;

  const rawMedianAtr = input.universeMedianAtr15mPct;
  const medianAtr =
    rawMedianAtr !== undefined && rawMedianAtr !== null && Number.isFinite(rawMedianAtr) && rawMedianAtr >= 0
      ? rawMedianAtr
      : null;

  let closedCount = 0;
  for (const k of input.btcKlines4h) {
    if (!Number.isFinite(k.close) || k.close <= 0) continue;
    if (input.nowMs !== undefined && Number.isFinite(input.nowMs) && k.closeTime > input.nowMs) continue;
    closedCount += 1;
  }

  let regime: MarketRegimeV2 = 'range_active';
  let trendWeight = 0.35;
  let sweepWeight = 1.0;
  let riskScale = 0.75;

  const isLowVolDead =
    (medianAtr !== null && medianAtr < 0.45 && btcMacro.regime === 'range_chop' && btcMacro.efficiencyRatio < 0.25) ||
    (medianAtr === null &&
      closedCount >= 50 &&
      btcMacro.regime === 'range_chop' &&
      btcMacro.atr4hPct < 0.45 &&
      Math.abs(btcMacro.emaSpreadPct) < 0.5 &&
      btcMacro.efficiencyRatio < 0.2);

  const breadthBullOverride =
    btcMacro.regime === 'range_chop' &&
    breadthUp !== null &&
    breadthUp >= 0.72 &&
    btcMacro.ema20 >= btcMacro.ema50 &&
    (medianAtr === null || medianAtr >= 0.6);

  const breadthBearOverride =
    btcMacro.regime === 'range_chop' &&
    breadthUp !== null &&
    breadthUp <= 0.28 &&
    btcMacro.ema20 <= btcMacro.ema50 &&
    (medianAtr === null || medianAtr >= 0.6);

  if (isLowVolDead) {
    regime = 'dead_chop';
    trendWeight = 0;
    sweepWeight = 0;
    riskScale = 0.3;
  } else if (closedCount < 50) {
    regime = 'range_active';
    trendWeight = 0.5;
    sweepWeight = 0.5;
    riskScale = 0.7;
  } else if (btcMacro.regime === 'bull_trend') {
    if (breadthUp !== null && breadthUp < 0.42) {
      // BTC 独拉但全市场广度背离走弱 → 降级为高活性震荡/分化
      regime = 'range_active';
      trendWeight = 0.4;
      sweepWeight = 0.8;
      riskScale = 0.75;
    } else {
      regime = 'trend_bull';
      trendWeight = 1.0;
      sweepWeight = 0;
      riskScale = breadthUp === null || breadthUp >= 0.55 ? 1.0 : 0.85;
    }
  } else if (btcMacro.regime === 'bear_trend') {
    if (breadthUp !== null && breadthUp > 0.58) {
      regime = 'range_active';
      trendWeight = 0.4;
      sweepWeight = 0.8;
      riskScale = 0.75;
    } else {
      regime = 'trend_bear';
      trendWeight = 1.0;
      sweepWeight = 0;
      riskScale = breadthUp === null || breadthUp <= 0.45 ? 1.0 : 0.85;
    }
  } else if (breadthBullOverride) {
    regime = 'trend_bull';
    trendWeight = 0.85;
    sweepWeight = 0;
    riskScale = 0.9;
  } else if (breadthBearOverride) {
    regime = 'trend_bear';
    trendWeight = 0.85;
    sweepWeight = 0;
    riskScale = 0.9;
  }

  const labelMap: Readonly<Record<MarketRegimeV2, string>> = {
    trend_bull: '趋势多头',
    trend_bear: '趋势空头',
    range_active: '活跃震荡',
    dead_chop: '死水横盘',
  };
  const extras: string[] = [];
  if (breadthUp !== null) extras.push(`广度涨比 ${(breadthUp * 100).toFixed(0)}%`);
  if (medianAtr !== null) extras.push(`中位ATR15m ${medianAtr.toFixed(2)}%`);
  const extraText = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
  const summary =
    `${labelMap[regime]}(${regime}${extraText}) · ` +
    `趋势权重 ${trendWeight.toFixed(2)} / 扫损权重 ${sweepWeight.toFixed(2)} / 风险系数 ${riskScale.toFixed(2)}×`;

  return {
    regime,
    trendWeight,
    sweepWeight,
    riskScale,
    summary,
    btcMacro,
  };
}
