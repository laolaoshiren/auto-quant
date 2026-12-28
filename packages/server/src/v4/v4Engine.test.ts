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
  buildV4RebalancePlan,
  clearV4MarketCacheForTest,
  clearV4OpenFundingCacheForTest,
  clearV4PortfolioState,
  computeCarrySleeveWeights,
  computeCsmomSleeveWeights,
  computeDailyVol4h,
  computeEffectiveVol4h,
  computeExAntePortfolioVol,
  computeMedianDailyDollarVol,
  computeNext1hFundingCacheExpiryMs,
  computeNext4hCacheExpiryMs,
  computeOpenAccruedFundingSync,
  computePortfolioRiskScaling,
  computeRealizedVol20d4h,
  computeRealizedVolNd4h,
  computeSafeIsolatedLeverage,
  computeTrailingFundingSum,
  computeTrendSleeveWeights,
  computeVolAdaptiveStopPct,
  emptyV4ExecutionStats,
  estimateDailyFundingUsd,
  fetch4hKlinesShared,
  fetch7dFundingShared,
  fetchPremiumIndexShared,
  fetchTicker24hShared,
  readV4PortfolioState,
  resolveV4CapitalTier,
  selectV4Universe,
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
  assert.deepEqual(small.skippedByMinNotional, ['BTCUSDT']);
  assert.deepEqual(small.skippedByMaturity, ['NEWBARUSDT', 'NEWDATEUSDT']);
  assert.deepEqual(small.carrySymbols, ['ETHUSDT', 'SOLUSDT', 'HELDNEWUSDT']);
  assert.deepEqual(small.trendSymbols, ['ETHUSDT', 'SOLUSDT']);
  assert.equal(small.capitalTier.carryK, 3);
  assert.equal(small.capitalTier.maxPositions, 8);

  const medium = selectV4Universe({ candidates: cands, equityUsd: 350, nowMs });
  assert.deepEqual(medium.skippedByMinNotional, []);
  assert.ok(medium.trendSymbols.includes('BTCUSDT'));
  assert.ok(medium.skippedByMaturity.includes('HELDNEWUSDT'));
  assert.equal(medium.capitalTier.carryK, 4);
  assert.equal(medium.capitalTier.maxPositions, 12);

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

  // 验证 3d+7d 混合得分与异常值 ±0.05 钳制
  const diag0 = smallPool.diagnostics.find((d) => d.symbol === 'S00USDT')!;
  const expectedF3 = -4.5 * 0.0005 * 2;
  const expectedF7 = -4.5 * 0.0005 * 3;
  assert.ok(Math.abs(diag0.funding3d - expectedF3) < 1e-12);
  assert.ok(Math.abs(diag0.funding7d - expectedF7) < 1e-12);
  assert.ok(Math.abs(diag0.score - (0.4 * expectedF3 * (7 / 3) + 0.6 * expectedF7)) < 1e-12);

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
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.010 }], // 最低费率但崩盘禁多
    },
    {
      symbol: 'SPIKEUSDT',
      klines4h: volSpikeCalm,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.009 }], // 暴波缩权验证 volEff=vol5d
    },
    {
      symbol: 'DIPOKUSDT',
      klines4h: gentleDip,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.008 }], // 常规下跌允许做多
    },
    {
      symbol: 'DEADCATUSDT',
      klines4h: gentleDip,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: +0.015 }], // 最高正费率但已跌>15%禁追空！
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `CALM${String(i).padStart(2, '0')}USDT`,
      klines4h: calmKlines,
      fundingHistory: [{ fundingTime: nowMs - 8 * 3_600_000, fundingRate: (i - 5.5) * 0.0006 }],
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

