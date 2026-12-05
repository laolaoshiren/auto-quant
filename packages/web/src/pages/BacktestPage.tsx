/**
 * 纯量化 WFO 多折样本外回测对比台（`/backtest`）
 *
 * 与生产纯量化引擎（`quant`）及 ADR-0006 四切分防过拟合体系 1:1 同口径：
 *   - 支持「基线 vs 实验变体」和「三档同场赛马（稳健 / 平衡 / 进取）」；
 *   - 实时提示 ADR-0006 已证伪参数区，跑完后自动输出多折 OOS 裁判、复利曲线对比、逐折明细与最近模拟成交。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  LineChart,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import {
  MANAGED_RISK_PROFILES,
  MANAGED_RISK_PROFILE_IDS,
  fmtBeijingTime,
  type ManagedRiskProfileId,
  type WfoBacktestJobSnapshot,
  type WfoBacktestParams,
  type WfoBacktestPresetCatalog,
  type WfoCompareMode,
  type WfoCurvePoint,
  type WfoMacroRegimeMode,
  type WfoProfileResultView,
  type WfoUniversePresetId,
} from '@aq/shared';

import { api } from '../lib/api';
import { fmtPercent } from '../lib/format';
import { useDocumentTitle } from '../lib/hooks';
import { PAGE_LABEL } from '../lib/glossary';
import { Badge, Button, ErrorNote, Spinner3, cn, type Tone } from '../components/ui';

const TIER_OPTIONS: ReadonlyArray<{ id: ManagedRiskProfileId; label: string; hint: string }> =
  MANAGED_RISK_PROFILE_IDS.map((id) => {
    const spec = MANAGED_RISK_PROFILES[id];
    return {
      id,
      label: `${spec.label}档`,
      hint: `${spec.riskPerTradePercent.toFixed(1)}% 风险 · ${spec.btcEthMaxLeverage}/${spec.altcoinMaxLeverage}x`,
    };
  });

const DAY_OPTIONS = [14, 30, 60, 90] as const;
const FOLD_OPTIONS = [2, 3, 5] as const;

const CLOSE_REASON_LABELS: Record<string, string> = {
  take_profit: '触发止盈 (Maker)',
  trailing_stop: '宽追踪锁利',
  breakeven_stop: '保本/阶梯离场',
  stop_loss: '初始止损',
  time_stop: '24h 时间止损',
  mae_stop: 'MAE 灾难硬线',
  liquidation: '逐仓强平',
  end_of_data: '折末平仓结算',
};

const ARCHETYPE_LABELS: Record<string, string> = {
  ignition: '早期起爆',
  pullback: '趋势回踩',
  squeeze: '挤压回收',
  compression: '波动压缩',
  none: '顺滑主趋势',
};

const FALLBACK_BASELINES: Record<ManagedRiskProfileId, WfoBacktestParams> = {
  conservative: {
    riskPerTradePercent: 2.0,
    maxPositions: 2,
    minScoreThreshold: 75,
    stopLossAtrMultiple: 2.2,
    takeProfitRMultiple: 4.5,
    breakevenTriggerR: 1.5,
    trailingStartR: 2.5,
    timeStopHours: 24,
    enableDynamicDrawdownThrottle: true,
    btcMacroRegimeMode: 'block_counter',
  },
  balanced: {
    riskPerTradePercent: 2.0,
    maxPositions: 2,
    minScoreThreshold: 75,
    stopLossAtrMultiple: 2.2,
    takeProfitRMultiple: 4.5,
    breakevenTriggerR: 1.5,
    trailingStartR: 2.5,
    timeStopHours: 24,
    enableDynamicDrawdownThrottle: true,
    btcMacroRegimeMode: 'block_counter',
  },
  aggressive: {
    riskPerTradePercent: 3.5,
    maxPositions: 2,
    minScoreThreshold: 75,
    stopLossAtrMultiple: 2.2,
    takeProfitRMultiple: 4.5,
    breakevenTriggerR: 1.5,
    trailingStartR: 2.5,
    timeStopHours: 24,
    enableDynamicDrawdownThrottle: true,
    btcMacroRegimeMode: 'block_counter',
  },
};

function fmtSignedPct(v: number, digits = 1): string {
  return fmtPercent(v, digits);
}

function fmtShortDate(ms: number): string {
  return fmtBeijingTime(ms, 'md');
}

function fmtDateTimeShort(ms: number): string {
  return fmtBeijingTime(ms, 'mdhm');
}

function getClientWarnings(params: WfoBacktestParams): string[] {
  const list: string[] = [];
  if (params.maxPositions > 2) list.push('并发 > 2 仓处于 ADR-0006 证伪区（高相关山寨易连扫）');
  if (params.stopLossAtrMultiple < 2.0) list.push('止损 < 2.0×ATR15m 易被正常噪音秒扫并放大费损');
  if (params.takeProfitRMultiple < 3.5) list.push('止盈 < 3.5R 会提前截断趋势右尾利润');
  if (!params.enableDynamicDrawdownThrottle) list.push('关闭 CPPI 回撤降档会在震荡折显著放大回撤');
  if (params.timeStopHours === 0 || params.timeStopHours < 16) list.push('时间止损偏离 24h 倒 U 稳定区');
  return list;
}

const CURVE_COLORS = ['var(--aq-ink-mid)', 'var(--aq-up)', 'var(--aq-accent)'] as const;

function WfoEquityChart({
  profiles,
  initialEquity,
}: {
  profiles: readonly WfoProfileResultView[];
  initialEquity: number;
}) {
  const allPts: WfoCurvePoint[] = profiles.flatMap((p) => p.equityCurve);
  if (allPts.length < 2) {
    return (
      <div className="flex h-48 items-center justify-center rounded-lg border border-base-700/70 bg-base-950/60 text-xs text-ink-lo">
        暂无足够的净值曲线点
      </div>
    );
  }

  const width = 760;
  const height = 220;
  const padL = 56;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const times = allPts.map((p) => p.time);
  const returns = allPts.map((p) => p.returnPct);
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const spanT = Math.max(1, maxT - minT);

  const rawMinR = Math.min(0, ...returns);
  const rawMaxR = Math.max(0, ...returns);
  const marginR = Math.max(2, (rawMaxR - rawMinR) * 0.12);
  const minR = rawMinR - marginR;
  const maxR = rawMaxR + marginR;
  const spanR = Math.max(1e-6, maxR - minR);

  const xOf = (t: number) => padL + ((t - minT) / spanT) * innerW;
  const yOf = (r: number) => padT + ((maxR - r) / spanR) * innerH;
  const zeroY = yOf(0);

  const ticksY = [maxR, (maxR + 0) / 2, 0, minR].filter((v, idx, arr) =>
    arr.findIndex((o) => Math.abs(o - v) < 0.8) === idx,
  );
  const ticksX = [minT, minT + spanT * 0.33, minT + spanT * 0.66, maxT];

  return (
    <div className="rounded-lg border border-base-700/80 bg-base-950/50 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-ink-hi">
          多折样本外拼接复利收益率曲线（起始 {initialEquity.toFixed(0)} U）
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          {profiles.map((p, idx) => (
            <span key={p.id} className="inline-flex items-center gap-1.5 text-ink-mid">
              <span
                className="inline-block h-2 w-4 rounded-sm"
                style={{
                  background: CURVE_COLORS[idx % CURVE_COLORS.length],
                  opacity: p.isBaseline && profiles.length === 2 ? 0.75 : 1,
                }}
              />
              <span>{p.name}</span>
              <strong
                className={cn(
                  'font-mono',
                  p.compoundedReturnPct >= 0 ? 'text-up' : 'text-down',
                )}
              >
                {fmtSignedPct(p.compoundedReturnPct)}
              </strong>
            </span>
          ))}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-52 w-full select-none"
        role="img"
        aria-label="WFO 样本外复利收益率对比曲线"
      >
        {/* 网格与 0% 基准线 */}
        {ticksY.map((val, i) => {
          const y = yOf(val);
          const isZero = Math.abs(val) < 0.01;
          return (
            <g key={i}>
              <line
                x1={padL}
                y1={y}
                x2={width - padR}
                y2={y}
                stroke={isZero ? 'var(--aq-ink-lo)' : 'var(--aq-base-700)'}
                strokeWidth={isZero ? 1 : 0.75}
                strokeDasharray={isZero ? '4 4' : undefined}
                opacity={isZero ? 0.8 : 0.5}
              />
              <text
                x={padL - 8}
                y={y + 3.5}
                textAnchor="end"
                fill="var(--aq-ink-lo)"
                fontSize="10"
                fontFamily="monospace"
              >
                {fmtSignedPct(val, 0)}
              </text>
            </g>
          );
        })}

        {ticksX.map((t, i) => (
          <text
            key={i}
            x={xOf(t)}
            y={height - 8}
            textAnchor={i === 0 ? 'start' : i === ticksX.length - 1 ? 'end' : 'middle'}
            fill="var(--aq-ink-lo)"
            fontSize="10"
            fontFamily="monospace"
          >
            {fmtShortDate(t)}
          </text>
        ))}

        {/* 零轴参考 */}
        <line
          x1={padL}
          y1={zeroY}
          x2={width - padR}
          y2={zeroY}
          stroke="var(--aq-ink-lo)"
          strokeWidth={0.8}
          strokeDasharray="3 3"
          opacity={0.45}
        />

        {/* 各方案曲线 */}
        {profiles.map((p, idx) => {
          if (p.equityCurve.length < 2) return null;
          const d = p.equityCurve
            .map((pt, j) => `${j === 0 ? 'M' : 'L'}${xOf(pt.time).toFixed(1)},${yOf(pt.returnPct).toFixed(1)}`)
            .join(' ');
          const isDashedBaseline = p.isBaseline && profiles.length === 2;
          return (
            <path
              key={p.id}
              d={d}
              fill="none"
              stroke={CURVE_COLORS[idx % CURVE_COLORS.length]}
              strokeWidth={isDashedBaseline ? 1.8 : 2.3}
              strokeDasharray={isDashedBaseline ? '6 4' : undefined}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          );
        })}
      </svg>
    </div>
  );
}

