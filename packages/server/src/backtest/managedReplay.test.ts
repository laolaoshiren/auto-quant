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

import { MANAGED_RISK_PROFILES, type Kline } from '@aq/shared';

import {
  FIFTEEN_MIN_MS,
  REALISTIC_STOP_SLIPPAGE_BPS,
  aggregate15mTo4hClosed,
  buildDefaultReplayProfiles,
  classifyBtc4hMacroRegime,
  compareReplayProfiles,
  computeDeflatedSharpeRatio,
  formatReplayComparisonTable,
  runManagedReplay,
  runWalkForwardReplay,
  runWalkForwardReplayAsync,
  type ReplayDataset,
  type ReplayFundingPoint,
  type ReplayOiPoint,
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

/* -------------------------------------------------------------------------- */
/*  Test 7: Historical OI Series (Zero Look-Ahead) & 8h Funding Cashflows      */
/* -------------------------------------------------------------------------- */

test('历史 OI 时序零前视注入与真实 8h 资金费多空现金流精确对平', () => {
  const bars = 260;
  const btc = buildFlatBenchmarkSeries(bars);
  const sol = buildBullTrendSeries(bars, 100);
  const xmr = buildBearTrendSeries(bars, 200);

  // 构造持续增仓的真实 OI 时序（每 15m 观测一次，每小时约 +4% 增仓，显著推高 OI 共振分）
  const makeRisingOi = (klines: readonly Kline[], startOi: number): ReplayOiPoint[] =>
    klines.map((k, idx) => ({
      timestamp: k.closeTime,
      openInterestUsd: startOi * Math.pow(1.01, idx),
    }));

  // 构造每 8h 结算一次的强正资金费率（+0.001 = +0.10% / 8h，便于清晰检验多付空收）
  const makeFundingSeries = (klines: readonly Kline[], rate: number): ReplayFundingPoint[] => {
    const out: ReplayFundingPoint[] = [];
    const firstMs = klines[0]!.openTime;
    const lastMs = klines[klines.length - 1]!.closeTime;
    const eightHours = 8 * 3_600_000;
    const firstSettle = Math.ceil(firstMs / eightHours) * eightHours;
    for (let ts = firstSettle; ts <= lastMs; ts += eightHours) {
      out.push({ fundingTime: ts, fundingRate: rate });
    }
    return out;
  };

  const solOiA = makeRisingOi(sol, 50_000_000);
  const cutoffBar = 180;
  const cutoffTime = sol[cutoffBar]!.closeTime;
  // 篡改 cutoff 之后的未来 OI（暴跌 99%）
  const solOiB = solOiA.map((p) =>
    p.timestamp <= cutoffTime ? { ...p } : { ...p, openInterestUsd: p.openInterestUsd * 0.01 },
  );

  const solFunding = makeFundingSeries(sol, 0.001);
  const xmrFunding = makeFundingSeries(xmr, 0.001);

  const profile = makeTestProfile({
    recordTrace: true,
    minScoreThreshold: 70,
    allowWatchTier: true,
    entryMode: 'market',
    takeProfitRMultiple: 6.0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
  });

  const repNoOi = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: sol },
      ],
    },
    profile,
  );
  const repOiA = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: sol, oiSeries: solOiA, fundingSeries: solFunding },
        { symbol: 'XMRUSDT', klines15m: xmr, oiSeries: makeRisingOi(xmr, 40_000_000), fundingSeries: xmrFunding },
      ],
    },
    profile,
  );
  const repOiB = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: sol, oiSeries: solOiB, fundingSeries: solFunding },
        { symbol: 'XMRUSDT', klines15m: xmr, oiSeries: makeRisingOi(xmr, 40_000_000), fundingSeries: xmrFunding },
      ],
    },
    profile,
  );

  // 1) 真实增仓 OI 注入后，SOLUSDT 评分均值应高于缺 OI（恒中性 9 分）版本
  const avgScoreNoOi =
    repNoOi.trace!.filter((t) => t.symbol === 'SOLUSDT').reduce((s, t) => s + t.score, 0) /
    Math.max(1, repNoOi.trace!.filter((t) => t.symbol === 'SOLUSDT').length);
  const avgScoreWithOi =
    repOiA.trace!.filter((t) => t.symbol === 'SOLUSDT').reduce((s, t) => s + t.score, 0) /
    Math.max(1, repOiA.trace!.filter((t) => t.symbol === 'SOLUSDT').length);
  assert.ok(
    avgScoreWithOi > avgScoreNoOi + 1.0,
    `真实增仓 OI 注入应显著抬升 AI500 评分（无OI=${avgScoreNoOi.toFixed(2)}, 有OI=${avgScoreWithOi.toFixed(2)}）`,
  );

  // 2) 零前视校验：篡改 cutoff 之后未来 OI 绝不影响 cutoff 及之前的评分轨迹
  const tracePrefixA = repOiA.trace!.filter((t) => t.barIndex <= cutoffBar);
  const tracePrefixB = repOiB.trace!.filter((t) => t.barIndex <= cutoffBar);
  assert.deepEqual(tracePrefixA, tracePrefixB, '未来 OI 变动绝不得污染历史 bar 评分与决策');

  // 3) 真实 8h 资金费现金流符号校验：正费率下多单付负费、空单收正费，且严格资金闭环
  const longWithFunding = repOiA.trades.filter((t) => t.side === 'long' && t.fundingFee !== 0);
  const shortWithFunding = repOiA.trades.filter((t) => t.side === 'short' && t.fundingFee !== 0);
  assert.ok(longWithFunding.length >= 1, '应有跨过 8h 结算点的多单结算资金费');
  assert.ok(shortWithFunding.length >= 1, '应有跨过 8h 结算点的空单结算资金费');
  assert.ok(
    longWithFunding.every((t) => t.fundingFee < 0),
    '正资金费率下多单必须支付资金费（fundingFee < 0）',
  );
  assert.ok(
    shortWithFunding.every((t) => t.fundingFee > 0),
    '正资金费率下空单必须收取资金费（fundingFee > 0）',
  );

  let sumNet = 0;
  let sumFunding = 0;
  for (const t of repOiA.trades) {
    assert.ok(
      Math.abs(t.netPnl - (t.grossPnl - t.fee + t.fundingFee)) < 1e-9,
      '含资金费交易必须严格满足 netPnl === grossPnl - fee + fundingFee',
    );
    sumNet += t.netPnl;
    sumFunding += t.fundingFee;
  }
  assert.ok(Math.abs(repOiA.totalFundingFee - sumFunding) < 1e-9);
  assert.ok(
    Math.abs(repOiA.finalEquity - (repOiA.initialEquity + sumNet)) < 1e-9,
    '含资金费回放必须严格满足 finalEquity === initialEquity + sum(netPnl)',
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 8: Maker TP (2bps vs 5bps), Isolated Liquidation & Circuit Breaker    */
/* -------------------------------------------------------------------------- */

test('Maker TP 2bps 降摩擦、逐仓强平线模拟与日亏/总回撤熔断校验', () => {
  const bars = 210;
  const btc = buildFlatBenchmarkSeries(bars);
  const bull = buildBullTrendSeries(bars, 100);

  // --- 8a) Maker TP 2bps vs Taker TP 5bps ---
  const baseTpProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    slippageBps: 0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
    maeMultipleOfSl: 0,
    roundTripFeeRate: 0.001, // 5bps/side
    takeProfitRMultiple: 2.0,
  });

  const probe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: bull },
      ],
    },
    baseTpProfile,
  );
  const firstLong = probe.trades.find((t) => t.symbol === 'SOLUSDT' && t.side === 'long');
  assert.ok(firstLong && firstLong.takeProfit !== null);

  // 让首笔多单在下一根直达 TP
  const tpIdx = firstLong.entryBarIndex + 1;
  const tpScenario = bull.map((k, idx) =>
    idx === tpIdx
      ? {
          ...k,
          open: firstLong.entryPrice,
          low: firstLong.entryPrice,
          high: firstLong.takeProfit! * 1.02,
          close: firstLong.takeProfit! * 1.01,
        }
      : { ...k },
  );

  const takerRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: tpScenario },
      ],
    },
    { ...baseTpProfile, makerTakeProfit: false },
  );
  const makerRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: tpScenario },
      ],
    },
    { ...baseTpProfile, makerTakeProfit: true, makerFeeRate: 0.0002 },
  );

  const takerT = takerRep.trades.find((t) => t.entryBarIndex === firstLong.entryBarIndex)!;
  const makerT = makerRep.trades.find((t) => t.entryBarIndex === firstLong.entryBarIndex)!;
  assert.equal(takerT.closeReason, 'take_profit');
  assert.equal(makerT.closeReason, 'take_profit');
  assert.ok(makerT.fee < takerT.fee, 'Maker TP (2bps) 手续费必须严格低于 Taker TP (5bps)');
  const expectedSaved = makerT.exitPrice * makerT.quantity * (0.0005 - 0.0002);
  assert.ok(Math.abs((takerT.fee - makerT.fee) - expectedSaved) < 1e-9);
  assert.ok(makerT.netPnl > takerT.netPnl);

  // --- 8b) 逐仓保守强平线模拟（高杠杆导致强平线比 SL 更近时触发 liquidation） ---
  const highLevProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    slippageBps: 0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
    maeMultipleOfSl: 0,
    stopLossAtrMultiple: 5.0, // 宽止损 (~5%)
    maxLeverage: 50, // 50x 逐仓强平距仅 ~1.5%，比 5% SL 更近！
    simulateLiquidation: true,
  });

  const liqProbe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: bull },
      ],
    },
    highLevProfile,
  );
  const liqFirst = liqProbe.trades.find((t) => t.symbol === 'SOLUSDT');
  assert.ok(liqFirst, '高杠杆测试应有首笔开仓');

  // 构造下根暴跌 -2.5%（已穿 50x 强平线 ~1.5%，但未穿 ~5% SL）
  const crashIdx = liqFirst.entryBarIndex + 1;
  const crashScenario = bull.map((k, idx) =>
    idx === crashIdx
      ? {
          ...k,
          open: liqFirst.entryPrice,
          high: liqFirst.entryPrice,
          low: liqFirst.entryPrice * 0.975,
          close: liqFirst.entryPrice * 0.99,
        }
      : { ...k },
  );

  const liqRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: crashScenario },
      ],
    },
    highLevProfile,
  );
  const liqTrade = liqRep.trades.find((t) => t.entryBarIndex === liqFirst.entryBarIndex)!;
  assert.equal(liqTrade.closeReason, 'liquidation', '强平线比 SL 更近且被跌穿时必须按 liquidation 结算');
  assert.ok(liqRep.liquidationCount >= 1);

  // 开启 Switch A 强平距 ≥ 2.5×SL 护栏后，杠杆被自动钳制至安全档，同一暴跌不再触发强平
  const safeLevRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: crashScenario },
      ],
    },
    { ...highLevProfile, minLiqToSlMultiple: 2.5 },
  );
  const safeTrade = safeLevRep.trades.find((t) => t.entryBarIndex === liqFirst.entryBarIndex);
  assert.ok(safeTrade);
  assert.notEqual(safeTrade.closeReason, 'liquidation', '启用 2.5×SL 强平距护栏后应自动降杠杆避免强平');
  assert.ok(safeTrade.leverage < liqTrade.leverage);

  // --- 8c) 日亏 / 总回撤硬熔断模拟 ---
  const cbScenario = bull.map((k, idx) =>
    idx === firstLong.entryBarIndex + 1
      ? {
          ...k,
          open: firstLong.entryPrice * 0.85,
          high: firstLong.entryPrice * 0.86,
          low: firstLong.entryPrice * 0.84,
          close: firstLong.entryPrice * 0.85,
        }
      : { ...k },
  );
  const cbRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: cbScenario },
      ],
    },
    makeTestProfile({
      minScoreThreshold: 75,
      allowWatchTier: false,
      entryMode: 'market',
      riskPerTradePercent: 6.0,
      enableCircuitBreaker: true,
      maxDailyLossPercent: 4.0,
      maxTotalDrawdownPercent: 5.0,
      recordTrace: true,
    }),
  );
  assert.ok(
    cbRep.totalDrawdownHalted || cbRep.circuitBreakerTriggeredDays >= 1,
    '触发回撤阈值后必须激活日亏或总回撤硬熔断',
  );
  assert.ok(
    cbRep.trace!.some(
      (t) =>
        t.reason === 'total_dd_circuit_breaker' || t.reason === 'daily_circuit_breaker',
    ),
    '熔断激活后必须阻断后续新开仓并记录熔断跳过原因',
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 9: BTC 4h Macro Regime (off / half_risk / block_counter) & Lock       */
/* -------------------------------------------------------------------------- */

test('BTC 4h 宏观 Regime 门控（off vs half_risk vs block_counter）与震荡自适应锁利', () => {
  const bars = 320;
  // BTC 强势单边 4h 牛市；XMR 走独立熊市给出空单信号（逆 BTC 宏观趋势）
  const btcBull = buildBullTrendSeries(bars, 60_000);
  const xmrBear = buildBearTrendSeries(bars, 200);

  const btc4h = aggregate15mTo4hClosed(btcBull);
  const regime = classifyBtc4hMacroRegime(btc4h);
  assert.equal(regime.regime, 'bull_trend', 'BTC 阶梯牛市 4h 序列必须识别为 bull_trend');
  assert.equal(regime.trendDirection, 'up');

  const btcRange4h = aggregate15mTo4hClosed(buildRangeBoxSeries(bars, 60_000));
  const rangeRegime = classifyBtc4hMacroRegime(btcRange4h);
  assert.equal(rangeRegime.regime, 'range_chop', 'BTC 箱体震荡 4h 序列必须识别为 range_chop');

  const dataset: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btcBull },
      { symbol: 'XMRUSDT', klines15m: xmrBear },
    ],
  };

  const baseProfile = makeTestProfile({
    minScoreThreshold: 70,
    allowWatchTier: true,
    entryMode: 'market',
    riskPerTradePercent: 4.0,
    maxDirectionalRiskPercent: 12.0,
    warmupBars15m: 192, // 确保 BTC 已有 ≥12 根已收盘 4h 形成明确 bull_trend
    recordTrace: true,
  });

  const repOff = runManagedReplay(dataset, { ...baseProfile, btcMacroRegimeMode: 'off' });
  const repHalf = runManagedReplay(dataset, { ...baseProfile, btcMacroRegimeMode: 'half_risk' });
  const repBlock = runManagedReplay(dataset, { ...baseProfile, btcMacroRegimeMode: 'block_counter' });

  const offShorts = repOff.trades.filter((t) => t.symbol === 'XMRUSDT' && t.side === 'short');
  const halfShorts = repHalf.trades.filter((t) => t.symbol === 'XMRUSDT' && t.side === 'short');
  const blockShorts = repBlock.trades.filter((t) => t.symbol === 'XMRUSDT' && t.side === 'short');

  assert.ok(offShorts.length >= 1, 'off 模式应允许开出 XMRUSDT 逆势空单');
  assert.ok(halfShorts.length >= 1, 'half_risk 模式应允许开出减半仓位的逆势空单');
  assert.equal(blockShorts.length, 0, 'block_counter 模式必须硬拦截 BTC 牛市下的逆势空单');
  assert.ok(
    repBlock.trace!.some((t) => t.symbol === 'XMRUSDT' && t.reason === 'counter_btc_macro_regime'),
    'block_counter 拦截必须记录 counter_btc_macro_regime',
  );
  // 同一根首笔空单，half_risk 名义仓位应接近 off 的 50%
  assert.ok(
    halfShorts[0]!.notionalUsd < offShorts[0]!.notionalUsd * 0.65,
    `half_risk 逆势仓位应约减半：off=${offShorts[0]!.notionalUsd}, half=${halfShorts[0]!.notionalUsd}`,
  );

  // 震荡自适应锁利：在 BTC range_chop 下，浮盈达到 +1.62R（>=1.55R 但 <1.80R）即锁定 +0.45R 利润位
  const rangeBtc = buildRangeBoxSeries(bars, 60_000);
  const solBull = buildBullTrendSeries(bars, 100);
  const lockProbeProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    slippageBps: 0,
    maeMultipleOfSl: 2.0,
    breakevenTriggerR: 1.5,
    minBreakevenPriceMovePct: 1.5,
    breakevenFeeBufferPct: 0.12,
    profitLockTriggerR: 1.8,
    profitLockFloorR: 0.6,
    trailingStartR: 2.5,
    takeProfitRMultiple: 5.0,
    timeStopHours: 0,
    warmupBars15m: 192,
  });
  const lockProbe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: rangeBtc },
        { symbol: 'SOLUSDT', klines15m: solBull },
      ],
    },
    lockProbeProfile,
  );
  const lockLong = lockProbe.trades.find((t) => t.symbol === 'SOLUSDT' && t.side === 'long');
  assert.ok(lockLong, '应产出 SOLUSDT 多单用于震荡自适应锁利测试');

  const slDist = lockLong.entryPrice - lockLong.initialStopLoss;
  const target162R = lockLong.entryPrice + slDist * 1.62;
  const lockScenario = solBull.map((k, idx) => {
    if (idx === lockLong.entryBarIndex + 1) {
      return {
        ...k,
        open: lockLong.entryPrice,
        low: lockLong.entryPrice * 0.999,
        high: target162R * 1.002,
        close: target162R,
      };
    }
    if (idx === lockLong.entryBarIndex + 2) {
      return {
        ...k,
        open: target162R,
        high: target162R,
        low: lockLong.entryPrice * 0.995,
        close: lockLong.entryPrice * 0.998,
      };
    }
    return { ...k };
  });

  const staticLockRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: rangeBtc },
        { symbol: 'SOLUSDT', klines15m: lockScenario },
      ],
    },
    { ...lockProbeProfile, regimeAdaptiveProfitLock: false },
  );
  const adaptLockRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: rangeBtc },
        { symbol: 'SOLUSDT', klines15m: lockScenario },
      ],
    },
    { ...lockProbeProfile, regimeAdaptiveProfitLock: true },
  );

  const staticT = staticLockRep.trades.find((t) => t.entryBarIndex === lockLong.entryBarIndex)!;
  const adaptT = adaptLockRep.trades.find((t) => t.entryBarIndex === lockLong.entryBarIndex)!;
  assert.ok(
    adaptT.finalStopLoss > staticT.finalStopLoss + slDist * 0.2,
    `震荡市开启 regimeAdaptiveProfitLock 应在 +1.62R 锁定 +0.45R 地板（static=${staticT.finalStopLoss}, adapt=${adaptT.finalStopLoss}）`,
  );
  assert.ok(adaptT.netPnl > staticT.netPnl, '震荡自适应锁利回撤离场时净盈亏必须严格高于仅保本位');
});

