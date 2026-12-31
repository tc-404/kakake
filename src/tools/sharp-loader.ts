import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PATHS } from '../paths.js';

/**
 * sharp 按需加载：依次尝试 data/runtime-deps、项目根 node_modules、兜底解析。
 * 不用顶层 import —— 在线更新不会补装新依赖，静态 import 会让缺 sharp 时整个框架起不来。
 * 成功结果缓存，失败不缓存（装完下一次调用即可生效，无需重启）。
 */

/** sharp 的最小结构类型：不用 typeof import('sharp')，避免编译期没装包时报 TS2307。 */
export type SharpInstance = {
  metadata(): Promise<{ width?: number; height?: number }>;
  ensureAlpha(): SharpInstance;
  raw(): SharpInstance;
  toBuffer(
    options: { resolveWithObject: true },
  ): Promise<{ data: Buffer; info: { width: number; height: number } }>;
  toBuffer(): Promise<Buffer>;
  png(options?: { compressionLevel?: number }): SharpInstance;
  /** 仅原生 sharp 提供；纯 JS 兜底引擎（pngjs+jpeg-js）没有，调用方需特性检测 */
  webp?(options?: { lossless?: boolean; effort?: number }): SharpInstance;
};

export type SharpFactory = ((
  input: Buffer | Uint8Array,
  options?: {
    failOn?: string;
    limitInputPixels?: number;
    raw?: { width: number; height: number; channels: number };
  },
) => SharpInstance) & {
  versions?: { sharp?: string; vips?: string };
};

export type SharpLoadResult =
  | { ok: true; sharp: SharpFactory; version: string; vips: string; from: string }
  | { ok: false; error: string; /** 所有候选位置都没有 sharp 包 */ missing: boolean };

/** 共享依赖目录名（装在 data/ 下，与 MKbot 插件共用） */
export const SHARP_DEPS_DIR_NAME = 'runtime-deps';
/** 一键安装时写入共享目录 package.json 的版本范围（sharp 不在主 package.json 里） */
export const SHARP_DEPENDENCY_RANGE = '^0.35.5';

/** `data/runtime-deps`：npm install 的目标，也是首选加载位置 */
export function sharedSharpDepsDir(): string {
  return path.join(PATHS.data, SHARP_DEPS_DIR_NAME);
}

/** 项目根 node_modules 所在目录（便携包内置副本 / 手动 npm install 的副本） */
export function projectSharpDepsDir(): string {
  return PATHS.root;
}

/**
 * APK 构建时预置 sharp 的位置：<项目根>/runtime-deps/node_modules。
 * 之所以不在 data/runtime-deps：data 整个软链到公共目录 /storage/emulated/0/kakake/data，
 * 资源解压时刻意排除 data/（避免覆盖用户数据），预置包放那里会在解压时被跳过/清掉。
 * 因此 Android 上把它作为独立候选目录。
 */
export function bundledSharpDepsDir(): string {
  return path.join(PATHS.root, SHARP_DEPS_DIR_NAME);
}

/** 按优先级排列的候选位置：共享目录 → 项目根 → APK 内置预置 → 由 Node 自行解析 */
export function sharpSearchDirs(): string[] {
  const dirs = [sharedSharpDepsDir(), projectSharpDepsDir()];
  // Android 版：加入 APK 内置预置位置（构建时下载好打进包里的 sharp）。
  if (process.platform === 'android') dirs.push(bundledSharpDepsDir());
  return dirs;
}

/** 只缓存成功结果；失败立即释放，装好即生效 */
let cached: Promise<SharpLoadResult> | null = null;

function fileExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/** 某个候选目录下有没有安装 sharp 包（不加载原生模块） */
export function hasSharpPackageAt(dir: string): boolean {
  return fileExists(path.join(dir, 'node_modules', 'sharp', 'package.json'));
}

/** 任一候选位置（含裸解析可见的位置）有 sharp 包即可 */
export function hasSharpPackage(): boolean {
  return sharpSearchDirs().some((d) => hasSharpPackageAt(d));
}

