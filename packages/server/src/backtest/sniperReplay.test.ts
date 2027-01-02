import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MOMENTUM_SNIPER_PROFILES, type Decision, type Kline } from '@aq/shared';
import { initDb, closeDb } from '../db/index.js';
import { SymbolRegistry } from '../binance/symbols.js';
import type { OrderBookDepthSnapshot } from '../binance/market.js';
import type { ChatMessage } from '../llm/types.js';
import type { MarketPort } from '../market/port.js';
import {
  aiModels,
  positions as positionStore,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import type { DecisionModel } from '../trader/traderHelpers.js';
import {
  analyzeSniperOrderbookMicrostructure,
  appendAndCompactSniperContext,
  buildSniperConversationPrefix,
  buildSniperDynamicLessonsDelta,
  computeAlignedReturnCorrelation,
  createEmptySniperContext,
  createEmptySniperState,
  evaluateSniperStalePositionDecay,
  readSniperContext,
  runSniperCommanderAgent,
} from '../sniper/index.js';
import { runSniperReplay, type SniperReplayDataset } from './sniperReplay.js';

function makeSynthetic15mSeries(opts: {
  bars: number;
  startPrice: number;
  startTimeMs?: number;
  driftFn: (i: number) => number;
  quoteVolPerBar?: number;
  buyShare?: number;
}): Kline[] {
  const {
    bars,
    startPrice,
    startTimeMs = 1_760_000_000_000,
    driftFn,
    quoteVolPerBar = 2_000_000,
    buyShare = 0.56,
  } = opts;
  const stepMs = 15 * 60_000;
  const out: Kline[] = [];
  let px = startPrice;
  for (let i = 0; i < bars; i += 1) {
    const open = px;
    const ret = driftFn(i);
    const close = Math.max(0.01, open * (1 + ret));
    const hi = Math.max(open, close) * 1.0035;
    const lo = Math.min(open, close) * 0.9965;
    const volume = quoteVolPerBar / close;
    out.push({
      openTime: startTimeMs + i * stepMs,
      closeTime: startTimeMs + (i + 1) * stepMs - 1,
      open,
      high: hi,
      low: lo,
      close,
      volume,
      quoteVolume: quoteVolPerBar,
      trades: 400,
      takerBuyBase: volume * buyShare,
      takerBuyQuote: quoteVolPerBar * buyShare,
    });
    px = close;
  }
  return out;
}

test('sniperReplay strict zero-lookahead proof (maxDiff === 0) and exact accounting closure', () => {
  const totalBars = 620;
  const cutBar = 520;
  const t0 = 1_760_000_000_000;

  // BTC gentle uptrend + ALT clean breakout wave after bar 420 -> triggers entries & exits before bar 520
  const btcBars = makeSynthetic15mSeries({
    bars: totalBars,
    startPrice: 90_000,
    startTimeMs: t0,
    driftFn: (i) => (i % 7 === 0 ? -0.0005 : 0.0004),
    quoteVolPerBar: 80_000_000,
  });
  const solBars = makeSynthetic15mSeries({
    bars: totalBars,
    startPrice: 100,
    startTimeMs: t0,
    driftFn: (i) => {
      if (i < 410) return i % 5 === 0 ? -0.001 : 0.0006;
      if (i < 470) return i % 8 === 0 ? -0.0025 : 0.0032; // Strong clean uptrend
      if (i < 500) return -0.002; // Pullback / exit
      return 0.0025;
    },
    quoteVolPerBar: 12_000_000,
  });

  // Mutated future dataset: bars > cutBar violently altered (+15% / -12% shocks)
  const mutatedBtc = btcBars.map((k, idx) =>
    idx <= cutBar
      ? { ...k }
      : { ...k, open: k.open * 0.85, high: k.high * 0.88, low: k.low * 0.80, close: k.close * 0.82 },
  );
  const mutatedSol = solBars.map((k, idx) =>
    idx <= cutBar
      ? { ...k }
      : { ...k, open: k.open * 1.25, high: k.high * 1.35, low: k.low * 1.15, close: k.close * 1.30 },
  );

  const dsFull: SniperReplayDataset = {
    label: 'full',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: btcBars, benchmarkOnly: true },
      { symbol: 'SOLUSDT', klines15m: solBars },
    ],
  };
  const dsMutatedFuture: SniperReplayDataset = {
    label: 'mutated_future',
    symbols: [
      { symbol: 'BTCUSDT', klines15m: mutatedBtc, benchmarkOnly: true },
      { symbol: 'SOLUSDT', klines15m: mutatedSol },
    ],
  };

  const cutCloseMs = solBars[cutBar]!.closeTime;
  const rFull = runSniperReplay(dsFull, {
    id: 'full',
    name: 'Full',
    initialEquity: 300,
    warmupBars15m: 380,
    recordEquityCurve: true,
  });
  const rMut = runSniperReplay(dsMutatedFuture, {
    id: 'mut',
    name: 'Mutated',
    initialEquity: 300,
    warmupBars15m: 380,
    recordEquityCurve: true,
  });

  // 1. Zero-lookahead: every equity point <= cutCloseMs MUST match bit-for-bit (maxDiff === 0)
  const fullPrefixEq = (rFull.equityCurve ?? []).filter((p) => p.timeMs <= cutCloseMs);
  const mutPrefixEq = (rMut.equityCurve ?? []).filter((p) => p.timeMs <= cutCloseMs);
  assert.equal(fullPrefixEq.length, mutPrefixEq.length);
  assert.ok(fullPrefixEq.length > 100);
  let maxEquityDiff = 0;
  for (let i = 0; i < fullPrefixEq.length; i += 1) {
    const diff = Math.abs(fullPrefixEq[i]!.equity - mutPrefixEq[i]!.equity);
    if (diff > maxEquityDiff) maxEquityDiff = diff;
  }
  assert.equal(maxEquityDiff, 0, `Zero-lookahead violated: maxEquityDiff=${maxEquityDiff}`);

  // Trades closed on or before cutCloseMs must match bit-for-bit
  const fullPrefixTrades = rFull.trades.filter((t) => t.closedAtMs <= cutCloseMs);
  const mutPrefixTrades = rMut.trades.filter((t) => t.closedAtMs <= cutCloseMs);
  assert.deepEqual(fullPrefixTrades, mutPrefixTrades, 'Prefix trades must be identical regardless of future bars');

  // 2. Exact accounting closure: initialEquity + sum(netPnl) === finalEquity
  const sumNet = rFull.trades.reduce((s, t) => s + t.netPnl, 0);
  assert.ok(
    Math.abs(rFull.initialEquity + sumNet - rFull.finalEquity) < 1e-3,
    `Accounting mismatch: ${rFull.initialEquity} + ${sumNet} !== ${rFull.finalEquity}`,
  );

  // 3. Maker TP1/TP2 fee reduction check when TP1 hits exist
  const rMaker = runSniperReplay(dsFull, {
    id: 'maker',
    name: 'MakerTP',
    initialEquity: 300,
    warmupBars15m: 380,
    makerTp1: true,
    makerTp2: true,
  });
  if (rFull.tp1HitCount > 0) {
    assert.ok(
      rMaker.totalFeesUsd < rFull.totalFeesUsd,
      `Maker TP1/TP2 must reduce fees (${rMaker.totalFeesUsd} < ${rFull.totalFeesUsd})`,
    );
  }
});

