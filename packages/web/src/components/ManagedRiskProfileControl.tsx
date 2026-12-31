import {
  DEFAULT_MANAGED_RISK_PROFILE,
  MANAGED_RISK_PROFILES,
  MANAGED_RISK_PROFILE_IDS,
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  MOMENTUM_SNIPER_PROFILES,
  PORTFOLIO_QUANT_BRAND_NAME,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  PORTFOLIO_QUANT_PROFILES,
  PORTFOLIO_QUANT_PROFILE_IDS,
  isManagedRiskProfileId,
  isMomentumSniper,
  isPortfolioQuant,
  isPortfolioQuantProfileId,
  type ManagedRiskProfileId,
  type PortfolioQuantProfileId,
  type TraderMode,
  type TraderRiskProfileId,
} from '@aq/shared';
import { AlertTriangle, ArrowRight, Flame, Scale, Shield, Sparkles } from 'lucide-react';
import { Button, Modal, cn } from './ui';

const PROFILE_ICON: Record<PortfolioQuantProfileId, typeof Shield> = {
  adaptive: Sparkles,
  conservative: Shield,
  balanced: Scale,
  aggressive: Flame,
};

/**
 * 深浅主题均满足 WCAG AA（≥ 4.5:1）的四档色彩体系。
 * 旗舰 `adaptive` 采用靛蓝机构色，与稳健绿 / 平衡天蓝 / 进取琥珀清晰分层；
 * 统一使用 `[[data-skin='light']_&]:...` 适配 Quill 浅色皮肤。
 */
const PROFILE_BADGE_TONE: Record<PortfolioQuantProfileId, string> = {
  adaptive:
    "border-indigo-400/45 bg-indigo-500/14 text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:bg-indigo-500/12 [[data-skin='light']_&]:text-indigo-800",
  conservative:
    "border-emerald-500/35 bg-emerald-500/10 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
  balanced:
    "border-sky-500/35 bg-sky-500/10 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
  aggressive:
    "border-amber-500/40 bg-amber-500/12 text-amber-300 [[data-skin='light']_&]:border-amber-700/35 [[data-skin='light']_&]:bg-amber-500/15 [[data-skin='light']_&]:text-amber-800",
};

const PROFILE_SEGMENT_ACTIVE: Record<PortfolioQuantProfileId, string> = {
  adaptive:
    "border-indigo-400/55 bg-indigo-500/20 text-indigo-200 [[data-skin='light']_&]:border-indigo-700/45 [[data-skin='light']_&]:bg-indigo-500/15 [[data-skin='light']_&]:text-indigo-900",
  conservative:
    "border-emerald-500/50 bg-emerald-500/18 text-emerald-200 [[data-skin='light']_&]:border-emerald-700/45 [[data-skin='light']_&]:bg-emerald-500/15 [[data-skin='light']_&]:text-emerald-900",
  balanced:
    "border-sky-500/50 bg-sky-500/18 text-sky-200 [[data-skin='light']_&]:border-sky-700/45 [[data-skin='light']_&]:bg-sky-500/15 [[data-skin='light']_&]:text-sky-900",
  aggressive:
    "border-amber-500/55 bg-amber-500/20 text-amber-200 [[data-skin='light']_&]:border-amber-700/50 [[data-skin='light']_&]:bg-amber-500/18 [[data-skin='light']_&]:text-amber-900",
};

const PROFILE_INLINE_TONE: Record<PortfolioQuantProfileId, string> = {
  adaptive: "text-indigo-300 [[data-skin='light']_&]:text-indigo-700",
  conservative: 'text-up',
  balanced: 'text-accent-hi',
  aggressive: 'text-warn',
};

/**
 * 按模式安全收窄风险档位：
 * - V4 组合量化支持 4 档（存量缺省安全回落 `'balanced'`，绝不静默漂移）；
 * - 智能托管 / 纯量化严格限制 3 档（误入 `'adaptive'` 防御性收窄回落 `'balanced'`）。
 */
