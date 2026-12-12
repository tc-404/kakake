import * as React from 'react';
import { cn } from '@/lib/utils';
import {
  KnobValueBubble,
  formatPlainNumber,
  type KnobValueBubbleHandle,
} from '@/components/knob-value-bubble';

/** 判定手势方向前要跨过的位移（px）：小于它一律当作「手指还没动」 */
const GESTURE_SLOP = 6;

/** 拇指直径（px），与 .kk-slider::-webkit-slider-thumb 的 1.15rem 对齐 */
const THUMB_SIZE = 18;

/** 触摸按下点到拇指中心的容许偏差（px）：手指没有鼠标那么准，给足一点 */
const THUMB_GRAB = 26;

/** 原生 range 热区高度 1.75rem = 28px，圆球中心在这条线的中点 */
const TRACK_CENTER_Y = 14;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export interface SliderProps {
  id?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onValueChange: (value: number) => void;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
  /** 读屏用的可读值，如 “1.0 倍” */
  valueText?: string;
  /**
   * 按住拇指时从圆球顶部浮起当前数值气泡，并切到弹簧驱动的丝滑轨道。
   * 默认关，只在界面外观面板开启，避免影响其它页面已有的滑动条。
   */
  showValueBubble?: boolean;
}

/**
 * 触摸滑动条。
 *
 * 默认：原生 range 输入 + 玻璃质感样式（.kk-slider），指针 / 触摸拖动、
 * 键盘方向键、读屏都直接可用；已填充比例通过 --kk-slider-fill 交给 CSS 画。
 *
 * showValueBubble：切到 goo-slider 式表现——原生 thumb/track 视觉隐藏，
 * 自绘的填充 + 拇指 + 数值圆球由同一条弹簧追「指针的连续位置」，
 * 所以拖动丝滑、不按 step 一咔一咔；而 value 仍按 step 离散提交给上层。
 */
