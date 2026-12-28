/**
 * AutoQuant V4.5 实时未结资金费引擎（`packages/server/src/v4/fundingAccrual.ts`）
 *
 * 设计红线（#243 §3.1，0 重复计账 · 0 HTTP 阻塞 · 0 权重尖峰）：
 *   1. 与平仓结算 100% 同源：直接复用 `../binance/paperWallet.js` 的 `sumActualPaperFundingFee`，
 *      按左开右闭区间 `(opened_at, nowMs]` 与 `quantity * entry_price` 计算未结资金费；
 *   2. 严格守恒防双计：仅统计当前 `status = 'open'` 的持仓；平仓瞬间持仓移出 open 集合
 *      （未结资金费归 0），同时 `closeBooking` 将 `(opened_at, closed_at]` 写入 `trades.funding_fee`
 *      计入 `realizedPnl`，净值在平仓边界完全连续无跳变；
 *   3. 0ms 同步读 + 异步预热：HTTP 路由（`/v4-state`、`/stats`、`/positions`、`/account`）
 *      仅调 `computeOpenAccruedFundingSync` 读内存缓存，绝不阻塞 HTTP；
 *   4. 按交易所隔离（`${exchangeKey}:${symbol}`），TTL 对齐整点 `:00:08` 且封顶 15 分钟，
 *      并发单飞去重（6 台 V4 仅 ~12–16 权重/小时）。
 */

import { normalizeSymbol } from '@aq/shared';

import {
  sumActualPaperFundingFee,
  type PaperFundingHistoryPoint,
} from '../binance/paperWallet.js';
import type { MarketPort } from '../market/port.js';
import {
  computeNext1hFundingCacheExpiryMs,
  mapWithConcurrency,
  normalizeV4ExchangeKey,
  type FundingHistoryCapableMarket,
} from './marketDataCache.js';

export const V4_OPEN_FUNDING_CACHE_MAX_TTL_MS = 15 * 60_000;
/** 单标的资金费历史拉取失败后的冷却退避（60s），避免高频 HTTP 轮询持续轰炸失败标的。 */
export const V4_OPEN_FUNDING_FAILURE_BACKOFF_MS = 60_000;
/** 上限收紧至 40 天（960 小时 < 单次 `limit=1000`），确保 1h 结算周期币种永不静默截断。 */
const MAX_LOOKBACK_MS = 40 * 24 * 3_600_000;
const DEFAULT_LOOKBACK_MS = 7 * 24 * 3_600_000;

interface OpenFundingCacheEntry {
  history: PaperFundingHistoryPoint[];
  /** 已覆盖的最早时间戳（ms），若新持仓更早开仓则触发补拉。 */
  coveredFromMs: number;
  expiresAtMs: number;
}

const openFundingCache = new Map<string, OpenFundingCacheEntry>();
const openFundingInFlight = new Map<string, Promise<boolean>>();
const openFundingFailUntil = new Map<string, number>();

/** 同时兼容数据库行（snake_case）与视图模型（camelCase）的开放持仓输入形状。 */
export interface OpenFundingPositionInput {
  symbol: string;
  side: 'long' | 'short' | string;
  quantity: number;
  entry_price?: number;
  entryPrice?: number;
  opened_at?: string;
  openedAt?: string;
  /** 可选实时名义额（仅 `estimateDailyFundingUsd` 优先使用，未结资金费严格按 `quantity * entryPrice` 对齐平仓口径）。 */
  notional?: number;
}

export interface OpenAccruedFundingResult {
  /** 所有当前开放持仓实时累计未结资金费合计（USDT，收息正、付息负）。 */
  totalAccruedUsd: number;
  /** 按规范化标的聚合的实时未结资金费明细（USDT）。 */
  bySymbol: Map<string, number>;
  /** 累计统计到的历史结算次数。 */
  totalSettlements: number;
  /** 全部开放持仓均命中完整缓存历史时为 `'exact_history'`，否则为 `'estimated'`。 */
  source: 'exact_history' | 'estimated';
  /** 缓存未命中、已过期或历史起点不足，建议异步后台预热的标的列表。 */
  missingSymbols: string[];
}

function cacheKey(exchangeKey: string, symbol: string): string {
  const ex = normalizeV4ExchangeKey(exchangeKey);
  const sym = normalizeSymbol(symbol) || symbol.trim().toUpperCase();
  return `${ex}:${sym}`;
}

