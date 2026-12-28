/**
 * AutoQuant V4.5 三引擎组合净额合成与智能死区调仓器（`packages/server/src/v4/rebalancer.ts`）
 *
 * 职责（纯函数，线上与 4 年小资金真美元仿真 1:1 同口径）：
 *   1. 三引擎内部净额轧差：将引擎 B（宏观趋势）+ 引擎 A（资金费套利）+ 引擎 C（5d 跨截面动量）
 *      按档位系数合并，精确量化同币反向敞口内部抵消省下的换手名义 `netOffsetSavedUsd`；
 *   2. 事前风险缩放与硬护栏：乘以 `effectiveRiskScale`（事前协方差控波 × 平滑回撤制动），
 *      截取前 `maxPositions` 个标的、总杠杆封顶 `≤ maxGrossLeverage`、单币净敞口封顶 `≤ maxSingleWeight`；
 *   3. 波动自适应灾难硬止损 & 安全逐仓杠杆：
 *      - `stopPct = clamp(catastropheStopVolMult * (dailyVol ?? 0.045) * 100, 16, 24)`；
 *      - `safeLiqCap = max(1, floor(100 / (stopPct * 1.45 + 1.0)))`（≤22% → 3x，23–24% → 2x）；
 *      - 无窄止盈（`takeProfit: null`），避免正常山寨影线打断中性对冲腿；
 *   4. Post-Only Maker-First 执行策略标注：
 *      - `V4_OPEN` / `V4_FLIP_OPEN` / `V4_ADD` / `V4_REDUCE` 与非反手 `V4_REBALANCE` 平仓标注 `'maker_first'`；
 *      - `V4_FLIP_CLOSE`（反手先平必须立即释放保证金）与 `V4_CLOSE_DUST`（防尘清仓）强制标注 `'market'`；
 *   5. 严格两段式执行顺序：`exitDecisions`（先平/减释放保证金与槽位）→ `entryDecisions`（后加/开）。
 */

import {
  normalizeSymbol,
  type Decision,
  type PortfolioQuantProfileId,
  type PositionView,
} from '@aq/shared';

const DEFAULT_FALLBACK_DAILY_VOL = 0.045;
const DEFAULT_STOP_VOL_MULT = 4.0;
const DEFAULT_STOP_MIN_PCT = 16;
const DEFAULT_STOP_MAX_PCT = 24;

export interface V4RebalanceProfileParams {
  profileId: PortfolioQuantProfileId;
  label: string;
  maxGrossLeverage: number;
  ctaScale: number;
  carryScale: number;
  /** 引擎 C（5d 跨截面动量 CSMOM）权重缩放系数；未提供时视为 0（向后兼容双引擎调用方）。 */
  csmomScale?: number;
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
  /** 是否对非紧急调仓 leg 启用 Post-Only Maker-First 智能挂单（默认 true）。 */
  makerFirstEnabled?: boolean;
}

