import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import {
  PORTFOLIO_QUANT_ENGINE_VERSION,
  type SniperOverview,
  type V4PortfolioOverview,
} from '@aq/shared';

import type { ExchangeConnection } from '../binance/bootstrap.js';
import { Vault, hashPassword } from '../crypto/vault.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import type { BalanceService } from '../services/balance.js';
import {
  SNIPER_CONTEXT_MAX_CHARS,
  SNIPER_CONTEXT_MAX_MESSAGES,
  createEmptySniperContext,
  createEmptySniperState,
  measureSniperContextChars,
  writeSniperContext,
  writeSniperState,
} from '../sniper/index.js';
import {
  aiModels,
  decisions,
  positions,
  traders,
  users,
} from '../store/repositories.js';
import type { TraderManager } from '../trader/manager.js';
import {
  appendV4AiHistory,
  clearV4OpenFundingCacheForTest,
  emptyV4ExecutionStats,
  emptyV4SleeveAttribution,
  recordV4SleeveAttributionEvent,
  writeV4PortfolioState,
} from '../v4/index.js';
import { buildServer, type ApiDependencies } from './server.js';

const OWNER = 'cockpit_state_owner';
const PASSWORD = 'cockpit-state-test-password-1';
const JWT_SECRET = 'cockpit-state-jwt-secret-placeholder-12345';

let workDir: string;
let staticDir: string;
let app: FastifyInstance;
let token = '';
let origFetch: typeof globalThis.fetch;

function stubDependencies(withStaticDir: string): ApiDependencies {
  return {
    vault: new Vault(randomBytes(32)),
    webDistDir: withStaticDir,
    manager: {
      runningSince: () => new Map<number, number>(),
      runningIds: () => [],
      statusOf: () => 'stopped',
      nextCycleAtOf: () => null,
      isRunning: () => false,
      isStarting: () => false,
      dryRunOf: () => null,
      readCircuitBreaker: () => null,
      leverageCap: () => null,
      paperStartingBalanceOf: (id: number) => {
        const row = traders.get(id);
        return row?.paperStartingBalance || row?.initialEquity || 1000;
      },
      invalidateConnectionsForAccount: () => 0,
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
      walletBalanceOf: async () => 1000,
    } as unknown as BalanceService,
  };
}

before(async () => {
  origFetch = globalThis.fetch;
  // 阻断单测中 models.dev 后台目录探测对真实外网的请求，避免测试结束关库后仍有异步日志写库
  globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof globalThis.fetch;

  workDir = mkdtempSync(path.join(tmpdir(), 'aq-cockpit-routes-'));
  staticDir = path.join(workDir, 'web-dist');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

  initDb(path.join(workDir, 'test.sqlite'));
  app = await buildServer(stubDependencies(staticDir));
  await app.ready();
});

after(async () => {
  await new Promise((r) => setTimeout(r, 20));
  globalThis.fetch = origFetch;
  await app.close();
  clearV4OpenFundingCacheForTest();
  closeDb();
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

beforeEach(async () => {
  clearV4OpenFundingCacheForTest();
  const db = getDb();
  db.exec(
    'DELETE FROM decision_records; DELETE FROM runtime_logs; DELETE FROM settings;' +
      ' DELETE FROM positions; DELETE FROM orders; DELETE FROM trades;' +
      ' DELETE FROM equity_snapshots; DELETE FROM traders; DELETE FROM ai_models; DELETE FROM users;',
  );
  users.create(OWNER, hashPassword(PASSWORD), 'owner');
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: OWNER, password: PASSWORD },
  });
  assert.equal(loginRes.statusCode, 200);
  token = (loginRes.json() as { token: string }).token;
});

function auth() {
  return { authorization: `Bearer ${token}` };
}

function seedModel(model = 'workbuddy/deepseek-v4.1-flash', label = '测试模型') {
  return aiModels.create({
    provider: 'custom',
    label,
    model,
    baseUrl: 'https://example.invalid/v1',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 16384,
    timeoutSeconds: 240,
    maxRetries: 1,
  }).id;
}

