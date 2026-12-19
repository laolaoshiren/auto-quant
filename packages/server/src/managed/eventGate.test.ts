import assert from 'node:assert/strict';
import test from 'node:test';

import type { Kline } from '@aq/shared';

import {
  classifyBtcMacroRegime,
  classifyMarketRegimeV2,
  evaluateManagedLlmGate,
} from './cycle.js';

function make4hSeries(closes: readonly number[], rangePct = 0.012, startMs = Date.UTC(2026, 9, 1, 0, 0, 0)): Kline[] {
  const stepMs = 4 * 3600_000;
  return closes.map((close, i) => {
    const open = i === 0 ? close : closes[i - 1]!;
    const hi = Math.max(open, close) * (1 + rangePct * 0.5);
    const lo = Math.min(open, close) * (1 - rangePct * 0.5);
    return {
      openTime: startMs + i * stepMs,
      closeTime: startMs + (i + 1) * stepMs - 1,
      open,
      high: hi,
      low: lo,
      close,
      volume: 1000,
      quoteVolume: close * 1000,
      trades: 500,
      takerBuyBase: 500,
      takerBuyQuote: close * 500,
    };
  });
}

test('★ 开关 C：evaluateManagedLlmGate 精准在空仓低分期跳过 LLM，并在持仓/挂单/异动/高分/首轮/心跳到期时放行', () => {
  const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const idleBase = {
    openPositionsCount: 0,
    pendingEntriesCount: 0,
    isAnomalyWake: false,
    topRadarScore: 64,
    lastLlmAtMs: t0 - 15 * 60_000,
    nowMs: t0,
  };

  // 1) 空仓 + 无挂单 + 无异动 + 最高分 64 < 70 + 距上次 15m < 60m → 跳过 LLM
  const skip = evaluateManagedLlmGate(idleBase);
  assert.equal(skip.runLlm, false);
  assert.equal(skip.reason, 'idle_low_radar');
  assert.equal(skip.nextHeartbeatInMs, 45 * 60_000);

  // 2) 有持仓 → 必须放行
  const withPos = evaluateManagedLlmGate({ ...idleBase, openPositionsCount: 1 });
  assert.equal(withPos.runLlm, true);
  assert.equal(withPos.reason, 'open_positions');
  assert.equal(withPos.nextHeartbeatInMs, 0);

  // 3) 有待成交挂单 → 必须放行
  const withPending = evaluateManagedLlmGate({ ...idleBase, pendingEntriesCount: 1 });
  assert.equal(withPending.runLlm, true);
  assert.equal(withPending.reason, 'pending_entries');

  // 4) 异动唤醒 → 必须放行
  const withWake = evaluateManagedLlmGate({ ...idleBase, isAnomalyWake: true });
  assert.equal(withWake.runLlm, true);
  assert.equal(withWake.reason, 'anomaly_wake');

  // 5) 首次启动（lastLlmAtMs <= 0）→ 必须放行
  const firstRun = evaluateManagedLlmGate({ ...idleBase, lastLlmAtMs: 0 });
  assert.equal(firstRun.runLlm, true);
  assert.equal(firstRun.reason, 'first_cycle');

  // 6) 最高分达到门槛 70 → 放行
  const highScore = evaluateManagedLlmGate({ ...idleBase, topRadarScore: 70 });
  assert.equal(highScore.runLlm, true);
  assert.equal(highScore.reason, 'high_radar_score');

  // 7) 距上次调用已满 60 分钟 → 保底心跳放行
  const heartbeat = evaluateManagedLlmGate({ ...idleBase, lastLlmAtMs: t0 - 60 * 60_000 });
  assert.equal(heartbeat.runLlm, true);
  assert.equal(heartbeat.reason, 'heartbeat_due');

  // 8) 自定义阈值与异常输入（null/NaN/时钟回退）稳定降级不报错
  const customSkip = evaluateManagedLlmGate({
    ...idleBase,
    topRadarScore: null,
    lastLlmAtMs: t0 + 5_000, // 时钟回退
    heartbeatIntervalMs: 30 * 60_000,
  });
  assert.equal(customSkip.runLlm, false);
  assert.equal(customSkip.reason, 'idle_low_radar');
  assert.equal(customSkip.nextHeartbeatInMs, 30 * 60_000);

  // 9) Stage 2：AI500 v3 原型达标（qualifiedRadarCount > 0）即使最高分 < 70 也必须放行唤醒 LLM
  const byQualified = evaluateManagedLlmGate({
    ...idleBase,
    topRadarScore: 66,
    qualifiedRadarCount: 1,
    noteTriggeredCount: 0,
  });
  assert.equal(byQualified.runLlm, true);
  assert.equal(byQualified.reason, 'qualified_archetype');
  assert.equal(byQualified.nextHeartbeatInMs, 0);

  // 10) Stage 2：观察笔记结构价位触达（noteTriggeredCount > 0）即使最高分 < 70 也必须放行唤醒 LLM
  const byNote = evaluateManagedLlmGate({
    ...idleBase,
    topRadarScore: 60,
    qualifiedRadarCount: 0,
    noteTriggeredCount: 1,
  });
  assert.equal(byNote.runLlm, true);
  assert.equal(byNote.reason, 'note_triggered');
  assert.equal(byNote.nextHeartbeatInMs, 0);

  // 11) qualifiedRadarCount=0 且 noteTriggeredCount=0 且最高分 < 70 仍跳过
  const zeroBoth = evaluateManagedLlmGate({
    ...idleBase,
    topRadarScore: 66,
    qualifiedRadarCount: 0,
    noteTriggeredCount: 0,
  });
  assert.equal(zeroBoth.runLlm, false);
  assert.equal(zeroBoth.reason, 'idle_low_radar');
});

