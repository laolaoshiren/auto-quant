/**
 * AI 原生（实验）模式（`ai_native`）多轮原生 Function Calling 决策引擎（`packages/server/src/ainative/engine.ts`）。
 *
 * 设计亮点与防坑约束：
 * 1. **100% 复用 `ManagedChatModel` 与 `llm/types.ts` 多供应商协议**：
 *    原样保留 DeepSeek `reasoningContent`、Anthropic `thinkingBlocks` 与 Gemini `ToolCall.thoughtSignature`。
 * 2. **硬预算与超时保护**：
 *    - 默认 `maxRounds = 7`、`maxToolCallsPerCycle = 12`、`timeoutMs = 120_000`；
 *    - 进入末轮、剩余工具预算归零或剩余时间 `< finalizeReserveMs`（默认 `15_000ms`）时，
 *      强制 `toolChoice: { type: 'function', name: 'finalize' }` 收口，同时保持 15 个 `tools` 前缀字节不变保护 KV 缓存。
 * 3. **永不遗漏持仓**：无论正常 `finalize` 还是预算/超时降级兜底，自动为未覆盖的现有持仓补齐 `hold`。
 * 4. **事务性暂存提交**：笔记反例（`markCounterexample`）与已有持仓非变更论点仅在 `finalize` 成功时落库；
 *    同轮新开仓或涉及 `close/reduce/add` 的持仓论点随 `pendingThesisUpdates` 返回，待真实成交后由调用方落地防脏写。
 */

import {
  AI_NATIVE_SAFETY_BOUNDS,
  calculateTokenCost,
  normalizeSymbol,
  resolveFallbackTokenPricing,
  type AiNativeToolTraceEntry,
  type Decision,
  type PositionSide,
  type PositionView,
  type TokenPricingPerMillion,
} from '@aq/shared';

import type { ChatMessage, ToolCall, ToolChoice } from '../llm/types.js';
import { createLogger } from '../logger.js';
import type { ManagedChatModel } from '../managed/engine.js';
import { managedNotesStore } from '../managed/notes.js';
import { managedThesisStore, type PositionThesis } from '../managed/thesis.js';
import {
  AI_NATIVE_SYSTEM_PROMPT,
  buildAiNativeBrief,
  type AiNativeBriefInput,
} from './prompt.js';
import {
  AI_NATIVE_READ_ONLY_TOOLS,
  AI_NATIVE_TOOL_SPECS,
  buildAiNativeFinalizePayload,
  createAiNativeToolCycleState,
  executeAiNativeToolBatch,
  serializeToolResult,
  type AiNativeFinalizePayload,
  type AiNativePendingThesisUpdate,
  type AiNativeScheduledCheck,
  type AiNativeSkippedCandidate,
  type AiNativeToolCycleContext,
  type AiNativeToolDeps,
} from './tools.js';

const log = createLogger('trader:agent');

/** 默认在剩余不足 15 秒时强制切入 `toolChoice: finalize`。 */
export const DEFAULT_FINALIZE_RESERVE_MS = 15_000;

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

export interface AiNativeUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
}

export interface AiNativeEngineDeps extends AiNativeToolDeps {
  /** 复用既有 `ManagedChatModel` 接口（OpenAI / DeepSeek / Anthropic / Gemini 统一适配）。 */
  model: ManagedChatModel;
}

