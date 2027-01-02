/**
 * AutoQuant V5 可选机构级「AI 投委协同」叠加层（`packages/server/src/v4/aiOverlay.ts`）
 *
 * 设计哲学（Quantamental Investment Committee Overlay — 非 15m 猜涨跌）：
 *   1. **完全可选 · 默认关闭**：关闭时 0 LLM 调用、0 Token、与纯数学 V5 逐字节一致；
 *   2. **数学底座不可篡改**：四引擎（Carry 3.0 / Trend 3.0 / CSMOM 5d / FlowAttn 量价秩序流突破）与 Dual-Pod 事前协方差控波始终先产出确定性基准权重；
 *   3. **信息正交增量**：AI 聚焦纯 OHLCV 看不到的非结构化信息（宏观日历 CPI/FOMC、币安下架/公告、RSS 突发快讯、
 *      恐慌贪婪与衍生品爆仓/OI 拥挤流），充当机构风控官与投委复核员；
 *   4. **严格有界护栏（硬编码钳制，LLM 绝无法击穿）**：
 *      - 全局风险乘数 `portfolioRiskMultiplier ∈ [0.50, 1.25]`（4h 突发事件防御态严格 `[0.50, 1.00]`）；
 *      - 单币只允许 `veto (0×)` / `cut_half (0.5×)` / `keep (1.0×)` / `boost (1.25×)`，严禁发明池外币、严禁反手翻方向、
 *        严禁修改灾难硬止损或加窄止盈；
 *      - 防过度惊恐硬帽：单轮否决 ≤ min(3, max(1, floor(N * 0.25)))、减半 ≤ 5、增权 ≤ 4；
 *      - **Fail-Open**：模型超时 / 异常 / 输出非法 JSON 自动安全回落纯量化 `1.0×`，绝不阻断换仓。
 */

import {
  normalizeSymbol,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  type Kline,
  type V4AiOverlayAction,
  type V4AiOverlayAdjustment,
  type V4AiOverlayStatus,
} from '@aq/shared';

import type { DecisionModel } from '../trader/traderHelpers.js';
import type { PersistedV4AiOverlaySnapshot } from './stateStore.js';

export const V4_AI_RISK_MULT_MIN = 0.50;
/** P0-4 风险帽铁律：常规与突发防御态均硬夹紧 `<= 1.00`，AI 绝不得放大击穿 Dual-Pod 波动/回撤/危机帽。 */
export const V4_AI_RISK_MULT_MAX = 1.00;
export const V4_AI_EVENT_DEFENSE_RISK_MULT_MAX = 1.00;
/** 触发组合级防御性减仓穿透 25% 调仓死区的风险乘数阈值（<= 0.75 时穿透死区）。 */
export const V4_AI_FORCE_REBALANCE_RISK_MULT_THRESHOLD = 0.75;
export const V4_AI_MAX_VETOES = 3;
export const V4_AI_MAX_CUTS = 5;
/** P0-4 防御聚焦：禁用单币正向 boost 放大，避免击穿风控帽与被 25% 死区静默吞噬。 */
export const V4_AI_MAX_BOOSTS = 0;
export const V4_AI_OVERLAY_TIMEOUT_MS = 60_000;
export const V4_AI_EVENT_DEFENSE_COOLDOWN_MS = 3 * 3_600_000;
export const V4_AI_REASONING_MIN_MAX_TOKENS = 16_384;

export const V4_AI_ACTION_MULTIPLIER: Readonly<Record<V4AiOverlayAction, number>> = {
  veto: 0,
  cut_half: 0.5,
  keep: 1.0,
  boost: 1.0,
};

export interface V4AiCandidateBrief {
  symbol: string;
  side: 'long' | 'short';
  netWeight: number;
  trendContribution: number;
  carryContribution: number;
  csmomContribution: number;
  /** 第 4 引擎（FlowAttn 量价秩序流突破）权重贡献（可选，向后兼容存量调用方）。 */
  flowAttnWeight?: number;
  /** `flowAttnWeight` 的等价别名，兼容按 `*Contribution` 命名的调用方。 */
  flowAttnContribution?: number;
  ret24hPct: number | null;
  ret5dPct: number | null;
  ret7dPct: number | null;
  dd30dPct: number | null;
  dailyVolPct: number | null;
  funding7dPct: number | null;
  isOpen: boolean;
  openPnlPct: number | null;
  /** 候选在真实调仓计划中的分层：`'selected'`=拟入选实盘交易清单（会真实下单/持有），`'bench'`=排在仓位上限外的候补标的。 */
  selectionTier?: 'selected' | 'bench';
  /** 预演调仓动作（精准告知 AI 该币将新开/加仓/减仓/持有/清仓或处于候补）。 */
  plannedAction?: 'open' | 'add' | 'reduce' | 'hold' | 'close' | 'flip' | 'bench';
}

