import fs from 'node:fs';
import path from 'node:path';
import { spawnSync as nodeSpawnSync } from 'node:child_process';

/**
 * 增量复制目录树。
 *
 * 背景：Android 打包每轮都会把 2 万个 node_modules 文件重拷一遍，
 * Windows 上元数据遍历约 12ms/文件，单这一项就是几分钟。
 * 这里按 size + mtimeMs 判定文件是否变化，未变则跳过；
 * 任一变化都会重新复制，因此不会漏掉任何依赖升级或内容改动。
 *
 * 与 fs.cpSync(recursive, force) 的行为差异只有一处：目标存在且未变时不重写。
 * filter 语义与 fs.cpSync 一致（返回 false 的条目跳过）。
 */
export function copyTreeIncremental(src, dest, options = {}) {
  const { filter, onProgress } = options;
  const stat = { copied: 0, skipped: 0, excluded: 0, errors: 0 };
  if (!fs.existsSync(src)) return stat;
  fs.mkdirSync(dest, { recursive: true });

  function walk(from, to) {
    for (const name of fs.readdirSync(from).sort()) {
      const s = path.join(from, name);
      const d = path.join(to, name);
      if (filter && filter(s, d) === false) {
        stat.excluded++;
        continue;
      }
      const st = fs.lstatSync(s);
      if (st.isDirectory()) {
        fs.mkdirSync(d, { recursive: true });
        walk(s, d);
        continue;
      }
      if (st.isSymbolicLink()) {
        // 软链按链接本身复制，不跟随（与 fs.cpSync 默认一致）
        let same = false;
        try {
          const dt = fs.lstatSync(d);
          same = dt.isSymbolicLink() && fs.readlinkSync(d) === fs.readlinkSync(s);
        } catch { /* 目标不存在 */ }
        if (same) {
          stat.skipped++;
        } else {
          try {
            fs.rmSync(d, { force: true, recursive: true });
            fs.symlinkSync(fs.readlinkSync(s), d);
            stat.copied++;
          } catch {
            stat.errors++;
          }
        }
        continue;
      }
      if (!st.isFile()) continue;

      let same = false;
      try {
        const dt = fs.statSync(d);
        // Windows 文件系统时间戳精度有限（NTFS 100ns，部分驱动更粗），
        // utimesSync 回写后 mtimeMs 可能有亚毫秒漂移，用 1ms 容差比较。
        same = dt.isFile()
          && dt.size === st.size
          && Math.abs(dt.mtimeMs - st.mtimeMs) < 1;
      } catch { /* 目标不存在或不可读 */ }
      if (same) {
        stat.skipped++;
        continue;
      }
      try {
        // preserveTimestamps 保证第二轮 mtime 与源一致，增量判定才成立。
        fs.copyFileSync(s, d);
        fs.utimesSync(d, st.atime, st.mtime);
        stat.copied++;
      } catch {
        stat.errors++;
      }
      if (onProgress && (stat.copied + stat.skipped) % 2000 === 0) {
        onProgress(stat.copied, stat.skipped);
      }
    }
  }

  walk(src, dest);
  return stat;
}

/**
 * 从 package-lock.json 读出所有 dev 包的顶层名字。
 *
 * lockfile 里每个条目都带 dev 标记，包含 devDependencies 的传递闭包，
 * 比只查 package.json 顶层可靠（electron-winstaller 就是 electron-builder 的传递依赖）。
 * 一旦这类包被当运行时依赖复制进 assets，APK 会凭空多出 400MB Windows 二进制。
 */
export function readDevTopLevel(lockPath, prodDeps = {}) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const dev = new Set();
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!meta.dev) continue;
    const m = key.match(/^node_modules\/(.+)$/);
    if (!m) continue;
    // 顶层包：路径中不再含 node_modules
    const pkg = m[1];
    if (pkg.includes('node_modules/')) continue;
    dev.add(pkg.split('/').slice(0, pkg.startsWith('@') ? 2 : 1).join('/'));
  }
  // scope 包在 node_modules 顶层是目录名（@scope），而 lockfile 键是 @scope/pkg。
  // 只有 scope 下所有条目都是 dev 时，才把 scope 目录整体判为 dev。
  const everyInScopeIsDev = new Set();
  const scoped = new Map();
  for (const name of dev) {
    if (!name.startsWith('@')) continue;
    const scope = name.split('/')[0];
    if (!scoped.has(scope)) scoped.set(scope, []);
    scoped.get(scope).push(name);
  }
  const allTop = new Set(Object.keys(lock.packages || {})
    .map(k => k.match(/^node_modules\/(.+)$/)?.[1])
    .filter(Boolean));
  for (const [scope, members] of scoped) {
    const scopeMembers = [...allTop].filter(n => n.startsWith(`${scope}/`));
    if (scopeMembers.length > 0 && scopeMembers.every(n => dev.has(n))) {
      everyInScopeIsDev.add(scope);
    }
  }
  for (const scope of everyInScopeIsDev) dev.add(scope);

  // package.json 显式声明的生产依赖优先：lockfile 在依赖交叉时可能误标 dev。
  for (const name of Object.keys(prodDeps)) dev.delete(name);
  for (const name of Object.keys(prodDeps)) {
    if (name.startsWith('@')) dev.delete(name.split('/')[0]);
  }
  return dev;
}

/**
 * 清掉目标目录中源码侧已不存在的顶层条目，防止旧包残留进 APK。
 * 只按顶层名字判断，不递归、不碰保留下来的内容。
 */
export function pruneOrphans(dest, keepNames) {
  if (!fs.existsSync(dest)) return [];
  const wanted = new Set(keepNames);
  const removed = [];
  for (const name of fs.readdirSync(dest)) {
    if (wanted.has(name)) continue;
    fs.rmSync(path.join(dest, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * 下载文件，系统代理失败时回退直连。
 *
 * 部分 Windows 机器残留了指向 127.0.0.1 的坏代理配置，curl 会瞬间失败；
 * 此时 --noproxy '*' 直连通常可用。两种方式都失败则抛错，绝不静默跳过。
 */
export function ensureDownloaded({ url, dest, spawn = nodeSpawnSync, log = () => {} }) {
  if (fs.existsSync(dest) && fs.statSync(dest).size >= 1000) return 'cache';
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const base = ['-fL', '--retry', '2', '--max-time', '60', '-o', dest];
  const attempts = [
    { args: [...base, url], tag: '系统代理' },
    { args: [...base, '--noproxy', '*', url], tag: '直连' },
  ];

  let lastErr = '';
  for (const attempt of attempts) {
    let r;
    try {
      r = spawn('curl', attempt.args, { stdio: 'inherit' });
    } catch (e) {
      lastErr = e.message;
      continue;
    }
    if (r.error) {
      lastErr = r.error.message;
      continue;
    }
    if (r.status === 0 && fs.existsSync(dest) && fs.statSync(dest).size >= 1000) {
      return 'downloaded';
    }
    lastErr = `curl 退出码 ${r.status}`;
    // 失败尝试可能留下残缺文件，清掉再试下一条路径
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
  }
  throw new Error(`下载失败（${lastErr}；代理与直连均不可用）：${url}`);
}
