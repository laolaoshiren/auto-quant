import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyTraderOrder,
  moveTraderIdByStep,
  normalizeTraderOrder,
  reorderTraderIds,
  sameIdOrder,
  wouldReorderVisible,
} from './traderOrder';

describe('traderOrder', () => {
  it('normalizes duplicate and invalid IDs while keeping first-seen order', () => {
    assert.deepEqual(normalizeTraderOrder([29, 21, 29, 0, -3, 1.5, '27', 'bad', 25]), [29, 21, 27, 25]);
  });

  it('applies saved order, ignores deleted IDs, and appends newly created traders', () => {
    const items = [{ id: 21 }, { id: 25 }, { id: 26 }, { id: 27 }, { id: 28 }, { id: 29 }];
    const ordered = applyTraderOrder(items, [29, 999, 27, 21, 27]);
    assert.deepEqual(
      ordered.map((x) => x.id),
      [29, 27, 21, 25, 26, 28],
    );
    assert.deepEqual(
      applyTraderOrder(items, []).map((x) => x.id),
      [21, 25, 26, 27, 28, 29],
    );
  });

  it('reorders items before/after target while preserving hidden filtered-out items', () => {
    const full = [21, 25, 26, 27, 28, 29];
    // 筛选模拟盘 [25, 26, 27, 28, 29] 时把 29 拖到 27 之前，21 保持在原位
    assert.deepEqual(reorderTraderIds(full, 29, 27, 'before'), [21, 25, 26, 29, 27, 28]);
    // 向下拖动：把 25 拖到 28 之后
    assert.deepEqual(reorderTraderIds(full, 25, 28, 'after'), [21, 26, 27, 28, 25, 29]);
    // 拖到自身返回原序
    assert.deepEqual(reorderTraderIds(full, 27, 27, 'before'), full);
  });

  it('detects real visible reorder positions and suppresses no-op drop indicators', () => {
    const visible = [21, 25, 26, 27];
    assert.equal(wouldReorderVisible(visible, 25, 25, 'before'), false);
    assert.equal(wouldReorderVisible(visible, 25, 21, 'after'), false);
    assert.equal(wouldReorderVisible(visible, 25, 26, 'before'), false);
    assert.equal(wouldReorderVisible(visible, 25, 21, 'before'), true);
    assert.equal(wouldReorderVisible(visible, 25, 26, 'after'), true);
  });

  it('moves visible neighbor by keyboard step and clamps at ends', () => {
    const full = [21, 25, 26, 27, 28, 29];
    const filtered = [25, 27, 29];
    assert.deepEqual(moveTraderIdByStep(full, filtered, 29, -1), [21, 25, 26, 29, 27, 28]);
    assert.deepEqual(moveTraderIdByStep(full, filtered, 25, 1), [21, 26, 27, 25, 28, 29]);
    assert.equal(sameIdOrder(moveTraderIdByStep(full, filtered, 25, -1), full), true);
    assert.equal(sameIdOrder(moveTraderIdByStep(full, filtered, 29, 1), full), true);
  });
});