export const Slider = React.forwardRef<HTMLInputElement, SliderProps>(
  (
    {
      id,
      min,
      max,
      step,
      value,
      onValueChange,
      disabled,
      className,
      valueText,
      showValueBubble = false,
      ...rest
    },
    ref,
  ) => {
    const span = max - min;
    const pct = span > 0 ? Math.min(100, Math.max(0, ((value - min) / span) * 100)) : 0;

    /** 气泡宿主：量它当作轨道宽度；livePct 是「连续进度」，弹簧每帧读它 */
    const hostRef = React.useRef<HTMLSpanElement>(null);
    const livePct = React.useRef(pct);
    const bubbleRef = React.useRef<KnobValueBubbleHandle>(null);
    const dragging = React.useRef(false);
    const [bubbleActive, setBubbleActive] = React.useState(false);
    const bubbleTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const valueRef = React.useRef(value);
    valueRef.current = value;
    const wakeTrack = React.useCallback(() => bubbleRef.current?.wake(), []);

    /*
     * 关键：拖拽中绝不能把 livePct 同步回离散的 pct。
     * onChange 会触发上层重渲染，若此时把连续位置覆盖成 step 档位，
     * 就会退回「一咔一咔」。拖拽中只允许 pointermove 写 livePct；
     * 松手 / 键盘改值才在下面重新对齐到离散档位。
     */
    React.useEffect(() => {
      if (!dragging.current) {
        livePct.current = pct;
        wakeTrack();
      }
    }, [pct, wakeTrack]);

    const clearBubbleTimer = React.useCallback(() => {
      if (bubbleTimer.current) {
        clearTimeout(bubbleTimer.current);
        bubbleTimer.current = null;
      }
    }, []);

    /** 键盘改值时让气泡短暂浮起（对齐 goo-slider：键盘操作也显示一下数值） */
    const pulseBubble = React.useCallback(() => {
      if (!showValueBubble || disabled) return;
      setBubbleActive(true);
      clearBubbleTimer();
      bubbleTimer.current = setTimeout(() => setBubbleActive(false), 700);
    }, [showValueBubble, disabled, clearBubbleTimer]);

    React.useEffect(() => clearBubbleTimer, [clearBubbleTimer]);

    /** 由指针位置算连续进度：扣掉两端拇指半径，与浏览器排布 range 的方式一致 */
    const trackLivePct = React.useCallback((el: HTMLInputElement, clientX: number) => {
      const rect = el.getBoundingClientRect();
      const usable = Math.max(0, rect.width - THUMB_SIZE);
      return clamp(((clientX - rect.left - THUMB_SIZE / 2) / (usable || 1)) * 100, 0, 100);
    }, []);

    /**
     * 触摸手势方向锁。
     *
     * 手机上滑动条是整行铺满的，手指上下滚页面时很容易扫到它，而原生 range
     * 会把这段位移按 x 分量算成改值；外加「轻点轨道一下就跳到那个位置」——
     * 两者合起来就是用户反馈的「明明没想调，值却自己变了」。
     * CSS 的 touch-action: pan-y 只挡得住纯竖向手势，斜着划和轻点都挡不住，
     * 所以这里再补一道：按下后先等手指跨过 GESTURE_SLOP，
     * 判成竖向 → 本次手势作废，并把按下瞬间那几像素已经改动的值退回去；
     * 一直没跨过 → 说明是轻点，直接忽略这次跳值。
     * 鼠标与键盘不受任何影响，照样可以点轨道跳值、按方向键微调。
     */
    const gesture = React.useRef<{
      x: number;
      y: number;
      start: number;
      decided: boolean;
      vertical: boolean;
      touch: boolean;
      outside: boolean;
    } | null>(null);

    /**
     * 触摸按下点是否落在拇指外。
     *
     * 手机上轨道是整行铺满的，而原生 range 按在哪儿拇指就跳到哪儿——
     * 手指扫过这一行的任何位置都会被它抓走。所以触摸端只认拇指附近那一段，
     * 按在轨道别处一律当作没碰到。桌面鼠标不受限，仍可点轨道任意处跳值。
     */
    const isOutsideThumb = (el: HTMLInputElement, clientX: number): boolean => {
      const rect = el.getBoundingClientRect();
      // 拇指可移动的区间要扣掉自身宽度，和浏览器排布 range 的方式一致
      const usable = Math.max(0, rect.width - THUMB_SIZE);
      const centerX = rect.left + THUMB_SIZE / 2 + usable * (pct / 100);
      return Math.abs(clientX - centerX) > THUMB_GRAB;
    };

    const input = (
      <input
        ref={ref}
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={rest['aria-label']}
        aria-valuetext={valueText}
        onPointerDown={(e) => {
          const touch = e.pointerType === 'touch';
          gesture.current = {
            x: e.clientX,
            y: e.clientY,
            start: value,
            decided: false,
            vertical: false,
            touch,
            outside: touch && isOutsideThumb(e.currentTarget, e.clientX),
          };
          const valid = !touch || !gesture.current.outside;
          if (showValueBubble && !disabled && valid) {
            clearBubbleTimer();
            setBubbleActive(true);
            dragging.current = true;
            // 鼠标点轨道任意处都会跳值，连续目标立刻跟到指针；
            // 触摸从拇指当前位置起步，等方向判定后再跟随
            if (!touch) {
              livePct.current = trackLivePct(e.currentTarget, e.clientX);
              wakeTrack();
            }
          }
        }}
        onPointerMove={(e) => {
          const g = gesture.current;
          if (showValueBubble && dragging.current) {
            if (!g?.touch) {
              // 鼠标 / 笔：连续跟随指针，弹簧让它丝滑不跳档
              livePct.current = trackLivePct(e.currentTarget, e.clientX);
              wakeTrack();
            } else if (g.decided && !g.vertical && !g.outside) {
              livePct.current = trackLivePct(e.currentTarget, e.clientX);
              wakeTrack();
            }
          }
          if (!g || g.decided || !g.touch || g.outside) return;
          const dx = Math.abs(e.clientX - g.x);
          const dy = Math.abs(e.clientY - g.y);
          if (dx < GESTURE_SLOP && dy < GESTURE_SLOP) return;
          g.decided = true;
          g.vertical = dy > dx;
          // 判成竖向：已经滚出去的几像素退回到按下前的值
          if (g.vertical && value !== g.start) onValueChange(g.start);
          if (g.vertical && showValueBubble) setBubbleActive(false);
        }}
        onPointerUp={() => {
          gesture.current = null;
          dragging.current = false;
          if (showValueBubble) {
            clearBubbleTimer();
            // 松手后连续目标回到离散档位，气泡与拇指一起吸附到最终值
            const v = valueRef.current;
            livePct.current = span > 0 ? clamp(((v - min) / span) * 100, 0, 100) : 0;
            wakeTrack();
            // 气泡「滴」回去，留一点点余韵
            bubbleTimer.current = setTimeout(() => setBubbleActive(false), 180);
          }
        }}
        onPointerCancel={() => {
          gesture.current = null;
          dragging.current = false;
          if (showValueBubble) setBubbleActive(false);
        }}
        onChange={(e) => {
          const g = gesture.current;
          // 按在拇指外（手指扫过轨道）、竖向手势（在滚页面）、触摸轻点，都不改值
          if (g && g.touch && (g.outside || !g.decided || g.vertical)) return;
          const next = Number(e.target.value);
          onValueChange(next);
          // 没有指针手势 = 键盘改值，补一个短暂气泡；连续目标由 pct effect 对齐
          if (!g) pulseBubble();
        }}
        className={cn(
          'kk-slider',
          showValueBubble && 'kk-slider--goo w-full',
          !showValueBubble && className,
        )}
        style={{ '--kk-slider-fill': `${pct}%` } as React.CSSProperties}
      />
    );

    if (!showValueBubble) return input;

    return (
      <span ref={hostRef} className={cn('relative flex items-center', className)}>
        {input}
        <KnobValueBubble
          ref={bubbleRef}
          active={!disabled && bubbleActive}
          value={value}
          format={formatPlainNumber}
          livePct={livePct}
          measureRef={hostRef}
          centerY={TRACK_CENTER_Y}
          thumbInset={THUMB_SIZE / 2}
          drawTrack
        />
      </span>
    );
  },
);
Slider.displayName = 'Slider';
