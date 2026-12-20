/**
 * 纯量化确定性决策引擎（`packages/server/src/quant/decider.ts`）
 *
 * 设计原则（对齐 `ADR-0006` 4 切分 90d 跨宇宙 WFO 验证体系）：
 *   1. **零 LLM、零 Token、零 I/O**：纯确定性规则函数，单轮耗时 < 10ms，彻底消除上游网关延迟与主观早割；
 *   2. **与离线回测 `managedReplay.ts` 1:1 同口径**：
 *      - 选币：复用 `ai500.ts` 6 维评分 + 四原型（起爆/回踩/挤压）+ 筹码墙空间过滤 + 120m 再入冷却；
 *      - 止损：波动率自适应 `2.8×ATR15m`（落在 90d 4 宇宙 WFO 验证 `2.6–3.0×ATR` 宽高原中心，严格 ≥ `max(1.5%, 2.45×ATR15m)` 对齐风控 `max(1.5%, 2.4×ATR15m)` 底线）并避开近端筹码峰 POC 内侧；
 *      - 止盈：远端 `4.5R` Maker 限价止盈（吃满右尾肥尾 + 低 Maker 费率，遇 `2.2R–5.5R` 区间清算磁吸顺延对齐）；
 *      - 仓位与杠杆：档位单笔风险 × BTC 4h 逆势半仓系数 × CPPI 回撤降档 × Switch A 强平距 ≥ 2.5×SL 安全杠杆帽；
 *      - 持仓管理：绝不中途主观割肉，全部交由 30s 本地机械守卫（`1.5R` 保本 → `1.8R` 锁利 `+0.6R` → `2.5R+` 宽追踪）+ `24h` 时间止损；
 *   3. **全程中文审计透明**：输出与 LLM 模式同格式的 `Decision[]`、`cotTrace` 与 `rawResponse`，无缝融入现有决策流与 `RiskEngine`。
 */

import {
  computeEffectiveSlotCapacity,
  inferManagedRiskProfile,
  isMajorSymbol,
  MANAGED_RISK_PROFILES,
  normalizeSymbol,
  type Decision,
  type PositionSide,
  type PositionView,
  type StrategyConfig,
} from '@aq/shared';

import {
  AI500_ARCHETYPE_LABELS,
  AI500_DEFAULTS,
  type Ai500Candidate,
} from '../radar/ai500.js';
import { formatCompactPrice, type VolumeProfileResult } from '../radar/volumeProfile.js';
import type {
  DirectionLossCooldownMap,
  DynamicRiskThrottleResult,
} from '../risk/drawdownThrottle.js';
import { MANAGED_GUARD_DEFAULTS } from '../risk/engine.js';
import type { BtcMacroRegimeResult, MarketRegimeV2Result } from '../managed/eventGate.js';
import type { PendingThesisPlan } from '../managed/engine.js';
import {
  computeMinLegalOrderNotional,
  type ManagedSymbolDossier,
} from '../managed/prompt.js';

/* -------------------------------------------------------------------------- */
/*  Constants (ADR-0006 4-Split WFO Verified Plateau)                          */
/* -------------------------------------------------------------------------- */

/** 初始止损 ATR15m 倍数（90d 4 宇宙 WFO 复验 `2.6–3.0×ATR` 宽高原中心，消除 2.2×ATR 过早扫损）。 */
export const QUANT_STOP_LOSS_ATR_MULTIPLE = 2.8;

/** 初始止盈 R 倍数（ADR-0006 右尾凸性高原 4.0R–5.0R，配合 Maker reduceOnly TP）。 */
export const QUANT_TAKE_PROFIT_R_MULTIPLE = 4.5;

/** Switch A 强平距相对初始止损距最小安全倍数（自动封顶杠杆，杜绝止损前强平）。 */
export const QUANT_MIN_LIQ_TO_SL_MULTIPLE = 2.5;

/** 论点时间止损小时数（ADR-0006 清晰倒 U 峰值 24h）。 */
export const QUANT_TIME_STOP_HOURS = 24;

