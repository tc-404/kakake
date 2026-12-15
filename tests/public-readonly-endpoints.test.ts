/**
 * 登录页也需要读取的只读端点白名单回归测试。
 *
 * /api/version 与 /api/test-feature 的 GET 在注释里声明为免鉴权，登录页阶段要能拿到；
 * 同时必须保持精确匹配，不能把同前缀下的子路径或写操作一起放行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicPath } from '../src/admin/auth.middleware.js';

test('版本与测试功能开关的只读路径对未登录放行', () => {
  assert.equal(isPublicPath('/api/version'), true);
  assert.equal(isPublicPath('/api/test-feature'), true);
});

test('只读白名单必须精确匹配，不能放行同前缀子路径', () => {
  assert.equal(isPublicPath('/api/version/internal'), false);
  assert.equal(isPublicPath('/api/test-feature/save'), false);
});

test('既有外放接口白名单保持不变', () => {
  assert.equal(isPublicPath('/api/public/overview'), true);
  assert.equal(isPublicPath('/api/v1/proxy/test'), true);
  assert.equal(isPublicPath('/api/events'), false);
});
