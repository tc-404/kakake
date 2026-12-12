import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

/**
 * 横向 Tab 的「长按拖动切换」手势（插件分类按钮专用）。
 *
 * 与 useLiquidNavDrag（侧栏纵向）同源，但主轴换成 X，并兼容分类按钮在窄屏
 * 换行成多行的情况：按住某项不动约 0.33s → 液态指示条被「拎起来」跟着指针走，
 * 松手落在哪一项就切到哪一项。拖动中按指针速度做横向拉伸 / 纵向收窄的挤压，
 * 跨项时溅出水花、留湿痕，观感与侧栏一致。
 *
 * 实现约定同侧栏 hook：
 * 1. 60fps 位置只改 DOM、不进 React state（setState 会重渲染整页导致掉帧），
 *    只有「是否在拖」「悬停到第几项」这种低频变化才走 state。
 * 2. 长按判定期间指针位移超过 MOVE_TOLERANCE 就取消，保证横向可正常滚动 /
 *    普通点击不被吃掉。
 */

export type NavFxKind = 'splash' | 'wet';
export type NavFx = { id: number; x: number; y: number; dir: -1 | 1; kind: NavFxKind };

type Rect = { top: number; left: number; width: number; height: number };
export type LiquidBox = { top: number; left: number; width: number; height: number; ready: boolean };

const LONG_PRESS_MS = 330;
const MOVE_TOLERANCE = 9;
const SPRING_K = 0.16;
const SPRING_DAMP = 0.66;
const TAIL_K = 0.12;
const TAIL_DAMP = 0.74;
const SQUASH_PER_V = 0.013;
const SQUASH_MAX = 0.34;
const FLOW_PER_V = 2.4;
const SETTLE_MS = 380;
const MAX_FX = 5;

