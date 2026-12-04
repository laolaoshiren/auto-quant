import { joinUrl } from './http.js';
import { classifyErrorEnvelope, emptyCompletionError, LlmError } from './errors.js';
import {
  normalizeUsage,
  splitSystem,
  type ChatMessage,
  type FinishReason,
  type OutboundRequest,
  type ToolCall,
  type ToolChoice,
  type ToolSpec,
  type WireUsage,
} from './types.js';

/**
 * Native Gemini `generateContent` / `streamGenerateContent` (B.4).
 *
 * Everything about this dialect differs from the OpenAI one: the credential
 * travels in the `x-goog-api-key` header, the conversation lives in `contents`
 * with `parts` (and role `model`, never `assistant`), the system prompt is a
 * top-level `systemInstruction`, and schema types are SCREAMING-CASE.
 */

export interface GeminiBodyOptions {
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  jsonSchema?: Record<string, unknown>;
  /** 原生 function calling 的工具清单（2026-10-23，见 `types.ts` 的 `ChatRequest.tools`）。 */
  tools?: readonly ToolSpec[];
  toolChoice?: ToolChoice;
  /** 是否走 `streamGenerateContent?alt=sse` 流式端点（默认 false）。 */
  stream?: boolean;
}

/** 识别由 `extractToolCalls` 在上游未返回 `call.id` 时合成的占位 id（回放时不泄露到线协议）。 */
function isSyntheticGeminiCallId(id: string | undefined): boolean {
  return id === undefined || id === '' || /^gemini_\d+_/.test(id);
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/* -------------------------------------------------------------------------- */
/*  Schema translation                                                         */
/* -------------------------------------------------------------------------- */

/** JSON Schema `type` values Gemini accepts, in its SCREAMING-CASE spelling. */
const SCREAMING_TYPES = new Set(['STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT']);

/**
 * Keys Gemini's OpenAPI-subset `Schema` rejects outright with a 400. Forwarding
 * a schema written for OpenAI/Anthropic therefore fails, so they are dropped.
 */
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'allOf',
  'oneOf',
  'const',
  'patternProperties',
  'unevaluatedProperties',
  'dependentRequired',
  'dependentSchemas',
]);

