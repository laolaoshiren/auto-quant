/**
 * AutoQuant V4.5 组合风险引擎：事前协方差目标控波 + 平滑回撤制动 + 观察态市场姿态遥测
 * （`packages/server/src/v4/portfolioRisk.ts`）
 *
 * 实证设计原则（#244 §5.5）：
 *   1. **Day-1 即生效的事前组合年化波动率估计（零净值曲线预热期）**：
 *      - 利用当前三引擎合成原始权重 `rawWeights` 与各币近 20 日（120 根 4h）及近 5 日（30 根 4h）
 *        历史已收盘 K 线右端对齐构造合成组合 4h 对数收益序列 `r_p(k) = sum_s w(s) * ln(c_s[k]/c_s[k-1])`；
 *      - 天然内含跨币种真实相关性与多空对冲抵消效应，`exAnteAnnVol = max(sigma_120, 0.85 * sigma_30, 0.10)`
 *        （不足 18 根有效样本安全回退 `0.25`）；
 *      - `volTargetScale = clamp(profile.targetPortAnnVol / exAnteAnnVol, profile.minVolScale, profile.maxVolScale)`；
 *   2. **高阈值连续平滑回撤制动（绝不离散切档卖在谷底）**：
 *      - 维护单调递增高水位 `highWaterEquityUsd = max(prevHighWaterUsd, equityUsd)`；
 *      - `ddPct <= ddBrakeStartPct` → `1.0`；超过后线性平滑减速至 `ddBrakeFloor`；
 *      - 最终生效风险缩放：`effectiveRiskScale = volTargetScale * ddBrakeScale`；
 *   3. **纯观察态市场姿态遥测**：仅用于 UI/Telegram 可解释展示，绝不篡改已验证的三引擎数学权重。
 */

import {
  normalizeSymbol,
  type Kline,
  type V4DrawdownBrakeState,
  type V4RegimeId,
} from '@aq/shared';

const BARS_PER_YEAR_4H = 6 * 365;
const MIN_EX_ANTE_VALID_BARS = 18;
const DEFAULT_FALLBACK_ANN_VOL = 0.25;
const MIN_EX_ANTE_ANN_VOL = 0.10;

export interface ExAntePortfolioVolResult {
  /** 最终事前组合年化波动率估计（小数，如 0.35 表示 35%）。 */
  exAnteAnnVol: number;
  /** 近 20 日（120 根 4h）合成组合年化波动率；样本不足为 `null`。 */
  sigma20d: number | null;
  /** 近 5 日（30 根 4h）合成组合年化波动率；样本不足为 `null`。 */
  sigma5d: number | null;
  /** 20 日窗口内有效对齐的 4h 收益棒数。 */
  validBars20d: number;
  /** 组合对 BTCUSDT 的加权净 Beta（最近 120 根 4h；缺 BTC K 线或样本不足为 `null`）。 */
  netBetaToBtc: number | null;
}

export interface PortfolioRiskProfileInput {
  targetPortAnnVol: number;
  minVolScale: number;
  maxVolScale: number;
  ddBrakeStartPct: number;
  ddBrakeEndPct: number;
  ddBrakeFloor: number;
  maxTotalDrawdownPercent?: number;
}

export interface PortfolioRiskScalingInput {
  rawWeights: ReadonlyMap<string, number>;
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>;
  profile: PortfolioRiskProfileInput;
  equityUsd: number;
  prevHighWaterUsd: number;
  meanAbsTrendSignal: number;
  /** 熔断器是否已阻断新开仓（用于标注 `circuit_breaker` 制动状态）。 */
  circuitBreakerBlocked?: boolean;
}

