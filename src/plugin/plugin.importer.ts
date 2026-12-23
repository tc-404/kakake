import fs from 'node:fs';
import path from 'node:path';
import { ArchiveCancelledError, extractArchive } from './archive.js';
import { PATHS } from '../paths.js';
import type { Logger } from '../core/logger.js';
import { PluginLoader } from './plugin.loader.js';
import { moveDirectorySafe } from './plugin-dir-ops.js';
import { toKakakePluginDirName } from './plugin-id.js';
import { isGfPluginDir, toGfPluginDirName } from './gf-plugin-id.js';
import { isWxPluginDir, toWxPluginDirName } from './wx-plugin-id.js';
import { isSsPluginDir, toSsPluginDirName } from './ss-plugin-id.js';
import { isSssxPluginDir, toSssxPluginDirName } from './sssx-plugin-id.js';
import { isKzPluginDir, toKzPluginDirName } from './kz-plugin-id.js';
import { isTgPluginDir, toTgPluginDirName } from './tg-plugin-id.js';
import { writeJsonAtomic } from '../storage/atomic-file.js';

/** 'sssx' = 双生插件：一包代码同时挂 OneBot 与 QQ 官方机器人两条协议；'kz' = 扩展插件：不挂任何连接；'tg' = Telegram Bot */
export type ImportPluginKind = 'kakake' | 'gf' | 'wx' | 'ss' | 'sssx' | 'kz' | 'tg';

/** 导入流程子阶段（供安装进度窗展示） */
export type ImportStage = 'extract' | 'unload' | 'move' | 'validate';

export interface ImportProgress {
  stage: ImportStage;
  /** 解压/复制已处理条目或文件数 */
  done?: number;
  /** 解压总条目数（未知为 0） */
  count?: number;
}

export type ImportProgressFn = (p: ImportProgress) => void;

export interface ImportOptions {
  /** 解压硬超时（默认 5 分钟）；测试可覆写 */
  extractTimeoutMs?: number;
  /** 目录移动/复制硬超时（默认 2 分钟）；测试可覆写 */
  moveTimeoutMs?: number;
}

/** 解压阶段硬超时：正常插件包几秒到几十秒；卡死的解压不能无限占着「安装中」 */
export const IMPORT_EXTRACT_TIMEOUT_MS = 5 * 60_000;
/** 移动/复制阶段硬超时 */
export const IMPORT_MOVE_TIMEOUT_MS = 2 * 60_000;

export interface ImportResult {
  ok: boolean;
  pluginId?: string;
  kind?: ImportPluginKind;
  message: string;
  installPath?: string;
}

/**
 * 覆盖安装前回调：此时已从包里解析出最终 pluginId / kind，但还没删目标目录。
 * 调用方应在这里卸掉运行中实例（plugin_cleanup / 停 worker / 清 require.cache），
 * 否则 Windows 上进程仍持有 plugins/<id> 内文件句柄，删除整目录会 EPERM。
 */
export type BeforePluginOverwrite = (
  pluginId: string,
  kind: ImportPluginKind,
) => Promise<void> | void;

/**
 * 导入 zip 插件包。
 * 根据包名/目录名自动识别：
 * - sssx-plugin- → 双生插件（OneBot + QQ 官方双协议）
 * - TG-plugin- / tg-plugin- / tgbot-plugin- → Telegram Bot 插件
 * - GF- / gf-plugin- → 官方机器人插件
 * - WX- / wx-plugin- / wxbot → 微信机器人插件
 * - ss-plugin- → 其他类型插件
 * - 其余 → OneBot 插件
 */
export class PluginImporter {
  private readonly kakakeLoader: PluginLoader;
  private readonly gfLoader: PluginLoader;
  private readonly wxLoader: PluginLoader;
  private readonly ssLoader: PluginLoader;
  private readonly sssxLoader: PluginLoader;
  private readonly kzLoader: PluginLoader;
  private readonly tgLoader: PluginLoader;

