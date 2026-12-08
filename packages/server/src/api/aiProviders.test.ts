import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { defaultStrategyConfig } from '@aq/shared';
import { Vault, hashPassword } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import { env } from '../env.js';
import { LlmClient } from '../llm/client.js';
import {
  aiModels,
  aiProviders,
  backfillAiProviders,
  resolveExplicitDefaultAiModel,
  settings,
  strategies,
  traders,
  users,
} from '../store/repositories.js';
import { setAiManagedUsingPresetModel } from '../trader/aiNativeCycle.js';
import { buildServer } from './server.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ai-providers-'));
const vault = new Vault(Buffer.alloc(32, 7));
const JWT_SECRET = 'test-jwt-secret-for-ai-providers-32bytes!!';

let app: FastifyInstance;
let token = '';
let runningSet = new Set<number>();
let savedAllowPrivate = '';

function authHeader(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

before(async () => {
  const mutableEnv = env as { allowPrivateLlmHosts: string };
  savedAllowPrivate = mutableEnv.allowPrivateLlmHosts;
  mutableEnv.allowPrivateLlmHosts = savedAllowPrivate
    ? `${savedAllowPrivate},127.0.0.1`
    : '127.0.0.1';

  initDb(path.join(workDir, 'test.sqlite'));
  app = await buildServer({
    vault,
    jwtSecret: JWT_SECRET,
    manager: {
      runningIds: () => [...runningSet],
      runningSince: () => new Map(),
      statusOf: (id: number) => (runningSet.has(id) ? 'running' : 'stopped'),
      isRunning: (id: number) => runningSet.has(id),
      nextCycleAtOf: () => null,
    } as never,
    publicConnection: {
      environment: 'demo',
      endpoints: { label: 'Binance Demo' },
      clockOffsetMs: 0,
      rest: { usedWeight1m: 0, weightLimitPerMinute: 2400 },
    } as never,
    balance: {
      invalidate: () => undefined,
      invalidateAll: () => undefined,
      getAll: async () => new Map(),
      get: async () => ({ ok: false as const, error: 'stub' }),
      walletBalanceOf: async () => null,
    } as never,
  });
});

beforeEach(async () => {
  runningSet = new Set();
  getDb().exec(
    'DELETE FROM traders; DELETE FROM strategies; DELETE FROM ai_models; DELETE FROM ai_providers; DELETE FROM settings; DELETE FROM users;',
  );
  users.create('owner', hashPassword('test-pass-123'), 'owner');
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'owner', password: 'test-pass-123' },
  });
  token = (loginRes.json() as { token: string }).token;
});

