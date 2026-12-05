/**
 * 出入金（`TRANSFER`）感知的资金加权高水位（Modified High-Water Mark）。
 *
 * ## 解决的真实痛点
 *
 * 原来总回撤熔断（`checkCircuitBreakers`）与 CPPI 动态降档直接用
 * `MAX(account_equity - account_unrealized_pnl)` 作为高水位，不扣除交易所出入金：
 *
 * ```
 *   1,000 U 盈利到 2,000 U（高水位 2,000 U）
 *     → 用户把 1,000 U 利润转去现货（TRANSFER = -1,000 U，余额回到 1,000 U）
 *     → 系统算回撤 (2000 - 1000) / 2000 = 50% → 误触发 40% 总回撤熔断永久停开新仓！
 * ```
 *
 * ## 资金加权修正规则（Modified-HWM，兼顾不误报与防绕过）
 *
 * 1. **纯交易盈亏**：`HWM = max(HWM, realizedBalance)`（行为与原逻辑完全一致）。
 * 2. **出金（`ΔC < 0`）**：按比例缩放 `HWM_post = HWM_pre × (E_post / E_pre)`：
 *    - 处于高点盈利提现（`2000 → 1000`）：`2000 × (1000/2000) = 1000`，回撤保持 `0%`；
 *    - 处于亏损中提现（`1000 → 800 [-20%]`，再提 `300 → 500`）：`1000 × (500/800) = 625`，
 *      回撤精确维持 `20%`（既不因提现放大假回撤，也绝不允许靠提现抹掉真实交易回撤）。
 * 3. **入金（`ΔC > 0`）**：等额平移 `HWM_post = max(HWM_pre + ΔC, E_post)`：
 *    - 处于高点入金（`1000 + 1000 → 2000`）：高水位平滑抬至 `2000`，回撤 `0%`；
 *    - 小资金测试回撤后追加正式资金（`50 → 25`，再充 `5000 → 5025`）：高水位 `5050`，
 *      真实美元亏损仍是 `$25`（占 `0.50%`），不会把 `$25` 放大成假亏损 `$5,000` 锁死账户。
 * 4. **非结算资产划转忽略**（如转入 `BNB` 抵扣手续费）：只响应 `isSettlementAsset(asset)`。
 */
import { isSettlementAsset } from '../binance/income.js';

export const HIGH_WATER_STATE_KEY_PREFIX = 'hwm_state:';
const MAX_SEEN_TRANSFER_KEYS = 200;
const MAX_HWM_CHECKPOINTS = 24;
/** 扫描游标相对当前时刻保留 10 分钟安全重叠，吸收交易所 `/income` 索引短暂延迟。 */
export const TRANSFER_SCAN_SAFETY_LAG_MS = 10 * 60 * 1000;
/** 常规补扫最长回看 30 天，避免冷启动时翻扫过长历史。 */
export const TRANSFER_SCAN_MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

export interface TransferIncomeEvent {
  incomeType: string;
  income: string | number;
  asset: string;
  time: number;
  tranId?: number | string;
  symbol?: string;
  tradeId?: string;
}

export interface PersistedHighWaterState {
  /** 经出入金（TRANSFER）校正后的已实现高水位（USDT）。 */
  hwm: number;
  /** 最近一次同步时的已实现钱包余额（account_equity - account_unrealized_pnl）。 */
  lastRealizedBalance: number;
  /** 本状态绑定的 `watermarkResetAt`；一旦用户手动重置高水位则重建状态。 */
  resetAt: string | null;
  /** 历史基线高点对应时刻（ms）；早于或等于该时刻的旧转账已计入基线，不再重复扣减。 */
  baselineTimestampMs: number;
  /** 最近一次触发高水位校正的转账时间戳（ms），0 表示尚未出现转账校正。 */
  lastAdjustmentMs: number;
  /** 上次成功扫过 TRANSFER 的安全游标（ms）。 */
  scanCursorMs: number;
  /** 已处理过的 TRANSFER 幂等去重键（保留最近 200 条）。 */
  seenTransferKeys: string[];
  /** 累计感知到的结算资产净出入金（USDT，仅用于可观测性）。 */
  netTransferUsd: number;
  /** 最近一次 HWM 上升时刻（ms）；用于判断 HWM 是否已在 `/income` 延迟到达前被入金后余额提前抬升。 */
  hwmUpdatedAtMs?: number;
  /** 历史 HWM 检查点（按时间升序保留最近 24 条），当 `/income` 延迟到达时回溯转账前真实 HWM，杜绝入金双计。 */
  hwmCheckpoints?: Array<{ atMs: number; hwm: number }>;
  updatedAt: string;
}

