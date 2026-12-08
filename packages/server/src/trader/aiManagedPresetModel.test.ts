import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { unboundedAiManagedConfig, usesModelPicker } from '@aq/shared';
import { initDb, closeDb } from '../db/index.js';
import { env } from '../env.js';
import { Vault } from '../crypto/vault.js';
import { aiModels, settings, traders } from '../store/repositories.js';
import { TraderManager } from './manager.js';
import { AutoTrader } from './autoTrader.js';
import { isAiManagedUsingPresetModel, setAiManagedUsingPresetModel } from './aiNativeCycle.js';
import { SymbolRegistry } from '../binance/symbols.js';
import type { ExchangeConnection } from '../binance/bootstrap.js';

const TEST_DEFAULT_MODEL = 'vendor/default-model-1m';

test('★ 共享契约：固定策略 / 智能托管 / AI 原生支持模型选择器，纯量化零 LLM', () => {
  assert.equal(usesModelPicker('strategy'), true);
  assert.equal(usesModelPicker('ai_managed'), true);
  assert.equal(usesModelPicker('ai_native'), true);
  assert.equal(usesModelPicker('quant'), false);
});

function fakePaperConnection(): ExchangeConnection {
  const registry = new SymbolRegistry([
    {
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      status: 'TRADING',
      pricePrecision: 2,
      quantityPrecision: 3,
      tickSize: 0.1,
      stepSize: 0.001,
      minQty: 0.001,
      maxQty: 1000,
      minNotional: 5,
      contractSize: 1,
    },
  ]);
  return {
    environment: 'demo',
    endpoints: {
      rest: 'https://demo-fapi.binance.com',
      ws: 'wss://stream.binancefuture.com',
      label: '模拟测试',
    },
    clockOffsetMs: 0,
    registry,
    rest: {
      hasCredentials: false,
      signedRequest: async () => ({}),
      publicRequest: async () => ({}),
    } as unknown as ExchangeConnection['rest'],
    market: {
      getMarkPrice: async () => 100_000,
    } as unknown as ExchangeConnection['market'],
    broker: {
      isDryRun: true,
      getAccountState: async () => ({
        equity: 1000,
        walletBalance: 1000,
        availableBalance: 1000,
        unrealizedPnl: 0,
        marginUsed: 0,
        openOrderMargin: 0,
      }),
      getPositions: async () => [],
      getOpenOrders: async () => [],
      getOpenAlgoOrders: async () => [],
      getMarkPrice: async () => 100_000,
      ensureOneWayMode: async () => ({ changed: false, warning: null }),
    } as unknown as ExchangeConnection['broker'],
  } as unknown as ExchangeConnection;
}

