import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMarketStreamUrl, resolveEndpoints } from '../binance/endpoints.js';
import { selectPrescreenSymbols, type RadarUniverseRow } from './ai500.js';
import { MarketPulseTracker } from './marketPulse.js';

const BASE_MS = Date.UTC(2026, 10, 26, 8, 0, 0);

test('★ buildMarketStreamUrl：实盘走 /market/stream 路由，Demo/测试网走 /stream', () => {
  const prod = buildMarketStreamUrl(resolveEndpoints('production'), ['!miniTicker@arr']);
  const demo = buildMarketStreamUrl(resolveEndpoints('demo'), ['!miniTicker@arr']);
  assert.equal(prod, 'wss://fstream.binance.com/market/stream?streams=!miniTicker@arr');
  assert.equal(demo, 'wss://demo-fstream.binance.com/stream?streams=!miniTicker@arr');
});

test('★ MarketPulseTracker：秒抓「24h 横盘但最近 5m 突发点火」暗马，同时严守 30M 流动底线与抗插针/透支过滤', () => {
  const tracker = new MarketPulseTracker();

  // 模拟连续 6 分钟的 1s 推送（每分钟喂 2 帧即可构成完整分钟桶）
  for (let m = 0; m < 6; m += 1) {
    const t0 = BASE_MS + m * 60_000;
    const t1 = t0 + 30_000;

    // 1) DARKHORSEUSDT：24h 涨幅仅 +1.8%（24h榜完全不起眼），成交额 60M（分钟均量 41.7K），
    //    前 2 分钟横盘 10.00，后 4 分钟放量 4x 顺滑拉升到 10.22（+2.2%）
    const dhPrice0 = m < 2 ? 10.0 : 10.0 + (m - 1) * 0.05;
    const dhPrice1 = m < 2 ? 10.0 : 10.0 + (m - 1) * 0.055;
    const dhVolBase = 60_000_000 + (m >= 2 ? (m - 1) * 260_000 : m * 30_000);

    // 2) FLUSHUSDT：突然 5m 放量单边急砸 -2.4%（空头暗马）
    const flPrice0 = m < 2 ? 5.0 : 5.0 - (m - 1) * 0.025;
    const flPrice1 = m < 2 ? 5.0 : 5.0 - (m - 1) * 0.03;
    const flVolBase = 80_000_000 + (m >= 2 ? (m - 1) * 320_000 : m * 40_000);

    // 3) TINYLIQUSDT：同样暴涨 +4%，但 24h 成交额仅 12M（<30M 流动性红线 → 必须拦截）
    const tinyPrice = m < 2 ? 1.0 : 1.0 + (m - 1) * 0.012;
    const tinyVol = 12_000_000 + m * 150_000;

    // 4) WHIPSAWUSDT：冲高 +3.5% 又原地砸回 +0.1%（画门插针，效率极低 → 必须拦截）
    const whipPrice0 = m === 4 ? 20.7 : 20.0;
    const whipPrice1 = m === 4 ? 20.02 : 20.01;
    const whipVol = 70_000_000 + m * 300_000;

    // 5) BLOWOFFUSDT：24h 已暴涨 +105% / 振幅 130% 的极端末期妖币（必须拦截）
    const blowPrice = m < 2 ? 2.02 : 2.02 + (m - 1) * 0.01;
    const blowVol = 150_000_000 + m * 500_000;

    // 5b) LEADER72USDT：24h 涨幅 +72% / 振幅 80% 的健康高弹性真龙（V3 放宽至 95%/120%，必须放行！）
    const leaderPrice0 = m < 2 ? 1.72 : 1.72 + (m - 1) * 0.01;
    const leaderPrice1 = m < 2 ? 1.72 : 1.72 + (m - 1) * 0.012;
    const leaderVol = 120_000_000 + (m >= 2 ? (m - 1) * 450_000 : m * 40_000);

    // 6) USDCUSDT：稳定币（必须忽略）
    tracker.ingestBatch(
      [
        { s: 'DARKHORSEUSDT', E: t0, c: dhPrice0, o: 10.0, h: 10.3, l: 9.8, q: dhVolBase },
        { s: 'FLUSHUSDT', E: t0, c: flPrice0, o: 5.0, h: 5.1, l: 4.85, q: flVolBase },
        { s: 'TINYLIQUSDT', E: t0, c: tinyPrice, o: 1.0, h: 1.06, l: 0.98, q: tinyVol },
        { s: 'WHIPSAWUSDT', E: t0, c: whipPrice0, o: 20.0, h: 20.8, l: 19.9, q: whipVol },
        { s: 'BLOWOFFUSDT', E: t0, c: blowPrice, o: 1.0, h: 2.3, l: 1.0, q: blowVol },
        { s: 'LEADER72USDT', E: t0, c: leaderPrice0, o: 1.0, h: 1.8, l: 1.0, q: leaderVol },
        { s: 'USDCUSDT', E: t0, c: 1.0, o: 1.0, h: 1.01, l: 0.99, q: 500_000_000 },
      ],
      t0,
    );
    tracker.ingestBatch(
      [
        { s: 'DARKHORSEUSDT', E: t1, c: dhPrice1, o: 10.0, h: 10.3, l: 9.8, q: dhVolBase + (m >= 2 ? 120_000 : 10_000) },
        { s: 'FLUSHUSDT', E: t1, c: flPrice1, o: 5.0, h: 5.1, l: 4.85, q: flVolBase + (m >= 2 ? 140_000 : 10_000) },
        { s: 'TINYLIQUSDT', E: t1, c: tinyPrice * 1.003, o: 1.0, h: 1.06, l: 0.98, q: tinyVol + 80_000 },
        { s: 'WHIPSAWUSDT', E: t1, c: whipPrice1, o: 20.0, h: 20.8, l: 19.9, q: whipVol + 120_000 },
        { s: 'BLOWOFFUSDT', E: t1, c: blowPrice * 1.002, o: 1.0, h: 2.3, l: 1.0, q: blowVol + 200_000 },
        { s: 'LEADER72USDT', E: t1, c: leaderPrice1, o: 1.0, h: 1.8, l: 1.0, q: leaderVol + (m >= 2 ? 220_000 : 20_000) },
      ],
      t1,
    );
  }

  const nowMs = BASE_MS + 5 * 60_000 + 45_000;
  const hot = tracker.getHotSignals({ limit: 8, minQuoteVolume24h: 30_000_000, nowMs });
  const syms = hot.map((h) => h.symbol);

  assert.ok(syms.includes('DARKHORSEUSDT'), `应捕获多头暗马，实际 ${syms.join(',')}`);
  assert.ok(syms.includes('FLUSHUSDT'), `应捕获空头急砸暗马，实际 ${syms.join(',')}`);
  assert.ok(syms.includes('LEADER72USDT'), `72%/80% 振幅的健康高弹性真龙应被放行，实际 ${syms.join(',')}`);
  assert.ok(!syms.includes('TINYLIQUSDT'), `低于 30M 成交额的小币绝不可被提名`);
  assert.ok(!syms.includes('WHIPSAWUSDT'), `来回插针画门币不可被提名`);
  assert.ok(!syms.includes('BLOWOFFUSDT'), `24h 已暴涨 >95% / 振幅 >120% 的极端透支妖币不可被提名`);
  assert.ok(!syms.includes('USDCUSDT'), `稳定币不可被提名`);

  const dh = hot.find((h) => h.symbol === 'DARKHORSEUSDT')!;
  const fl = hot.find((h) => h.symbol === 'FLUSHUSDT')!;
  assert.equal(dh.direction, 'long');
  assert.equal(fl.direction, 'short');
  assert.ok(dh.volSurge5m >= 1.8, `多头暗马 5m 放量倍率应 ≥1.8，实际 ${dh.volSurge5m}`);

  // 超过 3 分钟未收到帧后自动失效，不返回陈旧僵尸信号
  const staleHot = tracker.getHotSignals({
    limit: 8,
    minQuoteVolume24h: 30_000_000,
    nowMs: nowMs + 4 * 60_000,
  });
  assert.equal(staleHot.length, 0);
});

