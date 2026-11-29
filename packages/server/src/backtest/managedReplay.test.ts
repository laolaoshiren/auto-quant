/**
 * 智能托管 2.0 历史 K 线零前视回放沙箱单元测试
 * （`packages/server/src/backtest/managedReplay.test.ts`）
 *
 * 覆盖核心不变量：
 *   1. 严格零前视偏差（篡改未来 K 线不影响任意历史 bar 的 AI500 评分与开仓决策）；
 *   2. 精确手续费与净盈亏闭环（`finalEquity === initialEquity + sum(netPnl)`）；
 *   3. 同根 K 线既穿 SL 又穿 TP 时保守按 SL 结算（多空双向验证）；
 *   4. 旧 0.95×SL 紧 MAE 提前误杀 vs 2.0×SL 灾难 MAE 抗插针；
 *   5. 保本/追踪止损棘轮上移与时间止损触发；
 *   6. `compareReplayProfiles` 多套参数并排指标对比与 AI500 分档单调性审计表。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Kline } from '@aq/shared';

import {
  FIFTEEN_MIN_MS,
  aggregate15mTo4hClosed,
  buildDefaultReplayProfiles,
  compareReplayProfiles,
  formatReplayComparisonTable,
  runManagedReplay,
  type ReplayDataset,
  type ReplayProfileConfig,
} from './managedReplay.js';

/* -------------------------------------------------------------------------- */
/*  Deterministic Synthetic Kline Fixtures (Bull / Bear / Range Box)           */
/* -------------------------------------------------------------------------- */

const BASE_OPEN_MS = Date.UTC(2026, 9, 1, 0, 0, 0);

function makeBar(params: {
  index: number;
  open: number;
  high: number;
  low: number;
  close: number;
  quoteVolume: number;
  takerBuyRatio: number;
}): Kline {
  const openTime = BASE_OPEN_MS + params.index * FIFTEEN_MIN_MS;
  const closeTime = openTime + FIFTEEN_MIN_MS - 1;
  const midPrice = (params.open + params.close) / 2;
  const volume = midPrice > 0 ? params.quoteVolume / midPrice : 0;
  const takerBuyQuote = params.quoteVolume * params.takerBuyRatio;
  const takerBuyBase = volume * params.takerBuyRatio;
  return {
    openTime,
    closeTime,
    open: params.open,
    high: params.high,
    low: params.low,
    close: params.close,
    volume,
    quoteVolume: params.quoteVolume,
    trades: 250,
    takerBuyBase,
    takerBuyQuote,
  };
}

/** 构造平稳基准 BTC 序列（温和震荡），供 altcoin 计算 RS Alpha。 */
function buildFlatBenchmarkSeries(count: number, basePrice = 60_000): Kline[] {
  const out: Kline[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin(i * 0.25) * 0.0012;
    const open = price;
    const close = open * (1 + wave);
    const high = Math.max(open, close) * 1.0015;
    const low = Math.min(open, close) * 0.9985;
    out.push(
      makeBar({
        index: i,
        open,
        high,
        low,
        close,
        quoteVolume: 20_000_000,
        takerBuyRatio: 0.5,
      }),
    );
    price = close;
  }
  return out;
}

/**
 * 构造单边牛市阶梯趋势夹具：
 *   - 温和阶梯抬升 + 贴近 EMA20 蓄势整理（避免均线偏离 >2.5×ATR 被 AI500 判为追高）；
 *   - 每轮蓄势后给出放量实体真突破 + Taker 净买推进，稳定触发 AI500 strong（≥75）信号。
 */
function buildBullTrendSeries(count: number, startPrice = 100): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  const pattern = [0.002, -0.0005, 0.0018, -0.0008, 0.0015, -0.0006, 0.001, -0.0004, 0.0095, 0.0025, 0.0015, -0.0012];
  for (let i = 0; i < count; i += 1) {
    const phase = i % pattern.length;
    const isBreakout = phase === 8;
    const drift = pattern[phase]!;
    const open = price;
    const close = open * (1 + drift);
    const wickUp = isBreakout ? 0.0012 : 0.0045;
    const wickDown = isBreakout ? 0.001 : 0.0045;
    const high = Math.max(open, close) * (1 + wickUp);
    const low = Math.min(open, close) * (1 - wickDown);
    const qVol = isBreakout ? 3_500_000 : 1_000_000;
    const takerRatio = isBreakout ? 0.72 : phase >= 6 ? 0.62 : 0.56;
    out.push(
      makeBar({
        index: i,
        open,
        high,
        low,
        close,
        quoteVolume: qVol,
        takerBuyRatio: takerRatio,
      }),
    );
    price = close;
  }
  return out;
}

