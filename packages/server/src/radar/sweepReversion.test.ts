import assert from 'node:assert/strict';
import test from 'node:test';

import type { Kline } from '@aq/shared';

import {
  computeEfficiencyRatio,
  detectSweepReversion,
} from './sweepReversion.js';

const STEP_15M = 15 * 60_000;
const STEP_4H = 4 * 3600_000;
const BASE_MS = Date.UTC(2026, 11, 12, 0, 0, 0);

function makeBox15mKlines(options: {
  count?: number;
  low?: number;
  high?: number;
  baseVol?: number;
}): Kline[] {
  const count = options.count ?? 40;
  const lo = options.low ?? 96;
  const hi = options.high ?? 104;
  const mid = (lo + hi) / 2;
  const half = (hi - lo) / 2;
  const baseVol = options.baseVol ?? 1_000_000;
  const out: Kline[] = [];
  // 真实 20 根箱体振荡：单根振幅约 0.9–1.3（ATR15m ≈ 1.1），整体覆盖 [96, 104] 箱体（高约 7×ATR）
  const wave = [
    -0.8, -0.5, -0.2, 0.1, 0.4, 0.7, 0.95, 0.75, 0.45, 0.15,
    -0.15, -0.45, -0.75, -0.95, -0.7, -0.4, -0.1, 0.2, 0.5, 0.8,
  ];
  for (let i = 0; i < count; i += 1) {
    const prevIdx = (i + wave.length - 1) % wave.length;
    const open = i === 0 ? mid + wave[0]! * half : mid + wave[prevIdx]! * half;
    const close = mid + wave[i % wave.length]! * half;
    const isPeak = wave[i % wave.length] === 0.95;
    const isTrough = wave[i % wave.length] === -0.95;
    const barHigh = isPeak ? hi : Math.max(open, close) + 0.15;
    const barLow = isTrough ? lo : Math.min(open, close) - 0.15;
    // 略偏中轴的成交额分布（模拟真实筹码 POC 聚集在箱体中部，避免均量完全平手受底层分桶下标方向影响）
    const distFromMid = Math.abs(wave[i % wave.length]!);
    const barVol = baseVol * (distFromMid <= 0.25 ? 1.3 : 0.88);
    out.push({
      openTime: BASE_MS + i * STEP_15M,
      closeTime: BASE_MS + (i + 1) * STEP_15M - 1,
      open,
      high: barHigh,
      low: barLow,
      close,
      volume: barVol / close,
      quoteVolume: barVol,
      trades: 100,
      takerBuyBase: (barVol / close) * 0.5,
      takerBuyQuote: barVol * 0.5,
    });
  }
  return out;
}

function make4hChop(): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < 20; i += 1) {
    const close = 100 + (i % 2 === 0 ? 1.5 : -1.5);
    const open = i === 0 ? 100 : out[i - 1]!.close;
    out.push({
      openTime: BASE_MS + i * STEP_4H,
      closeTime: BASE_MS + (i + 1) * STEP_4H - 1,
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.min(open, close) - 0.5,
      close,
      volume: 1000,
      quoteVolume: 100_000,
      trades: 200,
      takerBuyBase: 500,
      takerBuyQuote: 50_000,
    });
  }
  return out;
}

function make4hTrend(dir: 1 | -1): Kline[] {
  const out: Kline[] = [];
  let p = 100;
  for (let i = 0; i < 20; i += 1) {
    const close = p * (1 + dir * 0.015);
    out.push({
      openTime: BASE_MS + i * STEP_4H,
      closeTime: BASE_MS + (i + 1) * STEP_4H - 1,
      open: p,
      high: Math.max(p, close) * 1.002,
      low: Math.min(p, close) * 0.998,
      close,
      volume: 1000,
      quoteVolume: 100_000,
      trades: 200,
      takerBuyBase: 500,
      takerBuyQuote: 50_000,
    });
    p = close;
  }
  return out;
}

