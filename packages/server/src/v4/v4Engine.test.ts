import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PORTFOLIO_QUANT_PROFILES,
  type Kline,
  type PositionView,
} from '@aq/shared';

import { sumActualPaperFundingFee } from '../binance/paperWallet.js';
import { closeDb, initDb } from '../db/index.js';
import type { MarketPort } from '../market/port.js';
import { settings } from '../store/repositories.js';
import {
  appendV4AiHistory,
  buildV4RebalancePlan,
  clearV4MarketCacheForTest,
  clearV4OpenFundingCacheForTest,
  clearV4PortfolioState,
  computeCarrySleeveWeights,
  computeCausalBtcBetaMap,
  computeCrossSectionalCorrelation4h,
  computeCsmomSleeveWeights,
  computeDailyVol4h,
  computeDualPodPortfolioRiskScaling,
  computeEffectiveBudgetSharesFromScaledSleeves,
  computeEffectiveMinNotionalUsd,
  computeEffectiveVol4h,
  computeEngineEAttentionVolWeights,
  computeExAntePortfolioVol,
  computeFlowAttnSleeveWeights,
  computeMaxSafeStopPctForLeverage,
  computeMedianDailyDollarVol,
  computeNext1hFundingCacheExpiryMs,
  computeNext4hCacheExpiryMs,
  computeOpenAccruedFundingSync,
  computePortfolioRiskScaling,
  computeRealizedVol20d4h,
  computeRealizedVolNd4h,
  computeSafeAddStopPct,
  computeSafeIsolatedLeverage,
  computeTbfaSleeveWeights,
  computeTrailingFundingSum,
  computeTrendSleeveWeights,
  computeVolAdaptiveStopPct,
  emptyV4ExecutionStats,
  emptyV4SleeveAttribution,
  estimateDailyFundingUsd,
  fetch4hKlinesShared,
  fetch7dFundingShared,
  fetchPremiumIndexShared,
  fetchTicker24hShared,
  filterSmallCapNeutralPool,
  readV4PortfolioState,
  recordV4SleeveAttributionEvent,
  resolveV4CapitalTier,
  selectV4Universe,
  V4_AI_HISTORY_MAX_ENTRIES,
  V4_MAX_MIN_NOTIONAL_EQUITY_RATIO,
  V4_MIN_LISTING_AGE_MS,
  V4_MIN_LISTING_BARS_4H,
  warmOpenFundingHistory,
  waterfillLegWeights,
  writeV4PortfolioState,
  type FundingHistoryCapableMarket,
  type V4RebalanceProfileParams,
} from './index.js';

function make4hKlines(
  count: number,
  startPrice: number,
  driftPerBar: number,
  amp = 0.01,
  quoteVolume = 1_000_000,
): Kline[] {
  const out: Kline[] = [];
  let px = startPrice;
  const baseMs = Date.UTC(2026, 0, 1);
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const wave = Math.sin(i * 0.7) * amp;
    const close = Math.max(0.0001, open * (1 + driftPerBar + wave));
    const high = Math.max(open, close) * (1 + amp * 0.6);
    const low = Math.min(open, close) * (1 - amp * 0.6);
    out.push({
      openTime: baseMs + i * 4 * 3_600_000,
      closeTime: baseMs + (i + 1) * 4 * 3_600_000 - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: quoteVolume * 0.5,
    });
    px = close;
  }
  return out;
}

function makeTailCrashKlines(input: {
  count: number;
  baseAmp: number;
  tailBars: number;
  tailDriftPerBar: number;
  tailAmp: number;
  peakHighMultiplier?: number;
}): Kline[] {
  const { count, baseAmp, tailBars, tailDriftPerBar, tailAmp, peakHighMultiplier = 1 } = input;
  const out: Kline[] = [];
  let px = 100;
  const baseMs = Date.UTC(2026, 0, 1);
  const stableCount = Math.max(0, count - tailBars);
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const inTail = i >= stableCount;
    const wave = (i % 2 === 0 ? 1 : -1) * (inTail ? tailAmp : baseAmp);
    const drift = inTail ? tailDriftPerBar : 0;
    const close = Math.max(0.0001, open * (1 + drift + wave));
    const highBoost = i === stableCount - 10 ? peakHighMultiplier : 1;
    const high = Math.max(open, close) * highBoost * 1.005;
    const low = Math.min(open, close) * 0.995;
    out.push({
      openTime: baseMs + i * 4 * 3_600_000,
      closeTime: baseMs + (i + 1) * 4 * 3_600_000 - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 2_000_000,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: 1_000_000,
    });
    px = close;
  }
  return out;
}

const TEST_PROFILE: V4RebalanceProfileParams = {
  profileId: 'adaptive',
  label: '智能动态 · 旗舰',
  maxGrossLeverage: 2.2,
  ctaScale: 0.60,
  carryScale: 0.80,
  csmomScale: 0.30,
  maxSingleWeight: 0.28,
  catastropheStopPct: 20,
  catastropheStopVolMult: 4.0,
  catastropheStopMinPct: 16,
  catastropheStopMaxPct: 24,
  defaultLeverage: 3,
  maxLeverage: 3,
  deadbandRatio: 0.25,
  minTradeDeltaUsd: 10,
  makerFirstEnabled: true,
};

function makeOpenPosition(overrides: Partial<PositionView> & { symbol: string; side: 'long' | 'short' }): PositionView {
  return {
    id: 1,
    traderId: 1,
    quantity: 100,
    entryPrice: 1,
    markPrice: 1,
    leverage: 3,
    liquidationPrice: overrides.side === 'long' ? 0.65 : 1.35,
    marginUsed: 33.33,
    notional: 100,
    unrealizedPnl: 0,
    unrealizedPnlPercent: 0,
    stopLoss: overrides.side === 'long' ? 0.82 : 1.18,
    takeProfit: null,
    peakPnlPercent: 0,
    openReasoning: 'V4 test',
    openedAt: new Date().toISOString(),
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*  1. Universe 2.0: 7-bucket median vol + 30d listing maturity + held exempt */
/* -------------------------------------------------------------------------- */

test('V4.5 universe: 7-bucket median daily dollar vol 免疫单日拉盘尖峰 + 短历史兜底', () => {
  // 42 根 4h K 线：前 6 天每天 6×$2M = $12M，第 7 天单日暴拉到 6×$100M = $600M
  const bars42 = make4hKlines(42, 100, 0, 0.005, 2_000_000);
  for (let i = 36; i < 42; i += 1) {
    bars42[i]!.quoteVolume = 100_000_000;
  }
  const med = computeMedianDailyDollarVol(bars42);
  assert.equal(med, 12_000_000, '单日 50x 成交额尖峰不得拉高 7 日中位日均量');

  // 7 天互异验证严格取 sorted[3]
  const varied = make4hKlines(42, 100, 0, 0.005, 0);
  const dailyTotals = [50, 10, 90, 20, 30, 500, 40]; // sorted: [10, 20, 30, 40, 50, 90, 500] -> median 40
  for (let d = 0; d < 7; d += 1) {
    for (let j = 0; j < 6; j += 1) {
      varied[d * 6 + j]!.quoteVolume = (dailyTotals[d]! * 1_000_000) / 6;
    }
  }
  const variedMed = computeMedianDailyDollarVol(varied);
  assert.ok(variedMed !== null && Math.abs(variedMed - 40_000_000) < 1e-3);

  // <42 且 >=6 根 → 回退日均成交额
  const bars12 = make4hKlines(12, 100, 0, 0.005, 3_000_000); // 2 days × $18M
  assert.equal(computeMedianDailyDollarVol(bars12), 18_000_000);

  // <6 根 → null
  assert.equal(computeMedianDailyDollarVol(make4hKlines(5, 100, 0, 0.005, 3_000_000)), null);
});

test('V4.5 universe: 资金自适应过滤 + 30天上市成熟度硬闸门 + 已持仓豁免 + 旧调用向后兼容', () => {
  const nowMs = Date.UTC(2026, 6, 15, 0, 0, 0);
  const cands = [
    { symbol: 'BTCUSDT', price: 80000, avgDailyDollarVolUsd: 5e9, minNotionalUsd: 100, bars4hCount: 390, onboardDate: nowMs - 365 * 86_400_000 },
    { symbol: 'ETHUSDT', price: 2500, avgDailyDollarVolUsd: 3e9, minNotionalUsd: 20, bars4hCount: 390, onboardDate: nowMs - 365 * 86_400_000 },
    { symbol: 'SOLUSDT', price: 140, avgDailyDollarVolUsd: 1e9, minNotionalUsd: 10 }, // 省略成熟度字段 → 向后兼容放行
    { symbol: 'NEWBARUSDT', price: 2, avgDailyDollarVolUsd: 8e8, minNotionalUsd: 6, bars4hCount: V4_MIN_LISTING_BARS_4H - 1 },
    { symbol: 'NEWDATEUSDT', price: 2, avgDailyDollarVolUsd: 7e8, minNotionalUsd: 6, bars4hCount: 200, onboardDate: nowMs - (V4_MIN_LISTING_AGE_MS - 3_600_000) },
    { symbol: 'HELDNEWUSDT', price: 2, avgDailyDollarVolUsd: 6e8, minNotionalUsd: 6, bars4hCount: 90, onboardDate: nowMs - 10 * 86_400_000 },
    { symbol: 'USDCUSDT', price: 1, avgDailyDollarVolUsd: 2e9, minNotionalUsd: 5 },
    { symbol: 'TINYUSDT', price: 0.1, avgDailyDollarVolUsd: 1e6, minNotionalUsd: 5 },
  ];

  const small = selectV4Universe({
    candidates: cands,
    equityUsd: 100,
    nowMs,
    heldSymbols: new Set(['HELDNEWUSDT']),
  });
  assert.equal(V4_MAX_MIN_NOTIONAL_EQUITY_RATIO, 0.25);
  assert.deepEqual(small.skippedByMinNotional, ['BTCUSDT']);
  assert.deepEqual(small.skippedByMaturity, ['NEWBARUSDT', 'NEWDATEUSDT']);
  assert.deepEqual(small.carrySymbols, ['ETHUSDT', 'SOLUSDT', 'HELDNEWUSDT']);
  assert.deepEqual(small.trendSymbols, ['ETHUSDT', 'SOLUSDT']);
  assert.equal(small.capitalTier.carryK, 5);
  assert.equal(small.capitalTier.carryHoldRank, 10);
  assert.equal(small.capitalTier.maxPositions, 14);

  // < $250U 中性池优先过滤 minNotional <= max($10, 12% * eq)（满足 >= 14 币时剔除 $20 币但保留在 trendSymbols）
  const richSmallCands = [
    ...cands,
    ...Array.from({ length: 15 }, (_, idx) => ({
      symbol: `ALT${String(idx).padStart(2, '0')}USDT`,
      price: 1,
      avgDailyDollarVolUsd: 2e8 - idx * 1e6,
      minNotionalUsd: 6,
      bars4hCount: 300,
      onboardDate: nowMs - 200 * 86_400_000,
    })),
  ];
  const smallParity = selectV4Universe({
    candidates: richSmallCands,
    equityUsd: 100,
    nowMs,
  });
  assert.ok(smallParity.trendSymbols.includes('ETHUSDT'), 'ETH ($20 <= 25% of $100) 应保留在 Trend 池');
  assert.ok(!smallParity.carrySymbols.includes('ETHUSDT'), 'ETH ($20 > max($10, 12%*$100)=$12) 在 ≥14 币时应从中性池滤除');
  assert.ok(smallParity.liquidSymbols.includes('ETHUSDT'), 'liquidSymbols 应保留全部全局合格标的供相关性计算');
  assert.equal(filterSmallCapNeutralPool(['A', 'B'], 100, (s) => (s === 'A' ? 20 : 6)).length, 2, '<14 币时自动回退全池');

  const medium = selectV4Universe({ candidates: cands, equityUsd: 400, nowMs });
  assert.deepEqual(medium.skippedByMinNotional, []);
  assert.ok(medium.trendSymbols.includes('BTCUSDT'));
  assert.ok(medium.skippedByMaturity.includes('HELDNEWUSDT'));
  assert.equal(medium.capitalTier.carryK, 5);
  assert.equal(medium.capitalTier.maxPositions, 16);

  assert.equal(resolveV4CapitalTier(249).maxPositions, 14);
  assert.equal(resolveV4CapitalTier(250).maxPositions, 16);
  assert.equal(resolveV4CapitalTier(1000).carryK, 5);
  assert.equal(resolveV4CapitalTier(1000).maxPositions, 16);
});

/* -------------------------------------------------------------------------- */
/*  2. Carry 2.0: waterfill + multi-horizon + asymmetric crash + small pool   */
/* -------------------------------------------------------------------------- */

test('V4.5 carry helpers: vol5d/vol20d/volEff + 迭代注水单腿封顶（K=5/4/3/2）', () => {
  // 近期 5d 突发暴波：volEff 必须立刻抬升至 vol5d > vol20d
  const spiked = makeTailCrashKlines({
    count: 200,
    baseAmp: 0.005,
    tailBars: 30,
    tailDriftPerBar: 0,
    tailAmp: 0.04,
  });
  const v5 = computeRealizedVolNd4h(spiked, 30, 24)!;
  const v20 = computeRealizedVol20d4h(spiked)!;
  const vEff = computeEffectiveVol4h(spiked)!;
  assert.ok(v5 > v20 * 1.5);
  assert.ok(Math.abs(vEff - v5) < 1e-12);
  assert.ok(Math.abs(computeDailyVol4h(spiked)! - vEff * Math.sqrt(6)) < 1e-12);

  // K=5 单安静币主导（原逻辑会拿到 71.4% 权重）→ 注水封顶至 27.0%
  const w5 = waterfillLegWeights([
    { symbol: 'QUIET', invVol: 100 },
    { symbol: 'A', invVol: 10 },
    { symbol: 'B', invVol: 10 },
    { symbol: 'C', invVol: 10 },
    { symbol: 'D', invVol: 10 },
  ]);
  assert.ok(Math.abs((w5.get('QUIET') ?? 0) - 0.27) < 1e-9);
  assert.ok(Math.abs((w5.get('A') ?? 0) - 0.1825) < 1e-9);
  assert.ok(Math.abs([...w5.values()].reduce((a, b) => a + b, 0) - 1) < 1e-9);

  // K=5 两轮级联封顶：QUIET(100) + SECOND(35) + 3×(5) → 前两币都应被迭代压至 27.0%
  const cascade = waterfillLegWeights([
    { symbol: 'QUIET', invVol: 100 },
    { symbol: 'SECOND', invVol: 35 },
    { symbol: 'C', invVol: 5 },
    { symbol: 'D', invVol: 5 },
    { symbol: 'E', invVol: 5 },
  ]);
  assert.ok(Math.abs((cascade.get('QUIET') ?? 0) - 0.27) < 1e-9);
  assert.ok(Math.abs((cascade.get('SECOND') ?? 0) - 0.27) < 1e-9);
  assert.ok(Math.abs((cascade.get('C') ?? 0) - 0.46 / 3) < 1e-9);

  // K=4 -> 33.75%, K=3 -> 45.0%, K=2 -> 可行底线 50.0%
  const w4 = waterfillLegWeights([
    { symbol: 'Q', invVol: 100 },
    { symbol: 'A', invVol: 5 },
    { symbol: 'B', invVol: 5 },
    { symbol: 'C', invVol: 5 },
  ]);
  assert.ok(Math.abs((w4.get('Q') ?? 0) - 0.3375) < 1e-9);

  const w3 = waterfillLegWeights([
    { symbol: 'Q', invVol: 100 },
    { symbol: 'A', invVol: 5 },
    { symbol: 'B', invVol: 5 },
  ]);
  assert.ok(Math.abs((w3.get('Q') ?? 0) - 0.45) < 1e-9);

  const w2 = waterfillLegWeights([
    { symbol: 'Q', invVol: 100 },
    { symbol: 'A', invVol: 5 },
  ]);
  assert.ok(Math.abs((w2.get('Q') ?? 0) - 0.5) < 1e-9);
  assert.ok(Math.abs([...w2.values()].reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test('V4.5 carry sleeve: 因果资金费多周期得分 + 30d 成熟度 + 迟滞 + 小宇宙自适配', () => {
  const nowMs = Date.UTC(2026, 6, 10, 0, 0, 0);
  const klines = make4hKlines(190, 100, 0.0002, 0.01);

  const sum = computeTrailingFundingSum(
    [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: 0.001 },
      { fundingTime: nowMs - 8 * 3_600_000 + 200, fundingRate: 0.001 },
      { fundingTime: nowMs + 1000, fundingRate: 0.99 },
      { fundingTime: nowMs - 8 * 24 * 3_600_000, fundingRate: 0.5 },
    ],
    nowMs,
  );
  assert.equal(sum.count, 1);
  assert.ok(Math.abs(sum.sum - 0.001) < 1e-12);

  // 10 币小宇宙传 k=5, holdRank=10 → 小宇宙护栏自动降为 effK=2, effHold=4（不再瘫痪为 0 笔！）
  const items = Array.from({ length: 10 }, (_, i) => ({
    symbol: `S0${i}USDT`,
    klines4h: klines,
    fundingHistory: [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: (i - 4.5) * 0.0005 },
      { fundingTime: nowMs - 16 * 3_600_000, fundingRate: (i - 4.5) * 0.0005 },
      { fundingTime: nowMs - 5 * 24 * 3_600_000, fundingRate: (i - 4.5) * 0.0005 },
    ],
  }));

  // 附加一个未满 180 根的次新币 → 必须被成熟度门剔除
  items.push({
    symbol: 'YOUNGUSDT',
    klines4h: make4hKlines(120, 100, 0, 0.01),
    fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.02 }],
  });

  const smallPool = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 5,
    holdRank: 10,
    prevHeldLongs: [],
    prevHeldShorts: [],
  });
  assert.equal(smallPool.eligibleCount, 10);
  assert.deepEqual(smallPool.heldLongs.sort(), ['S00USDT', 'S01USDT']);
  assert.deepEqual(smallPool.heldShorts.sort(), ['S08USDT', 'S09USDT']);
  const sumLong = [...smallPool.weights.values()].filter((w) => w > 0).reduce((a, b) => a + b, 0);
  const sumShort = [...smallPool.weights.values()].filter((w) => w < 0).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumLong - 0.6) < 1e-6);
  assert.ok(Math.abs(sumShort + 0.6) < 1e-6);

  // 验证 3d+7d 原始混合得分 rawCarry 与 Carry 3.0 资金费夏普 z-score 综合得分
  const diag0 = smallPool.diagnostics.find((d) => d.symbol === 'S00USDT')!;
  const expectedF3 = -4.5 * 0.0005 * 2;
  const expectedF7 = -4.5 * 0.0005 * 3;
  assert.ok(Math.abs(diag0.funding3d - expectedF3) < 1e-12);
  assert.ok(Math.abs(diag0.funding7d - expectedF7) < 1e-12);
  assert.ok(Math.abs(diag0.rawCarry - (0.4 * expectedF3 * (7 / 3) + 0.6 * expectedF7)) < 1e-12);
  assert.ok(diag0.score < -1.0, '最负资金费标的 Carry 3.0 跨截面 z-score 应显著为负');

  // 迟滞验证：S02 排第 3 名（idx=2 < effHold=4）保留，S07 排倒数第 3（idx=7 >= 10-4）保留
  const hyst = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 5,
    holdRank: 10,
    prevHeldLongs: ['S02USDT'],
    prevHeldShorts: ['S07USDT'],
  });
  assert.ok(hyst.heldLongs.includes('S02USDT'));
  assert.ok(hyst.heldShorts.includes('S07USDT'));

  // 5 币过小池（N < 2*2+2 = 6）安全空仓
  const tiny = computeCarrySleeveWeights({
    items: items.slice(0, 5),
    nowMs,
    k: 3,
    holdRank: 6,
    prevHeldLongs: [],
    prevHeldShorts: [],
  });
  assert.equal(tiny.weights.size, 0);
});

