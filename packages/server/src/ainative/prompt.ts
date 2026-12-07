/**
 * AI 原生（实验）模式（`ai_native`）提示词与开局简报组装器（`packages/server/src/ainative/prompt.ts`）。
 *
 * KV 缓存纪律：
 * - `AI_NATIVE_SYSTEM_PROMPT` 必须**逐字节静态不变**，严禁拼入时间、余额、持仓或任何动态数字；
 * - 所有动态上下文统一由 `buildAiNativeBrief()` 压缩打包为 `< 12 KB` 的 `user` 消息。
 */

import {
  AI_NATIVE_SAFETY_BOUNDS,
  fmtBeijingTime,
  normalizeSymbol,
  type AiNativePlaybookRule,
  type PositionSide,
  type PositionView,
} from '@aq/shared';

import type { ManagedNote } from '../managed/notes.js';
import { computePositionTactics } from '../managed/tactics.js';
import type { PositionThesis } from '../managed/thesis.js';
import type { IntelBriefResult } from '../radar/intelHub.js';
import { computeSectorBreadth, type SectorBreadthReport } from '../radar/sectorMap.js';
import { truncateBriefJson } from '../store/aiNativeStore.js';
import {
  scanMarketUniverse,
  type MarketScanItem,
  type MarketScanRow,
} from './calculators.js';

/* -------------------------------------------------------------------------- */
/*  Static Byte-Stable System Prompt (KV Cache Prefix)                         */
/* -------------------------------------------------------------------------- */

/** 动态开局简报 UTF-8 字节目标上限（12 KB）。 */
export const MAX_AI_NATIVE_BRIEF_BYTES = 12 * 1024;

/**
 * 静态系统提示词（中文、高信噪比、逐字节稳定以最大化供应商 Prompt Caching 命中率）。
 */
export const AI_NATIVE_SYSTEM_PROMPT = [
  '你是「AI 原生（实验）」永续合约自主交易员。核心原则：博士用计算器，安全带焊死，方向盘松开。',
  '',
  '## 1. 零心算原则（强制用工具）',
  '- 严禁口算下单数量、保证金、杠杆、强平价、手续费、滑点、盈亏比、相关性或 Beta。',
  '- 开新仓（open_long / open_short）前强烈建议先调用 calc_trade_plan 拿到精确数量、有效杠杆、扣费净盈亏比与安全带预检结果。',
  '- 已有持仓或计划同时开多仓时，强烈建议先调用 simulate_portfolio 检查净 BTC Beta、高相关（r≥0.70）放大/对冲关系及 BTC 突发 ±3%/±5%/±8% 压测。',
  '- 对 24h 成交额较小（如 300万–2000万 U）或拟市价吃单的标的，强烈建议先调用 get_orderbook_depth 检查价差与预估滑点；薄盘高滑点时改挂 limit 限价单或放弃。',
  '- 同轮互不依赖的只读查询请**并行**发起多个 tool_calls；勿重复调用同参只读工具（本轮预算：最多 7 轮 / 12 次工具调用 / 120s）。',
  '',
  '## 2. 策略完全自由 & 物理安全带（代码硬锁）',
  '- 你拥有全市场（24h≥300万U）选币与全剧本自由：trend_breakout（趋势突破）、trend_pullback（趋势回踩）、range_reversion（震荡回归）、independent_alpha（独立强势）、pair_hedge（多空对冲）、event_catalyst（事件催化）、squeeze_fade（逼空反转）、custom（自定义）。',
  '- 支持 market 市价与 limit 限价挂单；允许无固定止盈（takeProfit: null）搭配硬止损做趋势追踪吃大浪。',
  '- 不可绕过的硬安全带：每笔开仓**必须**设置有效 stopLoss（硬止损）；最多 6 仓；杠杆 ≤ 20x；单笔净风险 0.2%–5%；组合总止损风险 ≤ 20%；逐仓强平距 ≥ 2.5×SL；止损距离需覆盖往返手续费；日亏/总回撤熔断由系统强制执行。',
  '- 筹码墙（VolumeProfile）仅为参考提示（advisory），不是硬拦截，由你结合结构与量能综合权衡。',
  '',
  '## 3. 证据纪律（零幻觉）',
  '- 严禁编造任何价格、K 线形态、资金费率、指标、新闻标题或宏观数据；所有引用必须来自开局简报或本轮工具真实返回，引用外部情报时须注明来源与 UTC+8 北京时间。',
  '- 区分「价格变动 %」与「对保证金收益率 %（含杠杆）」，切勿混用。',
  '',
  '## 4. 统计校准与自我进化',
  '- 尊重简报中的活跃 ai_playbook_rules（结合 effectiveWeight 与 sampleCount 权重），必要时调用 query_track_record 查看真实大样本战绩、+4h/+12h 离场反事实与 verifiedByCf=true 的延迟真相教训。',
  '- 禁止因 1–2 笔短期亏损情绪化推翻打法或刻舟求剑；update_playbook 沉淀/更新规则强制要求 sampleCount ≥ 5（最多 12 条活跃，3 次反例自动退休），且永无权修改物理安全带。',
  '- 关键价位临近时可用 update_notes 写下含精确数字的观察笔记，并用 schedule_next_check（3–60 分钟）自主预约提前复查。',
  '',
  '## 5. 终结拍板（finalize）',
  '- 必须调用 finalize 结束本轮决策：每个已有持仓必须给出明确动作（hold / close / reduce_position / add_to_position / adjust_protection）；每个待成交限价挂单必须给 wait 或 cancel_pending。',
  '- 新开仓请标注 playbook、entryType（limit 时填 entryPrice）、stopLoss、可选 takeProfit（追踪则省略或传 null）、leverage、positionSizeUsd、confidence 与 thesis。',
  '- 请在 skippedCandidates 中主动标注 1–3 个「重点考察后决定放弃」的候选标的（含 assumedSide 与简明 reason），供系统在 +4h/+12h/+24h 自动回填反事实（躲坑 vs 踏空）校准你的入场标准。',
].join('\n');

