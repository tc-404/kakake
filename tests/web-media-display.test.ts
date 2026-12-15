/**
 * 前端在线播放地址判定回归测试。
 * 头条视频此前因前端直连原始 CDN 而播不了；下载走服务端代理所以正常。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsServerProxyFor } from '../src/web/lib/media-display.js';

test('头条视频必须走服务端预览代理', () => {
  assert.equal(
    needsServerProxyFor(
      'https://v9.toutiaovod.com/path/video.mp4?token=1',
      'toutiao',
    ),
    true,
  );
  assert.equal(
    needsServerProxyFor('https://p3-sign.toutiaoimg.com/cover.jpg', null),
    true,
  );
});

test('原有平台与非媒体链接的判定不变', () => {
  assert.equal(needsServerProxyFor('https://v11.douyinvod.com/v.mp4', 'dy'), true);
  assert.equal(needsServerProxyFor('https://upos-sz-mirror.bilivideo.com/v.mp4', 'blbl'), true);
  assert.equal(needsServerProxyFor('https://example.com/file.mp4', null), false);
});
