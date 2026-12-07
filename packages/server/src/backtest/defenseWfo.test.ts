/**
 * Phase 4 离线 WFO 防御开关单元测试（`packages/server/src/backtest/defenseWfo.test.ts`）
 *
 * 覆盖：
 *   1. `computeTrailingReturnCorrelation` 数学精度、常数/等比零方差保护、48-bar 滑窗、缺口对齐与严格零前视；
 *   2. 零基线漂移（省略 / 显式 `undefined` / `1.0` 与现行 ADR-0006 基线逐比特一致）；
 *   3. `rangeChopRiskScale` 仅在 BTC 4h `range_chop` 且 `ER < 0.25` 时缩放单笔风险（高 ER 震荡与趋势市不触发）；
 *   4. `rangeChopMaxPositions` 仅在低 ER `range_chop` 时封顶并发槽位（趋势市不误伤）；
 *   5. `sameSideCorrelationScale` + `sameSideCorrelationThreshold`（高相关同向折半、低相关不缩、反向对冲不缩、零前视）；
 *   6. 组合开关乘性叠加、净值闭环与 `wfoService` 内部 `defense` 参数向后兼容接线。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Kline } from '@aq/shared';

import {
  DEFAULT_SAME_SIDE_CORR_THRESHOLD,
  FIFTEEN_MIN_MS,
  RANGE_CHOP_LOW_ER_THRESHOLD,
  SAME_SIDE_CORR_WINDOW_BARS,
  classifyBtc4hMacroRegime,
  computeTrailingReturnCorrelation,
  runManagedReplay,
  runWalkForwardReplay,
  type ReplayDataset,
  type ReplayProfileConfig,
  type ReplayTrade,
} from './managedReplay.js';
import {
  WfoBacktestService,
  buildBaselineWfoParams,
  buildProductionQuantReplayProfile,
} from './wfoService.js';

const FOUR_HOUR_MS = 4 * 3_600_000;
const BASE_OPEN_MS = Date.UTC(2026, 8, 1, 0, 0, 0);

function makeKline(params: {
  openTime: number;
  barMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  quoteVolume: number;
  takerBuyRatio: number;
}): Kline {
  const mid = (params.open + params.close) / 2;
  const volume = mid > 0 ? params.quoteVolume / mid : 0;
  return {
    openTime: params.openTime,
    closeTime: params.openTime + params.barMs - 1,
    open: params.open,
    high: params.high,
    low: params.low,
    close: params.close,
    volume,
    quoteVolume: params.quoteVolume,
    trades: 200,
    takerBuyBase: volume * params.takerBuyRatio,
    takerBuyQuote: params.quoteVolume * params.takerBuyRatio,
  };
}

function makeSeriesFromReturns(
  returns: readonly number[],
  startPrice = 100,
  startMs = BASE_OPEN_MS,
  barMs = FIFTEEN_MIN_MS,
): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  out.push(
    makeKline({
      openTime: startMs,
      barMs,
      open: price,
      high: price * 1.002,
      low: price * 0.998,
      close: price,
      quoteVolume: 1_000_000,
      takerBuyRatio: 0.5,
    }),
  );
  for (let i = 0; i < returns.length; i += 1) {
    const open = price;
    const close = Math.max(1e-4, open * (1 + returns[i]!));
    out.push(
      makeKline({
        openTime: startMs + (i + 1) * barMs,
        barMs,
        open,
        high: Math.max(open, close) * 1.002,
        low: Math.min(open, close) * 0.998,
        close,
        quoteVolume: 1_000_000,
        takerBuyRatio: close >= open ? 0.55 : 0.45,
      }),
    );
    price = close;
  }
  return out;
}

/** 构造平稳 15m 基准 BTC 序列（搭配显式 4h 序列精确控制宏观 Regime 与 ER）。 */
function buildFlatBtc15m(count: number, startPrice = 60_000): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i += 1) {
    const ret = (i % 2 === 0 ? 1 : -1) * 0.0005;
    const open = price;
    const close = open * (1 + ret);
    out.push(
      makeKline({
        openTime: BASE_OPEN_MS + i * FIFTEEN_MIN_MS,
        barMs: FIFTEEN_MIN_MS,
        open,
        high: Math.max(open, close) * 1.001,
        low: Math.min(open, close) * 0.999,
        close,
        quoteVolume: 20_000_000,
        takerBuyRatio: 0.5,
      }),
    );
    price = close;
  }
  return out;
}

/** 构造 BTC 4h 低效率震荡序列（保证全段 `regime === 'range_chop'` 且 `efficiencyRatio < 0.25`）。 */
function buildLowErChopBtc4h(startMs: number, count: number, basePrice = 60_000): Kline[] {
  const out: Kline[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i += 1) {
    const target = i % 2 === 0 ? basePrice * 1.006 : basePrice * 0.994;
    const open = price;
    const close = target;
    out.push(
      makeKline({
        openTime: startMs + i * FOUR_HOUR_MS,
        barMs: FOUR_HOUR_MS,
        open,
        high: Math.max(open, close) * 1.002,
        low: Math.min(open, close) * 0.998,
        close,
        quoteVolume: 100_000_000,
        takerBuyRatio: 0.5,
      }),
    );
    price = close;
  }
  return out;
}

