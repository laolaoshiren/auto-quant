/**
 * AutoQuant V5 四引擎组合净额合成与智能死区调仓器（`packages/server/src/v4/rebalancer.ts`）
 *
 * 职责（纯函数，线上与 4 年真美元全量审计 1:1 同口径）：
 *   1. 四引擎内部净额轧差：支持 Dual-Pod 预缩放权重（`dualPodWeights`）或传统标量缩放路径合并
 *      引擎 B（Trend 3.0）+ 引擎 A（Carry 3.0）+ 引擎 C（CSMOM 5d）+ 引擎 D（FlowAttn），精确量化 `netOffsetSavedUsd`；
 *   2. 死区感知事前保证金守恒（`0.90 × maxMarginUsage`）+ 小资金同向再分配（`RedistOnly`）：
 *      - 严格计入已有同向持仓保留的旧杠杆 `min(cur.lev, newLev)` 与死区静默持仓的实际名义占比，彻底消除实盘 `MCap` 拒单；
 *      - 剔除低于 `minNotional` 的碎腿，并将权重按剩余单币余量比例再分配至同方向存活腿（严守 `maxSingleWeight`）；
 *   3. 波动自适应灾难硬止损 & 4× 安全逐仓杠杆 & **P0 `safeAddStopPct` 零强平铁律**：
 *      - `stopPct = clamp(4.0 * (dailyVol ?? 0.045) * 100, 16, 24)`；
 *      - `safeLiqCap = max(1, floor(100 / (stopPct * 1.45 + 1.0)))`（≤16.55% → 4x，16.56–22.0% → 3x，22.1–24.0% → 2x）；
 *      - **MANDATORY P0 INVARIANT**：对现有逐仓杠杆 `cur.lev` 加仓（`add_to_position`）时，止损绝不放宽超出
 *        `maxSafeStopForCurLev = floor(((100 / cur.lev - 1.0) / 1.45) * 100) / 100`（如 4x 仓严格 `<= 16.55%`），
 *        并基于加权均价（blendedEntry）计算新止损，彻底杜绝杠杆漂移强平（`Liq = 0`）；
 *   4. Post-Only Maker-First 执行策略标注与严格两段式顺序：`exitDecisions` → `entryDecisions`。
 */

import {
  normalizeSymbol,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  type Decision,
  type PortfolioQuantProfileId,
  type PositionView,
} from '@aq/shared';
import { computeEffectiveMinNotionalUsd } from './universe.js';

const DEFAULT_FALLBACK_DAILY_VOL = 0.045;
const DEFAULT_STOP_VOL_MULT = 4.0;
const DEFAULT_STOP_MIN_PCT = 16;
const DEFAULT_STOP_MAX_PCT = 24;
const DEFAULT_MARGIN_HEADROOM = 0.90;
const MIN_EFFECTIVE_WEIGHT = 0.015;

export interface V4RebalanceProfileParams {
  profileId: PortfolioQuantProfileId;
  label: string;
  maxGrossLeverage: number;
  ctaScale: number;
  carryScale: number;
  /** 引擎 C（5d 跨截面动量 CSMOM）权重缩放系数；未提供时视为 0（向后兼容双引擎调用方）。 */
  csmomScale?: number;
  /** 引擎 D（量价秩序流突破：TBFA + Engine E）权重缩放系数；未提供时视为 0。 */
  flowAttnScale?: number;
  maxSingleWeight: number;
  /** 兜底灾难止损百分比（展示/兼容字段；实际优先按波动自适应区间计算）。 */
  catastropheStopPct: number;
  /** 波动自适应灾难止损的日化波动倍数（默认 4.0）。 */
  catastropheStopVolMult?: number;
  /** 波动自适应灾难止损下限（% 价格，默认 16）。 */
  catastropheStopMinPct?: number;
  /** 波动自适应灾难止损上限（% 价格，默认 24）。 */
  catastropheStopMaxPct?: number;
  defaultLeverage: number;
  maxLeverage: number;
  deadbandRatio: number;
  minTradeDeltaUsd: number;
  /** 档位允许的最大保证金占用百分比（90 / 92 / 95）或小数（0.90..0.95）。 */
  maxMarginUsage?: number;
  /** 死区感知保证金预留保守系数（默认 0.90）。 */
  marginHeadroomRatio?: number;
  /** 是否对非紧急调仓 leg 启用 Post-Only Maker-First 智能挂单（默认 true）。 */
  makerFirstEnabled?: boolean;
}

export interface V4TargetAllocation {
  symbol: string;
  trendContribution: number;
  carryContribution: number;
  csmomContribution: number;
  flowAttnContribution: number;
  /** 多引擎同币多空内部净额轧差省下的单边换手名义（USDT）。 */
  netOffsetSavedUsd: number;
  /** 该标的生效的波动自适应灾难硬止损距离（% 价格；加仓腿受 `safeAddStopPct` 钳制）。 */
  stopLossPct: number;
  netWeight: number;
  targetNotionalUsd: number;
  currentNotionalUsd: number;
  deltaNotionalUsd: number;
  action: 'open_long' | 'open_short' | 'add' | 'reduce' | 'close' | 'flip' | 'hold' | 'skip_min';
  note: string;
}

export interface V4RebalancePlan {
  /** 第一批执行：清仓（含反手先平）与减仓——释放保证金与槽位。 */
  exitDecisions: Decision[];
  /** 第二批执行：加仓与新开（含反手后新开）——消费释放后的保证金。 */
  entryDecisions: Decision[];
  /** 仅用于审计流展示的持仓/观望记录。 */
  holdDecisions: Decision[];
  /** 完整目标权重与净额分解表。 */
  allocations: V4TargetAllocation[];
  /** 目标组合汇总指标。 */
  summary: {
    targetCount: number;
    grossLeverage: number;
    netExposure: number;
    longNotionalUsd: number;
    shortNotionalUsd: number;
    exitCount: number;
    reduceCount: number;
    addCount: number;
    openCount: number;
    holdCount: number;
    /** 本轮全部标的（含完全轧差免开仓标的）内部净额抵消累计节省名义额（USDT）。 */
    netOffsetTotalUsd: number;
    /** 本轮生效的事前控波 × 平滑回撤制动综合风险缩放系数。 */
    effectiveRiskScale: number;
    /** 因低于 `minNotional` 而触发同向 `RedistOnly` 剔除并再分配的腿数。 */
    droppedByMinNotionalCount?: number;
    /** 调仓后死区感知估算保证金占用比例（小数，如 0.82 表示 82%）。 */
    estimatedMarginRatio?: number;
  };
  /** 面向操作员的可读中文决策审计流。 */
  auditReport: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function roundPrice(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1000) return Math.round(v * 100) / 100;
  if (v >= 10) return Math.round(v * 10_000) / 10_000;
  if (v >= 1) return Math.round(v * 100_000) / 100_000;
  return Math.round(v * 1_000_000) / 1_000_000;
}

