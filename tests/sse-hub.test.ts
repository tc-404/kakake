/**
 * 回归：多个 useEventSource 订阅者必须共享同一条 /api/events 连接。
 *
 * 背景：console-shell / Dashboard / Connections / Logs 四处各自 new EventSource，
 * 后端每条连接都订阅全量日志并逐条推送，公网窄带宽下重复流量成倍放大。
 * 本测试验证连接管理的引用计数行为，而非 grep 代码字样。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SseHub, type SseTransport, type SseMessage } from '../src/web/lib/sse-hub.js';

class FakeTransport implements SseTransport {
  static instances: FakeTransport[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public readonly url: string, public readonly opts?: { withCredentials?: boolean }) {
    FakeTransport.instances.push(this);
  }
  close() { this.closed = true; }
  emit(msg: SseMessage) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

function freshHub(baseDelayMs = 5_000) {
  FakeTransport.instances = [];
  const factory = (url: string, opts?: { withCredentials?: boolean }) => new FakeTransport(url, opts);
  return { hub: new SseHub(factory, '/api/events', baseDelayMs), factory };
}

test('两个订阅者共享一条连接，且带 withCredentials', () => {
  const { hub } = freshHub();
  const a: SseMessage[] = [];
  const b: SseMessage[] = [];
  const offA = hub.subscribe((m) => a.push(m));
  const offB = hub.subscribe((m) => b.push(m));

  assert.equal(FakeTransport.instances.length, 1, '必须只有一条底层连接');
  assert.equal(FakeTransport.instances[0].url, '/api/events');
  assert.equal(FakeTransport.instances[0].opts?.withCredentials, true);

  FakeTransport.instances[0].emit({ type: 'log', data: { message: 'x' }, time: 1 });
  assert.equal(a.length, 1, '订阅者 A 收到消息');
  assert.equal(b.length, 1, '订阅者 B 收到同一条消息');

  offA();
  assert.equal(FakeTransport.instances[0].closed, false, '取消一个订阅者不能断连');
  offB();
  assert.equal(FakeTransport.instances[0].closed, true, '最后一个订阅者离开才关闭连接');
});

test('最后一个订阅者离开后再次订阅会建立新连接', () => {
  const { hub } = freshHub();
  const off1 = hub.subscribe(() => {});
  const first = FakeTransport.instances[0];
  off1();
  assert.equal(first.closed, true);

  const off2 = hub.subscribe(() => {});
  assert.equal(FakeTransport.instances.length, 2, '应重建连接');
  assert.equal(FakeTransport.instances[1].closed, false);
  off2();
});

test('连接出错后按退避重连，且消息仍广播给在册订阅者', async () => {
  const { hub } = freshHub(0); // 退避基数 0，重连立即发生
  const got: SseMessage[] = [];
  const off = hub.subscribe((m) => got.push(m));
  const first = FakeTransport.instances[0];

  first.onerror?.();
  assert.equal(first.closed, true, '出错的连接要关闭');
  await new Promise((r) => setTimeout(r, 5));
  const second = FakeTransport.instances[1];
  assert.ok(second, '必须重连');
  second.emit({ type: 'log', data: { message: 'after-reconnect' }, time: 2 });
  assert.equal(got.length, 1, '重连后订阅者仍在册，消息照常送达');
  off();
});
