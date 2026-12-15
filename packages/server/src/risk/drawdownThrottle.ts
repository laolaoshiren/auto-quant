/**
 * 机构级动态回撤与连亏自适应降档风控（CPPI / Anti-Martingale Equity-Curve Risk Governor）
 *
 * 设计原理（对标专业 CTA / 量化自营交易台）：
 *   1. 禁止「满杠杆一路撞向硬熔断墙（0 → 19.9% 全速 → 20% 骤停）」的悬崖式风险曲线；
 *   2. 加密市场震荡洗盘具有显著波动率聚集与自相关性：当账户进入早期回撤或连亏区间时，
 *      自动将单笔风险预算与同向相关性上限平滑缩容至 `80%`（警戒档）→ `65%`（防御档），
 *      既大幅拉长距硬熔断墙的生存跑道、避免被双向 V 反洗盘打穿，又保留足够回血动能，绝不把小资金压成无意义的 $1 老鼠仓；
 *   3. 拒绝「假重置陷阱」：仅当出现实质盈利单（`≥ +0.35R` 或净利达到有效盈利阈值）才重置连亏计数，
 *      `+$0.05` 这类保本微利刮擦单视作中性（不重置连亏、也不算亏损）；
 *   4. 自动满血恢复：一旦吃出一笔真趋势盈利波段且回撤修复至安全区，风险预算自动恢复 `100%` 满档复利；
 *   5. 纯函数零 I/O：生产主链路与 30–90 天历史回测沙箱共享完全同一套数学口径。
 */

export type DynamicRiskRegime = 'normal' | 'caution' | 'defense';

export interface DynamicRiskThrottleTiers {
  /** 警戒档回撤占比阈值（相对熔断上限，例如 0.35 = 占日亏/总回撤熔断的 35%）。 */
  cautionDdRatio: number;
  /** 防御档回撤占比阈值（相对熔断上限，例如 0.60 = 占熔断上限的 60%）。 */
  defenseDdRatio: number;
  /** 警戒档连续有效亏损笔数阈值（默认 2 笔）。 */
  cautionLossStreak: number;
  /** 防御档连续有效亏损笔数阈值（默认 4 笔）。 */
  defenseLossStreak: number;
  /** 警戒档风险缩放系数（默认 0.80）。 */
  cautionScale: number;
  /** 防御档风险缩放系数（默认 0.65）。 */
  defenseScale: number;
  /**
   * 机构两速恢复步进（Hysteresis Recovery Step-Up）：
   * 当仅因历史高水位回撤仍深（当日未触发警戒且当前无连亏，且最近平仓已打出真趋势确认：
   * 单笔 `≥ +1.2R` 或连续 2 笔实质盈利）时，允许自动上调一档（defense → caution、caution → normal），
   * 既过滤震荡期的单笔锁利小反弹（避免过早加仓挨刀），又在真趋势启动时避免陷入「高水位永久半仓陷阱」。
   */
  enableRecoveryStepUp?: boolean;
}

export const DEFAULT_DYNAMIC_RISK_TIERS: DynamicRiskThrottleTiers = {
  cautionDdRatio: 0.35,
  defenseDdRatio: 0.6,
  cautionLossStreak: 3,
  defenseLossStreak: 5,
  cautionScale: 0.8,
  defenseScale: 0.65,
  enableRecoveryStepUp: true,
};

export interface DynamicRiskThrottleInput {
  /** 当日相对日初的已实现+浮动回撤 %（正数，0 表示无亏损或盈利）。 */
  dailyLossPercent: number;
  /** 相对高水位的总回撤 %（正数，0 表示处于新高）。 */
  totalDrawdownPercent: number;
  /** 最近连续有效亏损笔数（已过滤微幅保本刮擦单）。 */
  consecutiveLosses: number;
  /**
   * 最近实质平仓是否已打出真趋势确认（单笔 ≥ +1.2R 或连续 2 笔 ≥ +0.35R 实质盈利）。
   * 用于机构两速恢复步进（不会因单笔 +0.5R 震荡锁利过早解封）。
   */
  trendRecoveryConfirmed?: boolean;
  /** 当前档位日亏熔断上限 %（如稳健 8 / 平衡 12 / 进取 20；<= 0 时不按日亏比例缩放）。 */
  maxDailyLossPercent: number;
  /** 当前档位总回撤熔断上限 %（如稳健 25 / 平衡 30 / 进取 40；<= 0 时不按总回撤比例缩放）。 */
  maxTotalDrawdownPercent: number;
  /** 可选自定义阶梯（主要用于回测网格对比与单测）。 */
  tiers?: Partial<DynamicRiskThrottleTiers>;
}

