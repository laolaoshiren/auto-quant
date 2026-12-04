/**
 * Track 1 LLM 协议层 6 项缺陷修复的专项单元测试：
 *   1. OpenAI 兼容 `reasoning_content` 与 Anthropic `thinking`/`redacted_thinking` 多轮原样回传
 *   2. Gemini 并行同名工具合并与按序绑定、`thoughtSignature` 保留、请求头 `x-goog-api-key` 与 SSE 流式+降级
 *   3. Anthropic Prompt Caching（≤4 断点）、SSE 流式解析+降级、`normalizeUsage` 全供应商口径对齐（严格区分 null vs 0）
 *   4. 定向对象 `toolChoice` 三家方言映射与 `client.ts` 400 自动降级为 `'required'`
 *   5. `client.ts` 协议降级（reasoning_effort / stream / object toolChoice）不消耗 `maxRetries` 配额（含 `maxRetries=0` 场景与绝不死循环）
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import * as anthropic from './anthropic.js';
import { LlmClient } from './client.js';
import { LlmError } from './errors.js';
import * as gemini from './gemini.js';
import * as openai from './openaiCompatible.js';
import {
  hasAnthropicStreamOutputDelta,
  hasGeminiStreamOutputDelta,
  mergeAnthropicStreamChunks,
  mergeGeminiStreamChunks,
} from './stream.js';
import { normalizeUsage, type ChatMessage, type ToolSpec } from './types.js';

const SAMPLE_TOOLS: readonly ToolSpec[] = [
  {
    name: 'plan',
    description: '声明交易计划',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { market_regime: { type: 'string' } },
      required: ['market_regime'],
    },
  },
  {
    name: 'update_notes',
    description: '更新观察笔记',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { op: { type: 'string' }, symbol: { type: 'string' } },
      required: ['op', 'symbol'],
    },
  },
  {
    name: 'finalize',
    description: '最终拍板',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    },
  },
];

function countCacheControls(node: unknown): number {
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + countCacheControls(item), 0);
  const rec = node as Record<string, unknown>;
  let count = 'cache_control' in rec ? 1 : 0;
  for (const val of Object.values(rec)) count += countCacheControls(val);
  return count;
}

/* -------------------------------------------------------------------------- */
/*  Fix 1: reasoning_content & Anthropic thinking blocks                       */
/* -------------------------------------------------------------------------- */

test('★★★ Fix 1 (OpenAI/DeepSeek)：parseResponse 提取 reasoning_content，buildBody 在带 tool_calls 时原样回传', () => {
  const parsed = openai.parseResponse(
    'deepseek',
    {
      model: 'deepseek-reasoner',
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            reasoning_content: '先查 SOLUSDT 与 ETHUSDT 15m 结构再做决定。',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'plan', arguments: '{"market_regime":"震荡"}' } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 50, prompt_cache_hit_tokens: 80 },
    },
    'deepseek-reasoner',
  );
  assert.equal(parsed.reasoningContent, '先查 SOLUSDT 与 ETHUSDT 15m 结构再做决定。');

  // 空串 reasoning_content 不写入 reasoningContent
  const emptyReasoning = openai.parseResponse(
    'deepseek',
    {
      model: 'deepseek-reasoner',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok', reasoning_content: '' } }],
    },
    'deepseek-reasoner',
  );
  assert.equal(emptyReasoning.reasoningContent, undefined);

  // 多轮工具回放：assistant 同时带 toolCalls 与 reasoningContent，必须原样写出 reasoning_content 且 content=null
  const msgs: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '',
      reasoningContent: parsed.reasoningContent,
      toolCalls: parsed.toolCalls,
    },
    { role: 'tool', toolCallId: 'call_1', toolName: 'plan', content: '{"ok":true}' },
  ];
  const body = openai.buildBody('deepseek', 'deepseek-reasoner', msgs, { tools: SAMPLE_TOOLS });
  const wireMessages = body['messages'] as Array<Record<string, unknown>>;
  const asst = wireMessages.find((m) => m['role'] === 'assistant')!;
  assert.equal(asst['reasoning_content'], '先查 SOLUSDT 与 ETHUSDT 15m 结构再做决定。');
  assert.equal(asst['content'], null);
  assert.ok(Array.isArray(asst['tool_calls']));
});