test('★ MarketPulse × AI500 初筛联动：24h 平淡的暗马靠 WS 脉冲提名抢进前 6，且绝不绕过流动性/透支护栏', () => {
  const rows: RadarUniverseRow[] = [
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `MAJOR${i}USDT`,
      price: 100,
      quoteVolume24h: (30 - i) * 100_000_000,
      changePercent24h: 1.5 + i * 0.5,
      high24h: 105,
      low24h: 95,
      fundingRate: 0.0001,
    })),
    // 24h 涨幅只有 +1.2%、处于区间中部、成交额垫底，没有 WS 脉冲根本进不了前 6
    {
      symbol: 'DARKHORSEUSDT',
      price: 10.12,
      quoteVolume24h: 45_000_000,
      changePercent24h: 1.2,
      high24h: 10.5,
      low24h: 9.8,
      fundingRate: 0.00005,
    },
    // 极端末期 +105% / 130% 振幅妖币就算混进 pulseSymbols 也会被 selectPrescreenSymbols 拦截
    {
      symbol: 'MANTRAUSDT',
      price: 2.05,
      quoteVolume24h: 80_000_000,
      changePercent24h: 105,
      high24h: 2.3,
      low24h: 1.0,
      fundingRate: -0.002,
    },
    // 健康高弹性真龙（+75% / 振幅 80%）应允许通过脉冲通道抢进前 6
    {
      symbol: 'DRAGON75USDT',
      price: 1.75,
      quoteVolume24h: 70_000_000,
      changePercent24h: 75,
      high24h: 1.8,
      low24h: 1.0,
      fundingRate: -0.0005,
    },
  ];

  // 无脉冲时 DARKHORSEUSDT 排不进前 6
  const withoutPulse = selectPrescreenSymbols(rows, { limit: 6, alwaysInclude: new Set(['MAJOR0USDT']) });
  assert.ok(!withoutPulse.includes('DARKHORSEUSDT'));

  // 有 WS 脉冲提名时 DARKHORSEUSDT 与 DRAGON75USDT 抢进前 6，同时 MANTRAUSDT(+105%) 与未过流动性过滤的 TINYLIQUSDT 被挡在门外
  const withPulse = selectPrescreenSymbols(rows, {
    limit: 6,
    alwaysInclude: new Set(['MAJOR0USDT']),
    pulseSymbols: ['TINYLIQUSDT', 'MANTRAUSDT', 'DARKHORSEUSDT', 'DRAGON75USDT'],
  });
  assert.ok(withPulse.includes('DARKHORSEUSDT'), `WS 脉冲暗马应进入前 6，实际 ${withPulse.join(',')}`);
  assert.ok(withPulse.includes('DRAGON75USDT'), `75% 健康高弹性真龙应通过脉冲通道进前 6，实际 ${withPulse.join(',')}`);
  assert.ok(!withPulse.includes('MANTRAUSDT'), `末期 >95% 极端透支币即使提名也要被拦截`);
  assert.ok(!withPulse.includes('TINYLIQUSDT'), `未过流动性过滤的币绝不可混入初筛`);
});