/**
 * 构造单边熊市阶梯趋势夹具（与牛市对称，空头三周期共振 + 蓄势放量破位 + Taker 净卖）。
 */
function buildBearTrendSeries(count: number, startPrice = 200): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  const pattern = [-0.002, 0.0005, -0.0018, 0.0008, -0.0015, 0.0006, -0.001, 0.0004, -0.0095, -0.0025, -0.0015, 0.0012];
  for (let i = 0; i < count; i += 1) {
    const phase = i % pattern.length;
    const isBreakdown = phase === 8;
    const drift = pattern[phase]!;
    const open = price;
    const close = Math.max(1, open * (1 + drift));
    const wickUp = isBreakdown ? 0.001 : 0.0045;
    const wickDown = isBreakdown ? 0.0012 : 0.0045;
    const high = Math.max(open, close) * (1 + wickUp);
    const low = Math.min(open, close) * (1 - wickDown);
    const qVol = isBreakdown ? 3_500_000 : 1_000_000;
    const takerRatio = isBreakdown ? 0.28 : phase >= 6 ? 0.38 : 0.44;
    out.push(
      makeBar({
        index: i,
        open,
        high,
        low,
        close,
        quoteVolume: qVol,
        takerBuyRatio: takerRatio,
      }),
    );
    price = close;
  }
  return out;
}

/**
 * 构造震荡箱体夹具（均值回归拉锯，频繁假突破与扫损）。
 */
function buildRangeBoxSeries(count: number, midPrice = 50): Kline[] {
  const out: Kline[] = [];
  let prevClose = midPrice;
  for (let i = 0; i < count; i += 1) {
    const target = midPrice * (1 + Math.sin(i * 0.45) * 0.025);
    const open = prevClose;
    const close = target;
    const high = Math.max(open, close) * 1.006;
    const low = Math.min(open, close) * 0.994;
    const takerRatio = close >= open ? 0.52 : 0.48;
    out.push(
      makeBar({
        index: i,
        open,
        high,
        low,
        close,
        quoteVolume: 1_200_000,
        takerBuyRatio: takerRatio,
      }),
    );
    prevClose = close;
  }
  return out;
}

