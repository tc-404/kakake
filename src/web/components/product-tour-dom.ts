/**
 * 产品导览的命令式 DOM 驱动助手：用 querySelector + 模拟点击开合各类弹窗/面板，
 * 供 product-tour-steps 的 enter/skipIf 回调与组件本体复用。
 */
export const hasConnCards = () => !!document.querySelector('.kk-conn-card');
export const hasPluginCards = () => !!document.querySelector('.kk-plugin-card');

/** 连接管理弹窗是否已打开（以里面的「插件」按钮为标志） */
export const connDialogOpen = () => !!document.querySelector('[data-tour="conn-dialog-plugins"]');
/** 打开第一张连接卡片的管理弹窗 */
export function openConnDialog(): void {
  if (connDialogOpen()) return;
  document.querySelector<HTMLElement>('.kk-conn-card')?.click();
}
/** 关闭连接管理弹窗（若开着） */
export function closeConnDialog(): void {
  if (!connDialogOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="conn-dialog-close"]')?.click();
}

/* —— 添加连接流程：类型选择弹窗 → QQ 官方 WebSocket 表单 —— */
/** 程序触发 Esc（关弹窗）时置真，让导览的 Esc 键监听跳过、不误关整个引导 */
export let suppressTourEscape = false;

/**
 * 导览内部用来关弹层 / 菜单的 Esc 是合成事件，只该被当前开着的弹层消费。
 * 以前直接 document.dispatchEvent(new KeyboardEvent(...))，事件冒泡到 window，
 * 把侧栏「按 Esc 收起」也一起触发了——于是插件市场关分类菜单时，侧栏先被收起、
 * 导览再把它点开，看起来就是侧栏在抽搐。这里给合成事件打标，外壳监听器据此跳过。
 */
const TOUR_SYNTHETIC_ESCAPE = '__kkTourSyntheticEscape';

export function isSyntheticTourEscape(e: KeyboardEvent): boolean {
  return (e as KeyboardEvent & { [TOUR_SYNTHETIC_ESCAPE]?: boolean })[TOUR_SYNTHETIC_ESCAPE] === true;
}

/** 派发一个仅给当前弹层消费的 Esc（不触发外壳的「Esc 收起侧栏」等全局快捷键） */
function dispatchTourEscape(): void {
  suppressTourEscape = true;
  try {
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(ev, TOUR_SYNTHETIC_ESCAPE, { value: true });
    document.dispatchEvent(ev);
  } finally {
    suppressTourEscape = false;
  }
}

/** 类型选择弹窗是否已打开 */
export const connTypeModalOpen = () => !!document.querySelector('[data-tour="conn-type-list"]');
/** 添加连接表单是否已打开（以「取消」按钮为标志，所有连接类型共用同一套页脚） */
export const connFormOpen = () => !!document.querySelector('[data-tour="conn-form-cancel"]');
/** 打开「选择连接类型」弹窗 */
export function openConnTypeModal(): void {
  if (connTypeModalOpen()) return;
  // 从表单「上一步」回来时：先关掉表单，下一轮幂等重跑再开类型弹窗
  if (connFormOpen()) {
    closeConnAdd();
    return;
  }
  closeConnDialog();
  document.querySelector<HTMLElement>('[data-tour="connections-add"]')?.click();
}
/** QQ 官方分组卡片是否已展开 */
export const connQqGroupOpen = () =>
  document.querySelector('[data-tour="conn-group-qq"]')?.getAttribute('data-expanded') === 'true';
