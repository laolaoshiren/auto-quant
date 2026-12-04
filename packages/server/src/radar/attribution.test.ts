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
import { evaluateAi500ForwardRankIc, type ForwardSnapshotRow } from './rankIc.js';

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

test('★ 归因死区修复：51 笔实盘温和相关性（alphaPosition r≈+0.13 / takerFlow r≈-0.11）不再全部四舍五入回 delta=0', () => {
  // 构造贴近 51 笔真实成交统计分布的样本：
  // alphaPosition 温和正相关（高半区正期望，低半区负期望）；takerFlow / funding 温和负相关
  const liveLikeSamples: AttributionSample[] = [];
  for (let i = 0; i < 51; i += 1) {
    const highAlpha = i % 2 === 0;
    const isWin = highAlpha ? i % 5 !== 0 : i % 3 === 0;
    const realizedR = isWin ? 1.15 : -0.95;
    liveLikeSamples.push(
      makeSample(
        i,
        i < 26 ? 'strong' : 'watch',
        isWin ? 11.5 : -9.5,
        realizedR,
        {
          trend: 17, // 饱和因子
          breakout: 14 + (i % 3),
          oiFlow: 12 + (i % 4),
          takerFlow: isWin ? 10 : 12, // 温和负相关
          funding: isWin ? 8.5 : 10, // 高半区胜率显著低于低半区
          alphaPosition: highAlpha ? 15 : 11, // 温和正相关核心因子
        },
      ),
    );
  }

  const report = computeAi500Attribution(liveLikeSamples);
  assert.equal(report.applied, true);
  assert.equal(report.sampleSize, 51);
  const sum = Object.values(report.weights).reduce((a, b) => a + b, 0);
  assert.equal(sum, 100);
  for (const w of Object.values(report.weights)) {
    assert.ok(w >= 8 && w <= 30);
  }
  const anyMoved = report.dimensions.some((d) => d.deltaWeight !== 0);
  assert.equal(anyMoved, true, '温和有效相关性不应全部四舍五入回 deltaWeight=0 空转');
  assert.ok(
    report.weights.alphaPosition > DEFAULT_AI500_WEIGHTS.alphaPosition,
    `温和正相关的 alphaPosition 应获得正向权重上调，实际 ${report.weights.alphaPosition}`,
  );
  assert.ok(
    report.weights.takerFlow < DEFAULT_AI500_WEIGHTS.takerFlow ||
      report.weights.funding < DEFAULT_AI500_WEIGHTS.funding,
    '负相关因子权重应下调',
  );
});

test('★ 归因可选合入全市场前瞻 Rank-IC 信号：消除截断样本偏差并严守 [8, 30] 与总和 100', () => {
  // 成交样本本身完全中性无相关性，靠前瞻全市场 Rank-IC 报告注入去偏信号
  const flatTrades: AttributionSample[] = Array.from({ length: 52 }, (_, i) => {
    const isWin = i % 2 === 0;
    return makeSample(i, i < 26 ? 'strong' : 'watch', isWin ? 10 : -10, isWin ? 1.0 : -1.0, {
      trend: 15,
      breakout: 15,
      oiFlow: 14,
      takerFlow: 11,
      funding: 9,
      alphaPosition: 14,
    });
  });

  const forwardRows: ForwardSnapshotRow[] = [];
  for (let c = 0; c < 6; c += 1) {
    for (let i = 0; i < 8; i += 1) {
      forwardRows.push({
        cycleKey: `fwd-${c}`,
        symbol: `F${i}USDT`,
        bias: 'long',
        score: 55 + i * 4,
        dimensions: {
          trend: 17 - i, // 前瞻强负 IC
          breakout: 12,
          oiFlow: 10 + i * 0.8, // 前瞻正 IC
          takerFlow: 10,
          funding: 11 - i * 0.6, // 前瞻负 IC
          alphaPosition: 6 + i * 1.6, // 前瞻强正 IC
        },
        atr15mPct: 1.0,
        forwardReturn4hPct: (i - 3.5) * 1.2,
        forwardReturn12hPct: (i - 3.5) * 1.8,
      });
    }
  }
  const forwardReport = evaluateAi500ForwardRankIc(forwardRows);

  const reportWithoutIc = computeAi500Attribution(flatTrades);
  assert.equal(reportWithoutIc.forwardRankIcApplied, false);
  assert.deepEqual(reportWithoutIc.weights, DEFAULT_AI500_WEIGHTS);

  const reportWithIc = computeAi500Attribution(flatTrades, { forwardRankIc: forwardReport });
  assert.equal(reportWithIc.forwardRankIcApplied, true);
  assert.equal(Object.values(reportWithIc.weights).reduce((a, b) => a + b, 0), 100);
  for (const w of Object.values(reportWithIc.weights)) {
    assert.ok(w >= 8 && w <= 30);
  }
  assert.ok(
    reportWithIc.weights.alphaPosition > DEFAULT_AI500_WEIGHTS.alphaPosition,
    `融合前瞻正 IC 后 alphaPosition 权重应上调，实际 ${reportWithIc.weights.alphaPosition}`,
  );
  assert.ok(
    reportWithIc.weights.trend < DEFAULT_AI500_WEIGHTS.trend,
    `融合前瞻负 IC 后 trend 权重应下调，实际 ${reportWithIc.weights.trend}`,
  );
  assert.ok(
    reportWithIc.dimensions.every((d) => typeof d.rankIc === 'number'),
    '融合前瞻 Rank-IC 后各维度应附带 rankIc 字段',
  );
});

