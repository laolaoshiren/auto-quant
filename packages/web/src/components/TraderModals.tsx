import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AI_NATIVE_SAFETY_BOUNDS,
  DEFAULT_MANAGED_RISK_PROFILE,
  DEFAULT_MOMENTUM_SNIPER_PROFILE,
  DEFAULT_PORTFOLIO_QUANT_PROFILE,
  MANAGED_RISK_PROFILES,
  MANAGED_RISK_PROFILE_IDS,
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_DEFAULT_CYCLE_MINUTES,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  MOMENTUM_SNIPER_PROFILES,
  PORTFOLIO_QUANT_BRAND_NAME,
  PORTFOLIO_QUANT_DEFAULT_CYCLE_MINUTES,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  PORTFOLIO_QUANT_PROFILES,
  PORTFOLIO_QUANT_PROFILE_IDS,
  isAiDriven,
  isAiNative,
  isManagedRiskProfileId,
  isMomentumSniper,
  isPortfolioQuant,
  isPortfolioQuantProfileId,
  momentumSniperProfileFor,
  portfolioQuantProfileFor,
  usesManagedRiskProfile,
  usesModelPicker as modeUsesModelPicker,
  type ManagedRiskProfileId,
  type PortfolioQuantProfileId,
  type TraderMode,
  type TraderRiskProfileId,
} from '@aq/shared';
import { Activity, Bot, Check, Cpu, Crosshair, Flame, FlaskConical, Layers, Lock, Scale, Shield, Sparkles, TriangleAlert } from 'lucide-react';
import {
  api,
  type AiModelRow,
  type AiProviderRow,
  type Catalog,
  type ExchangeAccountRow,
  type TraderRow,
} from '../lib/api';
import { buildCascadeGroups, findDefaultCascadeModel, resolveRequiredModelId, splitModelLeaf } from '../lib/modelCascade';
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
  Toggle,
  cn,
} from './ui';
import { EquitySourceField, equityPayload, useExchangeEquity } from './EquitySourceField';
import { managedRiskProfileTitle } from './ManagedRiskProfileControl';
import { ModelCascadePicker } from './ModelCascadePicker';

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

const PROFILE_ICON: Record<PortfolioQuantProfileId, typeof Shield> = {
  adaptive: Sparkles,
  conservative: Shield,
  balanced: Scale,
  aggressive: Flame,
};

/**
 * 切换运行模式时安全对齐风险档位：
 * - 切入 `portfolio_quant` 时保留已有有效 V4 档位（或使用旗舰默认 `'adaptive'`）；
 * - 切入 `ai_managed` / `quant` 等非 V4 模式时，将 V4 专属 `'adaptive'` 安全重置回 `'balanced'`，
 *   确保非 V4 模式永远不可能提交 `'adaptive'`。
 */
export function normalizeRiskProfileForMode(
  current: TraderRiskProfileId,
  nextMode: TraderMode,
): TraderRiskProfileId {
  if (isPortfolioQuant(nextMode)) {
    return isPortfolioQuantProfileId(current) ? current : DEFAULT_PORTFOLIO_QUANT_PROFILE;
  }
  return isManagedRiskProfileId(current) ? current : DEFAULT_MANAGED_RISK_PROFILE;
}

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
 * 风险护栏对比卡片（零原生 radio，统一用 role="radio" 按钮实现）：
 * - V4 组合量化：2×2 四档网格，`智能动态 · 旗舰` 置首并带「旗舰推荐」标签；
 * - 智能托管 / 纯量化：严格维持原 1×3 三档网格零改动。
 */
