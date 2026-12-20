/**
 * M3.4 三段式 Agentic 决策循环（`packages/server/src/managed/engine.ts`）
 *
 * 落地 VergeX 级标准原生 function-calling 三段式协议：
 *   1. `plan`          — 声明本轮大盘格局、逐个持仓复盘与候选观察重点
 *   2. `update_notes`  — 维护按标的替换的反例衰减笔记（或给被证伪笔记记反例）
 *      `update_thesis` — 维护已有持仓的结构化论点（加减仓条件、时间止损、MAE 硬线）
 *      `get_klines`    — 可选按需补看池外标的 K 线（无缝衔接 M1.2 热加入可执行池）
 *   3. `finalize`      — 强制最终拍板（永不空决策：每个持仓必须给 HOLD/战术动作，
 *                        每个展开候选必须给 WAIT/开仓），并可随开仓单附带初始论点参数
 *
 * 兼容与容错：
 *   - 依赖原生 `model.chat(messages, { tools, toolChoice, signal })`；若底层只提供 `complete()`
 *     或模型直接吐出 `<decision>` 正文，则平滑接住不报错、不浪费额外轮次。
 *   - 最多 4 轮工具回合，逐轮累加 token/延迟统计；收尾自动补全遗漏持仓的 `hold` 与候选的 `wait`。
 */

import {
  fmtBeijingTime,
  normalizeSymbol,
  type Kline,
  type ManagedStageStep,
  type PositionView,
  type Timeframe,
} from '@aq/shared';

import { LlmError } from '../llm/errors.js';
import type { ChatMessage, ToolCall, ToolChoice, ToolSpec } from '../llm/types.js';
import type { RadarBias } from '../radar/ai500.js';
import { extractDecisions, safeParseJson } from '../strategy/parser.js';
import { managedNotesStore, NOTE_MAX_COUNTEREXAMPLES } from './notes.js';
import {
  clampThesisMaePct,
  managedThesisStore,
  resolveThesisTimeStopAt,
  type PositionThesis,
} from './thesis.js';

/* -------------------------------------------------------------------------- */
/*  Public Types                                                               */
/* -------------------------------------------------------------------------- */

/** 开仓提案中模型附带的初始持仓论点参数（成交后立即落库绑定到 `managed_theses`）。 */
export interface PendingThesisPlan {
  entryBasis?: string;
  addTrigger?: string;
  reduceTarget?: string;
  invalidation?: string;
  timeStopHours?: number;
  minProgressR?: number;
  maxAdverseExcursionPct?: number;
}

/**
 * 同轮 `update_thesis` 产生的暂存论点修订：
 * 若模型同轮在 `finalize` 对该标的发起 `reduce_position` / `add_to_position` / `close_*`，
 * 该更新不会在风控审单前提前落库（防止拒单造成论点脏写），而是随 `ManagedEngineResult.pendingThesisUpdates`
 * 返回，供调用方在真实成交确认后调用 `applyPendingThesisUpdate` 落地。
 */
export interface PendingThesisUpdate {
  traderId: number;
  symbol: string;
  side: 'long' | 'short';
  entryPrice: number;
  initialStopLoss: number;
  entryBasis?: string;
  addTrigger?: string;
  reduceTarget?: string;
  invalidation?: string;
  timeStopHours?: number;
  minProgressR?: number;
  maxAdverseExcursionPct?: number;
  nowMs: number;
}

export function applyPendingThesisUpdate(update: PendingThesisUpdate): PositionThesis {
  return managedThesisStore.upsertActive(update);
}

export interface ManagedChatModel {
  chat(
    messages: ChatMessage[],
    options?: {
      signal?: AbortSignal;
      maxTokens?: number;
      tools?: readonly ToolSpec[];
      toolChoice?: ToolChoice;
    },
  ): Promise<{
    text: string;
    latencyMs: number;
    ttftMs?: number | null;
    usage: {
      promptTokens: number | null;
      completionTokens: number | null;
      cachedTokens?: number | null;
      reasoningTokens?: number | null;
    };
    toolCalls?: ToolCall[];
    reasoningContent?: string;
    thinkingBlocks?: unknown[];
  }>;
}

export interface ManagedEngineInput {
  traderId: number;
  model: ManagedChatModel;
  baseMessages: readonly ChatMessage[];
  /** 当前持仓（用于 update_thesis 校验与 finalize 完整性兜底）。 */
  openPositions: readonly PositionView[];
  /** 当前待成交限价挂单标的（豁免观察池过滤并在 finalize 中保留/补齐 wait，防止掉出雷达 Top 4 后挂单评估被静默丢弃）。 */
  pendingSymbols?: readonly string[];
  /** 本轮深度展开的候选标的（不含持仓，用于 finalize 完整性兜底）。 */
  candidateSymbols: readonly string[];
  /** 本轮 Prompt 中已展开完整 4h/15m/1m K 线的标的集合（含持仓+候选），用于拦截重复 get_klines 拖慢周期。 */
  expandedSymbols?: readonly string[];
  /** 可选：各标的本轮实际已在 Prompt 中渲染的时间周期集合（优先于正文解析，防 Lv5/Lv6 省略 1m 或 3 万字裁剪后误拦补查）。 */
  renderedKlineTfsBySymbol?:
    | ReadonlyMap<string, ReadonlySet<Timeframe> | readonly Timeframe[]>
    | Readonly<Record<string, readonly Timeframe[]>>;
  /** 单周期允许调用 get_klines 的最大次数（默认 4 次，防止 12 连查拖慢周期到 5-7 分钟）。 */
  maxKlineCalls?: number;
  /** 可选按需拉取 K 线回调（复用 MarketDataService.getKlines 并触发 M1.2 热加入）。 */
  getKlines?: (symbol: string, timeframe: Timeframe, count: number) => Promise<Kline[]>;
  /** 可选事件回调：向运行日志输出三段式推进痕迹。 */
  onStageEvent?: (stage: string, detail: string) => void;
  signal?: AbortSignal;
  maxRounds?: number;
  nowMs?: number;
}

export interface ManagedEngineResult {
  /** 归一化后的 `<reasoning>...</reasoning>\n<decision>...</decision>` 文本，无缝交由既有解析器与风控执行。 */
  text: string;
  latencyMs: number;
  /** 多轮调用的 LLM 平均首字延迟（毫秒）；未测到时为 `null`。 */
  ttftMs: number | null;
  /** 各轮实测首字延迟明细（毫秒），供外层合并执行回执追问重新求全局均值。 */
  ttftSamples: number[];
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    cachedTokens: number | null;
    reasoningTokens: number | null;
  };
  /** 模型在 `finalize` 中为新开仓标的附带的初始论点，待成交后由 AutoTrader 落库。 */
  pendingThesisPlans: Map<string, PendingThesisPlan>;
  /** 同轮涉及 `reduce_position`/`add_to_position`/`close_*` 标的的暂存 `update_thesis` 更新（防拒单脏写，成交后由调用方按需落地）。 */
  pendingThesisUpdates: Map<string, PendingThesisUpdate>;
  /** 审计轨迹（例如 `plan`, `note:SOLUSDT`, `thesis:ETHUSDT`, `finalize(4)`）。 */
  stageTrace: string[];
  /** 结构化步骤明细（大盘定调、笔记正文与触发条件、论点更新、提前复查等）。 */
  stageSteps: ManagedStageStep[];
  /** 是否走通了原生 `finalize` 结构化协议。 */
  usedFinalizeTool: boolean;
}

/* -------------------------------------------------------------------------- */
/*  Native Function-Calling Tool Specifications                                */
/* -------------------------------------------------------------------------- */

