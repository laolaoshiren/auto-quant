import { useMemo, useState, type ReactNode } from 'react';
import type { V4AllocationOverviewItem, V4PortfolioOverview, V4SleeveSource } from '@aq/shared';
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Clock,
  Coins,
  Layers,
  Scale,
  ShieldAlert,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { fmtUsd, fmtUsdSigned, pnlColor } from '../lib/format';
import { cn } from './ui';

type AllocationFilter = 'all' | 'long' | 'short' | 'carry' | 'trend';

const SOURCE_META: Record<
  V4SleeveSource,
  { label: string; shortLabel: string; className: string; title: string }
> = {
  both: {
    label: '双引擎共振',
    shortLabel: '共振',
    className:
      "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
    title: '引擎 A（7d 资金费套利）与引擎 B（宏观 CTA 趋势）同时给出权重贡献，内部自动净额轧差。',
  },
  carry: {
    label: '资金费',
    shortLabel: '资金费',
    className:
      "border-sky-500/35 bg-sky-500/12 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
    title: '引擎 A（7d 跨截面资金费拥挤度套利）：每 72h 换仓，做多极负 / 做空极正资金费标的并做波动率中性对冲。',
  },
  trend: {
    label: '宏观趋势',
    shortLabel: '趋势',
    className:
      "border-violet-500/35 bg-violet-500/12 text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:bg-violet-500/12 [[data-skin='light']_&]:text-violet-800",
    title: '引擎 B（Top-12 多周期宏观 CTA 趋势）：融合 5d/15d、10d/30d、20d/60d EMA 与 20d Donchian 中轴，每 24h 调仓。',
  },
  untracked: {
    label: '待清仓',
    shortLabel: '待退',
    className:
      "border-base-700 bg-base-850 text-ink-lo [[data-skin='light']_&]:border-base-700 [[data-skin='light']_&]:text-ink-lo",
    title: '当前不在最新目标权重池中，将在下次换仓窗口自动退出释放保证金。',
  },
};

export function V4SourceBadge({
  source,
  compact = false,
}: {
  source: V4SleeveSource;
  compact?: boolean;
}) {
  const meta = SOURCE_META[source];
  return (
    <span
      title={meta.title}
      data-aq-tip={meta.title}
      className={cn(
        'inline-flex shrink-0 items-center whitespace-nowrap rounded border px-1.5 py-px text-[10.5px] font-medium leading-tight',
        meta.className,
      )}
    >
      {compact ? meta.shortLabel : meta.label}
    </span>
  );
}

