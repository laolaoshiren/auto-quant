import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDynamicRiskThrottle,
  computeSameDirectionLossCooldown,
  countEffectiveLossStreak,
  DEFAULT_DYNAMIC_RISK_TIERS,
  formatDynamicRiskThrottleNote,
  SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS,
  summarizeEffectiveTradeStreak,
} from './drawdownThrottle.js';

describe('drawdownThrottle — 机构级动态回撤与两速恢复 CPPI 风控', () => {
  test('安全绿区：未触及回撤与连亏阈值时保持 100% 满档且不输出额外 Prompt 文案', () => {
    const res = computeDynamicRiskThrottle({
      dailyLossPercent: 3.0,
      totalDrawdownPercent: 5.0,
      consecutiveLosses: 2,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(res.regime, 'normal');
    assert.equal(res.scale, 1.0);
    assert.deepEqual(res.reasons, []);
    assert.equal(formatDynamicRiskThrottleNote(res, 5.5, 12.0), null);
  });

  test('警戒档（35% 熔断线或 3 连亏）→ 80%，防御档（60% 熔断线或 5 连亏）→ 65%', () => {
    const cautionByDd = computeDynamicRiskThrottle({
      dailyLossPercent: 7.2, // 7.2 / 20 = 36% >= 35%
      totalDrawdownPercent: 8.0,
      consecutiveLosses: 1,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(cautionByDd.regime, 'caution');
    assert.equal(cautionByDd.scale, DEFAULT_DYNAMIC_RISK_TIERS.cautionScale);
    assert.ok(cautionByDd.reasons.some((r) => r.includes('日亏')));

    const cautionByStreak = computeDynamicRiskThrottle({
      dailyLossPercent: 2.0,
      totalDrawdownPercent: 4.0,
      consecutiveLosses: 3,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(cautionByStreak.regime, 'caution');
    assert.equal(cautionByStreak.scale, 0.8);
    assert.ok(cautionByStreak.reasons.some((r) => r.includes('连续有效亏损 3 笔')));

    const defenseByDd = computeDynamicRiskThrottle({
      dailyLossPercent: 12.5, // 12.5 / 20 = 62.5% >= 60%
      totalDrawdownPercent: 15.8,
      consecutiveLosses: 2,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(defenseByDd.regime, 'defense');
    assert.equal(defenseByDd.scale, DEFAULT_DYNAMIC_RISK_TIERS.defenseScale);

    const note = formatDynamicRiskThrottleNote(defenseByDd, 3.5, 9.0);
    assert.ok(note !== null);
    assert.ok(note.includes('深度防御 · 65%'));
    assert.ok(note.includes('2.27%') || note.includes('2.28%'));
    assert.ok(note.includes('5.9%') || note.includes('5.8%'));
  });

  test('★ 实盘回放（#21 印钞机 5 连亏 + TRUMP +$0.05 保本刮擦）：微利刮擦绝不假重置连亏，立即进入深度防御 65%', () => {
    // 时间从新到旧：最新一笔是 +$0.05 保本刮擦，前 5 笔是实质止损
    const recentTradesNewestFirst = [
      { netPnl: 0.05 }, // TRUMPUSDT 保本扫出（+$0.05 ≈ +0.02R，中性刮擦）
      { netPnl: -1.42 },
      { netPnl: -1.85 },
      { netPnl: -1.10 },
      { netPnl: -1.65 },
      { netPnl: -1.90 },
      { netPnl: 3.80 }, // 更早一笔真盈利
    ];

    const summary = summarizeEffectiveTradeStreak(recentTradesNewestFirst, 40.47, 5.5);
    assert.equal(summary.consecutiveLosses, 5, '保本微利 +$0.05 不得打断 5 连亏计数');
    assert.equal(summary.trendRecoveryConfirmed, false);
    assert.equal(countEffectiveLossStreak(recentTradesNewestFirst, 40.47, 5.5), 5);

    const throttle = computeDynamicRiskThrottle({
      dailyLossPercent: 5.0,
      totalDrawdownPercent: 15.8,
      consecutiveLosses: summary.consecutiveLosses,
      trendRecoveryConfirmed: summary.trendRecoveryConfirmed,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(throttle.regime, 'defense');
    assert.equal(throttle.scale, 0.65);
  });

  test('★ 机构两速恢复步进：单笔 +0.6R 震荡锁利终止连亏但不盲目解封；真趋势单（≥+1.2R）或 2 连胜才步进升档', () => {
    // 1) 单笔 +0.6R 盈利：终止连亏，但未达 +1.2R 趋势确认，历史总回撤仍深（25% / 40% = 62.5%）时维持 defense
    const smallLockWin = summarizeEffectiveTradeStreak(
      [{ netPnl: 1.32, realizedR: 0.6 }, { netPnl: -2.0, realizedR: -1.0 }],
      40,
      5.5,
    );
    assert.equal(smallLockWin.consecutiveLosses, 0);
    assert.equal(smallLockWin.consecutiveWins, 1);
    assert.equal(smallLockWin.trendRecoveryConfirmed, false);

    const stayDefense = computeDynamicRiskThrottle({
      dailyLossPercent: 0,
      totalDrawdownPercent: 25, // 62.5% of 40% total DD breaker
      consecutiveLosses: smallLockWin.consecutiveLosses,
      trendRecoveryConfirmed: smallLockWin.trendRecoveryConfirmed,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(stayDefense.regime, 'defense');
    assert.equal(stayDefense.scale, 0.65);

    // 2) 单笔真趋势盈利 +1.8R 且当日健康：从 defense 步进至 caution (80%)，避免陷入高水位永久减仓陷阱
    const trendWin = summarizeEffectiveTradeStreak(
      [{ netPnl: 4.0, realizedR: 1.8 }, { netPnl: -2.0, realizedR: -1.0 }],
      42,
      5.5,
    );
    assert.equal(trendWin.trendRecoveryConfirmed, true);

    const steppedUpFromDefense = computeDynamicRiskThrottle({
      dailyLossPercent: 0,
      totalDrawdownPercent: 25, // 62.5% of 40%
      consecutiveLosses: trendWin.consecutiveLosses,
      trendRecoveryConfirmed: trendWin.trendRecoveryConfirmed,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(steppedUpFromDefense.regime, 'caution');
    assert.equal(steppedUpFromDefense.scale, 0.8);
    assert.ok(steppedUpFromDefense.reasons.some((r) => r.includes('步进一档')));

    // 3) 若当日仍在活跃流血（日亏 ≥ 35% 日熔断），绝不允许恢复步进
    const blockedByDailyBleed = computeDynamicRiskThrottle({
      dailyLossPercent: 8.0, // 40% >= 35%
      totalDrawdownPercent: 25,
      consecutiveLosses: 0,
      trendRecoveryConfirmed: true,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(blockedByDailyBleed.regime, 'defense');
    assert.equal(blockedByDailyBleed.scale, 0.65);

    // 4) 连续 2 笔 +0.6R 锁利单也构成趋势确认（2 连胜），可把纯历史 caution 步进回 normal (100%)
    const twoWins = summarizeEffectiveTradeStreak(
      [
        { netPnl: 1.3, realizedR: 0.6 },
        { netPnl: 0.03, realizedR: 0.01 }, // 中间夹一笔保本刮擦不影响连胜识别
        { netPnl: 1.2, realizedR: 0.55 },
        { netPnl: -2.0, realizedR: -1.0 },
      ],
      45,
      5.5,
    );
    assert.equal(twoWins.consecutiveWins, 2);
    assert.equal(twoWins.trendRecoveryConfirmed, true);

    const steppedUpToNormal = computeDynamicRiskThrottle({
      dailyLossPercent: 0,
      totalDrawdownPercent: 16, // 40% of 40% (caution)
      consecutiveLosses: twoWins.consecutiveLosses,
      trendRecoveryConfirmed: twoWins.trendRecoveryConfirmed,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 40,
    });
    assert.equal(steppedUpToNormal.regime, 'normal');
    assert.equal(steppedUpToNormal.scale, 1.0);
  });

  test('★ 同方向连亏冷却（90d 4 宇宙 WFO 复验）：默认阈值 5 笔，2–4 连亏常态噪声不锁主趋势，5 连亏触发 120m 冷却', () => {
    assert.equal(SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.streakThreshold, 5);
    assert.equal(SAME_DIRECTION_LOSS_COOLDOWN_DEFAULTS.cooldownMinutes, 120);
    const nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);

    // 2~4 笔常态连亏不触发冷却
    const fourLosses = computeSameDirectionLossCooldown(
      [
        { side: 'short', netPnl: -1.5, closedAtMs: nowMs - 15 * 60_000 },
        { side: 'short', netPnl: -1.4, closedAtMs: nowMs - 30 * 60_000 },
        { side: 'short', netPnl: -1.6, closedAtMs: nowMs - 45 * 60_000 },
        { side: 'short', netPnl: -1.3, closedAtMs: nowMs - 60 * 60_000 },
      ],
      nowMs,
      50,
      2.5,
    );
    assert.equal(fourLosses.short, undefined, '4 笔常态同向亏损不应过早锁死主趋势');
    assert.equal(fourLosses.long, undefined);

    // 5 笔实质连亏（中间夹保本刮擦单与反向盈利单）触发 120m 同向冷却，反向不受影响
    const fiveLosses = computeSameDirectionLossCooldown(
      [
        { side: 'short', netPnl: -0.05, closedAtMs: nowMs - 5 * 60_000 }, // 刮擦跳过
        { side: 'short', netPnl: -1.5, closedAtMs: nowMs - 15 * 60_000 },
        { side: 'long', netPnl: 3.0, closedAtMs: nowMs - 20 * 60_000 },   // 反向盈利不打断空头连亏
        { side: 'short', netPnl: -1.4, closedAtMs: nowMs - 30 * 60_000 },
        { side: 'short', netPnl: -1.6, closedAtMs: nowMs - 45 * 60_000 },
        { side: 'short', netPnl: -1.3, closedAtMs: nowMs - 60 * 60_000 },
        { side: 'short', netPnl: -1.2, closedAtMs: nowMs - 75 * 60_000 },
      ],
      nowMs,
      50,
      2.5,
    );
    assert.equal(fiveLosses.short?.consecutiveLosses, 5);
    assert.equal(fiveLosses.short?.untilMs, nowMs - 15 * 60_000 + 120 * 60_000);
    assert.equal(fiveLosses.long, undefined);
  });
});
