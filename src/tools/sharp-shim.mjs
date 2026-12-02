/**
 * Android 版 sharp 兼容垫片（纯 JS，零原生依赖）。
 *
 * 用途：插件里 `import sharp from 'sharp'` 是 ESM 静态导入，走 Node 模块解析，
 * 不会经过 sharp-loader 的 requireSharp() 适配器。项目已有的 ESM resolve hook
 * 在 Android 上把裸 specifier 'sharp' 重定向到本文件，让依赖 sharp 的插件零改动可用。
 *
 * 实现基于 pngjs + jpeg-js（构建时预置到 <project>/runtime-deps/node_modules/）。
 * 覆盖图片混淆工具/常见插件用到的核心操作：metadata / resize / ensureAlpha /
 * raw / png / jpeg / toBuffer / toFile。
 * 桌面版不会用到本文件，仍加载真正的 sharp。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_ANDROID = process.platform === 'android';
const HERE = path.dirname(fileURLToPath(import.meta.url));
// 纯 JS 图像库（pngjs / jpeg-js）预置在 <projectDir>/runtime-deps/node_modules/，
// 所以 createRequire 的基准必须是 runtime-deps/package.json，而不是本文件所在的 projectDir
// ——否则 Node 会去 <projectDir>/node_modules 找，那里没有这两个包。
const req = createRequire(path.join(HERE, 'runtime-deps', 'package.json'));

function load(name) {
  return req(name);
}

/** 是否为 SVG 输入（文本格式：以 <?xml 或 <svg 开头，可能带 BOM/空白） */
function isSvg(bytes) {
  const head = bytes.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('<svg') || head.startsWith('<?xml');
}

/**
 * 用纯 WebAssembly 的 @resvg/resvg-wasm 把 SVG 栅格化成 PNG。
 * 不用 napi 原生模块（nodejs-mobile 的 libnode 缺 N-API 符号，dlopen 失败）。
 * initWasm 全局只能调一次，用 Promise 缓存。
 */
let wasmReady = null;
async function getResvg() {
  if (!wasmReady) {
    wasmReady = (async () => {
      const fs = await import('node:fs');
      const { pathToFileURL } = await import('node:url');
      // 包在 runtime-deps/node_modules 下，不在 shim 所在目录的 node_modules，
      // 裸 import 解析不到——必须用 createRequire.resolve 拿绝对路径再 import。
      const modulePath = req.resolve('@resvg/resvg-wasm');
      const mod = await import(pathToFileURL(modulePath).href);
      const api = mod.default && mod.default.initWasm ? mod.default : mod;
      const wasmPath = req.resolve('@resvg/resvg-wasm/index_bg.wasm');
      const wasmBytes = fs.readFileSync(wasmPath);
      await api.initWasm(WebAssembly.compile(wasmBytes));
      return api;
    })().catch((e) => { wasmReady = null; throw e; });
  }
  return wasmReady;
}

/**
 * 加载 Android 系统字体作为 resvg-wasm 的 fontBuffers。
 * WASM 环境读不到系统字体目录（loadSystemFonts/fontFiles 是给原生版用的），
 * 不显式传字体就会渲染出色块正常、文字全无的"纯白卡片"。
 * 只读一次缓存；字体的 family 名由 resvg 从字体文件内部读取，能与 SVG 里的
 * sans-serif / monospace / Microsoft YaHei 等声明自动匹配。
 */
