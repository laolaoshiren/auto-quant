import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatOrderToast,
  resolveToastTrader,
  stripRedundantTraderPrefix,
  toastDurationMs,
} from './toastMeta';

describe('toastMeta helpers', () => {
  const roster = [
    { id: 21, name: '印钞机', dryRun: false },
    { id: 29, name: '智能托管 · MiniMax M4', dryRun: true },
  ];

  it('resolves live trader name and dryRun flag without leaking #id numbers', () => {
    assert.deepEqual(resolveToastTrader({ traderId: 21 }, roster), {
      id: 21,
      name: '印钞机',
      dryRun: false,
    });
    assert.deepEqual(
      resolveToastTrader({ traderId: 99, traderName: '已删机器人', traderDryRun: true }, roster),
      { id: 99, name: '已删机器人', dryRun: true },
    );
    const cold = resolveToastTrader({ traderId: 77 }, []);
    assert.deepEqual(cold, { id: 77, name: '机器人', dryRun: null });
    assert.equal(cold?.name.includes('#'), false);
    assert.equal(resolveToastTrader({ traderId: null }, roster), null);
  });

  it('strips duplicated leading trader name prefix when header already displays the bot', () => {
    assert.equal(stripRedundantTraderPrefix('印钞机：周期完成', '印钞机'), '周期完成');
    assert.equal(stripRedundantTraderPrefix('「印钞机」已停止', '印钞机'), '已停止');
    assert.equal(stripRedundantTraderPrefix('止损 BLESSUSDT', '印钞机'), '止损 BLESSUSDT');
    assert.equal(stripRedundantTraderPrefix('印钞机：', '印钞机'), '印钞机：');
  });

  it('omits misleading inverted direction on stop_loss/take_profit and trims trailing zeros', () => {
    const sl = formatOrderToast({
      purpose: 'stop_loss',
      side: 'SELL',
      symbol: 'BLESSUSDT',
      status: 'NEW',
      quantity: 2736,
      price: null,
      stopPrice: 0.018069,
      avgPrice: null,
      error: null,
      marginUsed: 9.53,
    });
    assert.equal(sl.title, '止损 BLESSUSDT');
    assert.equal(sl.body, '已挂单 · 触发 0.01807 · 保证金 $9.53');

    const entry = formatOrderToast({
      purpose: 'entry',
      side: 'BUY',
      symbol: 'ETHUSDT',
      status: 'NEW',
      quantity: 0.026,
      price: 1458.0,
      stopPrice: null,
      avgPrice: null,
      error: null,
      marginUsed: undefined,
    });
    assert.equal(entry.title, '开仓 · 多 ETHUSDT');
    assert.equal(entry.body, '已挂单 · 限价 1,458 · 数量 0.026');

    const add = formatOrderToast({
      purpose: 'entry',
      clientOrderId: 'add-mxfk46-ALGOUSDT',
      side: 'SELL',
      symbol: 'ALGOUSDT',
      status: 'FILLED',
      quantity: 513.3,
      price: null,
      stopPrice: null,
      avgPrice: 0.09288,
      error: null,
      marginUsed: 4.77,
    });
    assert.equal(add.title, '加仓 · 空 ALGOUSDT');
    assert.equal(add.body, '已成交 · 均价 0.09288 · 保证金 $4.77');

    const reduce = formatOrderToast({
      purpose: 'exit',
      clientOrderId: 'reduce-mxamuz-NEARUSDT',
      side: 'SELL',
      symbol: 'NEARUSDT',
      status: 'FILLED',
      quantity: 3,
      price: null,
      stopPrice: null,
      avgPrice: 2.559,
      error: null,
      marginUsed: 1.54,
    });
    assert.equal(reduce.title, '减仓 · 空 NEARUSDT');
  });

  it('gives errors and trade closes longer auto-dismiss budgets', () => {
    assert.ok(toastDurationMs('error') > toastDurationMs('trade'));
    assert.ok(toastDurationMs('trade') > toastDurationMs('order'));
  });
});
