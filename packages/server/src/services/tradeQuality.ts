/**
 * 交易质量诊断 & 平仓后反事实行情复盘引擎（`packages/server/src/services/tradeQuality.ts`）
 *
 * 目标：用真实账本与客观 K 线回答「钱到底是怎么赚的、怎么亏的」——
 *   1. 按平仓原因归因（定位最大漏水口，例如过早主动平仓 / 频繁止损 / 时间止损）；
 *   2. 按入场订单类型归因（MARKET vs LIMIT 实盘表现对比）；
 *   3. 按标的净盈亏与平均持仓时长排行（揪出反复失血的黑洞币与真正能赚钱的强势币）；
 *   4. 手续费吞噬比、盈亏比（Payoff Ratio）与盈利因子（Profit Factor）；
 *   5. 平仓后 +4h / +12h 反事实 K 线回验（判断离场是「及时躲坑」还是「过早下车」，并单独统计 AI 主动平仓命中率）。
 */

import {
  AiNativePlaybookLabels,
  closeReasonLabel,
  isAiNative,
  normalizeAiNativePlaybook,
  type AiSkippedOutcomeVerdict,
  type AiSkippedOutcomeView,
  type CloseReasonBreakdown,
  type CounterfactualSummary,
  type CounterfactualVerdict,
  type EntryTypeBreakdown,
  type Kline,
  type PositionSide,
  type SymbolLeakRow,
  type TradeCounterfactualView,
  type TradeQualityEntryTier,
  type TradeQualityInsight,
  type TradeQualityPlaybookCounterfactualRow,
  type TradeQualityReport,
  type TradeQualitySideTierRow,
} from '@aq/shared';

import { getDb } from '../db/index.js';
import { createLogger } from '../logger.js';
import { AI500_DEFAULTS } from '../radar/ai500.js';
import {
  runDelayedCounterfactualReview,
  type DelayedCounterfactualReviewDeps,
} from '../ainative/reflection.js';

/** 按剧本（`playbook`）拆解的 `ai_native` 成交归因行（与前端 `TradeQualityPlaybookRow` 1:1 对齐）。 */
export interface TradeQualityPlaybookRow {
  playbook: string;
  label: string;
  trades: number;
  wins: number;
  winRate: number;
  netPnl: number;
  avgPnl: number;
  profitFactor: number | null;
  fees: number;
}

export type TradeQualityReportWithPlaybook = TradeQualityReport & {
  byPlaybook?: TradeQualityPlaybookRow[];
};
import { agentMemory } from '../store/agentStore.js';
import {
  aiSkippedOutcomes,
  aiTrajectories,
  type UpdateAiSkippedOutcomeEvalInput,
} from '../store/aiNativeStore.js';
import { traders } from '../store/repositories.js';

const log = createLogger('analytics');

const FOUR_HOURS_MS = 4 * 3_600_000;
const TWELVE_HOURS_MS = 12 * 3_600_000;
const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000;

export interface CounterfactualEvaluation {
  price4h: number | null;
  price12h: number | null;
  delta4hPct: number | null;
  delta12hPct: number | null;
  mfeAfter12hPct: number | null;
  maeAfter12hPct: number | null;
  verdict: CounterfactualVerdict;
}

export interface PostExitTradeInput {
  side: PositionSide;
  exitPrice: number;
  closedAt: string;
  closeReason: string;
}

export interface DiagnosticTradeRow {
  id: number;
  symbol: string;
  side: PositionSide;
  pnl: number;
  fee: number;
  entryFee: number;
  fundingFee: number;
  netPnl: number;
  closeReason: string;
  openedAt: string;
  closedAt: string;
  entryOrderType?: string | null;
  playbook?: string | null;
  /** 可选：来自 `managed_theses.entry_tier`（缺省按 `'unknown'` 归组）。 */
  entryTier?: string | null;
}

function normalizeQualityEntryTier(raw: string | null | undefined, score?: number | null): TradeQualityEntryTier {
  if (raw === 'strong' || raw === 'watch' || raw === 'skip') return raw;
  if (typeof score === 'number' && Number.isFinite(score)) {
    if (score >= AI500_DEFAULTS.strongThreshold) return 'strong';
    if (score >= AI500_DEFAULTS.watchThreshold) return 'watch';
    return 'skip';
  }
  return 'unknown';
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return round2(med);
}

function computeMean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return round2(sum / values.length);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** 计算相对离场价的方向性涨跌幅（正数 = 原方向继续有利运行；负数 = 反向走坏）。 */
function directionalDeltaPct(side: PositionSide, exitPrice: number, targetPrice: number): number {
  if (!(exitPrice > 0) || !Number.isFinite(targetPrice)) return 0;
  const raw = ((targetPrice - exitPrice) / exitPrice) * 100;
  return side === 'long' ? raw : -raw;
}

function formatCounterfactualDetail(
  verdict: CounterfactualVerdict,
  delta4hPct: number | null,
  delta12hPct: number | null,
): string {
  const fmt = (v: number | null): string =>
    v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
  if (verdict === 'cut_winner') {
    return `离场后继续顺行（+4h ${fmt(delta4hPct)} / +12h ${fmt(delta12hPct)}），疑似过早下车`;
  }
  if (verdict === 'saved_loss') {
    return `离场后行情逆转（+4h ${fmt(delta4hPct)} / +12h ${fmt(delta12hPct)}），成功躲过继续回撤`;
  }
  return `离场后横盘震荡（+4h ${fmt(delta4hPct)} / +12h ${fmt(delta12hPct)}），离场时机中性`;
}

/**
 * 纯函数：基于平仓后 `[closedAt, closedAt + 12h]` 的 1h K 线计算 +4h/+12h 反事实表现与裁决。
 */
export function evaluatePostExitKlines(
  trade: PostExitTradeInput,
  klines1h: readonly Kline[],
  nowMs: number = Date.now(),
): CounterfactualEvaluation | null {
  const closedMs = Date.parse(trade.closedAt);
  if (!Number.isFinite(closedMs) || !(trade.exitPrice > 0)) return null;
  if (nowMs - closedMs < FOUR_HOURS_MS) return null;

  const afterBars = klines1h
    .filter((k) => k.closeTime > closedMs && k.openTime <= closedMs + TWELVE_HOURS_MS + 3_600_000)
    .sort((a, b) => a.openTime - b.openTime);

  if (afterBars.length === 0) return null;

  const target4h = closedMs + FOUR_HOURS_MS;
  const target12h = closedMs + TWELVE_HOURS_MS;

  const bar4h =
    afterBars.find((k) => k.closeTime >= target4h) ??
    (afterBars.length >= 4 ? afterBars[3] : afterBars[afterBars.length - 1]);

  const has12hElapsed = nowMs - closedMs >= TWELVE_HOURS_MS;
  const bar12h = has12hElapsed
    ? afterBars.find((k) => k.closeTime >= target12h) ??
      (afterBars.length >= 12 ? afterBars[11] : afterBars[afterBars.length - 1])
    : undefined;

  // MFE/MAE 严格只统计平仓之后才开盘的完整 K 线（k.openTime >= closedMs），
  // 避免平仓所在那根 1h K 线的「平仓前 59 分钟」高低点污染平仓后反事实极值。
  const strictPostBars = afterBars.filter((k) => k.openTime >= closedMs && k.openTime <= target12h);
  const windowBars =
    strictPostBars.length > 0 ? strictPostBars : afterBars.filter((k) => k.openTime <= target12h);
  let maxFav = 0;
  let maxAdv = 0;
  for (const bar of windowBars) {
    if (trade.side === 'long') {
      maxFav = Math.max(maxFav, ((bar.high - trade.exitPrice) / trade.exitPrice) * 100);
      maxAdv = Math.max(maxAdv, ((trade.exitPrice - bar.low) / trade.exitPrice) * 100);
    } else {
      maxFav = Math.max(maxFav, ((trade.exitPrice - bar.low) / trade.exitPrice) * 100);
      maxAdv = Math.max(maxAdv, ((bar.high - trade.exitPrice) / trade.exitPrice) * 100);
    }
  }

  const price4h = bar4h ? bar4h.close : null;
  const price12h = bar12h ? bar12h.close : null;
  const delta4hPct = price4h !== null ? round2(directionalDeltaPct(trade.side, trade.exitPrice, price4h)) : null;
  const delta12hPct =
    price12h !== null ? round2(directionalDeltaPct(trade.side, trade.exitPrice, price12h)) : null;
  const mfeAfter12hPct = windowBars.length > 0 ? round2(Math.max(0, maxFav)) : null;
  const maeAfter12hPct = windowBars.length > 0 ? round2(Math.max(0, maxAdv)) : null;

  const anchor = delta12hPct ?? delta4hPct ?? 0;
  let verdict: CounterfactualVerdict = 'neutral';
  // 触发止盈（take_profit）与分批减仓锁利（manual_partial，底仓仍继续持盈）均不判定为「过早下车」
  if (
    trade.closeReason !== 'take_profit' &&
    trade.closeReason !== 'manual_partial' &&
    (anchor >= 1.5 || (mfeAfter12hPct !== null && mfeAfter12hPct >= 2.5 && anchor >= 0.5))
  ) {
    verdict = 'cut_winner';
  } else if (
    anchor <= -1.5 ||
    (maeAfter12hPct !== null && maeAfter12hPct >= 2.5 && anchor <= -0.5)
  ) {
    verdict = 'saved_loss';
  }

  return {
    price4h,
    price12h,
    delta4hPct,
    delta12hPct,
    mfeAfter12hPct,
    maeAfter12hPct,
    verdict,
  };
}

