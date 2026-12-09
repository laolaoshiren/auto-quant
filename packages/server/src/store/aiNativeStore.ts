/**
 * AI 原生（实验）模式（`ai_native`）自进化与微调数据飞轮存储层（Migration M28）。
 *
 * 严格遵循本仓 SQL 收口纪律（SQL 仅存在于 `store/` 层）：
 *   1. `aiTrajectories`    — 单周期完整多轮决策与工具调用轨迹（单机上限 2,000 条，`brief_json` ≤ 32 KB）；
 *   2. `aiSkippedOutcomes` — 重点考察后放弃标的及其 `+4h / +12h / +24h` 反事实走势回填；
 *   3. `aiPlaybookRules`   — 版本化可回滚策略手册（最多 12 条活跃、≥ 5 样本门槛、3 次反例自动退休）。
 */

import {
  AI_NATIVE_SAFETY_BOUNDS,
  normalizeAiNativePlaybook,
  type AiNativePlaybookRevision,
  type AiNativePlaybookRule,
  type AiNativePlaybookRuleStatus,
  type AiNativePlaybookTag,
  type AiNativeToolTraceEntry,
  type AiSkippedOutcomeVerdict,
  type AiSkippedOutcomeView,
  type AiTrajectoryRiskVerdict,
  type AiTrajectorySummary,
  type AiTrajectoryView,
  type Decision,
  type PositionSide,
} from '@aq/shared';
import { getDb } from '../db/index.js';
import { clampPageLimit, cursorOf } from './ordersRepo.js';

const nowIso = (): string => new Date().toISOString();

/* -------------------------------------------------------------------------- */
/*  Constants & Pure Helpers                                                   */
/* -------------------------------------------------------------------------- */

/** 单台机器人保留的完整决策轨迹上限（超出自动裁剪最旧记录，防 SQLite 膨胀）。 */
export const MAX_TRAJECTORIES_PER_TRADER = 2000;

/** 单条轨迹 `brief_json` 最大 UTF-8 字节数（32 KB）。 */
export const MAX_BRIEF_JSON_BYTES = 32 * 1024;

/** 单台机器人保留的已回填（`+24h` 完成）放弃机会记录上限。 */
export const MAX_SKIPPED_OUTCOMES_PER_TRADER = 5000;

/** 开仓后允许匹配当轮轨迹的宽限窗（先执行下单再写轨迹，小于最短 3m 复查间隔）。 */
export const REGIME_POST_OPEN_SLACK_MS = 120_000;
/** 开仓或限价成交前向回溯最近非空 `regime` 轨迹的最大窗口（覆盖 15m 常规与 60m 预约）。 */
export const REGIME_PRE_OPEN_WINDOW_MS = 2 * 3_600_000;

export interface AiTrajectoryRegimeRow {
  decisionRecordId: number | null;
  cycleNumber: number | null;
  regime: string;
  createdAt: string;
}

export interface TrajectoryRegimeLookup {
  /** 按开仓/事件 UTC 时间戳解析最近一次非空 `regime`（优先当轮 +120s 宽限，否则前向 ≤2h）。 */
  atTimestamp(iso: string | null | undefined): string | null;
  /** 为放弃候选解析 `regime`：优先 `decisionRecordId` / `cycleNumber` 精确命中，回退时间戳。 */
  forSkipped(item: {
    decisionRecordId?: number | null;
    cycleNumber?: number | null;
    createdAt: string;
  }): string | null;
}

/**
 * 计算批量拉取 `regime` 时间线所需的 `sinceIso`（取最早有效时间再前推 `REGIME_PRE_OPEN_WINDOW_MS`），
 * 避免仓位开在查询窗口之前、平在窗口之内时漏匹配入场行情格局。
 */
export function earliestRegimeSinceIso(
  timestamps: readonly (string | null | undefined)[],
): string | undefined {
  let minMs = Number.POSITIVE_INFINITY;
  for (const iso of timestamps) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms < minMs) minMs = ms;
  }
  return Number.isFinite(minMs) ? new Date(minMs - REGIME_PRE_OPEN_WINDOW_MS).toISOString() : undefined;
}

/** 基于轻量 `ai_trajectories` 格局行构造 O(1)/早停内存索引（纯函数，不依赖 SQL 排序）。 */
export function createTrajectoryRegimeLookup(
  rows: readonly AiTrajectoryRegimeRow[],
): TrajectoryRegimeLookup {
  const timeline: Array<{
    tsMs: number;
    regime: string;
    decisionRecordId: number | null;
    cycleNumber: number | null;
  }> = [];
  for (const row of rows) {
    const regime = typeof row.regime === 'string' ? row.regime.trim() : '';
    if (!regime) continue;
    const tsMs = Date.parse(row.createdAt);
    if (!Number.isFinite(tsMs)) continue;
    timeline.push({
      tsMs,
      regime,
      decisionRecordId: row.decisionRecordId,
      cycleNumber: row.cycleNumber,
    });
  }
  timeline.sort((a, b) => b.tsMs - a.tsMs);

  const byDecisionId = new Map<number, string>();
  const byCycleNumber = new Map<number, string>();
  for (const entry of timeline) {
    if (
      entry.decisionRecordId !== null &&
      Number.isFinite(entry.decisionRecordId) &&
      !byDecisionId.has(entry.decisionRecordId)
    ) {
      byDecisionId.set(entry.decisionRecordId, entry.regime);
    }
    if (
      entry.cycleNumber !== null &&
      Number.isFinite(entry.cycleNumber) &&
      !byCycleNumber.has(entry.cycleNumber)
    ) {
      byCycleNumber.set(entry.cycleNumber, entry.regime);
    }
  }

  const atTimestamp = (iso: string | null | undefined): string | null => {
    if (!iso) return null;
    const targetMs = Date.parse(iso);
    if (!Number.isFinite(targetMs)) return null;
    for (const entry of timeline) {
      if (entry.tsMs > targetMs + REGIME_POST_OPEN_SLACK_MS) continue;
      if (targetMs - entry.tsMs > REGIME_PRE_OPEN_WINDOW_MS) break;
      return entry.regime;
    }
    return null;
  };

  return {
    atTimestamp,
    forSkipped(item) {
      if (typeof item.decisionRecordId === 'number' && Number.isFinite(item.decisionRecordId)) {
        const hit = byDecisionId.get(item.decisionRecordId);
        if (hit) return hit;
      }
      if (typeof item.cycleNumber === 'number' && Number.isFinite(item.cycleNumber)) {
        const hit = byCycleNumber.get(item.cycleNumber);
        if (hit) return hit;
      }
      return atTimestamp(item.createdAt);
    },
  };
}

export const PLAYBOOK_MAX_ACTIVE_RULES = AI_NATIVE_SAFETY_BOUNDS.playbookMaxActiveRules;
export const PLAYBOOK_MIN_SAMPLE_COUNT = AI_NATIVE_SAFETY_BOUNDS.playbookMinSampleCount;
export const PLAYBOOK_MAX_COUNTEREXAMPLES = AI_NATIVE_SAFETY_BOUNDS.playbookMaxCounterexamples;

const TRAJECTORY_PAGE_DEFAULT = 50;
const TRAJECTORY_PAGE_MAX = 200;
const SKIPPED_PAGE_DEFAULT = 50;
const SKIPPED_PAGE_MAX = 200;
const PENDING_EVAL_DEFAULT = 100;
const PENDING_EVAL_MAX = 500;
const REVISION_PAGE_DEFAULT = 50;
const REVISION_PAGE_MAX = 200;
const REASONING_PREVIEW_MAX_CHARS = 240;

const VALID_RULE_STATUSES = new Set<AiNativePlaybookRuleStatus>(['active', 'disabled', 'retired']);
const VALID_SKIPPED_VERDICTS = new Set<AiSkippedOutcomeVerdict>([
  'dodged_loss',
  'missed_winner',
  'neutral',
]);

export type SkippedOutcomeHorizon = '4h' | '12h' | '24h';

const HORIZON_MS: Record<SkippedOutcomeHorizon, number> = {
  '4h': 4 * 3_600_000,
  '12h': 12 * 3_600_000,
  '24h': 24 * 3_600_000,
};