export interface DynamicRiskThrottleResult {
  /** 最终风险缩放系数（严格位于 `[defenseScale, 1.0]`）。 */
  scale: number;
  /** 当前所处风控状态机档位。 */
  regime: DynamicRiskRegime;
  /** 人类与模型可读的触发原因列表（正常满档时为空数组）。 */
  reasons: string[];
  /** 日亏占日亏熔断上限的比例（0..1+）。 */
  dailyBreakerUsage: number;
  /** 总回撤占总回撤熔断上限的比例（0..1+）。 */
  totalBreakerUsage: number;
  /** 参与判定的有效连亏笔数。 */
  consecutiveLosses: number;
}

export interface ClosedTradeOutcomeSample {
  netPnl: number;
  /** 可选已实现 R 倍数（若有则优先用 R 口径区分真盈利 vs 保本刮擦）。 */
  realizedR?: number | null;
}

export interface EffectiveStreakSummary {
  consecutiveLosses: number;
  /** 跳过保本刮擦单后的连续实质盈利笔数（每笔 ≥ +0.35R）。 */
  consecutiveWins: number;
  /** 跳过保本刮擦单后，最近一笔实质平仓是否为真实趋势盈利确认（单笔 ≥ +1.2R 或 2 连胜）。 */
  trendRecoveryConfirmed: boolean;
}

/**
 * 统计最近连续「有效亏损」笔数及趋势恢复确认状态（按时间从新到旧输入）：
 * - 实质盈利（`realizedR >= 0.35` 或 `netPnl >= minMeaningfulWinUsd`）→ 立即终止连亏计数；
 * - 保本微利/微亏刮擦单（如 `+$0.05` 保本扫出或 `-$0.02` 手续费刮擦）→ 视作中性跳过，既不打断连亏也不虚增连亏；
 * - 实质亏损（`realizedR <= -0.25` 或 `netPnl <= -minMeaningfulLossUsd`）→ 计入有效连亏；
 * - 趋势恢复确认：连续 0 亏损，且最新实质盈利单达到 `≥ +1.2R`（或连续 2 笔实质盈利）。
 */
export function summarizeEffectiveTradeStreak(
  recentClosedNewestFirst: readonly ClosedTradeOutcomeSample[],
  equityUsd: number,
  baseRiskPerTradePercent = 3.5,
): EffectiveStreakSummary {
  const safeEquity = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 50;
  const safeRiskPct =
    Number.isFinite(baseRiskPerTradePercent) && baseRiskPerTradePercent > 0
      ? baseRiskPerTradePercent
      : 3.5;
  const approxOneRUsd = Math.max(0.25, (safeEquity * safeRiskPct) / 100);
  const meaningfulWinUsd = Math.max(0.2, approxOneRUsd * 0.35);
  const trendWinUsd = Math.max(0.5, approxOneRUsd * 1.2);
  const meaningfulLossUsd = Math.max(0.1, approxOneRUsd * 0.25);

  let consecutiveLosses = 0;
  let consecutiveWins = 0;
  let latestWinWasTrend = false;
  let mode: 'undecided' | 'loss' | 'win' = 'undecided';

  for (const t of recentClosedNewestFirst) {
    if (!Number.isFinite(t.netPnl)) continue;
    const hasR = typeof t.realizedR === 'number' && Number.isFinite(t.realizedR);
    const isWin = (hasR && t.realizedR! >= 0.35) || (!hasR && t.netPnl >= meaningfulWinUsd);
    const isTrendWin = (hasR && t.realizedR! >= 1.2) || (!hasR && t.netPnl >= trendWinUsd);
    const isLoss = (hasR && t.realizedR! <= -0.25) || (!hasR && t.netPnl <= -meaningfulLossUsd);

    if (!isWin && !isLoss) {
      // 介于 (-0.25R, +0.35R) 之间的保本刮擦单视作中性跳过
      continue;
    }

    if (mode === 'undecided') {
      if (isLoss) {
        mode = 'loss';
        consecutiveLosses = 1;
      } else {
        mode = 'win';
        consecutiveWins = 1;
        if (isTrendWin) latestWinWasTrend = true;
      }
      continue;
    }

    if (mode === 'loss') {
      if (isLoss) consecutiveLosses += 1;
      else break;
    } else {
      if (isWin) {
        consecutiveWins += 1;
      } else {
        break;
      }
    }
  }

  return {
    consecutiveLosses,
    consecutiveWins,
    trendRecoveryConfirmed: consecutiveLosses === 0 && (latestWinWasTrend || consecutiveWins >= 2),
  };
}

