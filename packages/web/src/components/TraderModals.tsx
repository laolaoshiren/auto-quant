import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AI_MANAGED_PRESET_MODEL,
  AI_NATIVE_SAFETY_BOUNDS,
  DEFAULT_MANAGED_RISK_PROFILE,
  MANAGED_RISK_PROFILES,
  MANAGED_RISK_PROFILE_IDS,
  isAiDriven,
  isAiNative,
  usesManagedRiskProfile,
  usesModelPicker as modeUsesModelPicker,
  type ManagedRiskProfileId,
  type TraderMode,
} from '@aq/shared';
import { Activity, Bot, Check, Cpu, Flame, FlaskConical, Lock, Scale, Shield, TriangleAlert } from 'lucide-react';
import {
  api,
  type AiModelRow,
  type Catalog,
  type DiscoverModelsResult,
  type ExchangeAccountRow,
  type TraderRow,
} from '../lib/api';
import {
  AI_NATIVE_DEFAULT_PAPER_BALANCE,
  AI_NATIVE_LIVE_ACK_TEXT,
  AI_NATIVE_LOCKED_SEATBELTS,
  needsExperimentalLiveAck,
  resolveExperimentalLiveAckGate,
} from '../lib/aiNative';
import { MODE_LABEL } from '../lib/glossary';
import { exchangeShortLabel } from './ExchangeAccountChip';
import {
  Badge,
  Button,
  Collapsible,
  ErrorNote,
  Field,
  NumberInput,
  Select,
  SideDrawer,
  Spinner3,
  TextInput,
  cn,
} from './ui';
import { EquitySourceField, equityPayload, useExchangeEquity } from './EquitySourceField';
import { managedRiskProfileTitle } from './ManagedRiskProfileControl';

/* -------------------------------------------------------------------------- */
/*  Shared helpers & test contracts                                            */
/* -------------------------------------------------------------------------- */

/**
 * 提交时该给 `strategyId` 传什么 —— **AI 驱动模式一律 `null`**。
 */
export function strategyIdFor(mode: TraderMode, selected: number): number | null {
  return isAiDriven(mode) ? null : selected;
}

/**
 * 创建成功但服务端回 `equitySource: 'unavailable'` 时给操作员看的说明。
 */
export function baselineWarningFor(paperOnly: boolean): string {
  return paperOnly
    ? '机器人已创建，但没有填写模拟盘起始余额，起始权益被记为 0（运行时按默认模拟余额开仓）。补上起始余额之前，该机器人的收益率等业绩指标都没有意义。'
    : '机器人已创建，但未能从交易所读取钱包余额，起始权益被记为 0。在凭证可用之前，该机器人的收益率等业绩指标都没有意义。';
}

/**
 * 「厂商建议」模型（`new:<modelId>`）在本次弹窗里已经建过的记录 id。
 */
export function reusableModelId(
  createdModels: Readonly<Record<string, number>>,
  modelChoice: string,
): number | undefined {
  return modelChoice.startsWith('new:') ? createdModels[modelChoice] : undefined;
}

/**
 * 选中「厂商可用模型 / 建议」（`new:<modelId>`）需要临时创建模型记录时，决定它的 `baseUrl`。
 */
export function resolveNewModelBaseUrl(
  providerId: string,
  descriptorBaseUrl: string | undefined,
  existingModels: ReadonlyArray<Pick<AiModelRow, 'provider' | 'baseUrl' | 'hasKey'>>,
): string {
  const sameProvider = existingModels.filter((m) => m.provider === providerId && m.baseUrl.trim() !== '');
  const withKey = sameProvider.find((m) => m.hasKey);
  return (withKey?.baseUrl ?? sameProvider[0]?.baseUrl ?? descriptorBaseUrl ?? '').trim();
}

/**
 * 为同提供商自动创建的 `new:<modelId>` 模型记录挑选可复用密文 API Key 的来源模型 id。
 */
export function inheritKeyModelIdFor(
  providerId: string,
  existingModels: ReadonlyArray<Pick<AiModelRow, 'id' | 'provider' | 'hasKey'>>,
): number | undefined {
  return existingModels.find((m) => m.provider === providerId && m.hasKey)?.id;
}

/**
 * 选中交易所凭证后，运行模式（模拟盘 / 实盘）的默认与约束规则。
 */
export function accountDryRunPolicy(account: Pick<ExchangeAccountRow, 'exchange' | 'testnet'> | null): {
  defaultDryRun: boolean;
  paperDisabled: boolean;
  liveDisabled: boolean;
  isGateMainnet: boolean;
  isGateTestnet: boolean;
} {
  if (!account) {
    return {
      defaultDryRun: true,
      paperDisabled: false,
      liveDisabled: true,
      isGateMainnet: false,
      isGateTestnet: false,
    };
  }
  const isGateMainnet = account.exchange === 'gate' && !account.testnet;
  const isGateTestnet = account.exchange === 'gate' && account.testnet;
  return {
    defaultDryRun: account.exchange === 'gate' ? false : true,
    paperDisabled: account.exchange === 'gate',
    liveDisabled: false,
    isGateMainnet,
    isGateTestnet,
  };
}

/* -------------------------------------------------------------------------- */
/*  Shared drawer section header & risk profile comparison cards               */
/* -------------------------------------------------------------------------- */

const PROFILE_ICON: Record<ManagedRiskProfileId, typeof Shield> = {
  conservative: Shield,
  balanced: Scale,
  aggressive: Flame,
};

export function DrawerSectionHeader({
  step,
  title,
  hint,
}: {
  step: number;
  title: string;
  hint?: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="num flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent">
        {step}
      </span>
      <h3 className="text-xs font-semibold tracking-wider text-ink-hi">{title}</h3>
      {hint && <span className="text-[11px] text-ink-faint">{hint}</span>}
      <span aria-hidden className="h-px flex-1 bg-base-750" />
    </div>
  );
}

