import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../paths.js';
import { copyTreeSync } from '../plugin/plugin-account.service.js';
import { detectPluginKindByPrefix, type PluginKind } from '../plugin/plugin-rename.js';
import { writeJsonAtomic } from '../storage/atomic-file.js';
import { resolvePluginDevExample } from './plugin-dev.tutorial.js';

export interface ReplicatePluginResult {
  /** 复制后的插件目录名（即插件 ID），冲突时为原名字加 `_1` / `_2`… */
  pluginId: string;
  /** 目录名对应的插件类型，用于交给对应管理器登记 */
  kind: PluginKind;
  /** 复制后的插件绝对目录 */
  installPath: string;
  /** 源示例目录名 */
  sourcePluginName: string;
}

/**
 * 选一个不会被覆盖的目标插件目录名。
 *
 * 规则：`plugins/<示例目录名>` 空闲就直接用；已存在则依次尝试 `<名>_1`、`<名>_2`…
 * 只检查目录名是否已存在，不碰原有插件。
 */
export function nextReplicatedPluginId(pluginsRoot: string, baseName: string): string {
  const base = String(baseName || '').trim();
  if (!base || base === '.' || base === '..' || /[\\/]/.test(base)) {
    throw new Error(`无效的示例插件目录名：${baseName}`);
  }
  const isTaken = (name: string): boolean => fs.existsSync(path.join(pluginsRoot, name));
  if (!isTaken(base)) return base;
  for (let i = 1; i < 10000; i++) {
    const candidate = `${base}_${i}`;
    if (!isTaken(candidate)) return candidate;
  }
  throw new Error(`同名插件副本过多：${base}`);
}

/** 让复制出来的清单里的 name 与新目录名一致（插件 ID 取文件夹名） */
function syncManifestName(pluginDir: string, pluginId: string): void {
  const files = ['package.json', 'plugin.json'];
  for (const name of files) {
    const file = path.join(pluginDir, name);
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      data.name = pluginId;
      writeJsonAtomic(file, data);
    } catch {
      /* 源清单损坏时保留原样，由插件加载器给出错误 */
    }
  }
}

/**
 * 把某条插件开发教程自带的示例插件复刻到 `plugins/`。
 *
 * - 仅支持教程 manifest 中声明了 `example` 且目录存在的轨道；
 * - 已存在同名插件时不覆盖，改名为 `<原目录名>_1`、`_2`…；
 * - 复制整目录（含 webui、插件文档等），复制后把清单里的 name 同步成新插件 ID；
 * - 只负责落地文件，返回 kind 供调用方登记到对应管理器。
 */
export function replicatePluginDevExample(
  trackId: string,
  opts?: { pluginsRoot?: string },
): ReplicatePluginResult {
  const example = resolvePluginDevExample(trackId);
  if (!example) {
    throw new Error('该教程没有可复刻的示例插件');
  }
  const pluginsRoot = path.resolve(opts?.pluginsRoot || PATHS.plugins);
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const pluginId = nextReplicatedPluginId(pluginsRoot, example.pluginName);
  const targetDir = path.resolve(pluginsRoot, pluginId);
  if (targetDir !== pluginsRoot && !targetDir.startsWith(pluginsRoot + path.sep)) {
    throw new Error(`复刻目标目录越界：${pluginId}`);
  }

  try {
    copyTreeSync(example.sourceDir, targetDir);
    syncManifestName(targetDir, pluginId);
  } catch (e) {
    // 复制中途失败不留下半成品目录，否则下次会被当成同名插件追加后缀
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch { /* ignore */ }
    throw e;
  }

  const kind: PluginKind = detectPluginKindByPrefix(pluginId) ?? 'kakake';
  return {
    pluginId,
    kind,
    installPath: targetDir,
    sourcePluginName: example.pluginName,
  };
}
