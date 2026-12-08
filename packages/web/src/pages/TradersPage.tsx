import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import {
  Activity,
  ArrowUpRight,
  CircleStop,
  GripVertical,
  Layers,
  Loader2,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { usesManagedRiskProfile, type EquitySnapshot, type TraderStatus } from '@aq/shared';
import { api, extractStartConflict, type StartConflict, type TraderRow } from '../lib/api';
import { isPaperView } from '../lib/glossary';
import { resolveTraderModelDisplay } from '../lib/traderModelDisplay';
import {
  applyTraderOrder,
  moveTraderIdByStep,
  normalizeTraderOrder,
  readCachedTraderOrder,
  reorderTraderIds,
  sameIdOrder,
  wouldReorderVisible,
  writeCachedTraderOrder,
  type DropPosition,
} from '../lib/traderOrder';
import { buildSparklineGeometry, extractSparklineSeries } from '../lib/sparkline';
import { useApp, useEvents } from '../lib/store';
import { useSummaries, type TraderSummary } from '../lib/summaries';
import { attributedEquityOf, fleetTotals, isLedgerSuspect, kpiTradersOf, realizedPnlOf } from '../lib/fleetTotals';
import { pairEquityByTrader } from '../lib/equityPairing';
import { useDocumentTitle, usePolled } from '../lib/hooks';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  Modal,
  SegmentedControl,
  Spinner3,
  TextInput,
  cn,
} from '../components/ui';
import { TraderStatusBadge } from '../components/Badges';
import { ConfirmStopTrader } from '../components/ConfirmStopTrader';
import { StartConflictModal } from '../components/StartConflictModal';
import { ModeBadge } from '../components/Badges';
import { ManagedRiskBadge } from '../components/ManagedRiskProfileControl';
import { TraderAvatar } from '../components/TraderAvatar';
import { ExchangeAccountChip, accountOf } from '../components/ExchangeAccountChip';
import { NewTraderModal } from '../components/TraderModals';
import { TraderConfigModal } from '../components/TraderConfigModal';
import { NET_PNL_FORMULA, PnlBreakdown, pnlFormulaText, statsCosts, type PnlCosts } from '../components/PnlBreakdown';
import {
  fmtDrawdownPercent,
  fmtDuration,
  fmtInt,
  fmtPercent,
  fmtProfitFactor,
  fmtUsd,
  fmtUsdSigned,
  pnlColor,
  timeAgo,
} from '../lib/format';
import { MoneyBadge } from './overviewParts';

/** 控制台单页最大渲染行数，避免超多机器人拖慢首屏。 */
const MAX_ROWS = 100;

/** 乐观「启动中」状态的最长兜底时长（30 秒），防止后端静默回落时按钮永久卡死。 */
const OPTIMISTIC_START_TIMEOUT_MS = 30_000;

type TradersFilter = 'all' | 'running' | 'stopped' | 'live' | 'paper';
type PendingAction = { kind: 'stop' | 'delete'; trader: TraderRow } | null;
type DragIndicator = { draggedId: number; targetId: number; position: DropPosition };

const NON_DRAG_ROW_SELECTOR =
  'a, button, input, select, textarea, [role="button"], [role="menuitem"], [data-aq-tip], [data-no-drag]';

/**
 * 机器人管理页（实盘与模拟盘统一视图）。
 *
 * - 顶部 4 栏 KPI：账户总权益 / 持仓浮盈 / 已实现净盈亏 / 运行中机器人；
 * - 快捷筛选胶囊：全部 / 运行中 / 已停止 / 实盘 / 模拟盘 + 名称检索；
 * - 桌面端（md+）：高密度可扫描数据表（点击行直达详情）；移动端（< md）：触控友好卡片列表；
 * - 「启动」点击立即发起预检并乐观切「启动中」；「停止」复用共享 `ConfirmStopTrader`。
 */