export interface AiNativeEngineInput {
  traderId: number;
  /** 可选：模型标识（用于未显式传入 `pricing` 时查兜底参考单价计算 `costUsd`）。 */
  modelId?: string | null;
  /** 可选：精确模型定价（优先于内置兜底参考价）。 */
  pricing?: TokenPricingPerMillion | null;
  /** 直接传入已构建的开局简报字符串，或提供 `briefInput` 由引擎自动调用 `buildAiNativeBrief`。 */
  briefText?: string;
  briefInput?: AiNativeBriefInput;
  /** 账户与持仓上下文（传给工具计算器与 `finalize` 完整性补齐）。 */
  equityUsd: number;
  availableMarginUsd: number;
  existingRiskUsd: number;
  openPositions: readonly PositionView[];
  pendingSymbols?: readonly string[];
  maxLeverage?: number;
  maxSingleRiskPct?: number;
  maxTotalRiskPct?: number;
  minStopLossFeeMultiple?: number;
  minLiqToSlMultiple?: number;
  takerFeeRate?: number;
  makerFeeRate?: number;
  /** 最大 LLM 轮次（默认 7，范围 1..20）。 */
  maxRounds?: number;
  /** 单周期最大非 `finalize` 工具调用次数（默认 12，范围 1..50）。 */
  maxToolCallsPerCycle?: number;
  /** 单周期总超时毫秒（默认 120_000）。 */
  timeoutMs?: number;
  /** 距离截止时间少于该毫秒数时强制 `toolChoice: finalize`（默认 15_000）。 */
  finalizeReserveMs?: number;
  /** 外部中止信号。 */
  signal?: AbortSignal;
  /** 可选单轮 maxTokens 透传给模型。 */
  maxTokens?: number;
  /** 可选周期事件回调（供运行日志/实时流展示）。 */
  onRoundEvent?: (event: {
    round: number;
    forcedFinalize: boolean;
    toolNames: string[];
    toolCallsUsed: number;
  }) => void;
  /** 可选固定时间戳（用于确定性测试与笔记/论点锚定）。 */
  nowMs?: number;
}

export interface AiNativeEngineResult {
  decisions: Decision[];
  marketSummary: string;
  reasoning: string;
  skippedCandidates: AiNativeSkippedCandidate[];
  toolTrace: AiNativeToolTraceEntry[];
  scheduledCheck: AiNativeScheduledCheck | null;
  pendingThesisUpdates: Map<string, AiNativePendingThesisUpdate>;
  discoveredSymbols: string[];
  briefJson: string;
  messagesSnapshot: ChatMessage[];
  usage: AiNativeUsage;
  latencyMs: number;
  ttftMs: number | null;
  roundsUsed: number;
  toolCallsUsed: number;
  usedFinalizeTool: boolean;
  /** 推导的大盘格局标签（若由 `briefInput` 构建）。 */
  regime: string | null;
  /** 归一化 `<reasoning>...</reasoning>\n<decision>...</decision>` 文本，便于兼容既有审计展示。 */
  text: string;
  degradedReason?: string;
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function addNullable(a: number | null, b: number | null | undefined): number | null {
  if (b === null || b === undefined || !Number.isFinite(b)) return a;
  return (a ?? 0) + b;
}

function round6(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000;
}

function computeUsageCostUsd(
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    cachedTokens: number | null;
    reasoningTokens: number | null;
  },
  modelId: string | null | undefined,
  explicitPricing: TokenPricingPerMillion | null | undefined,
): number | null {
  if (usage.promptTokens === null && usage.completionTokens === null) return null;
  const pricing = explicitPricing ?? resolveFallbackTokenPricing(modelId);
  if (!pricing) return null;
  const breakdown = calculateTokenCost(
    {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      cachedTokens: usage.cachedTokens,
      reasoningTokens: usage.reasoningTokens,
    },
    pricing,
  );
  return round6(breakdown.totalCostUsd);
}

function formatLegacyEnvelope(summary: string, decisions: readonly Decision[]): string {
  const safeSummary = summary.replace(/<\/?(?:decision|reasoning|tool)\b[^>]*>/gi, '');
  const rawDecisions = decisions.map((d) => ({
    symbol: d.symbol,
    action: d.action,
    ...(d.playbook ? { playbook: d.playbook } : {}),
    ...(d.entryType ? { entry_type: d.entryType } : {}),
    ...(d.limitPrice !== undefined && d.limitPrice !== null ? { limit_price: d.limitPrice } : {}),
    ...(d.waitMinutes !== undefined && d.waitMinutes !== null ? { wait_minutes: d.waitMinutes } : {}),
    ...(d.marginMode ? { margin_mode: d.marginMode } : {}),
    ...(d.leverage > 0 ? { leverage: d.leverage } : {}),
    ...(d.positionSizeUsd > 0 ? { position_size_usd: d.positionSizeUsd } : {}),
    ...(d.stopLoss !== null ? { stop_loss: d.stopLoss } : {}),
    take_profit: d.takeProfit,
    ...(d.reducePercent !== null ? { reduce_percent: d.reducePercent } : {}),
    ...(d.confidence !== null ? { confidence: d.confidence } : {}),
    reasoning: d.reasoning,
  }));
  return `<reasoning>${safeSummary}</reasoning>\n<decision>${JSON.stringify({ decisions: rawDecisions })}</decision>`;
}

