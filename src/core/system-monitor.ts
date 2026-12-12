import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { PATHS } from '../paths.js';
import { getFrameworkVersion } from '../admin/agreement.service.js';
import {
  getAvailableMemoryBytes,
  getCpuMaxSpeedMHz,
  getCpuModel,
  getOsDisplayLabel,
  getOnlineCpuCount,
  getPhysicalCoreCount,
  getPhysicalCpuCount,
  getRuntimeKind,
  IS_ANDROID,
  IS_TERMUX,
} from './runtime-env.js';
import { collectProcessTreeMemory } from './process-tree.js';

/**
 * Android 上 process.cpuUsage() 恒为 0（libnode 的 UV 拿不到 ru_utime/ru_stime）。
 * 改读 /proc/self/stat 的 utime+stime（字段 14/15，单位 clock tick，通常 100Hz）。
 */
function readSelfCpuTicks(): number {
  try {
    const s = fsSync.readFileSync('/proc/self/stat', 'utf8');
    // comm 字段可能含空格/括号，从最后一个 ')' 之后切
    const fields = s.slice(s.lastIndexOf(')') + 2).trim().split(/\s+/);
    return (Number(fields[11]) || 0) + (Number(fields[12]) || 0);
  } catch {
    return 0;
  }
}
const CPU_CLK_TCK = 100;

export type SystemMetrics = {
  time: number;
  /** 咔珂进程运行时长（秒） */
  uptimeSec: number;
  /** 系统开机运行时长（秒），os.uptime() */
  systemUptimeSec: number;
  frameworkVersion: string;
  host: {
    hostname: string;
    platform: string;
    platformLabel: string;
    /** 运行环境类别：windows / macos / linux / termux / android */
    runtime: string;
    release: string;
    arch: string;
    type: string;
    nodeVersion: string;
  };
  cpu: {
    /** 本进程 CPU 占用（相对单核，已按核数归一到 0–100 量级） */
    processPercent: number;
    /** 整机所有核心的总占用（0–100），跨采样间隔统计 idle/total 得出 */
    systemPercent: number;
    /** 每个逻辑核心各自的占用（0–100），跨采样间隔得出；用于核心点阵可视化 */
    perCore: number[];
    /** 逻辑处理器数（线程数）；CPU 占用率归一也用这个口径 */
    cores: number;
    /** 真实物理核心数，仅用于界面展示；超线程机器上小于 cores */
    physicalCores: number;
    /** 当前在线、正在被调度的核心数；安卓上会小于 cores */
    coresOnline: number;
    model: string;
    speedMHz: number;
  };
  memory: {
    /** 本进程 RSS 占系统总内存百分比 */
    processPercent: number;
    processRssBytes: number;
    processHeapUsedBytes: number;
    /**
     * 咔咔珂「整个进程树」RSS（bootstrap 父 + main + watchdog + 插件子进程 + 浏览器进程）。
     * 这是用户在任务管理器里看到的咔咔珂相关进程总和，前端主展示值。
     */
    nodeRssBytes: number;
    /** 进程树里的进程数（含本进程） */
    nodeProcessCount: number;
    /** 仅 main.mjs 本进程 RSS（对照用，nodeRssBytes 通常大于它） */
    nodeSelfRssBytes: number;
    nodePercent: number;
    nodeHeapUsedBytes: number;
    systemUsedBytes: number;
    systemTotalBytes: number;
    systemPercent: number;
  };
  disk: DiskUsage;
  /** 机器上枚举到的所有卷（Windows 为各盘符；其它平台通常仅项目所在卷） */
  disks: DiskUsage[];
  /**
   * 咔咔珂自身占用的磁盘空间（源码版整个项目目录 / EXE 版程序+数据目录 /
   * Android 版另含 /storage/emulated/0/kakake 共享存储）。
   * 异步低频计算，首轮或计算失败时为 0；这是后台增量数据，不阻塞指标轮询。
   */
  appFootprint: {
    bytes: number;
    /** 计算是否完成（false 表示仍在后台统计，bytes 暂为 0） */
    ready: boolean;
  };
};

