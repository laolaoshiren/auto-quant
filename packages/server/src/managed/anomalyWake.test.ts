import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultStrategyConfig, type Kline } from '@aq/shared';

import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import type { Ai500Candidate, RadarUniverseRow } from '../radar/ai500.js';
import {
  ANOMALY_BREAKOUT_MIN_SCORE,
  ANOMALY_GLOBAL_COOLDOWN_MS,
  ANOMALY_MIN_SINCE_CYCLE_MS,
  ANOMALY_SKIP_IF_NEXT_CYCLE_WITHIN_MS,
  ANOMALY_STRONG_BREAKOUT_MIN_SCORE,
  ANOMALY_SYMBOL_COOLDOWN_MS,
  detectBarShock,
  evaluateAnomalyCandidates,
  scanManagedAnomaly,
  shouldRunAnomalyScan,
  type BarShockResult,
} from './anomalyWake.js';

function makeFlatBars(count: number, price = 100, rangePct = 0.004): Kline[] {
  const out: Kline[] = [];
  const base = Date.UTC(2026, 10, 26, 0, 0, 0);
  for (let i = 0; i < count; i += 1) {
    const o = price;
    const c = price * (1 + (i % 2 === 0 ? 0.001 : -0.001));
    out.push({
      openTime: base + i * 15 * 60_000,
      closeTime: base + (i + 1) * 15 * 60_000 - 1,
      open: o,
      high: o * (1 + rangePct / 2),
      low: o * (1 - rangePct / 2),
      close: c,
      volume: 1000,
      quoteVolume: 100_000,
      trades: 50,
      takerBuyBase: 500,
      takerBuyQuote: 50_000,
    });
  }
  return out;
}

function makeCandidate(overrides: Partial<Ai500Candidate> = {}): Ai500Candidate {
  return {
    symbol: 'MMTUSDT',
    score: 80,
    bias: 'long',
    tier: 'strong',
    dimensions: { trend: 18, breakout: 18, oiFlow: 11, takerFlow: 12, funding: 10, alphaPosition: 11 },
    tags: ['早期放量起爆', '三周期多头共振'],
    metrics: {
      price: 0.305,
      quoteVolume24h: 120_000_000,
      change1hPct: 3.1,
      change4hPct: 6.2,
      change24hPct: 12.5,
      rsAlpha4hPct: 5.5,
      volRatio15m: 2.4,
      bodyRatio15m: 0.72,
      atr15mPct: 1.8,
      distEma20Atr: 0.9,
      takerBuyRatio1h: 0.62,
      takerBuyRatio4h: 0.59,
      cvdTrend: 'rising',
      openInterestUsd: 40_000_000,
      oiChange1hPct: 4.5,
      oiChange4hPct: 8.0,
      fundingRatePct: 0.01,
    },
    ...overrides,
  };
}

test('★ shouldRunAnomalyScan：防刷屏四道闸门精确拦截与放行', () => {
  const now = 10_000_000;
  const base = {
    mode: 'ai_managed',
    running: true,
    cycleInFlight: false,
    scanInFlight: false,
    nowMs: now,
    lastCycleFinishedAtMs: now - ANOMALY_MIN_SINCE_CYCLE_MS - 1_000,
    lastAnomalyWakeAtMs: now - ANOMALY_GLOBAL_COOLDOWN_MS - 1_000,
    nextCycleAtMs: now + 8 * 60_000,
  };

  assert.equal(shouldRunAnomalyScan(base).run, true);
  assert.equal(shouldRunAnomalyScan({ ...base, mode: 'strategy' }).run, false);
  assert.equal(shouldRunAnomalyScan({ ...base, running: false }).run, false);
  assert.equal(shouldRunAnomalyScan({ ...base, cycleInFlight: true }).run, false);
  assert.equal(shouldRunAnomalyScan({ ...base, scanInFlight: true }).run, false);
  assert.equal(
    shouldRunAnomalyScan({ ...base, lastCycleFinishedAtMs: now - 60_000 }).run,
    false,
    '上轮刚结束 < 3m 不扫',
  );
  assert.equal(
    shouldRunAnomalyScan({ ...base, lastAnomalyWakeAtMs: now - 2 * 60_000 }).run,
    false,
    '全局冷却 < 5m 不扫',
  );
  assert.equal(
    shouldRunAnomalyScan({
      ...base,
      nextCycleAtMs: now + ANOMALY_SKIP_IF_NEXT_CYCLE_WITHIN_MS - 1_000,
    }).run,
    false,
    '常规周期 90 秒内即到时不重复扫',
  );
});

