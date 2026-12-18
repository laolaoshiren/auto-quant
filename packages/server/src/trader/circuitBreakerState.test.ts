import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { defaultStrategyConfig } from '@aq/shared';

import { closeDb, initDb } from '../db/index.js';
import {
  aiModels,
  equity as equityStore,
  traders as traderStore,
} from '../store/repositories.js';
import { applyReconciledTransfersForTrader } from './circuitBreakerState.js';

let tmpDir = '';

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-cb-transfer-'));
  initDb(path.join(tmpDir, 'test.sqlite'));
});

after(() => {
  closeDb();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('实盘入金 TRANSFER 幂等同步 initialEquity 与高水位，且重复流水不二次叠加', () => {
  const model = aiModels.create({
    provider: 'deepseek',
    label: 'deposit-test-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 120,
    maxRetries: 2,
  });

  const created = traderStore.create({
    name: 'deposit-sync-bot',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    mode: 'ai_managed',
    initialEquity: 50.13,
    dryRun: false,
  });

  equityStore.insert({
    traderId: created.id,
    timestamp: new Date(Date.now() - 60_000).toISOString(),
    equity: 42.0,
    availableBalance: 42.0,
    unrealizedPnl: 0,
    marginUsed: 0,
    openPositions: 0,
    accountEquity: 42.0,
    accountUnrealizedPnl: 0,
  });

  const notices: string[] = [];
  const ctx = {
    traderId: created.id,
    traderName: created.name,
    isDryRun: false,
    broker: { getIncome: async () => [] },
    lastBreakerInput: null,
    effectiveConfig: () => defaultStrategyConfig(),
    emit: (_level: 'info' | 'warn' | 'error', msg: string) => notices.push(msg),
  };

  const transfer = {
    symbol: '',
    incomeType: 'TRANSFER' as const,
    income: '60',
    asset: 'USDT',
    time: Date.now(),
    info: 'TRANSFER',
    tranId: '9988776655',
    tradeId: '',
  };
  const accountAfterDeposit = {
    equity: 102.0,
    walletBalance: 102.0,
    availableBalance: 102.0,
    unrealizedPnl: 0,
    marginUsed: 0,
    openOrderMargin: 0,
  };

  // 首次同步：+60 U 入金应把 initialEquity 从 50.13 精确抬升至 110.13
  applyReconciledTransfersForTrader(ctx, [transfer], accountAfterDeposit);
  assert.equal(traderStore.get(created.id)?.initialEquity, 110.13);
  assert.equal(notices.length, 1);

  // 重复收到同一笔 tranId：幂等不二次累加
  applyReconciledTransfersForTrader(ctx, [transfer], accountAfterDeposit);
  assert.equal(traderStore.get(created.id)?.initialEquity, 110.13);
  assert.equal(notices.length, 1);
});