export function TradersPage() {
  useDocumentTitle('机器人');
  const navigate = useNavigate();
  const system = useApp((s) => s.system);
  const defaultAiModelId = useApp((s) => s.catalog?.defaultAiModelId ?? null);
  const catalogTraderOrder = useApp((s) => s.catalog?.traderOrder);
  const storeTraders = useApp((s) => s.traders);
  const setTraders = useApp((s) => s.setTraders);
  const setCatalogTraderOrder = useApp((s) => s.setCatalogTraderOrder);
  const refreshSystem = useApp((s) => s.refreshSystem);
  const socketOpen = useEvents((s) => s.status) === 'open';
  const liveByTrader = useEvents((s) => s.byTrader);

  const tradersQuery = usePolled((signal) => api.traders(signal), {
    intervalMs: socketOpen ? 8000 : 4000,
  });
  const traders = useMemo(
    () => tradersQuery.data ?? storeTraders,
    [tradersQuery.data, storeTraders],
  );
  const reloadTraders = tradersQuery.reload;

  const exchangeAccountsQuery = usePolled((signal) => api.exchangeAccounts(signal), { intervalMs: 20_000 });
  const modelsQuery = usePolled((signal) => api.aiModels(signal), { intervalMs: 60_000 });

  const statsMap = useSummaries((s) => s.stats);
  const summaryErrors = useSummaries((s) => s.errors);
  const cachedEquityByTrader = useSummaries((s) => s.equityByTrader);
  const putEquityBatch = useSummaries((s) => s.putEquityBatch);
  const refreshMany = useSummaries((s) => s.refreshMany);

  const equityQuery = usePolled<Record<number, EquitySnapshot[]>>(
    async (signal) => {
      const ids = traders.map((t) => t.id);
      const settled = await Promise.allSettled(
        ids.map(async (id) => ({ id, rows: await api.traderEquity(id, 120, signal) })),
      );
      const pairs: Array<{ id: number; rows: EquitySnapshot[] }> = [];
      for (const item of settled) {
        if (item.status === 'fulfilled') pairs.push(item.value);
      }
      const paired = pairEquityByTrader(pairs);
      putEquityBatch(paired);
      return paired;
    },
    { intervalMs: 60_000, enabled: traders.length > 0, deps: [traders.map((t) => t.id).join(',')] },
  );
  const equitySnapshots = useMemo<Record<number, EquitySnapshot[]>>(() => {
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

  const [newOpen, setNewOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<TraderRow | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [startConflict, setStartConflict] = useState<{ trader: TraderRow; conflict: StartConflict } | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [optimisticStarting, setOptimisticStarting] = useState<
    ReadonlyMap<number, { startedAt: number; sawStarting: boolean }>
  >(() => new Map());
  const [actionError, setActionError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TradersFilter>('all');
  const [search, setSearch] = useState('');
  const [orderIds, setOrderIds] = useState<number[]>(() =>
    catalogTraderOrder && catalogTraderOrder.length > 0
      ? normalizeTraderOrder(catalogTraderOrder)
      : readCachedTraderOrder(),
  );
  const [dragState, setDragState] = useState<DragIndicator | null>(null);
  const desktopBodyRef = useRef<HTMLTableSectionElement | null>(null);
  const mobileListRef = useRef<HTMLDivElement | null>(null);
  const localOrderDirtyRef = useRef(false);
  const saveOrderSeqRef = useRef(0);
  const suppressRowClickUntilRef = useRef(0);
  const cancelDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (localOrderDirtyRef.current || !catalogTraderOrder) return;
    const normalized = normalizeTraderOrder(catalogTraderOrder);
    if (normalized.length > 0) {
      setOrderIds((prev) => (sameIdOrder(prev, normalized) ? prev : normalized));
      writeCachedTraderOrder(normalized);
    }
  }, [catalogTraderOrder]);

  useEffect(() => () => {
    cancelDragRef.current?.();
  }, []);

  const commitOrder = useCallback(
    (nextIds: number[]) => {
      const normalized = normalizeTraderOrder(nextIds);
      localOrderDirtyRef.current = true;
      setOrderIds(normalized);
      writeCachedTraderOrder(normalized);
      setCatalogTraderOrder(normalized);
      const seq = ++saveOrderSeqRef.current;
      void api.saveTraderOrder(normalized).catch((err) => {
        if (saveOrderSeqRef.current === seq) {
          setActionError(`保存列表排序失败：${(err as Error).message}`);
        }
      });
    },
    [setCatalogTraderOrder],
  );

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
    }, socketOpen ? 10_000 : 5000);
    return () => window.clearInterval(timer);
  }, [traderIds, refreshMany, socketOpen]);

  const runPending = async () => {
    if (!pending) return;
    const { kind, trader } = pending;
    setBusyId(trader.id);
    setActionError(null);
    try {
      if (kind === 'stop') await api.stopTrader(trader.id);
      else await api.deleteTrader(trader.id);
      tradersQuery.reload();
      refreshSystem();
      setPending(null);
    } catch (err) {
      setActionError((err as Error).message);
      setPending(null);
    } finally {
      setBusyId(null);
    }
  };

  /** 点击「启动」立即启动（无确认弹窗），同钱包冲突/旧机遗留仓位自动弹引导窗。 */
  const startNow = async (trader: TraderRow, options?: { handoffPositions?: boolean }) => {
    if (optimisticStarting.has(trader.id)) return;
    setOptimisticStarting((prev) => {
      const next = new Map(prev);
      next.set(trader.id, { startedAt: Date.now(), sawStarting: false });
      return next;
    });
    setBusyId(trader.id);
    setActionError(null);
    const clearOptimistic = () =>
      setOptimisticStarting((prev) => {
        if (!prev.has(trader.id)) return prev;
        const next = new Map(prev);
        next.delete(trader.id);
        return next;
      });
    try {
      const result = await api.startTrader(trader.id, options);
      const blocking = (result.preflight ?? []).filter((check) => !check.ok && check.blocking);
      if (!result.ok || blocking.length > 0) {
        clearOptimistic();
        setActionError(
          `「${trader.name}」未通过预检：` +
            (blocking.map((check) => check.name).join('、') || result.error || '启动被拒绝。'),
        );
      }
      reloadTraders();
      refreshSystem();
    } catch (err) {
      clearOptimistic();
      const conflict = extractStartConflict(err);
      if (conflict) {
        setConflictError(null);
        setStartConflict({ trader, conflict });
      } else {
        setActionError((err as Error).message);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleStopPeerAndStart = async (peerTraderId: number) => {
    if (!startConflict || conflictBusy) return;
    const target = startConflict.trader;
    setConflictBusy(true);
    setConflictError(null);
    try {
      await api.stopTrader(peerTraderId);
      const result = await api.startTrader(target.id);
      const blocking = (result.preflight ?? []).filter((check) => !check.ok && check.blocking);
      if (!result.ok || blocking.length > 0) {
        setConflictError(
          `「${target.name}」未通过预检：` +
            (blocking.map((check) => check.name).join('、') || result.error || '启动被拒绝。'),
        );
      } else {
        setStartConflict(null);
        setOptimisticStarting((prev) => {
          const next = new Map(prev);
          next.set(target.id, { startedAt: Date.now(), sawStarting: false });
          return next;
        });
      }
      reloadTraders();
      refreshSystem();
    } catch (err) {
      const nextConflict = extractStartConflict(err);
      if (nextConflict) {
        setStartConflict({ trader: target, conflict: nextConflict });
        reloadTraders();
        refreshSystem();
      } else {
        setConflictError((err as Error).message);
      }
    } finally {
      setConflictBusy(false);
    }
  };

  const handleConfirmHandoff = async () => {
    if (!startConflict || conflictBusy) return;
    const target = startConflict.trader;
    setConflictBusy(true);
    setConflictError(null);
    try {
      const result = await api.startTrader(target.id, { handoffPositions: true });
      const blocking = (result.preflight ?? []).filter((check) => !check.ok && check.blocking);
      if (!result.ok || blocking.length > 0) {
        setConflictError(
          `「${target.name}」未通过预检：` +
            (blocking.map((check) => check.name).join('、') || result.error || '启动被拒绝。'),
        );
      } else {
        setStartConflict(null);
        setOptimisticStarting((prev) => {
          const next = new Map(prev);
          next.set(target.id, { startedAt: Date.now(), sawStarting: false });
          return next;
        });
      }
      reloadTraders();
      refreshSystem();
    } catch (err) {
      const nextConflict = extractStartConflict(err);
      if (nextConflict) {
        setStartConflict({ trader: target, conflict: nextConflict });
      } else {
        setConflictError((err as Error).message);
      }
    } finally {
      setConflictBusy(false);
    }
  };

  const hasOptimisticStarting = optimisticStarting.size > 0;
  useEffect(() => {
    if (!hasOptimisticStarting) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void reloadTraders();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasOptimisticStarting, reloadTraders]);

  useEffect(() => {
    if (optimisticStarting.size === 0) return;
    const now = Date.now();
    setOptimisticStarting((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [id, entry] of prev) {
        const row = traders.find((t) => t.id === id);
        if (!row) {
          next.delete(id);
          changed = true;
          continue;
        }
        const liveStatus = liveByTrader[id]?.status;
        const effectiveStatus: TraderStatus = liveStatus ?? row.status;
        if (effectiveStatus === 'starting' && !entry.sawStarting) {
          next.set(id, { ...entry, sawStarting: true });
          changed = true;
          continue;
        }
        const timedOut = now - entry.startedAt >= OPTIMISTIC_START_TIMEOUT_MS;
        const fellBackStopped = entry.sawStarting && effectiveStatus === 'stopped';
        if (
          row.isRunning ||
          effectiveStatus === 'running' ||
          effectiveStatus === 'error' ||
          effectiveStatus === 'safe_mode' ||
          fellBackStopped ||
          timedOut
        ) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    let soonestRemaining = Number.POSITIVE_INFINITY;
    for (const entry of optimisticStarting.values()) {
      const remaining = entry.startedAt + OPTIMISTIC_START_TIMEOUT_MS - now;
      if (remaining < soonestRemaining) soonestRemaining = remaining;
    }
    if (!Number.isFinite(soonestRemaining)) return;
    const timer = window.setTimeout(
      () => {
        const cutoff = Date.now() - OPTIMISTIC_START_TIMEOUT_MS;
        setOptimisticStarting((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const [id, entry] of prev) {
            if (entry.startedAt <= cutoff) {
              next.delete(id);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      Math.max(50, soonestRemaining),
    );
    return () => window.clearTimeout(timer);
  }, [traders, liveByTrader, optimisticStarting]);

  const dryRunById: Record<number, boolean> = Object.fromEntries(
    traders.map((t) => [
      t.id,
      isPaperView({
        runtimeDryRun: statsMap[t.id]?.dryRun,
        persistedDryRun: t.dryRun,
        processDryRun: system?.dryRun,
      }),
    ]),
  );

  const fleetTotal = fleetTotals({
    traders,
    stats: statsMap,
    snapshots: equitySnapshots,
    dryRun: dryRunById,
  });
  const totalEquity = fleetTotal.accountEquityFleet;
  const paperOnlyFleet = fleetTotal.accounts.length === 0 && fleetTotal.paper.traderCount > 0;
  const staleAccounts = fleetTotal.accounts.filter((a) => a.accountEquityStale);
  const dryRunOf = (id: number): boolean | null | undefined => dryRunById[id];
  // Card 1/2/3 与 OverviewPage 统一遵循「实盘优先、不混入模拟盘」契约，仅纯模拟盘舰队时展示模拟盘汇总。
  const kpiTraders = useMemo(
    () => kpiTradersOf(traders, paperOnlyFleet, dryRunById),
    [traders, paperOnlyFleet, dryRunById],
  );
  const kpiTraderIds = useMemo(() => new Set(kpiTraders.map((t) => t.id)), [kpiTraders]);

  const equityOf = (trader: TraderRow, stats: TraderSummary): number =>
    attributedEquityOf(trader, stats, dryRunOf(trader.id));

  const calibratedOf = (
    trader: TraderRow,
    stats: TraderSummary,
  ): { realizedPnl: number; returnPercent: number } => {
    const realizedPnl = realizedPnlOf(trader, stats, dryRunOf(trader.id));
    const returnPercent =
      trader.initialEquity > 0 ? (realizedPnl / trader.initialEquity) * 100 : 0;
    return { realizedPnl, returnPercent };
  };

  const totalRealized = traders.reduce(
    (sum, trader) => {
      if (!kpiTraderIds.has(trader.id)) return sum;
      const s = statsMap[trader.id];
      return sum + (s ? calibratedOf(trader, s).realizedPnl : 0);
    },
    0,
  );
  const totalUnrealized = traders.reduce(
    (sum, trader) => (kpiTraderIds.has(trader.id) ? sum + (statsMap[trader.id]?.unrealizedPnl ?? 0) : sum),
    0,
  );
  const openPositions = traders.reduce(
    (sum, trader) => (kpiTraderIds.has(trader.id) ? sum + (statsMap[trader.id]?.openPositions ?? 0) : sum),
    0,
  );

  // 若 KPI 子集中存在已按交易所成交流水校准的实盘机器人，本地账本的毛利/手续费与主数不再齐平，不展示矛盾拆分。
  const hasCalibratedKpi = kpiTraders.some(
    (trader) => Boolean(statsMap[trader.id]) && isLedgerSuspect(trader.ledger, dryRunOf(trader.id)),
  );
  const fleet = traders.reduce<{ costs: PnlCosts; known: boolean }>(
    (acc, trader) => {
      if (!kpiTraderIds.has(trader.id)) return acc;
      const stats = statsMap[trader.id];
      if (!stats) return acc;
      const row = statsCosts(stats);
      const net = calibratedOf(trader, stats).realizedPnl;
      return {
        known: true,
        costs: {
          gross: acc.costs.gross + row.gross,
          fees: acc.costs.fees + row.fees,
          funding: acc.costs.funding + row.funding,
          net: acc.costs.net + net,
        },
      };
    },
    { costs: { gross: 0, fees: 0, funding: 0, net: 0 }, known: false },
  );

  const isTraderLiveRunning = (trader: TraderRow): boolean => {
    const live = liveByTrader[trader.id];
    return live?.status !== null && live?.status !== undefined
      ? live.status === 'running' || live.status === 'safe_mode'
      : trader.isRunning;
  };

  const runningCount = traders.filter(isTraderLiveRunning).length;
  const stoppedCount = Math.max(0, traders.length - runningCount);
  const liveCount = traders.filter((t) => !dryRunById[t.id]).length;
  const paperCount = traders.filter((t) => Boolean(dryRunById[t.id])).length;

  const orderedTraders = useMemo(
    () => applyTraderOrder(traders, orderIds),
    [traders, orderIds],
  );

  const filteredTraders = useMemo(() => {
    const checkRunning = (trader: TraderRow): boolean => {
      const live = liveByTrader[trader.id];
      return live?.status !== null && live?.status !== undefined
        ? live.status === 'running' || live.status === 'safe_mode'
        : trader.isRunning;
    };
    const term = search.trim().toLowerCase();
    return orderedTraders.filter((t) => {
      if (filter === 'running' && !checkRunning(t)) return false;
      if (filter === 'stopped' && checkRunning(t)) return false;
      if (filter === 'live' && dryRunById[t.id]) return false;
      if (filter === 'paper' && !dryRunById[t.id]) return false;
      if (!term) return true;
      const acc = accountOf(exchangeAccountsQuery.data, t.exchangeAccountId);
      const modelInfo = resolveTraderModelDisplay(t, modelsQuery.data, defaultAiModelId);
      return (
        t.name.toLowerCase().includes(term) ||
        modelInfo.searchText.includes(term) ||
        (acc?.label.toLowerCase().includes(term) ?? false) ||
        (acc?.exchange.toLowerCase().includes(term) ?? false)
      );
    });
  }, [orderedTraders, filter, search, liveByTrader, dryRunById, exchangeAccountsQuery.data, modelsQuery.data, defaultAiModelId]);

  const shown = filteredTraders.slice(0, MAX_ROWS);
  const visibleIds = useMemo(() => shown.map((t) => t.id), [shown]);
  const fullOrderedIdsRef = useRef<number[]>([]);
  const visibleIdsRef = useRef<number[]>([]);
  fullOrderedIdsRef.current = orderedTraders.map((t) => t.id);
  visibleIdsRef.current = visibleIds;

  const startDrag = useCallback(
    (
      e: ReactPointerEvent<HTMLElement>,
      draggedId: number,
      surface: 'desktop' | 'mobile',
      fromHandle: boolean,
    ) => {
      if (visibleIdsRef.current.length <= 1) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!fromHandle) {
        if (e.pointerType !== 'mouse') return;
        const target = e.target as HTMLElement | null;
        if (target?.closest(NON_DRAG_ROW_SELECTOR)) return;
      } else {
        e.stopPropagation();
        if (e.pointerType === 'mouse') e.preventDefault();
      }

      cancelDragRef.current?.();

      const pointerId = e.pointerId;
      const startY = e.clientY;
      const threshold = fromHandle ? 3 : 6;
      let active = false;
      let currentTargetId = draggedId;
      let currentPosition: DropPosition = 'before';
      let savedUserSelect = '';
      let savedCursor = '';

      const resolveDropTarget = (clientY: number): { targetId: number; position: DropPosition } | null => {
        const container = surface === 'desktop' ? desktopBodyRef.current : mobileListRef.current;
        if (!container) return null;
        const nodes = container.querySelectorAll<HTMLElement>('[data-trader-row-id]');
        if (nodes.length === 0) return null;

        let firstId: number | null = null;
        let lastId: number | null = null;
        for (const node of nodes) {
          const id = Number(node.dataset.traderRowId);
          if (!Number.isInteger(id) || id <= 0) continue;
          if (firstId === null) firstId = id;
          lastId = id;
          const rect = node.getBoundingClientRect();
          if (clientY <= rect.bottom) {
            return {
              targetId: id,
              position: clientY < rect.top + rect.height / 2 ? 'before' : 'after',
            };
          }
        }
        if (lastId !== null) return { targetId: lastId, position: 'after' };
        return firstId !== null ? { targetId: firstId, position: 'before' } : null;
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown);
        if (active) {
          document.body.style.userSelect = savedUserSelect;
          document.body.style.cursor = savedCursor;
        }
        setDragState(null);
        cancelDragRef.current = null;
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active) {
          if (Math.abs(ev.clientY - startY) < threshold) return;
          active = true;
          savedUserSelect = document.body.style.userSelect;
          savedCursor = document.body.style.cursor;
          document.body.style.userSelect = 'none';
          document.body.style.cursor = 'grabbing';
          window.getSelection()?.removeAllRanges();
        }
        if (ev.cancelable) ev.preventDefault();

        const scrollHost = document.getElementById('main-scroll');
        if (scrollHost) {
          const hostRect = scrollHost.getBoundingClientRect();
          if (ev.clientY < hostRect.top + 44) scrollHost.scrollTop -= 12;
          else if (ev.clientY > hostRect.bottom - 44) scrollHost.scrollTop += 12;
        }

        const hit = resolveDropTarget(ev.clientY);
        if (!hit) return;
        if (hit.targetId !== currentTargetId || hit.position !== currentPosition) {
          currentTargetId = hit.targetId;
          currentPosition = hit.position;
          setDragState({ draggedId, targetId: currentTargetId, position: currentPosition });
        } else {
          setDragState((prev) =>
            prev ? prev : { draggedId, targetId: currentTargetId, position: currentPosition },
          );
        }
      };

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const wasActive = active;
        const dropTargetId = currentTargetId;
        const dropPosition = currentPosition;
        cleanup();
        if (!wasActive) return;
        suppressRowClickUntilRef.current = Date.now() + 300;
        const fullIds = fullOrderedIdsRef.current;
        const nextIds = reorderTraderIds(fullIds, draggedId, dropTargetId, dropPosition);
        if (!sameIdOrder(fullIds, nextIds)) {
          commitOrder(nextIds);
        }
      };

      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') cleanup();
      };

      cancelDragRef.current = cleanup;
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown);
    },
    [commitOrder],
  );

  const handleHandleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, traderId: number) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      e.stopPropagation();
      const fullIds = fullOrderedIdsRef.current;
      const nextIds = moveTraderIdByStep(
        fullIds,
        visibleIdsRef.current,
        traderId,
        e.key === 'ArrowUp' ? -1 : 1,
      );
      if (!sameIdOrder(fullIds, nextIds)) {
        commitOrder(nextIds);
      }
    },
    [commitOrder],
  );

  const fleetEquityTooltip = paperOnlyFleet
    ? '当前仅有模拟盘机器人：此处为各模拟盘本地模拟权益之和（与真实钱包无关）。'
    : staleAccounts.length > 0
      ? `账户 ${staleAccounts.map((a) => `#${a.exchangeAccountId}`).join('、')} 下所有机器人当前均已停止，此处展示停机前的最近一次权益快照。`
      : '按实盘交易所账户合计的权益：同一账户下的多个机器人共用同一个钱包，只算一次；模拟盘不混入。每台机器人的「归属权益」是它自己的贡献。';

  return (
    <div className="page-pad flex w-full flex-col gap-4">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className="truncate text-xl font-semibold tracking-tight text-ink-hi">机器人管理</h1>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={() => setNewOpen(true)}>
            <Plus aria-hidden className="h-3.5 w-3.5" />
            新建机器人
          </Button>
        </div>
        <p className="w-full text-xs text-ink-lo">
          统一监控实盘与模拟盘自动化实例，实时校准账户权益、持仓浮盈与净已实现盈亏。
        </p>
      </div>

      {/* 顶部 4 卡 KPI 栏 */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
        <div className="rounded-lg border border-base-700 bg-base-900 px-3 py-2.5 shadow-panel sm:px-4 sm:py-3">
          <div className="flex items-center justify-between gap-2 text-xs text-ink-lo">
            <span className="cursor-help" data-aq-tip={fleetEquityTooltip}>
              账户总权益
            </span>
            <Wallet aria-hidden className="h-3.5 w-3.5 text-accent" />
          </div>
          <div className="num mt-1.5 truncate text-lg font-bold tracking-tight text-ink-strong sm:text-2xl">
            {fmtUsd(paperOnlyFleet ? fleetTotal.paper.equity : totalEquity, 2)}
          </div>
          <div className="num mt-1 truncate text-xs text-ink-faint">
            {paperOnlyFleet
              ? `模拟口径 · ${fmtInt(fleetTotal.paper.traderCount)} 台`
              : staleAccounts.length > 0
                ? `已停机末次快照 · ${staleAccounts.length} 个账户`
                : `按账户去重 · ${fmtInt(fleetTotal.accounts.length)} 个账户`}
          </div>
        </div>

        <div className="rounded-lg border border-base-700 bg-base-900 px-3 py-2.5 shadow-panel sm:px-4 sm:py-3">
          <div className="flex items-center justify-between gap-2 text-xs text-ink-lo">
            <span>持仓浮盈</span>
            <Layers
              aria-hidden
              className={cn(
                'h-3.5 w-3.5',
                totalUnrealized > 0 ? 'text-up' : totalUnrealized < 0 ? 'text-down' : 'text-ink-faint',
              )}
            />
          </div>
          <div
            className={cn(
              'num mt-1.5 truncate text-lg font-bold tracking-tight sm:text-2xl',
              totalUnrealized > 0 ? 'text-up' : totalUnrealized < 0 ? 'text-down' : 'text-ink-strong',
            )}
          >
            {fmtUsdSigned(totalUnrealized, 2)}
          </div>
          <div className="num mt-1 truncate text-xs text-ink-faint">
            当前持仓 {fmtInt(openPositions)} 笔未平仓合约
          </div>
        </div>

        <div className="rounded-lg border border-base-700 bg-base-900 px-3 py-2.5 shadow-panel sm:px-4 sm:py-3">
          <div className="flex items-center justify-between gap-2 text-xs text-ink-lo">
            <span
              className="cursor-help"
              data-aq-tip={
                paperOnlyFleet
                  ? `${NET_PNL_FORMULA}。此处为所有模拟盘已平仓成交的净盈亏合计。`
                  : `${NET_PNL_FORMULA}。此处仅汇总实盘机器人已平仓成交的净盈亏（模拟盘不混入）。`
              }
            >
              已实现净盈亏
            </span>
            <TrendingUp
              aria-hidden
              className={cn(
                'h-3.5 w-3.5',
                totalRealized > 0 ? 'text-up' : totalRealized < 0 ? 'text-down' : 'text-ink-faint',
              )}
            />
          </div>
          <div
            className={cn(
              'num mt-1.5 truncate text-lg font-bold tracking-tight sm:text-2xl',
              totalRealized > 0 ? 'text-up' : totalRealized < 0 ? 'text-down' : 'text-ink-strong',
            )}
          >
            {fmtUsdSigned(totalRealized, 2)}
          </div>
          <div className="mt-1 truncate text-xs text-ink-faint">
            {hasCalibratedKpi ? (
              <span title="部分实盘机器人直接采信交易所成交流水净额，不再展示未经校准的毛利与费用拆分">
                按交易所实际成交计 · 暂不拆分明细
              </span>
            ) : fleet.known ? (
              <>
                <span
                  className="num inline-block max-w-full cursor-help truncate sm:hidden"
                  data-aq-tip={pnlFormulaText(fleet.costs)}
                  aria-label={pnlFormulaText(fleet.costs)}
                >
                  毛 {fmtUsdSigned(fleet.costs.gross, 2)} · 费 {fmtUsd(fleet.costs.fees, 2)}
                </span>
                <span className="hidden sm:inline">
                  <PnlBreakdown costs={fleet.costs} />
                </span>
              </>
            ) : paperOnlyFleet ? (
              '模拟盘已实现净盈亏合计'
            ) : (
              '实盘机器人已实现净盈亏合计'
            )}
          </div>
        </div>

        <div className="rounded-lg border border-base-700 bg-base-900 px-3 py-2.5 shadow-panel sm:px-4 sm:py-3">
          <div className="flex items-center justify-between gap-2 text-xs text-ink-lo">
            <span>运行中机器人</span>
            <Activity aria-hidden className={cn('h-3.5 w-3.5', runningCount > 0 ? 'text-up' : 'text-ink-faint')} />
          </div>
          <div className="num mt-1.5 flex items-baseline gap-1.5 truncate">
            <span className="text-lg font-bold tracking-tight text-ink-strong sm:text-2xl">{runningCount}</span>
            <span className="text-sm font-medium text-ink-lo">/ {traders.length}</span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-xs text-ink-faint">
            <span className={cn('inline-block h-1.5 w-1.5 rounded-full', runningCount > 0 ? 'bg-up' : 'bg-base-600')} />
            <span className="num truncate">
              {runningCount} 运行中 · {stoppedCount} 已停止
            </span>
          </div>
        </div>
      </div>

      {actionError && <ErrorNote>{actionError}</ErrorNote>}

      {/* 筛选栏：5 档快捷胶囊 + 名称筛选 */}
      {traders.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="max-w-full overflow-x-auto [&_button]:min-h-[34px] sm:[&_button]:min-h-0">
            <SegmentedControl
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: '全部', badge: traders.length },
                { value: 'running', label: '运行中', badge: runningCount },
                { value: 'stopped', label: '已停止', badge: stoppedCount },
                { value: 'live', label: '实盘', badge: liveCount },
                { value: 'paper', label: '模拟盘', badge: paperCount },
              ]}
            />
          </div>

          <div className="relative w-full sm:w-64">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
            />
            <TextInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索机器人、模型或账户…"
              aria-label="搜索机器人"
              className="h-9 pl-8 pr-8 text-xs sm:h-8"
            />
            {search && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearch('')}
                className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-ink-faint hover:text-ink-hi sm:right-2 sm:h-auto sm:w-auto"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主体内容区 */}
      {tradersQuery.loading && traders.length === 0 ? (
        <div className="rounded-lg border border-base-700 bg-base-900 py-10 shadow-panel">
          <Spinner3 label="正在加载机器人" />
        </div>
      ) : traders.length === 0 ? (
        <div className="rounded-lg border border-base-700 bg-base-900 px-5 py-8 shadow-panel">
          <Empty
            message="还没有机器人"
            hint="先创建一个交易实例：模式在创建时固定，模拟盘无需交易所密钥即可放心运行。"
            action={
              <Button variant="primary" onClick={() => setNewOpen(true)}>
                <Plus aria-hidden className="h-3.5 w-3.5" />
                新建机器人
              </Button>
            }
          />
        </div>
      ) : shown.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-base-700 bg-base-900 px-4 py-4 text-sm text-ink-lo shadow-panel">
          <span>当前筛选条件下没有机器人。</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setFilter('all');
              setSearch('');
            }}
          >
            重置筛选 ({traders.length})
          </Button>
        </div>
      ) : (
        <>
          {/* 桌面端（md+）：高密度可扫描命令台表格 */}
          <div className="hidden overflow-hidden rounded-lg border border-base-700 bg-base-900 shadow-panel md:block">
            <div className="scroll-x">
              <table className="w-full min-w-[860px] border-collapse [&_td:first-child]:pl-3 [&_td:last-child]:pr-3 [&_td]:px-2 [&_th:first-child]:pl-3 [&_th:last-child]:pr-3 [&_th]:px-2 xl:min-w-0">
                <thead className="border-b border-base-750 bg-base-850/70">
                  <tr>
                    <th scope="col" className="th whitespace-nowrap">机器人</th>
                    <th scope="col" className="th whitespace-nowrap">模式 / 档位</th>
                    <th scope="col" className="th whitespace-nowrap">模型</th>
                    <th scope="col" className="th whitespace-nowrap">交易所 / 账户</th>
                    <th scope="col" className="th whitespace-nowrap">状态</th>
                    <th scope="col" className="th whitespace-nowrap text-right">归属权益</th>
                    <th scope="col" className="th whitespace-nowrap text-right">已实现净盈亏</th>
                    <th scope="col" className="th whitespace-nowrap text-right">持仓 / 浮盈</th>
                    <th scope="col" className="th hidden whitespace-nowrap text-right lg:table-cell">胜率 / PF</th>
                    <th scope="col" className="th hidden whitespace-nowrap text-right xl:table-cell">权益趋势 / 周期</th>
                    <th scope="col" className="th col-action-sticky whitespace-nowrap">操作</th>
                  </tr>
                </thead>
                <tbody ref={desktopBodyRef}>
                  {shown.map((trader) => {
                    const stats = statsMap[trader.id];
                    const live = liveByTrader[trader.id];
                    const status: TraderStatus = live?.status ?? trader.status;
                    const isLiveRunning = isTraderLiveRunning(trader);
                    const rowBusy = busyId === trader.id;
                    const starting = status === 'starting' || optimisticStarting.has(trader.id);
                    const account = accountOf(exchangeAccountsQuery.data, trader.exchangeAccountId);
                    const modelInfo = resolveTraderModelDisplay(trader, modelsQuery.data, defaultAiModelId);
                    const snapshots = equitySnapshots[trader.id] ?? [];
                    const pnlTip = stats
                      ? (isLedgerSuspect(trader.ledger, dryRunOf(trader.id))
                          ? '平台账本与交易所的成交流水对不上，所以这一行改用交易所的流水校准。'
                          : `${pnlFormulaText(statsCosts(stats))}。`) +
                        `\n· 浮动盈亏（未计入本行）：${fmtUsdSigned(stats.unrealizedPnl, 2)}`
                      : undefined;
                    const target = `/traders/${trader.id}`;
                    const isDragging = dragState?.draggedId === trader.id;
                    const showDropLine =
                      dragState !== null &&
                      dragState.targetId === trader.id &&
                      wouldReorderVisible(visibleIds, dragState.draggedId, dragState.targetId, dragState.position);

                    return (
                      <tr
                        key={trader.id}
                        data-trader-row-id={trader.id}
                        draggable={false}
                        className={cn(
                          'row-hover cursor-pointer last:border-b-0',
                          isDragging && 'bg-base-800/70 opacity-45',
                          showDropLine &&
                            dragState.position === 'before' &&
                            '[&>td]:shadow-[inset_0_2px_0_var(--accent)]',
                          showDropLine &&
                            dragState.position === 'after' &&
                            '[&>td]:shadow-[inset_0_-2px_0_var(--accent)]',
                        )}
                        onPointerDown={(e) => startDrag(e, trader.id, 'desktop', false)}
                        onClick={() => {
                          if (Date.now() < suppressRowClickUntilRef.current) return;
                          navigate(target);
                        }}
                      >
                        <td className="td">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              data-drag-handle
                              disabled={shown.length <= 1}
                              aria-label={`拖动调整 ${trader.name} 的顺序`}
                              title={shown.length > 1 ? '拖动排序（也可用 ↑/↓ 键）' : undefined}
                              onClick={(e) => e.stopPropagation()}
                              onPointerDown={(e) => startDrag(e, trader.id, 'desktop', true)}
                              onKeyDown={(e) => handleHandleKeyDown(e, trader.id)}
                              className={cn(
                                '-ml-1 flex h-7 w-4 shrink-0 touch-none select-none items-center justify-center rounded text-ink-faint/45 transition',
                                shown.length > 1
                                  ? 'cursor-grab hover:bg-base-800/70 hover:text-ink-hi active:cursor-grabbing focus-visible:text-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent'
                                  : 'cursor-default opacity-25',
                              )}
                            >
                              <GripVertical aria-hidden className="h-3.5 w-3.5" />
                            </button>
                            <Link
                              to={target}
                              draggable={false}
                              onClick={(e) => e.stopPropagation()}
                              className="shrink-0 select-none"
                            >
                              <TraderAvatar id={trader.id} size={32} className="rounded-lg" />
                            </Link>
                            <div className="flex min-w-0 items-center gap-1">
                              <Link
                                to={target}
                                draggable={false}
                                onClick={(e) => e.stopPropagation()}
                                className="max-w-[126px] truncate text-sm font-semibold text-ink-strong transition hover:text-accent"
                                title={trader.name}
                              >
                                {trader.name}
                              </Link>
                              <MoneyBadge dryRun={trader.dryRun} />
                            </div>
                          </div>
                        </td>
                        <td className="td">
                          <div className="flex flex-col gap-0.5">
                            <ModeBadge mode={trader.mode} variant="inline" />
                            {usesManagedRiskProfile(trader.mode) ? (
                              <ManagedRiskBadge profile={trader.managedRiskProfile} variant="inline" />
                            ) : (
                              <span className="num text-[11px] text-ink-faint">
                                {fmtInt(trader.cycleIntervalMinutes)}m / 轮
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="td">
                          <div className="flex min-w-0 max-w-[122px] flex-col gap-0.5" title={modelInfo.title}>
                            <span
                              className={cn(
                                'truncate text-xs font-medium',
                                modelInfo.kind === 'none' || modelInfo.kind === 'loading' || modelInfo.kind === 'missing'
                                  ? 'text-ink-faint'
                                  : 'font-mono text-ink-hi',
                              )}
                            >
                              {modelInfo.name}
                            </span>
                            {modelInfo.sub && (
                              <span className="truncate text-[11px] text-ink-faint">{modelInfo.sub}</span>
                            )}
                          </div>
                        </td>
                        <td className="td">
                          <ExchangeAccountChip account={account} className="max-w-[104px]" />
                        </td>
                        <td className="td">
                          <TraderStatusBadge status={status} live={isLiveRunning} />
                          {trader.consecutiveFailures > 0 && (
                            <div className="mt-1">
                              <Badge tone="warn">失败 ×{trader.consecutiveFailures}</Badge>
                            </div>
                          )}
                          {summaryErrors[trader.id] && (
                            <div className="mt-1">
                              <Badge tone="warn">{stats ? '统计旧值' : '统计失败'}</Badge>
                            </div>
                          )}
                        </td>
                        <td className="td num text-right">
                          <div className={cn('font-semibold', stats ? 'text-ink-strong' : 'text-ink-faint')}>
                            {stats ? fmtUsd(equityOf(trader, stats), 2) : '—'}
                          </div>
                          {stats && isLedgerSuspect(trader.ledger, dryRunOf(trader.id)) ? (
                            <div
                              className="text-[11px] font-normal text-ink-faint"
                              title={
                                '这个数按交易所的实际成交算，不是按平台自己的记录 —— ' +
                                `平台记录与交易所差 ${fmtUsdSigned(trader.ledger!.gap, 4)}。详情页的「交易盈亏」用的是同一个数。`
                              }
                            >
                              按交易所实际成交计
                            </div>
                          ) : (
                            <div className="text-[11px] text-ink-faint">
                              初始 {fmtUsd(trader.initialEquity, 2)}
                            </div>
                          )}
                        </td>
                        <td className="td num text-right">
                          <div
                            className={cn(
                              'font-semibold',
                              stats ? pnlColor(calibratedOf(trader, stats).realizedPnl) : 'text-ink-faint',
                            )}
                          >
                            {stats ? (
                              <span className={pnlTip ? 'cursor-help' : undefined} data-aq-tip={pnlTip}>
                                {fmtUsdSigned(calibratedOf(trader, stats).realizedPnl, 2)}
                              </span>
                            ) : (
                              '—'
                            )}
                          </div>
                          <div
                            className={cn(
                              'text-xs',
                              stats ? pnlColor(calibratedOf(trader, stats).returnPercent) : 'text-ink-faint',
                            )}
                          >
                            {stats ? fmtPercent(calibratedOf(trader, stats).returnPercent) : '—'}
                          </div>
                        </td>
                        <td className="td num text-right">
                          <div
                            className={cn(
                              'font-semibold',
                              stats && stats.openPositions > 0 ? 'text-accent' : 'text-ink-hi',
                            )}
                          >
                            {stats ? `${fmtInt(stats.openPositions)} 笔` : '—'}
                          </div>
                          <div
                            className={cn(
                              'text-xs',
                              stats && Math.abs(stats.unrealizedPnl) >= 0.005
                                ? pnlColor(stats.unrealizedPnl)
                                : 'text-ink-faint',
                            )}
                          >
                            {stats ? fmtUsdSigned(stats.unrealizedPnl, 2) : '—'}
                          </div>
                        </td>
                        <td className="td num hidden text-right lg:table-cell">
                          {stats ? (
                            <>
                              <div className="font-medium text-ink-hi">
                                {stats.winRatePercent.toFixed(1)}%
                                <span
                                  className="ml-1.5 cursor-help text-xs font-normal text-ink-faint"
                                  data-aq-tip="盈亏比因子（Profit Factor = 总盈利 ÷ 总亏损），大于 1 表示整体盈利。"
                                >
                                  PF {fmtProfitFactor(stats.profitFactor)}
                                </span>
                              </div>
                              <div className="text-[11px] text-ink-faint">
                                {fmtInt(stats.wins)}盈/{fmtInt(stats.losses)}亏 · 回撤{' '}
                                {fmtDrawdownPercent(stats.maxDrawdownPercent)}
                              </div>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="td num hidden text-right xl:table-cell">
                          <div className="flex items-center justify-end gap-2">
                            <TraderSparkline snapshots={snapshots} compact />
                            <div className="w-[74px] shrink-0 text-right tabular-nums">
                              <div className="text-[11.5px] leading-tight text-ink-mid">
                                #{fmtInt(trader.lastCycleNumber)}/{trader.cycleIntervalMinutes}m
                              </div>
                              <div className="mt-0.5 text-[11px] leading-tight text-ink-faint">
                                {stats ? fmtDuration(stats.uptimeHours * 60) : timeAgo(trader.lastCycleAt)}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="td col-action-sticky" onClick={(e) => e.stopPropagation()}>
                          <TraderRowActions
                            trader={trader}
                            starting={starting}
                            isLiveRunning={isLiveRunning}
                            rowBusy={rowBusy}
                            stopPending={pending?.kind === 'delete'}
                            onStart={() => void startNow(trader)}
                            onStop={() => setPending({ kind: 'stop', trader })}
                            onOpen={() => navigate(target)}
                            onEdit={() => setEditTarget(trader)}
                            onDelete={() => setPending({ kind: 'delete', trader })}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {filteredTraders.length > shown.length && (
              <p className="border-t border-base-750 px-4 py-2 text-xs text-ink-faint">
                只渲染前 {shown.length} 个，共 {filteredTraders.length} 个机器人。
              </p>
            )}
          </div>

          {/* 移动端（< md）：高可读卡片列表 */}
          <div ref={mobileListRef} className="grid grid-cols-1 gap-3 md:hidden">
            {shown.map((trader) => {
              const stats = statsMap[trader.id];
              const live = liveByTrader[trader.id];
              const status: TraderStatus = live?.status ?? trader.status;
              const isLiveRunning = isTraderLiveRunning(trader);
              const rowBusy = busyId === trader.id;
              const starting = status === 'starting' || optimisticStarting.has(trader.id);
              const account = accountOf(exchangeAccountsQuery.data, trader.exchangeAccountId);
              const modelInfo = resolveTraderModelDisplay(trader, modelsQuery.data, defaultAiModelId);
              const snapshots = equitySnapshots[trader.id] ?? [];
              const pnlTip = stats
                ? (isLedgerSuspect(trader.ledger, dryRunOf(trader.id))
                    ? '平台账本与交易所的成交流水对不上，所以这一行改用交易所的流水校准。'
                    : `${pnlFormulaText(statsCosts(stats))}。`) +
                  `\n· 浮动盈亏（未计入本行）：${fmtUsdSigned(stats.unrealizedPnl, 2)}`
                : undefined;
              const topStripeTone =
                status === 'error'
                  ? 'bg-down'
                  : starting || status === 'safe_mode'
                    ? 'bg-warn'
                    : isLiveRunning
                      ? 'bg-up'
                      : 'bg-base-700';
              const isDragging = dragState?.draggedId === trader.id;
              const showDropLine =
                dragState !== null &&
                dragState.targetId === trader.id &&
                wouldReorderVisible(visibleIds, dragState.draggedId, dragState.targetId, dragState.position);

              return (
                <article
                  key={trader.id}
                  data-trader-row-id={trader.id}
                  className={cn(
                    'relative overflow-hidden rounded-lg border border-base-700 bg-base-900 shadow-panel',
                    isDragging && 'opacity-45 ring-1 ring-accent/40',
                  )}
                >
                  {showDropLine && dragState.position === 'before' && (
                    <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] bg-accent" />
                  )}
                  {showDropLine && dragState.position === 'after' && (
                    <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[2px] bg-accent" />
                  )}
                  <div className={cn('h-[2px] w-full', topStripeTone)} />

                  <div className="flex items-center justify-between gap-2.5 border-b border-base-750 px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        data-drag-handle
                        disabled={shown.length <= 1}
                        aria-label={`拖动调整 ${trader.name} 的顺序`}
                        title={shown.length > 1 ? '拖动排序（也可用 ↑/↓ 键）' : undefined}
                        onPointerDown={(e) => startDrag(e, trader.id, 'mobile', true)}
                        onKeyDown={(e) => handleHandleKeyDown(e, trader.id)}
                        className={cn(
                          '-ml-1.5 flex h-8 w-5 shrink-0 touch-none select-none items-center justify-center rounded text-ink-faint/55 transition',
                          shown.length > 1
                            ? 'cursor-grab hover:bg-base-800/70 hover:text-ink-hi active:cursor-grabbing focus-visible:text-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent'
                            : 'cursor-default opacity-25',
                        )}
                      >
                        <GripVertical aria-hidden className="h-4 w-4" />
                      </button>
                      <Link to={`/traders/${trader.id}`} draggable={false} className="shrink-0 select-none">
                        <TraderAvatar id={trader.id} size={36} className="rounded-lg" />
                      </Link>
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Link
                          to={`/traders/${trader.id}`}
                          className="truncate text-base font-semibold text-ink-strong hover:text-accent"
                        >
                          {trader.name}
                        </Link>
                        <MoneyBadge dryRun={trader.dryRun} />
                        <TraderStatusBadge status={status} live={isLiveRunning} />
                      </div>
                    </div>

                    <TraderRowMenu
                      trader={trader}
                      onOpen={() => navigate(`/traders/${trader.id}`)}
                      onEdit={() => setEditTarget(trader)}
                      onDelete={() => setPending({ kind: 'delete', trader })}
                    />
                  </div>

                  {/* 移动端 2 列结构化元信息条（与桌面端拆列一致） */}
                  <div className="grid grid-cols-2 divide-x divide-base-750 border-b border-base-750 bg-base-850/40">
                    <div className="min-w-0 px-3.5 py-2">
                      <div className="text-[10.5px] text-ink-faint">模式 / 档位</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <ModeBadge mode={trader.mode} variant="inline" />
                        {usesManagedRiskProfile(trader.mode) ? (
                          <ManagedRiskBadge profile={trader.managedRiskProfile} variant="inline" />
                        ) : (
                          <span className="num text-[11px] text-ink-faint">
                            {fmtInt(trader.cycleIntervalMinutes)}m / 轮
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="min-w-0 px-3.5 py-2">
                      <div className="text-[10.5px] text-ink-faint">交易所 / 账户</div>
                      <div className="mt-0.5 min-w-0">
                        <ExchangeAccountChip account={account} className="max-w-full" />
                      </div>
                    </div>
                  </div>
                  <div
                    className="flex items-center justify-between gap-2 border-b border-base-750 bg-base-850/25 px-3.5 py-1.5 text-xs"
                    title={modelInfo.title}
                  >
                    <span className="shrink-0 text-[10.5px] text-ink-faint">模型</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          'truncate font-medium',
                          modelInfo.kind === 'none' || modelInfo.kind === 'loading' || modelInfo.kind === 'missing'
                            ? 'text-ink-faint'
                            : 'font-mono text-ink-hi',
                        )}
                      >
                        {modelInfo.name}
                      </span>
                      {modelInfo.sub && (
                        <span className="shrink-0 text-[10.5px] text-ink-faint">· {modelInfo.sub}</span>
                      )}
                    </span>
                  </div>

                  {(trader.consecutiveFailures > 0 || summaryErrors[trader.id]) && (
                    <div className="flex flex-wrap items-center gap-2 border-b border-base-750 bg-warn/10 px-3.5 py-1.5 text-xs text-warn">
                      {trader.consecutiveFailures > 0 && (
                        <span className="num font-medium">连续失败 ×{trader.consecutiveFailures}</span>
                      )}
                      {summaryErrors[trader.id] && (
                        <span>{stats ? '统计旧值' : '统计读取失败'}</span>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3 px-3.5 py-3">
                    <div>
                      <div className="text-xs text-ink-faint">归属权益</div>
                      <div className={cn('num mt-0.5 text-xl font-bold', stats ? 'text-ink-strong' : 'text-ink-faint')}>
                        {stats ? fmtUsd(equityOf(trader, stats), 2) : '—'}
                      </div>
                      {stats && isLedgerSuspect(trader.ledger, dryRunOf(trader.id)) ? (
                        <div className="mt-0.5 text-[11px] text-ink-faint">按交易所实际成交计</div>
                      ) : (
                        <div className="num mt-0.5 text-[11px] text-ink-faint">
                          初始 {fmtUsd(trader.initialEquity, 2)}
                        </div>
                      )}
                    </div>

                    <div className="text-right">
                      <div className="text-xs text-ink-faint">已实现净盈亏</div>
                      <div
                        className={cn(
                          'num mt-0.5 text-xl font-bold',
                          stats ? pnlColor(calibratedOf(trader, stats).realizedPnl) : 'text-ink-faint',
                        )}
                      >
                        {stats ? (
                          <span className={pnlTip ? 'cursor-help' : undefined} data-aq-tip={pnlTip}>
                            {fmtUsdSigned(calibratedOf(trader, stats).realizedPnl, 2)}
                          </span>
                        ) : (
                          '—'
                        )}
                      </div>
                      {stats && (
                        <div
                          className={cn('num mt-0.5 text-xs font-medium', pnlColor(calibratedOf(trader, stats).returnPercent))}
                        >
                          {fmtPercent(calibratedOf(trader, stats).returnPercent)}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="px-3.5 pb-3">
                    <TraderSparkline snapshots={snapshots} />
                  </div>

                  <div className="grid grid-cols-3 divide-x divide-base-750 border-t border-base-750 bg-base-850/40 text-center text-xs">
                    <div className="px-2 py-2">
                      <div className="text-[11px] text-ink-faint">持仓 / 浮盈</div>
                      <div className="num mt-0.5 font-semibold text-ink-hi">
                        {stats ? `${fmtInt(stats.openPositions)} 笔` : '—'}
                      </div>
                      <div className={cn('num text-[11px]', stats ? pnlColor(stats.unrealizedPnl) : 'text-ink-faint')}>
                        {stats ? fmtUsdSigned(stats.unrealizedPnl, 2) : '—'}
                      </div>
                    </div>
                    <div className="px-2 py-2">
                      <div className="text-[11px] text-ink-faint">胜率 / PF</div>
                      <div className="num mt-0.5 font-semibold text-ink-hi">
                        {stats ? `${stats.winRatePercent.toFixed(1)}%` : '—'}
                      </div>
                      <div className="num text-[11px] text-ink-faint">
                        {stats ? `PF ${fmtProfitFactor(stats.profitFactor)}` : '—'}
                      </div>
                    </div>
                    <div className="px-2 py-2">
                      <div className="text-[11px] text-ink-faint">周期 / 时长</div>
                      <div className="num mt-0.5 font-semibold text-ink-hi">
                        #{fmtInt(trader.lastCycleNumber)}
                      </div>
                      <div className="num text-[11px] text-ink-faint">
                        {stats ? fmtDuration(stats.uptimeHours * 60) : `${trader.cycleIntervalMinutes}m`}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 border-t border-base-750 px-3.5 py-2.5">
                    <Link to={`/traders/${trader.id}`} className="btn btn-ghost btn-xs min-h-[36px] flex-1">
                      进入面板
                      <ArrowUpRight aria-hidden className="h-3.5 w-3.5" />
                    </Link>
                    {starting ? (
                      <Button size="sm" variant="success" className="btn-row-success min-h-[36px] flex-1" disabled>
                        <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
                        启动中
                      </Button>
                    ) : isLiveRunning ? (
                      <Button
                        size="sm"
                        variant="danger"
                        className="btn-row-danger min-h-[36px] flex-1"
                        busy={rowBusy && pending?.kind !== 'delete'}
                        onClick={() => setPending({ kind: 'stop', trader })}
                      >
                        <CircleStop aria-hidden className="h-3.5 w-3.5" />
                        停止
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="success"
                        className="btn-row-success min-h-[36px] flex-1"
                        busy={rowBusy}
                        onClick={() => void startNow(trader)}
                      >
                        <Play aria-hidden className="h-3.5 w-3.5" />
                        启动
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}

      <p className="text-xs leading-relaxed text-ink-faint">
        同一实盘钱包同时仅运行 1 个机器人；换机器人时若旧机留有未平持仓，可一键过户无缝接管。启动前自动预检，停止不会自动平仓。
        {system?.tradingDisabled ? ' 当前服务端已设置 GLOBAL_TRADING_DISABLED，所有启动请求都会被拒绝。' : ''}
      </p>

      <ConfirmStopTrader
        trader={pending?.kind === 'stop' ? pending.trader : null}
        open={pending?.kind === 'stop'}
        busy={busyId !== null}
        onCancel={() => (busyId === null ? setPending(null) : undefined)}
        onConfirm={() => void runPending()}
      />

      <StartConflictModal
        open={startConflict !== null}
        targetTrader={startConflict?.trader ?? null}
        conflict={startConflict?.conflict ?? null}
        busy={conflictBusy}
        error={conflictError}
        onClose={() => {
          setStartConflict(null);
          setConflictError(null);
        }}
        onStopPeerAndStart={(peerId) => void handleStopPeerAndStart(peerId)}
        onConfirmHandoff={() => void handleConfirmHandoff()}
        onViewPeer={(peerId) => {
          setStartConflict(null);
          setConflictError(null);
          navigate(`/traders/${peerId}`);
        }}
      />

      <Modal
        open={pending?.kind === 'delete'}
        onClose={() => (busyId === null ? setPending(null) : undefined)}
        title={`删除“${pending?.trader.name ?? ''}”`}
        width="max-w-lg"
        footer={
          <>
            <Button onClick={() => setPending(null)} disabled={busyId !== null}>
              取消
            </Button>
            <Button
              variant="danger"
              busy={busyId !== null}
              autoFocus
              onClick={() => void runPending()}
            >
              确认删除
            </Button>
          </>
        }
      >
        {pending?.kind === 'delete' && (
          <div className="space-y-2">
            <div className="rounded-md border border-down/50 bg-down/10 px-3 py-2 text-base font-semibold text-down">
              该操作不可撤销。
            </div>
            <p className="text-base leading-relaxed text-ink-mid">
              机器人 <span className="font-semibold text-ink-hi">{pending.trader.name}</span>{' '}
              及其<strong className="font-semibold text-ink-hi">全部</strong>成交记录、委托记录与决策记录（含提示词与思维链）
              会一并从数据库中删除。交易所上的持仓与挂单{' '}
              <strong className="font-semibold text-ink-hi">不会</strong>被平掉 — 它只是不再有人管理。
            </p>
            <p className="text-base leading-relaxed text-ink-mid">
              如果只是想让它停下来，请改用「停止」。
            </p>
            {pending.trader.isRunning && (
              <p className="text-xs text-warn">
                该机器人当前正在运行，删除会立即中断正在执行的决策周期。
              </p>
            )}
          </div>
        )}
      </Modal>

      <NewTraderModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        onCreated={() => {
          setNewOpen(false);
          void tradersQuery.reload();
          refreshSystem();
        }}
      />

      <TraderConfigModal
        trader={editTarget}
        open={editTarget !== null}
        onClose={() => setEditTarget(null)}
        onSaved={() => {
          setEditTarget(null);
          void tradersQuery.reload();
        }}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  行的主操作 + 溢出菜单                                                      */
/* -------------------------------------------------------------------------- */

function TraderRowActions({
  trader,
  starting,
  isLiveRunning,
  rowBusy,
  stopPending,
  onStart,
  onStop,
  onOpen,
  onEdit,
  onDelete,
}: {
  trader: TraderRow;
  starting: boolean;
  isLiveRunning: boolean;
  rowBusy: boolean;
  stopPending: boolean;
  onStart: () => void;
  onStop: () => void;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center justify-end gap-1.5">
      {starting ? (
        <Button
          size="sm"
          variant="success"
          className="btn-row-success"
          disabled
          data-aq-tip="启动中：服务端正在执行预检并拉起循环。状态会自动更新为「运行中」；若失败会显示在状态列。"
        >
          <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
          启动中
        </Button>
      ) : isLiveRunning ? (
        <Button
          size="sm"
          variant="danger"
          className="btn-row-danger"
          busy={rowBusy && !stopPending}
          data-aq-tip="停止循环（需二次确认）"
          onClick={onStop}
        >
          <CircleStop aria-hidden className="h-3.5 w-3.5" />
          停止
        </Button>
      ) : (
        <Button size="sm" variant="success" className="btn-row-success" busy={rowBusy} onClick={onStart}>
          <Play aria-hidden className="h-3.5 w-3.5" />
          启动
        </Button>
      )}
      <TraderRowMenu trader={trader} onOpen={onOpen} onEdit={onEdit} onDelete={onDelete} />
    </div>
  );
}

function TraderRowMenu({
  trader,
  onOpen,
  onEdit,
  onDelete,
}: {
  trader: TraderRow;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);

  const run = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <Button
          size="icon"
          variant="ghost"
          title="更多操作"
          aria-label={`${trader.name} 的更多操作`}
          className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0"
        >
          <MoreHorizontal aria-hidden className="h-3.5 w-3.5" />
        </Button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={4}
          role="menu"
          aria-label={`${trader.name} 的操作`}
          className="aq-popover animate-fade-in z-50 w-44 overflow-hidden rounded-md border border-base-600 bg-base-900 py-1 shadow-overlay"
        >
          <RowMenuItem icon={<ArrowUpRight aria-hidden className="h-3.5 w-3.5" />} label="打开面板" onClick={run(onOpen)} />
          <RowMenuItem
            icon={<Pencil aria-hidden className="h-3.5 w-3.5" />}
            label="编辑配置"
            disabled={trader.status === 'starting'}
            title={
              trader.status === 'starting'
                ? '启动中，请稍候再修改配置。'
                : trader.isRunning
                  ? '运行中可直接在线修改风险档位、名称、周期等配置（下一轮生效）'
                  : '编辑名称、风险档位、模型、策略与周期间隔'
            }
            onClick={run(onEdit)}
          />
          <RowMenuItem
            icon={<Trash2 aria-hidden className="h-3.5 w-3.5" />}
            label="删除机器人"
            danger
            title={`删除“${trader.name}” — 需要确认`}
            onClick={run(onDelete)}
          />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function RowMenuItem({
  icon,
  label,
  onClick,
  disabled,
  title,
  danger = false,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 px-2.5 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-40',
        danger ? 'text-down hover:bg-down/10' : 'text-ink-mid hover:bg-base-850 hover:text-ink-hi',
      )}
    >
      {icon}
      {label}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/*  迷你权益曲线（桌面行内迷你走势 & 移动卡片 SVG Sparkline）                  */
/* -------------------------------------------------------------------------- */

function TraderSparkline({
  snapshots,
  compact = false,
}: {
  snapshots: EquitySnapshot[];
  compact?: boolean;
}) {
  const gradId = useId();
  const width = compact ? 60 : 240;
  const height = compact ? 24 : 50;
  const padX = compact ? 2.5 : 4;
  const padY = compact ? 3 : 5;

  const series = useMemo(() => extractSparklineSeries(snapshots, 72), [snapshots]);
  const geo = useMemo(
    () => buildSparklineGeometry(series, { width, height, padX, padY }),
    [series, width, height, padX, padY],
  );

  const strokeColor =
    geo.tone === 'up'
      ? 'var(--aq-up)'
      : geo.tone === 'down'
        ? 'var(--aq-down)'
        : 'var(--aq-ink-faint)';

  const tip =
    geo.status === 'empty'
      ? '刚启动，待记录首条权益快照后绘制曲线'
      : geo.status === 'single'
        ? `已记录初始快照 ${fmtUsd(geo.first!, 2)}，下一周期起绘制曲线`
        : `近 ${series.length} 条快照：${fmtUsd(geo.first!, 2)} → ${fmtUsd(geo.last!, 2)}（${fmtUsdSigned(geo.delta, 2)}${geo.deltaPct !== null ? ` / ${fmtPercent(geo.deltaPct)}` : ''}）`;

  if (geo.status !== 'series') {
    const midY = height / 2;
    if (compact) {
      return (
        <span className="inline-flex shrink-0 items-center" title={tip}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="block h-[24px] w-[60px] shrink-0 overflow-visible"
            aria-hidden
          >
            <line
              x1={padX}
              y1={midY}
              x2={width - padX}
              y2={midY}
              stroke="var(--aq-base-600)"
              strokeOpacity={geo.status === 'single' ? '0.65' : '0.45'}
              strokeWidth="1"
              strokeDasharray="2 3"
              vectorEffect="non-scaling-stroke"
            />
            {geo.status === 'single' && (
              <circle
                cx={width - padX}
                cy={midY}
                r="2.1"
                fill="var(--aq-base-900)"
                stroke="var(--aq-ink-faint)"
                strokeWidth="1.3"
              />
            )}
          </svg>
        </span>
      );
    }
    return (
      <div className="rounded-lg bg-base-950/35 px-3 py-2" title={tip}>
        <div className="flex items-center justify-between text-[11px] text-ink-faint">
          <span>近期权益</span>
          <span className="num">
            {geo.status === 'single' ? `${fmtUsd(geo.first!, 2)} · 积累中` : '等待首条快照'}
          </span>
        </div>
        <svg viewBox={`0 0 ${width} ${height}`} className="mt-1.5 block h-[42px] w-full overflow-visible" aria-hidden>
          <line
            x1={padX}
            y1={midY}
            x2={width - padX}
            y2={midY}
            stroke="var(--aq-base-600)"
            strokeOpacity="0.55"
            strokeWidth="1"
            strokeDasharray="2.5 3.5"
            vectorEffect="non-scaling-stroke"
          />
          {geo.status === 'single' && (
            <circle
              cx={width - padX}
              cy={midY}
              r="2.8"
              fill="var(--aq-base-900)"
              stroke="var(--aq-ink-faint)"
              strokeWidth="1.5"
            />
          )}
        </svg>
      </div>
    );
  }

  const lastPt = geo.coords[geo.coords.length - 1]!;

  if (compact) {
    return (
      <span className="inline-flex shrink-0 items-center" title={tip}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="block h-[24px] w-[60px] shrink-0 overflow-visible"
          aria-hidden
        >
          {geo.tone !== 'flat' && (
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={strokeColor} stopOpacity="0.18" />
                <stop offset="100%" stopColor={strokeColor} stopOpacity="0" />
              </linearGradient>
            </defs>
          )}
          <line
            x1={padX}
            y1={geo.baselineY}
            x2={width - padX}
            y2={geo.baselineY}
            stroke="var(--aq-base-600)"
            strokeOpacity="0.35"
            strokeWidth="1"
            strokeDasharray="1.5 2.5"
            vectorEffect="non-scaling-stroke"
          />
          {geo.tone !== 'flat' && <path d={geo.areaPath} fill={`url(#${gradId})`} />}
          <path
            d={geo.linePath}
            fill="none"
            stroke={strokeColor}
            strokeOpacity={geo.tone === 'flat' ? '0.65' : '0.95'}
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          <circle cx={lastPt.x} cy={lastPt.y} r="2" fill={strokeColor} />
        </svg>
      </span>
    );
  }

  return (
    <div className="rounded-lg bg-base-950/35 px-3 py-2" title={tip}>
      <div className="flex items-center justify-between gap-2 text-[11px] text-ink-faint">
        <span>近期权益</span>
        <span className="num truncate">
          {fmtUsd(geo.min, 2)} – {fmtUsd(geo.max, 2)}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="mt-1.5 block h-[46px] w-full overflow-visible"
        aria-hidden
      >
        {geo.tone !== 'flat' && (
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0" />
            </linearGradient>
          </defs>
        )}
        <line
          x1={padX}
          y1={geo.baselineY}
          x2={width - padX}
          y2={geo.baselineY}
          stroke="var(--aq-base-600)"
          strokeOpacity="0.45"
          strokeWidth="1"
          strokeDasharray="2.5 3.5"
          vectorEffect="non-scaling-stroke"
        />
        {geo.tone !== 'flat' && <path d={geo.areaPath} fill={`url(#${gradId})`} />}
        <path
          d={geo.linePath}
          fill="none"
          stroke={strokeColor}
          strokeOpacity={geo.tone === 'flat' ? '0.7' : '1'}
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        <circle cx={lastPt.x} cy={lastPt.y} r="2.8" fill={strokeColor} />
      </svg>
    </div>
  );
}