/* -------------------------------------------------------------------------- */
/*  SQLite Store (`trade_counterfactuals`)                                     */
/* -------------------------------------------------------------------------- */

interface CounterfactualDbRow {
  trade_id: number;
  trader_id: number;
  symbol: string;
  side: string;
  exit_price: number;
  closed_at: string;
  price_4h: number | null;
  price_12h: number | null;
  delta_4h_pct: number | null;
  delta_12h_pct: number | null;
  mfe_after_12h_pct: number | null;
  mae_after_12h_pct: number | null;
  verdict: string;
  evaluated_at: string;
  close_reason: string;
  net_pnl: number;
}

interface PendingTradeDbRow {
  id: number;
  symbol: string;
  side: string;
  entry_price: number;
  exit_price: number;
  net_pnl: number;
  opened_at: string;
  closed_at: string;
  close_reason: string;
  playbook: string | null;
}

export const tradeCounterfactualsStore = {
  listByTrader(traderId: number, sinceIso?: string, limit = 2000): TradeCounterfactualView[] {
    const db = getDb();
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 2000);
    const rows = sinceIso
      ? db.all<CounterfactualDbRow>(
          `SELECT cf.trade_id, cf.trader_id, cf.symbol, cf.side, cf.exit_price, cf.closed_at,
                  cf.price_4h, cf.price_12h, cf.delta_4h_pct, cf.delta_12h_pct,
                  cf.mfe_after_12h_pct, cf.mae_after_12h_pct, cf.verdict, cf.evaluated_at,
                  t.close_reason, t.net_pnl
             FROM trade_counterfactuals cf
             JOIN trades t ON t.id = cf.trade_id
            WHERE cf.trader_id = ? AND cf.closed_at >= ?
            ORDER BY cf.closed_at DESC, cf.trade_id DESC
            LIMIT ?`,
          traderId,
          sinceIso,
          safeLimit,
        )
      : db.all<CounterfactualDbRow>(
          `SELECT cf.trade_id, cf.trader_id, cf.symbol, cf.side, cf.exit_price, cf.closed_at,
                  cf.price_4h, cf.price_12h, cf.delta_4h_pct, cf.delta_12h_pct,
                  cf.mfe_after_12h_pct, cf.mae_after_12h_pct, cf.verdict, cf.evaluated_at,
                  t.close_reason, t.net_pnl
             FROM trade_counterfactuals cf
             JOIN trades t ON t.id = cf.trade_id
            WHERE cf.trader_id = ?
            ORDER BY cf.closed_at DESC, cf.trade_id DESC
            LIMIT ?`,
          traderId,
          safeLimit,
        );

    return rows.map((r) => {
      const verdict: CounterfactualVerdict =
        r.verdict === 'saved_loss' || r.verdict === 'cut_winner' ? r.verdict : 'neutral';
      return {
        tradeId: r.trade_id,
        symbol: r.symbol,
        side: r.side === 'short' ? 'short' : 'long',
        closeReason: r.close_reason,
        netPnl: r.net_pnl,
        exitPrice: r.exit_price,
        closedAt: r.closed_at,
        price4h: r.price_4h,
        price12h: r.price_12h,
        delta4hPct: r.delta_4h_pct,
        delta12hPct: r.delta_12h_pct,
        mfeAfter12hPct: r.mfe_after_12h_pct,
        maeAfter12hPct: r.mae_after_12h_pct,
        verdict,
        detail: formatCounterfactualDetail(verdict, r.delta_4h_pct, r.delta_12h_pct),
        evaluatedAt: r.evaluated_at,
      };
    });
  },

  upsert(input: {
    tradeId: number;
    traderId: number;
    symbol: string;
    side: PositionSide;
    exitPrice: number;
    closedAt: string;
    evaluation: CounterfactualEvaluation;
    evaluatedAt?: string;
  }): void {
    const db = getDb();
    db.run(
      `INSERT INTO trade_counterfactuals (
         trade_id, trader_id, symbol, side, exit_price, closed_at,
         price_4h, price_12h, delta_4h_pct, delta_12h_pct,
         mfe_after_12h_pct, mae_after_12h_pct, verdict, evaluated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(trade_id) DO UPDATE SET
         price_4h = excluded.price_4h,
         price_12h = excluded.price_12h,
         delta_4h_pct = excluded.delta_4h_pct,
         delta_12h_pct = excluded.delta_12h_pct,
         mfe_after_12h_pct = excluded.mfe_after_12h_pct,
         mae_after_12h_pct = excluded.mae_after_12h_pct,
         verdict = excluded.verdict,
         evaluated_at = excluded.evaluated_at`,
      input.tradeId,
      input.traderId,
      input.symbol,
      input.side,
      input.exitPrice,
      input.closedAt,
      input.evaluation.price4h,
      input.evaluation.price12h,
      input.evaluation.delta4hPct,
      input.evaluation.delta12hPct,
      input.evaluation.mfeAfter12hPct,
      input.evaluation.maeAfter12hPct,
      input.evaluation.verdict,
      input.evaluatedAt ?? new Date().toISOString(),
    );
  },

  /**
   * 找出所有存在待回验平仓成交的机器人 ID（运行中机器人优先），供后台调度器逐个追平。
   */
  listTradersWithPending(nowMs: number = Date.now(), limit = 50): Array<{ traderId: number; pendingCount: number }> {
    const db = getDb();
    const cutoff4h = new Date(nowMs - FOUR_HOURS_MS).toISOString();
    const cutoff12h = new Date(nowMs - TWELVE_HOURS_MS).toISOString();
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 200);
    const rows = db.all<{ trader_id: number; cnt: number }>(
      `SELECT t.trader_id, COUNT(*) AS cnt
         FROM trades t
         JOIN traders tr ON tr.id = t.trader_id
         LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
        WHERE t.closed_at <= ?
          AND (cf.trade_id IS NULL OR (cf.price_12h IS NULL AND t.closed_at <= ?))
        GROUP BY t.trader_id
        ORDER BY CASE WHEN tr.status = 'running' THEN 0 ELSE 1 END ASC, MAX(t.closed_at) DESC
        LIMIT ?`,
      cutoff4h,
      cutoff12h,
      safeLimit,
    );
    return rows.map((r) => ({ traderId: r.trader_id, pendingCount: Number(r.cnt ?? 0) }));
  },

  /** 查找平仓满 4 小时仍未回验，或满 12 小时仍缺 12h 数据的成交行。 */
  findPendingTrades(
    traderId: number,
    nowMs: number = Date.now(),
    sinceIso?: string,
    limit = 12,
  ): PendingTradeDbRow[] {
    const db = getDb();
    const cutoff4h = new Date(nowMs - FOUR_HOURS_MS).toISOString();
    const cutoff12h = new Date(nowMs - TWELVE_HOURS_MS).toISOString();
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);

    if (sinceIso) {
      return db.all<PendingTradeDbRow>(
        `SELECT t.id, t.symbol, t.side, t.entry_price, t.exit_price, t.net_pnl,
                t.opened_at, t.closed_at, t.close_reason, t.playbook
           FROM trades t
           LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
          WHERE t.trader_id = ?
            AND t.closed_at >= ?
            AND t.closed_at <= ?
            AND (cf.trade_id IS NULL OR (cf.price_12h IS NULL AND t.closed_at <= ?))
          ORDER BY t.closed_at DESC, t.id DESC
          LIMIT ?`,
        traderId,
        sinceIso,
        cutoff4h,
        cutoff12h,
        safeLimit,
      );
    }

    return db.all<PendingTradeDbRow>(
      `SELECT t.id, t.symbol, t.side, t.entry_price, t.exit_price, t.net_pnl,
              t.opened_at, t.closed_at, t.close_reason, t.playbook
         FROM trades t
         LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
        WHERE t.trader_id = ?
          AND t.closed_at <= ?
          AND (cf.trade_id IS NULL OR (cf.price_12h IS NULL AND t.closed_at <= ?))
        ORDER BY t.closed_at DESC, t.id DESC
        LIMIT ?`,
      traderId,
      cutoff4h,
      cutoff12h,
      safeLimit,
    );
  },

  countPending(traderId: number, nowMs: number = Date.now(), sinceIso?: string): number {
    const db = getDb();
    const cutoff4h = new Date(nowMs - FOUR_HOURS_MS).toISOString();
    const cutoff12h = new Date(nowMs - TWELVE_HOURS_MS).toISOString();
    const row = sinceIso
      ? db.get<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt
             FROM trades t
             LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
            WHERE t.trader_id = ?
              AND t.closed_at >= ?
              AND t.closed_at <= ?
              AND (cf.trade_id IS NULL OR (cf.price_12h IS NULL AND t.closed_at <= ?))`,
          traderId,
          sinceIso,
          cutoff4h,
          cutoff12h,
        )
      : db.get<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt
             FROM trades t
             LEFT JOIN trade_counterfactuals cf ON cf.trade_id = t.id
            WHERE t.trader_id = ?
              AND t.closed_at <= ?
              AND (cf.trade_id IS NULL OR (cf.price_12h IS NULL AND t.closed_at <= ?))`,
          traderId,
          cutoff4h,
          cutoff12h,
        );
    return Number(row?.cnt ?? 0);
  },
};