/* -------------------------------------------------------------------------- */
/*  Test 10: Bailey & López de Prado (2014) DSR Formula & Multi-Fold WFO       */
/* -------------------------------------------------------------------------- */

test('Bailey & López de Prado 2014 DSR 公式精度校验（绝无重复乘 sqrt(n-1)）与多折 WFO', () => {
  // 1) 构造均值=0.002、标准差≈0.01（单期 SR≈0.20，近似正态）的 N=100 收益序列
  const makeDeterministicReturns = (n: number): number[] => {
    const out: number[] = [];
    // 对称无偏循环样本，均值 0.002、标准差 0.01
    const unit = [-1.5, -1.0, -0.5, 0, 0.5, 1.0, 1.5, -0.8, 0.8, 0];
    const meanU = unit.reduce((a, b) => a + b, 0) / unit.length;
    const sdU = Math.sqrt(unit.reduce((a, b) => a + (b - meanU) ** 2, 0) / unit.length);
    for (let i = 0; i < n; i += 1) {
      const z = (unit[i % unit.length]! - meanU) / sdU;
      out.push(0.002 + 0.01 * z);
    }
    return out;
  };

  const r100 = makeDeterministicReturns(100);
  const dsr1 = computeDeflatedSharpeRatio(r100, 1);
  const dsr6 = computeDeflatedSharpeRatio(r100, 6);
  const dsr50 = computeDeflatedSharpeRatio(r100, 50);

  // 若错误重复乘 √(n-1)，zScore 会虚高至 ~19.6、DSR=1.0；正确公式 zScore 应在 ~1.98 附近！
  assert.ok(
    dsr1.zScore > 1.5 && dsr1.zScore < 2.5,
    `K=1 时 zScore 应在 ~2.0 附近（严禁重复乘 √(n-1)），实际 ${dsr1.zScore}`,
  );
  assert.equal(dsr1.thresholdSharpePerPeriod, 0, 'K=1 时零多重比较惩罚，SR0 必须为 0');
  assert.ok(dsr1.dsr > 0.93 && dsr1.dsr < 0.99, `K=1 时 DSR 应在 ~0.97 附近，实际 ${dsr1.dsr}`);
  assert.ok(dsr6.dsr < dsr1.dsr, '试验数 K=6 时 DSR 必须严格低于 K=1');
  assert.ok(dsr50.dsr < dsr6.dsr, '试验数 K=50 时 DSR 必须严格低于 K=6');

  // 样本量翻 4 倍（100 -> 400），zScore 应按 √4 = 2 倍缩放（而非 4 倍！）
  const r400 = makeDeterministicReturns(400);
  const dsr400 = computeDeflatedSharpeRatio(r400, 1);
  const ratio = dsr400.zScore / dsr1.zScore;
  assert.ok(
    ratio > 1.85 && ratio < 2.15,
    `样本量×4 时 zScore 应按 √4≈2 倍缩放（证明未重复乘 √(n-1)），实际倍率=${ratio.toFixed(3)}`,
  );

  // 2) 多折 WFO 端到端校验（含跨折严格因果零前视验证）
  const bars = 420;
  const btc = buildFlatBenchmarkSeries(bars);
  const sol = buildBullTrendSeries(bars, 100);
  const xmr = buildBearTrendSeries(bars, 200);

  const wfoDatasetA: ReplayDataset = {
    label: 'Synthetic WFO A',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc },
      { symbol: 'SOLUSDT', klines15m: sol },
      { symbol: 'XMRUSDT', klines15m: xmr },
    ],
  };

  const wfoProfile = makeTestProfile({
    minScoreThreshold: 70,
    allowWatchTier: true,
    entryMode: 'market',
    simulateLiquidation: true,
    enableCircuitBreaker: true,
    makerTakeProfit: true,
  });

  const wfoA = runWalkForwardReplay(wfoDatasetA, wfoProfile, { folds: 3, trials: 6 });
  assert.equal(wfoA.folds.length, 3, '必须输出 3 个非重叠 OOS 折');
  assert.equal(wfoA.trials, 6);
  assert.ok(wfoA.folds[0]!.endTime < wfoA.folds[1]!.startTime);
  assert.ok(wfoA.folds[1]!.endTime < wfoA.folds[2]!.startTime);
  assert.ok(wfoA.totalTrades >= 1);
  assert.ok(Number.isFinite(wfoA.dsr) && wfoA.dsr >= 0 && wfoA.dsr <= 1);
  assert.ok(Number.isFinite(wfoA.tStat));
  assert.ok(Number.isFinite(wfoA.sharpe));

  // 篡改 Fold 3 区间的数据，绝不得改变 Fold 1 与 Fold 2 的任何指标与交易
  const fold2End = wfoA.folds[1]!.endTime;
  const mutateAfterFold2 = (ks: readonly Kline[]): Kline[] =>
    ks.map((k) =>
      k.closeTime <= fold2End
        ? { ...k }
        : { ...k, open: k.open * 0.2, high: k.high * 0.25, low: k.low * 0.15, close: k.close * 0.2 },
    );
  const wfoB = runWalkForwardReplay(
    {
      label: 'Synthetic WFO B (fold 3 mutated)',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: mutateAfterFold2(btc) },
        { symbol: 'SOLUSDT', klines15m: mutateAfterFold2(sol) },
        { symbol: 'XMRUSDT', klines15m: mutateAfterFold2(xmr) },
      ],
    },
    wfoProfile,
    { folds: 3, trials: 6 },
  );

  assert.equal(wfoA.folds[0]!.totalReturnPct, wfoB.folds[0]!.totalReturnPct);
  assert.equal(wfoA.folds[1]!.totalReturnPct, wfoB.folds[1]!.totalReturnPct);
  assert.deepEqual(wfoA.folds[0]!.report.trades, wfoB.folds[0]!.report.trades);
  assert.deepEqual(wfoA.folds[1]!.report.trades, wfoB.folds[1]!.report.trades);
});

