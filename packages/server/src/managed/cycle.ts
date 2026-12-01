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
  computeReturnPct,
  filterRadarUniverse,
  rankAi500Candidates,
  scoreAi500Symbol,
  selectPrescreenSymbols,
  type Ai500Candidate,
  type Ai500Weights,
  type RadarUniverseRow,
} from '../radar/ai500.js';
import type { RadarDeltaTracker } from '../radar/deltaTracker.js';
import {
  getSharedDerivativesFlow,
  type DerivativesFlowProvider,
  type SymbolDerivativesFlow,
} from '../radar/derivativesFlow.js';
import { getSharedMarketPulse } from '../radar/marketPulse.js';
import { computeVolumeProfile, formatCompactPrice } from '../radar/volumeProfile.js';
import {
  classifyBtcMacroRegime,
  type BtcMacroRegimeResult,
} from './eventGate.js';
import { MANAGED_KLINE_BARS, type ManagedSymbolDossier } from './prompt.js';

export {
  classifyBtcMacroRegime,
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
} from './eventGate.js';

const log = createLogger('managed:cycle');

const CONCURRENCY = 6;
/** 展开候选上限：2 核心主流保底 + 4 山寨/综合龙头（仍受 prompt.ts 3 万字逐级压缩保护）。 */
export const TOP_RADAR_PICKS = 6;
/** 轨 1 核心主流常驻池每轮强制展开得分最高的前 2 个主流币。 */
export const GUARANTEED_CORE_MAJOR_PICKS = 2;
/** 轨 2 山寨起爆池独立门槛（彻底脱离旧 config.coinSource.minQuoteVolume24h 100M 继承）。 */
export const ALT_SCAN_MIN_QUOTE_VOLUME_24H = AI500_DEFAULTS.minQuoteVolume24h; // $20M
export const ALT_SCAN_MIN_OI_USD = AI500_DEFAULTS.minOpenInterestUsd; // $8M
export const PULSE_MIN_QUOTE_VOLUME_24H = 15_000_000; // $15M
export const PULSE_MIN_OI_USD = 5_000_000; // $5M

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
  nowMs?: number;
}

export interface ManagedCycleResult {
  /** 已组装好的深度展开标的档案（持仓/挂单/强制展开在前 + 2 主流保底 + 综合 Top 6 雷达高分在后）。 */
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

