import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { defaultStrategyConfig } from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { Vault, hashPassword } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import type { BalanceService } from '../services/balance.js';
import { aiModels, exchanges, strategies, traders, users } from '../store/repositories.js';
import type { TraderManager } from '../trader/manager.js';
import { buildServer, type ApiDependencies } from './server.js';

const OWNER = 'exchange_routes_owner';
const PASSWORD = 'exchange-routes-test-password-1';
const JWT_SECRET = 'exchange-routes-jwt-secret-placeholder-123456';

let workDir: string;
let app: FastifyInstance;
let token = '';
let runningSet = new Set<number>();
let startingSet = new Set<number>();
let invalidatedAccounts: number[] = [];
let invalidatedBalances: number[] = [];
let throwLiveUpdateError = false;

function stubDependencies(): ApiDependencies {
  return {
    vault: new Vault(randomBytes(32)),
    manager: {
      runningSince: () => new Map<number, number>(),
      runningIds: () => [...runningSet],
      statusOf: (id: number) => (runningSet.has(id) ? 'running' : 'stopped'),
      nextCycleAtOf: () => null,
      isRunning: (id: number) => runningSet.has(id),
      isStarting: (id: number) => startingSet.has(id),
      applyLiveUpdate: () => {
        if (throwLiveUpdateError) throw new Error('GUARD_INTERNAL_DETAIL_LEAK');
        return false;
      },
      invalidateConnectionsForAccount: (id: number) => {
        invalidatedAccounts.push(id);
        return 0;
      },
    } as unknown as TraderManager,
    jwtSecret: JWT_SECRET,
    publicConnection: { environment: 'demo' } as unknown as ExchangeConnection,
    balance: {
      invalidate: (id: number) => invalidatedBalances.push(id),
      invalidateAll: () => undefined,
      getAll: async () => new Map(),
      get: async () => ({ ok: false as const, error: 'stub' }),
      walletBalanceOf: async () => null,
    } as unknown as BalanceService,
  };
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-exch-routes-'));
  initDb(path.join(workDir, 'test.sqlite'));
  app = await buildServer(stubDependencies());
  await app.ready();
});

after(async () => {
  await app.close();
  closeDb();
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* Windows SQLite lock tolerance */
  }
});

beforeEach(async () => {
  const db = getDb();
  db.exec(
    'DELETE FROM settings; DELETE FROM positions; DELETE FROM orders; DELETE FROM trades;' +
      ' DELETE FROM traders; DELETE FROM strategies; DELETE FROM ai_models; DELETE FROM exchange_accounts; DELETE FROM users;',
  );
  runningSet = new Set();
  startingSet = new Set();
  invalidatedAccounts = [];
  invalidatedBalances = [];
  throwLiveUpdateError = false;

  users.create(OWNER, hashPassword(PASSWORD), 'owner');
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: OWNER, password: PASSWORD },
  });
  assert.equal(login.statusCode, 200);
  token = (login.json() as { token: string }).token;
});

const auth = () => ({ authorization: `Bearer ${token}` });

function seedModel(apiKeyEnc = ''): number {
  return aiModels.create({
    provider: 'deepseek',
    label: 'ds-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc,
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  }).id;
}

test('exchange-accounts: POST 创建、GET 脱敏返回、PATCH 不存在返 404', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/api/exchange-accounts',
    headers: auth(),
    payload: {
      exchange: 'binance',
      label: 'main-binance',
      apiKey: 'demo-exchange-key-1234567890abcdef',
      apiSecret: 'demo-exchange-secret-1234567890abcdef',
      testnet: true,
      canTrade: true,
    },
  });
  assert.equal(created.statusCode, 200, created.payload);
  const acc = created.json() as { id: number; apiKey?: string; apiKeyMasked: string };
  assert.equal(acc.apiKey, undefined);
  assert.match(acc.apiKeyMasked, /…/);

  const notFound = await app.inject({
    method: 'PATCH',
    url: '/api/exchange-accounts/999999',
    headers: auth(),
    payload: { label: 'ghost' },
  });
  assert.equal(notFound.statusCode, 404);
});