export function countEffectiveLossStreak(
  recentClosedNewestFirst: readonly ClosedTradeOutcomeSample[],
  equityUsd: number,
  baseRiskPerTradePercent = 3.5,
): number {
  return summarizeEffectiveTradeStreak(
    recentClosedNewestFirst,
    equityUsd,
    baseRiskPerTradePercent,
  ).consecutiveLosses;
}

export interface DirectionalClosedTradeSample extends ClosedTradeOutcomeSample {
  side: 'long' | 'short';
  closedAtMs: number;
}

export interface DirectionLossCooldownEntry {
  consecutiveLosses: number;
  untilMs: number;
}

export interface DirectionLossCooldownMap {
  long?: DirectionLossCooldownEntry;
  short?: DirectionLossCooldownEntry;
}

export const SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS = {
  /**
   * 同方向连续实质亏损达到该笔数即触发短冷却（90d 4 宇宙 WFO 消融证实：
   * 2 连亏属于常规 40% 胜率常态噪声，误封主趋势导致 OOS 暴跌 -42.5pp；
   * 上调至 5 连亏仅在极端单边逆风尾段触发刹车，4/4 宇宙全正且三档 PF/Sharpe/回撤全面领先）。
   */
  streakThreshold: 5,
  /** 触发后暂停该方向新开仓的冷却时长（分钟）。 */
  cooldownMinutes: 120,
} as const;

/**
 * 统计多/空两个方向各自的连续实质亏损（沿用 `summarizeEffectiveTradeStreak` 的刮擦单过滤口径）。
 * 任一方向连续实质亏损 ≥ `streakThreshold`（默认 5）笔且距最近一笔实质亏损不足
 * `cooldownMinutes`（默认 120 分钟）时，仅冷却该方向新开仓，不影响反向与现有持仓管理。
 */
export function computeSameDirectionLossCooldown(
  recentClosedNewestFirst: readonly DirectionalClosedTradeSample[],
  nowMs: number,
  equityUsd: number,
  baseRiskPerTradePercent = 3.5,
  options: { streakThreshold?: number; cooldownMinutes?: number } = {},
): DirectionLossCooldownMap {
  const streakThreshold = Math.max(
    1,
    Math.floor(options.streakThreshold ?? SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.streakThreshold),
  );
  const cooldownMinutes = Math.max(
    0,
    options.cooldownMinutes ?? SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.cooldownMinutes,
  );
  if (!(cooldownMinutes > 0) || !Number.isFinite(nowMs)) return {};

  const safeEquity = Number.isFinite(equityUsd) && equityUsd > 0 ? equityUsd : 50;
  const safeRiskPct =
    Number.isFinite(baseRiskPerTradePercent) && baseRiskPerTradePercent > 0
      ? baseRiskPerTradePercent
      : 3.5;
  const approxOneRUsd = Math.max(0.25, (safeEquity * safeRiskPct) / 100);
  const meaningfulWinUsd = Math.max(0.2, approxOneRUsd * 0.35);
  const meaningfulLossUsd = Math.max(0.1, approxOneRUsd * 0.25);

  const result: DirectionLossCooldownMap = {};
  for (const side of ['long', 'short'] as const) {
    let consecutiveLosses = 0;
    let latestLossAtMs: number | null = null;
    for (const t of recentClosedNewestFirst) {
      if (t.side !== side || !Number.isFinite(t.netPnl)) continue;
      const hasR = typeof t.realizedR === 'number' && Number.isFinite(t.realizedR);
      const isWin = (hasR && t.realizedR! >= 0.35) || (!hasR && t.netPnl >= meaningfulWinUsd);
      const isLoss = (hasR && t.realizedR! <= -0.25) || (!hasR && t.netPnl <= -meaningfulLossUsd);
      if (!isWin && !isLoss) continue;
      if (isLoss) {
        consecutiveLosses += 1;
        if (latestLossAtMs === null && Number.isFinite(t.closedAtMs)) {
          latestLossAtMs = t.closedAtMs;
        }
      } else {
        break;
      }
    }
    if (consecutiveLosses >= streakThreshold && latestLossAtMs !== null) {
      const untilMs = latestLossAtMs + cooldownMinutes * 60_000;
      if (nowMs < untilMs) {
        result[side] = { consecutiveLosses, untilMs };
      }
    }
  }
  return result;
}

/**
 * 计算当前时刻的机构级动态风险缩放系数（CPPI 阶梯降档 + 两速恢复步进）：
 * 同时综合「日亏距熔断距离」「总回撤距熔断距离」「连续有效亏损笔数」取最审慎档位；
 * 若仅因历史总回撤触发降档，而当日未触及警戒且最近一笔实质平仓已打出真盈利（≥ +0.35R），
 * 则允许自动上调一档（defense → caution、caution → normal），加速修复净值曲线。
 */
