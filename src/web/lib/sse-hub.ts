/**
 * /api/events 连接管理器（模块级单例的内核）。
 *
 * 背景：console-shell / Dashboard / Connections / Logs 等页面各自调用 useEventSource，
 * 旧实现每次都 new EventSource，导致同一个人同时挂 2~4 条 SSE 连接；
 * 后端每条连接都独立订阅全量日志并逐条推送，公网窄带宽下重复流量成倍放大。
 *
 * 这里把「连接生命周期 + 引用计数 + 重连退避」抽成与框架无关的类：
 * - 多个订阅者共享一条底层连接，广播消息给所有订阅者；
 * - 最后一个订阅者离开才关闭连接；
 * - 出错按指数退避重连，页面不可见时暂停，恢复可见立即补试。
 *
 * Transport 由外部注入，便于在 Node 测试中用假实现验证，不依赖浏览器 EventSource。
 */
export interface SseMessage {
  type: string;
  data: unknown;
  time: number;
}

export interface SseTransport {
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

export type SseTransportFactory = (url: string, opts?: { withCredentials?: boolean }) => SseTransport;

const DEFAULT_URL = '/api/events';
const DEFAULT_BASE_MS = 5_000;
const DEFAULT_MAX_MS = 60_000;

export class SseHub {
  private transport: SseTransport | null = null;
  private readonly handlers = new Set<(msg: SseMessage) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delay: number;
  private disposed = false;

  constructor(
    private readonly factory: SseTransportFactory,
    private readonly url: string = DEFAULT_URL,
    baseDelayMs: number = DEFAULT_BASE_MS,
    private readonly maxDelayMs: number = DEFAULT_MAX_MS,
  ) {
    this.delay = baseDelayMs;
  }

  get subscriberCount(): number {
    return this.handlers.size;
  }

  subscribe(handler: (msg: SseMessage) => void): () => void {
    this.handlers.add(handler);
    this.ensureConnected();
    return () => {
      this.handlers.delete(handler);
      if (this.handlers.size === 0) this.teardownTransport();
    };
  }

  /** 页面恢复可见时由外层 hook 调用：连接活着就不动，半死状态重开 */
  resume(): void {
    if (this.disposed || this.handlers.size === 0) return;
    if (this.transport) return;
    this.clearTimer();
    this.delay = DEFAULT_BASE_MS;
    this.ensureConnected();
  }

  private ensureConnected(): void {
    if (this.disposed || this.handlers.size === 0) return;
    if (this.transport) return;
    // 用 globalThis 访问，避免 core 侧 tsconfig 不含 DOM 库时编译失败
    const doc = (globalThis as unknown as { document?: { hidden?: boolean } }).document;
    if (doc?.hidden) return;

    const transport = this.factory(this.url, { withCredentials: true });
    this.transport = transport;
    transport.onopen = () => { this.delay = DEFAULT_BASE_MS; };
    transport.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as SseMessage;
        for (const fn of this.handlers) fn(msg);
      } catch { /* 忽略畸形帧 */ }
    };
    transport.onerror = () => {
      transport.close();
      if (this.transport === transport) this.transport = null;
      if (this.disposed || this.handlers.size === 0) return;
      if (this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.ensureConnected();
      }, this.delay);
      this.delay = Math.min(this.delay * 2, this.maxDelayMs);
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private teardownTransport(): void {
    this.clearTimer();
    this.transport?.close();
    this.transport = null;
    this.delay = DEFAULT_BASE_MS;
  }

  dispose(): void {
    this.disposed = true;
    this.handlers.clear();
    this.teardownTransport();
  }
}

/** 全应用共享的唯一实例：浏览器 EventSource 工厂 */
const browserFactory: SseTransportFactory = (url, opts) => {
  const es = new EventSource(url, opts);
  // EventSource 原生就满足 SseTransport 契约（onopen/onmessage/onerror/close），
  // onmessage 的 MessageEvent.data 是 string，与 SseTransport 定义一致。
  return es as unknown as SseTransport;
};

let shared: SseHub | null = null;
export function getSharedSseHub(): SseHub {
  if (!shared) shared = new SseHub(browserFactory);
  return shared;
}
