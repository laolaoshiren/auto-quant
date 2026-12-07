/**
 * 「AI 原生（实验）」模式专属高密度 UI 面板组件：
 * - `AiNativeToolTraceCollapsible`：单轮决策卡片内可折叠的「工具调用轨迹（N 次）」
 * - `AiNativePlaybookPanel`：右侧工作区「策略手册」审阅 / 启停 / 版本历史与回滚
 * - `AiNativeExportMenu`：受鉴权 NDJSON 轨迹导出菜单（`openai_sft` / `rl_reward`）
 * - `PlaybookAttributionTable`：交易诊断内「按策略剧本归因」统计表
 * - `AiNativeSkippedOutcomesSection`：交易诊断内「放弃机会反事实」摘要卡与明细表
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  History,
  LoaderCircle,
  Power,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type {
  AiNativePlaybookRevision,
  AiNativePlaybookRule,
  AiNativePlaybookRuleStatus,
  AiNativeToolTraceEntry,
} from '@aq/shared';
import {
  ApiError,
  api,
  type AiNativeExportFormat,
  type AiNativePlaybookResponse,
  type AiNativeSkippedOutcomesResponse,
  type TradeQualityPlaybookRow,
} from '../lib/api';
import {
  PLAYBOOK_RULE_STATUS_META,
  SKIPPED_VERDICT_META,
  formatPlaybookLabel,
  formatPlaybookWinRate,
  triggerBlobDownload,
} from '../lib/aiNative';
import {
  clamp,
  fmtDateTime,
  fmtLatencyMs,
  fmtPercent,
  fmtPriceUsd,
  fmtProfitFactor,
  fmtTime,
  fmtUsd,
  fmtUsdSigned,
  pnlColor,
  safeJson,
  timeAgo,
} from '../lib/format';
import { usePolled } from '../lib/hooks';
import { useEvents } from '../lib/store';
import { toolLabelOf } from '../lib/toolLabels';
import { SideBadge } from './Badges';
import { Badge, Button, Empty, ErrorNote, Panel, Spinner3, cn } from './ui';

/* -------------------------------------------------------------------------- */
/*  1. 单轮工具调用轨迹（折叠组件）                                              */
/* -------------------------------------------------------------------------- */

function compactPreview(raw: string, maxLen = 110): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '（无返回摘要）';
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
}

function compactArgsHint(args: Record<string, unknown>): string {
  const entries = Object.entries(args ?? {});
  if (entries.length === 0) return '';
  const parts = entries.slice(0, 3).map(([k, v]) => {
    const str = typeof v === 'string' ? v : safeJson(v, 0);
    return `${k}=${str.length > 20 ? `${str.slice(0, 20)}…` : str}`;
  });
  return entries.length > 3 ? `${parts.join(', ')} +${entries.length - 3}` : parts.join(', ');
}

