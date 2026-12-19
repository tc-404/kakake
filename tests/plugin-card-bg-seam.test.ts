/**
 * 插件卡片背景图底边接缝回归测试。
 *
 * 症状：插件列表里带「插件背景」的卡片，鼠标悬停或点击过后底边会多出一条白线，
 * 离开悬停也不消失，只有刷新页面才恢复。
 *
 * 根因链：
 * - 卡片高度常是小数（文字行高凑出 193.5px 这类半像素高），卡片又带 .kk-glass 的
 *   backdrop-filter 与 overflow-hidden + 圆角。
 * - 悬停的 transform: translateY(-2px) 过渡把卡片提升为合成层；Chromium 按整像素
 *   对齐合成层边界后，卡片自身的背景 / 投影落在比布局边界多 1px 的位置，而
 *   overflow-hidden 里的背景图层仍裁在布局边界内，中间 1px 露出卡片玻璃底（白底 +
 *   backdrop-filter 提亮），夹在图片与阴影之间就是那条白线。
 * - 悬停结束合成层不会立刻降级，白线留到刷新重绘才消失。
 *
 * 修法：给 .kk-plugin-card--has-bg 加 contain: paint，让卡片从首次绘制起就按独立
 * 绘制层对齐边界，背景图与卡片边界落在同一像素格上。
 *
 * 本测试锁死这条规则存在且正确，改坏必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const CSS_PATH = new URL('../src/web/styles/utilities.css', import.meta.url);
const css = readFileSync(CSS_PATH, 'utf8');

function allBlocks(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'gi');
  return [...css.matchAll(re)].map((m) => m[1]);
}

test('有背景图的插件卡片保持 contain: paint，防止悬停后底边白线', () => {
  const blocks = allBlocks('.kk-plugin-card.kk-plugin-card--has-bg');
  assert.ok(blocks.length > 0, '找不到 .kk-plugin-card.kk-plugin-card--has-bg 规则');
  const joined = blocks.join('\n');
  assert.match(joined, /contain\s*:\s*paint\b/, '必须保留 contain: paint（修悬停后底边 1px 白线）');
  assert.match(joined, /border-width\s*:\s*0\b/, '背景卡片仍需去掉 1px 描边，避免图片边缘露底');
});

test('插件卡片悬停位移与背景图缩放规则未被误删', () => {
  assert.ok(allBlocks('.kk-plugin-card:hover').some((b) => /translateY\(-2px\)/.test(b)), '悬停上移规则丢失');
  assert.ok(
    allBlocks('.kk-plugin-card:hover .kk-plugin-card-bg').some((b) => /scale\(1\.045\)/.test(b)),
    '悬停背景图缩放规则丢失',
  );
});