export interface V4AiOverlayInput {
  mode: 'rebalance' | 'event_defense';
  cycleNumber: number;
  profileLabel: string;
  equityUsd: number;
  currentDrawdownPct: number;
  realizedVolPct: number | null;
  targetVolPct: number;
  volScale: number;
  ddBrakeScale: number;
  regimeLabel: string;
  netBetaToBtc: number | null;
  /** 当前账户允许的最大持仓数（可选，用于在 A 表标题显式标明入选上限）。 */
  maxPositions?: number;
  candidates: readonly V4AiCandidateBrief[];
  eventRadarContext: string | null;
  intelBriefText: string | null;
  derivativesFlowText: string | null;
  criticalTriggerSummary?: string | null;
  model: DecisionModel;
  modelLabel: string;
  nowMs?: number;
  timeoutMs?: number;
}

export interface V4AiOverlayOutcome {
  status: V4AiOverlayStatus;
  portfolioRiskMultiplier: number;
  marketRegimeVerdict: string;
  summary: string;
  adjustments: V4AiOverlayAdjustment[];
  systemPrompt: string;
  userPrompt: string;
  rawResponse: string;
  cotTrace: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  eventTriggered: boolean;
  error: string | null;
  snapshot: PersistedV4AiOverlaySnapshot;
}

export interface ParsedV4AiOverlayPayload {
  portfolioRiskMultiplier: number;
  marketRegimeVerdict: string;
  summary: string;
  adjustments: Array<{
    symbol: string;
    action: V4AiOverlayAction;
    evidenceTag: string;
    reason: string;
  }>;
}