export const MANAGED_AGENT_TOOLS: readonly ToolSpec[] = [
  {
    name: 'plan',
    description:
      '【可选】声明大盘格局与持仓/候选简要计划。常规轮次（无需 `get_klines`）不强制单独先调 plan，直接单轮调用 finalize（按需并行 update_notes / update_thesis）即可提速。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        market_regime: {
          type: 'string',
          description: '大盘与 BTC 当前格局判断（如“BTC弱势下行，顺势空头优先”或“区间震荡，高观望纪律”）。',
        },
        position_reviews: {
          type: 'array',
          description: '逐个当前持仓的简明评估。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              symbol: { type: 'string' },
              status: { type: 'string', description: '论点是否依然成立、是否达加仓/锁利/离场条件。' },
            },
            required: ['symbol', 'status'],
          },
        },
        focus_candidates: {
          type: 'array',
          description: '本轮重点关注的候选标的与初步筛选结论。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              symbol: { type: 'string' },
              view: { type: 'string' },
            },
            required: ['symbol', 'view'],
          },
        },
      },
      required: ['market_regime'],
    },
  },
  {
    name: 'update_notes',
    description:
      '【第 2 步·可选】维护按标的唯一替换的跨轮观察笔记（强制包含可验证的数字价位/量比/指标触发条件），或在旧观察被市场证伪时累加 counterexamples 反例计数。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: {
          type: 'string',
          enum: ['upsert', 'counterexample', 'delete'],
          description: '操作类型：upsert 写入/替换笔记，counterexample 记录一次反例，delete 删除笔记。',
        },
        symbol: { type: 'string', description: '合约标的（如 SOLUSDT）。' },
        note: { type: 'string', description: 'upsert 时必填：简明结构判断（≤240字）。' },
        trigger_condition: {
          type: 'string',
          description:
            'upsert 时必填：简洁可执行的「数字价位 + 1 项直观确认」条件（如“反抽 2.86–2.88 滞涨或 1m 跌回 2.845 → 空”或“15m 放量收破 152.4”）；严禁堆砌 3–4 重极难同时成立的子条件（如强求长上影+tb<40%+缩量+连续3根1m），也勿在价格逼近时不断外移触发区。',
        },
        bias: { type: 'string', enum: ['long', 'short', 'neutral'] },
        confidence: { type: 'number', description: '0-100 信心度。' },
        reason: { type: 'string', description: 'counterexample 时说明市场如何证伪原判断。' },
      },
      required: ['op', 'symbol'],
    },
  },
  {
    name: 'update_thesis',
    description:
      '【第 2 步·可选】更新当前已持有仓位的结构化论点（加仓条件、减仓目标、结构失效位、时间止损小时数 time_stop_hours、最低进展 min_progress_r、最大不利偏移硬线 max_adverse_excursion_pct）。严禁提前将本轮尚未成交的减仓/加仓/移损写成“已减仓/已加仓/已移损”的既成事实——只写未来触发条件与结构目标，已执行状态由系统在真实成交后自动同步。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: { type: 'string', description: '已持仓标的（如 SOLUSDT）。' },
        entry_basis: { type: 'string', description: '开仓核心依据。' },
        add_trigger: { type: 'string', description: '无风险金字塔加仓触发条件（如“盈利≥1.5R且合并止损留足≥1.2×ATR空间并放量突破156.2”）。' },
        reduce_target: { type: 'string', description: '分批减仓/止盈目标（仅写未来计划目标，切勿提前宣称未成交减仓已完成）。' },
        invalidation: { type: 'string', description: '结构失效条件。' },
        time_stop_hours: {
          type: 'number',
          description:
            '【可选·建议留空用默认 20h(山寨)/36h(主流)】自开仓时间起算的无进展时间止损小时数（山寨上限 24h / 主流上限 48h，锚定开仓时刻且只允许收紧，不可通过反复调用延后既有截止时间）。',
        },
        min_progress_r: { type: 'number', description: '到期要求的最低 R 进展（默认 0.3）。' },
        max_adverse_excursion_pct: {
          type: 'number',
          description:
            '【可选·灾难兜底线·建议留空用默认 max(1.5×SL, 8%)】仅防交易所止损失效/极端插针的价格口径灾难硬线 %（系统强制下限 max(1.25×SL, 5.0%)，严禁设紧抢跑止损）。',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_klines',
    description:
      '【可选·限流】仅在确需查验未展开的池外标的时拉取 K 线（每轮最多 4 次）。上方已展开标的自带 4h/15m/1m K 线，严禁重复拉取。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        symbol: { type: 'string' },
        timeframe: { type: 'string', enum: ['1m', '5m', '15m', '1h', '4h', '1d'] },
        count: { type: 'number', description: 'K 线根数（10-60，默认 30）。' },
      },
      required: ['symbol', 'timeframe'],
    },
  },
  {
    name: 'finalize',
    description:
      '【必选终结】提交本轮最终交易决策。常规轮次（无需 `get_klines`）单轮直接调用 finalize（按需并行 update_notes / update_thesis），不强制先调 plan。严禁空决策：持仓必给 hold 或战术动作，待成交限价单必给 wait/cancel_pending，重点候选必给 wait/skip 或开仓动作。add_to_position 同步传 position_size_usd、合并保本 stop_loss 及顺延 take_profit。wait/skip 的 reasoning 严控一句话（≤40字），summary 简洁（≤120字）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: {
          type: 'string',
          description: '本轮简洁中文结论（≤120字：大盘判断 + 持仓处置 + 候选结论）。',
        },
        next_check_in_minutes: {
          type: 'number',
          description:
            '可选：动态指定下次看盘间隔（范围 3-15 分钟；常规默认 15 分钟，仅在临近突破口或持仓贴近关键位时可提速至 5-10 分钟；仅存在普通未成交限价挂单时请保持默认 15 分钟节拍，超过 15 分钟会被系统自动钳回 15 分钟）。',
        },
        decisions: {
          type: 'array',
          description: '本轮完整决策列表。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              symbol: { type: 'string' },
              action: {
                type: 'string',
                enum: [
                  'open_long',
                  'open_short',
                  'close_long',
                  'close_short',
                  'reduce_position',
                  'add_to_position',
                  'adjust_protection',
                  'cancel_pending',
                  'hold',
                  'wait',
                  'skip',
                ],
              },
              entry_type: {
                type: 'string',
                enum: ['market', 'limit'],
                description:
                  '入场类型：全面禁用被动 limit 接飞刀（风控硬拦），一律用 market 按 100% 单笔风险预算切入（禁砍半）；需等回调请 wait+update_notes。',
              },
              limit_price: {
                type: 'number',
                description:
                  '限价入场价（仅兼容保留字段；智能托管 2.0 新开仓全面禁用 limit 挂单，请勿填写）。',
              },
              wait_minutes: {
                type: 'number',
                description: '限价单耐心等待上限（分钟，15-90，到期未成交系统自动撤单释放名额）。',
              },
              margin_mode: {
                type: 'string',
                enum: ['isolated', 'cross'],
                description:
                  '保证金模式：默认 isolated（逐仓隔离风险）；仅低波动主流趋势单且有严格硬止损时可选 cross（全仓）。',
              },
              leverage: { type: 'number' },
              position_size_usd: { type: 'number' },
              stop_loss: { type: 'number' },
              take_profit: { type: 'number' },
              reduce_percent: { type: 'number' },
              confidence: {
                type: 'number',
                description: '0-100 对本条判断的信心度（每条决策必填，含 wait/skip/hold）。',
              },
              reasoning: {
                type: 'string',
                description: '简明依据（wait/skip 严控一句话 ≤40字；开仓/调仓含关键结构与风控数字）。',
              },
              // 开仓时可内联初始论点字段（成交即刻落库绑定）
              add_trigger: { type: 'string' },
              reduce_target: { type: 'string' },
              invalidation: { type: 'string' },
              time_stop_hours: {
                type: 'number',
                description: '【可选·建议留空用默认 20h(山寨)/36h(主流)】无进展时间止损小时数。',
              },
              min_progress_r: { type: 'number' },
              max_adverse_excursion_pct: {
                type: 'number',
                description:
                  '【可选·建议留空用默认灾难线 max(1.5×SL, 8%)】仅作极端闪崩兜底，切勿贴近 SL 抢跑止损。',
              },
            },
            required: ['symbol', 'action', 'confidence', 'reasoning'],
          },
        },
      },
      required: ['summary', 'decisions'],
    },
  },
];

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

