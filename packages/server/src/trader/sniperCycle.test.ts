import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { initDb, closeDb, getDb } from '../db/index.js';
import {
  aiModels,
  positions as positionStore,
  traders as traderStore,
  trades as tradeStore,
} from '../store/repositories.js';
import { SymbolRegistry } from '../binance/symbols.js';
import {
  applySniperPositionGuardForTrader,
  isSniperHitSuppressedByWatchNote,
  runMomentumSniperCycleForTrader,
  runSniperBackgroundRadarTick,
  SNIPER_EMPTY_HEARTBEAT_AI_INTERVAL_MS,
  syncClosedSniperTrades,
} from './sniperCycle.js';
import {
  placeSniperMakerTp1ForTrader,
  replaceProtectionForTrader,
  type ProtectionFlowContext,
} from './protectionFlow.js';
import { AutoTrader } from './autoTrader.js';
import { RiskEngine } from '../risk/engine.js';
import { MarketDataService } from '../market/service.js';
import type { BrokerPort } from './brokerPort.js';
import type { MarketPort } from '../market/port.js';
import type { ChatMessage } from '../llm/types.js';
import type { DecisionModel } from './traderHelpers.js';
import {
  buildMomentumSniperDefaultConfig,
  MOMENTUM_SNIPER_PROFILES,
  type Decision,
  type Kline,
} from '@aq/shared';
import {
  appendAndCompactSniperContext,
  auditSniperTicket,
  buildSniperConversationPrefix,
  clearSniperState,
  evaluateSniperCommander,
  evaluateSniperMicrostructurePure,
  normalizeAlternatingTurns,
  readSniperContext,
  readSniperState,
  resolveSniperTraderDir,
  runSniperCommanderAgent,
  scanSniperRadarShared,
  syncSniperContextSummaryFile,
  syncSniperLessonsFile,
  writeSniperContext,
  writeSniperState,
  createEmptySniperContext,
  createEmptySniperState,
  type SniperRadarHit,
} from '../sniper/index.js';
import { getSharedMarketStreams } from '../radar/sharedMarketStreams.js';
import { orders as orderStore } from '../store/repositories.js';

test('sniper 30s guard enforces TP1-First (no early BE+) -> 45% reduce + BE+ -> Shelf2 lock at TP1', async () => {
  initDb(':memory:');
  try {
    const model = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: 'https://example.com',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 30,
      maxRetries: 1,
    });
    const trader = traderStore.create({
      name: '动量狙击单测',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 3,
      initialEquity: 150,
      paperStartingBalance: 150,
      mode: 'momentum_sniper',
      dryRun: true,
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

    positionStore.insert({
      traderId: trader.id,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 3.0,
      entryPrice: 100.0,
      leverage: 7,
      liquidationPrice: 86.0,
      marginUsed: 42.85,
      stopLoss: 97.5,
      takeProfit: 108.5,
      stopOrderId: null,
      tpOrderId: null,
      entryOrderId: 'ord-1',
      openReasoning: 'test',
    });

    const state = createEmptySniperState(1_000_000);
    state.positions.SOLUSDT = {
      symbol: 'SOLUSDT',
      side: 'long',
      stage: 'INITIAL',
      entryPrice: 100.0,
      initialQty: 3.0,
      tp1Qty: 1.35,
      leverage: 7,
      initialSl: 97.5,
      bePlusSl: 100.15,
      tp1Price: 103.5,
      shelf2Trigger: 106.0,
      tp2Price: 108.5,
      initialRiskUsd: 7.8,
      radarScore: 38,
      atr1hPct: 2.1,
      basisPct: -0.02,
      top20Imb: 0.15,
      openedAtMs: 1_000_000,
      lastGuardAtMs: 1_000_000,
      tp1FilledAtMs: null,
      shelf2TrailedAtMs: null,
    };
    writeSniperState(trader.id, state);

    let currentMark = 102.0; // +0.8R: still below TP1 (103.5)
    const reduceCalls: Decision[] = [];
    const replaceCalls: Array<{ stop: number | null; target: number | null; quantity: number }> = [];

    const stubBroker = {
      getMarkPrice: async () => currentMark,
    } as unknown as BrokerPort;

    const guardCtx = {
      traderId: trader.id,
      isDryRun: true,
      isBinanceExchange: false,
      broker: stubBroker,
      registry,
      emit: () => undefined,
      executeReduce: async (dec: Decision) => {
        reduceCalls.push(dec);
        positionStore.resize(trader.id, 'SOLUSDT', {
          quantity: 1.65,
          entryPrice: 100.0,
          marginUsed: 23.57,
        });
        positionStore.setProtection(
          trader.id,
          'SOLUSDT',
          dec.stopLoss ?? 100.15,
          dec.takeProfit ?? 108.5,
        );
        return { action: dec.action, symbol: dec.symbol, status: 'ok' as const, detail: 'ok' };
      },
      replaceProtection: async (input: {
        symbol: string;
        side: 'long' | 'short';
        quantity: number;
        stop: number | null;
        target: number | null;
        traderId: number;
      }) => {
        replaceCalls.push({ stop: input.stop, target: input.target, quantity: input.quantity });
        positionStore.setProtection(trader.id, 'SOLUSDT', input.stop, input.target);
        return { stopPlaced: true, targetPlaced: true, failures: [] };
      },
    };

    // Tick 1: Mark = 102.0 (< TP1 103.5) -> MUST NOT move SL early!
    const a1 = await applySniperPositionGuardForTrader(guardCtx, 1_030_000);
    assert.equal(a1, 0);
    assert.equal(reduceCalls.length, 0);
    assert.equal(replaceCalls.length, 0);
    assert.equal(readSniperState(trader.id).positions.SOLUSDT?.stage, 'INITIAL');

    // Tick 2: Mark = 103.6 (>= TP1 103.5) -> banks 45% (1.35) AND moves SL to BE+ (100.15)
    currentMark = 103.6;
    const a2 = await applySniperPositionGuardForTrader(guardCtx, 1_060_000);
    assert.equal(a2, 1);
    assert.equal(reduceCalls.length, 1);
    assert.equal(reduceCalls[0]!.quantity, 1.35);
    assert.equal(reduceCalls[0]!.stopLoss, 100.15);
    assert.equal(reduceCalls[0]!.takeProfit, 108.5);
    assert.equal(readSniperState(trader.id).positions.SOLUSDT?.stage, 'TP1_BANKED_BE');

    // Tick 3: Mark = 106.1 (>= Shelf2 106.0) -> locks SL strictly at TP1 (103.5)
    currentMark = 106.1;
    const a3 = await applySniperPositionGuardForTrader(guardCtx, 1_090_000);
    assert.equal(a3, 1);
    assert.equal(replaceCalls.length, 1);
    assert.equal(replaceCalls[0]!.stop, 103.5);
    assert.equal(replaceCalls[0]!.target, 108.5);
    assert.equal(replaceCalls[0]!.quantity, 1.65);
    assert.equal(readSniperState(trader.id).positions.SOLUSDT?.stage, 'SHELF2_LOCKED_TP1');
  } finally {
    closeDb();
  }
});

test('sniper 30s guard promotes filled pending limit plan and auto-cancels TP1-missed resting limit', async () => {
  initDb(':memory:');
  try {
    const model = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: 'https://example.com',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 30,
      maxRetries: 1,
    });
    const trader = traderStore.create({
      name: '动量狙击限价守卫单测',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 3,
      initialEquity: 200,
      paperStartingBalance: 200,
      mode: 'momentum_sniper',
      dryRun: true,
    });

    const registry = new SymbolRegistry([
      {
        symbol: 'STRKUSDT',
        status: 'TRADING',
        baseAsset: 'STRK',
        quoteAsset: 'USDT',
        pricePrecision: 5,
        quantityPrecision: 1,
        tickSize: 0.00001,
        stepSize: 0.1,
        minQty: 0.1,
        maxQty: 1_000_000,
        minNotional: 5,
        contractSize: 1,
      },
      {
        symbol: 'ZECUSDT',
        status: 'TRADING',
        baseAsset: 'ZEC',
        quoteAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 3,
        tickSize: 0.01,
        stepSize: 0.001,
        minQty: 0.001,
        maxQty: 10000,
        minNotional: 5,
        contractSize: 1,
      },
    ]);

    // Case A: STRKUSDT pending limit order still resting, then price blasts to TP1 -> MUST cancel!
    positionStore.insert({
      traderId: trader.id,
      symbol: 'STRKUSDT',
      side: 'long',
      quantity: 2000,
      entryPrice: 0.0648,
      leverage: 6,
      liquidationPrice: null,
      marginUsed: 21.6,
      stopLoss: 0.0625,
      takeProfit: 0.0732,
      stopOrderId: null,
      tpOrderId: null,
      status: 'pending',
      entryOrderId: 'pend-strk-1',
      openReasoning: '回踩平台挂单',
    });

    // Case B: ZECUSDT pending limit already filled into open position -> MUST promote pendingPlan -> positions!
    positionStore.insert({
      traderId: trader.id,
      symbol: 'ZECUSDT',
      side: 'long',
      quantity: 0.206,
      entryPrice: 993.31,
      leverage: 7,
      liquidationPrice: 860.45,
      marginUsed: 29.2,
      stopLoss: 964.0,
      takeProfit: 1093.6,
      stopOrderId: null,
      tpOrderId: null,
      entryOrderId: 'filled-zec-1',
      openReasoning: 'ZEC 回踩成交',
    });

    const state = createEmptySniperState(2_000_000);
    state.pendingPlans.STRKUSDT = {
      symbol: 'STRKUSDT',
      side: 'long',
      limitPrice: 0.0648,
      qty: 2000,
      tp1Qty: 900,
      leverage: 6,
      initialSl: 0.0625,
      bePlusSl: 0.0649,
      tp1Price: 0.0682,
      shelf2Trigger: 0.0707,
      tp2Price: 0.0732,
      initialRiskUsd: 4.8,
      radarScore: 41,
      atr1hPct: 2.3,
      basisPct: -0.04,
      top20Imb: 0.18,
      thesis: '等回踩 0.0648 平台',
      placedAtMs: 2_000_000,
      maxWaitMinutes: 120,
    };
    state.pendingPlans.ZECUSDT = {
      symbol: 'ZECUSDT',
      side: 'long',
      limitPrice: 993.31,
      qty: 0.206,
      tp1Qty: 0.092,
      leverage: 7,
      initialSl: 964.0,
      bePlusSl: 994.8,
      tp1Price: 1034.7,
      shelf2Trigger: 1064.15,
      tp2Price: 1093.6,
      initialRiskUsd: 6.24,
      radarScore: 45,
      atr1hPct: 2.55,
      basisPct: -0.01,
      top20Imb: 0.1,
      thesis: 'ZEC 双底回踩',
      placedAtMs: 2_000_000,
      maxWaitMinutes: 120,
    };
    writeSniperState(trader.id, state);

    const cancelled: string[] = [];
    const stubBroker = {
      getMarkPrice: async (sym: string) => (sym === 'STRKUSDT' ? 0.0685 : 998.0),
    } as unknown as BrokerPort;

    const actions = await applySniperPositionGuardForTrader(
      {
        traderId: trader.id,
        isDryRun: true,
        isBinanceExchange: false,
        broker: stubBroker,
        registry,
        emit: () => undefined,
        executeReduce: async () => ({
          action: 'reduce_position',
          symbol: 'ZECUSDT',
          status: 'ok',
          detail: 'ok',
        }),
        executeCancelPending: async (dec: Decision) => {
          cancelled.push(dec.symbol);
          const p = positionStore.pending(trader.id).find((r) => r.symbol === dec.symbol);
          if (p) positionStore.close(p.id);
          return { action: 'cancel_pending', symbol: dec.symbol, status: 'ok', detail: 'ok' };
        },
        replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
      },
      2_060_000,
    );

    assert.equal(actions, 2); // 1=ZEC limit fill promoted + 1=STRK TP1-missed cancelled
    assert.deepEqual(cancelled, ['STRKUSDT']);
    const after = readSniperState(trader.id);
    assert.equal(after.pendingPlans.STRKUSDT, undefined);
    assert.equal(after.pendingPlans.ZECUSDT, undefined);
    assert.equal(after.positions.ZECUSDT?.stage, 'INITIAL');
    assert.equal(after.positions.ZECUSDT?.tp1Price, 1034.7);
  } finally {
    closeDb();
  }
});

