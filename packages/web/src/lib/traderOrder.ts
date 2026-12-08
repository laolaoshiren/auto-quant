export const TRADER_ORDER_STORAGE_KEY = 'aq:trader-list-order';

export type DropPosition = 'before' | 'after';

/** 去重并过滤非法 ID，保持首次出现顺序。 */
export function normalizeTraderOrder(raw: readonly unknown[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    const id = typeof item === 'number' ? item : Number(item);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 500) break;
  }
  return out;
}

export function sameIdOrder(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function readCachedTraderOrder(): number[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(TRADER_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeTraderOrder(parsed) : [];
  } catch {
    return [];
  }
}

export function writeCachedTraderOrder(ids: readonly number[]): void {
  if (typeof window === 'undefined') return;
  try {
    const normalized = normalizeTraderOrder(ids);
    if (normalized.length === 0) {
      window.localStorage.removeItem(TRADER_ORDER_STORAGE_KEY);
    } else {
      window.localStorage.setItem(TRADER_ORDER_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    /* 隐私模式或存储受限时静默降级 */
  }
}

/**
 * 按已保存顺序排列机器人列表：
 * - 已记录的 ID 按保存顺序置前（自动跳过已删除 ID）；
 * - 未记录的新建机器人保持原始相对顺序追加在末尾。
 */
export function applyTraderOrder<T extends { id: number }>(
  items: readonly T[],
  savedOrder: readonly number[],
): T[] {
  if (items.length <= 1 || savedOrder.length === 0) return [...items];
  const rank = new Map<number, number>();
  const clean = normalizeTraderOrder(savedOrder);
  for (let i = 0; i < clean.length; i += 1) {
    rank.set(clean[i]!, i);
  }
  const ranked: Array<{ item: T; pos: number }> = [];
  const rest: T[] = [];
  for (const item of items) {
    const pos = rank.get(item.id);
    if (pos !== undefined) ranked.push({ item, pos });
    else rest.push(item);
  }
  ranked.sort((a, b) => a.pos - b.pos);
  return [...ranked.map((entry) => entry.item), ...rest];
}

/**
 * 在完整 `fullIds` 中把 `draggedId` 移动到 `targetId` 的前/后方。
 * 筛选态下拖动时，被隐藏的机器人保留在各自原有相对位置不被打乱。
 */
export function reorderTraderIds(
  fullIds: readonly number[],
  draggedId: number,
  targetId: number,
  position: DropPosition,
): number[] {
  const clean = normalizeTraderOrder(fullIds);
  if (draggedId === targetId) return clean;
  const fromIdx = clean.indexOf(draggedId);
  if (fromIdx === -1 || !clean.includes(targetId)) return clean;

  const without = clean.filter((id) => id !== draggedId);
  const targetIdx = without.indexOf(targetId);
  if (targetIdx === -1) return clean;
  const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
  without.splice(insertIdx, 0, draggedId);
  return without;
}

/** 判断在当前可见列表中，把 `draggedId` 放到 `targetId` 前/后是否会实际改变顺序。 */
export function wouldReorderVisible(
  visibleIds: readonly number[],
  draggedId: number,
  targetId: number,
  position: DropPosition,
): boolean {
  if (draggedId === targetId) return false;
  const next = reorderTraderIds(visibleIds, draggedId, targetId, position);
  return !sameIdOrder(visibleIds, next);
}

/** 键盘微调（↑/↓）：沿当前可见列表跨过相邻可见项移动一步，保留隐藏项相对位置。 */
export function moveTraderIdByStep(
  fullIds: readonly number[],
  visibleIds: readonly number[],
  traderId: number,
  delta: -1 | 1,
): number[] {
  const idx = visibleIds.indexOf(traderId);
  if (idx === -1) return normalizeTraderOrder(fullIds);
  const neighborIdx = idx + delta;
  if (neighborIdx < 0 || neighborIdx >= visibleIds.length) {
    return normalizeTraderOrder(fullIds);
  }
  const neighborId = visibleIds[neighborIdx]!;
  return reorderTraderIds(fullIds, traderId, neighborId, delta < 0 ? 'before' : 'after');
}

/** 拖动启动瞬间采样的可见槽位几何信息（桌面端表格行 / 移动端卡片通用）。 */
export interface DragSlotRect {
  id: number;
  top: number;
  height: number;
}

/** 将被拖行的垂直位移限制在当前列表边界内（允许轻微弹性余量 `overscroll`）。 */
export function clampDragDeltaY(
  slots: readonly DragSlotRect[],
  fromIndex: number,
  rawDeltaY: number,
  overscroll = 6,
): number {
  if (slots.length === 0 || fromIndex < 0 || fromIndex >= slots.length) return 0;
  const first = slots[0]!;
  const last = slots[slots.length - 1]!;
  const dragged = slots[fromIndex]!;
  const minDelta = first.top - dragged.top - overscroll;
  const maxDelta = last.top + last.height - dragged.height - dragged.top + overscroll;
  if (rawDeltaY < minDelta) return minDelta;
  if (rawDeltaY > maxDelta) return maxDelta;
  return rawDeltaY;
}

/**
 * 基于拖动起点快照槽位与被拖项实时中心点，解析目标落位下标。
 * 由于快照固定不受邻行 CSS `transform` 影响，跨中线切换时不会抖动回弹。
 */
export function resolveDragTargetIndex(
  slots: readonly DragSlotRect[],
  fromIndex: number,
  deltaY: number,
): number {
  const count = slots.length;
  if (count <= 1 || fromIndex < 0 || fromIndex >= count) return Math.max(0, fromIndex);
  const dragged = slots[fromIndex]!;
  const centerY = dragged.top + dragged.height / 2 + deltaY;

  let target = fromIndex;
  if (deltaY > 0) {
    while (target + 1 < count) {
      const next = slots[target + 1]!;
      if (centerY > next.top + next.height / 2) target += 1;
      else break;
    }
  } else if (deltaY < 0) {
    while (target - 1 >= 0) {
      const prev = slots[target - 1]!;
      if (centerY < prev.top + prev.height / 2) target -= 1;
      else break;
    }
  }
  return target;
}

/**
 * 计算拖动过程中每个邻行的平滑让位偏移（`px`）与被拖行松手后的精确落位偏移（`px`）。
 * 同时兼容等高表格行（`gap = 0`）与不等高移动端卡片（`gap > 0`）。
 */
export function computeDragDisplacements(
  slots: readonly DragSlotRect[],
  fromIndex: number,
  toIndex: number,
): { landingOffsetY: number; offsets: Map<number, number> } {
  const offsets = new Map<number, number>();
  const count = slots.length;
  if (
    count <= 1 ||
    fromIndex < 0 ||
    fromIndex >= count ||
    toIndex < 0 ||
    toIndex >= count ||
    fromIndex === toIndex
  ) {
    return { landingOffsetY: 0, offsets };
  }

  const dragged = slots[fromIndex]!;
  if (toIndex > fromIndex) {
    const pitchUp = slots[fromIndex + 1]!.top - dragged.top;
    for (let i = fromIndex + 1; i <= toIndex; i += 1) {
      offsets.set(slots[i]!.id, -pitchUp);
    }
    const dest = slots[toIndex]!;
    const landingOffsetY = dest.top + dest.height - dragged.height - dragged.top;
    return { landingOffsetY, offsets };
  }

  const prev = slots[fromIndex - 1]!;
  const gapBefore = dragged.top - (prev.top + prev.height);
  const pitchDown = dragged.height + gapBefore;
  for (let i = toIndex; i < fromIndex; i += 1) {
    offsets.set(slots[i]!.id, pitchDown);
  }
  const landingOffsetY = slots[toIndex]!.top - dragged.top;
  return { landingOffsetY, offsets };
}

/** 按可见列表下标移动元素，同时保持被筛选隐藏的机器人相对位置不变。 */
export function reorderTraderIdsByIndex(
  fullIds: readonly number[],
  visibleIds: readonly number[],
  fromIndex: number,
  toIndex: number,
): number[] {
  const clean = normalizeTraderOrder(fullIds);
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleIds.length ||
    toIndex >= visibleIds.length
  ) {
    return clean;
  }
  const draggedId = visibleIds[fromIndex]!;
  const targetId = visibleIds[toIndex]!;
  return reorderTraderIds(clean, draggedId, targetId, toIndex > fromIndex ? 'after' : 'before');
}