function fmtCountdown(nextMs: number, nowMs: number): string {
  if (!(nextMs > 0)) return '待首次计算';
  const diffMs = nextMs - nowMs;
  if (diffMs <= 60_000) return '即将到期';
  const totalMin = Math.round(diffMs / 60_000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}天${remHours}时`;
  }
  return hours > 0 ? `${hours}时${mins}分` : `${mins}分钟`;
}

function cycleProgressPct(lastMs: number, intervalHours: number, nowMs: number): number {
  if (!(lastMs > 0) || !(intervalHours > 0)) return 0;
  const elapsed = Math.max(0, nowMs - lastMs);
  const total = intervalHours * 3_600_000;
  return Math.max(2, Math.min(100, Math.round((elapsed / total) * 100)));
}

function stripUsdt(symbol: string): string {
  return symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
}

/**
 * AutoQuant V4 双引擎全天候组合透视面板（详情页右侧专属指挥舱）。
 *
 * 桌面端高密度信息层次：
 *  1. 双引擎 24h / 72h 换仓倒计时与原生 `<progress>` 周期进度；
 *  2. 资金体量分层、25% 死区护栏与小资金自动跳过说明（如 100 U 自动跳过 BTC）；
 *  3. 居中对称多空权重条矩阵（按引擎归因筛选，点击任意币种直切左侧 K 线图）。
 */
export function V4PortfolioPanel({
  overview,
  loading = false,
  onSelectSymbol,
  actions,
  fillHeight = false,
}: {
  overview: V4PortfolioOverview | null;
  loading?: boolean;
  onSelectSymbol?: (symbol: string) => void;
  actions?: ReactNode;
  fillHeight?: boolean;
}) {
  const [filter, setFilter] = useState<AllocationFilter>('all');
  const nowMs = Date.now();

  const counts = useMemo(() => {
    const rows = overview?.allocations ?? [];
    let long = 0;
    let short = 0;
    let carry = 0;
    let trend = 0;
    for (const r of rows) {
      const signed = r.currentNotionalUsd !== 0 ? r.currentNotionalUsd : r.netWeight;
      if (signed > 0) long += 1;
      else if (signed < 0) short += 1;
      if (r.source === 'carry' || r.source === 'both') carry += 1;
      if (r.source === 'trend' || r.source === 'both') trend += 1;
    }
    return { all: rows.length, long, short, carry, trend };
  }, [overview?.allocations]);

  const visibleRows = useMemo<V4AllocationOverviewItem[]>(() => {
    const rows = overview?.allocations ?? [];
    if (filter === 'all') return rows;
    return rows.filter((r) => {
      const signed = r.currentNotionalUsd !== 0 ? r.currentNotionalUsd : r.netWeight;
      if (filter === 'long') return signed > 0;
      if (filter === 'short') return signed < 0;
      if (filter === 'carry') return r.source === 'carry' || r.source === 'both';
      if (filter === 'trend') return r.source === 'trend' || r.source === 'both';
      return true;
    });
  }, [overview?.allocations, filter]);

  const maxAbsWeight = useMemo(() => {
    const rows = overview?.allocations ?? [];
    let peak = Math.max(0.12, overview?.maxSingleWeight ?? 0.28);
    for (const r of rows) {
      const absW = Math.abs(r.netWeight);
      if (absW > peak) peak = absW;
    }
    return peak;
  }, [overview?.allocations, overview?.maxSingleWeight]);

  const carryPct = overview ? cycleProgressPct(overview.lastCarryRebalanceMs, overview.carryIntervalHours, nowMs) : 0;
  const trendPct = overview ? cycleProgressPct(overview.lastTrendRebalanceMs, overview.trendIntervalHours, nowMs) : 0;
  const trendNetPct = overview ? overview.metrics.trendNetWeight * 100 : 0;
  const trendBias =
    trendNetPct >= 8
      ? { label: '顺势偏多', tone: 'text-up', Icon: ArrowUpRight }
      : trendNetPct <= -8
        ? { label: '顺势偏空', tone: 'text-down', Icon: ArrowDownRight }
        : { label: '多空均衡', tone: 'text-ink-mid', Icon: Scale };

  const filterOptions: Array<{ id: AllocationFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'long', label: '多头', count: counts.long },
    { id: 'short', label: '空头', count: counts.short },
    { id: 'carry', label: '资金费', count: counts.carry },
    { id: 'trend', label: '趋势', count: counts.trend },
  ];

  return (
    <section
      aria-label="V4 双引擎组合透视"
      className={cn(
        'aq-detail-panel flex flex-col overflow-hidden rounded-xl border border-base-700 bg-base-900',
        fillHeight ? 'min-h-0 flex-1' : '',
      )}
    >
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-base-800 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles aria-hidden className="h-4 w-4 shrink-0 text-emerald-400 [[data-skin='light']_&]:text-emerald-700" />
          <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-ink-strong">
            双引擎组合透视
          </h2>
          {overview && (
            <span className="num hidden shrink-0 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-px text-[10.5px] font-medium text-emerald-300 sm:inline-flex [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:text-emerald-800">
              {overview.profileLabel} · ≤{overview.maxGrossLeverage}x
            </span>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>

      {!overview ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-ink-lo">
          <Activity aria-hidden className="h-5 w-5 text-ink-faint" />
          <p>{loading ? '正在加载 V4 双引擎组合状态…' : '等待首轮 4h 建仓后生成组合权重透视'}</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* 1. 双引擎倒计时与周期进度卡 */}
          <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-base-800/80 p-3">
            {/* 引擎 A · 7d 资金费套利 */}
            <div className="rounded-lg border border-base-750/90 bg-base-950/55 px-2.5 py-2">
              <div className="flex items-center justify-between gap-1 text-[11px]">
                <span className="inline-flex items-center gap-1 font-medium text-sky-300 [[data-skin='light']_&]:text-sky-800">
                  <Coins aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  <span>引擎 A · 资金费</span>
                </span>
                <span className="num text-[10.5px] text-ink-faint">{overview.carryIntervalHours}h</span>
              </div>
              <div className="mt-1.5 flex items-baseline justify-between gap-1">
                <span className="num text-[13px] font-semibold text-ink-strong">
                  多 {overview.heldCarryLongs.length} · 空 {overview.heldCarryShorts.length}
                </span>
                <span
                  className="num inline-flex items-center gap-0.5 text-[11px] text-ink-lo"
                  title="距离下次 72h 资金费拥挤度全市场重算换仓的剩余时间"
                >
                  <Clock aria-hidden className="h-3 w-3 opacity-75" />
                  {fmtCountdown(overview.nextCarryRebalanceMs, nowMs)}
                </span>
              </div>
              <progress
                aria-label="引擎 A 资金费套利 72 小时换仓周期进度"
                max={100}
                value={carryPct}
                className="mt-1.5 block h-1.5 w-full overflow-hidden rounded-full accent-sky-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-sky-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-sky-400"
              />
            </div>

            {/* 引擎 B · 宏观 CTA 趋势 */}
            <div className="rounded-lg border border-base-750/90 bg-base-950/55 px-2.5 py-2">
              <div className="flex items-center justify-between gap-1 text-[11px]">
                <span className="inline-flex items-center gap-1 font-medium text-violet-300 [[data-skin='light']_&]:text-violet-800">
                  <TrendingUp aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  <span>引擎 B · 宏观趋势</span>
                </span>
                <span className="num text-[10.5px] text-ink-faint">{overview.trendIntervalHours}h</span>
              </div>
              <div className="mt-1.5 flex items-baseline justify-between gap-1">
                <span className={cn('inline-flex items-center gap-0.5 text-[13px] font-semibold', trendBias.tone)}>
                  <trendBias.Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  <span>{trendBias.label}</span>
                  <span className="num text-[11.5px] opacity-90">
                    {trendNetPct >= 0 ? '+' : ''}
                    {trendNetPct.toFixed(0)}%
                  </span>
                </span>
                <span
                  className="num inline-flex items-center gap-0.5 text-[11px] text-ink-lo"
                  title="距离下次 24h Top-12 主流宏观趋势重算调仓的剩余时间"
                >
                  <Clock aria-hidden className="h-3 w-3 opacity-75" />
                  {fmtCountdown(overview.nextTrendRebalanceMs, nowMs)}
                </span>
              </div>
              <progress
                aria-label="引擎 B 宏观趋势 24 小时调仓周期进度"
                max={100}
                value={trendPct}
                className="mt-1.5 block h-1.5 w-full overflow-hidden rounded-full accent-violet-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-violet-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-violet-400"
              />
            </div>
          </div>

          {/* 2. 资金体量分层 & 风控护栏摘要 */}
          <div className="flex shrink-0 flex-col gap-1.5 border-b border-base-800/80 bg-base-950/30 px-3 py-2 text-[11.5px]">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-ink-lo">
              <span className="inline-flex items-center gap-1 font-medium text-ink-mid">
                <Layers aria-hidden className="h-3.5 w-3.5 shrink-0 text-emerald-400 [[data-skin='light']_&]:text-emerald-700" />
                <span>{overview.capitalTier.tierLabel}</span>
                <span className="num text-ink-faint">
                  （{overview.metrics.openCount}/{overview.capitalTier.maxPositions} 仓 · K={overview.capitalTier.carryK}）
                </span>
              </span>
              <span className="num inline-flex items-center gap-1.5 text-[11px] text-ink-faint">
                <span>死区 {Math.round(overview.deadbandRatio * 100)}%</span>
                <span>·</span>
                <span className="inline-flex items-center gap-0.5 text-warn">
                  <ShieldAlert aria-hidden className="h-3 w-3 shrink-0" />
                  止损 -{overview.catastropheStopPct}%
                </span>
              </span>
            </div>

            {overview.skippedByMinNotional.length > 0 && (
              <div className="rounded-md border border-base-750/80 bg-base-900/75 px-2 py-1 text-[11px] leading-snug text-ink-lo">
                小资金自适应跳过{' '}
                <strong className="num font-semibold text-ink-hi">
                  {overview.skippedByMinNotional.map(stripUsdt).join(' / ')}
                </strong>
                （最小下单额超过权益 45%，净值满 <span className="num font-medium text-ink-hi">225 U</span> 自动解锁）
              </div>
            )}
          </div>

          {/* 3. 归因筛选条 */}
          <div
            role="group"
            aria-label="按方向或引擎筛选组合标的"
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-base-800/80 px-3 py-2"
          >
            {filterOptions.map((opt) => {
              const active = filter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(opt.id)}
                  className={cn(
                    'inline-flex min-h-[26px] shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-[11.5px] font-medium transition',
                    active
                      ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-200 [[data-skin='light']_&]:border-emerald-700/45 [[data-skin='light']_&]:bg-emerald-500/14 [[data-skin='light']_&]:text-emerald-900"
                      : 'border-base-750/80 bg-base-950/40 text-ink-lo hover:border-base-600 hover:text-ink-hi',
                  )}
                >
                  <span>{opt.label}</span>
                  <span className="num text-[10.5px] opacity-80">{opt.count}</span>
                </button>
              );
            })}
          </div>

          {/* 4. 居中对称多空权重矩阵 */}
          <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-base-800/70">
            {visibleRows.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-ink-faint">当前筛选下暂无标的</div>
            ) : (
              visibleRows.map((row) => {
                const signedWeight = row.netWeight;
                const isLong = (row.currentNotionalUsd !== 0 ? row.currentNotionalUsd : signedWeight) >= 0;
                const barWidthPct = Math.min(100, (Math.abs(signedWeight) / maxAbsWeight) * 100);
                const hasPosition = Math.abs(row.currentNotionalUsd) > 0;

                return (
                  <div
                    key={row.symbol}
                    className="grid grid-cols-[minmax(0,1.15fr)_minmax(76px,0.95fr)_auto] items-center gap-2 px-3 py-2 text-xs transition hover:bg-base-850/55"
                  >
                    {/* 币种 + 方向 + 引擎归因 */}
                    <div className="flex min-w-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol?.(row.symbol)}
                        title={`点击切换左侧 K 线至 ${row.symbol}`}
                        className="min-w-0 truncate text-left text-[12.5px] font-semibold tracking-tight text-ink-strong hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      >
                        {stripUsdt(row.symbol)}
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
                      <V4SourceBadge source={row.source} compact />
                    </div>

                    {/* 居中对称多空目标权重条（左红空 · 中轴 · 右绿多） */}
                    <div
                      className="flex flex-col gap-0.5"
                      title={`目标权重 ${(signedWeight * 100).toFixed(1)}%（趋势 ${(row.trendContribution * 100).toFixed(1)}% / 资金费 ${(row.carryContribution * 100).toFixed(1)}%）· 目标名义 ${fmtUsdSigned(row.targetNotionalUsd, 1)}`}
                    >
                      <div className="relative grid h-2 w-full grid-cols-2 items-center overflow-hidden rounded-full bg-base-850">
                        <div className="flex h-full justify-end pr-px">
                          {!isLong && (
                            <span
                              className="block h-full rounded-l-full bg-down/85"
                              style={{ width: `${Math.max(8, barWidthPct)}%` }}
                            />
                          )}
                        </div>
                        <div className="flex h-full justify-start pl-px">
                          {isLong && (
                            <span
                              className="block h-full rounded-r-full bg-up/85"
                              style={{ width: `${Math.max(8, barWidthPct)}%` }}
                            />
                          )}
                        </div>
                        <span
                          aria-hidden
                          className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-base-600/80"
                        />
                      </div>
                      <div className="num flex items-center justify-between text-[10px] text-ink-faint">
                        <span>
                          {signedWeight >= 0 ? '+' : ''}
                          {(signedWeight * 100).toFixed(1)}%
                        </span>
                        <span>{row.inDeadband ? '死区静默' : hasPosition ? '已持仓' : '未建仓'}</span>
                      </div>
                    </div>

                    {/* 占用保证金 & 实时浮盈 */}
                    <div className="num text-right leading-tight">
                      <div className="text-[12px] font-semibold text-ink-hi">
                        {hasPosition ? fmtUsd(row.marginUsedUsd, 2) : '—'}
                      </div>
                      <div className={cn('text-[10.5px] font-medium', hasPosition ? pnlColor(row.unrealizedPnlUsd) : 'text-ink-faint')}>
                        {hasPosition ? fmtUsdSigned(row.unrealizedPnlUsd, 2) : '目标待开'}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* 底部说明条 */}
          <div className="shrink-0 border-t border-base-800 bg-base-950/40 px-3 py-1.5 text-[11px] text-ink-faint">
            点击币种联动左侧 K 线 · 偏离 ≤{Math.round(overview.deadbandRatio * 100)}% 死区内静默持仓不换手
          </div>
        </div>
      )}
    </section>
  );
}
