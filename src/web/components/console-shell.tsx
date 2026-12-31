import { useLocation, useNavigate } from 'react-router-dom';
import {
  LogOut, Github, Menu, X, Pencil, Check, RotateCcw, Lock,
} from 'lucide-react';
// 导航项统一走用户指定的 glyph(d) 声明式格式：items = [{ value, label, icon }]
import { glyph, withIconClass, GlassSurface, GlassBackdrop, useFullEffects } from '@/components/glisse-surface';
import { NAV_GLYPHS } from '@/lib/glisse-glyphs';
import { useCallback, useEffect, useMemo, useRef, useState, Suspense, lazy, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import { openExternalUrl } from '@/lib/external-link';
import { useBrandTitle } from '@/hooks/use-brand-title';
import { useT } from '@/lib/i18n';
import { api, setStoredToken } from '@/lib/api';
import { getAppearanceSnapshot, subscribeAppearance } from '@/lib/appearance';
import { getDeviceTier, subscribeDeviceTier } from '@/lib/device-tier';
import { useSessionActivity } from '@/lib/session-activity';
import { setLanguageLocal } from '@/lib/language';
import { useEventSource } from '@/lib/sse';
import { pushContent } from '@/lib/content-push';
import { isSyntheticTourEscape } from './product-tour-dom';
import { mobileNavMode, pcNavMode, type NavMode } from '@/lib/nav-shape';
import { bindPageScrollPerf } from '@/lib/scroll-perf';
import { prefetchSettings } from '@/lib/settings-prefetch';
import { toast } from 'sonner';
import { useLiquidIndicator } from '@/hooks/use-liquid-indicator';
import { useLiquidNavDrag } from '@/hooks/use-liquid-nav-drag';
import { useNavReorder } from '@/hooks/use-nav-reorder';
import {
  applyNavLayout,
  DEFAULT_NAV_LAYOUT,
  getNavLayoutSnapshot,
  isNavHidable,
  isNavLayoutLoaded,
  loadNavLayout,
  orderNavBy,
  saveNavLayout,
  subscribeNavLayout,
  type NavLayout,
} from '@/lib/nav-layout';
import { Button } from '@/components/ui/button';
import { LayoutEditContext } from '@/lib/layout-edit';
import { AmbientVideo } from '@/components/ambient-video';
import { BackgroundPresetLayer } from '@/components/background-preset-layer';
import { AuthGuard, clearAuthGateCache } from '@/components/auth-guard';
import { AnnouncementUpdateDialog, resetAnnouncementUpdateCheck } from '@/components/announcement-update-dialog';
import { QuietNav } from '@/components/quiet-link';
import { UpdateCenter, resetUpdateCenterState } from '@/components/update-center';
import { UpdateInstallOverlay } from '@/components/update-install-overlay';
import {
  PageHeaderProvider,
  PageHeaderActionsSlot,
  PageHeaderLeadingSlot,
  usePageHeaderHideGlobalUpdate,
  usePageHeaderTitle,
} from '@/components/header-actions';
// 1676 行的导览组件按需加载：不阻塞控制台首屏渲染，挂载后异步补齐
const ProductTour = lazy(() => import('@/components/product-tour').then((m) => ({ default: m.ProductTour })));

/** 导览锚点：href → data-tour（手机与电脑导航共用，导览按可见元素择一高亮） */
const NAV_TOUR_ID: Record<string, string> = {
  '/': 'nav-dashboard',
  '/connections': 'nav-connections',
  '/plugins': 'nav-plugins',
  '/plugin-store': 'nav-plugin-store',
  '/tools': 'nav-tools',
  '/open-platform': 'nav-open-platform',
  '/ai': 'nav-ai',
  '/simulate': 'nav-simulate',
  '/logs': 'nav-logs',
  '/settings': 'nav-settings',
};

/** 页面路由 → 对应的组件隐藏列表字段（没有组件化的页面不在此表内） */
type PageHiddenKey = 'dashboardHidden' | 'pluginsHidden' | 'openPlatformHidden' | 'logsHidden' | 'settingsHidden';
const PAGE_WIDGET_HIDDEN_KEY: Record<string, PageHiddenKey> = {
  '/': 'dashboardHidden',
  '/plugins': 'pluginsHidden',
  '/open-platform': 'openPlatformHidden',
  '/logs': 'logsHidden',
  '/settings': 'settingsHidden',
};

function withPageHidden(layout: NavLayout, key: PageHiddenKey, list: string[]): NavLayout {
  if (key === 'dashboardHidden') return { ...layout, dashboardHidden: list };
  if (key === 'pluginsHidden') return { ...layout, pluginsHidden: list };
  if (key === 'openPlatformHidden') return { ...layout, openPlatformHidden: list };
  if (key === 'logsHidden') return { ...layout, logsHidden: list };
  return { ...layout, settingsHidden: list };
}

/**
 * Android APK 内嵌 WebView 的标记：Kotlin 侧在 userAgent 里追加了 KakakeAndroid/1.0。
 * 渲染工具依赖桌面 Chrome/Chromium（glibc + X11），APK 内根本跑不起来，
 * 入口留着只会让用户点进去看一堆安装失败，故 Android 上直接从导航里剔除。
 */
const ANDROID_WEBVIEW = typeof navigator !== 'undefined' && /KakakeAndroid/i.test(navigator.userAgent);

/**
 * 导航项：手机与电脑共用同一份（底部导航栏已移除，两端都走侧边栏）。
 * 「模拟消息」也在这份里，不再按端拆分。
 *
 * 按用户指定的声明式格式组织：每项是一个 item —— value 作路由值、
 * label 作 i18n 键、icon 由 glyph(path) 生成；额外带 shortKey / tour 等业务字段。
 * 受控状态在 SidebarNav 里由 useLocation 的 pathname 推出 value，切换走 navigate()，
 * 与示例里的 `value + onValueChange` 是同一套模型（只是导航由路由而非本地 state 驱动）。
 */
type NavItem = {
  value: string;
  label: string;
  icon: React.ReactNode;
  shortKey: string;
  tour?: string;
};

const NAV_ITEMS: NavItem[] = [
  { value: '/', label: 'nav.dashboard', shortKey: 'nav.short.dashboard', icon: glyph(NAV_GLYPHS.dashboard), tour: 'nav-dashboard' },
  { value: '/connections', label: 'nav.connections', shortKey: 'nav.short.connections', icon: glyph(NAV_GLYPHS.connections), tour: 'nav-connections' },
  { value: '/plugins', label: 'nav.plugins', shortKey: 'nav.short.plugins', icon: glyph(NAV_GLYPHS.plugins), tour: 'nav-plugins' },
  { value: '/plugin-store', label: 'nav.pluginStore', shortKey: 'nav.short.pluginStore', icon: glyph(NAV_GLYPHS.pluginStore), tour: 'nav-plugin-store' },
  { value: '/tools', label: 'nav.tools', shortKey: 'nav.short.tools', icon: glyph(NAV_GLYPHS.tools), tour: 'nav-tools' },
  { value: '/render-tools', label: 'nav.renderTools', shortKey: 'nav.short.renderTools', icon: glyph(NAV_GLYPHS.renderTools), tour: 'nav-render-tools' },
  { value: '/open-platform', label: 'nav.openPlatform', shortKey: 'nav.short.openPlatform', icon: glyph(NAV_GLYPHS.openPlatform), tour: 'nav-open-platform' },
  { value: '/ai', label: 'nav.ai', shortKey: 'nav.short.ai', icon: glyph(NAV_GLYPHS.ai), tour: 'nav-ai' },
  { value: '/simulate', label: 'nav.simulate', shortKey: 'nav.short.simulate', icon: glyph(NAV_GLYPHS.simulate), tour: 'nav-simulate' },
  { value: '/logs', label: 'nav.logs', shortKey: 'nav.short.logs', icon: glyph(NAV_GLYPHS.logs), tour: 'nav-logs' },
  // 接口代理：默认序列在系统设置之前，且默认隐藏（编辑模式可打开），
  // 与 nav-layout.ts 的 NAV_HREFS / NAV_HIDABLE / DEFAULT_HIDDEN 三处保持一致
  { value: '/proxy-api', label: 'nav.proxyApi', shortKey: 'nav.short.proxyApi', icon: glyph(NAV_GLYPHS.proxyApi), tour: 'nav-proxy-api' },
  { value: '/settings', label: 'nav.settings', shortKey: 'nav.short.settings', icon: glyph(NAV_GLYPHS.settings), tour: 'nav-settings' },
].filter((item) => !(ANDROID_WEBVIEW && item.value === '/render-tools'));

/** 老字段名的兼容视图：NAV 其余逻辑（排序、隐藏、导览、首页改道）都读 href/navKey，
 *  这里从 items 派生，避免为一个重命名改动十几处业务代码。 */
const NAV = NAV_ITEMS.map((item) => ({
  href: item.value,
  navKey: item.label,
  shortKey: item.shortKey,
  icon: item.icon,
  tour: item.tour,
}));

/** 侧栏形态判定已抽到 lib/nav-shape.ts（编辑模式的额外宽度也在那里算），此处直接用。 */

/**
 * 侧栏自适应形态：手机按屏宽百分比、电脑按像素分别判定，同一值可能一端窄一端不窄，
 * 所以每个结论给两份 display 类——不带前缀的管手机，md: 的管电脑。以下 class 直接给 JSX 用。
 */
function useSidebarShape(editMode = false) {
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot, getAppearanceSnapshot);
  // 编辑模式多出一枚 24px 工具按钮，判定前先把它占的宽度扣掉，避免全称被砍半截
  const pc = pcNavMode(appearance.sidebarWidthPc, editMode);
  const mobile = mobileNavMode(appearance.sidebarWidthMobile, editMode);
  /** 只有文字、或只有图标时，那一个元素要居中摆——否则空出另一格，整排看着偏左 */
  const lone = (m: NavMode) => m === 'text' || m === 'icon';
  return {
    /** 退出登录的居中要用（它的对齐写在 CSS 里，走不了 Tailwind 工具类） */
    mobileCenter: lone(mobile),
    pcCenter: lone(pc),
    /** 全称：只在 full 档出现 */
    fullClass: cn(mobile === 'full' ? 'inline' : 'hidden', pc === 'full' ? 'md:inline' : 'md:hidden'),
    /** 两字短名：short 档（带图标）与 text 档（不带图标）都用它 */
    shortClass: cn(
      mobile === 'short' || mobile === 'text' ? 'inline' : 'hidden',
      pc === 'short' || pc === 'text' ? 'md:inline' : 'md:hidden',
    ),
    /**
     * 导航项 / 退出登录的图标：只有 text 档收掉（icon 档正是要留它）。
     */
    iconClass: cn('h-4 w-4 shrink-0', mobile === 'text' ? 'hidden' : 'block', pc === 'text' ? 'md:hidden' : 'md:block'),
    /**
     * 文字外层：icon 档整块 display:none。只 hidden 里面两个 span 不够——父 span 仍是
     * flex 子项，宽 0 也吃掉 10px gap，居中时图标会被顶偏 5px。
     */
    textWrapClass: cn(mobile === 'icon' ? 'hidden' : 'block', pc === 'icon' ? 'md:hidden' : 'md:block'),
    /** 只剩文字 / 只剩图标时居中；两端各判一次，与 iconClass 严格同步 */
    centerClass: cn(
      lone(mobile) ? 'justify-center' : 'justify-start',
      lone(pc) ? 'md:justify-center' : 'md:justify-start',
    ),
    /**
     * 底部两枚纯图标按钮（导航编辑/GitHub）尺寸：窄档收 28px、icon 档再收 24px——
     * 32+4+32 加内边距会超栏宽，右边那枚会被 aside 的 overflow-hidden 切掉一角；
     * 50px 下限并排两枚 28px 也放不下，故 icon 档改换行（见 iconRowClass）。
     */
    iconBtnClass: cn(
      mobile === 'icon' ? 'h-6 w-6' : lone(mobile) ? 'h-7 w-7' : 'h-8 w-8',
      pc === 'icon' ? 'md:h-6 md:w-6' : lone(pc) ? 'md:h-7 md:w-7' : 'md:h-8 md:w-8',
    ),
    /**
     * 放两枚纯图标按钮的行：icon 档（<80px / <25%）改可换行 + 居中——50px 栏宽一排放不下
     * 两枚，nowrap 会把右边那枚挤出 overflow-hidden；换行后各占一行居中不歪。
     */
    iconRowClass: cn(
      mobile === 'icon' ? 'flex-wrap justify-center' : 'flex-nowrap justify-between',
      pc === 'icon' ? 'md:flex-wrap md:justify-center' : 'md:flex-nowrap md:justify-between',
    ),
  };
}