test('sniper AI Commander parses ENTER_LIMIT + structural SL and solo_tools auditor validates overrideSl strictly', async () => {
  const flatKlines: Kline[] = Array.from({ length: 20 }, (_, i) => ({
    openTime: 1_700_000_000_000 + i * 900_000,
    open: 990 + i * 0.2,
    high: 995 + i * 0.2,
    low: 985 + i * 0.2,
    close: 993 + i * 0.2,
    volume: 1000,
    closeTime: 1_700_000_000_000 + (i + 1) * 900_000,
    quoteVolume: 1_000_000,
    trades: 100,
    takerBuyBase: 550,
    takerBuyQuote: 550_000,
  }));

  const stubModel = {
    chat: async () => ({
      text: JSON.stringify({
        action: 'ENTER_LIMIT',
        entryPrice: 993.5,
        stopLoss: 964.0,
        leverage: 7,
        tp1R: 1.28,
        tp2R: 3.18,
        confidence: 88,
        thesis: 'ZEC 双底回踩 993.5 平台，SL 放起涨点 964 下方',
        watchNote: null,
      }),
      reasoningContent: '检查 1D/4H/1H 结构与 Top-20 盘口买盘后确认挂回踩平台限价单。',
      finishReason: 'stop' as const,
      usage: {
        promptTokens: 1200,
        completionTokens: 180,
        totalTokens: 1380,
        cachedTokens: 0,
        reasoningTokens: 90,
      },
      model: 'test-commander',
      latencyMs: 320,
      raw: {},
    }),
  } as unknown as DecisionModel;

  const res = await evaluateSniperCommander({
    model: stubModel,
    briefing: {
      symbol: 'ZECUSDT',
      side: 'long',
      fetchedAtIso: new Date().toISOString(),
      k1d: flatKlines,
      k4h: flatKlines,
      k1h: flatKlines,
      k15m: flatKlines,
      k1m: flatKlines,
      depth: null,
      top5BidUsd: 80_000,
      top5AskUsd: 60_000,
      top5ImbPct: 14.3,
      top20BidUsd: 300_000,
      top20AskUsd: 240_000,
      top50TotalUsd: 900_000,
      largestBidWalls: [],
      largestAskWalls: [],
      oiCurve1h: null,
      takerRatio15m: null,
      promptText: 'ZECUSDT LONG BRIEFING',
    },
    timeoutSeconds: 30,
    fallbackOnError: 'reject',
  });

  assert.equal(res.action, 'ENTER_LIMIT');
  assert.equal(res.entryPrice, 993.5);
  assert.equal(res.stopLoss, 964.0);
  assert.equal(res.leverage, 7);
  assert.equal(res.reasoningTokens, 90);
  assert.ok(res.thinking?.includes('1D/4H/1H'));

  // Valid structural SL passes solo_tools audit
  const okAudit = auditSniperTicket({
    symbol: 'ZECUSDT',
    side: 'long',
    entryPrice: res.entryPrice!,
    k1h: flatKlines,
    k15m: flatKlines,
    atr1hPct: 2.5,
    vol24hM: 900,
    equity: 150,
    availableBalance: 150,
    openHeatUsd: 0,
    openNotionalUsd: 0,
    openMarginUsd: 0,
    cooldownActive: false,
    profile: MOMENTUM_SNIPER_PROFILES.balanced,
    spec: {
      symbol: 'ZECUSDT',
      tickSize: 0.01,
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: 5,
      maxLeverage: 20,
    },
    overrideSl: res.stopLoss,
    overrideLeverage: res.leverage,
    overrideTp1R: res.tp1R,
    overrideTp2R: res.tp2R,
    overrideMinSlPct: 1.5,
  });
  assert.equal(okAudit.approved, true, `Expected approved, got: ${okAudit.fails.join(', ')}`);
  assert.equal(okAudit.sl, 964.0);
  assert.ok(okAudit.liqToSlRatio >= 3.5);

  // Too-tight AI SL (< 1.50% anti-wick floor) MUST be rejected by hard math guardrail!
  const tooTight = auditSniperTicket({
    symbol: 'ZECUSDT',
    side: 'long',
    entryPrice: 993.5,
    k1h: flatKlines,
    k15m: flatKlines,
    atr1hPct: 2.5,
    vol24hM: 900,
    equity: 150,
    availableBalance: 150,
    openHeatUsd: 0,
    openNotionalUsd: 0,
    openMarginUsd: 0,
    cooldownActive: false,
    profile: MOMENTUM_SNIPER_PROFILES.balanced,
    spec: {
      symbol: 'ZECUSDT',
      tickSize: 0.01,
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: 5,
      maxLeverage: 20,
    },
    overrideSl: 989.0, // -0.45% -> violates 1.50% anti-wick floor
    overrideMinSlPct: 1.5,
  });
  assert.equal(tooTight.approved, false);
  assert.ok(tooTight.fails.some((f) => f.includes('防插针地板')));
});

test('Solo Commander V2 multi-tool agent persists continuous context across wakeups, executes audited orders, and compacts history', async () => {
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'commander',
      model: 'gemini-neon',
      baseUrl: 'https://example.com',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 1,
    });
    const trader = traderStore.create({
      name: 'Solo Commander V2 连续上下文单测',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 150,
      paperStartingBalance: 150,
      mode: 'momentum_sniper',
      dryRun: true,
    });

    const registry = new SymbolRegistry([
      {
        symbol: 'ZECUSDT',
        status: 'TRADING',
        baseAsset: 'ZEC',
        quoteAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 3,
        tickSize: 0.01,
        stepSize: 0.001,
        minQty: 0.001,
        maxQty: 10000,
        minNotional: 5,
        contractSize: 1,
      },
    ]);

    const mkBars = (n: number, base: number): Kline[] =>
      Array.from({ length: n }, (_, i) => ({
        openTime: 1_700_000_000_000 + i * 60_000,
        closeTime: 1_700_000_000_000 + (i + 1) * 60_000 - 1,
        open: base + i * 0.1,
        high: base + i * 0.1 + 1.2,
        low: base + i * 0.1 - 0.8,
        close: base + i * 0.1 + 0.3,
        volume: 500,
        quoteVolume: 500_000,
        trades: 80,
        takerBuyBase: 280,
        takerBuyQuote: 280_000,
      }));

    const zecHit: SniperRadarHit = {
      symbol: 'ZECUSDT',
      side: 'long',
      dir: 'BBB',
      score: 46,
      lastPrice: 993.5,
      markPrice: 993.5,
      indexPrice: 993.7,
      chg24hPct: 12.5,
      vol24hM: 2100,
      eff1h: 0.56,
      eff15m: 0.28,
      atr1hPct: 2.5,
      rsi1h: 66,
      rsi15m: 58,
      distEma9Pct: 0.15,
      fundingPct: 0.01,
      basisPct: -0.02,
      k4h: mkBars(30, 960),
      k1h: mkBars(30, 980),
      k15m: mkBars(30, 990),
    };

    const stubMarket = {
      klines: async (_sym: string, _tf: string, limit = 30) => mkBars(limit, 992),
      ticker24h: async () => [{ lastPrice: '993.5', priceChangePercent: '12.5', quoteVolume: '2100000000' }],
      premiumIndex: async () => [{ markPrice: '993.5', indexPrice: '993.7', lastFundingRate: '0.0001' }],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
      orderBookDepth: async () => ({
        bestBid: 993.49,
        bestAsk: 993.5,
        spreadBps: 0.1,
        bids: Array.from({ length: 20 }, (_, i) => [993.49 - i * 0.01, 20] as [number, number]),
        asks: Array.from({ length: 20 }, (_, i) => [993.5 + i * 0.01, 15] as [number, number]),
      }),
    } as unknown as MarketPort;

    // Wakeup #1 (11:02): AI calls get_live_tape -> sees BTC red -> calls record_journal_note(wait) -> broadcasts WAIT
    let callIdx = 0;
    const seenMessagesOnWake2: ChatMessage[][] = [];
    const wake1Model = {
      chat: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'c1', name: 'get_live_tape', arguments: JSON.stringify({ symbols: ['ZECUSDT', 'BTCUSDT'] }) },
            ],
            finishReason: 'tool_calls' as const,
            usage: { promptTokens: 500, completionTokens: 60, totalTokens: 560, cachedTokens: 0, reasoningTokens: 20 },
            model: 'gemini-neon',
            latencyMs: 50,
            raw: {},
          };
        }
        if (callIdx === 2) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'c2',
                name: 'record_journal_note',
                arguments: JSON.stringify({
                  kind: 'wait',
                  symbol: 'ZECUSDT',
                  summary: '11:02 BTC 急砸不接飞刀',
                  watchCondition: '等 BTC 企稳且 ZEC 守住 992.5 转阳',
                }),
              },
            ],
            finishReason: 'tool_calls' as const,
            usage: { promptTokens: 700, completionTokens: 70, totalTokens: 770, cachedTokens: 450, reasoningTokens: 15 },
            model: 'gemini-neon',
            latencyMs: 40,
            raw: {},
          };
        }
        return {
          text: '11:04 暂缓 ZECUSDT 多单：BTC 正在急砸，待企稳双底后再上车。',
          finishReason: 'stop' as const,
          usage: { promptTokens: 800, completionTokens: 50, totalTokens: 850, cachedTokens: 650, reasoningTokens: 10 },
          model: 'gemini-neon',
          latencyMs: 30,
          raw: {},
        };
      },
    } as unknown as DecisionModel;

    const state = createEmptySniperState(3_000_000);
    const res1 = await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'radar_hit',
      model: wake1Model,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 150,
      availableBalance: 150,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [zecHit],
      btcContext: null,
      recentTrades: [],
      pendingEvents: [],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async () => ({ action: 'open_long', symbol: 'ZECUSDT', status: 'ok', detail: 'ok' }),
      timeoutSeconds: 30,
      nowMs: 3_000_000,
    });

    assert.equal(res1.entriesPlaced, 0);
    assert.equal(res1.toolTrace.length, 2);
    assert.ok(state.watchNotes.ZECUSDT?.note.includes('992.5'));
    assert.equal(readSniperContext(trader.id).messages.length, 2);

    // Wakeup #2 (11:07): MUST receive Wakeup #1 verbatim in messages -> audits -> places order!
    let wake2Call = 0;
    const placedDecisions: Decision[] = [];
    const wake2Model = {
      chat: async (msgs: ChatMessage[]) => {
        seenMessagesOnWake2.push(msgs);
        wake2Call += 1;
        if (wake2Call === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'w2-1',
                name: 'audit_trade_ticket',
                arguments: JSON.stringify({
                  symbol: 'ZECUSDT',
                  side: 'long',
                  entryPrice: 993.5,
                  stopLoss: 964.0,
                  leverage: 7,
                }),
              },
            ],
            finishReason: 'tool_calls' as const,
            usage: { promptTokens: 900, completionTokens: 60, totalTokens: 960, cachedTokens: 750, reasoningTokens: 10 },
            model: 'gemini-neon',
            latencyMs: 35,
            raw: {},
          };
        }
        if (wake2Call === 2) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'w2-2',
                name: 'place_sniper_order',
                arguments: JSON.stringify({
                  symbol: 'ZECUSDT',
                  side: 'long',
                  entryType: 'market',
                  stopLoss: 964.0,
                  leverage: 7,
                  confidence: 88,
                  thesis: 'BTC 止跌且 ZEC 双底企稳，执行多单',
                }),
              },
            ],
            finishReason: 'tool_calls' as const,
            usage: { promptTokens: 1100, completionTokens: 80, totalTokens: 1180, cachedTokens: 880, reasoningTokens: 20 },
            model: 'gemini-neon',
            latencyMs: 40,
            raw: {},
          };
        }
        return {
          text: '11:08 ZECUSDT 多单已成交 @ 993.5，SL=964，TP1=1034.7。',
          finishReason: 'stop' as const,
          usage: { promptTokens: 1200, completionTokens: 45, totalTokens: 1245, cachedTokens: 1050, reasoningTokens: 10 },
          model: 'gemini-neon',
          latencyMs: 25,
          raw: {},
        };
      },
    } as unknown as DecisionModel;

    const res2 = await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'radar_hit',
      model: wake2Model,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 150,
      availableBalance: 150,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [zecHit],
      btcContext: null,
      recentTrades: [],
      pendingEvents: [],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async (dec: Decision) => {
        placedDecisions.push(dec);
        positionStore.insert({
          traderId: trader.id,
          symbol: dec.symbol,
          side: 'long',
          quantity: dec.quantity ?? 0.2,
          entryPrice: 993.5,
          leverage: dec.leverage,
          liquidationPrice: 860,
          marginUsed: 28.4,
          stopLoss: dec.stopLoss ?? 964.0,
          takeProfit: dec.takeProfit ?? 1093.6,
          stopOrderId: null,
          tpOrderId: null,
          entryOrderId: 'zec-open-1',
          openReasoning: dec.reasoning,
        });
        return { action: dec.action, symbol: dec.symbol, status: 'ok', detail: 'ok' };
      },
      timeoutSeconds: 30,
      nowMs: 3_300_000,
    });

    // Verify Wakeup #2 genuinely saw Wakeup #1's WAIT report in its continuous conversation context!
    assert.ok(
      seenMessagesOnWake2[0]!.some(
        (m) => m.role === 'assistant' && m.content.includes('11:04 暂缓 ZECUSDT 多单'),
      ),
    );
    assert.equal(res2.entriesPlaced, 1);
    assert.equal(placedDecisions.length, 1);
    assert.equal(placedDecisions[0]!.stopLoss, 964.0);
    assert.equal(state.positions.ZECUSDT?.stage, 'INITIAL');
    assert.equal(readSniperContext(trader.id).messages.length, 4);

    // Verify rolling automatic compaction cleanly folds old turns when context grows past threshold
    let ctx = readSniperContext(trader.id);
    for (let i = 0; i < 18; i += 1) {
      ctx = await appendAndCompactSniperContext({
        traderId: trader.id,
        persisted: ctx,
        userEventText: `[整点播报 #${i}] 权益 150U`,
        assistantTurnText: `第 ${i} 次整点播报：系统健康，空仓待命。`,
        nowMs: 3_400_000 + i * 3_600_000,
      });
    }
    assert.ok(ctx.compactedTurnCount > 0, 'Expected automatic rolling compaction to trigger');
    assert.ok(ctx.compactedSummary.length > 0);
    assert.ok(ctx.messages.length <= 20);
  } finally {
    closeDb();
  }
});