export interface ApplyTransfersResult {
  nextState: PersistedHighWaterState;
  appliedCount: number;
  deltaUsd: number;
  previousHwm: number;
  nextHwm: number;
  changed: boolean;
}

export function normalizeResetAt(resetAt: string | null | undefined): string | null {
  if (typeof resetAt !== 'string') return null;
  const trimmed = resetAt.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildTransferKey(event: TransferIncomeEvent): string {
  const tranId = event.tranId !== undefined && event.tranId !== null ? String(event.tranId).trim() : '';
  const time = Number.isFinite(event.time) ? Math.trunc(event.time) : 0;
  const asset = (event.asset ?? '').trim().toUpperCase();
  const amount = Number(event.income);
  const amountStr = Number.isFinite(amount) ? amount.toFixed(8) : String(event.income ?? '');
  return `${tranId}:${time}:${asset}:${amountStr}`;
}

export function parsePersistedHighWaterState(raw: string | undefined): PersistedHighWaterState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const hwm = Number(parsed.hwm);
    const lastRealizedBalance = Number(parsed.lastRealizedBalance);
    const baselineTimestampMs = Number(parsed.baselineTimestampMs);
    const lastAdjustmentMs = Number(parsed.lastAdjustmentMs);
    const scanCursorMs = Number(parsed.scanCursorMs);
    const netTransferUsd = Number(parsed.netTransferUsd ?? 0);
    if (
      !Number.isFinite(hwm) ||
      hwm < 0 ||
      !Number.isFinite(lastRealizedBalance) ||
      lastRealizedBalance < 0 ||
      !Number.isFinite(baselineTimestampMs) ||
      baselineTimestampMs < 0 ||
      !Number.isFinite(lastAdjustmentMs) ||
      lastAdjustmentMs < 0 ||
      !Number.isFinite(scanCursorMs) ||
      scanCursorMs < 0 ||
      !Number.isFinite(netTransferUsd)
    ) {
      return null;
    }
    const seenTransferKeys = Array.isArray(parsed.seenTransferKeys)
      ? parsed.seenTransferKeys.filter((k): k is string => typeof k === 'string' && k.length > 0).slice(-MAX_SEEN_TRANSFER_KEYS)
      : [];
    const resetAt = normalizeResetAt(typeof parsed.resetAt === 'string' ? parsed.resetAt : null);
    const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString();
    const rawHwmUpdatedAtMs = Number(parsed.hwmUpdatedAtMs);
    const hwmUpdatedAtMs =
      Number.isFinite(rawHwmUpdatedAtMs) && rawHwmUpdatedAtMs >= 0 ? rawHwmUpdatedAtMs : 0;
    const hwmCheckpoints = Array.isArray(parsed.hwmCheckpoints)
      ? parsed.hwmCheckpoints
          .filter(
            (c): c is { atMs: number; hwm: number } =>
              Boolean(c) &&
              typeof c === 'object' &&
              Number.isFinite(Number((c as { atMs?: unknown }).atMs)) &&
              Number.isFinite(Number((c as { hwm?: unknown }).hwm)) &&
              Number((c as { hwm?: unknown }).hwm) >= 0,
          )
          .map((c) => ({ atMs: Math.trunc(Number(c.atMs)), hwm: Number(c.hwm) }))
          .slice(-MAX_HWM_CHECKPOINTS)
      : [];
    return {
      hwm,
      lastRealizedBalance,
      resetAt,
      baselineTimestampMs,
      lastAdjustmentMs,
      scanCursorMs,
      seenTransferKeys,
      netTransferUsd,
      ...(hwmUpdatedAtMs > 0 ? { hwmUpdatedAtMs } : {}),
      ...(hwmCheckpoints.length > 0 ? { hwmCheckpoints } : {}),
      updatedAt,
    };
  } catch {
    return null;
  }
}

