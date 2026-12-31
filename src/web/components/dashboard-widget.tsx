import type { ReactNode } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { useLayoutEdit } from '@/lib/layout-edit';

/**
 * 总览页组件外壳。
 *
 * - 普通模式：已隐藏的组件直接 return null，不挂载子组件，也就不会触发任何取数 effect。
 * - 编辑模式：所有组件都显示；已隐藏/冻结的组件内容降透明度并禁用交互，右上角覆盖一个叉号，
 *   再点一次恢复。叉号是独立按钮，放在卡片内容容器外面，避免按钮套按钮。
 * - 叉号用绝对定位覆盖在卡片右上角，不占布局。
 */
export function DashboardWidget({
  id,
  className,
  contentClassName,
  tourId,
  children,
}: {
  id: string;
  className?: string;
  contentClassName?: string;
  /** 产品导览锚点：把整个组件外壳交给导览高亮 */
  tourId?: string;
  children: ReactNode;
}) {
  const t = useT();
  const { editing, hiddenWidgets, toggleWidget } = useLayoutEdit();
  const hidden = hiddenWidgets.has(id);
  if (!editing && hidden) return null;
  const frozen = editing && hidden;
  const label = frozen ? t('dashboard.widgetRestore') : t('dashboard.widgetFreeze');

  return (
    /*
     * isolate：每个组件外壳自成一个层叠上下文。否则里的右上角按钮 z-30 会直接
     * 参与页面根层级的比较，越过 z-20 的悬浮顶栏（滚动到卡片顶边经过顶栏时，
     * 叉号 / 恢复按钮会浮在顶栏上面）；隔离后按钮只压得住本卡内容，
     * 整个组件的层级仍由外壳自身决定（如插件页吸顶筛选栏的 z-10）。
     */
    <div data-dashboard-widget={id} data-tour={tourId} className={cn('relative isolate', className)}>
      <div
        className={cn(
          'h-full transition-[opacity,filter] duration-200',
          // 编辑模式下卡片内容不参与交互，避免误点统计卡/连接卡跳走丢失草稿；只有右上角叉号可点
          editing && 'pointer-events-none select-none',
          frozen && 'opacity-45 saturate-50',
          contentClassName,
        )}
      >
        {children}
      </div>
      {editing ? (
        <button
          type="button"
          title={label}
          aria-label={label}
          aria-pressed={frozen}
          onClick={(e) => {
            e.stopPropagation();
            toggleWidget(id);
          }}
          className={cn(
            'absolute -right-2 -top-2 z-30 inline-flex h-6 w-6 items-center justify-center rounded-full border shadow-md backdrop-blur-md transition-colors',
            'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70',
            frozen
              ? 'border-teal-300/70 bg-teal-500 text-white hover:bg-teal-600'
              : 'border-white/60 bg-white/85 text-slate-600 hover:bg-red-500 hover:text-white',
          )}
        >
          {frozen ? <RotateCcw className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" />}
        </button>
      ) : null}
    </div>
  );
}