  constructor(
    private readonly logger: Logger,
    private readonly beforeOverwrite?: BeforePluginOverwrite,
  ) {
    this.kakakeLoader = new PluginLoader(PATHS.plugins, PATHS.pluginsStatus, logger);
    this.gfLoader = new PluginLoader(PATHS.plugins, PATHS.gfPluginsStatus, logger, isGfPluginDir);
    this.wxLoader = new PluginLoader(PATHS.plugins, PATHS.wxPluginsStatus, logger, isWxPluginDir);
    this.ssLoader = new PluginLoader(PATHS.plugins, PATHS.ssPluginsStatus, logger, isSsPluginDir);
    this.sssxLoader = new PluginLoader(PATHS.plugins, PATHS.sssxPluginsStatus, logger, isSssxPluginDir);
    this.kzLoader = new PluginLoader(PATHS.plugins, PATHS.kzPluginsStatus, logger, isKzPluginDir);
    this.tgLoader = new PluginLoader(PATHS.plugins, PATHS.tgPluginsStatus, logger, isTgPluginDir);
  }

  async importFromZip(
    zipPath: string,
    signal?: AbortSignal,
    onProgress?: ImportProgressFn,
    opts: ImportOptions = {},
  ): Promise<ImportResult> {
    const tempDir = path.join(PATHS.data, 'tmp', `_extract_${Date.now()}`);
    const throwIfAborted = () => {
      if (signal?.aborted) throw new ArchiveCancelledError();
    };

    try {
      if (signal?.aborted) throw new ArchiveCancelledError();
      fs.mkdirSync(tempDir, { recursive: true });

      // 支持 zip / tar / tar.gz / rar / 7z / xz / bz2 等常见压缩包
      onProgress?.({ stage: 'extract' });
      await extractArchive(zipPath, tempDir, signal, {
        timeoutMs: opts.extractTimeoutMs ?? IMPORT_EXTRACT_TIMEOUT_MS,
        onProgress: (done, count) => onProgress?.({ stage: 'extract', done, count }),
      });
      throwIfAborted();

      const { pluginId: rawId, sourceDir } = this.resolvePluginRoot(tempDir);
      const kind = this.detectKind(rawId, sourceDir);
      const pluginId = kind === 'sssx'
        ? toSssxPluginDirName(rawId)
        : kind === 'gf'
          ? toGfPluginDirName(rawId)
          : kind === 'wx'
            ? toWxPluginDirName(rawId)
            : kind === 'ss'
              ? toSsPluginDirName(rawId)
              : kind === 'kz'
                ? toKzPluginDirName(rawId)
                : kind === 'tg'
                  ? toTgPluginDirName(rawId)
                  : toKakakePluginDirName(rawId);
      const pluginsRoot = PATHS.plugins;
      const loader = kind === 'sssx'
        ? this.sssxLoader
        : kind === 'gf'
          ? this.gfLoader
          : kind === 'wx'
            ? this.wxLoader
            : kind === 'ss'
              ? this.ssLoader
              : kind === 'kz'
                ? this.kzLoader
                : kind === 'tg'
                  ? this.tgLoader
                  : this.kakakeLoader;
      const targetDir = path.join(pluginsRoot, pluginId);
      // 目录断言兜底：ID 消毒之外，最终落点必须仍在插件根内
      if (!path.resolve(targetDir).startsWith(path.resolve(pluginsRoot) + path.sep)) {
        throw new Error(`插件安装目录越界，已拒绝：${pluginId}`);
      }

      fs.mkdirSync(pluginsRoot, { recursive: true });

      if (signal?.aborted) throw new ArchiveCancelledError();
      // 必须先卸载再覆盖：KZ 扩展插件直接跑 plugins/<id>，运行中留着 worker /
      // 子进程句柄会让整目录 rmSync 在 Windows 上 EPERM。钩子失败时宁可放弃安装，
      // 也不能带着未释放的句柄去删目录。
      onProgress?.({ stage: 'unload' });
      if (this.beforeOverwrite) await this.beforeOverwrite(pluginId, kind);
      throwIfAborted();
      onProgress?.({ stage: 'move' });
      await this.movePluginDir(
        sourceDir,
        targetDir,
        signal,
        opts.moveTimeoutMs ?? IMPORT_MOVE_TIMEOUT_MS,
        (done) => onProgress?.({ stage: 'move', done, count: 0 }),
      );
      throwIfAborted();
      this.syncPluginManifestIds(targetDir, pluginId);

      if (sourceDir !== tempDir && fs.existsSync(tempDir)) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }

      onProgress?.({ stage: 'validate' });
      const entry = loader.rescanPlugin(pluginId);
      if (!entry?.entryPath) {
        return {
          ok: false,
          pluginId,
          kind,
          message: '插件结构无效：缺少入口文件或 plugin_init',
          installPath: targetDir,
        };
      }

      const validation = await loader.validatePluginEntry(entry.entryPath);
      if (!validation.valid) {
        return {
          ok: false,
          pluginId,
          kind,
          message: validation.error ?? '插件验证失败',
          installPath: targetDir,
        };
      }

      const kindLabel = kind === 'sssx'
        ? '双生（OneBot + QQ 官方）'
        : kind === 'gf'
          ? '官方机器人'
          : kind === 'wx'
            ? '微信机器人'
            : kind === 'ss'
              ? '其他（KOOK）'
            : kind === 'kz'
              ? '扩展（不绑连接）'
              : kind === 'tg'
                ? 'Telegram Bot'
                : 'OneBot';
      return {
        ok: true,
        pluginId,
        kind,
        message: `导入成功（已识别为${kindLabel}插件，已安装到 plugins/）。插件默认未启用，请在插件页手动打开总开关后再绑定连接。`,
        installPath: targetDir,
      };
    } catch (error: unknown) {
      // 取消不能被吞成普通「导入失败」，否则控制器拿不到 code='cancelled'
      if (error instanceof ArchiveCancelledError) throw error;
      const msg = error instanceof Error ? error.message : '导入失败';
      this.logger.error('[PluginImporter]', error);
      return { ok: false, message: msg };
    } finally {
      if (fs.existsSync(tempDir)) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      if (fs.existsSync(zipPath)) {
        try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
      }
    }
  }

  /** 根据包名 / 目录名判断插件类型 */
  private detectKind(rawId: string, sourceDir: string): ImportPluginKind {
    const name = rawId.trim();
    const base = path.basename(sourceDir);
    // 扩展插件前缀 kz-plugin- 与其它几套不重叠，先判
    if (
      isKzPluginDir(name)
      || isKzPluginDir(base)
      || /^kz[-_]?plugin/i.test(name)
      || /^kz[-_]?plugin/i.test(base)
    ) {
      return 'kz';
    }
    // Telegram 插件：TG-plugin- / tg-plugin- / TGPlugin- / tgbot-plugin-（大小写不敏感）
    if (
      isTgPluginDir(name)
      || isTgPluginDir(base)
      || /^tg[-_]?plugin/i.test(name)
      || /^tg[-_]?plugin/i.test(base)
      || /^tgbot[-_]?plugin/i.test(name)
      || /^tgbot[-_]?plugin/i.test(base)
    ) {
      return 'tg';
    }
    if (
      isWxPluginDir(name)
      || isWxPluginDir(base)
      || /^wx[-_]?plugin/i.test(name)
      || /^wx[-_]?plugin/i.test(base)
      || /^wxbot/i.test(name)
      || /^wxbot/i.test(base)
      || name.toLowerCase().startsWith('wx-')
      || base.toLowerCase().startsWith('wx-')
    ) {
      return 'wx';
    }
    // 双生插件必须早于 KOOK / GF：sssx-plugin-* 的宽松别名正则会被 ss 的规则误吞
    if (
      isSssxPluginDir(name)
      || isSssxPluginDir(base)
      || /^sssx[-_]?plugin/i.test(name)
      || /^sssx[-_]?plugin/i.test(base)
      || name.toLowerCase().startsWith('sssx-')
      || base.toLowerCase().startsWith('sssx-')
    ) {
      return 'sssx';
    }
    if (
      isGfPluginDir(name)
      || isGfPluginDir(base)
      || /^gf[-_]?plugin/i.test(name)
      || /^gf[-_]?plugin/i.test(base)
      || name.toLowerCase().startsWith('gf-')
      || base.toLowerCase().startsWith('gf-')
    ) {
      return 'gf';
    }
    if (
      isSsPluginDir(name)
      || isSsPluginDir(base)
      || /^ss[-_]?plugin/i.test(name)
      || /^ss[-_]plugin/i.test(base)
    ) {
      return 'ss';
    }
    try {
      const manifestPath = path.join(sourceDir, 'plugin.json');
      if (fs.existsSync(manifestPath)) {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
          type?: string;
          platform?: string;
          runtime?: string;
        };
        const t = `${m.type ?? ''} ${m.platform ?? ''} ${m.runtime ?? ''}`.toLowerCase();
        if (t.includes('telegram') || t.includes('tgbot')) return 'tg';
        if (t.includes('sssx') || t.includes('twin') || t.includes('双生')) return 'sssx';
        if (t.includes('wx') || t.includes('weixin') || t.includes('wechat')) return 'wx';
        if (t.includes('gf') || t.includes('qq_official') || t.includes('qq-official')) return 'gf';
      }
    } catch { /* ignore */ }
    return 'kakake';
  }

  private async movePluginDir(
    sourceDir: string,
    targetDir: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    await moveDirectorySafe(sourceDir, targetDir, {
      overwrite: true,
      logger: this.logger,
      signal,
      timeoutMs,
      onProgress,
    });
  }

  private resolvePluginRoot(extractDir: string): { pluginId: string; sourceDir: string } {
    const junk = new Set(['__macosx', '.ds_store', 'thumbs.db']);
    const items = fs.readdirSync(extractDir).filter((n) => !junk.has(n.toLowerCase()));
    const hasEntry = (dir: string) => {
      const pkg = path.join(dir, 'package.json');
      if (fs.existsSync(pkg)) {
        try {
          const p = JSON.parse(fs.readFileSync(pkg, 'utf-8'));
          if (p.name) return p.name as string;
        } catch { /* ignore */ }
      }
      for (const f of ['index.mjs', 'index.js', 'index.cjs', 'main.mjs', 'main.js', 'main.cjs']) {
        if (fs.existsSync(path.join(dir, f))) return path.basename(dir);
      }
      return null;
    };

    const direct = hasEntry(extractDir);
    if (direct) {
      return { pluginId: direct, sourceDir: extractDir };
    }

    const dirs = items
      .map((n) => path.join(extractDir, n))
      .filter((p) => {
        try { return fs.statSync(p).isDirectory(); } catch { return false; }
      });

    if (dirs.length === 1) {
      const id = hasEntry(dirs[0]!);
      if (id) return { pluginId: id, sourceDir: dirs[0]! };
    }

    // zip 里夹杂无关文件/多层目录时，找第一个有效插件根
    for (const sub of dirs) {
      const id = hasEntry(sub);
      if (id) return { pluginId: id, sourceDir: sub };
      // 再下一层（例如 outer/kakake-plugin-mkbot/）
      try {
        const nested = fs.readdirSync(sub)
          .filter((n) => !junk.has(n.toLowerCase()))
          .map((n) => path.join(sub, n))
          .filter((p) => {
            try { return fs.statSync(p).isDirectory(); } catch { return false; }
          });
        for (const n2 of nested) {
          const id2 = hasEntry(n2);
          if (id2) return { pluginId: id2, sourceDir: n2 };
        }
      } catch { /* ignore */ }
    }

    throw new Error('无效的插件包结构');
  }

  private syncPluginManifestIds(pluginDir: string, pluginId: string): void {
    const packageJsonPath = path.join(pluginDir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as Record<string, unknown>;
        pkg.name = pluginId;
        writeJsonAtomic(packageJsonPath, pkg);
      } catch (error) {
        this.logger.warn('[PluginImporter] 更新 package.json 失败', error);
      }
    }

    const pluginJsonPath = path.join(pluginDir, 'plugin.json');
    if (fs.existsSync(pluginJsonPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf-8')) as Record<string, unknown>;
        manifest.name = pluginId;
        writeJsonAtomic(pluginJsonPath, manifest);
      } catch (error) {
        this.logger.warn('[PluginImporter] 更新 plugin.json 失败', error);
      }
    }
  }
}
