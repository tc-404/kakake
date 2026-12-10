/**
 * 回归：API 响应必须启用 gzip，且 SSE 流不能被压缩缓冲。
 *
 * 背景：公网部署时日志接口返回 4MB+ 未压缩 JSON，120s 超时内一直慢但不报错。
 * 本测试用真实 HTTP 请求验证「压缩开在后端的响应链上」，而不是 grep 有没有 import compression。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import express from 'express';
import { createApiCompression, shouldCompressResponse } from '../src/core/http-compression.js';

async function listen(app: express.Application): Promise<{ server: http.Server; port: number }> {
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  return { server, port: addr.port };
}

function get(port: number, path: string, headers?: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

test('filter 明确拒绝 SSE，放行可压缩的 JSON', () => {
  const fakeRes = (type: string) => ({ getHeader: (k: string) => k === 'Content-Type' ? type : undefined });
  const req = { method: 'GET', headers: { 'accept-encoding': 'gzip' } } as never;
  assert.equal(shouldCompressResponse(req, fakeRes('text/event-stream') as never), false, 'SSE 必须排除，否则事件被缓冲');
  assert.equal(shouldCompressResponse(req, fakeRes('image/png') as never), false, '已是压缩格式的图片不重复压');
  assert.equal(shouldCompressResponse(req, fakeRes('application/json') as never), true, 'JSON 必须压缩');
});

test('Accept-Encoding: gzip 时大 JSON 响应被 gzip，解压后内容完整', async () => {
  const app = express();
  app.use(createApiCompression());
  const big = { logs: Array.from({ length: 2000 }, (_, i) => ({ time: '2026-12-09 12:00:00.000', message: `日志行 ${i} `.repeat(20) })) };
  app.get('/api/logs', (_req, res) => res.json(big));

  const { server, port } = await listen(app);
  try {
    const plain = await get(port, '/api/logs', { 'Accept-Encoding': 'identity' });
    const gzipped = await get(port, '/api/logs', { 'Accept-Encoding': 'gzip' });

    assert.equal(plain.headers['content-encoding'], undefined, 'identity 请求不应被压缩');
    assert.equal(gzipped.headers['content-encoding'], 'gzip', 'gzip 请求必须返回 gzip 编码');
    assert.ok(gzipped.body.length < plain.body.length / 3, 'gzip 后体积应显著小于明文');
    assert.equal(zlib.gunzipSync(gzipped.body).toString('utf8'), plain.body.toString('utf8'), '解压后内容与明文逐字一致');
    assert.match(String(gzipped.headers['vary'] || ''), /accept-encoding/i, '必须带 Vary 头，避免缓存串味');
  } finally {
    server.close();
  }
});

test('SSE 端点即使声明 gzip 也不压缩，保持流式可读', async () => {
  const app = express();
  app.use(createApiCompression());
  app.get('/api/events', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"type":"status","data":{}}\n\n');
    res.end();
  });

  const { server, port } = await listen(app);
  try {
    const res = await get(port, '/api/events', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.headers['content-encoding'], undefined, 'SSE 不能被压缩');
    assert.match(res.body.toString('utf8'), /"type":"status"/, 'SSE 内容必须是可直接读取的明文');
  } finally {
    server.close();
  }
});
