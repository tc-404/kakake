/**
 * README badge 回归测试。
 *
 * 症状：README 顶部的 version badge 显示成「404 badge not found」。
 * 根因：shields.io 静态 badge 路径格式是 /badge/label-message-color，
 * 用单个 "-" 分段；预发布版本号里的连字符必须写成 "--"，否则路径段数错位。
 * 0.7.3-beta.1 为预发布版，版本号里的连字符按 shields 规则转义成 "--"，
 * badge 写作 version-0.7.3--beta.1-<color>。
 *
 * 本测试锁死两个 README 的 version badge 路径都正确，改坏必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

for (const file of ['README.md', 'README.en-US.md']) {
  test(`${file} 的 version badge 路径必须合规`, () => {
    const md = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const m = /img\.shields\.io\/badge\/(version-[^)\s"?]+)/.exec(md);
    assert.ok(m, `${file} 找不到 version badge`);
    const path = m![1];
    assert.match(
      path,
      /^version-\d+\.\d+\.\d+(?:--[\w.]+)*-[0-9a-f]{6}$/,
      `version badge 路径格式不合规，实际为: ${path}`,
    );
    assert.doesNotMatch(
      path,
      /version-\d+\.\d+\.\d+-(?:alpha|beta|rc)[.\d]*/,
      '预发布连字符未转义会让 shields 返回 404 占位图',
    );
  });
}

test('badge 当前版本为预发布版 0.7.3-beta.1', () => {
  const md = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const badge = /img\.shields\.io\/badge\/(version-[^)\s"?]+)/.exec(md)?.[1] ?? '';
  assert.match(badge, /^version-0\.7\.3--beta\.1-[0-9a-f]{6}$/);
});