/**
 * Rewrite a canonical (lowercase) JSON Schema into Gemini's dialect.
 *
 * Gemini documents SCREAMING-CASE type names, requires `format: 'enum'`
 * alongside `enum`, and rejects `additionalProperties`/`$ref`/`allOf`. The
 * `propertyOrdering` side-channel is populated from `properties` order because
 * it is the only ordering hint Gemini honours.
 */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map((entry) => toGeminiSchema(entry));
  const record = asObject(schema);
  if (!record) return schema;

  const out: JsonObject = {};
  for (const [key, value] of Object.entries(record)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;

    if (key === 'type') {
      const upper = typeof value === 'string' ? value.toUpperCase() : '';
      out['type'] = SCREAMING_TYPES.has(upper) ? upper : value;
      continue;
    }

    if (key === 'properties') {
      const properties = asObject(value);
      if (!properties) continue;
      const rewritten: JsonObject = {};
      for (const [name, subschema] of Object.entries(properties)) {
        rewritten[name] = toGeminiSchema(subschema);
      }
      if (Object.keys(rewritten).length > 0) {
        out['properties'] = rewritten;
        // Gemini ignores object key order otherwise, which changes the emitted
        // JSON field order and confuses a downstream positional parser.
        out['propertyOrdering'] = Object.keys(rewritten);
      }
      continue;
    }

    if (key === 'items' || key === 'anyOf' || key === 'not') {
      out[key] = toGeminiSchema(value);
      continue;
    }

    out[key] = value;
  }

  // Gemini rejects `type: 'OBJECT'` with missing or empty `properties`
  // ("properties: should be non-empty for OBJECT type"). Convert freeform
  // object schemas (such as `set_params.patch`) into a JSON-object STRING
  // schema so Gemini accepts the declaration and can emit arbitrary patch keys.
  if (out['type'] === 'OBJECT') {
    const props = asObject(out['properties']);
    if (!props || Object.keys(props).length === 0) {
      delete out['properties'];
      delete out['propertyOrdering'];
      delete out['required'];
      out['type'] = 'STRING';
      const desc = typeof out['description'] === 'string' ? out['description'] : '';
      if (!/json/i.test(desc)) {
        out['description'] = desc ? `${desc} (JSON object string)` : 'JSON object string';
      }
    }
  }

  // An enum is only honoured when flagged as such.
  if (Array.isArray(out['enum']) && out['format'] === undefined) {
    out['format'] = 'enum';
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/*  Request building                                                           */
/* -------------------------------------------------------------------------- */

export function buildBody(
  messages: ChatMessage[],
  options: GeminiBodyOptions = {},
): JsonObject {
  const { system, messages: turns } = splitSystem(messages);

  /*
   * ══════════════════════════════════════════════════════════════════════════
   *  ⚠️ **Gemini 的工具消息形状是三家差别最大的**
   * ══════════════════════════════════════════════════════════════════════════
   *
   * | | OpenAI | Gemini |
   * |---|---|---|
   * | 模型发起调用 | `message.tool_calls[]` | `parts[]` 里 `{functionCall:{id?,name,args}, thoughtSignature?}` |
   * | 回传结果 | `role:'tool'` | `role:'user'`，parts 里 `{functionResponse:{id?,name,response}}` |
   * | 工具声明 | `tools:[{type:'function',…}]` | `tools:[{functionDeclarations:[…]}]` |
   *
   * 关键协议要求：
   *   1. 同轮并行调用（含 2–4 次同名工具如 `update_notes` / `get_klines`）的所有连续
   *      `role: 'tool'` 消息必须合并到同一个 `user` turn 的 `parts[]` 中；
   *   2. 严格按 `toolCallId` 匹配前一条 `assistant(toolCalls)` 中的调用名称与原始顺序，
   *      若该 call 带有非合成 `id` 则一并写入 `functionCall.id` / `functionResponse.id`；
   *   3. 思考模型在 `functionCall` part 上返回的 `thoughtSignature` 必须原样回传。
   */
  const contents: JsonObject[] = [];
  let lastAssistantToolCalls: readonly ToolCall[] | undefined;

  const pushUserParts = (parts: readonly JsonObject[]): void => {
    const prev = contents[contents.length - 1];
    if (prev && prev['role'] === 'user' && Array.isArray(prev['parts'])) {
      (prev['parts'] as JsonObject[]).push(...parts);
      return;
    }
    contents.push({ role: 'user', parts: [...parts] });
  };

  for (let i = 0; i < turns.length; ) {
    const m = turns[i]!;
    if (m.role === 'tool') {
      const toolRun: ChatMessage[] = [];
      while (i < turns.length && turns[i]!.role === 'tool') {
        toolRun.push(turns[i]!);
        i += 1;
      }

      const expectedCalls = lastAssistantToolCalls ?? [];
      const claimedCallIndices = new Set<number>();
      const callIndexById = new Map<string, number>();
      for (let idx = 0; idx < expectedCalls.length; idx += 1) {
        callIndexById.set(expectedCalls[idx]!.id, idx);
      }

      const entries: Array<{
        msg: ChatMessage;
        matchedCall?: ToolCall;
        order: number;
        originalIdx: number;
      }> = toolRun.map((msg, originalIdx) => ({
        msg,
        order: expectedCalls.length + originalIdx,
        originalIdx,
      }));

      // 第一轮：严格按 toolCallId 精确绑定前一条 assistant.toolCalls 中的位置与名称
      for (const entry of entries) {
        const callId = entry.msg.toolCallId;
        if (callId !== undefined && callIndexById.has(callId)) {
          const callIdx = callIndexById.get(callId)!;
          if (!claimedCallIndices.has(callIdx)) {
            claimedCallIndices.add(callIdx);
            entry.matchedCall = expectedCalls[callIdx];
            entry.order = callIdx;
          }
        }
      }

      // 第二轮兜底：若缺少 toolCallId，按 toolName 匹配首个未认领的调用槽位
      for (const entry of entries) {
        if (entry.matchedCall !== undefined) continue;
        const wantedName = entry.msg.toolName;
        if (!wantedName) continue;
        for (let idx = 0; idx < expectedCalls.length; idx += 1) {
          if (claimedCallIndices.has(idx)) continue;
          if (expectedCalls[idx]!.name === wantedName) {
            claimedCallIndices.add(idx);
            entry.matchedCall = expectedCalls[idx];
            entry.order = idx;
            break;
          }
        }
      }

      entries.sort((a, b) => a.order - b.order || a.originalIdx - b.originalIdx);

      const parts: JsonObject[] = entries.map((entry) => {
        const name = entry.matchedCall?.name ?? entry.msg.toolName ?? entry.msg.toolCallId ?? '';
        const callId = entry.matchedCall?.id ?? entry.msg.toolCallId;
        const functionResponse: JsonObject = {
          name,
          response: safeParseObject(entry.msg.content),
        };
        if (!isSyntheticGeminiCallId(callId)) {
          functionResponse['id'] = callId;
        }
        return { functionResponse };
      });

      pushUserParts(parts);
      lastAssistantToolCalls = undefined;
      continue;
    }

    if (m.role === 'assistant' && m.toolCalls !== undefined && m.toolCalls.length > 0) {
      const parts: JsonObject[] = [];
      if (m.content !== '') parts.push({ text: m.content });
      for (const c of m.toolCalls) {
        const functionCall: JsonObject = {
          name: c.name,
          args: safeParseObject(c.arguments),
        };
        if (!isSyntheticGeminiCallId(c.id)) {
          functionCall['id'] = c.id;
        }
        const part: JsonObject = { functionCall };
        if (typeof c.thoughtSignature === 'string' && c.thoughtSignature.length > 0) {
          part['thoughtSignature'] = c.thoughtSignature;
        }
        parts.push(part);
      }
      // Role `model` — the string `assistant` is not a valid Gemini role.
      contents.push({ role: 'model', parts });
      lastAssistantToolCalls = m.toolCalls;
      i += 1;
      continue;
    }

    if (m.role === 'assistant') {
      // Role `model` — the string `assistant` is not a valid Gemini role.
      contents.push({
        role: 'model',
        parts: [{ text: m.content }],
      });
    } else {
      // 严守 Gemini `user / model` 角色交替规范：若前一条已是 `user`（如工具回调后的末轮催促消息），并入其 parts[]。
      pushUserParts([{ text: m.content }]);
    }
    lastAssistantToolCalls = undefined;
    i += 1;
  }
  const body: JsonObject = { contents };

  if (system !== undefined) {
    body['systemInstruction'] = { parts: [{ text: system }] };
  }

  const generationConfig: JsonObject = {};
  if (options.temperature !== undefined) generationConfig['temperature'] = options.temperature;
  if (options.maxTokens !== undefined) generationConfig['maxOutputTokens'] = options.maxTokens;

  if (options.jsonMode === true) {
    if (options.jsonSchema) {
      // `responseMimeType` and the schema must be set together.
      generationConfig['responseMimeType'] = 'application/json';
      generationConfig['responseSchema'] = toGeminiSchema(options.jsonSchema);
    } else {
      generationConfig['responseMimeType'] = 'application/json';
    }
  }

  if (Object.keys(generationConfig).length > 0) body['generationConfig'] = generationConfig;

  /*
   * 原生 function calling（2026-10-23）。
   *
   * Gemini 的声明包在 `functionDeclarations` 里，schema 走 `parameters`，
   * 且**必须过 `toGeminiSchema`** —— 直接丢 OpenAI 的 JSON Schema 进去会被
   * 400 拒（`additionalProperties` / `$ref` / 大写的 `type` 都不认）。
   *
   * ⚠️ 与 `responseMimeType: application/json` 互斥：那边强制"只输出 JSON"，
   * 这边要求"可以选调工具"，同时发会让模型永远不调工具。
   */
  if (options.tools !== undefined && options.tools.length > 0) {
    body['tools'] = [
      {
        functionDeclarations: options.tools.map((t) => {
          const decl: JsonObject = {
            name: t.name,
            description: t.description,
          };
          const rawParams = asObject(t.parameters);
          const rawProps = rawParams ? asObject(rawParams['properties']) : null;
          const isEmptyObjectParams =
            rawParams !== null &&
            typeof rawParams['type'] === 'string' &&
            rawParams['type'].toUpperCase() === 'OBJECT' &&
            (!rawProps || Object.keys(rawProps).length === 0);
          /*
           * 无参工具（如 `get_current_params`）的 `parameters` 若传空 OBJECT，
           * Gemini 会报 400 (`properties: should be non-empty for OBJECT type`)；
           * 按 Gemini 规范直接省略 `parameters`。
           */
          if (!isEmptyObjectParams) {
            decl['parameters'] = toGeminiSchema(t.parameters);
          }
          return decl;
        }),
      },
    ];
    /*
     * `toolConfig.functionCallingConfig`：
     *   AUTO（默认） / ANY（必须调一个） / ANY + allowedFunctionNames（定向强制某工具） / NONE（不许调）
     *
     * ⚠️ 只在显式约束时才写 —— `AUTO` 是默认值，写了反而多一个网关可能不认的字段。
     */
    const choice = options.toolChoice;
    if (typeof choice === 'object' && choice !== null) {
      body['toolConfig'] = {
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: [choice.name],
        },
      };
    } else if (choice === 'required') {
      body['toolConfig'] = { functionCallingConfig: { mode: 'ANY' } };
    } else if (choice === 'none') {
      body['toolConfig'] = { functionCallingConfig: { mode: 'NONE' } };
    }
    delete generationConfig['responseMimeType'];
    delete generationConfig['responseSchema'];
    if (Object.keys(generationConfig).length > 0) body['generationConfig'] = generationConfig;
    else delete body['generationConfig'];
  }

  return body;
}

