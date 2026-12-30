import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { defaultStrategyConfig } from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { Vault, hashPassword } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import type { BalanceService } from '../services/balance.js';
import { aiModels, decisions, exchanges, positions, settings, strategies, trades, traders, users } from '../store/repositories.js';
import type { TraderManager } from '../trader/manager.js';
import type { MarketPort } from '../market/port.js';
import {
  clearV4OpenFundingCacheForTest,
  emptyV4ExecutionStats,
  warmOpenFundingHistory,
  writeV4PortfolioState,
} from '../v4/index.js';
import { AppError, buildServer, type ApiDependencies } from './server.js';

const OWNER = 'trader_control_owner';
const PASSWORD = 'trader-control-test-password-1';
const JWT_SECRET = 'trader-control-jwt-secret-placeholder-12345';

let workDir: string;
let staticDir: string;
let app: FastifyInstance;
let token = '';

let runningSet = new Set<number>();
let startingSet = new Set<number>();
let startBehavior: (
  id: number,
  dryRun: boolean,
  options?: { handoffPositions?: boolean },
) => { ok: boolean; error?: string; preflight: unknown[]; conflict?: unknown; handedOffFromTraderIds?: number[] } = () => ({
  ok: true,
  preflight: [],
});
let stopCalls: number[] = [];
let closeAllBehavior: (id: number) => Promise<unknown> = async () => ({ closed: 1 });
let closeSymbolBehavior: (id: number, symbol: string) => Promise<unknown> = async () => ({ closed: 1 });
let runCycleBehavior: (id: number) => Promise<unknown> = async () => ({ cycleNumber: 1 });
let reconcileBehavior: (id: number) => Promise<unknown> = async () => ({ imported: 0 });
let reviewBehavior: (id: number) => { accepted: boolean; note: string } = () => ({
  accepted: true,
  note: 'queued',
});

function stubDependencies(withStaticDir: string): ApiDependencies {
  return {
    vault: new Vault(randomBytes(32)),
    webDistDir: withStaticDir,
    manager: {
      runningSince: () => new Map<number, number>(),
      runningIds: () => [...runningSet],
      statusOf: (id: number) => (runningSet.has(id) ? 'running' : 'stopped'),
      nextCycleAtOf: () => null,
      isRunning: (id: number) => runningSet.has(id),
      isStarting: (id: number) => startingSet.has(id),
      dryRunOf: () => null,
      readCircuitBreaker: () => null,
      leverageCap: () => null,
      paperStartingBalanceOf: (id: number) => {
        const row = traders.get(id);
        return row?.paperStartingBalance || row?.initialEquity || 1000;
      },
      invalidateConnectionsForAccount: () => 0,
      startTraderAsync: (id: number, dryRun: boolean) => startBehavior(id, dryRun),
      prepareAndStartTraderAsync: async (
        id: number,
        dryRun: boolean,
        options?: { handoffPositions?: boolean },
      ) => startBehavior(id, dryRun, options),
      stopTrader: async (id: number) => {
        stopCalls.push(id);
        runningSet.delete(id);
      },
      closeAllPositions: (id: number) => closeAllBehavior(id),
      closePosition: (id: number, symbol: string) => closeSymbolBehavior(id, symbol),
      runCycleNow: (id: number) => runCycleBehavior(id),
      reconcileTrader: (id: number) => reconcileBehavior(id),
      requestAgentReview: (id: number) => reviewBehavior(id),
      applyLiveUpdate: () => false,
    } as unknown as TraderManager,
    jwtSecret: JWT_SECRET,
    publicConnection: {
      environment: 'demo',
      market: {
        premiumIndex: async () => [],
      },
    } as unknown as ExchangeConnection,
    balance: {
      invalidate: () => undefined,
      invalidateAll: () => undefined,
      getAll: async () => new Map(),
      get: async () => ({ ok: false as const, error: 'stub' }),
      walletBalanceOf: async () => 500,
    } as unknown as BalanceService,
  };
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-ctrl-routes-'));
  staticDir = path.join(workDir, 'web-dist');
  mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>console</body></html>');
  writeFileSync(path.join(staticDir, 'assets', 'app-abc123.js'), 'console.log("ok");');

  initDb(path.join(workDir, 'test.sqlite'));
  app = await buildServer(stubDependencies(staticDir));
  /* 在构建完默认路由后再注册两条仅用于回归 guard/AppError 的内部测试路由。 */
  app.get('/api/test-guard-unexpected', async () => {
    throw new Error('SENSITIVE_DB_PATH_OR_KEY_LEAK');
  });
  app.get('/api/test-guard-app-error', async () => {
    throw new AppError('明确的业务校验失败', 400);
  });
  await app.ready();
});

after(async () => {
  await app.close();
  closeDb();
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

beforeEach(async () => {
  const db = getDb();
  db.exec(
    'DELETE FROM decision_records; DELETE FROM runtime_logs; DELETE FROM settings;' +
      ' DELETE FROM positions; DELETE FROM orders; DELETE FROM trades;' +
      ' DELETE FROM traders; DELETE FROM strategies; DELETE FROM ai_models; DELETE FROM exchange_accounts; DELETE FROM users;',
  );
  runningSet = new Set();
  startingSet = new Set();
  stopCalls = [];
  startBehavior = () => ({ ok: true, preflight: [] });
  closeAllBehavior = async () => ({ closed: 1 });
  closeSymbolBehavior = async () => ({ closed: 1 });
  runCycleBehavior = async () => ({ cycleNumber: 1 });
  reconcileBehavior = async () => ({ imported: 0 });
  reviewBehavior = () => ({ accepted: true, note: 'queued' });

  users.create(OWNER, hashPassword(PASSWORD), 'owner');
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: OWNER, password: PASSWORD },
  });
  token = (login.json() as { token: string }).token;
});

const auth = () => ({ authorization: `Bearer ${token}` });

function seedModel(model = 'deepseek-chat', label = 'm'): number {
  return aiModels.create({
    provider: 'deepseek',
    label,
    model,
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  }).id;
}