let fontBuffersReady = null;
async function getFontBuffers() {
  if (!fontBuffersReady) {
    fontBuffersReady = (async () => {
      const fs = await import('node:fs');
      // 优先用 APK 内置的精简字体（约 5.8MB，覆盖 GB2312 + 插件用字）。
      // 系统 NotoSansCJK 是 32MB TTC，resvg-wasm 每次构造 Resvg 都重新解析，
      // 真机上会把 fortune 的 composite 蒙层拖到插件 30 秒超时以上。
      const candidates = [
        path.join(HERE, 'runtime-deps', 'fonts', 'android-cjk-subset.ttf'),
        '/system/fonts/NotoSansCJK-Regular.ttc',
        '/system/fonts/SysSans-Hans-Regular.ttf',
      ];
      for (const p of candidates) {
        try {
          if (fs.existsSync(p)) return [new Uint8Array(fs.readFileSync(p))];
        } catch { /* 继续尝试下一个候选 */ }
      }
      return [];
    })();
  }
  return fontBuffersReady;
}

async function renderSvg(bytes) {
  const mod = await getResvg();
  const fontBuffers = await getFontBuffers();
  const svgText = bytes.toString('utf8');
  // 阴影/圆形蒙层等 SVG 没有文字，带字体只会无谓拖慢渲染。
  const hasText = /<text[\s>]/.test(svgText);
  const options = hasText && fontBuffers.length
    ? {
        font: {
          fontBuffers,
          loadSystemFonts: false,
          // SVG 声明的 Segoe UI / Microsoft YaHei / Consolas 在 Android 都不存在。
          // 内置子集字体同时覆盖中文与 ASCII，优先让它兜底。
          defaultFontFamily: 'Noto Sans CJK SC',
          sansSerifFamily: 'Noto Sans CJK SC',
          monospaceFamily: 'Noto Sans CJK SC',
          serifFamily: 'Noto Sans CJK SC',
        },
      }
    : {};
  const rendered = new mod.Resvg(svgText, options).render();
  return {
    data: Buffer.from(rendered.asPng()),
    width: rendered.width,
    height: rendered.height,
    svg: true,
  };
}

async function decode(bytes) {
  // SVG 必须在 PNG/JPEG 幻数判断之前处理（SVG 是文本，没有这些幻数）
  if (isSvg(bytes)) return await renderSvg(bytes);
  const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!isPng && !isJpeg) throw new Error('Android 图片引擎支持 PNG / JPEG / SVG；其他格式请改用桌面版');
  if (isPng) {
    const { PNG } = load('pngjs');
    const p = PNG.sync.read(bytes, { skipRescale: true });
    return { data: p.data, width: p.width, height: p.height };
  }
  const jpeg = load('jpeg-js');
  const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
  return { data: Buffer.from(img.data), width: img.width, height: img.height };
}

function encodePng(data, width, height) {
  const { PNG } = load('pngjs');
  const png = new PNG({ width, height });
  Buffer.from(data).copy(png.data, 0, 0, Math.min(data.length, png.data.length));
  return PNG.sync.write(png);
}

function encodeJpeg(data, width, height, quality = 80) {
  const jpeg = load('jpeg-js');
  return jpeg.encode({ data: new Uint8Array(data), width, height }, quality).data;
}

/** 最小 sharp 实例：链式调用，最后 toBuffer/toFile 产出 */
function makeInstance(input, opts = {}) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const rawInput = opts.raw;
  let state = null; // { data, width, height }
  let mode = 'raw'; // raw | png | jpeg
  let jpegQuality = 80;

  const ensure = async () => {
    if (state) return state;
    if (rawInput) {
      state = { data: bytes, width: rawInput.width, height: rawInput.height };
    } else {
      state = await decode(bytes);
    }
    return state;
  };

  const api = {
    metadata: async () => {
      const s = await ensure();
      return { width: s.width, height: s.height, format: 'png', channels: 4 };
    },
    ensureAlpha() { return api; },
    raw() { mode = 'raw'; return api; },
    png() { mode = 'png'; return api; },
    jpeg(options) { mode = 'jpeg'; if (options && typeof options.quality === 'number') jpegQuality = options.quality; return api; },
    resize() { return api; }, // 纯 JS 引擎不做缩放；插件多数只做编解码
    flatten() { return api; },
    rotate() { return api; },
    async toBuffer(options) {
      const s = await ensure();
      let out;
      if (s.svg) {
        // SVG 已由 resvg 渲染成 PNG 字节，不能再当 RGBA 二次编码。
        // 尺寸用 render() 返回的真实值（已存进 state）。
        if (mode === 'jpeg') {
          const rgba = await decode(s.data);
          out = encodeJpeg(rgba.data, rgba.width, rgba.height, jpegQuality);
        } else {
          out = s.data;
        }
      } else if (mode === 'png') out = encodePng(s.data, s.width, s.height);
      else if (mode === 'jpeg') out = encodeJpeg(s.data, s.width, s.height, jpegQuality);
      else out = s.data;
      if (options && options.resolveWithObject) {
        return { data: out, info: { width: s.width, height: s.height, channels: 4 } };
      }
      return out;
    },
    async toFile(file) {
      const buf = await api.toBuffer();
      const { writeFileSync } = await import('node:fs');
      writeFileSync(file, buf);
      return { width: (await ensure()).width, height: (await ensure()).height, format: mode };
    },
  };
  return api;
}

