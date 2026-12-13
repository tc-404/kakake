/**
 * 日志页竖屏筛选项回归测试。
 *
 * 症状：竖屏时顶部三个过滤按钮很挤，展开的下拉列表文字显示不完整。
 *
 * 根因链：
 * - 窄屏三个 AppCombobox 固定 4.75rem(76px) 宽，英文标签 Category/Live logs
 *   塞不进触发器；搜索框 + 三按钮同排，360px 屏必然挤成一团。
 * - glisse 展开列表的 card.style.width 在打开瞬间被写成 field.width（也是 76px），
 *   inline 样式 CSS width 盖不动；列表内 option 又 white-space:nowrap + ellipsis，
 *   于是所有选项文字都被截断成省略号。
 *
 * 修法：
 * - 竖屏筛选区改两行：搜索框一行、三个 combobox 在第二行 flex 均分整行宽度，
 *   触发器本身变宽（约 108px），列表跟 field 等宽也随之变宽，文字空间够了。
 * - 绝不改列表 min-width：glisse 的 place() 把 left 设为 field.left、无横向 clamp，
 *   任何 min-width 都会让最右侧列表溢出屏幕（这是踩过的坑，专门锁死）。
 * - 选项允许换行，不再一律 nowrap 截断。
 *
 * 本测试锁死这些 CSS 规则存在且正确，改坏任一处必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const CSS_PATH = new URL('../src/web/styles/glisse.css', import.meta.url);
const css = readFileSync(CSS_PATH, 'utf8');

function allBlocks(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'gi');
  return [...css.matchAll(re)].map((m) => m[1]);
}

test('展开的 combobox 列表保持与触发器等宽，不留会溢出的 min-width', () => {
  const blocks = allBlocks('html:not(.kk-lowtier) .lg-combobox-card');
  assert.ok(blocks.length > 0, '找不到 combobox card 的覆盖规则');
  const joined = blocks.join('\n');
  // glisse 的 place() 把 card.style.left 设为 field.left、width 设为 field.width，
  // 且没有横向 clamp。任何 min-width 都会让列表宽于触发器，最右边那个按钮溢出屏幕。
  assert.doesNotMatch(
    joined,
    /min-width\s*:\s*[1-9]\d*rem|min-width\s*:\s*[1-9]\d\dpx/,
    '不得给展开卡片设 min-width：glisse 定位无横向 clamp，会让最右侧列表溢出屏幕',
  );
  const hasViewportCap = blocks.some((b) => /max-width\s*:\s*calc\(100vw/.test(b));
  assert.ok(hasViewportCap, '展开卡片保留 max-width:calc(100vw - …) 防止溢出屏幕');
});

test('combobox 选项文字允许换行，不再强制 nowrap 截断', () => {
  const blocks = allBlocks('html:not(.kk-lowtier) .lg-combobox-option > span');
  assert.ok(blocks.length > 0, '找不到 combobox option 文字的覆盖规则');
  const b = blocks.join('\n');
  assert.match(b, /white-space\s*:\s*normal/, '选项文字要能换行显示完整');
  assert.doesNotMatch(b, /white-space\s*:\s*nowrap/, '不得保留 glisse 的 nowrap 单行截断');
});

test('窄屏三个筛选项 flex 均分，而非各占固定 76px', () => {
  const blocks = allBlocks('html:not(.kk-lowtier) .kk-app-combobox');
  const narrow = blocks.filter((b) => /flex\s*:\s*1|flex\s*:\s*1\s+1\s+0/.test(b));
  assert.ok(
    narrow.length > 0,
    '窄屏下 .kk-app-combobox 必须 flex:1 均分可用宽度，避免三个按钮挤在固定 76px',
  );
});
