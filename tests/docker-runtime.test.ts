/**
 * Docker 形态回归测试。
 *
 * 镜像里没有 scripts/bootstrap.mjs 与便携 runtime，按目录特征会被误判成 source 而开放在线更新；
 * 应用内替换 /app 与镜像层错位、重建容器还会回滚，因此必须由 KAKAKE_DOCKER=1 识别为 docker
 * 形态并关闭在线更新；entrypoint 直接 exec node 让 SIGTERM 能送达（不再有 86 更新循环）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 先加载存储层再拉更新服务：logger ↔ atomic-file 存在循环依赖，入口顺序会影响初始化
import '../src/storage/atomic-file.js';
import { detectEdition, getLaunchModeInfo, isDockerRuntime } from '../src/admin/launch-mode.js';
import { getInstallView, startInstall } from '../src/admin/update-install.service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEYS = ['KAKAKE_DESKTOP_EXE', 'KAKAKE_DOCKER', 'KAKAKE_MANAGED_RELAUNCH'] as const;
const SAVED = new Map<string, string | undefined>();

function save(): void {
  for (const k of KEYS) SAVED.set(k, process.env[k]);
}

function restore(): void {
  for (const k of KEYS) {
    const v = SAVED.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test('容器标志把后端识别为 docker，且不开放在线安装', () => {
  save();
  try {
    delete process.env.KAKAKE_DESKTOP_EXE;
    delete process.env.KAKAKE_MANAGED_RELAUNCH;
    process.env.KAKAKE_DOCKER = '1';

    assert.equal(isDockerRuntime(), true);
    assert.equal(detectEdition(), 'docker');

    const info = getLaunchModeInfo();
    assert.equal(info.edition, 'docker');
    assert.equal(info.onlineUpdateSupported, false);
    assert.equal(info.canRestart, false);
    assert.match(info.note, /Docker 版/);
    assert.match(info.note, /docker pull/);
    assert.match(info.note, /数据|卷/);

    const view = getInstallView();
    assert.equal(view.edition, 'docker');
    assert.equal(view.onlineUpdateSupported, false);
  } finally {
    restore();
  }
});

test('Docker 版的在线安装被拒绝，且不产生下载任务', () => {
  save();
  try {
    delete process.env.KAKAKE_DESKTOP_EXE;
    process.env.KAKAKE_MANAGED_RELAUNCH = '1';
    process.env.KAKAKE_DOCKER = '1';

    const r = startInstall('v9.9.9');
    assert.equal(r.ok, false);
    assert.match(String(r.message || ''), /Docker|在线更新/);

    const view = getInstallView();
    assert.equal(view.inflight, false);
    assert.equal(view.job, null);
  } finally {
    restore();
  }
});

test('没有容器标志时仍按原形态判定，在线更新能力不受影响', () => {
  save();
  try {
    delete process.env.KAKAKE_DESKTOP_EXE;
    delete process.env.KAKAKE_DOCKER;
    process.env.KAKAKE_MANAGED_RELAUNCH = '1';

    assert.equal(isDockerRuntime(), false);
    const info = getLaunchModeInfo();
    assert.notEqual(info.edition, 'docker');
    assert.equal(info.onlineUpdateSupported, true);
  } finally {
    restore();
  }
});

test('镜像与入口脚本：注入 KAKAKE_DOCKER、exec node、不再做 86 更新循环', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /KAKAKE_DOCKER=1/);
  assert.doesNotMatch(dockerfile, /scripts\/apply-update\.mjs/);

  const entrypoint = fs.readFileSync(path.join(ROOT, 'docker', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /KAKAKE_DOCKER=1/);
  assert.match(entrypoint, /exec node packages\/server\/main\.mjs/);
  assert.doesNotMatch(entrypoint, /apply-update\.mjs/);
  assert.doesNotMatch(entrypoint, /status.*86/);

  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /^\s+init:\s*true\s*$/m);
});
