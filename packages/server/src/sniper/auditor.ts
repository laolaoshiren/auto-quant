/**
 * 动量狙击（v2.0）结构防插针价位构建 + 确定性仓位与盈亏比审计引擎（`packages/server/src/sniper/auditor.ts`）
 *
 * 100% 忠实移植自实盘验证的 `solo_tools.mjs`：
 *   - 基于 15m/1H 真实结构波段低点/高点 + 1H ATR 缓冲确定防插针止损位（严守 dSL ∈ [1.50%, 3.50%]）；
 *   - 逐仓自适应杠杆（低波高档 / 高波降档，并按保守 MMR 0.5%/1.0% 硬保证 LiqRatio = dLiq / dSL >= 3.5x）；
 *   - 按最坏双边 Taker 费率（0.05% × 2）+ 0.05% 滑点缓冲精算单位风险，精准计算下单张数与 TP1(45%) / TP2(55%)；
 *   - 严守组合总热力（正常 12% / 连亏 ≥2 笔冷却 4.4%）、单仓/总名义上限与总保证金占比（≤75%）；
 *   - 极小本金账户自动兼容：若 45% TP1 拆分低于交易所 minNotional（如 $5），自动微调至合法最小拆分或在极小仓时走单腿 TP2 + TP1 价触发 BE+。
 */

import {
  isMajorSymbol,
  type Kline,
  type MomentumSniperProfileSpec,
  type PositionSide,
} from '@aq/shared';

export interface SniperSymbolSpec {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  maxLeverage?: number | null;
}

export interface SniperStructuralLevels {
  entry: number;
  sl: number;
  bePlusSl: number;
  tp1: number;
  shelf2Trigger: number;
  tp2: number;
  leverage: number;
  dSlPct: number;
  dTp1Pct: number;
  dTp2Pct: number;
}

export interface SniperAuditInput {
  symbol: string;
  side: PositionSide;
  entryPrice: number;
  k1h: readonly Kline[];
  k15m: readonly Kline[];
  atr1hPct: number;
  vol24hM: number;
  equity: number;
  availableBalance: number;
  openHeatUsd: number;
  openNotionalUsd: number;
  openMarginUsd: number;
  cooldownActive: boolean;
  profile: MomentumSniperProfileSpec;
  spec: SniperSymbolSpec;
  /** 可选：AI 指挥官结合多周期 K 线亲自指定的结构止损位（经 tick 对齐与硬上下限校验）。 */
  overrideSl?: number | null;
  /** 可选：AI 指挥官建议的逐仓杠杆（硬钳制在档位上限、交易所上限与 LiqRatio 安全垫内）。 */
  overrideLeverage?: number | null;
  /** 可选：AI 指挥官微调的 TP1 R 倍数（钳制在 [1.10, 1.80]）。 */
  overrideTp1R?: number | null;
  /** 可选：AI 指挥官微调的 TP2 R 倍数（钳制在 [2.40, 4.50]）。 */
  overrideTp2R?: number | null;
  /** 可选：AI 结构止损最小距离下限（默认 1.50%，对齐 Playbook V2 §3.3 硬地板）。 */
  overrideMinSlPct?: number | null;
}

export interface SniperAuditResult {
  approved: boolean;
  fails: string[];
  riskMode: 'NORMAL_TURBO' | 'COOLDOWN_TURBO';
  symbol: string;
  side: PositionSide;
  entry: number;
  sl: number;
  bePlusSl: number;
  tp1: number;
  shelf2Trigger: number;
  tp2: number;
  leverage: number;
  qty: number;
  tp1Qty: number;
  tp2Qty: number;
  notionalUsd: number;
  initialMarginUsd: number;
  worstRiskUsd: number;
  worstRiskPct: number;
  combinedHeatUsd: number;
  combinedHeatPct: number;
  dSlPct: number;
  dTp1Pct: number;
  dTp2Pct: number;
  dLiqPct: number;
  estLiqPrice: number;
  liqToSlRatio: number;
  netRrTaker: number;
  netRrMaker: number;
  tp1RealizedR: number;
}

