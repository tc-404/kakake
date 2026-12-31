import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  aesDecrypt,
  aesEncrypt,
  byteStreamDeobfuscate,
  byteStreamObfuscate,
  decodeContainer,
  isContainer,
  ObfCancelled,
  peekImageSize,
  pixelFamilyDecrypt,
  pixelFamilyEncrypt,
  pixelFamilyTransform,
  pixelFamilyUntransform,
  seedFromPassword,
  sniffImageMime,
  type AesCipher,
  type AesKdf,
  type ByteScheme,
  type ObfMeta,
  type ObfProgress,
  type ParsedContainer,
  type PixelMode,
  type PixelPlan,
  type RouteId,
} from './image-obf-core.js';
import {
  decodeImageToRgba,
  downscaleToMaxSide,
  encodeJpegRgba,
  encodePng,
  readJpegOrientation,
} from './image-codec.js';
import {
  obfOutDir,
  removeObfInput,
  writeObfOut,
  writeObfPreview,
} from './obf-temp.store.js';

/**
 * 图片混淆的服务端执行引擎（纯 Node.js）。
 *
 * 设计要点：
 * - 所有路线都在 Node 进程内完成：node:crypto 做 AES / KDF，纯 JS 做像素置乱与图片预览编解码，
 *   不调用 sharp 原生模块、不用 wasm、不依赖浏览器 canvas 或任何外部程序。
 * - 像素类路线（2~6）的 v2 容器直接保存「原图字节的 AES-256-GCM 密文」：
 *   输出体积 ≈ 原图（+约 300 字节头），还原后与输入逐字节相同（同格式、同分辨率、同体积），
 *   速度只取决于磁盘与 AES-NI（通常几十到几百毫秒）。
 * - 像素置乱算法只用来生成一张 384px 的「噪点预览图」（JPEG），不进入容器、不参与还原。
 * - 历史 v1 容器（旧版导出）仍能还原：route 1 AES、route 7 字节流、route 2~6 像素置乱按旧规则解。
 * - 主要耗时阶段（预览解码/置乱/编码）之间可响应取消；同步段落很短，不会长时间占住事件循环。
 */

export type ObfServerSpec = {
  op: 'obf' | 'deobf';
  route: RouteId;
  scheme: number;
  blockSize: number;
  preserveAlpha: boolean;
  cipher: AesCipher;
  kdf: AesKdf;
  iterations: number;
  /** 口令（仅在本次任务内存中使用，不落盘、不写日志） */
  password: string;
  /** 原始文件名 */
  name: string;
};

export type ObfJobStatus = 'running' | 'done' | 'error' | 'cancelled';

export type ObfJob = {
  id: string;
  op: 'obf' | 'deobf';
  status: ObfJobStatus;
  progress: ObfProgress;
  error?: string;
  /** 完成后可下载的 token */
  token?: string;
  outName?: string;
  outMime?: string;
  outSize?: number;
  /** 结果图片分辨率（非图片结果为 0） */
  width?: number;
  height?: number;
  /** 混淆时的噪点预览图 token（仅像素路线 + 可解码源图时有） */
  previewToken?: string;
  createdAt: number;
};

const jobs = new Map<string, ObfJob>();
const cancelled = new Set<string>();

/** 并发闸：JPEG 解码 / PNG 编码是同步 CPU 计算，放开并发会把事件循环堵死 */
const OBF_MAX_RUNNING = 1;
const OBF_MAX_QUEUE = 2;
let obfRunning = 0;
const obfWaiters: Array<() => void> = [];
/** 已结束任务记录保留时长（前端轮询取结果用），超时即清，Map 不会无界增长 */
const OBF_JOB_TTL_MS = 10 * 60_000;
const OBF_MAX_JOBS = 200;

function obfAcquire(): Promise<void> {
  if (obfRunning < OBF_MAX_RUNNING) {
    obfRunning += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => obfWaiters.push(resolve));
}

function obfRelease(): void {
  obfRunning -= 1;
  const next = obfWaiters.shift();
  if (next) next();
}

function pruneObfJobs(): void {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (j.status !== 'running' && now - j.createdAt > OBF_JOB_TTL_MS) jobs.delete(id);
  }
  if (jobs.size > OBF_MAX_JOBS) {
    const finished = [...jobs.entries()]
      .filter(([, j]) => j.status !== 'running')
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [id] of finished) {
      if (jobs.size <= OBF_MAX_JOBS) break;
      jobs.delete(id);
    }
  }
}

function report(job: ObfJob, done: number): void {
  job.progress = { done, total: 100 };
}

function byteSchemeOf(scheme: number): ByteScheme {
  return scheme === 2 ? 'shuffle' : scheme === 3 ? 'bitperm' : 'xor';
}