test('★ 开关 D：classifyBtcMacroRegime 精准识别多头趋势 / 空头趋势 / 震荡拉锯，严格零前视过滤未收盘 K 线', () => {
  // 1) 稳健多头趋势（60 根 4h 持续走高）
  const bullCloses = Array.from({ length: 60 }, (_, i) => 60_000 * Math.pow(1.003, i));
  const bullBars = make4hSeries(bullCloses);
  const bull = classifyBtcMacroRegime(bullBars);
  assert.equal(bull.regime, 'bull_trend');
  assert.equal(bull.trendDirection, 'up');
  assert.ok(bull.ema20 > bull.ema50);
  assert.ok(bull.close > bull.ema20);
  assert.ok(bull.efficiencyRatio >= 0.8);
  assert.equal(bull.riskMultiplierFor('long'), 1.0);
  assert.equal(bull.riskMultiplierFor('short'), 0.5);
  assert.match(bull.summary, /bull_trend/);
  assert.match(bull.summary, /逆空默认风控硬拦截/);

  // 2) 稳健空头趋势（60 根 4h 持续走低）
  const bearCloses = Array.from({ length: 60 }, (_, i) => 75_000 * Math.pow(0.997, i));
  const bearBars = make4hSeries(bearCloses);
  const bear = classifyBtcMacroRegime(bearBars);
  assert.equal(bear.regime, 'bear_trend');
  assert.equal(bear.trendDirection, 'down');
  assert.ok(bear.ema20 < bear.ema50);
  assert.ok(bear.close < bear.ema20);
  assert.ok(bear.efficiencyRatio >= 0.8);
  assert.equal(bear.riskMultiplierFor('short'), 1.0);
  assert.equal(bear.riskMultiplierFor('long'), 0.5);
  assert.match(bear.summary, /bear_trend/);
  assert.match(bear.summary, /逆多默认风控硬拦截/);

  // 3) 区间拉锯震荡（来回锯齿，低效率比 ER）
  const chopCloses = Array.from({ length: 60 }, (_, i) => 68_000 * (1 + (i % 2 === 0 ? 0.012 : -0.012)));
  const chopBars = make4hSeries(chopCloses);
  const chop = classifyBtcMacroRegime(chopBars);
  assert.equal(chop.regime, 'range_chop');
  assert.equal(chop.trendDirection, 'flat');
  assert.ok(chop.efficiencyRatio < 0.25);
  assert.equal(chop.riskMultiplierFor('long'), 1.0);
  assert.equal(chop.riskMultiplierFor('short'), 1.0);
  assert.match(chop.summary, /range_chop/);

  // 4) 零前视验证：最后一根未收盘 K 线暴跌 -15% 时，传入 nowMs < lastBar.closeTime 必须忽略未收盘 K 线
  const withLiveDump = [...bullBars];
  const lastClosed = withLiveDump[withLiveDump.length - 1]!;
  withLiveDump.push({
    ...lastClosed,
    openTime: lastClosed.closeTime + 1,
    closeTime: lastClosed.closeTime + 4 * 3600_000,
    open: lastClosed.close,
    high: lastClosed.close,
    low: lastClosed.close * 0.84,
    close: lastClosed.close * 0.85,
  });
  const strictClosed = classifyBtcMacroRegime(withLiveDump, { nowMs: lastClosed.closeTime });
  assert.equal(strictClosed.regime, 'bull_trend', '未收盘暴跌 K 线绝不能泄露进当前 Regime 判定');
  assert.equal(strictClosed.close, bull.close);

  // 5) 样本不足（< 50 根 4h）安全降级为 range_chop 且乘数 1.0
  const shortRes = classifyBtcMacroRegime(bullBars.slice(0, 25));
  assert.equal(shortRes.regime, 'range_chop');
  assert.equal(shortRes.riskMultiplierFor('long'), 1.0);
  assert.equal(shortRes.riskMultiplierFor('short'), 1.0);
});

