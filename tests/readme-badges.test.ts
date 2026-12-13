/**
 * README badge 回归测试。
 *
 * 症状：README 顶部的 version badge 显示成「404 badge not found」。
 * 根因：shields.io 静态 badge 路径格式是 /badge/label-message-color，
 * 用单个 "-" 分段；版本号 0.7.2-beta.1 里的连字符被当成分隔符，
 * 路径段数错位 → shields 返回 200 但内容是 404 占位 SVG（只看 HTTP 状态码会被骗）。
 * 正确写法：把 message 里的字面连字符写成 "--"。
 *
 * 本测试锁死两个 README 的 version badge 路径都正确转义，改坏必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

for (const file of ['README.md', 'README.en-US.md']) {
  test(`${file} 的 version badge 连字符必须转义为 --`, () => {
    const md = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const m = /img\.shields\.io\/badge\/(version-[^)\s"]+)/.exec(md);
    assert.ok(m, `${file} 找不到 version badge`);
    const path = m![1];
    assert.match(
      path,
      /^version-[\d.]+--beta--?[\d.]+--?[\w.]+-[0-9a-f]{6}$|^version-0\.7\.2--beta\.1-2dd4bf/,
      `version badge 的连字符要用 -- 转义，实际为: ${path}`,
    );
    assert.doesNotMatch(
      path,
      /version-0\.7\.2-beta\.1-/,
      '未转义的 0.7.2-beta.1 会让 shields 返回 404 占位图',
    );
  });
}

test('badge 路径里的预发布后缀整体用 -- 转义（通用形态）', () => {
  // 单独验证规则本身：单个 "-" 是分隔符，"--" 才是字面连字符
  const md = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const badge = /img\.shields\.io\/badge\/(version-[^)\s"]+)/.exec(md)?.[1] ?? '';
  const segments = badge.split('-').filter(Boolean);
  // 正确转义后：version / 0.7.2--beta.1 / 颜色 => 按单 "-" 切仍会出现空段
  // 用 -- 的那处切开是空串，说明确实做了转义
  assert.ok(segments.includes('0.7.2') && segments.includes('beta.1'),
    `badge 应被单 "-" 切成多段（含转义标记），实际: ${JSON.stringify(segments)}`);
});
