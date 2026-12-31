import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { getPortalRoot } from '@/lib/portal-root';
import { useLocation, useNavigate } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, Compass, Lightbulb, X } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { useBrandTitle } from '@/hooks/use-brand-title';
import { closeTourUi, suppressTourEscape } from './product-tour-dom';
import { STEPS } from './product-tour-steps';
import { isEditableElement, setTourActive } from '@/lib/tour-state';

/* ------------------------------------------------------------------ *
 *  产品导览（Product Tour）
 *  - 首次设置密码后进入控制台自动弹出；设置页可手动重看
 *  - 高亮只画当前步骤真正可见的目标，目标未就位时绝不沿用上一步的框
 *  - 桌面端整个导览保持侧栏展开，避免每步开合把页面来回挤动；手机端只在讲导航时开抽屉
 *  - 结束 / 跳过后统一收起导览借用的弹层，并还原侧栏
 * ------------------------------------------------------------------ */

/**
 * 看过标记。v9 补齐了此前跳过的页面/按钮讲解、修正了跳页顺序，并让导览界面跟随外观设置；
 * 看过 v8 的用户也会再看一遍新版。
 */
const TOUR_KEY = 'kk-product-tour-v9';
/** 手动触发（设置页「重新查看」）用的自定义事件名 */
export const PRODUCT_TOUR_EVENT = 'kk:start-product-tour';

export function isProductTourSeen(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return !!localStorage.getItem(TOUR_KEY);
  } catch {
    return false;
  }
}

function markProductTourSeen(value: 'done' | 'skipped'): void {
  try {
    localStorage.setItem(TOUR_KEY, value);
  } catch {
    /* 隐私模式写不进就算了，下次还会弹 */
  }
}

/** 从任意位置手动开启导览（设置页调用） */
export function startProductTour(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(PRODUCT_TOUR_EVENT));
}

type Phase = 'idle' | 'welcome' | 'running';
type Rect = { top: number; left: number; width: number; height: number };
type HoleBox = { left: number; top: number; width: number; height: number };
type CardPos = { top: number; left: number };

const TOUR_ROOT = '.kk-tour-root';
const MARGIN = 12;
const GAP = 14;
const EDGE = 8;
const SIDEBAR_SETTLE_MS = 420;
const SIDEBAR_CLICK_GAP_MS = 460;
const ENTER_INTERVAL_MS = 160;
const CLEAN_INTERVAL_MS = 180;
/** 进入后持续幂等调用 enter 的时长：覆盖「先开菜单，下一拍才点选项」这类两段式操作 */
const ENTER_SETTLE_MS = 900;
const REVEAL_STABLE_MS = 160;
const REVEAL_FALLBACK_MS = 720;
const TARGET_TIMEOUT_MS = 6500;
const CARD_WIDTH_MAX = 352;

/* —— 侧边栏：只在真正需要时点一次，等过渡收尾后才测量 —— */
const sidebarToggle = () => document.querySelector<HTMLElement>('[data-tour="nav-toggle"]');
const sidebarIsOpen = () => sidebarToggle()?.getAttribute('aria-expanded') === 'true';
let sidebarTouchedAt = 0;
const DESKTOP_QUERY = '(min-width: 768px)';
const isDesktopNow = () =>
  typeof window !== 'undefined' && window.matchMedia(DESKTOP_QUERY).matches;

/**
 * 幂等确保侧栏状态。返回 ready 时状态已到位且过渡已经结束；waiting 表示下一拍再来。
 * 旧实现由 16ms tick 反复 click，React 还没来得及改 aria-expanded 就又被点回去，于是抽屉来回抖。
 */
function driveSidebar(desiredOpen: boolean): 'ready' | 'waiting' {
  const toggle = sidebarToggle();
  if (!toggle) return 'ready';
  const now = Date.now();
  if (sidebarIsOpen() === desiredOpen) {
    return now - sidebarTouchedAt >= SIDEBAR_SETTLE_MS ? 'ready' : 'waiting';
  }
  if (now - sidebarTouchedAt < SIDEBAR_CLICK_GAP_MS) return 'waiting';
  toggle.click();
  sidebarTouchedAt = now;
  return 'waiting';
}

/** 导览开始时侧栏的原始状态；桌面端结束要原样还回去，手机端抽屉一律收起。 */
let sidebarOpenAtStart = false;
function rememberSidebarState(): void {
  sidebarOpenAtStart = sidebarIsOpen();
}

/* —— 可见性 / 目标筛选 —— */
const focusGuardHits = new WeakMap<HTMLElement, { at: number; n: number }>();

/** 视觉上真的看得见吗：只认实际可命中的区域，且忽略导览自身这一层。 */
function isReallyVisible(el: HTMLElement, raw: DOMRect): boolean {
  const left = Math.max(1, raw.left);
  const top = Math.max(1, raw.top);
  const right = Math.min(window.innerWidth - 1, raw.right);
  const bottom = Math.min(window.innerHeight - 1, raw.bottom);
  if (right - left < 1 || bottom - top < 1) return false;
  // 取露在视口里的上 / 中 / 下、左 / 中 / 右共九个采样点：大容器中心可能被吸顶栏挡住，边缘仍可见。
  for (const fy of [0.5, 0.16, 0.84]) {
    for (const fx of [0.5, 0.2, 0.8]) {
      const x = left + (right - left) * fx;
      const y = top + (bottom - top) * fy;
      const nodes = document.elementsFromPoint(x, y);
      let coveredByTour = false;
      for (const node of nodes) {
        if (!(node instanceof Element)) continue;
        if (node.closest(TOUR_ROOT)) {
          coveredByTour = true;
          continue;
        }
        if (el === node || el.contains(node) || node.contains(el)) return true;
        break;
      }
      // 有些环境 elementsFromPoint 不包含 pointer-events:none 的层，这不影响下方目标。
      if (coveredByTour && nodes.length === 1) return false;
    }
  }
  return false;
}

