import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultStrategyConfig, unboundedAiManagedConfig, type Kline } from '@aq/shared';

import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import type { Ai500Candidate, RadarUniverseRow } from '../radar/ai500.js';
import type { ManagedNote } from './notes.js';
import {
  ANOMALY_BREAKOUT_MIN_SCORE,
  ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS,
  ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS,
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

  // 4b) 逆宏观 counterMacro === true 或带 逆势诱多/逆势诱空 警告标签的标的绝不触发无效 breakout_ignition 唤醒
  const trigCounterMacroFlagBlocked = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({
        symbol: 'CTRMACROUSDT',
        score: 86,
        counterMacro: true,
        tags: ['早期放量起爆'],
      }),
    ],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigCounterMacroFlagBlocked, null, 'counterMacro=true 逆宏观标的不得触发无效 breakout_ignition 唤醒');

  const trigCounterMacroTagBlocked = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({
        symbol: 'TRAPTAGUSDT',
        score: 85,
        tags: ['熊市逆势诱多警惕', '早期放量起爆'],
      }),
      makeCandidate({
        symbol: 'TRAPSHORTUSDT',
        score: 85,
        bias: 'short',
        tags: ['牛市逆势诱空警惕', '早期放量起爆'],
      }),
    ],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(trigCounterMacroTagBlocked, null, '带逆势诱多/逆势诱空警告标签的标的不得触发无效 breakout_ignition 唤醒');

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

test('★ Stage 2 笔记价位直连唤醒：优先级 position_shock > btc_shock > note_price_trigger > breakout_ignition，且剔除 wallBlocked 贴墙标的', async () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const shockedBar: BarShockResult = {
    shocked: true,
    multiple: 2.8,
    movePct: -2.4,
    rangePct: 2.9,
    direction: 'down',
  };
  const noteObj = {
    id: 101,
    traderId: 21,
    symbol: 'SUIUSDT',
    note: '回踩价值区下沿企稳看多',
    triggerCondition: '回踩 3.10-3.20 企稳低吸',
    bias: 'long' as const,
    confidence: 84,
    counterexamples: 0,
    effectiveWeight: 1,
    lastSeenInPoolAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 86_400_000).toISOString(),
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  const noteMatch = {
    note: noteObj,
    trigger: { kind: 'zone' as const, low: 3.1, high: 3.2, label: '回踩区间 3.10-3.20' },
    currentPrice: 3.15,
    barLow: 3.12,
    barHigh: 3.19,
    reason: '观察笔记触发：SUIUSDT 触达回踩区间 3.1-3.2（现价 3.15）',
  };

  // 1) wallBlocked === true 的高分起爆标的必须被剔除，不得触发 breakout_ignition
  const blockedBreakout = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'WALLUSDT', score: 90, wallBlocked: true, headroomToWallAtr: 0.4 })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(blockedBreakout, null, 'wallBlocked 贴墙标的即使 90 分也不得触发 breakout_ignition');

  // 2) note_price_trigger 优先于 breakout_ignition
  const noteOverBreakout = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 88, wallBlocked: false })],
    shockBySymbol: new Map(),
    noteMatches: [noteMatch],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(
    noteOverBreakout && noteOverBreakout.kind === 'note_price_trigger' && noteOverBreakout.symbol === 'SUIUSDT',
    'note_price_trigger 优先级必须高于 breakout_ignition',
  );

  // 3) btc_shock 优先于 note_price_trigger
  const btcOverNote = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 88 })],
    shockBySymbol: new Map([['BTCUSDT', shockedBar]]),
    noteMatches: [noteMatch],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(btcOverNote && btcOverNote.kind === 'btc_shock', 'btc_shock 优先级必须高于 note_price_trigger');

  // 4) position_shock 优先于 btc_shock 与 note_price_trigger
  const posOverAll = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 88 })],
    shockBySymbol: new Map([
      ['BTCUSDT', shockedBar],
      ['ETHUSDT', shockedBar],
    ]),
    noteMatches: [noteMatch],
    heldSymbols: new Set(['ETHUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(posOverAll && posOverAll.kind === 'position_shock' && posOverAll.symbol === 'ETHUSDT');

  // 5) scanManagedAnomaly 端到端：自动将有价位条件的达标观察笔记标的并入轻量扫描池并触发 note_price_trigger，且不发多余 OI 请求
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  const btcFlat = makeFlatBars(80, 95_000, 0.003);
  const makeBullishTrendBars = (count: number, endPrice: number, stepMs: number): Kline[] => {
    const out: Kline[] = [];
    const startPrice = endPrice * 0.88;
    for (let i = 0; i < count; i += 1) {
      const frac = i / Math.max(1, count - 1);
      const isLast = i === count - 1;
      const open = isLast ? endPrice * 0.992 : startPrice + (endPrice * 0.995 - startPrice) * frac;
      const close = isLast ? endPrice : open * 1.0025;
      const high = Math.max(open, close) * 1.003;
      const low = Math.min(open, close) * 0.997;
      const volume = isLast ? 2400 : 1000;
      const t = now - (count - i) * stepMs;
      out.push({
        openTime: t,
        closeTime: t + stepMs - 1,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume: volume * close,
        trades: 60,
        takerBuyBase: volume * 0.64,
        takerBuyQuote: volume * close * 0.64,
      });
    }
    return out;
  };
  const suiBars15 = makeBullishTrendBars(80, 3.16, 15 * 60_000);
  const suiBars4h = makeBullishTrendBars(40, 3.16, 4 * 3600_000);
  // 构造 15 个高成交额标的占据 Top 12 初筛位，验证 SUIUSDT 即使排在末尾也会被笔记监控自动补拉 K 线
  const fillers: RadarUniverseRow[] = Array.from({ length: 14 }, (_, i) => ({
    symbol: `FILL${i}USDT`,
    price: 10 + i,
    quoteVolume24h: 500_000_000 - i * 10_000_000,
    changePercent24h: 1.5,
    high24h: (10 + i) * 1.02,
    low24h: (10 + i) * 0.98,
    fundingRate: 0.0001,
    openInterestUsd: 100_000_000,
  }));
  const universe: RadarUniverseRow[] = [
    { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 8_000_000_000, changePercent24h: 0.2, high24h: 95_400, low24h: 94_600, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
    ...fillers,
    { symbol: 'SUIUSDT', price: 3.16, quoteVolume24h: 120_000_000, changePercent24h: 8.5, high24h: 3.2, low24h: 2.85, fundingRate: -0.0001, openInterestUsd: 40_000_000 },
  ];

  const klineCalls: Array<{ sym: string; tf: string }> = [];
  let oiHistCalls = 0;
  const wake = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => universe,
      getKlines: async (sym: string, tf: string) => {
        klineCalls.push({ sym, tf });
        if (sym === 'BTCUSDT') return btcFlat;
        if (sym === 'SUIUSDT') return tf === '4h' ? suiBars4h : suiBars15;
        return makeFlatBars(80, 10, 0.003);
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
    activeNotes: [noteObj],
    nowMs: now,
  });

  assert.ok(wake && wake.kind === 'note_price_trigger' && wake.symbol === 'SUIUSDT', '应自动补拉达标笔记标的 K 线并触发 note_price_trigger');
  assert.equal(wake.bias, 'long');
  assert.match(wake.reason, /观察笔记触发.*SUIUSDT.*AI500 \d+分/);
  assert.ok(klineCalls.some((c) => c.sym === 'SUIUSDT' && c.tf === '15m'), '必须为未入 Top 12 初筛的笔记标的补拉 15m K 线');
  assert.equal(oiHistCalls, 0, '明显达标(≥64分)的 note_price_trigger 应零 OI 请求极速短路返回');
});