/* -------------------------------------------------------------------------- */
/*  Test 11: AI500 v3 Compatibility Mode (Zero Look-Ahead + Wall Block + Arch) */
/* -------------------------------------------------------------------------- */

test('AI500 v3 兼容回放模式：零前视偏差、贴墙硬拦截、四原型 qualified 准入与精确资金闭环', () => {
  const bars = 260;
  const cutoffBar = 185;
  const btcA = buildBullTrendSeries(bars, 60_000);
  const solA = buildBullTrendSeries(bars, 100);
  const xmrA = buildBearTrendSeries(bars, 200);

  // 构造贴墙场景币：前期高位巨量横盘堆出阻力墙，回落后放量反抽直逼阻力墙下沿 <0.6×ATR
  const wallA: Kline[] = [];
  let wp = 80;
  for (let i = 0; i < bars; i += 1) {
    const cycle = i % 60;
    let open = wp;
    let close = wp;
    let qv = 1_500_000;
    let tbr = 0.52;
    if (cycle < 16) {
      close = 83.2 * (1 + (cycle % 2 === 0 ? 0.001 : -0.001));
      qv = 9_500_000;
      tbr = 0.5;
    } else if (cycle < 28) {
      const t = (cycle - 15) / 12;
      close = 83.2 * (1 - 0.04 * t);
      qv = 1_200_000;
      tbr = 0.48;
    } else if (cycle < 40) {
      const t = (cycle - 27) / 12;
      close = 83.2 * (0.96 + 0.0365 * t);
      qv = cycle >= 37 ? 3_800_000 : 2_000_000;
      tbr = 0.62;
    } else {
      const t = (cycle - 39) / 20;
      close = 83.2 * (0.996 - 0.045 * t);
      qv = 2_000_000;
      tbr = 0.44;
    }
    const high = Math.max(open, close) * 1.0015;
    const low = Math.min(open, close) * 0.9985;
    wallA.push(makeBar({ index: i, open, high, low, close, quoteVolume: qv, takerBuyRatio: tbr }));
    wp = close;
  }

  // 篡改 cutoffBar 之后的未来 K 线，验证 v3 兼容回放严格零前视
  const mutateFuture = (ks: readonly Kline[]): Kline[] =>
    ks.map((k, idx) =>
      idx <= cutoffBar
        ? { ...k }
        : {
            ...k,
            open: k.open * 0.35,
            high: k.high * 0.4,
            low: k.low * 0.25,
            close: k.close * 0.3,
            quoteVolume: k.quoteVolume * 12,
          },
    );

  const v3Profile = makeTestProfile({
    id: 'ai500_v3_compat',
    name: 'AI500 v3 全量兼容模式',
    enableAi500V3: true,
    recordTrace: true,
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
  });

  const repA = runManagedReplay(
    {
      label: 'AI500 v3 Compat A',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btcA },
        { symbol: 'SOLUSDT', klines15m: solA },
        { symbol: 'XMRUSDT', klines15m: xmrA },
        { symbol: 'WALLUSDT', klines15m: wallA },
      ],
    },
    v3Profile,
  );
  const repB = runManagedReplay(
    {
      label: 'AI500 v3 Compat B (future mutated)',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: mutateFuture(btcA) },
        { symbol: 'SOLUSDT', klines15m: mutateFuture(solA) },
        { symbol: 'XMRUSDT', klines15m: mutateFuture(xmrA) },
        { symbol: 'WALLUSDT', klines15m: mutateFuture(wallA) },
      ],
    },
    v3Profile,
  );

  // 1) 严格零前视：cutoff 及之前的 v3 轨迹（含 archetype / wallBlocked / qualified / headroomToWallAtr）逐字段完全一致
  assert.ok(repA.trace && repB.trace);
  const prefixA = repA.trace.filter((e) => e.barIndex <= cutoffBar);
  const prefixB = repB.trace.filter((e) => e.barIndex <= cutoffBar);
  assert.ok(prefixA.length > 0);
  assert.deepEqual(prefixA, prefixB, 'v3 模式篡改未来 K 线绝不得污染历史评分、原型或贴墙状态');

  // 2) 贴墙拦截在 trace 中有明确记录，且被拦截 bar 绝不开仓
  assert.ok(
    repA.trace.some((e) => e.reason === 'wall_blocked' && e.wallBlocked === true),
    'v3 模式必须记录 wall_blocked 硬拦截轨迹',
  );

  // 3) 成交记录正确回填 entryArchetype 与精确净值闭环
  assert.ok(repA.totalTrades >= 1, 'v3 模式在趋势夹具上应产出有效交易');
  for (const t of repA.trades) {
    assert.ok(t.entryArchetype !== undefined, 'v3 交易必须填充 entryArchetype');
    assert.ok(t.entryArchetypeScore !== undefined, 'v3 交易必须填充 entryArchetypeScore');
  }
  const sumNet = repA.trades.reduce((s, t) => s + t.netPnl, 0);
  assert.ok(
    Math.abs(repA.finalEquity - (repA.initialEquity + sumNet)) < 1e-9,
    'v3 兼容模式必须严格满足 finalEquity === initialEquity + sum(netPnl)',
  );
});