const TAKER_FEE = 0.0005;
const MAKER_FEE = 0.0002;
const SLIP_BUFFER = 0.0005;

export function roundToStep(
  val: number,
  step: number,
  mode: 'floor' | 'ceil' | 'round' = 'floor',
): number {
  if (!Number.isFinite(val) || !Number.isFinite(step) || !(step > 0)) return val;
  const sStr = step.toExponential().includes('e-')
    ? step.toFixed(12).replace(/0+$/, '')
    : String(step);
  const decimals = sStr.includes('.') ? sStr.split('.')[1]!.replace(/0+$/, '').length : 0;
  const ratio = val / step;
  const n =
    mode === 'ceil'
      ? Math.ceil(ratio - 1e-12)
      : mode === 'round'
        ? Math.round(ratio)
        : Math.floor(ratio + 1e-12);
  return Number((n * step).toFixed(Math.min(decimals, 10)));
}

export function conservativeMmrFor(symbol: string): number {
  return isMajorSymbol(symbol) ? 0.005 : 0.01;
}

export function isolatedLiqDistance(
  side: PositionSide,
  leverage: number,
  mmr: number,
): number {
  if (!(leverage > 0)) return 0;
  const raw = side === 'long' ? (1 / leverage - mmr) / (1 - mmr) : (1 / leverage - mmr) / (1 + mmr);
  return Math.max(0, raw);
}

/**
 * 结合最近 15m/1H 真实结构波段低点/高点与 1H ATR 自动构建防插针止损与 TP1/Shelf2/TP2 阶梯价位。
 */