const HORIZON_COL: Record<SkippedOutcomeHorizon, string> = {
  '4h': 'evaluated_4h_at',
  '12h': 'evaluated_12h_at',
  '24h': 'evaluated_24h_at',
};

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeRuleStatus(raw: string | null | undefined): AiNativePlaybookRuleStatus {
  if (raw && VALID_RULE_STATUSES.has(raw as AiNativePlaybookRuleStatus)) {
    return raw as AiNativePlaybookRuleStatus;
  }
  return 'disabled';
}

function normalizeSkippedVerdict(raw: string | null | undefined): AiSkippedOutcomeVerdict | null {
  if (!raw) return null;
  return VALID_SKIPPED_VERDICTS.has(raw as AiSkippedOutcomeVerdict)
    ? (raw as AiSkippedOutcomeVerdict)
    : null;
}

function normalizeEvidenceTradeIds(ids: readonly number[] | undefined): number[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of ids) {
    const n = Math.trunc(raw);
    if (Number.isFinite(raw) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function intOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/** 避免把 UTF-16 代理对拆成非法孤立高代理。 */
function sliceWithoutBrokenSurrogate(text: string, end: number): string {
  if (end <= 0) return '';
  if (end >= text.length) return text;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return text.slice(0, end - 1);
  }
  return text.slice(0, end);
}

/**
 * 将 `brief` 序列化并裁剪至严格 `<= maxBytes`（默认 32 KB）UTF-8 字节。
 *
 * 超长时包装为合法 JSON 摘要对象 `{ _truncated: true, originalBytes, preview }`，
 * 保证下游 `JSON.parse` 与 UTF-8 字节预算同时成立。
 */
export function truncateBriefJson(
  brief: unknown,
  maxBytes = MAX_BRIEF_JSON_BYTES,
): string | null {
  if (brief === null || brief === undefined) return null;
  let raw: string;
  if (typeof brief === 'string') {
    raw = brief;
  } else {
    try {
      const serialized = JSON.stringify(brief);
      if (serialized === undefined) return null;
      raw = serialized;
    } catch {
      return null;
    }
  }

  const budget = Math.max(32, Math.trunc(maxBytes));
  const originalBytes = Buffer.byteLength(raw, 'utf8');
  if (originalBytes <= budget) return raw;

  const emptyEnvelope = JSON.stringify({ _truncated: true, originalBytes, preview: '' });
  if (Buffer.byteLength(emptyEnvelope, 'utf8') > budget) {
    return JSON.stringify({ _truncated: true }).slice(0, budget);
  }

  let lo = 0;
  let hi = Math.min(raw.length, budget);
  let best = emptyEnvelope;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const preview = sliceWithoutBrokenSurrogate(raw, mid);
    const candidate = JSON.stringify({ _truncated: true, originalBytes, preview });
    if (Buffer.byteLength(candidate, 'utf8') <= budget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * 策略手册反例衰减权重：`1 / (1 + counterexamples)`。
 *
 * `0 → 1.0`, `1 → 0.5`, `2 → 1/3`, `3 → 0.25`（达 3 次反例时同步自动退休）。
 */
export function playbookEffectiveWeight(counterexamples: number): number {
  if (!Number.isFinite(counterexamples) || counterexamples <= 0) return 1;
  return 1 / (1 + Math.trunc(counterexamples));
}

/* -------------------------------------------------------------------------- */
/*  1. ai_trajectories                                                         */
/* -------------------------------------------------------------------------- */

interface RawTrajectoryRow {
  id: number;
  trader_id: number;
  decision_record_id: number | null;
  cycle_number: number | null;
  model_id: string | null;
  regime: string | null;
  brief_json: string | null;
  tool_trace_json: string;
  reasoning: string;
  decisions_json: string;
  risk_verdicts_json: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  reasoning_tokens: number | null;
  cached_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number | null;
  tool_call_count: number;
  rounds_used: number;
  created_at: string;
}

function toTrajectory(row: RawTrajectoryRow): AiTrajectoryView {
  return {
    id: row.id,
    traderId: row.trader_id,
    decisionRecordId: row.decision_record_id,
    cycleNumber: row.cycle_number,
    modelId: row.model_id,
    regime: row.regime,
    briefJson: row.brief_json,
    toolTrace: safeJsonParse<AiNativeToolTraceEntry[]>(row.tool_trace_json, []),
    reasoning: row.reasoning,
    decisions: safeJsonParse<Decision[]>(row.decisions_json, []),
    riskVerdicts: safeJsonParse<AiTrajectoryRiskVerdict[]>(row.risk_verdicts_json, []),
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    reasoningTokens: row.reasoning_tokens,
    cachedTokens: row.cached_tokens,
    costUsd: row.cost_usd,
    latencyMs: row.latency_ms,
    toolCallCount: row.tool_call_count,
    roundsUsed: row.rounds_used,
    createdAt: row.created_at,
  };
}

function toTrajectorySummary(row: RawTrajectoryRow): AiTrajectorySummary {
  const trimmedReasoning = row.reasoning.trim();
  const reasoningPreview =
    trimmedReasoning.length > REASONING_PREVIEW_MAX_CHARS
      ? `${sliceWithoutBrokenSurrogate(trimmedReasoning, REASONING_PREVIEW_MAX_CHARS)}…`
      : trimmedReasoning;
  return {
    id: row.id,
    traderId: row.trader_id,
    decisionRecordId: row.decision_record_id,
    cycleNumber: row.cycle_number,
    modelId: row.model_id,
    regime: row.regime,
    hasBrief: row.brief_json !== null && row.brief_json.length > 0,
    reasoningPreview,
    decisions: safeJsonParse<Decision[]>(row.decisions_json, []),
    riskVerdicts: safeJsonParse<AiTrajectoryRiskVerdict[]>(row.risk_verdicts_json, []),
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    reasoningTokens: row.reasoning_tokens,
    cachedTokens: row.cached_tokens,
    costUsd: row.cost_usd,
    latencyMs: row.latency_ms,
    toolCallCount: row.tool_call_count,
    roundsUsed: row.rounds_used,
    createdAt: row.created_at,
  };
}

export interface InsertAiTrajectoryInput {
  traderId: number;
  decisionRecordId?: number | null;
  cycleNumber?: number | null;
  modelId?: string | null;
  regime?: string | null;
  /** 开局简报（JSON 字符串或任意可序列化对象；超 32 KB 自动裁剪）。 */
  brief?: unknown;
  /** 兼容别名：直接传入已序列化 `briefJson` 字符串（超 32 KB 同样自动裁剪）。 */
  briefJson?: string | null;
  toolTrace?: readonly AiNativeToolTraceEntry[];
  reasoning?: string;
  decisions?: readonly Decision[];
  riskVerdicts?: readonly AiTrajectoryRiskVerdict[];
  promptTokens?: number | null;
  completionTokens?: number | null;
  reasoningTokens?: number | null;
  cachedTokens?: number | null;
  costUsd?: number | null;
  latencyMs?: number | null;
  toolCallCount?: number;
  roundsUsed?: number;
  createdAt?: string;
  /** 单机最大保留条数（默认 {@link MAX_TRAJECTORIES_PER_TRADER} = 2000）。 */
  maxRetention?: number;
}

export const aiTrajectories = {
  /** 写入一条完整决策轨迹，并自动执行 32 KB 简报裁剪与单机有界保留。 */
  insert(input: InsertAiTrajectoryInput): number {
    const db = getDb();
    const rawBrief = input.briefJson !== undefined ? input.briefJson : input.brief;
    const briefJson = truncateBriefJson(rawBrief, MAX_BRIEF_JSON_BYTES);
    const toolTrace = input.toolTrace ?? [];
    const decisions = input.decisions ?? [];
    const riskVerdicts = input.riskVerdicts ?? [];
    const toolCallCount = Math.max(0, intOrNull(input.toolCallCount) ?? toolTrace.length);
    const roundsUsed = Math.max(0, intOrNull(input.roundsUsed) ?? 0);
    const createdAt = input.createdAt ?? nowIso();

    const { lastInsertRowid } = db.run(
      `INSERT INTO ai_trajectories (
         trader_id, decision_record_id, cycle_number, model_id, regime,
         brief_json, tool_trace_json, reasoning, decisions_json, risk_verdicts_json,
         prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens,
         cost_usd, latency_ms, tool_call_count, rounds_used, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.traderId,
      intOrNull(input.decisionRecordId),
      intOrNull(input.cycleNumber),
      input.modelId ?? null,
      input.regime ?? null,
      briefJson,
      JSON.stringify(toolTrace),
      input.reasoning ?? '',
      JSON.stringify(decisions),
      JSON.stringify(riskVerdicts),
      intOrNull(input.promptTokens),
      intOrNull(input.completionTokens),
      intOrNull(input.reasoningTokens),
      intOrNull(input.cachedTokens),
      finiteOrNull(input.costUsd),
      intOrNull(input.latencyMs),
      toolCallCount,
      roundsUsed,
      createdAt,
    );

    const retention = Math.max(
      1,
      Math.trunc(
        input.maxRetention !== undefined && Number.isFinite(input.maxRetention)
          ? input.maxRetention
          : MAX_TRAJECTORIES_PER_TRADER,
      ),
    );
    this.trimIfNeeded(input.traderId, retention);
    return lastInsertRowid;
  },

  /** 按主键读取单条完整轨迹。 */
  getById(id: number): AiTrajectoryView | null {
    const row = getDb().get<RawTrajectoryRow>('SELECT * FROM ai_trajectories WHERE id = ?', id);
    return row ? toTrajectory(row) : null;
  },

  /** 按关联 `decision_record_id` 读取最新一条轨迹。 */
  getByDecisionRecordId(decisionRecordId: number): AiTrajectoryView | null {
    const row = getDb().get<RawTrajectoryRow>(
      'SELECT * FROM ai_trajectories WHERE decision_record_id = ? ORDER BY id DESC LIMIT 1',
      decisionRecordId,
    );
    return row ? toTrajectory(row) : null;
  },

  /** 分页读取某机器人的完整决策轨迹（最新在前，支持 `beforeId` 游标或 `offset` 偏移）。 */
  list(
    traderId: number,
    options: { limit?: number; beforeId?: number | null; offset?: number } = {},
  ): AiTrajectoryView[] {
    const pageSize = clampPageLimit(
      options.limit ?? TRAJECTORY_PAGE_DEFAULT,
      TRAJECTORY_PAGE_MAX,
      TRAJECTORY_PAGE_DEFAULT,
    );
    const cursor = cursorOf(options.beforeId);
    if (cursor !== null) {
      return getDb()
        .all<RawTrajectoryRow>(
          `SELECT * FROM ai_trajectories
            WHERE trader_id = ? AND id < ?
            ORDER BY id DESC
            LIMIT ?`,
          traderId,
          cursor,
          pageSize,
        )
        .map(toTrajectory);
    }
    const offset =
      typeof options.offset === 'number' && Number.isFinite(options.offset) && options.offset > 0
        ? Math.trunc(options.offset)
        : 0;
    if (offset > 0) {
      return getDb()
        .all<RawTrajectoryRow>(
          `SELECT * FROM ai_trajectories
            WHERE trader_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT ? OFFSET ?`,
          traderId,
          pageSize,
          offset,
        )
        .map(toTrajectory);
    }
    return getDb()
      .all<RawTrajectoryRow>(
        `SELECT * FROM ai_trajectories
          WHERE trader_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
        traderId,
        pageSize,
      )
      .map(toTrajectory);
  },

  /** 分页读取轻量轨迹摘要（不含 `briefJson` / `toolTrace` 正文）。 */
  listSummaries(
    traderId: number,
    options: { limit?: number; beforeId?: number | null } = {},
  ): AiTrajectorySummary[] {
    const pageSize = clampPageLimit(
      options.limit ?? TRAJECTORY_PAGE_DEFAULT,
      TRAJECTORY_PAGE_MAX,
      TRAJECTORY_PAGE_DEFAULT,
    );
    const cursor = cursorOf(options.beforeId);
    if (cursor !== null) {
      return getDb()
        .all<RawTrajectoryRow>(
          `SELECT * FROM ai_trajectories
            WHERE trader_id = ? AND id < ?
            ORDER BY id DESC
            LIMIT ?`,
          traderId,
          cursor,
          pageSize,
        )
        .map(toTrajectorySummary);
    }
    return getDb()
      .all<RawTrajectoryRow>(
        `SELECT * FROM ai_trajectories
          WHERE trader_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
        traderId,
        pageSize,
      )
      .map(toTrajectorySummary);
  },

  /** 导出用批量读取（支持上限 `MAX_TRAJECTORIES_PER_TRADER`、`sinceIso` 与正/倒序）。 */
  listForExport(
    traderId: number,
    options: { limit?: number; sinceIso?: string; order?: 'asc' | 'desc' } = {},
  ): AiTrajectoryView[] {
    const limit = clampPageLimit(
      options.limit ?? 1000,
      MAX_TRAJECTORIES_PER_TRADER,
      1000,
    );
    const rows = options.sinceIso
      ? getDb().all<RawTrajectoryRow>(
          `SELECT * FROM ai_trajectories
            WHERE trader_id = ? AND created_at >= ?
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
          traderId,
          options.sinceIso,
          limit,
        )
      : getDb().all<RawTrajectoryRow>(
          `SELECT * FROM ai_trajectories
            WHERE trader_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
          traderId,
          limit,
        );
    const mapped = rows.map(toTrajectory);
    return options.order === 'asc' ? mapped.reverse() : mapped;
  },

  /** 仅读取非空 `regime` 轻量时间线（跳过 `brief_json` / `tool_trace_json` 反序列化）。 */
  listRegimeIndex(
    traderId: number,
    options: { limit?: number; sinceIso?: string } = {},
  ): AiTrajectoryRegimeRow[] {
    interface RawRegimeRow {
      decision_record_id: number | null;
      cycle_number: number | null;
      regime: string;
      created_at: string;
    }
    const limit = clampPageLimit(
      options.limit ?? MAX_TRAJECTORIES_PER_TRADER,
      MAX_TRAJECTORIES_PER_TRADER,
      MAX_TRAJECTORIES_PER_TRADER,
    );
    const rows = options.sinceIso
      ? getDb().all<RawRegimeRow>(
          `SELECT decision_record_id, cycle_number, regime, created_at
             FROM ai_trajectories
            WHERE trader_id = ? AND created_at >= ?
              AND regime IS NOT NULL AND TRIM(regime) != ''
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
          traderId,
          options.sinceIso,
          limit,
        )
      : getDb().all<RawRegimeRow>(
          `SELECT decision_record_id, cycle_number, regime, created_at
             FROM ai_trajectories
            WHERE trader_id = ?
              AND regime IS NOT NULL AND TRIM(regime) != ''
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
          traderId,
          limit,
        );
    return rows.map((r) => ({
      decisionRecordId: r.decision_record_id,
      cycleNumber: r.cycle_number,
      regime: r.regime.trim(),
      createdAt: r.created_at,
    }));
  },

  /** 单点索引查询：解析某笔成交 `openedAt` 对应的非空市场格局标签。 */
  findRegimeAt(traderId: number, iso: string | null | undefined): string | null {
    if (!iso) return null;
    const targetMs = Date.parse(iso);
    if (!Number.isFinite(targetMs)) return null;
    const minIso = new Date(targetMs - REGIME_PRE_OPEN_WINDOW_MS).toISOString();
    const maxIso = new Date(targetMs + REGIME_POST_OPEN_SLACK_MS).toISOString();
    const row = getDb().get<{ regime: string }>(
      `SELECT regime
         FROM ai_trajectories
        WHERE trader_id = ? AND created_at >= ? AND created_at <= ?
          AND regime IS NOT NULL AND TRIM(regime) != ''
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      traderId,
      minIso,
      maxIso,
    );
    const clean = row?.regime?.trim();
    return clean ? clean : null;
  },

  /** 统计单台机器人已保存的轨迹条数。 */
  count(traderId: number): number {
    return (
      getDb().get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM ai_trajectories WHERE trader_id = ?',
        traderId,
      )?.c ?? 0
    );
  },

  /**
   * 轨迹 JSONL 导出专用：一次 SQL 读取关联已平仓成交（含 `trade_counterfactuals`）与放弃候选反事实。
   * 避免在 API 路由层编写裸 SQL，保持 SQL 集中于 `store/`。
   */
  loadExportRewardInputs(
    traderId: number,
    sinceIso?: string,
  ): {
    trades: Array<{
      id: number;
      symbol: string;
      side: PositionSide;
      entryPrice: number;
      exitPrice: number;
      quantity: number;
      netPnl: number;
      openedAt: string;
      closedAt: string;
      cfDelta4hPct: number | null;
      cfDelta12hPct: number | null;
      cfVerdict: string | null;
    }>;
    skipped: AiSkippedOutcomeView[];
  } {
    interface RawExportTradeRow {
      id: number;
      symbol: string;
      side: string;
      entry_price: number;
      exit_price: number;
      quantity: number;
      net_pnl: number;
      opened_at: string;
      closed_at: string;
      delta_4h_pct: number | null;
      delta_12h_pct: number | null;
      cf_verdict: string | null;
    }
    const db = getDb();
    const tradeRows = sinceIso
      ? db.all<RawExportTradeRow>(
          `SELECT t.id, t.symbol, t.side, t.entry_price, t.exit_price, t.quantity,
                  t.net_pnl, t.opened_at, t.closed_at,
                  cf.delta_4h_pct, cf.delta_12h_pct, cf.verdict AS cf_verdict
             FROM trades t
             LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
            WHERE t.trader_id = ? AND (t.opened_at >= ? OR t.closed_at >= ?)
            ORDER BY t.closed_at DESC, t.id DESC
            LIMIT 4000`,
          traderId,
          sinceIso,
          sinceIso,
        )
      : db.all<RawExportTradeRow>(
          `SELECT t.id, t.symbol, t.side, t.entry_price, t.exit_price, t.quantity,
                  t.net_pnl, t.opened_at, t.closed_at,
                  cf.delta_4h_pct, cf.delta_12h_pct, cf.verdict AS cf_verdict
             FROM trades t
             LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
            WHERE t.trader_id = ?
            ORDER BY t.closed_at DESC, t.id DESC
            LIMIT 4000`,
          traderId,
        );
    const skippedRows = sinceIso
      ? db.all<RawSkippedOutcomeRow>(
          `SELECT * FROM ai_skipped_outcomes
            WHERE trader_id = ? AND created_at >= ?
            ORDER BY created_at DESC, id DESC
            LIMIT 5000`,
          traderId,
          sinceIso,
        )
      : db.all<RawSkippedOutcomeRow>(
          `SELECT * FROM ai_skipped_outcomes
            WHERE trader_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT 5000`,
          traderId,
        );
    return {
      trades: tradeRows.map((r) => ({
        id: r.id,
        symbol: r.symbol,
        side: r.side === 'short' ? 'short' : 'long',
        entryPrice: Number(r.entry_price ?? 0),
        exitPrice: Number(r.exit_price ?? 0),
        quantity: Number(r.quantity ?? 0),
        netPnl: Number(r.net_pnl ?? 0),
        openedAt: r.opened_at,
        closedAt: r.closed_at,
        cfDelta4hPct: finiteOrNull(r.delta_4h_pct),
        cfDelta12hPct: finiteOrNull(r.delta_12h_pct),
        cfVerdict: r.cf_verdict ?? null,
      })),
      skipped: skippedRows.map(toSkippedOutcome),
    };
  },

  /** 仅在超出上限时触发 DELETE，未超限时 O(1) 探测返回 0。 */
  trimIfNeeded(traderId: number, maxRows = MAX_TRAJECTORIES_PER_TRADER): number {
    const cap = Math.max(1, Math.trunc(maxRows));
    const overflow = getDb().get<{ id: number }>(
      `SELECT id FROM ai_trajectories
        WHERE trader_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1 OFFSET ?`,
      traderId,
      cap,
    );
    if (!overflow) return 0;
    return this.trim(traderId, cap);
  },

  /** 将指定机器人的轨迹裁剪至最近 `maxRows` 条（按 `created_at DESC, id DESC`），返回删除行数。 */
  trim(traderId: number, maxRows = MAX_TRAJECTORIES_PER_TRADER): number {
    const cap = Math.max(0, Math.trunc(maxRows));
    const { changes } = getDb().run(
      `DELETE FROM ai_trajectories
        WHERE trader_id = ?
          AND id NOT IN (
            SELECT id FROM ai_trajectories
             WHERE trader_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?
          )`,
      traderId,
      traderId,
      cap,
    );
    return changes;
  },
};

/* -------------------------------------------------------------------------- */
/*  2. ai_skipped_outcomes                                                     */
/* -------------------------------------------------------------------------- */

interface RawSkippedOutcomeRow {
  id: number;
  trader_id: number;
  decision_record_id: number | null;
  cycle_number: number | null;
  symbol: string;
  intended_side: string;
  playbook: string | null;
  ref_price: number;
  reason: string;
  price_4h: number | null;
  price_12h: number | null;
  price_24h: number | null;
  delta_4h_pct: number | null;
  delta_12h_pct: number | null;
  delta_24h_pct: number | null;
  verdict: string | null;
  evaluated_4h_at: string | null;
  evaluated_12h_at: string | null;
  evaluated_24h_at: string | null;
  created_at: string;
}

function toSkippedOutcome(row: RawSkippedOutcomeRow): AiSkippedOutcomeView {
  return {
    id: row.id,
    traderId: row.trader_id,
    decisionRecordId: row.decision_record_id,
    cycleNumber: row.cycle_number,
    symbol: row.symbol,
    intendedSide: row.intended_side === 'short' ? 'short' : 'long',
    playbook: normalizeAiNativePlaybook(row.playbook),
    refPrice: row.ref_price,
    reason: row.reason,
    price4h: row.price_4h,
    price12h: row.price_12h,
    price24h: row.price_24h,
    delta4hPct: row.delta_4h_pct,
    delta12hPct: row.delta_12h_pct,
    delta24hPct: row.delta_24h_pct,
    verdict: normalizeSkippedVerdict(row.verdict),
    evaluated4hAt: row.evaluated_4h_at,
    evaluated12hAt: row.evaluated_12h_at,
    evaluated24hAt: row.evaluated_24h_at,
    createdAt: row.created_at,
  };
}

export interface InsertAiSkippedOutcomeInput {
  traderId: number;
  decisionRecordId?: number | null;
  cycleNumber?: number | null;
  symbol: string;
  intendedSide: PositionSide;
  playbook?: AiNativePlaybookTag | null;
  refPrice: number;
  reason: string;
  createdAt?: string;
}

export interface UpdateAiSkippedOutcomeEvalInput {
  price4h?: number | null;
  delta4hPct?: number | null;
  evaluated4hAt?: string | null;
  price12h?: number | null;
  delta12hPct?: number | null;
  evaluated12hAt?: string | null;
  price24h?: number | null;
  delta24hPct?: number | null;
  evaluated24hAt?: string | null;
  verdict?: AiSkippedOutcomeVerdict | null;
}

export interface AiSkippedOutcomeSummary {
  total: number;
  evaluated4h: number;
  evaluated12h: number;
  evaluated24h: number;
  dodgedLoss: number;
  missedWinner: number;
  neutral: number;
  pending: number;
  /** 躲坑占比（%）；无任何已裁决样本时为 `null`。 */
  dodgedRatePct: number | null;
  /** 踏空占比（%）；无任何已裁决样本时为 `null`。 */
  missedRatePct: number | null;
  avgDelta4hPct: number | null;
  avgDelta12hPct: number | null;
  avgDelta24hPct: number | null;
}

export const aiSkippedOutcomes = {
  /** 在单个事务内批量写入本轮重点考察后放弃的候选标的，并按单机上限自动裁剪已完成 `+24h` 回填的历史记录。 */
  insertBatch(
    items: readonly InsertAiSkippedOutcomeInput[],
    options: { maxRetention?: number } = {},
  ): number[] {
    if (items.length === 0) return [];
    const retention = Math.max(
      0,
      Math.trunc(
        options.maxRetention !== undefined && Number.isFinite(options.maxRetention)
          ? options.maxRetention
          : MAX_SKIPPED_OUTCOMES_PER_TRADER,
      ),
    );
    const db = getDb();
    return db.transaction(() => {
      const ids: number[] = [];
      const touchedTraders = new Set<number>();
      const fallbackNow = nowIso();
      for (const item of items) {
        const symbol = item.symbol.trim().toUpperCase();
        const reason = item.reason.trim();
        if (!symbol || !Number.isFinite(item.refPrice) || item.refPrice <= 0) {
          continue;
        }
        const side: PositionSide = item.intendedSide === 'short' ? 'short' : 'long';
        const { lastInsertRowid } = db.run(
          `INSERT INTO ai_skipped_outcomes (
             trader_id, decision_record_id, cycle_number, symbol, intended_side,
             playbook, ref_price, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          item.traderId,
          intOrNull(item.decisionRecordId),
          intOrNull(item.cycleNumber),
          symbol,
          side,
          normalizeAiNativePlaybook(item.playbook),
          item.refPrice,
          reason || '未提供理由',
          item.createdAt ?? fallbackNow,
        );
        ids.push(lastInsertRowid);
        touchedTraders.add(item.traderId);
      }
      for (const traderId of touchedTraders) {
        this.trim(traderId, retention);
      }
      return ids;
    });
  },

  /** 按主键读取单条放弃机会记录。 */
  getById(id: number): AiSkippedOutcomeView | null {
    const row = getDb().get<RawSkippedOutcomeRow>(
      'SELECT * FROM ai_skipped_outcomes WHERE id = ?',
      id,
    );
    return row ? toSkippedOutcome(row) : null;
  },

  /**
   * 列出到达 `+4h / +12h / +24h` 窗口且尚未回填的记录（按 `created_at ASC` 先进先回填）。
   */
  listPending(
    horizon: SkippedOutcomeHorizon,
    options: { nowIso?: string; traderId?: number; limit?: number } = {},
  ): AiSkippedOutcomeView[] {
    const refMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const effectiveMs = Number.isFinite(refMs) ? refMs : Date.now();
    const cutoffIso = new Date(effectiveMs - HORIZON_MS[horizon]).toISOString();
    const col = HORIZON_COL[horizon];
    const limit = clampPageLimit(
      options.limit ?? PENDING_EVAL_DEFAULT,
      PENDING_EVAL_MAX,
      PENDING_EVAL_DEFAULT,
    );

    if (options.traderId !== undefined) {
      return getDb()
        .all<RawSkippedOutcomeRow>(
          `SELECT * FROM ai_skipped_outcomes
            WHERE trader_id = ? AND ${col} IS NULL AND created_at <= ?
            ORDER BY created_at ASC, id ASC
            LIMIT ?`,
          options.traderId,
          cutoffIso,
          limit,
        )
        .map(toSkippedOutcome);
    }
    return getDb()
      .all<RawSkippedOutcomeRow>(
        `SELECT * FROM ai_skipped_outcomes
          WHERE ${col} IS NULL AND created_at <= ?
          ORDER BY created_at ASC, id ASC
          LIMIT ?`,
        cutoffIso,
        limit,
      )
      .map(toSkippedOutcome);
  },

  /** 回填指定记录的 `+4h / +12h / +24h` 行情与裁决（仅更新显式传入的字段）。 */
  updateEvaluation(id: number, patch: UpdateAiSkippedOutcomeEvalInput): boolean {
    const sets: string[] = [];
    const params: unknown[] = [];

    if (patch.price4h !== undefined) {
      sets.push('price_4h = ?');
      params.push(finiteOrNull(patch.price4h));
    }
    if (patch.delta4hPct !== undefined) {
      sets.push('delta_4h_pct = ?');
      params.push(finiteOrNull(patch.delta4hPct));
    }
    if (patch.evaluated4hAt !== undefined) {
      sets.push('evaluated_4h_at = ?');
      params.push(patch.evaluated4hAt);
    }
    if (patch.price12h !== undefined) {
      sets.push('price_12h = ?');
      params.push(finiteOrNull(patch.price12h));
    }
    if (patch.delta12hPct !== undefined) {
      sets.push('delta_12h_pct = ?');
      params.push(finiteOrNull(patch.delta12hPct));
    }
    if (patch.evaluated12hAt !== undefined) {
      sets.push('evaluated_12h_at = ?');
      params.push(patch.evaluated12hAt);
    }
    if (patch.price24h !== undefined) {
      sets.push('price_24h = ?');
      params.push(finiteOrNull(patch.price24h));
    }
    if (patch.delta24hPct !== undefined) {
      sets.push('delta_24h_pct = ?');
      params.push(finiteOrNull(patch.delta24hPct));
    }
    if (patch.evaluated24hAt !== undefined) {
      sets.push('evaluated_24h_at = ?');
      params.push(patch.evaluated24hAt);
    }
    if (patch.verdict !== undefined) {
      sets.push('verdict = ?');
      params.push(normalizeSkippedVerdict(patch.verdict));
    }

    if (sets.length === 0) return false;
    params.push(id);
    const db = getDb();
    const { changes } = db.run(
      `UPDATE ai_skipped_outcomes SET ${sets.join(', ')} WHERE id = ?`,
      ...params,
    );
    if (changes > 0 && patch.evaluated24hAt !== undefined && patch.evaluated24hAt !== null) {
      const owner = db.get<{ trader_id: number }>(
        'SELECT trader_id FROM ai_skipped_outcomes WHERE id = ?',
        id,
      );
      if (owner) {
        this.trim(owner.trader_id, MAX_SKIPPED_OUTCOMES_PER_TRADER);
      }
    }
    return changes > 0;
  },

  /** 按机器人分页查询放弃机会记录（支持按标的、剧本、裁决、时间窗过滤，及 `beforeId` / `offset` 分页）。 */
  list(
    traderId: number,
    options: {
      limit?: number;
      beforeId?: number | null;
      offset?: number;
      symbol?: string;
      playbook?: AiNativePlaybookTag;
      verdict?: AiSkippedOutcomeVerdict;
      sinceIso?: string;
    } = {},
  ): AiSkippedOutcomeView[] {
    const pageSize = clampPageLimit(
      options.limit ?? SKIPPED_PAGE_DEFAULT,
      SKIPPED_PAGE_MAX,
      SKIPPED_PAGE_DEFAULT,
    );
    const cursor = cursorOf(options.beforeId);
    const clauses: string[] = ['trader_id = ?'];
    const params: unknown[] = [traderId];

    if (cursor !== null) {
      clauses.push('id < ?');
      params.push(cursor);
    }
    if (options.symbol) {
      clauses.push('symbol = ?');
      params.push(options.symbol.trim().toUpperCase());
    }
    if (options.playbook) {
      clauses.push('playbook = ?');
      params.push(options.playbook);
    }
    if (options.verdict) {
      clauses.push('verdict = ?');
      params.push(options.verdict);
    }
    if (options.sinceIso) {
      clauses.push('created_at >= ?');
      params.push(options.sinceIso);
    }

    const orderBy = cursor !== null ? 'id DESC' : 'created_at DESC, id DESC';
    const offset =
      cursor === null &&
      typeof options.offset === 'number' &&
      Number.isFinite(options.offset) &&
      options.offset > 0
        ? Math.trunc(options.offset)
        : 0;
    params.push(pageSize);
    if (offset > 0) {
      params.push(offset);
    }
    return getDb()
      .all<RawSkippedOutcomeRow>(
        `SELECT * FROM ai_skipped_outcomes
          WHERE ${clauses.join(' AND ')}
          ORDER BY ${orderBy}
          LIMIT ?${offset > 0 ? ' OFFSET ?' : ''}`,
        ...params,
      )
      .map(toSkippedOutcome);
  },

  /** SQL 聚合某机器人的放弃机会反事实统计（躲坑 vs 踏空 vs 中性）。 */
  summarize(
    traderId: number,
    options: { sinceIso?: string; symbol?: string; playbook?: AiNativePlaybookTag } = {},
  ): AiSkippedOutcomeSummary {
    const clauses: string[] = ['trader_id = ?'];
    const params: unknown[] = [traderId];
    if (options.sinceIso) {
      clauses.push('created_at >= ?');
      params.push(options.sinceIso);
    }
    if (options.symbol) {
      clauses.push('symbol = ?');
      params.push(options.symbol.trim().toUpperCase());
    }
    if (options.playbook) {
      clauses.push('playbook = ?');
      params.push(options.playbook);
    }

    const row = getDb().get<{
      total: number;
      evaluated4h: number;
      evaluated12h: number;
      evaluated24h: number;
      dodgedLoss: number;
      missedWinner: number;
      neutral: number;
      avgDelta4hPct: number | null;
      avgDelta12hPct: number | null;
      avgDelta24hPct: number | null;
    }>(
      `SELECT
         COUNT(*)                                                                  AS total,
         COALESCE(SUM(CASE WHEN evaluated_4h_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS evaluated4h,
         COALESCE(SUM(CASE WHEN evaluated_12h_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS evaluated12h,
         COALESCE(SUM(CASE WHEN evaluated_24h_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS evaluated24h,
         COALESCE(SUM(CASE WHEN verdict = 'dodged_loss' THEN 1 ELSE 0 END), 0)     AS dodgedLoss,
         COALESCE(SUM(CASE WHEN verdict = 'missed_winner' THEN 1 ELSE 0 END), 0)   AS missedWinner,
         COALESCE(SUM(CASE WHEN verdict = 'neutral' THEN 1 ELSE 0 END), 0)         AS neutral,
         AVG(delta_4h_pct)                                                         AS avgDelta4hPct,
         AVG(delta_12h_pct)                                                        AS avgDelta12hPct,
         AVG(delta_24h_pct)                                                        AS avgDelta24hPct
       FROM ai_skipped_outcomes
       WHERE ${clauses.join(' AND ')}`,
      ...params,
    );

    const total = row?.total ?? 0;
    const dodgedLoss = row?.dodgedLoss ?? 0;
    const missedWinner = row?.missedWinner ?? 0;
    const neutral = row?.neutral ?? 0;
    const decided = dodgedLoss + missedWinner + neutral;

    return {
      total,
      evaluated4h: row?.evaluated4h ?? 0,
      evaluated12h: row?.evaluated12h ?? 0,
      evaluated24h: row?.evaluated24h ?? 0,
      dodgedLoss,
      missedWinner,
      neutral,
      pending: Math.max(0, total - decided),
      dodgedRatePct: decided > 0 ? (dodgedLoss / decided) * 100 : null,
      missedRatePct: decided > 0 ? (missedWinner / decided) * 100 : null,
      avgDelta4hPct: row?.avgDelta4hPct ?? null,
      avgDelta12hPct: row?.avgDelta12hPct ?? null,
      avgDelta24hPct: row?.avgDelta24hPct ?? null,
    };
  },

  count(traderId: number): number {
    return (
      getDb().get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM ai_skipped_outcomes WHERE trader_id = ?',
        traderId,
      )?.c ?? 0
    );
  },

  /** 仅裁剪已完成 `+24h` 回填的历史记录，确保待回填样本绝不被提前删除。 */
  trim(traderId: number, maxRows = MAX_SKIPPED_OUTCOMES_PER_TRADER): number {
    const cap = Math.max(0, Math.trunc(maxRows));
    const { changes } = getDb().run(
      `DELETE FROM ai_skipped_outcomes
        WHERE trader_id = ?
          AND evaluated_24h_at IS NOT NULL
          AND id NOT IN (
            SELECT id FROM ai_skipped_outcomes
             WHERE trader_id = ? AND evaluated_24h_at IS NOT NULL
             ORDER BY created_at DESC, id DESC
             LIMIT ?
          )`,
      traderId,
      traderId,
      cap,
    );
    return changes;
  },
};

/* -------------------------------------------------------------------------- */
/*  3. ai_playbook_rules & ai_playbook_revisions                               */
/* -------------------------------------------------------------------------- */

interface RawPlaybookRuleRow {
  id: number;
  trader_id: number;
  rule_key: string;
  title: string;
  condition_text: string;
  guidance_text: string;
  status: string;
  version: number;
  sample_count: number;
  counterexamples: number;
  effective_weight: number;
  evidence_trade_ids_json: string;
  created_at: string;
  updated_at: string;
}

interface RawPlaybookRevisionRow {
  id: number;
  trader_id: number;
  rule_key: string;
  version: number;
  title: string;
  condition_text: string;
  guidance_text: string;
  status: string;
  sample_count: number;
  counterexamples: number;
  evidence_trade_ids_json: string;
  change_note: string;
  created_at: string;
}

function toPlaybookRule(row: RawPlaybookRuleRow): AiNativePlaybookRule {
  return {
    id: row.id,
    traderId: row.trader_id,
    ruleKey: row.rule_key,
    title: row.title,
    conditionText: row.condition_text,
    guidanceText: row.guidance_text,
    status: normalizeRuleStatus(row.status),
    version: row.version,
    sampleCount: row.sample_count,
    counterexamples: row.counterexamples,
    effectiveWeight: row.effective_weight,
    evidenceTradeIds: normalizeEvidenceTradeIds(
      safeJsonParse<number[]>(row.evidence_trade_ids_json, []),
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPlaybookRevision(row: RawPlaybookRevisionRow): AiNativePlaybookRevision {
  return {
    id: row.id,
    traderId: row.trader_id,
    ruleKey: row.rule_key,
    version: row.version,
    title: row.title,
    conditionText: row.condition_text,
    guidanceText: row.guidance_text,
    status: normalizeRuleStatus(row.status),
    sampleCount: row.sample_count,
    counterexamples: row.counterexamples,
    evidenceTradeIds: normalizeEvidenceTradeIds(
      safeJsonParse<number[]>(row.evidence_trade_ids_json, []),
    ),
    changeNote: row.change_note,
    createdAt: row.created_at,
  };
}

export type PlaybookMutationErrorCode =
  | 'invalid_input'
  | 'insufficient_samples'
  | 'max_active_rules'
  | 'not_found';

export interface PlaybookMutationFailure {
  ok: false;
  code: PlaybookMutationErrorCode;
  reason: string;
}

export interface UpsertAiPlaybookRuleInput {
  traderId: number;
  ruleKey: string;
  title: string;
  conditionText: string;
  guidanceText: string;
  sampleCount: number;
  evidenceTradeIds?: readonly number[];
  status?: AiNativePlaybookRuleStatus;
  counterexamples?: number;
  changeNote?: string;
  nowIso?: string;
}

function appendRevisionSnapshot(input: {
  traderId: number;
  ruleKey: string;
  version: number;
  title: string;
  conditionText: string;
  guidanceText: string;
  status: AiNativePlaybookRuleStatus;
  sampleCount: number;
  counterexamples: number;
  evidenceTradeIdsJson: string;
  changeNote: string;
  createdAt: string;
}): void {
  getDb().run(
    `INSERT INTO ai_playbook_revisions (
       trader_id, rule_key, version, title, condition_text, guidance_text,
       status, sample_count, counterexamples, evidence_trade_ids_json,
       change_note, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.traderId,
    input.ruleKey,
    input.version,
    input.title,
    input.conditionText,
    input.guidanceText,
    input.status,
    input.sampleCount,
    input.counterexamples,
    input.evidenceTradeIdsJson,
    input.changeNote,
    input.createdAt,
  );
}

function countActiveRules(traderId: number): number {
  return (
    getDb().get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM ai_playbook_rules WHERE trader_id = ? AND status = 'active'",
      traderId,
    )?.c ?? 0
  );
}

export const aiPlaybookRules = {
  /** 列出策略手册原则（默认返回全部状态；可按 `status` 筛选）。 */
  list(
    traderId: number,
    options: { status?: AiNativePlaybookRuleStatus | 'all' } = {},
  ): AiNativePlaybookRule[] {
    const status = options.status ?? 'all';
    if (status !== 'all') {
      return getDb()
        .all<RawPlaybookRuleRow>(
          `SELECT * FROM ai_playbook_rules
            WHERE trader_id = ? AND status = ?
            ORDER BY effective_weight DESC, sample_count DESC, updated_at DESC, id DESC`,
          traderId,
          status,
        )
        .map(toPlaybookRule);
    }
    return getDb()
      .all<RawPlaybookRuleRow>(
        `SELECT * FROM ai_playbook_rules
          WHERE trader_id = ?
          ORDER BY
            CASE status WHEN 'active' THEN 0 WHEN 'disabled' THEN 1 ELSE 2 END ASC,
            effective_weight DESC,
            sample_count DESC,
            updated_at DESC,
            id DESC`,
        traderId,
      )
      .map(toPlaybookRule);
  },

  /** 仅返回当前 `active` 活跃原则（注入每轮开局简报）。 */
  listActive(traderId: number): AiNativePlaybookRule[] {
    return this.list(traderId, { status: 'active' });
  },

  /** 按 `(traderId, ruleKey)` 查询单条原则。 */
  getByKey(traderId: number, ruleKey: string): AiNativePlaybookRule | null {
    const cleanKey = ruleKey.trim();
    if (!cleanKey) return null;
    const row = getDb().get<RawPlaybookRuleRow>(
      'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
      traderId,
      cleanKey,
    );
    return row ? toPlaybookRule(row) : null;
  },

  /**
   * 新增或更新一条策略原则（自动递增版本号并写入 `ai_playbook_revisions` 快照）。
   *
   * 强约束（单一真相来自 `AI_NATIVE_SAFETY_BOUNDS`）：
   * - 新建或激活原则要求 `sampleCount >= 5`；
   * - 单台机器人最多 `12` 条 `active` 原则；
   * - `counterexamples >= 3` 时自动置为 `retired`，权重按 `1 / (1 + counterexamples)` 计算。
   */
  upsert(
    input: UpsertAiPlaybookRuleInput,
  ): { ok: true; rule: AiNativePlaybookRule; created: boolean } | PlaybookMutationFailure {
    const ruleKey = input.ruleKey.trim().slice(0, 64);
    const title = input.title.replace(/\s+/g, ' ').trim().slice(0, 120);
    const conditionText = input.conditionText.replace(/\s+/g, ' ').trim().slice(0, 400);
    const guidanceText = input.guidanceText.replace(/\s+/g, ' ').trim().slice(0, 600);

    if (!ruleKey || !title || !conditionText || !guidanceText) {
      return {
        ok: false,
        code: 'invalid_input',
        reason: 'ruleKey、title、conditionText、guidanceText 均不能为空。',
      };
    }

    const sampleCount = Number.isFinite(input.sampleCount)
      ? Math.max(0, Math.trunc(input.sampleCount))
      : 0;
    const requestedStatus: AiNativePlaybookRuleStatus =
      input.status && VALID_RULE_STATUSES.has(input.status) ? input.status : 'active';
    const ts = input.nowIso ?? nowIso();

    return getDb().transaction(() => {
      const existingRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        input.traderId,
        ruleKey,
      );
      const existing = existingRow ? toPlaybookRule(existingRow) : null;

      const counterexamples =
        input.counterexamples !== undefined && Number.isFinite(input.counterexamples)
          ? Math.max(0, Math.trunc(input.counterexamples))
          : (existing?.counterexamples ?? 0);
      const nextStatus: AiNativePlaybookRuleStatus =
        counterexamples >= PLAYBOOK_MAX_COUNTEREXAMPLES ? 'retired' : requestedStatus;

      if ((!existing || nextStatus === 'active') && sampleCount < PLAYBOOK_MIN_SAMPLE_COUNT) {
        return {
          ok: false,
          code: 'insufficient_samples',
          reason: `沉淀或激活策略原则至少需要 ${PLAYBOOK_MIN_SAMPLE_COUNT} 笔真实成交样本（当前 ${sampleCount}）。`,
        };
      }

      const becomingActive = nextStatus === 'active' && existing?.status !== 'active';
      if (becomingActive && countActiveRules(input.traderId) >= PLAYBOOK_MAX_ACTIVE_RULES) {
        return {
          ok: false,
          code: 'max_active_rules',
          reason: `单台机器人最多保留 ${PLAYBOOK_MAX_ACTIVE_RULES} 条活跃策略原则，请先停用或退休旧原则。`,
        };
      }

      const effectiveWeight = playbookEffectiveWeight(counterexamples);
      const evidenceIds =
        input.evidenceTradeIds !== undefined
          ? normalizeEvidenceTradeIds(input.evidenceTradeIds)
          : (existing?.evidenceTradeIds ?? []);
      const evidenceJson = JSON.stringify(evidenceIds);

      if (!existing) {
        const version = 1;
        getDb().run(
          `INSERT INTO ai_playbook_rules (
             trader_id, rule_key, title, condition_text, guidance_text,
             status, version, sample_count, counterexamples, effective_weight,
             evidence_trade_ids_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.traderId,
          ruleKey,
          title,
          conditionText,
          guidanceText,
          nextStatus,
          version,
          sampleCount,
          counterexamples,
          effectiveWeight,
          evidenceJson,
          ts,
          ts,
        );
        appendRevisionSnapshot({
          traderId: input.traderId,
          ruleKey,
          version,
          title,
          conditionText,
          guidanceText,
          status: nextStatus,
          sampleCount,
          counterexamples,
          evidenceTradeIdsJson: evidenceJson,
          changeNote: input.changeNote?.trim() || '初始沉淀',
          createdAt: ts,
        });
        const createdRow = getDb().get<RawPlaybookRuleRow>(
          'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
          input.traderId,
          ruleKey,
        )!;
        return { ok: true, rule: toPlaybookRule(createdRow), created: true };
      }

      const nextVersion = existing.version + 1;
      getDb().run(
        `UPDATE ai_playbook_rules
            SET title = ?, condition_text = ?, guidance_text = ?, status = ?,
                version = ?, sample_count = ?, counterexamples = ?,
                effective_weight = ?, evidence_trade_ids_json = ?, updated_at = ?
          WHERE trader_id = ? AND rule_key = ?`,
        title,
        conditionText,
        guidanceText,
        nextStatus,
        nextVersion,
        sampleCount,
        counterexamples,
        effectiveWeight,
        evidenceJson,
        ts,
        input.traderId,
        ruleKey,
      );
      appendRevisionSnapshot({
        traderId: input.traderId,
        ruleKey,
        version: nextVersion,
        title,
        conditionText,
        guidanceText,
        status: nextStatus,
        sampleCount,
        counterexamples,
        evidenceTradeIdsJson: evidenceJson,
        changeNote: input.changeNote?.trim() || `更新至 v${nextVersion}`,
        createdAt: ts,
      });
      const updatedRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        input.traderId,
        ruleKey,
      )!;
      return { ok: true, rule: toPlaybookRule(updatedRow), created: false };
    });
  },

  /**
   * 为指定策略原则追加 1 次反例：
   * - 权重按 `1 / (1 + counterexamples)` 实时衰减；
   * - 达到 `3` 次反例自动退休（`status = 'retired'`）；
   * - 递增版本号并写入修订快照。
   */
  recordCounterexample(
    traderId: number,
    ruleKey: string,
    options: { note?: string; nowIso?: string; evidenceTradeId?: number } = {},
  ): { ok: true; rule: AiNativePlaybookRule; autoRetired: boolean } | PlaybookMutationFailure {
    const cleanKey = ruleKey.trim();
    if (!cleanKey) {
      return { ok: false, code: 'invalid_input', reason: 'ruleKey 不能为空。' };
    }
    const ts = options.nowIso ?? nowIso();

    return getDb().transaction(() => {
      const existingRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        traderId,
        cleanKey,
      );
      if (!existingRow) {
        return { ok: false, code: 'not_found', reason: `未找到策略原则：${cleanKey}` };
      }
      const existing = toPlaybookRule(existingRow);
      const nextCounterexamples = existing.counterexamples + 1;
      const nextWeight = playbookEffectiveWeight(nextCounterexamples);
      const autoRetired =
        nextCounterexamples >= PLAYBOOK_MAX_COUNTEREXAMPLES && existing.status !== 'retired';
      const nextStatus: AiNativePlaybookRuleStatus =
        nextCounterexamples >= PLAYBOOK_MAX_COUNTEREXAMPLES ? 'retired' : existing.status;
      const nextVersion = existing.version + 1;
      const nextEvidence =
        options.evidenceTradeId !== undefined
          ? normalizeEvidenceTradeIds([...existing.evidenceTradeIds, options.evidenceTradeId])
          : existing.evidenceTradeIds;
      const evidenceJson = JSON.stringify(nextEvidence);

      getDb().run(
        `UPDATE ai_playbook_rules
            SET counterexamples = ?, effective_weight = ?, status = ?,
                version = ?, evidence_trade_ids_json = ?, updated_at = ?
          WHERE trader_id = ? AND rule_key = ?`,
        nextCounterexamples,
        nextWeight,
        nextStatus,
        nextVersion,
        evidenceJson,
        ts,
        traderId,
        cleanKey,
      );
      const defaultNote = autoRetired
        ? `第 ${nextCounterexamples} 次反例，已自动退休`
        : `记录第 ${nextCounterexamples} 次反例`;
      appendRevisionSnapshot({
        traderId,
        ruleKey: cleanKey,
        version: nextVersion,
        title: existing.title,
        conditionText: existing.conditionText,
        guidanceText: existing.guidanceText,
        status: nextStatus,
        sampleCount: existing.sampleCount,
        counterexamples: nextCounterexamples,
        evidenceTradeIdsJson: evidenceJson,
        changeNote: options.note?.trim() || defaultNote,
        createdAt: ts,
      });

      const updatedRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        traderId,
        cleanKey,
      )!;
      return { ok: true, rule: toPlaybookRule(updatedRow), autoRetired };
    });
  },

  /** 手动启停或退休策略原则（`active` / `disabled` / `retired`），写入版本快照。 */
  setStatus(
    traderId: number,
    ruleKey: string,
    status: AiNativePlaybookRuleStatus,
    options: { changeNote?: string; nowIso?: string } = {},
  ): { ok: true; rule: AiNativePlaybookRule } | PlaybookMutationFailure {
    const cleanKey = ruleKey.trim();
    if (!cleanKey || !VALID_RULE_STATUSES.has(status)) {
      return { ok: false, code: 'invalid_input', reason: 'ruleKey 或目标状态无效。' };
    }
    const ts = options.nowIso ?? nowIso();

    return getDb().transaction(() => {
      const existingRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        traderId,
        cleanKey,
      );
      if (!existingRow) {
        return { ok: false, code: 'not_found', reason: `未找到策略原则：${cleanKey}` };
      }
      const existing = toPlaybookRule(existingRow);

      if (status === 'active' && existing.status !== 'active') {
        if (existing.sampleCount < PLAYBOOK_MIN_SAMPLE_COUNT) {
          return {
            ok: false,
            code: 'insufficient_samples',
            reason: `激活策略原则至少需要 ${PLAYBOOK_MIN_SAMPLE_COUNT} 笔真实成交样本（当前 ${existing.sampleCount}）。`,
          };
        }
        if (countActiveRules(traderId) >= PLAYBOOK_MAX_ACTIVE_RULES) {
          return {
            ok: false,
            code: 'max_active_rules',
            reason: `单台机器人最多保留 ${PLAYBOOK_MAX_ACTIVE_RULES} 条活跃策略原则，请先停用或退休旧原则。`,
          };
        }
      }

      const nextVersion = existing.version + 1;
      const evidenceJson = JSON.stringify(existing.evidenceTradeIds);
      getDb().run(
        `UPDATE ai_playbook_rules
            SET status = ?, version = ?, updated_at = ?
          WHERE trader_id = ? AND rule_key = ?`,
        status,
        nextVersion,
        ts,
        traderId,
        cleanKey,
      );
      appendRevisionSnapshot({
        traderId,
        ruleKey: cleanKey,
        version: nextVersion,
        title: existing.title,
        conditionText: existing.conditionText,
        guidanceText: existing.guidanceText,
        status,
        sampleCount: existing.sampleCount,
        counterexamples: existing.counterexamples,
        evidenceTradeIdsJson: evidenceJson,
        changeNote: options.changeNote?.trim() || `状态变更：${existing.status} → ${status}`,
        createdAt: ts,
      });

      const updatedRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        traderId,
        cleanKey,
      )!;
      return { ok: true, rule: toPlaybookRule(updatedRow) };
    });
  },

  /**
   * 在 SQLite 事务内将指定原则回滚到历史版本 `targetVersion`：
   * 恢复目标版本的标题/条件/指引/状态/样本数/反例数/证据 ID 与衰减权重，
   * 同时单调递增 `version` 并追加一条回滚审计快照（永不销毁历史）。
   */
  rollbackToVersion(
    traderId: number,
    ruleKey: string,
    targetVersion: number,
    options: { changeNote?: string; nowIso?: string } = {},
  ):
    | { ok: true; rule: AiNativePlaybookRule; restoredFromVersion: number }
    | PlaybookMutationFailure {
    const cleanKey = ruleKey.trim();
    const ver = Math.trunc(targetVersion);
    if (!cleanKey || !Number.isFinite(targetVersion) || ver < 1) {
      return { ok: false, code: 'invalid_input', reason: 'ruleKey 或目标版本号无效。' };
    }
    const ts = options.nowIso ?? nowIso();

    return getDb().transaction(() => {
      const existingRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        traderId,
        cleanKey,
      );
      if (!existingRow) {
        return { ok: false, code: 'not_found', reason: `未找到策略原则：${cleanKey}` };
      }
      const targetRow = getDb().get<RawPlaybookRevisionRow>(
        `SELECT * FROM ai_playbook_revisions
          WHERE trader_id = ? AND rule_key = ? AND version = ?
          ORDER BY id DESC
          LIMIT 1`,
        traderId,
        cleanKey,
        ver,
      );
      if (!targetRow) {
        return {
          ok: false,
          code: 'not_found',
          reason: `未找到策略原则 ${cleanKey} 的历史版本 v${ver}`,
        };
      }

      const existing = toPlaybookRule(existingRow);
      const target = toPlaybookRevision(targetRow);
      if (target.status === 'active' && existing.status !== 'active') {
        if (countActiveRules(traderId) >= PLAYBOOK_MAX_ACTIVE_RULES) {
          return {
            ok: false,
            code: 'max_active_rules',
            reason: `回滚将激活该原则，但当前活跃数已达上限 ${PLAYBOOK_MAX_ACTIVE_RULES}。`,
          };
        }
      }

      const nextVersion = existing.version + 1;
      const nextWeight = playbookEffectiveWeight(target.counterexamples);
      const evidenceJson = JSON.stringify(target.evidenceTradeIds);

      getDb().run(
        `UPDATE ai_playbook_rules
            SET title = ?, condition_text = ?, guidance_text = ?, status = ?,
                version = ?, sample_count = ?, counterexamples = ?,
                effective_weight = ?, evidence_trade_ids_json = ?, updated_at = ?
          WHERE trader_id = ? AND rule_key = ?`,
        target.title,
        target.conditionText,
        target.guidanceText,
        target.status,
        nextVersion,
        target.sampleCount,
        target.counterexamples,
        nextWeight,
        evidenceJson,
        ts,
        traderId,
        cleanKey,
      );
      appendRevisionSnapshot({
        traderId,
        ruleKey: cleanKey,
        version: nextVersion,
        title: target.title,
        conditionText: target.conditionText,
        guidanceText: target.guidanceText,
        status: target.status,
        sampleCount: target.sampleCount,
        counterexamples: target.counterexamples,
        evidenceTradeIdsJson: evidenceJson,
        changeNote: options.changeNote?.trim() || `回滚至 v${ver}`,
        createdAt: ts,
      });

      const updatedRow = getDb().get<RawPlaybookRuleRow>(
        'SELECT * FROM ai_playbook_rules WHERE trader_id = ? AND rule_key = ?',
        traderId,
        cleanKey,
      )!;
      return { ok: true, rule: toPlaybookRule(updatedRow), restoredFromVersion: ver };
    });
  },

  /** 按版本倒序列出某条策略原则的历史修订快照。 */
  listRevisions(
    traderId: number,
    ruleKey: string,
    limit = REVISION_PAGE_DEFAULT,
  ): AiNativePlaybookRevision[] {
    const cleanKey = ruleKey.trim();
    if (!cleanKey) return [];
    const pageSize = clampPageLimit(limit, REVISION_PAGE_MAX, REVISION_PAGE_DEFAULT);
    return getDb()
      .all<RawPlaybookRevisionRow>(
        `SELECT * FROM ai_playbook_revisions
          WHERE trader_id = ? AND rule_key = ?
          ORDER BY version DESC, id DESC
          LIMIT ?`,
        traderId,
        cleanKey,
        pageSize,
      )
      .map(toPlaybookRevision);
  },
};
