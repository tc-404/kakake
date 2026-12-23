/**
 * 插件市场安装链路加固回归：
 * 1) 下载空闲超时（有字节就续期，断流才超时）——不再拿全局 API 超时当总时长；
 * 2) 慢速但持续的下载不会被总时长掐断；
 * 3) `.sig` 返回 200 的 HTML 错误页按「无签名」跳过，真签名结构验不过仍拒绝；
 * 4) zip 预检声明体积超限时在解压前就拒绝，并上报条目进度；
 * 5) 移动目录支持取消信号、走异步路径；
 * 6) plugin_cleanup 挂死时硬超时放行，抛错原样上抛。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import AdmZip from 'adm-zip';
import { PATHS } from '../src/paths.js';
import { pluginStoreService, StoreFetchError } from '../src/plugin/plugin-store.service.js';
import { extractArchive, ArchiveCancelledError } from '../src/plugin/archive.js';
import { moveDirectorySafe } from '../src/plugin/plugin-dir-ops.js';
import { awaitPluginCleanup } from '../src/plugin/plugin-manager-shared.js';

const priv = pluginStoreService as unknown as {
  getResourceById: (id: number) => Promise<unknown>;
};

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

function closeServer(server: http.Server): Promise<void> {
  (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

function fakeResource(url: string) {
  return {
    allow_download: true,
    allow_list: 1,
    allow_detail: 1,
    allow_cover_preview: 1,
    download_block_reason: '',
    origin: 'custom',
    sha256: '',
    links: { download: url, cover: '' },
  };
}

async function withTempData<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-store-hardening-'));
  const paths = PATHS as unknown as Record<string, string>;
  const prevData = paths.data!;
  paths.data = path.join(root, 'data');
  fs.mkdirSync(paths.data, { recursive: true });
  try {
    return await fn(root);
  } finally {
    paths.data = prevData;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function withIdleEnv<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.KAKAKE_STORE_DOWNLOAD_IDLE_MS;
  process.env.KAKAKE_STORE_DOWNLOAD_IDLE_MS = String(ms);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.KAKAKE_STORE_DOWNLOAD_IDLE_MS;
    else process.env.KAKAKE_STORE_DOWNLOAD_IDLE_MS = prev;
  }
}

function makeBody(total: number): Buffer {
  const buf = Buffer.alloc(total);
  for (let i = 0; i < total; i += 1) buf[i] = (i * 17 + 3) % 251;
  return buf;
}

test('下载空闲超时：收到部分字节后断流，按超时失败且不误标为取消', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': String(256 * 1024) });
    res.write(Buffer.alloc(1024));
    // 之后保持连接不再写：模拟镜像/网络断流
  });
  const port = await listen(server);
  const originalGet = priv.getResourceById;
  priv.getResourceById = async () => fakeResource(`http://127.0.0.1:${port}/stall.zip`);
  try {
    await withTempData(async () => withIdleEnv(120, async () => {
      const t0 = Date.now();
      await assert.rejects(
        () => pluginStoreService.downloadToTemp(9001, undefined, 't-idle'),
        (e: unknown) => e instanceof StoreFetchError && e.code === 'timeout',
      );
      assert.ok(Date.now() - t0 < 4000, '空闲超时应在断流后较快触发');
      // 空闲超时只掐本次下载的子控制器，不能把安装级信号变成 aborted（否则后续被误判取消）
      assert.notEqual(pluginStoreService.getInstallProgress('t-idle')?.cancelled, true);
    }));
  } finally {
    priv.getResourceById = originalGet;
    pluginStoreService.clearInstallProgress('t-idle');
    pluginStoreService.clearInstallAbort('t-idle');
    await closeServer(server);
  }
});

test('慢速但持续有字节：总时长远超空闲阈值也能下载完成', async () => {
  const body = makeBody(20 * 1024);
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('.sig')) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': String(body.length) });
    let sent = 0;
    const timer = setInterval(() => {
      const chunk = body.subarray(sent, sent + 1024);
      res.write(chunk);
      sent += chunk.length;
      if (sent >= body.length) {
        clearInterval(timer);
        res.end();
      }
    }, 25);
    res.on('close', () => clearInterval(timer));
  });
  const port = await listen(server);
  const originalGet = priv.getResourceById;
  priv.getResourceById = async () => fakeResource(`http://127.0.0.1:${port}/slow.zip`);
  try {
    await withTempData(async () => withIdleEnv(150, async () => {
      // 20 块 × 25ms ≈ 500ms，远超 150ms 的空闲阈值：靠逐块续期完成
      const { zipPath } = await pluginStoreService.downloadToTemp(9002, undefined, 't-slow-ok');
      assert.equal(fs.statSync(zipPath).size, body.length);
      const p = pluginStoreService.getInstallProgress('t-slow-ok');
      assert.equal(p?.downloaded, body.length);
      fs.unlinkSync(zipPath);
    }));
  } finally {
    priv.getResourceById = originalGet;
    pluginStoreService.clearInstallProgress('t-slow-ok');
    pluginStoreService.clearInstallAbort('t-slow-ok');
    await closeServer(server);
  }
});

test('验签容错：.sig 回 200 HTML 错误页按无签名跳过；真签名结构验不过仍拒绝', async () => {
  const body = makeBody(4096);
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (url.endsWith('.sig')) {
      if (url.includes('/ok.zip.sig')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body>404 Not Found</body></html>');
        return;
      }
      if (url.includes('/empty.zip.sig')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      if (url.includes('/bad.zip.sig')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keyId: 'kakake-2026', signature: 'AAAA' }));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': String(body.length) });
    res.end(body);
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const originalGet = priv.getResourceById;
  priv.getResourceById = async (id: number) => fakeResource(id === 9101
    ? `${base}/ok.zip`
    : id === 9102
      ? `${base}/bad.zip`
      : `${base}/empty.zip`);
  try {
    await withTempData(async () => {
      const ok = await pluginStoreService.downloadToTemp(9101);
      assert.ok(fs.existsSync(ok.zipPath));
      fs.unlinkSync(ok.zipPath);

      const empty = await pluginStoreService.downloadToTemp(9103);
      assert.ok(fs.existsSync(empty.zipPath));
      fs.unlinkSync(empty.zipPath);

      await assert.rejects(
        () => pluginStoreService.downloadToTemp(9102),
        /签名验证失败/,
      );
    });
  } finally {
    priv.getResourceById = originalGet;
    await closeServer(server);
  }
});

test('zip 预检：声明解压体积超限在解压前拒绝；进度回调报告条目数', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-zip-preflight-'));
  try {
    const zipPath = path.join(tmp, 'pkg.zip');
    const zip = new AdmZip();
    zip.addFile('pkg/a.bin', Buffer.alloc(2048, 1));
    zip.addFile('pkg/b.bin', Buffer.alloc(2048, 2));
    zip.writeZip(zipPath);

    const blocked = path.join(tmp, 'blocked');
    await assert.rejects(
      () => extractArchive(zipPath, blocked, undefined, { maxTotalBytes: 1024 }),
      /压缩包解压体积超限/,
    );
    // 预检发生在写盘之前：目标目录里不应出现任何已解出的文件
    assert.deepEqual(fs.readdirSync(blocked), []);

    const out = path.join(tmp, 'out');
    const progress: Array<[number, number]> = [];
    await extractArchive(zipPath, out, undefined, {
      onProgress: (done, count) => progress.push([done, count]),
    });
    assert.ok(progress.length >= 3, '应包含起始与逐条目进度');
    assert.equal(progress[0]![0], 0);
    const last = progress[progress.length - 1]!;
    assert.equal(last[0], last[1]);
    assert.equal(last[1], 2);
    assert.ok(fs.existsSync(path.join(out, 'pkg', 'a.bin')));

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => extractArchive(zipPath, path.join(tmp, 'cancelled'), ac.signal),
      (e: unknown) => e instanceof ArchiveCancelledError,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('moveDirectorySafe：取消信号在动手前生效；正常移动走异步路径', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-move-dir-'));
  const logger = { warn: () => {} };
  try {
    const src = path.join(tmp, 'src');
    const dst = path.join(tmp, 'dst');
    fs.mkdirSync(path.join(src, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(src, 'nested', 'index.mjs'), 'export function plugin_init() {}');

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => moveDirectorySafe(src, dst, { overwrite: true, logger, signal: ac.signal }),
      (e: unknown) => e instanceof ArchiveCancelledError,
    );
    assert.equal(fs.existsSync(dst), false);
    assert.equal(fs.existsSync(path.join(src, 'nested', 'index.mjs')), true);

    let moved = 0;
    await moveDirectorySafe(src, dst, {
      overwrite: true,
      logger,
      onProgress: () => { moved += 1; },
    });
    assert.equal(fs.existsSync(path.join(dst, 'nested', 'index.mjs')), true);
    assert.equal(fs.existsSync(src), false);
    assert.equal(typeof moved, 'number');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('awaitPluginCleanup：plugin_cleanup 挂死到点放行，抛错原样上抛', async () => {
  const hung = new Promise<void>(() => {});
  const t0 = Date.now();
  const timeoutResult = await awaitPluginCleanup(hung, 40);
  assert.equal(timeoutResult.timedOut, true);
  assert.ok(Date.now() - t0 < 1500);

  const ok = await awaitPluginCleanup(Promise.resolve(), 1000);
  assert.equal(ok.timedOut, false);

  await assert.rejects(
    () => awaitPluginCleanup(new Promise((_, reject) => reject(new Error('cleanup boom'))), 1000),
    /cleanup boom/,
  );
});
