/**
 * AI 原生（实验）模式（`ai_native`）自进化反思与微调轨迹导出模块（`packages/server/src/ainative/reflection.ts`）。
 *
 * 包含 3 个核心闭环：
 * 1. **延迟真相复盘（`runDelayedCounterfactualReview`）**：
 *    在 `trade_counterfactuals` 回填 `+4h / +12h` 后二次核验离场质量（躲坑 / 过早止损 / 过早离场 / 理想落袋 / 中性），
 *    可选调用 LLM 提炼因果教训（无模型或失败时确定性降级），写入/更新 `agent_memory`（`verifiedByCf = true`）。
 * 2. **周期性统计反思（`shouldRunPlaybookReflection` / `buildPlaybookAttributionStats` / `runPlaybookReflection`）**：
 *    每累计 10 笔新平仓或满 72h 且有 ≥1 笔新成交时，先由纯函数按 `playbook × regime × side` 聚合真实统计，
 *    再交给 LLM 通过 `update_playbook` 修订 `ai_playbook_rules`（强约束 `sampleCount ≥ 5` / 最多 12 条活跃 / 3 次反例退休）。
 * 3. **标准化微调 / RL 数据集导出（`formatTrajectoryJsonlLine` / `formatTrajectoriesAsJsonl`）**：
 *    输出 OpenAI SFT（`openai_sft`）与 GRPO RL（`rl_reward`）兼容 NDJSON 行，对齐真实成交与反事实 `reward` 标签。
 */

import {
  AI_NATIVE_SAFETY_BOUNDS,
  closeReasonLabel,
  normalizeAiNativePlaybook,
  type AiNativePlaybookRule,
  type AiNativePlaybookTag,
  type AiSkippedOutcomeView,
  type AiTrajectoryView,
  type CounterfactualVerdict,
  type PositionSide,
  type TradeCounterfactualView,
  type TradeRecord,
} from '@aq/shared';

import type { ChatMessage } from '../llm/types.js';
import { createLogger } from '../logger.js';
import { safeParseArgs, type ManagedChatModel } from '../managed/engine.js';
import { parseReviewJson, type ReviewModelPort } from '../managed/tradeReview.js';
import { agentMemory } from '../store/agentStore.js';
import { aiPlaybookRules } from '../store/aiNativeStore.js';
import { AI_NATIVE_SYSTEM_PROMPT } from './prompt.js';
import {
  AI_NATIVE_TOOL_SPECS,
  AI_NATIVE_UPDATE_PLAYBOOK_TOOL_SPEC,
  type AiNativePlaybookStorePort,
} from './tools.js';

const log = createLogger('managed:review');

/** 触发周期性策略手册反思的新增平仓笔数门槛。 */
export const PLAYBOOK_REFLECTION_TRADE_THRESHOLD = 10;

/** 触发周期性策略手册反思的时间门槛（小时，需同时满足 `closedTradesSinceLast >= 1`）。 */
export const PLAYBOOK_REFLECTION_HOURS_THRESHOLD = 72;

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function round2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function round3(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
}

function round4(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10_000) / 10_000 : 0;
}