test('★ 线上回归（SKYUSDT 27分 / 1000PEPE 52分 / ARIA 贴墙）：僵尸盘、贴墙、逆宏观与反向笔记绝不触发无效 note_price_trigger', async () => {
  const now = Date.UTC(2026, 11, 2, 0, 45, 0);
  const makeNoteMatch = (symbol: string, bias: 'long' | 'short' | 'neutral') => ({
    note: {
      id: 201,
      traderId: 21,
      symbol,
      note: '测试笔记',
      triggerCondition: '回踩区间触发',
      bias,
      confidence: 70,
      counterexamples: 0,
      effectiveWeight: 1,
      lastSeenInPoolAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 86_400_000).toISOString(),
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    },
    trigger: { kind: 'zone' as const, low: 1.0, high: 1.05, label: '回踩区间 1.0-1.05' },
    currentPrice: 1.02,
    barLow: 1.01,
    barHigh: 1.04,
    reason: `观察笔记触发：${symbol} 触达回踩区间 1.0-1.05（现价 1.02）`,
  });

  // 1) 52分僵尸盘 + 贴墙 + 逆宏观 + 反向笔记全被静默拦截，且不阻断真正的 84 分新起爆唤醒
  const fallbackToBreakout = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({ symbol: '1000PEPEUSDT', score: 52, bias: 'short', wallBlocked: false }),
      makeCandidate({ symbol: 'ARIAUSDT', score: 66, bias: 'short', wallBlocked: true }),
      makeCandidate({ symbol: 'CTRMACROUSDT', score: 70, bias: 'long', counterMacro: true }),
      makeCandidate({ symbol: 'SKYUSDT', score: 68, bias: 'short', wallBlocked: false }),
      makeCandidate({ symbol: 'MMTUSDT', score: 84, bias: 'long', wallBlocked: false }),
    ],
    shockBySymbol: new Map(),
    noteMatches: [
      makeNoteMatch('1000PEPEUSDT', 'short'), // 52 < 55 硬拦
      makeNoteMatch('ARIAUSDT', 'short'), // wallBlocked 硬拦
      makeNoteMatch('CTRMACROUSDT', 'long'), // counterMacro 硬拦
      makeNoteMatch('SKYUSDT', 'long'), // 笔记看多但标的已转空，方向反向硬拦
    ],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(
    fallbackToBreakout && fallbackToBreakout.kind === 'breakout_ignition' && fallbackToBreakout.symbol === 'MMTUSDT',
    `死笔记不得触发唤醒且不得抢占真正起爆，实际=${JSON.stringify(fallbackToBreakout)}`,
  );

  // 2) scanManagedAnomaly 端到端：下跌中继 SKYUSDT（多头笔记）触达回踩价时必须静默过滤返回 null，不空耗 LLM
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  const btcFlat = makeFlatBars(80, 95_000, 0.003);
  const makeBearishCrashBars = (count: number, endPrice: number, stepMs: number): Kline[] => {
    const out: Kline[] = [];
    const startPrice = endPrice * 1.12;
    for (let i = 0; i < count; i += 1) {
      const frac = i / Math.max(1, count - 1);
      const open = startPrice - (startPrice - endPrice * 1.005) * frac;
      const close = i === count - 1 ? endPrice : open * 0.998;
      const t = now - (count - i) * stepMs;
      out.push({
        openTime: t,
        closeTime: t + stepMs - 1,
        open,
        high: open * 1.002,
        low: close * 0.998,
        close,
        volume: 1000,
        quoteVolume: 1000 * close,
        trades: 40,
        takerBuyBase: 250,
        takerBuyQuote: 250 * close,
      });
    }
    return out;
  };
  const skyNote = {
    id: 202,
    traderId: 21,
    symbol: 'SKYUSDT',
    note: '旧多头观察',
    triggerCondition: '回踩 0.0512-0.0522 企稳低吸',
    bias: 'long' as const,
    confidence: 70,
    counterexamples: 0,
    effectiveWeight: 1,
    lastSeenInPoolAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 86_400_000).toISOString(),
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  const skyWake = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 8_000_000_000, changePercent24h: 0.2, high24h: 95_400, low24h: 94_600, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
        { symbol: 'SKYUSDT', price: 0.052, quoteVolume24h: 35_000_000, changePercent24h: -5.4, high24h: 0.058, low24h: 0.0515, fundingRate: 0.0001, openInterestUsd: 12_000_000 },
      ],
      getKlines: async (sym: string, tf: string) => {
        if (sym === 'BTCUSDT') return btcFlat;
        return makeBearishCrashBars(tf === '4h' ? 40 : 80, 0.052, tf === '4h' ? 4 * 3600_000 : 15 * 60_000);
      },
    } as unknown as MarketDataService,
    market: { openInterestHist: async () => [] } as unknown as MarketPort,
    heldSymbols: [],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    activeNotes: [skyNote],
    nowMs: now,
  });
  assert.equal(skyWake, null, '下跌中继的 SKYUSDT 过时多头笔记触价时必须静默过滤，绝不唤醒 LLM');

  // 3) 线上回归（TAGUSDT $7.5M 薄盘小币）：即便价格触达笔记区且 K 线走强，Vol < $20M / OI < $8M 绝不可触发唤醒
  const thinNote = {
    ...skyNote,
    id: 203,
    symbol: 'TAGUSDT',
    note: '旧薄盘多头观察',
    triggerCondition: '回踩 0.000580-0.000600 企稳低吸',
    bias: 'long' as const,
  };
  const thinWake = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 8_000_000_000, changePercent24h: 0.2, high24h: 95_400, low24h: 94_600, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
        { symbol: 'TAGUSDT', price: 0.00059, quoteVolume24h: 7_500_000, changePercent24h: 5.5, high24h: 0.00061, low24h: 0.00055, fundingRate: 0.0001, openInterestUsd: 3_500_000 },
      ],
      getKlines: async (sym: string) => (sym === 'BTCUSDT' ? btcFlat : makeFlatBars(80, 0.00059, 0.005)),
    } as unknown as MarketDataService,
    market: { openInterestHist: async () => [] } as unknown as MarketPort,
    heldSymbols: [],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    activeNotes: [thinNote],
    nowMs: now,
  });
  assert.equal(thinWake, null, '24h 成交额仅 $7.5M (< $20M 门槛) 的薄盘小币绝不得借观察笔记触发唤醒');
});

