/**
 * 本机器人「全量决策档案」弹层。
 *
 * 能力：
 * - 仅拉取当前机器人的完整历史决策记录，支持滚到底部自动加载更早轮次（IntersectionObserver）；
 * - 按日期快速筛选（默认当前 / 近 1 天 / 近 3 天 / 近 7 天）+ 动作分类筛选 + 币种/周期/理由检索；
 * - 实时汇总已加载样本的动作分布、平均耗时、缓存命中率；
 * - 单轮可直接展开看完整理由/参数，或一键跳转单轮深度审计页 `/traders/:id/decisions/:recordId`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  LoaderCircle,
  Search,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  calculateTokenCost,
  fmtBeijingTime,
  fmtTokenCostUsd,
  formatCycleCostTooltip,
  type Decision,
  type DecisionRecord,
  type TokenPricingPerMillion,
} from '@aq/shared';
import { api } from '../lib/api';
import { formatPlaybookLabel, TRAILING_TP_TITLE } from '../lib/aiNative';
import { fmtInt, fmtLatency, fmtPriceUsd, fmtUsd, isNum } from '../lib/format';
import { plainText } from '../lib/plainText';
import { isPendingDecisionRecord } from '../lib/decisionPending';
import { ActionBadge, isOpenAction } from './DecisionAudit';
import { CoinIcon } from './CoinIcon';
import { Badge, Button, Modal, SegmentedControl, Spinner3, cn } from './ui';

type FilterKind = 'all' | 'trades' | 'wait' | 'skip' | 'error';
type DateRangeId = 'current' | '1d' | '3d' | '7d';

const PAGE_SIZE = 30;
const DAY_MS = 24 * 60 * 60_000;

const FILTER_TABS: Array<{ id: FilterKind; label: string }> = [
  { id: 'all', label: '全部周期' },
  { id: 'trades', label: '交易动作' },
  { id: 'wait', label: '观望等待' },
  { id: 'skip', label: '仅跳过' },
  { id: 'error', label: '异常/失败' },
];

const DATE_RANGES: Array<{ id: DateRangeId; label: string; days: number | null }> = [
  { id: 'current', label: '当前', days: null },
  { id: '1d', label: '1 天', days: 1 },
  { id: '3d', label: '3 天', days: 3 },
  { id: '7d', label: '7 天', days: 7 },
];

function isTradeAction(action: Decision['action']): boolean {
  return action !== 'wait' && action !== 'skip' && action !== 'hold';
}

function formatClock(iso: string): string {
  const formatted = fmtBeijingTime(iso, 'full');
  return formatted.length === 19 ? formatted.slice(5) : formatted;
}

export function DecisionArchiveModal({
  traderId,
  open,
  pricing = null,
  onClose,
}: {
  traderId: number;
  open: boolean;
  pricing?: TokenPricingPerMillion | null;
  onClose: () => void;
}) {
  const [records, setRecords] = useState<DecisionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKind>('all');
  const [dateRange, setDateRange] = useState<DateRangeId>('current');
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingMoreRef = useRef(false);
  const recordsRef = useRef<DecisionRecord[]>(records);
  recordsRef.current = records;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const activeTraderIdRef = useRef(traderId);
  activeTraderIdRef.current = traderId;
  const initialAbortRef = useRef<AbortController | null>(null);
  const moreAbortRef = useRef<AbortController | null>(null);

  // 切换 traderId 时重置档案状态与过滤条件并中止前一家的在途请求。
  useEffect(() => {
    initialAbortRef.current?.abort();
    moreAbortRef.current?.abort();
    loadingMoreRef.current = false;
    recordsRef.current = [];
    hasMoreRef.current = true;
    setRecords([]);
    setLoading(false);
    setLoadingMore(false);
    setHasMore(true);
    setError(null);
    setFilter('all');
    setDateRange('current');
    setQuery('');
    setExpandedId(null);
  }, [traderId]);

  const loadInitial = useCallback(async () => {
    initialAbortRef.current?.abort();
    moreAbortRef.current?.abort();
    loadingMoreRef.current = false;
    const controller = new AbortController();
    initialAbortRef.current = controller;
    const targetTraderId = traderId;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    try {
      const page = await api.traderDecisions(targetTraderId, {
        limit: PAGE_SIZE + 1,
        signal: controller.signal,
      });
      if (controller.signal.aborted || activeTraderIdRef.current !== targetTraderId) return;
      const more = page.length > PAGE_SIZE;
      const visible = page.slice(0, PAGE_SIZE).filter((row) => !isPendingDecisionRecord(row));
      recordsRef.current = visible;
      hasMoreRef.current = more;
      setRecords(visible);
      setHasMore(more);
    } catch (err) {
      if (controller.signal.aborted || (err as Error).name === 'AbortError') return;
      if (activeTraderIdRef.current !== targetTraderId) return;
      setError((err as Error).message || '读取历史决策失败');
    } finally {
      if (!controller.signal.aborted && activeTraderIdRef.current === targetTraderId) {
        setLoading(false);
      }
    }
  }, [traderId]);

  const loadMore = useCallback(async () => {
    const oldest = recordsRef.current[recordsRef.current.length - 1];
    if (!oldest || loadingMoreRef.current || !hasMoreRef.current) return;
    moreAbortRef.current?.abort();
    const controller = new AbortController();
    moreAbortRef.current = controller;
    const targetTraderId = traderId;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await api.traderDecisions(targetTraderId, {
        limit: PAGE_SIZE + 1,
        before: oldest.id,
        signal: controller.signal,
      });
      if (controller.signal.aborted || activeTraderIdRef.current !== targetTraderId) return;
      const more = page.length > PAGE_SIZE;
      const slice = page.slice(0, PAGE_SIZE);
      setRecords((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        const merged = [...prev];
        for (const row of slice) {
          if (!seen.has(row.id) && !isPendingDecisionRecord(row)) merged.push(row);
        }
        recordsRef.current = merged;
        return merged;
      });
      hasMoreRef.current = more;
      setHasMore(more);
    } catch (err) {
      if (controller.signal.aborted || (err as Error).name === 'AbortError') return;
      if (activeTraderIdRef.current !== targetTraderId) return;
      setError((err as Error).message || '加载更早记录失败');
    } finally {
      if (moreAbortRef.current === controller) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [traderId]);

  useEffect(() => {
    if (!open) {
      initialAbortRef.current?.abort();
      moreAbortRef.current?.abort();
      return;
    }
    void loadInitial();
    return () => {
      initialAbortRef.current?.abort();
      moreAbortRef.current?.abort();
    };
  }, [open, loadInitial]);

  // 触底自动翻页：滚到列表底部附近自动拉取下一批更早周期，不再需要手点按钮。
  useEffect(() => {
    if (!open || loading || !hasMore) return;
    const root = listRef.current;
    const target = sentinelRef.current;
    if (!root || !target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void loadMore();
        }
      },
      { root, rootMargin: '140px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [open, loading, hasMore, loadMore]);

  const cutoffMs = useMemo(() => {
    const def = DATE_RANGES.find((d) => d.id === dateRange);
    if (!def || def.days === null) return null;
    return Date.now() - def.days * DAY_MS;
  }, [dateRange]);

  const normalizedQuery = query.trim().toUpperCase();

  const dateScopedRecords = useMemo(() => {
    if (cutoffMs === null) return records;
    return records.filter((rec) => {
      const ts = Date.parse(rec.timestamp);
      return Number.isFinite(ts) ? ts >= cutoffMs : true;
    });
  }, [records, cutoffMs]);

  const filtered = useMemo(() => {
    return dateScopedRecords.filter((rec) => {
      const list = rec.decisions ?? [];
      if (filter === 'trades' && !list.some((d) => isTradeAction(d.action))) return false;
      if (filter === 'wait' && !list.some((d) => d.action === 'wait')) return false;
      if (filter === 'skip' && (list.length === 0 || !list.every((d) => d.action === 'skip'))) return false;
      if (filter === 'error' && rec.success && !rec.error) return false;
      if (normalizedQuery) {
        const symHit = list.some((d) => d.symbol.toUpperCase().includes(normalizedQuery));
        const cycleHit = `#${rec.cycleNumber}`.includes(normalizedQuery);
        const textHit = list.some((d) => (d.reasoning ?? '').toUpperCase().includes(normalizedQuery));
        if (!symHit && !cycleHit && !textHit) return false;
      }
      return true;
    });
  }, [dateScopedRecords, filter, normalizedQuery]);

  const stats = useMemo(() => {
    let tradeCycles = 0;
    let latencySum = 0;
    let latencyCnt = 0;
    let cacheSum = 0;
    let cacheCnt = 0;
    for (const r of dateScopedRecords) {
      if ((r.decisions ?? []).some((d) => isTradeAction(d.action))) tradeCycles += 1;
      if (r.aiLatencyMs > 0) {
        latencySum += r.aiLatencyMs;
        latencyCnt += 1;
      }
      if (r.cachedTokens != null && r.promptTokens != null && r.promptTokens > 0) {
        cacheSum += (r.cachedTokens / r.promptTokens) * 100;
        cacheCnt += 1;
      }
    }
    return {
      total: dateScopedRecords.length,
      tradeCycles,
      avgLatencyMs: latencyCnt > 0 ? Math.round(latencySum / latencyCnt) : 0,
      avgCachePct: cacheCnt > 0 ? Math.round(cacheSum / cacheCnt) : null,
    };
  }, [dateScopedRecords]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="决策档案与审计筛选"
      width="max-w-4xl"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-3 sm:p-4"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="hidden text-xs text-ink-lo sm:inline">
            向下滚动触底自动加载更早记录，点单轮「详情」可进入 16:9 完整审计视图。
          </span>
          <Button size="sm" variant="primary" className="ml-auto" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
        {/* 顶部统计 + 日期快选 + 搜索栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-base-700 bg-base-850 px-3 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-ink-lo">
            <span>
              已加载 <strong className="num text-ink-strong">{stats.total}</strong> 轮
            </span>
            <span>
              含交易动作 <strong className="num text-up">{stats.tradeCycles}</strong> 轮
            </span>
            {stats.avgLatencyMs > 0 && (
              <span>
                均耗时 <strong className="num text-accent">{fmtLatency(stats.avgLatencyMs)}</strong>
              </span>
            )}
            {stats.avgCachePct !== null && (
              <span>
                均缓存 <strong className="num text-up">{stats.avgCachePct}%</strong>
              </span>
            )}
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {/* 日期快选（默认当前 / 1天 / 3天 / 7天） */}
            <div
              role="group"
              aria-label="按日期范围筛选"
              className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md border border-base-700 bg-base-950 p-0.5"
            >
              <Calendar aria-hidden className="mx-1.5 h-3 w-3 shrink-0 text-ink-faint" />
              {DATE_RANGES.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  aria-pressed={dateRange === d.id}
                  onClick={() => setDateRange(d.id)}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium transition',
                    dateRange === d.id
                      ? 'border border-accent/45 bg-accent/15 text-accent'
                      : 'border border-transparent text-ink-lo hover:text-ink-hi',
                  )}
                >
                  {d.label}
                </button>
              ))}
            </div>

            {/* 独立弹性搜索框 */}
            <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-base-700 bg-base-950 px-2.5 transition focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20 sm:w-52 sm:flex-none">
              <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜币种 / 周期号 / 理由…"
                className="min-w-0 flex-1 bg-transparent text-xs text-ink-hi outline-none placeholder:text-ink-faint"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="清空搜索"
                  className="shrink-0 text-ink-faint hover:text-ink-hi"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 动作分类分段 */}
        <div className="flex shrink-0 items-center gap-2">
          <div className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <SegmentedControl
              size="xs"
              value={filter}
              onChange={setFilter}
              options={FILTER_TABS.map((t) => ({ value: t.id, label: t.label }))}
            />
          </div>
          <span className="shrink-0 whitespace-nowrap text-xs text-ink-lo">
            匹配 <span className="num font-semibold text-ink-hi">{filtered.length}</span> 条
          </span>
        </div>

        {/* 内容列表（触底自动加载） */}
        <div ref={listRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto overflow-x-hidden pr-1">
          {loading ? (
            <Spinner3 label="正在加载历史决策档案" />
          ) : error ? (
            <div className="rounded-lg border border-down/35 bg-down/10 px-3 py-2 text-xs text-down">
              {error}
            </div>
          ) : filtered.length === 0 ? (
            <div className="rounded-lg border border-base-700 bg-base-850/50 px-4 py-8 text-center text-xs text-ink-lo">
              <p>当前筛选条件下暂无匹配的决策记录（已扫描 {records.length} 轮）。</p>
              {hasMore && (
                <div className="mt-3 flex flex-col items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    busy={loadingMore}
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? '正在加载更早记录…' : `加载更早 ${PAGE_SIZE} 轮记录`}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            filtered.map((rec) => {
              const decisions = rec.decisions ?? [];
              const expanded = expandedId === rec.id;
              const cachePct =
                rec.cachedTokens != null && rec.promptTokens != null && rec.promptTokens > 0
                  ? Math.round((rec.cachedTokens / rec.promptTokens) * 100)
                  : null;
              const cycleCost =
                pricing && (rec.promptTokens != null || rec.completionTokens != null)
                  ? calculateTokenCost(
                      {
                        promptTokens: rec.promptTokens,
                        completionTokens: rec.completionTokens,
                        cachedTokens: rec.cachedTokens,
                        reasoningTokens: rec.reasoningTokens,
                      },
                      pricing,
                    )
                  : null;
              const highlightDecisions = decisions.filter((d) => d.action !== 'skip');
              const shownSummary = highlightDecisions.length > 0 ? highlightDecisions : decisions.slice(0, 3);

              return (
                <div
                  key={rec.id}
                  className={cn(
                    'min-w-0 overflow-hidden rounded-lg border transition-colors',
                    expanded
                      ? 'border-accent/45 bg-base-850'
                      : 'border-base-700 bg-base-850/70 hover:border-base-600 hover:bg-base-850',
                  )}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-2.5 py-2 sm:px-3">
                    <button
                      type="button"
                      onClick={() => setExpandedId(expanded ? null : rec.id)}
                      className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-left sm:gap-2"
                    >
                      {expanded ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                      )}
                      <span className="num shrink-0 rounded border border-accent/35 bg-accent/12 px-1.5 py-0.5 text-xs font-semibold text-accent">
                        #{rec.cycleNumber}
                      </span>
                      <span className="num shrink-0 text-xs text-ink-mid">{formatClock(rec.timestamp)}</span>
                      {!rec.success && (
                        <Badge tone="down" className="gap-1">
                          <TriangleAlert className="h-3 w-3" />
                          异常
                        </Badge>
                      )}
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {shownSummary.map((d, idx) => (
                          <span
                            key={`${d.symbol}-${idx}`}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-base-700 bg-base-900 px-1.5 py-0.5"
                          >
                            <CoinIcon symbol={d.symbol} className="h-3.5 w-3.5 text-[8px]" />
                            <span className="font-mono text-xs font-semibold text-ink-strong">
                              {d.symbol.replace(/USDT$/i, '')}
                            </span>
                            <ActionBadge action={d.action} reasoning={d.reasoning} className="px-1 py-0 text-[10px]" />
                          </span>
                        ))}
                        {decisions.length > shownSummary.length && (
                          <span className="text-[11px] text-ink-faint">
                            +{decisions.length - shownSummary.length} 跳过
                          </span>
                        )}
                      </div>
                    </button>

                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                      {cycleCost && pricing && (
                        <span
                          className="num shrink-0 cursor-help rounded border border-warn/30 bg-warn/12 px-1.5 py-0.5 font-medium text-warn"
                          data-aq-tip={formatCycleCostTooltip(cycleCost, pricing)}
                        >
                          {pricing.free ? '免费' : fmtTokenCostUsd(cycleCost.totalCostUsd, { approx: true })}
                        </span>
                      )}
                      {cachePct !== null && (
                        <span className={cn('num shrink-0 font-medium', cachePct >= 50 ? 'text-up' : 'text-warn')}>
                          缓存 {cachePct}%
                        </span>
                      )}
                      {rec.aiTtftMs != null && rec.aiTtftMs > 0 && (
                        <span
                          className="num shrink-0 text-accent"
                          title="LLM 平均首字延迟（TTFT，多轮取均值）"
                        >
                          首字 {fmtLatency(rec.aiTtftMs)}
                        </span>
                      )}
                      {rec.aiLatencyMs > 0 && (
                        <span className="num shrink-0 text-ink-lo">{fmtLatency(rec.aiLatencyMs)}</span>
                      )}
                      <Link
                        to={`/traders/${traderId}/decisions/${rec.id}`}
                        onClick={onClose}
                        className="btn btn-ghost btn-xs shrink-0"
                        title="打开本轮完整决策审计详情页"
                      >
                        详情
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                    </div>
                  </div>

                  {expanded && (
                    <div className="min-w-0 space-y-2 border-t border-base-700 bg-base-900/55 px-3 py-2.5 text-xs">
                      {rec.error && (
                        <p className="break-words rounded border border-down/35 bg-down/10 px-2.5 py-1.5 text-down">
                          {rec.error}
                        </p>
                      )}
                      {decisions.map((d, idx) => (
                        <div
                          key={`${d.symbol}-${idx}`}
                          className="min-w-0 rounded-md border border-base-750 bg-base-900 px-3 py-2"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <CoinIcon symbol={d.symbol} className="h-4 w-4 text-[9px]" />
                            <span className="font-mono font-semibold text-ink-strong">{d.symbol}</span>
                            {d.confidence != null && (() => {
                              const pct =
                                d.confidence > 0 && d.confidence <= 1
                                  ? Math.round(d.confidence * 100)
                                  : Math.round(d.confidence);
                              return (
                                <span className="num text-[11px] font-medium text-accent">置信度 {pct}%</span>
                              );
                            })()}
                            {(() => {
                              const pb = formatPlaybookLabel(d.playbook);
                              if (!pb) return null;
                              return (
                                <span
                                  className="rounded border border-violet-400/35 bg-violet-500/12 px-1 py-px text-[10px] font-medium leading-tight text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:bg-violet-500/10 [[data-skin='light']_&]:text-violet-800"
                                  title={`策略剧本：${pb}`}
                                >
                                  {pb}
                                </span>
                              );
                            })()}
                            {isOpenAction(d.action) && (
                              <span
                                className="num break-words text-[11px] text-ink-mid"
                                title={
                                  isNum(d.positionSizeUsd) && d.positionSizeUsd > 0
                                    ? `名义价值 ${fmtUsd(d.positionSizeUsd, 2)}`
                                    : undefined
                                }
                              >
                                {isNum(d.positionSizeUsd) && d.positionSizeUsd > 0 && isNum(d.leverage) && d.leverage > 0
                                  ? `保证金 ${fmtUsd(d.positionSizeUsd / d.leverage, 2)}`
                                  : `名义 ${fmtUsd(d.positionSizeUsd, 2)}`}
                                {isNum(d.stopLoss) && d.stopLoss > 0 ? ` · 止损 ${fmtPriceUsd(d.stopLoss)}` : ''}
                                {isNum(d.takeProfit) && d.takeProfit > 0 ? (
                                  ` · 止盈 ${fmtPriceUsd(d.takeProfit)}`
                                ) : (
                                  <span className="cursor-help text-ink-lo" title={TRAILING_TP_TITLE}>
                                    {' · 止盈 追踪'}
                                  </span>
                                )}
                                {d.leverage > 0 ? ` · 杠杆 ${d.leverage}x` : ''}
                              </span>
                            )}
                            <ActionBadge action={d.action} reasoning={d.reasoning} className="ml-auto shrink-0" />
                          </div>
                          {d.reasoning && (
                            <p className="mt-1.5 break-words leading-relaxed text-ink-mid">{plainText(d.reasoning)}</p>
                          )}
                        </div>
                      ))}
                      {rec.promptTokens != null && (
                        <div className="num text-[11px] text-ink-lo">
                          Token 用量：输入 {fmtInt(rec.promptTokens)} · 输出 {fmtInt(rec.completionTokens ?? 0)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}

          {/* 触底自动加载哨兵 */}
          <div ref={sentinelRef} aria-hidden className="h-2 w-full" />
          {loadingMore && (
            <div className="flex items-center justify-center gap-1.5 py-2 text-xs text-ink-faint">
              <LoaderCircle aria-hidden className="h-3.5 w-3.5 animate-spin" />
              正在自动加载更早周期…
            </div>
          )}
          {!loading && !loadingMore && hasMore && filtered.length > 0 && filtered.length < 10 && (
            <div className="flex justify-center py-2">
              <Button size="sm" variant="ghost" onClick={() => void loadMore()}>
                加载更早 {PAGE_SIZE} 轮记录
              </Button>
            </div>
          )}
          {!loading && !hasMore && records.length > 0 && (
            <p className="py-1 text-center text-[11px] text-ink-faint">已加载全部历史周期</p>
          )}
        </div>
      </div>
    </Modal>
  );
}
