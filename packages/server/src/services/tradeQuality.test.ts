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