/**
 * 把工具参数字符串解析成对象；失败时返回 `{ raw: … }` 而不是抛。
 *
 * Gemini 要求 `args` 必须是对象。模型偶尔吐出不合法的 JSON，
 * 那时让它抛会让**整轮决策失败**，而包成 `{raw}` 至少能让工具看到
 * 原始输入、也让模型在下一轮知道"参数没被正确解析"。
 */
function safeParseObject(text: string): JsonObject {
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    const record = asObject(parsed);
    return record ?? { value: parsed };
  } catch {
    return { raw: text };
  }
}

/**
 * 通过 `x-goog-api-key` 请求头鉴权（不再把 API key 拼在 URL `?key=...` 中，避免代理/日志泄露）。
 * 流式模式切到 `:streamGenerateContent?alt=sse`。
 */
export function buildRequest(
  apiKey: string,
  baseUrl: string,
  model: string,
  messages: ChatMessage[],
  options: GeminiBodyOptions = {},
): OutboundRequest {
  const normalized = model.startsWith('models/') ? model : `models/${model}`;
  const endpoint =
    options.stream === true
      ? `${normalized}:streamGenerateContent?alt=sse`
      : `${normalized}:generateContent`;
  const url = joinUrl(baseUrl, endpoint);
  return {
    url,
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: buildBody(messages, options),
  };
}

