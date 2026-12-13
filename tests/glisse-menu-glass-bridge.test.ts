/**
 * 更新中心「选择其他版本」菜单的悬浮层材质桥接回归测试。
 *
 * 症状：界面外观的「悬浮层」两项（card2Opacity / card2Blur）对更新中心版本下拉
 * 完全无效——菜单一直是固定透明与固定模糊。
 *
 * 根因链：
 * - 完整特效档菜单走 glisse，材质由 .lg-menu-surface.lg-glass 提供；
 * - glisse.css 的全局 --lg-glass/--lg-blur 只接了「卡片」层（--kk-card-alpha/--kk-blur）；
 * - glisse 库又给 .lg-menu-surface.lg-glass 写死 --lg-blur:12px，把全局映射也盖掉；
 * - 于是悬浮层两个令牌从头到尾没进过菜单。
 *
 * 第二层根因：只改变量仍不够——glisse 完整特效档下 useRefraction/canvas 折射
 * 会在运行时改写 surface 的 background / backdrop-filter，把材质冲成纯透明。
 * 必须把材质显式写回元素并 !important 锁住，才真正受悬浮层令牌控制。
 *
 * 本测试锁死：变量接线 + 展开列表的显式 !important 材质规则。CSS 改坏任一处，必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const CSS_PATH = new URL('../src/web/styles/glisse.css', import.meta.url);
const css = readFileSync(CSS_PATH, 'utf8');

/** 取某个选择器块（含后代规则）的声明正文；只取第一个命中的块 */
function blockOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'i');
  const m = re.exec(css);
  assert.ok(m, `glisse.css 里找不到选择器 ${selector}`);
  return m![1];
}

test('菜单表面把 --lg-glass 接到悬浮层透明度（card2）', () => {
  const block = blockOf('.lg-menu-surface.lg-glass');
  assert.match(
    block,
    /--lg-glass\s*:\s*rgb\(var\(--kk-glass-base\)\s*\/\s*var\(--kk-card2-alpha\)\)/,
    '菜单玻璃背景必须读 --kk-card2-alpha，不能继承卡片层或写死 rgba',
  );
});

test('菜单表面把 --lg-blur 接到悬浮层模糊度（card2），且无硬编码 px', () => {
  const block = blockOf('.lg-menu-surface.lg-glass');
  assert.match(
    block,
    /--lg-blur\s*:\s*var\(--kk-blur2\)/,
    '菜单模糊必须读 --kk-blur2',
  );
  assert.doesNotMatch(
    block,
    /--lg-blur\s*:\s*\d+(\.\d+)?px/,
    '不得保留 glisse 库写死的 --lg-blur:12px',
  );
});

test('菜单表面显式写回 background/backdrop-filter，压过 glisse 运行时折射', () => {
  const block = blockOf('.lg-menu-surface.lg-glass');
  assert.match(
    block,
    /background\s*:\s*rgb\(var\(--kk-glass-base\)\s*\/\s*var\(--kk-card2-alpha\)\)\s*!important/,
    '必须显式写 background 并 !important，否则 glisse 的 canvas 折射会把材质冲成纯透明',
  );
  assert.match(
    block,
    /backdrop-filter\s*:\s*blur\(var\(--kk-blur2\)\)[^;]*!important/,
    '必须显式写 backdrop-filter 并 !important，模糊度才会跟着悬浮层滑块变',
  );
});
