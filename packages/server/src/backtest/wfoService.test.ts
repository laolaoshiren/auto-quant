import assert from 'node:assert/strict';
import test from 'node:test';
import { MANAGED_RISK_PROFILES, type Kline, type WfoProfileResultView } from '@aq/shared';

import {
  REALISTIC_STOP_SLIPPAGE_BPS,
  buildBaselineWfoParams,
  buildProductionQuantReplayProfile,
  collectFalsifiedWarnings,
  evaluateWfoOverfitVerdict,
  getWfoPresetCatalog,
  WfoBacktestService,
  type WfoHistoricalMarketReader,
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
  assert.equal(catalog.baselines.aggressive.stopLossAtrMultiple, 2.8);
  assert.equal(catalog.baselines.aggressive.takeProfitRMultiple, 4.5);
  assert.equal(catalog.baselines.aggressive.timeStopHours, 24);
  assert.equal(catalog.baselines.aggressive.enableDynamicDrawdownThrottle, true);

  for (const tierId of ['conservative', 'balanced', 'aggressive'] as const) {
    const tier = MANAGED_RISK_PROFILES[tierId];
    const replayCfg = buildProductionQuantReplayProfile({
      id: `base_${tierId}`,
      name: `基线_${tierId}`,
      baseProfile: tierId,
      initialEquity: 100,
      params: catalog.baselines[tierId],
    });
    assert.equal(replayCfg.maxSingleNotionalRatio, tier.maxSingleNotionalEquityRatio);
    assert.equal(replayCfg.minStopLossPct, tier.minInitialStopPct);
    assert.equal(replayCfg.maxInitialStopPct, tier.maxInitialStopPct);
    assert.equal(replayCfg.maxBreakevenPriceMovePct, tier.maxBreakevenPriceMovePct);
    assert.equal(replayCfg.freeRollBonusSlots, tier.freeRollBonusSlots);
    assert.equal(replayCfg.reentryCooldownBars, Math.round(tier.reentryCooldownMinutes / 15));
    assert.equal(replayCfg.minBreakevenBreathingAtr, tierId === 'aggressive' ? 1.0 : 1.2);
    assert.equal(replayCfg.enablePocStopGuard, true);
    assert.equal(replayCfg.sameDirectionLossCooldownStreak, 5);
    assert.equal(replayCfg.sameDirectionLossCooldownMinutes, 120);
    assert.equal(replayCfg.requireMinScoreEvenIfQualified, false);
    assert.equal(replayCfg.makerTakeProfit, true);
    assert.equal(replayCfg.simulateLiquidation, true);
    assert.equal(replayCfg.minLiqToSlMultiple, 2.5);
    assert.equal(replayCfg.entryMode, 'market');
    assert.equal('stopSlippageBps' in replayCfg, false);
    assert.equal('enableSweepReversion' in replayCfg, false);
    assert.equal('useRegimeV2' in replayCfg, false);
  }

  // 可选真实止损滑点档（20 bps）、分层冷却与 Wave 2 预留开关按需透传
  assert.equal(REALISTIC_STOP_SLIPPAGE_BPS, 20);
  const realSlipCfg = buildProductionQuantReplayProfile({
    id: 'agg_real_slip',
    name: '进取档_真实止损滑点20bps',
    baseProfile: 'aggressive',
    initialEquity: 100,
    params: catalog.baselines.aggressive,
    defense: {
      stopSlippageBps: REALISTIC_STOP_SLIPPAGE_BPS,
      profitReentryCooldownBars: 2,
      enableSweepReversion: false,
      useRegimeV2: false,
    },
  });
  assert.equal(realSlipCfg.stopSlippageBps, 20);
  assert.equal(realSlipCfg.profitReentryCooldownBars, 2);
  assert.equal(realSlipCfg.enableSweepReversion, false);
  assert.equal(realSlipCfg.useRegimeV2, false);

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

function makeRangeKlines(
  startMs: number,
  endMs: number,
  barMs: number,
  startPrice: number,
  driftPerBar: number,
  takerBuyRatio = 0.54,
): Kline[] {
  const out: Kline[] = [];
  let price = startPrice;
  const alignedStart = Math.floor(startMs / barMs) * barMs;
  for (let i = 0; ; i += 1) {
    const openTime = alignedStart + i * barMs;
    const closeTime = openTime + barMs - 1;
    if (openTime > endMs) break;
    const open = price;
    const wave = driftPerBar === 0 ? Math.sin(i / 7) * 0.002 : 0;
    const close = Math.max(1e-4, open * (1 + driftPerBar + wave));
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    const volume = 5000 + (i % 7) * 800;
    const quoteVolume = volume * close;
    out.push({
      openTime,
      open,
      high,
      low,
      close,
      volume,
      closeTime,
      quoteVolume,
      trades: 120,
      takerBuyBase: volume * takerBuyRatio,
      takerBuyQuote: quoteVolume * takerBuyRatio,
    });
    price = close;
  }
  return out;
}

async function waitForWfoJob(svc: WfoBacktestService, jobId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = svc.getJob(jobId);
    if (snap && (snap.status === 'done' || snap.status === 'failed')) return snap;
    await new Promise((r) => setTimeout(r, 20));
  }
  return svc.getJob(jobId);
}

