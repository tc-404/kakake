import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PATHS } from '../paths.js';
import { rootLogger } from '../core/logger.js';
import { currentPlatformToken, detectEdition, type Edition } from './launch-mode.js';
import {
  hasSharpPackage,
  installedSharpDir,
  installedSharpVersion,
  installedSharpVersionAt,
  probeSharp,
  resetSharpCache,
  sharedSharpDepsDir,
  SHARP_DEPENDENCY_RANGE,
} from '../tools/sharp-loader.js';
import { acquireSharpInstallLock, releaseSharpInstallLock } from '../tools/sharp-install-lock.js';

/**
 * 设置页「图片引擎环境」后端：状态探测 + 手动安装 sharp。
 * 装到 data/runtime-deps（与 MKbot 共用）；不自动跑 npm install，由用户决定何时执行。
 * 单飞、限时、环形日志，安装前清理半残的 sharp/@img；失败只报错，由用户重试。
 */

/** 安装日志保留的最大行数（前端只看尾部） */
const MAX_LOG_LINES = 200;
/** 单次安装的总时长上限 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
/** npm 版本探测超时 */
const NPM_PROBE_TIMEOUT_MS = 8000;

export type SharpInstallPhase = 'idle' | 'running' | 'done' | 'error';

export type SharpInstallJob = {
  phase: SharpInstallPhase;
  message: string;
  error: string;
  exitCode: number | null;
  command: string;
  registry: string;
  /** 安装目标目录（共享依赖目录） */
  installDir: string;
  startedAt: string;
  finishedAt: string;
  /** 尾部日志（最多 MAX_LOG_LINES 行） */
  lines: string[];
  downloadedBytes: number;
};

type NpmRunner = {
  label: string;
  /** 构造一次调用（sub 是 npm 子命令，如 ['install']） */
  build(sub: string[]): { file: string; args: string[] };
};

let job: SharpInstallJob | null = null;
let running: ChildProcess | null = null;
let timeoutTimer: NodeJS.Timeout | null = null;
let progressTimer: NodeJS.Timeout | null = null;
let currentCacheDir = '';
/** 当前正在安装的目标目录（用于 finishJob 释放跨进程锁） */
let currentInstallDir = '';

/* ─────────── npm 定位 ─────────── */

/**
 * 找可用的 npm。优先用与当前 node 同目录的 npm-cli.js（Windows 安装版 / Linux 安装版都在
 * 固定位置，与 MKbot 的 findNpmCliJs 同一套猜测路径），这样不依赖 PATH、也不受 PowerShell
 * 执行策略影响；找不到再退回 PATH 上的 npm。
 * 便携版自带 runtime 里没有 npm，通常两者都找不到 —— 界面据此给出相应说明。
 */
function npmRunnerCandidates(): NpmRunner[] {
  const nodeDir = path.dirname(process.execPath);
  const clis = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const runners: NpmRunner[] = [];
  for (const cli of clis) {
    if (!fs.existsSync(cli)) continue;
    runners.push({
      label: `node ${cli}`,
      build: (sub) => ({ file: process.execPath, args: [cli, ...sub] }),
    });
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    runners.push({
      label: 'npm.cmd (PATH)',
      // 显式走 cmd，避免 spawn 对 .cmd 用 shell:true 时的注入告警与转义问题
      build: (sub) => ({ file: comspec, args: ['/d', '/s', '/c', ['npm', ...sub].join(' ')] }),
    });
  } else {
    runners.push({ label: 'npm (PATH)', build: (sub) => ({ file: 'npm', args: sub }) });
  }
  return runners;
}

