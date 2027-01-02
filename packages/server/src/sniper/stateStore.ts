/**
 * 动量狙击（v2.0）持久化状态仓储 + 连亏自动冷却状态机 + 实时组合热力计算（`packages/server/src/sniper/stateStore.ts`）
 *
 * 复用 `settings` KV 表按 `sniper_state:<traderId>` 隔离持久化（零 SQLite 迁移风险，删机自动清理）：
 *   - 追踪每笔在途持仓的 3 段式计划（`INITIAL` → `TP1_BANKED_BE` → `SHELF2_LOCKED_TP1`）；
 *   - 从历史已平仓 `trades` 确定性重建连亏计数与冷却态（连亏 ≥2 笔全损 → 自动降为 2% 冷却档，1 笔 ≥+0.5R 盈利立即恢复标准档）；
 *   - 已进入 `TP1_BANKED_BE` / `SHELF2_LOCKED_TP1` 或止损已保护至开仓价以上的仓位热力计为 $0，自然释放组合热力槽位。
 */

import {
  isPositionStopAtBreakeven,
  normalizeSymbol,
  type PositionSide,
  type SniperPositionStage,
  type SniperRadarCandidateView,
  type TradeRecord,
} from '@aq/shared';
import { settings } from '../store/repositories.js';
import {
  appendSniperJournalFile,
  removeSniperTraderWorkspace,
  syncSniperLessonsFile,
  syncSniperStateFile,
} from './workspaceFiles.js';

const SNIPER_STATE_PREFIX = 'sniper_state:';

export interface PersistedSniperPositionPlan {
  symbol: string;
  side: PositionSide;
  stage: SniperPositionStage;
  entryPrice: number;
  initialQty: number;
  tp1Qty: number;
  leverage: number;
  initialSl: number;
  bePlusSl: number;
  tp1Price: number;
  shelf2Trigger: number;
  tp2Price: number;
  initialRiskUsd: number;
  radarScore: number;
  atr1hPct: number;
  basisPct: number | null;
  top20Imb: number | null;
  openedAtMs: number;
  lastGuardAtMs: number;
  tp1FilledAtMs: number | null;
  shelf2TrailedAtMs: number | null;
  /** 可选：交易所原生 `LIMIT GTX` 45% reduceOnly TP1 委托单号（供 1s/30s 守卫同步成交态）。 */
  tp1OrderId?: string | null;
  /** 持仓期间观测到的最高顺向浮盈 R 倍数（供平仓反事实复盘注入 AI `POSITION_EVENT`）。 */
  peakMfeR?: number;
  /** 持仓期间观测到的最大不利浮亏 R 倍数（非负数，供平仓反事实复盘）。 */
  worstMaeR?: number;
  /** 持仓期间距 TP1 的最近价格百分比距离（0 表示已触达或越过 TP1）。 */
  minDistToTp1Pct?: number | null;
  /** 长横盘时间衰减保护（6h 未推进至 0.8R）是否已触发标记（供 30s 机械守卫幂等防重）。 */
  timeDecayed?: boolean;
}

export interface PersistedSniperBtcSnapshot {
  price: number;
  chg15mPct: number;
  chg1hPct: number;
  bias4h?: 'B' | 'S' | 'M';
  bias1h: 'B' | 'S' | 'M';
  bias15m: 'B' | 'S' | 'M';
  tapeAlert: 'none' | 'dump_guard' | 'squeeze_guard';
}

export interface PersistedSniperPendingPlan {
  symbol: string;
  side: PositionSide;
  limitPrice: number;
  qty: number;
  tp1Qty: number;
  leverage: number;
  initialSl: number;
  bePlusSl: number;
  tp1Price: number;
  shelf2Trigger: number;
  tp2Price: number;
  initialRiskUsd: number;
  radarScore: number;
  atr1hPct: number;
  basisPct: number | null;
  top20Imb: number | null;
  thesis: string;
  placedAtMs: number;
  maxWaitMinutes: number;
}

export interface PersistedSniperWatchNote {
  symbol: string;
  side: PositionSide;
  note: string;
  price: number;
  atMs: number;
  action?: 'wait' | 'reject';
  /** 可选：结构化 1s WS 穿价唤醒触发价（如突破位/回踩企稳位），交由运行期注册零分配价格守卫。 */
  triggerPrice?: number | null;
  /** 可选：穿价触发方向（`above` = 价格 ≥ triggerPrice 唤醒，`below` = 价格 ≤ triggerPrice 唤醒）。 */
  triggerSide?: 'above' | 'below' | null;
  /** 可选：观察失效价（跌破/涨破该价即自动清除该观察条件，防无效唤醒）。 */
  invalidatePrice?: number | null;
}

