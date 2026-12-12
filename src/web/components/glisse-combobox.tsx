import { Combobox as GlisseCombobox } from 'glisse';
import { type CSSProperties, type ReactElement, useRef, type MouseEvent } from 'react';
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
}: AppComboboxProps) {
  const fullEffects = useFullEffects();
  // glisse 把 ref 转给内部 input（useImperativeHandle → inputRef.current）。
  const inputRef = useRef<HTMLInputElement>(null);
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