export interface PortfolioRiskScalingResult {
  exAnteAnnVol: number;
  /** 事前组合年化波动率百分比（如 35.4 表示 35.4%）。 */
  realizedVolPct: number;
  /** 当前档位目标年化波动率百分比（如 40.0 表示 40.0%）。 */
  targetVolPct: number;
  volTargetScale: number;
  highWaterEquityUsd: number;
  /** 当前相对高水位的回撤百分比（%，非负）。 */
  currentDrawdownPct: number;
  ddBrakeScale: number;
  /** 最终风险缩放倍数：`volTargetScale * ddBrakeScale`。 */
  effectiveRiskScale: number;
  netBetaToBtc: number | null;
  regime: V4RegimeId;
  regimeLabel: string;
  postureSummary: string;
  drawdownBrakeState: V4DrawdownBrakeState;
  drawdownBrakeLabel: string;
  meanAbsTrendSignal: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function stdOf(values: readonly number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  let sum = 0;
  let sum2 = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i]!;
    sum += v;
    sum2 += v * v;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sum2 / n - mean * mean));
}

function normalizeKlineMap(
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>,
): Map<string, readonly Kline[]> {
  const out = new Map<string, readonly Kline[]>();
  for (const [rawKey, bars] of klines4hBySym.entries()) {
    const sym = normalizeSymbol(rawKey);
    if (sym && bars && bars.length > 0) out.set(sym, bars);
  }
  return out;
}

function computeSyntheticWindowSigma(
  activeWeights: ReadonlyArray<{ symbol: string; weight: number; bars: readonly Kline[] }>,
  windowBars: number,
): { sigma: number | null; validBars: number } {
  const returns: number[] = [];
  for (let offset = 0; offset < windowBars; offset += 1) {
    let rp = 0;
    let validTerms = 0;
    for (let i = 0; i < activeWeights.length; i += 1) {
      const item = activeWeights[i]!;
      const idx1 = item.bars.length - 1 - offset;
      const idx0 = idx1 - 1;
      if (idx0 < 0) continue;
      const c1 = item.bars[idx1]!.close;
      const c0 = item.bars[idx0]!.close;
      if (Number.isFinite(c1) && Number.isFinite(c0) && c1 > 0 && c0 > 0) {
        rp += item.weight * Math.log(c1 / c0);
        validTerms += 1;
      }
    }
    if (validTerms > 0 && Number.isFinite(rp)) {
      returns.push(rp);
    }
  }
  if (returns.length < MIN_EX_ANTE_VALID_BARS) {
    return { sigma: null, validBars: returns.length };
  }
  return {
    sigma: stdOf(returns) * Math.sqrt(BARS_PER_YEAR_4H),
    validBars: returns.length,
  };
}

function computeNetBetaToBtc(
  activeWeights: ReadonlyArray<{ symbol: string; weight: number; bars: readonly Kline[] }>,
  btcBars: readonly Kline[] | undefined,
): number | null {
  if (!btcBars || btcBars.length < MIN_EX_ANTE_VALID_BARS + 1 || activeWeights.length === 0) {
    return null;
  }

  let totalBeta = 0;
  let computedAny = false;

  for (const item of activeWeights) {
    if (item.symbol === 'BTCUSDT') {
      totalBeta += item.weight;
      computedAny = true;
      continue;
    }
    const maxOffsets = Math.min(120, item.bars.length - 1, btcBars.length - 1);
    if (maxOffsets < MIN_EX_ANTE_VALID_BARS) continue;

    const rs: number[] = [];
    const rb: number[] = [];
    for (let offset = 0; offset < maxOffsets; offset += 1) {
      const s1 = item.bars[item.bars.length - 1 - offset]!.close;
      const s0 = item.bars[item.bars.length - 2 - offset]!.close;
      const b1 = btcBars[btcBars.length - 1 - offset]!.close;
      const b0 = btcBars[btcBars.length - 2 - offset]!.close;
      if (
        Number.isFinite(s1) &&
        Number.isFinite(s0) &&
        s1 > 0 &&
        s0 > 0 &&
        Number.isFinite(b1) &&
        Number.isFinite(b0) &&
        b1 > 0 &&
        b0 > 0
      ) {
        rs.push(Math.log(s1 / s0));
        rb.push(Math.log(b1 / b0));
      }
    }
    if (rs.length < MIN_EX_ANTE_VALID_BARS) continue;

    const m = rs.length;
    const meanS = rs.reduce((a, v) => a + v, 0) / m;
    const meanB = rb.reduce((a, v) => a + v, 0) / m;
    let cov = 0;
    let varB = 0;
    for (let i = 0; i < m; i += 1) {
      const ds = rs[i]! - meanS;
      const db = rb[i]! - meanB;
      cov += ds * db;
      varB += db * db;
    }
    if (varB > 1e-12) {
      totalBeta += item.weight * (cov / varB);
      computedAny = true;
    }
  }

  return computedAny && Number.isFinite(totalBeta) ? round3(totalBeta) : null;
}