function mergeHistoryPoints(
  existing: readonly PaperFundingHistoryPoint[] | undefined,
  incoming: readonly PaperFundingHistoryPoint[],
): PaperFundingHistoryPoint[] {
  const bySec = new Map<number, PaperFundingHistoryPoint>();
  if (existing) {
    for (const p of existing) {
      if (!Number.isFinite(p.fundingTime) || !Number.isFinite(p.fundingRate)) continue;
      bySec.set(Math.round(p.fundingTime / 1000), p);
    }
  }
  for (const p of incoming) {
    if (!Number.isFinite(p.fundingTime) || !Number.isFinite(p.fundingRate)) continue;
    bySec.set(Math.round(p.fundingTime / 1000), p);
  }
  return [...bySec.values()].sort((a, b) => a.fundingTime - b.fundingTime);
}

/**
 * 0ms 同步计算所有当前开放持仓的实时累计未结资金费（严格复用 `sumActualPaperFundingFee`）。
 *
 * - 冷缓存或过期标的绝不阻塞 HTTP：仍复用已有内存历史（若有）并写入 `missingSymbols` 供异步预热；
 * - 若不存在任何开放持仓，返回 `totalAccruedUsd = 0` 且 `source = 'exact_history'`。
 */
export function computeOpenAccruedFundingSync(input: {
  exchangeKey: string;
  positions: readonly OpenFundingPositionInput[];
  nowMs?: number;
}): OpenAccruedFundingResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const exKey = normalizeV4ExchangeKey(input.exchangeKey);

  let totalAccruedUsd = 0;
  let totalSettlements = 0;
  const bySymbol = new Map<string, number>();
  const missingSet = new Set<string>();
  let anyCold = false;

  for (const pos of input.positions) {
    const sym = normalizeSymbol(pos.symbol);
    if (!sym) continue;
    const side = pos.side === 'long' ? 'long' : pos.side === 'short' ? 'short' : null;
    if (!side) continue;
    const entryPrice = pos.entryPrice ?? pos.entry_price ?? 0;
    const openedAt = pos.openedAt ?? pos.opened_at ?? '';
    if (!Number.isFinite(pos.quantity) || pos.quantity <= 0) continue;
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;
    if (!openedAt) continue;

    const openedMs = Date.parse(openedAt);
    if (!Number.isFinite(openedMs)) continue;

    const key = cacheKey(exKey, sym);
    const failUntil = openFundingFailUntil.get(key) ?? 0;
    const inBackoff = failUntil > nowMs;
    const entry = openFundingCache.get(key);
    if (!entry) {
      anyCold = true;
      if (!inBackoff) missingSet.add(sym);
      if (!bySymbol.has(sym)) bySymbol.set(sym, 0);
      continue;
    }
    const effectiveOpenedMs = Math.max(openedMs, nowMs - MAX_LOOKBACK_MS);
    if (!inBackoff && (entry.expiresAtMs <= nowMs || effectiveOpenedMs < entry.coveredFromMs - 60_000)) {
      missingSet.add(sym);
    }

    const notional = pos.quantity * entryPrice;
    const res = sumActualPaperFundingFee({
      side,
      notional,
      openedAt,
      closedAt: nowIso,
      history: entry.history,
    });
    totalAccruedUsd += res.fundingFee;
    totalSettlements += res.settlements;
    bySymbol.set(sym, (bySymbol.get(sym) ?? 0) + res.fundingFee);
  }

  return {
    totalAccruedUsd,
    bySymbol,
    totalSettlements,
    source: anyCold ? 'estimated' : 'exact_history',
    missingSymbols: [...missingSet].sort(),
  };
}

/**
 * 异步预热指定开放持仓标的的历史资金费缓存（单飞去重 + 整点 `:00:08` / 15m TTL + Fail-Open）。
 */
