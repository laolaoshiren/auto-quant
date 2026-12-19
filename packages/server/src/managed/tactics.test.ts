/**
 * `tactics.ts` 定向单元测试：
 *   1. 进取档 `minBufferAtr = 1.0` 与稳健/平衡档 `1.2` 分层校验
 *   2. 动能健康（非衰减）顺势赢单引导交由 30s 机械保本/锁利/宽追踪奔跑，不怂恿微利切碎
 *   3. 进取档未衰减时小幅回吐（0.40R < 0.60R）不误触发锁利减仓；真实回吐 ≥ 0.60R 或衰减才触发
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { PositionView } from '@aq/shared';

import type { Ai500Candidate } from '../radar/ai500.js';
import { computePositionTactics } from './tactics.js';
import type { PositionThesis } from './thesis.js';

function makePos(overrides: Partial<PositionView> = {}): PositionView {
  return {
    id: 1,
    traderId: 1,
    symbol: 'SOLUSDT',
    side: 'long',
    quantity: 2,
    entryPrice: 100,
    markPrice: 106, // +1.5R (SL=96 -> 1R=4)
    leverage: 10,
    liquidationPrice: 88,
    unrealizedPnl: 12,
    unrealizedPnlPercent: 60,
    peakPnlPercent: 60,
    marginUsed: 20,
    notional: 212,
    stopLoss: 96,
    takeProfit: 120,
    openedAt: '2026-12-19T00:00:00.000Z',
    openReasoning: 'breakout',
    ...overrides,
  };
}

function makeThesis(overrides: Partial<PositionThesis> = {}): PositionThesis {
  return {
    id: 1,
    traderId: 1,
    symbol: 'SOLUSDT',
    side: 'long',
    entryPrice: 100,
    initialStopLoss: 96,
    entryBasis: '放量突破',
    addTrigger: '',
    reduceTarget: '',
    invalidation: '',
    timeStopAt: null,
    minProgressR: 0.3,
    maxAdverseExcursionPct: 8,
    peakR: 1.5,
    worstAdversePct: 0.2,
    entryRadarScore: 80,
    entryOiUsd: 100_000_000,
    entryTakerBuyRatio: 0.58,
    status: 'active',
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeHealthyRadar(score = 80): Ai500Candidate {
  return {
    symbol: 'SOLUSDT',
    score,
    bias: 'long',
    tier: 'strong',
    dimensions: { trend: 18, breakout: 16, oiFlow: 14, takerFlow: 12, funding: 10, alphaPosition: 10 },
    tags: [],
    metrics: {
      price: 106,
      change1hPct: 1.5,
      change4hPct: 4.0,
      change24hPct: 8.0,
      rsAlpha1hPct: 1.0,
      rsAlpha4hPct: 2.5,
      quoteVolume24h: 400_000_000,
      openInterestUsd: 105_000_000,
      oiChange1hPct: 2.0,
      oiChange4hPct: 5.0,
      volRatio15m: 1.8,
      bodyRatio15m: 0.65,
      atr15mPct: 1.5,
      distEma20Atr: 1.4,
      takerBuyRatio1h: 0.6,
      takerBuyRatio4h: 0.58,
      cvdTrend: 'rising',
      fundingRatePct: 0.01,
    },
  };
}

test('tactics: 进取档 minBufferAtr=1.0 与稳健/平衡档 1.2 分层一致', () => {
  // mark=106, mergedEntry=102, zeroRiskBe≈102.1224 -> buffer ≈ 3.8776
  // 取 atr15m = 3.6 -> bufferAtr ≈ 1.08 (介于 1.0 与 1.2 之间)
  const pos = makePos({ markPrice: 106 });
  const thesis = makeThesis({ peakR: 1.5 });
  const radar = makeHealthyRadar();

  const aggOk = computePositionTactics({
    position: pos,
    thesis,
    radar,
    atr15m: 3.6,
    riskProfile: 'aggressive',
  });
  assert.equal(aggOk.pyramid50.canZeroRiskPyramid, true, '进取档 1.08×ATR >= 1.0 应允许滚仓');

  const balBlocked = computePositionTactics({
    position: pos,
    thesis,
    radar,
    atr15m: 3.6,
    riskProfile: 'balanced',
  });
  assert.equal(balBlocked.pyramid50.canZeroRiskPyramid, false, '平衡档 1.08×ATR < 1.2 应拦截滚仓');

  const consBlocked = computePositionTactics({
    position: pos,
    thesis,
    radar,
    atr15m: 3.6,
    riskProfile: 'conservative',
  });
  assert.equal(consBlocked.pyramid50.canZeroRiskPyramid, false, '稳健档 1.08×ATR < 1.2 应拦截滚仓');

  // 进取档 < 1.0×ATR（atr15m = 4.2 -> bufferAtr ≈ 0.92）必须拦截
  const aggBlocked = computePositionTactics({
    position: pos,
    thesis,
    radar,
    atr15m: 4.2,
    riskProfile: 'aggressive',
  });
  assert.equal(aggBlocked.pyramid50.canZeroRiskPyramid, false, '进取档 0.92×ATR < 1.0 应拦截滚仓');
});

test('tactics: 动能未衰减顺势赢单引导机械追踪奔跑，进取档忽略 0.40R 微幅回吐噪声', () => {
  // 1) +2.5R 动能健康且已无加仓额度（addCount=2）-> 进入 scale_out_lock，引导交由 30s 机械守卫奔跑而非微利切碎
  const healthyRunner = computePositionTactics({
    position: makePos({ markPrice: 110, unrealizedPnl: 20, unrealizedPnlPercent: 100 }),
    thesis: makeThesis({ peakR: 2.5 }),
    radar: makeHealthyRadar(),
    atr15m: 1.5,
    addCount: 2,
    riskProfile: 'aggressive',
  });
  assert.equal(healthyRunner.stage, 'scale_out_lock');
  assert.match(healthyRunner.guidance, /30s 机械保本\/锁利\/宽追踪奔跑/);
  assert.match(healthyRunner.guidance, /严禁因微幅波动微利减仓切成碎肉/);

  // 2) 进取档 +1.0R、ROE +30%、自峰值 1.40R 回吐仅 0.40R（< 0.60R）且无衰减 -> 不误切碎
  const minorDip = computePositionTactics({
    position: makePos({ markPrice: 104, unrealizedPnl: 8, unrealizedPnlPercent: 30 }),
    thesis: makeThesis({ peakR: 1.4 }),
    radar: makeHealthyRadar(),
    atr15m: 2.0,
    addCount: 2,
    riskProfile: 'aggressive',
  });
  assert.equal(minorDip.stage, 'trial', '未衰减且仅回吐 0.40R 时不得误触发进取档锁利减仓');

  // 3) 进取档自峰值 1.65R 显著回吐 0.65R（>= 0.60R）-> 触发锁利保护提示
  const realGiveback = computePositionTactics({
    position: makePos({ markPrice: 104, unrealizedPnl: 8, unrealizedPnlPercent: 30 }),
    thesis: makeThesis({ peakR: 1.65 }),
    radar: makeHealthyRadar(),
    atr15m: 2.0,
    addCount: 2,
    riskProfile: 'aggressive',
  });
  assert.equal(realGiveback.stage, 'scale_out_lock');
  assert.match(realGiveback.guidance, /1\.0×ATR15m 呼吸空间/);
});