test('★ 上游准入同步：compression 蓄势预警跳过唤醒；strong≥84 主趋势(none)与 ignition 可正常唤醒', () => {
  const now = 30_000_000;
  const okStrongNone = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'NONEUSDT', score: 88, archetype: 'none', qualified: false })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(
    okStrongNone && okStrongNone.kind === 'breakout_ignition' && okStrongNone.symbol === 'NONEUSDT',
    'strong≥84 主趋势(none)满足高分放量起爆时应允许唤醒',
  );

  const skippedComp = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'COMPUSDT', score: 86, archetype: 'compression', qualified: false })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(skippedComp, null, 'archetype=compression 必须跳过异动唤醒');

  const okIgnition = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'IGNUSDT', score: 82, archetype: 'ignition', qualified: true })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(okIgnition && okIgnition.kind === 'breakout_ignition' && okIgnition.symbol === 'IGNUSDT');
});

test('★ 满仓短路 & 再入场冷却对齐：满仓仅保持仓/BTC急变，再入场冷却只拦新开仓不拦BTC急变', async () => {
  const now = 40_000_000;
  const shockedBar: BarShockResult = {
    shocked: true,
    multiple: 2.8,
    movePct: -2.4,
    rangePct: 2.9,
    direction: 'down',
  };

  // 1) slotsFull=true 时，新起爆被静默屏蔽，但持仓急变与 BTC 急变仍第一时间唤醒
  const suppressedWhenFull = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 88, archetype: 'ignition', qualified: true })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(['SOLUSDT', 'ZECUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    slotsFull: true,
    nowMs: now,
  });
  assert.equal(suppressedWhenFull, null, '满仓时新起爆不得唤醒 LLM');

  const btcStillWakesWhenFull = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'MMTUSDT', score: 88 })],
    shockBySymbol: new Map([['BTCUSDT', shockedBar]]),
    heldSymbols: new Set(['SOLUSDT', 'ZECUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    slotsFull: true,
    nowMs: now,
  });
  assert.equal(btcStillWakesWhenFull?.kind, 'btc_shock', '满仓时大盘 BTC 急变仍必须立即唤醒保护持仓');

  // 2) reentryCooldownUntilBySymbol 仅屏蔽新开仓，绝不屏蔽 BTC 急变保护
  const blockedByReentry = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'HYPEUSDT', score: 88, archetype: 'ignition', qualified: true })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    reentryCooldownUntilBySymbol: new Map([['HYPEUSDT', now + 45 * 60_000]]),
    nowMs: now,
  });
  assert.equal(blockedByReentry, null, '处于 60m 平仓再入冷却的标的不得触发 breakout_ignition 唤醒');

  const btcShockIgnoresReentry = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map([['BTCUSDT', shockedBar]]),
    heldSymbols: new Set(['ZECUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    reentryCooldownUntilBySymbol: new Map([['BTCUSDT', now + 45 * 60_000]]),
    nowMs: now,
  });
  assert.equal(btcShockIgnoresReentry?.kind, 'btc_shock', 'BTC 近期平仓冷却绝不得屏蔽大盘 BTC 急变保护');

  // 3) scanManagedAnomaly 端到端满仓短路：不调用 getUniverseOverview，只查 BTC + 持仓 15m K 线
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  cfg.riskControl.maxPositions = 2;
  let universeCalls = 0;
  const klineSyms: string[] = [];
  const fullQuiet = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => {
        universeCalls += 1;
        return [];
      },
      getKlines: async (sym: string) => {
        klineSyms.push(sym);
        return makeFlatBars(30, 100, 0.004);
      },
    } as unknown as MarketDataService,
    heldSymbols: ['ZECUSDT', 'STRKUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(fullQuiet, null);
  assert.equal(universeCalls, 0, '满仓短路必须跳过全市场 getUniverseOverview 请求');
  assert.deepEqual(
    [...new Set(klineSyms)].sort(),
    ['BTCUSDT', 'STRKUSDT', 'ZECUSDT'],
    '满仓短路只允许查询 BTC 与当前持仓的 15m K 线',
  );
});

