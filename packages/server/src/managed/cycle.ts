/**
 * 智能托管 2.0 周期编排层（`packages/server/src/managed/cycle.ts`）
 *
 * 将「AI500 六维全市场雷达扫描 → Top 3–5 + 持仓黄金三周期 K 线拉取 → 筹码结构 & 清算磁吸计算 →
 * 15m 环比增量 Δ → 快照回补」封装在 `managed/` 独立目录内。
 *
 * `autoTrader.ts` 仅需在 `mode === 'ai_managed'` 处做极薄委托，不往 1.47 万行主文件堆业务代码。
 */

import {
  CORE_MAJOR_SYMBOLS,
  CORE_MAJOR_SYMBOL_SET,
  isNonCryptoAsset,
  isStableBaseAsset,
  normalizeSymbol,
  type Kline,
  type MarketSnapshot,
  type StrategyConfig,
} from '@aq/shared';

import type { SymbolRegistry } from '../binance/symbols.js';
import { createLogger } from '../logger.js';
import type { MarketPort } from '../market/port.js';
import type { MarketDataService } from '../market/service.js';
import {
  AI500_DEFAULTS,
  AI500_MIN_WALL_VOLUME_SHARE,
  computeReturnPct,
  filterRadarUniverse,
  rankAi500Candidates,
  scoreAi500Symbol,
  selectMultiArchetypeCandidates,
  selectPrescreenSymbols,
  type Ai500Archetype,
  type Ai500Candidate,
  type Ai500DerivativesFlowInput,
  type Ai500ScoreInput,
  type Ai500ScoredCandidate,
  type Ai500Weights,
  type RadarBias,
  type RadarUniverseRow,
} from '../radar/ai500.js';
import type { RadarDeltaTracker } from '../radar/deltaTracker.js';
import { getSharedDerivativesFlow, type DerivativesFlowProvider, type SymbolDerivativesFlow } from '../radar/derivativesFlow.js';
import { getSharedEventRadar } from '../radar/eventRadar.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import { getSharedOiSurge } from '../radar/oiSurge.js';
import {
  computeVolumeProfile,
  formatCompactPrice,
  type VolumeProfileResult,
} from '../radar/volumeProfile.js';
import {
  classifyBtcMacroRegime,
  classifyMarketRegimeV2,
  type BtcMacroRegimeResult,
  type MarketRegimeV2Result,
} from './eventGate.js';
import type { ManagedNote } from './notes.js';
import {
  evaluateNotePriceTriggers,
  extractNoteWatchedSymbolsWithTriggers,
  isNoteTriggerCandidateEligible,
  type NoteTriggerPriceSnapshot,
} from './noteTrigger.js';
import { MANAGED_KLINE_BARS, type ManagedSymbolDossier } from './prompt.js';

export {
  classifyBtcMacroRegime,
  classifyMarketRegimeV2,
  DEFAULT_LLM_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MIN_RADAR_SCORE_TO_WAKE,
  evaluateManagedLlmGate,
  type BtcMacroRegime,
  type BtcMacroRegimeOptions,
  type BtcMacroRegimeResult,
  type BtcMacroTrendDirection,
  type ManagedLlmGateInput,
  type ManagedLlmGateReason,
  type ManagedLlmGateResult,
  type MarketRegimeV2,
  type MarketRegimeV2Input,
  type MarketRegimeV2Result,
} from './eventGate.js';

const log = createLogger('managed:cycle');

const CONCURRENCY = 6;
/** 展开候选上限：聚焦 Top 4 真龙候选（仍受 prompt.ts 3 万字逐级压缩保护）。 */
export const TOP_RADAR_PICKS = 4;
/** 取消无条件强塞慢主流：主流币凭真实分数竞争，仅当全池无达标山寨候选时才由主流兜底补位。 */
export const GUARANTEED_CORE_MAJOR_PICKS = 0;
/** 轨 2 山寨起爆池独立门槛（彻底脱离旧 config.coinSource.minQuoteVolume24h 100M 继承）。 */
export const ALT_SCAN_MIN_QUOTE_VOLUME_24H = AI500_DEFAULTS.minQuoteVolume24h; // $20M
export const ALT_SCAN_MIN_OI_USD = AI500_DEFAULTS.minOpenInterestUsd; // $8M
export const PULSE_MIN_QUOTE_VOLUME_24H = 10_000_000; // $10M
export const PULSE_MIN_OI_USD = 3_000_000; // $3M

/** AI500 v3 原型紧凑中文简标，供雷达摘要行与排行榜展示。 */
export const AI500_ARCHETYPE_SHORT_LABELS: Readonly<Record<Ai500Archetype, string>> = {
  ignition: '起爆',
  pullback: '回踩',
  squeeze: '挤压',
  compression: '压缩',
  none: '',
} as const;

/** 临近下架永续（deliveryDate 落在未来 7 天内）在候选预筛期自动排除（已有持仓/挂单始终豁免）。 */
const DELISTING_EXCLUDE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** 1h 强平偏斜有效总强平额底线（与 `derivativesFlow.ts` 保持同一去噪口径）。 */
const MIN_LIQ_IMBALANCE_TOTAL_USD = 50_000;

/* -------------------------------------------------------------------------- */
/*  AI500 v3 Pure Helpers (Headroom & Derivatives Flow Mapping)                */
/* -------------------------------------------------------------------------- */

/**
 * 基于筹码分布（VolumeProfile）与标的顺向方向计算顺向距最近有效筹码墙空间（% 与 ATR15m 倍数）。
 * - `long` 看上方阻力墙 `upperWall`；`short` 看下方支撑墙 `lowerWall`；
 * - 仅当墙体成交额占比 `volumeShare >= AI500_MIN_WALL_VOLUME_SHARE`（5% 以上真实筹码堆积）时计为有效墙；
 * - 低于 5% 的弱噪点档位或顺向无墙时返回 `null`（绝不误拦截主浪突破）。
 */
