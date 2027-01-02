#!/usr/bin/env node
/**
 * Android 工具链外部依赖的固定校验值（单一来源）。
 *
 * 这些文件来自第三方（GitHub Release / 第三方 APK 内提取），没有包管理器签名保护，
 * 必须固定 SHA-256 防止下载链路被替换。校验值来源：
 *  - LIBNODE_APK_SHA256：GitHub API (repos/jackwener/DSH-Android releases/tags/v0.3.7
 *    → assets[DSH-Android-v0.3.7-arm64.apk].digest)
 *  - FONT_SHA256：GitHub API (repos/tc-404/kakake-plugin-main releases/tags/777
 *    → assets[android-cjk-subset.ttf].digest)
 *  - LIBNODE_SO_SHA256：从上述已校验 APK 中提取出的 lib/arm64-v8a/libnode.so
 *    （仅用于缓存命中时判断是否需要重新提取；来源仍以 APK 哈希为准）
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const LIBNODE_APK_URL = 'https://github.com/jackwener/DSH-Android/releases/download/v0.3.7/DSH-Android-v0.3.7-arm64.apk';
export const LIBNODE_APK_SHA256 = 'b08af83dc2d64d332357c488f3664f445e20eda1409a5f2f578f2d1836deb02b';
export const LIBNODE_SO_SHA256 = '8d440bc2d34b852d7386db11c1fb2c534aba7d1024737e8fdd671f00aa308bc1';
export const FONT_SHA256 = '1705eab86dfb5b7a7d06fbae36ade12e7c1331fe7de4359117af382639ca09cb';

/** 计算文件 SHA-256（小写十六进制）；文件不存在返回空串 */
export function sha256File(file) {
  try {
    const hash = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex');
  } catch {
    return '';
  }
}
