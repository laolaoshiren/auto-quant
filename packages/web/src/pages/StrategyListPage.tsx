/**
 * 策略工作室：以清晰卡片矩阵展示全部策略模板与自建规则，并支持从预设快速克隆创建。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import {
  Copy,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { StrategyConfig, StrategyRecord } from '@aq/shared';
import { STRATEGY_PRESETS, coinSourceTypeLabel, resolvePreset } from '@aq/shared';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { useDocumentTitle, usePolled } from '../lib/hooks';
import { cloneConfig } from '../lib/strategy';
import { PAGE_LABEL, presetLabel } from '../lib/glossary';
import { Badge, Button, Empty, ErrorNote, Modal, Spinner3, TextInput, cn, type Tone } from '../components/ui';
import { StrategyCheckModal } from '../components/StrategyCheckModal';
import { fmtDateTime } from '../lib/format';

const CARD_PAGE = 24;

function tradingModeTone(mode: string): Tone {
  if (mode === 'conservative') return 'up';
  if (mode === 'scalping') return 'accent';
  if (mode === 'aggressive') return 'warn';
  return 'muted';
}

export function StrategyListPage() {
  useDocumentTitle(PAGE_LABEL.strategy);
  const navigate = useNavigate();
  const catalog = useApp((s) => s.catalog);
  const traders = useApp((s) => s.traders);
  const sessionStatus = useApp((s) => s.status);

  const query = usePolled((signal) => api.strategies(signal), {
    intervalMs: 30_000,
    enabled: sessionStatus === 'authenticated',
  });

  const [busy, setBusy] = useState<{ kind: 'create' | 'row'; id: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [presetOpen, setPresetOpen] = useState(false);
  const [checkTarget, setCheckTarget] = useState<{ id: number; name: string; config: StrategyConfig } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StrategyRecord | null>(null);
  const [filter, setFilter] = useState('');
  const [modeFilter, setModeFilter] = useState<string>('all');
  const [rowLimit, setRowLimit] = useState(CARD_PAGE);

  const strategies = useMemo(() => query.data ?? [], [query.data]);

  const usageByStrategy = useMemo(() => {
    const counts = new Map<number, { total: number; running: number }>();
    for (const trader of traders) {
      if (trader.strategyId === null) continue;
      const entry = counts.get(trader.strategyId) ?? { total: 0, running: 0 };
      entry.total += 1;
      if (trader.isRunning) entry.running += 1;
      counts.set(trader.strategyId, entry);
    }
    return counts;
  }, [traders]);

  const filtered = useMemo(() => {
    const term = filter.trim().toLowerCase();
    return strategies.filter((record) => {
      if (modeFilter !== 'all' && record.config.tradingMode !== modeFilter) return false;
      if (!term) return true;
      return [
        record.name,
        record.description,
        presetLabel(record.config.tradingMode),
        record.config.tradingMode,
        record.presetId ?? '',
      ].some((field) => field.toLowerCase().includes(term));
    });
  }, [strategies, filter, modeFilter]);

  const shown = filtered.slice(0, rowLimit);
  const remaining = filtered.length - shown.length;

  useEffect(() => setRowLimit(CARD_PAGE), [filter, modeFilter]);

  const createFrom = useCallback(
    async (presetId: string | null, name?: string) => {
      setBusy({ kind: 'create', id: 0 });
      setError(null);
      try {
        const preset = STRATEGY_PRESETS.find((item) => item.id === presetId);
        const config = preset ? resolvePreset(preset) : (catalog?.defaultStrategy ?? null);
        if (!config) throw new Error('默认策略尚未加载完成 — 请稍后重试。');

        const resolvedName = name ?? (preset ? presetLabel(preset.id) : '新策略');
        const record = await api.createStrategy({
          name: resolvedName,
          description: preset?.summary ?? '',
          presetId: preset?.id ?? null,
          config: { ...config, name: resolvedName, description: preset?.summary ?? '' },
        });
        navigate(`/strategy/${record.id}`);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setBusy(null);
      }
    },
    [catalog, navigate],
  );

  const deleteConsequence = (record: StrategyRecord): string => {
    const usage = usageByStrategy.get(record.id);
    return usage && usage.total > 0
      ? `有 ${usage.total} 个机器人正在引用它${usage.running > 0 ? `（其中 ${usage.running} 个在运行）` : ''}，删除后这些机器人将无法启动。`
      : '当前没有固定策略机器人引用它。';
  };

  const remove = async (record: StrategyRecord) => {
    setBusy({ kind: 'row', id: record.id });
    setError(null);
    try {
      await api.deleteStrategy(record.id);
      query.reload();
      setDeleteTarget(null);
    } catch (err) {
      setError((err as Error).message);
      setDeleteTarget(null);
    } finally {
      setBusy(null);
    }
  };

  const duplicate = async (record: StrategyRecord) => {
    setBusy({ kind: 'row', id: record.id });
    setError(null);
    try {
      const created = await api.createStrategy({
        name: `${record.name}（副本）`,
        description: record.description,
        presetId: record.presetId,
        config: { ...cloneConfig(record.config), name: `${record.name}（副本）` },
      });
      navigate(`/strategy/${created.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const modeCounts = useMemo(() => {
    const counts: Record<string, number> = { all: strategies.length };
    for (const preset of STRATEGY_PRESETS) counts[preset.id] = 0;
    for (const row of strategies) {
      const mode = row.config.tradingMode;
      counts[mode] = (counts[mode] ?? 0) + 1;
    }
    return counts;
  }, [strategies]);

  return (
    <div className="page-pad flex w-full flex-col gap-4">
      {/* 顶部标题与操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-ink-strong">{PAGE_LABEL.strategy}</h1>
            <Badge tone="muted" className="num">
              {strategies.length} 套策略
            </Badge>
          </div>
          <p className="mt-1 text-xs text-ink-lo">
            配置币种池、多周期指标、硬风控阈值与提示词法则；点击卡片直接编辑，支持模型链路模拟体检。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={() => setPresetOpen(true)} busy={busy?.kind === 'create'}>
            <Plus aria-hidden className="h-3.5 w-3.5" />
            新建策略
          </Button>
        </div>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {query.error && <ErrorNote>读取策略列表失败：{query.error}（正在自动重试）</ErrorNote>}

      {/* 筛选条：预设风格胶囊 + 紧凑搜索 */}
      {strategies.length > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-base-750 bg-base-900 px-3 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:py-2">
          <div role="group" aria-label="按预设风格筛选" className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={modeFilter === 'all'}
              onClick={() => setModeFilter('all')}
              className={cn(
                'inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors sm:h-7 sm:px-2.5',
                modeFilter === 'all'
                  ? 'border-accent/50 bg-accent/15 text-accent'
                  : 'border-base-700 bg-base-850 text-ink-lo hover:border-base-600 hover:text-ink-hi',
              )}
            >
              <span>全部</span>
              <span className="num text-[11px] opacity-80">{modeCounts.all}</span>
            </button>
            {STRATEGY_PRESETS.map((preset) => {
              const active = modeFilter === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setModeFilter(preset.id)}
                  className={cn(
                    'inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors sm:h-7 sm:px-2.5',
                    active
                      ? 'border-accent/50 bg-accent/15 text-accent'
                      : 'border-base-700 bg-base-850 text-ink-lo hover:border-base-600 hover:text-ink-hi',
                  )}
                >
                  <span>{presetLabel(preset.id)}</span>
                  <span className="num text-[11px] opacity-80">{modeCounts[preset.id] ?? 0}</span>
                </button>
              );
            })}
          </div>

          <div className="relative w-full sm:w-56 sm:shrink-0">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
            />
            <TextInput
              className="h-9 !pl-8 !pr-8 text-xs sm:h-8"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="搜索策略名、描述或风格…"
              aria-label="搜索已保存策略"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter('')}
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-ink-faint hover:text-ink-hi sm:h-6 sm:w-6"
              >
                <X aria-hidden className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主体：加载 / 空状态 / 卡片网格 */}
      {query.loading && strategies.length === 0 ? (
        <Spinner3 label="正在加载策略" />
      ) : strategies.length === 0 ? (
        <div className="rounded-lg border border-base-700 bg-base-900 p-6">
          <Empty
            message="暂无已保存策略"
            hint="一套策略包含币种筛选、技术指标与硬性风控限制，可供固定策略机器人复用。"
            action={
              <Button variant="primary" onClick={() => setPresetOpen(true)}>
                <Plus aria-hidden className="h-3.5 w-3.5" />
                从预设新建策略
              </Button>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg border border-base-700 bg-base-900 p-6">
          <Empty
            message={`没有匹配当前条件的策略`}
            hint="尝试清空搜索关键词或切换全部风格筛选。"
            action={
              <Button
                size="sm"
                onClick={() => {
                  setFilter('');
                  setModeFilter('all');
                }}
              >
                重置筛选
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {shown.map((record) => {
              const usage = usageByStrategy.get(record.id);
              const risk = record.config.riskControl;
              const source = record.config.coinSource;
              const staticCount = source.staticCoins.length;
              const modeLabel = presetLabel(record.config.tradingMode);
              const isBusy = busy?.kind === 'row' && busy.id === record.id;

              return (
                <article
                  key={record.id}
                  onClick={() => navigate(`/strategy/${record.id}`)}
                  className="group flex cursor-pointer flex-col justify-between rounded-lg border border-base-700 bg-base-900 p-4 shadow-panel transition hover:border-accent/55 hover:bg-base-850/60"
                >
                  <div>
                    {/* 卡片头部：名称 + 预设胶囊 + 引用徽章 */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link
                            to={`/strategy/${record.id}`}
                            onClick={(event) => event.stopPropagation()}
                            className="truncate text-base font-semibold text-ink-strong transition-colors group-hover:text-accent"
                          >
                            {record.name}
                          </Link>
                          <Badge tone={tradingModeTone(record.config.tradingMode)}>{modeLabel}</Badge>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-faint">
                          <span className="num">#{record.id}</span>
                          <span aria-hidden>·</span>
                          {usage && usage.total > 0 ? (
                            <Badge tone={usage.running > 0 ? 'up' : 'muted'} className="px-1.5 py-0 text-[10px]">
                              {usage.total} 机器人{usage.running > 0 ? ` · ${usage.running} 运行` : ''}
                            </Badge>
                          ) : (
                            <span>未使用</span>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0" onClick={(event) => event.stopPropagation()}>
                        <StrategyRowMenu
                          busy={isBusy}
                          onCheck={() => setCheckTarget({ id: record.id, name: record.name, config: record.config })}
                          onDuplicate={() => void duplicate(record)}
                          onDelete={() => setDeleteTarget(record)}
                        />
                      </div>
                    </div>

                    {/* 简介 */}
                    <p className="mt-2.5 line-clamp-2 min-h-[2.25rem] text-xs leading-relaxed text-ink-lo">
                      {record.description || '暂无策略说明，点击卡片进入编辑器补充。'}
                    </p>

                    {/* 3 格风控与数据源核心指标 */}
                    <div className="mt-3 grid grid-cols-3 gap-2 rounded-md border border-base-750 bg-base-850/70 px-2.5 py-2">
                      <div className="min-w-0">
                        <div className="text-[11px] text-ink-faint">币种池</div>
                        <div className="truncate text-xs font-medium text-ink-hi">
                          {coinSourceTypeLabel(source.sourceType)}
                          {staticCount > 0 ? ` (${staticCount})` : ''}
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-[11px] text-ink-faint">持仓 / 杠杆</div>
                        <div className="num truncate text-xs font-medium text-ink-hi">
                          {risk.maxPositions} 仓 · {risk.defaultLeverage}×
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-[11px] text-ink-faint">止损 / 盈亏比</div>
                        <div
                          className={cn(
                            'num truncate text-xs font-medium',
                            risk.requireStopLoss ? 'text-up' : 'text-down',
                          )}
                        >
                          {risk.requireStopLoss ? `强制 · 1:${risk.minRiskRewardRatio}` : `未设强止损 · 1:${risk.minRiskRewardRatio}`}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* 卡片底栏：更新时间 + 快捷动作 */}
                  <div
                    className="mt-3 flex items-center justify-between gap-2 border-t border-base-800 pt-2.5"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <span className="num truncate text-[11px] text-ink-faint">
                      更新于 {fmtDateTime(record.updatedAt)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="min-h-[36px] sm:min-h-0"
                        onClick={() => setCheckTarget({ id: record.id, name: record.name, config: record.config })}
                        title="用真实模型跑一遍完整决策链路，验证策略是否能正常工作（不会下单）"
                      >
                        <ShieldCheck aria-hidden className="h-3.5 w-3.5 text-accent" />
                        体检
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="min-h-[36px] sm:min-h-0"
                        onClick={() => navigate(`/strategy/${record.id}`)}
                      >
                        <Pencil aria-hidden className="h-3.5 w-3.5" />
                        编辑
                      </Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          {remaining > 0 && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-base-750 bg-base-900 px-3 py-2">
              <span className="num text-xs text-ink-faint">
                已显示 {shown.length} / {filtered.length} 套策略
              </span>
              <Button small onClick={() => setRowLimit((current) => current + CARD_PAGE)}>
                显示更多（+{Math.min(CARD_PAGE, remaining)}）
              </Button>
            </div>
          )}
        </>
      )}

      {/* 新建策略模态框 */}
      <Modal
        open={presetOpen}
        onClose={() => setPresetOpen(false)}
        title="新建策略"
        description="选择一个内置预设作为起点，或在空白模板基础上自定义全部参数与提示词。"
        footer={<Button onClick={() => setPresetOpen(false)}>取消</Button>}
      >
        <div className="space-y-2">
          {STRATEGY_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => {
                setPresetOpen(false);
                void createFrom(preset.id);
              }}
              className="w-full rounded-lg border border-base-700 bg-base-850 px-3.5 py-2.5 text-left transition hover:border-accent/60 hover:bg-base-800"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Sparkles aria-hidden className="h-3.5 w-3.5 text-accent" />
                <span className="text-base font-semibold text-ink-strong">{presetLabel(preset.id)}</span>
                <Badge tone={tradingModeTone(preset.tradingMode)}>{presetLabel(preset.tradingMode)}</Badge>
                <span className="num ml-auto text-xs text-ink-faint">
                  最多 {preset.patch.riskControl?.maxPositions ?? 3} 持仓 ·{' '}
                  {preset.patch.riskControl?.defaultLeverage ?? 3}× 杠杆
                </span>
              </div>
              <div className="mt-1 text-xs leading-relaxed text-ink-lo">{preset.summary}</div>
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setPresetOpen(false);
              void createFrom(null, '未命名策略');
            }}
            className="w-full rounded-lg border border-base-700 bg-base-850 px-3.5 py-2.5 text-left transition hover:border-accent/60 hover:bg-base-800"
          >
            <div className="text-base font-semibold text-ink-strong">空白（系统默认参数）</div>
            <div className="mt-1 text-xs text-ink-lo">每个字段都取系统默认参数，适合完全从零编写规则。</div>
          </button>
        </div>
      </Modal>

      {/* 删除确认弹窗 */}
      <Modal
        open={deleteTarget !== null}
        onClose={() => (busy === null ? setDeleteTarget(null) : undefined)}
        title={`删除“${deleteTarget?.name ?? ''}”`}
        width="max-w-lg"
        footer={
          <>
            <Button onClick={() => setDeleteTarget(null)} disabled={busy !== null}>
              取消
            </Button>
            <Button
              variant="danger"
              busy={busy !== null}
              autoFocus
              onClick={() => deleteTarget && void remove(deleteTarget)}
            >
              确认删除
            </Button>
          </>
        }
      >
        <div className="space-y-2.5">
          <div className="rounded-md border border-down/50 bg-down/10 px-3 py-2 text-base font-semibold text-down">
            该操作不可撤销。
          </div>
          <p className="text-base leading-relaxed text-ink-mid">
            {deleteTarget ? deleteConsequence(deleteTarget) : ''}
          </p>
          <p className="text-xs leading-relaxed text-ink-lo">
            只删除这份策略参数，不会影响已产生的成交、委托与历史决策记录。
          </p>
        </div>
      </Modal>

      <StrategyCheckModal open={checkTarget !== null} onClose={() => setCheckTarget(null)} target={checkTarget} />
    </div>
  );
}

function StrategyRowMenu({
  onCheck,
  onDuplicate,
  onDelete,
  busy,
}: {
  onCheck: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  busy: boolean;
}) {
  const [open, setOpen] = useState(false);

  const run = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <Button size="icon" variant="ghost" title="更多操作" aria-label="更多操作" disabled={busy}>
          <MoreHorizontal aria-hidden className="h-3.5 w-3.5" />
        </Button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={4}
          role="menu"
          aria-label="策略操作"
          className="aq-popover z-50 w-40 rounded-lg p-1"
        >
          <RowMenuItem icon={<ShieldCheck aria-hidden className="h-3.5 w-3.5" />} label="策略体检" onClick={run(onCheck)} />
          <RowMenuItem icon={<Copy aria-hidden className="h-3.5 w-3.5" />} label="克隆副本" onClick={run(onDuplicate)} />
          <RowMenuItem
            icon={<Trash2 aria-hidden className="h-3.5 w-3.5" />}
            label="删除策略"
            danger
            title="删除策略 — 需要确认"
            onClick={run(onDelete)}
          />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function RowMenuItem({
  icon,
  label,
  onClick,
  title,
  danger = false,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  title?: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      title={title}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs font-medium transition',
        danger ? 'text-down hover:bg-down/10' : 'text-ink-mid hover:bg-base-800 hover:text-ink-strong',
      )}
    >
      {icon}
      {label}
    </button>
  );
}
