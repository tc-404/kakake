import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPluginDevTutorial } from '../src/tutorials/plugin-dev.tutorial.js';
import { nextReplicatedPluginId, replicatePluginDevExample } from '../src/tutorials/plugin-dev-replicate.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kakake-replicate-test-'));
}

test('教程轨道：带完整示例插件的轨道标记 canReplicate，纯参考文档不标记', () => {
  const payload = loadPluginDevTutorial();
  const flags = Object.fromEntries(payload.tracks.map((t) => [t.id, t.canReplicate]));
  assert.equal(flags.typescript, true);
  assert.equal(flags['javascript-esm'], true);
  assert.equal(flags['javascript-cjs'], true);
  assert.equal(flags['sssx-twin'], true);
  assert.equal(flags['gf-official'], true);
  assert.equal(flags['kz-extension'], true);
  assert.equal(flags['tg-telegram'], true);
  assert.equal(flags['advanced-panel'], true);
  assert.equal(flags['api-reference'], false);
});

test('nextReplicatedPluginId：空闲用原名，冲突依次追加 _1 / _2', () => {
  const root = tmpDir();
  try {
    assert.equal(nextReplicatedPluginId(root, 'kakake-plugin-hello'), 'kakake-plugin-hello');
    fs.mkdirSync(path.join(root, 'kakake-plugin-hello'));
    assert.equal(nextReplicatedPluginId(root, 'kakake-plugin-hello'), 'kakake-plugin-hello_1');
    fs.mkdirSync(path.join(root, 'kakake-plugin-hello_1'));
    assert.equal(nextReplicatedPluginId(root, 'kakake-plugin-hello'), 'kakake-plugin-hello_2');
    // 非法基础名拒绝（避免路径穿越）
    assert.throws(() => nextReplicatedPluginId(root, '../evil'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('复刻示例插件：复制完整文件、不覆盖已有目录、清单 name 同步新 ID', () => {
  const root = tmpDir();
  try {
    const first = replicatePluginDevExample('javascript-esm', { pluginsRoot: root });
    assert.equal(first.pluginId, 'kakake-plugin-hello');
    assert.equal(first.kind, 'kakake');
    assert.ok(fs.existsSync(path.join(root, first.pluginId, 'index.mjs')));
    assert.ok(fs.existsSync(path.join(root, first.pluginId, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(root, first.pluginId, 'package.json')));
    assert.ok(fs.existsSync(path.join(root, first.pluginId, '插件文档.md')));

    // 改动已有插件，验证第二次复刻不会覆盖它
    fs.writeFileSync(path.join(root, first.pluginId, 'index.mjs'), '// user edited\n', 'utf-8');

    const second = replicatePluginDevExample('javascript-esm', { pluginsRoot: root });
    assert.equal(second.pluginId, 'kakake-plugin-hello_1');
    assert.equal(fs.readFileSync(path.join(root, first.pluginId, 'index.mjs'), 'utf-8'), '// user edited\n');
    assert.ok(fs.existsSync(path.join(root, second.pluginId, 'index.mjs')));

    const pluginJson = JSON.parse(
      fs.readFileSync(path.join(root, second.pluginId, 'plugin.json'), 'utf-8'),
    ) as { name: string; displayName: string };
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(root, second.pluginId, 'package.json'), 'utf-8'),
    ) as { name: string; main: string };
    assert.equal(pluginJson.name, 'kakake-plugin-hello_1');
    assert.equal(pluginJson.displayName, '你好示例');
    assert.equal(pkgJson.name, 'kakake-plugin-hello_1');
    assert.equal(pkgJson.main, 'index.mjs');

    const third = replicatePluginDevExample('javascript-esm', { pluginsRoot: root });
    assert.equal(third.pluginId, 'kakake-plugin-hello_2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('复刻各类型示例：自动识别对应插件类型并保留子目录文件', () => {
  const root = tmpDir();
  try {
    const cases: Array<{ track: string; pluginId: string; kind: string; file: string }> = [
      { track: 'javascript-cjs', pluginId: 'kakake-plugin-hello-cjs', kind: 'kakake', file: 'index.js' },
      { track: 'typescript', pluginId: 'kakake-plugin-hello', kind: 'kakake', file: 'index.mjs' },
      { track: 'sssx-twin', pluginId: 'sssx-plugin-hello', kind: 'sssx', file: 'index.mjs' },
      { track: 'gf-official', pluginId: 'GF-plugin-hello', kind: 'gf', file: 'index.js' },
      { track: 'kz-extension', pluginId: 'kz-plugin-hello', kind: 'kz', file: 'webui/admin.html' },
      { track: 'tg-telegram', pluginId: 'TG-plugin-hello', kind: 'tg', file: 'index.mjs' },
      { track: 'advanced-panel', pluginId: 'sssx-plugin-panel', kind: 'sssx', file: 'webui/remote.js' },
    ];
    for (const c of cases) {
      const res = replicatePluginDevExample(c.track, { pluginsRoot: root });
      assert.equal(res.pluginId, c.pluginId, `${c.track} 插件 ID`);
      assert.equal(res.kind, c.kind, `${c.track} 类型`);
      assert.ok(fs.existsSync(path.join(root, res.pluginId, c.file)), `${c.track} 包含 ${c.file}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('复刻：不存在的教程 / 没有示例的教程报错', () => {
  const root = tmpDir();
  try {
    assert.throws(() => replicatePluginDevExample('no-such-track', { pluginsRoot: root }), /没有可复刻/);
    assert.throws(() => replicatePluginDevExample('api-reference', { pluginsRoot: root }), /没有可复刻/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
