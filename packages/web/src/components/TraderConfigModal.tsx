import { useEffect, useRef, useState } from 'react';
import {
  AI_MANAGED_PRESET_MODEL,
  DEFAULT_MANAGED_RISK_PROFILE,
  isAiDriven,
  usesManagedRiskProfile,
  usesModelPicker as modeUsesModelPicker,
  type ManagedRiskProfileId,
} from '@aq/shared';
import { api, type AiModelRow, type ExchangeAccountRow, type TraderRow } from '../lib/api';
import { MODE_LABEL } from '../lib/glossary';
import { fmtNum } from '../lib/format';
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
import { DrawerSectionHeader, RiskProfileComparisonCards } from './TraderModals';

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
  const [accounts, setAccounts] = useState<ExchangeAccountRow[] | null>(null);
  const [models, setModels] = useState<AiModelRow[] | null>(null);
  const [strategies, setStrategies] = useState<Array<{ id: number; name: string }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [aiModelId, setAiModelId] = useState(0);
  const [strategyId, setStrategyId] = useState<number | null>(null);
  const [managedRiskProfile, setManagedRiskProfile] = useState<ManagedRiskProfileId>(
    DEFAULT_MANAGED_RISK_PROFILE,
  );
  const [cycleIntervalMinutes, setCycleIntervalMinutes] = useState(15);
  const [baselineWarning, setBaselineWarning] = useState<string | null>(null);
  const prefilledFor = useRef<string | null>(null);

  const exchangeAccountId = trader?.exchangeAccountId ?? 0;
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
    setAiModelId(trader.aiModelId);
    setStrategyId(trader.strategyId);
    setManagedRiskProfile(trader.managedRiskProfile ?? DEFAULT_MANAGED_RISK_PROFILE);
    setCycleIntervalMinutes(trader.cycleIntervalMinutes);
    setError(null);
    setBaselineWarning(null);

    let alive = true;
    void Promise.all([api.exchangeAccounts(), api.aiModels(), api.strategies()])
      .then(([a, m, s]) => {
        if (!alive) return;
        setAccounts(a);
        setModels(m);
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
    setBusy(true);
    try {
      const manualEquity = equityPayload(equity);
      const nextInitialEquity =
        manualEquity !== undefined
          ? manualEquity
          : !equity.manual && equity.fetched !== null
            ? equity.fetched
            : undefined;
      const updated = await api.updateTrader(trader.id, {
        name: name.trim(),
        ...(usesModelPicker && !trader.isRunning ? { aiModelId } : {}),
        strategyId: strategyId ?? undefined,
        ...(usesManagedRiskProfile(trader.mode) ? { managedRiskProfile } : {}),
        cycleIntervalMinutes,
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
  const section3Summary = `每 ${cycleIntervalMinutes}m · ${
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
          <Button variant="primary" onClick={save} busy={busy} disabled={!ready}>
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
                    {trader.mode === 'quant'
                      ? '纯量化护栏档位对比（保存后下一轮立即生效）'
                      : '智能托管护栏档位对比（保存后下一轮立即生效）'}
                  </span>
                  {trader.mode === 'quant' ? (
                    <Badge tone="up" className="num">
                      零 LLM · 确定性引擎
                    </Badge>
                  ) : (
                    <Badge tone="accent" className="num">
                      {AI_MANAGED_PRESET_MODEL}
                    </Badge>
                  )}
                </div>
                <RiskProfileComparisonCards
                  value={managedRiskProfile}
                  onChange={setManagedRiskProfile}
                />
                <p className="text-[11px] text-ink-faint">
                  {trader.mode === 'quant'
                    ? '每单杠杆按止损宽度与强平安全距离（≥2.5×SL）由代码自动计算，实际杠杆不超过所选档位与交易所账号上限。'
                    : '每单杠杆由模型在护栏与交易所账号上限内自主决策，实际杠杆取两者较小值。'}
                </p>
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
                  <Field
                    label="AI 模型"
                    hint={trader.isRunning ? '切换 AI 模型需要先停止该机器人；其它配置可直接在线保存。' : undefined}
                  >
                    <Select
                      value={aiModelId}
                      disabled={trader.isRunning}
                      onChange={(e) => setAiModelId(Number(e.target.value))}
                    >
                      {models.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
              </div>
            )}
          </section>

          {/* ③ 资金与高级启动参数（可折叠） */}
          <section className="space-y-3 border-t border-base-750 pt-4">
            <DrawerSectionHeader step={3} title="资金与高级启动参数" />

            <Collapsible title="展开修改周期间隔与起始权益" meta={section3Summary} defaultOpen={false}>
              <div className="space-y-3">
                <Field label="周期间隔（分钟）">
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
