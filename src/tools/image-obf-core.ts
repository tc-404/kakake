/**
 * 图片混淆核心（纯 Node.js：只用 node:crypto / 纯 JS 逻辑，无任何原生模块、wasm、浏览器 API）。
 *
 * 容器格式（MAGIC 'KKOBF'）：
 *   'KKOBF'(5B) + version u8 + route u8 + algo u8 + flags u8 + saltLen u8 + salt + ivLen u8 + iv
 *   + metaLen u16 + meta(JSON) + payloadLen u32 + payload
 *
 * 版本：
 *   v1（历史格式，只读兼容）：payload 是路线自己的产物——
 *     route 1 = AES 密文；route 2~6 = 置乱后的 PNG 图片；route 7 = 字节流变换结果。
 *   v2（现行格式，route 2~6 像素类路线）：
 *     payload = 原图文件字节经 AES-256-GCM 加密后的密文。体积与原图基本一致（+百字节头），
 *     还原 = 解密，拿到的是与输入逐字节相同的原文件（原格式、原分辨率、原体积）。
 *     置乱算法不再作用于「整张原图再无损编码」（噪声无损图必然膨胀十几倍），
 *     而是只用于生成一张预览噪点图，不再进入容器。
 *
 * 路线编号：1=AES 2=像素位置置乱 3=像素异或 4=通道洗牌 5=位平面 6=混沌(Arnold) 7=字节流
 */

import crypto from 'node:crypto';

const MAGIC = [0x4b, 0x4b, 0x4f, 0x42, 0x46]; // 'KKOBF'
const VERSION_V1 = 1;
const VERSION_V2 = 2;

export type RouteId = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type AesCipher = 'AES-GCM' | 'AES-CBC' | 'AES-CTR';
export type PixelMode = 'perPixel' | 'block' | 'row';
export type AesKdf = 'pbkdf2' | 'hkdf';
export type ByteScheme = 'xor' | 'shuffle' | 'bitperm';

export type ObfMeta = {
  /** 原始文件名（还原时用于输出名） */
  name: string;
  /** v2：原文件 MIME（还原时原样返回） */
  mime?: string;
  /** v2：原文件字节数 */
  origSize?: number;
  /** AES 路线 / v2：KDF 类型 */
  kdf?: AesKdf;
  /** AES 路线 / v2：PBKDF2 迭代次数 */
  iterations?: number;
  /** 像素路线：由密码派生的 32 位种子（仅信息记录，还原不依赖） */
  seed?: number;
  width?: number;
  height?: number;
  pixelMode?: PixelMode;
  preserveAlpha?: boolean;
  /** 分片模式下的原始明文长度（各分组密码的填充规则不同，必须记录才能正确切分密文） */
  plainLen?: number;
  /** 分块置乱的块边长（真值以容器 algo 字节为准，这里只是冗余便于排查） */
  blockSize?: number;
  /** 旧版方阵 Arnold 标记（缺省 = 旧版方阵补边格式）；'rect' = 矩形剪切版 */
  arnoldMode?: 'rect';
  arnoldA?: number;
  arnoldB?: number;
};

export type ParsedContainer = {
  version: 1 | 2;
  route: RouteId;
  algo: number;
  flags: number;
  salt: Uint8Array;
  iv: Uint8Array;
  meta: ObfMeta;
  payload: Uint8Array;
};

// ===================== 容器编解码 =====================

export function isContainer(bytes: Uint8Array): boolean {
  if (bytes.length < MAGIC.length) return false;
  return MAGIC.every((b, i) => bytes[i] === b);
}

export function encodeContainer(p: {
  version?: 1 | 2;
  route: RouteId;
  algo: number;
  flags: number;
  salt: Uint8Array;
  iv: Uint8Array;
  meta: ObfMeta;
  payload: Uint8Array;
}): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(p.meta));
  const out = new Uint8Array(
    MAGIC.length + 4 + 1 + p.salt.length + 1 + p.iv.length + 2 + metaBytes.length + 4 + p.payload.length,
  );
  let o = 0;
  for (const b of MAGIC) out[o++] = b;
  out[o++] = p.version ?? VERSION_V1;
  out[o++] = p.route;
  out[o++] = p.algo;
  out[o++] = p.flags;
  out[o++] = p.salt.length;
  out.set(p.salt, o); o += p.salt.length;
  out[o++] = p.iv.length;
  out.set(p.iv, o); o += p.iv.length;
  out[o++] = (metaBytes.length >> 8) & 0xff;
  out[o++] = metaBytes.length & 0xff;
  out.set(metaBytes, o); o += metaBytes.length;
  out[o++] = (p.payload.length >>> 24) & 0xff;
  out[o++] = (p.payload.length >>> 16) & 0xff;
  out[o++] = (p.payload.length >>> 8) & 0xff;
  out[o++] = p.payload.length & 0xff;
  out.set(p.payload, o);
  return out;
}

