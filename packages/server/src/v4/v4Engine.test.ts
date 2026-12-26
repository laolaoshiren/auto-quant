import assert from 'node:assert/strict';
import test from 'node:test';
import type { Kline, PositionView } from '@aq/shared';
import {
  buildV4RebalancePlan,
  computeCarrySleeveWeights,
  computeRealizedVol20d4h,
  computeTrailingFundingSum,
  computeTrendSleeveWeights,
  resolveV4CapitalTier,
  selectV4Universe,
  type V4RebalanceProfileParams,
} from './index.js';

function make4hKlines(count: number, startPrice: number, driftPerBar: number, amp = 0.01): Kline[] {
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
      quoteVolume: 1_000_000,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: 500_000,
    });
    px = close;
  }
  return out;
}

const TEST_PROFILE: V4RebalanceProfileParams = {
  profileId: 'balanced',
  label: '平衡 · 1.6x',
  maxGrossLeverage: 1.6,
  ctaScale: 0.55,
  carryScale: 0.85,
  maxSingleWeight: 0.28,
  catastropheStopPct: 15,
  defaultLeverage: 3,
  maxLeverage: 3,
  deadbandRatio: 0.25,
  minTradeDeltaUsd: 10,
};

test('V4 universe: 100 U 账户自动跳过 BTC(100 U 最小额) 且 300 U 解锁', () => {
  const cands = [
    { symbol: 'BTCUSDT', price: 80000, avgDailyDollarVolUsd: 5e9, minNotionalUsd: 100 },
    { symbol: 'ETHUSDT', price: 2500, avgDailyDollarVolUsd: 3e9, minNotionalUsd: 20 },
    { symbol: 'SOLUSDT', price: 140, avgDailyDollarVolUsd: 1e9, minNotionalUsd: 10 },
    { symbol: 'USDCUSDT', price: 1, avgDailyDollarVolUsd: 2e9, minNotionalUsd: 5 }, // 稳定币应剔除
    { symbol: 'TINYUSDT', price: 0.1, avgDailyDollarVolUsd: 1e6, minNotionalUsd: 5 }, // 低流动应剔除
  ];

  const small = selectV4Universe({ candidates: cands, equityUsd: 100 });
  assert.deepEqual(small.skippedByMinNotional, ['BTCUSDT']);
  assert.deepEqual(small.carrySymbols, ['ETHUSDT', 'SOLUSDT']);
  assert.deepEqual(small.trendSymbols, ['ETHUSDT', 'SOLUSDT']);
  assert.equal(small.capitalTier.carryK, 3);
  assert.equal(small.capitalTier.maxPositions, 8);

  const medium = selectV4Universe({ candidates: cands, equityUsd: 350 });
  assert.deepEqual(medium.skippedByMinNotional, []);
  assert.ok(medium.trendSymbols.includes('BTCUSDT'));
  assert.equal(medium.capitalTier.carryK, 4);
  assert.equal(medium.capitalTier.maxPositions, 12);

  assert.equal(resolveV4CapitalTier(1000).carryK, 5);
  assert.equal(resolveV4CapitalTier(1000).maxPositions, 16);
});

test('V4 carry sleeve: 严格因果去重资金费 + 多空对冲中性 + 2K 迟滞防换手', () => {
  const nowMs = Date.UTC(2026, 6, 10, 0, 0, 0);
  const klines = make4hKlines(140, 100, 0.0002, 0.01);

  // 去重 + 严格截断未来时间戳测试
  const sum = computeTrailingFundingSum(
    [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: 0.001 },
      { fundingTime: nowMs - 8 * 3_600_000 + 200, fundingRate: 0.001 }, // 同秒重复，必须忽略
      { fundingTime: nowMs + 1000, fundingRate: 0.99 }, // 未来数据，必须严格屏蔽
      { fundingTime: nowMs - 8 * 24 * 3_600_000, fundingRate: 0.5 }, // 超过 7d，必须屏蔽
    ],
    nowMs,
  );
  assert.equal(sum.count, 1);
  assert.ok(Math.abs(sum.sum - 0.001) < 1e-12);
  assert.ok((computeRealizedVol20d4h(klines) ?? 0) > 0);

  // 10 个标的：S00 最低负费率（最适合做多）→ S09 最高正费率（最适合做空）
  const items = Array.from({ length: 10 }, (_, i) => ({
    symbol: `S0${i}USDT`,
    klines4h: klines,
    fundingHistory: [
      { fundingTime: nowMs - 8 * 3_600_000, fundingRate: (i - 4.5) * 0.0005 },
      { fundingTime: nowMs - 16 * 3_600_000, fundingRate: (i - 4.5) * 0.0005 },
    ],
  }));

  // 冷启动：K=2, holdRank=4 → 做多 S00/S01，做空 S08/S09，总多空绝对值各 0.6
  const cold = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 2,
    holdRank: 4,
    prevHeldLongs: [],
    prevHeldShorts: [],
  });
  assert.deepEqual(cold.heldLongs.sort(), ['S00USDT', 'S01USDT']);
  assert.deepEqual(cold.heldShorts.sort(), ['S08USDT', 'S09USDT']);
  const sumLong = [...cold.weights.values()].filter((w) => w > 0).reduce((a, b) => a + b, 0);
  const sumShort = [...cold.weights.values()].filter((w) => w < 0).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumLong - 0.6) < 1e-6);
  assert.ok(Math.abs(sumShort + 0.6) < 1e-6);

  // 迟滞验证：若 S02 此前已持有多头，且当前排第 3 名（idx=2 < holdRank=4），必须保留 S02 避免无谓换手
  const hyst = computeCarrySleeveWeights({
    items,
    nowMs,
    k: 2,
    holdRank: 4,
    prevHeldLongs: ['S02USDT'],
    prevHeldShorts: ['S07USDT'],
  });
  assert.ok(hyst.heldLongs.includes('S02USDT'));
  assert.ok(hyst.heldShorts.includes('S07USDT'));
});

