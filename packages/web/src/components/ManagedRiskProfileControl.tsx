import {
  DEFAULT_MANAGED_RISK_PROFILE,
  MANAGED_RISK_PROFILES,
  MANAGED_RISK_PROFILE_IDS,
  type ManagedRiskProfileId,
} from '@aq/shared';
import { AlertTriangle, ArrowRight, Flame, Scale, Shield } from 'lucide-react';
import { Button, Modal, cn } from './ui';

const PROFILE_ICON: Record<ManagedRiskProfileId, typeof Shield> = {
  conservative: Shield,
  balanced: Scale,
  aggressive: Flame,
};

/**
 * 深浅主题均满足 WCAG AA（≥ 4.5:1）的三档色彩体系。
 * 统一使用 `[[data-skin='light']_&]:...` 适配 Quill 浅色皮肤。
 */
const PROFILE_BADGE_TONE: Record<ManagedRiskProfileId, string> = {
  conservative:
    "border-emerald-500/35 bg-emerald-500/10 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
  balanced:
    "border-sky-500/35 bg-sky-500/10 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
  aggressive:
    "border-amber-500/40 bg-amber-500/12 text-amber-300 [[data-skin='light']_&]:border-amber-700/35 [[data-skin='light']_&]:bg-amber-500/15 [[data-skin='light']_&]:text-amber-800",
};

const PROFILE_SEGMENT_ACTIVE: Record<ManagedRiskProfileId, string> = {
  conservative:
    "border-emerald-500/50 bg-emerald-500/18 text-emerald-200 [[data-skin='light']_&]:border-emerald-700/45 [[data-skin='light']_&]:bg-emerald-500/15 [[data-skin='light']_&]:text-emerald-900",
  balanced:
    "border-sky-500/50 bg-sky-500/18 text-sky-200 [[data-skin='light']_&]:border-sky-700/45 [[data-skin='light']_&]:bg-sky-500/15 [[data-skin='light']_&]:text-sky-900",
  aggressive:
    "border-amber-500/55 bg-amber-500/20 text-amber-200 [[data-skin='light']_&]:border-amber-700/50 [[data-skin='light']_&]:bg-amber-500/18 [[data-skin='light']_&]:text-amber-900",
};

export function managedRiskProfileTitle(profile: ManagedRiskProfileId): string {
  const spec = MANAGED_RISK_PROFILES[profile];
  return (
    `风险护栏 · ${spec.label}档：最多 ${spec.maxPositions} 仓 · 单笔风险 ${spec.riskPerTradePercent}% · 同向 ≤ ${spec.maxDirectionalRiskPercent}% · ` +
    `BTC/ETH ≤ ${spec.btcEthMaxLeverage}x · 山寨 ≤ ${spec.altcoinMaxLeverage}x · ` +
    `保证金 ≤ ${spec.maxMarginUsage}% · 日亏熔断 ${spec.maxDailyLossPercent}% / 总回撤 ${spec.maxTotalDrawdownPercent}%。` +
    '每单具体杠杆由模型在护栏与交易所真实上限内自主决策。'
  );
}

const PROFILE_INLINE_TONE: Record<ManagedRiskProfileId, string> = {
  conservative: 'text-up',
  balanced: 'text-accent-hi',
  aggressive: 'text-warn',
};

/** 列表页 / 总览页行内展示的紧凑风险档位徽章（仅智能托管模式渲染）。 */
export function ManagedRiskBadge({
  profile,
  variant = 'pill',
  className,
}: {
  profile: ManagedRiskProfileId | null | undefined;
  variant?: 'pill' | 'inline';
  className?: string;
}) {
  const id = profile ?? DEFAULT_MANAGED_RISK_PROFILE;
  const spec = MANAGED_RISK_PROFILES[id];
  const Icon = PROFILE_ICON[id];
  if (variant === 'inline') {
    return (
      <span
        title={managedRiskProfileTitle(id)}
        className={cn(
          'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium',
          PROFILE_INLINE_TONE[id],
          className,
        )}
      >
        <Icon aria-hidden className="h-3 w-3 shrink-0" />
        <span>{spec.shortLabel}</span>
        <span className="num opacity-90">
          {spec.btcEthMaxLeverage}/{spec.altcoinMaxLeverage}x
        </span>
      </span>
    );
  }
  return (
    <span
      title={managedRiskProfileTitle(id)}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px] font-medium leading-none',
        PROFILE_BADGE_TONE[id],
        className,
      )}
    >
      <Icon aria-hidden className="h-3 w-3 shrink-0" />
      <span>{spec.shortLabel}</span>
      <span className="num opacity-85">
        {spec.btcEthMaxLeverage}/{spec.altcoinMaxLeverage}x
      </span>
    </span>
  );
}