/**
 * 构造 BTC 4h 高效率震荡序列：前期缓慢下跌使 `ema20 < ema50`，随后平滑温和反弹至
 * `ema20 < close` 且 `close > ema50`（未满足 `isBull` 也未满足 `isBear`），
 * 使得末段稳定落在 `regime === 'range_chop'` 且 `efficiencyRatio >= 0.40`（远高于 `0.25`）。
 */
function buildHighErChopBtc4h(startMs: number, totalCount: number, basePrice = 60_000): Kline[] {
  const out: Kline[] = [];
  let price = basePrice;
  for (let i = 0; i < totalCount; i += 1) {
    const open = price;
    let close: number;
    if (i < 55) {
      close = open * 0.9985;
    } else if (i < 63) {
      close = open * 1.0055;
    } else {
      // 在 EMA50 上方小步单调上推保持高 ER，同时 ema20 仍低于 ema50（既非 bull_trend 也非 bear_trend）
      close = open * 1.0004;
    }
    out.push(
      makeKline({
        openTime: startMs + i * FOUR_HOUR_MS,
        barMs: FOUR_HOUR_MS,
        open,
        high: Math.max(open, close) * 1.001,
        low: Math.min(open, close) * 0.999,
        close,
        quoteVolume: 100_000_000,
        takerBuyRatio: 0.52,
      }),
    );
    price = close;
  }
  return out;
}

/** 构造 BTC 4h 强多头趋势序列（`regime === 'bull_trend'`）。 */
function buildBullBtc4h(startMs: number, count: number, basePrice = 50_000): Kline[] {
  const out: Kline[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i += 1) {
    const open = price;
    const close = open * 1.006;
    out.push(
      makeKline({
        openTime: startMs + i * FOUR_HOUR_MS,
        barMs: FOUR_HOUR_MS,
        open,
        high: close * 1.002,
        low: open * 0.998,
        close,
        quoteVolume: 120_000_000,
        takerBuyRatio: 0.62,
      }),
    );
    price = close;
  }
  return out;
}

/** 构造稳定触发 AI500 strong（≥75）多头信号的 15m 阶梯趋势序列，支持相位偏移与微扰控制相关性。 */
function buildBullAlt15m(
  count: number,
  startPrice = 100,
  options: { phaseOffset?: number; noiseSeed?: number; noiseAmp?: number; pattern?: readonly number[] } = {},
): Kline[] {
  const basePattern = options.pattern ?? [
    0.002, -0.0005, 0.0018, -0.0008, 0.0015, -0.0006, 0.001, -0.0004, 0.0095, 0.0025, 0.0015, -0.0012,
  ];
  const phaseOffset = options.phaseOffset ?? 0;
  const noiseAmp = options.noiseAmp ?? 0;
  const seed = options.noiseSeed ?? 1;
  const out: Kline[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i += 1) {
    const phase = (i + phaseOffset) % basePattern.length;
    const isBreakout = phase === 8;
    const noise = noiseAmp > 0 ? Math.sin(i * 1.9 + seed * 7.3) * Math.cos(i * 0.71 + seed) * noiseAmp : 0;
    const drift = basePattern[phase]! + noise;
    const open = price;
    const close = Math.max(1e-3, open * (1 + drift));
    const wickUp = isBreakout ? 0.0012 : 0.0045;
    const wickDown = isBreakout ? 0.001 : 0.0045;
    out.push(
      makeKline({
        openTime: BASE_OPEN_MS + i * FIFTEEN_MIN_MS,
        barMs: FIFTEEN_MIN_MS,
        open,
        high: Math.max(open, close) * (1 + wickUp),
        low: Math.min(open, close) * (1 - wickDown),
        close,
        quoteVolume: isBreakout ? 3_500_000 : 1_000_000,
        takerBuyRatio: isBreakout ? 0.72 : phase >= 6 ? 0.62 : 0.56,
      }),
    );
    price = close;
  }
  return out;
}

/** 构造稳定触发 AI500 strong（≥75）空头信号的 15m 阶梯下跌序列。 */
function buildBearAlt15m(count: number, startPrice = 200): Kline[] {
  const pattern = [
    -0.002, 0.0005, -0.0018, 0.0008, -0.0015, 0.0006, -0.001, 0.0004, -0.0095, -0.0025, -0.0015, 0.0012,
  ];
  const out: Kline[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i += 1) {
    const phase = i % pattern.length;
    const isBreakdown = phase === 8;
    const open = price;
    const close = Math.max(1, open * (1 + pattern[phase]!));
    out.push(
      makeKline({
        openTime: BASE_OPEN_MS + i * FIFTEEN_MIN_MS,
        barMs: FIFTEEN_MIN_MS,
        open,
        high: Math.max(open, close) * (1 + (isBreakdown ? 0.001 : 0.0045)),
        low: Math.min(open, close) * (1 - (isBreakdown ? 0.0012 : 0.0045)),
        close,
        quoteVolume: isBreakdown ? 3_500_000 : 1_000_000,
        takerBuyRatio: isBreakdown ? 0.28 : phase >= 6 ? 0.38 : 0.44,
      }),
    );
    price = close;
  }
  return out;
}

