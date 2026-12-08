import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyTraderOrder,
  clampDragDeltaY,
  computeDragDisplacements,
  moveTraderIdByStep,
  normalizeTraderOrder,
  reorderTraderIds,
  reorderTraderIdsByIndex,
  resolveDragTargetIndex,
  sameIdOrder,
  wouldReorderVisible,
  type DragSlotRect,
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

  it('clamps drag delta and resolves target index across midpoints without jitter', () => {
    const slots: DragSlotRect[] = [
      { id: 21, top: 0, height: 60 },
      { id: 25, top: 60, height: 60 },
      { id: 26, top: 120, height: 60 },
      { id: 27, top: 180, height: 60 },
    ];
    assert.equal(clampDragDeltaY(slots, 1, -200, 6), -66);
    assert.equal(clampDragDeltaY(slots, 1, 300, 6), 126);
    assert.equal(clampDragDeltaY(slots, 1, 40, 6), 40);

    // 起点 index=1 (center=90): 向下跨过 index=2 中线 (150) 需 deltaY > 60
    assert.equal(resolveDragTargetIndex(slots, 1, 59), 1);
    assert.equal(resolveDragTargetIndex(slots, 1, 61), 2);
    assert.equal(resolveDragTargetIndex(slots, 1, 121), 3);
    // 向上跨过 index=0 中线 (30) 需 deltaY < -60
    assert.equal(resolveDragTargetIndex(slots, 1, -59), 1);
    assert.equal(resolveDragTargetIndex(slots, 1, -61), 0);
  });

  it('computes exact sibling and landing displacements for equal rows and variable-height cards', () => {
    // 桌面端等高行 (gap = 0)
    const tableSlots: DragSlotRect[] = [
      { id: 1, top: 0, height: 56 },
      { id: 2, top: 56, height: 56 },
      { id: 3, top: 112, height: 56 },
    ];
    const down = computeDragDisplacements(tableSlots, 0, 2);
    assert.equal(down.landingOffsetY, 112);
    assert.equal(down.offsets.get(2), -56);
    assert.equal(down.offsets.get(3), -56);
    assert.equal(down.offsets.has(1), false);

    // 移动端不等高卡片 (gap = 12)
    const cardSlots: DragSlotRect[] = [
      { id: 10, top: 0, height: 80 },
      { id: 20, top: 92, height: 50 },
      { id: 30, top: 154, height: 100 },
    ];
    const cardDown = computeDragDisplacements(cardSlots, 0, 2);
    assert.equal(cardDown.landingOffsetY, 174);
    assert.equal(cardDown.offsets.get(20), -92);
    assert.equal(cardDown.offsets.get(30), -92);

    const cardUp = computeDragDisplacements(
      [
        { id: 20, top: 0, height: 50 },
        { id: 30, top: 62, height: 100 },
        { id: 10, top: 174, height: 80 },
      ],
      2,
      0,
    );
    assert.equal(cardUp.landingOffsetY, -174);
    assert.equal(cardUp.offsets.get(20), 92);
    assert.equal(cardUp.offsets.get(30), 92);

    assert.deepEqual(
      reorderTraderIdsByIndex([21, 25, 26, 27, 28, 29], [25, 27, 29], 2, 0),
      [21, 29, 25, 26, 27, 28],
    );
  });
});