export type FetchKlines1hInRange = (
  symbol: string,
  startTime: number,
  endTime: number,
) => Promise<Kline[]>;

export interface BackfillCounterfactualsResult {
  evaluated: number;
  failed: number;
  skippedEmpty: number;
  failedTradeIds: number[];
}

/**
 * 对待评估的平仓成交执行有界异步回填（单笔隔离错误，绝不抛穿）。
 *
 * `skipTradeIds` 用于跳过近期拉取失败/已下架无 K 线的标的，防止单笔死标永远卡住队列头。
 */
export async function backfillTradeCounterfactuals(
  traderId: number,
  fetchKlines1h: FetchKlines1hInRange,
  options?: {
    maxTrades?: number;
    nowMs?: number;
    sinceIso?: string;
    delayMs?: number;
    skipTradeIds?: ReadonlySet<number>;
    reviewModel?: DelayedCounterfactualReviewDeps['model'];
  },
): Promise<BackfillCounterfactualsResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const maxTrades = Math.min(Math.max(1, Math.trunc(options?.maxTrades ?? 10)), 100);
  const traderRow = traders.get(traderId);
  const isAiNativeTrader = traderRow !== undefined && isAiNative(traderRow.mode);
  const skipSet = options?.skipTradeIds;
  const fetchLimit = skipSet && skipSet.size > 0 ? Math.min(100, maxTrades + skipSet.size) : maxTrades;
  const rawPending = tradeCounterfactualsStore.findPendingTrades(
    traderId,
    nowMs,
    options?.sinceIso,
    fetchLimit,
  );
  const pending = (skipSet && skipSet.size > 0
    ? rawPending.filter((r) => !skipSet.has(r.id))
    : rawPending
  ).slice(0, maxTrades);

  const delayMs = Math.max(0, Math.trunc(options?.delayMs ?? 0));
  let evaluated = 0;
  let failed = 0;
  let skippedEmpty = 0;
  const failedTradeIds: number[] = [];

  for (let i = 0; i < pending.length; i += 1) {
    const row = pending[i]!;
    const closedMs = Date.parse(row.closed_at);
    if (!Number.isFinite(closedMs)) {
      skippedEmpty += 1;
      failedTradeIds.push(row.id);
      continue;
    }
    if (i > 0 && delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const klines = await fetchKlines1h(
        row.symbol,
        closedMs - 3_600_000,
        Math.min(nowMs, closedMs + TWELVE_HOURS_MS + 3_600_000),
      );
      const evaluation = evaluatePostExitKlines(
        {
          side: row.side === 'short' ? 'short' : 'long',
          exitPrice: row.exit_price,
          closedAt: row.closed_at,
          closeReason: row.close_reason,
        },
        klines,
        nowMs,
      );
      if (evaluation) {
        tradeCounterfactualsStore.upsert({
          tradeId: row.id,
          traderId,
          symbol: row.symbol,
          side: row.side === 'short' ? 'short' : 'long',
          exitPrice: row.exit_price,
          closedAt: row.closed_at,
          evaluation,
        });
        evaluated += 1;

        if (isAiNativeTrader) {
          try {
            const existingMem = agentMemory.getByTradeId(row.id);
            const shouldReview = !existingMem?.verifiedByCf || evaluation.price12h !== null;
            if (shouldReview) {
              const openedMs = Date.parse(row.opened_at);
              const holdMinutes =
                Number.isFinite(openedMs) && closedMs > openedMs
                  ? Math.round((closedMs - openedMs) / 60_000)
                  : null;
              await runDelayedCounterfactualReview(
                { model: options?.reviewModel ?? null },
                {
                  traderId,
                  tradeId: row.id,
                  symbol: row.symbol,
                  side: row.side === 'short' ? 'short' : 'long',
                  entryPrice: Number(row.entry_price ?? 0),
                  exitPrice: Number(row.exit_price ?? 0),
                  netPnl: Number(row.net_pnl ?? 0),
                  closeReason: row.close_reason || 'unknown',
                  playbook: normalizeAiNativePlaybook(row.playbook),
                  regime: aiTrajectories.findRegimeAt(traderId, row.opened_at),
                  holdMinutes,
                  counterfactual: {
                    price4h: evaluation.price4h,
                    price12h: evaluation.price12h,
                    delta4hPct: evaluation.delta4hPct,
                    delta12hPct: evaluation.delta12hPct,
                    mfeAfter12hPct: evaluation.mfeAfter12hPct,
                    maeAfter12hPct: evaluation.maeAfter12hPct,
                    verdict: evaluation.verdict,
                  },
                },
              );
            }
          } catch (reviewErr) {
            log.debug(
              `[counterfactual] ai_native 延迟真相复盘跳过 trade=#${row.id}：${(reviewErr as Error).message}`,
            );
          }
        }
      } else {
        skippedEmpty += 1;
        failedTradeIds.push(row.id);
      }
    } catch (error) {
      failed += 1;
      failedTradeIds.push(row.id);
      log.debug(
        `反事实回验跳过 trader=#${traderId} trade=#${row.id} ${row.symbol}：${(error as Error).message}`,
      );
    }
  }
  return { evaluated, failed, skippedEmpty, failedTradeIds };
}

/**
 * 纯函数：基于放弃决策后的 1h K 线计算 `ai_skipped_outcomes` 的 `+4h / +12h / +24h` 方向性走势与裁决。
 *
 * - `intendedSide === 'long'`：价格上涨 ≥ +1.5% 判 `missed_winner`，下跌 ≤ -1.5% 判 `dodged_loss`；
 * - `intendedSide === 'short'`：价格下跌 ≥ 1.5%（方向性 +1.5%）判 `missed_winner`，上涨 ≥ 1.5%（方向性 -1.5%）判 `dodged_loss`；
 * - 其余判 `neutral`。
 */