/** 打开「选择连接类型」并展开「QQ 官方」折叠卡片（演示 QQ 官方 WS 用） */
export function openConnQqGroup(): void {
  if (!connTypeModalOpen()) {
    openConnTypeModal();
    return;
  }
  if (connQqGroupOpen()) return;
  document.querySelector<HTMLElement>('#conn-group-trigger-qq_official')?.click();
}
/** QQ 官方 WS 表单是否已打开（以 AppID 字段为标志） */
export const connQqFormOpen = () => !!document.querySelector('[data-tour="conn-form-appid"]');
/** 打开「QQ 官方 · WebSocket」添加表单（必要时先开类型弹窗并展开 QQ 分组，靠幂等重跑推进） */
export function openConnQqWs(): void {
  if (connQqFormOpen()) return;
  if (!connTypeModalOpen()) {
    openConnQqGroup();
    return;
  }
  if (!connQqGroupOpen()) {
    openConnQqGroup();
    return;
  }
  document.querySelector<HTMLElement>('[data-tour="conn-type-qqws"]')?.click();
}
/** 关闭添加连接的两个弹窗（优先点关闭控件，兜底用受控 Esc） */
export function closeConnAdd(): void {
  // 表单：直接点它的「取消」，最可靠
  if (connFormOpen()) {
    document.querySelector<HTMLElement>('[data-tour="conn-form-cancel"]')?.click();
    return;
  }
  if (!connTypeModalOpen()) return;
  // 类型弹窗没有取消按钮：用受控 Esc，并屏蔽导览自身的 Esc 监听，避免连引导一起关掉
  dispatchTourEscape();
}

/** 模拟页「模拟设置」面板是否已打开 */
export const simConfigOpen = () => !!document.querySelector('[data-tour="sim-config-account"]');
/** 打开模拟设置面板（长按发送键的效果，导览里用事件触发） */
export function openSimConfig(): void {
  if (simConfigOpen()) return;
  window.dispatchEvent(new CustomEvent('kk:sim-config-open'));
}
/** 关闭模拟设置面板 */
export function closeSimConfig(): void {
  if (typeof window === 'undefined' || !simConfigOpen()) return;
  window.dispatchEvent(new CustomEvent('kk:sim-config-close'));
}

/* —— 配色方案：Ant Design ColorPicker 弹出面板 —— */
/**
 * 拾色面板是否**真的在显示**。
 * antd 关闭后弹层 DOM 会留在页面里（只是隐藏），只判存在会把「已关闭」当「开着」，
 * 后续步骤的 closeColorDialog 就会反手把面板重新点开——用户看到的就是「一直显示」。
 */
export const colorDialogOpen = () => {
  const panel = document.querySelector<HTMLElement>('[data-tour="color-panel"]');
  if (!panel) return false;
  const r = panel.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  const cs = getComputedStyle(panel);
  return cs.visibility !== 'hidden' && cs.display !== 'none';
};
/** 打开「组件及按钮」配色的拾色面板 */
export function openColorDialog(): void {
  if (colorDialogOpen()) return;
  clickToggleOnce('color-swatch', '[data-tour="color-swatch"]');
}
/** 关闭拾色面板（再点一次触发色块，antd 气泡会收起） */
export function closeColorDialog(): void {
  if (!colorDialogOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="color-swatch"]')?.click();
}

/* —— 更新中心：版本号徽标呼出的悬浮窗 —— */
/** 点击第一个「可见」的匹配元素（品牌字在侧栏与顶栏各有一个，需挑当前可见的那个） */
export function clickVisible(selector: string): void {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    el.click();
    return;
  }
}
/** 更新中心悬浮窗是否已打开（以头部区为标志） */
export const updateCenterOpen = () => !!document.querySelector('[data-tour="uc-header"]');
/** 打开更新中心悬浮窗（点当前可见的版本号徽标） */
export function openUpdateCenter(): void {
  if (updateCenterOpen()) return;
  clickToggleOnce('update-center', '[data-tour="update-center"]');
}
/** 关闭更新中心悬浮窗（再点一次徽标即收起） */
export function closeUpdateCenter(): void {
  if (!updateCenterOpen()) return;
  clickVisible('[data-tour="update-center"]');
}

/* —— 接口代理：接口列表与详情弹窗 —— */
export const hasProxyItems = () => !!document.querySelector('[data-tour="proxy-api-item"]');
export const proxyDetailOpen = () => !!document.querySelector('[data-tour="proxy-api-detail"]');
/** 打开第一条接口的详情弹窗 */
export function openProxyDetail(): void {
  if (proxyDetailOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="proxy-api-item"]')?.click();
}
/** 关闭接口详情弹窗 */
export function closeProxyDetail(): void {
  if (!proxyDetailOpen()) return;
  dispatchTourEscape();
}