test('V4.5 trend sleeve: 连续 Carver EWMAC + 多周期 Donchian + meanAbsSignal + 严守 vol20d', () => {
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

  assert.ok(btc.signal > 0.85 && btc.signal <= 1, `强上涨应输出近 +1 连续信号，实际 ${btc.signal}`);
  assert.ok(eth.signal < -0.85 && eth.signal >= -1, `强下跌应输出近 -1 连续信号，实际 ${eth.signal}`);
  assert.ok(Math.abs(sol.signal) < 0.45, `横盘震荡应输出低幅连续信号而非离散 ±1，实际 ${sol.signal}`);
  assert.ok((res.weights.get('BTCUSDT') ?? 0) > 0);
  assert.ok((res.weights.get('ETHUSDT') ?? 0) < 0);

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

  // (b) 19% 回撤（正好处于 12%→26% 正中点 frac=0.5）→ ddBrakeScale = 1 - 0.5*(1 - 0.55) = 0.775 → 高波防御
  const midDdRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 810,
    prevHighWaterUsd: 1000,
    meanAbsTrendSignal: 0.70,
  });
  assert.ok(Math.abs(midDdRes.ddBrakeScale - 0.775) < 1e-6);
  assert.equal(midDdRes.regime, 'defensive');
  assert.equal(midDdRes.regimeLabel, '高波防御');
  assert.equal(midDdRes.drawdownBrakeState, 'caution');

  // (c) 30% 回撤（超过 26% 满载）→ ddBrakeScale 锁死在 floor=0.55
  const fullDdRes = computePortfolioRiskScaling({
    rawWeights: new Map([
      ['BTCUSDT', +0.6],
      ['ETHUSDT', -0.6],
    ]),
    klines4hBySym: klinesMap,
    profile: adaptive,
    equityUsd: 700,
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

test('V4.5 stateStore V2: 100% 向后兼容存量 v1 SQLite 行并完整读写 v2/adaptive 状态', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-v4-state-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
  try {
    const traderId = 7701;
    clearV4PortfolioState(traderId);

    // 模拟线上存量 v1 JSON 落库行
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

    const upgraded = readV4PortfolioState(traderId);
    assert.equal(upgraded.version, 2);
    assert.equal(upgraded.lastAppliedProfile, 'balanced');
    assert.equal(upgraded.lastTrendRebalanceMs, 1_700_000_000_000);
    assert.deepEqual(upgraded.heldCarryLongs, ['DOGEUSDT', 'ADAUSDT']);
    assert.equal(upgraded.lastCsmomRebalanceMs, 0);
    assert.deepEqual(upgraded.heldCsmomLongs, []);
    assert.deepEqual(upgraded.cachedCsmomWeights, {});
    assert.equal(upgraded.regimeSnapshot, null);
    assert.equal(upgraded.drawdownState, null);
    assert.equal(upgraded.executionStats.totalOrders, 0);
    assert.deepEqual(upgraded.skippedByMinNotional, []);

    // 写入完整 V2 + adaptive 旗舰档状态并回读校验
    writeV4PortfolioState(traderId, {
      ...upgraded,
      version: 2,
      lastAppliedProfile: 'adaptive',
      lastCsmomRebalanceMs: 1_700_050_000_000,
      heldCsmomLongs: ['SUIUSDT'],
      heldCsmomShorts: ['LTCUSDT'],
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
        computedAtMs: 1_700_050_000_000,
      },
      drawdownState: {
        highWaterEquityUsd: 1500,
        currentDrawdownPct: 4.2,
        brakeState: 'normal',
        brakeScale: 1.0,
        brakeLabel: '正常 100%',
        updatedAtMs: 1_700_050_000_000,
      },
      executionStats: {
        ...emptyV4ExecutionStats(),
        totalOrders: 12,
        makerFills: 9,
        takerFallbacks: 3,
        estimatedFeeSavedUsd: 1.85,
        lastRebalanceMakerPct: 75,
        updatedAtMs: 1_700_050_000_000,
      },
      skippedByMinNotional: ['BTCUSDT'],
      lastUpdatedAt: '2026-06-02T00:00:00.000Z',
    });

    const roundTrip = readV4PortfolioState(traderId);
    assert.equal(roundTrip.version, 2);
    assert.equal(roundTrip.lastAppliedProfile, 'adaptive');
    assert.deepEqual(roundTrip.heldCsmomLongs, ['SUIUSDT']);
    assert.equal(roundTrip.regimeSnapshot?.regime, 'trending');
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