/** 顶栏标题：按当前路由推导界面名，页面可用 usePageHeader({ title }) 覆盖 */
function titleFromPath(pathname: string, t: (key: string) => string): string {
  const hit = NAV.find((item) => (
    item.href === '/' ? pathname === '/' : pathname.startsWith(item.href)
  ));
  return hit?.navKey ? t(hit.navKey) : '';
}

/** 在给定列表里找当前路由落在第几项；传 list 是因为顺序可被用户改过 */
function activeNavIndex(pathname: string, list: readonly { href: string }[] = NAV) {
  const i = list.findIndex((item) => (
    item.href === '/' ? pathname === '/' : pathname.startsWith(item.href)
  ));
  return i < 0 ? 0 : i;
}

/**
 * 侧栏导航，手机与电脑共用；ConsoleShellInner 监听 pathname，切界面自动收起。长按整条侧栏
 * 可拖拽切换（约 0.33s 拎起液态指示条，见 use-liquid-nav-drag），编辑模式让给排序拖拽；
 * 编辑模式（底部铅笔进入）：隐藏项保留可恢复、叉号标记隐藏、拖动换位，低配档落点画线。
 */
/**
 * 逐项 stagger 的两个序号写成行内 CSS 变量交样式表算延迟：--kk-i 是列表位置、--kk-n 是总数，
 * 退出按 (n - i) 反着排——收起像从最后一项往回卷，而非整排一起淡掉。
 */
function staggerVars(index: number, total: number): CSSProperties {
  return { '--kk-i': index, '--kk-n': total } as CSSProperties;
}