const VALID_EVIDENCE_TAGS = new Set([
  'macro_event',
  'coin_news',
  'crowd_squeeze',
  'regime_alignment',
  'vol_shock',
  'quant_core',
]);

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return 1.0;
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function pctStr(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

/** 从 4h K 线计算候选标的给 AI 投委的紧凑行情事实（零前视）。 */
export function summarizeKlineStatsForAi(klines4h: readonly Kline[] | undefined): {
  ret24hPct: number | null;
  ret5dPct: number | null;
  ret7dPct: number | null;
  dd30dPct: number | null;
} {
  if (!klines4h || klines4h.length < 7) {
    return { ret24hPct: null, ret5dPct: null, ret7dPct: null, dd30dPct: null };
  }
  const n = klines4h.length;
  const last = klines4h[n - 1]!.close;
  if (!Number.isFinite(last) || last <= 0) {
    return { ret24hPct: null, ret5dPct: null, ret7dPct: null, dd30dPct: null };
  }
  const retOf = (lag: number): number | null => {
    if (n <= lag) return null;
    const prev = klines4h[n - 1 - lag]!.close;
    return Number.isFinite(prev) && prev > 0 ? ((last / prev) - 1) * 100 : null;
  };
  let hi30 = 0;
  const start = Math.max(0, n - 180);
  for (let i = start; i < n; i += 1) {
    const h = klines4h[i]!.high;
    if (Number.isFinite(h) && h > hi30) hi30 = h;
  }
  const dd30dPct = hi30 > 0 ? ((last / hi30) - 1) * 100 : null;
  return {
    ret24hPct: retOf(6),
    ret5dPct: retOf(30),
    ret7dPct: retOf(42),
    dd30dPct,
  };
}

/** 构建机构投委系统提示词（紧凑、强约束、防过度干预）。 */
export function buildV4AiSystemPrompt(mode: 'rebalance' | 'event_defense'): string {
  const isDefense = mode === 'event_defense';
  return [
    `你是 AutoQuant 量化组合（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎：Carry 3.0 资金费套利 + Trend 3.0 宏观趋势 + CSMOM 5d 跨截面动量 + FlowAttn 量价秩序流突破）的首席风控与投委复核官（Quantamental IC Co-Pilot）。`,
    '',
    '核心原则（必须严格遵守）：',
    `1. 默认信任数学底座：量化组合 ${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎分舱控波底座已通过 4 年真实币安数据与嵌套样本外验证（夏普 >2.2）。没有确凿的外部事件、流动性/挤仓风险或结构性共振证据时，请保持 \`portfolioRiskMultiplier = 1.0\` 且 \`adjustments = []\`（宁可不干预，绝不凭直觉微调噪音）。`,
    '2. 你的真正价值在于纯 K 线看不到的信息：重大宏观事件（FOMC/CPI/地缘冲击）、币安下架/解锁/黑客暴雷新闻、衍生品极端挤仓与强平潮、以及跨引擎高度共振确认。',
    isDefense
      ? '3. 当前为【4h 突发高危事件紧急避险复核】：只允许防御性降险（`portfolioRiskMultiplier` ∈ [0.50, 1.00]；单币只允许 `veto` 清仓或 `cut_half` 减半，严禁 `boost` 加仓）。若事件与持仓无实质冲击，返回 `1.0` 与空数组。'
      : '3. 允许的唯一有界防御动作：`portfolioRiskMultiplier` ∈ [0.50, 1.00]（严禁 >1.0 放大击穿 Dual-Pod 风控帽；若需对已有持仓实质降杠杆，请给出 ≤0.75 以穿透 25% 调仓死区，避免 0.85~0.95 类无效微调）；单币 `adjustments` 仅可从候选 A 表中挑选并设为 `veto`（0×，最多 3 币，锁槽绝不自动替补未审 B 表）或 `cut_half`（0.5×，最多 5 币，中性舱系统会自动对称配平对侧）。',
    '4. 绝对禁止：发明候选表以外的币种、正向 boost 放大权重、改变任何币的多空方向、建议修改止损或增加窄止盈。',
    '5. 聚焦拟入选实盘标的：若清单分为【A. 拟入选实盘交易清单】与【B. 候补观察清单】，请优先审查 A 表（本轮真实下单/调仓/持仓的标的）；B 表排在仓位上限之外不会建仓，被你 veto 的 A 表槽位将直接锁定空出、绝不自动替补 B 表，切勿把有限的 veto/cut_half 配额浪费在 B 表上。',
    '',
    '必须只输出一个合法 JSON 对象（不要 markdown 围栏外废话，字段精简）：',
    '{"portfolioRiskMultiplier":1.0,"marketRegimeVerdict":"一句≤16字中文市场定性","summary":"一句≤60字中文投委复核结论","adjustments":[{"symbol":"BTCUSDT","action":"veto|cut_half","evidenceTag":"macro_event|coin_news|crowd_squeeze|regime_alignment|vol_shock","reason":"≤35字中文事实依据"}]}',
  ].join('\n');
}

/** 构建紧凑高信息密度投委简报（全字段已对齐，控制 Token 成本）。 */
export function buildV4AiUserPrompt(input: Omit<V4AiOverlayInput, 'model' | 'modelLabel' | 'timeoutMs'>): string {
  const lines: string[] = [
    `【复核类型】${input.mode === 'event_defense' ? '4h 突发高危事件防御复核（仅允许降险/清仓）' : '定时换仓投委复核'} · 周期 #${input.cycleNumber}`,
    `【组合现状】档位=${input.profileLabel} | 权益=${input.equityUsd.toFixed(2)} U | 当前回撤=${input.currentDrawdownPct.toFixed(2)}% | 事前年化波动=${input.realizedVolPct !== null ? input.realizedVolPct.toFixed(1) + '%' : '—'}（目标 ${input.targetVolPct.toFixed(0)}%，控波 ×${input.volScale.toFixed(2)}，制动 ×${input.ddBrakeScale.toFixed(2)}） | 姿态=${input.regimeLabel} | BTC净Beta=${input.netBetaToBtc !== null ? input.netBetaToBtc.toFixed(2) : '—'}`,
  ];

  if (input.criticalTriggerSummary) {
    lines.push(`【触发本次紧急复核的高危事件】${input.criticalTriggerSummary}`);
  }
  if (input.eventRadarContext) {
    lines.push(`【外部事件雷达（宏观日历/官方公告/RSS快讯）】\n${input.eventRadarContext}`);
  }
  if (input.intelBriefText) {
    lines.push(`【全市场情绪与情报摘要】\n${input.intelBriefText}`);
  }
  if (input.derivativesFlowText) {
    lines.push(`【衍生品 OI 与强平流】\n${input.derivativesFlowText}`);
  }
  if (!input.eventRadarContext && !input.intelBriefText && !input.derivativesFlowText) {
    lines.push('【外部情报】当前无活跃高危外部公告或突发宏观事件。');
  }

  lines.push('');
  lines.push(`【量化组合四引擎（${PORTFOLIO_QUANT_ENGINE_VERSION}）拟定组合清单（仅可对此表内标的做 veto/cut_half 防御降险，严禁 boost 或换方向）】`);
  const formatCandidateRow = (c: V4AiCandidateBrief): string => {
    const dir = c.side === 'long' ? 'LONG' : 'SHORT';
    const wt = `${c.netWeight >= 0 ? '+' : ''}${(c.netWeight * 100).toFixed(1)}%`;
    const flowW = c.flowAttnWeight ?? c.flowAttnContribution ?? 0;
    const slv = `${(c.trendContribution * 100).toFixed(0)}/${(c.carryContribution * 100).toFixed(0)}/${(c.csmomContribution * 100).toFixed(0)}/${(flowW * 100).toFixed(0)}`;
    const dv = c.dailyVolPct !== null ? `${c.dailyVolPct.toFixed(1)}%` : '—';
    const f7 = c.funding7dPct !== null ? pctStr(c.funding7dPct, 2) : '—';
    let op: string;
    if (c.plannedAction) {
      const heldPrefix = c.isOpen ? `持仓(${pctStr(c.openPnlPct, 1)})·` : '';
      switch (c.plannedAction) {
        case 'open':
          op = '拟新开';
          break;
        case 'add':
          op = `${heldPrefix}拟加仓`;
          break;
        case 'reduce':
          op = `${heldPrefix}拟减仓`;
          break;
        case 'flip':
          op = `${heldPrefix}拟反手`;
          break;
        case 'hold':
          op = `${heldPrefix}静默持有`;
          break;
        case 'close':
          op = `${heldPrefix}拟清仓`;
          break;
        case 'bench':
        default:
          op = c.isOpen ? `${heldPrefix}候补` : '候补(未入选)';
          break;
      }
    } else {
      op = c.isOpen ? `持仓(${pctStr(c.openPnlPct, 1)})` : '拟开';
    }
    return `${c.symbol} | ${dir} | ${wt} | ${slv} | ${pctStr(c.ret24hPct)} | ${pctStr(c.ret5dPct)} | ${pctStr(c.ret7dPct)} | ${pctStr(c.dd30dPct)} | ${dv} | ${f7} | ${op}`;
  };

  const hasTiering = input.candidates.some((c) => c.selectionTier !== undefined);
  if (hasTiering) {
    const selected = input.candidates
      .filter((c) => c.selectionTier === 'selected')
      .sort((a, b) => Math.abs(b.netWeight) - Math.abs(a.netWeight))
      .slice(0, 24);
    const bench = input.candidates
      .filter((c) => c.selectionTier !== 'selected')
      .sort((a, b) => Math.abs(b.netWeight) - Math.abs(a.netWeight))
      .slice(0, 6);
    const capNote =
      typeof input.maxPositions === 'number' && input.maxPositions > 0
        ? `/${input.maxPositions}`
        : '';
    lines.push(
      `--- A. 拟入选实盘交易清单（共 ${selected.length}${capNote} 仓 · 会真实下单/调仓，请优先复核排雷） ---`,
    );
    lines.push('Symbol | Dir | NetWt | Sleeves(T/C/M/F) | 24h | 5d | 7d | DD30d | dVol | Fund7d | Plan');
    for (const c of selected) {
      lines.push(formatCandidateRow(c));
    }
    if (bench.length > 0) {
      lines.push(
        `--- B. 候补观察清单（排在仓位上限外，共 ${bench.length} 币 · 默认不下单，勿浪费 veto/cut_half 配额） ---`,
      );
      for (const c of bench) {
        lines.push(formatCandidateRow(c));
      }
    }
  } else {
    lines.push('Symbol | Dir | NetWt | Sleeves(T/C/M/F) | 24h | 5d | 7d | DD30d | dVol | Fund7d | OpenPnL');
    const sorted = [...input.candidates]
      .sort((a, b) => Math.abs(b.netWeight) - Math.abs(a.netWeight))
      .slice(0, 24);
    for (const c of sorted) {
      lines.push(formatCandidateRow(c));
    }
  }
  lines.push('');
  lines.push('请直接返回严格 JSON（无确凿理由时保持 portfolioRiskMultiplier=1.0 且 adjustments=[]）。');
  return lines.join('\n');
}

/** 从 LLM 响应（含可选 ```json 围栏或前置思考文字）中安全提取并校验 JSON 载荷。 */
export function parseV4AiOverlayJson(rawText: string): ParsedV4AiOverlayPayload | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const candidates: string[] = [];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(trimmed);

  for (const text of candidates) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const multRaw = Number(obj.portfolioRiskMultiplier ?? obj.riskMultiplier ?? 1.0);
      if (!Number.isFinite(multRaw)) continue;
      const verdict =
        typeof obj.marketRegimeVerdict === 'string' && obj.marketRegimeVerdict.trim()
          ? obj.marketRegimeVerdict.trim().slice(0, 32)
          : '常规复核';
      const summary =
        typeof obj.summary === 'string' && obj.summary.trim()
          ? obj.summary.trim().slice(0, 140)
          : 'AI 投委已完成复核，按量化底座权重执行。';
      const rawAdj = Array.isArray(obj.adjustments) ? obj.adjustments : [];
      const adjustments: ParsedV4AiOverlayPayload['adjustments'] = [];
      for (const item of rawAdj) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const sym = typeof row.symbol === 'string' ? normalizeSymbol(row.symbol) : '';
        if (!sym) continue;
        const rawAct = typeof row.action === 'string' ? row.action.trim().toLowerCase() : '';
        const action: V4AiOverlayAction | null =
          rawAct === 'veto' || rawAct === 'cut_half' || rawAct === 'boost' || rawAct === 'keep'
            ? rawAct
            : null;
        if (!action || action === 'keep') continue;
        const rawTag = typeof row.evidenceTag === 'string' ? row.evidenceTag.trim().toLowerCase() : '';
        const evidenceTag = VALID_EVIDENCE_TAGS.has(rawTag) ? rawTag : 'quant_core';
        const reason =
          typeof row.reason === 'string' && row.reason.trim()
            ? row.reason.trim().slice(0, 80)
            : '投委风险调整';
        adjustments.push({ symbol: sym, action, evidenceTag, reason });
      }
      return {
        portfolioRiskMultiplier: multRaw,
        marketRegimeVerdict: verdict,
        summary,
        adjustments,
      };
    } catch {
      continue;
    }
  }
  return null;
}