test('★★★ Fix 1 (Anthropic)：parseResponse 原样保留 thinking/redacted_thinking 块，buildBody 置顶回传于 text 与 tool_use 之前', () => {
  const thinkingBlock = { type: 'thinking', thinking: '分析 BTC 4h 趋势', signature: 'sig_abc123' };
  const redactedBlock = { type: 'redacted_thinking', data: 'opaque_blob_xyz' };

  const parsed = anthropic.parseResponse(
    {
      model: 'claude-sonnet-4-5',
      stop_reason: 'tool_use',
      content: [
        thinkingBlock,
        redactedBlock,
        { type: 'text', text: '准备制定计划' },
        { type: 'tool_use', id: 'toolu_1', name: 'plan', input: { market_regime: '多头' } },
      ],
      usage: { input_tokens: 50, output_tokens: 40 },
    },
    'claude-sonnet-4-5',
  );
  assert.deepEqual(parsed.thinkingBlocks, [thinkingBlock, redactedBlock]);
  assert.equal(parsed.text, '准备制定计划');
  assert.equal(parsed.toolCalls?.length, 1);

  const msgs: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'start' },
    {
      role: 'assistant',
      content: parsed.text,
      thinkingBlocks: parsed.thinkingBlocks,
      toolCalls: parsed.toolCalls,
    },
    { role: 'tool', toolCallId: 'toolu_1', toolName: 'plan', content: '{"ok":true}' },
  ];
  const body = anthropic.buildBody('claude-sonnet-4-5', msgs, { tools: SAMPLE_TOOLS });
  const wireMessages = body['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  const asstBlocks = wireMessages[1]!.content;
  assert.equal(asstBlocks.length, 4);
  assert.deepEqual(asstBlocks[0], thinkingBlock, '★ thinking 块必须排在第 1 位且签名原样不变');
  assert.deepEqual(asstBlocks[1], redactedBlock, '★ redacted_thinking 块必须原样保留');
  assert.equal(asstBlocks[2]?.['type'], 'text');
  assert.equal(asstBlocks[3]?.['type'], 'tool_use');
  // 严禁把 cache_control 挂在 thinking / redacted_thinking 块上
  assert.equal('cache_control' in asstBlocks[0]!, false);
  assert.equal('cache_control' in asstBlocks[1]!, false);
});

/* -------------------------------------------------------------------------- */
/*  Fix 2: Gemini parallel same-name tools, thoughtSignature, auth & SSE       */
/* -------------------------------------------------------------------------- */

