import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyTreeIncremental, ensureDownloaded, pruneOrphans, readDevTopLevel } from '../scripts/android-fs-utils.mjs';

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kakake-fs-'));
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

test('增量复制：首次全量复制，filter 规则生效', () => {
  const t = tmp();
  try {
    const src = path.join(t.root, 'src');
    const dest = path.join(t.root, 'dest');
    write(path.join(src, 'a.js'), 'aaa');
    write(path.join(src, 'b.md'), 'bbb');
    write(path.join(src, 'sub', 'c.map'), 'ccc');
    write(path.join(src, 'sub', 'types.d.ts'), 'ddd');
    write(path.join(src, 'sub', 'e.json'), 'eee');

    const r = copyTreeIncremental(src, dest, {
      filter: (s) => !/\.(md|map|d\.ts)$/.test(s),
    });

    assert.equal(r.copied, 2, '只复制未被 filter 排除的文件');
    assert.equal(fs.readFileSync(path.join(dest, 'a.js'), 'utf8'), 'aaa');
    assert.equal(fs.readFileSync(path.join(dest, 'sub', 'e.json'), 'utf8'), 'eee');
    assert.equal(fs.existsSync(path.join(dest, 'b.md')), false, 'filter 排除的文件不应出现');
    assert.equal(fs.existsSync(path.join(dest, 'sub', 'c.map')), false);
    assert.equal(fs.existsSync(path.join(dest, 'sub', 'types.d.ts')), false);
  } finally {
    t.cleanup();
  }
});

test('增量复制：内容未变时二次复制全部跳过', () => {
  const t = tmp();
  try {
    const src = path.join(t.root, 'src');
    const dest = path.join(t.root, 'dest');
    for (let i = 0; i < 100; i++) write(path.join(src, 'pkg', `f${i}.js`), `content-${i}`);

    const first = copyTreeIncremental(src, dest);
    assert.equal(first.copied, 100);

    const second = copyTreeIncremental(src, dest);
    assert.equal(second.copied, 0, '未变文件必须跳过，否则增量失效');
    assert.equal(second.skipped, 100);
  } finally {
    t.cleanup();
  }
});

test('增量复制：源 size 变化必重新复制，且内容同步', () => {
  const t = tmp();
  try {
    const src = path.join(t.root, 'src');
    const dest = path.join(t.root, 'dest');
    const f = path.join(src, 'f.js');
    write(f, 'short');
    copyTreeIncremental(src, dest);

    write(f, 'a much longer content');
    const r = copyTreeIncremental(src, dest);

    assert.equal(r.copied, 1, 'size 变化必须重新复制');
    assert.equal(fs.readFileSync(path.join(dest, 'f.js'), 'utf8'), 'a much longer content');
  } finally {
    t.cleanup();
  }
});

test('增量复制：size 不变但 mtime 变化必重新复制', () => {
  const t = tmp();
  try {
    const src = path.join(t.root, 'src');
    const dest = path.join(t.root, 'dest');
    const f = path.join(src, 'f.js');
    write(f, 'same-size-v1');
    copyTreeIncremental(src, dest);

    write(f, 'same-size-v2');
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(f, future, future);
    const r = copyTreeIncremental(src, dest);

    assert.equal(r.copied, 1, 'mtime 变化必须重新复制，即使 size 相同');
    assert.equal(fs.readFileSync(path.join(dest, 'f.js'), 'utf8'), 'same-size-v2');
  } finally {
    t.cleanup();
  }
});

test('增量复制：新增文件与丢失目标文件都能自愈', () => {
  const t = tmp();
  try {
    const src = path.join(t.root, 'src');
    const dest = path.join(t.root, 'dest');
    write(path.join(src, 'a.js'), 'a');
    write(path.join(src, 'b.js'), 'b');
    copyTreeIncremental(src, dest);

    fs.unlinkSync(path.join(dest, 'b.js'));
    write(path.join(src, 'c.js'), 'c');
    const r = copyTreeIncremental(src, dest);

    assert.equal(r.copied, 2, '目标缺失 + 源新增，各复制一次');
    assert.equal(fs.readFileSync(path.join(dest, 'b.js'), 'utf8'), 'b');
    assert.equal(fs.readFileSync(path.join(dest, 'c.js'), 'utf8'), 'c');
  } finally {
    t.cleanup();
  }
});