export interface ClampAndApplyV4AiOverlayInput {
  mode: 'rebalance' | 'event_defense';
  payload: ParsedV4AiOverlayPayload;
  trendWeights: ReadonlyMap<string, number>;
  carryWeights: ReadonlyMap<string, number>;
  csmomWeights: ReadonlyMap<string, number>;
  /** 原生第 4 引擎（FlowAttn）权重（可选以向后兼容 3 引擎旧调用方）。 */
  flowAttnWeights?: ReadonlyMap<string, number>;
  /**
   * 可选：Dual-Pod 预缩放四引擎权重。传入后将同步应用硬夹紧 `portfolioRiskMultiplier (<=1.0)`、
   * 单币防御缩减与中性舱只降不升对称配平，直接产出可直接下发 `rebalancer` 的 `scaledDualPodWeights`。
   */
  dualPodWeights?: {
    trend: ReadonlyMap<string, number>;
    carry: ReadonlyMap<string, number>;
    csmom?: ReadonlyMap<string, number>;
    flowAttn?: ReadonlyMap<string, number>;
  };
  openSymbols?: ReadonlySet<string>;
  /** 是否在单侧 veto / cut_half 打破中性舱平衡时对称压缩偏重对侧（只降不升，绝不放大，默认 true）。 */
  rebalanceNeutralPods?: boolean;
}