test('★ SweepReversion：多空对称扫损回收触发，止损极值外+0.4ATR、止盈锚定 POC/VA 且严格限定 1.8R–2.5R', () => {
  // count=34 使最后一根收在 wave[13] (-0.95 -> 96.2) 箱体下沿，无虚假跳空
  const longBars = makeBox15mKlines({ count: 34, low: 96, high: 104 });
  const prevLong = longBars[longBars.length - 1]!;
  // 第 40 根向下刺破箱体低点 96 至 95.1，收回箱体内 96.3（下影占比 ≈ 58%），放量 1.5x + 主动买 55%
  longBars.push({
    openTime: prevLong.closeTime + 1,
    closeTime: prevLong.closeTime + STEP_15M,
    open: 96.2,
    low: 95.1,
    close: 96.3,
    high: 96.8,
    volume: 1_500_000 / 96.3,
    quoteVolume: 1_500_000,
    trades: 300,
    takerBuyBase: (1_500_000 / 96.3) * 0.55,
    takerBuyQuote: 1_500_000 * 0.55,
  });

  const longSig = detectSweepReversion({
    symbol: 'SOLUSDT',
    klines15m: longBars,
    klines4h: make4hChop(),
    marketRegime: 'range_active',
  });
  assert.ok(longSig, '应触发多头扫低回收信号');
  assert.equal(longSig.side, 'long');
  assert.equal(longSig.playbook, 'sweep_reversion');
  assert.equal(longSig.timeStopHours, 8);
  assert.ok(longSig.stopLoss < 95.1, '多头止损必须在插针低点下方外加 0.4×ATR15m');
  assert.ok(longSig.takeProfit > 96.3);
  assert.ok(longSig.rrRatio >= 1.8 && longSig.rrRatio <= 2.5, `rrRatio 必须在 [1.8, 2.5]，实际 ${longSig.rrRatio}`);
  assert.ok(longSig.stopDistancePct > 0);
  assert.match(longSig.reason, /扫低回收做多/);

  // 严格镜像对称空头（围绕中轴 100 垂直翻转 OHLC 与主动买卖占比）
  const mirrorPrice = (p: number): number => 200 - p;
  const shortBars: Kline[] = longBars.map((k) => {
    const buyRatio = k.quoteVolume > 0 ? k.takerBuyQuote / k.quoteVolume : 0.5;
    const mirrorClose = mirrorPrice(k.close);
    const mirrorVol = k.quoteVolume / mirrorClose;
    return {
      ...k,
      open: mirrorPrice(k.open),
      high: mirrorPrice(k.low),
      low: mirrorPrice(k.high),
      close: mirrorClose,
      volume: mirrorVol,
      takerBuyBase: mirrorVol * (1 - buyRatio),
      takerBuyQuote: k.quoteVolume * (1 - buyRatio),
    };
  });

  const shortSig = detectSweepReversion({
    symbol: 'ETHUSDT',
    klines15m: shortBars,
    klines4h: make4hChop(),
    marketRegime: 'range_active',
  });
  assert.ok(shortSig, '应触发空头扫高回收信号');
  assert.equal(shortSig.side, 'short');
  assert.equal(shortSig.playbook, 'sweep_reversion');
  assert.equal(shortSig.timeStopHours, 8);
  assert.ok(shortSig.stopLoss > 104.9, '空头止损必须在插针高点上方外加 0.4×ATR15m');
  assert.ok(shortSig.takeProfit < 103.7);
  assert.ok(shortSig.rrRatio >= 1.8 && shortSig.rrRatio <= 2.5, `rrRatio 必须在 [1.8, 2.5]，实际 ${shortSig.rrRatio}`);
  assert.match(shortSig.reason, /扫高回收做空/);
  assert.equal(longSig.score, shortSig.score, '严格镜像多空样本评分应完全对称');
  assert.equal(longSig.rrRatio, shortSig.rrRatio, '严格镜像多空样本 R:R 应完全对称');

  // 叠加顺向强平偏斜加分，无强平流无缝降级
  const longWithLiq = detectSweepReversion({
    symbol: 'SOLUSDT',
    klines15m: longBars,
    klines4h: make4hChop(),
    marketRegime: 'range_active',
    liquidationImbalance1h: 0.65,
  });
  assert.ok(longWithLiq && longWithLiq.score === longSig.score + 8, '顺向强平偏斜应精准加 8 分');
  assert.match(longWithLiq.reason, /强平共振/);
});

