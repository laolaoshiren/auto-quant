import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { defaultStrategyConfig } from '@aq/shared';

import { Vault } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import {
  aiModels,
  exchanges,
  orders,
  positions,
  runtimeLogs,
  strategies,
  traders,
  trades,
} from '../store/repositories.js';
import { TraderManager, type StartResult } from './manager.js';

let workDir: string;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-wallet-excl-'));
  initDb(path.join(workDir, 'wallet.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  db.exec(
    'DELETE FROM managed_theses; DELETE FROM runtime_logs; DELETE FROM positions; ' +
      'DELETE FROM orders; DELETE FROM trades; DELETE FROM traders; ' +
      'DELETE FROM strategies; DELETE FROM ai_models; DELETE FROM exchange_accounts;',
  );
});

function seedAccount(label: string): number {
  return exchanges.create({
    exchange: 'binance',
    label,
    apiKey: `key-${label}`,
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  }).id;
}

function seedBot(input: {
  name: string;
  accountId: number | null;
  dryRun: boolean;
}): number {
  const model = aiModels.create({
    provider: 'deepseek',
    label: `m-${input.name}`,
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  const strategy = strategies.create({
    name: `s-${input.name}`,
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  });
  return traders.create({
    name: input.name,
    exchangeAccountId: input.accountId,
    aiModelId: model.id,
    strategyId: strategy.id,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    dryRun: input.dryRun,
  }).id;
}

test('★ positions.handoffFromAccountPeers 原子过户持仓/挂单/保护单/活跃论点，并保持旧机历史已平账本隔离', () => {
  const accId = seedAccount('main-wallet');
  const botA = seedBot({ name: '老机器人A', accountId: accId, dryRun: false });
  const botB = seedBot({ name: '新机器人B', accountId: accId, dryRun: false });

  // Bot A 的一笔历史已平仓成交与旧订单（绝不能被带走）
  trades.insert({
    traderId: botA,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.1,
    entryPrice: 60_000,
    exitPrice: 61_000,
    leverage: 3,
    grossPnl: 100,
    entryFee: 1,
    exitFee: 1,
    fundingFee: 0,
    closeReason: 'take_profit',
    openedAt: '2026-12-01T00:00:00.000Z',
    closedAt: '2026-12-01T02:00:00.000Z',
  });
  const oldOrderId = orders.insert({
    traderId: botA,
    exchangeOrderId: 'OLD-HIST-1',
    clientOrderId: 'old-hist-1',
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    purpose: 'entry',
    quantity: 0.1,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    avgPrice: 60_000,
    filledQty: 0.1,
    fee: 1.2,
  });
  getDb().run("UPDATE orders SET created_at = '2026-12-01T00:00:00.000Z' WHERE id = ?", oldOrderId);

  // Bot A 当前活跃的 1 笔 open 持仓 + 关联保护单/开仓单 + 活跃论点
  const openPosId = positions.insert({
    traderId: botA,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.2,
    entryPrice: 70_000,
    leverage: 5,
    liquidationPrice: 58_000,
    marginUsed: 2800,
    stopLoss: 68_500,
    takeProfit: 74_000,
    stopOrderId: 'SL-BTC-1',
    tpOrderId: 'TP-BTC-1',
    openReasoning: '趋势突破做多',
  });
  orders.insert({
    traderId: botA,
    exchangeOrderId: 'ENTRY-BTC-LIVE',
    clientOrderId: 'entry-btc-live',
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    purpose: 'entry',
    quantity: 0.2,
    price: null,
    stopPrice: null,
    status: 'FILLED',
    avgPrice: 70_000,
    filledQty: 0.2,
    fee: 2.8,
  });
  orders.insert({
    traderId: botA,
    exchangeOrderId: 'SL-BTC-1',
    clientOrderId: 'sl-btc-1',
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    purpose: 'stop_loss',
    quantity: 0.2,
    price: null,
    stopPrice: 68_500,
    status: 'NEW',
  });
  orders.insert({
    traderId: botA,
    exchangeOrderId: 'TP-BTC-1',
    clientOrderId: 'tp-btc-1',
    symbol: 'BTCUSDT',
    side: 'SELL',
    type: 'TAKE_PROFIT_MARKET',
    purpose: 'take_profit',
    quantity: 0.2,
    price: null,
    stopPrice: 74_000,
    status: 'NEW',
  });
  getDb().run(
    `INSERT INTO managed_theses (trader_id, symbol, side, entry_price, initial_stop_loss, entry_basis, status, created_at, updated_at)
     VALUES (?, 'BTCUSDT', 'long', 70000, 68500, 'breakout', 'active', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z')`,
    botA,
  );

  // Bot A 同时还有 1 笔 pending 限价入场挂单
  const pendingPosId = positions.insert({
    traderId: botA,
    symbol: 'ETHUSDT',
    side: 'short',
    quantity: 1.5,
    entryPrice: 3600,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 1800,
    stopLoss: 3720,
    takeProfit: 3350,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: '阻力位挂空',
    status: 'pending',
    entryOrderId: 'LIMIT-ETH-1',
  });
  orders.insert({
    traderId: botA,
    exchangeOrderId: 'LIMIT-ETH-1',
    clientOrderId: 'limit-eth-1',
    symbol: 'ETHUSDT',
    side: 'SELL',
    type: 'LIMIT',
    purpose: 'entry',
    quantity: 1.5,
    price: 3600,
    stopPrice: null,
    status: 'NEW',
  });

  // 1) 若源机器人处于排除名单（运行中），必须拒绝并零改动
  assert.throws(
    () =>
      positions.handoffFromAccountPeers({
        accountId: accId,
        targetTraderId: botB,
        targetTraderName: '新机器人B',
        excludedTraderIds: [botA],
      }),
    /仍在运行或启动中/,
  );
  assert.equal(positions.open(botA).length, 1);
  assert.equal(positions.open(botB).length, 0);

  // 2) 正常原子过户
  const summary = positions.handoffFromAccountPeers({
    accountId: accId,
    targetTraderId: botB,
    targetTraderName: '新机器人B',
    excludedTraderIds: [],
  });
  assert.equal(summary.transferred.length, 2);
  assert.deepEqual(summary.sourceTraders, [
    { traderId: botA, traderName: '老机器人A', symbols: ['BTCUSDT', 'ETHUSDT'] },
  ]);

  // 持仓与挂单均迁入 Bot B，且保留原入场价/保护单号与交接审计备注
  assert.equal(positions.open(botA).length, 0);
  assert.equal(positions.pending(botA).length, 0);
  const bOpen = positions.open(botB);
  const bPending = positions.pending(botB);
  assert.equal(bOpen.length, 1);
  assert.equal(bOpen[0]!.id, openPosId);
  assert.equal(bOpen[0]!.stop_order_id, 'SL-BTC-1');
  assert.equal(bOpen[0]!.tp_order_id, 'TP-BTC-1');
  assert.match(bOpen[0]!.open_reasoning, /\[过户接管\]/);
  assert.equal(bPending.length, 1);
  assert.equal(bPending[0]!.id, pendingPosId);
  assert.equal(bPending[0]!.entry_order_id, 'LIMIT-ETH-1');

  // 保护单、在途挂单、当次开仓单归属 Bot B；历史旧单与历史成交仍留 Bot A
  const bOrderIds = orders.exchangeOrderIds(botB);
  const aOrderIds = orders.exchangeOrderIds(botA);
  assert.ok(bOrderIds.has('SL-BTC-1'));
  assert.ok(bOrderIds.has('TP-BTC-1'));
  assert.ok(bOrderIds.has('ENTRY-BTC-LIVE'));
  assert.ok(bOrderIds.has('LIMIT-ETH-1'));
  assert.ok(!bOrderIds.has('OLD-HIST-1'));
  assert.ok(aOrderIds.has('OLD-HIST-1'));
  assert.equal(trades.list(botA, 10).length, 1);
  assert.equal(trades.list(botB, 10).length, 0);

  // 活跃 managed_theses 迁入 Bot B
  const thesis = getDb().get<{ trader_id: number }>(
    "SELECT trader_id FROM managed_theses WHERE symbol = 'BTCUSDT' AND status = 'active'",
  );
  assert.equal(thesis?.trader_id, botB);
});

test('★ positions.handoffFromAccountPeers 遇到目标机器人已持有同标的仓位时原子回滚拒绝', () => {
  const accId = seedAccount('collision-wallet');
  const botA = seedBot({ name: 'A', accountId: accId, dryRun: false });
  const botB = seedBot({ name: 'B', accountId: accId, dryRun: false });

  positions.insert({
    traderId: botA,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 150,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 100,
    stopLoss: 140,
    takeProfit: 170,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'A-sol',
  });
  positions.insert({
    traderId: botB,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 1,
    entryPrice: 151,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 50,
    stopLoss: 141,
    takeProfit: 171,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'B-sol',
  });

  assert.throws(
    () =>
      positions.handoffFromAccountPeers({
        accountId: accId,
        targetTraderId: botB,
        targetTraderName: 'B',
      }),
    /SOLUSDT.*冲突/,
  );
  assert.equal(positions.open(botA).length, 1);
  assert.equal(positions.open(botB).length, 1);
});

test('★ TraderManager 单实盘钱包互斥：拦同钱包双开，模拟盘/纯纸面盘/不同钱包全部豁免', async () => {
  const acc1 = seedAccount('wallet-1');
  const acc2 = seedAccount('wallet-2');
  const liveA = seedBot({ name: '实盘A', accountId: acc1, dryRun: false });
  const liveB = seedBot({ name: '实盘B', accountId: acc1, dryRun: false });
  const dryC = seedBot({ name: '模拟C', accountId: acc1, dryRun: true });
  const paperD = seedBot({ name: '纯纸面D', accountId: null, dryRun: true });
  const liveE = seedBot({ name: '实盘E(不同钱包)', accountId: acc2, dryRun: false });

  const manager = new TraderManager(new Vault(Buffer.alloc(32, 7)));
  const startedIds: number[] = [];
  const internal = manager as unknown as {
    running: Map<number, { abortInFlightCycle(): void; stop(): Promise<void> }>;
    starting: Set<number>;
    startTraderAsync: (id: number, dryRun: boolean) => StartResult;
  };

  internal.startTraderAsync = (id: number) => {
    startedIds.push(id);
    return { ok: true, preflight: [] };
  };

  // liveA 正在运行
  internal.running.set(liveA, {
    abortInFlightCycle: () => undefined,
    stop: async () => undefined,
  });

  // 1) 同钱包另一实盘机器人被拦截，并返回 active_peer 冲突明细
  const blocked = await manager.prepareAndStartTraderAsync(liveB, false);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.conflict?.kind, 'active_peer');
  assert.equal(blocked.conflict?.peerTraderId, liveA);
  assert.equal(blocked.conflict?.peerTraderName, '实盘A');
  assert.equal(startedIds.length, 0);

  // 2) 同钱包模拟盘豁免
  const okDry = await manager.prepareAndStartTraderAsync(dryC, true);
  assert.equal(okDry.ok, true);
  assert.ok(startedIds.includes(dryC));

  // 3) 纯纸面盘豁免
  const okPaper = await manager.prepareAndStartTraderAsync(paperD, true);
  assert.equal(okPaper.ok, true);
  assert.ok(startedIds.includes(paperD));

  // 4) 不同实盘钱包豁免
  const okOtherWallet = await manager.prepareAndStartTraderAsync(liveE, false);
  assert.equal(okOtherWallet.ok, true);
  assert.ok(startedIds.includes(liveE));

  // 5) 对手处于 starting 状态时同样被拦截
  internal.running.delete(liveA);
  internal.starting.add(liveA);
  const blockedByStarting = await manager.prepareAndStartTraderAsync(liveB, false);
  assert.equal(blockedByStarting.ok, false);
  assert.equal(blockedByStarting.conflict?.kind, 'active_peer');
  assert.match(blockedByStarting.error ?? '', /启动中/);
});

test('★ prepareAndStartTraderAsync 自动先对账清理旧机僵死持仓；真实未平仓位则先提示再一键过户启动', async () => {
  const accId = seedAccount('handoff-wallet');
  const botA = seedBot({ name: '旧机A', accountId: accId, dryRun: false });
  const botB = seedBot({ name: '新机B', accountId: accId, dryRun: false });

  const manager = new TraderManager(new Vault(Buffer.alloc(32, 3)));
  const startedIds: number[] = [];
  const reconciledIds: number[] = [];
  let clearStaleOnReconcile = true;

  const internal = manager as unknown as {
    startTraderAsync: (id: number, dryRun: boolean) => StartResult;
    reconcileTrader: (id: number) => Promise<{
      recovered: number;
      corrected: number;
      correctedAttempted: number;
      correctedKept: number;
      funding: number;
    }>;
  };
  internal.startTraderAsync = (id: number) => {
    startedIds.push(id);
    return { ok: true, preflight: [] };
  };
  internal.reconcileTrader = async (id: number) => {
    reconciledIds.push(id);
    if (clearStaleOnReconcile) {
      for (const p of positions.open(id)) positions.close(p.id);
    }
    return { recovered: 0, corrected: 0, correctedAttempted: 0, correctedKept: 0, funding: 0 };
  };

  // 场景 1：旧机 A 在库里有僵死 open 行，交易所实际已平 —— 自动对账清掉后，新机 B 直接无弹窗启动
  positions.insert({
    traderId: botA,
    symbol: 'DOGEUSDT',
    side: 'long',
    quantity: 100,
    entryPrice: 0.2,
    leverage: 3,
    liquidationPrice: null,
    marginUsed: 6.6,
    stopLoss: 0.19,
    takeProfit: 0.23,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'stale-row',
  });
  const resAfterStaleClean = await manager.prepareAndStartTraderAsync(botB, false);
  assert.equal(resAfterStaleClean.ok, true);
  assert.deepEqual(reconciledIds, [botA]);
  assert.deepEqual(startedIds, [botB]);
  assert.equal(positions.open(botA).length, 0);

  // 场景 2：旧机 A 仍有真实未平仓位（对账后仍存在）
  clearStaleOnReconcile = false;
  startedIds.length = 0;
  reconciledIds.length = 0;
  positions.insert({
    traderId: botA,
    symbol: 'ETHUSDT',
    side: 'short',
    quantity: 0.5,
    entryPrice: 3500,
    leverage: 4,
    liquidationPrice: 4200,
    marginUsed: 437.5,
    stopLoss: 3600,
    takeProfit: 3250,
    stopOrderId: 'SL-ETH-LIVE',
    tpOrderId: 'TP-ETH-LIVE',
    openReasoning: 'real-live-pos',
  });

  // 2a) 未传 handoffPositions → 返回 stopped_peer_positions 冲突明细，且不动库
  const conflictRes = await manager.prepareAndStartTraderAsync(botB, false);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict?.kind, 'stopped_peer_positions');
  assert.equal(conflictRes.conflict?.peerTraderId, botA);
  assert.equal(conflictRes.conflict?.positions?.length, 1);
  assert.equal(conflictRes.conflict?.positions?.[0]?.symbol, 'ETHUSDT');
  assert.equal(conflictRes.conflict?.positions?.[0]?.stopLoss, 3600);
  assert.equal(positions.open(botA).length, 1);
  assert.equal(positions.open(botB).length, 0);
  assert.equal(startedIds.length, 0);

  // 2b) 传入 handoffPositions: true → 原子过户 + 双边审计日志 + 返回 handedOffFromTraderIds + 立即启动
  const handoffRes = await manager.prepareAndStartTraderAsync(botB, false, { handoffPositions: true });
  assert.equal(handoffRes.ok, true);
  assert.deepEqual(handoffRes.handedOffFromTraderIds, [botA]);
  assert.deepEqual(startedIds, [botB]);
  assert.equal(positions.open(botA).length, 0);
  assert.equal(positions.open(botB).length, 1);
  assert.equal(positions.open(botB)[0]!.symbol, 'ETHUSDT');

  const allLogs = runtimeLogs.list(20);
  const logsA = allLogs.filter((l) => l.traderId === botA).map((l) => l.message).join('\n');
  const logsB = allLogs.filter((l) => l.traderId === botB).map((l) => l.message).join('\n');
  assert.match(logsA, /过户交接给「新机B」/);
  assert.match(logsB, /从 「旧机A」 过户接管 1 笔持仓/);
});

