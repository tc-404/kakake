import crypto from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from '../storage/atomic-file.js';

/**
 * 自定义镜像源：只管理用户新增的项，内置 MIRRORS 常量不受影响。
 * 新增项以「加速前缀」形式保存，探测 / 下载 / 插件商店共用同一份前缀映射。
 */

export const MAX_CUSTOM_MIRRORS = 20;
export const MAX_CUSTOM_LABEL_LEN = 40;
const MAX_PREFIX_LEN = 200;

/** 官方源本身不需要做加速镜像，禁止重复添加 */
const OFFICIAL_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
]);

export type CustomMirror = {
  /** 稳定 id：由规范化前缀派生，删除后重加仍是同一个 id */
  id: string;
  label: string;
  /** 以 / 结尾的加速前缀，如 https://gh-proxy.com/ */
  prefix: string;
  createdAt: string;
};

/** 把用户输入的加速前缀规范化为 origin + 规范化 pathname + 单个尾斜杠 */
export function normalizeCustomMirrorPrefix(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > MAX_PREFIX_LEN) {
    throw new Error('镜像前缀不能为空且不能超过 200 个字符');
  }
  if (/[\s"'<>\\]/.test(s)) {
    throw new Error('镜像前缀包含非法字符');
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error('镜像前缀需为完整的 http(s) 地址，例如 https://gh-proxy.com/');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('镜像前缀仅支持 http / https');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('镜像前缀不能包含账号、查询参数或锚点');
  }
  const host = u.hostname.toLowerCase();
  if (OFFICIAL_HOSTS.has(host) || host.endsWith('.github.com')) {
    throw new Error('官方 GitHub 域名无需作为自定义加速镜像添加');
  }
  const pathname = `${u.pathname.replace(/\/+$/, '')}/`;
  return `${u.origin}${pathname}`;
}

/** 与内置加速镜像一致：前缀 + 官方 API 地址 */
export function customMirrorUrl(prefix: string, releasesApi: string): string {
  return `${prefix}${releasesApi}`;
}

/** 用户只填链接时，从域名（含末段路径）生成显示名称 */
export function deriveCustomMirrorLabel(prefix: string): string {
  const u = new URL(prefix);
  const tail = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop();
  const label = tail ? `${u.host}/${tail}` : u.host;
  return label.slice(0, MAX_CUSTOM_LABEL_LEN);
}

function isMirror(v: unknown): v is CustomMirror {
  if (!v || typeof v !== 'object') return false;
  const m = v as Record<string, unknown>;
  return typeof m.id === 'string' && typeof m.label === 'string'
    && typeof m.prefix === 'string' && typeof m.createdAt === 'string';
}

export class CustomMirrorsService {
  private cache: CustomMirror[] | null = null;

  constructor(
    private readonly filePath: string,
    private readonly reservedPrefixes: readonly string[] = [],
  ) {}

  list(): CustomMirror[] {
    if (!this.cache) {
      const raw = readJsonSafe<{ mirrors?: unknown }>(this.filePath, {}, { label: 'custom-mirrors.json' });
      const arr = Array.isArray(raw.mirrors) ? raw.mirrors.filter(isMirror) : [];
      this.cache = arr.slice(0, MAX_CUSTOM_MIRRORS);
    }
    return this.cache.map((m) => ({ ...m }));
  }

  /** 只需一个链接；label 可选，省略时按域名自动生成 */
  add(rawPrefix: string, rawLabel?: string): CustomMirror {
    const prefix = normalizeCustomMirrorPrefix(rawPrefix);
    const custom = rawLabel === undefined ? '' : String(rawLabel).trim();
    if (custom && custom.length > MAX_CUSTOM_LABEL_LEN) {
      throw new Error(`名称不能超过 ${MAX_CUSTOM_LABEL_LEN} 个字符`);
    }
    const label = custom || deriveCustomMirrorLabel(prefix);
    const reserved = new Set(
      this.reservedPrefixes
        .map((p) => {
          try {
            return normalizeCustomMirrorPrefix(p);
          } catch {
            return '';
          }
        })
        .filter(Boolean),
    );
    if (reserved.has(prefix)) {
      throw new Error('该地址与内置镜像源相同，无需重复添加');
    }
    const list = this.list();
    if (list.some((m) => m.prefix === prefix)) {
      throw new Error('该镜像源已存在');
    }
    if (list.length >= MAX_CUSTOM_MIRRORS) {
      throw new Error(`最多添加 ${MAX_CUSTOM_MIRRORS} 个自定义镜像源`);
    }
    const item: CustomMirror = {
      id: `custom_${crypto.createHash('sha1').update(prefix).digest('hex').slice(0, 12)}`,
      label,
      prefix,
      createdAt: new Date().toISOString(),
    };
    this.persist([...list, item]);
    return { ...item };
  }

  remove(id: string): boolean {
    const list = this.list();
    const next = list.filter((m) => m.id !== id);
    if (next.length === list.length) return false;
    this.persist(next);
    return true;
  }

  private persist(next: CustomMirror[]): void {
    writeJsonAtomic(this.filePath, { version: 1, mirrors: next });
    this.cache = next;
  }
}
