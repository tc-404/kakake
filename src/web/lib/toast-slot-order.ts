/**
 * 全局气泡的槽位规则（纯函数，便于回归测试）。
 *
 * 可见总数恒为 6。动态槽按实际需求预留：有 1 条常驻进度就占 1 个，没占满的名额全部让给普通通知，
 * 于是呈现 0+6 / 1+5 / 2+4 / 3+3。新动态气泡出现时普通区容量收缩，最老的普通通知被挤出可见区；
 * 动态气泡结束释放名额时，普通区容量回升。
 * 动态气泡超过 3 个时，多出来的按普通通知机制处理：进入默认队列，受其可见数量上限约束，
 * 新普通通知会临时把它挤出可见区，位置空出后再按原队列顺序回来。
 */

export const DYNAMIC_TOAST_SLOTS = 3;
export const NORMAL_TOAST_SLOTS = 3;
export const MAX_VISIBLE_TOASTS = DYNAMIC_TOAST_SLOTS + NORMAL_TOAST_SLOTS;
/** 与 sonner 默认 GAP 保持一致，普通通知栈顶需要据此让开动态栈 */
export const TOAST_STACK_GAP = 14;

/**
 * 普通区可见条数 = 总上限 - 当前实际占用的动态槽数。
 * 动态槽在 0~3 之间按需求占用，未占用的名额不空转，全部给普通通知。
 */
export function normalVisibleCount(activeDynamicCount: number): number {
  const used = Math.min(Math.max(activeDynamicCount, 0), DYNAMIC_TOAST_SLOTS);
  return MAX_VISIBLE_TOASTS - used;
}

export interface DynamicSlotAssignment {
  /** 去重后的动态气泡顺序；重复登记不会把同一条挤到队尾 */
  order: string[];
  /** 是否拿到前 3 个专属槽；false 表示走普通通知机制 */
  dedicated: boolean;
}

export interface DynamicSlotRelease {
  order: string[];
  /** 专属槽空出后，最早进入普通区的动态气泡 id；没有则 undefined */
  promote?: string;
}

/**
 * 登记或刷新一条动态气泡。
 * 刷新（同一 id 每 60ms 重绘一次）保持原槽位原顺序，避免进度更新把气泡刷到队尾。
 */
export function assignDynamicSlot(
  order: readonly string[],
  id: string,
  limit = DYNAMIC_TOAST_SLOTS,
): DynamicSlotAssignment {
  const known = order.includes(id);
  const next = known ? [...order] : [...order, id];
  return { order: next, dedicated: next.indexOf(id) < limit };
}

/**
 * 移除一条动态气泡。
 * 只有被移除的气泡原本占着专属槽时，才把普通区里最早的等待者提升上来；
 * 普通区自己的气泡被移除不改变槽位分配。
 */
export function releaseDynamicSlot(
  order: readonly string[],
  id: string,
  limit = DYNAMIC_TOAST_SLOTS,
): DynamicSlotRelease {
  const index = order.indexOf(id);
  if (index < 0) return { order: [...order] };
  const next = order.filter((item) => item !== id);
  if (index >= limit || next.length < limit) return { order: next };
  return { order: next, promote: next[limit - 1] };
}
