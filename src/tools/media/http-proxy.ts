// ---------------------------------------------------------------------------
// 本地 HTTP 代理请求工具（仅 X 解析与 twimg 下载使用，互不影响）。
// 背景：X 的 x.com / twimg.com 国内无法直连，故单独提供走代理通道。
// 零依赖实现：HTTP CONNECT 隧道 + node:https（Node 自带 fetch 不支持代理，故手写）。
// 代理地址（依次）：X_PROXY_URL / HTTPS_PROXY / HTTP_PROXY，默认 http://127.0.0.1:7897；
// 设为 off/false/none 可关闭。无代理环境须显式 X_PROXY_URL=off，否则会白等连接超时拖慢响应。
// ---------------------------------------------------------------------------

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';

const DEFAULT_PROXY_URL = 'http://127.0.0.1:7897';

/**
 * 读环境变量，大小写都认。
 *
 * 这是个真实的跨平台坑：Windows 的 process.env 查找**不区分大小写**
 * （设 `http_proxy` 也能用 `process.env.HTTP_PROXY` 读到），Linux 上却是
 * 严格区分的两个变量。而 Linux 上的惯例（curl / wget / apt / git / docker
 * 全都如此）恰恰是**小写** `http_proxy` / `https_proxy`，大写反而不常见。
 * 只认大写就等于让 Linux 用户配好的代理完全失效，静默回落到默认端口。
 */
function envAnyCase(name: string): string | undefined {
  return (
    process.env[name]
    || process.env[name.toLowerCase()]
    || process.env[name.toUpperCase()]
    || undefined
  );
}

let cachedSystemProxy: string | null | undefined;

function readWindowsSystemProxy(): string | null {
  if (cachedSystemProxy !== undefined) return cachedSystemProxy;
  try {
    if (process.platform !== 'win32') {
      cachedSystemProxy = null;
      return null;
    }
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const query = (name: string): string => {
      try {
        return execFileSync('reg', ['query', key, '/v', name], {
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return '';
      }
    };
    const enableOut = query('ProxyEnable');
    if (!/ProxyEnable[\s\S]*?0x1\b/i.test(enableOut)) {
      cachedSystemProxy = null;
      return null;
    }
    const serverOut = query('ProxyServer');
    const match = /ProxyServer[\s\S]*?REG_SZ\s+(.+)/i.exec(serverOut);
    const raw = (match?.[1] || '').trim();
    if (!raw || /^(off|false|none|direct)$/i.test(raw)) {
      cachedSystemProxy = null;
      return null;
    }
    const picked = raw.includes(';')
      ? (/(?:^|;)\s*https=([^;]+)/i.exec(raw)?.[1] || /(?:^|;)\s*http=([^;]+)/i.exec(raw)?.[1] || '').trim()
      : raw;
    cachedSystemProxy = picked && !/^(off|false|none|direct)$/i.test(picked)
      ? (/^[a-z]+:\/\//i.test(picked) ? picked : `http://${picked}`)
      : null;
  } catch {
    cachedSystemProxy = null;
  }
  return cachedSystemProxy ?? null;
}

export function getProxyUrl(): string | null {
  const raw = (
    envAnyCase('X_PROXY_URL')
    || envAnyCase('HTTPS_PROXY')
    || envAnyCase('HTTP_PROXY')
    || envAnyCase('ALL_PROXY')
    || readWindowsSystemProxy()
    || DEFAULT_PROXY_URL
  ).trim();
  if (!raw || /^(off|false|none|direct)$/i.test(raw)) return null;
  return raw;
}

export function proxyConfigured(): boolean {
  return getProxyUrl() !== null;
}

function abortError(): Error {
  return Object.assign(new Error('代理请求已取消'), { name: 'AbortError' });
}

function connectTunnel(
  proxy: URL,
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: {
        Host: `${host}:${port}`,
        ...(proxy.username || proxy.password
          ? {
              'Proxy-Authorization': `Basic ${Buffer.from(
                `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
              ).toString('base64')}`,
            }
          : {}),
      },
      timeout: timeoutMs,
    });
    const onAbort = () => req.destroy(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    req.once('connect', (res, socket) => {
      cleanup();
      if (res.statusCode === 200) {
        if (signal?.aborted) {
          socket.destroy();
          reject(abortError());
          return;
        }
        resolve(socket as net.Socket);
      } else {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败（HTTP ${res.statusCode}）`));
      }
    });
    req.once('timeout', () => req.destroy(new Error('代理连接超时')));
    req.once('error', (e) => {
      cleanup();
      reject(signal?.aborted ? abortError() : e);
    });
    req.end();
  });
}

export type ProxyFetchInit = {
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  /** 取消 / 空闲超时：掐断 CONNECT 隧道、TLS 握手与响应体读取 */
  signal?: AbortSignal;
  /**
   * 逐跳校验跳转目标。不给就保持原样跟随——但用于「代理下载任意用户给的
   * 链接」时**必须**给，否则白名单只挡得住第一跳。
   */
  isAllowedRedirect?: (url: string) => boolean;
};

/**
 * 经代理对 https 目标发起请求，手动跟随重定向，返回 WHATWG Response。
 * 代理未配置/不可用/被拒时抛错，由调用方决定是否直连兜底。
 */
