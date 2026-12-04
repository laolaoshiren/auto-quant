/**
 * 把 OpenAI 兼容的 **SSE 分片**重组成**与非流式响应完全相同的对象**。
 *
 * ## 为什么需要流式（2026-10-01，`HTTP 524`）
 *
 * 线上连续出现 `AI 服务不可用：服务商 5xx（HTTP 524）` —— 一轮 8 轮里 **4 次**失败。
 *
 * **`524` 是 Cloudflare 的"源站超时"**：网关等 **100 秒**还没拿到**响应头**就放弃。
 * 而非流式请求要等**整个响应生成完**才返回第一字节 —— 实测我们的请求要
 * **60–205 秒**（一次 100K tokens 的请求 220 秒），所以撞上它几乎必然，
 * 而代价是**整轮作废**。
 *
 * 流式改的是**响应头什么时候回来**：源站一连上就返回 `200 text/event-stream`，
 * 之后才慢慢吐 token。网关的 100 秒计时于是不再是问题，
 * 而客户端仍然读到流结束才返回 —— 对上层完全透明。
 *
 * （把客户端 `timeout_seconds` 提到 600 秒**解决不了**这个问题：
 * 那个计时器在我们这边，限制在中间的网关那里。）
 *
 * ## 为什么是"重组"而不是"改解析"
 *
 * `client.ts` 的 `parse()` 已经在处理非流式形状，被大量测试覆盖。
 * 让流式分片**在进入 parse 之前**拼成同样的对象，意味着这次改动
 * **不会碰到解析逻辑** —— 风险小得多。
 */

import { LlmError, classifyErrorEnvelope, extractMessage } from './errors.js';

/** 流里累计出来的一个工具调用（OpenAI 的 `tool_calls` 是增量给的）。 */
interface PartialToolCall {
  index: number;
  id?: string;
  type?: string;
  name?: string;
  arguments: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 统一遍历 SSE `data:` 分片：追踪 `event:` 帧类型，显式捕获并抛出流内 `error` 事件
 * （`event: error`、`chunk.type === 'error'` 或非空 `chunk.error`）以及伪装成 HTTP 200 的 HTML 页，
 * 避免半截流式输出或错误帧被静默吞成成功或 `emptyCompletionError`。
 */
function iterateSseChunks(
  lines: readonly string[],
  provider: string,
  onChunk: (chunk: Record<string, unknown>) => void,
): void {
  let pendingEvent: string | null = null;
  let sawValidJson = false;

  const raiseStreamError = (errBody: unknown): never => {
    const classified = classifyErrorEnvelope(provider, errBody, 200);
    if (classified) throw classified;
    throw new LlmError(extractMessage(errBody, `Stream error from ${provider}`), 200, provider, false, errBody, {
      kind: 'unknown',
    });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '') {
      pendingEvent = null;
      continue;
    }
    if (line.startsWith(':') || line.startsWith('id:') || line.startsWith('retry:')) {
      continue;
    }
    if (line.startsWith('event:')) {
      pendingEvent = line.slice(6).trim().toLowerCase();
      continue;
    }

    const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
    if (payload === '' || payload === '[DONE]') {
      pendingEvent = null;
      continue;
    }

    let chunk: Record<string, unknown> | null;
    try {
      chunk = asRecord(JSON.parse(payload));
    } catch {
      if (pendingEvent === 'error') {
        raiseStreamError({ error: { message: payload } });
      }
      /* 坏分片：跳过，但已经拼好的内容不动。 */
      continue;
    }

    if (chunk === null) {
      if (pendingEvent === 'error') {
        raiseStreamError({ error: { message: payload } });
      }
      continue;
    }

    sawValidJson = true;
    const isErrorEvent =
      pendingEvent === 'error' ||
      chunk['type'] === 'error' ||
      ('error' in chunk &&
        chunk['error'] !== undefined &&
        chunk['error'] !== null &&
        chunk['error'] !== false);
    pendingEvent = null;

    if (isErrorEvent) {
      const errBody =
        'error' in chunk || chunk['type'] === 'error' ? chunk : { error: chunk };
      raiseStreamError(errBody);
    }

    onChunk(chunk);
  }

