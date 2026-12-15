/**
 * 头条解析出的视频 / 封面必须能走本站媒体代理下载。
 * 之前白名单只有抖音系，toutiaovod.com / toutiaoimg.com 被拒，
 * 表现为解析成功但播放器与下载按钮都拿不到资源。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { hostAllowed, resolveToutiaoVodTarget } from '../src/tools/media/media-proxy-download.js';

test('头条视频与封面 CDN 在代理白名单内', () => {
  for (const host of [
    'v11.toutiaovod.com',
    'v26.toutiaovod.com',
    'p3.toutiaoimg.com',
    'p3-sign.toutiaoimg.com',
    'sf3-cdn-tos.toutiaostatic.com',
  ]) {
    assert.equal(hostAllowed(host), true, host);
  }
});

test('v9.toutiaovod.com 证书错误时改走 301 落地主机', async () => {
  const calls: string[] = [];
  const fetcher = async (url: string) => {
    calls.push(url);
    return { headers: { get: (name: string) => (name.toLowerCase() === 'location' ? 'http://v6.toutiaovod.com/new/path?token=1' : null) }, body: { cancel: () => {} } };
  };
  const resolved = await resolveToutiaoVodTarget(
    'https://v9.toutiaovod.com/old/path?token=1',
    fetcher as never,
  );
  assert.equal(resolved, 'https://v6.toutiaovod.com/new/path?token=1');
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /^http:/);
});

test('非头条域名不触发 301 探测', async () => {
  let called = false;
  const resolved = await resolveToutiaoVodTarget(
    'https://v11.douyinvod.com/video.mp4',
    (async () => { called = true; return { headers: { get: () => null } }; }) as never,
  );
  assert.equal(resolved, 'https://v11.douyinvod.com/video.mp4');
  assert.equal(called, false);
});

test('相似域名不能被误放行', () => {
  assert.equal(hostAllowed('not-toutiaovod.com'), false);
  assert.equal(hostAllowed('toutiaovod.com.evil.example'), false);
});