export function resolveEffectiveRiskProfile(
  profile: TraderRiskProfileId | null | undefined,
  mode?: TraderMode,
): TraderRiskProfileId {
  if (mode && isPortfolioQuant(mode)) {
    return isPortfolioQuantProfileId(profile) ? profile : 'balanced';
  }
  return isManagedRiskProfileId(profile) ? profile : DEFAULT_MANAGED_RISK_PROFILE;
}

export function managedRiskProfileTitle(
  profile: TraderRiskProfileId,
  mode?: TraderMode,
): string {
  if (mode && isPortfolioQuant(mode)) {
    const id = resolveEffectiveRiskProfile(profile, mode);
    const v4 = PORTFOLIO_QUANT_PROFILES[id];
    const targetVolPct = Math.round(v4.targetPortAnnVol * 100);
    return (
      `${PORTFOLIO_QUANT_BRAND_NAME}（${PORTFOLIO_QUANT_ENGINE_VERSION} · 四引擎双池控波）· ${v4.label}：目标年化波动 ${targetVolPct}% · 动态杠杆 ≤ ${v4.maxGrossLeverage}x · 安全逐仓 ≤ ${v4.maxLeverage}× · ` +
      `方向优先回撤制动 ${v4.ddBrakeStartPct}%→${v4.ddBrakeEndPct}%（底仓 ${Math.round(v4.ddBrakeFloor * 100)}%，方向 ${Math.round(v4.ddBrakeDirFloor * 100)}% / 中性 ${Math.round(v4.ddBrakeNeutFloor * 100)}%）· ` +
      `单币敞口 ≤ ${Math.round(v4.maxSingleWeight * 100)}% · 波动自适应止损 ${v4.catastropheStopMinPct}%–${v4.catastropheStopMaxPct}% · ` +
      `保证金 ≤ ${v4.maxMarginUsage}% · 日亏熔断 ${v4.maxDailyLossPercent}% / 总回撤 ${v4.maxTotalDrawdownPercent}%。`
    );
  }
  if (mode && isMomentumSniper(mode)) {
    const id: ManagedRiskProfileId = isManagedRiskProfileId(profile)
      ? profile
      : DEFAULT_MANAGED_RISK_PROFILE;
    const sniper = MOMENTUM_SNIPER_PROFILES[id];
    return (
      `${MOMENTUM_SNIPER_BRAND_NAME}（${MOMENTUM_SNIPER_ENGINE_VERSION} · 三周期 A+ 雷达 + 6点盘口过滤）· ${sniper.label}：` +
      `单笔目标风险 ${sniper.targetRiskPct}%（上限 ${sniper.maxRiskPct}%）· 组合热力 ≤ ${sniper.maxHeatPct}% · 最多 ${sniper.maxPositions} 仓（同向 ≤ 2）· ` +
      `逐仓 ${sniper.minLeverage}×–${sniper.maxLeverage}×（强平 ≥ ${sniper.minLiqToSlRatio}×SL）· 连亏 2 笔冷却降至 ${sniper.cooldownRiskPct}% · ` +
      `TP1(+${sniper.tp1R}R) 落袋 ${Math.round(sniper.tp1Weight * 100)}% 转 BE+ → Shelf2 锁 TP1 → TP2(+${sniper.tp2R}R) · ` +
      `日亏熔断 ${sniper.maxDailyLossPercent}% / 总回撤 ${sniper.maxTotalDrawdownPercent}%。`
    );
  }
  const id: ManagedRiskProfileId = isManagedRiskProfileId(profile)
    ? profile
    : DEFAULT_MANAGED_RISK_PROFILE;
  const spec = MANAGED_RISK_PROFILES[id];
  return (
    `风险护栏 · ${spec.label}档：最多 ${spec.maxPositions} 仓 · 单笔风险 ${spec.riskPerTradePercent}% · 同向 ≤ ${spec.maxDirectionalRiskPercent}% · ` +
    `BTC/ETH ≤ ${spec.btcEthMaxLeverage}x · 山寨 ≤ ${spec.altcoinMaxLeverage}x · ` +
    `保证金 ≤ ${spec.maxMarginUsage}% · 日亏熔断 ${spec.maxDailyLossPercent}% / 总回撤 ${spec.maxTotalDrawdownPercent}%。` +
    '每单具体杠杆由模型在护栏与交易所真实上限内自主决策。'
  );
}

