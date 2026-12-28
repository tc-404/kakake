import { Menu as GlisseMenuPrimitive } from 'glisse';
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { useFullEffects } from '@/components/glisse-surface';

/**
 * 控制台统一的「动作菜单」包装器。
 *
 * - 完整特效档：渲染 glisse <Menu>——触发器是一块 Liquid Glass 按钮，点开时菜单卡片
 *   从按钮「长」出来（iOS 风格形变 + 弹簧物理 + 真实折射），材质 / 动画 / 机制全部
 *   交给 glisse；选中即关闭并回调 onSelect。
 * - 低配档 / 老 WebView：保留原 Radix DropdownMenu，零新增样式负担。
 *
 * 两档共用同一份声明式 items，调用方无需感知档位差异。
 */
export type MenuItemData = {
  label: ReactNode;
  /** 前置图标（选中态一般放一个 Check） */
  icon?: ReactNode;
  onSelect?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  /** 导览脚本按 data-tour 定位菜单项；不认文字 */
  tour?: string;
  /** 导览脚本按 data-tour-cat 匹配分类 id */
  tourCat?: string;
};

export type MenuEntry = MenuItemData | 'separator';

/**
 * 触发器尺寸：让 glisse 的玻璃按钮保持「改造前」的控件尺寸。
 *
 * glisse 默认把触发器做成 40px 高的胶囊，带文字时会被撑成横向长条——比例偏胖。
 * 这里显式给出宽 / 高 / 内边距 / 圆角 / 字号，材质与生长动画仍由 glisse 提供，
 * 只是不再套用它的默认尺寸。sm 为 ≥640px 断点覆盖（日志选择器手机 / 桌面两套尺寸）。
 */
export type TriggerSize = {
  width: string;
  height: string;
  paddingX?: string;
  radius: string;
  fontSize?: string;
  gap?: string;
  sm?: Partial<Omit<TriggerSize, 'sm'>>;
};

export type AppMenuProps = {
  items: MenuEntry[];
  /** 触发器内容：可以是图标，也可以是「当前值 + 箭头」，直接作为按钮 children */
  trigger: ReactNode;
  'aria-label': string;
  align?: 'start' | 'end';
  /** 挂在根元素上的导览标记（完整档为 .lg-menu，低配档为 Radix Root） */
  tour?: string;
  /** 挂在触发器上的导览标记——导览脚本点它来开菜单 */
  triggerTour?: string;
  /** 触发器上携带的分类 id，导览读它判断当前筛选 */
  triggerTourCat?: string;
  /** 菜单弹层的导览标记——导览据此判断菜单是否展开 */
  contentTour?: string;
  /** 菜单内容最大高度，超出滚动（日志文件名可达 120 条）。
   *  传 Tailwind 的 max-h-* 类；完整档会转成 CSS 变量驱动内容区滚动。 */
  maxHeightClass?: string;
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
  /** 触发器尺寸（保持改造前的控件比例）；不传则用 glisse 默认胶囊。 */
  triggerSize?: TriggerSize;
  /** 纯图标触发器：去掉玻璃底与描边，只显示图标（还原原版顶栏样式）。 */
  bare?: boolean;
  /** 打开时回调（低配档 Radix 用 onOpenChange；完整档无 open 回调，见下方说明） */
  onOpen?: () => void;
  /**
   * 弹层需要溢出滚动祖先时开启（如更新中心悬浮窗里的版本列表：宿主面板 overflow-y-auto
   * 会把 glisse 卡片裁掉）。开启后，菜单打开期间临时放开 .kk-update-surface 的裁切，
   * 并把卡片水平夹回视口内——避免「超出卡片」变成「超出屏幕」。低配档 Radix 自带 portal，
   * 不需要这个开关。
   */
  escapeOverflow?: boolean;
};

/** 把 data-* 标记塞进 label 的外层 span，供导览脚本定位 / 匹配 */
function withTour(node: ReactNode, tour?: string, tourCat?: string) {
  if (!tour && !tourCat) return node;
  return (
    <span data-tour={tour} data-tour-cat={tourCat}>
      {node}
    </span>
  );
}