function isRendered(el: HTMLElement): boolean {
  if (el.closest('[inert]')) return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
}

/**
 * 找目标候选：优先选择当前真正可见、露出面积最大的那个。
 * 如果目标只是滚到屏幕外（不是隐藏），也把它交出来，由后面的滚动步骤带进视野。
 */
function findTargetCandidate(selector: string): HTMLElement | null {
  let visible: { el: HTMLElement; area: number } | null = null;
  let offscreen: HTMLElement | null = null;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    if (!isRendered(el)) continue;
    const r = el.getBoundingClientRect();
    if (isReallyVisible(el, r)) {
      const w = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
      const area = w * h;
      if (!visible || area > visible.area) visible = { el, area };
      continue;
    }
    const fullyOut = r.bottom <= 0 || r.top >= window.innerHeight || r.right <= 0 || r.left >= window.innerWidth;
    if (fullyOut && findScrollParent(el) && !offscreen) offscreen = el;
  }
  return visible?.el ?? offscreen;
}

/** 目标所在的最近一个真正可滚动祖先。 */
function findScrollParent(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const cs = getComputedStyle(node);
    const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight + 4;
    const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && node.scrollWidth > node.clientWidth + 4;
    if (canY || canX) return node;
    node = node.parentElement;
  }
  const shell = el.closest<HTMLElement>('[data-kk-page-scroll]');
  if (shell && shell.scrollHeight > shell.clientHeight + 4) return shell;
  return null;
}

/** 只滚目标自己的滚动容器（不动 window / 背景），直接到位而非长动画，避免高亮框追着滚动跑。 */
function scrollTargetIntoView(el: HTMLElement): void {
  const scroller = findScrollParent(el);
  if (!scroller) return;
  const r = el.getBoundingClientRect();
  const v = scroller.getBoundingClientRect();
  const cs = getComputedStyle(scroller);
  const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 4;
  const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && scroller.scrollWidth > scroller.clientWidth + 4;
  let nextTop = scroller.scrollTop;
  let nextLeft = scroller.scrollLeft;
  if (canY) {
    const shown = Math.min(r.bottom, v.bottom) - Math.max(r.top, v.top);
    const need = r.top < v.top + 12 || r.bottom > v.bottom - 12 || shown < Math.min(r.height, 72);
    if (need) {
      const toTop = scroller.scrollTop + (r.top - v.top) - 28;
      const centered = scroller.scrollTop + (r.top - v.top) - (v.height / 2 - r.height / 2);
      const desired = r.height > v.height - 24 ? toTop : centered;
      nextTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, desired));
    }
  }
  if (canX && (r.left < v.left + 8 || r.right > v.right - 8)) {
    const centered = scroller.scrollLeft + (r.left - v.left) - (v.width / 2 - r.width / 2);
    nextLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, centered));
  }
  if (Math.abs(nextTop - scroller.scrollTop) < 2) nextTop = scroller.scrollTop;
  if (Math.abs(nextLeft - scroller.scrollLeft) < 2) nextLeft = scroller.scrollLeft;
  if (nextTop !== scroller.scrollTop || nextLeft !== scroller.scrollLeft) {
    scroller.scrollTo({ top: nextTop, left: nextLeft, behavior: 'auto' });
  }
}

function clampToViewport(r: Rect): Rect {
  const vw = typeof window === 'undefined' ? 1024 : window.innerWidth;
  const vh = typeof window === 'undefined' ? 768 : window.innerHeight;
  const top = Math.max(r.top, EDGE);
  const left = Math.max(r.left, EDGE);
  const bottom = Math.min(r.top + r.height, vh - EDGE);
  const right = Math.min(r.left + r.width, vw - EDGE);
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/**
 * 目标可能位于弹窗这类内部滚动容器中：它自己的矩形可以比容器高得多。
 * 只按视口裁剪会把滚出容器、其实根本看不见的部分也涂进高亮，因此再与每一层
 * 真正产生裁剪的祖先（hidden / clip / auto / scroll）做交集。
 */
function measureClippedRect(el: HTMLElement, raw: DOMRect): Rect {
  let left = raw.left;
  let top = raw.top;
  let right = raw.right;
  let bottom = raw.bottom;
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const cs = getComputedStyle(node);
    const clipX = /(hidden|clip|auto|scroll|overlay)/.test(cs.overflowX);
    const clipY = /(hidden|clip|auto|scroll|overlay)/.test(cs.overflowY);
    if (clipX || clipY) {
      const box = node.getBoundingClientRect();
      const clientLeft = box.left + node.clientLeft;
      const clientTop = box.top + node.clientTop;
      if (clipX) {
        left = Math.max(left, clientLeft);
        right = Math.min(right, clientLeft + node.clientWidth);
      }
      if (clipY) {
        top = Math.max(top, clientTop);
        bottom = Math.min(bottom, clientTop + node.clientHeight);
      }
    }
    node = node.parentElement;
  }
  return clampToViewport({
    top,
    left,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  });
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.top - b.top) < 0.6 && Math.abs(a.left - b.left) < 0.6
    && Math.abs(a.width - b.width) < 0.6 && Math.abs(a.height - b.height) < 0.6;
}