test('★ 非紧急开仓类异动唤醒受 5m 全局节流与距常规周期 ≤90s 短路抑制，且绝不延误持仓/BTC 急变保护', async () => {
  assert.equal(ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS, 5 * 60_000);
  assert.equal(ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS, 90_000);
  const now = Date.UTC(2026, 11, 3, 11, 20, 0);
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  cfg.riskControl.maxPositions = 2;

  let universeCalls = 0;
  let shockedBtc = false;
  const makeShockedBtc = (): Kline[] => {
    const bars = makeFlatBars(30, 60_000, 0.002);
    const prev = bars[bars.length - 1]!;
    bars[bars.length - 1] = {
      ...prev,
      close: prev.open * 0.975,
      high: prev.open * 1.001,
      low: prev.open * 0.974,
    };
    return bars;
  };
  const marketDataStub = {
    getUniverseOverview: async () => {
      universeCalls += 1;
      return [
        { symbol: 'BTCUSDT', price: 60_000, quoteVolume24h: 1_000_000_000, openInterestUsd: 500_000_000, changePercent24h: 0 },
        { symbol: 'ALTUSDT', price: 1.5, quoteVolume24h: 80_000_000, openInterestUsd: 30_000_000, changePercent24h: 6 },
      ] as unknown as RadarUniverseRow[];
    },
    getKlines: async (sym: string) => {
      if (sym === 'BTCUSDT' && shockedBtc) return makeShockedBtc();
      return makeFlatBars(30, 100, 0.004);
    },
  } as unknown as MarketDataService;

  // 1) 5 分钟开仓类节流内（例如 1 分钟前刚唤醒过 note/breakout）→ 跳过 getUniverseOverview，仅查持仓与 BTC
  const throttled = await scanManagedAnomaly({
    config: cfg,
    marketData: marketDataStub,
    heldSymbols: ['XRPUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    lastEntryWakeAtMs: now - (ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS - 4 * 60_000),
    nextCycleAtMs: now + 10 * 60_000,
    nowMs: now,
  });
  assert.equal(throttled, null);
  assert.equal(universeCalls, 0, '5m 开仓唤醒节流内必须短路跳过全市场快照');

  // 2) 距常规周期 ≤90s 时同样短路跳过非紧急开仓类扫描
  const nearCycle = await scanManagedAnomaly({
    config: cfg,
    marketData: marketDataStub,
    heldSymbols: ['XRPUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    lastEntryWakeAtMs: now - ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS - 60_000,
    nextCycleAtMs: now + ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS - 30_000,
    nowMs: now,
  });
  assert.equal(nearCycle, null);
  assert.equal(universeCalls, 0, '距下次常规周期 ≤90s 时必须短路跳过全市场快照');

  // 3) 即使处于开仓类 5m 节流或临近常规周期，BTC 剧烈异动仍必须毫秒级放行唤醒
  shockedBtc = true;
  const btcWake = await scanManagedAnomaly({
    config: cfg,
    marketData: marketDataStub,
    heldSymbols: ['XRPUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    lastEntryWakeAtMs: now - 2 * 60_000,
    nextCycleAtMs: now + 60_000,
    nowMs: now,
  });
  assert.equal(btcWake?.kind, 'btc_shock', '节流不得影响大盘 BTC 急变保护唤醒');
  assert.equal(universeCalls, 0);

  // 4) 窗口外正常恢复全市场扫描
  shockedBtc = false;
  await scanManagedAnomaly({
    config: cfg,
    marketData: marketDataStub,
    heldSymbols: ['XRPUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    lastEntryWakeAtMs: now - ANOMALY_ENTRY_GLOBAL_COOLDOWN_MS - 10_000,
    nextCycleAtMs: now + ANOMALY_ENTRY_SKIP_IF_NEXT_CYCLE_WITHIN_MS + 120_000,
    nowMs: now,
  });
  assert.equal(universeCalls, 1, '超出 5m 与 90s 节流窗口后必须正常恢复全市场扫描');
});

test('★★★ #153 P0 #1：position_shock 与 btc_shock 解耦 35m 入场冷却，新开仓冷却永不误杀紧急急变保护', () => {
  const now = 30_000_000;
  const coolingUntil = now + 25 * 60_000;
  const shock: BarShockResult = {
    shocked: true,
    multiple: 3.4,
    movePct: -2.9,
    rangePct: 3.2,
    direction: 'down',
  };

  // 1) 即使持仓标的与 BTC 同时处于 35m 冷却期内，持仓紧急急变仍须立即放行
  const posWake = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'NEWUSDT', score: 90, wallBlocked: false })],
    shockBySymbol: new Map([
      ['SOLUSDT', shock],
      ['BTCUSDT', shock],
    ]),
    heldSymbols: new Set(['SOLUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map([
      ['SOLUSDT', coolingUntil],
      ['BTCUSDT', coolingUntil],
    ]),
    nowMs: now,
  });
  assert.equal(posWake?.kind, 'position_shock');
  assert.equal(posWake?.symbol, 'SOLUSDT');

  // 2) 无持仓急变但 BTC 处于 35m 冷却期且突发急砸时，btc_shock 仍须立即放行
  const btcWake = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'NEWUSDT', score: 90, wallBlocked: false })],
    shockBySymbol: new Map([['BTCUSDT', shock]]),
    heldSymbols: new Set(['SOLUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map([
      ['BTCUSDT', coolingUntil],
      ['NEWUSDT', coolingUntil],
    ]),
    nowMs: now,
  });
  assert.equal(btcWake?.kind, 'btc_shock');
  assert.equal(btcWake?.symbol, 'BTCUSDT');

  // 3) 反向守卫：新开仓类唤醒（breakout_ignition）仍必须严守 35m 冷却期
  const cooledEntry = evaluateAnomalyCandidates({
    candidates: [makeCandidate({ symbol: 'NEWUSDT', score: 90, wallBlocked: false })],
    shockBySymbol: new Map(),
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map([['NEWUSDT', coolingUntil]]),
    nowMs: now,
  });
  assert.equal(cooledEntry, null, '35m 冷却仍应拦截新开仓类唤醒，仅紧急急变保护解耦');
});

test('★★★ #153 P1 #7：detectBarShock 与 scanManagedAnomaly 支持未收盘实时盘中急拉/急砸脉冲（不等待 15m 收盘）', async () => {
  // 已收盘的 30 根 K 线全部平稳横盘
  const calmClosed = makeFlatBars(30, 100, 0.004);
  const lastClosed = calmClosed[calmClosed.length - 1]!;
  assert.equal(detectBarShock(calmClosed, 'SOLUSDT')?.shocked, false);

  // 场景 A：传入交易所最新未收盘 15m K 线（openTime 晚于 lastClosed），盘中突发急砸 -3.1% → 立即检出
  const unclosedSpikeBar: Kline = {
    ...lastClosed,
    openTime: lastClosed.openTime + 15 * 60_000,
    closeTime: lastClosed.closeTime + 15 * 60_000,
    open: lastClosed.close,
    high: lastClosed.close * 1.001,
    low: lastClosed.close * 0.968,
    close: lastClosed.close * 0.969,
  };
  const liveBarShock = detectBarShock(calmClosed, 'SOLUSDT', { liveBar: unclosedSpikeBar });
  assert.equal(liveBarShock?.shocked, true);
  assert.equal(liveBarShock?.direction, 'down');

  // 场景 B：即使无 market.klines，仅靠实时 row.price 突发跃变 +2.8% 也必须实时合成盘中急拉检出
  const livePriceShock = detectBarShock(calmClosed, 'SOLUSDT', {
    livePrice: lastClosed.close * 1.028,
  });
  assert.equal(livePriceShock?.shocked, true);
  assert.equal(livePriceShock?.direction, 'up');

  // 场景 C：端到端 scanManagedAnomaly（含 suppressEntryWakes 节流短路路径），通过 market.klines('BTCUSDT','15m',2) 抓到未收盘 BTC 急砸
  const btcClosed = makeFlatBars(30, 90_000, 0.003);
  const btcLast = btcClosed[btcClosed.length - 1]!;
  const btcLiveUnclosed: Kline = {
    ...btcLast,
    openTime: btcLast.openTime + 15 * 60_000,
    closeTime: btcLast.closeTime + 15 * 60_000,
    open: btcLast.close,
    high: btcLast.close,
    low: btcLast.close * 0.978,
    close: btcLast.close * 0.98,
  };
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  const now = btcLast.closeTime + 5 * 60_000;
  const trigger = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [],
      getKlines: async () => btcClosed,
    } as unknown as MarketDataService,
    market: {
      klines: async (sym: string, tf: string, limit: number) =>
        sym === 'BTCUSDT' && tf === '15m' && limit === 2 ? [btcLast, btcLiveUnclosed] : [],
    } as unknown as MarketPort,
    heldSymbols: [],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    lastEntryWakeAtMs: now - 60_000,
    nowMs: now,
  });
  assert.equal(trigger?.kind, 'btc_shock');
  assert.equal(trigger?.symbol, 'BTCUSDT');
});