function pixelModeOf(scheme: number): PixelMode {
  return scheme === 2 ? 'block' : scheme === 3 ? 'row' : 'perPixel';
}

function replaceExt(name: string, ext: string): string {
  const base = name.replace(/\.[A-Za-z0-9]+$/, '');
  return `${base || 'restored'}${ext}`;
}

/** 噪点预览图最长边（像素）：只用于界面展示「混淆后长什么样」，越小越快 */
const PREVIEW_MAX_SIDE = 384;
/** 预览解码的源图上限：超过就不解码（只影响预览，不影响混淆/还原） */
const PREVIEW_SOURCE_MAX_PIXELS = 40_000_000;

/**
 * 生成混淆后的噪点预览图：解码源图 → 缩到 ≤384px → 套用所选像素路线置乱 → JPEG。
 * 任何一步失败都返回 null（不支持解码的格式直接不出预览，不影响混淆结果）。
 */
function buildNoisePreview(input: Uint8Array, route: 2 | 3 | 4 | 5 | 6, spec: ObfServerSpec): Uint8Array | null {
  try {
    // 超大图解码成 RGBA 会吃掉数百 MB 内存、拖慢混淆：只给预览设上限，超过就不出预览
    const peek = peekImageSize(input);
    if (peek && (peek.w <= 0 || peek.h <= 0 || peek.w * peek.h > PREVIEW_SOURCE_MAX_PIXELS)) return null;
    const img = decodeImageToRgba(input);
    if (!img) return null;
    const small = downscaleToMaxSide(img, PREVIEW_MAX_SIDE);
    const plan: PixelPlan = {
      route,
      scheme: spec.scheme,
      blockSize: spec.blockSize,
      preserveAlpha: route === 2 && spec.scheme === 1 ? spec.preserveAlpha : false,
      seed: seedFromPassword(spec.password),
      name: 'preview',
    };
    const res = pixelFamilyTransform(plan, small.data, small.width, small.height);
    return encodeJpegRgba(res.data, res.width, res.height, 0.78);
  } catch {
    return null;
  }
}

function isPixelRoute(route: number): route is 2 | 3 | 4 | 5 | 6 {
  return route >= 2 && route <= 6;
}

/** 图片的「显示尺寸」：JPEG 带 EXIF 旋转（orientation 5~8）时宽高互换，和浏览器/预览看到的一致 */
function imageDisplayDims(input: Uint8Array): { w: number; h: number } | null {
  const peek = peekImageSize(input);
  if (!peek) return null;
  if (input.length > 2 && input[0] === 0xff && input[1] === 0xd8) {
    const o = readJpegOrientation(input);
    if (o >= 5 && o <= 8) return { w: peek.h, h: peek.w };
  }
  return peek;
}

/** 旧版 v1 像素容器（payload = 置乱后的 PNG 图片）还原 */
async function restoreLegacyPixelContainer(parsed: ParsedContainer, password: string): Promise<{
  bytes: Uint8Array;
  name: string;
}> {
  const img = decodeImageToRgba(parsed.payload);
  if (!img) {
    throw new Error('旧版混淆文件（v1 像素路线）的载荷无法解码（仅支持 PNG 载荷），请用导出它的旧版本还原');
  }
  const res = pixelFamilyUntransform(parsed, img.data, img.width, img.height, seedFromPassword(password));
  return {
    bytes: encodePng(res.data, res.width, res.height),
    name: replaceExt(parsed.meta.name || 'restored', '.png'),
  };
}

