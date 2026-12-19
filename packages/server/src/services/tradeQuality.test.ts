import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Kline } from '@aq/shared';
import { closeDb, initDb } from '../db/index.js';
import {
  backfillTradeCounterfactuals,
  buildTradeQualityReport,
  computeTradeQualityReport,
  createTradeCounterfactualScheduler,
  evaluatePostExitKlines,
  type DiagnosticTradeRow,
} from './tradeQuality.js';
import { aiModels, traders, trades } from '../store/repositories.js';

function makeBars(startMs: number, closes: number[]): Kline[] {
  return closes.map((close, idx) => ({
    openTime: startMs + idx * 3_600_000,
    closeTime: startMs + (idx + 1) * 3_600_000,
    open: close,
    high: close * 1.004,
    low: close * 0.996,
    close,
    volume: 1000,
    quoteVolume: close * 1000,
    trades: 100,
    takerBuyBase: 500,
    takerBuyQuote: close * 500,
  }));
}

test('evaluatePostExitKlines 准确区分 cut_winner / saved_loss / neutral', () => {
  const closedMs = Date.parse('2026-12-01T00:00:00.000Z');
  const nowMs = closedMs + 14 * 3_600_000;

  // 多单在 100 主动平仓，结果 12h 后涨到 104 (+4%) → cut_winner
  const bullBars = makeBars(closedMs, [100.5, 101, 101.5, 102, 102.5, 103, 103.2, 103.5, 103.8, 104, 104.2, 104]);
  const res1 = evaluatePostExitKlines(
    { side: 'long', exitPrice: 100, closedAt: new Date(closedMs).toISOString(), closeReason: 'model_decision' },
    bullBars,
    nowMs,
  );
  assert.ok(res1);
  assert.equal(res1.verdict, 'cut_winner');
  assert.ok((res1.delta12hPct ?? 0) >= 3.5);

  // 多单在 100 止损平仓，结果 12h 后继续跌到 95 (-5%) → saved_loss
  const bearBars = makeBars(closedMs, [99.5, 99, 98.5, 98, 97.5, 97, 96.5, 96, 95.8, 95.5, 95.2, 95]);
  const res2 = evaluatePostExitKlines(
    { side: 'long', exitPrice: 100, closedAt: new Date(closedMs).toISOString(), closeReason: 'stop_loss' },
    bearBars,
    nowMs,
  );
  assert.ok(res2);
  assert.equal(res2.verdict, 'saved_loss');
  assert.ok((res2.delta12hPct ?? 0) <= -4.5);

  // 已经触发 take_profit 或分批锁利 manual_partial（底仓仍持有）的单子，后续继续顺行不应误判为 cut_winner
  const resTp = evaluatePostExitKlines(
    { side: 'long', exitPrice: 100, closedAt: new Date(closedMs).toISOString(), closeReason: 'take_profit' },
    bullBars,
    nowMs,
  );
  assert.ok(resTp);
  assert.equal(resTp.verdict, 'neutral');

  const resPartial = evaluatePostExitKlines(
    { side: 'long', exitPrice: 100, closedAt: new Date(closedMs).toISOString(), closeReason: 'manual_partial' },
    bullBars,
    nowMs,
  );
  assert.ok(resPartial);
  assert.equal(resPartial.verdict, 'neutral');
});