export function decodeContainer(buf: Uint8Array): ParsedContainer {
  if (buf.length < MAGIC.length + 4) throw new Error('不是有效的混淆文件（文件头不符）');
  let o = 0;
  for (let i = 0; i < MAGIC.length; i++) {
    if (buf[o++] !== MAGIC[i]) throw new Error('不是有效的混淆文件（文件头不符）');
  }
  const version = buf[o++]!;
  if (version !== VERSION_V1 && version !== VERSION_V2) {
    throw new Error(`混淆文件版本不兼容（v${version}），请更新后再还原`);
  }
  const route = buf[o++]! as RouteId;
  const algo = buf[o++]!;
  const flags = buf[o++]!;
  const saltLen = buf[o++]!;
  if (o + saltLen > buf.length) throw new Error('混淆文件已损坏（头信息不完整）');
  const salt = buf.slice(o, o + saltLen);
  o += saltLen;
  const ivLen = buf[o++]!;
  if (o + ivLen > buf.length) throw new Error('混淆文件已损坏（头信息不完整）');
  const iv = buf.slice(o, o + ivLen);
  o += ivLen;
  const metaLen = (buf[o++]! << 8) | buf[o++]!;
  if (o + metaLen > buf.length) throw new Error('混淆文件已损坏（元数据不完整）');
  let meta: ObfMeta;
  try {
    meta = JSON.parse(new TextDecoder().decode(buf.slice(o, o + metaLen))) as ObfMeta;
  } catch {
    throw new Error('混淆文件已损坏（元数据无法解析）');
  }
  o += metaLen;
  const payloadLen = ((buf[o]! << 24) | (buf[o + 1]! << 16) | (buf[o + 2]! << 8) | buf[o + 3]!) >>> 0;
  o += 4;
  if (o + payloadLen > buf.length) throw new Error('混淆文件已损坏（数据不完整）');
  const payload = buf.slice(o, o + payloadLen);
  return { version: version as 1 | 2, route, algo, flags, salt, iv, meta, payload };
}

// ===================== 进度 / 取消 =====================

export type ObfProgress = { done: number; total: number };

export type ObfOptions = {
  onProgress?: (p: ObfProgress) => void;
  shouldCancel?: () => boolean;
};

export class ObfCancelled extends Error {
  constructor() {
    super('已取消');
    this.name = 'ObfCancelled';
  }
}

function yieldUi(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

/** 按分片推进 total 个单位；每片前查取消，每片后报进度并让出事件循环 */
async function runChunks(
  total: number,
  chunk: number,
  fn: (start: number, end: number) => void,
  opts?: ObfOptions,
): Promise<void> {
  let done = 0;
  while (done < total) {
    if (opts?.shouldCancel?.()) throw new ObfCancelled();
    const end = Math.min(total, done + chunk);
    fn(done, end);
    done = end;
    opts?.onProgress?.({ done, total });
    if (done < total) await yieldUi();
  }
}

// ===================== AES（node:crypto，兼容 v1 WebCrypto 产物） =====================
// v1 的 AES 路线由浏览器 WebCrypto 生成，参数语义与 node:crypto 完全对应：
//   GCM = AES-256-GCM / 12B IV / 128bit tag（密文 = ciphertext||tag）；CBC = PKCS#7；CTR = 16B 计数器全宽自增。
//   PBKDF2-SHA256 / HKDF-SHA256(info='kakake-image-obf') 派生 32 字节密钥。

function algoNameFor(algo: number): AesCipher {
  return algo === 2 ? 'AES-CBC' : algo === 3 ? 'AES-CTR' : 'AES-GCM';
}

function algoByteFor(c: AesCipher): number {
  return c === 'AES-GCM' ? 1 : c === 'AES-CBC' ? 2 : 3;
}

function deriveAesKey(
  password: string,
  salt: Uint8Array,
  kdf: AesKdf,
  iterations: number,
): Buffer {
  const pw = Buffer.from(password, 'utf8');
  const saltBuf = Buffer.from(salt.buffer, salt.byteOffset, salt.byteLength);
  if (kdf === 'hkdf') {
    return Buffer.from(crypto.hkdfSync('sha256', pw, saltBuf, Buffer.from('kakake-image-obf', 'utf8'), 32));
  }
  const it = Math.max(1000, Math.floor(iterations) || 250000);
  return crypto.pbkdf2Sync(pw, saltBuf, it, 32, 'sha256');
}

function cipherForAlgo(cipher: AesCipher): string {
  return cipher === 'AES-GCM' ? 'aes-256-gcm' : cipher === 'AES-CBC' ? 'aes-256-cbc' : 'aes-256-ctr';
}

/** 单段加密：返回密文（GCM 为 ciphertext||tag16） */
function encryptSegment(cipher: AesCipher, key: Buffer, iv: Uint8Array, data: Uint8Array): Buffer {
  const ivBuf = Buffer.from(iv.buffer, iv.byteOffset, iv.byteLength);
  const dataBuf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (cipher === 'AES-GCM') {
    const c = crypto.createCipheriv('aes-256-gcm', key, ivBuf, { authTagLength: 16 });
    const head = c.update(dataBuf);
    const tail = c.final();
    return Buffer.concat([head, tail, c.getAuthTag()]);
  }
  const c = crypto.createCipheriv(cipherForAlgo(cipher), key, ivBuf);
  return Buffer.concat([c.update(dataBuf), c.final()]);
}

function decryptSegment(cipher: AesCipher, key: Buffer, iv: Uint8Array, data: Uint8Array): Buffer {
  const ivBuf = Buffer.from(iv.buffer, iv.byteOffset, iv.byteLength);
  const dataBuf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (cipher === 'AES-GCM') {
    if (dataBuf.length < 16) throw new Error('decrypt-failed');
    const body = dataBuf.subarray(0, dataBuf.length - 16);
    const tag = dataBuf.subarray(dataBuf.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', key, ivBuf, { authTagLength: 16 });
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]);
  }
  const d = crypto.createDecipheriv(cipherForAlgo(cipher), key, ivBuf);
  return Buffer.concat([d.update(dataBuf), d.final()]);
}