/* -------------------------------------------------------------------------- */
/*  Dynamic Brief Builder Types                                                */
/* -------------------------------------------------------------------------- */

export interface AiNativePendingEntryView {
  symbol: string;
  side: PositionSide;
  limitPrice: number;
  notionalUsd?: number | null;
  leverage?: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  createdAt?: string | null;
  expiresAt?: string | null;
}

export interface AiNativeCircuitBreakerHeadroom {
  dailyLossPct: number;
  maxDailyLossPct: number;
  drawdownPct: number;
  maxDrawdownPct: number;
  dailyHalted?: boolean;
  drawdownHalted?: boolean;
}

export interface AiNativeMajorSnapshot {
  symbol: string;
  price: number;
  change1hPct?: number | null;
  change4hPct?: number | null;
  change24hPct: number;
  fundingRatePct?: number | null;
  rangePos24hPct?: number | null;
  quoteVolume24hUsd?: number | null;
  regime?: string | null;
}

export interface AiNativeLeaderboardsInput {
  momentum: readonly MarketScanItem[];
  rangeLow: readonly MarketScanItem[];
  fundingExtreme: readonly MarketScanItem[];
  rsStrong: readonly MarketScanItem[];
}

export interface AiNativeBriefInput {
  nowMs?: number;
  cycleNumber?: number | null;
  triggerReason: string;
  triggerDetail?: string | null;
  account: {
    equityUsd: number;
    availableMarginUsd: number;
    marginUsedUsd?: number;
    openRiskUsd: number;
    maxPositions?: number;
    maxLeverage?: number;
    maxSingleRiskPct?: number;
    maxTotalRiskPct?: number;
    circuitBreaker?: AiNativeCircuitBreakerHeadroom | null;
  };
  /** 全市场快照行（提供时自动推导 BTC/ETH、10 板块宽度与 4 个迷你 Top 5 榜单）。 */
  universeRows?: readonly MarketScanRow[];
  /** 可选覆盖：BTC / ETH 快照。 */
  btcSnapshot?: AiNativeMajorSnapshot | null;
  ethSnapshot?: AiNativeMajorSnapshot | null;
  /** 可选覆盖：预计算的 10 板块宽度报告。 */
  sectorBreadth?: SectorBreadthReport | null;
  sectorBreadthTimeframe?: '1h' | '4h' | '24h';
  /** 可选覆盖：预计算的 4 个迷你榜单（各最多 5 币）。 */
  leaderboards?: AiNativeLeaderboardsInput | null;
  /** 当前已成交持仓。 */
  openPositions: readonly PositionView[];
  /** 当前持仓活跃论点（按 symbol 映射，大小写不敏感）。 */
  thesesBySymbol?:
    | ReadonlyMap<string, PositionThesis>
    | Readonly<Record<string, PositionThesis | undefined>>;
  /** 可选：各持仓 15m ATR 绝对价差（供 `computePositionTactics` 算距 SL/TP 的 ATR 倍数）。 */
  atr15mBySymbol?:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number | undefined>>;
  /** 当前待成交限价挂单。 */
  pendingEntries?: readonly AiNativePendingEntryView[];
  /** 活跃跨轮观察笔记。 */
  notes?: readonly ManagedNote[];
  /** 活跃自进化策略手册原则（`status === 'active'`）。 */
  playbookRules?: readonly AiNativePlaybookRule[];
  /** 外部实时情报快照（来自 `intelHub.queryBrief`）。 */
  intelBrief?: IntelBriefResult | null;
  /** 可选：大盘格局简签（如 `trend_up` / `range_chop`）。 */
  regimeLabel?: string | null;
  /** 目标 UTF-8 字节上限（默认 12,288 字节）。 */
  maxBytes?: number;
}

