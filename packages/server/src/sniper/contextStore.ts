/**
 * 动量狙击（`momentum_sniper` · v2.0）持久化多轮上下文记忆仓储与自动压缩引擎
 * (`packages/server/src/sniper/contextStore.ts`)
 *
 * 1:1 复刻原版 Antigravity Solo Commander 的「连续会话上下文 + 滚动自动压缩 + 磁盘归档」机制：
 *   - 按 `sniper_context:<traderId>` 持久化多轮 `ChatMessage[]`（事件唤醒消息 + AI 指挥官工具轨迹与结论），
 *     使 AI 在 3 分钟后二次雷达触发、1 小时后整点播报、甚至跨服务重启后都完整记得先前分析与暂缓理由；
 *   - 严格强制 `user ↔ assistant` 交替结构归一化（杜绝跨轮出现孤立 tool/连续同角色触发 DeepSeek/OpenAI/Gemini 400）；
 *   - 保持 `systemPrompt` 字节 100% 静态不变 + 稳定历史前缀，最大化触发大模型 Prompt Cache 命中率；
 *   - 达到预算（> 32 条或 > 48,000 字符）时，先将待折叠轮次**无损归档至项目目录 `context-archive.jsonl`**，
 *     再压缩成结构化 4 段式 `<CONTEXT_SUMMARY>` 写入 SQLite 并原子同步至 `context-summary.md`（保留最近 14 条原话）；
 *   - 压缩摘要块同时无缝挂载 AI 自进化 `lessons.md` 守则与排雷黑名单，确保 7×24 运行数周仍不丢记忆、不漂移、不撑爆上下文。
 */

import type { ChatMessage } from '../llm/types.js';
import { settings } from '../store/repositories.js';
import type { DecisionModel } from '../trader/traderHelpers.js';
import {
  archiveCompactedSniperTurns,
  syncSniperContextSummaryFile,
} from './workspaceFiles.js';

const SNIPER_CONTEXT_PREFIX = 'sniper_context:';
const MAX_MESSAGES_BEFORE_COMPACT = 32;
const MAX_CHARS_BEFORE_COMPACT = 48_000;
const KEEP_RECENT_MESSAGES = 14;
const MAX_SUMMARY_CHARS = 6_000;
/**
 * 压缩调用需要给思考/推理型模型（DeepSeek / MiniMax / Gemini Thinking 等）预留充足的
 * reasoning_content + 最终中文 4 段式摘要预算，避免 1500 tokens 被思考链耗尽触发 finish_reason=length 空回包。
 */
const COMPACT_LLM_MAX_TOKENS = 6_000;
const COMPACT_LLM_TIMEOUT_MS = 45_000;

export interface PersistedSniperContext {
  version: 1;
  compactedSummary: string;
  compactedTurnCount: number;
  lastCompactedAtMs: number;
  messages: ChatMessage[];
  totalWakeups: number;
  updatedAtMs: number;
}

export function createEmptySniperContext(nowMs = Date.now()): PersistedSniperContext {
  return {
    version: 1,
    compactedSummary: '',
    compactedTurnCount: 0,
    lastCompactedAtMs: 0,
    messages: [],
    totalWakeups: 0,
    updatedAtMs: nowMs,
  };
}

/** 剥离历史遗留的 `[已调用工具(N): ...]` 合成轨迹头，防止大模型通过上下文少样本模仿伪造工具输出。 */
export function stripSyntheticToolTraceHeader(text: string): string {
  return text.replace(/^(?:\[已调用工具\(\d+\):[^\r\n]*\]\s*\r?\n?)+/g, '').trim();
}

/**
 * 严格归一化持久化对话历史：
 *   1. 仅保留纯文本 `user` / `assistant` 角色（剥离任何跨轮遗留的 `tool` / `toolCalls` / `reasoningContent` 防 400）；
 *   2. 剥离旧版合成 `[已调用工具(N): ...]` 前缀行，杜绝模型零工具调用时模仿伪造行情与工具轨迹；
 *   3. 丢弃开头孤立的 `assistant`；
 *   4. 合并连续同角色消息，保证严格 `user → assistant → user → assistant` 交替；
 *   5. 若末尾留下未配对的 `user`（如异常崩溃），自动剔除末尾孤立 `user`，保证下次追加新事件时永不连续双 `user`。
 */
export function normalizeAlternatingTurns(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const rawContent = typeof rec.content === 'string' ? rec.content.trim() : '';
    const content = role === 'assistant' ? stripSyntheticToolTraceHeader(rawContent) : rawContent;
    if (!content) continue;
    const capped = content.slice(0, 8_000);
    const prev = cleaned[cleaned.length - 1];
    if (!prev) {
      if (role === 'assistant') continue; // 必须从 user 开始
      cleaned.push({ role, content: capped });
    } else if (prev.role === role) {
      prev.content = `${prev.content}\n\n${capped}`.slice(-8_000);
    } else {
      cleaned.push({ role, content: capped });
    }
  }
  if (cleaned.length > 0 && cleaned[cleaned.length - 1]!.role === 'user') {
    cleaned.pop();
  }
  return cleaned;
}

