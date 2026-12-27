/**
 * 页面是否正在滚动。只给趋势图、监控采样用：滚动中先别提交重渲染，
 * 停稳后再补上一帧。不改任何卡片样式。
 */

let scrolling = false;
let timer = 0;
const listeners = new Set<() => void>();

export function isPageScrolling(): boolean {
  return scrolling;
}

export function subscribePageScrolling(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function setScrolling(next: boolean): void {
  if (scrolling === next) return;
  scrolling = next;
  // 滚动期间临时关闭滚动内容里的 backdrop-filter / 暂停氛围漂移，停稳后恢复。
  // 只改根节点 class，具体降级规则见 shell-layout.css，避免每个滚动帧改样式。
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('kk-page-scrolling', next);
  }
  for (const fn of listeners) fn();
}

/** 绑到 [data-kk-page-scroll]。卸载时结束滚动状态。 */
export function bindPageScrollPerf(el: HTMLElement): () => void {
  const onScroll = () => {
    setScrolling(true);
    window.clearTimeout(timer);
    timer = window.setTimeout(() => setScrolling(false), 140);
  };
  el.addEventListener('scroll', onScroll, { passive: true });
  return () => {
    el.removeEventListener('scroll', onScroll);
    window.clearTimeout(timer);
    setScrolling(false);
  };
}