export function RiskProfileComparisonCards({
  value,
  onChange,
  mode,
  disabled = false,
}: {
  value: TraderRiskProfileId;
  onChange: (next: TraderRiskProfileId) => void;
  mode?: TraderMode;
  disabled?: boolean;
}) {
  const isV4 = mode !== undefined && isPortfolioQuant(mode);
  if (isV4) {
    return (
      <div
        role="radiogroup"
        aria-label={`${PORTFOLIO_QUANT_BRAND_NAME}风控档位`}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {PORTFOLIO_QUANT_PROFILE_IDS.map((id) => {
          const v4 = PORTFOLIO_QUANT_PROFILES[id];
          const Icon = PROFILE_ICON[id];
          const active = value === id;
          const isFlagship = id === 'adaptive';
          const targetVolPct = Math.round(v4.targetPortAnnVol * 100);
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={disabled}
              title={managedRiskProfileTitle(id, mode)}
              onClick={() => onChange(id)}
              className={cn(
                'flex flex-col gap-1.5 rounded-lg border p-2.5 text-left transition',
                active
                  ? isFlagship
                    ? "border-indigo-400 bg-indigo-500/12 shadow-sm [[data-skin='light']_&]:border-indigo-600 [[data-skin='light']_&]:bg-indigo-500/10"
                    : 'border-accent bg-accent/10 shadow-sm'
                  : isFlagship
                    ? "border-indigo-400/35 bg-base-850/75 hover:border-indigo-400/60 hover:bg-base-850 [[data-skin='light']_&]:border-indigo-600/30 [[data-skin='light']_&]:hover:border-indigo-600/55"
                    : 'border-base-700 bg-base-850/70 hover:border-base-600 hover:bg-base-850',
                disabled && 'cursor-not-allowed opacity-55',
              )}
            >
              <div className="flex w-full items-center justify-between gap-1.5">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-ink-strong">
                  <Icon
                    aria-hidden
                    className={cn(
                      'h-3.5 w-3.5 shrink-0',
                      isFlagship
                        ? "text-indigo-300 [[data-skin='light']_&]:text-indigo-700"
                        : active
                          ? 'text-accent'
                          : 'text-ink-lo',
                    )}
                  />
                  <span className="truncate">{v4.label}</span>
                  {isFlagship && (
                    <span className="shrink-0 rounded border border-indigo-400/45 bg-indigo-500/16 px-1 py-0 text-[10px] font-medium leading-tight text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:bg-indigo-500/12 [[data-skin='light']_&]:text-indigo-800">
                      旗舰推荐
                    </span>
                  )}
                </span>
                <span
                  aria-hidden
                  className={cn(
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                    active
                      ? isFlagship
                        ? "border-indigo-400 bg-indigo-500 text-white [[data-skin='light']_&]:border-indigo-700 [[data-skin='light']_&]:bg-indigo-700"
                        : 'border-accent bg-accent text-white'
                      : 'border-base-600 bg-base-900',
                  )}
                >
                  {active && <Check className="h-2.5 w-2.5" />}
                </span>
              </div>

              <div className="w-full space-y-0.5 border-t border-base-750/80 pt-1.5 text-[11px]">
                <div className="flex items-center justify-between gap-2 text-ink-mid">
                  <span>目标年化波动</span>
                  <span className="num font-semibold text-ink-hi">{targetVolPct}%</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-ink-mid">
                  <span>动态杠杆 · 安全逐仓</span>
                  <span className="num font-semibold text-ink-hi">
                    ≤ {v4.maxGrossLeverage}x · {v4.maxLeverage}×
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-ink-mid">
                  <span>方向优先回撤制动</span>
                  <span className="num font-semibold text-ink-hi">
                    {v4.ddBrakeStartPct}%→{v4.ddBrakeEndPct}%（{Math.round(v4.ddBrakeFloor * 100)}%）
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-ink-lo">
                  <span>四引擎双池控波</span>
                  <span className="num">
                    单币≤{Math.round(v4.maxSingleWeight * 100)}% · 熔断 {v4.maxDailyLossPercent}%
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  if (mode !== undefined && isMomentumSniper(mode)) {
    const safeSniperValue: ManagedRiskProfileId = isManagedRiskProfileId(value)
      ? value
      : DEFAULT_MOMENTUM_SNIPER_PROFILE;
    return (
      <div
        role="radiogroup"
        aria-label={`${MOMENTUM_SNIPER_BRAND_NAME}风控档位`}
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {MANAGED_RISK_PROFILE_IDS.map((id) => {
          const spec = MOMENTUM_SNIPER_PROFILES[id];
          const Icon = PROFILE_ICON[id];
          const active = safeSniperValue === id;
          const isV2Original = id === DEFAULT_MOMENTUM_SNIPER_PROFILE;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={disabled}
              title={managedRiskProfileTitle(id, mode)}
              onClick={() => onChange(id)}
              className={cn(
                'flex flex-col gap-1.5 rounded-lg border p-2.5 text-left transition',
                active
                  ? "border-rose-400 bg-rose-500/12 shadow-sm [[data-skin='light']_&]:border-rose-600 [[data-skin='light']_&]:bg-rose-500/10"
                  : 'border-base-700 bg-base-850/70 hover:border-base-600 hover:bg-base-850',
                disabled && 'cursor-not-allowed opacity-55',
              )}
            >
              <div className="flex w-full items-center justify-between gap-1.5">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-ink-strong">
                  <Icon
                    aria-hidden
                    className={cn(
                      'h-3.5 w-3.5 shrink-0',
                      active
                        ? "text-rose-300 [[data-skin='light']_&]:text-rose-700"
                        : 'text-ink-lo',
                    )}
                  />
                  <span className="truncate">{spec.shortLabel}</span>
                  {isV2Original && (
                    <span className="shrink-0 rounded border border-rose-400/45 bg-rose-500/16 px-1 py-0 text-[10px] font-medium leading-tight text-rose-300 [[data-skin='light']_&]:border-rose-700/35 [[data-skin='light']_&]:bg-rose-500/12 [[data-skin='light']_&]:text-rose-800">
                      V2原版
                    </span>
                  )}
                </span>
                <span
                  aria-hidden
                  className={cn(
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                    active
                      ? "border-rose-400 bg-rose-500 text-white [[data-skin='light']_&]:border-rose-700 [[data-skin='light']_&]:bg-rose-700"
                      : 'border-base-600 bg-base-900',
                  )}
                >
                  {active && <Check className="h-2.5 w-2.5" />}
                </span>
              </div>

              <div className="w-full space-y-0.5 border-t border-base-750/80 pt-1.5 text-[11px]">
                <div className="flex items-center justify-between text-ink-mid">
                  <span>单笔风险</span>
                  <span className="num font-semibold text-ink-hi">
                    {spec.targetRiskPct}%（冷却 {spec.cooldownRiskPct}%）
                  </span>
                </div>
                <div className="flex items-center justify-between text-ink-mid">
                  <span>热力 · 槽位</span>
                  <span className="num font-semibold text-ink-hi">
                    ≤{spec.maxHeatPct}% · {spec.maxPositions}仓
                  </span>
                </div>
                <div className="flex items-center justify-between text-ink-lo">
                  <span>逐仓 · 强平垫</span>
                  <span className="num">
                    {spec.minLeverage}–{spec.maxLeverage}× · ≥{spec.minLiqToSlRatio}×SL
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  const safeManagedValue: ManagedRiskProfileId = isManagedRiskProfileId(value)
    ? value
    : DEFAULT_MANAGED_RISK_PROFILE;
  return (
    <div role="radiogroup" aria-label="智能托管风控护栏档位" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {MANAGED_RISK_PROFILE_IDS.map((id) => {
        const spec = MANAGED_RISK_PROFILES[id];
        const Icon = PROFILE_ICON[id];
        const active = safeManagedValue === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            title={managedRiskProfileTitle(id, mode)}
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
  badgeTone?: 'accent' | 'warn' | 'up';
  icon: typeof Cpu;
}> = [
  {
    id: 'portfolio_quant',
    label: MODE_LABEL.portfolio_quant,
    desc: '四引擎双池控波 · 资金费 3.0 + 趋势 3.0 + 5d 动量 + 资金流突破',
    badge: `主力 · ${PORTFOLIO_QUANT_ENGINE_VERSION}`,
    badgeTone: 'up',
    icon: Layers,
  },
  {
    id: 'momentum_sniper',
    label: MODE_LABEL.momentum_sniper,
    desc: 'Solo Commander V2 · 0-Token 雷达唤醒 AI 看全周期 1D–1m K线与盘口墙操盘',
    badge: `AI 指挥官 · ${MOMENTUM_SNIPER_ENGINE_VERSION}`,
    badgeTone: 'warn',
    icon: Crosshair,
  },
  {
    id: 'ai_managed',
    label: MODE_LABEL.ai_managed,
    desc: 'AI 自主选币与调参（旧 15m 路线）',
    badge: null,
    icon: Cpu,
  },
  {
    id: 'quant',
    label: MODE_LABEL.quant,
    desc: '零 LLM · 旧 15m 规则对照',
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
  const [providerRows, setProviderRows] = useState<AiProviderRow[] | null>(null);
  const [strategyList, setStrategyList] = useState<Array<{ id: number; name: string }> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);

  const [name, setName] = useState('');
  const [exchangeAccountId, setExchangeAccountId] = useState<number | ''>('');
  const [paperBalance, setPaperBalance] = useState<string>('1000');
  const [dryRun, setDryRun] = useState(true);
  const [aiModelId, setAiModelId] = useState<number | ''>('');
  const [strategyId, setStrategyId] = useState<number | ''>('');
  const [mode, setMode] = useState<TraderMode>('portfolio_quant');
  const [managedRiskProfile, setManagedRiskProfile] = useState<TraderRiskProfileId>(
    DEFAULT_PORTFOLIO_QUANT_PROFILE,
  );
  const [v4AiAssistEnabled, setV4AiAssistEnabled] = useState(false);
  const [v4EventDefenseEnabled, setV4EventDefenseEnabled] = useState(true);
  const [sniperAiConfirmEnabled, setSniperAiConfirmEnabled] = useState(true);
  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [cycleIntervalMinutes, setCycleIntervalMinutes] = useState(PORTFOLIO_QUANT_DEFAULT_CYCLE_MINUTES);
  const [experimentalLiveAck, setExperimentalLiveAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baselineWarning, setBaselineWarning] = useState<string | null>(null);
  const [createdPending, setCreatedPending] = useState<TraderRow | null>(null);

  const models = useMemo(
    () => (providerRows === null ? null : providerRows.flatMap((p) => p.models)),
    [providerRows],
  );
  const cascadeGroups = useMemo(
    () => buildCascadeGroups({ providers: providerRows }),
    [providerRows],
  );
  const defaultEntry = useMemo(
    () => findDefaultCascadeModel(cascadeGroups, catalog?.defaultAiModelId ?? null),
    [cascadeGroups, catalog],
  );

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
    setManagedRiskProfile((prev) => {
      if (isPortfolioQuant(nextMode)) {
        return isPortfolioQuant(mode) ? normalizeRiskProfileForMode(prev, nextMode) : DEFAULT_PORTFOLIO_QUANT_PROFILE;
      }
      return normalizeRiskProfileForMode(prev, nextMode);
    });
    if (isPortfolioQuant(nextMode)) {
      setCycleIntervalMinutes(PORTFOLIO_QUANT_DEFAULT_CYCLE_MINUTES);
      setV4AiAssistEnabled(false);
      setV4EventDefenseEnabled(true);
      setSniperAiConfirmEnabled(false);
      setAiModelId('');
      return;
    }
    if (isMomentumSniper(nextMode)) {
      setCycleIntervalMinutes(MOMENTUM_SNIPER_DEFAULT_CYCLE_MINUTES);
      setSniperAiConfirmEnabled(true);
      setV4AiAssistEnabled(false);
      setAiModelId('');
      return;
    }
    if (isAiNative(nextMode)) {
      // AI 原生实验模式默认严格落到纯模拟盘 + 100 USDT（与纯量化基准 1:1 公平赛马）
      setExchangeAccountId('');
      setDryRun(true);
      setPaperBalance(String(AI_NATIVE_DEFAULT_PAPER_BALANCE));
      setCycleIntervalMinutes(AI_NATIVE_SAFETY_BOUNDS.defaultCycleIntervalMinutes);
      setAiModelId('');
      return;
    }
    if (
      (isPortfolioQuant(mode) && cycleIntervalMinutes === PORTFOLIO_QUANT_DEFAULT_CYCLE_MINUTES) ||
      (isMomentumSniper(mode) && cycleIntervalMinutes === MOMENTUM_SNIPER_DEFAULT_CYCLE_MINUTES)
    ) {
      setCycleIntervalMinutes(15);
    }
    if (isAiNative(mode) && paperBalance === String(AI_NATIVE_DEFAULT_PAPER_BALANCE)) {
      setPaperBalance('1000');
    }
    if (nextMode === 'ai_managed') {
      setAiModelId('');
    } else if (nextMode === 'strategy' && aiModelId === '') {
      setAiModelId(resolveRequiredModelId(cascadeGroups, catalog?.defaultAiModelId ?? null));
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
    setMode('portfolio_quant');
    setManagedRiskProfile(DEFAULT_PORTFOLIO_QUANT_PROFILE);
    setV4AiAssistEnabled(false);
    setV4EventDefenseEnabled(true);
    setSniperAiConfirmEnabled(true);
    setPaperBalance('1000');
    setCycleIntervalMinutes(PORTFOLIO_QUANT_DEFAULT_CYCLE_MINUTES);
    setExperimentalLiveAck(false);
    void Promise.all([api.exchangeAccounts(), api.aiProviders(), api.strategies(), api.catalog()])
      .then(([accountRows, providersData, strategyRows, catalogData]) => {
        if (!alive) return;
        setAccounts(accountRows);
        setProviderRows(providersData);
        setStrategyList(strategyRows.map((s) => ({ id: s.id, name: s.name })));
        setCatalog(catalogData);
        setExchangeAccountId('');
        setDryRun(true);
        setAiModelId('');
        if (strategyRows[0]) setStrategyId(strategyRows[0].id);
      })
      .catch((err: Error) => alive && setLoadError(err.message));
    return () => {
      alive = false;
    };
  }, [open]);

  const ready = accounts !== null && providerRows !== null && strategyList !== null;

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
    if (mode === 'strategy' && aiModelId === '') return setError('请选择 AI 模型。');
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
      const v4UsesAi = isPortfolioQuant(mode) && v4AiAssistEnabled;
      const sniperUsesAi = isMomentumSniper(mode) && sniperAiConfirmEnabled;
      const resolvedModelId =
        (usesModelPicker || v4UsesAi || sniperUsesAi) && aiModelId !== '' ? Number(aiModelId) : undefined;

      const safeRiskProfile = normalizeRiskProfileForMode(managedRiskProfile, mode);
      const manualEquity = equityPayload(equity);
      const trader = await api.createTrader({
        name: name.trim(),
        exchangeAccountId: exchangeAccountId === '' ? null : Number(exchangeAccountId),
        ...(resolvedModelId !== undefined ? { aiModelId: resolvedModelId } : {}),
        strategyId: strategyIdFor(mode, Number(strategyId)),
        mode,
        ...(usesManagedRiskProfile(mode) ? { managedRiskProfile: safeRiskProfile } : {}),
        ...(v4UsesAi
          ? {
              portfolioAiAssist: {
                enabled: true,
                eventDefenseEnabled: v4EventDefenseEnabled,
              },
            }
          : {}),
        ...(isMomentumSniper(mode)
          ? {
              sniperAiConfirm: {
                enabled: sniperAiConfirmEnabled,
              },
            }
          : {}),
        cycleIntervalMinutes,
        ...(manualEquity !== undefined ? { initialEquity: manualEquity } : {}),
        ...(exchangeAccountId === '' && paperAmount > 0
          ? { paperStartingBalance: paperAmount }
          : {}),
        ...liveAckGate.payloadField,
        dryRun,
        telegramEnabled,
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
  const cyclePrefix = isMomentumSniper(mode)
    ? `事件唤醒 · 每 ${cycleIntervalMinutes}m 播报`
    : `每 ${cycleIntervalMinutes}m`;
  const section3Summary = `${cyclePrefix} · ${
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
                            : option.id === 'momentum_sniper'
                              ? "border-rose-400 bg-rose-500/12 shadow-sm [[data-skin='light']_&]:border-rose-600 [[data-skin='light']_&]:bg-rose-500/10"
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
                                  : option.id === 'momentum_sniper'
                                    ? "text-rose-300 [[data-skin='light']_&]:text-rose-700"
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
                    {mode === 'portfolio_quant'
                      ? `${PORTFOLIO_QUANT_BRAND_NAME}风控档位（${PORTFOLIO_QUANT_ENGINE_VERSION} · 零 LLM · 双池控波 · 运行中可热切换）`
                      : mode === 'momentum_sniper'
                        ? `${MOMENTUM_SNIPER_BRAND_NAME}风控档位（${MOMENTUM_SNIPER_ENGINE_VERSION} · 原版 Solo Commander V2 · 运行中可热切换）`
                        : mode === 'quant'
                          ? '纯量化风控护栏档位（零 LLM · 运行中可随时热切换）'
                          : '智能托管护栏档位对比（运行中可随时热切换）'}
                  </span>
                  {mode === 'portfolio_quant' ? (
                    <Badge tone={v4AiAssistEnabled ? 'accent' : 'up'} className="num">
                      {v4AiAssistEnabled ? '四引擎 + AI 投委协同' : '零 LLM · 四引擎 · 双池控波 · 智能挂单 2.0'}
                    </Badge>
                  ) : mode === 'momentum_sniper' ? (
                    <Badge tone={sniperAiConfirmEnabled ? 'accent' : 'up'} className="num">
                      {sniperAiConfirmEnabled ? 'AI 指挥官 · 全周期看盘' : '0 Token · 纯算法对照'}
                    </Badge>
                  ) : mode === 'quant' ? (
                    <Badge tone="up" className="num">
                      零 LLM · 确定性引擎
                    </Badge>
                  ) : aiModelId === '' ? (
                    <span className="inline-flex items-center gap-1.5 text-ink-lo">
                      全局默认
                      <Badge tone="accent" className="num">
                        {defaultEntry ? splitModelLeaf(defaultEntry.model.model).leaf : '未设置'}
                      </Badge>
                    </span>
                  ) : (
                    <Badge tone="accent">指定模型赛马</Badge>
                  )}
                </div>
                <RiskProfileComparisonCards
                  value={managedRiskProfile}
                  onChange={setManagedRiskProfile}
                  mode={mode}
                />
                {mode === 'portfolio_quant' && (() => {
                  const v4Spec = portfolioQuantProfileFor(managedRiskProfile);
                  return (
                    <>
                      <p className="text-[11px] leading-relaxed text-ink-lo">
                        默认按 4h（240m）周期对齐检查：四引擎（{v4Spec.carryRebalanceHours}h 资金费分批 3.0 + 宏观趋势 3.0 + 5日动量 + 资金流突破）· 双池控波 · 安全 {v4Spec.maxLeverage}× · {v4Spec.catastropheStopMinPct}%–{v4Spec.catastropheStopMaxPct}% 波动自适应灾难止损 · 智能挂单 2.0。
                      </p>
                      <div className="space-y-2.5 border-t border-base-750/80 pt-2.5">
                        <label className="flex cursor-pointer items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-ink-hi">
                              接入 AI 投委协同（可选）
                            </div>
                            <div className="mt-0.5 text-[11px] leading-relaxed text-ink-lo">
                              默认关闭 = 100% 纯数学 0 Token；开启后仅在 24h 换仓或 4h 高危事件时由 AI 复核宏观/公告/挤仓，严格防御夹紧（0.50×–1.00×，只防不放大），异常自动 Fail-Open 降级纯量化。
                            </div>
                          </div>
                          <input
                            type="checkbox"
                            checked={v4AiAssistEnabled}
                            onChange={(e) => setV4AiAssistEnabled(e.target.checked)}
                            className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                          />
                        </label>
                        {v4AiAssistEnabled && (
                          <div className="space-y-2 rounded-md border border-indigo-500/30 bg-base-900/55 p-2.5">
                            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-ink-mid">
                              <span>4h 巡检高危外部事件紧急避险（下架/暴雷/宏观冲击）</span>
                              <input
                                type="checkbox"
                                checked={v4EventDefenseEnabled}
                                onChange={(e) => setV4EventDefenseEnabled(e.target.checked)}
                                className="h-3.5 w-3.5 shrink-0 accent-accent"
                              />
                            </label>
                            <ModelCascadePicker
                              value={aiModelId}
                              onChange={setAiModelId}
                              providers={providerRows}
                              defaultAiModelId={catalog?.defaultAiModelId ?? null}
                              allowDefault
                              onNavigateModels={onClose}
                              helperText="推荐轻量推理模型（如 deepseek-v4.1-flash）；留空跟随全局默认模型。"
                              compact
                            />
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
                {mode === 'momentum_sniper' && (() => {
                  const sniperSpec = momentumSniperProfileFor(managedRiskProfile);
                  return (
                    <>
                      <p className="text-[11px] leading-relaxed text-ink-lo">
                        事件驱动架构（1:1 复刻原版 Solo Commander V2）：后台 0-Token 雷达每 3m 自动扫描 Top-60，仅在命中三周期 A+ 信号、触发 WAIT 1s 穿价条件或持仓触发 TP1/Shelf2/平仓时立刻唤醒 AI 指挥官（保留跨唤醒连续对话上下文 + 缓存稳态前缀 + 自动压缩 + 交易日记，单轮决策超时 240s），AI 通过 12 个原生工具自主看 1D–1m K 线、L2 微结构深度/冲击滑点、大盘宽度相关性与 solo_tools 精算，再决定跨盘口限价 / 回踩平台限价单（关闭通用 30m 静默撤单 pendingEntryTimeoutMinutes=0，统一由狙击守卫按 120m + 触 TP1 踏空/破 SL 失效管辖）/ 暂缓观察；空仓无事件时按整点 0-Token 模板播报（默认每 60m）。
                      </p>
                      <div className="space-y-2.5 border-t border-base-750/80 pt-2.5">
                        <label className="flex cursor-pointer items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-ink-hi">
                              启用 AI 指挥官操盘（1:1 复刻原版 · 推荐）
                            </div>
                            <div className="mt-0.5 text-[11px] leading-relaxed text-ink-lo">
                              默认开启：平时 0-Token 静默扫雷达，仅扫出 A+ 信号时才调用下方模型深度看盘（可自由切换不同模型同场赛马）；取消勾选则切为 0-Token 纯算法对照模式。
                            </div>
                          </div>
                          <input
                            type="checkbox"
                            checked={sniperAiConfirmEnabled}
                            onChange={(e) => setSniperAiConfirmEnabled(e.target.checked)}
                            className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                          />
                        </label>
                        {sniperAiConfirmEnabled && (
                          <div className="rounded-md border border-rose-500/30 bg-base-900/55 p-2.5">
                            <ModelCascadePicker
                              value={aiModelId}
                              onChange={setAiModelId}
                              providers={providerRows}
                              defaultAiModelId={catalog?.defaultAiModelId ?? null}
                              allowDefault
                              onNavigateModels={onClose}
                              helperText="可任选已添加的强推理模型（如 Gemini、DeepSeek、MiniMax、Claude 等）同档位赛马测试；留空则跟随全局默认模型。"
                              compact
                            />
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
                {mode === 'ai_managed' && (
                  <div className="space-y-2 border-t border-base-750/80 pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                      <span className="font-medium text-ink-hi">AI 模型（可选 · 支持多模型赛马）</span>
                    </div>
                    <ModelCascadePicker
                      value={aiModelId}
                      onChange={setAiModelId}
                      providers={providerRows}
                      defaultAiModelId={catalog?.defaultAiModelId ?? null}
                      allowDefault
                      onNavigateModels={onClose}
                      helperText="留空跟随全局默认模型；也可指定任意已添加厂商的模型同档位赛马。"
                      compact
                    />
                  </div>
                )}
                {mode === 'quant' && (
                  <p className="text-[11px] leading-relaxed text-ink-lo">
                    复用 AI500 雷达与按档位自适应的 ATR 止损（稳健/平衡 2.8×ATR·4.5R 止盈；进取 2.2×ATR·3.5R 止盈）/ 30s 机械保本追踪，不调用任何大模型，延迟 &lt;10ms、零 Token 成本。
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

                {/* 可选 AI 模型选择器（留空 = 跟随全局默认模型，便于多模型赛马） */}
                <div className="space-y-2 border-t border-base-750/80 pt-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                    <span className="font-medium text-ink-hi">AI 模型（可选 · 支持多模型赛马）</span>
                  </div>
                  <ModelCascadePicker
                    value={aiModelId}
                    onChange={setAiModelId}
                    providers={providerRows}
                    defaultAiModelId={catalog?.defaultAiModelId ?? null}
                    allowDefault
                    onNavigateModels={onClose}
                    helperText="留空跟随全局默认模型；也可指定不同厂商的模型创建多台机器人同起点赛马。"
                    compact
                  />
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
                  <ModelCascadePicker
                    value={aiModelId}
                    onChange={setAiModelId}
                    providers={providerRows}
                    defaultAiModelId={catalog?.defaultAiModelId ?? null}
                    onNavigateModels={onClose}
                  />
                )}
              </div>
            )}
          </section>

          {/* ③ 资金与高级启动参数（可折叠） */}
          <section className="space-y-3 border-t border-base-750 pt-4">
            <DrawerSectionHeader step={3} title="资金与高级启动参数" />

            <Collapsible
              title={
                isMomentumSniper(mode)
                  ? '展开修改起始资金与整点播报间隔'
                  : '展开修改起始资金与决策周期'
              }
              meta={section3Summary}
              defaultOpen={false}
            >
              <div className="space-y-3">
                <Field
                  label={isMomentumSniper(mode) ? '整点状态播报间隔（分钟，默认 60）' : '决策周期（分钟）'}
                  hint={
                    isMomentumSniper(mode)
                      ? '事件驱动：后台 0-Token 雷达每 3m 扫全市场，有信号或持仓事件会立刻唤醒 AI 处理；风平浪静时按此间隔做一次整点汇报，绝不每 3 分钟空耗模型。'
                      : '每轮向模型或策略请求决策的时间间隔。'
                  }
                >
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

                <div className="border-t border-base-750/80 pt-3">
                  <Toggle
                    checked={telegramEnabled}
                    onChange={setTelegramEnabled}
                    label="开启本机 Telegram 通知与交互响应"
                    hint="默认关闭防多机刷屏；开启后该机器人的开平仓、整点播报、风控告警才推送至 Telegram，并在 Telegram 菜单中响应（创建后随时可在机器人列表或详情页一键开关）。"
                  />
                </div>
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
