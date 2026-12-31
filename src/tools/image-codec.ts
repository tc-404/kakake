/**
 * 纯 Node.js 图片预览编解码（零原生依赖、零 wasm、零浏览器 API）。
 *
 * 图片混淆主流程根本不解码图片：容器里存的是原图字节流的可逆变换，还原后与原文件
 * 逐字节相同。只有「混淆后的噪点预览图」需要解码源图 → 缩小 → 施加像素路线变换 → 编码。
 *
 * 支持：
 *  - PNG 解码（8/16 位，灰度/真彩/索引/灰度+透明/真彩+透明，非隔行）
 *  - PNG 编码（RGBA8，node:zlib）
 *  - JPEG 解码（jpeg-js 纯 JS 解码器，随仓库内置；含 EXIF 方向校正）
 *  - JPEG 编码（jpeg-js 纯 JS 编码器，只用于生成预览）
 *  - BMP 解码（24/32 位 BI_RGB）
 * 解码不了的格式（WebP/HEIC/GIF/隔行 PNG 等）返回 null，调用方跳过预览即可，不影响混淆/还原。
 */
import zlib from 'node:zlib';
import decodeJpeg from './vendor/jpeg-decoder.js';
import encodeJpeg from './vendor/jpeg-encoder.js';

export type RgbaImage = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

/** 单张预览解码的安全上限（像素数）：超过就别解了，直接不出预览 */
const MAX_DECODE_PIXELS = 160_000_000;

// ===================== CRC32 =====================

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ===================== PNG 解码 =====================

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPngBytes(b: Uint8Array): boolean {
  if (b.length < 8) return false;
  for (let i = 0; i < 8; i++) if (b[i] !== PNG_SIG[i]) return false;
  return true;
}

function u32be(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}

