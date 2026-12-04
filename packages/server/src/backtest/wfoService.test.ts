import assert from 'node:assert/strict';
import test from 'node:test';
import type { Kline, WfoProfileResultView } from '@aq/shared';

import {
  buildBaselineWfoParams,
  buildProductionQuantReplayProfile,
  collectFalsifiedWarnings,
  evaluateWfoOverfitVerdict,
  getWfoPresetCatalog,
  WfoBacktestService,
} from './wfoService.js';

function makeSyntheticKlines(startMs: number, count: number, startPrice: number, driftPerBar: number): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  const barMs = 15 * 60_000;
  for (let i = 0; i < count; i += 1) {
    const openTime = startMs + i * barMs;
    const wave = Math.sin(i / 14) * 0.004 + Math.cos(i / 37) * 0.003;
    const open = price;
    const close = Math.max(1e-4, open * (1 + driftPerBar + wave));
    const high = Math.max(open, close) * 1.004;
    const low = Math.min(open, close) * 0.996;
    const volume = 5000 + (i % 7) * 800;
    const quoteVolume = volume * close;
    out.push({
      openTime,
      open,
      high,
      low,
      close,
      volume,
      closeTime: openTime + barMs - 1,
      quoteVolume,
      trades: 120,
      takerBuyBase: volume * 0.54,
      takerBuyQuote: quoteVolume * 0.54,
    });
    price = close;
  }
  return out;
}

function makeProfileView(overrides: Partial<WfoProfileResultView> = {}): WfoProfileResultView {
  return {
    id: 'test',
    name: '测试档',
    isBaseline: false,
    params: buildBaselineWfoParams('aggressive'),
    totalDays: 30,
    foldsCount: 3,
    positiveFolds: 3,
    compoundedReturnPct: 24.5,
    meanFoldReturnPct: 7.8,
    annualizedReturnPct: 280,
    stitchedMaxDrawdownPct: 12.0,
    worstFoldMaxDrawdownPct: 10.5,
    calmar: 2.1,
    sharpe: 2.3,
    dsr: 0.92,
    tStat: 2.4,
    totalTrades: 28,
    winRatePct: 53.5,
    profitFactor: 1.48,
    avgR: 0.42,
    totalFees: 2.1,
    totalFundingFee: 0.15,
    liquidationCount: 0,
    closeReasonCounts: { take_profit: 6, trailing_stop: 9, stop_loss: 13 },
    folds: [],
    equityCurve: [],
    recentTrades: [],
    ...overrides,
  };
}

test('★★★ buildBaselineWfoParams 与 ADR-0006 生产纯量化基线 1:1 对齐，且证伪区检测有效', () => {
  const catalog = getWfoPresetCatalog();
  assert.equal(catalog.universes.length, 3);
  assert.equal(catalog.baselines.aggressive.maxPositions, 2);
  assert.equal(catalog.baselines.aggressive.stopLossAtrMultiple, 2.2);
  assert.equal(catalog.baselines.aggressive.takeProfitRMultiple, 4.5);
  assert.equal(catalog.baselines.aggressive.timeStopHours, 24);
  assert.equal(catalog.baselines.aggressive.enableDynamicDrawdownThrottle, true);

  const replayCfg = buildProductionQuantReplayProfile({
    id: 'base',
    name: '基线',
    baseProfile: 'aggressive',
    initialEquity: 100,
    params: catalog.baselines.aggressive,
  });
  assert.equal(replayCfg.requireMinScoreEvenIfQualified, false);
  assert.equal(replayCfg.makerTakeProfit, true);
  assert.equal(replayCfg.simulateLiquidation, true);
  assert.equal(replayCfg.minLiqToSlMultiple, 2.5);
  assert.equal(replayCfg.entryMode, 'market');

  // 基线本身不应触发任何证伪警示
  assert.deepEqual(collectFalsifiedWarnings(catalog.baselines.aggressive), []);

  // 踩中 ADR-0006 证伪区应逐条报警
  const badWarnings = collectFalsifiedWarnings({
    ...catalog.baselines.aggressive,
    maxPositions: 4,
    stopLossAtrMultiple: 1.5,
    takeProfitRMultiple: 2.8,
    enableDynamicDrawdownThrottle: false,
    timeStopHours: 8,
  });
  assert.equal(badWarnings.length, 5);
});

