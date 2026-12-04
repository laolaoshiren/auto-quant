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
import { parseDecisionResponse } from '../strategy/parser.js';
import { aiModels, traders as traderStore } from '../store/repositories.js';
import {
  detectFinalizeSplitBrain,
  MANAGED_AGENT_TOOLS,
  normalizeFinalizePayload,
  runManagedAgenticLoop,
  safeParseArgs,
} from './engine.js';
import { managedNotesStore } from './notes.js';
import { managedThesisStore } from './thesis.js';

function createProtoTrader(name: string) {
  const model = aiModels.create({
    label: `proto-m-${name}`,
    provider: 'openai',
    model: 'gpt-test',
    apiKeyEnc: '',
    baseUrl: 'https://example.invalid/v1',
    temperature: 0.2,
    maxTokens: 4096,
    timeoutSeconds: 60,
    maxRetries: 0,
  });
  return traderStore.create({
    name,
    mode: 'ai_managed',
    dryRun: false,
    exchangeAccountId: null,
    aiModelId: model.id,
    strategyId: null,
    cycleIntervalMinutes: 15,
    initialEquity: 100,
    paperStartingBalance: 100,
  });
}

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
  for (const table of ['managed_theses', 'managed_notes', 'traders', 'ai_models']) {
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

test('★★★ 线上回归（#746 ETHUSDT）：finalize 摘要声明市价开仓但 decisions 漏提交时自动自检纠偏，且不误伤条件观望/保留挂单', async () => {
  // 1) 正向命中：完整复现 #746（summary 明确写市价空 50% 底仓 + SL/TP，但 decisions 仅含 OPUSDT hold）
  const hit746 = detectFinalizeSplitBrain({
    summary:
      '唯一可执行机会为 ETH：15m 放量 95.7M 实体下破 1685-1690 平台、下方弱支撑仅占 3%＝硬护栏空间通过，市价空 50% 底仓（风险约 1.3% 净值），SL 1687.5、TP 1656（约 2.1:1），剩余 50% 等 15m 放量二次破 1674.2 补入。',
    normalizedDecisions: [{ symbol: 'OPUSDT', action: 'hold' }],
    droppedInvalidCount: 0,
  });
  assert.ok(hit746 && hit746.includes('summary 声明了本轮具体开仓执行'), `应拦截 #746 分裂提交，实际=${hit746}`);

  // 2) 正向命中：畸形 action 被丢弃
  const hitInvalid = detectFinalizeSplitBrain({
    summary: '常规评估完成。',
    normalizedDecisions: [{ symbol: 'OPUSDT', action: 'hold' }],
    droppedInvalidCount: 1,
  });
  assert.ok(hitInvalid && hitInvalid.includes('缺少合法 symbol 或 action'));

  // 3) 负向不误伤：已有待成交限价挂单保留（#711）+ 条件式观望（等/仅在/若）+ 已包含实际 open_short
  assert.equal(
    detectFinalizeSplitBrain({
      summary: '挂单：BTWUSDT 限价多 @2.252 继续保留（SL 2.185 / TP 2.400），其余观望。',
      normalizedDecisions: [{ symbol: 'BTWUSDT', action: 'wait' }],
      droppedInvalidCount: 0,
    }),
    null,
    '保留已有挂单的描述不得误触发自检拦截',
  );
  assert.equal(
    detectFinalizeSplitBrain({
      summary: 'PIEVERSE 低量破位不追，等放量二次收破 2.892 再市价空，SL 2.945、TP 2.850。',
      normalizedDecisions: [{ symbol: 'PIEVERSEUSDT', action: 'wait' }],
      droppedInvalidCount: 0,
    }),
    null,
    '“等...再市价空”条件式观望不得误触发自检拦截',
  );
  assert.equal(
    detectFinalizeSplitBrain({
      summary: '唯一可执行机会为 ETH，市价空 50% 底仓，SL 1687.5、TP 1656。',
      normalizedDecisions: [{ symbol: 'ETHUSDT', action: 'open_short' }],
      droppedInvalidCount: 0,
    }),
    null,
    'decisions 已含可执行 open_short 时正常放行',
  );

  // 4) 端到端闭环：第 1 轮 finalize 漏交 ETHUSDT open_short → 引擎回传 ok:false 自检报错 → 第 2 轮补齐提交成功
  let turn = 0;
  let sawSelfCheckError = false;
  const res = await runManagedAgenticLoop({
    traderId: 21,
    maxRounds: 4,
    baseMessages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'start' },
    ],
    openPositions: [],
    candidateSymbols: ['ETHUSDT'],
    model: {
      async chat(msgs) {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'fin_bad',
                name: 'finalize',
                arguments: JSON.stringify({
                  summary: '唯一可执行机会为 ETH：放量下破平台，市价空 50% 底仓，SL 1687.5、TP 1656。',
                  decisions: [],
                }),
              },
            ],
            latencyMs: 5,
            usage: { promptTokens: 200, completionTokens: 60 },
          };
        }
        const toolErr = msgs.find((m) => m.role === 'tool' && String(m.content).includes('自检拦截'));
        sawSelfCheckError = Boolean(toolErr);
        return {
          text: '',
          toolCalls: [
            {
              id: 'fin_ok',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '唯一可执行机会为 ETH：放量下破平台，市价空 50% 底仓，SL 1687.5、TP 1656。',
                decisions: [
                  {
                    symbol: 'ETHUSDT',
                    action: 'open_short',
                    entry_type: 'market',
                    leverage: 10,
                    position_size_usd: 100,
                    stop_loss: 1687.5,
                    take_profit: 1656,
                    confidence: 68,
                    reasoning: '放量实体下破平台市价空 50% 底仓',
                  },
                ],
              }),
            },
          ],
          latencyMs: 5,
          usage: { promptTokens: 240, completionTokens: 90 },
        };
      },
    },
  });

  assert.equal(turn, 2, '应在 1 次纠偏后顺利完成提交');
  assert.equal(sawSelfCheckError, true, '必须将自检拦截原因通过 role:tool 交回模型修正');
  assert.equal(res.usedFinalizeTool, true);
  assert.ok(res.stageTrace.includes('finalize_self_check_retry'));
  assert.match(res.text, /"symbol":"ETHUSDT","action":"open_short"/);

  // 实盘 #5764 回归：summary 出现避坑/复盘警示语（“市价追空＝ZEC/TAG 教训的镜像（目标空间 < 止损）”）绝不误拦
  const falsePos = detectFinalizeSplitBrain({
    summary:
      '全市场处于脉冲末端，此时市价追空＝ZEC/TAG 教训的镜像（目标空间 < 止损），赔率不合格，全员 wait 观望。',
    normalizedDecisions: [{ symbol: 'ARIAUSDT', action: 'wait' }],
    droppedInvalidCount: 0,
  });
  assert.equal(falsePos, null, '避坑警示语（市价追空/教训/目标空间<止损）不得触发自检误拦');
});

