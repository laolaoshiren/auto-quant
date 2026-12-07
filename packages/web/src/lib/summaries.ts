/**
 * Lightweight per-trader summary cache.
 *
 * The overview table needs equity / return / win-rate for every trader, but
 * those come from one endpoint per trader. Rather than have each row fetch
 * independently (and refetch on every re-render), a single poller walks the
 * trader list on an interval and fans the results into this map. The trader
 * dashboard also writes into it, so navigating back to the overview is instant.
 */
import { create } from 'zustand';
import {
  closeReasonLabel as sharedCloseReasonLabel,
  type CircuitBreakerReading,
  type EquitySnapshot,
  type TraderStats,
} from '@aq/shared';
import { api } from './api';

/**
 * 概览表与机器人页共用的"一个机器人的摘要"。
 *
 * 它比 `TraderStats` 多一项**熔断读数** —— 那个数由服务端从运行时组装，
 * 不属于仓储层的纯统计（见 `/api/traders/:id/stats` 上的说明）。
 *
 * ⚠️ 它被声明成**可选**，因为这个 map 有两个写入方：
 *   · `fetchOne` —— 走那个端点，熔断读数一定有（可能是 `null`，见下）
 *   · `put`      —— WebSocket 推来的单条统计，**没有**熔断读数
 *
 * 用可选而不是让 `put` 的调用方编一个假值：**"不知道"与"没有熔断"是两件事** ——
 * 前者不该渲染成"一切正常"。
 */
/**
 * `maxLeverage` 是**这台机器人生效配置里的杠杆天花板**（AI 托管时取
 * `agent_config_json`，否则取策略）。有效杠杆表盘用它当刻度。
 *
 * `null` = 读不到 —— 前端显示"不知道"，**不要当成 0**：0 会让表盘看起来像
 * "完全没加杠杆"，而那恰好是最容易被误读成安全的状态。
 */
export type TraderSummary = TraderStats & {
  circuitBreaker?: CircuitBreakerReading | null;
  maxLeverage?: number | null;
  /**
   * **这个机器人自己**在不在纸面模式（`true` = 订单只在本地撮合）。
   *
   * 与 `circuitBreaker` 同一类字段：服务端从运行时组装，不属于仓储层的纯统计。
   *
   * ⚠️ 它与顶栏那个徽章（读进程级的 `env.dryRun`）**可以不一致** ——
   * 每台机器人的运行模式在**创建时固定**（`traders.dry_run`），启动接口忽略请求里的
   * `dryRun`；历史事故是"启动时按请求临时决定"，于是同一台机器人不同次启动可能
   * 一个在花真钱、一个在模拟，而顶栏只显示进程级默认值。
   *
   * `null` / 缺省 = 它没在运行，**读不到** —— 不要渲染成「实盘」。
   */
  dryRun?: boolean | null;
};

/** 与服务端 `EQUITY_CURVE_WINDOW` / `EQUITY_SNAPSHOT_CAP`（5000）对齐，避免详情页「全部」视图被前端静默截断。 */
export const MAX_CACHED_EQUITY_POINTS = 5_000;

function mergeEquitySeries(
  prev: readonly EquitySnapshot[] | undefined,
  incoming: readonly EquitySnapshot[],
): EquitySnapshot[] {
  if (!prev || prev.length === 0) {
    return incoming.length > MAX_CACHED_EQUITY_POINTS
      ? incoming.slice(-MAX_CACHED_EQUITY_POINTS)
      : [...incoming];
  }
  if (incoming.length === 0) return [...prev];
  const byTs = new Map<string, EquitySnapshot>();
  for (const row of prev) byTs.set(row.timestamp, row);
  for (const row of incoming) byTs.set(row.timestamp, row);
  const merged = [...byTs.values()].sort((a, b) => {
    const ta = Date.parse(a.timestamp);
    const tb = Date.parse(b.timestamp);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return a.timestamp.localeCompare(b.timestamp);
  });
  return merged.length > MAX_CACHED_EQUITY_POINTS
    ? merged.slice(-MAX_CACHED_EQUITY_POINTS)
    : merged;
}