function looksLikeNodeDist(registry: string): boolean {
  return /nodejs-release/i.test(registry)
    || /nodejs\.org/i.test(registry)
    || (/\/dist\//i.test(registry) && /node/i.test(registry));
}

export type NpmRegistrySource = 'env' | 'mirror' | 'default';

export type NpmRegistryChoice = { registry: string; source: NpmRegistrySource };

const NPM_REGISTRY_CN = 'https://registry.npmmirror.com';
const NPM_REGISTRY_GLOBAL = 'https://registry.npmjs.org';
const GLOBAL_MIRROR_IDS = new Set(['github', 'gh_atom']);
const CN_MIRROR_IDS = new Set(['gh_proxy_com', 'gh_catmak']);

/**
 * 依赖下载源：优先环境变量覆盖，其次跟随「检查更新 / 资源商店」当前选中的镜像。
 * 更新中心里的镜像是 GitHub 加速代理，npm 包不能直接走它，按路线映射到对应的 npm registry：
 * 直连官方（国际 / 港澳台）→ registry.npmjs.org；大陆加速 → registry.npmmirror.com。
 */
export function resolveNpmRegistry(mirrorId?: string | null): NpmRegistryChoice {
  const override = String(process.env.KAKAKE_NPM_REGISTRY || '').trim();
  if (override) return { registry: override, source: 'env' };
  const current = String(process.env.npm_config_registry || '').trim();
  if (current && !looksLikeNodeDist(current)) return { registry: current, source: 'env' };
  const id = String(mirrorId || '').trim();
  if (id && GLOBAL_MIRROR_IDS.has(id)) return { registry: NPM_REGISTRY_GLOBAL, source: 'mirror' };
  if (id && CN_MIRROR_IDS.has(id)) return { registry: NPM_REGISTRY_CN, source: 'mirror' };
  return { registry: NPM_REGISTRY_CN, source: 'default' };
}

function npmEnv(registry: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_fetch_timeout: '600000',
    npm_config_registry: registry,
  };
  delete env.npm_config_omit;
  delete env.npm_config_optional;
  return env;
}

/** 跑一次短命令并收集输出（只用于 npm --version 这类探测） */
function runOnce(file: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: PATHS.root,
        env: npmEnv(resolveNpmRegistry().registry),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, out: e instanceof Error ? e.message : String(e) });
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve({ ok: false, out: 'timeout' });
    }, timeoutMs);
    child.stdout?.on('data', (b: Buffer) => { out += b.toString('utf8'); });
    child.stderr?.on('data', (b: Buffer) => { out += b.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, out: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out: out.trim() });
    });
  });
}

type NpmInfo = { available: boolean; label: string; version: string | null };

let npmCache: Promise<NpmInfo> | null = null;

/** 探测 npm（结果进程内缓存；安装结束会清缓存，避免用户中途装了 node 却看不到） */
function probeNpm(force = false): Promise<NpmInfo> {
  if (force) npmCache = null;
  if (!npmCache) {
    npmCache = (async () => {
      for (const runner of npmRunnerCandidates()) {
        const { file, args } = runner.build(['--version']);
        const r = await runOnce(file, args, NPM_PROBE_TIMEOUT_MS);
        // npm --version 输出形如 10.9.2；命令不存在时 code 非 0 或只有报错文本
        const version = r.ok ? r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || '' : '';
        if (r.ok && /^\d+\.\d+\.\d+/.test(version)) {
          return { available: true, label: runner.label, version };
        }
      }
      return { available: false, label: '', version: null };
    })();
  }
  return npmCache;
}

/* ─────────── 依赖缺失清单（与 bootstrap 的判据一致） ─────────── */

function declaredDeps(): { required: string[]; optional: string[] } {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PATHS.root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    return {
      required: Object.keys(pkg.dependencies || {}),
      optional: Object.keys(pkg.optionalDependencies || {}),
    };
  } catch {
    return { required: [], optional: [] };
  }
}

function resolvable(name: string): boolean {
  try {
    createRequire(path.join(PATHS.root, 'package.json')).resolve(name);
    return true;
  } catch {
    return fs.existsSync(path.join(PATHS.root, 'node_modules', ...name.split('/'), 'package.json'));
  }
}

/** 当前缺失的依赖（必需在前，可选在后）；sharp 不在主 package.json 里，不参与这里 */
export function missingDeps(): string[] {
  const { required, optional } = declaredDeps();
  return [...required, ...optional].filter((n) => !resolvable(n));
}

/* ─────────── 共享依赖目录准备 ─────────── */

/**
 * 确保 `data/runtime-deps/package.json` 存在并声明 sharp（与 MKbot 的
 * ensureSharpRuntimePackage 同一套做法：共享目录只放一个最小 package.json，
 * 里面只声明 sharp，npm install 就在这个目录里跑）。
 */