function SidebarNav({
  layout,
  editMode,
  onToggleHide,
  onReorder,
}: {
  layout: NavLayout;
  editMode: boolean;
  onToggleHide: (href: string) => void;
  onReorder: (order: string[]) => void;
}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const t = useT();
  const tier = useSyncExternalStore(subscribeDeviceTier, getDeviceTier, getDeviceTier);
  // 侧栏窄栏形态：短名 / 收图标，手机与电脑各按自己的阈值判定（见 useSidebarShape）
  const {
    fullClass: navFullClass,
    shortClass: navShortClass,
    iconClass: navIconClass,
    centerClass: navCenterClass,
    textWrapClass: navTextWrapClass,
  } = useSidebarShape(editMode);
  // 完整特效档才启用水的形态（gooey 融合 / 重力水滴 / 引力斜倾）；低配档回落到纯玻璃块
  const fullEffects = tier === 'normal';

  /*
   * 编辑模式进出场：renderEdit 比 editMode 晚一拍变 false——退出动画要先收走「隐藏项 + 叉号」
   * 再换普通列表，否则两批 DOM 硬切（即「一闪而过」）。三阶段：in → idle → out → settle → idle。
   * 低配档不排队：phase 立刻回 idle，CSS 用 html:not(.kk-lowtier) 挡掉动画，表现同从前。
   */
  /*
   * 三个时长必须 ≥「最后一项 delay + 自身动画时长」（delay = 序号 × 18ms，最多 162ms，动画
   * 最长 0.42s），否则 class 提前摘掉，还在 backwards 起始帧（透明）的项会整排闪出来。
   */
  const EDIT_IN_MS = 640;
  const EDIT_OUT_MS = 320;
  const EDIT_SETTLE_MS = 480;
  const [renderEdit, setRenderEdit] = useState(editMode);
  const [editPhase, setEditPhase] = useState<'in' | 'out' | 'settle' | 'idle'>(editMode ? 'in' : 'idle');
  const firstPhaseRun = useRef(true);
  useEffect(() => {
    // 首帧别跑「退出」：刚挂载时本来就是普通态，没必要先播一段收起
    if (firstPhaseRun.current) {
      firstPhaseRun.current = false;
      if (!editMode) return;
    }
    if (!fullEffects) {
      setRenderEdit(editMode);
      setEditPhase('idle');
      return;
    }
    if (editMode) {
      setRenderEdit(true);
      setEditPhase('in');
      const id = window.setTimeout(() => setEditPhase('idle'), EDIT_IN_MS);
      return () => window.clearTimeout(id);
    }
    setEditPhase('out');
    const id = window.setTimeout(() => {
      setRenderEdit(false);
      setEditPhase('settle');
    }, EDIT_OUT_MS);
    return () => window.clearTimeout(id);
  }, [editMode, fullEffects]);

  // 普通列表落位播完就收：留着 class 会让下一次 hover 的过渡被动画覆盖
  useEffect(() => {
    if (editPhase !== 'settle') return;
    const id = window.setTimeout(() => setEditPhase('idle'), EDIT_SETTLE_MS);
    return () => window.clearTimeout(id);
  }, [editPhase]);

  // 编辑模式要把隐藏项也列出来，否则它们永远没法被恢复
  const hiddenSet = new Set(layout.hidden);
  const visible = applyNavLayout(NAV, layout);
  const orderedAll = orderNavBy(NAV, layout.order);
  const list = renderEdit ? orderedAll : visible;

  const active = activeNavIndex(pathname, list);
  const { navRef, setItemRef, box } = useLiquidIndicator(active, list.length);
  const liquidRef = useRef<HTMLDivElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const dripRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<HTMLSpanElement>(null);
  /**
   * 停止态位置的镜像：手势结束后要按它把内联样式写回。React 只在属性变化时写 DOM，
   * 直接清空内联样式会让指示条失去定位与尺寸（「拖动切换后玻璃不见了」）。
   */
  const restBoxRef = useRef(box);
  restBoxRef.current = box;
  const { dragging, hoverIndex, fx, bindItem } = useLiquidNavDrag({
    navRef,
    liquidRef,
    tailRef,
    dripRef,
    flowRef,
    restBoxRef,
    itemCount: list.length,
    fullEffects,
    enabled: !renderEdit,
    onCommit: (index) => {
      markManualNav();
      navigate(list[index]!.href);
    },
  });
  const { dragHref, dropIndex, bindItem: bindReorder, startDrag } = useNavReorder({
    enabled: renderEdit,
    items: renderEdit ? list.map((i) => i.href) : [],
    fullEffects,
    onReorder,
  });

  return (
    <nav
      ref={navRef as RefObject<HTMLElement>}
      className={cn(
        'kk-nav relative px-3 py-2',
        renderEdit && 'kk-nav--editing',
        dragging && 'kk-nav--dragging',
        // 编辑时不再选中文字：拖排序会把文字一起刷蓝
        renderEdit ? 'select-none' : undefined,
        // 进出场：完整档靠这两个 class 驱动逐项 stagger，低配档 CSS 里被挡掉
        editPhase === 'in' && 'kk-nav--edit-in',
        editPhase === 'out' && 'kk-nav--edit-out',
        editPhase === 'settle' && 'kk-nav--settle',
      )}
    >
      {/* 水的滤镜层：液体 / 拖尾 / 水滴 / 水花都在这层，拖动态经 gooey 滤镜融合成一坨水 */}
      {/*
        编辑期间不再卸载它，而是整层淡出：硬摘掉的话液态指示条会「啪」地消失，
        退出时又要从零重新量位置、先闪一下才归位。留着它、只把 opacity 收掉，
        退出时原位淡入即可。
      */}
      <div
        className={cn('kk-nav-water', renderEdit && 'kk-nav-water--away')}
        aria-hidden="true"
      >
        {/* 水花 / 湿痕：拖动时留在地上、会慢慢「干」掉的痕迹 */}
        {fx.map((f) => (
          <span
            key={f.id}
            aria-hidden
            className={f.kind === 'wet' ? 'kk-nav-wet' : 'kk-nav-ripple'}
            // dir 让痕迹朝行进方向偏一点，读起来像被带着甩出去
            style={{ top: f.y + f.dir * 7 }}
          />
        ))}
        {/* 拖尾水影：跟得比液体慢半拍，拖动时才有存在感 */}
        <div
          ref={tailRef}
          aria-hidden
          className={cn('kk-nav-liquid-tail', dragging && 'kk-nav-liquid-tail--on')}
        />
        {/* 重力水滴：受重力下坠、被弹簧拽回，经 gooey 与液体融成一颗将滴未滴的水珠 */}
        <div ref={dripRef} aria-hidden className="kk-nav-drip" />
        <div
          ref={liquidRef}
          aria-hidden
          className={cn(
            'kk-nav-liquid',
            box.ready && 'kk-nav-liquid-ready',
            dragging && 'kk-nav-liquid--drag',
          )}
          style={{
            transform: `translate3d(${box.left}px, ${box.top}px, 0)`,
            width: box.width,
            height: box.height,
          }}
        >
          {/* 条内的流动纹理：完整特效下常驻涌动，拖动时按速度滚动 */}
          <span ref={flowRef} className="kk-nav-liquid-flow" />
        </div>
      </div>
      {/* 文本层：单独拎出，不参与 gooey 滤镜，文字保持清晰 */}
      <div className="kk-nav-items">
        {renderEdit ? (
          <div className="kk-nav-edit-hint px-1 pb-1.5 text-[11px] leading-tight text-muted-foreground">
            {t('navEdit.hint')}
          </div>
        ) : null}
        {list.map((item, index) => {
          const isActive = !renderEdit && index === active;
          // items 格式里 icon 是 glyph() 产出的 svg 元素，尺寸类用 withIconClass 补上
          const iconNode = withIconClass(item.icon, navIconClass);
          const hidden = hiddenSet.has(item.href);
          const hidable = isNavHidable(item.href);
          const label = (
            /*
             * 两份文案按端分别判定（手机看屏宽百分比、电脑看像素），全称/短名只在变窄的
             * 那一端切换；truncate 兜底：压到下限短名也放不下时走省略号，不撑破药丸。
             * 隐藏态只把名字压淡——图标与右侧按钮保持清楚，否则恢复按钮也看不见。
             */
            <span className={cn('min-w-0 truncate', navTextWrapClass, hidden && 'opacity-40')}>
              <span className={navFullClass}>{t(item.navKey)}</span>
              <span className={navShortClass}>{t(item.shortKey)}</span>
            </span>
          );

          if (renderEdit) {
            return (
              <div
                key={item.href}
                ref={(el) => {
                  bindReorder(item.href, el);
                }}
                data-nav-index={index}
                onPointerDown={(e) => startDrag(item.href, e)}
                title={hidden ? t('navEdit.hiddenNote') : t('navEdit.drag')}
                className={cn(
                  'kk-nav-item relative w-full cursor-grab touch-none',
                  'kk-nav-item-idle',
                  // 被拖起来的那枚：抬升 + 描边，读起来像被拎出列表
                  dragHref === item.href && 'z-30 shadow-lg shadow-black/10 ring-1 ring-teal-400/40',
                  // 被隐藏的项是「新长出来的」：进入时从压扁状态展开，而不是凭空出现
                  hidden && 'kk-nav-item--unfold',
                )}
                style={{ touchAction: 'none', ...staggerVars(index, list.length) }}
              >
                {/* 低配档的落点提示：就在目标位置上方画一条线 */}
                {dropIndex === index ? (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute -top-px left-1 right-1 h-0.5 rounded-full bg-teal-500/80"
                  />
                ) : null}
                {iconNode}
                {label}
                {/* 操作区：可隐藏的给叉号 / 恢复，不可隐藏的给一把小锁说明原因 */}
                <span className="kk-nav-tools ml-auto flex shrink-0 items-center">
                  {hidable ? (
                    <button
                      type="button"
                      // 按下不能冒泡给条目，否则一次点击会被当成拖拽起点
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onToggleHide(item.href);
                      }}
                      title={hidden ? t('navEdit.restore') : t('navEdit.hide')}
                      aria-label={hidden ? t('navEdit.restore') : t('navEdit.hide')}
                      className={cn(
                        'inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors',
                        'hover:bg-white/45',
                        hidden ? 'text-teal-600' : 'text-muted-foreground hover:text-rose-600',
                      )}
                    >
                      {hidden ? <RotateCcw className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" />}
                    </button>
                  ) : (
                    <span
                      title={t('navEdit.locked')}
                      aria-label={t('navEdit.locked')}
                      className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground/50"
                    >
                      <Lock className="h-3 w-3" />
                    </span>
                  )}
                </span>
              </div>
            );
          }

          return (
            <QuietNav
              key={item.href}
              ref={(el) => {
                setItemRef(index, el);
                bindItem(index, el);
              }}
              to={item.href}
              data-tour={item.tour ?? NAV_TOUR_ID[item.href]}
              data-nav-index={index}
              aria-current={isActive ? 'page' : undefined}
              onClick={markManualNav}
              className={cn(
                'kk-nav-item relative w-full',
                isActive ? 'kk-nav-item-active' : 'kk-nav-item-idle',
                dragging && hoverIndex === index && 'kk-nav-item--drop',
                // 图标被收掉时把文字居中（编辑态不参与：那一行右侧还有叉号 / 小锁占位）
                navCenterClass,
              )}
              style={staggerVars(index, list.length)}
            >
              {iconNode}
              {label}
            </QuietNav>
          );
        })}
        {/* 拖到最后一项之下的落点线 */}
        {renderEdit && dropIndex === list.length ? (
          <span
            aria-hidden
            className="pointer-events-none relative -mt-1 block h-0.5 rounded-full bg-teal-500/80"
          />
        ) : null}
      </div>
    </nav>
  );
}

