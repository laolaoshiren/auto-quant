/**
 * `ai_native` 延迟真相复盘、周期性统计反思（真实临时 SQLite 校验 5 样本门槛/12 条上限/3 反例退休）
 * 与 OpenAI SFT / GRPO RL JSONL 轨迹导出离线单元测试。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import type { AiTrajectoryView } from '@aq/shared';

import { closeDb, getDb, initDb } from '../db/index.js';
import type { ManagedChatModel } from '../managed/engine.js';
import { agentMemory } from '../store/agentStore.js';
import {
  aiPlaybookRules,
  aiSkippedOutcomes,
  PLAYBOOK_MAX_ACTIVE_RULES,
} from '../store/aiNativeStore.js';
import { aiModels, traders, trades } from '../store/repositories.js';
import {
  buildPlaybookAttributionStats,
  classifyDelayedCounterfactualVerdict,
  formatTrajectoriesAsJsonl,
  formatTrajectoryJsonlLine,
  runDelayedCounterfactualReview,
  runPlaybookReflection,
  shouldRunPlaybookReflection,
  type AttributionCounterfactualInput,
  type AttributionSkippedInput,
  type AttributionTradeInput,
} from './reflection.js';
import { AI_NATIVE_TOOL_SPECS, defaultQueryTrackRecord } from './tools.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'aq-ainative-reflection-'));
const dbFile = path.join(workDir, 'test.sqlite');
let traderId = 0;

function seedTrade(overrides: {
  symbol?: string;
  side?: 'long' | 'short';
  netPnl?: number;
  pnl?: number;
  fee?: number;
  closeReason?: string;
  playbook?: 'trend_breakout' | 'range_reversion' | 'independent_alpha' | null;
  closedAt?: string;
}): number {
  const closedAt = overrides.closedAt ?? '2026-12-07T02:00:00.000Z';
  const entryFee = (overrides.fee ?? 0.2) / 2;
  const exitFee = (overrides.fee ?? 0.2) / 2;
  const net = overrides.netPnl ?? 2;
  const gross = overrides.pnl ?? net + entryFee + exitFee;
  return trades.insert({
    traderId,
    symbol: overrides.symbol ?? 'SOLUSDT',
    side: overrides.side ?? 'long',
    quantity: 1,
    entryPrice: 145,
    exitPrice: 145 + gross,
    leverage: 5,
    grossPnl: gross,
    entryFee,
    exitFee,
    fundingFee: 0,
    closeReason: (overrides.closeReason ?? 'stop_loss') as 'stop_loss',
    source: 'bot',
    openedAt: '2026-12-07T00:00:00.000Z',
    closedAt,
    playbook: overrides.playbook ?? 'trend_breakout',
  }).id;
}

before(() => {
  initDb(dbFile);
});

beforeEach(() => {
  const db = getDb();
  db.exec(`
    DELETE FROM ai_trajectories;
    DELETE FROM ai_skipped_outcomes;
    DELETE FROM ai_playbook_revisions;
    DELETE FROM ai_playbook_rules;
    DELETE FROM agent_memory;
    DELETE FROM trade_counterfactuals;
    DELETE FROM trades;
    DELETE FROM traders;
    DELETE FROM ai_models;
  `);

  const model = aiModels.create({
    provider: 'deepseek',
    label: 'test-model',
    model: 'deepseek-chat',
    baseUrl: 'https://example.invalid',
    apiKeyEnc: '',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 120,
    maxRetries: 1,
  });
  traderId = traders.create({
    name: 'ai-native-reflect-paper',
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    paperStartingBalance: 100,
    mode: 'ai_native',
  }).id;
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/*  1. Delayed Counterfactual Review                                           */
/* -------------------------------------------------------------------------- */

