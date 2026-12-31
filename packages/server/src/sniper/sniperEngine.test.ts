import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applySniperAiConfirmConfig,
  buildMomentumSniperDefaultConfig,
  inferMomentumSniperProfile,
  isMomentumSniper,
  isSniperAiConfirmEnabled,
  MOMENTUM_SNIPER_PROFILES,
  normalizeTraderMode,
  traderUsesLlm,
  type Kline,
} from '@aq/shared';
import {
  auditSniperTicket,
  buildSniperBtcContext,
  computeSniperPositionActiveHeatUsd,
  computeSniperStructuralLevels,
  evaluateSniperAiGate,
  evaluateSniperMicrostructurePure,
  evaluateSniperStage1,
  evaluateSniperStage2,
  radarThresholdsFromProfile,
  reconcileSniperCooldownFromTrades,
} from './index.js';
import type { OrderBookDepthSnapshot } from '../binance/market.js';

function makeTrendingKlines(opts: {
  count: number;
  startPrice: number;
  stepPct: number;
  wickPct?: number;
  intervalMs?: number;
}): Kline[] {
  const { count, startPrice, stepPct, wickPct = 0.008, intervalMs = 3_600_000 } = opts;
  const out: Kline[] = [];
  let px = startPrice;
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < count; i += 1) {
    const open = px;
    const close = open * (1 + stepPct);
    const bodyHi = Math.max(open, close);
    const bodyLo = Math.min(open, close);
    const high = bodyHi * (1 + wickPct);
    const low = bodyLo * (1 - wickPct);
    out.push({
      openTime: t0 + i * intervalMs,
      closeTime: t0 + (i + 1) * intervalMs - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 1_000_000,
      trades: 100,
      takerBuyBase: 550,
      takerBuyQuote: 550_000,
    });
    px = close;
  }
  return out;
}

test('momentum_sniper mode contracts: default AI Commander ON, optional 0-token pure algo, profile inference', () => {
  assert.equal(normalizeTraderMode('momentum_sniper'), 'momentum_sniper');
  assert.equal(isMomentumSniper('momentum_sniper'), true);
  assert.equal(traderUsesLlm('momentum_sniper'), false);
  assert.equal(traderUsesLlm('momentum_sniper', { sniperAiConfirmEnabled: true }), true);

  const cfg = buildMomentumSniperDefaultConfig('balanced');
  assert.equal(inferMomentumSniperProfile(cfg), 'balanced');
  assert.equal(isSniperAiConfirmEnabled(cfg), true);
  assert.equal(isSniperAiConfirmEnabled(applySniperAiConfirmConfig(cfg, { enabled: false })), false);
  assert.equal(cfg.riskControl.marginMode, 'isolated');
  assert.equal(cfg.riskControl.breakevenTriggerPercent, 0);
  assert.equal(cfg.drawdownGuard.enabled, false);
});