test('V4.5 carry sleeve: 非对称崩盘/死猫跳过滤（阻断极端恐慌做多与滞后追空，保留常规下跌轧空多头）', () => {
  const nowMs = Date.UTC(2026, 6, 10, 0, 0, 0);
  const calmKlines = make4hKlines(190, 100, 0.0003, 0.008);

  // 1) 极端恐慌崩盘币（ret7d < -28%, dd30d < -40%, 低于 EMA120）→ blockLong + blockShort = 'both'
  const panicCrash = makeTailCrashKlines({
    count: 190,
    baseAmp: 0.005,
    tailBars: 42,
    tailDriftPerBar: -0.015, // (1 - 0.015)^42 - 1 ≈ -47%
    tailAmp: 0.005,
    peakHighMultiplier: 1.2,
  });

  // 2) 暴波缩权币（近期 5d 波动率骤升，volEff 立即抬升至 vol5d 降低单币权重）
  const volSpikeCalm = makeTailCrashKlines({
    count: 190,
    baseAmp: 0.004,
    tailBars: 30,
    tailDriftPerBar: -0.001,
    tailAmp: 0.035,
  });

  // 3) 温和下跌币（ret7d ≈ -20%，无 40% 回撤，无极端恐慌）→ 仅 blockShort（防死猫跳追空），允许 Carry Long！
  const gentleDip = makeTailCrashKlines({
    count: 190,
    baseAmp: 0.01,
    tailBars: 42,
    tailDriftPerBar: -0.0053, // ≈ -20%
    tailAmp: 0.01,
  });

  const items = [
    {
      symbol: 'PANICUSDT',
      klines4h: panicCrash,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.0042 }], // 最低费率但崩盘禁多
    },
    {
      symbol: 'SPIKEUSDT',
      klines4h: volSpikeCalm,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.0038 }], // 暴波缩权验证 volEff=vol5d
    },
    {
      symbol: 'DIPOKUSDT',
      klines4h: gentleDip,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.0035 }], // 常规下跌允许做多
    },
    {
      symbol: 'DEADCATUSDT',
      klines4h: gentleDip,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: +0.0042 }], // 最高正费率但已跌>15%禁追空！
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `CALM${String(i).padStart(2, '0')}USDT`,
      klines4h: calmKlines,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: (i - 5.5) * 0.0004 }],
    })),
  ];

  const res = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 3,
    holdRank: 6,
    prevHeldLongs: ['PANICUSDT'], // 即使此前持有，触发崩盘过滤后迟滞也必须剔除！
    prevHeldShorts: ['DEADCATUSDT'], // 即使此前持有，触发死猫跳过滤后也必须剔除！
  });

  const panicDiag = res.diagnostics.find((d) => d.symbol === 'PANICUSDT')!;
  const spikeDiag = res.diagnostics.find((d) => d.symbol === 'SPIKEUSDT')!;
  const dipDiag = res.diagnostics.find((d) => d.symbol === 'DIPOKUSDT')!;
  const deadCatDiag = res.diagnostics.find((d) => d.symbol === 'DEADCATUSDT')!;

  assert.equal(panicDiag.blockedSide, 'both');
  assert.ok(spikeDiag.vol5d !== null && spikeDiag.vol5d > spikeDiag.vol20d * 1.5);
  assert.ok(Math.abs(spikeDiag.volEff - spikeDiag.vol5d!) < 1e-12);
  assert.equal(dipDiag.blockedSide, 'short');
  assert.equal(deadCatDiag.blockedSide, 'short');

  assert.ok(!res.heldLongs.includes('PANICUSDT'), '极端崩盘币不得被选入或保留在多头');
  assert.ok(res.heldLongs.includes('DIPOKUSDT'), '常规 -20% 回撤允许保留 Carry Long 轧空 Alpha');
  assert.ok(!res.heldShorts.includes('DEADCATUSDT'), '已大跌 >15% 标的禁止滞后追空防死猫跳');
  assert.ok(spikeDiag.weight < dipDiag.weight, '近期 5d 突发暴波标的权重应被 volEff 压低');
  assert.equal(res.heldLongs.length, 3);
  assert.equal(res.heldShorts.length, 3);
});

/* -------------------------------------------------------------------------- */
/*  3. Trend 2.0: Continuous Carver EWMAC + Multi-Horizon Donchian + vol20d   */
/* -------------------------------------------------------------------------- */

test('V5 trend sleeve (Trend 3.0): 连续 Carver EWMAC + Donchian + 因果 BTC 0.25 先验 + 缺失优雅退化 + 100% 对称', () => {
  const bull = make4hKlines(380, 100, +0.004, 0.004);
  const bear = make4hKlines(380, 100, -0.004, 0.004);
  const chop = make4hKlines(380, 100, 0, 0.015);
  const tooShort = make4hKlines(179, 100, +0.005, 0.003);

  const res = computeTrendSleeveWeights({
    items: [
      { symbol: 'BTCUSDT', klines4h: bull },
      { symbol: 'ETHUSDT', klines4h: bear },
      { symbol: 'SOLUSDT', klines4h: chop },
      { symbol: 'NEWUSDT', klines4h: tooShort },
    ],
  });

  assert.equal(res.eligibleCount, 3, '不足 180 根 4h K 线的标的必须过滤');
  const btc = res.diagnostics.find((d) => d.symbol === 'BTCUSDT')!;
  const eth = res.diagnostics.find((d) => d.symbol === 'ETHUSDT')!;
  const sol = res.diagnostics.find((d) => d.symbol === 'SOLUSDT')!;

  assert.ok(btc.signal > 0.85 && btc.signal <= 1, `BTC 本身不受先验改写，应近 +1，实际 ${btc.signal}`);
  assert.ok(Math.abs(btc.signal - btc.rawSignal) < 1e-12);
  // ETH 原始信号 ≈ -1，受 BTC (+1) 25% 因果收缩先验影响：0.75 * raw + 0.25 * btc
  assert.ok(Math.abs(eth.signal - (0.75 * eth.rawSignal + 0.25 * btc.rawSignal)) < 1e-12);
  assert.ok(Math.abs(sol.signal - (0.75 * sol.rawSignal + 0.25 * btc.rawSignal)) < 1e-12);
  assert.ok((res.weights.get('BTCUSDT') ?? 0) > 0);
  assert.ok((res.weights.get('ETHUSDT') ?? 0) < 0);

  // BTC 缺失时优雅退化：完全等于 rawSignal，无 NaN/抛错
  const noBtc = computeTrendSleeveWeights({
    items: [
      { symbol: 'ETHUSDT', klines4h: bear },
      { symbol: 'SOLUSDT', klines4h: chop },
    ],
  });
  const ethNoBtc = noBtc.diagnostics.find((d) => d.symbol === 'ETHUSDT')!;
  assert.ok(Math.abs(ethNoBtc.signal - ethNoBtc.rawSignal) < 1e-12);
  assert.ok(ethNoBtc.signal < -0.85);

  // 100% 多空对称（shortMult = 1.00）：完全镜像涨跌应输出相反信号
  const mirrorLong = computeTrendSleeveWeights({ items: [{ symbol: 'ETHUSDT', klines4h: bull }], btcPrior: 0 });
  const mirrorShort = computeTrendSleeveWeights({ items: [{ symbol: 'ETHUSDT', klines4h: bear }], btcPrior: 0 });
  assert.ok((mirrorLong.weights.get('ETHUSDT') ?? 0) > 0);
  assert.ok((mirrorShort.weights.get('ETHUSDT') ?? 0) < 0);

  const expectedMeanAbs = (Math.abs(btc.signal) + Math.abs(eth.signal) + Math.abs(sol.signal)) / 3;
  assert.ok(Math.abs(res.meanAbsSignal - expectedMeanAbs) < 1e-12);

  // 验证 annVol20d 严格用 vol20d 而非 max(vol5d, vol20d)
  const vol20dBtc = computeRealizedVol20d4h(bull)!;
  assert.ok(Math.abs(btc.annVol20d - Math.max(0.25, vol20dBtc * Math.sqrt(2190))) < 1e-12);

  const gross = [...res.weights.values()].reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(gross <= 1.400001);
});

/* -------------------------------------------------------------------------- */
/*  4. CSMOM 5d Sleeve (Sleeve C)                                             */
/* -------------------------------------------------------------------------- */