/**
 * 计算单标的波动自适应灾难硬止损距离（% 价格）：
 * `clamp(catastropheStopVolMult * (dailyVol ?? 0.045) * 100, minPct, maxPct)`（默认 `[16%, 24%]`）。
 */
export function computeVolAdaptiveStopPct(
  dailyVol: number | null | undefined,
  profile: Pick<
    V4RebalanceProfileParams,
    'catastropheStopVolMult' | 'catastropheStopMinPct' | 'catastropheStopMaxPct'
  >,
): number {
  const volMult =
    profile.catastropheStopVolMult !== undefined &&
    Number.isFinite(profile.catastropheStopVolMult) &&
    profile.catastropheStopVolMult > 0
      ? profile.catastropheStopVolMult
      : DEFAULT_STOP_VOL_MULT;
  const minPct =
    profile.catastropheStopMinPct !== undefined &&
    Number.isFinite(profile.catastropheStopMinPct) &&
    profile.catastropheStopMinPct > 0
      ? profile.catastropheStopMinPct
      : DEFAULT_STOP_MIN_PCT;
  const maxPct =
    profile.catastropheStopMaxPct !== undefined &&
    Number.isFinite(profile.catastropheStopMaxPct) &&
    profile.catastropheStopMaxPct >= minPct
      ? profile.catastropheStopMaxPct
      : Math.max(minPct, DEFAULT_STOP_MAX_PCT);
  const effectiveDailyVol =
    dailyVol !== undefined && dailyVol !== null && Number.isFinite(dailyVol) && dailyVol > 0
      ? dailyVol
      : DEFAULT_FALLBACK_DAILY_VOL;
  return round2(clamp(volMult * effectiveDailyVol * 100, minPct, maxPct));
}

/**
 * 计算单标的逐仓安全杠杆上限（保证强平缓冲 ≥ 1.45× 止损距离 + 1% 维持保证金余量）：
 * `safeLiqCap = max(1, floor(100 / (stopPct * 1.45 + 1.0)))`
 * （≤16.55% → 4x，16.56%–22.0% → 3x，22.1%–24.0% → 2x）。
 */
export function computeSafeIsolatedLeverage(
  stopPct: number,
  defaultLeverage: number,
  maxLeverage: number,
  exchangeMaxLev: number | null,
): number {
  const safeLiqCap =
    stopPct > 0 ? Math.max(1, Math.floor(100 / (stopPct * 1.45 + 1.0))) : defaultLeverage;
  const exCap = exchangeMaxLev && exchangeMaxLev > 0 ? Math.floor(exchangeMaxLev) : maxLeverage;
  return Math.max(1, Math.min(defaultLeverage, maxLeverage, exCap, safeLiqCap));
}

/**
 * **MANDATORY P0 `Liq=0` SAFETY INVARIANT**：
 * 计算现有逐仓杠杆 `currentLeverage` 所能安全承受的最大止损百分比（严格满足 `stopPct * 1.45 + 1.0 <= 100 / lev`）：
 * - `7x` → `9.16%`
 * - `5x` → `13.10%`
 * - `4x` → `16.55%`
 * - `3x` → `22.29%`
 * - `2x` → `33.79%`
 */
export function computeMaxSafeStopPctForLeverage(currentLeverage: number): number {
  const safeLev = Number.isFinite(currentLeverage) && currentLeverage >= 1 ? currentLeverage : 1;
  return Math.max(1, Math.floor(((100 / safeLev - 1.0) / 1.45) * 100) / 100);
}

/**
 * 对已有逐仓持仓执行 `add_to_position` 时的安全止损距离：
 * 绝不放宽超出 `computeMaxSafeStopPctForLeverage(currentLeverage)`，彻底消除 4x 杠杆漂移强平风险。
 */
export function computeSafeAddStopPct(desiredStopPct: number, currentLeverage: number): number {
  const maxSafe = computeMaxSafeStopPctForLeverage(currentLeverage);
  const desired = Number.isFinite(desiredStopPct) && desiredStopPct > 0 ? desiredStopPct : maxSafe;
  return Math.min(desired, maxSafe);
}

function catastropheStopFor(side: 'long' | 'short', price: number, stopPct: number): number {
  const frac = clamp(stopPct / 100, 0.01, 0.40);
  return roundPrice(side === 'long' ? price * (1 - frac) : price * (1 + frac));
}

function normalizeWeightMap(map: ReadonlyMap<string, number> | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!map) return out;
  for (const [rawSym, w] of map.entries()) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-12) continue;
    const sym = normalizeSymbol(rawSym);
    if (!sym) continue;
    out.set(sym, (out.get(sym) ?? 0) + w);
  }
  return out;
}

interface WorkingTargetEntry {
  symbol: string;
  trendContrib: number;
  carryContrib: number;
  csmomContrib: number;
  flowAttnContrib: number;
  w: number;
}

function scaleEntry(r: WorkingTargetEntry, factor: number): void {
  r.trendContrib *= factor;
  r.carryContrib *= factor;
  r.csmomContrib *= factor;
  r.flowAttnContrib *= factor;
  r.w *= factor;
}

/**
 * 构建 V5 四引擎净额调仓计划（纯函数，零副作用，100% 兼容 V4.5 三引擎/双引擎调用方）。
 */