test('★★★ Fix 2 (Gemini)：并行同名工具（3 次 update_notes + 1 次 plan）按 toolCallId 严格排序合并到单 user turn，保留原 id 与 thoughtSignature', () => {
  // 1) 从响应提取 call.id（优先保留）与 thoughtSignature
  const parsed = gemini.parseResponse(
    {
      modelVersion: 'gemini-2.5-pro',
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: [
              {
                functionCall: { id: 'fc_note_sol', name: 'update_notes', args: { op: 'upsert', symbol: 'SOLUSDT' } },
                thoughtSignature: 'sig_sol_001',
              },
              {
                functionCall: { id: 'fc_note_eth', name: 'update_notes', args: { op: 'upsert', symbol: 'ETHUSDT' } },
              },
              {
                functionCall: { id: 'fc_note_avax', name: 'update_notes', args: { op: 'delete', symbol: 'AVAXUSDT' } },
                thoughtSignature: 'sig_avax_003',
              },
              {
                // 无 call.id → 合成稳定 gemini_<i>_<name>
                functionCall: { name: 'plan', args: { market_regime: '震荡' } },
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 500,
        candidatesTokenCount: 120,
        cachedContentTokenCount: 300,
        thoughtsTokenCount: 80,
        totalTokenCount: 700,
      },
    },
    'gemini-2.5-pro',
  );

  assert.equal(parsed.toolCalls?.length, 4);
  assert.equal(parsed.toolCalls?.[0]?.id, 'fc_note_sol');
  assert.equal(parsed.toolCalls?.[0]?.thoughtSignature, 'sig_sol_001');
  assert.equal(parsed.toolCalls?.[1]?.id, 'fc_note_eth');
  assert.equal(parsed.toolCalls?.[1]?.thoughtSignature, undefined);
  assert.equal(parsed.toolCalls?.[2]?.id, 'fc_note_avax');
  assert.equal(parsed.toolCalls?.[2]?.thoughtSignature, 'sig_avax_003');
  assert.equal(parsed.toolCalls?.[3]?.id, 'gemini_3_plan');
  assert.equal(parsed.usage.cachedTokens, 300);
  assert.equal(parsed.usage.reasoningTokens, 80);

  // 2) 回放时故意乱序提供 4 条 role:'tool' 消息（且省略其中一条的 toolName），buildBody 必须合并为单个 user turn 并按 call 顺序重排
  const replayMsgs: ChatMessage[] = [
    { role: 'user', content: '执行本轮分析' },
    { role: 'assistant', content: '', toolCalls: parsed.toolCalls },
    { role: 'tool', toolCallId: 'fc_note_avax', toolName: 'update_notes', content: '{"sym":"AVAX"}' },
    { role: 'tool', toolCallId: 'gemini_3_plan', content: '{"sym":"PLAN"}' }, // 刻意省略 toolName，靠 toolCallId 匹配
    { role: 'tool', toolCallId: 'fc_note_sol', toolName: 'update_notes', content: '{"sym":"SOL"}' },
    { role: 'tool', toolCallId: 'fc_note_eth', toolName: 'update_notes', content: '{"sym":"ETH"}' },
  ];

  const body = gemini.buildBody(replayMsgs, { tools: SAMPLE_TOOLS });
  const contents = body['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  assert.equal(contents.length, 3, 'user → model → 1 个合并的 user turn');

  // 检查 model turn：原样附带 thoughtSignature 与非合成 id，不泄露合成 id
  const modelParts = contents[1]!.parts;
  assert.equal(modelParts.length, 4);
  assert.equal(modelParts[0]?.['thoughtSignature'], 'sig_sol_001');
  assert.equal((modelParts[0]?.['functionCall'] as Record<string, unknown>)?.['id'], 'fc_note_sol');
  assert.equal((modelParts[1]?.['functionCall'] as Record<string, unknown>)?.['id'], 'fc_note_eth');
  assert.equal(modelParts[2]?.['thoughtSignature'], 'sig_avax_003');
  assert.equal((modelParts[2]?.['functionCall'] as Record<string, unknown>)?.['id'], 'fc_note_avax');
  assert.equal(
    (modelParts[3]?.['functionCall'] as Record<string, unknown>)?.['id'],
    undefined,
    '合成 id 不得泄露到线协议',
  );

  // 检查合并后的 user turn：严格按 assistant.toolCalls 原序 [sol, eth, avax, plan]
  assert.equal(contents[2]!.role, 'user');
  const respParts = contents[2]!.parts;
  assert.equal(respParts.length, 4);
  const frs = respParts.map((p) => p['functionResponse'] as Record<string, unknown>);
  assert.deepEqual(
    frs.map((fr) => ({ id: fr['id'], name: fr['name'], response: fr['response'] })),
    [
      { id: 'fc_note_sol', name: 'update_notes', response: { sym: 'SOL' } },
      { id: 'fc_note_eth', name: 'update_notes', response: { sym: 'ETH' } },
      { id: 'fc_note_avax', name: 'update_notes', response: { sym: 'AVAX' } },
      { id: undefined, name: 'plan', response: { sym: 'PLAN' } },
    ],
  );
});

test('★★★ Fix 2b (Gemini 末轮连续 user 合并)：assistant(toolCalls) → tool(result) → user(nudge) 合并为单个 user turn，严格维持 user/model 交替', () => {
  const msgs: ChatMessage[] = [
    { role: 'system', content: '你是交易员' },
    { role: 'user', content: '请分析本轮市场' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'fc_plan_1',
          name: 'plan',
          arguments: '{"market_regime":"多头"}',
          thoughtSignature: 'sig_plan_1',
        },
      ],
    },
    { role: 'tool', toolCallId: 'fc_plan_1', toolName: 'plan', content: '{"ok":true,"step":"planned"}' },
    { role: 'user', content: '这是本周期最后一轮，请立即调用 finalize 提交最终决策数组。' },
  ];

  const body = gemini.buildBody(msgs, {
    tools: SAMPLE_TOOLS,
    toolChoice: { type: 'function', name: 'finalize' },
  });
  const contents = body['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;

  assert.equal(contents.length, 3, '必须严格保持 user → model → user 共 3 个 turns，绝不得出现连续两条 user');
  assert.deepEqual(
    contents.map((c) => c.role),
    ['user', 'model', 'user'],
  );

  const lastUserParts = contents[2]!.parts;
  assert.equal(lastUserParts.length, 2, '合并后的末尾 user turn 必须依次包含 functionResponse 与 text 两个 part');
  assert.deepEqual(lastUserParts[0], {
    functionResponse: {
      id: 'fc_plan_1',
      name: 'plan',
      response: { ok: true, step: 'planned' },
    },
  });
  assert.deepEqual(lastUserParts[1], {
    text: '这是本周期最后一轮，请立即调用 finalize 提交最终决策数组。',
  });
});

test('★★★ Fix 2 (Gemini SSE)：mergeGeminiStreamChunks 合并多片 text/thought/functionCall/thoughtSignature/usageMetadata', () => {
  const lines = [
    ': keep-alive',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"思考1","thought":true}]},"index":0}],"modelVersion":"gemini-2.5-flash"}',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"思考2","thought":true},{"text":"先看"}]},"index":0}]}',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"行情"},{"functionCall":{"id":"fc_1","name":"plan","args":{"market_regime":"多头"}},"thoughtSignature":"sig_999"}]},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":1000,"candidatesTokenCount":50,"cachedContentTokenCount":800,"thoughtsTokenCount":30,"totalTokenCount":1080}}',
  ];

  assert.equal(hasGeminiStreamOutputDelta(': keep-alive'), false);
  assert.equal(hasGeminiStreamOutputDelta(lines[1]!), true);
  assert.equal(hasGeminiStreamOutputDelta(lines[3]!), true);

  const merged = mergeGeminiStreamChunks(lines);
  const parsed = gemini.parseResponse(merged, 'fallback');
  assert.equal(parsed.model, 'gemini-2.5-flash');
  assert.equal(parsed.text, '先看行情');
  assert.equal(parsed.finishReason, 'tool_calls');
  assert.equal(parsed.toolCalls?.length, 1);
  assert.equal(parsed.toolCalls?.[0]?.id, 'fc_1');
  assert.equal(parsed.toolCalls?.[0]?.thoughtSignature, 'sig_999');
  assert.deepEqual(parsed.usage, {
    promptTokens: 1000,
    completionTokens: 80,
    totalTokens: 1080,
    cachedTokens: 800,
    reasoningTokens: 30,
  });
});