/** 单个卷的用量；appBytes 是咔咔珂在该卷上占用的字节数（总占用按挂载点分摊） */
export type DiskUsage = {
  usedPercent: number;
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  path: string;
  appBytes: number;
};

let prevCpu: number | NodeJS.CpuUsage = process.cpuUsage();
let prevHr = process.hrtime.bigint();
let cpuPrimed = false;

function sampleProcessCpuPercent(): number {
  const read = (): number | NodeJS.CpuUsage =>
    IS_ANDROID ? readSelfCpuTicks() : process.cpuUsage();
  if (!cpuPrimed) {
    prevCpu = read();
    prevHr = process.hrtime.bigint();
    cpuPrimed = true;
    return 0;
  }

  const nowCpu = read();
  const nowHr = process.hrtime.bigint();
  const elapsedNs = Number(nowHr - prevHr);
  let usedUs: number;
  if (IS_ANDROID) {
    usedUs = ((nowCpu as unknown as number) - (prevCpu as unknown as number)) / CPU_CLK_TCK * 1e6;
  } else {
    const diff = process.cpuUsage(prevCpu as NodeJS.CpuUsage);
    usedUs = diff.user + diff.system;
  }
  prevCpu = nowCpu;
  prevHr = nowHr;

  if (!Number.isFinite(elapsedNs) || elapsedNs <= 0) return 0;
  const elapsedUs = elapsedNs / 1000;
  const cores = getPhysicalCpuCount();
  const percent = (usedUs / elapsedUs) * 100 / cores;
  return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
}

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

