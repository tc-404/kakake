/**
 * 下载型自定义镜像：不代理 api.github.com，但能代理 github.com 的发布页/下载包。
 * 更新中心的测速必须探下载通道，不能拿 API 地址的 403 误判为「镜像不可用」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/storage/atomic-file.js';
import {
  buildCustomMirrorDef,
  probeMirror,
  type MirrorDef,
} from '../src/admin/update-check.service.js';

type Resp = { ok: boolean; status: number; text: () => Promise<string> };

function stubFetch(handler: (url: string, init?: RequestInit) => Resp): typeof fetch {
  return ((input: string | URL | { url: string }, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(handler(url, init)) as unknown as ReturnType<typeof fetch>;
  }) as typeof fetch;
}

test('buildCustomMirrorDef：探测地址走下载通道，版本列表仍走内置 API 源', () => {
  const def = buildCustomMirrorDef({
    id: 'custom_test',
    label: 'sina.dev',
    prefix: 'https://sina.dev/',
    createdAt: '2026-12-28T13:36:53.161Z',
  });
  assert.equal(def.kind, 'gh-api');
  assert.equal(def.url, `https://sina.dev/https://api.github.com/repos/tc-404/kakake/releases?per_page=100`);
  assert.equal(def.probeUrl, `https://sina.dev/https://github.com/tc-404/kakake/releases/latest`);
  assert.equal(def.probeMethod, 'HEAD');
});

test('probeMirror：下载型镜像 API 403 但下载通道 200 → 判为可达，不产出版本', async () => {
  const def: MirrorDef = buildCustomMirrorDef({
    id: 'custom_test',
    label: 'sina.dev',
    prefix: 'https://sina.dev/',
    createdAt: '2026-12-28T13:36:53.161Z',
  });
  const f = stubFetch((url) => {
    if (url.includes('api.github.com')) return { ok: false, status: 403, text: () => Promise.resolve('') };
    return { ok: true, status: 200, text: () => Promise.resolve('') };
  });
  const r = await probeMirror(def, f);
  assert.equal(r.reachable, true);
  assert.equal(r.version, '');
  assert.deepEqual(r.versions, []);
  assert.ok(r.latencyMs !== null && r.latencyMs >= 0);
  assert.match(r.error, /版本列表由内置/);
});

test('probeMirror：下载通道不可达 → 判为不可达', async () => {
  const def = buildCustomMirrorDef({
    id: 'custom_test',
    label: 'sina.dev',
    prefix: 'https://sina.dev/',
    createdAt: '2026-12-28T13:36:53.161Z',
  });
  const f = stubFetch(() => ({ ok: false, status: 502, text: () => Promise.resolve('') }));
  const r = await probeMirror(def, f);
  assert.equal(r.reachable, false);
  assert.equal(r.error, 'HTTP 502');
});