test('★★★ #152 P1 #3: PATCH /api/exchange-accounts/:id 拦截 running/starting 机器人返 409 并校验 exchange 不可变', async () => {
  const acc = exchanges.create({
    exchange: 'binance',
    label: 'acct-1',
    apiKey: 'demo-key-1234567890',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });
  const modelId = seedModel();
  const trader = traders.create({
    name: 'bot-1',
    exchangeAccountId: acc.id,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    mode: 'ai_managed',
    dryRun: true,
  });

  // 1) 拒绝把 binance 改成 gate（不再静默忽略 exchange）
  const mismatch = await app.inject({
    method: 'PATCH',
    url: `/api/exchange-accounts/${acc.id}`,
    headers: auth(),
    payload: { exchange: 'gate', label: 'try-switch' },
  });
  assert.equal(mismatch.statusCode, 400);

  // 2) 允许前端表单原样携带未变更的 exchange（同值校验通过）
  const sameExchange = await app.inject({
    method: 'PATCH',
    url: `/api/exchange-accounts/${acc.id}`,
    headers: auth(),
    payload: { exchange: 'binance', label: 'acct-renamed' },
  });
  assert.equal(sameExchange.statusCode, 200, sameExchange.payload);
  assert.equal(exchanges.get(acc.id)?.label, 'acct-renamed');
  assert.ok(invalidatedAccounts.includes(acc.id));
  assert.ok(invalidatedBalances.includes(acc.id));

  // 3) 内存运行中 -> 返 409 且不改库
  runningSet.add(trader.id);
  const blockedRunning = await app.inject({
    method: 'PATCH',
    url: `/api/exchange-accounts/${acc.id}`,
    headers: auth(),
    payload: { label: 'should-block-running' },
  });
  assert.equal(blockedRunning.statusCode, 409);
  assert.equal(exchanges.get(acc.id)?.label, 'acct-renamed');

  // 4) 启动途中（isStarting）-> 同样返 409
  runningSet.clear();
  startingSet.add(trader.id);
  const blockedStarting = await app.inject({
    method: 'PATCH',
    url: `/api/exchange-accounts/${acc.id}`,
    headers: auth(),
    payload: { label: 'should-block-starting' },
  });
  assert.equal(blockedStarting.statusCode, 409);
  assert.equal(exchanges.get(acc.id)?.label, 'acct-renamed');
});

test('DELETE /api/exchange-accounts/:id 拦截 running 返 409，并在事务中原子解绑已停止机器人后删除', async () => {
  const acc = exchanges.create({
    exchange: 'binance',
    label: 'acct-del',
    apiKey: 'demo-key-1234567890',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });
  const modelId = seedModel();
  const stoppedBot = traders.create({
    name: 'stopped-bot',
    exchangeAccountId: acc.id,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    mode: 'ai_managed',
    dryRun: true,
  });

  runningSet.add(stoppedBot.id);
  const blocked = await app.inject({
    method: 'DELETE',
    url: `/api/exchange-accounts/${acc.id}`,
    headers: auth(),
  });
  assert.equal(blocked.statusCode, 409);

  runningSet.clear();
  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/exchange-accounts/${acc.id}`,
    headers: auth(),
  });
  assert.equal(deleted.statusCode, 200, deleted.payload);
  assert.deepEqual(deleted.json(), { ok: true, detachedTraders: 1 });
  assert.equal(exchanges.get(acc.id), undefined);
  assert.equal(traders.get(stoppedBot.id)?.exchangeAccountId, null);
});

test('POST /api/ai-models/test-draft 用 Zod 校验 modelId，且将无法解密密文收入 try/catch 返 400', async () => {
  const badModelId = await app.inject({
    method: 'POST',
    url: '/api/ai-models/test-draft',
    headers: auth(),
    payload: {
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: '',
      apiKey: '',
      modelId: -5,
    },
  });
  assert.equal(badModelId.statusCode, 400);

  // 用另一把主密钥加密后的密文在当前 vault 下会解密失败
  const foreignVault = new Vault(randomBytes(32));
  const corruptedModelId = seedModel(foreignVault.encrypt('foreign-key-value'));

  const res = await app.inject({
    method: 'POST',
    url: '/api/ai-models/test-draft',
    headers: auth(),
    payload: {
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: '',
      apiKey: '',
      modelId: corruptedModelId,
    },
  });
  assert.equal(res.statusCode, 400);
  const body = res.json() as { ok: boolean; message: string };
  assert.equal(body.ok, false);
  assert.match(body.message, /无法解密/);
});

test('POST /api/strategies/:id/check 捕获 vault 解密失败并返回 400，不抛出未捕获 500', async () => {
  const strategy = strategies.create({
    name: 'strat-check',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  });
  const foreignVault = new Vault(randomBytes(32));
  const badModelId = seedModel(foreignVault.encrypt('foreign-key-value'));

  const res = await app.inject({
    method: 'POST',
    url: `/api/strategies/${strategy.id}/check`,
    headers: auth(),
    payload: { aiModelId: badModelId },
  });
  assert.equal(res.statusCode, 400);
  const body = res.json() as { ok: boolean; error: string };
  assert.equal(body.ok, false);
  assert.match(body.error, /无法解密/);
});

test('guard() 对 PATCH /api/strategies/:id 内部未预期异常返 500 且不回显 error.message', async () => {
  const strat = strategies.create({
    name: 'guard-test-strat',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  });
  const modelId = seedModel();
  const bot = traders.create({
    name: 'guard-test-bot',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: strat.id,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    mode: 'strategy',
    dryRun: true,
  });
  runningSet.add(bot.id);
  throwLiveUpdateError = true;

  const nextCfg = defaultStrategyConfig();
  nextCfg.riskControl.maxPositions = 3;
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/strategies/${strat.id}`,
    headers: auth(),
    payload: { config: nextCfg },
  });
  assert.equal(res.statusCode, 500);
  assert.ok(!res.payload.includes('GUARD_INTERNAL_DETAIL_LEAK'));
  assert.equal((res.json() as { error: string }).error, '服务器内部错误，请稍后重试');
});

