/**
 * 可选无固定止盈（`takeProfit === null` + `requireTakeProfit === false`）与
 * `ai_native` 止损调整保护流回归测试。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import {
  buildAiNativeDefaultConfig,
  type Decision,
  type PositionView,
  type TraderMode,
} from '@aq/shared';
import type { ExchangePosition } from '../binance/broker.js';
import type { SymbolRegistry } from '../binance/symbols.js';
import { closeDb, initDb } from '../db/index.js';
import type { ApprovedAdjust } from '../risk/engine.js';
import {
  aiModels,
  positions as positionStore,
  traders as traderStore,
} from '../store/repositories.js';
import type { BrokerPort } from './brokerPort.js';
import {
  ensureStopsOnOpenPositionsForTrader,
  reasonFromPrice,
} from './positionReconcile.js';
import {
  executeAdjustForTrader,
  replaceProtectionForTrader,
  type ProtectionFlowContext,
} from './protectionFlow.js';

let workDir = '';
let traderId = 0;
let modelId = 0;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-opt-tp-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const mod = aiModels.create({
    provider: 'deepseek',
    label: 'opt-tp-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  modelId = mod.id;
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const created = traderStore.create({
    name: `OptTp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    mode: 'ai_native',
    initialEquity: 100,
    paperStartingBalance: 100,
    cycleIntervalMinutes: 15,
    dryRun: false,
  });
  traderId = created.id;
});

function makeCtx(options: {
  mode?: TraderMode;
  isDryRun?: boolean;
  liveStopTrigger?: number | null;
}): {
  ctx: ProtectionFlowContext;
  placedOrders: Array<Record<string, unknown>>;
  emitted: Array<{ level: string; message: string }>;
  setLiveStopTrigger: (v: number | null) => void;
} {
  const placedOrders: Array<Record<string, unknown>> = [];
  const emitted: Array<{ level: string; message: string }> = [];
  let seq = 1;
  let liveStopTrigger = options.liveStopTrigger ?? null;
  const cfg = buildAiNativeDefaultConfig();

  const broker = {
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () =>
      liveStopTrigger !== null
        ? [{ algoId: 'sl-live-1', orderType: 'STOP_MARKET', triggerPrice: String(liveStopTrigger) }]
        : [],
    cancelOrder: async () => true,
    cancelAllOrders: async () => undefined,
    getMarkPrice: async () => 100,
    getPositions: async (): Promise<ExchangePosition[]> => [
      {
        symbol: 'SOLUSDT',
        side: 'long',
        quantity: 2,
        entryPrice: 100,
        markPrice: 101,
        leverage: 5,
        liquidationPrice: 80.5,
        unrealizedPnl: 2,
        unrealizedPnlPercent: 5,
        marginUsed: 40,
        notional: 202,
        marginType: 'isolated',
      },
    ],
    placeOrder: async (req: Record<string, unknown>) => {
      placedOrders.push(req);
      const id = `ord-${seq++}`;
      if (req.type === 'STOP_MARKET' && typeof req.triggerPrice === 'number') {
        liveStopTrigger = req.triggerPrice;
      }
      return {
        id,
        status: 'NEW',
        executedQty: 0,
        avgPrice: 0,
        triggerPrice: typeof req.triggerPrice === 'number' ? req.triggerPrice : undefined,
        price: typeof req.price === 'number' ? req.price : undefined,
        terminal: false,
        raw: {},
      };
    },
  } as unknown as BrokerPort;

  const registry = {
    get: () => ({ tickSize: 0.01 }),
    roundPriceValue: (_sym: string, px: number) => Math.round(px * 100) / 100,
    isValidTrigger: (trigger: number, _type: string, side: string, mark: number) =>
      side === 'SELL' ? trigger < mark : trigger > mark,
  } as unknown as SymbolRegistry;

  const ctx: ProtectionFlowContext = {
    traderId,
    traderMode: options.mode ?? 'ai_native',
    isDryRun: options.isDryRun ?? false,
    broker,
    registry,
    lastManagedRadarBySymbol: new Map(),
    lastAtr15mBySymbol: new Map(),
    effectiveConfig: () => cfg,
    emit: (level, message) => emitted.push({ level, message }),
    emitOnChange: (_key, level, message) => emitted.push({ level, message }),
    recordOrder: () => undefined,
    otherTraderOpenSymbolsOnAccount: () => new Set(),
    effectivePositions: async () => broker.getPositions('SOLUSDT'),
    feeForOrder: async () => 0,
    settlementFeeOf: () => 0,
    dryRunRoundTripFee: () => ({ entryFee: 0, exitFee: 0 }),
    entryFeeExtra: () => undefined,
    bookClosedPosition: async () => ({ netPnl: 0, grossPnl: 0, exitPrice: 100, quantity: 0 }),
    bookVanishedPosition: async () => undefined,
    settleStaleOrders: async () => 0,
    lastFillFor: async () => ({ price: 100, fee: 0 }),
    toPositionView: () => ({}) as PositionView,
  };

  return {
    ctx,
    placedOrders,
    emitted,
    setLiveStopTrigger: (v) => {
      liveStopTrigger = v;
    },
  };
}

test('replaceProtectionForTrader：takeProfit 为 null / 0 / NaN 时仅挂 STOP_MARKET，不挂 TP 且落库 null', async () => {
  positionStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 100,
    leverage: 5,
    liquidationPrice: 80.5,
    marginUsed: 40,
    stopLoss: null,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'test',
  });

  for (const rawTarget of [null, 0, Number.NaN] as Array<number | null>) {
    const { ctx, placedOrders, emitted } = makeCtx({});
    const res = await replaceProtectionForTrader(ctx, {
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 2,
      stop: 97,
      target: rawTarget,
      traderId,
    });
    assert.equal(res.stopPlaced, true);
    assert.equal(res.targetPlaced, false);
    assert.deepEqual(res.failures, []);
    assert.equal(placedOrders.length, 1);
    assert.equal(placedOrders[0]!.type, 'STOP_MARKET');
    assert.equal(
      emitted.filter((e) => e.level === 'warn' || e.level === 'error').length,
      0,
    );
    const saved = positionStore.getOpenBySymbol(traderId, 'SOLUSDT')!;
    assert.equal(saved.stop_loss, 97);
    assert.equal(saved.take_profit, null);
    assert.equal(saved.tp_order_id, null);
  }
});

test('ensureStopsOnOpenPositionsForTrader：requireTakeProfit=false 且 TP=null 时有活 SL 零告警、零补 TP', async () => {
  positionStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 100,
    leverage: 5,
    liquidationPrice: 80.5,
    marginUsed: 40,
    stopLoss: 97,
    takeProfit: null,
    stopOrderId: 'sl-1',
    tpOrderId: null,
    openReasoning: 'ai_native trailing',
  });

  const emitted: Array<{ level: string; message: string }> = [];
  const replaceCalls: unknown[] = [];
  const livePos: ExchangePosition[] = [
    {
      symbol: 'SOLUSDT',
      side: 'long',
      quantity: 2,
      entryPrice: 100,
      markPrice: 101,
      leverage: 5,
      liquidationPrice: 80.5,
      unrealizedPnl: 2,
      unrealizedPnlPercent: 5,
      marginUsed: 40,
      notional: 202,
      marginType: 'isolated',
    },
  ];

  // 1) 交易所已有 STOP_MARKET 活止损、无任何 TP → 完全安静跳过
  await ensureStopsOnOpenPositionsForTrader({
    traderId,
    traderName: 'AiNativeTest',
    isDryRun: false,
    exchangePositions: livePos,
    getFallbackStopLossPercent: () => 2.5,
    getMinRiskRewardRatio: () => 0,
    getBreakevenTriggerPercent: () => 0,
    getRequireTakeProfit: () => false,
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () => [{ algoId: 'sl-1', orderType: 'STOP_MARKET', triggerPrice: '97' }] as never[],
    replacePositionProtection: async (params) => {
      replaceCalls.push(params);
      return { stopPlaced: true, targetPlaced: false, failures: [] };
    },
    emit: (level, message) => emitted.push({ level, message }),
    logWarn: (message) => emitted.push({ level: 'warn', message }),
  });

  assert.equal(replaceCalls.length, 0);
  assert.equal(emitted.length, 0);

  // 2) 交易所缺少 SL（TP 仍为 null）→ 仅重挂 STOP_MARKET，target 保持 null
  await ensureStopsOnOpenPositionsForTrader({
    traderId,
    traderName: 'AiNativeTest',
    isDryRun: false,
    exchangePositions: livePos,
    getFallbackStopLossPercent: () => 2.5,
    getMinRiskRewardRatio: () => 0,
    getBreakevenTriggerPercent: () => 0,
    getRequireTakeProfit: () => false,
    getOpenOrders: async () => [],
    getOpenAlgoOrders: async () => [],
    replacePositionProtection: async (params) => {
      replaceCalls.push(params);
      return { stopPlaced: true, targetPlaced: false, failures: [] };
    },
    emit: (level, message) => emitted.push({ level, message }),
    logWarn: (message) => emitted.push({ level: 'warn', message }),
  });

  assert.equal(replaceCalls.length, 1);
  assert.equal((replaceCalls[0] as { stop: number | null; target: number | null }).stop, 97);
  assert.equal((replaceCalls[0] as { stop: number | null; target: number | null }).target, null);
});

test('executeAdjustForTrader：更新 SL 同时保留 takeProfit=null；ai_native 放行已审小幅放宽，ai_managed 仍执行棘轮拦截', async () => {
  positionStore.insert({
    traderId,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 100,
    leverage: 5,
    liquidationPrice: 80.5,
    marginUsed: 40,
    stopLoss: 97,
    takeProfit: null,
    stopOrderId: 'sl-live-1',
    tpOrderId: null,
    openReasoning: 'test',
  });

  const baseDecision: Omit<ApprovedAdjust, 'stopLoss' | 'takeProfit'> = {
    symbol: 'SOLUSDT',
    action: 'adjust_protection',
    stopChanged: true,
    targetChanged: false,
    leverage: 5,
    positionSizeUsd: 200,
    confidence: 80,
    riskUsd: 4,
    reducePercent: null,
    reduceQuantity: null,
    reasoning: 'trail stop',
    setupScore: null,
    setupScoreBasis: '',
    adjustments: [],
  };

  // 1) 收紧 SL 97 -> 98.5，TP=null → 仅下 STOP_MARKET，无 TP 单、无强平
  const h1 = makeCtx({ mode: 'ai_native', liveStopTrigger: 97 });
  const r1 = await executeAdjustForTrader(h1.ctx, { ...baseDecision, stopLoss: 98.5, takeProfit: null });
  assert.equal(r1.status, 'ok', r1.detail);
  assert.equal(h1.placedOrders.length, 1);
  assert.equal(h1.placedOrders[0]!.type, 'STOP_MARKET');
  assert.equal(h1.placedOrders[0]!.triggerPrice, 98.5);
  const after1 = positionStore.getOpenBySymbol(traderId, 'SOLUSDT')!;
  assert.equal(after1.stop_loss, 98.5);
  assert.equal(after1.take_profit, null);
  assert.equal(after1.tp_order_id, null);

  // 2) ai_native 经 RiskEngine 审核放行的小幅放宽 98.5 -> 97.5（TP=0 归一为 null）→ 允许执行
  const h2 = makeCtx({ mode: 'ai_native', liveStopTrigger: 98.5 });
  const r2 = await executeAdjustForTrader(h2.ctx, { ...baseDecision, stopLoss: 97.5, takeProfit: 0 });
  assert.equal(r2.status, 'ok', r2.detail);
  assert.equal(h2.placedOrders.length, 1);
  assert.equal(h2.placedOrders[0]!.type, 'STOP_MARKET');
  assert.equal(h2.placedOrders[0]!.triggerPrice, 97.5);
  assert.equal(positionStore.getOpenBySymbol(traderId, 'SOLUSDT')!.take_profit, null);

  // 3) ai_managed 同样的放宽 97.5 -> 96 → 执行层棘轮硬拦截
  const h3 = makeCtx({ mode: 'ai_managed', liveStopTrigger: 97.5 });
  const r3 = await executeAdjustForTrader(h3.ctx, {
    ...(baseDecision as unknown as Decision),
    stopLoss: 96,
    takeProfit: null,
  });
  assert.equal(r3.status, 'rejected');
  assert.match(r3.detail, /只紧不松棘轮拦截/);
  assert.equal(h3.placedOrders.length, 0);

  // 4) reasonFromPrice 对 0 / null 止盈不误判
  assert.equal(reasonFromPrice(97, 97.5, null), 'stop_loss');
  assert.equal(reasonFromPrice(97, 97.5, 0), 'stop_loss');
  assert.equal(reasonFromPrice(97, null, null), null);
});
