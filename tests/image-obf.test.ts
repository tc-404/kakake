import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodeContainer,
  decodeContainer,
  pixelFamilyEncrypt,
  pixelFamilyDecrypt,
  pixelFamilyTransform,
  pixelFamilyUntransform,
  aesEncrypt,
  aesDecrypt,
  byteStreamObfuscate,
  byteStreamDeobfuscate,
  seedFromPassword,
  peekImageSize,
  type ObfMeta,
} from '../src/tools/image-obf-core.js';
import {
  encodePng,
  decodePng,
  decodeImageToRgba,
  encodeJpegRgba,
  decodeJpegImage,
  downscaleToMaxSide,
} from '../src/tools/image-codec.js';

/**
 * 图片混淆（纯 Node.js 管线）回归：
 * - v2 容器（像素类路线）：体积≈原图、往返逐字节一致、密码错误必报错、大文件分片
 * - v1 容器兼容：AES（含旧版 WebCrypto 产物）/ 字节流 / 旧版像素载荷
 * - 纯 JS 编解码器（PNG 编解码、JPEG 编解码）与像素路线自逆性
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function pseudoRandom(n: number, seed = 12345): Uint8Array {
  const b = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    b[i] = (s >>> 16) & 255;
  }
  return b;
}

const eqBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const PASSWORD = 'test-密码-123';

test('v2 像素路线：体积≈原图，往返逐字节一致', async () => {
  const plain = pseudoRandom(300_000);
  const cases: Array<{ route: 2 | 3 | 4 | 5 | 6; meta: ObfMeta }> = [
    { route: 2, meta: { name: 'a.jpg', mime: 'image/jpeg', pixelMode: 'perPixel', preserveAlpha: true } },
    { route: 2, meta: { name: 'a.jpg', pixelMode: 'block', blockSize: 16 } },
    { route: 2, meta: { name: 'a.jpg', pixelMode: 'row' } },
    { route: 3, meta: { name: 'a.png', mime: 'image/png' } },
    { route: 4, meta: { name: 'a.webp', mime: 'image/webp' } },
    { route: 5, meta: { name: 'a.bmp', mime: 'image/bmp' } },
    { route: 6, meta: { name: 'a.gif', mime: 'image/gif' } },
  ];
  for (const c of cases) {
    const container = await pixelFamilyEncrypt(plain, PASSWORD, c.route, c.meta);
    // 体积只比原图多一个容器头（< 1KB）
    assert.ok(container.length <= plain.length + 1024, `route ${c.route} 体积膨胀过大: ${container.length}`);
    assert.ok(container.length >= plain.length);
    const parsed = decodeContainer(container);
    assert.equal(parsed.version, 2);
    assert.equal(parsed.route, c.route);
    assert.equal(parsed.meta.name, c.meta.name);
    assert.equal(parsed.meta.mime, c.meta.mime);
    const back = await pixelFamilyDecrypt(parsed, PASSWORD);
    assert.equal(eqBytes(back, plain), true, `route ${c.route} 往返不一致`);
    // 错误密码必须拒绝（GCM 认证）
    await assert.rejects(() => pixelFamilyDecrypt(parsed, 'wrong-password'), /密码不正确|损坏/);
  }
});

test('v2 大文件（>4MB）走分片加密并逐字节还原', async () => {
  const plain = pseudoRandom(4 * 1024 * 1024 + 77, 999);
  const container = await pixelFamilyEncrypt(plain, PASSWORD, 2, { name: 'big.bin', mime: 'application/octet-stream' });
  const parsed = decodeContainer(container);
  assert.equal((parsed.flags & 2) !== 0, true, '应标记为分片模式');
  assert.equal(parsed.meta.plainLen, plain.length);
  assert.ok(container.length <= plain.length + 1024);
  const back = await pixelFamilyDecrypt(parsed, PASSWORD);
  assert.equal(eqBytes(back, plain), true);
});

test('v1 route1 AES（GCM/CBC/CTR × PBKDF2/HKDF）往返一致', async () => {
  const plain = pseudoRandom(120_000, 7);
  for (const cipher of ['AES-GCM', 'AES-CBC', 'AES-CTR'] as const) {
    for (const kdf of ['pbkdf2', 'hkdf'] as const) {
      const container = await aesEncrypt(plain, PASSWORD, cipher, kdf, 20_000, 'a.jpg');
      const parsed = decodeContainer(container);
      assert.equal(parsed.version, 1);
      assert.equal(parsed.route, 1);
      const back = await aesDecrypt(parsed, PASSWORD);
      assert.equal(eqBytes(back, plain), true, `${cipher}/${kdf}`);
      if (cipher === 'AES-GCM') {
        // 带认证：错误密码必须报错
        await assert.rejects(() => aesDecrypt(parsed, 'nope'));
      } else {
        // CBC / CTR 无认证：错误密码解出来是乱码（不会等于明文）
        try {
          const wrong = await aesDecrypt(parsed, 'nope');
          assert.notEqual(eqBytes(wrong, plain), true, `${cipher} 错误密码不应还原出明文`);
        } catch {
          /* 个别情况填充校验直接报错也属正常 */
        }
      }
    }
  }
});