test('★ V3 classifyMarketRegimeV2：精准区分 trend_bull / trend_bear / range_active / dead_chop，广度背离降级与零前视', () => {
  const bullCloses = Array.from({ length: 60 }, (_, i) => 60_000 * Math.pow(1.003, i));
  const bullBars = make4hSeries(bullCloses);
  const bearCloses = Array.from({ length: 60 }, (_, i) => 75_000 * Math.pow(0.997, i));
  const bearBars = make4hSeries(bearCloses);
  const chopCloses = Array.from({ length: 60 }, (_, i) => 68_000 * (1 + (i % 2 === 0 ? 0.012 : -0.012)));
  const chopBars = make4hSeries(chopCloses);
  const flatCloses = Array.from({ length: 60 }, (_, i) => 68_000 * (1 + (i % 2 === 0 ? 0.001 : -0.001)));
  const flatBars = make4hSeries(flatCloses, 0.002);

  // 1) 顺畅趋势多头（含广度确认）
  const tb = classifyMarketRegimeV2({
    btcKlines4h: bullBars,
    universeBreadth4hUpRatio: 0.68,
    universeMedianAtr15mPct: 1.2,
  });
  assert.equal(tb.regime, 'trend_bull');
  assert.equal(tb.trendWeight, 1.0);
  assert.equal(tb.sweepWeight, 0);
  assert.equal(tb.riskScale, 1.0);
  assert.equal(tb.btcMacro.regime, 'bull_trend');
  assert.match(tb.summary, /trend_bull/);

  // 2) BTC 独涨但全市场广度严重背离走弱 → 降级为 range_active
  const tbDiv = classifyMarketRegimeV2({
    btcKlines4h: bullBars,
    universeBreadth4hUpRatio: 0.3,
    universeMedianAtr15mPct: 1.1,
  });
  assert.equal(tbDiv.regime, 'range_active');
  assert.ok(tbDiv.sweepWeight > 0);
  assert.equal(tbDiv.riskScale, 0.75);

  // 3) 趋势空头
  const tbear = classifyMarketRegimeV2({
    btcKlines4h: bearBars,
    universeBreadth4hUpRatio: 0.25,
    universeMedianAtr15mPct: 1.4,
  });
  assert.equal(tbear.regime, 'trend_bear');
  assert.equal(tbear.trendWeight, 1.0);
  assert.equal(tbear.sweepWeight, 0);
  assert.equal(tbear.riskScale, 1.0);

  // 4) 活跃震荡
  const rangeActive = classifyMarketRegimeV2({
    btcKlines4h: chopBars,
    universeBreadth4hUpRatio: 0.5,
    universeMedianAtr15mPct: 1.1,
  });
  assert.equal(rangeActive.regime, 'range_active');
  assert.equal(rangeActive.sweepWeight, 1.0);
  assert.ok(rangeActive.trendWeight > 0 && rangeActive.trendWeight < 1);

  // 5) 死水横盘（低 ATR 中位数 + 低 ER）
  const deadChop = classifyMarketRegimeV2({
    btcKlines4h: chopBars,
    universeBreadth4hUpRatio: 0.5,
    universeMedianAtr15mPct: 0.32,
  });
  assert.equal(deadChop.regime, 'dead_chop');
  assert.equal(deadChop.trendWeight, 0);
  assert.equal(deadChop.sweepWeight, 0);
  assert.equal(deadChop.riskScale, 0.3);

  // 无可选广度/ATR 时靠自身低波 BTC K 线也可识别死水横盘
  const deadChopNoExtras = classifyMarketRegimeV2({ btcKlines4h: flatBars });
  assert.equal(deadChopNoExtras.regime, 'dead_chop');

  // 6) 零前视：过滤未收盘暴跌 K 线
  const lastClosed = bullBars[bullBars.length - 1]!;
  const withLiveDump = [
    ...bullBars,
    {
      ...lastClosed,
      openTime: lastClosed.closeTime + 1,
      closeTime: lastClosed.closeTime + 4 * 3600_000,
      open: lastClosed.close,
      high: lastClosed.close,
      low: lastClosed.close * 0.8,
      close: lastClosed.close * 0.82,
    },
  ];
  const strict = classifyMarketRegimeV2({
    btcKlines4h: withLiveDump,
    universeBreadth4hUpRatio: 0.65,
    nowMs: lastClosed.closeTime,
  });
  assert.equal(strict.regime, 'trend_bull');
  assert.equal(strict.btcMacro.close, tb.btcMacro.close);
});
