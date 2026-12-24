/**
 * 反向代理真实 IP 回归测试。
 *
 * 默认行为必须保持「不信任任何代理头」；只有 KAKAKE_TRUSTED_PROXIES 命中的
 * TCP 对端才解析 X-Forwarded-For / X-Real-IP。且登录限速/封禁必须按真实
 * 客户端 IP 记账，不能因为所有请求都经过 Nginx 就把 127.0.0.1 一起封掉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Request, Response } from 'express';
import '../src/storage/atomic-file.js';
import {
  clientAddressOf,
  isTrustedProxyAddress,
  parseTrustedProxyRanges,
  remoteAddressOf,
} from '../src/core/net-address.js';
import { banGate } from '../src/admin/auth.middleware.js';
import { clearLoginThrottle, recordLoginFailure } from '../src/admin/login-throttle.js';
import { PATHS } from '../src/paths.js';

function fakeReq(ip: string, headers: Record<string, string> = {}, pathname = '/api/auth/login'): Request {
  return { ip, socket: { remoteAddress: ip }, path: pathname, headers } as unknown as Request;
}

function fakeRes() {
  const out = { status: 0, body: undefined as unknown, type: '' };
  const res = {
    status(code: number) { out.status = code; return res; },
    json(body: unknown) { out.body = body; return res; },
    setHeader() { return res; },
    type(t: string) { out.type = t; return res; },
    send(body: unknown) { out.body = body; return res; },
    redirect() { return res; },
  };
  return { res: res as unknown as Response, out };
}

function withTrustedProxies<T>(raw: string | undefined, fn: () => T): T {
  const prev = process.env.KAKAKE_TRUSTED_PROXIES;
  if (raw === undefined) delete process.env.KAKAKE_TRUSTED_PROXIES;
  else process.env.KAKAKE_TRUSTED_PROXIES = raw;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.KAKAKE_TRUSTED_PROXIES;
    else process.env.KAKAKE_TRUSTED_PROXIES = prev;
  }
}

test.beforeEach(() => {
  clearLoginThrottle();
});

test.after(() => {
  clearLoginThrottle();
  delete process.env.KAKAKE_TRUSTED_PROXIES;
  try {
    if (fs.existsSync(PATHS.loginGuard)) fs.rmSync(PATHS.loginGuard, { force: true });
  } catch {
    /* 清理失败不致命 */
  }
});

test('默认不信任任何代理头：伪造 X-Forwarded-For 不影响来源', () => {
  withTrustedProxies(undefined, () => {
    const req = fakeReq('127.0.0.1', {
      'x-forwarded-for': '203.0.113.9',
      'x-real-ip': '198.51.100.7',
    });
    assert.equal(remoteAddressOf(req), '127.0.0.1');
    assert.equal(clientAddressOf(req), '127.0.0.1');
  });
});

test('TCP 对端不在可信列表时忽略代理头，防止公网直连伪造', () => {
  withTrustedProxies('127.0.0.1,::1', () => {
    const req = fakeReq('198.51.100.20', { 'x-forwarded-for': '203.0.113.9' });
    assert.equal(clientAddressOf(req), '198.51.100.20');
  });
});

test('可信代理后取真实客户端 IP：XFF 链从右往左跳过可信代理', () => {
  withTrustedProxies('127.0.0.1,10.0.0.0/8', () => {
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })),
      '203.0.113.9',
    );
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' })),
      '203.0.113.9',
      '客户端伪造的左侧 XFF 不应被采信',
    );
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-forwarded-for': '203.0.113.9, 10.0.0.5' })),
      '203.0.113.9',
      '多级可信代理要逐级跳过',
    );
    assert.equal(
      clientAddressOf(fakeReq('10.0.0.5', { 'x-forwarded-for': '203.0.113.9, 10.0.0.7' })),
      '203.0.113.9',
      '非回环但属于可信网段的代理同样生效',
    );
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-forwarded-for': '127.0.0.1' })),
      '127.0.0.1',
      '全链路都是可信代理时返回最左侧地址',
    );
  });
});

test('支持 X-Real-IP 回退与 IPv6', () => {
  withTrustedProxies('127.0.0.1,::1,2001:db8::/32', () => {
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-real-ip': '198.51.100.7' })),
      '198.51.100.7',
    );
    assert.equal(
      clientAddressOf(fakeReq('::1', { 'x-forwarded-for': '2001:db8:abcd::1' })),
      '2001:db8:abcd::1',
    );
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-forwarded-for': 'not-an-ip', 'x-real-ip': '198.51.100.8' })),
      '198.51.100.8',
      'XFF 非法时回退 X-Real-IP',
    );
    assert.equal(
      clientAddressOf(fakeReq('127.0.0.1', { 'x-forwarded-for': 'not-an-ip' })),
      '127.0.0.1',
      '代理头都不可用时回退直连对端地址',
    );
  });
});

test('CIDR / IPv6 解析与匹配', () => {
  const ranges = parseTrustedProxyRanges('127.0.0.1, 10.0.0.0/8, ::1/128, fd00::/8, bogus');
  assert.equal(ranges.length, 4);
  assert.equal(isTrustedProxyAddress('127.0.0.1', ranges), true);
  assert.equal(isTrustedProxyAddress('10.20.30.40', ranges), true);
  assert.equal(isTrustedProxyAddress('11.20.30.40', ranges), false);
  assert.equal(isTrustedProxyAddress('::1', ranges), true);
  assert.equal(isTrustedProxyAddress('fd12::1', ranges), true);
  assert.equal(isTrustedProxyAddress('2001:db8::1', ranges), false);
  assert.equal(isTrustedProxyAddress('::ffff:127.0.0.1', ranges), true);
});

test('banGate 按真实客户端 IP 封禁：攻击者被拦，其他代理用户不受影响', () => {
  withTrustedProxies('127.0.0.1', () => {
    const attacker = '203.0.113.50';
    for (let i = 0; i < 6; i++) {
      recordLoginFailure(attacker, '后台登录', `wrong-key-${i}`);
    }
    const gate = banGate();

    const attackerRes = fakeRes();
    let attackerPassed = false;
    gate(
      fakeReq('127.0.0.1', { 'x-forwarded-for': attacker, 'x-real-ip': attacker }),
      attackerRes.res,
      () => { attackerPassed = true; },
    );
    assert.equal(attackerPassed, false, '被封的真实攻击者应被拦下');
    assert.equal(attackerRes.out.status, 401);

    const adminRes = fakeRes();
    let adminPassed = false;
    gate(
      fakeReq('127.0.0.1', { 'x-forwarded-for': '203.0.113.99', 'x-real-ip': '203.0.113.99' }),
      adminRes.res,
      () => { adminPassed = true; },
    );
    assert.equal(adminPassed, true, '其他真实 IP 经同一代理访问不应被连坐');

    const spoofRes = fakeRes();
    let spoofPassed = false;
    gate(
      fakeReq('198.51.100.20', { 'x-forwarded-for': attacker }),
      spoofRes.res,
      () => { spoofPassed = true; },
    );
    assert.equal(spoofPassed, true, '不可信直连对端伪造攻击者 IP 不会误伤自己');
  });
});