/** 读 PNG 头拿宽高（不解压），失败返回 null */
export function peekPngSize(b: Uint8Array): { w: number; h: number } | null {
  if (!isPngBytes(b) || b.length < 24) return null;
  if (b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null; // IHDR
  return { w: u32be(b, 16), h: u32be(b, 20) };
}

export function decodePng(bytes: Uint8Array): RgbaImage | null {
  if (!isPngBytes(bytes)) return null;
  let o = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (o + 8 <= bytes.length) {
    const len = u32be(bytes, o);
    const type = String.fromCharCode(bytes[o + 4]!, bytes[o + 5]!, bytes[o + 6]!, bytes[o + 7]!);
    const dataStart = o + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) return null;
    if (type === 'IHDR') {
      if (len < 13) return null;
      width = u32be(bytes, dataStart);
      height = u32be(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    o = dataEnd + 4;
  }
  if (!width || !height) return null;
  if (interlace !== 0) return null; // 隔行 PNG 不做（极少数，跳过预览）
  if (width * height > MAX_DECODE_PIXELS) return null;

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) return null;
  const allowedDepth =
    colorType === 3 ? bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8
      : colorType === 0 ? bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16
        : bitDepth === 8 || bitDepth === 16;
  if (!allowedDepth) return null;
  if (colorType === 3 && !palette) return null;

  const bitsPerPixel = channels * bitDepth;
  const bytesPerRow = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d.buffer, d.byteOffset, d.byteLength))));
  } catch {
    return null;
  }
  if (raw.length < (bytesPerRow + 1) * height) return null;

  // 去滤波
  const lines = new Uint8Array(bytesPerRow * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]!;
    const rowOff = y * bytesPerRow;
    const prevOff = rowOff - bytesPerRow;
    for (let x = 0; x < bytesPerRow; x++) {
      const v = raw[rp++]!;
      const a = x >= bpp ? lines[rowOff + x - bpp]! : 0;
      const b = y > 0 ? lines[prevOff + x]! : 0;
      const c = x >= bpp && y > 0 ? lines[prevOff + x - bpp]! : 0;
      let out: number;
      switch (filter) {
        case 0: out = v; break;
        case 1: out = v + a; break;
        case 2: out = v + b; break;
        case 3: out = v + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          out = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: return null;
      }
      lines[rowOff + x] = out & 0xff;
    }
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const subByte = (rowOff: number, x: number): number => {
    const bitsPerSample = bitDepth;
    const bitPos = x * bitsPerSample;
    const byte = lines[rowOff + (bitPos >> 3)]!;
    const shift = 8 - bitsPerSample - (bitPos & 7);
    return (byte >> shift) & ((1 << bitsPerSample) - 1);
  };
  for (let y = 0; y < height; y++) {
    const rowOff = y * bytesPerRow;
    let d = y * width * 4;
    if (colorType === 3) {
      const mask = (1 << bitDepth) - 1;
      for (let x = 0; x < width; x++, d += 4) {
        let idx: number;
        if (bitDepth === 8) idx = lines[rowOff + x]!;
        else idx = subByte(rowOff, x);
        idx &= mask;
        const p = idx * 3;
        out[d] = palette![p] ?? 0;
        out[d + 1] = palette![p + 1] ?? 0;
        out[d + 2] = palette![p + 2] ?? 0;
        out[d + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      }
    } else if (colorType === 0) {
      const max = (1 << bitDepth) - 1;
      for (let x = 0; x < width; x++, d += 4) {
        let g: number;
        if (bitDepth === 8) g = lines[rowOff + x]!;
        else if (bitDepth === 16) g = lines[rowOff + x * 2]!;
        else g = Math.round((subByte(rowOff, x) * 255) / max);
        out[d] = g;
        out[d + 1] = g;
        out[d + 2] = g;
        out[d + 3] = 255;
      }
    } else if (colorType === 2) {
      const step = bitDepth === 16 ? 6 : 3;
      for (let x = 0; x < width; x++, d += 4) {
        const s = rowOff + x * step;
        if (bitDepth === 16) {
          out[d] = lines[s]!; out[d + 1] = lines[s + 2]!; out[d + 2] = lines[s + 4]!;
        } else {
          out[d] = lines[s]!; out[d + 1] = lines[s + 1]!; out[d + 2] = lines[s + 2]!;
        }
        out[d + 3] = 255;
      }
    } else if (colorType === 4) {
      const step = bitDepth === 16 ? 4 : 2;
      for (let x = 0; x < width; x++, d += 4) {
        const s = rowOff + x * step;
        const g = lines[s]!;
        out[d] = g; out[d + 1] = g; out[d + 2] = g;
        out[d + 3] = lines[s + (bitDepth === 16 ? 2 : 1)]!;
      }
    } else {
      // colorType 6
      const step = bitDepth === 16 ? 8 : 4;
      for (let x = 0; x < width; x++, d += 4) {
        const s = rowOff + x * step;
        if (bitDepth === 16) {
          out[d] = lines[s]!; out[d + 1] = lines[s + 2]!; out[d + 2] = lines[s + 4]!; out[d + 3] = lines[s + 6]!;
        } else {
          out[d] = lines[s]!; out[d + 1] = lines[s + 1]!; out[d + 2] = lines[s + 2]!; out[d + 3] = lines[s + 3]!;
        }
      }
    }
  }
  return { data: out, width, height };
}

// ===================== PNG 编码 =====================

function writeChunk(out: number[], type: string, data: Uint8Array): void {
  const len = data.length;
  out.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
  const typeBytes = [type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)];
  const body = new Uint8Array(4 + len);
  body.set(typeBytes, 0);
  body.set(data, 4);
  const crc = crc32(body);
  for (const b of body) out.push(b);
  out.push((crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff);
}