function fallbackSharp(input, opts) {
  return makeInstance(input, opts);
}
fallbackSharp.versions = { sharp: 'js-shim (pngjs+jpeg-js)', vips: 'pure-js', android: '1.0' };
fallbackSharp.cache = () => {};
fallbackSharp.concurrency = () => 1;
fallbackSharp.simd = () => false;

/**
 * 优先使用真正的 sharp（Android 上会自动 fallback 到官方 WASM 后端），
 * 它支持 create/composite/blur/resize 全套图像合成，fortune 这类插件需要它。
 * 精简实现只作为 WASM 不可用时的兜底（仅 PNG/JPEG/SVG 基础编解码）。
 * 顶层 await：ESM 模块加载时即决定导出哪个工厂。
 */
/**
 * Android 上的 sharp WASM 使用 shared WebAssembly.Memory，toBuffer() 返回的
 * Buffer 由 SharedArrayBuffer 支撑。Node 18 的 fetch/Blob 等 Web API 会把
 * "ArrayBuffer: SharedArrayBuffer is not allowed." 抛给调用方——运势插件上传
 * 原图时就是这个报错。这里在引擎出口把共享内存里的字节复制到普通 Buffer，
 * 所有走宿主 hook 的插件都能受益，桌面版不受影响。
 */
function copyOutOfSharedMemory(value) {
  if (!value || typeof value !== 'object') return value;
  const shared = typeof SharedArrayBuffer !== 'undefined';
  if (Buffer.isBuffer(value)) {
    return shared && value.buffer instanceof SharedArrayBuffer ? Buffer.from(value) : value;
  }
  if (ArrayBuffer.isView(value)) {
    return shared && value.buffer instanceof SharedArrayBuffer ? Buffer.from(value) : value;
  }
  if (shared && value instanceof SharedArrayBuffer) {
    return Buffer.from(new Uint8Array(value));
  }
  // sharp().toBuffer({ resolveWithObject: true }) -> { data, info }
  if ('data' in value) {
    return { ...value, data: copyOutOfSharedMemory(value.data) };
  }
  return value;
}

/**
 * 异步准备完成后再回放链式操作的代理。
 * composite() 里的 SVG 蒙层需要异步走 resvg-wasm，sharp 的链式 API 又是同步的，
 * 所以这里把后续 .jpeg()/.png() 和终态 .toBuffer() 都延迟到异步准备结束。
 */
