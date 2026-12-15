import { Combobox as GlisseCombobox } from 'glisse';
import { type CSSProperties, type ReactElement, useEffect, useRef, type MouseEvent } from 'react';
import { cn } from '@/lib/utils';
import { useFullEffects } from '@/components/glisse-surface';

/**
 * 控制台统一的「选择输入」包装器。
 *
 * - 完整特效档：glisse <Combobox>——玻璃输入框 + 可过滤的玻璃列表，
 *   选中即回填并关闭，动画 / 材质 / 键盘操作全部交给 glisse。
 * - 低配档 / 老 WebView：原样渲染调用方给的旧控件（Select / DropdownMenu），
 *   不引入新样式或新交互。
 */
export type AppComboboxItem = {
  value: string;
  label: string;
  disabled?: boolean;
};

export type AppComboboxProps = {
  items: AppComboboxItem[];
  value: string;
  onValueChange: (value: string) => void;
  'aria-label': string;
  'data-tour'?: string;
  className?: string;
  style?: CSSProperties;
  /** 低配档原控件，原样返回；调用方若已自行分流档位可不传 */
  fallback?: ReactElement;
  /**
   * 展开列表的最小宽度（px）。glisse 默认把列表设成触发器等宽；
   * 竖屏三个筛选按钮均分一行时只有 70~80px，再扣掉列表内边距和勾选图标，
   * 选项文字会被挤成一行一个字。这里给列表一个宽度下限，并贴边收口。
   */
  popupMinWidth?: number;
};

export function AppCombobox({
  items,
  value,
  onValueChange,
  'aria-label': ariaLabel,
  'data-tour': tour,
  className,
  style,
  fallback,
  popupMinWidth,
}: AppComboboxProps) {
  const fullEffects = useFullEffects();
  // glisse 把 ref 转给内部 input（useImperativeHandle → inputRef.current）。
  const inputRef = useRef<HTMLInputElement>(null);

  /* glisse 的 place() 把 portal 卡片的 width 写死成 field.width、left 写死成 field.left，
     没有任何针对视口的横向 clamp。竖屏里三个筛选按钮加起来才占满一行，列表跟着按钮
     一样窄，勾选图标再吃掉一截，文字就只能一个字一行。这里在 glisse 定位之后把卡片
     撑到可读宽度，并把 left 夹在视口内；scroll / resize 时 glisse 会重新定位，故重复应用。 */
  useEffect(() => {
    if (!fullEffects || !popupMinWidth || popupMinWidth <= 0) return;
    const input = inputRef.current;
    if (!input) return;

    let raf = 0;
    let card: HTMLElement | null = null;

    const apply = () => {
      raf = 0;
      if (input.getAttribute('aria-expanded') !== 'true') {
        card = null;
        return;
      }

      // aria-controls 指向 portal 里的 listbox，它的父节点就是 glisse 的定位卡片。
      const listId = input.getAttribute('aria-controls');
      const list = listId ? document.getElementById(listId) : null;
      card = (list?.parentElement as HTMLElement | null) ?? card;
      if (!card) return;

      const root = input.closest('.lg-combobox') as HTMLElement | null;
      const field = (root?.querySelector('.lg-combobox-field') as HTMLElement | null) ?? input;
      const rect = field.getBoundingClientRect();
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const gap = 12;
      const maxWidth = Math.max(gap * 2, vw - gap * 2);
      const width = Math.min(maxWidth, Math.max(rect.width, popupMinWidth));
      // 先放宽再夹：最右侧按钮的列表不能溢出屏幕，最左侧也不能贴到边缘。
      const visualLeft = Math.min(Math.max(gap, rect.left), Math.max(gap, vw - width - gap));
      // glisse 展开时有 scale 动画，照它的 place() 一样扣掉变换带来的偏移，
      // 免得定位改写让卡片在动画过程中横向跳一下。
      const computed = getComputedStyle(card);
      const found = card.getBoundingClientRect();
      const parsedLeft = Number.parseFloat(computed.left);
      const dx = Number.isFinite(parsedLeft) ? found.left - parsedLeft : 0;
      const left = visualLeft - dx;

      if (card.style.width !== `${width}px`) card.style.width = `${width}px`;
      if (card.style.left !== `${left}px`) card.style.left = `${left}px`;
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };

    // aria-expanded / aria-controls 变化时列表刚挂载或刚关闭，此时补一次定位。
    const observer = new MutationObserver(schedule);
    observer.observe(input, { attributes: true, attributeFilter: ['aria-expanded', 'aria-controls'] });

    // glisse 自己在 capture 阶段监听 scroll、在 bubble 阶段监听 resize；
    // 这里同样挂上，回调排到下一帧，保证在它的 place() 之后再改。
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    const view = window.visualViewport;
    view?.addEventListener('resize', schedule);
    view?.addEventListener('scroll', schedule);
    schedule();

    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      view?.removeEventListener('resize', schedule);
      view?.removeEventListener('scroll', schedule);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [fullEffects, popupMinWidth]);

  if (!fullEffects) return fallback ?? null;

  /* 这三个是「选择器」而非搜索框。glisse 把展开用的 onClick 只绑在原生 input 上，
     点 field 的 padding / 玻璃区域不会展开；readOnly input 点文字还会进入文本选中态。
     这里让整张卡片任意位置都能展开：点到 input 外的区域时，程序化触发 input 的
     click（冒泡回本层的那次目标就是 input，直接放行，不会递归）；文本选中由 CSS
     user-select:none 收掉。真实点 input 时它自己的 onClick 已展开，不重复触发。 */
  const handleClick = (e: MouseEvent<HTMLDivElement>) => {
    const at = e.target as HTMLElement | null;
    if (at?.closest('.lg-combobox-toggle')) return; // 右侧箭头自己处理开合
    if (at?.closest('input')) return;                // 真实点 input：内部 onClick 已展开
    inputRef.current?.click();
  };

  return (
    <div className={cn('kk-app-combobox', className)} style={style} onClick={handleClick}>
      <GlisseCombobox
        ref={inputRef}
        aria-label={ariaLabel}
        data-tour={tour}
        items={items}
        value={value}
        /* 只读化后不进输入态（光标 / 输入法 / 打字过滤）；展开、键盘 ArrowDown/Up/Enter
           与选中回填都走 glisse 内部逻辑，不受影响。 */
        readOnly
        /* Combobox 允许清空成 null；这里的选择器必须始终有一个有效值 */
        onValueChange={(next) => { if (next !== null && next !== value) onValueChange(next); }}
      />
    </div>
  );
}