test('★★★ evaluateWfoOverfitVerdict 准确区分 passed / caution / rejected', () => {
  const base = makeProfileView({ id: 'base', isBaseline: true, compoundedReturnPct: 18, profitFactor: 1.32, calmar: 1.6 });
  const strongVar = makeProfileView({ id: 'var', isBaseline: false, compoundedReturnPct: 26, profitFactor: 1.48, calmar: 2.1, positiveFolds: 3 });
  assert.equal(
    evaluateWfoOverfitVerdict({ compareMode: 'baseline_vs_variant', profiles: [base, strongVar] }).level,
    'passed',
  );

  const losingVar = makeProfileView({ id: 'var', isBaseline: false, compoundedReturnPct: -5, profitFactor: 0.88, positiveFolds: 1 });
  assert.equal(
    evaluateWfoOverfitVerdict({ compareMode: 'baseline_vs_variant', profiles: [base, losingVar] }).level,
    'rejected',
  );

  const liqVar = makeProfileView({ id: 'var', isBaseline: false, liquidationCount: 1 });
  assert.equal(
    evaluateWfoOverfitVerdict({ compareMode: 'baseline_vs_variant', profiles: [base, liqVar] }).level,
    'rejected',
  );

  const lowSampleVar = makeProfileView({ id: 'var', isBaseline: false, totalTrades: 6 });
  const lowVerdict = evaluateWfoOverfitVerdict({ compareMode: 'baseline_vs_variant', profiles: [base, lowSampleVar] });
  assert.equal(lowVerdict.level, 'caution');
  assert.ok(lowVerdict.warnings.some((w) => w.includes('统计显著性不足')));
});

test('★★★ WfoBacktestService 端到端异步执行多折 WFO + 单任务互斥 409 防过载', async () => {
  const startMs = Date.parse('2026-10-01T00:00:00Z');
  const bars = 600;
  let releaseGate: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const svc = new WfoBacktestService(
    () => null,
    async (_symbols, _days, onProgress) => {
      await gate;
      onProgress(2, 2, 'SOLUSDT');
      return {
        dataset: {
          label: 'synthetic-test',
          symbols: [
            { symbol: 'BTCUSDT', klines15m: makeSyntheticKlines(startMs, bars, 60000, 0.0003) },
            { symbol: 'SOLUSDT', klines15m: makeSyntheticKlines(startMs, bars, 150, 0.0006) },
          ],
        },
        skippedSymbols: [],
        cacheHitRatio: 100,
      };
    },
  );

  const job = svc.startJob({
    compareMode: 'baseline_vs_variant',
    baseProfile: 'aggressive',
    universePreset: 'core_majors',
    days: 14,
    folds: 2,
    initialEquity: 100,
    variant: { takeProfitRMultiple: 5.0 },
  });

  assert.equal(svc.isRunning(), true);
  assert.throws(
    () =>
      svc.startJob({
        compareMode: 'baseline_vs_variant',
        baseProfile: 'aggressive',
        universePreset: 'core_majors',
        days: 14,
        folds: 2,
        initialEquity: 100,
      }),
    (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
  );

  releaseGate!();
  // 等待后台微任务完成
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const snap = svc.getJob(job.id);
    if (snap && (snap.status === 'done' || snap.status === 'failed')) break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const final = svc.getJob(job.id);
  assert.ok(final);
  assert.equal(final.status, 'done', `job failed: ${final.error}`);
  assert.equal(svc.isRunning(), false);
  assert.ok(final.result);
  assert.equal(final.result.profiles.length, 2);
  assert.equal(final.result.profiles[0]!.isBaseline, true);
  assert.equal(final.result.profiles[1]!.params.takeProfitRMultiple, 5.0);
  assert.equal(final.result.profiles[0]!.folds.length, 2);
  assert.ok(['passed', 'caution', 'rejected'].includes(final.result.verdict.level));
});