function ensureSharedPackageJson(installDir: string): void {
  fs.mkdirSync(installDir, { recursive: true });
  const pkgPath = path.join(installDir, 'package.json');
  let sharpRange = SHARP_DEPENDENCY_RANGE;
  if (fs.existsSync(pkgPath)) {
    try {
      const cur = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      const existing = cur?.dependencies?.sharp;
      if (typeof existing === 'string' && existing.trim()) {
        // 已有声明就沿用（可能是 MKbot 写进去的），避免两边互相改版本
        sharpRange = existing.trim();
        return;
      }
    } catch { /* 损坏就当没有，下面重写 */ }
  }
  fs.writeFileSync(pkgPath, JSON.stringify({
    name: 'kakake-runtime-deps',
    private: true,
    type: 'module',
    dependencies: { sharp: sharpRange },
  }, null, 2), 'utf8');
}

/** 清掉半残的安装产物：装一半最容易出现「包在但 native 加载失败」 */
function cleanBrokenArtifacts(installDir: string): { removed: number; failed: string[] } {
  const nm = path.join(installDir, 'node_modules');
  let removed = 0;
  const failed: string[] = [];
  for (const name of ['sharp', '@img']) {
    const target = path.join(nm, name);
    if (!fs.existsSync(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      // Windows 上已加载的 .node / DLL 会被进程持有句柄，删除失败不能当「清理成功」。
      // 记下来交给安装后校验与错误提示，避免静默留下半残二进制。
      failed.push(name);
      rootLogger.warn(`[sharp] 清理 ${target} 失败（可能被占用）：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { removed, failed };
}

/* ─────────── 安装量统计 / 平台包判定 ─────────── */

function dirBytes(dir: string, state = { entries: 0 }): number {
  if (state.entries > 20000) return 0;
  let total = 0;
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of items) {
    if (state.entries > 20000) break;
    state.entries += 1;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      total += dirBytes(abs, state);
      continue;
    }
    if (!ent.isFile()) continue;
    try {
      total += fs.statSync(abs).size;
    } catch {
      continue;
    }
  }
  return total;
}

function engineBytes(installDir: string): number {
  const nm = path.join(installDir, 'node_modules');
  return dirBytes(path.join(nm, 'sharp')) + dirBytes(path.join(nm, '@img'));
}

function downloadedBytesOf(installDir: string, cacheDir: string): number {
  return Math.max(dirBytes(cacheDir), engineBytes(installDir));
}

function prepareNpmCacheDir(): string {
  const dir = path.join(PATHS.data, 'tmp', 'npm-cache');
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupNpmCacheDir(): void {
  if (!currentCacheDir) return;
  const dir = currentCacheDir;
  currentCacheDir = '';
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    rootLogger.warn(`[sharp] 清理临时 npm 缓存失败：${dir}`);
  }
}

export function linuxLibc(): 'glibc' | 'musl' | '' {
  if (process.platform !== 'linux') return '';
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    return report?.header?.glibcVersionRuntime ? 'glibc' : 'musl';
  } catch {
    return '';
  }
}

export function expectedSharpPlatformPackage(): string {
  const arch = process.arch;
  if (process.platform === 'win32') return `sharp-win32-${arch}`;
  if (process.platform === 'darwin') return `sharp-darwin-${arch}`;
  // Android 没有专属 sharp 预编译包，用 linux 版本（libnode 按 glibc 兼容层构建）
  if (process.platform === 'android' || process.platform === 'linux') {
    if (process.platform === 'linux' && linuxLibc() === 'musl') return `sharp-linuxmusl-${arch}`;
    return `sharp-linux-${arch}`;
  }
  return `sharp-${process.platform}-${arch}`;
}

function installedPlatformPackages(installDir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(installDir, 'node_modules', '@img'), { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && ent.name.startsWith('sharp-'))
      .map((ent) => ent.name);
  } catch {
    return [];
  }
}

/** 平台包校验结果：只看目录名不够——半截 tarball 也会留下一个空壳目录 */
export type SharpPlatformCheck = {
  ok: boolean;
  packageName: string;
  issues: string[];
};

function readJsonFile<T>(p: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 在目录里找指定扩展名的非空文件（限深，防恶意包结构拖慢安装） */
function findFiles(dir: string, exts: string[], depth = 0, match?: (name: string) => boolean): string[] {
  if (depth > 4) return [];
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const ent of list) {
    if (out.length >= 64) break;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...findFiles(abs, exts, depth + 1, match));
      continue;
    }
    if (!ent.isFile()) continue;
    const name = ent.name.toLowerCase();
    if (!(match ? match(name) : exts.some((ext) => name.endsWith(ext)))) continue;
    try {
      if (fs.statSync(abs).size > 0) out.push(abs);
    } catch { /* 竞态：忽略 */ }
  }
  return out;
}

/**
 * 校验 sharp 的本平台预编译包是否真的完整落地。
 *
 * `installedPlatformPackages()` 只看 `@img` 下的目录名，无法区分「完整包」与
 * 「tarball 只解出一半」，后者正是 npm 对 optional 依赖失败退出 0 时留下的状态。
 * 这里按平台检查：包版本与 sharp 一致、原生 `.node` 存在、libvips 运行时存在。
 *
 * 平台/架构/libc 可显式传入，便于在非本机平台（Linux / musl / macOS）上做回归测试；
 * 默认取当前运行环境，桌面 exe 与 Android 纯 JS 引擎不调用本函数（见 startSharpInstall）。
 */
export function verifySharpPlatformPackage(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  libc: 'glibc' | 'musl' | '' = linuxLibc(),
): SharpPlatformCheck {
  const pkgName = platform === 'win32'
    ? `sharp-win32-${arch}`
    : platform === 'darwin'
      ? `sharp-darwin-${arch}`
      : platform === 'android' || platform === 'linux'
        ? `sharp-${platform === 'linux' && libc === 'musl' ? 'linuxmusl' : 'linux'}-${arch}`
        : `sharp-${platform}-${arch}`;
  const issues: string[] = [];
  const sharpVersion = installedSharpVersionAt(installDir);
  if (!sharpVersion) issues.push('sharp 包缺失或版本文件损坏');

  const nm = path.join(installDir, 'node_modules', '@img');
  const pkgDir = path.join(nm, pkgName);
  const pkgJson = readJsonFile<{ version?: string }>(path.join(pkgDir, 'package.json'));
  if (!pkgJson) {
    issues.push(`缺少 @img/${pkgName} 的包描述文件`);
  } else if (sharpVersion && pkgJson.version !== sharpVersion) {
    issues.push(`@img/${pkgName} 版本 ${pkgJson.version ?? '未知'} 与 sharp ${sharpVersion} 不匹配`);
  }

  const nativeExt = ['.node'];
  if (findFiles(pkgDir, nativeExt).length === 0) {
    issues.push(`@img/${pkgName} 缺少原生二进制（*.node）`);
  }

  // libvips 运行时：优先按 sharp 声明的可选包名校验；Windows 旧版本把 DLL 直接放在平台包里。
  const sharpPkg = readJsonFile<{ optionalDependencies?: Record<string, string> }>(
    path.join(installDir, 'node_modules', 'sharp', 'package.json'),
  );
  const suffix = pkgName.replace(/^sharp-/, '');
  const libvipsName = Object.keys(sharpPkg?.optionalDependencies || {})
    .find((k) => k === `@img/sharp-libvips-${suffix}`);
  if (libvipsName) {
    const libDir = path.join(nm, libvipsName.replace(/^@img\//, ''));
    const match = platform === 'darwin'
      ? (name: string) => name.endsWith('.dylib')
      : platform === 'win32'
        ? (name: string) => name.endsWith('.dll')
        : (name: string) => name.includes('.so');
    if (!readJsonFile(path.join(libDir, 'package.json'))) {
      issues.push(`缺少 ${libvipsName} 的 libvips 运行时包`);
    } else if (findFiles(libDir, [], 0, match).length === 0) {
      issues.push(`${libvipsName} 缺少 libvips 运行时`);
    }
  } else if (platform === 'win32' && findFiles(pkgDir, ['.dll']).length === 0) {
    issues.push(`@img/${pkgName} 缺少 libvips 运行时（*.dll）`);
  }

  return { ok: issues.length === 0, packageName: pkgName, issues };
}

/** 从 npm 日志里抓出真正导致平台包缺失的行（optional 依赖失败通常不会让 npm 退出码非 0） */
export function extractNpmOptionalFailures(lines: string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!/@img\//i.test(line) && !/sharp-(win32|linux|linuxmusl|darwin|freebsd|webcontainers)/i.test(line)) continue;
    if (!/optional|warn|err!|failed|error/i.test(line)) continue;
    if (out.includes(line)) continue;
    out.push(line);
    if (out.length >= 5) break;
  }
  return out;
}

/** 平台包没落地时的重试源：公开源在国内外之间切一次；自定义源（企业内网等）不擅自改 */
export function fallbackNpmRegistry(current: NpmRegistryChoice): NpmRegistryChoice {
  const publicRegistry = current.registry === NPM_REGISTRY_CN || current.registry === NPM_REGISTRY_GLOBAL;
  if (current.source === 'env' && !publicRegistry) return current;
  return current.registry === NPM_REGISTRY_CN
    ? { registry: NPM_REGISTRY_GLOBAL, source: 'mirror' }
    : { registry: NPM_REGISTRY_CN, source: 'mirror' };
}

function buildFailureDetail(args: {
  check: SharpPlatformCheck;
  probeError: string;
  optionalFailures: string[];
  cleanupFailed: string[];
}): string {
  const parts: string[] = [];
  if (args.check.issues.length) parts.push(`平台包校验：${args.check.issues.join('；')}`);
  if (args.optionalFailures.length) parts.push(`npm 日志：${args.optionalFailures.slice(0, 3).join(' | ')}`);
  if (args.cleanupFailed.length) {
    parts.push(`清理失败（可能被占用）：${args.cleanupFailed.join('、')}；请关闭占用程序或重启后重试`);
  }
  if (args.probeError) parts.push(`加载错误：${args.probeError}`);
  return parts.join('\n') || 'sharp 平台预编译包未正确落地';
}

/* ─────────── 状态视图 ─────────── */

export type SharpEnvView = {
  ok: true;
  root: string;
  /** 一键安装的目标目录（共享依赖目录 data/runtime-deps） */
  installDir: string;
  /** 当前实际用的是哪一份（共享目录 / 项目内置副本 / null） */
  loadedDir: string | null;
  edition: Edition;
  platform: string;
  arch: string;
  nodeVersion: string;
  /** 任一位置有 sharp 包（不代表能用） */
  packagePresent: boolean;
  packageVersion: string | null;
  /** 真的 import 成功了吗（界面以这个为准） */
  loadable: boolean;
  version: string | null;
  vips: string | null;
  error: string | null;
  npm: NpmInfo;
  missingDeps: string[];
  canInstall: boolean;
  /** 当前平台需要的 @img 预编译包名（如 sharp-linux-x64 / sharp-linuxmusl-x64） */
  platformPackage: string;
  /** 该预编译包是否已落地；缺它就是「依赖不完整」最常见的原因 */
  platformPackageInstalled: boolean;
  /** 共享目录里实际装到的 @img 包 */
  platformPackages: string[];
  /** 无法一键安装时的原因说明 */
  note: string;
  /** 手动安装命令（界面上可复制） */
  command: string;
  /** 安装会使用的 npm 依赖源（跟随更新镜像，或被环境变量覆盖） */
  npmRegistry: string;
  npmRegistrySource: NpmRegistrySource;
  job: SharpInstallJob | null;
  updatedAt: string;
};

export async function getSharpEnvView(mirrorId?: string | null): Promise<SharpEnvView> {
  const edition = detectEdition();
  const installDir = sharedSharpDepsDir();
  const [probe, npm] = await Promise.all([probeSharp(), probeNpm()]);
  const missing = missingDeps();
  const platformPackage = expectedSharpPlatformPackage();
  const platformPackages = installedPlatformPackages(installDir);
  const registry = resolveNpmRegistry(mirrorId);

  // 桌面 exe 与 Docker 镜像都已内置 sharp：不允许在控制台往容器层 / exe 目录里再装一份。
  const canInstall = edition !== 'docker' && npm.available && job?.phase !== 'running';
  let note = '';
  if (edition === 'desktop') {
    // 单文件 exe 已内置 sharp：这里不再引导用户装系统 npm（普通用户机器上没有，
    // 而且便携 exe 的运行时旁边也没有 npm，点了必然失败）。
    note = probe.ok
      ? '桌面版已内置图片引擎，无需安装，也不需要系统 Node 或 npm。'
      : '内置图片引擎加载失败；请到 GitHub 重新下载最新版 exe 覆盖当前文件。';
  } else if (edition === 'docker') {
    // Docker 镜像已预置 sharp：手动再装一份只会落进容器层，重建容器就丢。
    note = probe.ok
      ? 'Docker 版已内置图片引擎，无需安装。'
      : '内置图片引擎加载失败；请拉取最新镜像并重建容器。';
  } else if (!npm.available) {
    note = edition === 'portable'
      ? '便携版内置的 Node 不带 npm，无法在控制台安装；请改用带 npm 的 Node 环境执行 npm install。'
      : '未找到可用的 npm（Node 可能只装了运行时）。请在项目目录手动执行 npm install。';
  }

  return {
    ok: true,
    root: PATHS.root,
    installDir,
    loadedDir: probe.ok ? probe.from : installedSharpDir(),
    edition,
    platform: currentPlatformToken(),
    arch: process.arch,
    nodeVersion: process.version,
    packagePresent: hasSharpPackage(),
    packageVersion: installedSharpVersion(),
    loadable: probe.ok,
    version: probe.ok ? probe.version : null,
    vips: probe.ok ? probe.vips : null,
    error: probe.ok ? null : probe.error,
    npm,
    missingDeps: missing,
    canInstall,
    platformPackage,
    platformPackageInstalled: platformPackages.includes(platformPackage),
    platformPackages,
    note,
    command: `npm install --prefix "${installDir}" --omit=dev --include=optional --no-audit --no-fund`,
    npmRegistry: registry.registry,
    npmRegistrySource: registry.source,
    job,
    updatedAt: new Date().toISOString(),
  };
}

/* ─────────── 安装任务 ─────────── */

function pushLine(text: string): void {
  if (!job) return;
  for (const raw of text.split(/\r?\n/)) {
    // npm 在非 TTY 下一般不带色；这里再兜一层，保证日志页/界面不会出现转义乱码
    const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trimEnd();
    if (!line) continue;
    job.lines.push(line);
    if (job.lines.length > MAX_LOG_LINES) job.lines.splice(0, job.lines.length - MAX_LOG_LINES);
  }
}

function finishJob(phase: 'done' | 'error', message: string, error = '', exitCode: number | null = null): void {
  // 释放 sharp 安装跨进程锁（仅当 holder 是本进程时才删，不会误删别人的锁）
  releaseSharpInstallLock(currentInstallDir);
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
  }
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  running = null;
  if (job) {
    job.phase = phase;
    job.message = message;
    job.error = error;
    job.exitCode = exitCode;
    job.finishedAt = new Date().toISOString();
    job.downloadedBytes = downloadedBytesOf(job.installDir, currentCacheDir);
  }
  cleanupNpmCacheDir();
  // 装完（或装失败）都让 sharp 缓存失效：界面下一次刷新就是真实结果
  resetSharpCache();
  npmCache = null;
}

/** 跑一次 npm install；返回退出码，进程输出实时进环形日志 */
function runNpmOnce(
  file: string,
  args: string[],
  registry: string,
  installDir: string,
): Promise<{ code: number | null; error?: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: installDir,
        env: npmEnv(registry),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: null, error: `无法启动 npm：${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    running = child;
    child.stdout?.on('data', (b: Buffer) => pushLine(b.toString('utf8')));
    child.stderr?.on('data', (b: Buffer) => pushLine(b.toString('utf8')));
    let settled = false;
    const done = (r: { code: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      running = null;
      resolve(r);
    };
    child.on('error', (e) => done({ code: null, error: `npm 启动失败：${e.message}` }));
    child.on('close', (code) => done(
      code === 0 ? { code } : { code, error: `安装失败（npm 退出码 ${code}）` },
    ));
  });
}

/** 开始安装（单飞）。返回 false 时 message 说明原因（界面直接提示）。 */
export async function startSharpInstall(mirrorId?: string | null): Promise<{ ok: boolean; message?: string }> {
  // 桌面 exe 的 sharp 随 exe 一起发布；没有系统 npm 可装，也不该让用户去装。
  if (detectEdition() === 'desktop') {
    return { ok: false, message: '桌面版已内置图片引擎，无需安装；若引擎不可用请重新下载最新版 exe。' };
  }
  // Docker 镜像已预置 sharp；手动安装只会落进容器层，重建容器即丢。
  if (detectEdition() === 'docker') {
    return { ok: false, message: 'Docker 版已内置图片引擎，无需安装；若引擎不可用请拉取最新镜像并重建容器。' };
  }
  if (job?.phase === 'running' || running) return { ok: false, message: '已有安装任务进行中' };

  const npm = await probeNpm();
  if (!npm.available) {
    return { ok: false, message: '未找到可用的 npm，无法在控制台安装；请在项目目录手动执行 npm install。' };
  }

  const registry = resolveNpmRegistry(mirrorId);
  const installDir = sharedSharpDepsDir();
  try {
    ensureSharedPackageJson(installDir);
  } catch (e) {
    return { ok: false, message: `无法准备安装目录 ${installDir}：${e instanceof Error ? e.message : String(e)}` };
  }

  // 跨进程排他锁：拦住宿主与插件两个进程同时往 data/runtime-deps 跑 npm install。
  // 抢不到说明另一进程正在装（或陈旧死锁）——放弃本次，提示用户等待/到对应界面查看。
  const lock = acquireSharpInstallLock(installDir, 'kakake');
  if (!lock.acquired) {
    return {
      ok: false,
      message: `${lock.reason ?? '无法获取 sharp 安装锁'}；请等待其完成，或到对应界面（咔咔珂 设置 → 图片引擎环境 / 插件后台）查看进度。`,
    };
  }
  currentInstallDir = installDir;

  let cacheDir = '';
  try {
    cacheDir = prepareNpmCacheDir();
  } catch (e) {
    releaseSharpInstallLock(currentInstallDir);
    return {
      ok: false,
      message: `无法准备临时缓存目录 ${path.join(PATHS.data, 'tmp', 'npm-cache')}：${e instanceof Error ? e.message : String(e)}`,
    };
  }
  currentCacheDir = cacheDir;

  const runners = npmRunnerCandidates();
  const runner = runners.find((r) => r.label === npm.label)
    // 探测与执行的候选表是同一份；理论上必然命中，兜底取最后一个（PATH 上的 npm）
    ?? runners[runners.length - 1];

  let currentRegistry = registry;
  const maxAttempts = 2;
  let attempt = 0;
  let cleanupFailed: string[] = [];

  job = {
    phase: 'running',
    message: '正在执行 npm install…',
    error: '',
    exitCode: null,
    command: '',
    registry: currentRegistry.registry,
    installDir,
    startedAt: new Date().toISOString(),
    finishedAt: '',
    lines: [],
    downloadedBytes: 0,
  };
  pushLine(`# 安装目录：${installDir}`);
  pushLine(`# 依赖源：${currentRegistry.registry}（${currentRegistry.source === 'mirror' ? `跟随更新镜像 ${mirrorId}` : currentRegistry.source === 'env' ? '环境变量指定' : '默认国内镜像'}）`);
  pushLine('# 本次安装使用独立临时缓存，重新从 registry 下载依赖，不读取本机 npm 缓存');
  pushLine(`# 临时缓存：${cacheDir}（安装结束后自动删除）`);

  progressTimer = setInterval(() => {
    if (!job || job.phase !== 'running') return;
    job.downloadedBytes = downloadedBytesOf(job.installDir, currentCacheDir);
  }, 400);

  // 总时长上限覆盖全部重试：两次尝试共享同一个 10 分钟窗口，不让安装无限挂着
  timeoutTimer = setTimeout(() => {
    if (job?.phase !== 'running') return;
    pushLine(`[超时] 超过 ${Math.round(INSTALL_TIMEOUT_MS / 60000)} 分钟仍未结束，已终止`);
    try { running?.kill(); } catch { /* ignore */ }
    finishJob('error', '安装超时已终止', '网络或 npm registry 可能不可达，请检查后重试', null);
  }, INSTALL_TIMEOUT_MS);

  // 后台流水线：startSharpInstall 立即返回，前端轮询 job 看进度
  void (async () => {
    try {
      for (;;) {
        attempt += 1;
        const cleaned = cleanBrokenArtifacts(installDir);
        cleanupFailed = cleaned.failed;
        if (cleaned.removed > 0) {
          pushLine(`# 已清理半残产物 ${cleaned.removed} 处（node_modules/sharp、node_modules/@img）`);
        }
        if (cleanupFailed.length > 0) {
          pushLine(`# 清理失败（可能被占用）：${cleanupFailed.join('、')}；请关闭占用程序或重启后重试`);
        }

        if (attempt > 1) {
          // 重试必须换一份全新缓存：上一轮可能把半截 tarball 留在了 npm 缓存里
          cleanupNpmCacheDir();
          cacheDir = prepareNpmCacheDir();
          currentCacheDir = cacheDir;
          pushLine(`# 第 ${attempt} 次尝试：切换依赖源 ${currentRegistry.registry}`);
        }

        const sub = [
          'install', '--omit=dev', '--include=optional',
          '--no-audit', '--no-fund', '--prefer-online', '--cache', cacheDir,
        ];
        const { file, args } = runner.build(sub);
        const command = [file === process.execPath ? 'node' : file, ...args].join(' ');
        if (job) {
          job.command = command;
          job.registry = currentRegistry.registry;
        }
        pushLine(`$ ${command}`);

        const outcome = await runNpmOnce(file, args, currentRegistry.registry, installDir);
        // 超时已由定时器收尾，这里不要再写一次结果
        if (job?.phase !== 'running') return;
        if (outcome.error) {
          finishJob('error', outcome.error, '请查看下方日志，或手动执行 npm install', outcome.code);
          rootLogger.warn(`[sharp] 安装失败，npm 退出码 ${outcome.code}`);
          return;
        }

        resetSharpCache();
        const check = verifySharpPlatformPackage(installDir);
        const probe = await probeSharp();
        if (job?.phase !== 'running') return;
        if (probe.ok) {
          // 引擎能从任一候选位置加载就算成功（便携包的根目录副本也可生效）；
          // 共享目录校验不过只作为提示，不把本来可用的环境误报成失败。
          const note = check.ok
            ? ''
            : `共享目录平台包校验未通过（${check.issues.join('；')}），但当前已从其它位置加载可用引擎`;
          finishJob('done', `安装完成，图片引擎已可用（sharp ${probe.version}）`, note, 0);
          rootLogger.info(`[sharp] 安装完成（npm install → ${installDir}）`);
          return;
        }

        const optionalFailures = extractNpmOptionalFailures(job?.lines ?? []);
        const detail = buildFailureDetail({
          check,
          probeError: probe.ok ? '' : probe.error,
          optionalFailures,
          cleanupFailed,
        });
        // 平台包没完整落地时重试一次并换源：npm 会把 optional 依赖失败当非致命，退出码仍是 0。
        // 已被占用的清理失败不是网络问题，重试也不会变好，直接给用户明确提示。
        const next = fallbackNpmRegistry(currentRegistry);
        if (attempt < maxAttempts && !probe.ok && !check.ok && cleanupFailed.length === 0
          && next.registry !== currentRegistry.registry) {
          currentRegistry = next;
          pushLine(
            `[重试] ${check.packageName} 未正确落地（${check.issues.join('；')}），改用 ${next.registry} 重试一次`,
          );
          continue;
        }
        finishJob('error', 'npm 安装完成，但图片引擎仍无法加载', detail, 0);
        rootLogger.warn(`[sharp] 安装完成但加载失败：${detail}`);
        return;
      }
    } catch (e: unknown) {
      if (job?.phase === 'running') {
        finishJob('error', '安装过程发生异常', e instanceof Error ? e.message : String(e), null);
      }
    }
  })();

  return { ok: true };
}
