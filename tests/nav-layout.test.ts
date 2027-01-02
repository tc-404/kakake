import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DASHBOARD_WIDGET_IDS,
  DEFAULT_NAV_LAYOUT,
  LOGS_WIDGET_IDS,
  normalizeNavLayout,
  OPEN_PLATFORM_WIDGET_IDS,
  PLUGINS_WIDGET_IDS,
  SETTINGS_WIDGET_IDS,
} from '../src/admin/nav-layout.service.js';

test('总览组件隐藏配置：默认无隐藏项，旧配置缺字段自动补空数组', () => {
  assert.deepEqual(DEFAULT_NAV_LAYOUT.dashboardHidden, []);
  assert.deepEqual(DEFAULT_NAV_LAYOUT.pluginsHidden, []);
  assert.deepEqual(DEFAULT_NAV_LAYOUT.openPlatformHidden, []);
  assert.deepEqual(DEFAULT_NAV_LAYOUT.logsHidden, []);
  assert.deepEqual(DEFAULT_NAV_LAYOUT.settingsHidden, []);
  const legacy = { order: ['/', '/connections'], hidden: [] };
  const normalized = normalizeNavLayout(legacy);
  assert.deepEqual(normalized.dashboardHidden, []);
  assert.deepEqual(normalized.pluginsHidden, []);
  assert.deepEqual(normalized.openPlatformHidden, []);
  assert.deepEqual(normalized.logsHidden, []);
  assert.deepEqual(normalized.settingsHidden, []);
});

test('系统设置页组件隐藏配置：白名单过滤、去重并保留合法项', () => {
  const normalized = normalizeNavLayout({
    settingsHidden: [
      'settings.colorScheme', 'settings.colorScheme', 'settings.listenAddress',
      'settings.notAWidget', 'settings.filter', 123, null,
    ],
  });
  assert.deepEqual(normalized.settingsHidden, ['settings.colorScheme', 'settings.listenAddress']);
  assert.deepEqual(normalized.dashboardHidden, []);
  assert.deepEqual(normalized.pluginsHidden, []);
  assert.deepEqual(normalized.openPlatformHidden, []);
  assert.deepEqual(normalized.logsHidden, []);
  for (const id of normalized.settingsHidden) {
    assert.ok(SETTINGS_WIDGET_IDS.includes(id));
  }
  assert.equal(SETTINGS_WIDGET_IDS.length, 26);
  assert.ok(SETTINGS_WIDGET_IDS.includes('settings.androidStealth'));
  assert.ok(SETTINGS_WIDGET_IDS.includes('settings.androidZone'));
  assert.ok(SETTINGS_WIDGET_IDS.includes('settings.customMirrors'));
});

test('运行日志页组件隐藏配置：白名单过滤、去重并保留合法项', () => {
  const normalized = normalizeNavLayout({
    logsHidden: [
      'logs.autoscroll', 'logs.autoscroll', 'logs.search',
      // 旧粒度的容器 ID、日志流本体与未知项都不在白名单内，必须被丢弃
      'logs.filters', 'logs.toolbar', 'logs.stream', 'unknown', 42, null,
    ],
  });
  assert.deepEqual(normalized.logsHidden, ['logs.autoscroll', 'logs.search']);
  assert.deepEqual(normalized.dashboardHidden, []);
  assert.deepEqual(normalized.pluginsHidden, []);
  assert.deepEqual(normalized.openPlatformHidden, []);
  for (const id of normalized.logsHidden) {
    assert.ok(LOGS_WIDGET_IDS.includes(id));
  }
  assert.deepEqual([...LOGS_WIDGET_IDS], [
    'logs.search',
    'logs.category',
    'logs.level',
    'logs.file',
    'logs.refresh',
    'logs.copy',
    'logs.download',
    'logs.clear',
    'logs.autoscroll',
  ]);
});

test('开放平台页组件隐藏配置：白名单过滤、去重并保留合法项', () => {
  const normalized = normalizeNavLayout({
    openPlatformHidden: [
      'openPlatform.stats', 'openPlatform.stats', 'openPlatform.login',
      'openPlatform.listHeader', 'unknown', 42, null,
    ],
  });
  assert.deepEqual(normalized.openPlatformHidden, [
    'openPlatform.stats', 'openPlatform.login', 'openPlatform.listHeader',
  ]);
  assert.deepEqual(normalized.dashboardHidden, []);
  assert.deepEqual(normalized.pluginsHidden, []);
  for (const id of normalized.openPlatformHidden) {
    assert.ok(OPEN_PLATFORM_WIDGET_IDS.includes(id));
  }
  assert.deepEqual(
    [...OPEN_PLATFORM_WIDGET_IDS],
    ['openPlatform.login', 'openPlatform.stats', 'openPlatform.listHeader'],
  );
});

test('总览组件隐藏配置：保留白名单内的 ID，丢弃未知项、重复项与非字符串', () => {
  const normalized = normalizeNavLayout({
    dashboardHidden: [
      'monitor.cpu',
      'monitor.cpu',
      'connections',
      'not.a.widget',
      'stat.listen',
      123,
      null,
    ],
  });
  assert.deepEqual(normalized.dashboardHidden, ['monitor.cpu', 'connections', 'stat.listen']);
  for (const id of normalized.dashboardHidden) {
    assert.ok(DASHBOARD_WIDGET_IDS.includes(id));
  }
});

test('插件列表页组件隐藏配置：白名单过滤、去重并保留合法项', () => {
  const normalized = normalizeNavLayout({
    pluginsHidden: ['plugins.stats', 'plugins.stats', 'plugins.filter', 'unknown', 42, null],
  });
  assert.deepEqual(normalized.pluginsHidden, ['plugins.stats', 'plugins.filter']);
  assert.deepEqual(normalized.dashboardHidden, []);
  for (const id of normalized.pluginsHidden) {
    assert.ok(PLUGINS_WIDGET_IDS.includes(id));
  }
  assert.deepEqual([...PLUGINS_WIDGET_IDS], ['plugins.toolbar', 'plugins.stats', 'plugins.filter']);
});

test('总览组件隐藏配置：白名单覆盖所有统计卡、连接区和监控/系统信息卡', () => {
  for (const id of [
    'stat.listen', 'stat.connected', 'stat.plugins', 'stat.loaded',
    'connections',
    'monitor.cpu', 'monitor.mem', 'monitor.disk',
    'info.os', 'info.cpu', 'info.sysUptime', 'info.runtime',
  ]) {
    assert.ok(DASHBOARD_WIDGET_IDS.includes(id), `缺少白名单 ${id}`);
  }
});
