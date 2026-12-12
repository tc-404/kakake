import { test } from 'node:test';
import assert from 'node:assert/strict';
// 先加载存储层再拉更新服务：logger ↔ atomic-file 存在循环依赖，入口顺序会影响初始化
import '../src/storage/atomic-file.js';
import {
  compareReleaseVersions,
  detectChannel,
  resolveCurrentChannel,
  resolveUpdateTrack,
  type VersionChannel,
  type VersionInfo,
} from '../src/admin/update-check.service.js';

/**
 * 版本通道规则：
 * 1. alpha / beta / rc 属于预发布，正式版用户只跟正式版，预发布不得点亮 NEW。
 * 2. 已安装预发布版的用户继续跟预发布通道（beta.2 对 beta.1 算更新）。
 * 3. 比较必须认语义化预发布顺序：0.6.9-beta.1 < 0.6.9，
 *    而不是把 -beta.1 的 .1 当成第四段数字（旧实现因此把 beta 当成更新）。
 */

function rel(version: string, channel: VersionChannel = detectChannel(version)): VersionInfo {
  return { version, tag: version, name: version, url: '', publishedAt: '', channel };
}

test('detectChannel：识别 alpha / beta / rc，正式版不受 “source” 里的 rc 干扰', () => {
  assert.equal(detectChannel('0.6.9'), 'stable');
  assert.equal(detectChannel('v0.6.9'), 'stable');
  assert.equal(detectChannel('0.6.9-beta.1'), 'beta');
  assert.equal(detectChannel('0.7.0-rc2'), 'rc');
  assert.equal(detectChannel('0.7.0-alpha'), 'alpha');
  assert.equal(detectChannel('0.6.9-source'), 'stable');
  // GitHub 的 prerelease 标记兜底：tag 里没有通道词也按预发布处理
  assert.equal(detectChannel('0.7.0-preview.1', true), 'beta');
});

test('detectChannel：beta 笔误 / 未知预发布不得落回 stable', () => {
  // 常见 beta 笔误按 beta 处理，避免 0.6.9-bata.2 被当成 LTS
  assert.equal(detectChannel('0.6.9-bata.2'), 'beta');
  assert.equal(detectChannel('0.6.9-betta.1'), 'beta');
  // 认不出的预发布后缀：中性 unknown，界面显示 PRE，不再是 stable
  assert.equal(detectChannel('0.6.9-bta.2'), 'unknown');
  assert.equal(detectChannel('0.6.9-preview.1'), 'unknown');
  // GitHub 的 prerelease 标记仍兜底为 beta
  assert.equal(detectChannel('0.6.9-preview.1', true), 'beta');
  // 已知构建形态仍是正式版
  assert.equal(detectChannel('0.6.9-source'), 'stable');
  assert.equal(detectChannel('0.6.9-portable'), 'stable');
  assert.equal(detectChannel('0.6.9+build.7'), 'stable');
});

test('compareReleaseVersions：预发布顺序与数字大小', () => {
  assert.ok(compareReleaseVersions('0.6.9-beta.1', '0.6.9') < 0);
  assert.ok(compareReleaseVersions('0.7.0-alpha.1', '0.6.9') > 0);
  assert.ok(compareReleaseVersions('0.7.0-alpha.1', '0.7.0-beta.1') < 0);
  assert.ok(compareReleaseVersions('0.7.0-beta.1', '0.7.0-rc.1') < 0);
  assert.ok(compareReleaseVersions('0.7.0-rc.1', '0.7.0') < 0);
  assert.ok(compareReleaseVersions('0.7.0-beta.2', '0.7.0-beta.10') < 0);
  assert.ok(compareReleaseVersions('0.6.10', '0.6.9') > 0);
  assert.equal(compareReleaseVersions('0.7.0', '0.7.0'), 0);
  assert.equal(compareReleaseVersions('v0.7.0', '0.7.0'), 0);
});

test('正式版 0.6.9：同核心的 0.6.9-beta.1 不算更新（旧实现会误报 NEW）', () => {
  const versions = [rel('0.6.9'), rel('0.6.9-beta.1'), rel('0.6.8')];
  const track = resolveUpdateTrack('0.6.9', versions);
  assert.equal(track.hasUpdate, false);
  assert.equal(track.hasPrerelease, false);
  assert.equal(track.latestPrerelease?.version, '0.6.9-beta.1');
});

test('正式版 0.6.8：只有更高的 beta 时只做预发布提示，不算正式更新', () => {
  const versions = [rel('0.6.9-beta.1'), rel('0.6.8')];
  const track = resolveUpdateTrack('0.6.8', versions);
  assert.equal(track.hasUpdate, false);
  assert.equal(track.hasPrerelease, true);
  assert.equal(track.applicable?.version, '0.6.8');
  assert.equal(track.applicable?.channel, 'stable');
  assert.equal(track.latestPrerelease?.version, '0.6.9-beta.1');
});