test('★★★ #153 P2 #8：乱序跨分钟帧不回退 lastPrice，且稀疏多分钟跳变不虚高放大 volSurge5m', () => {
  const tracker = new MarketPulseTracker();
  const baseMin = Math.floor(BASE_MS / 60_000) * 60_000;

  // 1) 稀疏分钟场景：24h 成交额 144M（每分钟均量 100K）。仅在 m=0 与 m=4 推两帧，中间空 3 分钟累计增量 300K
  // 旧实现用 win5.length=2 当分母会把 300K 错算成 300K/(100K*2)=1.5x；真实经过 5 分钟实际仅 0.6x
  tracker.ingestBatch(
    [{ s: 'SPARSEUSDT', c: '10.00', o: '10.00', h: '10.05', l: '9.95', q: '144000000', E: baseMin }],
    baseMin,
  );
  tracker.ingestBatch(
    [
      {
        s: 'SPARSEUSDT',
        c: '10.16',
        o: '10.00',
        h: '10.18',
        l: '9.95',
        q: '144450000', // +450K over 5 minutes = 0.9x avgPerMin * 5 (would falsely hit 2.25x >= 1.8x under length=2!)
        E: baseMin + 4 * 60_000 + 10_000,
      },
    ],
    baseMin + 4 * 60_000 + 10_000,
  );
  const sparseSignals = tracker.getHotSignals({
    minQuoteVolume24h: 30_000_000,
    nowMs: baseMin + 4 * 60_000 + 15_000,
  });
  assert.equal(sparseSignals.length, 0, '稀疏 5 分钟仅 +0.9x 分钟均量不得靠 win5.length=2 虚增触发假点火');

  // 2) 乱序跨分钟帧（在 lastEventAtMs - 5_000 窗口内）：不得把 lastPrice / lastEventAtMs 倒退覆盖
  const tNew = baseMin + 5 * 60_000 + 2_000;
  const tOld = baseMin + 5 * 60_000 - 1_000; // 早 3 秒（上一分钟，处于 5s 容忍窗内）
  tracker.ingestBatch([{ s: 'OOOUSDT', c: '20.00', o: '20.00', h: '20.00', l: '20.00', q: '49950000', E: tNew - 120_000 }], tNew - 120_000);
  tracker.ingestBatch([{ s: 'OOOUSDT', c: '20.00', o: '20.00', h: '20.00', l: '20.00', q: '50000000', E: tNew - 60_000 }], tNew - 60_000);
  tracker.ingestBatch([{ s: 'OOOUSDT', c: '20.60', o: '20.00', h: '20.60', l: '20.00', q: '50500000', E: tNew }], tNew);
  tracker.ingestBatch([{ s: 'OOOUSDT', c: '20.10', o: '20.00', h: '20.90', l: '19.80', q: '50100000', E: tOld }], tNew + 500);
  // 若 lastPrice 被乱序包回退成 20.10（+0.5%）会低于 ret5m 阈值；只有保住 20.60（+3.0%）才保留真实冲高
  const oooHot = tracker.getHotSignals({ minQuoteVolume24h: 30_000_000, nowMs: tNew + 1_000 });
  assert.ok(oooHot.some((s) => s.symbol === 'OOOUSDT' && s.ret5mPct >= 2.9));
});