test('Stage 2B /v4-state：同源读取 scaledSleeves / finalTargetWeights / effectiveBudgetShares + 归因 / AI历史 / 执行拆解 / 偏离度', async () => {
  const modelId = seedModel();
  const bot = traders.create({
    name: 'v51-cockpit-same-source',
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
    url: `/api/traders/${bot.id}`,
    headers: auth(),
    payload: {
      managedRiskProfile: 'aggressive',
      portfolioAiAssist: { enabled: true, eventDefenseEnabled: true },
    },
  });

  const nowMs = Date.now();
  let attr = emptyV4SleeveAttribution(30);
  attr = recordV4SleeveAttributionEvent(
    attr,
    {
      sleeveShares: { carry: 0.56, csmom: 0.22, flowAttn: 0.22 },
      realizedPnlUsd: 20,
      fundingPnlUsd: 6,
      feeUsd: 1.5,
      turnoverUsd: 4000,
      tradeCount: 4,
    },
    nowMs,
  );
  attr = recordV4SleeveAttributionEvent(
    attr,
    {
      sleeveShares: { trend: 1 },
      realizedPnlUsd: -5,
      fundingPnlUsd: -0.5,
      feeUsd: 0.5,
      turnoverUsd: 1000,
      tradeCount: 2,
    },
    nowMs,
  );

  let aiHist = appendV4AiHistory([], {
    evaluatedAtMs: nowMs - 86_400_000,
    cycleNumber: 1,
    mode: 'rebalance',
    status: 'applied',
    modelLabel: 'workbuddy/deepseek-v4.1-flash',
    portfolioRiskMultiplier: 0.9,
    marketRegimeVerdict: '轻度控险',
    summary: '压降高波山寨敞口',
    adjustments: [
      {
        symbol: 'STRKUSDT',
        action: 'cut_half',
        multiplier: 0.5,
        evidenceTag: 'vol_shock',
        reason: '短时振幅放大',
      },
    ],
    vetoCount: 0,
    cutCount: 1,
    boostCount: 0,
    latencyMs: 1200,
    promptTokens: 1500,
    completionTokens: 200,
  });
  aiHist = appendV4AiHistory(aiHist, {
    evaluatedAtMs: nowMs - 3_600_000,
    cycleNumber: 2,
    mode: 'event_defense',
    status: 'event_defense',
    modelLabel: 'workbuddy/deepseek-v4.1-flash',
    portfolioRiskMultiplier: 0.72,
    marketRegimeVerdict: 'CPI 事件防御',
    summary: '4h 高危事件触发，全局防御降至 0.72x',
    adjustments: [
      {
        symbol: 'DOGEUSDT',
        action: 'veto',
        multiplier: 0,
        evidenceTag: 'macro_event',
        reason: '高 Beta 风险回避',
      },
    ],
    vetoCount: 1,
    cutCount: 0,
    boostCount: 0,
    latencyMs: 950,
    promptTokens: 1800,
    completionTokens: 240,
  });

  // 刻意写入与 cached*Weights 差异显著的 scaledSleeves（如 v5.1 高杠杆档 2.5x 实际缩放 + maxPositions 截断掉了 OPUSDT），
  // 验证 /v4-state 1:1 透出真实入参 rebalancer 的目标权重与有效预算占比，而非重算旧公式！
  writeV4PortfolioState(bot.id, {
    version: 3,
    lastTrendRebalanceMs: nowMs - 2 * 3_600_000,
    lastCarryRebalanceMs: nowMs - 2 * 3_600_000,
    lastCsmomRebalanceMs: nowMs - 2 * 3_600_000,
    lastFlowAttnRebalanceMs: nowMs - 2 * 3_600_000,
    lastAppliedProfile: 'aggressive',
    heldCarryLongs: ['SOLUSDT'],
    heldCarryShorts: ['XRPUSDT'],
    heldCsmomLongs: ['STRKUSDT'],
    heldCsmomShorts: [],
    heldTbfaLongs: ['SUIUSDT'],
    heldTbfaShorts: [],
    cachedTrendWeights: { BTCUSDT: 0.1 },
    cachedCarryWeights: { SOLUSDT: 0.1, XRPUSDT: -0.1 },
    cachedCsmomWeights: { STRKUSDT: 0.1, OPUSDT: -0.1 },
    cachedFlowAttnWeights: { SUIUSDT: 0.1 },
    prevCarryTrancheWeights: {},
    prevEngineEWeights: {},
    crisisClampActive: false,
    urgentMarketNotionalUsd: 240,
    regimeSnapshot: {
      regime: 'balanced_growth',
      regimeLabel: '均衡复合增长',
      postureSummary: '',
      meanAbsTrendSignal: 0.4,
      realizedVolPct: 72,
      targetVolPct: 84,
      volScale: 1.15,
      netBetaToBtc: 0.2,
      dirVolScale: 0.95,
      neutVolScale: 3.1,
      computedAtMs: nowMs,
    },
    drawdownState: {
      highWaterEquityUsd: 1000,
      currentDrawdownPct: 0,
      brakeState: 'normal',
      brakeScale: 1,
      brakeLabel: '正常 100%',
      updatedAtMs: nowMs,
    },
    executionStats: {
      ...emptyV4ExecutionStats(),
      totalOrders: 20,
      makerFills: 14,
      makerPartialFills: 2,
      takerFallbacks: 2,
      urgentMarketOrders: 2,
      urgentMarketNotionalUsd: 240,
      driftCappedCount: 3,
      skippedOpenCount: 1,
      makerNotionalUsd: 1600,
      takerNotionalUsd: 400,
      estimatedFeeSavedUsd: 0.48,
      lastRebalanceMakerPct: 80,
      updatedAtMs: nowMs,
    },
    skippedByMinNotional: [],
    scaledSleeves: {
      trend: { BTCUSDT: 0.42 },
      carry: { SOLUSDT: 0.45, XRPUSDT: -0.45 },
      csmom: { STRKUSDT: 0.22, OPUSDT: -0.22 },
      flowAttn: { SUIUSDT: 0.22 },
    },
    // OPUSDT 在 rebalancer 中被 maxPositions 截断（不在 finalTargetWeights），SOLUSDT 受单币上限钳至 0.40
    finalTargetWeights: {
      BTCUSDT: 0.42,
      SOLUSDT: 0.40,
      XRPUSDT: -0.45,
      STRKUSDT: 0.22,
      SUIUSDT: 0.22,
    },
    sleeveEffectiveScales: {
      trend: 0.68,
      carry: 2.85,
      csmom: 1.12,
      flowAttn: 1.08,
    },
    effectiveBudgetShares: {
      trend: 0.25,
      carry: 0.42,
      csmom: 0.165,
      flowAttn: 0.165,
    },
    sleeveAttribution: attr,
    aiHistory: aiHist,
    lastUpdatedAt: new Date(nowMs).toISOString(),
  });

  // 写入持仓：BTC 接近目标（$410 vs $420）、SOL 偏轻（$200 vs $400）、ADA 待清仓（$120 vs $0）
  positions.insert({
    traderId: bot.id,
    symbol: 'BTCUSDT',
    side: 'long',
    quantity: 0.0041,
    entryPrice: 100_000,
    leverage: 5,
    marginUsed: 82,
    liquidationPrice: 80_000,
    stopLoss: 88_000,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'test btc',
  });
  positions.insert({
    traderId: bot.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 100,
    leverage: 4,
    marginUsed: 50,
    liquidationPrice: 75,
    stopLoss: 82,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'test sol',
  });
  positions.insert({
    traderId: bot.id,
    symbol: 'ADAUSDT',
    side: 'long',
    quantity: 200,
    entryPrice: 0.6,
    leverage: 3,
    marginUsed: 40,
    liquidationPrice: 0.4,
    stopLoss: 0.48,
    takeProfit: null,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'test extra ada',
  });

  const res = await app.inject({
    method: 'GET',
    url: `/api/traders/${bot.id}/v4-state`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 200, res.payload);
  const body = res.json() as V4PortfolioOverview & {
    executionBreakdown?: V4PortfolioOverview['executionBreakdown'] & { skippedOpenCount?: number };
  };

  assert.equal(body.engineVersion, 3);
  assert.ok(
    body.regime?.postureSummary.includes(PORTFOLIO_QUANT_ENGINE_VERSION),
    `默认姿态文案必须读取 PORTFOLIO_QUANT_ENGINE_VERSION (${PORTFOLIO_QUANT_ENGINE_VERSION})，实际：${body.regime?.postureSummary}`,
  );
  assert.equal(body.regime?.postureSummary.includes('v5.0'), false, '绝不得残留硬编码 v5.0');

  // 1) 同源目标权重与 maxPositions 截断校验
  const btcAlloc = body.allocations.find((a) => a.symbol === 'BTCUSDT');
  const solAlloc = body.allocations.find((a) => a.symbol === 'SOLUSDT');
  const opAlloc = body.allocations.find((a) => a.symbol === 'OPUSDT');
  assert.ok(btcAlloc);
  assert.equal(btcAlloc!.netWeight, 0.42, 'BTC 必须 1:1 读 persisted finalTargetWeights=0.42');
  assert.equal(btcAlloc!.targetNotionalUsd, 420);
  assert.equal(solAlloc?.netWeight, 0.4, 'SOL 必须 1:1 读 persisted finalTargetWeights=0.40');
  assert.equal(opAlloc, undefined, '被 rebalancer 截断且未持仓的 OPUSDT 不应虚假出现在目标分配中');

  // 2) 有效预算占比与有效缩放校验（含 flowAttn -> flow_attn 映射）
  assert.deepEqual(body.effectiveBudgetShares, {
    carry: 0.42,
    trend: 0.25,
    csmom: 0.165,
    flow_attn: 0.165,
  });
  const carrySleeve = body.sleeves?.find((s) => s.id === 'carry');
  const flowSleeve = body.sleeves?.find((s) => s.id === 'flow_attn');
  assert.equal(carrySleeve?.budgetShare, 0.42);
  assert.equal(carrySleeve?.effectiveScale, 2.85);
  assert.equal(flowSleeve?.budgetShare, 0.165);
  assert.equal(flowSleeve?.effectiveScale, 1.08);

  // 3) 30d 四引擎归因校验
  assert.equal(body.sleeveAttribution?.length, 4);
  const carryAttr = body.sleeveAttribution?.find((a) => a.sleeveId === 'carry');
  const trendAttr = body.sleeveAttribution?.find((a) => a.sleeveId === 'trend');
  assert.ok(carryAttr && trendAttr);
  assert.ok(Math.abs(carryAttr!.realizedGrossPnlUsd - 11.2) < 0.01);
  assert.ok(Math.abs(carryAttr!.fundingPnlUsd - 3.36) < 0.01);
  assert.ok(Math.abs(carryAttr!.feeUsd - 0.84) < 0.01);
  assert.equal(carryAttr!.windowDays, 30);
  assert.equal(trendAttr!.realizedGrossPnlUsd, -5);
  assert.equal(trendAttr!.tradeCount, 2);

  // 4) AI 历史（按最新倒序）
  assert.equal(body.aiHistory?.length, 2);
  assert.equal(body.aiHistory?.[0]?.eventTriggered, true, '最新一条事件避险应排在首位');
  assert.equal(body.aiHistory?.[0]?.portfolioRiskMultiplier, 0.72);
  assert.equal(body.aiHistory?.[1]?.portfolioRiskMultiplier, 0.9);

  // 5) 执行拆解校验
  assert.equal(body.executionBreakdown?.urgentMarketOrders, 2);
  assert.equal(body.executionBreakdown?.urgentMarketNotionalUsd, 240);
  assert.equal(body.executionBreakdown?.driftCappedCount, 3);
  assert.equal(body.executionBreakdown?.skippedOpenCount, 1);
  assert.equal(body.executionBreakdown?.partialFillCount, 2);
  assert.equal(body.executionBreakdown?.makerFullCount, 14);

  // 6) 现持 vs 目标偏离校验（按绝对偏离额降序）
  assert.ok((body.positionDeviations?.length ?? 0) >= 5);
  const xrpDev = body.positionDeviations?.find((d) => d.symbol === 'XRPUSDT');
  const solDev = body.positionDeviations?.find((d) => d.symbol === 'SOLUSDT');
  const btcDev = body.positionDeviations?.find((d) => d.symbol === 'BTCUSDT');
  const adaDev = body.positionDeviations?.find((d) => d.symbol === 'ADAUSDT');
  assert.equal(xrpDev?.status, 'missing');
  assert.equal(xrpDev?.deviationUsd, 450);
  assert.equal(solDev?.status, 'underweight');
  assert.equal(solDev?.deviationUsd, -200);
  assert.equal(btcDev?.status, 'aligned');
  assert.equal(btcDev?.deviationUsd, -10);
  assert.equal(adaDev?.status, 'extra');
  assert.equal(adaDev?.deviationUsd, 120);
  assert.ok(
    (body.positionDeviations?.[0]?.absDeviationUsd ?? 0) >=
      (body.positionDeviations?.[1]?.absDeviationUsd ?? 0),
    'positionDeviations 必须按绝对偏离金额降序排列',
  );
});

test('Stage 2B /sniper-state：btcContext.bias4h + lessons/黑名单/watchNotes + contextMemory 水位 + tokenStats + pendingEntries 三距百分比', async () => {
  const modelId = seedModel('workbuddy/deepseek-v4.1-flash', 'DS4.1 Flash');
  const bot = traders.create({
    name: 'sniper-cockpit-full',
    exchangeAccountId: null,
    aiModelId: modelId,
    strategyId: null,
    cycleIntervalMinutes: 60,
    initialEquity: 500,
    paperStartingBalance: 500,
    dryRun: true,
    mode: 'momentum_sniper',
  });
  await app.inject({
    method: 'PATCH',
    url: `/api/traders/${bot.id}`,
    headers: auth(),
    payload: { sniperAiConfirm: { enabled: true } },
  });

  const nowMs = Date.now();
  const sState = createEmptySniperState(nowMs);
  sState.lastBtcContext = {
    price: 92_400,
    chg15mPct: 0.42,
    chg1hPct: 1.15,
    bias4h: 'B',
    bias1h: 'B',
    bias15m: 'M',
    tapeAlert: 'none',
  };
  sState.lessons = ['高费率操纵币严禁追突破', 'BTC 4H 逆风时限价单必须留足回踩空间'];
  sState.excludedSymbols = ['RIVERUSDT', 'ICNTUSDT'];
  sState.watchNotes = {
    SUIUSDT: {
      symbol: 'SUIUSDT',
      side: 'long',
      note: '突破 2.15 放量再追，跌破 2.02 作废',
      price: 2.1,
      atMs: nowMs - 10 * 60_000, // 10m ago -> 剩余 20m = 1200s 冷却
      action: 'wait',
      triggerPrice: 2.15,
      triggerSide: 'above',
      invalidatePrice: 2.02,
    },
    DOGEUSDT: {
      symbol: 'DOGEUSDT',
      side: 'short',
      note: '盘口卖压不足暂缓',
      price: 0.18,
      atMs: nowMs - 40 * 60_000, // 40m ago -> 冷却已归 0
      action: 'reject',
    },
  };
  sState.pendingPlans = {
    SOLUSDT: {
      symbol: 'SOLUSDT',
      side: 'long',
      limitPrice: 100,
      qty: 2,
      tp1Qty: 0.9,
      leverage: 5,
      initialSl: 96,
      bePlusSl: 100.15,
      tp1Price: 106,
      shelf2Trigger: 109,
      tp2Price: 112,
      initialRiskUsd: 8.5,
      radarScore: 86,
      atr1hPct: 2.2,
      basisPct: 0.04,
      top20Imb: 0.28,
      thesis: 'SOL 回踩 15m 突破平台挂多',
      placedAtMs: nowMs - 15 * 60_000,
      maxWaitMinutes: 120,
    },
    AVAXUSDT: {
      symbol: 'AVAXUSDT',
      side: 'short',
      limitPrice: 20,
      qty: 10,
      tp1Qty: 4.5,
      leverage: 4,
      initialSl: 21,
      bePlusSl: 19.97,
      tp1Price: 18.8,
      shelf2Trigger: 18.2,
      tp2Price: 17.5,
      initialRiskUsd: 10.5,
      radarScore: 82,
      atr1hPct: 2.6,
      basisPct: -0.02,
      top20Imb: -0.31,
      thesis: 'AVAX 反抽阻力位挂空',
      placedAtMs: nowMs - 20 * 60_000,
      maxWaitMinutes: 120,
    },
  };
  writeSniperState(bot.id, sState);

  // 写入持久化上下文窗口（验证 measureSniperContextChars / SNIPER_CONTEXT_MAX_CHARS）
  const sCtx = createEmptySniperContext(nowMs);
  sCtx.compactedSummary = '历史 12 轮压缩摘要';
  sCtx.compactedTurnCount = 12;
  sCtx.lastCompactedAtMs = nowMs - 7_200_000;
  sCtx.totalWakeups = 27;
  sCtx.messages = [
    { role: 'user', content: 'A'.repeat(1200) },
    { role: 'assistant', content: 'B'.repeat(800) },
    { role: 'user', content: 'C'.repeat(600) },
    { role: 'assistant', content: 'D'.repeat(400) },
  ];
  writeSniperContext(bot.id, sCtx);
  const expectedChars = measureSniperContextChars(sCtx);
  assert.equal(expectedChars, 3000);

  // 写入 2 条决策 Token 账单（1 条 24h 内，1 条 48h 前）
  const idOld = decisions.log({
    traderId: bot.id,
    cycleNumber: 1,
    systemPrompt: 's',
    userPrompt: 'u',
    cotTrace: 'c',
    decisions: [],
    rawResponse: '',
    executionLog: [],
    candidateSymbols: [],
    success: true,
    error: null,
    aiLatencyMs: 1200,
    promptTokens: 20_000,
    completionTokens: 1_000,
    cachedTokens: 10_000,
    reasoningTokens: 0,
  });
  getDb().run(
    'UPDATE decision_records SET timestamp = ? WHERE id = ?',
    new Date(nowMs - 48 * 3_600_000).toISOString(),
    idOld,
  );
  decisions.log({
    traderId: bot.id,
    cycleNumber: 2,
    systemPrompt: 's',
    userPrompt: 'u',
    cotTrace: 'c',
    decisions: [],
    rawResponse: '',
    executionLog: [],
    candidateSymbols: [],
    success: true,
    error: null,
    aiLatencyMs: 900,
    promptTokens: 10_000,
    completionTokens: 500,
    cachedTokens: 9_000,
    reasoningTokens: 0,
  });

  // 插入 2 笔 pending 挂单（1 多 SOLUSDT、1 空 AVAXUSDT）
  positions.insert({
    traderId: bot.id,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 100,
    leverage: 5,
    marginUsed: 40,
    liquidationPrice: 80,
    stopLoss: 96,
    takeProfit: 106,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'SOL limit long',
    status: 'pending',
    entryOrderId: 'L-SOL-1',
  });
  positions.insert({
    traderId: bot.id,
    symbol: 'AVAXUSDT',
    side: 'short',
    quantity: 10,
    entryPrice: 20,
    leverage: 4,
    marginUsed: 50,
    liquidationPrice: 25,
    stopLoss: 21,
    takeProfit: 18.8,
    stopOrderId: null,
    tpOrderId: null,
    openReasoning: 'AVAX limit short',
    status: 'pending',
    entryOrderId: 'L-AVAX-1',
  });

  // 注入共享脉冲实时价（0 REST 权重）：SOL mark=102（距限价 100 = 1.96%，距 TP1 106 = +3.92%，距 SL 96 = +5.88%）
  // AVAX mark=19.6（距限价 20 = 2.04%，距 TP1 18.8 = +4.08%，距 SL 21 = +7.14%）
  const pulse = getSharedMarketPulse();
  const origGetFreshPrice = pulse.getFreshPrice.bind(pulse);
  pulse.getFreshPrice = (symbol: string) => {
    if (symbol === 'SOLUSDT') return 102;
    if (symbol === 'AVAXUSDT') return 19.6;
    return null;
  };
  try {
    const res = await app.inject({
      method: 'GET',
      url: `/api/traders/${bot.id}/sniper-state`,
      headers: auth(),
    });
    assert.equal(res.statusCode, 200, res.payload);
    const body = res.json() as SniperOverview;

    // 1) btcContext.bias4h
    assert.equal(body.btcContext?.bias4h, 'B');
    assert.equal(body.btcContext?.bias1h, 'B');
    assert.equal(body.btcContext?.bias15m, 'M');

    // 2) lessons / excludedSymbols / watchNotes
    assert.deepEqual(body.lessons, sState.lessons);
    assert.deepEqual(body.excludedSymbols, ['RIVERUSDT', 'ICNTUSDT']);
    assert.equal(body.watchNotes?.length, 2);
    const suiWatch = body.watchNotes?.[0];
    const dogeWatch = body.watchNotes?.[1];
    assert.equal(suiWatch?.symbol, 'SUIUSDT');
    assert.equal(suiWatch?.triggerPrice, 2.15);
    assert.equal(suiWatch?.triggerSide, 'above');
    assert.equal(suiWatch?.invalidatePrice, 2.02);
    assert.ok(
      (suiWatch?.cooldownRemainingSec ?? 0) > 1100 && (suiWatch?.cooldownRemainingSec ?? 0) <= 1205,
      `SUI 10m 前写入的观察剩余冷却应接近 1200s，实际 ${suiWatch?.cooldownRemainingSec}`,
    );
    assert.equal(dogeWatch?.symbol, 'DOGEUSDT');
    assert.equal(dogeWatch?.cooldownRemainingSec, 0, '40m 前的观察冷却必须已归 0');

    // 3) contextMemory 字符水位
    assert.equal(body.contextMemory?.activeChars, 3000);
    assert.equal(body.contextMemory?.maxChars, SNIPER_CONTEXT_MAX_CHARS);
    assert.equal(body.contextMemory?.activeMessages, 4);
    assert.equal(body.contextMemory?.maxMessages, SNIPER_CONTEXT_MAX_MESSAGES);
    assert.equal(body.contextMemory?.compactedTurnCount, 12);
    assert.equal(body.contextMemory?.totalWakeups, 27);
    assert.equal(body.contextMemory?.lastCompactedAtMs, sCtx.lastCompactedAtMs);

    // 4) tokenStats（24h 与累计）
    assert.equal(body.tokenStats?.last24h.promptTokens, 10_000);
    assert.equal(body.tokenStats?.last24h.cachedTokens, 9_000);
    assert.equal(body.tokenStats?.last24h.hitRatePct, 90);
    assert.ok((body.tokenStats?.last24h.costUsd ?? 0) > 0, '24h costUsd 应按模型单价正确估算');
    assert.equal(body.tokenStats?.total.promptTokens, 30_000);
    assert.equal(body.tokenStats?.total.cachedTokens, 19_000);
    assert.equal(body.tokenStats?.total.hitRatePct, 63.3);
    assert.ok((body.tokenStats?.total.costUsd ?? 0) > (body.tokenStats?.last24h.costUsd ?? 0));

    // 5) pendingEntries 距离百分比（多空双向校验）
    const solPending = body.pendingEntries.find((p) => p.symbol === 'SOLUSDT');
    const avaxPending = body.pendingEntries.find((p) => p.symbol === 'AVAXUSDT');
    assert.ok(solPending && avaxPending);
    assert.equal(solPending!.distToFillPct, 1.96);
    assert.equal(solPending!.distToTp1Pct, 3.92);
    assert.equal(solPending!.distToSlPct, 5.88);
    assert.equal(avaxPending!.distToFillPct, 2.04);
    assert.equal(avaxPending!.distToTp1Pct, 4.08);
    assert.equal(avaxPending!.distToSlPct, 7.14);
  } finally {
    pulse.getFreshPrice = origGetFreshPrice;
  }
});