export function initHighWaterState(input: {
  baselinePeak: number;
  peakTimestampMs: number | null;
  currentRealized: number;
  resetAt: string | null | undefined;
  nowMs?: number;
}): PersistedHighWaterState {
  const nowMs = Number.isFinite(input.nowMs) ? (input.nowMs as number) : Date.now();
  const normalizedReset = normalizeResetAt(input.resetAt);
  const resetMs = normalizedReset ? Date.parse(normalizedReset) : NaN;
  const safeBaseline = Number.isFinite(input.baselinePeak) && input.baselinePeak > 0 ? input.baselinePeak : 0;
  const safeRealized = Number.isFinite(input.currentRealized) && input.currentRealized > 0 ? input.currentRealized : 0;
  const hwm = Math.max(safeBaseline, safeRealized);

  // 仅处理严格晚于历史峰值时刻（或手动重置时刻）的新转账，避免把已体现在基线里的旧入金重复叠加。
  let baselineTimestampMs = nowMs;
  if (input.peakTimestampMs !== null && Number.isFinite(input.peakTimestampMs) && input.peakTimestampMs > 0) {
    baselineTimestampMs = Math.min(input.peakTimestampMs, nowMs);
  } else if (Number.isFinite(resetMs) && resetMs > 0) {
    baselineTimestampMs = Math.min(resetMs, nowMs);
  }

  return {
    hwm,
    lastRealizedBalance: safeRealized,
    resetAt: normalizedReset,
    baselineTimestampMs,
    lastAdjustmentMs: 0,
    scanCursorMs: baselineTimestampMs,
    seenTransferKeys: [],
    netTransferUsd: 0,
    hwmUpdatedAtMs: baselineTimestampMs,
    hwmCheckpoints: [{ atMs: baselineTimestampMs, hwm }],
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/** 计算增量扫描 `/income?incomeType=TRANSFER` 的起始时间（带 10 分钟重叠与 30 天上限）。 */
export function computeTransferScanStartMs(state: PersistedHighWaterState, nowMs = Date.now()): number {
  const lookbackFloor = Math.max(0, nowMs - TRANSFER_SCAN_MAX_LOOKBACK_MS);
  const cursorWithOverlap = Math.max(0, state.scanCursorMs - TRANSFER_SCAN_SAFETY_LAG_MS);
  const base = Math.max(state.baselineTimestampMs, cursorWithOverlap, lookbackFloor);
  return Math.min(base, nowMs);
}

/**
 * 将交易所返回的 `TRANSFER` 流水幂等地应用到高水位状态。
 *
 * - 只处理结算资产（`USDT`/`USDC` 等）且 `time > state.baselineTimestampMs` 的未见转账；
 * - 按时间升序回放：入金等额平移、出金按比例缩放；
 * - 仅在 `fetchSucceeded === true` 时安全推进 `scanCursorMs`（落后当前时刻 10 分钟）。
 */
export function applyTransfersToHighWaterState(
  state: PersistedHighWaterState,
  input: {
    currentRealized: number;
    snapshotPeakAfterAdjustment?: number;
    transfers: readonly TransferIncomeEvent[];
    fetchSucceeded?: boolean;
    nowMs?: number;
  },
): ApplyTransfersResult {
  const nowMs = Number.isFinite(input.nowMs) ? (input.nowMs as number) : Date.now();
  const safeRealized =
    Number.isFinite(input.currentRealized) && input.currentRealized >= 0
      ? input.currentRealized
      : state.lastRealizedBalance;
  const safePostPeak =
    input.snapshotPeakAfterAdjustment !== undefined &&
    Number.isFinite(input.snapshotPeakAfterAdjustment) &&
    input.snapshotPeakAfterAdjustment > 0
      ? input.snapshotPeakAfterAdjustment
      : 0;

  const seen = new Set(state.seenTransferKeys);
  const fresh: Array<{ key: string; amount: number; time: number }> = [];

  for (const ev of input.transfers) {
    if (!ev || ev.incomeType !== 'TRANSFER') continue;
    if (!isSettlementAsset(ev.asset)) continue;
    const amount = Number(ev.income);
    const time = Number(ev.time);
    if (!Number.isFinite(amount) || Math.abs(amount) <= 1e-9) continue;
    if (!Number.isFinite(time) || time <= state.baselineTimestampMs) continue;
    const key = buildTransferKey(ev);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push({ key, amount, time });
  }

  fresh.sort((a, b) => a.time - b.time);

  const previousHwm = state.hwm;
  const prevCheckpoints = Array.isArray(state.hwmCheckpoints) ? state.hwmCheckpoints : [];
  const prevHwmUpdatedAtMs =
    typeof state.hwmUpdatedAtMs === 'number' && Number.isFinite(state.hwmUpdatedAtMs)
      ? state.hwmUpdatedAtMs
      : 0;
  let nextHwm: number;
  let deltaUsd = 0;
  let lastAdjustmentMs = state.lastAdjustmentMs;
  const nextSeenKeys = [...state.seenTransferKeys];

  if (fresh.length === 0) {
    nextHwm = Math.max(state.hwm, safeRealized, safePostPeak);
  } else {
    const firstTransferMs = fresh[0]!.time;
    for (const item of fresh) {
      deltaUsd += item.amount;
      nextSeenKeys.push(item.key);
      if (item.time > lastAdjustmentMs) lastAdjustmentMs = item.time;
    }

    // 反推本批次转账前的已实现余额：E_pre = E_post - Σ(ΔC)
    let bal = Math.max(0, safeRealized - deltaUsd);
    // ⚠️ 严禁把转账后快照峰值 `safePostPeak` 混入转账前 `hwm`（否则入金后会把 +ΔC 双重计入，
    // 瞬间制造 33%–50% 幽灵回撤永久触发总回撤熔断）。
    // 若在 `/income` 到达前（如 30s 监控 `allowNetworkSync:false` 或索引延迟）`state.hwm` 已被入金后余额抬高，
    // 优先从 `hwmCheckpoints` 回溯严格早于 `firstTransferMs` 的真实 HWM。
    let preTransferStateHwm = state.hwm;
    if (deltaUsd > 0 && prevHwmUpdatedAtMs >= firstTransferMs) {
      const priorCheckpoint = [...prevCheckpoints]
        .reverse()
        .find((cp) => cp.atMs < firstTransferMs);
      if (priorCheckpoint) {
        preTransferStateHwm = priorCheckpoint.hwm;
      } else {
        // 兼容老状态无检查点：最多按「转账前余额」与「原高水位扣回净入金」较高者保底，绝不双计
        preTransferStateHwm = Math.max(bal, Math.max(0, state.hwm - deltaUsd));
      }
    }
    let hwm = Math.max(preTransferStateHwm, bal);

    for (const item of fresh) {
      if (item.amount > 0) {
        bal += item.amount;
        hwm = Math.max(hwm + item.amount, bal);
      } else {
        const prevBal = bal;
        bal = Math.max(0, bal + item.amount);
        hwm = prevBal > 0 ? hwm * (bal / prevBal) : bal;
      }
    }

    nextHwm = Math.max(hwm, safeRealized);
  }

  // 维护 HWM 检查点：保留转账前历史基线；若本次应用了转账校正，清理 >= firstTransferMs 的未校准临时点
  let nextCheckpoints =
    fresh.length > 0
      ? prevCheckpoints.filter((cp) => cp.atMs < fresh[0]!.time)
      : [...prevCheckpoints];
  const lastCp = nextCheckpoints[nextCheckpoints.length - 1];
  if (!lastCp || Math.abs(lastCp.hwm - nextHwm) > 1e-6 || fresh.length > 0) {
    nextCheckpoints.push({ atMs: nowMs, hwm: nextHwm });
  }
  if (nextCheckpoints.length > MAX_HWM_CHECKPOINTS) {
    nextCheckpoints = nextCheckpoints.slice(-MAX_HWM_CHECKPOINTS);
  }
  const nextHwmUpdatedAtMs =
    fresh.length > 0 || nextHwm > previousHwm + 1e-9
      ? nowMs
      : prevHwmUpdatedAtMs > 0
        ? prevHwmUpdatedAtMs
        : state.baselineTimestampMs;

  let nextScanCursorMs = state.scanCursorMs;
  if (input.fetchSucceeded) {
    const safeAdvance = Math.max(state.baselineTimestampMs, nowMs - TRANSFER_SCAN_SAFETY_LAG_MS);
    nextScanCursorMs = Math.max(nextScanCursorMs, safeAdvance, lastAdjustmentMs);
  } else if (lastAdjustmentMs > nextScanCursorMs) {
    nextScanCursorMs = lastAdjustmentMs;
  }

  const trimmedSeen = nextSeenKeys.slice(-MAX_SEEN_TRANSFER_KEYS);
  const nextNetTransfer = state.netTransferUsd + deltaUsd;
  const changed =
    fresh.length > 0 ||
    Math.abs(nextHwm - state.hwm) > 1e-9 ||
    Math.abs(safeRealized - state.lastRealizedBalance) > 1e-6 ||
    nextScanCursorMs - state.scanCursorMs >= 60_000;

  return {
    nextState: {
      hwm: nextHwm,
      lastRealizedBalance: safeRealized,
      resetAt: state.resetAt,
      baselineTimestampMs: state.baselineTimestampMs,
      lastAdjustmentMs,
      scanCursorMs: nextScanCursorMs,
      seenTransferKeys: trimmedSeen,
      netTransferUsd: nextNetTransfer,
      hwmUpdatedAtMs: nextHwmUpdatedAtMs,
      hwmCheckpoints: nextCheckpoints,
      updatedAt: new Date(nowMs).toISOString(),
    },
    appliedCount: fresh.length,
    deltaUsd,
    previousHwm,
    nextHwm,
    changed,
  };
}
