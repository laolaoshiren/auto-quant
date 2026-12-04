/**
 * 单轮决策完整审计详情页（16:9 宽屏双栏工作台版式）。
 *
 * - 顶栏一字排开周期元信息与诊断胶囊（延迟 / Token / 缓存 / 候选数）；
 * - 主体 12 列双栏：左 7 列 2×2 卡片网格展示全部决策 + 候选交易对，
 *   右 5 列聚合思维链、中文步骤执行日志与「用户提示词 / 系统提示词 / 原始响应」三合一选项卡。
 */
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ChevronLeft, TriangleAlert } from 'lucide-react';
import {
  calculateTokenCost,
  fmtTokenCostUsd,
  formatCycleCostTooltip,
  type Decision,
  type DecisionRecord,
  type ExecutionLogEntry,
  type TokenPricingPerMillion,
} from '@aq/shared';
import { api } from '../lib/api';
import { useCopy, useDocumentTitle, usePolled } from '../lib/hooks';
import { Badge, CopyButton, ErrorNote, Panel, SegmentedControl, Spinner3, cn } from '../components/ui';
import {
  ActionBadge,
  RejectedBanner,
  STATUS_LABELS,
  STATUS_TONE,
  actionLabel,
} from '../components/DecisionAudit';
import { CoinIcon } from '../components/CoinIcon';
import {
  FIGURE_PILL_STYLE,
  FIGURE_TITLE,
  figureParts,
  resolveFigureContext,
} from '../lib/decisionFigures';
import {
  ManagedStageActionBar,
  isManagedTrajectoryEntry,
  resolveManagedStageChips,
} from '../components/PowerlineTrajectory';
import { fmtDateTime, fmtInt, fmtLatency, fmtUsd } from '../lib/format';
import { plainText } from '../lib/plainText';
import { humanizeToolNames } from '../lib/toolLabels';
import { mergeAdjustmentNotes, resolveEmptyDecisionDisplay } from './decisionZeroState';
import { zeroDecisionCopy } from './decisionZeroStateCopy';

const MAX_CANDIDATE_CHIPS = 48;

export function DecisionDetailPage() {
  const params = useParams();
  const traderId = Number(params.id);
  const recordId = Number(params.recordId);

  const query = usePolled((signal) => api.traderDecision(traderId, recordId, signal), {
    enabled: Number.isFinite(traderId) && Number.isFinite(recordId),
    deps: [traderId, recordId],
  });
  const billingQuery = usePolled((signal) => api.traderTokenBilling(traderId, signal), {
    enabled: Number.isFinite(traderId),
    deps: [traderId],
  });

  useDocumentTitle(`决策 #${params.recordId}`);

  if (query.loading && !query.data) return <Spinner3 label="正在加载决策记录" />;
  if (query.error) return <ErrorNote>{query.error}</ErrorNote>;
  if (!query.data) return <ErrorNote>未找到决策记录。</ErrorNote>;

  return (
    <div className="page-pad">
      <DecisionAuditView
        record={query.data}
        traderId={traderId}
        pricing={billingQuery.data?.pricing ?? null}
      />
    </div>
  );
}

function actionBorderClass(action: Decision['action']): string {
  switch (action) {
    case 'open_long':
      return 'border-l-up';
    case 'open_short':
      return 'border-l-down';
    case 'close_long':
    case 'close_short':
      return 'border-l-warn';
    case 'hold':
      return 'border-l-accent';
    case 'wait':
      return 'border-l-accent-hi/60';
    case 'skip':
      return 'border-l-base-600';
    default:
      return 'border-l-accent/80';
  }
}

const HIGHLIGHT_RE =
  /([+-]\d+(?:\.\d+)?%|\b\d{2,3}\s*分(?!钟)|(?:\d+(?:\.\d+)?×ATR)|(?:ATR15m\s*\d+(?:\.\d+)?%)|(?:净?RR\s*[≈<>≤≥]=?\s*\d+(?:\.\d+)?(?::\d+(?:\.\d+)?)?))/g;

