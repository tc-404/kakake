/**
 * 桌面 exe 免登录边界回归测试。
 *
 * 必须锁死这条边界：桌面壳的随机票据只在本机回环 + 当次进程内有效。
 * 缺了票据、票据错误、来源非回环、或未启用桌面模式，都必须回到原有登录鉴权。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request } from 'express';
import {
  DESKTOP_TOKEN_COOKIE,
  DESKTOP_TOKEN_HEADER,
  isDesktopTrustedRequest,
  isRequestAuthed,
} from '../src/admin/auth.middleware.js';

const TOKEN = 'desktop-only-token-for-test';
const ORIGINAL = process.env.KAKAKE_DESKTOP_TOKEN;

function fakeReq(headers: Record<string, string>, ip = '127.0.0.1'): Request {
  return { headers, ip, socket: { remoteAddress: ip } } as unknown as Request;
}

function restore(): void {
  if (ORIGINAL === undefined) delete process.env.KAKAKE_DESKTOP_TOKEN;
  else process.env.KAKAKE_DESKTOP_TOKEN = ORIGINAL;
}

test('桌面壳票据：回环 + 正确请求头 → 免鉴权', () => {
  process.env.KAKAKE_DESKTOP_TOKEN = TOKEN;
  try {
    const req = fakeReq({ [DESKTOP_TOKEN_HEADER]: TOKEN });
    assert.equal(isDesktopTrustedRequest(req), true);
    assert.equal(isRequestAuthed(req), true);
  } finally {
    restore();
  }
});

test('桌面壳票据：Cookie 兜底也生效（WebSocket 握手）', () => {
  process.env.KAKAKE_DESKTOP_TOKEN = TOKEN;
  try {
    const req = fakeReq({ cookie: `${DESKTOP_TOKEN_COOKIE}=${TOKEN}` });
    assert.equal(isDesktopTrustedRequest(req), true);
  } finally {
    restore();
  }
});

test('桌面壳票据：错误票据 / 无票据 / 非回环来源都不放行', () => {
  process.env.KAKAKE_DESKTOP_TOKEN = TOKEN;
  try {
    assert.equal(isDesktopTrustedRequest(fakeReq({ [DESKTOP_TOKEN_HEADER]: 'wrong' })), false);
    assert.equal(isDesktopTrustedRequest(fakeReq({})), false);
    assert.equal(isDesktopTrustedRequest(fakeReq({ [DESKTOP_TOKEN_HEADER]: TOKEN }, '192.168.1.8')), false);
    assert.equal(isRequestAuthed(fakeReq({ [DESKTOP_TOKEN_HEADER]: TOKEN }, '192.168.1.8')), false);
    assert.equal(isRequestAuthed(fakeReq({ [DESKTOP_TOKEN_HEADER]: 'wrong' })), false);
  } finally {
    restore();
  }
});

test('未启用桌面模式时票据头无效，外部请求仍走登录鉴权', () => {
  delete process.env.KAKAKE_DESKTOP_TOKEN;
  try {
    const req = fakeReq({ [DESKTOP_TOKEN_HEADER]: TOKEN });
    assert.equal(isDesktopTrustedRequest(req), false);
    assert.equal(isRequestAuthed(req), false);
  } finally {
    restore();
  }
});