function fmtSignedPct(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function asFinite(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function asText(v: unknown, maxLen?: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  return maxLen !== undefined && trimmed.length > maxLen
    ? `${trimmed.slice(0, Math.max(1, maxLen - 1))}…`
    : trimmed;
}

/* -------------------------------------------------------------------------- */
/*  1. Delayed Counterfactual Review (`verifiedByCf = true`)                   */
/* -------------------------------------------------------------------------- */

export type DelayedCounterfactualVerdict =
  | 'dodged_loss'
  | 'premature_stop'
  | 'premature_exit'
  | 'optimal_capture'
  | 'neutral_exit';

const DELAYED_VERDICT_LABELS: Record<DelayedCounterfactualVerdict, string> = {
  dodged_loss: '有效躲坑',
  premature_stop: '止损偏窄被洗',
  premature_exit: '过早主动离场',
  optimal_capture: '理想落袋',
  neutral_exit: '离场后横盘中性',
};

export interface DelayedCounterfactualReviewInput {
  traderId: number;
  tradeId: number;
  symbol: string;
  side: PositionSide;
  entryPrice: number;
  exitPrice: number;
  netPnl: number;
  closeReason: string;
  playbook?: AiNativePlaybookTag | null;
  regime?: string | null;
  holdMinutes?: number | null;
  entryReasoning?: string | null;
  counterfactual: {
    price4h: number | null;
    price12h: number | null;
    delta4hPct: number | null;
    delta12hPct: number | null;
    mfeAfter12hPct?: number | null;
    maeAfter12hPct?: number | null;
    verdict?: CounterfactualVerdict | null;
  };
}

export interface AgentMemoryStorePort {
  updateCounterfactual(input: {
    tradeId: number;
    cfVerdict: string | null;
    verifiedByCf?: boolean;
    lesson?: string;
    tags?: string[];
  }): boolean;
  insert(input: {
    traderId: number;
    tradeId: number;
    symbol: string;
    closeReason: string;
    netPnl: number;
    lesson: string;
    tags: string[];
    verifiedByCf?: boolean;
    cfVerdict?: string | null;
  }): boolean;
}

export interface DelayedCounterfactualReviewDeps {
  /** 可选 LLM 端口；省略或调用失败时自动走纯确定性真相复盘。 */
  model?: ReviewModelPort | null;
  /** 可选记忆存储端口（默认 `agentMemory`）。 */
  memoryStore?: AgentMemoryStorePort;
  signal?: AbortSignal;
}

export interface DelayedCounterfactualReviewResult {
  ok: boolean;
  usedLlm: boolean;
  tradeId: number;
  cfVerdict: DelayedCounterfactualVerdict;
  lesson: string;
  tags: string[];
  action: 'updated' | 'inserted' | 'noop';
  error?: string;
}

const STOP_CLOSE_REASONS = new Set([
  'stop_loss',
  'thesis_mae_stop',
  'thesis_time_stop',
  'liquidated',
]);

/**
 * 纯函数：根据平仓原因、盈亏与 `+4h / +12h` 方向性反事实涨跌幅给出细粒度延迟真相裁决。
 */
export function classifyDelayedCounterfactualVerdict(
  input: Pick<DelayedCounterfactualReviewInput, 'closeReason' | 'netPnl' | 'counterfactual'>,
): DelayedCounterfactualVerdict {
  const cf = input.counterfactual;
  const anchor = cf.delta12hPct ?? cf.delta4hPct;
  const mfe = cf.mfeAfter12hPct ?? null;
  const mae = cf.maeAfter12hPct ?? null;
  const isStop = STOP_CLOSE_REASONS.has(input.closeReason);
  const isTakeProfit = input.closeReason === 'take_profit';

  const base: CounterfactualVerdict =
    cf.verdict === 'saved_loss' || cf.verdict === 'cut_winner' || cf.verdict === 'neutral'
      ? cf.verdict
      : anchor === null
        ? 'neutral'
        : !isTakeProfit &&
            input.closeReason !== 'manual_partial' &&
            (anchor >= 1.5 || (mfe !== null && mfe >= 2.5 && anchor >= 0.5))
          ? 'cut_winner'
          : anchor <= -1.5 || (mae !== null && mae >= 2.5 && anchor <= -0.5)
            ? 'saved_loss'
            : 'neutral';

  if (isTakeProfit || (input.netPnl > 0 && base === 'saved_loss')) {
    return 'optimal_capture';
  }
  if (base === 'saved_loss') {
    return 'dodged_loss';
  }
  if (base === 'cut_winner') {
    return isStop ? 'premature_stop' : 'premature_exit';
  }
  if (input.netPnl > 0 && anchor !== null && anchor <= 0.8) {
    return 'optimal_capture';
  }
  return 'neutral_exit';
}

function buildDeterministicDelayedLesson(
  input: DelayedCounterfactualReviewInput,
  verdict: DelayedCounterfactualVerdict,
): { lesson: string; tags: string[] } {
  const cf = input.counterfactual;
  const sideCn = input.side === 'long' ? '多单' : '空单';
  const reasonCn = closeReasonLabel(input.closeReason, input.netPnl);
  const pnlStr = `${input.netPnl >= 0 ? '+' : ''}${input.netPnl.toFixed(4)}U`;
  const horizonStr = `+4h ${fmtSignedPct(cf.delta4hPct)} / +12h ${fmtSignedPct(cf.delta12hPct)}`;
  const playbookPart = input.playbook ? `[${input.playbook}]` : '';

  let advice: string;
  switch (verdict) {
    case 'dodged_loss':
      advice = '离场后行情继续逆行，本次止损/离场有效避免更大回撤，应反思入场位置而非嫌止损过紧。';
      break;
    case 'premature_stop':
      advice = '触损后行情顺原方向反抽走强，提示止损距离可能贴近噪音区或入场偏早，下次评估放宽至结构外侧并按 riskPct 等比例缩仓。';
      break;
    case 'premature_exit':
      advice = '主动平仓后行情沿原方向继续推进，疑似过早下车截断利润，后续盈利单未见结构失效优先用追踪止损持有。';
      break;
    case 'optimal_capture':
      advice = '盈利离场后行情回落或走平，本次兑现节奏较理想。';
      break;
    case 'neutral_exit':
    default:
      advice = '离场后走势横盘震荡，离场时机整体中性。';
      break;
  }

  const lesson = `[CF核验·${DELAYED_VERDICT_LABELS[verdict]}] ${input.symbol}${sideCn}${playbookPart}（${reasonCn}，净 ${pnlStr}）：平仓后 ${horizonStr}。${advice}`;
  const tags = [
    `cf:${verdict}`,
    DELAYED_VERDICT_LABELS[verdict],
    ...(input.playbook ? [`playbook:${input.playbook}`] : []),
    ...(input.regime ? [`regime:${input.regime}`] : []),
  ];
  return { lesson, tags };
}

const DELAYED_REVIEW_SYSTEM_PROMPT = [
  '你是自动交易系统的「延迟真相复盘」模块，负责在平仓 +4h/+12h 反事实 K 线就绪后核验离场质量。',
  '铁律：',
  '1. 只依据给定真实成交与 +4h/+12h 后续涨跌幅下结论，严禁编造价位或事后诸葛亮鼓吹微利过早保本。',
  '2. 明确区分「入场方向错（有效躲坑）」与「方向对但止损过窄/过早平仓」。',
  '3. 只输出一个合法 JSON 对象，禁止 markdown 代码块与额外解释：',
  '{"lesson":"一句话可复用因果结论（≤160字）","tags":["标签1","标签2"]}',
].join('\n');

/**
 * 反事实回填完成后的延迟真相复盘（支持可选 LLM + 确定性降级，永不抛异常）。
 */
export async function runDelayedCounterfactualReview(
  deps: DelayedCounterfactualReviewDeps,
  input: DelayedCounterfactualReviewInput,
): Promise<DelayedCounterfactualReviewResult> {
  const cfVerdict = classifyDelayedCounterfactualVerdict(input);
  const fallback = buildDeterministicDelayedLesson(input, cfVerdict);

  let lesson = fallback.lesson;
  let tags = [...fallback.tags];
  let usedLlm = false;
  let llmError: string | undefined;

  if (deps.model) {
    try {
      const cf = input.counterfactual;
      const userPrompt = [
        `标的：${input.symbol}（${input.side === 'long' ? '多头' : '空头'}）`,
        ...(input.playbook ? [`剧本：${input.playbook}`] : []),
        ...(input.regime ? [`大盘格局：${input.regime}`] : []),
        `开仓 ${input.entryPrice} → 平仓 ${input.exitPrice}，净盈亏 ${input.netPnl.toFixed(4)} USDT`,
        `平仓原因：${closeReasonLabel(input.closeReason, input.netPnl)}（${input.closeReason}）`,
        ...(input.holdMinutes != null ? [`持仓时长：${input.holdMinutes.toFixed(1)} 分钟`] : []),
        `平仓后反事实走势（相对离场价沿原方向）：+4h ${fmtSignedPct(cf.delta4hPct)}（价 ${cf.price4h ?? '—'}），+12h ${fmtSignedPct(cf.delta12hPct)}（价 ${cf.price12h ?? '—'}）`,
        ...(cf.mfeAfter12hPct != null || cf.maeAfter12hPct != null
          ? [`12h 内极值：顺向 MFE ${fmtSignedPct(cf.mfeAfter12hPct)} / 逆向 MAE ${fmtSignedPct(cf.maeAfter12hPct)}`]
          : []),
        `客观初判：${cfVerdict}（${DELAYED_VERDICT_LABELS[cfVerdict]}）`,
        ...(input.entryReasoning ? [`原入场理由：${input.entryReasoning.slice(0, 260)}`] : []),
      ].join('\n');

      const res = await deps.model.complete(DELAYED_REVIEW_SYSTEM_PROMPT, userPrompt, {
        signal: deps.signal,
      });
      const parsed = parseReviewJson(res.text);
      const llmLesson = parsed ? asText(parsed.lesson, 260) : undefined;
      if (llmLesson) {
        lesson = llmLesson;
        const llmTags = Array.isArray(parsed?.tags)
          ? parsed.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : [];
        tags = Array.from(new Set([...fallback.tags, ...llmTags.map((t) => t.trim())])).slice(0, 6);
        usedLlm = true;
      } else {
        llmError = 'LLM 延迟复盘未返回有效 lesson JSON，已降级为确定性结论';
      }
    } catch (err) {
      llmError = err instanceof Error ? err.message : String(err);
      log.warn(`延迟反事实复盘 LLM 失败（trade #${input.tradeId}，已确定性降级）：${llmError}`);
    }
  }

  const memoryStore = deps.memoryStore ?? agentMemory;
  try {
    const updated = memoryStore.updateCounterfactual({
      tradeId: input.tradeId,
      cfVerdict,
      verifiedByCf: true,
      lesson,
      tags,
    });
    if (updated) {
      return {
        ok: true,
        usedLlm,
        tradeId: input.tradeId,
        cfVerdict,
        lesson,
        tags,
        action: 'updated',
        ...(llmError ? { error: llmError } : {}),
      };
    }
    const inserted = memoryStore.insert({
      traderId: input.traderId,
      tradeId: input.tradeId,
      symbol: input.symbol,
      closeReason: input.closeReason,
      netPnl: input.netPnl,
      lesson,
      tags,
      verifiedByCf: true,
      cfVerdict,
    });
    return {
      ok: true,
      usedLlm,
      tradeId: input.tradeId,
      cfVerdict,
      lesson,
      tags,
      action: inserted ? 'inserted' : 'noop',
      ...(llmError ? { error: llmError } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`延迟反事实复盘落库失败（trade #${input.tradeId}）：${msg}`);
    return {
      ok: false,
      usedLlm,
      tradeId: input.tradeId,
      cfVerdict,
      lesson,
      tags,
      action: 'noop',
      error: msg,
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  2. Playbook Attribution & Low-Frequency Statistical Reflection             */
/* -------------------------------------------------------------------------- */

export interface PlaybookReflectionTriggerStats {
  closedTradesSinceLast: number;
  hoursSinceLast: number;
}

/**
 * 判断是否应当触发一次低频统计级策略手册反思：
 * - `closedTradesSinceLast >= 10`，或
 * - `hoursSinceLast >= 72` 且 `closedTradesSinceLast >= 1`。
 */
export function shouldRunPlaybookReflection(stats: PlaybookReflectionTriggerStats): boolean {
  const tradesCount = Number.isFinite(stats.closedTradesSinceLast) ? stats.closedTradesSinceLast : 0;
  const hours = Number.isFinite(stats.hoursSinceLast) ? stats.hoursSinceLast : 0;
  if (tradesCount >= PLAYBOOK_REFLECTION_TRADE_THRESHOLD) return true;
  if (hours >= PLAYBOOK_REFLECTION_HOURS_THRESHOLD && tradesCount >= 1) return true;
  return false;
}

export interface AttributionTradeInput
  extends Pick<TradeRecord, 'id' | 'symbol' | 'side' | 'pnl' | 'fee' | 'netPnl'> {
  playbook?: AiNativePlaybookTag | string | null;
  regime?: string | null;
  /** 可选：该笔按初始止损折算的实现 R 倍数。 */
  realizedR?: number | null;
  /** 可选：若未提供 `realizedR`，可用初始计划风险额（USDT）反推 `netPnl / initialRiskUsd`。 */
  initialRiskUsd?: number | null;
}

export interface AttributionCounterfactualInput
  extends Pick<TradeCounterfactualView, 'tradeId' | 'verdict' | 'delta4hPct' | 'delta12hPct'> {}

export interface AttributionSkippedInput
  extends Pick<AiSkippedOutcomeView, 'intendedSide' | 'playbook' | 'verdict' | 'delta4hPct' | 'delta12hPct'> {
  regime?: string | null;
}

export interface PlaybookAttributionBucket {
  key: string;
  playbook: AiNativePlaybookTag | 'untagged';
  regime: string;
  side: PositionSide;
  count: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  totalNetPnlUsd: number;
  profitSumUsd: number;
  lossAbsSumUsd: number;
  avgWinUsd: number | null;
  avgLossUsd: number | null;
  profitFactor: number | null;
  avgR: number | null;
  rSampleCount: number;
  totalFeesUsd: number;
  feeDragPct: number | null;
  cfEvaluated: number;
  cfSavedLoss: number;
  cfCutWinner: number;
  cfNeutral: number;
  cfDodgeRatePct: number | null;
  skippedTotal: number;
  skippedDecided: number;
  skippedDodgedLoss: number;
  skippedMissedWinner: number;
  skippedMissRatePct: number | null;
  tradeIds: number[];
}

export interface PlaybookAttributionRollup {
  playbook: AiNativePlaybookTag | 'untagged';
  count: number;
  wins: number;
  losses: number;
  winRatePct: number;
  totalNetPnlUsd: number;
  profitFactor: number | null;
  avgR: number | null;
  feeDragPct: number | null;
  cfDodgeRatePct: number | null;
  skippedMissRatePct: number | null;
}

export interface PlaybookAttributionReport {
  totalTrades: number;
  totalCounterfactuals: number;
  totalSkipped: number;
  overall: {
    wins: number;
    losses: number;
    winRatePct: number | null;
    totalNetPnlUsd: number;
    profitFactor: number | null;
    avgR: number | null;
    totalFeesUsd: number;
    feeDragPct: number | null;
    cfDodgeRatePct: number | null;
    skippedMissRatePct: number | null;
  };
  /** 按 `playbook × regime × side` 细粒度分组（按样本数降序）。 */
  buckets: PlaybookAttributionBucket[];
  /** 按 `playbook` 汇总视图（按样本数降序）。 */
  byPlaybook: PlaybookAttributionRollup[];
}

interface MutableBucket {
  playbook: AiNativePlaybookTag | 'untagged';
  regime: string;
  side: PositionSide;
  count: number;
  wins: number;
  losses: number;
  breakevens: number;
  totalNetPnl: number;
  profitSum: number;
  lossAbsSum: number;
  rSum: number;
  rCount: number;
  totalFees: number;
  absRawPnlSum: number;
  cfEvaluated: number;
  cfSavedLoss: number;
  cfCutWinner: number;
  cfNeutral: number;
  skippedTotal: number;
  skippedDodgedLoss: number;
  skippedMissedWinner: number;
  skippedNeutral: number;
  tradeIds: number[];
}

function resolveTradeR(t: AttributionTradeInput): number | null {
  if (typeof t.realizedR === 'number' && Number.isFinite(t.realizedR)) {
    return t.realizedR;
  }
  if (
    typeof t.initialRiskUsd === 'number' &&
    Number.isFinite(t.initialRiskUsd) &&
    t.initialRiskUsd > 0 &&
    Number.isFinite(t.netPnl)
  ) {
    return t.netPnl / t.initialRiskUsd;
  }
  return null;
}

function cleanPlaybookKey(raw: string | null | undefined): AiNativePlaybookTag | 'untagged' {
  return normalizeAiNativePlaybook(raw) ?? 'untagged';
}

function cleanRegimeKey(raw: string | null | undefined): string {
  const t = typeof raw === 'string' ? raw.trim() : '';
  return t.length > 0 ? t : 'unknown';
}

/**
 * 纯函数确定性统计聚合：按 `playbook × regime × side` 计算胜率、盈利因子、均 R、
 * 手续费磨损比、反事实躲坑率与放弃机会踏空率。
 */
export function buildPlaybookAttributionStats(
  tradeRows: readonly AttributionTradeInput[],
  counterfactuals: readonly AttributionCounterfactualInput[],
  skippedOutcomes: readonly AttributionSkippedInput[],
): PlaybookAttributionReport {
  const cfByTradeId = new Map<number, AttributionCounterfactualInput>();
  for (const cf of counterfactuals) {
    if (cf && Number.isFinite(cf.tradeId)) {
      cfByTradeId.set(cf.tradeId, cf);
    }
  }

  const bucketMap = new Map<string, MutableBucket>();
  const getOrCreate = (
    playbook: AiNativePlaybookTag | 'untagged',
    regime: string,
    side: PositionSide,
  ): MutableBucket => {
    const key = `${playbook}|${regime}|${side}`;
    let b = bucketMap.get(key);
    if (!b) {
      b = {
        playbook,
        regime,
        side,
        count: 0,
        wins: 0,
        losses: 0,
        breakevens: 0,
        totalNetPnl: 0,
        profitSum: 0,
        lossAbsSum: 0,
        rSum: 0,
        rCount: 0,
        totalFees: 0,
        absRawPnlSum: 0,
        cfEvaluated: 0,
        cfSavedLoss: 0,
        cfCutWinner: 0,
        cfNeutral: 0,
        skippedTotal: 0,
        skippedDodgedLoss: 0,
        skippedMissedWinner: 0,
        skippedNeutral: 0,
        tradeIds: [],
      };
      bucketMap.set(key, b);
    }
    return b;
  };

  let allWins = 0;
  let allLosses = 0;
  let allNetPnl = 0;
  let allProfitSum = 0;
  let allLossAbsSum = 0;
  let allRSum = 0;
  let allRCount = 0;
  let allFees = 0;
  let allAbsRawPnl = 0;
  let allCfEval = 0;
  let allCfSaved = 0;

  for (const t of tradeRows) {
    const pb = cleanPlaybookKey(t.playbook);
    const reg = cleanRegimeKey(t.regime);
    const side: PositionSide = t.side === 'short' ? 'short' : 'long';
    const b = getOrCreate(pb, reg, side);

    const net = Number.isFinite(t.netPnl) ? t.netPnl : 0;
    const fee = Number.isFinite(t.fee) ? Math.abs(t.fee) : 0;
    const absRaw = Number.isFinite(t.pnl) ? Math.abs(t.pnl) : 0;

    b.count += 1;
    b.totalNetPnl += net;
    b.totalFees += fee;
    b.absRawPnlSum += absRaw;
    b.tradeIds.push(t.id);

    allNetPnl += net;
    allFees += fee;
    allAbsRawPnl += absRaw;

    if (net > 0) {
      b.wins += 1;
      b.profitSum += net;
      allWins += 1;
      allProfitSum += net;
    } else if (net < 0) {
      b.losses += 1;
      b.lossAbsSum += Math.abs(net);
      allLosses += 1;
      allLossAbsSum += Math.abs(net);
    } else {
      b.breakevens += 1;
    }

    const r = resolveTradeR(t);
    if (r !== null) {
      b.rSum += r;
      b.rCount += 1;
      allRSum += r;
      allRCount += 1;
    }

    const cf = cfByTradeId.get(t.id);
    if (cf) {
      b.cfEvaluated += 1;
      allCfEval += 1;
      if (cf.verdict === 'saved_loss') {
        b.cfSavedLoss += 1;
        allCfSaved += 1;
      } else if (cf.verdict === 'cut_winner') {
        b.cfCutWinner += 1;
      } else {
        b.cfNeutral += 1;
      }
    }
  }

  let allSkipDecided = 0;
  let allSkipMissed = 0;
  for (const sk of skippedOutcomes) {
    const pb = cleanPlaybookKey(sk.playbook);
    const reg = cleanRegimeKey(sk.regime);
    const side: PositionSide = sk.intendedSide === 'short' ? 'short' : 'long';
    const b = getOrCreate(pb, reg, side);
    b.skippedTotal += 1;
    if (sk.verdict === 'dodged_loss') {
      b.skippedDodgedLoss += 1;
      allSkipDecided += 1;
    } else if (sk.verdict === 'missed_winner') {
      b.skippedMissedWinner += 1;
      allSkipDecided += 1;
      allSkipMissed += 1;
    } else if (sk.verdict === 'neutral') {
      b.skippedNeutral += 1;
      allSkipDecided += 1;
    }
  }

  const buckets: PlaybookAttributionBucket[] = Array.from(bucketMap.entries())
    .map(([key, b]) => {
      const skippedDecided = b.skippedDodgedLoss + b.skippedMissedWinner + b.skippedNeutral;
      return {
        key,
        playbook: b.playbook,
        regime: b.regime,
        side: b.side,
        count: b.count,
        wins: b.wins,
        losses: b.losses,
        breakevens: b.breakevens,
        winRatePct: b.count > 0 ? round2((b.wins / b.count) * 100) : 0,
        totalNetPnlUsd: round4(b.totalNetPnl),
        profitSumUsd: round4(b.profitSum),
        lossAbsSumUsd: round4(b.lossAbsSum),
        avgWinUsd: b.wins > 0 ? round4(b.profitSum / b.wins) : null,
        avgLossUsd: b.losses > 0 ? round4(b.lossAbsSum / b.losses) : null,
        profitFactor: b.lossAbsSum > 0 ? round3(b.profitSum / b.lossAbsSum) : null,
        avgR: b.rCount > 0 ? round3(b.rSum / b.rCount) : null,
        rSampleCount: b.rCount,
        totalFeesUsd: round4(b.totalFees),
        feeDragPct: b.absRawPnlSum > 0 ? round2((b.totalFees / b.absRawPnlSum) * 100) : null,
        cfEvaluated: b.cfEvaluated,
        cfSavedLoss: b.cfSavedLoss,
        cfCutWinner: b.cfCutWinner,
        cfNeutral: b.cfNeutral,
        cfDodgeRatePct: b.cfEvaluated > 0 ? round2((b.cfSavedLoss / b.cfEvaluated) * 100) : null,
        skippedTotal: b.skippedTotal,
        skippedDecided,
        skippedDodgedLoss: b.skippedDodgedLoss,
        skippedMissedWinner: b.skippedMissedWinner,
        skippedMissRatePct:
          skippedDecided > 0 ? round2((b.skippedMissedWinner / skippedDecided) * 100) : null,
        tradeIds: b.tradeIds,
      };
    })
    .sort((a, b) => b.count - a.count || b.skippedTotal - a.skippedTotal || a.key.localeCompare(b.key));

  // 按 `playbook` 二次汇总
  const pbMap = new Map<
    AiNativePlaybookTag | 'untagged',
    {
      count: number;
      wins: number;
      losses: number;
      netPnl: number;
      profitSum: number;
      lossAbsSum: number;
      rSum: number;
      rCount: number;
      fees: number;
      absRawPnl: number;
      cfEval: number;
      cfSaved: number;
      skDecided: number;
      skMissed: number;
    }
  >();
  for (const b of bucketMap.values()) {
    const cur = pbMap.get(b.playbook) ?? {
      count: 0,
      wins: 0,
      losses: 0,
      netPnl: 0,
      profitSum: 0,
      lossAbsSum: 0,
      rSum: 0,
      rCount: 0,
      fees: 0,
      absRawPnl: 0,
      cfEval: 0,
      cfSaved: 0,
      skDecided: 0,
      skMissed: 0,
    };
    cur.count += b.count;
    cur.wins += b.wins;
    cur.losses += b.losses;
    cur.netPnl += b.totalNetPnl;
    cur.profitSum += b.profitSum;
    cur.lossAbsSum += b.lossAbsSum;
    cur.rSum += b.rSum;
    cur.rCount += b.rCount;
    cur.fees += b.totalFees;
    cur.absRawPnl += b.absRawPnlSum;
    cur.cfEval += b.cfEvaluated;
    cur.cfSaved += b.cfSavedLoss;
    cur.skDecided += b.skippedDodgedLoss + b.skippedMissedWinner + b.skippedNeutral;
    cur.skMissed += b.skippedMissedWinner;
    pbMap.set(b.playbook, cur);
  }

  const byPlaybook: PlaybookAttributionRollup[] = Array.from(pbMap.entries())
    .map(([playbook, c]) => ({
      playbook,
      count: c.count,
      wins: c.wins,
      losses: c.losses,
      winRatePct: c.count > 0 ? round2((c.wins / c.count) * 100) : 0,
      totalNetPnlUsd: round4(c.netPnl),
      profitFactor: c.lossAbsSum > 0 ? round3(c.profitSum / c.lossAbsSum) : null,
      avgR: c.rCount > 0 ? round3(c.rSum / c.rCount) : null,
      feeDragPct: c.absRawPnl > 0 ? round2((c.fees / c.absRawPnl) * 100) : null,
      cfDodgeRatePct: c.cfEval > 0 ? round2((c.cfSaved / c.cfEval) * 100) : null,
      skippedMissRatePct: c.skDecided > 0 ? round2((c.skMissed / c.skDecided) * 100) : null,
    }))
    .sort((a, b) => b.count - a.count || a.playbook.localeCompare(b.playbook));

  return {
    totalTrades: tradeRows.length,
    totalCounterfactuals: counterfactuals.length,
    totalSkipped: skippedOutcomes.length,
    overall: {
      wins: allWins,
      losses: allLosses,
      winRatePct: tradeRows.length > 0 ? round2((allWins / tradeRows.length) * 100) : null,
      totalNetPnlUsd: round4(allNetPnl),
      profitFactor: allLossAbsSum > 0 ? round3(allProfitSum / allLossAbsSum) : null,
      avgR: allRCount > 0 ? round3(allRSum / allRCount) : null,
      totalFeesUsd: round4(allFees),
      feeDragPct: allAbsRawPnl > 0 ? round2((allFees / allAbsRawPnl) * 100) : null,
      cfDodgeRatePct: allCfEval > 0 ? round2((allCfSaved / allCfEval) * 100) : null,
      skippedMissRatePct: allSkipDecided > 0 ? round2((allSkipMissed / allSkipDecided) * 100) : null,
    },
    buckets,
    byPlaybook,
  };
}

export interface PlaybookReflectionMutation {
  action: 'upsert' | 'retire' | 'record_counterexample';
  ruleKey: string;
  version: number;
  status: string;
  autoRetired?: boolean;
}

export interface PlaybookReflectionRejection {
  action: string;
  ruleKey: string;
  code: string;
  reason: string;
}

export interface PlaybookReflectionDeps {
  model: ManagedChatModel;
  playbookStore?: AiNativePlaybookStorePort;
  now?: () => number;
}

export interface PlaybookReflectionInput {
  traderId: number;
  trades: readonly AttributionTradeInput[];
  counterfactuals: readonly AttributionCounterfactualInput[];
  skippedOutcomes: readonly AttributionSkippedInput[];
  activeRules: readonly AiNativePlaybookRule[];
  /** 可选：最近已通过反事实核验的 `agent_memory` 摘要文本。 */
  verifiedLessons?: readonly string[];
  signal?: AbortSignal;
  /** 可选：是否强制调用 `update_playbook`（默认 `'auto'`，允许无显著规律时不改规则）。 */
  forceToolCall?: boolean;
}

export interface PlaybookReflectionResult {
  ok: boolean;
  summary: string;
  applied: PlaybookReflectionMutation[];
  rejected: PlaybookReflectionRejection[];
  attribution: PlaybookAttributionReport;
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    reasoningTokens: number | null;
  };
  latencyMs: number;
  error?: string;
}

const PLAYBOOK_REFLECTION_SYSTEM_PROMPT = [
  '你是「AI 原生（实验）」交易员的周期性统计反思模块。',
  '你的职责：基于代码精确聚合的 playbook × regime × side 真实大样本统计，审慎修订本机持久化策略手册（ai_playbook_rules）。',
  '硬规则：',
  `1. 只有样本量 sampleCount ≥ ${AI_NATIVE_SAFETY_BOUNDS.playbookMinSampleCount} 的统计规律才允许 upsert；样本不足严禁沉淀新原则，以免把短期噪音固化成教条。`,
  `2. 单机最多保留 ${AI_NATIVE_SAFETY_BOUNDS.playbookMaxActiveRules} 条活跃原则；被新样本证伪的旧原则请调用 record_counterexample（满 ${AI_NATIVE_SAFETY_BOUNDS.playbookMaxCounterexamples} 次自动退休）或 retire。`,
  '3. 策略手册只影响策略偏好，永远无权修改 RiskEngine 物理安全带（必挂 SL / 5% 单笔 / 20% 总风险 / 2.5×SL 强平距）。',
  '4. 若当前数据不足或现有原则已充分覆盖，可以直接用简明中文总结且不调用任何工具。',
].join('\n');

/**
 * 低频异步统计反思：喂入 `buildPlaybookAttributionStats` 与活跃规则，
 * 执行模型发起的 `update_playbook` 工具调用并严格守住 `sampleCount >= 5` / 12 条上限 / 3 反例退休。
 * 永不向调用方抛异常。
 */
export async function runPlaybookReflection(
  deps: PlaybookReflectionDeps,
  input: PlaybookReflectionInput,
): Promise<PlaybookReflectionResult> {
  const attribution = buildPlaybookAttributionStats(
    input.trades,
    input.counterfactuals,
    input.skippedOutcomes,
  );
  const playbookStore = deps.playbookStore ?? aiPlaybookRules;
  const nowMs = (deps.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const applied: PlaybookReflectionMutation[] = [];
  const rejected: PlaybookReflectionRejection[] = [];

  const userPayload = {
    traderId: input.traderId,
    generatedAt: nowIso,
    constraints: {
      minSampleCount: AI_NATIVE_SAFETY_BOUNDS.playbookMinSampleCount,
      maxActiveRules: AI_NATIVE_SAFETY_BOUNDS.playbookMaxActiveRules,
      maxCounterexamplesBeforeRetire: AI_NATIVE_SAFETY_BOUNDS.playbookMaxCounterexamples,
    },
    overall: attribution.overall,
    byPlaybook: attribution.byPlaybook,
    buckets: attribution.buckets.slice(0, 24).map((b) => ({
      ...b,
      tradeIds: b.tradeIds.slice(-15),
    })),
    activeRules: input.activeRules.map((r) => ({
      ruleKey: r.ruleKey,
      version: r.version,
      title: r.title,
      condition: r.conditionText,
      guidance: r.guidanceText,
      sampleCount: r.sampleCount,
      counterexamples: r.counterexamples,
      effectiveWeight: round3(r.effectiveWeight),
    })),
    ...(input.verifiedLessons && input.verifiedLessons.length > 0
      ? { verifiedLessons: input.verifiedLessons.slice(0, 10) }
      : {}),
  };

  const messages: ChatMessage[] = [
    { role: 'system', content: PLAYBOOK_REFLECTION_SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(userPayload) },
  ];

  try {
    const res = await deps.model.chat(messages, {
      signal: input.signal,
      tools: [AI_NATIVE_UPDATE_PLAYBOOK_TOOL_SPEC],
      toolChoice: input.forceToolCall
        ? { type: 'function', name: 'update_playbook' }
        : 'auto',
    });

    const calls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
    for (const call of calls) {
      if (call.name !== 'update_playbook') {
        rejected.push({
          action: call.name,
          ruleKey: '',
          code: 'invalid_tool',
          reason: `反思阶段仅允许调用 update_playbook，忽略 ${call.name}`,
        });
        continue;
      }
      const parsed = safeParseArgs(call.arguments);
      if (!parsed.ok) {
        rejected.push({
          action: 'unknown',
          ruleKey: '',
          code: 'invalid_input',
          reason: `参数 JSON 解析失败: ${parsed.error}`,
        });
        continue;
      }
      const args = parsed.args;
      const action = asText(args.action) ?? '';
      const ruleKey = asText(args.ruleKey ?? args.rule_key, 64) ?? '';

      if (action === 'retire') {
        const out = playbookStore.setStatus(input.traderId, ruleKey, 'retired', {
          changeNote: asText(args.reason, 200) ?? '周期统计反思退休',
          nowIso,
        });
        if (out.ok) {
          applied.push({
            action: 'retire',
            ruleKey: out.rule.ruleKey,
            version: out.rule.version,
            status: out.rule.status,
          });
        } else {
          rejected.push({ action, ruleKey, code: out.code, reason: out.reason });
        }
      } else if (action === 'record_counterexample') {
        const rawIds = Array.isArray(args.evidenceTradeIds ?? args.evidence_trade_ids)
          ? ((args.evidenceTradeIds ?? args.evidence_trade_ids) as unknown[])
          : [];
        const firstId = rawIds.map(asFinite).find((n) => n !== undefined && n > 0);
        const out = playbookStore.recordCounterexample(input.traderId, ruleKey, {
          note: asText(args.reason, 200) ?? '周期统计反思记录反例',
          nowIso,
          ...(firstId !== undefined ? { evidenceTradeId: Math.trunc(firstId) } : {}),
        });
        if (out.ok) {
          applied.push({
            action: 'record_counterexample',
            ruleKey: out.rule.ruleKey,
            version: out.rule.version,
            status: out.rule.status,
            autoRetired: out.autoRetired,
          });
        } else {
          rejected.push({ action, ruleKey, code: out.code, reason: out.reason });
        }
      } else if (action === 'upsert') {
        const rawIds = Array.isArray(args.evidenceTradeIds ?? args.evidence_trade_ids)
          ? ((args.evidenceTradeIds ?? args.evidence_trade_ids) as unknown[])
          : [];
        const evidenceTradeIds = rawIds
          .map(asFinite)
          .filter((n): n is number => n !== undefined && n > 0)
          .map((n) => Math.trunc(n));
        const sampleCount = Math.max(
          0,
          Math.trunc(asFinite(args.sampleCount ?? args.sample_count) ?? 0),
        );
        const out = playbookStore.upsert({
          traderId: input.traderId,
          ruleKey,
          title: asText(args.title, 120) ?? '',
          conditionText: asText(args.condition ?? args.conditionText, 400) ?? '',
          guidanceText: asText(args.guidance ?? args.guidanceText, 600) ?? '',
          sampleCount,
          evidenceTradeIds,
          changeNote: asText(args.reason, 200) ?? '周期统计反思沉淀/更新',
          nowIso,
        });
        if (out.ok) {
          applied.push({
            action: 'upsert',
            ruleKey: out.rule.ruleKey,
            version: out.rule.version,
            status: out.rule.status,
          });
        } else {
          rejected.push({ action, ruleKey, code: out.code, reason: out.reason });
        }
      } else {
        rejected.push({
          action: action || 'unknown',
          ruleKey,
          code: 'invalid_input',
          reason: `不支持的 action：${action}`,
        });
      }
    }

    return {
      ok: true,
      summary:
        asText(res.text, 500) ??
        `统计反思完成：生效 ${applied.length} 项，拒绝 ${rejected.length} 项。`,
      applied,
      rejected,
      attribution,
      usage: {
        promptTokens: res.usage.promptTokens,
        completionTokens: res.usage.completionTokens,
        reasoningTokens: res.usage.reasoningTokens ?? null,
      },
      latencyMs: Number.isFinite(res.latencyMs) ? Math.max(0, res.latencyMs) : 0,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`ai_native #${input.traderId} 策略手册统计反思失败（不影响交易）：${message}`);
    return {
      ok: false,
      summary: `统计反思异常：${message}`,
      applied,
      rejected,
      attribution,
      usage: { promptTokens: null, completionTokens: null, reasoningTokens: null },
      latencyMs: 0,
      error: message,
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  3. OpenAI SFT / GRPO RL Trajectory JSONL Formatter                         */
/* -------------------------------------------------------------------------- */

export type TrajectoryExportFormat = 'openai_sft' | 'rl_reward';

export interface TrajectorySkippedRewardItem {
  symbol: string;
  intendedSide: PositionSide;
  playbook: AiNativePlaybookTag | null;
  delta4hPct: number | null;
  delta12hPct: number | null;
  delta24hPct?: number | null;
  verdict: string | null;
}

export interface TrajectoryRewardContext {
  netPnl?: number | null;
  realizedR?: number | null;
  cfDelta4hPct?: number | null;
  cfDelta12hPct?: number | null;
  cfVerdict?: string | null;
  skippedOutcomes?: readonly TrajectorySkippedRewardItem[];
  /** 可选：若上层已保存精确 `messagesSnapshot`，优先直接转换以保留思考块与原文。 */
  messagesSnapshot?: readonly ChatMessage[];
}

interface OpenAiWireToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
  thought_signature?: string;
}

interface OpenAiWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAiWireToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

let cachedOpenAiWireTools:
  | Array<{
      type: 'function';
      function: { name: string; description: string; parameters: unknown };
    }>
  | null = null;

function getOpenAiWireTools() {
  if (!cachedOpenAiWireTools) {
    cachedOpenAiWireTools = AI_NATIVE_TOOL_SPECS.map((spec) => ({
      type: 'function' as const,
      function: {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
      },
    }));
  }
  return cachedOpenAiWireTools;
}

function toOpenAiWireMessages(snapshot: readonly ChatMessage[]): OpenAiWireMessage[] {
  return snapshot.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? '',
        ...(m.toolName ? { name: m.toolName } : {}),
        content: m.content,
      };
    }
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || null,
        ...(m.reasoningContent !== undefined ? { reasoning_content: m.reasoningContent } : {}),
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
          ...(tc.thoughtSignature ? { thought_signature: tc.thoughtSignature } : {}),
        })),
      };
    }
    return {
      role: m.role,
      content: m.content,
      ...(m.role === 'assistant' && m.reasoningContent !== undefined
        ? { reasoning_content: m.reasoningContent }
        : {}),
    };
  });
}