function makeProfile(overrides: Partial<ReplayProfileConfig> = {}): ReplayProfileConfig {
  return {
    id: 'defense_test',
    name: '防御测试配置',
    baseProfile: 'aggressive',
    maxPositions: 2,
    riskPerTradePercent: 3.5,
    maxDirectionalRiskPercent: 12.0,
    minScoreThreshold: 75,
    allowWatchTier: false,
    breakevenTriggerR: 1.5,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    profitLockTriggerR: 1.8,
    profitLockFloorR: 0.6,
    trailingStartR: 2.5,
    trailingAtrMultiple: 2.5,
    trailingFloorPct: 3.5,
    maeMultipleOfSl: 2.0,
    timeStopHours: 24,
    timeStopMinProgressR: 0.25,
    minBreakevenBreathingAtr: 1.2,
    stopLossAtrMultiple: 2.2,
    takeProfitRMultiple: 4.5,
    roundTripFeeRate: 0.001,
    initialEquity: 1000,
    maxLeverage: 15,
    slippageBps: 3,
    entryMode: 'market',
    warmupBars15m: 64,
    minNotionalOverride: 5,
    enableAi500V3: true,
    btcMacroRegimeMode: 'block_counter',
    enableDynamicDrawdownThrottle: true,
    ...overrides,
  };
}

function initialRiskUsdOf(t: ReplayTrade): number {
  return Math.abs(t.entryPrice - t.initialStopLoss) * t.quantity;
}

function assertEquityClosed(report: { initialEquity: number; finalEquity: number; trades: readonly ReplayTrade[] }) {
  const sumNet = report.trades.reduce((s, t) => s + t.netPnl, 0);
  assert.ok(
    Math.abs(report.finalEquity - (report.initialEquity + sumNet)) < 1e-8,
    `净值未闭环: final=${report.finalEquity}, expected=${report.initialEquity + sumNet}`,
  );
}

/* -------------------------------------------------------------------------- */
/*  1. Pearson Trailing Correlation Helper                                     */
/* -------------------------------------------------------------------------- */

test('★★★ computeTrailingReturnCorrelation：精确计算正/负/正交相关性、零方差保护、48-bar 滑窗、缺口对齐与零前视', () => {
  assert.equal(SAME_SIDE_CORR_WINDOW_BARS, 48);
  assert.equal(DEFAULT_SAME_SIDE_CORR_THRESHOLD, 0.7);
  assert.equal(RANGE_CHOP_LOW_ER_THRESHOLD, 0.25);

  const retsPos = Array.from({ length: 48 }, (_, i) => Math.sin(i * 0.6) * 0.01 + (i % 3 === 0 ? 0.004 : -0.002));
  const retsNeg = retsPos.map((r) => -r);
  const retsOrtho = Array.from({ length: 48 }, (_, i) => Math.cos(i * 1.7 + 0.3) * 0.008);

  const sA = makeSeriesFromReturns(retsPos, 100);
  const sBPos = makeSeriesFromReturns(retsPos.map((r) => r * 1.4), 50);
  const sBNeg = makeSeriesFromReturns(retsNeg, 50);
  const sBOrtho = makeSeriesFromReturns(retsOrtho, 50);

  const rPos = computeTrailingReturnCorrelation(sA, sBPos);
  const rNeg = computeTrailingReturnCorrelation(sA, sBNeg);
  const rOrtho = computeTrailingReturnCorrelation(sA, sBOrtho);

  assert.ok(rPos !== null && Math.abs(rPos - 1) < 1e-9, `expected r≈+1, got ${rPos}`);
  assert.ok(rNeg !== null && Math.abs(rNeg + 1) < 1e-9, `expected r≈-1, got ${rNeg}`);
  assert.ok(rOrtho !== null && Math.abs(rOrtho) < 0.25, `expected near-zero r, got ${rOrtho}`);

  // 零方差（恒定价格 & 严格等比增长）必须返回 null，避免浮点舍入噪声产生伪 ±1
  const sFlat = makeSeriesFromReturns(Array.from({ length: 48 }, () => 0), 100);
  const sConstGrowth = makeSeriesFromReturns(Array.from({ length: 48 }, () => 0.001), 100);
  assert.equal(computeTrailingReturnCorrelation(sFlat, sA), null);
  assert.equal(computeTrailingReturnCorrelation(sConstGrowth, sA), null);

  // 样本不足（< 12 对）返回 null
  const sShortA = makeSeriesFromReturns(retsPos.slice(0, 10), 100);
  const sShortB = makeSeriesFromReturns(retsPos.slice(0, 10), 50);
  assert.equal(computeTrailingReturnCorrelation(sShortA, sShortB), null);

  // 严格只看末尾 48 根收益：前 30 根完全负相关、后 48 根完全正相关 => r = +1
  const mixedA = makeSeriesFromReturns([...retsPos.slice(0, 30), ...retsPos], 100);
  const mixedB = makeSeriesFromReturns([...retsNeg.slice(0, 30), ...retsPos], 50);
  const rWindow = computeTrailingReturnCorrelation(mixedA, mixedB);
  assert.ok(rWindow !== null && Math.abs(rWindow - 1) < 1e-9, `trailing 48 should yield +1, got ${rWindow}`);

  // 缺口对齐：B 缺失中间 2 根 K 线，仅跳过未对齐区间，其余完美正相关仍得 +1
  const gappedB = sBPos.filter((_, idx) => idx !== 15 && idx !== 30);
  const rGapped = computeTrailingReturnCorrelation(sA, gappedB);
  assert.ok(rGapped !== null && Math.abs(rGapped - 1) < 1e-9, `gapped alignment failed, got ${rGapped}`);

  // 严格零前视：maxCloseTime 之后篡改为极端反向走势，不得改变相关性
  const fullA = makeSeriesFromReturns([...retsPos, ...retsPos.slice(0, 20)], 100);
  const fullB1 = makeSeriesFromReturns([...retsPos, ...retsPos.slice(0, 20)], 50);
  const fullB2 = makeSeriesFromReturns([...retsPos, ...retsNeg.slice(0, 20).map((r) => r * 5)], 50);
  const cutoffTs = fullA[48]!.closeTime;
  assert.equal(
    computeTrailingReturnCorrelation(fullA, fullB1, { maxCloseTime: cutoffTs }),
    computeTrailingReturnCorrelation(fullA, fullB2, { maxCloseTime: cutoffTs }),
  );
});

