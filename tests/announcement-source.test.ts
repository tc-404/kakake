import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANNOUNCEMENT_SOURCES,
  raceAnnouncementSources,
  probeAnnouncementSources,
  type AnnouncementFetcher,
} from '../src/admin/announcement-source.js';

const SRC = ANNOUNCEMENT_SOURCES[0];

/** 可控延迟的假 fetcher：delay 后成功；若在 delay 前被中断则 reject */
function delayed(delay: number, payload = '正文'): AnnouncementFetcher {
  return (_url, signal) => new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => resolve(payload), delay);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    });
  });
}

/** 永远挂着不返回的假 fetcher（用于验证窗口超时） */
function never(): AnnouncementFetcher {
  return (_url, signal) => new Promise<string>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
}

/** 立即失败的假 fetcher */
function failing(): AnnouncementFetcher {
  return () => Promise.reject(new Error('HTTP 502'));
}

test('来源清单：只有 GitHub 一个源，且指向主仓库的 announcement-fallback.md', () => {
  assert.equal(ANNOUNCEMENT_SOURCES.length, 1);
  assert.equal(SRC.id, 'github');
  assert.match(SRC.url, /^https:\/\/raw\.githubusercontent\.com\/tc-404\/kakake\/main\/src\/web\/content\/announcement-fallback\.md$/);
});

test('竞速：拿到正文就返回该源', async () => {
  const hit = await raceAnnouncementSources(2_000, delayed(20, 'GitHub 正文'));
  assert.equal(hit?.id, SRC.id);
  assert.equal(hit?.markdown, 'GitHub 正文');
});

test('竞速：源失败 → null（前端改走本地备用）', async () => {
  const hit = await raceAnnouncementSources(2_000, failing());
  assert.equal(hit, null);
});

test('竞速：窗口内没返回 → null，且仍在跑的请求被中断', async () => {
  let aborted = 0;
  const countingNever: AnnouncementFetcher = (_url, signal) => new Promise<string>((_r, reject) => {
    signal.addEventListener('abort', () => {
      aborted += 1;
      reject(new Error('aborted'));
    });
  });
  const hit = await raceAnnouncementSources(80, countingNever);
  assert.equal(hit, null);
  assert.equal(aborted, ANNOUNCEMENT_SOURCES.length, '超时应掐掉全部在跑的请求');
});

test('探测：源成功 → 正文收回', async () => {
  const { hits, errors } = await probeAnnouncementSources(2_000, delayed(10, 'GitHub 正文'));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, SRC.id);
  assert.equal(hits[0].markdown, 'GitHub 正文');
  assert.deepEqual(errors, []);
});

test('探测：源失败 → hits 为空，错误带上来源 id', async () => {
  const { hits, errors } = await probeAnnouncementSources(2_000, failing());
  assert.deepEqual(hits, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], new RegExp(`^${SRC.id}: `));
});

test('永不返回的源不会把探测永久挂住（超时中断兜底还在）', async () => {
  // AbortSignal.timeout 用的是 unref 定时器，自己不撑事件循环——这对生产是好事
  // （后台探测不会拖着 kakake 进程不退出），但测试里循环会先空掉，得手动撑一下。
  const keepAlive = setTimeout(() => {}, 500);
  try {
    const { hits, errors } = await probeAnnouncementSources(80, never());
    assert.deepEqual(hits, []);
    assert.equal(errors.length, ANNOUNCEMENT_SOURCES.length);
  } finally {
    clearTimeout(keepAlive);
  }
});
