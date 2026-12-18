import fs from 'node:fs';
import path from 'node:path';
import type { PluginEntry, PluginPackageJson, KakakePluginManifest } from './plugin.types.js';
import { isKakakePluginDir } from './plugin-id.js';
import { isGfPluginDir } from './gf-plugin-id.js';
import { isSsPluginDir } from './ss-plugin-id.js';
import { isKzPluginDir } from './kz-plugin-id.js';
import { isTgPluginDir } from './tg-plugin-id.js';
import { PATHS } from '../paths.js';

import { DEFAULT_PLUGIN_ICON, DEFAULT_PLUGIN_ICON_DATA_URI } from './default-plugin-icon.js';

export { DEFAULT_PLUGIN_ICON, DEFAULT_PLUGIN_ICON_DATA_URI };
export function readPluginManifest(pluginDir: string): KakakePluginManifest | undefined {
  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as KakakePluginManifest;
  } catch {
    return undefined;
  }
}

export function resolvePluginDisplayName(entry: PluginEntry): string {
  return entry.pluginJson?.displayName
    || entry.packageJson?.plugin
    || entry.name
    || entry.pluginJson?.name
    || entry.packageJson?.name
    || entry.id;
}

export function resolvePluginAuthor(entry: PluginEntry): string {
  return entry.pluginJson?.author || entry.packageJson?.author || entry.author || '';
}

export function resolvePluginVersion(entry: PluginEntry): string {
  return entry.pluginJson?.version || entry.packageJson?.version || entry.version || '0.0.0';
}

/** 插件背景图允许的位图格式（不含 svg：避免插件市场/卡片背景带入脚本） */
const PLUGIN_BACKGROUND_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;

/**
 * 解析 manifest 里声明的插件内文件路径：
 * 只接受插件根目录以内的真实普通文件，拒绝绝对路径与 `..` 逃逸。
 */
function resolveManifestFile(entry: PluginEntry, rel: string | undefined): string | undefined {
  if (typeof rel !== 'string') return undefined;
  const raw = rel.trim();
  if (!raw) return undefined;
  const root = path.resolve(entry.pluginPath);
  const abs = path.resolve(root, raw);
  if (abs !== root && !abs.startsWith(root + path.sep)) return undefined;
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return path.relative(root, abs).replace(/\\/g, '/');
}

export function resolvePluginIconPath(entry: PluginEntry): string | undefined {
  return resolveManifestFile(entry, entry.pluginJson?.icon);
}

export function resolvePluginIconUrl(entry: PluginEntry): string {
  const rel = resolvePluginIconPath(entry);
  if (rel) {
    return `/api/Plugin/Asset?id=${encodeURIComponent(entry.id)}&file=${encodeURIComponent(rel)}`;
  }
  return DEFAULT_PLUGIN_ICON;
}

/** 插件卡片背景图路径（plugin.json 的 background 字段）；不存在 / 非位图返回 undefined */
export function resolvePluginBackgroundPath(entry: PluginEntry): string | undefined {
  const rel = resolveManifestFile(entry, entry.pluginJson?.background);
  if (!rel || !PLUGIN_BACKGROUND_EXT_RE.test(rel)) return undefined;
  return rel;
}

/** 插件卡片背景图地址；没有配置背景图时返回 undefined（前端不渲染背景层） */
export function resolvePluginBackgroundUrl(entry: PluginEntry): string | undefined {
  const rel = resolvePluginBackgroundPath(entry);
  if (!rel) return undefined;
  return `/api/Plugin/Asset?id=${encodeURIComponent(entry.id)}&file=${encodeURIComponent(rel)}`;
}

/** 插件安装目录内的说明文档文件名 */
export const PLUGIN_DOCS_FILENAME = '插件文档.md';

export function resolvePluginDocsPath(pluginDir: string): string | null {
  const abs = path.join(pluginDir, PLUGIN_DOCS_FILENAME);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  return abs;
}

export function pluginDirHasDocs(pluginDir: string): boolean {
  return !!resolvePluginDocsPath(pluginDir);
}

/** 优先读 plugins/<id>/插件文档.md，其次任意候选目录 */
export function resolveInstalledPluginDocs(
  pluginId: string,
  extraDirs: string[] = [],
): string | null {
  const dirs = [path.join(PATHS.plugins, pluginId), ...extraDirs];
  for (const dir of dirs) {
    if (!dir) continue;
    const found = resolvePluginDocsPath(dir);
    if (found) return found;
  }
  return null;
}