  const heldSet = new Set(heldList);
  const pendingSet = new Set(pendingList);
  const forcedSet = new Set(forcedList);
  // 轨 1（核心主流常驻池）6 币 + 持仓 + 挂单 + 异动强制展开 + 观察名单 永远无条件进初筛并打分
  const alwaysSet = new Set<string>([
    ...heldList,
    ...pendingList,
    ...forcedList,
    ...watchedList,
    ...CORE_MAJOR_SYMBOLS,
  ]);
  const exemptOiSet = new Set<string>([
    ...heldList,
    ...pendingList,
    ...forcedList,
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
    // 双轨独立门槛：彻底脱离旧 config.coinSource.minQuoteVolume24h（100M）的继承！
    //   · 轨 1（核心主流常驻池）：CORE_MAJOR_SYMBOLS 6 币永远无条件进初筛并打分；
    //   · 轨 2（山寨起爆池）：常规扫描 Vol24h ≥ $20M 且 OI ≥ $8M（剔除稳定币与非加密资产），
    //     WS 脉冲通道 Vol24h ≥ $15M 且 OI ≥ $5M。
    const excludeStables = input.config.coinSource.excludeStablecoins ?? true;
    const rawRowBySym = new Map(universeRows.map((r) => [r.symbol, r]));
    const rawPulseSymbols = getSharedMarketPulse().getHotSymbols({
      limit: 8,
      minQuoteVolume24h: PULSE_MIN_QUOTE_VOLUME_24H,
      nowMs,
    });
    const pulseSymbols: string[] = [];
    for (const sym of rawPulseSymbols) {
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
      pulseSymbols.push(sym);
    }

    const liquid = filterRadarUniverse(universeRows, {
      minQuoteVolume24h: ALT_SCAN_MIN_QUOTE_VOLUME_24H,
      minOpenInterestUsd: ALT_SCAN_MIN_OI_USD,
      excludeStablecoins: excludeStables,
      excludeNonCrypto: true,
      alwaysInclude: new Set([...alwaysSet, ...pulseEligibleSet]),
    });
    const prescreenLimit = Math.min(40, Math.max(AI500_DEFAULTS.prescreenLimit, alwaysSet.size + 12));
    const prescreened = selectPrescreenSymbols(liquid, {
      limit: prescreenLimit,
      alwaysInclude: alwaysSet,
      pulseSymbols,
    });
    if (pulseSymbols.length > 0) {
      log.debug(`AI500 WS 脉冲提名 ${pulseSymbols.length} 标的：${pulseSymbols.join(', ')}`);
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

  // 3) 执行六维 AI500 评分并排序
  const scored: Ai500Candidate[] = [];
  for (const [sym, item] of rawInputs) {
    // 双轨 OI 门槛校验：持仓 / 挂单 / 强制展开 / 6 核心主流豁免；WS 脉冲池要求 OI ≥ $5M；常规山寨池要求 OI ≥ $8M
    if (!exemptOiSet.has(sym) && universeRows.length > 0) {
      if (isNonCryptoAsset(sym)) continue;
      const requiredOi = pulseEligibleSet.has(sym) ? PULSE_MIN_OI_USD : ALT_SCAN_MIN_OI_USD;
      if (item.openInterestUsd !== null && item.openInterestUsd < requiredOi) {
        continue;
      }
    }
    scored.push(
      scoreAi500Symbol(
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
        },
        {
          strongThreshold: input.calibration?.strongThreshold,
          watchThreshold: input.calibration?.watchThreshold,
          weights: input.calibration?.weights,
        },
      ),
    );
  }

  const rankResult = rankAi500Candidates(scored, {
    topN: TOP_RADAR_PICKS,
    strongThreshold: input.calibration?.strongThreshold,
    watchThreshold: input.calibration?.watchThreshold,
  });
  const scoreBySym = new Map(rankResult.ranked.map((c) => [c.symbol, c]));

  // 双轨展开候选集合（最多 TOP_RADAR_PICKS = 6）：
  //   1) 轨 1 强制保底：核心主流常驻池中得分最高的前 2 个主流币必进 dossiers；
  //   2) 其余名额按综合得分从全量榜单顺延补齐至 6 个（常规构成即 2 主流 + 4 山寨龙头）；
  //   3) 排序保护：前 4 位锁定为「Top2 山寨 + Top2 保底主流」按分降序，后 2 位放其余山寨，
  //      确保即使在极端多持仓压缩到 maxNonHeld=4 时，保底主流币也不会被静默截断。
  const topCoreMajors = rankResult.ranked
    .filter((c) => CORE_MAJOR_SYMBOL_SET.has(c.symbol))
    .slice(0, GUARANTEED_CORE_MAJOR_PICKS);
  const coreMajorSet = new Set(topCoreMajors.map((c) => c.symbol));
  const otherPicks: Ai500Candidate[] = [];
  for (const c of rankResult.ranked) {
    if (topCoreMajors.length + otherPicks.length >= TOP_RADAR_PICKS) break;
    if (!coreMajorSet.has(c.symbol)) {
      otherPicks.push(c);
    }
  }
  const byScoreDesc = (a: Ai500Candidate, b: Ai500Candidate): number => {
    if (b.score !== a.score) return b.score - a.score;
    return b.metrics.quoteVolume24h - a.metrics.quoteVolume24h;
  };
  const protectedCoreBlock = [...otherPicks.slice(0, 2), ...topCoreMajors].sort(byScoreDesc);
  const tailOtherBlock = otherPicks.slice(2).sort(byScoreDesc);
  const selectedRadarPicks: Ai500Candidate[] = [...protectedCoreBlock, ...tailOtherBlock];

  // 最终展开集合：全部当前持仓 + 在途限价挂单 + 异动强制展开 + 双轨 Top 6 雷达高分标的（去重）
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
  for (const c of selectedRadarPicks) {
    if (!seen.has(c.symbol)) {
      seen.add(c.symbol);
      expandOrder.push(c.symbol);
    }
  }

  const derivativesFlowBySymbol = new Map<string, SymbolDerivativesFlow>();
  const sharedFlow = getSharedDerivativesFlow();
  const skipPublicRest =
    !input.derivativesFlow &&
    (universeRows.length === 0 || process.env.AQ_DISABLE_PUBLIC_DERIVATIVES_FETCH === 'true');

  const safeGetDerivativesFlow = async (sym: string): Promise<SymbolDerivativesFlow | null> => {
    try {
      if (input.derivativesFlow) {
        return await input.derivativesFlow.getSymbolFlow(sym, nowMs);
      }
      return await sharedFlow.getSymbolFlow(sym, nowMs, { skipRest: skipPublicRest });
    } catch {
      return null;
    }
  };

  // 4) 仅对展开标的并发补拉 1m(30) K 线 + 确保对应 MarketSnapshot 就绪 + P2.2 衍生品流（优雅降级）
  const dossiers = await mapConcurrent(expandOrder, CONCURRENCY, async (sym) => {
    const item = rawInputs.get(sym)!;
    const radar = scoreBySym.get(sym)!;
    const [k1m, ensuredSnap, derivFlow] = await Promise.all([
      safeGetKlines(sym, '1m', MANAGED_KLINE_BARS),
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

    const vpKlines = item.klines15m.length >= 3 ? item.klines15m : item.klines4h;
    const volumeProfile = computeVolumeProfile(vpKlines, radar.metrics.price);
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
    .map((c) => `${c.symbol} ${c.score}分(${c.bias === 'long' ? '多' : c.bias === 'short' ? '空' : '中'})`)
    .join(' · ');
  const radarSummaryLine =
    `[AI500雷达] 扫描 ${rawInputs.size} 标的 → 强关注(≥${strongThr}) ${rankResult.strongCount} · 观察(≥${watchThr}) ${rankResult.watchCount}` +
    (topSummary ? ` · Top: ${topSummary}` : '');

  return {
    dossiers,
    radarLeaderboard: rankResult.ranked.slice(0, 10),
    snapshots: finalSnapshots,
    derivativesFlowBySymbol,
    btcBenchmarkLine,
    btcMacroRegime,
    macroRegimeSummary,
    radarSummaryLine,
  };
}
