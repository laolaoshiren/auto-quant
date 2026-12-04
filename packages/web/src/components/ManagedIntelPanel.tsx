/**
 * 智能托管 2.0 雷达 AI500 评分 + 持仓论点 `thesis` + 反例衰减观察笔记 + 归因/就绪门禁面板。
 *
 * 支持三种渲染视图：
 * - `'all'`：完整展示雷达、论点、观察笔记与归因/就绪（默认）；
 * - `'radar_notes'`：右栏「AI500 雷达 & 笔记」专属滚动视图；
 * - `'theses'`：右栏「持仓论点」专属滚动视图。
 */

import { useCallback, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Radar, ShieldCheck, StickyNote, Target } from 'lucide-react';
import { fmtBeijingTime } from '@aq/shared';

import {
  api,
  type ManagedAttributionView,
  type ManagedIntelView,
  type ManagedNoteView,
  type ManagedRadarItemView,
  type ManagedReadinessView,
  type ManagedThesisView,
} from '../lib/api';
import { fmtPercent, fmtPriceUsd, pnlColor, timeAgo } from '../lib/format';
import { usePolled, useTabVisible } from '../lib/hooks';
import { Badge, Empty, Panel, Spinner3, cn } from './ui';

export type ManagedIntelViewMode = 'all' | 'radar_notes' | 'theses';

interface ManagedIntelPanelProps {
  traderId: number;
  onSelectSymbol?: (symbol: string) => void;
  /** 为真时撑满外部容器并在内容区内部滚动。 */
  fillHeight?: boolean;
  /** 视图模式：默认 `'all'`；右栏分栏时传 `'radar_notes'` 或 `'theses'`。 */
  view?: ManagedIntelViewMode;
  /** 由外层容器统一轮询后传入的快照；传入时禁用内部重复轮询。 */
  externalData?: ManagedIntelView | null;
}

function shortSym(symbol: string): string {
  return symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
}

function formatRemaining(iso: string | null): string {
  if (!iso) return '未设';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return '已到期';
  const mins = Math.round(ms / 60_000);
  if (mins >= 60) return `剩 ${(mins / 60).toFixed(1)}h`;
  return `剩 ${mins}m`;
}

const AI500_BASE_MAX = {
  trend: 18,
  breakout: 18,
  oiFlow: 18,
  takerFlow: 15,
  funding: 13,
  alphaPosition: 18,
} as const;

function archetypeBadgeMeta(
  archetype?: ManagedRadarItemView['archetype'],
): { label: string; tone: 'up' | 'accent' | 'warn' | 'muted' } | null {
  switch (archetype) {
    case 'ignition':
      return { label: '起爆', tone: 'up' };
    case 'pullback':
      return { label: '回踩', tone: 'accent' };
    case 'squeeze':
      return { label: '挤压', tone: 'warn' };
    case 'compression':
      return { label: '压缩', tone: 'muted' };
    default:
      return null;
  }
}

function radarBadgeTone(item: ManagedRadarItemView): 'up' | 'down' | 'warn' | 'muted' {
  if (item.wallBlocked) return 'muted';
  if (item.tier === 'strong') return item.bias === 'short' ? 'down' : 'up';
  if (item.tier === 'watch') return 'warn';
  return 'muted';
}

function radarBarColor(item: ManagedRadarItemView): string {
  if (item.wallBlocked) return 'bg-ink-faint';
  if (item.tier === 'strong') return item.bias === 'short' ? 'bg-down' : 'bg-up';
  if (item.tier === 'watch') return 'bg-warn';
  return 'bg-accent';
}