test('★★★ P0：跨分钟跳空新桶纳入 openPrice 计入高低区间且 efficiency 严格钳在 [0,1]，杜绝 range=1e-12 引爆 pulseScore', () => {
  const tracker = new MarketPulseTracker();
  const baseMin = Math.floor(BASE_MS / 60_000) * 60_000;

  // m=0 在 10.00，m=1 一次性跳空至 10.30（+3%），随后 m=2、m=3 恒定 10.30；
  // 旧实现新桶忽略 openPrice 令 m=1..3 的 high=low=10.30 → range5=1e-12 → efficiency5m=3e11 劫持 pulseScore！
  tracker.ingestBatch(
    [{ s: 'GAPUSDT', c: '10.00', o: '10.00', h: '10.00', l: '10.00', q: '60000000', E: baseMin }],
    baseMin,
  );
  for (let m = 1; m <= 3; m += 1) {
    const t = baseMin + m * 60_000;
    tracker.ingestBatch(
      [{ s: 'GAPUSDT', c: '10.30', o: '10.00', h: '10.30', l: '10.00', q: String(60_000_000 + m * 250_000), E: t }],
      t,
    );
  }
  // 把 m=0 推到 5m 窗之外（nowMinute = baseMin/60_000 + 5，win5 为 m=1..3，open5=10.00, closeNow=10.30）
  tracker.ingestBatch(
    [{ s: 'GAPUSDT', c: '10.30', o: '10.00', h: '10.30', l: '10.00', q: '61000000', E: baseMin + 5 * 60_000 }],
    baseMin + 5 * 60_000,
  );

  const signals = tracker.getHotSignals({
    minQuoteVolume24h: 30_000_000,
    nowMs: baseMin + 5 * 60_000 + 5_000,
  });
  const gapSig = signals.find((s) => s.symbol === 'GAPUSDT');
  assert.ok(gapSig, '跳空 +3% 高流动标的仍可正常产出合理脉冲信号');
  assert.ok(gapSig.efficiency5m >= 0 && gapSig.efficiency5m <= 1, `efficiency5m 必须 ∈ [0,1]，实际 ${gapSig.efficiency5m}`);
  assert.ok(gapSig.efficiency15m >= 0 && gapSig.efficiency15m <= 1, `efficiency15m 必须 ∈ [0,1]，实际 ${gapSig.efficiency15m}`);
  assert.ok(gapSig.pulseScore < 50, `pulseScore 必须处于合理量级而非被 1e12 劫持，实际 ${gapSig.pulseScore}`);
});

test('★★★ MarketPulseTracker.getFreshPrice 命中窗口内实时价且超时返回 null', () => {
  const tracker = new MarketPulseTracker();
  const t0 = BASE_MS;
  tracker.ingestBatch(
    [{ s: 'BTCUSDT', c: '84250.5', o: '84000', h: '84500', l: '83900', q: '900000000', E: t0 }],
    t0,
  );
  assert.equal(tracker.getFreshPrice('btcusdt', 60_000, t0 + 5_000), 84250.5);
  assert.equal(tracker.getFreshPrice('BTCUSDT', 60_000, t0 + 60_000), 84250.5);
  assert.equal(tracker.getFreshPrice('BTCUSDT', 60_000, t0 + 60_001), null);
  assert.equal(tracker.getFreshPrice('UNKNOWNUSDT', 60_000, t0 + 1_000), null);
});
