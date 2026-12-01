/**
 * Track 1 三段式引擎（`managed/engine.ts`）协议缺陷修复专项单测：
 *   - Fix 1: 多轮工具循环原样保留 `reasoningContent`、`thinkingBlocks` 与 `toolCalls[*].thoughtSignature`
 *   - Fix 4: 工具参数畸形 JSON 绝不静默变 `{}`，回传清晰报错 JSON 供模型自纠；轮次耗尽才走 `fallback_hold_wait`
 *   - Fix 4: 5 个工具定义所有 `type: 'object'` 均具备 `additionalProperties: false`，且 `gemini.toGeminiSchema` 彻底剥离
 *   - Fix 5: 末轮保持完整 5 工具稳定前缀，仅通过定向 `toolChoice: { type: 'function', name: 'finalize' }` 强制拍板
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { closeDb, getDb, initDb } from '../db/index.js';
import * as gemini from '../llm/gemini.js';
import type { ChatMessage, ToolChoice } from '../llm/types.js';
import { MANAGED_AGENT_TOOLS, runManagedAgenticLoop, safeParseArgs } from './engine.js';

let workDir: string;

before(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'aq-engine-proto-'));
  initDb(path.join(workDir, 'proto.sqlite'));
});

after(() => {
  closeDb();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDb();
  for (const table of ['managed_theses', 'managed_notes']) {
    db.run(`DELETE FROM ${table}`);
  }
});

test('★★★ Fix 4：safeParseArgs 对空串/语法错误/非对象（数组/原始值/null）显式返回 ok:false，绝不静默变 {}', () => {
  assert.deepEqual(safeParseArgs('{"a":1}'), { ok: true, args: { a: 1 } });

  for (const bad of ['', '   ', '{"summary":', '[1,2,3]', 'null', '"hello"', '42']) {
    const parsed = safeParseArgs(bad);
    assert.equal(parsed.ok, false, `非法参数 ${JSON.stringify(bad)} 必须返回 ok:false`);
    if (!parsed.ok) {
      assert.ok(parsed.error.length > 0);
    }
  }
});

test('★★★ Fix 4：finalize / plan / update_notes 参数畸形 JSON 回传报错 JSON 让模型自纠重调，绝不静默空拍板', async () => {
  const seenToolErrors: Array<{ toolName?: string; content: string }> = [];
  let turn = 0;

  const res = await runManagedAgenticLoop({
    traderId: 101,
    maxRounds: 4,
    baseMessages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'market data' },
    ],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
    model: {
      async chat(msgs) {
        turn += 1;
        for (const m of msgs) {
          if (m.role === 'tool' && m.content.includes('参数不是合法 JSON 对象')) {
            seenToolErrors.push({ toolName: m.toolName, content: m.content });
          }
        }
        if (turn === 1) {
          // 第 1 轮：plan 吐出截断 JSON，update_notes 吐出数组而非对象
          return {
            text: '',
            toolCalls: [
              { id: 'c_bad_plan', name: 'plan', arguments: '{"market_regime":"多头' },
              { id: 'c_bad_note', name: 'update_notes', arguments: '["not","an","object"]' },
            ],
            latencyMs: 10,
            usage: { promptTokens: 100, completionTokens: 20 },
          };
        }
        if (turn === 2) {
          // 第 2 轮：finalize 吐出畸形 JSON —— 绝不可静默当成 {} 结束并丢弃开仓计划！
          return {
            text: '',
            toolCalls: [
              { id: 'c_bad_fin', name: 'finalize', arguments: '{"summary":"开多SOL","decisions":[{"symbol":"SOLUSDT"' },
            ],
            latencyMs: 10,
            usage: { promptTokens: 120, completionTokens: 25 },
          };
        }
        // 第 3 轮：模型收到纠错消息后修正 JSON 重新调用 finalize 成功
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_good_fin',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '已修正 JSON，确认做多 SOLUSDT',
                decisions: [
                  {
                    symbol: 'SOLUSDT',
                    action: 'open_long',
                    leverage: 3,
                    position_size_usd: 200,
                    stop_loss: 142,
                    take_profit: 168,
                    confidence: 82,
                    reasoning: '突破确认',
                  },
                ],
              }),
            },
          ],
          latencyMs: 10,
          usage: { promptTokens: 140, completionTokens: 30 },
        };
      },
    },
  });

  assert.equal(turn, 3, '畸形 finalize 不得提前终止循环，必须给模型下一轮自纠机会');
  assert.equal(res.usedFinalizeTool, true);
  assert.match(res.text, /"symbol":"SOLUSDT","action":"open_long"/);
  assert.ok(seenToolErrors.some((e) => e.toolName === 'plan'));
  assert.ok(seenToolErrors.some((e) => e.toolName === 'update_notes'));
  assert.ok(seenToolErrors.some((e) => e.toolName === 'finalize'));
  for (const err of seenToolErrors) {
    const parsed = JSON.parse(err.content) as { ok: boolean; error: string };
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /参数不是合法 JSON 对象.*请修正 JSON 语法后重新调用该工具/);
  }
});

test('★★★ Fix 4：轮次耗尽仍持续吐畸形 finalize JSON 时才走 fallback_hold_wait 安全兜底', async () => {
  let turn = 0;
  const res = await runManagedAgenticLoop({
    traderId: 102,
    maxRounds: 2,
    baseMessages: [{ role: 'user', content: 'go' }],
    openPositions: [],
    candidateSymbols: ['BTCUSDT'],
    model: {
      async chat() {
        turn += 1;
        return {
          text: '',
          toolCalls: [{ id: `bad_${turn}`, name: 'finalize', arguments: '{broken_json' }],
          latencyMs: 5,
          usage: { promptTokens: 50, completionTokens: 10 },
        };
      },
    },
  });

  assert.equal(turn, 2);
  assert.equal(res.usedFinalizeTool, false);
  assert.ok(res.stageTrace.includes('fallback_hold_wait'));
  assert.match(res.text, /"symbol":"BTCUSDT","action":"wait"/);
});

test('★★★ Fix 4：5 个工具的所有 type:object 参数均带 additionalProperties:false，且 Gemini 转换后彻底剥离', () => {
  assert.equal(MANAGED_AGENT_TOOLS.length, 5);

  const objectNodes: string[] = [];
  const checkStrictObjects = (node: unknown, pathLabel: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => checkStrictObjects(item, `${pathLabel}[${i}]`));
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec['type'] === 'object') {
      objectNodes.push(pathLabel);
      assert.equal(
        rec['additionalProperties'],
        false,
        `★ ${pathLabel} 必须设置 additionalProperties: false`,
      );
    }
    for (const [k, v] of Object.entries(rec)) {
      checkStrictObjects(v, `${pathLabel}.${k}`);
    }
  };

  for (const tool of MANAGED_AGENT_TOOLS) {
    checkStrictObjects(tool.parameters, tool.name);
  }
  // plan(+2 nested) + update_notes + update_thesis + get_klines + finalize(+1 nested) = 8 object schemas
  assert.equal(objectNodes.length, 8);

  // 经 Gemini buildBody 转换后，任意层级均不得残留 additionalProperties
  const gBody = gemini.buildBody([{ role: 'user', content: 'hi' }], {
    tools: MANAGED_AGENT_TOOLS,
    toolChoice: { type: 'function', name: 'finalize' },
  });
  const assertNoAdditionalProperties = (node: unknown, pathLabel: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => assertNoAdditionalProperties(item, `${pathLabel}[${i}]`));
      return;
    }
    const rec = node as Record<string, unknown>;
    assert.equal('additionalProperties' in rec, false, `★ Gemini schema ${pathLabel} 不得残留 additionalProperties`);
    for (const [k, v] of Object.entries(rec)) {
      assertNoAdditionalProperties(v, `${pathLabel}.${k}`);
    }
  };
  assertNoAdditionalProperties(gBody['tools'], 'gemini.tools');
  assert.deepEqual(gBody['toolConfig'], {
    functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['finalize'] },
  });
});

test('★★★ Fix 1 & Fix 5：多轮工具循环原样保留 reasoningContent、thinkingBlocks 与 thoughtSignature，且末轮保持 5 工具 + 定向 toolChoice', async () => {
  const capturedHistories: ChatMessage[][] = [];
  const capturedChoices: Array<ToolChoice | undefined> = [];
  const capturedToolCounts: number[] = [];
  let turn = 0;

  const thinkingSample = [{ type: 'thinking', thinking: '内部推理链', signature: 'sig_anth_1' }];
  const res = await runManagedAgenticLoop({
    traderId: 103,
    maxRounds: 2,
    baseMessages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'start' },
    ],
    openPositions: [],
    candidateSymbols: ['ETHUSDT'],
    model: {
      async chat(msgs, opts) {
        turn += 1;
        capturedHistories.push(msgs.map((m) => ({ ...m })));
        capturedChoices.push(opts?.toolChoice);
        capturedToolCounts.push(opts?.tools?.length ?? 0);
        if (turn === 1) {
          return {
            text: '',
            reasoningContent: 'DeepSeek 思考链路内容',
            thinkingBlocks: thinkingSample,
            toolCalls: [
              {
                id: 'fc_1',
                name: 'plan',
                arguments: JSON.stringify({ market_regime: '横盘观望' }),
                thoughtSignature: 'sig_gemini_1',
              },
            ],
            latencyMs: 5,
            usage: { promptTokens: 200, completionTokens: 40 },
          };
        }
        return {
          text: '',
          toolCalls: [
            {
              id: 'fc_2',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '观望 ETH',
                decisions: [{ symbol: 'ETHUSDT', action: 'wait', confidence: 70, reasoning: '无信号' }],
              }),
            },
          ],
          latencyMs: 5,
          usage: { promptTokens: 220, completionTokens: 50 },
        };
      },
    },
  });

  assert.equal(res.usedFinalizeTool, true);
  assert.deepEqual(capturedToolCounts, [5, 5], '末轮保持完整 5 工具以保护前缀缓存');
  assert.deepEqual(capturedChoices, ['auto', { type: 'function', name: 'finalize' }]);

  const round2Messages = capturedHistories[1]!;
  const asstMsg = round2Messages.find((m) => m.role === 'assistant');
  assert.ok(asstMsg, '第 2 轮必须包含第 1 轮的 assistant 消息');
  assert.equal(asstMsg.reasoningContent, 'DeepSeek 思考链路内容');
  assert.deepEqual(asstMsg.thinkingBlocks, thinkingSample);
  assert.equal(asstMsg.toolCalls?.[0]?.thoughtSignature, 'sig_gemini_1');
});
