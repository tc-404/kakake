import type { ReactElement } from 'react';
import { toast, type ExternalToast, type ToastT } from 'sonner';
import {
  assignDynamicSlot,
  DYNAMIC_TOAST_SLOTS,
  releaseDynamicSlot,
  type DynamicSlotAssignment,
} from '@/lib/toast-slot-order';

/** 专属动态气泡走独立 toaster，普通通知留在无 id 的默认 toaster */
export const DYNAMIC_TOASTER_ID = 'kk-dynamic-toasts';

export type DynamicToastRender = (id: string | number) => ReactElement;

interface DynamicRecord {
  render: DynamicToastRender;
  data: ExternalToast;
}

/**
 * 动态气泡注册表。每个进行中的任务在首次绘制时登记，之后每 60ms 的进度重绘只更新内容，
 * 不再改变槽位；任务结束 / 用户关闭 / 普通区超时回收时才释放槽位并提升等待者。
 */
const records = new Map<string, DynamicRecord>();
let order: string[] = [];

function emit(id: string, dedicated: boolean) {
  const record = records.get(id);
  if (!record) return;
  const originalDismiss = record.data.onDismiss;
  const originalAutoClose = record.data.onAutoClose;
  toast.custom(record.render, {
    ...record.data,
    id,
    toasterId: dedicated ? DYNAMIC_TOASTER_ID : undefined,
    // 溢出到普通区的动态气泡生命周期仍跟随任务；可见性交给默认队列的 3 条上限决定：
    // 新普通通知会把它临时挤出可见区，等位置空出再按原队列顺序回来。
    duration: Infinity,
    onDismiss: (instance: ToastT) => {
      originalDismiss?.(instance);
      releaseRecord(id);
    },
    onAutoClose: (instance: ToastT) => {
      originalAutoClose?.(instance);
      releaseRecord(id);
    },
  });
}

/** 释放登记并把普通区最早的等待动态气泡提升到专属槽；重复释放无副作用 */
function releaseRecord(id: string) {
  if (!records.has(id) && !order.includes(id)) return;
  const result = releaseDynamicSlot(order, id, DYNAMIC_TOAST_SLOTS);
  order = result.order;
  records.delete(id);
  if (result.promote && records.has(result.promote)) emit(result.promote, true);
}

/**
 * 绘制 / 刷新一条动态气泡。
 * 前 3 条进入锁定区（duration=Infinity），第 4 条起进入普通区（4s 生命周期、随队列滚动）。
 */
export function showDynamicToast(id: string, render: DynamicToastRender, data: ExternalToast): void {
  const assignment: DynamicSlotAssignment = assignDynamicSlot(order, id, DYNAMIC_TOAST_SLOTS);
  order = assignment.order;
  records.set(id, { render, data });
  emit(id, assignment.dedicated);
}

/** 主动关闭动态气泡，并在专属槽空出时立即提升等待者 */
export function dismissDynamicToast(id: string): void {
  toast.dismiss(id);
  releaseRecord(id);
}