function reconstructMessagesFromTrajectory(row: AiTrajectoryView): OpenAiWireMessage[] {
  const messages: OpenAiWireMessage[] = [
    { role: 'system', content: AI_NATIVE_SYSTEM_PROMPT },
    { role: 'user', content: row.briefJson ?? '{}' },
  ];

  // 按轮次聚合工具调用轨迹
  const byRound = new Map<number, typeof row.toolTrace>();
  for (const entry of row.toolTrace) {
    const r = Number.isFinite(entry.round) && entry.round > 0 ? Math.trunc(entry.round) : 1;
    const list = byRound.get(r) ?? [];
    list.push(entry);
    byRound.set(r, list);
  }

  const rounds = Array.from(byRound.keys()).sort((a, b) => a - b);
  let hasFinalizeCall = false;
  let seq = 1;

  for (const r of rounds) {
    const entries = byRound.get(r)!;
    const isLastRound = r === rounds[rounds.length - 1];
    const toolCalls: OpenAiWireToolCall[] = [];
    const toolReplies: OpenAiWireMessage[] = [];

    for (const e of entries) {
      if (e.toolName === 'finalize') hasFinalizeCall = true;
      const callId = e.callId && e.callId.trim().length > 0 ? e.callId : `call_r${r}_${seq}`;
      seq += 1;
      toolCalls.push({
        id: callId,
        type: 'function',
        function: {
          name: e.toolName,
          arguments: JSON.stringify(e.args ?? {}),
        },
      });
      toolReplies.push({
        role: 'tool',
        tool_call_id: callId,
        name: e.toolName,
        content: e.resultSummary,
      });
    }

    messages.push({
      role: 'assistant',
      content: isLastRound && hasFinalizeCall && row.reasoning ? row.reasoning : null,
      tool_calls: toolCalls,
    });
    messages.push(...toolReplies);
  }

  if (!hasFinalizeCall) {
    const finalizeCallId = `call_finalize_${row.id}`;
    messages.push({
      role: 'assistant',
      content: row.reasoning || null,
      tool_calls: [
        {
          id: finalizeCallId,
          type: 'function',
          function: {
            name: 'finalize',
            arguments: JSON.stringify({
              marketSummary: row.reasoning,
              decisions: row.decisions,
            }),
          },
        },
      ],
    });
    messages.push({
      role: 'tool',
      tool_call_id: finalizeCallId,
      name: 'finalize',
      content: JSON.stringify({ ok: true, acceptedDecisions: row.decisions.length }),
    });
  }

  return messages;
}

