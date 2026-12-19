/**
 * `managed/engine.ts` 定向单元测试：
 *   1. 工具描述引导常规轮次单轮直接调用 `finalize`（不强制先调 `plan`）、精简输出长度约束
 *   2. 保留 `additionalProperties: false` 与既有 `update_thesis` / `next_check_in_minutes` 护栏文案
 *   3. 无需 `get_klines` 时单轮直调 `finalize`（并行 `update_notes`）1 次往返完成
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { initDb } from '../db/index.js';
import { aiModels, traders } from '../store/repositories.js';
import { MANAGED_AGENT_TOOLS, runManagedAgenticLoop } from './engine.js';
import { managedNotesStore } from './notes.js';

initDb(':memory:');

function createTestTraderId(): number {
  const model = aiModels.create({
    label: 'engine-test-model',
    provider: 'openai',
    model: 'gpt-test',
    apiKeyEnc: '',
    baseUrl: 'https://example.invalid/v1',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 0,
  });
  return traders.create({
    name: 'engine-direct-finalize-bot',
    mode: 'ai_managed',
    dryRun: true,
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    paperStartingBalance: 100,
  }).id;
}

test('engine tools: 单轮直调 finalize 与简洁输出约束就位，且保留既有护栏文案', () => {
  const planTool = MANAGED_AGENT_TOOLS.find((t) => t.name === 'plan')!;
  const finalizeTool = MANAGED_AGENT_TOOLS.find((t) => t.name === 'finalize')!;
  const updateThesisTool = MANAGED_AGENT_TOOLS.find((t) => t.name === 'update_thesis')!;

  assert.match(planTool.description, /不强制单独先调 plan/);
  assert.match(finalizeTool.description, /单轮直接调用 finalize/);
  assert.match(finalizeTool.description, /≤40字/);
  assert.match(finalizeTool.description, /≤120字/);

  const props = (
    finalizeTool.parameters as {
      properties: {
        summary: { description: string };
        next_check_in_minutes: { description: string };
        decisions: { items: { properties: { reasoning: { description: string } } } };
      };
    }
  ).properties;
  assert.match(props.summary.description, /≤120字/);
  assert.match(props.decisions.items.properties.reasoning.description, /≤40字/);
  assert.match(props.next_check_in_minutes.description, /仅存在普通未成交限价挂单时请保持默认 15 分钟节拍/);
  assert.match(updateThesisTool.description, /严禁提前.*尚未成交/);
});

test('engine loop: 常规轮次不调 plan 直接单轮 finalize(+update_notes) 1 次往返完结', async () => {
  const traderId = createTestTraderId();
  let calls = 0;
  const res = await runManagedAgenticLoop({
    traderId,
    baseMessages: [{ role: 'user', content: 'snapshot' }],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
    model: {
      async chat() {
        calls += 1;
        return {
          text: '',
          toolCalls: [
            {
              id: 'fin_direct',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '偏震荡观望。',
                decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 70, reasoning: '未放量破位先观察。' }],
              }),
            },
            {
              id: 'note_parallel',
              name: 'update_notes',
              arguments: JSON.stringify({
                op: 'upsert',
                symbol: 'SOLUSDT',
                note: '等突破前高',
                trigger_condition: '15m 收破 155 且量比 >= 1.8x',
                bias: 'long',
                confidence: 72,
              }),
            },
          ],
          latencyMs: 50,
          usage: { promptTokens: 400, completionTokens: 60 },
        };
      },
    },
  });

  assert.equal(calls, 1, '直调 finalize 应仅 1 次 LLM 往返');
  assert.equal(res.usedFinalizeTool, true);
  assert.deepEqual(res.stageTrace, ['note:SOLUSDT', 'finalize(1)']);
  assert.equal(managedNotesStore.getNote(traderId, 'SOLUSDT')?.triggerCondition, '15m 收破 155 且量比 >= 1.8x');
});
