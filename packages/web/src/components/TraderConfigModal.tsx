import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AI_NATIVE_SAFETY_BOUNDS,
  DEFAULT_MANAGED_RISK_PROFILE,
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  PORTFOLIO_QUANT_BRAND_NAME,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  inferPortfolioQuantProfile,
  isAiDriven,
  isAiNative,
  isManagedRiskProfileId,
  isMomentumSniper,
  isPortfolioQuant,
  momentumSniperProfileFor,
  portfolioQuantProfileFor,
  usesManagedRiskProfile,
  usesModelPicker as modeUsesModelPicker,
  type TraderRiskProfileId,
} from '@aq/shared';
import { FlaskConical, Lock, TriangleAlert } from 'lucide-react';
import {
  api,
  type AiProviderRow,
  type ExchangeAccountRow,
  type TraderRow,
} from '../lib/api';
import { useApp } from '../lib/store';
import { splitModelLeaf } from '../lib/modelCascade';
import {
  AI_NATIVE_LIVE_ACK_TEXT,
  AI_NATIVE_LOCKED_SEATBELTS,
  initialAiNativeModelSelection,
  needsPatchExperimentalLiveAck,
  parseAiNativeEditableBounds,
  resolveAiNativeModelPatch,
  resolveExperimentalLiveAckGate,
  validateAiNativeEditableBounds,
  type AiNativeEditableBounds,
} from '../lib/aiNative';
import { MODE_LABEL } from '../lib/glossary';
import { fmtCompact, fmtNum } from '../lib/format';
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
import { ModelCascadePicker } from './ModelCascadePicker';
import { DrawerSectionHeader, RiskProfileComparisonCards, normalizeRiskProfileForMode } from './TraderModals';

/**
 * 编辑机器人配置抽屉（支持运行中在线热更新名称、周期间隔、策略与智能托管风险护栏档位）。
 */