export function readSniperContext(traderId: number): PersistedSniperContext {
  try {
    const raw = settings.get(`${SNIPER_CONTEXT_PREFIX}${traderId}`);
    if (!raw) return createEmptySniperContext();
    const parsed = JSON.parse(raw) as Partial<PersistedSniperContext>;
    return {
      version: 1,
      compactedSummary: typeof parsed.compactedSummary === 'string' ? parsed.compactedSummary : '',
      compactedTurnCount:
        typeof parsed.compactedTurnCount === 'number' && Number.isFinite(parsed.compactedTurnCount)
          ? Math.max(0, Math.trunc(parsed.compactedTurnCount))
          : 0,
      lastCompactedAtMs:
        typeof parsed.lastCompactedAtMs === 'number' && Number.isFinite(parsed.lastCompactedAtMs)
          ? parsed.lastCompactedAtMs
          : 0,
      messages: normalizeAlternatingTurns(parsed.messages),
      totalWakeups:
        typeof parsed.totalWakeups === 'number' && Number.isFinite(parsed.totalWakeups)
          ? Math.max(0, Math.trunc(parsed.totalWakeups))
          : 0,
      updatedAtMs:
        typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs)
          ? parsed.updatedAtMs
          : Date.now(),
    };
  } catch {
    return createEmptySniperContext();
  }
}

export function writeSniperContext(traderId: number, ctx: PersistedSniperContext): void {
  const normalized: PersistedSniperContext = {
    ...ctx,
    messages: normalizeAlternatingTurns(ctx.messages),
  };
  settings.set(`${SNIPER_CONTEXT_PREFIX}${traderId}`, JSON.stringify(normalized));
  syncSniperContextSummaryFile(traderId, {
    compactedSummary: normalized.compactedSummary,
    compactedTurnCount: normalized.compactedTurnCount,
    totalWakeups: normalized.totalWakeups,
    activeMessageCount: normalized.messages.length,
    updatedAtMs: normalized.updatedAtMs,
  });
}

export function clearSniperContext(traderId: number): void {
  try {
    settings.set(`${SNIPER_CONTEXT_PREFIX}${traderId}`, '');
  } catch {
    /* 忽略不存在或已关闭库 */
  }
}

export function buildSniperConversationPrefix(
  systemPrompt: string,
  persisted: PersistedSniperContext,
  options?: {
    lessons?: readonly string[];
    excludedSymbols?: readonly string[];
  },
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
  const summarySections: string[] = [];
  if (persisted.compactedSummary.trim().length > 0) {
    summarySections.push(persisted.compactedSummary.trim());
  }
  const lessons = (options?.lessons ?? []).filter((s) => s.trim().length > 0);
  const excluded = (options?.excludedSymbols ?? []).filter((s) => s.trim().length > 0);
  if (lessons.length > 0 || excluded.length > 0) {
    const playbookLines: string[] = ['## 持久化自进化守则与排雷名单（lessons.md）'];
    if (excluded.length > 0) {
      playbookLines.push(`- 永久排雷黑名单：${excluded.join(', ')}`);
    }
    for (let i = 0; i < lessons.length; i += 1) {
      playbookLines.push(`${i + 1}. ${lessons[i]}`);
    }
    summarySections.push(playbookLines.join('\n'));
  }

  if (summarySections.length > 0) {
    messages.push({
      role: 'user',
      content: `<CONTEXT_SUMMARY>\n${summarySections.join('\n\n')}\n</CONTEXT_SUMMARY>`,
    });
    messages.push({
      role: 'assistant',
      content:
        '已载入先前会话的压缩交易记忆、自进化守则、持仓复盘与市场观察，保持连续上下文继续执行 Solo Commander V2 操盘纪律。',
    });
  }

  const safeHistory = normalizeAlternatingTurns(persisted.messages);
  for (const m of safeHistory) {
    messages.push({ role: m.role, content: m.content });
  }
  return messages;
}

function totalMessageChars(messages: readonly ChatMessage[]): number {
  let sum = 0;
  for (const m of messages) sum += m.content.length;
  return sum;
}