export interface PersistedSniperJournalEntry {
  atMs: number;
  kind: 'entry' | 'limit' | 'wait' | 'reject' | 'tp1' | 'shelf2' | 'close' | 'heartbeat' | 'note';
  symbol: string | null;
  summary: string;
}

export interface PersistedSniperPendingEvent {
  id: string;
  atMs: number;
  kind: 'tp1_filled' | 'shelf2_locked' | 'limit_filled' | 'limit_cancelled' | 'position_closed';
  symbol: string;
  detail: string;
  /** 可选反事实硬指标：最高浮盈 R（供 `POSITION_EVENT` 注入 AI 自进化复盘）。 */
  peakMfeR?: number | null;
  /** 可选反事实硬指标：最大不利偏移 R（非负数）。 */
  worstMaeR?: number | null;
  /** 可选反事实硬指标：实际持仓时长（小时）。 */
  holdHours?: number | null;
  /** 可选反事实硬指标：持仓期距 TP1 最近距离（%，0 表示已触达）。 */
  minDistToTp1Pct?: number | null;
  /** 可选：本笔净盈亏（USDT）。 */
  netPnlUsd?: number | null;
  /** 可选：平仓原因（`stop_loss` / `take_profit` / `manual_partial` 等）。 */
  closeReason?: string | null;
}

export interface PersistedSniperStats {
  totalScans: number;
  radarHits: number;
  microRejects: number;
  auditRejects: number;
  aiRejects: number;
  aiWaits: number;
  entriesPlaced: number;
  limitEntriesPlaced: number;
  tp1BankedCount: number;
  shelf2LockedCount: number;
  tp2GrandSlamCount: number;
}

export interface PersistedSniperState {
  version: 1;
  cooldownActive: boolean;
  consecutiveLosses: number;
  positions: Record<string, PersistedSniperPositionPlan>;
  pendingPlans: Record<string, PersistedSniperPendingPlan>;
  watchNotes: Record<string, PersistedSniperWatchNote>;
  journal: PersistedSniperJournalEntry[];
  /** AI 指挥官自进化沉淀的持久化实盘守则（≤25 条，同步写入磁盘 `lessons.md`，跨压缩/重启永不丢失）。 */
  lessons: string[];
  /** AI 指挥官自主标记的垃圾/操纵币黑名单（合并进 0-Token 雷达永久排除列表，同步写入 `lessons.md`）。 */
  excludedSymbols: string[];
  pendingEvents: PersistedSniperPendingEvent[];
  lastNotifiedTradeId: number;
  lastWakeTrigger: string | null;
  lastWakeAtMs: number;
  lastRadarScanAtMs: number;
  lastBtcContext: PersistedSniperBtcSnapshot | null;
  lastRadarCandidates: SniperRadarCandidateView[];
  stats: PersistedSniperStats;
  updatedAtMs: number;
}

export function createEmptySniperState(nowMs = Date.now()): PersistedSniperState {
  return {
    version: 1,
    cooldownActive: false,
    consecutiveLosses: 0,
    positions: {},
    pendingPlans: {},
    watchNotes: {},
    journal: [],
    lessons: [],
    excludedSymbols: [],
    pendingEvents: [],
    lastNotifiedTradeId: 0,
    lastWakeTrigger: null,
    lastWakeAtMs: 0,
    lastRadarScanAtMs: 0,
    lastBtcContext: null,
    lastRadarCandidates: [],
    stats: {
      totalScans: 0,
      radarHits: 0,
      microRejects: 0,
      auditRejects: 0,
      aiRejects: 0,
      aiWaits: 0,
      entriesPlaced: 0,
      limitEntriesPlaced: 0,
      tp1BankedCount: 0,
      shelf2LockedCount: 0,
      tp2GrandSlamCount: 0,
    },
    updatedAtMs: nowMs,
  };
}