export function evaluateSkippedOutcomeKlines(
  item: Pick<
    AiSkippedOutcomeView,
    | 'intendedSide'
    | 'refPrice'
    | 'createdAt'
    | 'evaluated4hAt'
    | 'evaluated12hAt'
    | 'evaluated24hAt'
    | 'delta4hPct'
    | 'delta12hPct'
    | 'delta24hPct'
  >,
  klines1h: readonly Kline[],
  nowMs: number = Date.now(),
): UpdateAiSkippedOutcomeEvalInput | null {
  const createdMs = Date.parse(item.createdAt);
  if (!Number.isFinite(createdMs) || !(item.refPrice > 0)) return null;
  if (nowMs - createdMs < FOUR_HOURS_MS) return null;

  const afterBars = klines1h
    .filter((k) => k.closeTime > createdMs && k.openTime <= createdMs + TWENTY_FOUR_HOURS_MS + 3_600_000)
    .sort((a, b) => a.openTime - b.openTime);
  if (afterBars.length === 0) return null;

  const pickBar = (offsetMs: number, fallbackIdx: number): Kline | undefined => {
    const target = createdMs + offsetMs;
    return (
      afterBars.find((k) => k.closeTime >= target) ??
      (afterBars.length > fallbackIdx ? afterBars[fallbackIdx] : afterBars[afterBars.length - 1])
    );
  };

  const nowIso = new Date(nowMs).toISOString();
  const patch: UpdateAiSkippedOutcomeEvalInput = {};
  let latestDelta4h = item.delta4hPct;
  let latestDelta12h = item.delta12hPct;
  let latestDelta24h = item.delta24hPct;

  if (!item.evaluated4hAt && nowMs - createdMs >= FOUR_HOURS_MS) {
    const bar4h = pickBar(FOUR_HOURS_MS, 3);
    if (bar4h && Number.isFinite(bar4h.close) && bar4h.close > 0) {
      patch.price4h = bar4h.close;
      latestDelta4h = round2(directionalDeltaPct(item.intendedSide, item.refPrice, bar4h.close));
      patch.delta4hPct = latestDelta4h;
      patch.evaluated4hAt = nowIso;
    }
  }
  if (!item.evaluated12hAt && nowMs - createdMs >= TWELVE_HOURS_MS) {
    const bar12h = pickBar(TWELVE_HOURS_MS, 11);
    if (bar12h && Number.isFinite(bar12h.close) && bar12h.close > 0) {
      patch.price12h = bar12h.close;
      latestDelta12h = round2(directionalDeltaPct(item.intendedSide, item.refPrice, bar12h.close));
      patch.delta12hPct = latestDelta12h;
      patch.evaluated12hAt = nowIso;
    }
  }
  if (!item.evaluated24hAt && nowMs - createdMs >= TWENTY_FOUR_HOURS_MS) {
    const bar24h = pickBar(TWENTY_FOUR_HOURS_MS, 23);
    if (bar24h && Number.isFinite(bar24h.close) && bar24h.close > 0) {
      patch.price24h = bar24h.close;
      latestDelta24h = round2(directionalDeltaPct(item.intendedSide, item.refPrice, bar24h.close));
      patch.delta24hPct = latestDelta24h;
      patch.evaluated24hAt = nowIso;
    }
  }

  if (
    patch.evaluated4hAt === undefined &&
    patch.evaluated12hAt === undefined &&
    patch.evaluated24hAt === undefined
  ) {
    return null;
  }

  const anchor = latestDelta24h ?? latestDelta12h ?? latestDelta4h ?? 0;
  let verdict: AiSkippedOutcomeVerdict = 'neutral';
  if (anchor <= -1.5) verdict = 'dodged_loss';
  else if (anchor >= 1.5) verdict = 'missed_winner';
  patch.verdict = verdict;
  return patch;
}

export interface BackfillSkippedOutcomesResult {
  evaluated: number;
  failed: number;
  skippedEmpty: number;
  failedIds: number[];
}

/**
 * 批量回填 `ai_skipped_outcomes` 待评估的 `+4h / +12h / +24h` 走势（按记录 ID 去重合并拉取，fail-open）。
 */
export async function backfillSkippedOutcomes(
  fetchKlines1h: FetchKlines1hInRange,
  options?: {
    traderId?: number;
    maxItems?: number;
    nowMs?: number;
    delayMs?: number;
    skipIds?: ReadonlySet<number>;
  },
): Promise<BackfillSkippedOutcomesResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const maxItems = Math.min(Math.max(1, Math.trunc(options?.maxItems ?? 25)), 100);
  const skipSet = options?.skipIds;
  const fetchLimit = skipSet && skipSet.size > 0 ? Math.min(100, maxItems + skipSet.size) : maxItems;

  const byId = new Map<number, AiSkippedOutcomeView>();
  for (const horizon of ['24h', '12h', '4h'] as const) {
    const rows = aiSkippedOutcomes.listPending(horizon, {
      nowIso,
      ...(options?.traderId !== undefined ? { traderId: options.traderId } : {}),
      limit: fetchLimit,
    });
    for (const row of rows) {
      if (skipSet?.has(row.id)) continue;
      if (!byId.has(row.id)) {
        byId.set(row.id, row);
        if (byId.size >= maxItems) break;
      }
    }
    if (byId.size >= maxItems) break;
  }

  const items = [...byId.values()].slice(0, maxItems);
  const delayMs = Math.max(0, Math.trunc(options?.delayMs ?? 0));
  let evaluated = 0;
  let failed = 0;
  let skippedEmpty = 0;
  const failedIds: number[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const createdMs = Date.parse(item.createdAt);
    if (!Number.isFinite(createdMs) || !(item.refPrice > 0)) {
      skippedEmpty += 1;
      failedIds.push(item.id);
      continue;
    }
    if (i > 0 && delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const need24h = !item.evaluated24hAt && nowMs - createdMs >= TWENTY_FOUR_HOURS_MS;
      const need12h = !item.evaluated12hAt && nowMs - createdMs >= TWELVE_HOURS_MS;
      const spanMs = need24h ? TWENTY_FOUR_HOURS_MS : need12h ? TWELVE_HOURS_MS : FOUR_HOURS_MS;
      const klines = await fetchKlines1h(
        item.symbol,
        createdMs - 3_600_000,
        Math.min(nowMs, createdMs + spanMs + 3_600_000),
      );
      const patch = evaluateSkippedOutcomeKlines(item, klines, nowMs);
      if (patch) {
        aiSkippedOutcomes.updateEvaluation(item.id, patch);
        evaluated += 1;
      } else {
        skippedEmpty += 1;
        failedIds.push(item.id);
      }
    } catch (error) {
      failed += 1;
      failedIds.push(item.id);
      log.debug(
        `[counterfactual] 放弃候选回填跳过 id=#${item.id} ${item.symbol}：${(error as Error).message}`,
      );
    }
  }

  return { evaluated, failed, skippedEmpty, failedIds };
}

export interface TradeCounterfactualScheduler {
  start(): void;
  stop(): void;
  runOnce(nowMs?: number): Promise<{ evaluated: number; failed: number; remainingPending: number }>;
}

/**
 * 后台定时反事实回填调度器：
 * - 启动后短暂延迟（默认 15s）开始自动追平所有满 +4h/+12h 的平仓成交；
 * - 若单轮受 `maxTradesPerTick` 截断且仍有待回验成交，自动在 `catchUpDelayMs`（默认 90s）后续跑，
 *   直到历史全量追平后转入低频 `intervalMs`（默认 30m）常态巡检；
 * - 单笔拉取失败或下架无 K 线标的进入内存冷却（6h，上限 500 条），绝不阻塞新成交回填。
 */