test('★★★ #153 P1 #9/#10 & P2 #13：auto 限价 <75 不被 0c 误杀、默认 profile 对齐实盘且跨折同 UTC 日收益复利合并', () => {
  // 1) buildDefaultReplayProfiles 与 MANAGED_RISK_PROFILES / ADR-0006 L60 / v3 实盘参数 1:1 对齐
  const defaults = buildDefaultReplayProfiles(100);
  const v2Bal = defaults.find((p) => p.id === 'v2_balanced')!;
  const v2Agg = defaults.find((p) => p.id === 'v2_aggressive')!;
  const balSpec = MANAGED_RISK_PROFILES.balanced;
  const aggSpec = MANAGED_RISK_PROFILES.aggressive;
  assert.equal(v2Bal.riskPerTradePercent, balSpec.riskPerTradePercent);
  assert.equal(v2Bal.maxDirectionalRiskPercent, balSpec.maxDirectionalRiskPercent);
  assert.equal(v2Bal.maxSingleNotionalRatio, balSpec.maxSingleNotionalEquityRatio);
  assert.equal(v2Bal.minStopLossPct, balSpec.minInitialStopPct);
  assert.equal(v2Bal.maxInitialStopPct, balSpec.maxInitialStopPct);
  assert.equal(v2Bal.maxBreakevenPriceMovePct, balSpec.maxBreakevenPriceMovePct);
  assert.equal(v2Bal.freeRollBonusSlots, balSpec.freeRollBonusSlots);
  assert.equal(v2Bal.reentryCooldownBars, Math.round(balSpec.reentryCooldownMinutes / 15));
  assert.equal(v2Bal.minBreakevenBreathingAtr, 1.2);
  assert.equal(v2Bal.requireMinScoreEvenIfQualified, false);
  assert.equal(v2Bal.breakevenTriggerR, balSpec.breakevenTriggerR);
  assert.equal(v2Bal.trailingStartR, balSpec.trailingStartR);
  assert.equal(v2Bal.trailingFloorPct, balSpec.trailingFloorPct);
  assert.equal(v2Bal.enableAi500V3, true);
  assert.equal(v2Bal.btcMacroRegimeMode, 'block_counter');
  assert.equal(v2Bal.entryMode, 'market');

  assert.equal(v2Agg.riskPerTradePercent, aggSpec.riskPerTradePercent);
  assert.equal(v2Agg.maxDirectionalRiskPercent, aggSpec.maxDirectionalRiskPercent);
  assert.equal(v2Agg.maxSingleNotionalRatio, aggSpec.maxSingleNotionalEquityRatio);
  assert.equal(v2Agg.minStopLossPct, aggSpec.minInitialStopPct);
  assert.equal(v2Agg.maxInitialStopPct, aggSpec.maxInitialStopPct);
  assert.equal(v2Agg.maxBreakevenPriceMovePct, aggSpec.maxBreakevenPriceMovePct);
  assert.equal(v2Agg.freeRollBonusSlots, aggSpec.freeRollBonusSlots);
  assert.equal(v2Agg.reentryCooldownBars, Math.round(aggSpec.reentryCooldownMinutes / 15));
  assert.equal(v2Agg.minBreakevenBreathingAtr, 1.0);
  assert.equal(v2Agg.requireMinScoreEvenIfQualified, false);
  assert.equal(v2Agg.enableAi500V3, true);

  // 2) entryMode:'auto' + allowWatchTier:true 下，<75 回踩限价单不再被 RiskEngine 0c 静默全拒
  const bars = 260;
  const btc = buildFlatBenchmarkSeries(bars);
  const sol = buildBullTrendSeries(bars, 100);
  const autoProfile = makeTestProfile({
    id: 'auto_watch_limit',
    name: 'Auto Watch Limit',
    minScoreThreshold: 65,
    allowWatchTier: true,
    entryMode: 'auto',
    recordTrace: true,
  });
  const autoReport = runManagedReplay(
    {
      label: 'auto-watch-limit-test',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: sol },
      ],
    },
    autoProfile,
  );
  const sawPassiveLimitRejectedBy0c = (autoReport.trace ?? []).some(
    (e) => e.action === 'rejected' && (e.reason ?? '').includes('智能托管 2.0 禁限价接刀'),
  );
  assert.equal(sawPassiveLimitRejectedBy0c, false, 'entryMode: auto 不得被 RiskEngine 0c 默认 block 静默封杀');

  // 3) runWalkForwardReplay 在同 UTC 日内切折时合并两段同日收益，不得拆成两条重复日样本
  // 480 根 15m = 5 天；>=4 个唯一 UTC 日从而启用 dsrDetails.n = allDailyReturns.length
  const wfo = runWalkForwardReplay(
    {
      label: 'wfo-same-day-merge',
      symbols: [
        { symbol: 'BTCUSDT', klines15m: buildFlatBenchmarkSeries(480) },
        { symbol: 'SOLUSDT', klines15m: buildBullTrendSeries(480, 100) },
      ],
    },
    makeTestProfile({
      id: 'wfo_day_merge',
      minScoreThreshold: 75,
      allowWatchTier: false,
      entryMode: 'market',
    }),
    { folds: 3 },
  );
  const distinctUtcDays = new Set<number>();
  for (const fr of wfo.folds) {
    for (const pt of fr.report.equityCurve) {
      distinctUtcDays.add(Math.floor(pt.time / 86_400_000));
    }
  }
  assert.ok(distinctUtcDays.size >= 4);
  assert.equal(
    wfo.dsrDetails.samples,
    distinctUtcDays.size,
    `跨折拼接的日收益样本数(${wfo.dsrDetails.samples}) 必须严格等于唯一 UTC 日数(${distinctUtcDays.size})`,
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 12: Async Walk-Forward Event-Loop Yield & Parity with Sync Version    */
/* -------------------------------------------------------------------------- */

test('★★★ runWalkForwardReplayAsync 与同步版逐字段等价，且在多折之间礼让事件循环不阻塞实盘', async () => {
  const bars = 420;
  const dataset: ReplayDataset = {
    label: 'Async WFO Parity',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: buildFlatBenchmarkSeries(bars) },
      { symbol: 'SOLUSDT', klines15m: buildBullTrendSeries(bars, 100) },
      { symbol: 'XMRUSDT', klines15m: buildBearTrendSeries(bars, 200) },
    ],
  };

  const profile = makeTestProfile({
    minScoreThreshold: 70,
    allowWatchTier: true,
    entryMode: 'market',
    simulateLiquidation: true,
    enableCircuitBreaker: true,
    makerTakeProfit: true,
  });

  const syncResult = runWalkForwardReplay(dataset, profile, { folds: 3, trials: 4 });

  let immediateTicks = 0;
  let finished = false;
  const pump = () => {
    if (finished) return;
    immediateTicks += 1;
    setImmediate(pump);
  };
  setImmediate(pump);

  const foldProgress: Array<[number, number]> = [];
  const asyncResult = await runWalkForwardReplayAsync(dataset, profile, {
    folds: 3,
    trials: 4,
    onFoldComplete: (doneFolds, totalFolds) => {
      foldProgress.push([doneFolds, totalFolds]);
    },
  });
  finished = true;

  assert.deepEqual(asyncResult, syncResult, '异步 WFO 结果必须与同步版逐字段完全一致');
  assert.deepEqual(
    foldProgress,
    [
      [1, 3],
      [2, 3],
      [3, 3],
    ],
    'onFoldComplete 必须按折顺序回调',
  );
  assert.ok(
    immediateTicks >= 3,
    `3 折异步 WFO 执行期间至少应礼让事件循环 3 次，实际=${immediateTicks}`,
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 13: Realized-Only HWM & Beijing Day Boundary Parity with Live         */
/* -------------------------------------------------------------------------- */

test('★★★ 已实现高水位（排除盘中未实现浮盈虚高）与总回撤/CPPI 实盘口径对齐', () => {
  const bars = 210;
  const btc = buildFlatBenchmarkSeries(bars);
  const bull = buildBullTrendSeries(bars, 100);

  const probeProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    riskPerTradePercent: 4.0,
    maxLeverage: 15,
    slippageBps: 0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
    maeMultipleOfSl: 0,
    takeProfitRMultiple: 25,
    roundTripFeeRate: 0.001,
  });

  const probe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: bull },
      ],
    },
    probeProfile,
  );
  const firstLong = probe.trades.find((t) => t.symbol === 'SOLUSDT' && t.side === 'long');
  assert.ok(firstLong, '应产出首笔 SOLUSDT 多单');

  const slDist = firstLong.entryPrice - firstLong.initialStopLoss;
  assert.ok(slDist > 0);

  // 场景 A：盘中浮盈飙升 +5R（≈ +20% 权益，未触及 25R TP，未平仓），下一根回落至入场价附近（仍在持仓中）
  // MTM 峰谷回撤 ≈ 16.7% > 10%，但已实现高水位仍为 100，绝不得误触发 10% 总回撤硬熔断！
  const spikeClose = firstLong.entryPrice + slDist * 5.0;
  const unrealizedSpikeScenario = bull.map((k, idx) => {
    if (idx === firstLong.entryBarIndex + 1) {
      return {
        ...k,
        open: firstLong.entryPrice,
        low: firstLong.entryPrice,
        high: spikeClose * 1.005,
        close: spikeClose,
      };
    }
    if (idx >= firstLong.entryBarIndex + 2) {
      return {
        ...k,
        open: firstLong.entryPrice,
        high: firstLong.entryPrice * 1.002,
        low: firstLong.entryPrice * 0.998,
        close: firstLong.entryPrice,
      };
    }
    return { ...k };
  });

  const unrealizedRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: unrealizedSpikeScenario },
      ],
    },
    {
      ...probeProfile,
      enableCircuitBreaker: true,
      enableDynamicDrawdownThrottle: true,
      maxTotalDrawdownPercent: 10.0,
      maxDailyLossPercent: 50.0,
      recordTrace: true,
    },
  );

  assert.ok(
    unrealizedRep.maxDrawdownPct >= 10,
    `MTM 净值曲线最大回撤应保留并如实反映盘中浮盈回撤（实际=${unrealizedRep.maxDrawdownPct}%）`,
  );
  assert.equal(
    unrealizedRep.totalDrawdownHalted,
    false,
    '未实现浮盈峰值不得抬高风控 HWM，回落至成本价附近绝不可误触发 10% 总回撤熔断',
  );
  assert.equal(
    unrealizedRep.trace!.some((t) => t.reason === 'total_dd_circuit_breaker'),
    false,
    '未实现浮盈回撤不得在轨迹中产生 total_dd_circuit_breaker 误拦截',
  );

  // 场景 B（正对照）：首单真止盈平仓实现 +20% 收益（已实现 HWM 抬升至 ~120），
  // 随后在后续新开仓暴跌产生 >10% 回撤时，必须基于已实现高水位触发总回撤硬熔断！
  const realizedTpProfile = {
    ...probeProfile,
    takeProfitRMultiple: 5.0,
    reentryCooldownBars: 0,
    enableCircuitBreaker: true,
    maxTotalDrawdownPercent: 10.0,
    maxDailyLossPercent: 50.0,
    recordTrace: true,
  };
  const realizedProbe = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        {
          symbol: 'SOLUSDT',
          klines15m: bull.map((k, idx) =>
            idx === firstLong.entryBarIndex + 1
              ? {
                  ...k,
                  open: firstLong.entryPrice,
                  low: firstLong.entryPrice,
                  high: spikeClose * 1.05,
                  close: spikeClose * 1.02,
                }
              : { ...k },
          ),
        },
      ],
    },
    realizedTpProfile,
  );
  const closedWin = realizedProbe.trades.find((t) => t.entryBarIndex === firstLong.entryBarIndex);
  const secondLong = realizedProbe.trades.find((t) => t.entryBarIndex > firstLong.entryBarIndex + 1);
  assert.ok(closedWin && closedWin.closeReason === 'take_profit' && closedWin.netPnl > 15);
  assert.ok(secondLong, '首单止盈落袋后应产生第二笔开仓');

  const realizedCrashScenario = bull.map((k, idx) => {
    if (idx === firstLong.entryBarIndex + 1) {
      return {
        ...k,
        open: firstLong.entryPrice,
        low: firstLong.entryPrice,
        high: spikeClose * 1.05,
        close: spikeClose * 1.02,
      };
    }
    if (idx === secondLong.entryBarIndex + 1) {
      // 跳空跌穿止损导致较已实现高水位（~120）回撤超过 10%
      return {
        ...k,
        open: secondLong.entryPrice * 0.8,
        high: secondLong.entryPrice * 0.81,
        low: secondLong.entryPrice * 0.79,
        close: secondLong.entryPrice * 0.8,
      };
    }
    return { ...k };
  });

  const realizedRep = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: btc },
        { symbol: 'SOLUSDT', klines15m: realizedCrashScenario },
      ],
    },
    realizedTpProfile,
  );
  assert.equal(
    realizedRep.totalDrawdownHalted,
    true,
    '已实现收益抬高 HWM 后若发生 >10% 真实回撤，必须触发总回撤硬熔断',
  );
});