export function TraderConfigModal({
  trader,
  open,
  onClose,
  onSaved,
}: {
  trader: TraderRow | null;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const catalog = useApp((s) => s.catalog);
  const [accounts, setAccounts] = useState<ExchangeAccountRow[] | null>(null);
  const [providers, setProviders] = useState<AiProviderRow[] | null>(null);
  const [strategies, setStrategies] = useState<Array<{ id: number; name: string }> | null>(null);
  const models = useMemo(
    () => (providers === null ? null : providers.flatMap((p) => p.models)),
    [providers],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [aiModelId, setAiModelId] = useState<number | ''>('');
  const [strategyId, setStrategyId] = useState<number | null>(null);
  const [managedRiskProfile, setManagedRiskProfile] = useState<TraderRiskProfileId>(
    DEFAULT_MANAGED_RISK_PROFILE,
  );
  const [v4AiAssistEnabled, setV4AiAssistEnabled] = useState(false);
  const [v4EventDefenseEnabled, setV4EventDefenseEnabled] = useState(true);
  const [sniperAiConfirmEnabled, setSniperAiConfirmEnabled] = useState(false);
  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [aiNativeBounds, setAiNativeBounds] = useState<AiNativeEditableBounds>(() =>
    parseAiNativeEditableBounds(null),
  );
  const [nextDryRun, setNextDryRun] = useState<boolean>(true);
  const [nextExchangeAccountId, setNextExchangeAccountId] = useState<number | ''>('');
  const [experimentalLiveAck, setExperimentalLiveAck] = useState(false);
  const [cycleIntervalMinutes, setCycleIntervalMinutes] = useState(15);
  const [baselineWarning, setBaselineWarning] = useState<string | null>(null);
  const prefilledFor = useRef<string | null>(null);

  const exchangeAccountId =
    trader && isAiNative(trader.mode) && !trader.isRunning && trader.dryRun !== false && !nextDryRun
      ? nextExchangeAccountId === ''
        ? 0
        : Number(nextExchangeAccountId)
      : (trader?.exchangeAccountId ?? 0);
  const paperStartingBalance =
    trader === null
      ? null
      : trader.paperStartingBalance > 0
        ? trader.paperStartingBalance
        : trader.initialEquity > 0
          ? trader.initialEquity
          : null;
  const selectedAccount = accounts?.find((row) => row.id === exchangeAccountId) ?? null;
  const equity = useExchangeEquity({
    open,
    exchangeAccountId,
    prefill: trader?.initialEquity ?? 0,
    fallbackError: selectedAccount?.balanceError ?? null,
  });

  useEffect(() => {
    if (!open || !trader) return;
    const fillKey = String(trader.id);
    if (prefilledFor.current === fillKey) return;
    prefilledFor.current = fillKey;

    setName(trader.name);
    setAiModelId(
      isPortfolioQuant(trader.mode)
        ? trader.portfolioAiAssistEnabled && trader.aiModelId > 0
          ? trader.aiModelId
          : ''
        : isMomentumSniper(trader.mode)
          ? trader.sniperAiConfirmEnabled && trader.aiModelId > 0
            ? trader.aiModelId
            : ''
          : initialAiNativeModelSelection(trader),
    );
    setStrategyId(trader.strategyId);
    setManagedRiskProfile(
      isPortfolioQuant(trader.mode)
        ? inferPortfolioQuantProfile({ managedRiskProfile: trader.managedRiskProfile })
        : isManagedRiskProfileId(trader.managedRiskProfile)
          ? trader.managedRiskProfile
          : DEFAULT_MANAGED_RISK_PROFILE,
    );
    setV4AiAssistEnabled(isPortfolioQuant(trader.mode) && trader.portfolioAiAssistEnabled === true);
    setV4EventDefenseEnabled(
      isPortfolioQuant(trader.mode) ? trader.portfolioAiEventDefenseEnabled !== false : true,
    );
    setSniperAiConfirmEnabled(isMomentumSniper(trader.mode) && trader.sniperAiConfirmEnabled === true);
    setTelegramEnabled(trader.telegramEnabled === true);
    setAiNativeBounds(parseAiNativeEditableBounds(trader.agentConfigJson));
    setNextDryRun(trader.dryRun !== false);
    setNextExchangeAccountId(trader.exchangeAccountId ?? '');
    setExperimentalLiveAck(false);
    setCycleIntervalMinutes(trader.cycleIntervalMinutes);
    setError(null);
    setBaselineWarning(null);

    let alive = true;
    void Promise.all([api.exchangeAccounts(), api.aiProviders(), api.strategies()])
      .then(([a, p, s]) => {
        if (!alive) return;
        setAccounts(a);
        setProviders(p);
        setStrategies(s.map((row) => ({ id: row.id, name: row.name })));
      })
      .catch((err: Error) => alive && setError(err.message));
    return () => {
      alive = false;
    };
  }, [open, trader]);

  useEffect(() => {
    if (!open) prefilledFor.current = null;
  }, [open]);

  if (!trader) return null;

  const usesModelPicker = modeUsesModelPicker(trader.mode);
  const isNativeMode = isAiNative(trader.mode);
  const isManagedMode = trader.mode === 'ai_managed';
  const isPortfolioMode = isPortfolioQuant(trader.mode);
  const isSniperMode = isMomentumSniper(trader.mode);
  const v4WasAiEnabled = isPortfolioMode && trader.portfolioAiAssistEnabled === true;
  const sniperWasAiEnabled = isSniperMode && trader.sniperAiConfirmEnabled === true;
  const canSwitchPaperToLive = isNativeMode && !trader.isRunning && trader.dryRun !== false;
  const resolvedNextAccountId = canSwitchPaperToLive
    ? nextExchangeAccountId === ''
      ? null
      : Number(nextExchangeAccountId)
    : trader.exchangeAccountId;
  const targetAccount =
    resolvedNextAccountId === null
      ? null
      : (accounts?.find((row) => row.id === resolvedNextAccountId) ?? null);
  const requiresLiveAck = needsPatchExperimentalLiveAck({
    mode: trader.mode,
    wasLive: trader.dryRun === false,
    nextDryRun: canSwitchPaperToLive ? nextDryRun : trader.dryRun !== false,
    nextExchangeAccountId: resolvedNextAccountId,
    accountTestnet: targetAccount?.testnet,
  });
  const liveAckGate = resolveExperimentalLiveAckGate(requiresLiveAck, experimentalLiveAck);
  const switchingToLive = canSwitchPaperToLive && !nextDryRun;

  const save = async () => {
    if (busy) return;
    setError(null);
    setBaselineWarning(null);
    if (!name.trim()) {
      setError('机器人名称不能为空。');
      return;
    }
    if (!Number.isFinite(cycleIntervalMinutes) || cycleIntervalMinutes < 1 || cycleIntervalMinutes > 1440) {
      setError('周期间隔必须在 1 至 1440 分钟之间。');
      return;
    }
    if (!isAiDriven(trader.mode) && strategyId === null) {
      setError('固定策略模式必须选择一个策略。');
      return;
    }
    if (isNativeMode) {
      const boundsErr = validateAiNativeEditableBounds(aiNativeBounds);
      if (boundsErr) {
        setError(boundsErr);
        return;
      }
      if (switchingToLive && resolvedNextAccountId === null) {
        setError('切换为实盘前必须绑定一个交易所账户。');
        return;
      }
      if (!liveAckGate.canSubmit) {
        setError('请先勾选「AI 原生」实验模式实盘风险确认框后再保存。');
        return;
      }
    }
    setBusy(true);
    try {
      const manualEquity = equityPayload(equity);
      const nextInitialEquity =
        manualEquity !== undefined
          ? manualEquity
          : !equity.manual && equity.fetched !== null
            ? equity.fetched
            : undefined;
      const wasOptionalPreset = isNativeMode
        ? trader.aiNativeUsePresetModel === true || trader.aiModelId == null || trader.aiModelId <= 0
        : isManagedMode
          ? trader.aiManagedUsePresetModel !== false || trader.aiModelId == null || trader.aiModelId <= 0
          : false;
      const modelPatch =
        isPortfolioMode
          ? v4AiAssistEnabled && !trader.isRunning && aiModelId !== '' && Number(aiModelId) !== trader.aiModelId
            ? { aiModelId: Number(aiModelId) }
            : {}
          : isSniperMode
            ? sniperAiConfirmEnabled && !trader.isRunning && aiModelId !== '' && Number(aiModelId) !== trader.aiModelId
              ? { aiModelId: Number(aiModelId) }
              : {}
            : usesModelPicker && !trader.isRunning
            ? isNativeMode || isManagedMode
              ? resolveAiNativeModelPatch({
                  wasPreset: wasOptionalPreset,
                  currentAiModelId: trader.aiModelId,
                  selectedAiModelId: aiModelId,
                })
              : aiModelId !== '' && Number(aiModelId) !== trader.aiModelId
                ? { aiModelId: Number(aiModelId) }
                : {}
            : {};
      const safeRiskProfile = normalizeRiskProfileForMode(managedRiskProfile, trader.mode);
      const updated = await api.updateTrader(trader.id, {
        name: name.trim(),
        ...modelPatch,
        ...(isAiDriven(trader.mode) ? {} : { strategyId: strategyId ?? undefined }),
        ...(usesManagedRiskProfile(trader.mode) ? { managedRiskProfile: safeRiskProfile } : {}),
        ...(isPortfolioMode
          ? {
              portfolioAiAssist: {
                enabled: v4AiAssistEnabled,
                eventDefenseEnabled: v4EventDefenseEnabled,
              },
            }
          : {}),
        ...(isSniperMode
          ? {
              sniperAiConfirm: {
                enabled: sniperAiConfirmEnabled,
              },
            }
          : {}),
        ...(isNativeMode ? { aiNativeConfig: aiNativeBounds } : {}),
        ...(switchingToLive ? { dryRun: false } : {}),
        ...(switchingToLive && resolvedNextAccountId !== trader.exchangeAccountId
          ? { exchangeAccountId: resolvedNextAccountId }
          : {}),
        ...liveAckGate.payloadField,
        cycleIntervalMinutes,
        telegramEnabled,
        ...(nextInitialEquity !== undefined ? { initialEquity: nextInitialEquity } : {}),
      });

      if (updated.initialEquity <= 0) {
        setBaselineWarning(
          trader.exchangeAccountId === null
            ? '已保存，但该机器人的起始权益为 0（创建时没有填写模拟盘本金）。在补上本金之前，收益率等业绩指标都没有意义。'
            : '已保存，但未能从交易所读取钱包余额，该机器人的起始权益为 0。在凭证可用之前，收益率等业绩指标都没有意义。',
        );
        return;
      }

      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const ready = accounts && models && strategies;
  const capitalLabel =
    trader.dryRun === false ? '实盘' : trader.dryRun === true ? '模拟盘' : '模式未定';
  const cyclePrefix = isSniperMode
    ? `事件唤醒 · 每 ${cycleIntervalMinutes}m 播报`
    : `每 ${cycleIntervalMinutes}m`;
  const section3Summary = `${cyclePrefix} · ${
    trader.exchangeAccountId === null
      ? `模拟本金 ${paperStartingBalance === null ? '—' : fmtNum(paperStartingBalance, 2)} USDT`
      : equity.manual
        ? `手动基准 ${fmtNum(equity.value, 2)} USDT`
        : `起始权益 ${fmtNum(equity.value, 2)} USDT`
  }`;

  return (
    <SideDrawer
      open={open}
      onClose={onClose}
      title={`配置“${trader.name}”`}
      description={
        trader.isRunning
          ? '运行中修改配置将在下一轮决策在线热生效，不会中断持仓与挂单。'
          : '修改配置保存后立即生效，不会自动启动机器人。'
      }
      width="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={save} busy={busy} disabled={!ready || !liveAckGate.canSubmit}>
            保存修改
          </Button>
        </>
      }
    >
      {!ready ? (
        <Spinner3 label="正在加载可选项" />
      ) : (
        <div className="space-y-5">
          {trader.isRunning && (
            <div className="rounded-md border border-accent/35 bg-accent/10 px-3 py-2 text-xs leading-relaxed text-ink-mid">
              当前机器人正在运行：修改后的配置将<strong className="font-semibold text-ink-strong">在线热更新</strong>，在下一轮决策周期立即生效，不会中断运行或影响当前持仓与挂单。
            </div>
          )}

          {/* ① 基础与运行模式 */}
          <section className="space-y-3">
            <DrawerSectionHeader step={1} title="基础与运行模式" />

            <Field label="机器人名称">
              <TextInput value={name} onChange={(e) => setName(e.target.value)} />
            </Field>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-lg border border-base-700 bg-base-850/60 px-3 py-2">
                <div className="flex items-center justify-between gap-2 text-[11px] text-ink-lo">
                  <span>运行模式</span>
                  <Badge tone="muted">创建时固定</Badge>
                </div>
                <div className="mt-1 text-sm font-semibold text-ink-strong">
                  {MODE_LABEL[trader.mode]}
                </div>
              </div>

              <div className="rounded-lg border border-base-700 bg-base-850/60 px-3 py-2">
                <div className="flex items-center justify-between gap-2 text-[11px] text-ink-lo">
                  <span>资金模式</span>
                  <Badge tone={trader.dryRun === false ? 'warn' : trader.dryRun === true ? 'accent' : 'muted'}>
                    {capitalLabel}
                  </Badge>
                </div>
                <div
                  className={cn(
                    'mt-1 text-sm font-semibold',
                    trader.dryRun === false ? 'text-warn' : 'text-ink-strong',
                  )}
                >
                  {trader.dryRun === false
                    ? '真实资金交易'
                    : trader.dryRun === true
                      ? '本地模拟撮合'
                      : '首次启动时固定'}
                </div>
              </div>
            </div>
          </section>

          {/* ② 账户与风控护栏 */}
          <section className="space-y-3 border-t border-base-750 pt-4">
            <DrawerSectionHeader step={2} title="账户与风控护栏" />

            <Field label="交易所账户" hint="创建后不可更改；要换账户请新建机器人。">
              <div className="rounded-lg border border-base-700 bg-base-850/50 px-3 py-2 text-sm text-ink-mid">
                {trader.exchangeAccountId === null ? (
                  <span className="text-ink-faint">不绑账户（纯模拟盘）</span>
                ) : selectedAccount ? (
                  <>
                    {selectedAccount.label} · {selectedAccount.testnet ? '测试网' : '主网'} ·{' '}
                    {selectedAccount.canTrade ? '可交易' : '只读'}
                  </>
                ) : (
                  `账户 #${trader.exchangeAccountId}（当前账户列表里没有它）`
                )}
              </div>
            </Field>

            {usesManagedRiskProfile(trader.mode) ? (
              <div className="space-y-2.5 rounded-lg border border-base-750 bg-base-850/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-ink-hi">
                    {trader.mode === 'portfolio_quant'
                      ? `${PORTFOLIO_QUANT_BRAND_NAME}风控档位（${PORTFOLIO_QUANT_ENGINE_VERSION} · 保存后下一轮立即生效）`
                      : trader.mode === 'momentum_sniper'
                        ? `${MOMENTUM_SNIPER_BRAND_NAME}风控档位（${MOMENTUM_SNIPER_ENGINE_VERSION} · 保存后下一轮立即生效）`
                        : trader.mode === 'quant'
                          ? '纯量化护栏档位对比（保存后下一轮立即生效）'
                          : '智能托管护栏档位对比（保存后下一轮立即生效）'}
                  </span>
                  {trader.mode === 'portfolio_quant' ? (
                    <Badge tone={v4AiAssistEnabled ? 'accent' : 'up'} className="num">
                      {v4AiAssistEnabled ? '四引擎 + AI 投委协同' : '零 LLM · 四引擎 · 双池控波 · 智能挂单 2.0'}
                    </Badge>
                  ) : trader.mode === 'momentum_sniper' ? (
                    <Badge tone={sniperAiConfirmEnabled ? 'accent' : 'up'} className="num">
                      {sniperAiConfirmEnabled ? 'AI 指挥官 · 全周期看盘' : '0 Token · 纯算法对照'}
                    </Badge>
                  ) : trader.mode === 'quant' ? (
                    <Badge tone="up" className="num">
                      零 LLM · 确定性引擎
                    </Badge>
                  ) : aiModelId === '' ? (
                    <Badge tone="accent" className="num">
                      跟随全局默认
                    </Badge>
                  ) : (
                    <Badge tone="accent" className="num">
                      {(() => {
                        const hit = models.find((m) => m.id === aiModelId);
                        return hit ? splitModelLeaf(hit.model).leaf : '自定义模型';
                      })()}
                    </Badge>
                  )}
                </div>
                <RiskProfileComparisonCards
                  value={managedRiskProfile}
                  onChange={setManagedRiskProfile}
                  mode={trader.mode}
                />
                {isPortfolioMode && (
                  <div className="space-y-2.5 border-t border-base-750/80 pt-2.5">
                    <label className="flex cursor-pointer items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-ink-hi">
                          接入 AI 投委协同（可选）
                        </div>
                        <div className="mt-0.5 text-[11px] leading-relaxed text-ink-lo">
                          关闭 = 100% 纯数学 0 Token；开启后仅在换仓或 4h 高危事件时由 AI 复核宏观/公告/挤仓，严格防御夹紧（0.50×–1.00×，只防不放大），异常自动降级纯量化。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={v4AiAssistEnabled}
                        disabled={trader.isRunning && !v4WasAiEnabled}
                        onChange={(e) => setV4AiAssistEnabled(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                      />
                    </label>
                    {trader.isRunning && !v4WasAiEnabled && (
                      <p className="text-[11px] text-warn">
                        从纯量化开启 AI 投委协同需先停止机器人；已开启时可在线关闭或调整事件避险开关。
                      </p>
                    )}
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
                          value={models.some((m) => m.id === aiModelId) ? aiModelId : ''}
                          onChange={setAiModelId}
                          providers={providers}
                          defaultAiModelId={catalog?.defaultAiModelId ?? null}
                          allowDefault
                          disabled={trader.isRunning}
                          disabledHint="切换绑定的 AI 模型需要先停止该机器人。"
                          onNavigateModels={onClose}
                          helperText="推荐轻量推理模型（如 deepseek-v4.1-flash）；留空跟随全局默认模型。"
                          compact
                        />
                      </div>
                    )}
                  </div>
                )}
                {isSniperMode && (
                  <div className="space-y-2.5 border-t border-base-750/80 pt-2.5">
                    <label className="flex cursor-pointer items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-ink-hi">
                          启用 AI 指挥官操盘（1:1 复刻原版）
                        </div>
                        <div className="mt-0.5 text-[11px] leading-relaxed text-ink-lo">
                          开启 = 平时 0-Token 扫雷达，命中 A+ 或 WAIT 1s 穿价后唤醒模型调用 12 个原生工具看 1D–1m K 线、盘口微结构与大盘相关性决策（跨盘口限价 / 回踩限价 / 观察等待 / 否决，单轮决策超时 240s）；回踩限价单关闭通用 30m 静默撤单（pendingEntryTimeoutMinutes=0），统一归狙击守卫 120m + 触 TP1 踏空/破 SL 失效管辖；关闭 = 0-Token 纯算法对照模式。
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={sniperAiConfirmEnabled}
                        disabled={trader.isRunning && !sniperWasAiEnabled}
                        onChange={(e) => setSniperAiConfirmEnabled(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                      />
                    </label>
                    {trader.isRunning && !sniperWasAiEnabled && (
                      <p className="text-[11px] text-warn">
                        从纯算法开启 AI 指挥官需先停止机器人；已开启时可在线关闭。
                      </p>
                    )}
                    {sniperAiConfirmEnabled && (
                      <div className="rounded-md border border-rose-500/30 bg-base-900/55 p-2.5">
                        <ModelCascadePicker
                          value={models.some((m) => m.id === aiModelId) ? aiModelId : ''}
                          onChange={setAiModelId}
                          providers={providers}
                          defaultAiModelId={catalog?.defaultAiModelId ?? null}
                          allowDefault
                          disabled={trader.isRunning}
                          disabledHint="切换绑定的 AI 模型需要先停止该机器人。"
                          onNavigateModels={onClose}
                          helperText="支持任意已添加模型同档位赛马；留空跟随全局默认模型。"
                          compact
                        />
                      </div>
                    )}
                  </div>
                )}
                {isManagedMode && (
                  <div className="space-y-1.5 border-t border-base-750/80 pt-2.5">
                    <div className="text-xs font-medium text-ink-hi">
                      AI 模型（可选 · 支持多模型赛马）
                    </div>
                    <ModelCascadePicker
                      value={models.some((m) => m.id === aiModelId) ? aiModelId : ''}
                      onChange={setAiModelId}
                      providers={providers}
                      defaultAiModelId={catalog?.defaultAiModelId ?? null}
                      allowDefault
                      disabled={trader.isRunning}
                      disabledHint="切换 AI 模型需要先停止该机器人；风险档位等其它参数可直接在线保存。"
                      onNavigateModels={onClose}
                      compact
                    />
                  </div>
                )}
                <p className="text-[11px] text-ink-faint">
                  {trader.mode === 'portfolio_quant'
                    ? (() => {
                        const v4Spec = portfolioQuantProfileFor(managedRiskProfile);
                        return `${PORTFOLIO_QUANT_BRAND_NAME}（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎：${v4Spec.carryRebalanceHours}h 资金费分批 3.0 + 宏观趋势 3.0 + 5日动量 + 资金流突破）· 双池控波 · 方向优先回撤制动 · 安全 ${v4Spec.maxLeverage}× · ${v4Spec.catastropheStopMinPct}%–${v4Spec.catastropheStopMaxPct}% 波动自适应灾难硬止损 · 智能挂单 2.0。`;
                      })()
                    : trader.mode === 'momentum_sniper'
                      ? (() => {
                          const sniperSpec = momentumSniperProfileFor(managedRiskProfile);
                          return `${MOMENTUM_SNIPER_BRAND_NAME}（${MOMENTUM_SNIPER_ENGINE_VERSION} · 12 原生工具 · 单轮超时 240s）：单笔风险 ${sniperSpec.targetRiskPct}%（连亏 2 笔冷却 ${sniperSpec.cooldownRiskPct}%）· 组合热力 ≤${sniperSpec.maxHeatPct}% · 逐仓 ${sniperSpec.minLeverage}×–${sniperSpec.maxLeverage}×（强平 ≥${sniperSpec.minLiqToSlRatio}×SL）· 防插针结构止损 ${sniperSpec.minSlPct}%–${sniperSpec.maxSlPct}% · 原生 GTX Maker TP1(+${sniperSpec.tp1R}R 落袋 45% 转 BE+) → Shelf2 锁 TP1 → TP2(+${sniperSpec.tp2R}R) · 限价单归狙击守卫 120m 管辖（pendingEntryTimeoutMinutes=0）。`;
                        })()
                      : trader.mode === 'quant'
                      ? '每单杠杆按止损宽度与强平安全距离（≥2.5×SL）由代码自动计算，实际杠杆不超过所选档位与交易所账号上限。'
                      : '每单杠杆由模型在护栏与交易所账号上限内自主决策，实际杠杆取两者较小值。'}
                </p>
              </div>
            ) : isNativeMode ? (
              <div className="space-y-3 rounded-lg border border-violet-500/30 bg-base-850/45 p-3 [[data-skin='light']_&]:border-violet-700/25">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink-hi">
                    <FlaskConical aria-hidden className="h-3.5 w-3.5 text-violet-300 [[data-skin='light']_&]:text-violet-700" />
                    AI 原生安全带与巡航参数（保存后下一轮生效）
                  </span>
                  <Badge tone="warn">实验模式</Badge>
                </div>

                {/* 锁定不可绕过的物理安全带 */}
                <div className="rounded-md border border-base-750 bg-base-900/60 px-2.5 py-2">
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-ink-lo">
                    <Lock aria-hidden className="h-3 w-3 text-ink-faint" />
                    <span>已锁定物理安全带（代码强校验，模型无权修改）</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {AI_NATIVE_LOCKED_SEATBELTS.map((item) => (
                      <Badge key={item.label} tone="muted" title={item.title} className="text-[11px]">
                        {item.label}
                      </Badge>
                    ))}
                  </div>
                </div>

                {/* 可调安全带上限 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="巡航间隔（分钟）" hint="常规 1–1440m（模型可提前预约复查）">
                    <NumberInput
                      value={cycleIntervalMinutes}
                      onValueChange={setCycleIntervalMinutes}
                      min={1}
                      max={1440}
                      step={1}
                    />
                  </Field>
                  <Field
                    label={`最大持仓数（1–${AI_NATIVE_SAFETY_BOUNDS.maxPositions}）`}
                    hint="同时持有的最大独立仓位数"
                  >
                    <NumberInput
                      value={aiNativeBounds.maxPositions}
                      onValueChange={(v) => setAiNativeBounds((prev) => ({ ...prev, maxPositions: Math.trunc(v) }))}
                      min={1}
                      max={AI_NATIVE_SAFETY_BOUNDS.maxPositions}
                      step={1}
                    />
                  </Field>
                  <Field
                    label={`最大杠杆（1–${AI_NATIVE_SAFETY_BOUNDS.maxLeverage}x）`}
                    hint="实际取本上限与交易所上限较小值"
                  >
                    <NumberInput
                      value={aiNativeBounds.maxLeverage}
                      onValueChange={(v) => setAiNativeBounds((prev) => ({ ...prev, maxLeverage: Math.trunc(v) }))}
                      min={1}
                      max={AI_NATIVE_SAFETY_BOUNDS.maxLeverage}
                      step={1}
                    />
                  </Field>
                  <Field
                    label={`单笔最大风险（0.5–${AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct}%）`}
                    hint="按初始硬止损测算占权益比例"
                  >
                    <NumberInput
                      value={aiNativeBounds.maxSingleTradeRiskPct}
                      onValueChange={(v) => setAiNativeBounds((prev) => ({ ...prev, maxSingleTradeRiskPct: v }))}
                      min={0.5}
                      max={AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct}
                      step={0.5}
                    />
                  </Field>
                  <Field
                    label="24h 最低成交额（USDT）"
                    hint={`下限 $3M · 当前 $${fmtCompact(aiNativeBounds.minQuoteVolume24hUsd, 2)}`}
                  >
                    <NumberInput
                      value={aiNativeBounds.minQuoteVolume24hUsd}
                      onValueChange={(v) => setAiNativeBounds((prev) => ({ ...prev, minQuoteVolume24hUsd: v }))}
                      min={AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd}
                      step={500_000}
                    />
                  </Field>
                  <Field
                    label={`日亏熔断（1–${AI_NATIVE_SAFETY_BOUNDS.defaultDailyLossPct}%）`}
                    hint="必须开启，最低 1%"
                  >
                    <NumberInput
                      value={aiNativeBounds.maxDailyLossPercent}
                      onValueChange={(v) => setAiNativeBounds((prev) => ({ ...prev, maxDailyLossPercent: v }))}
                      min={1}
                      max={AI_NATIVE_SAFETY_BOUNDS.defaultDailyLossPct}
                      step={1}
                    />
                  </Field>
                  <Field
                    label={`总回撤熔断（1–${AI_NATIVE_SAFETY_BOUNDS.defaultTotalDrawdownPct}%）`}
                    hint="必须开启，最低 1%"
                  >
                    <NumberInput
                      value={aiNativeBounds.maxTotalDrawdownPercent}
                      onValueChange={(v) => setAiNativeBounds((prev) => ({ ...prev, maxTotalDrawdownPercent: v }))}
                      min={1}
                      max={AI_NATIVE_SAFETY_BOUNDS.defaultTotalDrawdownPct}
                      step={1}
                    />
                  </Field>

                  <div className="sm:col-span-2 space-y-1.5 border-t border-base-750/80 pt-2.5">
                    <div className="text-xs font-medium text-ink-hi">AI 模型（可选）</div>
                    <ModelCascadePicker
                      value={models.some((m) => m.id === aiModelId) ? aiModelId : ''}
                      onChange={setAiModelId}
                      providers={providers}
                      defaultAiModelId={catalog?.defaultAiModelId ?? null}
                      allowDefault
                      disabled={trader.isRunning}
                      disabledHint="切换 AI 模型需要先停止该机器人；其它参数可直接在线保存。"
                      onNavigateModels={onClose}
                      compact
                    />
                  </div>
                </div>

                {/* 若当前已停止且为模拟盘，支持受控切实盘（强制二次风险确认） */}
                {canSwitchPaperToLive && (
                  <div className="space-y-2 border-t border-base-750/80 pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-ink-hi">资金模式切换（仅停机态）</span>
                      <div className="inline-flex items-center gap-1 rounded-md border border-base-700 bg-base-900 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => {
                            setNextDryRun(true);
                            setExperimentalLiveAck(false);
                          }}
                          className={cn(
                            'rounded px-2 py-0.5 font-medium transition',
                            nextDryRun ? 'bg-accent/15 text-accent' : 'text-ink-lo hover:text-ink-hi',
                          )}
                        >
                          保持模拟盘
                        </button>
                        <button
                          type="button"
                          disabled={accounts.length === 0}
                          onClick={() => {
                            setNextDryRun(false);
                            setExperimentalLiveAck(false);
                            if (nextExchangeAccountId === '' && accounts[0]) {
                              setNextExchangeAccountId(accounts[0].id);
                            }
                          }}
                          className={cn(
                            'rounded px-2 py-0.5 font-medium transition',
                            !nextDryRun ? 'bg-warn/18 text-warn' : 'text-ink-lo hover:text-ink-hi',
                            accounts.length === 0 && 'cursor-not-allowed opacity-40',
                          )}
                        >
                          切换为实盘
                        </button>
                      </div>
                    </div>

                    {switchingToLive && trader.exchangeAccountId === null && (
                      <Field label="目标交易所账户">
                        <Select
                          value={nextExchangeAccountId}
                          onChange={(e) => {
                            setNextExchangeAccountId(e.target.value === '' ? '' : Number(e.target.value));
                            setExperimentalLiveAck(false);
                          }}
                        >
                          <option value="">请选择交易所账户</option>
                          {accounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.label} · {acc.testnet ? '测试网' : '主网'} · {acc.canTrade ? '可交易' : '只读'}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    )}

                    {requiresLiveAck && (
                      <div
                        role="alert"
                        className="space-y-2 rounded-md border border-warn/60 bg-warn/12 px-3 py-2.5 text-xs text-warn"
                      >
                        <div className="flex items-start gap-2 font-semibold">
                          <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
                          <span>即将把实验模式机器人从模拟盘切换为真实资金实盘，请确认使用隔离小资金子账号。</span>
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
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border border-base-750 bg-base-850/40 p-3">
                <Field label="策略">
                  <Select
                    value={strategyId ?? ''}
                    onChange={(e) => setStrategyId(e.target.value === '' ? null : Number(e.target.value))}
                  >
                    {(strategyId === null || !strategies.some((s) => s.id === strategyId)) && (
                      <option value="" disabled>
                        请选择策略
                      </option>
                    )}
                    {strategies.map((strategy) => (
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
                    providers={providers}
                    defaultAiModelId={catalog?.defaultAiModelId ?? null}
                    disabled={trader.isRunning}
                    disabledHint="切换 AI 模型需要先停止该机器人；其它配置可直接在线保存。"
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
                isSniperMode
                  ? '展开修改整点播报间隔与起始权益'
                  : '展开修改周期间隔与起始权益'
              }
              meta={section3Summary}
              defaultOpen={false}
            >
              <div className="space-y-3">
                <Field
                  label={isSniperMode ? '整点状态播报间隔（分钟，默认 60）' : '周期间隔（分钟）'}
                  hint={
                    isSniperMode
                      ? '后台 0-Token 雷达每 3m 静默扫描并按事件即时唤醒 AI；无事件时按本间隔做整点播报。'
                      : undefined
                  }
                >
                  <NumberInput value={cycleIntervalMinutes} onValueChange={setCycleIntervalMinutes} step={1} />
                </Field>

                {trader.exchangeAccountId === null ? (
                  <Field
                    label="模拟盘起始余额（USDT）"
                    hint="纯模拟盘：本金 + 已实现净额 = 当前模拟余额。本金创建时设定、此处不可改。"
                  >
                    <div className="num rounded-md border border-base-700 bg-base-850/60 px-3 py-2 text-base text-ink-mid">
                      {paperStartingBalance === null ? '—' : fmtNum(paperStartingBalance, 2)}
                    </div>
                  </Field>
                ) : (
                  <EquitySourceField state={equity} editing />
                )}

                <div className="border-t border-base-750/80 pt-3">
                  <Toggle
                    checked={telegramEnabled}
                    onChange={setTelegramEnabled}
                    label="开启本机 Telegram 通知与交互响应"
                    hint="仅开启此开关的机器人会向 Telegram 推送通知并在 Telegram 指令/列表中显示响应（支持运行中随时在列表或详情页热切）。"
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

          <p className="text-xs text-ink-faint" title={`最近周期 #${trader.lastCycleNumber}`}>
            模式创建时固定 · 保存后立即生效，不会自动重启。
          </p>
        </div>
      )}
    </SideDrawer>
  );
}
