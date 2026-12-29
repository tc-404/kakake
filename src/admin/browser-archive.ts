import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';

/**
 * 浏览器安装包解压（纯 Node 实现，不依赖系统 unzip / powershell / tar 命令）。
 *
 * 背景：旧实现直接 spawn 系统的 `unzip`（POSIX）/ `powershell Expand-Archive`（Windows），
 * 官方 Docker 镜像 node:24-bookworm-slim、精简 Linux 服务器、Termux 等环境没有 unzip，
 * 安装到解压阶段直接报 `spawn unzip ENOENT`。
 *
 * 这里改用项目已有的 adm-zip 逐条目安全解压：
 * - 拒绝绝对路径与 `..` 穿越；
 * - 保留 Unix 权限位（Chrome 的 chrome / crashpad 等可执行文件需要 0755）；
 * - 允许包内相对符号链接（macOS 的 .app / Framework 目录结构需要），但目标必须仍在解压目录内；
 * - 按条目异步写盘并定期让出事件循环，避免大包解压卡死安装进度轮询。
 */

export interface BrowserExtractOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

const MAX_ENTRIES = 30000;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;

function safeJoin(baseDir: string, entryName: string): string {
  const cleaned = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(baseDir, cleaned);
  const baseResolved = path.resolve(baseDir);
  if (target !== baseResolved && !target.startsWith(baseResolved + path.sep)) {
    throw new Error(`安装包内存在非法路径：${entryName}`);
  }
  return target;
}

function readEntryData(entry: AdmZip.IZipEntry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const e = entry as unknown as {
      getDataAsync?: (cb: (buf: Buffer, err?: Error) => void) => void;
      getData: () => Buffer;
    };
    if (typeof e.getDataAsync === 'function') {
      e.getDataAsync((buf, err) => (err ? reject(err) : resolve(buf)));
      return;
    }
    try {
      resolve(e.getData());
    } catch (err) {
      reject(err);
    }
  });
}

async function extractZip(archive: string, targetDir: string, opts: BrowserExtractOptions): Promise<void> {
  const zip = new AdmZip(archive);
  const entries = zip.getEntries();
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`安装包条目过多（${entries.length} 个），已中止解压`);
  }

  // 预检：声明的解压后大小合计超限直接拒绝
  let declaredTotal = 0;
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const declared = Number((entry.header as unknown as { size?: number } | undefined)?.size ?? 0);
    if (!Number.isFinite(declared) || declared <= 0) continue;
    if (declared > MAX_ENTRY_BYTES) throw new Error('安装包解压体积超限，已中止解压');
    declaredTotal += declared;
    if (declaredTotal > MAX_TOTAL_BYTES) throw new Error('安装包解压体积超限，已中止解压');
  }

  const total = entries.length;
  const isWin = process.platform === 'win32';
  let done = 0;
  let writtenBytes = 0;

  for (const entry of entries) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    done += 1;

    const rawName = String(entry.entryName ?? '').replace(/\\/g, '/');
    if (!rawName || rawName.includes('\0')) {
      throw new Error('安装包内存在非法条目名，已中止解压');
    }
    if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
      throw new Error(`安装包内含绝对路径条目：${rawName}`);
    }
    const target = safeJoin(targetDir, rawName);

    const mode = (Number(entry.attr) >>> 16) & 0xffff;
    const kind = mode & 0xf000;
    const fileName = rawName.endsWith('/') || entry.isDirectory;
    const isDir = fileName || kind === 0x4000;
    const isRegular = kind === 0x8000 || kind === 0;
    const isSymlink = kind === 0xa000;

    if (isDir) {
      fs.mkdirSync(target, { recursive: true });
      opts.onProgress?.(done, total);
      continue;
    }

    if (isSymlink) {
      const data = await readEntryData(entry);
      const linkTarget = data.toString('utf8').trim();
      // 只接受指向解压目录内部的相对链接；Windows 下直接跳过（官方 Windows 包不含符号链接）
      const linkIsSafe = !!linkTarget && !path.isAbsolute(linkTarget)
        && (() => {
          const resolved = path.resolve(path.dirname(target), linkTarget);
          const baseResolved = path.resolve(targetDir);
          return resolved === baseResolved || resolved.startsWith(baseResolved + path.sep);
        })();
      if (!isWin && linkIsSafe) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
        fs.symlinkSync(linkTarget, target);
      } else if (!isWin) {
        // 官方包理论上不会出现；指向包外的链接一律拒绝，防止越界写入
        throw new Error(`安装包内含非法符号链接：${rawName} -> ${linkTarget}`);
      }
      opts.onProgress?.(done, total);
      continue;
    }

    if (!isRegular) {
      throw new Error(`安装包内含不支持的文件类型：${rawName}`);
    }

    const data = await readEntryData(entry);
    writtenBytes += data.length;
    if (data.length > MAX_ENTRY_BYTES || writtenBytes > MAX_TOTAL_BYTES) {
      throw new Error('安装包解压体积超限，已中止解压');
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, data);

    // 保留 Unix 可执行位（Chrome 的主程序 / crashpad handler / 辅助工具都需要）
    const perm = mode & 0o777;
    if (!isWin && perm) {
      try { fs.chmodSync(target, perm | 0o600); } catch { /* ignore */ }
    }

    opts.onProgress?.(done, total);
    // 每 12 个条目让出一次事件循环，避免解压大包时进度轮询 / 日志全部卡住
    if (done % 12 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

async function extractTarGz(archive: string, targetDir: string, opts: BrowserExtractOptions): Promise<void> {
  const tar = await import('tar');
  let entries = 0;
  let totalBytes = 0;
  await tar.x({
    file: archive,
    cwd: targetDir,
    filter: (p, st) => {
      if (opts.signal?.aborted) throw new Error('cancelled');
      const s = st as unknown as { size?: number; type?: string };
      // 浏览器安装包不使用 tar.gz；仍按安全口径只解普通文件与目录
      if (s.type === 'SymbolicLink' || s.type === 'Link') return false;
      entries += 1;
      if (entries > MAX_ENTRIES) throw new Error('安装包条目过多，已中止解压');
      totalBytes += s.size ?? 0;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('安装包解压体积超限，已中止解压');
      if (entries % 16 === 0) opts.onProgress?.(entries, 0);
      return true;
    },
  });
  opts.onProgress?.(entries, entries);
}

/** 解压浏览器安装包到 targetDir（不存在会自动创建） */
export async function extractBrowserArchive(
  archive: string,
  targetDir: string,
  type: 'zip' | 'tar.gz',
  opts: BrowserExtractOptions = {},
): Promise<void> {
  fs.mkdirSync(targetDir, { recursive: true });
  if (type === 'zip') {
    await extractZip(archive, targetDir, opts);
  } else {
    await extractTarGz(archive, targetDir, opts);
  }
}