/**
 * 计算事前协方差组合年化波动率与对 BTC 净 Beta（纯函数，零前视，复杂度 O(120 × M)）。
 */
export function computeExAntePortfolioVol(
  rawWeights: ReadonlyMap<string, number>,
  klines4hBySym: ReadonlyMap<string, readonly Kline[]>,
): ExAntePortfolioVolResult {
  const klineMap = normalizeKlineMap(klines4hBySym);
  const active: Array<{ symbol: string; weight: number; bars: readonly Kline[] }> = [];

  for (const [rawSym, w] of rawWeights.entries()) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-8) continue;
    const sym = normalizeSymbol(rawSym);
    if (!sym) continue;
    const bars = klineMap.get(sym);
    if (!bars || bars.length < 2) continue;
    active.push({ symbol: sym, weight: w, bars });
  }

  if (active.length === 0) {
    return {
      exAnteAnnVol: DEFAULT_FALLBACK_ANN_VOL,
      sigma20d: null,
      sigma5d: null,
      validBars20d: 0,
      netBetaToBtc: null,
    };
  }

  const w20 = computeSyntheticWindowSigma(active, 120);
  const w5 = computeSyntheticWindowSigma(active, 30);

  let exAnteAnnVol: number;
  if (w20.sigma === null && w5.sigma === null) {
    exAnteAnnVol = DEFAULT_FALLBACK_ANN_VOL;
  } else {
    exAnteAnnVol = Math.max(w20.sigma ?? 0, 0.85 * (w5.sigma ?? 0), MIN_EX_ANTE_ANN_VOL);
  }

  const netBetaToBtc = computeNetBetaToBtc(active, klineMap.get('BTCUSDT'));

  return {
    exAnteAnnVol,
    sigma20d: w20.sigma,
    sigma5d: w5.sigma,
    validBars20d: w20.validBars,
    netBetaToBtc,
  };
}

/**
 * 计算 V4.5 组合事前控波缩放、平滑回撤制动系数与观察态市场姿态遥测（纯函数）。
 */