test('computeTradeQualityReport 精准定位平仓漏水口与 LIMIT 逆向选择', () => {
  const mkTrade = (over: Partial<DiagnosticTradeRow>): DiagnosticTradeRow => ({
    id: 1,
    symbol: 'ZECUSDT',
    side: 'long',
    pnl: -2,
    // 与真实 trades 表一致：fee 存往返总手续费（entryFee + exitFee），entryFee 为其中的开仓侧拆分
    fee: 0.2,
    entryFee: 0.1,
    fundingFee: 0,
    netPnl: -2.2,
    closeReason: 'model_decision',
    openedAt: '2026-12-01T00:00:00.000Z',
    closedAt: '2026-12-01T02:00:00.000Z',
    entryOrderType: 'LIMIT',
    ...over,
  });

  const sample: DiagnosticTradeRow[] = [
    mkTrade({ id: 1, closeReason: 'model_decision', pnl: -2, netPnl: -2.2, entryOrderType: 'LIMIT' }),
    mkTrade({ id: 2, closeReason: 'model_decision', pnl: -3, netPnl: -3.2, entryOrderType: 'LIMIT' }),
    mkTrade({ id: 3, closeReason: 'model_decision', pnl: -2.5, netPnl: -2.7, entryOrderType: 'LIMIT' }),
    mkTrade({ id: 4, symbol: 'BTCUSDT', closeReason: 'take_profit', pnl: 4, netPnl: 3.8, entryOrderType: 'MARKET' }),
    mkTrade({ id: 5, symbol: 'BTCUSDT', closeReason: 'take_profit', pnl: 3, netPnl: 2.8, entryOrderType: 'MARKET' }),
    mkTrade({ id: 6, symbol: 'ETHUSDT', closeReason: 'stop_loss', pnl: -1, netPnl: -1.2, entryOrderType: 'MARKET' }),
  ];

  const report = computeTradeQualityReport({
    traderId: 21,
    windowDays: 30,
    trades: sample,
    counterfactuals: [],
    pendingCounterfactualCount: 2,
  });

  assert.equal(report.summary.totalTrades, 6);
  assert.equal(report.byCloseReason[0]?.reason, 'model_decision');
  assert.equal(report.byCloseReason[0]?.isLeak, true);
  assert.equal(report.byEntryType.find((e) => e.entryType === 'LIMIT')?.count, 3);
  assert.equal(report.byEntryType.find((e) => e.entryType === 'MARKET')?.count, 3);
  assert.ok(report.insights.some((i) => i.title.includes('最大亏损来源')));
  assert.ok(report.insights.some((i) => i.title.includes('限价单')));
});

test('backfillTradeCounterfactuals 落库 M27 并被 buildTradeQualityReport 读取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tq-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const model = aiModels.create({
      provider: 'openai',
      label: 'm',
      model: 'gpt-4o',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 2,
    });
    const trader = traders.create({
      name: '诊断测试',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 100,
      dryRun: true,
      mode: 'quant',
    });

    const closedMs = Date.now() - 16 * 3_600_000;
    trades.insert({
      traderId: trader.id,
      symbol: 'ETHUSDT',
      side: 'short',
      quantity: 1,
      entryPrice: 3000,
      exitPrice: 2950,
      leverage: 3,
      grossPnl: 50,
      entryFee: 1,
      exitFee: 1,
      fundingFee: 0,
      closeReason: 'stop_loss',
      openedAt: new Date(closedMs - 3_600_000).toISOString(),
      closedAt: new Date(closedMs).toISOString(),
      source: 'bot',
      entryOrderId: null,
      exitOrderId: null,
    });

    const bf = await backfillTradeCounterfactuals(
      trader.id,
      async (_symbol, startTime) =>
        // 空单离场后行情大涨到 3060 → 对空单不利 → 说明及时止损躲过亏损 (saved_loss)
        makeBars(startTime + 3_600_000, [2960, 2970, 2985, 3000, 3010, 3020, 3030, 3040, 3045, 3050, 3055, 3060]),
    );
    assert.equal(bf.evaluated, 1);
    assert.equal(bf.failed, 0);

    const report = buildTradeQualityReport(trader.id);
    assert.equal(report.counterfactualSummary.evaluatedCount, 1);
    assert.equal(report.counterfactualSummary.savedLossCount, 1);
    assert.equal(report.counterfactualSummary.pendingCount, 0);
    assert.equal(report.counterfactuals[0]?.verdict, 'saved_loss');
    // P1-3 回归：entryFee=1 + exitFee=1 → trades.fee=2，总手续费必须为 2 而非重复累加的 3
    assert.equal(report.summary.totalFee, 2);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★★ P1-4 回归：evaluatePostExitKlines 不把平仓所在 1h K 线「平仓前」高低点混入平仓后 MFE/MAE', () => {
  const bar0Open = Date.parse('2026-12-01T10:00:00.000Z');
  const closedMs = Date.parse('2026-12-01T10:55:00.000Z'); // 该小时第 55 分钟平仓
  const nowMs = closedMs + 14 * 3_600_000;
  // 第 0 根 10:00-11:00 在平仓前（10:15）曾冲高 120，平仓后（11:00 起）一路横在 100
  const bars: Kline[] = [
    {
      openTime: bar0Open,
      open: 105,
      high: 120, // 平仓前的尖峰！
      low: 99,
      close: 100,
      volume: 100,
      quoteVolume: 10000,
      trades: 10,
      takerBuyBase: 50,
      takerBuyQuote: 5000,
      closeTime: bar0Open + 3_600_000 - 1,
    },
    ...makeBars(bar0Open + 3_600_000, [100, 100.2, 100.1, 100.3, 100.0, 100.1, 100.2, 100.0, 100.1, 100.0, 100.2, 100.1]),
  ];
  const res = evaluatePostExitKlines(
    { side: 'long', exitPrice: 100, closedAt: new Date(closedMs).toISOString(), closeReason: 'stop_loss' },
    bars,
    nowMs,
  );
  assert.ok(res);
  assert.ok(
    (res.mfeAfter12hPct ?? 99) < 2,
    `平仓前 10:15 的高点 120 绝不可污染平仓后 MFE，实得 ${res.mfeAfter12hPct}%`,
  );
});