test('V4.5 CSMOM 5d sleeve: 零跳过 5d 风险调整动量 + 迟滞 + 注水封顶 + 小宇宙自适配', () => {
  // 12 币：M00 强涨 → M11 强跌
  const items = Array.from({ length: 12 }, (_, i) => {
    const drift = (5.5 - i) * 0.0012; // M00 最强涨，M11 最强跌
    return {
      symbol: `M${String(i).padStart(2, '0')}USDT`,
      klines4h: make4hKlines(190, 100, drift, i === 0 ? 0.002 : 0.012), // M00 波动极低，触发注水封顶校验
    };
  });

  // k=5 在 N=12 池下 effK = max(2, min(5, floor(12/4)=3)) = 3, effHold = min(round(7.5)=8, floor(5.4)=5) = 5
  const cold = computeCsmomSleeveWeights({
    items,
    k: 5,
    prevHeldLongs: [],
    prevHeldShorts: [],
  });
  assert.equal(cold.eligibleCount, 12);
  assert.equal(cold.heldLongs.length, 3);
  assert.equal(cold.heldShorts.length, 3);
  assert.deepEqual(cold.heldLongs.sort(), ['M00USDT', 'M01USDT', 'M02USDT']);
  assert.deepEqual(cold.heldShorts.sort(), ['M09USDT', 'M10USDT', 'M11USDT']);

  // 单腿总权 ±0.50（baseGross=1.0），且 M00 虽波动极低但注水封顶在 45% × 0.5 = 0.225
  const sumL = [...cold.weights.values()].filter((w) => w > 0).reduce((a, b) => a + b, 0);
  const sumS = [...cold.weights.values()].filter((w) => w < 0).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumL - 0.5) < 1e-6);
  assert.ok(Math.abs(sumS + 0.5) < 1e-6);
  assert.ok((cold.weights.get('M00USDT') ?? 0) <= 0.225 + 1e-6, 'K=3 注水单腿单币占比不得超过 45%');

  // 迟滞：M04 排第 5 名（idx=4 < effHold=5）应保留在多头；M07 排倒数第 5 名（idx=7 >= 12-5）应保留在空头
  const hyst = computeCsmomSleeveWeights({
    items,
    k: 5,
    prevHeldLongs: ['M04USDT'],
    prevHeldShorts: ['M07USDT'],
  });
  assert.ok(hyst.heldLongs.includes('M04USDT'));
  assert.ok(hyst.heldShorts.includes('M07USDT'));
});

/* -------------------------------------------------------------------------- */
/*  5. Portfolio Risk: Ex-Ante Cov Vol-Targeting + Smooth DD Brake + Regime   */
/* -------------------------------------------------------------------------- */

test('V4.5 portfolioRisk: 事前协方差控波识别对冲抵消 + BTC 净 Beta + 平滑回撤制动 + 观察态姿态', () => {
  const btcBars = make4hKlines(190, 60000, 0.0005, 0.02);
  // 高度同源相关性资产：A 与 B 收益同向，多空等权对冲后组合事前波动率应收敛至底线 0.10
  const klinesMap = new Map<string, Kline[]>([
    ['BTCUSDT', btcBars],
    ['ETHUSDT', btcBars],
  ]);

  const hedged = computeExAntePortfolioVol(
    new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klinesMap,
  );
  assert.ok(Math.abs(hedged.exAnteAnnVol - 0.10) < 1e-9, '完全对冲组合的事前波动率应贴近底线 10%');
  assert.ok(hedged.netBetaToBtc !== null && Math.abs(hedged.netBetaToBtc) < 1e-6);

  const directional = computeExAntePortfolioVol(new Map([['BTCUSDT', +1.0]]), klinesMap);
  assert.ok(directional.exAnteAnnVol > 0.30, '单边 1.0x BTC 事前年化波动率应显著高于 30%');
  assert.equal(directional.netBetaToBtc, 1);

  // 不足 18 根有效棒 → 安全回落 0.25
  const sparse = computeExAntePortfolioVol(
    new Map([['BTCUSDT', +0.5]]),
    new Map([['BTCUSDT', make4hKlines(10, 60000, 0.001, 0.02)]]),
  );
  assert.equal(sparse.exAnteAnnVol, 0.25);
  assert.equal(sparse.netBetaToBtc, null);

  // 平滑回撤制动数学精确校验（adaptive: start=12%, end=26%, floor=0.55）
  const adaptive = PORTFOLIO_QUANT_PROFILES.adaptive;

  // (a) 0% 回撤 + 低波 + 强趋势 signal=0.70 → trending（强趋势驱动）, ddBrake=1.0
  const trendingRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 1200,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.70,
  });
  assert.equal(trendingRes.highWaterEquityUsd, 1200);
  assert.equal(trendingRes.ddBrakeScale, 1.0);
  assert.equal(trendingRes.volTargetScale, adaptive.maxVolScale); // 0.40 / 0.10 = 4.0 -> clamped 1.55
  assert.equal(trendingRes.regime, 'trending');
  assert.equal(trendingRes.regimeLabel, '强趋势驱动');
  assert.equal(trendingRes.drawdownBrakeState, 'normal');

  // (b) 半程回撤（正好处于 ddBrakeStartPct→ddBrakeEndPct 正中点 frac=0.5）→ ddBrakeScale = 1 - 0.5*(1 - 0.55) = 0.775 → 高波防御
  const midDdPct = (adaptive.ddBrakeStartPct + adaptive.ddBrakeEndPct) / 2;
  const midDdRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 1000 * (1 - midDdPct / 100),
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.70,
  });
  assert.ok(Math.abs(midDdRes.ddBrakeScale - 0.775) < 1e-6);
  assert.equal(midDdRes.regime, 'defensive');
  assert.equal(midDdRes.regimeLabel, '高波防御');
  assert.equal(midDdRes.drawdownBrakeState, 'caution');

  // (c) 满载回撤（超过 ddBrakeEndPct 满载）→ ddBrakeScale 锁死在 floor=0.55
  const fullDdRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 1000 * (1 - (adaptive.ddBrakeEndPct + 4) / 100),
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.30,
  });
  assert.ok(Math.abs(fullDdRes.ddBrakeScale - 0.55) < 1e-6);
  assert.equal(fullDdRes.drawdownBrakeState, 'defensive');

  // (d) 温和波动 + 低趋势信号（0.25）→ range_carry（震荡套利收息）；中趋势信号（0.48）→ balanced_growth
  const rangeRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 1000,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.25,
  });
  assert.equal(rangeRes.regime, 'range_carry');
  assert.equal(rangeRes.regimeLabel, '震荡套利收息');

  const balRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 1000,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.48,
  });
  assert.equal(balRes.regime, 'balanced_growth');
  assert.equal(balRes.regimeLabel, '均衡复合增长');
});

/* -------------------------------------------------------------------------- */
/*  6. Rebalancer V4.5: 3-Sleeve Netting + Vol-Adaptive SL + Maker-First      */
/* -------------------------------------------------------------------------- */

test('V4.5 rebalancer: 波动自适应止损 16%-24% + 安全逐仓杠杆降档 + 3引擎轧差 + Maker-First 分级策略', () => {
  // 校验波动自适应止损与安全杠杆边界
  assert.equal(computeVolAdaptiveStopPct(0.03, TEST_PROFILE), 16); // 4*3% = 12% -> clamp 16%
  assert.equal(computeVolAdaptiveStopPct(0.045, TEST_PROFILE), 18); // 4*4.5% = 18%
  assert.equal(computeVolAdaptiveStopPct(null, TEST_PROFILE), 18); // fallback 0.045 -> 18%
  assert.equal(computeVolAdaptiveStopPct(0.055, TEST_PROFILE), 22); // 4*5.5% = 22%
  assert.equal(computeVolAdaptiveStopPct(0.075, TEST_PROFILE), 24); // 4*7.5% = 30% -> clamp 24%

  assert.equal(computeSafeIsolatedLeverage(16, 3, 3, 50), 3);
  assert.equal(computeSafeIsolatedLeverage(22, 3, 3, 50), 3); // floor(100 / 32.9) = 3
  assert.equal(computeSafeIsolatedLeverage(23, 3, 3, 50), 2); // floor(100 / 34.35) = 2
  assert.equal(computeSafeIsolatedLeverage(24, 3, 3, 50), 2); // floor(100 / 35.8) = 2

  const trendWeights = new Map<string, number>([
    ['ETHUSDT', +0.40], // 0.40 * 0.60 = +0.24
    ['SOLUSDT', -0.40], // -0.40 * 0.60 = -0.24 (新开空，高波 dailyVol=0.07 → SL 24%, lev 2x)
    ['XRPUSDT', +0.40], // +0.24 (与现有空仓冲突 → 反手)
  ]);
  const carryWeights = new Map<string, number>([
    ['ETHUSDT', -0.30], // -0.30 * 0.80 = -0.24 → 与 Trend +0.24 完全内部抵消，省 $480 换手！
    ['DOGEUSDT', +0.30], // +0.24 (已有 230U 在死区内 → hold)
  ]);
  const csmomWeights = new Map<string, number>([
    ['AVAXUSDT', +0.50], // +0.15 (已有 80U → 加仓 V4_ADD)
    ['ADAUSDT', +0.40], // +0.12 (已有 250U → 减仓 V4_REDUCE)
    ['LINKUSDT', +0.07], // +0.021 → 21U，设 minNotional=20 满足 20 <= 21 < 23 → 触发 V4_CLOSE_DUST（强制 market）
  ]);

  const openPositions: PositionView[] = [
    makeOpenPosition({ symbol: 'DOGEUSDT', side: 'long', quantity: 2300, entryPrice: 0.1, markPrice: 0.1, notional: 230 }),
    makeOpenPosition({ symbol: 'XRPUSDT', side: 'short', quantity: 200, entryPrice: 1.0, markPrice: 1.0, notional: 200 }),
    makeOpenPosition({ symbol: 'AVAXUSDT', side: 'long', quantity: 4, entryPrice: 20, markPrice: 20, notional: 80 }),
    makeOpenPosition({ symbol: 'ADAUSDT', side: 'long', quantity: 500, entryPrice: 0.5, markPrice: 0.5, notional: 250 }),
    makeOpenPosition({ symbol: 'LINKUSDT', side: 'long', quantity: 5, entryPrice: 10, markPrice: 10, notional: 50 }),
    makeOpenPosition({ symbol: 'OLDUSDT', side: 'long', quantity: 100, entryPrice: 1, markPrice: 1, notional: 100 }), // 移出组合 → V4_REBALANCE 非反手平仓
  ];

  const prices: Record<string, number> = {
    ETHUSDT: 2500,
    SOLUSDT: 100,
    XRPUSDT: 1.0,
    DOGEUSDT: 0.1,
    AVAXUSDT: 20,
    ADAUSDT: 0.5,
    LINKUSDT: 10,
    OLDUSDT: 1,
  };
  const dailyVols: Record<string, number> = {
    SOLUSDT: 0.07, // 28% -> clamp 24%, lev 2x
    XRPUSDT: 0.03, // 12% -> clamp 16%, lev 3x
  };

  const plan = buildV4RebalancePlan({
    cycleNumber: 12,
    equityUsd: 1000,
    profile: TEST_PROFILE,
    maxPositions: 16,
    trendWeights,
    carryWeights,
    csmomWeights,
    effectiveRiskScale: 1.0,
    dailyVolOf: (s) => dailyVols[s] ?? null,
    openPositions,
    markPriceOf: (s) => prices[s] ?? null,
    minNotionalOf: (s) => (s === 'LINKUSDT' ? 20 : 10),
    trendRefreshed: true,
    carryRefreshed: true,
    csmomRefreshed: true,
    regimeLabel: '均衡复合增长',
  });

  // 1) ETHUSDT 完全轧差免开仓，netOffsetTotalUsd 必须计入 $480
  assert.equal(plan.entryDecisions.find((d) => d.symbol === 'ETHUSDT'), undefined);
  assert.ok(plan.summary.netOffsetTotalUsd >= 479.9, `应统计内部净额轧差省换手 $480，实际 ${plan.summary.netOffsetTotalUsd}`);

  // 2) SOLUSDT 高波新开空：stopPct = 24%, stopLoss = 124, leverage = 2x, maker_first
  const solOpen = plan.entryDecisions.find((d) => d.symbol === 'SOLUSDT')!;
  assert.equal(solOpen.action, 'open_short');
  assert.equal(solOpen.leverage, 2);
  assert.equal(solOpen.stopLoss, 124);
  assert.equal(solOpen.takeProfit, null);
  assert.equal(solOpen.executionPolicy, 'maker_first');

  // 3) XRPUSDT 反手：先平强制 market，后开 maker_first，低波 stopPct = 16% -> stopLoss = 0.84, lev = 3x
  const xrpClose = plan.exitDecisions.find((d) => d.symbol === 'XRPUSDT')!;
  const xrpOpen = plan.entryDecisions.find((d) => d.symbol === 'XRPUSDT')!;
  assert.equal(xrpClose.setupScoreBasis, 'V4_FLIP_CLOSE');
  assert.equal(xrpClose.executionPolicy, 'market');
  assert.equal(xrpOpen.setupScoreBasis, 'V4_FLIP_OPEN');
  assert.equal(xrpOpen.executionPolicy, 'maker_first');
  assert.equal(xrpOpen.leverage, 3);
  assert.ok(Math.abs((xrpOpen.stopLoss ?? 0) - 0.84) < 1e-6);

  // 4) AVAXUSDT 加仓、ADAUSDT 减仓、OLDUSDT 例行平仓均标注 maker_first
  assert.equal(plan.entryDecisions.find((d) => d.symbol === 'AVAXUSDT')?.executionPolicy, 'maker_first');
  assert.equal(plan.exitDecisions.find((d) => d.symbol === 'ADAUSDT')?.executionPolicy, 'maker_first');
  const oldClose = plan.exitDecisions.find((d) => d.symbol === 'OLDUSDT')!;
  assert.equal(oldClose.setupScoreBasis, 'V4_REBALANCE');
  assert.equal(oldClose.executionPolicy, 'maker_first');

  // 5) LINKUSDT 防尘仓整平必须强制 market
  const linkClose = plan.exitDecisions.find((d) => d.symbol === 'LINKUSDT')!;
  assert.equal(linkClose.setupScoreBasis, 'V4_CLOSE_DUST');
  assert.equal(linkClose.executionPolicy, 'market');

  // 6) DOGEUSDT 在 25% 死区内静默 hold
  assert.equal(plan.holdDecisions.find((d) => d.symbol === 'DOGEUSDT')?.action, 'hold');

  // 7) effectiveRiskScale = 0.5 严格缩放所有目标仓位名义
  const scaledHalf = buildV4RebalancePlan({
    cycleNumber: 13,
    equityUsd: 1000,
    profile: { ...TEST_PROFILE, makerFirstEnabled: false },
    maxPositions: 16,
    trendWeights: new Map([['SOLUSDT', -0.40]]),
    carryWeights: new Map(),
    effectiveRiskScale: 0.5,
    openPositions: [],
    markPriceOf: () => 100,
    minNotionalOf: () => 10,
  });
  const halfOpen = scaledHalf.entryDecisions.find((d) => d.symbol === 'SOLUSDT')!;
  assert.equal(halfOpen.positionSizeUsd, 120); // 0.40 * 0.60 * 0.5 * 1000 = 120
  assert.equal(halfOpen.executionPolicy, 'market', '关闭 makerFirstEnabled 时非紧急单应回退 market');
});