test('★ detectBarShock：以历史 ATR 为基准精准抓 2×ATR 急拉/急砸，过滤常规小波动', () => {
  // 正常横盘小波动不触发
  const calm = makeFlatBars(20, 100, 0.005);
  const calmRes = detectBarShock(calm, 'BTCUSDT');
  assert.ok(calmRes && calmRes.shocked === false);

  // BTC 突然一根 15m 急拉 +1.8%（远超 0.5% 基准 ATR 的 2 倍且 ≥ 1.2%）→ 触发
  const btcPump = makeFlatBars(20, 60_000, 0.005);
  const lastBtc = btcPump[btcPump.length - 1]!;
  lastBtc.close = lastBtc.open * 1.018;
  lastBtc.high = lastBtc.open * 1.02;
  const btcRes = detectBarShock(btcPump, 'BTCUSDT');
  assert.ok(btcRes && btcRes.shocked === true && btcRes.direction === 'up');

  // 山寨币单根只涨 1.5%（低于山寨 2.0% 底线）→ 不触发噪音唤醒
  const altSmall = makeFlatBars(20, 10, 0.005);
  const lastAltSmall = altSmall[altSmall.length - 1]!;
  lastAltSmall.close = lastAltSmall.open * 1.015;
  lastAltSmall.high = lastAltSmall.open * 1.016;
  const altSmallRes = detectBarShock(altSmall, 'SOLUSDT');
  assert.ok(altSmallRes && altSmallRes.shocked === false);

  // 山寨币单根急砸 -3.2% → 触发
  const altDump = makeFlatBars(20, 10, 0.008);
  const lastAltDump = altDump[altDump.length - 1]!;
  lastAltDump.close = lastAltDump.open * 0.968;
  lastAltDump.low = lastAltDump.open * 0.965;
  const altDumpRes = detectBarShock(altDump, 'SOLUSDT');
  assert.ok(altDumpRes && altDumpRes.shocked === true && altDumpRes.direction === 'down');
});

test('★ evaluateAnomalyCandidates：优先级 持仓剧变 > BTC剧变 > 新起爆，且严守冷却与去重', () => {
  const now = 20_000_000;
  const shockedBar: BarShockResult = {
    shocked: true,
    multiple: 3.1,
    movePct: -2.8,
    rangePct: 3.2,
    direction: 'down',
  };

  // 0) 常量护栏核验：冷却 35m、起爆阈值 80 / 强突破 84
  assert.equal(ANOMALY_SYMBOL_COOLDOWN_MS, 35 * 60_000, '同标的异动冷却必须提升至 35 分钟');
  assert.equal(ANOMALY_BREAKOUT_MIN_SCORE, 80, '早期起爆唤醒门槛必须提升至 80');
  assert.equal(ANOMALY_STRONG_BREAKOUT_MIN_SCORE, 84, '强突破无早期标签唤醒门槛必须提升至 84');

  // 1) 新起爆标的：79 分被提纯拦截，80 分正常命中
  const trigBelow80 = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 79 })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigBelow80, null, '79 分低于新门槛 80 不得唤醒');

  const trig1 = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 80 })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(trig1 && trig1.kind === 'breakout_ignition' && trig1.symbol === 'MMTUSDT');

  // 无早期标签仅靠强突破量比：83 分不唤醒，84 分正常唤醒
  const trigNoTag83 = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'STRONGUSDT', score: 83, tags: ['三周期多头共振'] })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigNoTag83, null, '无早期标签 83 分低于 84 不得唤醒');

  const trigNoTag84 = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'STRONGUSDT', score: 84, tags: ['三周期多头共振'] })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(trigNoTag84 && trigNoTag84.kind === 'breakout_ignition' && trigNoTag84.symbol === 'STRONGUSDT');

  // 2) 同标的在 35m 冷却期内或已挂单 → 不重复唤醒
  const trigCooling = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 85 })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map([['MMTUSDT', now + 20 * 60_000]]),
    nowMs: now,
  });
  assert.equal(trigCooling, null);

  const trigPending = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 85 })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(['MMTUSDT']),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigPending, null);

  // 3) 持仓剧变优先于 BTC 剧变与新起爆
  const trigPriority = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 88 })],
    shockBySymbol: new Map([
      ['BTCUSDT', shockedBar],
      ['SOLUSDT', shockedBar],
    ]),
    heldSymbols: new Set(['SOLUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(trigPriority && trigPriority.kind === 'position_shock' && trigPriority.symbol === 'SOLUSDT');

  // 4) 新 AI500 2.0 标签（蓄势放量突破 / 突破回踩确认）触发起爆唤醒，而带高波动/反砸/OI背离警示的标的被拦截
  const trigSqueeze = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({
        symbol: 'SQUEEZEUSDT',
        score: 80,
        tags: ['蓄势放量突破', '1h强势领涨(+3.5%)'],
      }),
    ],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(trigSqueeze && trigSqueeze.kind === 'breakout_ignition' && trigSqueeze.symbol === 'SQUEEZEUSDT');

  const trigWarnBlocked = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({
        symbol: 'MANTRAUSDT',
        score: 85,
        tags: ['高波动警示(ATR 5.5%)', '早期放量起爆'],
      }),
    ],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigWarnBlocked, null, '带高波动/反砸警示的标的绝不触发异动唤醒');

  const trigOiDivBlocked = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({
        symbol: 'EMPTYUSDT',
        score: 88,
        tags: ['OI背离(空心波动)', '早期放量起爆'],
      }),
    ],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigOiDivBlocked, null, '带 OI背离 标签的空心波动标的绝不触发异动唤醒');

  // 5) 非加密永续（美股/黄金）绝不触发 breakout_ignition 唤醒
  const trigNonCrypto = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'NVDAUSDT', score: 88 }), makeCandidate({ symbol: 'XAUUSDT', score: 86 })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigNonCrypto, null, '非加密美股/黄金永续不得触发异动起爆唤醒');
});