test('classifyDelayedCounterfactualVerdict distinguishes all 5 outcomes accurately', () => {
  assert.equal(
    classifyDelayedCounterfactualVerdict({
      closeReason: 'stop_loss',
      netPnl: -3,
      counterfactual: { price4h: 95, price12h: 92, delta4hPct: -2.1, delta12hPct: -4.8, verdict: 'saved_loss' },
    }),
    'dodged_loss',
  );
  assert.equal(
    classifyDelayedCounterfactualVerdict({
      closeReason: 'stop_loss',
      netPnl: -3,
      counterfactual: { price4h: 103, price12h: 106, delta4hPct: 2.0, delta12hPct: 5.0, verdict: 'cut_winner' },
    }),
    'premature_stop',
  );
  assert.equal(
    classifyDelayedCounterfactualVerdict({
      closeReason: 'model_decision',
      netPnl: 1.5,
      counterfactual: { price4h: 104, price12h: 108, delta4hPct: 3.0, delta12hPct: 6.5, verdict: 'cut_winner' },
    }),
    'premature_exit',
  );
  assert.equal(
    classifyDelayedCounterfactualVerdict({
      closeReason: 'take_profit',
      netPnl: 6,
      counterfactual: { price4h: 101, price12h: 99, delta4hPct: 0.5, delta12hPct: -1.8, verdict: 'saved_loss' },
    }),
    'optimal_capture',
  );
  assert.equal(
    classifyDelayedCounterfactualVerdict({
      closeReason: 'stop_loss',
      netPnl: -1.5,
      counterfactual: { price4h: 100.1, price12h: 99.8, delta4hPct: 0.1, delta12hPct: -0.2, verdict: 'neutral' },
    }),
    'neutral_exit',
  );
});

test('runDelayedCounterfactualReview supports deterministic fallback, LLM update, and verifiedByCf=1 persistence', async () => {
  const trade1 = seedTrade({ symbol: 'SOLUSDT', netPnl: -2.5, closeReason: 'stop_loss' });
  // 1) No model supplied -> deterministic insert with verified_by_cf = 1
  const detRes = await runDelayedCounterfactualReview(
    {},
    {
      traderId,
      tradeId: trade1,
      symbol: 'SOLUSDT',
      side: 'long',
      entryPrice: 150,
      exitPrice: 147.5,
      netPnl: -2.5,
      closeReason: 'stop_loss',
      playbook: 'trend_breakout',
      regime: 'range_neutral',
      counterfactual: {
        price4h: 144,
        price12h: 141,
        delta4hPct: -2.37,
        delta12hPct: -4.41,
        verdict: 'saved_loss',
      },
    },
  );
  assert.equal(detRes.ok, true);
  assert.equal(detRes.usedLlm, false);
  assert.equal(detRes.action, 'inserted');
  assert.equal(detRes.cfVerdict, 'dodged_loss');
  const row1 = agentMemory.getByTradeId(trade1)!;
  assert.equal(row1.verifiedByCf, true);
  assert.equal(row1.cfVerdict, 'dodged_loss');
  assert.ok(row1.lesson.includes('有效躲坑'));

  // 2) Existing immediate review row -> LLM upgrades it with verified_by_cf = 1
  const trade2 = seedTrade({ symbol: 'ETHUSDT', netPnl: -3.2, closeReason: 'stop_loss' });
  agentMemory.insert({
    traderId,
    tradeId: trade2,
    symbol: 'ETHUSDT',
    closeReason: 'stop_loss',
    netPnl: -3.2,
    lesson: '初步复盘：触发止损',
    tags: ['初复盘'],
  });
  const llmRes = await runDelayedCounterfactualReview(
    {
      model: {
        async complete() {
          return {
            text: JSON.stringify({
              lesson: 'ETH 在 15m 支撑上方被插针扫损后 +12h 反拉 +4.2%，止损贴近噪音区。',
              tags: ['止损过紧', '插针'],
            }),
          };
        },
      },
    },
    {
      traderId,
      tradeId: trade2,
      symbol: 'ETHUSDT',
      side: 'long',
      entryPrice: 3200,
      exitPrice: 3168,
      netPnl: -3.2,
      closeReason: 'stop_loss',
      counterfactual: {
        price4h: 3240,
        price12h: 3301,
        delta4hPct: 2.27,
        delta12hPct: 4.2,
        verdict: 'cut_winner',
      },
    },
  );
  assert.equal(llmRes.ok, true);
  assert.equal(llmRes.usedLlm, true);
  assert.equal(llmRes.action, 'updated');
  assert.equal(llmRes.cfVerdict, 'premature_stop');
  const row2 = agentMemory.getByTradeId(trade2)!;
  assert.equal(row2.verifiedByCf, true);
  assert.equal(row2.cfVerdict, 'premature_stop');
  assert.ok(row2.lesson.includes('插针扫损'));

  // 3) LLM throws -> graceful deterministic fallback, never throws
  const trade3 = seedTrade({ symbol: 'BTCUSDT', netPnl: 4.0, closeReason: 'model_decision' });
  const failRes = await runDelayedCounterfactualReview(
    {
      model: {
        async complete() {
          throw new Error('gateway 503');
        },
      },
    },
    {
      traderId,
      tradeId: trade3,
      symbol: 'BTCUSDT',
      side: 'long',
      entryPrice: 88_000,
      exitPrice: 88_400,
      netPnl: 4.0,
      closeReason: 'model_decision',
      counterfactual: {
        price4h: 90_200,
        price12h: 91_500,
        delta4hPct: 2.04,
        delta12hPct: 3.51,
        verdict: 'cut_winner',
      },
    },
  );
  assert.equal(failRes.ok, true);
  assert.equal(failRes.usedLlm, false);
  assert.equal(failRes.cfVerdict, 'premature_exit');
  assert.ok(failRes.error?.includes('gateway 503'));
  assert.equal(agentMemory.getByTradeId(trade3)?.verifiedByCf, true);
});

