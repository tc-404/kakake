/**
 * 产品导览的步骤定义表（纯数据 + enter/skipIf 回调）。
 */
import { getNavLayoutSnapshot } from '@/lib/nav-layout';
import {
  type TourSurface,
  closeAiProfile,
  closeColorDialog,
  closeConnAdd,
  closeConnDialog,
  closeOpDetail,
  closeSimConfig,
  closeStoreDetail,
  closeUpdateCenter,
  clearStoreCategory,
  hasAiSessions,
  hasConnCards,
  hasOpCards,
  hasPluginCards,
  hasStoreCards,
  openAiProfile,
  openAiProfileEdit,
  openAiSession,
  openColorDialog,
  openConnDialog,
  openConnQqWs,
  openConnQqGroup,
  openConnTypeModal,
  openOpDetail,
  openProxyDetail,
  openSimConfig,
  openStoreCategoryMenu,
  openStoreDetail,
  openUpdateCenter,
  pickStoreCategory,
} from './product-tour-dom';

export type Callout = { tone: 'warn' | 'tip'; text: string };

export type TourStep = {
  id: string;
  /** 进入该步骤前先跳转到此路由（已在该路由则不跳） */
  route?: string;
  /** 高亮目标的 CSS 选择器；省略或找不到则居中浮层展示 */
  target?: string;
  /** 强制居中浮层（不高亮） */
  center?: boolean;
  title: string;
  /** 正文，支持 **文字** 高亮 */
  body: string[];
  /** 醒目提示框 */
  callout?: Callout;
  /** 返回 true 时跳过该步骤（按当前页面实时判断） */
  skipIf?: () => boolean;
  /** 进入该步骤时的副作用（如打开/关闭连接管理弹窗），需幂等 */
  enter?: () => void;
  /**
   * 该步骤需要侧边栏处于什么状态。
   * 侧栏默认收起，而导航项 / 版本号徽标都在侧栏里——不展开就会高亮到被裁掉的位置。
   * 省略 = 收起（手机端侧栏是带遮罩的抽屉，展开会盖住内容区与顶栏）。
   */
  sidebar?: 'open' | 'close';
  /** 本步需要保留的导览浮层；切换场景时其余浮层统一收起 */
  surface?: TourSurface;
  /** 高亮描边的内边距（px） */
  padding?: number;
  /**
   * 高亮框的高度上限（px）。
   * 用于「容器铺满剩余空间、但内容只有一点点」的目标——比如日志区是 flex-1，
   * 高亮框会跟着撑到几百像素高、框住一大片空白。设了它，框就只从顶部往下量这么多。
   */
  maxHeight?: number;
  /**
   * 说明卡片宽度（px，仍受视口宽度限制）。
   * 宽弹窗左右只剩窄边时，用较窄的卡片贴边显示，避免盖住正在介绍的整个弹窗。
   */
  cardWidth?: number;
};

/** 导航项被用户自己隐藏了：对应的导览步骤无从高亮，跳过（编号不变） */
const NAV_TOUR_HREF: Record<string, string> = {
  'nav-dashboard': '/',
  'nav-connections': '/connections',
  'nav-plugins': '/plugins',
  'nav-plugin-store': '/plugin-store',
  'nav-tools': '/tools',
  'nav-render-tools': '/render-tools',
  'nav-open-platform': '/open-platform',
  'nav-ai': '/ai',
  'nav-simulate': '/simulate',
  'nav-logs': '/logs',
  'nav-proxy-api': '/proxy-api',
  'nav-settings': '/settings',
};

function navEntryHidden(tourId: string): boolean {
  const href = NAV_TOUR_HREF[tourId];
  if (!href) return false;
  return getNavLayoutSnapshot().hidden.includes(href);
}

/** 总览页某个组件被用户隐藏时，对应导览步骤直接跳过，避免找不到高亮目标 */
const dashboardWidgetHidden = (id: string) => getNavLayoutSnapshot().dashboardHidden.includes(id);
/** 插件列表页某个组件被用户隐藏时，对应导览步骤同样跳过 */
const pluginsWidgetHidden = (id: string) => getNavLayoutSnapshot().pluginsHidden.includes(id);
/** 开放平台页某个组件被用户隐藏时，对应导览步骤同样跳过 */
const openPlatformWidgetHidden = (id: string) => getNavLayoutSnapshot().openPlatformHidden.includes(id);
/** 运行日志页某个组件被用户隐藏时，对应导览步骤同样跳过 */
const logsWidgetHidden = (id: string) => getNavLayoutSnapshot().logsHidden.includes(id);
/** 系统设置页某个组件被用户隐藏时，对应导览步骤同样跳过 */
const settingsWidgetHidden = (id: string) => getNavLayoutSnapshot().settingsHidden.includes(id);

/**
 * 目标锚点当前是否真的渲染且在视口内。
 * 用于手机端把顶栏操作收进「更多」菜单 / 窄屏隐藏品牌字等场景：
 * 锚点不存在时跳过该步，避免导览抓不到目标而把上一步高亮留在屏幕上。
 */
function hasVisibleAnchor(anchor: string): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${anchor}"]`)).some((el) => {
    if (el.closest('[inert]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    // 页面内容可能在视口下方（导览会滚动过去），只需排除完全在屏幕左侧上方、被移走的隐藏侧栏
    if (r.right <= 0 || r.bottom <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
  });
}