export function AppMenu({
  items,
  trigger,
  'aria-label': ariaLabel,
  align = 'end',
  tour,
  triggerTour,
  triggerTourCat,
  contentTour,
  maxHeightClass,
  className,
  triggerClassName,
  contentClassName,
  triggerSize,
  bare,
  onOpen,
  escapeOverflow,
}: AppMenuProps) {
  const fullEffects = useFullEffects();
  const menuRef = useRef<HTMLDivElement>(null);

  // 完整档 + 需要溢出时：glisse 的菜单卡片渲染在 .lg-menu 内，会被祖先面板的
  // overflow-y-auto 裁掉。菜单打开期间给宿主面板挂 .kk-menu-escape 放开裁切，
  // 卡片打开后测量其矩形并平移回视口，保证「超出卡片但不出屏幕」。
  // 用 MutationObserver 监听卡片的 data-phase（open/leaving）而非依赖 glisse 的
  // open 回调（它没有），observe 自身子树即可，不触碰 glisse 内部实现。
  useLayoutEffect(() => {
    if (!fullEffects || !escapeOverflow) return;
    const root = menuRef.current;
    if (!root) return;
    const host = root.closest<HTMLElement>('.kk-update-surface');
    let card: HTMLElement | null = null;
    const clamp = () => {
      if (!card) return;
      const r = card.getBoundingClientRect();
      const edge = 8;
      let dx = 0;
      if (r.left < edge) dx = edge - r.left;
      else if (r.right > window.innerWidth - edge) dx = window.innerWidth - edge - r.right;
      if (dx) card.style.transform = `translateX(${dx}px)`;
    };
    const sync = () => {
      const found = root.querySelector<HTMLElement>(
        '.lg-menu-card[data-phase="open"], .lg-menu-card[data-phase="leaving"]',
      );
      if (found !== card) {
        if (card) card.style.transform = '';
        card = found;
      }
      if (card) {
        host?.classList.add('kk-menu-escape');
        card.style.transform = '';
        clamp();
      } else {
        host?.classList.remove('kk-menu-escape');
      }
    };
    const observer = new MutationObserver(sync);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-phase'] });
    window.addEventListener('resize', clamp);
    sync();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', clamp);
      host?.classList.remove('kk-menu-escape');
      if (card) card.style.transform = '';
    };
  }, [fullEffects, escapeOverflow]);

  /*
   * 提前放开宿主裁切：glisse 在 open effect 里同步调用 rises(trigger, height)，
   * 遍历祖先找 overflow != visible 的容器算「下方剩余空间」，据此决定菜单向上
   * 还是向下弹。若等上面的 MutationObserver 观察到 data-phase="open" 才挂
   * .kk-menu-escape，rises() 读到的仍是宿主的 overflow:auto——宿主面板矮时
   * （更新中心「高级」折起）下方空间算出来是负的，就误判上方更宽裕而翻到顶部，
   * 卡片顶部被视口裁掉、默认只能看到列表下半段。
   * click 捕获阶段先于 glisse Button 的 onClick 执行，此时挂类可确保 rises()
   * 读到 visible、菜单稳定挂在触发器下方；关闭时仍由 observer 的 sync() 移除。
   */
  const preEscape = () => {
    if (!escapeOverflow) return;
    menuRef.current?.closest<HTMLElement>('.kk-update-surface')?.classList.add('kk-menu-escape');
  };
  const scrollClass = cn('kk-scroll', maxHeightClass, contentClassName);
  // 完整档：从 max-h-[Npx] / max-h-[Nvh] / max-h-96 里提取高度，写成 CSS 变量
  // 给内容区滚动用。小屏没有传上限时，glisse.css 里还有 70vh 的默认兜底。
  const maxH = (() => {
    if (!maxHeightClass) return undefined;
    const arbitrary = maxHeightClass.match(/max-h-\[(\d+)(px|vh)\]/);
    if (arbitrary) return `${arbitrary[1]}${arbitrary[2]}`;
    if (maxHeightClass.includes('max-h-96')) return '384px';
    return undefined;
  })();

  /** 把 TriggerSize 摊平成 --kk-trg-* 变量，CSS 用它覆盖 glisse 触发按钮的默认胶囊尺寸 */
  const sizeVars = (s: TriggerSize | Partial<TriggerSize> | undefined, suffix = '') => {
    if (!s) return {};
    const put = (key: string, value: string | undefined) =>
      value === undefined ? {} : { [`--kk-trg-${key}${suffix}`]: value };
    return {
      ...put('w', s.width),
      ...put('h', s.height),
      ...put('px', s.paddingX),
      ...put('r', s.radius),
      ...put('fs', s.fontSize),
      ...put('gap', s.gap),
    };
  };
  const fullStyle = {
    ...(maxH ? { '--kk-menu-max-h': maxH } : {}),
    ...(triggerSize ? { ...sizeVars(triggerSize), ...sizeVars(triggerSize.sm, '-sm') } : {}),
  } as never;

  /*
   * 低配档（性能模式）：Radix 触发器变成裸 <button>，浏览器默认字号是 16px、
   * 且没有 triggerSize 的尺寸约束——更新中心「选择其他版本」在低配档会比
   * 「查看发布说明」大一圈、字体样式也不一致。这里把 triggerSize 按完整档
   * glisse.css 的同一套变量语义落成内联样式，保证两档观感一致。
   */
  const lowTriggerStyle: CSSProperties | undefined = triggerSize
    ? {
        width: triggerSize.width,
        height: triggerSize.height,
        paddingLeft: triggerSize.paddingX ?? 0,
        paddingRight: triggerSize.paddingX ?? 0,
        borderRadius: triggerSize.radius,
        fontSize: triggerSize.fontSize ?? '0.875rem',
        gap: triggerSize.gap ?? '8px',
        color: 'hsl(var(--foreground))',
      }
    : undefined;

  /*
   * 低配档菜单走 Radix Portal 挂到 body：默认 z-50 + overflow-hidden。
   * 更新中心悬浮窗是 z-[60]/z-[61]，下拉列表会被压在悬浮窗和遮罩下面，
   * 而且 max-h-[320px] 只裁切不滚动。这里显式抬到 65（高于更新中心，
   * 低于安装弹窗 / 导览的 70+），并放开纵向滚动 + 默认高度上限。
   */
  const lowContentStyle: CSSProperties = {
    zIndex: 65,
    maxHeight: maxH ?? 'min(70vh, calc(100vh - 96px))',
    maxWidth: 'calc(100vw - 24px)',
    overflowY: 'auto',
    overflowX: 'hidden',
    overscrollBehavior: 'contain',
    touchAction: 'pan-y',
    WebkitOverflowScrolling: 'touch',
  };

  if (fullEffects) {
    // glisse Menu 没有 onOpenChange：日志页的文件列表改为挂载时预加载（见 LogsPage），
    // 这里不需要打开时回调。items 每次渲染重算，分组折叠改 state 即刷新菜单内容。
    const glisseItems = items.map((entry) =>
      entry === 'separator'
        ? ('separator' as const)
        : {
            label: withTour(entry.label, entry.tour, entry.tourCat),
            icon: entry.icon,
            onSelect: entry.onSelect,
            disabled: entry.disabled,
            destructive: entry.destructive,
          },
    );
    return (
      <GlisseMenuPrimitive
        ref={menuRef}
        aria-label={ariaLabel}
        align={align}
        onPointerDownCapture={preEscape}
        data-tour={contentTour ?? tour}
        data-trigger-sized={triggerSize ? '' : undefined}
        data-bare={bare ? '' : undefined}
        style={fullStyle}
        icon={
          <span data-tour={triggerTour} data-tour-cat={triggerTourCat}>
            {trigger}
          </span>
        }
        items={glisseItems}
        className={cn('kk-app-menu', className)}
      />
    );
  }

  // 低配档：原 Radix 下拉，保留全部导览标记与交互
  return (
    <DropdownMenu onOpenChange={(open) => { if (open) onOpen?.(); }}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          data-tour={triggerTour}
          data-tour-cat={triggerTourCat}
          data-bare={bare ? '' : undefined}
          data-trigger-sized={triggerSize ? '' : undefined}
          className={cn(
            'inline-flex cursor-pointer select-none items-center justify-center whitespace-nowrap border-0 bg-transparent align-middle',
            triggerClassName,
          )}
          style={lowTriggerStyle}
        >
          {trigger}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        data-tour={contentTour}
        className={scrollClass}
        style={lowContentStyle}
      >
        {items.map((entry, i) =>
          entry === 'separator' ? (
            <DropdownMenuSeparator key={`sep-${i}`} />
          ) : (
            <DropdownMenuItem
              key={`${entry.tour ?? 'item'}-${i}`}
              disabled={entry.disabled}
              onSelect={entry.onSelect}
              data-tour={entry.tour}
              data-tour-cat={entry.tourCat}
              className={cn(entry.destructive && 'text-destructive')}
            >
              {entry.icon}
              {entry.label}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