test('★★★ #153 P0 #2：finalize 末轮或重试耗尽含畸形/非法 action 时绝不静默丢弃并回填 hold/wait，须保留进 rejected 审计', async () => {
  // 1) normalizeFinalizePayload 不得把非法 action 丢弃并回填 wait
  const norm = normalizeFinalizePayload(
    {
      summary: '提交非法动作',
      decisions: [{ symbol: 'ETHUSDT', action: 'bogus_fly', reasoning: '尝试非法枚举' }],
    },
    [],
    ['ETHUSDT'],
  );
  assert.equal(norm.droppedInvalidCount, 1);
  assert.ok(!norm.normalizedDecisions.some((d) => d['action'] === 'wait' && d['symbol'] === 'ETHUSDT'));

  const parsed = parseDecisionResponse(norm.text, {
    candidateSymbols: new Set(['ETHUSDT']),
    openPositions: new Map(),
  });
  assert.equal(parsed.decisions.length, 0);
  assert.ok(
    parsed.rejected.some((r) => r.symbol === 'ETHUSDT' && r.action === 'bogus_fly'),
    '非法 action 必须经下游解析器进 rejected 审计而非静默变 wait',
  );

  // 2) 末轮 finalize 提交非法 action 时，runManagedAgenticLoop 仍保留该项供 rejected 记录，绝不伪装成 hold/wait
  const res = await runManagedAgenticLoop({
    traderId: 201,
    maxRounds: 2,
    baseMessages: [{ role: 'user', content: 'go' }],
    openPositions: [],
    candidateSymbols: ['ETHUSDT'],
    model: {
      async chat() {
        return {
          text: '',
          toolCalls: [
            {
              id: 'fin_1',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '提交测试',
                decisions: [{ symbol: 'ETHUSDT', action: 'hallucinated_action', reasoning: '坏动作' }],
              }),
            },
          ],
          latencyMs: 5,
          usage: { promptTokens: 50, completionTokens: 20 },
        };
      },
    },
  });
  assert.equal(res.usedFinalizeTool, true);
  const finalParsed = parseDecisionResponse(res.text, {
    candidateSymbols: new Set(['ETHUSDT']),
    openPositions: new Map(),
  });
  assert.ok(
    finalParsed.rejected.some((r) => r.symbol === 'ETHUSDT' && r.action === 'hallucinated_action'),
  );
});