/* -------------------------------------------------------------------------- */
/*  2. Zero Baseline Drift Guarantee (Bit-for-Bit Identical)                   */
/* -------------------------------------------------------------------------- */

test('★★★ 零基线漂移：省略 / undefined / 1.0 防御开关与现行 ADR-0006 基线逐比特完全一致', () => {
  const barCount = 260;
  const btc4hStart = BASE_OPEN_MS - 60 * FOUR_HOUR_MS;
  const btc4h = buildLowErChopBtc4h(btc4hStart, 90);
  const dataset: ReplayDataset = {
    label: 'zero-drift-synthetic',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: btc4h },
      { symbol: 'SOLUSDT', klines15m: buildBullAlt15m(barCount, 120), stepSize: 0.0001 },
      { symbol: 'AVAXUSDT', klines15m: buildBullAlt15m(barCount, 40), stepSize: 0.0001 },
      { symbol: 'ETHUSDT', klines15m: buildBearAlt15m(barCount, 2400), stepSize: 0.0001 },
    ],
  };

  const baseProfile = makeProfile({ recordTrace: true });
  const explicitUndefinedProfile: ReplayProfileConfig = {
    ...baseProfile,
    rangeChopRiskScale: undefined,
    rangeChopMaxPositions: undefined,
    sameSideCorrelationScale: undefined,
    sameSideCorrelationThreshold: undefined,
  };
  const explicitOffOneProfile: ReplayProfileConfig = {
    ...baseProfile,
    rangeChopRiskScale: 1.0,
    sameSideCorrelationScale: 1.0,
    sameSideCorrelationThreshold: 0.7,
  };

  const rBase = runManagedReplay(dataset, baseProfile);
  const rUndef = runManagedReplay(dataset, explicitUndefinedProfile);
  const rOne = runManagedReplay(dataset, explicitOffOneProfile);

  assert.ok(rBase.totalTrades >= 2, `基线应至少产生 2 笔成交以非空验证零漂移，实际=${rBase.totalTrades}`);
  assertEquityClosed(rBase);

  const stripConfig = <T extends { config: ReplayProfileConfig }>(r: T) => {
    const { config: _cfg, ...rest } = r;
    return rest;
  };
  assert.equal(JSON.stringify(stripConfig(rUndef)), JSON.stringify(stripConfig(rBase)));
  assert.equal(JSON.stringify(stripConfig(rOne)), JSON.stringify(stripConfig(rBase)));

  // 多折 WFO 同样逐比特一致
  const wBase = runWalkForwardReplay(dataset, makeProfile(), { folds: 4, trials: 1 });
  const wUndef = runWalkForwardReplay(
    dataset,
    makeProfile({
      rangeChopRiskScale: undefined,
      rangeChopMaxPositions: undefined,
      sameSideCorrelationScale: undefined,
      sameSideCorrelationThreshold: undefined,
    }),
    { folds: 4, trials: 1 },
  );
  const stripWfoConfig = (w: typeof wBase) => ({
    ...stripConfig(w),
    folds: w.folds.map((f) => ({ ...f, report: stripConfig(f.report) })),
  });
  assert.equal(JSON.stringify(stripWfoConfig(wUndef)), JSON.stringify(stripWfoConfig(wBase)));

  // buildProductionQuantReplayProfile 未传 defense 时不得新增任何键
  const baseParams = buildBaselineWfoParams('aggressive');
  const pDefault = buildProductionQuantReplayProfile({
    id: 'p1',
    name: 'base',
    baseProfile: 'aggressive',
    initialEquity: 100,
    params: baseParams,
  });
  const pEmptyDef = buildProductionQuantReplayProfile({
    id: 'p1',
    name: 'base',
    baseProfile: 'aggressive',
    initialEquity: 100,
    params: baseParams,
    defense: {},
  });
  assert.deepStrictEqual(pDefault, pEmptyDef);
  assert.equal('rangeChopRiskScale' in pDefault, false);
  assert.equal('rangeChopMaxPositions' in pDefault, false);
  assert.equal('sameSideCorrelationScale' in pDefault, false);
  assert.equal('sameSideCorrelationThreshold' in pDefault, false);
});