test('★★★ #153 P1 #6 & P2 #10：缺失 realized_r 不按 0 污染相关/平均 R，且单侧全胜/全败空桶不再凭 mean([])=0 伪造 edgePct', () => {
  // 1) 全部为盈利单（lossXs 为空）时，特征差异仅反映固定权重分布，不得因 mean([])=0 给出巨大正 edgePct 偏移权重
  const allWins: AttributionSample[] = Array.from({ length: 50 }, (_, i) => ({
    tradeId: i + 1,
    symbol: `W${i}USDT`,
    side: 'long',
    entryScore: 80,
    entryTier: 'strong',
    dimensions: {
      trend: 16,
      breakout: 16,
      oiFlow: 13,
      takerFlow: 13,
      funding: 10,
      alphaPosition: 15,
    },
    netPnl: 10,
    realizedR: 1.5,
    closeReason: 'take_profit',
    closedAt: '2026-12-01T08:00:00Z',
  }));
  const allWinReport = computeAi500Attribution(allWins);
  for (const row of allWinReport.dimensions) {
    assert.equal(row.edgePct, 0, `${row.key}: lossXs 为空桶时 edgePct 必须为 0`);
  }
  assert.deepEqual(allWinReport.weights, DEFAULT_AI500_WEIGHTS, '全胜零分化样本不得扭曲默认权重');

  // 2) 缺失 realized_r 的样本在数据库中保留为 NULL，不按 0 污染 tiers.avgR 与 pearson
  initDb(':memory:');
  try {
    const model = aiModels.create({
      label: 'attr-null-r',
      provider: 'openai',
      model: 'm',
      baseUrl: 'https://example.invalid/v1',
      apiKeyEnc: 'enc',
      temperature: 0.2,
      maxTokens: 2048,
      timeoutSeconds: 30,
      maxRetries: 0,
    });
    const strat = strategies.create({
      name: 'attr-null-r-strat',
      description: 'test',
      config: defaultStrategyConfig(),
      presetId: null,
      isDefault: false,
    });
    const trader = traders.create({
      name: 'attr-null-r-trader',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: strat.id,
      cycleIntervalMinutes: 15,
      initialEquity: 1000,
      mode: 'ai_managed',
      dryRun: true,
    });
    const dimsJson = JSON.stringify({
      trend: 15,
      breakout: 15,
      oiFlow: 13,
      takerFlow: 13,
      funding: 10,
      alphaPosition: 14,
    });
    const nowIso = new Date().toISOString();
    const insertRow = (sym: string, realizedR: number | null) =>
      getDb().run(
        `INSERT INTO managed_theses (
           trader_id, symbol, side, entry_price, initial_stop_loss,
           entry_radar_score, entry_tier, entry_dimensions_json,
           status, realized_net_pnl, realized_r, close_reason,
           created_at, updated_at
         ) VALUES (?, ?, 'long', 100, 98, 80, 'strong', ?, 'closed', 10, ?, 'take_profit', ?, ?)`,
        trader.id,
        sym,
        dimsJson,
        realizedR,
        nowIso,
        nowIso,
      );

    // 插入 1 条真实 realized_r = 2.0 与 4 条缺失 realized_r = NULL：若按 0 补齐均值会跌成 0.4，正确应为 2.0
    insertRow('REALUSDT', 2.0);
    for (let i = 0; i < 4; i += 1) {
      insertRow(`NULL${i}USDT`, null);
    }

    const rep = managedAttributionStore.recompute(trader.id);
    const strongBucket = rep.tiers.find((t) => t.tier === 'strong');
    assert.equal(strongBucket?.avgR, 2.0, '缺失 realized_r 不得按 0 计入 avgR 分母稀释真均值');
  } finally {
    closeDb();
  }
});