test('★★★ #153 P1 #8 & P2 #11：缺行情 note_price_trigger 绝不旁路 AI500 门禁，且 OI 配额排除已持仓/冷却/警告标的', async () => {
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  const now = Date.UTC(2026, 11, 2, 10, 0, 0);

  // 1) P1 #8：requireCandidateForNoteMatch 开启时，缺行情标的（cand===undefined）绝不允许绕过 >=65/非贴墙门禁误唤醒
  const gatedWithoutCand = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map(),
    noteMatches: [
      {
        note: {
          id: 9,
          traderId: 1,
          symbol: 'MISSUSDT',
          note: '突破 10 做多',
          triggerCondition: '突破 10',
          bias: 'long',
          confidence: 85,
          counterexamples: 0,
          effectiveWeight: 1,
          lastSeenInPoolAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 86_400_000).toISOString(),
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
        trigger: { kind: 'break_above', low: 10, high: 10, label: '突破 10' },
        currentPrice: 10.05,
        barLow: 9.95,
        barHigh: 10.08,
        reason: '观察笔记触发：MISSUSDT 突破 10',
      },
    ],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    requireCandidateForNoteMatch: true,
    nowMs: now,
  });
  assert.equal(gatedWithoutCand, null);

  // end-to-end scanManagedAnomaly：笔记标的 MISSUSDT 无 K 线导致 cand 无法算出时，不得跳过门禁触发 note_price_trigger
  const btcCalm = makeFlatBars(60, 95_000, 0.003);
  const resNoKlines = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 2_000_000_000, changePercent24h: 0.1, high24h: 95_500, low24h: 94_500, fundingRate: 0.0001, openInterestUsd: 3_000_000_000 },
        { symbol: 'MISSUSDT', price: 10.05, quoteVolume24h: 50_000_000, changePercent24h: 2.0, high24h: 10.2, low24h: 9.8, fundingRate: 0.0001, openInterestUsd: 20_000_000 },
      ] as unknown as RadarUniverseRow[],
      getKlines: async (sym: string) => (sym === 'BTCUSDT' ? btcCalm : []),
    } as unknown as MarketDataService,
    heldSymbols: [],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    activeNotes: [
      {
        id: 10,
        traderId: 1,
        symbol: 'MISSUSDT',
        note: '突破 10 做多',
        triggerCondition: '突破 10.00',
        bias: 'long',
        confidence: 85,
        counterexamples: 0,
        effectiveWeight: 1,
        lastSeenInPoolAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 86_400_000).toISOString(),
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      },
    ],
    nowMs: now,
  });
  assert.equal(resNoKlines, null, 'scanManagedAnomaly 在笔记标的缺少 K 线无法评分时不得旁路门禁触发唤醒');

  // 2) P2 #11：验证 6 个高分但不符合新开仓条件的冷却标的不会挤占 OI 配额，真正候补 ACTIONUSDT 能分到 OI 补拉
  const makeBullishStepBars = (count: number, endPrice: number, stepMs: number): Kline[] => {
    const out: Kline[] = [];
    const startPrice = endPrice * 0.88;
    for (let i = 0; i < count; i += 1) {
      const frac = i / Math.max(1, count - 1);
      const isLast = i === count - 1;
      const open = isLast ? endPrice * 0.992 : startPrice + (endPrice * 0.995 - startPrice) * frac;
      const close = isLast ? endPrice : open * 1.0025;
      const high = Math.max(open, close) * 1.003;
      const low = Math.min(open, close) * 0.997;
      const volume = isLast ? 2400 : 1000;
      const t = now - (count - i) * stepMs;
      out.push({
        openTime: t,
        closeTime: t + stepMs - 1,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume: volume * close,
        trades: 60,
        takerBuyBase: volume * 0.64,
        takerBuyQuote: volume * close * 0.64,
      });
    }
    return out;
  };
  const trendBars15 = makeBullishStepBars(80, 3.16, 15 * 60_000);
  const trendBars4h = makeBullishStepBars(40, 3.16, 4 * 3600_000);
  const lastTrendPrice = 3.16;
  const cooledSyms = Array.from({ length: 6 }, (_, i) => `COOL${i}USDT`);
  const oiFetchedFor: string[] = [];
  await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 8_000_000_000, changePercent24h: 0.2, high24h: 95_400, low24h: 94_600, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
        ...cooledSyms.map((sym, idx) => ({
          symbol: sym,
          price: lastTrendPrice,
          quoteVolume24h: 500_000_000 - idx * 10_000_000,
          changePercent24h: 8.5,
          high24h: 3.2,
          low24h: 2.85,
          fundingRate: -0.0001,
          openInterestUsd: 80_000_000,
        })),
        {
          symbol: 'ACTIONUSDT',
          price: lastTrendPrice,
          quoteVolume24h: 120_000_000,
          changePercent24h: 8.5,
          high24h: 3.2,
          low24h: 2.85,
          fundingRate: -0.0001,
          openInterestUsd: 40_000_000,
        },
      ] as unknown as RadarUniverseRow[],
      getKlines: async (sym: string, tf: string) => {
        if (sym === 'BTCUSDT') return makeFlatBars(80, 95_000, 0.003);
        return tf === '4h' ? trendBars4h : trendBars15;
      },
    } as unknown as MarketDataService,
    market: {
      openInterestHist: async (sym: string) => {
        oiFetchedFor.push(sym);
        return [];
      },
    } as unknown as MarketPort,
    heldSymbols: [],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(cooledSyms.map((s) => [s, now + 20 * 60_000])),
    nowMs: now,
  });
  assert.ok(!cooledSyms.some((s) => oiFetchedFor.includes(s)), '处于冷却中的标的不得浪费 Top-6 OI 配额');
  assert.ok(oiFetchedFor.includes('ACTIONUSDT'), `真正可开仓候补 ACTIONUSDT 必须拿到 OI 补拉，实际=${oiFetchedFor.join(',')}`);
});

