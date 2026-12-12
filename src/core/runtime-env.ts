import os from 'node:os';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

/**
 * 运行环境识别：Windows / macOS / Linux / Termux（安卓手机）。
 *
 * 只做“识别 + 事实描述”，不改变任何业务行为；调用方按需决定要不要分支。
 * Termux 里的 Node.js 是为安卓（bionic libc）构建的，`process.platform` 返回 'android'，
 * 这是与桌面 Linux 最可靠的区分点。
 */

export type RuntimeKind = 'windows' | 'macos' | 'linux' | 'termux' | 'android' | 'unknown';

/** Termux 默认前缀；用户改过 PREFIX 时以环境变量为准 */
const TERMUX_DEFAULT_PREFIX = '/data/data/com.termux/files/usr';

/** 安卓共享存储：不支持可执行位/符号链接，npm 与前端构建会在这里失败 */
const SHARED_STORAGE_PREFIXES = [
  '/sdcard',
  '/storage/emulated',
  '/storage/self',
  '/mnt/media_rw',
  '/mnt/runtime',
];

export const IS_WINDOWS = process.platform === 'win32';
export const IS_MACOS = process.platform === 'darwin';
/** Node 自身就是安卓构建（Termux 原生环境即如此） */
export const IS_ANDROID = process.platform === 'android';

function detectTermuxPrefix(): string | null {
  const envPrefix = (process.env.PREFIX ?? '').trim();
  if (envPrefix && envPrefix.includes('com.termux')) return envPrefix;
  if (fs.existsSync(TERMUX_DEFAULT_PREFIX)) return TERMUX_DEFAULT_PREFIX;
  return null;
}

/** Termux 前缀（$PREFIX），非 Termux 为 null */
export const TERMUX_PREFIX: string | null = detectTermuxPrefix();

/** Termux 版本号（pkg 注入的 TERMUX_VERSION），拿不到为 null */
export const TERMUX_VERSION: string | null = (process.env.TERMUX_VERSION ?? '').trim() || null;

/**
 * 是否运行在 Termux 里。
 * 只要命中任一：安卓版 Node / $PREFIX 指向 com.termux / TERMUX_VERSION 存在。
 */
export const IS_TERMUX: boolean = IS_ANDROID || TERMUX_PREFIX !== null || TERMUX_VERSION !== null;

/** 桌面/服务器 Linux（排除安卓） */
export const IS_LINUX = process.platform === 'linux' && !IS_TERMUX;

/** 内核串里带 android 特征：Termux 内 proot-distro 起的 Debian 也会命中 */
export const IS_ANDROID_KERNEL = /android|-qgki|-perf\b/i.test(os.release());

export function getRuntimeKind(): RuntimeKind {
  if (IS_WINDOWS) return 'windows';
  if (IS_MACOS) return 'macos';
  if (IS_TERMUX) return 'termux';
  if (IS_ANDROID) return 'android';
  if (process.platform === 'linux') return 'linux';
  return 'unknown';
}

let androidReleaseCache: string | null | undefined;

/**
 * 安卓系统版本（如 "14"）。`os.release()` 给的是内核版本，对用户没意义，
 * 所以读一次 getprop；非安卓或取不到返回 null（结果缓存，不重复起进程）。
 */
export function getAndroidRelease(): string | null {
  if (androidReleaseCache !== undefined) return androidReleaseCache;
  androidReleaseCache = null;
  if (!IS_ANDROID && !IS_ANDROID_KERNEL) return androidReleaseCache;
  for (const bin of ['/system/bin/getprop', 'getprop']) {
    try {
      const r = spawnSync(bin, ['ro.build.version.release'], {
        encoding: 'utf-8',
        timeout: 2000,
        shell: false,
      });
      const out = (r.stdout ?? '').trim();
      if (r.status === 0 && out) {
        androidReleaseCache = out;
        break;
      }
    } catch {
      /* 取不到就算了，不影响启动 */
    }
  }
  return androidReleaseCache;
}

