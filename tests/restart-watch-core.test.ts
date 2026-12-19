/**
 * 重启等待核心判定回归（src/web/lib/restart-watch-core.ts）。
 *
 * 症状：网页点重启 / 更新重启成功后，服务早已恢复，「重启中」强制遮罩仍一直挂着，
 * 只能手动刷新页面才消失。
 * 根因：旧实现必须探测到一次「下线」再「上线」才算重启完成；重启太快没踩中下线窗口、
 * 或反向代理在后端下线期间返回 502（fetch 仍成功）时永远看不到下线，遮罩卡满 12 分钟。
 *
 * 这里锁死新规则：
 * 1. 502/503/504 不算在线；
 * 2. bootId 变化即判定重启完成，不依赖看到下线；
 * 3. 旧 bootId 仍在时不误判；缺 bootId 时靠时间兜底；
 * 4. 重启没发生（bootId 始终不变）时不误判完成，超时返回 false 交给调用方刷新兜底。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tsImport } from 'tsx/esm/api';

const core: any = await tsImport(new URL('../src/web/lib/restart-watch-core.js', import.meta.url).href, {
  parentURL: import.meta.url,
});

test('isOnlineStatus：502 / 503 / 504 网关错误不算在线，其它 HTTP 响应算在线', () => {
  assert.equal(core.isOnlineStatus(200), true);
  assert.equal(core.isOnlineStatus(204), true);
  assert.equal(core.isOnlineStatus(302), true);
  assert.equal(core.isOnlineStatus(401), true);
  assert.equal(core.isOnlineStatus(404), true);
  assert.equal(core.isOnlineStatus(502), false);
  assert.equal(core.isOnlineStatus(503), false);
  assert.equal(core.isOnlineStatus(504), false);
});

test('isRestartComplete：bootId 变成新值即完成（无需看到下线）', () => {
  assert.equal(
    core.isRestartComplete({
      now: 100,
      startedAt: 0,
      previousBootId: 'old-boot',
      probe: { up: true, bootId: 'new-boot' },
    }),
    true,
  );
});

test('isRestartComplete：服务离线或仍是旧 bootId 时不算完成', () => {
  assert.equal(
    core.isRestartComplete({
      now: 100,
      startedAt: 0,
      previousBootId: 'old-boot',
      probe: { up: false, bootId: 'new-boot' },
    }),
    false,
  );
  assert.equal(
    core.isRestartComplete({
      now: 60_000,
      startedAt: 0,
      previousBootId: 'old-boot',
      probe: { up: true, bootId: 'old-boot' },
    }),
    false,
  );
});

test('isRestartComplete：拿不到 bootId 时按兜底时长判定', () => {
  const base = { startedAt: 0, previousBootId: 'old-boot', probe: { up: true, bootId: '' } };
  assert.equal(core.isRestartComplete({ ...base, now: 5_000 }), false);
  assert.equal(core.isRestartComplete({ ...base, now: 12_000 }), true);
  // 重启前没拿到 bootId（旧版后端响应）：同样靠时间兜底
  assert.equal(
    core.isRestartComplete({ now: 5_000, startedAt: 0, previousBootId: '', probe: { up: true, bootId: 'new' } }),
    false,
  );
  assert.equal(
    core.isRestartComplete({ now: 12_000, startedAt: 0, previousBootId: '', probe: { up: true, bootId: 'new' } }),
    true,
  );
});

test('waitForRestartComplete：重启很快、没踩中下线窗口也能立刻完成', async () => {
  // 模拟「第一次探测就已换成新进程」——旧实现会因此卡满 12 分钟
  let clock = 0;
  const res = await core.waitForRestartComplete({
    previousBootId: 'old-boot',
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    probe: async () => ({ up: true, bootId: 'new-boot' }),
  });
  assert.equal(res, true);
  assert.equal(clock, 0, '拿到新 bootId 应立刻完成，不等待');
});

test('waitForRestartComplete：旧进程 800ms 延迟退出期间不会误判', async () => {
  let clock = 0;
  const seq = [
    { up: true, bootId: 'old-boot' }, // t=0   旧进程还活着
    { up: true, bootId: 'old-boot' }, // t=500 旧进程还活着
    { up: false, bootId: '' },        // t=1000 下线
    { up: true, bootId: 'new-boot' }, // t=1500 新进程接管
  ];
  let i = 0;
  const res = await core.waitForRestartComplete({
    previousBootId: 'old-boot',
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    probe: async () => seq[Math.min(i++, seq.length - 1)],
  });
  assert.equal(res, true);
  assert.equal(clock, 1500);
});

test('waitForRestartComplete：反向代理返回 502 期间继续等，恢复后完成', async () => {
  let clock = 0;
  const seq = [
    { up: true, bootId: 'old-boot' },
    { up: false, bootId: '' },        // 代理 502
    { up: false, bootId: '' },        // 代理 502
    { up: true, bootId: 'new-boot' },
  ];
  let i = 0;
  const res = await core.waitForRestartComplete({
    previousBootId: 'old-boot',
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    probe: async () => seq[Math.min(i++, seq.length - 1)],
  });
  assert.equal(res, true);
  assert.equal(clock, 1500);
});

test('waitForRestartComplete：bootId 始终不变（重启没发生）超时返回 false，不误判完成', async () => {
  let clock = 0;
  const res = await core.waitForRestartComplete({
    previousBootId: 'old-boot',
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    probe: async () => ({ up: true, bootId: 'old-boot' }),
    maxWaitMs: 5_000,
    pollMs: 500,
  });
  assert.equal(res, false);
  assert.equal(clock, 5_000);
});

test('waitForRestartComplete：旧后端不返回 bootId 时，在线满 12 秒兜底完成', async () => {
  let clock = 0;
  const res = await core.waitForRestartComplete({
    previousBootId: '',
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    probe: async () => ({ up: true, bootId: '' }),
    pollMs: 500,
  });
  assert.equal(res, true);
  assert.ok(clock >= 12_000 && clock < 13_000, `应在兜底阈值附近完成，实际 ${clock}`);
});