test('★★★ 实盘巡检防刷屏守卫：同一根 15m 急变 K 线仅唤醒 1 次（防 4 连重复唤醒），仅烈度再扩 ≥+1.0×ATR 或新 K 线放行', () => {
  const barT0 = 1_796_370_000_000;
  const barT1 = barT0 + 15 * 60_000;
  const now = barT0 + 8 * 60_000;

  const baseShock: BarShockResult = {
    shocked: true,
    multiple: 2.3,
    movePct: 1.58,
    rangePct: 3.13,
    direction: 'up',
    barOpenTime: barT0,
  };

  // 1) 首次遇到该根 K 线 → 立即唤醒并带回 shockBarOpenTime
  const first = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map([['BTCUSDT', baseShock]]),
    heldSymbols: new Set(['BTCUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    handledShockBySymbol: new Map(),
    nowMs: now,
  });
  assert.equal(first?.kind, 'position_shock');
  assert.equal(first?.shockBarOpenTime, barT0);
  assert.equal(first?.shockMultiple, 2.3);

  const handled = new Map([['BTCUSDT', { barOpenTime: barT0, multiple: 2.3 }]]);

  // 2) 6 分钟后仍扫到同一根 15m K 线（或收盘回退同一根 barT0），烈度未显著扩大 → 必须抑制，不再连环轰炸 LLM
  const dupSameBar = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map([['BTCUSDT', { ...baseShock, multiple: 2.4 }]]),
    heldSymbols: new Set(['BTCUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    handledShockBySymbol: handled,
    nowMs: now + 6 * 60_000,
  });
  assert.equal(dupSameBar, null, '同一根 15m 异动 K 线已唤醒过且未剧烈恶化时必须抑制重复唤醒');

  // 3) 同一根 K 线盘中剧烈恶化（+1.0×ATR 以上，如 2.3 → 3.4）→ 仍必须立即二次紧急护盘
  const escalated = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map([['BTCUSDT', { ...baseShock, multiple: 3.4 }]]),
    heldSymbols: new Set(['BTCUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    handledShockBySymbol: handled,
    nowMs: now + 6 * 60_000,
  });
  assert.equal(escalated?.kind, 'position_shock', '同一根 K 线冲击剧烈扩大 ≥ +1.0×ATR 时必须允许二次紧急保护');

  // 4) 下一根全新 15m K 线（barT1 > barT0）再次突发急变 → 必须正常唤醒
  const nextBar = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map([['BTCUSDT', { ...baseShock, barOpenTime: barT1, multiple: 2.1 }]]),
    heldSymbols: new Set(['BTCUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    handledShockBySymbol: handled,
    nowMs: barT1 + 3 * 60_000,
  });
  assert.equal(nextBar?.kind, 'position_shock', '全新 15m K 线的急变必须正常唤醒');
  assert.equal(nextBar?.shockBarOpenTime, barT1);
});

