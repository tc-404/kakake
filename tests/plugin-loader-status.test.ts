import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginLoader } from '../src/plugin/plugin.loader.js';
import { KzPluginManager } from '../src/plugin/kz-plugin.manager.js';
import { PATHS } from '../src/paths.js';
import { Logger } from '../src/core/logger.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kakake-test-'));
}

function quietLoader(dir: string, statusFile: string): PluginLoader {
  return new PluginLoader(dir, statusFile, new Logger('[test] ', 'error'));
}

test('plugins.json 缓存：外部改动（mtime 变化）后能重新读到', () => {
  const dir = tmpDir();
  try {
    const statusFile = path.join(dir, 'plugins.json');
    fs.writeFileSync(statusFile, JSON.stringify({ 'kakake-plugin-mkai': false }));
    const loader = quietLoader(dir, statusFile);
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai'), false);

    // 外部直接改文件 → 指纹（mtime+size）变化 → 缓存失效重读；
    // 再用 utimesSync 显式推开 mtime，保证跨文件系统的确定性
    fs.writeFileSync(statusFile, JSON.stringify({ 'kakake-plugin-mkai': true }));
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(statusFile, t, t);
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('savePluginStatusConfig 写盘后读取立即一致（缓存刷新）', () => {
  const dir = tmpDir();
  try {
    const statusFile = path.join(dir, 'plugins.json');
    const loader = quietLoader(dir, statusFile);

    loader.setMasterEnabled('kakake-plugin-mkai', false);
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai'), false);

    const onDisk = JSON.parse(fs.readFileSync(statusFile, 'utf-8')) as Record<string, boolean>;
    assert.equal(onDisk['kakake-plugin-mkai'], false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('安全默认：状态文件缺失或没有记录时总开关关闭', () => {
  const dir = tmpDir();
  try {
    const loader = quietLoader(dir, path.join(dir, 'not-exist.json'));
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai'), false);

    // 状态文件存在但没这个插件的键，同样不启用（新装插件落地即禁用）
    const statusFile = path.join(dir, 'plugins.json');
    fs.writeFileSync(statusFile, JSON.stringify({ 'kakake-plugin-other': true }));
    const loader2 = quietLoader(dir, statusFile);
    assert.equal(loader2.isMasterEnabled('kakake-plugin-mkai'), false);
    assert.equal(loader2.isMasterEnabled('kakake-plugin-other'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('扫描落地插件：未登记启用状态时 entry.enable 为 false', async () => {
  const dir = tmpDir();
  const pluginsRoot = path.join(dir, 'plugins');
  try {
    const id = 'kakake-plugin-fresh';
    const pluginDir = path.join(pluginsRoot, id);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: id, main: 'index.mjs' }));
    fs.writeFileSync(path.join(pluginDir, 'index.mjs'), 'export function plugin_init() {}\n');

    const statusFile = path.join(dir, 'plugins.json');
    fs.writeFileSync(statusFile, '{}');
    const loader = quietLoader(pluginsRoot, statusFile);
    const entries = await loader.scanPlugins();
    const fresh = entries.find((e) => e.id === id);
    assert.ok(fresh, '应扫描到新落地插件');
    assert.equal(fresh!.enable, false);

    // 用户手动启用后才为 true
    loader.setMasterEnabled(id, true);
    const enabled = (await loader.scanPlugins()).find((e) => e.id === id);
    assert.equal(enabled!.enable, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('显式 false 压过别名残留的 true', () => {
  const dir = tmpDir();
  try {
    const statusFile = path.join(dir, 'plugins.json');
    fs.writeFileSync(statusFile, JSON.stringify({
      'kakake-plugin-mkai': false,
      'mkai': true,
    }));
    const loader = quietLoader(dir, statusFile);
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai', ['mkai']), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('removeMasterStatus 清除主键与旧别名，避免覆盖安装后自动启用', () => {
  const dir = tmpDir();
  try {
    const statusFile = path.join(dir, 'plugins.json');
    fs.writeFileSync(statusFile, JSON.stringify({
      'kakake-plugin-mkai': true,
      'napcat-plugin-mkai': true,
    }));
    const loader = quietLoader(dir, statusFile);
    loader.removeMasterStatus('kakake-plugin-mkai');
    const onDisk = JSON.parse(fs.readFileSync(statusFile, 'utf-8')) as Record<string, boolean>;
    assert.deepEqual(onDisk, {});
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai'), false);
    assert.equal(loader.isMasterEnabled('kakake-plugin-mkai', ['mkai']), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('KZ 插件导入：注册成功即返回 true，默认禁用不算失败', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kakake-kz-import-'));
  const pluginsRoot = path.join(tmp, 'plugins');
  const statusFile = path.join(tmp, 'kz-plugins.json');
  const id = 'kz-plugin-importtest';
  const pluginDir = path.join(pluginsRoot, id);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: id, main: 'index.mjs' }));
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), 'export function plugin_init() {}\n');

  const original = PATHS.kzPluginsStatus;
  const originalPlugins = PATHS.plugins;
  (PATHS as unknown as Record<string, string>).kzPluginsStatus = statusFile;
  (PATHS as unknown as Record<string, string>).plugins = pluginsRoot;
  try {
    const manager = new KzPluginManager(new Logger('[test] ', 'error'), '127.0.0.1', 0);
    await manager.open();
    const registered = await manager.registerImportedPlugin(id);
    assert.equal(registered, true, '默认禁用下也必须报告注册成功');
    assert.equal(manager.isMasterEnabled(id), false, '导入后总开关应为关闭');
    await manager.close();
  } finally {
    (PATHS as unknown as Record<string, string>).kzPluginsStatus = original;
    (PATHS as unknown as Record<string, string>).plugins = originalPlugins;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