test('traderControlRoutes: 创建/列表/启停/平仓/立即执行/对账/审视/删除 完整行为流', async () => {
  const modelId = seedModel('deepseek-chat');
  const strat = strategies.create({
    name: 'strat-1',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  });
  const acc = exchanges.create({
    exchange: 'binance',
    label: 'acct',
    apiKey: 'demo-key-1234567890',
    apiSecretEnc: 'v1:00:00:00',
    testnet: true,
    canTrade: true,
  });

  // POST /api/traders（纯模拟盘）
  const created = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: auth(),
    payload: {
      name: 'ctrl-bot',
      exchangeAccountId: acc.id,
      aiModelId: modelId,
      strategyId: strat.id,
      cycleIntervalMinutes: 15,
      paperStartingBalance: 1000,
      dryRun: true,
      mode: 'strategy',
    },
  });
  assert.equal(created.statusCode, 200, created.payload);
  const botId = (created.json() as { id: number }).id;

  // POST /api/traders/:id/start（存在 -> 成功；不存在 -> 404；失败 -> 400）
  const startMissing = await app.inject({ method: 'POST', url: '/api/traders/999999/start', headers: auth() });
  assert.equal(startMissing.statusCode, 404);

  const started = await app.inject({ method: 'POST', url: `/api/traders/${botId}/start`, headers: auth() });
  assert.equal(started.statusCode, 200);

  startBehavior = () => ({ ok: false, error: '缺少 API Key', preflight: [] });
  const startFail = await app.inject({ method: 'POST', url: `/api/traders/${botId}/start`, headers: auth() });
  assert.equal(startFail.statusCode, 400);

  // 同钱包冲突返回 HTTP 409 并透传 conflict；确认 handoffPositions: true 正确透传
  let capturedHandoff = false;
  startBehavior = (_id, _dryRun, opts) => {
    capturedHandoff = opts?.handoffPositions === true;
    if (!capturedHandoff) {
      return {
        ok: false,
        error: '旧机有未平持仓',
        preflight: [],
        conflict: {
          kind: 'stopped_peer_positions',
          peerTraderId: 99,
          peerTraderName: 'old-bot',
          positions: [],
        },
      };
    }
    return { ok: true, preflight: [], handedOffFromTraderIds: [99] };
  };
  const startConflict = await app.inject({ method: 'POST', url: `/api/traders/${botId}/start`, headers: auth() });
  assert.equal(startConflict.statusCode, 409);
  assert.equal((startConflict.json() as { conflict?: { kind?: string } }).conflict?.kind, 'stopped_peer_positions');
  assert.equal(capturedHandoff, false);

  const startWithHandoff = await app.inject({
    method: 'POST',
    url: `/api/traders/${botId}/start`,
    headers: auth(),
    payload: { handoffPositions: true },
  });
  assert.equal(startWithHandoff.statusCode, 200);
  assert.equal(capturedHandoff, true);

  // POST /stop
  const stopped = await app.inject({ method: 'POST', url: `/api/traders/${botId}/stop`, headers: auth() });
  assert.equal(stopped.statusCode, 200);
  assert.ok(stopCalls.includes(botId));

  // POST /positions/close-all & /positions/:symbol/close
  let capturedSymbol = '';
  closeSymbolBehavior = async (_id, sym) => {
    capturedSymbol = sym;
    return { closed: 1 };
  };
  const closeOne = await app.inject({
    method: 'POST',
    url: `/api/traders/${botId}/positions/btcusdt/close`,
    headers: auth(),
  });
  assert.equal(closeOne.statusCode, 200);
  assert.equal(capturedSymbol, 'BTCUSDT');

  closeAllBehavior = async () => {
    throw new Error('无持仓可平');
  };
  const closeAllErr = await app.inject({
    method: 'POST',
    url: `/api/traders/${botId}/positions/close-all`,
    headers: auth(),
  });
  assert.equal(closeAllErr.statusCode, 400);

  // POST /run-once & /reconcile
  const runOnce = await app.inject({ method: 'POST', url: `/api/traders/${botId}/run-once`, headers: auth() });
  assert.equal(runOnce.statusCode, 200);
  const reconcile = await app.inject({ method: 'POST', url: `/api/traders/${botId}/reconcile`, headers: auth() });
  assert.equal(reconcile.statusCode, 200);

  // DELETE /api/traders/:id
  const del = await app.inject({ method: 'DELETE', url: `/api/traders/${botId}`, headers: auth() });
  assert.equal(del.statusCode, 200);
  assert.equal(traders.get(botId), undefined);
});