/** 从 from 起、沿 dir 方向找到第一个不被跳过的步骤下标；越界返回 -1 */
function resolveStep(from: number, dir: 1 | -1): number {
  let i = from;
  while (i >= 0 && i < STEPS.length) {
    if (!STEPS[i].skipIf?.()) return i;
    i += dir;
  }
  return -1;
}

/** **文字** → 高亮 */
function renderRich(text: string, keyBase: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, i) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) {
      return (
        <strong key={`${keyBase}-${i}`} className="kk-ink-plain font-semibold text-teal-700">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <span key={`${keyBase}-${i}`}>{part}</span>;
  });
}

/**
 * 卡片定位：优先放在高亮框外侧（下 → 上 → 右 → 左），不压住正在讲解的目标。
 * 若目标太大、四周都放不下，则退而选择与目标重叠面积最小的位置；任何情况下都夹在视口内。
 */
function placeCard(rect: Rect | null, pad: number, cw: number, ch: number, winW: number, winH: number): CardPos {
  const maxLeft = Math.max(MARGIN, winW - cw - MARGIN);
  const maxTop = Math.max(MARGIN, winH - ch - MARGIN);
  const clampX = (n: number) => Math.max(MARGIN, Math.min(maxLeft, n));
  const clampY = (n: number) => Math.max(MARGIN, Math.min(maxTop, n));
  if (!rect) return { left: clampX((winW - cw) / 2), top: clampY((winH - ch) / 2) };

  const hole = {
    left: rect.left - pad,
    top: rect.top - pad,
    right: rect.left + rect.width + pad,
    bottom: rect.top + rect.height + pad,
  };
  const holeW = hole.right - hole.left;
  const holeH = hole.bottom - hole.top;
  const cx = hole.left + holeW / 2;
  const cy = hole.top + holeH / 2;
  const raw: Array<[number, number]> = [
    [cx - cw / 2, hole.bottom + GAP], // below
    [cx - cw / 2, hole.top - GAP - ch], // above
    [hole.right + GAP, cy - ch / 2], // right
    [hole.left - GAP - cw, cy - ch / 2], // left
    [hole.right + GAP, hole.top],
    [hole.left - GAP - cw, hole.top],
    [hole.right + GAP, hole.bottom - ch],
    [hole.left - GAP - cw, hole.bottom - ch],
    [MARGIN, MARGIN],
    [maxLeft, MARGIN],
    [MARGIN, maxTop],
    [maxLeft, maxTop],
  ];
  let best: CardPos | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < raw.length; i += 1) {
    const left = clampX(raw[i][0]);
    const top = clampY(raw[i][1]);
    const overlapW = Math.max(0, Math.min(left + cw, hole.right) - Math.max(left, hole.left));
    const overlapH = Math.max(0, Math.min(top + ch, hole.bottom) - Math.max(top, hole.top));
    const overlap = overlapW * overlapH;
    const gapX = Math.max(hole.left - (left + cw), left - hole.right, 0);
    const gapY = Math.max(hole.top - (top + ch), top - hole.bottom, 0);
    const gap = Math.hypot(gapX, gapY);
    const tooClose = Math.max(0, GAP - gap);
    // 大面积重叠最不可接受；其次才是离目标太近。同等条件下靠前的方位优先。
    const score = overlap * 1e6 + tooClose * 1e4 + i * 0.01;
    if (score < bestScore) {
      bestScore = score;
      best = { left, top };
    }
  }
  return best ?? { left: clampX((winW - cw) / 2), top: clampY((winH - ch) / 2) };
}

function TourButton({
  children,
  onClick,
  tone = 'secondary',
  disabled = false,
  label,
  fullWidth = false,
}: {
  children: ReactNode;
  onClick: () => void;
  tone?: 'primary' | 'secondary' | 'quiet';
  disabled?: boolean;
  label?: string;
  fullWidth?: boolean;
}) {
  // 直接复用站内按钮组件：主按钮走「组件及按钮」渐变，次按钮走玻璃描边，
  // 悬停/聚焦/禁用/动效速度全部跟随外观设置，不再另写一套硬编码配色。
  const variant = tone === 'primary' ? 'default' : tone === 'quiet' ? 'ghost' : 'outline';
  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`kk-tour-button h-9 whitespace-nowrap px-3.5 text-[13px] font-semibold${fullWidth ? ' w-full' : ''}`}
    >
      {children}
    </Button>
  );
}