/* —— 资源商城：分类筛选下拉 —— */
/** 分类下拉是否已展开（以菜单项为标志） */
export const storeCategoryMenuOpen = () => !!document.querySelector('[data-tour="store-category-item"]');
/**
 * 气泡 / 下拉类触发器是「点一下开、再点一下关」：enter 每 16ms 重跑，
 * 连点会在菜单还没渲染进 DOM 时又把它点关——永远打不开。记下点击时间，
 * 260ms 内不重复点，等它渲染完。
 */
export const toggleClickAt = new Map<string, number>();
export function clickToggleOnce(key: string, selector: string): void {
  const at = toggleClickAt.get(key) ?? 0;
  if (Date.now() - at < 260) return;
  toggleClickAt.set(key, Date.now());
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return;
  // Radix 的下拉只认 pointerdown（纯 click() 打不开），click 再补上照顾纯 click 型气泡
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
  el.click();
}
/** 展开分类下拉 */
export function openStoreCategoryMenu(): void {
  if (storeCategoryMenuOpen()) return;
  clickToggleOnce('store-category', '[data-tour="store-category"]');
}
/** 关掉分类下拉（Radix 菜单没有取消按钮，用受控 Esc + 屏蔽导览自身的 Esc） */
export function closeStoreCategoryMenu(): void {
  if (!storeCategoryMenuOpen()) return;
  dispatchTourEscape();
}
/** 当前选中的分类 id（按钮上带着）；空串 = 未筛选 */
export const currentStoreCategory = () =>
  document.querySelector<HTMLElement>('[data-tour="store-category"]')?.dataset.tourCat ?? '';
/** 在展开的菜单里点某一档（按 data-tour-cat 匹配，不认文字） */
export function clickStoreCategoryItem(id: string): boolean {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-tour="store-category-item"]'))) {
    if (el.dataset.tourCat === id) {
      el.click();
      return true;
    }
  }
  return false;
}
/**
 * 在展开的分类菜单里选一档（幂等：已经选上了就不动）。
 *
 * 认 id（official / wild / twin…）而不是显示的分类名：名字随语言变，
 * 英文模式下写死的中文「官方」永远匹配不上，菜单就一直开着关不掉。
 */
export function pickStoreCategory(id: string): void {
  if (currentStoreCategory() === id) return;
  if (!storeCategoryMenuOpen()) {
    openStoreCategoryMenu();
    return;
  }
  if (clickStoreCategoryItem(id)) closeStoreCategoryMenu();
}
/**
 * 取消分类筛选（回到全部）。
 *
 * ⚠️ 必须分两轮走：先点按钮展开菜单，等 React 把菜单渲染出来（下一次 tick）再点已选
 * 的那一项。写成「click 完立刻找菜单项」是行不通的——同步这一刻菜单还没进 DOM，
 * 下一轮又会把刚打开的菜单给点上关掉，来回抖。enter 每轮都会幂等重跑，正好够用。
 */
export function clearStoreCategory(): void {
  const btn = document.querySelector<HTMLElement>('[data-tour="store-category"]');
  if (!btn) return;
  const cur = currentStoreCategory();
  // 空串 = 当前就是全部；此时只需确保菜单是关着的
  if (!cur) {
    if (storeCategoryMenuOpen()) closeStoreCategoryMenu();
    return;
  }
  if (!storeCategoryMenuOpen()) {
    btn.click();
    return;
  }
  clickStoreCategoryItem(cur);
}

/* —— 资源商城：资源详情弹窗 —— */
/**
 * 详情弹窗是否打开：认弹窗根节点本身。
 * 以前以「安装按钮」为标志——资源不可下载时那个按钮不渲染，
 * 判定就永远为假，导览会一遍遍去点卡片、步骤退化成没有弹窗可讲。
 */
export const storeDetailOpen = () => !!document.querySelector('[data-tour="store-detail"]');
/** 打开第一张资源卡片的详情 */
export function openStoreDetail(): void {
  if (storeDetailOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="store-card"]')?.click();
}
/**
 * 关闭资源详情：点弹窗底部那个「关闭」按钮的锚点。
 * 以前按按钮文字「关闭」找——英文模式下它叫 "Close"，找不到就关不掉，
 * 弹窗一直盖在上面，后面所有步骤的高亮都被它挡住。
 */
export function closeStoreDetail(): void {
  if (!storeDetailOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="store-detail-close"]')?.click();
}

