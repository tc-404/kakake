/**
 * 插件市场下载通道回归：
 * 1) 代理通道的 AbortSignal 必须能掐断 CONNECT 挂起与已中止的发起；
 * 2) fetchTextWithProxy 透传 signal，回退裸 fetch 时不套总时长超时；
 * 3) 切换镜像前缀时列表缓存立即刷新，不白等 60 秒 TTL。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { proxyFetch, fetchTextWithProxy } from '../src/tools/media/http-proxy.js';
import {
  pluginStoreService, StoreFetchError, Sha256MismatchError, StoreInstallCancelledError,
} from '../src/plugin/plugin-store.service.js';
import { PATHS } from '../src/paths.js';

function withProxyEnv<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const prevX = process.env.X_PROXY_URL;
  const prevH = process.env.HTTPS_PROXY;
  const prevh = process.env.https_proxy;
  process.env.X_PROXY_URL = url;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  return fn().finally(() => {
    if (prevX === undefined) delete process.env.X_PROXY_URL; else process.env.X_PROXY_URL = prevX;
    if (prevH === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevH;
    if (prevh === undefined) delete process.env.https_proxy; else process.env.https_proxy = prevh;
  });
}

function startHangingConnectServer(): Promise<{ server: net.Server; port: number; sockets: Set<net.Socket>; connects: number }> {
  const sockets = new Set<net.Socket>();
  const state = { connects: 0 };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', () => { state.connects += 1; });
    // 故意不回 CONNECT 200，模拟代理挂死
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as net.AddressInfo).port, sockets, ...state });
    });
  });
}

function closeNet(server: net.Server, sockets: Set<net.Socket>): Promise<void> {
  for (const s of sockets) s.destroy();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('proxyFetch：CONNECT 挂起时 AbortSignal 立即取消并销毁连接', async () => {
  const { server, port, sockets } = await startHangingConnectServer();
  await withProxyEnv(`http://127.0.0.1:${port}`, async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const t0 = Date.now();
    await assert.rejects(
      () => proxyFetch('https://raw.githubusercontent.com/a/b/main/index.json', {
        timeoutMs: 5000,
        signal: ac.signal,
      }),
    );
    assert.ok(Date.now() - t0 < 1000, '应被 signal 及时掐断，而不是等 5 秒超时');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.size, 0, '代理侧挂起的 socket 应被销毁');
  }).finally(() => closeNet(server, sockets));
});

test('proxyFetch：已中止的 signal 不再发起代理 CONNECT', async () => {
  const { server, port, sockets } = await startHangingConnectServer();
  await withProxyEnv(`http://127.0.0.1:${port}`, async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => proxyFetch('https://api.github.com/repos/a/b', { timeoutMs: 5000, signal: ac.signal }),
      (e: unknown) => (e as { name?: string })?.name === 'AbortError',
    );
    assert.equal(sockets.size, 0, 'signal 已中止时不应建立代理连接');
  }).finally(() => closeNet(server, sockets));
});

test('fetchTextWithProxy：提供 signal 时回退裸 fetch 遵循该 signal 而非总时长超时', async () => {
  await withProxyEnv('off', async () => {
    const ac = new AbortController();
    ac.abort();
    const t0 = Date.now();
    await assert.rejects(
      () => fetchTextWithProxy('https://raw.githubusercontent.com/a/b/main/index.json', {}, 30000, { signal: ac.signal }),
      (e: unknown) => (e as { name?: string })?.name === 'AbortError',
    );
    assert.ok(Date.now() - t0 < 1000, '应以调用方已中止的 signal 立即失败，而不是等 30 秒');
  });
});

test('fetchList：切换镜像前缀时立即重新抓取，不沿用旧镜像缓存', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-store-mirror-'));
  const paths = PATHS as unknown as Record<string, string>;
  const prevState = paths.pluginStoreState!;
  const prevCache = paths.pluginStoreCache!;
  paths.pluginStoreState = path.join(tmp, 'plugin-store.json');
  paths.pluginStoreCache = path.join(tmp, 'plugin-store-cache.json');

  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ format: 'kakake-plugins-v1', plugins: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;

  const priv = pluginStoreService as unknown as {
    listCache: { custom: unknown };
    inflight: { custom: unknown };
    getCustomIndexUrl: () => string;
  };
  const prevCustom = priv.getCustomIndexUrl();
  try {
    pluginStoreService.setCustomIndexUrl(`http://127.0.0.1:${port}/index.json`);
    priv.listCache.custom = null;
    priv.inflight.custom = null;

    await pluginStoreService.fetchList(false, 'custom', '');
    assert.equal(hits, 1);
    await pluginStoreService.fetchList(false, 'custom', '');
    assert.equal(hits, 1, '同镜像应命中 TTL 缓存');
    await pluginStoreService.fetchList(false, 'custom', 'https://gh-proxy.com/');
    assert.equal(hits, 2, '镜像前缀变化应立刻刷新，而不是等 60 秒 TTL');
  } finally {
    priv.listCache.custom = null;
    priv.inflight.custom = null;
    if (prevCustom) pluginStoreService.setCustomIndexUrl(prevCustom);
    paths.pluginStoreState = prevState;
    paths.pluginStoreCache = prevCache;
    fs.rmSync(tmp, { recursive: true, force: true });
    (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function githubResource(url: string, sha256 = '') {
  return {
    allow_download: true,
    allow_list: 1,
    allow_detail: 1,
    allow_cover_preview: 1,
    download_block_reason: '',
    origin: 'github',
    sha256,
    links: { download: url, cover: '' },
  };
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

/**
 * 起一个本地 CONNECT 代理 + 本地 HTTPS 目标，URL 仍用官方 GitHub 域名以命中
 * isGithubOfficialUrl → fetchTextWithProxy 的代理分支，全程不碰外网。
 */
