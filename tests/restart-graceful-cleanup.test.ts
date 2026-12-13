/**
 * 在线更新重启的清理回归测试。
 *
 * 症状：用户在网页点「确定重启」做在线更新后，CPU 占用每次翻倍（0 → 20% → 40-50%），
 * 只有重启整台服务器才恢复。根因是重启走了 process.exit(86) 捷径，绕过了完整
 * shutdown()：插件 spawn 的常驻子进程（plugin_cleanup 负责停）和连接端点没被清理，
 * 变成孤儿进程累积。
 *
 * 本测试锁死两条不变量：
 * 1. runGracefulCleanup 必须逐个停掉浏览器、连接、全部插件、DAU、日志流。
 * 2. requestRestart 必须先 await 完整清理，再以退出码 86 退出——顺序不能反。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
// 先加载存储层再拉更新服务：logger ↔ atomic-file 存在循环依赖，入口顺序会影响初始化
import '../src/storage/atomic-file.js';
import { runGracefulCleanup } from '../src/admin/graceful-cleanup.js';
import {
  requestRestart,
  setRestartHooksForTest,
  resetRestartStateForTest,
} from '../src/admin/restart.service.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('优雅清理停掉浏览器、连接、全部插件、DAU 与日志流', async () => {
  const calls: string[] = [];
  const deps = {
    browserService: { shutdown: () => { calls.push('browser'); } },
    connectionManager: { stopAll: () => { calls.push('connections'); } },
    pluginManagers: Array.from({ length: 7 }, (_, i) => ({
      close: async () => { calls.push(`plugin${i}`); },
    })),
    flushDau: () => { calls.push('dau'); },
    closeLogStream: () => { calls.push('log'); },
  };

  await runGracefulCleanup(deps as never);

  assert.equal(calls[0], 'browser', '必须先关浏览器');
  assert.equal(calls[1], 'connections', '连接端点必须 stopAll');
  assert.deepEqual(calls.slice(2, 9), ['plugin0', 'plugin1', 'plugin2', 'plugin3', 'plugin4', 'plugin5', 'plugin6'], '7 个插件管理器都要 close');
  assert.equal(calls[9], 'dau', 'DAU 必须落盘');
  assert.equal(calls[10], 'log', '日志流必须关闭');
});

test('单个插件清理抛错不阻断其余清理项', async () => {
  const calls: string[] = [];
  const deps = {
    browserService: { shutdown: () => { calls.push('browser'); } },
    connectionManager: { stopAll: () => { calls.push('connections'); } },
    pluginManagers: [
      { close: async () => { throw new Error('cleanup boom'); } },
      { close: async () => { calls.push('plugin1'); } },
      { close: async () => { calls.push('plugin2'); } },
    ],
    flushDau: () => { calls.push('dau'); },
    closeLogStream: () => { calls.push('log'); },
  };

  await runGracefulCleanup(deps as never);

  assert.ok(calls.includes('plugin1'), '前一项失败不能跳过后续插件');
  assert.ok(calls.includes('plugin2'), '前一项失败不能跳过后续插件');
  assert.ok(calls.includes('dau'), '插件失败仍要 flush DAU');
  assert.ok(calls.includes('log'), '插件失败仍要关日志流');
});

test('受管在线更新重启：先完成完整清理，再以退出码 86 退出', async () => {
  resetRestartStateForTest();
  const prev = process.env.KAKAKE_MANAGED_RELAUNCH;
  process.env.KAKAKE_MANAGED_RELAUNCH = '1';
  const order: string[] = [];
  const exits: number[] = [];

  setRestartHooksForTest({
    delayMs: 0,
    cleanup: async () => { await sleep(5); order.push('cleanup'); },
    exit: (code: number) => { order.push('exit'); exits.push(code); },
  });

  try {
    const r = requestRestart();
    assert.equal(r.ok, true);
    assert.equal(r.canRestart, true);

    await sleep(50);

    assert.deepEqual(order, ['cleanup', 'exit'], '清理必须先于进程退出完成，否则子进程变孤儿');
    assert.deepEqual(exits, [86], '清理完成后仍以约定的 86 退出，交由启动器应用更新');
  } finally {
    resetRestartStateForTest();
    if (prev === undefined) delete process.env.KAKAKE_MANAGED_RELAUNCH;
    else process.env.KAKAKE_MANAGED_RELAUNCH = prev;
  }
});

test('清理抛错不能挡住重启进程退出', async () => {
  resetRestartStateForTest();
  const prev = process.env.KAKAKE_MANAGED_RELAUNCH;
  process.env.KAKAKE_MANAGED_RELAUNCH = '1';
  const exits: number[] = [];

  setRestartHooksForTest({
    delayMs: 0,
    cleanup: async () => { throw new Error('plugin cleanup boom'); },
    exit: (code: number) => { exits.push(code); },
  });

  try {
    requestRestart();
    await sleep(50);
    assert.deepEqual(exits, [86], '清理抛错也必须退出，否则用户永远卡在「正在重启」');
  } finally {
    resetRestartStateForTest();
    if (prev === undefined) delete process.env.KAKAKE_MANAGED_RELAUNCH;
    else process.env.KAKAKE_MANAGED_RELAUNCH = prev;
  }
});