test('★★★ Fix 2 (Gemini Client SSE + 400 自动降级非流式)：走 streamGenerateContent?alt=sse 与 x-goog-api-key，400 时降级 generateContent', async () => {
  const origFetch = globalThis.fetch;
  const seen: Array<{ url: string; apiKeyHeader: string | undefined }> = [];
  let failStream = true;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, apiKeyHeader: headers['x-goog-api-key'] });
    if (failStream && url.includes(':streamGenerateContent')) {
      return new Response(
        JSON.stringify({ error: { code: 400, message: 'streamGenerateContent with alt=sse is not supported' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes(':streamGenerateContent')) {
      const sse = [
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hello "}]}}],"modelVersion":"gemini-2.5-flash"}',
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"gemini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":4,"cachedContentTokenCount":10,"thoughtsTokenCount":2,"totalTokenCount":26}}',
      ].join('\n\n');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(
      JSON.stringify({
        modelVersion: 'gemini-2.5-flash',
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'fallback ok' }] } }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2, totalTokenCount: 22 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;

  try {
    // 1) 正常 SSE 流式
    failStream = false;
    const streamClient = new LlmClient({
      provider: 'gemini',
      apiKey: 'AIza-header-only',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      maxRetries: 0,
    });
    const r1 = await streamClient.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(r1.text, 'hello gemini');
    assert.equal(r1.usage.cachedTokens, 10);
    assert.equal(r1.usage.reasoningTokens, 2);
    assert.ok(seen[0]!.url.endsWith('/models/gemini-2.5-flash:streamGenerateContent?alt=sse'));
    assert.equal(seen[0]!.url.includes('AIza-header-only'), false);
    assert.equal(seen[0]!.apiKeyHeader, 'AIza-header-only');

    // 2) 网关返回 400 不支持流式 → 即使 maxRetries=0 也自动降级到 :generateContent 并成功
    failStream = true;
    const fallbackClient = new LlmClient({
      provider: 'gemini',
      apiKey: 'AIza-header-only',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      maxRetries: 0,
    });
    const r2 = await fallbackClient.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(r2.text, 'fallback ok');
    assert.equal(seen.length, 3);
    assert.ok(seen[1]!.url.includes(':streamGenerateContent?alt=sse'));
    assert.ok(seen[2]!.url.endsWith('/models/gemini-2.5-flash:generateContent'));
    assert.equal(seen[2]!.apiKeyHeader, 'AIza-header-only');
  } finally {
    globalThis.fetch = origFetch;
  }
});

/* -------------------------------------------------------------------------- */
/*  Fix 3: Anthropic Prompt Caching, SSE & normalizeUsage across all vendors   */
/* -------------------------------------------------------------------------- */

test('★★★ Fix 3 (Anthropic Prompt Caching)：system + 末尾 tool + 多轮工具循环断点，总断点数严格 ≤ 4', () => {
  // 构造 4 轮工具循环对话（10 条消息）
  const longLoop: ChatMessage[] = [
    { role: 'system', content: '你是专业交易员' },
    { role: 'user', content: '初始行情' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'plan', arguments: '{"market_regime":"r1"}' }] },
    { role: 'tool', toolCallId: 't1', toolName: 'plan', content: '{"ok":true}' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't2', name: 'update_notes', arguments: '{"op":"upsert","symbol":"SOLUSDT"}' }] },
    { role: 'tool', toolCallId: 't2', toolName: 'update_notes', content: '{"ok":true}' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't3', name: 'update_notes', arguments: '{"op":"upsert","symbol":"ETHUSDT"}' }] },
    { role: 'tool', toolCallId: 't3', toolName: 'update_notes', content: '{"ok":true}' },
  ];

  const body = anthropic.buildBody('claude-sonnet-4-5', longLoop, { tools: SAMPLE_TOOLS });

  // 1) system 为 block 数组且带 cache_control
  const sysBlocks = body['system'] as Array<Record<string, unknown>>;
  assert.equal(Array.isArray(sysBlocks), true);
  assert.deepEqual(sysBlocks[0]?.['cache_control'], { type: 'ephemeral' });

  // 2) 仅最后一个 tool 带 cache_control
  const tools = body['tools'] as Array<Record<string, unknown>>;
  assert.equal('cache_control' in tools[0]!, false);
  assert.equal('cache_control' in tools[1]!, false);
  assert.deepEqual(tools[2]?.['cache_control'], { type: 'ephemeral' });

  // 3) 总断点数严格 ≤ 4 且最近一条 tool_result 消息带断点
  const totalBreakpoints = countCacheControls(body);
  assert.ok(totalBreakpoints >= 3 && totalBreakpoints <= 4, `总断点应在 [3,4]，实际 ${totalBreakpoints}`);
  const wireMessages = body['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  const lastMsg = wireMessages[wireMessages.length - 1]!;
  assert.deepEqual(lastMsg.content[lastMsg.content.length - 1]?.['cache_control'], { type: 'ephemeral' });
});

