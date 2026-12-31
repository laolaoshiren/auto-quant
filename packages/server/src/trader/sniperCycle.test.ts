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
  readSniperState,
  writeSniperState,
  createEmptySniperState,
} from '../sniper/index.js';
import { applySniperPositionGuardForTrader } from './sniperCycle.js';
import type { BrokerPort } from './brokerPort.js';
import type { Decision } from '@aq/shared';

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