export function createTradeCounterfactualScheduler(
  fetchKlines1h: FetchKlines1hInRange,
  options?: {
    initialDelayMs?: number;
    intervalMs?: number;
    catchUpDelayMs?: number;
    maxTradesPerTick?: number;
    requestDelayMs?: number;
    failureCooldownMs?: number;
  },
): TradeCounterfactualScheduler {
  const initialDelayMs = Math.max(0, options?.initialDelayMs ?? 15_000);
  const intervalMs = Math.max(5_000, options?.intervalMs ?? 30 * 60_000);
  const catchUpDelayMs = Math.max(1_000, options?.catchUpDelayMs ?? 90_000);
  const maxTradesPerTick = Math.min(Math.max(1, Math.trunc(options?.maxTradesPerTick ?? 25)), 100);
  const requestDelayMs = Math.max(0, options?.requestDelayMs ?? 120);
  const failureCooldownMs = Math.max(60_000, options?.failureCooldownMs ?? 6 * 3_600_000);

  let started = false;
  let stopped = false;
  let inFlight = false;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  const failedCooldownUntil = new Map<number, number>();
  const failedSkippedCooldownUntil = new Map<number, number>();

  const activeSkipSetFrom = (map: Map<number, number>, nowMs: number): Set<number> => {
    const skip = new Set<number>();
    for (const [id, until] of map.entries()) {
      if (until > nowMs) skip.add(id);
      else map.delete(id);
    }
    return skip;
  };

  const recordFailuresInto = (map: Map<number, number>, ids: readonly number[], nowMs: number): void => {
    for (const id of ids) {
      if (map.size >= 500 && !map.has(id)) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(id, nowMs + failureCooldownMs);
    }
  };

  const activeSkipSet = (nowMs: number): Set<number> => activeSkipSetFrom(failedCooldownUntil, nowMs);
  const recordFailures = (ids: readonly number[], nowMs: number): void =>
    recordFailuresInto(failedCooldownUntil, ids, nowMs);

  const runOnce = async (
    nowMs: number = Date.now(),
  ): Promise<{ evaluated: number; failed: number; remainingPending: number }> => {
    if (stopped || inFlight) {
      return { evaluated: 0, failed: 0, remainingPending: 0 };
    }
    inFlight = true;
    let totalEvaluated = 0;
    let totalFailed = 0;
    let remainingBudget = maxTradesPerTick;
    let totalRemaining = 0;

    try {
      const candidates = tradeCounterfactualsStore.listTradersWithPending(nowMs, 50);
      const skipSet = activeSkipSet(nowMs);
      for (const item of candidates) {
        if (stopped || remainingBudget <= 0) break;
        const res = await backfillTradeCounterfactuals(item.traderId, fetchKlines1h, {
          maxTrades: remainingBudget,
          nowMs,
          delayMs: requestDelayMs,
          skipTradeIds: skipSet,
        });
        totalEvaluated += res.evaluated;
        totalFailed += res.failed;
        if (res.failedTradeIds.length > 0) {
          recordFailures(res.failedTradeIds, nowMs);
          for (const fid of res.failedTradeIds) skipSet.add(fid);
        }
        remainingBudget -= res.evaluated + res.failed + res.skippedEmpty;
      }

      if (!stopped && remainingBudget > 0) {
        const skipSkippedSet = activeSkipSetFrom(failedSkippedCooldownUntil, nowMs);
        const skippedRes = await backfillSkippedOutcomes(fetchKlines1h, {
          maxItems: remainingBudget,
          nowMs,
          delayMs: requestDelayMs,
          skipIds: skipSkippedSet,
        });
        totalEvaluated += skippedRes.evaluated;
        totalFailed += skippedRes.failed;
        if (skippedRes.failedIds.length > 0) {
          recordFailuresInto(failedSkippedCooldownUntil, skippedRes.failedIds, nowMs);
        }
      }

      if (!stopped) {
        const after = tradeCounterfactualsStore.listTradersWithPending(nowMs, 50);
        const rawRemaining = after.reduce((sum, r) => sum + r.pendingCount, 0);
        totalRemaining = Math.max(0, rawRemaining - activeSkipSet(nowMs).size);
      }

      if (totalEvaluated > 0 || totalFailed > 0) {
        log.info(
          `[counterfactual] 自动反事实回填完成：回验 ${totalEvaluated} 笔` +
            `${totalFailed > 0 ? `、失败 ${totalFailed} 笔` : ''}` +
            `${totalRemaining > 0 ? `（仍有 ${totalRemaining} 笔待续跑）` : '（已全部追平）'}`,
        );
      }
    } catch (error) {
      log.warn(`[counterfactual] 自动反事实回填异常（下轮重试）：${(error as Error).message}`);
    } finally {
      inFlight = false;
    }

    if (!stopped && started && totalRemaining > 0 && totalEvaluated > 0 && !catchUpTimer) {
      catchUpTimer = setTimeout(() => {
        catchUpTimer = null;
        void runOnce();
      }, catchUpDelayMs);
      catchUpTimer.unref();
    }

    return { evaluated: totalEvaluated, failed: totalFailed, remainingPending: totalRemaining };
  };

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      initialTimer = setTimeout(() => {
        initialTimer = null;
        void runOnce();
      }, initialDelayMs);
      initialTimer.unref();
      periodicTimer = setInterval(() => {
        void runOnce();
      }, intervalMs);
      periodicTimer.unref();
    },
    stop() {
      stopped = true;
      started = false;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (catchUpTimer) {
        clearTimeout(catchUpTimer);
        catchUpTimer = null;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
    },
    runOnce,
  };
}

/* -------------------------------------------------------------------------- */
/*  Pure Trade Quality Attribution Calculator                                  */
/* -------------------------------------------------------------------------- */

function normalizeEntryOrderType(raw: string | null | undefined): 'MARKET' | 'LIMIT' | 'UNKNOWN' {
  if (!raw) return 'UNKNOWN';
  const up = raw.toUpperCase();
  if (up === 'MARKET') return 'MARKET';
  if (up === 'LIMIT') return 'LIMIT';
  return 'UNKNOWN';
}

function normalizeReasonBucketKey(closeReason: string, netPnl: number): string {
  const raw = closeReason || 'unknown';
  // 将「真止损（亏损）」与「移动/保本止损（盈利）」分开归因，避免两者盈亏相抵掩盖真实止损漏损与锁盈卖飞
  if (raw === 'stop_loss' && netPnl > 0) return 'trailing_stop_profit';
  return raw;
}

function labelForReasonBucket(bucketKey: string, netPnl: number): string {
  if (bucketKey === 'trailing_stop_profit') return '移动止损（保本/锁盈）';
  if (bucketKey === 'stop_loss') return '触发止损';
  return closeReasonLabel(bucketKey, netPnl);
}