export function computeSniperStructuralLevels(input: {
  symbol: string;
  side: PositionSide;
  entryPrice: number;
  k1h: readonly Kline[];
  k15m: readonly Kline[];
  atr1hPct: number;
  profile: MomentumSniperProfileSpec;
  spec: SniperSymbolSpec;
  overrideSl?: number | null;
  overrideLeverage?: number | null;
  overrideTp1R?: number | null;
  overrideTp2R?: number | null;
}): SniperStructuralLevels {
  const {
    symbol,
    side,
    entryPrice,
    k1h,
    k15m,
    atr1hPct,
    profile,
    spec,
    overrideSl,
    overrideLeverage,
    overrideTp1R,
    overrideTp2R,
  } = input;
  const isLong = side === 'long';
  const tick = spec.tickSize > 0 ? spec.tickSize : entryPrice * 1e-4;
  const pE = roundToStep(entryPrice, tick, 'round');

  // 1. 优先尊重 AI 指挥官结合多周期结构选出的止损位；否则由 15m/1H 结构拐点 + 1H ATR 自动构建
  const minSl = profile.minSlPct / 100;
  const maxSl = profile.maxSlPct / 100;
  let pSl: number;
  const hasOverrideSl =
    typeof overrideSl === 'number' &&
    Number.isFinite(overrideSl) &&
    overrideSl > 0 &&
    (isLong ? overrideSl < pE : overrideSl > pE);

  if (hasOverrideSl) {
    pSl = roundToStep(overrideSl!, tick, isLong ? 'floor' : 'ceil');
  } else {
    const recent15 = k15m.slice(-12);
    const recent1h = k1h.slice(-6);
    const swing15 = isLong
      ? Math.min(...recent15.map((k) => k.low))
      : Math.max(...recent15.map((k) => k.high));
    const swing1h = isLong
      ? Math.min(...recent1h.map((k) => k.low))
      : Math.max(...recent1h.map((k) => k.high));

    // 给结构低点/高点外加 0.25% 防扫损呼吸垫
    const pad = 0.0025;
    const structDist15 = Number.isFinite(swing15) && swing15 > 0
      ? Math.abs(pE - swing15) / pE + pad
      : 0;
    const structDist1h = Number.isFinite(swing1h) && swing1h > 0
      ? Math.abs(pE - swing1h) / pE + pad
      : 0;
    const atrFloorDist = Math.max(minSl, (atr1hPct / 100) * 1.05);

    let chosenDist = atrFloorDist;
    if (structDist15 >= minSl && structDist15 <= maxSl) {
      chosenDist = Math.max(structDist15, atrFloorDist * 0.88);
    } else if (structDist1h >= minSl && structDist1h <= maxSl) {
      chosenDist = Math.max(structDist1h, atrFloorDist * 0.88);
    }
    const dSl = Math.min(maxSl, Math.max(minSl, chosenDist));

    const rawSl = isLong ? pE * (1 - dSl) : pE * (1 + dSl);
    pSl = roundToStep(rawSl, tick, isLong ? 'floor' : 'ceil');
    if (Math.abs(pE - pSl) / pE < minSl) {
      pSl = roundToStep(isLong ? pE * (1 - minSl) : pE * (1 + minSl), tick, isLong ? 'floor' : 'ceil');
    }
  }
  const actualDSl = pE > 0 ? Math.abs(pE - pSl) / pE : 0;

  // 2. 按 ATR% 或 AI 建议选择逐仓杠杆，并逐档下调直至严格满足 LiqRatio >= minLiqToSlRatio & 交易所杠杆上限
  const defaultLev =
    atr1hPct <= 2.0
      ? profile.maxLeverage
      : atr1hPct <= 3.0
        ? Math.max(profile.minLeverage, profile.maxLeverage - 1)
        : profile.minLeverage;
  let lev =
    typeof overrideLeverage === 'number' && Number.isFinite(overrideLeverage) && overrideLeverage >= 1
      ? Math.min(profile.maxLeverage, Math.max(1, Math.floor(overrideLeverage)))
      : defaultLev;
  if (spec.maxLeverage && Number.isFinite(spec.maxLeverage) && spec.maxLeverage >= 1) {
    lev = Math.min(lev, Math.floor(spec.maxLeverage));
  }
  const mmr = conservativeMmrFor(symbol);
  while (lev > 1) {
    const dLiq = isolatedLiqDistance(side, lev, mmr);
    if (actualDSl > 0 && dLiq / actualDSl >= profile.minLiqToSlRatio) break;
    lev -= 1;
  }

  // 3. 按最坏单位风险（价差 + 0.10% 双边吃单费 + 0.05% 滑点）推算 TP1 (+1.28R) 与 TP2 (+3.18R)
  const tp1R =
    typeof overrideTp1R === 'number' && Number.isFinite(overrideTp1R)
      ? Math.min(1.8, Math.max(1.1, overrideTp1R))
      : profile.tp1R;
  const rawTp2R =
    typeof overrideTp2R === 'number' && Number.isFinite(overrideTp2R)
      ? Math.min(4.5, Math.max(2.4, overrideTp2R))
      : profile.tp2R;
  const tp2R = Math.max(rawTp2R, tp1R + 1.0);
  const riskPerUnit = Math.abs(pE - pSl) + TAKER_FEE * (pE + pSl) + SLIP_BUFFER * pE;
  const minTp1Abs = pE * (profile.minTp1Pct / 100);
  const tp1Move = Math.max(riskPerUnit * tp1R, minTp1Abs);
  const tp2Move = Math.max(riskPerUnit * tp2R, tp1Move * 1.9);

  const pTp1 = roundToStep(
    isLong ? pE + tp1Move : pE - tp1Move,
    tick,
    isLong ? 'ceil' : 'floor',
  );
  const pTp2 = roundToStep(
    isLong ? pE + tp2Move : pE - tp2Move,
    tick,
    isLong ? 'ceil' : 'floor',
  );
  const shelf2Trigger = roundToStep((pTp1 + pTp2) / 2, tick, 'round');
  const beBuf = profile.bePlusBufferPct / 100;
  const bePlusSl = roundToStep(
    isLong ? pE * (1 + beBuf) : pE * (1 - beBuf),
    tick,
    isLong ? 'ceil' : 'floor',
  );

  return {
    entry: pE,
    sl: pSl,
    bePlusSl,
    tp1: pTp1,
    shelf2Trigger,
    tp2: pTp2,
    leverage: Math.max(1, lev),
    dSlPct: Number((actualDSl * 100).toFixed(2)),
    dTp1Pct: Number(((Math.abs(pTp1 - pE) / pE) * 100).toFixed(2)),
    dTp2Pct: Number(((Math.abs(pTp2 - pE) / pE) * 100).toFixed(2)),
  };
}

