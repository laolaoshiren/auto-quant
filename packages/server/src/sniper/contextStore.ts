/**
 * 动量狙击（`momentum_sniper` · v2.0）持久化多轮上下文记忆仓储与自动压缩引擎
 * (`packages/server/src/sniper/contextStore.ts`)
 *
 * 1:1 复刻原版 Antigravity Solo Commander 的「连续会话上下文 + 滚动压缩（Compaction）」机制：
 *   - 按 `sniper_context:<traderId>` 持久化多轮 `ChatMessage[]`（事件唤醒消息 + AI 指挥官工具总结与播报），
 *     使 AI 在 3 分钟后二次雷达触发、1 小时后整点播报、甚至跨重启后都完整记得先前分析与暂缓理由；
 *   - 保持 `systemPrompt` + `compactedSummary` + 历史消息前缀字节稳定，最大化触发大模型上下文前缀缓存；
 *   - 当历史消息达到阈值（默认 > 32 条或 > 42,000 字符）时，自动将较早的一半折叠压缩为高密度
 *     `<CONTEXT_SUMMARY>`（优先调用绑定模型压缩，异常时自动确定性结构压缩兜底），始终保留最新 14 条原话。
 */

import type { ChatMessage } from '../llm/types.js';
import { settings } from '../store/repositories.js';
import type { DecisionModel } from '../trader/traderHelpers.js';

const SNIPER_CONTEXT_PREFIX = 'sniper_context:';
const MAX_MESSAGES_BEFORE_COMPACT = 32;
const MAX_CHARS_BEFORE_COMPACT = 42_000;
const KEEP_RECENT_MESSAGES = 14;
const MAX_SUMMARY_CHARS = 5_000;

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

function sanitizeStoredMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!content) continue;
    out.push({ role, content: content.slice(0, 8_000) });
  }
  return out;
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
      messages: sanitizeStoredMessages(parsed.messages),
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
  settings.set(`${SNIPER_CONTEXT_PREFIX}${traderId}`, JSON.stringify(ctx));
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
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
  if (persisted.compactedSummary.trim().length > 0) {
    messages.push({
      role: 'user',
      content: `<CONTEXT_SUMMARY>\n${persisted.compactedSummary.trim()}\n</CONTEXT_SUMMARY>`,
    });
    messages.push({
      role: 'assistant',
      content: '已载入先前会话的压缩交易记忆、持仓复盘与市场观察，保持连续上下文继续执行 Solo Commander V2 操盘纪律。',
    });
  }
  for (const m of persisted.messages) {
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
    lines.push(prevSummary.trim().slice(0, 2200));
  }
  lines.push('--- 近期折叠要点 ---');
  for (const m of dropped) {
    if (m.role !== 'assistant') continue;
    const firstLine = m.content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('[已调用工具'));
    if (firstLine) lines.push(`- ${firstLine.slice(0, 180)}`);
  }
  return lines.join('\n').slice(-MAX_SUMMARY_CHARS);
}

/**
 * 追加本轮事件与 AI 最终输出，并在超出预算时自动执行滚动上下文压缩（保留最新 14 条原话）。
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

  const next: PersistedSniperContext = {
    ...persisted,
    messages: [
      ...persisted.messages,
      { role: 'user', content: userEventText.trim().slice(0, 6_000) },
      { role: 'assistant', content: assistantTurnText.trim().slice(0, 6_000) },
    ],
    totalWakeups: persisted.totalWakeups + 1,
    updatedAtMs: nowMs,
  };

  const needsCompact =
    next.messages.length > MAX_MESSAGES_BEFORE_COMPACT ||
    totalMessageChars(next.messages) > MAX_CHARS_BEFORE_COMPACT;

  if (needsCompact && next.messages.length > KEEP_RECENT_MESSAGES + 2) {
    // 保证保留偶数条（user/assistant 成对）
    let keepCount = KEEP_RECENT_MESSAGES;
    const cutIdx = next.messages.length - keepCount;
    const adjustedCut = next.messages[cutIdx]?.role === 'assistant' ? cutIdx - 1 : cutIdx;
    const safeCut = Math.max(2, adjustedCut);
    const toFold = next.messages.slice(0, safeCut);
    const toKeep = next.messages.slice(safeCut);

    let compacted = deterministicFallbackSummary(next.compactedSummary, toFold);
    if (model && typeof model.chat === 'function') {
      try {
        const foldTranscript = toFold
          .map((m) => `[${m.role === 'user' ? '事件' : 'AI指挥官'}]\n${m.content.slice(0, 1200)}`)
          .join('\n\n');
        const compactPrompt = [
          '请把下面的旧交易上下文与已有摘要合并压缩成一份高密度中文交易记忆（≤ 900 字）：',
          '必须保留：1) 近期成交/止损/TP1/Shelf2 战绩与教训；2) 最近被否决/暂缓观察的币种及阻力/支撑位；3) 当前 BTC 与山寨大盘格局判断；4) 任何需要注意的假突破/盘口陷阱。',
          '禁止编造数字，严格基于事实精简。',
          '',
          next.compactedSummary ? `【已有摘要】\n${next.compactedSummary}\n` : '',
          `【待折叠记录】\n${foldTranscript}`,
        ].join('\n');

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 20_000);
        const onAbort = () => ac.abort(signal?.reason);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        try {
          const res = await model.chat(
            [
              {
                role: 'system',
                content: '你是量化交易系统的上下文压缩器，负责无损保留关键交易事实与观察记忆。',
              },
              { role: 'user', content: compactPrompt },
            ],
            { signal: ac.signal, maxTokens: 1200 },
          );
          if (res.text.trim().length >= 40) {
            compacted = res.text.trim().slice(0, MAX_SUMMARY_CHARS);
          }
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        }
      } catch {
        /* 压缩失败自动回退确定性摘要，绝不影响主交易流 */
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