/** 时间止损到期要求最低有效进展 R。 */
export const QUANT_TIME_STOP_MIN_PROGRESS_R = 0.3;

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

export interface QuantStructuralLevels {
  stopLoss: number;
  takeProfit: number;
  stopDistancePct: number;
  rrRatio: number;
  anchoredToWall: boolean;
  extendedToLiqMagnet: boolean;
  /** 所需最小止损或 POC 外推止损超过 maxStopPctCap 时置 true，由上层前置 skip 释放槽位。 */
  stopCapExceeded?: boolean;
}

export interface QuantCycleInput {
  cycleNumber: number;
  now: Date;
  config: StrategyConfig;
  accountEquity: number;
  availableBalance: number;
  openPositions: readonly PositionView[];
  pendingSymbols: readonly string[];
  dossiers: readonly ManagedSymbolDossier[];
  radarLeaderboard: readonly Ai500Candidate[];
  btcMacroRegime: BtcMacroRegimeResult | null;
  /** 全市场格局 V2 状态（可选；`dead_chop` 暂停新开仓，`< 1` 系数缩放单笔风险预算）。 */
  marketRegimeV2?: MarketRegimeV2Result | null;
  btcBenchmarkLine: string | null;
  dynamicRiskThrottle: DynamicRiskThrottleResult | null;
  cooldownSymbols: ReadonlySet<string>;
  /** 同方向连亏冷却状态（与 RiskEngine 1:1 对齐：处于冷却的方向直接跳过，不占槽位，放行反向机会）。 */
  directionCooldown?: DirectionLossCooldownMap | null;
  /** 可选动态最大并发持仓上限（如 BTC 4h 低效震荡 ER < 0.25 时收紧至 1 仓，与 RiskEngine 1:1 对齐）。 */
  effectiveMaxPositions?: number | null;
  roundTripFeeRate: number;
  strongThreshold?: number;
  /** 是否与生产 RiskEngine 一致硬拦截逆 BTC 4h 趋势方向（默认 true；false 时走半风险缩放）。 */
  blockCounterMacroRegime?: boolean;
  minNotionalOf?: (symbol: string) => number;
  exchangeMaxLeverageOf?: (symbol: string) => number | null;
}

export interface QuantCycleResult {
  decisions: Decision[];
  pendingThesisPlans: Map<string, PendingThesisPlan>;
  systemPrompt: string;
  userPrompt: string;
  cotTrace: string;
  rawResponse: string;
  latencyMs: number;
}

/* -------------------------------------------------------------------------- */
/*  Pure Structural Level & Leverage Math                                      */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * 与 `managedReplay.ts` 同口径的结构化止损/止盈推导纯函数（严格零前视）。
 */