test('PATCH /api/auth/account 用户名冲突返 409 且原子事务不部分落库', async () => {
  users.create('second_operator', hashPassword('second-password-123'), 'owner');
  const beforeUser = users.findByUsername(OWNER);
  assert.ok(beforeUser);

  const conflictRes = await app.inject({
    method: 'PATCH',
    url: '/api/auth/account',
    headers: auth(),
    payload: {
      currentPassword: PASSWORD,
      username: 'second_operator',
      newPassword: 'should-not-commit-password',
    },
  });
  assert.equal(conflictRes.statusCode, 409);

  // 原密码与原用户名仍保持一致，事务未破坏密码或会话状态
  const reLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: OWNER, password: PASSWORD },
  });
  assert.equal(reLogin.statusCode, 200);
});

test('★★★ P0-3: POST /api/ai-models 支持 inheritKeyFromModelId 复用同厂商密文且拦截跨厂商/空密钥', async () => {
  // 1) 创建带有效密钥的来源模型
  const sourceRes = await app.inject({
    method: 'POST',
    url: '/api/ai-models',
    headers: auth(),
    payload: {
      provider: 'deepseek',
      label: 'DeepSeek 主模型',
      model: 'deepseek-chat',
      baseUrl: '',
      apiKey: 'demo-deepseek-key-fixture-987654',
    },
  });
  assert.equal(sourceRes.statusCode, 200, sourceRes.payload);
  const sourceModel = sourceRes.json() as { id: number };
  const sourceSecretRow = aiModels.getWithSecret(sourceModel.id);
  assert.ok(sourceSecretRow?.api_key_enc, '来源模型必须已加密落库 api_key_enc');

  // 2) apiKey 留空 + 传同厂商 inheritKeyFromModelId → 直接复制密文，不暴露明文
  const inheritedRes = await app.inject({
    method: 'POST',
    url: '/api/ai-models',
    headers: auth(),
    payload: {
      provider: 'deepseek',
      label: 'DeepSeek · deepseek-reasoner',
      model: 'deepseek-reasoner',
      baseUrl: '',
      apiKey: '',
      inheritKeyFromModelId: sourceModel.id,
    },
  });
  assert.equal(inheritedRes.statusCode, 200, inheritedRes.payload);
  assert.ok(
    !inheritedRes.payload.includes('demo-deepseek-key-fixture-987654'),
    '响应体绝不能泄露明文 API Key',
  );
  const inheritedModel = inheritedRes.json() as { id: number };
  const inheritedSecretRow = aiModels.getWithSecret(inheritedModel.id);
  assert.equal(
    inheritedSecretRow?.api_key_enc,
    sourceSecretRow.api_key_enc,
    '★ 必须复用来源模型的密文 api_key_enc',
  );

  // 3) 跨厂商复用 → 返 400
  const crossProvider = await app.inject({
    method: 'POST',
    url: '/api/ai-models',
    headers: auth(),
    payload: {
      provider: 'openai',
      label: 'OpenAI 越权复用',
      model: 'gpt-4o',
      baseUrl: '',
      apiKey: '',
      inheritKeyFromModelId: sourceModel.id,
    },
  });
  assert.equal(crossProvider.statusCode, 400);

  // 4) 来源模型无密钥 → 返 400
  const emptySourceId = seedModel('');
  const emptyInherit = await app.inject({
    method: 'POST',
    url: '/api/ai-models',
    headers: auth(),
    payload: {
      provider: 'deepseek',
      label: '空来源复用',
      model: 'deepseek-reasoner',
      baseUrl: '',
      apiKey: '',
      inheritKeyFromModelId: emptySourceId,
    },
  });
  assert.equal(emptyInherit.statusCode, 400);

  // 5) 显式填写 apiKey 时优先使用新密钥，不覆盖为来源密文
  const explicitRes = await app.inject({
    method: 'POST',
    url: '/api/ai-models',
    headers: auth(),
    payload: {
      provider: 'deepseek',
      label: 'DeepSeek 独立密钥',
      model: 'deepseek-reasoner',
      baseUrl: '',
      apiKey: 'demo-independent-key-fixture-111111',
      inheritKeyFromModelId: sourceModel.id,
    },
  });
  assert.equal(explicitRes.statusCode, 200, explicitRes.payload);
  const explicitId = (explicitRes.json() as { id: number }).id;
  const explicitRow = aiModels.getWithSecret(explicitId);
  assert.ok(explicitRow?.api_key_enc);
  assert.notEqual(explicitRow?.api_key_enc, sourceSecretRow.api_key_enc);
});