/**
 * 智能托管风控护栏对比卡片（零原生 radio，统一用 role="radio" 按钮实现）。
 */
export function RiskProfileComparisonCards({
  value,
  onChange,
  disabled = false,
}: {
  value: ManagedRiskProfileId;
  onChange: (next: ManagedRiskProfileId) => void;
  disabled?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label="智能托管风控护栏档位" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {MANAGED_RISK_PROFILE_IDS.map((id) => {
        const spec = MANAGED_RISK_PROFILES[id];
        const Icon = PROFILE_ICON[id];
        const active = value === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            title={managedRiskProfileTitle(id)}
            onClick={() => onChange(id)}
            className={cn(
              'flex flex-col gap-1.5 rounded-lg border p-2.5 text-left transition',
              active
                ? 'border-accent bg-accent/10 shadow-sm'
                : 'border-base-700 bg-base-850/70 hover:border-base-600 hover:bg-base-850',
              disabled && 'cursor-not-allowed opacity-55',
            )}
          >
            <div className="flex w-full items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-strong">
                <Icon aria-hidden className={cn('h-3.5 w-3.5', active ? 'text-accent' : 'text-ink-lo')} />
                {spec.label}
                {id === DEFAULT_MANAGED_RISK_PROFILE && (
                  <Badge tone="accent" className="px-1 py-0 text-[10px]">
                    默认
                  </Badge>
                )}
              </span>
              <span
                aria-hidden
                className={cn(
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                  active ? 'border-accent bg-accent text-white' : 'border-base-600 bg-base-900',
                )}
              >
                {active && <Check className="h-2.5 w-2.5" />}
              </span>
            </div>

            <div className="w-full space-y-0.5 border-t border-base-750/80 pt-1.5 text-[11px]">
              <div className="flex items-center justify-between text-ink-mid">
                <span>杠杆上限</span>
                <span className="num font-semibold text-ink-hi">
                  {spec.btcEthMaxLeverage}/{spec.altcoinMaxLeverage}x
                </span>
              </div>
              <div className="flex items-center justify-between text-ink-mid">
                <span>单笔 · 持仓</span>
                <span className="num font-semibold text-ink-hi">
                  {spec.riskPerTradePercent}% · {spec.maxPositions}仓
                </span>
              </div>
              <div className="flex items-center justify-between text-ink-lo">
                <span>日亏熔断</span>
                <span className="num">
                  {spec.maxDailyLossPercent}% · 保证金≤{spec.maxMarginUsage}%
                </span>
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Create a trader (SideDrawer)                                               */
/* -------------------------------------------------------------------------- */

const MODE_OPTIONS: ReadonlyArray<{
  id: TraderMode;
  label: string;
  desc: string;
  badge: string | null;
  badgeTone?: 'accent' | 'warn';
  icon: typeof Cpu;
}> = [
  {
    id: 'ai_managed',
    label: MODE_LABEL.ai_managed,
    desc: 'AI 自主选币与调参',
    badge: '推荐',
    badgeTone: 'accent',
    icon: Cpu,
  },
  {
    id: 'quant',
    label: MODE_LABEL.quant,
    desc: '零 LLM · 毫秒级量化引擎',
    badge: '0 Token',
    badgeTone: 'accent',
    icon: Activity,
  },
  {
    id: 'ai_native',
    label: `${MODE_LABEL.ai_native} · 实验`,
    desc: '15 工具自由决策 · 硬止损安全带',
    badge: '实验',
    badgeTone: 'warn',
    icon: FlaskConical,
  },
  {
    id: 'strategy',
    label: MODE_LABEL.strategy,
    desc: '按选定策略规则运行',
    badge: null,
    icon: Bot,
  },
];

export function NewTraderModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (trader: TraderRow) => void;
}) {
  const [accounts, setAccounts] = useState<ExchangeAccountRow[] | null>(null);
  const [models, setModels] = useState<AiModelRow[] | null>(null);
  const [strategyList, setStrategyList] = useState<Array<{ id: number; name: string }> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);

  const [name, setName] = useState('');
  const [exchangeAccountId, setExchangeAccountId] = useState<number | ''>('');
  const [paperBalance, setPaperBalance] = useState<string>('1000');
  const [dryRun, setDryRun] = useState(true);
  const [aiModelId, setAiModelId] = useState<number | ''>('');
  const [providerId, setProviderId] = useState<string>('');
  const [modelChoice, setModelChoice] = useState<string>('');
  const [modelQuery, setModelQuery] = useState<string>('');
  const [discovered, setDiscovered] = useState<Record<string, DiscoverModelsResult>>({});
  const [loadingProvider, setLoadingProvider] = useState<string | null>(null);
  const [strategyId, setStrategyId] = useState<number | ''>('');
  const [mode, setMode] = useState<TraderMode>('ai_managed');
  const [managedRiskProfile, setManagedRiskProfile] = useState<ManagedRiskProfileId>(
    DEFAULT_MANAGED_RISK_PROFILE,
  );
  const [cycleIntervalMinutes, setCycleIntervalMinutes] = useState(15);
  const [experimentalLiveAck, setExperimentalLiveAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baselineWarning, setBaselineWarning] = useState<string | null>(null);
  const [createdPending, setCreatedPending] = useState<TraderRow | null>(null);
  const createdModelsRef = useRef<Record<string, number>>({});

  const selectedAccountId = exchangeAccountId === '' ? 0 : Number(exchangeAccountId);
  const selectedAccount = accounts?.find((row) => row.id === selectedAccountId) ?? null;
  const runPolicy = accountDryRunPolicy(selectedAccount);
  const usesModelPicker = modeUsesModelPicker(mode);
  const isNativeMode = isAiNative(mode);
  const requiresLiveAck = needsExperimentalLiveAck({
    mode,
    exchangeAccountId: exchangeAccountId === '' ? null : Number(exchangeAccountId),
    accountTestnet: selectedAccount?.testnet,
  });
  const liveAckGate = resolveExperimentalLiveAckGate(requiresLiveAck, experimentalLiveAck);
  const equity = useExchangeEquity({
    open,
    exchangeAccountId: selectedAccountId,
    fallbackError: selectedAccount?.balanceError ?? null,
  });

  const handleModeChange = (nextMode: TraderMode) => {
    setMode(nextMode);
    setExperimentalLiveAck(false);
    setError(null);
    if (isAiNative(nextMode)) {
      // AI 原生实验模式默认严格落到纯模拟盘 + 100 USDT（与纯量化基准 1:1 公平赛马）
      setExchangeAccountId('');
      setDryRun(true);
      setPaperBalance(String(AI_NATIVE_DEFAULT_PAPER_BALANCE));
      setCycleIntervalMinutes(AI_NATIVE_SAFETY_BOUNDS.defaultCycleIntervalMinutes);
      setProviderId('');
      setModelChoice('');
      setAiModelId('');
      setModelQuery('');
      return;
    }
    if (isAiNative(mode) && paperBalance === String(AI_NATIVE_DEFAULT_PAPER_BALANCE)) {
      setPaperBalance('1000');
    }
    if (nextMode === 'ai_managed') {
      setProviderId('');
      setModelChoice('');
      setAiModelId('');
      setModelQuery('');
    } else if (nextMode === 'strategy' && modelChoice === '' && models && models.length > 0) {
      const preferred = catalog?.defaultAiModelId;
      const preselected =
        (preferred ? models.find((m) => m.id === preferred) : undefined) ?? models[0];
      if (preselected) {
        setProviderId(preselected.provider);
        setModelChoice(String(preselected.id));
        setAiModelId(preselected.id);
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoadError(null);
    setError(null);
    setBaselineWarning(null);
    setCreatedPending(null);
    setName('');
    setMode('ai_managed');
    setManagedRiskProfile(DEFAULT_MANAGED_RISK_PROFILE);
    setPaperBalance('1000');
    setCycleIntervalMinutes(15);
    setExperimentalLiveAck(false);
    createdModelsRef.current = {};
    void Promise.all([api.exchangeAccounts(), api.aiModels(), api.strategies(), api.catalog()])
      .then(([accountRows, modelRows, strategyRows, catalogData]) => {
        if (!alive) return;
        setAccounts(accountRows);
        setModels(modelRows);
        setStrategyList(strategyRows.map((s) => ({ id: s.id, name: s.name })));
        setCatalog(catalogData);
        setExchangeAccountId('');
        setDryRun(true);
        setModelQuery('');
        setProviderId('');
        setModelChoice('');
        setAiModelId('');
        if (strategyRows[0]) setStrategyId(strategyRows[0].id);
      })
      .catch((err: Error) => alive && setLoadError(err.message));
    return () => {
      alive = false;
    };
  }, [open]);

  const ready = accounts !== null && models !== null && strategyList !== null;
  const allProviders = catalog?.providers ?? [];
  const configuredProviderIds = new Set((models ?? []).map((m) => m.provider));
  const providers = allProviders
    .filter((p) => configuredProviderIds.has(p.id))
    .concat(
      [...configuredProviderIds]
        .filter((id) => !allProviders.some((p) => p.id === id))
        .map((id) => ({ id, label: id, models: [] as string[] })) as typeof allProviders,
    );
  const descriptor = providers.find((p) => p.id === providerId);
  const configuredModels = (models ?? []).filter((m) => m.provider === providerId);
  const providerDiscovery = providerId ? discovered[providerId] : undefined;
  const canDiscover = (models ?? []).some((m) => m.provider === providerId && m.hasKey);
  const discovering = providerId !== '' && loadingProvider === providerId;

  useEffect(() => {
    if (!open || !providerId) return;
    if (discovered[providerId]) return;
    const rows = (models ?? []).filter((m) => m.provider === providerId);
    const withKey = rows.find((m) => m.hasKey);
    if (!withKey) return;

    let alive = true;
    setLoadingProvider(providerId);
    api
      .discoverModels({
        provider: providerId,
        baseUrl: withKey.baseUrl,
        apiKey: '',
        modelId: withKey.id,
      })
      .then((result) => {
        if (alive) setDiscovered((prev) => ({ ...prev, [providerId]: result }));
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setLoadingProvider(null);
      });
    return () => {
      alive = false;
    };
  }, [open, providerId, models, discovered]);

  const availableModels = (() => {
    const configured = new Set(configuredModels.map((m) => m.model));
    const fromApi = providerDiscovery?.ok ? providerDiscovery.models.map((m) => m.id) : null;
    const source = fromApi ?? descriptor?.models ?? [];
    return { ids: source.filter((id) => !configured.has(id)), live: fromApi !== null };
  })();

  const modelQueryText = modelQuery.trim().toLowerCase();
  const shownConfigured = modelQueryText
    ? configuredModels.filter(
        (m) => m.label.toLowerCase().includes(modelQueryText) || m.model.toLowerCase().includes(modelQueryText),
      )
    : configuredModels;
  const shownAvailable = modelQueryText
    ? availableModels.ids.filter((id) => id.toLowerCase().includes(modelQueryText))
    : availableModels.ids;

  const missing = useMemo(() => {
    const gaps: string[] = [];
    if (mode === 'strategy' && models && models.length === 0) gaps.push('AI 模型');
    if (!isAiDriven(mode) && strategyList && strategyList.length === 0) gaps.push('策略');
    return gaps;
  }, [models, strategyList, mode]);

  const finishPending = () => {
    if (!createdPending) return;
    const trader = createdPending;
    setCreatedPending(null);
    setBaselineWarning(null);
    setName('');
    onCreated(trader);
  };

  const submit = async () => {
    if (busy) return;
    if (createdPending) return finishPending();
    setError(null);
    setBaselineWarning(null);
    if (!name.trim()) return setError('请为机器人起个名字。');
    if (mode === 'strategy' && modelChoice === '') return setError('请选择 AI 模型。');
    if (!isAiDriven(mode) && strategyId === '') return setError('请选择策略。');
    if (!Number.isFinite(cycleIntervalMinutes) || cycleIntervalMinutes < 1 || cycleIntervalMinutes > 1440) {
      return setError('决策周期必须在 1 至 1440 分钟之间。');
    }
    if (!dryRun && exchangeAccountId === '') {
      return setError('实盘模式必须绑定交易所账户。没有账户的机器人只能以模拟盘运行。');
    }
    if (runPolicy.isGateMainnet && dryRun) {
      return setError('Gate 正式网无本地模拟盘 —— 请切换为实盘，或绑定 Gate 测试网账户 / 不绑账户（纯模拟盘）。');
    }
    if (!liveAckGate.canSubmit) {
      return setError('请先勾选「AI 原生」实验模式实盘风险确认框后再提交。');
    }
    const paperAmount =
      exchangeAccountId === '' && paperBalance.trim() !== '' ? Number(paperBalance) : 0;
    if (exchangeAccountId === '' && paperBalance.trim() !== '') {
      if (!Number.isFinite(paperAmount) || paperAmount <= 0) {
        return setError('模拟盘起始余额必须是一个大于 0 的数字。');
      }
      if (paperAmount < 10) {
        return setError('模拟盘起始余额太小（至少 10 USDT）—— 低于这个数任何仓位都会被最小下单量拒绝。');
      }
      if (paperAmount > 1_000_000_000) {
        return setError('模拟盘起始余额过大（上限 10 亿）。');
      }
    }

    setBusy(true);
    try {
      let resolvedModelId: number | undefined;
      if (usesModelPicker && modelChoice !== '') {
        resolvedModelId = Number(aiModelId);
        const reused = reusableModelId(createdModelsRef.current, modelChoice);
        if (reused !== undefined) {
          resolvedModelId = reused;
        } else if (modelChoice.startsWith('new:')) {
          const modelId = modelChoice.slice(4);
          const existingSame = configuredModels.find((m) => m.model === modelId);
          if (existingSame) {
            resolvedModelId = existingSame.id;
          } else {
            const resolvedBaseUrl = resolveNewModelBaseUrl(providerId, descriptor?.baseUrl, models ?? []);
            const inheritFromId = inheritKeyModelIdFor(providerId, models ?? []);
            const created = await api.createAiModel({
              provider: providerId,
              label: `${descriptor?.label ?? providerId} · ${modelId}`,
              model: modelId,
              baseUrl: resolvedBaseUrl,
              apiKey: '',
              ...(inheritFromId !== undefined ? { inheritKeyFromModelId: inheritFromId } : {}),
            });
            resolvedModelId = created.id;
            createdModelsRef.current = { ...createdModelsRef.current, [modelChoice]: created.id };
          }
        }
      }

      const manualEquity = equityPayload(equity);
      const trader = await api.createTrader({
        name: name.trim(),
        exchangeAccountId: exchangeAccountId === '' ? null : Number(exchangeAccountId),
        ...(resolvedModelId !== undefined ? { aiModelId: resolvedModelId } : {}),
        strategyId: strategyIdFor(mode, Number(strategyId)),
        mode,
        ...(usesManagedRiskProfile(mode) ? { managedRiskProfile } : {}),
        cycleIntervalMinutes,
        ...(manualEquity !== undefined ? { initialEquity: manualEquity } : {}),
        ...(exchangeAccountId === '' && paperAmount > 0
          ? { paperStartingBalance: paperAmount }
          : {}),
        ...liveAckGate.payloadField,
        dryRun,
      });

      if (trader.equitySource === 'unavailable') {
        setCreatedPending({ ...trader, isRunning: false });
        setBaselineWarning(baselineWarningFor(exchangeAccountId === ''));
        return;
      }

      onCreated({ ...trader, isRunning: false });
      setName('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const defaultPaperPlaceholder = isNativeMode ? String(AI_NATIVE_DEFAULT_PAPER_BALANCE) : '1000';
  const section3Summary = `每 ${cycleIntervalMinutes}m · ${
    exchangeAccountId === ''
      ? `模拟本金 ${paperBalance.trim() || defaultPaperPlaceholder} USDT`
      : equity.manual
        ? `手动基准 ${equity.value} USDT`
        : '自动读取钱包'
  }`;

  return (
    <SideDrawer
      open={open}
      onClose={createdPending ? finishPending : onClose}
      title="新建机器人"
      description="分三步设定运行模式、账户护栏与资金参数，创建后默认待命。"
      width="max-w-2xl"
      footer={
        createdPending ? (
          <Button variant="primary" onClick={finishPending}>
            完成
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={submit}
              busy={busy}
              disabled={!ready || missing.length > 0 || !liveAckGate.canSubmit}
            >
              创建机器人
            </Button>
          </>
        )
      }
    >
      {!ready && !loadError && <Spinner3 label="正在加载凭证与策略" />}

      {loadError && <ErrorNote>{loadError}</ErrorNote>}

      {ready && (
        <div className="space-y-5">
          {/* ① 基础与运行模式 */}
          <section className="space-y-3">
            <DrawerSectionHeader step={1} title="基础与运行模式" />

            <Field label="机器人名称">
              <TextInput
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：ETH 动量 · 智能托管"
                autoFocus
              />
            </Field>

            <Field label="智能体运行模式">
              <div role="radiogroup" aria-label="运行模式" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {MODE_OPTIONS.map((option) => {
                  const active = mode === option.id;
                  const Icon = option.icon;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => handleModeChange(option.id)}
                      className={cn(
                        'flex flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition',
                        active
                          ? option.id === 'ai_native'
                            ? "border-violet-400 bg-violet-500/12 shadow-sm [[data-skin='light']_&]:border-violet-600 [[data-skin='light']_&]:bg-violet-500/10"
                            : 'border-accent bg-accent/10 shadow-sm'
                          : 'border-base-700 bg-base-850/60 hover:border-base-600 hover:bg-base-850',
                      )}
                    >
                      <span className="flex w-full items-center justify-between gap-1.5">
                        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-strong">
                          <Icon
                            aria-hidden
                            className={cn(
                              'h-3.5 w-3.5',
                              active
                                ? option.id === 'ai_native'
                                  ? "text-violet-300 [[data-skin='light']_&]:text-violet-700"
                                  : 'text-accent'
                                : 'text-ink-lo',
                            )}
                          />
                          {option.label}
                        </span>
                        {option.badge && <Badge tone={option.badgeTone ?? 'accent'}>{option.badge}</Badge>}
                      </span>
                      <span className="truncate text-xs text-ink-lo">{option.desc}</span>
                    </button>
                  );
                })}
              </div>
            </Field>

            <Field
              label="资金模式（创建后固定）"
              hint={
                runPolicy.isGateMainnet
                  ? 'Gate 正式网无本地模拟盘，仅支持实盘。'
                  : runPolicy.isGateTestnet
                    ? 'Gate 测试网使用虚拟资金真实撮合。'
                    : runPolicy.liveDisabled
                      ? '需在下方绑定交易所账户后才可切换为实盘。'
                      : '模拟盘零真实风险；实盘将连接绑定交易所下单。'
              }
            >
              <div role="radiogroup" aria-label="资金模式" className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  role="radio"
                  aria-checked={dryRun}
                  disabled={runPolicy.paperDisabled}
                  onClick={() => setDryRun(true)}
                  className={cn(
                    'flex items-center justify-between rounded-lg border px-3 py-2 text-left transition',
                    dryRun
                      ? 'border-accent bg-accent/10 text-ink-strong'
                      : 'border-base-700 bg-base-850/60 text-ink-mid hover:border-base-600',
                    runPolicy.paperDisabled && 'cursor-not-allowed opacity-40',
                  )}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold">{runPolicy.isGateTestnet ? '本地模拟' : '模拟盘'}</div>
                    <div className="truncate text-[11px] text-ink-lo">本地撮合 · 零资金风险</div>
                  </div>
                  <span
                    aria-hidden
                    className={cn(
                      'h-2.5 w-2.5 shrink-0 rounded-full border',
                      dryRun ? 'border-accent bg-accent' : 'border-base-600',
                    )}
                  />
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={!dryRun}
                  disabled={runPolicy.liveDisabled}
                  onClick={() => setDryRun(false)}
                  className={cn(
                    'flex items-center justify-between rounded-lg border px-3 py-2 text-left transition',
                    !dryRun
                      ? runPolicy.isGateTestnet
                        ? 'border-accent bg-accent/10 text-ink-strong'
                        : 'border-warn bg-warn/10 text-ink-strong'
                      : 'border-base-700 bg-base-850/60 text-ink-mid hover:border-base-600',
                    runPolicy.liveDisabled && 'cursor-not-allowed opacity-40',
                  )}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold">{runPolicy.isGateTestnet ? '测试网' : '实盘'}</div>
                    <div className="truncate text-[11px] text-ink-lo">
                      {runPolicy.isGateTestnet ? '虚拟资金真实撮合' : '真实资金 · 实盘交易'}
                    </div>
                  </div>
                  <span
                    aria-hidden
                    className={cn(
                      'h-2.5 w-2.5 shrink-0 rounded-full border',
                      !dryRun
                        ? runPolicy.isGateTestnet
                          ? 'border-accent bg-accent'
                          : 'border-warn bg-warn'
                        : 'border-base-600',
                    )}
                  />
                </button>
              </div>
            </Field>
          </section>

          {/* ② 账户与风控护栏 */}
          <section className="space-y-3 border-t border-base-750 pt-4">
            <DrawerSectionHeader step={2} title="账户与风控护栏" />

            <Field label="交易所账户" hint="不绑账户则自动运行纯本地模拟盘；绑定后可切换为实盘。">
              <Select
                value={exchangeAccountId}
                onChange={(e) => {
                  setExperimentalLiveAck(false);
                  if (e.target.value === '') {
                    setExchangeAccountId('');
                    setDryRun(true);
                    return;
                  }
                  const nextId = Number(e.target.value);
                  setExchangeAccountId(nextId);
                  const nextAccount = accounts?.find((row) => row.id === nextId) ?? null;
                  const policy = accountDryRunPolicy(nextAccount);
                  if (policy.paperDisabled || policy.isGateTestnet) {
                    setDryRun(policy.defaultDryRun);
                  }
                }}
              >
                <option value="">不绑账户（纯模拟盘）</option>
                {accounts?.map((account) => (
                  <option key={account.id} value={account.id}>
                    {exchangeShortLabel(account.exchange)} · {account.label} ·{' '}
                    {account.testnet ? '测试网' : '主网'}
                  </option>
                ))}
              </Select>
              {accounts && accounts.length === 0 && (
                <p className="mt-1 text-xs text-ink-lo">
                  当前未绑定交易所凭证，可直接创建纯模拟盘；如需实盘交易，请先
                  <Link to="/exchanges" onClick={onClose} className="ml-1 font-semibold text-accent underline">
                    前往交易所页添加凭证
                  </Link>
                  。
                </p>
              )}
            </Field>

            {usesManagedRiskProfile(mode) && (
              <div className="space-y-2.5 rounded-lg border border-base-750 bg-base-850/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-ink-hi">
                    {mode === 'quant'
                      ? '纯量化风控护栏档位（零 LLM · 运行中可随时热切换）'
                      : '智能托管护栏档位对比（运行中可随时热切换）'}
                  </span>
                  {mode === 'quant' ? (
                    <Badge tone="up" className="num">
                      零 LLM · 确定性引擎
                    </Badge>
                  ) : modelChoice === '' ? (
                    <span className="inline-flex items-center gap-1.5 text-ink-lo">
                      默认预设
                      <Badge tone="accent" className="num">
                        {AI_MANAGED_PRESET_MODEL}
                      </Badge>
                    </span>
                  ) : (
                    <Badge tone="accent">自定义模型赛马</Badge>
                  )}
                </div>
                <RiskProfileComparisonCards
                  value={managedRiskProfile}
                  onChange={setManagedRiskProfile}
                />
                {mode === 'ai_managed' && (
                  <div className="space-y-2 border-t border-base-750/80 pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                      <span className="font-medium text-ink-hi">AI 模型（可选 · 支持多模型赛马）</span>
                      {modelChoice === '' && (
                        <Badge tone="accent" className="num">
                          默认 {AI_MANAGED_PRESET_MODEL}
                        </Badge>
                      )}
                    </div>
                    <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
                      <Field label="模型厂商">
                        <Select
                          value={providerId}
                          onChange={(e) => {
                            setProviderId(e.target.value);
                            setModelChoice('');
                            setModelQuery('');
                            setAiModelId('');
                          }}
                        >
                          <option value="">使用系统默认预设模型</option>
                          {providers.map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.label}
                              {(() => {
                                const n = (models ?? []).filter((m) => m.provider === provider.id).length;
                                return n > 0 ? `（已配 ${n} 个）` : '';
                              })()}
                            </option>
                          ))}
                        </Select>
                      </Field>

                      <Field label="模型">
                        <Select
                          value={modelChoice}
                          disabled={!providerId}
                          onChange={(e) => {
                            const value = e.target.value;
                            setModelChoice(value);
                            setAiModelId(value === '' || value.startsWith('new:') ? '' : Number(value));
                          }}
                        >
                          <option value="">
                            {providerId ? '使用系统默认预设模型' : '已选用系统预设模型'}
                          </option>
                          {shownConfigured.length > 0 && (
                            <optgroup label="已配置">
                              {shownConfigured.map((model) => (
                                <option key={model.id} value={model.id}>
                                  {model.label} · {model.model}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {shownAvailable.length > 0 && (
                            <optgroup label={availableModels.live ? '厂商可用模型' : '厂商建议'}>
                              {shownAvailable.map((id) => (
                                <option key={id} value={'new:' + id}>
                                  {id}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </Select>
                      </Field>
                    </div>
                    {providerId && (
                      <div className="flex items-center gap-1.5">
                        <TextInput
                          value={modelQuery}
                          onChange={(event) => setModelQuery(event.target.value)}
                          placeholder="快速筛选当前厂商模型…"
                          aria-label="搜索模型"
                          className="h-8 text-xs"
                        />
                        {modelQuery && (
                          <Button size="sm" onClick={() => setModelQuery('')}>
                            清空
                          </Button>
                        )}
                      </div>
                    )}
                    <p className="text-[11px] text-ink-faint">
                      留空即走系统默认预设模型（{AI_MANAGED_PRESET_MODEL}）；也可任选已配置模型与实盘同档位赛马对照。
                      {providers.length === 0 && (
                        <Link to="/models" onClick={onClose} className="ml-1 font-medium text-accent underline">
                          前往添加更多模型 →
                        </Link>
                      )}
                    </p>
                  </div>
                )}
                {mode === 'quant' && (
                  <p className="text-[11px] leading-relaxed text-ink-lo">
                    复用 AI500 雷达与 WFO 验证的 2.2×ATR 止损 / 4.5R Maker 止盈 / 30s 机械保本追踪，不调用任何大模型，延迟 &lt;10ms、零 Token 成本。
                  </p>
                )}
              </div>
            )}

            {isNativeMode && (
              <div className="space-y-3 rounded-lg border border-violet-500/30 bg-base-850/45 p-3 [[data-skin='light']_&]:border-violet-700/25">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                    <FlaskConical aria-hidden className="h-3.5 w-3.5 text-violet-300 [[data-skin='light']_&]:text-violet-700" />
                    AI 原生 · 物理安全带与模型选择
                  </span>
                  <Badge tone="warn">默认模拟盘 {AI_NATIVE_DEFAULT_PAPER_BALANCE} USDT</Badge>
                </div>

                <p className="text-[11px] leading-relaxed text-ink-lo">
                  无需绑定固定策略或三档托管护栏：模型可自由调用 15 个内置确定性工具（筛币、指标、盘口滑点、下单计算、组合压测、实时情报、策略手册），仅受以下不可绕过的防爆仓硬边界约束。
                </p>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <Badge tone="muted" className="num">
                    最多 {AI_NATIVE_SAFETY_BOUNDS.maxPositions} 仓
                  </Badge>
                  <Badge tone="muted" className="num">
                    杠杆 ≤ {AI_NATIVE_SAFETY_BOUNDS.maxLeverage}x
                  </Badge>
                  <Badge tone="muted" className="num">
                    单笔风险 ≤ {AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct}%
                  </Badge>
                  <Badge tone="muted" className="num">
                    24h ≥ ${(AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd / 1_000_000).toFixed(0)}M
                  </Badge>
                  <Badge tone="muted" className="num">
                    日亏 {AI_NATIVE_SAFETY_BOUNDS.defaultDailyLossPct}% / 回撤 {AI_NATIVE_SAFETY_BOUNDS.defaultTotalDrawdownPct}%
                  </Badge>
                  {AI_NATIVE_LOCKED_SEATBELTS.map((item) => (
                    <span
                      key={item.label}
                      title={item.title}
                      className="inline-flex items-center gap-1 rounded border border-base-700 bg-base-900/70 px-1.5 py-0.5 text-[10.5px] text-ink-mid"
                    >
                      <Lock aria-hidden className="h-2.5 w-2.5 text-ink-faint" />
                      {item.label}
                    </span>
                  ))}
                </div>

                {/* 可选 AI 模型选择器（留空 = 使用系统预设模型，便于多模型赛马） */}
                <div className="space-y-2 border-t border-base-750/80 pt-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                    <span className="font-medium text-ink-hi">AI 模型（可选 · 支持多模型赛马）</span>
                    {modelChoice === '' && (
                      <Badge tone="accent" className="num">
                        默认 {AI_MANAGED_PRESET_MODEL}
                      </Badge>
                    )}
                  </div>
                  <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
                    <Field label="模型厂商">
                      <Select
                        value={providerId}
                        onChange={(e) => {
                          setProviderId(e.target.value);
                          setModelChoice('');
                          setModelQuery('');
                          setAiModelId('');
                        }}
                      >
                        <option value="">使用系统默认预设模型</option>
                        {providers.map((provider) => (
                          <option key={provider.id} value={provider.id}>
                            {provider.label}
                            {(() => {
                              const n = (models ?? []).filter((m) => m.provider === provider.id).length;
                              return n > 0 ? `（已配 ${n} 个）` : '';
                            })()}
                          </option>
                        ))}
                      </Select>
                    </Field>

                    <Field label="模型">
                      <Select
                        value={modelChoice}
                        disabled={!providerId}
                        onChange={(e) => {
                          const value = e.target.value;
                          setModelChoice(value);
                          setAiModelId(value === '' || value.startsWith('new:') ? '' : Number(value));
                        }}
                      >
                        <option value="">
                          {providerId ? '使用系统默认预设模型' : '已选用系统预设模型'}
                        </option>
                        {shownConfigured.length > 0 && (
                          <optgroup label="已配置">
                            {shownConfigured.map((model) => (
                              <option key={model.id} value={model.id}>
                                {model.label} · {model.model}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {shownAvailable.length > 0 && (
                          <optgroup label={availableModels.live ? '厂商可用模型' : '厂商建议'}>
                            {shownAvailable.map((id) => (
                              <option key={id} value={'new:' + id}>
                                {id}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </Select>
                    </Field>
                  </div>
                  {providerId && (
                    <div className="flex items-center gap-1.5">
                      <TextInput
                        value={modelQuery}
                        onChange={(event) => setModelQuery(event.target.value)}
                        placeholder="快速筛选当前厂商模型…"
                        aria-label="搜索模型"
                        className="h-8 text-xs"
                      />
                      {modelQuery && (
                        <Button size="sm" onClick={() => setModelQuery('')}>
                          清空
                        </Button>
                      )}
                    </div>
                  )}
                  <p className="text-[11px] text-ink-faint">
                    留空即走系统默认预设模型（{AI_MANAGED_PRESET_MODEL}）；也可任选已配置模型创建多台机器人同起点赛马。
                    {providers.length === 0 && (
                      <Link to="/models" onClick={onClose} className="ml-1 font-medium text-accent underline">
                        前往添加更多模型 →
                      </Link>
                    )}
                  </p>
                </div>

                {requiresLiveAck && (
                  <div
                    role="alert"
                    className="space-y-2 rounded-md border border-warn/60 bg-warn/12 px-3 py-2.5 text-xs text-warn"
                  >
                    <div className="flex items-start gap-2 font-semibold">
                      <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        已绑定真实主网交易所账户（{selectedAccount?.label ?? `#${exchangeAccountId}`}）—— 强烈建议先用纯模拟盘 100 USDT 验证至少 2 周或使用小资金隔离子账号。
                      </span>
                    </div>
                    <label className="flex cursor-pointer items-start gap-2 rounded border border-warn/35 bg-base-950/60 px-2.5 py-2 text-xs leading-relaxed text-ink-hi">
                      <input
                        type="checkbox"
                        checked={experimentalLiveAck}
                        onChange={(e) => setExperimentalLiveAck(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-amber-500"
                      />
                      <span>{AI_NATIVE_LIVE_ACK_TEXT}</span>
                    </label>
                  </div>
                )}
              </div>
            )}

            {!isAiDriven(mode) && (
              <div className="space-y-3 rounded-lg border border-base-750 bg-base-850/40 p-3">
                {missing.length > 0 && (
                  <div className="rounded-md border border-warn/50 bg-warn/10 px-3 py-2 text-xs leading-relaxed text-warn">
                    <span>
                      「固定策略」模式需要先添加{missing.join('、')}（或切回上方「智能托管」直接开箱使用）：
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-3">
                      {usesModelPicker && models && models.length === 0 && (
                        <Link to="/models" onClick={onClose} className="font-semibold underline">
                          前往 AI 模型页添加模型 →
                        </Link>
                      )}
                      {strategyList && strategyList.length === 0 && (
                        <Link to="/strategy" onClick={onClose} className="font-semibold underline">
                          前往策略工作室创建策略 →
                        </Link>
                      )}
                      {accounts && accounts.length === 0 && (
                        <Link to="/exchanges" onClick={onClose} className="font-semibold underline">
                          前往交易所页添加凭证 →
                        </Link>
                      )}
                    </span>
                  </div>
                )}

                <Field label="交易策略">
                  <Select
                    value={strategyId}
                    disabled={!strategyList || strategyList.length === 0}
                    onChange={(e) => setStrategyId(e.target.value === '' ? '' : Number(e.target.value))}
                  >
                    {(!strategyList || strategyList.length === 0) && <option value="">暂无可用策略</option>}
                    {strategyList?.map((strategy) => (
                      <option key={strategy.id} value={strategy.id}>
                        {strategy.name}
                      </option>
                    ))}
                  </Select>
                </Field>

                {usesModelPicker && (
                  <div className="space-y-2">
                    <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
                      <Field label="模型厂商">
                        <Select
                          value={providerId}
                          disabled={providers.length === 0}
                          onChange={(e) => {
                            setProviderId(e.target.value);
                            setModelChoice('');
                            setModelQuery('');
                            setAiModelId('');
                          }}
                        >
                          <option value="">{providers.length === 0 ? '暂无已配厂商' : '请选择厂商'}</option>
                          {providers.map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.label}
                              {(() => {
                                const n = (models ?? []).filter((m) => m.provider === provider.id).length;
                                return n > 0 ? `（已配 ${n} 个）` : '';
                              })()}
                            </option>
                          ))}
                        </Select>
                      </Field>

                      <Field label="模型">
                        <Select
                          value={modelChoice}
                          disabled={!providerId}
                          onChange={(e) => {
                            const value = e.target.value;
                            setModelChoice(value);
                            setAiModelId(value.startsWith('new:') ? '' : Number(value));
                          }}
                        >
                          <option value="">{providerId ? '请选择模型' : '先选模型厂商'}</option>
                          {shownConfigured.length > 0 && (
                            <optgroup label="已配置">
                              {shownConfigured.map((model) => (
                                <option key={model.id} value={model.id}>
                                  {model.label} · {model.model}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {shownAvailable.length > 0 && (
                            <optgroup label={availableModels.live ? '厂商可用模型' : '厂商建议'}>
                              {shownAvailable.map((id) => (
                                <option key={id} value={'new:' + id}>
                                  {id}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </Select>
                      </Field>
                    </div>

                    {providerId && (
                      <div className="flex items-center gap-1.5">
                        <TextInput
                          value={modelQuery}
                          onChange={(event) => setModelQuery(event.target.value)}
                          placeholder="快速筛选当前厂商模型…"
                          aria-label="搜索模型"
                          className="h-8 text-xs"
                        />
                        {modelQuery && (
                          <Button size="sm" onClick={() => setModelQuery('')}>
                            清空
                          </Button>
                        )}
                      </div>
                    )}

                    {discovering && <p className="text-xs text-ink-faint">正在读取可用模型…</p>}
                    {!discovering && providerId && availableModels.live && (
                      <p className="text-xs text-ink-faint">已配置模型在前，厂商可用模型在后（选择后者将自动建记录）。</p>
                    )}
                    {modelQuery && shownConfigured.length === 0 && shownAvailable.length === 0 && (
                      <p className="text-xs text-ink-faint">没有匹配「{modelQuery}」的模型。</p>
                    )}
                    {providerId && !discovering && providerDiscovery && !providerDiscovery.ok && (
                      <p className="text-xs text-warn">{providerDiscovery.message}</p>
                    )}
                    {providerId && !discovering && !providerDiscovery && !canDiscover && (
                      <p className="text-xs text-ink-faint">
                        该厂商尚未配置密钥，无法拉取实时模型列表。
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* ③ 资金与高级启动参数（可折叠） */}
          <section className="space-y-3 border-t border-base-750 pt-4">
            <DrawerSectionHeader step={3} title="资金与高级启动参数" />

            <Collapsible title="展开修改起始资金与决策周期" meta={section3Summary} defaultOpen={false}>
              <div className="space-y-3">
                <Field label="决策周期（分钟）" hint="每轮向模型或策略请求决策的时间间隔。">
                  <NumberInput value={cycleIntervalMinutes} onValueChange={setCycleIntervalMinutes} step={1} />
                </Field>

                {exchangeAccountId === '' ? (
                  <Field label="模拟盘起始余额（USDT）" hint="纯模拟盘本金，收益率以此为基准。">
                    <TextInput
                      value={paperBalance}
                      onChange={(e) => setPaperBalance(e.target.value)}
                      inputMode="decimal"
                      placeholder={defaultPaperPlaceholder}
                    />
                  </Field>
                ) : (
                  <EquitySourceField state={equity} />
                )}
              </div>
            </Collapsible>
          </section>

          {baselineWarning && (
            <div className="rounded-md border border-warn/50 bg-warn/10 px-3 py-2 text-sm text-warn">
              <span className="font-semibold">权益基准为 0。</span> {baselineWarning}
            </div>
          )}

          {error && <ErrorNote>{error}</ErrorNote>}

          <p className="text-xs text-ink-faint">
            创建后默认处于停止状态；点击「启动」时会自动执行时钟、连通性与模型预检。
          </p>
        </div>
      )}
    </SideDrawer>
  );
}
