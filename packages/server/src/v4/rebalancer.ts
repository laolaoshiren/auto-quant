/**
 * AutoQuant V4 组合净额合成与死区调仓器（`packages/server/src/v4/rebalancer.ts`）
 *
 * 职责（纯函数，线上与 4 年小资金真美元仿真 1:1 同口径）：
 *   1. 内部净额轧差：将引擎 A（资金费套利）与引擎 B（宏观 CTA 趋势）按档位系数合并，同币反向敞口直接内部抵消省双边费；
 *   2. 组合硬护栏：截取前 `maxPositions` 个最大权重标的、单币净敞口硬封顶 `≤ maxSingleWeight`、总杠杆封顶 `≤ maxGrossLeverage`；
 *   3. 死区防磨损：同方向调仓变化额 `< max(minNotional, minTradeDeltaUsd, |目标名义| × 25%)` 一律静默持仓（0 换手）；
 *   4. 灾难硬止损：每笔新开/加仓标配交易所侧 `-catastropheStopPct`（默认 -15%）硬止损、无窄止盈（`takeProfit: null`），
 *      彻底杜绝黑天鹅爆仓同时绝不窒息大趋势；
 *   5. 严格两段式执行顺序：`exitDecisions`（平仓 & 减仓，先释放保证金与槽位，含反手先平）→ `entryDecisions`（加仓 & 新开）。
 */

import {
  normalizeSymbol,
  type Decision,
  type ManagedRiskProfileId,
  type PositionView,
} from '@aq/shared';

export interface V4RebalanceProfileParams {
  profileId: ManagedRiskProfileId;
  label: string;
  maxGrossLeverage: number;
  ctaScale: number;
  carryScale: number;
  maxSingleWeight: number;
  catastropheStopPct: number;
  defaultLeverage: number;
  maxLeverage: number;
  deadbandRatio: number;
  minTradeDeltaUsd: number;
}

export interface V4TargetAllocation {
  symbol: string;
  trendContribution: number;
  carryContribution: number;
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
  };
  /** 面向操作员的可读中文决策审计流。 */
  auditReport: string;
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

function safeLeverageFor(
  profile: V4RebalanceProfileParams,
  exchangeMaxLev: number | null,
): number {
  const stopPct = profile.catastropheStopPct;
  // 保证逐仓保守强平距 >= 2.0 × 灾难止损（例如 15% 止损 → 强平距 >= 30% → 最高 3x）
  const safeLiqCap = stopPct > 0 ? Math.max(1, Math.floor(100 / (stopPct * 2.0 + 0.5))) : profile.defaultLeverage;
  const exCap = exchangeMaxLev && exchangeMaxLev > 0 ? Math.floor(exchangeMaxLev) : profile.maxLeverage;
  return Math.max(1, Math.min(profile.defaultLeverage, profile.maxLeverage, exCap, safeLiqCap));
}

function catastropheStopFor(side: 'long' | 'short', price: number, stopPct: number): number {
  const frac = Math.max(0.05, Math.min(0.30, stopPct / 100));
  return roundPrice(side === 'long' ? price * (1 - frac) : price * (1 + frac));
}

/**
 * 构建 V4 双引擎净额调仓计划（纯函数，零副作用）。
 */