export function computeTradeQualityReport(input: {
  traderId: number;
  windowDays: number | null;
  trades: readonly DiagnosticTradeRow[];
  counterfactuals: readonly TradeCounterfactualView[];
  pendingCounterfactualCount: number;
  generatedAt?: string;
}): TradeQualityReportWithPlaybook {
  const { trades, counterfactuals, pendingCounterfactualCount } = input;

  let wins = 0;
  let losses = 0;
  let sumGross = 0;
  let totalFee = 0;
  let totalFunding = 0;
  let netPnl = 0;
  let sumWins = 0;
  let sumLossesAbs = 0;

  const reasonMap = new Map<
    string,
    { count: number; wins: number; totalFee: number; netPnl: number }
  >();
  const entryMap = new Map<
    'MARKET' | 'LIMIT' | 'UNKNOWN',
    { count: number; wins: number; totalFee: number; netPnl: number }
  >();
  const symbolMap = new Map<
    string,
    { count: number; wins: number; totalFee: number; netPnl: number; totalHoldHours: number }
  >();
  const playbookMap = new Map<
    string,
    { trades: number; wins: number; sumWins: number; sumLossesAbs: number; fees: number; netPnl: number }
  >();
  interface CounterfactualGroupAcc {
    trades: number;
    wins: number;
    netPnl: number;
    fees: number;
    cutWinnerCount: number;
    savedLossCount: number;
    neutralCount: number;
    deltas: number[];
  }
  const makeCfAcc = (): CounterfactualGroupAcc => ({
    trades: 0,
    wins: 0,
    netPnl: 0,
    fees: 0,
    cutWinnerCount: 0,
    savedLossCount: 0,
    neutralCount: 0,
    deltas: [],
  });
  const cfByTradeId = new Map<number, TradeCounterfactualView>();
  for (const c of counterfactuals) cfByTradeId.set(c.tradeId, c);

  const sideTierMap = new Map<string, { side: PositionSide; entryTier: TradeQualityEntryTier; acc: CounterfactualGroupAcc }>();
  const playbookCfMap = new Map<string, CounterfactualGroupAcc>();

  for (const t of trades) {
    // trades.fee 已按全往返（entryFee + exitFee）落库，绝不可再叠加 t.entryFee（否则手续费吞噬比虚高 ~50%）
    const fee = Math.max(0, t.fee > 0 ? t.fee : (t.entryFee ?? 0));
    sumGross += t.pnl;
    totalFee += fee;
    totalFunding += t.fundingFee ?? 0;
    netPnl += t.netPnl;
    const isWin = t.netPnl > 0;
    if (isWin) {
      wins += 1;
      sumWins += t.netPnl;
    } else {
      losses += 1;
      sumLossesAbs += Math.abs(t.netPnl);
    }

    const rKey = normalizeReasonBucketKey(t.closeReason, t.netPnl);
    const rBucket = reasonMap.get(rKey) ?? { count: 0, wins: 0, totalFee: 0, netPnl: 0 };
    rBucket.count += 1;
    if (isWin) rBucket.wins += 1;
    rBucket.totalFee += fee;
    rBucket.netPnl += t.netPnl;
    reasonMap.set(rKey, rBucket);

    const eType = normalizeEntryOrderType(t.entryOrderType);
    const eBucket = entryMap.get(eType) ?? { count: 0, wins: 0, totalFee: 0, netPnl: 0 };
    eBucket.count += 1;
    if (isWin) eBucket.wins += 1;
    eBucket.totalFee += fee;
    eBucket.netPnl += t.netPnl;
    entryMap.set(eType, eBucket);

    const openedMs = Date.parse(t.openedAt);
    const closedMs = Date.parse(t.closedAt);
    const holdHours =
      Number.isFinite(openedMs) && Number.isFinite(closedMs) && closedMs > openedMs
        ? (closedMs - openedMs) / 3_600_000
        : 0;
    const sBucket = symbolMap.get(t.symbol) ?? {
      count: 0,
      wins: 0,
      totalFee: 0,
      netPnl: 0,
      totalHoldHours: 0,
    };
    sBucket.count += 1;
    if (isWin) sBucket.wins += 1;
    sBucket.totalFee += fee;
    sBucket.netPnl += t.netPnl;
    sBucket.totalHoldHours += holdHours;
    symbolMap.set(t.symbol, sBucket);

    const rawPlaybook = typeof t.playbook === 'string' ? t.playbook.trim() : '';
    if (rawPlaybook.length > 0) {
      const pbKey = normalizeAiNativePlaybook(rawPlaybook) ?? rawPlaybook;
      const pbBucket = playbookMap.get(pbKey) ?? {
        trades: 0,
        wins: 0,
        sumWins: 0,
        sumLossesAbs: 0,
        fees: 0,
        netPnl: 0,
      };
      pbBucket.trades += 1;
      if (isWin) {
        pbBucket.wins += 1;
        pbBucket.sumWins += t.netPnl;
      } else {
        pbBucket.sumLossesAbs += Math.abs(t.netPnl);
      }
      pbBucket.fees += fee;
      pbBucket.netPnl += t.netPnl;
      playbookMap.set(pbKey, pbBucket);
    }

    const cf = cfByTradeId.get(t.id);
    const tier = normalizeQualityEntryTier(t.entryTier);
    const stKey = `${t.side}:${tier}`;
    let stEntry = sideTierMap.get(stKey);
    if (!stEntry) {
      stEntry = { side: t.side, entryTier: tier, acc: makeCfAcc() };
      sideTierMap.set(stKey, stEntry);
    }
    const pbCfKey = rawPlaybook.length > 0 ? (normalizeAiNativePlaybook(rawPlaybook) ?? rawPlaybook) : 'default';
    let pbCfEntry = playbookCfMap.get(pbCfKey);
    if (!pbCfEntry) {
      pbCfEntry = makeCfAcc();
      playbookCfMap.set(pbCfKey, pbCfEntry);
    }

    for (const acc of [stEntry.acc, pbCfEntry]) {
      acc.trades += 1;
      if (isWin) acc.wins += 1;
      acc.netPnl += t.netPnl;
      acc.fees += fee;
      if (cf) {
        if (cf.verdict === 'cut_winner') acc.cutWinnerCount += 1;
        else if (cf.verdict === 'saved_loss') acc.savedLossCount += 1;
        else acc.neutralCount += 1;
        const anchor = cf.delta12hPct ?? cf.delta4hPct;
        if (typeof anchor === 'number' && Number.isFinite(anchor)) {
          acc.deltas.push(anchor);
        }
      }
    }
  }

  const totalTrades = trades.length;
  const winRatePct = totalTrades > 0 ? round2((wins / totalTrades) * 100) : 0;
  const avgWin = wins > 0 ? round4(sumWins / wins) : 0;
  const avgLoss = losses > 0 ? round4(sumLossesAbs / losses) : 0;
  const payoffRatio = avgLoss > 0 ? round2(avgWin / avgLoss) : wins > 0 ? 9.99 : 0;
  const profitFactor = sumLossesAbs > 0 ? round2(sumWins / sumLossesAbs) : wins > 0 ? 9.99 : 0;
  const feeDragPct =
    totalFee > 0
      ? round2((totalFee / Math.max(Math.abs(sumGross) + totalFee, 1e-6)) * 100)
      : 0;

  const cfByReason = new Map<
    string,
    { evaluated: number; savedLoss: number; cutWinner: number; deltaSum: number; deltaCount: number }
  >();
  for (const c of counterfactuals) {
    const rKey = normalizeReasonBucketKey(c.closeReason, c.netPnl);
    const b = cfByReason.get(rKey) ?? { evaluated: 0, savedLoss: 0, cutWinner: 0, deltaSum: 0, deltaCount: 0 };
    b.evaluated += 1;
    if (c.verdict === 'saved_loss') b.savedLoss += 1;
    else if (c.verdict === 'cut_winner') b.cutWinner += 1;
    const anchor = c.delta12hPct ?? c.delta4hPct;
    if (typeof anchor === 'number' && Number.isFinite(anchor)) {
      b.deltaSum += anchor;
      b.deltaCount += 1;
    }
    cfByReason.set(rKey, b);
  }

  const byCloseReason: CloseReasonBreakdown[] = [...reasonMap.entries()]
    .map(([reason, b]) => {
      const cf = cfByReason.get(reason);
      return {
        reason,
        label: labelForReasonBucket(reason, b.netPnl),
        count: b.count,
        wins: b.wins,
        winRatePct: b.count > 0 ? round2((b.wins / b.count) * 100) : 0,
        netPnl: round4(b.netPnl),
        avgNetPnl: b.count > 0 ? round4(b.netPnl / b.count) : 0,
        totalFee: round4(b.totalFee),
        isLeak: b.netPnl < 0 && (b.count >= 3 || Math.abs(b.netPnl) >= 3),
        cfEvaluated: cf?.evaluated ?? 0,
        cfSavedLoss: cf?.savedLoss ?? 0,
        cfCutWinner: cf?.cutWinner ?? 0,
        cfAvgDelta12hPct:
          cf && cf.deltaCount > 0 ? round2(cf.deltaSum / cf.deltaCount) : null,
      };
    })
    .sort((a, b) => a.netPnl - b.netPnl);

  const ENTRY_LABELS: Record<'MARKET' | 'LIMIT' | 'UNKNOWN', string> = {
    MARKET: '市价单（MARKET）',
    LIMIT: '限价单（LIMIT）',
    UNKNOWN: '未知/历史对账',
  };
  const byEntryType: EntryTypeBreakdown[] = (['MARKET', 'LIMIT', 'UNKNOWN'] as const)
    .filter((k) => entryMap.has(k))
    .map((k) => {
      const b = entryMap.get(k)!;
      return {
        entryType: k,
        label: ENTRY_LABELS[k],
        count: b.count,
        wins: b.wins,
        winRatePct: b.count > 0 ? round2((b.wins / b.count) * 100) : 0,
        netPnl: round4(b.netPnl),
        avgNetPnl: b.count > 0 ? round4(b.netPnl / b.count) : 0,
        totalFee: round4(b.totalFee),
      };
    });

  const allSymbols: SymbolLeakRow[] = [...symbolMap.entries()]
    .map(([symbol, b]) => ({
      symbol,
      count: b.count,
      wins: b.wins,
      winRatePct: b.count > 0 ? round2((b.wins / b.count) * 100) : 0,
      netPnl: round4(b.netPnl),
      totalFee: round4(b.totalFee),
      avgHoldHours: b.count > 0 ? round2(b.totalHoldHours / b.count) : 0,
    }))
    .sort((a, b) => a.netPnl - b.netPnl);

  const symbolRanking =
    allSymbols.length > 10
      ? [...allSymbols.slice(0, 6), ...allSymbols.slice(-4)]
      : allSymbols;

  const evaluatedCount = counterfactuals.length;
  const savedLossCount = counterfactuals.filter((c) => c.verdict === 'saved_loss').length;
  const cutWinnerCount = counterfactuals.filter((c) => c.verdict === 'cut_winner').length;
  const neutralCount = evaluatedCount - savedLossCount - cutWinnerCount;
  const modelCloseList = counterfactuals.filter((c) => c.closeReason === 'model_decision');
  const modelCloseEvaluated = modelCloseList.length;
  const modelCloseSavedLoss = modelCloseList.filter((c) => c.verdict === 'saved_loss').length;
  const modelCloseCutWinner = modelCloseList.filter((c) => c.verdict === 'cut_winner').length;
  const stopLossList = counterfactuals.filter((c) => c.closeReason === 'stop_loss' && c.netPnl <= 0);
  const stopLossEvaluated = stopLossList.length;
  const stopLossSavedLoss = stopLossList.filter((c) => c.verdict === 'saved_loss').length;
  const stopLossCutWinner = stopLossList.filter((c) => c.verdict === 'cut_winner').length;
  const trailStopList = counterfactuals.filter((c) => c.closeReason === 'stop_loss' && c.netPnl > 0);
  const trailStopEvaluated = trailStopList.length;
  const trailStopSavedLoss = trailStopList.filter((c) => c.verdict === 'saved_loss').length;
  const trailStopCutWinner = trailStopList.filter((c) => c.verdict === 'cut_winner').length;

  const counterfactualSummary: CounterfactualSummary = {
    evaluatedCount,
    pendingCount: pendingCounterfactualCount,
    savedLossCount,
    cutWinnerCount,
    neutralCount,
    modelCloseEvaluated,
    modelCloseSavedLoss,
    modelCloseCutWinner,
    stopLossEvaluated,
    stopLossSavedLoss,
    stopLossCutWinner,
    trailStopEvaluated,
    trailStopSavedLoss,
    trailStopCutWinner,
  };

  /* --- Auto-generated plain-Chinese insights ------------------------------ */
  const insights: TradeQualityInsight[] = [];

  if (totalTrades === 0) {
    insights.push({
      level: 'warn',
      title: '暂无已平仓样本',
      detail: '等机器人完成至少 3–5 笔平仓后，系统将自动拆解亏损漏水口、手续费占比与平仓后 12h 反事实走势。',
    });
  } else {
    const worstReason = byCloseReason[0];
    if (worstReason && worstReason.netPnl < -0.5) {
      insights.push({
        level: 'bad',
        title: `最大亏损来源：${worstReason.label}`,
        detail: `共 ${worstReason.count} 笔，胜率 ${worstReason.winRatePct}%，净亏 ${worstReason.netPnl.toFixed(2)} U（笔均 ${worstReason.avgNetPnl.toFixed(2)} U）。优先核查该类离场是否过密或过早。`,
      });
    }

    const marketRow = byEntryType.find((r) => r.entryType === 'MARKET');
    const limitRow = byEntryType.find((r) => r.entryType === 'LIMIT');
    if (marketRow && limitRow && marketRow.count >= 3 && limitRow.count >= 3) {
      if (limitRow.avgNetPnl < marketRow.avgNetPnl - 0.15 && limitRow.netPnl < 0) {
        insights.push({
          level: 'warn',
          title: '限价单（LIMIT）实盘表现明显弱于市价单',
          detail: `限价单 ${limitRow.count} 笔净额 ${limitRow.netPnl.toFixed(2)} U（笔均 ${limitRow.avgNetPnl.toFixed(2)} U），市价单 ${marketRow.count} 笔净额 ${marketRow.netPnl.toFixed(2)} U（笔均 ${marketRow.avgNetPnl.toFixed(2)} U）—— 典型逆向选择（好行情踏空、弱行情全接）。`,
        });
      } else if (marketRow.avgNetPnl < limitRow.avgNetPnl - 0.15 && marketRow.netPnl < 0) {
        insights.push({
          level: 'warn',
          title: '市价单（MARKET）追价滑点损耗偏高',
          detail: `市价单 ${marketRow.count} 笔净额 ${marketRow.netPnl.toFixed(2)} U，明显弱于限价单 ${limitRow.netPnl.toFixed(2)} U。`,
        });
      }
    }

    if (totalFee >= 0.5 && feeDragPct >= 35) {
      insights.push({
        level: 'warn',
        title: `手续费吞噬偏重（累计 ${totalFee.toFixed(2)} U，占比 ${feeDragPct.toFixed(1)}%）`,
        detail: `双边手续费显著稀释收益。建议保持低频高盈亏比、减少短线反复换手，并充分利用 Maker 限价止盈。`,
      });
    }

    const worstSymbol = allSymbols.find((s) => s.count >= 3 && s.netPnl < -2);
    if (worstSymbol) {
      insights.push({
        level: 'warn',
        title: `反复失血标的：${worstSymbol.symbol}`,
        detail: `累计 ${worstSymbol.count} 笔，胜率 ${worstSymbol.winRatePct}%，净亏 ${worstSymbol.netPnl.toFixed(2)} U（均持 ${worstSymbol.avgHoldHours}h），留意高插针假突破风险。`,
      });
    }

    if (evaluatedCount >= 4) {
      const cutPct = round2((cutWinnerCount / evaluatedCount) * 100);
      const savedPct = round2((savedLossCount / evaluatedCount) * 100);
      if (cutPct >= 40) {
        insights.push({
          level: 'bad',
          title: `反事实回验警示：${cutPct}% 的平仓疑似「过早下车」`,
          detail: `在 ${evaluatedCount} 笔 +4h/+12h 回验中，${cutWinnerCount} 笔平仓后价格继续顺着原方向大幅运行，说明止损偏紧或盘中提前砍单。`,
        });
      } else if (savedPct >= 50) {
        insights.push({
          level: 'good',
          title: `反事实回验健康：${savedPct}% 的离场成功躲过继续回撤`,
          detail: `${evaluatedCount} 笔已回验成交中，${savedLossCount} 笔平仓后行情继续反向恶化，止损与追踪保护机制整体有效。`,
        });
      }
    }

    if (stopLossEvaluated >= 4) {
      const slCutPct = round2((stopLossCutWinner / stopLossEvaluated) * 100);
      const slSavedPct = round2((stopLossSavedLoss / stopLossEvaluated) * 100);
      if (slCutPct >= 45) {
        insights.push({
          level: 'warn',
          title: `真止损疑似偏紧：${slCutPct}% 打损后行情又走回原方向`,
          detail: `${stopLossEvaluated} 笔亏损止损中，${stopLossCutWinner} 笔离场后 +4h/+12h 反而按原方向走出一波主浪（仅 ${stopLossSavedLoss} 笔继续反向），可结合 /backtest 核查止损 ATR 呼吸宽度。`,
        });
      } else if (slSavedPct >= 50) {
        insights.push({
          level: 'good',
          title: `真止损截断有效：${slSavedPct}% 打损后继续反向恶化`,
          detail: `${stopLossEvaluated} 笔亏损止损中 ${stopLossSavedLoss} 笔成功躲过大回撤，仅 ${stopLossCutWinner} 笔被扫出后走主浪。`,
        });
      }
    }

    if (trailStopEvaluated >= 4) {
      const trCutPct = round2((trailStopCutWinner / trailStopEvaluated) * 100);
      if (trCutPct >= 45) {
        insights.push({
          level: 'warn',
          title: `移动保本止损疑似锁利偏早：${trCutPct}% 扫出后继续顺行`,
          detail: `${trailStopEvaluated} 笔盈利追踪止损中，${trailStopCutWinner} 笔被回抽扫掉后行情仍继续朝原方向运行，说明追踪呼吸距离偏窄导致趋势肥尾兑现不足。`,
        });
      }
    }

    if (modelCloseEvaluated >= 4) {
      const mcCutPct = round2((modelCloseCutWinner / modelCloseEvaluated) * 100);
      if (mcCutPct >= 40) {
        insights.push({
          level: 'bad',
          title: `AI 主动平仓卖飞偏多：${modelCloseCutWinner}/${modelCloseEvaluated} 笔早下车`,
          detail: `模型盘中主动平仓仅 ${modelCloseSavedLoss} 笔躲坑、却有 ${modelCloseCutWinner} 笔（${mcCutPct}%）错过后续顺势行情，建议减少主观中途砍单。`,
        });
      }
    }

    if (netPnl > 0 && payoffRatio >= 1.2) {
      insights.push({
        level: 'good',
        title: `正期望运行中（盈亏比 ${payoffRatio} : 1）`,
        detail: `累计净盈亏 +${netPnl.toFixed(2)} U，平均盈利 +${avgWin.toFixed(2)} U 高于平均亏损 -${avgLoss.toFixed(2)} U，继续坚持截断亏损、让利润奔跑。`,
      });
    }
  }

  const byPlaybook: TradeQualityPlaybookRow[] | undefined =
    playbookMap.size > 0
      ? [...playbookMap.entries()]
          .map(([playbook, b]) => {
            const knownTag = normalizeAiNativePlaybook(playbook);
            const label = knownTag ? AiNativePlaybookLabels[knownTag] : playbook;
            return {
              playbook,
              label,
              trades: b.trades,
              wins: b.wins,
              winRate: b.trades > 0 ? round2((b.wins / b.trades) * 100) : 0,
              netPnl: round4(b.netPnl),
              avgPnl: b.trades > 0 ? round4(b.netPnl / b.trades) : 0,
              profitFactor:
                b.sumLossesAbs > 0
                  ? round2(b.sumWins / b.sumLossesAbs)
                  : b.wins > 0
                    ? null
                    : 0,
              fees: round4(b.fees),
            };
          })
          .sort((a, b) => b.netPnl - a.netPnl)
      : undefined;

  const TIER_ORDER: Record<TradeQualityEntryTier, number> = {
    strong: 0,
    watch: 1,
    skip: 2,
    unknown: 3,
  };
  const bySideAndTier: TradeQualitySideTierRow[] = [...sideTierMap.values()]
    .map(({ side, entryTier, acc }) => ({
      side,
      entryTier,
      trades: acc.trades,
      wins: acc.wins,
      winRate: acc.trades > 0 ? round2((acc.wins / acc.trades) * 100) : 0,
      netPnl: round4(acc.netPnl),
      fees: round4(acc.fees),
      cutWinnerCount: acc.cutWinnerCount,
      savedLossCount: acc.savedLossCount,
      neutralCount: acc.neutralCount,
      avgDelta12hPct: computeMean(acc.deltas),
      medianDelta12hPct: computeMedian(acc.deltas),
    }))
    .sort((a, b) => {
      if (a.side !== b.side) return a.side === 'long' ? -1 : 1;
      return TIER_ORDER[a.entryTier] - TIER_ORDER[b.entryTier];
    });

  const byPlaybookCounterfactual: TradeQualityPlaybookCounterfactualRow[] = [...playbookCfMap.entries()]
    .map(([playbook, acc]) => {
      const knownTag = playbook === 'default' ? null : normalizeAiNativePlaybook(playbook);
      const label = playbook === 'default' ? '默认/未标注' : knownTag ? AiNativePlaybookLabels[knownTag] : playbook;
      return {
        playbook,
        label,
        trades: acc.trades,
        wins: acc.wins,
        winRate: acc.trades > 0 ? round2((acc.wins / acc.trades) * 100) : 0,
        netPnl: round4(acc.netPnl),
        fees: round4(acc.fees),
        cutWinnerCount: acc.cutWinnerCount,
        savedLossCount: acc.savedLossCount,
        neutralCount: acc.neutralCount,
        avgDelta12hPct: computeMean(acc.deltas),
        medianDelta12hPct: computeMedian(acc.deltas),
      };
    })
    .sort((a, b) => b.netPnl - a.netPnl || a.playbook.localeCompare(b.playbook));

  return {
    traderId: input.traderId,
    windowDays: input.windowDays,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    summary: {
      totalTrades,
      wins,
      losses,
      winRatePct,
      grossPnl: round4(sumGross),
      totalFee: round4(totalFee),
      totalFunding: round4(totalFunding),
      netPnl: round4(netPnl),
      avgWin,
      avgLoss,
      payoffRatio,
      profitFactor,
      feeDragPct,
    },
    byCloseReason,
    byEntryType,
    bySideAndTier,
    byPlaybookCounterfactual,
    ...(byPlaybook ? { byPlaybook } : {}),
    symbolRanking,
    counterfactualSummary,
    counterfactuals: counterfactuals.slice(0, 60),
    insights,
  };
}