test('Solo Commander V2 7x24 disk workspace persistence, lessons self-sync, turn alternation guard, and error isolation', async () => {
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-ws-'));
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    // 1. normalizeAlternatingTurns repairs orphan assistant, consecutive same-role, and trailing unpaired user
    const repaired = normalizeAlternatingTurns([
      { role: 'assistant', content: 'orphan leading assistant' },
      { role: 'user', content: 'u1' },
      { role: 'user', content: 'u2' },
      { role: 'tool', content: 'should be stripped' },
      { role: 'assistant', content: 'a1' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'dangling trailing user' },
    ]);
    assert.equal(repaired.length, 2);
    assert.equal(repaired[0]!.role, 'user');
    assert.ok(repaired[0]!.content.includes('u1') && repaired[0]!.content.includes('u2'));
    assert.equal(repaired[1]!.role, 'assistant');
    assert.ok(repaired[1]!.content.includes('a1') && repaired[1]!.content.includes('a2'));

    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'ds41f',
      model: 'deepseek-v4.1-flash',
      baseUrl: 'https://example.com',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 1,
    });
    const trader = traderStore.create({
      name: '动量狙击 · 7x24 持久化单测',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });

    const registry = new SymbolRegistry([]);
    const stubMarket = {
      klines: async () => [],
      ticker24h: async () => [],
      premiumIndex: async () => [],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
      orderBookDepth: async () => null,
    } as unknown as MarketPort;

    // 2. AI invokes update_sniper_lessons (Periodic Self-Sync) -> writes lessons.md + journal.md + state.json
    const state = readSniperState(trader.id);
    let step = 0;
    const lessonModel = {
      chat: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'l1',
                name: 'update_sniper_lessons',
                arguments: JSON.stringify({ action: 'add_lesson', lesson: 'BTC 1m 急砸超 0.3% 时绝不接山寨飞刀' }),
              },
              {
                id: 'l2',
                name: 'update_sniper_lessons',
                arguments: JSON.stringify({ action: 'exclude_symbol', symbol: 'SCAMUSDT' }),
              },
            ],
            finishReason: 'tool_calls' as const,
            usage: { promptTokens: 500, completionTokens: 80, cachedTokens: 0 },
            model: 'deepseek-v4.1-flash',
            latencyMs: 20,
            raw: {},
          };
        }
        return {
          text: '整点播报：已沉淀防飞刀守则并永久排雷 SCAMUSDT。',
          finishReason: 'stop' as const,
          usage: { promptTokens: 600, completionTokens: 60, cachedTokens: 400 },
          model: 'deepseek-v4.1-flash',
          latencyMs: 20,
          raw: {},
        };
      },
    } as unknown as DecisionModel;

    await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'hourly_heartbeat',
      model: lessonModel,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 300,
      availableBalance: 300,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [],
      btcContext: null,
      recentTrades: [],
      pendingEvents: [],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async () => ({ action: 'hold', symbol: '', status: 'skipped', detail: '' }),
      timeoutSeconds: 30,
      nowMs: 4_000_000,
    });
    writeSniperState(trader.id, state);

    assert.ok(state.lessons.includes('BTC 1m 急砸超 0.3% 时绝不接山寨飞刀'));
    assert.ok(state.excludedSymbols.includes('SCAMUSDT'));

    const traderDir = resolveSniperTraderDir(trader.id);
    assert.ok(existsSync(path.join(traderDir, 'journal.md')), 'journal.md must be written to disk');
    assert.ok(existsSync(path.join(traderDir, 'lessons.md')), 'lessons.md must be written to disk');
    assert.ok(existsSync(path.join(traderDir, 'state.json')), 'state.json must be written to disk');
    assert.ok(existsSync(path.join(traderDir, 'context-summary.md')), 'context-summary.md must be written to disk');
    assert.ok(readFileSync(path.join(traderDir, 'lessons.md'), 'utf8').includes('SCAMUSDT'));

    // Verify prefix carries lessons.md inside <CONTEXT_SUMMARY> while systemPrompt stays static
    const prefix = buildSniperConversationPrefix('STATIC_SYS', readSniperContext(trader.id), {
      lessons: state.lessons,
      excludedSymbols: state.excludedSymbols,
    });
    assert.equal(prefix[0]!.content, 'STATIC_SYS');
    assert.ok(prefix[1]!.content.includes('SCAMUSDT') && prefix[1]!.content.includes('山寨飞刀'));

    // 3. Transient LLM error when 0 orders placed MUST NOT pollute persisted conversation turns!
    const beforeMsgs = readSniperContext(trader.id).messages.length;
    const flakyModel = {
      chat: async () => {
        throw new Error('502 Bad Gateway');
      },
    } as unknown as DecisionModel;
    await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'hourly_heartbeat',
      model: flakyModel,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 300,
      availableBalance: 300,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [],
      btcContext: null,
      recentTrades: [],
      pendingEvents: [],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async () => ({ action: 'hold', symbol: '', status: 'skipped', detail: '' }),
      timeoutSeconds: 30,
      nowMs: 4_100_000,
    });
    assert.equal(
      readSniperContext(trader.id).messages.length,
      beforeMsgs,
      'Transient gateway failure with 0 orders must not pollute persistent context history',
    );

    // 4. Rolling compaction writes lossless context-archive.jsonl to disk, uses reasoning-safe maxTokens (>= 4000),
    //    and strips `[已调用工具(...)]` prefix lines when falling back to deterministic summary
    const seenCompactMaxTokens: number[] = [];
    const emptyLengthModel = {
      chat: async (_msgs: unknown, opts?: { maxTokens?: number }) => {
        if (opts?.maxTokens !== undefined) seenCompactMaxTokens.push(opts.maxTokens);
        return {
          text: '',
          finishReason: 'length' as const,
          usage: { promptTokens: 1000, completionTokens: 1500, cachedTokens: 0 },
          model: 'deepseek-v4.1-flash',
          latencyMs: 50,
          raw: {},
        };
      },
    } as unknown as DecisionModel;

    let ctx = readSniperContext(trader.id);
    for (let i = 0; i < 18; i += 1) {
      ctx = await appendAndCompactSniperContext({
        traderId: trader.id,
        persisted: ctx,
        userEventText: `[整点 #${i}] 权益 300U`,
        assistantTurnText: `[已调用工具(4): get_account_status(权益 300U) → get_live_tape(BTC@49500)]\n\n**播报 #${i}｜空仓待命，关键支撑 48,743**`,
        model: emptyLengthModel,
        nowMs: 4_200_000 + i * 3_600_000,
      });
    }
    assert.ok(existsSync(path.join(traderDir, 'context-archive.jsonl')), 'Compacted turns must be archived to disk');
    assert.ok(
      seenCompactMaxTokens.length > 0 && seenCompactMaxTokens.every((n) => n >= 4000),
      `Compaction LLM call must budget >= 4000 tokens for reasoning models (got ${seenCompactMaxTokens.join(',')})`,
    );
    const summaryDisk = readFileSync(path.join(traderDir, 'context-summary.md'), 'utf8');
    assert.ok(summaryDisk.includes('近期折叠要点'));
    assert.ok(summaryDisk.includes('空仓待命，关键支撑 48,743'), 'Fallback summary must retain substantive report text');
    assert.equal(summaryDisk.includes('[已调用工具('), false, 'Fallback summary must strip raw tool-trace prefix');

    // 5. Deleting trader state cleans up disk workspace directory cleanly
    clearSniperState(trader.id);
    assert.equal(existsSync(traderDir), false, 'clearSniperState must remove disk workspace');
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('Solo Commander V2 regression: submitted limit order registers pendingPlan, balanced $127k OB avoids false wall alarm, and 30s guard adopts orphan limits', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-limit-reg-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const model = aiModels.create({
      provider: 'custom',
      label: 'ds41f',
      model: 'workbuddy/deepseek-v4.1-flash',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 1,
    });
    const trader = traderStore.create({
      name: '动量狙击 · 限价回归',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      dryRun: true,
      mode: 'momentum_sniper',
    });

    const registry = new SymbolRegistry([
      {
        symbol: 'ENAUSDT',
        status: 'TRADING',
        baseAsset: 'ENA',
        quoteAsset: 'USDT',
        pricePrecision: 5,
        quantityPrecision: 0,
        stepSize: 1,
        minQty: 1,
        maxQty: 1_000_000,
        minNotional: 5,
        tickSize: 0.0001,
        contractSize: 1,
      },
    ]);

    const buildDownKlines = (count: number, startPx: number, endPx: number, stepMs: number): Kline[] => {
      const out: Kline[] = [];
      for (let i = 0; i < count; i += 1) {
        const frac = i / Math.max(1, count - 1);
        const c = startPx + (endPx - startPx) * frac;
        const o = c * 1.001;
        out.push({
          openTime: 1_700_000_000_000 + i * stepMs,
          closeTime: 1_700_000_000_000 + (i + 1) * stepMs - 1,
          open: o,
          high: o * 1.005,
          low: c * 0.995,
          close: c,
          volume: 100_000,
          quoteVolume: 12_000,
          trades: 500,
          takerBuyBase: 40_000,
          takerBuyQuote: 4_800,
        });
      }
      return out;
    };

    // Balanced ~$300k Top-20 orderbook with one $127k normal level (must NOT be flagged as a scary wall)
    const balancedBids: Array<[number, number]> = [
      [0.1220, 120_000],
      [0.1219, 1_040_000], // ~$126.8k single level
      ...Array.from({ length: 18 }, (_, i) => [0.1218 - i * 0.0001, 10_000] as [number, number]),
    ];
    const balancedAsks: Array<[number, number]> = [
      [0.1221, 120_000],
      [0.1222, 1_000_000],
      ...Array.from({ length: 18 }, (_, i) => [0.1223 + i * 0.0001, 12_000] as [number, number]),
    ];
    const k1h = buildDownKlines(60, 0.126, 0.122, 3_600_000);
    const k15m = buildDownKlines(60, 0.1235, 0.122, 900_000);
    const stubMarket = {
      klines: async (_s: string, iv: string) => (iv === '15m' ? k15m : k1h),
      ticker24h: async () => [{ symbol: 'ENAUSDT', lastPrice: '0.1220', quoteVolume: '150000000', priceChangePercent: '-5.8' }],
      orderBookDepth: async () => ({
        bestBid: 0.1220,
        bestAsk: 0.1221,
        spreadBps: 0.82,
        bids: balancedBids,
        asks: balancedAsks,
      }),
      premiumIndex: async () => [{ symbol: 'ENAUSDT', markPrice: '0.1220', indexPrice: '0.12202', lastFundingRate: '0.000014' }],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
    } as unknown as MarketPort;

    const state = createEmptySniperState(5_000_000);
    let capturedObToolResult = '';
    let capturedFarLimitErr = '';
    let capturedPlaceToolResult = '';
    let round = 0;
    const fakeModel = {
      chat: async (messages: ChatMessage[]) => {
        round += 1;
        if (round === 1) {
          return {
            text: '',
            latencyMs: 5,
            usage: { promptTokens: 100, completionTokens: 20 },
            toolCalls: [{ id: 'tc-ob', name: 'get_orderbook_microstructure', arguments: JSON.stringify({ symbol: 'ENAUSDT' }) }],
          };
        }
        if (round === 2) {
          capturedObToolResult = messages[messages.length - 1]!.content;
          // Attempt a far fishing limit (+1.47% away) -> MUST be rejected by V2 <=0.50% guard
          return {
            text: '',
            latencyMs: 5,
            usage: { promptTokens: 115, completionTokens: 25 },
            toolCalls: [
              {
                id: 'tc-far',
                name: 'place_sniper_order',
                arguments: JSON.stringify({
                  symbol: 'ENAUSDT',
                  side: 'short',
                  entryType: 'limit',
                  entryPrice: 0.1238,
                  stopLoss: 0.1257,
                  leverage: 7,
                  confidence: 85,
                  thesis: '远价钓鱼测试',
                }),
              },
            ],
          };
        }
        if (round === 3) {
          capturedFarLimitErr = messages[messages.length - 1]!.content;
          // Tighten to valid near-shelf limit (+0.33% away) -> MUST succeed and register pendingPlan
          return {
            text: '',
            latencyMs: 5,
            usage: { promptTokens: 120, completionTokens: 30 },
            toolCalls: [
              {
                id: 'tc-place',
                name: 'place_sniper_order',
                arguments: JSON.stringify({
                  symbol: 'ENAUSDT',
                  side: 'short',
                  entryType: 'limit',
                  entryPrice: 0.1224,
                  stopLoss: 0.1246,
                  leverage: 7,
                  confidence: 85,
                  thesis: '近端回踩平台挂限价空单',
                }),
              },
            ],
          };
        }
        capturedPlaceToolResult = messages[messages.length - 1]!.content;
        return {
          text: '已挂近端限价空单 ENAUSDT @ 0.1224。',
          latencyMs: 5,
          usage: { promptTokens: 140, completionTokens: 20 },
        };
      },
    } as unknown as DecisionModel;

    const res = await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'radar_hit',
      model: fakeModel,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 300,
      availableBalance: 300,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [],
      btcContext: null,
      recentTrades: [],
      pendingEvents: [],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async (dec) => {
        // Real pendingEntries.ts inserts pending row AND returns status: 'submitted'
        positionStore.insert({
          traderId: trader.id,
          symbol: dec.symbol,
          side: 'short',
          quantity: dec.quantity ?? 5800,
          entryPrice: dec.limitPrice ?? 0.1224,
          leverage: dec.leverage,
          liquidationPrice: null,
          marginUsed: 101,
          stopLoss: dec.stopLoss,
          takeProfit: dec.takeProfit,
          stopOrderId: null,
          tpOrderId: null,
          status: 'pending',
          entryOrderId: 'paper-pend-1',
          openReasoning: '近端回踩挂单',
        });
        return {
          action: dec.action,
          symbol: dec.symbol,
          status: 'submitted',
          detail: '已挂限价单 @ 0.1224，等待成交',
        };
      },
      timeoutSeconds: 30,
      nowMs: 5_000_000,
    });
    writeSniperState(trader.id, state);

    // 1. Balanced $127k OB must be reported as balanced with zero significant walls
    const obParsed = JSON.parse(capturedObToolResult) as { orderbook: { bookVerdict: string; significantBidWalls: unknown[] } };
    assert.ok(obParsed.orderbook.bookVerdict.includes('均衡无异常挂墙'), `Unexpected bookVerdict: ${obParsed.orderbook.bookVerdict}`);
    assert.equal(obParsed.orderbook.significantBidWalls.length, 0);

    // 1b. Far fishing limit (> 0.50% away) MUST be rejected deterministically by place_sniper_order
    assert.ok(capturedFarLimitErr.includes('远价钓鱼限价单'), `Expected far-limit block, got: ${capturedFarLimitErr}`);

    // 2. status: 'submitted' MUST register pendingPlan, increment limitsPlaced, and return ok:true to AI
    const placeParsed = JSON.parse(capturedPlaceToolResult) as { ok: boolean; restingLimit: boolean };
    assert.equal(placeParsed.ok, true, 'submitted limit order must return ok:true to commander agent');
    assert.equal(placeParsed.restingLimit, true);
    assert.equal(res.limitsPlaced, 1);
    assert.equal(state.stats.limitEntriesPlaced, 1);
    assert.ok(state.pendingPlans.ENAUSDT, 'sniperState.pendingPlans.ENAUSDT must be registered');

    // 3. Orphan pending order adoption + immediate TP1-missed auto-cancel in 30s guard
    delete state.pendingPlans.ENAUSDT;
    writeSniperState(trader.id, state);
    const cancelledSymbols: string[] = [];
    const actions = await applySniperPositionGuardForTrader(
      {
        traderId: trader.id,
        isDryRun: true,
        isBinanceExchange: false,
        broker: {
          // Price dropped below TP1 (~0.11958) without filling limit @ 0.1224 -> must adopt & auto-cancel!
          getMarkPrice: async () => 0.1190,
        } as unknown as BrokerPort,
        registry,
        emit: () => undefined,
        executeReduce: async () => ({ action: 'reduce_position', symbol: '', status: 'ok', detail: '' }),
        executeCancelPending: async (dec: Decision) => {
          cancelledSymbols.push(dec.symbol);
          const p = positionStore.pending(trader.id).find((row) => row.symbol === dec.symbol);
          if (p) positionStore.close(p.id);
          return { action: 'cancel_pending', symbol: dec.symbol, status: 'ok', detail: dec.reasoning };
        },
        replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
      },
      5_060_000,
    );
    assert.equal(actions, 1);
    assert.deepEqual(cancelledSymbols, ['ENAUSDT']);
    const afterState = readSniperState(trader.id);
    assert.equal(afterState.pendingPlans.ENAUSDT, undefined);
    assert.ok(afterState.pendingEvents.some((e) => e.kind === 'limit_cancelled' && e.symbol === 'ENAUSDT'));

    // 4. Brand-new bot's VERY FIRST closed trade (lastNotifiedTradeId === 0, lastWakeAtMs > 0) MUST NOT be swallowed!
    afterState.lastNotifiedTradeId = 0;
    afterState.lastWakeAtMs = 5_000_000;
    afterState.pendingEvents = [];
    writeSniperState(trader.id, afterState);

    tradeStore.insert({
      traderId: trader.id,
      symbol: 'STRKUSDT',
      side: 'long',
      entryPrice: 0.07868,
      exitPrice: 0.07671,
      quantity: 6828,
      leverage: 7,
      grossPnl: -13.45,
      entryFee: 0.26,
      exitFee: 0.26,
      closeReason: 'stop_loss',
      openedAt: new Date(5_000_000).toISOString(),
      closedAt: new Date(5_120_000).toISOString(),
      exitOrderId: 'sl-close-1',
    });

    const closeGuardActions = await applySniperPositionGuardForTrader(
      {
        traderId: trader.id,
        isDryRun: true,
        isBinanceExchange: false,
        broker: { getMarkPrice: async () => 0.076 } as unknown as BrokerPort,
        registry,
        emit: () => undefined,
        executeReduce: async () => ({ action: 'reduce_position', symbol: '', status: 'ok', detail: '' }),
        executeCancelPending: async () => ({ action: 'cancel_pending', symbol: '', status: 'ok', detail: '' }),
        replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
      },
      5_125_000,
    );
    assert.equal(closeGuardActions, 1, 'First closed trade must trigger immediate 30s guard wakeup');
    const postCloseState = readSniperState(trader.id);
    assert.ok(postCloseState.lastNotifiedTradeId > 0);
    assert.ok(postCloseState.pendingEvents.some((e) => e.kind === 'position_closed' && e.symbol === 'STRKUSDT'));
    assert.ok(
      readFileSync(path.join(resolveSniperTraderDir(trader.id), 'journal.md'), 'utf8').includes('| CLOSE | STRKUSDT |'),
      'First closed trade must be written to journal.md',
    );
    // Next guard tick must be idempotent (0 duplicate events)
    const repeatActions = await applySniperPositionGuardForTrader(
      {
        traderId: trader.id,
        isDryRun: true,
        isBinanceExchange: false,
        broker: { getMarkPrice: async () => 0.076 } as unknown as BrokerPort,
        registry,
        emit: () => undefined,
        executeReduce: async () => ({ action: 'reduce_position', symbol: '', status: 'ok', detail: '' }),
        executeCancelPending: async () => ({ action: 'cancel_pending', symbol: '', status: 'ok', detail: '' }),
        replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
      },
      5_155_000,
    );
    assert.equal(repeatActions, 0);
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('Solo Commander V2 regression: preserves real BTC bias4h (no fake 4H=S from 1H=S) and suppresses 3m WAIT re-wake spam', () => {
  // 1. Real BTC 4H=M + 1H=S must NOT trigger BTC 4H+1H macro bear headwind rejection on alt LONG
  const kFlat: Kline[] = Array.from({ length: 20 }, (_, i) => ({
    openTime: i * 3_600_000,
    open: 0.128,
    high: 0.1292,
    low: 0.1275,
    close: 0.1288,
    volume: 1000,
    closeTime: (i + 1) * 3_600_000,
    quoteVolume: 128.8,
    trades: 100,
    takerBuyBase: 550,
    takerBuyQuote: 70.8,
  }));
  const enaHit: SniperRadarHit = {
    symbol: 'ENAUSDT',
    side: 'long',
    dir: 'BBB',
    chg24hPct: 5.5,
    vol24hM: 110,
    lastPrice: 0.1288,
    markPrice: 0.1288,
    indexPrice: 0.1289,
    basisPct: -0.04,
    eff1h: 0.61,
    eff15m: 0.08,
    atr1hPct: 1.67,
    rsi1h: 69,
    rsi15m: 50,
    distEma9Pct: 0.6,
    fundingPct: 0.005,
    score: 26.3,
    k4h: kFlat,
    k1h: kFlat,
    k15m: kFlat,
  };
  const neutral4hVerdict = evaluateSniperMicrostructurePure({
    hit: enaHit,
    btcContext: {
      price: 49_146,
      chg15mPct: 0.05,
      chg1hPct: 0.2,
      bias4h: 'M',
      bias1h: 'S',
      bias15m: 'M',
      btc15mGreen: true,
      btc1hGreen: true,
      tapeAlert: 'none',
    },
    depth: null,
  });
  assert.equal(neutral4hVerdict.approved, true, 'BTC 4H=M + 1H=S must NOT be falsely rejected as 4H+1H bear headwind');

  const realBear4hVerdict = evaluateSniperMicrostructurePure({
    hit: enaHit,
    btcContext: {
      price: 49_146,
      chg15mPct: -0.1,
      chg1hPct: -0.3,
      bias4h: 'S',
      bias1h: 'S',
      bias15m: 'S',
      btc15mGreen: false,
      btc1hGreen: false,
      tapeAlert: 'none',
    },
    depth: null,
  });
  assert.equal(realBear4hVerdict.approved, false, 'Genuine BTC 4H=S + 1H=S must still block counter-trend alt LONG');

  // 2. Per-symbol WAIT/REJECT anti-spam cooldown in 3m background radar
  const t0 = 10_000_000;
  const watchNotes = {
    ENAUSDT: {
      symbol: 'ENAUSDT',
      side: 'long' as const,
      note: '等待突破 0.13116 或回踩 0.1270',
      price: 0.1288,
      atMs: t0,
      action: 'wait' as const,
    },
  };
  // 3m later, only +0.18% drift -> suppressed!
  assert.equal(
    isSniperHitSuppressedByWatchNote({ symbol: 'ENAUSDT', side: 'long', lastPrice: 0.12903 }, watchNotes, t0 + 180_000),
    true,
    'Sideways <1% drift within 30m must be suppressed to avoid burning tokens',
  );
  // 6m later, genuine +1.5% breakout -> immediately penetrates cooldown!
  assert.equal(
    isSniperHitSuppressedByWatchNote({ symbol: 'ENAUSDT', side: 'long', lastPrice: 0.1308 }, watchNotes, t0 + 360_000),
    false,
    'Genuine >=1% breakout/pullback must immediately bypass WAIT cooldown',
  );
  // 6m later, direction flips to SHORT -> immediately penetrates cooldown!
  assert.equal(
    isSniperHitSuppressedByWatchNote({ symbol: 'ENAUSDT', side: 'short', lastPrice: 0.1288 }, watchNotes, t0 + 360_000),
    false,
    'Opposite direction signal must bypass WAIT cooldown',
  );
  // 31m later -> cooldown expired!
  assert.equal(
    isSniperHitSuppressedByWatchNote({ symbol: 'ENAUSDT', side: 'long', lastPrice: 0.1289 }, watchNotes, t0 + 31 * 60_000),
    false,
    'Cooldown must expire after 30 minutes',
  );

  // 3. Persisted lastBtcContext round-trip preserves real bias4h
  initDb(':memory:');
  try {
    const m = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const tr = traderStore.create({
      name: 'BTC4H持久化测试',
      exchangeAccountId: null,
      aiModelId: m.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const s = createEmptySniperState(t0);
    s.lastBtcContext = {
      price: 49_200,
      chg15mPct: 0.1,
      chg1hPct: 0.2,
      bias4h: 'M',
      bias1h: 'S',
      bias15m: 'B',
      tapeAlert: 'none',
    };
    writeSniperState(tr.id, s);
    const loaded = readSniperState(tr.id);
    assert.equal(loaded.lastBtcContext?.bias4h, 'M');
    assert.equal(loaded.lastBtcContext?.bias1h, 'S');
  } finally {
    closeDb();
  }
});

test('Solo Commander V2 regression: strips synthetic tool headers and forces real tool call when model hallucinates 0-tool trace', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-halluc-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    // 1. Legacy persisted synthetic `[已调用工具(...)]` prefix is stripped cleanly on normalization
    const cleaned = normalizeAlternatingTurns([
      { role: 'user', content: '[02:00 整点播报]' },
      {
        role: 'assistant',
        content:
          '[已调用工具(2): get_account_status(权益 285.99U) → get_live_tape(BTC@49100)]\n**02:00 整点播报｜空仓待命**',
      },
    ]);
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[1]!.content.includes('[已调用工具('), false);
    assert.equal(cleaned[1]!.content, '**02:00 整点播报｜空仓待命**');

    // 2. Model attempts 0-tool hallucinated trace on Round 1 -> intercepted and forced to invoke real tool on Round 2
    const m = aiModels.create({
      provider: 'custom',
      label: 'ds41f',
      model: 'workbuddy/deepseek-v4.1-flash',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '零工具幻觉拦截单测',
      exchangeAccountId: null,
      aiModelId: m.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const registry = new SymbolRegistry([]);
    const stubMarket = {
      klines: async () => [],
      ticker24h: async () => [],
      premiumIndex: async () => [],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
      orderBookDepth: async () => null,
    } as unknown as MarketPort;

    let callStep = 0;
    const seenPrompts: string[] = [];
    const hallucinatingThenRealModel = {
      chat: async (msgs: ChatMessage[]) => {
        callStep += 1;
        seenPrompts.push(msgs[msgs.length - 1]?.content ?? '');
        if (callStep === 1) {
          // Simulates exact 03:00 production hallucination: 0 toolCalls, fake `[已调用工具(2): ...]` text
          return {
            text: '[已调用工具(2): get_account_status(权益 285.99U) → get_live_tape(BTCUSDT@49135.3)]\n**03:00 假播报**',
            toolCalls: [],
            finishReason: 'stop' as const,
            usage: { promptTokens: 400, completionTokens: 80, cachedTokens: 300 },
            model: 'workbuddy/deepseek-v4.1-flash',
            latencyMs: 30,
            raw: {},
          };
        }
        if (callStep === 2) {
          return {
            text: '',
            toolCalls: [{ id: 'real-1', name: 'get_account_status', arguments: '{}' }],
            finishReason: 'tool_calls' as const,
            usage: { promptTokens: 500, completionTokens: 40, cachedTokens: 300 },
            model: 'workbuddy/deepseek-v4.1-flash',
            latencyMs: 25,
            raw: {},
          };
        }
        return {
          text: '**03:00 真实核验播报｜权益 285.99U，空仓待命**',
          toolCalls: [],
          finishReason: 'stop' as const,
          usage: { promptTokens: 600, completionTokens: 50, cachedTokens: 450 },
          model: 'workbuddy/deepseek-v4.1-flash',
          latencyMs: 25,
          raw: {},
        };
      },
    } as unknown as DecisionModel;

    const state = readSniperState(trader.id);
    const res = await runSniperCommanderAgent({
      traderId: trader.id,
      traderName: trader.name,
      trigger: 'hourly_heartbeat',
      model: hallucinatingThenRealModel,
      market: stubMarket,
      registry,
      profile: MOMENTUM_SNIPER_PROFILES.balanced,
      sniperState: state,
      equity: 285.99,
      availableBalance: 285.99,
      maxPositions: 3,
      maxHeatPct: 12,
      maxEntriesThisCycle: 2,
      breakerBlocked: false,
      breakerReason: null,
      positionModeBlocked: null,
      radarHits: [],
      btcContext: null,
      recentTrades: [],
      pendingEvents: [],
      exchangeMaxLeverageOf: () => 20,
      isInCooldown: () => false,
      executeOpen: async () => ({ action: 'hold', symbol: '', status: 'skipped', detail: '' }),
      timeoutSeconds: 30,
      nowMs: 6_000_000,
    });

    assert.equal(callStep, 3, 'Must intercept 0-tool hallucination and force real tool call');
    assert.ok(seenPrompts[1]!.includes('系统硬拦截'), 'Steer prompt must warn against 0-tool fabrication');
    assert.equal(res.toolTrace.length, 1);
    assert.equal(res.toolTrace[0]!.tool, 'get_account_status');
    assert.equal(res.finalReport.includes('[已调用工具('), false);
    const savedCtx = readSniperContext(trader.id);
    assert.equal(savedCtx.messages.length, 2);
    assert.equal(savedCtx.messages[1]!.content.includes('[已调用工具('), false, 'Persisted context must NEVER carry synthetic tool headers');
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('★★★ 动量狙击无锁并发池遇 429 瞬时全池熔断 + 工作区文件未变零磁盘重写', async () => {
  // 1. 429 瞬时全池熔断校验
  let klinesDispatched = 0;
  const mockMarket = {
    ticker24h: async () =>
      Array.from({ length: 40 }, (_, i) => ({
        symbol: `POOL${i}USDT`,
        quoteVolume: String((300 - i) * 1_000_000),
        lastPrice: '10',
        priceChangePercent: '3',
      })),
    premiumIndex: async () => [],
    klines: async (sym: string) => {
      if (sym === 'BTCUSDT') return [];
      klinesDispatched += 1;
      if (klinesDispatched === 3) {
        throw new Error('HTTP 429 Too Many Requests (-1003)');
      }
      await new Promise((r) => setTimeout(r, 15));
      return [];
    },
  } as unknown as MarketPort;

  await assert.rejects(
    () =>
      scanSniperRadarShared({
        exchangeKey: 'test-429',
        market: mockMarket,
        thresholds: {
          minVol24hM: 80,
          minEff1h: 0.48,
          minAtr1hPct: 1.25,
          maxAtr1hPct: 4.8,
          maxDistEma9Pct: 1.0,
        },
        bypassCache: true,
      }),
    /429/,
  );
  assert.ok(
    klinesDispatched < 25,
    `遇 429 后并发池必须立刻停止继续分发后续标的（实际分发 ${klinesDispatched}/40）`,
  );

  // 2. 工作区文件未变跳过重写，内容变更立即落盘
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-memo-'));
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  process.env.AQ_SNIPER_DIR = tmpDir;
  try {
    syncSniperLessonsFile(999, {
      lessons: ['守则A'],
      excludedSymbols: ['STARUSDT'],
      updatedAtMs: 1_000_000,
    });
    syncSniperContextSummaryFile(999, {
      compactedSummary: 'summary-v1',
      compactedTurnCount: 10,
      totalWakeups: 15,
      activeMessageCount: 8,
      updatedAtMs: 1_000_000,
    });
    const lessonsPath = path.join(resolveSniperTraderDir(999), 'lessons.md');
    const summaryPath = path.join(resolveSniperTraderDir(999), 'context-summary.md');
    const stL1 = statSync(lessonsPath);
    const stS1 = statSync(summaryPath);

    // 仅 updatedAtMs 变化而内容未变时，不应触发磁盘重写（mtimeMs / ino 保持不变）
    await new Promise((r) => setTimeout(r, 25));
    syncSniperLessonsFile(999, {
      lessons: ['守则A'],
      excludedSymbols: ['STARUSDT'],
      updatedAtMs: 2_000_000,
    });
    syncSniperContextSummaryFile(999, {
      compactedSummary: 'summary-v1',
      compactedTurnCount: 10,
      totalWakeups: 15,
      activeMessageCount: 8,
      updatedAtMs: 2_000_000,
    });
    assert.equal(statSync(lessonsPath).mtimeMs, stL1.mtimeMs, 'lessons 未变时不得重写磁盘');
    assert.equal(statSync(summaryPath).mtimeMs, stS1.mtimeMs, 'context-summary 未变时不得重写磁盘');

    // 内容变化后立即原子更新落盘
    syncSniperLessonsFile(999, {
      lessons: ['守则A', '守则B'],
      excludedSymbols: ['STARUSDT'],
      updatedAtMs: 3_000_000,
    });
    assert.ok(readFileSync(lessonsPath, 'utf8').includes('守则B'));
  } finally {
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('★★★ Stage 2B #314 P0-1: atomic tp2GrandSlamCount, 0-Token L2 dedup, ai_ttft_ms propagation, and sniper pending timeout guard', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-p01-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'deepseek-v4.1-flash',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '阶段2B-P01回归',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });

    // 1. tp2GrandSlamCount increments atomically inside syncClosedSniperTrades + skips manual_partial duplicate + attaches counterfactuals
    const state = createEmptySniperState(10_000_000);
    state.lastWakeAtMs = 10_000_000;
    state.positions.SOLUSDT = {
      symbol: 'SOLUSDT',
      side: 'long',
      stage: 'SHELF2_LOCKED_TP1',
      entryPrice: 100,
      initialQty: 3,
      tp1Qty: 1.35,
      leverage: 7,
      initialSl: 97.5,
      bePlusSl: 100.15,
      tp1Price: 103.2,
      shelf2Trigger: 105.6,
      tp2Price: 108.0,
      initialRiskUsd: 7.5,
      radarScore: 44,
      atr1hPct: 2.2,
      basisPct: -0.02,
      top20Imb: 0.14,
      openedAtMs: 10_000_000,
      lastGuardAtMs: 13_600_000,
      tp1FilledAtMs: 11_800_000,
      shelf2TrailedAtMs: 12_900_000,
      peakMfeR: 3.24,
      worstMaeR: 0.21,
      minDistToTp1Pct: 0,
    };
    writeSniperState(trader.id, state);

    tradeStore.insert({
      traderId: trader.id,
      symbol: 'SOLUSDT',
      side: 'long',
      entryPrice: 100,
      exitPrice: 103.2,
      quantity: 1.35,
      leverage: 7,
      grossPnl: 4.32,
      entryFee: 0.06,
      exitFee: 0.03,
      closeReason: 'manual_partial',
      openedAt: new Date(10_000_000).toISOString(),
      closedAt: new Date(11_800_000).toISOString(),
      exitOrderId: 'tp1-partial-1',
    });
    tradeStore.insert({
      traderId: trader.id,
      symbol: 'SOLUSDT',
      side: 'long',
      entryPrice: 100,
      exitPrice: 108.0,
      quantity: 1.65,
      leverage: 7,
      grossPnl: 13.2,
      entryFee: 0.08,
      exitFee: 0.04,
      closeReason: 'take_profit',
      openedAt: new Date(10_000_000).toISOString(),
      closedAt: new Date(13_600_000).toISOString(),
      exitOrderId: 'tp2-close-1',
    });

    const syncedCount = syncClosedSniperTrades(trader.id, state, 13_605_000);
    assert.equal(syncedCount, 1, 'manual_partial 必须跳过，仅 take_profit 产出 position_closed 事件');
    assert.equal(state.stats.tp2GrandSlamCount, 1, 'take_profit 必须原子递增 tp2GrandSlamCount');
    const closeEv = state.pendingEvents.find((e) => e.kind === 'position_closed' && e.symbol === 'SOLUSDT');
    assert.ok(closeEv, '必须生成 position_closed 待复盘事件');
    assert.equal(closeEv.peakMfeR, 3.24);
    assert.equal(closeEv.worstMaeR, 0.21);
    assert.equal(closeEv.minDistToTp1Pct, 0);
    assert.equal(closeEv.holdHours, 1);
    assert.equal(closeEv.closeReason, 'take_profit');
    // 幂等重跑不得重复计数
    assert.equal(syncClosedSniperTrades(trader.id, state, 13_610_000), 0);
    assert.equal(state.stats.tp2GrandSlamCount, 1);

    // 2. 0-Token path reuses wakeEvent.microVerdicts (orderBookDepth called ONCE, never twice)
    let depthCalls = 0;
    const mkTrendBars = (n: number, start: number, step: number, ms: number): Kline[] =>
      Array.from({ length: n }, (_, i) => {
        const o = start + i * step;
        const c = o + step * 0.85;
        return {
          openTime: 1_700_000_000_000 + i * ms,
          closeTime: 1_700_000_000_000 + (i + 1) * ms - 1,
          open: o,
          high: c + step * 0.15,
          low: o - step * 0.1,
          close: c,
          volume: 1000,
          quoteVolume: 1_000_000,
          trades: 100,
          takerBuyBase: 600,
          takerBuyQuote: 600_000,
        };
      });
    const registry = new SymbolRegistry([
      {
        symbol: 'AVAXUSDT',
        status: 'TRADING',
        baseAsset: 'AVAX',
        quoteAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 1,
        tickSize: 0.01,
        stepSize: 0.1,
        minQty: 0.1,
        maxQty: 100_000,
        minNotional: 5,
        contractSize: 1,
      },
    ]);
    const hit: SniperRadarHit = {
      symbol: 'AVAXUSDT',
      side: 'long',
      dir: 'BBB',
      score: 48,
      lastPrice: 40.0,
      markPrice: 40.0,
      indexPrice: 40.02,
      chg24hPct: 9.5,
      vol24hM: 450,
      eff1h: 0.62,
      eff15m: 0.25,
      atr1hPct: 2.3,
      rsi1h: 64,
      rsi15m: 58,
      distEma9Pct: 0.2,
      fundingPct: 0.008,
      basisPct: -0.05,
      k4h: mkTrendBars(30, 34, 0.2, 4 * 3_600_000),
      k1h: mkTrendBars(30, 37, 0.1, 3_600_000),
      k15m: mkTrendBars(30, 39, 0.03, 900_000),
    };
    const stubMarket = {
      klines: async () => hit.k1h,
      ticker24h: async () => [{ symbol: 'AVAXUSDT', lastPrice: '40.0', quoteVolume: '450000000', priceChangePercent: '9.5' }],
      premiumIndex: async () => [{ symbol: 'AVAXUSDT', markPrice: '40.0', indexPrice: '40.02', lastFundingRate: '0.00008' }],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
      orderBookDepth: async () => {
        depthCalls += 1;
        return {
          bestBid: 39.99,
          bestAsk: 40.0,
          spreadBps: 2.5,
          bids: Array.from({ length: 20 }, (_, i) => [39.99 - i * 0.01, 500] as [number, number]),
          asks: Array.from({ length: 20 }, (_, i) => [40.0 + i * 0.01, 450] as [number, number]),
        };
      },
    } as unknown as MarketPort;

    const precomputedMicro = evaluateSniperMicrostructurePure({
      hit,
      btcContext: null,
      depth: {
        symbol: 'AVAXUSDT',
        bestBid: 39.99,
        bestAsk: 40.0,
        midPrice: 39.995,
        spreadBps: 2.5,
        bidNotional05Pct: 400_000,
        askNotional05Pct: 360_000,
        imbalance05Pct: 0.05,
        bidNotional1Pct: 400_000,
        askNotional1Pct: 360_000,
        fetchedAtMs: 14_000_000,
        bids: Array.from({ length: 20 }, (_, i) => [39.99 - i * 0.01, 500] as [number, number]),
        asks: Array.from({ length: 20 }, (_, i) => [40.0 + i * 0.01, 450] as [number, number]),
      },
    });
    const zeroTokenCfg = {
      ...buildMomentumSniperDefaultConfig('balanced'),
      sniperAiConfirm: { enabled: false, timeoutSeconds: 240, fallbackOnError: 'reject' as const },
    };
    const progress0 = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [],
      aiLatencyMs: 0,
      aiTtftMs: null as number | null,
      error: null,
    };
    await runMomentumSniperCycleForTrader(
      {
        trader,
        isDryRun: true,
        isBinanceExchange: false,
        status: 'running',
        market: stubMarket,
        broker: {
          getMarkPrice: async () => 40.0,
          getAccountState: async () => ({ equity: 300, availableBalance: 300, walletBalance: 300, unrealizedPnl: 0, marginUsed: 0, openOrderMargin: 0 }),
        } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => undefined,
        emit: () => undefined,
        withExchangeWriteLock: (fn) => fn(),
        effectivePositions: async () => [],
        toPositionView: () => ({} as never),
        resolveCircuitBreakerHighWater: async () => 300,
        isInCooldown: () => false,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => undefined,
        recordEquity: async () => undefined,
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
      },
      {
        cycleNumber: 2,
        config: zeroTokenCfg,
        account: { equity: 300, availableBalance: 300, walletBalance: 300, unrealizedPnl: 0, marginUsed: 0, openOrderMargin: 0 },
        highWater: 300,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: progress0,
        state: { phase: 'market' },
        wakeEvent: {
          kind: 'radar_hit',
          hits: [hit],
          btcContext: null,
          microVerdicts: { AVAXUSDT: precomputedMicro },
        },
        nowMs: 14_000_000,
      },
    );
    assert.equal(depthCalls, 0, '0-Token 主循环复用 wakeEvent.microVerdicts 时严禁重复拉 L2 盘口');

    // 3. ai_ttft_ms propagation in AI Commander branch
    const aiCfg = buildMomentumSniperDefaultConfig('balanced');
    const ttftModel = {
      chat: async () => ({
        text: '启动自检完毕，空仓待命。',
        toolCalls: [],
        latencyMs: 420,
        ttftMs: 185,
        usage: { promptTokens: 300, completionTokens: 40, cachedTokens: 200 },
      }),
    } as unknown as DecisionModel;
    const progressAi = {
      systemPrompt: '',
      userPrompt: '',
      cotTrace: '',
      rawResponse: '',
      decisions: [] as Decision[],
      candidateSymbols: [] as string[],
      executionLog: [],
      aiLatencyMs: 0,
      aiTtftMs: null as number | null,
      error: null,
    };
    await runMomentumSniperCycleForTrader(
      {
        trader,
        isDryRun: true,
        isBinanceExchange: false,
        status: 'running',
        model: ttftModel,
        market: stubMarket,
        broker: {
          getMarkPrice: async () => 40.0,
          getAccountState: async () => ({ equity: 300, availableBalance: 300, walletBalance: 300, unrealizedPnl: 0, marginUsed: 0, openOrderMargin: 0 }),
        } as unknown as BrokerPort,
        registry,
        risk: new RiskEngine(),
        positionModeBlocked: null,
        setPositionModeBlocked: () => undefined,
        emit: () => undefined,
        withExchangeWriteLock: (fn) => fn(),
        effectivePositions: async () => [],
        toPositionView: () => ({} as never),
        resolveCircuitBreakerHighWater: async () => 300,
        isInCooldown: () => false,
        exchangeMaxLeverageOf: () => 20,
        reconcilePositions: async () => undefined,
        recordEquity: async () => undefined,
        executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        executeOpen: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
        replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
      },
      {
        cycleNumber: 1,
        config: aiCfg,
        account: { equity: 300, availableBalance: 300, walletBalance: 300, unrealizedPnl: 0, marginUsed: 0, openOrderMargin: 0 },
        highWater: 300,
        dailyRealizedPnl: 0,
        livePositions: [],
        localPositions: [],
        entriesLastHour: 0,
        progress: progressAi,
        state: { phase: 'market' },
        wakeEvent: { kind: 'startup_check' },
        nowMs: 14_100_000,
      },
    );
    assert.equal(progressAi.aiTtftMs, 185, 'agentRes.ttftMs 必须透传至 progress.aiTtftMs 闭合 #318 实盘 null 缺口');

    // 4. Generic expireStalePendingEntries MUST skip 35m pending limit orders in momentum_sniper mode!
    const oldOpenedAt = new Date(Date.now() - 35 * 60_000).toISOString();
    const pendId = positionStore.insert({
      traderId: trader.id,
      symbol: 'AVAXUSDT',
      side: 'long',
      quantity: 5,
      entryPrice: 39.8,
      leverage: 7,
      liquidationPrice: null,
      marginUsed: 28.4,
      stopLoss: 38.8,
      takeProfit: 43.0,
      stopOrderId: null,
      tpOrderId: null,
      status: 'pending',
      entryOrderId: 'pend-35m-1',
      openReasoning: '狙击 120m 回踩挂单',
    });
    getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', oldOpenedAt, pendId);
    let cancelCalls = 0;
    const sniperAuto = new AutoTrader({
      trader,
      config: {
        ...aiCfg,
        riskControl: { ...aiCfg.riskControl, pendingEntryTimeoutMinutes: 30 },
      },
      registry,
      market: stubMarket,
      marketData: new MarketDataService(stubMarket, registry),
      broker: {
        cancelOrder: async () => {
          cancelCalls += 1;
          return true;
        },
      } as unknown as BrokerPort,
      model: ttftModel,
    });
    const expired = await (sniperAuto as unknown as { expireStalePendingEntries: () => Promise<number> }).expireStalePendingEntries();
    assert.equal(expired, 0, '狙击模式下通用挂单超时必须跳过，不得在 30m 暗杀 120m 限价单');
    assert.equal(cancelCalls, 0);
    assert.equal(positionStore.pending(trader.id).length, 1);
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('★★★ Stage 2B #314 P0-2: native LIMIT GTX 45% Maker TP1, place-new-before-cancel-old SL (-4130 fallback), and Crossing Limit / Modify Pending', async () => {
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '阶段2B-P02原生3Bracket',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 500,
      paperStartingBalance: 500,
      mode: 'momentum_sniper',
      dryRun: false,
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
    positionStore.insert({
      traderId: trader.id,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 3.0,
      entryPrice: 100,
      leverage: 7,
      liquidationPrice: null,
      marginUsed: 42.85,
      stopLoss: 97.5,
      takeProfit: 108.5,
      stopOrderId: 'old-sl-1',
      tpOrderId: 'tp2-1',
      entryOrderId: 'ent-1',
      openReasoning: 'test',
    });

    const opLog: string[] = [];
    const recordedOrders: Array<{ type: string; status: string; price: number | null; quantity: number }> = [];
    let simulate4130Once = false;
    let nextId = 100;

    const makeProtCtx = (): ProtectionFlowContext => ({
      traderId: trader.id,
      traderMode: 'momentum_sniper',
      isDryRun: false,
      broker: {
        getOpenOrders: async () => [],
        getOpenAlgoOrders: async () => [
          {
            algoId: 'old-sl-1',
            symbol: 'SOLUSDT',
            side: 'SELL',
            orderType: 'STOP_MARKET',
            algoStatus: 'NEW',
            triggerPrice: '97.5',
            closePosition: true,
          },
        ],
        cancelOrder: async (_sym: string, id: string) => {
          opLog.push(`cancel:${id}`);
          return true;
        },
        placeOrder: async (req: {
          type: string;
          timeInForce?: string;
          quantity?: number;
          price?: number;
          triggerPrice?: number;
          reduceOnly?: boolean;
        }) => {
          if (req.type === 'STOP_MARKET' && simulate4130Once) {
            simulate4130Once = false;
            opLog.push(`place_fail_4130:${req.triggerPrice}`);
            throw new Error('Binance API -4130: An open stop or take profit order with closePosition=true already exists');
          }
          nextId += 1;
          const id = `ord-${nextId}`;
          opLog.push(
            req.type === 'LIMIT'
              ? `place:LIMIT:${req.timeInForce}:${req.quantity}@${req.price}:reduceOnly=${String(req.reduceOnly)}`
              : `place:${req.type}@${req.triggerPrice}`,
          );
          return {
            id,
            status: 'NEW',
            terminal: false,
            executedQty: 0,
            avgPrice: 0,
            price: req.price,
            triggerPrice: req.triggerPrice,
            raw: {},
          };
        },
      } as unknown as BrokerPort,
      registry,
      lastManagedRadarBySymbol: new Map(),
      lastAtr15mBySymbol: new Map(),
      effectiveConfig: () => buildMomentumSniperDefaultConfig('balanced'),
      emit: () => undefined,
      emitOnChange: () => undefined,
      recordOrder: (inp) => {
        recordedOrders.push({ type: inp.type, status: inp.status, price: inp.price, quantity: inp.quantity });
        orderStore.insert({
          traderId: inp.traderId,
          exchangeOrderId: inp.exchangeOrderId,
          clientOrderId: inp.clientOrderId,
          symbol: inp.symbol,
          side: inp.side,
          type: inp.type,
          purpose: inp.purpose,
          quantity: inp.quantity,
          price: inp.price,
          stopPrice: inp.triggerPrice,
          status: inp.status,
          avgPrice: inp.avgPrice,
          filledQty: inp.filledQty,
          fee: inp.fee ?? 0,
          error: inp.error ?? null,
          rawResponse: inp.raw ?? null,
        });
      },
      otherTraderOpenSymbolsOnAccount: () => new Set(),
      effectivePositions: async () => [],
      feeForOrder: async () => 0,
      settlementFeeOf: () => 0,
      dryRunRoundTripFee: () => ({ entryFee: 0, exitFee: 0 }),
      entryFeeExtra: () => undefined,
      bookClosedPosition: async () => ({ netPnl: 0, grossPnl: 0, exitPrice: 0, quantity: 0 }),
      bookVanishedPosition: async () => undefined,
      settleStaleOrders: async () => 0,
      lastFillFor: async () => ({ price: 100, fee: 0 }),
      toPositionView: () => ({} as never),
    });

    // 1. Native LIMIT GTX 45% reduceOnly Maker TP1 (must NOT cancel existing SL/TP2!)
    const protCtx = makeProtCtx();
    const tp1Res = await placeSniperMakerTp1ForTrader(protCtx, {
      symbol: 'SOLUSDT',
      side: 'long',
      tp1Price: 103.5,
      tp1Qty: 1.35,
      traderId: trader.id,
    });
    assert.ok(tp1Res?.id, '实盘必须成功挂出原生 LIMIT GTX 45% Maker TP1');
    assert.deepEqual(opLog, ['place:LIMIT:GTX:1.35@103.5:reduceOnly=true']);

    // 2. Move SL with zero-naked-window (place NEW STOP_MARKET BEFORE canceling OLD STOP_MARKET)
    opLog.length = 0;
    const rep1 = await replaceProtectionForTrader(protCtx, {
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 1.65,
      stop: 100.15,
      target: null,
      traderId: trader.id,
      preserveTarget: { target: 108.5, tpOrderId: 'tp2-1' },
    });
    assert.equal(rep1.stopPlaced, true);
    assert.deepEqual(opLog, ['place:STOP_MARKET@100.15', 'cancel:old-sl-1'], '挪止损必须先挂新再撤旧（零裸窗）');

    // 3. Binance -4130 graceful fallback: attempt place -> -4130 -> cancel old -> place new!
    opLog.length = 0;
    simulate4130Once = true;
    const rep2 = await replaceProtectionForTrader(protCtx, {
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 1.65,
      stop: 103.5,
      target: null,
      traderId: trader.id,
      preserveTarget: { target: 108.5, tpOrderId: 'tp2-1' },
    });
    assert.equal(rep2.stopPlaced, true);
    assert.deepEqual(rep2.failures, [], '撞 -4130 优雅回退成功后不应残留误报 failures');
    assert.deepEqual(
      opLog,
      ['place_fail_4130:103.5', 'cancel:old-sl-1', 'place:STOP_MARKET@103.5'],
      '撞 -4130 必须自动回退为先撤旧单再挂新单',
    );

    // 4. Crossing Limit on spike -> refuses to chase, rests as pending limit (status: 'submitted')
    const dryTrader = traderStore.create({
      name: '跨盘口限价测试',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 500,
      paperStartingBalance: 500,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const spikeAuto = new AutoTrader({
      trader: dryTrader,
      config: buildMomentumSniperDefaultConfig('balanced'),
      registry,
      market: {
        klines: async () => [],
        ticker24h: async () => [],
        premiumIndex: async () => [],
      } as unknown as MarketPort,
      marketData: new MarketDataService({} as MarketPort, registry),
      broker: {
        setMarginType: async () => true,
        setLeverage: async (_s: string, l: number) => ({ ok: true, leverage: l }),
        getMarkPrice: async () => 100.8, // Spiked past cap 100.15!
        placeOrder: async (req: { price?: number }) => ({
          id: 'cross-rest-1',
          status: 'NEW',
          terminal: false,
          executedQty: 0,
          avgPrice: 0,
          price: req.price,
          raw: {},
        }),
      } as unknown as BrokerPort,
      model: { complete: async () => ({ text: '', latencyMs: 1, usage: { promptTokens: 0, completionTokens: 0 } }) },
    });
    const crossOutcome = await (
      spikeAuto as unknown as {
        executeCrossingLimit: (
          d: Decision,
          s: unknown,
          m: number,
          meta: { maxSlipTicks: number; maxSlipBps: number; limitCapPrice: number },
        ) => Promise<{ status: string; detail: string }>;
      }
    ).executeCrossingLimit(
      {
        symbol: 'SOLUSDT',
        action: 'open_long',
        entryType: 'limit',
        limitPrice: 100.15,
        leverage: 7,
        positionSizeUsd: 200,
        quantity: 2,
        stopLoss: 97.5,
        takeProfit: 108.5,
        confidence: 88,
        riskUsd: 5.3,
        reasoning: 'crossing limit test',
        reducePercent: null,
        reduceQuantity: null,
        setupScore: 88,
        setupScoreBasis: 'test',
        adjustments: [],
      },
      { symbol: 'SOLUSDT', price: 100.0 },
      500,
      { maxSlipTicks: 3, maxSlipBps: 15, limitCapPrice: 100.15 },
    );
    assert.equal(crossOutcome.status, 'submitted', '突发尖刺越过 limitCapPrice 必须拒绝追单并自动转回踩挂单');
    assert.equal(positionStore.pending(dryTrader.id).length, 1);
    assert.equal(positionStore.open(dryTrader.id).length, 0);
  } finally {
    closeDb();
  }
});

test('★★★ Stage 2B #314 P0-3: empty-position 0-Token deterministic hourly heartbeat (<6h skips LLM, >=6h wakes AI)', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-p03-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'deepseek-v4.1-flash',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '空仓0Token模板测试',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const baseMs = 20_000_000;
    const seededCtx = createEmptySniperContext(baseMs);
    seededCtx.totalWakeups = 1;
    seededCtx.updatedAtMs = baseMs;
    seededCtx.messages = [
      { role: 'user', content: '[启动自检]' },
      { role: 'assistant', content: '启动自检完成，空仓待命。' },
    ];
    writeSniperContext(trader.id, seededCtx);

    let llmCalls = 0;
    const spyModel = {
      chat: async () => {
        llmCalls += 1;
        return {
          text: '6小时宏观巡检完成，维持空仓观察。',
          toolCalls: [],
          latencyMs: 120,
          ttftMs: 45,
          usage: { promptTokens: 500, completionTokens: 40, cachedTokens: 350 },
        };
      },
    } as unknown as DecisionModel;
    const stubMarket = {
      klines: async () => [],
      ticker24h: async () => [],
      premiumIndex: async () => [],
      openInterestHist: async () => [],
      takerBuySellVolume: async () => [],
      orderBookDepth: async () => null,
    } as unknown as MarketPort;
    const registry = new SymbolRegistry([]);
    const cfg = buildMomentumSniperDefaultConfig('balanced');

    const runHeartbeat = async (nowMs: number) => {
      const progress = {
        systemPrompt: '',
        userPrompt: '',
        cotTrace: '',
        rawResponse: '',
        decisions: [] as Decision[],
        candidateSymbols: [] as string[],
        executionLog: [],
        aiLatencyMs: 0,
        aiTtftMs: null as number | null,
        promptTokens: null as number | null,
        completionTokens: null as number | null,
        cachedTokens: null as number | null,
        reasoningTokens: null as number | null,
        error: null,
      };
      await runMomentumSniperCycleForTrader(
        {
          trader,
          isDryRun: true,
          isBinanceExchange: false,
          status: 'running',
          model: spyModel,
          market: stubMarket,
          broker: {
            getMarkPrice: async () => 0,
            getAccountState: async () => ({
              equity: 300,
              availableBalance: 300,
              walletBalance: 300,
              unrealizedPnl: 0,
              marginUsed: 0,
              openOrderMargin: 0,
            }),
          } as unknown as BrokerPort,
          registry,
          risk: new RiskEngine(),
          positionModeBlocked: null,
          setPositionModeBlocked: () => undefined,
          emit: () => undefined,
          withExchangeWriteLock: (fn) => fn(),
          effectivePositions: async () => [],
          toPositionView: () => ({} as never),
          resolveCircuitBreakerHighWater: async () => 300,
          isInCooldown: () => false,
          exchangeMaxLeverageOf: () => 20,
          reconcilePositions: async () => undefined,
          recordEquity: async () => undefined,
          executeClose: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
          executeReduce: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
          executeOpen: async (d) => ({ action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' }),
          replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
        },
        {
          cycleNumber: 2,
          config: cfg,
          account: { equity: 300, availableBalance: 300, walletBalance: 300, unrealizedPnl: 0, marginUsed: 0, openOrderMargin: 0 },
          highWater: 300,
          dailyRealizedPnl: 0,
          livePositions: [],
          localPositions: [],
          entriesLastHour: 0,
          progress,
          state: { phase: 'market' },
          wakeEvent: null,
          nowMs,
        },
      );
      return progress;
    };

    // 1. At +2h (<6h), 0 positions, 0 pending, 0 events -> MUST run 0-Token deterministic template!
    const p2h = await runHeartbeat(baseMs + 2 * 3_600_000);
    assert.equal(llmCalls, 0, '空仓且距上次 AI 巡检 <6h 的整点播报绝不得调用 LLM');
    assert.equal(p2h.promptTokens, 0);
    assert.equal(p2h.aiLatencyMs, 0);
    assert.equal(readSniperContext(trader.id).messages.length, 2, '0-Token 整点模板不得写入对话上下文窗');
    assert.ok(
      readFileSync(path.join(resolveSniperTraderDir(trader.id), 'journal.md'), 'utf8').includes('0-Token 空仓模板'),
      '0-Token 整点模板必须写入 journal.md',
    );

    // 2. At +6h (>=6h) -> MUST wake AI Commander for 6h macro patrol!
    const p6h = await runHeartbeat(baseMs + SNIPER_EMPTY_HEARTBEAT_AI_INTERVAL_MS);
    assert.ok(llmCalls >= 1, '满 6h 宏观巡检必须照常唤醒 AI 指挥官');
    assert.equal(p6h.aiTtftMs, 45);
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('★★★ Stage 2B #322 WFO winner: 6h stale position time-stop & counterfactual MFE/MAE/distToTp1 tracking', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-timestop-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '6h时间止损测试',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const registry = new SymbolRegistry([
      {
        symbol: 'ENAUSDT',
        status: 'TRADING',
        baseAsset: 'ENA',
        quoteAsset: 'USDT',
        pricePrecision: 4,
        quantityPrecision: 0,
        tickSize: 0.0001,
        stepSize: 1,
        minQty: 1,
        maxQty: 1_000_000,
        minNotional: 5,
        contractSize: 1,
      },
    ]);
    const openedMs = 30_000_000;
    const posId = positionStore.insert({
      traderId: trader.id,
      symbol: 'ENAUSDT',
      side: 'long',
      quantity: 1000,
      entryPrice: 1.0,
      leverage: 7,
      liquidationPrice: 0.85,
      marginUsed: 142.8,
      stopLoss: 0.975,
      takeProfit: 1.08,
      stopOrderId: null,
      tpOrderId: null,
      entryOrderId: 'ent-ena-1',
      openReasoning: 'test',
    });
    getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', new Date(openedMs).toISOString(), posId);
    const state = createEmptySniperState(openedMs);
    state.lastWakeAtMs = openedMs;
    state.positions.ENAUSDT = {
      symbol: 'ENAUSDT',
      side: 'long',
      stage: 'INITIAL',
      entryPrice: 1.0,
      initialQty: 1000,
      tp1Qty: 450,
      leverage: 7,
      initialSl: 0.975, // 1R = 0.025
      bePlusSl: 1.0015,
      tp1Price: 1.032, // +1.28R
      shelf2Trigger: 1.056,
      tp2Price: 1.08,
      initialRiskUsd: 25,
      radarScore: 40,
      atr1hPct: 2.0,
      basisPct: 0,
      top20Imb: 0.1,
      openedAtMs: openedMs,
      lastGuardAtMs: openedMs,
      tp1FilledAtMs: null,
      shelf2TrailedAtMs: null,
    };
    writeSniperState(trader.id, state);

    let mark = 1.01; // +0.4R (< 0.8R)
    const closeCalls: Array<{ symbol: string; reason: string }> = [];
    const guardCtx = {
      traderId: trader.id,
      isDryRun: true,
      isBinanceExchange: false,
      broker: { getMarkPrice: async () => mark } as unknown as BrokerPort,
      registry,
      emit: () => undefined,
      executeReduce: async (d: Decision) => ({ action: d.action, symbol: d.symbol, status: 'ok' as const, detail: 'ok' }),
      executeClose: async (d: Decision, reason: string) => {
        closeCalls.push({ symbol: d.symbol, reason });
        positionStore.close(posId);
        tradeStore.insert({
          traderId: trader.id,
          symbol: d.symbol,
          side: 'long',
          entryPrice: 1.0,
          exitPrice: mark,
          quantity: 1000,
          leverage: 7,
          grossPnl: (mark - 1.0) * 1000,
          entryFee: 0.5,
          exitFee: 0.5,
          closeReason: reason as 'thesis_time_stop',
          openedAt: new Date(openedMs).toISOString(),
          closedAt: new Date(openedMs + 6.1 * 3_600_000).toISOString(),
          exitOrderId: 'time-stop-close-1',
        });
        return { action: d.action, symbol: d.symbol, status: 'ok' as const, detail: 'closed by time_stop' };
      },
      replaceProtection: async () => ({ stopPlaced: true, targetPlaced: true, failures: [] }),
    };

    // 1. At 5.5h: MFE = 0.4R, MAE = 0, distToTp1 = 2.2% -> NOT time-stopped yet!
    const a1 = await applySniperPositionGuardForTrader(guardCtx, openedMs + 5.5 * 3_600_000);
    assert.equal(a1, 0);
    assert.equal(closeCalls.length, 0);
    const midState = readSniperState(trader.id);
    assert.equal(midState.positions.ENAUSDT?.peakMfeR, 0.4);
    assert.equal(midState.positions.ENAUSDT?.minDistToTp1Pct, 2.2);

    // 2. Dip to 0.99 (-0.4R MAE), then at 6.1h still INITIAL with peakMfeR 0.4R < 0.8R -> triggers 6h time_stop!
    mark = 0.99;
    const a2 = await applySniperPositionGuardForTrader(guardCtx, openedMs + 6.1 * 3_600_000);
    assert.equal(a2, 1);
    assert.equal(closeCalls.length, 1);
    assert.equal(closeCalls[0]!.reason, 'thesis_time_stop');
    const afterState = readSniperState(trader.id);
    assert.equal(afterState.positions.ENAUSDT, undefined);
    const ev = afterState.pendingEvents.find((e) => e.kind === 'position_closed' && e.symbol === 'ENAUSDT');
    assert.ok(ev, '必须生成带 time_stop 原因的 position_closed 唤醒事件');
    assert.equal(ev.closeReason, 'time_stop');
    assert.equal(ev.peakMfeR, 0.4);
    assert.equal(ev.worstMaeR, 0.4);
    assert.ok((ev.holdHours ?? 0) >= 6);
    assert.ok(
      readFileSync(path.join(resolveSniperTraderDir(trader.id), 'journal.md'), 'utf8').includes('[time_stop]'),
      '6h 时间止损必须写入 journal.md',
    );
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('★★★ Stage 2B #314 P1-3: 1s WS structured WAIT condition wakes <1ms on triggerPrice and auto-clears on invalidatePrice', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-wait-ws-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '1s-WS-WAIT触发器测试',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 300,
      paperStartingBalance: 300,
      mode: 'momentum_sniper',
      dryRun: true,
    });
    const nowMs = Date.now();
    const state = createEmptySniperState(nowMs);
    state.watchNotes.ZECUSDT = {
      symbol: 'ZECUSDT',
      side: 'long',
      note: '突破 102.0 做多',
      price: 100.0,
      atMs: nowMs,
      action: 'wait',
      triggerPrice: 102.0,
      triggerSide: 'above',
      invalidatePrice: 97.5,
    };
    state.watchNotes.SUIUSDT = {
      symbol: 'SUIUSDT',
      side: 'long',
      note: '突破 2.10 做多，跌破 1.95 作废',
      price: 2.0,
      atMs: nowMs,
      action: 'wait',
      triggerPrice: 2.1,
      triggerSide: 'above',
      invalidatePrice: 1.95,
    };
    writeSniperState(trader.id, state);

    const auto = new AutoTrader({
      trader,
      config: buildMomentumSniperDefaultConfig('balanced'),
      registry: new SymbolRegistry([]),
      market: {} as MarketPort,
      marketData: new MarketDataService({} as MarketPort, new SymbolRegistry([])),
      broker: {} as BrokerPort,
      model: { complete: async () => ({ text: '', latencyMs: 1, usage: { promptTokens: 0, completionTokens: 0 } }) },
      exchangeKey: 'binance',
    });

    const wakes: Array<{ kind: string; detail?: string }> = [];
    const internal = auto as unknown as {
      running: boolean;
      syncMarkGuardSubscriptions: () => void;
      clearMarkGuardSubscriptions: () => void;
      onWatchedMarkTick: (sym: string, px: number) => void;
      scheduleSniperWake: (wake: { kind: string; detail?: string }) => void;
      markGuardTargets: Map<string, unknown>;
    };
    internal.running = true;
    internal.scheduleSniperWake = (w) => {
      wakes.push(w);
    };

    try {
      // Even with 0 open & 0 pending positions, both structured WAIT notes MUST be registered!
      internal.syncMarkGuardSubscriptions();
      assert.ok(internal.markGuardTargets.has('ZECUSDT'), '空仓时仍必须注册带 triggerPrice 的 WAIT 观察标的');
      assert.ok(internal.markGuardTargets.has('SUIUSDT'));

      // 1. Sub-threshold price (101.0) -> no wake
      internal.onWatchedMarkTick('ZECUSDT', 101.0);
      assert.equal(wakes.length, 0);

      // 2. Price crosses triggerPrice (102.2 >= 102.0) -> <1ms immediate wake!
      internal.onWatchedMarkTick('ZECUSDT', 102.2);
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0]!.kind, 'radar_hit');
      assert.ok(wakes[0]!.detail?.includes('WAIT条件触发'));
      assert.ok(wakes[0]!.detail?.includes('ZECUSDT'));

      // 3. Immediate duplicate tick -> debounced / one-shot cleared!
      internal.onWatchedMarkTick('ZECUSDT', 102.5);
      assert.equal(wakes.length, 1, '重复 1s tick 不得重复唤醒');

      // 4. SUIUSDT hits invalidatePrice (1.94 <= 1.95) -> auto-clears watchNote & unsubscribes!
      internal.onWatchedMarkTick('SUIUSDT', 1.94);
      assert.equal(wakes.length, 1, '触及失效价不得误唤醒');
      assert.equal(readSniperState(trader.id).watchNotes.SUIUSDT, undefined, '失效观察笔记必须自动清除');
      assert.equal(internal.markGuardTargets.has('SUIUSDT'), false, '失效后空仓标的必须自动退订');
    } finally {
      internal.running = false;
      internal.clearMarkGuardSubscriptions();
      void getSharedMarketStreams();
    }
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});

test('★★★ Stage 2B live native Maker TP1 fill sync (zero double-reduce) & executeModifyPending atomic race guard', async () => {
  const prevEnvDir = process.env.AQ_SNIPER_DIR;
  const sniperTmpDir = mkdtempSync(path.join(tmpdir(), 'aq-sniper-native-tp1-'));
  process.env.AQ_SNIPER_DIR = sniperTmpDir;
  initDb(':memory:');
  try {
    const modelRow = aiModels.create({
      provider: 'custom',
      label: 'stub',
      model: 'stub',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const trader = traderStore.create({
      name: '实盘原生Maker-TP1同步测试',
      exchangeAccountId: null,
      aiModelId: modelRow.id,
      strategyId: null,
      cycleIntervalMinutes: 60,
      initialEquity: 500,
      paperStartingBalance: 500,
      mode: 'momentum_sniper',
      dryRun: false,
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
    positionStore.insert({
      traderId: trader.id,
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 3.0,
      entryPrice: 100,
      leverage: 7,
      liquidationPrice: null,
      marginUsed: 42.85,
      stopLoss: 97.5,
      takeProfit: 108.5,
      stopOrderId: 'sl-live-1',
      tpOrderId: 'tp2-live-1',
      entryOrderId: 'ent-live-1',
      openReasoning: 'live native tp1 test',
    });
    const st = createEmptySniperState(60_000_000);
    st.positions.SOLUSDT = {
      symbol: 'SOLUSDT',
      side: 'long',
      stage: 'INITIAL',
      entryPrice: 100,
      initialQty: 3.0,
      tp1Qty: 1.35,
      leverage: 7,
      initialSl: 97.5,
      bePlusSl: 100.15,
      tp1Price: 103.5,
      shelf2Trigger: 106.0,
      tp2Price: 108.5,
      initialRiskUsd: 7.5,
      radarScore: 44,
      atr1hPct: 2.2,
      basisPct: 0,
      top20Imb: 0.1,
      openedAtMs: 60_000_000,
      lastGuardAtMs: 60_000_000,
      tp1FilledAtMs: null,
      shelf2TrailedAtMs: null,
      tp1OrderId: 'native-gtx-tp1-777',
    };
    writeSniperState(trader.id, st);

    let reduceCalls = 0;
    let syncedNativeFills = 0;
    const replacedStops: number[] = [];

    const actions = await applySniperPositionGuardForTrader(
      {
        traderId: trader.id,
        isDryRun: false,
        isBinanceExchange: false,
        broker: {
          getMarkPrice: async () => 103.8,
          getOrder: async (_sym: string, id: string) =>
            id === 'native-gtx-tp1-777'
              ? {
                  id,
                  status: 'FILLED',
                  terminal: true,
                  executedQty: 1.35,
                  avgPrice: 103.5,
                  raw: {},
                }
              : null,
        } as unknown as BrokerPort,
        registry,
        emit: () => undefined,
        executeReduce: async (d) => {
          reduceCalls += 1;
          return { action: d.action, symbol: d.symbol, status: 'ok', detail: 'ok' };
        },
        onNativeMakerTp1Filled: async () => {
          syncedNativeFills += 1;
          positionStore.resize(trader.id, 'SOLUSDT', {
            quantity: 1.65,
            entryPrice: 100,
            marginUsed: 23.57,
          });
        },
        replaceProtection: async (inp) => {
          if (inp.stop !== null) replacedStops.push(inp.stop);
          positionStore.setProtection(trader.id, 'SOLUSDT', inp.stop, inp.target);
          return { stopPlaced: true, targetPlaced: true, failures: [] };
        },
      },
      60_060_000,
    );

    assert.equal(actions, 1);
    assert.equal(reduceCalls, 0, '原生 LIMIT GTX Maker TP1 已成交时绝不得重复触发市价 executeReduce');
    assert.equal(syncedNativeFills, 1, '必须同步原生 Maker TP1 成交账本');
    assert.deepEqual(replacedStops, [100.15], '原生 Maker TP1 成交后必须立即抬升 SL 至 bePlusSl');
    const after = readSniperState(trader.id);
    assert.equal(after.positions.SOLUSDT?.stage, 'TP1_BANKED_BE');
    assert.equal(after.positions.SOLUSDT?.tp1OrderId, null);
    assert.equal(after.stats.tp1BankedCount, 1);
  } finally {
    closeDb();
    if (prevEnvDir === undefined) delete process.env.AQ_SNIPER_DIR;
    else process.env.AQ_SNIPER_DIR = prevEnvDir;
    rmSync(sniperTmpDir, { recursive: true, force: true });
  }
});
