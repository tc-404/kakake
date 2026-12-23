import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { PATHS } from '../src/paths.js';
import { KzPluginManager } from '../src/plugin/kz-plugin.manager.js';
import { PluginImporter } from '../src/plugin/plugin.importer.js';
import { Logger } from '../src/core/logger.js';

const ID = 'kz-plugin-installlock';
const PROBE = '__kk_install_unload_probe__';

type Probe = {
  initialized?: string;
  cleaned?: boolean;
  markerAtCleanup?: string;
};

function probe(): Probe {
  const g = globalThis as unknown as Record<string, Probe>;
  if (!g[PROBE]) g[PROBE] = {};
  return g[PROBE];
}

function quietLogger(): Logger {
  return new Logger('[test] ', 'error');
}

function pluginSource(marker: string): string {
  return [
    `globalThis['${PROBE}'] = globalThis['${PROBE}'] || {};`,
    `const probe = globalThis['${PROBE}'];`,
    `probe.initialized = '${marker}';`,
    `export const marker = '${marker}';`,
    'export function plugin_init() {}',
    'export async function plugin_cleanup() {',
    '  probe.cleaned = true;',
    `  probe.markerAtCleanup = '${marker}';`,
    '}',
    '',
  ].join('\n');
}

function writePlugin(pluginsRoot: string, marker: string): void {
  const dir = path.join(pluginsRoot, ID);
  fs.mkdirSync(path.join(dir, 'webui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: ID, main: 'index.mjs', type: 'module',
  }));
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    name: ID, entry: 'index.mjs',
  }));
  fs.writeFileSync(path.join(dir, 'index.mjs'), pluginSource(marker));
  fs.writeFileSync(path.join(dir, 'webui', 'admin.html'), `<html>${marker}</html>`);
}

function buildZip(zipPath: string, marker: string): void {
  const zip = new AdmZip();
  zip.addFile(`${ID}/package.json`, Buffer.from(JSON.stringify({
    name: ID, main: 'index.mjs', type: 'module',
  })));
  zip.addFile(`${ID}/plugin.json`, Buffer.from(JSON.stringify({
    name: ID, entry: 'index.mjs',
  })));
  zip.addFile(`${ID}/index.mjs`, Buffer.from(pluginSource(marker)));
  zip.addFile(`${ID}/webui/admin.html`, Buffer.from(`<html>${marker}</html>`));
  zip.writeZip(zipPath);
}

/**
 * 回归：覆盖安装一个正在运行的 KZ 插件时，必须先卸载旧实例再删安装目录。
 * 旧实现是先 rmSync(plugins/<id>) 再在 register 阶段卸载，Windows 上工作进程 /
 * worker 持有目录内文件句柄会直接 EPERM；这里用 production 的卸载钩子验证顺序：
 * plugin_cleanup 执行时磁盘上必须还是 v1，安装结束后才是 v2。
 */
test('覆盖安装运行中 KZ 插件：先执行 plugin_cleanup 再写盘', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-install-unload-'));
  const pluginsRoot = path.join(tmp, 'plugins');
  const dataDir = path.join(tmp, 'data');
  const configRoot = path.join(tmp, 'config');
  const statusFile = path.join(dataDir, 'kz-plugins.json');
  const keys = ['plugins', 'data', 'configRoot', 'kzPluginsStatus', 'root'] as const;
  const originalPaths = Object.fromEntries(keys.map((key) => [key, (PATHS as unknown as Record<string, string>)[key]]));
  const hooks: Array<{ id: string; kind: string; diskMarker: string; loaded: boolean }> = [];

  try {
    for (const key of keys) {
      (PATHS as unknown as Record<string, string>)[key] = {
        plugins: pluginsRoot,
        data: dataDir,
        configRoot,
        kzPluginsStatus: statusFile,
        root: tmp,
      }[key];
    }

    writePlugin(pluginsRoot, 'v1');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(statusFile, JSON.stringify({ [ID]: true }));
    probe().initialized = undefined;
    probe().cleaned = false;
    probe().markerAtCleanup = undefined;

    const manager = new KzPluginManager(quietLogger(), '127.0.0.1', 0);
    await manager.open();
    assert.equal(manager.getPluginInfo(ID)?.loaded, true, '前置条件：插件已运行');

    // 与生产钩子同形状：拿 kind/id 后先读盘确认还是旧版本，再卸载运行中实例。
    const unloadBeforeOverwrite = async (id: string, kind: string) => {
      const disk = fs.readFileSync(path.join(pluginsRoot, id, 'index.mjs'), 'utf8');
      hooks.push({
        id,
        kind,
        diskMarker: disk.includes("marker = 'v1'") ? 'v1' : 'v2',
        loaded: manager.getPluginInfo(id)?.loaded === true,
      });
      await manager.unregisterPlugin(id);
    };

    const importer = new PluginImporter(quietLogger(), unloadBeforeOverwrite);
    const zipPath = path.join(tmp, 'v2.zip');
    buildZip(zipPath, 'v2');

    const stages: string[] = [];
    const result = await importer.importFromZip(zipPath, undefined, (p) => {
      if (stages[stages.length - 1] !== p.stage) stages.push(p.stage);
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.pluginId, ID);
    // 安装阶段进度：解压 → 卸载旧版 → 写入目录 → 校验结构，顺序固定且都有上报
    assert.deepEqual(stages, ['extract', 'unload', 'move', 'validate']);

    assert.equal(hooks.length, 1, '覆盖前必须恰好调用一次卸载钩子');
    assert.equal(hooks[0]!.id, ID);
    assert.equal(hooks[0]!.kind, 'kz');
    assert.equal(hooks[0]!.loaded, true, '钩子触发时旧实例仍在运行');
    assert.equal(hooks[0]!.diskMarker, 'v1', '钩子触发时磁盘上必须还是旧版本');
    assert.equal(probe().cleaned, true, '钩子必须执行运行中插件的 plugin_cleanup');
    assert.equal(probe().markerAtCleanup, 'v1', 'plugin_cleanup 时加载的必须还是旧版本');
    const installed = fs.readFileSync(path.join(pluginsRoot, ID, 'index.mjs'), 'utf8');
    assert.match(installed, /marker = 'v2'/, '安装目录应更新为新版本');
    assert.equal(manager.getPluginInfo(ID)?.loaded, false, '导入后按现有安全语义保持禁用');

    await manager.close();
  } finally {
    for (const key of keys) {
      (PATHS as unknown as Record<string, string>)[key] = originalPaths[key]!;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