export interface ClampAndApplyV4AiOverlayResult {
  portfolioRiskMultiplier: number;
  trendWeights: Map<string, number>;
  carryWeights: Map<string, number>;
  csmomWeights: Map<string, number>;
  flowAttnWeights: Map<string, number>;
  /** 当入参提供 `dualPodWeights` 时输出的已夹紧+已配平 Dual-Pod 权重。 */
  scaledDualPodWeights?: {
    trend: Map<string, number>;
    carry: Map<string, number>;
    csmom: Map<string, number>;
    flowAttn: Map<string, number>;
  };
  appliedAdjustments: V4AiOverlayAdjustment[];
  /** 被 AI 否决的标的清单（供 `rebalancer` 锁定原槽位，禁止自动替补未审 B 表）。 */
  vetoedSymbols: string[];
  /** 强防御干预需在 `rebalancer` 穿透 25% 死区的标的清单（`veto`/`cut_half` 或 `portfolioRiskMultiplier <= 0.75` 时含全部受影响标的）。 */
  forceRebalanceSymbols: string[];
  /** 当 `portfolioRiskMultiplier <= 0.75` 时为 true，提示 `rebalancer` 对防御性减仓穿透死区。 */
  forcePortfolioDefenseRebalance: boolean;
  vetoCount: number;
  cutCount: number;
  boostCount: number;
}

/**
 * 中性舱只降不升对称配平（Down-Only Neutral Rebalance）：
 * 若 AI 单侧 veto/cut_half 导致某中性引擎多头总权 != 空头总权，仅等比压缩较重一侧至与较轻一侧相等
 * （若一侧已归零则对侧同归零），绝不放大任何单币权重、绝不击穿 Dual-Pod 风险帽。
 */
function rebalanceNeutralSleeveDownOnly(
  before: ReadonlyMap<string, number>,
  after: Map<string, number>,
): Map<string, number> {
  if (after.size === 0 || before.size === 0) return after;
  let beforeL = 0;
  let beforeS = 0;
  for (const w of before.values()) {
    if (w > 0) beforeL += w;
    else if (w < 0) beforeS += -w;
  }
  // 原本就是单边（非多空对冲）时不做对称裁剪
  if (beforeL <= 1e-8 || beforeS <= 1e-8) return after;

  let afterL = 0;
  let afterS = 0;
  for (const w of after.values()) {
    if (w > 0) afterL += w;
    else if (w < 0) afterS += -w;
  }
  if (Math.abs(afterL - afterS) <= 1e-8) return after;

  // 只压缩相对原平衡比超出的那一边（按原始比例 targetRatio = beforeL / beforeS 保持原有 Beta 配比）
  const out = new Map<string, number>();
  if (afterL <= 1e-8 || afterS <= 1e-8) {
    return out; // 一侧已被清空，禁止保留裸奔单边残腿
  }
  const origRatio = beforeL / beforeS;
  const curRatio = afterL / afterS;
  let scaleL = 1.0;
  let scaleS = 1.0;
  if (curRatio > origRatio + 1e-6) {
    scaleL = Math.min(1.0, (afterS * origRatio) / afterL);
  } else if (curRatio < origRatio - 1e-6) {
    scaleS = Math.min(1.0, afterL / (afterS * origRatio));
  }
  for (const [sym, w] of after.entries()) {
    const next = w > 0 ? w * scaleL : w * scaleS;
    if (Number.isFinite(next) && Math.abs(next) > 1e-8) {
      out.set(sym, Math.sign(w) * Math.abs(next));
    }
  }
  return out;
}

/**
 * 纯函数硬钳制引擎（P0-4 升级版）：原生支持四引擎（Trend / Carry / CSMOM / FlowAttn）与 Dual-Pod 预缩放权重。
 * - 全局风险乘数硬夹紧于 `[0.50, 1.00]`，禁止正向 boost 放大，绝不击穿 Dual-Pod 波动/回撤/危机帽；
 * - 永不发明池外标的、永不翻转任何币的多空方向；
 * - 单侧 `veto`/`cut_half` 自动对中性舱执行只降不升对称配平，保住多空对冲平衡；
 * - 输出 `vetoedSymbols`（锁槽防未审 B 表替补）与 `forceRebalanceSymbols` / `forcePortfolioDefenseRebalance`（穿透 25% 死区）。
 */