/**
 * 机器人详情页外显的在线档位切换条（无需打开设置弹窗即可查看并一键切换，运行中立即热生效）。
 */
export function ManagedRiskInlineSwitcher({
  value,
  busy = false,
  disabled = false,
  feedback,
  inline = false,
  onChange,
}: {
  value: ManagedRiskProfileId | null | undefined;
  busy?: boolean;
  disabled?: boolean;
  feedback?: string | null;
  /** 嵌入次要事实单行工具条时为 true：去掉独立外框与冗长标签，节约垂直高度。 */
  inline?: boolean;
  onChange: (next: ManagedRiskProfileId) => void;
}) {
  const current = value ?? DEFAULT_MANAGED_RISK_PROFILE;
  const spec = MANAGED_RISK_PROFILES[current];
  const segmentGroup = (
    <div
      role="group"
      aria-label="智能托管风险护栏档位"
      className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-base-750 bg-base-950/70 p-0.5"
    >
      {MANAGED_RISK_PROFILE_IDS.map((id) => {
        const item = MANAGED_RISK_PROFILES[id];
        const Icon = PROFILE_ICON[id];
        const active = current === id;
        return (
          <button
            key={id}
            type="button"
            disabled={disabled || busy}
            aria-pressed={active}
            title={managedRiskProfileTitle(id)}
            onClick={() => {
              if (!active) onChange(id);
            }}
            className={cn(
              inline
                ? 'inline-flex h-8 items-center gap-1 whitespace-nowrap rounded border px-2.5 text-xs font-medium leading-none transition sm:h-5 sm:px-1.5 sm:text-[11px]'
                : 'inline-flex h-8 items-center gap-1 whitespace-nowrap rounded border px-2.5 text-xs font-medium transition sm:h-6 sm:px-2',
              active
                ? PROFILE_SEGMENT_ACTIVE[id]
                : 'border-transparent text-ink-lo hover:bg-base-800/70 hover:text-ink-hi',
              (disabled || busy) && 'cursor-not-allowed opacity-60',
            )}
          >
            <Icon aria-hidden className="h-3 w-3 shrink-0" />
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );

  if (inline) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5">
        {segmentGroup}
        <span
          className="num hidden whitespace-nowrap text-[11px] text-ink-lo 2xl:inline"
          title={managedRiskProfileTitle(current)}
        >
          单笔 <strong className="font-semibold text-ink-hi">{spec.riskPerTradePercent}%</strong> ·{' '}
          <strong className="font-semibold text-ink-hi">
            {spec.btcEthMaxLeverage}/{spec.altcoinMaxLeverage}x
          </strong>{' '}
          · 熔断 <strong className="font-semibold text-ink-hi">{spec.maxDailyLossPercent}%</strong>
        </span>
        {busy ? (
          <span className="whitespace-nowrap text-[11px] text-accent">切换中…</span>
        ) : feedback ? (
          <span className="whitespace-nowrap text-[11px] text-up">{feedback}</span>
        ) : null}
      </span>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg border border-base-750 bg-base-900/60 px-2.5 py-1.5">
      <span className="text-xs font-medium text-ink-lo">风险护栏</span>
      {segmentGroup}
      <span
        className="num text-xs text-ink-lo"
        title={managedRiskProfileTitle(current)}
      >
        单笔 <strong className="font-semibold text-ink-hi">{spec.riskPerTradePercent}%</strong> · 主流 ≤{' '}
        <strong className="font-semibold text-ink-hi">{spec.btcEthMaxLeverage}x</strong> · 山寨 ≤{' '}
        <strong className="font-semibold text-ink-hi">{spec.altcoinMaxLeverage}x</strong> · 保证金 ≤{' '}
        <strong className="font-semibold text-ink-hi">{spec.maxMarginUsage}%</strong> · 日亏熔断{' '}
        <strong className="font-semibold text-ink-hi">{spec.maxDailyLossPercent}%</strong>
      </span>
      {busy ? (
        <span className="text-xs text-accent">切换中…</span>
      ) : feedback ? (
        <span className="text-xs text-up">{feedback}</span>
      ) : null}
    </div>
  );
}

const PROFILE_RISK_RANK: Record<ManagedRiskProfileId, number> = {
  conservative: 0,
  balanced: 1,
  aggressive: 2,
};

/**
 * 实盘机器人切换风险护栏前的二次确认弹窗（防手机滑屏或桌面误点直改实盘护栏）。
 * 清晰对照变更前后的单笔风险 %、BTC/ETH 与山寨最大杠杆以及熔断上限。
 */
export function ManagedRiskConfirmModal({
  open,
  current,
  target,
  traderName,
  running = false,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  current: ManagedRiskProfileId;
  target: ManagedRiskProfileId | null;
  traderName?: string;
  running?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (next: ManagedRiskProfileId) => void;
}) {
  if (!target) return null;
  const before = MANAGED_RISK_PROFILES[current];
  const after = MANAGED_RISK_PROFILES[target];
  const raisingRisk = PROFILE_RISK_RANK[target] > PROFILE_RISK_RANK[current];
  const rows: Array<{ label: string; prev: string; next: string; increased: boolean }> = [
    {
      label: '单笔风险上限',
      prev: `${before.riskPerTradePercent}%`,
      next: `${after.riskPerTradePercent}%`,
      increased: after.riskPerTradePercent > before.riskPerTradePercent,
    },
    {
      label: 'BTC / ETH 最大杠杆',
      prev: `${before.btcEthMaxLeverage}x`,
      next: `${after.btcEthMaxLeverage}x`,
      increased: after.btcEthMaxLeverage > before.btcEthMaxLeverage,
    },
    {
      label: '山寨币最大杠杆',
      prev: `${before.altcoinMaxLeverage}x`,
      next: `${after.altcoinMaxLeverage}x`,
      increased: after.altcoinMaxLeverage > before.altcoinMaxLeverage,
    },
    {
      label: '最大同时持仓 / 保证金上限',
      prev: `${before.maxPositions} 仓 · ${before.maxMarginUsage}%`,
      next: `${after.maxPositions} 仓 · ${after.maxMarginUsage}%`,
      increased: after.maxPositions > before.maxPositions || after.maxMarginUsage > before.maxMarginUsage,
    },
    {
      label: '日亏熔断 / 总回撤上限',
      prev: `${before.maxDailyLossPercent}% / ${before.maxTotalDrawdownPercent}%`,
      next: `${after.maxDailyLossPercent}% / ${after.maxTotalDrawdownPercent}%`,
      increased:
        after.maxDailyLossPercent > before.maxDailyLossPercent ||
        after.maxTotalDrawdownPercent > before.maxTotalDrawdownPercent,
    },
  ];

  return (
    <Modal
      open={open}
      onClose={onCancel}
      width="max-w-md"
      title={
        <span className="inline-flex items-center gap-1.5">
          <AlertTriangle aria-hidden className={cn('h-4 w-4 shrink-0', raisingRisk ? 'text-warn' : 'text-accent')} />
          <span>确认切换实盘风险护栏</span>
        </span>
      }
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button
            variant={raisingRisk ? 'warn' : 'primary'}
            busy={busy}
            disabled={busy}
            onClick={() => onConfirm(target)}
          >
            确认切至「{after.label}」
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-xs">
        <div
          className={cn(
            'rounded-lg border px-3 py-2 leading-relaxed',
            raisingRisk
              ? 'border-warn/40 bg-warn/10 text-ink-hi'
              : 'border-base-750 bg-base-850/70 text-ink-mid',
          )}
        >
          {traderName ? <strong className="font-semibold text-ink-strong">{traderName}</strong> : '当前机器人'}
          处于<strong className="mx-0.5 font-semibold text-warn">实盘（真实资金）</strong>模式，
          即将把风险护栏从「{before.label}」切换为「{after.label}」。
          {running ? '确认后将在下一决策周期立即生效。' : '将在下次启动后按新档位执行。'}
        </div>

        <div className="overflow-hidden rounded-lg border border-base-750 bg-base-950/60">
          <div className="grid grid-cols-[1fr_auto_auto] items-center gap-x-3 border-b border-base-800 bg-base-850/60 px-3 py-1.5 text-[11px] font-medium text-ink-lo">
            <span>风控参数</span>
            <span className="text-right">变更前（{before.label}）</span>
            <span className="text-right">变更后（{after.label}）</span>
          </div>
          <div className="divide-y divide-base-800/80">
            {rows.map((row) => (
              <div
                key={row.label}
                className="grid grid-cols-[1fr_auto_auto] items-center gap-x-3 px-3 py-2 text-xs"
              >
                <span className="text-ink-lo">{row.label}</span>
                <span className="num text-right text-ink-mid">{row.prev}</span>
                <span
                  className={cn(
                    'num inline-flex items-center justify-end gap-1 font-semibold',
                    row.prev === row.next
                      ? 'text-ink-mid'
                      : row.increased
                        ? 'text-warn'
                        : 'text-up',
                  )}
                >
                  <ArrowRight aria-hidden className="h-3 w-3 shrink-0 opacity-60" />
                  <span>{row.next}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}
