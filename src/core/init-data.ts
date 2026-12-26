import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../paths.js';
import { configService } from './config.service.js';
import { DEFAULT_CONFIG, DEFAULT_CONNECTIONS } from './types.js';
import type { ConnectionConfig } from './types.js';
import { rootLogger } from './logger.js';
import { initLogFiles } from './log-file-writer.js';
import { pluginAccountService } from '../plugin/plugin-account.service.js';
import { sweepStaleStaging } from '../admin/update-install.service.js';
import { hardenSensitiveFilePermissions, writeJsonAtomic } from '../storage/atomic-file.js';

/**
 * 移除旧版预置的出厂占位连接（id=default / NapCat 默认接入）。
 *
 * 只删「完全没被用户动过」的那条：id、名称、类型、模式、host、port、token、enable
 * 全部与旧默认值一致才删；改过任意一项（哪怕只改了个名字）都保留。
 * 新装实例本来就不再生成它，这里只负责把老实例里那条永远连不上的摆设清掉。
 */
function pruneLegacyDefaultConnection(): void {
  const isLegacyPlaceholder = (c: ConnectionConfig): boolean =>
    c.id === 'default'
    && c.name === 'NapCat 默认接入'
    && (c.type ?? 'onebot') === 'onebot'
    && (c.mode ?? 'reverse') === 'reverse'
    && c.host === '127.0.0.1'
    && c.port === 6700
    && !c.accessToken
    && c.enable === false;

  const data = configService.getConnections();
  const kept = data.connections.filter((c) => !isLegacyPlaceholder(c));
  if (kept.length === data.connections.length) return;
  configService.saveConnections({ connections: kept });
  rootLogger.info(`已清理旧版本遗留的无效默认连接 ${data.connections.length - kept.length} 条（无需处理）`);
}

/** 首次启动初始化 data/ 目录与默认配置 */
export function initDataDirs(): void {
  for (const dir of [
    PATHS.data,
    PATHS.plugins,
    PATHS.pluginsTwo,
    PATHS.log,
    path.join(PATHS.data, 'tmp'),
    path.join(PATHS.data, 'agreement'),
    path.join(PATHS.configRoot, 'plugins'),
  ]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      rootLogger.info(`首次启动：已创建必要目录 ${dir}`);
    }
  }

  pluginAccountService.migrateLegacyLayout();

  if (!fs.existsSync(PATHS.config)) {
    configService.saveConfig(DEFAULT_CONFIG);
    rootLogger.info('首次启动：已生成默认设置文件 config.json（之后可在网页设置里修改）');
  }

  if (!fs.existsSync(PATHS.connections)) {
    configService.saveConnections(DEFAULT_CONNECTIONS);
    rootLogger.info('首次启动：已生成默认连接配置文件 connections.json（可在网页里添加/修改连接）');
  }

  pruneLegacyDefaultConnection();

  if (!fs.existsSync(PATHS.pluginsStatus)) {
    configService.savePluginStatus({});
  }

  if (!fs.existsSync(PATHS.gfPluginsStatus)) {
    writeJsonAtomic(PATHS.gfPluginsStatus, {}, { trailingNewline: true });
  }

  if (!fs.existsSync(PATHS.wxPluginsStatus)) {
    writeJsonAtomic(PATHS.wxPluginsStatus, {}, { trailingNewline: true });
  }

  if (!fs.existsSync(PATHS.kzPluginsStatus)) {
    writeJsonAtomic(PATHS.kzPluginsStatus, {}, { trailingNewline: true });
  }

  // 登录密钥文件在 bootstrap 中 ensureAuthKey，此处仅保证 data 目录已就绪

  // 收紧既有敏感文件权限：历史上这些文件按 umask 生成（Linux 上多为 0644），
  // 同机其他用户可读登录密钥与各连接 Token。新写入已由 writeFileAtomic 直接
  // 建成 0o600，这里负责把升级上来的旧文件一次性修正过来。
  hardenSensitiveFilePermissions(PATHS.data);

  // 清扫上一轮在线更新可能残留的无主暂存（无有效 pending 时整目录删除）
  sweepStaleStaging();

  initLogFiles();
}

/**
 * 部分插件会通过 ../../config/plugins/{id} 访问数据
 * 联接指向 data/<account|tmp>/<pluginId>
 */
export function ensurePluginDataLink(pluginId: string, accountKey?: string | null): void {
  ensureDataLink(pluginId, pluginAccountService.pluginDataDir(pluginId, accountKey));
}

/**
 * 扩展插件（kz-plugin-*）没有账号层，数据目录就是 data/<pluginId>，
 * 对应的 config/plugins/<id> 联接要单独指向它。
 */
export function ensureExtensionDataLink(pluginId: string): void {
  ensureDataLink(pluginId, path.join(PATHS.data, pluginId));
}

/** 把 config/plugins/<id> 的联接指向 target（已一致则原样保留） */
function ensureDataLink(pluginId: string, target: string): void {
  const link = path.join(PATHS.configRoot, 'plugins', pluginId);
  const linkParent = path.dirname(link);
  if (!fs.existsSync(linkParent)) fs.mkdirSync(linkParent, { recursive: true });

  try {
    if (fs.existsSync(link)) {
      const st = fs.lstatSync(link);
      if (st.isSymbolicLink() || st.isDirectory()) {
        // 更新联接目标（换账号时）
        try {
          const current = fs.realpathSync(link);
          if (path.resolve(current) === path.resolve(target)) return;
        } catch { /* recreate */ }
        fs.rmSync(link, { recursive: true, force: true });
      }
    }
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    try {
      if (!fs.existsSync(link)) fs.mkdirSync(link, { recursive: true });
    } catch { /* ignore */ }
  }
}

/** @deprecated 官方插件数据也走 ensurePluginDataLink */
export function ensureGfPluginDataLink(pluginId: string, accountKey?: string | null): void {
  ensurePluginDataLink(pluginId, accountKey);
}