/** AES 分片大小：与旧版一致（4MB，16 字节整数倍） */
const AES_CHUNK = 4 * 1024 * 1024;
/** 容器 flags 位：bit1 = AES 分片模式（bit0 在 v1 像素路线里表示保留透明通道，v2 不用） */
const FLAG_AES_CHUNKED = 2;

/** 分片 IV：把分片序号按大端 XOR 进尾字节（基数随机，故每片唯一） */
function chunkIv(iv: Uint8Array, index: number): Uint8Array {
  const out = iv.slice();
  for (let k = 0; k < 4; k++) {
    const pos = out.length - 1 - k;
    if (pos < 0) break;
    out[pos] = (out[pos]! ^ ((index >>> (8 * k)) & 0xff)) & 0xff;
  }
  return out;
}

/** CTR 专用：把 16 字节计数器块整体加上 blockOffset（大端进位） */
function ctrIvAdd(iv: Uint8Array, blockOffset: number): Uint8Array {
  const out = iv.slice();
  let carry = blockOffset;
  for (let i = out.length - 1; i >= 0 && carry > 0; i--) {
    const sum = out[i]! + (carry & 0xff);
    out[i] = sum & 0xff;
    carry = (carry >>> 8) + (sum >>> 8);
  }
  return out;
}

type Sealed = {
  salt: Uint8Array;
  iv: Uint8Array;
  payload: Uint8Array;
  flags: number;
  plainLen?: number;
};

/** 把明文按 AES 加密成容器字段（分片规则与旧版一致，保证 v1 兼容） */
async function sealAes(
  plain: Uint8Array,
  password: string,
  cipher: AesCipher,
  kdf: AesKdf,
  iterations: number,
  opts?: ObfOptions,
): Promise<Sealed> {
  const salt = new Uint8Array(crypto.randomBytes(16));
  const ivLen = cipher === 'AES-GCM' ? 12 : 16;
  const iv = new Uint8Array(crypto.randomBytes(ivLen));
  const key = deriveAesKey(password, salt, kdf, iterations);
  try {
    const chunked = plain.byteLength > AES_CHUNK;
    if (!chunked) {
      if (opts?.shouldCancel?.()) throw new ObfCancelled();
      const ct = encryptSegment(cipher, key, iv, plain);
      opts?.onProgress?.({ done: plain.byteLength, total: plain.byteLength });
      return {
        salt,
        iv,
        payload: new Uint8Array(ct.buffer, ct.byteOffset, ct.byteLength),
        flags: kdf === 'hkdf' ? 1 : 0,
      };
    }
    const parts: Buffer[] = [];
    let done = 0;
    let idx = 0;
    while (done < plain.byteLength) {
      if (opts?.shouldCancel?.()) throw new ObfCancelled();
      const end = Math.min(plain.byteLength, done + AES_CHUNK);
      const segIv = cipher === 'AES-CTR' ? ctrIvAdd(iv, idx * (AES_CHUNK / 16)) : chunkIv(iv, idx);
      parts.push(encryptSegment(cipher, key, segIv, plain.subarray(done, end)));
      done = end;
      idx++;
      opts?.onProgress?.({ done, total: plain.byteLength });
      await yieldUi();
    }
    const payload = Buffer.concat(parts);
    const flags = (kdf === 'hkdf' ? 1 : 0) | FLAG_AES_CHUNKED;
    return { salt, iv, payload: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength), flags, plainLen: plain.byteLength };
  } finally {
    key.fill(0);
  }
}

/** 把容器里的密文按 AES 还原成明文（v1 route 1 与 v2 通用） */
async function unsealAes(
  container: ParsedContainer,
  password: string,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  const cipher = algoNameFor(container.algo);
  const kdf = container.meta.kdf ?? 'pbkdf2';
  const iterations = typeof container.meta.iterations === 'number' && container.meta.iterations > 0
    ? container.meta.iterations
    : 250000;
  const key = deriveAesKey(password, container.salt, kdf, iterations);
  const chunked = (container.flags & FLAG_AES_CHUNKED) !== 0;
  try {
    if (!chunked) {
      try {
        const out = decryptSegment(cipher, key, container.iv, container.payload);
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      } catch {
        throw new Error('解密失败：密码不正确或文件已损坏');
      }
    }
    const ct = container.payload;
    const plainLen = container.meta.plainLen;
    const parts: Buffer[] = [];
    let done = 0;
    let plainDone = 0;
    let idx = 0;
    while (done < ct.byteLength) {
      if (opts?.shouldCancel?.()) throw new ObfCancelled();
      let l: number;
      let segLen: number;
      if (typeof plainLen === 'number') {
        l = Math.min(AES_CHUNK, plainLen - plainDone);
        if (l <= 0) throw new Error('解密失败：文件已损坏（分片长度异常）');
        segLen = cipher === 'AES-GCM' ? l + 16 : cipher === 'AES-CBC' ? (Math.floor(l / 16) + 1) * 16 : l;
      } else {
        // 老文件没记 plainLen 时的兜底推算
        const remain = ct.byteLength - done;
        if (cipher === 'AES-GCM') {
          l = Math.min(AES_CHUNK, remain - 16);
          segLen = l + 16;
        } else if (cipher === 'AES-CBC') {
          segLen = Math.min(AES_CHUNK + 16, remain);
          l = segLen - 16;
        } else {
          segLen = Math.min(AES_CHUNK, remain);
          l = segLen;
        }
        if (l <= 0) throw new Error('解密失败：文件已损坏（分片长度异常）');
      }
      const segIv = cipher === 'AES-CTR' ? ctrIvAdd(container.iv, idx * (AES_CHUNK / 16)) : chunkIv(container.iv, idx);
      try {
        parts.push(decryptSegment(cipher, key, segIv, ct.subarray(done, done + segLen)));
      } catch {
        throw new Error('解密失败：密码不正确或文件已损坏');
      }
      done += segLen;
      plainDone += l;
      idx++;
      opts?.onProgress?.({ done, total: ct.byteLength });
      await yieldUi();
    }
    const out = Buffer.concat(parts);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } finally {
    key.fill(0);
  }
}