export function useLiquidTabsDrag(opts: {
  navRef: RefObject<HTMLElement | null>;
  liquidRef: RefObject<HTMLElement | null>;
  tailRef?: RefObject<HTMLElement | null>;
  flowRef?: RefObject<HTMLElement | null>;
  restBoxRef: RefObject<LiquidBox>;
  itemCount: number;
  fullEffects: boolean;
  enabled?: boolean;
  onCommit: (index: number) => void;
}): {
  dragging: boolean;
  hoverIndex: number | null;
  fx: NavFx[];
  bindItem: (index: number, el: HTMLElement | null) => void;
} {
  const { navRef, liquidRef, tailRef, flowRef, restBoxRef, itemCount, fullEffects, onCommit, enabled = true } = opts;

  const [dragging, setDragging] = useState(false);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [fx, setFx] = useState<NavFx[]>([]);

  const itemsRef = useRef<(HTMLElement | null)[]>([]);
  const rectsRef = useRef<Rect[]>([]);
  const pressRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const settleRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  const suppressClickRef = useRef(false);
  const rippleIdRef = useRef(0);
  const lastTickRef = useRef(0);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  const sim = useRef({
    x: 0, vx: 0, tailX: 0, tailVx: 0, squash: 0, hover: -1,
    /* 纵向也走弹簧：换行后的多行 tabs，液态条要能跟着指针上下跨行 */
    y: 0, vy: 0, targetY: 0, maxY: 0,
    w: 0, h: 0, max: 0, target: 0, flow: 0, pointerX: 0, pointerY: 0,
  });

  const bindItem = useCallback((index: number, el: HTMLElement | null) => {
    itemsRef.current[index] = el;
    if (itemsRef.current.length < itemCount) itemsRef.current.length = itemCount;
  }, [itemCount]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || !enabled) return;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const clearSelection = () => {
      try {
        const sel = window.getSelection?.() ?? document.getSelection?.();
        if (sel && sel.rangeCount > 0) sel.removeAllRanges();
      } catch { /* 忽略 */ }
    };

    const measure = () => {
      const nr = nav.getBoundingClientRect();
      const rects: Rect[] = [];
      for (let i = 0; i < itemCount; i++) {
        const el = itemsRef.current[i];
        if (!el) continue;
        const r = el.getBoundingClientRect();
        rects[i] = {
          top: r.top - nr.top + nav.scrollTop,
          left: r.left - nr.left + nav.scrollLeft,
          width: r.width,
          height: r.height,
        };
      }
      rectsRef.current = rects;
      /* 水平上限取「所有项中最靠右的边缘 - 拇指宽」，而不是最后一项的 left：
         换行后最后一项在第二行行首，它的 left 远小于第一行最右项，按它算会把
         可拖范围截在第一行的中间，拖不到第一行末尾。 */
      let maxRight = 0;
      let maxTop = 0;
      for (const r of rects) {
        if (!r) continue;
        maxRight = Math.max(maxRight, r.left + r.width);
        maxTop = Math.max(maxTop, r.top);
      }
      const first = rects[0];
      sim.current.max = first ? Math.max(0, maxRight - first.width) : 0;
      sim.current.maxY = maxTop;
    };

    const pushFx = (kind: NavFxKind, x: number, y: number, dir: -1 | 1, life: number) => {
      const id = ++rippleIdRef.current;
      setFx((prev) => [...prev.slice(-(MAX_FX - 1)), { id, x, y, dir, kind }]);
      window.setTimeout(() => setFx((prev) => prev.filter((f) => f.id !== id)), life);
    };

    /** 指针位置（导航内容坐标）→ 中心离它最近的那一项；同时比较 x / y，兼容换行两行 */
    const hoverAt = (px: number, py: number) => {
      const rects = rectsRef.current;
      let best = -1;
      let bestD = Infinity;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (!r) continue;
        const dx = r.left + r.width / 2 - px;
        const dy = r.top + r.height / 2 - py;
        const d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = i; }
      }
      return best;
    };

    const nearestIndex = (cx: number, cy: number) => {
      const nr = nav.getBoundingClientRect();
      return hoverAt(cx - nr.left + nav.scrollLeft, cy - nr.top + nav.scrollTop);
    };

    const paint = () => {
      const el = liquidRef.current;
      if (!el) return;
      const s = sim.current;
      const sq = s.squash;
      // 横向拉伸、纵向收窄（主轴与侧栏相反）
      el.style.transform = `translate3d(${s.x}px, ${s.y}px, 0) scale(${1 + sq}, ${1 - sq * 0.34})`;
      el.style.borderRadius = `${15 + sq * 14}px`;
      const flow = flowRef?.current;
      if (flow) flow.style.transform = `translate3d(${s.flow}px, 0, 0)`;
      const tail = tailRef?.current;
      if (tail) {
        tail.style.transform = `translate3d(${s.tailX}px, ${s.y}px, 0) scale(${1 + sq * 0.9}, ${1 - sq * 0.2})`;
        tail.style.opacity = String(Math.min(0.55, 0.16 + sq * 0.9));
      }
    };

    const step = () => {
      const s = sim.current;
      // x / y 都走弹簧：这样换行后液态条能跟着指针上下跨行，而不是钉在按下那一行。
      s.vx = s.vx * SPRING_DAMP + (s.target - s.x) * SPRING_K;
      s.x += s.vx;
      s.vy = s.vy * SPRING_DAMP + (s.targetY - s.y) * SPRING_K;
      s.y += s.vy;
      s.tailVx = s.tailVx * TAIL_DAMP + (s.x - s.tailX) * TAIL_K;
      s.tailX += s.tailVx;
      s.flow += s.vx * FLOW_PER_V;
      const speed = Math.hypot(s.vx, s.vy);
      const want = Math.min(SQUASH_MAX, speed * SQUASH_PER_V);
      s.squash += (want - s.squash) * 0.34;
      paint();
      // 落点完全按指针实时二维位置判定——跨行时上下左右都能自由选到任意项，
      // 不再受「弹簧 x 目标 + 固定行」的限制。
      const best = hoverAt(s.pointerX, s.pointerY);
      if (best >= 0 && best !== s.hover) {
        const dir: -1 | 1 = best > s.hover ? 1 : -1;
        const rect = rectsRef.current[best];
        pushFx('splash', s.x + s.w / 2, rect ? rect.top + rect.height / 2 : s.y + s.h / 2, dir, 700);
        pushFx('wet', rect ? rect.left + rect.width / 2 : s.target + s.w / 2, rect ? rect.top + rect.height / 2 : s.y + s.h / 2, dir, 1000);
        s.hover = best;
        setHoverIndex(best);
      }
      lastTickRef.current = performance.now();
    };

    const loop = () => {
      step();
      rafRef.current = requestAnimationFrame(loop);
    };

    const startDrag = (pointerId: number) => {
      clearSelection();
      measure();
      const s = sim.current;
      const rects = rectsRef.current;
      const cur = rects[0];
      if (!cur) return;
      s.h = cur.height;
      s.w = cur.width;
      const pressedIndex = nearestIndex(pressRef.current?.x ?? 0, pressRef.current?.y ?? 0);
      const pressed = rects[pressedIndex] ?? cur;
      s.y = pressed.top;
      const startX = (pressRef.current?.x ?? 0) - nav.getBoundingClientRect().left + nav.scrollLeft - s.w / 2;
      s.vx = 0;
      s.vy = 0;
      s.tailVx = 0;
      s.squash = 0;
      s.flow = 0;
      s.target = Math.max(0, Math.min(s.max, startX));
      s.targetY = s.y;
      s.x = s.target;
      s.tailX = s.target;
      s.pointerX = pressRef.current?.x ?? 0;
      s.pointerY = pressRef.current?.y ?? 0;
      s.hover = hoverAt(s.pointerX - nav.getBoundingClientRect().left + nav.scrollLeft, s.pointerY - nav.getBoundingClientRect().top + nav.scrollTop);
      activeRef.current = true;
      suppressClickRef.current = true;
      const el = liquidRef.current;
      if (el) el.style.transition = 'none';
      const tail = tailRef?.current;
      if (tail) {
        tail.style.transition = 'none';
        tail.style.width = `${s.w * 0.66}px`;
        tail.style.height = `${s.h}px`;
      }
      paint();
      setDragging(true);
      setHoverIndex(null);
      try { navigator.vibrate?.(12); } catch { /* 忽略 */ }
      rafRef.current = requestAnimationFrame(loop);
      try { nav.setPointerCapture(pointerId); } catch { /* 忽略 */ }
    };

    const endDrag = (commit: boolean) => {
      if (!activeRef.current) return;
      activeRef.current = false;
      clearSelection();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      const s = sim.current;
      const rects = rectsRef.current;
      const idx = commit ? s.hover : -1;
      const rest = restBoxRef.current;
      const drop = rects[idx] ?? (rest.ready ? { top: rest.top, left: rest.left, width: rest.width, height: rest.height } : undefined);
      const el = liquidRef.current;
      const tail = tailRef?.current;
      if (el && drop) {
        el.style.transition = `transform calc(${SETTLE_MS}ms * var(--kk-motion)) cubic-bezier(0.34, 1.46, 0.64, 1), border-radius calc(${SETTLE_MS}ms * var(--kk-motion)) ease-out`;
        el.style.transform = `translate3d(${drop.left}px, ${drop.top}px, 0) scale(1, 1)`;
        el.style.borderRadius = '15px';
        if (tail) {
          tail.style.transition = `transform calc(${SETTLE_MS}ms * var(--kk-motion)) ease-out, opacity calc(${SETTLE_MS}ms * var(--kk-motion)) ease-out`;
          tail.style.transform = `translate3d(${drop.left + drop.width * 0.12}px, ${drop.top}px, 0) scale(1, 1)`;
          tail.style.opacity = '0';
        }
        if (idx >= 0) pushFx('splash', drop.left + drop.width / 2, drop.top + drop.height / 2, 1, 700);
      }
      setDragging(false);
      setHoverIndex(null);
      if (settleRef.current !== null) clearTimeout(settleRef.current);
      settleRef.current = window.setTimeout(() => {
        settleRef.current = null;
        const restNow = restBoxRef.current;
        const liquid = liquidRef.current;
        if (liquid) {
          liquid.style.transition = '';
          liquid.style.borderRadius = '';
          if (restNow.ready) liquid.style.transform = `translate3d(${restNow.left}px, ${restNow.top}px, 0)`;
        }
        const tailNode = tailRef?.current;
        if (tailNode) {
          tailNode.style.transition = '';
          tailNode.style.transform = '';
          tailNode.style.opacity = '';
          tailNode.style.width = '';
          tailNode.style.height = '';
        }
        const flowNode = flowRef?.current;
        if (flowNode) flowNode.style.transform = '';
      }, SETTLE_MS + 80);
      window.setTimeout(() => { suppressClickRef.current = false; }, 320);
      if (idx >= 0) commitRef.current(idx);
      try { navigator.vibrate?.(8); } catch { /* 忽略 */ }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (activeRef.current || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-tab-index]')) return;
      pressRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        startDrag(pressRef.current?.pointerId ?? e.pointerId);
      }, LONG_PRESS_MS);
    };

    const onPointerMove = (e: PointerEvent) => {
      const press = pressRef.current;
      const nr = nav.getBoundingClientRect();
      if (!activeRef.current) {
        if (!press) return;
        if (Math.abs(e.clientX - press.x) > MOVE_TOLERANCE || Math.abs(e.clientY - press.y) > MOVE_TOLERANCE) {
          clearTimer();
          pressRef.current = null;
        }
        return;
      }
      const s = sim.current;
      s.pointerX = e.clientX - nr.left + nav.scrollLeft;
      s.pointerY = e.clientY - nr.top + nav.scrollTop;
      // 水平目标钳在可拖范围；垂直目标钳在各行 top 之间，跟着指针跨行。
      s.target = Math.max(0, Math.min(s.max, s.pointerX - s.w / 2));
      s.targetY = Math.max(0, Math.min(s.maxY, s.pointerY - s.h / 2));
      if (performance.now() - lastTickRef.current > 40) step();
    };

    const onPointerUp = (e: PointerEvent) => {
      clearTimer();
      pressRef.current = null;
      if (!activeRef.current) return;
      e.preventDefault();
      const s = sim.current;
      const nr = nav.getBoundingClientRect();
      const px = e.clientX - nr.left + nav.scrollLeft;
      const py = e.clientY - nr.top + nav.scrollTop;
      s.pointerX = px;
      s.pointerY = py;
      s.target = Math.max(0, Math.min(s.max, px - s.w / 2));
      s.targetY = Math.max(0, Math.min(s.maxY, py - s.h / 2));
      s.hover = hoverAt(px, py);
      step();
      try { nav.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      endDrag(true);
    };

    const onPointerCancel = () => {
      clearTimer();
      pressRef.current = null;
      suppressClickRef.current = false;
      endDrag(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (activeRef.current) {
        suppressClickRef.current = false;
        endDrag(false);
      } else {
        clearTimer();
        pressRef.current = null;
      }
    };

    const onClickCapture = (e: MouseEvent) => {
      if (!suppressClickRef.current) return;
      e.preventDefault();
      e.stopPropagation();
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!activeRef.current) return;
      if (e.cancelable) e.preventDefault();
    };

    const onContextMenu = (e: Event) => {
      if (!activeRef.current && timerRef.current === null) return;
      e.preventDefault();
    };

    nav.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    nav.addEventListener('pointerup', onPointerUp);
    nav.addEventListener('pointercancel', onPointerCancel);
    nav.addEventListener('click', onClickCapture, true);
    nav.addEventListener('touchmove', onTouchMove, { passive: false });
    nav.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerup', onPointerUp);

    return () => {
      clearTimer();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (settleRef.current !== null) clearTimeout(settleRef.current);
      nav.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      nav.removeEventListener('pointerup', onPointerUp);
      nav.removeEventListener('pointercancel', onPointerCancel);
      nav.removeEventListener('click', onClickCapture, true);
      nav.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [navRef, liquidRef, tailRef, flowRef, restBoxRef, itemCount, fullEffects, enabled]);

  return { dragging, hoverIndex, fx, bindItem };
}
