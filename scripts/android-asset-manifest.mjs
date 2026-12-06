import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Android assets 完整性清单生成器。
 *
 * 从 android-build.mjs 的 prepareAssets() 抽出，仅服务于 Android 打包链。
 * 桌面 exe / Win-Linux 便携版打包脚本不引用本模块，互不影响。
 *
 * 输出契约（与抽离前逐字节一致）：
 *  - lines：按固定顺序排列的 "<sha256>  <相对路径>"，含全部资源文件
 *  - versionStamp：sha256(lines.join('\n')).slice(0, 16)
 *  - 排除上一轮残留的清单与版本戳，避免自我哈希
 *
 * 相对原实现的唯一变化：同步逐文件哈希改为有限并发读取。
 * 行序由 walk 固定、由 index 回填，因此 lines 与 versionStamp 结果不变，
 * Android_ResourceManager 的校验行为完全不受影响。
 */

const EXCLUDED = new Set(['Android_manifest.sha256', 'Android_asset-version.txt']);

/** 递归收集相对路径，顺序固定（与抽离前一致） */
function collectFiles(assetsDir) {
  const files = [];
  (function walk(dir, prefix = '') {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (fs.statSync(full).isDirectory()) walk(full, rel);
      else files.push(rel);
    }
  })(assetsDir);
  return files;
}

/**
 * @param {string} assetsDir 资源根目录
 * @param {{ onProgress?: (done: number, total: number) => void, concurrency?: number }} [options]
 * @returns {Promise<{ lines: string[], versionStamp: string }>}
 */
export async function generateAssetManifest(assetsDir, options = {}) {
  const { onProgress, concurrency = 64 } = options;
  const targets = collectFiles(assetsDir).filter((rel) => !EXCLUDED.has(rel));
  const lines = new Array(targets.length);

  let cursor = 0;
  let done = 0;
  async function worker() {
    for (;;) {
      const index = cursor++;
      if (index >= targets.length) return;
      const rel = targets[index];
      const buf = await fsp.readFile(path.join(assetsDir, rel));
      // 按 index 回填，保证行序与同步实现完全一致
      lines[index] = `${crypto.createHash('sha256').update(buf).digest('hex')}  ${rel}`;
      done += 1;
      if (onProgress) onProgress(done, targets.length);
    }
  }

  const workers = Math.max(1, Math.min(concurrency, targets.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));

  const versionStamp = crypto.createHash('sha256')
    .update(lines.join('\n'))
    .digest('hex')
    .slice(0, 16);
  return { lines, versionStamp };
}