/** 累计所有核心的 idle 与 total 时钟节拍 */
/** Android 的 libnode 上 os.cpus() 返回空数组/全 0，改读 /proc/stat 的 cpu 总行 */
function readProcStatTotals(): { idle: number; total: number } | null {
  try {
    const line = fsSync.readFileSync('/proc/stat', 'utf8').split('\n')[0] || '';
    const m = line.match(/^cpu\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
    if (!m) return null;
    const v = m.slice(1).map(Number);
    // user nice system idle iowait irq softirq steal guest guest_nice
    const user = v[0] + v[1] + v[7] + v[8]; // guest 已含在 user 里，避免重复
    const idle = v[3] + v[4];
    const total = user + v[2] + idle + v[5] + v[6];
    return { idle, total };
  } catch {
    return null;
  }
}

function cpuTotals(): { idle: number; total: number } {
  if (IS_ANDROID) {
    const p = readProcStatTotals();
    if (p) return p;
  }
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

let prevCpuTotals = cpuTotals();
let sysCpuPrimed = false;

/**
 * 整机 CPU 总占用：对比两次采样的 idle/total 增量。
 * 首帧无基准返回 0，之后每次刷新给出区间平均占用（含系统上所有进程）。
 */
function sampleSystemCpuPercent(): number {
  const now = cpuTotals();
  if (!sysCpuPrimed) {
    prevCpuTotals = now;
    sysCpuPrimed = true;
    return 0;
  }
  const idleDiff = now.idle - prevCpuTotals.idle;
  const totalDiff = now.total - prevCpuTotals.total;
  prevCpuTotals = now;
  if (totalDiff <= 0) return 0;
  const usage = (1 - idleDiff / totalDiff) * 100;
  return clampPercent(usage);
}

/** 每核 idle/total 快照 */
function perCoreTotals(): { idle: number; total: number }[] {
  return os.cpus().map((cpu) => {
    const t = cpu.times;
    return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
  });
}

let prevPerCore = perCoreTotals();
let perCorePrimed = false;

/**
 * 每个逻辑核心各自的占用。首帧无基准返回全 0；
 * 核心数变化（安卓下线核）时重置基准，避免错位。
 */
function sampledPerCorePercent(): number[] {
  const now = perCoreTotals();
  if (!perCorePrimed || prevPerCore.length !== now.length) {
    prevPerCore = now;
    perCorePrimed = true;
    return now.map(() => 0);
  }
  const out = now.map((cur, i) => {
    const prev = prevPerCore[i];
    const idleDiff = cur.idle - prev.idle;
    const totalDiff = cur.total - prev.total;
    if (totalDiff <= 0) return 0;
    return clampPercent((1 - idleDiff / totalDiff) * 100);
  });
  prevPerCore = now;
  return out;
}

async function sampleDiskAt(rootPath: string): Promise<DiskUsage | null> {
  try {
    const s = await fs.statfs(rootPath);
    const bsize = Number(s.bsize || 0);
    const blocks = Number(s.blocks || 0);
    const bavail = Number(s.bavail || 0);
    const totalBytes = blocks * bsize;
    if (totalBytes <= 0) return null;
    const freeBytes = bavail * bsize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = clampPercent((usedBytes / totalBytes) * 100);
    return { usedPercent, usedBytes, totalBytes, freeBytes, path: rootPath, appBytes: 0 };
  } catch {
    return null;
  }
}

async function sampleDisk(rootPath: string): Promise<DiskUsage> {
  const d = await sampleDiskAt(rootPath);
  if (d) return d;
  return { usedPercent: 0, usedBytes: 0, totalBytes: 0, freeBytes: 0, path: rootPath, appBytes: 0 };
}

/**
 * Linux：从 /proc/mounts 枚举真实块设备卷（系统盘 + 数据盘），
 * 排除 tmpfs/proc/sysfs/overlay/cgroup 等伪文件系统与 snap 只读镜像。
 * 同一设备的多个挂载点（bind / 子卷）只保留挂载点最短的那个，避免重复计量。
 */
async function sampleLinuxDisks(): Promise<DiskUsage[]> {
  let raw: string;
  try {
    raw = await fs.readFile('/proc/mounts', 'utf-8');
  } catch {
    return [];
  }
  // snap 包挂载的是只读 squashfs 镜像，不是数据盘
  const SKIP_FS = new Set(['squashfs']);
  const byDevice = new Map<string, string>(); // device -> 最短挂载点
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const device = parts[0];
    // /proc/mounts 把空格/制表符转义成 \040 \011，还原回来
    const mountpoint = parts[1].replace(/\\040/g, ' ').replace(/\\011/g, '\t');
    const fstype = parts[2];
    // 只认真实块设备（/dev/…），伪文件系统的 device 不以 /dev/ 开头，自然被排除
    if (!device.startsWith('/dev/')) continue;
    if (SKIP_FS.has(fstype)) continue;
    const prev = byDevice.get(device);
    if (prev === undefined || mountpoint.length < prev.length) {
      byDevice.set(device, mountpoint);
    }
  }
  const mountpoints = [...byDevice.values()];
  const sampled = await Promise.all(mountpoints.map((p) => sampleDiskAt(p)));
  const disks = sampled.filter((d): d is DiskUsage => d != null && d.totalBytes > 0);
  // 根卷排最前，其余按挂载路径排序
  disks.sort((a, b) => {
    if (a.path === '/') return -1;
    if (b.path === '/') return 1;
    return a.path.localeCompare(b.path);
  });
  return disks;
}

/**
 * macOS：项目所在根卷 + /Volumes 下挂载的其它卷（外接盘 / 数据盘）。
 * APFS 同容器会给出相同容量，按「总量+可用」签名去重。
 */
async function sampleMacDisks(rootPath: string): Promise<DiskUsage[]> {
  const paths = new Set<string>(['/', rootPath]);
  try {
    for (const name of await fs.readdir('/Volumes')) paths.add(`/Volumes/${name}`);
  } catch {
    /* 没有 /Volumes 或读不到就只看根卷 */
  }
  const sampled = await Promise.all([...paths].map((p) => sampleDiskAt(p)));
  const disks = sampled.filter((d): d is DiskUsage => d != null && d.totalBytes > 0);
  const seen = new Set<string>();
  const unique: DiskUsage[] = [];
  for (const d of disks) {
    const sig = `${d.totalBytes}:${d.freeBytes}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(d);
  }
  unique.sort((a, b) => {
    if (a.path === '/') return -1;
    if (b.path === '/') return 1;
    return a.path.localeCompare(b.path);
  });
  return unique;
}

/**
 * 枚举机器上的所有卷（系统盘与数据盘一并计入）。
 *  - Windows：逐个盘符（C: … Z:）探测，保留可读出容量的卷。
 *  - Linux：读 /proc/mounts 枚举真实块设备卷。
 *  - macOS：根卷 + /Volumes 下的挂载卷。
 * 任一平台枚举为空时退回项目所在卷，避免误报。
 */
/**
 * 多卷枚举缓存：盘符/挂载点变化很慢，10s 内直接复用上次结果，
 * 避免指标轮询（前端 2s 一次）在 Windows 上每轮对全部盘符逐个 statfs。
 * 项目所在卷（sampleDisk）不走此缓存，保持实时。
 */
let disksCache: { at: number; value: DiskUsage[] } | null = null;
const DISKS_CACHE_TTL_MS = 10_000;

async function sampleAllDisksUncached(platform: string, rootPath: string): Promise<DiskUsage[]> {
  if (platform === 'win32') {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const results = await Promise.all(letters.map((l) => sampleDiskAt(`${l}:\\`)));
    const disks = results.filter((d): d is DiskUsage => d != null);
    // 盘符排序，C: 在前
    disks.sort((a, b) => a.path.localeCompare(b.path));
    if (disks.length > 0) return disks;
  } else if (platform === 'linux') {
    const disks = await sampleLinuxDisks();
    if (disks.length > 0) return disks;
  } else if (platform === 'darwin') {
    const disks = await sampleMacDisks(rootPath);
    if (disks.length > 0) return disks;
  }
  const root = await sampleDisk(rootPath);
  return [root];
}

async function sampleAllDisks(platform: string, rootPath: string): Promise<DiskUsage[]> {
  const now = Date.now();
  if (disksCache && now - disksCache.at < DISKS_CACHE_TTL_MS) return disksCache.value;
  const value = await sampleAllDisksUncached(platform, rootPath);
  disksCache = { at: now, value };
  return value;
}

/* ──────────────────────────────────────────────────────────────────────────
 * 咔咔珂自身占用（app footprint）
 *
 * 这是「整个 kakake 属于自己」的磁盘占用，与系统盘的 used/free 是两套口径：
 *  - 源码版：整个项目目录 PATHS.root（含 data / plugins / node_modules 等）。
 *  - EXE 版：程序目录 ROOT_DIR + 数据目录 DATA_ROOT（exe 被启动时所在目录），
 *    两者可能在不同盘，按盘分别统计后分摊。
 *  - Android 版：程序目录 + 共享存储 /storage/emulated/0/kakake
 *    （data 软链到共享存储、downloads、sharp 依赖等外部储存都算进来）。
 *
 * 递归 stat 整个 node_modules 极慢（实测 Git Bash 下数分钟），所以：
 *  1) 只在后台低频计算一次，结果缓存 FOOTPRINT_TTL_MS（5 分钟）；
 *  2) 首次未算完时返回 ready=false / bytes=0，绝不阻塞 system/metrics 轮询；
 *  3) 单实例互斥（inflight），避免并发重复扫描；
 *  4) 单个目录超时 / 权限错误都被吞掉，不影响主指标。
 * ────────────────────────────────────────────────────────────────────────── */

const FOOTPRINT_TTL_MS = 5 * 60 * 1000;
/** 单棵目录树的扫描预算：超时即放弃该根目录（避免慢盘卡住后台） */
const FOOTPRINT_SCAN_BUDGET_MS = 60 * 1000;

type FootprintCache = {
  ready: boolean;
  bytes: number;
  /** 归一化挂载点 -> 该盘上属于 kakake 的字节数 */
  byMount: Map<string, number>;
  at: number;
};
let footprintCache: FootprintCache = { ready: false, bytes: 0, byMount: new Map(), at: 0 };
let footprintInflight: Promise<void> | null = null;

/** 归一化盘符/挂载点，用于把占用分摊到 disks 里的对应卷 */
function normalizeMount(p: string): string {
  const r = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** 两个路径是否同一目录或父子关系（用于去除重复的根目录） */
function isSameOrInside(child: string, parent: string): boolean {
  const c = normalizeMount(child);
  const p = normalizeMount(parent);
  return c === p || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`);
}

/** 收集需要统计的根目录，去掉被其它根包含的子目录，避免重复计量 */
function footprintRoots(): string[] {
  const roots = [PATHS.root];
  // EXE 版：数据目录可能与程序目录不同盘，单独计入
  if (PATHS.dataRoot && !isSameOrInside(PATHS.dataRoot, PATHS.root)) roots.push(PATHS.dataRoot);
  // Android：共享存储里的 kakake 目录（data 软链目标 / downloads / 外部依赖）
  if (IS_ANDROID || IS_TERMUX) {
    const shared = '/storage/emulated/0/kakake';
    if (fsSync.existsSync(shared) && !roots.some((r) => isSameOrInside(shared, r))) roots.push(shared);
  }
  // 去掉被更上层根目录包含的项（例如 dataRoot 就在 root 内）
  return roots.filter((r, i) => !roots.some((other, j) => j !== i && isSameOrInside(r, other)));
}

/** 递归累加目录字节数；符号链接不跟随（Android data 软链指向共享存储，跟了会重复计量） */
async function walkDirBytes(dir: string, deadline: number): Promise<number> {
  if (Date.now() > deadline) return 0;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let sum = 0;
  for (const e of entries) {
    if (Date.now() > deadline) break;
    const full = path.join(dir, e.name);
    try {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        sum += await walkDirBytes(full, deadline);
      } else if (e.isFile()) {
        const st = await fs.stat(full);
        sum += Number(st.size) || 0;
      }
    } catch {
      /* 权限 / 竞态：跳过该条目 */
    }
  }
  return sum;
}

