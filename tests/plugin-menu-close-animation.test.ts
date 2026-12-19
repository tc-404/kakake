/**
 * 统一菜单（AppMenu）收起动画回归测试。
 *
 * 症状：更新中心「选择其他版本」列表展开顺滑，收起时最后几帧像秒复位——
 * 卡片被压成窄竖条、列表文字挤在一起，最后缩成直径等于触发器宽度的圆形玻璃块，
 * 在约 50ms 内和触发文字交叉淡出后突然消失。
 *
 * 根因：glisse Menu 收起时 surface.opacity = clamp(t / .08)、
 * trigger.opacity = 1 - clamp(t / .08)，交叉淡入淡出只覆盖最后约 50ms；
 * t → 0 时高度又被拉成 min(width, …) = width，得到 width×width 的圆，
 * 与 96×18 的裸文字触发链接形状完全不符；内容还被 clipPath / scale 压进窄条。
 *
 * 修法：glisse.css 在 data-phase="leaving" 期间用纯 CSS 动画（opacity + scale，
 * 180ms × --kk-motion）接管视觉，并中和 glisse 逐帧写入的形变内联样式，
 * 触发按钮立即恢复显示。本测试锁死这些规则，改坏必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const CSS_PATH = new URL('../src/web/styles/glisse.css', import.meta.url);
const css = readFileSync(CSS_PATH, 'utf8');

function blockOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'i');
  const m = re.exec(css);
  assert.ok(m, `glisse.css 里找不到选择器 ${selector}`);
  return m![1];
}

test('菜单收起改用纯 CSS 淡出缩放动画，不再让 glisse 形变主导', () => {
  const at = css.indexOf('@keyframes kk-menu-leave');
  assert.ok(at >= 0, 'glisse.css 里找不到 @keyframes kk-menu-leave');
  const keyframes = css.slice(at, at + 220);
  assert.match(keyframes, /opacity\s*:\s*0\b/, '收尾帧必须淡出到 opacity 0');
  assert.match(keyframes, /scale\s*:\s*0\.94\b/, '收尾帧应朝触发器方向轻微缩小');

  const leaving = blockOf('html:not(.kk-lowtier) .kk-app-menu .lg-menu-card[data-phase="leaving"]');
  assert.match(
    leaving,
    /animation\s*:\s*kk-menu-leave\s+calc\(180ms\s*\*\s*var\(--kk-motion,\s*1\)\)[^;]*both\s*!important/,
    'leaving 阶段必须用 !important 动画压过 glisse 内联样式，且时长跟随 --kk-motion',
  );
  assert.match(leaving, /pointer-events\s*:\s*none/, '收起过程中卡片不再接收指针事件');
});

test('收起期间中和 glisse 写入的表面 / 内容 / 图标内联形变', () => {
  const surface = blockOf(
    'html:not(.kk-lowtier) .kk-app-menu .lg-menu-card[data-phase="leaving"] .lg-menu-surface',
  );
  assert.match(surface, /width\s*:\s*100%\s*!important/, '表面宽度必须铺满卡片，不能被缩成窄条');
  assert.match(surface, /height\s*:\s*100%\s*!important/, '表面高度必须铺满卡片，不能缩成圆形水滴');
  assert.match(surface, /transform\s*:\s*none\s*!important/, '表面的位移 / 旋转 / 缩放必须中和');
  assert.match(surface, /opacity\s*:\s*1\s*!important/, '表面透明度由卡片动画统一控制');

  const content = blockOf(
    'html:not(.kk-lowtier) .kk-app-menu .lg-menu-card[data-phase="leaving"] .lg-menu-content',
  );
  assert.match(content, /clip-path\s*:\s*none\s*!important/, '内容不得再被 clipPath 压进窄条');
  assert.match(content, /transform\s*:\s*none\s*!important/, '内容不得再被缩放');
  assert.match(content, /opacity\s*:\s*1\s*!important/, '内容保持完整，随卡片整体淡出');

  const glyph = blockOf(
    'html:not(.kk-lowtier) .kk-app-menu .lg-menu-card[data-phase="leaving"] .lg-menu-glyph',
  );
  assert.match(glyph, /opacity\s*:\s*0\s*!important/, '收起时不再显示触发器图标残影');
});

test('触发按钮在收起一开始就恢复显示，避免末尾才淡入造成秒复位', () => {
  const trigger = blockOf(
    'html:not(.kk-lowtier) .kk-app-menu:has(.lg-menu-card[data-phase="leaving"]) > .lg-button',
  );
  assert.match(trigger, /opacity\s*:\s*1\s*!important/, 'leaving 阶段触发按钮必须立即可见（卡片在其上方淡出）');
});
