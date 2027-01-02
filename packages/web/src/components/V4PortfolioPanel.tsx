import { useMemo, useState, type ReactNode } from 'react';
import {
  PORTFOLIO_QUANT_BRAND_NAME,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  PORTFOLIO_QUANT_PROFILES,
  isPortfolioQuantProfileId,
  type V4AllocationOverviewItem,
  type V4DrawdownBrakeState,
  type V4ExecutionBreakdown,
  type V4PortfolioOverview,
  type V4PositionDeviationItem,
  type V4RegimeId,
  type V4RegimeOverview,
  type V4SleeveAttributionItem,
  type V4SleeveId,
  type V4SleeveOverviewItem,
  type V4SleeveSource,
} from '@aq/shared';
import {
  Activity,
  Brain,
  ChevronRight,
  Clock,
  Coins,
  Flame,
  Gauge,
  Layers,
  Scale,
  ShieldAlert,
  Sparkles,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { fmtPercent, fmtUsd, fmtUsdSigned, pnlColor, timeAgo } from '../lib/format';
import { cn } from './ui';

export type AllocationFilter =
  | 'all'
  | 'long'
  | 'short'
  | 'carry'
  | 'trend'
  | 'csmom'
  | 'flow_attn';

export const SOURCE_META: Record<
  V4SleeveSource,
  { label: string; shortLabel: string; className: string; title: string }
> = {
  both: {
    label: '多引擎共振',
    shortLabel: '共振',
    className:
      "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
    title: '资金费套利与宏观趋势引擎同时给出权重贡献，内部自动净额轧差。',
  },
  multi: {
    label: '多引擎共振',
    shortLabel: '共振',
    className:
      "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
    title: '多个子引擎（资金费套利 / 宏观趋势 / 5日横截面动量 / 资金流突破）协同触发，同币多空自动净额轧差。',
  },
  carry: {
    label: '资金费',
    shortLabel: '资金费',
    className:
      "border-sky-500/35 bg-sky-500/12 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
    title: '引擎 A（24h 资金费分批 3.0）：每 24h 连续重叠分批轮动，融合 Carry 与费率夏普并做波动率中性对冲。',
  },
  trend: {
    label: '宏观趋势',
    shortLabel: '趋势',
    className:
      "border-violet-500/35 bg-violet-500/12 text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:bg-violet-500/12 [[data-skin='light']_&]:text-violet-800",
    title: '引擎 B（宏观趋势 3.0）：Top-12 流动性主流多周期趋势叠加 BTC 先验融合，每 24h 调仓。',
  },
  csmom: {
    label: '跨截面动量',
    shortLabel: '动量',
    className:
      "border-teal-500/40 bg-teal-500/14 text-teal-300 [[data-skin='light']_&]:border-teal-700/35 [[data-skin='light']_&]:bg-teal-500/12 [[data-skin='light']_&]:text-teal-800",
    title: '引擎 C（5日横截面动量 CSMOM）：按 5 日相对强弱分层多空轮动，与趋势/资金费低相关互补，每 24h 重算。',
  },
  flow_attn: {
    label: '资金流突破',
    shortLabel: '资金流',
    className:
      "border-amber-500/40 bg-amber-500/14 text-amber-300 [[data-skin='light']_&]:border-amber-700/35 [[data-skin='light']_&]:bg-amber-500/12 [[data-skin='light']_&]:text-amber-800",
    title: '引擎 D（资金流突破）：50% TBFA-48/72 主动买盘流加速度 + 50% Beta-Zero 注意力波动突破（因果 BTC Beta 中性化），每 24h 重算。',
  },
  untracked: {
    label: '待清仓',
    shortLabel: '待退',
    className:
      "border-base-700 bg-base-850 text-ink-lo [[data-skin='light']_&]:border-base-700 [[data-skin='light']_&]:text-ink-lo",
    title: '当前不在最新目标权重池中，将在下次换仓窗口自动退出释放保证金。',
  },
};

const REGIME_VISUAL: Record<
  V4RegimeId,
  { defaultLabel: string; className: string; Icon: typeof TrendingUp }
> = {
  trending: {
    defaultLabel: '强趋势驱动',
    className:
      "border-emerald-500/40 bg-emerald-500/14 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:bg-emerald-500/12 [[data-skin='light']_&]:text-emerald-800",
    Icon: TrendingUp,
  },
  range_carry: {
    defaultLabel: '震荡套利收息',
    className:
      "border-sky-500/40 bg-sky-500/14 text-sky-300 [[data-skin='light']_&]:border-sky-700/35 [[data-skin='light']_&]:bg-sky-500/12 [[data-skin='light']_&]:text-sky-800",
    Icon: Coins,
  },
  balanced_growth: {
    defaultLabel: '均衡复合增长',
    className:
      "border-indigo-400/45 bg-indigo-500/14 text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:bg-indigo-500/12 [[data-skin='light']_&]:text-indigo-800",
    Icon: Scale,
  },
  defensive: {
    defaultLabel: '高波防御',
    className:
      "border-amber-500/45 bg-amber-500/15 text-amber-300 [[data-skin='light']_&]:border-amber-700/40 [[data-skin='light']_&]:bg-amber-500/15 [[data-skin='light']_&]:text-amber-800",
    Icon: ShieldAlert,
  },
};

const SLEEVE_STYLE: Record<
  V4SleeveId,
  {
    textClass: string;
    pillClass: string;
    progressClass: string;
    Icon: typeof Coins;
  }
> = {
  carry: {
    textClass: "text-sky-300 [[data-skin='light']_&]:text-sky-800",
    pillClass:
      "border-sky-500/35 bg-sky-500/12 text-sky-300 [[data-skin='light']_&]:border-sky-700/30 [[data-skin='light']_&]:text-sky-800",
    progressClass:
      'accent-sky-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-sky-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-sky-400',
    Icon: Coins,
  },
  trend: {
    textClass: "text-violet-300 [[data-skin='light']_&]:text-violet-800",
    pillClass:
      "border-violet-500/35 bg-violet-500/12 text-violet-300 [[data-skin='light']_&]:border-violet-700/30 [[data-skin='light']_&]:text-violet-800",
    progressClass:
      'accent-violet-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-violet-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-violet-400',
    Icon: TrendingUp,
  },
  csmom: {
    textClass: "text-teal-300 [[data-skin='light']_&]:text-teal-800",
    pillClass:
      "border-teal-500/35 bg-teal-500/12 text-teal-300 [[data-skin='light']_&]:border-teal-700/30 [[data-skin='light']_&]:text-teal-800",
    progressClass:
      'accent-teal-400 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-teal-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-teal-400',
    Icon: Zap,
  },
  flow_attn: {
    textClass: "text-amber-300 [[data-skin='light']_&]:text-amber-800",
    pillClass:
      "border-amber-500/35 bg-amber-500/12 text-amber-300 [[data-skin='light']_&]:border-amber-700/30 [[data-skin='light']_&]:bg-amber-500/12 [[data-skin='light']_&]:text-amber-800",
    progressClass:
      "accent-amber-400 [[data-skin='light']_&]:accent-amber-600 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-amber-400 [[data-skin='light']_&]:[&::-moz-progress-bar]:bg-amber-600 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-base-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-amber-400 [[data-skin='light']_&]:[&::-webkit-progress-value]:bg-amber-600",
    Icon: Flame,
  },
};

function brakeStateTone(state: V4DrawdownBrakeState): string {
  if (state === 'normal') return 'text-up';
  if (state === 'caution') return 'text-warn';
  return 'text-down';
}

/** 回撤制动卡片次行文案：简洁状态 + 当前回撤（如 `正常 · 回撤 -3.4%` 或 `正常 · 无回撤`），避免与主值 `%` 垂直重复。 */
export function formatDrawdownBrakeSubline(
  regime: Pick<V4RegimeOverview, 'drawdownBrakeState' | 'currentDrawdownPct'>,
): string {
  const statusMap: Record<V4DrawdownBrakeState, string> = {
    normal: '正常',
    caution: '减速',
    defensive: '深减',
    circuit_breaker: '熔断',
  };
  const statusText = statusMap[regime.drawdownBrakeState] ?? '正常';
  const dd = Number.isFinite(regime.currentDrawdownPct) ? Math.max(0, regime.currentDrawdownPct) : 0;
  return dd >= 0.05 ? `${statusText} · 回撤 -${dd.toFixed(1)}%` : `${statusText} · 无回撤`;
}

export function V4SourceBadge({
  source,
  compact = false,
}: {
  source: V4SleeveSource;
  compact?: boolean;
}) {
  const meta = SOURCE_META[source] ?? SOURCE_META.untracked;
  return (
    <span
      title={meta.title}
      data-aq-tip={meta.title}
      className={cn(
        'inline-flex shrink-0 items-center whitespace-nowrap rounded border px-1.5 py-px text-[10.5px] font-medium leading-tight',
        meta.className,
      )}
    >
      {compact ? meta.shortLabel : meta.label}
    </span>
  );
}

/** 紧凑市场姿态胶囊（供驾驶舱 Block 1 与详情页次要信息栏复用，零重复定义）。 */
export function V4RegimeBadge({
  regime,
  compact = false,
}: {
  regime: Pick<V4RegimeOverview, 'regime' | 'regimeLabel' | 'postureSummary'>;
  compact?: boolean;
}) {
  const visual = REGIME_VISUAL[regime.regime] ?? REGIME_VISUAL.balanced_growth;
  const Icon = visual.Icon;
  const label = regime.regimeLabel?.trim() || visual.defaultLabel;
  const tip = regime.postureSummary?.trim() || label;
  return (
    <span
      title={tip}
      data-aq-tip={tip}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border font-medium leading-tight',
        compact ? 'px-1.5 py-px text-[10.5px]' : 'px-1.5 py-0.5 text-[11px]',
        visual.className,
      )}
    >
      <Icon aria-hidden className={cn('shrink-0', compact ? 'h-3 w-3' : 'h-3.5 w-3.5')} />
      <span>{label}</span>
    </span>
  );
}

