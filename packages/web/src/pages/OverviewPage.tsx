/**
 * 系统总览 —— 满屏 16:9 量化全景观测台（全中文界面 + 沉浸式深空网格背景 + 60fps 实时动态引擎）。
 *
 * 2026-11-26 精修：
 * 1. 使用 `.page-fill` 全屏撑满高度（自适应 1600×900 / 1920×1080 / 2K 宽屏，零底部空白）；
 * 2. 全面中文化（指挥顶栏、表盘、终端流、雷达象限、引擎子系统、热力矩阵无残余英文术语）；
 * 3. 加入深空星云 + 双层精密网格沉浸式背景（`.aq-observatory-bg`）与毛玻璃透光模块（`.aq-obs-card`）；
 * 4. 中央主舞台升级为清晰直观的「全市场 522 永续 360° 极坐标态势雷达」（4 象限语义明确 + 余辉扫描束 +
 *    左右外围锚位标牌零重叠），支持一键切换「实时信号神经流」；
 * 5. 100% 真实数据驱动，严守 `lib/fleetTotals.ts` 口径，零虚构数据，切后台自动停帧零性能负担。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Cpu,
  Flame,
  GitBranch,
  Maximize2,
  Minimize2,
  Plus,
  Radar,
  Radio,
  ShieldAlert,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import { fmtBeijingTime, usesManagedRadar, type DecisionRecord, type EquitySnapshot } from '@aq/shared';
import {
  api,
  type ManagedIntelView,
  type MarketSymbol,
  type TraderRow,
} from '../lib/api';
import { PAGE_LABEL, isPaperView } from '../lib/glossary';
import { useApp, useEvents } from '../lib/store';
import { useSummaries } from '../lib/summaries';
import {
  accountEquityContributor,
  attributedEquityOf,
  fleetTotals,
  paperEquityContributor,
} from '../lib/fleetTotals';
import { pairEquityByTrader } from '../lib/equityPairing';
import { useDocumentTitle, usePolled } from '../lib/hooks';
import { Button, ErrorNote, SegmentedControl, cn } from '../components/ui';
import { CoinIcon } from '../components/CoinIcon';
import { NewTraderModal } from '../components/TraderModals';
import { mergeEquityCurves } from '../components/equityCurve';
import { actionLabel, isPendingOrderWaitDecision } from '../components/DecisionAudit';
import { isPendingDecisionRecord } from '../lib/decisionPending';
import {
  HeatclockCanvas,
  NeuralPipelineCanvas,
  PolarAlphaRadarCanvas,
  QuantumRidgeCanvas,
  useIsLightSkin,
} from '../components/overview/ObservatoryCanvases';
import {
  fmtClockOffset,
  fmtCompactAmount,
  fmtInt,
  fmtPercent,
  fmtPriceUsd,
  fmtUsd,
  fmtUsdSigned,
  pnlColor,
  timeAgo,
} from '../lib/format';

const CLOCK_WARN_MS = 2000;
const WEIGHT_WARN_PERCENT = 70;
const NO_SYMBOLS: MarketSymbol[] = [];
const NO_DECISIONS: DecisionRecord[] = [];
const NO_TRADERS: TraderRow[] = [];

const ACTION_TAG: Record<string, { label: string; color: string }> = {
  open_long: { label: '开多', color: 'text-up' },
  open_short: { label: '开空', color: 'text-down' },
  add_long: { label: '加多', color: 'text-up' },
  add_short: { label: '加空', color: 'text-down' },
  add_to_position: { label: '加仓', color: 'text-up' },
  close_long: { label: '平多', color: 'text-warn' },
  close_short: { label: '平空', color: 'text-warn' },
  reduce_long: { label: '减多', color: 'text-warn' },
  reduce_short: { label: '减空', color: 'text-warn' },
  reduce_position: { label: '减仓', color: 'text-warn' },
  adjust_protection: { label: '调保护', color: 'text-accent-hi' },
  update_sl_tp: { label: '调保护', color: 'text-accent-hi' },
  cancel_pending: { label: '撤挂单', color: 'text-warn' },
  hold: { label: '持仓', color: 'text-accent-hi' },
  wait: { label: '观望', color: 'text-ink-lo' },
  skip: { label: '跳过', color: 'text-ink-faint' },
  skip_cycle: { label: '跳过本轮', color: 'text-ink-faint' },
};

function formatHighFreqClock(d: Date): string {
  return `${fmtBeijingTime(d, 'hms')}.${String(Math.floor(d.getMilliseconds() / 10)).padStart(2, '0')}`;
}

/** 独立叶子高频走时组件：直接更新文本节点，彻底消除 10Hz 全页 React 重渲染。 */
const HighFreqClock = memo(function HighFreqClock() {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const tick = () => {
      if (document.hidden || !ref.current) return;
      ref.current.textContent = formatHighFreqClock(new Date());
    };
    const id = window.setInterval(tick, 100);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span ref={ref} className="num font-bold tracking-wider text-ink-strong">
      {formatHighFreqClock(new Date())}
    </span>
  );
});

interface WireEntry {
  key: string;
  time: string;
  tag: '雷达' | '决策' | '异动';
  tagCls: string;
  body: string;
  metric: string;
  metricCls: string;
  to?: string;
}