/** 把一个根目录的占用归到它所在的挂载点 */
function mountForPath(root: string, disks: DiskUsage[]): string | null {
  const norm = normalizeMount(root);
  let best: string | null = null;
  let bestLen = -1;
  for (const d of disks) {
    const mp = normalizeMount(d.path);
    // 取最长匹配挂载点（例如 / 与 /data 同时命中时归到 /data）
    if ((norm === mp || norm.startsWith(`${mp}/`) || norm.startsWith(`${mp}\\`)) && mp.length > bestLen) {
      best = mp;
      bestLen = mp.length;
    }
  }
  return best;
}

/** 后台重算 footprint（互斥 + 缓存），不 await 也能工作 */
function scheduleFootprint(disks: DiskUsage[]): void {
  const now = Date.now();
  if (footprintInflight || (footprintCache.ready && now - footprintCache.at < FOOTPRINT_TTL_MS)) return;
  const roots = footprintRoots();
  footprintInflight = (async () => {
    const byMount = new Map<string, number>();
    let bytes = 0;
    for (const root of roots) {
      const size = await walkDirBytes(root, Date.now() + FOOTPRINT_SCAN_BUDGET_MS);
      bytes += size;
      const mp = mountForPath(root, disks);
      if (mp) byMount.set(mp, (byMount.get(mp) ?? 0) + size);
    }
    footprintCache = { ready: true, bytes, byMount, at: Date.now() };
  })()
    .catch(() => {
      /* 后台统计失败：保持 ready=false，下次轮询再试 */
    })
    .finally(() => {
      footprintInflight = null;
    });
}