test('★★★ #153 P1 #3：同轮并调 get_klines + finalize 时拒绝同轮盲拍 finalize，必须先看 K 线后再下一轮 finalize', async () => {
  let turn = 0;
  let klineFetched = 0;
  let sawDeferErr = false;

  const res = await runManagedAgenticLoop({
    traderId: 202,
    maxRounds: 4,
    baseMessages: [{ role: 'user', content: 'go' }],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
    getKlines: async () => {
      klineFetched += 1;
      return [
        {
          openTime: 1,
          closeTime: 2,
          open: 100,
          high: 104,
          low: 99,
          close: 103,
          volume: 100,
          quoteVolume: 10300,
          trades: 10,
          takerBuyBase: 70,
          takerBuyQuote: 7200,
        },
      ];
    },
    model: {
      async chat(msgs) {
        turn += 1;
        if (turn === 1) {
          // 同一轮并行返回 get_klines 与 finalize → 引擎必须执行 get_klines 但拒绝同轮 finalize
          return {
            text: '',
            toolCalls: [
              { id: 'gk_1', name: 'get_klines', arguments: JSON.stringify({ symbol: 'DOGEUSDT', timeframe: '15m' }) },
              {
                id: 'fin_same',
                name: 'finalize',
                arguments: JSON.stringify({
                  summary: '还没看狗币K线就先拍板',
                  decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 70, reasoning: '观望' }],
                }),
              },
            ],
            latencyMs: 5,
            usage: { promptTokens: 100, completionTokens: 30 },
          };
        }
        sawDeferErr = msgs.some(
          (m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('尚未审阅刚刚拉取的新 K 线'),
        );
        return {
          text: '',
          toolCalls: [
            {
              id: 'fin_next',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '已审阅 DOGE 15m K 线后提交',
                decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 72, reasoning: '已看K线确认' }],
              }),
            },
          ],
          latencyMs: 5,
          usage: { promptTokens: 120, completionTokens: 25 },
        };
      },
    },
  });

  assert.equal(turn, 2);
  assert.equal(klineFetched, 1);
  assert.equal(sawDeferErr, true);
  assert.ok(res.stageTrace.includes('finalize_deferred_for_klines'));
  assert.equal(res.usedFinalizeTool, true);
});