/* -------------------------------------------------------------------------- */
/*  3. rangeChopRiskScale (Low-ER Range Chop vs High-ER Range Chop vs Trend)   */
/* -------------------------------------------------------------------------- */

test('★★★ rangeChopRiskScale：仅在 BTC 4h range_chop 且 ER < 0.25 时缩放单笔风险', () => {
  const barCount = 160;
  const btc4hStart = BASE_OPEN_MS - 60 * FOUR_HOUR_MS;

  // (a) 低 ER range_chop：先验证分类器确为 range_chop 且 ER < 0.25
  const lowEr4h = buildLowErChopBtc4h(btc4hStart, 80);
  const lowState = classifyBtc4hMacroRegime(lowEr4h.slice(0, 65));
  assert.equal(lowState.regime, 'range_chop');
  assert.ok(
    lowState.efficiencyRatio < RANGE_CHOP_LOW_ER_THRESHOLD,
    `expected ER < 0.25, got ${lowState.efficiencyRatio}`,
  );

  const lowErDataset: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: lowEr4h },
      { symbol: 'SOLUSDT', klines15m: buildBullAlt15m(barCount, 100), stepSize: 0.0001 },
    ],
  };

  // 即便关闭 btcMacroRegimeMode / enableAi500V3 / recordTrace，开关仍能正确计算 btcRegime 并缩仓
  const baseMinimal = makeProfile({
    btcMacroRegimeMode: 'off',
    enableAi500V3: false,
    recordTrace: false,
    enableDynamicDrawdownThrottle: false,
  });
  const repBaseLow = runManagedReplay(lowErDataset, baseMinimal);
  const repScaledLow = runManagedReplay(lowErDataset, { ...baseMinimal, rangeChopRiskScale: 0.5 });

  assert.ok(repBaseLow.trades.length >= 1, '低 ER 震荡夹具基线应产出至少 1 笔成交');
  assert.ok(repScaledLow.trades.length >= 1, '低 ER 震荡夹具缩仓组应产出至少 1 笔成交');
  const tBase = repBaseLow.trades[0]!;
  const tScaled = repScaledLow.trades[0]!;
  assert.equal(tScaled.entryBarIndex, tBase.entryBarIndex);
  const riskRatio = initialRiskUsdOf(tScaled) / initialRiskUsdOf(tBase);
  assert.ok(
    Math.abs(riskRatio - 0.5) < 0.005,
    `低 ER range_chop 单笔风险应缩至 0.50x，实际=${riskRatio.toFixed(4)}`,
  );
  assertEquityClosed(repScaledLow);

  // (b) 高 ER range_chop（regime === 'range_chop' 但 ER >= 0.25）：不得触发缩仓
  const highEr4h = buildHighErChopBtc4h(btc4hStart, 80);
  // 校验进入评测窗口首段时，4h 分类确为 range_chop 且 ER >= 0.25
  const firstEntryBarIdx = tBase.entryBarIndex;
  const firstEntryCloseTs = lowErDataset.symbols[0]!.klines15m[firstEntryBarIdx]!.closeTime;
  const visibleHigh4h = highEr4h.filter((k) => k.closeTime <= firstEntryCloseTs);
  const highState = classifyBtc4hMacroRegime(visibleHigh4h);
  assert.equal(
    highState.regime,
    'range_chop',
    `expected high-ER fixture regime=range_chop at bar ${firstEntryBarIdx}, got ${JSON.stringify(highState)}`,
  );
  assert.ok(
    highState.efficiencyRatio >= RANGE_CHOP_LOW_ER_THRESHOLD,
    `expected high-ER fixture ER>=0.25, got ${highState.efficiencyRatio}`,
  );

  const highErDataset: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: highEr4h },
      { symbol: 'SOLUSDT', klines15m: buildBullAlt15m(barCount, 100), stepSize: 0.0001 },
    ],
  };
  const repBaseHighEr = runManagedReplay(highErDataset, baseMinimal);
  const repScaledHighEr = runManagedReplay(highErDataset, { ...baseMinimal, rangeChopRiskScale: 0.5 });
  assert.ok(repBaseHighEr.trades.length >= 1);
  assert.equal(
    repScaledHighEr.trades[0]!.quantity,
    repBaseHighEr.trades[0]!.quantity,
    '高 ER（≥0.25）range_chop 下 rangeChopRiskScale 不得缩仓',
  );

  // (c) bull_trend：不得触发缩仓
  const bull4h = buildBullBtc4h(btc4hStart, 80);
  assert.equal(classifyBtc4hMacroRegime(bull4h.slice(0, 65)).regime, 'bull_trend');
  const bullDataset: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: bull4h },
      { symbol: 'SOLUSDT', klines15m: buildBullAlt15m(barCount, 100), stepSize: 0.0001 },
    ],
  };
  const repBaseBull = runManagedReplay(bullDataset, baseMinimal);
  const repScaledBull = runManagedReplay(bullDataset, { ...baseMinimal, rangeChopRiskScale: 0.5 });
  assert.ok(repBaseBull.trades.length >= 1);
  assert.equal(repScaledBull.trades[0]!.quantity, repBaseBull.trades[0]!.quantity);
});