export function BacktestPage() {
  useDocumentTitle(PAGE_LABEL.backtest);

  const [catalog, setCatalog] = useState<WfoBacktestPresetCatalog | null>(null);
  const [jobs, setJobs] = useState<WfoBacktestJobSnapshot[]>([]);
  const [selectedJob, setSelectedJob] = useState<WfoBacktestJobSnapshot | null>(null);
  const [loadingInit, setLoadingInit] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 回测表单状态
  const [compareMode, setCompareMode] = useState<WfoCompareMode>('baseline_vs_variant');
  const [baseProfile, setBaseProfile] = useState<ManagedRiskProfileId>('aggressive');
  const [universePreset, setUniversePreset] = useState<WfoUniversePresetId>('core_majors');
  const [customSymbolsText, setCustomSymbolsText] = useState('BTCUSDT, ETHUSDT, SOLUSDT, XRPUSDT, DOGEUSDT');
  const [days, setDays] = useState<number>(30);
  const [folds, setFolds] = useState<number>(3);
  const [initialEquity, setInitialEquity] = useState<number>(100);
  const [variant, setVariant] = useState<WfoBacktestParams>(FALLBACK_BASELINES.aggressive);
  const [activeTradeTab, setActiveTradeTab] = useState<'folds' | 'reasons' | 'trades'>('folds');

  const mountedRef = useRef(true);
  const pollTimerRef = useRef<number | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollSeqRef = useRef(0);

  const stopPolling = useCallback(() => {
    pollSeqRef.current += 1;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (pollAbortRef.current !== null) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  const refreshJobList = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.backtestJobs(signal);
      if (mountedRef.current && !signal?.aborted) setJobs(res.jobs);
    } catch {
      /* 静默刷新列表 */
    }
  }, []);

  const pollJob = useCallback(
    async (jobId: string) => {
      stopPolling();
      const seq = pollSeqRef.current;
      const ac = new AbortController();
      pollAbortRef.current = ac;
      try {
        const snap = await api.backtestJob(jobId, ac.signal);
        if (!mountedRef.current || pollSeqRef.current !== seq || ac.signal.aborted) return;
        setSelectedJob(snap);
        if (snap.status === 'done' || snap.status === 'failed') {
          void refreshJobList();
          return;
        }
        pollTimerRef.current = window.setTimeout(() => {
          if (!mountedRef.current || pollSeqRef.current !== seq) return;
          void pollJob(jobId);
        }, 900);
      } catch (err) {
        if (
          !mountedRef.current ||
          pollSeqRef.current !== seq ||
          ac.signal.aborted ||
          (err as { name?: string }).name === 'AbortError'
        ) {
          return;
        }
        setError((err as Error).message || '查询回测状态失败');
      }
    },
    [refreshJobList, stopPolling],
  );

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const initSeq = pollSeqRef.current;
    Promise.all([api.backtestPresets(controller.signal), api.backtestJobs(controller.signal)])
      .then(([cat, jobList]) => {
        if (!active || !mountedRef.current) return;
        setCatalog(cat);
        setVariant(cat.baselines.aggressive);
        setJobs(jobList.jobs);
        const latest = jobList.jobs[0];
        if (latest && pollSeqRef.current === initSeq) {
          if (latest.status === 'queued' || latest.status === 'fetching' || latest.status === 'running') {
            void pollJob(latest.id);
          } else {
            void api
              .backtestJob(latest.id, controller.signal)
              .then((full) => {
                if (active && mountedRef.current && pollSeqRef.current === initSeq) {
                  setSelectedJob(full);
                }
              })
              .catch(() => {
                /* 初始化读取历史详情失败或被取消时静默跳过 */
              });
          }
        }
      })
      .catch((err) => {
        if (!active || !mountedRef.current || (err as { name?: string }).name === 'AbortError') return;
        setError((err as Error).message || '加载回测预设失败');
      })
      .finally(() => {
        if (active && mountedRef.current) setLoadingInit(false);
      });
    return () => {
      active = false;
      controller.abort();
      stopPolling();
    };
  }, [pollJob, stopPolling]);

  const baselines = catalog?.baselines ?? FALLBACK_BASELINES;
  const activeBaseline = baselines[baseProfile];

  const handleSelectProfile = (next: ManagedRiskProfileId) => {
    setBaseProfile(next);
    setVariant(baselines[next]);
  };

  const resetVariantToBaseline = () => {
    setVariant(activeBaseline);
  };

  const clientWarnings = useMemo(
    () => (compareMode === 'baseline_vs_variant' ? getClientWarnings(variant) : []),
    [compareMode, variant],
  );

  const isJobActive =
    selectedJob !== null &&
    (selectedJob.status === 'queued' || selectedJob.status === 'fetching' || selectedJob.status === 'running');

  const handleStart = async () => {
    stopPolling();
    setError(null);
    setSubmitting(true);
    try {
      const customSymbols =
        universePreset === 'custom'
          ? customSymbolsText
              .split(/[\s,，;；]+/)
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean)
          : undefined;
      const snap = await api.startBacktestWfo({
        compareMode,
        baseProfile,
        universePreset,
        ...(customSymbols ? { customSymbols } : {}),
        days,
        folds,
        initialEquity,
        ...(compareMode === 'baseline_vs_variant' ? { variant } : {}),
      });
      if (!mountedRef.current) return;
      setSelectedJob(snap);
      void refreshJobList();
      void pollJob(snap.id);
    } catch (err) {
      if (mountedRef.current) setError((err as Error).message || '启动回测任务失败');
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleSelectHistory = async (jobId: string) => {
    stopPolling();
    const seq = pollSeqRef.current;
    const ac = new AbortController();
    pollAbortRef.current = ac;
    setError(null);
    try {
      const full = await api.backtestJob(jobId, ac.signal);
      if (!mountedRef.current || pollSeqRef.current !== seq || ac.signal.aborted) return;
      setSelectedJob(full);
      if (full.status === 'queued' || full.status === 'fetching' || full.status === 'running') {
        void pollJob(full.id);
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        pollSeqRef.current !== seq ||
        ac.signal.aborted ||
        (err as { name?: string }).name === 'AbortError'
      ) {
        return;
      }
      setError((err as Error).message || '加载历史回测失败');
    }
  };

  const result = selectedJob?.result ?? null;
  const baselineView = result?.profiles.find((p) => p.isBaseline) ?? result?.profiles[0] ?? null;
  const focusView =
    result?.profiles.find((p) => !p.isBaseline) ?? result?.profiles[result.profiles.length - 1] ?? null;

  const verdictTone: Tone =
    result?.verdict.level === 'passed'
      ? 'up'
      : result?.verdict.level === 'caution'
        ? 'warn'
        : 'down';

  return (
    <div className="mx-auto flex w-full max-w-[1380px] flex-col gap-4 px-3 py-4 sm:px-5">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-accent/40 bg-accent/10 text-accent">
            <LineChart className="h-5 w-5" />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold text-ink-hi">纯量化 WFO 样本外回测对比台</h1>
              <Badge tone="accent">ADR-0006 同口径</Badge>
              <Badge tone="muted">0 Token</Badge>
            </div>
            <p className="text-xs text-ink-lo">
              基于真实 15m K 线与 8h 资金费执行多折滚动样本外验证（含 5bps Taker / 2bps Maker TP / 3bps 滑点 / 逐仓强平 / CPPI），先过样本外再动实盘。
            </p>
          </div>
        </div>
        <Link
          to="/traders"
          className="inline-flex items-center gap-1.5 rounded-md border border-base-700 bg-base-900 px-3 py-1.5 text-xs text-ink-mid transition-colors hover:border-accent/50 hover:text-ink-hi"
        >
          <span>返回机器人列表</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}

      {loadingInit ? (
        <div className="flex h-48 items-center justify-center rounded-xl border border-base-700 bg-base-900">
          <Spinner3 label="正在加载回测配置…" />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* 左侧：参数配置面板 */}
          <section className="flex flex-col gap-3 rounded-xl border border-base-700 bg-base-900 p-4 xl:col-span-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-sm font-medium text-ink-hi">
                <SlidersHorizontal className="h-4 w-4 text-accent" />
                <span>实验配置</span>
              </div>
              {compareMode === 'baseline_vs_variant' && (
                <button
                  type="button"
                  onClick={resetVariantToBaseline}
                  className="inline-flex items-center gap-1 text-[11px] text-ink-lo transition-colors hover:text-accent"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>重置为生产基线</span>
                </button>
              )}
            </div>

            {/* 对比模式 */}
            <div className="grid grid-cols-2 gap-1.5 rounded-lg bg-base-950 p-1">
              {(
                [
                  { id: 'baseline_vs_variant', label: '基线 vs 变体' },
                  { id: 'three_profiles', label: '三档同场赛马' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setCompareMode(m.id)}
                  className={cn(
                    'rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                    compareMode === m.id
                      ? 'bg-accent/15 text-accent ring-1 ring-accent/40'
                      : 'text-ink-lo hover:text-ink-hi',
                  )}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {/* 基准风险档位 */}
            <div>
              <label className="mb-1.5 block text-[11px] font-medium text-ink-lo">
                {compareMode === 'three_profiles' ? '基准对照档位（三档将同时跑）' : '对照基准档位'}
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {TIER_OPTIONS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => handleSelectProfile(t.id)}
                    className={cn(
                      'flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-colors',
                      baseProfile === t.id
                        ? 'border-accent/60 bg-accent/10 text-ink-hi'
                        : 'border-base-700 bg-base-950/60 text-ink-mid hover:border-base-600',
                    )}
                  >
                    <span className="text-xs font-medium">{t.label}</span>
                    <span className="text-[10px] text-ink-lo">{t.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* 标的宇宙 */}
            <div>
              <label className="mb-1.5 block text-[11px] font-medium text-ink-lo">标的宇宙（跨宇宙防过拟合）</label>
              <div className="grid grid-cols-2 gap-1.5">
                {(catalog?.universes ?? []).map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => setUniversePreset(u.id)}
                    className={cn(
                      'flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-colors',
                      universePreset === u.id
                        ? 'border-accent/60 bg-accent/10 text-ink-hi'
                        : 'border-base-700 bg-base-950/60 text-ink-mid hover:border-base-600',
                    )}
                  >
                    <span className="text-xs font-medium">{u.name}</span>
                    <span className="text-[10px] text-ink-lo">
                      {u.symbols.length} 币 · 约 {u.estimatedSeconds}s
                    </span>
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setUniversePreset('custom')}
                  className={cn(
                    'flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-colors',
                    universePreset === 'custom'
                      ? 'border-accent/60 bg-accent/10 text-ink-hi'
                      : 'border-base-700 bg-base-950/60 text-ink-mid hover:border-base-600',
                  )}
                >
                  <span className="text-xs font-medium">自定义标的池</span>
                  <span className="text-[10px] text-ink-lo">最多 16 币 · 自动含 BTC</span>
                </button>
              </div>
              {universePreset === 'custom' && (
                <textarea
                  value={customSymbolsText}
                  onChange={(e) => setCustomSymbolsText(e.target.value)}
                  rows={2}
                  placeholder="BTCUSDT, ETHUSDT, SOLUSDT, XRPUSDT"
                  className="mt-2 w-full rounded-lg border border-base-700 bg-base-950 px-2.5 py-1.5 font-mono text-xs text-ink-hi focus:border-accent focus:outline-none"
                />
              )}
            </div>

            {/* 窗口 / 折数 / 初始本金 */}
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block text-[11px] text-ink-lo">回测天数</label>
                <div className="grid grid-cols-2 gap-1">
                  {DAY_OPTIONS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setDays(d)}
                      className={cn(
                        'rounded border py-1 text-xs font-mono transition-colors',
                        days === d
                          ? 'border-accent/60 bg-accent/15 text-accent'
                          : 'border-base-700 bg-base-950/60 text-ink-mid hover:text-ink-hi',
                      )}
                    >
                      {d}d
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-ink-lo">WFO 折数</label>
                <div className="grid grid-cols-3 gap-1">
                  {FOLD_OPTIONS.map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setFolds(f)}
                      className={cn(
                        'rounded border py-1 text-xs font-mono transition-colors',
                        folds === f
                          ? 'border-accent/60 bg-accent/15 text-accent'
                          : 'border-base-700 bg-base-950/60 text-ink-mid hover:text-ink-hi',
                      )}
                    >
                      {f}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-ink-lo">初始本金 (U)</label>
                <input
                  type="number"
                  min={50}
                  max={1000000}
                  step={50}
                  value={initialEquity}
                  onChange={(e) => setInitialEquity(Math.max(50, Number(e.target.value) || 100))}
                  className="h-[30px] w-full rounded border border-base-700 bg-base-950 px-2 font-mono text-xs text-ink-hi focus:border-accent focus:outline-none"
                />
              </div>
            </div>

            {/* 实验变体参数 */}
            {compareMode === 'baseline_vs_variant' && (
              <div className="space-y-2.5 border-t border-base-700/70 pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-ink-hi">实验变体参数（与现行基线同场对比）</span>
                  <span className="text-[10px] text-ink-lo">仅测单变量更易排伪</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <ParamField
                    label="初始止损 (×ATR15m)"
                    baseline={activeBaseline.stopLossAtrMultiple}
                    value={variant.stopLossAtrMultiple}
                    min={1.25}
                    max={4.0}
                    step={0.1}
                    warn={variant.stopLossAtrMultiple < 2.0}
                    onChange={(v) => setVariant((p) => ({ ...p, stopLossAtrMultiple: v }))}
                  />
                  <ParamField
                    label="目标止盈 (R Maker)"
                    baseline={activeBaseline.takeProfitRMultiple}
                    value={variant.takeProfitRMultiple}
                    min={2.0}
                    max={8.0}
                    step={0.5}
                    warn={variant.takeProfitRMultiple < 3.5}
                    onChange={(v) => setVariant((p) => ({ ...p, takeProfitRMultiple: v }))}
                  />
                  <ParamField
                    label="最大并发仓位"
                    baseline={activeBaseline.maxPositions}
                    value={variant.maxPositions}
                    min={1}
                    max={6}
                    step={1}
                    warn={variant.maxPositions > 2}
                    onChange={(v) => setVariant((p) => ({ ...p, maxPositions: Math.round(v) }))}
                  />
                  <ParamField
                    label="AI500 强关注门槛"
                    baseline={activeBaseline.minScoreThreshold}
                    value={variant.minScoreThreshold}
                    min={55}
                    max={90}
                    step={1}
                    onChange={(v) => setVariant((p) => ({ ...p, minScoreThreshold: Math.round(v) }))}
                  />
                  <ParamField
                    label="单笔风险预算 (%)"
                    baseline={activeBaseline.riskPerTradePercent}
                    value={variant.riskPerTradePercent}
                    min={0.5}
                    max={8.0}
                    step={0.5}
                    onChange={(v) => setVariant((p) => ({ ...p, riskPerTradePercent: v }))}
                  />
                  <ParamField
                    label="时间止损 (小时,0关)"
                    baseline={activeBaseline.timeStopHours}
                    value={variant.timeStopHours}
                    min={0}
                    max={72}
                    step={4}
                    warn={variant.timeStopHours === 0 || variant.timeStopHours < 16}
                    onChange={(v) => setVariant((p) => ({ ...p, timeStopHours: Math.round(v) }))}
                  />
                  <ParamField
                    label="保本触发 (R)"
                    baseline={activeBaseline.breakevenTriggerR}
                    value={variant.breakevenTriggerR}
                    min={0.8}
                    max={3.0}
                    step={0.1}
                    onChange={(v) => setVariant((p) => ({ ...p, breakevenTriggerR: v }))}
                  />
                  <ParamField
                    label="宽追踪触发 (R)"
                    baseline={activeBaseline.trailingStartR}
                    value={variant.trailingStartR}
                    min={1.2}
                    max={4.5}
                    step={0.1}
                    onChange={(v) => setVariant((p) => ({ ...p, trailingStartR: v }))}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2 pt-0.5">
                  <div>
                    <label className="mb-1 block text-[11px] text-ink-lo">BTC 4h 宏观格局</label>
                    <select
                      value={variant.btcMacroRegimeMode}
                      onChange={(e) =>
                        setVariant((p) => ({ ...p, btcMacroRegimeMode: e.target.value as WfoMacroRegimeMode }))
                      }
                      className="h-8 w-full rounded border border-base-700 bg-base-950 px-2 text-xs text-ink-hi focus:border-accent focus:outline-none"
                    >
                      <option value="block_counter">逆势硬拦（生产默认）</option>
                      <option value="half_risk">逆势半仓缩放</option>
                      <option value="off">关闭大盘过滤</option>
                    </select>
                  </div>
                  <div className="flex flex-col justify-end">
                    <button
                      type="button"
                      onClick={() =>
                        setVariant((p) => ({
                          ...p,
                          enableDynamicDrawdownThrottle: !p.enableDynamicDrawdownThrottle,
                        }))
                      }
                      className={cn(
                        'flex h-8 items-center justify-between rounded border px-2.5 text-xs transition-colors',
                        variant.enableDynamicDrawdownThrottle
                          ? 'border-up/40 bg-up/10 text-up'
                          : 'border-warn/50 bg-warn/10 text-warn',
                      )}
                    >
                      <span>CPPI 动态降档</span>
                      <strong>{variant.enableDynamicDrawdownThrottle ? '开启' : '关闭'}</strong>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ADR-0006 证伪预检警示 */}
            {clientWarnings.length > 0 && (
              <div className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
                <div className="mb-1 flex items-center gap-1 font-medium">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>防过拟合预检提示（仍可运行验证）</span>
                </div>
                <ul className="list-disc space-y-0.5 pl-4">
                  {clientWarnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            <Button
              variant="primary"
              onClick={() => void handleStart()}
              disabled={submitting || isJobActive}
              className="mt-1 w-full justify-center gap-1.5"
            >
              <Play className="h-3.5 w-3.5" />
              <span>
                {isJobActive
                  ? `回测运行中（${selectedJob?.progressPct ?? 0}%）…`
                  : submitting
                    ? '正在提交…'
                    : `运行 ${folds} 折 WFO 样本外回测`}
              </span>
            </Button>

            {/* 历史回测记录 */}
            {jobs.length > 0 && (
              <div className="border-t border-base-700/70 pt-3">
                <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-ink-lo">
                  <Clock className="h-3 w-3" />
                  <span>最近回测记录（本进程内存缓存）</span>
                </div>
                <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                  {jobs.map((j) => {
                    const isSelected = selectedJob?.id === j.id;
                    const vLevel = j.result?.verdict.level;
                    return (
                      <button
                        key={j.id}
                        type="button"
                        onClick={() => void handleSelectHistory(j.id)}
                        className={cn(
                          'flex items-center justify-between rounded-md border px-2.5 py-1.5 text-left text-[11px] transition-colors',
                          isSelected
                            ? 'border-accent/50 bg-accent/10 text-ink-hi'
                            : 'border-base-700/70 bg-base-950/40 text-ink-mid hover:border-base-600',
                        )}
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-medium">
                            {j.request.days}d · {j.request.folds}折 ·{' '}
                            {j.request.compareMode === 'three_profiles' ? '三档' : j.request.baseProfile}
                          </span>
                          <span className="ml-1.5 text-[10px] text-ink-lo">{j.request.universePreset}</span>
                        </div>
                        <Badge
                          tone={
                            j.status === 'failed'
                              ? 'down'
                              : j.status !== 'done'
                                ? 'accent'
                                : vLevel === 'passed'
                                  ? 'up'
                                  : vLevel === 'caution'
                                    ? 'warn'
                                    : 'down'
                          }
                        >
                          {j.status === 'done'
                            ? vLevel === 'passed'
                              ? '通过'
                              : vLevel === 'caution'
                                ? '谨慎'
                                : '未通过'
                            : j.status === 'failed'
                              ? '失败'
                              : `${j.progressPct}%`}
                        </Badge>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* 右侧：回测结果与对比报告 */}
          <section className="flex flex-col gap-4 xl:col-span-8">
            {/* 运行中进度 */}
            {isJobActive && selectedJob && (
              <div className="rounded-xl border border-accent/40 bg-base-900 p-4">
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-medium text-ink-hi">{selectedJob.progressMessage}</span>
                  <span className="font-mono text-accent">{selectedJob.progressPct}%</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-base-800">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-300"
                    style={{ width: `${Math.max(4, selectedJob.progressPct)}%` }}
                  />
                </div>
                <p className="mt-2 text-[11px] text-ink-lo">
                  首次拉取历史 K 线会自动缓存 30 分钟，后续微调参数复测只需 1–2 秒；每折间已礼让事件循环，不影响线上运行中的机器人。
                </p>
              </div>
            )}

            {/* 失败提示 */}
            {selectedJob?.status === 'failed' && (
              <ErrorNote>{`回测任务失败：${selectedJob.error ?? '未知错误'}`}</ErrorNote>
            )}

            {/* 空态引导 */}
            {!result && !isJobActive && selectedJob?.status !== 'failed' && (
              <div className="flex min-h-[380px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-base-700 bg-base-900/50 p-6 text-center">
                <ShieldCheck className="h-10 w-10 text-accent/80" />
                <div className="max-w-md space-y-1">
                  <h2 className="text-sm font-semibold text-ink-hi">用样本外真数据检验你的每一个策略想法</h2>
                  <p className="text-xs leading-relaxed text-ink-lo">
                    点击左侧「运行 WFO 样本外回测」，系统将从币安拉取真实 15m K 线与 8h 资金费率，把历史行情严格切成多折因果独立的样本外区间，自动对比现行生产基线并给出防过拟合裁判结论。
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2 pt-1 text-[11px] text-ink-mid">
                  <span className="rounded-full border border-base-700 bg-base-900 px-3 py-1">
                    推荐首测：核心主流 6 币 · 30d · 3 折（约 5 秒）
                  </span>
                  <span className="rounded-full border border-base-700 bg-base-900 px-3 py-1">
                    严谨上线：Set A + Set B 双宇宙 60–90d 全正
                  </span>
                </div>
              </div>
            )}

            {/* 完整回测结果 */}
            {result && (
              <>
                {/* 1. 防过拟合裁判横幅 */}
                <div
                  className={cn(
                    'rounded-xl border p-4',
                    verdictTone === 'up'
                      ? 'border-up/40 bg-up/10'
                      : verdictTone === 'warn'
                        ? 'border-warn/40 bg-warn/10'
                        : 'border-down/40 bg-down/10',
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      {verdictTone === 'up' ? (
                        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-up" />
                      ) : verdictTone === 'warn' ? (
                        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warn" />
                      ) : (
                        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-down" />
                      )}
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-sm font-semibold text-ink-hi">{result.verdict.headline}</h2>
                          <Badge tone={verdictTone}>
                            {result.verdict.level === 'passed'
                              ? '样本外通过'
                              : result.verdict.level === 'caution'
                                ? '谨慎复验'
                                : '防过拟合拒绝'}
                          </Badge>
                        </div>
                        <div className="mt-1 space-y-0.5 text-xs text-ink-mid">
                          {result.verdict.reasons.map((r, i) => (
                            <p key={i}>{r}</p>
                          ))}
                        </div>
                        {result.verdict.warnings.length > 0 && (
                          <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-warn">
                            {result.verdict.warnings.map((w, i) => (
                              <li key={i}>{w}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                    <div className="text-right font-mono text-[11px] text-ink-lo">
                      <div>
                        {result.universeLabel} · {result.symbolsLoaded.length} 币
                      </div>
                      <div>
                        {fmtShortDate(result.dataStartTime)} ~ {fmtShortDate(result.dataEndTime)} ·{' '}
                        {(result.durationMs / 1000).toFixed(1)}s（缓存 {result.cacheHitRatio}%）
                      </div>
                    </div>
                  </div>
                </div>

                {/* 2. 核心指标对比表 */}
                <div className="overflow-x-auto rounded-xl border border-base-700 bg-base-900">
                  <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-base-700/80 bg-base-950/50 text-[11px] text-ink-lo">
                        <th className="px-3 py-2 font-medium">方案</th>
                        <th className="px-2.5 py-2 text-right font-medium">正折率</th>
                        <th className="px-2.5 py-2 text-right font-medium">复利收益</th>
                        <th className="px-2.5 py-2 text-right font-medium">最大回撤</th>
                        <th className="px-2.5 py-2 text-right font-medium">PF</th>
                        <th className="px-2.5 py-2 text-right font-medium">Sharpe / DSR</th>
                        <th className="px-2.5 py-2 text-right font-medium">Calmar</th>
                        <th className="px-2.5 py-2 text-right font-medium">笔数 / 胜率</th>
                        <th className="px-2.5 py-2 text-right font-medium">均 R</th>
                        <th className="px-3 py-2 text-right font-medium">费 / 资金费</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-base-800">
                      {result.profiles.map((p) => {
                        const retDelta =
                          baselineView && !p.isBaseline
                            ? p.compoundedReturnPct - baselineView.compoundedReturnPct
                            : null;
                        return (
                          <tr key={p.id} className="hover:bg-base-800/30">
                            <td className="px-3 py-2.5 font-medium text-ink-hi">
                              <div className="flex items-center gap-1.5">
                                <span>{p.name}</span>
                                {p.isBaseline && <Badge tone="muted">基线</Badge>}
                                {p.liquidationCount > 0 && (
                                  <Badge tone="down">强平 ×{p.liquidationCount}</Badge>
                                )}
                              </div>
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono">
                              <span
                                className={cn(
                                  p.positiveFolds === p.foldsCount
                                    ? 'text-up'
                                    : p.positiveFolds === 0
                                      ? 'text-down'
                                      : 'text-warn',
                                )}
                              >
                                {p.positiveFolds}/{p.foldsCount}
                              </span>
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono">
                              <span className={p.compoundedReturnPct >= 0 ? 'text-up' : 'text-down'}>
                                {fmtSignedPct(p.compoundedReturnPct)}
                              </span>
                              {retDelta !== null && (
                                <span
                                  className={cn(
                                    'ml-1 text-[10px]',
                                    retDelta >= 0 ? 'text-up/80' : 'text-down/80',
                                  )}
                                >
                                  ({retDelta >= 0 ? '+' : ''}
                                  {retDelta.toFixed(1)}pp)
                                </span>
                              )}
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono text-ink-mid">
                              -{p.stitchedMaxDrawdownPct.toFixed(1)}%
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono text-ink-hi">
                              {p.profitFactor.toFixed(2)}
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono text-ink-mid">
                              {p.sharpe.toFixed(2)} / {(p.dsr * 100).toFixed(0)}%
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono text-ink-hi">
                              {p.calmar.toFixed(2)}
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono text-ink-mid">
                              {p.totalTrades} · {p.winRatePct.toFixed(1)}%
                            </td>
                            <td
                              className={cn(
                                'px-2.5 py-2.5 text-right font-mono',
                                p.avgR >= 0 ? 'text-up' : 'text-down',
                              )}
                            >
                              {p.avgR >= 0 ? '+' : ''}
                              {p.avgR.toFixed(2)}R
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono text-[11px] text-ink-lo">
                              -{p.totalFees.toFixed(2)} / {p.totalFundingFee >= 0 ? '+' : ''}
                              {p.totalFundingFee.toFixed(2)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* 3. 净值曲线对比图 */}
                <WfoEquityChart profiles={result.profiles} initialEquity={result.initialEquity} />

                {/* 4. 逐折明细 / 平仓归因 / 最近模拟成交 */}
                <div className="rounded-xl border border-base-700 bg-base-900">
                  <div className="flex items-center gap-1 border-b border-base-700/80 px-3 pt-2">
                    {(
                      [
                        { id: 'folds', label: `逐折样本外明细 (${result.folds} 折)` },
                        { id: 'reasons', label: '平仓原因分布' },
                        {
                          id: 'trades',
                          label: `${focusView?.name ?? '变体'} 最近成交 (${focusView?.recentTrades.length ?? 0})`,
                        },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setActiveTradeTab(tab.id)}
                        className={cn(
                          'border-b-2 px-3 py-2 text-xs font-medium transition-colors',
                          activeTradeTab === tab.id
                            ? 'border-accent text-accent'
                            : 'border-transparent text-ink-lo hover:text-ink-hi',
                        )}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  {activeTradeTab === 'folds' && baselineView && (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                            <th className="px-3 py-2 font-medium">折次</th>
                            <th className="px-2.5 py-2 font-medium">样本外区间</th>
                            {result.profiles.map((p) => (
                              <th key={p.id} className="px-2.5 py-2 text-right font-medium">
                                {p.isBaseline && result.profiles.length === 2 ? '基线收益 / 回撤 / PF' : `${p.name}（收益 / 回撤 / PF）`}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-base-800">
                          {baselineView.folds.map((bf, idx) => (
                            <tr key={bf.foldIndex} className="hover:bg-base-800/30">
                              <td className="px-3 py-2 font-mono text-ink-hi">Fold {bf.foldIndex}</td>
                              <td className="px-2.5 py-2 font-mono text-[11px] text-ink-lo">
                                {fmtShortDate(bf.startTime)} ~ {fmtShortDate(bf.endTime)}（{bf.days.toFixed(0)}d）
                              </td>
                              {result.profiles.map((p) => {
                                const f = p.folds[idx];
                                if (!f) return <td key={p.id} className="px-2.5 py-2 text-right text-ink-lo">—</td>;
                                return (
                                  <td key={p.id} className="px-2.5 py-2 text-right font-mono">
                                    <span className={f.totalReturnPct >= 0 ? 'text-up' : 'text-down'}>
                                      {fmtSignedPct(f.totalReturnPct)}
                                    </span>
                                    <span className="mx-1 text-ink-lo">/</span>
                                    <span className="text-ink-mid">-{f.maxDrawdownPct.toFixed(1)}%</span>
                                    <span className="mx-1 text-ink-lo">/</span>
                                    <span className="text-ink-hi">{f.profitFactor.toFixed(2)}</span>
                                    <span className="ml-1.5 text-[10px] text-ink-lo">({f.totalTrades}笔)</span>
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {activeTradeTab === 'reasons' && (
                    <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2">
                      {result.profiles.map((p) => (
                        <div
                          key={p.id}
                          className="rounded-lg border border-base-800 bg-base-950/50 p-3"
                        >
                          <div className="mb-2 text-xs font-medium text-ink-hi">{p.name}</div>
                          <div className="space-y-1.5">
                            {Object.entries(p.closeReasonCounts)
                              .sort((a, b) => b[1] - a[1])
                              .map(([reason, count]) => {
                                const pct = p.totalTrades > 0 ? (count / p.totalTrades) * 100 : 0;
                                return (
                                  <div key={reason} className="flex items-center justify-between text-xs">
                                    <span className="text-ink-mid">
                                      {CLOSE_REASON_LABELS[reason] ?? reason}
                                    </span>
                                    <span className="font-mono text-ink-hi">
                                      {count} 笔 <span className="text-ink-lo">({pct.toFixed(0)}%)</span>
                                    </span>
                                  </div>
                                );
                              })}
                            {Object.keys(p.closeReasonCounts).length === 0 && (
                              <div className="text-xs text-ink-lo">无成交样本</div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {activeTradeTab === 'trades' && focusView && (
                    <div className="max-h-80 overflow-auto">
                      <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                        <thead className="sticky top-0 bg-base-900">
                          <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                            <th className="px-3 py-2 font-medium">标的</th>
                            <th className="px-2 py-2 font-medium">方向 / 杠杆</th>
                            <th className="px-2 py-2 font-medium">原型 / 评分</th>
                            <th className="px-2 py-2 font-medium">开/平时间</th>
                            <th className="px-2 py-2 text-right font-medium">净盈亏</th>
                            <th className="px-2 py-2 text-right font-medium">R 倍数</th>
                            <th className="px-3 py-2 text-right font-medium">平仓原因</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-base-800">
                          {focusView.recentTrades.map((t) => (
                            <tr key={t.id} className="hover:bg-base-800/30">
                              <td className="px-3 py-1.5 font-mono font-medium text-ink-hi">{t.symbol}</td>
                              <td className="px-2 py-1.5">
                                <Badge tone={t.side === 'long' ? 'up' : 'down'}>
                                  {t.side === 'long' ? '多' : '空'} {t.leverage}x
                                </Badge>
                              </td>
                              <td className="px-2 py-1.5 text-[11px] text-ink-mid">
                                {ARCHETYPE_LABELS[t.entryArchetype ?? 'none'] ?? t.entryArchetype} ·{' '}
                                <span className="font-mono">{t.entryScore}</span>
                              </td>
                              <td className="px-2 py-1.5 font-mono text-[11px] text-ink-lo">
                                {fmtDateTimeShort(t.entryTime)} → {fmtDateTimeShort(t.exitTime)} ({t.holdingHours}h)
                              </td>
                              <td
                                className={cn(
                                  'px-2 py-1.5 text-right font-mono',
                                  t.netPnl >= 0 ? 'text-up' : 'text-down',
                                )}
                              >
                                {t.netPnl >= 0 ? '+' : ''}
                                {t.netPnl.toFixed(2)} U
                              </td>
                              <td
                                className={cn(
                                  'px-2 py-1.5 text-right font-mono',
                                  t.rMultiple >= 0 ? 'text-up' : 'text-down',
                                )}
                              >
                                {t.rMultiple >= 0 ? '+' : ''}
                                {t.rMultiple.toFixed(2)}R
                              </td>
                              <td className="px-3 py-1.5 text-right text-[11px] text-ink-mid">
                                {CLOSE_REASON_LABELS[t.closeReason] ?? t.closeReason}
                              </td>
                            </tr>
                          ))}
                          {focusView.recentTrades.length === 0 && (
                            <tr>
                              <td colSpan={7} className="px-3 py-6 text-center text-ink-lo">
                                暂无模拟成交明细
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function ParamField({
  label,
  baseline,
  value,
  min,
  max,
  step,
  warn,
  onChange,
}: {
  label: string;
  baseline: number;
  value: number;
  min: number;
  max: number;
  step: number;
  warn?: boolean;
  onChange: (next: number) => void;
}) {
  const modified = Math.abs(value - baseline) > 1e-6;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-[11px]">
        <span className={warn ? 'text-warn' : 'text-ink-lo'}>{label}</span>
        <span className="font-mono text-[10px] text-ink-lo">
          基线 {baseline}
          {modified ? ' *' : ''}
        </span>
      </div>
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          const parsed = Number(e.target.value);
          if (Number.isFinite(parsed)) onChange(parsed);
        }}
        className={cn(
          'h-8 w-full rounded border bg-base-950 px-2 font-mono text-xs text-ink-hi focus:outline-none',
          warn
            ? 'border-warn/60 focus:border-warn'
            : modified
              ? 'border-accent/60 focus:border-accent'
              : 'border-base-700 focus:border-accent',
        )}
      />
    </div>
  );
}