  if (!sawValidJson && lines.length > 0) {
    const htmlErr = classifyErrorEnvelope(provider, lines.join('\n'), 200);
    if (htmlErr) throw htmlErr;
  }
}

function parseSseDataRecord(rawLine: string): Record<string, unknown> | null {
  const line = rawLine.trim();
  if (line === '' || line.startsWith(':') || line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) {
    return null;
  }
  const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
  if (payload === '' || payload === '[DONE]') return null;
  try {
    return asRecord(JSON.parse(payload));
  } catch {
    return null;
  }
}

function mergeUsageRecord(
  base: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (patch === null) return base;
  const merged: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && value !== null) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * 合并 SSE 的 `data:` 行。
 *
 * 输入是**已经按行切好的字符串**（含或不含 `data: ` 前缀都行），
 * 返回一个非流式形状的对象：`{ model, choices: [{ message, finish_reason }], usage }`。
 *
 * 容错取向（与 `parser.ts` 对模型输出"结构宽容、语义严格"一致）：
 *   · 注释行（`: ping`）、空行、`[DONE]` → **跳过**；
 *   · 坏 JSON 分片 → **跳过但它之前拿到的内容全部保留** ——
 *     那些内容可能已经是一份完整的决策；
 *   · `reasoning_content` 也拼（丢掉它会让"思考过程"在页面上变空）。
 */
function isNonZeroMinimaxBaseResp(baseResp: Record<string, unknown> | null): boolean {
  if (!baseResp) return false;
  const code = baseResp['status_code'] ?? baseResp['statusCode'];
  const numeric = typeof code === 'number' ? code : typeof code === 'string' ? Number(code) : NaN;
  return Number.isFinite(numeric) && numeric !== 0;
}