test('★★★ #154 P1 #11: /api/traders/:id/token-billing 对 ai_managed 按全局默认 ⭐ 模型计费、strategy 按绑定模型计费', async () => {
  // 占位模型是昂贵的 claude-opus（$15/$75），绝不能污染 ai_managed 的计费
  const placeholderOpusId = seedModel('claude-opus-4-5', 'placeholder-opus');
  const defaultModelName = 'workbuddy/deepseek-v4.1-flash';

  const managed = traders.create({
    name: 'managed-bot',
    exchangeAccountId: null,
    aiModelId: placeholderOpusId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    mode: 'ai_managed',
    dryRun: true,
  });
  decisions.log({
    traderId: managed.id,
    cycleNumber: 1,
    systemPrompt: 'S',
    userPrompt: 'U',
    cotTrace: '单模型分析文本',
    decisions: [],
    rawResponse: '',
    executionLog: [],
    candidateSymbols: ['BTCUSDT'],
    success: true,
    error: null,
    aiLatencyMs: 500,
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
  });

  // 未星标全局默认模型时，绝不按占位 Opus 计费，也不再硬编码回落旧预设名
  const unsetBillingRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${managed.id}/token-billing`,
    headers: auth(),
  });
  assert.equal(unsetBillingRes.statusCode, 200);
  const unsetBilling = unsetBillingRes.json() as { model: string; totalCostUsd: number | null };
  assert.equal(unsetBilling.model, '');
  assert.equal(unsetBilling.totalCostUsd, null);

  // 星标全局默认模型后，ai_managed 按全局默认模型计费
  const defaultId = seedModel(defaultModelName, 'default-flash');
  settings.set('default_ai_model_id', String(defaultId));

  const managedBillingRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${managed.id}/token-billing`,
    headers: auth(),
  });
  assert.equal(managedBillingRes.statusCode, 200);
  const managedBilling = managedBillingRes.json() as { model: string; totalCostUsd: number | null };
  assert.equal(managedBilling.model, defaultModelName);
  assert.ok(managedBilling.totalCostUsd !== null && managedBilling.totalCostUsd < 2, '绝不能按占位 Opus ($90) 计费');

  // strategy 模式仍按自身绑定的 aiModelId 计费
  const strat = strategies.create({
    name: 'strat-billing',
    description: '',
    config: defaultStrategyConfig(),
    presetId: null,
  });
  const stratBot = traders.create({
    name: 'strategy-bot',
    exchangeAccountId: null,
    aiModelId: placeholderOpusId,
    strategyId: strat.id,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    mode: 'strategy',
    dryRun: true,
  });
  const stratRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${stratBot.id}/token-billing`,
    headers: auth(),
  });
  assert.equal((stratRes.json() as { model: string }).model, 'claude-opus-4-5');

  // ai_managed 显式选择自定义模型时：aiManagedUsePresetModel=false 且按所选模型计费，支持停机 PATCH 重置回预设
  const minimaxId = seedModel('workbuddy/minimax-m4', 'MiniMax M4');
  const createdCustom = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: auth(),
    payload: {
      name: '智能托管 · MiniMax M4',
      mode: 'ai_managed',
      managedRiskProfile: 'aggressive',
      exchangeAccountId: null,
      paperStartingBalance: 50,
      cycleIntervalMinutes: 15,
      aiModelId: minimaxId,
      dryRun: true,
    },
  });
  assert.equal(createdCustom.statusCode, 200);
  const customBody = createdCustom.json() as {
    id: number;
    aiModelId: number;
    aiManagedUsePresetModel?: boolean;
  };
  assert.equal(customBody.aiModelId, minimaxId);
  assert.equal(customBody.aiManagedUsePresetModel, false);

  const customBill = await app.inject({
    method: 'GET',
    url: `/api/traders/${customBody.id}/token-billing`,
    headers: auth(),
  });
  assert.equal((customBill.json() as { model: string }).model, 'workbuddy/minimax-m4');

  const resetPatch = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${customBody.id}`,
    headers: auth(),
    payload: { aiModelId: null },
  });
  assert.equal(resetPatch.statusCode, 200);
  assert.equal((resetPatch.json() as { aiManagedUsePresetModel?: boolean }).aiManagedUsePresetModel, true);

  const resetBill = await app.inject({
    method: 'GET',
    url: `/api/traders/${customBody.id}/token-billing`,
    headers: auth(),
  });
  assert.equal((resetBill.json() as { model: string }).model, defaultModelName);
});

test('api/server.ts + traderDataRoutes + marketEventsRoutes 安全回归矩阵', async () => {
  // 1) webDistDir 存在时：/api/* 下发 Cache-Control: no-store；/assets/* 永久缓存；index.html no-cache
  const apiRes = await app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(apiRes.statusCode, 200);
  assert.equal(apiRes.headers['cache-control'], 'no-store');
  const health = apiRes.json() as {
    ok: boolean;
    environment: string;
    dryRun: boolean;
    db: string;
    staleTraders: unknown[];
    runningTraders: number;
  };
  assert.equal(typeof health.ok, 'boolean');
  assert.ok('environment' in health && 'dryRun' in health && 'db' in health && Array.isArray(health.staleTraders));

  const assetRes = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
  assert.equal(assetRes.statusCode, 200);
  assert.equal(assetRes.headers['cache-control'], 'public, max-age=31536000, immutable');

  const htmlRes = await app.inject({ method: 'GET', url: '/' });
  assert.equal(htmlRes.statusCode, 200);
  assert.equal(htmlRes.headers['cache-control'], 'no-cache, must-revalidate');

  // 2) 未预期异常返回 500 且绝不泄漏 error.message；AppError 返回 400 且保留文案
  const leakRes = await app.inject({ method: 'GET', url: '/api/test-guard-unexpected', headers: auth() });
  assert.equal(leakRes.statusCode, 500);
  assert.ok(!leakRes.payload.includes('SENSITIVE_DB_PATH_OR_KEY_LEAK'));
  assert.equal((leakRes.json() as { error: string }).error, '服务器内部错误，请稍后重试');

  const appErrRes = await app.inject({ method: 'GET', url: '/api/test-guard-app-error', headers: auth() });
  assert.equal(appErrRes.statusCode, 400);
  assert.equal((appErrRes.json() as { error: string }).error, '明确的业务校验失败');

  // 3) /decisions/:recordId 拒绝负数/小数等非法 ID (400)
  const modelId = seedModel('deepseek-chat');
  const bot = traders.create({
    name: 'data-guard-bot',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    mode: 'ai_managed',
    dryRun: true,
  });
  for (const badRecordId of ['-1', '1.5', '1e21']) {
    const r = await app.inject({
      method: 'GET',
      url: `/api/traders/${bot.id}/decisions/${badRecordId}`,
      headers: auth(),
    });
    assert.equal(r.statusCode, 400, `/decisions/${badRecordId} 应返回 400`);
  }

  // 4) /selfcheck 与 /positions 不存在 traderId 返回 404 且不写 runtime_logs
  const logsBeforeSelfcheck = getDb().count('SELECT COUNT(*) AS n FROM runtime_logs');
  const scRes = await app.inject({
    method: 'POST',
    url: '/api/traders/999999/selfcheck',
    headers: auth(),
  });
  assert.equal(scRes.statusCode, 404);
  assert.equal(getDb().count('SELECT COUNT(*) AS n FROM runtime_logs'), logsBeforeSelfcheck);
  assert.equal(getDb().count("SELECT COUNT(*) AS n FROM runtime_logs WHERE scope = 'selfcheck'"), 0);

  const posRes = await app.inject({
    method: 'GET',
    url: '/api/traders/999999/positions',
    headers: auth(),
  });
  assert.equal(posRes.statusCode, 404);

  // 5) /api/events heartbeat 调用 unref()
  const wsSrc = readFileSync(new URL('./routes/marketEventsRoutes.ts', import.meta.url), 'utf8');
  assert.match(wsSrc, /heartbeat\.unref\?\.\(\)/);
});