export function deriveQuantStructuralLevels(input: {
  side: PositionSide;
  entryPrice: number;
  atr15m: number;
  volumeProfile: VolumeProfileResult | null;
  roundTripFeeRate: number;
  stopLossAtrMultiple?: number;
  takeProfitRMultiple?: number;
  minStopPctFloor?: number;
  minStopAtrMultiple?: number;
  maxStopPctCap?: number;
}): QuantStructuralLevels {
  const { side, entryPrice, atr15m, volumeProfile, roundTripFeeRate } = input;
  const isLong = side === 'long';
  const slAtrMult = input.stopLossAtrMultiple ?? QUANT_STOP_LOSS_ATR_MULTIPLE;
  const tpRMult = Math.max(2.0, input.takeProfitRMultiple ?? QUANT_TAKE_PROFIT_R_MULTIPLE);
  const minStopPctFloor = input.minStopPctFloor ?? 1.5;
  const minStopAtrMultiple = input.minStopAtrMultiple ?? 2.45;

  const atr15mPct = entryPrice > 0 && atr15m > 0 ? (atr15m / entryPrice) * 100 : 1.0;
  // 严格保证高于所属档位最小波动地板、4×双边手续费，且 ≥ 档位最小 ATR15m 底线（与 RiskEngine 硬底线对齐并留足取整余量）
  const minSlPct = Math.max(minStopPctFloor, roundTripFeeRate * 100 * 4, atr15mPct * minStopAtrMultiple);
  const rawMaxStopCap = input.maxStopPctCap ?? 6.0;
  const hasStopCap = Number.isFinite(rawMaxStopCap) && rawMaxStopCap > 0;
  const maxSlPct = hasStopCap ? rawMaxStopCap : Number.POSITIVE_INFINITY;
  let stopCapExceeded = hasStopCap && minSlPct > rawMaxStopCap + 1e-9;

  let slPct = stopCapExceeded ? minSlPct : clamp(atr15mPct * slAtrMult, minSlPct, maxSlPct);
  let anchoredToWall = false;

  if (volumeProfile) {
    const wall = isLong ? volumeProfile.lowerWall : volumeProfile.upperWall;
    if (wall && Number.isFinite(wall.offsetPct)) {
      const wallDistPct = Math.abs(wall.offsetPct) + 0.25;
      if (!stopCapExceeded && wallDistPct >= minSlPct && wallDistPct <= maxSlPct) {
        slPct = clamp((slPct + wallDistPct) / 2, minSlPct, maxSlPct);
        anchoredToWall = true;
      }
    }
    // 对齐 RiskEngine 筹码峰 POC 防守墙护栏：若初始止损恰好落入近端 POC 内侧禁设带，自动外推至 POC 外侧 +0.15% 缓冲
    const poc = volumeProfile.poc;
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
          anchoredToWall = true;
          if (hasStopCap && slPct > rawMaxStopCap + 1e-9) {
            stopCapExceeded = true;
          }
        }
      }
    }
  }

  const slDist = entryPrice * (slPct / 100);
  const stopLoss = isLong ? Math.max(1e-12, entryPrice - slDist) : entryPrice + slDist;

  let tpDist = slDist * tpRMult;
  let extendedToLiqMagnet = false;
  if (volumeProfile) {
    const liqTarget = isLong ? volumeProfile.nearestShortLiq : volumeProfile.nearestLongLiq;
    if (liqTarget && Number.isFinite(liqTarget.price) && liqTarget.price > 0) {
      const liqDist = Math.abs(liqTarget.price - entryPrice);
      const isRightSide = isLong ? liqTarget.price > entryPrice : liqTarget.price < entryPrice;
      if (isRightSide && liqDist >= slDist * 2.2 && liqDist <= slDist * 5.5 && liqDist > tpDist) {
        tpDist = liqDist;
        extendedToLiqMagnet = true;
      }
    }
  }

  const takeProfit = isLong
    ? entryPrice + tpDist
    : Math.max(entryPrice * 0.05, entryPrice - tpDist);
  const rrRatio = slDist > 0 ? round2(tpDist / slDist) : tpRMult;

  return {
    stopLoss,
    takeProfit,
    stopDistancePct: round2(slPct),
    rrRatio,
    anchoredToWall,
    extendedToLiqMagnet,
    stopCapExceeded,
  };
}

/**
 * Switch A 安全杠杆计算：取档位上限、交易所标的授信上限与「强平距 ≥ 2.5×SL」安全帽三者最小值。
 */
export function computeQuantSafeLeverage(input: {
  symbol: string;
  stopDistancePct: number;
  config: StrategyConfig;
  exchangeMaxLeverage?: number | null;
  minLiqToSlMultiple?: number;
}): number {
  const profileCap = isMajorSymbol(input.symbol)
    ? input.config.riskControl.btcEthMaxLeverage
    : input.config.riskControl.altcoinMaxLeverage;
  const exCap =
    input.exchangeMaxLeverage && input.exchangeMaxLeverage > 0
      ? Math.floor(input.exchangeMaxLeverage)
      : profileCap;
  const mult = input.minLiqToSlMultiple ?? QUANT_MIN_LIQ_TO_SL_MULTIPLE;
  const safeLiqCap =
    input.stopDistancePct > 0
      ? Math.floor(100 / (input.stopDistancePct * mult + 0.5))
      : profileCap;
  return Math.max(1, Math.min(profileCap, exCap, Math.max(1, safeLiqCap)));
}