test('defaultQueryTrackRecord prioritizes verifiedByCf=true lessons ahead of newer unverified ones', () => {
  const tOld = seedTrade({ symbol: 'SOLUSDT', netPnl: -2, playbook: 'independent_alpha' });
  const tNew = seedTrade({ symbol: 'SOLUSDT', netPnl: 5, playbook: 'independent_alpha' });
  agentMemory.insert({
    traderId,
    tradeId: tOld,
    symbol: 'SOLUSDT',
    closeReason: 'stop_loss',
    netPnl: -2,
    lesson: '已核验真相教训',
    tags: ['independent_alpha'],
    verifiedByCf: true,
    cfVerdict: 'dodged_loss',
  });
  agentMemory.insert({
    traderId,
    tradeId: tNew,
    symbol: 'SOLUSDT',
    closeReason: 'take_profit',
    netPnl: 5,
    lesson: '未核验最新初复盘',
    tags: ['independent_alpha'],
    verifiedByCf: false,
  });
  aiSkippedOutcomes.insertBatch([
    {
      traderId,
      symbol: 'SOLUSDT',
      intendedSide: 'short',
      playbook: 'independent_alpha',
      refPrice: 150,
      reason: '强势不逆势空',
      createdAt: '2026-12-07T01:00:00.000Z',
    },
  ]);

  const stats = defaultQueryTrackRecord(
    traderId,
    { playbook: 'independent_alpha', days: 30 },
    Date.parse('2026-12-07T04:00:00.000Z'),
  );
  assert.equal(stats.count, 2);
  assert.equal(stats.winRatePct, 50);
  assert.equal(stats.lessons.length, 2);
  assert.equal(stats.lessons[0]!.verifiedByCf, true);
  assert.equal(stats.lessons[0]!.tradeId, tOld);
  assert.equal(stats.skippedOutcomes.summary.total, 1);
});

/* -------------------------------------------------------------------------- */
/*  2. Playbook Reflection Trigger, Attribution & 5-Sample Gate                */
/* -------------------------------------------------------------------------- */

test('shouldRunPlaybookReflection checks 10-trade and 72h+1-trade thresholds', () => {
  assert.equal(shouldRunPlaybookReflection({ closedTradesSinceLast: 0, hoursSinceLast: 0 }), false);
  assert.equal(shouldRunPlaybookReflection({ closedTradesSinceLast: 0, hoursSinceLast: 120 }), false);
  assert.equal(shouldRunPlaybookReflection({ closedTradesSinceLast: 9, hoursSinceLast: 71.9 }), false);
  assert.equal(shouldRunPlaybookReflection({ closedTradesSinceLast: 10, hoursSinceLast: 1 }), true);
  assert.equal(shouldRunPlaybookReflection({ closedTradesSinceLast: 1, hoursSinceLast: 72 }), true);
  assert.equal(shouldRunPlaybookReflection({ closedTradesSinceLast: Number.NaN, hoursSinceLast: 100 }), false);
});