export function clampAndApplyV4AiOverlay(
  input: ClampAndApplyV4AiOverlayInput,
): ClampAndApplyV4AiOverlayResult {
  const maxRiskMult =
    input.mode === 'event_defense' ? V4_AI_EVENT_DEFENSE_RISK_MULT_MAX : V4_AI_RISK_MULT_MAX;
  const portfolioRiskMultiplier = round2(
    clamp(input.payload.portfolioRiskMultiplier, V4_AI_RISK_MULT_MIN, maxRiskMult),
  );
  const flowIn = input.flowAttnWeights ?? new Map<string, number>();
  const rebalanceNeutral = input.rebalanceNeutralPods !== false;

  const knownSymbols = new Set<string>([
    ...input.trendWeights.keys(),
    ...input.carryWeights.keys(),
    ...input.csmomWeights.keys(),
    ...flowIn.keys(),
    ...(input.dualPodWeights ? input.dualPodWeights.trend.keys() : []),
    ...(input.dualPodWeights ? input.dualPodWeights.carry.keys() : []),
    ...(input.dualPodWeights?.csmom ? input.dualPodWeights.csmom.keys() : []),
    ...(input.dualPodWeights?.flowAttn ? input.dualPodWeights.flowAttn.keys() : []),
  ]);
  const totalCandidates = knownSymbols.size;
  const maxVetoes =
    totalCandidates <= 0
      ? 0
      : Math.min(V4_AI_MAX_VETOES, Math.max(1, Math.floor(totalCandidates * 0.25)));

  const seenSym = new Set<string>();
  const appliedAdjustments: V4AiOverlayAdjustment[] = [];
  const vetoedSymbols: string[] = [];
  const forceRebalanceSet = new Set<string>();
  let vetoCount = 0;
  let cutCount = 0;
  const boostCount = 0;

  for (const adj of input.payload.adjustments) {
    const sym = normalizeSymbol(adj.symbol);
    if (!sym || seenSym.has(sym) || !knownSymbols.has(sym)) continue;
    // P0-4：禁止 boost 放大击穿 Dual-Pod 风险帽（同时忽略 keep）
    if (adj.action === 'boost' || adj.action === 'keep') continue;
    if (input.mode === 'event_defense' && input.openSymbols && !input.openSymbols.has(sym)) {
      continue;
    }
    if (adj.action === 'veto') {
      if (vetoCount >= maxVetoes) continue;
      vetoCount += 1;
      vetoedSymbols.push(sym);
    } else if (adj.action === 'cut_half') {
      if (cutCount >= V4_AI_MAX_CUTS) continue;
      cutCount += 1;
    } else {
      continue;
    }
    seenSym.add(sym);
    forceRebalanceSet.add(sym);
    appliedAdjustments.push({
      symbol: sym,
      action: adj.action,
      multiplier: V4_AI_ACTION_MULTIPLIER[adj.action],
      evidenceTag: adj.evidenceTag,
      reason: adj.reason,
    });
  }

  const multBySym = new Map<string, number>();
  for (const a of appliedAdjustments) {
    multBySym.set(a.symbol, Math.min(1.0, Math.max(0, a.multiplier)));
  }

  const scaleMap = (
    src: ReadonlyMap<string, number>,
    globalMult: number,
    isNeutral: boolean,
  ): Map<string, number> => {
    const out = new Map<string, number>();
    let touchedBySingleSym = false;
    for (const [sym, w] of src.entries()) {
      const symM = multBySym.get(sym) ?? 1.0;
      if (symM < 0.9999) touchedBySingleSym = true;
      const next = w * symM * globalMult;
      if (Number.isFinite(next) && Math.abs(next) > 1e-6) {
        // 严格保号防反手，且总缩放绝不超过原值
        const capped = Math.min(Math.abs(w), Math.abs(next));
        out.set(sym, Math.sign(w) * capped);
      }
    }
    if (isNeutral && rebalanceNeutral && touchedBySingleSym) {
      return rebalanceNeutralSleeveDownOnly(src, out);
    }
    return out;
  };

  const trendWeights = scaleMap(input.trendWeights, 1.0, false);
  const carryWeights = scaleMap(input.carryWeights, 1.0, true);
  const csmomWeights = scaleMap(input.csmomWeights, 1.0, true);
  const flowAttnWeights = scaleMap(flowIn, 1.0, true);

  const scaledDualPodWeights = input.dualPodWeights
    ? {
        trend: scaleMap(input.dualPodWeights.trend, portfolioRiskMultiplier, false),
        carry: scaleMap(input.dualPodWeights.carry, portfolioRiskMultiplier, true),
        csmom: scaleMap(
          input.dualPodWeights.csmom ?? new Map<string, number>(),
          portfolioRiskMultiplier,
          true,
        ),
        flowAttn: scaleMap(
          input.dualPodWeights.flowAttn ?? new Map<string, number>(),
          portfolioRiskMultiplier,
          true,
        ),
      }
    : undefined;

  const forcePortfolioDefenseRebalance =
    portfolioRiskMultiplier <= V4_AI_FORCE_REBALANCE_RISK_MULT_THRESHOLD + 1e-9;
  if (forcePortfolioDefenseRebalance) {
    for (const sym of knownSymbols) forceRebalanceSet.add(sym);
    if (input.openSymbols) {
      for (const sym of input.openSymbols) {
        const norm = normalizeSymbol(sym);
        if (norm) forceRebalanceSet.add(norm);
      }
    }
  }

  return {
    portfolioRiskMultiplier,
    trendWeights,
    carryWeights,
    csmomWeights,
    flowAttnWeights,
    ...(scaledDualPodWeights ? { scaledDualPodWeights } : {}),
    appliedAdjustments,
    vetoedSymbols,
    forceRebalanceSymbols: [...forceRebalanceSet].sort(),
    forcePortfolioDefenseRebalance,
    vetoCount,
    cutCount,
    boostCount,
  };
}