function makeTestProfile(overrides: Partial<ReplayProfileConfig> = {}): ReplayProfileConfig {
  return {
    id: 'test_profile',
    name: '测试配置',
    baseProfile: 'aggressive',
    riskPerTradePercent: 4.0,
    maxDirectionalRiskPercent: 12.0,
    minScoreThreshold: 75,
    allowWatchTier: false,
    breakevenTriggerR: 1.5,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    trailingStartR: 2.5,
    trailingAtrMultiple: 2.5,
    trailingFloorPct: 3.0,
    maeMultipleOfSl: 2.0,
    timeStopHours: 24,
    timeStopMinProgressR: 0.3,
    roundTripFeeRate: 0.001,
    initialEquity: 100,
    maxLeverage: 15,
    slippageBps: 3,
    entryMode: 'market',
    warmupBars15m: 64,
    minNotionalOverride: 5,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/*  Test 1: Zero Look-Ahead Bias                                               */
/* -------------------------------------------------------------------------- */

test('零前视偏差：篡改 cutoff 之后的未来 K 线，绝不影响 cutoff 及之前的评分与开仓决策', () => {
  const totalBars = 240;
  const cutoffBar = 185;

  const btcA = buildFlatBenchmarkSeries(totalBars);
  const solA = buildBullTrendSeries(totalBars, 100);
  const ethA = buildBearTrendSeries(totalBars, 200);

  // 构造 B：0..cutoffBar 逐字节完全一致；cutoffBar+1 之后极端暴跌/暴涨篡改
  const btcB = btcA.map((k, idx) =>
    idx <= cutoffBar
      ? { ...k }
      : {
          ...k,
          open: k.open * 0.4,
          high: k.high * 0.45,
          low: k.low * 0.3,
          close: k.close * 0.35,
          quoteVolume: k.quoteVolume * 15,
        },
  );
  const solB = solA.map((k, idx) =>
    idx <= cutoffBar
      ? { ...k }
      : {
          ...k,
          open: k.open * 0.3,
          high: k.high * 0.32,
          low: k.low * 0.2,
          close: k.close * 0.25,
          quoteVolume: k.quoteVolume * 20,
          takerBuyQuote: k.quoteVolume * 0.05,
        },
  );
  const ethB = ethA.map((k, idx) =>
    idx <= cutoffBar
      ? { ...k }
      : {
          ...k,
          open: k.open * 3.0,
          high: k.high * 3.5,
          low: k.low * 2.8,
          close: k.close * 3.2,
          quoteVolume: k.quoteVolume * 20,
          takerBuyQuote: k.quoteVolume * 0.95,
        },
  );

  // 同步验证 4h 聚合函数本身零前视：前缀一致时已收盘 4h 完全相同
  const agg4hA = aggregate15mTo4hClosed(solA.slice(0, cutoffBar + 1));
  const agg4hB = aggregate15mTo4hClosed(solB.slice(0, cutoffBar + 1));
  assert.deepEqual(agg4hA, agg4hB);

  const profile = makeTestProfile({ recordTrace: true, minScoreThreshold: 75, allowWatchTier: false });

  const repA = runManagedReplay(
    {
      label: 'Dataset A',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btcA },
        { symbol: 'SOLUSDT', klines15m: solA },
        { symbol: 'ETHUSDT', klines15m: ethA },
      ],
    },
    profile,
  );
  const repB = runManagedReplay(
    {
      label: 'Dataset B (future mutated)',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btcB },
        { symbol: 'SOLUSDT', klines15m: solB },
        { symbol: 'ETHUSDT', klines15m: ethB },
      ],
    },
    profile,
  );

  assert.ok(repA.trace && repB.trace, 'trace 必须开启并输出');
  const tracePrefixA = repA.trace.filter((e) => e.barIndex <= cutoffBar);
  const tracePrefixB = repB.trace.filter((e) => e.barIndex <= cutoffBar);
  assert.ok(tracePrefixA.length > 0, 'cutoff 之前必须存在有效评分轨迹');
  assert.deepEqual(
    tracePrefixA,
    tracePrefixB,
    '修改 cutoff 之后的未来 K 线，不得改变 cutoff 及之前任何一根 bar 的评分与动作',
  );

  const entriesPrefixA = repA.trades
    .filter((t) => t.entryBarIndex <= cutoffBar)
    .map((t) => ({
      symbol: t.symbol,
      side: t.side,
      entryBarIndex: t.entryBarIndex,
      entryPrice: t.entryPrice,
      initialStopLoss: t.initialStopLoss,
      quantity: t.quantity,
      entryScore: t.entryScore,
      entryTier: t.entryTier,
    }));
  const entriesPrefixB = repB.trades
    .filter((t) => t.entryBarIndex <= cutoffBar)
    .map((t) => ({
      symbol: t.symbol,
      side: t.side,
      entryBarIndex: t.entryBarIndex,
      entryPrice: t.entryPrice,
      initialStopLoss: t.initialStopLoss,
      quantity: t.quantity,
      entryScore: t.entryScore,
      entryTier: t.entryTier,
    }));

  assert.ok(entriesPrefixA.length >= 1, 'cutoff 之前应至少产生 1 笔有效开仓以验证开仓零前视');
  assert.deepEqual(
    entriesPrefixA,
    entriesPrefixB,
    '修改未来 K 线后，历史已开仓的入场价/数量/止损/评分必须逐字段完全一致',
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 2: Exact Fee & Net PnL Accounting Closed-Loop                         */
/* -------------------------------------------------------------------------- */

test('精确手续费与净盈亏闭环：牛市/熊市/震荡三行情严格满足 finalEquity === initialEquity + sum(netPnl)', () => {
  const bars = 240;
  const dataset: ReplayDataset = {
    label: 'Multi-Regime Accounting Test',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBenchmarkSeries(bars) },
      { symbol: 'SOLUSDT', klines15m: buildBullTrendSeries(bars, 100) },
      { symbol: 'XMRUSDT', klines15m: buildBearTrendSeries(bars, 220) },
      { symbol: 'ZECUSDT', klines15m: buildRangeBoxSeries(bars, 45) },
    ],
  };

  const profile = makeTestProfile({
    initialEquity: 50,
    roundTripFeeRate: 0.001,
    slippageBps: 5,
    minScoreThreshold: 60,
    allowWatchTier: true,
    entryMode: 'market',
  });

  const report = runManagedReplay(dataset, profile);
  assert.ok(report.totalTrades >= 2, `期望至少 2 笔成交，实际 ${report.totalTrades}`);

  let sumGross = 0;
  let sumFees = 0;
  let sumNet = 0;
  for (const t of report.trades) {
    const expectedFee =
      (t.entryPrice * t.quantity + t.exitPrice * t.quantity) * (profile.roundTripFeeRate / 2);
    assert.ok(
      Math.abs(t.fee - expectedFee) < 1e-9,
      `单笔手续费必须精确等于 (入场名义+出场名义)*单边费率，差值=${Math.abs(t.fee - expectedFee)}`,
    );
    const expectedGross =
      t.side === 'long'
        ? (t.exitPrice - t.entryPrice) * t.quantity
        : (t.entryPrice - t.exitPrice) * t.quantity;
    assert.ok(Math.abs(t.grossPnl - expectedGross) < 1e-9, '单笔毛盈亏公式必须精确');
    assert.ok(
      Math.abs(t.netPnl - (t.grossPnl - t.fee)) < 1e-9,
      '单笔净盈亏必须严格等于 grossPnl - fee',
    );
    assert.ok(t.fee > 0, '非零费率下每笔交易必须扣除正手续费');

    sumGross += t.grossPnl;
    sumFees += t.fee;
    sumNet += t.netPnl;
  }

  assert.ok(Math.abs(report.totalFees - sumFees) < 1e-9, '总手续费必须等于逐笔之和');
  assert.ok(Math.abs(report.totalNetPnl - sumNet) < 1e-9, '总净盈亏必须等于逐笔净盈亏之和');
  assert.ok(
    Math.abs(report.totalNetPnl - (sumGross - sumFees)) < 1e-9,
    '总净盈亏必须等于总毛盈亏减总手续费',
  );
  assert.ok(
    Math.abs(report.finalEquity - (report.initialEquity + sumNet)) < 1e-9,
    `最终净值闭环校验失败: final=${report.finalEquity}, expected=${report.initialEquity + sumNet}`,
  );
  assert.ok(report.maxDrawdownPct >= 0 && report.maxDrawdownPct <= 100, 'MaxDD% 必须在合法范围 [0, 100]');
});