export function OverviewPage() {
  useDocumentTitle(PAGE_LABEL.overview);
  const system = useApp((s) => s.system);
  const storeTraders = useApp((s) => s.traders);
  const refreshSystem = useApp((s) => s.refreshSystem);
  const setTraders = useApp((s) => s.setTraders);
  const socketOpen = useEvents((s) => s.status) === 'open';
  const liveByTrader = useEvents((s) => s.byTrader);
  const isLightSkin = useIsLightSkin();

  const [newOpen, setNewOpen] = useState(false);
  const [stageMode, setStageMode] = useState<'radar' | 'pipeline'>('radar');
  const [wireOffset, setWireOffset] = useState(0);
  const [wireExpanded, setWireExpanded] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const nativeFsRef = useRef(false);

  useEffect(() => {
    const onFsChange = () => {
      const inNativeFs = Boolean(document.fullscreenElement);
      if (inNativeFs) {
        nativeFsRef.current = true;
        setIsFullscreen(true);
      } else if (nativeFsRef.current) {
        // 用户通过 Esc 或系统手势退出了浏览器原生全屏 → 同步退出大屏沉浸态
        nativeFsRef.current = false;
        setIsFullscreen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false);
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isFullscreen]);

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      nativeFsRef.current = false;
      setIsFullscreen(false);
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
      return;
    }
    // 1) 立刻切入 fixed inset-0 z-[9999] 纯净大屏态（隐藏侧边栏、应用顶栏与非大屏操作按钮）
    setIsFullscreen(true);
    // 2) 同步请求浏览器原生全屏（隐藏地址栏、标签页与系统任务栏）；即使被 Webview 拦截也保持纯净大屏态
    const rootEl = document.documentElement;
    if (typeof rootEl.requestFullscreen === 'function') {
      void rootEl.requestFullscreen().catch(() => {});
    }
  }, [isFullscreen]);

  const tradersQuery = usePolled((signal) => api.traders(signal), {
    intervalMs: socketOpen ? 10_000 : 5_000,
  });
  const traders = tradersQuery.data ?? (storeTraders.length > 0 ? storeTraders : NO_TRADERS);

  const statsMap = useSummaries((s) => s.stats);
  const cachedEquityByTrader = useSummaries((s) => s.equityByTrader);
  const putEquityBatch = useSummaries((s) => s.putEquityBatch);
  const refreshMany = useSummaries((s) => s.refreshMany);

  useEffect(() => {
    if (tradersQuery.data) setTraders(tradersQuery.data);
  }, [tradersQuery.data, setTraders]);

  const traderIds = traders.map((t) => t.id).join(',');

  useEffect(() => {
    const ids = traderIds ? traderIds.split(',').map(Number) : [];
    if (ids.length === 0) return;
    void refreshMany(ids);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refreshMany(ids);
    }, socketOpen ? 12_000 : 6_000);
    return () => window.clearInterval(timer);
  }, [traderIds, refreshMany, socketOpen]);

  const equityQuery = usePolled<Record<number, EquitySnapshot[]>>(
    async (signal) => {
      const ids = traderIds ? traderIds.split(',').map(Number) : [];
      const settled = await Promise.allSettled(
        ids.map(async (id) => ({ id, rows: await api.traderEquity(id, 360, signal) })),
      );
      const pairs: Array<{ id: number; rows: EquitySnapshot[] }> = [];
      for (const item of settled) {
        if (item.status === 'fulfilled') pairs.push(item.value);
      }
      const paired = pairEquityByTrader(pairs);
      putEquityBatch(paired);
      return paired;
    },
    { intervalMs: 60_000, enabled: traders.length > 0, deps: [traderIds] },
  );

  const marketQuery = usePolled((signal) => api.marketSymbols(signal, 'binance'), {
    intervalMs: 12_000,
  });
  const marketSymbols = marketQuery.data ?? NO_SYMBOLS;

  const primaryManagedTrader = useMemo(() => {
    return (
      traders.find((t) => t.isRunning && usesManagedRadar(t.mode)) ??
      traders.find((t) => usesManagedRadar(t.mode)) ??
      null
    );
  }, [traders]);

  const primaryActiveTrader = useMemo(() => {
    return traders.find((t) => t.isRunning) ?? traders[0] ?? null;
  }, [traders]);

  const intelQuery = usePolled<ManagedIntelView>(
    (signal) => api.traderManagedIntel(primaryManagedTrader!.id, signal),
    {
      intervalMs: 25_000,
      enabled: primaryManagedTrader !== null,
      deps: [primaryManagedTrader?.id ?? 0],
    },
  );

  const recentDecisionsQuery = usePolled<DecisionRecord[]>(
    (signal) => api.traderDecisions(primaryActiveTrader!.id, { limit: 12, signal }),
    {
      intervalMs: socketOpen ? 30_000 : 15_000,
      enabled: primaryActiveTrader !== null,
      deps: [primaryActiveTrader?.id ?? 0],
    },
  );

  /* --- 严守 fleetTotals 单一账户口径 ---------------------------------------- */
  const equitySnapshots = useMemo(() => {
    const out: Record<number, EquitySnapshot[]> = {};
    for (const trader of traders) {
      const merged = new Map<string, EquitySnapshot>();
      for (const row of cachedEquityByTrader[trader.id] ?? []) merged.set(row.timestamp, row);
      for (const row of equityQuery.data?.[trader.id] ?? []) merged.set(row.timestamp, row);
      for (const row of liveByTrader[trader.id]?.equity ?? []) merged.set(row.timestamp, row);
      out[trader.id] = [...merged.values()].sort((a, b) => {
        const ta = Date.parse(a.timestamp);
        const tb = Date.parse(b.timestamp);
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return a.timestamp.localeCompare(b.timestamp);
      });
    }
    return out;
  }, [traders, cachedEquityByTrader, equityQuery.data, liveByTrader]);

  const dryRunById = useMemo<Record<number, boolean>>(
    () =>
      Object.fromEntries(
        traders.map((t) => [
          t.id,
          isPaperView({
            runtimeDryRun: statsMap[t.id]?.dryRun,
            persistedDryRun: t.dryRun,
            processDryRun: system?.dryRun,
          }),
        ]),
      ),
    [traders, statsMap, system?.dryRun],
  );
  const dryRunOf = (id: number): boolean | null | undefined => dryRunById[id];

  const equityOf = (trader: TraderRow): number =>
    attributedEquityOf(trader, statsMap[trader.id], dryRunOf(trader.id));

  const runningCount = useMemo(
    () =>
      traders.filter((t) => {
        const liveStatusNow = liveByTrader[t.id]?.status;
        return liveStatusNow ? liveStatusNow === 'running' || liveStatusNow === 'safe_mode' : t.isRunning;
      }).length,
    [traders, liveByTrader],
  );

  const liveRunningCount = useMemo(
    () =>
      traders.filter((t) => {
        if (dryRunById[t.id]) return false;
        const liveStatusNow = liveByTrader[t.id]?.status;
        return liveStatusNow ? liveStatusNow === 'running' || liveStatusNow === 'safe_mode' : t.isRunning;
      }).length,
    [traders, liveByTrader, dryRunById],
  );

  const fleet = useMemo(
    () =>
      fleetTotals({
        traders,
        stats: statsMap,
        snapshots: equitySnapshots,
        dryRun: dryRunById,
      }),
    [traders, statsMap, equitySnapshots, dryRunById],
  );

  const paperOnlyFleet = fleet.accounts.length === 0 && fleet.paper.traderCount > 0;
  const curve = useMemo(() => {
    const merged = mergeEquityCurves([
      paperOnlyFleet
        ? paperEquityContributor(traders, equitySnapshots, dryRunById)
        : accountEquityContributor(traders, equitySnapshots, dryRunById),
    ]);
    const firstReading = merged.findIndex((point) => point.equity > 0);
    return firstReading === -1 ? [] : merged.slice(firstReading);
  }, [paperOnlyFleet, traders, equitySnapshots, dryRunById]);

  const accountEquity = paperOnlyFleet ? fleet.paper.equity : fleet.accountEquityFleet;
  const committedCapital = paperOnlyFleet ? fleet.paper.capital : fleet.committedCapitalFleet;
  const totalReturnPercent = paperOnlyFleet ? fleet.paper.returnPercent : fleet.accountReturnPercent;
  const totalOpen = paperOnlyFleet ? fleet.paper.openPositions : fleet.openPositionsFleet;
  const unrealized = paperOnlyFleet ? fleet.paper.unrealizedPnl : fleet.unrealizedPnlFleet;
  const realizedPnl = paperOnlyFleet ? fleet.paper.realizedPnl : fleet.realizedPnlFleet;
  const totalPnl = committedCapital > 0 ? accountEquity - committedCapital : realizedPnl + unrealized;
  const totalWins = paperOnlyFleet ? fleet.paper.wins : fleet.winsFleet;
  const totalLosses = paperOnlyFleet ? fleet.paper.losses : fleet.lossesFleet;
  const totalClosed = totalWins + totalLosses;
  const fleetWinRate = totalClosed > 0 ? (totalWins / totalClosed) * 100 : null;

  const allDecisions = useMemo(() => {
    const rest = recentDecisionsQuery.data ?? NO_DECISIONS;
    const live = primaryActiveTrader ? (liveByTrader[primaryActiveTrader.id]?.decisions ?? []) : [];
    const seen = new Set<number>();
    const out: DecisionRecord[] = [];
    for (const item of [...live, ...rest]) {
      if (isPendingDecisionRecord(item)) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
      if (out.length >= 16) break;
    }
    return out;
  }, [recentDecisionsQuery.data, primaryActiveTrader, liveByTrader]);

  const marketStats = useMemo(() => {
    if (marketSymbols.length === 0) {
      return {
        upCount: 0,
        downCount: 0,
        bullPct: 50,
        surgeCount: 0,
        crashCount: 0,
        medianPct: 0,
        totalVol: 0,
        btc: null as MarketSymbol | null,
        eth: null as MarketSymbol | null,
        sol: null as MarketSymbol | null,
        tickerItems: [] as MarketSymbol[],
        heatTiles: [] as MarketSymbol[],
      };
    }
    let upCount = 0;
    let downCount = 0;
    let surgeCount = 0;
    let crashCount = 0;
    let totalVol = 0;
    let btc: MarketSymbol | null = null;
    let eth: MarketSymbol | null = null;
    let sol: MarketSymbol | null = null;
    const pcts: number[] = [];

    for (const s of marketSymbols) {
      if (s.changePercent24h >= 0) upCount += 1;
      else downCount += 1;
      if (s.changePercent24h >= 10) surgeCount += 1;
      if (s.changePercent24h <= -10) crashCount += 1;
      totalVol += s.quoteVolume24h;
      pcts.push(s.changePercent24h);
      if (s.symbol === 'BTCUSDT') btc = s;
      else if (s.symbol === 'ETHUSDT') eth = s;
      else if (s.symbol === 'SOLUSDT') sol = s;
    }
    pcts.sort((a, b) => a - b);
    const medianPct = pcts[Math.floor(pcts.length / 2)] ?? 0;
    const bullPct = Math.round((upCount / marketSymbols.length) * 100);

    const byVol = [...marketSymbols].sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
    const liquid = marketSymbols.filter((s) => s.quoteVolume24h >= 15_000_000);
    const byAbs = [...(liquid.length >= 16 ? liquid : marketSymbols)].sort(
      (a, b) => Math.abs(b.changePercent24h) - Math.abs(a.changePercent24h),
    );
    const tileSeen = new Set<string>();
    const heatTiles: MarketSymbol[] = [];
    for (const s of [...byAbs.slice(0, 9), ...byVol.slice(0, 12)]) {
      if (tileSeen.has(s.symbol)) continue;
      tileSeen.add(s.symbol);
      heatTiles.push(s);
      if (heatTiles.length >= 16) break;
    }

    return {
      upCount,
      downCount,
      bullPct,
      surgeCount,
      crashCount,
      medianPct,
      totalVol,
      btc,
      eth,
      sol,
      tickerItems: byVol.slice(0, 20),
      heatTiles,
    };
  }, [marketSymbols]);

  const radarItems = useMemo(() => intelQuery.data?.radar?.items ?? [], [intelQuery.data]);
  const latestDecision = allDecisions[0] ?? null;

  const wirePool = useMemo<WireEntry[]>(() => {
    const entries: WireEntry[] = [];
    const nowTime = fmtBeijingTime(Date.now(), 'hms');

    for (const r of radarItems.slice(0, 10)) {
      entries.push({
        key: `radar-${r.symbol}`,
        time: intelQuery.data?.radar?.updatedAt
          ? fmtBeijingTime(intelQuery.data.radar.updatedAt, 'hms')
          : nowTime,
        tag: '雷达',
        tagCls: 'border-warn/40 bg-warn/15 text-warn',
        body: `${r.symbol.replace(/USDT$/, '')} · ${r.bias === 'long' ? '偏多' : r.bias === 'short' ? '偏空' : '中性'} · ${fmtPriceUsd(r.price)}`,
        metric: `${Math.round(r.score)}分`,
        metricCls: r.score >= 75 ? 'text-up' : r.score >= 65 ? 'text-warn' : 'text-ink-mid',
        to: primaryManagedTrader ? `/traders/${primaryManagedTrader.id}` : '/market',
      });
    }

    for (const rec of allDecisions.slice(0, 12)) {
      const top = rec.decisions.find((d) => d.action !== 'wait' && d.action !== 'skip') ?? rec.decisions[0];
      const act = top
        ? isPendingOrderWaitDecision(top.action, top.reasoning)
          ? { label: '待成交', color: 'text-warn' }
          : (ACTION_TAG[top.action] ?? { label: actionLabel(top.action), color: 'text-ink-mid' })
        : { label: '观望', color: 'text-ink-lo' };
      entries.push({
        key: `cycle-${rec.id}`,
        time: fmtBeijingTime(rec.timestamp, 'hms'),
        tag: '决策',
        tagCls: 'border-accent/40 bg-accent/15 text-accent',
        body: `#${rec.cycleNumber} ${top?.symbol ? top.symbol.replace(/USDT$/, '') : '全市场'} · ${act.label}`,
        metric:
          typeof top?.confidence === 'number' && top.confidence > 0
            ? `${Math.round(top.confidence)}%`
            : timeAgo(rec.timestamp),
        metricCls: act.color,
        to: `/traders/${rec.traderId}/decisions/${rec.id}`,
      });
    }

    for (const s of marketStats.tickerItems.slice(0, 20)) {
      const up = s.changePercent24h >= 0;
      entries.push({
        key: `move-${s.symbol}`,
        time: nowTime,
        tag: '异动',
        tagCls: up
          ? 'border-up/40 bg-up/15 text-up'
          : 'border-down/40 bg-down/15 text-down',
        body: `${s.baseAsset} ${fmtPriceUsd(s.price)}`,
        metric: fmtPercent(s.changePercent24h),
        metricCls: up ? 'text-up' : 'text-down',
        to: `/market?symbol=${encodeURIComponent(s.symbol)}`,
      });
    }

    return entries;
  }, [radarItems, intelQuery.data, primaryManagedTrader, allDecisions, marketStats.tickerItems]);

  useEffect(() => {
    if (wirePool.length <= 7) return;
    const id = window.setInterval(() => {
      if (!document.hidden) setWireOffset((n) => (n + 1) % wirePool.length);
    }, 2200);
    return () => window.clearInterval(id);
  }, [wirePool.length]);

  const visibleWire = useMemo(() => {
    if (wirePool.length === 0) return [];
    // 渲染足量条目确保在 1080p / 2K / 全屏大屏下完全铺满容器，底部零空白
    const count = Math.min(26, wirePool.length);
    const out: WireEntry[] = [];
    for (let i = 0; i < count; i++) {
      out.push(wirePool[(wireOffset + i) % wirePool.length]!);
    }
    return out;
  }, [wirePool, wireOffset]);

  const clockWarn = Math.abs(system?.clockOffsetMs ?? 0) > CLOCK_WARN_MS;
  const weightPercent =
    system?.weightLimit && system.weightLimit > 0
      ? Math.round(((system.weightUsed ?? 0) / system.weightLimit) * 100)
      : 0;
  const weightWarn = weightPercent >= WEIGHT_WARN_PERCENT;

  const latestCachePct =
    latestDecision?.promptTokens && latestDecision.promptTokens > 0 && latestDecision.cachedTokens != null
      ? Math.round((latestDecision.cachedTokens / latestDecision.promptTokens) * 100)
      : null;

  return (
    <div
      className={cn(
        'aq-observatory-bg flex flex-col gap-2.5 overflow-x-hidden text-ink-hi',
        isFullscreen
          ? 'fixed inset-0 z-[9999] h-dvh w-screen overflow-y-auto xl:overflow-hidden rounded-none p-2.5 sm:p-3.5'
          : 'page-fill w-full xl:overflow-hidden p-2.5 sm:p-3',
      )}
    >
      <h1 className="sr-only">量化全景观测台总览</h1>
      <h2 className="sr-only">全市场实时监控与 AI500 神经信号观测总览</h2>

      {tradersQuery.error && tradersQuery.data === null && <ErrorNote>{tradersQuery.error}</ErrorNote>}

      {/* ================================================================== */}
      {/*  1. 顶栏全中文指挥带（不重复 AppShell 全局状态/导航）                  */}
      {/* ================================================================== */}
      <header className="aq-war-hero aq-obs-card shrink-0 rounded-xl border border-base-700 px-3.5 py-2">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-[1.5px] overflow-hidden bg-gradient-to-r from-transparent via-accent/50 to-transparent"
        >
          <div className="aq-shimmer-line h-full w-1/3 bg-gradient-to-r from-transparent via-up to-transparent" />
        </div>

        <div className="relative flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-2">
              <span className="relative flex h-7 w-7 items-center justify-center rounded-lg border border-accent/40 bg-accent/15 text-accent">
                <Cpu className="h-4 w-4" aria-hidden />
                {runningCount > 0 && (
                  <span className="absolute -right-0.5 -top-0.5 flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-80" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-up" />
                  </span>
                )}
              </span>
              <span className="text-sm font-bold tracking-wide text-ink-strong">
                量化全景观测台
              </span>
            </div>

            {isFullscreen && (
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                  system?.dryRun
                    ? 'border-accent/40 bg-accent/15 text-accent'
                    : 'border-warn/45 bg-warn/15 text-warn',
                )}
              >
                <Zap className="h-3 w-3" aria-hidden />
                {system ? (system.dryRun ? '模拟沙盘' : '实盘主网') : '同步中'}
              </span>
            )}

            {traders.slice(0, 2).map((trader) => {
              const eq = equityOf(trader);
              const isRun = liveByTrader[trader.id]?.status
                ? liveByTrader[trader.id]?.status === 'running' || liveByTrader[trader.id]?.status === 'safe_mode'
                : trader.isRunning;
              return (
                <Link
                  key={trader.id}
                  to={`/traders/${trader.id}`}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-base-700 bg-base-850/70 px-2 py-1 text-xs transition hover:border-up/50 hover:bg-base-800"
                >
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      isRun ? 'bg-up animate-pulse' : 'bg-ink-faint',
                    )}
                  />
                  <span className="font-semibold text-ink-strong">{trader.name}</span>
                  <span
                    className={cn(
                      'num font-mono text-[11px]',
                      trader.initialEquity > 0 ? pnlColor(eq - trader.initialEquity) : 'text-ink-hi',
                    )}
                  >
                    {fmtUsd(eq, 2)}
                  </span>
                  <ArrowUpRight className="h-3 w-3 text-ink-lo" aria-hidden />
                </Link>
              );
            })}
          </div>

          <div className="hidden items-center gap-3 font-mono text-[11px] 2xl:flex">
            {[marketStats.btc, marketStats.eth, marketStats.sol].filter(Boolean).map((m) => (
              <Link
                key={m!.symbol}
                to={`/market?symbol=${encodeURIComponent(m!.symbol)}`}
                className="inline-flex items-center gap-1.5 text-ink-mid transition hover:text-ink-strong"
              >
                <CoinIcon symbol={m!.symbol} className="h-3.5 w-3.5" />
                <span className="font-semibold text-ink-strong">{m!.baseAsset}</span>
                <span className="num">{fmtPriceUsd(m!.price)}</span>
                <span className={cn('num font-semibold', pnlColor(m!.changePercent24h))}>
                  {fmtPercent(m!.changePercent24h)}
                </span>
              </Link>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <div className="hidden items-center gap-1.5 rounded-md border border-base-700 bg-base-850/80 px-2.5 py-1 font-mono text-[11px] sm:flex">
              {isFullscreen && (
                <>
                  <Radio
                    className={cn(
                      'h-3 w-3',
                      socketOpen ? 'text-up animate-pulse' : 'text-warn',
                    )}
                    aria-hidden
                  />
                  <span className={cn('font-sans text-[11px]', socketOpen ? 'text-up' : 'text-warn')}>
                    {socketOpen ? '实时推送' : '轮询同步'}
                  </span>
                  <span className="text-base-600">|</span>
                </>
              )}
              <HighFreqClock />
            </div>

            {!isFullscreen && (
              <Button variant="primary" size="sm" onClick={() => setNewOpen(true)}>
                <Plus className="h-3.5 w-3.5" aria-hidden />
                新建机器人
              </Button>
            )}

            <Button
              variant={isFullscreen ? 'success' : 'ghost'}
              size="sm"
              className="hidden sm:inline-flex"
              onClick={toggleFullscreen}
              title={isFullscreen ? '退出全屏大屏模式（Esc）' : '进入纯净全屏大屏模式（隐藏系统边栏与浏览器界面）'}
              aria-label={isFullscreen ? '退出全屏' : '全屏显示大屏'}
            >
              {isFullscreen ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" aria-hidden />
                  退出全屏
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" aria-hidden />
                  全屏
                </>
              )}
            </Button>
          </div>
        </div>

        {(clockWarn || weightWarn || system?.tradingDisabled) && (
          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-base-750 pt-1.5 text-[11px]">
            {clockWarn && (
              <span className="inline-flex items-center gap-1 text-warn">
                <ShieldAlert className="h-3 w-3" /> 时钟偏差 {fmtClockOffset(system?.clockOffsetMs)}
              </span>
            )}
            {weightWarn && (
              <span className="inline-flex items-center gap-1 text-warn">
                <ShieldAlert className="h-3 w-3" /> API 权重 {weightPercent}%
              </span>
            )}
            {system?.tradingDisabled && (
              <span className="inline-flex items-center gap-1 text-down">
                <ShieldAlert className="h-3 w-3" /> 全局交易已禁用
              </span>
            )}
          </div>
        )}
      </header>

      {/* ================================================================== */}
      {/*  2. 实时永续合约跑马灯                                               */}
      {/* ================================================================== */}
      {marketStats.tickerItems.length > 0 && (
        <div
          className="aq-marquee-wrap aq-obs-card relative flex h-8 shrink-0 items-center overflow-hidden rounded-lg border border-base-700"
          aria-label="实时永续合约行情条"
        >
          <div className="z-10 flex h-full shrink-0 items-center gap-1.5 border-r border-base-700 bg-base-900 px-2.5 text-[11px] font-semibold text-up">
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-75" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-up" />
            </span>
            实时行情
          </div>
          <div className="relative flex-1 overflow-hidden">
            <div className="aq-marquee-track items-center gap-2 px-2">
              {[...marketStats.tickerItems, ...marketStats.tickerItems].map((sym, idx) => {
                const up = sym.changePercent24h >= 0;
                return (
                  <Link
                    key={`${sym.symbol}-${idx}`}
                    to={`/market?symbol=${encodeURIComponent(sym.symbol)}`}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded border border-base-750 bg-base-850/70 px-2 py-0.5 font-mono text-[11px] transition hover:border-accent/50 hover:bg-base-800"
                  >
                    <CoinIcon symbol={sym.symbol} className="h-3.5 w-3.5" />
                    <span className="font-bold text-ink-strong">{sym.baseAsset}</span>
                    <span className="num text-ink-mid">{fmtPriceUsd(sym.price)}</span>
                    <span className={cn('num font-bold', up ? 'text-up' : 'text-down')}>
                      {fmtPercent(sym.changePercent24h)}
                    </span>
                  </Link>
                );
              })}
            </div>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-base-900 to-transparent"
            />
            <div
              aria-hidden
              className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-base-900 to-transparent"
            />
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/*  3. 满屏自适应 16:9 三栏主观测舱（flex-1 min-h-0 自动铺满剩余视口高） */}
      {/* ================================================================== */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 xl:grid-cols-12">
        {/* ======================== 左 3 栏：24H 表盘 + 实时终端 ======================== */}
        <div className="flex min-h-0 min-w-0 flex-col gap-2.5 xl:col-span-3">
          {/* L1: 24小时量子表盘 */}
          <section className="aq-obs-card flex min-h-0 flex-col overflow-hidden rounded-xl border border-base-700 xl:min-h-[300px] xl:flex-[1.15]">
            <div className="flex shrink-0 items-center justify-between border-b border-base-750 px-3 py-1.5 xl:py-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink-hi">
                <Sparkles className="h-3.5 w-3.5 text-up" aria-hidden />
                24小时量子表盘
              </div>
              <span className="font-mono text-[10px] text-ink-lo">96 档时段</span>
            </div>

            <div className="relative h-[205px] p-1 sm:h-[225px] xl:h-auto xl:min-h-[210px] xl:flex-1">
              <HeatclockCanvas
                accountEquity={accountEquity}
                totalPnl={totalPnl}
                returnPct={totalReturnPercent}
                winRatePct={fleetWinRate}
                wins={totalWins}
                losses={totalLosses}
                curve={curve}
                decisions={allDecisions}
                symbols={marketSymbols}
                paperOnly={paperOnlyFleet}
              />
            </div>

            <div className="grid shrink-0 grid-cols-3 divide-x divide-base-750 border-t border-base-750 bg-base-850/40 text-center font-mono">
              <div className="px-1.5 py-1.5 xl:py-2">
                <div className="font-sans text-[10px] text-ink-lo">初始投入</div>
                <div className="num mt-0.5 text-xs font-bold text-ink-hi">
                  {fmtUsd(committedCapital, 2)}
                </div>
              </div>
              <div className="px-1.5 py-1.5 xl:py-2">
                <div className="font-sans text-[10px] text-ink-lo">持仓浮盈</div>
                <div className={cn('num mt-0.5 text-xs font-bold', pnlColor(unrealized))}>
                  {fmtUsdSigned(unrealized, 2)}
                </div>
              </div>
              <div className="px-1.5 py-1.5 xl:py-2">
                <div className="font-sans text-[10px] text-ink-lo">运行中</div>
                <div className="num mt-0.5 text-xs font-bold text-up">
                  {runningCount}/{traders.length} · 仓{totalOpen}
                </div>
              </div>
            </div>
          </section>

          {/* L2: 实时战况终端流 */}
          <section className="aq-obs-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-base-700 xl:min-h-[220px]">
            <div className="flex shrink-0 items-center justify-between border-b border-base-750 px-3 py-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-up">
                <Terminal className="h-3.5 w-3.5" aria-hidden />
                实时战况终端流
              </div>
              <span className="num inline-flex items-center gap-1 font-mono text-[10px] text-ink-lo">
                <span className="h-1.5 w-1.5 rounded-full bg-up animate-pulse" />
                {wirePool.length} 条实时
              </span>
            </div>

            <div className="relative min-h-0 flex-1 overflow-hidden">
              <div
                className={cn(
                  'h-full divide-y divide-base-750/70 overflow-hidden px-2.5 py-1 font-mono text-[11px]',
                  !wireExpanded && 'max-h-[196px] xl:max-h-none',
                  wireExpanded && 'max-h-[380px] overflow-y-auto xl:max-h-none xl:overflow-hidden',
                )}
              >
                {visibleWire.length === 0 ? (
                  <div className="py-10 text-center font-sans text-xs text-ink-faint">正在接入实时量化数据流…</div>
                ) : (
                  visibleWire.map((item, idx) => (
                    <Link
                      key={`${item.key}-${idx}`}
                      to={item.to ?? '/market'}
                      className={cn(
                        'flex items-center justify-between gap-2 py-1.5 transition hover:bg-base-850/70',
                        idx === 0 && 'bg-up/10',
                        !wireExpanded && idx >= 6 && 'hidden xl:flex',
                        wireExpanded && idx >= 14 && 'hidden xl:flex',
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="num shrink-0 text-[10px] text-ink-faint">{item.time}</span>
                        <span className={cn('shrink-0 rounded border px-1 py-px font-sans text-[10px] font-semibold', item.tagCls)}>
                          {item.tag}
                        </span>
                        <span className="truncate font-sans text-ink-mid">
                          {item.body}
                        </span>
                      </div>
                      <span className={cn('num shrink-0 font-bold', item.metricCls)}>{item.metric}</span>
                    </Link>
                  ))
                )}
              </div>
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-base-900 to-transparent"
              />
            </div>

            {visibleWire.length > 6 && (
              <button
                type="button"
                onClick={() => setWireExpanded((prev) => !prev)}
                className="flex min-h-[34px] shrink-0 items-center justify-center gap-1 border-t border-base-750 bg-base-850/40 px-3 py-1.5 text-xs font-medium text-ink-lo transition hover:bg-base-850 hover:text-ink-hi xl:hidden"
              >
                {wireExpanded ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                    收起终端流
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                    展开更多（共 <span className="num">{wirePool.length}</span> 条）
                  </>
                )}
              </button>
            )}
          </section>
        </div>

        {/* ======================== 中 6 栏：360° 极坐标态势雷达 + 收益分布频谱 ======================== */}
        <div className="flex min-h-0 min-w-0 flex-col gap-2.5 xl:col-span-6">
          {/* C1: 主舞台（360° 极坐标全市场态势雷达 / 信号神经流 一键切换） */}
          <section className="aq-obs-card relative flex min-h-0 flex-col overflow-hidden rounded-xl border border-accent/40 xl:min-h-[340px] xl:flex-[1.65]">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-base-750 bg-base-850/40 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <Radar className="h-4 w-4 text-up" aria-hidden />
                <span className="text-xs font-bold tracking-wide text-ink-strong">
                  {stageMode === 'radar'
                    ? `全市场 ${fmtInt(marketSymbols.length || system?.tradableSymbols)} 永续极坐标态势雷达`
                    : '实时量化信号神经网络流（行情 → 评分 → 决策 → 执行）'}
                </span>
                <span className="hidden rounded border border-up/35 bg-up/15 px-1.5 py-px text-[10px] font-semibold text-up sm:inline">
                  实时扫描
                </span>
              </div>

              <SegmentedControl
                size="xs"
                value={stageMode}
                onChange={setStageMode}
                options={[
                  {
                    value: 'radar',
                    label: (
                      <span className="inline-flex items-center gap-1">
                        <Radar className="h-3 w-3" aria-hidden />
                        极坐标雷达
                      </span>
                    ),
                  },
                  {
                    value: 'pipeline',
                    label: (
                      <span className="inline-flex items-center gap-1">
                        <GitBranch className="h-3 w-3" aria-hidden />
                        信号神经流
                      </span>
                    ),
                  },
                ]}
              />
            </div>

            <div className="relative h-[280px] sm:h-[330px] xl:h-auto xl:min-h-[280px] xl:flex-1">
              {stageMode === 'radar' ? (
                <PolarAlphaRadarCanvas symbols={marketSymbols} radarItems={radarItems} />
              ) : (
                <NeuralPipelineCanvas
                  symbols={marketStats.tickerItems}
                  totalSymbols={marketSymbols.length || system?.tradableSymbols || 0}
                  radarItems={radarItems}
                  runningCount={runningCount}
                  liveRunningCount={liveRunningCount}
                  paperOnly={paperOnlyFleet}
                  latestCycle={latestDecision?.cycleNumber ?? null}
                  openPositions={totalOpen}
                />
              )}

              <div className="pointer-events-none absolute bottom-2 right-3 hidden items-center gap-2 rounded-lg border border-base-700 bg-base-900/95 px-2.5 py-1 text-[10.5px] sm:flex">
                <span className="text-ink-lo">多头广度</span>
                <div className="flex h-1.5 w-16 overflow-hidden rounded-full bg-down/35">
                  <div
                    className="h-full bg-up transition-all duration-500"
                    style={{ width: `${marketStats.bullPct}%` }}
                  />
                </div>
                <span className="num font-mono font-bold text-up">
                  {marketStats.bullPct}%
                </span>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1 border-t border-base-750 bg-base-900/95 px-2.5 py-1.5 text-[10.5px] text-ink-mid sm:pointer-events-none sm:absolute sm:bottom-2 sm:left-3 sm:rounded-lg sm:border sm:border-base-700 sm:py-1">
              {stageMode === 'radar' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-warn" />
                    AI500 雷达焦点 (<span className="num">{radarItems.length}</span>)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-up" />
                    上涨 (<span className="num">{marketStats.upCount}</span>)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-down" />
                    下跌 (<span className="num">{marketStats.downCount}</span>)
                  </span>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-up" />
                    上涨行情流
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-down" />
                    下跌行情流
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-accent" />
                    神经调度 (<span className="num">{radarItems.length}</span> 焦点)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-warn" />
                    风控持仓 (<span className="num">{totalOpen}</span>)
                  </span>
                </div>
              )}
              <span className="inline-flex items-center gap-1.5 sm:hidden">
                <span className="text-ink-lo">多头广度</span>
                <span className="num font-mono font-bold text-up">{marketStats.bullPct}%</span>
              </span>
            </div>
          </section>

          {/* C2: 全市场币种收益分布频谱 */}
          <section className="aq-obs-card flex min-h-0 flex-col overflow-hidden rounded-xl border border-base-700 xl:min-h-[185px] xl:flex-1">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-base-750 px-3.5 py-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-ink-hi">
                <Activity className="h-3.5 w-3.5 text-accent" aria-hidden />
                全市场 <span className="num">{fmtInt(marketSymbols.length || system?.tradableSymbols)}</span> 币种收益分布频谱
              </div>
              <div className="flex flex-wrap items-center gap-2.5 font-mono text-[10.5px]">
                <span className="font-sans text-ink-lo">
                  24h 总额{' '}
                  <strong className="num font-mono text-ink-strong">
                    {fmtCompactAmount(marketStats.totalVol, 'USDT')}
                  </strong>
                </span>
                <span className="font-sans text-ink-lo">
                  中位数{' '}
                  <strong className={cn('num font-mono', pnlColor(marketStats.medianPct))}>
                    {fmtPercent(marketStats.medianPct)}
                  </strong>
                </span>
                <span className="num rounded bg-up/15 px-1.5 py-px font-semibold text-up">
                  暴涨(&gt;10%) {marketStats.surgeCount}币
                </span>
                <span className="num rounded bg-down/15 px-1.5 py-px font-semibold text-down">
                  暴跌(&lt;-10%) {marketStats.crashCount}币
                </span>
              </div>
            </div>

            <div className="relative h-[150px] sm:h-[165px] xl:h-auto xl:min-h-[135px] xl:flex-1">
              <QuantumRidgeCanvas symbols={marketSymbols} />
            </div>
          </section>
        </div>

        {/* ======================== 右 3 栏：量化引擎态势 + 4×4 动能热力矩阵 ======================== */}
        <aside className="flex min-h-0 min-w-0 flex-col gap-2.5 xl:col-span-3">
          {/* R1: 量化引擎运行态势 */}
          <section className="aq-obs-card shrink-0 overflow-hidden rounded-xl border border-base-700">
            <div className="flex items-center justify-between border-b border-base-750 px-3 py-2">
              <span className="text-xs font-semibold text-ink-hi">
                量化引擎运行态势
              </span>
              <div className="flex h-3.5 items-end gap-[2px]" aria-hidden>
                <span
                  className={cn(
                    'w-[2.5px] rounded-full',
                    runningCount > 0 ? 'aq-eq-bar-1 h-3.5 bg-up' : 'h-1 bg-base-700',
                  )}
                />
                <span
                  className={cn(
                    'w-[2.5px] rounded-full',
                    runningCount > 0 ? 'aq-eq-bar-2 h-3.5 bg-accent-hi' : 'h-1.5 bg-base-700',
                  )}
                />
                <span
                  className={cn(
                    'w-[2.5px] rounded-full',
                    runningCount > 0 ? 'aq-eq-bar-3 h-3.5 bg-accent' : 'h-1 bg-base-700',
                  )}
                />
                <span
                  className={cn(
                    'w-[2.5px] rounded-full',
                    runningCount > 0 ? 'aq-eq-bar-4 h-3.5 bg-up' : 'h-2 bg-base-700',
                  )}
                />
              </div>
            </div>

            <div className="divide-y divide-base-750 px-3 py-1 text-[11px]">
              <div className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink-strong">
                    全市场脉搏雷达
                  </div>
                  <div className="truncate text-[10.5px] text-ink-lo">
                    {fmtInt(marketSymbols.length || system?.tradableSymbols)} 永续合约 · 零限频监听
                  </div>
                </div>
                <span className="shrink-0 rounded border border-up/40 bg-up/15 px-1.5 py-0.5 text-[10px] font-semibold text-up">
                  扫描中
                </span>
              </div>

              <Link
                to={primaryManagedTrader ? `/traders/${primaryManagedTrader.id}` : '/market'}
                className="flex items-center justify-between gap-2 py-2 transition hover:bg-base-850/60"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink-strong">
                    AI500 六维评分
                  </div>
                  <div className="truncate text-[10.5px] text-warn">
                    {radarItems[0]
                      ? `榜首 ${radarItems[0].symbol.replace(/USDT$/, '')} ${Math.round(radarItems[0].score)}分 · 共 ${radarItems.length} 焦点`
                      : '等待下一轮全市场扫描'}
                  </div>
                </div>
                <span className="shrink-0 rounded border border-warn/40 bg-warn/15 px-1.5 py-0.5 text-[10px] font-semibold text-warn">
                  聚焦中
                </span>
              </Link>

              <Link
                to={
                  latestDecision
                    ? `/traders/${latestDecision.traderId}/decisions/${latestDecision.id}`
                    : '/traders'
                }
                className="flex items-center justify-between gap-2 py-2 transition hover:bg-base-850/60"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink-strong">
                    LLM 三段式大脑
                  </div>
                  <div className="truncate text-[10.5px] text-accent">
                    {latestDecision
                      ? `周期 #${latestDecision.cycleNumber}${latestCachePct !== null ? ` · 缓存 ${latestCachePct}%` : ''} · ${timeAgo(latestDecision.timestamp)}`
                      : '暂无决策周期'}
                  </div>
                </div>
                <span className="shrink-0 rounded border border-accent/40 bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                  在线中
                </span>
              </Link>

              <div className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink-strong">硬风控闸门</div>
                  <div className="num truncate text-[10.5px] text-ink-lo">
                    {totalOpen} 活跃持仓 · 浮盈 {fmtUsdSigned(unrealized, 2)}
                  </div>
                </div>
                <span className="shrink-0 rounded border border-accent-hi/40 bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent-hi">
                  已布防
                </span>
              </div>
            </div>
          </section>

          {/* R2: 4×4 全市场动能热力矩阵 */}
          <section className="aq-obs-card flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-base-700">
            <div className="flex shrink-0 items-center justify-between border-b border-base-750 px-3 py-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink-hi">
                <Flame className="h-3.5 w-3.5 text-warn" aria-hidden />
                全市场动能热力矩阵
              </div>
              <Link to="/market" className="text-[11px] text-accent hover:underline">
                全市场 →
              </Link>
            </div>

            <div className="grid min-h-0 flex-1 grid-cols-4 content-center gap-1.5 p-2.5">
              {marketStats.heatTiles.length === 0 ? (
                <div className="col-span-4 flex items-center justify-center text-xs text-ink-faint">
                  正在接入全市场热力矩阵…
                </div>
              ) : (
                marketStats.heatTiles.map((sym) => {
                  const pct = sym.changePercent24h;
                  const up = pct >= 0;
                  const intensity = Math.min(1, Math.abs(pct) / 22);
                  const bg = isLightSkin
                    ? up
                      ? `rgba(5, 150, 105, ${(0.10 + intensity * 0.22).toFixed(2)})`
                      : `rgba(220, 38, 38, ${(0.10 + intensity * 0.22).toFixed(2)})`
                    : up
                      ? `rgba(14, 203, 129, ${(0.14 + intensity * 0.36).toFixed(2)})`
                      : `rgba(246, 70, 93, ${(0.14 + intensity * 0.36).toFixed(2)})`;
                  const border = isLightSkin
                    ? up
                      ? `rgba(5, 150, 105, ${(0.28 + intensity * 0.36).toFixed(2)})`
                      : `rgba(220, 38, 38, ${(0.28 + intensity * 0.36).toFixed(2)})`
                    : up
                      ? `rgba(14, 203, 129, ${(0.26 + intensity * 0.45).toFixed(2)})`
                      : `rgba(246, 70, 93, ${(0.26 + intensity * 0.45).toFixed(2)})`;
                  return (
                    <Link
                      key={sym.symbol}
                      to={`/market?symbol=${encodeURIComponent(sym.symbol)}`}
                      title={`${sym.symbol} · ${fmtPriceUsd(sym.price)} · 24h ${fmtPercent(pct)} · 成交额 ${fmtCompactAmount(sym.quoteVolume24h, 'USDT')}`}
                      style={{ backgroundColor: bg, borderColor: border }}
                      className={cn(
                        'flex min-h-[48px] max-h-[80px] min-w-0 flex-col items-center justify-center overflow-hidden rounded-lg border px-1 py-1.5 text-center font-mono transition hover:scale-[1.04]',
                        isLightSkin ? 'hover:brightness-95' : 'hover:brightness-110',
                      )}
                    >
                      <span
                        className={cn(
                          'max-w-full truncate text-[10px] font-bold tracking-tight',
                          isLightSkin ? 'text-ink-strong' : 'text-white',
                        )}
                      >
                        {sym.baseAsset.slice(0, 6)}
                      </span>
                      <span
                        className={cn(
                          'num mt-0.5 text-[11px] font-extrabold leading-none',
                          isLightSkin
                            ? up
                              ? 'text-up'
                              : 'text-down'
                            : 'text-white',
                        )}
                      >
                        {fmtPercent(pct, Math.abs(pct) >= 10 ? 0 : 1)}
                      </span>
                    </Link>
                  );
                })
              )}
            </div>

            {radarItems.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-base-750 bg-base-850/40 px-3 py-2 text-[10.5px]">
                <span className="font-semibold text-ink-lo">雷达高分榜</span>
                <div className="flex flex-wrap items-center gap-1.5 font-mono">
                  {radarItems.slice(0, 3).map((r) => (
                    <Link
                      key={r.symbol}
                      to={primaryManagedTrader ? `/traders/${primaryManagedTrader.id}` : '/market'}
                      className="rounded border border-warn/40 bg-warn/15 px-1.5 py-0.5 font-bold text-warn transition hover:bg-warn/25"
                    >
                      {r.symbol.replace(/USDT$/, '')} {Math.round(r.score)}
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </section>
        </aside>
      </div>

      <NewTraderModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        onCreated={() => {
          setNewOpen(false);
          void tradersQuery.reload();
          refreshSystem();
        }}
      />
    </div>
  );
}