export type ParsedToolArgs =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

export function safeParseArgs(raw: string): ParsedToolArgs {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, error: '参数为空字符串' };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    const actualType = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
    return { ok: false, error: `解析结果为 ${actualType} 而非 JSON 对象` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function addNullable(a: number | null, b: number | null | undefined): number | null {
  if (b === null || b === undefined || !Number.isFinite(b)) return a;
  return (a ?? 0) + b;
}

function asFiniteNumber(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

function asText(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function formatKlinesBrief(symbol: string, timeframe: string, klines: readonly Kline[]): string {
  if (klines.length === 0) return `${symbol} ${timeframe}: 无可用 K 线数据`;
  const tail = klines.slice(-20);
  const rows = tail.map((k) => {
    const tb = k.quoteVolume > 0 ? Math.round((k.takerBuyQuote / k.quoteVolume) * 100) : 50;
    return `${fmtBeijingTime(k.openTime, 'hm')},${k.open},${k.high},${k.low},${k.close},${Math.round(k.quoteVolume)},${tb}%`;
  });
  return `${symbol} ${timeframe} (UTC+8 最近${tail.length}根 t,O,H,L,C,qV,tb%):\n${rows.join('\n')}`;
}

const POSITION_MUTATING_ACTIONS = new Set([
  'reduce_position',
  'add_to_position',
  'close_long',
  'close_short',
]);

interface DirectDecisionMeta {
  mutatingSymbols: Set<string>;
  pendingThesisPlans: Map<string, PendingThesisPlan>;
}

/**
 * 容错提取模型直接输出（无工具调用）的 `<decision>` 文本里的变更持仓标的与新开仓初始论点：
 * 支持 fenced JSON 代码块、裸数组 `[...]`、单对象 `{...}` 及 `{"decisions":[...]}`。
 */
function extractDirectDecisionMeta(text: string): DirectDecisionMeta {
  const mutatingSymbols = new Set<string>();
  const pendingThesisPlans = new Map<string, PendingThesisPlan>();
  const jsonText = extractDecisions(text);
  if (!jsonText) return { mutatingSymbols, pendingThesisPlans };
  const parsed = safeParseJson(jsonText);
  if (parsed === undefined || parsed === null) return { mutatingSymbols, pendingThesisPlans };

  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && Array.isArray((parsed as { decisions?: unknown }).decisions)
      ? ((parsed as { decisions: unknown[] }).decisions)
      : typeof parsed === 'object'
        ? [parsed]
        : [];

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const sym = normalizeSymbol(String(rec['symbol'] ?? ''));
    const rawAction = String(rec['action'] ?? '').trim();
    const action = rawAction === 'add_position' ? 'add_to_position' : rawAction;
    if (!sym) continue;
    if (POSITION_MUTATING_ACTIONS.has(action)) {
      mutatingSymbols.add(sym);
    }
    if (action === 'open_long' || action === 'open_short') {
      pendingThesisPlans.set(sym, {
        entryBasis: asText(rec['reasoning']),
        addTrigger: asText(rec['add_trigger']),
        reduceTarget: asText(rec['reduce_target']),
        invalidation: asText(rec['invalidation']),
        timeStopHours: asFiniteNumber(rec['time_stop_hours']),
        minProgressR: asFiniteNumber(rec['min_progress_r']),
        maxAdverseExcursionPct: asFiniteNumber(rec['max_adverse_excursion_pct']),
      });
    }
  }
  return { mutatingSymbols, pendingThesisPlans };
}

/**
 * 从 `baseMessages` 的 `# 深度展开标的` 档案段落解析每个标的真实渲染出的 K 线周期集合：
 *  - Lv5/Lv6 压缩把 `1m` 设为 0 根时，`[1m ×` 不会出现在档案中，应允许 `get_klines(..., '1m')` 补查；
 *  - 若末尾命中 `…(已按3万字硬上限裁剪)`，则被截断处所在表及之后标的不再视作完整渲染。
 */
function parseRenderedKlineTfsFromMessages(
  messages: readonly ChatMessage[],
): { hasDossierSections: boolean; tfsBySymbol: Map<string, Set<Timeframe>> } {
  const tfsBySymbol = new Map<string, Set<Timeframe>>();
  let hasDossierSections = false;

  for (const msg of messages) {
    if (typeof msg.content !== 'string' || !msg.content) continue;
    const content = msg.content;
    const dossierMarkerIdx = content.indexOf('# 深度展开标的');
    const searchRegion = dossierMarkerIdx >= 0 ? content.slice(dossierMarkerIdx) : content;
    const sectionRe = /^##\s+([A-Z0-9_-]{3,20})\b/gm;
    const matches = [...searchRegion.matchAll(sectionRe)];
    if (matches.length === 0) continue;
    hasDossierSections = true;

    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i]!;
      const sym = normalizeSymbol(m[1]!);
      if (!sym) continue;
      const start = m.index ?? 0;
      const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? searchRegion.length) : searchRegion.length;
      const block = searchRegion.slice(start, end);
      const tfSet = tfsBySymbol.get(sym) ?? new Set<Timeframe>();
      const tableHeaders = [...block.matchAll(/^\[(4h|15m|1m)\s*×\d+\]/gm)];
      const truncationIdx = block.indexOf('(已按3万字硬上限裁剪)');
      for (let t = 0; t < tableHeaders.length; t += 1) {
        const th = tableHeaders[t]!;
        const tf = th[1] as Timeframe;
        const thStart = th.index ?? 0;
        const thEnd =
          t + 1 < tableHeaders.length ? (tableHeaders[t + 1]!.index ?? block.length) : block.length;
        const tableChunk = block.slice(thStart, thEnd);
        if (truncationIdx >= 0 && truncationIdx >= thStart && truncationIdx <= thEnd) {
          // 该周期表刚好被 3 万字裁剪截断，不得视作完整提供
          continue;
        }
        // 确保表头下方至少有 1 行真实数据
        if (/\n\d[^,\n]*,/.test(tableChunk)) {
          tfSet.add(tf);
        }
      }
      tfsBySymbol.set(sym, tfSet);
    }
  }

  return { hasDossierSections, tfsBySymbol };
}

/**
 * 将 `finalize` 工具调用参数归一化为标准 `<reasoning>` + `<decision>` 文本，
 * 并强制补全任何遗漏持仓的 `hold` 与遗漏展开候选的 `wait`（永不空决策）。
 */
export const VALID_FINALIZE_ACTIONS = new Set<string>([
  'open_long',
  'open_short',
  'close_long',
  'close_short',
  'add_to_position',
  'reduce_position',
  'adjust_protection',
  'cancel_pending',
  'hold',
  'wait',
  'skip',
]);

const EXECUTABLE_FINALIZE_ACTIONS = new Set<string>([
  'open_long',
  'open_short',
  'close_long',
  'close_short',
  'add_to_position',
  'reduce_position',
  'adjust_protection',
  'cancel_pending',
]);

const SUMMARY_ACTIVE_ENTRY_RE =
  /(?:(?:市价|限价|已市价|已挂|挂\s*GTX|直接|切入|建仓)[^。；;\n]{0,16}(?:做?多|做?空|开多|开空|底仓|半仓|试仓)|(?:open_long|open_short|市价[多空]\s*\d|限价[多空]\s*@))[^。；;\n]{0,48}(?:(?:SL|止损|TP|止盈)\s*[:：=@]?\s*\d|(?:SL|止损)[^。；;\n]{0,18}(?:TP|止盈))/gi;

const SUMMARY_CONDITIONAL_OR_NEGATED_PREFIX_RE =
  /(?:若|如果|仅在|仅当|仅接受|等待?|须待|除非|保留|继续保留|已有|原挂单|不追|严?禁|未满足|未触发|放弃|跳过|观望|暂不|不开|不参与|撤[单掉]|取消)/;