/**
 * 供上层执行器（`AutoTrader`）在真实成交确认后将暂存的 `AiNativePendingThesisUpdate` 落地到 `managed_theses`。
 */
export function applyAiNativePendingThesisUpdate(
  update: AiNativePendingThesisUpdate,
  fill: {
    side?: PositionSide;
    entryPrice?: number;
    initialStopLoss?: number;
  } = {},
  thesisStore: { upsertActive: typeof managedThesisStore.upsertActive } = managedThesisStore,
): PositionThesis | null {
  const side = fill.side ?? update.side;
  const entryPrice = fill.entryPrice ?? update.entryPrice;
  const initialStopLoss = fill.initialStopLoss ?? update.initialStopLoss ?? entryPrice;
  if (!side || !entryPrice || !Number.isFinite(entryPrice) || entryPrice <= 0) {
    return null;
  }
  return thesisStore.upsertActive({
    traderId: update.traderId,
    symbol: update.symbol,
    side,
    entryPrice,
    initialStopLoss: initialStopLoss && initialStopLoss > 0 ? initialStopLoss : entryPrice,
    entryBasis: update.entryBasis,
    addTrigger: update.addTrigger,
    reduceTarget: update.reduceTarget,
    invalidation: update.invalidation,
    timeStopHours: update.timeStopHours,
    minProgressR: update.minProgressR,
    maxAdverseExcursionPct: update.maxAdverseExcursionPct,
    nowMs: update.nowMs,
  });
}

function mergeThesisUpdates(
  base: AiNativePendingThesisUpdate | undefined,
  overlay: AiNativePendingThesisUpdate,
): AiNativePendingThesisUpdate {
  if (!base) return overlay;
  return {
    traderId: overlay.traderId,
    symbol: overlay.symbol,
    side: overlay.side ?? base.side,
    entryPrice: overlay.entryPrice ?? base.entryPrice,
    initialStopLoss: overlay.initialStopLoss ?? base.initialStopLoss,
    isOpenPosition: base.isOpenPosition || overlay.isOpenPosition,
    entryBasis: overlay.entryBasis ?? base.entryBasis,
    addTrigger: overlay.addTrigger ?? base.addTrigger,
    reduceTarget: overlay.reduceTarget ?? base.reduceTarget,
    invalidation: overlay.invalidation ?? base.invalidation,
    timeStopHours: overlay.timeStopHours ?? base.timeStopHours,
    minProgressR: overlay.minProgressR ?? base.minProgressR,
    maxAdverseExcursionPct: overlay.maxAdverseExcursionPct ?? base.maxAdverseExcursionPct,
    nowMs: overlay.nowMs,
  };
}

function createCompactMessagesSnapshot(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName !== undefined ? { toolName: m.toolName } : {}),
    ...(m.toolCalls !== undefined ? { toolCalls: m.toolCalls.map((tc) => ({ ...tc })) } : {}),
    ...(m.reasoningContent !== undefined ? { reasoningContent: m.reasoningContent } : {}),
    ...(m.thinkingBlocks !== undefined ? { thinkingBlocks: m.thinkingBlocks } : {}),
  }));
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string };
  return (
    e.name === 'AbortError' ||
    e.code === 'ABORT_ERR' ||
    (typeof e.message === 'string' && /abort|timeout|timed out/i.test(e.message))
  );
}

/* -------------------------------------------------------------------------- */
/*  Main Multi-Round Agentic Decision Loop                                     */
/* -------------------------------------------------------------------------- */

/**
 * 执行一轮完整的 `ai_native` 多轮原生 Function Calling 决策循环。
 */