test('computeTradeQualityReport 拆分真止损与移动保本锁盈，并附带分原因反事实与超 60 笔全量统计', () => {
  const mkTrade = (id: number, closeReason: string, netPnl: number): DiagnosticTradeRow => ({
    id,
    symbol: 'ETHUSDT',
    side: 'short',
    pnl: netPnl + 0.1,
    fee: 0.1,
    entryFee: 0.05,
    fundingFee: 0,
    netPnl,
    closeReason,
    openedAt: '2026-12-01T00:00:00.000Z',
    closedAt: '2026-12-01T02:00:00.000Z',
    entryOrderType: 'MARKET',
  });

  // 构造 65 笔已回验样本，验证 counterfactualSummary 不被 60 条前端展示截断
  const tradesList: DiagnosticTradeRow[] = [];
  const cfs = [];
  for (let i = 1; i <= 65; i += 1) {
    const isTrailWin = i <= 5;
    const isRealSl = i > 5 && i <= 10;
    const closeReason = isTrailWin || isRealSl ? 'stop_loss' : 'model_decision';
    const netPnl = isTrailWin ? 1.5 : -1.0;
    tradesList.push(mkTrade(i, closeReason, netPnl));
    cfs.push({
      tradeId: i,
      symbol: 'ETHUSDT',
      side: 'short' as const,
      closeReason,
      netPnl,
      exitPrice: 2000,
      closedAt: '2026-12-01T02:00:00.000Z',
      price4h: isTrailWin ? 1940 : 2080,
      price12h: isTrailWin ? 1900 : 2100,
      delta4hPct: isTrailWin ? 3.0 : -4.0,
      delta12hPct: isTrailWin ? 5.0 : -5.0,
      mfeAfter12hPct: isTrailWin ? 5.5 : 0.2,
      maeAfter12hPct: isTrailWin ? 0.3 : 5.2,
      verdict: isTrailWin ? ('cut_winner' as const) : ('saved_loss' as const),
      detail: 'test',
      evaluatedAt: '2026-12-02T00:00:00.000Z',
    });
  }

  const report = computeTradeQualityReport({
    traderId: 21,
    windowDays: null,
    trades: tradesList,
    counterfactuals: cfs,
    pendingCounterfactualCount: 0,
  });

  // 汇总覆盖全量 65 笔，明细仅截断前 60 笔控制包体
  assert.equal(report.counterfactualSummary.evaluatedCount, 65);
  assert.equal(report.counterfactuals.length, 60);

  // 真止损（亏）与移动保本锁盈（盈）严格分桶
  const realSl = report.byCloseReason.find((r) => r.reason === 'stop_loss');
  const trailWin = report.byCloseReason.find((r) => r.reason === 'trailing_stop_profit');
  assert.ok(realSl, '应存在真止损分桶');
  assert.ok(trailWin, '应存在移动保本锁盈分桶');
  assert.equal(realSl.count, 5);
  assert.equal(realSl.cfEvaluated, 5);
  assert.equal(realSl.cfSavedLoss, 5);
  assert.equal(realSl.cfCutWinner, 0);
  assert.equal(trailWin.count, 5);
  assert.equal(trailWin.cfEvaluated, 5);
  assert.equal(trailWin.cfCutWinner, 5);
  assert.equal(report.counterfactualSummary.stopLossSavedLoss, 5);
  assert.equal(report.counterfactualSummary.trailStopCutWinner, 5);
  assert.ok(report.insights.some((i) => i.title.includes('移动保本止损疑似锁利偏早')));
  assert.ok(report.insights.some((i) => i.title.includes('真止损截断有效')));
});

