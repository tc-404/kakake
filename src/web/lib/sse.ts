import { useEffect, useRef } from 'react';
import { getSharedSseHub, type SseMessage } from './sse-hub.js';

export type { SseMessage } from './sse-hub.js';

/**
 * 订阅全局 /api/events 流。
 *
 * 历史实现每次调用都 new EventSource，导致同页面 4 处订阅（console-shell / Dashboard /
 * Connections / Logs）各建一条连接，后端每条都订阅全量日志逐条推送，公网带宽被重复流量吃满。
 * 现在全应用共享一条连接（见 sse-hub.ts），本 hook 只负责订阅与页面可见性同步。
 */
export function useEventSource(onMessage: (msg: SseMessage) => void) {
  const handler = useRef(onMessage);
  handler.current = onMessage;

  useEffect(() => {
    const hub = getSharedSseHub();
    const off = hub.subscribe((msg) => handler.current(msg));
    const onVisible = () => {
      if (!document.hidden) hub.resume();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      off();
    };
  }, []);
}
