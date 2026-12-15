/**
 * 今日头条直链解析器纯函数回归测试。
 * 依据 ucmao/media-parser 的 MIT 实现移植：移动端 RENDER_DATA → articleInfo → VOD 取流。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform } from '../src/tools/media/parse-media.js';
import {
  cleanToutiaoDescription,
  collectToutiaoImages,
  extractToutiaoId,
  normalizeToutiaoArticle,
  selectBestVodUrl,
} from '../src/tools/media/toutiao.js';

test('从各种头条链接形态提取作品 ID', () => {
  const cases: Array<[string, string]> = [
    ['https://www.toutiao.com/article/7719123345211441704/', '7719123345211441704'],
    ['https://www.toutiao.com/video/7718096469303050795/', '7718096469303050795'],
    ['https://m.toutiao.com/i7719448016303374882/', '7719448016303374882'],
    ['https://m.toutiao.com/w/1876628745217031/', '1876628745217031'],
    ['【标题】 https://m.toutiao.com/group/7718096469303050795/ 复制打开', '7718096469303050795'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(extractToutiaoId(text), expected, text);
  }
  assert.equal(extractToutiaoId('https://example.com/article/123/'), null);
});

test('头条直链识别为 toutiao，不误判相似域名', () => {
  for (const url of [
    'https://www.toutiao.com/article/7719123345211441704/',
    'https://www.toutiao.com/video/7718096469303050795/',
    'https://m.toutiao.com/i7719448016303374882/',
  ]) {
    assert.equal(detectPlatform(url), 'toutiao', url);
  }
  assert.equal(detectPlatform('https://not-toutiao.com/article/123/'), null);
});

test('微头条 threadBase 数据归一化为 articleInfo', () => {
  const raw = {
    seoTDK: { title: '震惊体标题-今日头条' },
    articleInfo: {
      gid: '1876628745217031',
      thread: {
        threadBase: {
          title: '第一行\n\n第二行',
          content: '<p>第一行</p><p>第二行</p>',
          largeImageList: [{ url: 'https://p3.toutiaoimg.com/a.jpeg' }],
          user: { info: { name: '作者', avatarUrl: 'https://p3.toutiaoimg.com/avatar.jpeg' } },
        },
      },
    },
  };
  const info = normalizeToutiaoArticle(raw);
  assert.ok(info);
  assert.equal(info!.title, '震惊体标题');
  assert.equal(info!.mediaUser.screenName, '作者');
  assert.deepEqual(info!.threadImageList, ['https://p3.toutiaoimg.com/a.jpeg']);
});

test('正文转纯文本：保留段落、去标签、解实体', () => {
  const text = cleanToutiaoDescription(
    '<p>第一段&nbsp;<strong>重点</strong></p><p>第二段<br>换行 &amp; 更多</p>',
  );
  assert.equal(text, '第一段 重点\n第二段\n换行 & 更多');
  assert.equal(cleanToutiaoDescription('<p>&nbsp;</p>'), undefined);
});

test('长文正文内嵌图片被收集且去重', () => {
  const images = collectToutiaoImages({
    content: '<p><img src="https://p3.toutiaoimg.com/1.jpeg"></p><p><img data-src="https://p3.toutiaoimg.com/2.jpeg"></p>',
  });
  assert.deepEqual(images, [
    'https://p3.toutiaoimg.com/1.jpeg',
    'https://p3.toutiaoimg.com/2.jpeg',
  ]);
});

test('VOD 列表按码率选最高清晰度', () => {
  const url = selectBestVodUrl({
    PlayInfoList: [
      { Bitrate: 500000, MainPlayUrl: 'https://v.example/360p.mp4' },
      { Bitrate: 1169062, MainPlayUrl: 'https://v.example/720p.mp4' },
    ],
  });
  assert.equal(url, 'https://v.example/720p.mp4');
  assert.equal(selectBestVodUrl({ PlayInfoList: [] }), null);
});
