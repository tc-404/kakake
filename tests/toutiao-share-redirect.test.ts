/**
 * 今日头条分享短链 → 抖音作品的识别回归测试。
 *
 * 症状：m.toutiao.com/is/<token> 这条分享链最终跳到 douyin.com/video/<id>，
 * 但 detectPlatform 只看原始文本，通用媒体解析直接报「未能识别平台」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, resolveToutiaoShareLink } from '../src/tools/media/parse-media.js';

const SHORT = 'https://m.toutiao.com/is/p6UyYWfe1c8/';
const MID = 'https://m.toutiao.com/video/7610367915749437055/?from_aweme=1';
const FINAL = 'https://www.douyin.com/video/7610367915749437055';

type FakeResponse = { headers: { get(name: string): string | null } };

function fakeFetch(locations: Array<string | null>) {
  const calls: string[] = [];
  const fetcher = async (url: string): Promise<FakeResponse> => {
    calls.push(url);
    const location = locations[calls.length - 1] ?? null;
    return { headers: { get: (name: string) => (name.toLowerCase() === 'location' ? location : null) } };
  };
  return { fetcher, calls };
}

test('头条短链跳转到抖音后，文本替换为抖音链接并可识别为 dy', async () => {
  const { fetcher, calls } = fakeFetch([MID, FINAL]);
  const text = `【梗】${SHORT} p6UyYWfe1c8`;

  const resolved = await resolveToutiaoShareLink(text, fetcher);

  assert.match(resolved, /https:\/\/www\.douyin\.com\/video\/7610367915749437055/);
  assert.equal(detectPlatform(resolved), 'dy');
  assert.deepEqual(calls, [SHORT, MID]);
});

test('跳转目标不在白名单时停止跟随，保留原文', async () => {
  const hostile = 'http://169.254.169.254/latest/meta-data/';
  const { fetcher, calls } = fakeFetch([hostile]);
  const text = `看这个 ${SHORT}`;

  const resolved = await resolveToutiaoShareLink(text, fetcher);

  assert.equal(resolved, text);
  assert.deepEqual(calls, [SHORT]);
});

test('非头条短链不触发网络请求', async () => {
  const { fetcher, calls } = fakeFetch([]);
  const text = 'https://v.douyin.com/AbCdEf/';

  const resolved = await resolveToutiaoShareLink(text, fetcher);

  assert.equal(resolved, text);
  assert.deepEqual(calls, []);
});