/**
 * Android APK 内嵌 WebView 的标记：Kotlin 侧在 userAgent 里追加了 KakakeAndroid/1.0。
 * 桌面浏览器中不含此串。用于隐藏 Android 上无意义的退出登录（APK 自动登录、无登录页）。
 */
function isKakakeAndroid(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /KakakeAndroid/i.test(navigator.userAgent);
}

/** 取咔咔珂版本号（协议门禁接口顺带返回，轻量） */
function useFrameworkVersion(): string {
  const [version, setVersion] = useState('');
  useEffect(() => {
    let cancelled = false;
    api.agreementState()
      .then((r) => { if (!cancelled) setVersion(String(r.version || '').trim()); })
      .catch(() => { /* 拿不到就不显示 */ });
    return () => { cancelled = true; };
  }, []);
  return version;
}

const ANDROID_NO_LOGIN = import.meta.env.VITE_KAKAKE_ANDROID_NO_LOGIN === true;

/** kakake 的 GitHub 仓库地址 */
const REPO_URL = 'https://github.com/tc-404/kakake';

/** GitHub 仓库图标按钮 */
function GitHubRepoLink({ className }: { className?: string }) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => openExternalUrl(REPO_URL)}
      title={t('components.githubRepo')}
      aria-label={t('components.githubRepo')}
      className={cn(
        'inline-flex cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors',
        'hover:bg-white/35 hover:text-slate-800',
        className,
      )}
    >
      <Github className="h-4 w-4" />
    </button>
  );
}

function Brand({ version, title }: { version: string; title: string }) {
  // 侧栏按四字宽度收窄了，品牌字相应降一档；版本徽标放不下时换行，不硬挤。
  // 极窄栏（容器查询见 shell-layout.css）：完整品牌字与版本徽标放不下，改成居中的首字方牌。
  const initial = Array.from(title.trim())[0] || 'K';
  return (
    <div data-tour="brand-title" className="kk-sidebar-brand min-w-0 leading-tight" title={title}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="kk-brand-full kk-logo-text truncate text-lg font-semibold tracking-tight">{title}</span>
        {version ? (
          <span className="kk-brand-version">
            <UpdateCenter version={version} large />
          </span>
        ) : null}
      </div>
      <span aria-hidden className="kk-brand-mini kk-logo-text">{initial}</span>
    </div>
  );
}

/**
 * 侧边栏宽度：手机按屏宽百分比、电脑按像素（设置 → 界面外观滑杆）。applyAppearanceTokens 写出
 * --kk-sidebar-w-mobile / -pc 两个变量，globals.css 按 768px 断点收敛成本派生量，侧栏只挂一个
 * 无断点宽度类（避免被同优先级 md 宽度类反压）；折叠时外层收到 0，内容靠它保持原宽。
 */
const SIDEBAR_W = 'w-[var(--kk-sidebar-w)]';

/** 开合过渡：与全站液态指示同一条缓动曲线，尊重「减少动效」设置 */
const SIDEBAR_MOTION = 'transition-[transform,width,margin] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none';

/** 桌面断点：与 globals.css 的 @media (min-width: 768px) 及 content-push.ts 保持同一根线 */
const DESKTOP_QUERY = '(min-width: 768px)';

/** 侧栏开合记忆的存储键（沿用全站 kk- 前缀，同 kk-appearance / kk-perf-mode） */
const SIDEBAR_OPEN_KEY = 'kk-sidebar-open';

