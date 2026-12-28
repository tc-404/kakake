/**
 * 自定义镜像源：规范化、持久化、去重、上限、内置源隔离、以及更新中心合并视图。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CustomMirrorsService,
  MAX_CUSTOM_MIRRORS,
  MAX_CUSTOM_LABEL_LEN,
  customMirrorUrl,
  normalizeCustomMirrorPrefix,
} from '../src/admin/custom-mirrors.service.js';

const RELEASES_API = 'https://api.github.com/repos/tc-404/kakake/releases?per_page=100';
const RESERVED = ['https://gh-proxy.com/', 'https://gh.catmak.name/'];

function tempStore(): { dir: string; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-mirrors-'));
  const file = path.join(dir, 'custom-mirrors.json');
  return {
    dir,
    file,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('normalizeCustomMirrorPrefix：规范化尾斜杠并保留路径', () => {
  assert.equal(normalizeCustomMirrorPrefix('https://gh.example.com'), 'https://gh.example.com/');
  assert.equal(normalizeCustomMirrorPrefix('https://gh.example.com/proxy///'), 'https://gh.example.com/proxy/');
  assert.equal(normalizeCustomMirrorPrefix('http://127.0.0.1:8080/prefix'), 'http://127.0.0.1:8080/prefix/');
});

test('normalizeCustomMirrorPrefix：拒绝非 http(s)、官方源、查询串和注入字符', () => {
  for (const bad of [
    '',
    '   ',
    'ftp://gh.example.com/',
    'javascript:alert(1)',
    'https://api.github.com/',
    'https://github.com/',
    'https://gh.example.com/?a=1',
    'https://gh.example.com/#frag',
    'https://gh.example.com/"onclick="x',
  ]) {
    assert.throws(() => normalizeCustomMirrorPrefix(bad), `应拒绝: ${bad}`);
  }
});

test('customMirrorUrl：与内置代理一致的前缀 + 官方 API 拼接', () => {
  assert.equal(
    customMirrorUrl('https://gh.example.com/', RELEASES_API),
    `https://gh.example.com/${RELEASES_API}`,
  );
});

test('CustomMirrorsService：只给链接时自动生成显示名称', () => {
  const s = tempStore();
  try {
    const svc = new CustomMirrorsService(s.file, RESERVED);
    const a = svc.add('https://gh.example.com');
    assert.equal(a.label, 'gh.example.com');
    const b = svc.add('https://example.com/proxy/');
    assert.equal(b.label, 'example.com/proxy');
  } finally {
    s.cleanup();
  }
});

test('CustomMirrorsService：新增、落盘、重启后可读回', () => {
  const s = tempStore();
  try {
    const svc = new CustomMirrorsService(s.file, RESERVED);
    const created = svc.add('https://gh.example.com', '我的节点');
    assert.match(created.id, /^custom_/);
    assert.equal(created.label, '我的节点');
    assert.equal(created.prefix, 'https://gh.example.com/');
    assert.ok(created.createdAt);

    const reloaded = new CustomMirrorsService(s.file, RESERVED);
    assert.deepEqual(reloaded.list(), [created]);
  } finally {
    s.cleanup();
  }
});

test('CustomMirrorsService：拒绝与内置前缀重复，以及自身重复', () => {
  const s = tempStore();
  try {
    const svc = new CustomMirrorsService(s.file, RESERVED);
    assert.throws(() => svc.add('https://gh-proxy.com/'));
    svc.add('https://a.example.com');
    assert.throws(() => svc.add('https://a.example.com///'));
    assert.equal(svc.list().length, 1);
  } finally {
    s.cleanup();
  }
});

test('CustomMirrorsService：数量上限与名称长度限制', () => {
  assert.equal(MAX_CUSTOM_MIRRORS, 20);
  const s = tempStore();
  try {
    const svc = new CustomMirrorsService(s.file, RESERVED);
    for (let i = 0; i < MAX_CUSTOM_MIRRORS; i += 1) {
      svc.add(`https://m${i}.example.com`);
    }
    assert.equal(svc.list().length, MAX_CUSTOM_MIRRORS);
    assert.throws(() => svc.add('https://overflow.example.com'));
    assert.throws(() => svc.add('https://long.example.com', 'x'.repeat(MAX_CUSTOM_LABEL_LEN + 1)));

    const first = svc.list()[0];
    assert.equal(svc.remove(first.id), true);
    assert.equal(svc.remove(first.id), false);
    svc.add('https://overflow.example.com');
    assert.equal(svc.list().length, MAX_CUSTOM_MIRRORS);
  } finally {
    s.cleanup();
  }
});