test('★★★ 线上回归（ICNTUSDT 同 K 线重复轰炸）：已处理的 position_shock 绝不在笔记分支重复唤醒且正常放行 note_price_trigger', async () => {
  const now = Date.UTC(2026, 11, 19, 8, 12, 0);
  const cfg = unboundedAiManagedConfig('aggressive');
  cfg.coinSource.sourceType = 'coinpool';
  cfg.riskControl.maxPositions = 2;

  const btcFlat = makeFlatBars(80, 95_000, 0.003);
  const icntBars15 = makeFlatBars(80, 1.0, 0.004);
  const lastIcnt = icntBars15[icntBars15.length - 1]!;
  // 构造明确急拉的 15m K 线（≥ 2.0×ATR 且 ≥ 2.0%）
  icntBars15[icntBars15.length - 1] = {
    ...lastIcnt,
    close: lastIcnt.open * 1.032,
    high: lastIcnt.open * 1.035,
    low: lastIcnt.open * 0.998,
  };
  const shockedBarOpenTime = lastIcnt.openTime;

  const makeBullishTrendBars = (count: number, endPrice: number, stepMs: number): Kline[] => {
    const out: Kline[] = [];
    const startPrice = endPrice * 0.88;
    for (let i = 0; i < count; i += 1) {
      const frac = i / Math.max(1, count - 1);
      const isLast = i === count - 1;
      const open = isLast ? endPrice * 0.992 : startPrice + (endPrice * 0.995 - startPrice) * frac;
      const close = isLast ? endPrice : open * 1.0025;
      const high = Math.max(open, close) * 1.003;
      const low = Math.min(open, close) * 0.997;
      const volume = isLast ? 2400 : 1000;
      const t = now - (count - i) * stepMs;
      out.push({
        openTime: t,
        closeTime: t + stepMs - 1,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume: volume * close,
        trades: 60,
        takerBuyBase: volume * 0.64,
        takerBuyQuote: volume * close * 0.64,
      });
    }
    return out;
  };
  const suiBars15 = makeBullishTrendBars(80, 3.16, 15 * 60_000);
  const suiBars4h = makeBullishTrendBars(40, 3.16, 4 * 3600_000);

  const noteObj: ManagedNote = {
    id: 901,
    traderId: 1,
    symbol: 'SUIUSDT',
    note: '回踩价值区突破 3.15 关注做多',
    triggerCondition: '突破 3.15 确认做多',
    bias: 'long',
    confidence: 84,
    counterexamples: 0,
    effectiveWeight: 1,
    lastSeenInPoolAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600_000).toISOString(),
    createdAt: new Date(now - 600_000).toISOString(),
    updatedAt: new Date(now - 600_000).toISOString(),
  };

  const marketDataStub = {
    getUniverseOverview: async () => [
      { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 8_000_000_000, changePercent24h: 0.2, high24h: 95_400, low24h: 94_600, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
      { symbol: 'ICNTUSDT', price: lastIcnt.open * 1.032, quoteVolume24h: 60_000_000, changePercent24h: 3.2, high24h: lastIcnt.open * 1.035, low24h: lastIcnt.open * 0.998, fundingRate: 0.0001, openInterestUsd: 20_000_000 },
      { symbol: 'SUIUSDT', price: 3.16, quoteVolume24h: 120_000_000, changePercent24h: 8.5, high24h: 3.2, low24h: 2.85, fundingRate: -0.0001, openInterestUsd: 40_000_000 },
    ],
    getKlines: async (sym: string, tf: string) => {
      if (sym === 'BTCUSDT') return btcFlat;
      if (sym === 'ICNTUSDT') return icntBars15;
      if (sym === 'SUIUSDT') return tf === '4h' ? suiBars4h : suiBars15;
      return makeFlatBars(80, 10, 0.003);
    },
  } as unknown as MarketDataService;

  const firstShockWake = await scanManagedAnomaly({
    config: cfg,
    marketData: marketDataStub,
    heldSymbols: ['ICNTUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    handledShockBySymbol: new Map(),
    activeNotes: [noteObj],
    nowMs: now,
  });
  assert.equal(firstShockWake?.kind, 'position_shock', '前提：未处理时 ICNTUSDT 急拉必须首先触发 position_shock');
  assert.equal(firstShockWake?.symbol, 'ICNTUSDT');

  const wake = await scanManagedAnomaly({
    config: cfg,
    marketData: marketDataStub,
    heldSymbols: ['ICNTUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    handledShockBySymbol: new Map([['ICNTUSDT', { barOpenTime: shockedBarOpenTime, multiple: firstShockWake?.shockMultiple ?? 7.5 }]]),
    activeNotes: [noteObj],
    nowMs: now,
  });

  assert.equal(wake?.kind, 'note_price_trigger', '已处理的 position_shock 绝不可在笔记分支绕过去重重复唤醒并饿死 note_price_trigger');
  assert.equal(wake?.symbol, 'SUIUSDT');
});

test('★★★ 线上回归（POWER 68 / STRK 71 / SKYAI 69）：观察笔记唤醒与 Switch B 及同向连亏冷却 1:1 对齐，杜绝无效空转', () => {
  const now = Date.UTC(2026, 11, 12, 8, 12, 0);
  const makeShortNoteMatch = (symbol: string) => ({
    note: {
      id: 301,
      traderId: 21,
      symbol,
      note: '破位看空',
      triggerCondition: '跌破关键位',
      bias: 'short' as const,
      confidence: 70,
      counterexamples: 0,
      effectiveWeight: 1,
      lastSeenInPoolAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 86_400_000).toISOString(),
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    },
    trigger: { kind: 'break_below' as const, low: 0.0477, high: 0.0477, label: '跌破 0.0477' },
    currentPrice: 0.0475,
    barLow: 0.0474,
    barHigh: 0.048,
    reason: `观察笔记触发：${symbol} 向下跌破 0.0477（现价 0.0475）`,
  });

  // 1) 未达 strongThreshold(76) 且非可执行原型达标（POWER 68 / STRK 71 / SKYAI 69）必须静默拦截，绝不唤醒 LLM
  const subStrongBlocked = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({ symbol: 'POWERUSDT', score: 68, bias: 'short', archetype: 'pullback', qualified: false }),
      makeCandidate({ symbol: 'STRKUSDT', score: 71, bias: 'short', archetype: 'none', qualified: false }),
      makeCandidate({ symbol: 'SKYAIUSDT', score: 69, bias: 'short', archetype: 'none', qualified: false }),
      makeCandidate({ symbol: 'COMPUSDT', score: 72, bias: 'short', archetype: 'compression', qualified: true }),
    ],
    shockBySymbol: new Map(),
    noteMatches: [
      makeShortNoteMatch('POWERUSDT'),
      makeShortNoteMatch('STRKUSDT'),
      makeShortNoteMatch('SKYAIUSDT'),
      makeShortNoteMatch('COMPUSDT'),
    ],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    strongThreshold: 76,
    requireTradableNote: true,
    nowMs: now,
  });
  assert.equal(
    subStrongBlocked,
    null,
    'POWER 68 / STRK 71 / SKYAI 69 (<76 且未达标) 与低分 compression 绝不得触发 note_price_trigger 唤醒',
  );

  // 2) 可执行原型真正达标（如 FIGHTUSDT 64分 squeeze qualified=true）或总分 ≥ strongThreshold(76) 时必须正常放行
  const qualifiedSqueezeWake = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({ symbol: 'FIGHTUSDT', score: 64, bias: 'short', archetype: 'squeeze', qualified: true }),
    ],
    shockBySymbol: new Map(),
    noteMatches: [makeShortNoteMatch('FIGHTUSDT')],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    strongThreshold: 76,
    requireTradableNote: true,
    nowMs: now,
  });
  assert.equal(qualifiedSqueezeWake?.kind, 'note_price_trigger');
  assert.equal(qualifiedSqueezeWake?.symbol, 'FIGHTUSDT');

  const strongNoteWake = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({ symbol: 'POWERUSDT', score: 76, bias: 'short', archetype: 'none', qualified: false }),
    ],
    shockBySymbol: new Map(),
    noteMatches: [makeShortNoteMatch('POWERUSDT')],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    strongThreshold: 76,
    requireTradableNote: true,
    nowMs: now,
  });
  assert.equal(strongNoteWake?.kind, 'note_price_trigger');
  assert.equal(strongNoteWake?.symbol, 'POWERUSDT');

  // 3) 空头处于 2h 同向连亏冷却时：屏蔽空头笔记与空头新起爆，但绝不屏蔽多头机会与 BTC/持仓急变保护
  const shortCooledBlocked = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({ symbol: 'POWERUSDT', score: 86, bias: 'short', archetype: 'ignition', qualified: true }),
    ],
    shockBySymbol: new Map(),
    noteMatches: [makeShortNoteMatch('POWERUSDT')],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    strongThreshold: 76,
    requireTradableNote: true,
    cooledDirections: new Set(['short']),
    nowMs: now,
  });
  assert.equal(shortCooledBlocked, null, '空头处于同向连亏冷却期时不得唤醒空头笔记或空头起爆');

  const oppositeLongStillWakes = evaluateAnomalyCandidates({
    candidates: [
      makeCandidate({ symbol: 'POWERUSDT', score: 86, bias: 'short', archetype: 'ignition', qualified: true }),
      makeCandidate({ symbol: 'SOLUSDT', score: 84, bias: 'long', archetype: 'ignition', qualified: true }),
    ],
    shockBySymbol: new Map(),
    noteMatches: [makeShortNoteMatch('POWERUSDT')],
    heldSymbols: new Set(),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    strongThreshold: 76,
    requireTradableNote: true,
    cooledDirections: new Set(['short']),
    nowMs: now,
  });
  assert.equal(oppositeLongStillWakes?.kind, 'breakout_ignition');
  assert.equal(oppositeLongStillWakes?.symbol, 'SOLUSDT');

  const btcShockIgnoresDirCooldown = evaluateAnomalyCandidates({
    candidates: [],
    shockBySymbol: new Map([
      ['BTCUSDT', { shocked: true, multiple: 2.9, movePct: -2.1, rangePct: 2.6, direction: 'down' as const }],
    ]),
    heldSymbols: new Set(['POWERUSDT']),
    pendingSymbols: new Set(),
    cooldownUntilBySymbol: new Map(),
    cooledDirections: new Set(['long', 'short']),
    nowMs: now,
  });
  assert.equal(btcShockIgnoresDirCooldown?.kind, 'btc_shock', '方向冷却绝不得屏蔽大盘 BTC 急变保护');
});