test('★ SweepReversion：dead_chop 禁用、趋势市严禁逆势触发、无局部箱体过滤、零前视与双向扫损放弃', () => {
  const shortBars = makeBox15mKlines({ count: 39, low: 96, high: 104 });
  const prev = shortBars[shortBars.length - 1]!;
  shortBars.push({
    openTime: prev.closeTime + 1,
    closeTime: prev.closeTime + STEP_15M,
    open: 103.7,
    high: 105.4,
    close: 103.55,
    low: 103.3,
    volume: 1_900_000 / 103.55,
    quoteVolume: 1_900_000,
    trades: 300,
    takerBuyBase: (1_900_000 / 103.55) * 0.42,
    takerBuyQuote: 1_900_000 * 0.42,
  });

  // 1) dead_chop 禁止触发
  assert.equal(
    detectSweepReversion({
      symbol: 'ETHUSDT',
      klines15m: shortBars,
      klines4h: make4hChop(),
      marketRegime: 'dead_chop',
    }),
    null,
  );

  // 2) trend_bull 禁止逆势做空（即使个币 4h ER < 0.32）
  assert.equal(
    detectSweepReversion({
      symbol: 'ETHUSDT',
      klines15m: shortBars,
      klines4h: make4hChop(),
      marketRegime: 'trend_bull',
    }),
    null,
  );

  // 3) 非 range_active 且个币 4h 为强单边趋势（ER >= 0.32）→ 禁止触发
  const trend4h = make4hTrend(-1);
  assert.ok((computeEfficiencyRatio(trend4h, 12) ?? 0) > 0.8);
  assert.equal(
    detectSweepReversion({
      symbol: 'ETHUSDT',
      klines15m: shortBars,
      klines4h: trend4h,
      marketRegime: 'trend_bear',
    }),
    null,
  );

  // 4) 无 marketRegime 时若个币 4h 局部 ER < 0.32 箱体仍可生效
  const localBoxOnly = detectSweepReversion({
    symbol: 'ETHUSDT',
    klines15m: shortBars,
    klines4h: make4hChop(),
  });
  assert.ok(localBoxOnly && localBoxOnly.side === 'short');

  // 5) 零前视：nowMs 早于最后一根扫损 K 线 closeTime 时必须忽略未收盘 K 线
  assert.equal(
    detectSweepReversion({
      symbol: 'ETHUSDT',
      klines15m: shortBars,
      klines4h: make4hChop(),
      marketRegime: 'range_active',
      nowMs: prev.closeTime,
    }),
    null,
  );

  // 6) 双向巨幅扫损画门线（同一根既破 boxLow 又破 boxHigh）→ 放弃
  const whipBars = makeBox15mKlines({ count: 39, low: 96, high: 104 });
  const pw = whipBars[whipBars.length - 1]!;
  whipBars.push({
    openTime: pw.closeTime + 1,
    closeTime: pw.closeTime + STEP_15M,
    open: 100,
    high: 106,
    low: 94,
    close: 100,
    volume: 2_000_000 / 100,
    quoteVolume: 2_000_000,
    trades: 300,
    takerBuyBase: 10_000,
    takerBuyQuote: 1_000_000,
  });
  assert.equal(
    detectSweepReversion({
      symbol: 'WHIPUSDT',
      klines15m: whipBars,
      klines4h: make4hChop(),
      marketRegime: 'range_active',
    }),
    null,
  );

  // 7) 无放量且无 Taker 主动流拐头 → 不触发
  const weakBars = shortBars.map((k, i) =>
    i === shortBars.length - 1
      ? { ...k, quoteVolume: 900_000, takerBuyQuote: 900_000 * 0.51 }
      : k,
  );
  assert.equal(
    detectSweepReversion({
      symbol: 'WEAKUSDT',
      klines15m: weakBars,
      klines4h: make4hChop(),
      marketRegime: 'range_active',
    }),
    null,
  );

  // 8) 窄箱体目标空间 < 2.0×ATR15m → 拒绝（绝不强造无空间假反转）
  const narrowBars = makeBox15mKlines({ count: 39, low: 99, high: 101 });
  const pn = narrowBars[narrowBars.length - 1]!;
  narrowBars.push({
    openTime: pn.closeTime + 1,
    closeTime: pn.closeTime + STEP_15M,
    open: 100.8,
    high: 101.6,
    close: 100.75,
    low: 100.6,
    volume: 2_000_000 / 100.75,
    quoteVolume: 2_000_000,
    trades: 200,
    takerBuyBase: (2_000_000 / 100.75) * 0.4,
    takerBuyQuote: 2_000_000 * 0.4,
  });
  assert.equal(
    detectSweepReversion({
      symbol: 'NARROWUSDT',
      klines15m: narrowBars,
      klines4h: make4hChop(),
      marketRegime: 'range_active',
    }),
    null,
  );
});