test('★★★ 日亏熔断按北京时间日界（16:00 UTC = 00:00 UTC+8）重置，跨 00:00 UTC 不提前解除', () => {
  const bars = 260;
  const btc = buildFlatBenchmarkSeries(bars);
  const bull = buildBullTrendSeries(bars, 100);

  const baseProfile = makeTestProfile({
    minScoreThreshold: 75,
    allowWatchTier: false,
    entryMode: 'market',
    riskPerTradePercent: 6.0,
    slippageBps: 0,
    breakevenTriggerR: 0,
    timeStopHours: 0,
    maeMultipleOfSl: 0,
    reentryCooldownBars: 0,
    enableCircuitBreaker: true,
    maxDailyLossPercent: 4.0,
    maxTotalDrawdownPercent: 50.0,
    recordTrace: true,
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
  assert.ok(firstLong, '应产出首笔 SOLUSDT 多单');

  const crashIdx = firstLong.entryBarIndex + 1;
  assert.ok(crashIdx + 8 < bars);

  const shiftSeries = (ks: readonly Kline[], deltaMs: number): Kline[] =>
    ks.map((k) => ({
      ...k,
      openTime: k.openTime + deltaMs,
      closeTime: k.closeTime + deltaMs,
    }));

  const buildCrashSol = (ks: readonly Kline[]): Kline[] =>
    ks.map((k, idx) =>
      idx === crashIdx
        ? {
            ...k,
            open: firstLong.entryPrice * 0.85,
            high: firstLong.entryPrice * 0.86,
            low: firstLong.entryPrice * 0.84,
            close: firstLong.entryPrice * 0.85,
          }
        : { ...k },
    );

  // 场景 A：暴跌止损发生在 15:15–15:29:59 UTC（北京时间 23:15–23:29:59）；
  // 15:30/15:45 UTC 仍属同一北京日应拦截，16:00–16:14:59 UTC（北京时间次日 00:00，但 UTC 仍未跨日！）必须解除日亏熔断！
  const targetOpenA = Date.UTC(2026, 9, 5, 15, 15, 0);
  const deltaA = targetOpenA - bull[crashIdx]!.openTime;
  const repA = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: shiftSeries(btc, deltaA) },
        { symbol: 'SOLUSDT', klines15m: shiftSeries(buildCrashSol(bull), deltaA) },
      ],
    },
    baseProfile,
  );

  const traceSameBeijingDay = repA.trace!.filter(
    (t) =>
      t.symbol === 'SOLUSDT' &&
      (t.barIndex === crashIdx + 1 || t.barIndex === crashIdx + 2),
  );
  assert.ok(traceSameBeijingDay.length === 2, '15:30/15:45 UTC 应有轨迹记录');
  assert.ok(
    traceSameBeijingDay.every((t) => t.reason === 'daily_circuit_breaker'),
    '北京时间 23:30/23:45（15:30/15:45 UTC）仍在当日内，必须维持 daily_circuit_breaker 拦截',
  );

  const traceAfterBeijingMidnight = repA.trace!.filter(
    (t) => t.symbol === 'SOLUSDT' && t.barIndex === crashIdx + 3,
  );
  assert.ok(traceAfterBeijingMidnight.length >= 1, '16:00 UTC（北京 00:00）应有轨迹记录');
  assert.ok(
    traceAfterBeijingMidnight.every((t) => t.reason !== 'daily_circuit_breaker'),
    '16:00 UTC 即北京时间次日 00:00，即使 UTC 尚未跨日也必须重置日亏熔断',
  );

  // 场景 B：暴跌止损发生在 23:30–23:44:59 UTC（北京时间 07:30–07:44:59）；
  // 跨过 00:00 UTC（北京时间 08:00）后仍属同一北京日，绝不得在 UTC 零点提前解除日亏熔断！
  const targetOpenB = Date.UTC(2026, 9, 5, 23, 30, 0);
  const deltaB = targetOpenB - bull[crashIdx]!.openTime;
  const repB = runManagedReplay(
    {
      symbols: [
        { symbol: 'BTCUSDT', klines15m: shiftSeries(btc, deltaB) },
        { symbol: 'SOLUSDT', klines15m: shiftSeries(buildCrashSol(bull), deltaB) },
      ],
    },
    baseProfile,
  );

  // crashIdx+2 是 00:00–00:14:59 UTC（已跨 UTC 日界，但北京时间才 08:00–08:14:59，属同一北京日）
  const traceAfterUtcMidnight = repB.trace!.filter(
    (t) =>
      t.symbol === 'SOLUSDT' &&
      (t.barIndex === crashIdx + 2 || t.barIndex === crashIdx + 3),
  );
  assert.ok(traceAfterUtcMidnight.length === 2, '00:00/00:15 UTC 应有轨迹记录');
  assert.ok(
    traceAfterUtcMidnight.every((t) => t.reason === 'daily_circuit_breaker'),
    '跨过 00:00 UTC（北京时间 08:00）仍属同一北京自然日，不得提前解除日亏熔断',
  );
});