/* -------------------------------------------------------------------------- */
/*  7. StateStore V2: backward-compatible V1 -> V2 read + full V2 round-trip  */
/* -------------------------------------------------------------------------- */

test('V5 stateStore V3: 100% 向后兼容存量 v1 与 v2 SQLite 行并完整读写 v3/adaptive 状态', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v4-state-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const traderId = 7701;
    clearV4PortfolioState(traderId);

    // 1) 模拟线上存量 v1 JSON 落库行 -> 升级读出 v3
    settings.set(
      `v4_portfolio_state:${traderId}`,
      JSON.stringify({
        version: 1,
        lastTrendRebalanceMs: 1_700_000_000_000,
        lastCarryRebalanceMs: 1_699_900_000_000,
        lastAppliedProfile: 'balanced',
        heldCarryLongs: ['DOGEUSDT', 'ADAUSDT'],
        heldCarryShorts: ['SOLUSDT', 'XRPUSDT'],
        cachedTrendWeights: { BTCUSDT: 0.25 },
        cachedCarryWeights: { DOGEUSDT: 0.3, SOLUSDT: -0.3 },
        lastUpdatedAt: '2026-06-01T00:00:00.000Z',
      }),
    );

    const upgradedFromV1 = readV4PortfolioState(traderId);
    assert.equal(upgradedFromV1.version, 3);
    assert.equal(upgradedFromV1.lastAppliedProfile, 'balanced');
    assert.equal(upgradedFromV1.lastTrendRebalanceMs, 1_700_000_000_000);
    assert.deepEqual(upgradedFromV1.heldCarryLongs, ['DOGEUSDT', 'ADAUSDT']);
    assert.equal(upgradedFromV1.lastCsmomRebalanceMs, 0);
    assert.equal(upgradedFromV1.lastFlowAttnRebalanceMs, 0);
    assert.deepEqual(upgradedFromV1.heldCsmomLongs, []);
    assert.deepEqual(upgradedFromV1.heldTbfaLongs, []);
    assert.deepEqual(upgradedFromV1.heldTbfaShorts, []);
    assert.deepEqual(upgradedFromV1.cachedCsmomWeights, {});
    assert.deepEqual(upgradedFromV1.cachedFlowAttnWeights, {});
    assert.deepEqual(upgradedFromV1.prevCarryTrancheWeights, {});
    assert.deepEqual(upgradedFromV1.prevEngineEWeights, {});
    assert.equal(upgradedFromV1.crisisClampActive, false);
    assert.equal(upgradedFromV1.urgentMarketNotionalUsd, 0);
    assert.equal(upgradedFromV1.regimeSnapshot, null);
    assert.equal(upgradedFromV1.drawdownState, null);
    assert.equal(upgradedFromV1.executionStats.totalOrders, 0);
    assert.deepEqual(upgradedFromV1.skippedByMinNotional, []);

    // 2) 模拟存量 v2 JSON 落库行 -> 升级读出 v3 且保留全部 v2 字段
    settings.set(
      `v4_portfolio_state:${traderId}`,
      JSON.stringify({
        version: 2,
        lastTrendRebalanceMs: 1_700_010_000_000,
        lastCarryRebalanceMs: 1_700_005_000_000,
        lastCsmomRebalanceMs: 1_700_010_000_000,
        lastAppliedProfile: 'adaptive',
        heldCarryLongs: ['DOGEUSDT'],
        heldCarryShorts: ['SOLUSDT'],
        heldCsmomLongs: ['SUIUSDT'],
        heldCsmomShorts: ['LTCUSDT'],
        cachedTrendWeights: { BTCUSDT: 0.2 },
        cachedCarryWeights: { DOGEUSDT: 0.3, SOLUSDT: -0.3 },
        cachedCsmomWeights: { SUIUSDT: 0.5, LTCUSDT: -0.5 },
        regimeSnapshot: {
          regime: 'trending',
          regimeLabel: '强趋势驱动',
          postureSummary: '主流趋势一致',
          meanAbsTrendSignal: 0.68,
          realizedVolPct: 34.5,
          targetVolPct: 40,
          volScale: 1.16,
          netBetaToBtc: 0.42,
          computedAtMs: 1_700_010_000_000,
        },
        drawdownState: {
          highWaterEquityUsd: 1500,
          currentDrawdownPct: 4.2,
          brakeState: 'normal',
          brakeScale: 1.0,
          brakeLabel: '正常 100%',
          updatedAtMs: 1_700_010_000_000,
        },
        executionStats: {
          totalOrders: 10,
          makerFills: 8,
          makerPartialFills: 0,
          takerFallbacks: 2,
          urgentMarketOrders: 1,
          makerNotionalUsd: 800,
          takerNotionalUsd: 200,
          estimatedFeeSavedUsd: 1.2,
          lastRebalanceMakerPct: 80,
          updatedAtMs: 1_700_010_000_000,
        },
        skippedByMinNotional: ['BTCUSDT'],
        lastUpdatedAt: '2026-06-02T00:00:00.000Z',
      }),
    );

    const upgradedFromV2 = readV4PortfolioState(traderId);
    assert.equal(upgradedFromV2.version, 3);
    assert.equal(upgradedFromV2.lastAppliedProfile, 'adaptive');
    assert.deepEqual(upgradedFromV2.heldCsmomLongs, ['SUIUSDT']);
    assert.equal(upgradedFromV2.lastFlowAttnRebalanceMs, 0);
    assert.deepEqual(upgradedFromV2.cachedFlowAttnWeights, {});
    assert.equal(upgradedFromV2.crisisClampActive, false);
    assert.equal(upgradedFromV2.urgentMarketNotionalUsd, 0);

    // 3) 写入完整 V3 状态并回读校验
    writeV4PortfolioState(traderId, {
      ...upgradedFromV2,
      version: 3,
      lastFlowAttnRebalanceMs: 1_700_050_000_000,
      heldTbfaLongs: ['AVAXUSDT', 'LINKUSDT'],
      heldTbfaShorts: ['ADAUSDT', 'XRPUSDT'],
      cachedFlowAttnWeights: { AVAXUSDT: 0.25, ADAUSDT: -0.25 },
      prevCarryTrancheWeights: { DOGEUSDT: 0.6, SOLUSDT: -0.6 },
      prevEngineEWeights: { LINKUSDT: 0.5, XRPUSDT: -0.5 },
      crisisClampActive: true,
      urgentMarketNotionalUsd: 245.5,
      regimeSnapshot: {
        regime: 'defensive',
        regimeLabel: '危机防御',
        postureSummary: '触发危机反向 Beta 钳制',
        meanAbsTrendSignal: 0.68,
        realizedVolPct: 38.2,
        targetVolPct: 40,
        volScale: 1.16,
        dirVolScale: 0.72,
        neutVolScale: 1.54,
        crisisBetaClampActive: true,
        crisisBetaClampScale: 0.45,
        corr72h: 0.81,
        netBetaToBtc: 0.12,
        computedAtMs: 1_700_050_000_000,
      },
      executionStats: {
        ...emptyV4ExecutionStats(),
        totalOrders: 12,
        makerFills: 9,
        takerFallbacks: 3,
        urgentMarketNotionalUsd: 245.5,
        estimatedFeeSavedUsd: 1.85,
        lastRebalanceMakerPct: 75,
        updatedAtMs: 1_700_050_000_000,
      },
      lastUpdatedAt: '2026-06-03T00:00:00.000Z',
    });

    const roundTrip = readV4PortfolioState(traderId);
    assert.equal(roundTrip.version, 3);
    assert.equal(roundTrip.lastAppliedProfile, 'adaptive');
    assert.equal(roundTrip.lastFlowAttnRebalanceMs, 1_700_050_000_000);
    assert.deepEqual(roundTrip.heldTbfaLongs, ['AVAXUSDT', 'LINKUSDT']);
    assert.deepEqual(roundTrip.heldTbfaShorts, ['ADAUSDT', 'XRPUSDT']);
    assert.deepEqual(roundTrip.cachedFlowAttnWeights, { AVAXUSDT: 0.25, ADAUSDT: -0.25 });
    assert.deepEqual(roundTrip.prevCarryTrancheWeights, { DOGEUSDT: 0.6, SOLUSDT: -0.6 });
    assert.deepEqual(roundTrip.prevEngineEWeights, { LINKUSDT: 0.5, XRPUSDT: -0.5 });
    assert.equal(roundTrip.crisisClampActive, true);
    assert.equal(roundTrip.urgentMarketNotionalUsd, 245.5);
    assert.equal(roundTrip.executionStats.urgentMarketNotionalUsd, 245.5);
    assert.equal(roundTrip.regimeSnapshot?.dirVolScale, 0.72);
    assert.equal(roundTrip.regimeSnapshot?.neutVolScale, 1.54);
    assert.equal(roundTrip.regimeSnapshot?.crisisBetaClampActive, true);
    assert.equal(roundTrip.regimeSnapshot?.crisisBetaClampScale, 0.45);
    assert.equal(roundTrip.regimeSnapshot?.corr72h, 0.81);
    assert.equal(roundTrip.drawdownState?.highWaterEquityUsd, 1500);
    assert.equal(roundTrip.executionStats.makerFills, 9);
    assert.equal(roundTrip.executionStats.estimatedFeeSavedUsd, 1.85);
    assert.deepEqual(roundTrip.skippedByMinNotional, ['BTCUSDT']);
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/*  8. Shared Market Data Cache: exchange isolation + single-flight + TTL     */
/* -------------------------------------------------------------------------- */

test('V4.5 marketDataCache: 边界对齐 TTL + 交易所隔离 + 并发单飞去重 + NODE_TEST_CONTEXT 默认绕过', async () => {
  clearV4MarketCacheForTest();
  try {
    // 4h 边界对齐：03:50:00 UTC → 04:00:15 UTC（10m15s）；00:05:00 UTC → 封顶 45m（00:50:00 UTC）
    const tNear4h = Date.UTC(2026, 5, 1, 3, 50, 0);
    assert.equal(computeNext4hCacheExpiryMs(tNear4h), Date.UTC(2026, 5, 1, 4, 0, 15));
    const tFar4h = Date.UTC(2026, 5, 1, 0, 5, 0);
    assert.equal(computeNext4hCacheExpiryMs(tFar4h), tFar4h + 45 * 60_000);

    // 1h :00:08 边界对齐：08:00:02 → 08:00:08（不锁死旧费率）；08:00:10 → 封顶 45m
    const tBeforeSettle = Date.UTC(2026, 5, 1, 8, 0, 2);
    assert.equal(computeNext1hFundingCacheExpiryMs(tBeforeSettle), Date.UTC(2026, 5, 1, 8, 0, 8));
    const tAfterSettle = Date.UTC(2026, 5, 1, 8, 0, 10);
    assert.equal(computeNext1hFundingCacheExpiryMs(tAfterSettle), tAfterSettle + 45 * 60_000);

    let binanceTickerCalls = 0;
    let gateTickerCalls = 0;
    let binanceKlineCalls = 0;
    let binanceFundingCalls = 0;
    let binancePremiumCalls = 0;

    const makeMockMarket = (tag: 'binance' | 'gate'): FundingHistoryCapableMarket =>
      ({
        ticker24h: async () => {
          await new Promise((r) => setTimeout(r, 15));
          if (tag === 'binance') binanceTickerCalls += 1;
          else gateTickerCalls += 1;
          return [{ symbol: tag === 'binance' ? 'BTCUSDT' : 'GATEBTCUSDT', quoteVolume: '100000000', lastPrice: '80000' }] as Awaited<ReturnType<MarketPort['ticker24h']>>;
        },
        premiumIndex: async () => {
          binancePremiumCalls += 1;
          return [{ symbol: 'BTCUSDT', markPrice: '80000', indexPrice: '80000', lastFundingRate: '0.0001', nextFundingTime: 0, interestRate: '0', time: 0 }];
        },
        fetchClosedKlines: async () => {
          await new Promise((r) => setTimeout(r, 10));
          binanceKlineCalls += 1;
          return make4hKlines(190, 100, 0.001, 0.01);
        },
        fundingRateHistory: async () => {
          binanceFundingCalls += 1;
          return [{ fundingTime: tBeforeSettle - 3_600_000, fundingRate: 0.0002 }];
        },
      }) as unknown as FundingHistoryCapableMarket;

    const binanceMarket = makeMockMarket('binance');
    const gateMarket = makeMockMarket('gate');

    // 5 路并发单飞：binance 与 gate 严格按交易所隔离，各只打 1 次底层请求
    const [b1, b2, b3, g1] = await Promise.all([
      fetchTicker24hShared(binanceMarket, 'binance', { nowMs: tAfterSettle, forceCacheInTest: true }),
      fetchTicker24hShared(binanceMarket, 'binance', { nowMs: tAfterSettle, forceCacheInTest: true }),
      fetchTicker24hShared(binanceMarket, 'BINANCE', { nowMs: tAfterSettle, forceCacheInTest: true }),
      fetchTicker24hShared(gateMarket, 'gate', { nowMs: tAfterSettle, forceCacheInTest: true }),
    ]);
    assert.equal(binanceTickerCalls, 1);
    assert.equal(gateTickerCalls, 1);
    assert.equal(b1[0]?.symbol, 'BTCUSDT');
    assert.equal(b2[0]?.symbol, 'BTCUSDT');
    assert.equal(b3[0]?.symbol, 'BTCUSDT');
    assert.equal(g1[0]?.symbol, 'GATEBTCUSDT');

    // 缓存命中 + 过期失效
    await fetchPremiumIndexShared(binanceMarket, 'binance', { nowMs: tAfterSettle, forceCacheInTest: true });
    await fetchPremiumIndexShared(binanceMarket, 'binance', { nowMs: tAfterSettle + 30_000, forceCacheInTest: true });
    assert.equal(binancePremiumCalls, 1);
    await fetchPremiumIndexShared(binanceMarket, 'binance', { nowMs: tAfterSettle + 61_000, forceCacheInTest: true });
    assert.equal(binancePremiumCalls, 2);

    // 4h K 线单飞 + 跨 4h 边界自动失效
    await Promise.all([
      fetch4hKlinesShared(binanceMarket, 'binance', 'BTCUSDT', { nowMs: tNear4h, forceCacheInTest: true }),
      fetch4hKlinesShared(binanceMarket, 'binance', 'BTCUSDT', { nowMs: tNear4h, forceCacheInTest: true }),
    ]);
    assert.equal(binanceKlineCalls, 1);
    await fetch4hKlinesShared(binanceMarket, 'binance', 'BTCUSDT', { nowMs: Date.UTC(2026, 5, 1, 4, 0, 20), forceCacheInTest: true });
    assert.equal(binanceKlineCalls, 2);

    // 资金费缓存 + 跨整点 :00:08 失效
    await fetch7dFundingShared(binanceMarket, 'binance', 'BTCUSDT', { nowMs: tBeforeSettle, forceCacheInTest: true });
    await fetch7dFundingShared(binanceMarket, 'binance', 'BTCUSDT', { nowMs: tBeforeSettle + 3_000, forceCacheInTest: true });
    assert.equal(binanceFundingCalls, 1);
    await fetch7dFundingShared(binanceMarket, 'binance', 'BTCUSDT', { nowMs: tAfterSettle, forceCacheInTest: true });
    assert.equal(binanceFundingCalls, 2);

    // NODE_TEST_CONTEXT 默认绕过缓存（不传 forceCacheInTest）
    await fetchTicker24hShared(binanceMarket, 'binance', { nowMs: tAfterSettle });
    await fetchTicker24hShared(binanceMarket, 'binance', { nowMs: tAfterSettle });
    assert.equal(binanceTickerCalls, 3);
  } finally {
    clearV4MarketCacheForTest();
  }
});

/* -------------------------------------------------------------------------- */
/*  9. Live Funding Accrual: 0ms sync + zero double-count boundary invariant  */
/* -------------------------------------------------------------------------- */

test('V4.5 fundingAccrual: 0ms 同步读取 + 平仓边界零重复计账守恒 + 日均收息估算', async () => {
  clearV4OpenFundingCacheForTest();
  try {
    const openedAtMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    const t1 = Date.UTC(2026, 5, 1, 8, 0, 0);
    const t2 = Date.UTC(2026, 5, 1, 16, 0, 0);
    const closeMs = Date.UTC(2026, 5, 1, 18, 0, 0);

    const history = [
      { fundingTime: openedAtMs, fundingRate: 0.005 }, // 左开边界：开仓时刻结算不计入
      { fundingTime: t1, fundingRate: 0.001 }, // +0.1%：空头收 +$1.0，多头付 -$1.0
      { fundingTime: t2, fundingRate: -0.0005 }, // -0.05%：空头付 -$0.5，多头收 +$0.5
    ];

    let fetchCount = 0;
    const market = {
      fundingRateHistory: async () => {
        fetchCount += 1;
        return history;
      },
    } as unknown as FundingHistoryCapableMarket;

    const openPositions = [
      {
        symbol: 'ETHUSDT',
        side: 'short',
        quantity: 1,
        entry_price: 1000, // 名义 1000U
        opened_at: new Date(openedAtMs).toISOString(),
      },
      {
        symbol: 'SOLUSDT',
        side: 'long',
        quantity: 10,
        entryPrice: 100, // 名义 1000U（同时测试 camelCase 与 snake_case）
        openedAt: new Date(openedAtMs).toISOString(),
      },
    ];

    // 冷缓存 0ms 同步读：不抛错，不阻塞，标记 missingSymbols
    const cold = computeOpenAccruedFundingSync({
      exchangeKey: 'binance',
      positions: openPositions,
      nowMs: closeMs,
    });
    assert.equal(cold.totalAccruedUsd, 0);
    assert.equal(cold.source, 'estimated');
    assert.deepEqual(cold.missingSymbols, ['ETHUSDT', 'SOLUSDT']);

    // 异步预热（单飞去重 + 命中缓存）
    const warm = await warmOpenFundingHistory({
      exchangeKey: 'binance',
      market,
      symbols: ['ETHUSDT', 'SOLUSDT', 'ETHUSDT'],
      oldestOpenedAtMs: openedAtMs,
      nowMs: closeMs,
    });
    assert.equal(warm.warmed, 2);
    assert.equal(warm.failed, 0);
    assert.equal(fetchCount, 2);

    // 0ms 同步精准读取：ETH 空头收 (+1.0 - 0.5 = +$0.5)，SOL 多头付 (-1.0 + 0.5 = -$0.5)
    const synced = computeOpenAccruedFundingSync({
      exchangeKey: 'binance',
      positions: openPositions,
      nowMs: closeMs,
    });
    assert.equal(synced.source, 'exact_history');
    assert.equal(synced.totalSettlements, 4);
    assert.ok(Math.abs((synced.bySymbol.get('ETHUSDT') ?? 0) - 0.5) < 1e-9);
    assert.ok(Math.abs((synced.bySymbol.get('SOLUSDT') ?? 0) + 0.5) < 1e-9);
    assert.ok(Math.abs(synced.totalAccruedUsd) < 1e-9);

    // 交易所隔离：gate 未预热，不得读到 binance 缓存
    const gateView = computeOpenAccruedFundingSync({
      exchangeKey: 'gate',
      positions: [openPositions[0]!],
      nowMs: closeMs,
    });
    assert.equal(gateView.source, 'estimated');
    assert.equal(gateView.totalAccruedUsd, 0);

    // 零重复计账平仓边界守恒证明：
    // 平仓前：realized = 0, openAccrued(ETH short) = +$0.50 -> 合计 = +$0.50
    const beforeClose = computeOpenAccruedFundingSync({
      exchangeKey: 'binance',
      positions: [openPositions[0]!],
      nowMs: closeMs - 1,
    }).totalAccruedUsd;
    // 平仓瞬间：closeBooking 按同源 sumActualPaperFundingFee 入账 realized，同时 ETH 移出 open 列表
    const bookedAtClose = sumActualPaperFundingFee({
      side: 'short',
      notional: 1000,
      openedAt: new Date(openedAtMs).toISOString(),
      closedAt: new Date(closeMs).toISOString(),
      history,
    }).fundingFee;
    const afterCloseOpen = computeOpenAccruedFundingSync({
      exchangeKey: 'binance',
      positions: [],
      nowMs: closeMs,
    }).totalAccruedUsd;
    assert.ok(Math.abs(beforeClose - (bookedAtClose + afterCloseOpen)) < 1e-12, '平仓边界前后总净值必须严格连续零双计');

    // 日均资金费估算：ETH 空头(1000U, +0.0005) 日收 +$1.50；SOL 多头(1000U, -0.0002) 日收 +$0.60 → 合计 +$2.10/天
    const daily = estimateDailyFundingUsd(
      openPositions,
      new Map([
        ['ETHUSDT', 0.0005],
        ['SOLUSDT', -0.0002],
      ]),
    );
    assert.ok(Math.abs(daily - 2.1) < 1e-9);
  } finally {
    clearV4OpenFundingCacheForTest();
  }
});


/* -------------------------------------------------------------------------- */
/*  10. V5 Carry 3.0: Funding Sharpe + 24h Continuous Overlapping Tranche     */
/* -------------------------------------------------------------------------- */

test('V5 Carry 3.0: Funding Sharpe 区分稳定粘性费率与脉冲噪音 + 24h 连续重叠分批 EMA 平滑与止损清零', () => {
  const nowMs = Date.UTC(2026, 6, 15, 0, 0, 0);
  const klines = make4hKlines(190, 100, 0.0002, 0.01);

  // 构造 21 笔 7d 资金费：STICKY 稳定持续正费率 vs NOISY 同等累计费率但高方差脉冲
  const stickyFunding = Array.from({ length: 21 }, (_, idx) => ({
    fundingTime: nowMs - (idx + 1) * 8 * 3_600_000,
    fundingRate: 0.0005, // sum = +0.0105, std ≈ 0
  }));
  const noisyFunding = Array.from({ length: 21 }, (_, idx) => ({
    fundingTime: nowMs - (idx + 1) * 8 * 3_600_000,
    fundingRate: idx === 0 ? 0.0105 : idx % 2 === 0 ? 0.002 : -0.002, // high std!
  }));

  const items = [
    { symbol: 'STICKYUSDT', klines4h: klines, fundingHistory: stickyFunding },
    { symbol: 'NOISYUSDT', klines4h: klines, fundingHistory: noisyFunding },
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `C${String(i).padStart(2, '0')}USDT`,
      klines4h: klines,
      fundingHistory: Array.from({ length: 21 }, (_, j) => ({
        fundingTime: nowMs - (j + 1) * 8 * 3_600_000,
        fundingRate: (i - 5.5) * 0.00012,
      })),
    })),
  ];

  // 1) Carry 3.0 fSharpe 应给 STICKYUSDT 远高于同均值高波动 NOISYUSDT 的综合得分
  const cold = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 5,
    holdRank: 10,
    prevHeldLongs: [],
    prevHeldShorts: [],
    continuous: true,
    trancheAlpha: 0.35,
  });
  const dSticky = cold.diagnostics.find((d) => d.symbol === 'STICKYUSDT')!;
  const dNoisy = cold.diagnostics.find((d) => d.symbol === 'NOISYUSDT')!;
  assert.ok(dSticky.fSharpe > dNoisy.fSharpe * 2, '稳定粘性费率 fSharpe 应显著高于脉冲噪音费率');
  assert.ok(dSticky.score > dNoisy.score, 'Carry 3.0 综合得分应优先做空稳定粘性高费率标的');
  const coldGross = [...cold.weights.values()].reduce((a, w) => a + Math.abs(w), 0);
  assert.ok(Math.abs(coldGross - 1.2) < 1e-6, '连续模式基础总杠杆须精确等于 baseGross = 1.2');

  // 2) 24h 重叠分批 EMA 平滑（trancheAlpha = 0.35）：保留前序分批延续性，并立即清零已止损标的
  const prevTranche = new Map<string, number>([
    ['C00USDT', +0.40],
    ['C01USDT', +0.20],
    ['STOPPEDUSDT', +0.30], // 不在池中或已止损须被剔除
    ['STICKYUSDT', -0.40],
    ['C11USDT', -0.20],
  ]);
  const smoothed = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 5,
    holdRank: 10,
    prevHeldLongs: [],
    prevHeldShorts: [],
    continuous: true,
    prevTrancheWeights: prevTranche,
    trancheAlpha: 0.35,
    stoppedSymbols: new Set(['C00USDT']),
  });
  assert.equal(smoothed.weights.get('C00USDT'), undefined, '同周期已止损标的在 EMA 分批中必须强制清零');
  assert.ok((smoothed.weights.get('STICKYUSDT') ?? 0) < 0, '未止损原分批标的应平滑延续');
  const smGross = [...smoothed.weights.values()].reduce((a, w) => a + Math.abs(w), 0);
  assert.ok(Math.abs(smGross - 1.2) < 1e-6, 'EMA 分批重归一后总杠杆须精确等于 baseGross = 1.2');
});