test('buildPlaybookAttributionStats aggregates deterministically by playbook x regime x side', () => {
  const sampleTrades: AttributionTradeInput[] = [
    { id: 1, symbol: 'SOLUSDT', side: 'long', pnl: 6.2, fee: 0.2, netPnl: 6, playbook: 'trend_breakout', regime: 'bull', realizedR: 3 },
    { id: 2, symbol: 'ETHUSDT', side: 'long', pnl: 4.2, fee: 0.2, netPnl: 4, playbook: 'trend_breakout', regime: 'bull', realizedR: 2 },
    { id: 3, symbol: 'BTCUSDT', side: 'long', pnl: -1.8, fee: 0.2, netPnl: -2, playbook: 'trend_breakout', regime: 'bull', initialRiskUsd: 2 },
    { id: 4, symbol: 'AAVEUSDT', side: 'short', pnl: -2.8, fee: 0.2, netPnl: -3, playbook: 'range_reversion', regime: 'chop', realizedR: -1.5 },
  ];
  const sampleCf: AttributionCounterfactualInput[] = [
    { tradeId: 1, verdict: 'saved_loss', delta4hPct: -1, delta12hPct: -2 },
    { tradeId: 3, verdict: 'saved_loss', delta4hPct: -2, delta12hPct: -3.5 },
    { tradeId: 4, verdict: 'cut_winner', delta4hPct: 2, delta12hPct: 4 },
  ];
  const sampleSkipped: AttributionSkippedInput[] = [
    { intendedSide: 'long', playbook: 'trend_breakout', regime: 'bull', verdict: 'dodged_loss', delta4hPct: -2, delta12hPct: -3 },
    { intendedSide: 'long', playbook: 'trend_breakout', regime: 'bull', verdict: 'missed_winner', delta4hPct: 3, delta12hPct: 5 },
  ];

  const report = buildPlaybookAttributionStats(sampleTrades, sampleCf, sampleSkipped);
  assert.equal(report.totalTrades, 4);
  assert.equal(report.overall.wins, 2);
  assert.equal(report.overall.losses, 2);
  assert.equal(report.overall.winRatePct, 50);
  assert.equal(report.overall.totalNetPnlUsd, 5);
  assert.equal(report.overall.profitFactor, 2); // 10 / 5
  assert.equal(report.overall.avgR, 0.625); // (3 + 2 - 1 - 1.5) / 4
  assert.equal(report.overall.cfDodgeRatePct, 66.67);
  assert.equal(report.overall.skippedMissRatePct, 50);

  const tb = report.buckets.find((b) => b.key === 'trend_breakout|bull|long')!;
  assert.equal(tb.count, 3);
  assert.equal(tb.winRatePct, 66.67);
  assert.equal(tb.profitFactor, 5); // 10 / 2
  assert.equal(tb.cfDodgeRatePct, 100); // 2/2 saved_loss
  assert.equal(tb.skippedMissRatePct, 50); // 1/2 missed
  assert.deepEqual(tb.tradeIds, [1, 2, 3]);
});