/* -------------------------------------------------------------------------- */
/*  Test 14: maxInitialStopPct, Tiered Cooldown, stopSlippageBps, Bonus Slot   */
/* -------------------------------------------------------------------------- */

test('★★★ maxInitialStopPct 硬上限：超限宽止损真实透传 RiskEngine 跳过入场', () => {
  const bars = 200;
  const btc = buildFlatBenchmarkSeries(bars);
  const sol = buildBullTrendSeries(bars, 100);
  const dataset: ReplayDataset = {
    label: 'max-initial-stop-cap',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc },
      { symbol: 'SOLUSDT', klines15m: sol },
    ],
  };

  // 使用极大 ATR 倍数使结构止损超过 3.5%，验证 tight cap 拦截而 wide cap 放行
  const wideCap = runManagedReplay(
    dataset,
    makeTestProfile({
      stopLossAtrMultiple: 5.0,
      maxInitialStopPct: 12.0,
      recordTrace: true,
    }),
  );
  assert.ok(wideCap.totalTrades >= 1, '宽松止损上限下应正常开仓');
  const firstStopPct =
    ((wideCap.trades[0]!.entryPrice - wideCap.trades[0]!.initialStopLoss) /
      wideCap.trades[0]!.entryPrice) *
    100;
  assert.ok(firstStopPct > 2.5, `合成宽止损应显著 > 2.5%，实际=${firstStopPct.toFixed(2)}%`);

  const tightCapVal = Math.max(1.0, Number((firstStopPct - 0.5).toFixed(2)));
  const tightCap = runManagedReplay(
    dataset,
    makeTestProfile({
      stopLossAtrMultiple: 5.0,
      maxInitialStopPct: tightCapVal,
      recordTrace: true,
    }),
  );
  assert.ok(
    (tightCap.trace ?? []).some(
      (e) => e.action === 'rejected' && (e.reason ?? '').includes('初始止损过宽拦截'),
    ),
    `超过 ${tightCapVal}% 的结构止损必须触发 RiskEngine 初始止损过宽拦截`,
  );
  assert.ok(
    tightCap.trades.every(
      (t) =>
        (Math.abs(t.entryPrice - t.initialStopLoss) / t.entryPrice) * 100 <= tightCapVal + 0.15,
    ),
    '成交单初始止损均应满足硬上限约束（考虑入场滑点微差）',
  );
});