export async function runAiNativeCycle(
  deps: AiNativeEngineDeps,
  input: AiNativeEngineInput,
): Promise<AiNativeEngineResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const cycleStartMs = nowFn();
  const anchorNowMs = input.nowMs ?? cycleStartMs;

  const maxRounds = Math.max(
    1,
    Math.min(20, Math.trunc(input.maxRounds ?? AI_NATIVE_SAFETY_BOUNDS.maxRounds)),
  );
  const maxToolCallsPerCycle = Math.max(
    1,
    Math.min(50, Math.trunc(input.maxToolCallsPerCycle ?? AI_NATIVE_SAFETY_BOUNDS.maxToolCalls)),
  );
  const timeoutMs = Math.max(
    1_000,
    Math.trunc(input.timeoutMs ?? AI_NATIVE_SAFETY_BOUNDS.cycleTimeoutMs),
  );
  const finalizeReserveMs = Math.max(
    0,
    Math.trunc(input.finalizeReserveMs ?? DEFAULT_FINALIZE_RESERVE_MS),
  );
  const deadlineMs = cycleStartMs + timeoutMs;

  // 构建开局简报（静态 system prompt + 静态 15 tools 前缀保持逐字节稳定）
  let briefJson: string;
  let regime: string | null = null;
  if (typeof input.briefText === 'string' && input.briefText.length > 0) {
    briefJson = input.briefText;
    regime = input.briefInput?.regimeLabel ?? null;
  } else if (input.briefInput) {
    const built = buildAiNativeBrief({ ...input.briefInput, nowMs: input.briefInput.nowMs ?? anchorNowMs });
    briefJson = built.text;
    regime = built.regime;
  } else {
    const built = buildAiNativeBrief({
      nowMs: anchorNowMs,
      triggerReason: 'scheduled',
      account: {
        equityUsd: input.equityUsd,
        availableMarginUsd: input.availableMarginUsd,
        openRiskUsd: input.existingRiskUsd,
        maxLeverage: input.maxLeverage,
        maxSingleRiskPct: input.maxSingleRiskPct,
        maxTotalRiskPct: input.maxTotalRiskPct,
      },
      openPositions: input.openPositions,
    });
    briefJson = built.text;
    regime = built.regime;
  }

  const toolCtx: AiNativeToolCycleContext = {
    traderId: input.traderId,
    equityUsd: input.equityUsd,
    availableMarginUsd: input.availableMarginUsd,
    existingRiskUsd: input.existingRiskUsd,
    openPositions: input.openPositions,
    pendingSymbols: input.pendingSymbols,
    maxLeverage: input.maxLeverage,
    maxSingleRiskPct: input.maxSingleRiskPct,
    maxTotalRiskPct: input.maxTotalRiskPct,
    minStopLossFeeMultiple: input.minStopLossFeeMultiple,
    minLiqToSlMultiple: input.minLiqToSlMultiple,
    takerFeeRate: input.takerFeeRate,
    makerFeeRate: input.makerFeeRate,
    nowMs: anchorNowMs,
  };
  const state = createAiNativeToolCycleState();
  if (input.briefInput?.universeRows) {
    state.universeRowsCache = input.briefInput.universeRows;
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: AI_NATIVE_SYSTEM_PROMPT },
    { role: 'user', content: briefJson },
  ];

  // 超时与外部中止信号联动
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => {
    controller.abort(input.signal?.reason);
  };
  if (input.signal) {
    if (input.signal.aborted) {
      controller.abort(input.signal.reason);
    } else {
      input.signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`ai_native cycle timeout after ${timeoutMs}ms`));
  }, timeoutMs);

  const toolTrace: AiNativeToolTraceEntry[] = [];
  const reasoningParts: string[] = [];
  const ttftSamples: number[] = [];
  let totalLatencyMs = 0;
  let totalPrompt: number | null = null;
  let totalCompletion: number | null = null;
  let totalCached: number | null = null;
  let totalReasoning: number | null = null;
  let roundsUsed = 0;
  let toolCallsUsed = 0;
  let lastAssistantText = '';
  let degradedReason: string | undefined;

  const avgTtft = (): number | null =>
    ttftSamples.length > 0
      ? Math.round(ttftSamples.reduce((s, v) => s + v, 0) / ttftSamples.length)
      : null;

  try {
    for (let round = 1; round <= maxRounds; round += 1) {
      const remainingMs = deadlineMs - nowFn();
      if (controller.signal.aborted) {
        degradedReason = timedOut ? 'timeout' : 'aborted';
        break;
      }
      if (remainingMs <= 0) {
        timedOut = true;
        degradedReason = 'timeout';
        break;
      }

      const isFinalRound = round === maxRounds;
      const isBudgetExhausted = toolCallsUsed >= maxToolCallsPerCycle;
      const isDeadlineNear = remainingMs < finalizeReserveMs;
      const forceFinalize = isFinalRound || isBudgetExhausted || isDeadlineNear;

      if (forceFinalize && round > 1 && messages[messages.length - 1]?.role !== 'user') {
        const why = isDeadlineNear
          ? '本轮剩余时间不足 15 秒'
          : isBudgetExhausted
            ? `本轮工具调用次数已达上限（${maxToolCallsPerCycle} 次）`
            : `已进入最终回合（第 ${round}/${maxRounds} 轮）`;
        messages.push({
          role: 'user',
          content: `${why}，请立即调用 \`finalize\` 工具提交本轮完整结构化决策（覆盖所有当前持仓），勿再调用其它工具。`,
        });
      }

      const toolChoice: ToolChoice = forceFinalize
        ? { type: 'function', name: 'finalize' }
        : 'auto';

      let res: Awaited<ReturnType<ManagedChatModel['chat']>>;
      try {
        res = await deps.model.chat(messages, {
          signal: controller.signal,
          ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
          tools: AI_NATIVE_TOOL_SPECS,
          toolChoice,
        });
      } catch (err) {
        if (timedOut || nowFn() >= deadlineMs) {
          degradedReason = 'timeout';
        } else if (controller.signal.aborted || isAbortError(err)) {
          degradedReason = input.signal?.aborted ? 'aborted' : 'timeout';
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          degradedReason = `model_error: ${msg}`;
          log.warn(`ai_native #${input.traderId} 第 ${round} 轮模型调用失败：${msg}`);
        }
        break;
      }

      roundsUsed += 1;
      totalLatencyMs += Number.isFinite(res.latencyMs) ? Math.max(0, res.latencyMs) : 0;
      if (typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs) && res.ttftMs > 0) {
        ttftSamples.push(res.ttftMs);
      }
      totalPrompt = addNullable(totalPrompt, res.usage.promptTokens);
      totalCompletion = addNullable(totalCompletion, res.usage.completionTokens);
      totalCached = addNullable(totalCached, res.usage.cachedTokens);
      totalReasoning = addNullable(totalReasoning, res.usage.reasoningTokens);

      const cleanText = typeof res.text === 'string' ? res.text.trim() : '';
      if (cleanText.length > 0) {
        lastAssistantText = cleanText;
        reasoningParts.push(cleanText);
      }
      if (typeof res.reasoningContent === 'string' && res.reasoningContent.trim().length > 0) {
        // 仅用于最终推理摘要留档时截断，messages 里原样完整回传
        if (cleanText.length === 0) {
          reasoningParts.push(res.reasoningContent.trim().slice(0, 600));
        }
      }

      const calls: ToolCall[] = Array.isArray(res.toolCalls) ? res.toolCalls : [];

      if (calls.length === 0) {
        // 原样保留 DeepSeek reasoningContent 与 Anthropic thinkingBlocks
        messages.push({
          role: 'assistant',
          content: res.text,
          ...(res.reasoningContent !== undefined ? { reasoningContent: res.reasoningContent } : {}),
          ...(res.thinkingBlocks !== undefined ? { thinkingBlocks: res.thinkingBlocks } : {}),
        });
        input.onRoundEvent?.({
          round,
          forcedFinalize: forceFinalize,
          toolNames: [],
          toolCallsUsed,
        });
        if (forceFinalize) {
          degradedReason = isDeadlineNear
            ? 'timeout_no_finalize'
            : isBudgetExhausted
              ? 'tool_budget_no_finalize'
              : 'max_rounds_no_finalize';
          break;
        }
        messages.push({
          role: 'user',
          content: '请调用 `finalize` 工具提交本轮最终结构化决策（或先并行调用只读分析工具），不得仅输出纯文本结束。',
        });
        continue;
      }

      // 关键多供应商协议不变量：
      // 原样保留 `reasoningContent`（DeepSeek）、`thinkingBlocks`（Anthropic）与 `calls[i].thoughtSignature`（Gemini）
      messages.push({
        role: 'assistant',
        content: res.text,
        ...(res.reasoningContent !== undefined ? { reasoningContent: res.reasoningContent } : {}),
        ...(res.thinkingBlocks !== undefined ? { thinkingBlocks: res.thinkingBlocks } : {}),
        toolCalls: calls,
      });

      // 切分预算内调用与超预算调用（`finalize` 永远豁免预算；每个 `toolCallId` 必须获得 `role: 'tool'` 回复）
      const remainingBudget = Math.max(0, maxToolCallsPerCycle - toolCallsUsed);
      const runnableCalls: ToolCall[] = [];
      const runnableIndices: number[] = [];
      const rejectedByBudget = new Map<number, string>();
      let nonFinalizePlanned = 0;

      calls.forEach((call, idx) => {
        if (call.name === 'finalize') {
          runnableCalls.push(call);
          runnableIndices.push(idx);
          return;
        }
        if (forceFinalize) {
          rejectedByBudget.set(
            idx,
            '当前已处于强制 finalize 回合，已拒绝其它工具调用；请立即调用 finalize 拍板。',
          );
          return;
        }
        if (nonFinalizePlanned >= remainingBudget) {
          rejectedByBudget.set(
            idx,
            `本轮非 finalize 工具调用已达上限（${maxToolCallsPerCycle} 次），请基于已有数据立即调用 finalize。`,
          );
          return;
        }
        nonFinalizePlanned += 1;
        runnableCalls.push(call);
        runnableIndices.push(idx);
      });

      const batchResults = await executeAiNativeToolBatch({
        round,
        calls: runnableCalls,
        deps,
        ctx: toolCtx,
        state,
      });

      const byOriginalIdx = new Map<number, (typeof batchResults)[number]>();
      runnableIndices.forEach((origIdx, bIdx) => {
        byOriginalIdx.set(origIdx, batchResults[bIdx]!);
      });

      for (let idx = 0; idx < calls.length; idx += 1) {
        const call = calls[idx]!;
        const budgetErr = rejectedByBudget.get(idx);
        if (budgetErr !== undefined) {
          const content = serializeToolResult({ ok: false, error: budgetErr });
          toolTrace.push({
            round,
            callId: call.id,
            toolName: call.name,
            args: {},
            resultSummary: content,
            ok: false,
            error: budgetErr,
            cached: false,
            durationMs: 0,
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content,
          });
          continue;
        }

        const execRes = byOriginalIdx.get(idx)!;
        toolTrace.push(execRes.traceEntry);
        if (call.name !== 'finalize' && !(execRes.cached && AI_NATIVE_READ_ONLY_TOOLS.has(call.name))) {
          toolCallsUsed += 1;
        }
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: execRes.content,
        });
      }

      input.onRoundEvent?.({
        round,
        forcedFinalize: forceFinalize,
        toolNames: calls.map((c) => c.name),
        toolCallsUsed,
      });

      if (state.finalized) {
        break;
      }

      // 若已强制 `finalize` 但模型仍未调用 `finalize`，则避免继续死循环
      if (forceFinalize && isFinalRound) {
        degradedReason = 'max_rounds_exceeded';
        break;
      }
      if (forceFinalize && (isDeadlineNear || nowFn() >= deadlineMs)) {
        degradedReason = 'timeout_no_finalize';
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener('abort', onParentAbort);
    }
  }

  const wallLatencyMs = Math.max(totalLatencyMs, Math.max(0, Math.round(nowFn() - cycleStartMs)));
  const costUsd = computeUsageCostUsd(
    {
      promptTokens: totalPrompt,
      completionTokens: totalCompletion,
      cachedTokens: totalCached,
      reasoningTokens: totalReasoning,
    },
    input.modelId,
    input.pricing,
  );
  const usage: AiNativeUsage = {
    promptTokens: totalPrompt,
    completionTokens: totalCompletion,
    cachedTokens: totalCached,
    reasoningTokens: totalReasoning,
    costUsd,
  };

  if (state.finalized) {
    const fin: AiNativeFinalizePayload = state.finalized;
    const notesStore = deps.notesStore ?? managedNotesStore;
    for (const [sym, ce] of state.stagedNoteCounterexamples) {
      try {
        notesStore.recordCounterexample(input.traderId, sym, ce.reason, ce.nowMs);
      } catch (err) {
        log.warn(
          `ai_native #${input.traderId} 写入笔记反例失败（${sym}，忽略）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 合并同轮 `update_thesis` 暂存与 `finalize.decisions[].thesis` 内联论点
    const mergedTheses = new Map<string, AiNativePendingThesisUpdate>();
    for (const [sym, th] of fin.inlineTheses) {
      mergedTheses.set(sym, th);
    }
    for (const [sym, th] of state.pendingThesisUpdates) {
      mergedTheses.set(sym, mergeThesisUpdates(mergedTheses.get(sym), th));
    }

    // 已有持仓且本轮非平仓/加减仓动作：尝试直接落地论点；新开仓或变更持仓留在 pendingThesisUpdates 待成交确认
    const deferredTheses = new Map<string, AiNativePendingThesisUpdate>();
    const thesisStore = deps.thesisStore;
    for (const [sym, update] of mergedTheses) {
      const canFlushNow =
        update.isOpenPosition &&
        !fin.mutatingSymbols.has(sym) &&
        update.side !== null &&
        update.entryPrice !== null &&
        update.entryPrice > 0;
      if (canFlushNow) {
        const targetStore = thesisStore ?? managedThesisStore;
        try {
          applyAiNativePendingThesisUpdate(update, {}, targetStore);
        } catch (err) {
          log.warn(
            `ai_native #${input.traderId} 落地持仓论点失败（${sym}，保留在 pendingThesisUpdates）：${err instanceof Error ? err.message : String(err)}`,
          );
          deferredTheses.set(sym, update);
        }
      } else {
        deferredTheses.set(sym, update);
      }
    }

    // 若 finalize 新开仓已有 side/stopLoss/limitPrice，补全暂存论点的元数据
    for (const dec of fin.decisions) {
      if (dec.action === 'open_long' || dec.action === 'open_short') {
        const norm = normalizeSymbol(dec.symbol);
        const pending = deferredTheses.get(norm);
        if (pending) {
          deferredTheses.set(norm, {
            ...pending,
            side: pending.side ?? (dec.action === 'open_long' ? 'long' : 'short'),
            entryPrice: pending.entryPrice ?? (dec.limitPrice ?? null),
            initialStopLoss: pending.initialStopLoss ?? dec.stopLoss,
          });
        }
      }
    }

    const combinedReasoning =
      reasoningParts.length > 0
        ? `${fin.marketSummary}\n\n${reasoningParts.slice(-3).join('\n')}`.trim()
        : fin.marketSummary;

    return {
      decisions: fin.decisions,
      marketSummary: fin.marketSummary,
      reasoning: combinedReasoning,
      skippedCandidates: fin.skippedCandidates,
      toolTrace,
      scheduledCheck: state.scheduledCheck,
      pendingThesisUpdates: deferredTheses,
      discoveredSymbols: Array.from(state.discoveredSymbols),
      briefJson,
      messagesSnapshot: createCompactMessagesSnapshot(messages),
      usage,
      latencyMs: wallLatencyMs,
      ttftMs: avgTtft(),
      roundsUsed,
      toolCallsUsed,
      usedFinalizeTool: true,
      regime,
      text: formatLegacyEnvelope(fin.marketSummary, fin.decisions),
    };
  }

  // 降级兜底：严禁提交未成轮的笔记反例或论点，自动为所有现有持仓补齐 `hold`
  const resolvedDegraded = degradedReason ?? 'max_rounds_exceeded';
  const fallbackSummary =
    lastAssistantText.slice(0, 300) ||
    `未能在预算内收到 finalize（原因：${resolvedDegraded}），按安全不变量保持现有持仓并观望。`;
  const fallback = buildAiNativeFinalizePayload(
    { marketSummary: fallbackSummary, decisions: [] },
    toolCtx,
    state.universeRowsCache,
  );

  return {
    decisions: fallback.decisions,
    marketSummary: fallback.marketSummary,
    reasoning: fallbackSummary,
    skippedCandidates: [],
    toolTrace,
    scheduledCheck: state.scheduledCheck,
    pendingThesisUpdates: new Map(),
    discoveredSymbols: Array.from(state.discoveredSymbols),
    briefJson,
    messagesSnapshot: createCompactMessagesSnapshot(messages),
    usage,
    latencyMs: wallLatencyMs,
    ttftMs: avgTtft(),
    roundsUsed,
    toolCallsUsed,
    usedFinalizeTool: false,
    regime,
    text: formatLegacyEnvelope(fallback.marketSummary, fallback.decisions),
    degradedReason: resolvedDegraded,
  };
}