export function computeDynamicRiskThrottle(
  input: DynamicRiskThrottleInput,
): DynamicRiskThrottleResult {
  const tiers: DynamicRiskThrottleTiers = {
    ...DEFAULT_DYNAMIC_RISK_TIERS,
    ...(input.tiers ?? {}),
  };

  const dailyLoss = Math.max(0, Number.isFinite(input.dailyLossPercent) ? input.dailyLossPercent : 0);
  const totalDd = Math.max(
    0,
    Number.isFinite(input.totalDrawdownPercent) ? input.totalDrawdownPercent : 0,
  );
  const streak = Math.max(0, Math.floor(Number.isFinite(input.consecutiveLosses) ? input.consecutiveLosses : 0));

  const dailyBreakerUsage =
    Number.isFinite(input.maxDailyLossPercent) && input.maxDailyLossPercent > 0
      ? dailyLoss / input.maxDailyLossPercent
      : 0;
  const totalBreakerUsage =
    Number.isFinite(input.maxTotalDrawdownPercent) && input.maxTotalDrawdownPercent > 0
      ? totalDd / input.maxTotalDrawdownPercent
      : 0;
  const worstDdRatio = Math.max(dailyBreakerUsage, totalBreakerUsage);

  let regime: DynamicRiskRegime = 'normal';
  if (worstDdRatio >= tiers.defenseDdRatio || streak >= tiers.defenseLossStreak) {
    regime = 'defense';
  } else if (worstDdRatio >= tiers.cautionDdRatio || streak >= tiers.cautionLossStreak) {
    regime = 'caution';
  }

  // 两速恢复步进：仅当当日风险健康 + 无连亏 + 已出现真趋势盈利确认（单笔 ≥+1.2R 或 2 连胜）时，对「纯历史高水位回撤」缓释一档
  let steppedUp = false;
  if (
    tiers.enableRecoveryStepUp &&
    regime !== 'normal' &&
    input.trendRecoveryConfirmed === true &&
    streak === 0 &&
    dailyBreakerUsage < tiers.cautionDdRatio
  ) {
    if (regime === 'defense') {
      regime = 'caution';
      steppedUp = true;
    } else if (regime === 'caution') {
      regime = 'normal';
      steppedUp = true;
    }
  }

  const scale =
    regime === 'defense'
      ? tiers.defenseScale
      : regime === 'caution'
        ? tiers.cautionScale
        : 1.0;

  const reasons: string[] = [];
  if (regime !== 'normal') {
    const thresholdDd = regime === 'defense' ? tiers.defenseDdRatio : tiers.cautionDdRatio;
    const thresholdStreak = regime === 'defense' ? tiers.defenseLossStreak : tiers.cautionLossStreak;
    if (dailyBreakerUsage >= thresholdDd) {
      reasons.push(`日亏 ${dailyLoss.toFixed(1)}%（占日熔断 ${(dailyBreakerUsage * 100).toFixed(0)}%）`);
    }
    if (totalBreakerUsage >= thresholdDd) {
      reasons.push(
        `总回撤 ${totalDd.toFixed(1)}%（占总熔断 ${(totalBreakerUsage * 100).toFixed(0)}%${steppedUp ? '，已赢单恢复步进一档' : ''}）`,
      );
    }
    if (streak >= thresholdStreak) {
      reasons.push(`连续有效亏损 ${streak} 笔`);
    }
  }

  return {
    scale,
    regime,
    reasons,
    dailyBreakerUsage,
    totalBreakerUsage,
    consecutiveLosses: streak,
  };
}

/** 渲染给 Prompt 与运行日志的单行紧凑动态风控提示（满档时返回 null 不占字数）。 */
export function formatDynamicRiskThrottleNote(
  result: DynamicRiskThrottleResult,
  baseRiskPct: number,
  baseMaxDirPct: number,
): string | null {
  if (result.regime === 'normal' || result.scale >= 0.999) return null;
  const effRisk = baseRiskPct * result.scale;
  const effDir = baseMaxDirPct * result.scale;
  const label = result.regime === 'defense' ? '深度防御' : '震荡警戒';
  const reasonText = result.reasons.length > 0 ? result.reasons.join(' + ') : '回撤保护';
  return (
    `动态回撤降档[${label} · ${Math.round(result.scale * 100)}%]（${reasonText}）：` +
    `当前单笔有效预算 ${effRisk.toFixed(2)}%（原 ${baseRiskPct}%）、同向总风险上限 ${effDir.toFixed(1)}%（原 ${baseMaxDirPct.toFixed(1)}%），` +
    `打出真趋势盈利（单笔 ≥+1.2R 或 2 连胜）步进恢复，回撤修复后自动恢复满档。`
  );
}