function makeDeferredProxy(instance, ready) {
  const operations = [];
  let proxy;
  const build = async () => {
    await ready;
    for (const operation of operations) {
      const method = instance[operation.name];
      if (typeof method === 'function') method.apply(instance, operation.args);
    }
    return instance;
  };
  const terminal = (name, copyResult) => (...args) => build().then((target) => {
    const method = target[name];
    if (typeof method !== 'function') throw new Error(`Android sharp 不支持 ${name}()`);
    const callbackIndex = args.findIndex((arg) => typeof arg === 'function');
    if (callbackIndex >= 0) {
      const callback = args[callbackIndex];
      const wrappedArgs = args.slice();
      wrappedArgs[callbackIndex] = (err, data) => {
        if (err) return callback(err);
        return callback(null, copyResult ? copyOutOfSharedMemory(data) : data);
      };
      return method.apply(target, wrappedArgs);
    }
    const result = method.apply(target, args);
    if (result && typeof result.then === 'function') {
      return result.then((value) => copyResult ? copyOutOfSharedMemory(value) : value);
    }
    return copyResult ? copyOutOfSharedMemory(result) : result;
  });
  proxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'toBuffer') return terminal('toBuffer', true);
      if (prop === 'toFile' || prop === 'metadata') return terminal(prop, false);
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch'
        || prop === 'finally' || prop === 'constructor' || prop === 'toString'
        || prop === 'valueOf') return undefined;
      return (...args) => {
        operations.push({ name: String(prop), args });
        return proxy;
      };
    },
  });
  return proxy;
}

function wrapSharpInstance(instance) {
  if (!instance || typeof instance !== 'object' || typeof instance.toBuffer !== 'function') return instance;
  const originalToBuffer = instance.toBuffer.bind(instance);
  instance.toBuffer = function (...args) {
    const callbackIndex = args.findIndex((arg) => typeof arg === 'function');
    if (callbackIndex >= 0) {
      const callback = args[callbackIndex];
      const wrappedArgs = args.slice();
      wrappedArgs[callbackIndex] = (err, data) => {
        if (err) return callback(err);
        return callback(null, copyOutOfSharedMemory(data));
      };
      return originalToBuffer(...wrappedArgs);
    }
    const result = originalToBuffer(...args);
    return result && typeof result.then === 'function'
      ? result.then(copyOutOfSharedMemory)
      : copyOutOfSharedMemory(result);
  };

  // fortune 的卡片：主图是 PNG/JPEG，文字蒙层是通过 composite() 传进来的 SVG。
  // 只修 sharp(input) 不够，必须在合成入口也把 SVG 预渲染成带系统字体的 PNG。
  const originalComposite = typeof instance.composite === 'function'
    ? instance.composite.bind(instance)
    : null;
  if (originalComposite && IS_ANDROID) {
    instance.composite = function (...args) {
      if (!Array.isArray(args[0])) return originalComposite(...args);
      const rasterized = args[0].map((layer) => {
        if (!layer || typeof layer !== 'object') return layer;
        const svgBytes = svgInputBytes(layer.input);
        // 只有含文字的 SVG（fortune 的文字蒙层）才需要 resvg + 中文字体。
        // 纯图形 SVG 必须交回 sharp 原生：头像的圆形裁剪 mask 是
        // <svg width height><circle/></svg>（无 xmlns、无文字），resvg 渲染它会
        // 失败，导致 roundAvatar() 抛错被吞、头像退化成「趣」字占位。
        if (!svgBytes || !/<text[\s>]/.test(svgBytes.toString('utf8'))) return layer;
        return { ...layer, svgBytes };
      });
      if (!rasterized.some((layer) => layer && layer.svgBytes)) {
        return originalComposite(...args);
      }
      const ready = Promise.all(rasterized.map(async (layer) => {
        if (!layer || !layer.svgBytes) return layer;
        const { svgBytes, ...rest } = layer;
        return { ...rest, input: (await renderSvg(svgBytes)).data };
      })).then((layers) => originalComposite(layers, ...args.slice(1)));
      return makeDeferredProxy(instance, ready);
    };
  }
  return instance;
}

/**
 * 取 SVG 输入字节。sharp WASM 的 SVG 栅格化在 Android 上不加载系统字体，
 * 实测会只画色块不画文字，所以这里改成走本文件的 resvg-wasm + fontBuffers。
 */