/* -------------------------------------------------------------------------- */
/*  Deterministic Cycle Evaluator                                              */
/* -------------------------------------------------------------------------- */

function describeArchetype(candidate: Ai500Candidate): string {
  if (!candidate.archetype || candidate.archetype === 'none') return '顺滑主趋势';
  return AI500_ARCHETYPE_LABELS[candidate.archetype] ?? candidate.archetype;
}

export function runQuantDecisionCycle(input: QuantCycleInput): QuantCycleResult {
  const startedAt = Date.now();
  const {
    cycleNumber,
    config,
    accountEquity,
    openPositions,
    pendingSymbols,
    dossiers,
    btcMacroRegime,
    btcBenchmarkLine,
    dynamicRiskThrottle,
    cooldownSymbols,
    roundTripFeeRate,
  } = input;

  const strongThreshold = input.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const profileSpecForSlots = MANAGED_RISK_PROFILES[inferManagedRiskProfile(config)];
  const baseMaxPositions = Math.max(1, config.riskControl.maxPositions);
  const isChopTightened =
    typeof input.effectiveMaxPositions === 'number' &&
    Number.isFinite(input.effectiveMaxPositions) &&
    input.effectiveMaxPositions >= 1 &&
    Math.floor(input.effectiveMaxPositions) < baseMaxPositions;
  const baseEffectiveMax = isChopTightened
    ? Math.floor(input.effectiveMaxPositions!)
    : baseMaxPositions;
  const slotInfo = isChopTightened
    ? { effectiveMaxPositions: baseEffectiveMax, freeRolledCount: 0, bonusSlots: 0 }
    : computeEffectiveSlotCapacity(baseEffectiveMax, profileSpecForSlots.freeRollBonusSlots, openPositions);
  const maxPositions = slotInfo.effectiveMaxPositions;
  const bonusSlotSuffix = slotInfo.bonusSlots > 0 ? `（含 ${slotInfo.bonusSlots} 个保本奖励槽）` : '';
  const nowMs = input.now.getTime();
  const dirCooldown = input.directionCooldown ?? null;
  const heldSet = new Set(openPositions.map((p) => normalizeSymbol(p.symbol) ?? p.symbol));
  const pendingSet = new Set(pendingSymbols.map((s) => normalizeSymbol(s) ?? s));

  const decisions: Decision[] = [];
  const pendingThesisPlans = new Map<string, PendingThesisPlan>();
  const auditLines: string[] = [];

  const cppiScale = dynamicRiskThrottle?.scale ?? 1.0;
  const marketRegimeV2 = input.marketRegimeV2 ?? null;
  const regimeV2Scale =
    marketRegimeV2 !== null &&
    Number.isFinite(marketRegimeV2.riskScale) &&
    marketRegimeV2.riskScale > 0 &&
    marketRegimeV2.riskScale < 1
      ? marketRegimeV2.riskScale
      : 1.0;
  const macroSummary = btcMacroRegime?.summary ?? 'BTC 4h 宏观格局：中性（无逆势降权）';
  auditLines.push(`【纯量化引擎 · 周期 #${cycleNumber}】零 LLM 确定性执行（ADR-0006 4 切分 WFO 基线）`);
  if (btcBenchmarkLine) auditLines.push(`- 大盘基准：${btcBenchmarkLine}`);
  auditLines.push(`- 宏观格局：${macroSummary}`);
  if (marketRegimeV2) {
    auditLines.push(`- 全市场格局 V2：${marketRegimeV2.summary}`);
  }
  const regimeV2AuditSuffix = regimeV2Scale < 1 ? ` · 格局V2系数 ×${regimeV2Scale.toFixed(2)}` : '';
  auditLines.push(
    `- 仓位与风控：已占 ${openPositions.length + pendingSymbols.length}/${maxPositions} 槽${bonusSlotSuffix} · 单笔基准风险 ${config.riskControl.riskPerTradePercent}% · CPPI 系数 ×${cppiScale.toFixed(2)}${regimeV2AuditSuffix}`,
  );

  // 1. 已有持仓一律由 30s 机械三段式保本/锁利/宽追踪 + 24h 时间止损守护，绝不主观提前割肉
  for (const pos of openPositions) {
    const slText = pos.stopLoss ? formatCompactPrice(pos.stopLoss) : '待补挂';
    const tpText = pos.takeProfit ? formatCompactPrice(pos.takeProfit) : '待补挂';
    decisions.push({
      symbol: pos.symbol,
      action: 'hold',
      leverage: pos.leverage,
      positionSizeUsd: Math.round(pos.notional * 100) / 100,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      confidence: 100,
      riskUsd: 0,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: null,
      setupScoreBasis: '',
      adjustments: [],
      reasoning: `纯量化持仓守护中（SL=${slText} / TP=${tpText}）：交由 30s 机械保本追踪与 24h 时间止损执行，禁止情绪早割。`,
    });
    auditLines.push(
      `  · [HOLD] ${pos.symbol} ${pos.side.toUpperCase()} ${pos.leverage}x · 未实现 ${pos.unrealizedPnlPercent >= 0 ? '+' : ''}${pos.unrealizedPnlPercent.toFixed(2)}%（机械守护中）`,
    );
  }

  // 2. 评估新开仓机会
  let remainingSlots = Math.max(0, maxPositions - (openPositions.length + pendingSymbols.length));
  const candidateDossiers = dossiers
    .filter((d) => !heldSet.has(d.symbol) && !pendingSet.has(d.symbol))
    .sort((a, b) => {
      // 优先达标原型，其次按综合分降序
      const qa = a.radar.qualified ? 1 : 0;
      const qb = b.radar.qualified ? 1 : 0;
      if (qa !== qb) return qb - qa;
      return b.radar.score - a.radar.score;
    });

  if (candidateDossiers.length === 0) {
    auditLines.push('- 候选评估：当前无新展开候选标的。');
  } else {
    auditLines.push(`- 候选评估（共 ${candidateDossiers.length} 个，剩余可开槽位 ${remainingSlots}）：`);
  }

  for (const dossier of candidateDossiers) {
    const r = dossier.radar;
    const sym = dossier.symbol;

    const pushSkip = (action: 'skip' | 'wait', reason: string): void => {
      decisions.push({
        symbol: sym,
        action,
        leverage: 1,
        positionSizeUsd: 0,
        stopLoss: null,
        takeProfit: null,
        confidence: Math.round(r.score),
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: Math.round(r.score),
        setupScoreBasis: `AI500=${r.score.toFixed(0)}`,
        adjustments: [],
        reasoning: reason,
      });
      auditLines.push(`  · [${action.toUpperCase()}] ${sym}（AI500=${r.score.toFixed(0)} ${r.bias} ${describeArchetype(r)}）：${reason}`);
    };

    if (remainingSlots <= 0) {
      pushSkip('wait', `已达并发上限 ${maxPositions} 仓，保持精选集中不稀释槽位。`);
      continue;
    }

    if (!(accountEquity > 0)) {
      pushSkip('skip', '账户可用权益不足，跳过开仓。');
      continue;
    }

    if (marketRegimeV2?.regime === 'dead_chop') {
      pushSkip('wait', '全市场格局 V2 判定为死水横盘（dead_chop），暂停新开仓防磨损（已有持仓继续由机械守卫守护）。');
      continue;
    }

    if (cooldownSymbols.has(sym)) {
      pushSkip('skip', '处于平仓后 60 分钟再入冷却期内，防止同标的频繁扫损。');
      continue;
    }

    if (r.bias === 'neutral') {
      pushSkip('skip', '方向中性（无明确多空共振），跳过。');
      continue;
    }

    const activeDirCooldown = r.bias === 'long' ? dirCooldown?.long : dirCooldown?.short;
    if (activeDirCooldown && activeDirCooldown.untilMs > nowMs) {
      const remMin = Math.max(1, Math.ceil((activeDirCooldown.untilMs - nowMs) / 60_000));
      pushSkip(
        'skip',
        `同方向连亏冷却中（${r.bias === 'long' ? '做多' : '做空'}连亏 ${activeDirCooldown.consecutiveLosses} 笔，剩余 ${remMin} 分钟），跳过以保留槽位给反向机会。`,
      );
      continue;
    }

    if (r.archetype === 'compression') {
      pushSkip('wait', '处于箱体波动压缩观察态（compression），等待真实放量突破后再入场。');
      continue;
    }

    if (r.wallBlocked) {
      pushSkip('skip', '顺向贴近筹码阻力/支撑墙（净空间 < 0.8×ATR15m），赔率不足阻断。');
      continue;
    }

    const meetsEntry = r.qualified === true || r.score >= strongThreshold;
    if (!meetsEntry) {
      pushSkip(
        'wait',
        `AI500 评分 ${r.score.toFixed(0)} < ${strongThreshold} 且无达标原型，继续观望。`,
      );
      continue;
    }

    const side: PositionSide = r.bias;
    const isCounterMacro =
      btcMacroRegime !== null &&
      ((btcMacroRegime.regime === 'bull_trend' && side === 'short') ||
        (btcMacroRegime.regime === 'bear_trend' && side === 'long'));
    if (isCounterMacro && input.blockCounterMacroRegime !== false) {
      pushSkip('skip', `逆 BTC 4h 宏观主趋势（${btcMacroRegime!.regime}），不逆势开${side === 'long' ? '多' : '空'}。`);
      continue;
    }

    const fundingPct = r.metrics.fundingRatePct;
    if (typeof fundingPct === 'number' && Number.isFinite(fundingPct)) {
      if (side === 'short' && fundingPct <= -MANAGED_GUARD_DEFAULTS.maxAdverseShortFundingRatePct - 1e-9) {
        pushSkip(
          'skip',
          `极端负资金费硬拦截（${fundingPct.toFixed(4)}% ≤ -${MANAGED_GUARD_DEFAULTS.maxAdverseShortFundingRatePct.toFixed(2)}%），放弃开空并释放槽位防资金费抽血。`,
        );
        continue;
      }
      if (side === 'long' && fundingPct >= MANAGED_GUARD_DEFAULTS.maxAdverseLongFundingRatePct + 1e-9) {
        pushSkip(
          'skip',
          `极端正资金费硬拦截（+${fundingPct.toFixed(4)}% ≥ +${MANAGED_GUARD_DEFAULTS.maxAdverseLongFundingRatePct.toFixed(2)}%），放弃开多并释放槽位防资金费抽血。`,
        );
        continue;
      }
    }

    const entryPrice = r.metrics.price;
    if (!(entryPrice > 0)) {
      pushSkip('skip', '最新标的价格无效，跳过。');
      continue;
    }

    const profileSpec = MANAGED_RISK_PROFILES[inferManagedRiskProfile(config)];
    const isAggressive = profileSpec.id === 'aggressive';
    const atr15m =
      r.metrics.atr15mPct > 0 ? (entryPrice * r.metrics.atr15mPct) / 100 : entryPrice * 0.012;
    const levels = deriveQuantStructuralLevels({
      side,
      entryPrice,
      atr15m,
      volumeProfile: dossier.volumeProfile,
      roundTripFeeRate,
      stopLossAtrMultiple: isAggressive ? 2.2 : QUANT_STOP_LOSS_ATR_MULTIPLE,
      takeProfitRMultiple: isAggressive ? 3.5 : QUANT_TAKE_PROFIT_R_MULTIPLE,
      minStopPctFloor: profileSpec.minInitialStopPct,
      minStopAtrMultiple: profileSpec.minInitialStopAtr15m + 0.05,
      maxStopPctCap: profileSpec.maxInitialStopPct,
    });
    if (levels.stopCapExceeded === true) {
      pushSkip(
        'skip',
        `所需结构止损距离 ${levels.stopDistancePct.toFixed(2)}% 超过所属档位上限 ${profileSpec.maxInitialStopPct.toFixed(1)}%（高波动或近端 POC 外推越界），跳过以释放槽位给次优候选。`,
      );
      continue;
    }

    const macroScale = btcMacroRegime ? btcMacroRegime.riskMultiplierFor(side) : 1.0;
    // 与 RiskEngine 1:1 对齐：仅当所属档位启用 24h 极端加速半仓（<1）时计入缩仓系数
    const signed24h = side === 'long' ? r.metrics.change24hPct : -r.metrics.change24hPct;
    const isExtreme24h =
      profileSpec.extreme24hRiskScale < 1 &&
      Number.isFinite(signed24h) &&
      signed24h >= MANAGED_GUARD_DEFAULTS.extreme24hScaleThresholdPct &&
      Number.isFinite(r.metrics.atr15mPct) &&
      r.metrics.atr15mPct >= MANAGED_GUARD_DEFAULTS.extreme24hMinAtr15mPct;
    const extreme24hScale = isExtreme24h ? profileSpec.extreme24hRiskScale : 1.0;
    const effectiveRiskPct =
      config.riskControl.riskPerTradePercent *
      macroScale *
      cppiScale *
      extreme24hScale *
      regimeV2Scale;
    const riskUsd = Math.max(0.01, (accountEquity * effectiveRiskPct) / 100);
    const slDist = Math.abs(entryPrice - levels.stopLoss);
    const uncappedNotional = slDist > 0 ? (riskUsd / slDist) * entryPrice : accountEquity * 0.5;
    // 与 RiskEngine 1:1 对齐：按档位单仓名义硬封顶（稳健/平衡 1.8×，进取 3.0×）
    const rawNotional =
      accountEquity > 0
        ? Math.min(uncappedNotional, accountEquity * profileSpec.maxSingleNotionalEquityRatio)
        : uncappedNotional;
    const rawExchangeMin = dossier.minNotionalUsd ?? input.minNotionalOf?.(sym) ?? 5;
    const exchangeMin = Number.isFinite(rawExchangeMin) && rawExchangeMin >= 0 ? rawExchangeMin : 5;
    const stepAdjustedExchangeMin = computeMinLegalOrderNotional({
      price: entryPrice,
      minNotionalUsd: exchangeMin,
      stepSize: dossier.stepSize,
      minQty: dossier.minQty,
    });
    const bypassArtificialMin =
      config.riskControl.marginBasedLimit === true || accountEquity < 300;
    const configuredMin =
      Number.isFinite(config.riskControl.minPositionSize) && config.riskControl.minPositionSize > 0
        ? config.riskControl.minPositionSize
        : 0;
    const effectiveMin = bypassArtificialMin
      ? stepAdjustedExchangeMin
      : Math.max(configuredMin, stepAdjustedExchangeMin);

    if (!Number.isFinite(rawNotional) || rawNotional < effectiveMin) {
      pushSkip(
        'skip',
        `按单笔风险预算算得名义 $${Number.isFinite(rawNotional) ? rawNotional.toFixed(2) : '0.00'} 低于${bypassArtificialMin ? '交易所最小下单名义' : '最低名义要求'} $${effectiveMin.toFixed(2)}，跳过以保留槽位。`,
      );
      continue;
    }

    const positionSizeUsd = Math.round(rawNotional * 100) / 100;

    const leverage = computeQuantSafeLeverage({
      symbol: sym,
      stopDistancePct: levels.stopDistancePct,
      config,
      exchangeMaxLeverage: dossier.maxLeverage ?? input.exchangeMaxLeverageOf?.(sym) ?? null,
    });

    const action = side === 'long' ? 'open_long' : 'open_short';
    const archText = describeArchetype(r);
    const slAnchorNote = levels.anchoredToWall ? '（锚定筹码墙外）' : '';
    const tpAnchorNote = levels.extendedToLiqMagnet ? '（顺延清算磁吸）' : '';
    const macroNote = macroScale < 1 ? ` · 逆BTC4h×${macroScale}` : '';
    const cppiNote = cppiScale < 1 ? ` · CPPI×${cppiScale.toFixed(2)}` : '';
    const extremeNote = extreme24hScale < 1 ? ` · 24h极端加速×${extreme24hScale}` : '';
    const regimeV2Note = regimeV2Scale < 1 ? ` · 格局V2×${regimeV2Scale}` : '';
    const reasoning =
      `纯量化信号命中：AI500=${r.score.toFixed(0)}（${archText}），` +
      `SL=${formatCompactPrice(levels.stopLoss)}（${levels.stopDistancePct.toFixed(2)}%${slAnchorNote}），` +
      `TP=${formatCompactPrice(levels.takeProfit)}（${levels.rrRatio.toFixed(1)}R Maker${tpAnchorNote}），` +
      `风险预算 ${effectiveRiskPct.toFixed(2)}%（${leverage}x${macroNote}${cppiNote}${extremeNote}${regimeV2Note}）。`;

    decisions.push({
      symbol: sym,
      action,
      entryType: 'market',
      leverage,
      positionSizeUsd,
      stopLoss: levels.stopLoss,
      takeProfit: levels.takeProfit,
      confidence: Math.min(99, Math.max(60, Math.round(r.score))),
      riskUsd: Math.round(riskUsd * 100) / 100,
      reducePercent: null,
      reduceQuantity: null,
      setupScore: Math.round(r.score),
      setupScoreBasis: `AI500=${r.score.toFixed(0)} ${archText}`,
      adjustments: [],
      reasoning,
    });

    pendingThesisPlans.set(sym, {
      entryBasis: `纯量化 ${archText}（AI500=${r.score.toFixed(0)}）`,
      invalidation: `价格跌破/突破结构止损 ${formatCompactPrice(levels.stopLoss)}`,
      timeStopHours: QUANT_TIME_STOP_HOURS,
      minProgressR: QUANT_TIME_STOP_MIN_PROGRESS_R,
      maxAdverseExcursionPct: round2(Math.min(15, levels.stopDistancePct * 2.0)),
    });

    remainingSlots -= 1;
    auditLines.push(
      `  · [${action.toUpperCase()}] ${sym} @ ${formatCompactPrice(entryPrice)} · ${leverage}x · $${positionSizeUsd.toFixed(1)} · SL ${formatCompactPrice(levels.stopLoss)} / TP ${formatCompactPrice(levels.takeProfit)} (${levels.rrRatio.toFixed(1)}R)`,
    );
  }

  // 保底：若空仓且无任何候选，留一条可审计记录
  if (decisions.length === 0) {
    auditLines.push('- 本轮无持仓且无满足条件候选，保持空仓观望。');
  }

  const cotTrace = auditLines.join('\n');
  const rawResponse = `<reasoning>\n${cotTrace}\n</reasoning>\n<decision>\n${JSON.stringify(decisions, null, 2)}\n</decision>`;
  // ⚠️ 必须 ≥ 1ms：health.ts / decisionPending.ts 会把 ai_latency_ms === 0 视作在途 pending 占位行！
  const latencyMs = Math.max(1, Date.now() - startedAt);

  return {
    decisions,
    pendingThesisPlans,
    systemPrompt: '纯量化确定性规则引擎（ADR-0006 4 切分 WFO 验证基线，零 LLM 调用）。',
    userPrompt: `周期 #${cycleNumber} · 权益 ${accountEquity.toFixed(2)} USDT · 持仓 ${openPositions.length}/${maxPositions} · 候选 ${candidateDossiers.length} 个`,
    cotTrace,
    rawResponse,
    latencyMs,
  };
}
