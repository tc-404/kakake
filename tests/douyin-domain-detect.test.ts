/**
 * 抖音链接入口识别回归测试。
 *
 * 症状：用户从 App 分享的 iesdouyin.com/share/note/{id} 链接在「视频解析」工具里
 * 报「未能识别平台」，但把同一链接直接喂给底层 dy.parse 却能解析成功。
 * 根因是 detectPlatform 的抖音正则只认 v.douyin.com 与 (www.)?douyin.com，
 * 漏了 iesdouyin.com / m.douyin.com 这两个官方分享/移动域名。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform } from '../src/tools/media/parse-media.js';

const ID = '7702827653724598643';

const DY_LINKS: Array<[string, string]> = [
  ['iesdouyin share/note', `https://www.iesdouyin.com/share/note/${ID}/?region=CN&u_code=abc&ts=1797086474`],
  ['iesdouyin share/video', `https://www.iesdouyin.com/share/video/${ID}/`],
  ['iesdouyin 无 www', `https://iesdouyin.com/share/note/${ID}/`],
  ['m.douyin share/note', `https://m.douyin.com/share/note/${ID}`],
  ['www.douyin video', `https://www.douyin.com/video/${ID}`],
  ['v.douyin 短链', 'https://v.douyin.com/AbCdEf/'],
];

for (const [label, link] of DY_LINKS) {
  test(`识别抖音链接：${label}`, () => {
    assert.equal(detectPlatform(link), 'dy', `${label} 应识别为 dy，不能落到「未能识别平台」`);
  });
}

test('不把相似的第三方域名误判成抖音', () => {
  assert.equal(detectPlatform('https://not-douyin.com/video/123'), null);
  assert.equal(detectPlatform('https://example.com/?u=https://www.douyin.com/video/1'), null);
});