test('★★★ Fix 3 (Anthropic SSE)：完整解析 message_start / thinking_delta / signature_delta / text_delta / input_json_delta / message_delta', () => {
  const lines = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"usage":{"input_tokens":120,"cache_creation_input_tokens":30,"cache_read_input_tokens":850,"output_tokens":1}}}',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先看"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"趋势"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part1_"}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"part2"}}',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"开始执行"}}',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_99","name":"finalize","input":{}}}',
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"summary\\":"}}',
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"做多SOL\\"}"}}',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":75}}',
    'event: message_stop',
    'data: {"type":"message_stop"}',
  ];

  const msgStartLine = lines.find((l) => l.startsWith('data:') && l.includes('"message_start"'))!;
  const thinkingDeltaLine = lines.find((l) => l.startsWith('data:') && l.includes('"thinking_delta"'))!;
  const toolStartLine = lines.find((l) => l.startsWith('data:') && l.includes('"type":"tool_use"'))!;
  assert.equal(hasAnthropicStreamOutputDelta(msgStartLine), false, 'message_start 不算首字到达');
  assert.equal(hasAnthropicStreamOutputDelta(thinkingDeltaLine), true, 'thinking_delta 算首字到达');
  assert.equal(hasAnthropicStreamOutputDelta(toolStartLine), true, 'tool_use start 算首字到达');

  const merged = mergeAnthropicStreamChunks(lines);
  const parsed = anthropic.parseResponse(merged, 'fallback');
  assert.equal(parsed.model, 'claude-sonnet-4-5');
  assert.equal(parsed.text, '开始执行');
  assert.equal(parsed.finishReason, 'tool_calls');
  assert.deepEqual(parsed.thinkingBlocks, [
    { type: 'thinking', thinking: '先看趋势', signature: 'sig_part1_part2' },
  ]);
  assert.equal(parsed.toolCalls?.length, 1);
  assert.equal(parsed.toolCalls?.[0]?.id, 'toolu_99');
  assert.equal(parsed.toolCalls?.[0]?.name, 'finalize');
  assert.equal(parsed.toolCalls?.[0]?.arguments, '{"summary":"做多SOL"}');
  assert.deepEqual(parsed.usage, {
    promptTokens: 1000, // 120 + 850 + 30
    completionTokens: 75,
    totalTokens: 1075,
    cachedTokens: 850,
    reasoningTokens: null,
  });

  // 畸形 input_json_delta 保留原始字符串，供上层 engine 触发模型自纠
  const brokenToolMerged = mergeAnthropicStreamChunks([
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad","name":"finalize","input":{}}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"summary\\":\\"broken"}}',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}',
  ]);
  const brokenParsed = anthropic.parseResponse(brokenToolMerged, 'claude-sonnet-4-5');
  assert.equal(brokenParsed.toolCalls?.[0]?.arguments, '{"summary":"broken');
});