test('PUT /api/traders/order 需鉴权、去重落库并经 GET /api/catalog 回读', async () => {
  const unauthed = await app.inject({
    method: 'PUT',
    url: '/api/traders/order',
    payload: { ids: [29, 21] },
  });
  assert.equal(unauthed.statusCode, 401);

  const bad = await app.inject({
    method: 'PUT',
    url: '/api/traders/order',
    headers: auth(),
    payload: { ids: [0, -1] },
  });
  assert.equal(bad.statusCode, 400);

  const saved = await app.inject({
    method: 'PUT',
    url: '/api/traders/order',
    headers: auth(),
    payload: { ids: [29, 21, 29, 27, 25] },
  });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json(), { ok: true, ids: [29, 21, 27, 25] });

  const catalog = await app.inject({
    method: 'GET',
    url: '/api/catalog',
    headers: auth(),
  });
  assert.equal(catalog.statusCode, 200);
  assert.deepEqual((catalog.json() as { traderOrder?: number[] }).traderOrder, [29, 21, 27, 25]);
});

test('V4.5 API：adaptive 档位仅允许 portfolio_quant（默认 adaptive），非 V4 拒绝 400，且 /v4-state 返回 engineVersion: 2 机构遥测与实时纸面资金费', async () => {
  clearV4OpenFundingCacheForTest();
  seedModel('deepseek-chat', '默认模型');

  // 1) 新建 portfolio_quant 省略 managedRiskProfile → 默认 'adaptive'
  const createV4 = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: auth(),
    payload: {
      name: 'V4.5 旗舰测试机',
      mode: 'portfolio_quant',
      exchangeAccountId: null,
      strategyId: null,
      cycleIntervalMinutes: 240,
      paperStartingBalance: 1000,
      dryRun: true,
    },
  });
  assert.equal(createV4.statusCode, 200, createV4.payload);
  const v4Bot = createV4.json() as { id: number; managedRiskProfile: string };
  assert.equal(v4Bot.managedRiskProfile, 'adaptive');

  // GET /api/traders 回读同样必须为 'adaptive'（回归修复 managedRiskProfileOf 误回落）
  const listRes = await app.inject({ method: 'GET', url: '/api/traders', headers: auth() });
  assert.equal(listRes.statusCode, 200);
  const listedV4 = (listRes.json() as Array<{ id: number; managedRiskProfile: string }>).find(
    (t) => t.id === v4Bot.id,
  );
  assert.equal(listedV4?.managedRiskProfile, 'adaptive');

  // 2) 非 portfolio_quant 创建或 PATCH 提交 'adaptive' 必须返回 HTTP 400 + 清晰中文提示
  for (const nonV4Mode of ['ai_managed', 'quant'] as const) {
    const badCreate = await app.inject({
      method: 'POST',
      url: '/api/traders',
      headers: auth(),
      payload: {
        name: `非法_${nonV4Mode}`,
        mode: nonV4Mode,
        managedRiskProfile: 'adaptive',
        exchangeAccountId: null,
        strategyId: null,
        cycleIntervalMinutes: 15,
        paperStartingBalance: 100,
        dryRun: true,
      },
    });
    assert.equal(badCreate.statusCode, 400, `${nonV4Mode} 创建 adaptive 应返回 400`);
    assert.match(badCreate.payload, /portfolio_quant|V4/);

    const okCreate = await app.inject({
      method: 'POST',
      url: '/api/traders',
      headers: auth(),
      payload: {
        name: `正常_${nonV4Mode}`,
        mode: nonV4Mode,
        managedRiskProfile: 'balanced',
        exchangeAccountId: null,
        strategyId: null,
        cycleIntervalMinutes: 15,
        paperStartingBalance: 100,
        dryRun: true,
      },
    });
    assert.equal(okCreate.statusCode, 200);
    const createdId = (okCreate.json() as { id: number }).id;

    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/traders/${createdId}`,
      headers: auth(),
      payload: { managedRiskProfile: 'adaptive' },
    });
    assert.equal(badPatch.statusCode, 400, `${nonV4Mode} PATCH adaptive 应返回 400`);
    assert.match(badPatch.payload, /portfolio_quant|V4/);
  }

  // 3) V4 机器人热切档位（adaptive -> balanced -> adaptive）正常 200
  const switchBalanced = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${v4Bot.id}`,
    headers: auth(),
    payload: { managedRiskProfile: 'balanced' },
  });
  assert.equal(switchBalanced.statusCode, 200);
  assert.equal((switchBalanced.json() as { managedRiskProfile: string }).managedRiskProfile, 'balanced');

  const switchBack = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${v4Bot.id}`,
    headers: auth(),
    payload: { managedRiskProfile: 'adaptive' },
  });
  assert.equal(switchBack.statusCode, 200);
  assert.equal((switchBack.json() as { managedRiskProfile: string }).managedRiskProfile, 'adaptive');

  // 4) 写入 V2 持久化状态 + 模拟盘未平仓 + 预热资金费历史，核查 /v4-state、/positions、/stats 实时资金费与机构遥测
  const nowMs = Date.now();
  const openedIso = new Date(nowMs - 24 * 3_600_000).toISOString();
  const posId = positions.insert({
    traderId: v4Bot.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    leverage: 3,
    marginUsed: 333.33,
    liquidationPrice: 67,
    stopLoss: 82,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'V4.5 test',
  });
  getDb().run('UPDATE positions SET opened_at = ? WHERE id = ?', openedIso, posId);
  trades.insert({
    traderId: v4Bot.id,
    symbol: 'ETHUSDT',
    side: 'short',
    quantity: 0.1,
    entryPrice: 2500,
    exitPrice: 2450,
    leverage: 3,
    grossPnl: 5,
    entryFee: 0.05,
    exitFee: 0.05,
    fundingFee: 1.25,
    closeReason: 'model_decision',
    openedAt: new Date(nowMs - 48 * 3_600_000).toISOString(),
    closedAt: new Date(nowMs - 12 * 3_600_000).toISOString(),
  });

  // 预热 SOLUSDT 负资金费历史（多头 1000U × (-0.001) × 2 次结算 → 收息 +$2.00）
  await warmOpenFundingHistory({
    exchangeKey: 'binance',
    market: {
      fundingRateHistory: async () => [
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: -0.001 },
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.001 },
      ],
    } as unknown as MarketPort,
    symbols: ['SOLUSDT'],
    oldestOpenedAtMs: nowMs - 24 * 3_600_000,
    nowMs,
  });

  writeV4PortfolioState(v4Bot.id, {
    version: 2,
    lastTrendRebalanceMs: nowMs - 2 * 3_600_000,
    lastCarryRebalanceMs: nowMs - 10 * 3_600_000,
    lastCsmomRebalanceMs: nowMs - 2 * 3_600_000,
    lastAppliedProfile: 'adaptive',
    heldCarryLongs: ['SOLUSDT'],
    heldCarryShorts: ['ADAUSDT'],
    heldCsmomLongs: ['SOLUSDT'],
    heldCsmomShorts: ['XRPUSDT'],
    cachedTrendWeights: { SOLUSDT: 0.2 },
    cachedCarryWeights: { SOLUSDT: 0.25, ADAUSDT: -0.25 },
    cachedCsmomWeights: { SOLUSDT: 0.15, XRPUSDT: -0.15 },
    regimeSnapshot: {
      regime: 'trending',
      regimeLabel: '强趋势驱动',
      postureSummary: '主流趋势方向一致，三引擎顺势放大复利敞口',
      meanAbsTrendSignal: 0.68,
      realizedVolPct: 36.2,
      targetVolPct: 40,
      volScale: 1.1,
      netBetaToBtc: 0.22,
      computedAtMs: nowMs,
    },
    drawdownState: {
      highWaterEquityUsd: 1050,
      currentDrawdownPct: 4.5,
      brakeState: 'normal',
      brakeScale: 1,
      brakeLabel: '正常 100%',
      updatedAtMs: nowMs,
    },
    executionStats: {
      ...emptyV4ExecutionStats(),
      totalOrders: 6,
      makerFills: 4,
      takerFallbacks: 2,
      makerNotionalUsd: 800,
      takerNotionalUsd: 200,
      estimatedFeeSavedUsd: 0.24,
      lastRebalanceMakerPct: 80,
      updatedAtMs: nowMs,
    },
    skippedByMinNotional: [],
    lastUpdatedAt: new Date(nowMs).toISOString(),
  });

  const v4StateRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${v4Bot.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(v4StateRes.statusCode, 200, v4StateRes.payload);
  const overview = v4StateRes.json() as {
    engineVersion: number;
    profileId: string;
    regime: { regime: string; volScale: number; realizedVolPct: number; targetVolPct: number };
    sleeves: Array<{ id: string; enabled: boolean }>;
    funding: {
      openAccruedFundingUsd: number;
      realizedFundingUsd: number;
      totalNetFundingUsd: number;
      source: string;
    };
    execution: {
      makerFirstEnabled: boolean;
      totalOrders: number;
      makerFills: number;
      makerFillRatePct: number;
      estimatedFeeSavedUsd: number;
    };
    allocations: Array<{
      symbol: string;
      source: string;
      csmomContribution?: number;
      activeSleeves?: string[];
      accruedFundingUsd?: number;
    }>;
  };
  assert.equal(overview.engineVersion, 2);
  assert.equal(overview.profileId, 'adaptive');
  assert.equal(overview.regime.regime, 'trending');
  assert.equal(overview.regime.realizedVolPct, 36.2);
  assert.equal(overview.regime.targetVolPct, 40);
  assert.deepEqual(
    overview.sleeves.map((s) => s.id),
    ['carry', 'trend', 'csmom'],
  );
  assert.ok(Math.abs(overview.funding.openAccruedFundingUsd - 2.0) < 1e-6);
  assert.ok(Math.abs(overview.funding.realizedFundingUsd - 1.25) < 1e-6);
  assert.ok(Math.abs(overview.funding.totalNetFundingUsd - 3.25) < 1e-6);
  assert.equal(overview.funding.source, 'exact_history');
  assert.equal(overview.execution.makerFirstEnabled, true);
  assert.equal(overview.execution.makerFillRatePct, 80);
  assert.equal(overview.execution.estimatedFeeSavedUsd, 0.24);

  const solAlloc = overview.allocations.find((a) => a.symbol === 'SOLUSDT');
  assert.ok(solAlloc, 'SOLUSDT 应出现在目标权重矩阵');
  assert.equal(solAlloc!.source, 'multi');
  assert.deepEqual(solAlloc!.activeSleeves, ['carry', 'trend', 'csmom']);
  assert.ok((solAlloc!.csmomContribution ?? 0) > 0);
  assert.ok(Math.abs((solAlloc!.accruedFundingUsd ?? 0) - 2.0) < 1e-6);

  const xrpAlloc = overview.allocations.find((a) => a.symbol === 'XRPUSDT');
  assert.equal(xrpAlloc?.source, 'csmom');

  // /positions（未运行模拟盘读本地镜像）应返回 accruedFundingUsd = +2.0
  const posRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${v4Bot.id}/positions`,
    headers: auth(),
  });
  assert.equal(posRes.statusCode, 200);
  const posList = posRes.json() as Array<{ symbol: string; accruedFundingUsd?: number }>;
  assert.equal(posList.length, 1);
  assert.ok(Math.abs((posList[0]!.accruedFundingUsd ?? 0) - 2.0) < 1e-6);

  // /stats 归属权益应纳入模拟盘未结资金费 +2.0：1000 + (5 - 0.1 + 1.25) + 2.0 = 1008.15
  const statsRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${v4Bot.id}/stats`,
    headers: auth(),
  });
  assert.equal(statsRes.statusCode, 200);
  const statsBody = statsRes.json() as { equity: number; realizedPnl: number };
  assert.ok(Math.abs(statsBody.realizedPnl - 6.15) < 1e-6);
  assert.ok(Math.abs(statsBody.equity - 1008.15) < 1e-6);

  // /account（运行中模拟盘）钱包余额应同样纳入未结资金费 +2.0（1000 + 6.15 + 2.0 = 1008.15）
  runningSet.add(v4Bot.id);
  const accRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${v4Bot.id}/account`,
    headers: auth(),
  });
  assert.equal(accRes.statusCode, 200, accRes.payload);
  const accBody = accRes.json() as {
    live: boolean;
    account: { walletBalance: number; equity: number } | null;
    positions: Array<{ symbol: string; accruedFundingUsd?: number }>;
  };
  assert.equal(accBody.live, true);
  assert.ok(accBody.account !== null);
  assert.ok(Math.abs(accBody.account!.walletBalance - 1008.15) < 1e-6);
  assert.ok(Math.abs((accBody.positions[0]?.accruedFundingUsd ?? 0) - 2.0) < 1e-6);
  runningSet.delete(v4Bot.id);
});