async function withLocalProxyAndHttps<T>(
  handler: http.RequestListener,
  fn: (ctx: { connects: string[] }) => Promise<T>,
): Promise<T> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-proxy-e2e-'));
  const keyPath = path.join(tmp, 'key.pem');
  const certPath = path.join(tmp, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });

  const paths = PATHS as unknown as Record<string, string>;
  const prevData = paths.data!;
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  paths.data = path.join(tmp, 'data');
  fs.mkdirSync(paths.data, { recursive: true });
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

  const connects: string[] = [];
  const sockets = new Set<net.Socket>();
  const httpsServer = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, handler);
  const httpsPort = await new Promise<number>((resolve) => {
    httpsServer.listen(0, '127.0.0.1', () => resolve((httpsServer.address() as { port: number }).port));
  });
  const proxyServer = net.createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    client.once('data', (head) => {
      const first = (head.toString().split('\r\n')[0] || '').trim();
      if (!first.startsWith('CONNECT ')) { client.destroy(); return; }
      connects.push(first);
      const upstream = net.connect(httpsPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.once('close', () => sockets.delete(upstream));
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
  });
  const proxyPort = await new Promise<number>((resolve) => {
    proxyServer.listen(0, '127.0.0.1', () => resolve((proxyServer.address() as net.AddressInfo).port));
  });

  try {
    return await withProxyEnv(`http://127.0.0.1:${proxyPort}`, () => fn({ connects }));
  } finally {
    for (const s of sockets) s.destroy();
    httpsServer.closeAllConnections?.();
    await new Promise<void>((r) => proxyServer.close(() => r()));
    await new Promise<void>((r) => httpsServer.close(() => r()));
    paths.data = prevData;
    if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const priv = pluginStoreService as unknown as {
  getResourceById: (id: number) => Promise<unknown>;
};

test('代理通道下载：真实走 CONNECT 隧道，sha256 安全校验照常执行', async () => {
  const body = Buffer.from('kakake-proxy-download-body-0123456789');
  const sha256 = (await import('node:crypto')).createHash('sha256').update(body).digest('hex');
  const handler: http.RequestListener = (req, res) => {
    if (req.url?.endsWith('.sig')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-length': String(body.length) });
    res.end(body);
  };
  await withLocalProxyAndHttps(handler, async ({ connects }) => {
    const originalGet = priv.getResourceById;
    try {
      priv.getResourceById = async (id: number) => githubResource(
        'https://raw.githubusercontent.com/tc-404/demo/main/ok.zip',
        id === 9202 ? '0'.repeat(64) : sha256,
      );
      const ok = await pluginStoreService.downloadToTemp(9201, '', 't-proxy-ok');
      assert.equal(fs.readFileSync(ok.zipPath).toString(), body.toString());
      fs.unlinkSync(ok.zipPath);
      assert.ok(
        connects.some((c) => c.startsWith('CONNECT raw.githubusercontent.com:443')),
        '应通过本机代理 CONNECT 官方域名',
      );

      await assert.rejects(
        () => pluginStoreService.downloadToTemp(9202, '', 't-proxy-sha'),
        (e: unknown) => e instanceof Sha256MismatchError && e.code === 'sha256_mismatch',
      );
    } finally {
      priv.getResourceById = originalGet;
      pluginStoreService.clearInstallProgress('t-proxy-ok');
      pluginStoreService.clearInstallAbort('t-proxy-ok');
      pluginStoreService.clearInstallProgress('t-proxy-sha');
      pluginStoreService.clearInstallAbort('t-proxy-sha');
    }
  });
});

test('代理通道空闲超时：断流按 timeout 失败且不误标为取消', async () => {
  const handler: http.RequestListener = (_req, res) => {
    res.writeHead(200, { 'content-length': '262144' });
    res.write(Buffer.alloc(1024));
  };
  await withLocalProxyAndHttps(handler, async () => {
    const originalGet = priv.getResourceById;
    priv.getResourceById = async () => githubResource('https://raw.githubusercontent.com/tc-404/demo/main/stall.zip');
    try {
      await withIdleEnv(150, async () => {
        const t0 = Date.now();
        await assert.rejects(
          () => pluginStoreService.downloadToTemp(9203, '', 't-proxy-idle'),
          (e: unknown) => e instanceof StoreFetchError && e.code === 'timeout',
        );
        assert.ok(Date.now() - t0 < 4000, '代理通道空闲超时应及时触发');
        assert.notEqual(pluginStoreService.getInstallProgress('t-proxy-idle')?.cancelled, true);
      });
    } finally {
      priv.getResourceById = originalGet;
      pluginStoreService.clearInstallProgress('t-proxy-idle');
      pluginStoreService.clearInstallAbort('t-proxy-idle');
    }
  });
});

test('代理通道用户取消：cancelInstall 掐断代理读包', async () => {
  const handler: http.RequestListener = (_req, res) => {
    res.writeHead(200, { 'content-length': '262144' });
    res.write(Buffer.alloc(1024));
  };
  await withLocalProxyAndHttps(handler, async () => {
    const originalGet = priv.getResourceById;
    priv.getResourceById = async () => githubResource('https://raw.githubusercontent.com/tc-404/demo/main/stall.zip');
    try {
      const task = pluginStoreService.downloadToTemp(9204, '', 't-proxy-cancel');
      await new Promise((r) => setTimeout(r, 80));
      const cancelRes = pluginStoreService.cancelInstall('t-proxy-cancel');
      assert.equal(cancelRes.ok, true);
      const t0 = Date.now();
      await assert.rejects(
        () => task,
        (e: unknown) => e instanceof StoreInstallCancelledError,
      );
      assert.ok(Date.now() - t0 < 2000, '取消后代理读包应立即结束');
    } finally {
      priv.getResourceById = originalGet;
      pluginStoreService.clearInstallProgress('t-proxy-cancel');
      pluginStoreService.clearInstallAbort('t-proxy-cancel');
    }
  });
});
