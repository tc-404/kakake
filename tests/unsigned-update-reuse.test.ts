import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// 先加载存储层再拉更新服务：logger ↔ atomic-file 存在循环依赖，入口顺序会影响初始化
import '../src/storage/atomic-file.js';
import { PATHS } from '../src/paths.js';
import {
  startInstall,
  getInstallView,
  sweepStaleStaging,
  cancelInstall,
} from '../src/admin/update-install.service.js';

/**
 * 源码版更新包没有官方 .sig：首次下载完成后会拦下并要求用户确认自担风险。
 * 回归点：确认时不能把同一个 tarball 再下载一遍 —— 包已完整落在 update-staging，
 * 应当直接复用。本测试用假 fetch 统计网络请求次数，锁定这条路径。
 */

type Calls = { api: number; tarball: number; sig: number };

function makeTempRoot(): { root: string; staging: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-unsigned-'));
  const data = path.join(root, 'data');
  const staging = path.join(data, 'update-staging');
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'log'), { recursive: true });
  // 造出「源码版」识别条件：有 bootstrap，无内置 runtime / server bundle
  fs.writeFileSync(path.join(root, 'scripts', 'bootstrap.mjs'), '');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'kakake', version: '0.0.1' }));

  Object.assign(PATHS, {
    root,
    data,
    updateStaging: staging,
    updatePending: path.join(data, 'update-pending.json'),
    updateUnsignedPending: path.join(data, 'update-unsigned-pending.json'),
    log: path.join(root, 'log'),
    githubAuth: path.join(data, 'github-auth.json'),
    config: path.join(data, 'config.json'),
  });
  return { root, staging };
}

function mockFetch(calls: Calls) {
  return async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.includes('/releases/tags/')) {
      calls.api++;
      return new Response(JSON.stringify({
        tag_name: 'v999.0.0',
        tarball_url: 'https://api.github.com/repos/kakake/kakake/tarball/v999.0.0',
        assets: [],
      }), { status: 200 });
    }
    if (url.endsWith('.sig')) {
      calls.sig++;
      return new Response('not found', { status: 404 });
    }
    if (url.includes('/tarball/')) {
      calls.tarball++;
      // 最小 gzip 头；流程只走到魔数校验，不做真实解压
      return new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0]), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function withMockFetch<T>(calls: Calls, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = mockFetch(calls) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = orig;
  });
}

test('源码包无签名：确认风险时复用已下载包，不重新解析 / 下载 / 探测签名', async () => {
  const { root, staging } = makeTempRoot();
  const calls: Calls = { api: 0, tarball: 0, sig: 0 };
  try {
    await withMockFetch(calls, async () => {
      assert.equal(startInstall('v999.0.0', null).ok, true);
      await waitFor(() => getInstallView().job?.phase === 'error', '首次安装被无签名拦下');

      const view1 = getInstallView();
      assert.equal(view1.job?.errorCode, 'unsigned_source_update');
      assert.equal(calls.api, 1);
      assert.equal(calls.tarball, 1);
      assert.equal(calls.sig, 1);
      assert.ok(fs.existsSync(path.join(staging, 'download.part')), '已下载的包必须保留供复用');
      assert.equal(view1.unsignedPending?.tag, 'v999.0.0');

      // 模拟前端点「了解风险，强制安装」
      assert.equal(startInstall('v999.0.0', null, { acknowledgeRisk: true }).ok, true);
      await waitFor(() => getInstallView().job?.phase === 'staged', '确认后落定暂存');
    });

    // 核心断言：确认阶段一次网络请求都没多发
    assert.equal(calls.api, 1, '不应重新解析下载地址');
    assert.equal(calls.tarball, 1, '不应重新下载包');
    assert.equal(calls.sig, 1, '不应重新探测签名');
    assert.ok(fs.existsSync(path.join(staging, 'kakake-update.tar.gz')));
    assert.equal(fs.existsSync(path.join(staging, 'download.part')), false);
    assert.equal(fs.existsSync(PATHS.updateUnsignedPending), false, '落定后应清掉待确认标记');
    assert.equal(getInstallView().pending?.version, '999.0.0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('待确认包跨重启存活，撤销时一并清掉；镜像选择被持久化', async () => {
  const { root, staging } = makeTempRoot();
  const calls: Calls = { api: 0, tarball: 0, sig: 0 };
  try {
    await withMockFetch(calls, async () => {
      startInstall('v999.0.0', 'mirror-x');
      await waitFor(() => getInstallView().job?.phase === 'error', '首次失败');
      assert.equal(getInstallView().unsignedPending?.mirrorId, 'mirror-x');

      // 进程重启后的启动清扫不能把待确认包当残留删掉
      sweepStaleStaging();
      assert.ok(fs.existsSync(path.join(staging, 'download.part')));
      assert.ok(fs.existsSync(PATHS.updateUnsignedPending));

      cancelInstall();
    });
    assert.equal(fs.existsSync(path.join(staging, 'download.part')), false);
    assert.equal(fs.existsSync(PATHS.updateUnsignedPending), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('用户没确认时重复发起安装，仍复用本地包且不会放行', async () => {
  const { root, staging } = makeTempRoot();
  const calls: Calls = { api: 0, tarball: 0, sig: 0 };
  try {
    await withMockFetch(calls, async () => {
      startInstall('v999.0.0', null);
      await waitFor(() => getInstallView().job?.phase === 'error', '首次失败');

      // 未带 acknowledgeRisk 再来一次：只应再次弹风险确认，不能下载、更不能落定
      startInstall('v999.0.0', null);
      await waitFor(() => getInstallView().job?.phase === 'error' && calls.sig === 1, '再次被拦下');
    });
    assert.equal(calls.tarball, 1, '未确认的重复请求也不应重下');
    assert.equal(calls.api, 1);
    assert.equal(calls.sig, 1);
    assert.equal(getInstallView().pending, null, '未确认不得落定');
    assert.ok(fs.existsSync(path.join(staging, 'download.part')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