/** 路线 1（对称字节加密）：输出 v1 容器，与旧版浏览器 WebCrypto 产物完全互通 */
export async function aesEncrypt(
  plain: Uint8Array,
  password: string,
  cipher: AesCipher,
  kdf: AesKdf,
  iterations: number,
  name: string,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  const sealed = await sealAes(plain, password, cipher, kdf, iterations, opts);
  const meta: ObfMeta = { name, kdf, iterations };
  if (sealed.plainLen !== undefined) meta.plainLen = sealed.plainLen;
  return encodeContainer({
    version: 1,
    route: 1,
    algo: algoByteFor(cipher),
    flags: sealed.flags,
    salt: sealed.salt,
    iv: sealed.iv,
    meta,
    payload: sealed.payload,
  });
}

/** 旧版/新版 route 1 容器解密 */
export async function aesDecrypt(
  container: ParsedContainer,
  password: string,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  return unsealAes(container, password, opts);
}

/**
 * v2 像素类路线（route 2~6）：原图字节直接 AES-256-GCM 加密。
 * 体积 = 原文件 + ~300 字节容器头；还原得到逐字节相同的原文件。
 */
export async function pixelFamilyEncrypt(
  plain: Uint8Array,
  password: string,
  route: 2 | 3 | 4 | 5 | 6,
  meta: ObfMeta,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  const kdf: AesKdf = 'pbkdf2';
  const iterations = 250000;
  const sealed = await sealAes(plain, password, 'AES-GCM', kdf, iterations, opts);
  const fullMeta: ObfMeta = { ...meta, kdf, iterations };
  if (sealed.plainLen !== undefined) fullMeta.plainLen = sealed.plainLen;
  return encodeContainer({
    version: 2,
    route,
    algo: algoByteFor('AES-GCM'),
    flags: sealed.flags,
    salt: sealed.salt,
    iv: sealed.iv,
    meta: fullMeta,
    payload: sealed.payload,
  });
}

/** v2 容器解密：还原原图字节 */
export async function pixelFamilyDecrypt(
  container: ParsedContainer,
  password: string,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  return unsealAes(container, password, opts);
}

// ===================== 像素置乱（仅用于预览图与旧版 v1 容器还原） =====================

export function seedFromPassword(pw: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < pw.length; i++) {
    h ^= pw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffledOrder(n: number, rng: () => number): Int32Array {
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) a[i] = i;
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = a[i]!;
    a[i] = a[j]!;
    a[j] = t;
  }
  return a;
}

function buildOrder(w: number, h: number, mode: PixelMode, rng: () => number, blockSize = 16): Int32Array {
  if (mode === 'perPixel') return shuffledOrder(w * h, rng);
  if (mode === 'row') return shuffledOrder(h, rng);
  const cols = Math.ceil(w / blockSize);
  const rows = Math.ceil(h / blockSize);
  return shuffledOrder(cols * rows, rng);
}

function copyRegion(
  src: Uint8ClampedArray,
  dst: Uint8ClampedArray,
  sx: number,
  sy: number,
  dx: number,
  dy: number,
  w: number,
  h: number,
  blockSize = 16,
): void {
  const bw = Math.min(blockSize, w - sx);
  const bh = Math.min(blockSize, h - sy);
  if (bw <= 0 || bh <= 0) return;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const s = ((sy + y) * w + (sx + x)) * 4;
      const d = ((dy + y) * w + (dx + x)) * 4;
      dst[d] = src[s]!;
      dst[d + 1] = src[s + 1]!;
      dst[d + 2] = src[s + 2]!;
      dst[d + 3] = src[s + 3]!;
    }
  }
}

function pixelScramble(
  src: Uint8ClampedArray,
  order: Int32Array,
  w: number,
  h: number,
  mode: PixelMode,
  preserveAlpha: boolean,
  blockSize = 16,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  if (mode === 'perPixel') {
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const s = order[i]! * 4;
      const d = i * 4;
      out[d] = src[s]!;
      out[d + 1] = src[s + 1]!;
      out[d + 2] = src[s + 2]!;
      out[d + 3] = preserveAlpha ? src[d + 3]! : src[s + 3]!;
    }
  } else if (mode === 'row') {
    for (let r = 0; r < h; r++) {
      const srcRow = order[r]!;
      out.set(src.subarray(srcRow * w * 4, srcRow * w * 4 + w * 4), r * w * 4);
    }
  } else {
    const cols = Math.ceil(w / blockSize);
    const rows = Math.ceil(h / blockSize);
    for (let tb = 0; tb < cols * rows; tb++) {
      const sb = order[tb]!;
      const tx = (tb % cols) * blockSize;
      const ty = Math.floor(tb / cols) * blockSize;
      const sx = (sb % cols) * blockSize;
      const sy = Math.floor(sb / cols) * blockSize;
      copyRegion(src, out, sx, sy, tx, ty, w, h, blockSize);
    }
  }
  return out;
}