async function runJob(job: ObfJob, spec: ObfServerSpec, inputPath: string): Promise<void> {
  try {
    const input = new Uint8Array(fs.readFileSync(inputPath));
    let out: Uint8Array;
    let outName: string;
    let outMime: string;
    let outW = 0;
    let outH = 0;
    let preview: Uint8Array | null = null;
    const opts = { shouldCancel: () => cancelled.has(job.id) };

    if (spec.op === 'obf') {
      report(job, 10);
      if (spec.route === 1) {
        out = await aesEncrypt(input, spec.password, spec.cipher, spec.kdf, spec.iterations, spec.name, opts);
        outName = `${spec.name}.kkobf`;
        outMime = 'application/octet-stream';
      } else if (spec.route === 7) {
        out = await byteStreamObfuscate(input, spec.password, byteSchemeOf(spec.scheme), spec.name, opts);
        outName = `${spec.name}.kkobf`;
        outMime = 'application/octet-stream';
      } else {
        const route = spec.route as 2 | 3 | 4 | 5 | 6;
        const peek = imageDisplayDims(input);
        const seed = seedFromPassword(spec.password);
        const meta: ObfMeta = {
          name: spec.name,
          mime: sniffImageMime(input) || 'application/octet-stream',
          origSize: input.byteLength,
          seed,
        };
        if (peek) {
          meta.width = peek.w;
          meta.height = peek.h;
        }
        if (route === 2) {
          const mode = pixelModeOf(spec.scheme);
          meta.pixelMode = mode;
          if (mode === 'block') meta.blockSize = spec.blockSize;
          meta.preserveAlpha = spec.preserveAlpha && mode === 'perPixel';
        }
        if (cancelled.has(job.id)) throw new ObfCancelled();
        report(job, 35);
        out = await pixelFamilyEncrypt(input, spec.password, route, meta, opts);
        outName = `${spec.name}.kkobf`;
        outMime = 'application/octet-stream';
        if (peek) {
          outW = peek.w;
          outH = peek.h;
        }
        if (cancelled.has(job.id)) throw new ObfCancelled();
        report(job, 70);
        preview = buildNoisePreview(input, route, spec);
        report(job, 90);
      }
      // 容器类结果本身不可预览，但界面标题可以显示原图分辨率（来自文件头嗅探）
      if (!outW || !outH) {
        const src = imageDisplayDims(input);
        if (src) {
          outW = src.w;
          outH = src.h;
        }
      }
    } else {
      if (!isContainer(input)) throw new Error('不是有效的混淆文件（文件头不符）');
      const parsed = decodeContainer(input);
      report(job, 15);
      if (parsed.version === 2) {
        // 现行格式：还原 = 解密原图字节，逐字节等于原文件
        out = await pixelFamilyDecrypt(parsed, spec.password, opts);
        outMime = parsed.meta.mime || sniffImageMime(out) || 'application/octet-stream';
        outName = parsed.meta.name || 'restored';
      } else if (parsed.route === 1) {
        out = await aesDecrypt(parsed, spec.password, opts);
        outMime = sniffImageMime(out) || 'application/octet-stream';
        outName = parsed.meta.name || 'restored';
      } else if (parsed.route === 7) {
        out = await byteStreamDeobfuscate(parsed, spec.password, opts);
        outMime = sniffImageMime(out) || 'application/octet-stream';
        outName = parsed.meta.name || 'restored';
      } else {
        const legacy = await restoreLegacyPixelContainer(parsed, spec.password);
        out = legacy.bytes;
        outName = legacy.name;
        outMime = 'image/png';
      }
      const peek = peekImageSize(out);
      if (peek) {
        outW = peek.w;
        outH = peek.h;
      }
      report(job, 90);
    }
    if (cancelled.has(job.id)) throw new ObfCancelled();

    const token = randomUUID();
    writeObfOut(token, { name: outName, mime: outMime, size: out.byteLength, createdAt: Date.now() }, out);
    job.token = token;
    job.outName = outName;
    job.outMime = outMime;
    job.outSize = out.byteLength;
    job.width = outW;
    job.height = outH;
    if (preview) {
      writeObfPreview(token, preview);
      job.previewToken = token;
    }
    job.status = 'done';
    report(job, 100);
  } catch (err) {
    if (err instanceof ObfCancelled || cancelled.has(job.id)) {
      job.status = 'cancelled';
      job.error = '已取消';
    } else {
      job.status = 'error';
      job.error = err instanceof Error ? err.message : '处理失败';
    }
  } finally {
    // 输入文件无论成败都删掉，不占磁盘
    removeObfInput(job.id);
    cancelled.delete(job.id);
  }
}

export function startObfJob(spec: ObfServerSpec, inputPath: string): string {
  pruneObfJobs();
  // 容量闸同步检查：处理中 1 个 + 排队最多 2 个，超出直接拒绝而不是默默堆积
  if (obfRunning >= OBF_MAX_RUNNING && obfWaiters.length >= OBF_MAX_QUEUE) {
    throw new Error('已有图片任务在处理中，请等待完成后再试');
  }
  const id = randomUUID();
  const job: ObfJob = {
    id,
    op: spec.op,
    status: 'running',
    progress: { done: 0, total: 100 },
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  // 不 await：立即返回任务 ID，前端轮询进度；排队由信号量接管
  void (async () => {
    await obfAcquire();
    try {
      await runJob(job, spec, inputPath);
    } finally {
      obfRelease();
    }
  })();
  return id;
}

export function getObfJob(id: string): ObfJob | undefined {
  return jobs.get(id);
}

export function cancelObfJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job || job.status !== 'running') return false;
  cancelled.add(id);
  return true;
}

/** 清空所有任务记录（配合临时目录一起清） */
export function clearObfJobs(): void {
  for (const id of [...jobs.keys()]) cancelled.add(id);
  jobs.clear();
}

/** 任务数量（供排查/日志用） */
export function obfJobCount(): number {
  return jobs.size;
}

export { obfOutDir };