function HighlightedProse({ text }: { text: string }) {
  const parts = plainText(text).split(HIGHLIGHT_RE);
  return (
    <p className="mt-2.5 whitespace-pre-wrap break-words text-[12.5px] leading-[1.66] text-ink-mid">
      {parts.map((p, i) => {
        if (!p) return null;
        if (/^\+\d+(?:\.\d+)?%$/.test(p)) return <span key={i} className="num font-medium text-up">{p}</span>;
        if (/^-\d+(?:\.\d+)?%$/.test(p)) return <span key={i} className="num font-medium text-down">{p}</span>;
        if (/^\d{2,3}\s*分$/.test(p)) {
          const score = Number.parseInt(p, 10);
          return (
            <span
              key={i}
              className={cn(
                'num mx-0.5 inline-block rounded border px-1 py-px text-[11px] font-semibold',
                score >= 75
                  ? 'border-up/35 bg-up/12 text-up'
                  : score >= 65
                    ? 'border-warn/35 bg-warn/12 text-warn'
                    : 'border-base-700 bg-base-800 text-ink-hi',
              )}
            >
              {p}
            </span>
          );
        }
        if (/×ATR$|^ATR15m|^净?RR/.test(p)) {
          return <span key={i} className="num font-semibold text-ink-strong">{p}</span>;
        }
        return <span key={i}>{p}</span>;
      })}
    </p>
  );
}

/**
 * 兼容被 JSON 二次转义的字面量换行（`\r\n` / `\n` / `\t`），还原为真实换行。
 */
function unescapeReasoningText(text: string): string {
  if (!text) return '';
  if (!text.includes('\\n') && !text.includes('\\r') && !text.includes('\\t')) return text;
  return text.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '  ');
}

type RawTab = 'user' | 'system' | 'raw';

function RawMaterialTabs({ record }: { record: DecisionRecord }) {
  const [tab, setTab] = useState<RawTab>('user');
  const { copy, copied } = useCopy();

  const contentMap: Record<RawTab, { label: string; text: string }> = {
    user: { label: '用户提示词', text: record.userPrompt ?? '' },
    system: { label: '系统提示词', text: record.systemPrompt ?? '' },
    raw: { label: '原始模型响应', text: record.rawResponse ?? '' },
  };

  const active = contentMap[tab];
  const lines = active.text ? active.text.split('\n').length : 0;

  return (
    <Panel
      padded={false}
      bodyClassName="p-0"
      title={
        <SegmentedControl
          size="xs"
          value={tab}
          onChange={setTab}
          options={(['user', 'system', 'raw'] as const).map((id) => ({
            value: id,
            label: contentMap[id].label,
          }))}
        />
      }
      actions={
        <div className="flex flex-wrap items-center gap-2 whitespace-nowrap">
          <span className="num shrink-0 text-[11px] text-ink-faint">
            {fmtInt(active.text.length)} 字 · {fmtInt(lines)} 行
          </span>
          {active.text && (
            <CopyButton copied={copied} onCopy={() => void copy(active.text)} />
          )}
        </div>
      }
    >
      {active.text.trim() ? (
        <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words bg-base-950 px-3.5 py-3 font-mono text-xs leading-relaxed text-ink-mid">
          {active.text}
        </pre>
      ) : (
        <p className="bg-base-950/60 px-3.5 py-4 text-xs text-ink-faint">该项暂无持久化内容。</p>
      )}
    </Panel>
  );
}