/* -------------------------------------------------------------------------- */
/*  Test 3: Conservative Same-Bar SL + TP Collision Resolution                 */
/* -------------------------------------------------------------------------- */

test('保守撮合：同根 15m K 线既穿 SL 又穿 TP 时，多空双向均严格按 SL 结算', () => {
  const bars = 210;
  const btc = buildFlatBenchmarkSeries(bars);
  const bull = buildBullTrendSeries(bars, 100);

  const probeProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    maeMultipleOfSl: 0, // 关闭 MAE 以纯粹测试 SL vs TP 同根优先级
    slippageBps: 0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
  });

  // --- 3a. 多头同根既穿 SL 又穿 TP ---
  const probeReport = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: bull },
      ],
    },
    probeProfile,
  );
  const firstLong = probeReport.trades.find((t) => t.symbol === 'SOLUSDT' && t.side === 'long');
  assert.ok(firstLong, '牛市夹具应触发至少一笔 SOLUSDT 多单');

  const conflictBarIdx = firstLong.entryBarIndex + 1;
  assert.ok(conflictBarIdx < bull.length);
  const mutatedBull = bull.map((k, idx) =>
    idx === conflictBarIdx
      ? {
          ...k,
          low: firstLong.initialStopLoss * 0.9,
          high: (firstLong.takeProfit ?? firstLong.entryPrice * 1.2) * 1.2,
          close: (firstLong.takeProfit ?? firstLong.entryPrice * 1.2) * 1.15,
        }
      : { ...k },
  );

  const conflictLongReport = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: mutatedBull },
      ],
    },
    probeProfile,
  );
  const settledLong = conflictLongReport.trades.find(
    (t) => t.symbol === 'SOLUSDT' && t.entryBarIndex === firstLong.entryBarIndex,
  );
  assert.ok(settledLong, '同根双穿测试中首笔多单必须存在');
  assert.equal(settledLong.exitBarIndex, conflictBarIdx, '必须在冲突 K 线当根离场');
  assert.equal(
    settledLong.closeReason,
    'stop_loss',
    '多单同根既穿 SL 又穿 TP 时必须保守按 stop_loss 结算',
  );
  assert.ok(settledLong.exitPrice <= settledLong.initialStopLoss + 1e-9, '多单止损成交价不得优于 SL');

  // --- 3b. 空头同根既穿 SL 又穿 TP ---
  const bear = buildBearTrendSeries(bars, 200);
  const bearProbe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'XMRUSDT', klines15m: bear },
      ],
    },
    probeProfile,
  );
  const firstShort = bearProbe.trades.find((t) => t.symbol === 'XMRUSDT' && t.side === 'short');
  assert.ok(firstShort, '熊市夹具应触发至少一笔 XMRUSDT 空单');

  const shortConflictIdx = firstShort.entryBarIndex + 1;
  assert.ok(shortConflictIdx < bear.length);
  const mutatedBear = bear.map((k, idx) =>
    idx === shortConflictIdx
      ? {
          ...k,
          high: firstShort.initialStopLoss * 1.1,
          low: (firstShort.takeProfit ?? firstShort.entryPrice * 0.8) * 0.8,
          close: (firstShort.takeProfit ?? firstShort.entryPrice * 0.8) * 0.85,
        }
      : { ...k },
  );

  const conflictShortReport = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'XMRUSDT', klines15m: mutatedBear },
      ],
    },
    probeProfile,
  );
  const settledShort = conflictShortReport.trades.find(
    (t) => t.symbol === 'XMRUSDT' && t.entryBarIndex === firstShort.entryBarIndex,
  );
  assert.ok(settledShort, '同根双穿测试中首笔空单必须存在');
  assert.equal(settledShort.exitBarIndex, shortConflictIdx, '必须在冲突 K 线当根离场');
  assert.equal(
    settledShort.closeReason,
    'stop_loss',
    '空单同根既穿 SL 又穿 TP 时必须保守按 stop_loss 结算',
  );
  assert.ok(
    settledShort.exitPrice >= settledShort.initialStopLoss - 1e-9,
    '空单止损成交价不得优于 SL',
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 4: Tight 0.95xSL MAE vs Disaster 2.0xSL MAE                           */
/* -------------------------------------------------------------------------- */

test('MAE 机制对比：旧 0.95×SL 紧 MAE 在未触 SL 的插针处提前强平，而 2.0×SL 灾难 MAE 可抗住插针吃到止盈', () => {
  const bars = 210;
  const btc = buildFlatBenchmarkSeries(bars);
  const bull = buildBullTrendSeries(bars, 100);

  const base = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    slippageBps: 0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
    maeMultipleOfSl: 2.0,
  });

  const probe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: bull },
      ],
    },
    base,
  );
  const firstLong = probe.trades.find((t) => t.symbol === 'SOLUSDT' && t.side === 'long');
  assert.ok(firstLong && firstLong.takeProfit !== null, '需有首笔多单与 TP');

  const slDist = firstLong.entryPrice - firstLong.initialStopLoss;
  // 在开仓后第 1 根插针到 97% SL 距离（已越过 0.95×SL MAE，但未触及 1.00×SL 止损），随后第 2 根直达 TP
  const wickIdx = firstLong.entryBarIndex + 1;
  const tpIdx = firstLong.entryBarIndex + 2;
  assert.ok(tpIdx < bull.length);

  const scenario = bull.map((k, idx) => {
    if (idx === wickIdx) {
      return {
        ...k,
        open: firstLong.entryPrice,
        low: firstLong.entryPrice - slDist * 0.97,
        high: firstLong.entryPrice * 1.005,
        close: firstLong.entryPrice * 1.002,
      };
    }
    if (idx === tpIdx) {
      return {
        ...k,
        open: firstLong.entryPrice * 1.002,
        low: firstLong.entryPrice,
        high: firstLong.takeProfit! * 1.02,
        close: firstLong.takeProfit! * 1.01,
      };
    }
    return { ...k };
  });

  const dataset: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc },
      { symbol: 'SOLUSDT', klines15m: scenario },
    ],
  };

  const tightMaeRep = runManagedReplay(dataset, { ...base, id: 'tight', maeMultipleOfSl: 0.95 });
  const wideMaeRep = runManagedReplay(dataset, { ...base, id: 'wide', maeMultipleOfSl: 2.0 });

  const tightTrade = tightMaeRep.trades.find(
    (t) => t.symbol === 'SOLUSDT' && t.entryBarIndex === firstLong.entryBarIndex,
  );
  const wideTrade = wideMaeRep.trades.find(
    (t) => t.symbol === 'SOLUSDT' && t.entryBarIndex === firstLong.entryBarIndex,
  );

  assert.ok(tightTrade && wideTrade);
  assert.equal(tightTrade.closeReason, 'mae_stop', '0.95×SL MAE 应在未触 SL 的 97% 插针处提前强平');
  assert.ok(tightTrade.netPnl < 0, '提前被紧 MAE 洗出必然亏损');
  assert.equal(wideTrade.closeReason, 'take_profit', '2.0×SL 灾难 MAE 应扛住插针并在下一根吃到止盈');
  assert.ok(wideTrade.netPnl > 0, '扛住插针后止盈必须净盈利');
});