/** RGBA8 → PNG（无滤波，zlib 压缩）。用于旧版容器还原与预览兜底 */
export function encodePng(rgba: Uint8ClampedArray, width: number, height: number, level = 6): Uint8Array {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    src.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const z = zlib.deflateSync(raw, { level });
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff; ihdr[1] = (width >>> 16) & 0xff; ihdr[2] = (width >>> 8) & 0xff; ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff; ihdr[5] = (height >>> 16) & 0xff; ihdr[6] = (height >>> 8) & 0xff; ihdr[7] = height & 0xff;
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const out: number[] = [];
  for (const b of PNG_SIG) out.push(b);
  writeChunk(out, 'IHDR', ihdr);
  writeChunk(out, 'IDAT', z);
  writeChunk(out, 'IEND', new Uint8Array(0));
  return new Uint8Array(out);
}

// ===================== JPEG 解码（含 EXIF 方向） =====================

/** 从 APP1(Exif) 里读 Orientation（1~8）；读不到返回 1 */
export function readJpegOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let o = 2;
  while (o + 4 <= bytes.length) {
    if (bytes[o] !== 0xff) { o++; continue; }
    const m = bytes[o + 1]!;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; }
    if (m === 0xda || m === 0xd9) break; // SOS / EOI
    const len = (bytes[o + 2]! << 8) | bytes[o + 3]!;
    if (len < 2) break;
    if (m === 0xe1 && o + 10 < bytes.length && bytes[o + 4] === 0x45 && bytes[o + 5] === 0x78 && bytes[o + 6] === 0x69 && bytes[o + 7] === 0x66) {
      const tiff = o + 10;
      const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const u16 = (p: number) => (little ? bytes[p]! | (bytes[p + 1]! << 8) : (bytes[p]! << 8) | bytes[p + 1]!);
      const u32 = (p: number) =>
        little
          ? (bytes[p]! | (bytes[p + 1]! << 8) | (bytes[p + 2]! << 16) | (bytes[p + 3]! << 24)) >>> 0
          : ((bytes[p]! << 24) | (bytes[p + 1]! << 16) | (bytes[p + 2]! << 8) | bytes[p + 3]!) >>> 0;
      if (u16(tiff + 2) !== 0x2a) return 1;
      const ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > bytes.length) return 1;
      const n = u16(ifd);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > bytes.length) break;
        if (u16(e) === 0x0112) {
          const v = u16(e + 8);
          return v >= 1 && v <= 8 ? v : 1;
        }
      }
      return 1;
    }
    o += 2 + len;
  }
  return 1;
}

/** 按 EXIF orientation 旋转/翻转 RGBA，返回摆正后的图 */
function applyOrientation(img: RgbaImage, orientation: number): RgbaImage {
  if (orientation <= 1 || orientation > 8) return img;
  const { width: w, height: h, data } = img;
  const swap = orientation >= 5;
  const nw = swap ? h : w;
  const nh = swap ? w : h;
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx: number;
      let dy: number;
      switch (orientation) {
        case 2: dx = w - 1 - x; dy = y; break;
        case 3: dx = w - 1 - x; dy = h - 1 - y; break;
        case 4: dx = x; dy = h - 1 - y; break;
        case 5: dx = y; dy = x; break;
        case 6: dx = h - 1 - y; dy = x; break;
        case 7: dx = h - 1 - y; dy = w - 1 - x; break;
        case 8: dx = y; dy = w - 1 - x; break;
        default: dx = x; dy = y;
      }
      const s = (y * w + x) * 4;
      const d = (dy * nw + dx) * 4;
      out[d] = data[s]!; out[d + 1] = data[s + 1]!; out[d + 2] = data[s + 2]!; out[d + 3] = data[s + 3]!;
    }
  }
  return { data: out, width: nw, height: nh };
}

export function decodeJpegImage(bytes: Uint8Array): RgbaImage | null {
  try {
    const res = decodeJpeg(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: true,
      maxResolutionInMP: 160,
      maxMemoryUsageInMB: 800,
    }) as { width: number; height: number; data: Uint8Array };
    if (!res?.width || !res?.height || !res.data) return null;
    if (res.width * res.height > MAX_DECODE_PIXELS) return null;
    if (res.data.length < res.width * res.height * 4) return null;
    const img: RgbaImage = {
      data: new Uint8ClampedArray(res.data.buffer, res.data.byteOffset, res.width * res.height * 4),
      width: res.width,
      height: res.height,
    };
    return applyOrientation(img, readJpegOrientation(bytes));
  } catch {
    return null;
  }
}

