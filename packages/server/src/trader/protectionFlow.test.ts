import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { defaultStrategyConfig } from '@aq/shared';

import { closeDb, getDb, initDb } from '../db/index.js';
import {
  aiModels,
  exchanges,
  orders as orderStore,
  positions as positionStore,
  strategies,
  traders,
} from '../store/repositories.js';
import {
  cancelSymbolOrdersRespectingPeersForTrader,
  type ProtectionFlowContext,
} from './protectionFlow.js';

let workDir: string;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-prot-flow-'));
  initDb(path.join(workDir, 'prot.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  db.exec(
    'DELETE FROM orders; DELETE FROM positions; DELETE FROM traders; ' +
      'DELETE FROM strategies; DELETE FROM ai_models; DELETE FROM exchange_accounts;',
  );
});

function seedTrader(): number {
  const exId = exchanges.create({
    exchange: 'binance',
    label: 'test-ex',
    apiKey: 'k',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  }).id;
  const modelId = aiModels.create({
    provider: 'custom',
    label: 'test-model',
    model: 'm',
    baseUrl: 'https://example.invalid/v1',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  }).id;
  const stratId = strategies.create({
    name: 'test-strat',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  }).id;
  return traders.create({
    name: 'test-bot',
    exchangeAccountId: exId,
    aiModelId: modelId,
    strategyId: stratId,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    dryRun: false,
    mode: 'ai_managed',
  }).id;
}

function makeCtx(input: {
  traderId: number;
  peerSymbols: string[];
  algoOrders: Array<{ algoId: string; orderType: string }>;
  regularOrders: Array<{ orderId: string; type: string; reduceOnly: boolean }>;
  cancelImpl: (symbol: string, id: string, kind: 'algo' | 'order') => Promise<boolean>;
}): ProtectionFlowContext {
  const broker = {
    getOpenOrders: async () => input.regularOrders,
    getOpenAlgoOrders: async () => input.algoOrders,
    cancelOrder: input.cancelImpl,
    cancelAllOrders: async () => {
      throw new Error('should not call cancelAllOrders on shared account');
    },
  };
  return {
    traderId: input.traderId,
    traderMode: 'ai_managed',
    isDryRun: false,
    broker: broker as unknown as ProtectionFlowContext['broker'],
    registry: {} as ProtectionFlowContext['registry'],
    lastManagedRadarBySymbol: new Map(),
    lastAtr15mBySymbol: new Map(),
    effectiveConfig: () => defaultStrategyConfig(),
    emit: () => undefined,
    emitOnChange: () => undefined,
    recordOrder: () => undefined,
    otherTraderOpenSymbolsOnAccount: () => new Set(input.peerSymbols),
    effectivePositions: async () => [],
    feeForOrder: async () => 0,
    settlementFeeOf: () => 0,
    dryRunRoundTripFee: () => ({ entryFee: 0, exitFee: 0 }),
    entryFeeExtra: () => undefined,
    bookClosedPosition: async () => ({ netPnl: 0, grossPnl: 0, exitPrice: 0, quantity: 0 }),
    bookVanishedPosition: async () => undefined,
    settleStaleOrders: async () => 0,
    lastFillFor: async () => ({ price: 0, fee: 0 }),
    toPositionView: () => {
      throw new Error('unused');
    },
  };
}

function seedOrders(traderId: number, symbol: string): void {
  positionStore.insert({
    traderId,
    symbol,
    side: 'long',
    quantity: 1,
    entryPrice: 100,
    leverage: 5,
    liquidationPrice: null,
    marginUsed: 20,
    stopLoss: 95,
    takeProfit: 115,
    stopOrderId: 'sl-own',
    tpOrderId: 'tp-own',
    openReasoning: 'test',
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: 'sl-own',
    clientOrderId: 'c-sl',
    symbol,
    side: 'SELL',
    type: 'STOP_MARKET',
    purpose: 'stop_loss',
    quantity: 1,
    price: null,
    stopPrice: 95,
    status: 'NEW',
    avgPrice: null,
    filledQty: 0,
  });
  orderStore.insert({
    traderId,
    exchangeOrderId: 'tp-own',
    clientOrderId: 'c-tp',
    symbol,
    side: 'SELL',
    type: 'LIMIT',
    purpose: 'take_profit',
    quantity: 1,
    price: 115,
    stopPrice: null,
    status: 'NEW',
    avgPrice: null,
    filledQty: 0,
  });
}

function statusOf(traderId: number, exchangeOrderId: string): string | undefined {
  const row = getDb().get<{ status: string }>(
    'SELECT status FROM orders WHERE trader_id = ? AND exchange_order_id = ?',
    traderId,
    exchangeOrderId,
  );
  return row?.status;
}

test('共享账户多保护单撤单：首单失败仍继续尝试次单、不误清本地失败单且传播告警', async () => {
  const traderId = seedTrader();
  const symbol = 'SOLUSDT';
  seedOrders(traderId, symbol);

  const attempted: string[] = [];
  const warnings: Array<{ otherOwned: boolean; msg: string }> = [];

  const ctx = makeCtx({
    traderId,
    peerSymbols: [symbol],
    algoOrders: [
      { algoId: 'sl-own', orderType: 'STOP_MARKET' },
      { algoId: 'sl-peer', orderType: 'STOP_MARKET' },
    ],
    regularOrders: [{ orderId: 'tp-own', type: 'LIMIT', reduceOnly: true }],
    cancelImpl: async (_sym, id) => {
      attempted.push(id);
      if (id === 'sl-own') throw new Error('network boom');
      return true;
    },
  });

  const ok = await cancelSymbolOrdersRespectingPeersForTrader(
    ctx,
    symbol,
    'manual',
    (otherOwned, msg) => warnings.push({ otherOwned, msg }),
  );

  assert.equal(ok, false);
  assert.deepEqual(attempted, ['sl-own', 'tp-own'], '首张止损撤失败后仍应尝试本机止盈，且绝不能碰同账户他机单 sl-peer');
  assert.equal(statusOf(traderId, 'sl-own'), 'NEW', '撤单失败的本地止损记录必须保持 NEW');
  assert.equal(statusOf(traderId, 'tp-own'), 'CANCELED', '撤单成功的本地止盈记录应更新为 CANCELED');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.otherOwned, true);
  assert.match(warnings[0]?.msg ?? '', /sl-own.*network boom/);
});

test('共享账户多保护单撤单：全部成功时同步清掉本地止损止盈并返回 true', async () => {
  const traderId = seedTrader();
  const symbol = 'ETHUSDT';
  seedOrders(traderId, symbol);

  const attempted: string[] = [];
  let warnCount = 0;

  const ctx = makeCtx({
    traderId,
    peerSymbols: [symbol],
    algoOrders: [
      { algoId: 'sl-own', orderType: 'STOP_MARKET' },
      { algoId: 'sl-peer', orderType: 'STOP_MARKET' },
    ],
    regularOrders: [{ orderId: 'tp-own', type: 'LIMIT', reduceOnly: true }],
    cancelImpl: async (_sym, id) => {
      attempted.push(id);
      return true;
    },
  });

  const ok = await cancelSymbolOrdersRespectingPeersForTrader(
    ctx,
    symbol,
    'manual',
    () => {
      warnCount += 1;
    },
  );

  assert.equal(ok, true);
  assert.deepEqual(attempted, ['sl-own', 'tp-own']);
  assert.equal(statusOf(traderId, 'sl-own'), 'CANCELED');
  assert.equal(statusOf(traderId, 'tp-own'), 'CANCELED');
  assert.equal(warnCount, 0);
});
