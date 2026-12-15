/**
 * 插件首次启动安全默认回归测试。
 *
 * 旧迁移逻辑：connection-plugins.json 不存在时，把 plugins.json 里所有全局 true 的插件
 * 直接写成每个 onebot 连接的 true。结果：新装 / 全局曾开启 / 无连接记录的插件，
 * 在框架首次启动时绕过连接级确认，直接在目标账号运行，安全默认失效。
 *
 * 期望：迁移只落“显式关闭”记录或空记录，绝不自动写 true。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('首次启动迁移不得把全局插件自动开启到连接账号', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-plugin-migrate-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'plugins.json'), JSON.stringify({ 'kakake-demo': true }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'connections.json'), JSON.stringify({
    connections: [{ id: 'c1', type: 'onebot', enable: true, name: 'demo' }],
  }), 'utf8');

  const previous = process.env.KAKAKE_DATA_ROOT;
  process.env.KAKAKE_DATA_ROOT = root;
  try {
    const { connectionPluginService } = await import('../src/plugin/connection-plugin.service.js');
    connectionPluginService.migrateFromGlobalIfNeeded();

    const raw = fs.readFileSync(path.join(dataDir, 'connection-plugins.json'), 'utf8');
    const migrated = JSON.parse(raw) as Record<string, Record<string, boolean>>;
    const values = Object.values(migrated).flatMap((bucket) => Object.values(bucket));
    assert.equal(values.includes(true), false, `首次启动写入了自动启用记录: ${raw}`);
    assert.equal(
      connectionPluginService.isEnabled('c1', 'kakake-demo', 'kakake'),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env.KAKAKE_DATA_ROOT;
    else process.env.KAKAKE_DATA_ROOT = previous;
  }
});
