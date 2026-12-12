import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import './knob-value-bubble.css';

/**
 * KnobValueBubble —— 按住滑动条时从圆球顶部浮起的「一滴」。
 *
 * 对齐 goo-slider 原版：
 * - 只有一个悬浮圆球（原版是 drop + knob 靠 goo filter 融合；这里不做滤镜，
 *   也没有多余的「颈部」形状——用户明确只要一个圆球）。
 * - 圆球的位置走弹簧、跟的是「连续进度」livePct，不是离散的 value：
 *   这样拖动时它跟着手指走，而不是按 step 一咔一咔地跳。
 * - 松手后回落到当前值的离散位置。
 * 每帧直接写 DOM transform，不触发 React 重渲染。
 */

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const SUB_DT = 1 / 480;
const MAX_SUB = 24;

/** 气泡只显示数值本身，不带单位；toFixed 去掉浮点尾数（0.14000000000000001 → 0.14） */
export const formatPlainNumber = (v: number): string => String(Number(v.toFixed(2)));

function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduce(mq.matches);
    const onChange = () => setReduce(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return reduce;
}

export interface KnobValueBubbleHandle {
  /** 连续进度变了但 React 没有重渲染时（如指针移动），手动唤醒弹簧 */
  wake: () => void;
}

export interface KnobValueBubbleProps {
  /** 是否按住 / 刚操作完；true 浮起，false 收回 */
  active: boolean;
  /** 离散的当前值（只决定气泡里的文字） */
  value: number;
  /** 数值格式化。界面外观面板传纯数字格式化，不带单位 */
  format: (value: number) => string;
  /**
   * 连续进度 0–100。rAF 每帧读这里的当前值作为弹簧目标，
   * 所以拖动时气泡跟手，而不是跟着按 step 跳的 value。
   */
  livePct: RefObject<number>;
  /** 用来量轨道宽度的元素（气泡与它同一坐标系） */
  measureRef: RefObject<HTMLElement | null>;
  /** 圆球中心所在的水平线，相对气泡宿主顶部（px） */
  centerY: number;
  /** 圆球中心距轨道两端的边距（px）。原生 range 是拇指半径，wake 是 0 */
  thumbInset?: number;
  /** 浮起高度（px） */
  rise?: number;
  /**
   * 是否连轨道填充 + 拇指一起自绘。原生 Slider 打开后，原生 thumb 会隐藏，
   * 由同一条弹簧驱动填充/拇指/气泡，三者位置永远一致；WakeSlider 有自己的竖条，不传。
   */
  drawTrack?: boolean;
}