function computeScalarRlReward(reward: {
  netPnl: number | null;
  realizedR: number | null;
  cfVerdict: string | null;
  skippedOutcomes: readonly TrajectorySkippedRewardItem[];
}): { score: number | null; components: Record<string, number> } {
  const components: Record<string, number> = {};
  let hasSignal = false;

  if (reward.realizedR !== null) {
    components.realizedR = round4(Math.max(-3, Math.min(5, reward.realizedR)));
    hasSignal = true;
  } else if (reward.netPnl !== null) {
    components.pnlSign = reward.netPnl > 0 ? 0.5 : reward.netPnl < 0 ? -0.5 : 0;
    hasSignal = true;
  }

  if (reward.cfVerdict === 'saved_loss' || reward.cfVerdict === 'dodged_loss' || reward.cfVerdict === 'optimal_capture') {
    components.cfBonus = 0.25;
    hasSignal = true;
  } else if (reward.cfVerdict === 'cut_winner' || reward.cfVerdict === 'premature_stop' || reward.cfVerdict === 'premature_exit') {
    components.cfBonus = -0.25;
    hasSignal = true;
  }

  if (reward.skippedOutcomes.length > 0) {
    let skipDelta = 0;
    let decided = 0;
    for (const s of reward.skippedOutcomes) {
      if (s.verdict === 'dodged_loss') {
        skipDelta += 0.15;
        decided += 1;
      } else if (s.verdict === 'missed_winner') {
        skipDelta -= 0.15;
        decided += 1;
      }
    }
    if (decided > 0) {
      components.skippedCalibration = round4(skipDelta / decided);
      hasSignal = true;
    }
  }

  if (!hasSignal) return { score: null, components };
  const total = Object.values(components).reduce((sum, v) => sum + v, 0);
  return { score: round4(total), components };
}