test('contextStore cacheStable prefix stays byte-identical across runtime lesson updates and freezes only on compaction', async () => {
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-cache-'));
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    let ctx = createEmptySniperContext(1_000_000);
    ctx.compactedSummary = '历史摘要：权益 300U，空仓待命。';
    ctx.pinnedLessons = ['旧守则A'];
    ctx.pinnedExcludedSymbols = ['RIVERUSDT'];
    ctx.messages = [
      { role: 'user', content: '唤醒1' },
      { role: 'assistant', content: '回复1' },
    ];

    const prefixBefore = buildSniperConversationPrefix('STATIC_SYS', ctx, { cacheStable: true });

    // Runtime adds new lesson + excluded symbol -> cacheStable prefix MUST stay 100% byte-identical!
    const runtimeLessons = ['旧守则A', '新守则B：元旦低流动绝不追单'];
    const runtimeExcluded = ['RIVERUSDT', 'FAKEUSDT'];
    const prefixAfter = buildSniperConversationPrefix('STATIC_SYS', ctx, { cacheStable: true });
    assert.deepEqual(prefixAfter, prefixBefore, 'Prompt prefix must not mutate on runtime lesson additions');

    const delta = buildSniperDynamicLessonsDelta(ctx, {
      lessons: runtimeLessons,
      excludedSymbols: runtimeExcluded,
    });
    assert.ok(delta && delta.includes('新守则B') && delta.includes('FAKEUSDT'));
    assert.equal(delta!.includes('旧守则A'), false, 'Already pinned lesson must not be duplicated in delta');

    // Trigger compaction boundary -> new lessons freeze into pinnedLessons and delta clears!
    for (let i = 0; i < 18; i += 1) {
      ctx = await appendAndCompactSniperContext({
        traderId: 77,
        persisted: ctx,
        userEventText: `事件 #${i}`,
        assistantTurnText: `结论 #${i}`,
        nowMs: 1_100_000 + i * 60_000,
        lessons: runtimeLessons,
        excludedSymbols: runtimeExcluded,
      });
    }
    assert.ok(ctx.pinnedLessons?.includes('新守则B：元旦低流动绝不追单'));
    assert.ok(ctx.pinnedExcludedSymbols?.includes('FAKEUSDT'));
    const deltaAfterCompact = buildSniperDynamicLessonsDelta(ctx, {
      lessons: runtimeLessons,
      excludedSymbols: runtimeExcluded,
    });
    assert.equal(deltaAfterCompact, null, 'Delta must be null immediately after compaction freezes lessons');
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('analyzeSniperOrderbookMicrostructure computes 5/10bps bands, impact slip, markVsLast, 1m/5m flow, funding alert, and OI %', () => {
  const depth: OrderBookDepthSnapshot = {
    symbol: 'SOLUSDT',
    bids: [
      [99.99, 120],
      [99.96, 150],
      [99.92, 200],
      [99.85, 300],
    ],
    asks: [
      [100.01, 100],
      [100.04, 140],
      [100.08, 180],
      [100.15, 250],
    ],
    bestBid: 99.99,
    bestAsk: 100.01,
    midPrice: 100.0,
    spreadBps: 2.0,
    bidNotional05Pct: 76_000,
    askNotional05Pct: 67_000,
    bidNotional1Pct: 76_000,
    askNotional1Pct: 67_000,
    imbalance05Pct: 0.06,
    fetchedAtMs: 1_000_000,
  };
  const k1m = makeSynthetic15mSeries({ bars: 6, startPrice: 100, driftFn: () => 0.0005, quoteVolPerBar: 500_000, buyShare: 0.65 });
  const nowMs = 1_760_000_000_000;
  const res = analyzeSniperOrderbookMicrostructure({
    depth,
    markPrice: 100.05,
    lastPrice: 100.0,
    fundingRateDecimal: 0.00075, // +0.075% (> 0.05%!)
    nextFundingTimeMs: nowMs + 35 * 60_000, // 35 min (< 60m!)
    orderNotionalUsd: 25_000,
    k1m,
    oiHist: [
      { timestamp: nowMs - 4 * 3_600_000, sumOpenInterestValue: '100000000' },
      { timestamp: nowMs - 3 * 3_600_000, sumOpenInterestValue: '102000000' },
      { timestamp: nowMs - 2 * 3_600_000, sumOpenInterestValue: '104000000' },
      { timestamp: nowMs - 1 * 3_600_000, sumOpenInterestValue: '106000000' },
      { timestamp: nowMs, sumOpenInterestValue: '110000000' },
    ],
    nowMs,
  });

  assert.ok(res.depthBands && res.depthBands.totalUsd5bps > 0 && res.depthBands.totalUsd10bps >= res.depthBands.totalUsd5bps);
  assert.ok(res.impactSlippage && res.impactSlippage.longSlipBps >= 0 && res.impactSlippage.shortSlipBps >= 0);
  assert.equal(res.markVsLastBps, 5);
  assert.equal(res.shortTermFlow?.source, 'kline_1m');
  assert.ok((res.shortTermFlow?.delta5mPct ?? 0) > 20);
  assert.equal(res.fundingCountdown.minutesToFunding, 35);
  assert.equal(res.fundingCountdown.hardAlertLong, true);
  assert.equal(res.fundingCountdown.hardAlertShort, false);
  assert.ok(res.fundingCountdown.alertText?.includes('资金费硬警报'));
  assert.equal(res.oiDynamics.oiChange4hPct, 10);
  assert.ok(res.oiDynamics.oiChange1hPct !== null && Math.abs(res.oiDynamics.oiChange1hPct - 3.77) < 0.05);

  // Correlation alignment check
  const corr = computeAlignedReturnCorrelation(k1m, k1m, 48);
  assert.equal(corr, null); // < 10 bars returns null safely
  const longSeries = makeSynthetic15mSeries({ bars: 60, startPrice: 50, driftFn: (i) => (i % 2 === 0 ? 0.004 : -0.002) });
  assert.equal(computeAlignedReturnCorrelation(longSeries, longSeries, 48), 1);
});

test('commanderAgent 12-tool suite: crossing_limit, modify_pending_order, get_market_regime, structured WAIT, and POSITION_EVENT counterfactuals', async () => {
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-12tools-'));
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'ds41f',
      model: 'deepseek-v4.1-flash',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 1,
    });
    const trader = traderStore.create({
      name: '动量狙击 · 12工具验证',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      dryRun: true,
      mode: 'momentum_sniper',
    });
    tradeStore.insert({
      traderId: trader.id,
      symbol: 'STRKUSDT',
      side: 'long',
      entryPrice: 0.078,
      exitPrice: 0.076,
      quantity: 5000,
      leverage: 7,
      grossPnl: -10,
      entryFee: 0.2,
      exitFee: 0.2,
      closeReason: 'stop_loss',
      openedAt: new Date(Date.now() - 3_600_000).toISOString(),
      closedAt: new Date().toISOString(),
      exitOrderId: 'x-1',
    });

    const registry = new SymbolRegistry([
      {
        symbol: 'SOLUSDT',
        status: 'TRADING',
        baseAsset: 'SOL',
        quoteAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 2,
        tickSize: 0.01,
        stepSize: 0.01,
        minQty: 0.01,
        maxQty: 10000,
        minNotional: 5,
        contractSize: 1,
      },
    ]);

    const kSeries = makeSynthetic15mSeries({ bars: 60, startPrice: 100, driftFn: (i) => (i % 3 === 0 ? -0.001 : 0.002) });
    const lastPx = kSeries[kSeries.length - 1]!.close;
    const stubMarket = {
      klines: async () => kSeries,
      ticker24h: async () => [
        { symbol: 'BTCUSDT', lastPrice: '90000', quoteVolume: '10000000000', priceChangePercent: '1.5' },
        { symbol: 'SOLUSDT', lastPrice: String(lastPx), quoteVolume: '500000000', priceChangePercent: '4.2' },
      ],
      premiumIndex: async () => [
        { symbol: 'SOLUSDT', markPrice: String(lastPx), indexPrice: String(lastPx), lastFundingRate: '0.0001', nextFundingTime: Date.now() + 2 * 3_600_000 },
      ],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
      orderBookDepth: async () => ({
        symbol: 'SOLUSDT',
        bestBid: Number((lastPx - 0.01).toFixed(2)),
        bestAsk: Number((lastPx + 0.01).toFixed(2)),
        midPrice: lastPx,
        spreadBps: 1.9,
        bids: Array.from({ length: 20 }, (_, i) => [Number((lastPx - 0.01 - i * 0.02).toFixed(2)), 50] as [number, number]),
        asks: Array.from({ length: 20 }, (_, i) => [Number((lastPx + 0.01 + i * 0.02).toFixed(2)), 50] as [number, number]),
        bidNotional05Pct: 100_000,
        askNotional05Pct: 100_000,
        bidNotional1Pct: 100_000,
        askNotional1Pct: 100_000,
        imbalance05Pct: 0,
        fetchedAtMs: Date.now(),
      }),
    } as unknown as MarketPort;

    const state = createEmptySniperState(Date.now());
    const crossingCalls: Array<{ limitCapPrice: number; maxSlipTicks: number }> = [];
    const toolOutputs: Record<string, string> = {};
    let round = 0;

    const fakeModel = {
      chat: async (messages: ChatMessage[]) => {
        round += 1;
        for (const m of messages) {
          if (m.role === 'tool' && m.toolName) toolOutputs[m.toolName] = m.content;
        }
        if (round === 1) {
          return {
            text: '',
            latencyMs: 5,
            ttftMs: 420,
            usage: { promptTokens: 200, completionTokens: 40, cachedTokens: 0 },
            toolCalls: [
              { id: 't1', name: 'get_account_status', arguments: '{}' },
              { id: 't2', name: 'get_market_regime', arguments: JSON.stringify({ candidateSymbols: ['SOLUSDT'] }) },
            ],
          };
        }
        if (round === 2) {
          return {
            text: '',
            latencyMs: 5,
            usage: { promptTokens: 300, completionTokens: 40, cachedTokens: 200 },
            toolCalls: [
              {
                id: 't3',
                name: 'record_journal_note',
                arguments: JSON.stringify({
                  kind: 'wait',
                  symbol: 'ETHUSDT',
                  summary: '等待回踩企稳',
                  watchCondition: '回踩 3150 企稳',
                  triggerPrice: 3150,
                  triggerSide: 'below',
                  invalidatePrice: 3080,
                }),
              },
              {
                id: 't4',
                name: 'place_sniper_order',
                arguments: JSON.stringify({
                  symbol: 'SOLUSDT',
                  side: 'long',
                  entryType: 'crossing_limit',
                  maxSlipTicks: 3,
                  stopLoss: Number((lastPx * 0.972).toFixed(2)),
                  leverage: 7,
                  confidence: 88,
                  thesis: '跨盘口封顶滑点出击',
                }),
              },
            ],
          };
        }
        if (round === 3) {
          return {
            text: '',
            latencyMs: 5,
            usage: { promptTokens: 400, completionTokens: 40, cachedTokens: 300 },
            toolCalls: [
              {
                id: 't5',
                name: 'modify_pending_order',
                arguments: JSON.stringify({
                  symbol: 'SOLUSDT',
                  newEntryPrice: Number((lastPx * 0.998).toFixed(2)),
                  reason: '微调回踩位提升盈亏比',
                }),
              },
            ],
          };
        }
        return {
          text: '已完成跨盘口限价测试与单步改价。',
          latencyMs: 5,
          usage: { promptTokens: 450, completionTokens: 30, cachedTokens: 380 },
        };
      },
    } as unknown as DecisionModel;

    const res = await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'position_event',
      model: fakeModel,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 289.6,
      availableBalance: 289.6,
      todayRealizedPnlUsd: -10.4,
      highWaterEquityUsd: 300,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [],
      btcContext: null,
      recentTrades: tradeStore.list(trader.id, 10),
      pendingEvents: [
        {
          id: 'ev-1',
          atMs: Date.now(),
          kind: 'position_closed',
          symbol: 'STRKUSDT',
          detail: 'LONG 止损平仓',
          peakMfeR: 1.24,
          worstMaeR: 1.02,
          holdHours: 1.71,
          minDistToTp1Pct: 0.98,
          netPnlUsd: -10.4,
          closeReason: 'stop_loss',
        },
      ],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async (dec: Decision) => {
        positionStore.insert({
          traderId: trader.id,
          symbol: dec.symbol,
          side: 'long',
          quantity: dec.quantity ?? 1,
          entryPrice: dec.limitPrice ?? lastPx,
          leverage: dec.leverage,
          liquidationPrice: null,
          marginUsed: 30,
          stopLoss: dec.stopLoss,
          takeProfit: dec.takeProfit,
          stopOrderId: null,
          tpOrderId: null,
          status: 'pending',
          entryOrderId: 'mod-pend-2',
          openReasoning: dec.reasoning,
        });
        return { action: dec.action, symbol: dec.symbol, status: 'submitted', detail: 'ok' };
      },
      executeCrossingLimit: async (dec, _snap, _avail, meta) => {
        crossingCalls.push({ limitCapPrice: meta.limitCapPrice, maxSlipTicks: meta.maxSlipTicks });
        positionStore.insert({
          traderId: trader.id,
          symbol: dec.symbol,
          side: 'long',
          quantity: dec.quantity ?? 1,
          entryPrice: meta.limitCapPrice,
          leverage: dec.leverage,
          liquidationPrice: null,
          marginUsed: 30,
          stopLoss: dec.stopLoss,
          takeProfit: dec.takeProfit,
          stopOrderId: null,
          tpOrderId: null,
          status: 'pending',
          entryOrderId: 'cross-pend-1',
          openReasoning: dec.reasoning,
        });
        return { action: dec.action, symbol: dec.symbol, status: 'submitted', detail: 'crossing submitted' };
      },
      executeCancelPending: async (dec) => {
        const p = positionStore.pending(trader.id).find((r) => r.symbol === dec.symbol);
        if (p) positionStore.close(p.id);
        return { action: 'cancel_pending', symbol: dec.symbol, status: 'ok', detail: 'cancelled' };
      },
      timeoutSeconds: 30,
    });

    // 1. POSITION_EVENT injected counterfactual metrics
    assert.ok(res.userEventText.includes('MFE=+1.24R'));
    assert.ok(res.userEventText.includes('距TP1最近=0.98%'));

    // 2. get_account_status exposed drawdown / breaker remaining / feeDragPct
    const accOut = JSON.parse(toolOutputs.get_account_status!) as Record<string, unknown>;
    assert.equal(accOut.todayRealizedPnlUsd, -10.4);
    assert.ok(Number(accOut.drawdownFromHighWaterPct) > 3);
    assert.ok(Number(accOut.dailyBreakerRemainingPct) > 0);
    assert.equal(accOut.feeDragPct, 4);

    // 3. get_market_regime returned regime & breadth
    const regOut = JSON.parse(toolOutputs.get_market_regime!) as { ok: boolean; regime: string; top60Breadth: { sampleCount: number } };
    assert.equal(regOut.ok, true);
    assert.ok(['trend', 'chop', 'crash_vol'].includes(regOut.regime));
    assert.equal(regOut.top60Breadth.sampleCount, 2);

    // 4. Structured WAIT persisted triggerPrice / triggerSide / invalidatePrice
    assert.equal(state.watchNotes.ETHUSDT?.triggerPrice, 3150);
    assert.equal(state.watchNotes.ETHUSDT?.triggerSide, 'below');
    assert.equal(state.watchNotes.ETHUSDT?.invalidatePrice, 3080);

    // 5. crossing_limit invoked executeCrossingLimit with capped ticks
    assert.equal(crossingCalls.length, 1);
    assert.equal(crossingCalls[0]!.maxSlipTicks, 3);

    // 6. modify_pending_order updated pendingPlans cleanly + ttftMs captured
    assert.ok(state.pendingPlans.SOLUSDT);
    assert.ok(Math.abs(state.pendingPlans.SOLUSDT!.limitPrice - Number((lastPx * 0.998).toFixed(2))) < 0.05);
    assert.equal(res.ttftMs, 420);
    assert.equal(readSniperContext(trader.id).messages.length, 2);
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('evaluateSniperStalePositionDecay triggers only on INITIAL slow trades >=6h with peakMfeR < 0.8R', () => {
  const t0 = 1_760_000_000_000;
  // 5.5h -> not yet
  const early = evaluateSniperStalePositionDecay({
    stage: 'INITIAL',
    side: 'long',
    openedAtMs: t0,
    nowMs: t0 + 5.5 * 3_600_000,
    peakMfeR: 0.3,
    entryPrice: 100,
    initialSl: 98,
    currentSl: 98,
    markPrice: 99.8,
  });
  assert.equal(early.triggered, false);

  // 6.1h & peakMfeR = 0.9R -> exempt (made real progress)
  const progressed = evaluateSniperStalePositionDecay({
    stage: 'INITIAL',
    side: 'long',
    openedAtMs: t0,
    nowMs: t0 + 6.1 * 3_600_000,
    peakMfeR: 0.9,
    entryPrice: 100,
    initialSl: 98,
    currentSl: 98,
    markPrice: 100.5,
  });
  assert.equal(progressed.triggered, false);

  // 6.1h & TP1_BANKED_BE -> exempt (already free-rolling)
  const banked = evaluateSniperStalePositionDecay({
    stage: 'TP1_BANKED_BE',
    side: 'long',
    openedAtMs: t0,
    nowMs: t0 + 6.1 * 3_600_000,
    peakMfeR: 0.5,
    entryPrice: 100,
    initialSl: 98,
    currentSl: 100.3,
    markPrice: 100.5,
  });
  assert.equal(banked.triggered, false);

  // 6.2h & INITIAL & peakMfeR = 0.45R -> close mode triggers
  const staleClose = evaluateSniperStalePositionDecay({
    stage: 'INITIAL',
    side: 'long',
    openedAtMs: t0,
    nowMs: t0 + 6.2 * 3_600_000,
    peakMfeR: 0.45,
    entryPrice: 100,
    initialSl: 98,
    currentSl: 98,
    markPrice: 99.8,
    action: 'close',
  });
  assert.equal(staleClose.triggered, true);
  assert.equal(staleClose.action, 'close');

  // 6.2h & tighten_sl -> tightens SL from 98 (1.0R) to 99 (0.5R)
  const staleTight = evaluateSniperStalePositionDecay({
    stage: 'INITIAL',
    side: 'long',
    openedAtMs: t0,
    nowMs: t0 + 6.2 * 3_600_000,
    peakMfeR: 0.45,
    entryPrice: 100,
    initialSl: 98,
    currentSl: 98,
    markPrice: 99.8,
    action: 'tighten_sl',
  });
  assert.equal(staleTight.triggered, true);
  assert.equal(staleTight.action, 'tighten_sl');
  assert.equal(staleTight.newStopLoss, 99);
});