export interface V4TargetAllocation {
  symbol: string;
  trendContribution: number;
  carryContribution: number;
  csmomContribution: number;
  /** 多引擎同币多空内部净额轧差省下的单边换手名义（USDT）。 */
  netOffsetSavedUsd: number;
  /** 该标的生效的波动自适应灾难硬止损距离（% 价格，如 16..24）。 */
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
 * `safeLiqCap = max(1, floor(100 / (stopPct * 1.45 + 1.0)))`（≤22% → 3x，23–24% → 2x）。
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

function catastropheStopFor(side: 'long' | 'short', price: number, stopPct: number): number {
  const frac = clamp(stopPct / 100, 0.05, 0.40);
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

/**
 * 构建 V4.5 三引擎净额调仓计划（纯函数，零副作用）。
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
  /** 组合事前协方差控波 × 平滑回撤制动综合风险缩放系数（默认 1）。 */
  effectiveRiskScale?: number;
  /** 单标的日化有效波动率回调（`max(vol5d, vol20d) * sqrt(6)`，用于波动自适应灾难止损）。 */
  dailyVolOf?: (symbol: string) => number | null;
  openPositions: readonly PositionView[];
  markPriceOf: (symbol: string) => number | null;
  minNotionalOf: (symbol: string) => number;
  exchangeMaxLeverageOf?: (symbol: string) => number | null;
  /** 本轮是否允许开新仓/加仓（熔断或安全模式下设为 false，仅允许平仓/减仓降风险）。 */
  allowRiskIncrease?: boolean;
  trendRefreshed?: boolean;
  carryRefreshed?: boolean;
  csmomRefreshed?: boolean;
  /** 可选观察态市场姿态标签（仅用于审计报告展示）。 */
  regimeLabel?: string;
  skippedByMinNotional?: readonly string[];
}): V4RebalancePlan {
  const { equityUsd, profile } = input;
  const allowRiskIncrease = input.allowRiskIncrease !== false;
  const eq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 0;
  const csmomScale =
    profile.csmomScale !== undefined && Number.isFinite(profile.csmomScale) ? profile.csmomScale : 0;
  const riskScale =
    input.effectiveRiskScale !== undefined &&
    Number.isFinite(input.effectiveRiskScale) &&
    input.effectiveRiskScale > 0
      ? input.effectiveRiskScale
      : 1;
  const nonUrgentPolicy: 'maker_first' | 'market' =
    profile.makerFirstEnabled !== false ? 'maker_first' : 'market';

  const trendMap = normalizeWeightMap(input.trendWeights);
  const carryMap = normalizeWeightMap(input.carryWeights);
  const csmomMap = normalizeWeightMap(input.csmomWeights);

  // 1. 合并三引擎原始权重（内部净额轧差）并乘以 effectiveRiskScale
  const allTargetSyms = new Set<string>([
    ...trendMap.keys(),
    ...carryMap.keys(),
    ...csmomMap.keys(),
  ]);

  const mergedList: Array<{
    symbol: string;
    trendContrib: number;
    carryContrib: number;
    csmomContrib: number;
    scaledWeight: number;
  }> = [];

  let fullyOffsetSavedUsd = 0;

  for (const sym of allTargetSyms) {
    const tC = (trendMap.get(sym) ?? 0) * profile.ctaScale * riskScale;
    const cC = (carryMap.get(sym) ?? 0) * profile.carryScale * riskScale;
    const mC = (csmomMap.get(sym) ?? 0) * csmomScale * riskScale;
    const scaledW = tC + cC + mC;

    if (Math.abs(scaledW) >= 0.02) {
      mergedList.push({
        symbol: sym,
        trendContrib: tC,
        carryContrib: cC,
        csmomContrib: mC,
        scaledWeight: scaledW,
      });
    } else {
      // 完全内部轧差免开仓：记录全部抵消省下的单边名义换手
      const sumAbs = Math.abs(tC) + Math.abs(cC) + Math.abs(mC);
      if (sumAbs > Math.abs(scaledW) && eq > 0) {
        fullyOffsetSavedUsd += (sumAbs - Math.abs(scaledW)) * eq;
      }
    }
  }

  // 按绝对权重降序保留前 maxPositions 个标的，并做总杠杆 + 单币上限双封顶
  mergedList.sort((a, b) =>
    Math.abs(b.scaledWeight) !== Math.abs(a.scaledWeight)
      ? Math.abs(b.scaledWeight) - Math.abs(a.scaledWeight)
      : a.symbol.localeCompare(b.symbol),
  );
  const picked = mergedList.slice(0, Math.max(1, Math.floor(input.maxPositions)));
  const rawGross = picked.reduce((acc, r) => acc + Math.abs(r.scaledWeight), 0);
  const grossScale = rawGross > profile.maxGrossLeverage ? profile.maxGrossLeverage / rawGross : 1;

  const targetBySym = new Map<
    string,
    {
      trendContrib: number;
      carryContrib: number;
      csmomContrib: number;
      netOffsetSavedUsd: number;
      netWeight: number;
      targetNotionalUsd: number;
    }
  >();
  let longNotionalUsd = 0;
  let shortNotionalUsd = 0;
  let pickedOffsetSavedUsd = 0;

  for (const r of picked) {
    const tFinal = r.trendContrib * grossScale;
    const cFinal = r.carryContrib * grossScale;
    const mFinal = r.csmomContrib * grossScale;
    const scaledW = r.scaledWeight * grossScale;
    const cappedW = Math.sign(scaledW) * Math.min(Math.abs(scaledW), profile.maxSingleWeight);
    const targetNotional = cappedW * eq;
    const minN = Math.max(5, input.minNotionalOf(r.symbol) || 6);
    if (Math.abs(targetNotional) < minN) continue;

    const sumAbsContrib = Math.abs(tFinal) + Math.abs(cFinal) + Math.abs(mFinal);
    const offsetSaved = Math.max(0, (sumAbsContrib - Math.abs(scaledW)) * eq);
    pickedOffsetSavedUsd += offsetSaved;

    targetBySym.set(r.symbol, {
      trendContrib: tFinal,
      carryContrib: cFinal,
      csmomContrib: mFinal,
      netOffsetSavedUsd: round2(offsetSaved),
      netWeight: cappedW,
      targetNotionalUsd: targetNotional,
    });
    if (targetNotional > 0) longNotionalUsd += targetNotional;
    else shortNotionalUsd += Math.abs(targetNotional);
  }

  const netOffsetTotalUsd = round2(fullyOffsetSavedUsd + pickedOffsetSavedUsd);

  // 2. 对照现有持仓生成两段式动作（先平/减，后加/开）
  const posBySym = new Map<string, PositionView>();
  for (const p of input.openPositions) {
    const sym = normalizeSymbol(p.symbol);
    if (sym) posBySym.set(sym, p);
  }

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
    const minN = Math.max(5, input.minNotionalOf(sym) || 6);
    const trendC = tgt?.trendContrib ?? 0;
    const carryC = tgt?.carryContrib ?? 0;
    const csmomC = tgt?.csmomContrib ?? 0;
    const offsetSaved = tgt?.netOffsetSavedUsd ?? 0;
    const netW = tgt?.netWeight ?? 0;
    const stopPct = computeVolAdaptiveStopPct(input.dailyVolOf?.(sym), profile);

    if (!markPrice || !(markPrice > 0)) {
      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
        csmomContribution: csmomC,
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
      `[V4.5三引擎] 趋势${trendC >= 0 ? '+' : ''}${(trendC * 100).toFixed(1)}% / ` +
      `资金费${carryC >= 0 ? '+' : ''}${(carryC * 100).toFixed(1)}% / ` +
      `动量${csmomC >= 0 ? '+' : ''}${(csmomC * 100).toFixed(1)}% → 净目标${netW >= 0 ? '+' : ''}${(netW * 100).toFixed(1)}%`;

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
        reasoning: `${sleeveDesc}：标的已移出 V4.5 目标组合，执行例行平仓释放保证金。`,
      });
      exitCount += 1;
      allocations.push({
        symbol: sym,
        trendContribution: 0,
        carryContribution: 0,
        csmomContribution: 0,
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
        const lev = computeSafeIsolatedLeverage(
          stopPct,
          profile.defaultLeverage,
          profile.maxLeverage,
          input.exchangeMaxLeverageOf?.(sym) ?? null,
        );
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
      const lev = computeSafeIsolatedLeverage(
        stopPct,
        profile.defaultLeverage,
        profile.maxLeverage,
        input.exchangeMaxLeverageOf?.(sym) ?? null,
      );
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
        netOffsetSavedUsd: offsetSaved,
        stopLossPct: stopPct,
        netWeight: netW,
        targetNotionalUsd: tgtSignedNotional,
        currentNotionalUsd: 0,
        deltaNotionalUsd: tgtSignedNotional,
        action: side === 'long' ? 'open_long' : 'open_short',
        note: `新建${side === 'long' ? '多' : '空'}仓 ${absNotional}U (SL ${stopPct.toFixed(1)}%)`,
      });
      continue;
    }

    // Case D: 同方向持仓调仓（严格死区过滤，消除无意义换手费）
    if (curPos && tgt) {
      const deadbandUsd = Math.max(
        minN,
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

      const isScalingUp = Math.abs(tgtSignedNotional) > Math.abs(curSignedNotional);
      if (isScalingUp) {
        if (!allowRiskIncrease) {
          holdCount += 1;
          allocations.push({
            symbol: sym,
            trendContribution: trendC,
            carryContribution: carryC,
            csmomContribution: csmomC,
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
        const stopLoss = curPos.stopLoss ?? catastropheStopFor(side, markPrice, stopPct);
        entryDecisions.push({
          symbol: sym,
          action: 'add_to_position',
          executionPolicy: nonUrgentPolicy,
          leverage: curPos.leverage,
          positionSizeUsd: addUsd,
          stopLoss,
          takeProfit: null,
          confidence: 100,
          riskUsd: round2(addUsd * (stopPct / 100)),
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'V4_ADD',
          adjustments: [],
          reasoning: `${sleeveDesc}：组合权重上调，同向补仓 +${addUsd} U。`,
        });
        addCount += 1;
        allocations.push({
          symbol: sym,
          trendContribution: trendC,
          carryContribution: carryC,
          csmomContribution: csmomC,
          netOffsetSavedUsd: offsetSaved,
          stopLossPct: stopPct,
          netWeight: netW,
          targetNotionalUsd: tgtSignedNotional,
          currentNotionalUsd: curSignedNotional,
          deltaNotionalUsd: deltaNotional,
          action: 'add',
          note: `补仓 +${addUsd}U`,
        });
      } else {
        const reduceUsd = round2(Math.abs(deltaNotional));
        const reducePct = Math.max(
          5,
          Math.min(90, Math.round((reduceUsd / Math.max(1, Math.abs(curSignedNotional))) * 100)),
        );
        // 若减仓后剩余名义不足最小下单额，直接市价整仓平掉避免遗留无法平仓的碎尘仓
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
            netOffsetSavedUsd: offsetSaved,
            stopLossPct: stopPct,
            netWeight: tgtSignedNotional ? netW : 0,
            targetNotionalUsd: tgtSignedNotional,
            currentNotionalUsd: curSignedNotional,
            deltaNotionalUsd: -curSignedNotional,
            action: 'close',
            note: '防尘仓市价整平',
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
    `【AutoQuant V4.5 三引擎组合 · 周期 #${input.cycleNumber}】零 LLM 确定性组合调仓（档位：${profile.label} · 杠杆帽 ${profile.maxGrossLeverage}x · 风险缩放 ${riskScale.toFixed(2)}x${regimeSuffix}）`,
    `- 账户权益：${eq.toFixed(2)} U | 目标仓位：${targetBySym.size}/${input.maxPositions} 币 | 目标总杠杆：${grossLeverage.toFixed(2)}x | 净多空敞口：${netExposure >= 0 ? '+' : ''}${(netExposure * 100).toFixed(1)}%（多 ${longNotionalUsd.toFixed(1)} U / 空 ${shortNotionalUsd.toFixed(1)} U）`,
    `- 引擎刷新：趋势(24h)=${input.trendRefreshed ? '已重算' : '复用缓存'} · 资金费(72h)=${input.carryRefreshed ? '已重算' : '复用缓存'} · 动量(24h)=${input.csmomRefreshed ? '已重算' : '复用缓存'} | 执行策略：${policyLabel}`,
    `- 动作汇总：平仓 ${exitCount} · 减仓 ${reduceCount} · 加仓 ${addCount} · 新开 ${openCount} · 静默持仓 ${holdCount} | 内部净额轧差省换手：$${netOffsetTotalUsd.toFixed(1)}`,
  ];
  if (input.skippedByMinNotional && input.skippedByMinNotional.length > 0) {
    lines.push(`- 资金自适应跳过（最小下单额 > 权益 45%）：${input.skippedByMinNotional.join(', ')}`);
  }
  for (const a of allocations) {
    const offsetNote = a.netOffsetSavedUsd >= 1 ? ` · 轧差省$${a.netOffsetSavedUsd.toFixed(0)}` : '';
    lines.push(
      `  · [${a.action.toUpperCase()}] ${a.symbol}：趋势${a.trendContribution >= 0 ? '+' : ''}${(a.trendContribution * 100).toFixed(1)}% + 资金费${a.carryContribution >= 0 ? '+' : ''}${(a.carryContribution * 100).toFixed(1)}% + 动量${a.csmomContribution >= 0 ? '+' : ''}${(a.csmomContribution * 100).toFixed(1)}% = 净${a.netWeight >= 0 ? '+' : ''}${(a.netWeight * 100).toFixed(1)}%（现 ${a.currentNotionalUsd.toFixed(1)}U → 标 ${a.targetNotionalUsd.toFixed(1)}U · SL ${a.stopLossPct.toFixed(1)}%${offsetNote}）· ${a.note}`,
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
    },
    auditReport: lines.join('\n'),
  };
}