/** 0ms 纯内存检测：4h 巡检期是否存在命中宏观或当前持仓的 `critical` 外部突发事件。 */
export function detectCriticalV4PatrolTrigger(input: {
  openSymbols: ReadonlySet<string>;
  lastEventDefenseMs: number;
  nowMs: number;
  eventItems?: ReadonlyArray<{
    severity: string;
    category: string;
    title: string;
    symbols: readonly string[];
    expiresAt?: string;
    expiresAtMs?: number;
  }>;
  intelMacroItems?: ReadonlyArray<{
    severity: string;
    title: string;
  }>;
}): { triggered: boolean; summary: string | null } {
  if (input.openSymbols.size === 0) return { triggered: false, summary: null };
  if (
    input.lastEventDefenseMs > 0 &&
    input.nowMs - input.lastEventDefenseMs < V4_AI_EVENT_DEFENSE_COOLDOWN_MS
  ) {
    return { triggered: false, summary: null };
  }

  const reasons: string[] = [];
  for (const ev of input.eventItems ?? []) {
    const expMs =
      ev.expiresAtMs !== undefined
        ? ev.expiresAtMs
        : typeof ev.expiresAt === 'string' && ev.expiresAt
          ? Date.parse(ev.expiresAt)
          : Number.NaN;
    if (Number.isFinite(expMs) && expMs <= input.nowMs) continue;
    const isCritical = ev.severity === 'critical';
    const isDelisting =
      ev.category === 'exchange_delist' ||
      ev.category === 'delisting' ||
      ev.category === 'security_hack';
    const isMacro = ev.category === 'macro_calendar' || ev.category === 'macro';
    if (!isCritical && !isDelisting) continue;
    const matched = ev.symbols
      .map((s) => normalizeSymbol(s))
      .filter((s) => s && input.openSymbols.has(s));
    if (matched.length > 0) {
      reasons.push(`持仓高危事件(${matched.join('/')}): ${ev.title.slice(0, 60)}`);
    } else if (isCritical && isMacro) {
      reasons.push(`高危宏观冲击: ${ev.title.slice(0, 60)}`);
    }
  }
  for (const m of input.intelMacroItems ?? []) {
    if (m.severity === 'critical') {
      reasons.push(`情报中枢高危告警: ${m.title.slice(0, 60)}`);
    }
  }

  if (reasons.length === 0) return { triggered: false, summary: null };
  return { triggered: true, summary: reasons.slice(0, 3).join('；') };
}

