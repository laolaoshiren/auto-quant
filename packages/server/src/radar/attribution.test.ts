import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultStrategyConfig } from '@aq/shared';

import { closeDb, getDb, initDb } from '../db/index.js';
import { aiModels, strategies, traders } from '../store/repositories.js';
import { AI500_DEFAULTS, DEFAULT_AI500_WEIGHTS, type Ai500DimensionScores } from './ai500.js';
import {
  computeAi500Attribution,
  managedAttributionStore,
  MIN_CALIBRATION_SAMPLES,
  type AttributionSample,
} from './attribution.js';

function makeSample(
  idx: number,
  tier: 'strong' | 'watch',
  netPnl: number,
  realizedR: number,
  dims: Ai500DimensionScores,
): AttributionSample {
  return {
    tradeId: idx + 1,
    symbol: `SYM${idx}USDT`,
    side: 'long',
    entryScore: tier === 'strong' ? 80 : 69,
    entryTier: tier,
    dimensions: dims,
    netPnl,
    realizedR,
    closeReason: netPnl > 0 ? 'take_profit' : 'stop_loss',
    closedAt: '2026-11-29T08:00:00Z',
  };
}

test('★ 归因防负反馈螺旋：样本不足 50 笔时 applied=false，权重与红线完全不动', () => {
  assert.equal(MIN_CALIBRATION_SAMPLES, 50);

  const samples49 = Array.from({ length: 49 }, (_, i) =>
    makeSample(
      i,
      i < 25 ? 'strong' : 'watch',
      i < 25 ? -5 : 10,
      i < 25 ? -1.0 : 1.8,
      { trend: 15, breakout: 15, oiFlow: 14, takerFlow: 12, funding: 10, alphaPosition: 14 },
    ),
  );

  const report = computeAi500Attribution(samples49);
  assert.equal(report.applied, false, '49 笔样本不足 50 笔，绝不可自动改阈值或权重');
  assert.equal(report.sampleSize, 49);
  assert.equal(report.minSamplesRequired, 50);
  assert.deepEqual(report.weights, DEFAULT_AI500_WEIGHTS);
  assert.equal(report.strongThreshold, AI500_DEFAULTS.strongThreshold);
  assert.equal(report.watchThreshold, AI500_DEFAULTS.watchThreshold);
});

test('★ 归因防负反馈螺旋：≥50 笔但 strong 跑输 watch（单调性倒挂）时，彻底禁止反向抬高 strongThreshold', () => {
  const invertedSamples: AttributionSample[] = [];
  // 28 笔 strong 亏损（avgR = -0.8），28 笔 watch 盈利（avgR = +1.4）→ 明显倒挂
  for (let i = 0; i < 56; i += 1) {
    const isStrong = i < 28;
    invertedSamples.push(
      makeSample(
        i,
        isStrong ? 'strong' : 'watch',
        isStrong ? -8 : 14,
        isStrong ? -0.8 : 1.4,
        {
          trend: isStrong ? 17 : 12,
          breakout: isStrong ? 17 : 11,
          oiFlow: isStrong ? 10 : 16,
          takerFlow: isStrong ? 9 : 13,
          funding: isStrong ? 11 : 7,
          alphaPosition: isStrong ? 11 : 16,
        },
      ),
    );
  }

  const report = computeAi500Attribution(invertedSamples);
  assert.equal(report.applied, true);
  assert.equal(report.sampleSize, 56);
  assert.equal(
    report.strongThreshold,
    AI500_DEFAULTS.strongThreshold,
    `strong(avgR=-0.8) 跑输 watch(avgR=+1.4) 时严禁抬高 strongThreshold，实际 ${report.strongThreshold}`,
  );
  assert.equal(
    report.watchThreshold,
    AI500_DEFAULTS.watchThreshold,
    `单调性倒挂时 watchThreshold 也应保持默认，实际 ${report.watchThreshold}`,
  );
  assert.match(report.reason, /单调性倒挂|冻结红线/);
});

test('★ 归因正向单调验证：≥50 笔且 strong.avgR > watch.avgR 时允许有界校准权重与红线', () => {
  const monotonicSamples: AttributionSample[] = [];
  // 30 笔 strong 大赚（avgR = +1.8，胜率 80%），25 笔 watch 小亏（avgR = -0.5）
  for (let i = 0; i < 55; i += 1) {
    const isStrong = i < 30;
    const isWin = isStrong ? i % 5 !== 0 : i % 4 === 0;
    monotonicSamples.push(
      makeSample(
        i,
        isStrong ? 'strong' : 'watch',
        isWin ? 18 : -6,
        isWin ? 2.2 : -1.0,
        {
          trend: isWin ? 16 : 11,
          breakout: isWin ? 16 : 12,
          oiFlow: isWin ? 17 : 4,
          takerFlow: isWin ? 14 : 5,
          funding: isWin ? 5 : 12,
          alphaPosition: isWin ? 16 : 7,
        },
      ),
    );
  }

  const report = computeAi500Attribution(monotonicSamples);
  assert.equal(report.applied, true);
  const weightSum = Object.values(report.weights).reduce((a, b) => a + b, 0);
  assert.equal(weightSum, 100);
  assert.ok(report.weights.oiFlow > DEFAULT_AI500_WEIGHTS.oiFlow, '高正相关 oiFlow 权重应上调');
  assert.ok(report.weights.funding < DEFAULT_AI500_WEIGHTS.funding, '负相关 funding 权重应下调');
  // watch 负期望 → watchThreshold 上调；strong 强正期望 → strongThreshold 微调且保留 ≥8 梯度
  assert.ok(report.watchThreshold > AI500_DEFAULTS.watchThreshold);
  assert.ok(report.strongThreshold - report.watchThreshold >= 8);
});

test('★ SQLite 兼容护栏：getActiveOptions 自动拦截历史小样本(<50)已落盘的旧校准行', () => {
  initDb(':memory:');
  try {
    const model = aiModels.create({
      provider: 'custom',
      label: 'Attr Guard Model',
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKeyEnc: 'enc',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const strat = strategies.create({
      name: 'Attr Guard Strat',
      description: 'test',
      config: defaultStrategyConfig(),
      presetId: null,
      isDefault: false,
    });
    const trader = traders.create({
      name: 'Attr Guard Trader',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: strat.id,
      cycleIntervalMinutes: 15,
      initialEquity: 1000,
      mode: 'ai_managed',
      dryRun: true,
    });

    // 模拟升级前遗留的 18 笔小样本“负优化抬红线到 81”落库记录
    getDb().run(
      `INSERT INTO managed_radar_calibration (
         trader_id, weights_json, strong_threshold, watch_threshold,
         sample_size, applied, report_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      trader.id,
      JSON.stringify({ trend: 22, breakout: 16, oiFlow: 15, takerFlow: 15, funding: 17, alphaPosition: 15 }),
      81,
      68,
      18,
      1,
      '{}',
      new Date().toISOString(),
    );

    const active = managedAttributionStore.getActiveOptions(trader.id);
    assert.equal(active.applied, false, '历史 <50 样本的旧行必须自动失效，回归默认基线');
    assert.equal(active.strongThreshold, AI500_DEFAULTS.strongThreshold);
    assert.equal(active.watchThreshold, AI500_DEFAULTS.watchThreshold);
    assert.deepEqual(active.weights, DEFAULT_AI500_WEIGHTS);
  } finally {
    closeDb();
  }
});