test('V4.5 冷升级 v1 回落（skippedByMinNotional + 省略伪造 regime）与实盘 funding.settlementMode 隔离', async () => {
  clearV4OpenFundingCacheForTest();
  const modelId = seedModel('deepseek-chat', '默认模型');
  const nowMs = Date.now();

  // 1) 模拟存量运行中的小资金（100 U）v1 V4 机器人：已有 lastUpdatedAt，但无 regimeSnapshot / drawdownState / skippedByMinNotional
  const v1SmallBot = traders.create({
    name: 'v1-small-v4',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 100,
    paperStartingBalance: 100,
    dryRun: true,
    mode: 'portfolio_quant',
  });
  settings.set(
    `v4_portfolio_state:${v1SmallBot.id}`,
    JSON.stringify({
      version: 1,
      lastTrendRebalanceMs: nowMs - 3_600_000,
      lastCarryRebalanceMs: nowMs - 12 * 3_600_000,
      lastAppliedProfile: 'balanced',
      heldCarryLongs: ['DOGEUSDT'],
      heldCarryShorts: ['LINKUSDT'],
      cachedTrendWeights: { ETHUSDT: 0.2 },
      cachedCarryWeights: { DOGEUSDT: 0.15, LINKUSDT: -0.15 },
      lastUpdatedAt: new Date(nowMs - 3_600_000).toISOString(),
    }),
  );

  const v1Res = await app.inject({
    method: 'GET',
    url: `/api/traders/${v1SmallBot.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(v1Res.statusCode, 200, v1Res.payload);
  const v1Body = v1Res.json() as {
    regime?: unknown;
    skippedByMinNotional: string[];
    funding: { settlementMode?: string; openAccruedFundingUsd: number };
    execution: { totalOrders: number };
  };
  assert.equal(v1Body.regime, undefined, '冷升级 v1 未采样前不得伪造 regimeOverview');
  assert.deepEqual(
    v1Body.skippedByMinNotional,
    ['BTCUSDT'],
    '冷升级 v1 小资金机器人应保留 skippedByMinNotional 回落提示直至首轮 v2 写入',
  );
  assert.equal(v1Body.funding.settlementMode, 'paper_accrual');
  assert.equal(v1Body.execution.totalOrders, 0);

  // 2) 一旦落库 v2（含 regimeSnapshot 与显式空 skippedByMinNotional），不得误触发回落伪造 BTCUSDT
  writeV4PortfolioState(v1SmallBot.id, {
    version: 2,
    lastTrendRebalanceMs: nowMs,
    lastCarryRebalanceMs: nowMs,
    lastCsmomRebalanceMs: nowMs,
    lastAppliedProfile: 'balanced',
    heldCarryLongs: [],
    heldCarryShorts: [],
    heldCsmomLongs: [],
    heldCsmomShorts: [],
    cachedTrendWeights: {},
    cachedCarryWeights: {},
    cachedCsmomWeights: {},
    regimeSnapshot: {
      regime: 'balanced_growth',
      regimeLabel: '均衡复合增长',
      postureSummary: '已采样',
      meanAbsTrendSignal: 0.2,
      realizedVolPct: 28,
      targetVolPct: 32,
      volScale: 1,
      netBetaToBtc: 0.1,
      computedAtMs: nowMs,
    },
    drawdownState: {
      highWaterEquityUsd: 100,
      currentDrawdownPct: 0,
      brakeState: 'normal',
      brakeScale: 1,
      brakeLabel: '正常 100%',
      updatedAtMs: nowMs,
    },
    executionStats: emptyV4ExecutionStats(),
    skippedByMinNotional: [],
    lastUpdatedAt: new Date(nowMs).toISOString(),
  });
  const v2EmptySkipRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${v1SmallBot.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(v2EmptySkipRes.statusCode, 200);
  const v2Body = v2EmptySkipRes.json() as { regime?: { regime: string }; skippedByMinNotional: string[] };
  assert.equal(v2Body.regime?.regime, 'balanced_growth');
  assert.deepEqual(v2Body.skippedByMinNotional, [], 'v2 已落库空跳过列表后不应误回落');

  // 3) 实盘 V4 机器人：funding.settlementMode === 'live_wallet' 且严格 0 双计
  const liveAcc = exchanges.create({
    exchange: 'binance',
    label: 'live-binance',
    apiKey: 'live-key-placeholder-123456',
    apiSecretEnc: 'v1:00:00:00',
    testnet: false,
    canTrade: true,
  });
  const liveV4Bot = traders.create({
    name: 'live-v4',
    exchangeAccountId: liveAcc.id,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    dryRun: false,
    mode: 'portfolio_quant',
  });
  const livePosId = positions.insert({
    traderId: liveV4Bot.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    leverage: 3,
    marginUsed: 333.33,
    liquidationPrice: 67,
    stopLoss: 82,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'live V4 test',
  });
  getDb().run(
    'UPDATE positions SET opened_at = ? WHERE id = ?',
    new Date(nowMs - 24 * 3_600_000).toISOString(),
    livePosId,
  );
  await warmOpenFundingHistory({
    exchangeKey: 'binance',
    market: {
      fundingRateHistory: async () => [
        { fundingTime: nowMs - 16 * 3_600_000, fundingRate: -0.001 },
        { fundingTime: nowMs - 8 * 3_600_000, fundingRate: -0.001 },
      ],
    } as unknown as MarketPort,
    symbols: ['SOLUSDT'],
    oldestOpenedAtMs: nowMs - 24 * 3_600_000,
    nowMs,
  });

  const liveV4Res = await app.inject({
    method: 'GET',
    url: `/api/traders/${liveV4Bot.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(liveV4Res.statusCode, 200, liveV4Res.payload);
  const liveOverview = liveV4Res.json() as {
    funding: { settlementMode?: string; openAccruedFundingUsd: number };
    metrics: { equityUsd: number };
  };
  assert.equal(liveOverview.funding.settlementMode, 'live_wallet');
  assert.equal(liveOverview.funding.openAccruedFundingUsd, 0, '实盘未结资金费必须严格为 0 防双计');
  assert.equal(liveOverview.metrics.equityUsd, 1000, '实盘净值绝不得重复累加纸面资金费');
});

test('V5 /v4-state Dual-Pod 分舱目标权重对齐、冷启动 0.25 阈值、严密 hasV5State 与 V5 提示文案', async () => {
  clearV4OpenFundingCacheForTest();
  const modelId = seedModel('deepseek-chat', '默认模型');
  const nowMs = Date.now();

  // 1) 全新空态 $300 V5 机器人（未跑首轮）：engineVersion=3，skippedByMinNotional 按 0.25 阈值跳过 BTCUSDT，且 AI 协同空态文案无 72h
  const fresh300 = traders.create({
    name: 'v5-fresh-300',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 300,
    paperStartingBalance: 300,
    dryRun: true,
    mode: 'portfolio_quant',
  });
  const patchAiOn = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${fresh300.id}`,
    headers: auth(),
    payload: {
      managedRiskProfile: 'adaptive',
      portfolioAiAssist: { enabled: true, eventDefenseEnabled: true },
    },
  });
  assert.equal(patchAiOn.statusCode, 200, patchAiOn.payload);
  const fresh300Res = await app.inject({
    method: 'GET',
    url: `/api/traders/${fresh300.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(fresh300Res.statusCode, 200, fresh300Res.payload);
  const fresh300Body = fresh300Res.json() as {
    engineVersion: number;
    skippedByMinNotional: string[];
    capitalTier: { minNotionalCapUsd: number };
    sleeves: Array<{ id: string }>;
    aiOverlay?: { summary: string };
  };
  assert.equal(fresh300Body.engineVersion, 3, '全新空态 V5 机器人应返回 engineVersion: 3');
  assert.deepEqual(
    fresh300Body.sleeves.map((s) => s.id),
    ['carry', 'trend', 'csmom', 'flow_attn'],
  );
  assert.deepEqual(
    fresh300Body.skippedByMinNotional,
    ['BTCUSDT'],
    '$300 账户 300*0.25=75 < 100，首轮前应与线上调仓器一致标记跳过 BTCUSDT',
  );
  assert.equal(fresh300Body.capitalTier.minNotionalCapUsd, 75);
  assert.ok(fresh300Body.aiOverlay?.summary.includes('24h 四引擎持续分批调仓'));
  assert.equal(fresh300Body.aiOverlay?.summary.includes('72h'), false);

  // PATCH 关闭 AI 协同：日志文案应反映四引擎且无残留 V4.5/三引擎
  const patchAiOff = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${fresh300.id}`,
    headers: auth(),
    payload: { portfolioAiAssist: { enabled: false, eventDefenseEnabled: false } },
  });
  assert.equal(patchAiOff.statusCode, 200);

  // 全新空态 $400 V5 机器人：400*0.25=100 不低于 100，不应误报跳过 BTCUSDT
  const fresh400 = traders.create({
    name: 'v5-fresh-400',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 400,
    paperStartingBalance: 400,
    dryRun: true,
    mode: 'portfolio_quant',
  });
  const fresh400Res = await app.inject({
    method: 'GET',
    url: `/api/traders/${fresh400.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(fresh400Res.statusCode, 200);
  const fresh400Body = fresh400Res.json() as {
    engineVersion: number;
    skippedByMinNotional: string[];
    capitalTier: { minNotionalCapUsd: number };
  };
  assert.equal(fresh400Body.engineVersion, 3);
  assert.deepEqual(fresh400Body.skippedByMinNotional, []);
  assert.equal(fresh400Body.capitalTier.minNotionalCapUsd, 100);

  // 2) 严密 hasV5State：缺失 lastUpdatedAt 但含存量 v1/v2 权重/时间戳的行必须归类 engineVersion: 2
  const legacyMissingTs = traders.create({
    name: 'legacy-no-ts',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    dryRun: true,
    mode: 'portfolio_quant',
  });
  settings.set(
    `v4_portfolio_state:${legacyMissingTs.id}`,
    JSON.stringify({
      version: 2,
      lastTrendRebalanceMs: nowMs - 3_600_000,
      cachedTrendWeights: { BTCUSDT: 0.2 },
      cachedCarryWeights: { ETHUSDT: 0.25, DOGEUSDT: -0.25 },
      // 刻意省略 lastUpdatedAt，验证不会被误判为 V5 全新空态
    }),
  );
  const legacyRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${legacyMissingTs.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(legacyRes.statusCode, 200);
  const legacyBody = legacyRes.json() as {
    engineVersion: number;
    sleeves: Array<{ id: string }>;
  };
  assert.equal(legacyBody.engineVersion, 2, '缺失 lastUpdatedAt 但含存量 v1/v2 缓存的行必须保持 engineVersion: 2');
  assert.deepEqual(
    legacyBody.sleeves.map((s) => s.id),
    ['carry', 'trend', 'csmom'],
  );

  // 3) Dual-Pod 目标权重对齐：高 neutVolScale(2.0) + 低 dirVolScale(0.5) + crisisBetaClampScale(0.4) + 方向优先回撤制动
  const dualPodBot = traders.create({
    name: 'v5-dualpod-align',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 240,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    dryRun: true,
    mode: 'portfolio_quant',
  });
  await app.inject({
    method: 'PATCH',
    url: `/api/traders/${dualPodBot.id}`,
    headers: auth(),
    payload: { managedRiskProfile: 'adaptive' },
  });
  // adaptive: ctaScale=0.60, carryScale=0.80, csmomScale=0.30, flowAttnScale=0.30, ddStart=18, ddEnd=36, portFloor=0.55, dirFloor=0.22, neutFloor=0.78
  // 在 currentDrawdownPct=27（半程）下：portDd=0.775, dirDd=0.61, neutDd=0.89
  // dirVolScale=0.50, neutVolScale=2.0, volScale=2.0 (portCapScale=1.0), crisisBetaClampScale=0.40
  // -> dirEffective = 0.50 * 0.61 * 1.0 * 0.40 = 0.122 -> BTC trendC = 0.40 * 0.60 * 0.122 = 0.02928 -> targetNotionalUsd ≈ $29.28
  // -> neutEffective = 2.0 * 0.89 * 1.0 = 1.78 -> AVAX flowAttnC = 0.20 * 0.30 * 1.78 = 0.1068 -> targetNotionalUsd ≈ $106.80
  writeV4PortfolioState(dualPodBot.id, {
    version: 3,
    lastTrendRebalanceMs: nowMs - 3_600_000,
    lastCarryRebalanceMs: nowMs - 3_600_000,
    lastCsmomRebalanceMs: nowMs - 3_600_000,
    lastFlowAttnRebalanceMs: nowMs - 3_600_000,
    lastAppliedProfile: 'adaptive',
    heldCarryLongs: ['ETHUSDT'],
    heldCarryShorts: ['DOGEUSDT'],
    heldCsmomLongs: [],
    heldCsmomShorts: [],
    heldTbfaLongs: ['AVAXUSDT'],
    heldTbfaShorts: [],
    cachedTrendWeights: { BTCUSDT: 0.40 },
    cachedCarryWeights: { ETHUSDT: 0.10, DOGEUSDT: -0.10 },
    cachedCsmomWeights: { SOLUSDT: 0.10 },
    cachedFlowAttnWeights: { AVAXUSDT: 0.20 },
    prevCarryTrancheWeights: { ETHUSDT: 0.10, DOGEUSDT: -0.10 },
    prevEngineEWeights: { AVAXUSDT: 0.20 },
    crisisClampActive: true,
    urgentMarketNotionalUsd: 0,
    regimeSnapshot: {
      regime: 'defensive',
      regimeLabel: '危机防御',
      postureSummary: '危机钳制生效',
      meanAbsTrendSignal: 0.45,
      realizedVolPct: 39,
      targetVolPct: 40,
      volScale: 2.0,
      netBetaToBtc: 0.11,
      dirVolScale: 0.50,
      neutVolScale: 2.0,
      crisisBetaClampActive: true,
      crisisBetaClampScale: 0.40,
      corr72h: 0.82,
      computedAtMs: nowMs,
    },
    drawdownState: {
      highWaterEquityUsd: 1370,
      currentDrawdownPct: 27,
      brakeState: 'caution',
      brakeScale: 0.775,
      brakeLabel: '平滑减速 78%',
      updatedAtMs: nowMs,
    },
    executionStats: emptyV4ExecutionStats(),
    skippedByMinNotional: [],
    lastUpdatedAt: new Date(nowMs).toISOString(),
  });
  // 开立一笔与 Dual-Pod 精确目标（$29.28）一致的 BTCUSDT 持仓，验证 inDeadband === true（旧 flat 算法会算成 $300 而误判为偏离死区）
  positions.insert({
    traderId: dualPodBot.id,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.0003,
    entryPrice: 100_000,
    leverage: 3,
    marginUsed: 10,
    liquidationPrice: 67_000,
    stopLoss: 82_000,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'V5 Dual-Pod alignment test',
  });

  const dualPodRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${dualPodBot.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(dualPodRes.statusCode, 200, dualPodRes.payload);
  const dualPodBody = dualPodRes.json() as {
    engineVersion: number;
    sleeves: Array<{ id: string; effectiveScale: number }>;
    allocations: Array<{
      symbol: string;
      trendContribution: number;
      carryContribution: number;
      csmomContribution: number;
      flowAttnContribution?: number;
      targetNotionalUsd: number;
      inDeadband: boolean;
    }>;
  };
  assert.equal(dualPodBody.engineVersion, 3);
  const btcAlloc = dualPodBody.allocations.find((a) => a.symbol === 'BTCUSDT');
  assert.ok(btcAlloc, 'BTCUSDT 应在 allocations 中');
  assert.ok(
    Math.abs(btcAlloc!.trendContribution - 0.0293) < 0.001,
    `BTC trendContribution 应按 dirVolScale*dirDd*crisisScale 计算约为 0.0293，实际 ${btcAlloc!.trendContribution}`,
  );
  assert.ok(
    Math.abs(btcAlloc!.targetNotionalUsd - 29.28) < 1.0,
    `BTC targetNotionalUsd 应约为 $29.28，实际 ${btcAlloc!.targetNotionalUsd}`,
  );
  assert.equal(btcAlloc!.inDeadband, true, '$30 持仓相对 $29.28 目标应在 25% 死区内');

  const avaxAlloc = dualPodBody.allocations.find((a) => a.symbol === 'AVAXUSDT');
  assert.ok(avaxAlloc, 'AVAXUSDT 应在 allocations 中');
  assert.ok(
    Math.abs((avaxAlloc!.flowAttnContribution ?? 0) - 0.1068) < 0.001,
    `AVAX flowAttnContribution 应按 neutVolScale*neutDd 计算（不受危机钳制）约为 0.1068，实际 ${avaxAlloc!.flowAttnContribution}`,
  );

  const trendSleeve = dualPodBody.sleeves.find((s) => s.id === 'trend');
  const flowSleeve = dualPodBody.sleeves.find((s) => s.id === 'flow_attn');
  assert.ok(Math.abs((trendSleeve?.effectiveScale ?? 0) - 0.073) < 0.002);
  assert.ok(Math.abs((flowSleeve?.effectiveScale ?? 0) - 0.534) < 0.002);
});