// ===================== JPEG 编码（仅预览） =====================

export function encodeJpegRgba(rgba: Uint8ClampedArray, width: number, height: number, quality = 0.78): Uint8Array | null {
  try {
    const arr = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    const out = encodeJpeg({ data: arr, width, height }, Math.round(quality * 100)) as { data: Uint8Array };
    if (!out?.data) return null;
    return new Uint8Array(out.data.buffer, out.data.byteOffset, out.data.byteLength);
  } catch {
    return null;
  }
}

// ===================== BMP 解码 =====================

export function decodeBmp(bytes: Uint8Array): RgbaImage | null {
  if (bytes.length < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const dataOffset = (bytes[10]! | (bytes[11]! << 8) | (bytes[12]! << 16) | (bytes[13]! << 24)) >>> 0;
  const dibSize = (bytes[14]! | (bytes[15]! << 8) | (bytes[16]! << 16) | (bytes[17]! << 24)) >>> 0;
  if (dibSize < 40) return null;
  const w = (bytes[18]! | (bytes[19]! << 8) | (bytes[20]! << 16) | (bytes[21]! << 24)) | 0;
  const rawH = (bytes[22]! | (bytes[23]! << 8) | (bytes[24]! << 16) | (bytes[25]! << 24)) | 0;
  const bpp = bytes[28]! | (bytes[29]! << 8);
  const compression = (bytes[30]! | (bytes[31]! << 8) | (bytes[32]! << 16) | (bytes[33]! << 24)) >>> 0;
  const h = Math.abs(rawH);
  const topDown = rawH < 0;
  if (w <= 0 || h <= 0 || w * h > MAX_DECODE_PIXELS) return null;
  if (compression !== 0 || (bpp !== 24 && bpp !== 32)) return null;
  const bytesPerPixel = bpp / 8;
  const stride = Math.floor((bpp * w + 31) / 32) * 4;
  if (dataOffset + stride * h > bytes.length) return null;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = topDown ? y : h - 1 - y;
    const row = dataOffset + sy * stride;
    for (let x = 0; x < w; x++) {
      const s = row + x * bytesPerPixel;
      const d = (y * w + x) * 4;
      out[d] = bytes[s + 2]!;
      out[d + 1] = bytes[s + 1]!;
      out[d + 2] = bytes[s]!;
      out[d + 3] = bpp === 32 ? bytes[s + 3]! || 255 : 255;
    }
  }
  return { data: out, width: w, height: h };
}

// ===================== 统一入口 =====================

/** 把图片字节解成 RGBA；不支持的格式返回 null（调用方跳过预览，不影响主流程） */
export function decodeImageToRgba(bytes: Uint8Array): RgbaImage | null {
  if (isPngBytes(bytes)) return decodePng(bytes);
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return decodeJpegImage(bytes);
  if (bytes.length > 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return decodeBmp(bytes);
  return null;
}

/** 最近邻缩小到最长边不超过 maxSide */
export function downscaleToMaxSide(img: RgbaImage, maxSide: number): RgbaImage {
  const { data, width: w, height: h } = img;
  const longest = Math.max(w, h);
  if (longest <= maxSide) return img;
  const scale = maxSide / longest;
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(h - 1, Math.floor(((y + 0.5) * h) / nh));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(w - 1, Math.floor(((x + 0.5) * w) / nw));
      const s = (sy * w + sx) * 4;
      const d = (y * nw + x) * 4;
      out[d] = data[s]!; out[d + 1] = data[s + 1]!; out[d + 2] = data[s + 2]!; out[d + 3] = data[s + 3]!;
    }
  }
  return { data: out, width: nw, height: nh };
}