function pixelUnscramble(
  src: Uint8ClampedArray,
  order: Int32Array,
  w: number,
  h: number,
  mode: PixelMode,
  preserveAlpha: boolean,
  blockSize = 16,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  if (mode === 'perPixel') {
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const d = order[i]! * 4;
      const s = i * 4;
      out[d] = src[s]!;
      out[d + 1] = src[s + 1]!;
      out[d + 2] = src[s + 2]!;
      out[d + 3] = preserveAlpha ? src[d + 3]! : src[s + 3]!;
    }
  } else if (mode === 'row') {
    // 逆运算：scrambled 的第 r 行来自原图第 order[r] 行，还原时写回 out[order[r]]
    for (let r = 0; r < h; r++) {
      out.set(src.subarray(r * w * 4, r * w * 4 + w * 4), order[r]! * w * 4);
    }
  } else {
    const cols = Math.ceil(w / blockSize);
    const rows = Math.ceil(h / blockSize);
    for (let tb = 0; tb < cols * rows; tb++) {
      const sb = order[tb]!;
      const tx = (tb % cols) * blockSize;
      const ty = Math.floor(tb / cols) * blockSize;
      const sx = (sb % cols) * blockSize;
      const sy = Math.floor(sb / cols) * blockSize;
      copyRegion(src, out, tx, ty, sx, sy, w, h, blockSize);
    }
  }
  return out;
}

export const BLOCK_SIZES = [8, 16, 32, 64] as const;

function modeByteFor(m: PixelMode, blockSize = 16): number {
  if (m === 'perPixel') return 1;
  if (m === 'row') return 3;
  // block：2=16（旧格式默认值），4=8，5=32，6=64
  if (blockSize === 8) return 4;
  if (blockSize === 32) return 5;
  if (blockSize === 64) return 6;
  return 2;
}

function decodePixelAlgo(byte: number): { mode: PixelMode; blockSize: number } {
  if (byte === 3) return { mode: 'row', blockSize: 16 };
  if (byte === 4) return { mode: 'block', blockSize: 8 };
  if (byte === 5) return { mode: 'block', blockSize: 32 };
  if (byte === 6) return { mode: 'block', blockSize: 64 };
  if (byte === 2) return { mode: 'block', blockSize: 16 };
  return { mode: 'perPixel', blockSize: 16 };
}

/** 简单魔数嗅探：给字节流一个 MIME（旧版容器还原时用于命名/预览） */
export function sniffImageMime(b: Uint8Array): string {
  if (!b || b.length < 4) return '';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b.length >= 2 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return 'image/x-icon';
  return '';
}

// ===================== 通用像素变换工具 =====================

/** 把输出像素的 alpha 通道还原为原图值（多数变换只动 RGB，保持透明度不变） */
function restoreAlpha(out: Uint8ClampedArray, src: Uint8ClampedArray): void {
  for (let i = 0; i < out.length; i += 4) out[i + 3] = src[i + 3]!;
}

/** 从 n×n 方阵裁出 w×h（旧版 Arnold 方阵补边的还原） */
function cropFromSquare(data: Uint8ClampedArray, n: number, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) out.set(data.subarray(y * n * 4, y * n * 4 + w * 4), y * w * 4);
  return out;
}

/**
 * 把 w×h 补成 blockSize 的整数倍（边缘复制）。
 * 分块置乱必须补：否则最右列/最下行的块比别的块小，置乱与还原时 copyRegion
 * 的裁剪宽度不一致，会读写越界、画面错乱。
 */
function padToMultiple(data: Uint8ClampedArray, w: number, h: number, W: number, H: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    const sy = Math.min(y, h - 1);
    for (let x = 0; x < W; x++) {
      const sx = Math.min(x, w - 1);
      const so = (sy * w + sx) * 4;
      const dO = (y * W + x) * 4;
      out[dO] = data[so]!;
      out[dO + 1] = data[so + 1]!;
      out[dO + 2] = data[so + 2]!;
      out[dO + 3] = data[so + 3]!;
    }
  }
  return out;
}

/** 从 W×H 裁回 w×h（分块置乱还原时裁掉补边） */
function cropFromPadded(data: Uint8ClampedArray, W: number, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) out.set(data.subarray(y * W * 4, y * W * 4 + w * 4), y * w * 4);
  return out;
}

// ===================== 路线 3：像素异或 =====================

type XorScheme = 'stream' | 'row' | 'byte';

function xorTransform(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  rng: () => number,
  scheme: XorScheme,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data.length);
  let kr = 0;
  let kg = 0;
  let kb = 0;
  const next = () => {
    kr = Math.floor(rng() * 256);
    kg = Math.floor(rng() * 256);
    kb = Math.floor(rng() * 256);
  };
  if (scheme === 'byte') next();
  for (let y = 0; y < h; y++) {
    if (scheme === 'row') next();
    for (let x = 0; x < w; x++) {
      if (scheme === 'stream') next();
      const o = (y * w + x) * 4;
      out[o] = data[o]! ^ kr;
      out[o + 1] = data[o + 1]! ^ kg;
      out[o + 2] = data[o + 2]! ^ kb;
    }
  }
  restoreAlpha(out, data);
  return out;
}

// ===================== 路线 4：通道洗牌 =====================

function channelTransform(data: Uint8ClampedArray, perm: number[]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    out[i] = data[i + perm[0]!]!;
    out[i + 1] = data[i + perm[1]!]!;
    out[i + 2] = data[i + perm[2]!]!;
  }
  restoreAlpha(out, data);
  return out;
}

function invertPerm(perm: number[]): number[] {
  const inv = new Array(perm.length).fill(0);
  for (let i = 0; i < perm.length; i++) inv[perm[i]!] = i;
  return inv;
}

// ===================== 路线 5：位平面置乱 =====================