/* -------------------------------------------------------------------------- */
/*  4. rangeChopMaxPositions                                                   */
/* -------------------------------------------------------------------------- */

test('★★★ rangeChopMaxPositions：低 ER range_chop 封顶至 1 仓，bull_trend 保持 2 仓', () => {
  const barCount = 160;
  const btc4hStart = BASE_OPEN_MS - 60 * FOUR_HOUR_MS;
  const lowEr4h = buildLowErChopBtc4h(btc4hStart, 80);
  const bull4h = buildBullBtc4h(btc4hStart, 80);

  const sol = buildBullAlt15m(barCount, 100);
  const avax = buildBullAlt15m(barCount, 40);

  const maxConcurrent = (trades: readonly ReplayTrade[]): number => {
    let best = 0;
    for (const t of trades) {
      let overlap = 0;
      for (const o of trades) {
        if (o.entryBarIndex <= t.entryBarIndex && o.exitBarIndex > t.entryBarIndex) overlap += 1;
      }
      if (overlap > best) best = overlap;
    }
    return best;
  };

  const chopDs: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: lowEr4h },
      { symbol: 'SOLUSDT', klines15m: sol, stepSize: 0.0001 },
      { symbol: 'AVAXUSDT', klines15m: avax, stepSize: 0.0001 },
    ],
  };
  const baseCfg = makeProfile({ maxPositions: 2, recordTrace: true, enableDynamicDrawdownThrottle: false });
  const rChopBase = runManagedReplay(chopDs, baseCfg);
  const rChopCap1 = runManagedReplay(chopDs, { ...baseCfg, rangeChopMaxPositions: 1 });

  assert.equal(maxConcurrent(rChopBase.trades), 2, '基线在 2 个同强标的时应并发持有 2 仓');
  assert.equal(maxConcurrent(rChopCap1.trades), 1, 'rangeChopMaxPositions=1 在低 ER 震荡期不得超过 1 仓');
  assert.ok(
    rChopCap1.trace?.some((e) => e.reason === 'range_chop_max_positions'),
    'trace 应记录 range_chop_max_positions 跳过原因',
  );

  // bull_trend 不受 rangeChopMaxPositions 限制
  const bullDs: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: bull4h },
      { symbol: 'SOLUSDT', klines15m: sol, stepSize: 0.0001 },
      { symbol: 'AVAXUSDT', klines15m: avax, stepSize: 0.0001 },
    ],
  };
  const rBullCap1 = runManagedReplay(bullDs, { ...baseCfg, rangeChopMaxPositions: 1 });
  assert.equal(maxConcurrent(rBullCap1.trades), 2, 'bull_trend 下不应被 rangeChopMaxPositions 误封顶');
});

/* -------------------------------------------------------------------------- */
/*  5. sameSideCorrelationScale + sameSideCorrelationThreshold + Lookahead     */
/* -------------------------------------------------------------------------- */

