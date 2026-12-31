import { createRequire } from 'node:module';
import path from 'node:path';
import { PATHS } from '../paths.js';
import type { SharpFactory, SharpInstance } from './sharp-loader.js';

/**
 * Android 版纯 JS 图片引擎适配器。
 *
 * 背景：sharp 的原生二进制依赖 glibc（libc.so.6 / ld-linux-aarch64.so.1），
 * Android 用 bionic libc，物理上无法 dlopen；官方也没有 Android 预编译包。
 * 这里实现 sharp 兼容垫片最常用的三个操作：解码成 RGBA、读尺寸、把 RGBA 编码成 PNG（插件 / 图片引擎用；图片混淆已改为纯 Node 自研编解码，不再走这里）。
 * 这里用零原生依赖的 pngjs / jpeg-js 实现同形状接口，让上层零改动。
 *
 * 桌面版不走这里，仍用真正的 sharp（性能更好、格式更全）。
 * Android 支持 PNG / JPEG；webp/avif/gif 等格式会在解码时给出明确错误。
 */

type JsEngine = {
  sharp: SharpFactory;
  version: string;
};

let cached: Promise<JsEngine | null> | null = null;

/**
 * 统一走 sharp-shim.mjs（与插件 ESM hook 重定向用的是同一个文件）：
 * 它已实现 PNG/JPEG 编解码 + SVG 栅格化（resvg-wasm + Android 系统字体）。
 * 之前这里另有一套只支持 PNG/JPEG 的实现，导致插件能渲染 SVG 但后端图片混淆不能，
 * 两处行为不一致。现在后端也加载 shim，全平台一套逻辑。
 */
async function loadFromShim(): Promise<JsEngine | null> {
  try {
    const { pathToFileURL } = await import('node:url');
    const shimPath = path.join(PATHS.root, 'sharp-shim.mjs');
    const mod = await import(pathToFileURL(shimPath).href);
    const factory = (mod.default ?? mod) as SharpFactory;
    if (typeof factory !== 'function') return null;
    return { sharp: factory, version: 'js-image-engine/1.0' };
  } catch {
    return null;
  }
}

function loadModule(name: string): unknown {
  // 从项目根/runtime-deps 解析（构建脚本把纯 JS 包预置到这里）
  const base = path.join(PATHS.root, 'runtime-deps', 'package.json');
  const req = createRequire(base);
  return req(name);
}

/** 把 PNG/JPEG 字节解成 RGBA */
async function decode(bytes: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  // 探测格式：PNG 头 89 50 4E 47；JPEG 头 FF D8
  const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!isPng && !isJpeg) {
    throw new Error('Android 图片引擎当前支持 PNG / JPEG 格式；其他格式请改用桌面版');
  }
  if (isPng) {
    const mod = loadModule('pngjs') as { PNG: { sync: { read(buf: Buffer, opts?: object): { data: Buffer; width: number; height: number } } } };
    const png = mod.PNG.sync.read(bytes, { skipRescale: true });
    return { data: png.data, width: png.width, height: png.height };
  }
  const mod = loadModule('jpeg-js') as { decode(buf: Buffer, opts?: object): { data: Buffer; width: number; height: number } };
  const img = mod.decode(bytes, { useTArray: true, formatAsRGBA: true });
  return { data: img.data, width: img.width, height: img.height };
}

/** 把 RGBA 编码成 PNG */
function encodePng(rgba: Buffer, width: number, height: number): Buffer {
  const mod = loadModule('pngjs') as {
    PNG: {
      new (opts: { width: number; height: number }): { data: Buffer };
      sync: { write(png: { data: Buffer }): Buffer };
    };
  };
  const png = new mod.PNG({ width, height });
  rgba.copy(png.data, 0, 0, Math.min(rgba.length, png.data.length));
  // 必须用 PNG.sync.write —— png.pack() 是异步流接口，直接 .pack().pack() 会
  // 在流已结束后继续写入（ERR_STREAM_WRITE_AFTER_END）。本机实测 sync.write 正确。
  return mod.PNG.sync.write(png);
}

/** 构造与 sharp 同形状的工厂函数 */
function buildFactory(): SharpFactory {
  const factory = ((input: Buffer | Uint8Array, options?: {
    raw?: { width: number; height: number; channels: number };
  }) => {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const rawInput = options?.raw;
    let decoded: { data: Buffer; width: number; height: number } | null = null;
    // 链式状态：sharp 的 .raw() 决定 toBuffer 输出原始像素，.png() 决定输出 PNG 字节。
    // 图片混淆正是用这两种模式：解码走 raw，编码走 png。
    let wantPng = false;

    const instance: SharpInstance = {
      async metadata() {
        if (rawInput) return { width: rawInput.width, height: rawInput.height };
        decoded = await decode(bytes);
        return { width: decoded.width, height: decoded.height };
      },
      ensureAlpha() {
        return instance;
      },
      raw() {
        wantPng = false;
        return instance;
      },
      png() {
        wantPng = true;
        return instance;
      },
      async toBuffer(opts?: { resolveWithObject: true }) {
        if (wantPng) {
          // .png() 模式：把原始 RGBA 编成 PNG
          const src = rawInput ? bytes : (decoded ?? (decoded = await decode(bytes))).data;
          const w = rawInput?.width ?? decoded!.width;
          const h = rawInput?.height ?? decoded!.height;
          const png = encodePng(src, w, h);
          return (opts?.resolveWithObject ? { data: png, info: { width: w, height: h } } : png) as never;
        }
        // .raw() / 默认模式：返回原始 RGBA（图片混淆 decodeImage 要的就是这个）
        const src = rawInput ? bytes : (decoded ?? (decoded = await decode(bytes))).data;
        const w = rawInput?.width ?? decoded!.width;
        const h = rawInput?.height ?? decoded!.height;
        if (opts?.resolveWithObject) return { data: src, info: { width: w, height: h } } as never;
        return src as never;
      },
    };
    return instance;
  }) as SharpFactory;
  factory.versions = { sharp: 'js-image-engine (pngjs+jpeg-js)', vips: 'pure-js' };
  return factory;
}

/**
 * 尝试加载纯 JS 引擎。包缺失/损坏返回 null（不缓存失败，装好后下次可生效）。
 */
export async function tryJsImageEngine(): Promise<JsEngine | null> {
  if (!cached) {
    cached = (async () => {
      // 优先用统一的 shim（含 SVG/字体支持），与插件走同一套实现
      const viaShim = await loadFromShim();
      if (viaShim) return viaShim;
      // 兜底：老的内建实现（仅 PNG/JPEG），shim 缺失时用
      try {
        loadModule('pngjs');
        loadModule('jpeg-js');
        return { sharp: buildFactory(), version: 'js-image-engine/1.0' };
      } catch {
        return null;
      }
    })().then((res) => {
      if (!res) cached = null;
      return res;
    });
  }
  return cached;
}
