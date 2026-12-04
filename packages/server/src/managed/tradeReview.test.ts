import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReviewJson, reviewClosedTrade } from './tradeReview.js';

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