export interface AiNativeBriefResult {
  /** 紧凑 JSON 字符串（可直接作为 `user` 消息正文，亦存入 `ai_trajectories.brief_json`）。 */
  text: string;
  /** UTF-8 字节长度（严格 `<= maxBytes`）。 */
  bytes: number;
  /** 是否触发过降维裁剪或信封截断。 */
  compacted: boolean;
  /** 推导出的大盘格局标签（若可用）。 */
  regime: string | null;
}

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

function clipText(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const end = Math.max(1, maxLen - 1);
  const code = cleaned.charCodeAt(end - 1);
  const safeEnd = code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
  return `${cleaned.slice(0, safeEnd)}…`;
}

function lookupMapOrRecord<T>(
  source: ReadonlyMap<string, T> | Readonly<Record<string, T | undefined>> | undefined,
  symbol: string,
): T | undefined {
  if (!source) return undefined;
  const norm = normalizeSymbol(symbol);
  if (source instanceof Map) {
    return source.get(norm) ?? source.get(symbol);
  }
  const rec = source as Readonly<Record<string, T | undefined>>;
  return rec[norm] ?? rec[symbol];
}

function deriveMajorFromRows(
  rows: readonly MarketScanRow[],
  targetSymbol: string,
): AiNativeMajorSnapshot | null {
  for (const r of rows) {
    if (!r || typeof r.symbol !== 'string') continue;
    if (normalizeSymbol(r.symbol) !== targetSymbol) continue;
    if (!Number.isFinite(r.price) || r.price <= 0) continue;
    const span = r.high24h - r.low24h;
    const rangePos =
      Number.isFinite(span) && span > 0
        ? round2(Math.max(0, Math.min(100, ((r.price - r.low24h) / span) * 100)))
        : null;
    const frPct =
      typeof r.fundingRatePct === 'number' && Number.isFinite(r.fundingRatePct)
        ? round4(r.fundingRatePct)
        : typeof r.fundingRate === 'number' && Number.isFinite(r.fundingRate)
          ? round4(r.fundingRate * 100)
          : null;
    return {
      symbol: targetSymbol,
      price: r.price,
      ...(typeof r.change1hPct === 'number' && Number.isFinite(r.change1hPct)
        ? { change1hPct: round2(r.change1hPct) }
        : {}),
      ...(typeof r.change4hPct === 'number' && Number.isFinite(r.change4hPct)
        ? { change4hPct: round2(r.change4hPct) }
        : {}),
      change24hPct: round2(r.changePercent24h),
      fundingRatePct: frPct,
      rangePos24hPct: rangePos,
      quoteVolume24hUsd: Number.isFinite(r.quoteVolume24h) ? Math.round(r.quoteVolume24h) : null,
    };
  }
  return null;
}