/* -------------------------------------------------------------------------- */
/*  Response parsing                                                           */
/* -------------------------------------------------------------------------- */

/** Concatenate the text parts of a candidate's `content`. */
export function extractText(content: unknown): string {
  const record = asObject(content);
  if (!record) return '';
  const parts = record['parts'];
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => {
      const block = asObject(part);
      if (!block) return '';
      // Thinking parts are flagged; their text is not the answer.
      if (block['thought'] === true) return '';
      return typeof block['text'] === 'string' ? block['text'] : '';
    })
    .join('');
}

/** True when any part is a `functionCall` — Gemini's only tool-call signal. */
export function hasFunctionCall(content: unknown): boolean {
  const record = asObject(content);
  const parts = record?.['parts'];
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => asObject(part)?.['functionCall'] !== undefined);
}

/**
 * Gemini's `finishReason` enum, normalised (B.12). Note there is no
 * `tool_calls` value in it at all: a function call is signalled by the presence
 * of a `functionCall` part, so `parseResponse` overrides this.
 */
export function normalizeFinishReason(raw: unknown): FinishReason {
  switch (typeof raw === 'string' ? raw.toUpperCase().trim() : '') {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
    case 'RECITATION':
    case 'SPII':
    case 'IMAGE_SAFETY':
    case 'IMAGE_PROHIBITED_CONTENT':
    case 'IMAGE_RECITATION':
      return 'content_filter';
    case 'MALFORMED_FUNCTION_CALL':
    case 'UNEXPECTED_TOOL_CALL':
    case 'TOO_MANY_TOOL_CALLS':
    case 'LANGUAGE':
    case 'NO_IMAGE':
    case 'IMAGE_OTHER':
    case 'OTHER':
      return 'error';
    case 'FINISH_REASON_UNSPECIFIED':
    case '':
      return 'unknown';
    default:
      return 'error';
  }
}