function bitPlaneTransform(
  data: Uint8ClampedArray,
  perm: number[],
  inverse: boolean,
): Uint8ClampedArray {
  const map = inverse ? invertPerm(perm) : perm;
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i]!;
    let r = 0;
    for (let b = 0; b < 8; b++) if ((v >> map[b]!) & 1) r |= 1 << b;
    out[i] = r;
  }
  restoreAlpha(out, data);
  return out;
}

// ===================== 路线 6：混沌置乱（Arnold 猫映射） =====================

/** 旧版方阵猫映射的逆步（用于还原旧版 v1 容器） */
function arnoldInvStep(src: Uint8ClampedArray, n: number): Uint8ClampedArray {
  const dst = new Uint8ClampedArray(n * n * 4);
  for (let yn = 0; yn < n; yn++) {
    for (let xn = 0; xn < n; xn++) {
      const x = (((2 * xn - yn) % n) + n) % n;
      const y = (((yn - xn) % n) + n) % n;
      const so = (yn * n + xn) * 4;
      const dO = (y * n + x) * 4;
      dst[dO] = src[so]!;
      dst[dO + 1] = src[so + 1]!;
      dst[dO + 2] = src[so + 2]!;
      dst[dO + 3] = src[so + 3]!;
    }
  }
  return dst;
}

/**
 * 矩形剪切版 Arnold 一步（任意 w×h，不补方阵）：
 *   行剪切：tmp[y][(x + a·y) mod w] = src[y][x]
 *   列剪切：dst[(y + b·x) mod h][x] = tmp[y][x]
 * 两步都是双射，组合仍是双射。
 */
function arnoldRectStep(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  a: number,
  b: number,
): Uint8ClampedArray {
  const tmp = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const sh = (a * y) % w;
    const sRow = y * w * 4;
    const dRow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const s = sRow + x * 4;
      const d = dRow + ((x + sh) % w) * 4;
      tmp[d] = src[s]!;
      tmp[d + 1] = src[s + 1]!;
      tmp[d + 2] = src[s + 2]!;
      tmp[d + 3] = src[s + 3]!;
    }
  }
  const dst = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const sRow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const s = sRow + x * 4;
      const d = ((y + b * x) % h) * w * 4 + x * 4;
      dst[d] = tmp[s]!;
      dst[d + 1] = tmp[s + 1]!;
      dst[d + 2] = tmp[s + 2]!;
      dst[d + 3] = tmp[s + 3]!;
    }
  }
  return dst;
}

function arnoldRectInvStep(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  a: number,
  b: number,
): Uint8ClampedArray {
  const tmp = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const dRow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const s = ((y + b * x) % h) * w * 4 + x * 4;
      const d = dRow + x * 4;
      tmp[d] = src[s]!;
      tmp[d + 1] = src[s + 1]!;
      tmp[d + 2] = src[s + 2]!;
      tmp[d + 3] = src[s + 3]!;
    }
  }
  const dst = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const sh = (a * y) % w;
    const dRow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const s = dRow + ((x + sh) % w) * 4;
      const d = dRow + x * 4;
      dst[d] = tmp[s]!;
      dst[d + 1] = tmp[s + 1]!;
      dst[d + 2] = tmp[s + 2]!;
      dst[d + 3] = tmp[s + 3]!;
    }
  }
  return dst;
}

function buildPerm(rng: () => number): number[] {
  const a = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = a[i]!;
    a[i] = a[j]!;
    a[j] = t;
  }
  return a;
}

// ===================== 路线 7：字节流混淆（不解码不重编码） =====================
// 输出与输入字节数完全一致（容器 payload 等长）；还原后与原始文件逐字节相同。
// 结果不再是合法图片，所以前端只显示文件图标，没有图像预览。

/** 读文件头拿分辨率（不解码，只读几十字节，超大图也能秒出） */
export function peekImageSize(bytes: Uint8Array): { w: number; h: number } | null {
  if (!bytes || bytes.length < 24) return null;
  const u32 = (o: number) =>
    ((bytes[o]! << 24) | (bytes[o + 1]! << 16) | (bytes[o + 2]! << 8) | bytes[o + 3]!) >>> 0;
  const u16le = (o: number) => bytes[o]! | (bytes[o + 1]! << 8);
  const u32le = (o: number) =>
    (bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24)) >>> 0;

  // PNG（读 IHDR 的宽高）
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { w: u32(16), h: u32(20) };
  }
  // GIF
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { w: u16le(6), h: u16le(8) };
  }
  // BMP
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { w: Math.abs(u32le(18) | 0), h: Math.abs(u32le(22) | 0) };
  }
  // WebP：VP8 / VP8X
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes.length > 30) {
    const fmt = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (fmt === 'VP8 ') return { w: u16le(26) & 0x3fff, h: u16le(28) & 0x3fff };
    if (fmt === 'VP8X') {
      return {
        w: (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1,
        h: (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1,
      };
    }
  }
  // JPEG：扫 SOF 标记
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let o = 2;
    while (o + 9 < bytes.length) {
      if (bytes[o] !== 0xff) { o++; continue; }
      const m = bytes[o + 1]!;
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { o += 2; continue; }
      const len = (bytes[o + 2]! << 8) | bytes[o + 3]!;
      const isSof = (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf);
      if (isSof) return { h: (bytes[o + 5]! << 8) | bytes[o + 6]!, w: (bytes[o + 7]! << 8) | bytes[o + 8]! };
      if (len <= 0) break;
      o += 2 + len;
    }
  }
  return null;
}

