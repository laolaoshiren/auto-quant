import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AI_MANAGED_PRESET_MODEL,
  unboundedAiManagedConfig,
  usesModelPicker,
} from '@aq/shared';
import { initDb, closeDb } from '../db/index.js';
import { env } from '../env.js';
import { Vault } from '../crypto/vault.js';
import { aiModels, traders } from '../store/repositories.js';
import { TraderManager } from './manager.js';
import { AutoTrader } from './autoTrader.js';
import { isAiManagedUsingPresetModel, setAiManagedUsingPresetModel } from './aiNativeCycle.js';
import { SymbolRegistry } from '../binance/symbols.js';
import type { ExchangeConnection } from '../binance/bootstrap.js';

test('★ 共享契约：智能托管默认预设模型为 workbuddy/deepseek-v4.1-flash，且与固定策略/AI原生均支持模型选择器', () => {
  assert.equal(AI_MANAGED_PRESET_MODEL, 'workbuddy/deepseek-v4.1-flash');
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

async function startMockMagpie(): Promise<{
  server: Server;
  baseUrl: string;
  seenModels: string[];
}> {
  const seenModels: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: AI_MANAGED_PRESET_MODEL, context_length: 1_000_000 }],
        }),
      );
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

test('★★★ 智能托管启动统一走 magpie 网关的 workbuddy/deepseek-v4.1-flash，彻底忽略 ai_models 占位记录', async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ai-managed-preset-'));
  initDb(path.join(workDir, 'test.sqlite'));
  const mock = await startMockMagpie();

  const savedUrl = process.env.MAGPIE_GATEWAY_URL;
  const savedKey = process.env.MAGPIE_GATEWAY_KEY;
  const mutableEnv = env as { allowPrivateLlmHosts: string };
  const savedAllowPrivate = mutableEnv.allowPrivateLlmHosts;
  process.env.MAGPIE_GATEWAY_URL = mock.baseUrl;
  process.env.MAGPIE_GATEWAY_KEY = 'sk-magpie-test-key';
  mutableEnv.allowPrivateLlmHosts = savedAllowPrivate
    ? `${savedAllowPrivate},127.0.0.1`
    : '127.0.0.1';

  const originalStart = AutoTrader.prototype.start;
  const originalStop = AutoTrader.prototype.stop;
  let buildModelCalled = 0;

  try {
    /* 故意在 ai_models 里挂一条完全无关且无 API key 的 DeepSeek 记录当占位 */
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
    });
    const trader = traders.create({
      name: '智能托管预设模型测试',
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

    const manager = new TraderManager(new Vault(Buffer.alloc(32, 9)));
    const internals = manager as unknown as {
      connectionFor: () => Promise<ExchangeConnection>;
      buildModel: () => Promise<unknown>;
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
    internals.buildModel = async () => {
      buildModelCalled += 1;
      throw new Error('智能托管模式绝不应该调用 buildModel(trader.aiModelId)');
    };

    (AutoTrader.prototype as unknown as { start: () => Promise<void> }).start = async () => undefined;
    (AutoTrader.prototype as unknown as { stop: () => Promise<void> }).stop = async () => undefined;

    const { result } = await internals.attemptStart(trader.id, traders.get(trader.id), true);
    assert.equal(result.ok, true, `启动应当成功，实际：${result.error}`);
    assert.equal(buildModelCalled, 0, '智能托管不得调用 buildModel 读取 ai_models');
    assert.ok(
      mock.seenModels.includes(AI_MANAGED_PRESET_MODEL),
      `实际请求模型应包含 ${AI_MANAGED_PRESET_MODEL}，收到：${JSON.stringify(mock.seenModels)}`,
    );
    const llmCheck = result.preflight.find((c) => c.name === '语言模型');
    assert.ok(llmCheck?.ok && llmCheck.detail.includes(AI_MANAGED_PRESET_MODEL));
  } finally {
    AutoTrader.prototype.start = originalStart;
    AutoTrader.prototype.stop = originalStop;
    if (savedUrl === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = savedUrl;
    if (savedKey === undefined) delete process.env.MAGPIE_GATEWAY_KEY;
    else process.env.MAGPIE_GATEWAY_KEY = savedKey;
    mutableEnv.allowPrivateLlmHosts = savedAllowPrivate;
    mock.server.close();
    closeDb();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('★★★ 后台自检 AI 层默认关闭（不自动调用旧团队路由 workbuddy-ai / opencode-zen-free）', () => {
  const savedUrl = process.env.MAGPIE_GATEWAY_URL;
  const savedKey = process.env.MAGPIE_GATEWAY_KEY;
  const savedFlag = process.env.SELF_CHECK_AI_ENABLED;
  try {
    process.env.MAGPIE_GATEWAY_URL = 'http://127.0.0.1:3425/v1';
    process.env.MAGPIE_GATEWAY_KEY = 'sk-magpie-test-key';
    delete process.env.SELF_CHECK_AI_ENABLED;
    const manager = new TraderManager(new Vault(Buffer.alloc(32, 1)));
    const ask = (manager as unknown as { buildSelfCheckAsk: () => unknown }).buildSelfCheckAsk();
    assert.equal(ask, undefined, '默认必须关闭自检 AI 层，避免后台刷旧候选链 429');
  } finally {
    if (savedUrl === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = savedUrl;
    if (savedKey === undefined) delete process.env.MAGPIE_GATEWAY_KEY;
    else process.env.MAGPIE_GATEWAY_KEY = savedKey;
    if (savedFlag === undefined) delete process.env.SELF_CHECK_AI_ENABLED;
    else process.env.SELF_CHECK_AI_ENABLED = savedFlag;
  }
});

test('★★★ 智能托管显式绑定自定义模型时调用 buildModel(aiModelId)，缺省仍保持预设', async () => {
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
    assert.equal(isAiManagedUsingPresetModel(trader.id), true, '未显式标记前默认走预设');
    setAiManagedUsingPresetModel(trader.id, false);
    assert.equal(isAiManagedUsingPresetModel(trader.id), false);

    const manager = new TraderManager(new Vault(Buffer.alloc(32, 7)));
    const internals = manager as unknown as {
      connectionFor: () => Promise<ExchangeConnection>;
      buildModel: (modelId: number) => Promise<{ client: unknown; config: typeof customModel }>;
      buildAiManagedModel: () => Promise<unknown>;
      attemptStart: (
        traderId: number,
        row: unknown,
        dryRun: boolean,
      ) => Promise<{ result: { ok: boolean; error?: string } }>;
    };
    internals.connectionFor = async () => fakePaperConnection();
    internals.buildAiManagedModel = async () => {
      throw new Error('显式绑定自定义模型时不应走 buildAiManagedModel');
    };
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