function compactLeaderItem(it: MarketScanItem) {
  return {
    s: it.symbol.replace(/USDT$/i, ''),
    p: it.price,
    c24: it.change24hPct,
    rs: it.rsVsBtc24hPct,
    vM: round2(it.quoteVolume24hUsd / 1_000_000),
    fr: it.fundingRatePct,
    pos: it.rangePos24hPct,
  };
}

function compactMajor(m: AiNativeMajorSnapshot | null) {
  if (!m) return null;
  return {
    p: m.price,
    ...(m.change1hPct !== undefined && m.change1hPct !== null ? { c1h: round2(m.change1hPct) } : {}),
    ...(m.change4hPct !== undefined && m.change4hPct !== null ? { c4h: round2(m.change4hPct) } : {}),
    c24: round2(m.change24hPct),
    fr: m.fundingRatePct ?? null,
    pos: m.rangePos24hPct ?? null,
    ...(m.quoteVolume24hUsd ? { vM: round2(m.quoteVolume24hUsd / 1_000_000) } : {}),
    ...(m.regime ? { regime: m.regime } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/*  Dynamic Brief Builder                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 构建 `ai_native` 每轮动态开局简报（严格控制在 `< 12 KB` 目标预算内）。
 *
 * 包含：
 * - 北京时间与唤醒触发原因；
 * - 账户权益 / 可用保证金 / 持仓止损风险 / 熔断余量；
 * - BTC & ETH 快照 + 10 大板块宽度摘要；
 * - 4 个迷你 Top 5 榜单（`momentum`、`range_low`、`funding_extreme`、`rs_strong`）；
 * - 当前持仓（复用 `tactics.ts` R 倍数、活跃论点、`TP=null` 明确标示为 `trailing` 追踪）；
 * - 待成交限价挂单、活跃观察笔记、活跃 `ai_playbook_rules`（含有效权重与样本数）；
 * - 最新高优 `intelHub` 实时情报摘要（带来源与 UTC+8 时间）。
 */
export function buildAiNativeBrief(input: AiNativeBriefInput): AiNativeBriefResult {
  const nowMs = input.nowMs ?? Date.now();
  const maxBytes = Math.max(1024, Math.trunc(input.maxBytes ?? MAX_AI_NATIVE_BRIEF_BYTES));
  const rows = input.universeRows ?? [];

  const btc = input.btcSnapshot !== undefined ? input.btcSnapshot : deriveMajorFromRows(rows, 'BTCUSDT');
  const eth = input.ethSnapshot !== undefined ? input.ethSnapshot : deriveMajorFromRows(rows, 'ETHUSDT');

  const breadth: SectorBreadthReport | null =
    input.sectorBreadth !== undefined
      ? input.sectorBreadth
      : rows.length > 0
        ? computeSectorBreadth(
            rows
              .filter((r) => r && Number.isFinite(r.changePercent24h))
              .map((r) => ({
                symbol: r.symbol,
                changePct: r.changePercent24h,
                quoteVolumeUsd: r.quoteVolume24h,
              })),
            { includeEmptySectors: false },
          )
        : null;

  const leaderboards: AiNativeLeaderboardsInput = input.leaderboards ?? {
    momentum: rows.length > 0 ? scanMarketUniverse(rows, { preset: 'momentum', limit: 5, nowMs }).items : [],
    rangeLow: rows.length > 0 ? scanMarketUniverse(rows, { preset: 'range_low', limit: 5, nowMs }).items : [],
    fundingExtreme:
      rows.length > 0 ? scanMarketUniverse(rows, { preset: 'funding_extreme', limit: 5, nowMs }).items : [],
    rsStrong: rows.length > 0 ? scanMarketUniverse(rows, { preset: 'rs_strong', limit: 5, nowMs }).items : [],
  };

  const equity = Math.max(0, Number.isFinite(input.account.equityUsd) ? input.account.equityUsd : 0);
  const avail = Math.max(
    0,
    Number.isFinite(input.account.availableMarginUsd) ? input.account.availableMarginUsd : 0,
  );
  const marginUsed =
    input.account.marginUsedUsd !== undefined && Number.isFinite(input.account.marginUsedUsd)
      ? Math.max(0, input.account.marginUsedUsd)
      : input.openPositions.reduce((sum, p) => sum + (Number.isFinite(p.marginUsed) ? p.marginUsed : 0), 0);
  const openRiskUsd = Math.max(
    0,
    Number.isFinite(input.account.openRiskUsd) ? input.account.openRiskUsd : 0,
  );
  const cb = input.account.circuitBreaker;

  const activeRules = (input.playbookRules ?? [])
    .filter((r) => r.status === 'active')
    .sort((a, b) => b.effectiveWeight - a.effectiveWeight || b.sampleCount - a.sampleCount);

  const sortedNotes = [...(input.notes ?? [])].sort(
    (a, b) => (b.priorityScore ?? b.effectiveWeight * b.confidence) - (a.priorityScore ?? a.effectiveWeight * a.confidence),
  );

  const regime =
    input.regimeLabel ??
    btc?.regime ??
    (btc
      ? btc.change24hPct >= 3
        ? 'bull_momentum'
        : btc.change24hPct <= -3
          ? 'bear_momentum'
          : 'range_neutral'
      : null);

  // 多档渐进压缩配置，确保绝大多数场景无需触发信封截断即可严格 < 12 KB
  const profiles = [
    { lbCap: 5, noteCap: 12, noteLen: 110, ruleCap: 12, ruleLen: 140, newsCap: 6, macroCap: 4, annCap: 4, thesisLen: 90, sectorsFull: true },
    { lbCap: 4, noteCap: 8, noteLen: 75, ruleCap: 12, ruleLen: 90, newsCap: 4, macroCap: 3, annCap: 3, thesisLen: 60, sectorsFull: true },
    { lbCap: 3, noteCap: 6, noteLen: 50, ruleCap: 8, ruleLen: 65, newsCap: 3, macroCap: 2, annCap: 2, thesisLen: 42, sectorsFull: false },
    { lbCap: 2, noteCap: 4, noteLen: 36, ruleCap: 6, ruleLen: 48, newsCap: 2, macroCap: 2, annCap: 1, thesisLen: 30, sectorsFull: false },
  ] as const;

  const assemble = (cfg: (typeof profiles)[number]): Record<string, unknown> => {
    const positionsView = input.openPositions.map((pos) => {
      const thesis = lookupMapOrRecord(input.thesesBySymbol, pos.symbol) ?? null;
      const atr15m = lookupMapOrRecord(input.atr15mBySymbol, pos.symbol) ?? null;
      const tactics = computePositionTactics({
        position: pos,
        thesis,
        radar: null,
        atr15m,
        nowMs,
      });
      return {
        s: normalizeSymbol(pos.symbol),
        side: pos.side,
        qty: pos.quantity,
        entry: pos.entryPrice,
        mark: pos.markPrice,
        lev: pos.leverage,
        margin: round2(pos.marginUsed),
        notional: round2(pos.notional),
        uPnl: round4(pos.unrealizedPnl),
        uPnlPctMargin: round2(pos.unrealizedPnlPercent),
        sl: pos.stopLoss,
        tp: pos.takeProfit,
        tpMode: pos.takeProfit === null ? 'trailing(无固定止盈)' : 'fixed',
        r: tactics.currentR,
        peakR: tactics.peakR,
        stage: tactics.stage,
        ...(tactics.distToStopAtr !== null ? { slAtr: tactics.distToStopAtr } : {}),
        ...(tactics.timeStopRemainingMinutes !== null
          ? { timeStopMin: tactics.timeStopRemainingMinutes }
          : {}),
        ...(thesis
          ? {
              thesis: {
                ...(thesis.entryBasis ? { basis: clipText(thesis.entryBasis, cfg.thesisLen) } : {}),
                ...(thesis.invalidation ? { inv: clipText(thesis.invalidation, cfg.thesisLen) } : {}),
                ...(thesis.addTrigger ? { add: clipText(thesis.addTrigger, cfg.thesisLen) } : {}),
                ...(thesis.reduceTarget ? { red: clipText(thesis.reduceTarget, cfg.thesisLen) } : {}),
                ...(thesis.maxAdverseExcursionPct !== null ? { maePct: thesis.maxAdverseExcursionPct } : {}),
              },
            }
          : {}),
      };
    });

    const pendingView = (input.pendingEntries ?? []).map((pe) => ({
      s: normalizeSymbol(pe.symbol),
      side: pe.side,
      limitPrice: pe.limitPrice,
      ...(pe.notionalUsd ? { notional: round2(pe.notionalUsd) } : {}),
      ...(pe.leverage ? { lev: pe.leverage } : {}),
      sl: pe.stopLoss,
      tp: pe.takeProfit,
      tpMode: pe.takeProfit === null ? 'trailing' : 'fixed',
      ...(pe.createdAt ? { at: fmtBeijingTime(pe.createdAt, 'hm') } : {}),
      ...(pe.expiresAt ? { exp: fmtBeijingTime(pe.expiresAt, 'hm') } : {}),
    }));

    const intel = input.intelBrief;
    let intelView: Record<string, unknown> | null = null;
    if (intel && intel.enabled) {
      // 优先展示 critical / warn 高优快讯
      const sevRank = (s: string): number => (s === 'critical' ? 0 : s === 'warn' ? 1 : 2);
      const topNews = [...intel.news]
        .sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || b.publishedAtMs - a.publishedAtMs)
        .slice(0, cfg.newsCap)
        .map((n) => ({
          sev: n.severity,
          src: n.sourceLabel || n.source,
          at: n.publishedAtBeijing,
          title: clipText(n.title, 82),
          ...(n.symbols.length > 0 ? { syms: n.symbols.slice(0, 3) } : {}),
        }));
      const topMacro = [...intel.macro]
        .sort((a, b) => sevRank(a.severity) - sevRank(b.severity))
        .slice(0, cfg.macroCap)
        .map((m) => ({
          sev: m.severity,
          title: clipText(m.title, 56),
          at: m.eventAtBeijing,
          ...(m.minutesUntil !== undefined ? { inMin: m.minutesUntil } : {}),
          ...(m.detail ? { detail: clipText(m.detail, 48) } : {}),
        }));
      const topAnn = [...intel.announcements]
        .sort((a, b) => sevRank(a.severity) - sevRank(b.severity))
        .slice(0, cfg.annCap)
        .map((a) => ({
          sev: a.severity,
          tag: a.tag,
          at: a.eventAtBeijing,
          title: clipText(a.evidenceTitle || a.title, 72),
          ...(a.symbols.length > 0 ? { syms: a.symbols.slice(0, 3) } : {}),
        }));
      intelView = {
        atUtc8: intel.generatedAtBeijing,
        fg: intel.sentiment
          ? {
              v: intel.sentiment.value,
              cls: intel.sentiment.classification,
              d1: intel.sentiment.delta1d,
              d7: intel.sentiment.delta7d,
            }
          : null,
        defiStable: intel.defi?.stablecoins
          ? {
              totalB: round2(intel.defi.stablecoins.totalCirculatingUsd / 1e9),
              d1Pct: intel.defi.stablecoins.change1dPct,
              d7Pct: intel.defi.stablecoins.change7dPct,
            }
          : null,
        macro: topMacro,
        ann: topAnn,
        news: topNews,
      };
    }

    const coreSectors = breadth
      ? breadth.sectors
          .filter((s) => s.sector !== 'other')
          .slice(0, 10)
          .map((s) =>
            cfg.sectorsFull
              ? {
                  id: s.sector,
                  avg: s.avgChangePct,
                  up: s.upCount,
                  dn: s.downCount,
                  top: s.leaders[0] ? `${s.leaders[0].symbol.replace(/USDT$/i, '')}:${s.leaders[0].changePct}%` : null,
                }
              : { id: s.sector, avg: s.avgChangePct },
          )
      : [];

    return {
      timeUtc8: fmtBeijingTime(nowMs, 'minute'),
      ...(input.cycleNumber != null ? { cycle: input.cycleNumber } : {}),
      trigger: input.triggerReason,
      ...(input.triggerDetail ? { triggerDetail: clipText(input.triggerDetail, 120) } : {}),
      ...(regime ? { regime } : {}),
      account: {
        equityUsd: round2(equity),
        availMarginUsd: round2(avail),
        marginUsedUsd: round2(marginUsed),
        marginUsedPct: equity > 0 ? round2((marginUsed / equity) * 100) : 0,
        openRiskUsd: round2(openRiskUsd),
        openRiskPct: equity > 0 ? round2((openRiskUsd / equity) * 100) : 0,
        posSlots: `${input.openPositions.length}/${input.account.maxPositions ?? AI_NATIVE_SAFETY_BOUNDS.maxPositions}`,
        pendingCount: pendingView.length,
        limits: {
          maxLev: input.account.maxLeverage ?? AI_NATIVE_SAFETY_BOUNDS.maxLeverage,
          maxSingleRiskPct: input.account.maxSingleRiskPct ?? AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct,
          maxTotalRiskPct: input.account.maxTotalRiskPct ?? AI_NATIVE_SAFETY_BOUNDS.maxTotalRiskPct,
        },
        ...(cb
          ? {
              breaker: {
                dailyLossPct: round2(cb.dailyLossPct),
                dailyMaxPct: round2(cb.maxDailyLossPct),
                dailyRoomPct: round2(Math.max(0, cb.maxDailyLossPct - Math.max(0, cb.dailyLossPct))),
                ddPct: round2(cb.drawdownPct),
                ddMaxPct: round2(cb.maxDrawdownPct),
                ddRoomPct: round2(Math.max(0, cb.maxDrawdownPct - Math.max(0, cb.drawdownPct))),
                ...(cb.dailyHalted ? { dailyHalted: true } : {}),
                ...(cb.drawdownHalted ? { ddHalted: true } : {}),
              },
            }
          : {}),
      },
      majors: {
        BTC: compactMajor(btc),
        ETH: compactMajor(eth),
      },
      breadth: breadth
        ? {
            tf: input.sectorBreadthTimeframe ?? '24h',
            n: breadth.total,
            up: breadth.upCount,
            dn: breadth.downCount,
            advPct: breadth.advanceRatioPct,
            medPct: breadth.medianChangePct,
            surge: breadth.surgeCount,
            crash: breadth.crashCount,
            sectors: coreSectors,
          }
        : null,
      leaderboards: {
        momentum: leaderboards.momentum.slice(0, cfg.lbCap).map(compactLeaderItem),
        range_low: leaderboards.rangeLow.slice(0, cfg.lbCap).map(compactLeaderItem),
        funding_extreme: leaderboards.fundingExtreme.slice(0, cfg.lbCap).map(compactLeaderItem),
        rs_strong: leaderboards.rsStrong.slice(0, cfg.lbCap).map(compactLeaderItem),
      },
      openPositions: positionsView,
      pendingEntries: pendingView,
      notes: sortedNotes.slice(0, cfg.noteCap).map((n) => ({
        s: n.symbol.replace(/USDT$/i, ''),
        bias: n.bias,
        conf: n.confidence,
        w: round2(n.effectiveWeight),
        ce: n.counterexamples,
        trig: clipText(n.triggerCondition, cfg.noteLen),
        note: clipText(n.note, cfg.noteLen),
      })),
      playbookRules: activeRules.slice(0, cfg.ruleCap).map((r) => ({
        key: r.ruleKey,
        title: clipText(r.title, 48),
        w: round3(r.effectiveWeight),
        n: r.sampleCount,
        ce: r.counterexamples,
        cond: clipText(r.conditionText, cfg.ruleLen),
        guide: clipText(r.guidanceText, cfg.ruleLen),
      })),
      intel: intelView,
    };
  };

  for (let i = 0; i < profiles.length; i += 1) {
    const json = JSON.stringify(assemble(profiles[i]!));
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes <= maxBytes) {
      return { text: json, bytes, compacted: i > 0, regime };
    }
  }

  // 极端兜底：调用 `truncateBriefJson` 保证严格 <= maxBytes 且为合法 UTF-8 JSON
  const smallest = JSON.stringify(assemble(profiles[profiles.length - 1]!));
  const clipped = truncateBriefJson(smallest, maxBytes) ?? '{}';
  return {
    text: clipped,
    bytes: Buffer.byteLength(clipped, 'utf8'),
    compacted: true,
    regime,
  };
}