export function ProductTour() {
  const navigate = useNavigate();
  const location = useLocation();
  const t = useT();
  const brandTitle = useBrandTitle();

  const [phase, setPhase] = useState<Phase>('idle');
  const [stepIndex, setStepIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [cardVisible, setCardVisible] = useState(false);
  const [cardPos, setCardPos] = useState<CardPos | null>(null);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window === 'undefined' ? 1024 : window.innerWidth,
    h: typeof window === 'undefined' ? 768 : window.innerHeight,
  }));

  /**
   * 卡片/高亮框属于哪一步。setStepIndex 后的首次提交仍会暂时保留上一步的 state，
   * 因此渲染时必须校验所属步骤，不能把上一步的框或可见卡片带到新标题下面。
   */
  const shownStepRef = useRef<number | null>(null);
  const targetElRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const holeBoxRef = useRef<HoleBox | null>(null);
  const holeAnimRef = useRef<number | null>(null);
  /** 高亮洞的几何直接写 DOM：逐帧走 React state 会每帧重渲染整棵导览树并重算卡片毛玻璃 */
  const maskHoleRef = useRef<SVGRectElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const tourRootRef = useRef<HTMLDivElement>(null);
  const generationRef = useRef(0);
  const maxHeightRef = useRef<number | undefined>(undefined);
  const step = STEPS[stepIndex];
  maxHeightRef.current = step?.maxHeight;
  const total = STEPS.length;

  const measureRect = useCallback((el: HTMLElement): Rect => {
    const r = measureClippedRect(el, el.getBoundingClientRect());
    const cap = maxHeightRef.current;
    let height = r.height;
    if (cap && r.height > cap) {
      const overflowing = el.scrollHeight > el.clientHeight + 4;
      height = overflowing ? r.height : Math.min(cap, Math.max(el.scrollHeight, cap / 3));
    }
    return { ...r, height };
  }, []);

  /* —— 首次自动弹出（未看过时）—— */
  useEffect(() => {
    if (isProductTourSeen()) return;
    const timer = window.setTimeout(() => {
      setPhase((p) => {
        if (p !== 'idle') return p;
        generationRef.current += 1;
        rememberSidebarState();
        return 'welcome';
      });
    }, 650);
    return () => window.clearTimeout(timer);
  }, []);

  /* —— 手动触发（设置页）—— */
  useEffect(() => {
    const onStart = () => {
      generationRef.current += 1;
      rememberSidebarState();
      setStepIndex(0);
      setRect(null);
      shownStepRef.current = null;
      setCardVisible(false);
      setCardPos(null);
      targetElRef.current = null;
      setPhase('welcome');
    };
    window.addEventListener(PRODUCT_TOUR_EVENT, onStart);
    return () => window.removeEventListener(PRODUCT_TOUR_EVENT, onStart);
  }, []);

  /**
   * 结束、跳过、完成最后一步都走这里。
   * 关闭导览借用的所有浮层，并以少量重试抹平 React / Radix / antd 的异步退场；
   * 同时把桌面侧栏还原成开始前的状态（手机端一律收起抽屉）。重试带 generation 令牌，
   * 若用户马上重新开始导览，旧的清理不会误伤新导览。
   */
  const closeTour = useCallback(() => {
    const token = generationRef.current + 1;
    generationRef.current = token;
    closeTourUi(undefined);
    const restoreOpen = isDesktopNow() ? sidebarOpenAtStart : false;
    setPhase('idle');
    setRect(null);
    shownStepRef.current = null;
    setCardVisible(false);
    setCardPos(null);
    targetElRef.current = null;
    let attempts = 0;
    const sweep = () => {
      if (generationRef.current !== token) return;
      closeTourUi(undefined);
      const sidebarReady = driveSidebar(restoreOpen) === 'ready';
      attempts += 1;
      if (attempts < 8 || !sidebarReady) {
        if (attempts < 16) window.setTimeout(sweep, 140);
      }
    };
    sweep();
  }, []);

  const finish = useCallback(
    (result: 'done' | 'skipped') => {
      markProductTourSeen(result);
      closeTour();
    },
    [closeTour],
  );

  const beginTour = useCallback(() => {
    generationRef.current += 1;
    setRect(null);
    shownStepRef.current = null;
    setCardVisible(false);
    setCardPos(null);
    setStepIndex(0);
    setPhase('running');
  }, []);

  const hasNext = resolveStep(stepIndex + 1, 1) >= 0;
  const hasPrev = resolveStep(stepIndex - 1, -1) >= 0;

  const goNext = useCallback(() => {
    const next = resolveStep(stepIndex + 1, 1);
    if (next < 0) finish('done');
    else setStepIndex(next);
  }, [finish, stepIndex]);

  const goPrev = useCallback(() => {
    const prev = resolveStep(stepIndex - 1, -1);
    if (prev >= 0) setStepIndex(prev);
  }, [stepIndex]);

  /* —— 定位当前步骤目标 —— */
  useEffect(() => {
    if (phase !== 'running' || !step) return;
    if (step.route && location.pathname !== step.route) {
      navigate(step.route);
      return;
    }

    let cancelled = false;
    let timer = 0;
    let raf = 0;
    let trackTimer = 0;
    /** 目标位置稳定后降频巡检：原来的每帧 9 点命中检测会在高亮过渡时抢走主线程 */
    const TRACK_IDLE_MS = 160;
    let mode: 'locate' | 'track' | 'done' = 'locate';
    let startedAt = performance.now();
    let lastClean = -1e9;
    let lastEnter = -1e9;
    let enterUntil = -1e9;
    let fallbackShown = false;
    let warned = false;
    let trackingSince = 0;
    let lastKey = '';
    let lastChange = 0;
    let revealed = false;

    targetElRef.current = null;
    shownStepRef.current = null;
    setRect(null);
    setCardVisible(false);

    // 桌面端全程保持展开：导航项始终可见，页面也不会在每一步之间被侧栏开合反复挤动。
    // 手机端是覆盖式抽屉，只在讲解导航项时展开，其余步骤收起。
    const wantSidebarOpen = isDesktopNow() ? true : step.sidebar === 'open';

    const stopLoops = () => {
      window.clearTimeout(timer);
      window.clearTimeout(trackTimer);
      cancelAnimationFrame(raf);
    };

    /** 统一的幂等驱动：只在定位阶段或刚找到目标后的一小段时间调用，绝不每帧连点。 */
    const drive = (now: number) => {
      if (now - lastClean >= CLEAN_INTERVAL_MS) {
        lastClean = now;
        closeTourUi(step.surface);
      }
      if (now - lastEnter >= ENTER_INTERVAL_MS) {
        lastEnter = now;
        step.enter?.();
      }
    };

    const showFallback = () => {
      targetElRef.current = null;
      setRect(null);
      shownStepRef.current = stepIndex;
      setCardVisible(true);
      fallbackShown = true;
    };

    const backToLocate = (delay: number) => {
      if (cancelled) return;
      cancelAnimationFrame(raf);
      mode = 'locate';
      targetElRef.current = null;
      shownStepRef.current = null;
      setRect(null);
      setCardVisible(false);
      startedAt = performance.now();
      fallbackShown = false;
      revealed = false;
      lastKey = '';
      timer = window.setTimeout(locate, delay);
    };

    const track = () => {
      trackTimer = 0;
      if (cancelled || mode !== 'track') return;
      const el = targetElRef.current;
      const now = performance.now();
      if (!el || !document.contains(el)) {
        backToLocate(60);
        return;
      }
      const entering = now < enterUntil;
      if (entering) drive(now);
      // 高亮洞正在平滑过渡：跳过 9 点可见性采样，只低频确认目标还在
      if (!entering && holeAnimRef.current !== null) {
        trackTimer = window.setTimeout(track, TRACK_IDLE_MS);
        return;
      }
      const raw = el.getBoundingClientRect();
      const measured = measureRect(el);
      const seen = isReallyVisible(el, raw);
      if (!seen || measured.width < 1 || measured.height < 1) {
        // 允许极少量的过渡帧（弹层退场、滚动后重排）；超过宽限仍看不见就回到定位阶段重试，
        // 但绝不保留一个过期的高亮框。
        if (now - trackingSince > 320) backToLocate(70);
        else raf = requestAnimationFrame(track);
        return;
      }
      const key = `${measured.top.toFixed(1)}|${measured.left.toFixed(1)}|${measured.width.toFixed(1)}|${measured.height.toFixed(1)}`;
      let fast = entering || !revealed;
      if (key !== lastKey) {
        lastKey = key;
        lastChange = now;
        setRect((prev) => (sameRect(prev, measured) ? prev : measured));
        fast = true;
      } else if (!revealed && now - lastChange >= REVEAL_STABLE_MS) {
        revealed = true;
        shownStepRef.current = stepIndex;
        setCardVisible(true);
        fast = false;
      }
      if (fast) raf = requestAnimationFrame(track);
      else trackTimer = window.setTimeout(track, TRACK_IDLE_MS);
    };

    const locate = () => {
      if (cancelled || mode !== 'locate') return;
      const now = performance.now();
      drive(now);

      const sidebarState = driveSidebar(wantSidebarOpen);
      if (sidebarState !== 'ready') {
        timer = window.setTimeout(locate, 64);
        return;
      }

      if (!step.target || step.center) {
        mode = 'done';
        targetElRef.current = null;
        setRect(null);
        shownStepRef.current = stepIndex;
        setCardVisible(true);
        return;
      }

      let el: HTMLElement | null = null;
      try {
        el = findTargetCandidate(step.target);
      } catch {
        el = null;
      }
      if (!el) {
        if (!fallbackShown && now - startedAt >= REVEAL_FALLBACK_MS) {
          // 目标还在加载 / 等数据：先居中显示当前步骤说明，绝不借上一步的位置来画框。
          showFallback();
        }
        if (now - startedAt >= TARGET_TIMEOUT_MS) {
          mode = 'done';
          if (!warned) {
            warned = true;
            console.warn(
              `[tour] 步骤「${step.id}」找不到可高亮的目标：${step.target}`
              + '（锚点是否真的渲染进了 DOM？包一层自定义组件却没透传 props 是最常见的坑）',
            );
          }
          if (!fallbackShown) showFallback();
          return;
        }
        timer = window.setTimeout(locate, 84);
        return;
      }

      // 即使目标已经露出一部分，也把它在自己的滚动容器里对齐：
      // 高出可视区的表单会尽量从顶部展示，矮目标则完整居中，避免只露出半截。
      scrollTargetIntoView(el);
      targetElRef.current = el;
      mode = 'track';
      trackingSince = performance.now();
      enterUntil = trackingSince + ENTER_SETTLE_MS;
      lastKey = '';
      lastChange = 0;
      revealed = false;
      // 若之前显示的是居中兜底卡，先藏一下；等目标位置稳住再亮出与高亮对应的说明。
      if (fallbackShown) {
        shownStepRef.current = null;
        setCardVisible(false);
        setRect(null);
        fallbackShown = false;
      }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(track);
    };

    locate();

    return () => {
      cancelled = true;
      stopLoops();
    };
  }, [phase, stepIndex, step, location.pathname, measureRect, navigate]);

  /* —— 视口变化：重新测量目标并更新卡片边界 —— */
  useEffect(() => {
    if (phase !== 'running') return;
    const onViewport = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
      const el = targetElRef.current;
      if (el && document.contains(el)) {
        const next = measureRect(el);
        setRect((prev) => (sameRect(prev, next) ? prev : next));
      }
    };
    window.addEventListener('resize', onViewport);
    window.visualViewport?.addEventListener('resize', onViewport);
    return () => {
      window.removeEventListener('resize', onViewport);
      window.visualViewport?.removeEventListener('resize', onViewport);
    };
  }, [phase, measureRect]);

  /* —— 导览期间广播活动状态（弹窗据此不再自动抢焦点）—— */
  useEffect(() => {
    setTourActive(phase !== 'idle');
  }, [phase]);
  useEffect(() => () => setTourActive(false), []);

  /* —— 导览期间不让底层输入框拿到焦点（手机软键盘会把卡片挤出屏幕）—— */
  useEffect(() => {
    if (phase === 'idle') return;
    const cur = document.activeElement;
    if (cur instanceof HTMLElement && isEditableElement(cur) && !cur.closest(TOUR_ROOT)) cur.blur();
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (!isEditableElement(el) || el?.closest(TOUR_ROOT)) return;
      const now = Date.now();
      const rec = focusGuardHits.get(el as HTMLElement);
      if (rec && now - rec.at < 600) {
        rec.n += 1;
        rec.at = now;
        if (rec.n > 3) return;
      } else {
        focusGuardHits.set(el as HTMLElement, { at: now, n: 1 });
      }
      el?.blur();
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [phase]);

  /* —— 键盘：Esc 跳过、← → / Enter 翻页（按钮获得焦点时 Enter 走原生点击）—— */
  useEffect(() => {
    if (phase !== 'running') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape') {
        if (suppressTourEscape) return;
        e.preventDefault();
        finish('skipped');
        return;
      }
      const focused = e.target instanceof HTMLElement ? e.target : null;
      if (focused?.closest(TOUR_ROOT) && focused.closest('button,a,input,textarea,select')) return;
      if (e.key === 'ArrowRight' || e.key === 'Enter') {
        e.preventDefault();
        goNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase, finish, goNext, goPrev]);

  const vw = viewport.w;
  const cardWidth = Math.min(step?.cardWidth ?? CARD_WIDTH_MAX, Math.max(240, vw - MARGIN * 2));
  const pad = step?.padding ?? 8;
  const visibleHere = cardVisible && shownStepRef.current === stepIndex;

  /* —— 高亮洞绘制：直接改 DOM 属性，不经过 React 重渲染 —— */
  const paintHole = useCallback((box: HoleBox | null) => {
    const maskRect = maskHoleRef.current;
    const ring = highlightRef.current;
    const empty = !box || box.width <= 0.5 || box.height <= 0.5;
    if (maskRect) {
      if (empty || !box) {
        maskRect.setAttribute('width', '0');
        maskRect.setAttribute('height', '0');
      } else {
        maskRect.setAttribute('x', box.left.toFixed(2));
        maskRect.setAttribute('y', box.top.toFixed(2));
        maskRect.setAttribute('width', box.width.toFixed(2));
        maskRect.setAttribute('height', box.height.toFixed(2));
        maskRect.setAttribute('rx', Math.min(18, box.width / 2, box.height / 2).toFixed(2));
      }
    }
    if (ring) {
      if (empty || !box) {
        ring.style.display = 'none';
        ring.style.opacity = '0';
      } else {
        ring.style.display = 'block';
        ring.style.opacity = '1';
        ring.style.left = `${box.left}px`;
        ring.style.top = `${box.top}px`;
        ring.style.width = `${box.width}px`;
        ring.style.height = `${box.height}px`;
        ring.style.borderRadius = `${Math.min(18, box.width / 2, box.height / 2)}px`;
      }
    }
  }, []);

  /* —— 高亮洞动画：全屏暗场常驻，切换步骤时只让圆角洞平滑移到下一个目标 —— */
  useLayoutEffect(() => {
    if (phase !== 'running') return;
    // 还在定位下一步目标：保留旧洞不动（暗场不会一明一暗），等新目标就位后再过渡
    if (!visibleHere) return;
    const next: HoleBox | null = rect
      ? {
          left: rect.left - pad,
          top: rect.top - pad,
          width: Math.max(0, rect.width + pad * 2),
          height: Math.max(0, rect.height + pad * 2),
        }
      : null;
    if (holeAnimRef.current !== null) {
      cancelAnimationFrame(holeAnimRef.current);
      holeAnimRef.current = null;
      tourRootRef.current?.classList.remove('kk-tour-moving');
    }
    const markMoving = (on: boolean) => tourRootRef.current?.classList.toggle('kk-tour-moving', on);
    const apply = (box: HoleBox | null) => {
      holeBoxRef.current = box;
      paintHole(box);
    };
    const from = holeBoxRef.current;
    // 性能模式（低配档）/ 系统减弱动效：直接落位；完整特效档才走平滑过渡
    const lowTier = document.documentElement.classList.contains('kk-lowtier');
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const motion = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--kk-motion')) || 1;
    if (lowTier || reduceMotion || motion <= 0) {
      apply(next);
      return;
    }
    const same = (a: HoleBox, b: HoleBox) =>
      Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5
      && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
    if (!next) {
      if (!from) return;
      // 没有高亮目标（居中说明 / 兜底卡）：把洞口就地收拢消失，而不是整屏闪一下
      const cx = from.left + from.width / 2;
      const cy = from.top + from.height / 2;
      const duration = Math.max(160, 220 * motion);
      const start = performance.now();
      markMoving(true);
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / duration);
        const e = 1 - Math.pow(1 - t, 3);
        if (t < 1) {
          apply({
            left: from.left + (cx - from.left) * e,
            top: from.top + (cy - from.top) * e,
            width: from.width * (1 - e),
            height: from.height * (1 - e),
          });
          holeAnimRef.current = requestAnimationFrame(tick);
        } else {
          holeAnimRef.current = null;
          markMoving(false);
          apply(null);
        }
      };
      holeAnimRef.current = requestAnimationFrame(tick);
      return;
    }
    if (!from) { apply(next); return; }
    if (same(from, next)) { apply(next); return; }
    const duration = Math.max(200, 360 * motion);
    const start = performance.now();
    markMoving(true);
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      // easeInOutCubic：起步和收尾都柔，是「挪过去」而不是闪过去
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      if (t < 1) {
        apply({
          left: from.left + (next.left - from.left) * e,
          top: from.top + (next.top - from.top) * e,
          width: from.width + (next.width - from.width) * e,
          height: from.height + (next.height - from.height) * e,
        });
        holeAnimRef.current = requestAnimationFrame(tick);
      } else {
        holeAnimRef.current = null;
        markMoving(false);
        apply(next);
      }
    };
    holeAnimRef.current = requestAnimationFrame(tick);
  }, [phase, visibleHere, rect, pad, paintHole]);

  /* —— 离开运行态、卸载或视口尺寸变化时清掉高亮洞动画与过渡态 —— */
  useEffect(() => {
    if (phase === 'running') return;
    if (holeAnimRef.current !== null) {
      cancelAnimationFrame(holeAnimRef.current);
      holeAnimRef.current = null;
    }
    tourRootRef.current?.classList.remove('kk-tour-moving');
    holeBoxRef.current = null;
    paintHole(null);
  }, [phase, paintHole]);
  useEffect(() => () => {
    if (holeAnimRef.current !== null) cancelAnimationFrame(holeAnimRef.current);
  }, []);

  /* —— 卡片位置跟随高亮框 / 视口 / 当前文案高度 —— */
  useLayoutEffect(() => {
    if (phase !== 'running') return;
    const card = cardRef.current;
    if (!card) return;
    const cw = card.offsetWidth || cardWidth;
    const ch = card.offsetHeight || 240;
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    const next = placeCard(rect, pad, cw, ch, winW, winH);
    setCardPos((prev) => (prev && Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.top - next.top) < 0.5 ? prev : next));
  }, [phase, stepIndex, step, rect, pad, cardWidth, viewport.w, viewport.h]);

  if (phase === 'idle') return null;

  const progress = Math.round(((stepIndex + 1) / total) * 100);
  const overlayZ = 2147483000;

  /* —— 欢迎弹窗 —— */
  if (phase === 'welcome') {
    return createPortal(
      <div
        className="kk-tour-root flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        style={{ position: 'fixed', inset: 0, zIndex: overlayZ, pointerEvents: 'auto' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="kk-tour-title"
          className="kk-tour-card kk-tour-surface w-full max-w-sm overflow-hidden rounded-[1.35rem] p-6 text-slate-800"
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="flex flex-col items-center text-center">
            <span className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-teal-500/15 text-teal-600">
              <Compass className="h-7 w-7" />
            </span>
            <h2 id="kk-tour-title" className="text-xl font-bold tracking-tight text-slate-800">
              {t('tour.welcomeTitle', { brand: brandTitle })}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
              {t('tour.welcomeP1')}
              <strong className="kk-ink-plain font-semibold text-teal-700">{t('tour.welcomeTour')}</strong>
              {t('tour.welcomeP2')}
              <strong className="kk-ink-plain font-semibold text-teal-700">{t('tour.welcomeOrder')}</strong>
              {t('tour.welcomeP3')}
            </p>
          </div>
          <div className="mt-6 grid grid-cols-2 gap-3">
            <TourButton fullWidth onClick={() => finish('skipped')}>{t('tour.skipBtn')}</TourButton>
            <TourButton fullWidth tone="primary" onClick={beginTour}>{t('tour.startBtn')}</TourButton>
          </div>
        </div>
      </div>,
      getPortalRoot(),
    );
  }

  /* —— 运行中：常驻暗场 + 可平滑移动的圆角高亮洞 + 说明卡 —— */
  const hole = rect ? {
    left: rect.left - pad,
    top: rect.top - pad,
    width: rect.width + pad * 2,
    height: rect.height + pad * 2,
  } : null;

  return createPortal(
    <div
      ref={tourRootRef}
      className="kk-tour-root"
      data-tour-step-id={step.id}
      data-tour-target={step.target ?? ''}
      data-tour-ready={visibleHere && cardPos ? '1' : '0'}
      data-tour-highlighted={hole && visibleHere ? '1' : '0'}
      style={{ position: 'fixed', inset: 0, zIndex: overlayZ, overflow: 'hidden', pointerEvents: 'auto' }}
      aria-live="polite"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 捕获层：透明，只负责屏蔽底层交互；暗场由下面常驻遮罩统一绘制 */}
      <div
        aria-hidden
        className="absolute inset-0 cursor-default"
        onClick={(e) => e.stopPropagation()}
      />

      {/*
        常驻暗场 + 圆角高亮洞（SVG mask）：遮罩本体始终存在、浓度恒定，
        切换步骤时只过渡洞口位置，不再把整屏暗场拆掉重画，杜绝一明一暗的闪烁。
        洞的几何由 paintHole 直接写 DOM，逐帧不经过 React 重渲染。
      */}
      <svg
        aria-hidden
        focusable="false"
        className="pointer-events-none absolute inset-0 h-full w-full"
      >
        <defs>
          <mask
            id="kk-tour-dim-mask"
            maskUnits="userSpaceOnUse"
            x={0}
            y={0}
            width={viewport.w}
            height={viewport.h}
          >
            <rect x={0} y={0} width={viewport.w} height={viewport.h} fill="#fff" />
            <rect
              ref={maskHoleRef}
              x={-9999}
              y={-9999}
              width={0}
              height={0}
              rx={0}
              fill="#000"
            />
          </mask>
        </defs>
        <rect
          x={0}
          y={0}
          width={viewport.w}
          height={viewport.h}
          fill="#000"
          fillOpacity={0.66}
          mask="url(#kk-tour-dim-mask)"
        />
      </svg>

      {/* 高亮描边：几何同样由 paintHole 直接驱动 */}
      <div
        ref={highlightRef}
        aria-hidden
        className="kk-tour-highlight"
        style={{
          position: 'absolute',
          display: 'none',
          opacity: 0,
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          border: '2px solid rgb(var(--kk-comp-rgb))',
          boxShadow: '0 0 0 1px rgb(var(--kk-hi-base) / 0.55) inset',
          pointerEvents: 'none',
          boxSizing: 'border-box',
        }}
      />

      {/* 说明卡片：复用导览浮层材质，悬浮层透明度 / 模糊度 / 阴影 / 配色 / 动效全部跟随外观设置 */}
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="kk-tour-title"
        aria-describedby="kk-tour-body"
        className="kk-tour-card kk-tour-surface no-scrollbar absolute flex flex-col overflow-y-auto rounded-[1.25rem] p-4 text-slate-800 sm:p-5"
        onMouseDown={(e) => e.preventDefault()}
        style={{
          width: cardWidth,
          maxHeight: 'calc(100dvh - 24px)',
          top: cardPos?.top ?? -9999,
          left: cardPos?.left ?? -9999,
          opacity: visibleHere && cardPos ? 1 : 0,
          transform: visibleHere && cardPos ? 'translateY(0)' : 'translateY(4px)',
          pointerEvents: visibleHere && cardPos ? 'auto' : 'none',
          transition: 'opacity calc(.16s * var(--kk-motion, 1)) ease, transform calc(.16s * var(--kk-motion, 1)) ease',
          boxSizing: 'border-box',
        }}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-teal-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-teal-700">
            {t('tour.stepLabel', { n: stepIndex + 1, total })}
          </span>
          <button
            type="button"
            onClick={() => finish('skipped')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-white/40 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600"
            aria-label={t('tour.closeTourAria')}
            title={t('tour.skipBtn')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <h3 id="kk-tour-title" className="text-base font-bold tracking-tight text-slate-800">
          {step ? t(step.title, { brand: brandTitle }) : ''}
        </h3>
        <div id="kk-tour-body" className="mt-1.5 space-y-1.5">
          {step?.body.map((line, i) => (
            <p key={i} className="text-[13px] leading-relaxed text-slate-600">
              {renderRich(t(line, { brand: brandTitle }), `l${i}`)}
            </p>
          ))}
        </div>

        {step?.callout ? (
          <div
            className={step.callout.tone === 'warn'
              ? 'kk-ink-plain mt-3 flex items-start gap-2 rounded-xl border border-amber-300/50 bg-amber-500/10 px-3 py-2 text-[12.5px] leading-relaxed text-amber-800'
              : 'kk-ink-plain mt-3 flex items-start gap-2 rounded-xl border border-teal-500/25 bg-teal-500/10 px-3 py-2 text-[12.5px] leading-relaxed text-teal-800'}
          >
            {step.callout.tone === 'warn' ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            ) : (
              <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-teal-600" />
            )}
            <span>{renderRich(t(step.callout.text, { brand: brandTitle }), 'co')}</span>
          </div>
        ) : null}

        {/* 进度条 */}
        <div className="mt-3.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-500/20">
          <div className="h-full rounded-full bg-teal-500" style={{ width: `${progress}%` }} />
        </div>

        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
          <TourButton tone="quiet" onClick={() => finish('skipped')}>{t('tour.skipBtn')}</TourButton>
          <div className="flex items-center gap-2">
            <TourButton onClick={goPrev} disabled={!hasPrev}>
              <ArrowLeft className="h-3.5 w-3.5" />
              {t('tour.prevBtn')}
            </TourButton>
            <TourButton tone="primary" onClick={goNext}>
              {hasNext ? (
                <>
                  {t('tour.nextBtn')}
                  <ArrowRight className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  {t('tour.doneBtn')}
                  <Check className="h-3.5 w-3.5" />
                </>
              )}
            </TourButton>
          </div>
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}