export function computeDirectionalWallHeadroom(
  vp: VolumeProfileResult | null,
  bias: RadarBias,
  atr15mPct: number,
): {
  headroomToWallPct: number | null;
  headroomToWallAtr: number | null;
  wallVolumeShare: number | null;
} {
  if (!vp || bias === 'neutral') {
    return { headroomToWallPct: null, headroomToWallAtr: null, wallVolumeShare: null };
  }
  const wall = bias === 'long' ? vp.upperWall : vp.lowerWall;
  if (!wall || !Number.isFinite(wall.offsetPct)) {
    return { headroomToWallPct: null, headroomToWallAtr: null, wallVolumeShare: null };
  }
  if (!Number.isFinite(wall.volumeShare) || wall.volumeShare < AI500_MIN_WALL_VOLUME_SHARE) {
    return { headroomToWallPct: null, headroomToWallAtr: null, wallVolumeShare: null };
  }
  const pct = Math.max(0, bias === 'long' ? wall.offsetPct : -wall.offsetPct);
  const atrMult = Number.isFinite(atr15mPct) && atr15mPct > 0 ? pct / atr15mPct : null;
  return {
    headroomToWallPct: pct,
    headroomToWallAtr: atrMult,
    wallVolumeShare: wall.volumeShare,
  };
}

/**
 * 将 `SymbolDerivativesFlow` 归一化为 `scoreAi500Symbol` 消费的 `Ai500DerivativesFlowInput`（零 I/O）。
 */
export function toAi500DerivativesFlow(
  flow: SymbolDerivativesFlow | null | undefined,
): Ai500DerivativesFlowInput | null {
  if (!flow) return null;

  const w1 = flow.liquidations?.window1h;
  const liquidationImbalance1h =
    w1 && Number.isFinite(w1.totalLiqUsd) && w1.totalLiqUsd >= MIN_LIQ_IMBALANCE_TOTAL_USD
      ? (w1.shortLiqUsd - w1.longLiqUsd) / w1.totalLiqUsd
      : null;

  const top = flow.topTraderPositionRatio;
  const topTraderLongShortRatio =
    top && Number.isFinite(top.ratio) && top.ratio > 0 ? top.ratio : null;
  let topTraderRatioChangePct: number | null = null;
  if (top && top.delta !== null && Number.isFinite(top.delta) && Number.isFinite(top.ratio)) {
    const prevRatio = top.ratio - top.delta;
    if (prevRatio > 0) {
      topTraderRatioChangePct = (top.delta / prevRatio) * 100;
    }
  }

  const taker = flow.takerLongShortRatio;
  const takerBuySellRatio =
    taker && Number.isFinite(taker.buySellRatio) && taker.buySellRatio > 0
      ? taker.buySellRatio
      : null;

  if (
    liquidationImbalance1h === null &&
    topTraderLongShortRatio === null &&
    topTraderRatioChangePct === null &&
    takerBuySellRatio === null
  ) {
    return null;
  }

  return {
    liquidationImbalance1h,
    topTraderLongShortRatio,
    topTraderRatioChangePct,
    takerBuySellRatio,
  };
}

/**
 * AI500 v3 两段式精准评分（纯数学零 I/O，<0.05ms）：
 *   1. 初次不带墙距算得 100% 无前视的 `bias` 与 `atr15mPct`；
 *   2. 按 `bias` 选取顺向最近筹码墙（多看 `upperWall` / 空看 `lowerWall`）计算 `headroomToWallAtr` 与 `headroomToWallPct`，
 *      若存在顺向墙则精算一次最终分，确保顺向贴墙过滤与空间加分方向 100% 准确。
 */
export function scoreAi500WithVolumeProfile(
  input: Omit<Ai500ScoreInput, 'headroomToWallAtr' | 'headroomToWallPct'> & {
    volumeProfile: VolumeProfileResult | null;
  },
  thresholds: {
    strongThreshold?: number;
    watchThreshold?: number;
    weights?: Partial<Ai500Weights>;
  } = {},
): Ai500ScoredCandidate {
  const { volumeProfile, ...scoreInput } = input;
  const prelim = scoreAi500Symbol(scoreInput, thresholds);
  const { headroomToWallPct, headroomToWallAtr, wallVolumeShare } = computeDirectionalWallHeadroom(
    volumeProfile,
    prelim.bias,
    prelim.metrics.atr15mPct,
  );
  if (headroomToWallPct === null && headroomToWallAtr === null) {
    return prelim;
  }
  const pass2Input: Ai500ScoreInput = {
    ...scoreInput,
    headroomToWallPct,
    headroomToWallAtr,
    ...(wallVolumeShare !== null ? { wallVolumeShare } : {}),
  };
  return scoreAi500Symbol(pass2Input, thresholds);
}

/* -------------------------------------------------------------------------- */
/*  Public types                                                               */
/* -------------------------------------------------------------------------- */

export interface ManagedCycleInput {
  config: StrategyConfig;
  market: MarketPort;
  marketData: MarketDataService;
  registry: SymbolRegistry;
  deltaTracker: RadarDeltaTracker;
  /** 本轮当前持仓标的（必须无条件展开）。 */
  heldSymbols: readonly string[];
  /** BUG-6 修复：本轮在途限价挂单标的（即使跌出 Top 6 也必须展开完整三周期 K 线，避免模型盲评）。 */
  pendingSymbols?: readonly string[];
  /** 强制展开标的（例如异动唤醒的 `trigger.symbol`，无条件进初筛、打分与 `dossiers`，绝不蒸发）。 */
  forcedSymbols?: readonly string[];
  /** 观察名单标的（优先进入初筛）。 */
  watchedSymbols: readonly string[];
  /** 上游已有快照（用于 static 模式或测试替身无缝降级）。 */
  existingSnapshots: readonly MarketSnapshot[];
  /** 标的单笔最小名义额与杠杆上限映射（可选，用于提示词）。 */
  leverageCaps?: ReadonlyMap<string, number>;
  /** M4.3：来自成交归因引擎的校准权重与准入红线（缺省沿用基准）。 */
  calibration?: {
    weights?: Partial<Ai500Weights>;
    strongThreshold?: number;
    watchThreshold?: number;
  };
  /** P2.2：可选衍生品流数据源注入（缺省使用进程级共享公共强平流+大户比服务）。 */
  derivativesFlow?: DerivativesFlowProvider;
  /** 可选活跃观察笔记：用于将带价位触发条件的笔记标的并入扫描并在本轮纯内存检测触达。 */
  activeNotes?: readonly ManagedNote[];
  /** 可选由异动唤醒预先传递的笔记价位触发标的（单轮消费，与本轮实时检测结果取并集）。 */
  noteTriggeredSymbols?: readonly string[] | ReadonlySet<string>;
  /** 可选再入冷却截止时间映射（symbol → epoch ms），传递给 `evaluateNotePriceTriggers` 避免冷却期内被笔记反复触发。 */
  reentryCooldownUntilBySymbol?: ReadonlyMap<string, number>;
  /** 纯量化模式专用：解除 LLM 6 标的上下文截断，将全 30 扫描池中所有顺势达标/强关注候选一并展开。 */
  expandAllActionableForQuant?: boolean;
  /** 纯量化模式专用：跳过不使用的 1m K 线 REST 拉取，进一步压降单轮延迟与接口权重。 */
  skip1mKlines?: boolean;
  nowMs?: number;
}

