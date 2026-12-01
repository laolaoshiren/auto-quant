/**
 * AI500 全市场无偏前瞻 Rank-IC 评估引擎单元测试（`packages/server/src/radar/rankIc.test.ts`）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_AI500_WEIGHTS, type Ai500Archetype, type Ai500BtcRegime } from './ai500.js';
import {
  evaluateAi500ForwardRankIc,
  recommendWeightsFromRankIc,
  spearmanRankCorrelation,
  type ForwardSnapshotRow,
} from './rankIc.js';

test('★ spearmanRankCorrelation：精确处理严格单调、反向、并列平均秩、常数序列与不足 3 样本', () => {
  assert.ok(Math.abs(spearmanRankCorrelation([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) - 1) < 1e-9);
  assert.ok(Math.abs(spearmanRankCorrelation([1, 2, 3, 4, 5], [50, 40, 30, 20, 10]) + 1) < 1e-9);
  // 含并列值（midranks）仍保持正相关且不产生 NaN
  const tied = spearmanRankCorrelation([10, 20, 20, 30, 40], [1, 2, 3, 4, 5]);
  assert.ok(tied > 0.95 && tied <= 1);
  // 常数序列 / 样本不足安全返回 0
  assert.equal(spearmanRankCorrelation([5, 5, 5, 5], [1, 2, 3, 4]), 0);
  assert.equal(spearmanRankCorrelation([1, 2], [3, 4]), 0);
  // NaN 自动过滤
  const withNaN = spearmanRankCorrelation([1, Number.NaN, 2, 3, 4], [10, 99, 20, 30, 40]);
  assert.ok(Math.abs(withNaN - 1) < 1e-9);
});

test('★ evaluateAi500ForwardRankIc：全市场多截面 4h/12h 风险调整收益 Rank-IC、原型表现拆解与 Regime 分层', () => {
  const snapshots: ForwardSnapshotRow[] = [];
  const regimes: Ai500BtcRegime[] = ['bull_trend', 'bear_trend', 'range_chop'];
  const archetypes: Ai500Archetype[] = ['ignition', 'pullback', 'squeeze', 'compression', 'none'];

  // 构造 9 个全市场截面（每截面 10 个标的，3 种 Regime 各 3 个截面）：
  // - alphaPosition 与未来风险调整顺向收益强正相关
  // - funding 与未来收益负相关（模拟旧模型负费率过拟合）
  // - pullback / ignition 期望收益高，none 期望收益差
  for (let c = 0; c < 9; c += 1) {
    const regime = regimes[c % 3]!;
    const cycleKey = `cycle-${c + 1}`;
    for (let i = 0; i < 10; i += 1) {
      const rank = i; // 0..9，越大越优质
      const archetype = archetypes[(i + c) % archetypes.length]!;
      const atr15mPct = i === 0 ? 0.1 : 0.8 + (i % 4) * 0.3; // 验证 atr < 0.25 地板钳制
      const isShort = i % 2 === 1;
      const noise = ((c * 7 + i * 3) % 5 - 2) * 0.15;
      // 顺向收益：随 rank 单调递增，pullback 与 ignition 额外正边际
      const archBoost =
        archetype === 'pullback'
          ? 1.5
          : archetype === 'ignition'
            ? 1.2
            : archetype === 'none'
              ? -1.5
              : 0.4;
      const riskAdj4hTarget = (rank - 4.5) * 0.6 + archBoost * 0.6 + noise;
      const effAtr = Math.max(atr15mPct, 0.25);
      const ret4h = riskAdj4hTarget * effAtr;
      const ret12h = (riskAdj4hTarget * 1.35 + (regime === 'range_chop' ? 0.2 : 0)) * effAtr;

      // 在 bull_trend 下 breakout 正相关，在 range_chop 下 breakout 略负相关，验证 Regime 分层准确识别
      const breakoutScore =
        regime === 'bull_trend' ? 6 + rank * 1.2 : regime === 'range_chop' ? 17 - rank * 1.1 : 11 + (rank % 3);

      snapshots.push({
        cycleKey,
        timestampMs: 1_700_000_000_000 + c * 4 * 3600_000,
        symbol: `SYM${i}USDT`,
        bias: isShort ? 'short' : 'long',
        score: 52 + rank * 4,
        dimensions: {
          trend: 16 - (rank % 3) * 0.5, // 近饱和低区分度
          breakout: breakoutScore,
          oiFlow: 8 + rank * 0.8,
          takerFlow: 8 + (rank % 5),
          funding: 12 - rank * 0.9, // 负相关因子
          alphaPosition: 4 + rank * 1.5, // 强正相关核心因子
        },
        archetype,
        archetypeScore: archetype === 'none' ? 0 : 72 + (i % 4) * 4,
        btcRegime: regime,
        atr15mPct,
        // 交替用 forwardReturn4hPct 和 rawReturn4hPct 测试自动按 bias 对齐
        ...(i % 3 === 0
          ? {
              rawReturn4hPct: isShort ? -ret4h : ret4h,
              rawReturn12hPct: isShort ? -ret12h : ret12h,
            }
          : {
              forwardReturn4hPct: ret4h,
              forwardReturn12hPct: ret12h,
            }),
        mfePct: Math.max(0.2, ret4h + 1.8),
        maePct: Math.max(0.2, 1.5 - ret4h * 0.2),
      });
    }
  }

  // 额外注入一个 neutral 标的与一个仅 2 个标的的残缺截面，验证会被正确忽略
  snapshots.push({
    cycleKey: 'cycle-tiny',
    symbol: 'NEUTUSDT',
    bias: 'neutral',
    score: 50,
    dimensions: { trend: 0, breakout: 0, oiFlow: 9, takerFlow: 7.5, funding: 8.5, alphaPosition: 9.5 },
    atr15mPct: 1.0,
    forwardReturn4hPct: 5,
    forwardReturn12hPct: 5,
  });

  const report = evaluateAi500ForwardRankIc(snapshots);
  assert.equal(report.totalSnapshots, 90, '默认应跳过 neutral 快照');
  assert.equal(report.validCycles4h, 9);
  assert.equal(report.validCycles12h, 9);

  // 综合分与核心正/负因子 Rank-IC 验证
  assert.ok(report.scoreIc.meanIc > 0.5, `综合分前瞻 Rank-IC 应显著为正，实际 ${report.scoreIc.meanIc}`);
  assert.ok(report.scoreIc.icir > 1.0, `综合分 ICIR 应显著为正，实际 ${report.scoreIc.icir}`);
  assert.equal(report.scoreIc.positiveRatePct, 100);

  const alphaReport = report.factors.find((f) => f.key === 'alphaPosition')!;
  const fundingReport = report.factors.find((f) => f.key === 'funding')!;
  assert.ok(alphaReport.meanIc > 0.6, `alphaPosition 前瞻 IC 应强正，实际 ${alphaReport.meanIc}`);
  assert.ok(fundingReport.meanIc < -0.6, `funding 前瞻 IC 应强负，实际 ${fundingReport.meanIc}`);
  assert.ok(alphaReport.horizon4h.cycles === 9 && alphaReport.horizon12h.cycles === 9);

  // 原型轨道拆解验证
  assert.equal(report.archetypes.length, 5);
  const pbArch = report.archetypes.find((a) => a.archetype === 'pullback')!;
  const noneArch = report.archetypes.find((a) => a.archetype === 'none')!;
  assert.equal(pbArch.count, 18);
  assert.ok(pbArch.avgRiskAdjReturn4h > noneArch.avgRiskAdjReturn4h);
  assert.ok(pbArch.avgMfePct !== null && pbArch.avgMaePct !== null);

  // Regime 分层验证：breakout 在 bull_trend 为正 IC，在 range_chop 为负 IC
  assert.equal(report.regimes.length, 3);
  const bullRegime = report.regimes.find((r) => r.regime === 'bull_trend')!;
  const chopRegime = report.regimes.find((r) => r.regime === 'range_chop')!;
  const bullBreakoutIc = bullRegime.factors.find((f) => f.key === 'breakout')!.meanIc;
  const chopBreakoutIc = chopRegime.factors.find((f) => f.key === 'breakout')!.meanIc;
  assert.ok(bullBreakoutIc > 0.5, `牛市 breakout 应为正 IC，实际 ${bullBreakoutIc}`);
  assert.ok(chopBreakoutIc < -0.5, `震荡市 breakout 追高应为负 IC，实际 ${chopBreakoutIc}`);

  // 基于去偏 Rank-IC 推荐有界权重
  const rec = recommendWeightsFromRankIc(report, DEFAULT_AI500_WEIGHTS);
  assert.equal(rec.applied, true);
  const sum = Object.values(rec.weights).reduce((a, b) => a + b, 0);
  assert.equal(sum, 100, '推荐权重总和必须恒等于 100');
  for (const w of Object.values(rec.weights)) {
    assert.ok(w >= 8 && w <= 30, `权重必须在安全区间 [8, 30]，实际 ${w}`);
  }
  assert.ok(
    rec.weights.alphaPosition > DEFAULT_AI500_WEIGHTS.alphaPosition,
    `正 IC 因子 alphaPosition 应上调（实际 ${rec.weights.alphaPosition}）`,
  );
  assert.ok(
    rec.weights.funding < DEFAULT_AI500_WEIGHTS.funding,
    `负 IC 因子 funding 应下调（实际 ${rec.weights.funding}）`,
  );

  // 截面数不足 minCycles 时严守不改权重
  const tooFewRec = recommendWeightsFromRankIc(report, DEFAULT_AI500_WEIGHTS, { minCycles: 20 });
  assert.equal(tooFewRec.applied, false);
  assert.deepEqual(tooFewRec.weights, DEFAULT_AI500_WEIGHTS);
});