test('dev 包识别：lockfile 必须把 electron 及其传递依赖标记为 dev', () => {
  const lockPath = path.join(process.cwd(), 'package-lock.json');
  const dev = readDevTopLevel(lockPath);

  assert.ok(dev.has('electron'), 'electron 必须被识别为 dev 包');
  assert.ok(dev.has('electron-winstaller'), 'electron-builder 的传递依赖也必须被识别');
  assert.ok(dev.has('electron-builder'), 'electron-builder 本身必须被识别');
  assert.ok(dev.has('esbuild'), 'esbuild 必须被识别为 dev 包');
  assert.equal(dev.has('express'), false, '生产依赖不能被误判为 dev');
  assert.equal(dev.has('rxjs'), false, '生产依赖不能被误判为 dev');
  assert.equal(dev.has('@nestjs/core'), false, 'scope 包路径解析必须正确');

  // 生产依赖显式声明优先：即使 lockfile 交叉标记也不能误杀
  const withProd = readDevTopLevel(lockPath, { '@nestjs/core': '^10.0.0' });
  assert.equal(withProd.has('@nestjs/core'), false);

  // scope 目录级判定：@electron-internal 全是 dev，顶层目录必须被识别
  assert.ok(dev.has('@electron-internal'), '@electron-internal scope 必须整体排除');
  assert.equal(dev.has('@nestjs'), false, '生产 scope 不能被误判');
});

test('孤儿清理：只删源码侧已不存在的顶层包，保留项内容不变', () => {
  const t = tmp();
  try {
    const dest = path.join(t.root, 'node_modules');
    write(path.join(dest, 'kept-a', 'f.js'), 'keep-a');
    write(path.join(dest, 'kept-b', 'f.js'), 'keep-b');
    write(path.join(dest, 'stale', 'f.js'), 'stale');

    const removed = pruneOrphans(dest, ['kept-a', 'kept-b']);

    assert.deepEqual(removed, ['stale']);
    assert.equal(fs.existsSync(path.join(dest, 'stale')), false);
    assert.equal(fs.readFileSync(path.join(dest, 'kept-a', 'f.js'), 'utf8'), 'keep-a');
    assert.equal(fs.readFileSync(path.join(dest, 'kept-b', 'f.js'), 'utf8'), 'keep-b');
  } finally {
    t.cleanup();
  }
});

test('下载兜底：本地缓存有效时不发起网络请求', () => {
  const t = tmp();
  try {
    const dest = path.join(t.root, 'resvg.tgz');
    write(dest, 'x'.repeat(2000));
    let calls = 0;
    const result = ensureDownloaded({
      url: 'https://example.invalid/x.tgz',
      dest,
      spawn: () => { calls++; return { status: 0 }; },
    });
    assert.equal(result, 'cache');
    assert.equal(calls, 0, '缓存命中绝不能下载');
  } finally {
    t.cleanup();
  }
});

test('下载兜底：默认请求失败后改用直连重试', () => {
  const t = tmp();
  try {
    const dest = path.join(t.root, 'resvg.tgz');
    const calls = [];
    const result = ensureDownloaded({
      url: 'https://example.invalid/x.tgz',
      dest,
      spawn: (_cmd, args) => {
        calls.push(args);
        const ok = calls.length > 1;
        if (ok) write(dest, 'x'.repeat(2000));
        return { status: ok ? 0 : 7 };
      },
    });
    assert.equal(result, 'downloaded');
    assert.equal(calls.length, 2, '必须重试一次');
    assert.equal(calls[0].includes('--noproxy'), false, '第一次走系统代理配置');
    assert.ok(calls[1].includes('--noproxy'), '第二次必须绕过坏代理');
    assert.ok(calls[1].includes('*'));
  } finally {
    t.cleanup();
  }
});

test('下载兜底：第一次成功就不重试', () => {
  const t = tmp();
  try {
    const dest = path.join(t.root, 'resvg.tgz');
    let calls = 0;
    const result = ensureDownloaded({
      url: 'https://example.invalid/x.tgz',
      dest,
      spawn: () => { calls++; write(dest, 'x'.repeat(2000)); return { status: 0 }; },
    });
    assert.equal(result, 'downloaded');
    assert.equal(calls, 1);
  } finally {
    t.cleanup();
  }
});

test('下载兜底：两种方式都失败必须抛错，不静默吞掉', () => {
  const t = tmp();
  try {
    const dest = path.join(t.root, 'resvg.tgz');
    let calls = 0;
    assert.throws(
      () => ensureDownloaded({
        url: 'https://example.invalid/x.tgz',
        dest,
        spawn: () => { calls++; return { status: 7 }; },
      }),
      /下载失败/,
    );
    assert.equal(calls, 2, '两种路径都要试过才报错');
  } finally {
    t.cleanup();
  }
});