test('★★★ #153 P2 #1/#2/#5：反例与暂存论点延迟至 finalize 成功提交（失败兜底不脏写）；Lv5 无 1m 时放行补查；直出 fenced/裸数组容错', async () => {
  const trader = createProtoTrader('p2-engine');
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  managedNotesStore.upsertNote({
    traderId: trader.id,
    symbol: 'SOLUSDT',
    note: '原多头假设',
    triggerCondition: '突破 155',
    bias: 'long',
    confidence: 80,
    nowMs: now,
  });

  // 1) 轮次耗尽走 fallback_hold_wait 时，暂存的 counterexample 与 stagedThesisUpdates 都绝不能污染 SQLite
  const failedRes = await runManagedAgenticLoop({
    traderId: trader.id,
    maxRounds: 2,
    baseMessages: [{ role: 'user', content: 'start' }],
    openPositions: [
      {
        id: 1,
        traderId: trader.id,
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.01,
        entryPrice: 95_000,
        markPrice: 95_500,
        leverage: 5,
        liquidationPrice: 80_000,
        unrealizedPnl: 5,
        unrealizedPnlPercent: 2.6,
        peakPnlPercent: 2.6,
        marginUsed: 190,
        notional: 955,
        stopLoss: 93_000,
        takeProfit: 102_000,
        openedAt: new Date(now).toISOString(),
        openReasoning: 'test',
      },
    ],
    candidateSymbols: ['SOLUSDT'],
    model: {
      async chat() {
        return {
          text: '',
          toolCalls: [
            { id: 'ce1', name: 'update_notes', arguments: JSON.stringify({ op: 'counterexample', symbol: 'SOLUSDT', reason: '假突破' }) },
            { id: 'th1', name: 'update_thesis', arguments: JSON.stringify({ symbol: 'BTCUSDT', invalidation: '不生效的失败论点' }) },
          ],
          latencyMs: 5,
          usage: { promptTokens: 50, completionTokens: 20 },
        };
      },
    },
    nowMs: now,
  });
  assert.equal(failedRes.usedFinalizeTool, false);
  assert.equal(managedNotesStore.getNote(trader.id, 'SOLUSDT')?.counterexamples, 0, '未通过 finalize 时不得提前写入反例');
  assert.equal(managedThesisStore.getActive(trader.id, 'BTCUSDT'), null, 'fallback_hold_wait 不得脏写 stagedThesisUpdates');
  assert.equal(failedRes.pendingThesisUpdates.size, 0);

  // 2) Lv5 压缩（档案含 4h/15m 但无 1m）应放行 get_klines(1m)，仍拦截已提供的 15m，且最终 finalize 才写入 1 次反例（重试不双计）
  const lv5UserPrompt = [
    '# 深度展开标的（共 1 个：持仓 + AI500 Top 精选）',
    '## SOLUSDT — AI500 **80/100**',
    '[4h ×6] t(UTC+8),O,H,L,C,V,tb%',
    '12-01 08:00,150,152,149,151,1M,60%',
    '[15m ×6] t(UTC+8),O,H,L,C,V,tb%',
    '12-02 11:45,151,152,150,151.5,200K,58%',
  ].join('\n');
  let fetch1mCount = 0;
  let fetch15mCount = 0;
  let t2 = 0;
  const okRes = await runManagedAgenticLoop({
    traderId: trader.id,
    maxRounds: 4,
    expandedSymbols: ['SOLUSDT'],
    baseMessages: [{ role: 'user', content: lv5UserPrompt }],
    openPositions: [],
    candidateSymbols: ['SOLUSDT'],
    getKlines: async (_sym, tf) => {
      if (tf === '1m') fetch1mCount += 1;
      if (tf === '15m') fetch15mCount += 1;
      return [
        {
          openTime: 1,
          closeTime: 2,
          open: 151,
          high: 152,
          low: 150.5,
          close: 151.8,
          volume: 100,
          quoteVolume: 15180,
          trades: 10,
          takerBuyBase: 60,
          takerBuyQuote: 9100,
        },
      ];
    },
    model: {
      async chat() {
        t2 += 1;
        if (t2 === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'k15', name: 'get_klines', arguments: JSON.stringify({ symbol: 'SOLUSDT', timeframe: '15m' }) },
              { id: 'k1m', name: 'get_klines', arguments: JSON.stringify({ symbol: 'SOLUSDT', timeframe: '1m' }) },
              { id: 'ce_a', name: 'update_notes', arguments: JSON.stringify({ op: 'counterexample', symbol: 'SOLUSDT', reason: '跌破150' }) },
            ],
            latencyMs: 5,
            usage: { promptTokens: 50, completionTokens: 20 },
          };
        }
        return {
          text: '',
          toolCalls: [
            { id: 'ce_dup', name: 'update_notes', arguments: JSON.stringify({ op: 'counterexample', symbol: 'SOLUSDT', reason: '重发防重复' }) },
            {
              id: 'fin_ok',
              name: 'finalize',
              arguments: JSON.stringify({
                summary: '确认观望',
                decisions: [{ symbol: 'SOLUSDT', action: 'wait', confidence: 70, reasoning: '观望' }],
              }),
            },
          ],
          latencyMs: 5,
          usage: { promptTokens: 60, completionTokens: 20 },
        };
      },
    },
    nowMs: now,
  });
  assert.equal(okRes.usedFinalizeTool, true);
  assert.equal(fetch15mCount, 0, 'Lv5 已有 15m 应拦截重复拉取');
  assert.equal(fetch1mCount, 1, 'Lv5 压缩省略 1m 时必须允许补查 1m K 线');
  assert.equal(managedNotesStore.getNote(trader.id, 'SOLUSDT')?.counterexamples, 1, 'finalize 接受后提交且同轮重调不得双计');

  // 3) direct_decision 容错 fenced JSON 裸数组并正确抽取出 mutatingSymbols + pendingThesisPlans
  const directRes = await runManagedAgenticLoop({
    traderId: trader.id,
    maxRounds: 2,
    baseMessages: [{ role: 'user', content: 'go' }],
    openPositions: [
      {
        id: 2,
        traderId: trader.id,
        symbol: 'BTCUSDT',
        side: 'long',
        quantity: 0.01,
        entryPrice: 95_000,
        markPrice: 96_000,
        leverage: 5,
        liquidationPrice: 80_000,
        unrealizedPnl: 10,
        unrealizedPnlPercent: 5.2,
        peakPnlPercent: 5.2,
        marginUsed: 190,
        notional: 960,
        stopLoss: 94_000,
        takeProfit: 102_000,
        openedAt: new Date(now).toISOString(),
        openReasoning: 'test',
      },
    ],
    candidateSymbols: ['ETHUSDT'],
    model: {
      async chat() {
        return {
          text: [
            '<decision>',
            '```json',
            JSON.stringify([
              { symbol: 'BTCUSDT', action: 'close_long', confidence: 85, reasoning: '主动止盈' },
              {
                symbol: 'ETHUSDT',
                action: 'open_long',
                leverage: 5,
                position_size_usd: 100,
                stop_loss: 3200,
                take_profit: 3600,
                confidence: 82,
                time_stop_hours: 18,
                reasoning: '回踩确认做多',
              },
            ]),
            '```',
            '</decision>',
          ].join('\n'),
          latencyMs: 5,
          usage: { promptTokens: 40, completionTokens: 20 },
        };
      },
    },
    nowMs: now,
  });
  assert.equal(directRes.stageTrace.at(-1), 'direct_decision');
  assert.equal(directRes.pendingThesisPlans.get('ETHUSDT')?.timeStopHours, 18);
});
