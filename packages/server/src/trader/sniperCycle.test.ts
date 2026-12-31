import assert from 'node:assert/strict';
import test from 'node:test';
import { initDb, closeDb } from '../db/index.js';
import {
  aiModels,
  positions as positionStore,
  traders as traderStore,
} from '../store/repositories.js';
import { SymbolRegistry } from '../binance/symbols.js';
import {
  auditSniperTicket,
  evaluateSniperCommander,
  readSniperState,
  writeSniperState,
  createEmptySniperState,
} from '../sniper/index.js';
import { applySniperPositionGuardForTrader } from './sniperCycle.js';
import type { BrokerPort } from './brokerPort.js';
import type { DecisionModel } from './traderHelpers.js';
import { MOMENTUM_SNIPER_PROFILES, type Decision, type Kline } from '@aq/shared';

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

    assert.equal(actions, 1);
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