const SUMMARY_AVOIDANCE_CLAUSE_RE =
  /(?:继续保留|保留挂单|待成交|追[多空高跌]|接飞?刀|教训|镜像|同构|赔率(?:不足|不合格|崩)|RR\s*<|不合格|不参与|放弃)/;

/**
 * 检测 `finalize` 摘要与 `decisions` 数组之间的“嘴上说开仓、数组漏提交”自相矛盾（实盘 #746 ETHUSDT 回归）：
 *   - 情况 1：模型在 `decisions` 中提交了缺少 symbol/action 或非法 action 的畸形条目被丢弃；
 *   - 情况 2：模型在 `summary` 中明确声明本轮已/将执行具体开仓（含方向/仓位 + SL/TP，且前文非条件/否定/保留旧挂单句），
 *            但 `decisions` 数组里竟然没有任何一条可执行动作（全部是 hold/wait/skip）。
 */
export function detectFinalizeSplitBrain(params: {
  summary: string;
  normalizedDecisions: readonly Record<string, unknown>[];
  droppedInvalidCount: number;
}): string | null {
  if (params.droppedInvalidCount > 0) {
    return `decisions 数组中有 ${params.droppedInvalidCount} 条决策缺少合法 symbol 或 action（允许动作：open_long/open_short/close_long/close_short/add_to_position/reduce_position/adjust_protection/cancel_pending/hold/wait/skip）`;
  }
  const hasExecutable = params.normalizedDecisions.some((d) =>
    EXECUTABLE_FINALIZE_ACTIONS.has(String(d['action'] ?? '')),
  );
  if (hasExecutable) return null;

  SUMMARY_ACTIVE_ENTRY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SUMMARY_ACTIVE_ENTRY_RE.exec(params.summary)) !== null) {
    const startIdx = match.index;
    const prefixStart = Math.max(0, startIdx - 28);
    const prefix = params.summary.slice(prefixStart, startIdx);
    const clause = match[0];
    // 跳过“挂单继续保留”或“若/等/仅在...再市价空”等条件或保留描述
    const lastSep = Math.max(prefix.lastIndexOf('。'), prefix.lastIndexOf('；'), prefix.lastIndexOf(';'), prefix.lastIndexOf('\n'));
    const immediatePrefix = lastSep >= 0 ? prefix.slice(lastSep + 1) : prefix;
    if (
      SUMMARY_CONDITIONAL_OR_NEGATED_PREFIX_RE.test(immediatePrefix) ||
      SUMMARY_AVOIDANCE_CLAUSE_RE.test(clause)
    ) {
      continue;
    }
    return `summary 声明了本轮具体开仓执行（“${clause.slice(0, 60)}”），但 decisions 数组里没有任何可执行开仓/调仓决策（全为 hold/wait/skip）`;
  }
  return null;
}

export function normalizeFinalizePayload(
  args: Record<string, unknown>,
  openPositions: readonly PositionView[],
  candidateSymbols: readonly string[],
  pendingSymbols: readonly string[] = [],
): {
  text: string;
  pendingThesisPlans: Map<string, PendingThesisPlan>;
  mutatingSymbols: Set<string>;
  decisionCount: number;
  droppedInvalidCount: number;
  normalizedDecisions: Array<Record<string, unknown>>;
} {
  const summary = asText(args['summary']) ?? '完成本轮三段式评估。';
  const nextCheck = asFiniteNumber(args['next_check_in_minutes']);
  const rawList = Array.isArray(args['decisions']) ? args['decisions'] : [];

  const pendingThesisPlans = new Map<string, PendingThesisPlan>();
  const mutatingSymbols = new Set<string>();
  const normalizedDecisions: Array<Record<string, unknown>> = [];
  const coveredSymbols = new Set<string>();
  let droppedInvalidCount = 0;
  const openSymbolSet = new Set(openPositions.map((p) => normalizeSymbol(p.symbol)));
  const pendingSymbolSet = new Set(pendingSymbols.map((s) => normalizeSymbol(s)).filter(Boolean));
  const allowedObservationSymbols = new Set<string>([
    ...openSymbolSet,
    ...pendingSymbolSet,
    ...candidateSymbols.map((s) => normalizeSymbol(s)),
  ]);

  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      droppedInvalidCount += 1;
      // 严禁静默丢弃并回填 hold/wait（docs/AGENTS.md §2.4）：保留原始畸形项交由 parseDecisionResponse 记入 rejected 审计
      normalizedDecisions.push({
        symbol: '（未给出标的）',
        action: Array.isArray(item)
          ? '（数组条目）'
          : `（非对象:${item === null ? 'null' : typeof item}）`,
        raw_invalid_item: item,
        reasoning: '模型提交了非对象决策条目，保留原始项供解析器记入 rejected 审计。',
      });
      continue;
    }
    const obj = item as Record<string, unknown>;
    const sym = normalizeSymbol(String(obj['symbol'] ?? ''));
    const rawAction = String(obj['action'] ?? '').trim();
    let action = rawAction === 'add_position' ? 'add_to_position' : rawAction;
    if (!sym || !action || !VALID_FINALIZE_ACTIONS.has(action)) {
      droppedInvalidCount += 1;
      // 保留非法/缺失字段项交由下游解析器落库 rejected 审计；同时将该标的标为已覆盖防被静默覆盖回填 hold/wait
      if (sym) {
        coveredSymbols.add(sym);
        mutatingSymbols.add(sym);
      }
      normalizedDecisions.push({
        ...obj,
        ...(sym ? { symbol: sym } : {}),
        ...(rawAction ? { action: rawAction } : {}),
        ...(!asText(obj['reasoning']) ? { reasoning: summary } : {}),
      });
      continue;
    }

    // 语义防呆：`hold` 仅允许用于已成交的真实持仓；待成交限价挂单或观察标的误标 `hold` 一律纠偏为 `wait`
    if (action === 'hold' && !openSymbolSet.has(sym)) {
      action = 'wait';
    }

    // 对未展开的雷达榜外围标的，纯观察性 wait/skip 不送入解析器以免产生误报 rejected:wait/skip
    if (
      (action === 'wait' || action === 'skip') &&
      allowedObservationSymbols.size > 0 &&
      !allowedObservationSymbols.has(sym)
    ) {
      continue;
    }

    coveredSymbols.add(sym);
    if (POSITION_MUTATING_ACTIONS.has(action)) {
      mutatingSymbols.add(sym);
    }

    // 剥离并暂存新开仓附带的初始论点字段
    if (action === 'open_long' || action === 'open_short') {
      const plan: PendingThesisPlan = {
        entryBasis: asText(obj['reasoning']),
        addTrigger: asText(obj['add_trigger']),
        reduceTarget: asText(obj['reduce_target']),
        invalidation: asText(obj['invalidation']),
        timeStopHours: asFiniteNumber(obj['time_stop_hours']),
        minProgressR: asFiniteNumber(obj['min_progress_r']),
        maxAdverseExcursionPct: asFiniteNumber(obj['max_adverse_excursion_pct']),
      };
      pendingThesisPlans.set(sym, plan);
    }

    const cleanDecision: Record<string, unknown> = {
      symbol: sym,
      action,
      reasoning: asText(obj['reasoning']) ?? summary,
    };
    const copyKeys = [
      'entry_type',
      'limit_price',
      'wait_minutes',
      'margin_mode',
      'leverage',
      'position_size_usd',
      'stop_loss',
      'take_profit',
      'reduce_percent',
      'reduce_quantity',
      'setup_score',
      'confidence',
    ] as const;
    for (const k of copyKeys) {
      if (obj[k] !== undefined && obj[k] !== null) cleanDecision[k] = obj[k];
    }
    normalizedDecisions.push(cleanDecision);
  }

  // 永不空决策兜底：确保每个当前持仓都有明确表态（缺省补 `hold`）
  for (const pos of openPositions) {
    const sym = normalizeSymbol(pos.symbol);
    if (!coveredSymbols.has(sym)) {
      coveredSymbols.add(sym);
      normalizedDecisions.push({
        symbol: sym,
        action: 'hold',
        confidence: 70,
        reasoning: '本轮评估论点未失效，继续按既有止损与论点硬线持有观察。',
      });
    }
  }

  // 永不空决策兜底：确保每个待成交限价挂单也有明确表态（缺省补 `wait`，UI 自动渲染为「待成交」）
  for (const sym of pendingSymbolSet) {
    if (!coveredSymbols.has(sym)) {
      coveredSymbols.add(sym);
      normalizedDecisions.push({
        symbol: sym,
        action: 'wait',
        confidence: 70,
        reasoning: '待成交限价挂单尚未触发失效条件，继续保留挂单等待成交。',
      });
    }
  }

  // 永不空决策兜底：确保每个展开候选标的都有明确表态（缺省补 `wait`）
  for (const rawSym of candidateSymbols) {
    const sym = normalizeSymbol(rawSym);
    if (!sym || coveredSymbols.has(sym)) continue;
    coveredSymbols.add(sym);
    normalizedDecisions.push({
      symbol: sym,
      action: 'wait',
      confidence: 70,
      reasoning: '本轮未满足入场综合优势条件，继续观望等待结构与量能确认。',
    });
  }

  const payload: Record<string, unknown> = {
    decisions: normalizedDecisions,
    ...(nextCheck !== undefined && nextCheck > 0 ? { next_check_in_minutes: nextCheck } : {}),
  };

  const safeSummary = summary.replace(/<\/?(?:decision|reasoning|tool)\b[^>]*>/gi, '');
  const text = `<reasoning>${safeSummary}</reasoning>\n<decision>${JSON.stringify(payload)}</decision>`;
  return {
    text,
    pendingThesisPlans,
    mutatingSymbols,
    decisionCount: normalizedDecisions.length,
    droppedInvalidCount,
    normalizedDecisions,
  };
}