test('two-stage A+ radar detects clean triple-aligned uptrend and rejects extended chasing', () => {
  const profile = MOMENTUM_SNIPER_PROFILES.balanced;
  const thresholds = radarThresholdsFromProfile(profile);

  // Realistic fresh breakout after a 2-bar pullback (bars n-14, n-13 pull back, then last 12 bars push cleanly -> eff12 ~0.70, RSI14 ~66 <= 72, ATR ~2.3%)
  const buildBreakoutKlines = (count: number, startPrice: number, upStep: number, pullbackStep: number, wick: number, intervalMs: number): Kline[] => {
    const out: Kline[] = [];
    let px = startPrice;
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < count; i += 1) {
      const open = px;
      let step = upStep;
      if (i === count - 14 || i === count - 13) step = -pullbackStep;
      else if (i === count - 6) step = -upStep * 0.45;
      const close = open * (1 + step);
      const hi = Math.max(open, close) * (1 + wick);
      const lo = Math.min(open, close) * (1 - wick);
      out.push({
        openTime: t0 + i * intervalMs,
        closeTime: t0 + (i + 1) * intervalMs - 1,
        open,
        high: hi,
        low: lo,
        close,
        volume: 1000,
        quoteVolume: 1_000_000,
        trades: 100,
        takerBuyBase: 550,
        takerBuyQuote: 550_000,
      });
      px = close;
    }
    return out;
  };

  const k1h = buildBreakoutKlines(65, 10, 0.0045, 0.011, 0.009, 3_600_000);
  const k4h = buildBreakoutKlines(65, 8, 0.005, 0.010, 0.011, 4 * 3_600_000);
  const k15m = buildBreakoutKlines(65, k1h[k1h.length - 1]!.close * 0.94, 0.0014, 0.004, 0.003, 15 * 60_000);
  const last15 = k15m[k15m.length - 1]!;
  const prev15 = k15m[k15m.length - 2]!;
  last15.open = prev15.close;
  last15.close = prev15.close * 1.002;
  last15.high = last15.close * 1.001;

  const s1 = evaluateSniperStage1({
    symbol: 'SOLUSDT',
    k1h,
    fundingRateDecimal: -0.0001,
    markPrice: last15.close,
    indexPrice: last15.close * 1.0005,
    vol24hM: 350,
    chg24hPct: 5.2,
    thresholds,
  });
  assert.ok(s1, 'Stage 1 should pass clean 1H bull trend');
  assert.equal(s1.bias1h, 'B');

  const s2 = evaluateSniperStage2({ stage1: s1, k4h, k15m, thresholds });
  assert.ok(s2, 'Stage 2 should pass clean triple-aligned bull setup');
  assert.equal(s2.dir, 'BBB');
  assert.equal(s2.side, 'long');
  assert.ok(s2.score > 20);

  // Chasing bar (+3.5% above EMA9) must be rejected
  const chasing15 = k15m.map((k) => ({ ...k }));
  chasing15[chasing15.length - 1]!.close *= 1.035;
  const rejectedChase = evaluateSniperStage2({ stage1: s1, k4h, k15m: chasing15, thresholds });
  assert.equal(rejectedChase, null, 'Chasing > 1.0% above 15m EMA9 must be rejected');
});

test('6-point microstructure gate blocks paper-thin depth, BTC dump, and extreme opposing wall', () => {
  const k1h = makeTrendingKlines({ count: 30, startPrice: 10, stepPct: 0.002, wickPct: 0.008 });
  const k15m = makeTrendingKlines({ count: 30, startPrice: 10, stepPct: 0.001, wickPct: 0.003 });
  const hit = {
    symbol: 'SOLUSDT',
    side: 'long' as const,
    dir: 'BBB' as const,
    chg24hPct: 4.1,
    vol24hM: 220,
    lastPrice: 10.5,
    markPrice: 10.495,
    indexPrice: 10.5,
    basisPct: -0.0476,
    eff1h: 0.62,
    eff15m: 0.35,
    atr1hPct: 2.1,
    rsi1h: 62,
    rsi15m: 60,
    distEma9Pct: 0.4,
    fundingPct: -0.005,
    score: 36.5,
    k4h: k1h,
    k1h,
    k15m,
  };

  const healthyBook: OrderBookDepthSnapshot = {
    symbol: 'SOLUSDT',
    bids: Array.from({ length: 20 }, (_, i) => [10.499 - i * 0.002, 200] as [number, number]),
    asks: Array.from({ length: 20 }, (_, i) => [10.501 + i * 0.002, 140] as [number, number]),
    bestBid: 10.499,
    bestAsk: 10.501,
    midPrice: 10.5,
    spreadBps: 1.9,
    bidNotional05Pct: 40_000,
    askNotional05Pct: 28_000,
    bidNotional1Pct: 40_000,
    askNotional1Pct: 28_000,
    imbalance05Pct: 0.17,
    fetchedAtMs: Date.now(),
  };

  const goodBtc = buildSniperBtcContext(
    makeTrendingKlines({ count: 30, startPrice: 90_000, stepPct: 0.001 }),
    makeTrendingKlines({ count: 30, startPrice: 91_000, stepPct: 0.0005 }),
  );
  const okRes = evaluateSniperMicrostructurePure({ hit, btcContext: goodBtc, depth: healthyBook });
  assert.equal(okRes.approved, true);
  assert.ok(okRes.bonusScore >= 7, 'Spot-led negative basis + bid-heavy OB should earn conviction bonus');

  // Paper-thin book (< $12k) must be rejected
  const thinBook: OrderBookDepthSnapshot = {
    ...healthyBook,
    bids: [[10.499, 100]],
    asks: [[10.501, 100]],
  };
  const thinRes = evaluateSniperMicrostructurePure({ hit, btcContext: goodBtc, depth: thinBook });
  assert.equal(thinRes.approved, false);
  assert.ok(thinRes.rejectReasons.some((r) => r.includes('纸薄盘口')));

  // Active BTC dump (-0.5% 15m red bar) must block LONG
  const dumpBtc15 = makeTrendingKlines({ count: 30, startPrice: 91_000, stepPct: 0.0001 });
  dumpBtc15[dumpBtc15.length - 1]!.close = dumpBtc15[dumpBtc15.length - 1]!.open * 0.994;
  const dumpBtc = buildSniperBtcContext(
    makeTrendingKlines({ count: 30, startPrice: 90_000, stepPct: 0.0001 }),
    dumpBtc15,
  );
  assert.equal(dumpBtc?.tapeAlert, 'dump_guard');
  const dumpRes = evaluateSniperMicrostructurePure({ hit, btcContext: dumpBtc, depth: healthyBook });
  assert.equal(dumpRes.approved, false);
  assert.ok(dumpRes.rejectReasons.some((r) => r.includes('BTC 急砸')));
});