function CompactExecutionLog({ log }: { log: ExecutionLogEntry[] }) {
  const visibleLog = log.filter(
    (entry) =>
      !isManagedTrajectoryEntry(entry) ||
      resolveManagedStageChips(entry, { includeFinalizeSummary: true }).length > 0,
  );
  if (visibleLog.length === 0) {
    return <p className="text-xs text-ink-faint">本轮无执行记录。</p>;
  }
  return (
    <ul className="space-y-2">
      {visibleLog.map((entry, idx) => {
        const cleaned = plainText(humanizeToolNames(entry.detail ?? ''));
        if (isManagedTrajectoryEntry(entry)) {
          const chips = resolveManagedStageChips(entry, { includeFinalizeSummary: true });
          if (chips.length === 0) return null;
          return (
            <li key={idx}>
              <ManagedStageActionBar chips={chips} />
            </li>
          );
        }
        return (
          <li
            key={idx}
            className="flex flex-wrap items-start gap-2 rounded-lg border border-base-700 bg-base-850/75 px-3 py-2 text-xs"
          >
            <Badge tone={STATUS_TONE[entry.status] ?? 'muted'} className="shrink-0">
              {STATUS_LABELS[entry.status] ?? entry.status}
            </Badge>
            {entry.symbol && entry.symbol !== '-' && (
              <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-ink-strong">
                <CoinIcon symbol={entry.symbol} className="h-4 w-4 text-[9px]" />
                {actionLabel(entry.action)} {entry.symbol}
              </span>
            )}
            {cleaned && <span className="min-w-0 flex-1 break-words text-ink-mid">{cleaned}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function pairExecutionOutcomes(
  decisions: ReadonlyArray<Decision>,
  log: ReadonlyArray<ExecutionLogEntry>,
): Array<ExecutionLogEntry | null> {
  const queue = new Map<string, ExecutionLogEntry[]>();
  for (const entry of log) {
    if (!entry || entry.status === 'data') continue;
    const key = `${entry.action}\u0000${entry.symbol}`;
    const bucket = queue.get(key);
    if (bucket) bucket.push(entry);
    else queue.set(key, [entry]);
  }
  return decisions.map((decision) => {
    const bucket = queue.get(`${decision.action}\u0000${decision.symbol}`);
    return bucket?.shift() ?? null;
  });
}

function normalizeConfidencePct(confidence: number | null | undefined): number | null {
  if (confidence == null || !Number.isFinite(confidence)) return null;
  return confidence > 0 && confidence <= 1 ? Math.round(confidence * 100) : Math.round(confidence);
}

/** 单条周期的 16:9 宽屏完整审计视图。 */
export function DecisionAuditView({
  record,
  traderId,
  pricing = null,
}: {
  record: DecisionRecord;
  traderId: number;
  pricing?: TokenPricingPerMillion | null;
}) {
  const executionLog = record.executionLog ?? [];
  const decisions = record.decisions ?? [];
  const candidates = record.candidateSymbols ?? [];
  const cotTrace = unescapeReasoningText(record.cotTrace ?? '');
  const matchedOutcomes = pairExecutionOutcomes(decisions, executionLog);
  const rejected = executionLog.filter((entry) => entry.status === 'rejected');
  const failed = executionLog.filter((entry) => entry.status === 'failed');
  const executed = executionLog.filter((entry) => entry.status === 'ok');

  const emptyDisplay = resolveEmptyDecisionDisplay(record);
  const isFailure = emptyDisplay.isFailure;

  const cachePct =
    record.cachedTokens != null && record.promptTokens != null && record.promptTokens > 0
      ? Math.round((record.cachedTokens / record.promptTokens) * 100)
      : null;
  const cycleCost =
    pricing && (record.promptTokens != null || record.completionTokens != null)
      ? calculateTokenCost(
          {
            promptTokens: record.promptTokens,
            completionTokens: record.completionTokens,
            cachedTokens: record.cachedTokens,
            reasoningTokens: record.reasoningTokens,
          },
          pricing,
        )
      : null;

  return (
    <div className="w-full space-y-3.5">
      {/* 16:9 紧凑全宽顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-base-700 bg-base-900 px-3.5 py-2.5 shadow-panel">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={`/traders/${traderId}`}
            className="btn btn-ghost btn-xs"
          >
            <ChevronLeft aria-hidden className="h-3.5 w-3.5" />
            机器人面板
          </Link>
          <span className="h-4 w-px bg-base-700" aria-hidden />
          <h1 className="num text-base font-bold text-ink-strong">周期 #{record.cycleNumber}</h1>
          <Badge tone={record.success ? 'up' : 'down'}>{record.success ? '周期成功' : '周期失败'}</Badge>
          <span className="num text-xs text-ink-lo">
            {fmtDateTime(record.timestamp)} · 记录 #{record.id} · 机器人 #{traderId}
          </span>
        </div>

        <div className="num flex flex-wrap items-center gap-1.5 text-xs">
          {record.aiTtftMs != null && record.aiTtftMs > 0 && (
            <span
              className={cn(
                'rounded border px-2 py-0.5 font-medium',
                record.aiTtftMs > 15_000
                  ? 'border-down/35 bg-down/12 text-down'
                  : 'border-accent/35 bg-accent/12 text-accent',
              )}
              title="LLM 平均首字延迟（TTFT；多轮调用取各轮首字延迟均值）"
            >
              首字 {fmtLatency(record.aiTtftMs)}
            </span>
          )}
          <span
            className="rounded border border-base-700 bg-base-850 px-2 py-0.5 font-medium text-ink-hi"
            title="本周期全部 LLM 调用累计总耗时（含多轮工具交互与执行回执追问）"
          >
            耗时 {fmtLatency(record.aiLatencyMs)}
          </span>
          <span className="rounded border border-base-700 bg-base-850 px-2 py-0.5 text-ink-mid">
            输入 {fmtInt(record.promptTokens ?? 0)} / 输出 {fmtInt(record.completionTokens ?? 0)}
          </span>
          {cachePct !== null && (
            <span
              className={cn(
                'rounded border px-2 py-0.5 font-medium',
                cachePct >= 50
                  ? 'border-up/35 bg-up/12 text-up'
                  : 'border-warn/35 bg-warn/12 text-warn',
              )}
            >
              缓存 {cachePct}%
            </span>
          )}
          {cycleCost && pricing && (
            <span
              className="cursor-help rounded border border-warn/35 bg-warn/12 px-2 py-0.5 font-medium text-warn"
              data-aq-tip={formatCycleCostTooltip(cycleCost, pricing)}
            >
              计费 {pricing.free ? '免费' : fmtTokenCostUsd(cycleCost.totalCostUsd, { approx: true })}
            </span>
          )}
          <span className="rounded border border-base-700 bg-base-850 px-2 py-0.5 text-ink-lo">
            候选 {fmtInt(candidates.length)}
          </span>
        </div>
      </div>

      <RejectedBanner log={executionLog} />

      {record.error && (
        <div className="rounded-lg border border-down/50 bg-down/10 px-3.5 py-2.5 text-xs text-down">
          <div className="flex items-center gap-1.5 font-bold">
            <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
            周期异常信息
          </div>
          <p className="mt-1 break-words text-ink-hi">{plainText(record.error)}</p>
        </div>
      )}

      {failed.length > 0 && (
        <div className="rounded-lg border border-down/50 bg-down/10 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-xs font-bold text-down">
            <TriangleAlert className="h-3.5 w-3.5" />
            {failed.length} 个操作在交易所失败
          </div>
          <ul className="mt-1 space-y-1">
            {failed.map((entry, index) => (
              <li key={index} className="text-xs text-down">
                <span className="num font-semibold" title={entry.action}>
                  {actionLabel(entry.action)} {entry.symbol}
                </span>{' '}
                — {plainText(entry.detail)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 16:9 双栏宽屏工作台：左 7 列解析决策 + 候选池 | 右 5 列思维链 + 执行日志 + 原始材料 */}
      <div className="grid grid-cols-1 items-start gap-3.5 xl:grid-cols-12">
        {/* 左栏（7/12）：决策卡片 2 列网格 */}
        <div className="space-y-3.5 xl:col-span-7">
          <Panel
            padded={false}
            bodyClassName="p-3"
            title={
              <span className="inline-flex items-center gap-2">
                <span>解析后的决策</span>
                <span className="num rounded border border-base-700 bg-base-850 px-1.5 py-0.5 text-[11px] font-medium text-ink-mid">
                  {decisions.length}
                </span>
              </span>
            }
            actions={
              <span className="flex items-center gap-1.5">
                <span className="text-[11px] text-ink-faint">风控复核后</span>
                {executed.length > 0 && <Badge tone="up">{executed.length} 已执行</Badge>}
                {rejected.length > 0 && <Badge tone="warn">{rejected.length} 被拒</Badge>}
              </span>
            }
          >
            {decisions.length === 0 ? (
              <div className="px-1 py-2">
                <p className={cn('text-sm font-semibold', isFailure ? 'text-warn' : 'text-ink-mid')}>
                  {emptyDisplay.headline}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-ink-lo">{plainText(emptyDisplay.detail)}</p>
              </div>
            ) : (
              <div
                className={cn(
                  'grid grid-cols-1 gap-2.5',
                  decisions.length >= 2 && 'md:grid-cols-2',
                )}
              >
                {decisions.map((decision, index) => {
                  const hasLeverage = typeof decision.leverage === 'number' && decision.leverage > 0;
                  const matchedOutcome = matchedOutcomes[index] ?? null;
                  const confPct = normalizeConfidencePct(decision.confidence);
                  const figureCtx = resolveFigureContext(record.userPrompt, decision.symbol, matchedOutcome);
                  const figures = figureParts(decision, null, figureCtx);
                  const adjustments = mergeAdjustmentNotes(decision.adjustments, matchedOutcome?.adjustments);
                  const showRiskUsd = typeof decision.riskUsd === 'number' && decision.riskUsd > 0;
                  const showParams = figures.length > 0 || showRiskUsd;

                  return (
                    <div
                      key={`${decision.symbol}-${index}`}
                      className={cn(
                        'min-w-0 rounded-lg border border-base-700 border-l-[3px] bg-base-850/80 p-3 transition-colors hover:border-base-600',
                        actionBorderClass(decision.action),
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <CoinIcon symbol={decision.symbol} />
                        <span className="font-mono text-sm font-bold text-ink-strong">{decision.symbol}</span>
                        <span title={`存储值 action = ${decision.action}`}>
                          <ActionBadge action={decision.action} reasoning={decision.reasoning} />
                        </span>
                        {matchedOutcome && (
                          <Badge
                            tone={STATUS_TONE[matchedOutcome.status] ?? 'muted'}
                            title={plainText(humanizeToolNames(matchedOutcome.detail ?? '')) || undefined}
                          >
                            {STATUS_LABELS[matchedOutcome.status] ?? matchedOutcome.status}
                          </Badge>
                        )}
                        {hasLeverage && (
                          <Badge tone="accent" title="该决策建议的杠杆倍数">
                            {decision.leverage}x
                          </Badge>
                        )}
                        <span
                          className={cn(
                            'num ml-auto rounded border px-1.5 py-0.5 text-[11px] font-medium',
                            confPct === null
                              ? 'border-base-700 bg-base-900 text-ink-lo'
                              : confPct >= 70
                                ? 'border-up/35 bg-up/12 text-up'
                                : confPct >= 50
                                  ? 'border-accent/35 bg-accent/12 text-accent'
                                  : 'border-warn/35 bg-warn/12 text-warn',
                          )}
                        >
                          {confPct === null ? '置信度 未给出' : `置信度 ${confPct}%`}
                        </span>
                      </div>

                      {showParams && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                          {figures.map((part, pIdx) => {
                            const style = FIGURE_PILL_STYLE[part.key];
                            return (
                              <span
                                key={`${part.key}-${part.value}-${pIdx}`}
                                className={cn(
                                  'inline-flex items-baseline gap-1 rounded border px-2 py-0.5',
                                  style.box,
                                )}
                                data-aq-tip={part.tooltip ?? FIGURE_TITLE[part.key]}
                              >
                                {part.label && <span className={style.label}>{part.label}</span>}
                                <strong className={cn('num', style.value)}>{part.value}</strong>
                                {part.sub && (
                                  <span className={cn('num text-[11px] font-medium', style.label)}>
                                    {part.sub}
                                  </span>
                                )}
                              </span>
                            );
                          })}
                          {showRiskUsd && (
                            <span
                              className="rounded border border-warn/35 bg-warn/12 px-2 py-0.5"
                              data-aq-tip="预计单笔最大亏损额（USDT）"
                            >
                              <span className="text-warn/80">风险 </span>
                              <strong className="num text-warn">{fmtUsd(decision.riskUsd, 2)}</strong>
                            </span>
                          )}
                        </div>
                      )}

                      {decision.reasoning && <HighlightedProse text={decision.reasoning} />}

                      {adjustments.length > 0 && (
                        <div className="mt-2.5 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2">
                          <div className="text-[11px] font-semibold text-warn">风控引擎调整</div>
                          <ul className="mt-0.5 space-y-0.5">
                            {adjustments.map((note, noteIndex) => (
                              <li key={noteIndex} className="text-xs leading-relaxed text-warn">
                                • {note}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          {/* 候选交易对紧凑条 */}
          <Panel
            padded={false}
            bodyClassName="p-3"
            title={
              <span className="inline-flex items-center gap-2">
                <span>候选交易对</span>
                <span className="num rounded border border-base-700 bg-base-850 px-1.5 py-0.5 text-[11px] font-medium text-ink-mid">
                  {candidates.length}
                </span>
              </span>
            }
          >
            {candidates.length === 0 ? (
              <p className="text-xs text-ink-faint">本周期没有筛选出候选交易对。</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {candidates.slice(0, MAX_CANDIDATE_CHIPS).map((symbol) => (
                  <span
                    key={symbol}
                    className="inline-flex items-center gap-1.5 rounded-md border border-base-700 bg-base-850 px-2 py-1 font-mono text-xs font-medium text-ink-hi"
                  >
                    <CoinIcon symbol={symbol} className="h-4 w-4 text-[9px]" />
                    {symbol}
                  </span>
                ))}
                {candidates.length > MAX_CANDIDATE_CHIPS && (
                  <span className="inline-flex items-center rounded-md border border-base-700 bg-base-950 px-2 py-1 text-xs text-ink-lo">
                    +{candidates.length - MAX_CANDIDATE_CHIPS} 个
                  </span>
                )}
              </div>
            )}
          </Panel>
        </div>

        {/* 右栏（5/12）：思维链 + 执行日志 + 三合一原始材料 */}
        <div className="space-y-3.5 xl:col-span-5">
          <Panel
            title="思维链"
            actions={<span className="num text-xs text-ink-lo">{fmtInt(cotTrace.length)} 字符</span>}
            bodyClassName="p-0"
            padded={false}
          >
            {cotTrace ? (
              <pre className="max-h-[260px] overflow-auto whitespace-pre-wrap break-words bg-base-950 px-3.5 py-3 font-mono text-xs leading-relaxed text-ink-mid">
                {cotTrace}
              </pre>
            ) : (
              <p className="bg-base-950/60 px-3.5 py-3 text-xs text-ink-faint">
                本周期模型未返回 {'<reasoning>'} 块。
              </p>
            )}
          </Panel>

          <Panel
            title="执行日志"
            actions={
              <span className="flex items-center gap-1.5">
                {executed.length > 0 && <Badge tone="up">{executed.length} 成功</Badge>}
                {rejected.length > 0 && <Badge tone="warn">{rejected.length} 拒绝</Badge>}
                {failed.length > 0 && <Badge tone="down">{failed.length} 失败</Badge>}
              </span>
            }
            bodyClassName="p-3"
            padded={false}
          >
            <CompactExecutionLog log={executionLog} />
          </Panel>

          <RawMaterialTabs record={record} />
        </div>
      </div>
    </div>
  );
}