/** 把缓存里的 footprint 分摊到本轮的 disks/disk 上（同步，无 IO） */
function applyFootprint(disk: DiskUsage, disks: DiskUsage[]): SystemMetrics['appFootprint'] {
  scheduleFootprint(disks);
  for (const d of [disk, ...disks]) {
    const mp = normalizeMount(d.path);
    d.appBytes = footprintCache.byMount.get(mp) ?? 0;
  }
  return { ready: footprintCache.ready, bytes: footprintCache.bytes };
}

/* ──────────────────────────────────────────────────────────────────────────
 * 高频实时采样（CPU / 内存）——总览页面积图的「毫秒级」数据源。
 *
 * 刻意与上面的 2s 全量采集 **各用一套增量基线**：全量采集每 2s 推进一次
 * prevCpu/prevCpuTotals，实时采集每 ~100ms 推进一次自己的 live* 基线，二者读的是
 * 同一份 os.cpus() 绝对计数，但各自对自己的上一帧求差，互不干扰。
 * 若共用基线，两个不同节奏的调用方会互相把对方的「上一帧」冲掉，占用率就会乱跳。
 * ────────────────────────────────────────────────────────────────────────── */

let liveProcPrevCpu: number | NodeJS.CpuUsage = process.cpuUsage();
let liveProcPrevHr = process.hrtime.bigint();
let liveProcPrimed = false;
let liveSysPrevTotals = cpuTotals();
let liveSysPrimed = false;
let liveLastAt = 0;
/** 相邻两次实时采样间隔超过它（切后台/长卡顿/标签页恢复），本帧只重新定基线，
 *  避免把一大段时间平均成一个尖峰。取 5s：正常 1s 轮询（含抖动）不会误触发，
 *  只有真正中断过才重置。 */