test('★★★ stopSlippageBps 单独模拟真实 STOP_MARKET 不利滑点（20 bps），不影响入场与限价 TP', () => {
  assert.equal(REALISTIC_STOP_SLIPPAGE_BPS, 20);
  const bars = 200;
  const btc = buildFlatBenchmarkSeries(bars);
  const solBase = buildBullTrendSeries(bars, 100);

  const probe = runManagedReplay(
    { symbols: [{ symbol: 'BTCUSDT', klines15m: btc }, { symbol: 'SOLUSDT', klines15m: solBase }] },
    makeTestProfile({ slippageBps: 0, breakevenTriggerR: 0, timeStopHours: 0, maeMultipleOfSl: 0 }),
  );
  const first = probe.trades[0];
  assert.ok(first, '应产出首笔交易');

  const crashSol = solBase.map((k, idx) =>
    idx === first.entryBarIndex + 1
      ? {
          ...k,
          open: first.entryPrice,
          high: first.entryPrice * 1.001,
          low: first.initialStopLoss * 0.99,
          close: first.initialStopLoss * 0.995,
        }
      : { ...k },
  );
  const dataset: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc },
      { symbol: 'SOLUSDT', klines15m: crashSol },
    ],
  };

  const zeroStopSlip = runManagedReplay(
    dataset,
    makeTestProfile({
      slippageBps: 0,
      stopSlippageBps: 0,
      breakevenTriggerR: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
    }),
  );
  const realStopSlip = runManagedReplay(
    dataset,
    makeTestProfile({
      slippageBps: 0,
      stopSlippageBps: REALISTIC_STOP_SLIPPAGE_BPS,
      breakevenTriggerR: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
    }),
  );

  const t0 = zeroStopSlip.trades[0]!;
  const t20 = realStopSlip.trades[0]!;
  assert.equal(t0.closeReason, 'stop_loss');
  assert.equal(t20.closeReason, 'stop_loss');
  assert.equal(t20.entryPrice, t0.entryPrice, 'stopSlippageBps 不得改变入场成交价');
  const expectedExit = t0.initialStopLoss * (1 - REALISTIC_STOP_SLIPPAGE_BPS / 10_000);
  assert.ok(
    Math.abs(t20.exitPrice - expectedExit) < 1e-9,
    `20 bps 止损不利滑点出场价应为 ${expectedExit}，实得 ${t20.exitPrice}`,
  );
  assert.ok(t20.netPnl < t0.netPnl, '真实止损不利滑点必须拉低净盈亏');

  // 限价 TP 对照：不受 stopSlippageBps 影响
  const tpSol = solBase.map((k, idx) =>
    idx === first.entryBarIndex + 1 && first.takeProfit !== null
      ? {
          ...k,
          open: first.entryPrice,
          low: first.entryPrice * 0.999,
          high: first.takeProfit * 1.02,
          close: first.takeProfit * 1.01,
        }
      : { ...k },
  );
  const tpDs: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc },
      { symbol: 'SOLUSDT', klines15m: tpSol },
    ],
  };
  const tp0 = runManagedReplay(
    tpDs,
    makeTestProfile({ slippageBps: 0, stopSlippageBps: 0, breakevenTriggerR: 0, timeStopHours: 0, maeMultipleOfSl: 0 }),
  ).trades[0]!;
  const tp20 = runManagedReplay(
    tpDs,
    makeTestProfile({ slippageBps: 0, stopSlippageBps: 20, breakevenTriggerR: 0, timeStopHours: 0, maeMultipleOfSl: 0 }),
  ).trades[0]!;
  assert.equal(tp0.closeReason, 'take_profit');
  assert.equal(tp20.closeReason, 'take_profit');
  assert.equal(tp20.exitPrice, tp0.exitPrice, '限价止盈出场价不得受 stopSlippageBps 影响');
});

