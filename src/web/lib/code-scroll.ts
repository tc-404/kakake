/** 代码块滚动穿透：内层滚到顶 / 底后，把滚轮交还给所在滚动区（页面或弹窗内容区），避免滚动被"卡"在代码块里 */
function resolveHostScrollEl(from: HTMLElement): HTMLElement {
  /*
   * 从内往外找第一个真的能纵向滚动的祖先。
   * 不能只认 [data-kk-page-scroll]：插件详情、文档弹窗自己开了滚动容器，
   * 代码块到底后如果只去滚 document.scrollingElement，弹窗正文根本不会动。
   */
  let node = from.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const cs = window.getComputedStyle(node);
    const canScrollY = /(auto|scroll|overlay)/.test(cs.overflowY);
    if (canScrollY && node.scrollHeight > node.clientHeight + 1) return node;
    node = node.parentElement;
  }
  const marked = from.closest<HTMLElement>('[data-kk-page-scroll]');
  if (marked) return marked;
  const doc = document.scrollingElement;
  if (doc instanceof HTMLElement) return doc;
  return document.documentElement;
}

/**
 * 绑定滚动穿透，返回解绑函数。
 * 用法：useEffect(() => bindCodeScrollPassthrough(el), [])
 */
export function bindCodeScrollPassthrough(el: HTMLElement): () => void {
  const onWheel = (e: WheelEvent) => {
    const dy = e.deltaY;
    if (dy === 0) return;

    const atTop = el.scrollTop <= 1;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;

    // 未到顶 / 底：交给代码块自己滚
    if ((dy < 0 && !atTop) || (dy > 0 && !atBottom)) return;

    // 到顶继续上滚 / 到底继续下滚：带动所在滚动区
    const host = resolveHostScrollEl(el);
    if (host === el) return;
    host.scrollTop += dy;
    e.preventDefault();
  };

  el.addEventListener('wheel', onWheel, { passive: false });
  return () => el.removeEventListener('wheel', onWheel);
}