let linuxDistroCache: string | null | undefined;

/**
 * Linux 发行版名称。桌面 Linux 只靠 `os.release()` 得到的是内核版本（如 5.15.0-91-generic），
 * 看不出是 Ubuntu 还是 Debian。freedesktop 的 os-release 标准里 PRETTY_NAME 直接给出
 * 「Ubuntu 22.04.3 LTS」「Debian GNU/Linux 12 (bookworm)」这类可读名，主流发行版都提供。
 * 读不到（极简/裁剪系统）返回 null，由调用方退回内核版本。结果缓存一次。
 */
export function getLinuxDistroLabel(): string | null {
  if (linuxDistroCache !== undefined) return linuxDistroCache;
  linuxDistroCache = null;
  if (process.platform !== 'linux') return linuxDistroCache;

  const unquote = (v: string) => v.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    const raw = readTextSync(file);
    if (!raw) continue;
    const pretty = /^PRETTY_NAME\s*=\s*(.+)$/im.exec(raw);
    if (pretty?.[1]) {
      const label = unquote(pretty[1]);
      if (label) { linuxDistroCache = label; break; }
    }
    // 没有 PRETTY_NAME 时用 NAME + VERSION 拼一个
    const name = /^NAME\s*=\s*(.+)$/im.exec(raw);
    const version = /^VERSION\s*=\s*(.+)$/im.exec(raw);
    if (name?.[1]) {
      linuxDistroCache = [unquote(name[1]), version ? unquote(version[1]) : '']
        .filter(Boolean).join(' ') || null;
      break;
    }
  }
  return linuxDistroCache;
}

/** 给人看的运行环境名，例如「Termux · Android 14」 */
export function getRuntimeLabel(): string {
  const kind = getRuntimeKind();
  const release = os.release();
  switch (kind) {
    case 'windows':
      return `Windows ${release}`;
    case 'macos':
      return `macOS ${release}`;
    case 'linux': {
      // 优先给发行版名（Ubuntu / Debian…），拿不到才退回内核版本，避免笼统的「Linux」
      const distro = getLinuxDistroLabel();
      return distro || `Linux ${release}`;
    }
    case 'termux': {
      const android = getAndroidRelease();
      return android ? `Termux · Android ${android}` : 'Termux · Android';
    }
    case 'android': {
      const android = getAndroidRelease();
      return android ? `Android ${android}` : `Android ${release}`;
    }
    default:
      return `${process.platform} ${release}`.trim();
  }
}

/**
 * 路径是否落在安卓共享存储（/sdcard、/storage/emulated 等）。
 * 这些目录挂的是 FUSE/sdcardfs，没有可执行位、不支持符号链接，
 * npm install 与 Vite 构建会以各种奇怪的 EPERM/ENOTSUP 失败。
 */
