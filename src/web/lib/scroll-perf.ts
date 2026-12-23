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
