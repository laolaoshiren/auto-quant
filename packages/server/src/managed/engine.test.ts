/**
 * `managed/engine.ts` 定向单元测试：
 *   1. 工具描述引导常规轮次单轮直接调用 `finalize`（不强制先调 `plan`）、精简输出长度约束
 *   2. 保留 `additionalProperties: false` 与既有 `update_thesis` / `next_check_in_minutes` 护栏文案
 *   3. 无需 `get_klines` 时单轮直调 `finalize`（并行 `update_notes`）1 次往返完成
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { initDb } from '../db/index.js';
import { LlmError } from '../llm/errors.js';
import type { ChatMessage } from '../llm/types.js';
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

test('engine loop: Turn 1 非法 tool arguments 在重放消息中兜底为 "{}" 且 toolCallId 1:1 对齐', async () => {
  const traderId = createTestTraderId();
  let calls = 0;
  let capturedTurn2Messages: ChatMessage[] = [];
  const res = await runManagedAgenticLoop({
    traderId,
    baseMessages: [{ role: 'user', content: 'snapshot' }],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
    model: {
      async chat(messages) {
        calls += 1;
        if (calls === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'dup_id', name: 'update_notes', arguments: '{broken' }],
            latencyMs: 30,
            usage: { promptTokens: 200, completionTokens: 20 },
          };
        }
        capturedTurn2Messages = messages.map((m) => ({ ...m }));
        return {
          text: '',
          toolCalls: [
            {
              id: 'fin_ok',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '观望。',
                decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 65, reasoning: '观望' }],
              }),
            },
          ],
          latencyMs: 30,
          usage: { promptTokens: 250, completionTokens: 25 },
        };
      },
    },
  });

  assert.equal(calls, 2);
  assert.equal(res.usedFinalizeTool, true);
  const assistantMsg = capturedTurn2Messages.find((m) => m.role === 'assistant');
  const toolMsg = capturedTurn2Messages.find((m) => m.role === 'tool');
  assert.equal(assistantMsg?.toolCalls?.[0]?.arguments, '{}');
  assert.equal(assistantMsg?.toolCalls?.[0]?.id, toolMsg?.toolCallId);
  assert.match(toolMsg?.content ?? '', /参数不是合法 JSON 对象/);
});

test('engine loop: Turn 2 触发上游 HTTP 400 (400001) 自动单次重置上下文直达 finalize，二次 400 直接抛出', async () => {
  const traderId = createTestTraderId();
  let calls = 0;
  let recoveryMessages: ChatMessage[] = [];
  let recoveryChoice: unknown;
  const stageEvents: string[] = [];

  const res = await runManagedAgenticLoop({
    traderId,
    baseMessages: [{ role: 'user', content: 'clean-base-snapshot' }],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
    onStageEvent: (stage) => stageEvents.push(stage),
    model: {
      async chat(messages, options) {
        calls += 1;
        if (calls === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'n1',
                name: 'update_notes',
                arguments: JSON.stringify({
                  op: 'upsert',
                  symbol: 'SOLUSDT',
                  note: '等待回踩确认',
                  trigger_condition: '15m 缩量回踩 150 止跌且量比 >= 1.5x',
                  bias: 'long',
                  confidence: 70,
                }),
              },
            ],
            latencyMs: 20,
            usage: { promptTokens: 100, completionTokens: 20 },
          };
        }
        if (calls === 2) {
          throw new LlmError('WorkBuddy 400001', 400, 'custom', false, undefined, { kind: 'bad_request' });
        }
        recoveryMessages = messages.map((m) => ({ ...m }));
        recoveryChoice = options?.toolChoice;
        return {
          text: '',
          toolCalls: [
            {
              id: 'fin_rec',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '恢复完成。',
                decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 70, reasoning: '待回踩' }],
              }),
            },
          ],
          latencyMs: 25,
          usage: { promptTokens: 150, completionTokens: 30 },
        };
      },
    },
  });

  assert.equal(calls, 3);
  assert.equal(res.usedFinalizeTool, true);
  assert.equal(recoveryChoice, 'auto');
  assert.equal(recoveryMessages.some((m) => m.role === 'assistant' || m.role === 'tool'), false);
  assert.equal(recoveryMessages[0]?.content, 'clean-base-snapshot');
  assert.match(recoveryMessages[1]?.content ?? '', /note:SOLUSDT/);
  assert.ok(res.stageTrace.includes('replay_400_reset'));
  assert.ok(stageEvents.includes('recovery'));

  // 连续两次 400（含重置后）必须直接抛出，不无限循环
  let failCalls = 0;
  await assert.rejects(
    () =>
      runManagedAgenticLoop({
        traderId,
        baseMessages: [{ role: 'user', content: 'base' }],
        openPositions: [],
        candidateSymbols: ['SOLUSDT'],
        model: {
          async chat() {
            failCalls += 1;
            if (failCalls === 1) {
              return {
                text: '',
                toolCalls: [{ id: 'p1', name: 'plan', arguments: '{"market_regime":"震荡"}' }],
                latencyMs: 10,
                usage: { promptTokens: 10, completionTokens: 10 },
              };
            }
            throw new LlmError('WorkBuddy 400001', 400, 'custom', false, undefined, { kind: 'bad_request' });
          },
        },
      }),
    /WorkBuddy 400001/,
  );
  assert.equal(failCalls, 3);
});