export interface ManagedCycleResult {
  /** 已组装好的深度展开标的档案（持仓/挂单/强制展开/笔记触发在前 + 多原型双轨 Top 6 雷达高分在后）。 */
  dossiers: ManagedSymbolDossier[];
  /** 全市场雷达 Top 10 极简榜。 */
  radarLeaderboard: Ai500Candidate[];
  /** 需要并入本轮 `snapshots` 以通过风控与解析器校验的完整快照列表。 */
  snapshots: MarketSnapshot[];
  /** P2.2：展开标的对应的实时强平流 + 大户多空比 + 主动买卖量比映射（供下游 Prompt 无冲突接入）。 */
  derivativesFlowBySymbol: Map<string, SymbolDerivativesFlow>;
  /** BTC 市场基准单行摘要。 */
  btcBenchmarkLine: string | null;
  /** 开关 D：基于已收盘 BTC 4h K 线的宏观 Regime 判定结果。 */
  btcMacroRegime?: BtcMacroRegimeResult | null;
  /** 开关 D：可直接传入 Prompt 的 BTC 4h 宏观 Regime 单行摘要。 */
  macroRegimeSummary?: string | null;
  /** V3：全市场格局识别器 V2 结果（综合 BTC 4h + 广度 + 中位 ATR%）。 */
  marketRegimeV2?: MarketRegimeV2Result | null;
  /** V3：可直接传入 Prompt 的全市场格局 V2 单行摘要。 */
  marketRegimeV2Summary?: string | null;
  /** AI500 v3 全扫描池达标候选总数（`qualified === true`，含三类交易原型起爆/回踩/挤压达标与强关注且非贴墙、非逆宏观）。 */
  qualifiedCount: number;
  /** 本轮已触达观察笔记结构价位的标的列表（融合异动唤醒与常规周期实时评估）。 */
  noteTriggeredSymbols: string[];
  /** 写入运行日志与审计摘要的一句话雷达战报。 */
  radarSummaryLine: string;
}

/* -------------------------------------------------------------------------- */
/*  Bounded Concurrency Helper                                                 */
/* -------------------------------------------------------------------------- */

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx;
      idx += 1;
      out[current] = await worker(items[current]!);
    }
  });
  await Promise.all(runners);
  return out;
}

/* -------------------------------------------------------------------------- */
/*  Core Orchestrator                                                          */
/* -------------------------------------------------------------------------- */

/**
 * 执行一次 `ai_managed` 2.0 雷达扫描与标的档案组装。
 *
 * 两条路径自动适配：
 *  - **实时动态全市场路径**（生产与动态源）：通过 `marketData.getUniverseOverview()` 扫描全市场永续合约，
 *    过滤流动性 → 初筛 Top 24 活跃标的 → 并发拉取 `15m(96)` + `4h(60)` + OI 变化 → AI500 六维打分 →
 *    选出 Top 4 + 全部持仓 → 仅对展开标的补拉 `1m(30)` + 计算筹码结构 + 15m Δ。
 *  - **静态 / 单测降级路径**（`sourceType === 'static'` 或 mock 未提供全市场视图）：
 *    直接对 `existingSnapshots` 执行完整 AI500 评分 + 筹码结构 + 15m Δ，零报错兼容所有测试夹具。
 */
