import type { ReactNode } from 'react';
import {
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  type SniperOverview,
  type SniperPendingEntryView,
  type SniperPositionPlanView,
  type SniperPositionStage,
  type SniperRadarCandidateView,
  type SniperTokenUsageWindow,
} from '@aq/shared';
import {
  Activity,
  AlertTriangle,
  Ban,
  BookOpen,
  ChevronRight,
  Crosshair,
  Flame,
  Radar,
  ShieldCheck,
  Snowflake,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { fmtCompact, fmtPriceUsd, fmtUsd, fmtUsdSigned, pnlColor, timeAgo } from '../lib/format';
import { cn } from './ui';

function stripUsdt(symbol: string): string {
  return symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
}

const STAGE_META: Record<
  SniperPositionStage,
  { label: string; shortLabel: string; className: string; step: number }
> = {
  INITIAL: {
    label: '初始持仓 · 待 TP1',
    shortLabel: '待 TP1',
    className:
      "border-sky-500/35 bg-sky-500/12 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
    step: 1,
  },
  TP1_BANKED_BE: {
    label: 'TP1 45%已落袋 · BE+免费奔跑',
    shortLabel: 'BE+免费跑',
    className:
      "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
    step: 2,
  },
  SHELF2_LOCKED_TP1: {
    label: 'Shelf2 触发 · 止损已锁 TP1',
    shortLabel: '锁 TP1 奔跑',
    className:
      "border-amber-500/45 bg-amber-500/15 text-amber-300 [[data-skin='light']_&]:border-amber-700/40 [[data-skin='light']_&]:bg-amber-500/15 [[data-skin='light']_&]:text-amber-800",
    step: 3,
  },
};

const CANDIDATE_STATUS_META: Record<
  SniperRadarCandidateView['status'],
  { label: string; className: string }
> = {
  entered: {
    label: '已开仓',
    className:
      "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
  },
  limit_placed: {
    label: '限价挂单',
    className:
      "border-sky-500/40 bg-sky-500/14 text-sky-300 [[data-skin='light']_&]:border-sky-700/35 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
  },
  ai_wait: {
    label: 'AI 观察',
    className:
      "border-violet-400/45 bg-violet-500/14 text-violet-300 [[data-skin='light']_&]:border-violet-700/35 [[data-skin='light']_&]:bg-violet-500/12 [[data-skin='light']_&]:text-violet-800",
  },
  micro_rejected: {
    label: '盘口拦截',
    className:
      "border-amber-500/40 bg-amber-500/12 text-amber-300 [[data-skin='light']_&]:border-amber-700/35 [[data-skin='light']_&]:bg-amber-500/12 [[data-skin='light']_&]:text-amber-800",
  },
  audit_rejected: {
    label: '风控拦截',
    className: 'border-base-700 bg-base-850 text-ink-lo',
  },
  ai_rejected: {
    label: 'AI 否决',
    className: 'border-down/40 bg-down/12 text-down',
  },
  slot_full: {
    label: '满槽观察',
    className: 'border-base-700 bg-base-850 text-ink-faint',
  },
  radar_only: {
    label: 'A+ 候选',
    className:
      "border-rose-400/40 bg-rose-500/12 text-rose-300 [[data-skin='light']_&]:border-rose-700/35 [[data-skin='light']_&]:bg-rose-500/12 [[data-skin='light']_&]:text-rose-800",
  },
};

function wakeTriggerZh(trigger: string | null | undefined): string {
  switch (trigger) {
    case 'radar_hit':
      return '雷达命中';
    case 'watch_trigger':
    case 'price_trigger':
      return '穿价触发';
    case 'position_event':
      return '持仓事件';
    case 'hourly_heartbeat':
      return '整点播报';
    case 'startup_check':
      return '启动自检';
    case 'manual_trigger':
      return '人工巡检';
    default:
      return '待命';
  }
}

const JOURNAL_KIND_META: Record<string, { label: string; className: string }> = {
  entry: { label: '开仓', className: 'bg-up/15 text-up' },
  limit: { label: '限价', className: 'bg-sky-500/15 text-sky-300 [[data-skin="light"]_&]:text-sky-800' },
  wait: { label: '暂缓', className: 'bg-violet-500/15 text-violet-300 [[data-skin="light"]_&]:text-violet-800' },
  reject: { label: '否决', className: 'bg-down/15 text-down' },
  tp1: { label: 'TP1落袋', className: 'bg-emerald-500/15 text-emerald-300 [[data-skin="light"]_&]:text-emerald-800' },
  shelf2: { label: '锁TP1', className: 'bg-amber-500/15 text-amber-300 [[data-skin="light"]_&]:text-amber-800' },
  close: { label: '平仓', className: 'bg-base-750 text-ink-hi' },
  heartbeat: { label: '整点', className: 'bg-base-800 text-ink-lo' },
  note: { label: '日记', className: 'bg-base-800 text-ink-mid' },
};

function biasZh(bias: 'B' | 'S' | 'M'): string {
  if (bias === 'B') return '多';
  if (bias === 'S') return '空';
  return '震';
}

/** BTC 盘口环境紧凑徽章（4H/1H/15m 三周期方向与急跌/急拉护盾，供驾驶舱与详情页次要信息栏共用）。 */
export function SniperBtcBadge({
  btc,
  compact = false,
}: {
  btc: SniperOverview['btcContext'];
  compact?: boolean;
}) {
  if (!btc) return null;
  const alertText =
    btc.tapeAlert === 'dump_guard'
      ? '急跌禁追多'
      : btc.tapeAlert === 'squeeze_guard'
        ? '急拉禁追空'
        : null;
  const toneClass =
    btc.tapeAlert !== 'none'
      ? "border-amber-500/45 bg-amber-500/15 text-amber-300 [[data-skin='light']_&]:border-amber-700/40 [[data-skin='light']_&]:bg-amber-500/15 [[data-skin='light']_&]:text-amber-800"
      : btc.bias1h === 'B'
        ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800"
        : btc.bias1h === 'S'
          ? "border-rose-500/35 bg-rose-500/12 text-rose-300 [[data-skin='light']_&]:border-rose-700/30 [[data-skin='light']_&]:bg-rose-500/12 [[data-skin='light']_&]:text-rose-800"
          : 'border-base-700 bg-base-850/90 text-ink-mid';

  const Icon =
    btc.tapeAlert !== 'none'
      ? AlertTriangle
      : btc.bias1h === 'B'
        ? TrendingUp
        : btc.bias1h === 'S'
          ? TrendingDown
          : Activity;

  const has4h = btc.bias4h === 'B' || btc.bias4h === 'S' || btc.bias4h === 'M';
  const tfLabel = has4h
    ? `${biasZh(btc.bias4h!)}/${biasZh(btc.bias1h)}/${biasZh(btc.bias15m)}`
    : `${biasZh(btc.bias1h)}/${biasZh(btc.bias15m)}`;

  const title = `BTC 现价 ${fmtPriceUsd(btc.price)}${
    has4h ? ` · 4H ${biasZh(btc.bias4h!)}` : ''
  } · 1H ${biasZh(btc.bias1h)}(${btc.chg1hPct >= 0 ? '+' : ''}${btc.chg1hPct.toFixed(2)}%) · 15m ${biasZh(btc.bias15m)}(${btc.chg15mPct >= 0 ? '+' : ''}${btc.chg15mPct.toFixed(2)}%)${alertText ? ` · ${alertText}` : ''}`;

  return (
    <span
      title={title}
      className={cn(
        'num inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border font-medium leading-tight',
        compact ? 'px-1.5 py-px text-[10.5px]' : 'px-1.5 py-0.5 text-[11px]',
        toneClass,
      )}
    >
      <Icon aria-hidden className={cn('shrink-0', compact ? 'h-3 w-3' : 'h-3.5 w-3.5')} />
      <span>BTC {tfLabel}</span>
      <span className="opacity-90">
        {btc.chg15mPct >= 0 ? '+' : ''}
        {btc.chg15mPct.toFixed(2)}%
      </span>
      {alertText && <span className="font-semibold">· {alertText}</span>}
    </span>
  );
}

export interface SniperRulerGeometry {
  slPct: number;
  currentSlPct: number;
  entryPct: number;
  tp1Pct: number;
  shelf2Pct: number;
  tp2Pct: number;
  markPct: number;
  inProfit: boolean;
  distToSlPct: number | null;
  currentR: number | null;
  fillLeftPct: number;
  fillWidthPct: number;
}

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

/**
 * 计算单仓真实几何比例双向标尺坐标（左端 0% = 止损 SL，右端 100% = TP2，中间按真实价距放置 Entry / TP1 / Shelf2 / 现价游标）。
 * 多空两方向统一映射为「左亏右盈」，浮亏时可直观看到现价距 SL 的安全余量。
 */
export function computeSniperRulerGeometry(pos: SniperPositionPlanView): SniperRulerGeometry {
  const isLong = pos.side === 'long';
  const dir = isLong ? 1 : -1;
  const entry = pos.entryPrice > 0 ? pos.entryPrice : pos.markPrice;
  const fallbackSl = isLong ? entry * 0.97 : entry * 1.03;
  const fallbackTp2 = isLong ? entry * 1.06 : entry * 0.94;
  const initSl = pos.initialSl > 0 ? pos.initialSl : (pos.currentSl && pos.currentSl > 0 ? pos.currentSl : fallbackSl);
  const activeSl = pos.currentSl && pos.currentSl > 0 ? pos.currentSl : initSl;
  const tp2 = pos.tp2Price > 0 && (pos.tp2Price - entry) * dir > 0 ? pos.tp2Price : fallbackTp2;

  // 左锚点取初始 SL 与当前 SL 中更偏向亏损侧者，保证标尺完整容纳当前止损
  const slAnchor = (activeSl - entry) * dir < (initSl - entry) * dir ? activeSl : initSl;
  const rawSpan = (tp2 - slAnchor) * dir;
  const span = rawSpan > 1e-12 ? rawSpan : Math.max(1e-9, entry * 0.09);

  const toPct = (price: number): number => clampPct((((price - slAnchor) * dir) / span) * 100);

  const entryPct = toPct(entry);
  const currentSlPct = toPct(activeSl);
  const tp1Pct = toPct(pos.tp1Price > 0 ? pos.tp1Price : entry + (tp2 - entry) * 0.4);
  const shelf2Pct = toPct(pos.shelf2Trigger > 0 ? pos.shelf2Trigger : entry + (tp2 - entry) * 0.7);
  const markPct = toPct(pos.markPrice > 0 ? pos.markPrice : entry);
  const inProfit = (pos.markPrice - entry) * dir >= 0;

  const oneR = Math.abs(entry - initSl);
  const currentR =
    oneR > 1e-12 && pos.markPrice > 0 ? Number((((pos.markPrice - entry) * dir) / oneR).toFixed(2)) : null;
  const distToSlPct =
    pos.markPrice > 0 && activeSl > 0
      ? Number(((((pos.markPrice - activeSl) * dir) / pos.markPrice) * 100).toFixed(2))
      : null;

  return {
    slPct: 0,
    currentSlPct: Number(currentSlPct.toFixed(2)),
    entryPct: Number(entryPct.toFixed(2)),
    tp1Pct: Number(tp1Pct.toFixed(2)),
    shelf2Pct: Number(shelf2Pct.toFixed(2)),
    tp2Pct: 100,
    markPct: Number(markPct.toFixed(2)),
    inProfit,
    distToSlPct,
    currentR,
    fillLeftPct: Number(Math.min(entryPct, markPct).toFixed(2)),
    fillWidthPct: Number(Math.abs(markPct - entryPct).toFixed(2)),
  };
}

/** 兜底计算挂单距成交 / 距 TP1 踏空 / 距 SL 失效百分比（后端已透出时直接复用，零重算偏差）。 */
export function computePendingEntryDistances(pe: SniperPendingEntryView): {
  distToFillPct: number | null;
  distToTp1Pct: number | null;
  distToSlPct: number | null;
} {
  const isLong = pe.side === 'long';
  const mark = pe.markPrice;
  const distToFillPct =
    pe.distToFillPct !== undefined
      ? pe.distToFillPct
      : mark > 0 && pe.limitPrice > 0
        ? Number(((Math.abs(mark - pe.limitPrice) / mark) * 100).toFixed(2))
        : null;
  const distToTp1Pct =
    pe.distToTp1Pct !== undefined
      ? pe.distToTp1Pct
      : mark > 0 && pe.tp1Price > 0
        ? Number((((isLong ? pe.tp1Price - mark : mark - pe.tp1Price) / mark) * 100).toFixed(2))
        : null;
  const distToSlPct =
    pe.distToSlPct !== undefined
      ? pe.distToSlPct
      : mark > 0 && pe.initialSl > 0
        ? Number((((isLong ? mark - pe.initialSl : pe.initialSl - mark) / mark) * 100).toFixed(2))
        : null;
  return { distToFillPct, distToTp1Pct, distToSlPct };
}

function formatHitRate(win: SniperTokenUsageWindow | undefined): string {
  if (!win || win.hitRatePct == null || !Number.isFinite(win.hitRatePct)) return '—';
  return `${win.hitRatePct.toFixed(1)}%`;
}

function hitRateTone(pct: number | null | undefined): string {
  if (pct == null || !Number.isFinite(pct)) return 'text-ink-lo';
  if (pct >= 85) return 'text-up';
  if (pct >= 60) return 'text-warn';
  return 'text-down';
}

function SniperPositionCard({
  pos,
  onSelectSymbol,
}: {
  pos: SniperPositionPlanView;
  onSelectSymbol?: (symbol: string) => void;
}) {
  const stageMeta = STAGE_META[pos.stage] ?? STAGE_META.INITIAL;
  const isLong = pos.side === 'long';
  const isFreeRolled = pos.activeHeatUsd <= 0.001;
  const ruler = computeSniperRulerGeometry(pos);
  const marginUsd =
    pos.leverage > 0 && pos.currentQty > 0
      ? (pos.currentQty * (pos.entryPrice > 0 ? pos.entryPrice : pos.markPrice)) / pos.leverage
      : 0;
  const slSafeTone = isFreeRolled
    ? 'text-up'
    : ruler.distToSlPct != null && ruler.distToSlPct <= 0.8
      ? 'text-down font-semibold'
      : !ruler.inProfit
        ? 'text-warn font-medium'
        : 'text-ink-lo';
  const activeSlTrailed = ruler.currentSlPct > ruler.entryPct - 0.5;

  return (
    <div className="space-y-2 rounded-lg border border-base-750/90 bg-base-950/45 p-2.5 text-xs">
      {/* 行 1：币种 + 方向 + 杠杆 + 阶段 + 浮盈 & 保证金优先 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => onSelectSymbol?.(pos.symbol)}
            title={`点击切换左侧 K 线至 ${pos.symbol}`}
            className="truncate text-left text-[13px] font-semibold tracking-tight text-ink-strong hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {stripUsdt(pos.symbol)}
          </button>
          <span
            className={cn(
              'shrink-0 rounded px-1 py-px text-[10px] font-semibold leading-tight',
              isLong
                ? "bg-up/15 text-up [[data-skin='light']_&]:bg-up/12"
                : "bg-down/15 text-down [[data-skin='light']_&]:bg-down/12",
            )}
          >
            {isLong ? '多' : '空'}
          </span>
          <span className="num shrink-0 rounded border border-base-750 bg-base-900 px-1 py-px text-[10px] text-ink-mid">
            {pos.leverage}×
          </span>
          <span
            title={stageMeta.label}
            className={cn(
              'shrink-0 rounded border px-1.5 py-px text-[10px] font-medium leading-tight',
              stageMeta.className,
            )}
          >
            {stageMeta.shortLabel}
          </span>
        </div>

        <div className="num shrink-0 text-right leading-tight">
          <div className={cn('text-[12.5px] font-semibold', pnlColor(pos.unrealizedPnlUsd))}>
            {fmtUsdSigned(pos.unrealizedPnlUsd, 2)}
          </div>
          <div className="text-[10px] text-ink-lo">
            {marginUsd > 0 && (
              <span className="font-medium text-ink-hi">保证金 {fmtUsd(marginUsd, 2)}</span>
            )}
            {marginUsd > 0 ? ' · ' : ''}
            {isFreeRolled ? (
              <span className="text-up">$0 热力</span>
            ) : (
              <span className="text-ink-faint">热力 {fmtUsd(pos.activeHeatUsd, 2)}</span>
            )}
          </div>
        </div>
      </div>

      {/* 行 2：真实几何比例双向标尺（SL — Entry — TP1 — Shelf2 — TP2 + 现价游标） */}
      <div className="space-y-1">
        <div className="num flex items-center justify-between gap-1 text-[10px]">
          <span className="text-ink-mid">
            现价 <strong className="font-semibold text-ink-hi">{fmtPriceUsd(pos.markPrice)}</strong>
            {ruler.currentR != null && (
              <span className={cn('ml-1 font-semibold', pnlColor(ruler.currentR))}>
                {ruler.currentR >= 0 ? '+' : ''}
                {ruler.currentR.toFixed(2)}R
              </span>
            )}
          </span>
          <span
            className={slSafeTone}
            title={`当前生效止损 ${fmtPriceUsd(pos.currentSl ?? pos.initialSl)}，现价距止损安全余量`}
          >
            {ruler.distToSlPct != null
              ? `距SL ${ruler.distToSlPct >= 0 ? '+' : ''}${ruler.distToSlPct.toFixed(2)}%`
              : '—'}
          </span>
        </div>

        {/* 双向比例轨道 */}
        <div
          role="img"
          aria-label={`${pos.symbol} 双向价格标尺：现价 ${fmtPriceUsd(pos.markPrice)}，开仓 ${fmtPriceUsd(pos.entryPrice)}，止损 ${fmtPriceUsd(pos.currentSl ?? pos.initialSl)}，TP1 ${fmtPriceUsd(pos.tp1Price)}，TP2 ${fmtPriceUsd(pos.tp2Price)}`}
          className="relative h-3 w-full select-none"
        >
          {/* 轨道底槽（左侧风险区微红 / 右侧盈利区微灰） */}
          <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-base-850">
            <span
              aria-hidden
              className="absolute inset-y-0 left-0 bg-down/18"
              style={{ width: `${ruler.entryPct}%` }}
            />
            <span
              aria-hidden
              className="absolute inset-y-0 right-0 bg-up/12"
              style={{ left: `${ruler.entryPct}%` }}
            />
            {/* 从开仓向现价的真实填充条 */}
            {ruler.fillWidthPct > 0.2 && (
              <span
                aria-hidden
                className={cn(
                  'absolute inset-y-0 rounded-full',
                  ruler.inProfit ? 'bg-up/85' : 'bg-down/85',
                )}
                style={{
                  left: `${ruler.fillLeftPct}%`,
                  width: `${Math.max(1.5, ruler.fillWidthPct)}%`,
                }}
              />
            )}
          </div>

          {/* SL 锚点 (0%) */}
          <span
            aria-hidden
            title={`初始 SL ${fmtPriceUsd(pos.initialSl)}`}
            className="absolute left-0 top-0.5 h-2 w-0.5 rounded-full bg-down"
          />

          {/* Entry 刻度 */}
          <span
            aria-hidden
            title={`开仓 ${fmtPriceUsd(pos.entryPrice)}`}
            className="absolute top-0 h-3 w-0.5 -translate-x-1/2 rounded-full bg-ink-hi/85"
            style={{ left: `${ruler.entryPct}%` }}
          />

          {/* 上移后的保本/锁盈当前 SL 护盾刻度 */}
          {activeSlTrailed && (
            <span
              aria-hidden
              title={`已上移生效止损 ${fmtPriceUsd(pos.currentSl ?? pos.bePlusSl)}`}
              className="absolute top-0 h-3 w-0.5 -translate-x-1/2 rounded-full bg-emerald-400"
              style={{ left: `${ruler.currentSlPct}%` }}
            />
          )}

          {/* TP1 刻度 */}
          <span
            aria-hidden
            title={`TP1 (45% 落袋) ${fmtPriceUsd(pos.tp1Price)}`}
            className="absolute top-0.5 h-2 w-0.5 -translate-x-1/2 rounded-full bg-up"
            style={{ left: `${ruler.tp1Pct}%` }}
          />

          {/* Shelf2 刻度 */}
          <span
            aria-hidden
            title={`Shelf2 (锁 TP1) ${fmtPriceUsd(pos.shelf2Trigger)}`}
            className="absolute top-0.5 h-2 w-0.5 -translate-x-1/2 rounded-full bg-warn"
            style={{ left: `${ruler.shelf2Pct}%` }}
          />

          {/* TP2 锚点 (100%) */}
          <span
            aria-hidden
            title={`TP2 ${fmtPriceUsd(pos.tp2Price)}`}
            className="absolute right-0 top-0.5 h-2 w-0.5 rounded-full bg-up"
          />

          {/* 现价游标 */}
          <span
            aria-hidden
            title={`现价 ${fmtPriceUsd(pos.markPrice)}`}
            className={cn(
              'absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-base-950 shadow-sm [[data-skin="light"]_&]:border-white',
              ruler.inProfit ? 'bg-up' : 'bg-down',
            )}
            style={{ left: `${ruler.markPct}%` }}
          />
        </div>

        {/* 标尺五节点图例 */}
        <div className="flex items-center justify-between text-[9.5px] text-ink-faint">
          <span className="text-down">SL</span>
          <span className={cn(stageMeta.step >= 1 && 'font-medium text-ink-mid')}>开仓</span>
          <span className={cn(stageMeta.step >= 2 && 'font-semibold text-up')}>TP1 45%</span>
          <span className={cn(stageMeta.step >= 3 && 'font-semibold text-warn')}>Shelf2</span>
          <span className="text-up">TP2</span>
        </div>
      </div>

      {/* 行 3：精确价格位（省略末尾无意义 0） */}
      <div className="num grid grid-cols-3 gap-x-2 gap-y-0.5 border-t border-base-800/80 pt-1.5 text-[10.5px]">
        <div className="flex items-center justify-between gap-1 text-ink-lo">
          <span>开仓</span>
          <span className="font-medium text-ink-hi">{fmtPriceUsd(pos.entryPrice)}</span>
        </div>
        <div className="flex items-center justify-between gap-1 text-ink-lo">
          <span>现SL</span>
          <span className={cn('font-medium', isFreeRolled ? 'text-up' : 'text-down')}>
            {fmtPriceUsd(pos.currentSl ?? pos.initialSl)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-1 text-ink-lo">
          <span>BE+</span>
          <span className="text-ink-mid">{fmtPriceUsd(pos.bePlusSl)}</span>
        </div>
        <div className="flex items-center justify-between gap-1 text-ink-lo">
          <span>TP1</span>
          <span className="font-medium text-up">{fmtPriceUsd(pos.tp1Price)}</span>
        </div>
        <div className="flex items-center justify-between gap-1 text-ink-lo">
          <span>Shelf2</span>
          <span className="text-ink-mid">{fmtPriceUsd(pos.shelf2Trigger)}</span>
        </div>
        <div className="flex items-center justify-between gap-1 text-ink-lo">
          <span>TP2</span>
          <span className="font-semibold text-up">{fmtPriceUsd(pos.tp2Price)}</span>
        </div>
      </div>
    </div>
  );
}

/** 动量狙击（`momentum_sniper` · v2.0）右栏专属态势驾驶舱。 */
export function SniperPanel({
  overview,
  loading = false,
  onSelectSymbol,
  actions,
  fillHeight = false,
}: {
  overview: SniperOverview | null | undefined;
  loading?: boolean;
  onSelectSymbol?: (symbol: string) => void;
  actions?: ReactNode;
  fillHeight?: boolean;
}) {
  const heatRatioPct =
    overview && overview.maxHeatPct > 0
      ? Math.max(0, Math.min(100, (overview.openHeatPct / overview.maxHeatPct) * 100))
      : 0;
  const isCooldown = overview?.cooldownActive === true || overview?.riskMode === 'COOLDOWN_TURBO';
  const ctxMem = overview?.contextMemory;
  const activeChars = ctxMem?.activeChars ?? null;
  const maxChars = ctxMem?.maxChars ?? 48_000;
  const charRatioPct =
    activeChars != null && maxChars > 0 ? Math.max(0, Math.min(100, (activeChars / maxChars) * 100)) : 0;
  const tokenStats = overview?.tokenStats;
  const showCacheBar = Boolean(
    tokenStats &&
      (overview?.aiConfirmEnabled ||
        tokenStats.last24h.promptTokens > 0 ||
        tokenStats.total.promptTokens > 0),
  );
  const lessons = overview?.lessons ?? [];
  const excludedSymbols = overview?.excludedSymbols ?? [];
  const watchNotes = overview?.watchNotes ?? [];
  const armedTriggersCount = watchNotes.filter(
    (w) => w.triggerPrice != null && w.triggerPrice > 0,
  ).length;

  return (
    <section
      aria-label={`${MOMENTUM_SNIPER_BRAND_NAME}驾驶舱`}
      className={cn(
        'aq-detail-panel flex flex-col overflow-hidden rounded-xl border border-base-700 bg-base-900',
        fillHeight ? 'min-h-0 flex-1' : '',
      )}
    >
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-base-800 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Crosshair
            aria-hidden
            className="h-4 w-4 shrink-0 text-rose-400 [[data-skin='light']_&]:text-rose-700"
          />
          <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-ink-strong">
            狙击雷达
          </h2>
          <span className="num shrink-0 rounded border border-base-750 bg-base-850/90 px-1 py-px text-[10px] font-medium text-ink-lo">
            {overview?.engineVersion || MOMENTUM_SNIPER_ENGINE_VERSION}
          </span>
          {overview?.aiConfirmEnabled && (
            <span
              title={
                overview.aiModelLabel
                  ? `Solo Commander V2 AI 指挥官：${overview.aiModelLabel}`
                  : '已开启 Solo Commander V2 AI 指挥官操盘'
              }
              className="hidden shrink-0 items-center gap-0.5 rounded border border-indigo-400/45 bg-indigo-500/14 px-1.5 py-px text-[10px] font-medium text-indigo-300 sm:inline-flex [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:text-indigo-800"
            >
              <Sparkles aria-hidden className="h-2.5 w-2.5" />
              <span>AI指挥官</span>
            </span>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>

      {!overview ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-ink-lo">
          <Crosshair aria-hidden className="h-5 w-5 text-ink-faint" />
          <p>{loading ? `正在加载${MOMENTUM_SNIPER_BRAND_NAME}雷达态势…` : '等待首轮 3 分钟 Top-60 雷达扫描后展示'}</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden">
          {/* 块 1 · 风险档位 / BTC 环境 / 热力与槽位 */}
          <div className="shrink-0 space-y-2 border-b border-base-800/80 bg-base-950/35 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                title={
                  isCooldown
                    ? `连续亏损 ${overview.consecutiveLosses} 笔，自动降档冷却模式（单笔 ${overview.targetRiskPct}%）；任一笔净盈利 ≥ +0.5R 立即解除恢复。`
                    : `正常狙击档：单笔目标风险 ${overview.targetRiskPct}%（硬上限 ${overview.maxRiskPct}%），组合总热力上限 ${overview.maxHeatPct}%。`
                }
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px] font-medium leading-tight',
                  isCooldown
                    ? "border-amber-500/45 bg-amber-500/15 text-amber-300 [[data-skin='light']_&]:border-amber-700/40 [[data-skin='light']_&]:bg-amber-500/15 [[data-skin='light']_&]:text-amber-800"
                    : "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
                )}
              >
                {isCooldown ? (
                  <Snowflake aria-hidden className="h-3 w-3 shrink-0" />
                ) : (
                  <ShieldCheck aria-hidden className="h-3 w-3 shrink-0" />
                )}
                <span>
                  {isCooldown
                    ? `冷却降档 · 连亏${overview.consecutiveLosses}`
                    : `正常狙击 · ${overview.targetRiskPct}%`}
                </span>
              </span>

              <SniperBtcBadge btc={overview.btcContext} />
            </div>

            {/* 事件驱动、Prompt 缓存命中率与连续上下文字符水位条 */}
            <div className="num space-y-1.5 rounded-md border border-base-800 bg-base-900/55 px-2 py-1.5 text-[10.5px] text-ink-lo">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                <span>
                  雷达 {Math.round((overview.radarIntervalSeconds ?? 180) / 60)}m 0-Token · 整点{' '}
                  {overview.reportIntervalMinutes ?? 60}m
                </span>
                {ctxMem && (
                  <span
                    title={`持久化多轮对话记忆：当前保留 ${ctxMem.turnCount} 轮原文${
                      ctxMem.activeMessages != null ? ` (${ctxMem.activeMessages}/${ctxMem.maxMessages ?? 32}条)` : ''
                    }${
                      ctxMem.hasCompactedSummary ? ` + 已压缩 ${ctxMem.compactedTurnCount} 轮历史摘要` : ''
                    }${
                      ctxMem.lastCompactedAtMs ? ` · 最近压缩 ${timeAgo(new Date(ctxMem.lastCompactedAtMs).toISOString())}` : ''
                    } · 累计唤醒 ${ctxMem.totalWakeups} 次`}
                    className="text-ink-mid"
                  >
                    记忆 {ctxMem.turnCount}轮
                    {ctxMem.hasCompactedSummary ? `+压${ctxMem.compactedTurnCount}` : ''} ·{' '}
                    {wakeTriggerZh(ctxMem.lastWakeTrigger)}
                  </span>
                )}
              </div>

              {showCacheBar && tokenStats && (
                <div
                  className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-t border-base-800/80 pt-1 text-[10px]"
                  title={`Prompt 缓存命中统计：24h ${fmtCompact(tokenStats.last24h.cachedTokens, 1)} / ${fmtCompact(tokenStats.last24h.promptTokens, 1)} tok${
                    tokenStats.last24h.costUsd != null ? ` ($${tokenStats.last24h.costUsd.toFixed(4)})` : ''
                  } · 累计 ${fmtCompact(tokenStats.total.cachedTokens, 1)} / ${fmtCompact(tokenStats.total.promptTokens, 1)} tok${
                    tokenStats.total.costUsd != null ? ` ($${tokenStats.total.costUsd.toFixed(4)})` : ''
                  }`}
                >
                  <span className="text-ink-faint">Prompt 缓存命中</span>
                  <span className="flex items-center gap-2">
                    <span>
                      24h{' '}
                      <strong className={cn('font-semibold', hitRateTone(tokenStats.last24h.hitRatePct))}>
                        {formatHitRate(tokenStats.last24h)}
                      </strong>
                    </span>
                    <span className="text-ink-faint">·</span>
                    <span>
                      累计{' '}
                      <strong className={cn('font-semibold', hitRateTone(tokenStats.total.hitRatePct))}>
                        {formatHitRate(tokenStats.total)}
                      </strong>
                    </span>
                  </span>
                </div>
              )}

              {ctxMem && activeChars != null && (
                <div
                  className="space-y-1 border-t border-base-800/80 pt-1"
                  title={`上下文字符水位：${activeChars.toLocaleString('en-US')} / ${maxChars.toLocaleString('en-US')} 字符（${charRatioPct.toFixed(1)}%）${
                    ctxMem.activeMessages != null
                      ? ` · 活跃消息 ${ctxMem.activeMessages}/${ctxMem.maxMessages ?? 32}`
                      : ''
                  } · 超限自动无损归档并滚动压缩`}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="text-ink-faint">上下文字符水位</span>
                    <span
                      className={cn(
                        'font-medium',
                        charRatioPct >= 90
                          ? 'text-down'
                          : charRatioPct >= 75
                            ? 'text-warn'
                            : 'text-ink-mid',
                      )}
                    >
                      {activeChars >= 1000 ? `${(activeChars / 1000).toFixed(1)}K` : activeChars} /{' '}
                      {Math.round(maxChars / 1000)}K
                      {ctxMem.activeMessages != null ? ` · ${ctxMem.activeMessages}条` : ''}
                    </span>
                  </div>
                  <progress
                    value={charRatioPct}
                    max={100}
                    aria-label={`上下文字符水位 ${activeChars} / ${maxChars}`}
                    className={cn(
                      'block h-1 w-full overflow-hidden rounded-full bg-base-850',
                      charRatioPct >= 90
                        ? 'accent-rose-400 [&::-moz-progress-bar]:bg-rose-400 [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:bg-rose-400'
                        : charRatioPct >= 75
                          ? 'accent-amber-400 [&::-moz-progress-bar]:bg-amber-400 [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:bg-amber-400'
                          : 'accent-sky-400 [&::-moz-progress-bar]:bg-sky-400 [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:bg-sky-400',
                    )}
                  />
                </div>
              )}
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              {/* 1. 单笔目标风险 */}
              <div className="min-w-0 rounded-md border border-base-750/90 bg-base-900/75 px-2 py-1.5">
                <div className="text-[10px] text-ink-faint">单笔风险</div>
                <div className="num mt-0.5 text-[13px] font-semibold text-ink-strong">
                  {overview.targetRiskPct.toFixed(1)}%
                </div>
                <div className="num truncate text-[10px] text-ink-lo">
                  上限 {overview.maxRiskPct.toFixed(1)}%
                </div>
              </div>

              {/* 2. 组合在途热力 */}
              <div
                className="min-w-0 rounded-md border border-base-750/90 bg-base-900/75 px-2 py-1.5"
                title={`当前在途总止损风险 ${fmtUsd(overview.openHeatUsd, 2)}（占权益 ${overview.openHeatPct.toFixed(1)}% / 上限 ${overview.maxHeatPct}%）；已达 TP1 转 BE+ 的持仓计 $0 热力。`}
              >
                <div className="flex items-center gap-1 text-[10px] text-ink-faint">
                  <Flame aria-hidden className="h-3 w-3 shrink-0 text-rose-400 [[data-skin='light']_&]:text-rose-700" />
                  <span className="truncate">组合热力</span>
                </div>
                <div className="num mt-0.5 text-[13px] font-semibold text-ink-strong">
                  {overview.openHeatPct.toFixed(1)}%
                  <span className="text-[10.5px] font-normal text-ink-lo">
                    /{overview.maxHeatPct}%
                  </span>
                </div>
                <progress
                  value={heatRatioPct}
                  max={100}
                  aria-label={`组合热力 ${overview.openHeatPct.toFixed(1)}% / ${overview.maxHeatPct}%`}
                  className={cn(
                    'mt-1 block h-1 w-full overflow-hidden rounded-full bg-base-850',
                    heatRatioPct >= 85
                      ? 'accent-amber-400 [&::-moz-progress-bar]:bg-amber-400 [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:bg-amber-400'
                      : 'accent-rose-400 [&::-moz-progress-bar]:bg-rose-400 [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:bg-rose-400',
                  )}
                />
              </div>

              {/* 3. 槽位与免费奔跑 */}
              <div className="min-w-0 rounded-md border border-base-750/90 bg-base-900/75 px-2 py-1.5">
                <div className="text-[10px] text-ink-faint">狙击槽位</div>
                <div className="num mt-0.5 text-[13px] font-semibold text-ink-strong">
                  {overview.openPositionsCount + (overview.pendingEntriesCount ?? 0)}
                  <span className="text-[10.5px] font-normal text-ink-lo">
                    /{overview.maxPositions}
                  </span>
                </div>
                <div className="num truncate text-[10px] text-ink-lo">
                  {(overview.pendingEntriesCount ?? 0) > 0 ? (
                    <span className="text-accent">含 {overview.pendingEntriesCount} 限价挂单</span>
                  ) : overview.freeRolledCount > 0 ? (
                    <span className="text-up">含 {overview.freeRolledCount} 免费奔跑</span>
                  ) : (
                    <span>同向 ≤2 仓</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 块 2 · 可滚动主体（在途仓位推进 + Top-60 雷达候选表） */}
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden px-3 py-2.5">
            {/* 在途狙击仓位 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-ink-hi">
                  在途仓位 ({overview.positions.length})
                </span>
                <span className="text-[10.5px] text-ink-faint">TP1 先落袋 45% → BE+ → 锁 TP1</span>
              </div>
              {overview.positions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-base-750 bg-base-950/30 px-3 py-3 text-center text-[11px] text-ink-faint">
                  空仓待命 · 满足三周期 A+ 共振与 6 点微观盘口后自动狙击
                </div>
              ) : (
                <div className="space-y-2">
                  {overview.positions.map((pos) => (
                    <SniperPositionCard
                      key={`${pos.symbol}-${pos.side}`}
                      pos={pos}
                      onSelectSymbol={onSelectSymbol}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* 待成交回踩平台限价挂单（ENTER_LIMIT） */}
            {(overview.pendingEntries?.length ?? 0) > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-semibold text-ink-hi">
                    待成交回踩限价单 ({overview.pendingEntries.length})
                  </span>
                  <span className="text-[10.5px] text-ink-faint">触 TP1 踏空 / 破 SL 自动撤单</span>
                </div>
                <div className="space-y-1.5">
                  {overview.pendingEntries.map((pe) => {
                    const isLong = pe.side === 'long';
                    const dist = computePendingEntryDistances(pe);
                    const estMarginUsd =
                      pe.leverage > 0 && pe.qty > 0 && pe.limitPrice > 0
                        ? (pe.qty * pe.limitPrice) / pe.leverage
                        : 0;
                    return (
                      <div
                        key={`pend-${pe.symbol}-${pe.side}`}
                        className="space-y-1.5 rounded-lg border border-sky-500/30 bg-sky-500/6 p-2 text-xs [[data-skin='light']_&]:border-sky-700/25"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onSelectSymbol?.(pe.symbol)}
                              className="truncate font-semibold text-ink-strong hover:text-accent"
                            >
                              {stripUsdt(pe.symbol)}
                            </button>
                            <span
                              className={cn(
                                'shrink-0 rounded px-1 py-px text-[10px] font-semibold leading-tight',
                                isLong ? 'bg-up/15 text-up' : 'bg-down/15 text-down',
                              )}
                            >
                              {isLong ? '多' : '空'}
                            </span>
                            <span className="num shrink-0 rounded border border-base-750 bg-base-900 px-1 py-px text-[10px] text-ink-mid">
                              {pe.leverage}×
                            </span>
                            {estMarginUsd > 0 && (
                              <span className="num text-[10px] text-ink-lo">
                                保证金 {fmtUsd(estMarginUsd, 2)}
                              </span>
                            )}
                          </div>
                          <span className="num shrink-0 text-[10.5px] text-ink-lo">
                            {pe.elapsedMinutes}m/{pe.maxWaitMinutes}m
                          </span>
                        </div>
                        <div className="num grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10.5px] text-ink-lo">
                          <div className="flex items-center justify-between">
                            <span>现价</span>
                            <span className="font-semibold text-ink-hi">{fmtPriceUsd(pe.markPrice)}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>挂单</span>
                            <span className="font-semibold text-sky-300 [[data-skin='light']_&]:text-sky-800">
                              {fmtPriceUsd(pe.limitPrice)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>SL</span>
                            <span className="font-medium text-down">{fmtPriceUsd(pe.initialSl)}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>TP1</span>
                            <span className="font-medium text-up">{fmtPriceUsd(pe.tp1Price)}</span>
                          </div>
                        </div>
                        {/* 距成交 / 距 TP1 踏空 / 距 SL 失效百分比徽章 */}
                        <div className="num flex flex-wrap items-center gap-1 text-[9.5px]">
                          {dist.distToFillPct != null && (
                            <span
                              title="现价距限价成交位的百分比距离，越小越接近回踩成交"
                              className={cn(
                                'rounded border px-1.5 py-px font-medium',
                                dist.distToFillPct <= 0.5
                                  ? "border-sky-400/50 bg-sky-500/18 text-sky-200 [[data-skin='light']_&]:border-sky-700/45 [[data-skin='light']_&]:text-sky-900"
                                  : "border-sky-500/35 bg-sky-500/10 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:text-sky-800",
                              )}
                            >
                              距成交 {dist.distToFillPct.toFixed(2)}%
                            </span>
                          )}
                          {dist.distToTp1Pct != null && (
                            <span
                              title="现价距 TP1 踏空撤单线的距离（正数尚未越线，负数已踏空待撤）"
                              className={cn(
                                'rounded border px-1.5 py-px font-medium',
                                dist.distToTp1Pct <= 0
                                  ? 'border-down/45 bg-down/14 text-down'
                                  : dist.distToTp1Pct <= 0.8
                                    ? 'border-warn/45 bg-warn/14 text-warn'
                                    : "border-emerald-500/35 bg-emerald-500/10 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:text-emerald-800",
                              )}
                            >
                              距TP1踏空 {dist.distToTp1Pct >= 0 ? '+' : ''}
                              {dist.distToTp1Pct.toFixed(2)}%
                            </span>
                          )}
                          {dist.distToSlPct != null && (
                            <span
                              title="现价距 SL 失效撤单线的安全距离（正数仍在安全侧）"
                              className={cn(
                                'rounded border px-1.5 py-px font-medium',
                                dist.distToSlPct <= 0
                                  ? 'border-down/45 bg-down/14 text-down'
                                  : dist.distToSlPct <= 0.8
                                    ? 'border-warn/45 bg-warn/14 text-warn'
                                    : 'border-base-700 bg-base-900/70 text-ink-mid',
                              )}
                            >
                              距SL失效 {dist.distToSlPct >= 0 ? '+' : ''}
                              {dist.distToSlPct.toFixed(2)}%
                            </span>
                          )}
                        </div>
                        {pe.thesis && (
                          <div className="truncate text-[10.5px] text-ink-mid" title={pe.thesis}>
                            {pe.thesis}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 活跃 WAIT 1s 穿价触发器（折叠面板） */}
            {(watchNotes.length > 0 || overview.aiConfirmEnabled) && (
              <details className="group rounded-lg border border-base-800 bg-base-950/35">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-semibold text-ink-hi hover:bg-base-850/45 [&::-webkit-details-marker]:hidden">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <ChevronRight
                      aria-hidden
                      className="h-3.5 w-3.5 shrink-0 text-ink-lo transition-transform group-open:rotate-90 motion-reduce:transition-none"
                    />
                    <Radar
                      aria-hidden
                      className="h-3.5 w-3.5 shrink-0 text-violet-300 [[data-skin='light']_&]:text-violet-700"
                    />
                    <span className="truncate">WAIT 1s 穿价触发器 ({watchNotes.length})</span>
                  </span>
                  <span className="num shrink-0 text-[10px] font-normal text-ink-faint">
                    {armedTriggersCount > 0 ? `已挂 ${armedTriggersCount} 条件` : '无活跃触发'}
                  </span>
                </summary>
                <div className="space-y-1.5 border-t border-base-800/80 px-2.5 py-2">
                  {watchNotes.length === 0 ? (
                    <div className="text-center text-[10.5px] text-ink-faint">
                      暂无活跃 WAIT 穿价观察条件
                    </div>
                  ) : (
                    watchNotes.map((w) => {
                      const isLong = w.side === 'long';
                      const hasTrigger = w.triggerPrice != null && w.triggerPrice > 0;
                      const triggerDirText =
                        w.triggerSide === 'below' ? '≤' : w.triggerSide === 'above' ? '≥' : '@';
                      const cdSec = w.cooldownRemainingSec ?? 0;
                      return (
                        <div
                          key={`watch-${w.symbol}-${w.side}`}
                          className="space-y-1 rounded-md border border-base-800/90 bg-base-900/55 px-2 py-1.5 text-[10.5px]"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => onSelectSymbol?.(w.symbol)}
                                className="font-semibold text-ink-strong hover:text-accent"
                              >
                                {stripUsdt(w.symbol)}
                              </button>
                              <span
                                className={cn(
                                  'rounded px-1 py-px text-[9.5px] font-semibold',
                                  isLong ? 'bg-up/15 text-up' : 'bg-down/15 text-down',
                                )}
                              >
                                {isLong ? '多' : '空'}
                              </span>
                              <span
                                className={cn(
                                  'rounded px-1 py-px text-[9.5px] font-medium',
                                  w.action === 'reject'
                                    ? 'bg-down/12 text-down'
                                    : "bg-violet-500/15 text-violet-300 [[data-skin='light']_&]:text-violet-800",
                                )}
                              >
                                {w.action === 'reject' ? 'REJECT' : 'WAIT'}
                              </span>
                            </div>
                            <span className="num shrink-0 text-[10px] text-ink-faint">
                              {cdSec > 0 ? `冷却 ${Math.ceil(cdSec / 60)}m` : '可触发'}
                            </span>
                          </div>
                          {(hasTrigger || (w.invalidatePrice != null && w.invalidatePrice > 0)) && (
                            <div className="num flex flex-wrap items-center gap-1.5 text-[10px]">
                              {hasTrigger && (
                                <span className="rounded border border-violet-400/40 bg-violet-500/12 px-1.5 py-px font-medium text-violet-200 [[data-skin='light']_&]:border-violet-700/35 [[data-skin='light']_&]:text-violet-900">
                                  1s 触发 {triggerDirText} {fmtPriceUsd(w.triggerPrice)}
                                </span>
                              )}
                              {w.invalidatePrice != null && w.invalidatePrice > 0 && (
                                <span className="rounded border border-down/35 bg-down/10 px-1.5 py-px text-down">
                                  失效 {fmtPriceUsd(w.invalidatePrice)}
                                </span>
                              )}
                              <span className="text-ink-faint">记价 {fmtPriceUsd(w.price)}</span>
                            </div>
                          )}
                          {w.note && (
                            <p className="line-clamp-2 text-[10px] leading-snug text-ink-mid">
                              {w.note}
                            </p>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </details>
            )}

            {/* 自进化 lessons.md 守则与排雷黑名单（折叠面板） */}
            {(lessons.length > 0 || excludedSymbols.length > 0 || overview.aiConfirmEnabled) && (
              <details className="group rounded-lg border border-base-800 bg-base-950/35">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-semibold text-ink-hi hover:bg-base-850/45 [&::-webkit-details-marker]:hidden">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <ChevronRight
                      aria-hidden
                      className="h-3.5 w-3.5 shrink-0 text-ink-lo transition-transform group-open:rotate-90 motion-reduce:transition-none"
                    />
                    <BookOpen
                      aria-hidden
                      className="h-3.5 w-3.5 shrink-0 text-emerald-300 [[data-skin='light']_&]:text-emerald-700"
                    />
                    <span className="truncate">自进化守则 &amp; 排雷黑名单</span>
                  </span>
                  <span className="num shrink-0 text-[10px] font-normal text-ink-faint">
                    守则 {lessons.length} · 拉黑 {excludedSymbols.length}
                  </span>
                </summary>
                <div className="space-y-2 border-t border-base-800/80 px-2.5 py-2 text-[10.5px]">
                  {excludedSymbols.length > 0 && (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1 text-[10px] font-medium text-down">
                        <Ban aria-hidden className="h-3 w-3 shrink-0" />
                        <span>永久排雷黑名单 ({excludedSymbols.length})</span>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {excludedSymbols.map((sym) => (
                          <span
                            key={sym}
                            className="num rounded border border-down/35 bg-down/10 px-1.5 py-px text-[10px] font-medium text-down"
                          >
                            {stripUsdt(sym)}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {lessons.length > 0 ? (
                    <div className="space-y-1">
                      <div className="text-[10px] font-medium text-ink-lo">
                        实盘自进化守则（lessons.md）
                      </div>
                      <ol className="max-h-44 list-decimal space-y-1 overflow-y-auto pl-4 text-[10.5px] leading-snug text-ink-mid">
                        {lessons.map((rule, idx) => (
                          <li key={idx}>{rule}</li>
                        ))}
                      </ol>
                    </div>
                  ) : (
                    excludedSymbols.length === 0 && (
                      <div className="text-center text-[10.5px] text-ink-faint">
                        尚无沉淀守则或拉黑标的，复盘后自动写入 lessons.md
                      </div>
                    )
                  )}
                </div>
              </details>
            )}

            {/* 最新 Top-60 A+ 雷达候选 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-ink-hi">
                  最近雷达候选 ({overview.radarCandidates.length})
                </span>
                <span className="num text-[10.5px] text-ink-faint">
                  {overview.lastScanAt ? `扫描于 ${timeAgo(overview.lastScanAt)}` : '待首次扫描'}
                </span>
              </div>

              {overview.radarCandidates.length === 0 ? (
                <div className="rounded-lg border border-base-800 bg-base-950/30 px-3 py-4 text-center text-[11px] text-ink-faint">
                  本轮全市场 Top-60 无同时满足 4H=1H=15m 共振的 A+ 标的
                </div>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="动量狙击 Top-60 A+ 雷达候选表"
                  className="overflow-x-auto rounded-lg border border-base-800 bg-base-950/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  <table className="w-full min-w-[330px] border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="border-b border-base-800 bg-base-900/75 text-[10px] font-medium text-ink-faint">
                        <th scope="col" className="px-2 py-1.5">
                          标的
                        </th>
                        <th scope="col" className="px-1.5 py-1.5 text-right">
                          评分/效率
                        </th>
                        <th scope="col" className="px-1.5 py-1.5 text-right">
                          盘口/价差
                        </th>
                        <th scope="col" className="px-2 py-1.5 text-right">
                          状态
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-base-800/70">
                      {overview.radarCandidates.map((cand) => {
                        const statusMeta =
                          CANDIDATE_STATUS_META[cand.status] ?? CANDIDATE_STATUS_META.radar_only;
                        const isLong = cand.side === 'long';
                        const tipParts = [
                          `${cand.symbol} ${isLong ? '多' : '空'} · 评分 ${cand.score.toFixed(1)}`,
                          `1H eff=${cand.eff1h.toFixed(2)} ATR=${cand.atr1hPct.toFixed(2)}% dE9=${cand.distEma9Pct.toFixed(2)}%`,
                          cand.top20DepthUsd != null
                            ? `Top20深度 $${(cand.top20DepthUsd / 1000).toFixed(1)}k · 失衡 ${cand.top20Imb != null ? `${(cand.top20Imb * 100).toFixed(0)}%` : '—'}`
                            : null,
                          cand.suggestedSl != null && cand.suggestedTp1 != null
                            ? `SL ${fmtPriceUsd(cand.suggestedSl)} / TP1 ${fmtPriceUsd(cand.suggestedTp1)} / TP2 ${fmtPriceUsd(cand.suggestedTp2)}${cand.netRrTaker != null ? ` (净RR ${cand.netRrTaker.toFixed(2)})` : ''}`
                            : null,
                          cand.detail,
                        ]
                          .filter(Boolean)
                          .join('\n');

                        return (
                          <tr
                            key={`${cand.symbol}-${cand.side}`}
                            title={tipParts}
                            className="transition hover:bg-base-850/55"
                          >
                            <td className="px-2 py-1.5 align-top">
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => onSelectSymbol?.(cand.symbol)}
                                  className="font-semibold text-ink-strong hover:text-accent"
                                >
                                  {stripUsdt(cand.symbol)}
                                </button>
                                <span
                                  className={cn(
                                    'rounded px-1 py-px text-[9.5px] font-semibold leading-tight',
                                    isLong ? 'bg-up/15 text-up' : 'bg-down/15 text-down',
                                  )}
                                >
                                  {isLong ? '多' : '空'}
                                </span>
                              </div>
                              <div className="num text-[10px] text-ink-faint">
                                {fmtPriceUsd(cand.lastPrice)} · 24h {cand.chg24hPct >= 0 ? '+' : ''}
                                {cand.chg24hPct.toFixed(1)}%
                              </div>
                            </td>
                            <td className="num px-1.5 py-1.5 text-right align-top">
                              <div className="font-semibold text-ink-hi">{cand.score.toFixed(1)}</div>
                              <div className="text-[10px] text-ink-faint">
                                e={cand.eff1h.toFixed(2)} · a={cand.atr1hPct.toFixed(1)}%
                              </div>
                            </td>
                            <td className="num px-1.5 py-1.5 text-right align-top">
                              <div className="text-ink-mid">
                                {cand.top20DepthUsd != null
                                  ? `$${(cand.top20DepthUsd / 1000).toFixed(0)}k`
                                  : '—'}
                              </div>
                              <div className="text-[10px] text-ink-faint">
                                {cand.spreadBps != null ? `${cand.spreadBps.toFixed(1)}bp` : '—'}
                                {cand.basisPct != null
                                  ? ` · ${cand.basisPct >= 0 ? '+' : ''}${cand.basisPct.toFixed(2)}%`
                                  : ''}
                              </div>
                            </td>
                            <td className="px-2 py-1.5 text-right align-top">
                              <span
                                className={cn(
                                  'inline-block rounded border px-1.5 py-px text-[10px] font-medium leading-tight',
                                  statusMeta.className,
                                )}
                              >
                                {statusMeta.label}
                              </span>
                              {cand.detail && (
                                <div className="mt-0.5 max-w-[110px] truncate text-[9.5px] text-ink-faint">
                                  {cand.detail}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* 跨压缩持久化交易日记与整点播报 */}
            {(overview.journal?.length ?? 0) > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-semibold text-ink-hi">
                    指挥官日记 &amp; 播报 ({overview.journal!.length})
                  </span>
                  <span className="text-[10.5px] text-ink-faint">跨压缩持久记忆</span>
                </div>
                <div className="space-y-1">
                  {overview.journal!.slice(0, 8).map((entry, idx) => {
                    const km = JOURNAL_KIND_META[entry.kind] ?? JOURNAL_KIND_META.note!;
                    return (
                      <div
                        key={`${entry.at}-${idx}`}
                        className="rounded-md border border-base-800/90 bg-base-950/35 px-2 py-1.5 text-[11px] leading-snug"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex min-w-0 items-center gap-1">
                            <span className={cn('shrink-0 rounded px-1 py-px text-[9.5px] font-medium', km.className)}>
                              {km.label}
                            </span>
                            {entry.symbol && (
                              <button
                                type="button"
                                onClick={() => onSelectSymbol?.(entry.symbol!)}
                                className="font-semibold text-ink-strong hover:text-accent"
                              >
                                {stripUsdt(entry.symbol)}
                              </button>
                            )}
                          </div>
                          <span className="num shrink-0 text-[10px] text-ink-faint">
                            {timeAgo(entry.at)}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[10.5px] text-ink-mid">
                          {entry.summary}
                        </p>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 底部累计统计条 */}
          <div className="num shrink-0 truncate border-t border-base-800 bg-base-950/40 px-3 py-1.5 text-[10.5px] text-ink-faint">
            扫描 {overview.stats.totalScans} · 命中 {overview.stats.radarHits}
            {(overview.stats.aiWaits ?? 0) > 0 ? ` · 观察 ${overview.stats.aiWaits}` : ''} · 开仓{' '}
            {overview.stats.entriesPlaced}
            {(overview.stats.limitEntriesPlaced ?? 0) > 0 ? ` · 限价 ${overview.stats.limitEntriesPlaced}` : ''} · TP1落袋{' '}
            {overview.stats.tp1BankedCount} · 锁TP1 {overview.stats.shelf2LockedCount} · 满贯{' '}
            {overview.stats.tp2GrandSlamCount}
          </div>
        </div>
      )}
    </section>
  );
}