export function AiNativeToolTraceCollapsible({
  toolTrace,
  roundsUsed,
  regime,
  defaultOpen = false,
}: {
  toolTrace: readonly AiNativeToolTraceEntry[];
  roundsUsed?: number;
  regime?: string | null;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [expandedRows, setExpandedRows] = useState<Set<number>>(() => new Set());

  if (toolTrace.length === 0) return null;

  const totalMs = toolTrace.reduce((acc, item) => acc + (Number.isFinite(item.durationMs) ? item.durationMs : 0), 0);
  const cachedCount = toolTrace.filter((item) => item.cached === true).length;
  const failedCount = toolTrace.filter((item) => !item.ok).length;

  const toggleRow = (index: number) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  return (
    <div className="mt-2 min-w-0 rounded-lg border border-base-750/90 bg-base-900/55">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-[32px] w-full cursor-pointer select-none flex-wrap items-center gap-1.5 px-2.5 py-1.5 text-left text-xs transition hover:bg-base-850/70"
      >
        {open ? (
          <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
        ) : (
          <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
        )}
        <span aria-hidden className="text-[12px] leading-none">
          🛠️
        </span>
        <span className="font-medium text-ink-hi">工具调用轨迹（{toolTrace.length} 次）</span>
        {typeof roundsUsed === 'number' && roundsUsed > 0 && (
          <span className="num rounded bg-base-800/90 px-1.5 py-px text-[10.5px] text-ink-lo">
            {roundsUsed} 轮
          </span>
        )}
        {totalMs > 0 && (
          <span className="num text-[10.5px] text-ink-faint">{fmtLatencyMs(totalMs)}</span>
        )}
        {cachedCount > 0 && (
          <span className="num rounded bg-accent/12 px-1 py-px text-[10px] text-accent">
            缓存 {cachedCount}
          </span>
        )}
        {failedCount > 0 && (
          <span className="num rounded bg-down/12 px-1 py-px text-[10px] text-down">
            失败 {failedCount}
          </span>
        )}
        {regime && (
          <span className="truncate rounded border border-base-750 bg-base-950/60 px-1.5 py-px text-[10px] text-ink-lo">
            {regime}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[11px] text-ink-lo">{open ? '收起' : '展开'}</span>
      </button>

      {open && (
        <div className="divide-y divide-base-800/80 border-t border-base-750/80 px-2 py-1">
          {toolTrace.map((entry, idx) => {
            const rowOpen = expandedRows.has(idx);
            const argsHint = compactArgsHint(entry.args);
            const zhLabel = toolLabelOf(entry.toolName);
            return (
              <div key={`${entry.callId ?? entry.toolName}-${entry.round}-${idx}`} className="py-1.5">
                <button
                  type="button"
                  aria-expanded={rowOpen}
                  onClick={() => toggleRow(idx)}
                  className="flex w-full min-w-0 cursor-pointer items-start gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] transition hover:bg-base-850/70"
                >
                  {rowOpen ? (
                    <ChevronDown aria-hidden className="mt-0.5 h-3 w-3 shrink-0 text-ink-faint" />
                  ) : (
                    <ChevronRight aria-hidden className="mt-0.5 h-3 w-3 shrink-0 text-ink-faint" />
                  )}
                  <span className="num shrink-0 rounded bg-base-800 px-1 py-px font-mono text-[10px] text-ink-lo">
                    R{entry.round}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          'inline-block h-1.5 w-1.5 shrink-0 rounded-full',
                          entry.ok ? 'bg-up' : 'bg-down',
                        )}
                        aria-hidden
                      />
                      <span className="font-medium text-ink-hi">{zhLabel}</span>
                      <span className="font-mono text-[10.5px] text-ink-faint">{entry.toolName}</span>
                      {entry.cached && (
                        <Badge tone="accent" className="px-1 py-0 text-[9.5px]">
                          缓存
                        </Badge>
                      )}
                      {!entry.ok && (
                        <Badge tone="down" className="px-1 py-0 text-[9.5px]">
                          失败
                        </Badge>
                      )}
                      <span className="num ml-auto shrink-0 text-[10.5px] text-ink-faint">
                        {fmtLatencyMs(entry.durationMs)}
                      </span>
                    </div>
                    {!rowOpen && (
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-lo">
                        {argsHint ? `(${argsHint}) → ` : ''}
                        {entry.error ? `错误：${entry.error}` : compactPreview(entry.resultSummary)}
                      </div>
                    )}
                  </div>
                </button>

                {rowOpen && (
                  <div className="mt-1.5 space-y-1.5 pl-5 pr-1 text-[11px]">
                    <div>
                      <div className="mb-0.5 text-[10px] font-medium text-ink-faint">入参 (args)</div>
                      <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded border border-base-800 bg-base-950 px-2 py-1.5 font-mono text-[10.5px] leading-relaxed text-ink-mid">
                        {safeJson(entry.args ?? {}, 2)}
                      </pre>
                    </div>
                    {entry.error && (
                      <div className="rounded border border-down/35 bg-down/10 px-2 py-1 text-[11px] text-down">
                        {entry.error}
                      </div>
                    )}
                    <div>
                      <div className="mb-0.5 text-[10px] font-medium text-ink-faint">返回摘要</div>
                      <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded border border-base-800 bg-base-950 px-2 py-1.5 font-mono text-[10.5px] leading-relaxed text-ink-mid">
                        {entry.resultSummary || '（空）'}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  2. 轨迹 JSONL 导出下拉按钮                                                  */
/* -------------------------------------------------------------------------- */

const EXPORT_OPTIONS: ReadonlyArray<{
  format: AiNativeExportFormat;
  label: string;
  hint: string;
}> = [
  {
    format: 'openai_sft',
    label: 'OpenAI SFT (openai_sft)',
    hint: '标准多轮 messages + tool_calls 对话微调集',
  },
  {
    format: 'rl_reward',
    label: 'RL 奖励对齐 (rl_reward)',
    hint: '附成交净盈亏、R 倍数与 +4h/+12h 反事实 reward',
  },
];

export function AiNativeExportMenu({
  traderId,
  compact = false,
}: {
  traderId: number;
  compact?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [busyFormat, setBusyFormat] = useState<AiNativeExportFormat | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const notify = useEvents((s) => s.notify);

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const handleExport = async (format: AiNativeExportFormat) => {
    if (busyFormat !== null) return;
    setBusyFormat(format);
    setInlineError(null);
    setMenuOpen(false);
    try {
      const { blob, filename } = await api.exportAiNativeTrajectories(traderId, {
        format,
        limit: 1000,
      });
      triggerBlobDownload(blob, filename);
      notify({
        kind: 'ok',
        title: '轨迹导出成功',
        body: `已下载 ${filename}（${format}）`,
        traderId,
      });
    } catch (err) {
      const message = (err as Error).message || '导出轨迹失败';
      setInlineError(message);
      notify({
        kind: 'error',
        title: '导出轨迹失败',
        body: message,
        traderId,
      });
    } finally {
      setBusyFormat(null);
    }
  };

  const busy = busyFormat !== null;

  return (
    <div ref={containerRef} className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={busy}
        onClick={() => {
          setInlineError(null);
          setMenuOpen((v) => !v);
        }}
        title={inlineError ? `上次导出失败：${inlineError}` : '下载 AI 原生决策工具轨迹（NDJSON 微调数据集）'}
        className={cn(
          'inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[7px] border px-1.5 text-xs transition',
          inlineError
            ? 'border-down/40 bg-down/10 text-down hover:bg-down/15'
            : "border-base-700/90 bg-base-850/80 text-ink-mid hover:border-base-600 hover:bg-base-800 hover:text-ink-hi [[data-skin='light']_&]:text-ink-mid [[data-skin='light']_&]:hover:text-ink-strong",
          busy && 'cursor-wait opacity-70',
        )}
      >
        {busy ? (
          <LoaderCircle aria-hidden className="h-3 w-3 shrink-0 animate-spin" />
        ) : (
          <Download aria-hidden className="h-3 w-3 shrink-0" />
        )}
        <span>{compact ? '导出 JSONL' : '导出轨迹 (JSONL)'}</span>
        <ChevronDown aria-hidden className="h-3 w-3 shrink-0 opacity-70" />
      </button>

      {menuOpen && (
        <div
          role="menu"
          className="absolute right-0 top-full z-40 mt-1.5 w-64 overflow-hidden rounded-lg border border-base-700 bg-base-900 p-1 shadow-pop"
        >
          <div className="px-2 py-1 text-[10.5px] font-medium text-ink-faint">
            导出轨迹 (JSONL · 最近 1000 条)
          </div>
          {EXPORT_OPTIONS.map((opt) => (
            <button
              key={opt.format}
              type="button"
              role="menuitem"
              onClick={() => void handleExport(opt.format)}
              className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition hover:bg-base-850"
            >
              <span className="text-xs font-medium text-ink-hi">{opt.label}</span>
              <span className="text-[10.5px] leading-snug text-ink-lo">{opt.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  3. 策略手册面板（审阅 / 启停 / 版本历史 / 一键回滚）                         */
/* -------------------------------------------------------------------------- */

type RuleFilter = 'all' | AiNativePlaybookRuleStatus;

function weightBarColor(weight: number): string {
  if (weight >= 0.75) return 'bg-up';
  if (weight >= 0.4) return 'bg-warn';
  return 'bg-down';
}

export function AiNativePlaybookPanel({
  traderId,
  externalData,
  onMutated,
  fillHeight = false,
}: {
  traderId: number;
  externalData?: AiNativePlaybookResponse | null;
  onMutated?: () => void;
  fillHeight?: boolean;
}) {
  const [filter, setFilter] = useState<RuleFilter>('all');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyRuleKey, setBusyRuleKey] = useState<string | null>(null);
  const [openHistoryKeys, setOpenHistoryKeys] = useState<Set<string>>(() => new Set());
  const [revisionsByKey, setRevisionsByKey] = useState<Record<string, AiNativePlaybookRevision[]>>({});
  const [loadingRevKey, setLoadingRevKey] = useState<string | null>(null);
  const [revErrorByKey, setRevErrorByKey] = useState<Record<string, string>>({});
  const [confirmRollback, setConfirmRollback] = useState<{ ruleKey: string; version: number } | null>(null);
  const [localRules, setLocalRules] = useState<AiNativePlaybookRule[] | null>(null);
  const notify = useEvents((s) => s.notify);

  const internalQuery = usePolled(
    async (signal) => {
      try {
        return await api.aiNativePlaybook(traderId, signal);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return { rules: [], maxActiveRules: 12, minSampleCount: 5, maxCounterexamples: 3 };
        }
        throw err;
      }
    },
    {
      intervalMs: 60_000,
      enabled: externalData === undefined,
      deps: [traderId],
    },
  );

  useEffect(() => {
    setLocalRules(null);
    setOpenHistoryKeys(new Set());
    setRevisionsByKey({});
    setRevErrorByKey({});
    setConfirmRollback(null);
    setActionError(null);
  }, [traderId]);

  const data = externalData !== undefined ? externalData : internalQuery.data;
  const rules = useMemo(() => localRules ?? data?.rules ?? [], [localRules, data?.rules]);

  useEffect(() => {
    if (data?.rules) setLocalRules(null);
  }, [data]);

  const counts = useMemo(() => {
    const c = { all: rules.length, active: 0, disabled: 0, retired: 0 };
    for (const r of rules) c[r.status] += 1;
    return c;
  }, [rules]);

  const shown = useMemo(
    () => (filter === 'all' ? rules : rules.filter((r) => r.status === filter)),
    [rules, filter],
  );

  const loadRevisions = useCallback(
    async (ruleKey: string) => {
      setLoadingRevKey(ruleKey);
      setRevErrorByKey((prev) => {
        const next = { ...prev };
        delete next[ruleKey];
        return next;
      });
      try {
        const res = await api.aiNativePlaybookRevisions(traderId, ruleKey);
        setRevisionsByKey((prev) => ({ ...prev, [ruleKey]: res.revisions }));
      } catch (err) {
        setRevErrorByKey((prev) => ({
          ...prev,
          [ruleKey]: (err as Error).message || '修订记录读取失败',
        }));
      } finally {
        setLoadingRevKey((cur) => (cur === ruleKey ? null : cur));
      }
    },
    [traderId],
  );

  const toggleHistory = (ruleKey: string) => {
    setConfirmRollback(null);
    setOpenHistoryKeys((prev) => {
      const next = new Set(prev);
      if (next.has(ruleKey)) {
        next.delete(ruleKey);
      } else {
        next.add(ruleKey);
        if (!revisionsByKey[ruleKey]) void loadRevisions(ruleKey);
      }
      return next;
    });
  };

  const replaceRule = (updated: AiNativePlaybookRule) => {
    setLocalRules((prev) => {
      const base = prev ?? data?.rules ?? [];
      return base.map((item) => (item.ruleKey === updated.ruleKey ? updated : item));
    });
    if (externalData === undefined) internalQuery.reload();
    onMutated?.();
  };

  const handleToggleStatus = async (rule: AiNativePlaybookRule) => {
    if (busyRuleKey !== null) return;
    const nextStatus: AiNativePlaybookRuleStatus = rule.status === 'active' ? 'disabled' : 'active';
    setBusyRuleKey(rule.ruleKey);
    setActionError(null);
    try {
      const res = await api.updateAiNativePlaybookRule(traderId, rule.ruleKey, {
        status: nextStatus,
        reason: nextStatus === 'disabled' ? '操作员手动停用' : '操作员手动启用',
      });
      replaceRule(res.rule);
      if (openHistoryKeys.has(rule.ruleKey)) void loadRevisions(rule.ruleKey);
      notify({
        kind: 'ok',
        title: nextStatus === 'active' ? '已启用策略原则' : '已停用策略原则',
        body: `${rule.title} (${rule.ruleKey})`,
        traderId,
      });
    } catch (err) {
      const msg = (err as Error).message || '状态更新失败';
      setActionError(msg);
    } finally {
      setBusyRuleKey(null);
    }
  };

  const handleRollback = async (ruleKey: string, version: number) => {
    if (busyRuleKey !== null) return;
    setBusyRuleKey(ruleKey);
    setActionError(null);
    try {
      const res = await api.rollbackAiNativePlaybookRule(traderId, ruleKey, {
        version,
        reason: `操作员一键回滚至 v${version}`,
      });
      replaceRule(res.rule);
      setConfirmRollback(null);
      void loadRevisions(ruleKey);
      notify({
        kind: 'ok',
        title: '策略原则已回滚',
        body: `${res.rule.title} 已回滚至 v${version}（当前 v${res.rule.version}）`,
        traderId,
      });
    } catch (err) {
      setActionError((err as Error).message || '回滚失败');
    } finally {
      setBusyRuleKey(null);
    }
  };

  const maxActive = data?.maxActiveRules ?? 12;
  const minSamples = data?.minSampleCount ?? 5;
  const maxCounter = data?.maxCounterexamples ?? 3;

  return (
    <Panel
      padded={false}
      className={cn('flex min-h-0 flex-col', fillHeight && 'h-full')}
      bodyClassName="flex min-h-0 flex-1 flex-col p-0"
      title={
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <BookOpen aria-hidden className="h-3.5 w-3.5 shrink-0 text-violet-300 [[data-skin='light']_&]:text-violet-700" />
          <span className="truncate">策略手册</span>
          <span className="num rounded bg-base-800 px-1.5 py-px text-[10.5px] font-medium text-ink-mid">
            {counts.active}/{maxActive}
          </span>
        </span>
      }
      actions={
        <span className="flex items-center gap-1">
          <AiNativeExportMenu traderId={traderId} compact />
          <button
            type="button"
            onClick={() => {
              if (externalData === undefined) internalQuery.reload();
              onMutated?.();
            }}
            aria-label="刷新策略手册"
            title="刷新策略手册"
            className="btn-icon inline-flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-[7px] text-ink-lo transition hover:bg-base-800/80 hover:text-ink-hi"
          >
            <RefreshCw aria-hidden className={cn('h-3.5 w-3.5', internalQuery.loading && 'animate-spin')} />
          </button>
        </span>
      }
    >
      {/* 门槛提示 + 状态筛选条 */}
      <div className="shrink-0 space-y-2 border-b border-base-800 bg-base-950/40 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-ink-faint">
          <span>
            门槛：≥{minSamples} 笔样本入库 · {maxCounter} 次反例自动退休
          </span>
          <span className="num">反例衰减 1/(1+k)</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: 'all', label: `全部 ${counts.all}` },
              { id: 'active', label: `生效 ${counts.active}` },
              { id: 'disabled', label: `停用 ${counts.disabled}` },
              { id: 'retired', label: `退休 ${counts.retired}` },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setFilter(item.id)}
              className={cn(
                'num cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition',
                filter === item.id
                  ? 'bg-accent/15 text-accent'
                  : 'bg-base-850/80 text-ink-lo hover:bg-base-800 hover:text-ink-hi',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div
        className={cn(
          'min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 text-xs',
          'max-h-[max(260px,calc(100dvh-16rem))] xl:max-h-none',
        )}
      >
        {actionError && <ErrorNote>{actionError}</ErrorNote>}
        {externalData === undefined && internalQuery.error && (
          <ErrorNote>策略手册读取失败：{internalQuery.error}</ErrorNote>
        )}

        {externalData === undefined && internalQuery.loading && !data ? (
          <Spinner3 label="正在加载策略手册" />
        ) : shown.length === 0 ? (
          <Empty
            message={rules.length === 0 ? '尚未沉淀策略原则。' : '当前筛选下没有策略原则。'}
            hint={
              rules.length === 0
                ? `每累计 10 笔平仓（或满 72 小时）将自动触发低频统计反思，达到 ${minSamples} 笔样本后沉淀为可审阅原则。`
                : '可切换上方状态标签查看其他原则。'
            }
          />
        ) : (
          shown.map((rule) => {
            const meta = PLAYBOOK_RULE_STATUS_META[rule.status];
            const weightPct = clamp(Math.round((rule.effectiveWeight ?? 0) * 100), 0, 100);
            const historyOpen = openHistoryKeys.has(rule.ruleKey);
            const revisions = revisionsByKey[rule.ruleKey];
            const loadingRev = loadingRevKey === rule.ruleKey;
            const revError = revErrorByKey[rule.ruleKey];
            const isBusy = busyRuleKey === rule.ruleKey;

            return (
              <article
                key={rule.ruleKey}
                className={cn(
                  'rounded-lg border bg-base-850/75 p-2.5 transition',
                  rule.status === 'active'
                    ? 'border-base-700'
                    : 'border-base-750/80 opacity-80',
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={meta.tone} className="text-[10px]">
                        {meta.label}
                      </Badge>
                      <span className="truncate font-semibold text-ink-strong">{rule.title}</span>
                      <span className="num rounded bg-base-900 px-1 py-px font-mono text-[10px] text-ink-lo">
                        v{rule.version}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-ink-faint">
                      {rule.ruleKey} · 更新于 {timeAgo(rule.updatedAt)}
                    </div>
                  </div>

                  <Button
                    size="sm"
                    variant="ghost"
                    busy={isBusy}
                    onClick={() => void handleToggleStatus(rule)}
                    title={rule.status === 'active' ? '停用该原则（不再注入开局简报）' : '重新启用该原则'}
                    className="h-6 px-2 text-[11px]"
                  >
                    <Power aria-hidden className="h-3 w-3" />
                    {rule.status === 'active' ? '停用' : '启用'}
                  </Button>
                </div>

                {/* 样本数 / 反例数 / 有效权重条 */}
                <div className="num mt-2 flex items-center gap-2 text-[11px]">
                  <span className="text-ink-lo">
                    样本 <strong className="font-medium text-ink-hi">{rule.sampleCount}</strong>
                  </span>
                  <span className="text-ink-lo">
                    反例{' '}
                    <strong
                      className={cn(
                        'font-medium',
                        rule.counterexamples >= maxCounter
                          ? 'text-down'
                          : rule.counterexamples > 0
                            ? 'text-warn'
                            : 'text-ink-hi',
                      )}
                    >
                      {rule.counterexamples}
                    </strong>
                  </span>
                  <div
                    className="ml-auto flex items-center gap-1.5"
                    title={`有效权重 ${rule.effectiveWeight.toFixed(2)}（1 / (1 + ${rule.counterexamples})）`}
                  >
                    <span className="text-[10.5px] text-ink-faint">权重 {weightPct}%</span>
                    <div className="h-1.5 w-16 overflow-hidden rounded-full bg-base-950">
                      <div
                        className={cn('h-full rounded-full transition-all', weightBarColor(rule.effectiveWeight))}
                        style={{ width: `${Math.max(weightPct, 6)}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="mt-2 space-y-1 rounded-md border border-base-800/80 bg-base-900/60 px-2 py-1.5 text-[11.5px] leading-relaxed">
                  <div>
                    <span className="font-medium text-ink-lo">条件：</span>
                    <span className="break-words text-ink-mid">{rule.conditionText}</span>
                  </div>
                  <div>
                    <span className="font-medium text-ink-lo">原则：</span>
                    <span className="break-words text-ink-hi">{rule.guidanceText}</span>
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
                  <div className="flex flex-wrap items-center gap-1 text-ink-faint">
                    {rule.evidenceTradeIds.length > 0 ? (
                      <>
                        <span>证据成交</span>
                        {rule.evidenceTradeIds.slice(0, 6).map((tid) => (
                          <span
                            key={tid}
                            className="num rounded bg-base-900 px-1 py-px font-mono text-[10px] text-ink-mid"
                          >
                            #{tid}
                          </span>
                        ))}
                        {rule.evidenceTradeIds.length > 6 && (
                          <span className="num text-ink-faint">+{rule.evidenceTradeIds.length - 6}</span>
                        )}
                      </>
                    ) : (
                      <span>无关联成交 ID</span>
                    )}
                  </div>

                  <button
                    type="button"
                    aria-expanded={historyOpen}
                    onClick={() => toggleHistory(rule.ruleKey)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent/10"
                  >
                    <History aria-hidden className="h-3 w-3" />
                    <span>{historyOpen ? '收起历史' : '版本历史'}</span>
                  </button>
                </div>

                {historyOpen && (
                  <div className="mt-2 space-y-1.5 border-t border-base-750/80 pt-2">
                    {loadingRev ? (
                      <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                        <LoaderCircle aria-hidden className="h-3 w-3 animate-spin" />
                        正在加载修订历史…
                      </div>
                    ) : revError ? (
                      <div className="flex items-center justify-between gap-2 rounded border border-down/35 bg-down/10 px-2 py-1 text-[11px] text-down">
                        <span className="truncate">{revError}</span>
                        <button
                          type="button"
                          onClick={() => void loadRevisions(rule.ruleKey)}
                          className="shrink-0 font-medium underline"
                        >
                          重试
                        </button>
                      </div>
                    ) : !revisions || revisions.length === 0 ? (
                      <div className="text-[11px] text-ink-faint">暂无历史版本快照。</div>
                    ) : (
                      revisions.map((rev) => {
                        const isCurrent = rev.version === rule.version;
                        const isConfirming =
                          confirmRollback?.ruleKey === rule.ruleKey &&
                          confirmRollback.version === rev.version;
                        const revMeta = PLAYBOOK_RULE_STATUS_META[rev.status];
                        return (
                          <div
                            key={`${rev.ruleKey}-v${rev.version}-${rev.id}`}
                            className="rounded border border-base-800 bg-base-950/60 px-2 py-1.5 text-[11px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="num font-mono font-semibold text-ink-hi">v{rev.version}</span>
                                <Badge tone={revMeta.tone} className="px-1 py-0 text-[9.5px]">
                                  {revMeta.label}
                                </Badge>
                                <span className="num text-[10px] text-ink-faint">
                                  {fmtDateTime(rev.createdAt)}
                                </span>
                              </div>
                              {isCurrent ? (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-up">
                                  <Check aria-hidden className="h-3 w-3" />
                                  当前
                                </span>
                              ) : isConfirming ? (
                                <span className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleRollback(rule.ruleKey, rev.version)}
                                    className="cursor-pointer rounded bg-warn/20 px-1.5 py-0.5 text-[10px] font-semibold text-warn hover:bg-warn/30"
                                  >
                                    确认回滚
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRollback(null)}
                                    className="cursor-pointer rounded px-1 py-0.5 text-[10px] text-ink-lo hover:text-ink-hi"
                                  >
                                    取消
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setConfirmRollback({ ruleKey: rule.ruleKey, version: rev.version })}
                                  className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-accent hover:bg-accent/10"
                                >
                                  <RotateCcw aria-hidden className="h-2.5 w-2.5" />
                                  回滚
                                </button>
                              )}
                            </div>
                            {rev.changeNote && (
                              <div className="mt-0.5 text-[10.5px] text-ink-mid">{rev.changeNote}</div>
                            )}
                            <div className="mt-0.5 truncate text-[10px] text-ink-faint" title={rev.guidanceText}>
                              样本 {rev.sampleCount} · 反例 {rev.counterexamples} · {rev.guidanceText}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/*  4. 按策略剧本归因表（TradeQualityPanel 内嵌）                                */
/* -------------------------------------------------------------------------- */

export function PlaybookAttributionTable({ rows }: { rows: readonly TradeQualityPlaybookRow[] }) {
  if (rows.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-lg border border-base-750 bg-base-900/60">
      <div className="flex items-center justify-between border-b border-base-800 px-3 py-1.5">
        <span className="inline-flex items-center gap-1.5 font-semibold text-ink-hi">
          <Sparkles aria-hidden className="h-3.5 w-3.5 text-violet-300 [[data-skin='light']_&]:text-violet-700" />
          按策略剧本归因
        </span>
        <span className="num text-[11px] text-ink-faint">{rows.length} 类剧本</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-base-800 text-[11px] text-ink-lo">
              <th className="px-3 py-1.5 font-medium">策略剧本</th>
              <th className="px-2 py-1.5 text-right font-medium">笔数</th>
              <th className="px-2 py-1.5 text-right font-medium">胜 / 负</th>
              <th className="px-2 py-1.5 text-right font-medium">胜率</th>
              <th className="px-2 py-1.5 text-right font-medium">笔均</th>
              <th className="px-2 py-1.5 text-right font-medium">盈利因子</th>
              <th className="px-2 py-1.5 text-right font-medium">手续费</th>
              <th className="px-3 py-1.5 text-right font-medium">净盈亏</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-base-800/70">
            {rows.map((row) => {
              const displayLabel = formatPlaybookLabel(row.playbook) ?? (row.label || row.playbook);
              const losses = Math.max(0, row.trades - row.wins);
              return (
                <tr key={row.playbook} className="hover:bg-base-850/60">
                  <td className="px-3 py-1.5 font-medium text-ink-hi">
                    <span className="inline-flex items-center gap-1.5">
                      <span>{displayLabel}</span>
                      <span className="font-mono text-[10px] text-ink-faint">{row.playbook}</span>
                    </span>
                  </td>
                  <td className="num px-2 py-1.5 text-right text-ink-mid">{row.trades}</td>
                  <td className="num px-2 py-1.5 text-right text-ink-mid">
                    <span className="text-up">{row.wins}</span>
                    <span className="mx-0.5 text-ink-faint">/</span>
                    <span className={losses > 0 ? 'text-down' : 'text-ink-lo'}>{losses}</span>
                  </td>
                  <td className="num px-2 py-1.5 text-right text-ink-mid">
                    {formatPlaybookWinRate(row.winRate, row.wins, row.trades)}
                  </td>
                  <td className={cn('num px-2 py-1.5 text-right', pnlColor(row.avgPnl))}>
                    {fmtUsdSigned(row.avgPnl, 2)}
                  </td>
                  <td className="num px-2 py-1.5 text-right text-ink-mid">
                    {row.trades > 0 ? fmtProfitFactor(row.profitFactor) : '—'}
                  </td>
                  <td className="num px-2 py-1.5 text-right text-ink-lo">{fmtUsd(row.fees, 2)}</td>
                  <td className={cn('num px-3 py-1.5 text-right font-semibold', pnlColor(row.netPnl))}>
                    {fmtUsdSigned(row.netPnl, 2)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  5. 放弃机会反事实（TradeQualityPanel 内嵌，仅 ai_native）                    */
/* -------------------------------------------------------------------------- */

function skippedDeltaClass(delta: number | null): string {
  if (delta === null || !Number.isFinite(delta)) return 'text-ink-faint';
  if (delta >= 1.5) return 'text-down';
  if (delta <= -1.5) return 'text-up';
  return 'text-ink-mid';
}

export function AiNativeSkippedOutcomesSection({
  traderId,
  refreshToken = 0,
  onSelectSymbol,
}: {
  traderId: number;
  refreshToken?: number;
  onSelectSymbol?: (symbol: string) => void;
}) {
  const [data, setData] = useState<AiNativeSkippedOutcomesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    api
      .aiNativeSkippedOutcomes(traderId, { limit: 50, offset: 0, signal: ac.signal })
      .then((res) => {
        if (!ac.signal.aborted) setData(res);
      })
      .catch((err) => {
        if (ac.signal.aborted || (err as { name?: string }).name === 'AbortError') return;
        if (err instanceof ApiError && err.status === 404) {
          setData({
            items: [],
            total: 0,
            summary: {
              total: 0,
              evaluated4h: 0,
              evaluated12h: 0,
              evaluated24h: 0,
              dodgedLoss: 0,
              missedWinner: 0,
              neutral: 0,
              pending: 0,
            },
          });
          return;
        }
        setError((err as Error).message || '放弃机会反事实读取失败');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [traderId, refreshToken]);

  if (loading && !data) {
    return (
      <div className="rounded-lg border border-base-750 bg-base-900/60 p-3">
        <Spinner3 label="正在加载放弃机会反事实" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-lg border border-base-750 bg-base-900/60 p-3">
        <ErrorNote>{error}</ErrorNote>
      </div>
    );
  }

  if (!data) return null;
  const { summary, items } = data;

  return (
    <div className="overflow-hidden rounded-lg border border-base-750 bg-base-900/60">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-base-800 px-3 py-1.5">
        <span className="inline-flex items-center gap-1.5 font-semibold text-ink-hi">
          <Wrench aria-hidden className="h-3.5 w-3.5 text-violet-300 [[data-skin='light']_&]:text-violet-700" />
          放弃机会反事实
        </span>
        <span className="num text-[11px] text-ink-lo">
          共 {summary.total} 条 · 已回填 4h {summary.evaluated4h} / 12h {summary.evaluated12h} / 24h {summary.evaluated24h}
        </span>
      </div>

      {/* 4 格摘要卡：躲坑 / 踏空 / 中性 / 待回验 */}
      <div className="grid grid-cols-2 gap-2 border-b border-base-800/80 bg-base-950/40 p-2.5 sm:grid-cols-4">
        <div className="rounded-md border border-base-750 bg-base-900/75 px-2.5 py-1.5">
          <div className="text-[10.5px] text-ink-lo">躲坑</div>
          <div className="num text-base font-semibold text-up">{summary.dodgedLoss}</div>
        </div>
        <div className="rounded-md border border-base-750 bg-base-900/75 px-2.5 py-1.5">
          <div className="text-[10.5px] text-ink-lo">踏空</div>
          <div className="num text-base font-semibold text-down">{summary.missedWinner}</div>
        </div>
        <div className="rounded-md border border-base-750 bg-base-900/75 px-2.5 py-1.5">
          <div className="text-[10.5px] text-ink-lo">中性</div>
          <div className="num text-base font-semibold text-ink-mid">{summary.neutral}</div>
        </div>
        <div className="rounded-md border border-base-750 bg-base-900/75 px-2.5 py-1.5">
          <div className="text-[10.5px] text-ink-lo">待回验</div>
          <div className="num text-base font-semibold text-accent">{summary.pending}</div>
        </div>
      </div>

      {error && (
        <div className="p-2.5">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}

      {items.length === 0 ? (
        <div className="px-3 py-4 text-center text-ink-lo">
          <span>暂无重点考察后放弃的标的记录（模型在每轮结束标注后自动回填 +4h / +12h / +24h 走势）。</span>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-base-800 text-[11px] text-ink-lo">
                <th className="px-3 py-1.5 font-medium">时间</th>
                <th className="px-2 py-1.5 font-medium">标的 / 剧本</th>
                <th className="px-2 py-1.5 text-right font-medium">当时现价</th>
                <th className="px-2 py-1.5 text-right font-medium">+4h</th>
                <th className="px-2 py-1.5 text-right font-medium">+12h</th>
                <th className="px-2 py-1.5 text-right font-medium">+24h</th>
                <th className="px-2 py-1.5 font-medium">放弃理由</th>
                <th className="px-3 py-1.5 text-right font-medium">判定</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-base-800/70">
              {items.map((item) => {
                const verdictKey = item.verdict ?? 'pending';
                const vm = SKIPPED_VERDICT_META[verdictKey];
                const pb = formatPlaybookLabel(item.playbook);
                return (
                  <tr key={item.id} className="hover:bg-base-850/60" title={item.reason}>
                    <td className="num whitespace-nowrap px-3 py-1.5 text-ink-lo">
                      {fmtTime(item.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5">
                      <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                        <SideBadge side={item.intendedSide} />
                        {onSelectSymbol ? (
                          <button
                            type="button"
                            onClick={() => onSelectSymbol(item.symbol)}
                            className="cursor-pointer hover:text-accent hover:underline"
                          >
                            {item.symbol}
                          </button>
                        ) : (
                          item.symbol
                        )}
                        {pb && (
                          <span className="rounded border border-violet-400/35 bg-violet-500/12 px-1 py-px text-[10px] text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:text-violet-800">
                            {pb}
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="num whitespace-nowrap px-2 py-1.5 text-right text-ink-mid">
                      {fmtPriceUsd(item.refPrice)}
                    </td>
                    <td className={cn('num whitespace-nowrap px-2 py-1.5 text-right', skippedDeltaClass(item.delta4hPct))}>
                      {fmtPercent(item.delta4hPct, 2)}
                    </td>
                    <td className={cn('num whitespace-nowrap px-2 py-1.5 text-right', skippedDeltaClass(item.delta12hPct))}>
                      {fmtPercent(item.delta12hPct, 2)}
                    </td>
                    <td className={cn('num whitespace-nowrap px-2 py-1.5 text-right', skippedDeltaClass(item.delta24hPct))}>
                      {fmtPercent(item.delta24hPct, 2)}
                    </td>
                    <td className="max-w-[220px] truncate px-2 py-1.5 text-ink-lo" title={item.reason}>
                      {item.reason || '—'}
                    </td>
                    <td className="whitespace-nowrap px-3 py-1.5 text-right">
                      <Badge tone={vm.tone}>{vm.label}</Badge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
