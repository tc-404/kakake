import os from 'node:os';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { PATHS } from '../paths.js';
import { getFrameworkVersion } from '../admin/agreement.service.js';
import {
  getAvailableMemoryBytes,
  getCpuMaxSpeedMHz,
  getCpuModel,
  getOnlineCpuCount,
  getPhysicalCpuCount,
  getRuntimeKind,
  getRuntimeLabel,
  IS_ANDROID,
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
    /** 物理存在的核心数（安卓会下线空闲核，这里取不受在线状态影响的值） */
    cores: number;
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
  disk: {
    /** 项目所在卷已用百分比 */
    usedPercent: number;
    usedBytes: number;
    totalBytes: number;
    freeBytes: number;
    path: string;
  };
  /** 机器上枚举到的所有卷（Windows 为各盘符；其它平台通常仅项目所在卷） */
  disks: {
    usedPercent: number;
    usedBytes: number;
    totalBytes: number;
    freeBytes: number;
    path: string;
  }[];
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

async function sampleDiskAt(rootPath: string): Promise<SystemMetrics['disk'] | null> {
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
    return { usedPercent, usedBytes, totalBytes, freeBytes, path: rootPath };
  } catch {
    return null;
  }
}

async function sampleDisk(rootPath: string): Promise<SystemMetrics['disk']> {
  const d = await sampleDiskAt(rootPath);
  if (d) return d;
  return { usedPercent: 0, usedBytes: 0, totalBytes: 0, freeBytes: 0, path: rootPath };
}

/**
 * Linux：从 /proc/mounts 枚举真实块设备卷（系统盘 + 数据盘），
 * 排除 tmpfs/proc/sysfs/overlay/cgroup 等伪文件系统与 snap 只读镜像。
 * 同一设备的多个挂载点（bind / 子卷）只保留挂载点最短的那个，避免重复计量。
 */
async function sampleLinuxDisks(): Promise<SystemMetrics['disk'][]> {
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
  const disks = sampled.filter((d): d is SystemMetrics['disk'] => d != null && d.totalBytes > 0);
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
async function sampleMacDisks(rootPath: string): Promise<SystemMetrics['disk'][]> {
  const paths = new Set<string>(['/', rootPath]);
  try {
    for (const name of await fs.readdir('/Volumes')) paths.add(`/Volumes/${name}`);
  } catch {
    /* 没有 /Volumes 或读不到就只看根卷 */
  }
  const sampled = await Promise.all([...paths].map((p) => sampleDiskAt(p)));
  const disks = sampled.filter((d): d is SystemMetrics['disk'] => d != null && d.totalBytes > 0);
  const seen = new Set<string>();
  const unique: SystemMetrics['disk'][] = [];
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
let disksCache: { at: number; value: SystemMetrics['disk'][] } | null = null;
const DISKS_CACHE_TTL_MS = 10_000;

async function sampleAllDisksUncached(platform: string, rootPath: string): Promise<SystemMetrics['disk'][]> {
  if (platform === 'win32') {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const results = await Promise.all(letters.map((l) => sampleDiskAt(`${l}:\\`)));
    const disks = results.filter((d): d is SystemMetrics['disk'] => d != null);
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

async function sampleAllDisks(platform: string, rootPath: string): Promise<SystemMetrics['disk'][]> {
  const now = Date.now();
  if (disksCache && now - disksCache.at < DISKS_CACHE_TTL_MS) return disksCache.value;
  const value = await sampleAllDisksUncached(platform, rootPath);
  disksCache = { at: now, value };
  return value;
}

function platformLabel(platform: string, release: string): string {
  switch (platform) {
    case 'win32':
      return `Windows ${release}`;
    case 'darwin':
      return `macOS ${release}`;
    default:
      // linux / android（Termux）由 runtime-env 统一给出可读名
      return getRuntimeLabel();
  }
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

  return {
    time: Date.now(),
    uptimeSec: Math.floor(process.uptime()),
    systemUptimeSec: Math.floor(os.uptime()),
    frameworkVersion: getFrameworkVersion(),
    host: {
      hostname: os.hostname(),
      platform,
      platformLabel: platformLabel(platform, release),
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
  };
}
