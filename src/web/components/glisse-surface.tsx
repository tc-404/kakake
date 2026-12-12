import { Glass } from 'glisse';
import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  cloneElement,
  isValidElement,
} from 'react';
import { useSyncExternalStore } from 'react';
import { cn } from '@/lib/utils';
import { getDeviceTier, subscribeDeviceTier } from '@/lib/device-tier';

/**
 * 用户指定的图标写法：一条 path 就是一个图标，stroke 走 currentColor，
 * 尺寸与颜色交给外层（glisse 与本项目都不允许写死 svg 内部的尺寸）。
 *
 * 现有 lucide 图标是多元素组合（rect / circle / path），不适合这条路径；
 * 导航图标因此单独定义成单条 path（见 lib/glisse-glyphs.ts）。
 */
export function glyph(d: string) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/** glyph() 产出的是 svg 元素而非组件，尺寸类只能 clone 后补到 className 上 */
export function withIconClass(icon: ReactNode, className: string): ReactNode {
  if (isValidElement(icon) && icon.type === 'svg') {
    const el = icon as ReactElement<{ className?: string }>;
    return cloneElement(el, { className: cn(className, el.props.className) });
  }
  // lucide 等组件图标照旧由调用方自己带 className
  return icon;
}

/** 当前是否完整特效档。glisse 玻璃只在完整特效下渲染，低配档一律回落原样式 */
export function useFullEffects(): boolean {
  return useSyncExternalStore(subscribeDeviceTier, getDeviceTier, getDeviceTier) === 'normal';
}

/**
 * 完整特效档下的玻璃面：渲染一层 glisse <Glass>，按 --lg-* 令牌
 * （已在 styles/glisse.css 桥接到设置页的配色 / 模糊 / 深浅主题）画真实 Liquid Glass。
 *
 * 用法是「铺在原有容器里、盖住它自己的材质」，不是替换容器本身：
 *   <aside className="kk-sidebar ...">
 *     <GlassSurface />              ← 绝对定位、inset-0、pointer-events-none
 *     ...原有内容（.kk-sidebar > * 自带 z-index:1）
 *   </aside>
 * 原容器在低配档完全不变；完整特效档由 styles/glisse.css 把它的背景 / 阴影 / 模糊
 * 置空，让这层 glisse 玻璃露出来。这样拖拽指示条 / 编辑模式 / 导览锚点等 DOM 与
 * 交互一行都不用改。
 */
export function GlassSurface({
  className,
  style,
  tint,
  variant = 'regular',
}: {
  className?: string;
  style?: CSSProperties;
  tint?: string;
  variant?: 'regular' | 'clear';
} = {}) {
  const full = useFullEffects();
  if (!full) return null;
  return (
    <Glass
      aria-hidden="true"
      variant={variant}
      tint={tint}
      className={cn('kk-glass-surface pointer-events-none', className)}
      /*
       * glisse 的 .lg-glass 是未分层规则且写死 position:relative，会压过 Tailwind
       * utilities 层的 absolute。这里用内联样式强制铺满宿主（内联 > 未分层）。
       * 圆角 inherit：Glass 读计算后的 border-radius 来决定折射边缘形状。
       */
      style={{ position: 'absolute', inset: 0, zIndex: -1, borderRadius: 'inherit', pointerEvents: 'none', ...style }}
    />
  );
}

/**
 * 背景标记：glisse 靠它读取身后像素来折射（非 Chromium 浏览器必须标记）。
 * 必须与被折射的玻璃同处一个祖先、且不在玻璃内部——放在 .kk-ambient 里、
 * 与侧栏 / 顶栏同级即可。见 docs/glass.md 的 findBackdrop 规则。
 */
export function GlassBackdrop() {
  const full = useFullEffects();
  if (!full) return null;
  // background:inherit 拿到 .kk-ambient 的渐变底；自定义图片在 .kk-ambient::after 上，
  // Chromium 下由实时 backdrop 折射补足，不额外复制一层背景图。
  return <div data-glisse-backdrop="" aria-hidden className="kk-glisse-backdrop" />;
}

/**
 * 通用玻璃卡片：完整特效档用 glisse <Glass>，低配档渲染调用方给定的 fallback。
 * 用于把「类似侧边栏的透明模块」逐步统一到 glisse，同时保留低配档零开销。
 */
export function GlassCard({
  className,
  style,
  children,
  fallback,
  interactive,
}: {
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  /** 低配档的原卡片（含 className 与 children），原样吐出 */
  fallback: ReactElement;
  interactive?: boolean;
}) {
  const full = useFullEffects();
  if (!full) return fallback;
  return (
    <Glass className={cn('kk-glass-card', className)} style={style} interactive={interactive}>
      {children}
    </Glass>
  );
}