test('createTradeCounterfactualScheduler 自动追平待回验成交并冷却坏标避免卡死队列', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-cf-sched-'));
  try {
    initDb(join(dir, 'test.sqlite'));
    const model = aiModels.create({
      provider: 'openai',
      label: 'm',
      model: 'gpt-4o',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 2,
    });
    const trader = traders.create({
      name: '自动回填测试',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 100,
      dryRun: true,
      mode: 'quant',
    });

    const nowMs = Date.parse('2026-12-06T12:00:00.000Z');
    const closedBad = nowMs - 14 * 3_600_000;
    const closedGood = nowMs - 16 * 3_600_000;
    // 较新的一笔是已下架/无 K 线坏标，较旧的一笔是正常标的；单轮预算=1 时第 2 轮必须跳过坏标追平正常标
    trades.insert({
      traderId: trader.id,
      symbol: 'DELISTEDUSDT',
      side: 'long',
      quantity: 10,
      entryPrice: 1,
      exitPrice: 0.95,
      leverage: 5,
      grossPnl: -0.5,
      entryFee: 0.01,
      exitFee: 0.01,
      fundingFee: 0,
      closeReason: 'stop_loss',
      openedAt: new Date(closedBad - 3_600_000).toISOString(),
      closedAt: new Date(closedBad).toISOString(),
      source: 'bot',
      entryOrderId: null,
      exitOrderId: null,
    });
    trades.insert({
      traderId: trader.id,
      symbol: 'BTCUSDT',
      side: 'short',
      quantity: 0.01,
      entryPrice: 50000,
      exitPrice: 49500,
      leverage: 10,
      grossPnl: 5,
      entryFee: 0.2,
      exitFee: 0.2,
      fundingFee: 0,
      closeReason: 'stop_loss',
      openedAt: new Date(closedGood - 3_600_000).toISOString(),
      closedAt: new Date(closedGood).toISOString(),
      source: 'bot',
      entryOrderId: null,
      exitOrderId: null,
    });

    const scheduler = createTradeCounterfactualScheduler(
      async (symbol, startTime) => {
        if (symbol === 'DELISTEDUSDT') return [];
        return makeBars(startTime + 3_600_000, [
          49600, 49700, 49900, 50100, 50300, 50500, 50600, 50700, 50800, 50900, 51000, 51200,
        ]);
      },
      { maxTradesPerTick: 1, requestDelayMs: 0, failureCooldownMs: 3_600_000 },
    );

    try {
      const r1 = await scheduler.runOnce(nowMs);
      assert.equal(r1.evaluated, 0, '第 1 轮命中坏标无 K 线不应入库');
      assert.equal(r1.remainingPending, 1, '扣除冷却坏标后仍剩 1 笔有效待回验');

      const r2 = await scheduler.runOnce(nowMs + 10_000);
      assert.equal(r2.evaluated, 1, '第 2 轮必须跳过冷却中的坏标，成功回填 BTCUSDT');
      assert.equal(r2.remainingPending, 0);

      const report = buildTradeQualityReport(trader.id, { nowMs: nowMs + 10_000 });
      assert.equal(report.counterfactualSummary.evaluatedCount, 1);
      assert.equal(report.counterfactualSummary.trailStopSavedLoss, 1);
    } finally {
      scheduler.stop();
    }
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★★ 全样本反事实诊断：bySideAndTier 与 byPlaybookCounterfactual 在 saved_loss > cut_winner 时中位数必须为负', () => {
  const mkTrade = (over: Partial<DiagnosticTradeRow>): DiagnosticTradeRow => ({
    id: 1,
    symbol: 'SOLUSDT',
    side: 'long',
    pnl: -1,
    fee: 0.2,
    entryFee: 0.1,
    fundingFee: 0,
    netPnl: -1.2,
    closeReason: 'stop_loss',
    openedAt: '2026-12-01T00:00:00.000Z',
    closedAt: '2026-12-01T02:00:00.000Z',
    entryOrderType: 'MARKET',
    ...over,
  });
  const mkCf = (
    tradeId: number,
    side: 'long' | 'short',
    verdict: 'cut_winner' | 'saved_loss' | 'neutral',
    delta12hPct: number | null,
    delta4hPct: number | null = delta12hPct,
  ) => ({
    tradeId,
    symbol: 'SOLUSDT',
    side,
    closeReason: 'stop_loss',
    netPnl: -1.2,
    exitPrice: 100,
    closedAt: '2026-12-01T02:00:00.000Z',
    price4h: 100,
    price12h: delta12hPct !== null ? 100 : null,
    delta4hPct,
    delta12hPct,
    mfeAfter12hPct: verdict === 'cut_winner' ? 12.0 : 0.5,
    maeAfter12hPct: verdict === 'saved_loss' ? 6.0 : 0.5,
    verdict,
    detail: 'test',
    evaluatedAt: '2026-12-02T00:00:00.000Z',
  });

  // long + strong: 5 笔（1 cut_winner=+8.0%, 1 neutral=0.0%, 3 saved_loss=-2.0/-4.0/-5.0%）
  // 全样本排序：[-5.0, -4.0, -2.0, 0.0, +8.0] → 均值 = -0.6%，中位数 = -2.0%（绝不可只取 cut_winner=+8%！）
  const sampleTrades: DiagnosticTradeRow[] = [
    mkTrade({ id: 1, side: 'long', entryTier: 'strong', netPnl: 2.0, fee: 0.2, playbook: 'trend_breakout' }),
    mkTrade({ id: 2, side: 'long', entryTier: 'strong', netPnl: -1.0, fee: 0.2, playbook: 'trend_breakout' }),
    mkTrade({ id: 3, side: 'long', entryTier: 'strong', netPnl: -1.5, fee: 0.2, playbook: 'trend_breakout' }),
    mkTrade({ id: 4, side: 'long', entryTier: 'strong', netPnl: -1.2, fee: 0.2, playbook: 'trend_breakout' }),
    mkTrade({ id: 5, side: 'long', entryTier: 'strong', netPnl: -0.8, fee: 0.2, playbook: 'trend_breakout' }),
    // short + watch: 2 笔偶数样本（-3.0% 和 +1.0% → 中位数 = -1.0%，均值 = -1.0%）且无 playbook → 归入 'default'
    mkTrade({ id: 6, side: 'short', entryTier: 'watch', netPnl: 1.5, fee: 0.3, playbook: null }),
    mkTrade({ id: 7, side: 'short', entryTier: 'watch', netPnl: -0.5, fee: 0.3, playbook: '' }),
    // short + unknown: 1 笔无反事实样本 → avg/median 必须为 null
    mkTrade({ id: 8, side: 'short', entryTier: undefined, netPnl: -0.4, fee: 0.1, playbook: undefined }),
  ];

  const sampleCfs = [
    mkCf(1, 'long', 'cut_winner', 8.0),
    mkCf(2, 'long', 'neutral', 0.0),
    mkCf(3, 'long', 'saved_loss', -2.0),
    mkCf(4, 'long', 'saved_loss', -4.0),
    // 第 5 笔模拟未满 12h 仅有 delta4hPct = -5.0%
    mkCf(5, 'long', 'saved_loss', null, -5.0),
    mkCf(6, 'short', 'saved_loss', -3.0),
    mkCf(7, 'short', 'neutral', 1.0),
  ];

  const report = computeTradeQualityReport({
    traderId: 7,
    windowDays: 30,
    trades: sampleTrades,
    counterfactuals: sampleCfs,
    pendingCounterfactualCount: 1,
  });

  assert.ok(report.bySideAndTier);
  assert.equal(report.bySideAndTier.length, 3);

  const longStrong = report.bySideAndTier.find((r) => r.side === 'long' && r.entryTier === 'strong')!;
  assert.deepEqual(longStrong, {
    side: 'long',
    entryTier: 'strong',
    trades: 5,
    wins: 1,
    winRate: 20,
    netPnl: -2.5,
    fees: 1,
    cutWinnerCount: 1,
    savedLossCount: 3,
    neutralCount: 1,
    avgDelta12hPct: -0.6,
    medianDelta12hPct: -2,
  });
  assert.ok((longStrong.medianDelta12hPct ?? 0) < 0, 'saved_loss > cut_winner 时全样本中位数必须为负');

  const shortWatch = report.bySideAndTier.find((r) => r.side === 'short' && r.entryTier === 'watch')!;
  assert.equal(shortWatch.trades, 2);
  assert.equal(shortWatch.wins, 1);
  assert.equal(shortWatch.winRate, 50);
  assert.equal(shortWatch.netPnl, 1);
  assert.equal(shortWatch.fees, 0.6);
  assert.equal(shortWatch.cutWinnerCount, 0);
  assert.equal(shortWatch.savedLossCount, 1);
  assert.equal(shortWatch.neutralCount, 1);
  assert.equal(shortWatch.avgDelta12hPct, -1);
  assert.equal(shortWatch.medianDelta12hPct, -1);

  const shortUnknown = report.bySideAndTier.find((r) => r.side === 'short' && r.entryTier === 'unknown')!;
  assert.equal(shortUnknown.trades, 1);
  assert.equal(shortUnknown.avgDelta12hPct, null);
  assert.equal(shortUnknown.medianDelta12hPct, null);

  assert.ok(report.byPlaybookCounterfactual);
  const pbDefault = report.byPlaybookCounterfactual.find((r) => r.playbook === 'default')!;
  assert.equal(pbDefault.trades, 3);
  assert.equal(pbDefault.wins, 1);
  assert.equal(pbDefault.savedLossCount, 1);
  assert.equal(pbDefault.neutralCount, 1);
  assert.equal(pbDefault.cutWinnerCount, 0);
  assert.equal(pbDefault.avgDelta12hPct, -1);
  assert.equal(pbDefault.medianDelta12hPct, -1);

  const pbTrend = report.byPlaybookCounterfactual.find((r) => r.playbook === 'trend_breakout')!;
  assert.equal(pbTrend.trades, 5);
  assert.equal(pbTrend.savedLossCount, 3);
  assert.equal(pbTrend.cutWinnerCount, 1);
  assert.equal(pbTrend.neutralCount, 1);
  assert.equal(pbTrend.avgDelta12hPct, -0.6);
  assert.equal(pbTrend.medianDelta12hPct, -2);
});

