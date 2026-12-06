/**
 * 单文件 exe 更新策略回归测试。
 *
 * exe 的更新唯一途径是去 GitHub 发布页手动下载新 exe，覆盖同目录旧文件后启动；
 * 后端不能因为 asar 里没有 bootstrap/runtime 就把它误判成源码版而开放在线安装。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
// 先加载存储层再拉更新服务：logger ↔ atomic-file 存在循环依赖，入口顺序会影响初始化
import '../src/storage/atomic-file.js';
import { detectEdition, getLaunchModeInfo, isDesktopExe } from '../src/admin/launch-mode.js';
import { getInstallView, startInstall } from '../src/admin/update-install.service.js';

const KEYS = ['KAKAKE_DESKTOP_EXE', 'KAKAKE_MANAGED_RELAUNCH'] as const;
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

test('桌面壳标志把后端识别为 desktop，且不开放在线安装', () => {
  save();
  try {
    process.env.KAKAKE_DESKTOP_EXE = '1';
    process.env.KAKAKE_MANAGED_RELAUNCH = '1';

    assert.equal(isDesktopExe(), true);
    assert.equal(detectEdition(), 'desktop');

    const info = getLaunchModeInfo();
    assert.equal(info.edition, 'desktop');
    assert.equal(info.onlineUpdateSupported, false);
    assert.match(info.note, /GitHub/);
    assert.match(info.note, /data/);

    const view = getInstallView();
    assert.equal(view.edition, 'desktop');
    assert.equal(view.onlineUpdateSupported, false);
  } finally {
    restore();
  }
});

test('桌面 exe 的在线安装被拒绝，且不产生下载任务', () => {
  save();
  try {
    process.env.KAKAKE_DESKTOP_EXE = '1';
    process.env.KAKAKE_MANAGED_RELAUNCH = '1';

    const r = startInstall('v9.9.9');
    assert.equal(r.ok, false);
    assert.match(String(r.message || ''), /GitHub|在线更新/);

    const view = getInstallView();
    assert.equal(view.inflight, false);
    assert.equal(view.job, null);
  } finally {
    restore();
  }
});

test('没有桌面标志时仍按原形态判定，在线更新能力不受影响', () => {
  save();
  try {
    delete process.env.KAKAKE_DESKTOP_EXE;
    process.env.KAKAKE_MANAGED_RELAUNCH = '1';

    assert.equal(isDesktopExe(), false);
    const info = getLaunchModeInfo();
    assert.notEqual(info.edition, 'desktop');
    assert.equal(info.onlineUpdateSupported, true);
  } finally {
    restore();
  }
});