/**
 * 将单条 `ai_trajectories` 记录格式化为单行 JSONL（无未转义换行符）。
 * - `'openai_sft'`：`{ messages, tools, metadata, reward }`
 * - `'rl_reward'`：`{ prompt, messages, tools, metadata, reward }`（附加 GRPO 标量 `score` 与分量 `components`）
 */
export function formatTrajectoryJsonlLine(
  row: AiTrajectoryView,
  rewardContext: TrajectoryRewardContext | null | undefined,
  format: TrajectoryExportFormat = 'openai_sft',
): string {
  const messages =
    rewardContext?.messagesSnapshot && rewardContext.messagesSnapshot.length > 0
      ? toOpenAiWireMessages(rewardContext.messagesSnapshot)
      : reconstructMessagesFromTrajectory(row);

  const playbooks = Array.from(
    new Set(
      row.decisions
        .map((d) => normalizeAiNativePlaybook(d.playbook))
        .filter((p): p is AiNativePlaybookTag => p !== null),
    ),
  );

  const metadata = {
    trajectoryId: row.id,
    decisionRecordId: row.decisionRecordId,
    cycleNumber: row.cycleNumber,
    traderId: row.traderId,
    model: row.modelId,
    regime: row.regime,
    playbooks,
    toolCallCount: row.toolCallCount,
    roundsUsed: row.roundsUsed,
    latencyMs: row.latencyMs,
    costUsd: row.costUsd,
    createdAt: row.createdAt,
  };

  const skippedOutcomes: TrajectorySkippedRewardItem[] = (rewardContext?.skippedOutcomes ?? []).map(
    (s) => ({
      symbol: s.symbol,
      intendedSide: s.intendedSide,
      playbook: normalizeAiNativePlaybook(s.playbook),
      delta4hPct:
        typeof s.delta4hPct === 'number' && Number.isFinite(s.delta4hPct) ? s.delta4hPct : null,
      delta12hPct:
        typeof s.delta12hPct === 'number' && Number.isFinite(s.delta12hPct) ? s.delta12hPct : null,
      ...(s.delta24hPct !== undefined ? { delta24hPct: s.delta24hPct } : {}),
      verdict: s.verdict ?? null,
    }),
  );

  const baseReward = {
    netPnl:
      typeof rewardContext?.netPnl === 'number' && Number.isFinite(rewardContext.netPnl)
        ? round4(rewardContext.netPnl)
        : null,
    realizedR:
      typeof rewardContext?.realizedR === 'number' && Number.isFinite(rewardContext.realizedR)
        ? round3(rewardContext.realizedR)
        : null,
    cfDelta4hPct:
      typeof rewardContext?.cfDelta4hPct === 'number' && Number.isFinite(rewardContext.cfDelta4hPct)
        ? round2(rewardContext.cfDelta4hPct)
        : null,
    cfDelta12hPct:
      typeof rewardContext?.cfDelta12hPct === 'number' &&
      Number.isFinite(rewardContext.cfDelta12hPct)
        ? round2(rewardContext.cfDelta12hPct)
        : null,
    cfVerdict: rewardContext?.cfVerdict ?? null,
    skippedOutcomes,
  };

  if (format === 'rl_reward') {
    const scalar = computeScalarRlReward(baseReward);
    return JSON.stringify({
      format: 'rl_reward',
      prompt: messages.slice(0, 2),
      messages,
      tools: getOpenAiWireTools(),
      metadata,
      reward: {
        ...baseReward,
        score: scalar.score,
        components: scalar.components,
      },
    });
  }

  return JSON.stringify({
    messages,
    tools: getOpenAiWireTools(),
    metadata,
    reward: baseReward,
  });
}

/**
 * 批量导出 `ai_trajectories` 为 NDJSON（JSONL）文本；空数组返回空字符串。
 */
export function formatTrajectoriesAsJsonl(
  rows: readonly AiTrajectoryView[],
  rewardContextById?:
    | ReadonlyMap<number, TrajectoryRewardContext>
    | Readonly<Record<number, TrajectoryRewardContext | undefined>>
    | ((row: AiTrajectoryView) => TrajectoryRewardContext | null | undefined),
  format: TrajectoryExportFormat = 'openai_sft',
): string {
  if (rows.length === 0) return '';
  return rows
    .map((row) => {
      const ctx =
        typeof rewardContextById === 'function'
          ? rewardContextById(row)
          : rewardContextById instanceof Map
            ? rewardContextById.get(row.id)
            : (rewardContextById as Readonly<Record<number, TrajectoryRewardContext | undefined>> | undefined)?.[row.id];
      return formatTrajectoryJsonlLine(row, ctx, format);
    })
    .join('\n');
}