export function fmtCountdown(nextMs: number, nowMs: number): string {
  if (!(nextMs > 0)) return '待首次计算';
  const diffMs = nextMs - nowMs;
  if (diffMs <= 60_000) return '即将到期';
  const totalMin = Math.round(diffMs / 60_000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}天${remHours}时`;
  }
  return hours > 0 ? `${hours}时${mins}分` : `${mins}分钟`;
}

export function cycleProgressPct(lastMs: number, intervalHours: number, nowMs: number): number {
  if (!(lastMs > 0) || !(intervalHours > 0)) return 0;
  const elapsed = Math.max(0, nowMs - lastMs);
  const total = intervalHours * 3_600_000;
  return Math.max(2, Math.min(100, Math.round((elapsed / total) * 100)));
}

function stripUsdt(symbol: string): string {
  return symbol.endsWith('USDT') ? symbol.slice(0, -4) : symbol;
}

const DEFAULT_MIN_NOTIONAL_EQUITY_RATIO = 0.25;

/** 交易所主流永续合约已知最小名义下单额（USDT），用于按实际跳过币种动态提示最低解锁门槛。 */
const KNOWN_SYMBOL_MIN_NOTIONAL_USD: Readonly<Record<string, number>> = {
  BTCUSDT: 100,
  ETHUSDT: 20,
  BCHUSDT: 20,
  PAXGUSDT: 20,
  BNBUSDT: 10,
  SOLUSDT: 10,
  LTCUSDT: 10,
  AAVEUSDT: 10,
  TAOUSDT: 10,
  AVAXUSDT: 10,
};

/**
 * 动态计算小资金跳过（minNotional）的最低解锁净值门槛：
 * - 缺省回落对齐 v5.1 `V4_MAX_MIN_NOTIONAL_EQUITY_RATIO = 0.25`（修正旧版 `0.45`）；
 * - 当提供 `skippedByMinNotional` 时按实际被跳过币种的已知最小名义额动态计算最低解锁门槛
 *   （如仅跳过 ETHUSDT=$20 时为 `ceil(20 / ratio)` 而非硬编码 `$100`）；未知 1 手步长币种如实返回 `null`。
 */
export function computeMinNotionalUnlockInfo(
  overview: Pick<V4PortfolioOverview, 'capitalTier' | 'metrics'> & {
    skippedByMinNotional?: readonly string[];
  },
): {
  capUsd: number;
  capRatioPct: number;
  minThresholdUsd: number | null;
  nextUnlockSymbol: string | null;
  unlockEquityUsd: number | null;
} {
  const capUsd =
    Number.isFinite(overview.capitalTier.minNotionalCapUsd) && overview.capitalTier.minNotionalCapUsd > 0
      ? overview.capitalTier.minNotionalCapUsd
      : Math.max(0, overview.metrics.equityUsd * DEFAULT_MIN_NOTIONAL_EQUITY_RATIO);
  const ratio =
    overview.metrics.equityUsd > 0 && capUsd > 0
      ? Math.min(0.95, Math.max(0.05, capUsd / overview.metrics.equityUsd))
      : DEFAULT_MIN_NOTIONAL_EQUITY_RATIO;

  const skipped = overview.skippedByMinNotional;
  if (!skipped) {
    return {
      capUsd,
      capRatioPct: Math.round(ratio * 100),
      minThresholdUsd: 100,
      nextUnlockSymbol: null,
      unlockEquityUsd: Math.ceil(100 / ratio),
    };
  }

  let bestThreshold: number | null = null;
  let bestSymbol: string | null = null;
  for (const rawSym of skipped) {
    const sym = rawSym.trim().toUpperCase();
    const known = KNOWN_SYMBOL_MIN_NOTIONAL_USD[sym];
    if (known !== undefined && known > capUsd + 1e-6) {
      if (bestThreshold === null || known < bestThreshold) {
        bestThreshold = known;
        bestSymbol = sym;
      }
    }
  }

  return {
    capUsd,
    capRatioPct: Math.round(ratio * 100),
    minThresholdUsd: bestThreshold,
    nextUnlockSymbol: bestSymbol ?? skipped[0] ?? null,
    unlockEquityUsd: bestThreshold !== null ? Math.ceil(bestThreshold / ratio) : null,
  };
}

/** 计算中性舱三引擎（资金费 / 动量 / 资金流）内部有效风险预算占比（如 `56/22/22%`）。 */
export function resolveNeutralRiskBudgetSplit(
  overview: Pick<V4PortfolioOverview, 'effectiveBudgetShares' | 'profileId'>,
): { carryPct: number; csmomPct: number; flowPct: number; source: 'effective' | 'target' } {
  const eff = overview.effectiveBudgetShares;
  if (eff) {
    const c = Math.max(0, eff.carry ?? 0);
    const m = Math.max(0, eff.csmom ?? 0);
    const f = Math.max(0, eff.flow_attn ?? 0);
    const sum = c + m + f;
    if (sum > 1e-6) {
      const carryPct = Math.round((c / sum) * 100);
      const csmomPct = Math.round((m / sum) * 100);
      const flowPct = Math.max(0, 100 - carryPct - csmomPct);
      return { carryPct, csmomPct, flowPct, source: 'effective' };
    }
  }
  const spec = isPortfolioQuantProfileId(overview.profileId)
    ? PORTFOLIO_QUANT_PROFILES[overview.profileId]
    : PORTFOLIO_QUANT_PROFILES.adaptive;
  const nb = spec.neutBudgetShares;
  return {
    carryPct: Math.round(nb.carry * 100),
    csmomPct: Math.round(nb.csmom * 100),
    flowPct: Math.round(nb.flowAttn * 100),
    source: 'target',
  };
}

/**
 * 解析当前生效的子引擎列表：
 * - V4.5 / V5 新载荷直接读取 `overview.sleeves`（仅展示启用项；若全关则原样保留）；
 * - 兼容 V4.0 老载荷（无 `sleeves` 字段）：按顶层 carry / trend 字段合成 2 引擎视图，零崩零空白。
 */
export function resolveEffectiveSleeves(overview: V4PortfolioOverview): V4SleeveOverviewItem[] {
  if (Array.isArray(overview.sleeves) && overview.sleeves.length > 0) {
    const enabled = overview.sleeves.filter((s) => s.enabled);
    return enabled.length > 0 ? enabled : overview.sleeves;
  }

  const totalScale = Math.max(1e-6, overview.carryScale + overview.ctaScale);
  let trendLongs = 0;
  let trendShorts = 0;
  for (const row of overview.allocations) {
    if (row.trendContribution > 1e-6) trendLongs += 1;
    else if (row.trendContribution < -1e-6) trendShorts += 1;
  }
  return [
    {
      id: 'carry',
      label: '资金费套利',
      shortLabel: '资金费',
      enabled: true,
      budgetShare: overview.carryScale / totalScale,
      effectiveScale: overview.carryScale,
      grossWeight: overview.metrics.carryGrossWeight,
      netWeight: overview.metrics.carryNetWeight,
      longCount: overview.heldCarryLongs.length,
      shortCount: overview.heldCarryShorts.length,
      rebalanceHours: overview.carryIntervalHours,
      lastRebalanceMs: overview.lastCarryRebalanceMs,
      nextRebalanceMs: overview.nextCarryRebalanceMs,
      filterNote: null,
    },
    {
      id: 'trend',
      label: '宏观趋势',
      shortLabel: '趋势',
      enabled: true,
      budgetShare: overview.ctaScale / totalScale,
      effectiveScale: overview.ctaScale,
      grossWeight: overview.metrics.trendGrossWeight,
      netWeight: overview.metrics.trendNetWeight,
      longCount: trendLongs,
      shortCount: trendShorts,
      rebalanceHours: overview.trendIntervalHours,
      lastRebalanceMs: overview.lastTrendRebalanceMs,
      nextRebalanceMs: overview.nextTrendRebalanceMs,
      filterNote: null,
    },
  ];
}

/** 判断当前组合是否启用了第 3 引擎（5日横截面动量 CSMOM）。 */
export function hasCsmomSleeve(overview: V4PortfolioOverview): boolean {
  if (overview.sleeves?.some((s) => s.id === 'csmom' && s.enabled)) return true;
  if ((overview.csmomScale ?? 0) > 0) return true;
  return overview.allocations.some(
    (r) =>
      r.source === 'csmom' ||
      r.activeSleeves?.includes('csmom') ||
      Math.abs(r.csmomContribution ?? 0) > 1e-6,
  );
}

/** 判断当前组合是否启用了第 4 引擎（资金流突破：TBFA-48/72 + Beta-Zero 注意力波动突破）。 */
export function hasFlowAttnSleeve(overview: V4PortfolioOverview): boolean {
  if (overview.sleeves?.some((s) => s.id === 'flow_attn' && s.enabled)) return true;
  if ((overview.flowAttnScale ?? 0) > 0) return true;
  return overview.allocations.some(
    (r) =>
      r.source === 'flow_attn' ||
      r.activeSleeves?.includes('flow_attn') ||
      Math.abs(r.flowAttnContribution ?? 0) > 1e-6,
  );
}

/** 判断单个标的归属是否命中筛选胶囊（支持双/三/四引擎 `activeSleeves` 精确归因）。 */
export function matchesAllocationFilter(
  row: V4AllocationOverviewItem,
  filter: AllocationFilter,
): boolean {
  if (filter === 'all') return true;
  const signed = row.currentNotionalUsd !== 0 ? row.currentNotionalUsd : row.netWeight;
  if (filter === 'long') return signed > 0;
  if (filter === 'short') return signed < 0;
  if (filter === 'carry') {
    if (row.activeSleeves && row.activeSleeves.length > 0) return row.activeSleeves.includes('carry');
    return row.source === 'carry' || row.source === 'both' || Math.abs(row.carryContribution) > 1e-6;
  }
  if (filter === 'trend') {
    if (row.activeSleeves && row.activeSleeves.length > 0) return row.activeSleeves.includes('trend');
    return row.source === 'trend' || row.source === 'both' || Math.abs(row.trendContribution) > 1e-6;
  }
  if (filter === 'csmom') {
    if (row.activeSleeves && row.activeSleeves.length > 0) return row.activeSleeves.includes('csmom');
    return row.source === 'csmom' || Math.abs(row.csmomContribution ?? 0) > 1e-6;
  }
  if (filter === 'flow_attn') {
    if (row.activeSleeves && row.activeSleeves.length > 0) return row.activeSleeves.includes('flow_attn');
    return row.source === 'flow_attn' || Math.abs(row.flowAttnContribution ?? 0) > 1e-6;
  }
  return true;
}

/** 构造 Block 1 组合控波卡片悬停详单（V5 有 Dual-Pod 字段时附带方向池/中性池明细）。 */
export function buildVolControlTooltip(regime: V4RegimeOverview): string {
  const base = `事前协方差控波：当前估计年化波动 ${
    regime.realizedVolPct != null ? `${regime.realizedVolPct.toFixed(1)}%` : '冷启动待采样'
  } / 目标 ${
    regime.targetVolPct != null ? `${regime.targetVolPct.toFixed(0)}%` : '—'
  } · 控波系数 ${regime.volScale.toFixed(2)}x · 综合风险缩放 ${regime.riskScale.toFixed(2)}x`;
  const podParts: string[] = [];
  if (regime.dirVolScale != null && Number.isFinite(regime.dirVolScale)) {
    podParts.push(`方向池 ×${regime.dirVolScale.toFixed(2)}`);
  }
  if (regime.neutVolScale != null && Number.isFinite(regime.neutVolScale)) {
    podParts.push(`中性池 ×${regime.neutVolScale.toFixed(2)}`);
  }
  return podParts.length > 0 ? `${base} · 双池控波：${podParts.join(' · ')}` : base;
}

/** 构造 Block 1 危机贝塔护盾悬停详单（展示 72h 跨截面相关性与危机贝塔缩放乘数）。 */
export function buildCrisisBetaClampTooltip(
  regime: Pick<V4RegimeOverview, 'corr72h' | 'crisisBetaClampScale'>,
): string {
  const corrText =
    regime.corr72h != null && Number.isFinite(regime.corr72h)
      ? `72h 跨截面相关性 ${regime.corr72h.toFixed(2)}`
      : '72h 跨截面相关性高位共振';
  const scaleText =
    regime.crisisBetaClampScale != null && Number.isFinite(regime.crisisBetaClampScale)
      ? `危机贝塔缩放 ×${regime.crisisBetaClampScale.toFixed(2)}`
      : '危机贝塔保护缩放生效';
  return `危机贝塔护盾已触发：${corrText} · ${scaleText}（极端联动行情下自动压降反向 BTC 风险敞口）`;
}

/** 构造标的权重行悬停详单（含四引擎权重拆解、目标名义、自适应止损、实时未结资金费与风控说明）。 */
export function buildAllocationTooltip(
  row: V4AllocationOverviewItem,
  showCsmom: boolean,
): string {
  const signedWeight = row.netWeight;
  const parts: string[] = [
    `目标净权重 ${signedWeight >= 0 ? '+' : ''}${(signedWeight * 100).toFixed(1)}%`,
  ];
  const breakdown: string[] = [
    `趋势 ${row.trendContribution >= 0 ? '+' : ''}${(row.trendContribution * 100).toFixed(1)}%`,
    `资金费 ${row.carryContribution >= 0 ? '+' : ''}${(row.carryContribution * 100).toFixed(1)}%`,
  ];
  if (showCsmom || Math.abs(row.csmomContribution ?? 0) > 1e-6) {
    const csmomVal = row.csmomContribution ?? 0;
    breakdown.push(`动量 ${csmomVal >= 0 ? '+' : ''}${(csmomVal * 100).toFixed(1)}%`);
  }
  if (
    row.flowAttnContribution != null &&
    Number.isFinite(row.flowAttnContribution) &&
    Math.abs(row.flowAttnContribution) >= 0.005
  ) {
    breakdown.push(
      `资金流 ${row.flowAttnContribution >= 0 ? '+' : ''}${(row.flowAttnContribution * 100).toFixed(1)}%`,
    );
  }
  parts.push(`引擎拆解：${breakdown.join(' / ')}`);
  parts.push(`目标名义 ${fmtUsdSigned(row.targetNotionalUsd, 2)}`);
  const devUsd = row.currentNotionalUsd - row.targetNotionalUsd;
  const devPct = row.driftRatio * 100;
  parts.push(
    `现持 ${fmtUsdSigned(row.currentNotionalUsd, 2)}（偏离 ${fmtUsdSigned(devUsd, 2)} / ${devPct.toFixed(1)}%）`,
  );
  if (row.stopLossPct != null && Number.isFinite(row.stopLossPct) && row.stopLossPct > 0) {
    parts.push(`波动自适应止损 -${row.stopLossPct.toFixed(1)}%`);
  }
  if (row.accruedFundingUsd != null && Math.abs(row.accruedFundingUsd) >= 0.005) {
    parts.push(`未结资金费 ${fmtUsdSigned(row.accruedFundingUsd, 2)}`);
  }
  if (row.funding7dAnnualizedPct != null && Number.isFinite(row.funding7dAnnualizedPct)) {
    parts.push(`7d 资金费年化 ${fmtPercent(row.funding7dAnnualizedPct, 1)}`);
  }
  if (row.netOffsetSavedUsd != null && row.netOffsetSavedUsd > 0.005) {
    parts.push(`内部轧差免换手 ${fmtUsd(row.netOffsetSavedUsd, 2)}`);
  }
  if (row.riskCapNote?.trim()) {
    parts.push(row.riskCapNote.trim());
  }
  if (row.aiAction && row.aiAction !== 'keep') {
    const actLabel =
      row.aiAction === 'veto' ? 'AI 否决(0×)' : row.aiAction === 'cut_half' ? 'AI 减半(0.5×)' : 'AI 增权(1.25×)';
    parts.push(row.aiReason?.trim() ? `${actLabel}: ${row.aiReason.trim()}` : actLabel);
  }
  return parts.join(' · ');
}

/**
 * AutoQuant V5 机构多引擎组合透视驾驶舱（适配 `xl:400px` / `2xl:430px` 右栏，零横向滚动）：
 *  - 块 1 · 机构姿态与风控预算头卡（市场姿态胶囊 + 危机贝塔护盾 + 中文姿态解释 + 双池组合控波 / 回撤制动 / 智能挂单 2.0 3 格遥测）
 *  - 块 2 · 多引擎配比与换仓进度（3/4 引擎自动切换为紧凑高密度进度列表；2 引擎维持 2 列卡 + 内部轧差免换手摘要）
 *  - 块 3 · 资金费收息条（持仓未结资金费 / 预估日收息·年化 / 已结累计资金费）
 *  - 块 4 · 动态归因筛选与对称多空权重矩阵（保证金优先 + 浮盈 + 联动 K 线 + 全维度悬停拆解）
 */
export function V4PortfolioPanel({
  overview,
  loading = false,
  onSelectSymbol,
  actions,
  fillHeight = false,
}: {
  overview: V4PortfolioOverview | null;
  loading?: boolean;
  onSelectSymbol?: (symbol: string) => void;
  actions?: ReactNode;
  fillHeight?: boolean;
}) {
  const [filter, setFilter] = useState<AllocationFilter>('all');
  const nowMs = Date.now();

  const csmomActive = useMemo(() => (overview ? hasCsmomSleeve(overview) : false), [overview]);
  const flowAttnActive = useMemo(
    () => (overview ? hasFlowAttnSleeve(overview) : false),
    [overview],
  );
  const effectiveFilter: AllocationFilter =
    (filter === 'csmom' && !csmomActive) || (filter === 'flow_attn' && !flowAttnActive)
      ? 'all'
      : filter;

  const sleeves = useMemo(
    () => (overview ? resolveEffectiveSleeves(overview) : []),
    [overview],
  );

  const counts = useMemo(() => {
    const rows = overview?.allocations ?? [];
    let long = 0;
    let short = 0;
    let carry = 0;
    let trend = 0;
    let csmom = 0;
    let flow_attn = 0;
    for (const r of rows) {
      if (matchesAllocationFilter(r, 'long')) long += 1;
      if (matchesAllocationFilter(r, 'short')) short += 1;
      if (matchesAllocationFilter(r, 'carry')) carry += 1;
      if (matchesAllocationFilter(r, 'trend')) trend += 1;
      if (matchesAllocationFilter(r, 'csmom')) csmom += 1;
      if (matchesAllocationFilter(r, 'flow_attn')) flow_attn += 1;
    }
    return { all: rows.length, long, short, carry, trend, csmom, flow_attn };
  }, [overview?.allocations]);

  const visibleRows = useMemo<V4AllocationOverviewItem[]>(() => {
    const rows = overview?.allocations ?? [];
    if (effectiveFilter === 'all') return rows;
    return rows.filter((r) => matchesAllocationFilter(r, effectiveFilter));
  }, [overview?.allocations, effectiveFilter]);

  const maxAbsWeight = useMemo(() => {
    const rows = overview?.allocations ?? [];
    let peak = Math.max(0.12, overview?.maxSingleWeight ?? 0.28);
    for (const r of rows) {
      const absW = Math.abs(r.netWeight);
      if (absW > peak) peak = absW;
    }
    return peak;
  }, [overview?.allocations, overview?.maxSingleWeight]);

  const filterOptions: Array<{ id: AllocationFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'long', label: '多头', count: counts.long },
    { id: 'short', label: '空头', count: counts.short },
    { id: 'carry', label: '资金费', count: counts.carry },
    { id: 'trend', label: '趋势', count: counts.trend },
    ...(csmomActive ? [{ id: 'csmom' as const, label: '动量', count: counts.csmom }] : []),
    ...(flowAttnActive ? [{ id: 'flow_attn' as const, label: '资金流', count: counts.flow_attn }] : []),
  ];

  const profileShortLabel = overview
    ? isPortfolioQuantProfileId(overview.profileId)
      ? PORTFOLIO_QUANT_PROFILES[overview.profileId].shortLabel
      : overview.profileLabel
    : '';
  const isAdaptiveProfile = overview?.profileId === 'adaptive';
  const profileSpec =
    overview && isPortfolioQuantProfileId(overview.profileId)
      ? PORTFOLIO_QUANT_PROFILES[overview.profileId]
      : null;
  const stopRangeText =
    overview && (overview.engineVersion ?? 1) >= 2 && profileSpec
      ? `${profileSpec.catastropheStopMinPct}%–${profileSpec.catastropheStopMaxPct}%`
      : overview
        ? `-${overview.catastropheStopPct}%`
        : '';
  const unlockInfo = overview ? computeMinNotionalUnlockInfo(overview) : null;
  const showRegimeHeader = Boolean(overview && (overview.regime || overview.execution));
  const useDenseSleeveRows = sleeves.length >= 3;
  const isFourSleeves = sleeves.length >= 4;
  const isV5Payload = (overview?.engineVersion ?? 2) >= 3;
  const payloadVersionTag = isV5Payload ? PORTFOLIO_QUANT_ENGINE_VERSION : 'v4.5';
  const neutralSplit = overview ? resolveNeutralRiskBudgetSplit(overview) : null;
  const execBreakdown = overview?.executionBreakdown as
    | (V4ExecutionBreakdown & { skippedOpenCount?: number })
    | undefined;
  const hasExecutionBreakdownActivity = Boolean(
    execBreakdown &&
      ((overview?.execution?.totalOrders ?? 0) > 0 ||
        execBreakdown.urgentMarketOrders > 0 ||
        execBreakdown.driftCappedCount > 0 ||
        execBreakdown.partialFillCount > 0 ||
        (execBreakdown.skippedOpenCount ?? 0) > 0),
  );
  const deviationBySym = useMemo(() => {
    const map = new Map<string, V4PositionDeviationItem>();
    for (const item of overview?.positionDeviations ?? []) {
      map.set(item.symbol, item);
    }
    return map;
  }, [overview?.positionDeviations]);
  const attributionSummary = useMemo(() => {
    const rows: V4SleeveAttributionItem[] = overview?.sleeveAttribution ?? [];
    if (rows.length === 0) return null;
    let totalNet = 0;
    let totalGross = 0;
    let totalFunding = 0;
    let totalFee = 0;
    let totalTurnover = 0;
    let totalTrades = 0;
    let windowDays = 30;
    for (const r of rows) {
      totalNet += r.realizedNetPnlUsd;
      totalGross += r.realizedGrossPnlUsd;
      totalFunding += r.fundingPnlUsd;
      totalFee += r.feeUsd;
      totalTurnover += r.turnoverUsd;
      totalTrades += r.tradeCount;
      if (r.windowDays && r.windowDays > 0) windowDays = r.windowDays;
    }
    const hasActivity =
      totalTrades > 0 ||
      Math.abs(totalNet) > 1e-4 ||
      Math.abs(totalFunding) > 1e-4 ||
      totalFee > 1e-4 ||
      totalTurnover > 1e-4;
    return {
      rows,
      windowDays,
      totalNet,
      totalGross,
      totalFunding,
      totalFee,
      totalTurnover,
      totalTrades,
      hasActivity,
    };
  }, [overview?.sleeveAttribution]);
  const aiHistoryList = overview?.aiHistory ?? [];
  const volControlTip = overview?.regime
    ? buildVolControlTooltip(overview.regime)
    : `待首轮重算采样（${payloadVersionTag}）后展示组合年化波动率与控波缩放系数`;
  const crisisClampTip = overview?.regime ? buildCrisisBetaClampTooltip(overview.regime) : '';

  return (
    <section
      aria-label={`${PORTFOLIO_QUANT_BRAND_NAME}透视`}
      className={cn(
        'aq-detail-panel flex flex-col overflow-hidden rounded-xl border border-base-700 bg-base-900',
        fillHeight ? 'min-h-0 flex-1' : '',
      )}
    >
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-base-800 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles
            aria-hidden
            className={cn(
              'h-4 w-4 shrink-0',
              isAdaptiveProfile
                ? "text-indigo-300 [[data-skin='light']_&]:text-indigo-700"
                : "text-emerald-400 [[data-skin='light']_&]:text-emerald-700",
            )}
          />
          <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-ink-strong">
            组合透视
          </h2>
          {overview && (
            <span
              title={`${PORTFOLIO_QUANT_BRAND_NAME}引擎版本 ${payloadVersionTag}`}
              className="num shrink-0 rounded border border-base-750 bg-base-850/90 px-1 py-px text-[10px] font-medium text-ink-lo"
            >
              {payloadVersionTag}
            </span>
          )}
          {overview && (
            <span
              title={`${overview.profileLabel} · 总杠杆上限 ≤${overview.maxGrossLeverage}x`}
              className={cn(
                'num hidden shrink-0 rounded-md border px-1.5 py-px text-[10.5px] font-medium sm:inline-flex',
                isAdaptiveProfile
                  ? "border-indigo-400/45 bg-indigo-500/14 text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:bg-indigo-500/12 [[data-skin='light']_&]:text-indigo-800"
                  : "border-emerald-500/35 bg-emerald-500/10 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/30 [[data-skin='light']_&]:text-emerald-800",
              )}
            >
              {profileShortLabel} · ≤{overview.maxGrossLeverage}x
            </span>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>

      {!overview ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-ink-lo">
          <Activity aria-hidden className="h-5 w-5 text-ink-faint" />
          <p>{loading ? `正在加载${PORTFOLIO_QUANT_BRAND_NAME}状态…` : '等待首轮 4h 建仓后生成组合权重透视'}</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden">
          {/* 块 1 · 机构姿态与风控预算头卡（兼容老版 v1 载荷，缺省时优雅隐藏） */}
          {showRegimeHeader && (
            <div className="shrink-0 space-y-2 border-b border-base-800/80 bg-base-950/35 px-3 py-2.5">
              {overview.regime ? (
                overview.regime.crisisBetaClampActive ? (
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <V4RegimeBadge regime={overview.regime} />
                      <span
                        title={crisisClampTip}
                        data-aq-tip={crisisClampTip}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-red-500/50 bg-red-500/15 px-1.5 py-0.5 text-[10.5px] font-semibold leading-tight text-amber-200 [[data-skin='light']_&]:border-red-700/45 [[data-skin='light']_&]:bg-red-500/12 [[data-skin='light']_&]:text-red-800"
                      >
                        <ShieldAlert
                          aria-hidden
                          className="h-3 w-3 shrink-0 text-amber-300 [[data-skin='light']_&]:text-red-700"
                        />
                        <span>危机贝塔护盾</span>
                        {overview.regime.crisisBetaClampScale != null &&
                          Number.isFinite(overview.regime.crisisBetaClampScale) && (
                            <span className="num opacity-95">
                              ×{overview.regime.crisisBetaClampScale.toFixed(2)}
                            </span>
                          )}
                      </span>
                    </div>
                    <p
                      title={overview.regime.postureSummary}
                      className="text-[11px] leading-snug text-ink-mid line-clamp-2"
                    >
                      {overview.regime.postureSummary}
                    </p>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <V4RegimeBadge regime={overview.regime} />
                    <p
                      title={overview.regime.postureSummary}
                      className="min-w-0 flex-1 text-[11px] leading-snug text-ink-mid line-clamp-2"
                    >
                      {overview.regime.postureSummary}
                    </p>
                  </div>
                )
              ) : (
                <div className="flex items-center gap-2 text-[11px] text-ink-lo">
                  <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-base-700 bg-base-850/90 px-1.5 py-0.5 text-[10.5px] font-medium text-ink-lo">
                    <Scale aria-hidden className="h-3 w-3 shrink-0" />
                    <span>{`待首轮重算采样（${payloadVersionTag}）`}</span>
                  </span>
                  <span className="min-w-0 truncate text-[10.5px] text-ink-faint">
                    姿态与风控遥测将在首轮换仓后写入
                  </span>
                </div>
              )}

              <div className="grid grid-cols-3 gap-1.5">
                {/* 1. 组合控波 */}
                <div
                  className="min-w-0 rounded-md border border-base-750/90 bg-base-900/75 px-2 py-1.5"
                  title={volControlTip}
                  data-aq-tip={volControlTip}
                >
                  <div className="flex items-center gap-1 text-[10px] text-ink-faint">
                    <Gauge aria-hidden className="h-3 w-3 shrink-0" />
                    <span className="truncate">组合控波</span>
                  </div>
                  <div className="num mt-0.5 truncate text-[12px] font-semibold text-ink-strong">
                    {overview.regime ? (
                      overview.regime.realizedVolPct != null && overview.regime.targetVolPct != null ? (
                        <>
                          {overview.regime.realizedVolPct.toFixed(0)}%
                          <span className="font-normal text-ink-faint">
                            /{overview.regime.targetVolPct.toFixed(0)}%
                          </span>
                        </>
                      ) : overview.regime.targetVolPct != null ? (
                        `目标 ${overview.regime.targetVolPct.toFixed(0)}%`
                      ) : (
                        '—'
                      )
                    ) : (
                      '—'
                    )}
                  </div>
                  <div className="num truncate text-[10px] text-ink-lo">
                    {overview.regime ? `缩放 ${overview.regime.volScale.toFixed(2)}x` : '待采样'}
                  </div>
                </div>

                {/* 2. 回撤制动 */}
                <div
                  className="min-w-0 rounded-md border border-base-750/90 bg-base-900/75 px-2 py-1.5"
                  title={
                    overview.regime
                      ? `平滑回撤制动：${overview.regime.drawdownBrakeLabel} · 当前相对高水位回撤 -${overview.regime.currentDrawdownPct.toFixed(2)}% · 生效仓位系数 ${Math.round(overview.regime.drawdownBrakeScale * 100)}%`
                      : `待首轮重算采样（${payloadVersionTag}）后展示高水位回撤与制动系数`
                  }
                >
                  <div className="flex items-center gap-1 text-[10px] text-ink-faint">
                    <ShieldAlert aria-hidden className="h-3 w-3 shrink-0" />
                    <span className="truncate">回撤制动</span>
                  </div>
                  <div
                    className={cn(
                      'num mt-0.5 truncate text-[12px] font-semibold',
                      overview.regime
                        ? brakeStateTone(overview.regime.drawdownBrakeState)
                        : 'text-ink-faint',
                    )}
                  >
                    {overview.regime ? `${Math.round(overview.regime.drawdownBrakeScale * 100)}%` : '—'}
                  </div>
                  <div className="num truncate text-[10px] text-ink-lo">
                    {overview.regime ? formatDrawdownBrakeSubline(overview.regime) : '待采样'}
                  </div>
                </div>

                {/* 3. 智能挂单 */}
                <div
                  className="min-w-0 rounded-md border border-base-750/90 bg-base-900/75 px-2 py-1.5"
                  title={
                    overview.execution
                      ? overview.execution.totalOrders > 0
                        ? `Post-Only 智能挂单 2.0：Maker 成交 ${overview.execution.makerFills} 笔${
                            execBreakdown ? `（全成 ${execBreakdown.makerFullCount ?? 0} / 部分 ${execBreakdown.partialFillCount}）` : ''
                          } / Taker 回退 ${overview.execution.takerFallbacks} 笔${
                            execBreakdown
                              ? ` / 紧急市价 ${execBreakdown.urgentMarketOrders} 笔 (${fmtUsd(execBreakdown.urgentMarketNotionalUsd, 0)}) / 滑点拦截 ${execBreakdown.driftCappedCount} / 预检跳过 ${execBreakdown.skippedOpenCount ?? 0}`
                              : ''
                          }（共 ${overview.execution.totalOrders} 笔）· 相对全吃单累计估算省费 ${fmtUsd(overview.execution.estimatedFeeSavedUsd, 2)}`
                        : 'Post-Only 智能挂单 2.0 已就绪，首轮换仓成交后开始统计 Maker 成交率与累计省费。'
                      : '智能挂单统计'
                  }
                >
                  <div className="flex items-center gap-1 text-[10px] text-ink-faint">
                    <Sparkles aria-hidden className="h-3 w-3 shrink-0" />
                    <span className="truncate">智能挂单</span>
                  </div>
                  <div className="num mt-0.5 truncate text-[12px] font-semibold text-ink-strong">
                    {overview.execution
                      ? overview.execution.makerFillRatePct != null
                        ? `${overview.execution.makerFillRatePct.toFixed(0)}%`
                        : overview.execution.makerFirstEnabled
                          ? '待成交'
                          : '未开启'
                      : '—'}
                  </div>
                  <div
                    className={cn(
                      'num truncate text-[10px]',
                      overview.execution &&
                        overview.execution.totalOrders > 0 &&
                        overview.execution.estimatedFeeSavedUsd > 0
                        ? 'text-up'
                        : 'text-ink-lo',
                    )}
                  >
                    {overview.execution
                      ? overview.execution.totalOrders > 0
                        ? `省费 ${fmtUsd(overview.execution.estimatedFeeSavedUsd, 2)}`
                        : '首轮换仓后统计'
                      : '未采集'}
                  </div>
                </div>
              </div>

              {/* 执行滑点拆解条（Maker / 部分成交 / 紧急市价 / 滑点拦截 / 预检跳过） */}
              {hasExecutionBreakdownActivity && execBreakdown && (
                <div
                  className="num flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-base-800/90 bg-base-900/55 px-2 py-1 text-[10px] text-ink-lo"
                  title={`智能执行明细：Maker 全成 ${execBreakdown.makerFullCount ?? 0} · 部分成交 ${execBreakdown.partialFillCount} · Taker 回退 ${execBreakdown.takerFallbackCount ?? 0} · 紧急市价 ${execBreakdown.urgentMarketOrders}（${fmtUsd(execBreakdown.urgentMarketNotionalUsd, 2)}）· 滑点拦截 ${execBreakdown.driftCappedCount} · 预检跳过 ${execBreakdown.skippedOpenCount ?? 0}`}
                >
                  <span className="font-medium text-ink-mid">执行拆解</span>
                  <span>
                    Maker{' '}
                    <strong className="font-semibold text-ink-hi">
                      {execBreakdown.makerFullCount ?? overview.execution?.makerFills ?? 0}
                    </strong>
                  </span>
                  <span>
                    部分{' '}
                    <strong className="font-semibold text-ink-hi">
                      {execBreakdown.partialFillCount}
                    </strong>
                  </span>
                  <span className={execBreakdown.urgentMarketOrders > 0 ? 'text-warn' : ''}>
                    急市价{' '}
                    <strong className="font-semibold">
                      {execBreakdown.urgentMarketOrders}
                    </strong>
                    {execBreakdown.urgentMarketNotionalUsd > 0
                      ? `(${fmtUsd(execBreakdown.urgentMarketNotionalUsd, 0)})`
                      : ''}
                  </span>
                  <span className={execBreakdown.driftCappedCount > 0 ? 'text-warn' : ''}>
                    滑点拦截{' '}
                    <strong className="font-semibold">{execBreakdown.driftCappedCount}</strong>
                  </span>
                  {(execBreakdown.skippedOpenCount ?? 0) > 0 && (
                    <span className="text-down">
                      预检跳过{' '}
                      <strong className="font-semibold">{execBreakdown.skippedOpenCount}</strong>
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 块 1.5 · 可选 AI 投委协同叠加层（仅在开启 portfolioAiAssist 或含历史记录时渲染，未开启零占空间） */}
          {(overview.aiOverlay?.enabled || aiHistoryList.length > 0) && (
            <div className="shrink-0 space-y-1.5 border-b border-base-800/80 bg-indigo-500/[0.04] px-3 py-2 [[data-skin='light']_&]:bg-indigo-500/[0.05]">
              {overview.aiOverlay?.enabled && (
                <>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-indigo-300 [[data-skin='light']_&]:text-indigo-800">
                      <Brain aria-hidden className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">AI 投委协同</span>
                      <span
                        className={cn(
                          'shrink-0 rounded border px-1 py-px text-[10px] font-medium leading-tight',
                          overview.aiOverlay.status === 'fallback'
                            ? 'border-warn/45 bg-warn/12 text-warn'
                            : overview.aiOverlay.status === 'event_defense'
                              ? 'border-down/45 bg-down/12 text-down'
                              : overview.aiOverlay.status === 'applied'
                                ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-300 [[data-skin='light']_&]:border-emerald-700/35 [[data-skin='light']_&]:text-emerald-800"
                                : 'border-base-700 bg-base-850 text-ink-lo',
                        )}
                      >
                        {overview.aiOverlay.status === 'applied'
                          ? '已复核'
                          : overview.aiOverlay.status === 'event_defense'
                            ? '事件避险'
                            : overview.aiOverlay.status === 'fallback'
                              ? '降级纯量化'
                              : '待首轮复核'}
                      </span>
                    </span>
                    <span
                      className={cn(
                        'num shrink-0 rounded border px-1.5 py-px text-[10.5px] font-semibold',
                        overview.aiOverlay.portfolioRiskMultiplier < 0.99
                          ? 'border-amber-500/40 bg-amber-500/12 text-amber-300 [[data-skin="light"]_&]:text-amber-800'
                          : overview.aiOverlay.portfolioRiskMultiplier > 1.01
                            ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-300 [[data-skin="light"]_&]:text-emerald-800'
                            : 'border-base-700 bg-base-850 text-ink-hi',
                      )}
                      title={`全局风险乘数 ×${overview.aiOverlay.portfolioRiskMultiplier.toFixed(2)}（防御夹紧区间 0.50–1.00，只防不放大）· 模型 ${overview.aiOverlay.modelLabel}`}
                    >
                      风险 ×{overview.aiOverlay.portfolioRiskMultiplier.toFixed(2)}
                    </span>
                  </div>

                  <p
                    title={overview.aiOverlay.summary}
                    className="text-[11px] leading-snug text-ink-mid line-clamp-2"
                  >
                    <strong className="font-semibold text-ink-hi">
                      {overview.aiOverlay.marketRegimeVerdict}
                    </strong>
                    {overview.aiOverlay.summary ? ` · ${overview.aiOverlay.summary}` : ''}
                  </p>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px] text-ink-faint">
                    <span className="num truncate" title={`绑定模型：${overview.aiOverlay.modelLabel}`}>
                      {overview.aiOverlay.modelLabel.includes('/')
                        ? overview.aiOverlay.modelLabel.slice(overview.aiOverlay.modelLabel.lastIndexOf('/') + 1)
                        : overview.aiOverlay.modelLabel}
                      {overview.aiOverlay.latencyMs > 0
                        ? ` · ${(overview.aiOverlay.latencyMs / 1000).toFixed(1)}s`
                        : ''}
                      {overview.aiOverlay.promptTokens != null && overview.aiOverlay.completionTokens != null
                        ? ` · ${overview.aiOverlay.promptTokens + overview.aiOverlay.completionTokens} tok`
                        : ''}
                    </span>
                    <span className="num shrink-0">
                      否决 {overview.aiOverlay.vetoCount} · 减半 {overview.aiOverlay.cutCount}
                      {overview.aiOverlay.boostCount > 0 ? ` · 增权 ${overview.aiOverlay.boostCount}` : ''}
                    </span>
                  </div>
                </>
              )}

              {aiHistoryList.length > 0 && (
                <details className="group rounded-md border border-indigo-500/25 bg-base-950/45 [[data-skin='light']_&]:border-indigo-700/25">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2 py-1 text-[10.5px] font-medium text-ink-mid hover:text-ink-strong [&::-webkit-details-marker]:hidden">
                    <span className="inline-flex min-w-0 items-center gap-1">
                      <ChevronRight
                        aria-hidden
                        className="h-3 w-3 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
                      />
                      <span className="truncate">AI 干预历史（近 {aiHistoryList.length} 条）</span>
                    </span>
                    <span className="num shrink-0 text-[10px] text-ink-faint">
                      否决 {aiHistoryList.reduce((s, h) => s + h.vetoCount, 0)} · 减半{' '}
                      {aiHistoryList.reduce((s, h) => s + h.cutCount, 0)}
                    </span>
                  </summary>
                  <div className="max-h-44 space-y-1.5 overflow-y-auto border-t border-base-800/80 px-2 py-1.5">
                    {aiHistoryList.slice(0, 30).map((entry, idx) => (
                      <div
                        key={`${entry.evaluatedAtMs}-${idx}`}
                        className="space-y-0.5 rounded border border-base-800/80 bg-base-900/60 px-2 py-1 text-[10px]"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex min-w-0 items-center gap-1">
                            <span
                              className={cn(
                                'shrink-0 rounded px-1 py-px text-[9.5px] font-medium',
                                entry.eventTriggered
                                  ? 'bg-down/15 text-down'
                                  : 'bg-indigo-500/15 text-indigo-300 [[data-skin="light"]_&]:text-indigo-800',
                              )}
                            >
                              {entry.eventTriggered ? '事件避险' : '换仓复核'}
                            </span>
                            <span className="num font-semibold text-ink-hi">
                              ×{entry.portfolioRiskMultiplier.toFixed(2)}
                            </span>
                            {entry.marketRegimeVerdict && (
                              <span className="truncate text-ink-mid">{entry.marketRegimeVerdict}</span>
                            )}
                          </div>
                          <span className="num shrink-0 text-ink-faint">
                            {entry.evaluatedAt ? timeAgo(entry.evaluatedAt) : '—'}
                          </span>
                        </div>
                        {entry.summary && (
                          <p className="line-clamp-2 leading-snug text-ink-lo">{entry.summary}</p>
                        )}
                        {(entry.adjustments.length > 0 || entry.counterfactualDeltaUsd != null) && (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            {entry.adjustments.slice(0, 4).map((adj, aIdx) => (
                              <span
                                key={`${adj.symbol}-${aIdx}`}
                                title={adj.reason}
                                className={cn(
                                  'rounded border px-1 py-px text-[9.5px]',
                                  adj.action === 'veto'
                                    ? 'border-down/40 bg-down/10 text-down'
                                    : adj.action === 'cut_half'
                                      ? 'border-warn/40 bg-warn/10 text-warn'
                                      : 'border-base-700 bg-base-850 text-ink-mid',
                                )}
                              >
                                {stripUsdt(adj.symbol)}{' '}
                                {adj.action === 'veto' ? '否决' : adj.action === 'cut_half' ? '减半' : adj.action}
                              </span>
                            ))}
                            {entry.counterfactualDeltaUsd != null && (
                              <span
                                className={cn('num ml-auto font-medium', pnlColor(entry.counterfactualDeltaUsd))}
                              >
                                反事实 {fmtUsdSigned(entry.counterfactualDeltaUsd, 2)}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          {/* 块 2 · 多引擎配比与换仓进度（3/4 引擎使用高密度进度列表防 400px 挤压；2 引擎维持 2 列卡） */}
          <div className="shrink-0 border-b border-base-800/80 p-2.5">
            {isV5Payload && isFourSleeves && neutralSplit && (
              <div
                className="num mb-1.5 flex items-center justify-between gap-2 rounded-md border border-base-800/90 bg-base-950/45 px-2 py-1 text-[10px] text-ink-lo"
                title={`Dual-Pod 有效风险预算占比（同源透出）：中性舱三引擎（资金费/动量/资金流）${
                  neutralSplit.source === 'effective' ? '实生效' : '目标'
                } ${neutralSplit.carryPct}/${neutralSplit.csmomPct}/${neutralSplit.flowPct}%（基准配置 56/22/22%）`}
              >
                <span className="truncate font-medium text-ink-mid">有效风险预算</span>
                <span className="shrink-0">
                  中性舱{' '}
                  <strong className="font-semibold text-ink-hi">
                    {neutralSplit.carryPct}/{neutralSplit.csmomPct}/{neutralSplit.flowPct}%
                  </strong>
                  {overview.effectiveBudgetShares && (
                    <span className="ml-1 text-ink-faint">
                      · 趋势 {Math.round(overview.effectiveBudgetShares.trend * 100)}%
                    </span>
                  )}
                </span>
              </div>
            )}
            {useDenseSleeveRows ? (
              <div className={cn(isFourSleeves ? 'space-y-1' : 'space-y-1.5')}>
                {sleeves.map((sleeve) => {
                  const style = SLEEVE_STYLE[sleeve.id] ?? SLEEVE_STYLE.carry;
                  const Icon = style.Icon;
                  const pct = cycleProgressPct(sleeve.lastRebalanceMs, sleeve.rebalanceHours, nowMs);
                  const effShare = overview.effectiveBudgetShares?.[sleeve.id] ?? sleeve.budgetShare;
                  const budgetPct = Math.round(effShare * 100);
                  return (
                    <div
                      key={sleeve.id}
                      className={cn(
                        'min-w-0 rounded-lg border border-base-750/90 bg-base-950/55',
                        isFourSleeves ? 'px-2 py-1' : 'px-2.5 py-1.5',
                      )}
                    >
                      <div className="flex min-w-0 items-center justify-between gap-1.5 text-[11px]">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cn(
                              'inline-flex min-w-0 items-center gap-1 font-medium',
                              style.textClass,
                            )}
                          >
                            <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{sleeve.label}</span>
                          </span>
                          <span
                            className={cn(
                              'num shrink-0 rounded border px-1 py-px text-[10px] font-medium leading-tight',
                              style.pillClass,
                            )}
                            title={`有效风险预算占比 ${budgetPct}% · 生效缩放 ×${sleeve.effectiveScale.toFixed(2)} · 组合总权 ${(sleeve.grossWeight * 100).toFixed(0)}%`}
                          >
                            {budgetPct}%
                          </span>
                        </div>
                        <div className="num flex shrink-0 items-center gap-2 text-[10.5px]">
                          <span className="font-semibold text-ink-hi">
                            多{sleeve.longCount} 空{sleeve.shortCount}
                          </span>
                          <span
                            className="inline-flex items-center gap-0.5 text-ink-lo"
                            title={`每 ${sleeve.rebalanceHours}h 重算 · 距下次换仓剩余 ${fmtCountdown(sleeve.nextRebalanceMs, nowMs)}`}
                          >
                            <Clock aria-hidden className="h-3 w-3 opacity-75" />
                            {fmtCountdown(sleeve.nextRebalanceMs, nowMs)}
                          </span>
                        </div>
                      </div>
                      <div className="mt-1 flex items-center gap-2">
                        <progress
                          aria-label={`${sleeve.label} ${sleeve.rebalanceHours} 小时换仓周期进度`}
                          max={100}
                          value={pct}
                          className={cn(
                            'block h-1.5 flex-1 overflow-hidden rounded-full',
                            style.progressClass,
                          )}
                        />
                        <span className="num shrink-0 text-[10px] text-ink-faint">
                          {sleeve.rebalanceHours}h
                        </span>
                      </div>
                      {sleeve.filterNote && (
                        <div
                          title={sleeve.filterNote}
                          className="mt-0.5 truncate text-[10px] text-ink-faint"
                        >
                          {sleeve.filterNote}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {sleeves.map((sleeve) => {
                  const style = SLEEVE_STYLE[sleeve.id] ?? SLEEVE_STYLE.carry;
                  const Icon = style.Icon;
                  const pct = cycleProgressPct(sleeve.lastRebalanceMs, sleeve.rebalanceHours, nowMs);
                  const budgetPct = Math.round(sleeve.budgetShare * 100);
                  return (
                    <div
                      key={sleeve.id}
                      className="min-w-0 rounded-lg border border-base-750/90 bg-base-950/55 px-2.5 py-2"
                    >
                      <div className="flex items-center justify-between gap-1 text-[11px]">
                        <span className={cn('inline-flex min-w-0 items-center gap-1 font-medium', style.textClass)}>
                          <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{sleeve.shortLabel}</span>
                        </span>
                        <span className="num shrink-0 text-[10px] text-ink-faint">
                          {budgetPct}% · {sleeve.rebalanceHours}h
                        </span>
                      </div>
                      <div className="mt-1.5 flex items-baseline justify-between gap-1">
                        <span className="num text-[12.5px] font-semibold text-ink-strong">
                          多 {sleeve.longCount} · 空 {sleeve.shortCount}
                        </span>
                        <span
                          className="num inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-ink-lo"
                          title={`距下次 ${sleeve.rebalanceHours}h 换仓剩余时间`}
                        >
                          <Clock aria-hidden className="h-3 w-3 opacity-75" />
                          {fmtCountdown(sleeve.nextRebalanceMs, nowMs)}
                        </span>
                      </div>
                      <progress
                        aria-label={`${sleeve.label} ${sleeve.rebalanceHours} 小时换仓周期进度`}
                        max={100}
                        value={pct}
                        className={cn(
                          'mt-1.5 block h-1.5 w-full overflow-hidden rounded-full',
                          style.progressClass,
                        )}
                      />
                      {sleeve.filterNote && (
                        <div
                          title={sleeve.filterNote}
                          className="mt-1 truncate text-[10px] text-ink-faint"
                        >
                          {sleeve.filterNote}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* 资金体量分层、护栏参数与内部轧差免换手摘要 */}
            <div className="mt-2 space-y-1.5 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-ink-lo">
                <span className="inline-flex min-w-0 items-center gap-1 font-medium text-ink-mid">
                  <Layers
                    aria-hidden
                    className="h-3.5 w-3.5 shrink-0 text-emerald-400 [[data-skin='light']_&]:text-emerald-700"
                  />
                  <span className="truncate">{overview.capitalTier.tierLabel}</span>
                  <span className="num shrink-0 text-ink-faint">
                    （{overview.metrics.openCount}/{overview.capitalTier.maxPositions} 仓 · K={overview.capitalTier.carryK}）
                  </span>
                </span>
                <span className="num inline-flex shrink-0 items-center gap-1.5 text-[10.5px] text-ink-faint">
                  <span>死区 {Math.round(overview.deadbandRatio * 100)}%</span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-0.5 text-warn">
                    <ShieldAlert aria-hidden className="h-3 w-3 shrink-0" />
                    止损 {stopRangeText}
                  </span>
                </span>
              </div>

              {(overview.netOffsetTotalUsd ?? 0) > 0.005 && (
                <div
                  className="flex items-center justify-between gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/8 px-2 py-1 text-[11px] [[data-skin='light']_&]:border-emerald-700/25 [[data-skin='light']_&]:bg-emerald-500/10"
                  title="不同子引擎对同一币种给出相反方向信号时，系统在组合层先净额抵消再下单，直接省去双边换手与手续费。"
                >
                  <span className="text-emerald-300 [[data-skin='light']_&]:text-emerald-800">
                    内部轧差免换手
                  </span>
                  <span className="num font-semibold text-emerald-200 [[data-skin='light']_&]:text-emerald-900">
                    {fmtUsd(overview.netOffsetTotalUsd, 2)}
                  </span>
                </div>
              )}

              {overview.skippedByMinNotional.length > 0 && unlockInfo && (
                <div className="rounded-md border border-base-750/80 bg-base-950/60 px-2 py-1 text-[10.5px] leading-snug text-ink-lo">
                  小资金自适应跳过{' '}
                  <strong className="num font-semibold text-ink-hi">
                    {overview.skippedByMinNotional.map(stripUsdt).join(' / ')}
                  </strong>
                  （单腿最小下单额超当前上限{' '}
                  <span className="num font-medium text-ink-hi">{fmtUsd(unlockInfo.capUsd, 2)}</span> /{' '}
                  {unlockInfo.capRatioPct}% 权益
                  {unlockInfo.unlockEquityUsd !== null ? (
                    <>
                      ，净值满{' '}
                      <span className="num font-medium text-ink-hi">
                        {unlockInfo.unlockEquityUsd} U
                      </span>{' '}
                      {overview.skippedByMinNotional.length > 1 && unlockInfo.nextUnlockSymbol
                        ? `起解锁 ${stripUsdt(unlockInfo.nextUnlockSymbol)}`
                        : '自动解锁'}
                    </>
                  ) : (
                    '，随净值提升自动解锁'
                  )}
                  ）
                </div>
              )}
            </div>
          </div>

          {/* 块 3 · 资金费收息条（实时透明展示持仓未结/实盘直入钱包 · 预估日收息 · 已结累计） */}
          {overview.funding && (
            <div className="grid shrink-0 grid-cols-3 gap-1.5 border-b border-base-800/80 bg-base-950/30 px-3 py-2">
              {overview.funding.settlementMode === 'live_wallet' ? (
                <div
                  className="min-w-0"
                  title="实盘（Binance / Gate）资金费在每个结算周期（通常每 8 小时）由交易所自动直接划入钱包余额，已实时计入账户权益，此处不再重复累加。"
                >
                  <div className="truncate text-[10px] text-ink-faint">实盘资金费结算</div>
                  <div className="mt-0.5 truncate text-[12px] font-semibold text-ink-lo">
                    每8h直入钱包
                  </div>
                </div>
              ) : (
                <div
                  className="min-w-0"
                  title="当前在途持仓累计未结资金费，平仓时统一结算入账，不与已实现盈亏重复计入。"
                >
                  <div className="truncate text-[10px] text-ink-faint">持仓未结资金费</div>
                  <div
                    className={cn(
                      'num mt-0.5 truncate text-[12px] font-semibold',
                      pnlColor(overview.funding.openAccruedFundingUsd),
                    )}
                  >
                    {fmtUsdSigned(overview.funding.openAccruedFundingUsd, 2)}
                  </div>
                </div>
              )}

              <div
                className="min-w-0 border-x border-base-800/80 px-1.5"
                title={`按当前持仓估算的日均资金费收支及折算年化收益率（${
                  overview.funding.source === 'exact_history' ? '真实流水口径' : '费率估算口径'
                }）。`}
              >
                <div className="truncate text-[10px] text-ink-faint">预估日收息 · 年化</div>
                <div
                  className={cn(
                    'num mt-0.5 truncate text-[12px] font-semibold',
                    pnlColor(overview.funding.estimatedDailyFundingUsd),
                  )}
                >
                  {fmtUsdSigned(overview.funding.estimatedDailyFundingUsd, 2)}
                  <span className="ml-1 text-[10px] font-medium opacity-85">
                    {fmtPercent(overview.funding.estimatedAnnualizedCarryPct, 1)}
                  </span>
                </div>
              </div>

              <div
                className="min-w-0 text-right"
                title={
                  overview.funding.settlementMode === 'live_wallet'
                    ? `已平仓历史累计结算资金费 ${fmtUsdSigned(overview.funding.realizedFundingUsd, 2)}（在途持仓的实盘资金费每期已直入交易所钱包余额）。`
                    : `已平仓历史累计结算资金费 ${fmtUsdSigned(overview.funding.realizedFundingUsd, 2)} · 加上在途未结合计净资金费 ${fmtUsdSigned(overview.funding.totalNetFundingUsd, 2)}。`
                }
              >
                <div className="truncate text-[10px] text-ink-faint">已结累计资金费</div>
                <div
                  className={cn(
                    'num mt-0.5 truncate text-[12px] font-semibold',
                    pnlColor(overview.funding.realizedFundingUsd),
                  )}
                >
                  {fmtUsdSigned(overview.funding.realizedFundingUsd, 2)}
                </div>
              </div>
            </div>
          )}

          {/* 块 3.5 · 30d 四引擎已实现盈亏 / 资金费 / 费损 / 周转归因（默认紧凑 1 行，展开查明细） */}
          {attributionSummary && (
            <details className="group shrink-0 border-b border-base-800/80 bg-base-950/25">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-1.5 text-[11px] hover:bg-base-850/40 [&::-webkit-details-marker]:hidden">
                <span className="inline-flex min-w-0 items-center gap-1 font-medium text-ink-hi">
                  <ChevronRight
                    aria-hidden
                    className="h-3.5 w-3.5 shrink-0 text-ink-lo transition-transform group-open:rotate-90 motion-reduce:transition-none"
                  />
                  <span className="truncate">{attributionSummary.windowDays}d 引擎归因</span>
                </span>
                <span className="num flex shrink-0 items-center gap-2 text-[10.5px]">
                  {attributionSummary.hasActivity ? (
                    <>
                      <span className={cn('font-semibold', pnlColor(attributionSummary.totalNet))}>
                        净 {fmtUsdSigned(attributionSummary.totalNet, 2)}
                      </span>
                      <span className={cn(pnlColor(attributionSummary.totalFunding))}>
                        资 {fmtUsdSigned(attributionSummary.totalFunding, 2)}
                      </span>
                      <span className="text-ink-lo">费 {fmtUsd(attributionSummary.totalFee, 2)}</span>
                    </>
                  ) : (
                    <span className="text-ink-faint">待平仓累计</span>
                  )}
                </span>
              </summary>
              <div
                tabIndex={0}
                role="region"
                aria-label={`${attributionSummary.windowDays}日四引擎收益与费损归因`}
                className="max-h-48 overflow-auto border-t border-base-800/80 px-2.5 py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <table className="w-full min-w-[310px] border-collapse text-left text-[10.5px]">
                  <thead>
                    <tr className="border-b border-base-800 text-[9.5px] font-medium text-ink-faint">
                      <th scope="col" className="pb-1 pr-1.5">
                        引擎
                      </th>
                      <th scope="col" className="px-1.5 pb-1 text-right">
                        净额/价差
                      </th>
                      <th scope="col" className="px-1.5 pb-1 text-right">
                        资金费
                      </th>
                      <th scope="col" className="pb-1 pl-1.5 text-right">
                        费损/周转
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-base-800/70">
                    {attributionSummary.rows.map((item) => {
                      const style = SLEEVE_STYLE[item.sleeveId] ?? SLEEVE_STYLE.carry;
                      const shortName =
                        item.sleeveId === 'carry'
                          ? '资金费'
                          : item.sleeveId === 'trend'
                            ? '趋势'
                            : item.sleeveId === 'csmom'
                              ? '动量'
                              : '资金流';
                      return (
                        <tr key={item.sleeveId} className="align-top">
                          <td className="py-1 pr-1.5">
                            <span
                              className={cn(
                                'inline-flex items-center rounded border px-1 py-px text-[10px] font-medium',
                                style.pillClass,
                              )}
                            >
                              {shortName}
                            </span>
                            <div className="num mt-0.5 text-[9.5px] text-ink-faint">
                              {item.tradeCount} 笔
                            </div>
                          </td>
                          <td className="num px-1.5 py-1 text-right">
                            <div className={cn('font-semibold', pnlColor(item.realizedNetPnlUsd))}>
                              {fmtUsdSigned(item.realizedNetPnlUsd, 2)}
                            </div>
                            <div className="text-[9.5px] text-ink-faint">
                              价差 {fmtUsdSigned(item.realizedGrossPnlUsd, 2)}
                            </div>
                          </td>
                          <td className="num px-1.5 py-1 text-right">
                            <div className={cn('font-medium', pnlColor(item.fundingPnlUsd))}>
                              {fmtUsdSigned(item.fundingPnlUsd, 2)}
                            </div>
                          </td>
                          <td className="num py-1 pl-1.5 text-right">
                            <div className="text-ink-mid">
                              {fmtUsd(item.feeUsd, 2)}
                              {item.feeToGrossPct != null ? (
                                <span className="ml-0.5 text-[9.5px] text-ink-faint">
                                  ({item.feeToGrossPct.toFixed(1)}%)
                                </span>
                              ) : null}
                            </div>
                            <div className="text-[9.5px] text-ink-faint">
                              周转 {fmtUsd(item.turnoverUsd, 0)}
                              {item.dailyTurnoverRatio != null && item.dailyTurnoverRatio > 0
                                ? ` · ${item.dailyTurnoverRatio.toFixed(2)}×/d`
                                : ''}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </details>
          )}

          {/* 块 4 · 动态归因筛选条与居中对称多空权重矩阵 */}
          <div
            role="group"
            aria-label="按方向或引擎筛选组合标的"
            className="flex shrink-0 flex-wrap items-center gap-1 border-b border-base-800/80 px-3 py-2"
          >
            {filterOptions.map((opt) => {
              const active = effectiveFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(opt.id)}
                  className={cn(
                    'inline-flex min-h-[24px] shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-1.5 text-[11px] font-medium transition',
                    active
                      ? opt.id === 'csmom'
                        ? "border-teal-500/45 bg-teal-500/15 text-teal-200 [[data-skin='light']_&]:border-teal-700/45 [[data-skin='light']_&]:bg-teal-500/14 [[data-skin='light']_&]:text-teal-900"
                        : opt.id === 'flow_attn'
                          ? "border-amber-500/45 bg-amber-500/15 text-amber-200 [[data-skin='light']_&]:border-amber-700/45 [[data-skin='light']_&]:bg-amber-500/14 [[data-skin='light']_&]:text-amber-900"
                          : "border-emerald-500/45 bg-emerald-500/15 text-emerald-200 [[data-skin='light']_&]:border-emerald-700/45 [[data-skin='light']_&]:bg-emerald-500/14 [[data-skin='light']_&]:text-emerald-900"
                      : 'border-base-750/80 bg-base-950/40 text-ink-lo hover:border-base-600 hover:text-ink-hi',
                  )}
                >
                  <span>{opt.label}</span>
                  <span className="num text-[10px] opacity-80">{opt.count}</span>
                </button>
              );
            })}
          </div>

          <div className="sticky top-0 z-10 grid shrink-0 grid-cols-[minmax(0,1.15fr)_minmax(92px,1fr)_auto] items-center gap-2 border-b border-base-800/70 bg-base-950/95 px-3 py-1 text-[10px] font-medium text-ink-faint backdrop-blur-xs">
            <span>标的 / 归因</span>
            <span>目标权重 · 现持偏离</span>
            <span className="text-right">保证金 / 浮盈</span>
          </div>

          <div className="shrink-0 divide-y divide-base-800/70">
            {visibleRows.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-ink-faint">当前筛选下暂无标的</div>
            ) : (
              visibleRows.map((row) => {
                const signedWeight = row.netWeight;
                const hasTargetWeight = Math.abs(signedWeight) >= 1e-4;
                const targetIsLong = signedWeight >= 0;
                const badgeIsLong = hasTargetWeight ? targetIsLong : row.currentNotionalUsd >= 0;
                const barWidthPct = Math.min(100, (Math.abs(signedWeight) / maxAbsWeight) * 100);
                const hasPosition = Math.abs(row.currentNotionalUsd) > 0;
                const dev = deviationBySym.get(row.symbol);
                const deviationUsd = dev?.deviationUsd ?? row.currentNotionalUsd - row.targetNotionalUsd;
                const deviationPct = dev?.deviationPct ?? row.driftRatio * 100;
                const devTone =
                  row.inDeadband || deviationPct <= 3
                    ? 'text-ink-faint'
                    : dev?.status === 'extra' || dev?.status === 'missing' || deviationPct >= 50
                      ? 'text-down'
                      : 'text-warn';
                const rowTip = buildAllocationTooltip(row, csmomActive);

                return (
                  <div
                    key={row.symbol}
                    title={rowTip}
                    data-aq-tip={rowTip}
                    className="grid grid-cols-[minmax(0,1.15fr)_minmax(92px,1fr)_auto] items-center gap-2 px-3 py-2 text-xs transition hover:bg-base-850/55"
                  >
                    {/* 币种 + 方向 + 引擎归因 */}
                    <div className="flex min-w-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol?.(row.symbol)}
                        title={`点击切换左侧 K 线至 ${row.symbol}`}
                        className="min-w-0 truncate text-left text-[12.5px] font-semibold tracking-tight text-ink-strong hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      >
                        {stripUsdt(row.symbol)}
                      </button>
                      <span
                        className={cn(
                          'shrink-0 rounded px-1 py-px text-[10px] font-semibold leading-tight',
                          badgeIsLong
                            ? "bg-up/15 text-up [[data-skin='light']_&]:bg-up/12"
                            : "bg-down/15 text-down [[data-skin='light']_&]:bg-down/12",
                        )}
                      >
                        {badgeIsLong ? '多' : '空'}
                      </span>
                      <V4SourceBadge source={row.source} compact />
                      {row.aiAction && row.aiAction !== 'keep' && (
                        <span
                          title={row.aiReason || 'AI 投委协同干预'}
                          className={cn(
                            'shrink-0 rounded border px-1 py-px text-[9.5px] font-semibold leading-tight',
                            row.aiAction === 'veto'
                              ? 'border-down/45 bg-down/14 text-down'
                              : row.aiAction === 'cut_half'
                                ? 'border-warn/45 bg-warn/14 text-warn'
                                : "border-indigo-400/45 bg-indigo-500/14 text-indigo-300 [[data-skin='light']_&]:border-indigo-700/35 [[data-skin='light']_&]:text-indigo-800",
                          )}
                        >
                          {row.aiAction === 'veto'
                            ? 'AI否决'
                            : row.aiAction === 'cut_half'
                              ? 'AI减半'
                              : 'AI增权'}
                        </span>
                      )}
                    </div>

                    {/* 居中对称多空目标权重条 + 现持 vs 目标偏离金额/百分比 */}
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="relative grid h-2 w-full grid-cols-2 items-center overflow-hidden rounded-full bg-base-850">
                        <div className="flex h-full justify-end pr-px">
                          {hasTargetWeight && !targetIsLong && (
                            <span
                              className="block h-full rounded-l-full bg-down/85"
                              style={{ width: `${Math.max(8, barWidthPct)}%` }}
                            />
                          )}
                        </div>
                        <div className="flex h-full justify-start pl-px">
                          {hasTargetWeight && targetIsLong && (
                            <span
                              className="block h-full rounded-r-full bg-up/85"
                              style={{ width: `${Math.max(8, barWidthPct)}%` }}
                            />
                          )}
                        </div>
                        <span
                          aria-hidden
                          className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-base-600/80"
                        />
                      </div>
                      <div className="num flex items-center justify-between text-[10px] text-ink-faint">
                        <span>
                          {hasTargetWeight && signedWeight > 0 ? '+' : ''}
                          {(signedWeight * 100).toFixed(1)}%
                        </span>
                        <span>{row.inDeadband ? '死区静默' : hasPosition ? '已持仓' : '未建仓'}</span>
                      </div>
                      <div
                        className={cn('num flex items-center justify-between text-[9.5px]', devTone)}
                        title={`现持 ${fmtUsdSigned(row.currentNotionalUsd, 2)} vs 目标 ${fmtUsdSigned(row.targetNotionalUsd, 2)} · 偏离 ${fmtUsdSigned(deviationUsd, 2)} (${deviationPct.toFixed(1)}%)`}
                      >
                        <span>偏离 {fmtUsdSigned(deviationUsd, 2)}</span>
                        <span>{deviationPct.toFixed(1)}%</span>
                      </div>
                    </div>

                    {/* 占用保证金（保证金优先，2位小数）& 实时浮盈 */}
                    <div className="num text-right leading-tight">
                      <div className="text-[12px] font-semibold text-ink-hi">
                        {hasPosition ? fmtUsd(row.marginUsedUsd, 2) : '—'}
                      </div>
                      <div
                        className={cn(
                          'text-[10.5px] font-medium',
                          hasPosition ? pnlColor(row.unrealizedPnlUsd) : 'text-ink-faint',
                        )}
                      >
                        {hasPosition ? fmtUsdSigned(row.unrealizedPnlUsd, 2) : '目标待开'}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* 底部说明条 */}
          <div className="shrink-0 truncate border-t border-base-800 bg-base-950/40 px-3 py-1.5 text-[10.5px] text-ink-faint">
            点击币种联动 K 线 · 悬停查看引擎拆解与未结资金费 · 偏离 ≤{Math.round(overview.deadbandRatio * 100)}% 死区静默
          </div>
        </div>
      )}
    </section>
  );
}