/* —— 开放平台：账号详情弹窗 —— */
export const opDetailOpen = () => !!document.querySelector('[data-tour="op-detail-actions"]');
/** 打开第一张账号卡片的详情 */
export function openOpDetail(): void {
  if (opDetailOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="op-card"]')?.click();
}
/** 关闭账号详情（Radix 弹窗：点右上角的关闭） */
export function closeOpDetail(): void {
  if (!opDetailOpen()) return;
  dispatchTourEscape();
}

/* —— 智能助手：模型服务弹窗 + 进入会话 —— */
export const aiProfileOpen = () => !!document.querySelector('[data-tour="ai-profile"]');
/** 打开「AI 上游配置」（顶栏齿轮） */
export function openAiProfile(): void {
  if (aiProfileOpen()) return;
  clickToggleOnce('ai-config', '[data-tour="ai-config"]');
}
export function closeAiProfile(): void {
  if (!aiProfileOpen()) return;
  dispatchTourEscape();
}

/** 从会话返回助手列表。返回键在会话视图才渲染，用专用锚点避免依赖界面语言。 */
export function closeAiChat(): void {
  if (!aiChatOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="ai-back"]')?.click();
}
/** 是否已进入某个会话（对话视图以输入区为标志） */
export const aiChatOpen = () => !!document.querySelector('[data-tour="ai-composer"]');
/** 点第一条会话进入对话视图 */
export function openAiSession(): void {
  if (aiChatOpen()) return;
  document.querySelector<HTMLElement>('[data-tour="ai-session"]')?.click();
}

/** 是否已打开「添加 / 编辑模型」表单 */
export const aiProfileEditOpen = () => !!document.querySelector('[data-tour="ai-profile-edit"]');
/**
 * 打开添加模型表单。
 * 同样分两轮：先确保「模型服务」弹窗开了，下一轮再点里面的「添加模型」——
 * click() 的那一刻弹窗内容还没进 DOM，同步点是点不到的。
 */
export function openAiProfileEdit(): void {
  if (aiProfileEditOpen()) return;
  if (!aiProfileOpen()) {
    openAiProfile();
    return;
  }
  document.querySelector<HTMLElement>('[data-tour="ai-profile-add"]')?.click();
}

export const hasOpCards = () => !!document.querySelector('[data-tour="op-card"]');
/*
 * 不能只认列表里的会话行：已经进入对话视图（输入区出现）时列表行已经从 DOM 卸载，
 * 只查 ai-session 会让紧随其后的 ai-composer / ai-model / ai-file / ai-send 全被 skipIf 跳过。
 * 列表页看到会话行，或对话页看到输入区，都算「有会话可讲」。
 */
export const hasAiSessions = () =>
  !!document.querySelector('[data-tour="ai-session"]') || !!document.querySelector('[data-tour="ai-composer"]');
export const hasStoreCards = () => !!document.querySelector('[data-tour="store-card"]');

/**
 * 导览借用的浮层。每一步只保留下一步还要继续讲的同一个 surface，
 * 其余在进入前统一收起；结束/跳过时连最后一个也收掉。
 * 这样“关门”不再依赖每个步骤是否碰巧记得写 close，也不会在连续步骤间反复开关。
 */
export type TourSurface =
  | 'conn-dialog'
  | 'conn-add'
  | 'store-category'
  | 'store-detail'
  | 'op-detail'
  | 'ai-profile'
  | 'ai-chat'
  | 'sim-config'
  | 'color-picker'
  | 'update-center'
  | 'proxy-detail';

export function closeTourUi(keep?: TourSurface): void {
  if (keep !== 'conn-add') closeConnAdd();
  if (keep !== 'conn-dialog') closeConnDialog();
  if (keep !== 'store-detail') closeStoreDetail();
  if (keep !== 'store-category') {
    clearStoreCategory();
    closeStoreCategoryMenu();
  }
  if (keep !== 'op-detail') closeOpDetail();
  if (keep !== 'ai-profile') closeAiProfile();
  if (keep !== 'ai-chat') closeAiChat();
  if (keep !== 'sim-config') closeSimConfig();
  if (keep !== 'color-picker') closeColorDialog();
  if (keep !== 'update-center') closeUpdateCenter();
  if (keep !== 'proxy-detail') closeProxyDetail();
}