export function buildV4RebalancePlan(input: {
  cycleNumber: number;
  equityUsd: number;
  profile: V4RebalanceProfileParams;
  maxPositions: number;
  trendWeights: ReadonlyMap<string, number>;
  carryWeights: ReadonlyMap<string, number>;
  openPositions: readonly PositionView[];
  markPriceOf: (symbol: string) => number | null;
  minNotionalOf: (symbol: string) => number;
  exchangeMaxLeverageOf?: (symbol: string) => number | null;
  /** 本轮是否允许开新仓/加仓（熔断或安全模式下设为 false，仅允许平仓/减仓降风险）。 */
  allowRiskIncrease?: boolean;
  trendRefreshed?: boolean;
  carryRefreshed?: boolean;
  skippedByMinNotional?: readonly string[];
}): V4RebalancePlan {
  const { equityUsd, profile, trendWeights, carryWeights } = input;
  const allowRiskIncrease = input.allowRiskIncrease !== false;
  const eq = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 0;

  // 1. 合并双引擎原始权重（内部净额轧差）
  const allTargetSyms = new Set<string>([...trendWeights.keys(), ...carryWeights.keys()]);
  const mergedList: Array<{
    symbol: string;
    trendContrib: number;
    carryContrib: number;
    rawWeight: number;
  }> = [];

  for (const rawSym of allTargetSyms) {
    const sym = normalizeSymbol(rawSym);
    if (!sym) continue;
    const tC = (trendWeights.get(rawSym) ?? 0) * profile.ctaScale;
    const cC = (carryWeights.get(rawSym) ?? 0) * profile.carryScale;
    const rawW = tC + cC;
    if (Math.abs(rawW) >= 0.02) {
      mergedList.push({ symbol: sym, trendContrib: tC, carryContrib: cC, rawWeight: rawW });
    }
  }

  // 按绝对权重降序保留前 maxPositions 个标的，并做总杠杆 + 单币上限双封顶
  mergedList.sort((a, b) => Math.abs(b.rawWeight) - Math.abs(a.rawWeight));
  const picked = mergedList.slice(0, Math.max(1, Math.floor(input.maxPositions)));
  const rawGross = picked.reduce((acc, r) => acc + Math.abs(r.rawWeight), 0);
  const grossScale = rawGross > profile.maxGrossLeverage ? profile.maxGrossLeverage / rawGross : 1;

  const targetBySym = new Map<
    string,
    { trendContrib: number; carryContrib: number; netWeight: number; targetNotionalUsd: number }
  >();
  let longNotionalUsd = 0;
  let shortNotionalUsd = 0;

  for (const r of picked) {
    const scaledW = r.rawWeight * grossScale;
    const cappedW = Math.sign(scaledW) * Math.min(Math.abs(scaledW), profile.maxSingleWeight);
    const targetNotional = cappedW * eq;
    const minN = Math.max(5, input.minNotionalOf(r.symbol) || 6);
    if (Math.abs(targetNotional) < minN) continue;
    targetBySym.set(r.symbol, {
      trendContrib: r.trendContrib * grossScale,
      carryContrib: r.carryContrib * grossScale,
      netWeight: cappedW,
      targetNotionalUsd: targetNotional,
    });
    if (targetNotional > 0) longNotionalUsd += targetNotional;
    else shortNotionalUsd += Math.abs(targetNotional);
  }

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
    const netW = tgt?.netWeight ?? 0;

    if (!markPrice || !(markPrice > 0)) {
      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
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
      `[V4双引擎] 趋势${trendC >= 0 ? '+' : ''}${(trendC * 100).toFixed(1)}% / ` +
      `资金费${carryC >= 0 ? '+' : ''}${(carryC * 100).toFixed(1)}% → 净目标${netW >= 0 ? '+' : ''}${(netW * 100).toFixed(1)}%`;

    // Case A: 完整清仓（目标组合中已移除）
    if (curPos && !tgt) {
      const closeAction = curPos.side === 'long' ? 'close_long' : 'close_short';
      exitDecisions.push({
        symbol: sym,
        action: closeAction,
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
        reasoning: `${sleeveDesc}：标的已移出 V4 目标组合，执行清仓释放保证金。`,
      });
      exitCount += 1;
      allocations.push({
        symbol: sym,
        trendContribution: 0,
        carryContribution: 0,
        netWeight: 0,
        targetNotionalUsd: 0,
        currentNotionalUsd: curSignedNotional,
        deltaNotionalUsd: -curSignedNotional,
        action: 'close',
        note: '移出目标池，清仓',
      });
      continue;
    }

    // Case B: 反手（已有持仓与目标方向相反 → 先平旧仓，再开新方向）
    if (curPos && tgt && Math.sign(curSignedNotional) !== Math.sign(tgtSignedNotional)) {
      const closeAction = curPos.side === 'long' ? 'close_long' : 'close_short';
      exitDecisions.push({
        symbol: sym,
        action: closeAction,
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
        reasoning: `${sleeveDesc}：目标方向已反转，先平旧${curPos.side === 'long' ? '多' : '空'}仓。`,
      });
      exitCount += 1;

      if (allowRiskIncrease) {
        const nextSide: 'long' | 'short' = tgtSignedNotional > 0 ? 'long' : 'short';
        const lev = safeLeverageFor(profile, input.exchangeMaxLeverageOf?.(sym) ?? null);
        const stopLoss = catastropheStopFor(nextSide, markPrice, profile.catastropheStopPct);
        const absNotional = round2(Math.abs(tgtSignedNotional));
        entryDecisions.push({
          symbol: sym,
          action: nextSide === 'long' ? 'open_long' : 'open_short',
          leverage: lev,
          positionSizeUsd: absNotional,
          stopLoss,
          takeProfit: null,
          confidence: 100,
          riskUsd: round2(absNotional * (profile.catastropheStopPct / 100)),
          reducePercent: null,
          reduceQuantity: null,
          setupScore: null,
          setupScoreBasis: 'V4_FLIP_OPEN',
          adjustments: [],
          reasoning: `${sleeveDesc}：反手建立${nextSide === 'long' ? '多' : '空'}仓（名义 ${absNotional} U · ${lev}x · 灾难止损 -${profile.catastropheStopPct}%）。`,
        });
        openCount += 1;
      }

      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
        netWeight: netW,
        targetNotionalUsd: tgtSignedNotional,
        currentNotionalUsd: curSignedNotional,
        deltaNotionalUsd: deltaNotional,
        action: 'flip',
        note: allowRiskIncrease ? '方向反转：先平后开' : '方向反转：先平（风控暂停新开）',
      });
      continue;
    }

    // Case C: 新开仓
    if (!curPos && tgt) {
      if (!allowRiskIncrease) {
        allocations.push({
          symbol: sym,
          trendContribution: trendC,
          carryContribution: carryC,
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
      const lev = safeLeverageFor(profile, input.exchangeMaxLeverageOf?.(sym) ?? null);
      const stopLoss = catastropheStopFor(side, markPrice, profile.catastropheStopPct);
      const absNotional = round2(Math.abs(tgtSignedNotional));
      entryDecisions.push({
        symbol: sym,
        action: side === 'long' ? 'open_long' : 'open_short',
        leverage: lev,
        positionSizeUsd: absNotional,
        stopLoss,
        takeProfit: null,
        confidence: 100,
        riskUsd: round2(absNotional * (profile.catastropheStopPct / 100)),
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        setupScoreBasis: 'V4_OPEN',
        adjustments: [],
        reasoning: `${sleeveDesc}：新建${side === 'long' ? '多' : '空'}仓（名义 ${absNotional} U · ${lev}x · 灾难止损 -${profile.catastropheStopPct}%）。`,
      });
      openCount += 1;
      allocations.push({
        symbol: sym,
        trendContribution: trendC,
        carryContribution: carryC,
        netWeight: netW,
        targetNotionalUsd: tgtSignedNotional,
        currentNotionalUsd: 0,
        deltaNotionalUsd: tgtSignedNotional,
        action: side === 'long' ? 'open_long' : 'open_short',
        note: `新建${side === 'long' ? '多' : '空'}仓 ${absNotional}U`,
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
        const stopLoss =
          curPos.stopLoss ?? catastropheStopFor(side, markPrice, profile.catastropheStopPct);
        entryDecisions.push({
          symbol: sym,
          action: 'add_to_position',
          leverage: curPos.leverage,
          positionSizeUsd: addUsd,
          stopLoss,
          takeProfit: null,
          confidence: 100,
          riskUsd: round2(addUsd * (profile.catastropheStopPct / 100)),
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
        // 若减仓后剩余名义不足最小下单额，直接整仓平掉避免遗留无法平仓的碎尘仓
        if (Math.abs(tgtSignedNotional) < minN * 1.15) {
          const closeAction = curPos.side === 'long' ? 'close_long' : 'close_short';
          exitDecisions.push({
            symbol: sym,
            action: closeAction,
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
            reasoning: `${sleeveDesc}：减仓后剩余名义贴近最小下单额，直接整仓平清防尘仓。`,
          });
          exitCount += 1;
          allocations.push({
            symbol: sym,
            trendContribution: trendC,
            carryContribution: carryC,
            netWeight: netW,
            targetNotionalUsd: tgtSignedNotional,
            currentNotionalUsd: curSignedNotional,
            deltaNotionalUsd: -curSignedNotional,
            action: 'close',
            note: '防尘仓整平',
          });
        } else {
          exitDecisions.push({
            symbol: sym,
            action: 'reduce_position',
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

  const lines: string[] = [
    `【AutoQuant V4 双引擎组合 · 周期 #${input.cycleNumber}】零 LLM 确定性组合调仓（档位：${profile.label} · 杠杆帽 ${profile.maxGrossLeverage}x）`,
    `- 账户权益：${eq.toFixed(2)} U | 目标仓位：${targetBySym.size}/${input.maxPositions} 币 | 目标总杠杆：${grossLeverage.toFixed(2)}x | 净多空敞口：${netExposure >= 0 ? '+' : ''}${(netExposure * 100).toFixed(1)}%（多 ${longNotionalUsd.toFixed(1)} U / 空 ${shortNotionalUsd.toFixed(1)} U）`,
    `- 引擎刷新：宏观趋势(24h)=${input.trendRefreshed ? '已重算' : '复用缓存'} · 资金费套利(72h)=${input.carryRefreshed ? '已重算' : '复用缓存'} | 动作汇总：平仓 ${exitCount} · 减仓 ${reduceCount} · 加仓 ${addCount} · 新开 ${openCount} · 静默持仓 ${holdCount}`,
  ];
  if (input.skippedByMinNotional && input.skippedByMinNotional.length > 0) {
    lines.push(`- 资金自适应跳过（最小下单额 > 权益 45%）：${input.skippedByMinNotional.join(', ')}`);
  }
  for (const a of allocations) {
    lines.push(
      `  · [${a.action.toUpperCase()}] ${a.symbol}：趋势${a.trendContribution >= 0 ? '+' : ''}${(a.trendContribution * 100).toFixed(1)}% + 资金费${a.carryContribution >= 0 ? '+' : ''}${(a.carryContribution * 100).toFixed(1)}% = 净${a.netWeight >= 0 ? '+' : ''}${(a.netWeight * 100).toFixed(1)}%（现 ${a.currentNotionalUsd.toFixed(1)}U → 标 ${a.targetNotionalUsd.toFixed(1)}U）· ${a.note}`,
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
    },
    auditReport: lines.join('\n'),
  };
}
