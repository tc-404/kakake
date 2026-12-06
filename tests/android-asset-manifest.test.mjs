import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { generateAssetManifest } from '../scripts/android-asset-manifest.mjs';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-manifest-'));
  const files = {
    'package.json': '{"name":"kakake","version":"0.7.1-beta.1"}',
    'packages/server/main.mjs': 'console.log("server");',
    'packages/web/dist/index.html': '<html></html>',
    'node_modules/foo/index.js': 'module.exports = 1;',
    '使用教程/用户协议.md': '# 用户协议',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  // 上一轮构建残留：必须被排除，否则会自我哈希导致清单不稳定
  fs.writeFileSync(path.join(root, 'Android_manifest.sha256'), 'stale\n');
  fs.writeFileSync(path.join(root, 'Android_asset-version.txt'), 'stale');
  return { root, files };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

test('清单覆盖全部资源文件，且每行哈希与文件内容一致', async () => {
  const { root, files } = makeFixture();
  try {
    const { lines } = await generateAssetManifest(root);
    const expected = Object.entries(files).map(([rel, content]) => `${sha256(content)}  ${rel}`).sort();
    assert.deepEqual(lines.sort(), expected);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('上一轮残留的清单与版本戳不进入本次清单', async () => {
  const { root } = makeFixture();
  try {
    const { lines } = await generateAssetManifest(root);
    assert.equal(lines.some((line) => line.includes('Android_manifest.sha256')), false);
    assert.equal(lines.some((line) => line.includes('Android_asset-version.txt')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('版本戳由全部清单行派生，包含非校验文件（node_modules / 教程）', async () => {
  const { root, files } = makeFixture();
  try {
    const before = (await generateAssetManifest(root)).versionStamp;
    // 只改一个 Kotlin 侧不校验的文件，版本戳也必须变，否则 APK 更新会跳过解压拿到旧资源
    fs.writeFileSync(path.join(root, 'node_modules/foo/index.js'), 'module.exports = 2;');
    const after = (await generateAssetManifest(root)).versionStamp;
    assert.notEqual(after, before);

    const { lines } = await generateAssetManifest(root);
    const expectedStamp = sha256(lines.join('\n')).slice(0, 16);
    assert.equal(after, expectedStamp);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('生成过程上报进度，最后一个事件等于文件总数', async () => {
  const { root, files } = makeFixture();
  try {
    const events = [];
    await generateAssetManifest(root, { onProgress: (done, total) => events.push([done, total]) });
    assert.ok(events.length > 0, '必须上报进度，静默遍历会让打包看起来卡死');
    const [lastDone, lastTotal] = events.at(-1);
    assert.equal(lastDone, lastTotal);
    assert.equal(lastTotal, Object.keys(files).length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