/* -------------------------------------------------------------------------- */
/*  Test 5: Breakeven Ratchet & Time Stop Mechanics                            */
/* -------------------------------------------------------------------------- */

test('保本棘轮与时间止损：拉升达标后保本位锁利离场；横盘超时未进展触发 time_stop', () => {
  const bars = 220;
  const btc = buildFlatBenchmarkSeries(bars);
  const bull = buildBullTrendSeries(bars, 100);

  const baseProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    slippageBps: 0,
    maeMultipleOfSl: 2.0,
    breakevenTriggerR: 1.2,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    trailingStartR: 3.0,
    takeProfitRMultiple: 5.0,
    timeStopHours: 0,
  });

  const probe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: bull },
      ],
    },
    baseProfile,
  );
  const firstLong = probe.trades.find((t) => t.symbol === 'SOLUSDT' && t.side === 'long');
  assert.ok(firstLong, '需有首笔多单');

  const slDist = firstLong.entryPrice - firstLong.initialStopLoss;
  // 5a) 第 1 根收盘拉到 +1.6R（≥1.2R 且价格涨幅≥1.5%），触发保本棘轮；第 2 根回撤穿保本位
  const rallyIdx = firstLong.entryBarIndex + 1;
  const pullbackIdx = firstLong.entryBarIndex + 2;
  const rallyClose = firstLong.entryPrice + Math.max(slDist * 1.6, firstLong.entryPrice * 0.025);
  const beScenario = bull.map((k, idx) => {
    if (idx === rallyIdx) {
      return {
        ...k,
        open: firstLong.entryPrice,
        low: firstLong.entryPrice * 0.999,
        high: rallyClose * 1.002,
        close: rallyClose,
      };
    }
    if (idx === pullbackIdx) {
      return {
        ...k,
        open: rallyClose,
        high: rallyClose,
        low: firstLong.entryPrice * 0.995,
        close: firstLong.entryPrice * 0.998,
      };
    }
    return { ...k };
  });

  const beRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: beScenario },
      ],
    },
    baseProfile,
  );
  const beTrade = beRep.trades.find(
    (t) => t.symbol === 'SOLUSDT' && t.entryBarIndex === firstLong.entryBarIndex,
  );
  assert.ok(beTrade);
  assert.equal(beTrade.closeReason, 'breakeven_stop', '达标后回撤必须以 breakeven_stop 离场');
  assert.ok(beTrade.finalStopLoss > beTrade.entryPrice, '含费率缓冲保本位必须严格高于多单入场价');
  assert.ok(beTrade.netPnl > 0, '含 0.12% 费率缓冲保本离场扣费后仍须为正净盈亏');

  // 5b) 横盘 5 小时（20 根 15m）无进展，在 timeStopHours=4 时触发 time_stop
  const flatScenario = bull.map((k, idx) =>
    idx > firstLong.entryBarIndex
      ? {
          ...k,
          open: firstLong.entryPrice,
          high: firstLong.entryPrice * 1.001,
          low: firstLong.entryPrice * 0.999,
          close: firstLong.entryPrice,
        }
      : { ...k },
  );
  const tsRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: flatScenario },
      ],
    },
    { ...baseProfile, breakevenTriggerR: 0, timeStopHours: 4, timeStopMinProgressR: 0.3 },
  );
  const tsTrade = tsRep.trades.find(
    (t) => t.symbol === 'SOLUSDT' && t.entryBarIndex === firstLong.entryBarIndex,
  );
  assert.ok(tsTrade);
  assert.equal(tsTrade.closeReason, 'time_stop', '横盘到期未达 minProgressR 必须触发 time_stop');
  assert.ok(tsTrade.holdingHours >= 4, '触发时间止损时持仓时长必须 ≥ 4 小时');
});