export function computePortfolioRiskScaling(
  input: PortfolioRiskScalingInput,
): PortfolioRiskScalingResult {
  const { rawWeights, klines4hBySym, profile } = input;
  const volInfo = computeExAntePortfolioVol(rawWeights, klines4hBySym);
  const exAnteAnnVol = volInfo.exAnteAnnVol;

  const targetAnnVol =
    Number.isFinite(profile.targetPortAnnVol) && profile.targetPortAnnVol > 0
      ? profile.targetPortAnnVol
      : 0.32;
  const minVolScale = Number.isFinite(profile.minVolScale) ? profile.minVolScale : 0.50;
  const maxVolScale = Number.isFinite(profile.maxVolScale) ? profile.maxVolScale : 1.55;
  const volTargetScale = clamp(targetAnnVol / exAnteAnnVol, minVolScale, maxVolScale);

  const safeEq = Number.isFinite(input.equityUsd) && input.equityUsd > 0 ? input.equityUsd : 0;
  const safePrevHw =
    Number.isFinite(input.prevHighWaterUsd) && input.prevHighWaterUsd > 0
      ? input.prevHighWaterUsd
      : 0;
  const highWaterEquityUsd = Math.max(safePrevHw, safeEq);
  const currentDrawdownPct =
    highWaterEquityUsd > 0 && safeEq > 0
      ? Math.max(0, ((highWaterEquityUsd - safeEq) / highWaterEquityUsd) * 100)
      : 0;

  const startPct = Number.isFinite(profile.ddBrakeStartPct) ? profile.ddBrakeStartPct : 12;
  const endPct = Number.isFinite(profile.ddBrakeEndPct) ? profile.ddBrakeEndPct : 26;
  const floorScale = clamp(
    Number.isFinite(profile.ddBrakeFloor) ? profile.ddBrakeFloor : 0.55,
    0.1,
    1.0,
  );

  let ddBrakeScale = 1.0;
  if (currentDrawdownPct > startPct) {
    const span = Math.max(1, endPct - startPct);
    const frac = Math.min(1, (currentDrawdownPct - startPct) / span);
    ddBrakeScale = 1 - frac * (1 - floorScale);
  }

  const effectiveRiskScale = volTargetScale * ddBrakeScale;

  const cbHit =
    Boolean(input.circuitBreakerBlocked) ||
    (profile.maxTotalDrawdownPercent !== undefined &&
      profile.maxTotalDrawdownPercent > 0 &&
      currentDrawdownPct >= profile.maxTotalDrawdownPercent);

  let drawdownBrakeState: V4DrawdownBrakeState;
  let drawdownBrakeLabel: string;
  if (cbHit) {
    drawdownBrakeState = 'circuit_breaker';
    drawdownBrakeLabel = '熔断禁开';
  } else if (currentDrawdownPct <= startPct || ddBrakeScale >= 0.9999) {
    drawdownBrakeState = 'normal';
    drawdownBrakeLabel = '正常 100%';
  } else if (ddBrakeScale <= floorScale + (1 - floorScale) * 0.45) {
    drawdownBrakeState = 'defensive';
    drawdownBrakeLabel = `深度减速 ${Math.round(ddBrakeScale * 100)}%`;
  } else {
    drawdownBrakeState = 'caution';
    drawdownBrakeLabel = `平滑减速 ${Math.round(ddBrakeScale * 100)}%`;
  }

  const meanAbsTrendSignal =
    Number.isFinite(input.meanAbsTrendSignal) && input.meanAbsTrendSignal >= 0
      ? input.meanAbsTrendSignal
      : 0;

  let regime: V4RegimeId;
  let regimeLabel: string;
  let postureSummary: string;

  if (ddBrakeScale < 0.92 || exAnteAnnVol > targetAnnVol * 1.25) {
    regime = 'defensive';
    regimeLabel = '高波防御';
    postureSummary =
      ddBrakeScale < 0.92
        ? `当前回撤 ${currentDrawdownPct.toFixed(1)}% 触发平滑制动（风险缩放 ${Math.round(ddBrakeScale * 100)}%），自动收紧组合敞口`
        : `组合事前年化波动 ${(exAnteAnnVol * 100).toFixed(0)}% 高于目标 ${(targetAnnVol * 100).toFixed(0)}%，自动降杠控波防守`;
  } else if (meanAbsTrendSignal >= 0.55) {
    regime = 'trending';
    regimeLabel = '强趋势驱动';
    postureSummary = '主流趋势方向一致且组合波动温和，三引擎顺势放大复利敞口';
  } else if (meanAbsTrendSignal < 0.40) {
    regime = 'range_carry';
    regimeLabel = '震荡套利收息';
    postureSummary = '行情偏震荡，组合自动侧重资金费套利收息与 5d 跨截面动量轮动';
  } else {
    regime = 'balanced_growth';
    regimeLabel = '均衡复合增长';
    postureSummary = '宏观趋势、资金费套利与跨截面动量三引擎均衡协同，按目标波动稳步复利';
  }

  return {
    exAnteAnnVol,
    realizedVolPct: round1(exAnteAnnVol * 100),
    targetVolPct: round1(targetAnnVol * 100),
    volTargetScale,
    highWaterEquityUsd,
    currentDrawdownPct: round1(currentDrawdownPct),
    ddBrakeScale,
    effectiveRiskScale,
    netBetaToBtc: volInfo.netBetaToBtc,
    regime,
    regimeLabel,
    postureSummary,
    drawdownBrakeState,
    drawdownBrakeLabel,
    meanAbsTrendSignal,
  };
}