/** 读某个目录里 sharp 声明的版本号（不加载原生模块） */
export function installedSharpVersionAt(dir: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(dir, 'node_modules', 'sharp', 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

/** 任一处已安装的 sharp 版本（共享目录优先） */
export function installedSharpVersion(): string | null {
  for (const dir of sharpSearchDirs()) {
    const v = installedSharpVersionAt(dir);
    if (v) return v;
  }
  return null;
}

/** 命中 sharp 包的位置（用于界面展示「装在哪」） */
export function installedSharpDir(): string | null {
  for (const dir of sharpSearchDirs()) {
    if (hasSharpPackageAt(dir)) return dir;
  }
  return null;
}

/** 用该目录下的 node_modules 解析 sharp 的入口文件；解析不到返回 null */
function resolveSharpEntry(dir: string): string | null {
  try {
    const req = createRequire(path.join(dir, 'package.json'));
    return req.resolve('sharp');
  } catch {
    return null;
  }
}

/**
 * 真正 import 一次。返回：
 * - `ok`    ：能用（附版本信息）
 * - `error` ：那个位置有包但加载失败（典型是缺本平台预编译二进制，例如 Windows 上装的
 *             node_modules 被整体拷到 Linux）——所以「包在不在」不能当作「能用」，必须实测
 * - `absent`：那个位置没有包 / 解析不到入口
 */
type LoadAttempt =
  | { kind: 'ok'; result: Extract<SharpLoadResult, { ok: true }> }
  | { kind: 'error'; message: string }
  | { kind: 'absent' };

/** 模块名（写成常量，方便将来换实现/加别名） */
const SHARP_MODULE_NAME = 'sharp';

/**
 * 用 CJS `require` 加载，而不是 ESM `import()`。
 *
 * 关键原因：**ESM 的模块作业会被缓存，失败也不例外**。用 `import()` 时，只要有一次在
 * 「sharp 装了一半（比如 detect-libc 还没落地）」或「依赖不完整」的状态下加载失败，
 * 之后即使装好了，同一个 file URL 仍然直接返回那次缓存的失败，表现为
 * 「点了重新安装还是不可用，非得重启框架」。
 * CJS 的 require 在模块抛错时会把该模块从缓存里摘掉，所以再加载一次就是真加载，
 * 装好即生效（这也正是本功能承诺的「装完无需重启」）。
 */
function requireSharpFrom(dir: string | null): unknown {
  // dir 为 null 时以项目根为解析基准，等价于让 Node 沿 node_modules 链自己找
  const req = createRequire(path.join(dir ?? PATHS.root, 'package.json'));
  return req(SHARP_MODULE_NAME);
}

async function tryLoadFrom(dir: string | null): Promise<LoadAttempt> {
  try {
    // 先确认入口能解析出来（共享目录里可能只剩个空壳），再真正加载
    if (dir && !resolveSharpEntry(dir)) return { kind: 'absent' };
    const factory = requireSharpFrom(dir);
    if (typeof factory !== 'function') {
      return { kind: 'error', message: 'sharp 入口不是可调用的模块导出' };
    }
    // 版本号挂在导出对象上：sharp 的 ESM 入口只有 `export default Sharp`，
    // 类型声明里的具名 `versions` 在运行时并不存在（实测 m.versions === undefined）。
    const versions = (factory as { versions?: { sharp?: string; vips?: string } }).versions;
    return {
      kind: 'ok',
      result: {
        ok: true,
        sharp: factory as SharpFactory,
        version: versions?.sharp || (dir ? installedSharpVersionAt(dir) : null) || '未知',
        vips: versions?.vips || '未知',
        from: dir ?? 'node 解析',
      },
    };
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}

async function attempt(): Promise<SharpLoadResult> {
  // Android：sharp 原生二进制依赖 glibc，无法在 bionic 上加载。
  // 优先用零原生依赖的纯 JS 引擎（pngjs + jpeg-js），接口同形状，上层零改动。
  if (process.platform === 'android') {
    const { tryJsImageEngine } = await import('./js-image-engine.js');
    const js = await tryJsImageEngine();
    if (js) {
      return {
        ok: true,
        sharp: js.sharp,
        version: js.version,
        vips: 'pure-js',
        from: 'Android 纯 JS 图片引擎（pngjs + jpeg-js）',
      };
    }
  }

  let lastError = '';
  for (const dir of sharpSearchDirs()) {
    if (!hasSharpPackageAt(dir)) continue;
    const r = await tryLoadFrom(dir);
    if (r.kind === 'ok') return r.result;
    if (r.kind === 'error') lastError = r.message;
  }
  // 兜底：让 Node 自己解析（可能命中被提升到别处的副本）
  const bare = await tryLoadFrom(null);
  if (bare.kind === 'ok') return bare.result;
  if (bare.kind === 'error' && !lastError) lastError = bare.message;

  return {
    ok: false,
    error: lastError || '未找到可用的 sharp 包',
    missing: !hasSharpPackage(),
  };
}

/** 探测结果（带缓存）。失败不缓存，便于「装完即用」。 */
export function probeSharp(): Promise<SharpLoadResult> {
  if (!cached) {
    cached = attempt().then((res) => {
      if (!res.ok) cached = null;
      return res;
    });
  }
  return cached;
}

/** 安装 / 卸载 / 重装之后调用：让下一次探测重新加载 */
export function resetSharpCache(): void {
  cached = null;
}

/** 面向用户的一句话失败原因（界面直接展示这条） */
export function sharpUnavailableMessage(res: Extract<SharpLoadResult, { ok: false }>): string {
  return res.missing
    ? '服务端图片引擎缺少依赖 sharp。请在「设置 → 图片引擎环境」点击安装。'
    : '服务端图片引擎的 sharp 无法加载（当前平台可能没有对应的预编译包，或依赖不完整）。'
      + '请在「设置 → 图片引擎环境」重新安装。';
}

/** 拿到可用的 sharp（插件 / 图片引擎探测用），否则抛出可直接展示的错误 */
export async function requireSharp(): Promise<SharpFactory> {
  const res = await probeSharp();
  if (res.ok) return res.sharp;
  throw new Error(`${sharpUnavailableMessage(res)}（${res.error}）`);
}