/* -------------------------------------------------------------------------- */
/*  11. V5 Sleeve D (flowAttnSleeve): TBFA-48/72 + Engine E Beta-Zero         */
/* -------------------------------------------------------------------------- */

test('V5 Sleeve D (flowAttnSleeve): TBFA-48/72 纯订单流加速 + Engine E 因果 Beta=0 + 50/50 融合与缺字段兜底', () => {
  // 构造 16 币：按索引递增构造不同的近期 48h/72h takerBuyQuote 加速与上行成交量激增/波幅扩张
  const btcBars = make4hKlines(200, 50_000, 0.0005, 0.015, 10_000_000);
  const items = [
    { symbol: 'BTCUSDT', klines4h: btcBars },
    ...Array.from({ length: 15 }, (_, idx) => {
      const betaFactor = 0.6 + (idx % 5) * 0.35; // 构造不同 BTC Beta（0.6 .. 2.0）
      const out: Kline[] = [];
      let px = 100;
      const baseMs = Date.UTC(2026, 0, 1);
      for (let i = 0; i < 200; i += 1) {
        const btcPrev = i > 0 ? btcBars[i - 1]!.close : btcBars[0]!.close;
        const btcRet = i > 0 ? Math.log(btcBars[i]!.close / btcPrev) : 0;
        const isRecent5d = i >= 170;
        const isRecent72h = i >= 182;
        // 高索引币种近期上行放量 + 波动扩张 + takerBuyQuote 飙升；低索引币种近期萎缩
        const idioAmp = isRecent5d ? 0.003 + (idx / 14) * 0.018 : 0.008;
        const idioRet = Math.sin(i * 1.1 + idx) * idioAmp + (isRecent5d ? (idx - 7) * 0.0004 : 0);
        const open = px;
        const close = Math.max(0.01, open * Math.exp(betaFactor * btcRet + idioRet));
        const high = Math.max(open, close) * 1.005;
        const low = Math.min(open, close) * 0.995;
        const qVolMult = isRecent5d && close > open ? 0.3 + (idx / 14) * 3.5 : 1.0;
        const tbqMult = isRecent72h ? 0.25 + (idx / 14) * 3.5 : 1.0;
        out.push({
          openTime: baseMs + i * 4 * 3_600_000,
          closeTime: baseMs + (i + 1) * 4 * 3_600_000 - 1,
          open,
          high,
          low,
          close,
          volume: 1000,
          quoteVolume: 1_000_000 * qVolMult,
          trades: 100,
          takerBuyBase: 500,
          takerBuyQuote: 500_000 * tbqMult,
        });
        px = close;
      }
      return { symbol: `F${String(idx).padStart(2, '0')}USDT`, klines4h: out };
    }),
  ];

  // 1) TBFA-48/72 验证：纯 takerBuyQuote 排序 + 2.5x 迟滞 + 多空各 0.50
  const tbfa = computeTbfaSleeveWeights({ items, k: 4, prevHeldLongs: [], prevHeldShorts: [] });
  assert.equal(tbfa.eligibleCount, 16);
  assert.equal(tbfa.heldLongs.length, 4);
  assert.equal(tbfa.heldShorts.length, 4);
  assert.ok(tbfa.heldLongs.includes('F14USDT'), '最高 takerBuyQuote 加速标的应做多');
  assert.ok(tbfa.heldShorts.includes('F00USDT'), '最萎缩 takerBuyQuote 标的应做空');
  const tbfaL = [...tbfa.weights.values()].filter((w) => w > 0).reduce((a, b) => a + b, 0);
  const tbfaS = [...tbfa.weights.values()].filter((w) => w < 0).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(tbfaL - 0.5) < 1e-6);
  assert.ok(Math.abs(tbfaS + 0.5) < 1e-6);

  // 2) Engine E 验证：因果 20d BTC Beta 中性化 sum(w_i * beta_i) ≈ 0 + EMA 平滑与止损清零
  const engE = computeEngineEAttentionVolWeights({ items, k: 4, btcKlines4h: btcBars });
  assert.ok(engE.weights.size >= 4);
  const betaMap = computeCausalBtcBetaMap(items, btcBars, 120);
  let netBetaE = 0;
  let grossE = 0;
  for (const [s, w] of engE.weights.entries()) {
    netBetaE += w * (betaMap.get(s) ?? 1.0);
    grossE += Math.abs(w);
  }
  assert.ok(Math.abs(grossE - 1.0) < 1e-6, `Engine E 总杠杆须为 1.0，实际 ${grossE}`);
  assert.ok(Math.abs(netBetaE) < 1e-4, `Engine E 经 BTC Beta 中性化后净 Beta 须趋近 0，实际 ${netBetaE}`);

  // 3) Unified Sleeve D 50/50 融合校验
  const unified = computeFlowAttnSleeveWeights({
    items,
    k: 4,
    btcKlines4h: btcBars,
    prevHeldTbfaLongs: tbfa.heldLongs,
    prevHeldTbfaShorts: tbfa.heldShorts,
    prevEngineEWeights: engE.weights,
    stoppedSymbols: new Set(['F14USDT']),
  });
  assert.ok(unified.weights.size >= 4);
  assert.equal(unified.engineEWeights.get('F14USDT'), undefined, '已止损标的在 Engine E 平滑中须被清零');
  for (const [s, w] of unified.weights.entries()) {
    const expected = 0.5 * (unified.tbfaWeights.get(s) ?? 0) + 0.5 * (unified.engineEWeights.get(s) ?? 0);
    assert.ok(Math.abs(w - expected) < 1e-9, 'Sleeve D 权重必须精确等于 50% TBFA + 50% Engine E');
  }

  // 4) 缺失 takerBuyQuote 时（如部分非币安交易所）优雅回退至 100% Engine E
  const noTbqItems = items.map((it) => ({
    symbol: it.symbol,
    klines4h: it.klines4h.map((b) => ({ ...b, takerBuyQuote: 0 })),
  }));
  const fallbackD = computeFlowAttnSleeveWeights({ items: noTbqItems, k: 4, btcKlines4h: btcBars });
  assert.equal(fallbackD.tbfaWeights.size, 0);
  assert.ok(fallbackD.engineEWeights.size >= 4);
  assert.equal(fallbackD.weights.size, fallbackD.engineEWeights.size);
});