/** 列表页 / 总览页行内展示的紧凑风险档位徽章（支持智能托管/纯量化 3 档与 V5 机构组合 4 档，零额外请求）。 */
export function ManagedRiskBadge({
  profile,
  mode,
  variant = 'pill',
  className,
}: {
  profile: TraderRiskProfileId | null | undefined;
  mode?: TraderMode;
  variant?: 'pill' | 'inline';
  className?: string;
}) {
  const isV4 = Boolean(mode && isPortfolioQuant(mode));
  const isSniper = Boolean(mode && isMomentumSniper(mode));
  const id = resolveEffectiveRiskProfile(profile, mode);
  const v4Spec = isV4 ? PORTFOLIO_QUANT_PROFILES[id] : null;
  const sniperSpec = isSniper ? MOMENTUM_SNIPER_PROFILES[id as ManagedRiskProfileId] : null;
  const managedSpec = !isV4 && !isSniper ? MANAGED_RISK_PROFILES[id as ManagedRiskProfileId] : null;
  const Icon = PROFILE_ICON[id];
  const shortLabel = v4Spec
    ? v4Spec.shortLabel
    : sniperSpec
      ? sniperSpec.shortLabel
      : managedSpec!.shortLabel;
  const levText = v4Spec
    ? `≤${v4Spec.maxGrossLeverage}x`
    : sniperSpec
      ? `${sniperSpec.targetRiskPct}%·${sniperSpec.maxLeverage}x`
      : `${managedSpec!.btcEthMaxLeverage}/${managedSpec!.altcoinMaxLeverage}x`;

  if (variant === 'inline') {
    return (
      <span
        title={managedRiskProfileTitle(id, mode)}
        className={cn(
          'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium',
          PROFILE_INLINE_TONE[id],
          className,
        )}
      >
        <Icon aria-hidden className="h-3 w-3 shrink-0" />
        <span>{shortLabel}</span>
        <span className="num opacity-90">{levText}</span>
      </span>
    );
  }
  return (
    <span
      title={managedRiskProfileTitle(id, mode)}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px] font-medium leading-none',
        PROFILE_BADGE_TONE[id],
        className,
      )}
    >
      <Icon aria-hidden className="h-3 w-3 shrink-0" />
      <span>{shortLabel}</span>
      <span className="num opacity-85">{levText}</span>
    </span>
  );
}

/**
 * 机器人详情页外显的在线档位切换条（无需打开设置弹窗即可查看并一键切换，运行中立即热生效）。
 * V4 组合量化展示 4 档（旗舰「智能动态」置首）；智能托管 / 纯量化严格保持 3 档不动。
 */