export async function proxyFetch(url: string, init: ProxyFetchInit = {}): Promise<Response> {
  const proxyRaw = getProxyUrl();
  if (!proxyRaw) throw new Error('未配置代理');
  const proxy = new URL(proxyRaw);

  let current = url;
  const maxRedirects = init.maxRedirects ?? 4;

  for (let hop = 0; ; hop++) {
    if (init.signal?.aborted) throw abortError();
    const target = new URL(current);
    if (target.protocol !== 'https:') throw new Error('代理请求仅支持 https 目标');
    const port = Number(target.port) || 443;
    const timeoutMs = init.timeoutMs ?? 15000;

    const socket = await connectTunnel(proxy, target.hostname, port, timeoutMs, init.signal);
    let tlsSocket: tls.TLSSocket | undefined;
    try {
      tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
        if (init.signal?.aborted) { reject(abortError()); return; }
        const t = tls.connect({
          socket,
          servername: target.hostname,
        });
        const onAbort = () => t.destroy(abortError());
        init.signal?.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => init.signal?.removeEventListener('abort', onAbort);
        t.once('secureConnect', () => { cleanup(); resolve(t); });
        t.once('error', (e) => { cleanup(); reject(init.signal?.aborted ? abortError() : e); });
      });

      const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        if (init.signal?.aborted) { reject(abortError()); return; }
        const timer = setTimeout(() => reject(new Error('代理请求超时')), timeoutMs);
        // 注意：agent:false 会让 Node 忽略 per-request createConnection（直连被墙域名），
        // 必须用自定义 Agent 实例并覆盖其 createConnection 才能复用已建立的隧道。
        const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
        agent.createConnection = () => tlsSocket!;
        const onAbort = () => {
          clearTimeout(timer);
          req.destroy(abortError());
          tlsSocket?.destroy();
        };
        const cleanup = () => {
          clearTimeout(timer);
          init.signal?.removeEventListener('abort', onAbort);
        };
        const req = https.request(
          target,
          {
            method: init.method ?? 'GET',
            headers: init.headers ?? {},
            agent,
          },
          (msg) => {
            cleanup();
            resolve(msg);
          },
        );
        init.signal?.addEventListener('abort', onAbort, { once: true });
        req.once('error', (e) => {
          cleanup();
          reject(init.signal?.aborted ? abortError() : e);
        });
        req.end();
      });

      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location && hop < maxRedirects) {
        res.destroy();
        const next = new URL(location, target).toString();
        // 白名单必须逐跳校验：只查第一跳等于没查（跳转目标可以是内网地址）
        if (init.isAllowedRedirect && !init.isAllowedRedirect(next)) {
          throw new Error(`跳转目标不在白名单：${new URL(next).hostname}`);
        }
        current = next;
        continue;
      }

      // 响应体阶段同样响应取消：掐断 IncomingMessage 与底层隧道，读包立即报错而非挂死
      if (init.signal) {
        const onAbort = () => {
          res.destroy(abortError());
          tlsSocket?.destroy();
          socket.destroy();
        };
        if (init.signal.aborted) onAbort();
        else {
          init.signal.addEventListener('abort', onAbort, { once: true });
          res.once('close', () => init.signal?.removeEventListener('abort', onAbort));
        }
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v == null) continue;
        // 逐跳头 / 长度头交给 Response 自己算
        if (['transfer-encoding', 'content-length', 'connection', 'keep-alive'].includes(k)) continue;
        headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      }
      const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
      return new Response(status === 204 ? null : body, { status, headers });
    } catch (e) {
      socket.destroy();
      tlsSocket?.destroy();
      throw init.signal?.aborted ? abortError() : e;
    }
  }
}

/** 允许走本机代理的 GitHub 官方域名（镜像/自定义源域名不在此列） */
const GITHUB_OFFICIAL_HOSTS = new Set([
  'raw.githubusercontent.com',
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
]);

export function isGithubOfficialUrl(url: string): boolean {
  try {
    return GITHUB_OFFICIAL_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 对 GitHub 官方地址优先走本机代理；代理不通时回退裸 fetch。
 * 调用方提供 signal 时，取消/空闲超时完全由该 signal 控制（不再叠加总时长超时），
 * 且 signal 已中止时绝不回退裸 fetch 重发请求。
 */
export async function fetchTextWithProxy(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  init: { method?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  if (proxyConfigured() && isGithubOfficialUrl(url)) {
    try {
      return await proxyFetch(url, {
        method: init.method,
        headers,
        timeoutMs,
        signal: init.signal,
      });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      // 代理不通（软件关闭 / 端口变动 / TUN 直连可用）时回退裸 fetch
    }
  }
  return fetch(url, {
    method: init.method ?? 'GET',
    headers,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
}

/** 经代理请求文本，非 2xx 抛错 */
export async function proxyFetchText(url: string, headers: Record<string, string> = {}, timeoutMs = 15000): Promise<string> {
  const res = await proxyFetch(url, { headers, timeoutMs });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** 经代理跟随重定向，返回最终 URL（t.co 短链解析用） */
export async function proxyFollowRedirect(url: string, maxHops = 5): Promise<string> {
  let current = url;
  for (let hop = 0; hop < maxHops; hop++) {
    const res = await proxyFetch(current, { maxRedirects: 0, timeoutMs: 15000 });
    const status = res.status;
    const location = res.headers.get('location');
    res.body?.cancel().catch(() => {});
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      current = new URL(location, current).toString();
      continue;
    }
    return current;
  }
  return current;
}