test('V4 trend sleeve: 清晰单边上涨出 +1、清晰单边下跌出 -1、总杠杆受控', () => {
  const bull = make4hKlines(380, 100, +0.004, 0.004);
  const bear = make4hKlines(380, 100, -0.004, 0.004);

  const res = computeTrendSleeveWeights({
    items: [
      { symbol: 'BTCUSDT', klines4h: bull },
      { symbol: 'ETHUSDT', klines4h: bear },
    ],
  });
  assert.equal(res.eligibleCount, 2);
  const btcDiag = res.diagnostics.find((d) => d.symbol === 'BTCUSDT')!;
  const ethDiag = res.diagnostics.find((d) => d.symbol === 'ETHUSDT')!;
  assert.equal(btcDiag.signal, 1);
  assert.equal(ethDiag.signal, -1);
  assert.ok((res.weights.get('BTCUSDT') ?? 0) > 0);
  assert.ok((res.weights.get('ETHUSDT') ?? 0) < 0);
  const gross = [...res.weights.values()].reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(gross <= 1.400001);
});

test('V4 rebalancer: 内部净额轧差 + 死区静默持仓 + 反手先平后开 + -15%灾难硬止损', () => {
  const trendWeights = new Map<string, number>([
    ['ETHUSDT', +0.40], // 0.40 * 0.55 = +0.22
    ['SOLUSDT', -0.40], // -0.40 * 0.55 = -0.22
    ['XRPUSDT', +0.40], // +0.22（与空头冲突 → 反手）
  ]);
  const carryWeights = new Map<string, number>([
    ['ETHUSDT', -0.26], // -0.26 * 0.85 = -0.221 → 与趋势 +0.22 内部抵消净权重 ≈ -0.001（低于 0.02 阈值，直接不开！）
    ['DOGEUSDT', +0.30], // +0.255（已有持仓在死区内 → hold）
  ]);

  const openPositions: PositionView[] = [
    {
      id: 1,
      traderId: 1,
      symbol: 'DOGEUSDT',
      side: 'long',
      quantity: 2400,
      entryPrice: 0.1,
      markPrice: 0.1,
      leverage: 3,
      liquidationPrice: 0.068,
      marginUsed: 80,
      notional: 240, // 目标约 255 U，差 15 U < 25% 死区（63.75 U）→ 静默 hold！
      unrealizedPnl: 0,
      unrealizedPnlPercent: 0,
      stopLoss: 0.085,
      takeProfit: null,
      peakPnlPercent: 0,
      openReasoning: 'V4 test',
      openedAt: new Date().toISOString(),
    },
    {
      id: 2,
      traderId: 1,
      symbol: 'XRPUSDT',
      side: 'short',
      quantity: 200,
      entryPrice: 1.0,
      markPrice: 1.0,
      leverage: 3,
      liquidationPrice: 1.32,
      marginUsed: 66.7,
      notional: 200, // 目标为多头 +220 U → 必须先平空再开多！
      unrealizedPnl: 0,
      unrealizedPnlPercent: 0,
      stopLoss: 1.15,
      takeProfit: null,
      peakPnlPercent: 0,
      openReasoning: 'V4 test',
      openedAt: new Date().toISOString(),
    },
  ];

  const prices: Record<string, number> = {
    ETHUSDT: 2500,
    SOLUSDT: 150,
    XRPUSDT: 1.0,
    DOGEUSDT: 0.1,
  };

  const plan = buildV4RebalancePlan({
    cycleNumber: 1,
    equityUsd: 1000,
    profile: TEST_PROFILE,
    maxPositions: 16,
    trendWeights,
    carryWeights,
    openPositions,
    markPriceOf: (s) => prices[s] ?? null,
    minNotionalOf: () => 10,
    trendRefreshed: true,
    carryRefreshed: true,
  });

  // ETHUSDT 内部净额抵消后不应出现在任何开仓里
  assert.equal(plan.entryDecisions.find((d) => d.symbol === 'ETHUSDT'), undefined);

  // DOGEUSDT 在 25% 死区内 → 不减不加，静默 hold
  assert.equal(plan.exitDecisions.find((d) => d.symbol === 'DOGEUSDT'), undefined);
  assert.equal(plan.entryDecisions.find((d) => d.symbol === 'DOGEUSDT'), undefined);
  assert.equal(plan.holdDecisions.find((d) => d.symbol === 'DOGEUSDT')?.action, 'hold');

  // XRPUSDT 反手：exitDecisions 有 close_short，entryDecisions 有 open_long 且带 -15% 灾难止损、无止盈
  const xrpClose = plan.exitDecisions.find((d) => d.symbol === 'XRPUSDT');
  const xrpOpen = plan.entryDecisions.find((d) => d.symbol === 'XRPUSDT');
  assert.equal(xrpClose?.action, 'close_short');
  assert.equal(xrpOpen?.action, 'open_long');
  assert.equal(xrpOpen?.takeProfit, null);
  assert.ok(xrpOpen?.stopLoss !== null && Math.abs((xrpOpen?.stopLoss ?? 0) - 0.85) < 1e-6);

  // SOLUSDT 新开空仓且灾难止损在 +15%
  const solOpen = plan.entryDecisions.find((d) => d.symbol === 'SOLUSDT');
  assert.equal(solOpen?.action, 'open_short');
  assert.equal(solOpen?.takeProfit, null);
  assert.ok(solOpen?.stopLoss !== null && Math.abs((solOpen?.stopLoss ?? 0) - 172.5) < 1e-6);
});
