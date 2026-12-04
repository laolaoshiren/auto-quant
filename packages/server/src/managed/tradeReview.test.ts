import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTradeReviewFacts, parseReviewJson, reviewClosedTrade } from './tradeReview.js';

test('parseReviewJson 支持纯 JSON 与 markdown 代码块围栏输出', () => {
  assert.deepEqual(parseReviewJson('{"lesson":"顺势入场","tags":["顺势"]}'), {
    lesson: '顺势入场',
    tags: ['顺势'],
  });
  assert.deepEqual(
    parseReviewJson('复盘如下：\n```json\n{"lesson":"逆势追高","decisionQuality":"bad","tags":["逆势"]}\n```'),
    {
      lesson: '逆势追高',
      decisionQuality: 'bad',
      tags: ['逆势'],
    },
  );
  assert.equal(parseReviewJson('not json at all'), null);
});

test('reviewClosedTrade 解析复盘结论、附加决策质量标签并写入保存回调；异常绝不抛穿', async () => {
  const saved: Array<{ symbol: string; lesson: string; tags: string[] }> = [];
  const ok = await reviewClosedTrade({
    model: {
      complete: async () => ({
        text: JSON.stringify({
          lesson: '4H 上升结构回踩支撑进场，趋势延续触发止盈。',
          decisionQuality: 'good',
          outcomeMatchedQuality: true,
          tags: ['顺势', '支撑回踩'],
        }),
      }),
    },
    trade: { symbol: 'BTCUSDT', closeReason: 'take_profit', netPnl: 12.5 },
    facts: '标的：BTCUSDT',
    save: (m) => saved.push({ symbol: m.symbol, lesson: m.lesson, tags: m.tags }),
  });

  assert.equal(ok.ok, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.symbol, 'BTCUSDT');
  assert.ok(saved[0]!.tags.includes('决策质量:good'));

  // 模型异常时返回 ok=false，绝不抛穿
  const failed = await reviewClosedTrade({
    model: { complete: async () => Promise.reject(new Error('gateway timeout')) },
    trade: { symbol: 'ETHUSDT', closeReason: 'stop_loss', netPnl: -4.2 },
    facts: '标的：ETHUSDT',
    save: () => assert.fail('失败时不得写入记忆'),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /gateway timeout/);
});

test('formatTradeReviewFacts 清晰区分初始计划止损与移动后生效止损并展示整笔回合口径', () => {
  const moved = formatTradeReviewFacts(
    {
      tradeId: 1029,
      symbol: 'SOLUSDT',
      side: 'short',
      closeReason: 'take_profit',
      netPnl: 5.3862,
      grossPnl: 5.4131,
      fee: 0.0345,
      peakPnlPercent: 106.6282,
      leverage: 10,
      holdMinutes: 521.9,
      entryPrice: 65.93,
      exitPrice: 58.9,
      openedAt: '2026-12-04T14:04:02.464Z',
      initialStopLoss: 67.1,
      stopLoss: 61.74,
      takeProfit: 58.9,
      roundNetPnl: 7.5702,
      realizedR: 5.48,
    },
    {
      kind: 'found',
      cycle: 1050,
      action: 'open_short',
      confidence: 80,
      reasoning: '三周期空头共振做空，SL 67.10。',
      adjustments: [],
    },
    [],
  );

  assert.match(moved, /标的：SOLUSDT（空头）/);
  assert.match(moved, /保护位演进：初始计划止损 67\.1 → 平仓时生效止损 61\.74/);
  assert.match(moved, /绝非数据矛盾/);
  assert.match(moved, /含此前分批止盈\/减仓合计净盈亏 \+7\.5702（按初始止损折算实现 \+5\.48R）/);

  const unmoved = formatTradeReviewFacts(
    {
      tradeId: 1025,
      symbol: 'BTCUSDT',
      side: 'short',
      closeReason: 'stop_loss',
      netPnl: -1.3926,
      grossPnl: -1.3413,
      fee: 0.0519,
      peakPnlPercent: 4.5,
      leverage: 10,
      holdMinutes: 391.7,
      entryPrice: 51249.2,
      exitPrice: 52590.5,
      openedAt: '2026-12-04T07:10:00.000Z',
      initialStopLoss: 52580,
      stopLoss: 52580,
      takeProfit: 48000,
      roundNetPnl: null,
      realizedR: -1.04,
    },
    { kind: 'missing' },
    [],
  );

  assert.match(unmoved, /计划保护位：止损 52580、止盈 48000/);
  assert.doesNotMatch(unmoved, /保护位演进/);
  assert.match(unmoved, /按初始止损折算实现 -1\.04R/);
});