/* -------------------------------------------------------------------------- */
/*  12. V5 Dual-Pod Risk Engine + Asymmetric DD Brake + Crisis Beta Clamp     */
/* -------------------------------------------------------------------------- */

test('V5 portfolioRisk Dual-Pod: 分舱独立控波 + 方向优先回撤制动 + 危机反向 Beta 钳制（仅拦错向不反填中性）', () => {
  const adaptive = PORTFOLIO_QUANT_PROFILES.adaptive;

  // 构造 12 个高度同向崩盘的标的（最后 18 根 4h = 72h 同步暴跌 -12%，模拟系统性黑天鹅 corr72h > 0.72 & |retBTC| >= 4%）
  const makeCrashCorrelated = (seed: number, beta: number, crashDir: -1 | 1): Kline[] => {
    const out: Kline[] = [];
    let px = 100;
    const baseMs = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 190; i += 1) {
      const inCrisis = i >= 172; // 最后 18 根同步剧烈单边波动
      const commonShock = inCrisis
        ? crashDir * (0.006 + (i % 3 === 0 ? 0.012 : 0.002))
        : Math.sin(i * 0.45) * 0.012;
      const noise = inCrisis
        ? Math.sin(i * (2.1 + seed * 0.31) + seed) * 0.0005
        : Math.sin(i * (1.3 + seed * 0.43) + seed * 2.1) * 0.009;
      const open = px;
      const close = Math.max(0.01, open * Math.exp(beta * commonShock + noise));
      out.push({
        openTime: baseMs + i * 4 * 3_600_000,
        closeTime: baseMs + (i + 1) * 4 * 3_600_000 - 1,
        open,
        high: Math.max(open, close) * 1.003,
        low: Math.min(open, close) * 0.997,
        close,
        volume: 1000,
        quoteVolume: 5_000_000,
        trades: 100,
        takerBuyBase: 500,
        takerBuyQuote: 2_500_000,
      });
      px = close;
    }
    return out;
  };

  const klinesMap = new Map<string, Kline[]>();
  const syms = [
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT',
    'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'LTCUSDT', 'BCHUSDT', 'SUIUSDT',
  ];
  syms.forEach((s, idx) => {
    klinesMap.set(s, makeCrashCorrelated(idx + 1, 1.0, -1));
  });

  // 确认 72h 跨截面相关性 > 0.72
  const corr72h = computeCrossSectionalCorrelation4h(klinesMap, syms, 18);
  assert.ok(corr72h !== null && corr72h > 0.72, `同步暴跌期 72h 相关性应 > 0.72，实际 ${corr72h}`);

  const carryW = new Map<string, number>([
    ['DOGEUSDT', +0.3], ['ADAUSDT', +0.3], ['AVAXUSDT', -0.3], ['LINKUSDT', -0.3],
  ]);
  const csmomW = new Map<string, number>([
    ['LTCUSDT', +0.25], ['BCHUSDT', +0.25], ['SUIUSDT', -0.25], ['XRPUSDT', -0.25],
  ]);
  const flowW = new Map<string, number>([
    ['SOLUSDT', +0.25], ['BNBUSDT', +0.25], ['ADAUSDT', -0.25], ['LTCUSDT', -0.25],
  ]);

  // (a) 危机暴跌 + 站错方向（Trend 净做多 BTC/ETH）→ 触发 Crisis Beta Clamp，方向舱被压缩，中性舱绝对不变！
  const wrongWay = computeDualPodPortfolioRiskScaling({
    trendWeights: new Map([['BTCUSDT', +0.8], ['ETHUSDT', +0.6]]),
    carryWeights: carryW,
    csmomWeights: csmomW,
    flowAttnWeights: flowW,
    klines4hBySym: klinesMap,
    topLiquidSymbols: syms,
    profile: adaptive,
    equityUsd: 1000,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.7,
  });
  assert.equal(wrongWay.crisisBetaClampActive, true, '同步暴跌 + 净多 Beta > 0.12 必须触发危机 Beta 钳制');
  assert.ok(wrongWay.crisisBetaClampScale >= 0.25 && wrongWay.crisisBetaClampScale < 1.0);
  assert.ok(
    wrongWay.dirVolScale >= adaptive.dirMinScale && wrongWay.dirVolScale <= adaptive.dirMaxScale,
    `方向舱 volScale 严守 [${adaptive.dirMinScale}, ${adaptive.dirMaxScale}]`,
  );
  assert.ok(
    wrongWay.neutVolScale >= adaptive.neutMinScale && wrongWay.neutVolScale <= adaptive.neutMaxScale,
    `中性舱 volScale 严守 [${adaptive.neutMinScale}, ${adaptive.neutMaxScale}]`,
  );
  assert.equal(wrongWay.regime, 'defensive');

  // 验证四引擎 scaledSleeves 逐币相加精确等于 finalWeights
  for (const [sym, w] of wrongWay.finalWeights.entries()) {
    const sumSleeves =
      (wrongWay.scaledSleeves.trend.get(sym) ?? 0) +
      (wrongWay.scaledSleeves.carry.get(sym) ?? 0) +
      (wrongWay.scaledSleeves.csmom.get(sym) ?? 0) +
      (wrongWay.scaledSleeves.flowAttn.get(sym) ?? 0);
    assert.ok(Math.abs(w - sumSleeves) < 1e-10, `scaledSleeves 求和须 1:1 等于 finalWeights (${sym})`);
  }

  // (b) 危机暴跌 + 顺势做空（right-way crash shorts）→ 绝不误拦！
  const rightWay = computeDualPodPortfolioRiskScaling({
    trendWeights: new Map([['BTCUSDT', -0.8], ['ETHUSDT', -0.6]]),
    carryWeights: carryW,
    csmomWeights: csmomW,
    flowAttnWeights: flowW,
    klines4hBySym: klinesMap,
    topLiquidSymbols: syms,
    profile: adaptive,
    equityUsd: 1000,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.7,
  });
  assert.equal(rightWay.crisisBetaClampActive, false, '顺势暴跌做空绝不得触发反向危机钳制');
  assert.equal(rightWay.crisisBetaClampScale, 1.0);

  // (c) 验证关闭 crisisClamp 时中性舱权重与开启时 100% 相同（证明中性舱绝不回填方向舱被砍掉的波动！）
  const noClamp = computeDualPodPortfolioRiskScaling({
    trendWeights: new Map([['BTCUSDT', +0.8], ['ETHUSDT', +0.6]]),
    carryWeights: carryW,
    csmomWeights: csmomW,
    flowAttnWeights: flowW,
    klines4hBySym: klinesMap,
    topLiquidSymbols: syms,
    profile: adaptive,
    equityUsd: 1000,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.7,
    crisisClamp: { enabled: false },
  });
  for (const [sym, w] of wrongWay.scaledSleeves.carry.entries()) {
    assert.ok(Math.abs(w - (noClamp.scaledSleeves.carry.get(sym) ?? 0)) < 1e-12, '危机钳制严禁让中性舱反填');
  }
  assert.ok(
    Math.abs(wrongWay.scaledSleeves.trend.get('BTCUSDT') ?? 0) <
      Math.abs(noClamp.scaledSleeves.trend.get('BTCUSDT') ?? 0),
    '危机钳制必须真正压缩站错方向的方向舱权重',
  );

  // (d) 方向优先非对称回撤制动：满载回撤（ddBrakeEndPct）时 dirDdScale === 0.22 远低于 neutDdScale === 0.78
  const fullDd = computeDualPodPortfolioRiskScaling({
    trendWeights: new Map([['BTCUSDT', -0.5]]),
    carryWeights: carryW,
    csmomWeights: csmomW,
    flowAttnWeights: flowW,
    klines4hBySym: klinesMap,
    topLiquidSymbols: syms,
    profile: adaptive,
    equityUsd: 1000 * (1 - adaptive.ddBrakeEndPct / 100),
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.5,
  });
  assert.ok(Math.abs(fullDd.dirDdScale - 0.22) < 1e-6);
  assert.ok(Math.abs(fullDd.neutDdScale - 0.78) < 1e-6);
  assert.ok(Math.abs(fullDd.ddBrakeScale - 0.55) < 1e-6);
  assert.ok(fullDd.dirDdScale < fullDd.neutDdScale, '回撤制动必须优先压低方向舱、保留中性收息舱');
});

/* -------------------------------------------------------------------------- */
/*  13. P0 safeAddStopPct Liq=0 Guard + 4x Safe Lev + Margin Cap + RedistOnly */
/* -------------------------------------------------------------------------- */