export function isSharedStoragePath(target: string): boolean {
  if (!target) return false;
  const p = target.replace(/\\/g, '/');
  return SHARED_STORAGE_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

/** 安卓非 root 无法监听 1024 以下端口 */
export function isPrivilegedPort(port: number): boolean {
  return Number.isFinite(port) && port > 0 && port < 1024;
}

// ==================== 硬件信息（安卓上 os.cpus() 不可靠，走 sysfs/procfs） ====================

const CPU_SYS_DIR = '/sys/devices/system/cpu';

/** 只有 Linux/安卓有 procfs 与 sysfs；其余平台直接跳过，免得每次采集都做无用的失败读取 */
const HAS_PROCFS = process.platform === 'linux' || process.platform === 'android';

function readTextSync(file: string): string | null {
  try {
    const raw = fs.readFileSync(file, 'utf-8').trim();
    return raw || null;
  } catch {
    // sysfs/procfs 在安卓上可能被 SELinux 拦掉，读不到就当没有
    return null;
  }
}

/** 解析内核 CPU 清单格式（"0-7"、"0-3,6,7"、"0"）为核心数 */
function countCpuList(spec: string): number {
  let total = 0;
  for (const part of spec.split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) continue;
    const start = Number(m[1]);
    const end = m[2] === undefined ? start : Number(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    total += end - start + 1;
  }
  return total;
}

/** 统计 /sys/devices/system/cpu 下的 cpuN 目录数量 */
function countCpuDirs(): number {
  try {
    return fs.readdirSync(CPU_SYS_DIR).filter((name) => /^cpu\d+$/.test(name)).length;
  } catch {
    return 0;
  }
}

/** 统计 /proc/cpuinfo 里的 processor 行（只含在线核，作为最后兜底） */
function countProcCpuinfo(): number {
  const raw = readTextSync('/proc/cpuinfo');
  if (!raw) return 0;
  return (raw.match(/^processor\s*:/gim) ?? []).length;
}

let physicalCpuCache: number | undefined;

/**
 * 物理存在的 CPU 核心数。
 *
 * 安卓为省电会把空闲的核热插拔下线，而 `os.cpus()` 与 `/proc/cpuinfo` 反映的是
 * “当前在线”的核，所以待机或息屏时经常只剩 1 个，看着像是取错了。
 * 内核在 sysfs 里另有一份不随在线状态变化的清单（Linux sysfs ABI 文档）：
 *   present  —— 系统中确实存在的 CPU
 *   possible —— 已分配资源、可以被拉起来的 CPU
 * 因此优先读这两个，再退回目录枚举，最后才用 /proc/cpuinfo 与 os.cpus()。
 * 结果不随时间变化，缓存一次即可。
 */
export function getPhysicalCpuCount(): number {
  if (physicalCpuCache !== undefined) return physicalCpuCache;
  if (!HAS_PROCFS) {
    physicalCpuCache = Math.max(1, os.cpus().length);
    return physicalCpuCache;
  }

  const candidates: number[] = [];
  for (const file of ['present', 'possible']) {
    const raw = readTextSync(`${CPU_SYS_DIR}/${file}`);
    if (raw) candidates.push(countCpuList(raw));
  }
  candidates.push(countCpuDirs(), countProcCpuinfo(), os.cpus().length);

  // 取最大值：任一来源被 SELinux 拦掉会得到 0，而下线的核只会让某些来源偏小
  physicalCpuCache = Math.max(1, ...candidates.filter((n) => Number.isFinite(n) && n > 0));
  return physicalCpuCache;
}

/** 当前在线（正在被调度）的核心数；手机上会随负载变化，不缓存 */
export function getOnlineCpuCount(): number {
  if (!HAS_PROCFS) return Math.max(1, os.cpus().length);
  const raw = readTextSync(`${CPU_SYS_DIR}/online`);
  if (raw) {
    const n = countCpuList(raw);
    if (n > 0) return n;
  }
  const n = countProcCpuinfo();
  return n > 0 ? n : Math.max(1, os.cpus().length);
}

function getprop(key: string): string | null {
  for (const bin of ['/system/bin/getprop', 'getprop']) {
    try {
      const r = spawnSync(bin, [key], { encoding: 'utf-8', timeout: 2000, shell: false });
      const out = (r.stdout ?? '').trim();
      if (r.status === 0 && out) return out;
    } catch {
      /* 取不到就算了 */
    }
  }
  return null;
}

let cpuModelCache: string | null | undefined;

/**
 * CPU / SoC 名称。
 *
 * ARM 的 `/proc/cpuinfo` 没有 x86 那种 "model name" 字段，`os.cpus()[0].model`
 * 往往只给个占位串。安卓 12 起强制要求提供 ro.soc.* 属性，能直接拿到芯片型号。
 */
export function getCpuModel(): string | null {
  if (cpuModelCache !== undefined) return cpuModelCache;
  cpuModelCache = null;
  if (!IS_ANDROID && !IS_ANDROID_KERNEL) return cpuModelCache;

  const vendor = getprop('ro.soc.manufacturer');
  const model = getprop('ro.soc.model');
  const joined = [vendor, model].filter(Boolean).join(' ').trim();
  if (joined) {
    cpuModelCache = joined;
    return cpuModelCache;
  }

  // 老系统没有 ro.soc.*，退回主板平台号或 /proc/cpuinfo 的 Hardware 行
  const board = getprop('ro.board.platform');
  if (board && board !== 'unknown') {
    cpuModelCache = board;
    return cpuModelCache;
  }
  const raw = readTextSync('/proc/cpuinfo');
  const hw = raw ? /^Hardware\s*:\s*(.+)$/im.exec(raw) : null;
  if (hw?.[1]) cpuModelCache = hw[1].trim();
  return cpuModelCache;
}

let cpuSpeedCache: number | undefined;

/**
 * CPU 最高主频（MHz）。安卓上 `os.cpus()[0].speed` 基本是 0，
 * 改读 cpufreq 的 cpuinfo_max_freq（单位 kHz），大小核取最大值。
 */
export function getCpuMaxSpeedMHz(): number {
  if (cpuSpeedCache !== undefined) return cpuSpeedCache;
  cpuSpeedCache = 0;
  if (!HAS_PROCFS) return cpuSpeedCache;

  const files: string[] = [];
  try {
    for (const name of fs.readdirSync(`${CPU_SYS_DIR}/cpufreq`)) {
      if (/^policy\d+$/.test(name)) files.push(`${CPU_SYS_DIR}/cpufreq/${name}/cpuinfo_max_freq`);
    }
  } catch {
    /* 没有 cpufreq/policy* 就按 cpuN 逐个试 */
  }
  if (files.length === 0) {
    try {
      for (const name of fs.readdirSync(CPU_SYS_DIR)) {
        if (/^cpu\d+$/.test(name)) files.push(`${CPU_SYS_DIR}/${name}/cpufreq/cpuinfo_max_freq`);
      }
    } catch {
      /* 读不到就返回 0，前端会隐藏主频 */
    }
  }

  let maxKHz = 0;
  for (const file of files) {
    const raw = readTextSync(file);
    const khz = raw ? Number(raw) : 0;
    if (Number.isFinite(khz) && khz > maxKHz) maxKHz = khz;
  }
  cpuSpeedCache = maxKHz > 0 ? Math.round(maxKHz / 1000) : 0;
  return cpuSpeedCache;
}

/**
 * 可用内存字节数。
 *
 * `os.freemem()` 对应的是「完全空闲」的内存，而安卓/Linux 会主动把空闲内存拿去做
 * 文件缓存，这部分随时可回收。只看 freemem 会让手机常年显示 90% 以上占用。
 * 内核在 /proc/meminfo 里给了 MemAvailable，才是「不触发换页就能拿到的量」。
 */
export function getAvailableMemoryBytes(): number {
  if (!HAS_PROCFS) return os.freemem();
  const raw = readTextSync('/proc/meminfo');
  const m = raw ? /^MemAvailable:\s*(\d+)\s*kB$/im.exec(raw) : null;
  if (m) {
    const bytes = Number(m[1]) * 1024;
    if (Number.isFinite(bytes) && bytes > 0) return bytes;
  }
  return os.freemem();
}

/** 一行式环境摘要，用于启动日志 */
export function describeRuntime(): string {
  const parts = [getRuntimeLabel(), os.arch(), `Node ${process.versions.node}`];
  if (IS_TERMUX && TERMUX_VERSION) parts.push(`Termux ${TERMUX_VERSION}`);
  return parts.join(' · ');
}

// ==================== 用户可读的系统版本 / 物理核心数 ====================

/**
 * Windows 版本名（纯函数，便于跨平台单测）。
 *
 * 不能直接用注册表的 ProductName：Windows 11 上它仍写着 "Windows 10 Pro"，
 * 而 os.release() 给的是内核号 "10.0.26300"——两者都会让用户把 Win11 看成 Win10。
 * 正确做法是按 build 号定大版本，ProductName 只取版本名之后的版型后缀。
 */
export function windowsDisplayLabel(
  productName: string | null | undefined,
  build: number,
  displayVersion: string | null | undefined,
): string {
  // 注册表 ProductName 可能带 Microsoft® / Microsoft 前缀（Server 版尤其常见），
  // 先剥掉再判断，否则版型里会重复出现「Microsoft Windows 10」。
  const name = String(productName ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^Microsoft\s*(?:®|\(R\))?\s*/i, '')
    .replace(/[®™]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const ver = String(displayVersion ?? '').trim();

  /*
   * Server 与客户端共用 build 号段：Server 2022 = 20348（落在 Win10 区间），
   * Server 2025 = 26100（落在 Win11 区间），只看 build 会把服务器版误报成桌面版。
   * ProductName 自带「Server 年份 + 版型」，优先据它判定。
   */
  if (/\bServer\b/i.test(name)) {
    const server = name.replace(/^Windows\s*/i, '').trim();
    return [`Windows ${server}`, ver].filter(Boolean).join(' ');
  }

  let major = 'Windows';
  if (build >= 22000) major = 'Windows 11';
  else if (build >= 10240) major = 'Windows 10';
  else if (build >= 9600) major = 'Windows 8.1';
  else if (build >= 9200) major = 'Windows 8';
  else if (build >= 7600) major = 'Windows 7';
  else if (build > 0) {
    // 老系统（Vista / XP 等）：build 仍在，但不在上面几档里，从 ProductName 取版本名
    const m = /(?:^|\s)(Vista|XP|8\.1|10|11|8|7)(?=\s|$)/i.exec(name);
    if (m) major = `Windows ${m[1]}`;
  } else {
    // reg 读不到 build 时从 ProductName 兜底，避免输出「Windows Pro」这种丢版本号的标签
    const m = /(?:^|\s)(Vista|XP|8\.1|11|10|8|7)(?=\s|$)/i.exec(name);
    if (m) major = `Windows ${m[1]}`;
  }
  // 版型：剥掉开头的「Windows <版本>」，只留 Pro / 专业版 / Enterprise 等后缀
  const edition = name
    .replace(/^Windows\s+(?:10|11|8\.1|8|7|Vista|XP)\s*/i, '')
    .trim();
  return [major, edition, ver].filter(Boolean).join(' ');
}

/** 从 reg query 输出里取 REG_SZ 值；只用于纯 ASCII 字段，避免中文代码页问题 */
function regValue(name: string): string | null {
  try {
    const key = ['HKLM', 'SOFTWARE', 'Microsoft', 'Windows NT', 'CurrentVersion'].join(String.fromCharCode(92));
    const r = spawnSync('reg', ['query', key, '/v', name], {
      encoding: 'utf8', timeout: 3000, shell: false,
    });
    const line = String(r.stdout ?? '').split(/\r?\n/).find((l) => l.trim().startsWith(name));
    const value = line?.trim().split(/\s{2,}/).pop()?.trim();
    return value || null;
  } catch {
    return null;
  }
}

/**
 * macOS 可读标签：有产品版本就带上，取不到只给 `macOS`，绝不用 Darwin 内核号冒充版本。
 * 抽成纯函数，Windows / Linux 上也能跑同一套断言。
 */
export function macosDisplayLabel(productVersion: string | null | undefined): string {
  const version = String(productVersion ?? '').trim();
  return version ? `macOS ${version}` : 'macOS';
}

let osDisplayCache: string | undefined;

/**
 * 给用户看的系统版本名：Windows 11 Pro 26H2 / macOS 14.5 / Ubuntu 22.04.3 LTS。
 * Linux / Android 沿用已有的发行版 / getprop 探测；Windows / macOS 补齐可读版本，
 * 不再把内核号（10.0.26300 / 23.6.0）直接甩到界面上。结果缓存一次。
 */
export function getOsDisplayLabel(): string {
  if (osDisplayCache !== undefined) return osDisplayCache;
  if (IS_WINDOWS) {
    const build = Number(regValue('CurrentBuild')) || 0;
    osDisplayCache = windowsDisplayLabel(
      regValue('ProductName'), build, regValue('DisplayVersion'),
    );
  } else if (IS_MACOS) {
    let version = '';
    try {
      const r = spawnSync('sw_vers', ['-productVersion'], {
        encoding: 'utf8', timeout: 3000, shell: false,
      });
      version = String(r.stdout ?? '').trim();
    } catch { /* 下面再试 plist */ }
    // sw_vers 取不到时读系统 plist 的产品版本（仍是用户能理解的版本号，不是内核号）
    if (!version) {
      try {
        const raw = fs.readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8');
        const m = /<key>\s*ProductVersion\s*<\/key>\s*<string>\s*([^<\s]+)/.exec(raw);
        if (m?.[1]) version = m[1].trim();
      } catch { /* 极简系统可能没有该文件，交给 macosDisplayLabel 兜底 */ }
    }
    osDisplayCache = macosDisplayLabel(version);
  } else {
    osDisplayCache = getRuntimeLabel();
  }
  return osDisplayCache;
}

/** 从 /proc/cpuinfo 按「物理封装 + 核心」去重，超线程不会重复计数 */
export function parsePhysicalCoresFromCpuinfo(text: string): number {
  const pairs = new Set<string>();
  let physicalId: number | null = null;
  let coreId: number | null = null;
  let declaredCores = 0;
  const flush = () => {
    if (physicalId !== null && coreId !== null) pairs.add(`${physicalId}:${coreId}`);
    physicalId = null;
    coreId = null;
  };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) { flush(); continue; }
    const phys = /^physical\s+id\s*:\s*(\d+)/i.exec(line);
    const core = /^core\s+id\s*:\s*(\d+)/i.exec(line);
    const coresPerCpu = /^cpu\s+cores\s*:\s*(\d+)/i.exec(line);
    if (phys) physicalId = Number(phys[1]);
    if (core) coreId = Number(core[1]);
    if (coresPerCpu) declaredCores = Math.max(declaredCores, Number(coresPerCpu[1]));
  }
  flush();
  if (pairs.size > 0) return pairs.size;
  return declaredCores > 0 ? declaredCores : 0;
}