interface SummaryState {
  stats: Record<number, TraderSummary>;
  /** 跨页面共享的权益快照缓存（总览/机器人列表/详情页切换零空白、零两点直线退化）。 */
  equityByTrader: Record<number, EquitySnapshot[]>;
  /** Trader ids with a request currently in flight. */
  pending: Record<number, boolean>;
  lastRefresh: number | null;
  errors: Record<number, string>;

  fetchOne: (traderId: number) => Promise<TraderSummary | null>;
  refreshMany: (traderIds: number[]) => Promise<void>;
  putEquityBatch: (batch: Record<number, EquitySnapshot[]>) => void;
  prune: (traderIds: number[]) => void;
  put: (stats: TraderSummary) => void;
  /** 登出 / 会话失效时清空全部缓存统计，避免残留上一会话的敏感数据。 */
  reset: () => void;
}

export const useSummaries = create<SummaryState>((set, get) => ({
  stats: {},
  equityByTrader: {},
  pending: {},
  lastRefresh: null,
  errors: {},

  fetchOne: async (traderId) => {
    if (get().pending[traderId]) return get().stats[traderId] ?? null;
    set((state) => ({ pending: { ...state.pending, [traderId]: true } }));
    try {
      const stats = await api.traderStats(traderId);
      set((state) => ({
        stats: { ...state.stats, [traderId]: stats },
        errors: { ...state.errors, [traderId]: '' },
      }));
      return stats;
    } catch (error) {
      set((state) => ({ errors: { ...state.errors, [traderId]: (error as Error).message } }));
      return null;
    } finally {
      set((state) => ({ pending: { ...state.pending, [traderId]: false }, lastRefresh: Date.now() }));
    }
  },

  refreshMany: async (traderIds) => {
    /* 并发刷新少量机器人统计，避免海外反代链路下串行放大 RTT。 */
    await Promise.all(traderIds.map((id) => get().fetchOne(id)));
    set({ lastRefresh: Date.now() });
  },

  putEquityBatch: (batch) =>
    set((state) => {
      let changed = false;
      const next = { ...state.equityByTrader };
      for (const [key, rows] of Object.entries(batch)) {
        const id = Number(key);
        if (!Number.isFinite(id) || !Array.isArray(rows) || rows.length === 0) continue;
        next[id] = mergeEquitySeries(state.equityByTrader[id], rows);
        changed = true;
      }
      return changed ? { equityByTrader: next } : state;
    }),

  prune: (traderIds) => {
    const keep = new Set(traderIds);
    set((state) => {
      const next: Record<number, TraderSummary> = {};
      for (const [key, value] of Object.entries(state.stats)) {
        if (keep.has(Number(key))) next[Number(key)] = value;
      }
      const nextEquity: Record<number, EquitySnapshot[]> = {};
      for (const [key, value] of Object.entries(state.equityByTrader)) {
        if (keep.has(Number(key))) nextEquity[Number(key)] = value;
      }
      return { stats: next, equityByTrader: nextEquity };
    });
  },

  put: (stats) => set((state) => ({ stats: { ...state.stats, [stats.traderId]: stats } })),
  reset: () => set({ stats: {}, equityByTrader: {}, pending: {}, lastRefresh: null, errors: {} }),
}));

/* -------------------------------------------------------------------------- */
/*  Enum labels                                                                */
/* -------------------------------------------------------------------------- */

/**
 * `trade.closeReason` is a stable machine code persisted by the backend (see
 * `CLOSE_REASONS` in `@aq/shared`) — never display text.
 *
 * The label map itself lives in `@aq/shared` because the server log lines, the
 * prompt sent to the model and this console all render the same codes; keeping
 * one map means a new reason cannot be added without every surface showing it.
 */
export function closeReasonLabel(reason: string | null | undefined, netPnl?: number | null): string {
  // The console shows an em-dash for "nothing recorded" rather than an empty cell.
  if (!reason) return '—';
  /*
   * ⚠️ **把盈亏传下去。** 否则「触发止损」这一格会在**显示盈利**的那一行里出现，
   * 读起来像自相矛盾 —— 而它其实是一次**被上移到成本之上的止损**（保本离场）。
   * 实测操作员正是这样误判的。见 `closeReasonLabel` 在 `@aq/shared` 里的说明。
   */
  return sharedCloseReasonLabel(reason, netPnl);
}