async function startMockProvider(modelId: string, contextLength: number): Promise<{
  server: Server;
  baseUrl: string;
  seenModels: string[];
}> {
  const seenModels: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: modelId, context_length: contextLength }] }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { model?: string };
          if (parsed.model) seenModels.push(parsed.model);
        } catch {
          /* ignore */
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}/v1`, seenModels };
}

test('★★★ 智能托管跟随全局默认 ⭐ 模型启动，忽略占位 ai_model_id 并透传默认模型上下文窗口', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ai-managed-default-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const mock = await startMockProvider(TEST_DEFAULT_MODEL, 1_000_000);
  const vault = new Vault(Buffer.alloc(32, 9));

  const mutableEnv = env as { allowPrivateLlmHosts: string };
  const savedAllowPrivate = mutableEnv.allowPrivateLlmHosts;
  mutableEnv.allowPrivateLlmHosts = savedAllowPrivate
    ? `${savedAllowPrivate},127.0.0.1`
    : '127.0.0.1';

  const originalStart = AutoTrader.prototype.start;
  const originalStop = AutoTrader.prototype.stop;
  let capturedTraderInputLimit: number | undefined;

  try {
    /* 故意在 ai_models 里挂一条无密钥且小窗口（32k）的占位记录 */
    const unrelated = aiModels.create({
      provider: 'deepseek',
      label: '无关占位模型',
      model: 'deepseek-reasoner',
      baseUrl: 'https://should-never-be-called.invalid/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
      inputTokenLimit: 32_000,
    });
    const starredDefault = aiModels.create({
      provider: 'custom',
      label: '通用测试厂商',
      model: TEST_DEFAULT_MODEL,
      baseUrl: mock.baseUrl,
      apiKeyEnc: vault.encrypt('sk-generic-test-key'),
      temperature: 0.2,
      maxTokens: 65_536,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    settings.set('default_ai_model_id', String(starredDefault.id));

    const trader = traders.create({
      name: '智能托管全局默认测试',
      exchangeAccountId: null,
      aiModelId: unrelated.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'ai_managed',
      dryRun: true,
    });
    traders.setAgentConfig(trader.id, JSON.stringify(unboundedAiManagedConfig()));

    const manager = new TraderManager(vault);
    const internals = manager as unknown as {
      connectionFor: () => Promise<ExchangeConnection>;
      attemptStart: (
        traderId: number,
        row: unknown,
        dryRun: boolean,
      ) => Promise<{
        result: {
          ok: boolean;
          error?: string;
          preflight: Array<{ name: string; ok: boolean; detail: string; severity: string }>;
        };
      }>;
    };
    internals.connectionFor = async () => fakePaperConnection();

    (AutoTrader.prototype as unknown as { start: () => Promise<void> }).start = async function (
      this: unknown,
    ) {
      const instance = this as { deps?: { modelInputTokenLimit?: number } };
      capturedTraderInputLimit = instance.deps?.modelInputTokenLimit;
    };
    (AutoTrader.prototype as unknown as { stop: () => Promise<void> }).stop = async () => undefined;

    const { result } = await internals.attemptStart(trader.id, traders.get(trader.id), true);
    assert.equal(result.ok, true, `启动应当成功，实际：${result.error}`);
    assert.ok(
      mock.seenModels.includes(TEST_DEFAULT_MODEL),
      `实际请求模型应包含 ${TEST_DEFAULT_MODEL}，收到：${JSON.stringify(mock.seenModels)}`,
    );
    const llmCheck = result.preflight.find((c) => c.name === '语言模型');
    assert.ok(llmCheck?.ok && llmCheck.detail.includes(TEST_DEFAULT_MODEL));
    assert.equal(
      capturedTraderInputLimit,
      1_000_000,
      '跟随全局默认模型时必须透传默认模型的上下文窗口，不能误读占位行 32k',
    );
  } finally {
    AutoTrader.prototype.start = originalStart;
    AutoTrader.prototype.stop = originalStop;
    mutableEnv.allowPrivateLlmHosts = savedAllowPrivate;
    mock.server.close();
    closeDb();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('★★★ 未星标全局默认模型时明确报告预检错误，不再读取旧 MAGPIE_GATEWAY_* 环境变量或本机密钥文件', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ai-managed-nodefault-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const originalStart = AutoTrader.prototype.start;
  const originalStop = AutoTrader.prototype.stop;
  const savedUrl = process.env.MAGPIE_GATEWAY_URL;
  const savedKey = process.env.MAGPIE_GATEWAY_KEY;

  try {
    process.env.MAGPIE_GATEWAY_URL = 'http://127.0.0.1:3425/v1';
    process.env.MAGPIE_GATEWAY_KEY = 'sk-should-be-ignored';

    const placeholder = aiModels.create({
      provider: 'custom',
      label: '未配置占位模型',
      model: 'unconfigured',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const trader = traders.create({
      name: '无默认模型智能托管',
      exchangeAccountId: null,
      aiModelId: placeholder.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 1000,
      paperStartingBalance: 1000,
      mode: 'ai_managed',
      dryRun: true,
    });
    traders.setAgentConfig(trader.id, JSON.stringify(unboundedAiManagedConfig()));

    const manager = new TraderManager(new Vault(Buffer.alloc(32, 3)));
    const internals = manager as unknown as {
      connectionFor: () => Promise<ExchangeConnection>;
      attemptStart: (
        traderId: number,
        row: unknown,
        dryRun: boolean,
      ) => Promise<{
        result: {
          ok: boolean;
          preflight: Array<{ name: string; ok: boolean; detail: string; severity: string }>;
        };
      }>;
    };
    internals.connectionFor = async () => fakePaperConnection();
    (AutoTrader.prototype as unknown as { start: () => Promise<void> }).start = async () => undefined;
    (AutoTrader.prototype as unknown as { stop: () => Promise<void> }).stop = async () => undefined;

    const { result } = await internals.attemptStart(trader.id, traders.get(trader.id), true);
    const llmCheck = result.preflight.find((c) => c.name === '语言模型');
    assert.equal(llmCheck?.ok, false);
    assert.equal(llmCheck?.severity, 'error');
    assert.match(llmCheck?.detail ?? '', /全局默认 AI 模型/);
    assert.ok(!(llmCheck?.detail ?? '').includes('MAGPIE_GATEWAY'));
  } finally {
    AutoTrader.prototype.start = originalStart;
    AutoTrader.prototype.stop = originalStop;
    if (savedUrl === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = savedUrl;
    if (savedKey === undefined) delete process.env.MAGPIE_GATEWAY_KEY;
    else process.env.MAGPIE_GATEWAY_KEY = savedKey;
    closeDb();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('★★★ 后台自检 AI 层默认关闭，且未设全局默认模型时即使开启也返回 undefined', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'aq-selfcheck-off-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const savedFlag = process.env.SELF_CHECK_AI_ENABLED;
  try {
    delete process.env.SELF_CHECK_AI_ENABLED;
    const manager = new TraderManager(new Vault(Buffer.alloc(32, 1)));
    const ask = (manager as unknown as { buildSelfCheckAsk: () => unknown }).buildSelfCheckAsk();
    assert.equal(ask, undefined, '默认必须关闭自检 AI 层');

    process.env.SELF_CHECK_AI_ENABLED = '1';
    const askNoDefault = (manager as unknown as { buildSelfCheckAsk: () => unknown }).buildSelfCheckAsk();
    assert.equal(askNoDefault, undefined, '未配置全局默认模型时不得回落外部网关文件');
  } finally {
    if (savedFlag === undefined) delete process.env.SELF_CHECK_AI_ENABLED;
    else process.env.SELF_CHECK_AI_ENABLED = savedFlag;
    closeDb();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('★★★ 智能托管显式绑定指定模型时调用 buildModel(aiModelId)，缺省仍跟随全局默认', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ai-managed-custom-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const originalStart = AutoTrader.prototype.start;
  const originalStop = AutoTrader.prototype.stop;
  const builtIds: number[] = [];

  try {
    const customModel = aiModels.create({
      provider: 'custom',
      label: 'MiniMax M4',
      model: 'workbuddy/minimax-m4',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    const trader = traders.create({
      name: '智能托管 · MiniMax M4',
      exchangeAccountId: null,
      aiModelId: customModel.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 50,
      paperStartingBalance: 50,
      mode: 'ai_managed',
      dryRun: true,
    });
    traders.setAgentConfig(trader.id, JSON.stringify(unboundedAiManagedConfig('aggressive')));
    assert.equal(isAiManagedUsingPresetModel(trader.id), true, '未显式标记前默认跟随全局默认');
    setAiManagedUsingPresetModel(trader.id, false);
    assert.equal(isAiManagedUsingPresetModel(trader.id), false);

    const manager = new TraderManager(new Vault(Buffer.alloc(32, 7)));
    const internals = manager as unknown as {
      connectionFor: () => Promise<ExchangeConnection>;
      buildModel: (modelId: number) => Promise<{ client: unknown; config: typeof customModel }>;
      attemptStart: (
        traderId: number,
        row: unknown,
        dryRun: boolean,
      ) => Promise<{ result: { ok: boolean; error?: string } }>;
    };
    internals.connectionFor = async () => fakePaperConnection();
    internals.buildModel = async (modelId: number) => {
      builtIds.push(modelId);
      return {
        client: {
          complete: async () => ({ content: 'ok', usage: { promptTokens: 1, completionTokens: 1 } }),
          testConnection: async () => ({ ok: true, message: 'ok', latencyMs: 1 }),
        },
        config: customModel,
      };
    };
    (AutoTrader.prototype as unknown as { start: () => Promise<void> }).start = async () => undefined;
    (AutoTrader.prototype as unknown as { stop: () => Promise<void> }).stop = async () => undefined;

    const { result } = await internals.attemptStart(trader.id, traders.get(trader.id), true);
    assert.equal(result.ok, true, `启动应当成功，实际：${result.error}`);
    assert.deepEqual(builtIds, [customModel.id]);
  } finally {
    AutoTrader.prototype.start = originalStart;
    AutoTrader.prototype.stop = originalStop;
    closeDb();
    rmSync(workDir, { recursive: true, force: true });
  }
});
