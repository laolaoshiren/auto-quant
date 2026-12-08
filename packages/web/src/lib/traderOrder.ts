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