/** 当前是否落在桌面断点（宽屏）一侧 */
function isDesktopViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia(DESKTOP_QUERY).matches;
}

/** 响应式的桌面断点判断（跨断点时重渲染，供顶栏标题策略使用） */
function useIsDesktopViewport(): boolean {
  const [isDesktop, setIsDesktop] = useState(isDesktopViewport);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(DESKTOP_QUERY);
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isDesktop;
}

/** 读回桌面端上次记下的开合状态；读不到（首次进入 / 隐私模式）按收起处理 */
function readStoredSidebarOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(SIDEBAR_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * 「排在第一位的就是首页」这次改道是否已经应用过（同一次页面加载只跑一次）。
 */
let navHomeApplied = false;

/**
 * 本次会话里用户是否自己点过侧栏导航。存 sessionStorage（非模块级变量）是关键：
 * 模块级变量刷新即失效，「手动点回总览 → 刷新」又会被弹到自定义首页；sessionStorage
 * 刷新还在、关标签页才失效——会话内尊重手动选择，下次进来才回自定义首页。
 */
const NAV_MANUAL_KEY = 'kk.nav.manual';

/** 用户点了一次导航：记下来，本次会话内不再替他改道 */
function markManualNav(): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(NAV_MANUAL_KEY, '1');
  } catch {
    /* 隐私模式写不进就算了，退化为「每次加载都改道」 */
  }
}

function hasManualNav(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return sessionStorage.getItem(NAV_MANUAL_KEY) === '1';
  } catch {
    return false;
  }
}

/** 改完首页后清掉：让新首页在下一次加载时生效，而不是被上次的手动记录一直压着 */
function clearManualNav(): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.removeItem(NAV_MANUAL_KEY);
  } catch {
    /* 同上 */
  }
}

/**
 * 侧栏初始开合状态。电脑端还原上次记下的状态——刷新只是组件重挂载，不该当成用户操作
 * 把侧栏收掉（此前硬编码 false 导致宽屏每次刷新侧栏自动关闭）。手机端一律收起：
 * 窄屏侧栏是覆盖式抽屉，默认展开会盖住主内容。
 */
function initialSidebarOpen(): boolean {
  return isDesktopViewport() ? readStoredSidebarOpen() : false;
}

