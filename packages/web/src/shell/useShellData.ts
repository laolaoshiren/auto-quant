import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { EquitySnapshot, User } from '@aq/shared';
import type { SystemStatus, TraderRow } from '../lib/api';
import { fleetTotals } from '../lib/fleetTotals';
import { isPaperView } from '../lib/glossary';
import { staleness, staleWakeDelayMs, type Staleness } from '../lib/staleness';
import { useApp, useEvents } from '../lib/store';
import { useSummaries } from '../lib/summaries';

export const SYSTEM_POLL_OPEN_MS = 10_000;
export const SYSTEM_POLL_CLOSED_MS = 4_000;

const SHELL_STATS_REFRESH_MS = 25_000;

export function systemPollMs(socketOpen: boolean): number {
  return socketOpen ? SYSTEM_POLL_OPEN_MS : SYSTEM_POLL_CLOSED_MS;
}

export interface FleetLiveSummary {
  /** Authoritative fleet total equity (paper + live depending on active mode, never double-counted). */
  totalEquity: number | null;
  unrealizedPnl: number | null;
  isPaper: boolean;
  liveCount: number;
  paperCount: number;
  paperEquity: number | null;
  primaryTraderId: number | null;
}

export interface ShellState {
  user: User | null;
  logout: () => void;
  system: SystemStatus | null;
  traders: TraderRow[];
  running: TraderRow[];
  runningCount: number;
  totalCount: number;
  socketOpen: boolean;
  blockedReason: string | null;
  dryRun: boolean;
  pollMs: number;
  stale: Staleness;
  fleetLive: FleetLiveSummary;
  openPalette: () => void;
}

export function useShellData(): ShellState {
  const user = useApp((s) => s.user);
  const logout = useApp((s) => s.logout);
  const system = useApp((s) => s.system);
  const traders = useApp((s) => s.traders);
  const systemsLoadedAt = useApp((s) => s.systemsLoadedAt);
  const systemError = useApp((s) => s.systemError);

  const socketStatus = useEvents((s) => s.status);
  const blockedReason = useEvents((s) => s.blockedReason);
  // 外壳仅汇总各机器人实时权益序列；按 equity 数组引用做浅比较，避免 cycle_step/log 高频帧重渲染整壳。
  const equityByTrader = useEvents(
    useShallow((s) => {
      const out: Record<number, EquitySnapshot[]> = {};
      for (const [id, live] of Object.entries(s.byTrader)) {
        if (live.equity.length > 0) out[Number(id)] = live.equity;
      }
      return out;
    }),
  );

  const stats = useSummaries((s) => s.stats);
  const refreshMany = useSummaries((s) => s.refreshMany);

  const socketOpen = socketStatus === 'open';
  const pollMs = systemPollMs(socketOpen);

  /*
   * Smart wake-up timer driven by `staleWakeDelayMs`: sleeps with zero re-renders
   * while healthy, wakes only at the 3 × pollMs staleness boundary, and ticks
   * 1s/s only while stale so operators see accurate stall duration.
   * Returning from a background tab grants a brief 3.5s grace window while
   * `ShellRuntime`'s immediate visibility catch-up fetch completes (still alerts
   * immediately on any real `systemError`).
   */
  const [now, setNow] = useState(() => Date.now());
  const [resumeGraceUntil, setResumeGraceUntil] = useState<number | null>(null);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    let wasHidden = document.visibilityState === 'hidden';
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        return;
      }
      if (wasHidden) {
        wasHidden = false;
        const ts = Date.now();
        setResumeGraceUntil(ts + 3_500);
        setNow(ts);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    const delay = staleWakeDelayMs(systemsLoadedAt, pollMs, now, resumeGraceUntil);
    if (delay === null) return;
    const waitMs = delay === 0 ? 1_000 : delay;
    const timer = window.setTimeout(() => {
      setNow(Date.now());
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [systemsLoadedAt, pollMs, now, resumeGraceUntil]);

  const stale = useMemo(
    () => staleness(systemsLoadedAt, systemError, pollMs, now, resumeGraceUntil),
    [systemsLoadedAt, systemError, pollMs, now, resumeGraceUntil],
  );

  const traderIdsKey = useMemo(() => traders.map((t) => t.id).join(','), [traders]);

  useEffect(() => {
    const ids = traderIdsKey ? traderIdsKey.split(',').map(Number) : [];
    if (ids.length === 0) return;

    const current = useSummaries.getState();
    const missingStats = ids.some((id) => !current.stats[id]);
    const statsStale =
      current.lastRefresh === null || Date.now() - current.lastRefresh > SHELL_STATS_REFRESH_MS;
    if (missingStats || statsStale) {
      void refreshMany(ids);
    }

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const latestRefresh = useSummaries.getState().lastRefresh;
      if (latestRefresh !== null && Date.now() - latestRefresh < SHELL_STATS_REFRESH_MS - 2_000) {
        return;
      }
      void refreshMany(ids);
    }, SHELL_STATS_REFRESH_MS);

    return () => window.clearInterval(timer);
  }, [traderIdsKey, refreshMany]);

  const running = useMemo(() => traders.filter((t) => t.isRunning), [traders]);
  const dryRun = system?.dryRun ?? false;

  const fleetLive = useMemo<FleetLiveSummary>(() => {
    const snapshots: Record<number, EquitySnapshot[]> = {};
    const dryRunMap: Record<number, boolean | null | undefined> = {};
    for (const t of traders) {
      const eq = equityByTrader[t.id];
      if (eq && eq.length > 0) snapshots[t.id] = eq;
      dryRunMap[t.id] = isPaperView({
        runtimeDryRun: stats[t.id]?.dryRun,
        persistedDryRun: t.dryRun,
        processDryRun: system?.dryRun,
      });
    }
    const hasStats = traders.some((t) => Boolean(stats[t.id]));
    const totals = fleetTotals({
      traders,
      stats,
      snapshots,
      dryRun: dryRunMap,
    });
    const showPaper = totals.accounts.length === 0 && totals.paper.traderCount > 0;
    const totalEquity = !hasStats
      ? null
      : showPaper
        ? totals.paper.equity
        : totals.accountEquityFleet;
    const unrealizedPnl = !hasStats
      ? null
      : showPaper
        ? totals.paper.unrealizedPnl
        : totals.unrealizedPnlFleet;
    const liveCount = traders.filter((t) => !dryRunMap[t.id]).length;
    const paperCount = totals.paper.traderCount;
    const paperEquity = !hasStats || paperCount === 0 ? null : totals.paper.equity;
    const primary = running.find((t) => !dryRunMap[t.id]) ?? running[0] ?? traders[0] ?? null;
    return {
      totalEquity,
      unrealizedPnl,
      isPaper: showPaper,
      liveCount,
      paperCount,
      paperEquity,
      primaryTraderId: primary?.id ?? null,
    };
  }, [traders, running, equityByTrader, stats, system?.dryRun]);

  return {
    user,
    logout,
    system,
    traders,
    running,
    runningCount: running.length,
    totalCount: traders.length,
    socketOpen,
    blockedReason,
    dryRun,
    pollMs,
    stale,
    fleetLive,
    openPalette: () => {},
  };
}