/** 8 比特置换的逆置换 */
function invertBytePerm(perm: number[]): number[] {
  const inv = new Array<number>(8).fill(0);
  for (let i = 0; i < 8; i++) inv[perm[i]!] = i;
  return inv;
}

function applyBytePerm(byte: number, perm: number[]): number {
  let out = 0;
  for (let i = 0; i < 8; i++) {
    if ((byte >> i) & 1) out |= 1 << perm[i]!;
  }
  return out & 0xff;
}

/** 字节置换块大小：块内重排，块间独立，避免为整个文件建一个巨型排列 */
const BYTE_BLOCK = 4096;

function byteBlockTransform(
  src: Uint8Array,
  dst: Uint8Array,
  rng: () => number,
  inverse: boolean,
): void {
  const n = src.byteLength;
  for (let base = 0; base < n; base += BYTE_BLOCK) {
    const len = Math.min(BYTE_BLOCK, n - base);
    const order = shuffledOrder(len, rng);
    if (!inverse) {
      for (let i = 0; i < len; i++) dst[base + i] = src[base + order[i]!]!;
    } else {
      for (let i = 0; i < len; i++) dst[base + order[i]!] = src[base + i]!;
    }
  }
}

export async function byteStreamObfuscate(
  plain: Uint8Array,
  password: string,
  scheme: ByteScheme,
  name: string,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  const rng = mulberry32(seedFromPassword(password));
  const total = plain.byteLength;
  const out = new Uint8Array(total);
  const bitPerm = buildPerm(rng);

  if (scheme === 'xor') {
    await runChunks(
      total,
      AES_CHUNK,
      (s, e) => {
        for (let i = s; i < e; i++) out[i] = plain[i]! ^ (((rng() * 256) | 0) & 0xff);
      },
      opts,
    );
  } else if (scheme === 'bitperm') {
    const p = bitPerm;
    await runChunks(
      total,
      AES_CHUNK,
      (s, e) => {
        for (let i = s; i < e; i++) out[i] = applyBytePerm(plain[i]!, p);
      },
      opts,
    );
  } else {
    const blocks = Math.ceil(total / BYTE_BLOCK);
    let done = 0;
    const chunkBlocks = Math.max(1, Math.ceil(AES_CHUNK / BYTE_BLOCK));
    while (done < blocks) {
      if (opts?.shouldCancel?.()) throw new ObfCancelled();
      const end = Math.min(blocks, done + chunkBlocks);
      const s = done * BYTE_BLOCK;
      const e = Math.min(total, end * BYTE_BLOCK);
      byteBlockTransform(plain.subarray(s, e), out.subarray(s, e), rng, false);
      done = end;
      opts?.onProgress?.({ done: e, total });
      if (done < blocks) await yieldUi();
    }
  }

  const peek = peekImageSize(plain);
  const meta: ObfMeta = { name };
  if (peek) {
    meta.width = peek.w;
    meta.height = peek.h;
  }
  return encodeContainer({
    version: 1,
    route: 7,
    algo: scheme === 'xor' ? 1 : scheme === 'bitperm' ? 3 : 2,
    flags: 0,
    salt: new Uint8Array(0),
    iv: new Uint8Array(0),
    meta,
    payload: out,
  });
}

export async function byteStreamDeobfuscate(
  container: ParsedContainer,
  password: string,
  opts?: ObfOptions,
): Promise<Uint8Array> {
  const scheme: ByteScheme = container.algo === 2 ? 'shuffle' : container.algo === 3 ? 'bitperm' : 'xor';
  const src = container.payload;
  const rng = mulberry32(seedFromPassword(password));
  const bitPerm = buildPerm(rng);
  const total = src.byteLength;
  const out = new Uint8Array(total);

  if (scheme === 'xor') {
    await runChunks(
      total,
      AES_CHUNK,
      (s, e) => {
        for (let i = s; i < e; i++) out[i] = src[i]! ^ (((rng() * 256) | 0) & 0xff);
      },
      opts,
    );
  } else if (scheme === 'bitperm') {
    const inv = invertBytePerm(bitPerm);
    await runChunks(
      total,
      AES_CHUNK,
      (s, e) => {
        for (let i = s; i < e; i++) out[i] = applyBytePerm(src[i]!, inv);
      },
      opts,
    );
  } else {
    const blocks = Math.ceil(total / BYTE_BLOCK);
    let done = 0;
    const chunkBlocks = Math.max(1, Math.ceil(AES_CHUNK / BYTE_BLOCK));
    while (done < blocks) {
      if (opts?.shouldCancel?.()) throw new ObfCancelled();
      const end = Math.min(blocks, done + chunkBlocks);
      const s = done * BYTE_BLOCK;
      const e = Math.min(total, end * BYTE_BLOCK);
      byteBlockTransform(src.subarray(s, e), out.subarray(s, e), rng, true);
      done = end;
      opts?.onProgress?.({ done: e, total });
      if (done < blocks) await yieldUi();
    }
  }
  return out;
}

// ===================== 像素族变换（预览噪点图 / 旧版 v1 容器还原共用） =====================

export type PixelPlan = {
  route: 2 | 3 | 4 | 5 | 6;
  /** 各路线子方案编码 */
  scheme: number;
  blockSize: number;
  preserveAlpha: boolean;
  /** 由密码派生的随机种子 */
  seed: number;
  name: string;
};

export type PixelTransformResult = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  meta: ObfMeta;
  /** 容器 algo 字节（旧版 v1 编码规则） */
  algo: number;
};

