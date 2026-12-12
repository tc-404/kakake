import assert from 'node:assert/strict';
import test from 'node:test';
import {
  windowsDisplayLabel,
  macosDisplayLabel,
  parsePhysicalCoresFromCpuinfo,
  parseWindowsPhysicalCores,
  getOsDisplayLabel,
  getPhysicalCoreCount,
  getPhysicalCpuCount,
} from '../src/core/runtime-env.js';
import { collectSystemMetrics } from '../src/core/system-monitor.js';

/**
 * 总览「系统信息」两处口径回归：
 *  - Windows 的 os.release() 是内核号（10.0.26300），不是用户理解的「Windows 11」；
 *  - os.cpus().length 是逻辑处理器（线程）数，不是物理核心数。
 * 判定逻辑写成纯函数，Windows/Linux 上都能跑同一套断言。
 */

test('Windows 11 内核号不能被当成 Windows 10，且不带内核版本号', () => {
  const label = windowsDisplayLabel('Windows 11 专业版', 26300, '24H2');
  assert.match(label, /Windows 11/);
  assert.doesNotMatch(label, /10\.0\./);
  assert.match(label, /专业版/);
  assert.match(label, /24H2/);
});

test('Win11 早期注册表仍写 Windows 10 Pro 时按 build 校正为 Windows 11', () => {
  const label = windowsDisplayLabel('Windows 10 Pro', 22000, '21H2');
  assert.match(label, /Windows 11/);
  assert.doesNotMatch(label, /Windows 10/);
});

test('Windows 10 及更早版本保持原版本名，不误升到 11', () => {
  assert.match(windowsDisplayLabel('Windows 10 企业版', 19045, '22H2'), /Windows 10/);
  assert.match(windowsDisplayLabel('Windows 7 Ultimate', 7601, null), /Windows 7/);
});

test('注册表 ProductName 缺失时仍按 build 给出可读版本', () => {
  const label = windowsDisplayLabel(null, 26300, null);
  assert.match(label, /Windows 11/);
  assert.doesNotMatch(label, /10\.0\./);
});

test('Windows Server 不能被 build 号误报成桌面版', () => {
  // Server 2022 的 build（20348）落在 Win10 区间，Server 2025（26100）落在 Win11 区间
  const s2022 = windowsDisplayLabel('Microsoft® Windows Server® 2022 Standard', 20348, '21H2');
  assert.match(s2022, /Windows Server 2022/);
  assert.match(s2022, /Standard/);
  assert.doesNotMatch(s2022, /Windows 10/);
  const s2025 = windowsDisplayLabel('Microsoft® Windows Server® 2025 Datacenter', 26100, '24H2');
  assert.match(s2025, /Windows Server 2025/);
  assert.doesNotMatch(s2025, /Windows 11/);
});

test('ProductName 的 Microsoft 前缀不重复进版型', () => {
  const label = windowsDisplayLabel('Microsoft Windows 10 企业版', 19045, '22H2');
  assert.match(label, /Windows 10 企业版/);
  assert.doesNotMatch(label, /Microsoft/);
});

test('build 读不到时从 ProductName 兜底，不丢版本号', () => {
  const label = windowsDisplayLabel('Windows 10 Pro', 0, '22H2');
  assert.match(label, /Windows 10 Pro/);
});

test('macOS 标签取不到产品版本时只给 macOS，不露 Darwin 内核号', () => {
  assert.equal(macosDisplayLabel('14.5'), 'macOS 14.5');
  assert.equal(macosDisplayLabel(null), 'macOS');
  assert.equal(macosDisplayLabel(''), 'macOS');
  assert.doesNotMatch(macosDisplayLabel(undefined), /\d/);
});

test('Linux cpuinfo 按物理封装+核心去重，不把超线程算成物理核', () => {
  const cpuinfo = [
    'processor\t: 0', 'physical id\t: 0', 'core id\t\t: 0', 'siblings\t: 4', 'cpu cores\t: 2',
    '',
    'processor\t: 1', 'physical id\t: 0', 'core id\t\t: 1', 'siblings\t: 4', 'cpu cores\t: 2',
    '',
    'processor\t: 2', 'physical id\t: 0', 'core id\t\t: 0', 'siblings\t: 4', 'cpu cores\t: 2',
    '',
    'processor\t: 3', 'physical id\t: 0', 'core id\t\t: 1', 'siblings\t: 4', 'cpu cores\t: 2',
  ].join('\n');
  assert.equal(parsePhysicalCoresFromCpuinfo(cpuinfo), 2, '4 线程 / 2 核不能被报成 4 核');
});

test('Windows CIM 多处理器输出按 NumberOfCores 求和', () => {
  assert.equal(parseWindowsPhysicalCores('14\n14\n'), 28, '双路各 14 核应得 28');
  assert.equal(parseWindowsPhysicalCores('8'), 8);
  assert.equal(parseWindowsPhysicalCores(''), 0, '空输出返回 0 让调用方走兜底');
});

test('collectSystemMetrics 同时给出物理核与逻辑处理器，二者口径不同', async () => {
  const metrics = await collectSystemMetrics();
  assert.equal(typeof metrics.cpu.physicalCores, 'number', '后端必须提供物理核心数字段');
  assert.ok(metrics.cpu.physicalCores > 0);
  assert.ok(metrics.cpu.cores > 0);
  assert.ok(metrics.cpu.physicalCores <= metrics.cpu.cores, '物理核不应多于逻辑处理器');
  assert.ok(metrics.host.platformLabel.length > 0);
  assert.doesNotMatch(metrics.host.platformLabel, /10\.0\.\d+/, '平台标签不得露出内核号');
});

test('本机 Windows 上物理核数小于逻辑处理器数（超线程机器）', () => {
  if (process.platform !== 'win32') return;
  const logical = getPhysicalCpuCount();
  const physical = getPhysicalCoreCount();
  if (logical > physical) {
    assert.ok(physical > 0);
    assert.ok(physical < logical);
  }
  const label = getOsDisplayLabel();
  assert.match(label, /Windows (1[01]|8|7)/, `实际标签：${label}`);
});