/** 从 CIM/WMI 的多行输出里累加每个处理器的 NumberOfCores */
export function parseWindowsPhysicalCores(text: string): number {
  let sum = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const v = line.trim();
    if (/^\d+$/.test(v)) sum += Number(v);
  }
  return sum;
}

let physicalCoreCache: number | undefined;

/**
 * 真实物理核心数（区别于 getPhysicalCpuCount 返回的逻辑处理器数）。
 * 只用于界面展示；CPU 占用率归一仍用逻辑处理器数，保持与整机占用可比。
 */
export function getPhysicalCoreCount(): number {
  if (physicalCoreCache !== undefined) return physicalCoreCache;
  let n = 0;
  if (IS_WINDOWS) {
    try {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Processor | ForEach-Object { $_.NumberOfCores }) -join [Environment]::NewLine',
      ], { encoding: 'utf8', timeout: 4000, shell: false });
      n = parseWindowsPhysicalCores(String(r.stdout ?? ''));
    } catch { /* 组策略禁用 PowerShell 时走兜底 */ }
  } else if (IS_MACOS) {
    try {
      const r = spawnSync('sysctl', ['-n', 'hw.physicalcpu'], {
        encoding: 'utf8', timeout: 3000, shell: false,
      });
      n = Number(String(r.stdout ?? '').trim()) || 0;
    } catch { /* 兜底 */ }
  } else if (HAS_PROCFS) {
    n = parsePhysicalCoresFromCpuinfo(readTextSync('/proc/cpuinfo') ?? '');
  }
  physicalCoreCache = n > 0 ? n : getPhysicalCpuCount();
  return physicalCoreCache;
}