export function pixelFamilyTransform(
  plan: PixelPlan,
  data: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: ObfOptions,
): PixelTransformResult {
  const rng = mulberry32(plan.seed);
  let outData: Uint8ClampedArray = data;
  let outW = width;
  let outH = height;
  const meta: ObfMeta = { name: plan.name };

  if (plan.route === 2) {
    const mode: PixelMode = plan.scheme === 2 ? 'block' : plan.scheme === 3 ? 'row' : 'perPixel';
    if (mode === 'block') {
      // 先补成块边长整数倍，保证所有块一样大，置乱/还原才严格互逆
      const bs = Math.max(1, plan.blockSize);
      const W = Math.ceil(width / bs) * bs;
      const H = Math.ceil(height / bs) * bs;
      const src = W === width && H === height ? data : padToMultiple(data, width, height, W, H);
      const order = buildOrder(W, H, mode, rng, bs);
      outData = pixelScramble(src, order, W, H, mode, plan.preserveAlpha, bs);
      outW = W;
      outH = H;
    } else {
      const order = buildOrder(width, height, mode, rng, plan.blockSize);
      outData = pixelScramble(data, order, width, height, mode, plan.preserveAlpha, plan.blockSize);
    }
    meta.pixelMode = mode;
    meta.seed = plan.seed;
    if (mode === 'block') meta.blockSize = plan.blockSize;
    meta.preserveAlpha = plan.preserveAlpha;
  } else if (plan.route === 3) {
    const s: XorScheme = plan.scheme === 2 ? 'row' : plan.scheme === 3 ? 'byte' : 'stream';
    outData = xorTransform(data, width, height, rng, s);
  } else if (plan.route === 4) {
    const perm = plan.scheme === 2 ? [1, 2, 0] : plan.scheme === 3 ? [2, 0, 1] : [2, 1, 0];
    outData = channelTransform(data, perm);
  } else if (plan.route === 5) {
    const perm = buildPerm(rng);
    outData = bitPlaneTransform(data, perm, false);
  } else {
    // Arnold 矩形剪切版：不补方阵，尺寸全程不变
    const iter = 5 + (plan.seed % 20);
    const a = 1 + (plan.seed % 89);
    const b = 1 + ((plan.seed >>> 7) % 89);
    let cur = data;
    for (let k = 0; k < iter; k++) cur = arnoldRectStep(cur, width, height, a, b);
    outData = cur;
    outW = width;
    outH = height;
    meta.iterations = iter;
    meta.arnoldMode = 'rect';
    meta.arnoldA = a;
    meta.arnoldB = b;
  }

  const algo = plan.route === 2 ? modeByteFor(meta.pixelMode ?? 'perPixel', plan.blockSize) : plan.scheme;
  if (outW !== width || outH !== height) {
    meta.width = width;
    meta.height = height;
  }
  return { data: outData, width: outW, height: outH, meta, algo };
}

export type PixelUntransformResult = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

/** 旧版 v1 像素容器的逆向变换（payload 是置乱后的 PNG 解码出的 RGBA） */
export function pixelFamilyUntransform(
  container: ParsedContainer,
  data: Uint8ClampedArray,
  width: number,
  height: number,
  seed: number,
  opts?: ObfOptions,
): PixelUntransformResult {
  const { meta, route, algo } = container;
  const rng = mulberry32(seed);
  const preserveAlpha = meta.preserveAlpha ?? (container.flags & 1) === 1;
  let outData: Uint8ClampedArray = data;
  let outW = width;
  let outH = height;

  if (route === 2) {
    const { mode, blockSize } = decodePixelAlgo(algo);
    if (mode === 'block') {
      const order = buildOrder(width, height, mode, rng, blockSize);
      const cur = pixelUnscramble(data, order, width, height, mode, preserveAlpha, blockSize);
      const ow = meta.width ?? width;
      const oh = meta.height ?? height;
      outData = ow === width && oh === height ? cur : cropFromPadded(cur, width, ow, oh);
      outW = ow;
      outH = oh;
    } else {
      const order = buildOrder(width, height, mode, rng, blockSize);
      outData = pixelUnscramble(data, order, width, height, mode, preserveAlpha, blockSize);
    }
  } else if (route === 3) {
    const s: XorScheme = algo === 2 ? 'row' : algo === 3 ? 'byte' : 'stream';
    outData = xorTransform(data, width, height, rng, s);
  } else if (route === 4) {
    const fwd = algo === 2 ? [1, 2, 0] : algo === 3 ? [2, 0, 1] : [2, 1, 0];
    outData = channelTransform(data, invertPerm(fwd));
  } else if (route === 5) {
    const perm = buildPerm(rng);
    outData = bitPlaneTransform(data, perm, true);
  } else {
    if (meta.arnoldMode === 'rect') {
      const iter = meta.iterations ?? 5;
      const a = meta.arnoldA ?? 1;
      const b = meta.arnoldB ?? 1;
      let cur = data;
      for (let k = 0; k < iter; k++) cur = arnoldRectInvStep(cur, width, height, a, b);
      outData = cur;
      outW = width;
      outH = height;
    } else {
      // 旧版方阵 Arnold：payload 是补边后的 n×n，按旧矩阵逆映射后裁回原尺寸
      const iter = meta.iterations ?? 5;
      const n = Math.max(width, height);
      let cur = data;
      for (let k = 0; k < iter; k++) cur = arnoldInvStep(cur, n);
      outData = cropFromSquare(cur, n, meta.width ?? width, meta.height ?? height);
      outW = meta.width ?? width;
      outH = meta.height ?? height;
    }
  }
  return { data: outData, width: outW, height: outH };
}