test('★★★ P0 safeAddStopPct Liq=0 守卫 + 4x 安全逐仓杠杆 + 死区感知保证金守恒 + 小资金 RedistOnly', () => {
  const adaptive = PORTFOLIO_QUANT_PROFILES.adaptive;

  // 1) 7x/5x/4x/3x/2x 安全逐仓杠杆与最大安全止损边界精确校验（v5.1 低波安全逐仓零强平铁律）
  assert.equal(computeSafeIsolatedLeverage(9.0, 7, 7, 50), 7);
  assert.equal(computeSafeIsolatedLeverage(9.16, 7, 7, 50), 7);
  assert.equal(computeSafeIsolatedLeverage(9.18, 7, 7, 50), 6);
  assert.equal(computeSafeIsolatedLeverage(13.0, 5, 5, 50), 5);
  assert.equal(computeSafeIsolatedLeverage(13.10, 5, 5, 50), 5);
  assert.equal(computeSafeIsolatedLeverage(13.15, 5, 5, 50), 4);
  assert.equal(computeSafeIsolatedLeverage(16.0, 4, 4, 50), 4);
  assert.equal(computeSafeIsolatedLeverage(16.55, 4, 4, 50), 4);
  assert.equal(computeSafeIsolatedLeverage(16.56, 4, 4, 50), 3);
  assert.equal(computeSafeIsolatedLeverage(22.0, 4, 4, 50), 3);
  assert.equal(computeSafeIsolatedLeverage(22.30, 4, 4, 50), 2);
  assert.equal(computeSafeIsolatedLeverage(24.0, 4, 4, 50), 2);

  assert.equal(computeMaxSafeStopPctForLeverage(7), 9.16);
  assert.equal(computeMaxSafeStopPctForLeverage(5), 13.10);
  assert.equal(computeMaxSafeStopPctForLeverage(4), 16.55);
  assert.equal(computeMaxSafeStopPctForLeverage(3), 22.29);
  assert.equal(computeMaxSafeStopPctForLeverage(2), 33.79);
  assert.equal(computeSafeAddStopPct(24.0, 7), 9.16);
  assert.equal(computeSafeAddStopPct(24.0, 5), 13.10);
  assert.equal(computeSafeAddStopPct(24.0, 4), 16.55);
  assert.equal(computeSafeAddStopPct(16.0, 4), 16.0);
  assert.equal(computeSafeAddStopPct(24.0, 3), 22.29);

  // 2) P0 Liq=0 场景复现：已有 4x 多仓（低波时开仓 entry=100, stop=84），
  //    之后行情上涨到 130 且波动率暴涨（dailyVol=0.07 -> desired SL=24%）触发 add_to_position：
  //    - 若不守卫直接按 24% 放宽 SL，强平距（1/4 - 1% = 24%）直接等于 SL 导致强平！
  //    - 若沿用旧止损 84，则加仓均价升至 ~112 时强平价 85.12 > 84 同样先爆仓！
  //    - P0 守卫必须按加仓后均价 blendedEntry 钳制 SL <= 16.55%，严格高于强平价！
  const existing4xLong = makeOpenPosition({
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    markPrice: 130,
    leverage: 4,
    notional: 130,
    stopLoss: 84,
  });
  const existing4xShort = makeOpenPosition({
    symbol: 'XRPUSDT',
    side: 'short',
    quantity: 100,
    entryPrice: 1.0,
    markPrice: 0.80,
    leverage: 4,
    notional: 80,
    stopLoss: 1.16,
  });

  const addPlan = buildV4RebalancePlan({
    cycleNumber: 20,
    equityUsd: 1000,
    profile: { ...adaptive, profileId: adaptive.id },
    maxPositions: 16,
    trendWeights: new Map(),
    carryWeights: new Map(),
    dualPodWeights: {
      trend: new Map([['SOLUSDT', +0.28], ['XRPUSDT', -0.24]]),
      carry: new Map(),
      csmom: new Map(),
      flowAttn: new Map([['AVAXUSDT', +0.20]]),
    },
    dailyVolOf: (s) => (s === 'SOLUSDT' || s === 'XRPUSDT' ? 0.07 : 0.03), // 24% desired SL on 4x legs, 16% on AVAX
    openPositions: [existing4xLong, existing4xShort],
    markPriceOf: (s) => (s === 'SOLUSDT' ? 130 : s === 'XRPUSDT' ? 0.80 : 20),
    minNotionalOf: () => 6,
  });

  const solAdd = addPlan.entryDecisions.find((d) => d.symbol === 'SOLUSDT')!;
  assert.equal(solAdd.action, 'add_to_position');
  assert.equal(solAdd.leverage, 4);
  const solAddQty = solAdd.positionSizeUsd / 130;
  const solBlendedEntry = (100 * 1 + 130 * solAddQty) / (1 + solAddQty);
  const solLiqPx = solBlendedEntry * (1 - (1 / 4 - 0.01)); // 1% MMR conservative isolated liq
  assert.ok(solAdd.stopLoss !== null && solAdd.stopLoss > solLiqPx * 1.05, '4x 多仓加仓止损必须严格高于逐仓强平价且保留 1.45× 缓冲');
  const solActualStopPct = ((solBlendedEntry - solAdd.stopLoss!) / solBlendedEntry) * 100;
  assert.ok(solActualStopPct <= 16.56, `4x 多仓加仓止损距不得超过 16.55%，实际 ${solActualStopPct.toFixed(2)}%`);

  const xrpAdd = addPlan.entryDecisions.find((d) => d.symbol === 'XRPUSDT')!;
  assert.equal(xrpAdd.action, 'add_to_position');
  const xrpAddQty = xrpAdd.positionSizeUsd / 0.80;
  const xrpBlendedEntry = (1.0 * 100 + 0.80 * xrpAddQty) / (100 + xrpAddQty);
  const xrpLiqPx = xrpBlendedEntry * (1 + (1 / 4 - 0.01));
  assert.ok(xrpAdd.stopLoss !== null && xrpAdd.stopLoss < xrpLiqPx * 0.95, '4x 空仓加仓止损必须严格低于逐仓强平价');
  const xrpActualStopPct = ((xrpAdd.stopLoss! - xrpBlendedEntry) / xrpBlendedEntry) * 100;
  assert.ok(xrpActualStopPct <= 16.56, `4x 空仓加仓止损距不得超过 16.55%，实际 ${xrpActualStopPct.toFixed(2)}%`);

  // 新开低波标的（dailyVol=3% → 4×3%=12% 钳制至 13% SL）在 v5.1 adaptive 下应获 5x 安全逐仓杠杆
  const avaxOpen = addPlan.entryDecisions.find((d) => d.symbol === 'AVAXUSDT')!;
  assert.equal(avaxOpen.leverage, 5);

  // 3) 小资金 RedistOnly：100U 账户下子腿名义 < minNotional 被剔除并同向再分配给存活腿，保持多空名义与单币上限
  const smallPlan = buildV4RebalancePlan({
    cycleNumber: 21,
    equityUsd: 100,
    profile: { ...adaptive, profileId: adaptive.id },
    maxPositions: 14,
    trendWeights: new Map(),
    carryWeights: new Map(),
    dualPodWeights: {
      trend: new Map(),
      carry: new Map([
        ['L1USDT', +0.20],
        ['L2USDT', +0.20],
        ['L3USDT', +0.04], // $4 < $6 minNotional -> dropped & redistributed to L1, L2 (+0.02 each -> +0.22)!
        ['S1USDT', -0.20],
        ['S2USDT', -0.20],
        ['S3USDT', -0.04], // -$4 < $6 -> dropped & redistributed to S1, S2!
      ]),
    },
    dailyVolOf: () => 0.04,
    openPositions: [],
    markPriceOf: () => 10,
    minNotionalOf: () => 6,
  });
  assert.equal(smallPlan.summary.droppedByMinNotionalCount, 2);
  assert.equal(smallPlan.entryDecisions.find((d) => d.symbol === 'L3USDT'), undefined);
  assert.equal(smallPlan.entryDecisions.find((d) => d.symbol === 'S3USDT'), undefined);
  const l1 = smallPlan.entryDecisions.find((d) => d.symbol === 'L1USDT')!;
  const l2 = smallPlan.entryDecisions.find((d) => d.symbol === 'L2USDT')!;
  assert.ok(Math.abs(l1.positionSizeUsd - 22) < 0.05, `L1 应接收同向再分配权重至 $22，实际 ${l1.positionSizeUsd}`);
  assert.ok(Math.abs(l2.positionSizeUsd - 22) < 0.05, `L2 应接收同向再分配权重至 $22，实际 ${l2.positionSizeUsd}`);
  assert.ok(Math.abs(smallPlan.summary.longNotionalUsd - smallPlan.summary.shortNotionalUsd) < 0.1, 'RedistOnly 后多空应继续保持美元中性');

  // 4) 死区感知事前保证金守恒：全部标的处于高波 2x 安全杠杆且总目标名义 2.6x（裸保证金 130% >> 0.90*95%=85.5%）
  //    必须自动压缩至 <= 0.90 * 0.95 = 85.5% 保证金预算，确保实盘 RiskEngine 0 拒单！
  const highVolTargets = new Map<string, number>();
  for (let i = 0; i < 10; i += 1) {
    highVolTargets.set(`H${i}USDT`, i < 5 ? +0.26 : -0.26); // gross = 2.6x @ 2x lev -> raw margin 1.30
  }
  const marginPlan = buildV4RebalancePlan({
    cycleNumber: 22,
    equityUsd: 1000,
    profile: { ...adaptive, profileId: adaptive.id },
    maxPositions: 16,
    trendWeights: new Map(),
    carryWeights: new Map(),
    dualPodWeights: { trend: new Map(), carry: highVolTargets },
    dailyVolOf: () => 0.075, // SL 24% -> lev 2x
    openPositions: [],
    markPriceOf: () => 10,
    minNotionalOf: () => 6,
  });
  assert.ok(
    (marginPlan.summary.estimatedMarginRatio ?? 1) <= 0.95 * 0.90 + 1e-3,
    `死区感知保证金守恒必须将估算保证金压至 <= 85.5%，实际 ${marginPlan.summary.estimatedMarginRatio}`,
  );
});

/* -------------------------------------------------------------------------- */
/*  14. V5 Zero-Lookahead Truncation Proof (maxWeightDiff === 0.00e+0)        */
/* -------------------------------------------------------------------------- */

test('★★★ V5 零前视截断铁证：在任意截断点 t 之后投毒未来 K 线与资金费，四引擎 + Dual-Pod 权重偏差恒为 0', () => {
  const cutBars = 220;
  const totalBars = 260;
  const baseMs = Date.UTC(2026, 0, 1);
  const cutoffMs = baseMs + cutBars * 4 * 3_600_000 - 1;
  const adaptive = PORTFOLIO_QUANT_PROFILES.adaptive;

  const syms = [
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT',
    'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'LTCUSDT', 'BCHUSDT', 'SUIUSDT',
  ];

  // 生成干净截断序列（严格 <= cutBars）与投毒未来序列（cutBars 之后全量极端暴涨暴跌+天量+极端费率）
  const cleanKlines = new Map<string, Kline[]>();
  const poisonedKlines = new Map<string, Kline[]>();
  const cleanFunding = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();
  const poisonedFunding = new Map<string, Array<{ fundingTime: number; fundingRate: number }>>();

  syms.forEach((sym, idx) => {
    const full = make4hKlines(totalBars, 50 + idx * 10, (idx - 5.5) * 0.0005, 0.012, 2_000_000 + idx * 100_000);
    const trunc = full.slice(0, cutBars);
    const pois = full.map((b, i) =>
      i < cutBars
        ? { ...b }
        : {
            ...b,
            open: 999_999,
            high: 999_999,
            low: 0.0001,
            close: 999_999,
            quoteVolume: 9e14,
            takerBuyQuote: 9e14,
          },
    );
    cleanKlines.set(sym, trunc);
    poisonedKlines.set(sym, pois);

    const fClean = Array.from({ length: 21 }, (_, j) => ({
      fundingTime: cutoffMs - j * 8 * 3_600_000,
      fundingRate: (idx - 5.5) * 0.00015,
    }));
    const fPois = [
      ...fClean,
      { fundingTime: cutoffMs + 1_000, fundingRate: 0.5 },
      { fundingTime: cutoffMs + 8 * 3_600_000, fundingRate: -0.5 },
    ];
    cleanFunding.set(sym, fClean);
    poisonedFunding.set(sym, fPois);
  });

  const evalAllAtCut = (
    kMap: Map<string, Kline[]>,
    fMap: Map<string, Array<{ fundingTime: number; fundingRate: number }>>,
  ) => {
    // 调用方严格按截断点切片（模拟实盘只见已收盘 K 线），但资金费直接传入含未来时间戳数组检验引擎因果过滤
    const slicedMap = new Map<string, Kline[]>();
    for (const [s, arr] of kMap.entries()) slicedMap.set(s, arr.slice(0, cutBars));

    const trend = computeTrendSleeveWeights({
      items: syms.map((s) => ({ symbol: s, klines4h: slicedMap.get(s)! })),
    });
    const carry = computeCarrySleeveWeights({
      items: syms.map((s) => ({
        symbol: s,
        klines4h: slicedMap.get(s)!,
        fundingHistory: fMap.get(s)!,
      })),
      nowMs: cutoffMs,
      k: 5,
      holdRank: 10,
      prevHeldLongs: [],
      prevHeldShorts: [],
      continuous: true,
      trancheAlpha: 0.35,
    });
    const csmom = computeCsmomSleeveWeights({
      items: syms.map((s) => ({ symbol: s, klines4h: slicedMap.get(s)! })),
      k: 5,
      prevHeldLongs: [],
      prevHeldShorts: [],
    });
    const flowAttn = computeFlowAttnSleeveWeights({
      items: syms.map((s) => ({ symbol: s, klines4h: slicedMap.get(s)! })),
      k: 5,
    });
    return computeDualPodPortfolioRiskScaling({
      trendWeights: trend.weights,
      carryWeights: carry.weights,
      csmomWeights: csmom.weights,
      flowAttnWeights: flowAttn.weights,
      klines4hBySym: slicedMap,
      topLiquidSymbols: syms,
      profile: adaptive,
      equityUsd: 1000,
      prevHighWaterUsd: 1000,
      meanAbsTrendSignal: trend.meanAbsSignal,
    }).finalWeights;
  };

  const wClean = evalAllAtCut(cleanKlines, cleanFunding);
  const wPoisoned = evalAllAtCut(poisonedKlines, poisonedFunding);

  assert.ok(wClean.size >= 4, '截断点必须产出有效组合权重');
  let maxDiff = 0;
  for (const sym of new Set([...wClean.keys(), ...wPoisoned.keys()])) {
    const diff = Math.abs((wClean.get(sym) ?? 0) - (wPoisoned.get(sym) ?? 0));
    if (diff > maxDiff) maxDiff = diff;
  }
  assert.equal(maxDiff, 0, `零前视截断测试最大权重差必须严格为 0，实际 ${maxDiff}`);
});

/* -------------------------------------------------------------------------- */
/*  15. Stage 2A Regressions: P0-3 stateStore / P0-4 rebalancer / P1-1 openTime / A1 / A2 */
/* -------------------------------------------------------------------------- */