export const KnobValueBubble = forwardRef<KnobValueBubbleHandle, KnobValueBubbleProps>(
  function KnobValueBubble(
    { active, value, format, livePct, measureRef, centerY, thumbInset = 0, rise = 42, drawTrack = false },
    ref,
  ) {
    const bubbleRef = useRef<HTMLSpanElement>(null);
    const fillRef = useRef<HTMLSpanElement>(null);
    const knobRef = useRef<HTMLSpanElement>(null);
    const reduce = usePrefersReducedMotion();

    const latest = useRef({ active, reduce });
    latest.current = { active, reduce };

    const st = useRef({
      x: 0,
      xv: 0,
      lift: 0,
      lv: 0,
      width: 0,
      last: 0,
      raf: 0,
      running: false,
      inited: false,
    });

    const refreshWidth = useCallback(() => {
      const el = measureRef.current;
      if (!el) return;
      const w = el.getBoundingClientRect().width;
      if (w) st.current.width = w;
    }, [measureRef]);

    const targetX = useCallback(() => {
      const { width } = st.current;
      const inset = clamp(thumbInset, 0, width / 2);
      const span = Math.max(0, width - inset * 2);
      return inset + (span * clamp(livePct.current, 0, 100)) / 100;
    }, [thumbInset, livePct]);

    const paint = useCallback(() => {
      const el = bubbleRef.current;
      if (!el) return;
      const s = st.current;
      const lift = clamp(s.lift, 0, 1.12);
      const scale = 0.45 + 0.55 * Math.min(1, lift * 1.25);
      const up = rise * lift;
      // 速度侧倾：液体被甩在身后的一点摆动，与原版 lean 同源
      const lean = clamp(s.xv / 1600, -0.5, 0.5);
      el.style.transform = `translate3d(${s.x.toFixed(2)}px, ${(-up).toFixed(2)}px, 0) rotate(${(lean * 0.6).toFixed(4)}rad) scale(${(scale * (1 + Math.abs(lean) * 0.12)).toFixed(4)}, ${(scale * (1 - Math.abs(lean) * 0.08)).toFixed(4)})`;
      // 只有圆球离开圆球后才显出数字，跟原版 (lift - 0.62) / 0.3 一致
      el.style.opacity = clamp((lift - 0.62) / 0.3, 0, 1).toFixed(3);
      // 自绘轨道：填充与拇指共用同一个弹簧 x，三者永不脱节
      const fill = fillRef.current;
      if (fill) fill.style.width = `${clamp(s.x, 0, st.current.width).toFixed(2)}px`;
      const knob = knobRef.current;
      if (knob) knob.style.transform = `translate3d(${s.x.toFixed(2)}px, 0, 0)`;
    }, [rise]);

    const tick = useCallback(
      (now: number) => {
        const s = st.current;
        const dt = Math.min(0.032, (now - s.last) / 1000 || 0);
        s.last = now;
        const tx = targetX();
        const upTarget = latest.current.active ? 1 : 0;
        const n = Math.min(MAX_SUB, Math.max(1, Math.ceil(dt / SUB_DT)));
        const h = dt / n;
        for (let i = 0; i < n; i += 1) {
          if (latest.current.reduce) {
            s.x = tx;
            s.xv = 0;
            s.lift = upTarget;
            s.lv = 0;
            continue;
          }
          // 位置：临界阻尼，跟手且没有回弹
          const wx = 34;
          const ax = wx * wx * (tx - s.x) - 2 * wx * s.xv;
          s.xv += ax * h;
          s.x += s.xv * h;
          // 升降：浮起带一点 bob，收回像滴落
          const wl = latest.current.active ? 15 : 19;
          const zl = latest.current.active ? 0.5 : 0.62;
          const al = wl * wl * (upTarget - s.lift) - 2 * zl * wl * s.lv;
          s.lv += al * h;
          s.lift += s.lv * h;
        }
        paint();
        const settled =
          Math.abs(s.x - tx) < 0.01 &&
          Math.abs(s.xv) < 0.01 &&
          Math.abs(s.lift - upTarget) < 0.001 &&
          Math.abs(s.lv) < 0.001;
        if (settled) {
          s.running = false;
          s.raf = 0;
          return;
        }
        s.raf = requestAnimationFrame(tickRef.current);
      },
      [paint, targetX],
    );

    const tickRef = useRef(tick);
    tickRef.current = tick;

    const kick = useCallback(() => {
      const s = st.current;
      refreshWidth();
      if (!s.inited) {
        s.inited = true;
        s.x = targetX();
      }
      if (latest.current.reduce) {
        if (s.raf) cancelAnimationFrame(s.raf);
        s.raf = 0;
        s.running = false;
        s.x = targetX();
        s.xv = 0;
        s.lift = latest.current.active ? 1 : 0;
        s.lv = 0;
        paint();
        return;
      }
      if (s.running) return;
      s.running = true;
      s.last = performance.now();
      s.raf = requestAnimationFrame((now) => tickRef.current(now));
    }, [paint, targetX, refreshWidth]);

    useImperativeHandle(ref, () => ({ wake: kick }), [kick]);

    const stop = useCallback(() => {
      const s = st.current;
      s.running = false;
      if (s.raf) cancelAnimationFrame(s.raf);
      s.raf = 0;
    }, []);

    // 量轨道宽度：首帧和尺寸变化时更新；首次拿到宽度时先把气泡放正
    useLayoutEffect(() => {
      const el = measureRef.current;
      if (!el) return undefined;
      const measure = () => {
        const w = el.getBoundingClientRect().width;
        if (!w) return;
        st.current.width = w;
        if (!st.current.inited) {
          st.current.inited = true;
          st.current.x = targetX();
          paint();
        }
      };
      measure();
      if (typeof ResizeObserver === 'undefined') return undefined;
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }, [measureRef, paint, targetX]);

    useEffect(() => {
      kick();
    }, [active, reduce, kick]);

    useEffect(() => stop, [stop]);

  return (
    <>
      {drawTrack ? (
        <span className="kk-goo-track" aria-hidden="true" style={{ top: `${centerY}px` }}>
          <span ref={fillRef} className="kk-goo-track__fill" />
        </span>
      ) : null}
      {drawTrack ? (
        <span
          ref={knobRef}
          className="kk-goo-track__knob"
          aria-hidden="true"
          style={{ top: `${centerY}px` }}
        />
      ) : null}
      <span
        ref={bubbleRef}
        className="kk-knob-bubble"
        style={{ top: `${centerY}px` }}
        aria-hidden="true"
      >
        <span className="kk-knob-bubble__num">{format(value)}</span>
      </span>
    </>
  );
  },
);

export default KnobValueBubble;
