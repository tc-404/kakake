/**
 * 多线程下载：线程数可配置（2–16，默认 4），分段边界确定性覆盖文件且不超字节数。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/storage/atomic-file.js';
import {
  DEFAULT_DOWNLOAD_THREADS,
  MAX_DOWNLOAD_THREADS,
  MIN_DOWNLOAD_THREADS,
  rangeSegments,
  sanitizeDownloadConfig,
} from '../src/plugin/plugin-store.service.js';

test('sanitizeDownloadConfig：默认线程数与边界钳制', () => {
  assert.equal(sanitizeDownloadConfig({}).threads, DEFAULT_DOWNLOAD_THREADS);
  assert.equal(DEFAULT_DOWNLOAD_THREADS, 4);
  assert.equal(sanitizeDownloadConfig({ threads: 8 }).threads, 8);
  assert.equal(sanitizeDownloadConfig({ threads: 1 }).threads, MIN_DOWNLOAD_THREADS);
  assert.equal(sanitizeDownloadConfig({ threads: 99 }).threads, MAX_DOWNLOAD_THREADS);
  assert.equal(sanitizeDownloadConfig({ threads: Number.NaN }).threads, DEFAULT_DOWNLOAD_THREADS);
  assert.equal(sanitizeDownloadConfig({ threads: 6.7 }).threads, 7);
});

test('rangeSegments：分段连续覆盖整个文件且无重叠', () => {
  const segs = rangeSegments(1000, 4);
  assert.equal(segs.length, 4);
  let cursor = 0;
  for (const s of segs) {
    assert.equal(s.start, cursor);
    assert.ok(s.end >= s.start);
    cursor = s.end + 1;
  }
  assert.equal(cursor, 1000);
});

test('rangeSegments：线程数不超过文件字节数，小文件不产生空段', () => {
  const segs = rangeSegments(3, 16);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs, [
    { start: 0, end: 0 },
    { start: 1, end: 1 },
    { start: 2, end: 2 },
  ]);
});