test('★★★ sameSideCorrelationScale：高相关同向第二仓折半、阈值可控、低相关与反向对冲不缩、零前视', () => {
  const barCount = 180;
  const btc4hStart = BASE_OPEN_MS - 60 * FOUR_HOUR_MS;
  const bull4h = buildBullBtc4h(btc4hStart, 80);

  const sol = buildBullAlt15m(barCount, 100);
  // 高正相关同向标的（r ≈ 0.90–0.96，非完全 1.0 以便测试自定义阈值边界）
  const avaxHighCorr = buildBullAlt15m(barCount, 40, { noiseSeed: 3, noiseAmp: 0.0018 });
  // 相位错开 6 根的低相关/负相关同向标的（同样呈温和上升趋势）
  const linkLowCorr = buildBullAlt15m(barCount, 20, { phaseOffset: 6 });
  // 反向空头标的（与 SOL 收益 r = -1）
  const ethBear = buildBearAlt15m(barCount, 200);

  const baseCfg = makeProfile({
    maxPositions: 2,
    enableDynamicDrawdownThrottle: false,
    btcMacroRegimeMode: 'off',
    enableAi500V3: false,
  });

  // (a) 高正相关同向：第 1 仓 100%，第 2 仓 50%
  const highDs: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: bull4h },
      { symbol: 'SOLUSDT', klines15m: sol, stepSize: 0.0001 },
      { symbol: 'AVAXUSDT', klines15m: avaxHighCorr, stepSize: 0.0001 },
    ],
  };
  const rHighBase = runManagedReplay(highDs, baseCfg);
  const rHighScaled = runManagedReplay(highDs, { ...baseCfg, sameSideCorrelationScale: 0.5 });

  assert.ok(rHighBase.trades.length >= 2, `高相关基线应至少开 2 仓，实际=${rHighBase.trades.length}`);
  const firstBase = rHighBase.trades[0]!;
  const secondBase = rHighBase.trades[1]!;
  assert.equal(firstBase.side, 'long');
  assert.equal(secondBase.side, 'long');
  assert.ok(secondBase.entryBarIndex < firstBase.exitBarIndex, '第二仓开仓时第一仓必须仍在持仓中');

  const actualR = computeTrailingReturnCorrelation(sol, avaxHighCorr, {
    maxCloseTime: sol[secondBase.entryBarIndex]!.closeTime,
  });
  assert.ok(actualR !== null && actualR >= 0.75 && actualR < 0.99, `expected r in [0.75, 0.99), got ${actualR}`);

  const firstScaled = rHighScaled.trades[0]!;
  const secondScaled = rHighScaled.trades[1]!;
  assert.equal(firstScaled.symbol, firstBase.symbol);
  assert.equal(secondScaled.symbol, secondBase.symbol);
  assert.equal(firstScaled.quantity, firstBase.quantity, '首仓无同向已有持仓，不得被降权');

  const ratioSecond = initialRiskUsdOf(secondScaled) / initialRiskUsdOf(secondBase);
  assert.ok(
    Math.abs(ratioSecond - 0.5) < 0.005,
    `高相关同向第二仓初始风险应折半为 0.50x，实际=${ratioSecond.toFixed(4)}`,
  );
  assertEquityClosed(rHighScaled);

  // (b) 提高阈值高于实际 r（0.99 > actualR）：不降权
  const rHighThr = runManagedReplay(highDs, {
    ...baseCfg,
    sameSideCorrelationScale: 0.5,
    sameSideCorrelationThreshold: 0.99,
  });
  assert.equal(rHighThr.trades[1]!.quantity, secondBase.quantity, 'r < threshold 时不得降权');

  // (c) 低相关同向（相位错开 6 根）：不降权
  const lowDs: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: bull4h },
      { symbol: 'SOLUSDT', klines15m: sol, stepSize: 0.0001 },
      { symbol: 'LINKUSDT', klines15m: linkLowCorr, stepSize: 0.0001 },
    ],
  };
  const rLowBase = runManagedReplay(lowDs, baseCfg);
  const rLowScaled = runManagedReplay(lowDs, { ...baseCfg, sameSideCorrelationScale: 0.5 });
  assert.ok(rLowBase.trades.length >= 2, '低相关同向夹具应至少产生 2 笔同向并发成交');
  const overlapLink = rLowBase.trades[1]!;
  assert.ok(overlapLink.entryBarIndex < rLowBase.trades[0]!.exitBarIndex, 'LINK 入场时首仓应在持');
  const lowCorrVal = computeTrailingReturnCorrelation(sol, linkLowCorr, {
    maxCloseTime: sol[overlapLink.entryBarIndex]!.closeTime,
  });
  assert.ok(lowCorrVal !== null && lowCorrVal < 0.7, `expected low corr < 0.70, got ${lowCorrVal}`);
  assert.equal(rLowScaled.trades[1]!.quantity, overlapLink.quantity, '低相关同向第二仓不得降权');

  // (d) 反向对冲（1 多 + 1 空）：即使阈值放宽到 -1.0，异向持仓也绝不降权
  const hedgeDs: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: bull4h },
      { symbol: 'SOLUSDT', klines15m: sol, stepSize: 0.0001 },
      { symbol: 'ETHUSDT', klines15m: ethBear, stepSize: 0.0001 },
    ],
  };
  const rHedgeBase = runManagedReplay(hedgeDs, baseCfg);
  const rHedgeScaled = runManagedReplay(hedgeDs, {
    ...baseCfg,
    sameSideCorrelationScale: 0.5,
    sameSideCorrelationThreshold: -1.0,
  });
  assert.ok(rHedgeBase.trades.length >= 2);
  assert.notEqual(rHedgeBase.trades[0]!.side, rHedgeBase.trades[1]!.side);
  assert.equal(rHedgeScaled.trades[1]!.quantity, rHedgeBase.trades[1]!.quantity, '反向对冲仓不得触发同向降权');

  // (e) 相关性开关严格零前视：篡改 cutoff 之后未来 K 线，cutoff 及之前所有开仓数量逐比特一致
  const cutoff = secondBase.entryBarIndex;
  const avaxTampered = avaxHighCorr.map((k, idx) =>
    idx <= cutoff
      ? { ...k }
      : { ...k, open: k.open * 0.4, high: k.high * 0.42, low: k.low * 0.38, close: k.close * 0.39 },
  );
  const tamperedDs: ReplayDataset = {
    symbols: [
      highDs.symbols[0]!,
      highDs.symbols[1]!,
      { symbol: 'AVAXUSDT', klines15m: avaxTampered, stepSize: 0.0001 },
    ],
  };
  const rTampered = runManagedReplay(tamperedDs, { ...baseCfg, sameSideCorrelationScale: 0.5 });
  const byEntryKey = (
    a: { sym: string; bar: number },
    b: { sym: string; bar: number },
  ) => (a.bar !== b.bar ? a.bar - b.bar : a.sym.localeCompare(b.sym));
  const preEntriesA = rHighScaled.trades
    .filter((t) => t.entryBarIndex <= cutoff)
    .map((t) => ({ sym: t.symbol, bar: t.entryBarIndex, qty: t.quantity, px: t.entryPrice }))
    .sort(byEntryKey);
  const preEntriesB = rTampered.trades
    .filter((t) => t.entryBarIndex <= cutoff)
    .map((t) => ({ sym: t.symbol, bar: t.entryBarIndex, qty: t.quantity, px: t.entryPrice }))
    .sort(byEntryKey);
  assert.deepStrictEqual(preEntriesB, preEntriesA);
});