test('★ prepareAndStartTraderAsync 等待同钱包旧机 stopTrader 排空并拦截重复并发点击', async () => {
  const accId = seedAccount('drain-wallet');
  const botA = seedBot({ name: '旧机A', accountId: accId, dryRun: false });
  const botB = seedBot({ name: '新机B', accountId: accId, dryRun: false });

  const manager = new TraderManager(new Vault(Buffer.alloc(32, 5)));
  let releaseDrain!: () => void;
  let drainFinished = false;
  let startEntered = false;

  const internal = manager as unknown as {
    stoppingTraders: Map<number, Promise<void>>;
    startTraderAsync: (id: number, dryRun: boolean) => StartResult;
  };
  internal.stoppingTraders.set(
    botA,
    new Promise<void>((resolve) => {
      releaseDrain = () => {
        drainFinished = true;
        internal.stoppingTraders.delete(botA);
        resolve();
      };
    }),
  );
  internal.startTraderAsync = () => {
    startEntered = true;
    assert.equal(drainFinished, true, '必须等旧机彻底停稳后再拉起新机');
    return { ok: true, preflight: [] };
  };

  const firstAttempt = manager.prepareAndStartTraderAsync(botB, false);
  // 正在等排空期间，再次点击同一机器人的启动会被立刻挡下
  const dupAttempt = await manager.prepareAndStartTraderAsync(botB, false);
  assert.equal(dupAttempt.ok, false);
  assert.match(dupAttempt.error ?? '', /正在启动中/);
  assert.equal(startEntered, false);

  releaseDrain();
  const firstRes = await firstAttempt;
  assert.equal(firstRes.ok, true);
  assert.equal(startEntered, true);
});