test('★ scanManagedAnomaly：统一 Vol≥20M/OI≥8M + 非加密过滤，且持仓/BTC 急变立即优先短路', async () => {
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  cfg.coinSource.minQuoteVolume24h = 100_000_000; // 旧配置 100M，验证已脱离继承

  const btcBars = makeFlatBars(80, 95_000, 0.004);
  const lastBtc = btcBars[btcBars.length - 1]!;
  lastBtc.close = lastBtc.open * 0.978; // BTC 15m 急砸 -2.2%
  lastBtc.low = lastBtc.open * 0.975;

  const altBars = makeFlatBars(80, 10, 0.005);
  const universe: RadarUniverseRow[] = [
    { symbol: 'BTCUSDT', price: lastBtc.close, quoteVolume24h: 8_000_000_000, changePercent24h: -2.2, high24h: 96000, low24h: 92500, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
    { symbol: 'NVDAUSDT', price: 140, quoteVolume24h: 500_000_000, changePercent24h: 8.5, high24h: 145, low24h: 130, fundingRate: -0.0002, openInterestUsd: 200_000_000 },
    { symbol: 'LOWOIUSDT', price: 1.5, quoteVolume24h: 25_000_000, changePercent24h: 9.0, high24h: 1.6, low24h: 1.35, fundingRate: -0.0002, openInterestUsd: 4_000_000 },
    { symbol: 'MIDALTUSDT', price: 10, quoteVolume24h: 24_000_000, changePercent24h: 7.0, high24h: 10.2, low24h: 9.3, fundingRate: -0.0001, openInterestUsd: 10_000_000 },
  ];

  const fetchedSyms: string[] = [];
  let oiHistCalls = 0;

  const trigger = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => universe,
      getKlines: async (sym: string) => {
        fetchedSyms.push(sym);
        return sym === 'BTCUSDT' ? btcBars : altBars;
      },
    } as unknown as MarketDataService,
    market: {
      openInterestHist: async () => {
        oiHistCalls += 1;
        return [];
      },
    } as unknown as MarketPort,
    heldSymbols: [],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    nowMs: Date.UTC(2026, 10, 29, 10, 0, 0),
  });

  assert.ok(trigger && trigger.kind === 'btc_shock' && trigger.symbol === 'BTCUSDT', 'BTC 极端急砸必须最高优先级触发保护唤醒');
  assert.equal(oiHistCalls, 0, '命中 BTC/持仓保护时应立即短路返回，不浪费额外山寨 OI 查询');
  assert.ok(fetchedSyms.includes('MIDALTUSDT'), '脱离旧 100M 门槛后，24M Vol / 10M OI 加密山寨应被纳入扫描');
  assert.ok(!fetchedSyms.includes('NVDAUSDT'), '美股永续应被过滤');
  assert.ok(!fetchedSyms.includes('LOWOIUSDT'), 'OI < $8M 山寨应被过滤');
});