export async function warmOpenFundingHistory(input: {
  exchangeKey: string;
  market: MarketPort;
  symbols: readonly string[];
  oldestOpenedAtMs: number;
  nowMs?: number;
  concurrency?: number;
}): Promise<{ warmed: number; failed: number }> {
  const capable = input.market as FundingHistoryCapableMarket;
  if (typeof capable.fundingRateHistory !== 'function') {
    return { warmed: 0, failed: 0 };
  }

  const nowMs = input.nowMs ?? Date.now();
  const exKey = normalizeV4ExchangeKey(input.exchangeKey);
  const uniqSyms = [
    ...new Set(input.symbols.map((s) => normalizeSymbol(s)).filter((s): s is string => Boolean(s))),
  ];
  if (uniqSyms.length === 0) return { warmed: 0, failed: 0 };

  const rawStart =
    Number.isFinite(input.oldestOpenedAtMs) && input.oldestOpenedAtMs > 0
      ? Math.min(input.oldestOpenedAtMs, nowMs - 24 * 3_600_000) - 3_600_000
      : nowMs - DEFAULT_LOOKBACK_MS;
  const startTime = Math.max(nowMs - MAX_LOOKBACK_MS, rawStart);

  let warmed = 0;
  let failed = 0;

  await mapWithConcurrency(uniqSyms, input.concurrency ?? 4, async (sym) => {
    const key = cacheKey(exKey, sym);
    const failUntil = openFundingFailUntil.get(key);
    if (failUntil !== undefined) {
      if (failUntil > nowMs) {
        failed += 1;
        return;
      }
      openFundingFailUntil.delete(key);
    }

    const existing = openFundingCache.get(key);
    if (
      existing &&
      existing.expiresAtMs > nowMs &&
      existing.coveredFromMs <= startTime + 60_000
    ) {
      warmed += 1;
      return;
    }

    const inflight = openFundingInFlight.get(key);
    if (inflight) {
      const ok = await inflight;
      if (ok) warmed += 1;
      else failed += 1;
      return;
    }

    const req = capable
      .fundingRateHistory!(sym, startTime, nowMs, 1000)
      .then((rows) => {
        const merged = mergeHistoryPoints(existing?.history, rows);
        const storedAt = input.nowMs ?? Date.now();
        openFundingFailUntil.delete(key);
        openFundingCache.set(key, {
          history: merged,
          coveredFromMs: existing ? Math.min(existing.coveredFromMs, startTime) : startTime,
          expiresAtMs: computeNext1hFundingCacheExpiryMs(
            storedAt,
            8_000,
            V4_OPEN_FUNDING_CACHE_MAX_TTL_MS,
          ),
        });
        return true;
      })
      .catch(() => {
        const failedAt = input.nowMs ?? Date.now();
        openFundingFailUntil.set(key, failedAt + V4_OPEN_FUNDING_FAILURE_BACKOFF_MS);
        return false;
      })
      .finally(() => {
        openFundingInFlight.delete(key);
      });

    openFundingInFlight.set(key, req);
    const ok = await req;
    if (ok) warmed += 1;
    else failed += 1;
  });

  return { warmed, failed };
}

/**
 * 按当前开放持仓与最新资金费率估算组合日均资金费收支（USDT/天，收息为正、付息为负）。
 *
 * 默认按 8 小时结算（`settlementsPerDay = 3`）：
 *   - 多头遇到负费率收息（`-1 × notional × rate` > 0），遇到正费率付息；
 *   - 空头遇到正费率收息（`+1 × notional × rate` > 0），遇到负费率付息。
 */
export function estimateDailyFundingUsd(
  positions: readonly OpenFundingPositionInput[],
  fundingRateBySym: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  settlementsPerDay = 3,
): number {
  const mult = Number.isFinite(settlementsPerDay) && settlementsPerDay > 0 ? settlementsPerDay : 3;
  let totalDailyUsd = 0;

  for (const pos of positions) {
    const sym = normalizeSymbol(pos.symbol);
    if (!sym) continue;
    const side = pos.side === 'long' ? 'long' : pos.side === 'short' ? 'short' : null;
    if (!side) continue;

    const rate =
      fundingRateBySym instanceof Map
        ? fundingRateBySym.get(sym)
        : (fundingRateBySym as Readonly<Record<string, number>>)[sym];
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate === 0) continue;

    const entryPrice = pos.entryPrice ?? pos.entry_price ?? 0;
    const fallbackNotional =
      Number.isFinite(pos.quantity) && pos.quantity > 0 && Number.isFinite(entryPrice) && entryPrice > 0
        ? pos.quantity * entryPrice
        : 0;
    const notional =
      pos.notional !== undefined && Number.isFinite(pos.notional) && pos.notional > 0
        ? pos.notional
        : fallbackNotional;
    if (!(notional > 0)) continue;

    const sign = side === 'long' ? -1 : 1;
    totalDailyUsd += sign * notional * rate * mult;
  }

  return totalDailyUsd;
}

/** 清空开放持仓资金费历史缓存（仅供单测隔离使用）。 */
export function clearV4OpenFundingCacheForTest(): void {
  openFundingCache.clear();
  openFundingInFlight.clear();
  openFundingFailUntil.clear();
}