test('正式版同时有 0.6.9 正式版与 0.6.9-beta.2：跟正式版', () => {
  const versions = [rel('0.6.9'), rel('0.6.9-beta.2'), rel('0.6.8')];
  const track = resolveUpdateTrack('0.6.8', versions);
  assert.equal(track.hasUpdate, true);
  assert.equal(track.applicable?.version, '0.6.9');
  assert.equal(track.applicable?.channel, 'stable');
});

test('已安装 beta：更高的 beta 算更新（继续跟预发布通道）', () => {
  const versions = [rel('0.6.9-beta.2'), rel('0.6.8')];
  const track = resolveUpdateTrack('0.6.9-beta.1', versions);
  assert.equal(track.hasUpdate, true);
  assert.equal(track.applicable?.version, '0.6.9-beta.2');
  assert.equal(track.applicable?.channel, 'beta');
});

test('已安装 beta：同核心正式版发布后优先提示正式版', () => {
  const versions = [rel('0.6.9'), rel('0.6.9-beta.2')];
  const track = resolveUpdateTrack('0.6.9-beta.1', versions);
  assert.equal(track.hasUpdate, true);
  assert.equal(track.applicable?.version, '0.6.9');
  assert.equal(track.applicable?.channel, 'stable');
});

test('当前版本号无后缀即正式版：同核心只有预发布也不冒充 beta', () => {
  // 开发中正式版本号（如 0.7.1）在仓库同核心尚未发布正式版、只有 beta 时，
  // 不能被误判成 BETA。真实 beta 包的 tag 由 getCurrentVersion 从 build-info 补出，
  // 会以 -beta/-rc 后缀走 detectChannel，不依赖这里反推。
  const versions = [rel('0.6.9-beta.1'), rel('0.6.8')];
  assert.equal(resolveCurrentChannel('0.6.9', versions), 'stable');
  assert.equal(resolveCurrentChannel('0.7.1', [rel('0.7.1-beta.2'), rel('0.7.0')]), 'stable');
});

test('显式通道会改变跟踪范围：稳定通道忽略 0.7.0-beta.1，beta 通道接受', () => {
  const versions = [rel('0.7.0-beta.1'), rel('0.6.8')];
  assert.equal(resolveUpdateTrack('0.6.9', versions).hasUpdate, false);
  const betaTrack = resolveUpdateTrack('0.6.9', versions, 'beta');
  assert.equal(betaTrack.hasUpdate, true);
  assert.equal(betaTrack.applicable?.channel, 'beta');
});

test('当前版本号无后缀，但同核心有正式版：不冒充预发布', () => {
  const versions = [rel('0.6.9'), rel('0.6.9-beta.1')];
  assert.equal(resolveCurrentChannel('0.6.9', versions), 'stable');
});

test('版本号自带 beta/rc 时以字符串为准', () => {
  assert.equal(resolveCurrentChannel('0.6.9-beta.2', [rel('0.6.9')]), 'beta');
  assert.equal(resolveCurrentChannel('0.6.9-rc.1', []), 'rc');
});

test('0.6.9-bata.2 这类笔误不产生稳定版更新', () => {
  const versions = [rel('0.6.9-bata.2'), rel('0.6.9-beta.2')];
  const track = resolveUpdateTrack('0.6.9-beta.2', versions);
  assert.equal(track.hasUpdate, false);
  assert.equal(compareReleaseVersions('0.6.9-bata.2', '0.6.9-beta.2'), 0);
});

test('未知预发布通道不会被当成正式版更新', () => {
  const versions = [rel('0.7.0-bta.2'), rel('0.6.9')];
  const track = resolveUpdateTrack('0.6.9', versions);
  assert.equal(track.hasUpdate, false);
  assert.equal(track.hasPrerelease, true);
  assert.equal(track.latestPrerelease?.channel, 'unknown');
  assert.ok(compareReleaseVersions('0.7.0-bta.2', '0.6.9') > 0);
  assert.ok(compareReleaseVersions('0.7.0-bta.2', '0.7.0') < 0);
});

test('beta 用户遇到更高 core 的未知预发布：按预发布更新，不标 stable', () => {
  const track = resolveUpdateTrack('0.6.9-beta.2', [rel('0.7.0-bta.2')]);
  assert.equal(track.hasUpdate, true);
  assert.equal(track.applicable?.channel, 'unknown');
});

test('当前版本是笔误/未知预发布时，resolveCurrentChannel 不冒充 stable', () => {
  assert.equal(resolveCurrentChannel('0.6.9-bata.2', []), 'beta');
  assert.equal(resolveCurrentChannel('0.6.9-bta.2', []), 'unknown');
});
