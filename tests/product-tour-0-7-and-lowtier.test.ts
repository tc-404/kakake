/**
 * 产品导览与性能模式（低配档）回归守卫。
 *
 * 锁定四类已修复问题，任何一处回退必须变红：
 * 1. 导览内容同步 0.7.x（TOUR_KEY 升 v6、补 JSON/XML 与 QQ 文档工具、设置新卡片）；
 * 2. 手机端缺失锚点步骤跳过，不再把上一步高亮残留 / 错位；
 * 3. 目标找不到时及时清掉旧高亮，收起侧栏里的 inert 元素不作为兜底目标；
 * 4. 低配档禁动画不能误杀 Ant Design 弹层，也不能用 transition-duration 凭空造出 all 过渡。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const tour = read('src/web/components/product-tour.tsx');
const steps = read('src/web/components/product-tour-steps.ts');
const css = read('src/web/styles/utilities.css');
const settings = read('src/web/pages/SettingsPage.tsx');
const mirrors = read('src/web/components/custom-mirrors-card.tsx');
const tourDict = read('src/web/lib/i18n-dict/tour.ts');

test('导览看过标记升到 v6，0.7.x 用户能收到新版内容', () => {
  assert.match(tour, /const TOUR_KEY = 'kk-product-tour-v6'/);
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

test('找不到目标时不再长时间保留上一步高亮，inert 侧栏内容不参与兜底', () => {
  assert.match(tour, /el\.closest\('\[inert\]'\)/);
  assert.match(tour, /staleRectTimer = window\.setTimeout\([\s\S]{0,220}setRect\(null\)/);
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