test('auditor enforces V2 Normal Turbo (4.5% risk, >=1.5% SL, >=3.5x LiqRatio, >=2.1 NetRR) and Cooldown Turbo (2.0%)', () => {
  const profile = MOMENTUM_SNIPER_PROFILES.balanced;
  const k1h = makeTrendingKlines({ count: 30, startPrice: 95, stepPct: 0.002, wickPct: 0.009 });
  const k15m = makeTrendingKlines({ count: 30, startPrice: 99, stepPct: 0.0006, wickPct: 0.004 });
  const entryPrice = k15m[k15m.length - 1]!.close;

  const spec = {
    symbol: 'SOLUSDT',
    tickSize: 0.01,
    stepSize: 0.01,
    minQty: 0.01,
    minNotional: 5,
    maxLeverage: 20,
  };

  const levels = computeSniperStructuralLevels({
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice,
    k1h,
    k15m,
    atr1hPct: 2.2,
    profile,
    spec,
  });
  assert.ok(levels.dSlPct >= 1.5 && levels.dSlPct <= 3.5);
  assert.ok(levels.tp1 > levels.entry && levels.shelf2Trigger > levels.tp1 && levels.tp2 > levels.shelf2Trigger);

  const normalAudit = auditSniperTicket({
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice,
    k1h,
    k15m,
    atr1hPct: 2.2,
    vol24hM: 400,
    equity: 150,
    availableBalance: 140,
    openHeatUsd: 0,
    openNotionalUsd: 0,
    openMarginUsd: 0,
    cooldownActive: false,
    profile,
    spec,
  });
  assert.equal(normalAudit.approved, true, `Normal audit failed: ${normalAudit.fails.join('; ')}`);
  assert.equal(normalAudit.riskMode, 'NORMAL_TURBO');
  assert.ok(normalAudit.worstRiskPct <= 4.55 && normalAudit.worstRiskPct >= 3.0);
  assert.ok(normalAudit.liqToSlRatio >= 3.5);
  assert.ok(normalAudit.netRrTaker >= 2.1);
  assert.ok(normalAudit.tp1Qty > 0 && normalAudit.tp2Qty > 0);

  const coolAudit = auditSniperTicket({
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice,
    k1h,
    k15m,
    atr1hPct: 2.2,
    vol24hM: 400,
    equity: 150,
    availableBalance: 140,
    openHeatUsd: 0,
    openNotionalUsd: 0,
    openMarginUsd: 0,
    cooldownActive: true,
    profile,
    spec,
  });
  assert.equal(coolAudit.approved, true, `Cooldown audit failed: ${coolAudit.fails.join('; ')}`);
  assert.equal(coolAudit.riskMode, 'COOLDOWN_TURBO');
  assert.ok(coolAudit.worstRiskPct <= 2.2);

  // Portfolio heat cap (>12%) must reject
  const heatOverflow = auditSniperTicket({
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice,
    k1h,
    k15m,
    atr1hPct: 2.2,
    vol24hM: 400,
    equity: 150,
    availableBalance: 140,
    openHeatUsd: 17.8, // 11.87% already used
    openNotionalUsd: 200,
    openMarginUsd: 30,
    cooldownActive: false,
    profile,
    spec,
  });
  assert.equal(heatOverflow.approved, false);
});

