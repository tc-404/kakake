import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_DIR = path.join(ROOT, '.build-lock');
const OWNER_FILE = path.join(LOCK_DIR, 'owner.json');
const STALE_MS = 6 * 60 * 60 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function readOwner() {
  try {
    return JSON.parse(fs.readFileSync(OWNER_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function removeLock(force = false) {
  try {
    const owner = readOwner();
    // 锁目录被别的新进程接管时，旧进程退出不能误删；
    // 但确认是死锁（PID 已退出 / 超时）后必须强制清掉，否则 mkdir 会一直 EEXIST。
    if (!force && owner && owner.pid !== process.pid) return;
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  } catch { /* ignore */ }
}

/**
 * 两个打包脚本共用的互斥锁：Android 与 Windows/Linux 便携包同时跑会
 * 争用 packages/web/dist 与 packages/server/main.mjs，必须串行。
 */
export function acquireBuildLock(label) {
  try {
    fs.mkdirSync(LOCK_DIR);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const owner = readOwner();
    const stale = !owner
      || !pidAlive(owner.pid)
      || (Date.now() - Number(owner.at || 0)) > STALE_MS;
    if (!stale) {
      throw new Error(
        `已有打包任务在运行（${owner?.label || '未知任务'}，PID ${owner?.pid ?? '?'}）。请等它结束后再打包。`,
      );
    }
    removeLock(true);
    fs.mkdirSync(LOCK_DIR);
  }

  fs.writeFileSync(OWNER_FILE, JSON.stringify({
    label, pid: process.pid, at: Date.now(),
  }, null, 2));

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    removeLock();
  };
  process.on('exit', release);
  return release;
}