test('runPlaybookReflection enforces 5-sample gate, max 12 active rules, and 3-counterexample auto-retire in SQLite', async () => {
  const model: ManagedChatModel = {
    async chat(_msgs, options) {
      assert.equal(options?.tools?.length, 1);
      assert.equal(options?.tools?.[0]?.name, 'update_playbook');
      return {
        text: '尝试沉淀两条规则：一条 4 样本（应被拒），一条 6 样本（应通过）。',
        latencyMs: 30,
        usage: { promptTokens: 400, completionTokens: 120, reasoningTokens: 20 },
        toolCalls: [
          {
            id: 'r_low',
            name: 'update_playbook',
            arguments: JSON.stringify({
              action: 'upsert',
              ruleKey: 'low_sample_noise',
              title: '低样本规则',
              condition: 'chop',
              guidance: '不做',
              sampleCount: 4,
              evidenceTradeIds: [1, 2, 3, 4],
            }),
          },
          {
            id: 'r_ok',
            name: 'update_playbook',
            arguments: JSON.stringify({
              action: 'upsert',
              ruleKey: 'bull_breakout_hold',
              title: '多头趋势突破用追踪止盈',
              condition: 'BTC 强趋势 + 放量突破 + 负费率',
              guidance: '设置 takeProfit: null 交由追踪止损持有',
              sampleCount: 6,
              evidenceTradeIds: [1, 2, 3, 4, 5, 6],
            }),
          },
        ],
      };
    },
  };

  const res = await runPlaybookReflection(
    { model, now: () => Date.parse('2026-12-07T04:00:00.000Z') },
    {
      traderId,
      trades: [],
      counterfactuals: [],
      skippedOutcomes: [],
      activeRules: [],
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0]!.code, 'insufficient_samples');
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0]!.ruleKey, 'bull_breakout_hold');
  assert.equal(aiPlaybookRules.getByKey(traderId, 'low_sample_noise'), null);
  assert.equal(aiPlaybookRules.getByKey(traderId, 'bull_breakout_hold')?.version, 1);

  // Fill up to 12 active rules and verify 13th is rejected via reflection
  for (let i = 1; i < PLAYBOOK_MAX_ACTIVE_RULES; i += 1) {
    const u = aiPlaybookRules.upsert({
      traderId,
      ruleKey: `fill_rule_${i}`,
      title: `规则 ${i}`,
      conditionText: '条件',
      guidanceText: '指引',
      sampleCount: 5,
    });
    assert.equal(u.ok, true);
  }
  assert.equal(aiPlaybookRules.listActive(traderId).length, 12);

  const modelCap: ManagedChatModel = {
    async chat() {
      return {
        text: '测试上限与3反例退休',
        latencyMs: 10,
        usage: { promptTokens: 50, completionTokens: 20 },
        toolCalls: [
          {
            id: 'c13',
            name: 'update_playbook',
            arguments: JSON.stringify({
              action: 'upsert',
              ruleKey: 'overflow_13',
              title: '超限规则',
              condition: 'cond',
              guidance: 'guide',
              sampleCount: 8,
            }),
          },
          { id: 'ce1', name: 'update_playbook', arguments: JSON.stringify({ action: 'record_counterexample', ruleKey: 'bull_breakout_hold', reason: '反例1' }) },
          { id: 'ce2', name: 'update_playbook', arguments: JSON.stringify({ action: 'record_counterexample', ruleKey: 'bull_breakout_hold', reason: '反例2' }) },
          { id: 'ce3', name: 'update_playbook', arguments: JSON.stringify({ action: 'record_counterexample', ruleKey: 'bull_breakout_hold', reason: '反例3' }) },
        ],
      };
    },
  };
  const res2 = await runPlaybookReflection(
    { model: modelCap },
    { traderId, trades: [], counterfactuals: [], skippedOutcomes: [], activeRules: aiPlaybookRules.listActive(traderId) },
  );
  assert.equal(res2.rejected[0]!.code, 'max_active_rules');
  const retired = aiPlaybookRules.getByKey(traderId, 'bull_breakout_hold')!;
  assert.equal(retired.status, 'retired');
  assert.equal(retired.counterexamples, 3);
  assert.equal(retired.effectiveWeight, 0.25);

  // Model throwing never escapes runPlaybookReflection
  const errRes = await runPlaybookReflection(
    {
      model: {
        async chat() {
          throw new Error('llm offline');
        },
      },
    },
    { traderId, trades: [], counterfactuals: [], skippedOutcomes: [], activeRules: [] },
  );
  assert.equal(errRes.ok, false);
  assert.ok(errRes.error?.includes('llm offline'));
});

/* -------------------------------------------------------------------------- */
/*  3. JSONL Trajectory Formatter (`openai_sft` & `rl_reward`)                 */
/* -------------------------------------------------------------------------- */