async function completeWithTimeout(
  model: DecisionModel,
  systemPrompt: string,
  userPrompt: string,
  opts: { maxTokens?: number; timeoutMs: number },
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`AI 投委响应超时（>${Math.round(opts.timeoutMs / 1000)}s）`));
      }, opts.timeoutMs);
    });
    return await Promise.race([
      model.complete(systemPrompt, userPrompt, {
        signal: controller.signal,
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      }),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 调用配置好的 LLM 执行一轮 V4.5 AI 投委复核（带推理模型截断自动重试与 Fail-Open 降级）。
 */
export async function evaluateV4AiOverlay(input: V4AiOverlayInput): Promise<V4AiOverlayOutcome> {
  const startedAt = Date.now();
  const nowMs = input.nowMs ?? startedAt;
  const timeoutMs = input.timeoutMs ?? V4_AI_OVERLAY_TIMEOUT_MS;
  const systemPrompt = buildV4AiSystemPrompt(input.mode);
  const userPrompt = buildV4AiUserPrompt(input);

  let rawResponse = '';
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;
  let cachedTokens: number | null = null;
  let reasoningTokens: number | null = null;
  let lastError: string | null = null;

  // 最多 2 次尝试：不把 LlmClient 的大输出预算压小（推理模型需要思考空间），仅在预算不足时抬高至 >=16k
  const baseBudget =
    typeof input.model.outputBudgetTokens === 'number' &&
    Number.isFinite(input.model.outputBudgetTokens) &&
    input.model.outputBudgetTokens >= V4_AI_REASONING_MIN_MAX_TOKENS
      ? undefined
      : V4_AI_REASONING_MIN_MAX_TOKENS;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const attemptUserPrompt =
        attempt === 0
          ? userPrompt
          : `${userPrompt}\n\n[重试要求] 上一次回复为空或非合法 JSON。请立刻压缩思考过程，直接输出单行合法 JSON 对象，禁止额外文字。`;
      const maxTokens =
        attempt === 0
          ? baseBudget
          : Math.max(V4_AI_REASONING_MIN_MAX_TOKENS * 2, input.model.outputBudgetTokens ?? 32_768);
      const res = await completeWithTimeout(input.model, systemPrompt, attemptUserPrompt, {
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        timeoutMs,
      });
      rawResponse = res.text ?? '';
      if (res.usage) {
        promptTokens = (promptTokens ?? 0) + (res.usage.promptTokens ?? 0);
        completionTokens = (completionTokens ?? 0) + (res.usage.completionTokens ?? 0);
        if (typeof res.usage.cachedTokens === 'number') {
          cachedTokens = (cachedTokens ?? 0) + res.usage.cachedTokens;
        }
        if (typeof res.usage.reasoningTokens === 'number') {
          reasoningTokens = (reasoningTokens ?? 0) + res.usage.reasoningTokens;
        }
      }
      const parsed = parseV4AiOverlayJson(rawResponse);
      if (parsed) {
        const latencyMs = Date.now() - startedAt;
        const maxMult =
          input.mode === 'event_defense' ? V4_AI_EVENT_DEFENSE_RISK_MULT_MAX : V4_AI_RISK_MULT_MAX;
        const safeMult = round2(clamp(parsed.portfolioRiskMultiplier, V4_AI_RISK_MULT_MIN, maxMult));
        const status: V4AiOverlayStatus =
          input.mode === 'event_defense' ? 'event_defense' : 'applied';
        const sanitizedAdj: V4AiOverlayAdjustment[] = parsed.adjustments
          .filter((a) => a.action === 'veto' || a.action === 'cut_half')
          .map((a) => ({
            symbol: a.symbol,
            action: a.action,
            multiplier: V4_AI_ACTION_MULTIPLIER[a.action],
            evidenceTag: a.evidenceTag,
            reason: a.reason,
          }));
        const snapshot: PersistedV4AiOverlaySnapshot = {
          enabled: true,
          modelLabel: input.modelLabel,
          status,
          portfolioRiskMultiplier: safeMult,
          marketRegimeVerdict: parsed.marketRegimeVerdict,
          summary: parsed.summary,
          adjustments: sanitizedAdj,
          vetoCount: sanitizedAdj.filter((a) => a.action === 'veto').length,
          cutCount: sanitizedAdj.filter((a) => a.action === 'cut_half').length,
          boostCount: 0,
          latencyMs,
          promptTokens,
          completionTokens,
          evaluatedAtMs: nowMs,
          eventTriggered: input.mode === 'event_defense',
          error: null,
        };
        const cotLines = [
          `【AI 投委协同 · ${input.modelLabel}】（耗时 ${(latencyMs / 1000).toFixed(1)}s · 风险乘数 ×${safeMult.toFixed(2)}）`,
          `- 市场定性：${parsed.marketRegimeVerdict}`,
          `- 投委结论：${parsed.summary}`,
        ];
        if (sanitizedAdj.length > 0) {
          for (const a of sanitizedAdj) {
            cotLines.push(`  · [${a.action.toUpperCase()} ×${a.multiplier}] ${a.symbol}（${a.evidenceTag}）：${a.reason}`);
          }
        } else {
          cotLines.push('- 单币干预：无（维持纯数学四引擎基准配权）');
        }
        return {
          status,
          portfolioRiskMultiplier: safeMult,
          marketRegimeVerdict: parsed.marketRegimeVerdict,
          summary: parsed.summary,
          adjustments: sanitizedAdj,
          systemPrompt,
          userPrompt,
          rawResponse,
          cotTrace: cotLines.join('\n'),
          latencyMs,
          promptTokens,
          completionTokens,
          cachedTokens,
          reasoningTokens,
          eventTriggered: input.mode === 'event_defense',
          error: null,
          snapshot,
        };
      }
      lastError = rawResponse.trim()
        ? 'AI 返回内容无法解析为合法 JSON 投委指令'
        : 'AI 返回空内容（可能因推理耗尽输出上限）';
    } catch (err) {
      lastError = (err as Error).message || 'AI 投委调用异常';
      break;
    }
  }

  // Fail-Open：任何异常绝不阻断 V5 量化主链路，回退 1.0× 纯数学权重
  const latencyMs = Date.now() - startedAt;
  const fallbackSummary = `AI 投委暂不可用（${lastError ?? '未知异常'}），已自动 Fail-Open 保持纯数学四引擎 1.00× 执行。`;
  const snapshot: PersistedV4AiOverlaySnapshot = {
    enabled: true,
    modelLabel: input.modelLabel,
    status: 'fallback',
    portfolioRiskMultiplier: 1.0,
    marketRegimeVerdict: '降级纯量化',
    summary: fallbackSummary,
    adjustments: [],
    vetoCount: 0,
    cutCount: 0,
    boostCount: 0,
    latencyMs,
    promptTokens,
    completionTokens,
    evaluatedAtMs: nowMs,
    eventTriggered: input.mode === 'event_defense',
    error: lastError,
  };
  return {
    status: 'fallback',
    portfolioRiskMultiplier: 1.0,
    marketRegimeVerdict: '降级纯量化',
    summary: fallbackSummary,
    adjustments: [],
    systemPrompt,
    userPrompt,
    rawResponse,
    cotTrace: `【AI 投委协同 · Fail-Open 降级】${fallbackSummary}`,
    latencyMs,
    promptTokens,
    completionTokens,
    cachedTokens,
    reasoningTokens,
    eventTriggered: input.mode === 'event_defense',
    error: lastError,
    snapshot,
  };
}