interface JoinedTradeRow {
  id: number;
  symbol: string;
  side: string;
  pnl: number;
  fee: number;
  entry_fee: number;
  funding_fee: number;
  net_pnl: number;
  close_reason: string;
  opened_at: string;
  closed_at: string;
  entry_order_id: string | null;
  playbook: string | null;
}

/**
 * 从 SQLite 读取机器人的成交、入场订单类型与反事实表，组装完整 `TradeQualityReport`。
 */
export function buildTradeQualityReport(
  traderId: number,
  options?: { days?: number | null; nowMs?: number },
): TradeQualityReportWithPlaybook {
  const nowMs = options?.nowMs ?? Date.now();
  const windowDays =
    typeof options?.days === 'number' && Number.isFinite(options.days) && options.days > 0
      ? Math.min(365, Math.trunc(options.days))
      : null;
  const sinceIso =
    windowDays !== null ? new Date(nowMs - windowDays * 86_400_000).toISOString() : undefined;

  const db = getDb();
  const rawTrades = sinceIso
    ? db.all<JoinedTradeRow>(
        `SELECT id, symbol, side, pnl, fee, entry_fee, funding_fee, net_pnl,
                close_reason, opened_at, closed_at, entry_order_id, playbook
           FROM trades
          WHERE trader_id = ? AND closed_at >= ?
          ORDER BY closed_at DESC, id DESC
          LIMIT 2000`,
        traderId,
        sinceIso,
      )
    : db.all<JoinedTradeRow>(
        `SELECT id, symbol, side, pnl, fee, entry_fee, funding_fee, net_pnl,
                close_reason, opened_at, closed_at, entry_order_id, playbook
           FROM trades
          WHERE trader_id = ?
          ORDER BY closed_at DESC, id DESC
          LIMIT 2000`,
        traderId,
      );

  const orderRows = db.all<{ exchange_order_id: string; type: string }>(
    `SELECT exchange_order_id, type
       FROM orders
      WHERE trader_id = ? AND purpose = 'entry' AND exchange_order_id IS NOT NULL`,
    traderId,
  );
  const entryTypeMap = new Map<string, string>();
  for (const row of orderRows) {
    if (row.exchange_order_id) {
      entryTypeMap.set(String(row.exchange_order_id), row.type);
    }
  }

  const thesisRows = db.all<{
    closed_trade_id: number;
    entry_tier: string | null;
    entry_radar_score: number | null;
  }>(
    `SELECT closed_trade_id, entry_tier, entry_radar_score
       FROM managed_theses
      WHERE trader_id = ? AND closed_trade_id IS NOT NULL
      ORDER BY id ASC`,
    traderId,
  );
  const entryTierByTradeId = new Map<number, TradeQualityEntryTier>();
  for (const row of thesisRows) {
    entryTierByTradeId.set(
      row.closed_trade_id,
      normalizeQualityEntryTier(row.entry_tier, row.entry_radar_score),
    );
  }

  const diagnosticTrades: DiagnosticTradeRow[] = rawTrades.map((r) => ({
    id: r.id,
    symbol: r.symbol,
    side: r.side === 'short' ? 'short' : 'long',
    pnl: Number(r.pnl ?? 0),
    fee: Number(r.fee ?? 0),
    entryFee: Number(r.entry_fee ?? 0),
    fundingFee: Number(r.funding_fee ?? 0),
    netPnl: Number(r.net_pnl ?? 0),
    closeReason: r.close_reason || 'unknown',
    openedAt: r.opened_at,
    closedAt: r.closed_at,
    entryOrderType: r.entry_order_id ? (entryTypeMap.get(String(r.entry_order_id)) ?? null) : null,
    playbook: r.playbook ?? null,
    entryTier: entryTierByTradeId.get(r.id) ?? 'unknown',
  }));

  // 拉取窗口内全部已回验记录参与汇总（上限 2000 与 rawTrades 对齐），避免超过 60 笔时漏统计历史反事实。
  const counterfactuals = tradeCounterfactualsStore.listByTrader(traderId, sinceIso, 2000);
  const pendingCounterfactualCount = tradeCounterfactualsStore.countPending(
    traderId,
    nowMs,
    sinceIso,
  );

  return computeTradeQualityReport({
    traderId,
    windowDays,
    trades: diagnosticTrades,
    counterfactuals,
    pendingCounterfactualCount,
  });
}