/**
 * 确定性开仓风控与仓位审计（与 `solo_tools.mjs audit` 逐项对齐）。
 */
export function auditSniperTicket(input: SniperAuditInput): SniperAuditResult {
  const {
    symbol,
    side,
    entryPrice,
    k1h,
    k15m,
    atr1hPct,
    vol24hM,
    equity,
    availableBalance,
    openHeatUsd,
    openNotionalUsd,
    openMarginUsd,
    cooldownActive,
    profile,
    spec,
    overrideSl,
    overrideLeverage,
    overrideTp1R,
    overrideTp2R,
    overrideMinSlPct,
  } = input;

  const riskMode: 'NORMAL_TURBO' | 'COOLDOWN_TURBO' = cooldownActive
    ? 'COOLDOWN_TURBO'
    : 'NORMAL_TURBO';

  const overrideSlWrongSide =
    typeof overrideSl === 'number' &&
    Number.isFinite(overrideSl) &&
    overrideSl > 0 &&
    (side === 'long' ? overrideSl >= entryPrice : overrideSl <= entryPrice);

  const levels = computeSniperStructuralLevels({
    symbol,
    side,
    entryPrice,
    k1h,
    k15m,
    atr1hPct,
    profile,
    spec,
    overrideSl: overrideSlWrongSide ? null : overrideSl,
    overrideLeverage,
    overrideTp1R,
    overrideTp2R,
  });

  const { entry: pE, sl: pSL, bePlusSl, tp1: pTP1, shelf2Trigger, tp2: pTP2, leverage: lev } =
    levels;

  const targetRiskPct = (cooldownActive ? profile.cooldownRiskPct : profile.targetRiskPct) / 100;
  const maxRiskPct = (cooldownActive ? profile.cooldownMaxRiskPct : profile.maxRiskPct) / 100;
  const maxHeatPct = (cooldownActive ? profile.cooldownHeatPct : profile.maxHeatPct) / 100;
  const maxPosNotionalMult = cooldownActive
    ? profile.cooldownPositionNotionalMult
    : profile.maxPositionNotionalMult;
  const maxPortNotionalMult = cooldownActive
    ? profile.cooldownPortfolioNotionalMult
    : profile.maxPortfolioNotionalMult;
  const maxMarginRatio = profile.maxMarginUsagePct / 100;
  const minRr = cooldownActive ? profile.cooldownMinNetRr : profile.minNetRr;

  const dSL = Math.abs(pE - pSL) / pE;
  const dTP1 = Math.abs(pTP1 - pE) / pE;
  const dTP2 = Math.abs(pTP2 - pE) / pE;

  const riskPerUnit = Math.abs(pE - pSL) + TAKER_FEE * (pE + pSL) + SLIP_BUFFER * pE;
  const remainingHeatUsd = Math.max(0, equity * maxHeatPct - openHeatUsd);
  const riskBudgetUsd = Math.min(equity * targetRiskPct, remainingHeatUsd);

  const maxNotionalByPos = equity * maxPosNotionalMult;
  const maxNotionalByPort = Math.max(0, equity * maxPortNotionalMult - openNotionalUsd);
  const maxNotionalByMargin = Math.max(0, (equity * maxMarginRatio - openMarginUsd) * lev);
  const maxNotionalByAvail = Math.max(0, availableBalance * 0.94 * lev);
  const notionalCap = Math.min(
    maxNotionalByPos,
    maxNotionalByPort,
    maxNotionalByMargin,
    maxNotionalByAvail,
  );

  const qByRisk = riskPerUnit > 0 ? riskBudgetUsd / riskPerUnit : 0;
  const qByNotional = pE > 0 ? notionalCap / pE : 0;
  const step = spec.stepSize > 0 ? spec.stepSize : 0.001;
  const Q = Math.max(0, roundToStep(Math.min(qByRisk, qByNotional), step, 'floor'));

  // 计算 45% TP1 / 55% TP2 拆分（对极小本金账户优雅降级，确保绝不因拆分低于 $5 minNotional 卡死）
  const minNotional = Math.max(5, spec.minNotional || 5);
  let qTP1 = roundToStep(Q * profile.tp1Weight, step, 'floor');
  let qTP2 = roundToStep(Q - qTP1, step, 'round');

  if (Q > 0 && qTP1 * pTP1 < minNotional) {
    const minTp1StepQty = roundToStep(minNotional / pTP1, step, 'ceil');
    const remAfterMin = roundToStep(Q - minTp1StepQty, step, 'floor');
    if (
      minTp1StepQty > 0 &&
      minTp1StepQty / Q <= 0.65 &&
      remAfterMin >= spec.minQty &&
      remAfterMin * pTP2 >= minNotional
    ) {
      qTP1 = minTp1StepQty;
      qTP2 = remAfterMin;
    } else {
      // 极小仓位无法拆成两张合法最小名义单：全仓奔跑 TP2，到达 TP1 价位直接转 BE+
      qTP1 = 0;
      qTP2 = Q;
    }
  } else if (Q > 0 && qTP2 * pTP2 < minNotional) {
    qTP1 = 0;
    qTP2 = Q;
  }

  const notionalUsd = Q * pE;
  const initialMarginUsd = notionalUsd / lev;
  const worstRiskUsd = Q * riskPerUnit;
  const worstRiskPct = equity > 0 ? (worstRiskUsd / equity) * 100 : 100;
  const combinedHeatUsd = openHeatUsd + worstRiskUsd;
  const combinedHeatPct = equity > 0 ? (combinedHeatUsd / equity) * 100 : 100;

  const wGross = qTP1 * Math.abs(pTP1 - pE) + qTP2 * Math.abs(pTP2 - pE);
  const fTaker = TAKER_FEE * (Q * pE + qTP1 * pTP1 + qTP2 * pTP2);
  const fMaker = MAKER_FEE * (Q * pE + qTP1 * pTP1) + TAKER_FEE * (qTP2 * pTP2);
  const wNetTaker = wGross - fTaker;
  const wNetMaker = wGross - fMaker;
  const netRrTaker = worstRiskUsd > 0 ? wNetTaker / worstRiskUsd : 0;
  const netRrMaker = worstRiskUsd > 0 ? wNetMaker / worstRiskUsd : 0;
  const tp1NetMaker = qTP1 > 0 ? qTP1 * Math.abs(pTP1 - pE) - MAKER_FEE * qTP1 * (pE + pTP1) : 0;
  const tp1RealizedR = worstRiskUsd > 0 ? tp1NetMaker / worstRiskUsd : 0;

  const mmr = conservativeMmrFor(symbol);
  const dLiq = isolatedLiqDistance(side, lev, mmr);
  const estLiqPrice = side === 'long' ? pE * (1 - dLiq) : pE * (1 + dLiq);
  const liqToSlRatio = dSL > 0 ? dLiq / dSL : 0;

  const effectiveMinSlPct =
    typeof overrideMinSlPct === 'number' && Number.isFinite(overrideMinSlPct) && overrideMinSlPct > 0
      ? Math.min(profile.minSlPct, Math.max(1.5, overrideMinSlPct))
      : profile.minSlPct;
  const maxAllowedSlPct =
    typeof overrideSl === 'number' && Number.isFinite(overrideSl) && overrideSl > 0
      ? Math.max(profile.maxSlPct, 4.5)
      : profile.maxSlPct;

  const fails: string[] = [];
  if (overrideSlWrongSide) {
    fails.push(`AI 指定的止损价 ${overrideSl} 位于开仓价 ${entryPrice} 的错误一侧`);
  }
  if (!(equity > 0)) fails.push('账户权益无效');
  if (vol24hM < profile.minVol24hM) fails.push(`24h成交额 $${vol24hM.toFixed(1)}M < $${profile.minVol24hM}M`);
  if (Q < spec.minQty || !(Q > 0)) fails.push(`计算仓位 ${Q} 低于最小交易量 ${spec.minQty}`);
  if (notionalUsd < minNotional) fails.push(`名义价值 $${notionalUsd.toFixed(2)} < 最小名义 $${minNotional}`);
  if (worstRiskUsd > equity * maxRiskPct + 1e-6) {
    fails.push(`单笔最坏风险 ${worstRiskPct.toFixed(2)}% > 上限 ${(maxRiskPct * 100).toFixed(1)}%`);
  }
  if (combinedHeatUsd > equity * maxHeatPct + 1e-6) {
    fails.push(`组合热力 ${combinedHeatPct.toFixed(2)}% > 上限 ${(maxHeatPct * 100).toFixed(1)}%`);
  }
  if (remainingHeatUsd < equity * 0.01 - 1e-6) {
    fails.push(
      `剩余可用组合热力不足（已占 ${((openHeatUsd / Math.max(1, equity)) * 100).toFixed(2)}% / 上限 ${(maxHeatPct * 100).toFixed(1)}%）`,
    );
  }
  if (dSL < effectiveMinSlPct / 100 - 1e-6) {
    fails.push(`止损距 ${(dSL * 100).toFixed(2)}% < 防插针地板 ${effectiveMinSlPct.toFixed(2)}%`);
  }
  if (dSL > maxAllowedSlPct / 100 + 1e-6) {
    fails.push(`止损距 ${(dSL * 100).toFixed(2)}% > 最大允许宽度 ${maxAllowedSlPct.toFixed(2)}%`);
  }
  if (dTP1 < profile.minTp1Pct / 100 - 1e-6) {
    fails.push(`TP1 距 ${(dTP1 * 100).toFixed(2)}% < ${profile.minTp1Pct.toFixed(2)}%`);
  }
  if (liqToSlRatio < profile.minLiqToSlRatio - 1e-6) {
    fails.push(`强平安全倍 ${liqToSlRatio.toFixed(2)}x < ${profile.minLiqToSlRatio}x`);
  }
  if (netRrTaker < minRr - 1e-6) {
    fails.push(`综合净盈亏比 ${netRrTaker.toFixed(2)}:1 < ${minRr.toFixed(1)}:1`);
  }
  if (initialMarginUsd > availableBalance * 0.95 + 1e-6) {
    fails.push(`所需保证金 $${initialMarginUsd.toFixed(2)} 超出可用余额 95% ($${availableBalance.toFixed(2)})`);
  }

  return {
    approved: fails.length === 0,
    fails,
    riskMode,
    symbol,
    side,
    entry: pE,
    sl: pSL,
    bePlusSl,
    tp1: pTP1,
    shelf2Trigger,
    tp2: pTP2,
    leverage: lev,
    qty: Q,
    tp1Qty: qTP1,
    tp2Qty: qTP2,
    notionalUsd: Number(notionalUsd.toFixed(2)),
    initialMarginUsd: Number(initialMarginUsd.toFixed(2)),
    worstRiskUsd: Number(worstRiskUsd.toFixed(4)),
    worstRiskPct: Number(worstRiskPct.toFixed(2)),
    combinedHeatUsd: Number(combinedHeatUsd.toFixed(4)),
    combinedHeatPct: Number(combinedHeatPct.toFixed(2)),
    dSlPct: Number((dSL * 100).toFixed(2)),
    dTp1Pct: Number((dTP1 * 100).toFixed(2)),
    dTp2Pct: Number((dTP2 * 100).toFixed(2)),
    dLiqPct: Number((dLiq * 100).toFixed(2)),
    estLiqPrice: roundToStep(estLiqPrice, spec.tickSize || 1e-4, 'round'),
    liqToSlRatio: Number(liqToSlRatio.toFixed(2)),
    netRrTaker: Number(netRrTaker.toFixed(2)),
    netRrMaker: Number(netRrMaker.toFixed(2)),
    tp1RealizedR: Number(tp1RealizedR.toFixed(2)),
  };
}