test('buildTradeQualityReport 关联 SQLite managed_theses.entry_tier（含评分回退与未关联 unknown）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-tq-tier-'));
  try {
    const db = initDb(join(dir, 'test.sqlite'));
    const model = aiModels.create({
      provider: 'openai',
      label: 'm',
      model: 'gpt-4o',
      baseUrl: '',
      apiKeyEnc: '',
      temperature: 0.2,
      maxTokens: 4096,
      timeoutSeconds: 60,
      maxRetries: 2,
    });
    const trader = traders.create({
      name: '分层反事实测试',
      exchangeAccountId: null,
      aiModelId: model.id,
      strategyId: null,
      cycleIntervalMinutes: 15,
      initialEquity: 100,
      dryRun: true,
      mode: 'ai_managed',
    });

    const closedMs = Date.now() - 16 * 3_600_000;
    const insertTrade = (symbol: string, side: 'long' | 'short', grossPnl: number) =>
      trades.insert({
        traderId: trader.id,
        symbol,
        side,
        quantity: 1,
        entryPrice: 100,
        exitPrice: side === 'long' ? 100 + grossPnl : 100 - grossPnl,
        leverage: 3,
        grossPnl,
        entryFee: 0.1,
        exitFee: 0.1,
        fundingFee: 0,
        closeReason: 'stop_loss',
        openedAt: new Date(closedMs - 3_600_000).toISOString(),
        closedAt: new Date(closedMs).toISOString(),
        source: 'bot',
        entryOrderId: null,
        exitOrderId: null,
      });

    const t1 = insertTrade('BTCUSDT', 'long', -2);
    const t2 = insertTrade('ETHUSDT', 'short', -3);
    const t3 = insertTrade('SOLUSDT', 'long', 4);
    const nowIso = new Date().toISOString();

    db.run(
      `INSERT INTO managed_theses
         (trader_id, symbol, side, entry_price, initial_stop_loss, entry_tier, entry_radar_score, status, closed_trade_id, created_at, updated_at)
       VALUES (?, 'BTCUSDT', 'long', 100, 98, 'skip', 58, 'closed', ?, ?, ?)`,
      trader.id,
      t1.id,
      nowIso,
      nowIso,
    );
    // entry_tier 为 NULL 时按 entry_radar_score=78 回退到 strong
    db.run(
      `INSERT INTO managed_theses
         (trader_id, symbol, side, entry_price, initial_stop_loss, entry_tier, entry_radar_score, status, closed_trade_id, created_at, updated_at)
       VALUES (?, 'ETHUSDT', 'short', 100, 103, NULL, 78, 'closed', ?, ?, ?)`,
      trader.id,
      t2.id,
      nowIso,
      nowIso,
    );
    // t3 不写 managed_theses → unknown

    const bf = await backfillTradeCounterfactuals(trader.id, async (symbol, startTime) => {
      if (symbol === 'BTCUSDT') {
        return makeBars(startTime + 3_600_000, [97, 96, 95, 94, 93, 92, 92, 92, 92, 92, 92, 92]);
      }
      if (symbol === 'ETHUSDT') {
        return makeBars(startTime + 3_600_000, [104, 105, 106, 107, 108, 108, 108, 108, 108, 108, 108, 108]);
      }
      return makeBars(startTime + 3_600_000, [105, 106, 107, 108, 109, 110, 110, 110, 110, 110, 110, 110]);
    });
    assert.equal(bf.evaluated, 3);

    const report = buildTradeQualityReport(trader.id);
    assert.ok(report.bySideAndTier);
    const longSkip = report.bySideAndTier.find((r) => r.side === 'long' && r.entryTier === 'skip')!;
    const shortStrong = report.bySideAndTier.find((r) => r.side === 'short' && r.entryTier === 'strong')!;
    const longUnknown = report.bySideAndTier.find((r) => r.side === 'long' && r.entryTier === 'unknown')!;
    assert.equal(longSkip.trades, 1);
    assert.equal(longSkip.savedLossCount, 1);
    assert.ok((longSkip.medianDelta12hPct ?? 0) < 0);
    assert.equal(shortStrong.trades, 1);
    assert.equal(shortStrong.savedLossCount, 1);
    assert.ok((shortStrong.medianDelta12hPct ?? 0) < 0);
    assert.equal(longUnknown.trades, 1);
    assert.equal(longUnknown.cutWinnerCount, 1);
    assert.ok((longUnknown.medianDelta12hPct ?? 0) > 0);
    assert.ok(t3.id > 0);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