test('v1 route7 字节流（xor/shuffle/bitperm）往返一致', async () => {
  const plain = pseudoRandom(50_000, 42);
  for (const scheme of ['xor', 'shuffle', 'bitperm'] as const) {
    const container = await byteStreamObfuscate(plain, PASSWORD, scheme, 'x.png');
    assert.ok(container.length <= plain.length + 512);
    const parsed = decodeContainer(container);
    assert.equal(parsed.route, 7);
    const back = await byteStreamDeobfuscate(parsed, PASSWORD);
    assert.equal(eqBytes(back, plain), true, scheme);
  }
});

test('旧版 v1 容器（WebCrypto AES / 旧版像素载荷）仍可还原', async () => {
  const fixtures = JSON.parse(
    fs.readFileSync(path.join(HERE, 'fixtures', 'image-obf-legacy.json'), 'utf8'),
  ) as {
    width: number;
    height: number;
    password: string;
    rgba: string;
    legacyPixel: string;
    legacyArnold: string;
    legacyAesGcm: { b64: string; plain: string };
    legacyBytesShuffle: { b64: string; plain: string };
  };
  const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

  // 旧版像素容器（逐像素 + 保留 alpha）
  {
    const parsed = decodeContainer(fromB64(fixtures.legacyPixel));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.route, 2);
    const img = decodePng(parsed.payload);
    assert.ok(img, '旧版 PNG 载荷应能解码');
    const res = pixelFamilyUntransform(parsed, img.data, img.width, img.height, seedFromPassword(fixtures.password));
    assert.equal(res.width, fixtures.width);
    assert.equal(res.height, fixtures.height);
    assert.equal(eqBytes(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength), fromB64(fixtures.rgba)), true);
  }
  // 旧版 Arnold 方阵补边容器
  {
    const parsed = decodeContainer(fromB64(fixtures.legacyArnold));
    assert.equal(parsed.route, 6);
    const img = decodePng(parsed.payload);
    assert.ok(img);
    const res = pixelFamilyUntransform(parsed, img.data, img.width, img.height, seedFromPassword(fixtures.password));
    assert.equal(res.width, fixtures.width);
    assert.equal(res.height, fixtures.height);
    assert.equal(eqBytes(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength), fromB64(fixtures.rgba)), true);
  }
  // 旧版 WebCrypto 生成的 AES-GCM 容器（PBKDF2 100k）
  {
    const parsed = decodeContainer(fromB64(fixtures.legacyAesGcm.b64));
    const back = await aesDecrypt(parsed, fixtures.password);
    assert.equal(eqBytes(back, fromB64(fixtures.legacyAesGcm.plain)), true);
  }
  // 旧版字节块置换容器
  {
    const parsed = decodeContainer(fromB64(fixtures.legacyBytesShuffle.b64));
    const back = await byteStreamDeobfuscate(parsed, fixtures.password);
    assert.equal(eqBytes(back, fromB64(fixtures.legacyBytesShuffle.plain)), true);
  }
});

