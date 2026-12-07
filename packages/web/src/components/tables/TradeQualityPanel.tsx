/**
 * 交易质量诊断 & 平仓后 +4h/+12h 反事实复盘面板
 * （`packages/web/src/components/tables/TradeQualityPanel.tsx`）
 *
 * 紧扣盈利核心：直接用实盘/模拟账本拆解「亏损漏水口」「LIMIT vs MARKET」「标的失血榜」
 * 与「离场后行情有没有打脸」，帮助操作员一眼分辨问题在选币、入场还是平仓。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  TrendingDown,
} from 'lucide-react';
import {
  closeReasonLabel,
  isAiNative,
  type CounterfactualVerdict,
  type TraderMode,
} from '@aq/shared';
import { api, type TradeQualityReportView } from '../../lib/api';
import { fmtPercent, fmtProfitFactor, fmtTime, fmtUsd, fmtUsdSigned, pnlColor } from '../../lib/format';
import { AiNativeSkippedOutcomesSection, PlaybookAttributionTable } from '../AiNativePanels';
import { Badge, Button, Empty, ErrorNote, Spinner3, cn } from '../ui';
import { SideBadge } from '../Badges';

const WINDOWS: ReadonlyArray<{ days: number | null; label: string }> = [
  { days: null, label: '全部历史' },
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
];

const VERDICT_META: Record<CounterfactualVerdict, { label: string; tone: 'up' | 'down' | 'muted' }> = {
  saved_loss: { label: '及时躲坑', tone: 'up' },
  cut_winner: { label: '过早下车', tone: 'down' },
  neutral: { label: '震荡中性', tone: 'muted' },
};

function fmtPctSigned(v: number | null): string {
  return fmtPercent(v, 2);
}

function fmtPostExcursions(mfe: number | null | undefined, mae: number | null | undefined): string {
  const hasMfe = typeof mfe === 'number' && Number.isFinite(mfe);
  const hasMae = typeof mae === 'number' && Number.isFinite(mae);
  if (!hasMfe && !hasMae) return '—';
  const mfeText = hasMfe ? `+${Math.abs(mfe).toFixed(1)}%` : '—';
  const maeText = hasMae ? `-${Math.abs(mae).toFixed(1)}%` : '—';
  return `${mfeText} / ${maeText}`;
}

export function TradeQualityPanel({
  traderId,
  traderMode,
  refreshToken = 0,
  onSelectSymbol,
  fillHeight = false,
}: {
  traderId: number;
  traderMode?: TraderMode;
  refreshToken?: number;
  onSelectSymbol?: (symbol: string) => void;
  fillHeight?: boolean;
}) {
  const [days, setDays] = useState<number | null>(null);
  const [report, setReport] = useState<TradeQualityReportView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingCf, setRefreshingCf] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const load = useCallback(
    async (opts?: { refresh?: boolean }) => {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const seq = ++requestSeqRef.current;

      if (opts?.refresh) setRefreshingCf(true);
      else setLoading(true);
      setError(null);
      try {
        const data = await api.traderTradeQuality(traderId, {
          days,
          refresh: opts?.refresh,
          signal: ac.signal,
        });
        if (!mountedRef.current || requestSeqRef.current !== seq || ac.signal.aborted) return;
        setReport(data);
      } catch (err) {
        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          ac.signal.aborted ||
          (err as { name?: string }).name === 'AbortError'
        ) {
          return;
        }
        setError((err as Error).message);
      } finally {
        if (mountedRef.current && requestSeqRef.current === seq) {
          setLoading(false);
          setRefreshingCf(false);
        }
      }
    },
    [traderId, days],
  );

  useEffect(() => {
    void load();
    return () => {
      abortRef.current?.abort();
    };
  }, [load, refreshToken]);

  if (loading && !report) {
    return (
      <div className="p-4">
        <Spinner3 label="正在分析成交质量与平仓归因" />
      </div>
    );
  }

  if (error && !report) {
    return (
      <div className="p-3">
        <ErrorNote>{error}</ErrorNote>
      </div>
    );
  }

  if (!report) return null;

  const {
    summary,
    byCloseReason,
    byEntryType,
    byPlaybook,
    symbolRanking,
    counterfactualSummary,
    counterfactuals,
    insights,
  } = report;
  const showSkippedOutcomes = traderMode !== undefined && isAiNative(traderMode);

  return (
    <div
      className={cn(
        'space-y-3 p-3 text-xs',
        fillHeight && 'min-h-0 flex-1 overflow-y-auto',
      )}
    >
      {/* 顶部窗口筛选与反事实回验操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1 rounded-md border border-base-750 bg-base-950 p-0.5">
          {WINDOWS.map((w) => {
            const active = days === w.days;
            return (
              <button
                key={w.label}
                type="button"
                onClick={() => setDays(w.days)}
                className={cn(
                  'rounded px-2 py-1 text-[11px] font-medium transition',
                  active
                    ? 'bg-base-800 text-ink-strong shadow-sm'
                    : 'text-ink-lo hover:text-ink-hi',
                )}
              >
                {w.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {counterfactualSummary.pendingCount > 0 && (
            <Badge tone="accent" className="num">
              待回验 {counterfactualSummary.pendingCount} 笔
            </Badge>
          )}
          <Button
            size="sm"
            variant="ghost"
            busy={refreshingCf}
            onClick={() => void load({ refresh: true })}
            title="拉取平仓后 +4h / +12h 公开 1h K 线，立即补齐最多 25 笔反事实回验（后台每 30 分钟自动回填）"
          >
            <RefreshCw aria-hidden className={cn('h-3 w-3', refreshingCf && 'animate-spin')} />
            刷新反事实回验
          </Button>
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      {/* 核心交易质量 KPI 条 */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <KpiCell
          label="已平仓 / 胜率"
          value={`${summary.totalTrades} 笔 · ${summary.winRatePct.toFixed(1)}%`}
          sub={`${summary.wins} 胜 / ${summary.losses} 负`}
        />
        <KpiCell
          label="净盈亏 / 毛盈亏"
          value={fmtUsdSigned(summary.netPnl)}
          valueClass={pnlColor(summary.netPnl)}
          sub={`毛额 ${fmtUsdSigned(summary.grossPnl)}`}
        />
        <KpiCell
          label="盈亏比 (Payoff)"
          value={summary.totalTrades > 0 ? `${summary.payoffRatio.toFixed(2)} : 1` : '—'}
          valueClass={summary.payoffRatio >= 1.2 ? 'text-up' : summary.payoffRatio > 0 && summary.payoffRatio < 0.9 ? 'text-down' : undefined}
          sub={`均盈 ${fmtUsd(summary.avgWin)} / 均亏 ${fmtUsd(summary.avgLoss)}`}
        />
        <KpiCell
          label="盈利因子 (PF)"
          value={summary.totalTrades > 0 ? fmtProfitFactor(summary.profitFactor) : '—'}
          valueClass={summary.profitFactor >= 1.2 ? 'text-up' : summary.profitFactor > 0 && summary.profitFactor < 1 ? 'text-down' : undefined}
          sub={`资金费 ${fmtUsdSigned(summary.totalFunding)}`}
        />
        <KpiCell
          label="双边手续费 / 吞噬"
          value={`${fmtUsd(summary.totalFee)}`}
          valueClass={summary.feeDragPct >= 35 ? 'text-warn' : undefined}
          sub={`吞噬占比 ${summary.feeDragPct.toFixed(1)}%`}
        />
        <KpiCell
          label="离场反事实回验"
          value={
            counterfactualSummary.evaluatedCount > 0
              ? `躲坑 ${counterfactualSummary.savedLossCount} / 早下车 ${counterfactualSummary.cutWinnerCount}`
              : counterfactualSummary.pendingCount > 0
                ? `自动回填中 (${counterfactualSummary.pendingCount})`
                : '暂无满 4h 成交'
          }
          sub={
            counterfactualSummary.evaluatedCount > 0
              ? `中性 ${counterfactualSummary.neutralCount} · 共 ${counterfactualSummary.evaluatedCount} 笔 · 30m 自动回填`
              : '后台每 30 分钟自动拉取 +4h/+12h K 线'
          }
        />
      </div>

      {/* 自动诊断结论条 */}
      {insights.length > 0 && (
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {insights.map((item, idx) => {
            const toneClass =
              item.level === 'bad'
                ? 'border-down/40 bg-down/10 text-down'
                : item.level === 'good'
                  ? 'border-up/40 bg-up/10 text-up'
                  : 'border-warn/40 bg-warn/10 text-warn';
            const Icon =
              item.level === 'bad'
                ? TrendingDown
                : item.level === 'good'
                  ? CheckCircle2
                  : AlertTriangle;
            return (
              <div
                key={`${item.title}-${idx}`}
                className={cn('flex items-start gap-2 rounded-lg border px-2.5 py-2', toneClass)}
              >
                <Icon aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold">{item.title}</div>
                  <div className="mt-0.5 leading-relaxed opacity-90">{item.detail}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {summary.totalTrades === 0 ? (
        <Empty message="所选时间窗口内暂无已平仓成交" />
      ) : (
        <>
          {/* 两列拆解：平仓原因漏损 + 入场类型 & 标的排行 */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {/* 左：按平仓原因拆解 */}
            <div className="overflow-hidden rounded-lg border border-base-750 bg-base-900/60">
              <div className="flex items-center justify-between border-b border-base-800 px-3 py-1.5">
                <span className="font-semibold text-ink-hi">按平仓原因拆解（按净盈亏升序 · 漏水口置顶）</span>
                <span className="num text-[11px] text-ink-faint">{byCloseReason.length} 类</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                      <th className="px-3 py-1.5 font-medium">平仓原因</th>
                      <th className="px-2 py-1.5 text-right font-medium">笔数</th>
                      <th className="px-2 py-1.5 text-right font-medium">胜率</th>
                      <th className="px-2 py-1.5 text-right font-medium">笔均</th>
                      <th className="px-2 py-1.5 text-right font-medium">净盈亏</th>
                      <th className="px-3 py-1.5 text-right font-medium">反事实(躲/早)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-base-800/70">
                    {byCloseReason.map((row) => (
                      <tr key={row.reason} className="hover:bg-base-850/60">
                        <td className="px-3 py-1.5 text-ink-hi">
                          <span className="inline-flex items-center gap-1.5">
                            <span>{row.label}</span>
                            {row.isLeak && (
                              <Badge tone="down" className="px-1 py-0 text-[10px]">
                                漏损
                              </Badge>
                            )}
                          </span>
                        </td>
                        <td className="num px-2 py-1.5 text-right text-ink-mid">{row.count}</td>
                        <td className="num px-2 py-1.5 text-right text-ink-mid">
                          {row.winRatePct.toFixed(1)}%
                        </td>
                        <td className={cn('num px-2 py-1.5 text-right', pnlColor(row.avgNetPnl))}>
                          {fmtUsdSigned(row.avgNetPnl)}
                        </td>
                        <td className={cn('num px-2 py-1.5 text-right font-semibold', pnlColor(row.netPnl))}>
                          {fmtUsdSigned(row.netPnl)}
                        </td>
                        <td
                          className="num whitespace-nowrap px-3 py-1.5 text-right text-ink-lo"
                          title={
                            row.cfAvgDelta12hPct != null
                              ? `平仓后 +12h 均值顺向变化 ${fmtPctSigned(row.cfAvgDelta12hPct)}`
                              : undefined
                          }
                        >
                          {(row.cfEvaluated ?? 0) > 0 ? (
                            <span>
                              <span className="text-up">{row.cfSavedLoss ?? 0}</span>
                              <span className="mx-0.5 text-ink-faint">/</span>
                              <span className={(row.cfCutWinner ?? 0) > 0 ? 'text-down' : 'text-ink-mid'}>
                                {row.cfCutWinner ?? 0}
                              </span>
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* 右：入场类型 + 标的失血/盈利排行 */}
            <div className="space-y-3">
              {byEntryType.length > 0 && (
                <div className="overflow-hidden rounded-lg border border-base-750 bg-base-900/60">
                  <div className="border-b border-base-800 px-3 py-1.5 font-semibold text-ink-hi">
                    按入场委托类型对比（MARKET vs LIMIT）
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                          <th className="px-3 py-1.5 font-medium">入场方式</th>
                          <th className="px-2 py-1.5 text-right font-medium">笔数</th>
                          <th className="px-2 py-1.5 text-right font-medium">胜率</th>
                          <th className="px-2 py-1.5 text-right font-medium">手续费</th>
                          <th className="px-3 py-1.5 text-right font-medium">净盈亏</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-base-800/70">
                        {byEntryType.map((row) => (
                          <tr key={row.entryType} className="hover:bg-base-850/60">
                            <td className="px-3 py-1.5 text-ink-hi">{row.label}</td>
                            <td className="num px-2 py-1.5 text-right text-ink-mid">{row.count}</td>
                            <td className="num px-2 py-1.5 text-right text-ink-mid">
                              {row.winRatePct.toFixed(1)}%
                            </td>
                            <td className="num px-2 py-1.5 text-right text-ink-lo">
                              {fmtUsd(row.totalFee)}
                            </td>
                            <td className={cn('num px-3 py-1.5 text-right font-semibold', pnlColor(row.netPnl))}>
                              {fmtUsdSigned(row.netPnl)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {symbolRanking.length > 0 && (
                <div className="overflow-hidden rounded-lg border border-base-750 bg-base-900/60">
                  <div className="flex items-center justify-between border-b border-base-800 px-3 py-1.5">
                    <span className="font-semibold text-ink-hi">标的净盈亏排行（失血榜 ↔ 盈利榜）</span>
                    <span className="num text-[11px] text-ink-faint">{symbolRanking.length} 标的</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                          <th className="px-3 py-1.5 font-medium">交易对</th>
                          <th className="px-2 py-1.5 text-right font-medium">笔数</th>
                          <th className="px-2 py-1.5 text-right font-medium">胜率</th>
                          <th className="px-2 py-1.5 text-right font-medium">均持</th>
                          <th className="px-3 py-1.5 text-right font-medium">净盈亏</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-base-800/70">
                        {symbolRanking.map((row) => (
                          <tr key={row.symbol} className="hover:bg-base-850/60">
                            <td className="px-3 py-1.5 font-medium text-ink-hi">
                              {onSelectSymbol ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectSymbol(row.symbol)}
                                  className="hover:text-accent hover:underline"
                                >
                                  {row.symbol}
                                </button>
                              ) : (
                                row.symbol
                              )}
                            </td>
                            <td className="num px-2 py-1.5 text-right text-ink-mid">{row.count}</td>
                            <td className="num px-2 py-1.5 text-right text-ink-mid">
                              {row.winRatePct.toFixed(1)}%
                            </td>
                            <td className="num px-2 py-1.5 text-right text-ink-lo">
                              {row.avgHoldHours.toFixed(1)}h
                            </td>
                            <td className={cn('num px-3 py-1.5 text-right font-semibold', pnlColor(row.netPnl))}>
                              {fmtUsdSigned(row.netPnl)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 按策略剧本归因（存在数据时渲染） */}
          {byPlaybook && byPlaybook.length > 0 && <PlaybookAttributionTable rows={byPlaybook} />}

          {/* 平仓后 +4h / +12h 反事实复盘表 */}
          <div className="overflow-hidden rounded-lg border border-base-750 bg-base-900/60">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-base-800 px-3 py-1.5">
              <span className="inline-flex items-center gap-1.5 font-semibold text-ink-hi">
                <ShieldCheck aria-hidden className="h-3.5 w-3.5 text-accent" />
                平仓后 +4h / +12h 行情反事实回验
              </span>
              <span className="text-[11px] text-ink-lo">
                正数表示平仓后价格继续朝原持仓方向运行（卖飞/早下车），负数表示反向恶化（及时躲坑）
              </span>
            </div>

            {counterfactualSummary.evaluatedCount > 0 &&
              ((counterfactualSummary.stopLossEvaluated ?? 0) > 0 ||
                (counterfactualSummary.trailStopEvaluated ?? 0) > 0 ||
                counterfactualSummary.modelCloseEvaluated > 0) && (
                <div className="flex flex-wrap items-center gap-2 border-b border-base-800/70 bg-base-950/50 px-3 py-1.5 text-[11px] text-ink-mid">
                  <span className="text-ink-faint">按离场类型归因：</span>
                  {(counterfactualSummary.stopLossEvaluated ?? 0) > 0 && (
                    <span className="num rounded border border-base-750 bg-base-900 px-2 py-0.5">
                      触发止损({counterfactualSummary.stopLossEvaluated}) ·{' '}
                      <span className="text-up">躲坑 {counterfactualSummary.stopLossSavedLoss ?? 0}</span> /{' '}
                      <span className="text-down">早下车 {counterfactualSummary.stopLossCutWinner ?? 0}</span>
                    </span>
                  )}
                  {(counterfactualSummary.trailStopEvaluated ?? 0) > 0 && (
                    <span className="num rounded border border-base-750 bg-base-900 px-2 py-0.5">
                      移动锁盈({counterfactualSummary.trailStopEvaluated}) ·{' '}
                      <span className="text-up">躲坑 {counterfactualSummary.trailStopSavedLoss ?? 0}</span> /{' '}
                      <span className="text-down">早下车 {counterfactualSummary.trailStopCutWinner ?? 0}</span>
                    </span>
                  )}
                  {counterfactualSummary.modelCloseEvaluated > 0 && (
                    <span className="num rounded border border-base-750 bg-base-900 px-2 py-0.5">
                      AI 主动平({counterfactualSummary.modelCloseEvaluated}) ·{' '}
                      <span className="text-up">躲坑 {counterfactualSummary.modelCloseSavedLoss}</span> /{' '}
                      <span className="text-down">早下车 {counterfactualSummary.modelCloseCutWinner}</span>
                    </span>
                  )}
                </div>
              )}

            {counterfactuals.length === 0 ? (
              <div className="px-3 py-4 text-center text-ink-lo">
                {counterfactualSummary.pendingCount > 0 ? (
                  <span>
                    已有 <strong className="num text-ink-hi">{counterfactualSummary.pendingCount}</strong> 笔满 4 小时的平仓成交等待回验（后台将自动逐批回填，也可点右上角「刷新反事实回验」立即执行）。
                  </span>
                ) : (
                  <span>暂无满足回验条件的成交（平仓满 4 小时后后台自动拉取 K 线回验）。</span>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                      <th className="px-3 py-1.5 font-medium">平仓时间</th>
                      <th className="px-2 py-1.5 font-medium">标的</th>
                      <th className="px-2 py-1.5 font-medium">平仓原因</th>
                      <th className="px-2 py-1.5 text-right font-medium">实盘净额</th>
                      <th className="px-2 py-1.5 text-right font-medium">+4h 顺向</th>
                      <th className="px-2 py-1.5 text-right font-medium">+12h 顺向</th>
                      <th className="px-2 py-1.5 text-right font-medium">12h 顺/逆极值</th>
                      <th className="px-3 py-1.5 text-right font-medium">回验判定</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-base-800/70">
                    {counterfactuals.map((row) => {
                      const v = VERDICT_META[row.verdict];
                      return (
                        <tr key={row.tradeId} className="hover:bg-base-850/60" title={row.detail}>
                          <td className="num whitespace-nowrap px-3 py-1.5 text-ink-lo">
                            {fmtTime(row.closedAt)}
                          </td>
                          <td className="px-2 py-1.5">
                            <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                              <SideBadge side={row.side} />
                              {onSelectSymbol ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectSymbol(row.symbol)}
                                  className="hover:text-accent hover:underline"
                                >
                                  {row.symbol}
                                </button>
                              ) : (
                                row.symbol
                              )}
                            </span>
                          </td>
                          <td className="px-2 py-1.5 text-ink-mid">
                            {closeReasonLabel(row.closeReason, row.netPnl)}
                          </td>
                          <td className={cn('num px-2 py-1.5 text-right font-semibold', pnlColor(row.netPnl))}>
                            {fmtUsdSigned(row.netPnl)}
                          </td>
                          <td
                            className={cn(
                              'num px-2 py-1.5 text-right',
                              row.delta4hPct !== null && row.delta4hPct >= 1.5
                                ? 'text-down'
                                : row.delta4hPct !== null && row.delta4hPct <= -1.5
                                  ? 'text-up'
                                  : 'text-ink-mid',
                            )}
                          >
                            {fmtPctSigned(row.delta4hPct)}
                          </td>
                          <td
                            className={cn(
                              'num px-2 py-1.5 text-right',
                              row.delta12hPct !== null && row.delta12hPct >= 1.5
                                ? 'text-down'
                                : row.delta12hPct !== null && row.delta12hPct <= -1.5
                                  ? 'text-up'
                                  : 'text-ink-mid',
                            )}
                          >
                            {fmtPctSigned(row.delta12hPct)}
                          </td>
                          <td className="num whitespace-nowrap px-2 py-1.5 text-right text-ink-lo">
                            {fmtPostExcursions(row.mfeAfter12hPct, row.maeAfter12hPct)}
                          </td>
                          <td className="px-3 py-1.5 text-right">
                            <Badge tone={v.tone}>{v.label}</Badge>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* AI 原生专属：放弃机会反事实回验（即使暂无已平仓成交也照常展示） */}
      {showSkippedOutcomes && (
        <AiNativeSkippedOutcomesSection
          traderId={traderId}
          refreshToken={refreshToken}
          onSelectSymbol={onSelectSymbol}
        />
      )}
    </div>
  );
}

function KpiCell({
  label,
  value,
  sub,
  valueClass,
}: {
  label: string;
  value: string;
  sub: string;
  valueClass?: string;
}) {
  return (
    <div className="rounded-lg border border-base-750 bg-base-900/70 px-2.5 py-2">
      <div className="truncate text-[11px] text-ink-lo">{label}</div>
      <div className={cn('num mt-0.5 truncate text-sm font-semibold text-ink-strong', valueClass)}>
        {value}
      </div>
      <div className="num mt-0.5 truncate text-[10.5px] text-ink-faint">{sub}</div>
    </div>
  );
}