export interface GeminiParsedResponse {
  text: string;
  finishReason: FinishReason;
  usage: ReturnType<typeof normalizeUsage>;
  model: string | null;
  isEmpty: boolean;
  /** 原生 function calling 的产出（2026-10-23）。`undefined` = 这一轮没调工具。 */
  toolCalls?: ToolCall[];
}

/**
 * 从 Gemini 的 `content.parts[]` 里取出 `functionCall` 块。
 *
 * ```jsonc
 *   {"content":{"parts":[
 *     {"text":"我先看一下…"},
 *     {"functionCall":{"id":"fc_1","name":"get_performance","args":{"window":"7d"}},"thoughtSignature":"sig_..."}
 *   ]}}
 * ```
 *
 * - 若 `call.id` 存在且为非空字符串则优先保留为 `ToolCall.id`，否则合成稳定 id（`gemini_<i>_<name>`）；
 * - 若 `part.thoughtSignature`（字符串）存在则保留到 `ToolCall.thoughtSignature`，供多轮重放原样回传。
 */
export function extractToolCalls(content: unknown): ToolCall[] | undefined {
  const record = asObject(content);
  if (!record) return undefined;
  const parts = record['parts'];
  if (!Array.isArray(parts)) return undefined;

  const out: ToolCall[] = [];
  for (const [index, part] of parts.entries()) {
    const block = asObject(part);
    if (!block) continue;
    const call = asObject(block['functionCall']);
    if (!call) continue;
    const name = typeof call['name'] === 'string' ? call['name'] : '';
    if (name === '') continue;
    const args = call['args'];
    const argsText =
      typeof args === 'string' ? args : args === undefined || args === null ? '{}' : JSON.stringify(args);
    const id =
      typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : `gemini_${index}_${name}`;
    const rawSig = block['thoughtSignature'] ?? block['thought_signature'];
    const thoughtSignature = typeof rawSig === 'string' && rawSig.length > 0 ? rawSig : undefined;
    out.push({
      id,
      name,
      arguments: argsText,
      ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export function parseResponse(body: unknown, fallbackModel: string): GeminiParsedResponse {
  const envelopeErr = classifyErrorEnvelope('gemini', body, 200);
  if (envelopeErr) throw envelopeErr;

  const root = asObject(body);
  if (!root) throw emptyCompletionError('gemini', body);

  // A blocked prompt returns no candidates at all; report it as a content
  // filter rather than as an empty successful answer.
  const feedback = asObject(root['promptFeedback']);
  const blockReason = feedback?.['blockReason'];
  if (typeof blockReason === 'string' && blockReason !== '' && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
    throw new LlmError(
      `Prompt blocked by Gemini safety filters (${blockReason})`,
      200,
      'gemini',
      false,
      body,
      { kind: 'content_filter' },
    );
  }

  const candidates = root['candidates'];
  const first = Array.isArray(candidates) ? asObject(candidates[0]) : null;
  if (!first) throw emptyCompletionError('gemini', body);

  const content = first['content'];
  const text = extractText(content);
  const toolCalls = extractToolCalls(content);
  // Gemini never reports `tool_calls` as a finish reason, so the parts decide.
  const finishReason: FinishReason = hasFunctionCall(content)
    ? 'tool_calls'
    : normalizeFinishReason(first['finishReason']);

  return {
    text,
    finishReason,
    usage: normalizeUsage(asObject(root['usageMetadata']) as WireUsage | null),
    model: typeof root['modelVersion'] === 'string' ? String(root['modelVersion']) : fallbackModel,
    /* 只发起工具调用、没有说话，是工具循环的正常一轮 —— 不是空回复。 */
    isEmpty: text.trim() === '' && toolCalls === undefined,
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  };
}