test('Stage 2A P0-3: stateStore 持久化 scaledSleeves/finalTargetWeights/30d归因滚动与最近30条AI历史（100%向后兼容）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v5-state-p03-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const traderId = 7701;
    clearV4PortfolioState(traderId);

    // 1) 滚动 30d 归因：第 1 天与第 35 天写入，第 1 天应自动滚出 30d 窗口
    const day0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    const day35 = day0 + 35 * 86_400_000;
    let attr = emptyV4SleeveAttribution(30);
    attr = recordV4SleeveAttributionEvent(
      attr,
      { sleeveShares: { carry: 1 }, realizedPnlUsd: -50, fundingPnlUsd: 5, feeUsd: 1, turnoverUsd: 1000, tradeCount: 1 },
      day0,
    );
    attr = recordV4SleeveAttributionEvent(
      attr,
      { sleeveShares: { csmom: 0.75, flowAttn: 0.25 }, realizedPnlUsd: 40, fundingPnlUsd: 4, feeUsd: 0.8, turnoverUsd: 800, tradeCount: 1 },
      day35,
    );
    assert.equal(attr.dailyBuckets.length, 1, '超过 30 天的旧日桶必须被滚动裁剪');
    assert.ok(Math.abs(attr.sleeves.carry.netPnlUsd) < 1e-6, '已过期的 Carry 历史记录不得残留在 30d 合计中');
    assert.ok(Math.abs(attr.sleeves.csmom.netPnlUsd - (40 + 4 - 0.8) * 0.75) < 1e-4);
    assert.ok(Math.abs(attr.sleeves.flowAttn.netPnlUsd - (40 + 4 - 0.8) * 0.25) < 1e-4);

    // 2) aiHistory 严格保留最近 30 条
    let hist = readV4PortfolioState(traderId).aiHistory ?? [];
    for (let i = 1; i <= 35; i += 1) {
      hist = appendV4AiHistory(hist, {
        evaluatedAtMs: day35 + i * 3_600_000,
        cycleNumber: i,
        mode: 'rebalance',
        status: 'applied',
        modelLabel: 'test-model',
        portfolioRiskMultiplier: 0.85,
        marketRegimeVerdict: `verdict-${i}`,
        summary: `summary-${i}`,
        adjustments: [],
        vetoCount: 0,
        cutCount: 0,
        boostCount: 0,
        equityAtEvalUsd: 1000 + i,
        evalPrices: { BTCUSDT: 80_000 + i },
        latencyMs: 500,
        promptTokens: 1000,
        completionTokens: 100,
      });
    }
    assert.equal(hist.length, V4_AI_HISTORY_MAX_ENTRIES);
    assert.equal(hist[0]!.cycleNumber, 6);
    assert.equal(hist[hist.length - 1]!.cycleNumber, 35);

    const scaledSleeves = {
      trend: { BTCUSDT: 0.30 },
      carry: { SOLUSDT: 0.35, XRPUSDT: -0.35 },
      csmom: { STRKUSDT: 0.15, OPUSDT: -0.15 },
      flowAttn: { SUIUSDT: 0.10, LINKUSDT: -0.10 },
    };
    const budgetShares = computeEffectiveBudgetSharesFromScaledSleeves(scaledSleeves);
    assert.ok(Math.abs(budgetShares.trend + budgetShares.carry + budgetShares.csmom + budgetShares.flowAttn - 1) < 1e-3);

    writeV4PortfolioState(traderId, {
      ...readV4PortfolioState(traderId),
      scaledSleeves,
      finalTargetWeights: { BTCUSDT: 0.30, SOLUSDT: 0.35, XRPUSDT: -0.35 },
      sleeveEffectiveScales: { trend: 0.6, carry: 1.85, csmom: 0.72, flowAttn: 0.68 },
      effectiveBudgetShares: budgetShares,
      sleeveAttribution: attr,
      aiHistory: hist,
      executionStats: {
        ...emptyV4ExecutionStats(),
        driftCappedCount: 2,
        skippedOpenCount: 1,
      },
      lastUpdatedAt: '2027-01-02T00:00:00.000Z',
    });

    const loaded = readV4PortfolioState(traderId);
    assert.deepEqual(loaded.scaledSleeves, scaledSleeves);
    assert.deepEqual(loaded.finalTargetWeights, { BTCUSDT: 0.30, SOLUSDT: 0.35, XRPUSDT: -0.35 });
    assert.equal(loaded.sleeveEffectiveScales?.carry, 1.85);
    assert.equal(loaded.effectiveBudgetShares?.carry, budgetShares.carry);
    assert.equal(loaded.sleeveAttribution?.dailyBuckets.length, 1);
    assert.equal(loaded.aiHistory?.length, 30);
    assert.equal(loaded.executionStats.driftCappedCount, 2);
    assert.equal(loaded.executionStats.skippedOpenCount, 1);
  } finally {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 2A P0-4 & A2: rebalancer veto锁槽禁替补B表 + 强防御穿透25%死区 + 1手步长防零张拒单', () => {
  const carryW = new Map<string, number>([
    ['SOLUSDT', 0.30],
    ['ETHUSDT', 0.25],
    ['INITUSDT', 0.20], // B 表候补（maxPositions=2 时原本被截断）
    ['AVAXUSDT', 0.14], // 1 手 AVAX @ $15 = $15.15（> $100U * 14% = $14）
  ]);

  // 1) veto SOLUSDT 必须锁掉 1 个槽位，绝不允许把未审 B 表 INITUSDT 顺位顶进组合！
  const vetoedPlan = buildV4RebalancePlan({
    cycleNumber: 10,
    equityUsd: 1000,
    profile: TEST_PROFILE,
    maxPositions: 2,
    trendWeights: new Map(),
    carryWeights: new Map([
      ['SOLUSDT', 0.30],
      ['ETHUSDT', 0.25],
      ['INITUSDT', 0.20],
    ]),
    dualPodWeights: {
      trend: new Map(),
      carry: new Map([
        ['SOLUSDT', 0.30],
        ['ETHUSDT', 0.25],
        ['INITUSDT', 0.20],
      ]),
    },
    vetoedSymbols: ['SOLUSDT'],
    openPositions: [],
    markPriceOf: () => 10,
    minNotionalOf: () => 5,
  });
  const openedSyms = vetoedPlan.entryDecisions.map((d) => d.symbol);
  assert.deepEqual(openedSyms, ['ETHUSDT'], 'SOLUSDT 被 veto 锁槽后严禁把 B 表 INITUSDT 替补顶上');

  // 2) 强防御穿透 25% 死区：持仓 $100 降到 $80（差 $20 < 25%*$80=$20 边界或 $82 差 $18 < 死区），
  //    普通模式应 HOLD；forceRebalanceSymbols 或 forceDefenseReduce 模式下必须穿透死区执行 reduce_position！
  const heldEth = makeOpenPosition({ symbol: 'ETHUSDT', side: 'long', quantity: 10, entryPrice: 10, markPrice: 10, notional: 100 });
  const commonDefenseInput = {
    cycleNumber: 11,
    equityUsd: 1000,
    profile: { ...TEST_PROFILE, deadbandRatio: 0.25, minTradeDeltaUsd: 10 },
    maxPositions: 4,
    trendWeights: new Map<string, number>(),
    carryWeights: new Map<string, number>(),
    dualPodWeights: { trend: new Map<string, number>([['ETHUSDT', 0.082]]), carry: new Map<string, number>() },
    openPositions: [heldEth],
    markPriceOf: () => 10,
    minNotionalOf: () => 5,
  };
  const normalPlan = buildV4RebalancePlan(commonDefenseInput);
  assert.equal(normalPlan.exitDecisions.length, 0, '常规模式下 18U 差额应落在 20.5U 死区内静默 HOLD');

  const forcedPlan = buildV4RebalancePlan({
    ...commonDefenseInput,
    forceDefenseReduce: true,
  });
  assert.equal(forcedPlan.exitDecisions.length, 1, 'forceDefenseReduce 必须穿透 25% 死区执行防御减仓');
  assert.equal(forcedPlan.exitDecisions[0]!.action, 'reduce_position');

  // 3) A2 零张步长边界保护：AVAXUSDT (minNotional=$5, stepSize=1, price=$15) 持仓 1 张减 20% 会取整为 0 张 → 静默 HOLD 不发拒单；
  //    且 100U 账户在 selectV4Universe / computeEffectiveMinNotionalUsd 中正确识别有效最小名义为 $15.15
  assert.ok(computeEffectiveMinNotionalUsd(5, 15, 1, 1) > 15);
  const heldAvax = makeOpenPosition({ symbol: 'AVAXUSDT', side: 'long', quantity: 1, entryPrice: 15, markPrice: 15, notional: 15 });
  const avaxPlan = buildV4RebalancePlan({
    cycleNumber: 12,
    equityUsd: 100,
    profile: { ...TEST_PROFILE, deadbandRatio: 0.10, minTradeDeltaUsd: 5 },
    maxPositions: 6,
    trendWeights: new Map(),
    carryWeights: carryW,
    dualPodWeights: { trend: new Map([['AVAXUSDT', 0.115]]), carry: new Map() },
    openPositions: [heldAvax],
    markPriceOf: (s) => (s === 'AVAXUSDT' ? 15 : 1),
    minNotionalOf: () => 5,
    lotStepSizeOf: (s) => (s === 'AVAXUSDT' ? 1 : 0.01),
    minQtyOf: (s) => (s === 'AVAXUSDT' ? 1 : 0.01),
    forceDefenseReduce: true,
  });
  assert.equal(
    avaxPlan.exitDecisions.some((d) => d.symbol === 'AVAXUSDT' && d.action === 'reduce_position'),
    false,
    '1 张 AVAX 无法按 stepSize=1 部分减仓，不得发出必定零张拒单的 reduce_position',
  );
});

test('Stage 2A P1-1: portfolioRisk 与 flowAttnSleeve 按 openTime 精确对齐（免疫 1-bar 缓存滞后失真）', () => {
  // 构造两根完全同涨同跌（相关系数 = 1.0，Beta = 1.0）的序列 BTC & ALT，然后故意让 ALT 滞后 1 根 4h bar
  const btcBars = make4hKlines(190, 50_000, 0.0005, 0.025, 10_000_000);
  const altSynced = btcBars.map((b) => ({ ...b, open: b.open / 500, high: b.high / 500, low: b.low / 500, close: b.close / 500 }));
  const altLagged1Bar = altSynced.slice(0, altSynced.length - 1); // 缓存滞后 1 根 4h K 线

  const kSynced = new Map<string, Kline[]>([['BTCUSDT', btcBars], ['ALTUSDT', altSynced]]);
  const kLagged = new Map<string, Kline[]>([['BTCUSDT', btcBars], ['ALTUSDT', altLagged1Bar]]);

  // 做多 BTC +1.0 同时做空 ALT -1.0：完美对冲组合，事前波动率应触底（MIN_EX_ANTE_ANN_VOL=0.10）且净 Beta ≈ 0
  const hedged = new Map<string, number>([['BTCUSDT', 1.0], ['ALTUSDT', -1.0]]);
  const resSynced = computeExAntePortfolioVol(hedged, kSynced);
  const resLagged = computeExAntePortfolioVol(hedged, kLagged);

  assert.ok(resSynced.netBetaToBtc !== null && Math.abs(resSynced.netBetaToBtc) < 0.02);
  assert.ok(
    resLagged.netBetaToBtc !== null && Math.abs(resLagged.netBetaToBtc) < 0.02,
    `ALT 滞后 1 根 K 线时按 openTime 对齐净 Beta 仍须 ≈ 0，实际 ${resLagged.netBetaToBtc}`,
  );
  // 若按数组下标错位配对，做多 BTC - 做空 ALT(t-1) 会暴露 2× 波动；openTime 对齐后仅末棒无 ALT 贡献，整体 20d 波动显著受控
  assert.ok(resLagged.sigma20d !== null && resLagged.sigma20d < 0.25);

  // FlowAttn Beta Map 同样在 1-bar 滞后下精确得到 Beta ≈ 1.0
  const betaMap = computeCausalBtcBetaMap(
    [{ symbol: 'BTCUSDT', klines4h: btcBars }, { symbol: 'ALTUSDT', klines4h: altLagged1Bar }],
    btcBars,
    120,
  );
  assert.ok(Math.abs((betaMap.get('ALTUSDT') ?? 0) - 1.0) < 0.02);
});

test('Stage 2A A1: Carry 3.0 逼空/操纵排雷（1h紧急资金费 / 50bp极值 / 18%极高日波 / +50%抛物线逼空）与盘口微结构地板', () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
  const calm = make4hKlines(190, 100, 0.0002, 0.008);
  // 1) 极端高波动妖币（dailyVol >= 18%，模拟 ICNTUSDT）
  const wildCoin = make4hKlines(190, 1, 0, 0.14);
  // 2) 抛物线逼空币（7d +60%，模拟 RIVERUSDT）
  const parabolicCoin = makeTailCrashKlines({
    count: 190,
    baseAmp: 0.005,
    tailBars: 42,
    tailDriftPerBar: 0.012, // (1.012)^42 - 1 ≈ +65%
    tailAmp: 0.005,
  });

  const normalFund = (rate: number) =>
    Array.from({ length: 21 }, (_, j) => ({
      fundingTime: nowMs - (j + 1) * 8 * 3_600_000,
      fundingRate: rate,
    }));
  // 1h 紧急资金费 + 单期 -2% 极值（模拟 ICNTUSDT / BTWUSDT）
  const emergency1hFund = Array.from({ length: 36 }, (_, j) => ({
    fundingTime: nowMs - (j + 1) * 3_600_000,
    fundingRate: j === 0 ? -0.02 : -0.003,
  }));

  const items = [
    { symbol: 'ICNT_MOCK', klines4h: wildCoin, fundingHistory: emergency1hFund },
    { symbol: 'RIVER_MOCK', klines4h: parabolicCoin, fundingHistory: normalFund(0.0008) },
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `SAFE${String(i).padStart(2, '0')}USDT`,
      klines4h: calm,
      fundingHistory: normalFund((i - 5.5) * 0.00015),
    })),
  ];

  const res = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 4,
    holdRank: 8,
    prevHeldLongs: [],
    prevHeldShorts: [],
    continuous: true,
    trancheAlpha: 0.35,
  });
  assert.equal(res.weights.has('ICNT_MOCK'), false, '1h紧急费率/18%极波币必须被 Carry 3.0 双边阻断');
  assert.equal(res.weights.has('RIVER_MOCK'), false, '+50% 抛物线逼空币禁止 Carry 逆势做空');
  assert.equal(res.diagnostics.find((d) => d.symbol === 'ICNT_MOCK')?.blockedSide, 'both');
  assert.equal(res.diagnostics.find((d) => d.symbol === 'RIVER_MOCK')?.blockedSide, 'short');

  // 盘口微结构地板（spreadBps > 25 或 topDepthUsd < 15000 被拦截，已持仓豁免）
  const u = selectV4Universe({
    candidates: [
      { symbol: 'LIQUIDUSDT', price: 10, avgDailyDollarVolUsd: 1e8, minNotionalUsd: 5, spreadBps: 2, topDepthUsd: 200_000, bars4hCount: 300 },
      { symbol: 'THINSPREADUSDT', price: 1, avgDailyDollarVolUsd: 5e7, minNotionalUsd: 5, spreadBps: 42, topDepthUsd: 50_000, bars4hCount: 300 },
      { symbol: 'THINDEPTHUSDT', price: 1, avgDailyDollarVolUsd: 5e7, minNotionalUsd: 5, spreadBps: 5, topDepthUsd: 4_000, bars4hCount: 300 },
      { symbol: 'HELDTHINUSDT', price: 1, avgDailyDollarVolUsd: 5e7, minNotionalUsd: 5, spreadBps: 60, topDepthUsd: 1_000, bars4hCount: 300 },
      { symbol: 'AVAXUSDT', price: 30, avgDailyDollarVolUsd: 5e8, minNotionalUsd: 5, stepSize: 1, minQty: 1, bars4hCount: 300 },
    ],
    equityUsd: 100,
    nowMs,
    heldSymbols: new Set(['HELDTHINUSDT']),
  });
  assert.deepEqual(u.skippedByMicrostructure, ['THINDEPTHUSDT', 'THINSPREADUSDT']);
  assert.ok(u.carrySymbols.includes('HELDTHINUSDT'), '已持仓标的豁免微结构新开过滤以保障退出跟踪');
  assert.ok(u.skippedByMinNotional.includes('AVAXUSDT'), 'AVAXUSDT 1手=$30.3 > 25%*$100=$25 必须在小资金宇宙层干净跳过');
});
