/**
 * Component E 后端接线综合回归测试：
 *  1. `POST /api/traders` / `PATCH /api/traders/:id` / `POST /api/traders/:id/start` 的 `ai_native` 实盘确认硬门禁；
 *  2. 7 条 `/api/traders/:id/ai-native/*` 鉴权端点（轨迹分页/导出/奖励关联、策略手册启停/回滚、放弃机会）；
 *  3. 3 条 `/api/intel/hub*` 鉴权端点（共享契约适配、密钥严格脱敏、SSRF URL 拦截、强制刷新）；
 *  4. `tradeQuality` 扩展（`byPlaybook` 归因、`backfillSkippedOutcomes` 多空方向裁决、`ai_native` 延迟真相复盘）；
 *  5. Telegram 模式标签（`🧪 AI 原生`）、无固定止盈文案（`追踪 / 无固定`）与剧本中文标签。
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Kline } from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { Vault, hashPassword } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import { IntelHubService } from '../radar/intelHub.js';
import type { BalanceService } from '../services/balance.js';
import {
  TelegramNotifier,
  TG_NO_FIXED_TP_LABEL,
  tgModeLabel,
} from '../services/telegramNotifier.js';
import {
  backfillSkippedOutcomes,
  backfillTradeCounterfactuals,
  buildTradeQualityReport,
} from '../services/tradeQuality.js';
import { agentMemory } from '../store/agentStore.js';
import {
  aiPlaybookRules,
  aiSkippedOutcomes,
  aiTrajectories,
} from '../store/aiNativeStore.js';
import {
  aiModels,
  decisions,
  exchanges,
  trades,
  traders,
  users,
} from '../store/repositories.js';
import { hasAiNativeLiveAck, isAiNativeUsingPresetModel } from '../trader/aiNativeCycle.js';
import { TraderManager } from '../trader/manager.js';
import { buildServer, type ApiDependencies } from './server.js';

const OWNER = 'admin_ainative_test';
const PASSWORD = 'ainative-test-password-99';
const JWT_SECRET = 'ainative-test-jwt-secret-placeholder';

let workDir: string;
let app: FastifyInstance;
let vault: Vault;
let token = '';
let modelId1 = 0;
let modelId2 = 0;
let liveAccountId = 0;
let testnetAccountId = 0;
const started: Array<{ id: number; dryRun: boolean }> = [];

function buildStubKlines(startMs: number, count: number, closeFn: (idx: number) => number): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < count; i += 1) {
    const openTime = startMs + i * 3_600_000;
    const closeTime = openTime + 3_600_000;
    const close = closeFn(i);
    out.push({
      openTime,
      closeTime,
      open: close,
      high: close * 1.002,
      low: close * 0.998,
      close,
      volume: 1000,
      quoteVolume: close * 1000,
      trades: 100,
      takerBuyBase: 500,
      takerBuyQuote: close * 500,
    });
  }
  return out;
}

function authHeader(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-ainative-routes-'));
  initDb(path.join(workDir, 'test.sqlite'));
  vault = new Vault(randomBytes(32));
  const intelHub = new IntelHubService({
    vault,
    fetchImpl: async (url) => {
      if (url.includes('alternative.me')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [
                { value: '62', value_classification: 'Greed', timestamp: '1765000000' },
                { value: '55', value_classification: 'Greed', timestamp: '1764913600' },
              ],
            }),
        };
      }
      if (url.includes('stablecoins.llama.fi')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              peggedAssets: [
                {
                  symbol: 'USDT',
                  name: 'Tether',
                  circulating: { peggedUSD: 140_000_000_000 },
                  circulatingPrevDay: { peggedUSD: 139_000_000_000 },
                  circulatingPrevWeek: { peggedUSD: 137_000_000_000 },
                },
              ],
            }),
        };
      }
      if (url.includes('api.llama.fi/v2/chains')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ name: 'Ethereum', tokenSymbol: 'ETH', tvl: 60_000_000_000 }]),
        };
      }
      return { ok: true, status: 200, text: async () => '<rss><channel></channel></rss>' };
    },
  });

  const deps: ApiDependencies = {
    vault,
    intelHub,
    manager: {
      runningIds: () => [],
      runningSince: () => new Map<number, number>(),
      statusOf: () => 'stopped',
      nextCycleAtOf: () => null,
      isRunning: () => false,
      isStarting: () => false,
      invalidateConnectionsForAccount: () => 0,
      startTraderAsync: (id: number, dryRun: boolean) => {
        started.push({ id, dryRun });
        return { ok: true, preflight: [] };
      },
      stopTrader: async () => {},
    } as unknown as TraderManager,
    jwtSecret: JWT_SECRET,
    publicConnection: { environment: 'demo' } as unknown as ExchangeConnection,
    balance: {
      walletBalanceOf: async () => 500,
      invalidate: () => {},
    } as unknown as BalanceService,
  };

  app = await buildServer(deps);
  await app.ready();
});

after(async () => {
  await app.close();
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(async () => {
  started.length = 0;
  const db = initDb(path.join(workDir, 'test.sqlite'));
  db.exec(
    'DELETE FROM ai_playbook_revisions; DELETE FROM ai_playbook_rules; DELETE FROM ai_skipped_outcomes; ' +
      'DELETE FROM ai_trajectories; DELETE FROM trade_counterfactuals; DELETE FROM agent_memory; ' +
      'DELETE FROM trades; DELETE FROM decision_records; DELETE FROM settings; ' +
      'DELETE FROM users; DELETE FROM traders; DELETE FROM ai_models; DELETE FROM exchange_accounts;',
  );
  users.create(OWNER, hashPassword(PASSWORD), 'owner');
  const m1 = aiModels.create({
    provider: 'openai',
    label: 'Test Model A',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnc: vault.encryptOptional('sk-test-placeholder-a'),
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  const m2 = aiModels.create({
    provider: 'openai',
    label: 'Test Model B',
    model: 'gpt-4.1-mini',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnc: vault.encryptOptional('sk-test-placeholder-b'),
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 1,
  });
  modelId1 = m1.id;
  modelId2 = m2.id;

  const liveAcc = exchanges.create({
    exchange: 'binance',
    label: 'Live Sub Account',
    apiKey: 'fake-live-key-placeholder',
    apiSecretEnc: vault.encrypt('fake-live-secret-placeholder'),
    testnet: false,
    canTrade: true,
  });
  const testAcc = exchanges.create({
    exchange: 'binance',
    label: 'Testnet Account',
    apiKey: 'fake-testnet-key-placeholder',
    apiSecretEnc: vault.encrypt('fake-testnet-secret-placeholder'),
    testnet: true,
    canTrade: true,
  });
  liveAccountId = liveAcc.id;
  testnetAccountId = testAcc.id;

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: OWNER, password: PASSWORD },
  });
  assert.equal(loginRes.statusCode, 200);
  token = (loginRes.json() as { token: string }).token;
});

test('POST / PATCH / START ai_native 实盘确认硬门禁与预设模型切换', async () => {
  // 1. 纯模拟盘省略 aiModelId -> 走系统默认预设 + 写入安全带配置
  const createPaper = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: {
      name: 'AI 原生模拟',
      mode: 'ai_native',
      strategyId: null,
      paperStartingBalance: 1000,
      aiNativeConfig: { maxPositions: 4, maxLeverage: 10, maxSingleTradeRiskPct: 3 },
    },
  });
  assert.equal(createPaper.statusCode, 200, createPaper.body);
  const paperTrader = createPaper.json() as { id: number; mode: string; agentConfigJson: string; dryRun: boolean };
  assert.equal(paperTrader.mode, 'ai_native');
  assert.equal(paperTrader.dryRun, true);
  assert.equal(isAiNativeUsingPresetModel(paperTrader.id), true);
  const parsedCfg = JSON.parse(paperTrader.agentConfigJson);
  assert.equal(parsedCfg.riskControl.maxPositions, 4);
  assert.equal(parsedCfg.riskControl.btcEthMaxLeverage, 10);
  assert.equal(parsedCfg.riskControl.altcoinMaxLeverage, 10);
  assert.equal(parsedCfg.riskControl.riskPerTradePercent, 3);
  assert.equal(parsedCfg.riskControl.requireStopLoss, true);
  assert.equal(parsedCfg.riskControl.requireTakeProfit, false);

  // 2. 绑定非测试网真实账户缺少 experimentalLiveAck -> 400
  const blockedLive = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: {
      name: '未确认实盘',
      mode: 'ai_native',
      exchangeAccountId: liveAccountId,
      dryRun: false,
    },
  });
  assert.equal(blockedLive.statusCode, 400);

  // 3. 绑定测试网无需 experimentalLiveAck -> 200
  const okTestnet = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: {
      name: '测试网实验',
      mode: 'ai_native',
      aiModelId: modelId2,
      exchangeAccountId: testnetAccountId,
      dryRun: false,
    },
  });
  assert.equal(okTestnet.statusCode, 200, okTestnet.body);
  assert.equal(isAiNativeUsingPresetModel((okTestnet.json() as { id: number }).id), false);

  // 4. PATCH 模拟盘 -> 真实非测试网实盘：无 ack 拒 400，有 ack 放行 200
  const patchNoAck = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${paperTrader.id}`,
    headers: authHeader(),
    payload: { exchangeAccountId: liveAccountId, dryRun: false },
  });
  assert.equal(patchNoAck.statusCode, 400);

  const patchWithAck = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${paperTrader.id}`,
    headers: authHeader(),
    payload: {
      exchangeAccountId: liveAccountId,
      dryRun: false,
      experimentalLiveAck: true,
      aiModelId: modelId2,
      aiNativeConfig: { maxPositions: 5, minQuoteVolume24hUsd: 5_000_000 },
    },
  });
  assert.equal(patchWithAck.statusCode, 200, patchWithAck.body);
  assert.equal((patchWithAck.json() as { dryRun: boolean }).dryRun, false);
  assert.equal(isAiNativeUsingPresetModel(paperTrader.id), false);

  // 5. PATCH aiModelId: null 切回预设模型
  const resetPreset = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${paperTrader.id}`,
    headers: authHeader(),
    payload: { aiModelId: null },
  });
  assert.equal(resetPreset.statusCode, 200);
  assert.equal(isAiNativeUsingPresetModel(paperTrader.id), true);

  // 6. POST /start 若清掉持久化 ack -> 400 拦住绕过
  getDb().run('DELETE FROM settings WHERE key = ?', `ai_native_live_ack:${paperTrader.id}`);
  const startBlocked = await app.inject({
    method: 'POST',
    url: `/api/traders/${paperTrader.id}/start`,
    headers: authHeader(),
    payload: {},
  });
  assert.equal(startBlocked.statusCode, 400);
  assert.equal(started.length, 0);

  const startAcked = await app.inject({
    method: 'POST',
    url: `/api/traders/${paperTrader.id}/start`,
    headers: authHeader(),
    payload: { experimentalLiveAck: true },
  });
  assert.equal(startAcked.statusCode, 200);
  assert.equal(started.length, 1);

  // 7. 确认 ai_managed 仍然禁止通过 PATCH 修改 dryRun（零行为变更）
  const managedCreate = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: { name: '托管对照', mode: 'ai_managed', dryRun: true, exchangeAccountId: liveAccountId },
  });
  assert.equal(managedCreate.statusCode, 200);
  const managedId = (managedCreate.json() as { id: number }).id;
  const managedPatch = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${managedId}`,
    headers: authHeader(),
    payload: { dryRun: false },
  });
  assert.equal(managedPatch.statusCode, 400);
});

test('ai_native 轨迹分页、NDJSON 导出（含奖励关联）、策略手册与放弃机会端点', async () => {
  const trader = traders.create({
    name: 'Native Lab',
    exchangeAccountId: null,
    aiModelId: modelId1,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    mode: 'ai_native',
    dryRun: true,
  });

  const t1Iso = '2026-12-01T00:00:00.000Z';
  const t2Iso = '2026-12-01T01:00:00.000Z';
  const decRecId = decisions.log({
    traderId: trader.id,
    cycleNumber: 1,
    systemPrompt: 'sys',
    userPrompt: 'usr',
    rawResponse: '{}',
    cotTrace: 'thought',
    decisions: [],
    executionLog: [],
    candidateSymbols: ['BTCUSDT'],
    success: true,
    error: null,
    aiLatencyMs: 120,
    promptTokens: 100,
    completionTokens: 40,
  });

  aiTrajectories.insert({
    traderId: trader.id,
    decisionRecordId: decRecId,
    cycleNumber: 1,
    modelId: 'test-model',
    regime: 'bull_trend',
    briefJson: JSON.stringify({ btc: 95000 }),
    toolTrace: [],
    reasoning: '突破放量做多 BTC',
    decisions: [
      {
        action: 'open_long',
        symbol: 'BTCUSDT',
        confidence: 82,
        reasoning: 'breakout',
        stopLoss: 93000,
        takeProfit: null,
        leverage: 5,
        positionSizeUsd: 950,
        riskUsd: 20,
        reducePercent: null,
        reduceQuantity: null,
        setupScore: null,
        entryType: 'market',
        limitPrice: null,
        playbook: 'trend_breakout',
      } as never,
    ],
    riskVerdicts: [{ symbol: 'BTCUSDT', action: 'open_long', approved: true, adjustments: [] }],
    toolCallCount: 2,
    roundsUsed: 2,
    createdAt: t1Iso,
  });
  aiTrajectories.insert({
    traderId: trader.id,
    decisionRecordId: null,
    cycleNumber: 2,
    modelId: 'test-model',
    regime: 'range',
    briefJson: JSON.stringify({ btc: 96000 }),
    toolTrace: [],
    reasoning: '观望',
    decisions: [],
    riskVerdicts: [],
    toolCallCount: 1,
    roundsUsed: 1,
    createdAt: t2Iso,
  });

  trades.insert({
    traderId: trader.id,
    symbol: 'BTCUSDT',
    side: 'long',
    entryPrice: 95000,
    exitPrice: 98000,
    quantity: 0.01,
    leverage: 5,
    grossPnl: 30,
    entryFee: 0.5,
    exitFee: 0.5,
    fundingFee: 0,
    closeReason: 'model_decision',
    playbook: 'trend_breakout',
    openedAt: '2026-12-01T00:01:00.000Z',
    closedAt: '2026-12-01T02:00:00.000Z',
    source: 'bot',
  });

  aiSkippedOutcomes.insertBatch([
    {
      traderId: trader.id,
      decisionRecordId: decRecId,
      cycleNumber: 1,
      symbol: 'ETHUSDT',
      intendedSide: 'long',
      playbook: 'trend_pullback',
      refPrice: 3500,
      reason: '资金费率偏高放弃',
      createdAt: t1Iso,
    },
  ]);

  // 轨迹分页 + 默认剥离 briefJson
  const page1 = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/trajectories?limit=1&offset=0`,
    headers: authHeader(),
  });
  assert.equal(page1.statusCode, 200);
  const p1 = page1.json() as { items: Array<{ cycleNumber: number; briefJson: string | null }>; total: number };
  assert.equal(p1.total, 2);
  assert.equal(p1.items.length, 1);
  assert.equal(p1.items[0]!.cycleNumber, 2);
  assert.equal(p1.items[0]!.briefJson, null);

  const byDecision = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/trajectories?decisionRecordId=${decRecId}&includeBrief=1`,
    headers: authHeader(),
  });
  assert.equal(byDecision.statusCode, 200);
  const bd = byDecision.json() as { items: Array<{ briefJson: string | null }>; total: number };
  assert.equal(bd.total, 1);
  assert.ok(bd.items[0]!.briefJson?.includes('95000'));

  // NDJSON 导出：rl_reward & jsonl 别名
  const expRl = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/trajectories/export?format=rl_reward&limit=100`,
    headers: authHeader(),
  });
  assert.equal(expRl.statusCode, 200);
  assert.ok(String(expRl.headers['content-type']).includes('application/x-ndjson'));
  assert.ok(String(expRl.headers['content-disposition']).includes(`trader-${trader.id}-ai-native-rl_reward.jsonl`));
  const rlLines = expRl.body.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(rlLines.length, 2);
  const firstReward = rlLines[0]!.reward as { netPnl?: number; realizedR?: number; skippedOutcomes?: unknown[] };
  assert.equal(firstReward.netPnl, 29);
  assert.equal(firstReward.realizedR, 1.45);
  assert.equal(firstReward.skippedOutcomes?.length, 1);

  const expAlias = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/trajectories/export?format=jsonl`,
    headers: authHeader(),
  });
  assert.equal(expAlias.statusCode, 200);

  const expBad = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/trajectories/export?format=csv`,
    headers: authHeader(),
  });
  assert.equal(expBad.statusCode, 400);

  // Playbook CRUD + revisions + rollback
  const up = aiPlaybookRules.upsert({
    traderId: trader.id,
    ruleKey: 'avoid-crowded-longs',
    title: '高费率不追多',
    conditionText: 'funding > 0.08% 且 RSI > 72',
    guidanceText: '等待回踩或放弃',
    sampleCount: 6,
    status: 'active',
  });
  assert.equal(up.ok, true);

  const pbList = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/playbook`,
    headers: authHeader(),
  });
  assert.equal(pbList.statusCode, 200);
  assert.equal((pbList.json() as { maxActiveRules: number; rules: unknown[] }).maxActiveRules, 12);
  assert.equal((pbList.json() as { rules: unknown[] }).rules.length, 1);

  const pbDisable = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${trader.id}/ai-native/playbook/avoid-crowded-longs`,
    headers: authHeader(),
    payload: { status: 'disabled', reason: '人工暂停观察' },
  });
  assert.equal(pbDisable.statusCode, 200);
  assert.equal((pbDisable.json() as { rule: { status: string; version: number } }).rule.status, 'disabled');

  const pbMissing = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${trader.id}/ai-native/playbook/no-such-rule`,
    headers: authHeader(),
    payload: { status: 'disabled' },
  });
  assert.equal(pbMissing.statusCode, 404);

  const pbRollback = await app.inject({
    method: 'POST',
    url: `/api/traders/${trader.id}/ai-native/playbook/avoid-crowded-longs/rollback`,
    headers: authHeader(),
    payload: { version: 1, reason: '恢复 v1' },
  });
  assert.equal(pbRollback.statusCode, 200);
  assert.equal((pbRollback.json() as { rule: { status: string; version: number } }).rule.status, 'active');
  assert.equal((pbRollback.json() as { rule: { version: number } }).rule.version, 3);

  const pbRevs = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/playbook/avoid-crowded-longs/revisions`,
    headers: authHeader(),
  });
  assert.equal(pbRevs.statusCode, 200);
  assert.equal((pbRevs.json() as { revisions: unknown[] }).revisions.length, 3);

  // Skipped outcomes
  const skippedRes = await app.inject({
    method: 'GET',
    url: `/api/traders/${trader.id}/ai-native/skipped-outcomes?limit=10&offset=0`,
    headers: authHeader(),
  });
  assert.equal(skippedRes.statusCode, 200);
  const sk = skippedRes.json() as { items: unknown[]; total: number; summary: { pending: number } };
  assert.equal(sk.total, 1);
  assert.equal(sk.summary.pending, 1);
});

test('Intel Hub 端点：契约适配、密钥脱敏与 SSRF URL 拦截', async () => {
  // SSRF 拒绝内网/非 http(s)
  const ssrfLoopback = await app.inject({
    method: 'PATCH',
    url: '/api/intel/hub/settings',
    headers: authHeader(),
    payload: { customRssUrls: ['http://127.0.0.1/internal.xml'] },
  });
  assert.equal(ssrfLoopback.statusCode, 400);

  const ssrfScheme = await app.inject({
    method: 'PATCH',
    url: '/api/intel/hub/settings',
    headers: authHeader(),
    payload: { customRssUrls: ['file:///etc/passwd'] },
  });
  assert.equal(ssrfScheme.statusCode, 400);

  const ssrfWebhook = await app.inject({
    method: 'PATCH',
    url: '/api/intel/hub/settings',
    headers: authHeader(),
    payload: { providers: { webhook: { enabled: true, endpoint: 'http://169.254.169.254/latest' } } },
  });
  assert.equal(ssrfWebhook.statusCode, 400);

  // 合法配置 + 加密 API Key 永不回显明文
  const secretKey = 'cp-ultra-secret-token-xyz-999';
  const savedRes = await app.inject({
    method: 'PATCH',
    url: '/api/intel/hub/settings',
    headers: authHeader(),
    payload: {
      customRssUrls: ['https://example.com/crypto-feed.xml'],
      providers: {
        cryptopanic: { enabled: true, apiKey: secretKey },
      },
    },
  });
  assert.equal(savedRes.statusCode, 200, savedRes.body);
  assert.equal(savedRes.body.includes(secretKey), false, '明文 API Key 绝不能出现在响应中');
  const savedBody = savedRes.json() as {
    settings: {
      customRssUrls: string[];
      paidProviders?: { cryptopanic?: { enabled: boolean; hasApiKey: boolean } };
    };
  };
  assert.deepEqual(savedBody.settings.customRssUrls, ['https://example.com/crypto-feed.xml']);
  assert.equal(savedBody.settings.paidProviders?.cryptopanic?.enabled, true);
  assert.equal(savedBody.settings.paidProviders?.cryptopanic?.hasApiKey, true);

  // 强制刷新 + 读取共享契约快照
  const refreshRes = await app.inject({
    method: 'POST',
    url: '/api/intel/hub/refresh',
    headers: authHeader(),
  });
  assert.equal(refreshRes.statusCode, 200);
  assert.equal(refreshRes.body.includes(secretKey), false);
  const refreshed = refreshRes.json() as {
    snapshot: { fearGreed: { value: number } | null; defiFlows: { stablecoinTotalUsd: number } | null; sources: unknown[] };
  };
  assert.equal(refreshed.snapshot.fearGreed?.value, 62);
  assert.equal(refreshed.snapshot.defiFlows?.stablecoinTotalUsd, 140_000_000_000);
  assert.ok(refreshed.snapshot.sources.length >= 5);

  const getRes = await app.inject({
    method: 'GET',
    url: '/api/intel/hub',
    headers: authHeader(),
  });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.includes(secretKey), false);
});

test('tradeQuality: byPlaybook 归因、skippedOutcomes 多空回填与 ai_native 延迟真相复盘', async () => {
  const nativeTrader = traders.create({
    name: 'Native TQ',
    exchangeAccountId: null,
    aiModelId: modelId1,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    mode: 'ai_native',
    dryRun: true,
  });
  const plainTrader = traders.create({
    name: 'Plain Managed',
    exchangeAccountId: null,
    aiModelId: modelId1,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    paperStartingBalance: 1000,
    mode: 'ai_managed',
    dryRun: true,
  });

  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const nowMs = baseMs + 26 * 3_600_000;

  const tradeRow = trades.insert({
    traderId: nativeTrader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 100,
    exitPrice: 97,
    quantity: 1,
    leverage: 5,
    grossPnl: -3,
    entryFee: 0.05,
    exitFee: 0.05,
    fundingFee: 0,
    closeReason: 'stop_loss',
    playbook: 'trend_breakout',
    openedAt: new Date(baseMs - 3_600_000).toISOString(),
    closedAt: new Date(baseMs).toISOString(),
    source: 'bot',
  });
  trades.insert({
    traderId: plainTrader.id,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 100,
    exitPrice: 105,
    quantity: 1,
    leverage: 5,
    grossPnl: 5,
    entryFee: 0.05,
    exitFee: 0.05,
    fundingFee: 0,
    closeReason: 'take_profit',
    openedAt: new Date(baseMs - 3_600_000).toISOString(),
    closedAt: new Date(baseMs).toISOString(),
    source: 'bot',
  });

  // byPlaybook 仅在存在 playbook 标签时返回
  const nativeReport = buildTradeQualityReport(nativeTrader.id, { nowMs });
  assert.equal(nativeReport.byPlaybook?.length, 1);
  assert.equal(nativeReport.byPlaybook![0]!.playbook, 'trend_breakout');
  assert.equal(nativeReport.byPlaybook![0]!.trades, 1);

  const plainReport = buildTradeQualityReport(plainTrader.id, { nowMs });
  assert.equal(plainReport.byPlaybook, undefined);

  // 回填 trade_counterfactuals -> ai_native 自动写入 agent_memory verifiedByCf
  const cfRes = await backfillTradeCounterfactuals(
    nativeTrader.id,
    async () => buildStubKlines(baseMs, 15, () => 92), // 继续暴跌 -> dodged_loss
    { nowMs },
  );
  assert.equal(cfRes.evaluated, 1);
  const mem = agentMemory.getByTradeId(tradeRow.id);
  assert.ok(mem, 'ai_native 延迟真相复盘应写入 agent_memory');
  assert.equal(mem.verifiedByCf, true);
  assert.equal(mem.cfVerdict, 'dodged_loss');

  // 放弃候选回填：long 跌 = dodged_loss，short 跌 = missed_winner
  aiSkippedOutcomes.insertBatch([
    {
      traderId: nativeTrader.id,
      symbol: 'BTCUSDT',
      intendedSide: 'long',
      refPrice: 100,
      reason: 'skip long',
      createdAt: new Date(baseMs).toISOString(),
    },
    {
      traderId: nativeTrader.id,
      symbol: 'ETHUSDT',
      intendedSide: 'short',
      refPrice: 100,
      reason: 'skip short',
      createdAt: new Date(baseMs).toISOString(),
    },
  ]);

  const skRes = await backfillSkippedOutcomes(
    async () => buildStubKlines(baseMs, 26, () => 95), // -5% 下跌
    { traderId: nativeTrader.id, nowMs },
  );
  assert.equal(skRes.evaluated, 2);
  const skItems = aiSkippedOutcomes.list(nativeTrader.id, { limit: 10 });
  const btcSkip = skItems.find((s) => s.symbol === 'BTCUSDT')!;
  const ethSkip = skItems.find((s) => s.symbol === 'ETHUSDT')!;
  assert.equal(btcSkip.verdict, 'dodged_loss');
  assert.equal(btcSkip.delta24hPct, -5);
  assert.equal(ethSkip.verdict, 'missed_winner');
  assert.equal(ethSkip.delta24hPct, 5);
});

test('Telegram 标签：ai_native 模式徽标、无固定止盈文案与剧本标签', () => {
  assert.equal(tgModeLabel('ai_native'), '🧪 AI 原生');
  assert.equal(TG_NO_FIXED_TP_LABEL, '追踪 / 无固定');

  const captured: Array<{ text: string; caption?: string }> = [];
  const notifier = new TelegramNotifier(vault);
  notifier.saveSettings({
    enabled: true,
    botToken: '123456:fake-bot-token-placeholder',
    chatId: '999999999',
    events: { fills: true, alerts: true, transfers: true, dailyReport: false },
    dailyReportHourBeijing: 8,
    quietHoursEnabled: false,
    quietStartHourBeijing: 23,
    quietEndHourBeijing: 8,
  });
  (notifier as unknown as { enqueue: (text: string, bypass: boolean, nowMs: number, markup?: unknown, photo?: { caption: string }) => boolean }).enqueue = (
    text,
    _bypass,
    _nowMs,
    _markup,
    photo,
  ) => {
    captured.push({ text, caption: photo?.caption });
    return true;
  };

  const tgTrader = traders.create({
    name: '原生实验',
    mode: 'ai_native',
    dryRun: true,
    exchangeAccountId: null,
    aiModelId: modelId1,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 1000,
    telegramEnabled: true,
  });

  notifier.notifyPositionOpen({
    traderId: tgTrader.id,
    traderName: '原生实验',
    dryRun: true,
    symbol: 'BTCUSDT',
    side: 'long',
    leverage: 5,
    entryPrice: 95000,
    notionalUsd: 500,
    marginUsed: 100,
    stopLoss: 93000,
    takeProfit: null,
    equity: 1000,
    playbook: 'trend_breakout',
  });
  assert.equal(captured.length, 1);
  assert.ok(captured[0]!.text.includes('追踪 / 无固定'));
  assert.ok(captured[0]!.text.includes('突破启动') || captured[0]!.text.includes('剧本'));

  notifier.notifyTradeClosed({
    traderId: tgTrader.id,
    traderName: '原生实验',
    dryRun: true,
    symbol: 'BTCUSDT',
    side: 'long',
    leverage: 5,
    netPnl: 12.5,
    fee: 0.4,
    closeReason: 'model_decision',
    holdMinutes: 45,
    equity: 1012.5,
    playbook: 'trend_breakout',
  });
  assert.equal(captured.length, 2);
  assert.ok((captured[1]!.caption ?? '').includes('·'));
  assert.ok(captured[1]!.text.includes('·'));
});

test('P1 #2 回归：testnet→mainnet 翻转与解绑清除 stale ack，且 TraderManager 启动入口独立拦截绕过', async () => {
  // 1. 在测试网创建 ai_native 实盘模式（testnet 不要求 ack）
  const created = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: {
      name: '测试网切主网回归',
      mode: 'ai_native',
      exchangeAccountId: testnetAccountId,
      dryRun: false,
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const tid = (created.json() as { id: number }).id;
  assert.equal(hasAiNativeLiveAck(tid), false);

  // 2. 通过 PATCH /api/exchange-accounts/:id 把测试网凭据翻转为主网（testnet: false）
  const flip = await app.inject({
    method: 'PATCH',
    url: `/api/exchange-accounts/${testnetAccountId}`,
    headers: authHeader(),
    payload: { testnet: false },
  });
  assert.equal(flip.statusCode, 200, flip.body);
  assert.equal(hasAiNativeLiveAck(tid), false);

  // 3. 直接调用真实 TraderManager 的三个启动入口（覆盖 Telegram Bot / 自动恢复 / 内部调用）→ 全部被拒
  const realManager = new TraderManager(vault);
  const rSync = realManager.startTraderAsync(tid, false);
  assert.equal(rSync.ok, false);
  assert.match(rSync.error ?? '', /实盘风险确认/);

  const rPrep = await realManager.prepareAndStartTraderAsync(tid, false);
  assert.equal(rPrep.ok, false);
  assert.match(rPrep.error ?? '', /实盘风险确认/);

  const rStart = await realManager.startTrader(tid, false);
  assert.equal(rStart.ok, false);
  assert.match(rStart.error ?? '', /实盘风险确认/);

  // 4. 确认后若改绑回纯模拟盘（dryRun: true / exchangeAccountId: null），stale ack 必须被清除
  const acked = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: {
      name: '已确认主网机',
      mode: 'ai_native',
      exchangeAccountId: liveAccountId,
      dryRun: false,
      experimentalLiveAck: true,
    },
  });
  assert.equal(acked.statusCode, 200);
  const ackedId = (acked.json() as { id: number }).id;
  assert.equal(hasAiNativeLiveAck(ackedId), true);

  const downgradeToPaper = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${ackedId}`,
    headers: authHeader(),
    payload: { dryRun: true, exchangeAccountId: null },
  });
  assert.equal(downgradeToPaper.statusCode, 200, downgradeToPaper.body);
  assert.equal(hasAiNativeLiveAck(ackedId), false, '退回纯模拟盘必须清除历史 live ack');

  // 5. 若有历史 ack 挂在 testnet 账户上，翻转 testnet→mainnet 也必须清除该 ack
  const testAcc2 = exchanges.create({
    exchange: 'binance',
    label: 'Testnet Account 2',
    apiKey: 'fake-testnet-key-2',
    apiSecretEnc: vault.encrypt('fake-testnet-secret-2'),
    testnet: true,
    canTrade: true,
  });
  const t2 = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: { name: '翻转清ack', mode: 'ai_native', exchangeAccountId: testAcc2.id, dryRun: false },
  });
  const t2Id = (t2.json() as { id: number }).id;
  getDb().run(
    'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
    `ai_native_live_ack:${t2Id}`,
    '1',
  );
  assert.equal(hasAiNativeLiveAck(t2Id), true);
  const flip2 = await app.inject({
    method: 'PATCH',
    url: `/api/exchange-accounts/${testAcc2.id}`,
    headers: authHeader(),
    payload: { testnet: false },
  });
  assert.equal(flip2.statusCode, 200);
  assert.equal(hasAiNativeLiveAck(t2Id), false, 'testnet→mainnet 翻转必须清除关联 ai_native 机的 stale ack');
});

test('P1 #4 回归：aiNativeUsePresetModel 暴露与切换到与占位 ID 相同的显式模型', async () => {
  // 1. 省略 aiModelId 创建 ai_native → aiNativeUsePresetModel: true，记录占位 aiModelId
  const created = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: { name: '预设切换回归', mode: 'ai_native', paperStartingBalance: 1000 },
  });
  assert.equal(created.statusCode, 200, created.body);
  const body = created.json() as { id: number; aiModelId: number; aiNativeUsePresetModel?: boolean };
  assert.equal(body.aiNativeUsePresetModel, true);
  const placeholderId = body.aiModelId;

  // GET /api/traders 暴露 aiNativeUsePresetModel: true
  const list1 = await app.inject({ method: 'GET', url: '/api/traders', headers: authHeader() });
  assert.equal(list1.statusCode, 200);
  const row1 = (list1.json() as Array<{ id: number; aiNativeUsePresetModel?: boolean }>).find(
    (r) => r.id === body.id,
  );
  assert.equal(row1?.aiNativeUsePresetModel, true);

  // 2. PATCH 显式选择「与占位 ID 完全相同」的模型 → 必须切出 preset（aiNativeUsePresetModel: false）
  const pickSameAsPlaceholder = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${body.id}`,
    headers: authHeader(),
    payload: { aiModelId: placeholderId },
  });
  assert.equal(pickSameAsPlaceholder.statusCode, 200, pickSameAsPlaceholder.body);
  assert.equal(
    (pickSameAsPlaceholder.json() as { aiNativeUsePresetModel?: boolean }).aiNativeUsePresetModel,
    false,
  );
  assert.equal(isAiNativeUsingPresetModel(body.id), false);

  // 3. PATCH 传 aiModelId: null → 切回系统预设（aiNativeUsePresetModel: true）
  const backToPreset = await app.inject({
    method: 'PATCH',
    url: `/api/traders/${body.id}`,
    headers: authHeader(),
    payload: { aiModelId: null },
  });
  assert.equal(backToPreset.statusCode, 200, backToPreset.body);
  assert.equal(
    (backToPreset.json() as { aiNativeUsePresetModel?: boolean }).aiNativeUsePresetModel,
    true,
  );
  assert.equal(isAiNativeUsingPresetModel(body.id), true);

  // 4. 非 ai_native 模式不暴露 aiNativeUsePresetModel
  const managed = await app.inject({
    method: 'POST',
    url: '/api/traders',
    headers: authHeader(),
    payload: { name: '托管机', mode: 'ai_managed' },
  });
  assert.equal(managed.statusCode, 200);
  assert.equal((managed.json() as { aiNativeUsePresetModel?: boolean }).aiNativeUsePresetModel, undefined);
});