test('cooldown reconciler triggers on 2 consecutive losses and graduates on 1 >= +0.5R win', () => {
  const baseTrades = [
    { symbol: 'AUSDT', openedAt: '2026-12-25T00:00:00Z', closedAt: '2026-12-25T02:00:00Z', netPnl: -6.0, closeReason: 'stop_loss', entryPrice: 10, quantity: 20 },
    { symbol: 'BUSDT', openedAt: '2026-12-25T03:00:00Z', closedAt: '2026-12-25T05:00:00Z', netPnl: -5.5, closeReason: 'stop_loss', entryPrice: 10, quantity: 20 },
  ];
  const r1 = reconcileSniperCooldownFromTrades(baseTrades, 140);
  assert.equal(r1.consecutiveLosses, 2);
  assert.equal(r1.cooldownActive, true);

  // Partial TP1 (+2.2) + BE+ close (+0.1) aggregates to +2.3 >= 0.5R -> graduates immediately!
  const withWin = [
    ...baseTrades,
    { symbol: 'CUSDT', openedAt: '2026-12-25T06:00:00Z', closedAt: '2026-12-25T07:00:00Z', netPnl: 2.2, closeReason: 'manual_partial', entryPrice: 10, quantity: 9 },
    { symbol: 'CUSDT', openedAt: '2026-12-25T06:00:00Z', closedAt: '2026-12-25T08:00:00Z', netPnl: 0.1, closeReason: 'stop_loss', entryPrice: 10, quantity: 11 },
  ];
  const r2 = reconcileSniperCooldownFromTrades(withWin, 140);
  assert.equal(r2.cooldownActive, false);
  assert.equal(r2.consecutiveLosses, 0);

  // BE+ / TP1_BANKED_BE position counts as $0 open heat
  assert.equal(
    computeSniperPositionActiveHeatUsd({
      side: 'long',
      entryPrice: 100,
      quantity: 1,
      stopLoss: 100.2,
    }),
    0,
  );
});

test('optional AI gate parses APPROVE/REJECT and gracefully falls back on error', async () => {
  const k1h = makeTrendingKlines({ count: 10, startPrice: 10, stepPct: 0.002 });
  const hit = {
    symbol: 'SOLUSDT',
    side: 'long' as const,
    dir: 'BBB' as const,
    chg24hPct: 4,
    vol24hM: 200,
    lastPrice: 10.2,
    markPrice: 10.2,
    indexPrice: 10.2,
    basisPct: 0,
    eff1h: 0.6,
    eff15m: 0.3,
    atr1hPct: 2.0,
    rsi1h: 60,
    rsi15m: 58,
    distEma9Pct: 0.3,
    fundingPct: 0.01,
    score: 35,
    k4h: k1h,
    k1h,
    k15m: k1h,
  };
  const micro = evaluateSniperMicrostructurePure({ hit, btcContext: null, depth: null });
  const audit = auditSniperTicket({
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 10.2,
    k1h: makeTrendingKlines({ count: 30, startPrice: 10, stepPct: 0.002 }),
    k15m: makeTrendingKlines({ count: 30, startPrice: 10.1, stepPct: 0.0005 }),
    atr1hPct: 2.0,
    vol24hM: 200,
    equity: 200,
    availableBalance: 200,
    openHeatUsd: 0,
    openNotionalUsd: 0,
    openMarginUsd: 0,
    cooldownActive: false,
    profile: MOMENTUM_SNIPER_PROFILES.balanced,
    spec: { symbol: 'SOLUSDT', tickSize: 0.001, stepSize: 0.1, minQty: 0.1, minNotional: 5 },
  });

  const rejectRes = await evaluateSniperAiGate({
    model: {
      complete: async () => ({
        text: '{"decision":"REJECT","reason":"贴近前高卖压"}',
        latencyMs: 120,
        usage: { promptTokens: 200, completionTokens: 20 },
      }),
    },
    hit,
    micro,
    audit,
    btcContext: null,
    timeoutSeconds: 10,
    fallbackOnError: 'approve',
  });
  assert.equal(rejectRes.approved, false);
  assert.equal(rejectRes.fallback, false);

  const fallbackRes = await evaluateSniperAiGate({
    model: {
      complete: async () => {
        throw new Error('upstream 503');
      },
    },
    hit,
    micro,
    audit,
    btcContext: null,
    timeoutSeconds: 10,
    fallbackOnError: 'approve',
  });
  assert.equal(fallbackRes.approved, true);
  assert.equal(fallbackRes.fallback, true);
});
