import type { ReactNode } from 'react';
import {
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  type SniperOverview,
  type SniperPositionPlanView,
  type SniperPositionStage,
  type SniperRadarCandidateView,
} from '@aq/shared';
import {
  Activity,
  AlertTriangle,
  Crosshair,
  Flame,
  ShieldCheck,
  Snowflake,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { fmtPriceUsd, fmtUsd, fmtUsdSigned, pnlColor, timeAgo } from '../lib/format';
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

/** BTC 盘口环境紧凑徽章（供驾驶舱与详情页次要信息栏共用）。 */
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

  const title = `BTC 现价 ${fmtPriceUsd(btc.price)} · 1H ${biasZh(btc.bias1h)}(${btc.chg1hPct >= 0 ? '+' : ''}${btc.chg1hPct.toFixed(2)}%) · 15m ${biasZh(btc.bias15m)}(${btc.chg15mPct >= 0 ? '+' : ''}${btc.chg15mPct.toFixed(2)}%)${alertText ? ` · ${alertText}` : ''}`;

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
      <span>
        BTC {biasZh(btc.bias1h)}/{biasZh(btc.bias15m)}
      </span>
      <span className="opacity-90">
        {btc.chg15mPct >= 0 ? '+' : ''}
        {btc.chg15mPct.toFixed(2)}%
      </span>
      {alertText && <span className="font-semibold">· {alertText}</span>}
    </span>
  );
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
  const clampedTp2Pct = Math.max(0, Math.min(100, pos.progressToTp2Pct));
  const clampedTp1Pct = Math.max(0, Math.min(100, pos.progressToTp1Pct));
  const isFreeRolled = pos.activeHeatUsd <= 0.001;
  const marginEst =
    pos.markPrice > 0 && pos.currentQty > 0 && pos.leverage > 0
      ? (pos.currentQty * pos.markPrice) / pos.leverage
      : 0;

  return (
    <div className="space-y-1.5 rounded-lg border border-base-750/90 bg-base-950/45 p-2.5 text-xs">
      {/* 行 1：币种 + 方向 + 杠杆 + 阶段 + 浮盈 */}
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
          <div className="text-[10px] text-ink-faint">
            {isFreeRolled ? (
              <span className="text-up">$0 热力</span>
            ) : (
              <span>热力 {fmtUsd(pos.activeHeatUsd, 2)}</span>
            )}
            {marginEst > 0 ? ` · 保证金 ${fmtUsd(marginEst, 2)}` : ''}
          </div>
        </div>
      </div>

      {/* 行 2：三段式推进条（开仓 → TP1 45% → Shelf2 → TP2） */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[10px] text-ink-faint">
          <span className={cn(stageMeta.step >= 1 && 'font-medium text-ink-mid')}>开仓</span>
          <span className={cn(stageMeta.step >= 2 && 'font-semibold text-up')}>
            TP1 45% ({Math.round(clampedTp1Pct)}%)
          </span>
          <span className={cn(stageMeta.step >= 3 && 'font-semibold text-warn')}>Shelf2</span>
          <span>TP2 ({Math.round(clampedTp2Pct)}%)</span>
        </div>
        <progress
          value={clampedTp2Pct}
          max={100}
          aria-label={`${pos.symbol} 推进至 TP2 进度 ${Math.round(clampedTp2Pct)}%`}
          className={cn(
            'block h-1.5 w-full overflow-hidden rounded-full bg-base-850',
            stageMeta.step >= 2
              ? 'accent-emerald-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-emerald-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-emerald-400'
              : 'accent-rose-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-rose-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-850 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-rose-400',
          )}
        />
      </div>

      {/* 行 3：精确价格位（省略末尾 0，与主盘一致） */}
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

            {/* 事件驱动与连续上下文记忆条 */}
            <div className="num flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-md border border-base-800 bg-base-900/55 px-2 py-1 text-[10.5px] text-ink-lo">
              <span>
                雷达 {Math.round((overview.radarIntervalSeconds ?? 180) / 60)}m 0-Token · 整点{' '}
                {overview.reportIntervalMinutes ?? 60}m 播报
              </span>
              {overview.contextMemory && (
                <span
                  title={`持久化多轮对话记忆：当前保留 ${overview.contextMemory.turnCount} 轮原文${overview.contextMemory.hasCompactedSummary ? ` + 已自动压缩 ${overview.contextMemory.compactedTurnCount} 轮历史摘要` : ''} · 累计唤醒 ${overview.contextMemory.totalWakeups} 次`}
                  className="text-ink-mid"
                >
                  记忆 {overview.contextMemory.turnCount}轮
                  {overview.contextMemory.hasCompactedSummary
                    ? `+压${overview.contextMemory.compactedTurnCount}`
                    : ''}{' '}
                  · {wakeTriggerZh(overview.contextMemory.lastWakeTrigger)}
                </span>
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
                    return (
                      <div
                        key={`pend-${pe.symbol}-${pe.side}`}
                        className="space-y-1 rounded-lg border border-sky-500/30 bg-sky-500/6 p-2 text-xs [[data-skin='light']_&]:border-sky-700/25"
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
                          </div>
                          <span className="num text-[10.5px] text-ink-lo">
                            已等 {pe.elapsedMinutes}m / {pe.maxWaitMinutes}m
                          </span>
                        </div>
                        <div className="num grid grid-cols-3 gap-x-2 text-[10.5px] text-ink-lo">
                          <div>
                            挂单 <span className="font-semibold text-ink-hi">{fmtPriceUsd(pe.limitPrice)}</span>
                          </div>
                          <div>
                            SL <span className="font-medium text-down">{fmtPriceUsd(pe.initialSl)}</span>
                          </div>
                          <div>
                            TP1 <span className="font-medium text-up">{fmtPriceUsd(pe.tp1Price)}</span>
                          </div>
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
