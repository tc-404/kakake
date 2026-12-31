/**
 * 产品导览与性能模式（低配档）回归守卫。
 *
 * 锁定几类已修复问题，任何一处回退必须变红：
 * 1. 导览内容同步当前版本（TOUR_KEY 升 v9、补 JSON/XML 与 QQ 文档工具、设置新卡片）；
 * 2. 手机端缺失锚点步骤跳过，不再把上一步高亮残留 / 错位；
 * 3. 目标找不到时及时清掉旧高亮，收起侧栏里的 inert 元素不作为兜底目标；
 * 4. 低配档禁动画不能误杀 Ant Design 弹层，也不能用 transition-duration 凭空造出 all 过渡；
 * 5. 详情弹窗的窄留白用窄卡片，渲染工具只框真实内容，官方账号一步同时讲清两块区域；
 * 6. 暗场常驻不闪屏、高亮洞全特效平滑过渡、合成 Esc 不误收起侧栏。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const tour = read('src/web/components/product-tour.tsx');
const steps = read('src/web/components/product-tour-steps.ts');
const tourDom = read('src/web/components/product-tour-dom.ts');
const shell = read('src/web/components/console-shell.tsx');
const combo = read('src/web/components/glisse-combobox.tsx');
const css = read('src/web/styles/utilities.css');
const settings = read('src/web/pages/SettingsPage.tsx');
const mirrors = read('src/web/components/custom-mirrors-card.tsx');
const tourDict = read('src/web/lib/i18n-dict/tour.ts');
const renderTools = read('src/web/pages/RenderToolsPage.tsx');
const openPlatform = read('src/web/pages/OpenPlatformPage.tsx');

test('导览暗场常驻不闪屏，完整特效下高亮洞平滑过渡', () => {
  assert.match(tour, /id="kk-tour-dim-mask"/);
  assert.match(tour, /if \(!visibleHere\) return;/);
  assert.match(tour, /const lowTier = document\.documentElement\.classList\.contains\('kk-lowtier'\)/);
  assert.match(tour, /if \(lowTier \|\| reduceMotion \|\| motion <= 0\)/);
  assert.match(tour, /easeInOutCubic/);
  assert.doesNotMatch(tour, /0 0 0 9999px/);
  assert.doesNotMatch(tour, /bg-black\/25/);
});

test('欢迎弹窗两个按钮等宽铺满，导览卡片跟随外观设置', () => {
  assert.match(tour, /className="mt-6 grid grid-cols-2 gap-3"/);
  assert.match(tour, /<TourButton fullWidth onClick=\{\(\) => finish\('skipped'\)\}>/);
  assert.match(tour, /<TourButton fullWidth tone="primary" onClick=\{beginTour\}>/);
  assert.match(tour, /kk-tour-surface/);
  assert.doesNotMatch(tour, /backgroundColor: '#ffffff'/);
  assert.match(read('src/web/styles/components-glass-nav.css'), /\.kk-tour-surface\s*\{[\s\S]*?--kk-card2-alpha[\s\S]*?--kk-blur2/);
});

test('导览看过标记升到 v9，旧版本用户能收到新版内容', () => {
  assert.match(tour, /const TOUR_KEY = 'kk-product-tour-v9'/);
});

test('导览合成 Esc 不误收起侧栏，弹层与日志区高亮锚点落在真实可见容器上', () => {
  assert.match(tourDom, /__kkTourSyntheticEscape/);
  assert.match(tourDom, /function dispatchTourEscape\(\)/);
  assert.match(shell, /isSyntheticTourEscape\(e\)/);
  assert.match(shell, /if \(e\.key === 'Escape' && !isSyntheticTourEscape\(e\)\) setSidebarOpen\(false\)/);
  assert.match(steps, /id: 'store-category-menu'[\s\S]{0,500}target: '\[data-tour="store-category-menu"\] \.lg-menu-card, \[data-tour="store-category-menu"\]\[data-state="open"\]'/);
  assert.match(combo, /className=\{cn\('kk-app-combobox', className\)\}[^\n]*data-tour=\{tour\}/);
  assert.doesNotMatch(steps, /id: 'logs-stream'[\s\S]{0,260}maxHeight: 240/);
});

test('导览补齐此前跳过的页面与按钮讲解，且不再跨页乱跳', () => {
  for (const id of [
    'dashboard-connections', 'dashboard-monitor', 'connections-refresh', 'conn-dialog-actions',
    'plugins-import-link', 'plugin-share', 'plugin-kind', 'store-upload-guide',
    'render-image-engine', 'render-browser-env', 'op-detail-interactive',
    'ai-profile-add', 'ai-profile-preset', 'ai-back', 'ai-writes-ledger',
    'simulate-attach', 'sim-config-footer',
    'proxy-api-filter', 'proxy-api-list', 'proxy-api-detail',
    'ap-bgFit', 'ap-bgTune', 'ap-cardShadow', 'ap-pluginBgOpacity', 'ap-pluginBgShadeOpacity',
    'ap-pluginBgBlur', 'bg-preset-toggle',
  ]) {
    assert.match(steps, new RegExp(`id: '${id}'`), `缺少导览步骤 ${id}`);
  }
  assert.match(steps, /id: 'nav-settings',\s*route: '\/proxy-api'/);
  assert.match(steps, /id: 'nav-open-platform',\s*route: '\/render-tools'/);
});

test('补齐 0.7.x 工具与设置卡片步骤', () => {
  for (const id of ['tool-json-xml', 'tool-qq-docs', 'settings-public-api', 'settings-proxy-api', 'settings-inbound-guard', 'settings-log-file', 'settings-cursor', 'settings-agreement', 'settings-multi-thread', 'settings-custom-mirrors', 'settings-test-feature', 'settings-maintenance']) {
    assert.match(steps, new RegExp(`id: '${id}'`), `缺少导览步骤 ${id}`);
  }
  assert.match(tourDict, /tour\.toolsBody2[^\n]*七张卡片/);
});

test('设置页新增导览锚点齐全', () => {
  for (const anchor of ['settings-public-api', 'settings-proxy-api', 'settings-inbound-guard', 'settings-log-file', 'settings-multi-thread', 'settings-test-feature']) {
    assert.ok(settings.includes(`"${anchor}"`), `SettingsPage 缺少锚点 ${anchor}`);
  }
  assert.ok(mirrors.includes('data-tour="settings-custom-mirrors"'));
});

test('手机端缺锚点步骤跳过，侧栏顶栏步骤改为收起侧栏', () => {
  assert.match(steps, /id: 'store-origin'[\s\S]{0,200}skipIf: \(\) => !hasVisibleAnchor\('store-origin'\)/);
  assert.match(steps, /id: 'store-category'[\s\S]{0,200}skipIf: \(\) => !hasVisibleAnchor\('store-category'\)/);
  assert.match(steps, /id: 'store-sort'[\s\S]{0,200}skipIf: \(\) => !hasVisibleAnchor\('store-sort'\)/);
  assert.match(steps, /id: 'store-refresh'[\s\S]{0,200}skipIf: \(\) => !hasVisibleAnchor\('store-refresh'\)/);
  assert.match(steps, /id: 'nav-toggle'[\s\S]{0,260}sidebar: 'close'/);
  assert.match(steps, /function hasVisibleAnchor\(anchor: string\): boolean/);
});

test('目标缺失或不再可见时清空旧高亮，inert 侧栏内容不参与兜底', () => {
  assert.match(tour, /if \(el\.closest\('\[inert\]'\)\) return false/);
  assert.match(tour, /const showFallback = \(\) => \{[\s\S]{0,140}setRect\(null\)/);
  assert.match(tour, /if \(!seen \|\| measured\.width < 1 \|\| measured\.height < 1\)[\s\S]{0,430}backToLocate\(70\)/);
  assert.match(tour, /const backToLocate =[\s\S]{0,300}setRect\(null\)/);
  assert.match(tour, /SIDEBAR_SETTLE_MS/);
});

test('低配档禁用动画不卡死 antd 弹层，也不制造 transition-property: all 过渡', () => {
  assert.match(css, /html\.kk-lowtier \*:not\(\[class\*='ant-'\]\)[\s\S]{0,400}animation: none !important/);
  const antRule = css.match(/html\.kk-lowtier \[class\*='ant-'\][\s\S]{0,260}\{[\s\S]*?\}/);
  assert.ok(antRule, '缺少 antd 低配档动画放宽规则');
  assert.match(antRule![0], /animation-duration:\s*1ms !important/);
  assert.match(antRule![0], /transition:\s*none !important/);
  assert.doesNotMatch(antRule![0], /transition-duration:\s*1ms/, 'transition-duration 置非 0 会让 transition-property 默认 all 生效，导致弹层定位测到旧值');
});

test('详情弹窗步骤使用受视口约束的窄卡片，不再盖住目标', () => {
  assert.match(steps, /id: 'store-detail-info'[\s\S]{0,180}cardWidth: 280/);
  assert.match(steps, /cardWidth\?: number/);
  assert.match(tour, /const cardWidth = Math\.min\(step\?\.cardWidth \?\? CARD_WIDTH_MAX, Math\.max\(240, vw - MARGIN \* 2\)\)/);
});

test('渲染工具只框随内容伸缩的容器，不框满高滚动区的空白', () => {
  assert.match(renderTools, /<div data-tour="render-tools" className="flex w-full shrink-0 flex-col gap-6 lg:gap-8">/);
  const step = steps.match(/id: 'render-tools'[\s\S]*?\n  \},/);
  assert.ok(step, '缺少 render-tools 导览步骤');
  assert.doesNotMatch(step![0], /maxHeight/);
});

test('官方接口数据与交互配置共用一个高亮锚点，且该步高亮目标', () => {
  const step = steps.match(/id: 'op-detail-insight'[\s\S]*?\n  \},/);
  assert.ok(step, '缺少 op-detail-insight 导览步骤');
  assert.match(step![0], /target: '\[data-tour="op-detail-insight"\]'/);
  assert.doesNotMatch(step![0], /center:/);
  assert.match(openPlatform, /<div data-tour="op-detail-insight" className="flex flex-col gap-4">/);
  assert.ok(openPlatform.indexOf('data-tour="op-detail-insight"') < openPlatform.indexOf('data-tour="op-detail-interactive"'));
});