export function readSniperState(traderId: number): PersistedSniperState {
  try {
    const raw = settings.get(`${SNIPER_STATE_PREFIX}${traderId}`);
    if (!raw) return createEmptySniperState();
    const parsed = JSON.parse(raw) as Partial<PersistedSniperState>;
    const empty = createEmptySniperState();
    return {
      version: 1,
      cooldownActive: parsed.cooldownActive === true,
      consecutiveLosses:
        typeof parsed.consecutiveLosses === 'number' && Number.isFinite(parsed.consecutiveLosses)
          ? Math.max(0, Math.trunc(parsed.consecutiveLosses))
          : 0,
      positions:
        parsed.positions && typeof parsed.positions === 'object' ? { ...parsed.positions } : {},
      pendingPlans:
        parsed.pendingPlans && typeof parsed.pendingPlans === 'object'
          ? { ...parsed.pendingPlans }
          : {},
      watchNotes:
        parsed.watchNotes && typeof parsed.watchNotes === 'object' ? { ...parsed.watchNotes } : {},
      journal: Array.isArray(parsed.journal) ? parsed.journal.slice(-40) : [],
      lessons: Array.isArray(parsed.lessons)
        ? parsed.lessons
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim().slice(0, 220))
            .slice(-25)
        : [],
      excludedSymbols: Array.isArray(parsed.excludedSymbols)
        ? [
            ...new Set(
              parsed.excludedSymbols
                .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                .map((x) => normalizeSymbol(x))
                .filter(Boolean),
            ),
          ].slice(0, 40)
        : [],
      pendingEvents: Array.isArray(parsed.pendingEvents) ? parsed.pendingEvents.slice(-12) : [],
      lastNotifiedTradeId:
        typeof parsed.lastNotifiedTradeId === 'number' && Number.isFinite(parsed.lastNotifiedTradeId)
          ? Math.max(0, Math.trunc(parsed.lastNotifiedTradeId))
          : 0,
      lastWakeTrigger: typeof parsed.lastWakeTrigger === 'string' ? parsed.lastWakeTrigger : null,
      lastWakeAtMs:
        typeof parsed.lastWakeAtMs === 'number' && Number.isFinite(parsed.lastWakeAtMs)
          ? parsed.lastWakeAtMs
          : 0,
      lastRadarScanAtMs:
        typeof parsed.lastRadarScanAtMs === 'number' && Number.isFinite(parsed.lastRadarScanAtMs)
          ? parsed.lastRadarScanAtMs
          : 0,
      lastBtcContext: parsed.lastBtcContext ?? null,
      lastRadarCandidates: Array.isArray(parsed.lastRadarCandidates)
        ? parsed.lastRadarCandidates.slice(0, 12)
        : [],
      stats: {
        ...empty.stats,
        ...(parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : {}),
      },
      updatedAtMs:
        typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs)
          ? parsed.updatedAtMs
          : Date.now(),
    };
  } catch {
    return createEmptySniperState();
  }
}

export function writeSniperState(traderId: number, state: PersistedSniperState): void {
  settings.set(`${SNIPER_STATE_PREFIX}${traderId}`, JSON.stringify(state));
  syncSniperStateFile(traderId, state);
  syncSniperLessonsFile(traderId, {
    lessons: state.lessons,
    excludedSymbols: state.excludedSymbols,
    updatedAtMs: state.updatedAtMs,
  });
}

export function appendSniperJournal(
  state: PersistedSniperState,
  entry: Omit<PersistedSniperJournalEntry, 'atMs'> & { atMs?: number },
  traderId?: number,
): void {
  const item: PersistedSniperJournalEntry = {
    atMs: entry.atMs ?? Date.now(),
    kind: entry.kind,
    symbol: entry.symbol ? normalizeSymbol(entry.symbol) : null,
    summary: entry.summary.trim().slice(0, 640),
  };
  state.journal.push(item);
  if (state.journal.length > 40) {
    state.journal = state.journal.slice(-40);
  }
  if (typeof traderId === 'number' && Number.isInteger(traderId) && traderId > 0) {
    appendSniperJournalFile(traderId, item);
  }
}

export function clearSniperState(traderId: number): void {
  try {
    settings.set(`${SNIPER_STATE_PREFIX}${traderId}`, '');
  } catch {
    /* 忽略不存在或已关闭库 */
  }
  removeSniperTraderWorkspace(traderId);
}

/**
 * 根据已平仓成交账本确定性重建连亏计数与冷却状态（跨重启完全自愈）：
 * - 按 `symbol + openedAt` 归并同一持仓的 TP1 部分落袋与最终平仓净盈亏（避免将 TP1+BE 误判为独立小亏）；
 * - 任意完整回合净亏 < 0 → `consecutiveLosses += 1`，达到 ≥ 2 激活 `COOLDOWN_TURBO`（2.0% 风险）；
 * - 冷却期内只要出现 1 笔净盈且 ≥ 0.5R（估算基准 = 2% 权益或盈利 ≥ 1% 初始名义）立即毕业恢复 `NORMAL_TURBO`；
 * - 正常期内任意净盈回合清零 `consecutiveLosses`。
 */