export function ManagedRiskInlineSwitcher({
  value,
  mode,
  busy = false,
  disabled = false,
  feedback,
  inline = false,
  onChange,
}: {
  value: TraderRiskProfileId | null | undefined;
  mode?: TraderMode;
  busy?: boolean;
  disabled?: boolean;
  feedback?: string | null;
  /** 嵌入次要事实单行工具条时为 true：去掉独立外框与冗长标签，节约垂直高度。 */
  inline?: boolean;
  onChange: (next: TraderRiskProfileId) => void;
}) {
  const isV4 = Boolean(mode && isPortfolioQuant(mode));
  const isSniper = Boolean(mode && isMomentumSniper(mode));
  const current = resolveEffectiveRiskProfile(value, mode);
  const v4Spec = isV4 ? PORTFOLIO_QUANT_PROFILES[current] : null;
  const sniperSpec = isSniper ? MOMENTUM_SNIPER_PROFILES[current as ManagedRiskProfileId] : null;
  const managedSpec = !isV4 && !isSniper ? MANAGED_RISK_PROFILES[current as ManagedRiskProfileId] : null;
  const profileIds: ReadonlyArray<TraderRiskProfileId> = isV4
    ? PORTFOLIO_QUANT_PROFILE_IDS
    : MANAGED_RISK_PROFILE_IDS;

  const segmentGroup = (
    <div
      role="group"
      aria-label={
        v4Spec
          ? `${PORTFOLIO_QUANT_BRAND_NAME}风控档位`
          : sniperSpec
            ? `${MOMENTUM_SNIPER_BRAND_NAME}风控档位`
            : '智能托管风险护栏档位'
      }
      className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-base-750 bg-base-950/70 p-0.5"
    >
      {profileIds.map((id) => {
        const label = isV4
          ? PORTFOLIO_QUANT_PROFILES[id].shortLabel
          : isSniper
            ? MOMENTUM_SNIPER_PROFILES[id as ManagedRiskProfileId].shortLabel
            : MANAGED_RISK_PROFILES[id as ManagedRiskProfileId].label;
        const Icon = PROFILE_ICON[id];
        const active = current === id;
        return (
          <button
            key={id}
            type="button"
            disabled={disabled || busy}
            aria-pressed={active}
            title={managedRiskProfileTitle(id, mode)}
            onClick={() => {
              if (!active) onChange(id);
            }}
            className={cn(
              inline
                ? 'inline-flex h-8 items-center gap-1 whitespace-nowrap rounded border px-2 text-xs font-medium leading-none transition sm:h-5 sm:px-1.5 sm:text-[11px]'
                : 'inline-flex h-8 items-center gap-1 whitespace-nowrap rounded border px-2.5 text-xs font-medium transition sm:h-6 sm:px-2',
              active
                ? PROFILE_SEGMENT_ACTIVE[id]
                : 'border-transparent text-ink-lo hover:bg-base-800/70 hover:text-ink-hi',
              (disabled || busy) && 'cursor-not-allowed opacity-60',
            )}
          >
            <Icon aria-hidden className="h-3 w-3 shrink-0" />
            <span>{label}</span>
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
          title={managedRiskProfileTitle(current, mode)}
        >
          {v4Spec ? (
            <>
              控波 <strong className="font-semibold text-ink-hi">{Math.round(v4Spec.targetPortAnnVol * 100)}%</strong> · 杠杆{' '}
              <strong className="font-semibold text-ink-hi">≤{v4Spec.maxGrossLeverage}x</strong> · 制动{' '}
              <strong className="font-semibold text-ink-hi">
                {v4Spec.ddBrakeStartPct}%→{v4Spec.ddBrakeEndPct}%
              </strong>
            </>
          ) : sniperSpec ? (
            <>
              单笔 <strong className="font-semibold text-ink-hi">{sniperSpec.targetRiskPct}%</strong> · 热力{' '}
              <strong className="font-semibold text-ink-hi">≤{sniperSpec.maxHeatPct}%</strong> · 逐仓{' '}
              <strong className="font-semibold text-ink-hi">
                {sniperSpec.minLeverage}–{sniperSpec.maxLeverage}x
              </strong>
            </>
          ) : (
            <>
              单笔 <strong className="font-semibold text-ink-hi">{managedSpec!.riskPerTradePercent}%</strong> ·{' '}
              <strong className="font-semibold text-ink-hi">
                {managedSpec!.btcEthMaxLeverage}/{managedSpec!.altcoinMaxLeverage}x
              </strong>{' '}
              · 熔断 <strong className="font-semibold text-ink-hi">{managedSpec!.maxDailyLossPercent}%</strong>
            </>
          )}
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
      <span className="text-xs font-medium text-ink-lo">
        {v4Spec || sniperSpec ? '风控档位' : '风险护栏'}
      </span>
      {segmentGroup}
      <span className="num text-xs text-ink-lo" title={managedRiskProfileTitle(current, mode)}>
        {v4Spec ? (
          <>
            目标波动 <strong className="font-semibold text-ink-hi">{Math.round(v4Spec.targetPortAnnVol * 100)}%</strong> · 动态杠杆 ≤{' '}
            <strong className="font-semibold text-ink-hi">{v4Spec.maxGrossLeverage}x</strong> · 安全逐仓 ≤{' '}
            <strong className="font-semibold text-ink-hi">{v4Spec.maxLeverage}×</strong> · 回撤制动{' '}
            <strong className="font-semibold text-ink-hi">
              {v4Spec.ddBrakeStartPct}%→{v4Spec.ddBrakeEndPct}%
            </strong>{' '}
            · 止损{' '}
            <strong className="font-semibold text-ink-hi">
              {v4Spec.catastropheStopMinPct}%–{v4Spec.catastropheStopMaxPct}%
            </strong>{' '}
            · 日亏熔断 <strong className="font-semibold text-ink-hi">{v4Spec.maxDailyLossPercent}%</strong>
          </>
        ) : sniperSpec ? (
          <>
            单笔风险 <strong className="font-semibold text-ink-hi">{sniperSpec.targetRiskPct}%</strong> · 热力 ≤{' '}
            <strong className="font-semibold text-ink-hi">{sniperSpec.maxHeatPct}%</strong> · 最多{' '}
            <strong className="font-semibold text-ink-hi">{sniperSpec.maxPositions} 仓</strong> · 逐仓{' '}
            <strong className="font-semibold text-ink-hi">
              {sniperSpec.minLeverage}×–{sniperSpec.maxLeverage}×
            </strong>{' '}
            · 强平 ≥ <strong className="font-semibold text-ink-hi">{sniperSpec.minLiqToSlRatio}×SL</strong> · 冷却{' '}
            <strong className="font-semibold text-ink-hi">{sniperSpec.cooldownRiskPct}%</strong>
          </>
        ) : (
          <>
            单笔 <strong className="font-semibold text-ink-hi">{managedSpec!.riskPerTradePercent}%</strong> · 主流 ≤{' '}
            <strong className="font-semibold text-ink-hi">{managedSpec!.btcEthMaxLeverage}x</strong> · 山寨 ≤{' '}
            <strong className="font-semibold text-ink-hi">{managedSpec!.altcoinMaxLeverage}x</strong> · 保证金 ≤{' '}
            <strong className="font-semibold text-ink-hi">{managedSpec!.maxMarginUsage}%</strong> · 日亏熔断{' '}
            <strong className="font-semibold text-ink-hi">{managedSpec!.maxDailyLossPercent}%</strong>
          </>
        )}
      </span>
      {busy ? (
        <span className="text-xs text-accent">切换中…</span>
      ) : feedback ? (
        <span className="text-xs text-up">{feedback}</span>
      ) : null}
    </div>
  );
}

const PROFILE_RISK_RANK: Record<PortfolioQuantProfileId, number> = {
  conservative: 0,
  balanced: 1,
  adaptive: 2,
  aggressive: 3,
};

export interface RiskConfirmComparisonRow {
  label: string;
  prev: string;
  next: string;
  increased: boolean;
}

/** 构造实盘热切风险档位二次确认对比表（纯函数，供组件渲染与单元测试共用）。 */
export function buildRiskConfirmComparisonRows(
  current: TraderRiskProfileId,
  target: TraderRiskProfileId,
  mode?: TraderMode,
): RiskConfirmComparisonRow[] {
  const v4Mode = Boolean(mode && isPortfolioQuant(mode));
  if (v4Mode) {
    const v4Before = PORTFOLIO_QUANT_PROFILES[resolveEffectiveRiskProfile(current, mode)];
    const v4After = PORTFOLIO_QUANT_PROFILES[resolveEffectiveRiskProfile(target, mode)];
    return [
      {
        label: '目标年化波动率',
        prev: `${Math.round(v4Before.targetPortAnnVol * 100)}%`,
        next: `${Math.round(v4After.targetPortAnnVol * 100)}%`,
        increased: v4After.targetPortAnnVol > v4Before.targetPortAnnVol,
      },
      {
        label: '动态杠杆上限',
        prev: `≤ ${v4Before.maxGrossLeverage}x`,
        next: `≤ ${v4After.maxGrossLeverage}x`,
        increased: v4After.maxGrossLeverage > v4Before.maxGrossLeverage,
      },
      {
        label: '平滑回撤制动',
        prev: `${v4Before.ddBrakeStartPct}%→${v4Before.ddBrakeEndPct}%（底仓 ${Math.round(v4Before.ddBrakeFloor * 100)}%）`,
        next: `${v4After.ddBrakeStartPct}%→${v4After.ddBrakeEndPct}%（底仓 ${Math.round(v4After.ddBrakeFloor * 100)}%）`,
        increased:
          v4After.ddBrakeStartPct > v4Before.ddBrakeStartPct ||
          v4After.ddBrakeFloor > v4Before.ddBrakeFloor,
      },
      {
        label: '单币敞口上限',
        prev: `≤ ${Math.round(v4Before.maxSingleWeight * 100)}%`,
        next: `≤ ${Math.round(v4After.maxSingleWeight * 100)}%`,
        increased: v4After.maxSingleWeight > v4Before.maxSingleWeight,
      },
      {
        label: '波动自适应止损',
        prev: `${v4Before.catastropheStopMinPct}%–${v4Before.catastropheStopMaxPct}%`,
        next: `${v4After.catastropheStopMinPct}%–${v4After.catastropheStopMaxPct}%`,
        increased: v4After.catastropheStopMaxPct > v4Before.catastropheStopMaxPct,
      },
      {
        label: '日亏熔断 / 总回撤',
        prev: `${v4Before.maxDailyLossPercent}% / ${v4Before.maxTotalDrawdownPercent}%`,
        next: `${v4After.maxDailyLossPercent}% / ${v4After.maxTotalDrawdownPercent}%`,
        increased:
          v4After.maxDailyLossPercent > v4Before.maxDailyLossPercent ||
          v4After.maxTotalDrawdownPercent > v4Before.maxTotalDrawdownPercent,
      },
    ];
  }

  if (mode && isMomentumSniper(mode)) {
    const before =
      MOMENTUM_SNIPER_PROFILES[isManagedRiskProfileId(current) ? current : DEFAULT_MANAGED_RISK_PROFILE];
    const after =
      MOMENTUM_SNIPER_PROFILES[isManagedRiskProfileId(target) ? target : DEFAULT_MANAGED_RISK_PROFILE];
    return [
      {
        label: '单笔目标风险（正常 / 冷却）',
        prev: `${before.targetRiskPct}% / ${before.cooldownRiskPct}%`,
        next: `${after.targetRiskPct}% / ${after.cooldownRiskPct}%`,
        increased: after.targetRiskPct > before.targetRiskPct,
      },
      {
        label: '组合热力上限（正常 / 冷却）',
        prev: `${before.maxHeatPct}% / ${before.cooldownHeatPct}%`,
        next: `${after.maxHeatPct}% / ${after.cooldownHeatPct}%`,
        increased: after.maxHeatPct > before.maxHeatPct,
      },
      {
        label: '最大并发槽位（同向 ≤2）',
        prev: `${before.maxPositions} 仓`,
        next: `${after.maxPositions} 仓`,
        increased: after.maxPositions > before.maxPositions,
      },
      {
        label: '逐仓杠杆 / 强平安全垫',
        prev: `${before.minLeverage}–${before.maxLeverage}× · ≥${before.minLiqToSlRatio}×SL`,
        next: `${after.minLeverage}–${after.maxLeverage}× · ≥${after.minLiqToSlRatio}×SL`,
        increased:
          after.maxLeverage > before.maxLeverage || after.minLiqToSlRatio < before.minLiqToSlRatio,
      },
      {
        label: '单仓 / 组合名义上限',
        prev: `${before.maxPositionNotionalMult}× / ${before.maxPortfolioNotionalMult}×`,
        next: `${after.maxPositionNotionalMult}× / ${after.maxPortfolioNotionalMult}×`,
        increased: after.maxPortfolioNotionalMult > before.maxPortfolioNotionalMult,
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
  }

  const before =
    MANAGED_RISK_PROFILES[isManagedRiskProfileId(current) ? current : DEFAULT_MANAGED_RISK_PROFILE];
  const after =
    MANAGED_RISK_PROFILES[isManagedRiskProfileId(target) ? target : DEFAULT_MANAGED_RISK_PROFILE];
  return [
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
}

/**
 * 实盘机器人切换风险护栏前的二次确认弹窗（防手机滑屏或桌面误点直改实盘护栏）。
 * V4 组合量化展示完整机构参数对比（目标年化波动率 / 动态杠杆上限 / 平滑回撤制动 / 单币敞口 / 波动自适应止损 / 日亏熔断）；
 * 智能托管 / 纯量化保持原 3 档护栏对比。
 */
export function ManagedRiskConfirmModal({
  open,
  current,
  target,
  mode,
  traderName,
  running = false,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  current: TraderRiskProfileId;
  target: TraderRiskProfileId | null;
  mode?: TraderMode;
  traderName?: string;
  running?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (next: TraderRiskProfileId) => void;
}) {
  if (!target) return null;
  const v4Mode = Boolean(mode && isPortfolioQuant(mode));
  const sniperMode = Boolean(mode && isMomentumSniper(mode));
  const resolvedCurrent = resolveEffectiveRiskProfile(current, mode);
  const resolvedTarget = resolveEffectiveRiskProfile(target, mode);
  const beforeLabel = v4Mode
    ? PORTFOLIO_QUANT_PROFILES[resolvedCurrent].label
    : sniperMode
      ? MOMENTUM_SNIPER_PROFILES[resolvedCurrent as ManagedRiskProfileId].label
      : MANAGED_RISK_PROFILES[resolvedCurrent as ManagedRiskProfileId].label;
  const afterLabel = v4Mode
    ? PORTFOLIO_QUANT_PROFILES[resolvedTarget].label
    : sniperMode
      ? MOMENTUM_SNIPER_PROFILES[resolvedTarget as ManagedRiskProfileId].label
      : MANAGED_RISK_PROFILES[resolvedTarget as ManagedRiskProfileId].label;
  const raisingRisk = PROFILE_RISK_RANK[resolvedTarget] > PROFILE_RISK_RANK[resolvedCurrent];
  const rows = buildRiskConfirmComparisonRows(resolvedCurrent, resolvedTarget, mode);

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
            onClick={() => onConfirm(resolvedTarget)}
          >
            确认切至「{afterLabel}」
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
          即将把风险护栏从「{beforeLabel}」切换为「{afterLabel}」。
          {running ? '确认后将在下一决策周期立即生效。' : '将在下次启动后按新档位执行。'}
        </div>

        <div className="overflow-hidden rounded-lg border border-base-750 bg-base-950/60">
          <div className="grid grid-cols-[1fr_auto_auto] items-center gap-x-3 border-b border-base-800 bg-base-850/60 px-3 py-1.5 text-[11px] font-medium text-ink-lo">
            <span>风控参数</span>
            <span className="text-right">变更前（{beforeLabel}）</span>
            <span className="text-right">变更后（{afterLabel}）</span>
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
