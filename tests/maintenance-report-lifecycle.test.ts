/**
 * 启动自检报告的持久化回归测试。
 *
 * 规则：任何启动方式都要做自检，报告直接落盘供设置页展示；
 * 不再依赖「控制台重启标志」，也不因普通启动清掉刚生成的报告。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readLastMaintenanceReport,
  writeMaintenanceReport,
  type MaintenanceReport,
} from '../src/admin/maintenance-report-store.js';

function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kk-maintenance-'));
}

const sample = (at: number): MaintenanceReport => ({
  at,
  version: '1.2.3',
  ok: true,
  checks: [{ key: 'disk', label: 'data writable', ok: true, detail: '/tmp/data' }],
});

test('启动自检报告直接写入即可读取，不需要重启标志', () => {
  const dir = tempDataDir();
  const report = sample(1700000000000);

  writeMaintenanceReport(dir, report);

  assert.deepEqual(readLastMaintenanceReport(dir), report);
  assert.equal(fs.existsSync(path.join(dir, 'maintenance-last-report.json')), true);
});

test('新一轮启动自检覆盖上一轮报告', () => {
  const dir = tempDataDir();
  writeMaintenanceReport(dir, sample(1700000001000));
  const fresh = sample(1700000002000);

  writeMaintenanceReport(dir, fresh);

  assert.deepEqual(readLastMaintenanceReport(dir), fresh);
});

test('报告文件损坏时返回 null，不让设置页崩溃', () => {
  const dir = tempDataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'maintenance-last-report.json'), '{not json', 'utf8');

  assert.equal(readLastMaintenanceReport(dir), null);
});