export function reconcileSniperCooldownFromTrades(
  recentTrades: readonly Pick<
    TradeRecord,
    'symbol' | 'openedAt' | 'closedAt' | 'netPnl' | 'closeReason' | 'entryPrice' | 'quantity'
  >[],
  referenceEquityUsd: number,
  normalRiskPct = 4.5,
  cooldownRiskPct = 2.0,
): { consecutiveLosses: number; cooldownActive: boolean } {
  if (recentTrades.length === 0) {
    return { consecutiveLosses: 0, cooldownActive: false };
  }

  // 按 symbol + openedAt 聚合整轮持仓（partial + final）
  interface RoundTripAgg {
    key: string;
    lastClosedMs: number;
    hasFinalClose: boolean;
    totalNetPnl: number;
    totalNotional: number;
  }
  const byRoundTrip = new Map<string, RoundTripAgg>();
  for (const t of recentTrades) {
    const key = `${normalizeSymbol(t.symbol)}:${t.openedAt}`;
    const closedMs = Date.parse(t.closedAt) || 0;
    const isPartial = t.closeReason === 'manual_partial';
    const prev = byRoundTrip.get(key);
    const notional = Math.abs(t.entryPrice * t.quantity);
    if (prev) {
      prev.totalNetPnl += t.netPnl;
      prev.totalNotional += notional;
      if (closedMs > prev.lastClosedMs) prev.lastClosedMs = closedMs;
      if (!isPartial) prev.hasFinalClose = true;
    } else {
      byRoundTrip.set(key, {
        key,
        lastClosedMs: closedMs,
        hasFinalClose: !isPartial,
        totalNetPnl: t.netPnl,
        totalNotional: notional,
      });
    }
  }

  const completed = [...byRoundTrip.values()]
    .filter((r) => r.hasFinalClose)
    .sort((a, b) => a.lastClosedMs - b.lastClosedMs);

  let consecutiveLosses = 0;
  let cooldownActive = false;

  const safeEq = Math.max(20, Number.isFinite(referenceEquityUsd) ? referenceEquityUsd : 100);

  for (const trip of completed) {
    if (trip.totalNetPnl < -1e-6) {
      consecutiveLosses += 1;
      if (consecutiveLosses >= 2) {
        cooldownActive = true;
      }
    } else if (trip.totalNetPnl > 1e-6) {
      const estRiskUsd = safeEq * ((cooldownActive ? cooldownRiskPct : normalRiskPct) / 100);
      const halfRFloor = Math.min(estRiskUsd * 0.5, Math.max(0.25, trip.totalNotional * 0.005));
      if (cooldownActive) {
        if (trip.totalNetPnl >= halfRFloor) {
          cooldownActive = false;
          consecutiveLosses = 0;
        }
      } else {
        consecutiveLosses = 0;
      }
    }
  }

  return { consecutiveLosses, cooldownActive };
}

/**
 * 计算单仓当前仍暴露在外的有效热力（USDT）：
 * - 已进入 `TP1_BANKED_BE` / `SHELF2_LOCKED_TP1` 或当前止损已在开仓价以上 → 热力为 `0`（免费奔跑槽位）；
 * - 仍在 `INITIAL` 阶段 → 返回估算最坏止损风险（含 0.10% 费 + 0.05% 滑点）。
 */
export function computeSniperPositionActiveHeatUsd(input: {
  side: PositionSide;
  entryPrice: number;
  quantity: number;
  stopLoss: number | null | undefined;
  plan?: PersistedSniperPositionPlan | null;
}): number {
  const { side, entryPrice, quantity, stopLoss, plan } = input;
  if (plan && (plan.stage === 'TP1_BANKED_BE' || plan.stage === 'SHELF2_LOCKED_TP1')) {
    return 0;
  }
  if (isPositionStopAtBreakeven({ side, entryPrice, stopLoss })) {
    return 0;
  }
  if (plan && Number.isFinite(plan.initialRiskUsd) && plan.initialRiskUsd > 0) {
    const qtyScale =
      plan.initialQty > 0 && quantity > 0 ? Math.min(1, quantity / plan.initialQty) : 1;
    return Number((plan.initialRiskUsd * qtyScale).toFixed(4));
  }
  if (stopLoss && stopLoss > 0 && entryPrice > 0 && quantity > 0) {
    const slDist = Math.abs(entryPrice - stopLoss);
    const riskPerUnit = slDist + 0.0005 * (entryPrice + stopLoss) + 0.0005 * entryPrice;
    return Number((quantity * riskPerUnit).toFixed(4));
  }
  return 0;
}