export async function runManagedRadarCycle(input: ManagedCycleInput): Promise<ManagedCycleResult> {
  const nowMs = input.nowMs ?? Date.now();
  const heldList = input.heldSymbols.map(normalizeSymbol);
  const pendingList = (input.pendingSymbols ?? []).map(normalizeSymbol);
  const forcedList = (input.forcedSymbols ?? []).map(normalizeSymbol);
  const watchedList = input.watchedSymbols.map(normalizeSymbol);
  const preNoteTriggeredList = Array.from(input.noteTriggeredSymbols ?? [])
    .map(normalizeSymbol)
    .filter(Boolean);
  const noteWatchedSet = extractNoteWatchedSymbolsWithTriggers(input.activeNotes ?? [], nowMs);

  const heldSet = new Set(heldList);
  const pendingSet = new Set(pendingList);
  const forcedSet = new Set(forcedList);
  // 临近下架永续（deliveryDate 落在未来 7 天内）仅排除非持仓/非挂单的新开仓候选，已有持仓/挂单始终保留可管理与平仓
  const delistingCutoffMs = nowMs + DELISTING_EXCLUDE_WINDOW_MS;
  const isDelistingCandidate = (sym: string): boolean => {
    if (heldSet.has(sym) || pendingSet.has(sym)) return false;
    const deliveryDate = input.registry.get(sym)?.deliveryDate;
    return (
      typeof deliveryDate === 'number' &&
      Number.isFinite(deliveryDate) &&
      deliveryDate > 0 &&
      deliveryDate < delistingCutoffMs
    );
  };
  // 轨 1（核心主流常驻池）6 币 + 持仓 + 挂单 + 异动强制展开 + 观察名单 永远无条件进初筛并打分；
  // 观察笔记标的（noteWatchedSet / preNoteTriggeredList）在全市场扫描时必须仍过山寨流动性硬底线（Vol ≥ $20M 且 OI ≥ $8M，或 WS 脉冲达标），
  // 严防陈旧笔记将 $7M 级别薄盘小币走后门带入实盘扫描与交易池。
  const alwaysSet = new Set<string>(
    [...heldList, ...pendingList, ...forcedList, ...watchedList, ...CORE_MAJOR_SYMBOLS].filter(
      (sym) => !isDelistingCandidate(sym),
    ),
  );
  const exemptOiSet = new Set<string>([
    ...heldList,
    ...pendingList,
    ...forcedList.filter((sym) => !preNoteTriggeredList.includes(sym)),
    ...CORE_MAJOR_SYMBOLS,
  ]);

  const snapshotBySymbol = new Map<string, MarketSnapshot>(
    input.existingSnapshots.map((s) => [s.symbol, s]),
  );

  // 1) 判断是否走全市场雷达扫描（static 模式尊重显式静态白名单）
  const useUniverseScan =
    input.config.coinSource.sourceType !== 'static' &&
    typeof (input.marketData as { getUniverseOverview?: unknown }).getUniverseOverview === 'function';

  let universeRows: RadarUniverseRow[] = [];
  if (useUniverseScan) {
    universeRows = await input.marketData.getUniverseOverview().catch((err) => {
      log.warn(`AI500 雷达全市场拉取失败，降级使用基础候选快照：${(err as Error).message}`);
      return [];
    });
  }

  // 若全市场视图可用且非空 → 全市场 AI500 扫描；否则无缝降级到已有快照
  const rawInputs = new Map<
    string,
    {
      row: RadarUniverseRow;
      klines15m: Kline[];
      klines4h: Kline[];
      openInterestUsd: number | null;
      oiChange1hPct: number | null;
      oiChange4hPct: number | null;
    }
  >();

  const safeGetKlines = async (sym: string, tf: '4h' | '15m' | '1m', count: number): Promise<Kline[]> => {
    try {
      if (typeof input.marketData.getKlines === 'function') {
        const res = await input.marketData.getKlines(sym, tf, count);
        if (Array.isArray(res) && res.length > 0) return res;
      }
    } catch {
      /* 降级用已有快照 K 线 */
    }
    const snap = snapshotBySymbol.get(sym);
    if (!snap) return [];
    const match = snap.timeframes.find((t) => t.timeframe === tf);
    if (match && match.klines.length > 0) return match.klines;
    if (snap.primary.timeframe === tf) return snap.primary.klines;
    // 测试夹具可能只有 primary 5m K 线，仅在 15m/4h 全缺时作最后兜底
    return tf === '15m' ? snap.primary.klines : [];
  };

  const safeGetOi = async (
    sym: string,
    price: number,
  ): Promise<{ oiUsd: number | null; ch1h: number | null; ch4h: number | null }> => {
    const snap = snapshotBySymbol.get(sym);
    if (snap?.derivatives?.openInterestUsd) {
      return {
        oiUsd: snap.derivatives.openInterestUsd,
        ch1h: snap.derivatives.openInterestChangePercent?.['1h'] ?? null,
        ch4h: snap.derivatives.openInterestChangePercent?.['4h'] ?? null,
      };
    }
    if (
      typeof input.market?.openInterest !== 'function' ||
      typeof input.market?.openInterestHist !== 'function'
    ) {
      return { oiUsd: null, ch1h: null, ch4h: null };
    }
    try {
      const [oi, hist] = await Promise.all([
        input.market.openInterest(sym).catch(() => null),
        input.market.openInterestHist(sym, '1h', 6).catch(() => []),
      ]);
      const oiUsd = oi !== null && price > 0 ? oi * price : null;
      let ch1h: number | null = null;
      let ch4h: number | null = null;
      const vals = hist.map((h) => Number(h.sumOpenInterest)).filter((v) => Number.isFinite(v) && v > 0);
      if (vals.length >= 2) {
        const latest = vals[vals.length - 1]!;
        const prev1 = vals[vals.length - 2]!;
        ch1h = ((latest - prev1) / prev1) * 100;
        if (vals.length >= 5) {
          const prev4 = vals[vals.length - 5]!;
          ch4h = ((latest - prev4) / prev4) * 100;
        }
      }
      return { oiUsd, ch1h, ch4h };
    } catch {
      return { oiUsd: null, ch1h: null, ch4h: null };
    }
  };

  const pulseEligibleSet = new Set<string>();

  if (universeRows.length > 0) {
    // 排除非持仓/非挂单的临近下架永续，防止 7×24 雷达被下架前异动吸引误开新仓
    const tradableUniverseRows = universeRows.filter((r) => !isDelistingCandidate(normalizeSymbol(r.symbol)));
    // 双轨独立门槛：彻底脱离旧 config.coinSource.minQuoteVolume24h（100M）的继承！
    //   · 轨 1（核心主流常驻池）：CORE_MAJOR_SYMBOLS 6 币进初筛打分并凭真实分数竞争（不强塞保底名额）；
    //   · 轨 2（山寨起爆池）：常规扫描 Vol24h ≥ $20M 且 OI ≥ $8M（剔除稳定币与非加密资产），
    //     WS 脉冲 / OI 飙升 / 1h 强平暗马通道放宽至 Vol24h ≥ $10M 且 OI ≥ $3M。
    const excludeStables = input.config.coinSource.excludeStablecoins ?? true;
    const rawRowBySym = new Map(tradableUniverseRows.map((r) => [r.symbol, r]));
    const filterDarkHorseSymbols = (rawList: readonly string[]): string[] => {
      const out: string[] = [];
      for (const rawSym of rawList) {
        const sym = normalizeSymbol(rawSym);
        if (!sym || isDelistingCandidate(sym)) continue;
        const row = rawRowBySym.get(sym);
        if (!row || !Number.isFinite(row.price) || row.price <= 0) continue;
        if (excludeStables && isStableBaseAsset(sym)) continue;
        if (isNonCryptoAsset(sym)) continue;
        if (!Number.isFinite(row.quoteVolume24h) || row.quoteVolume24h < PULSE_MIN_QUOTE_VOLUME_24H) continue;
        if (
          row.openInterestUsd !== undefined &&
          row.openInterestUsd !== null &&
          Number.isFinite(row.openInterestUsd) &&
          row.openInterestUsd < PULSE_MIN_OI_USD
        ) {
          continue;
        }
        pulseEligibleSet.add(sym);
        out.push(sym);
      }
      return out;
    };

    const sharedOiSurge = getSharedOiSurge();
    const pulseSymbols = filterDarkHorseSymbols(
      getSharedMarketPulse().getHotSymbols({
        limit: 8,
        minQuoteVolume24h: PULSE_MIN_QUOTE_VOLUME_24H,
        nowMs,
      }),
    );
    const oiSurgeSymbols = filterDarkHorseSymbols(
      sharedOiSurge.getTopSurgeSymbols({
        limit: 8,
        nowMs,
      }),
    );
    const liqSurgeSymbols = filterDarkHorseSymbols(
      getSharedDerivativesFlow().getTopLiquidationSymbols({
        limit: 8,
        nowMs,
      }),
    );

    // 仅将满足流动性硬底线的活跃笔记标的并入 alwaysSet（防止陈旧薄盘小币如 $7.5M 绕过 $20M/$8M 门槛）
    for (const sym of new Set([...noteWatchedSet, ...preNoteTriggeredList])) {
      if (isDelistingCandidate(sym)) continue;
      if (alwaysSet.has(sym) || pulseEligibleSet.has(sym)) {
        alwaysSet.add(sym);
        continue;
      }
      const row = rawRowBySym.get(sym);
      if (!row || !Number.isFinite(row.price) || row.price <= 0) continue;
      if (excludeStables && isStableBaseAsset(sym)) continue;
      if (isNonCryptoAsset(sym)) continue;
      if (!Number.isFinite(row.quoteVolume24h) || row.quoteVolume24h < ALT_SCAN_MIN_QUOTE_VOLUME_24H) {
        continue;
      }
      if (
        row.openInterestUsd !== undefined &&
        row.openInterestUsd !== null &&
        Number.isFinite(row.openInterestUsd) &&
        row.openInterestUsd < ALT_SCAN_MIN_OI_USD
      ) {
        continue;
      }
      alwaysSet.add(sym);
    }

    const liquid = filterRadarUniverse(tradableUniverseRows, {
      minQuoteVolume24h: ALT_SCAN_MIN_QUOTE_VOLUME_24H,
      minOpenInterestUsd: ALT_SCAN_MIN_OI_USD,
      excludeStablecoins: excludeStables,
      excludeNonCrypto: true,
      alwaysInclude: new Set([...alwaysSet, ...pulseEligibleSet]),
    });
    sharedOiSurge.updateUniverse(liquid);
    const prescreenLimit = Math.min(40, Math.max(AI500_DEFAULTS.prescreenLimit, alwaysSet.size + 12));
    const prescreened = selectPrescreenSymbols(liquid, {
      limit: prescreenLimit,
      alwaysInclude: alwaysSet,
      pulseSymbols,
      oiSurgeSymbols,
      liqSurgeSymbols,
    });
    if (pulseSymbols.length > 0) {
      log.debug(`AI500 WS 脉冲提名 ${pulseSymbols.length} 标的：${pulseSymbols.join(', ')}`);
    }
    if (oiSurgeSymbols.length > 0) {
      log.debug(`AI500 OI 飙升提名 ${oiSurgeSymbols.length} 标的：${oiSurgeSymbols.join(', ')}`);
    }
    if (liqSurgeSymbols.length > 0) {
      log.debug(`AI500 强平异动提名 ${liqSurgeSymbols.length} 标的：${liqSurgeSymbols.join(', ')}`);
    }
    const rowBySym = new Map(liquid.map((r) => [r.symbol, r]));

    await mapConcurrent(prescreened, CONCURRENCY, async (sym) => {
      const row = rowBySym.get(sym);
      if (!row) return;
      const [k15, k4h, oi] = await Promise.all([
        safeGetKlines(sym, '15m', 96),
        safeGetKlines(sym, '4h', 60),
        safeGetOi(sym, row.price),
      ]);
      if (k15.length === 0 && k4h.length === 0) return;
      rawInputs.set(sym, {
        row,
        klines15m: k15,
        klines4h: k4h,
        openInterestUsd: oi.oiUsd,
        oiChange1hPct: oi.ch1h,
        oiChange4hPct: oi.ch4h,
      });
    });
  } else {
    // 静态 / 降级路径：直接复用 existingSnapshots
    for (const snap of input.existingSnapshots) {
      if (isDelistingCandidate(normalizeSymbol(snap.symbol))) continue;
      const [k15, k4h] = await Promise.all([
        safeGetKlines(snap.symbol, '15m', 96),
        safeGetKlines(snap.symbol, '4h', 60),
      ]);
      rawInputs.set(snap.symbol, {
        row: {
          symbol: snap.symbol,
          price: snap.price,
          quoteVolume24h: snap.quoteVolume24h,
          changePercent24h: snap.priceChangePercent24h,
          high24h: snap.high24h,
          low24h: snap.low24h,
          fundingRate: snap.derivatives?.fundingRate ?? null,
          openInterestUsd: snap.derivatives?.openInterestUsd ?? null,
        },
        klines15m: k15.length > 0 ? k15 : snap.primary.klines,
        klines4h: k4h,
        openInterestUsd: snap.derivatives?.openInterestUsd ?? null,
        oiChange1hPct: snap.derivatives?.openInterestChangePercent?.['1h'] ?? null,
        oiChange4hPct: snap.derivatives?.openInterestChangePercent?.['4h'] ?? null,
      });
    }
  }

  // 2) 计算 BTC 市场基准涨跌幅（用于 RS Alpha）
  const btcEntry = rawInputs.get('BTCUSDT');
  const btcReturn1hPct = btcEntry ? computeReturnPct(btcEntry.klines15m, 4) : null;
  const btcReturn4hPct = btcEntry
    ? btcEntry.klines15m.length >= 17
      ? computeReturnPct(btcEntry.klines15m, 16)
      : computeReturnPct(btcEntry.klines4h, 1)
    : null;
  const btcBenchmarkLine = btcEntry
    ? `BTCUSDT ${formatCompactPrice(btcEntry.row.price)} · 1h ${btcReturn1hPct !== null ? `${btcReturn1hPct >= 0 ? '+' : ''}${btcReturn1hPct.toFixed(1)}%` : 'N/A'} · 4h ${btcReturn4hPct !== null ? `${btcReturn4hPct >= 0 ? '+' : ''}${btcReturn4hPct.toFixed(1)}%` : 'N/A'} · 24h ${btcEntry.row.changePercent24h >= 0 ? '+' : ''}${btcEntry.row.changePercent24h.toFixed(1)}%`
    : null;
  const btcMacroRegime =
    btcEntry && btcEntry.klines4h.length > 0
      ? classifyBtcMacroRegime(btcEntry.klines4h, { nowMs })
      : null;
  const macroRegimeSummary = btcMacroRegime?.summary ?? null;

  // 2.5) 常规周期零成本纯内存检测观察笔记价位触达（不豁免 OI 流动性硬门槛，评分后再按 ≥65/非贴墙/非逆宏观/同向过滤）
  const rawNoteTriggeredSet = new Set<string>(preNoteTriggeredList);
  const matchedNoteBiasBySym = new Map<string, ManagedNote['bias']>();
  for (const n of input.activeNotes ?? []) {
    const norm = normalizeSymbol(n.symbol);
    if (norm && !matchedNoteBiasBySym.has(norm)) {
      matchedNoteBiasBySym.set(norm, n.bias);
    }
  }
  if (input.activeNotes && input.activeNotes.length > 0) {
    const priceBySymbol = new Map<string, NoteTriggerPriceSnapshot>();
    for (const [sym, item] of rawInputs) {
      const last15 = item.klines15m[item.klines15m.length - 1];
      const p =
        Number.isFinite(item.row.price) && item.row.price > 0
          ? item.row.price
          : (last15?.close ?? 0);
      if (p > 0) {
        priceBySymbol.set(sym, {
          price: p,
          barHigh: last15?.high,
          barLow: last15?.low,
        });
      }
    }
    const inCycleNoteMatches = evaluateNotePriceTriggers({
      notes: input.activeNotes,
      priceBySymbol,
      heldSymbols: heldSet,
      pendingSymbols: pendingSet,
      cooldownUntilBySymbol: input.reentryCooldownUntilBySymbol ?? new Map(),
      nowMs,
    });
    for (const m of inCycleNoteMatches) {
      const norm = normalizeSymbol(m.note.symbol);
      if (norm) {
        rawNoteTriggeredSet.add(norm);
        matchedNoteBiasBySym.set(norm, m.note.bias);
      }
    }
  }

  // 3) 执行 AI500 v3 六维 + 四原型评分（先算轻量 VolumeProfile 缓存复用 + 顺向墙距两段精算 + BTC Regime + 零延迟强平流）
  const sharedFlow = getSharedDerivativesFlow();
  const volumeProfileBySym = new Map<string, VolumeProfileResult | null>();
  const preFetchedFlowBySym = new Map<string, SymbolDerivativesFlow | null>();
  const scored: Ai500Candidate[] = [];
  const scoreOpts = {
    strongThreshold: input.calibration?.strongThreshold,
    watchThreshold: input.calibration?.watchThreshold,
    weights: input.calibration?.weights,
  };

  for (const [sym, item] of rawInputs) {
    // 双轨 OI 门槛校验：持仓 / 挂单 / 强制展开 / 笔记触发 / 6 核心主流豁免；WS脉冲/OI飙升/强平暗马池要求 OI ≥ $3M；常规山寨池要求 OI ≥ $8M
    if (!exemptOiSet.has(sym) && universeRows.length > 0) {
      if (isNonCryptoAsset(sym)) continue;
      const requiredOi = pulseEligibleSet.has(sym) ? PULSE_MIN_OI_USD : ALT_SCAN_MIN_OI_USD;
      if (item.openInterestUsd !== null && item.openInterestUsd < requiredOi) {
        continue;
      }
    }

    const vpKlines = item.klines15m.length >= 3 ? item.klines15m : item.klines4h;
    const vpPrice =
      Number.isFinite(item.row.price) && item.row.price > 0
        ? item.row.price
        : (item.klines15m[item.klines15m.length - 1]?.close ??
          item.klines4h[item.klines4h.length - 1]?.close ??
          0);
    const volumeProfile = computeVolumeProfile(vpKlines, vpPrice);
    volumeProfileBySym.set(sym, volumeProfile);

    // 零 REST 延迟获取共享内存强平流（绝不额外发 REST 请求拖慢全市场扫描）；测试/自定义注入 provider 时缓存复用
    let scanFlow: SymbolDerivativesFlow | null = null;
    try {
      if (input.derivativesFlow) {
        scanFlow = await input.derivativesFlow.getSymbolFlow(sym, nowMs);
        preFetchedFlowBySym.set(sym, scanFlow);
      } else {
        scanFlow = await sharedFlow.getSymbolFlow(sym, nowMs, { skipRest: true });
      }
    } catch {
      scanFlow = null;
    }

    const rawSpread =
      (item.row as { spreadPct?: number | null }).spreadPct ??
      (snapshotBySymbol.get(sym) as { spreadPct?: number | null } | undefined)?.spreadPct ??
      null;
    const spreadPct =
      typeof rawSpread === 'number' && Number.isFinite(rawSpread) && rawSpread >= 0
        ? rawSpread
        : null;

    scored.push(
      scoreAi500WithVolumeProfile(
        {
          symbol: sym,
          price: item.row.price,
          quoteVolume24h: item.row.quoteVolume24h,
          changePercent24h: item.row.changePercent24h,
          fundingRate: item.row.fundingRate,
          klines15m: item.klines15m,
          klines4h: item.klines4h,
          openInterestUsd: item.openInterestUsd,
          oiChange1hPct: item.oiChange1hPct,
          oiChange4hPct: item.oiChange4hPct,
          btcReturn1hPct,
          btcReturn4hPct,
          btcRegime: btcMacroRegime?.regime ?? null,
          derivativesFlow: toAi500DerivativesFlow(scanFlow),
          spreadPct,
          volumeProfile,
        },
        scoreOpts,
      ),
    );
  }

  const rankResult = rankAi500Candidates(scored, {
    topN: TOP_RADAR_PICKS,
    strongThreshold: input.calibration?.strongThreshold,
    watchThreshold: input.calibration?.watchThreshold,
  });

  // V3 全市场格局识别器 V2（零 I/O、严格零前视：仅使用 closeTime <= nowMs 已收盘 4h 广度与 15m ATR% 中位数）
  let breadth4hUp = 0;
  let breadth4hTotal = 0;
  for (const item of rawInputs.values()) {
    let lastClosed4h: Kline | undefined;
    for (let i = item.klines4h.length - 1; i >= 0; i -= 1) {
      const k = item.klines4h[i];
      if (k && k.closeTime <= nowMs && Number.isFinite(k.open) && Number.isFinite(k.close) && k.open > 0) {
        lastClosed4h = k;
        break;
      }
    }
    if (!lastClosed4h) continue;
    breadth4hTotal += 1;
    if (lastClosed4h.close > lastClosed4h.open) breadth4hUp += 1;
  }
  const atrSamples = scored
    .map((c) => c.metrics.atr15mPct)
    .filter((v): v is number => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const universeMedianAtr15mPct =
    atrSamples.length === 0
      ? null
      : atrSamples.length % 2 === 1
        ? atrSamples[Math.floor(atrSamples.length / 2)]!
        : (atrSamples[atrSamples.length / 2 - 1]! + atrSamples[atrSamples.length / 2]!) / 2;
  const marketRegimeV2 =
    btcEntry && btcEntry.klines4h.length > 0
      ? classifyMarketRegimeV2({
          btcKlines4h: btcEntry.klines4h,
          universeBreadth4hUpRatio: breadth4hTotal >= 4 ? breadth4hUp / breadth4hTotal : null,
          universeMedianAtr15mPct,
          nowMs,
        })
      : null;
  const marketRegimeV2Summary = marketRegimeV2?.summary ?? null;

  // 旁路事件排雷标签（观察模式 · 0ms 读内存缓存，绝不修改 score / tier / qualified / wallBlocked）
  const eventRadar = getSharedEventRadar();
  if (eventRadar) {
    for (const cand of rankResult.ranked) {
      const evTags = eventRadar.getSymbolEventTags(cand.symbol);
      if (evTags.length > 0) {
        for (const tag of evTags) {
          if (!cand.tags.includes(tag)) {
            cand.tags.unshift(tag);
          }
        }
      }
    }
  }

  const scoreBySym = new Map(rankResult.ranked.map((c) => [c.symbol, c]));
  const qualifiedCount = rankResult.ranked.filter((c) => c.qualified === true).length;

  // 仅保留通过与 RiskEngine Switch B 1:1 同口径准入过滤（qualified=true 或 score >= strongThr，且非贴墙/非逆宏观/方向一致）
  // 的笔记触发标的，杜绝低分未达标标的（如 65<76 且 qualified=false）仍贴 ★笔记触发已到位、唤醒 LLM 空转并误导开仓被风控拒单
  const strongThrForNotes = input.calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const noteTriggeredSet = new Set<string>();
  for (const sym of rawNoteTriggeredSet) {
    const cand = scoreBySym.get(sym);
    if (
      cand &&
      isNoteTriggerCandidateEligible(cand, matchedNoteBiasBySym.get(sym), {
        strongThreshold: strongThrForNotes,
        requireTradable: true,
      })
    ) {
      noteTriggeredSet.add(sym);
    }
  }

  // 排除已被 forced / held / pending / noteTriggered 锁定展开的非核心主流标的，避免去重后雷达 Top 6 配额缩水
  const excludePreExpanded = new Set<string>();
  for (const sym of [...heldSet, ...pendingSet, ...forcedSet, ...noteTriggeredSet]) {
    if (!CORE_MAJOR_SYMBOL_SET.has(sym)) {
      excludePreExpanded.add(sym);
    }
  }

  // AI500 v3 多原型选票：聚焦 Top 4 真龙，主流币凭真实分数竞争（无达标山寨时才由主流自然补位）
  const selectedRadarPicks = selectMultiArchetypeCandidates(rankResult.ranked, {
    topN: TOP_RADAR_PICKS,
    coreMajorSet: CORE_MAJOR_SYMBOL_SET,
    guaranteedCoreMajors: GUARANTEED_CORE_MAJOR_PICKS,
    watchThreshold: input.calibration?.watchThreshold,
    excludeSymbols: excludePreExpanded,
  });
  const coreMajorSet = new Set(
    selectedRadarPicks
      .filter((c) => CORE_MAJOR_SYMBOL_SET.has(c.symbol))
      .map((c) => c.symbol),
  );

  // 最终展开集合：全部当前持仓 + 在途限价挂单 + 异动强制展开 + 笔记触发标的 + AI500 v3 多原型 Top 6（去重）
  const expandOrder: string[] = [];
  const seen = new Set<string>();
  for (const sym of heldList) {
    if (scoreBySym.has(sym) && !seen.has(sym)) {
      seen.add(sym);
      expandOrder.push(sym);
    }
  }
  for (const sym of pendingList) {
    if (scoreBySym.has(sym) && !seen.has(sym)) {
      seen.add(sym);
      expandOrder.push(sym);
    }
  }
  for (const sym of forcedList) {
    if (scoreBySym.has(sym) && !seen.has(sym)) {
      seen.add(sym);
      expandOrder.push(sym);
    }
  }
  for (const sym of noteTriggeredSet) {
    if (scoreBySym.has(sym) && !seen.has(sym)) {
      seen.add(sym);
      expandOrder.push(sym);
    }
  }
  for (const c of selectedRadarPicks) {
    if (!seen.has(c.symbol)) {
      seen.add(c.symbol);
      expandOrder.push(c.symbol);
    }
  }
  if (input.expandAllActionableForQuant) {
    const strongFloor = input.calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
    const extraQuantPicks = rankResult.ranked
      .filter(
        (c) =>
          !seen.has(c.symbol) &&
          c.bias !== 'neutral' &&
          c.archetype !== 'compression' &&
          c.wallBlocked !== true &&
          c.counterMacro !== true &&
          (c.qualified === true || c.score >= strongFloor),
      )
      .sort((a, b) => {
        const qa = a.qualified ? 1 : 0;
        const qb = b.qualified ? 1 : 0;
        if (qa !== qb) return qb - qa;
        return b.score - a.score;
      });
    for (const c of extraQuantPicks) {
      seen.add(c.symbol);
      expandOrder.push(c.symbol);
    }
  }

  const derivativesFlowBySymbol = new Map<string, SymbolDerivativesFlow>();
  const skipPublicRest =
    !input.derivativesFlow &&
    (universeRows.length === 0 || process.env.AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH === 'true');

  const safeGetDerivativesFlow = async (sym: string): Promise<SymbolDerivativesFlow | null> => {
    try {
      if (preFetchedFlowBySym.has(sym)) {
        return preFetchedFlowBySym.get(sym) ?? null;
      }
      if (input.derivativesFlow) {
        return await input.derivativesFlow.getSymbolFlow(sym, nowMs);
      }
      return await sharedFlow.getSymbolFlow(sym, nowMs, { skipRest: skipPublicRest });
    } catch {
      return null;
    }
  };

  // 4) 仅对展开标的并发补拉 1m(30) K 线（纯量化跳过）+ 确保对应 MarketSnapshot 就绪 + P2.2 衍生品流（优雅降级）
  const dossiers = await mapConcurrent(expandOrder, CONCURRENCY, async (sym) => {
    const item = rawInputs.get(sym)!;
    const radar = scoreBySym.get(sym)!;
    const [k1m, ensuredSnap, derivFlow] = await Promise.all([
      input.skip1mKlines ? Promise.resolve<Kline[]>([]) : safeGetKlines(sym, '1m', MANAGED_KLINE_BARS),
      snapshotBySymbol.has(sym)
        ? Promise.resolve(snapshotBySymbol.get(sym)!)
        : typeof input.marketData.buildSnapshot === 'function'
          ? input.marketData
              .buildSnapshot(sym, input.config.indicators, ['ai500_radar'])
              .catch(() => null)
          : Promise.resolve(null),
      safeGetDerivativesFlow(sym),
    ]);

    if (ensuredSnap) snapshotBySymbol.set(sym, ensuredSnap);
    if (derivFlow) derivativesFlowBySymbol.set(sym, derivFlow);

    // 直接复用第 3 步已缓存的 VolumeProfile，绝不重复计算
    const volumeProfile = volumeProfileBySym.has(sym)
      ? (volumeProfileBySym.get(sym) ?? null)
      : computeVolumeProfile(
          item.klines15m.length >= 3 ? item.klines15m : item.klines4h,
          radar.metrics.price,
        );
    const delta = input.deltaTracker.observe({
      symbol: sym,
      timestampMs: nowMs,
      score: radar.score,
      bias: radar.bias,
      price: radar.metrics.price,
      openInterestUsd: radar.metrics.openInterestUsd,
      takerBuyRatio1h: radar.metrics.takerBuyRatio1h,
      pocOffsetPct: volumeProfile?.pocOffsetPct ?? null,
    });

    const symInfo = input.registry.get(sym);
    const dossier: ManagedSymbolDossier = {
      symbol: sym,
      isHeld: heldSet.has(sym),
      isPending: pendingSet.has(sym),
      isForced: forcedSet.has(sym),
      isNoteTriggered: noteTriggeredSet.has(sym),
      isCoreMajor: coreMajorSet.has(sym),
      radar,
      volumeProfile,
      delta,
      klines: {
        '4h': item.klines4h.slice(-MANAGED_KLINE_BARS),
        '15m': item.klines15m.slice(-MANAGED_KLINE_BARS),
        '1m': k1m.slice(-MANAGED_KLINE_BARS),
      },
      minNotionalUsd: symInfo?.minNotional,
      stepSize: symInfo?.stepSize,
      minQty: symInfo?.minQty,
      maxLeverage: input.leverageCaps?.get(sym),
    };
    return dossier;
  });

  // 保证返回给 AutoTrader 的 snapshots 包含所有展开标的 + 原有快照（持仓/雷达优先）
  const finalSnapshots: MarketSnapshot[] = [];
  const addedSnap = new Set<string>();
  for (const d of dossiers) {
    const s = snapshotBySymbol.get(d.symbol);
    if (s && !addedSnap.has(s.symbol)) {
      addedSnap.add(s.symbol);
      finalSnapshots.push(s);
    }
  }
  for (const s of input.existingSnapshots) {
    if (!addedSnap.has(s.symbol)) {
      addedSnap.add(s.symbol);
      finalSnapshots.push(s);
    }
  }

  const strongThr = input.calibration?.strongThreshold ?? AI500_DEFAULTS.strongThreshold;
  const watchThr = input.calibration?.watchThreshold ?? AI500_DEFAULTS.watchThreshold;
  const topSummary = selectedRadarPicks
    .map((c) => {
      const dirCn = c.bias === 'long' ? '多' : c.bias === 'short' ? '空' : '中';
      const archShort = c.archetype ? AI500_ARCHETYPE_SHORT_LABELS[c.archetype] : '';
      const wallMark = c.wallBlocked ? '·贴墙' : '';
      return `${c.symbol} ${c.score}分(${dirCn}${archShort ? `·${archShort}` : ''}${wallMark})`;
    })
    .join(' · ');
  const radarSummaryLine =
    `[AI500雷达] 扫描 ${rawInputs.size} 标的 → 强关注(≥${strongThr}) ${rankResult.strongCount} · 原型达标 ${qualifiedCount} · 观察(≥${watchThr}) ${rankResult.watchCount}` +
    (topSummary ? ` · Top: ${topSummary}` : '');

  return {
    dossiers,
    radarLeaderboard: rankResult.ranked.slice(0, 10),
    snapshots: finalSnapshots,
    derivativesFlowBySymbol,
    btcBenchmarkLine,
    btcMacroRegime,
    macroRegimeSummary,
    marketRegimeV2,
    marketRegimeV2Summary,
    qualifiedCount,
    noteTriggeredSymbols: Array.from(noteTriggeredSet),
    radarSummaryLine,
  };
}
