/**
 * 更新中心 / 设置页自定义镜像卡 / 资源商店共用的镜像选择状态。
 * 同一份 localStorage key + 内存订阅，任何一处点选，其余位置立即同步，不靠刷新页面。
 */

export const SELECTED_MIRROR_KEY = 'kakake_update_mirror';

let current = readSelected();
const selectedListeners = new Set<(id: string) => void>();
const mirrorsListeners = new Set<() => void>();

function readSelected(): string {
  try {
    return (typeof localStorage !== 'undefined' && localStorage.getItem(SELECTED_MIRROR_KEY)) || '';
  } catch {
    return '';
  }
}

export function getSelectedMirror(): string {
  return current;
}

/** 选中镜像（'' = 自动，交给后端取测速最快的可用镜像） */
export function setSelectedMirror(id: string): void {
  current = id;
  try {
    localStorage.setItem(SELECTED_MIRROR_KEY, id);
  } catch {
    /* 隐私模式忽略 */
  }
  for (const l of selectedListeners) l(id);
}

export function subscribeSelectedMirror(cb: (id: string) => void): () => void {
  selectedListeners.add(cb);
  return () => selectedListeners.delete(cb);
}

/** 自定义镜像增删后广播，让更新中心立刻刷新镜像列表 */
export function notifyMirrorsChanged(): void {
  for (const l of mirrorsListeners) l();
}

export function subscribeMirrorsChanged(cb: () => void): () => void {
  mirrorsListeners.add(cb);
  return () => mirrorsListeners.delete(cb);
}

/** 与更新中心一致的回退顺序：用户选择 → 后端自动镜像 → 首个镜像 */
export function resolveSelectedMirror(
  mirrors: ReadonlyArray<{ id: string }>,
  activeMirrorId?: string,
  selectedOverride?: string,
): string {
  const picked = selectedOverride ?? current;
  if (picked && mirrors.some((m) => m.id === picked)) return picked;
  if (activeMirrorId && mirrors.some((m) => m.id === activeMirrorId)) return activeMirrorId;
  return mirrors[0]?.id ?? '';
}

/** 设置页镜像卡：显式点选立即生效，不依赖异步 mirrors 列表刷新到位 */
export function resolveCardSelectedMirror(
  selected: string,
  mirrors: ReadonlyArray<{ id: string }>,
  activeMirrorId?: string,
): string {
  return selected || resolveSelectedMirror(mirrors, activeMirrorId);
}