test('formatTrajectoriesAsJsonl emits valid single-line NDJSON for openai_sft and rl_reward', () => {
  assert.equal(formatTrajectoriesAsJsonl([], undefined, 'openai_sft'), '');

  const row: AiTrajectoryView = {
    id: 101,
    traderId: 23,
    decisionRecordId: 501,
    cycleNumber: 12,
    modelId: 'deepseek-v4.1-flash',
    regime: 'bull_momentum',
    briefJson: JSON.stringify({ timeUtc8: '12-07 12:00', note: '含换行\n测试' }),
    toolTrace: [
      {
        round: 1,
        callId: 'c1',
        toolName: 'scan_market',
        args: { preset: 'rs_strong', limit: 5 },
        resultSummary: '{"ok":true,"items":[{"s":"SOLUSDT"}]}',
        ok: true,
        cached: false,
        durationMs: 12,
      },
      {
        round: 2,
        callId: 'c2',
        toolName: 'calc_trade_plan',
        args: { symbol: 'SOLUSDT', side: 'long', stopLoss: 145, riskPct: 3 },
        resultSummary: '{"ok":true,"quantity":0.5,"seatbeltPass":true}',
        ok: true,
        cached: false,
        durationMs: 18,
      },
    ],
    reasoning: 'SOL 独立走强，\n无固定止盈追踪吃趋势。',
    decisions: [
      {
        symbol: 'SOLUSDT',
        action: 'open_long',
        leverage: 5,
        positionSizeUsd: 75,
        stopLoss: 145,
        takeProfit: null,
        confidence: 80,
        riskUsd: 3,
        reducePercent: null,
        reduceQuantity: null,
        reasoning: 'RS 强势',
        setupScore: null,
        setupScoreBasis: '',
        playbook: 'independent_alpha',
        adjustments: [],
      },
    ],
    riskVerdicts: [{ symbol: 'SOLUSDT', action: 'open_long', approved: true }],
    promptTokens: 1200,
    completionTokens: 300,
    reasoningTokens: 80,
    cachedTokens: 900,
    costUsd: 0.0004,
    latencyMs: 2400,
    toolCallCount: 2,
    roundsUsed: 2,
    createdAt: '2026-12-07T04:00:00.000Z',
  };

  const rewardCtx = {
    netPnl: 6.45,
    realizedR: 2.15,
    cfDelta4hPct: -1.2,
    cfDelta12hPct: -2.8,
    cfVerdict: 'optimal_capture',
    skippedOutcomes: [
      {
        symbol: 'AAVEUSDT',
        intendedSide: 'long' as const,
        playbook: 'range_reversion' as const,
        delta4hPct: -1.8,
        delta12hPct: -3.2,
        verdict: 'dodged_loss',
      },
    ],
  };

  const sftText = formatTrajectoriesAsJsonl([row, { ...row, id: 102 }], new Map([[101, rewardCtx]]), 'openai_sft');
  const sftLines = sftText.split('\n');
  assert.equal(sftLines.length, 2);

  const sft0 = JSON.parse(sftLines[0]!) as {
    messages: Array<{ role: string; tool_calls?: Array<{ function: { name: string } }> }>;
    tools: unknown[];
    metadata: { traderId: number; model: string; regime: string; playbooks: string[]; createdAt: string };
    reward: { netPnl: number; realizedR: number; cfDelta4hPct: number; cfDelta12hPct: number; cfVerdict: string; skippedOutcomes: unknown[] };
  };
  assert.equal(sft0.tools.length, AI_NATIVE_TOOL_SPECS.length);
  assert.equal(sft0.messages[0]!.role, 'system');
  assert.equal(sft0.messages[1]!.role, 'user');
  // Auto-synthesizes trailing `finalize` call when toolTrace didn't include it
  const hasFinalize = sft0.messages.some((m) =>
    m.tool_calls?.some((tc) => tc.function.name === 'finalize'),
  );
  assert.equal(hasFinalize, true);
  assert.equal(sft0.metadata.traderId, 23);
  assert.equal(sft0.metadata.model, 'deepseek-v4.1-flash');
  assert.equal(sft0.metadata.regime, 'bull_momentum');
  assert.deepEqual(sft0.metadata.playbooks, ['independent_alpha']);
  assert.equal(sft0.reward.netPnl, 6.45);
  assert.equal(sft0.reward.realizedR, 2.15);
  assert.equal(sft0.reward.cfDelta4hPct, -1.2);
  assert.equal(sft0.reward.cfDelta12hPct, -2.8);
  assert.equal(sft0.reward.cfVerdict, 'optimal_capture');
  assert.equal(sft0.reward.skippedOutcomes.length, 1);

  // `rl_reward` format with prompt separation & scalar GRPO score
  const rlLine = formatTrajectoryJsonlLine(row, rewardCtx, 'rl_reward');
  assert.equal(rlLine.includes('\n'), false);
  const rl = JSON.parse(rlLine) as {
    format: string;
    prompt: unknown[];
    messages: unknown[];
    tools: unknown[];
    reward: { score: number; components: Record<string, number> };
  };
  assert.equal(rl.format, 'rl_reward');
  assert.equal(rl.prompt.length, 2);
  assert.equal(rl.tools.length, 15);
  assert.equal(rl.reward.score, 2.55); // 2.15 + 0.25 + 0.15
  assert.equal(rl.reward.components.realizedR, 2.15);
  assert.equal(rl.reward.components.cfBonus, 0.25);
  assert.equal(rl.reward.components.skippedCalibration, 0.15);

  // `messagesSnapshot` override preserves reasoning_content & thought_signature
  const snapLine = formatTrajectoryJsonlLine(
    row,
    {
      ...rewardCtx,
      messagesSnapshot: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '{}' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: 'r1-trace',
          toolCalls: [{ id: 'x1', name: 'finalize', arguments: '{}', thoughtSignature: 'gem_sig' }],
        },
        { role: 'tool', toolCallId: 'x1', toolName: 'finalize', content: '{"ok":true}' },
      ],
    },
    'openai_sft',
  );
  const snap = JSON.parse(snapLine) as {
    messages: Array<{ reasoning_content?: string; tool_calls?: Array<{ thought_signature?: string }> }>;
  };
  assert.equal(snap.messages[2]!.reasoning_content, 'r1-trace');
  assert.equal(snap.messages[2]!.tool_calls?.[0]?.thought_signature, 'gem_sig');
});