/* -------------------------------------------------------------------------- */
/*  Three-Stage Agentic Loop                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 执行智能托管 2.0 三段式 function-calling 决策循环：
 * `plan` → `update_notes` / `update_thesis` / `get_klines` → `finalize`。
 */
function isReplayBadRequestError(err: unknown): boolean {
  if (err instanceof LlmError && (err.status === 400 || err.kind === 'bad_request')) return true;
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { status?: unknown }).status === 400
  );
}

function normalizeTurnToolCalls(
  calls: readonly ToolCall[],
  round: number,
): Array<{ original: ToolCall; callId: string; name: string; rawArguments: string; wireArguments: string }> {
  const seenIds = new Set<string>();
  return calls.map((call, idx) => {
    const baseId = call.id && call.id.trim().length > 0 ? call.id.trim() : `managed_call_${round}_${idx}`;
    const callId = seenIds.has(baseId) ? `${baseId}_${idx}` : baseId;
    seenIds.add(callId);
    const wireArguments = safeParseArgs(call.arguments).ok ? call.arguments : '{}';
    return {
      original: call,
      callId,
      name: call.name,
      rawArguments: call.arguments,
      wireArguments,
    };
  });
}

export async function runManagedAgenticLoop(input: ManagedEngineInput): Promise<ManagedEngineResult> {
  /*
   * 默认 5 轮（原 4 轮实盘 Cycle #51 撞坑：模型连查 3 轮 get_klines 后在第 4 轮调了 plan+update_notes，
   * 没收到“这是最后一轮”的硬约束，直接撞上限退回 fallback_hold_wait 静默丢掉了整轮刚算好的 XRPUSDT 挂单）。
   * 全部轮次保持完整 `MANAGED_AGENT_TOOLS` 不变以保护供应商 KV 缓存前缀；进入最后一轮仍未 finalize 时，
   * 改用定向 `toolChoice: { type: 'function', name: 'finalize' }` 强制拍板。
   */
  const maxRounds = Math.max(2, Math.min(8, input.maxRounds ?? 5));
  const maxKlineCalls = Math.max(1, Math.min(12, input.maxKlineCalls ?? 4));
  const expandedSet = new Set(
    (input.expandedSymbols ?? []).map((s) => normalizeSymbol(s)).filter(Boolean),
  );
  const fetchedKlines = new Set<string>();
  let klineCallsUsed = 0;
  let finalizeSelfCheckRetries = 0;
  const nowMs = input.nowMs ?? Date.now();
  const messages: ChatMessage[] = [...input.baseMessages];
  const openPosBySymbol = new Map(input.openPositions.map((p) => [normalizeSymbol(p.symbol), p]));

  let totalLatencyMs = 0;
  const ttftSamples: number[] = [];
  const avgTtft = (): number | null =>
    ttftSamples.length > 0
      ? Math.round(ttftSamples.reduce((sum, v) => sum + v, 0) / ttftSamples.length)
      : null;
  let totalPrompt: number | null = null;
  let totalCompletion: number | null = null;
  let totalCached: number | null = null;
  let totalReasoning: number | null = null;

  const stageTrace: string[] = [];
  const stageSteps: ManagedStageStep[] = [];
  const stagedThesisUpdates = new Map<string, PendingThesisUpdate>();
  const stagedCounterexamples = new Map<string, { reason?: string; nowMs: number }>();
  const renderedBySymbol = new Map<string, Set<Timeframe>>();
  let hasExplicitRenderedMap = false;
  if (input.renderedKlineTfsBySymbol) {
    hasExplicitRenderedMap = true;
    const entries =
      input.renderedKlineTfsBySymbol instanceof Map
        ? Array.from(input.renderedKlineTfsBySymbol.entries())
        : Object.entries(input.renderedKlineTfsBySymbol);
    for (const [rawSym, tfs] of entries) {
      const norm = normalizeSymbol(rawSym);
      if (norm) renderedBySymbol.set(norm, new Set<Timeframe>(tfs));
    }
  } else {
    const parsedRendered = parseRenderedKlineTfsFromMessages(input.baseMessages);
    if (parsedRendered.hasDossierSections) {
      hasExplicitRenderedMap = true;
      for (const [sym, tfs] of parsedRendered.tfsBySymbol) {
        renderedBySymbol.set(sym, tfs);
      }
    }
  }
  const commitStagedCounterexamples = (): void => {
    for (const [sym, ce] of stagedCounterexamples) {
      managedNotesStore.recordCounterexample(input.traderId, sym, ce.reason, ce.nowMs);
    }
  };
  const flushStagedThesisUpdates = (
    mutatingSymbols: ReadonlySet<string>,
  ): Map<string, PendingThesisUpdate> => {
    const deferred = new Map<string, PendingThesisUpdate>();
    for (const [sym, update] of stagedThesisUpdates) {
      if (mutatingSymbols.has(sym)) {
        deferred.set(sym, update);
      } else {
        managedThesisStore.upsertActive(update);
      }
    }
    return deferred;
  };
  const shortSym = (sym: string): string => sym.replace(/USDT$/i, '');
  const biasText = (bias: RadarBias): string =>
    bias === 'long' ? '偏多' : bias === 'short' ? '偏空' : '中性';
  let planSummary = '';
  let lastText = '';
  let recoveredFromReplayBadRequest = false;

  for (let round = 1; round <= maxRounds; round += 1) {
    const isFinalTurn = round === maxRounds;
    if (isFinalTurn && round > 1 && messages[messages.length - 1]?.role !== 'user') {
      messages.push({
        role: 'user',
        content:
          '已进入本轮最终拍板回合，请立即调用 `finalize` 工具提交本轮全部持仓与候选的最终决策，不要再调用其它工具。',
      });
    }
    let res: Awaited<ReturnType<ManagedChatModel['chat']>>;
    try {
      res = await input.model.chat(messages, {
        signal: input.signal,
        tools: MANAGED_AGENT_TOOLS,
        toolChoice: isFinalTurn ? { type: 'function', name: 'finalize' } : 'auto',
      });
    } catch (err) {
      if (round > 1 && !recoveredFromReplayBadRequest && isReplayBadRequestError(err)) {
        recoveredFromReplayBadRequest = true;
        const doneSummary = stageTrace.filter((s) => s !== 'replay_400_reset').join(' → ') || '笔记/计划';
        stageTrace.push('replay_400_reset');
        input.onStageEvent?.('recovery', '多轮工具回放触发上游 400，已自动重置为单轮上下文直达 finalize');
        messages.splice(
          0,
          messages.length,
          ...input.baseMessages,
          {
            role: 'user',
            content: `上一回合已完成辅助工具调用（${doneSummary}），无需重复调用工具；请直接一次性调用 finalize 提交本轮全部持仓与候选的最终决策。`,
          },
        );
        res = await input.model.chat(messages, {
          signal: input.signal,
          tools: MANAGED_AGENT_TOOLS,
          toolChoice: 'auto',
        });
      } else {
        throw err;
      }
    }

    totalLatencyMs += res.latencyMs;
    if (typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs) && res.ttftMs > 0) {
      ttftSamples.push(res.ttftMs);
    }
    totalPrompt = addNullable(totalPrompt, res.usage.promptTokens);
    totalCompletion = addNullable(totalCompletion, res.usage.completionTokens);
    totalCached = addNullable(totalCached, res.usage.cachedTokens);
    totalReasoning = addNullable(totalReasoning, res.usage.reasoningTokens);
    if (res.text.trim().length > 0) lastText = res.text;

    const calls = res.toolCalls ?? [];

    // 兼容分支：模型直接输出了 `<decision>...</decision>` 正文（含代码块/裸数组容错）且未走工具调用 → 无缝接受
    if (calls.length === 0) {
      if (/<decision>[\s\S]*<\/decision>/i.test(res.text)) {
        const directMeta = extractDirectDecisionMeta(res.text);
        commitStagedCounterexamples();
        const pendingThesisUpdates = flushStagedThesisUpdates(directMeta.mutatingSymbols);
        return {
          text: res.text,
          latencyMs: totalLatencyMs,
          ttftMs: avgTtft(),
          ttftSamples,
          usage: {
            promptTokens: totalPrompt,
            completionTokens: totalCompletion,
            cachedTokens: totalCached,
            reasoningTokens: totalReasoning,
          },
          pendingThesisPlans: directMeta.pendingThesisPlans,
          pendingThesisUpdates,
          stageTrace: [...stageTrace, 'direct_decision'],
          stageSteps,
          usedFinalizeTool: false,
        };
      }
      // 既没调工具也没给 `<decision>`：催促调用 `finalize` 拍板
      messages.push({
        role: 'assistant',
        content: res.text,
        ...(res.reasoningContent !== undefined ? { reasoningContent: res.reasoningContent } : {}),
        ...(res.thinkingBlocks !== undefined ? { thinkingBlocks: res.thinkingBlocks } : {}),
      });
      messages.push({
        role: 'user',
        content: '请立即调用 `finalize` 工具提交本轮完整决策（每个持仓与重点候选都需明确表态），不得空返。',
      });
      continue;
    }

    // 记录 assistant 工具调用消息（规范化唯一 id 与合法 JSON arguments，原样保留 DeepSeek reasoningContent / Anthropic thinkingBlocks / Gemini thoughtSignature）
    const normalizedCalls = normalizeTurnToolCalls(calls, round);
    messages.push({
      role: 'assistant',
      content: res.text,
      ...(res.reasoningContent !== undefined ? { reasoningContent: res.reasoningContent } : {}),
      ...(res.thinkingBlocks !== undefined ? { thinkingBlocks: res.thinkingBlocks } : {}),
      toolCalls: normalizedCalls.map((item) => ({
        ...item.original,
        id: item.callId,
        name: item.name,
        arguments: item.wireArguments,
      })),
    });

    let finalized: {
      text: string;
      pendingThesisPlans: Map<string, PendingThesisPlan>;
      mutatingSymbols: Set<string>;
      decisionCount: number;
    } | null = null;
    let fetchedKlinesThisRound = false;

    // 单轮并行提速保障：同轮同时返回 plan/update_notes/update_thesis 与 finalize 时，强制把 finalize 排到最后执行
    const orderedCalls = [...normalizedCalls]
      .map((item) => ({
        id: item.callId,
        name: item.name,
        arguments: item.rawArguments,
      }))
      .sort(
        (a, b) => (a.name === 'finalize' ? 1 : 0) - (b.name === 'finalize' ? 1 : 0),
      );

    for (const call of orderedCalls) {
      const parsedArgs = safeParseArgs(call.arguments);
      if (!parsedArgs.ok) {
        stageTrace.push(`args_err:${call.name}`);
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify({
            ok: false,
            error: `参数不是合法 JSON 对象: ${parsedArgs.error}，请修正 JSON 语法后重新调用该工具`,
          }),
        });
        continue;
      }
      const args = parsedArgs.args;

      if (call.name === 'plan') {
        const regime = asText(args['market_regime']) ?? '已评估当前格局';
        planSummary = regime;
        stageTrace.push('plan');
        const planMeta: Array<{ label: string; value: string }> = [];
        if (Array.isArray(args['position_reviews'])) {
          for (const item of args['position_reviews'].slice(0, 6)) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const sym = normalizeSymbol(String(rec['symbol'] ?? ''));
            const st = asText(rec['status']);
            if (sym && st) planMeta.push({ label: `持仓 ${shortSym(sym)}`, value: st.slice(0, 140) });
          }
        }
        if (Array.isArray(args['focus_candidates'])) {
          for (const item of args['focus_candidates'].slice(0, 6)) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const sym = normalizeSymbol(String(rec['symbol'] ?? ''));
            const view = asText(rec['view']);
            if (sym && view) planMeta.push({ label: `聚焦 ${shortSym(sym)}`, value: view.slice(0, 140) });
          }
        }
        stageSteps.push({
          kind: 'plan',
          round,
          title: '大盘定调',
          summary: regime.slice(0, 260),
          ...(planMeta.length > 0 ? { meta: planMeta } : {}),
        });
        input.onStageEvent?.('plan', `阶段1[plan]：${regime.slice(0, 120)}`);
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify({
            ok: true,
            next: '如需更新观察笔记请调 update_notes，如需修订持仓论点请调 update_thesis；完成后立即调用 finalize 提交最终决策。',
          }),
        });
        continue;
      }

      if (call.name === 'update_notes') {
        const op = String(args['op'] ?? 'upsert');
        const sym = normalizeSymbol(String(args['symbol'] ?? ''));
        let toolOut: Record<string, unknown>;
        if (!sym) {
          toolOut = { ok: false, error: '缺少合法 symbol' };
        } else if (op === 'delete') {
          stagedCounterexamples.delete(sym);
          const deleted = managedNotesStore.deleteNote(input.traderId, sym);
          stageTrace.push(`note_del:${sym}`);
          stageSteps.push({
            kind: 'note_del',
            round,
            symbol: sym,
            title: `清笔记 ${shortSym(sym)}`,
            summary: deleted ? '已清理失效观察笔记' : '无对应观察笔记可清理',
          });
          toolOut = { ok: true, deleted };
        } else if (op === 'counterexample') {
          const ceReason = asText(args['reason']);
          // 暂存反例直到 finalize（或直出 <decision>）真正被接受时才写入 DB，
          // 防止 finalize 被自检拦截重试或轮次耗尽走 fallback_hold_wait 时造成笔记过早衰减/重复记数/提前淘汰。
          const existingNote = managedNotesStore.getNote(input.traderId, sym);
          if (!existingNote) {
            toolOut = { ok: true, found: false, retired: false, counterexamples: 0 };
          } else {
            const alreadyStaged = stagedCounterexamples.has(sym);
            const nextCount = existingNote.counterexamples + 1;
            const retired = nextCount >= NOTE_MAX_COUNTEREXAMPLES;
            if (!alreadyStaged) {
              stagedCounterexamples.set(sym, { reason: ceReason, nowMs });
              stageTrace.push(`note_ce:${sym}(#${nextCount})`);
              stageSteps.push({
                kind: 'note_ce',
                round,
                symbol: sym,
                title: `反例 ${shortSym(sym)} #${nextCount}`,
                summary: (ceReason ?? '市场走势证伪原有观察假设').slice(0, 260),
                meta: [
                  { label: '反例计数', value: `第 ${nextCount} 次（待finalize落库）` },
                  { label: '笔记状态', value: retired ? '预计自动淘汰' : '继续衰减观察' },
                ],
              });
              input.onStageEvent?.(
                'update_notes',
                `阶段2[笔记反例暂存] ${sym} 反例计数=${nextCount}${retired ? '（预计自动退休淘汰）' : ''}`,
              );
            }
            toolOut = { ok: true, staged: true, found: true, retired, counterexamples: nextCount };
          }
        } else {
          stagedCounterexamples.delete(sym);
          const biasRaw = String(args['bias'] ?? 'neutral');
          const bias: RadarBias = biasRaw === 'long' || biasRaw === 'short' ? biasRaw : 'neutral';
          const conf = asFiniteNumber(args['confidence']);
          const saved = managedNotesStore.upsertNote({
            traderId: input.traderId,
            symbol: sym,
            note: String(args['note'] ?? ''),
            triggerCondition: String(args['trigger_condition'] ?? ''),
            bias,
            confidence: conf,
            nowMs,
          });
          if (saved.ok) {
            stageTrace.push(`note:${sym}`);
            const noteMeta: Array<{ label: string; value: string }> = [
              { label: '方向', value: biasText(bias) },
            ];
            if (conf !== undefined) {
              noteMeta.push({ label: '信心', value: `${Math.round(conf)}%` });
            }
            if (saved.note.triggerCondition) {
              noteMeta.push({ label: '触发条件', value: saved.note.triggerCondition.slice(0, 220) });
            }
            stageSteps.push({
              kind: 'note',
              round,
              symbol: sym,
              title: `笔记 ${shortSym(sym)}`,
              summary: saved.note.note.slice(0, 300),
              meta: noteMeta,
            });
            input.onStageEvent?.(
              'update_notes',
              `阶段2[更新笔记] ${sym} 触发[${saved.note.triggerCondition}]`,
            );
            toolOut = {
              ok: true,
              symbol: saved.note.symbol,
              triggerCondition: saved.note.triggerCondition,
              expiresAt: saved.note.expiresAt,
            };
          } else {
            toolOut = { ok: false, error: saved.reason };
          }
        }
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify(toolOut),
        });
        continue;
      }

      if (call.name === 'update_thesis') {
        const sym = normalizeSymbol(String(args['symbol'] ?? ''));
        const pos = openPosBySymbol.get(sym);
        let toolOut: Record<string, unknown>;
        if (!pos) {
          toolOut = {
            ok: false,
            error: `当前未持有 ${sym || '(空)'} 仓位；开新仓时请直接在 finalize 的开仓项里附带 time_stop_hours / max_adverse_excursion_pct / add_trigger 字段。`,
          };
        } else {
          const entryBasis = asText(args['entry_basis']);
          const addTrigger = asText(args['add_trigger']);
          const reduceTarget = asText(args['reduce_target']);
          const invalidation = asText(args['invalidation']);
          const timeStopHours = asFiniteNumber(args['time_stop_hours']);
          const minProgressR = asFiniteNumber(args['min_progress_r']);
          const maePct = asFiniteNumber(args['max_adverse_excursion_pct']);
          const existingThesis = managedThesisStore.getActive(input.traderId, sym);
          const prevStaged = stagedThesisUpdates.get(sym);
          const mergedUpdate: PendingThesisUpdate = {
            traderId: input.traderId,
            symbol: sym,
            side: pos.side,
            entryPrice: pos.entryPrice,
            initialStopLoss: pos.stopLoss ?? pos.entryPrice,
            entryBasis: entryBasis ?? prevStaged?.entryBasis,
            addTrigger: addTrigger ?? prevStaged?.addTrigger,
            reduceTarget: reduceTarget ?? prevStaged?.reduceTarget,
            invalidation: invalidation ?? prevStaged?.invalidation,
            timeStopHours: timeStopHours ?? prevStaged?.timeStopHours,
            minProgressR: minProgressR ?? prevStaged?.minProgressR,
            maxAdverseExcursionPct: maePct ?? prevStaged?.maxAdverseExcursionPct,
            nowMs,
          };
          stagedThesisUpdates.set(sym, mergedUpdate);

          const previewTimeStopAt =
            resolveThesisTimeStopAt({
              symbol: sym,
              existing: existingThesis,
              timeStopHours: mergedUpdate.timeStopHours,
              nowMs,
            }) ?? existingThesis?.timeStopAt ?? null;
          const refEntry = existingThesis ? existingThesis.entryPrice : pos.entryPrice;
          const refSl = existingThesis ? existingThesis.initialStopLoss : (pos.stopLoss ?? pos.entryPrice);
          const previewMae =
            clampThesisMaePct(mergedUpdate.maxAdverseExcursionPct, refEntry, refSl) ??
            existingThesis?.maxAdverseExcursionPct ??
            null;
          const previewMinR =
            mergedUpdate.minProgressR !== undefined
              ? Math.round(Math.max(-0.5, Math.min(3.0, mergedUpdate.minProgressR)) * 100) / 100
              : (existingThesis?.minProgressR ?? 0.3);

          stageTrace.push(`thesis:${sym}`);
          const thesisMeta: Array<{ label: string; value: string }> = [];
          if (addTrigger) thesisMeta.push({ label: '加仓条件', value: addTrigger.slice(0, 160) });
          if (reduceTarget) thesisMeta.push({ label: '减仓目标', value: reduceTarget.slice(0, 160) });
          if (invalidation) thesisMeta.push({ label: '失效条件', value: invalidation.slice(0, 160) });
          if (timeStopHours !== undefined) thesisMeta.push({ label: '时间止损', value: `${timeStopHours}h` });
          if (previewMae != null) {
            thesisMeta.push({ label: 'MAE 硬线', value: `${previewMae}%` });
          }
          stageSteps.push({
            kind: 'thesis',
            round,
            symbol: sym,
            title: `论点 ${shortSym(sym)}`,
            summary: (entryBasis ?? invalidation ?? '已更新持仓结构化论点').slice(0, 260),
            ...(thesisMeta.length > 0 ? { meta: thesisMeta } : {}),
          });
          input.onStageEvent?.(
            'update_thesis',
            `阶段2[更新论点] ${sym} 时间止损=${previewTimeStopAt ? fmtBeijingTime(previewTimeStopAt, 'minute') : '无'} MAE=${previewMae ?? '无'}%`,
          );
          toolOut = {
            ok: true,
            staged: true,
            symbol: sym,
            timeStopAt: previewTimeStopAt,
            minProgressR: previewMinR,
            maxAdverseExcursionPct: previewMae,
            note: '论点已暂存：若本轮 finalize 对本标的为 hold/adjust_protection 将直接生效；若提交 reduce_position/add_to_position/close 将延后至成交确认后落地以防拒单脏写。',
          };
        }
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify(toolOut),
        });
        continue;
      }

      if (call.name === 'get_klines') {
        const sym = normalizeSymbol(String(args['symbol'] ?? ''));
        const tf = String(args['timeframe'] ?? '15m') as Timeframe;
        const count = Math.max(10, Math.min(60, Math.round(asFiniteNumber(args['count']) ?? 30)));
        const klineKey = `${sym}:${tf}`;
        let content = `${sym}: K 线接口不可用`;
        const alreadyRenderedInPrompt = hasExplicitRenderedMap
          ? Boolean(sym && renderedBySymbol.get(sym)?.has(tf))
          : Boolean(sym && expandedSet.has(sym) && (tf === '4h' || tf === '15m' || tf === '1m'));
        if (alreadyRenderedInPrompt) {
          content = `${sym} 的 ${tf} K 线已在上方标的档案中完整提供，无需重复拉取，请直接基于已有数据决策。`;
          stageTrace.push(`klines_dup:${sym}:${tf}`);
          stageSteps.push({
            kind: 'klines_dup',
            round,
            symbol: sym,
            title: `重复查K ${shortSym(sym)} ${tf}`,
            summary: '已在档案中提供，系统拦截重复拉取',
          });
        } else if (sym && fetchedKlines.has(klineKey)) {
          content = `本轮已拉取过 ${sym} ${tf} K 线，请直接参考前文工具返回。`;
          stageTrace.push(`klines_dup:${sym}:${tf}`);
          stageSteps.push({
            kind: 'klines_dup',
            round,
            symbol: sym,
            title: `重复查K ${shortSym(sym)} ${tf}`,
            summary: '本轮已拉取过该周期，跳过重复请求',
          });
        } else if (klineCallsUsed >= maxKlineCalls) {
          content = `本轮额外 K 线查验已达上限（${maxKlineCalls} 次），为保证实盘决策时效请停止泛查，立即基于已有数据进入 plan / finalize 拍板。`;
          stageTrace.push(`klines_cap:${sym}:${tf}`);
          stageSteps.push({
            kind: 'klines_cap',
            round,
            symbol: sym,
            title: `查K限流 ${shortSym(sym)} ${tf}`,
            summary: `本轮补查已达上限（${maxKlineCalls} 次）`,
          });
        } else if (sym && input.getKlines) {
          fetchedKlinesThisRound = true;
          try {
            const klines = await input.getKlines(sym, tf, count);
            klineCallsUsed += 1;
            fetchedKlines.add(klineKey);
            content = formatKlinesBrief(sym, tf, klines);
            stageTrace.push(`klines:${sym}:${tf}`);
            stageSteps.push({
              kind: 'klines',
              round,
              symbol: sym,
              title: `K线 ${shortSym(sym)} ${tf}`,
              summary: `主动补查 ${sym} ${tf} 周期最近 ${klines.length} 根 K 线`,
            });
          } catch (err) {
            content = `${sym} ${tf} 拉取失败：${(err as Error).message}`;
          }
        }
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content,
        });
        continue;
      }

      if (call.name === 'finalize') {
        if (fetchedKlinesThisRound && round < maxRounds) {
          stageTrace.push('finalize_deferred_for_klines');
          stageSteps.push({
            kind: 'finalize',
            round,
            title: '延后拍板',
            summary: '同轮刚补拉 get_klines 新 K 线，拒收同轮盲拍 finalize，要求先审阅 K 线后于下一轮提交',
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: JSON.stringify({
              ok: false,
              error:
                '同轮检测到 get_klines 与 finalize 并行提交：你尚未审阅刚刚拉取的新 K 线数据。请先结合前文工具返回的真实 K 线结构，在下一轮再重新调用 finalize 提交最终决策。',
            }),
          });
          continue;
        }
        const candidateFinalize = normalizeFinalizePayload(
          args,
          input.openPositions,
          input.candidateSymbols,
          input.pendingSymbols,
        );
        const splitBrainReason =
          round < maxRounds && finalizeSelfCheckRetries < 1
            ? detectFinalizeSplitBrain({
                summary: asText(args['summary']) ?? '',
                normalizedDecisions: candidateFinalize.normalizedDecisions,
                droppedInvalidCount: candidateFinalize.droppedInvalidCount,
              })
            : null;
        if (splitBrainReason) {
          finalizeSelfCheckRetries += 1;
          stageTrace.push('finalize_self_check_retry');
          stageSteps.push({
            kind: 'finalize',
            round,
            title: '自检纠偏',
            summary: `检测到 finalize 摘要与决策数组不一致（${splitBrainReason}），要求模型补齐后重交`,
          });
          input.onStageEvent?.(
            'finalize',
            `阶段3[自检纠偏] 拦下不一致 finalize：${splitBrainReason}（要求模型重新提交）`,
          );
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: JSON.stringify({
              ok: false,
              error:
                `自检拦截：${splitBrainReason}。` +
                `请立即重新调用 finalize：若本轮确实要开仓/调仓，必须在 decisions 数组中补齐完整可执行决策对象（含 symbol、action、entry_type、leverage、position_size_usd、stop_loss、take_profit、confidence、reasoning）；` +
                `若本轮决定观望不开仓，请同步修正 summary（不要写“已市价开仓/底仓”）并如需清理虚假持仓笔记请顺手调用 update_notes。`,
            }),
          });
          continue;
        }
        finalized = candidateFinalize;
        const nextCheckRaw = asFiniteNumber(args['next_check_in_minutes']);
        const nextCheckClamped =
          nextCheckRaw !== undefined && nextCheckRaw > 0
            ? Math.max(3, Math.min(15, Math.round(nextCheckRaw)))
            : undefined;
        stageTrace.push(`finalize(${finalized.decisionCount})`);
        const finMeta: Array<{ label: string; value: string }> = [
          { label: '工具轮次', value: `${round} 轮` },
          { label: '提交决策', value: `${finalized.decisionCount} 项` },
        ];
        if (nextCheckClamped !== undefined) {
          finMeta.push({
            label: '下次复查',
            value: nextCheckClamped < 15 ? `提前 ${nextCheckClamped} 分钟` : '常规 15 分钟',
          });
        }
        stageSteps.push({
          kind: 'finalize',
          round,
          title: `提交(${finalized.decisionCount})`,
          summary: asText(args['summary'])?.slice(0, 260),
          meta: finMeta,
        });
        input.onStageEvent?.(
          'finalize',
          `阶段3[finalize] 已提交 ${finalized.decisionCount} 条结构化决策（轨迹：${stageTrace.join(' → ')}）`,
        );
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify({ ok: true, accepted: finalized.decisionCount }),
        });
        continue;
      }

      // 未知工具名安全回复
      messages.push({
        role: 'tool',
        toolCallId: call.id,
        toolName: call.name,
        content: JSON.stringify({ ok: false, error: `不支持的工具名：${call.name}` }),
      });
    }

    if (finalized) {
      commitStagedCounterexamples();
      const pendingThesisUpdates = flushStagedThesisUpdates(finalized.mutatingSymbols);
      return {
        text: finalized.text,
        latencyMs: totalLatencyMs,
        ttftMs: avgTtft(),
        ttftSamples,
        usage: {
          promptTokens: totalPrompt,
          completionTokens: totalCompletion,
          cachedTokens: totalCached,
          reasoningTokens: totalReasoning,
        },
        pendingThesisPlans: finalized.pendingThesisPlans,
        pendingThesisUpdates,
        stageTrace,
        stageSteps,
        usedFinalizeTool: true,
      };
    }
  }

  // 超出最大轮次仍未调 finalize：安全兜底输出永不空决策的 hold / wait，绝不崩溃或盲动
  // 注意：轮次失败退回兜底时严禁提交 stagedCounterexamples 或 flushStagedThesisUpdates，防止未成轮论点/反例脏写落库。
  const fallback = normalizeFinalizePayload(
    {
      summary: planSummary || lastText.slice(0, 300) || '达到最大工具轮次，按高观望纪律保持既有持仓与观望。',
      decisions: [],
    },
    input.openPositions,
    input.candidateSymbols,
    input.pendingSymbols,
  );
  const pendingThesisUpdates = new Map<string, PendingThesisUpdate>();
  stageTrace.push('fallback_hold_wait');
  stageSteps.push({
    kind: 'fallback',
    round: maxRounds,
    title: '轮次上限兜底',
    summary: `经过 ${maxRounds} 轮工具调用未提交 finalize，已按高观望纪律兜底保持既有持仓与观望`,
  });
  return {
    text: fallback.text,
    latencyMs: totalLatencyMs,
    ttftMs: avgTtft(),
    ttftSamples,
    usage: {
      promptTokens: totalPrompt,
      completionTokens: totalCompletion,
      cachedTokens: totalCached,
      reasoningTokens: totalReasoning,
    },
    pendingThesisPlans: fallback.pendingThesisPlans,
    pendingThesisUpdates,
    stageTrace,
    stageSteps,
    usedFinalizeTool: false,
  };
}