/** Web 插件列表状态（全局：总开关 + 运行态） */
export function mapPluginListStatus(
  entry: PluginEntry,
  masterEnabled = true,
): 'active' | 'stopped' | 'disabled' | 'error' {
  if (!masterEnabled) return 'disabled';
  if (entry.loaded) return 'active';
  if (entry.runtime.status === 'error') return 'error';
  return 'stopped';
}

/** 连接作用域下的插件状态（子开关；总关时也显示 disabled） */
export function mapConnectionPluginListStatus(
  entry: PluginEntry,
  connectionEnabled: boolean,
  masterEnabled = true,
): 'active' | 'stopped' | 'disabled' | 'error' {
  if (!masterEnabled || !connectionEnabled) return 'disabled';
  if (entry.runtime.status === 'error') return 'error';
  if (entry.loaded) return 'active';
  return 'stopped';
}

/** 仓库地址：依次取 package.json 的 homepage / repository(.url) 与 plugin.json 的 homepage */
function resolvePluginHomepage(entry: PluginEntry): string {
  const pkg = entry.packageJson as { homepage?: unknown; repository?: unknown } | undefined;
  const repoRaw = pkg?.repository;
  const repoUrl = typeof repoRaw === 'string'
    ? repoRaw
    : repoRaw && typeof repoRaw === 'object' && typeof (repoRaw as { url?: unknown }).url === 'string'
      ? (repoRaw as { url: string }).url
      : '';
  const manifestHome = (entry.pluginJson as { homepage?: unknown } | undefined)?.homepage;
  for (const v of [pkg?.homepage, repoUrl, manifestHome]) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function buildPluginListItem(
  entry: PluginEntry,
  opts: { hasPages: boolean; connectionEnabled?: boolean; masterEnabled?: boolean },
) {
  const masterEnabled = opts.masterEnabled ?? true;
  const status = opts.connectionEnabled !== undefined
    ? mapConnectionPluginListStatus(entry, opts.connectionEnabled, masterEnabled)
    : mapPluginListStatus(entry, masterEnabled);
  const installDocs = path.join(PATHS.plugins, entry.id);
  const hasDocs = pluginDirHasDocs(installDocs) || pluginDirHasDocs(entry.pluginPath);
  return {
    name: resolvePluginDisplayName(entry),
    id: entry.id,
    version: resolvePluginVersion(entry),
    description: entry.packageJson?.description || '',
    author: resolvePluginAuthor(entry),
    iconUrl: resolvePluginIconUrl(entry),
    backgroundUrl: resolvePluginBackgroundUrl(entry),
    status,
    connectionEnabled: opts.connectionEnabled,
    masterEnabled,
    errorMessage: entry.runtime.error || '',
    // 与 PluginConfigService.getConfigView 的 hasConfig 同口径，避免列表隐藏了按钮、弹窗里却有配置
    hasConfig: !!(entry.runtime.module?.plugin_config_ui?.length
      || entry.runtime.module?.plugin_config_schema?.length
      || entry.runtime.module?.plugin_get_config
      || entry.runtime.module?.plugin_set_config
      || entry.runtime.module?.plugin_config_controller),
    hasPages: opts.hasPages,
    hasDocs,
    homepage: resolvePluginHomepage(entry),
  };
}

export function mergePluginMetadata(
  dirname: string,
  pluginDir: string,
  packageJson?: PluginPackageJson,
  pluginJson?: KakakePluginManifest,
): Pick<PluginEntry, 'id' | 'name' | 'version' | 'author' | 'description'> {
  const manifestId = packageJson?.name || pluginJson?.name;
  // 目录名即稳定 ID（kakake-* / GF-* / ss-plugin-* / kz-plugin-* / TG-plugin-*），勿用 package.json name 覆盖
  const id = isKakakePluginDir(dirname) || isGfPluginDir(dirname) || isSsPluginDir(dirname)
    || isKzPluginDir(dirname) || isTgPluginDir(dirname)
    ? dirname
    : (manifestId || dirname);
  return {
    id,
    name: pluginJson?.displayName || packageJson?.plugin || packageJson?.name || pluginJson?.name,
    version: pluginJson?.version || packageJson?.version,
    author: pluginJson?.author || packageJson?.author,
    description: packageJson?.description,
  };
}