function svgInputBytes(input) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) return null;
  const bytes = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return isSvg(bytes) ? bytes : null;
}

/**
 * 包装 sharp 工厂：
 *  - 普通 PNG/JPEG/create 输入：直接交给真实 sharp，保持完整合成能力；
 *  - SVG 输入：先用 resvg-wasm + Android 系统字体栅格化成 PNG，再把后续
 *    blur/resize/composite 等操作按原顺序重放到真实 sharp 上。
 * 这样既修正字体空白，又不牺牲 fortune 这类插件需要的图像合成能力。
 */
function wrapSharpFactory(factory) {
  if (typeof factory !== 'function') return factory;

  const wrapped = function (input, options) {
    const svgBytes = IS_ANDROID ? svgInputBytes(input) : null;
    if (!svgBytes) return wrapSharpInstance(factory(input, options));

    const operations = [];
    const rasterizedInput = async () => (await renderSvg(svgBytes)).data;

    let proxy;
    const buildInstance = async () => {
      // 先包装再回放操作，composite() 才能把 SVG 蒙层也转成带字体的 PNG。
      // rasterizedInput() 已是普通 PNG，不能再把 SVG 的 density 等选项传给 sharp，
      // 否则 WASM 后端会以 "Unsupported input ... when also providing options" 报错。
      let instance = wrapSharpInstance(factory(await rasterizedInput()));
      for (const operation of operations) {
        const method = instance[operation.name];
        if (typeof method !== 'function') continue;
        const returned = method.apply(instance, operation.args);
        if (returned && returned !== instance && typeof returned.toBuffer === 'function') {
          instance = wrapSharpInstance(returned);
        }
      }
      return instance;
    };

    const terminal = (name, copyResult) => (...args) => {
      return buildInstance().then((instance) => {
        const method = instance[name];
        if (typeof method !== 'function') throw new Error(`Android sharp 不支持 ${name}()`);
        const callbackIndex = args.findIndex((arg) => typeof arg === 'function');
        if (callbackIndex >= 0) {
          const callback = args[callbackIndex];
          const wrappedArgs = args.slice();
          wrappedArgs[callbackIndex] = (err, data) => {
            if (err) return callback(err);
            return callback(null, copyResult ? copyOutOfSharedMemory(data) : data);
          };
          return method.apply(instance, wrappedArgs);
        }
        const result = method.apply(instance, args);
        if (result && typeof result.then === 'function') {
          return result.then((value) => copyResult ? copyOutOfSharedMemory(value) : value);
        }
        return copyResult ? copyOutOfSharedMemory(result) : result;
      });
    };

    proxy = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'toBuffer') return terminal('toBuffer', true);
        if (prop === 'toFile' || prop === 'metadata') return terminal(prop, false);
        // 避免把 thenable / 对象内省属性误当成链式操作
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch'
          || prop === 'finally' || prop === 'constructor' || prop === 'toString'
          || prop === 'valueOf') return undefined;
        return (...args) => {
          operations.push({ name: String(prop), args });
          return proxy;
        };
      },
    });
    return proxy;
  };
  Object.assign(wrapped, factory);
  Object.setPrototypeOf(wrapped, Object.getPrototypeOf(factory));
  return wrapped;
}

let selected = fallbackSharp;
try {
  const realSharp = req('sharp');
  if (typeof realSharp === 'function') {
    selected = wrapSharpFactory(realSharp);
  }
} catch (e) {
  // 真 sharp 不可用（WASM 缺失 / Worker 不支持），沿用精简实现。
  // 打日志便于诊断：Android 上若 WASM sharp 本应可用却没生效，这里能看到具体原因。
  try {
    console.error('[Android sharp] 完整引擎加载失败，回退精简实现:', e && e.message ? e.message : String(e));
  } catch { /* ignore */ }
}

export default selected;