/* -------------------------------------------------------------------------- */
/*  6. Combined Stacking + WfoBacktestService Internal Wiring                  */
/* -------------------------------------------------------------------------- */

test('★★★ 组合开关乘性叠加（0.6 × 0.5 = 0.3）且 WfoBacktestService 仅作用于 variant', async () => {
  const barCount = 160;
  const btc4hStart = BASE_OPEN_MS - 60 * FOUR_HOUR_MS;
  const lowEr4h = buildLowErChopBtc4h(btc4hStart, 80);
  const sol = buildBullAlt15m(barCount, 100);
  const avax = buildBullAlt15m(barCount, 40);

  const ds: ReplayDataset = {
    label: 'combo-test',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(barCount), klines4h: lowEr4h },
      { symbol: 'SOLUSDT', klines15m: sol, stepSize: 0.0001 },
      { symbol: 'AVAXUSDT', klines15m: avax, stepSize: 0.0001 },
    ],
  };
  const baseCfg = makeProfile({
    maxPositions: 2,
    enableDynamicDrawdownThrottle: false,
    btcMacroRegimeMode: 'off',
    enableAi500V3: false,
  });
  const rBase = runManagedReplay(ds, baseCfg);
  const rCombo = runManagedReplay(ds, {
    ...baseCfg,
    rangeChopRiskScale: 0.6,
    sameSideCorrelationScale: 0.5,
  });
  assert.ok(rBase.trades.length >= 2 && rCombo.trades.length >= 2);
  const ratio1 = initialRiskUsdOf(rCombo.trades[0]!) / initialRiskUsdOf(rBase.trades[0]!);
  const ratio2 = initialRiskUsdOf(rCombo.trades[1]!) / initialRiskUsdOf(rBase.trades[1]!);
  assert.ok(Math.abs(ratio1 - 0.6) < 0.005, `首仓应为 0.60x，实际=${ratio1.toFixed(4)}`);
  assert.ok(Math.abs(ratio2 - 0.3) < 0.005, `高相关同向第二仓应为 0.6×0.5=0.30x，实际=${ratio2.toFixed(4)}`);
  assertEquityClosed(rCombo);

  // buildProductionQuantReplayProfile 正确透传 defense
  const built = buildProductionQuantReplayProfile({
    id: 'v',
    name: 'variant',
    baseProfile: 'aggressive',
    initialEquity: 1000,
    params: buildBaselineWfoParams('aggressive'),
    defense: {
      rangeChopRiskScale: 0.6,
      rangeChopMaxPositions: 1,
      sameSideCorrelationScale: 0.5,
      sameSideCorrelationThreshold: 0.72,
    },
  });
  assert.equal(built.rangeChopRiskScale, 0.6);
  assert.equal(built.rangeChopMaxPositions, 1);
  assert.equal(built.sameSideCorrelationScale, 0.5);
  assert.equal(built.sameSideCorrelationThreshold, 0.72);

  // WfoBacktestService 端到端接线：基线不受影响、仅 variant 应用防御开关
  const svc = new WfoBacktestService(
    () => null,
    async () => ({
      dataset: {
        label: 'svc-defense-test',
        symbols: [
          { symbol: 'BTCUSDT', klines15m: buildFlatBtc15m(280), klines4h: buildLowErChopBtc4h(btc4hStart, 95) },
          { symbol: 'SOLUSDT', klines15m: buildBullAlt15m(280, 100), stepSize: 0.0001 },
          { symbol: 'AVAXUSDT', klines15m: buildBullAlt15m(280, 40), stepSize: 0.0001 },
        ],
      },
      skippedSymbols: [],
      cacheHitRatio: 100,
    }),
  );
  const job = svc.startJob(
    {
      compareMode: 'baseline_vs_variant',
      baseProfile: 'aggressive',
      universePreset: 'core_majors',
      days: 2,
      folds: 2,
      initialEquity: 1000,
    },
    {
      variantDefense: {
        rangeChopRiskScale: 0.5,
        sameSideCorrelationScale: 0.5,
      },
    },
  );
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const snap = svc.getJob(job.id);
    if (snap && (snap.status === 'done' || snap.status === 'failed')) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const done = svc.getJob(job.id);
  assert.ok(done && done.status === 'done', `WfoBacktestService 失败: ${done?.error}`);
  assert.ok(done.result && done.result.profiles.length === 2);
  const baseView = done.result.profiles[0]!;
  const varView = done.result.profiles[1]!;
  assert.ok(baseView.totalTrades >= 2, `服务基线应有 >=2 笔成交，实际=${baseView.totalTrades}`);
  // 缩仓后手续费总额应显著低于基线（非空证明 variantDefense 生效）
  assert.ok(
    varView.totalFees < baseView.totalFees * 0.75,
    `variant 手续费(${varView.totalFees}) 应显著低于 baseline(${baseView.totalFees})`,
  );
});