function ConsoleShellInner({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // 完整特效档：侧栏 / 顶栏挂上宿主标记，让 glisse 玻璃接管其材质（见 styles/glisse.css）
  const fullEffects = useFullEffects();
  const glisseHostClass = fullEffects ? 'kk-glisse-host' : undefined;
  useSessionActivity(true);
  const version = useFrameworkVersion();
  const brandTitle = useBrandTitle();
  const t = useT();
  // 侧栏编辑态要先于形态判定拿到：编辑时多出的工具按钮会吃掉文字宽度
  const [navEdit, setNavEdit] = useState(false);
  // 侧栏窄栏形态（两字短名 / 收掉图标）：底部这一行的按钮与导航项共用同一套判定
  const {
    fullClass: navFullClass,
    shortClass: navShortClass,
    iconClass: navIconClass,
    centerClass: navCenterClass,
    textWrapClass: navTextWrapClass,
    iconBtnClass,
    iconRowClass,
    mobileCenter,
    pcCenter,
  } = useSidebarShape(navEdit);
  /**
   * 侧栏开合。初始值见 initialSidebarOpen()：电脑端还原上次状态（刷新不关）、
   * 手机端收起。展开后只由用户自己关（电脑点顶栏按钮，手机点侧栏外的空白或按 Esc）。
   */
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebarOpen);
  const pageTitle = usePageHeaderTitle() || titleFromPath(pathname, t);
  const hideGlobalUpdate = usePageHeaderHideGlobalUpdate();
  const isDesktop = useIsDesktopViewport();
  /**
   * 顶栏是否显示品牌字：电脑端侧栏展开时品牌字已在侧栏左上角，顶栏再放就是同屏两个品牌，
   * 只留页面标题；侧栏收起后顶栏补回品牌字，否则看不到当前实例。手机端侧栏是覆盖抽屉、
   * 平时不可见，不参与判断，照旧显示。
   */
  const showBrandInHeader = !(isDesktop && sidebarOpen);
  const pageScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    prefetchSettings();
    const el = pageScrollRef.current;
    if (!el) return;
    return bindPageScrollPerf(el);
  }, []);

  /* ─────────── 侧栏导航自定义（顺序 + 隐藏，存后端 data/nav-layout.json） ─────────── */
  const navLayout = useSyncExternalStore(subscribeNavLayout, getNavLayoutSnapshot, getNavLayoutSnapshot);
  /** 编辑中的草稿：改动先落在它身上，点「完成」才落库，中途放弃也不影响线上显示 */
  const [navDraft, setNavDraft] = useState<NavLayout>(navLayout);
  /** 当前路由对应的页面组件隐藏列表字段；没有组件化的页面为 null */
  const pageHiddenKey = PAGE_WIDGET_HIDDEN_KEY[pathname] ?? null;
  const [navSaving, setNavSaving] = useState(false);

  // 进来拉一次；此后 store 里一直有值
  useEffect(() => {
    void loadNavLayout();
  }, []);

  /*
   * 语言是实例级设置：别人在设置里切了，服务端经 /api/events 广播过来，
   * 这一页跟着切——否则同一个实例里各人各看一门语言，重启前都对不上。
   */
  useEventSource((msg) => {
    if (msg.type !== 'language') return;
    const lang = (msg.data as { lang?: unknown } | null)?.lang;
    if (lang === 'zh' || lang === 'en') setLanguageLocal(lang);
  });

  /**
   * 排在第一位的是首页。只在落在根路径时改道（登录后 / 直接敲域名进来都停在 /）；
   * 用户主动点过别的界面就不弹走。若用户是自己点回总览（或点回后刷新），本次不改道——
   * 判断依据见 NAV_MANUAL_KEY：会话内点过导航就一律尊重手动选择。
   */
  useEffect(() => {
    if (navHomeApplied) return;
    if (!isNavLayoutLoaded()) return;
    navHomeApplied = true;
    if (hasManualNav()) return;
    const first = applyNavLayout(NAV, getNavLayoutSnapshot())[0]?.href;
    if (!first || first === '/' || pathname !== '/') return;
    navigate(first, { replace: true });
  }, [navLayout, pathname, navigate]);

  /** 进入编辑：以当前布局为草稿起点 */
  const enterNavEdit = () => {
    setNavDraft(getNavLayoutSnapshot());
    setNavEdit(true);
  };

  /** 隐藏 / 恢复：只有白名单内的四项会走到这里（其余连叉号都没有） */
  const toggleNavHide = (href: string) => {
    setNavDraft((d) => {
      const hidden = d.hidden.includes(href)
        ? d.hidden.filter((h) => h !== href)
        : [...d.hidden, href];
      return { ...d, hidden };
    });
  };

  /** 编辑模式里切换当前页面组件的冻结草稿：点对勾才和导航布局一起落库 */
  const togglePageWidget = useCallback((id: string) => {
    if (!pageHiddenKey) return;
    setNavDraft((d) => {
      const list = d[pageHiddenKey];
      const hidden = list.includes(id)
        ? list.filter((h) => h !== id)
        : [...list, id];
      return withPageHidden(d, pageHiddenKey, hidden);
    });
  }, [pageHiddenKey]);

  /** 重置草稿：侧边栏恢复出厂顺序与默认显隐，不影响各页面的组件隐藏草稿 */
  const resetSidebarDraft = () => {
    setNavDraft((d) => ({
      ...d,
      order: [...DEFAULT_NAV_LAYOUT.order],
      hidden: [...DEFAULT_NAV_LAYOUT.hidden],
    }));
  };

  /** 重置草稿：当前页面组件全部恢复显示，不影响侧边栏草稿和其他页面 */
  const resetPageDraft = () => {
    if (!pageHiddenKey) return;
    setNavDraft((d) => withPageHidden(d, pageHiddenKey, []));
  };

  /** 完成编辑：落库成功才退出，失败就留在编辑态让人重试 */
  const finishNavEdit = async () => {
    setNavSaving(true);
    const saved = await saveNavLayout(navDraft);
    setNavSaving(false);
    if (!saved) {
      toast.error(t('navEdit.saveFailed'));
      return;
    }
    // 顺序可能刚改过：清掉「用户手动点过」的记录，让新的第一位在下一次加载时生效
    clearManualNav();
    setNavEdit(false);
  };

  /*
   * 电脑端把开合状态记到本地、刷新后还原。手机端刻意不记：把手机上的临时开合写进去，
   * 旋转屏幕 / 缩放窗口时两端互相覆盖，反而丢掉电脑端偏好。
   */
  useEffect(() => {
    if (!isDesktopViewport()) return;
    try {
      localStorage.setItem(SIDEBAR_OPEN_KEY, sidebarOpen ? '1' : '0');
    } catch { /* 隐私模式等写不进去，忽略，只影响本次会话 */ }
  }, [sidebarOpen]);

  /*
   * 视口跨断点时对齐一次：缩到手机宽度 → 收起（抽屉不能默认遮主内容）；
   * 放大回电脑宽度 → 还原电脑端上次状态。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(DESKTOP_QUERY);
    const onChange = (e: MediaQueryListEvent) => {
      setSidebarOpen(e.matches ? readStoredSidebarOpen() : false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 注意：这里刻意不监听 pathname。导航切换不自动收起侧栏，否则在侧栏里连点几个
  // 界面会被打断；要关就由用户自己关。
  // Esc 仍然收起——它同样算「用户手动关闭」，且给键盘用户留一条退路。
  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // 导览关弹层 / 下拉菜单时派发的合成 Esc 不应该连带收起侧栏
      if (e.key === 'Escape' && !isSyntheticTourEscape(e)) setSidebarOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen]);

  /*
   * 侧栏开合时给主内容区一次水平冲量（「被推挤」手感）：只喂 sidebarOpen 一个信号，
   * 方向由它决定，窄屏 / 减少动效判断在 content-push 内部。首次挂载跳过——进界面不该无故动。
   */
  const pushPrimed = useRef(false);
  const mainRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pushPrimed.current) {
      pushPrimed.current = true;
      return;
    }
    pushContent(mainRef.current, sidebarOpen);
  }, [sidebarOpen]);

  const logout = async () => {
    try {
      await api.logout();
    } catch { /* ignore */ }
    setStoredToken('');
    clearAuthGateCache();
    resetAnnouncementUpdateCheck();
    // 复位模块级一次性状态：换账号登录后「首位即首页」改道要重新生效，更新中心回到未检查态
    navHomeApplied = false;
    resetUpdateCenterState();
    // Android 版没有登录界面：退出后直接重载，回到免登录控制台
    if (ANDROID_NO_LOGIN) {
      window.location.reload();
      return;
    }
    navigate('/login', { replace: true });
  };

  /*
   * 布局编辑上下文必须稳定引用：
   * 页面每渲染一次都会调用 usePageHeader（其 effect 里的 patch 会触发外壳重渲染），
   * 若这里每次新建对象/Set，消费该上下文的页面（总览、插件列表）会被外壳带着重渲染，
   * 与 usePageHeader 形成「渲染 → setPatch → 外壳重渲染 → 页面消费上下文重渲染」的死循环，
   * 会把路由切换（React 过渡）一直饿死——URL 变了但页面不换。
   */
  const layoutReady = isNavLayoutLoaded();
  const pageHiddenList = pageHiddenKey
    ? (navEdit ? navDraft[pageHiddenKey] : navLayout[pageHiddenKey])
    : null;
  const layoutEditValue = useMemo(() => ({
    editing: navEdit,
    layoutReady,
    hiddenWidgets: new Set<string>(pageHiddenList ?? []),
    toggleWidget: togglePageWidget,
  }), [navEdit, layoutReady, pageHiddenList, togglePageWidget]);

  return (
    <>
      <AnnouncementUpdateDialog />
      <UpdateInstallOverlay />
      <Suspense fallback={null}><ProductTour /></Suspense>
      {/* 侧边栏「液态玻璃」形变滤镜：feTurbulence 生成缓慢流动的分形噪声，
          经 feDisplacementMap 揉动玻璃**内部的折射光斑**（只挂在 .kk-nav-liquid-flow 上）。
          不要把整条玻璃一起位移——那会把 1px 描边和 inset 高光撕成高低不一的碎线。
          <animate> 让 baseFrequency 循环变化，光斑得以「一直在涌」 */}
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
        <defs>
          <filter
            id="kk-nav-glass"
            x="-40%"
            y="-40%"
            width="180%"
            height="180%"
            colorInterpolationFilters="sRGB"
          >
            <feTurbulence
              type="fractalNoise"
              baseFrequency="0.018 0.022"
              numOctaves="2"
              seed="5"
              result="noise"
            >
              <animate
                attributeName="baseFrequency"
                dur="13s"
                values="0.018 0.022;0.023 0.028;0.018 0.022"
                repeatCount="indefinite"
              />
            </feTurbulence>
            <feDisplacementMap
              in="SourceGraphic"
              in2="noise"
              scale="6"
              xChannelSelector="R"
              yChannelSelector="G"
              result="warped"
            />
            {/* 位移之后再柔化一次：光斑永远是软的，不会被噪声揉出硬边 */}
            <feGaussianBlur in="warped" stdDeviation="1.2" />
          </filter>
        </defs>
      </svg>
      <div className="kk-ambient flex h-dvh max-h-dvh overflow-hidden">
        {/* glisse 折射的背景标记：与侧栏 / 顶栏同级、在其身后，非 Chromium 下也能弯折 */}
        <GlassBackdrop />
        <AmbientVideo />
        <BackgroundPresetLayer />

        {/*
         * 侧栏：手机与电脑共用一份，宽度由「设置 → 界面外观」的两根调节条决定
         * （手机按屏宽百分比，默认约三分之二；电脑按像素，默认比原来宽 60px）。
         * - 手机：左侧抽屉滑入，侧栏之外是遮罩层，点空白收起
         * - 电脑：占位侧栏，靠宽度过渡收放（挤开主内容，不盖在上面）
         */}
        <div
          aria-hidden={!sidebarOpen}
          onClick={() => setSidebarOpen(false)}
          className={cn(
            'fixed inset-0 z-40 bg-black/25 transition-opacity duration-300 motion-reduce:transition-none md:hidden',
            sidebarOpen ? 'opacity-100' : 'pointer-events-none opacity-0',
          )}
        />
        <aside
          // 收起（手机抽屉合上 / 电脑折叠）后整栏不可交互：仅 overlay 有 aria-hidden 不够，
          // aside 里的导航与按钮仍可 Tab / 被读屏触达；React 19 直接支持 inert 布尔属性
          inert={!sidebarOpen}
          className={cn(
            'kk-sidebar overflow-hidden',
            glisseHostClass,
            SIDEBAR_W,
            SIDEBAR_MOTION,
            'fixed inset-y-0 left-0 z-50 rounded-r-[1.35rem]',
            sidebarOpen ? 'translate-x-0' : '-translate-x-full',
            /*
             * 电脑端必须 relative + 显式 z-index：static 的 z-index 不生效，会掉到「块级非定位
             * 后代」绘制层，被 absolute + z-index:0 的背景层 .kk-ambient::after 盖住（该层
             * pointer-events:none 点击穿透，表现为「看不见但盲点能点到」）。relative 占位不变、
             * z-1 压住背景层，inset-auto 清掉手机端 fixed 的 inset-y-0/left-0。
             */
            'md:relative md:inset-auto md:z-[1] md:my-3 md:translate-x-0 md:h-[calc(100%-1.5rem)] md:rounded-[1.35rem]',
            // 折叠态：宽度收到 0，同时去掉玻璃边框与投影，否则会留一条竖线
            sidebarOpen ? 'md:ml-3 md:mr-2' : 'md:ml-0 md:mr-0 md:w-0 md:border-0 md:shadow-none',
          )}
        >
          {/* 完整特效档：glisse 玻璃材质铺满侧栏，盖住 .kk-sidebar 自身的背景/阴影；
              低配档此层不渲染，侧栏样式与改动前完全一致。 */}
          <GlassSurface />
          {/* 内容保持固定宽度：外层收放到 0 时文字不会被压得重排；作为容器查询基准适配极窄档 */}
          <div className={cn('kk-sidebar-inner flex h-full flex-col', SIDEBAR_W)}>
            <div className="kk-sidebar-head flex min-h-[4rem] shrink-0 flex-col justify-center gap-1 px-3 py-3">
              <Brand version={version} title={brandTitle} />
            </div>
            <div className="kk-sidebar-divider mx-3 h-px shrink-0 bg-gradient-to-r from-transparent via-white/55 to-transparent" />
            <div className="min-h-0 flex-1 overflow-y-auto no-scrollbar py-3">
              <SidebarNav
                layout={navEdit ? navDraft : navLayout}
                editMode={navEdit}
                onToggleHide={toggleNavHide}
                onReorder={(order) => setNavDraft((d) => ({ ...d, order }))}
              />
            </div>
            <div className="kk-sidebar-divider mx-3 my-1 h-px shrink-0 bg-gradient-to-r from-transparent via-white/40 to-transparent" />
            <div className="kk-sidebar-footer shrink-0 p-2 pt-1.5">
              {/* 导航编辑与 GitHub 同一行：编辑在左、仓库在右；编辑模式时编辑右侧滑出两枚重置按钮 */}
              <div className={cn('kk-sidebar-toolbar mb-1.5 flex items-center gap-1', iconRowClass)}>
                <div className={cn('kk-sidebar-toolcluster flex min-w-0 items-center', navEdit ? 'gap-1' : 'gap-0')}>
                  <button
                    type="button"
                    data-tour="nav-edit"
                    onClick={() => (navEdit ? void finishNavEdit() : enterNavEdit())}
                    disabled={navSaving}
                    title={navEdit ? t('navEdit.done') : t('navEdit.enter')}
                    aria-label={navEdit ? t('navEdit.done') : t('navEdit.enter')}
                    className={cn(
                      // 只留图标：侧栏底部这一行是「编辑 + GitHub」两个同尺寸的图标按钮，
                      // 多出「编辑导航」四个字会让左边这枚明显更宽、整行看着偏重
                      'kk-sidebar-tool-btn inline-flex items-center justify-center rounded-lg transition-colors',
                      'hover:bg-white/35',
                      // 极窄档收成 28px：32 + 4 + 32 加上左右内边距会超出下限宽度，
                      // 右边那枚会被 aside 的 overflow-hidden 切掉一角。
                      // 手机（< 20%）与电脑（< 105px）各判一次，尺寸类同样分两份。
                      iconBtnClass,
                      // 编辑模式一行要容纳 编辑 + 两个重置 + GitHub 共四枚，统一收成 28px，
                      // 默认 148px 侧栏内宽 132px 刚好放得下（4×28 + 3×4）。
                      navEdit && 'h-7 w-7 md:h-7 md:w-7',
                      navEdit
                        ? 'bg-white/45 text-slate-800'
                        : 'text-muted-foreground hover:text-slate-800',
                      navSaving && 'opacity-60',
                    )}
                  >
                    {/*
                      铅笔 ↔ 对勾：换个 key 强制重新挂载，让新图标自己转进来，
                      否则两个图标是直接替换、没有交代。
                    */}
                    <span key={navEdit ? 'done' : 'edit'} className="kk-nav-edit-icon inline-flex">
                      {navEdit ? <Check className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
                    </span>
                  </button>
                  <div
                    className="kk-sidebar-reset-group"
                    data-open={navEdit ? 'true' : 'false'}
                    aria-hidden={!navEdit}
                  >
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={resetSidebarDraft}
                        disabled={!navEdit || navSaving}
                        title={t('navEdit.resetSidebar')}
                        aria-label={t('navEdit.resetSidebar')}
                        className="kk-sidebar-reset-btn kk-sidebar-tool-btn"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (pageHiddenKey) resetPageDraft();
                        }}
                        disabled={!navEdit || navSaving || !pageHiddenKey}
                        title={pageHiddenKey ? t('navEdit.resetPage') : t('navEdit.resetPageUnavailable')}
                        aria-label={pageHiddenKey ? t('navEdit.resetPage') : t('navEdit.resetPageUnavailable')}
                        className="kk-sidebar-reset-btn kk-sidebar-tool-btn"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
                <GitHubRepoLink className={cn(iconBtnClass, 'kk-sidebar-tool-btn', navEdit && 'h-7 w-7 md:h-7 md:w-7')} />
              </div>
              {/*
                退出登录从顶栏移到侧栏：顶栏只留标题与当前界面的操作。
                窄栏下跟着导航项一起降级——否则「退出登录」四个字会把这一行撑破，
                而四字全称 + 16px 图标在窄栏里根本放不下。两端各按自己的阈值判定：
                - 电脑 < 140px → 两字短名（退出 / Exit）；< 105px → 收掉图标只留文字；
                  < 80px → 文字也放不下，只留图标
                - 手机 < 40%   → 两字短名；< 25% → 只留文字（收图标）；< 20% → 只留图标
              */}
              {/* Android 版用固定密钥自动登录、没有登录页，退出登录后用户无法重新登录
                  （App 内不给输密码的入口），会出现"退回 splash 后再也进不去"的死局。
                  由 Kotlin 注入的 UA 标记识别，直接隐藏退出登录按钮。 */}
              {isKakakeAndroid() ? null : (
                <Button
                  variant="ghost"
                  size="sm"
                  // 图标被收掉时文字居中：这里的对齐写在 .kk-sidebar-logout 里，
                  // 用不上 Tailwind 的 justify 工具类，得走专门的两条覆盖规则
                  className={cn(
                    'kk-sidebar-logout',
                    mobileCenter && 'kk-sidebar-logout--center',
                    pcCenter && 'kk-sidebar-logout--center-md',
                  )}
                  onClick={logout}
                  title={t('components.logout')}
                >
                  <LogOut className={navIconClass} />
                  <span className={cn('min-w-0 truncate', navTextWrapClass)}>
                    <span className={navFullClass}>{t('components.logout')}</span>
                    <span className={navShortClass}>{t('components.logoutShort')}</span>
                  </span>
                </Button>
              )}
            </div>
          </div>
        </aside>

        <div ref={mainRef} className="kk-ambient-main relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/*
           * 顶栏：手机与电脑同一套（手机样式），只显示「应用标题 · 当前界面标题」
           * 与当前界面的操作；最左侧按钮开合侧栏。
           *
           * 用 absolute 悬浮（而不是 flex 里 shrink-0 占位）是刻意的：占位写法下
           * 顶栏会实打实吃掉顶部 60px，主内容永远滚不到它后面，滚动时顶栏里透出来的
           * 一直只是氛围背景——看着就像「顶栏自带一层背景、内容从它下面被切断」。
           * 悬浮之后主内容能一路滚到顶栏背后，透过毛玻璃继续可见。
           * 代价是主内容得自己留出等高的 padding-top，否则首屏会被压住（见下方注释）。
           */}
          <header
            className={cn(
              'kk-glass-nav absolute inset-x-3 z-20 flex h-12 items-center gap-1 rounded-[1.15rem] px-2',
              glisseHostClass,
            )}
            style={{ top: 'max(0.75rem, var(--safe-top))' }}
          >
            {/* 完整特效档：顶栏也换成 glisse 玻璃，与侧栏同一套材质 */}
            <GlassSurface />
            <Button
              variant="ghost"
              size="icon"
              data-tour="nav-toggle"
              className="h-8 w-8 shrink-0 text-slate-600 hover:bg-white/35"
              title={sidebarOpen ? t('components.sidebarCollapse') : t('components.sidebarExpand')}
              aria-label={sidebarOpen ? t('components.sidebarCollapse') : t('components.sidebarExpand')}
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              {sidebarOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </Button>
            <PageHeaderLeadingSlot />
            <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
              {/* 与侧栏品牌字共用导览锚点：导览只会高亮当前可见的那个 */}
              {/* 手机竖屏：品牌名 + 分隔点 + 页面标题三者挤在 ~104px 里，结果两边都被
                  截成「咔…」「插件…」。品牌在抽屉里还有一份，手机上让位给页面标题更实用。 */}
              {showBrandInHeader ? (
                <span data-tour="brand-title" className="kk-logo-text hidden truncate font-semibold tracking-tight sm:inline">{brandTitle}</span>
              ) : null}
              {pageTitle ? (
                <>
                  {showBrandInHeader ? (
                    <span aria-hidden className="hidden shrink-0 text-slate-400 sm:inline">·</span>
                  ) : null}
                  <span className="truncate text-sm text-slate-600">{pageTitle}</span>
                </>
              ) : null}
            </div>
            {/*
             * 更新入口不能只藏在侧栏：桌面首次访问（没留下展开记录）与手机抽屉默认都是收起的，
             * 版本号徽标连同 NEW 红点一起不可见，用户根本不知道有更新。
             * 侧栏收起时在顶栏补一个入口：桌面给版本号徽标，手机给 32px 云朵图标（带 NEW 点），
             * 侧栏展开后这里自动让位，同屏只留一个可见入口。
             */}
            {!sidebarOpen && version ? (
              <UpdateCenter
                version={version}
                large={isDesktop}
                icon={!isDesktop}
                hidden={!isDesktop && hideGlobalUpdate}
              />
            ) : null}
            <PageHeaderActionsSlot />
            <GitHubRepoLink className="h-8 w-8 shrink-0" />
          </header>

          {/*
           * 内边距必须挂在滚动容器自己身上，不能挂在外层 <main>。
           * overflow 裁的是「padding box」，挂在外面时滚动容器的 padding box
           * 正好和卡片边缘重合，卡片四边的投影被齐根切掉（左右尤其彻底，
           * 一眼看上去就是阴影被吞了、只剩上下两道）。挂进来之后，
           * 这圈 padding 就是阴影的作画余量，四边都能完整画出来。
           *
           * <main> 用 marginTop 顶到与顶栏同一条 top 上。
           *
           * ⚠️ 顶部留白（原「顶栏 h-12 + 手机 .75rem / 电脑 1.25rem」）**不能**留在这个
           * 滚动容器上，必须挪到页面外层的 .kk-page-enter（见 App.tsx）。原因：
           * position: sticky 的吸顶基准不是滚动容器的 padding box 顶边，而是**内容盒顶边**；
           * 这里挂 padding-top 会把基准整体下推同样多。于是页面里 `sticky top-12` 的工具栏
           * 静止时就被顶下去 48px、正好压在列表上——资源商城搜索栏与卡片重叠就是这么来的
           * （实测：容器 pt=4.25rem 时工具栏静止在 y=128，列表头顶在 y=154）。
           * 挪到内层后滚动容器内容盒顶边回到顶栏上沿，工具栏静止落在首屏留白处、
           * 吸顶时正好停在顶栏下沿（y=60）。留白仍是滚动内容的一部分，往上滚依旧穿过顶栏区间。
           *
           * 底部留白由内容层的 `.kk-page-flow::after`（见 globals.css）撑出，这里不要再挂
           * padding-bottom：本容器是 flex + overflow-y:auto，内容溢出时 padding-bottom
           * 会被浏览器忽略（留白恒为 0）；透明下边框虽然能撑高度，却把空间留在裁剪边界之外，
           * 最后一张卡片的投影会被切断；挂在 .kk-page-enter 末尾的垫片也不行——它和本容器
           * 一样被 flex-1 + min-h-0 封顶在视口高度，长内容是从盒子上「漫出去」的，
           * 垫片会被埋在内容中间。垫片必须挂在跟着内容长高的那一层（.kk-page-flow）的末尾，
           * 才既在裁剪区内、又在所有内容之后，滚到底才让出位置，静止的短页面不受影响。
           */}
          <main
            // 主区四角加圆角：滚到中间态时内容卡片圆角已滚出视口，会露出 main 自身直角；加
            // rounded 后视口顶/底左右角永远圆角，与侧栏 rounded-[1.35rem] 呼应（main 是
            // overflow-hidden，圆角对内部滚动内容裁剪）。代价：内容贴近视口顶/底被咬 1.25rem
            // 一角——顶部有 pt-3.75rem 留白、sticky 工具栏会遮挡，仅无 sticky 长页面滚到中间可见。
            className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[1.25rem]"
            // 与顶栏同一个 top：滚动内容的裁切边缘正好落在顶栏上沿，
            // 否则顶栏上方那 12px 会露出半截内容再被硬生生切掉
            style={{ marginTop: 'max(0.75rem, var(--safe-top))' }}
          >
            <div
              ref={pageScrollRef}
              data-kk-page-scroll
              className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain no-scrollbar px-4 [-webkit-overflow-scrolling:touch] md:px-6"
            >
              <LayoutEditContext.Provider value={layoutEditValue}>
                {children}
              </LayoutEditContext.Provider>
            </div>
          </main>
        </div>
      </div>
    </>
  );
}

export function ConsoleShell({ children }: { children: ReactNode }) {
  return (
    <AuthGuard>
      <PageHeaderProvider>
        <ConsoleShellInner>{children}</ConsoleShellInner>
      </PageHeaderProvider>
    </AuthGuard>
  );
}