export const STEPS: TourStep[] = [
  {
    id: 'dashboard',
    route: '/',
    target: '[data-tour="nav-dashboard"]',
    sidebar: 'open',
    title: 'tour.dashboardTitle',
    body: [
      'tour.dashboardBody1',
      'tour.dashboardBody2',
      'tour.dashboardBody3',
    ],
  },
  {
    id: 'nav-toggle',
    route: '/',
    target: '[data-tour="nav-toggle"]',
    // 顶栏按钮本身在任何侧栏状态下都在；手机端侧栏展开时是覆盖顶栏的抽屉，
    // 若保持展开会把高亮目标压在下面，所以这一步必须收起侧栏再框按钮。
    sidebar: 'close',
    title: 'tour.navToggleTitle',
    body: [
      'tour.navToggleBody1',
      'tour.navToggleBody2',
      'tour.navToggleBody3',
    ],
    callout: { tone: 'tip', text: 'tour.navToggleCallout' },
  },
  {
    id: 'nav-edit',
    route: '/',
    target: '[data-tour="nav-edit"]',
    sidebar: 'open',
    padding: 6,
    title: 'tour.navEditTitle',
    body: [
      'tour.navEditBody1',
      'tour.navEditBody2',
      'tour.navEditBody3',
    ],
    callout: { tone: 'tip', text: 'tour.navEditCallout' },
  },
  {
    id: 'dashboard-stats',
    route: '/',
    target: '[data-tour="dashboard-stats"]',
    title: 'tour.dashboardStatsTitle',
    body: [
      'tour.dashboardStatsBody1',
      'tour.dashboardStatsBody2',
    ],
    callout: { tone: 'tip', text: 'tour.dashboardStatsCallout' },
    skipIf: () => (
      dashboardWidgetHidden('stat.listen')
      && dashboardWidgetHidden('stat.connected')
      && dashboardWidgetHidden('stat.plugins')
      && dashboardWidgetHidden('stat.loaded')
    ),
  },
  {
    id: 'dash-stat-listen',
    route: '/',
    target: '[data-tour="dash-stat-listen"]',
    title: 'tour.dashStatListenTitle',
    body: [
      'tour.dashStatListenBody1',
      'tour.dashStatListenBody2',
    ],
    skipIf: () => dashboardWidgetHidden('stat.listen'),
  },
  {
    id: 'dash-stat-connected',
    route: '/',
    target: '[data-tour="dash-stat-connected"]',
    title: 'tour.dashStatConnectedTitle',
    body: [
      'tour.dashStatConnectedBody1',
      'tour.dashStatConnectedBody2',
    ],
    skipIf: () => dashboardWidgetHidden('stat.connected'),
  },
  {
    id: 'dash-stat-plugins',
    route: '/',
    target: '[data-tour="dash-stat-plugins"]',
    title: 'tour.dashStatPluginsTitle',
    body: [
      'tour.dashStatPluginsBody1',
      'tour.dashStatPluginsBody2',
    ],
    skipIf: () => dashboardWidgetHidden('stat.plugins'),
  },
  {
    id: 'dash-stat-loaded',
    route: '/',
    target: '[data-tour="dash-stat-loaded"]',
    title: 'tour.dashStatLoadedTitle',
    body: [
      'tour.dashStatLoadedBody1',
      'tour.dashStatLoadedBody2',
    ],
    skipIf: () => dashboardWidgetHidden('stat.loaded'),
  },
  {
    id: 'dashboard-connections',
    route: '/',
    target: '[data-tour="dashboard-connections"]',
    maxHeight: 320,
    title: 'tour.dashboardConnectionsTitle',
    body: [
      'tour.dashboardConnectionsBody1',
      'tour.dashboardConnectionsBody2',
      'tour.dashboardConnectionsBody3',
    ],
    callout: { tone: 'tip', text: 'tour.dashboardConnectionsCallout' },
    skipIf: () => dashboardWidgetHidden('connections'),
  },
  {
    id: 'dashboard-monitor',
    route: '/',
    target: '[data-tour="dashboard-monitor"]',
    maxHeight: 320,
    title: 'tour.dashboardMonitorTitle',
    body: [
      'tour.dashboardMonitorBody1',
      'tour.dashboardMonitorBody2',
    ],
    skipIf: () => (
      dashboardWidgetHidden('monitor.cpu')
      && dashboardWidgetHidden('monitor.mem')
      && dashboardWidgetHidden('monitor.disk')
      && dashboardWidgetHidden('info.os')
      && dashboardWidgetHidden('info.cpu')
      && dashboardWidgetHidden('info.sysUptime')
      && dashboardWidgetHidden('info.runtime')
    ),
  },
  {
    id: 'nav-connections',
    route: '/',
    target: '[data-tour="nav-connections"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-connections'),
    title: 'tour.navConnectionsTitle',
    body: [
      'tour.navConnectionsBody1',
      'tour.navConnectionsBody2',
    ],
  },
  {
    id: 'connections-refresh',
    route: '/connections',
    target: '[data-tour="connections-refresh"]',
    title: 'tour.connectionsRefreshTitle',
    body: [
      'tour.connectionsRefreshBody1',
      'tour.connectionsRefreshBody2',
    ],
    enter: () => {
      closeConnAdd();
      closeConnDialog();
    },
  },
  {
    id: 'connections-add',
    route: '/connections',
    target: '[data-tour="connections-add"]',
    title: 'tour.connectionsAddTitle',
    body: [
      'tour.connectionsAddBody1',
      'tour.connectionsAddBody2',
    ],
    callout: { tone: 'warn', text: 'tour.connectionsAddCallout' },
    enter: () => {
      closeConnAdd();
      closeConnDialog();
    },
  },
  {
    id: 'conn-type-modal',
    surface: 'conn-add',
    route: '/connections',
    target: '[data-tour="conn-type-list"]',
    title: 'tour.connTypeModalTitle',
    body: [
      'tour.connTypeModalBody1',
      'tour.connTypeModalBody2',
    ],
    callout: { tone: 'tip', text: 'tour.connTypeModalCallout' },
    enter: openConnTypeModal,
  },
  {
    id: 'conn-group-qq',
    surface: 'conn-add',
    route: '/connections',
    target: '[data-tour="conn-group-qq"]',
    title: 'tour.connGroupQqTitle',
    body: [
      'tour.connGroupQqBody1',
      'tour.connGroupQqBody2',
    ],
    callout: { tone: 'tip', text: 'tour.connGroupQqCallout' },
    enter: openConnQqGroup,
  },
  {
    id: 'conn-form',
    surface: 'conn-add',
    route: '/connections',
    target: '[data-tour="conn-form"]',
    title: 'tour.connFormTitle',
    body: [
      'tour.connFormBody1',
      'tour.connFormBody2',
    ],
    enter: openConnQqWs,
  },
  {
    id: 'conn-form-name',
    surface: 'conn-add',
    route: '/connections',
    target: '[data-tour="conn-form-appid"]',
    title: 'tour.connFormAppIdTitle',
    body: [
      'tour.connFormAppIdBody1',
      'tour.connFormAppIdBody2',
    ],
    enter: openConnQqWs,
  },
  {
    id: 'conn-form-token',
    surface: 'conn-add',
    route: '/connections',
    target: '[data-tour="conn-form-appsecret"]',
    title: 'tour.connFormAppSecretTitle',
    body: [
      'tour.connFormAppSecretBody1',
      'tour.connFormAppSecretBody2',
    ],
    enter: openConnQqWs,
  },
  {
    id: 'conn-form-submit',
    surface: 'conn-add',
    route: '/connections',
    target: '[data-tour="conn-form-submit"]',
    title: 'tour.connFormSubmitTitle',
    body: [
      'tour.connFormSubmitBody1',
      'tour.connFormSubmitBody2',
    ],
    callout: { tone: 'tip', text: 'tour.connFormSubmitCallout' },
    enter: openConnQqWs,
  },
  {
    // 有连接时：讲点开卡片能干嘛
    id: 'connections-card',
    route: '/connections',
    target: '.kk-conn-card',
    title: 'tour.connectionsCardTitle',
    body: [
      'tour.connectionsCardBody1',
      'tour.connectionsCardBody2',
    ],
    enter: () => {
      closeConnAdd();
      closeConnDialog();
    },
    skipIf: () => !hasConnCards(),
  },
  {
    id: 'conn-dialog-enable',
    surface: 'conn-dialog',
    route: '/connections',
    target: '[data-tour="conn-dialog-enable"]',
    title: 'tour.connDialogEnableTitle',
    body: [
      'tour.connDialogEnableBody1',
      'tour.connDialogEnableBody2',
    ],
    enter: openConnDialog,
    skipIf: () => !hasConnCards(),
  },
  {
    id: 'conn-dialog-plugins',
    surface: 'conn-dialog',
    route: '/connections',
    target: '[data-tour="conn-dialog-plugins"]',
    title: 'tour.connDialogPluginsTitle',
    body: [
      'tour.connDialogPluginsBody1',
      'tour.connDialogPluginsBody2',
    ],
    callout: { tone: 'warn', text: 'tour.connDialogPluginsCallout' },
    enter: openConnDialog,
    skipIf: () => !hasConnCards(),
  },
  {
    id: 'conn-dialog-actions',
    surface: 'conn-dialog',
    route: '/connections',
    target: '[data-tour="conn-dialog-actions"]',
    title: 'tour.connDialogActionsTitle',
    body: [
      'tour.connDialogActionsBody1',
      'tour.connDialogActionsBody2',
    ],
    enter: openConnDialog,
    skipIf: () => !hasConnCards(),
  },
  {
    id: 'connections-export',
    route: '/connections',
    target: '[data-tour="connections-export"]',
    title: 'tour.connectionsExportTitle',
    body: [
      'tour.connectionsExportBody1',
      'tour.connectionsExportBody2',
    ],
    callout: { tone: 'tip', text: 'tour.connectionsExportCallout' },
    // 上一步把「连接管理」弹窗打开了，不先关掉就会高亮到弹窗背后的区域
    enter: () => {
      closeConnAdd();
      closeConnDialog();
    },
  },
  {
    id: 'connections-import',
    route: '/connections',
    target: '[data-tour="connections-import"]',
    title: 'tour.connectionsImportTitle',
    body: [
      'tour.connectionsImportBody1',
      'tour.connectionsImportBody2',
      'tour.connectionsImportBody3',
      'tour.connectionsImportBody4',
    ],
    callout: { tone: 'tip', text: 'tour.connectionsImportCallout' },
    enter: () => {
      closeConnAdd();
      closeConnDialog();
    },
  },
  {
    id: 'nav-plugins',
    route: '/connections',
    target: '[data-tour="nav-plugins"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-plugins'),
    title: 'tour.navPluginsTitle',
    body: [
      'tour.navPluginsBody1',
      'tour.navPluginsBody2',
    ],
    enter: () => {
      closeConnAdd();
      closeConnDialog();
    },
  },
  {
    id: 'plugins-stats',
    route: '/plugins',
    target: '[data-tour="plugins-stats"]',
    title: 'tour.pluginsStatsTitle',
    body: [
      'tour.pluginsStatsBody1',
      'tour.pluginsStatsBody2',
    ],
    callout: { tone: 'warn', text: 'tour.pluginsStatsCallout' },
    skipIf: () => pluginsWidgetHidden('plugins.stats'),
  },
  {
    id: 'plugins-filter',
    route: '/plugins',
    target: '[data-tour="plugins-filter"]',
    title: 'tour.pluginsFilterTitle',
    body: [
      'tour.pluginsFilterBody1',
      'tour.pluginsFilterBody2',
      'tour.pluginsFilterBody3',
      'tour.pluginsFilterBody4',
    ],
    skipIf: () => pluginsWidgetHidden('plugins.filter'),
  },
  {
    id: 'plugins-toolbar',
    route: '/plugins',
    target: '[data-tour="plugins-toolbar"]',
    title: 'tour.pluginsToolbarTitle',
    body: [
      'tour.pluginsToolbarBody1',
      'tour.pluginsToolbarBody2',
      'tour.pluginsToolbarBody3',
    ],
    skipIf: () => pluginsWidgetHidden('plugins.toolbar'),
  },
  {
    id: 'plugins-upload',
    route: '/plugins',
    target: '[data-tour="plugins-upload"]',
    title: 'tour.pluginsUploadTitle',
    body: [
      'tour.pluginsUploadBody1',
      'tour.pluginsUploadBody2',
    ],
  },
  {
    id: 'plugins-import-link',
    route: '/plugins',
    target: '[data-tour="plugins-import-link"]',
    title: 'tour.pluginsImportLinkTitle',
    body: [
      'tour.pluginsImportLinkBody1',
      'tour.pluginsImportLinkBody2',
    ],
    callout: { tone: 'tip', text: 'tour.pluginsImportLinkCallout' },
    skipIf: () => !hasVisibleAnchor('plugins-import-link'),
  },
  {
    id: 'plugins-refresh',
    route: '/plugins',
    target: '[data-tour="plugins-refresh"]',
    title: 'tour.pluginsRefreshTitle',
    body: [
      'tour.pluginsRefreshBody1',
      'tour.pluginsRefreshBody2',
    ],
  },
  {
    id: 'plugins-card',
    route: '/plugins',
    target: '.kk-plugin-card',
    title: 'tour.pluginsCardTitle',
    body: [
      'tour.pluginsCardBody1',
      'tour.pluginsCardBody2',
    ],
    skipIf: () => !hasPluginCards(),
  },
  {
    id: 'plugin-kind',
    route: '/plugins',
    target: '[data-tour="plugin-kind-badge"]',
    title: 'tour.pluginKindTitle',
    body: [
      'tour.pluginKindBody1',
      'tour.pluginKindBody2',
      'tour.pluginKindBody3',
    ],
    callout: { tone: 'tip', text: 'tour.pluginKindCallout' },
    skipIf: () => !hasVisibleAnchor('plugin-kind-badge'),
  },
  {
    id: 'plugin-master-switch',
    route: '/plugins',
    target: '[data-tour="plugin-master-switch"]',
    title: 'tour.pluginMasterSwitchTitle',
    body: [
      'tour.pluginMasterSwitchBody1',
      'tour.pluginMasterSwitchBody2',
    ],
    callout: { tone: 'warn', text: 'tour.pluginMasterSwitchCallout' },
    skipIf: () => !hasPluginCards(),
  },
  {
    id: 'plugins-card-actions',
    route: '/plugins',
    target: '.kk-plugin-card',
    title: 'tour.pluginsCardActionsTitle',
    body: [
      'tour.pluginsCardActionsBody1',
      'tour.pluginsCardActionsBody2',
    ],
    skipIf: () => !hasPluginCards(),
  },
  {
    id: 'plugin-share',
    route: '/plugins',
    target: '[data-tour="plugin-share"]',
    title: 'tour.pluginShareTitle',
    body: [
      'tour.pluginShareBody1',
      'tour.pluginShareBody2',
    ],
    skipIf: () => !hasVisibleAnchor('plugin-share'),
  },
  {
    id: 'nav-plugin-store',
    route: '/plugins',
    target: '[data-tour="nav-plugin-store"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-plugin-store'),
    title: 'tour.navPluginStoreTitle',
    body: [
      'tour.navPluginStoreBody1',
      'tour.navPluginStoreBody2',
    ],
  },
  {
    id: 'store-toolbar',
    route: '/plugin-store',
    target: '[data-tour="store-toolbar"]',
    title: 'tour.storeToolbarTitle',
    body: [
      'tour.storeToolbarBody1',
      'tour.storeToolbarBody2',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-search',
    route: '/plugin-store',
    target: '[data-tour="store-search"]',
    title: 'tour.storeSearchTitle',
    body: [
      'tour.storeSearchBody1',
      'tour.storeSearchBody2',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-origin',
    route: '/plugin-store',
    target: '[data-tour="store-origin"]',
    title: 'tour.storeOriginTitle',
    // 手机端顶栏操作收进「更多」菜单，没有这个直接入口；跳过而不是错亮到别的元素
    skipIf: () => !hasVisibleAnchor('store-origin'),
    body: [
      'tour.storeOriginBody1',
      'tour.storeOriginBody2',
      'tour.storeOriginBody3',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-category',
    route: '/plugin-store',
    target: '[data-tour="store-category"]',
    title: 'tour.storeCategoryTitle',
    skipIf: () => !hasVisibleAnchor('store-category'),
    body: [
      'tour.storeCategoryBody1',
      'tour.storeCategoryBody2',
      'tour.storeCategoryBody3',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-category-menu',
    surface: 'store-category',
    route: '/plugin-store',
    // 完整特效档的 data-tour 挂在 glisse .lg-menu 根上（宽度只有触发按钮那么大），
    // 真正展开的菜单卡片是它内部的 .lg-menu-card；低配档 Radix 内容区则直接带 data-tour。
    // 只选根会让高亮框缩在按钮位置，必须按具体弹层容器选。
    target: '[data-tour="store-category-menu"] .lg-menu-card, [data-tour="store-category-menu"][data-state="open"]',
    title: 'tour.storeCategoryMenuTitle',
    body: [
      'tour.storeCategoryMenuBody1',
      'tour.storeCategoryMenuBody2',
      'tour.storeCategoryMenuBody3',
      'tour.storeCategoryMenuBody4',
    ],
    callout: { tone: 'tip', text: 'tour.storeCategoryMenuCallout' },
    enter: () => {
      closeStoreDetail();
      openStoreCategoryMenu();
    },
    skipIf: () => !hasVisibleAnchor('store-category'),
  },
  {
    id: 'store-category-picked',
    surface: 'store-category',
    route: '/plugin-store',
    target: '[data-tour="store-category"]',
    title: 'tour.storeCategoryPickedTitle',
    skipIf: () => !hasVisibleAnchor('store-category'),
    body: [
      'tour.storeCategoryPickedBody1',
      'tour.storeCategoryPickedBody2',
      'tour.storeCategoryPickedBody3',
    ],
    enter: () => {
      closeStoreDetail();
      pickStoreCategory('official');
    },
  },
  {
    id: 'store-grid',
    route: '/plugin-store',
    target: '[data-tour="store-grid"]',
    // 资源多时网格会一直排到视口以外；只描第一排卡片，具体说明交给下一步的一张卡片。
    maxHeight: 220,
    title: 'tour.storeGridTitle',
    body: [
      'tour.storeGridBody1',
      'tour.storeGridBody2',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-card',
    route: '/plugin-store',
    target: '[data-tour="store-card"]',
    title: 'tour.storeCardTitle',
    body: [
      'tour.storeCardBody1',
      'tour.storeCardBody2',
    ],
    skipIf: () => !hasStoreCards(),
    /*
     * 也负责关详情弹窗：往回走（从「资源详情」那几步点上一步）时，
     * 必须有一个步骤把弹窗收掉，否则它就一直盖在卡片列表上，
     * 后面的步骤全都高亮不到——以前只有往前的路径上写了 closeStoreDetail，
     * 于是「上一步」永远关不掉它。
     */
    enter: closeStoreDetail,
  },
  {
    id: 'store-install',
    route: '/plugin-store',
    target: '[data-tour="store-install"]',
    title: 'tour.storeInstallTitle',
    body: [
      'tour.storeInstallBody1',
      'tour.storeInstallBody2',
      'tour.storeInstallBody3',
    ],
    callout: { tone: 'warn', text: 'tour.storeInstallCallout' },
    skipIf: () => !hasStoreCards(),
    // 同 store-card：这一步在详情弹窗之前，往回走时由它把弹窗收掉
    enter: closeStoreDetail,
  },
  {
    id: 'store-detail',
    surface: 'store-detail',
    route: '/plugin-store',
    target: '[data-tour="store-detail-head"]',
    title: 'tour.storeDetailTitle',
    body: [
      'tour.storeDetailBody1',
      'tour.storeDetailBody2',
    ],
    enter: openStoreDetail,
    skipIf: () => !hasStoreCards(),
  },
  {
    id: 'store-detail-intro',
    surface: 'store-detail',
    route: '/plugin-store',
    target: '[data-tour="store-detail-intro"]',
    title: 'tour.storeDetailIntroTitle',
    body: [
      'tour.storeDetailIntroBody1',
      'tour.storeDetailIntroBody2',
    ],
    enter: openStoreDetail,
    skipIf: () => !hasStoreCards(),
  },
  {
    id: 'store-detail-info',
    surface: 'store-detail',
    route: '/plugin-store',
    target: '[data-tour="store-detail"]',
    // 插件详情弹窗几乎占满屏幕宽度，收窄卡片后才放得进左右任一侧的留白。
    cardWidth: 280,
    title: 'tour.storeDetailInfoTitle',
    body: [
      'tour.storeDetailInfoBody1',
      'tour.storeDetailInfoBody2',
    ],
    callout: { tone: 'warn', text: 'tour.storeDetailInfoCallout' },
    enter: openStoreDetail,
    skipIf: () => !hasStoreCards(),
  },
  {
    id: 'store-detail-install',
    surface: 'store-detail',
    route: '/plugin-store',
    target: '[data-tour="store-detail-install"]',
    title: 'tour.storeDetailInstallTitle',
    body: [
      'tour.storeDetailInstallBody1',
      'tour.storeDetailInstallBody2',
    ],
    enter: openStoreDetail,
    skipIf: () => !hasStoreCards(),
  },
  {
    id: 'store-pagination',
    route: '/plugin-store',
    target: '[data-tour="store-pagination"]',
    title: 'tour.storePaginationTitle',
    body: [
      'tour.storePaginationBody1',
      'tour.storePaginationBody2',
    ],
    callout: { tone: 'tip', text: 'tour.storePaginationCallout' },
    skipIf: () => !document.querySelector('[data-tour="store-pagination"]'),
    enter: closeStoreDetail,
  },
  {
    id: 'store-sort',
    route: '/plugin-store',
    target: '[data-tour="store-sort"]',
    title: 'tour.storeSortTitle',
    skipIf: () => !hasVisibleAnchor('store-sort'),
    body: [
      'tour.storeSortBody1',
      'tour.storeSortBody2',
      'tour.storeSortBody3',
    ],
    callout: { tone: 'tip', text: 'tour.storeSortCallout' },
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-refresh',
    route: '/plugin-store',
    target: '[data-tour="store-refresh"]',
    title: 'tour.storeRefreshTitle',
    skipIf: () => !hasVisibleAnchor('store-refresh'),
    body: [
      'tour.storeRefreshBody1',
      'tour.storeRefreshBody2',
    ],
    callout: { tone: 'tip', text: 'tour.storeRefreshCallout' },
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'store-upload-guide',
    route: '/plugin-store',
    target: '[data-tour="store-upload-guide"]',
    title: 'tour.storeUploadGuideTitle',
    body: [
      'tour.storeUploadGuideBody1',
      'tour.storeUploadGuideBody2',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
    skipIf: () => !hasVisibleAnchor('store-upload-guide'),
  },
  {
    id: 'nav-tools',
    route: '/plugin-store',
    target: '[data-tour="nav-tools"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-tools'),
    title: 'tour.navToolsTitle',
    body: [
      'tour.navToolsBody1',
      'tour.navToolsBody2',
    ],
    enter: () => {
      closeStoreDetail();
      clearStoreCategory();
    },
  },
  {
    id: 'tools',
    route: '/tools',
    target: '[data-tour="tools-grid"]',
    title: 'tour.toolsTitle',
    body: [
      'tour.toolsBody1',
      'tour.toolsBody2',
      'tour.toolsBody3',
    ],
  },
  {
    id: 'tool-encode',
    route: '/tools',
    target: '[data-tour="tool-encode"]',
    title: 'tour.toolEncodeTitle',
    body: [
      'tour.toolEncodeBody1',
      'tour.toolEncodeBody2',
    ],
  },
  {
    id: 'tool-media',
    route: '/tools',
    target: '[data-tour="tool-media"]',
    title: 'tour.toolMediaTitle',
    body: [
      'tour.toolMediaBody1',
      'tour.toolMediaBody2',
    ],
  },
  {
    id: 'tool-plugin-dev',
    route: '/tools',
    target: '[data-tour="tool-plugin-dev"]',
    title: 'tour.toolPluginDevTitle',
    body: [
      'tour.toolPluginDevBody1',
      'tour.toolPluginDevBody2',
    ],
  },
  {
    id: 'tool-image-obf',
    route: '/tools',
    target: '[data-tour="tool-image-obf"]',
    title: 'tour.toolImageObfTitle',
    body: [
      'tour.toolImageObfBody1',
      'tour.toolImageObfBody2',
    ],
    callout: { tone: 'warn', text: 'tour.toolImageObfCallout' },
  },
  {
    id: 'tool-image-edit',
    route: '/tools',
    target: '[data-tour="tool-image-edit"]',
    title: 'tour.toolImageEditTitle',
    body: [
      'tour.toolImageEditBody1',
      'tour.toolImageEditBody2',
    ],
  },
  {
    id: 'tool-json-xml',
    route: '/tools',
    target: '[data-tour="tool-json-xml"]',
    title: 'tour.toolJsonXmlTitle',
    body: [
      'tour.toolJsonXmlBody1',
      'tour.toolJsonXmlBody2',
    ],
  },
  {
    id: 'tool-qq-docs',
    route: '/tools',
    target: '[data-tour="tool-qq-docs"]',
    title: 'tour.toolQqDocsTitle',
    body: [
      'tour.toolQqDocsBody1',
      'tour.toolQqDocsBody2',
    ],
  },
  {
    id: 'nav-render-tools',
    route: '/tools',
    target: '[data-tour="nav-render-tools"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-render-tools'),
    title: 'tour.navRenderToolsTitle',
    body: [
      'tour.navRenderToolsBody1',
      'tour.navRenderToolsBody2',
    ],
  },
  {
    id: 'render-tools',
    route: '/render-tools',
    target: '[data-tour="render-tools"]',
    // 锚点是随内容自动伸缩的内层容器，图片引擎、浏览器环境及全部卡片一起高亮。
    title: 'tour.renderToolsTitle',
    body: [
      'tour.renderToolsBody1',
      'tour.renderToolsBody2',
    ],
  },
  {
    id: 'render-image-engine',
    route: '/render-tools',
    target: '[data-tour="render-image-engine"]',
    title: 'tour.renderImageEngineTitle',
    body: [
      'tour.renderImageEngineBody1',
      'tour.renderImageEngineBody2',
    ],
  },
  {
    id: 'render-browser-env',
    route: '/render-tools',
    target: '[data-tour="render-browser-env"]',
    maxHeight: 300,
    title: 'tour.renderBrowserEnvTitle',
    body: [
      'tour.renderBrowserEnvBody1',
      'tour.renderBrowserEnvBody2',
    ],
  },
  {
    id: 'nav-open-platform',
    route: '/render-tools',
    route: '/tools',
    target: '[data-tour="nav-open-platform"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-open-platform'),
    title: 'tour.navOpenPlatformTitle',
    body: [
      'tour.navOpenPlatformBody1',
      'tour.navOpenPlatformBody2',
      'tour.navOpenPlatformBody3',
    ],
  },
  {
    id: 'op-login',
    route: '/open-platform',
    target: '[data-tour="op-login"]',
    title: 'tour.opLoginTitle',
    body: [
      'tour.opLoginBody1',
      'tour.opLoginBody2',
      'tour.opLoginBody3',
      'tour.opLoginBody4',
    ],
    callout: { tone: 'warn', text: 'tour.opLoginCallout' },
    skipIf: () => openPlatformWidgetHidden('openPlatform.login'),
  },
  {
    id: 'op-stats',
    route: '/open-platform',
    target: '[data-tour="op-stats"]',
    title: 'tour.opStatsTitle',
    body: [
      'tour.opStatsBody1',
      'tour.opStatsBody2',
    ],
    skipIf: () => openPlatformWidgetHidden('openPlatform.stats'),
  },
  {
    id: 'op-add',
    route: '/open-platform',
    target: '[data-tour="op-add"]',
    title: 'tour.opAddTitle',
    body: [
      'tour.opAddBody1',
      'tour.opAddBody2',
      'tour.opAddBody3',
    ],
    // 账号列表头部（含添加账号按钮）被用户隐藏时，没有可高亮的按钮
    skipIf: () => openPlatformWidgetHidden('openPlatform.listHeader'),
  },
  {
    id: 'op-card',
    route: '/open-platform',
    target: '[data-tour="op-card"]',
    title: 'tour.opCardTitle',
    body: [
      'tour.opCardBody1',
      'tour.opCardBody2',
      'tour.opCardBody3',
    ],
    skipIf: () => !hasOpCards(),
    enter: closeOpDetail,
  },
  {
    id: 'op-detail',
    surface: 'op-detail',
    route: '/open-platform',
    target: '[data-tour="op-detail"]',
    title: 'tour.opDetailTitle',
    body: [
      'tour.opDetailBody1',
      'tour.opDetailBody2',
    ],
    skipIf: () => !hasOpCards(),
    enter: openOpDetail,
  },
  {
    id: 'op-detail-dau',
    surface: 'op-detail',
    route: '/open-platform',
    target: '[data-tour="op-detail-dau"]',
    title: 'tour.opDetailDauTitle',
    body: [
      'tour.opDetailDauBody1',
      'tour.opDetailDauBody2',
    ],
    skipIf: () => !document.querySelector('[data-tour="op-detail-dau"]'),
    enter: openOpDetail,
  },
  {
    id: 'op-detail-insight',
    surface: 'op-detail',
    route: '/open-platform',
    target: '[data-tour="op-detail-insight"]',
    title: 'tour.opDetailInsightTitle',
    body: [
      'tour.opDetailInsightBody1',
      'tour.opDetailInsightBody2',
    ],
    callout: { tone: 'tip', text: 'tour.opDetailInsightCallout' },
    skipIf: () => !document.querySelector('[data-tour="op-detail-insight"]'),
    enter: openOpDetail,
  },
  {
    id: 'op-detail-interactive',
    surface: 'op-detail',
    route: '/open-platform',
    target: '[data-tour="op-detail-interactive"]',
    title: 'tour.opDetailInteractiveTitle',
    body: [
      'tour.opDetailInteractiveBody1',
      'tour.opDetailInteractiveBody2',
    ],
    skipIf: () => !document.querySelector('[data-tour="op-detail-interactive"]'),
    enter: openOpDetail,
  },
  {
    id: 'op-detail-actions',
    surface: 'op-detail',
    route: '/open-platform',
    target: '[data-tour="op-detail-actions"]',
    title: 'tour.opDetailActionsTitle',
    body: [
      'tour.opDetailActionsBody1',
      'tour.opDetailActionsBody2',
    ],
    skipIf: () => !hasOpCards(),
    enter: openOpDetail,
  },
  {
    id: 'nav-ai',
    route: '/open-platform',
    target: '[data-tour="nav-ai"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-ai'),
    title: 'tour.navAiTitle',
    body: [
      'tour.navAiBody1',
      'tour.navAiBody2',
      'tour.navAiBody3',
    ],
    enter: closeOpDetail,
  },
  {
    id: 'ai-new',
    route: '/ai',
    target: '[data-tour="ai-new"]',
    title: 'tour.aiNewTitle',
    body: [
      'tour.aiNewBody1',
      'tour.aiNewBody2',
    ],
    enter: () => {
      closeAiProfile();
    },
  },
  {
    id: 'ai-list',
    route: '/ai',
    // 列表外框始终撑满整列；直接描实际会话行，只有一条记录时也不会框进一片空白。
    target: '[data-tour="ai-list"] [data-tour="ai-session"]',
    skipIf: () => !hasAiSessions(),
    title: 'tour.aiListTitle',
    body: [
      'tour.aiListBody1',
      'tour.aiListBody2',
      'tour.aiListBody3',
    ],
    enter: closeAiProfile,
  },
  {
    id: 'ai-config',
    route: '/ai',
    target: '[data-tour="ai-config"]',
    title: 'tour.aiConfigTitle',
    body: [
      'tour.aiConfigBody1',
      'tour.aiConfigBody2',
    ],
    enter: closeAiProfile,
  },
  {
    id: 'ai-profile',
    surface: 'ai-profile',
    route: '/ai',
    target: '[data-tour="ai-profile"]',
    title: 'tour.aiProfileTitle',
    body: [
      'tour.aiProfileBody1',
      'tour.aiProfileBody2',
    ],
    callout: { tone: 'warn', text: 'tour.aiProfileCallout' },
    enter: openAiProfile,
  },
  {
    id: 'ai-profile-add',
    surface: 'ai-profile',
    route: '/ai',
    target: '[data-tour="ai-profile-add"]',
    title: 'tour.aiProfileAddTitle',
    body: [
      'tour.aiProfileAddBody1',
      'tour.aiProfileAddBody2',
    ],
    enter: openAiProfile,
  },
  {
    id: 'ai-profile-edit',
    surface: 'ai-profile',
    route: '/ai',
    // 编辑态表单比弹窗高、需要内部滚动；描边落在完整的弹窗容器上，而不是被截断的表单。
    target: '[data-tour="ai-profile"]',
    title: 'tour.aiProfileEditTitle',
    body: [
      'tour.aiProfileEditBody1',
      'tour.aiProfileEditBody2',
      'tour.aiProfileEditBody3',
      'tour.aiProfileEditBody4',
    ],
    callout: { tone: 'warn', text: 'tour.aiProfileEditCallout' },
    enter: openAiProfileEdit,
  },
  {
    id: 'ai-profile-preset',
    surface: 'ai-profile',
    route: '/ai',
    target: '[data-tour="ai-profile-preset"]',
    title: 'tour.aiProfilePresetTitle',
    body: [
      'tour.aiProfilePresetBody1',
      'tour.aiProfilePresetBody2',
    ],
    enter: openAiProfileEdit,
  },
  {
    id: 'ai-profile-vision',
    surface: 'ai-profile',
    route: '/ai',
    target: '[data-tour="ai-profile-vision"]',
    title: 'tour.aiProfileVisionTitle',
    body: [
      'tour.aiProfileVisionBody1',
      'tour.aiProfileVisionBody2',
    ],
    callout: { tone: 'tip', text: 'tour.aiProfileVisionCallout' },
    enter: openAiProfileEdit,
  },
  {
    id: 'ai-composer',
    surface: 'ai-chat',
    route: '/ai',
    target: '[data-tour="ai-composer"]',
    title: 'tour.aiComposerTitle',
    body: [
      'tour.aiComposerBody1',
      'tour.aiComposerBody2',
      'tour.aiComposerBody3',
    ],
    skipIf: () => !hasAiSessions(),
    enter: () => {
      closeAiProfile();
      openAiSession();
    },
  },
  {
    id: 'ai-back',
    surface: 'ai-chat',
    route: '/ai',
    target: '[data-tour="ai-back"]',
    title: 'tour.aiBackTitle',
    body: [
      'tour.aiBackBody1',
      'tour.aiBackBody2',
    ],
    skipIf: () => !hasAiSessions(),
    enter: () => {
      closeAiProfile();
      openAiSession();
    },
  },
  {
    id: 'ai-writes-ledger',
    surface: 'ai-chat',
    route: '/ai',
    target: '[data-tour="ai-writes-ledger"]',
    title: 'tour.aiWritesLedgerTitle',
    body: [
      'tour.aiWritesLedgerBody1',
      'tour.aiWritesLedgerBody2',
    ],
    callout: { tone: 'tip', text: 'tour.aiWritesLedgerCallout' },
    skipIf: () => !hasAiSessions(),
    enter: () => {
      closeAiProfile();
      openAiSession();
    },
  },
  {
    id: 'ai-model',
    surface: 'ai-chat',
    route: '/ai',
    target: '[data-tour="ai-model"]',
    title: 'tour.aiModelTitle',
    body: [
      'tour.aiModelBody1',
      'tour.aiModelBody2',
      'tour.aiModelBody3',
    ],
    skipIf: () => !hasAiSessions(),
    enter: () => {
      closeAiProfile();
      openAiSession();
    },
  },
  {
    id: 'ai-file',
    surface: 'ai-chat',
    route: '/ai',
    target: '[data-tour="ai-file"]',
    title: 'tour.aiFileTitle',
    body: [
      'tour.aiFileBody1',
      'tour.aiFileBody2',
    ],
    callout: { tone: 'warn', text: 'tour.aiFileCallout' },
    skipIf: () => !hasAiSessions(),
    enter: () => {
      closeAiProfile();
      openAiSession();
    },
  },
  {
    id: 'ai-send',
    surface: 'ai-chat',
    route: '/ai',
    target: '[data-tour="ai-send"]',
    title: 'tour.aiSendTitle',
    body: [
      'tour.aiSendBody1',
      'tour.aiSendBody2',
    ],
    skipIf: () => !hasAiSessions(),
    enter: () => {
      closeAiProfile();
      openAiSession();
    },
  },
  {
    id: 'nav-simulate',
    route: '/ai',
    target: '[data-tour="nav-simulate"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-simulate'),
    title: 'tour.navSimulateTitle',
    body: [
      'tour.navSimulateBody1',
      'tour.navSimulateBody2',
      'tour.navSimulateBody3',
    ],
    enter: closeAiProfile,
  },
  {
    id: 'simulate',
    route: '/simulate',
    target: '[data-tour="simulate-send"]',
    title: 'tour.simulateTitle',
    body: [
      'tour.simulateBody1',
      'tour.simulateBody2',
    ],
    callout: { tone: 'tip', text: 'tour.simulateCallout' },
    enter: closeSimConfig,
  },
  {
    id: 'simulate-attach',
    route: '/simulate',
    target: '[data-tour="simulate-attach"]',
    title: 'tour.simulateAttachTitle',
    body: [
      'tour.simulateAttachBody1',
      'tour.simulateAttachBody2',
    ],
    callout: { tone: 'tip', text: 'tour.simulateAttachCallout' },
    enter: closeSimConfig,
  },
  {
    id: 'sim-config-account',
    surface: 'sim-config',
    route: '/simulate',
    target: '[data-tour="sim-config-account"]',
    title: 'tour.simConfigAccountTitle',
    body: [
      'tour.simConfigAccountBody1',
      'tour.simConfigAccountBody2',
    ],
    enter: openSimConfig,
  },
  {
    id: 'sim-config-identity',
    surface: 'sim-config',
    route: '/simulate',
    target: '[data-tour="sim-config-identity"]',
    title: 'tour.simConfigIdentityTitle',
    body: [
      'tour.simConfigIdentityBody1',
      'tour.simConfigIdentityBody2',
    ],
    enter: openSimConfig,
  },
  {
    id: 'sim-config-event',
    surface: 'sim-config',
    route: '/simulate',
    target: '[data-tour="sim-config-event"]',
    title: 'tour.simConfigEventTitle',
    body: [
      'tour.simConfigEventBody1',
      'tour.simConfigEventBody2',
    ],
    callout: { tone: 'tip', text: 'tour.simConfigEventCallout' },
    enter: openSimConfig,
  },
  {
    id: 'sim-config-footer',
    surface: 'sim-config',
    route: '/simulate',
    target: '[data-tour="sim-config-footer"]',
    title: 'tour.simConfigFooterTitle',
    body: [
      'tour.simConfigFooterBody1',
      'tour.simConfigFooterBody2',
    ],
    enter: openSimConfig,
  },
  {
    id: 'nav-logs',
    route: '/simulate',
    target: '[data-tour="nav-logs"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-logs'),
    title: 'tour.navLogsTitle',
    body: [
      'tour.navLogsBody1',
      'tour.navLogsBody2',
    ],
    enter: closeSimConfig,
  },
  {
    id: 'logs-filters',
    route: '/logs',
    target: '[data-tour="logs-filters"]',
    title: 'tour.logsFiltersTitle',
    skipIf: () => logsWidgetHidden('logs.search') && logsWidgetHidden('logs.category') && logsWidgetHidden('logs.level') && logsWidgetHidden('logs.file'),
    body: [
      'tour.logsFiltersBody1',
      'tour.logsFiltersBody2',
    ],
    enter: closeSimConfig,
  },
  {
    id: 'logs-search',
    route: '/logs',
    target: '[data-tour="logs-search"]',
    title: 'tour.logsSearchTitle',
    skipIf: () => logsWidgetHidden('logs.search'),
    body: [
      'tour.logsSearchBody1',
    ],
  },
  {
    id: 'logs-cat',
    route: '/logs',
    target: '[data-tour="logs-cat"]',
    title: 'tour.logsCatTitle',
    skipIf: () => logsWidgetHidden('logs.category'),
    body: [
      'tour.logsCatBody1',
      'tour.logsCatBody2',
      'tour.logsCatBody3',
    ],
  },
  {
    id: 'logs-level',
    route: '/logs',
    target: '[data-tour="logs-level"]',
    title: 'tour.logsLevelTitle',
    skipIf: () => logsWidgetHidden('logs.level'),
    body: [
      'tour.logsLevelBody1',
      'tour.logsLevelBody2',
    ],
    callout: { tone: 'tip', text: 'tour.logsLevelCallout' },
  },
  {
    id: 'logs-file',
    route: '/logs',
    target: '[data-tour="logs-file"]',
    title: 'tour.logsFileTitle',
    skipIf: () => logsWidgetHidden('logs.file'),
    body: [
      'tour.logsFileBody1',
      'tour.logsFileBody2',
      'tour.logsFileBody3',
    ],
  },
  {
    id: 'logs-stream',
    route: '/logs',
    target: '[data-tour="logs-stream"]',
    // 日志区本身就是从筛选栏下沿到工具栏上沿的完整可视区域；不截断高度，
    // 让高亮框与整片日志视口对齐（之前 maxHeight:240 只框住顶部一条，看着像错位）。
    title: 'tour.logsStreamTitle',
    body: [
      'tour.logsStreamBody1',
      'tour.logsStreamBody2',
      'tour.logsStreamBody3',
      'tour.logsStreamBody4',
      'tour.logsStreamBody5',
    ],
    callout: { tone: 'tip', text: 'tour.logsStreamCallout' },
  },
  {
    id: 'logs-toolbar',
    route: '/logs',
    target: '[data-tour="logs-toolbar"]',
    title: 'tour.logsToolbarTitle',
    skipIf: () => logsWidgetHidden('logs.refresh') && logsWidgetHidden('logs.copy') && logsWidgetHidden('logs.download') && logsWidgetHidden('logs.clear') && logsWidgetHidden('logs.autoscroll'),
    body: [
      'tour.logsToolbarBody1',
      'tour.logsToolbarBody2',
    ],
  },
  {
    id: 'logs-refresh',
    route: '/logs',
    target: '[data-tour="logs-refresh"]',
    title: 'tour.logsRefreshTitle',
    skipIf: () => logsWidgetHidden('logs.refresh'),
    body: [
      'tour.logsRefreshBody1',
      'tour.logsRefreshBody2',
    ],
  },
  {
    id: 'logs-copy',
    route: '/logs',
    target: '[data-tour="logs-copy"]',
    title: 'tour.logsCopyTitle',
    skipIf: () => logsWidgetHidden('logs.copy'),
    body: [
      'tour.logsCopyBody1',
      'tour.logsCopyBody2',
    ],
  },
  {
    id: 'logs-download',
    route: '/logs',
    target: '[data-tour="logs-download"]',
    title: 'tour.logsDownloadTitle',
    skipIf: () => logsWidgetHidden('logs.download'),
    body: [
      'tour.logsDownloadBody1',
      'tour.logsDownloadBody2',
      'tour.logsDownloadBody3',
    ],
  },
  {
    id: 'logs-clear',
    route: '/logs',
    target: '[data-tour="logs-clear"]',
    title: 'tour.logsClearTitle',
    skipIf: () => logsWidgetHidden('logs.clear'),
    body: [
      'tour.logsClearBody1',
      'tour.logsClearBody2',
    ],
    callout: { tone: 'warn', text: 'tour.logsClearCallout' },
  },
  {
    id: 'logs-autoscroll',
    route: '/logs',
    target: '[data-tour="logs-autoscroll"]',
    title: 'tour.logsAutoscrollTitle',
    skipIf: () => logsWidgetHidden('logs.autoscroll'),
    body: [
      'tour.logsAutoscrollBody1',
      'tour.logsAutoscrollBody2',
    ],
  },
  {
    id: 'nav-proxy-api',
    route: '/logs',
    target: '[data-tour="nav-proxy-api"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-proxy-api'),
    title: 'tour.navProxyApiTitle',
    body: [
      'tour.navProxyApiBody1',
      'tour.navProxyApiBody2',
    ],
  },
  {
    id: 'proxy-api',
    route: '/proxy-api',
    target: '[data-tour="proxy-api-search"]',
    title: 'tour.proxyApiTitle',
    body: [
      'tour.proxyApiBody1',
      'tour.proxyApiBody2',
    ],
  },
  {
    id: 'proxy-api-filter',
    route: '/proxy-api',
    target: '[data-tour="proxy-api-filter"]',
    title: 'tour.proxyApiFilterTitle',
    body: [
      'tour.proxyApiFilterBody1',
      'tour.proxyApiFilterBody2',
    ],
    skipIf: () => !hasVisibleAnchor('proxy-api-filter'),
  },
  {
    id: 'proxy-api-list',
    route: '/proxy-api',
    target: '[data-tour="proxy-api-list"]',
    maxHeight: 300,
    title: 'tour.proxyApiListTitle',
    body: [
      'tour.proxyApiListBody1',
      'tour.proxyApiListBody2',
    ],
  },
  {
    id: 'proxy-api-detail',
    surface: 'proxy-detail',
    route: '/proxy-api',
    target: '[data-tour="proxy-api-detail"]',
    cardWidth: 280,
    title: 'tour.proxyApiDetailTitle',
    body: [
      'tour.proxyApiDetailBody1',
      'tour.proxyApiDetailBody2',
    ],
    enter: openProxyDetail,
  },
  {
    id: 'nav-settings',
    route: '/proxy-api',
    target: '[data-tour="nav-settings"]',
    sidebar: 'open',
    // 用户在侧边栏里把它隐藏了：没有可高亮的入口，这一步整步跳过（编号不变）
    skipIf: () => navEntryHidden('nav-settings'),
    title: 'tour.navSettingsTitle',
    body: [
      'tour.navSettingsBody1',
      'tour.navSettingsBody2',
    ],
  },
  {
    id: 'settings-listen',
    route: '/settings',
    target: '[data-tour="settings-listen"]',
    title: 'tour.settingsListenTitle',
    skipIf: () => settingsWidgetHidden('settings.listenAddress'),
    body: [
      'tour.settingsListenBody1',
      'tour.settingsListenBody2',
    ],
  },
  {
    id: 'row-host',
    route: '/settings',
    target: '[data-tour="row-host"]',
    title: 'tour.rowHostTitle',
    skipIf: () => settingsWidgetHidden('settings.listenAddress'),
    body: [
      'tour.rowHostBody1',
      'tour.rowHostBody2',
    ],
    callout: { tone: 'warn', text: 'tour.rowHostCallout' },
  },
  {
    id: 'row-port',
    route: '/settings',
    target: '[data-tour="row-port"]',
    title: 'tour.rowPortTitle',
    skipIf: () => settingsWidgetHidden('settings.listenAddress'),
    body: [
      'tour.rowPortBody1',
      'tour.rowPortBody2',
    ],
    callout: { tone: 'warn', text: 'tour.rowPortCallout' },
  },
  {
    id: 'settings-runtime',
    route: '/settings',
    target: '[data-tour="settings-runtime"]',
    title: 'tour.settingsRuntimeTitle',
    skipIf: () => settingsWidgetHidden('settings.runtimeParams'),
    body: [
      'tour.settingsRuntimeBody1',
    ],
  },
  {
    id: 'row-loglevel',
    route: '/settings',
    target: '[data-tour="row-loglevel"]',
    title: 'tour.rowLoglevelTitle',
    skipIf: () => settingsWidgetHidden('settings.runtimeParams'),
    body: [
      'tour.rowLoglevelBody1',
      'tour.rowLoglevelBody2',
    ],
  },
  {
    id: 'row-timeout',
    route: '/settings',
    target: '[data-tour="row-timeout"]',
    title: 'tour.rowTimeoutTitle',
    skipIf: () => settingsWidgetHidden('settings.runtimeParams'),
    body: [
      'tour.rowTimeoutBody1',
      'tour.rowTimeoutBody2',
    ],
  },
  {
    id: 'settings-public-api',
    route: '/settings',
    target: '[data-tour="settings-public-api"]',
    title: 'tour.settingsPublicApiTitle',
    body: [
      'tour.settingsPublicApiBody1',
    ],
    callout: { tone: 'warn', text: 'tour.settingsPublicApiCallout' },
    // 仅桌面显示；移动端 Android 隐藏，用户隐藏卡片或锚点不存在时跳过
    skipIf: () => settingsWidgetHidden('settings.publicApi') || !hasVisibleAnchor('settings-public-api'),
  },
  {
    id: 'settings-proxy-api',
    route: '/settings',
    target: '[data-tour="settings-proxy-api"]',
    title: 'tour.settingsProxyApiTitle',
    body: [
      'tour.settingsProxyApiBody1',
    ],
    callout: { tone: 'warn', text: 'tour.settingsProxyApiCallout' },
    skipIf: () => settingsWidgetHidden('settings.proxyApi') || !hasVisibleAnchor('settings-proxy-api'),
  },
  {
    id: 'settings-inbound-guard',
    route: '/settings',
    target: '[data-tour="settings-inbound-guard"]',
    title: 'tour.settingsInboundGuardTitle',
    body: [
      'tour.settingsInboundGuardBody1',
    ],
    skipIf: () => settingsWidgetHidden('settings.inboundGuard') || !hasVisibleAnchor('settings-inbound-guard'),
  },
  {
    id: 'settings-log-file',
    route: '/settings',
    target: '[data-tour="settings-log-file"]',
    title: 'tour.settingsLogFileTitle',
    body: [
      'tour.settingsLogFileBody1',
    ],
    skipIf: () => settingsWidgetHidden('settings.logToFile') || !hasVisibleAnchor('settings-log-file'),
  },
  {
    id: 'settings-login-guard',
    route: '/settings',
    target: '[data-tour="settings-login-guard"]',
    title: 'tour.settingsLoginGuardTitle',
    skipIf: () => settingsWidgetHidden('settings.loginGuard') || !hasVisibleAnchor('settings-login-guard'),
    body: [
      'tour.settingsLoginGuardBody1',
    ],
  },
  {
    id: 'settings-title',
    route: '/settings',
    target: '[data-tour="settings-title"]',
    title: 'tour.settingsTitleTitle',
    skipIf: () => settingsWidgetHidden('settings.title'),
    body: [
      'tour.settingsTitleBody1',
      'tour.settingsTitleBody2',
    ],
  },
  {
    id: 'row-title',
    route: '/settings',
    target: '[data-tour="row-title"]',
    title: 'tour.rowTitleTitle',
    skipIf: () => settingsWidgetHidden('settings.title'),
    body: [
      'tour.rowTitleBody1',
      'tour.rowTitleBody2',
    ],
  },
  {
    id: 'brand-title',
    route: '/settings',
    target: '[data-tour="brand-title"]',
    title: 'tour.brandTitleTitle',
    // 手机端顶栏不显示品牌字、侧栏默认收起时整步无可见目标，跳过避免残留高亮
    skipIf: () => !hasVisibleAnchor('brand-title'),
    body: [
      'tour.brandTitleBody1',
      'tour.brandTitleBody2',
      'tour.brandTitleBody3',
    ],
    callout: { tone: 'tip', text: 'tour.brandTitleCallout' },
  },
  {
    id: 'settings-appearance',
    route: '/settings',
    target: '[data-tour="settings-appearance"]',
    title: 'tour.settingsAppearanceTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.settingsAppearanceBody1',
      'tour.settingsAppearanceBody2',
    ],
  },
  {
    id: 'ap-bg',
    route: '/settings',
    target: '[data-tour="ap-bg"]',
    title: 'tour.apBgTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apBgBody1',
      'tour.apBgBody2',
    ],
  },
  {
    id: 'ap-bgFit',
    route: '/settings',
    target: '[data-tour="ap-bg-fit"]',
    title: 'tour.apBgFitTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apBgFitBody1',
      'tour.apBgFitBody2',
    ],
  },
  {
    id: 'ap-bgTune',
    route: '/settings',
    target: '[data-tour="ap-bg-tune"]',
    title: 'tour.apBgTuneTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apBgTuneBody1',
      'tour.apBgTuneBody2',
    ],
  },
  {
    id: 'ap-uiSpeed',
    route: '/settings',
    target: '[data-tour="ap-row-uiSpeed"]',
    title: 'tour.apUiSpeedTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apUiSpeedBody1',
    ],
  },
  {
    id: 'ap-cardOpacity',
    route: '/settings',
    target: '[data-tour="ap-row-cardOpacity"]',
    title: 'tour.apCardOpacityTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apCardOpacityBody1',
    ],
  },
  {
    id: 'ap-cardBlur',
    route: '/settings',
    target: '[data-tour="ap-row-cardBlur"]',
    title: 'tour.apCardBlurTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apCardBlurBody1',
    ],
  },
  {
    id: 'ap-card2Opacity',
    route: '/settings',
    target: '[data-tour="ap-row-card2Opacity"]',
    title: 'tour.apCard2OpacityTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apCard2OpacityBody1',
      'tour.apCard2OpacityBody2',
    ],
  },
  {
    id: 'ap-card2Blur',
    route: '/settings',
    target: '[data-tour="ap-row-card2Blur"]',
    title: 'tour.apCard2BlurTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apCard2BlurBody1',
    ],
  },
  {
    id: 'ap-cardShadow',
    route: '/settings',
    target: '[data-tour="ap-row-cardShadow"]',
    title: 'tour.apCardShadowTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apCardShadowBody1',
      'tour.apCardShadowBody2',
    ],
  },
  {
    id: 'ap-backgroundBlur',
    route: '/settings',
    target: '[data-tour="ap-row-backgroundBlur"]',
    title: 'tour.apBackgroundBlurTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apBackgroundBlurBody1',
      'tour.apBackgroundBlurBody2',
    ],
  },
  {
    id: 'ap-pluginBgOpacity',
    route: '/settings',
    target: '[data-tour="ap-row-pluginBgOpacity"]',
    title: 'tour.apPluginBgOpacityTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apPluginBgOpacityBody1',
    ],
  },
  {
    id: 'ap-pluginBgShadeOpacity',
    route: '/settings',
    target: '[data-tour="ap-row-pluginBgShadeOpacity"]',
    title: 'tour.apPluginBgShadeOpacityTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apPluginBgShadeOpacityBody1',
    ],
  },
  {
    id: 'ap-pluginBgBlur',
    route: '/settings',
    target: '[data-tour="ap-row-pluginBgBlur"]',
    title: 'tour.apPluginBgBlurTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apPluginBgBlurBody1',
    ],
  },
  {
    id: 'ap-sidebarWidthPc',
    route: '/settings',
    target: '[data-tour="ap-row-sidebarWidthPc"]',
    title: 'tour.apSidebarWidthPcTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apSidebarWidthPcBody1',
      'tour.apSidebarWidthPcBody2',
    ],
  },
  {
    id: 'ap-sidebarWidthMobile',
    route: '/settings',
    target: '[data-tour="ap-row-sidebarWidthMobile"]',
    title: 'tour.apSidebarWidthMobileTitle',
    skipIf: () => settingsWidgetHidden('settings.appearance'),
    body: [
      'tour.apSidebarWidthMobileBody1',
      'tour.apSidebarWidthMobileBody2',
    ],
  },
  {
    id: 'settings-color',
    route: '/settings',
    target: '[data-tour="settings-color"]',
    title: 'tour.settingsColorTitle',
    skipIf: () => settingsWidgetHidden('settings.colorScheme'),
    body: [
      'tour.settingsColorBody1',
      'tour.settingsColorBody2',
    ],
  },
  {
    id: 'color-panel',
    surface: 'color-picker',
    route: '/settings',
    target: '[data-tour="color-panel"]',
    title: 'tour.colorPanelTitle',
    skipIf: () => settingsWidgetHidden('settings.colorScheme'),
    body: [
      'tour.colorPanelBody1',
      'tour.colorPanelBody2',
    ],
    enter: openColorDialog,
  },
  {
    id: 'color-gradient',
    surface: 'color-picker',
    route: '/settings',
    target: '[data-tour="color-panel"]',
    title: 'tour.colorGradientTitle',
    skipIf: () => settingsWidgetHidden('settings.colorScheme'),
    body: [
      'tour.colorGradientBody1',
      'tour.colorGradientBody2',
    ],
    enter: openColorDialog,
  },
  {
    id: 'settings-cursor',
    route: '/settings',
    target: '[data-tour="settings-cursor"]',
    title: 'tour.settingsCursorTitle',
    body: [
      'tour.settingsCursorBody1',
      'tour.settingsCursorBody2',
    ],
    enter: closeColorDialog,
    // 仅在「测试功能」打开时渲染，且可能被用户隐藏
    skipIf: () => settingsWidgetHidden('settings.cursor') || !hasVisibleAnchor('settings-cursor'),
  },
  {
    id: 'settings-watermark',
    route: '/settings',
    target: '[data-tour="settings-watermark"]',
    title: 'tour.settingsWatermarkTitle',
    skipIf: () => settingsWidgetHidden('settings.watermark'),
    body: [
      'tour.settingsWatermarkBody1',
      'tour.settingsWatermarkBody2',
    ],
    enter: closeColorDialog,
  },
  {
    id: 'settings-performance',
    route: '/settings',
    target: '[data-tour="settings-performance"]',
    title: 'tour.settingsPerformanceTitle',
    skipIf: () => settingsWidgetHidden('settings.performanceMode'),
    body: [
      'tour.settingsPerformanceBody1',
      'tour.settingsPerformanceBody2',
    ],
    enter: closeColorDialog,
  },
  {
    id: 'perf-mode-toggle',
    route: '/settings',
    target: '[data-tour="perf-mode-toggle"]',
    title: 'tour.perfModeToggleTitle',
    skipIf: () => settingsWidgetHidden('settings.performanceMode'),
    body: [
      'tour.perfModeToggleBody1',
      'tour.perfModeToggleBody2',
      'tour.perfModeToggleBody3',
    ],
    callout: { tone: 'tip', text: 'tour.perfModeToggleCallout' },
  },
  {
    id: 'settings-bg-preset',
    route: '/settings',
    target: '[data-tour="settings-bg-preset"]',
    title: 'tour.settingsBgPresetTitle',
    skipIf: () => settingsWidgetHidden('settings.backgroundPreset'),
    body: [
      'tour.settingsBgPresetBody1',
      'tour.settingsBgPresetBody2',
    ],
  },
  {
    id: 'bg-preset-toggle',
    route: '/settings',
    target: '[data-tour="bg-preset-toggle"]',
    title: 'tour.bgPresetToggleTitle',
    skipIf: () => settingsWidgetHidden('settings.backgroundPreset') || !hasVisibleAnchor('bg-preset-toggle'),
    body: [
      'tour.bgPresetToggleBody1',
      'tour.bgPresetToggleBody2',
    ],
  },
  {
    id: 'settings-resource',
    route: '/settings',
    target: '[data-tour="settings-resource"]',
    title: 'tour.settingsResourceTitle',
    skipIf: () => settingsWidgetHidden('settings.resourceWebsite'),
    body: [
      'tour.settingsResourceBody1',
    ],
  },
  {
    id: 'settings-store-origin',
    route: '/settings',
    target: '[data-tour="settings-store-origin"]',
    title: 'tour.settingsStoreOriginTitle',
    skipIf: () => settingsWidgetHidden('settings.storeOrigin'),
    body: [
      'tour.settingsStoreOriginBody1',
      'tour.settingsStoreOriginBody2',
    ],
    callout: { tone: 'warn', text: 'tour.settingsStoreOriginCallout' },
    enter: closeColorDialog,
  },
  {
    id: 'settings-github',
    route: '/settings',
    target: '[data-tour="settings-github"]',
    title: 'tour.settingsGithubTitle',
    skipIf: () => settingsWidgetHidden('settings.githubToken'),
    body: [
      'tour.settingsGithubBody1',
    ],
  },
  {
    id: 'settings-language',
    route: '/settings',
    target: '[data-tour="settings-language"]',
    title: 'tour.settingsLanguageTitle',
    skipIf: () => settingsWidgetHidden('settings.language'),
    body: [
      'tour.settingsLanguageBody1',
    ],
  },
  {
    id: 'update-center',
    route: '/settings',
    target: '[data-tour="update-center"]',
    sidebar: 'open',
    title: 'tour.updateCenterTitle',
    body: [
      'tour.updateCenterBody1',
      'tour.updateCenterBody2',
    ],
    enter: closeColorDialog,
  },
  {
    id: 'uc-header',
    surface: 'update-center',
    route: '/settings',
    sidebar: 'open',
    target: '[data-tour="uc-header"]',
    title: 'tour.ucHeaderTitle',
    body: [
      'tour.ucHeaderBody1',
      'tour.ucHeaderBody2',
    ],
    enter: openUpdateCenter,
  },
  {
    id: 'uc-actions',
    surface: 'update-center',
    route: '/settings',
    sidebar: 'open',
    target: '[data-tour="uc-actions"]',
    title: 'tour.ucActionsTitle',
    body: [
      'tour.ucActionsBody1',
      'tour.ucActionsBody2',
    ],
    enter: openUpdateCenter,
  },
  {
    id: 'uc-version',
    surface: 'update-center',
    route: '/settings',
    sidebar: 'open',
    target: '[data-tour="uc-version"]',
    title: 'tour.ucVersionTitle',
    body: [
      'tour.ucVersionBody1',
    ],
    enter: openUpdateCenter,
  },
  {
    id: 'uc-mirror',
    surface: 'update-center',
    route: '/settings',
    sidebar: 'open',
    target: '[data-tour="uc-mirror"]',
    title: 'tour.ucMirrorTitle',
    body: [
      'tour.ucMirrorBody1',
      'tour.ucMirrorBody2',
    ],
    callout: { tone: 'tip', text: 'tour.ucMirrorCallout' },
    enter: openUpdateCenter,
  },
  {
    id: 'settings-tour',
    route: '/settings',
    target: '[data-tour="settings-tour"]',
    title: 'tour.settingsTourTitle',
    skipIf: () => settingsWidgetHidden('settings.tour'),
    body: [
      'tour.settingsTourBody1',
    ],
    enter: closeUpdateCenter,
  },
  {
    id: 'settings-agreement',
    route: '/settings',
    target: '[data-tour="settings-agreement"]',
    title: 'tour.settingsAgreementTitle',
    body: [
      'tour.settingsAgreementBody1',
    ],
    skipIf: () => settingsWidgetHidden('settings.agreement') || !hasVisibleAnchor('settings-agreement'),
  },
  {
    id: 'settings-multi-thread',
    route: '/settings',
    target: '[data-tour="settings-multi-thread"]',
    title: 'tour.settingsMultiThreadTitle',
    body: [
      'tour.settingsMultiThreadBody1',
      'tour.settingsMultiThreadBody2',
    ],
    skipIf: () => settingsWidgetHidden('settings.multiThread') || !hasVisibleAnchor('settings-multi-thread'),
  },
  {
    id: 'settings-custom-mirrors',
    route: '/settings',
    target: '[data-tour="settings-custom-mirrors"]',
    title: 'tour.settingsCustomMirrorsTitle',
    body: [
      'tour.settingsCustomMirrorsBody1',
    ],
    skipIf: () => settingsWidgetHidden('settings.customMirrors') || !hasVisibleAnchor('settings-custom-mirrors'),
  },
  {
    id: 'settings-test-feature',
    route: '/settings',
    target: '[data-tour="settings-test-feature"]',
    title: 'tour.settingsTestFeatureTitle',
    body: [
      'tour.settingsTestFeatureBody1',
    ],
    skipIf: () => settingsWidgetHidden('settings.testFeature') || !hasVisibleAnchor('settings-test-feature'),
  },
  {
    id: 'settings-maintenance',
    route: '/settings',
    target: '[data-tour="settings-maintenance-report"]',
    title: 'tour.settingsMaintenanceTitle',
    body: [
      'tour.settingsMaintenanceBody1',
    ],
    skipIf: () => settingsWidgetHidden('settings.maintenanceReport') || !hasVisibleAnchor('settings-maintenance-report'),
  },
  {
    id: 'done',
    center: true,
    title: 'tour.doneTitle',
    body: [
      'tour.doneBody1',
      'tour.doneBody2',
      'tour.doneBody3',
    ],
  },
];