test('★★★ 线上回归（22:09 ETH持仓 + range_chop ER<0.25）：低效震荡限 1 仓且已占 1 槽时屏蔽新开仓唤醒，绝不拦截持仓急变保护', async () => {
  const now = Date.UTC(2026, 11, 12, 14, 10, 0);
  const cfg = defaultStrategyConfig();
  cfg.coinSource.sourceType = 'coinpool';
  cfg.riskControl.maxPositions = 2;

  // 构造 60 根低效拉锯震荡 BTC 4h K 线（range_chop 且 ER < 0.25）
  const btcChop4h: Kline[] = [];
  for (let i = 0; i < 60; i += 1) {
    const t = now - (60 - i) * 4 * 3600_000;
    const base = 47_600 + (i % 2 === 0 ? 180 : -180);
    const close = 47_600 + (i % 2 === 0 ? -150 : 150);
    btcChop4h.push({
      openTime: t,
      closeTime: t + 4 * 3600_000 - 1,
      open: base,
      high: Math.max(base, close) + 90,
      low: Math.min(base, close) - 90,
      close,
      volume: 1000,
      quoteVolume: 47_600_000,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: 23_800_000,
    });
  }
  const btcCalm15 = makeFlatBars(80, 47_900, 0.002);
  const ethCalm15 = makeFlatBars(80, 1470, 0.002);
  const btcNote = {
    id: 401,
    traderId: 21,
    symbol: 'BTCUSDT',
    note: '突破 47600 看多',
    triggerCondition: '向上突破 47600',
    bias: 'long' as const,
    confidence: 80,
    counterexamples: 0,
    effectiveWeight: 1,
    lastSeenInPoolAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 86_400_000).toISOString(),
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };

  let oiCalls = 0;
  // 1) 已持有 1 仓 ETHUSDT + BTC 4h 低效震荡 → 即使 BTC 笔记触发也不得唤醒 LLM
  const blockedInChop = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 47_904, quoteVolume24h: 8_000_000_000, changePercent24h: 2.5, high24h: 48_000, low24h: 46_800, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
        { symbol: 'ETHUSDT', price: 1472, quoteVolume24h: 4_000_000_000, changePercent24h: 2.0, high24h: 1480, low24h: 1430, fundingRate: 0.0001, openInterestUsd: 2_000_000_000 },
      ],
      getKlines: async (sym: string, tf: string) => {
        if (sym === 'BTCUSDT') return tf === '4h' ? btcChop4h : btcCalm15;
        return ethCalm15;
      },
    } as unknown as MarketDataService,
    market: {
      openInterestHist: async () => {
        oiCalls += 1;
        return [];
      },
    } as unknown as MarketPort,
    heldSymbols: ['ETHUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    activeNotes: [btcNote],
    nowMs: now,
  });
  assert.equal(blockedInChop, null, 'BTC 4h 低效震荡临时限 1 仓且已持 1 仓时，必须静默跳过新开仓类唤醒');
  assert.equal(oiCalls, 0, '低效震荡 1/1 满槽短路时不得浪费山寨 OI 查询');

  // 2) 同样处于 range_chop + 已持 1 仓 ETHUSDT，但持仓 ETH 突发急砸 → 紧急保护仍必须立即唤醒
  const ethShock15 = makeFlatBars(80, 1470, 0.003);
  const lastEth = ethShock15[ethShock15.length - 1]!;
  ethShock15[ethShock15.length - 1] = {
    ...lastEth,
    close: lastEth.open * 0.975,
    low: lastEth.open * 0.972,
  };
  const posShockStillWakes = await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 47_904, quoteVolume24h: 8_000_000_000, changePercent24h: 2.5, high24h: 48_000, low24h: 46_800, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
        { symbol: 'ETHUSDT', price: lastEth.open * 0.975, quoteVolume24h: 4_000_000_000, changePercent24h: -2.0, high24h: 1480, low24h: 1420, fundingRate: 0.0001, openInterestUsd: 2_000_000_000 },
      ],
      getKlines: async (sym: string, tf: string) => {
        if (sym === 'BTCUSDT') return tf === '4h' ? btcChop4h : btcCalm15;
        return ethShock15;
      },
    } as unknown as MarketDataService,
    heldSymbols: ['ETHUSDT'],
    pendingSymbols: [],
    cooldownUntilBySymbol: new Map(),
    activeNotes: [btcNote],
    nowMs: now,
  });
  assert.equal(posShockStillWakes?.kind, 'position_shock', '低效震荡限 1 仓绝不得屏蔽持仓急变保护唤醒');
  assert.equal(posShockStillWakes?.symbol, 'ETHUSDT');
});

test('★★★ 进取档异动雷达保本奖励槽：2/2 持仓但 freeRolledCount=1 时不提前满槽短路（允许扫第 3 槽新机会）', async () => {
  const now = Date.UTC(2026, 11, 19, 5, 0, 0);
  const cfg = defaultStrategyConfig();
  cfg.managedRiskProfile = 'aggressive';
  cfg.coinSource.sourceType = 'coinpool';
  cfg.riskControl.maxPositions = 2;
  cfg.riskControl.btcEthMaxLeverage = 30;
  cfg.riskControl.altcoinMaxLeverage = 15;
  let altCalls = 0;
  const btcCalm15 = makeFlatBars(80, 95_000, 0.002);
  const altCalm15 = makeFlatBars(80, 10, 0.002);

  await scanManagedAnomaly({
    config: cfg,
    marketData: {
      getUniverseOverview: async () => [
        { symbol: 'BTCUSDT', price: 95_000, quoteVolume24h: 8_000_000_000, changePercent24h: 1.0, high24h: 96_000, low24h: 94_000, fundingRate: 0.0001, openInterestUsd: 5_000_000_000 },
        { symbol: 'SOLUSDT', price: 150, quoteVolume24h: 2_000_000_000, changePercent24h: 3.0, high24h: 155, low24h: 145, fundingRate: 0.0001, openInterestUsd: 1_000_000_000 },
        { symbol: 'STRKUSDT', price: 0.5, quoteVolume24h: 100_000_000, changePercent24h: 4.0, high24h: 0.52, low24h: 0.48, fundingRate: 0.0001, openInterestUsd: 50_000_000 },
        { symbol: 'MMTUSDT', price: 10, quoteVolume24h: 100_000_000, changePercent24h: 6.0, high24h: 10.5, low24h: 9.5, fundingRate: 0.0001, openInterestUsd: 50_000_000 },
      ],
      getKlines: async (sym: string, tf: string) => {
        if (sym === 'MMTUSDT') altCalls += 1;
        if (sym === 'BTCUSDT') return tf === '4h' ? btcCalm15 : btcCalm15;
        return altCalm15;
      },
    } as unknown as MarketDataService,
    heldSymbols: ['SOLUSDT', 'STRKUSDT'],
    pendingSymbols: [],
    freeRolledCount: 1,
    cooldownUntilBySymbol: new Map(),
    nowMs: now,
  });
  assert.ok(altCalls > 0, '进取档有 1 仓已保本时，应解锁第 3 奖励槽并继续扫描新机会');
});