export function buildV4RebalancePlan(input: {
  cycleNumber: number;
  equityUsd: number;
  profile: V4RebalanceProfileParams;
  maxPositions: number;
  trendWeights: ReadonlyMap<string, number>;
  carryWeights: ReadonlyMap<string, number>;
  /** 引擎 C（5d 跨截面动量 CSMOM）目标权重（可选）。 */
  csmomWeights?: ReadonlyMap<string, number>;
  /** 引擎 D（量价秩序流突破：50% TBFA-48/72 + 50% Engine E）目标权重（可选）。 */
  flowAttnWeights?: ReadonlyMap<string, number>;
  /**
   * V5 Dual-Pod 预缩放分舱权重（已包含方向舱/中性舱独立控波、方向优先回撤制动、组合协方差帽与危机 Beta 钳制）。
   * 传入后直接使用各子引擎预缩放贡献求和，不再二次乘以 `ctaScale / carryScale / ... * effectiveRiskScale`。
   */
  dualPodWeights?: {
    trend: ReadonlyMap<string, number>;
    carry: ReadonlyMap<string, number>;
    csmom?: ReadonlyMap<string, number>;
    flowAttn?: ReadonlyMap<string, number>;
  };
  /** 组合事前协方差控波 × 平滑回撤制动综合风险缩放系数（默认 1；`dualPodWeights` 路径仅用于审计展示）。 */
  effectiveRiskScale?: number;
  /** 单标的日化有效波动率回调（`max(vol5d, vol20d) * sqrt(6)`，用于波动自适应灾难止损）。 */
  dailyVolOf?: (symbol: string) => number | null;
  openPositions: readonly PositionView[];
  markPriceOf: (symbol: string) => number | null;
  minNotionalOf: (symbol: string) => number;
  /** 可选：交易所最小下单步长回调（LOT_SIZE.stepSize，用于消除如 AVAXUSDT 1 张 > $5 造成的 0 张取整拒单）。 */
  lotStepSizeOf?: (symbol: string) => number | null;
  /** 可选：交易所最小下单数量回调（LOT_SIZE.minQty）。 */
  minQtyOf?: (symbol: string) => number | null;
  exchangeMaxLeverageOf?: (symbol: string) => number | null;
  /** P0-4：被 AI 投委否决的标的列表；强制归零并锁定原槽位，严禁自动从 B 表替补未审标的。 */
  vetoedSymbols?: ReadonlySet<string> | readonly string[];
  /** 可选：锁定本轮允许入选的目标白名单（如 AI 预审 A 表）；传入后绝不拉起表外未审候补。 */
  allowedTargetSymbols?: ReadonlySet<string> | readonly string[];
  /** P0-4：强防御干预需穿透 25% 调仓死区（仅保留交易所物理最小下单额底线）的标的列表。 */
  forceRebalanceSymbols?: ReadonlySet<string> | readonly string[];
  /** P0-4：当组合级 AI 风险乘数 <= 0.75 时设为 true，使全组合防御性减仓穿透 25% 死区。 */
  forceDefenseReduce?: boolean;
  /** 本轮是否允许开新仓/加仓（熔断或安全模式下设为 false，仅允许平仓/减仓降风险）。 */
  allowRiskIncrease?: boolean;
  /** 是否启用死区感知事前保证金守恒（默认 `true`）。 */
  enableMarginConservation?: boolean;
  /** 是否启用小资金同向 `RedistOnly` 碎腿权重再分配（默认 `true`）。 */
  enableSmallCapRedist?: boolean;
  trendRefreshed?: boolean;
  carryRefreshed?: boolean;
  csmomRefreshed?: boolean;
  flowAttnRefreshed?: boolean;
  /** 可选观察态市场姿态标签（仅用于审计报告展示）。 */
  regimeLabel?: string;
  skippedByMinNotional?: readonly string[];
}): V4RebalancePlan {
  const { equityUsd, profile } = input;
  const allowRiskIncrease = input.allowRiskIncrease !== false;
  const enableMarginConservation = input.enableMarginConservation !== false;
  const enableSmallCapRedist = input.enableSmallCapRedist !== false;
  const eq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 0;
  const csmomScale =
    profile.csmomScale !== undefined && Number.isFinite(profile.csmomScale) ? profile.csmomScale : 0;
  const flowAttnScale =
    profile.flowAttnScale !== undefined && Number.isFinite(profile.flowAttnScale)
      ? profile.flowAttnScale
      : 0;
  const riskScale =
    input.effectiveRiskScale !== undefined &&
    Number.isFinite(input.effectiveRiskScale) &&
    input.effectiveRiskScale > 0
      ? input.effectiveRiskScale
      : 1;
  const nonUrgentPolicy: 'maker_first' | 'market' =
    profile.makerFirstEnabled !== false ? 'maker_first' : 'market';

  const maxMarginUsageRatio =
    profile.maxMarginUsage !== undefined &&
    Number.isFinite(profile.maxMarginUsage) &&
    profile.maxMarginUsage > 0
      ? profile.maxMarginUsage > 1
        ? profile.maxMarginUsage / 100
        : profile.maxMarginUsage
      : profile.maxGrossLeverage >= 2.2
        ? 0.95
        : 0.90;
  const marginHeadroom =
    profile.marginHeadroomRatio !== undefined &&
    Number.isFinite(profile.marginHeadroomRatio) &&
    profile.marginHeadroomRatio > 0 &&
    profile.marginHeadroomRatio <= 1
      ? profile.marginHeadroomRatio
      : DEFAULT_MARGIN_HEADROOM;
  const marginBudget = maxMarginUsageRatio * marginHeadroom;

  const useDualPod = input.dualPodWeights !== undefined;
  const trendMap = normalizeWeightMap(useDualPod ? input.dualPodWeights!.trend : input.trendWeights);
  const carryMap = normalizeWeightMap(useDualPod ? input.dualPodWeights!.carry : input.carryWeights);
  const csmomMap = normalizeWeightMap(useDualPod ? input.dualPodWeights!.csmom : input.csmomWeights);
  const flowMap = normalizeWeightMap(
    useDualPod ? input.dualPodWeights!.flowAttn : input.flowAttnWeights,
  );

  // 预先索引现有持仓与单标的止损/杠杆计算缓存（供死区感知保证金守恒与调仓阶段复用）
  const posBySym = new Map<string, PositionView>();
  for (const p of input.openPositions) {
    const sym = normalizeSymbol(p.symbol);
    if (sym) posBySym.set(sym, p);
  }

  const normalizeSymSet = (src: ReadonlySet<string> | readonly string[] | undefined): Set<string> => {
    const out = new Set<string>();
    if (!src) return out;
    for (const raw of src) {
      const s = normalizeSymbol(raw);
      if (s) out.add(s);
    }
    return out;
  };
  const vetoedSet = normalizeSymSet(input.vetoedSymbols);
  const allowedTargetSet =
    input.allowedTargetSymbols !== undefined ? normalizeSymSet(input.allowedTargetSymbols) : null;
  const forceRebalanceSet = normalizeSymSet(input.forceRebalanceSymbols);
  const forceDefenseReduce = input.forceDefenseReduce === true;

  const effectiveMinNotionalOf = (sym: string): number => {
    const cur = posBySym.get(sym);
    const px = input.markPriceOf(sym) ?? cur?.markPrice ?? cur?.entryPrice ?? null;
    return computeEffectiveMinNotionalUsd(
      input.minNotionalOf(sym) || 6,
      px,
      input.lotStepSizeOf?.(sym),
      input.minQtyOf?.(sym),
    );
  };

  const oneLotNotionalOf = (sym: string): number => {
    const cur = posBySym.get(sym);
    const px = input.markPriceOf(sym) ?? cur?.markPrice ?? cur?.entryPrice ?? null;
    if (!px || !(px > 0)) return 0;
    const step = input.lotStepSizeOf?.(sym) ?? 0;
    const mq = input.minQtyOf?.(sym) ?? 0;
    const unit = Math.max(
      Number.isFinite(step) && step > 0 ? step : 0,
      Number.isFinite(mq) && mq > 0 ? mq : 0,
    );
    return unit > 0 ? unit * px * 1.01 : 0;
  };

  const stopPctCache = new Map<string, number>();
  const levCache = new Map<string, number>();
  const stopPctOf = (sym: string): number => {
    let v = stopPctCache.get(sym);
    if (v === undefined) {
      v = computeVolAdaptiveStopPct(input.dailyVolOf?.(sym), profile);
      stopPctCache.set(sym, v);
    }
    return v;
  };
  const newLevOf = (sym: string): number => {
    let v = levCache.get(sym);
    if (v === undefined) {
      v = computeSafeIsolatedLeverage(
        stopPctOf(sym),
        profile.defaultLeverage,
        profile.maxLeverage,
        input.exchangeMaxLeverageOf?.(sym) ?? null,
      );
      levCache.set(sym, v);
    }
    return v;
  };
  const effectiveLevOf = (sym: string, w: number): number => {
    const nl = newLevOf(sym);
    const cur = posBySym.get(sym);
    if (!cur) return nl;
    const sameSide = (cur.side === 'long' && w > 0) || (cur.side === 'short' && w < 0);
    return sameSide ? Math.min(Math.max(1, cur.leverage), nl) : nl;
  };

  // 1. 合并四引擎权重（内部净额轧差）
  const allTargetSyms = new Set<string>([
    ...trendMap.keys(),
    ...carryMap.keys(),
    ...csmomMap.keys(),
    ...flowMap.keys(),
  ]);

  const mergedList: WorkingTargetEntry[] = [];
  let fullyOffsetSavedUsd = 0;

  for (const sym of allTargetSyms) {
    if (vetoedSet.has(sym)) continue;
    if (allowedTargetSet !== null && !allowedTargetSet.has(sym)) continue;
    const tC = useDualPod
      ? (trendMap.get(sym) ?? 0)
      : (trendMap.get(sym) ?? 0) * profile.ctaScale * riskScale;
    const cC = useDualPod
      ? (carryMap.get(sym) ?? 0)
      : (carryMap.get(sym) ?? 0) * profile.carryScale * riskScale;
    const mC = useDualPod
      ? (csmomMap.get(sym) ?? 0)
      : (csmomMap.get(sym) ?? 0) * csmomScale * riskScale;
    const fC = useDualPod
      ? (flowMap.get(sym) ?? 0)
      : (flowMap.get(sym) ?? 0) * flowAttnScale * riskScale;
    const scaledW = tC + cC + mC + fC;

    if (Math.abs(scaledW) >= MIN_EFFECTIVE_WEIGHT) {
      mergedList.push({
        symbol: sym,
        trendContrib: tC,
        carryContrib: cC,
        csmomContrib: mC,
        flowAttnContrib: fC,
        w: scaledW,
      });
    } else {
      const sumAbs = Math.abs(tC) + Math.abs(cC) + Math.abs(mC) + Math.abs(fC);
      if (sumAbs > Math.abs(scaledW) && eq > 0) {
        fullyOffsetSavedUsd += (sumAbs - Math.abs(scaledW)) * eq;
      }
    }
  }

  // 按绝对权重降序保留前 maxPositions 个标的；若存在 AI 否决且未显式传入白名单，同步扣减已锁槽位严禁从 B 表顺位替补
  mergedList.sort((a, b) =>
    Math.abs(b.w) !== Math.abs(a.w) ? Math.abs(b.w) - Math.abs(a.w) : a.symbol.localeCompare(b.symbol),
  );
  const baseSlotCap = Math.max(1, Math.floor(input.maxPositions));
  const slotCap =
    allowedTargetSet !== null
      ? baseSlotCap
      : vetoedSet.size > 0
        ? Math.max(0, baseSlotCap - vetoedSet.size)
        : baseSlotCap;
  let picked = mergedList.slice(0, slotCap);

  // 死区感知保证金占用估算（精确计入同向旧杠杆 cur.lev 与死区静默持仓漂移名义）
  const estimateMarginRatio = (items: readonly WorkingTargetEntry[]): number => {
    let mSum = 0;
    for (const r of items) {
      const lev = effectiveLevOf(r.symbol, r.w);
      let effAbsW = Math.abs(r.w);
      const cur = posBySym.get(r.symbol);
      if (cur && eq > 0) {
        const mk = input.markPriceOf(r.symbol) ?? cur.markPrice ?? cur.entryPrice;
        const sameSide = (cur.side === 'long' && r.w > 0) || (cur.side === 'short' && r.w < 0);
        if (sameSide && Number.isFinite(mk) && mk > 0) {
          const curNot = cur.quantity * mk;
          const tgtNot = Math.abs(r.w) * eq;
          const minN = effectiveMinNotionalOf(r.symbol);
          const db = Math.max(minN, profile.minTradeDeltaUsd, tgtNot * profile.deadbandRatio);
          if (Math.abs(tgtNot - curNot) < db) {
            effAbsW = Math.max(effAbsW, curNot / eq);
          }
        }
      }
      mSum += effAbsW / lev;
    }
    return mSum;
  };

  const enforceGrossSingleAndMargin = (items: WorkingTargetEntry[]): void => {
    const gross = items.reduce((acc, r) => acc + Math.abs(r.w), 0);
    if (gross > profile.maxGrossLeverage && gross > 1e-12) {
      const gSc = profile.maxGrossLeverage / gross;
      for (const r of items) scaleEntry(r, gSc);
    }
    for (const r of items) {
      const absW = Math.abs(r.w);
      if (absW > profile.maxSingleWeight && absW > 1e-12) {
        scaleEntry(r, profile.maxSingleWeight / absW);
      }
    }
    if (enableMarginConservation && items.length > 0) {
      for (let iter = 0; iter < 3; iter += 1) {
        const mSum = estimateMarginRatio(items);
        if (mSum <= marginBudget || !(mSum > 0)) break;
        const mSc = (marginBudget / mSum) * 0.99;
        for (const r of items) scaleEntry(r, mSc);
      }
    }
  };

  enforceGrossSingleAndMargin(picked);

  // 同向 RedistOnly：剔除低于 minNotional 的碎腿，按单币余量比例再分配给同向存活腿
  let droppedByMinNotionalCount = 0;
  if (enableSmallCapRedist && eq > 0 && picked.length > 0) {
    const redistributeSide = (sideItems: WorkingTargetEntry[]): WorkingTargetEntry[] => {
      const active = [...sideItems].sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
      let pool = 0;
      while (active.length > 0) {
        if (pool > 1e-6) {
          const slack = active.map((r) => Math.max(0, profile.maxSingleWeight - Math.abs(r.w)));
          const totalSlack = slack.reduce((a, v) => a + v, 0);
          if (totalSlack > 1e-6) {
            const addTotal = Math.min(pool, totalSlack);
            for (let i = 0; i < active.length; i += 1) {
              const add = addTotal * (slack[i]! / totalSlack);
              const prevAbs = Math.abs(active[i]!.w);
              if (prevAbs > 1e-12 && add > 0) {
                scaleEntry(active[i]!, (prevAbs + add) / prevAbs);
              }
            }
            pool -= addTotal;
          }
        }
        const last = active[active.length - 1]!;
        const minN = effectiveMinNotionalOf(last.symbol);
        if (Math.abs(last.w) * eq >= minN) break;
        pool += Math.abs(last.w);
        droppedByMinNotionalCount += 1;
        active.pop();
      }
      return active;
    };

    const longs = redistributeSide(picked.filter((r) => r.w > 0));
    const shorts = redistributeSide(picked.filter((r) => r.w < 0));
    picked = [...longs, ...shorts];
    enforceGrossSingleAndMargin(picked);
  }

  const finalEstimatedMarginRatio = picked.length > 0 ? round3(estimateMarginRatio(picked)) : 0;

  const targetBySym = new Map<
    string,
    {
      trendContrib: number;
      carryContrib: number;
      csmomContrib: number;
      flowAttnContrib: number;
      netOffsetSavedUsd: number;
      netWeight: number;
      targetNotionalUsd: number;
    }
  >();
  let longNotionalUsd = 0;
  let shortNotionalUsd = 0;
  let pickedOffsetSavedUsd = 0;

  for (const r of picked) {
    const targetNotional = r.w * eq;
    const minN = effectiveMinNotionalOf(r.symbol);
    if (Math.abs(targetNotional) < minN) {
      droppedByMinNotionalCount += 1;
      continue;
    }

    const sumAbsContrib =
      Math.abs(r.trendContrib) +
      Math.abs(r.carryContrib) +
      Math.abs(r.csmomContrib) +
      Math.abs(r.flowAttnContrib);
    const offsetSaved = Math.max(0, (sumAbsContrib - Math.abs(r.w)) * eq);
    pickedOffsetSavedUsd += offsetSaved;

    targetBySym.set(r.symbol, {
      trendContrib: r.trendContrib,
      carryContrib: r.carryContrib,
      csmomContrib: r.csmomContrib,
      flowAttnContrib: r.flowAttnContrib,
      netOffsetSavedUsd: round2(offsetSaved),
      netWeight: r.w,
      targetNotionalUsd: targetNotional,
    });
    if (targetNotional > 0) longNotionalUsd += targetNotional;
    else shortNotionalUsd += Math.abs(targetNotional);
  }

  const netOffsetTotalUsd = round2(fullyOffsetSavedUsd + pickedOffsetSavedUsd);

  // 2. 对照现有持仓生成两段式动作（先平/减，后加/开）
  const unionSyms = new Set<string>([...posBySym.keys(), ...targetBySym.keys()]);
  const exitDecisions: Decision[] = [];
  const entryDecisions: Decision[] = [];
  const holdDecisions: Decision[] = [];
  const allocations: V4TargetAllocation[] = [];

  let exitCount = 0;
  let reduceCount = 0;
  let addCount = 0;
  let openCount = 0;
  let holdCount = 0;

  for (const sym of [...unionSyms].sort()) {
    const curPos = posBySym.get(sym);
    const tgt = targetBySym.get(sym);
    const markPrice = input.markPriceOf(sym) ?? curPos?.markPrice ?? curPos?.entryPrice ?? null;
    const curSignedNotional = curPos
      ? (curPos.side === 'long' ? 1 : -1) *
        (markPrice && markPrice > 0 ? curPos.quantity * markPrice : curPos.notional)
      : 0;
    const tgtSignedNotional = tgt?.targetNotionalUsd ?? 0;
    const deltaNotional = tgtSignedNotional - curSignedNotional;
    const minN = effectiveMinNotionalOf(sym);
    const oneLotUsd = oneLotNotionalOf(sym);
    const trendC = tgt?.trendContrib ?? 0;
    const carryC = tgt?.carryContrib ?? 0;
    const csmomC = tgt?.csmomContrib ?? 0;
    const flowAttnC = tgt?.flowAttnContrib ?? 0;
    const offsetSaved = tgt?.netOffsetSavedUsd ?? 0;
    const netW = tgt?.netWeight ?? 0;
    const stopPct = stopPctOf(sym);

    if (!markPrice || !(markPrice > 0)) {
      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
        csmomContribution: csmomC,
        flowAttnContribution: flowAttnC,
        netOffsetSavedUsd: offsetSaved,
        stopLossPct: stopPct,
        netWeight: netW,
        targetNotionalUsd: tgtSignedNotional,
        currentNotionalUsd: curSignedNotional,
        deltaNotionalUsd: deltaNotional,
        action: 'skip_min',
        note: '缺少有效标记价，本轮跳过',
      });
      continue;
    }

    const sleeveDesc =
      `[量化组合四引擎] 趋势${trendC >= 0 ? '+' : ''}${(trendC * 100).toFixed(1)}% / ` +
      `资金费${carryC >= 0 ? '+' : ''}${(carryC * 100).toFixed(1)}% / ` +
      `动量${csmomC >= 0 ? '+' : ''}${(csmomC * 100).toFixed(1)}% / ` +
      `量价流${flowAttnC >= 0 ? '+' : ''}${(flowAttnC * 100).toFixed(1)}% → 净目标${netW >= 0 ? '+' : ''}${(netW * 100).toFixed(1)}%`;

    // Case A: 完整清仓（目标组合中已移除；非反手例行平仓享 Maker-First）
    if (curPos && !tgt) {
      const closeAction = curPos.side === 'long' ? 'close_long' : 'close_short';
      exitDecisions.push({
        symbol: sym,
        action: closeAction,
        executionPolicy: nonUrgentPolicy,
        leverage: curPos.leverage,
        positionSizeUsd: round2(Math.abs(curSignedNotional)),
        stopLoss: null,
        takeProfit: null,
        confidence: 100,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_REBALANCE',
        adjustments: [],
        reasoning: `${sleeveDesc}：标的已移出目标组合，执行例行平仓释放保证金。`,
      });
      exitCount += 1;
      allocations.push({
        symbol: sym,
        trendContribution: 0,
        carryContribution: 0,
        csmomContribution: 0,
        flowAttnContribution: 0,
        netOffsetSavedUsd: 0,
        stopLossPct: stopPct,
        netWeight: 0,
        targetNotionalUsd: 0,
        currentNotionalUsd: curSignedNotional,
        deltaNotionalUsd: -curSignedNotional,
        action: 'close',
        note: '移出目标池，清仓',
      });
      continue;
    }

    // Case B: 反手（先市价平旧仓立即释放保证金，再 Maker-First 开新方向）
    if (curPos && tgt && Math.sign(curSignedNotional) !== Math.sign(tgtSignedNotional)) {
      const closeAction = curPos.side === 'long' ? 'close_long' : 'close_short';
      exitDecisions.push({
        symbol: sym,
        action: closeAction,
        executionPolicy: 'market',
        leverage: curPos.leverage,
        positionSizeUsd: round2(Math.abs(curSignedNotional)),
        stopLoss: null,
        takeProfit: null,
        confidence: 100,
        riskUsd: 0,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_FLIP_CLOSE',
        adjustments: [],
        reasoning: `${sleeveDesc}：目标方向已反转，先市价平旧${curPos.side === 'long' ? '多' : '空'}仓释放保证金。`,
      });
      exitCount += 1;

      if (allowRiskIncrease) {
        const nextSide: 'long' | 'short' = tgtSignedNotional > 0 ? 'long' : 'short';
        const lev = newLevOf(sym);
        const stopLoss = catastropheStopFor(nextSide, markPrice, stopPct);
        const absNotional = round2(Math.abs(tgtSignedNotional));
        entryDecisions.push({
          symbol: sym,
          action: nextSide === 'long' ? 'open_long' : 'open_short',
          executionPolicy: nonUrgentPolicy,
          leverage: lev,
          positionSizeUsd: absNotional,
          stopLoss,
          takeProfit: null,
          confidence: 100,
          riskUsd: round2(absNotional * (stopPct / 100)),
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'V4_FLIP_OPEN',
          adjustments: [],
          reasoning: `${sleeveDesc}：反手建立${nextSide === 'long' ? '多' : '空'}仓（名义 ${absNotional} U · ${lev}x · 波动自适应止损 -${stopPct.toFixed(1)}%）。`,
        });
        openCount += 1;
      }

      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
        csmomContribution: csmomC,
        flowAttnContribution: flowAttnC,
        netOffsetSavedUsd: offsetSaved,
        stopLossPct: stopPct,
        netWeight: netW,
        targetNotionalUsd: tgtSignedNotional,
        currentNotionalUsd: curSignedNotional,
        deltaNotionalUsd: deltaNotional,
        action: 'flip',
        note: allowRiskIncrease ? '方向反转：先市价平后开' : '方向反转：先平（风控暂停新开）',
      });
      continue;
    }

    // Case C: 新开仓（非紧急 → Maker-First）
    if (!curPos && tgt) {
      if (!allowRiskIncrease) {
        allocations.push({
          symbol: sym,
          trendContribution: trendC,
          carryContribution: carryC,
          csmomContribution: csmomC,
          flowAttnContribution: flowAttnC,
          netOffsetSavedUsd: offsetSaved,
          stopLossPct: stopPct,
          netWeight: netW,
          targetNotionalUsd: tgtSignedNotional,
          currentNotionalUsd: 0,
          deltaNotionalUsd: tgtSignedNotional,
          action: 'hold',
          note: '风控暂停新开，暂缓建仓',
        });
        continue;
      }
      const side: 'long' | 'short' = tgtSignedNotional > 0 ? 'long' : 'short';
      const lev = newLevOf(sym);
      const stopLoss = catastropheStopFor(side, markPrice, stopPct);
      const absNotional = round2(Math.abs(tgtSignedNotional));
      entryDecisions.push({
        symbol: sym,
        action: side === 'long' ? 'open_long' : 'open_short',
        executionPolicy: nonUrgentPolicy,
        leverage: lev,
        positionSizeUsd: absNotional,
        stopLoss,
        takeProfit: null,
        confidence: 100,
        riskUsd: round2(absNotional * (stopPct / 100)),
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_OPEN',
        adjustments: [],
        reasoning: `${sleeveDesc}：新建${side === 'long' ? '多' : '空'}仓（名义 ${absNotional} U · ${lev}x · 波动自适应止损 -${stopPct.toFixed(1)}%）。`,
      });
      openCount += 1;
      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
        csmomContribution: csmomC,
        flowAttnContribution: flowAttnC,
        netOffsetSavedUsd: offsetSaved,
        stopLossPct: stopPct,
        netWeight: netW,
        targetNotionalUsd: tgtSignedNotional,
        currentNotionalUsd: 0,
        deltaNotionalUsd: tgtSignedNotional,
        action: side === 'long' ? 'open_long' : 'open_short',
        note: `新建${side === 'long' ? '多' : '空'}仓 ${absNotional}U (${lev}x · SL ${stopPct.toFixed(1)}%)`,
      });
      continue;
    }

    // Case D: 同方向持仓调仓（严格死区过滤，强防御干预可穿透 25% 死区仅保物理最小下单底线）
    if (curPos && tgt) {
      const isScalingUp = Math.abs(tgtSignedNotional) > Math.abs(curSignedNotional);
      const bypassDeadband =
        !isScalingUp && (forceRebalanceSet.has(sym) || forceDefenseReduce);
      const physicalDeltaFloor = isScalingUp ? minN : Math.max(minN, oneLotUsd);
      const deadbandUsd = bypassDeadband
        ? physicalDeltaFloor
        : Math.max(
            physicalDeltaFloor,
            profile.minTradeDeltaUsd,
            Math.abs(tgtSignedNotional) * profile.deadbandRatio,
          );
      if (Math.abs(deltaNotional) < deadbandUsd) {
        holdCount += 1;
        holdDecisions.push({
          symbol: sym,
          action: 'hold',
          leverage: curPos.leverage,
          positionSizeUsd: round2(Math.abs(curSignedNotional)),
          stopLoss: curPos.stopLoss,
          takeProfit: curPos.takeProfit,
          confidence: 100,
          riskUsd: 0,
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'V4_HOLD',
          adjustments: [],
          reasoning: `${sleeveDesc}：偏差 ${round2(Math.abs(deltaNotional))} U < 死区 ${round2(deadbandUsd)} U，静默持仓省手续费。`,
        });
        allocations.push({
          symbol: sym,
          trendContribution: trendC,
          carryContribution: carryC,
          csmomContribution: csmomC,
          flowAttnContribution: flowAttnC,
          netOffsetSavedUsd: offsetSaved,
          stopLossPct: stopPct,
          netWeight: netW,
          targetNotionalUsd: tgtSignedNotional,
          currentNotionalUsd: curSignedNotional,
          deltaNotionalUsd: deltaNotional,
          action: 'hold',
          note: `死区内静默持仓（差 ${round2(Math.abs(deltaNotional))}U < ${round2(deadbandUsd)}U）`,
        });
        continue;
      }

      if (isScalingUp) {
        if (!allowRiskIncrease) {
          holdCount += 1;
          allocations.push({
            symbol: sym,
            trendContribution: trendC,
            carryContribution: carryC,
            csmomContribution: csmomC,
            flowAttnContribution: flowAttnC,
            netOffsetSavedUsd: offsetSaved,
            stopLossPct: stopPct,
            netWeight: netW,
            targetNotionalUsd: tgtSignedNotional,
            currentNotionalUsd: curSignedNotional,
            deltaNotionalUsd: deltaNotional,
            action: 'hold',
            note: '风控暂停加仓，保持原仓',
          });
          continue;
        }
        const addUsd = round2(Math.abs(deltaNotional));
        const side: 'long' | 'short' = curPos.side === 'long' ? 'long' : 'short';
        // MANDATORY P0 LIQ=0 GUARD: on add_to_position to an existing leveraged leg,
        // NEVER widen SL beyond computeMaxSafeStopPctForLeverage(curPos.leverage) relative to blendedEntry!
        const safeAddStopPct = computeSafeAddStopPct(stopPct, curPos.leverage);
        const curQty = Number.isFinite(curPos.quantity) && curPos.quantity > 0 ? curPos.quantity : 0;
        const curEntry =
          Number.isFinite(curPos.entryPrice) && curPos.entryPrice > 0
            ? curPos.entryPrice
            : markPrice;
        const addQty = markPrice > 0 ? addUsd / markPrice : 0;
        const blendedEntry =
          curQty + addQty > 0
            ? (curEntry * curQty + markPrice * addQty) / (curQty + addQty)
            : markPrice;
        const rawSafeStop = catastropheStopFor(side, blendedEntry, safeAddStopPct);
        const stopLoss =
          side === 'long'
            ? Math.min(rawSafeStop, roundPrice(markPrice * 0.995))
            : Math.max(rawSafeStop, roundPrice(markPrice * 1.005));

        entryDecisions.push({
          symbol: sym,
          action: 'add_to_position',
          executionPolicy: nonUrgentPolicy,
          leverage: curPos.leverage,
          positionSizeUsd: addUsd,
          stopLoss,
          takeProfit: null,
          confidence: 100,
          riskUsd: round2(addUsd * (safeAddStopPct / 100)),
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'V4_ADD',
          adjustments: [],
          reasoning: `${sleeveDesc}：组合权重上调，同向补仓 +${addUsd} U（${curPos.leverage}x 安全止损 -${safeAddStopPct.toFixed(2)}%）。`,
        });
        addCount += 1;
        allocations.push({
          symbol: sym,
          trendContribution: trendC,
          carryContribution: carryC,
          csmomContribution: csmomC,
          flowAttnContribution: flowAttnC,
          netOffsetSavedUsd: offsetSaved,
          stopLossPct: safeAddStopPct,
          netWeight: netW,
          targetNotionalUsd: tgtSignedNotional,
          currentNotionalUsd: curSignedNotional,
          deltaNotionalUsd: deltaNotional,
          action: 'add',
          note: `补仓 +${addUsd}U (SL ${safeAddStopPct.toFixed(2)}%)`,
        });
      } else {
        const reduceUsd = round2(Math.abs(deltaNotional));
        const reducePct = Math.max(
          5,
          Math.min(90, Math.round((reduceUsd / Math.max(1, Math.abs(curSignedNotional))) * 100)),
        );
        const stepSize = input.lotStepSizeOf?.(sym) ?? 0;
        const minQty = input.minQtyOf?.(sym) ?? 0;
        const minLotStep = Math.max(
          Number.isFinite(stepSize) && stepSize > 0 ? stepSize : 0,
          Number.isFinite(minQty) && minQty > 0 ? minQty : 0,
        );
        const plannedReduceQty = curPos.quantity * (reducePct / 100);
        const flooredReduceQty =
          minLotStep > 0
            ? Math.floor(plannedReduceQty / minLotStep + 1e-12) * minLotStep
            : plannedReduceQty;
        const residualQtyAfterReduce = curPos.quantity - flooredReduceQty;
        const cannotPartialReduceLot =
          minLotStep > 0 &&
          (flooredReduceQty < minLotStep - 1e-12 ||
            (residualQtyAfterReduce > 1e-12 && residualQtyAfterReduce < minLotStep - 1e-12));

        // 若减仓后剩余名义不足最小下单额（或剩余数量不足 1 手步长），直接市价整仓平掉避免遗留无法平仓的碎尘仓
        if (Math.abs(tgtSignedNotional) < minN * 1.15) {
          const closeAction = curPos.side === 'long' ? 'close_long' : 'close_short';
          exitDecisions.push({
            symbol: sym,
            action: closeAction,
            executionPolicy: 'market',
            leverage: curPos.leverage,
            positionSizeUsd: round2(Math.abs(curSignedNotional)),
            stopLoss: null,
            takeProfit: null,
            confidence: 100,
            riskUsd: 0,
            reducePercent: null,
            reduceQuantity: null,
            setupScore: null,
            setupScoreBasis: 'V4_CLOSE_DUST',
            adjustments: [],
            reasoning: `${sleeveDesc}：减仓后剩余名义贴近最小下单额，直接市价整仓平清防尘仓。`,
          });
          exitCount += 1;
          allocations.push({
            symbol: sym,
            trendContribution: trendC,
            carryContribution: carryC,
            csmomContribution: csmomC,
            flowAttnContribution: flowAttnC,
            netOffsetSavedUsd: offsetSaved,
            stopLossPct: stopPct,
            netWeight: tgtSignedNotional ? netW : 0,
            targetNotionalUsd: tgtSignedNotional,
            currentNotionalUsd: curSignedNotional,
            deltaNotionalUsd: -curSignedNotional,
            action: 'close',
            note: '防尘仓市价整平',
          });
        } else if (cannotPartialReduceLot) {
          // 当前持仓按交易所 stepSize 无法合法部分减仓（如 1 张 AVAX 减 30% 取整为 0 张），静默持有避免零张拒单
          holdCount += 1;
          holdDecisions.push({
            symbol: sym,
            action: 'hold',
            leverage: curPos.leverage,
            positionSizeUsd: round2(Math.abs(curSignedNotional)),
            stopLoss: curPos.stopLoss,
            takeProfit: curPos.takeProfit,
            confidence: 100,
            riskUsd: 0,
            reducePercent: null,
            reduceQuantity: null,
            setupScore: null,
            setupScoreBasis: 'V4_HOLD',
            adjustments: [],
            reasoning: `${sleeveDesc}：拟减仓数量按步长取整不足 1 手，静默持仓防零张拒单。`,
          });
          allocations.push({
            symbol: sym,
            trendContribution: trendC,
            carryContribution: carryC,
            csmomContribution: csmomC,
            flowAttnContribution: flowAttnC,
            netOffsetSavedUsd: offsetSaved,
            stopLossPct: stopPct,
            netWeight: netW,
            targetNotionalUsd: tgtSignedNotional,
            currentNotionalUsd: curSignedNotional,
            deltaNotionalUsd: deltaNotional,
            action: 'hold',
            note: '不足 1 手减仓步长，静默持仓防零张拒单',
          });
        } else {
          exitDecisions.push({
            symbol: sym,
            action: 'reduce_position',
            executionPolicy: nonUrgentPolicy,
            leverage: curPos.leverage,
            positionSizeUsd: reduceUsd,
            stopLoss: curPos.stopLoss,
            takeProfit: curPos.takeProfit,
            confidence: 100,
            riskUsd: 0,
            reducePercent: reducePct,
            reduceQuantity: null,
            setupScore: null,
            setupScoreBasis: 'V4_REDUCE',
            adjustments: [],
            reasoning: `${sleeveDesc}：组合权重下调，减仓 ${reducePct}%（约 -${reduceUsd} U）。`,
          });
          reduceCount += 1;
          allocations.push({
            symbol: sym,
            trendContribution: trendC,
            carryContribution: carryC,
            csmomContribution: csmomC,
            flowAttnContribution: flowAttnC,
            netOffsetSavedUsd: offsetSaved,
            stopLossPct: stopPct,
            netWeight: netW,
            targetNotionalUsd: tgtSignedNotional,
            currentNotionalUsd: curSignedNotional,
            deltaNotionalUsd: deltaNotional,
            action: 'reduce',
            note: `减仓 ${reducePct}% (-${reduceUsd}U)`,
          });
        }
      }
    }
  }

  const grossLeverage = eq > 0 ? round2((longNotionalUsd + shortNotionalUsd) / eq) : 0;
  const netExposure = eq > 0 ? round2((longNotionalUsd - shortNotionalUsd) / eq) : 0;

  const regimeSuffix = input.regimeLabel ? ` · 姿态：${input.regimeLabel}` : '';
  const policyLabel = nonUrgentPolicy === 'maker_first' ? 'Maker-First 智能挂单' : '市价直出';
  const lines: string[] = [
    `【量化组合 · ${PORTFOLIO_QUANT_ENGINE_VERSION} 周期 #${input.cycleNumber}】零 LLM 四引擎确定性组合调仓（档位：${profile.label} · 杠杆帽 ${profile.maxGrossLeverage}x · 风险缩放 ${riskScale.toFixed(2)}x${regimeSuffix}）`,
    `- 账户权益：${eq.toFixed(2)} U | 目标仓位：${targetBySym.size}/${input.maxPositions} 币 | 目标总杠杆：${grossLeverage.toFixed(2)}x | 估算保证金：${(finalEstimatedMarginRatio * 100).toFixed(1)}% | 净多空敞口：${netExposure >= 0 ? '+' : ''}${(netExposure * 100).toFixed(1)}%（多 ${longNotionalUsd.toFixed(1)} U / 空 ${shortNotionalUsd.toFixed(1)} U）`,
    `- 引擎刷新：趋势(24h)=${input.trendRefreshed ? '已重算' : '复用缓存'} · 资金费(24h分批)=${input.carryRefreshed ? '已重算' : '复用缓存'} · 动量(24h)=${input.csmomRefreshed ? '已重算' : '复用缓存'} · 量价流(24h)=${input.flowAttnRefreshed ? '已重算' : '复用缓存'} | 执行策略：${policyLabel}`,
    `- 动作汇总：平仓 ${exitCount} · 减仓 ${reduceCount} · 加仓 ${addCount} · 新开 ${openCount} · 静默持仓 ${holdCount} | 内部净额轧差省换手：$${netOffsetTotalUsd.toFixed(1)}`,
  ];
  if (input.skippedByMinNotional && input.skippedByMinNotional.length > 0) {
    lines.push(`- 资金自适应跳过（最小下单额 > 权益 25%）：${input.skippedByMinNotional.join(', ')}`);
  }
  for (const a of allocations) {
    const offsetNote = a.netOffsetSavedUsd >= 1 ? ` · 轧差省$${a.netOffsetSavedUsd.toFixed(0)}` : '';
    lines.push(
      `  · [${a.action.toUpperCase()}] ${a.symbol}：趋势${a.trendContribution >= 0 ? '+' : ''}${(a.trendContribution * 100).toFixed(1)}% + 资金费${a.carryContribution >= 0 ? '+' : ''}${(a.carryContribution * 100).toFixed(1)}% + 动量${a.csmomContribution >= 0 ? '+' : ''}${(a.csmomContribution * 100).toFixed(1)}% + 量价流${a.flowAttnContribution >= 0 ? '+' : ''}${(a.flowAttnContribution * 100).toFixed(1)}% = 净${a.netWeight >= 0 ? '+' : ''}${(a.netWeight * 100).toFixed(1)}%（现 ${a.currentNotionalUsd.toFixed(1)}U → 标 ${a.targetNotionalUsd.toFixed(1)}U · SL ${a.stopLossPct.toFixed(1)}%${offsetNote}）· ${a.note}`,
    );
  }

  return {
    exitDecisions,
    entryDecisions,
    holdDecisions,
    allocations,
    summary: {
      targetCount: targetBySym.size,
      grossLeverage,
      netExposure,
      longNotionalUsd: round2(longNotionalUsd),
      shortNotionalUsd: round2(shortNotionalUsd),
      exitCount,
      reduceCount,
      addCount,
      openCount,
      holdCount,
      netOffsetTotalUsd,
      effectiveRiskScale: round2(riskScale),
      droppedByMinNotionalCount,
      estimatedMarginRatio: finalEstimatedMarginRatio,
    },
    auditReport: lines.join('\n'),
  };
}
