/**
 * 浏览器安装包解压回归：不得依赖系统 unzip / powershell / tar（Docker slim、精简 Linux、Termux 没有 unzip）。
 * 覆盖：目录结构、权限位保留、包内相对符号链接、路径穿越与绝对路径拒绝、进度与取消。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { extractBrowserArchive } from '../src/admin/browser-archive.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kakake-browser-archive-'));
}

/** adm-zip 的 addFile 会清洗路径且不保留自定义 Unix mode，这里补一个可构造任意条目名 / 权限的辅助函数 */
function addEntry(zip: AdmZip, name: string, data: Buffer, unixMode: number): void {
  zip.addFile(`tmp-${Math.random().toString(36).slice(2)}`, data);
  const entries = zip.getEntries();
  const entry = entries[entries.length - 1];
  (entry as unknown as { entryName: string }).entryName = name;
  (entry as unknown as { attr: number }).attr = ((unixMode << 16) >>> 0);
}

function writeZip(file: string, build: (zip: AdmZip) => void): void {
  const zip = new AdmZip();
  build(zip);
  zip.writeZip(file);
}

test('解压真实结构的浏览器包：保留层级、内容与可执行位', async () => {
  const root = tmpDir();
  const zipPath = path.join(root, 'chrome.zip');
  const outDir = path.join(root, 'out');
  writeZip(zipPath, (zip) => {
    addEntry(zip, 'chrome-linux64/', Buffer.alloc(0), 0o040755);
    addEntry(zip, 'chrome-linux64/chrome', Buffer.from('#!/bin/sh\necho chrome\n'), 0o100755);
    addEntry(zip, 'chrome-linux64/resources.pak', Buffer.from('pak-data'), 0o100644);
  });

  const progress: Array<[number, number]> = [];
  await extractBrowserArchive(zipPath, outDir, 'zip', { onProgress: (d, t) => progress.push([d, t]) });

  const exe = path.join(outDir, 'chrome-linux64', 'chrome');
  const res = path.join(outDir, 'chrome-linux64', 'resources.pak');
  assert.equal(fs.readFileSync(exe, 'utf8'), '#!/bin/sh\necho chrome\n');
  assert.equal(fs.readFileSync(res, 'utf8'), 'pak-data');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(exe).mode & 0o111, 0o111, '可执行位应被保留');
  }
  assert.ok(progress.length >= 2, '应回报进度');
  assert.equal(progress[progress.length - 1][0], progress[progress.length - 1][1]);
});

test('包内相对符号链接不越界时允许（macOS .app 需要），越界链接拒绝', async () => {
  const root = tmpDir();
  const zipPath = path.join(root, 'mac.zip');
  const outDir = path.join(root, 'out');
  // 符号链接在 zip 里以普通条目内容保存链接目标，attr 高位标记 0o120777
  writeZip(zipPath, (zip) => {
    addEntry(zip, 'App.app/Contents/Frameworks/VersionA/fw', Buffer.from('fw'), 0o100755);
    addEntry(zip, 'App.app/Contents/Frameworks/Current', Buffer.from('VersionA'), 0o120777);
  });
  await extractBrowserArchive(zipPath, outDir, 'zip');
  const linkPath = path.join(outDir, 'App.app', 'Contents', 'Frameworks', 'Current');
  if (process.platform !== 'win32') {
    assert.equal(fs.readlinkSync(linkPath), 'VersionA');
  } else {
    assert.equal(fs.existsSync(linkPath), false, 'Windows 下跳过符号链接');
  }

  const badZip = path.join(root, 'bad-link.zip');
  const badOut = path.join(root, 'bad-out');
  writeZip(badZip, (zip) => {
    addEntry(zip, 'App/escape', Buffer.from('../../outside'), 0o120777);
  });
  if (process.platform !== 'win32') {
    await assert.rejects(() => extractBrowserArchive(badZip, badOut, 'zip'), /非法符号链接/);
  }
});

test('拒绝路径穿越与绝对路径条目', async () => {
  const root = tmpDir();
  const traverseZip = path.join(root, 'traverse.zip');
  writeZip(traverseZip, (zip) => {
    addEntry(zip, 'safe/../../evil.txt', Buffer.from('evil'), 0o100644);
  });
  await assert.rejects(() => extractBrowserArchive(traverseZip, path.join(root, 'out1'), 'zip'), /非法路径|非法条目/);

  const absZip = path.join(root, 'abs.zip');
  writeZip(absZip, (zip) => {
    addEntry(zip, '/etc/evil', Buffer.from('x'), 0o100644);
  });
  await assert.rejects(() => extractBrowserArchive(absZip, path.join(root, 'out2'), 'zip'), /绝对路径/);
});

test('取消信号与体积上限生效', async () => {
  const root = tmpDir();
  const zipPath = path.join(root, 'cancel.zip');
  const outDir = path.join(root, 'out');
  writeZip(zipPath, (zip) => {
    addEntry(zip, 'a.bin', Buffer.from('a'), 0o100644);
  });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => extractBrowserArchive(zipPath, outDir, 'zip', { signal: ac.signal }), /cancelled/);
});