test('像素路线变换自逆（v1 旧链路的数学部分）', () => {
  const W = 40;
  const H = 27;
  const src = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    src[i * 4] = (i * 7) & 255;
    src[i * 4 + 1] = (i * 13 + 1) & 255;
    src[i * 4 + 2] = (i * 29 + 2) & 255;
    src[i * 4 + 3] = i % 4 === 0 ? 77 : 255;
  }
  const seed = seedFromPassword('abc');
  const plans = [
    { route: 2 as const, scheme: 1, preserveAlpha: true },
    { route: 2 as const, scheme: 1, preserveAlpha: false },
    { route: 2 as const, scheme: 2, preserveAlpha: false },
    { route: 2 as const, scheme: 3, preserveAlpha: false },
    { route: 3 as const, scheme: 1, preserveAlpha: false },
    { route: 3 as const, scheme: 2, preserveAlpha: false },
    { route: 3 as const, scheme: 3, preserveAlpha: false },
    { route: 4 as const, scheme: 1, preserveAlpha: false },
    { route: 4 as const, scheme: 2, preserveAlpha: false },
    { route: 4 as const, scheme: 3, preserveAlpha: false },
    { route: 5 as const, scheme: 1, preserveAlpha: false },
    { route: 5 as const, scheme: 2, preserveAlpha: false },
    { route: 6 as const, scheme: 1, preserveAlpha: false },
  ];
  for (const p of plans) {
    const tr = pixelFamilyTransform(
      { route: p.route, scheme: p.scheme, blockSize: 8, preserveAlpha: p.preserveAlpha, seed, name: 't.png' },
      src, W, H,
    );
    // 走一遍真实 PNG 编解码，保证像素无损
    const png = encodePng(tr.data, tr.width, tr.height);
    const dec = decodePng(png);
    assert.ok(dec);
    const container = encodeContainer({
      version: 1, route: p.route, algo: tr.algo, flags: p.preserveAlpha ? 1 : 0,
      salt: new Uint8Array(0), iv: new Uint8Array(0), meta: tr.meta, payload: png,
    });
    const un = pixelFamilyUntransform(decodeContainer(container), dec.data, dec.width, dec.height, seed);
    assert.equal(un.width, W, `route ${p.route}/${p.scheme} 宽`);
    assert.equal(un.height, H, `route ${p.route}/${p.scheme} 高`);
    assert.equal(
      eqBytes(new Uint8Array(un.data.buffer, un.data.byteOffset, un.data.byteLength), new Uint8Array(src.buffer)),
      true,
      `route ${p.route}/${p.scheme} 还原不一致`,
    );
  }
});

test('纯 JS 编解码：PNG 往返、JPEG 编解码、缩放、尺寸嗅探', () => {
  const W = 23;
  const H = 17;
  const src = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    src[i * 4] = (i * 5) & 255;
    src[i * 4 + 1] = (i * 11 + 8) & 255;
    src[i * 4 + 2] = (i * 23 + 3) & 255;
    src[i * 4 + 3] = i % 3 === 0 ? 200 : 255;
  }
  const png = encodePng(src, W, H);
  const back = decodePng(png);
  assert.ok(back);
  assert.equal(back.width, W);
  assert.equal(back.height, H);
  assert.equal(eqBytes(new Uint8Array(back.data.buffer, back.data.byteOffset, back.data.byteLength), new Uint8Array(src.buffer)), true);
  assert.deepEqual(peekImageSize(png), { w: W, h: H });

  // JPEG：编码后能解回（有损：只校验尺寸与合法性）
  const jpg = encodeJpegRgba(src, W, H, 0.8);
  assert.ok(jpg && jpg[0] === 0xff && jpg[1] === 0xd8);
  const jimg = decodeJpegImage(jpg!);
  assert.ok(jimg);
  assert.equal(jimg.width, W);
  assert.equal(jimg.height, H);
  assert.equal(decodeImageToRgba(png)?.width, W);

  // 缩小：最长边受限
  const small = downscaleToMaxSide({ data: src, width: W, height: H }, 10);
  assert.equal(Math.max(small.width, small.height), 10);

  // 噪声预览图：置乱后 JPEG 仍是合法 JPEG
  const tr = pixelFamilyTransform(
    { route: 2, scheme: 1, blockSize: 16, preserveAlpha: true, seed: seedFromPassword('k'), name: 'p' },
    src, W, H,
  );
  const pv = encodeJpegRgba(tr.data, tr.width, tr.height, 0.78);
  assert.ok(pv && pv[0] === 0xff && pv[1] === 0xd8 && pv.length > 100);
});