function makeSteppedBear15mRange(startMs: number, endMs: number, startPrice: number): Kline[] {
  const out: Kline[] = [];
  const barMs = 15 * 60_000;
  const pattern = [-0.002, 0.0005, -0.0018, 0.0008, -0.0015, 0.0006, -0.001, 0.0004, -0.0095, -0.0025, -0.0015, 0.0012];
  let price = startPrice;
  const alignedStart = Math.floor(startMs / barMs) * barMs;
  for (let i = 0; ; i += 1) {
    const openTime = alignedStart + i * barMs;
    const closeTime = openTime + barMs - 1;
    if (openTime > endMs) break;
    const phase = i % pattern.length;
    const isBreakdown = phase === 8;
    const open = price;
    const close = Math.max(1, open * (1 + pattern[phase]!));
    const high = Math.max(open, close) * (1 + (isBreakdown ? 0.001 : 0.0045));
    const low = Math.min(open, close) * (1 - (isBreakdown ? 0.0012 : 0.0045));
    const quoteVolume = isBreakdown ? 3_500_000 : 1_000_000;
    const mid = (open + close) / 2;
    const volume = quoteVolume / mid;
    const takerRatio = isBreakdown ? 0.28 : phase >= 6 ? 0.38 : 0.44;
    out.push({
      openTime,
      open,
      high,
      low,
      close,
      volume,
      closeTime,
      quoteVolume,
      trades: 250,
      takerBuyBase: volume * takerRatio,
      takerBuyQuote: quoteVolume * takerRatio,
    });
    price = close;
  }
  return out;
}

