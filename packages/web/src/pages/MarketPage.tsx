/**
 * 行情监控与 K 线工作台（TradingView 风格分栏 + AI500 实时雷达增强）。
 *
 * 三条核心不变量：
 * - **涨跌必须带正负号**，颜色只是辅助 —— 只靠颜色等于排除红绿色盲用户；
 * - 数字一律 `.num` + 右对齐，避免实时刷新引起列宽抖动；
 * - 交易对清单按可视高度动态分页，不在 DOM 一次渲染上千行。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { fmtBeijingTime, usesManagedRadar, type ExchangeId } from '@aq/shared';
import { api, type ManagedIntelView, type ManagedRadarItemView, type MarketSymbol } from '../lib/api';
import { useApp, useEvents } from '../lib/store';
import { useDocumentTitle, usePolled } from '../lib/hooks';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  Panel,
  SegmentedControl,
  Spinner3,
  TextInput,
  cn,
  type Tone,
} from '../components/ui';
import { CandlestickChart } from '../components/CandlestickChart';
import { CoinIcon } from '../components/CoinIcon';
import { ExchangeLogo } from '../components/ExchangeLogo';
import { fmtCompact, fmtCompactAmount, fmtInt, fmtPercent, fmtPriceUsd, pnlColor } from '../lib/format';

const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type Interval = (typeof INTERVALS)[number];

type QuickFilter = 'all' | 'gainers' | 'losers' | 'volume' | 'ai500';
type SortKey = 'symbol' | 'price' | 'change' | 'volume' | 'ai500';
type SortDir = 'asc' | 'desc';

const NO_SYMBOLS: MarketSymbol[] = [];
const NO_RADAR_ITEMS: ManagedRadarItemView[] = [];

const DESKTOP_ROW_HEIGHT_PX = 34;
const MIN_DESKTOP_PAGE_SIZE = 6;
const STACKED_PAGE_SIZE = 10;

const DEFAULT_DIR: Record<SortKey, SortDir> = {
  symbol: 'asc',
  price: 'desc',
  change: 'desc',
  volume: 'desc',
  ai500: 'desc',
};

const SORT_LABEL: Record<SortKey, string> = {
  symbol: '交易对',
  ai500: 'AI500',
  price: '最新价',
  change: '24h 涨跌',
  volume: '24h 成交额',
};

const MICRO_TONE_CLASS: Record<Tone, string> = {
  neutral: 'border-base-600/80 bg-base-800/80 text-ink-mid',
  up: 'border-up/40 bg-up/12 text-up',
  down: 'border-down/40 bg-down/12 text-down',
  warn: 'border-warn/40 bg-warn/12 text-warn',
  accent: 'border-accent/40 bg-accent/12 text-accent',
  muted: 'border-base-700/80 bg-base-850/80 text-ink-lo',
};

function radarTierLabel(tier: ManagedRadarItemView['tier']): string {
  if (tier === 'strong') return '强信号';
  if (tier === 'watch') return '观察档';
  return '常规';
}

function radarBiasLabel(bias: ManagedRadarItemView['bias']): string {
  if (bias === 'long') return '偏多';
  if (bias === 'short') return '偏空';
  return '中性';
}

function formatRadarTooltip(
  radar: ManagedRadarItemView,
  arch: { label: string; tone: Tone } | null,
): string {
  const parts = [`AI500 评分 ${Math.round(radar.score)}（${radarTierLabel(radar.tier)} · ${radarBiasLabel(radar.bias)}）`];
  if (arch) parts.push(`原型：${arch.label}`);
  if (radar.wallBlocked) parts.push('触碰筹码墙拦截');
  if (radar.deltaState) parts.push(radar.deltaState);
  return parts.join(' · ');
}

function archetypeBadgeMeta(
  archetype?: ManagedRadarItemView['archetype'],
): { label: string; tone: Tone } | null {
  switch (archetype) {
    case 'ignition':
      return { label: '启动', tone: 'up' };
    case 'pullback':
      return { label: '回踩', tone: 'accent' };
    case 'squeeze':
      return { label: '挤压', tone: 'warn' };
    case 'compression':
      return { label: '收敛', tone: 'muted' };
    default:
      return null;
  }
}

function radarScoreTone(item: ManagedRadarItemView): Tone {
  if (item.wallBlocked) return 'muted';
  if (item.tier === 'strong') return item.bias === 'short' ? 'down' : 'up';
  if (item.tier === 'watch') return 'warn';
  return 'muted';
}

export function MarketPage() {
  useDocumentTitle('行情');
  const socketOpen = useEvents((s) => s.status) === 'open';
  const traders = useApp((s) => s.traders);
  const [searchParams, setSearchParams] = useSearchParams();
  const paramSymbol = searchParams.get('symbol')?.trim().toUpperCase() || '';

  const [exchange, setExchange] = useState<ExchangeId>('binance');
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');
  const [selected, setSelected] = useState<string>(() => paramSymbol || 'BTCUSDT');
  const [interval, setKlineInterval] = useState<Interval>('15m');
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('volume');
  const [sortDir, setSortDir] = useState<SortDir>(DEFAULT_DIR.volume);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(14);
  const [chartCollapsed, setChartCollapsed] = useState(false);

  const selectSymbol = useCallback(
    (sym: string) => {
      setSelected(sym);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('symbol', sym);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // 跨页深链（/market?symbol=ETHUSDT）变化时同步选中目标交易对
  useEffect(() => {
    if (!paramSymbol) return;
    setSelected((prev) => (prev === paramSymbol ? prev : paramSymbol));
  }, [paramSymbol]);

  const tableBoxRef = useRef<HTMLDivElement | null>(null);
  const theadRef = useRef<HTMLTableSectionElement | null>(null);

  const symbolsQuery = usePolled((signal) => api.marketSymbols(signal, exchange), {
    intervalMs: socketOpen ? 20_000 : 10_000,
    deps: [exchange],
  });
  const symbols = symbolsQuery.data ?? NO_SYMBOLS;

  // 非阻塞增强：若存在智能托管机器人，附带拉取 AI500 雷达评分与形态标签。
  const managedTrader = useMemo(
    () =>
      traders.find((t) => t.isRunning && usesManagedRadar(t.mode)) ??
      traders.find((t) => usesManagedRadar(t.mode)) ??
      null,
    [traders],
  );

  const intelQuery = usePolled<ManagedIntelView>(
    (signal) => api.traderManagedIntel(managedTrader!.id, signal),
    {
      intervalMs: 25_000,
      enabled: managedTrader !== null,
      deps: [managedTrader?.id ?? 0],
    },
  );

  const radarItems = intelQuery.data?.radar?.items ?? NO_RADAR_ITEMS;
  const radarBySymbol = useMemo(() => {
    const map = new Map<string, ManagedRadarItemView>();
    for (const item of radarItems) {
      map.set(item.symbol.toUpperCase(), item);
    }
    return map;
  }, [radarItems]);

  const ai500MatchedCount = useMemo(() => {
    if (radarBySymbol.size === 0) return 0;
    let count = 0;
    for (const row of symbols) {
      if (radarBySymbol.has(row.symbol.toUpperCase())) count += 1;
    }
    return count;
  }, [symbols, radarBySymbol]);

  // 仅当当前选中的交易对不在交易所列表时才回落到首个可用标的。
  useEffect(() => {
    if (symbols.length === 0) return;
    if (symbols.some((row) => row.symbol === selected)) return;
    setSelected(symbols[0]?.symbol ?? 'BTCUSDT');
  }, [symbols, selected]);

  const applyQuickFilter = (next: QuickFilter) => {
    setQuickFilter(next);
    if (next === 'gainers') {
      setSortKey('change');
      setSortDir('desc');
    } else if (next === 'losers') {
      setSortKey('change');
      setSortDir('asc');
    } else if (next === 'volume') {
      setSortKey('volume');
      setSortDir('desc');
    } else if (next === 'ai500') {
      setSortKey('ai500');
      setSortDir('desc');
    } else {
      setSortKey('volume');
      setSortDir('desc');
    }
  };

  const matched = useMemo(() => {
    const term = search.trim().toUpperCase();
    return symbols.filter((row) => {
      if (term && !row.symbol.includes(term) && !row.baseAsset.includes(term)) return false;
      if (quickFilter === 'gainers' && row.changePercent24h <= 0) return false;
      if (quickFilter === 'losers' && row.changePercent24h >= 0) return false;
      if (quickFilter === 'ai500' && !radarBySymbol.has(row.symbol.toUpperCase())) return false;
      return true;
    });
  }, [symbols, search, quickFilter, radarBySymbol]);

  const sortedAll = useMemo(() => {
    const sorted = [...matched];
    const factor = sortDir === 'asc' ? 1 : -1;
    sorted.sort((a, b) => {
      switch (sortKey) {
        case 'symbol':
          return a.symbol.localeCompare(b.symbol) * factor;
        case 'price':
          return (a.price - b.price) * factor;
        case 'change':
          return (a.changePercent24h - b.changePercent24h) * factor;
        case 'volume':
          return (a.quoteVolume24h - b.quoteVolume24h) * factor;
        case 'ai500': {
          const sa = radarBySymbol.get(a.symbol.toUpperCase())?.score ?? -1;
          const sb = radarBySymbol.get(b.symbol.toUpperCase())?.score ?? -1;
          if (sa !== sb) return (sa - sb) * factor;
          return (b.quoteVolume24h - a.quoteVolume24h);
        }
      }
    });
    return sorted;
  }, [matched, sortKey, sortDir, radarBySymbol]);

  const hasTable = sortedAll.length > 0;

  useEffect(() => {
    const box = tableBoxRef.current;
    if (!box) return;
    let rafId = 0;

    const recalc = () => {
      const isDesktopSplit = window.matchMedia('(min-width: 1280px)').matches;
      if (!isDesktopSplit) {
        setPageSize((prev) => (prev === STACKED_PAGE_SIZE ? prev : STACKED_PAGE_SIZE));
        return;
      }
      const boxHeight = box.clientHeight;
      if (boxHeight <= 0) return;
      const theadHeight = theadRef.current?.getBoundingClientRect().height ?? 34;
      const fitRows = Math.floor((boxHeight - theadHeight - 6) / DESKTOP_ROW_HEIGHT_PX);
      const next = Math.max(MIN_DESKTOP_PAGE_SIZE, fitRows);
      setPageSize((prev) => (prev === next ? prev : next));
    };

    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(recalc);
    };

    recalc();
    const ro = new ResizeObserver(schedule);
    ro.observe(box);
    window.addEventListener('resize', schedule);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [hasTable]);

  useEffect(() => {
    setPage(1);
  }, [search, sortKey, sortDir, exchange, quickFilter]);

  const totalPages = Math.max(1, Math.ceil(sortedAll.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const filtered = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return sortedAll.slice(start, start + pageSize);
  }, [sortedAll, safePage, pageSize]);

  const klinesQuery = usePolled(
    (signal) => api.marketKlines(selected, interval, 400, signal, exchange),
    { intervalMs: 15_000, enabled: selected.length > 0, deps: [selected, interval, exchange] },
  );

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDir((current) => (current === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDir(DEFAULT_DIR[key]);
  };

  const active: MarketSymbol | undefined = symbols.find((row) => row.symbol === selected);
  const activeRadar = radarBySymbol.get(selected.toUpperCase());
  const activeArchetype = activeRadar ? archetypeBadgeMeta(activeRadar.archetype) : null;
  const candles = klinesQuery.data ?? [];
  const last = candles[candles.length - 1];
  const first = candles[0];
  const windowChange = last && first && first.open !== 0 ? ((last.close - first.open) / first.open) * 100 : null;
  const baseSymbol = selected.replace(/USDT$/, '');

  const exchangeOptions = useMemo(
    () => [
      {
        value: 'binance' as ExchangeId,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <ExchangeLogo exchange="binance" className="h-3.5 w-3.5" />
            <span>币安</span>
          </span>
        ),
      },
      {
        value: 'gate' as ExchangeId,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <ExchangeLogo exchange="gate" className="h-3.5 w-3.5" />
            <span>Gate</span>
          </span>
        ),
      },
    ],
    [],
  );

  const intervalOptions = useMemo(
    () => INTERVALS.map((item) => ({ value: item, label: <span className="num">{item}</span> })),
    [],
  );

  const quickPills: ReadonlyArray<{ id: QuickFilter; label: string; badge?: number }> = [
    { id: 'all', label: '全部' },
    { id: 'gainers', label: '涨幅榜' },
    { id: 'losers', label: '跌幅榜' },
    { id: 'volume', label: '成交额' },
    { id: 'ai500', label: 'AI500', badge: ai500MatchedCount > 0 ? ai500MatchedCount : undefined },
  ];

  return (
    <div className="page-pad page-fill gap-3">
      {/* 顶部控制条：交易所分段 + 快捷筛选胶囊 + 紧凑 w-44 搜索框 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight text-ink-strong">行情</h1>
          <SegmentedControl value={exchange} onChange={setExchange} options={exchangeOptions} />
          <Badge tone="muted" className="num">
            {fmtInt(symbols.length)} 永续
          </Badge>
          {managedTrader && radarItems.length > 0 && (
            <Badge tone="accent" title={`实时同步自智能托管机器人「${managedTrader.name}」`}>
              <Sparkles aria-hidden className="h-3 w-3" />
              AI500 已同步
            </Badge>
          )}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          {/* 快捷筛选胶囊 */}
          <div
            role="group"
            aria-label="行情快捷筛选"
            className="flex flex-wrap items-center gap-1"
          >
            {quickPills.map((pill) => {
              const isSelected = quickFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => applyQuickFilter(pill.id)}
                  className={cn(
                    'inline-flex min-h-[34px] items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors sm:h-7 sm:min-h-0',
                    isSelected
                      ? 'border-accent/50 bg-accent/15 text-accent'
                      : 'border-base-700 bg-base-850 text-ink-lo hover:border-base-600 hover:text-ink-hi',
                  )}
                >
                  {pill.id === 'ai500' && <Sparkles aria-hidden className="h-3 w-3" />}
                  <span>{pill.label}</span>
                  {pill.badge !== undefined && (
                    <span className="num rounded bg-base-900/70 px-1 text-[10px] text-ink-mid">
                      {pill.badge}
                    </span>
                  )}
                </button>
              );
            })}

            {/* 移动端折叠/展开 K 线快捷开关，方便单手速扫全市场交易对列表 */}
            <button
              type="button"
              aria-pressed={chartCollapsed}
              onClick={() => setChartCollapsed((prev) => !prev)}
              className={cn(
                'inline-flex min-h-[34px] items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors xl:hidden',
                chartCollapsed
                  ? 'border-accent/50 bg-accent/15 text-accent'
                  : 'border-base-700 bg-base-850 text-ink-lo hover:border-base-600 hover:text-ink-hi',
              )}
            >
              {chartCollapsed ? (
                <ChevronDown aria-hidden className="h-3.5 w-3.5" />
              ) : (
                <ChevronUp aria-hidden className="h-3.5 w-3.5" />
              )}
              <span>{chartCollapsed ? '展开 K 线' : '折叠 K 线'}</span>
            </button>
          </div>

          {/* 桌面端严格固定 w-44 紧凑搜索框，移动端全宽易输入 */}
          <div className="relative w-full shrink-0 sm:w-44">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
            />
            <TextInput
              className="h-9 !pl-8 !pr-8 text-xs sm:h-8"
              placeholder="搜索 BTC / ETH…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="搜索交易对"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="清空搜索"
                className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded p-0.5 text-ink-faint hover:text-ink-hi sm:right-2 sm:h-auto sm:w-auto"
              >
                <X aria-hidden className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 主分栏：左 交易对行情列表 / 右 TradingView 风格 K 线工作区 */}
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-cols-1 gap-3',
          radarBySymbol.size > 0
            ? 'xl:grid-cols-[minmax(0,520px)_minmax(0,1fr)]'
            : 'xl:grid-cols-[minmax(0,460px)_minmax(0,1fr)]',
        )}
      >
        {/* 左侧交易对清单 */}
        <Panel
          title={
            <span className="flex items-center gap-2">
              <span>交易对</span>
              {quickFilter === 'ai500' && (
                <Badge tone="accent" className="text-[10px]">
                  AI500 评分排序
                </Badge>
              )}
            </span>
          }
          className="flex flex-col xl:min-h-0"
          bodyClassName="flex min-h-0 flex-1 flex-col p-2"
          actions={
            <span className="num text-xs text-ink-faint">
              {sortedAll.length === symbols.length
                ? `${fmtInt(symbols.length)} 个`
                : `${fmtInt(sortedAll.length)} / ${fmtInt(symbols.length)}`}
            </span>
          }
          padded={false}
        >
          {symbolsQuery.loading && symbols.length === 0 ? (
            <Spinner3 label="正在加载交易对" />
          ) : symbolsQuery.error && symbols.length === 0 ? (
            <div className="p-2">
              <ErrorNote>读取交易对失败：{symbolsQuery.error}</ErrorNote>
              <Button size="sm" className="mt-2" busy={symbolsQuery.loading} onClick={() => symbolsQuery.reload()}>
                <RefreshCw aria-hidden className="h-3.5 w-3.5" />
                重试
              </Button>
            </div>
          ) : filtered.length === 0 ? (
            <Empty
              message={
                quickFilter === 'ai500' && ai500MatchedCount === 0
                  ? '暂无 AI500 雷达标的数据'
                  : search.trim()
                    ? `没有匹配“${search.trim()}”的交易对`
                    : '当前筛选下没有交易对'
              }
              hint={
                quickFilter === 'ai500' && ai500MatchedCount === 0
                  ? '当系统中有运行过周期的智能托管机器人时，会自动为全市场标的附加 AI500 评分与形态标签。'
                  : '调整筛选条件或清空搜索词即可查看全市场行情。'
              }
              action={
                <Button
                  size="sm"
                  onClick={() => {
                    setSearch('');
                    applyQuickFilter('all');
                  }}
                >
                  查看全部交易对
                </Button>
              }
            />
          ) : (
            <>
              <div ref={tableBoxRef} className="min-h-0 flex-1 overflow-auto">
                {(() => {
                  const showRadarCol = radarBySymbol.size > 0;
                  const columns: SortKey[] = showRadarCol
                    ? ['symbol', 'ai500', 'price', 'change', 'volume']
                    : ['symbol', 'price', 'change', 'volume'];
                  return (
                    <table className="w-full min-w-[280px] table-fixed border-collapse">
                      <thead ref={theadRef} className="sticky top-0 z-10 bg-base-900">
                        <tr className="border-b border-base-800">
                          {columns.map((key) => (
                            <th
                              key={key}
                              scope="col"
                              aria-sort={sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                              className={cn(
                                'th whitespace-nowrap px-2',
                                key === 'symbol' &&
                                  (showRadarCol
                                    ? 'w-[40%] text-left sm:w-[29%] xl:w-[27%]'
                                    : 'w-[44%] text-left xl:w-[34%]'),
                                key === 'ai500' && 'hidden text-right sm:table-cell sm:w-[21%] xl:w-[20%]',
                                key === 'price' &&
                                  (showRadarCol
                                    ? 'w-[32%] text-right sm:w-[26%] xl:w-[20%]'
                                    : 'w-[30%] text-right xl:w-[24%]'),
                                key === 'change' &&
                                  (showRadarCol
                                    ? 'w-[28%] text-right sm:w-[24%] xl:w-[16%]'
                                    : 'w-[26%] text-right xl:w-[20%]'),
                                key === 'volume' &&
                                  (showRadarCol
                                    ? 'hidden text-right xl:table-cell xl:w-[17%]'
                                    : 'hidden text-right xl:table-cell xl:w-[22%]'),
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => toggleSort(key)}
                                title={
                                  key === 'ai500'
                                    ? '按 AI500 雷达综合评分排序'
                                    : key === 'volume'
                                      ? '按 24 小时 USDT 成交额排序'
                                      : `按${SORT_LABEL[key]}排序`
                                }
                                className={cn(
                                  'inline-flex items-center gap-0.5 rounded py-0.5 transition hover:text-ink-mid',
                                  key === 'symbol' ? 'pl-0 pr-1' : 'justify-end pl-1 pr-0',
                                  sortKey === key ? 'text-ink-hi' : 'text-ink-lo',
                                )}
                              >
                                {key !== 'symbol' && sortKey === key && (
                                  sortDir === 'asc' ? (
                                    <ArrowUp aria-hidden className="h-3 w-3 shrink-0 text-accent" />
                                  ) : (
                                    <ArrowDown aria-hidden className="h-3 w-3 shrink-0 text-accent" />
                                  )
                                )}
                                <span>{SORT_LABEL[key]}</span>
                                {key === 'symbol' && sortKey === key && (
                                  sortDir === 'asc' ? (
                                    <ArrowUp aria-hidden className="h-3 w-3 shrink-0 text-accent" />
                                  ) : (
                                    <ArrowDown aria-hidden className="h-3 w-3 shrink-0 text-accent" />
                                  )
                                )}
                              </button>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {filtered.map((row) => {
                          const isActive = row.symbol === selected;
                          const radar = radarBySymbol.get(row.symbol.toUpperCase());
                          const arch = radar ? archetypeBadgeMeta(radar.archetype) : null;
                          const radarTip = radar ? formatRadarTooltip(radar, arch) : undefined;
                          return (
                            <tr
                              key={row.symbol}
                              tabIndex={0}
                              aria-current={isActive ? 'true' : undefined}
                              onClick={() => selectSymbol(row.symbol)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  selectSymbol(row.symbol);
                                }
                              }}
                              className={cn(
                                'h-10 cursor-pointer border-b border-base-800/60 transition-colors hover:bg-base-850/80 xl:h-[34px]',
                                isActive && 'bg-accent/12 shadow-[inset_2px_0_0_var(--accent)]',
                              )}
                            >
                              <td className="td !py-0 px-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <CoinIcon symbol={row.symbol} className="h-[18px] w-[18px] shrink-0 text-[9px]" />
                                  <span className="truncate text-xs font-semibold text-ink-hi">
                                    {row.baseAsset}
                                    <span className="font-normal text-ink-faint">/U</span>
                                  </span>
                                </div>
                              </td>
                              {showRadarCol && (
                                <td className="td !py-0 hidden whitespace-nowrap px-2 text-right sm:table-cell">
                                  {radar ? (
                                    <div
                                      className="inline-flex items-center justify-end gap-1"
                                      title={radarTip}
                                    >
                                      <span
                                        className={cn(
                                          'num inline-flex h-[18px] w-[26px] shrink-0 items-center justify-center rounded-[4px] border text-[10.5px] font-semibold leading-none',
                                          MICRO_TONE_CLASS[radarScoreTone(radar)],
                                        )}
                                      >
                                        {Math.round(radar.score)}
                                      </span>
                                      {arch ? (
                                        <span
                                          className={cn(
                                            'inline-flex h-[18px] w-[34px] shrink-0 items-center justify-center rounded-[4px] border text-[10px] font-medium leading-none',
                                            MICRO_TONE_CLASS[arch.tone],
                                          )}
                                        >
                                          {arch.label}
                                        </span>
                                      ) : (
                                        <span className="inline-block w-[34px] shrink-0" aria-hidden />
                                      )}
                                    </div>
                                  ) : (
                                    <div className="inline-flex items-center justify-end gap-1">
                                      <span className="num inline-flex h-[18px] w-[26px] items-center justify-center text-[11px] text-ink-faint/45">
                                        —
                                      </span>
                                      <span className="inline-block w-[34px] shrink-0" aria-hidden />
                                    </div>
                                  )}
                                </td>
                              )}
                              <td className="td num !py-0 whitespace-nowrap px-2 text-right text-xs text-ink-hi">
                                {fmtPriceUsd(row.price)}
                              </td>
                              <td
                                className={cn(
                                  'td num !py-0 whitespace-nowrap px-2 text-right text-xs font-medium',
                                  pnlColor(row.changePercent24h),
                                )}
                              >
                                {fmtPercent(row.changePercent24h)}
                              </td>
                              <td
                                className="td num !py-0 hidden whitespace-nowrap px-2 text-right text-xs text-ink-lo xl:table-cell"
                                title={`24h 成交额 ${fmtCompactAmount(row.quoteVolume24h, 'USDT')}`}
                              >
                                {row.quoteVolume24h > 0 ? `$${fmtCompact(row.quoteVolume24h, 2)}` : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  );
                })()}
              </div>

              {totalPages > 1 && (
                <div className="mt-1.5 flex shrink-0 items-center justify-between gap-2 border-t border-base-800 px-1 pt-1.5 text-xs text-ink-faint">
                  <span className="num">
                    第 {safePage} / {totalPages} 页 · 每页 {pageSize}
                  </span>
                  <div className="flex items-center gap-1.5 sm:gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="!h-auto min-h-[34px] !px-2.5 text-xs sm:!h-6 sm:min-h-0 sm:!px-1.5"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      aria-label="上一页"
                    >
                      <ChevronLeft aria-hidden className="h-3.5 w-3.5" />
                      上一页
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="!h-auto min-h-[34px] !px-2.5 text-xs sm:!h-6 sm:min-h-0 sm:!px-1.5"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      aria-label="下一页"
                    >
                      下一页
                      <ChevronRight aria-hidden className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )}
              {symbolsQuery.error && <ErrorNote className="mt-2">列表刷新失败：{symbolsQuery.error}</ErrorNote>}
            </>
          )}
        </Panel>

        {/* 右侧 TradingView 风格图表工作区 */}
        <div className="order-first flex min-h-0 min-w-0 flex-col gap-2.5 xl:order-last">
          <Panel
            className={cn(
              'flex flex-col xl:min-h-0 xl:flex-1',
              chartCollapsed ? 'min-h-0' : 'min-h-[380px] sm:min-h-[440px]',
            )}
            bodyClassName="flex min-h-0 flex-1 flex-col p-0"
            padded={false}
          >
            {/* 紧凑行情 Ticker 条 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-base-750 bg-base-900 px-3.5 py-2">
              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
                <div className="flex items-center gap-2">
                  <CoinIcon symbol={selected} className="h-6 w-6 shrink-0" />
                  <div className="flex items-center gap-1.5">
                    <span className="text-base font-bold tracking-tight text-ink-strong">{selected}</span>
                    <Badge tone="muted" className="text-[10px]">
                      {exchange === 'binance' ? '币安永续' : 'Gate 永续'}
                    </Badge>
                    {activeRadar && (
                      <span
                        className="inline-flex items-center gap-1"
                        title={formatRadarTooltip(activeRadar, activeArchetype)}
                      >
                        <span
                          className={cn(
                            'num inline-flex h-5 items-center rounded-[4px] border px-1.5 text-[11px] font-semibold leading-none',
                            MICRO_TONE_CLASS[radarScoreTone(activeRadar)],
                          )}
                        >
                          AI500 {Math.round(activeRadar.score)}
                          {activeRadar.bias !== 'neutral' ? ` ${radarBiasLabel(activeRadar.bias)}` : ''}
                        </span>
                        {activeArchetype && (
                          <span
                            className={cn(
                              'inline-flex h-5 items-center rounded-[4px] border px-1.5 text-[11px] font-medium leading-none',
                              MICRO_TONE_CLASS[activeArchetype.tone],
                            )}
                          >
                            {activeArchetype.label}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                </div>

                {active && (
                  <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                    <div>
                      <span className="block text-[10px] uppercase tracking-wider text-ink-faint">最新标记价</span>
                      <span className="num text-lg font-semibold leading-tight text-ink-strong">
                        {fmtPriceUsd(active.price)}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase tracking-wider text-ink-faint">24h 涨跌</span>
                      <span className={cn('num text-sm font-semibold leading-tight', pnlColor(active.changePercent24h))}>
                        {fmtPercent(active.changePercent24h)}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] uppercase tracking-wider text-ink-faint">24h 成交额</span>
                      <span className="num text-sm font-medium leading-tight text-ink-hi">
                        {fmtCompactAmount(active.quoteVolume24h, 'USDT')}
                      </span>
                    </div>
                    <div className="hidden sm:block">
                      <span className="block text-[10px] uppercase tracking-wider text-ink-faint">最小名义</span>
                      <span className="num text-sm font-medium leading-tight text-ink-mid">
                        {fmtCompactAmount(active.minNotional, 'USDT')}
                      </span>
                    </div>
                    {windowChange !== null && (
                      <div className="hidden md:block">
                        <span className="block text-[10px] uppercase tracking-wider text-ink-faint">
                          {candles.length}根区间
                        </span>
                        <span className={cn('num text-sm font-medium leading-tight', pnlColor(windowChange))}>
                          {fmtPercent(windowChange)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <div className={cn(chartCollapsed && 'hidden xl:block')}>
                  <SegmentedControl size="xs" value={interval} onChange={setKlineInterval} options={intervalOptions} />
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="!h-auto min-h-[34px] !px-2 text-xs xl:hidden"
                  onClick={() => setChartCollapsed((prev) => !prev)}
                  aria-label={chartCollapsed ? '展开 K 线图' : '折叠 K 线图'}
                >
                  {chartCollapsed ? (
                    <>
                      <ChevronDown aria-hidden className="h-3.5 w-3.5" />
                      展开
                    </>
                  ) : (
                    <>
                      <ChevronUp aria-hidden className="h-3.5 w-3.5" />
                      收起
                    </>
                  )}
                </Button>
              </div>
            </div>

            {/* 主 K 线画布 */}
            <div className={cn('min-h-[240px] flex-1 p-1.5 xl:min-h-0', chartCollapsed && 'hidden xl:block')}>
              {klinesQuery.error ? (
                <div className="p-3">
                  <ErrorNote>读取 K 线失败：{klinesQuery.error}</ErrorNote>
                  <Button size="sm" className="mt-2" onClick={() => klinesQuery.reload()}>
                    重试
                  </Button>
                </div>
              ) : klinesQuery.loading && candles.length === 0 ? (
                <Spinner3 label="正在加载 K 线" />
              ) : candles.length === 0 ? (
                <Empty
                  message={`${selected} 在 ${interval} 周期没有返回 K 线`}
                  hint="换一个周期试试，或确认该交易对在交易所可交易。"
                />
              ) : (
                <CandlestickChart candles={candles} fill />
              )}
            </div>

            {/* 底部最新 K 线 OHLCV 精简遥测条 */}
            {last && (
              <div
                className={cn(
                  'flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-base-800 bg-base-900/90 px-3.5 py-2 text-xs',
                  chartCollapsed && 'hidden xl:flex',
                )}
              >
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <CandleStat label="开" value={fmtPriceUsd(last.open)} />
                  <CandleStat label="高" value={fmtPriceUsd(last.high)} tone="text-up" />
                  <CandleStat label="低" value={fmtPriceUsd(last.low)} tone="text-down" />
                  <CandleStat label="收" value={fmtPriceUsd(last.close)} />
                  <CandleStat
                    label={`量(${baseSymbol})`}
                    value={fmtCompactAmount(last.volume, baseSymbol)}
                  />
                  <CandleStat label="额" value={fmtCompactAmount(last.quoteVolume, 'USDT')} />
                  <CandleStat label="笔数" value={fmtInt(last.trades)} />
                  <CandleStat
                    label="主动买"
                    value={last.volume > 0 ? `${((last.takerBuyBase / last.volume) * 100).toFixed(1)}%` : '—'}
                  />
                </div>
                <span className="num text-[11px] text-ink-faint">
                  {fmtBeijingTime(last.closeTime, 'full')}
                </span>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}

function CandleStat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1">
      <span className="text-ink-faint">{label}</span>
      <span className={cn('num font-medium', tone ?? 'text-ink-hi')}>{value}</span>
    </span>
  );
}