export function mergeOpenAiStreamChunks(
  lines: readonly string[],
  provider = 'openai',
): unknown {
  let model: string | null = null;
  let finishReason: string | null = null;
  let content = '';
  let refusal = '';
  let reasoning = '';
  let usage: Record<string, unknown> | undefined = undefined;
  let baseResp: Record<string, unknown> | undefined = undefined;
  let rootOutputSensitive = false;
  let messageOutputSensitive = false;
  const tools = new Map<number, PartialToolCall>();
  const idToSlot = new Map<string, number>();
  let lastUnindexedSlot = -1;

  const nextFreeSlot = (): number => {
    let slot = tools.size;
    while (tools.has(slot)) slot += 1;
    return slot;
  };

  iterateSseChunks(lines, provider, (chunk) => {
    if (typeof chunk['model'] === 'string' && chunk['model'] !== '') {
      model = chunk['model'];
    }
    usage = mergeUsageRecord(usage, asRecord(chunk['usage']));

    const chunkBaseResp = asRecord(chunk['base_resp']);
    if (chunkBaseResp !== null) {
      if (baseResp === undefined || isNonZeroMinimaxBaseResp(chunkBaseResp)) {
        baseResp = chunkBaseResp;
      }
    }
    if (chunk['output_sensitive'] === true) {
      rootOutputSensitive = true;
    }

    const choices = chunk['choices'];
    if (!Array.isArray(choices) || choices.length === 0) return;
    const choice = asRecord(choices[0]);
    if (choice === null) return;

    if (choice['output_sensitive'] === true) {
      messageOutputSensitive = true;
    }
    if (typeof choice['finish_reason'] === 'string' && choice['finish_reason'] !== '') {
      finishReason = choice['finish_reason'];
    }

    const delta = asRecord(choice['delta']) ?? asRecord(choice['message']);
    if (delta === null) return;

    if (delta['output_sensitive'] === true) {
      messageOutputSensitive = true;
    }
    if (typeof delta['content'] === 'string') content += delta['content'];
    if (typeof delta['refusal'] === 'string') refusal += delta['refusal'];
    if (typeof delta['reasoning_content'] === 'string') reasoning += delta['reasoning_content'];

    const toolCalls = delta['tool_calls'];
    if (Array.isArray(toolCalls)) {
      for (let pos = 0; pos < toolCalls.length; pos += 1) {
        const call = asRecord(toolCalls[pos]);
        if (call === null) continue;
        const callId = typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : undefined;
        /*
         * 槽位归并（兼容缺 `index` 或后续 chunk 发空串的网关）：
         *   1. 有数值 `index` → 直接按 `index` 归并；
         *   2. 缺 `index` 但带非空 `id` → 复用该 `id` 对应槽位，新 `id` 分配新槽位，
         *      避免并行调用全部挤进槽 `0` 拼坏 JSON；
         *   3. 既缺 `index` 又无 `id` → 同 chunk 多项按数组下标 `pos` 区分，
         *      单项续传挂回上一个缺 index 的槽位（或已有最大槽位 / 0）。
         */
        let index: number;
        if (typeof call['index'] === 'number' && Number.isFinite(call['index'])) {
          index = call['index'];
        } else if (callId !== undefined) {
          index = idToSlot.get(callId) ?? nextFreeSlot();
          lastUnindexedSlot = index;
        } else if (toolCalls.length > 1) {
          index = pos;
          lastUnindexedSlot = index;
        } else {
          index = lastUnindexedSlot >= 0 ? lastUnindexedSlot : tools.size > 0 ? Math.max(...tools.keys()) : 0;
        }

        const existing = tools.get(index) ?? { index, arguments: '' };
        if (callId !== undefined) {
          existing.id = callId;
          idToSlot.set(callId, index);
        }
        /*
         * 仅接受非空 `type` / `name`：部分兼容网关在后续 arguments 分片里会带上
         * `"id": ""` / `"name": ""`，直接覆写会把首片拿到的工具名抹空，导致下游
         * `extractToolCalls` 按 `name === ''` 静默丢弃整次工具调用。
         */
        if (typeof call['type'] === 'string' && call['type'] !== '') existing.type = call['type'];
        const fn = asRecord(call['function']);
        if (fn !== null) {
          if (typeof fn['name'] === 'string' && fn['name'] !== '') {
            if (!existing.name) {
              existing.name = fn['name'];
            } else if (fn['name'] !== existing.name) {
              existing.name += fn['name'];
            }
          }
          if (typeof fn['arguments'] === 'string') existing.arguments += fn['arguments'];
        }
        tools.set(index, existing);
      }
    }
  });

  const message: Record<string, unknown> = { role: 'assistant', content };
  if (refusal !== '') message['refusal'] = refusal;
  if (messageOutputSensitive) message['output_sensitive'] = true;
  /*
   * `reasoning_content` 只在**真的有内容**时挂上：很多解析器把"存在但为空"
   * 当成"有推理"，那会让页面显示一个空的思考段。
   */
  if (reasoning !== '') message['reasoning_content'] = reasoning;
  if (tools.size > 0) {
    message['tool_calls'] = [...tools.values()]
      .sort((a, b) => a.index - b.index)
      .map((t) => ({
        id: t.id,
        type: t.type ?? 'function',
        function: { name: t.name, arguments: t.arguments },
      }));
  }

  const out: Record<string, unknown> = {
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (model !== null) out['model'] = model;
  if (usage !== undefined) out['usage'] = usage;
  if (baseResp !== undefined) out['base_resp'] = baseResp;
  if (rootOutputSensitive) out['output_sensitive'] = true;
  return out;
}

/** SSE 响应流硬字节上限（16 MiB），防止恶意/异常上游无限吐流或无换行缓冲打爆内存。 */
export const MAX_STREAM_BYTES = 16 * 1024 * 1024;

/**
 * 判断单条 OpenAI 兼容 SSE 行是否携带**真实的模型输出内容**（用于测量精准 TTFT 首字延迟）。
 *
 * 刻意排除 `: ping` 注释行、空行、`[DONE]`、仅含 `usage` 的尾包，以及首包仅含
 * `{"role":"assistant","content":""}` 的空握手分片 —— 只有真正开始吐字、吐推理、
 * 或吐出工具调用分片时才记为首字到达。
 */
export function hasOpenAiStreamOutputDelta(rawLine: string): boolean {
  const line = rawLine.trim();
  if (line === '' || line.startsWith(':')) return false;
  const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
  if (payload === '' || payload === '[DONE]') return false;
  let chunk: Record<string, unknown> | null;
  try {
    chunk = asRecord(JSON.parse(payload));
  } catch {
    return false;
  }
  if (chunk === null) return false;
  const choices = chunk['choices'];
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const choice = asRecord(choices[0]);
  if (choice === null) return false;
  const delta = asRecord(choice['delta']) ?? asRecord(choice['message']);
  if (delta === null) return false;
  if (typeof delta['content'] === 'string' && delta['content'].length > 0) return true;
  if (typeof delta['refusal'] === 'string' && delta['refusal'].length > 0) return true;
  if (typeof delta['reasoning_content'] === 'string' && delta['reasoning_content'].length > 0) {
    return true;
  }
  const toolCalls = delta['tool_calls'];
  if (Array.isArray(toolCalls)) {
    for (const item of toolCalls) {
      const call = asRecord(item);
      if (call === null) continue;
      if (typeof call['id'] === 'string' && call['id'].length > 0) return true;
      const fn = asRecord(call['function']);
      if (fn !== null) {
        if (typeof fn['name'] === 'string' && fn['name'].length > 0) return true;
        if (typeof fn['arguments'] === 'string' && fn['arguments'].length > 0) return true;
      }
    }
  }
  return false;
}

/**
 * 把 Anthropic Messages API 的 **SSE 分片**重组成与非流式响应完全相同的 `message` 对象。
 *
 * 处理事件：
 *   - `message_start`：提取 `id` / `model` / 初始 `usage`（含 `input_tokens`、`cache_*_input_tokens`）
 *   - `content_block_start`：建立 `text` / `thinking` / `redacted_thinking` / `tool_use` 块槽位
 *   - `content_block_delta`：增量拼接 `text_delta` / `thinking_delta` / `signature_delta` / `input_json_delta`
 *   - `message_delta`：更新 `stop_reason` / `stop_sequence` 并合并增量 `usage`（如 `output_tokens`）
 *   - `message_stop` / `ping` / 注释行 / 坏 JSON 分片：安全跳过，已拿到的内容全部保留
 */
export function mergeAnthropicStreamChunks(
  lines: readonly string[],
  provider = 'anthropic',
): unknown {
  type PartialBlock =
    | { kind: 'text'; index: number; text: string }
    | { kind: 'thinking'; index: number; thinking: string; signature?: string }
    | {
        kind: 'tool_use';
        index: number;
        id?: string;
        name?: string;
        initialInput?: unknown;
        partialJson: string;
      }
    | { kind: 'raw'; index: number; block: Record<string, unknown> };

  let id: string | null = null;
  let model: string | null = null;
  let stopReason: string | null = null;
  let stopSequence: unknown = undefined;
  let usage: Record<string, unknown> | undefined = undefined;
  const blocks = new Map<number, PartialBlock>();

  const nextFreeIndex = (): number => {
    let idx = blocks.size;
    while (blocks.has(idx)) idx += 1;
    return idx;
  };

  iterateSseChunks(lines, provider, (chunk) => {
    const eventType = typeof chunk['type'] === 'string' ? chunk['type'] : '';

    if (eventType === 'message_start') {
      const msg = asRecord(chunk['message']);
      if (msg === null) return;
      if (typeof msg['id'] === 'string' && msg['id'] !== '') id = msg['id'];
      if (typeof msg['model'] === 'string' && msg['model'] !== '') model = msg['model'];
      if (typeof msg['stop_reason'] === 'string' && msg['stop_reason'] !== '') {
        stopReason = msg['stop_reason'];
      }
      if ('stop_sequence' in msg) stopSequence = msg['stop_sequence'];
      usage = mergeUsageRecord(usage, asRecord(msg['usage']));
      return;
    }

    if (eventType === 'content_block_start') {
      const index =
        typeof chunk['index'] === 'number' && Number.isFinite(chunk['index'])
          ? chunk['index']
          : nextFreeIndex();
      const cb = asRecord(chunk['content_block']);
      if (cb === null) return;
      const blockType = typeof cb['type'] === 'string' ? cb['type'] : '';
      if (blockType === 'text') {
        blocks.set(index, {
          kind: 'text',
          index,
          text: typeof cb['text'] === 'string' ? cb['text'] : '',
        });
      } else if (blockType === 'thinking') {
        blocks.set(index, {
          kind: 'thinking',
          index,
          thinking: typeof cb['thinking'] === 'string' ? cb['thinking'] : '',
          ...(typeof cb['signature'] === 'string' ? { signature: cb['signature'] } : {}),
        });
      } else if (blockType === 'tool_use') {
        blocks.set(index, {
          kind: 'tool_use',
          index,
          ...(typeof cb['id'] === 'string' && cb['id'] !== '' ? { id: cb['id'] } : {}),
          ...(typeof cb['name'] === 'string' && cb['name'] !== '' ? { name: cb['name'] } : {}),
          initialInput: cb['input'],
          partialJson: '',
        });
      } else {
        blocks.set(index, { kind: 'raw', index, block: { ...cb } });
      }
      return;
    }

    if (eventType === 'content_block_delta') {
      const index =
        typeof chunk['index'] === 'number' && Number.isFinite(chunk['index'])
          ? chunk['index']
          : blocks.size > 0
            ? Math.max(...blocks.keys())
            : 0;
      const delta = asRecord(chunk['delta']);
      if (delta === null) return;
      const deltaType = typeof delta['type'] === 'string' ? delta['type'] : '';

      if (deltaType === 'text_delta') {
        let slot = blocks.get(index);
        if (!slot || slot.kind !== 'text') {
          slot = { kind: 'text', index, text: '' };
          blocks.set(index, slot);
        }
        if (typeof delta['text'] === 'string') slot.text += delta['text'];
      } else if (deltaType === 'thinking_delta') {
        let slot = blocks.get(index);
        if (!slot || slot.kind !== 'thinking') {
          slot = { kind: 'thinking', index, thinking: '' };
          blocks.set(index, slot);
        }
        if (typeof delta['thinking'] === 'string') slot.thinking += delta['thinking'];
      } else if (deltaType === 'signature_delta') {
        let slot = blocks.get(index);
        if (!slot || slot.kind !== 'thinking') {
          slot = { kind: 'thinking', index, thinking: '' };
          blocks.set(index, slot);
        }
        if (typeof delta['signature'] === 'string') {
          slot.signature = (slot.signature ?? '') + delta['signature'];
        }
      } else if (deltaType === 'input_json_delta') {
        let slot = blocks.get(index);
        if (!slot || slot.kind !== 'tool_use') {
          slot = { kind: 'tool_use', index, partialJson: '' };
          blocks.set(index, slot);
        }
        if (typeof delta['partial_json'] === 'string') {
          slot.partialJson += delta['partial_json'];
        }
      }
      return;
    }

    if (eventType === 'message_delta') {
      const delta = asRecord(chunk['delta']);
      if (delta !== null) {
        if (typeof delta['stop_reason'] === 'string' && delta['stop_reason'] !== '') {
          stopReason = delta['stop_reason'];
        }
        if ('stop_sequence' in delta) stopSequence = delta['stop_sequence'];
      }
      usage = mergeUsageRecord(usage, asRecord(chunk['usage']));
      return;
    }

    if (eventType === 'message_stop') {
      return;
    }
  });

  const content: Record<string, unknown>[] = [...blocks.values()]
    .sort((a, b) => a.index - b.index)
    .map((slot) => {
      if (slot.kind === 'text') {
        return { type: 'text', text: slot.text };
      }
      if (slot.kind === 'thinking') {
        return {
          type: 'thinking',
          thinking: slot.thinking,
          ...(slot.signature !== undefined ? { signature: slot.signature } : {}),
        };
      }
      if (slot.kind === 'tool_use') {
        let input: unknown = slot.initialInput ?? {};
        if (slot.partialJson.length > 0) {
          try {
            input = JSON.parse(slot.partialJson);
          } catch {
            /* 保留畸形原始字符串，供上层协议纠错回传模型重调。 */
            input = slot.partialJson;
          }
        }
        return {
          type: 'tool_use',
          ...(slot.id !== undefined ? { id: slot.id } : {}),
          ...(slot.name !== undefined ? { name: slot.name } : {}),
          input,
        };
      }
      return slot.block;
    });

  const out: Record<string, unknown> = {
    type: 'message',
    role: 'assistant',
    content,
    stop_reason: stopReason,
  };
  if (id !== null) out['id'] = id;
  if (model !== null) out['model'] = model;
  if (stopSequence !== undefined) out['stop_sequence'] = stopSequence;
  if (usage !== undefined) out['usage'] = usage;
  return out;
}

/** 判断单条 Anthropic SSE 行是否携带真实模型输出（用于精准测量 TTFT）。 */
export function hasAnthropicStreamOutputDelta(rawLine: string): boolean {
  const chunk = parseSseDataRecord(rawLine);
  if (chunk === null) return false;
  const eventType = typeof chunk['type'] === 'string' ? chunk['type'] : '';
  if (eventType === 'content_block_start') {
    const cb = asRecord(chunk['content_block']);
    if (cb === null) return false;
    const blockType = typeof cb['type'] === 'string' ? cb['type'] : '';
    if (blockType === 'tool_use' && typeof cb['name'] === 'string' && cb['name'].length > 0) {
      return true;
    }
    if (blockType === 'text' && typeof cb['text'] === 'string' && cb['text'].length > 0) {
      return true;
    }
    if (blockType === 'thinking' && typeof cb['thinking'] === 'string' && cb['thinking'].length > 0) {
      return true;
    }
    if (blockType === 'redacted_thinking') return true;
    return false;
  }
  if (eventType === 'content_block_delta') {
    const delta = asRecord(chunk['delta']);
    if (delta === null) return false;
    const deltaType = typeof delta['type'] === 'string' ? delta['type'] : '';
    if (deltaType === 'text_delta' && typeof delta['text'] === 'string' && delta['text'].length > 0) {
      return true;
    }
    if (
      deltaType === 'thinking_delta' &&
      typeof delta['thinking'] === 'string' &&
      delta['thinking'].length > 0
    ) {
      return true;
    }
    if (
      deltaType === 'input_json_delta' &&
      typeof delta['partial_json'] === 'string' &&
      delta['partial_json'].length > 0
    ) {
      return true;
    }
    if (
      deltaType === 'signature_delta' &&
      typeof delta['signature'] === 'string' &&
      delta['signature'].length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 把 Gemini `streamGenerateContent?alt=sse` 的多个 candidate分片重组成与非流式一致的响应对象。
 *
 * 合并要点：
 *   - 相邻普通文本 part（及相邻思考文本 part）自动拼接；
 *   - 保留 `functionCall` 与 part 级 `thoughtSignature` 完整原样；
 *   - 合并最新 `finishReason`、`modelVersion`、`promptFeedback` 与 `usageMetadata`。
 */
export function mergeGeminiStreamChunks(
  lines: readonly string[],
  provider = 'gemini',
): unknown {
  let modelVersion: string | null = null;
  let promptFeedback: Record<string, unknown> | undefined = undefined;
  let usageMetadata: Record<string, unknown> | undefined = undefined;
  let finishReason: string | null = null;
  let hasCandidate = false;
  const parts: Record<string, unknown>[] = [];

  const isMergeableTextPart = (part: Record<string, unknown>): boolean =>
    typeof part['text'] === 'string' &&
    part['functionCall'] === undefined &&
    part['thoughtSignature'] === undefined &&
    part['thought_signature'] === undefined;

  iterateSseChunks(lines, provider, (chunk) => {
    if (typeof chunk['modelVersion'] === 'string' && chunk['modelVersion'] !== '') {
      modelVersion = chunk['modelVersion'];
    }
    const feedback = asRecord(chunk['promptFeedback']);
    if (feedback !== null) promptFeedback = feedback;
    usageMetadata = mergeUsageRecord(usageMetadata, asRecord(chunk['usageMetadata']));

    const candidates = chunk['candidates'];
    if (!Array.isArray(candidates) || candidates.length === 0) return;
    const cand = asRecord(candidates[0]);
    if (cand === null) return;
    hasCandidate = true;

    if (typeof cand['finishReason'] === 'string' && cand['finishReason'] !== '') {
      finishReason = cand['finishReason'];
    }
    const content = asRecord(cand['content']);
    const chunkParts = content?.['parts'];
    if (!Array.isArray(chunkParts)) return;

    for (const rawPart of chunkParts) {
      const part = asRecord(rawPart);
      if (part === null) continue;

      if (isMergeableTextPart(part) && parts.length > 0) {
        const last = parts[parts.length - 1]!;
        if (isMergeableTextPart(last) && (last['thought'] === true) === (part['thought'] === true)) {
          last['text'] = `${String(last['text'])}${String(part['text'])}`;
          continue;
        }
      }
      parts.push({ ...part });
    }
  });

  const out: Record<string, unknown> = {};
  if (hasCandidate) {
    out['candidates'] = [
      {
        index: 0,
        content: { role: 'model', parts },
        ...(finishReason !== null ? { finishReason } : {}),
      },
    ];
  }
  if (promptFeedback !== undefined) out['promptFeedback'] = promptFeedback;
  if (usageMetadata !== undefined) out['usageMetadata'] = usageMetadata;
  if (modelVersion !== null) out['modelVersion'] = modelVersion;
  return out;
}

/** 判断单条 Gemini SSE 行是否携带真实模型输出（用于精准测量 TTFT）。 */
export function hasGeminiStreamOutputDelta(rawLine: string): boolean {
  const chunk = parseSseDataRecord(rawLine);
  if (chunk === null) return false;
  const candidates = chunk['candidates'];
  if (!Array.isArray(candidates) || candidates.length === 0) return false;
  const cand = asRecord(candidates[0]);
  if (cand === null) return false;
  const content = asRecord(cand['content']);
  const parts = content?.['parts'];
  if (!Array.isArray(parts)) return false;
  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    if (part === null) continue;
    if (typeof part['text'] === 'string' && part['text'].length > 0) return true;
    const call = asRecord(part['functionCall']);
    if (call !== null && typeof call['name'] === 'string' && call['name'].length > 0) return true;
  }
  return false;
}

/**
 * 通用 SSE 行读取器：强制字节上限、按块重置空闲计时器，并在首个真实输出分片时触发一次 `onFirstOutput`。
 */
export async function readSseStreamLines(
  response: Response,
  onActivity?: () => void,
  maxBytes = MAX_STREAM_BYTES,
  onFirstOutput?: () => void,
  isOutputDelta: (rawLine: string) => boolean = hasOpenAiStreamOutputDelta,
): Promise<string[]> {
  const body = response.body;
  if (body === null) return [];
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let buffer = '';
  let totalBytes = 0;
  let firstOutputNotified = false;

  const inspectLineForFirstOutput = (line: string): void => {
    if (firstOutputNotified || !onFirstOutput) return;
    if (isOutputDelta(line)) {
      firstOutputNotified = true;
      onFirstOutput();
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`SSE 响应流超过上限（${maxBytes} 字节），已中止读取`);
      }
      /* 收到数据 = 上游还在动 —— 让调用方的"卡住"计时器重新开始。 */
      onActivity?.();
      buffer += decoder.decode(value, { stream: true });
      /*
       * 按行切：SSE 用 `\n`，但网关偶尔发 `\r\n`。留最后一段（可能是半行）
       * 在缓冲里等下一次读取 —— 直接切会把一个 JSON 分片劈成两半。
       */
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        lines.push(line);
        inspectLineForFirstOutput(line);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== '') {
      const tail = buffer.replace(/\r$/, '');
      lines.push(tail);
      inspectLineForFirstOutput(tail);
    }
    return lines;
  } finally {
    reader.releaseLock();
  }
}

/**
 * 从一个 SSE `Response` 读出全部 `data:` 行（OpenAI 兼容方言入口，保持既有导出签名不变）。
 */
export async function readOpenAiStreamLines(
  response: Response,
  onActivity?: () => void,
  maxBytes = MAX_STREAM_BYTES,
  onFirstOutput?: () => void,
): Promise<string[]> {
  return readSseStreamLines(response, onActivity, maxBytes, onFirstOutput, hasOpenAiStreamOutputDelta);
}