const LIVE_GAP_RESET_MS = 5000;

export type LiveMetrics = {
  time: number;
  cpu: {
    /** 整机所有核心总占用（0–100），跨相邻两帧统计 idle/total 得出 */
    systemPercent: number;
    /** 本进程 CPU 占用（0–100，已按物理核数归一） */
    processPercent: number;
  };
  memory: {
    systemPercent: number;
    nodePercent: number;
    systemUsedBytes: number;
    systemTotalBytes: number;
    /** 咔咔珂整棵进程树 RSS（前端主展示值） */
    nodeRssBytes: number;
    nodeProcessCount: number;
    nodeSelfRssBytes: number;
    nodeHeapUsedBytes: number;
  };
};

function sampleLiveProcessCpuPercent(reset: boolean): number {
  const read = (): number | NodeJS.CpuUsage =>
    IS_ANDROID ? readSelfCpuTicks() : process.cpuUsage();
  if (reset || !liveProcPrimed) {
    liveProcPrevCpu = read();
    liveProcPrevHr = process.hrtime.bigint();
    liveProcPrimed = true;
    return 0;
  }
  const nowCpu = read();
  const nowHr = process.hrtime.bigint();
  const elapsedNs = Number(nowHr - liveProcPrevHr);
  let usedUs: number;
  if (IS_ANDROID) {
    usedUs = ((nowCpu as unknown as number) - (liveProcPrevCpu as unknown as number)) / CPU_CLK_TCK * 1e6;
  } else {
    const diff = process.cpuUsage(liveProcPrevCpu as NodeJS.CpuUsage);
    usedUs = diff.user + diff.system;
  }
  liveProcPrevCpu = nowCpu;
  liveProcPrevHr = nowHr;
  if (!Number.isFinite(elapsedNs) || elapsedNs <= 0) return 0;
  const elapsedUs = elapsedNs / 1000;
  const cores = getPhysicalCpuCount();
  const percent = (usedUs / elapsedUs) * 100 / cores;
  return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
}

function sampleLiveSystemCpuPercent(reset: boolean): number {
  const now = cpuTotals();
  if (reset || !liveSysPrimed) {
    liveSysPrevTotals = now;
    liveSysPrimed = true;
    return 0;
  }
  const idleDiff = now.idle - liveSysPrevTotals.idle;
  const totalDiff = now.total - liveSysPrevTotals.total;
  liveSysPrevTotals = now;
  if (totalDiff <= 0) return 0;
  return clampPercent((1 - idleDiff / totalDiff) * 100);
}

