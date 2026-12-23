import fs from 'node:fs';
import path from 'node:path';
import { ArchiveCancelledError } from './archive.js';

export interface DirOpLogger {
  warn(message: string, error?: unknown): void;
}

export interface MoveDirOptions {
  overwrite: boolean;
  logger: DirOpLogger;
  /** 取消信号：目录复制/删除过程中每次让出前检查 */
  signal?: AbortSignal;
  /** 整体硬超时（毫秒），缺省不限时 */
  timeoutMs?: number;
  /** 复制阶段已处理文件数（总数为 0=未知） */
  onProgress?: (done: number, total: number) => void;
}

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: string }).code)
    : '';
}

function isRetryable(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTEMPTY';
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

const MOVE_STEP_TIMEOUT_MESSAGE = '移动插件目录超时，已中止安装';

/**
 * 移动插件目录（覆盖安装时先清目标再搬入）。
 *
 * 与旧实现的关键区别：删除目标、回退复制、清理源目录全部走异步 API 并逐条目
 * 检查取消/超时，复制过程每次 await 都让出事件循环——旧实现整段 `rmSync` /
 * `renameSync` / `copyTreeSync` 同步跑完，Android FUSE 与机械盘上几千个文件
 * 会把 Node 事件循环彻底占死，进度轮询、界面、日志全部停摆，表现为卡在「安装中」。
 */
export async function moveDirectorySafe(
  sourceDir: string,
  targetDir: string,
  opts: MoveDirOptions,
): Promise<void> {
  const deadline = opts.timeoutMs && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : Infinity;
  const check = () => {
    if (opts.signal?.aborted) throw new ArchiveCancelledError();
    if (Date.now() > deadline) throw new Error(MOVE_STEP_TIMEOUT_MESSAGE);
  };

  if (!opts.overwrite && fs.existsSync(targetDir)) {
    throw new Error(`目标目录已存在：${targetDir}`);
  }

  if (opts.overwrite) {
    for (let attempt = 0; attempt < 6; attempt++) {
      check();
      try {
        if (fs.existsSync(targetDir)) {
          await fs.promises.rm(targetDir, { recursive: true, force: true });
        }
        break;
      } catch (error) {
        if (attempt === 5 || !isRetryable(error)) throw error;
        await sleep(120 * (attempt + 1));
      }
    }
  }

  check();
  try {
    await fs.promises.rename(sourceDir, targetDir);
    return;
  } catch (renameError) {
    try {
      await copyTreeAsync(sourceDir, targetDir, check, opts.onProgress);
    } catch (copyError) {
      if (copyError instanceof ArchiveCancelledError) throw copyError;
      if (copyError instanceof Error && copyError.message === MOVE_STEP_TIMEOUT_MESSAGE) throw copyError;
      throw renameError instanceof Error ? renameError : copyError;
    }
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    check();
    try {
      if (fs.existsSync(sourceDir)) {
        await fs.promises.rm(sourceDir, { recursive: true, force: true });
      }
      return;
    } catch (error) {
      if (attempt === 5) {
        opts.logger.warn(`[PluginDir] 已复制到目标，清理源目录失败: ${sourceDir}`, error);
        return;
      }
      if (!isRetryable(error)) {
        opts.logger.warn(`[PluginDir] 清理源目录失败: ${sourceDir}`, error);
        return;
      }
      await sleep(120 * (attempt + 1));
    }
  }
}

/**
 * 异步递归复制目录：每处理一个条目就回到事件循环（await），每 32 个文件额外
 * 让出一次，取消/超时检查穿插其中。符号链接按指向目标处理（与 copyTreeSync 同语义）。
 */
async function copyTreeAsync(
  src: string,
  dest: string,
  check: () => void,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  let copied = 0;
  const walk = async (from: string, to: string): Promise<void> => {
    check();
    await fs.promises.mkdir(to, { recursive: true });
    const ents = await fs.promises.readdir(from, { withFileTypes: true });
    for (const ent of ents) {
      check();
      const s = path.join(from, ent.name);
      const d = path.join(to, ent.name);
      if (ent.isDirectory()) {
        await walk(s, d);
        continue;
      }
      if (ent.isSymbolicLink()) {
        let st: fs.Stats | null = null;
        try { st = await fs.promises.stat(s); } catch { continue; }
        if (st.isDirectory()) await walk(s, d);
        else if (st.isFile()) {
          await fs.promises.copyFile(s, d);
          copied += 1;
          onProgress?.(copied, 0);
        }
        continue;
      }
      if (ent.isFile()) {
        await fs.promises.copyFile(s, d);
        copied += 1;
        onProgress?.(copied, 0);
        if (copied % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  };
  await walk(src, dest);
}