after(async () => {
  const mutableEnv = env as { allowPrivateLlmHosts: string };
  mutableEnv.allowPrivateLlmHosts = savedAllowPrivate;
  await app.close();
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

describe('ai_providers (M29 1──N 厂商模型中心)', () => {
  it('按明文密钥指纹幂等归并随机 IV 密文，并拆分不同密钥与修复悬空 default_ai_model_id', () => {
    // 相同明文密钥加密 3 次 → AES-GCM 随机 IV 产生 3 份不同密文，应合并为 1 个 "Magpie 网关"
    const m1 = aiModels.create({
      provider: 'custom',
      label: 'magpie',
      model: 'workbuddy/deepseek-v4.1-flash',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKeyEnc: vault.encrypt('sk-shared-key'),
      temperature: 0.2,
      maxTokens: 65536,
      timeoutSeconds: 600,
      maxRetries: 2,
    });
    const m2 = aiModels.create({
      provider: 'custom',
      label: 'MiniMax M4',
      model: 'workbuddy/minimax-m4',
      baseUrl: 'http://127.0.0.1:3425/v1/',
      apiKeyEnc: vault.encrypt('sk-shared-key'),
      temperature: 0.2,
      maxTokens: 65536,
      timeoutSeconds: 600,
      maxRetries: 2,
    });
    // 同一 URL 但不同密钥 → 必须拆成独立厂商实例，不能互相覆盖
    const m3 = aiModels.create({
      provider: 'custom',
      label: '备用网关',
      model: 'workbuddy-ai/hy4flash-free',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKeyEnc: vault.encrypt('sk-other-key'),
      temperature: 0.2,
      maxTokens: 65536,
      timeoutSeconds: 600,
      maxRetries: 2,
    });
    // 模拟线上悬空 default_ai_model_id（指向已删除旧记录 #4）
    settings.set('default_ai_model_id', '9999');

    const first = backfillAiProviders(vault, { repairDefaultModel: true });
    assert.equal(first.createdProviders, 2);
    assert.equal(first.attachedModels, 3);
    assert.equal(first.repairedDefaultModelId, m1.id);
    assert.equal(resolveExplicitDefaultAiModel()?.id, m1.id);

    const list = aiProviders.list();
    assert.equal(list.length, 2);
    assert.equal(list[0]!.name, 'Magpie 网关');
    assert.equal(list[1]!.name, 'Magpie 网关 2');
    assert.equal(aiModels.get(m1.id)?.providerId, list[0]!.id);
    assert.equal(aiModels.get(m2.id)?.providerId, list[0]!.id);
    assert.equal(aiModels.get(m3.id)?.providerId, list[1]!.id);
    assert.equal(aiModels.get(m1.id)?.providerName, 'Magpie 网关');

    // 二次运行完全幂等
    const second = backfillAiProviders(vault, { repairDefaultModel: true });
    assert.equal(second.createdProviders, 0);
    assert.equal(second.attachedModels, 0);
    assert.equal(second.repairedDefaultModelId, null);
  });

  it('支持添加同模板多实例 + 多选模型，并自动星标首个模型为全局默认', async () => {
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/ai-providers',
      headers: authHeader(),
      payload: {
        name: 'OpenAI 主号',
        presetId: 'openai',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-primary-123456',
        models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4o'],
      },
    });
    assert.equal(res1.statusCode, 200);
    const body1 = res1.json() as {
      id: number;
      name: string;
      hasKey: boolean;
      apiKeyMasked: string;
      autoSetDefaultModelId: number;
      models: Array<{ id: number; model: string; isDefault: boolean; providerName: string }>;
    };
    assert.equal(body1.name, 'OpenAI 主号');
    assert.equal(body1.hasKey, true);
    assert.ok(!body1.apiKeyMasked.includes('sk-primary-123456'), '绝不回传明文密钥');
    assert.equal(body1.models.length, 2, '重复模型 ID 自动去重');
    assert.equal(body1.autoSetDefaultModelId, body1.models[0]!.id);
    assert.equal(body1.models[0]!.isDefault, true);
    assert.equal(body1.models[0]!.providerName, 'OpenAI 主号');

    // 添加同模板第二个自定义协议实例（Anthropic 原生中转）
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/ai-providers',
      headers: authHeader(),
      payload: {
        name: 'Anthropic 中转',
        presetId: 'custom',
        protocol: 'anthropic',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-ant-9999',
        models: [{ id: 'claude-sonnet-4', inputTokenLimit: 200_000 }],
      },
    });
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json() as { protocol: string; autoSetDefaultModelId: number | null; models: Array<{ inputTokenLimit: number }> };
    assert.equal(body2.protocol, 'anthropic');
    assert.equal(body2.autoSetDefaultModelId, null, '已有默认模型时不覆盖');
    assert.equal(body2.models[0]!.inputTokenLimit, 200_000);
  });

  it('占用锁：取消勾选或删除被机器人占用的模型返回 409 并列出精确机器人名；纯量化占位自动改绑', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/ai-providers',
      headers: authHeader(),
      payload: {
        name: '统一网关',
        presetId: 'custom',
        protocol: 'openai',
        baseUrl: 'https://gw.example.com/v1',
        apiKey: 'sk-gw-1111',
        models: ['deepseek-v4', 'minimax-m4', 'hy4-free'],
      },
    });
    assert.equal(createRes.statusCode, 200);
    const created = createRes.json() as { id: number; models: Array<{ id: number; model: string }> };
    const dsId = created.models.find((m) => m.model === 'deepseek-v4')!.id;
    const mmId = created.models.find((m) => m.model === 'minimax-m4')!.id;
    const hyId = created.models.find((m) => m.model === 'hy4-free')!.id;

    // 1) 运行中实盘托管机器人跟随全局默认 (dsId)
    const liveBot = traders.create({
      name: '印钞机',
      exchangeAccountId: null,
      aiModelId: dsId,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 50,
      mode: 'ai_managed',
      dryRun: false,
    });
    setAiManagedUsingPresetModel(liveBot.id, true);
    runningSet.add(liveBot.id);

    // 2) 纯量化机器人挂了 hyId 作为 NOT NULL 外键占位（不应阻止取消 hy4-free！）
    const quantBot = traders.create({
      name: '纯量化对照',
      exchangeAccountId: null,
      aiModelId: hyId,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 50,
      mode: 'quant',
      dryRun: true,
    });

    // 尝试取消 deepseek-v4 → 必须 409 且包含「印钞机」
    const blockedPatch = await app.inject({
      method: 'PATCH',
      url: `/api/ai-providers/${created.id}`,
      headers: authHeader(),
      payload: { models: ['minimax-m4'] },
    });
    assert.equal(blockedPatch.statusCode, 409);
    assert.ok((blockedPatch.json() as { error: string }).error.includes('印钞机'));

    // 尝试删除整个厂商 → 必须 409 且包含「印钞机」
    const blockedDel = await app.inject({
      method: 'DELETE',
      url: `/api/ai-providers/${created.id}`,
      headers: authHeader(),
    });
    assert.equal(blockedDel.statusCode, 409);
    assert.ok((blockedDel.json() as { error: string }).error.includes('印钞机'));

    // 取消未被 LLM 使用的 hy4-free（仅有 quantBot 占位）并更新 URL + Key → 成功且自动改绑 quantBot + 广播新 Key
    const okPatch = await app.inject({
      method: 'PATCH',
      url: `/api/ai-providers/${created.id}`,
      headers: authHeader(),
      payload: {
        baseUrl: 'https://gw2.example.com/v1',
        apiKey: 'sk-gw-rotated-2222',
        models: ['deepseek-v4', 'minimax-m4', 'qwen-max'],
      },
    });
    assert.equal(okPatch.statusCode, 200);
    const patched = okPatch.json() as {
      runningAffectedTraders: string[];
      models: Array<{ id: number; model: string; baseUrl: string }>;
    };
    assert.deepEqual(patched.runningAffectedTraders, ['印钞机']);
    assert.equal(patched.models.length, 3);
    assert.ok(patched.models.every((m) => m.baseUrl === 'https://gw2.example.com/v1'));
    assert.equal(vault.decrypt(aiModels.getWithSecret(mmId)!.api_key_enc), 'sk-gw-rotated-2222');
    assert.notEqual(traders.get(quantBot.id)?.aiModelId, hyId, '纯量化占位应自动改绑至存活模型');

    // 固定策略机器人占用后同样被锁
    const strat = strategies.create({
      name: 's1',
      description: '',
      config: defaultStrategyConfig(),
      presetId: null,
    });
    traders.create({
      name: '固定策略测试机',
      exchangeAccountId: null,
      aiModelId: mmId,
      strategyId: strat.id,
      cycleIntervalMinutes: 15,
      initialEquity: 100,
      mode: 'strategy',
      dryRun: true,
    });
    const listRes = await app.inject({ method: 'GET', url: '/api/ai-providers', headers: authHeader() });
    const rows = listRes.json() as Array<{ models: Array<{ model: string; usedByTraders: Array<{ name: string }> }> }>;
    const mmView = rows[0]!.models.find((m) => m.model === 'minimax-m4')!;
    assert.deepEqual(mmView.usedByTraders.map((t) => t.name), ['固定策略测试机']);
  });

  it('custom 厂商显式指定 anthropic / gemini 协议时，LlmClient 走对应原生协议适配器', () => {
    const ant = new LlmClient({
      provider: 'custom',
      protocol: 'anthropic',
      apiKey: 'sk-ant-test',
      baseUrl: 'https://relay.example.com/v1',
      model: 'claude-sonnet-4',
    });
    const gem = new LlmClient({
      provider: 'custom',
      protocol: 'gemini',
      apiKey: 'AIza-test',
      baseUrl: 'https://relay.example.com/v1beta',
      model: 'gemini-2.5-flash',
    });
    const reqOf = (c: LlmClient) =>
      (c as unknown as { buildRequest: (m: Array<{ role: string; content: string }>, p: boolean) => { url: string; headers: Record<string, string> } })
        .buildRequest([{ role: 'user', content: 'hi' }], true);

    const antReq = reqOf(ant);
    assert.ok(antReq.url.endsWith('/messages'), `期望 /messages，实际 ${antReq.url}`);
    assert.equal(antReq.headers['x-api-key'], 'sk-ant-test');

    const gemReq = reqOf(gem);
    assert.ok(gemReq.url.includes(':generateContent'), `期望 :generateContent，实际 ${gemReq.url}`);
  });

  it('未认证访问所有 /api/ai-providers* 读写端点一律返回 401', async () => {
    const cases: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: unknown }> = [
      { method: 'GET', url: '/api/ai-providers' },
      { method: 'POST', url: '/api/ai-providers', payload: { name: 'x', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o'] } },
      { method: 'PATCH', url: '/api/ai-providers/1', payload: { name: 'y' } },
      { method: 'DELETE', url: '/api/ai-providers/1' },
      { method: 'POST', url: '/api/ai-providers/1/test', payload: {} },
    ];
    for (const c of cases) {
      const res = await app.inject({ method: c.method, url: c.url, ...(c.payload ? { payload: c.payload } : {}) });
      assert.equal(res.statusCode, 401, `${c.method} ${c.url} 未认证应返回 401`);
    }
  });
});