function deterministicFallbackSummary(
  prevSummary: string,
  dropped: readonly ChatMessage[],
): string {
  const lines: string[] = [];
  if (prevSummary.trim()) {
    lines.push(prevSummary.trim().slice(0, 2600));
  }
  lines.push('--- 近期折叠要点（自动确定性摘要） ---');
  for (const m of dropped) {
    if (m.role !== 'assistant') continue;
    const rawLines = m.content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    // 跳过前置 `[已调用工具(N): ...]` 轨迹行，优先保留实质播报标题与交易结论
    const substantive = rawLines.filter((l) => !/^\[已调用工具\(\d+\):/.test(l));
    const chosen = (substantive.length > 0 ? substantive : rawLines).slice(0, 2).join(' | ');
    if (chosen) lines.push(`- ${chosen.slice(0, 240)}`);
  }
  return lines.join('\n').slice(-MAX_SUMMARY_CHARS);
}

/**
 * 追加本轮事件与 AI 最终输出，并在超出预算时自动归档旧轮次并执行结构化滚动上下文压缩（保留最新 14 条原话）。
 */
export async function appendAndCompactSniperContext(input: {
  traderId: number;
  persisted: PersistedSniperContext;
  userEventText: string;
  assistantTurnText: string;
  model?: DecisionModel;
  signal?: AbortSignal;
  nowMs?: number;
}): Promise<PersistedSniperContext> {
  const { traderId, persisted, userEventText, assistantTurnText, model, signal, nowMs = Date.now() } =
    input;

  const baseMessages = normalizeAlternatingTurns(persisted.messages);
  const next: PersistedSniperContext = {
    ...persisted,
    messages: normalizeAlternatingTurns([
      ...baseMessages,
      { role: 'user', content: userEventText.trim().slice(0, 6_000) },
      { role: 'assistant', content: assistantTurnText.trim().slice(0, 6_000) },
    ]),
    totalWakeups: persisted.totalWakeups + 1,
    updatedAtMs: nowMs,
  };

  const needsCompact =
    next.messages.length > MAX_MESSAGES_BEFORE_COMPACT ||
    totalMessageChars(next.messages) > MAX_CHARS_BEFORE_COMPACT;

  if (needsCompact && next.messages.length > KEEP_RECENT_MESSAGES + 2) {
    // 严格保证切割点落在 user 边界，保留偶数条完整 user/assistant 对
    const rawCut = next.messages.length - KEEP_RECENT_MESSAGES;
    let safeCut = rawCut % 2 === 0 ? rawCut : rawCut - 1;
    if (next.messages[safeCut]?.role === 'assistant') safeCut -= 1;
    safeCut = Math.max(2, Math.min(next.messages.length - 2, safeCut));

    const toFold = next.messages.slice(0, safeCut);
    const toKeep = normalizeAlternatingTurns(next.messages.slice(safeCut));

    // 先无损归档被折叠轮次至磁盘 context-archive.jsonl，确保 7×24 历史可追溯
    archiveCompactedSniperTurns(traderId, toFold, nowMs);

    let compacted = deterministicFallbackSummary(next.compactedSummary, toFold);
    if (model && typeof model.chat === 'function') {
      try {
        const foldTranscript = toFold
          .map((m) => `[${m.role === 'user' ? '事件唤醒' : 'AI指挥官'}]\n${m.content.slice(0, 1400)}`)
          .join('\n\n');
        const compactPrompt = [
          '请将下面的已有记忆摘要与待折叠对话合并压缩为结构化中文 `<CONTEXT_SUMMARY>`（≤ 1000 字），严格按以下 4 节组织：',
          '## 1. 账户与阶段战绩（最新权益、风控档位/连亏冷却、已验证盈亏节奏）',
          '## 2. 活跃观察与关键价位（未成交限价挂单、WAIT 暂缓标的及对应支撑/阻力/买墙/卖墙价位）',
          '## 3. 市场规律与垃圾币排雷（BTC 与山寨大盘结构、假突破陷阱、纸薄操纵币）',
          '## 4. 近期成交与复盘教训（开平仓/TP1/Shelf2 战绩与需牢记的错误）',
          '严禁编造任何未出现的价格或数据，忠实精简。',
          '',
          next.compactedSummary ? `【已有摘要】\n${next.compactedSummary}\n` : '',
          `【待折叠记录】\n${foldTranscript}`,
        ].join('\n');

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), COMPACT_LLM_TIMEOUT_MS);
        const onAbort = () => ac.abort(signal?.reason);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        try {
          const res = await model.chat(
            [
              {
                role: 'system',
                content:
                  '你是量化交易系统的上下文压缩器，负责无损保留关键交易数字、持仓教训与市场观察记忆；请精炼思考并直接输出结构化中文摘要。',
              },
              { role: 'user', content: compactPrompt },
            ],
            { signal: ac.signal, maxTokens: COMPACT_LLM_MAX_TOKENS },
          );
          if (res.text.trim().length >= 40) {
            compacted = res.text.trim().slice(0, MAX_SUMMARY_CHARS);
          }
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        }
      } catch {
        /* 压缩模型超时或异常自动回退确定性摘要，绝不影响主交易流 */
      }
    }

    next.compactedSummary = compacted;
    next.compactedTurnCount += Math.floor(toFold.length / 2);
    next.lastCompactedAtMs = nowMs;
    next.messages = toKeep;
  }

  writeSniperContext(traderId, next);
  return next;
}
