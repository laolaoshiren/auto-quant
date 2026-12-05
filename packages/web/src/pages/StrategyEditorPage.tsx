/**
 * 策略编辑器 —— 分区表单 + 常驻核心风控概览 + 吸底保存操作条。
 *
 * 三个核心架构约束：
 * 1. 分区标签页（Radix Tabs）按需挂载，避免长表单逐字重渲染；
 * 2. 核心风控读数常驻顶部，随时可见单笔亏损边界；
 * 3. `save()` 与按钮文案共用 `isNew && state.id === 0`（`strategyEditorSave.test.ts`），
 *    套预设一律走共享包 `resolvePreset(preset)`（`presetWiring.test.ts`）。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import {
  Activity,
  ArrowLeft,
  Code2,
  Coins,
  FileText,
  LoaderCircle,
  Save,
  ShieldAlert,
  ShieldCheck,
  Tag,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { StrategyConfig } from '@aq/shared';
import { STRATEGY_PRESETS, fmtBeijingTime, resolvePreset } from '@aq/shared';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { useCopy, useDocumentTitle, usePolled } from '../lib/hooks';
import { activePreset, cloneConfig, fieldLabelForPath, presetById, validateStrategy } from '../lib/strategy';
import { PAGE_LABEL, presetLabel } from '../lib/glossary';
import { Badge, Button, CopyButton, ErrorNote, Modal, Panel, Select, Spinner3, cn } from '../components/ui';
import { CoinSourceSection, IndicatorsSection } from '../components/StrategyFields';
import { PromptSection, ProtectionSection, RiskSection, StrategyHeaderSection } from '../components/StrategyRiskFields';
import { StrategyCheckButton, StrategyCheckModal } from '../components/StrategyCheckModal';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'ready'; id: number; name: string; description: string; presetId: string | null; config: StrategyConfig };

const TABS = [
  { id: 'identity', label: '标识', icon: Tag },
  { id: 'risk', label: '核心风控', icon: ShieldAlert },
  { id: 'universe', label: '币种来源', icon: Coins },
  { id: 'indicators', label: '指标', icon: Activity },
  { id: 'protection', label: '保护与限流', icon: ShieldCheck },
  { id: 'prompt', label: '提示词', icon: FileText },
] as const;

const SAVE_SHORTCUT =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? '⌘S'
    : 'Ctrl+S';

type TabId = (typeof TABS)[number]['id'];

function tabForPath(path: string): TabId {
  if (path.startsWith('coinSource')) return 'universe';
  if (path.startsWith('indicators')) return 'indicators';
  if (path.startsWith('riskControl')) return 'risk';
  if (path.startsWith('drawdownGuard') || path.startsWith('throttle') || path.startsWith('circuitBreaker')) {
    return 'protection';
  }
  if (path.startsWith('promptSections') || path === 'customPrompt') return 'prompt';
  return 'identity';
}

const RiskBanner = memo(function RiskBanner({
  leverage,
  altcoinLeverage,
  positionRatio,
  altcoinPositionRatio,
  requireStopLoss,
  riskReward,
  onOpen,
}: {
  leverage: number;
  altcoinLeverage: number;
  positionRatio: number;
  altcoinPositionRatio: number;
  requireStopLoss: boolean;
  riskReward: number;
  onOpen: () => void;
}) {
  return (
    <div className="flex flex-wrap items-stretch gap-2">
      <button
        type="button"
        onClick={onOpen}
        title="强制止损 — 点击跳到核心风控"
        className={cn(
          'group flex min-w-0 shrink-0 basis-full flex-col rounded-lg border bg-base-900 px-3.5 py-2 text-left transition hover:bg-base-850 lg:basis-auto lg:min-w-[16rem]',
          requireStopLoss ? 'border-base-700 hover:border-accent/60' : 'border-down/60 hover:border-down',
        )}
      >
        <span className="flex w-full items-center gap-1.5 text-xs uppercase tracking-[0.12em] text-ink-lo">
          强制止损
          <span className="ml-auto hidden shrink-0 text-xs normal-case tracking-normal text-accent group-hover:inline">
            调整
          </span>
        </span>
        <span className={cn('num mt-0.5 truncate text-xl font-semibold leading-tight', requireStopLoss ? 'text-up' : 'text-down')}>
          {requireStopLoss ? '已开启' : '未开启'}
        </span>
        <span className={cn('truncate text-xs', requireStopLoss ? 'text-ink-faint' : 'text-down')}>
          {requireStopLoss ? '交易所侧挂单保护，循环中断仍有效' : '⚠ 当前允许开出无交易所止损仓位'}
        </span>
      </button>

      <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-3">
        <RiskReadout label="杠杆上限（倍）" value={`≤ ${leverage}`} note={`山寨 ≤ ${altcoinLeverage}`} onOpen={onOpen} />
        <RiskReadout
          label="最大仓位（倍权益）"
          value={`${positionRatio}×`}
          note={`山寨 ${altcoinPositionRatio}×`}
          onOpen={onOpen}
        />
        <RiskReadout label="最小盈亏比" value={`1:${riskReward}`} note="低于此值自动拒绝" onOpen={onOpen} />
      </div>
    </div>
  );
});

function RiskReadout({
  label,
  value,
  note,
  onOpen,
}: {
  label: string;
  value: string;
  note: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`${label} — 点击跳到核心风控`}
      className="group flex min-w-0 flex-col rounded-lg border border-base-700 bg-base-900 px-3 py-2 text-left transition hover:border-accent/60 hover:bg-base-850"
    >
      <span className="text-xs text-ink-faint">{label}</span>
      <span className="num mt-0.5 truncate text-base font-semibold leading-tight text-ink-strong">{value}</span>
      <span className="mt-0.5 text-xs text-ink-lo">{note}</span>
    </button>
  );
}

export function StrategyEditorPage() {
  const params = useParams();
  const navigate = useNavigate();
  const isNew = params.id === 'new';
  const strategyId = isNew ? null : Number(params.id);

  const catalog = useApp((s) => s.catalog);
  const loadCatalog = useApp((s) => s.loadCatalog);
  const listQuery = usePolled((signal) => api.strategies(signal), { intervalMs: 60_000 });

  const recordQuery = usePolled(
    (signal) => api.strategy(strategyId as number, signal),
    { enabled: strategyId !== null && Number.isFinite(strategyId), deps: [strategyId] },
  );

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const updateDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [tab, setTab] = useState<TabId>('identity');
  const rawCopy = useCopy();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const prevParamIdRef = useRef(params.id);
  const savingRef = useRef(false);
  const selectTab = useCallback((next: TabId) => {
    setTab(next);
    rootRef.current?.closest('main')?.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const routeChanged = prevParamIdRef.current !== params.id;
    if (routeChanged) {
      prevParamIdRef.current = params.id;
      updateDirty(false);
      setError(null);
      setNotice(null);
      setShowErrors(false);
      setDeleteOpen(false);
      setRawOpen(false);
      setCheckOpen(false);
      setTab('identity');
      if (!isNew) {
        setState({ kind: 'loading' });
      }
    }

    if (isNew) {
      if (!catalog) {
        void loadCatalog();
        setState({ kind: 'loading' });
        return;
      }
      if (routeChanged || state.kind !== 'ready') {
        setState({
          kind: 'ready',
          id: 0,
          name: '未命名策略',
          description: '',
          presetId: null,
          config: { ...cloneConfig(catalog.defaultStrategy), name: '未命名策略', description: '' },
        });
      }
      return;
    }

    if (recordQuery.data) {
      if (!routeChanged && dirtyRef.current) return;
      const record = recordQuery.data;
      setState({
        kind: 'ready',
        id: record.id,
        name: record.name,
        description: record.description,
        presetId: record.presetId,
        config: {
          ...cloneConfig(record.config),
          name: record.name,
          description: record.description,
        },
      });
      updateDirty(false);
    } else if (recordQuery.error) {
      if (!routeChanged && dirtyRef.current) return;
      setState({ kind: 'missing' });
    }
  }, [params.id, isNew, catalog, loadCatalog, recordQuery.data, recordQuery.error, state.kind, updateDirty]);

  const ready = state.kind === 'ready';
  const currentPath = ready && state.id > 0 ? `/strategy/${state.id}` : '/strategy/new';
  useDocumentTitle(`${dirty ? '• ' : ''}${isNew ? '新建策略' : ready ? state.name : '策略'}`);

  const validation = useMemo(
    () =>
      state.kind === 'ready'
        ? validateStrategy({ ...state.config, name: state.name, description: state.description })
        : null,
    [state],
  );

  const patchConfig = useCallback((patch: Partial<StrategyConfig>) => {
    setState((current) =>
      current.kind === 'ready'
        ? { ...current, presetId: null, config: { ...current.config, ...patch } }
        : current,
    );
    updateDirty(true);
    setNotice(null);
  }, [updateDirty]);

  const patchHeader = useCallback((patch: Partial<Pick<StrategyConfig, 'name' | 'description' | 'tradingMode'>>) => {
    setState((current) =>
      current.kind === 'ready'
        ? {
            ...current,
            presetId: null,
            name: patch.name ?? current.name,
            description: patch.description ?? current.description,
            config: { ...current.config, ...patch },
          }
        : current,
    );
    updateDirty(true);
    setNotice(null);
  }, [updateDirty]);

  const onCoinSource = useCallback((next: StrategyConfig['coinSource']) => patchConfig({ coinSource: next }), [patchConfig]);
  const onIndicators = useCallback((next: StrategyConfig['indicators']) => patchConfig({ indicators: next }), [patchConfig]);
  const onRisk = useCallback((next: StrategyConfig['riskControl']) => patchConfig({ riskControl: next }), [patchConfig]);
  const onProtection = useCallback(
    (patch: Partial<Pick<StrategyConfig, 'drawdownGuard' | 'throttle' | 'circuitBreaker'>>) => patchConfig(patch),
    [patchConfig],
  );
  const onPrompt = useCallback(
    (patch: Partial<Pick<StrategyConfig, 'promptSections' | 'customPrompt'>>) => patchConfig(patch),
    [patchConfig],
  );

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!anchor) return;
      const href = anchor.getAttribute('href') ?? '';
      if (!href.startsWith('/') || href === currentPath) return;
      if (anchor.getAttribute('target') === '_blank') return;
      if (!window.confirm('有未保存的修改，离开后这些修改会丢失。确定要离开吗？')) event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty, currentPath]);

  const save = async (): Promise<number | null> => {
    if (saving || savingRef.current) return null;
    if (state.kind !== 'ready') return null;
    if (!validation?.ok || !validation.config) {
      setShowErrors(true);
      setError('请先修正高亮字段再保存。');
      const firstPath = Object.keys(validation?.errors ?? {})[0];
      if (firstPath) selectTab(tabForPath(firstPath));
      return null;
    }

    savingRef.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload = {
        name: state.name.trim(),
        description: state.description,
        presetId: state.presetId,
        config: { ...validation.config, name: state.name.trim(), description: state.description },
      };

      /* 与底部保存按钮文案共同遵守 isNew && state.id === 0（strategyEditorSave.test.ts） */
      if (isNew && state.id === 0) {
        const created = await api.createStrategy(payload);
        updateDirty(false);
        setState((current) =>
          current.kind === 'ready'
            ? { ...current, id: created.id, presetId: created.presetId ?? current.presetId }
            : current,
        );
        setNotice(`已创建并保存（#${created.id}）。`);
        listQuery.reload();
        return created.id;
      }

      await api.updateStrategy(state.id, payload);
      updateDirty(false);
      setNotice(`已于 ${fmtBeijingTime(Date.now(), 'hms')} 保存。`);
      recordQuery.reload();
      listQuery.reload();
      return state.id;
    } catch (err) {
      setError((err as Error).message);
      throw err;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void saveRef.current().catch(() => undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const applyPresetToDraft = (presetId: string) => {
    if (state.kind !== 'ready') return;
    const preset = STRATEGY_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    let next: StrategyConfig;
    try {
      next = resolvePreset(preset);
    } catch (err) {
      setError(`预设“${presetLabel(preset.id)}”无法应用：${(err as Error).message}`);
      return;
    }

    const trimmedName = state.name.trim();
    const isPlaceholderName =
      trimmedName === '' ||
      (state.id === 0 &&
        (trimmedName === '未命名策略' || STRATEGY_PRESETS.some((p) => p.label === trimmedName)));
    const nextName = isPlaceholderName ? presetLabel(preset.id) : state.name;

    const trimmedDesc = state.description.trim();
    const isPlaceholderDesc =
      trimmedDesc === '' ||
      (state.id === 0 && STRATEGY_PRESETS.some((p) => p.summary === trimmedDesc));
    const nextDescription = isPlaceholderDesc ? preset.summary : state.description;

    setState({
      ...state,
      presetId: preset.id,
      name: nextName,
      description: nextDescription,
      config: { ...next, name: nextName, description: nextDescription },
    });
    updateDirty(true);
    setNotice(`已把草稿替换为预设“${presetLabel(preset.id)}”的完整定义（未在模板里的字段回到默认值）。`);
  };

  const confirmDelete = async () => {
    if (state.kind !== 'ready' || isNew) return;
    setDeleting(true);
    try {
      await api.deleteStrategy(state.id);
      navigate('/strategy');
    } catch (err) {
      setError((err as Error).message);
      setDeleteOpen(false);
    } finally {
      setDeleting(false);
    }
  };

  const tabErrors = useMemo(() => {
    const counts = {} as Record<TabId, number>;
    for (const item of TABS) counts[item.id] = 0;
    for (const path of Object.keys(validation?.errors ?? {})) counts[tabForPath(path)] += 1;
    return counts;
  }, [validation]);

  const rawJson = useMemo(() => {
    if (!rawOpen || state.kind !== 'ready') return '';
    return JSON.stringify(
      {
        ...(validation?.config ?? state.config),
        name: state.name.trim() || state.name,
        description: state.description,
      },
      null,
      2,
    );
  }, [rawOpen, state, validation]);

  if (state.kind === 'loading') {
    return (
      <div className="page-pad">
        <Spinner3 label="正在加载策略" />
      </div>
    );
  }
  if (state.kind === 'missing') {
    return (
      <div className="page-pad">
        <Panel title="未找到策略">
          <p className="text-base text-ink-lo">{recordQuery.error ?? '它可能已被删除。'}</p>
          <Link to="/strategy" className="btn btn-ghost mt-3 inline-flex">
            返回{PAGE_LABEL.strategy}
          </Link>
        </Panel>
      </div>
    );
  }

  const errors = showErrors ? (validation?.errors ?? {}) : {};
  const errorCount = Object.keys(validation?.errors ?? {}).length;
  const activePresetNow = activePreset(state.config);
  const clonedFrom = presetById(state.presetId);
  const driftedFromPreset = clonedFrom !== undefined && activePresetNow === null;
  const risk = state.config.riskControl;

  return (
    <TabsPrimitive.Root
      ref={rootRef}
      value={tab}
      onValueChange={(next) => selectTab(next as TabId)}
      className="page-pad flex min-h-full flex-col gap-4 pb-0"
    >
      {/* 顶部标题与辅助工具行 */}
      <div className="space-y-3 border-b border-base-800 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Link
              to="/strategy"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-base-700 bg-base-850 px-2.5 text-xs font-medium text-ink-mid transition hover:border-base-600 hover:text-ink-hi"
              title={dirty ? '有未保存的修改' : undefined}
            >
              <ArrowLeft aria-hidden className="h-3.5 w-3.5" />
              {PAGE_LABEL.strategy}
            </Link>
            <h1 className="min-w-0 max-w-full truncate text-xl font-semibold tracking-tight text-ink-strong sm:max-w-[40vw]">
              {state.name || '未命名策略'}
            </h1>

            {state.id > 0 ? <Badge tone="muted">#{state.id}</Badge> : <Badge tone="accent">未创建</Badge>}
            <SaveState saving={saving} dirty={dirty} isNew={isNew && state.id === 0} />
            {activePresetNow && <Badge tone="muted">预设：{presetLabel(activePresetNow.id)}</Badge>}
            {driftedFromPreset && (
              <Badge
                tone="warn"
                title={`这份配置是从“${presetLabel(clonedFrom.id)}”克隆来的，但当前参数已修改并与预设不同。`}
              >
                已偏离预设
              </Badge>
            )}
            {errorCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setShowErrors(true);
                  const firstPath = Object.keys(validation?.errors ?? {})[0];
                  if (firstPath) selectTab(tabForPath(firstPath));
                }}
                title="点击展开校验问题并定位到首个异常字段"
                className="inline-flex items-center gap-1 rounded border border-down/50 bg-down/15 px-2 py-0.5 text-xs font-semibold text-down transition hover:bg-down/25"
              >
                <TriangleAlert aria-hidden className="h-3 w-3 shrink-0" />
                <span>{errorCount} 处校验问题</span>
              </button>
            )}
          </div>

          {/* 次要工具：套用预设、查看 JSON、删除 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              className="w-40"
              value={activePresetNow?.id ?? ''}
              aria-label="应用预设"
              onChange={(event) => event.target.value && applyPresetToDraft(event.target.value)}
            >
              <option value="">— 应用预设 —</option>
              {STRATEGY_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {presetLabel(item.id)}
                </option>
              ))}
            </Select>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setRawOpen((v) => !v)}
              title="查看并复制 API 实际收到的 StrategyConfig"
            >
              <Code2 aria-hidden className="h-3.5 w-3.5" />
              {rawOpen ? '隐藏 JSON' : '查看 JSON'}
            </Button>
            {!isNew && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDeleteOpen(true)}
                className="text-down hover:border-down/40 hover:bg-down/10 hover:text-down"
              >
                <Trash2 aria-hidden className="h-3.5 w-3.5" />
                删除
              </Button>
            )}
          </div>
        </div>

        {/* 常驻核心风控读数 */}
        <RiskBanner
          leverage={risk.btcEthMaxLeverage}
          altcoinLeverage={risk.altcoinMaxLeverage}
          positionRatio={risk.btcEthMaxPositionValueRatio}
          altcoinPositionRatio={risk.altcoinMaxPositionValueRatio}
          requireStopLoss={risk.requireStopLoss}
          riskReward={risk.minRiskRewardRatio}
          onOpen={() => selectTab('risk')}
        />

        {/* 分区 Tab 导航 */}
        <TabsPrimitive.List
          aria-label="策略配置分区"
          className="flex flex-wrap items-center gap-1 rounded-lg border border-base-750 bg-base-900 p-1"
        >
          {TABS.map((item) => {
            const count = tabErrors[item.id];
            return (
              <TabsPrimitive.Trigger
                key={item.id}
                value={item.id}
                className={cn(
                  'inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition sm:h-8',
                  'border-transparent text-ink-lo hover:bg-base-850 hover:text-ink-hi',
                  'data-[state=active]:border-base-600 data-[state=active]:bg-base-800 data-[state=active]:text-ink-strong',
                )}
              >
                <item.icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                <span>{item.label}</span>
                {count > 0 && (
                  <span className="num rounded bg-down/15 px-1.5 text-[10px] font-semibold text-down" title={`${count} 个字段有问题`}>
                    {count}
                  </span>
                )}
              </TabsPrimitive.Trigger>
            );
          })}
        </TabsPrimitive.List>

        {error && <ErrorNote>{error}</ErrorNote>}
        {notice && !error && (
          <div className="rounded-md border border-up/40 bg-up/10 px-3 py-2 text-xs font-medium text-up">
            {notice}
          </div>
        )}
      </div>

      {/* 分区表单主体 */}
      <div className="flex-1 space-y-4">
        <TabsPrimitive.Content value="identity">
          <StrategyHeaderSection config={state.config} onChange={patchHeader} errors={errors} />
        </TabsPrimitive.Content>

        <TabsPrimitive.Content value="risk">
          <RiskSection config={state.config} onChange={onRisk} errors={errors} />
        </TabsPrimitive.Content>

        <TabsPrimitive.Content value="universe">
          <CoinSourceSection config={state.config} onChange={onCoinSource} errors={errors} />
        </TabsPrimitive.Content>

        <TabsPrimitive.Content value="indicators">
          <IndicatorsSection config={state.config} onChange={onIndicators} errors={errors} />
        </TabsPrimitive.Content>

        <TabsPrimitive.Content value="protection">
          <ProtectionSection config={state.config} onChange={onProtection} errors={errors} />
        </TabsPrimitive.Content>

        <TabsPrimitive.Content value="prompt">
          <PromptSection config={state.config} onChange={onPrompt} errors={errors} />
        </TabsPrimitive.Content>

        {showErrors && errorCount > 0 && (
          <Panel title={`校验问题（${errorCount}）`} bodyClassName="p-3">
            <ul className="space-y-1.5">
              {Object.entries(validation?.errors ?? {}).map(([path, message]) => (
                <li key={path} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                  <span className="shrink-0 font-semibold text-down" title={path}>
                    {fieldLabelForPath(path)}
                  </span>
                  <span className="min-w-0 text-ink-lo">{message}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto shrink-0"
                    onClick={() => selectTab(tabForPath(path))}
                  >
                    去修复
                  </Button>
                </li>
              ))}
            </ul>
          </Panel>
        )}

        {rawOpen && (
          <Panel
            title="原始 StrategyConfig"
            actions={
              <span className="flex items-center gap-2">
                <span className="text-xs text-ink-faint">API 实际收到的内容</span>
                <CopyButton copied={rawCopy.copied} onCopy={() => rawCopy.copy(rawJson)} />
              </span>
            }
          >
            <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-base-800 bg-base-950 px-3 py-2 font-mono text-xs leading-relaxed text-ink-mid">
              {rawJson}
            </pre>
          </Panel>
        )}
      </div>

      {/* 吸底保存操作条（移动端自动避让底部 4-Tab 栏，避免被遮挡或横向溢出） */}
      <footer className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-base-700 bg-base-900 px-3 py-2.5 shadow-raised md:bottom-0 md:-mx-4 md:rounded-none md:border-x-0 md:border-b-0 md:px-4 md:shadow-none lg:-mx-5 lg:px-5 2xl:-mx-6 2xl:px-6">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <SaveState saving={saving} dirty={dirty} isNew={isNew && state.id === 0} />
          {errorCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setShowErrors(true);
                const firstPath = Object.keys(validation?.errors ?? {})[0];
                if (firstPath) selectTab(tabForPath(firstPath));
              }}
              className="text-down hover:underline"
            >
              发现 {errorCount} 处校验问题，点击定位
            </button>
          )}
          {!errorCount && (
            <span className="hidden text-ink-faint sm:inline">
              快捷键{' '}
              <kbd className="num rounded border border-base-700 bg-base-850 px-1 py-0.5 text-[10px]">
                {SAVE_SHORTCUT}
              </kbd>{' '}
              保存草稿
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <StrategyCheckButton
            disabled={state.id === 0}
            title={
              state.id === 0
                ? '请先保存策略'
                : '用真实模型跑一遍完整决策链路，验证策略是否能正常工作（不会下单）'
            }
            onClick={() => {
              if (state.id === 0) return;
              setCheckOpen(true);
            }}
          />
          <Button
            variant="primary"
            onClick={() => void save().catch(() => undefined)}
            busy={saving}
            title={`保存修改（${SAVE_SHORTCUT}）`}
            disabled={!dirty && state.id > 0}
          >
            {!saving && <Save aria-hidden className="h-3.5 w-3.5" />}
            {saving ? '正在保存…' : isNew && state.id === 0 ? '创建策略' : '保存修改'}
          </Button>
        </div>
      </footer>

      {/* 删除确认弹窗 */}
      <Modal
        open={deleteOpen}
        onClose={() => (!deleting ? setDeleteOpen(false) : undefined)}
        title={`删除策略“${state.name}”`}
        width="max-w-lg"
        footer={
          <>
            <Button onClick={() => setDeleteOpen(false)} disabled={deleting}>
              取消
            </Button>
            <Button variant="danger" busy={deleting} onClick={() => void confirmDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        <div className="space-y-2.5">
          <div className="rounded-md border border-down/50 bg-down/10 px-3 py-2 text-base font-semibold text-down">
            此操作不可撤销。
          </div>
          <p className="text-sm leading-relaxed text-ink-mid">
            正在引用该策略的固定策略机器人将无法再启动（预检会直接阻断）。
          </p>
        </div>
      </Modal>

      <StrategyCheckModal
        open={checkOpen}
        onClose={() => setCheckOpen(false)}
        target={
          state.kind === 'ready' && state.id > 0
            ? {
                id: state.id,
                name: state.name,
                config: state.config,
                dirty,
                saveFirst: async () => {
                  const id = await save();
                  if (id === null) throw new Error('策略未能保存，体检已取消。');
                },
              }
            : null
        }
      />
    </TabsPrimitive.Root>
  );
}

const SaveState = memo(function SaveState({
  saving,
  dirty,
  isNew,
}: {
  saving: boolean;
  dirty: boolean;
  isNew: boolean;
}) {
  if (saving) {
    return (
      <Badge tone="accent">
        <LoaderCircle aria-hidden className="h-3 w-3 animate-spin" />
        正在保存…
      </Badge>
    );
  }
  if (dirty) {
    return (
      <Badge tone="warn" title={`修改只存在于这个页面，按 ${SAVE_SHORTCUT} 或点「保存修改」写入服务端`}>
        <TriangleAlert aria-hidden className="h-3 w-3" />
        有未保存的修改
      </Badge>
    );
  }
  if (isNew) return <Badge tone="accent">尚未创建</Badge>;
  return <Badge tone="up">已保存</Badge>;
});