/**
 * 高频实时指标：只采 CPU / 内存这类变化快、开销又极低的数据（无磁盘、无主机信息枚举）。
 * 供总览页以毫秒级间隔轮询（见前端 LIVE_SAMPLE_MS）——比全量 collectSystemMetrics 轻得多。
 */
export function collectLiveMetrics(): LiveMetrics {
  const now = Date.now();
  const reset = liveLastAt === 0 || now - liveLastAt > LIVE_GAP_RESET_MS;
  liveLastAt = now;

  const mem = process.memoryUsage();
  const tree = collectProcessTreeMemory();
  const total = os.totalmem();
  const free = getAvailableMemoryBytes();
  const systemUsed = Math.max(0, total - free);

  return {
    time: now,
    cpu: {
      systemPercent: sampleLiveSystemCpuPercent(reset),
      processPercent: sampleLiveProcessCpuPercent(reset),
    },
    memory: {
      systemPercent: total > 0 ? clampPercent((systemUsed / total) * 100) : 0,
      nodePercent: total > 0 ? clampPercent((tree.totalRssBytes / total) * 100) : 0,
      systemUsedBytes: systemUsed,
      systemTotalBytes: total,
      nodeRssBytes: tree.totalRssBytes,
      nodeProcessCount: tree.processCount,
      nodeSelfRssBytes: tree.selfRssBytes,
      nodeHeapUsedBytes: mem.heapUsed,
    },
  };
}

/** 采集本进程 + 宿主卷指标（轻量，可频繁调用） */
export async function collectSystemMetrics(): Promise<SystemMetrics> {
  const mem = process.memoryUsage();
  const tree = collectProcessTreeMemory();
  const total = os.totalmem();
  const free = getAvailableMemoryBytes();
  const systemUsed = Math.max(0, total - free);
  const cpus = os.cpus();
  const platform = os.platform();
  const release = os.release();

  const disk = await sampleDisk(PATHS.root);
  const disks = await sampleAllDisks(platform, PATHS.root);
  const appFootprint = applyFootprint(disk, disks);

  return {
    time: Date.now(),
    uptimeSec: Math.floor(process.uptime()),
    systemUptimeSec: Math.floor(os.uptime()),
    frameworkVersion: getFrameworkVersion(),
    host: {
      hostname: os.hostname(),
      platform,
      platformLabel: getOsDisplayLabel(),
      runtime: getRuntimeKind(),
      release,
      arch: os.arch(),
      type: os.type(),
      nodeVersion: process.version,
    },
    cpu: {
      processPercent: sampleProcessCpuPercent(),
      systemPercent: sampleSystemCpuPercent(),
      perCore: sampledPerCorePercent(),
      cores: getPhysicalCpuCount(),
      physicalCores: getPhysicalCoreCount(),
      coresOnline: getOnlineCpuCount(),
      model: getCpuModel() || cpus[0]?.model?.trim() || 'CPU',
      speedMHz: Number(cpus[0]?.speed) || getCpuMaxSpeedMHz(),
    },
    memory: {
      processPercent: total > 0 ? clampPercent((mem.rss / total) * 100) : 0,
      processRssBytes: mem.rss,
      processHeapUsedBytes: mem.heapUsed,
      // 咔咔珂整棵进程树（bootstrap 父 + main + watchdog + 插件子进程 + 浏览器进程）
      nodeRssBytes: tree.totalRssBytes,
      nodeProcessCount: tree.processCount,
      nodeSelfRssBytes: tree.selfRssBytes,
      nodePercent: total > 0 ? clampPercent((tree.totalRssBytes / total) * 100) : 0,
      nodeHeapUsedBytes: mem.heapUsed,
      systemUsedBytes: systemUsed,
      systemTotalBytes: total,
      systemPercent: total > 0 ? clampPercent((systemUsed / total) * 100) : 0,
    },
    disk,
    disks,
    appFootprint,
  };
}