test('★★★ profitReentryCooldownBars 分层冷却：盈利平仓与亏损平仓各自使用独立冷却 K 线数', () => {
  const bars = 220;
  const btc = buildFlatBenchmarkSeries(bars);
  const solBase = buildBullTrendSeries(bars, 100);

  const probe = runManagedReplay(
    { symbols: [{ symbol: 'BTCUSDT', klines15m: btc }, { symbol: 'SOLUSDT', klines15m: solBase }] },
    makeTestProfile({ slippageBps: 0, reentryCooldownBars: 0, breakevenTriggerR: 0, timeStopHours: 0, maeMultipleOfSl: 0 }),
  );
  const first = probe.trades[0];
  assert.ok(first && first.takeProfit !== null);

  // 第 1 笔立刻止盈平仓；其后 10 根保持可开仓牛市
  const winSol = solBase.map((k, idx) =>
    idx === first.entryBarIndex + 1
      ? {
          ...k,
          open: first.entryPrice,
          low: first.entryPrice * 0.999,
          high: first.takeProfit! * 1.02,
          close: k.close,
        }
      : { ...k },
  );
  const winDs: ReplayDataset = {
    symbols: [{ symbol: 'BTCUSDT', klines15m: btc }, { symbol: 'SOLUSDT', klines15m: winSol }],
  };

  // 盈利冷却设为 12 根，亏损冷却 1 根 → 盈利平仓后 12 根内必须处于 cooldown
  const winRep = runManagedReplay(
    winDs,
    makeTestProfile({
      slippageBps: 0,
      reentryCooldownBars: 1,
      profitReentryCooldownBars: 12,
      breakevenTriggerR: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
      recordTrace: true,
    }),
  );
  const winT1 = winRep.trades[0]!;
  assert.ok(winT1.netPnl > 0, '首笔应盈利平仓');
  const winCdTrace = (winRep.trace ?? []).filter(
    (e) =>
      e.symbol === 'SOLUSDT' &&
      e.barIndex > winT1.exitBarIndex &&
      e.barIndex < winT1.exitBarIndex + 12 &&
      e.reason === 'cooldown',
  );
  assert.ok(winCdTrace.length >= 1, '盈利平仓后必须按 profitReentryCooldownBars=12 进入冷却');
  const winT2 = winRep.trades.find((t) => t.entryBarIndex > winT1.exitBarIndex);
  if (winT2) {
    assert.ok(
      winT2.entryBarIndex >= winT1.exitBarIndex + 12,
      `盈利平仓后再入场间距应 >= 12 根，实得 ${winT2.entryBarIndex - winT1.exitBarIndex}`,
    );
  }

  // 对照：第 1 笔立刻止损亏损，则按 reentryCooldownBars=1（仅冷却 1 根，不得按盈利 12 根冷却）
  const lossSol = solBase.map((k, idx) =>
    idx === first.entryBarIndex + 1
      ? {
          ...k,
          open: first.entryPrice,
          high: first.entryPrice * 1.001,
          low: first.initialStopLoss * 0.99,
          close: k.close,
        }
      : { ...k },
  );
  const lossRep = runManagedReplay(
    { symbols: [{ symbol: 'BTCUSDT', klines15m: btc }, { symbol: 'SOLUSDT', klines15m: lossSol }] },
    makeTestProfile({
      slippageBps: 0,
      reentryCooldownBars: 1,
      profitReentryCooldownBars: 12,
      breakevenTriggerR: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
      recordTrace: true,
    }),
  );
  const lossT1 = lossRep.trades[0]!;
  assert.ok(lossT1.netPnl < 0, '首笔应亏损止损');
  const lossCdBeyondOne = (lossRep.trace ?? []).filter(
    (e) =>
      e.symbol === 'SOLUSDT' &&
      e.barIndex >= lossT1.exitBarIndex + 2 &&
      e.barIndex < lossT1.exitBarIndex + 12 &&
      e.reason === 'cooldown',
  );
  assert.equal(lossCdBeyondOne.length, 0, '亏损平仓不得套用 profitReentryCooldownBars=12');
});

test('★★★ maxBreakevenPriceMovePct 绝对涨幅保本兜底 & freeRollBonusSlots 保本解锁奖励槽', () => {
  const bars = 220;
  const btc = buildFlatBenchmarkSeries(bars);
  const solBase = buildBullTrendSeries(bars, 100);
  const ethBase = buildBullTrendSeries(bars, 200);

  // 先探测 SOL 首笔入场点
  const probe = runManagedReplay(
    { symbols: [{ symbol: 'BTCUSDT', klines15m: btc }, { symbol: 'SOLUSDT', klines15m: solBase }] },
    makeTestProfile({
      maxPositions: 1,
      stopLossAtrMultiple: 4.5,
      maxInitialStopPct: 12,
      breakevenTriggerR: 3.0,
      minBreakevenBreathingAtr: 0,
      slippageBps: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
    }),
  );
  const firstSol = probe.trades[0];
  assert.ok(firstSol, '应产生首笔 SOL 入场');

  // 制造 SOL 在 entry+1 根上涨 +4.6%（< 3.0R），但 >= maxBreakevenPriceMovePct=4.5% → 解锁保本并释放奖励槽
  const rallyPrice = firstSol.entryPrice * 1.046;
  const solRally = solBase.map((k, idx) => {
    if (idx === firstSol.entryBarIndex + 1) {
      return { ...k, open: firstSol.entryPrice, low: firstSol.entryPrice * 0.998, high: rallyPrice * 1.005, close: rallyPrice };
    }
    if (idx > firstSol.entryBarIndex + 1) {
      return { ...k, open: rallyPrice, high: rallyPrice * 1.003, low: rallyPrice * 0.997, close: rallyPrice };
    }
    return { ...k };
  });
  const ds: ReplayDataset = {
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btc },
      { symbol: 'SOLUSDT', klines15m: solRally },
      { symbol: 'ETHUSDT', klines15m: ethBase },
    ],
  };

  // 关闭奖励槽（0）且不启用 abs-move 兜底时，最大同时持仓仅 1 仓
  const noBonus = runManagedReplay(
    ds,
    makeTestProfile({
      maxPositions: 1,
      freeRollBonusSlots: 0,
      stopLossAtrMultiple: 4.5,
      maxInitialStopPct: 12,
      breakevenTriggerR: 3.0,
      maxBreakevenPriceMovePct: 4.5,
      minBreakevenBreathingAtr: 0,
      takeProfitRMultiple: 8.0,
      slippageBps: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
    }),
  );
  const noBonusSol = noBonus.trades.find((t) => t.symbol === 'SOLUSDT')!;
  assert.ok(
    noBonusSol.finalStopLoss >= noBonusSol.entryPrice,
    `maxBreakevenPriceMovePct=4.5% 应在 <3.0R 时解锁保本（entry=${noBonusSol.entryPrice}, finalSL=${noBonusSol.finalStopLoss}）`,
  );
  const noBonusConcurrent = noBonus.trades.filter(
    (t) =>
      t.symbol !== noBonusSol.symbol &&
      t.entryBarIndex > noBonusSol.entryBarIndex &&
      t.entryBarIndex < noBonusSol.exitBarIndex,
  );
  assert.equal(noBonusConcurrent.length, 0, 'freeRollBonusSlots=0 时保本仓不得解锁第 2 仓');

  // 开启奖励槽（1）时，SOL 移至保本后必须在 SOL 持仓期间解锁并发第 2 仓（ETH）
  const withBonus = runManagedReplay(
    ds,
    makeTestProfile({
      maxPositions: 1,
      freeRollBonusSlots: 1,
      stopLossAtrMultiple: 4.5,
      maxInitialStopPct: 12,
      breakevenTriggerR: 3.0,
      maxBreakevenPriceMovePct: 4.5,
      minBreakevenBreathingAtr: 0,
      takeProfitRMultiple: 8.0,
      slippageBps: 0,
      timeStopHours: 0,
      maeMultipleOfSl: 0,
    }),
  );
  const bonusSol = withBonus.trades.find((t) => t.symbol === 'SOLUSDT')!;
  const bonusConcurrent = withBonus.trades.filter(
    (t) =>
      t.symbol !== bonusSol.symbol &&
      t.entryBarIndex > bonusSol.entryBarIndex &&
      t.entryBarIndex < bonusSol.exitBarIndex,
  );
  assert.ok(bonusConcurrent.length >= 1, 'freeRollBonusSlots=1 时保本仓必须解锁第 2 个并发奖励槽');
});