test('★★★ WfoBacktestService 拉取 60 根 4h 预热 K 线消除 Fold 1 宏观盲区，并兼容空 4h 模拟 reader', async () => {
  const FIFTEEN_MIN_MS = 15 * 60_000;
  const FOUR_HOUR_MS = 4 * 3_600_000;
  const calls: Array<{ symbol: string; interval: '15m' | '4h'; startTime: number; endTime: number }> = [];

  const make15mFor = (symbol: string, startTime: number, endTime: number): Kline[] => {
    if (symbol === 'BTCUSDT') {
      return makeRangeKlines(startTime, endTime, FIFTEEN_MIN_MS, 60_000, 0.0004, 0.6);
    }
    return makeSteppedBear15mRange(startTime, endTime, 200);
  };

  const readerWith4h: WfoHistoricalMarketReader = {
    async klinesInRange(symbol, interval, startTime, endTime) {
      calls.push({ symbol, interval, startTime, endTime });
      if (interval === '4h') {
        // BTCUSDT 强单边 4h 牛市；混入 1 根重复 bar 与 1 根未收盘未来 bar（验证去重、排序与截断）
        const bars = makeRangeKlines(
          startTime,
          endTime,
          FOUR_HOUR_MS,
          symbol === 'BTCUSDT' ? 50_000 : 200,
          symbol === 'BTCUSDT' ? 0.008 : -0.006,
          symbol === 'BTCUSDT' ? 0.65 : 0.35,
        );
        const dup = bars[0] ? { ...bars[0] } : null;
        const last = bars[bars.length - 1];
        const unclosed = last
          ? {
              ...last,
              openTime: last.openTime + FOUR_HOUR_MS,
              closeTime: endTime + FOUR_HOUR_MS,
            }
          : null;
        const shuffled = [...bars].reverse();
        if (dup) shuffled.push(dup);
        if (unclosed) shuffled.push(unclosed);
        return shuffled;
      }

      return make15mFor(symbol, startTime, endTime);
    },
    async fundingRateHistory() {
      return [];
    },
  };

  const svcWith4h = new WfoBacktestService(() => readerWith4h);
  const jobWith4h = svcWith4h.startJob({
    compareMode: 'baseline_vs_variant',
    baseProfile: 'aggressive',
    universePreset: 'custom',
    customSymbols: ['BTCUSDT', 'SOLUSDT'],
    days: 7,
    folds: 2,
    initialEquity: 100,
    variant: { btcMacroRegimeMode: 'off' },
  });

  const snapWith4h = await waitForWfoJob(svcWith4h, jobWith4h.id);
  assert.ok(snapWith4h);
  assert.equal(snapWith4h.status, 'done', `WFO 含 4h 拉取任务失败: ${snapWith4h.error}`);
  assert.ok(snapWith4h.result);

  // 验证每个标的都拉取了 15m 与 4h，且 4h 起始时间严格早于 15m 起点 60 根 4h（10 天预热）
  for (const sym of ['BTCUSDT', 'SOLUSDT']) {
    const c15 = calls.find((c) => c.symbol === sym && c.interval === '15m');
    const c4h = calls.find((c) => c.symbol === sym && c.interval === '4h');
    assert.ok(c15, `${sym} 必须拉取 15m K 线`);
    assert.ok(c4h, `${sym} 必须拉取 4h 预热 K 线`);
    assert.equal(
      c15.startTime - c4h.startTime,
      60 * FOUR_HOUR_MS,
      `${sym} 4h 预热起点必须严格早于 15m 起点 60 根 4h`,
    );
  }

  // 非空断言验证：变体（btcMacroRegimeMode='off'）在 Fold 1 确实产出了逆势 SOLUSDT 空单，
  // 而有 60 根 4h BTC 牛市预热的基线（btcMacroRegimeMode='block_counter'）从 Fold 1 首根起就全数拦截！
  const baselineView = snapWith4h.result.profiles[0]!;
  const offView = snapWith4h.result.profiles[1]!;
  const offSolShorts = offView.recentTrades.filter((t) => t.symbol === 'SOLUSDT' && t.side === 'short');
  const baseSolShorts = baselineView.recentTrades.filter((t) => t.symbol === 'SOLUSDT' && t.side === 'short');
  assert.ok(
    offSolShorts.length >= 1,
    `对照变体（btcMacroRegimeMode='off'）应产出至少 1 笔 SOLUSDT 空单以非空验证拦截效果，实际=${offSolShorts.length}`,
  );
  assert.equal(
    baseSolShorts.length,
    0,
    '有 60 根 4h BTC 牛市预热时，block_counter 基线从 Fold 1 首根起就必须拦截所有逆势 SOL 空单',
  );

  // 向后兼容对照：模拟 reader 对 4h 返回空数组时，服务平稳回退至 15m 聚合而不报错
  // （且由于 120 根 15m 仅能聚出 7 根 4h < 12，Fold 1 前段处于盲区会放行至少 1 笔逆势 SOL 空单，反证 4h 预热的必要性）
  const readerEmpty4h: WfoHistoricalMarketReader = {
    async klinesInRange(symbol, interval, startTime, endTime) {
      if (interval === '4h') return [];
      return make15mFor(symbol, startTime, endTime);
    },
    async fundingRateHistory() {
      return [];
    },
  };
  const svcEmpty4h = new WfoBacktestService(() => readerEmpty4h);
  const jobEmpty4h = svcEmpty4h.startJob({
    compareMode: 'baseline_vs_variant',
    baseProfile: 'aggressive',
    universePreset: 'custom',
    customSymbols: ['BTCUSDT', 'SOLUSDT'],
    days: 7,
    folds: 2,
    initialEquity: 100,
  });
  const snapEmpty4h = await waitForWfoJob(svcEmpty4h, jobEmpty4h.id);
  assert.ok(snapEmpty4h);
  assert.equal(snapEmpty4h.status, 'done', `空 4h 兼容任务失败: ${snapEmpty4h.error}`);
  assert.ok(snapEmpty4h.result);
  const blindFold1Trades = snapEmpty4h.result.profiles[0]!.folds[0]!.totalTrades;
  assert.ok(
    blindFold1Trades >= 1,
    `无 4h 预热回退模式下 Fold 1 前段仅有 7 根派生 4h 处于盲区应漏放逆势单（实际=${blindFold1Trades}），从而反证 60 根 4h 预热生效`,
  );
});

test('★★★ WfoBacktestService 多折 WFO 执行期间逐折礼让事件循环，不冻结共享 Node 进程', async () => {
  const startMs = Date.parse('2026-10-01T00:00:00Z');
  const bars = 600;
  let runningTicks = 0;
  let stopPump = false;

  const svc = new WfoBacktestService(
    () => null,
    async (_symbols, _days, onProgress) => {
      onProgress(2, 2, 'SOLUSDT');
      return {
        dataset: {
          label: 'yield-test',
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
    folds: 3,
    initialEquity: 100,
  });

  const pump = () => {
    if (stopPump) return;
    const snap = svc.getJob(job.id);
    if (snap?.status === 'running') {
      runningTicks += 1;
    }
    setImmediate(pump);
  };
  setImmediate(pump);

  const final = await waitForWfoJob(svc, job.id);
  stopPump = true;

  assert.ok(final);
  assert.equal(final.status, 'done', `job failed: ${final.error}`);
  // 2 套配置 × 3 折 = 6 折；每折前均 setImmediate 礼让，running 阶段事件循环至少能插入 >= 6 次
  assert.ok(
    runningTicks >= 6,
    `2 组配置 × 3 折异步 WFO 期间 running 态至少应礼让事件循环 >= 6 次，实际=${runningTicks}`,
  );
});
