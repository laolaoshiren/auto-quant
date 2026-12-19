/**
 * M2.1 单元测试与离线多币种样本打分验收：AI500 六维选币雷达（`radar/ai500.ts`）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Kline } from '@aq/shared';

import {
  AI500_ARCHETYPE_QUALIFY_THRESHOLD,
  AI500_MIN_WALL_VOLUME_SHARE,
  aggregate15mTo1h,
  filterRadarUniverse,
  rankAi500Candidates,
  scoreAi500Symbol,
  selectMultiArchetypeCandidates,
  selectPrescreenSymbols,
  type Ai500Candidate,
  type RadarUniverseRow,
} from './ai500.js';

function makeTrendKlines(options: {
  count: number;
  startPrice: number;
  stepPct: number;
  intervalMs: number;
  baseQuoteVol: number;
  takerBuyRatio: number;
  lastVolMultiplier?: number;
  lastBodyRatio?: number;
  lastUpperWickSpike?: number;
  lastJumpPct?: number;
}): Kline[] {
  const out: Kline[] = [];
  const t0 = Date.UTC(2026, 10, 20, 0, 0, 0);
  let price = options.startPrice;

  for (let i = 0; i < options.count; i += 1) {
    const isLast = i === options.count - 1;
    const step = isLast && options.lastJumpPct !== undefined ? options.lastJumpPct : options.stepPct;
    const open = price;
    const close = open * (1 + step);
    const body = Math.abs(close - open);
    const minSpan = Math.max(body, open * 0.003);
    const ratio = isLast && options.lastBodyRatio !== undefined ? options.lastBodyRatio : 0.72;
    const totalRange = minSpan / Math.max(ratio, 0.1);
    const wickHalf = Math.max(0, (totalRange - body) / 2);

    let high = Math.max(open, close) + wickHalf;
    const low = Math.max(1e-6, Math.min(open, close) - wickHalf);
    if (isLast && options.lastUpperWickSpike) {
      high = Math.max(open, close) + open * options.lastUpperWickSpike;
    }

    const qv = options.baseQuoteVol * (isLast ? (options.lastVolMultiplier ?? 1) : 1);
    const vol = qv / Math.max(close, 1e-6);
    out.push({
      openTime: t0 + i * options.intervalMs,
      closeTime: t0 + (i + 1) * options.intervalMs - 1,
      open,
      high,
      low,
      close,
      volume: vol,
      quoteVolume: qv,
      trades: 100,
      takerBuyBase: vol * options.takerBuyRatio,
      takerBuyQuote: qv * options.takerBuyRatio,
    });
    price = close;
  }
  return out;
}

test('★ M2.1 流动性硬过滤：剔除稳定币、低成交额与低 OI，但豁免 alwaysInclude', () => {
  const rows: RadarUniverseRow[] = [
    { symbol: 'BTCUSDT', price: 68000, quoteVolume24h: 8_000_000_000, changePercent24h: 1.5, high24h: 69000, low24h: 67000, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
    { symbol: 'USDCUSDT', price: 1.0, quoteVolume24h: 500_000_000, changePercent24h: 0.01, high24h: 1.001, low24h: 0.999, fundingRate: 0, openInterestUsd: 100_000_000 },
    { symbol: 'TINYUSDT', price: 0.05, quoteVolume24h: 5_000_000, changePercent24h: 12, high24h: 0.06, low24h: 0.04, fundingRate: 0.0001, openInterestUsd: 2_000_000 },
    { symbol: 'LOWOIUSDT', price: 2.0, quoteVolume24h: 60_000_000, changePercent24h: 4, high24h: 2.1, low24h: 1.9, fundingRate: 0.0001, openInterestUsd: 1_500_000 },
    { symbol: 'HELDUSDT', price: 1.2, quoteVolume24h: 2_000_000, changePercent24h: -2, high24h: 1.3, low24h: 1.1, fundingRate: 0, openInterestUsd: 500_000 },
    { symbol: 'SOLUSDT', price: 150, quoteVolume24h: 900_000_000, changePercent24h: 6.5, high24h: 155, low24h: 140, fundingRate: -0.0001, openInterestUsd: 400_000_000 },
  ];

  const filtered = filterRadarUniverse(rows, {
    minQuoteVolume24h: 30_000_000,
    minOpenInterestUsd: 5_000_000,
    alwaysInclude: new Set(['HELDUSDT']),
  });
  const syms = filtered.map((r) => r.symbol);
  assert.deepEqual(syms.sort(), ['BTCUSDT', 'HELDUSDT', 'SOLUSDT']);
});

test('★ M2.1 15m → 1h 聚合成帧时间对齐且成交额守恒', () => {
  const k15 = makeTrendKlines({
    count: 20,
    startPrice: 100,
    stepPct: 0.002,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_000_000,
    takerBuyRatio: 0.55,
  });
  const k1h = aggregate15mTo1h(k15);
  assert.equal(k1h.length, 5);
  assert.equal(k1h[4]!.close, k15[19]!.close);
  assert.equal(k1h[4]!.open, k15[16]!.open);
  assert.ok(Math.abs(k1h[4]!.quoteVolume - 4_000_000) < 1e-6);
});

test('★ M2.1 多空双向六维打分验收：干净起爆多头 & 干净破位空头均进强关注(≥75)，追高插针与空心拉盘被降分', () => {
  // 1) 干净多头起爆龙头（三周期共振 + 放量实体突破 + OI 增仓 + Taker 净买 + 负费率轧空 + RS Alpha + 合理 ATR 位置）
  const bull15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.0012,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.62,
    lastVolMultiplier: 2.6,
    lastBodyRatio: 0.8,
    lastJumpPct: 0.004,
  });
  const bull4h = makeTrendKlines({
    count: 45,
    startPrice: 80,
    stepPct: 0.006,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 30_000_000,
    takerBuyRatio: 0.6,
  });
  const bullLeader = scoreAi500Symbol({
    symbol: 'SOLUSDT',
    price: bull15[bull15.length - 1]!.close,
    quoteVolume24h: 850_000_000,
    changePercent24h: 7.2,
    fundingRate: -0.00025,
    klines15m: bull15,
    klines4h: bull4h,
    openInterestUsd: 350_000_000,
    oiChange1hPct: 3.4,
    oiChange4hPct: 6.2,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  // 2) 干净空头破位龙头（三周期空头共振 + 放量实体破位 + OI 增仓做空 + Taker 净卖 + 正费率挤多）
  const bear15 = makeTrendKlines({
    count: 80,
    startPrice: 50,
    stepPct: -0.0012,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_800_000,
    takerBuyRatio: 0.37,
    lastVolMultiplier: 2.5,
    lastBodyRatio: 0.78,
    lastJumpPct: -0.004,
  });
  const bear4h = makeTrendKlines({
    count: 45,
    startPrice: 62,
    stepPct: -0.006,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.39,
  });
  const bearLeader = scoreAi500Symbol({
    symbol: 'AVAXUSDT',
    price: bear15[bear15.length - 1]!.close,
    quoteVolume24h: 420_000_000,
    changePercent24h: -6.8,
    fundingRate: 0.00032,
    klines15m: bear15,
    klines4h: bear4h,
    openInterestUsd: 180_000_000,
    oiChange1hPct: 2.8,
    oiChange4hPct: 5.5,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  // 3) 末端追高 + 长上影插针 + 极端多头拥挤 + OI 背离
  const chaser15 = makeTrendKlines({
    count: 80,
    startPrice: 10,
    stepPct: 0.0004,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_000_000,
    takerBuyRatio: 0.43,
    lastVolMultiplier: 0.6,
    lastBodyRatio: 0.2,
    lastUpperWickSpike: 0.06,
    lastJumpPct: 0.045,
  });
  const chaser4h = makeTrendKlines({
    count: 45,
    startPrice: 9.5,
    stepPct: 0.001,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 10_000_000,
    takerBuyRatio: 0.47,
  });
  const chaser = scoreAi500Symbol({
    symbol: 'CHASEUSDT',
    price: chaser15[chaser15.length - 1]!.close,
    quoteVolume24h: 120_000_000,
    changePercent24h: 28,
    fundingRate: 0.00065,
    klines15m: chaser15,
    klines4h: chaser4h,
    openInterestUsd: 40_000_000,
    oiChange1hPct: -2.2,
    oiChange4hPct: -5.4,
    btcReturn1hPct: 0.2,
    btcReturn4hPct: 0.5,
  });

  assert.equal(bullLeader.bias, 'long');
  assert.equal(bullLeader.tier, 'strong', `干净多头应 ≥75 分，实际 ${bullLeader.score}`);
  assert.ok(bullLeader.score >= 80, `干净多头应拿到高分，实际 ${bullLeader.score}`);

  assert.equal(bearLeader.bias, 'short');
  assert.equal(bearLeader.tier, 'strong', `干净空头应 ≥75 分，实际 ${bearLeader.score}`);
  assert.ok(bearLeader.score >= 80, `干净空头应拿到高分，实际 ${bearLeader.score}`);

  assert.ok(
    chaser.score < 60 && chaser.tier === 'skip',
    `追高插针 + OI 背离应被压到 skip(<60)，实际 ${chaser.score}`,
  );
  assert.ok(chaser.tags.some((t) => t.includes('追单风险') || t.includes('长上影')));

  const ranked = rankAi500Candidates([chaser, bearLeader, bullLeader], { topN: 2 });
  assert.equal(ranked.strongCount, 2);
  assert.deepEqual(
    ranked.topCandidates.map((c) => c.symbol).sort(),
    ['AVAXUSDT', 'SOLUSDT'],
  );
});

test('★ M2.1 初筛轮询覆盖成交额/涨跌/振幅/费率且永不丢 alwaysInclude', () => {
  const rows: RadarUniverseRow[] = Array.from({ length: 40 }, (_, i) => ({
    symbol: `COIN${i}USDT`,
    price: 10 + i,
    quoteVolume24h: (40 - i) * 10_000_000,
    changePercent24h: (i % 2 === 0 ? 1 : -1) * (i * 1.1),
    high24h: (10 + i) * 1.05,
    low24h: (10 + i) * 0.95,
    fundingRate: (i - 20) * 0.00002,
  }));
  const picked = selectPrescreenSymbols(rows, {
    limit: 12,
    alwaysInclude: new Set(['COIN39USDT']),
  });
  assert.equal(picked.length, 12);
  assert.ok(picked.includes('COIN39USDT'));
});

test('★ 路线④：AI500 识别早期放量起爆加分，同时对末期高波动妖币（ATR>4.5% 且 24h>35%）打警示降权', () => {
  // 1) 早期起爆标的：温和震荡蓄势（ATR ≈ 0.9%）后刚离 EMA20（~1.0×ATR）放量实体起爆
  const early15 = makeTrendKlines({
    count: 80,
    startPrice: 10,
    stepPct: 0.0004,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.61,
    lastVolMultiplier: 2.4,
    lastBodyRatio: 0.78,
    lastJumpPct: 0.007,
  });
  for (let i = 0; i < early15.length - 1; i += 1) {
    const k = early15[i]!;
    k.high = Math.max(k.high, k.close * 1.0045);
    k.low = Math.min(k.low, k.close * 0.9955);
  }
  const early4h = makeTrendKlines({
    count: 45,
    startPrice: 8.5,
    stepPct: 0.005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.59,
  });
  const earlyScore = scoreAi500Symbol({
    symbol: 'EARLYUSDT',
    price: early15[early15.length - 1]!.close,
    quoteVolume24h: 180_000_000,
    changePercent24h: 11.5,
    fundingRate: -0.0001,
    klines15m: early15,
    klines4h: early4h,
    openInterestUsd: 60_000_000,
    oiChange1hPct: 3.1,
    oiChange4hPct: 6.5,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  // 2) 末期高波动妖币：ATR15m > 5% 且 24h 已涨 +58%
  const blowoff15 = makeTrendKlines({
    count: 80,
    startPrice: 1.0,
    stepPct: 0.006,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.58,
    lastVolMultiplier: 1.4,
    lastBodyRatio: 0.12, // 极端巨震：totalRange = body/0.12 -> 拉高 ATR > 5%
    lastJumpPct: 0.01,
  });
  // 让最近 30 根整体振幅放大（±3.5%），使 Wilder 平滑后的 ATR15m ≈ 6% (>4.5%)
  for (let i = blowoff15.length - 30; i < blowoff15.length; i += 1) {
    const k = blowoff15[i]!;
    k.high = k.close * 1.036;
    k.low = k.close * 0.964;
  }
  const blowoffScore = scoreAi500Symbol({
    symbol: 'BLOWOFFUSDT',
    price: blowoff15[blowoff15.length - 1]!.close,
    quoteVolume24h: 220_000_000,
    changePercent24h: 58.0,
    fundingRate: -0.0002,
    klines15m: blowoff15,
    klines4h: early4h,
    openInterestUsd: 50_000_000,
    oiChange1hPct: 1.0,
    oiChange4hPct: 2.0,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  assert.ok(earlyScore.tags.includes('早期放量起爆'), `早期起爆应带标签，实际 ${earlyScore.tags.join(',')}`);
  assert.ok(
    blowoffScore.tags.some((t) => t.startsWith('高波动警示')),
    `ATR>4.5% 且 24h>35% 应打高波动警示，实际 ${blowoffScore.tags.join(',')}`,
  );
  assert.ok(
    earlyScore.score > blowoffScore.score,
    `早期放量起爆(${earlyScore.score})应排在末期高波动妖币(${blowoffScore.score})之前`,
  );
  // 警示标签必须排在 tags 最前面，不被正向标签挤出前 6
  assert.ok(
    blowoffScore.tags[0]?.startsWith('高波动警示'),
    `高波动警示应置顶，实际首位为 ${blowoffScore.tags[0]}`,
  );
});

test('★ AI500 2.0 初筛前沿：早期贴边突破中盘币抢进前排，末期暴涨妖币(+96%)被逐出振幅/费率榜', () => {
  const rows: RadarUniverseRow[] = [
    // 10 个成交额大的主流币（但处于区间中部，无突破）
    ...Array.from({ length: 10 }, (_, i) => ({
      symbol: `MAJOR${i}USDT`,
      price: 100,
      quoteVolume24h: (20 - i) * 100_000_000,
      changePercent24h: 0.8,
      high24h: 102,
      low24h: 98,
      fundingRate: 0.0001,
    })),
    // 末期透支妖币：+96.5% / 振幅 110% / 极端负费率，成交额不高
    {
      symbol: 'MANTRAUSDT',
      price: 1.96,
      quoteVolume24h: 90_000_000,
      changePercent24h: 96.5,
      high24h: 2.1,
      low24h: 1.0,
      fundingRate: -0.0035,
    },
    // 早期突破前沿中盘币：+8.5%，价格贴近 24h 最高点（96% 位置），成交额中等
    {
      symbol: 'FRONTIERUSDT',
      price: 10.85,
      quoteVolume24h: 110_000_000,
      changePercent24h: 8.5,
      high24h: 10.9,
      low24h: 9.8,
      fundingRate: 0.0001,
    },
  ];

  const picked = selectPrescreenSymbols(rows, { limit: 6, alwaysInclude: new Set(['MAJOR0USDT']) });
  assert.ok(picked.includes('FRONTIERUSDT'), `早期贴边突破币应第一时间进入前 6 初筛，实际 ${picked.join(',')}`);
  assert.ok(!picked.includes('MANTRAUSDT'), `末期 +96.5% 透支妖币不应挤占振幅/费率初筛位，实际 ${picked.join(',')}`);
});

test('★ AI500 2.0 1h RS Alpha 灵敏捕获刚起势龙头 + 蓄势箱体放量突破 + 突破缩量回踩保分', () => {
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 9.0,
    stepPct: 0.0035,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.58,
  });

  // 1) 1h 突发领涨龙头：前 76 根低波横盘微涨（4h 涨幅很小），最后 4 根（1h）刚拉出 +4.2% 且最后 1 根放量实体破箱体
  const squeeze15 = makeTrendKlines({
    count: 80,
    startPrice: 10,
    stepPct: 0.0003,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_200_000,
    takerBuyRatio: 0.61,
  });
  // 让前 20 根压成紧致蓄势箱体（±0.4%），最后 4 根逐步走强并在第 80 根放量实体突破
  const basePrice = squeeze15[59]!.close;
  for (let i = 60; i < 76; i += 1) {
    const k = squeeze15[i]!;
    k.open = basePrice;
    k.close = basePrice * (1 + (i % 2 === 0 ? 0.001 : -0.0005));
    k.high = basePrice * 1.003;
    k.low = basePrice * 0.997;
    k.quoteVolume = 1_000_000;
    k.takerBuyQuote = 560_000;
  }
  let p = basePrice;
  for (let i = 76; i < 80; i += 1) {
    const k = squeeze15[i]!;
    const jump = i === 79 ? 0.015 : 0.008;
    k.open = p;
    k.close = p * (1 + jump);
    k.high = k.close * 1.0015;
    k.low = k.open * 0.999;
    k.quoteVolume = i === 79 ? 2_800_000 : 1_500_000;
    k.takerBuyQuote = k.quoteVolume * 0.66;
    p = k.close;
  }

  const squeezeRes = scoreAi500Symbol({
    symbol: 'SQUEEZEUSDT',
    price: squeeze15[79]!.close,
    quoteVolume24h: 160_000_000,
    changePercent24h: 6.5,
    fundingRate: -0.0001,
    klines15m: squeeze15,
    klines4h: k4h,
    openInterestUsd: 55_000_000,
    oiChange1hPct: 3.2,
    oiChange4hPct: 4.5,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 3.5, // 故意让 4h RS 不占优，验证 1h RS Alpha 独立生效
  });

  assert.ok(
    squeezeRes.metrics.rsAlpha1hPct !== undefined &&
      squeezeRes.metrics.rsAlpha1hPct !== null &&
      squeezeRes.metrics.rsAlpha1hPct >= 3.0,
    `应计算并暴露 rsAlpha1hPct，实际 ${squeezeRes.metrics.rsAlpha1hPct}`,
  );
  assert.ok(
    squeezeRes.tags.some((t) => t.startsWith('1h强势领涨')),
    `1h 领涨龙头应打 1h强势领涨 标签，实际 ${squeezeRes.tags.join(',')}`,
  );
  assert.ok(
    squeezeRes.tags.includes('蓄势放量突破'),
    `紧致箱体首根放量扩张应打 蓄势放量突破 标签，实际 ${squeezeRes.tags.join(',')}`,
  );
  assert.ok(squeezeRes.score >= 78, `蓄势放量起爆龙头应高分，实际 ${squeezeRes.score}`);

  // 2) 黄金缩量回踩确认：在刚才第 80 根大突破后，新增第 81 根缩量窄幅小阴回踩且守在箱体上沿上方
  const retest15 = [...squeeze15];
  const prevBar = squeeze15[79]!;
  retest15.push({
    openTime: prevBar.openTime + 15 * 60_000,
    closeTime: prevBar.closeTime + 15 * 60_000,
    open: prevBar.close,
    close: prevBar.close * 0.997,
    high: prevBar.close * 1.001,
    low: prevBar.close * 0.9955,
    volume: 120_000,
    quoteVolume: prevBar.quoteVolume * 0.45,
    trades: 80,
    takerBuyBase: 65_000,
    takerBuyQuote: prevBar.quoteVolume * 0.45 * 0.56,
  });
  const retestRes = scoreAi500Symbol({
    symbol: 'RETESTUSDT',
    price: retest15[retest15.length - 1]!.close,
    quoteVolume24h: 160_000_000,
    changePercent24h: 6.2,
    fundingRate: -0.0001,
    klines15m: retest15,
    klines4h: k4h,
    openInterestUsd: 55_000_000,
    oiChange1hPct: 3.0,
    oiChange4hPct: 4.5,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 0.2,
  });

  assert.ok(
    retestRes.tags.includes('突破回踩确认'),
    `放量突破后缩量守位回踩应识别为 突破回踩确认，实际 ${retestRes.tags.join(',')}`,
  );
  assert.ok(
    retestRes.dimensions.breakout >= 14,
    `突破回踩确认的突破量能分不应被误杀，实际 ${retestRes.dimensions.breakout}`,
  );
});

test('★ AI500 2.0 识破放量反砸派发（MMT型）与极端日内透支（MANTRA型 +96%）', () => {
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 1.0,
    stepPct: 0.008,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.55,
  });

  // 1) 冲高后最近 2 根放量反砸大阴线（如 MMTUSDT 0.3279 → 0.2962）
  const dump15 = makeTrendKlines({
    count: 80,
    startPrice: 0.25,
    stepPct: 0.003,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.54,
  });
  const peak = dump15[77]!.close;
  // 第 79、80 根连续放量实心大阴线反砸
  dump15[78]!.open = peak;
  dump15[78]!.high = peak * 1.003;
  dump15[78]!.close = peak * 0.975;
  dump15[78]!.low = peak * 0.972;
  dump15[78]!.quoteVolume = 4_000_000;
  dump15[78]!.takerBuyQuote = 1_400_000;

  dump15[79]!.open = dump15[78]!.close;
  dump15[79]!.high = dump15[78]!.close * 1.002;
  dump15[79]!.close = dump15[78]!.close * 0.978;
  dump15[79]!.low = dump15[78]!.close * 0.975;
  dump15[79]!.quoteVolume = 3_800_000;
  dump15[79]!.takerBuyQuote = 1_300_000;

  const dumpRes = scoreAi500Symbol({
    symbol: 'DUMPUSDT',
    price: dump15[79]!.close,
    quoteVolume24h: 180_000_000,
    changePercent24h: 18,
    fundingRate: 0.0001,
    klines15m: dump15,
    klines4h: k4h,
    openInterestUsd: 40_000_000,
    oiChange1hPct: -1.5,
    oiChange4hPct: 2.0,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  assert.ok(
    dumpRes.tags.includes('放量反砸警惕'),
    `冲高放量反砸应打 放量反砸警惕，实际 ${dumpRes.tags.join(',')}`,
  );
  assert.ok(
    !dumpRes.tags.includes('早期放量起爆'),
    `放量反砸标的绝不可误标 早期放量起爆`,
  );

  // 2) 极端透支妖币（MANTRA型：ATR ~6% 且 24h +96.5%）应被压到 skip(<65) 且双警示置顶
  const mantra15 = makeTrendKlines({
    count: 80,
    startPrice: 1.0,
    stepPct: 0.007,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 3_000_000,
    takerBuyRatio: 0.56,
  });
  for (let i = 50; i < 80; i += 1) {
    const k = mantra15[i]!;
    k.high = k.close * 1.036;
    k.low = k.close * 0.964;
  }
  const mantraRes = scoreAi500Symbol({
    symbol: 'MANTRAUSDT',
    price: mantra15[79]!.close,
    quoteVolume24h: 300_000_000,
    changePercent24h: 96.5,
    fundingRate: -0.0002,
    klines15m: mantra15,
    klines4h: k4h,
    openInterestUsd: 60_000_000,
    oiChange1hPct: 2.0,
    oiChange4hPct: 4.0,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  assert.ok(
    mantraRes.tags.some((t) => t.startsWith('高波动警示')) &&
      mantraRes.tags.some((t) => t.startsWith('日内透支警示')),
    `MANTRA型妖币应同时打高波动警示与日内透支警示，实际 ${mantraRes.tags.join(',')}`,
  );
  assert.ok(
    mantraRes.score < 70,
    `MANTRA型透支妖币应被阶梯降权至 <70，实际 ${mantraRes.score}`,
  );
});

test('★ Track 2 流动性与非加密过滤：默认剔除美股/黄金/ETF 永续，且采用 $20M 成交额 / $8M OI 默认门槛', () => {
  const rows: RadarUniverseRow[] = [
    { symbol: 'BTCUSDT', price: 95000, quoteVolume24h: 8_000_000_000, changePercent24h: 1.0, high24h: 96000, low24h: 94000, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
    { symbol: 'SOLUSDT', price: 190, quoteVolume24h: 900_000_000, changePercent24h: 8.5, high24h: 195, low24h: 175, fundingRate: 0.0001, openInterestUsd: 500_000_000 },
    { symbol: 'MIDALTUSDT', price: 3.2, quoteVolume24h: 22_000_000, changePercent24h: 6.5, high24h: 3.3, low24h: 2.95, fundingRate: -0.0001, openInterestUsd: 9_000_000 },
    { symbol: 'LOWVOLUSDT', price: 1.1, quoteVolume24h: 18_000_000, changePercent24h: 9.0, high24h: 1.2, low24h: 1.0, fundingRate: 0, openInterestUsd: 10_000_000 },
    { symbol: 'LOWOIUSDT', price: 1.1, quoteVolume24h: 35_000_000, changePercent24h: 9.0, high24h: 1.2, low24h: 1.0, fundingRate: 0, openInterestUsd: 6_500_000 },
    { symbol: 'NVDAUSDT', price: 140, quoteVolume24h: 500_000_000, changePercent24h: 5.0, high24h: 144, low24h: 133, fundingRate: 0.0001, openInterestUsd: 150_000_000 },
    { symbol: 'XAUUSDT', price: 2700, quoteVolume24h: 600_000_000, changePercent24h: 2.0, high24h: 2710, low24h: 2650, fundingRate: 0.0001, openInterestUsd: 200_000_000 },
    { symbol: 'PAXGUSDT', price: 2705, quoteVolume24h: 300_000_000, changePercent24h: 1.8, high24h: 2715, low24h: 2660, fundingRate: 0.0001, openInterestUsd: 100_000_000 },
    { symbol: 'SOXLUSDT', price: 32, quoteVolume24h: 400_000_000, changePercent24h: 8.0, high24h: 33, low24h: 29, fundingRate: 0.0001, openInterestUsd: 80_000_000 },
  ];

  const filtered = filterRadarUniverse(rows);
  assert.deepEqual(
    filtered.map((r) => r.symbol).sort(),
    ['BTCUSDT', 'MIDALTUSDT', 'SOLUSDT'],
  );
});

test('★ Track 2 废除 min(atrNow, atrPrev) 绞杀：低波蓄势首根真突破拿高 breakout 且 posPts 不再被扣到 0', () => {
  // 构造极窄低波蓄势箱体（前 78 根振幅仅 ±0.25%），第 79–80 根干净实体放量首破（+1.8%，distEma20Atr ~2.4–3.2×ATR）
  const k15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.0001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.54,
  });
  for (let i = 0; i < 79; i += 1) {
    const k = k15[i]!;
    k.open = 100;
    k.close = 100 * (1 + (i % 2 === 0 ? 0.0008 : -0.0004));
    k.high = 100.25;
    k.low = 99.75;
    k.quoteVolume = 1_500_000;
    k.takerBuyQuote = 1_500_000 * 0.54;
  }
  const lastBar = k15[79]!;
  lastBar.open = 100.1;
  lastBar.close = 102.0; // 首根实体突破 +1.9%
  lastBar.high = 102.15;
  lastBar.low = 100.0;
  lastBar.quoteVolume = 4_500_000; // 3x 放量
  lastBar.takerBuyQuote = 4_500_000 * 0.56; // 真实永续 56% 主动买盘（新校准满分档）

  // 4h 周期仍处于前期平盘/微弱滞后，验证降低 4h EMA50 滞后权重后主浪早期即可获高分
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 102,
    stepPct: -0.0005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 20_000_000,
    takerBuyRatio: 0.51,
  });
  k4h[43]!.close = 100.5;
  k4h[44]!.open = 100.5;
  k4h[44]!.close = 102.0;
  k4h[44]!.high = 102.2;
  k4h[44]!.low = 100.2;

  const freshRes = scoreAi500Symbol({
    symbol: 'SOLUSDT',
    price: lastBar.close,
    quoteVolume24h: 1_200_000_000,
    changePercent24h: 4.5,
    fundingRate: -0.0001,
    klines15m: k15,
    klines4h: k4h,
    openInterestUsd: 450_000_000,
    oiChange1hPct: 3.2,
    oiChange4hPct: 5.5,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  assert.equal(freshRes.bias, 'long');
  assert.ok(
    freshRes.dimensions.breakout >= 15,
    `低波蓄势首根真突破 breakout 应拿高分(≥15)，实际 ${freshRes.dimensions.breakout}`,
  );
  assert.ok(
    freshRes.dimensions.alphaPosition >= 12,
    `首根真突破不应被 distEma20Atr 扣光 posPts，实际 alphaPosition=${freshRes.dimensions.alphaPosition} (dist=${freshRes.metrics.distEma20Atr})`,
  );
  assert.equal(
    freshRes.metrics.overextendedPenalty,
    0,
    `首根真突破不应触发防追高扣分，实际 ${freshRes.metrics.overextendedPenalty}`,
  );
  assert.ok(
    !freshRes.tags.some((t) => t.startsWith('追单风险')),
    `首根真突破不应误标追单风险，实际 tags=${freshRes.tags.join(',')}`,
  );
  assert.ok(
    freshRes.dimensions.takerFlow >= 12,
    `校准后 55%+ 主动买盘应拿到高分(≥12)，实际 ${freshRes.dimensions.takerFlow}`,
  );
  assert.ok(
    freshRes.score >= 78,
    `低波蓄势首根真突破应直接进强关注(≥78)，实际 ${freshRes.score}`,
  );

  // 对比：高位连续多根拉伸透支（4h 已大涨 +14% 且 distEma20Atr > 3.5）仍应温和触发追单扣分
  const stretched15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.55,
  });
  let sp = stretched15[63]!.close;
  for (let i = 64; i < 80; i += 1) {
    const k = stretched15[i]!;
    k.open = sp;
    k.close = sp * 1.0085;
    k.high = k.close * 1.001;
    k.low = k.open * 0.999;
    k.quoteVolume = 1_500_000;
    k.takerBuyQuote = 1_500_000 * 0.55;
    sp = k.close;
  }
  const stretchedRes = scoreAi500Symbol({
    symbol: 'OVEREXTUSDT',
    price: stretched15[79]!.close,
    quoteVolume24h: 200_000_000,
    changePercent24h: 24,
    fundingRate: 0.0002,
    klines15m: stretched15,
    klines4h: k4h,
    openInterestUsd: 80_000_000,
    oiChange1hPct: 1.5,
    oiChange4hPct: 3.0,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  });

  assert.ok(
    (stretchedRes.metrics.overextendedPenalty ?? 0) > 0,
    `高位连续拉伸透支（dist=${stretchedRes.metrics.distEma20Atr}, 4h=${stretchedRes.metrics.change4hPct}%）应记录独立 overextendedPenalty`,
  );
  assert.ok(
    freshRes.score > stretchedRes.score,
    `首根真突破(${freshRes.score})应高于高位连续拉伸追高(${stretchedRes.score})`,
  );
});

test('★ AI500 v3 四条正交原型轨道：ignition / pullback / squeeze / compression 精确识别且缩量回踩不再被压死在 60 以下', () => {
  const bull4h = makeTrendKlines({
    count: 45,
    startPrice: 80,
    stepPct: 0.006,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 30_000_000,
    takerBuyRatio: 0.58,
  });

  // 1) ignition（早期放量起爆：温和震荡蓄势 ATR≈0.9% 后刚离 EMA20 放量实体起爆）
  const ign15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.0004,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.6,
    lastVolMultiplier: 2.5,
    lastBodyRatio: 0.78,
    lastJumpPct: 0.007,
  });
  for (let i = 0; i < ign15.length - 1; i += 1) {
    const k = ign15[i]!;
    k.high = Math.max(k.high, k.close * 1.0045);
    k.low = Math.min(k.low, k.close * 0.9955);
  }
  const ignRes = scoreAi500Symbol({
    symbol: 'IGNUSDT',
    price: ign15[79]!.close,
    quoteVolume24h: 350_000_000,
    changePercent24h: 8.0,
    fundingRate: 0.00005,
    klines15m: ign15,
    klines4h: bull4h,
    openInterestUsd: 120_000_000,
    oiChange1hPct: 2.4,
    oiChange4hPct: 4.8,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.3,
    headroomToWallAtr: 3.2,
  });
  assert.equal(ignRes.archetype, 'ignition');
  assert.ok(ignRes.archetypeScore >= 78, `ignition 原型分应 ≥78，实际 ${ignRes.archetypeScore}`);
  assert.equal(ignRes.qualified, true);
  assert.ok(ignRes.tags.includes('原型:早期起爆'));
  assert.ok(ignRes.archetypeReason && ignRes.archetypeReason.length > 0);

  // 2) pullback（强趋势缩量回踩 EMA20：最后 3 根温和缩量小阴线贴近 EMA20，无放量突破阳线）
  const pb15 = makeTrendKlines({
    count: 80,
    startPrice: 92,
    stepPct: 0.0018,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_200_000,
    takerBuyRatio: 0.54,
  });
  // 让最后 3 根缩量回调至接近 EMA20，且最后一根是缩量小阴线（volRatio ≈ 0.6）
  let pbPrice = pb15[76]!.close;
  for (let i = 77; i < 80; i += 1) {
    const k = pb15[i]!;
    k.open = pbPrice;
    k.close = pbPrice * 0.9965;
    k.high = pbPrice * 1.0005;
    k.low = k.close * 0.9985;
    k.quoteVolume = 1_300_000;
    k.takerBuyQuote = 1_300_000 * 0.48;
    pbPrice = k.close;
  }
  const pbRes = scoreAi500Symbol({
    symbol: 'PBUSDT',
    price: pb15[79]!.close,
    quoteVolume24h: 260_000_000,
    changePercent24h: 6.5,
    fundingRate: 0.00008,
    klines15m: pb15,
    klines4h: bull4h,
    openInterestUsd: 90_000_000,
    oiChange1hPct: 0.9,
    oiChange4hPct: 2.2,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 0.3,
    headroomToWallAtr: 2.8,
  });
  assert.equal(pbRes.bias, 'long');
  assert.equal(pbRes.archetype, 'pullback', `强趋势缩量回踩应识别为 pullback，实际 ${pbRes.archetype}`);
  assert.ok(
    pbRes.archetypeScore >= 72 && pbRes.archetypeScore <= 92,
    `pullback 契合分应在 72–92，实际 ${pbRes.archetypeScore}`,
  );
  assert.ok(
    pbRes.score >= 65,
    `结构完好的强趋势缩量回踩应获总分保底(≥65)，不再被压死在 60 以下，实际 ${pbRes.score}`,
  );
  assert.equal(pbRes.qualified, true);
  assert.ok(pbRes.tags.includes('原型:趋势回踩'), `应写 原型:趋势回踩，实际 ${pbRes.tags.join(',')}`);

  // 3) squeeze（极端负费率 + 强平偏斜 + 15m 长下影扫损回收）
  const sq15 = makeTrendKlines({
    count: 80,
    startPrice: 10,
    stepPct: 0.0002,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_800_000,
    takerBuyRatio: 0.51,
  });
  const sqLast = sq15[79]!;
  sqLast.open = sq15[78]!.close;
  sqLast.low = sqLast.open * 0.972; // 深度向下扫损插针
  sqLast.close = sqLast.open * 1.003; // 强力收回开盘上方（下影占比 > 75%）
  sqLast.high = sqLast.close * 1.003;
  sqLast.quoteVolume = 2_400_000;
  sqLast.takerBuyQuote = 2_400_000 * 0.56;
  const sqRes = scoreAi500Symbol({
    symbol: 'SQZUSDT',
    price: sqLast.close,
    quoteVolume24h: 190_000_000,
    changePercent24h: -2.0,
    fundingRate: -0.00045, // -0.045% 极端负费率
    klines15m: sq15,
    klines4h: bull4h,
    openInterestUsd: 70_000_000,
    oiChange1hPct: -2.6, // 空头止损/挤压平仓导致 OI 明显变动
    oiChange4hPct: -4.2,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 0.1,
    headroomToWallAtr: 2.6,
    derivativesFlow: {
      liquidationImbalance1h: 0.62,
      topTraderRatioChangePct: 1.5,
    },
  });
  assert.equal(sqRes.bias, 'long');
  assert.equal(sqRes.archetype, 'squeeze', `极端负费率+扫损下影回收应识别为 squeeze，实际 ${sqRes.archetype}`);
  assert.ok(sqRes.archetypeScore >= 75, `squeeze 契合分应 ≥75，实际 ${sqRes.archetypeScore}`);
  assert.equal(sqRes.qualified, true);
  assert.ok(sqRes.tags.includes('原型:挤压回收'));

  // 4) compression（16 根窄幅波动压缩箱体 + 贴近上沿 + OI 悄然堆高）
  const comp15 = makeTrendKlines({
    count: 80,
    startPrice: 20,
    stepPct: 0.0001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.52,
  });
  // 前段波动较大（±1.2%），最近 16 根明显收敛为窄箱体（±0.35%），现价贴近箱体上沿
  for (let i = 30; i < 64; i += 1) {
    const k = comp15[i]!;
    k.high = k.close * 1.012;
    k.low = k.close * 0.988;
  }
  const anchor = comp15[63]!.close;
  for (let i = 64; i < 80; i += 1) {
    const k = comp15[i]!;
    k.open = anchor * (1 + (i % 2 === 0 ? -0.001 : 0.001));
    k.close = i === 79 ? anchor * 1.003 : anchor * (1 + (i % 2 === 0 ? 0.001 : -0.001));
    k.high = anchor * 1.0035;
    k.low = anchor * 0.9965;
    k.quoteVolume = 1_100_000;
    k.takerBuyQuote = 1_100_000 * 0.52;
  }
  const comp4h = makeTrendKlines({
    count: 45,
    startPrice: 19.5,
    stepPct: 0.0005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 15_000_000,
    takerBuyRatio: 0.51,
  });
  const compRes = scoreAi500Symbol({
    symbol: 'COMPUSDT',
    price: comp15[79]!.close,
    quoteVolume24h: 150_000_000,
    changePercent24h: 1.8,
    fundingRate: 0.00005,
    klines15m: comp15,
    klines4h: comp4h,
    openInterestUsd: 65_000_000,
    oiChange1hPct: 1.2,
    oiChange4hPct: 3.1,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 0.0,
    headroomToWallAtr: 2.9,
  });
  assert.equal(compRes.bias, 'long');
  assert.equal(compRes.archetype, 'compression', `低波压缩贴沿+OI堆高应识别为 compression，实际 ${compRes.archetype}`);
  assert.ok(compRes.archetypeScore >= 72, `compression 契合分应 ≥72，实际 ${compRes.archetypeScore}`);
  assert.equal(
    compRes.qualified,
    false,
    'compression 已降级为观察/蓄势预警原型，在自身 score < strongThreshold 时绝不可单独置 qualified=true',
  );
  assert.ok(compRes.tags.includes('原型:波动压缩'));
});

test('★ AI500 v3 空间前置过滤 + 点差惩罚 + 非对称费率风控重校准', () => {
  const k15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.58,
    lastVolMultiplier: 2.3,
    lastBodyRatio: 0.75,
    lastJumpPct: 0.004,
  });
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 82,
    stepPct: 0.005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 28_000_000,
    takerBuyRatio: 0.58,
  });
  const baseInput = {
    symbol: 'WALLUSDT',
    price: k15[79]!.close,
    quoteVolume24h: 320_000_000,
    changePercent24h: 7.5,
    fundingRate: 0.00008, // 常规中性正费率 +0.008%
    klines15m: k15,
    klines4h: k4h,
    openInterestUsd: 120_000_000,
    oiChange1hPct: 2.2,
    oiChange4hPct: 4.5,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.3,
  };

  const noWall = scoreAi500Symbol(baseInput);
  const tightWall = scoreAi500Symbol({ ...baseInput, headroomToWallAtr: 0.45 });
  const midWall = scoreAi500Symbol({ ...baseInput, headroomToWallAtr: 0.72 });
  const mildWall = scoreAi500Symbol({ ...baseInput, headroomToWallAtr: 1.0 });
  const wideRoom = scoreAi500Symbol({ ...baseInput, headroomToWallAtr: 3.1 });
  const wideSpread = scoreAi500Symbol({ ...baseInput, spreadPct: 0.26 });

  assert.equal(noWall.wallBlocked, false);
  assert.equal(tightWall.wallBlocked, true);
  assert.equal(tightWall.qualified, false, '贴墙无空间必须拦截 qualified');
  assert.equal(tightWall.archetype, 'none');
  assert.ok(tightWall.tags[0]?.startsWith('贴墙无空间'), `贴墙警示应置顶，实际 ${tightWall.tags.join(',')}`);
  assert.ok(noWall.score - tightWall.score >= 9, `距墙 <0.6×ATR 应扣 10 分，差值 ${noWall.score - tightWall.score}`);

  assert.equal(midWall.wallBlocked, true);
  assert.equal(midWall.qualified, false);
  assert.ok(noWall.score - midWall.score >= 5 && noWall.score - midWall.score <= 7);

  assert.equal(mildWall.wallBlocked, false);
  assert.ok(noWall.score - mildWall.score >= 2 && noWall.score - mildWall.score <= 3);

  assert.equal(wideRoom.wallBlocked, false);
  assert.ok(wideRoom.tags.includes('顺向空间充裕'));
  assert.ok(wideRoom.dimensions.alphaPosition >= noWall.dimensions.alphaPosition);

  assert.ok(wideSpread.tags.some((t) => t.startsWith('点差偏宽')));
  assert.ok(noWall.score - wideSpread.score >= 4 && noWall.score - wideSpread.score <= 8);

  // 非对称费率重校准：负费率不再无脑拉满 13/13（封顶 10.5），极端同向拥挤严扣到 1.5/13
  const negFunding = scoreAi500Symbol({ ...baseInput, fundingRate: -0.00035 });
  const crowdedFunding = scoreAi500Symbol({ ...baseInput, fundingRate: 0.00045 });
  assert.equal(noWall.dimensions.funding, 9, '中性费率应给 9/13 基线');
  assert.ok(negFunding.dimensions.funding <= 10.5, `负费率不应再无脑满分 13，实际 ${negFunding.dimensions.funding}`);
  assert.ok(crowdedFunding.dimensions.funding <= 4, `极端拥挤正费率应严厉惩罚，实际 ${crowdedFunding.dimensions.funding}`);
  assert.ok(crowdedFunding.tags.some((t) => t.startsWith('多头拥挤')));
});

test('★ AI500 v3 BTC 4h Regime 条件化（熊市逆势诱多封顶 / 牛市逆势诱空对称 / 震荡偏好高位置）与衍生品微结构', () => {
  const bull15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.58,
    lastVolMultiplier: 2.2,
    lastBodyRatio: 0.72,
    lastJumpPct: 0.004,
  });
  const bull4h = makeTrendKlines({
    count: 45,
    startPrice: 82,
    stepPct: 0.005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.58,
  });
  const longBase = {
    symbol: 'ALTUSDT',
    price: bull15[79]!.close,
    quoteVolume24h: 220_000_000,
    changePercent24h: 7.0,
    fundingRate: 0.00005,
    klines15m: bull15,
    klines4h: bull4h,
    openInterestUsd: 80_000_000,
    oiChange1hPct: 3.6,
    oiChange4hPct: 6.5,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.2,
  };

  const inBull = scoreAi500Symbol({ ...longBase, btcRegime: 'bull_trend' });
  const inBear = scoreAi500Symbol({ ...longBase, btcRegime: 'bear_trend' });
  assert.equal(inBull.dimensions.oiFlow, 18);
  assert.ok(inBear.dimensions.oiFlow <= 12, `熊市逆势做多 OI 分必须封顶 ≤12，实际 ${inBear.dimensions.oiFlow}`);
  assert.ok(inBear.tags.includes('熊市逆势诱多警惕'), `应打 熊市逆势诱多警惕，实际 ${inBear.tags.join(',')}`);
  assert.ok(inBear.score < inBull.score, '熊市逆势做多总分应低于顺势牛市');

  // 对称检验：牛市逆势做空 + OI 激增
  const bear15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: -0.001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.41,
    lastVolMultiplier: 2.2,
    lastBodyRatio: 0.72,
    lastJumpPct: -0.004,
  });
  const bear4h = makeTrendKlines({
    count: 45,
    startPrice: 120,
    stepPct: -0.005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.42,
  });
  const shortInBull = scoreAi500Symbol({
    symbol: 'SHRTUSDT',
    price: bear15[79]!.close,
    quoteVolume24h: 220_000_000,
    changePercent24h: -7.0,
    fundingRate: -0.00005,
    klines15m: bear15,
    klines4h: bear4h,
    openInterestUsd: 80_000_000,
    oiChange1hPct: 3.5,
    oiChange4hPct: 6.2,
    btcReturn1hPct: 0.2,
    btcReturn4hPct: 0.5,
    btcRegime: 'bull_trend',
  });
  assert.equal(shortInBull.bias, 'short');
  assert.ok(shortInBull.dimensions.oiFlow <= 12);
  assert.ok(shortInBull.tags.includes('牛市逆势诱空警惕'));

  // 震荡态（range_chop）：提高 alphaPosition 权重、压缩追高权重
  const chaser15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.0012,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.56,
  });
  let cp = chaser15[63]!.close;
  for (let i = 64; i < 80; i += 1) {
    const k = chaser15[i]!;
    k.open = cp;
    k.close = cp * 1.008;
    k.high = k.close * 1.001;
    k.low = k.open * 0.999;
    k.quoteVolume = 2_600_000;
    k.takerBuyQuote = 2_600_000 * 0.57;
    cp = k.close;
  }
  const chaseNoRegime = scoreAi500Symbol({
    ...longBase,
    price: chaser15[79]!.close,
    klines15m: chaser15,
    btcReturn1hPct: 5.0,
    btcReturn4hPct: 16.0, // 低 RS Alpha + 追高位置差
  });
  const chaseInChop = scoreAi500Symbol({
    ...longBase,
    price: chaser15[79]!.close,
    klines15m: chaser15,
    btcReturn1hPct: 5.0,
    btcReturn4hPct: 16.0,
    btcRegime: 'range_chop',
  });
  assert.ok(
    chaseInChop.score < chaseNoRegime.score,
    `震荡态应对高 trend/低 alphaPosition 的追高标的降权 (${chaseInChop.score} < ${chaseNoRegime.score})`,
  );

  // 衍生品微结构加减分（±2.5）
  const derivAligned = scoreAi500Symbol({
    ...longBase,
    derivativesFlow: {
      liquidationImbalance1h: 0.65,
      topTraderLongShortRatio: 1.4,
      topTraderRatioChangePct: 3.2,
      takerBuySellRatio: 1.25,
    },
  });
  const derivDiverged = scoreAi500Symbol({
    ...longBase,
    derivativesFlow: {
      liquidationImbalance1h: -0.65,
      topTraderLongShortRatio: 0.72,
      topTraderRatioChangePct: -3.5,
      takerBuySellRatio: 0.78,
    },
  });
  assert.ok(derivAligned.tags.includes('衍生品流共振'));
  assert.ok(derivDiverged.tags.includes('衍生品流背离警惕'));
  assert.ok(
    derivAligned.score - derivDiverged.score >= 4 && derivAligned.score - derivDiverged.score <= 6,
    `衍生品顺向共振(${derivAligned.score})与逆向背离(${derivDiverged.score})应拉开约 5 分差距`,
  );
});

test('★ AI500 v3 横截面百分位 / Z-score 与多原型四轨选票器 selectMultiArchetypeCandidates', () => {
  const mkCand = (
    symbol: string,
    score: number,
    opts: Partial<Ai500Candidate> = {},
  ): Ai500Candidate => ({
    symbol,
    score,
    tier: score >= 75 ? 'strong' : score >= 65 ? 'watch' : 'skip',
    bias: 'long',
    archetype: 'none',
    archetypeScore: 0,
    wallBlocked: false,
    qualified: score >= 75,
    dimensions: { trend: 14, breakout: 12, oiFlow: 12, takerFlow: 10, funding: 9, alphaPosition: 13 },
    metrics: {
      price: 100,
      quoteVolume24h: 100_000_000,
      change1hPct: 1.2,
      change4hPct: 3.1,
      change24hPct: 5.5,
      rsAlpha4hPct: 2.0,
      volRatio15m: 1.4,
      bodyRatio15m: 0.6,
      atr15mPct: 1.1,
      distEma20Atr: 0.9,
      takerBuyRatio1h: 0.54,
      takerBuyRatio4h: 0.53,
      cvdTrend: 'rising',
      openInterestUsd: 50_000_000,
      oiChange1hPct: 1.5,
      oiChange4hPct: 3.0,
      fundingRatePct: 0.01,
    },
    tags: [],
    ...opts,
  });

  const pool: Ai500Candidate[] = [
    mkCand('WALLTRAPUSDT', 91, { wallBlocked: true, archetype: 'none', archetypeScore: 0 }),
    mkCand('BTCUSDT', 76, { archetype: 'ignition', archetypeScore: 80 }),
    mkCand('ETHUSDT', 72, { archetype: 'pullback', archetypeScore: 76 }),
    mkCand('SOLUSDT', 68, { archetype: 'none', archetypeScore: 0 }),
    mkCand('IGN1USDT', 86, { archetype: 'ignition', archetypeScore: 90 }),
    mkCand('IGN2USDT', 84, { archetype: 'ignition', archetypeScore: 82 }),
    mkCand('PB1USDT', 71, { archetype: 'pullback', archetypeScore: 85 }),
    mkCand('SQZ1USDT', 69, { archetype: 'squeeze', archetypeScore: 83 }),
    mkCand('COMP1USDT', 67, { archetype: 'compression', archetypeScore: 79 }),
    mkCand('WEAKUSDT', 52, { archetype: 'none', archetypeScore: 0 }),
  ];

  const rankResult = rankAi500Candidates(pool, { topN: 6 });
  assert.equal(rankResult.ranked[0]!.crossSectionPercentile, 100);
  assert.equal(rankResult.ranked[rankResult.ranked.length - 1]!.crossSectionPercentile, 0);
  assert.ok((rankResult.ranked[0]!.crossSectionZScore ?? 0) > 1.0);
  assert.ok((rankResult.ranked[rankResult.ranked.length - 1]!.crossSectionZScore ?? 0) < -1.0);

  // 多原型选票器：剔除贴墙废票 WALLTRAPUSDT + 保底 2 主流(BTC/ETH) + 三条可交易原型多样化 + 强关注/达标优先不被 compression 挤掉
  const selected = selectMultiArchetypeCandidates(rankResult.ranked, {
    topN: 6,
    coreMajorSet: new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
    guaranteedCoreMajors: 2,
  });
  const selectedSyms = selected.map((c) => c.symbol);
  assert.equal(selected.length, 6);
  assert.equal(new Set(selectedSyms).size, 6, '选票结果严禁重复');
  assert.ok(!selectedSyms.includes('WALLTRAPUSDT'), '非贴墙候选充足时应剔除贴墙废票');
  assert.ok(selectedSyms.includes('BTCUSDT') && selectedSyms.includes('ETHUSDT'), '应保底前 2 核心主流');
  assert.ok(selectedSyms.includes('IGN1USDT'), '应选出 ignition 最优非主流代表');
  assert.ok(selectedSyms.includes('PB1USDT'), '应选出 pullback 最优非主流代表');
  assert.ok(selectedSyms.includes('SQZ1USDT'), '应选出 squeeze 最优非主流代表');
  assert.ok(selectedSyms.includes('IGN2USDT'), '所有 strong/qualified 非贴墙标的应优先占位，不被低分 compression 挤出');
  assert.ok(!selectedSyms.includes('COMP1USDT'), '6 个席位已全由 strong/qualified 占满时，compression 观察席绝不压过 84 分 strong');

  // 当 strong/qualified 排完后仍有空槽时，compression(>=watchThreshold 65) 优先占观察席，而 <65 skip compression 不插队
  const rankedWithSpareSlot = rankAi500Candidates(
    [
      ...pool.filter((c) => c.symbol !== 'IGN2USDT'),
      mkCand('SKIPCOMPUSDT', 60, { archetype: 'compression', archetypeScore: 86, qualified: false }),
    ],
    { topN: 6 },
  ).ranked;
  const selectedWithComp = selectMultiArchetypeCandidates(rankedWithSpareSlot, {
    topN: 6,
    coreMajorSet: new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
    guaranteedCoreMajors: 2,
  });
  const compSyms = selectedWithComp.map((c) => c.symbol);
  assert.ok(compSyms.includes('COMP1USDT'), '有空槽时 score>=65 的 compression(67) 应优先补入观察席');
  assert.ok(!compSyms.includes('SKIPCOMPUSDT'), 'score<65 的 skip compression 不得压过高分观察席');

  // excludeSymbols：排除外部已锁定展开的非核心主流后，顺延补足至 topN
  const selectedExcluding = selectMultiArchetypeCandidates(rankResult.ranked, {
    topN: 6,
    coreMajorSet: new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
    guaranteedCoreMajors: 2,
    excludeSymbols: new Set(['IGN2USDT']),
  });
  assert.equal(selectedExcluding.length, 6);
  assert.ok(!selectedExcluding.some((c) => c.symbol === 'IGN2USDT'));
  assert.ok(selectedExcluding.some((c) => c.symbol === 'COMP1USDT'), '排除 IGN2USDT 后空出 1 槽应补入 COMP1USDT');

  // compression 降级为观察预警原型：rankAi500Candidates 中 score < strongThreshold 必须保持 qualified=false
  const rankedComp = rankResult.ranked.find((c) => c.symbol === 'COMP1USDT')!;
  assert.equal(rankedComp.qualified, false, 'rankAi500Candidates 不得把低分 compression 翻转为 qualified=true');
  // 保底主流必须在 Top 4 保护段内
  const top4Syms = selectedSyms.slice(0, 4);
  assert.ok(top4Syms.includes('BTCUSDT') && top4Syms.includes('ETHUSDT'));

  // 非贴墙候选不足时按 maxWallBlocked 优雅回补
  const scarce = selectMultiArchetypeCandidates(
    [
      mkCand('CLEAN1USDT', 78),
      mkCand('BLOCK1USDT', 88, { wallBlocked: true }),
      mkCand('BLOCK2USDT', 85, { wallBlocked: true }),
    ],
    { topN: 3, coreMajorSet: new Set(), guaranteedCoreMajors: 0, maxWallBlocked: 1 },
  );
  assert.deepEqual(
    scarce.map((c) => c.symbol),
    ['CLEAN1USDT', 'BLOCK1USDT'],
  );
});

test('★ AI500 v3 校准 #1：AI500_MIN_WALL_VOLUME_SHARE=0.05 过滤弱噪点墙并保持缺省向后兼容', () => {
  assert.equal(AI500_MIN_WALL_VOLUME_SHARE, 0.05);
  assert.equal(AI500_ARCHETYPE_QUALIFY_THRESHOLD, 74);

  const k15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.58,
    lastVolMultiplier: 2.3,
    lastBodyRatio: 0.76,
    lastJumpPct: 0.004,
  });
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 82,
    stepPct: 0.005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 28_000_000,
    takerBuyRatio: 0.58,
  });
  const baseInput = {
    symbol: 'WSHAREUSDT',
    price: k15[79]!.close,
    quoteVolume24h: 320_000_000,
    changePercent24h: 7.5,
    fundingRate: 0.00008,
    klines15m: k15,
    klines4h: k4h,
    openInterestUsd: 120_000_000,
    oiChange1hPct: 2.2,
    oiChange4hPct: 4.5,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.3,
  };

  const baseline = scoreAi500Symbol(baseInput);
  // 弱墙噪点（wallVolumeShare = 0.03 < 0.05）：应忽略贴墙扣分与 wallBlocked
  const weakWall = scoreAi500Symbol({
    ...baseInput,
    headroomToWallAtr: 0.4,
    headroomToWallPct: 0.35,
    wallVolumeShare: 0.03,
  });
  // 强墙临界（wallVolumeShare = 0.05 === 阈值）：正常触发贴墙阻断与扣分
  const strongWallEdge = scoreAi500Symbol({
    ...baseInput,
    headroomToWallAtr: 0.4,
    headroomToWallPct: 0.35,
    wallVolumeShare: 0.05,
  });
  // 未传 wallVolumeShare（undefined / null）：严格向后兼容原逻辑
  const legacyUndef = scoreAi500Symbol({ ...baseInput, headroomToWallAtr: 0.4 });
  const legacyNull = scoreAi500Symbol({ ...baseInput, headroomToWallAtr: 0.4, wallVolumeShare: null });

  assert.equal(weakWall.wallBlocked, false, 'wallVolumeShare < 5% 弱墙绝不可触发 wallBlocked');
  assert.equal(weakWall.headroomToWallAtr, null, '弱墙应视为无有效墙（headroomToWallAtr=null）');
  assert.equal(weakWall.score, baseline.score, '弱墙不应施加贴墙扣分');
  assert.ok(!weakWall.tags.some((t) => t.startsWith('贴墙无空间')));

  assert.equal(strongWallEdge.wallBlocked, true, 'wallVolumeShare >= 5% 应正常触发 wallBlocked');
  assert.equal(strongWallEdge.qualified, false);
  assert.ok(baseline.score - strongWallEdge.score >= 9);

  assert.equal(legacyUndef.wallBlocked, true);
  assert.equal(legacyNull.wallBlocked, true);
  assert.equal(legacyUndef.score, strongWallEdge.score);
  assert.equal(legacyNull.score, strongWallEdge.score);
});

test('★ AI500 v3 校准 #2/#3：compression 绝不单独 qualified、逆宏观下包括 squeeze 在内所有原型均不置 qualified（与开关 D 硬拦口径一致）', () => {
  const bull4h = makeTrendKlines({
    count: 45,
    startPrice: 80,
    stepPct: 0.006,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 30_000_000,
    takerBuyRatio: 0.58,
  });

  // 1) 逆宏观 ignition（bear_trend 做多）：archetypeScore 显著折减（-14），且无法单靠原型豁免 qualified
  const ign15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.0004,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.54,
    lastVolMultiplier: 2.1,
    lastBodyRatio: 0.7,
    lastJumpPct: 0.006,
  });
  for (let i = 0; i < ign15.length - 1; i += 1) {
    const k = ign15[i]!;
    k.high = Math.max(k.high, k.close * 1.0045);
    k.low = Math.min(k.low, k.close * 0.9955);
  }
  const ignBase = {
    symbol: 'CTRMACROUSDT',
    price: ign15[79]!.close,
    quoteVolume24h: 260_000_000,
    changePercent24h: 5.0,
    fundingRate: 0.00018,
    klines15m: ign15,
    klines4h: bull4h,
    openInterestUsd: 90_000_000,
    oiChange1hPct: 2.6,
    oiChange4hPct: 5.2,
    btcReturn1hPct: 0.8,
    btcReturn4hPct: 4.5, // 让 RS 偏弱，确保 bear_trend 下线性分 < 75，专测原型豁免隔离
    headroomToWallAtr: 2.6,
  };
  const ignWithBull = scoreAi500Symbol({ ...ignBase, btcRegime: 'bull_trend' });
  const ignCounterBear = scoreAi500Symbol({ ...ignBase, btcRegime: 'bear_trend' });

  assert.equal(ignWithBull.archetype, 'ignition');
  assert.equal(ignWithBull.qualified, true);
  assert.equal(ignCounterBear.archetype, 'ignition');
  assert.equal(ignCounterBear.counterMacro, true);
  assert.ok(
    ignWithBull.archetypeScore - ignCounterBear.archetypeScore >= 12,
    `熊市逆势做多 ignition 原型分应折减 ≥12（顺=${ignWithBull.archetypeScore} vs 逆=${ignCounterBear.archetypeScore}）`,
  );
  assert.ok(ignCounterBear.score < 75, `预期逆宏观测试样本总分 <75，实际 ${ignCounterBear.score}`);
  assert.equal(ignCounterBear.qualified, false, '逆宏观 ignition 绝不可单靠原型豁免 qualified');
  // 经过 rankAi500Candidates 也不得被误翻转回 qualified=true
  const rankedCounter = rankAi500Candidates([ignCounterBear]);
  assert.equal(rankedCounter.ranked[0]!.qualified, false);

  // 2) 对称验证：牛市逆势做空 pullback 折减且不得借原型豁免 qualified
  const bear4h = makeTrendKlines({
    count: 45,
    startPrice: 120,
    stepPct: -0.006,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 28_000_000,
    takerBuyRatio: 0.42,
  });
  const pbShort15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: -0.0018,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_200_000,
    takerBuyRatio: 0.45,
  });
  let sp = pbShort15[76]!.close;
  for (let i = 77; i < 80; i += 1) {
    const k = pbShort15[i]!;
    k.open = sp;
    k.close = sp * 1.003;
    k.high = k.close * 1.001;
    k.low = sp * 0.999;
    k.quoteVolume = 1_200_000;
    k.takerBuyQuote = 1_200_000 * 0.5;
    sp = k.close;
  }
  const pbShortBase = {
    symbol: 'SHRTPBUSDT',
    price: pbShort15[79]!.close,
    quoteVolume24h: 220_000_000,
    changePercent24h: -5.5,
    fundingRate: -0.00005,
    klines15m: pbShort15,
    klines4h: bear4h,
    openInterestUsd: 80_000_000,
    oiChange1hPct: 1.0,
    oiChange4hPct: 2.5,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 0.0,
    headroomToWallAtr: 2.6,
  };
  const pbShortInBear = scoreAi500Symbol({ ...pbShortBase, btcRegime: 'bear_trend' });
  const pbShortInBull = scoreAi500Symbol({ ...pbShortBase, btcRegime: 'bull_trend' });
  assert.equal(pbShortInBear.archetype, 'pullback');
  assert.equal(pbShortInBear.qualified, true);
  assert.equal(pbShortInBull.archetype, 'pullback');
  assert.equal(pbShortInBull.counterMacro, true);
  assert.ok(pbShortInBear.archetypeScore - pbShortInBull.archetypeScore >= 12);
  assert.equal(pbShortInBull.qualified, false, '牛市逆势做空 pullback 绝不可借原型豁免 qualified');

  // 3) 极端方向校验 squeeze 在 bear_trend 逆宏观下也必须保持 qualified=false（与开关 D 硬拦一致），仅保留原型/标签供观察；
  //    同一结构在 range_chop / bull_trend 非逆宏观下仍正常置 qualified=true
  const sq15 = makeTrendKlines({
    count: 80,
    startPrice: 10,
    stepPct: 0.0002,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_800_000,
    takerBuyRatio: 0.51,
  });
  const sqLast = sq15[79]!;
  sqLast.open = sq15[78]!.close;
  sqLast.low = sqLast.open * 0.972;
  sqLast.close = sqLast.open * 1.003;
  sqLast.high = sqLast.close * 1.003;
  sqLast.quoteVolume = 2_400_000;
  sqLast.takerBuyQuote = 2_400_000 * 0.56;
  const sqBaseInput = {
    symbol: 'BEARSQZUSDT',
    price: sqLast.close,
    quoteVolume24h: 190_000_000,
    changePercent24h: -2.0,
    fundingRate: -0.00045,
    klines15m: sq15,
    klines4h: bull4h,
    openInterestUsd: 70_000_000,
    oiChange1hPct: -2.6,
    oiChange4hPct: -4.2,
    btcReturn1hPct: 0.0,
    btcReturn4hPct: 0.1,
    headroomToWallAtr: 2.6,
    derivativesFlow: { liquidationImbalance1h: 0.62 },
  };
  const sqInBear = scoreAi500Symbol({ ...sqBaseInput, btcRegime: 'bear_trend' });
  const sqInChop = scoreAi500Symbol({ ...sqBaseInput, btcRegime: 'range_chop' });
  assert.equal(sqInBear.archetype, 'squeeze');
  assert.equal(sqInBear.counterMacro, true);
  assert.ok(sqInBear.archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD);
  assert.ok(sqInBear.tags.includes('原型:挤压回收'), '逆宏观 squeeze 应保留原型标签供观察展示');
  assert.equal(sqInBear.qualified, false, '逆宏观下包括 squeeze 在内所有原型均不得置 qualified=true');
  assert.equal(rankAi500Candidates([sqInBear]).ranked[0]!.qualified, false, 'rankAi500Candidates 也不得将逆宏观 squeeze 翻转为 qualified=true');
  assert.equal(sqInChop.archetype, 'squeeze');
  assert.equal(sqInChop.counterMacro, undefined);
  assert.equal(sqInChop.qualified, true, '非逆宏观（range_chop）下极端 squeeze 仍正常 qualified=true');
});

test('★ AI500 v3 校准 #4/#5：放开原型分下限过滤平庸 range_chop pullback，且严格按方向校验 squeeze 强平偏斜符号', () => {
  const bull4h = makeTrendKlines({
    count: 45,
    startPrice: 80,
    stepPct: 0.004,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.53,
  });

  // 1) 平庸 range_chop 噪音 pullback：未真正缩量(volRatio~1.1) + 主动卖盘背离(46%) + OI 撤离(-3.2%)
  const weakPb15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.0008,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.52,
  });
  let wp = weakPb15[75]!.close;
  for (let i = 76; i < 80; i += 1) {
    const k = weakPb15[i]!;
    k.open = wp;
    k.close = wp * 0.998;
    k.high = wp * 1.001;
    k.low = k.close * 0.999;
    k.quoteVolume = 2_150_000; // 未缩量
    k.takerBuyQuote = 2_150_000 * 0.45; // 主动卖盘背离
    wp = k.close;
  }
  const weakPbRes = scoreAi500Symbol({
    symbol: 'WEAKPBUSDT',
    price: weakPb15[79]!.close,
    quoteVolume24h: 150_000_000,
    changePercent24h: 1.5,
    fundingRate: 0.0001,
    klines15m: weakPb15,
    klines4h: bull4h,
    openInterestUsd: 60_000_000,
    oiChange1hPct: -1.6,
    oiChange4hPct: -3.2,
    btcReturn1hPct: 0.5,
    btcReturn4hPct: 1.5,
    btcRegime: 'range_chop',
  });
  assert.equal(weakPbRes.bias, 'long');
  if (weakPbRes.archetype === 'pullback') {
    assert.ok(
      weakPbRes.archetypeScore < 70,
      `放开下限后，range_chop 缩量不足+流背离的平庸 pullback 原型分应落在 <70，实际 ${weakPbRes.archetypeScore}`,
    );
  }
  assert.equal(weakPbRes.qualified, false, '平庸 range_chop pullback 不得触发 qualified');

  // 2) 强平偏斜符号防反向误触发：liqImb1h = +0.68（空头爆仓利多）绝不可触发做空 squeeze！
  const bear4h = makeTrendKlines({
    count: 45,
    startPrice: 120,
    stepPct: -0.005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.44,
  });
  const bear15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: -0.001,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_800_000,
    takerBuyRatio: 0.45,
  });
  const wrongSignShort = scoreAi500Symbol({
    symbol: 'WRONGSIGNUSDT',
    price: bear15[79]!.close,
    quoteVolume24h: 200_000_000,
    changePercent24h: -3.5,
    fundingRate: 0.00005, // 非极端费率
    klines15m: bear15,
    klines4h: bear4h,
    openInterestUsd: 80_000_000,
    oiChange1hPct: -2.8,
    oiChange4hPct: -4.5,
    headroomToWallAtr: 2.5,
    derivativesFlow: { liquidationImbalance1h: 0.68 }, // 空头爆仓利多，与 bias='short' 反向！
  });
  assert.equal(wrongSignShort.bias, 'short');
  assert.notEqual(
    wrongSignShort.archetype,
    'squeeze',
    'liqImb1h=+0.68（空头爆仓利多）绝不可反向触发做空 squeeze',
  );

  // 对称正确方向：bias='short' + liqImb1h = -0.68（多头爆仓利空）+ 长上影扫损回收 -> 正常触发做空 squeeze
  const shortSq15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: -0.0005,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_800_000,
    takerBuyRatio: 0.47,
  });
  const sLast = shortSq15[79]!;
  sLast.open = shortSq15[78]!.close;
  sLast.high = sLast.open * 1.028; // 向上扫损长上影
  sLast.close = sLast.open * 0.997; // 强力收回开盘下方
  sLast.low = sLast.close * 0.997;
  sLast.quoteVolume = 2_400_000;
  sLast.takerBuyQuote = 2_400_000 * 0.42;
  const rightSignShort = scoreAi500Symbol({
    symbol: 'RIGHTSIGNUSDT',
    price: sLast.close,
    quoteVolume24h: 200_000_000,
    changePercent24h: -1.8,
    fundingRate: 0.00008,
    klines15m: shortSq15,
    klines4h: bear4h,
    openInterestUsd: 80_000_000,
    oiChange1hPct: -2.8,
    oiChange4hPct: -4.5,
    headroomToWallAtr: 2.5,
    derivativesFlow: { liquidationImbalance1h: -0.68 }, // 多头爆仓利空，与 bias='short' 顺向！
  });
  assert.equal(rightSignShort.bias, 'short');
  assert.equal(rightSignShort.archetype, 'squeeze', '顺向多头爆仓(-0.68)+长上影回收应触发做空 squeeze');
  assert.ok(rightSignShort.archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD);
  assert.equal(rightSignShort.qualified, true);

  // 方向推断防反向：平盘长上影 + liqImb1h=+0.68（空头爆仓利多）绝不可通过 shortSqueezeSweep 误推 bias='short'
  const flat15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.5,
  });
  const flat4h = makeTrendKlines({
    count: 45,
    startPrice: 100,
    stepPct: 0,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 15_000_000,
    takerBuyRatio: 0.5,
  });
  const fLast = flat15[79]!;
  fLast.open = 99.95;
  fLast.high = 102.5;
  fLast.close = 100.0;
  fLast.low = 99.92;
  const flatWrongLiq = scoreAi500Symbol({
    symbol: 'FLATSWEEPUSDT',
    price: fLast.close,
    quoteVolume24h: 150_000_000,
    changePercent24h: 0,
    fundingRate: 0.00005,
    klines15m: flat15,
    klines4h: flat4h,
    derivativesFlow: { liquidationImbalance1h: 0.68 },
  });
  assert.equal(
    flatWrongLiq.bias,
    'neutral',
    '平盘长上影叠加正向空头爆仓(+0.68)绝不可误判为 shortSqueezeSweep',
  );
  // 对照：同一根平盘长上影叠加负向多头爆仓(-0.68)应准确触发 shortSqueezeSweep -> bias='short'
  const flatRightLiq = scoreAi500Symbol({
    symbol: 'FLATSWEEPOKUSDT',
    price: fLast.close,
    quoteVolume24h: 150_000_000,
    changePercent24h: 0,
    fundingRate: 0.00005,
    klines15m: flat15,
    klines4h: flat4h,
    derivativesFlow: { liquidationImbalance1h: -0.68 },
  });
  assert.equal(
    flatRightLiq.bias,
    'short',
    '平盘长上影叠加负向多头爆仓(-0.68)应正确触发 shortSqueezeSweep -> bias=short',
  );
});

test('★ 实盘热修回归：42 分低分 squeeze 不得置 qualified，51 分带主动买卖背离不得凭原型插队进 Top 6', () => {
  const mk = (symbol: string, score: number, extra: Partial<Ai500Candidate> = {}): Ai500Candidate => ({
    symbol,
    score,
    tier: score >= 75 ? 'strong' : score >= 65 ? 'watch' : 'skip',
    bias: 'short',
    archetype: 'none',
    archetypeScore: 0,
    wallBlocked: false,
    qualified: false,
    dimensions: { trend: 10, breakout: 8, oiFlow: 8, takerFlow: 6, funding: 8, alphaPosition: 10 },
    metrics: {
      price: 1,
      quoteVolume24h: 80_000_000,
      change1hPct: -1,
      change4hPct: -2,
      change24hPct: -4,
      rsAlpha4hPct: -1,
      volRatio15m: 1.1,
      bodyRatio15m: 0.4,
      atr15mPct: 1.5,
      distEma20Atr: 1.0,
      takerBuyRatio1h: 0.45,
      takerBuyRatio4h: 0.48,
      cvdTrend: 'falling',
      openInterestUsd: 30_000_000,
      oiChange1hPct: 0.5,
      oiChange4hPct: 1.0,
      fundingRatePct: 0.01,
    },
    tags: [],
    ...extra,
  });

  const pool: Ai500Candidate[] = [
    mk('BTCUSDT', 68, { bias: 'long' }),
    mk('ETHUSDT', 66, { bias: 'long' }),
    mk('CLEAN1USDT', 76, { bias: 'long' }),
    mk('CLEAN2USDT', 70, { bias: 'long' }),
    mk('CLEAN3USDT', 67, { bias: 'long' }),
    mk('CLEAN4USDT', 66, { bias: 'long' }),
    mk('FIGHTUSDT', 42, { archetype: 'squeeze', archetypeScore: 79, tags: ['原型:挤压回收'] }),
    mk('XMRUSDT', 51, {
      archetype: 'ignition',
      archetypeScore: 73,
      tags: ['主动买卖背离', '原型:早期起爆'],
    }),
    mk('PEPEOIUSDT', 67, {
      archetype: 'ignition',
      archetypeScore: 80,
      tags: ['OI背离(空心波动)', '原型:早期起爆'],
    }),
  ];

  const ranked = rankAi500Candidates(pool, { topN: 6 }).ranked;
  assert.equal(ranked.find((c) => c.symbol === 'FIGHTUSDT')!.qualified, false, '42 分 squeeze 绝不得置 qualified');
  assert.equal(ranked.find((c) => c.symbol === 'XMRUSDT')!.qualified, false, '51 分主动买卖背离不得置 qualified');
  assert.equal(ranked.find((c) => c.symbol === 'PEPEOIUSDT')!.qualified, false, '带 OI背离的 ignition 不得置 qualified');

  const picked = selectMultiArchetypeCandidates(ranked, { topN: 6 }).map((c) => c.symbol);
  assert.ok(!picked.includes('FIGHTUSDT'), '42 分低分 squeeze 不得插队进 Top 6');
  assert.ok(!picked.includes('XMRUSDT'), '51 分低分主动买卖背离不得插队进 Top 6');
  assert.ok(picked.includes('CLEAN1USDT') && picked.includes('CLEAN2USDT'));
});

test('★ M7 回归：窄幅压缩盘口起爆时达标 ignition 严禁被高分 compression 劫持，且高分(≥75) compression 恒 qualified=false 绝不挤占可交易席位', () => {
  const bull4h = makeTrendKlines({
    count: 45,
    startPrice: 16,
    stepPct: 0.0055,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 28_000_000,
    takerBuyRatio: 0.61,
  });

  // 1) 压缩箱体起爆瞬间：前段高波(±1.5%)，近 15 根窄幅收敛(±0.3%)，最后一根放量实体贴上沿起爆 ->
  //    同时命中高分 compression(~89) 与达标 ignition(>=74)，必须判为 ignition + qualified=true！
  const breakout15 = makeTrendKlines({
    count: 80,
    startPrice: 20,
    stepPct: 0.0002,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 1_500_000,
    takerBuyRatio: 0.54,
  });
  for (let i = 30; i < 64; i += 1) {
    const k = breakout15[i]!;
    k.high = k.close * 1.015;
    k.low = k.close * 0.985;
  }
  const boxAnchor = breakout15[63]!.close;
  for (let i = 64; i < 79; i += 1) {
    const k = breakout15[i]!;
    k.open = boxAnchor * (1 + (i % 2 === 0 ? -0.0008 : 0.0008));
    k.close = boxAnchor * (1 + (i % 2 === 0 ? 0.0008 : -0.0008));
    k.high = boxAnchor * 1.0028;
    k.low = boxAnchor * 0.9972;
    k.quoteVolume = 1_100_000;
    k.takerBuyQuote = 1_100_000 * 0.56;
  }
  const boLast = breakout15[79]!;
  boLast.open = boxAnchor * 1.0005;
  boLast.close = boxAnchor * 1.0075;
  boLast.high = boxAnchor * 1.008;
  boLast.low = boxAnchor * 1.0;
  boLast.quoteVolume = 3_400_000;
  boLast.takerBuyQuote = 3_400_000 * 0.64;

  const boRes = scoreAi500Symbol({
    symbol: 'BOXIGNUSDT',
    price: boLast.close,
    quoteVolume24h: 260_000_000,
    changePercent24h: 6.2,
    fundingRate: -0.00018,
    klines15m: breakout15,
    klines4h: bull4h,
    openInterestUsd: 110_000_000,
    oiChange1hPct: 2.9,
    oiChange4hPct: 5.8,
    btcReturn1hPct: 0.1,
    btcReturn4hPct: 0.3,
    btcRegime: 'bull_trend',
    headroomToWallAtr: 3.1,
  });
  assert.equal(boRes.bias, 'long');
  assert.equal(
    boRes.archetype,
    'ignition',
    `压缩箱体放量起爆时达标 ignition 绝不可被 compression 劫持，实际 archetype=${boRes.archetype}(${boRes.archetypeScore})`,
  );
  assert.ok(boRes.archetypeScore >= AI500_ARCHETYPE_QUALIFY_THRESHOLD);
  assert.equal(boRes.qualified, true, '压缩盘口真实起爆应正常 qualified=true');

  // 2) 纯压缩未起爆但综合分 ≥ strongThreshold（tier=strong）：scoreAi500Symbol 与 rankAi500Candidates 必须恒保持 qualified=false
  const pureComp15 = breakout15.map((k) => ({ ...k }));
  const pcLast = pureComp15[79]!;
  pcLast.open = boxAnchor * 1.001;
  pcLast.close = boxAnchor * 1.0026;
  pcLast.high = boxAnchor * 1.0028;
  pcLast.low = boxAnchor * 0.999;
  pcLast.quoteVolume = 1_350_000;
  pcLast.takerBuyQuote = 1_350_000 * 0.54;
  const mild4h = makeTrendKlines({
    count: 45,
    startPrice: 19.5,
    stepPct: 0.0005,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 15_000_000,
    takerBuyRatio: 0.52,
  });

  const highScoreComp = scoreAi500Symbol(
    {
      symbol: 'HIGHCOMPUSDT',
      price: pcLast.close,
      quoteVolume24h: 320_000_000,
      changePercent24h: 2.5,
      fundingRate: -0.00018,
      klines15m: pureComp15,
      klines4h: mild4h,
      openInterestUsd: 140_000_000,
      oiChange1hPct: 2.5,
      oiChange4hPct: 5.5,
      btcReturn1hPct: -0.5,
      btcReturn4hPct: -1.0,
      btcRegime: 'bull_trend',
      headroomToWallAtr: 3.2,
    },
    { strongThreshold: 60, watchThreshold: 50 },
  );
  assert.equal(highScoreComp.archetype, 'compression');
  assert.equal(highScoreComp.tier, 'strong', `测试样本应达 strong 档以验证高分拦截，实际 ${highScoreComp.score}`);
  assert.equal(highScoreComp.qualified, false, '即使 score>=strongThreshold，纯 compression 也绝不可置 qualified=true');

  const rankedHighComp = rankAi500Candidates([highScoreComp], { strongThreshold: 60, watchThreshold: 50 });
  assert.equal(
    rankedHighComp.ranked[0]!.qualified,
    false,
    'rankAi500Candidates 不得把 strong 档 compression 翻转为 qualified=true',
  );

  // 3) selectMultiArchetypeCandidates：82 分 strong compression 绝不可在第 3 步挤占 77 分可交易 strong/none 席位
  const mk = (symbol: string, score: number, extra: Partial<Ai500Candidate> = {}): Ai500Candidate => ({
    symbol,
    score,
    tier: score >= 75 ? 'strong' : score >= 65 ? 'watch' : 'skip',
    bias: 'long',
    archetype: 'none',
    archetypeScore: 0,
    wallBlocked: false,
    qualified: score >= 75,
    dimensions: { trend: 15, breakout: 14, oiFlow: 14, takerFlow: 11, funding: 10, alphaPosition: 14 },
    metrics: {
      price: 10,
      quoteVolume24h: 120_000_000,
      change1hPct: 1.5,
      change4hPct: 4.0,
      change24hPct: 7.0,
      rsAlpha4hPct: 2.0,
      volRatio15m: 1.6,
      bodyRatio15m: 0.7,
      atr15mPct: 1.4,
      distEma20Atr: 1.1,
      takerBuyRatio1h: 0.58,
      takerBuyRatio4h: 0.56,
      cvdTrend: 'rising',
      openInterestUsd: 50_000_000,
      oiChange1hPct: 2.0,
      oiChange4hPct: 4.0,
      fundingRatePct: 0.005,
    },
    tags: [],
    ...extra,
  });
  const rankedSel = rankAi500Candidates(
    [
      mk('BTCUSDT', 76),
      mk('ETHUSDT', 75),
      mk('IGN1USDT', 84, { archetype: 'ignition', archetypeScore: 86 }),
      mk('STRONGCOMPUSDT', 82, { archetype: 'compression', archetypeScore: 88, qualified: true }),
      mk('TREND1USDT', 78, { archetype: 'none' }),
      mk('TREND2USDT', 77, { archetype: 'none' }),
      mk('TREND3USDT', 76, { archetype: 'none' }),
    ],
    { topN: 6 },
  ).ranked;
  assert.equal(
    rankedSel.find((c) => c.symbol === 'STRONGCOMPUSDT')!.qualified,
    false,
    'rankAi500Candidates 必须把 STRONGCOMPUSDT 归一为 qualified=false',
  );
  const pickedSel = selectMultiArchetypeCandidates(rankedSel, { topN: 6 }).map((c) => c.symbol);
  assert.ok(!pickedSel.includes('STRONGCOMPUSDT'), '6 个席位全由可交易 strong 占满时，82 分 compression 绝不挤占可交易席位');
  assert.ok(
    pickedSel.includes('TREND1USDT') && pickedSel.includes('TREND2USDT') && pickedSel.includes('TREND3USDT'),
    '所有可交易 strong 标的均应优先入选',
  );
});

test('★★★ #153 P2 #9：未四舍五入的 headroomToWallAtr < 0.8 精准判贴墙（[0.75, 0.8) 绝不进位逃逸）与 NaN 护栏', () => {
  const k15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.002,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.65,
    lastVolMultiplier: 2.2,
  });
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 90,
    stepPct: 0.004,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 15_000_000,
    takerBuyRatio: 0.62,
  });
  const price = k15[k15.length - 1]!.close;

  // headroomToWallAtr = 0.76 经 round1 显示为 0.8，但真实值 < 0.8 必须被判为 wallBlocked: true
  const edgeWallCand = scoreAi500Symbol({
    symbol: 'WALL76USDT',
    price,
    quoteVolume24h: 120_000_000,
    changePercent24h: 8,
    fundingRate: 0.0001,
    klines15m: k15,
    klines4h: k4h,
    openInterestUsd: 40_000_000,
    oiChange1hPct: 3,
    oiChange4hPct: 6,
    headroomToWallAtr: 0.76,
    wallVolumeShare: 0.12,
  });
  assert.equal(edgeWallCand.wallBlocked, true, '0.76×ATR 严禁因 round1 成 0.8 而逃逸 wallBlocked 硬拦截');
  assert.ok(edgeWallCand.tags.some((t) => t.includes('贴墙无空间')));

  // filterRadarUniverse 拦截 NaN changePercent24h，且 scoreAi500Symbol 隔离 K 线 NaN quoteVolume
  const filtered = filterRadarUniverse([
    { symbol: 'NANUSDT', price: 10, quoteVolume24h: 80_000_000, changePercent24h: Number.NaN, high24h: 11, low24h: 9, fundingRate: 0, openInterestUsd: 20_000_000 },
    { symbol: 'GOODUSDT', price: 10, quoteVolume24h: 80_000_000, changePercent24h: 3.5, high24h: 11, low24h: 9, fundingRate: 0, openInterestUsd: 20_000_000 },
  ]);
  assert.deepEqual(filtered.map((r) => r.symbol), ['GOODUSDT']);

  const corruptedK15 = k15.map((k, idx) => (idx === 60 ? { ...k, quoteVolume: Number.NaN } : k));
  const safeCand = scoreAi500Symbol({
    symbol: 'SAFEUSDT',
    price,
    quoteVolume24h: 120_000_000,
    changePercent24h: 8,
    fundingRate: 0.0001,
    klines15m: corruptedK15,
    klines4h: k4h,
  });
  assert.ok(Number.isFinite(safeCand.score) && Number.isFinite(safeCand.metrics.volRatio15m));
});

test('★★★ P0/P1：停盘/零振幅冻结盘直接归零拦截、selectMultiArchetypeCandidates 精确控制 blockedCoreAdded、NaN K线全链路隔离', () => {
  const k15 = makeTrendKlines({
    count: 80,
    startPrice: 100,
    stepPct: 0.002,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 2_000_000,
    takerBuyRatio: 0.62,
    lastVolMultiplier: 2.0,
  });
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 90,
    stepPct: 0.004,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 15_000_000,
    takerBuyRatio: 0.6,
  });

  // 1) 最近 3 根 15m 全部零振幅（high === low）或全部零成交量 → 立即返回 score=0, bias='neutral', qualified=false
  const frozenRangeK15 = k15.map((k, idx) =>
    idx >= 77 ? { ...k, open: 120, high: 120, low: 120, close: 120 } : k,
  );
  const frozenRangeRes = scoreAi500Symbol({
    symbol: 'HALTED1USDT',
    price: 120,
    quoteVolume24h: 100_000_000,
    changePercent24h: 5,
    fundingRate: 0.0001,
    klines15m: frozenRangeK15,
    klines4h: k4h,
  });
  assert.equal(frozenRangeRes.score, 0);
  assert.equal(frozenRangeRes.bias, 'neutral');
  assert.equal(frozenRangeRes.qualified, false);
  assert.equal(frozenRangeRes.metrics.atr15mPct, 0);
  assert.equal(frozenRangeRes.metrics.volRatio15m, 0);

  const frozenVolK15 = k15.map((k, idx) =>
    idx >= 77 ? { ...k, volume: 0, quoteVolume: 0, takerBuyBase: 0, takerBuyQuote: 0 } : k,
  );
  const frozenVolRes = scoreAi500Symbol({
    symbol: 'HALTED2USDT',
    price: frozenVolK15[79]!.close,
    quoteVolume24h: 100_000_000,
    changePercent24h: 5,
    fundingRate: 0.0001,
    klines15m: frozenVolK15,
    klines4h: k4h,
  });
  assert.equal(frozenVolRes.score, 0);
  assert.equal(frozenVolRes.bias, 'neutral');
  assert.equal(frozenVolRes.qualified, false);

  // 2) selectMultiArchetypeCandidates：blockedPool 中有 4 个低分贴墙主流币 + 1 个高分贴墙山寨，
  //    guaranteedCoreMajors=2 且 cleanPool 已有 1 个主流币时，仅允许再补 1 个贴墙主流币，剩余配额给高分贴墙山寨！
  const mkCand = (
    symbol: string,
    score: number,
    wallBlocked: boolean,
  ): Ai500Candidate => ({
    symbol,
    score,
    tier: score >= 75 ? 'strong' : score >= 65 ? 'watch' : 'skip',
    bias: 'long',
    archetype: 'none',
    archetypeScore: 0,
    headroomToWallAtr: wallBlocked ? 0.4 : 3.0,
    wallBlocked,
    qualified: !wallBlocked && score >= 75,
    dimensions: { trend: 12, breakout: 12, oiFlow: 12, takerFlow: 10, funding: 8, alphaPosition: 12 },
    metrics: {
      price: 100,
      quoteVolume24h: 100_000_000,
      change1hPct: 1,
      change4hPct: 2,
      change24hPct: 4,
      rsAlpha4hPct: 1,
      volRatio15m: 1.5,
      bodyRatio15m: 0.6,
      atr15mPct: 1.0,
      distEma20Atr: 0.8,
      takerBuyRatio1h: 0.55,
      takerBuyRatio4h: 0.54,
      cvdTrend: 'rising',
      openInterestUsd: 50_000_000,
      oiChange1hPct: 2,
      oiChange4hPct: 4,
      fundingRatePct: 0.01,
    },
    tags: [],
  });
  const selected = selectMultiArchetypeCandidates(
    [
      mkCand('BTCUSDT', 76, false), // cleanPool 核心主流 1 个
      mkCand('ALTBLOCKEDUSDT', 82, true), // 高分贴墙山寨
      mkCand('ETHUSDT', 60, true), // 贴墙核心主流 #1（应补进凑满 guaranteedCoreMajors=2）
      mkCand('SOLUSDT', 58, true), // 贴墙核心主流 #2（已达 2，不得挤掉 ALTBLOCKEDUSDT）
      mkCand('BNBUSDT', 56, true), // 贴墙核心主流 #3
    ],
    {
      topN: 3,
      guaranteedCoreMajors: 2,
      maxWallBlocked: 2,
    },
  );
  const pickedSyms = selected.map((c) => c.symbol);
  assert.deepEqual(
    pickedSyms,
    ['BTCUSDT', 'ETHUSDT', 'ALTBLOCKEDUSDT'],
    `贴墙主流只应补 1 个缺口(ETHUSDT)，剩余 1 个贴墙配额须留给更高分的 ALTBLOCKEDUSDT，实际 ${pickedSyms.join(',')}`,
  );

  // 3) K 线中间/尾段混入 NaN high/low/close/quoteVolume 不得污染最终分数或指标为 NaN
  const nanInjected15 = k15.map((k, idx) => {
    if (idx === 65) return { ...k, high: Number.NaN, low: Number.NaN };
    if (idx === 70) return { ...k, close: Number.NaN };
    if (idx === 78) return { ...k, quoteVolume: Number.NaN };
    return k;
  });
  const nanRes = scoreAi500Symbol({
    symbol: 'NANSAFEUSDT',
    price: k15[79]!.close,
    quoteVolume24h: 120_000_000,
    changePercent24h: 6,
    fundingRate: 0.0001,
    klines15m: nanInjected15,
    klines4h: k4h,
  });
  assert.ok(Number.isFinite(nanRes.score));
  assert.ok(Number.isFinite(nanRes.metrics.atr15mPct));
  assert.ok(Number.isFinite(nanRes.metrics.volRatio15m));
  assert.ok(Number.isFinite(nanRes.dimensions.breakout));
  assert.ok(Number.isFinite(nanRes.dimensions.trend));
});

test('★ V3 解锁健康高弹性真龙（55%–95%）+ OI/强平队列前置提名，同时维持插针派发重罚', () => {
  // 1) selectPrescreenSymbols：oiSurgeSymbols 与 liqSurgeSymbols 与 pulseSymbols 并列排在队列最前，55%-95% 放行、>95% 拦截
  const rows: RadarUniverseRow[] = [
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `MAJ${i}USDT`,
      price: 100,
      quoteVolume24h: (30 - i) * 100_000_000,
      changePercent24h: 1.0 + i * 0.3,
      high24h: 104,
      low24h: 96,
      fundingRate: 0.0001,
    })),
    {
      symbol: 'OISURGEUSDT',
      price: 12,
      quoteVolume24h: 35_000_000,
      changePercent24h: 2.0,
      high24h: 12.5,
      low24h: 11.6,
      fundingRate: 0.0001,
    },
    {
      symbol: 'LIQSURGEUSDT',
      price: 8,
      quoteVolume24h: 32_000_000,
      changePercent24h: 68.0,
      high24h: 8.2,
      low24h: 4.8,
      fundingRate: -0.0004,
    },
    {
      symbol: 'EXTREME99USDT',
      price: 2.0,
      quoteVolume24h: 80_000_000,
      changePercent24h: 99.0,
      high24h: 2.4,
      low24h: 1.0,
      fundingRate: -0.002,
    },
  ];
  const picked = selectPrescreenSymbols(rows, {
    limit: 6,
    alwaysInclude: new Set(['MAJ0USDT']),
    pulseSymbols: [],
    oiSurgeSymbols: ['OISURGEUSDT', 'EXTREME99USDT'],
    liqSurgeSymbols: ['LIQSURGEUSDT'],
  });
  assert.ok(picked.includes('OISURGEUSDT'), `oiSurgeSymbols 必须排入前 6，实际 ${picked.join(',')}`);
  assert.ok(picked.includes('LIQSURGEUSDT'), `68% 健康真龙经 liqSurgeSymbols 必须排入前 6，实际 ${picked.join(',')}`);
  assert.ok(!picked.includes('EXTREME99USDT'), `>95% 极端妖币仍须被拦截`);

  // 2) byGainers / byLosers 同步放宽至 ±95%
  const gainersRows: RadarUniverseRow[] = [
    ...Array.from({ length: 12 }, (_, i) => ({
      symbol: `FLAT${i}USDT`,
      price: 10,
      quoteVolume24h: (20 - i) * 50_000_000,
      changePercent24h: 0.5,
      high24h: 10.2,
      low24h: 9.8,
      fundingRate: 0,
    })),
    { symbol: 'LEADER72USDT', price: 1.72, quoteVolume24h: 60_000_000, changePercent24h: 72, high24h: 1.75, low24h: 1.0, fundingRate: 0.0001 },
    { symbol: 'CRASH72USDT', price: 0.28, quoteVolume24h: 60_000_000, changePercent24h: -72, high24h: 1.0, low24h: 0.28, fundingRate: -0.0001 },
  ];
  // 0.28 -> high 1.0 / low 0.28 amp = 257% > 120% so pick a realistic short crash with amp <= 120%
  gainersRows[gainersRows.length - 1] = {
    symbol: 'CRASH60USDT',
    price: 0.4,
    quoteVolume24h: 60_000_000,
    changePercent24h: -58,
    high24h: 0.85,
    low24h: 0.4,
    fundingRate: -0.0001,
  };
  const glPicked = selectPrescreenSymbols(gainersRows, { limit: 10 });
  assert.ok(glPicked.includes('LEADER72USDT'), `72% 龙头应进入涨幅队列，实际 ${glPicked.join(',')}`);
  assert.ok(glPicked.includes('CRASH60USDT'), `-58% 龙头应进入跌幅队列，实际 ${glPicked.join(',')}`);

  // 3) 健康放量实体主浪（24h +68%、ATR ≈ 4.8%、bodyRatio >= 0.50、taker >= 0.52）惩罚封顶 -4，保留 strong ≥ 75；
  //    对照同参数但长影线插针/弱实体/主动流背离妖币维持重罚并打出警示标签
  const k4h = makeTrendKlines({
    count: 45,
    startPrice: 1.0,
    stepPct: 0.011,
    intervalMs: 4 * 3600_000,
    baseQuoteVol: 25_000_000,
    takerBuyRatio: 0.59,
  });
  const healthy15 = makeTrendKlines({
    count: 80,
    startPrice: 1.0,
    stepPct: 0.007,
    intervalMs: 15 * 60_000,
    baseQuoteVol: 3_000_000,
    takerBuyRatio: 0.59,
    lastVolMultiplier: 2.3,
    lastBodyRatio: 0.78,
    lastJumpPct: 0.024,
  });
  // 温和放大近期波幅使 ATR15m > 4.5%（同时保留实体饱满无插针）
  for (let i = 55; i < 79; i += 1) {
    const k = healthy15[i]!;
    k.open = k.close * 0.962;
    k.low = k.open * 0.996;
    k.high = k.close * 1.004;
  }
  const hLast = healthy15[79]!;
  hLast.open = healthy15[78]!.close;
  hLast.close = hLast.open * 1.032;
  hLast.high = hLast.close * 1.004;
  hLast.low = hLast.open * 0.996;
  hLast.quoteVolume = 7_500_000;
  hLast.takerBuyQuote = hLast.quoteVolume * 0.62;

  const healthyRes = scoreAi500Symbol({
    symbol: 'SUPERDRAGONUSDT',
    price: hLast.close,
    quoteVolume24h: 350_000_000,
    changePercent24h: 68,
    fundingRate: -0.00015,
    klines15m: healthy15,
    klines4h: k4h,
    openInterestUsd: 120_000_000,
    oiChange1hPct: 4.2,
    oiChange4hPct: 9.0,
    btcReturn1hPct: 0.2,
    btcReturn4hPct: 0.5,
  });

  const wicky15 = healthy15.map((k) => ({ ...k }));
  const wLast = wicky15[79]!;
  wLast.open = wicky15[78]!.close;
  wLast.close = wLast.open * 1.006;
  wLast.high = wLast.open * 1.065; // 超长上影插针
  wLast.low = wLast.open * 0.995;
  wLast.quoteVolume = 2_000_000; // 缩量
  wLast.takerBuyQuote = wLast.quoteVolume * 0.43; // 主动流背离

  const wickyRes = scoreAi500Symbol({
    symbol: 'WICKTRAPUSDT',
    price: wLast.close,
    quoteVolume24h: 350_000_000,
    changePercent24h: 68,
    fundingRate: -0.00015,
    klines15m: wicky15,
    klines4h: k4h,
    openInterestUsd: 120_000_000,
    oiChange1hPct: 4.2,
    oiChange4hPct: 9.0,
    btcReturn1hPct: 0.2,
    btcReturn4hPct: 0.5,
  });

  assert.ok(healthyRes.metrics.atr15mPct > 3.5, `ATR15m 应处于高弹性区间，实际 ${healthyRes.metrics.atr15mPct}%`);
  assert.ok(
    healthyRes.score >= 75 && healthyRes.tier === 'strong',
    `健康放量实体主浪真龙(+68%)必须保留 strong ≥ 75 资格，实际 score=${healthyRes.score}, tags=${healthyRes.tags.join(',')}`,
  );
  assert.ok(
    !healthyRes.tags.some((t) => t.startsWith('高波动警示') || t.startsWith('日内透支警示')),
    `健康实体主浪不应贴致命警示标签，实际 ${healthyRes.tags.join(',')}`,
  );
  assert.ok(
    wickyRes.tags.some((t) => t.startsWith('日内透支警示')) &&
      wickyRes.tags.some((t) => t.includes('长上影插针')),
    `长影插针/主动流背离妖币必须打重罚警示，实际 ${wickyRes.tags.join(',')}`,
  );
  assert.ok(
    healthyRes.score - wickyRes.score >= 20,
    `健康真龙(${healthyRes.score})与插针妖币(${wickyRes.score})应拉开显著分差`,
  );
});