test('★★★ Fix 3 (Anthropic Client SSE + 400 降级非流式)：默认流式返回 thinkingBlocks，400 不支持流式时自动降级 stream:false', async () => {
  const origFetch = globalThis.fetch;
  const seenBodies: Array<Record<string, unknown>> = [];
  let rejectStream = true;
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    const reqBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenBodies.push(reqBody);
    if (rejectStream && reqBody['stream'] === true) {
      return new Response(
        JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stream is not supported' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    if (reqBody['stream'] === true) {
      const sse = [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-4-5","role":"assistant","content":[],"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":1}}}',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"abc"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig1"}}',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'non-stream ok' }],
        usage: { input_tokens: 10, output_tokens: 3 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;

  try {
    rejectStream = false;
    const c1 = new LlmClient({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-5',
      maxRetries: 0,
    });
    const r1 = await c1.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(r1.text, 'done');
    assert.deepEqual(r1.thinkingBlocks, [{ type: 'thinking', thinking: 'abc', signature: 'sig1' }]);
    assert.equal(r1.usage.promptTokens, 100);
    assert.equal(r1.usage.cachedTokens, 90);
    assert.equal(seenBodies[0]?.['stream'], true);

    rejectStream = true;
    const c2 = new LlmClient({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-5',
      maxRetries: 0,
    });
    const r2 = await c2.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(r2.text, 'non-stream ok');
    assert.equal(seenBodies[1]?.['stream'], true);
    assert.equal(seenBodies[2]?.['stream'], false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('★★★ Fix 3 (normalizeUsage)：Anthropic/Gemini/OpenAI/DeepSeek 全口径对齐并严格保留 null vs 0', () => {
  // 1) Anthropic 命中缓存：promptTokens = input_tokens + cache_read + cache_creation
  assert.deepEqual(
    normalizeUsage({
      input_tokens: 200,
      cache_read_input_tokens: 1500,
      cache_creation_input_tokens: 300,
      output_tokens: 100,
    }),
    {
      promptTokens: 2000,
      completionTokens: 100,
      totalTokens: 2100,
      cachedTokens: 1500,
      reasoningTokens: null,
    },
  );

  // 2) Anthropic 显式上报 0 命中（写入缓存）→ cachedTokens 必须为 0 而非 null
  assert.deepEqual(
    normalizeUsage({
      input_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 900,
      output_tokens: 50,
    }),
    {
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cachedTokens: 0,
      reasoningTokens: null,
    },
  );

  // 3) Anthropic 仅上报 cache_creation 而未上报 cache_read → cachedTokens 保持 null，promptTokens 仍计入 creation
  assert.deepEqual(
    normalizeUsage({
      input_tokens: 100,
      cache_creation_input_tokens: 900,
      output_tokens: 50,
    }),
    {
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cachedTokens: null,
      reasoningTokens: null,
    },
  );

  // 4) Gemini 缓存与思考 token（含显式 0 vs 未上报 null）
  assert.deepEqual(
    normalizeUsage({
      promptTokenCount: 1000,
      candidatesTokenCount: 200,
      totalTokenCount: 1500,
      cachedContentTokenCount: 750,
      thoughtsTokenCount: 300,
    }),
    {
      promptTokens: 1000,
      completionTokens: 500,
      totalTokens: 1500,
      cachedTokens: 750,
      reasoningTokens: 300,
    },
  );
  assert.deepEqual(
    normalizeUsage({
      promptTokenCount: 500,
      candidatesTokenCount: 100,
      cachedContentTokenCount: 0,
      thoughtsTokenCount: 0,
    }),
    {
      promptTokens: 500,
      completionTokens: 100,
      totalTokens: 600,
      cachedTokens: 0,
      reasoningTokens: 0,
    },
  );
});

/* -------------------------------------------------------------------------- */
/*  Fix 5 & Fix 6: 定向 toolChoice 映射、400 降级、协议降级不吃 maxRetries       */
/* -------------------------------------------------------------------------- */

test('★★★ Fix 5：三家适配器正确映射对象形式定向 toolChoice', () => {
  const msgs: ChatMessage[] = [{ role: 'user', content: 'finalize now' }];
  const namedChoice = { type: 'function', name: 'finalize' } as const;

  const oBody = openai.buildBody('deepseek', 'deepseek-chat', msgs, {
    tools: SAMPLE_TOOLS,
    toolChoice: namedChoice,
  });
  assert.deepEqual(oBody['tool_choice'], { type: 'function', function: { name: 'finalize' } });

  const aBody = anthropic.buildBody('claude-sonnet-4-5', msgs, {
    tools: SAMPLE_TOOLS,
    toolChoice: namedChoice,
  });
  assert.deepEqual(aBody['tool_choice'], { type: 'tool', name: 'finalize' });

  const gBody = gemini.buildBody(msgs, {
    tools: SAMPLE_TOOLS,
    toolChoice: namedChoice,
  });
  assert.deepEqual(gBody['toolConfig'], {
    functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['finalize'] },
  });
});

test('★★★ Fix 5 & Fix 6：maxRetries=0 时连续触发 stream / reasoning_effort / 对象 tool_choice 三重 400 降级仍能全部恢复，且不消耗重试配额、绝不死循环', async () => {
  const origFetch = globalThis.fetch;
  const seenBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    const reqBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenBodies.push(reqBody);
    if (reqBody['stream'] === true) {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    if ('reasoning_effort' in reqBody) {
      return new Response(
        JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    if (typeof reqBody['tool_choice'] === 'object') {
      return new Response(
        JSON.stringify({ error: { message: 'Invalid tool_choice: named function choice not supported' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              reasoning_content: '三重降级后的正常推理',
              tool_calls: [{ id: 'c_fin', type: 'function', function: { name: 'finalize', arguments: '{"summary":"ok"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;

  try {
    const client = new LlmClient({
      provider: 'deepseek',
      apiKey: 'sk-test',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
      maxRetries: 0, // ★ 严格 0 次网络重试！
    });
    const res = await client.chat([{ role: 'user', content: 'go' }], {
      tools: SAMPLE_TOOLS,
      toolChoice: { type: 'function', name: 'finalize' },
    });

    assert.equal(seenBodies.length, 4, 'stream 400 → reasoning_effort 400 → tool_choice 400 → 成功');
    assert.equal(seenBodies[0]?.['stream'], true);
    assert.equal(seenBodies[1]?.['stream'], false);
    assert.equal(seenBodies[1]?.['reasoning_effort'], 'high');
    assert.equal('reasoning_effort' in seenBodies[2]!, false);
    assert.deepEqual(seenBodies[2]?.['tool_choice'], { type: 'function', function: { name: 'finalize' } });
    assert.equal(seenBodies[3]?.['tool_choice'], 'required', '对象 tool_choice 400 后自动降级为 required');
    assert.equal(res.reasoningContent, '三重降级后的正常推理');
    assert.equal(res.toolCalls?.[0]?.name, 'finalize');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('★★★ Fix 6：协议降级不吃网络重试配额（maxRetries=1 时降级后遇 503 仍享完整 1 次重试），持续 400 绝不死循环', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  let mode: 'degrade_then_503' | 'always_400' = 'degrade_then_503';
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    calls += 1;
    const reqBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (mode === 'always_400') {
      return new Response(
        JSON.stringify({ error: { message: 'Invalid tool_choice parameter' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    // 第 1 次：stream 400（协议降级，不耗 attempt）
    if (reqBody['stream'] === true) {
      return new Response(
        JSON.stringify({ error: { message: 'stream_options is invalid' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    // 第 2 次：网络 503（消耗 attempt 0 → 重试到 attempt 1）
    if (calls === 2) {
      return new Response('Service Unavailable', {
        status: 503,
        headers: { 'retry-after': '0' },
      });
    }
    // 第 3 次：成功
    return new Response(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ finish_reason: 'stop', message: { content: 'recovered' } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;

  try {
    const client = new LlmClient({
      provider: 'deepseek',
      apiKey: 'sk-test',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      maxRetries: 1,
    });
    const res = await client.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(res.text, 'recovered');
    assert.equal(calls, 3, '1 次协议降级 + 1 次 503 + 1 次重试成功');

    // 持续返回同名 tool_choice 400：最多降级 1 次，总共 2 次请求即抛出，绝不死循环
    mode = 'always_400';
    calls = 0;
    const loopGuardClient = new LlmClient({
      provider: 'deepseek',
      apiKey: 'sk-test',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      maxRetries: 0,
    });
    await assert.rejects(
      () =>
        loopGuardClient.chat([{ role: 'user', content: 'hi' }], {
          tools: SAMPLE_TOOLS,
          toolChoice: { type: 'function', name: 'finalize' },
        }),
      (err: unknown) => err instanceof LlmError && err.kind === 'bad_request',
    );
    assert.equal(calls, 2, '对象 tool_choice 最多降级 1 次（总请求 2 次），绝不死循环');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('★★★ Fix 6b：未实际发送 reasoning_effort（probe 请求或非 OpenAI 协议）遇含 reasoning 字样 400 不触发无效重试且保留配置', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  let lastBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    calls += 1;
    lastBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (calls === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'Invalid prompt: reasoning syntax error' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;

  try {
    const client = new LlmClient({
      provider: 'deepseek',
      apiKey: 'sk-test',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
      maxRetries: 0,
    });
    // probe 请求未发送 reasoning_effort：400 应直接抛出（仅 1 次请求），不得触发无效降级重试
    await assert.rejects(
      () => client.chat([{ role: 'user', content: 'ping' }], { probe: true }),
      (err: unknown) => err instanceof LlmError && err.kind === 'bad_request',
    );
    assert.equal(calls, 1, 'probe 未发送 reasoning_effort 时绝不多跑 1 次无效重试');

    // 后续正常请求仍保留 reasoning_effort='high'
    const res = await client.chat([{ role: 'user', content: 'real call' }]);
    assert.equal(res.text, 'ok');
    assert.equal(calls, 2);
    assert.equal(lastBody?.['reasoning_effort'], 'high', '实例 reasoningEffort 不得被未发送该字段的 probe 400 误清');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('★★★ P1 #14 & P2 #16：normalizeUsage 支持 Gemini snake_case thoughts_token_count 且拒绝负数 token', () => {
  assert.deepEqual(
    normalizeUsage({
      prompt_token_count: 100,
      candidates_token_count: 40,
      thoughts_token_count: 25,
      total_token_count: 165,
      cached_content_token_count: -1,
    } as never),
    {
      promptTokens: 100,
      completionTokens: 65,
      totalTokens: 165,
      cachedTokens: null,
      reasoningTokens: 25,
    },
  );
  assert.deepEqual(
    normalizeUsage({
      prompt_tokens: -10,
      completion_tokens: 12,
      total_tokens: -1,
    }),
    {
      promptTokens: null,
      completionTokens: 12,
      totalTokens: null,
      cachedTokens: null,
      reasoningTokens: null,
    },
  );
});

test('★★★ P1 #13 & #16：三家适配器识别 HTTP 200 {error:...} 与 HTML，LlmClient 对 402/余额/content_filter/abort("lifecycle") 立即停止重试', async () => {
  assert.throws(
    () => openai.parseResponse('openai', { error: { message: '余额不足', code: 402 } }, 'm'),
    (err: unknown) => err instanceof LlmError && err.kind === 'quota_exhausted' && !err.retryable,
  );
  assert.throws(
    () => anthropic.parseResponse({ type: 'error', error: { message: 'Credits exhausted' } }, 'm'),
    (err: unknown) => err instanceof LlmError && err.kind === 'quota_exhausted' && !err.retryable,
  );
  assert.throws(
    () => gemini.parseResponse('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', 'm'),
    (err: unknown) => err instanceof LlmError && !err.retryable,
  );

  const origFetch = globalThis.fetch;
  try {
    // 1) HTTP 402 & HTTP 200 {error:...} 不得重试
    for (const respFactory of [
      () => new Response(JSON.stringify({ error: { message: 'Payment required' } }), { status: 402 }),
      () => new Response(JSON.stringify({ error: { message: '当前额度已耗尽' } }), { status: 200 }),
    ]) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return respFactory();
      }) as typeof globalThis.fetch;
      const client = new LlmClient({
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        maxRetries: 3,
      });
      await assert.rejects(
        () => client.chat([{ role: 'user', content: 'hi' }]),
        (err: unknown) => err instanceof LlmError && err.kind === 'quota_exhausted' && !err.retryable,
      );
      assert.equal(calls, 1, 'quota_exhausted 必须立即停止，绝不重试');
    }

    // 2) content_filter 空响应不重试
    {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return new Response(
          JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof globalThis.fetch;
      const client = new LlmClient({
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        maxRetries: 3,
      });
      await assert.rejects(
        () => client.chat([{ role: 'user', content: 'hi' }]),
        (err: unknown) => err instanceof LlmError && err.kind === 'content_filter' && !err.retryable,
      );
      assert.equal(calls, 1, 'content_filter 空内容不应重试');
    }

    // 3) MiniMax 默认流式响应校验 base_resp 与 output_sensitive
    {
      globalThis.fetch = (async () =>
        new Response(
          [
            'data: {"choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}]}',
            'data: {"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}',
          ].join('\n'),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )) as typeof globalThis.fetch;
      const mmClient = new LlmClient({
        provider: 'minimax',
        apiKey: 'mm-key',
        baseUrl: 'https://api.minimax.chat/v1',
        model: 'MiniMax-M2',
        maxRetries: 2,
      });
      await assert.rejects(
        () => mmClient.chat([{ role: 'user', content: 'hi' }]),
        (err: unknown) => err instanceof LlmError && err.kind === 'quota_exhausted' && !err.retryable,
      );

      globalThis.fetch = (async () =>
        new Response(
          'data: {"choices":[{"index":0,"delta":{"content":""},"output_sensitive":true,"finish_reason":"stop"}]}\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )) as typeof globalThis.fetch;
      await assert.rejects(
        () => mmClient.chat([{ role: 'user', content: 'hi' }]),
        (err: unknown) => err instanceof LlmError && err.kind === 'content_filter' && !err.retryable,
      );
    }

    // 4) OpenAI 流式兼容 application/json 兜底 + testConnection redactApiKey + 空 tools 不误降 namedToolChoiceDisabled
    {
      let calls = 0;
      const seenBodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        calls += 1;
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (calls === 1) {
          return new Response(
            JSON.stringify({
              model: 'gpt-4o',
              choices: [{ finish_reason: 'stop', message: { content: 'json-fallback-ok' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (calls === 2) {
          return new Response(
            JSON.stringify({ error: { message: 'unsupported tool_choice' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            model: 'gpt-4o',
            choices: [{ finish_reason: 'stop', message: { content: 'named-preserved' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof globalThis.fetch;

      const client = new LlmClient({
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        maxRetries: 0,
      });
      const r1 = await client.chat([{ role: 'user', content: 'hi' }]);
      assert.equal(r1.text, 'json-fallback-ok');

      await assert.rejects(() =>
        client.chat([{ role: 'user', content: 'hi' }], {
          tools: [],
          toolChoice: { type: 'function', name: 'decide' },
        }),
      );
      await client.chat([{ role: 'user', content: 'hi' }], {
        tools: [{ name: 'decide', description: 'd', parameters: { type: 'object' } }],
        toolChoice: { type: 'function', name: 'decide' },
      });
      assert.deepEqual(
        seenBodies[2]?.['tool_choice'],
        { type: 'function', function: { name: 'decide' } },
        'tools 为空时没有实际发送 tool_choice，不得误禁后续定向 toolChoice',
      );
    }

    // 5) Gemini testConnection 错误消息必须打码 apiKey 与 ?key=
    {
      const gemKey = 'AIzaSyTestLeakSecret999';
      globalThis.fetch = (async (u: unknown) => {
        throw new Error(`network down at ${String(u)}?key=${gemKey} secret=${gemKey}`);
      }) as typeof globalThis.fetch;
      const gClient = new LlmClient({
        provider: 'gemini',
        apiKey: gemKey,
        model: 'gemini-2.5-flash',
        maxRetries: 0,
      });
      const probe = await gClient.testConnection();
      assert.equal(probe.ok, false);
      assert.ok(!probe.message.includes(gemKey));
      assert.match(probe.message, /key=\*\*\*/);
    }

    // 6) Anthropic 流式 abort('lifecycle') 立即中止不重试 + Retry-After 退避被 totalBudgetMs 截断
    {
      let anthropicCalls = 0;
      const ac = new AbortController();
      globalThis.fetch = (async () => {
        anthropicCalls += 1;
        ac.abort('lifecycle');
        throw 'lifecycle';
      }) as typeof globalThis.fetch;
      const antClient = new LlmClient({
        provider: 'anthropic',
        apiKey: 'sk-ant',
        model: 'claude-3-7-sonnet',
        maxRetries: 3,
      });
      await assert.rejects(
        () => antClient.chat([{ role: 'user', content: 'hi' }], { signal: ac.signal }),
        (err: unknown) => err instanceof LlmError && err.kind === 'abort' && !err.retryable,
      );
      assert.equal(anthropicCalls, 1, 'Anthropic 流式遇 abort("lifecycle") 绝不重试');

      let budgetCalls = 0;
      globalThis.fetch = (async () => {
        budgetCalls += 1;
        return new Response(JSON.stringify({ error: { message: 'slow down' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '10' },
        });
      }) as typeof globalThis.fetch;
      const budgetClient = new LlmClient({
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        timeoutSeconds: 0.08,
        maxRetries: 1,
      });
      const started = Date.now();
      await assert.rejects(
        () => budgetClient.chat([{ role: 'user', content: 'hi' }]),
        (err: unknown) => err instanceof LlmError && err.kind === 'timeout',
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1000, `★ Retry-After 10s 必须被 totalBudgetMs 截断而非傻等 10s（实际 ${elapsed}ms）`);
      assert.ok(budgetCalls >= 1 && budgetCalls <= 2, `期望 1..2 次调用后截断超时（实际 ${budgetCalls}）`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
