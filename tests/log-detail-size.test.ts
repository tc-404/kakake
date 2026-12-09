import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serializeDetail } from '../src/core/log-format.js';

const root = new URL('../', import.meta.url);

test('上传请求的大 base64 载荷只留长度标记，不进日志详情', () => {
  const payload = {
    file_type: 4,
    file_name: 'video.mp4',
    file_data: 'A'.repeat(3_000_000),
  };
  const detail = serializeDetail(payload) ?? '';
  assert.ok(detail.length <= 2048, `详情应当有上限，实际 ${detail.length}`);
  assert.match(detail, /video\.mp4/);
  assert.match(detail, /已省略 3000000 字符/);
  assert.ok(!detail.includes('AAAAAAAA'), '不能保留 base64 原文');
});

test('传入本身就是长字符串时同样截断并保留原长度', () => {
  const detail = serializeDetail('B'.repeat(10_000), 200) ?? '';
  assert.ok(detail.length <= 200, `详情应当有上限，实际 ${detail.length}`);
  assert.match(detail, /已省略 9800 字符/);
});

test('QQ 官方动作日志不再 JSON.stringify 整个请求参数', () => {
  const manager = fs.readFileSync(fileURLToPath(new URL('src/connection/connection.manager.ts', root)), 'utf8');
  const facade = fs.readFileSync(fileURLToPath(new URL('src/proxy/runtime/facade.ts', root)), 'utf8');
  assert.ok(!manager.includes('JSON.stringify(params ?? {})'));
  assert.ok(!manager.includes('JSON.stringify(result)'));
  assert.ok(!facade.includes('JSON.stringify(call.params ?? {})'));
  assert.ok(!facade.includes('JSON.stringify(raw.payload ?? null)'));
});

test('日志写入端有单行上限，清空接口同时清磁盘文件', () => {
  const writer = fs.readFileSync(fileURLToPath(new URL('src/core/log-file-writer.ts', root)), 'utf8');
  const controller = fs.readFileSync(fileURLToPath(new URL('src/admin/api.controller.ts', root)), 'utf8');
  assert.match(writer, /已截断 \$\{rawDetail\.length - 4096\} 字符/);
  assert.match(writer, /export function clearLogFiles/);
  assert.match(controller, /clearLogsApi\(\)[\s\S]{0,200}clearLogFiles\(\)/);
});