/* -------------------------------------------------------------------------- */
/*  Test 6: compareReplayProfiles & AI500 Tier Monotonicity Audit              */
/* -------------------------------------------------------------------------- */

test('compareReplayProfiles 并排对比多套参数并正确输出 AI500 分档单调性审计与中文报表', () => {
  const bars = 260;
  const dataset: ReplayDataset = {
    label: '合成多行情综合测试集（牛/熊/震荡）',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBenchmarkSeries(bars) },
      { symbol: 'SOLUSDT', klines15m: buildBullTrendSeries(bars, 100), fundingRate: -0.00025 },
      { symbol: 'XMRUSDT', klines15m: buildBearTrendSeries(bars, 220), fundingRate: 0.0003 },
      { symbol: 'ZECUSDT', klines15m: buildRangeBoxSeries(bars, 45), fundingRate: 0.0001 },
    ],
  };

  const profiles = buildDefaultReplayProfiles(50);
  const comparison = compareReplayProfiles(dataset, profiles);

  assert.equal(comparison.reports.length, profiles.length, '对比报告数量必须与输入配置组一致');
  assert.equal(comparison.symbols.length, 4);
  assert.equal(comparison.barCount, bars);
  assert.ok(comparison.bestByReturn !== null);
  assert.ok(comparison.bestByProfitFactor !== null);
  assert.ok(comparison.lowestDrawdown !== null);

  for (const r of comparison.reports) {
    // 每套配置均满足资金闭环与分档账目闭环
    const tradeSumNet = r.trades.reduce((s, t) => s + t.netPnl, 0);
    assert.ok(Math.abs(r.finalEquity - (r.initialEquity + tradeSumNet)) < 1e-9);

    const bStrong = r.tierAudit.buckets.strong;
    const bWatch = r.tierAudit.buckets.watch;
    const bSkip = r.tierAudit.buckets.skip;
    assert.equal(
      bStrong.trades + bWatch.trades + bSkip.trades,
      r.totalTrades,
      `${r.profileId}: AI500 三档笔数之和必须等于总交易数`,
    );
    assert.ok(
      Math.abs(bStrong.netPnl + bWatch.netPnl + bSkip.netPnl - r.totalNetPnl) < 1e-2,
      `${r.profileId}: AI500 三档净盈亏之和必须等于总净盈亏`,
    );
    assert.ok(
      ['monotonic_positive', 'inverted', 'mixed', 'insufficient'].includes(r.tierAudit.status),
    );
  }

  // 验证仅强关注配置（v2_aggressive）绝不放行 watch / skip 档
  const v2Agg = comparison.reports.find((r) => r.profileId === 'v2_aggressive')!;
  assert.ok(v2Agg.totalTrades >= 1, '新进取配置在单边牛/熊行情中应产生有效强关注交易');
  assert.equal(v2Agg.tierAudit.buckets.watch.trades, 0, '仅强关注配置不得开出 watch 档单');
  assert.equal(v2Agg.tierAudit.buckets.skip.trades, 0, '仅强关注配置不得开出 skip 档单');

  // 验证全档审计配置至少覆盖 strong 与非 strong 档位
  const auditRep = comparison.reports.find((r) => r.profileId === 'ai500_all_tiers_audit')!;
  assert.ok(auditRep.totalTrades >= 3, '全档审计配置在合成三行情集上应产生足够样本');
  assert.ok(auditRep.tierAudit.buckets.strong.trades >= 1, '全档审计配置应包含 strong 档成交');

  // 验证中文格式化报表输出结构完整
  const table = formatReplayComparisonTable(comparison);
  assert.ok(table.includes('多策略核心绩效并排对比'));
  assert.ok(table.includes('平仓原因分布'));
  assert.ok(table.includes('AI500 评分分档单调性审计'));
  assert.ok(table.includes('strong (≥75)'));
  assert.ok(table.includes('watch (65–74)'));
  assert.ok(table.includes('skip (<65)'));
});