function RadarItemCard({
  item,
  attribution,
  onSelectSymbol,
  compact = false,
}: {
  item: ManagedRadarItemView;
  attribution: ManagedAttributionView | null;
  onSelectSymbol?: (symbol: string) => void;
  compact?: boolean;
}) {
  const dirCn = item.bias === 'long' ? '做多' : item.bias === 'short' ? '做空' : '中性';
  const biasTone = item.bias === 'long' ? 'up' : item.bias === 'short' ? 'down' : 'muted';
  const archetypeMeta = archetypeBadgeMeta(item.archetype);
  const calibratedWeights = attribution?.applied && attribution.weights ? attribution.weights : null;
  const hasHeadroom = typeof item.headroomToWallAtr === 'number' && Number.isFinite(item.headroomToWallAtr);
  const headroomTxt = hasHeadroom
    ? `${item.headroomToWallAtr!.toFixed(1)}×ATR${item.wallBlocked ? '（贴墙阻断）' : ''}`
    : item.wallBlocked
      ? '贴墙阻断'
      : '';
  const scorePct = Math.max(0, Math.min(100, item.score));
  const delta = item.scoreDelta;

  const tip = [
    `${item.symbol} AI500：${item.score}/100（${dirCn}${archetypeMeta ? ` · ${archetypeMeta.label}` : ''}${typeof item.crossSectionPercentile === 'number' ? ` · P${Math.round(item.crossSectionPercentile)}` : ''}）`,
    `· 趋势 / 突破：${item.dimensions.trend}/${AI500_BASE_MAX.trend} · ${item.dimensions.breakout}/${AI500_BASE_MAX.breakout}`,
    `· OI / Taker：${item.dimensions.oiFlow}/${AI500_BASE_MAX.oiFlow} · ${item.dimensions.takerFlow}/${AI500_BASE_MAX.takerFlow}`,
    `· 费率 / Alpha：${item.dimensions.funding}/${AI500_BASE_MAX.funding} · ${item.dimensions.alphaPosition}/${AI500_BASE_MAX.alphaPosition}`,
    calibratedWeights
      ? `· 校准权重：趋势${calibratedWeights.trend} / 突破${calibratedWeights.breakout} / OI${calibratedWeights.oiFlow} / Taker${calibratedWeights.takerFlow} / 费率${calibratedWeights.funding} / Alpha${calibratedWeights.alphaPosition}`
      : '',
    headroomTxt ? `· 顺向空间：${headroomTxt}` : '',
    item.vpSummary ? `· 筹码：${item.vpSummary}` : '',
    item.tags.length > 0 ? `· 标签：${item.tags.join(' | ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (compact) {
    return (
      <button
        type="button"
        data-aq-tip={tip}
        onClick={() => onSelectSymbol?.(item.symbol)}
        className="inline-flex max-w-full flex-col gap-1 rounded-md border border-base-700 bg-base-850/75 px-2.5 py-1.5 text-left transition hover:border-accent/60 hover:bg-base-800"
      >
        <div className="flex flex-wrap items-center gap-1">
          <span className="font-mono font-semibold text-ink-strong">{shortSym(item.symbol)}</span>
          <Badge tone={radarBadgeTone(item)}>{item.score}</Badge>
          <Badge tone={biasTone}>{dirCn}</Badge>
          {archetypeMeta && <Badge tone={archetypeMeta.tone}>{archetypeMeta.label}</Badge>}
          {delta !== null && delta !== 0 && (
            <span className={cn('num text-[11px] font-semibold', delta > 0 ? 'text-up' : 'text-down')}>
              {delta > 0 ? '+' : ''}
              {delta}
            </span>
          )}
          {item.wallBlocked ? (
            <Badge tone="warn">贴墙</Badge>
          ) : hasHeadroom ? (
            <Badge tone={item.headroomToWallAtr! < 1.2 ? 'warn' : 'muted'}>
              {item.headroomToWallAtr!.toFixed(1)}×ATR
            </Badge>
          ) : null}
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-base-800">
          <div className={cn('h-full rounded-full transition-all', radarBarColor(item))} style={{ width: `${scorePct}%` }} />
        </div>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-aq-tip={tip}
      onClick={() => onSelectSymbol?.(item.symbol)}
      className="group flex w-full flex-col gap-1.5 rounded-lg border border-base-700 bg-base-850/70 px-2.5 py-2 text-left transition hover:border-accent/60 hover:bg-base-850"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-sm font-bold text-ink-strong group-hover:text-accent">
          {shortSym(item.symbol)}
        </span>
        <Badge tone={biasTone}>{dirCn}</Badge>
        {archetypeMeta && <Badge tone={archetypeMeta.tone}>{archetypeMeta.label}</Badge>}
        {item.wallBlocked ? (
          <Badge tone="warn" title="顺向距离结构阻力墙过近，执行层标记贴墙阻断">
            贴墙阻断
          </Badge>
        ) : hasHeadroom ? (
          <Badge tone={item.headroomToWallAtr! < 1.2 ? 'warn' : 'muted'} title="顺向至最近结构墙剩余空间">
            空间 {item.headroomToWallAtr!.toFixed(1)}×ATR
          </Badge>
        ) : null}
        <span className="num ml-auto flex items-baseline gap-1.5">
          {delta !== null && delta !== 0 && (
            <span className={cn('text-[11px] font-semibold', delta > 0 ? 'text-up' : 'text-down')}>
              {delta > 0 ? '+' : ''}
              {delta}
            </span>
          )}
          <span
            className={cn(
              'text-sm font-bold',
              item.wallBlocked
                ? 'text-ink-lo'
                : item.tier === 'strong'
                  ? item.bias === 'short'
                    ? 'text-down'
                    : 'text-up'
                  : item.tier === 'watch'
                    ? 'text-warn'
                    : 'text-ink-hi',
            )}
          >
            {item.score}
          </span>
        </span>
      </div>

      {/* 紧凑评分进度条 */}
      <div className="flex items-center gap-2">
        <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-base-800">
          <div
            className={cn('h-full rounded-full transition-all', radarBarColor(item))}
            style={{ width: `${scorePct}%` }}
          />
        </div>
        <span className="num shrink-0 text-[11px] text-ink-lo">{fmtPriceUsd(item.price)}</span>
        <span className={cn('num shrink-0 text-[11px] font-medium', pnlColor(item.change4hPct))}>
          {fmtPercent(item.change4hPct)}
        </span>
      </div>

      {(item.vpSummary || item.tags.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-lo">
          {item.vpSummary && <span className="truncate">{item.vpSummary}</span>}
          {item.tags.slice(0, 2).map((tag) => (
            <span
              key={tag}
              className="rounded border border-base-700 bg-base-900/70 px-1.5 py-px text-[10px] text-ink-faint"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

function ThesisCard({
  thesis,
  onSelectSymbol,
}: {
  thesis: ManagedThesisView;
  onSelectSymbol?: (symbol: string) => void;
}) {
  const maeMax = thesis.maxAdverseExcursionPct;
  const maePct =
    maeMax !== null && maeMax > 0
      ? Math.min(100, Math.max(0, Math.round((thesis.worstAdversePct / maeMax) * 100)))
      : null;
  const timeExpired = Boolean(thesis.timeStopAt && Date.parse(thesis.timeStopAt) <= Date.now());
  const maeToneClass =
    maePct === null
      ? 'bg-accent'
      : maePct >= 80
        ? 'bg-down'
        : maePct >= 55
          ? 'bg-warn'
          : 'bg-up';

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-base-700 bg-base-850/75 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onSelectSymbol?.(thesis.symbol)}
          className="font-mono text-sm font-bold text-ink-strong transition hover:text-accent"
          title={`在行情图表中查看 ${thesis.symbol}`}
        >
          {shortSym(thesis.symbol)}
        </button>
        <Badge tone={thesis.side === 'long' ? 'up' : 'down'}>
          {thesis.side === 'long' ? '多头论点' : '空头论点'}
        </Badge>
        {thesis.entryRadarScore !== null && (
          <Badge tone="muted" title="入场时 AI500 评分">
            AI500 {thesis.entryRadarScore}
          </Badge>
        )}
        <Badge tone={thesis.peakR >= 1 ? 'up' : 'muted'} title="持仓期间触及的最高 R 倍数">
          峰值 {thesis.peakR >= 0 ? '+' : ''}
          {thesis.peakR.toFixed(2)}R
        </Badge>
        <Badge
          tone={timeExpired ? 'warn' : 'accent'}
          className={cn('ml-auto', thesis.timeStopAt && 'cursor-help')}
          data-aq-tip={
            thesis.timeStopAt
              ? `时间止损截止：${fmtBeijingTime(thesis.timeStopAt)}（要求进展 ≥ ${thesis.minProgressR}R）`
              : undefined
          }
        >
          {formatRemaining(thesis.timeStopAt)}
        </Badge>
      </div>

      {/* 入场价 / 初始止损 / MAE 进度条 */}
      <div className="space-y-1.5 rounded-md border border-base-750 bg-base-900/70 px-2.5 py-2">
        <div className="num flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-ink-lo">
            入场 <strong className="text-ink-hi">{fmtPriceUsd(thesis.entryPrice)}</strong>
          </span>
          <span className="text-ink-lo">
            初始止损 <strong className="text-down">{fmtPriceUsd(thesis.initialStopLoss)}</strong>
          </span>
          <span className="text-ink-faint">要求进展 ≥ {thesis.minProgressR}R</span>
        </div>

        {maeMax !== null && (
          <div
            className="space-y-1"
            data-aq-tip={`历史最大不利偏移 ${thesis.worstAdversePct.toFixed(2)}% / 硬线 ${maeMax.toFixed(2)}%`}
          >
            <div className="num flex items-center justify-between text-[11px]">
              <span className="text-ink-faint">MAE 不利偏移压力</span>
              <span className={maePct !== null && maePct >= 75 ? 'font-semibold text-down' : 'text-ink-mid'}>
                {thesis.worstAdversePct.toFixed(1)}% / {maeMax.toFixed(1)}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-base-800">
              <div
                className={cn('h-full rounded-full transition-all', maeToneClass)}
                style={{ width: `${maePct ?? 0}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* 四项论点推演条件 */}
      <div className="grid grid-cols-1 gap-1.5 text-xs">
        {thesis.entryBasis && (
          <div className="rounded border border-base-750 bg-base-900/50 px-2 py-1.5">
            <span className="mr-1.5 text-[11px] font-semibold text-ink-lo">入场依据</span>
            <span className="break-words text-ink-hi">{thesis.entryBasis}</span>
          </div>
        )}
        {thesis.addTrigger && (
          <div className="rounded border border-up/25 bg-up/5 px-2 py-1.5">
            <span className="mr-1.5 text-[11px] font-semibold text-up">加仓条件</span>
            <span className="break-words text-ink-mid">{thesis.addTrigger}</span>
          </div>
        )}
        {thesis.reduceTarget && (
          <div className="rounded border border-accent/25 bg-accent/5 px-2 py-1.5">
            <span className="mr-1.5 text-[11px] font-semibold text-accent">减仓目标</span>
            <span className="break-words text-ink-mid">{thesis.reduceTarget}</span>
          </div>
        )}
        {thesis.invalidation && (
          <div className="rounded border border-down/25 bg-down/5 px-2 py-1.5">
            <span className="mr-1.5 text-[11px] font-semibold text-down">失效止损</span>
            <span className="break-words text-ink-mid">{thesis.invalidation}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function NotesSection({
  notes,
  onSelectSymbol,
}: {
  notes: ManagedNoteView[];
  onSelectSymbol?: (symbol: string) => void;
}) {
  if (notes.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {notes.map((n) => (
        <div
          key={n.id}
          className="flex flex-col gap-1 rounded-lg border border-base-700 bg-base-850/60 px-2.5 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onSelectSymbol?.(n.symbol)}
              className="font-mono font-semibold text-ink-strong hover:text-accent"
            >
              {shortSym(n.symbol)}
            </button>
            <Badge tone={n.bias === 'long' ? 'up' : n.bias === 'short' ? 'down' : 'muted'}>
              {n.bias === 'long' ? '偏多' : n.bias === 'short' ? '偏空' : '中性'}
            </Badge>
            <Badge tone="muted">置信 {n.confidence}%</Badge>
            {n.counterexamples > 0 && (
              <Badge tone="warn">
                反例×{n.counterexamples} · 权重 {Math.round(n.effectiveWeight * 100)}%
              </Badge>
            )}
            <span className="num ml-auto text-[11px] text-ink-faint">
              {formatRemaining(n.expiresAt)}
            </span>
          </div>
          {n.triggerCondition && (
            <div className="break-words text-[11px] text-accent-hi">
              触发条件：{n.triggerCondition}
            </div>
          )}
          {n.note && <div className="break-words leading-relaxed text-ink-mid">{n.note}</div>}
        </div>
      ))}
    </div>
  );
}

function AttributionAndReadinessSection({
  attribution,
  readiness,
}: {
  attribution: ManagedAttributionView | null;
  readiness: ManagedReadinessView | null;
}) {
  if (!attribution && !readiness) return null;
  return (
    <div className="flex flex-col gap-2.5">
      {attribution && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-base-700 bg-base-850/60 p-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-ink-hi">AI500 因子归因</span>
            <Badge tone={attribution.applied ? 'up' : 'muted'}>
              {attribution.applied
                ? `已校准 (${attribution.sampleSize}笔)`
                : `基准权重 (${attribution.sampleSize}/${attribution.minSamplesRequired}笔)`}
            </Badge>
            <Badge tone="accent">
              红线 ≥{attribution.strongThreshold} / ≥{attribution.watchThreshold}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {attribution.dimensions.map((d) => (
              <Badge
                key={d.key}
                tone={
                  d.deltaWeight > 0
                    ? 'up'
                    : d.deltaWeight < 0
                      ? 'down'
                      : d.correlationR >= 0.2
                        ? 'accent'
                        : 'muted'
                }
                title={`${d.label}：权重 ${d.recommendedWeight}（基准 ${d.baselineWeight}）· 相关系数 r=${d.correlationR.toFixed(2)} · 赢单均分 ${d.winMeanPct}% vs 亏单 ${d.lossMeanPct}%`}
              >
                {d.label} {d.recommendedWeight}
                {d.deltaWeight !== 0 ? `(${d.deltaWeight > 0 ? '+' : ''}${d.deltaWeight})` : ''}
                {attribution.sampleSize >= 3 ? ` · r=${d.correlationR.toFixed(2)}` : ''}
              </Badge>
            ))}
          </div>
          {attribution.summaryLine && (
            <p className="text-[11px] leading-relaxed text-ink-lo">{attribution.summaryLine}</p>
          )}
        </div>
      )}

      {readiness && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-base-700 bg-base-850/60 p-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-ink-hi">
              近 {readiness.metrics.windowHours}h 运行门禁
            </span>
            <Badge
              tone={
                readiness.overall === 'pass'
                  ? 'up'
                  : readiness.overall === 'warn'
                    ? 'warn'
                    : 'down'
              }
            >
              {readiness.summary}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {readiness.checks.map((c) => (
              <Badge
                key={c.id}
                tone={c.status === 'pass' ? 'up' : c.status === 'warn' ? 'warn' : 'down'}
                title={c.detail}
              >
                {c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✕'} {c.label}
              </Badge>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function ManagedIntelPanel({
  traderId,
  onSelectSymbol,
  fillHeight = false,
  view = 'all',
  externalData,
}: ManagedIntelPanelProps) {
  const [notesOpen, setNotesOpen] = useState(false);
  const [intelOpen, setIntelOpen] = useState(false);

  const tabVisible = useTabVisible();
  const useExternal = externalData !== undefined;
  const fetcher = useCallback(
    (signal: AbortSignal) => api.traderManagedIntel(traderId, signal),
    [traderId],
  );
  const query = usePolled<ManagedIntelView>(fetcher, {
    intervalMs: 25_000,
    enabled: !useExternal && Number.isFinite(traderId),
    paused: !tabVisible,
    deps: [traderId],
  });

  const data = useExternal ? externalData : query.data;
  const radar = data?.radar ?? null;
  const theses = data?.theses ?? [];
  const notes = data?.notes ?? [];
  const attribution = data?.attribution ?? null;
  const readiness = data?.readiness ?? null;
  const externalEvents = data?.externalEvents ?? [];

  /* 1) 右栏「持仓论点」专属视图 */
  if (view === 'theses') {
    return (
      <Panel
        padded={false}
        className="flex h-full min-h-0 flex-col"
        bodyClassName="p-3 xl:min-h-0 xl:flex-1 xl:overflow-y-auto"
        title={
          <span className="inline-flex items-center gap-1.5">
            <Target aria-hidden className="h-3.5 w-3.5 text-up" />
            <span>持仓论点</span>
            <Badge tone={theses.length > 0 ? 'up' : 'muted'}>{theses.length}</Badge>
          </span>
        }
        actions={
          theses.length > 0 ? (
            <span className="text-[11px] text-ink-faint">点击币种联动 K 线</span>
          ) : undefined
        }
      >
        {!data && !useExternal && query.loading ? (
          <Spinner3 label="正在读取持仓论点" />
        ) : theses.length === 0 ? (
          <Empty
            icon={<Target aria-hidden className="h-5 w-5" />}
            message="当前暂无活跃持仓论点"
            hint="开仓后智能托管会为每笔持仓跟踪入场依据、加减仓条件、时间止损与 MAE 红线。"
          />
        ) : (
          <div className="flex flex-col gap-2.5">
            {theses.map((thesis) => (
              <ThesisCard key={thesis.id} thesis={thesis} onSelectSymbol={onSelectSymbol} />
            ))}
          </div>
        )}
      </Panel>
    );
  }

  /* 2) 右栏「AI500 雷达 & 笔记」专属视图 */
  if (view === 'radar_notes') {
    const radarItems = radar?.items ?? [];
    return (
      <Panel
        padded={false}
        className="flex h-full min-h-0 flex-col"
        bodyClassName="p-3 xl:min-h-0 xl:flex-1 xl:overflow-y-auto"
        title={
          <span className="inline-flex items-center gap-1.5">
            <Radar aria-hidden className="h-3.5 w-3.5 text-accent" />
            <span>AI500 雷达 & 笔记</span>
            {radarItems.length > 0 && <Badge tone="accent">{radarItems.length}</Badge>}
          </span>
        }
        actions={
          radar?.updatedAt ? (
            <span className="num text-[11px] text-ink-faint" title={fmtBeijingTime(radar.updatedAt)}>
              更新于 {timeAgo(radar.updatedAt)}
            </span>
          ) : undefined
        }
      >
        {!data && !useExternal && query.loading ? (
          <Spinner3 label="正在读取雷达情报" />
        ) : !radar && notes.length === 0 && !attribution && !readiness ? (
          <Empty
            icon={<Radar aria-hidden className="h-5 w-5" />}
            message="暂无 AI500 雷达与笔记数据"
            hint="运行智能托管周期后，这里会展示高分候选雷达、观察笔记与因子归因。"
          />
        ) : (
          <div className="flex flex-col gap-3 text-xs">
            {(radar?.btcBenchmark || radar?.summary) && (
              <div className="rounded-lg border border-base-700 bg-base-850/70 px-2.5 py-2 text-[11px] text-ink-mid">
                {radar.btcBenchmark && (
                  <div className="font-medium text-ink-hi">{radar.btcBenchmark}</div>
                )}
                {radar.summary && <div className="mt-0.5 text-ink-lo">{radar.summary}</div>}
              </div>
            )}

            {/* 旁路事件排雷提示（仅活跃 TTL 内显示，平时 0 噪音） */}
            {externalEvents.length > 0 && (
              <div className="rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] text-ink-hi">
                <div className="mb-1 flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1 font-medium text-warn">
                    <AlertTriangle aria-hidden className="h-3.5 w-3.5" />
                    <span>外部事件提示（观察模式·不拦截）</span>
                  </span>
                  <Badge tone="warn">{externalEvents.length}</Badge>
                </div>
                <div className="space-y-1">
                  {externalEvents.slice(0, 3).map((ev) => (
                    <div key={ev.id} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <Badge tone={ev.severity === 'critical' ? 'down' : ev.severity === 'warn' ? 'warn' : 'accent'}>
                        {ev.tag}
                      </Badge>
                      <span className="text-ink-hi">{ev.title}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* AI500 评分排行 */}
            {radarItems.length > 0 && (
              <section className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-ink-lo">
                  <span>AI500 候选评分</span>
                  <span className="text-ink-faint">点击看 K 线</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {radarItems.slice(0, 12).map((item) => (
                    <RadarItemCard
                      key={item.symbol}
                      item={item}
                      attribution={attribution}
                      onSelectSymbol={onSelectSymbol}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* 观察笔记（默认展开） */}
            {notes.length > 0 && (
              <section className="space-y-1.5 border-t border-base-750 pt-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-lo">
                  <StickyNote aria-hidden className="h-3.5 w-3.5 text-accent" />
                  <span>观察笔记</span>
                  <Badge tone="muted">{notes.length}</Badge>
                </div>
                <NotesSection notes={notes} onSelectSymbol={onSelectSymbol} />
              </section>
            )}

            {/* 因子归因与运行门禁（可折叠） */}
            {(attribution || readiness) && (
              <section className="space-y-2 border-t border-base-750 pt-2.5">
                <button
                  type="button"
                  onClick={() => setIntelOpen((v) => !v)}
                  className="flex w-full items-center justify-between rounded-md border border-base-700 bg-base-850 px-2.5 py-1.5 text-left text-xs font-medium text-ink-hi transition hover:border-base-600"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldCheck aria-hidden className="h-3.5 w-3.5 text-accent" />
                    <span>因子归因 & 运行门禁</span>
                    {readiness && (
                      <span
                        className={cn(
                          'inline-block h-1.5 w-1.5 rounded-full',
                          readiness.overall === 'pass'
                            ? 'bg-up'
                            : readiness.overall === 'warn'
                              ? 'bg-warn'
                              : 'bg-down',
                        )}
                      />
                    )}
                  </span>
                  {intelOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-ink-faint" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-ink-faint" />
                  )}
                </button>
                {intelOpen && (
                  <AttributionAndReadinessSection attribution={attribution} readiness={readiness} />
                )}
              </section>
            )}
          </div>
        )}
      </Panel>
    );
  }

  /* 3) 默认完整视图（'all'，保持向后兼容） */
  if (!radar && theses.length === 0 && notes.length === 0 && !attribution && !readiness) {
    return null;
  }

  return (
    <Panel
      className={fillHeight ? 'flex h-full min-h-0 flex-col' : 'shrink-0'}
      bodyClassName={fillHeight ? 'min-h-0 flex-1 overflow-y-auto' : undefined}
      title="AI500 雷达与持仓论点"
      actions={
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-faint">
          {radar?.btcBenchmark && (
            <span className="hidden truncate sm:inline" title={radar.btcBenchmark}>
              {radar.btcBenchmark}
            </span>
          )}
          {(attribution || readiness) && (
            <button
              type="button"
              onClick={() => setIntelOpen((v) => !v)}
              className="rounded px-1.5 py-0.5 text-xs text-ink-lo transition hover:bg-base-800 hover:text-ink-hi"
              title={readiness?.summary ?? attribution?.summaryLine}
            >
              归因/就绪
              {readiness && (
                <span
                  className={cn(
                    'ml-1 inline-block h-1.5 w-1.5 rounded-full align-middle',
                    readiness.overall === 'pass'
                      ? 'bg-up'
                      : readiness.overall === 'warn'
                        ? 'bg-warn'
                        : 'bg-down',
                  )}
                />
              )}{' '}
              {intelOpen ? '▴' : '▾'}
            </button>
          )}
          {notes.length > 0 && (
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              className="rounded px-1.5 py-0.5 text-xs text-ink-lo transition hover:bg-base-800 hover:text-ink-hi"
            >
              观察笔记 ({notes.length}) {notesOpen ? '▴' : '▾'}
            </button>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-2.5 text-xs">
        {radar && radar.items.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {radar.items.slice(0, 6).map((item) => (
              <RadarItemCard
                key={item.symbol}
                item={item}
                attribution={attribution}
                onSelectSymbol={onSelectSymbol}
                compact
              />
            ))}
          </div>
        )}

        {theses.length > 0 && (
          <div className="flex flex-col gap-2 border-t border-base-800 pt-2">
            {theses.map((t) => (
              <ThesisCard key={t.id} thesis={t} onSelectSymbol={onSelectSymbol} />
            ))}
          </div>
        )}

        {notesOpen && notes.length > 0 && (
          <div className="border-t border-base-800 pt-2">
            <NotesSection notes={notes} onSelectSymbol={onSelectSymbol} />
          </div>
        )}

        {intelOpen && (attribution || readiness) && (
          <div className="border-t border-base-800 pt-2">
            <AttributionAndReadinessSection attribution={attribution} readiness={readiness} />
          </div>
        )}
      </div>
    </Panel>
  );
}
