import { isIP } from 'node:net';

/**
 * 远端地址归一化与来源判定。框架常绑 0.0.0.0，故「绑定地址」不可信，只能按
 * 单个请求的来源地址决定是否放行；此处统一口径，避免各处正则不一致。
 */

/**
 * 把各种形态的远端地址收敛成裸 IP：
 * - `::ffff:127.0.0.1`（IPv4-mapped IPv6）→ `127.0.0.1`
 * - `[::1]:52618` → `::1`
 * - `192.168.1.5:52618` → `192.168.1.5`
 * - `fe80::1%eth0` → `fe80::1`
 */
export function normalizeIpAddress(raw: string | undefined | null): string {
  if (!raw) return '';
  let ip = String(raw).trim();
  if (!ip) return '';

  // [IPv6]:port
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end > 0) ip = ip.slice(1, end);
  }

  // IPv4-mapped IPv6
  const mapped = /^::ffff:((?:\d{1,3}\.){3}\d{1,3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;

  // IPv4:port（IPv6 含多个冒号，不能按冒号切）
  if (ip.includes('.') && ip.includes(':')) {
    ip = ip.slice(0, ip.indexOf(':'));
  }

  // IPv6 zone id：fe80::1%eth0
  const zone = ip.indexOf('%');
  if (zone > 0) ip = ip.slice(0, zone);

  return ip.toLowerCase();
}

/** 回环地址：127.0.0.0/8 与 ::1 */
export function isLoopbackAddress(raw: string | undefined | null): boolean {
  const ip = normalizeIpAddress(raw);
  if (!ip) return false;
  if (ip === '::1' || ip === 'localhost') return true;
  return /^127\./.test(ip);
}

/**
 * 本机或内网来源：回环 + IPv4 私网/链路本地 + IPv6 ULA/链路本地。
 *
 * 协议端（NapCat / Lagrange 等）通常与框架同机、同局域网或同 Docker 网段
 * （172.17.x.x 属于私网），所以这个范围足够覆盖正常部署，同时挡掉公网来源。
 */
export function isTrustedLocalAddress(raw: string | undefined | null): boolean {
  const ip = normalizeIpAddress(raw);
  if (!ip) return false;
  if (isLoopbackAddress(ip)) return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 10) return true;                       // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true;          // 192.168.0.0/16
    if (a === 169 && b === 254) return true;          // 169.254.0.0/16 链路本地
    return false;
  }

  if (/^f[cd]/.test(ip)) return true;   // fc00::/7 唯一本地地址
  if (/^fe[89ab]/.test(ip)) return true; // fe80::/10 链路本地
  return false;
}

/** Express Request 与原生 IncomingMessage 都能取到来源地址 */
export interface RemoteAddressSource {
  ip?: string | undefined;
  socket?: { remoteAddress?: string | undefined | null } | null | undefined;
  headers?: Record<string, unknown> | undefined | null;
}

/**
 * 取请求的来源 IP。
 *
 * 注意：这里只认 TCP 连接的对端地址，**不读 X-Forwarded-For**——该头可被
 * 客户端任意伪造。本函数用于本机/内网信任边界判断，必须保持只信对端地址。
 * 登录限速、日志等需要真实客户端 IP 的地方使用 clientAddressOf()。
 */
export function remoteAddressOf(req: RemoteAddressSource): string {
  const direct = typeof req.ip === 'string' ? req.ip : '';
  return normalizeIpAddress(direct || req.socket?.remoteAddress || '');
}

/* ------------------------------------------------------------------ *
 * 可信反向代理与真实客户端 IP
 * ------------------------------------------------------------------ */

export interface TrustedProxyRange {
  family: 4 | 6;
  /** 已按前缀清零的网络地址 */
  network: bigint;
  prefix: number;
  /** 配置项原文，用于日志/排查 */
  text: string;
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

function ipv6ToBigInt(ip: string): bigint | null {
  let text = ip.toLowerCase();
  if (!text.includes(':')) return null;
  // 内嵌 IPv4 尾部（::ffff:1.2.3.4 已在 normalizeIpAddress 中归一化，这里兼容其它写法）
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToBigInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >> 16n) & 0xffffn).toString(16);
    const lo = (v4 & 0xffffn).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array<string>(fill).fill('0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out = (out << 16n) | BigInt(parseInt(group, 16));
  }
  return out;
}

function parseIpValue(ip: string): { family: 4 | 6; value: bigint } | null {
  const norm = normalizeIpAddress(ip);
  if (!norm) return null;
  const kind = isIP(norm);
  if (kind === 4) {
    const value = ipv4ToBigInt(norm);
    return value === null ? null : { family: 4, value };
  }
  if (kind === 6) {
    const value = ipv6ToBigInt(norm);
    return value === null ? null : { family: 6, value };
  }
  return null;
}

/**
 * 解析 KAKAKE_TRUSTED_PROXIES：逗号/空白分隔的 IP 或 CIDR 列表。
 * 例：`127.0.0.1,::1`、`172.17.0.0/16`。非法项会跳过。
 */
export function parseTrustedProxyRanges(raw: string | undefined | null): TrustedProxyRange[] {
  const ranges: TrustedProxyRange[] = [];
  if (!raw) return ranges;
  for (const token of String(raw).split(/[,\s]+/)) {
    const item = token.trim();
    if (!item) continue;
    const slash = item.indexOf('/');
    const ipPart = slash >= 0 ? item.slice(0, slash) : item;
    const prefixPart = slash >= 0 ? item.slice(slash + 1) : '';
    const parsed = parseIpValue(ipPart);
    if (!parsed) continue;
    const maxBits = parsed.family === 4 ? 32 : 128;
    let prefix = maxBits;
    if (slash >= 0) {
      if (!/^\d{1,3}$/.test(prefixPart)) continue;
      prefix = Number(prefixPart);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) continue;
    }
    const bits = BigInt(maxBits);
    const p = BigInt(prefix);
    const mask = prefix === 0 ? 0n : (((1n << p) - 1n) << (bits - p));
    ranges.push({
      family: parsed.family,
      network: parsed.value & mask,
      prefix,
      text: item,
    });
  }
  return ranges;
}

let trustedProxyRawCache: string | null = null;
let trustedProxyRangesCache: TrustedProxyRange[] = [];

export function trustedProxyRangesFromEnv(): TrustedProxyRange[] {
  const raw = (process.env.KAKAKE_TRUSTED_PROXIES || '').trim();
  if (raw !== trustedProxyRawCache) {
    trustedProxyRawCache = raw;
    trustedProxyRangesCache = parseTrustedProxyRanges(raw);
  }
  return trustedProxyRangesCache;
}

export function isTrustedProxyAddress(
  ip: string,
  ranges?: TrustedProxyRange[],
): boolean {
  const list = ranges ?? trustedProxyRangesFromEnv();
  if (list.length === 0) return false;
  const parsed = parseIpValue(ip);
  if (!parsed) return false;
  for (const range of list) {
    if (range.family !== parsed.family) continue;
    const maxBits = range.family === 4 ? 32 : 128;
    const shift = BigInt(maxBits - range.prefix);
    if ((parsed.value >> shift) === (range.network >> shift)) return true;
  }
  return false;
}

function headerText(headers: Record<string, unknown> | undefined | null, name: string): string {
  if (!headers) return '';
  const v = headers[name];
  if (Array.isArray(v)) return v.map((x) => String(x ?? '')).join(',');
  return typeof v === 'string' ? v : '';
}

/**
 * 取客户端真实 IP：仅当 TCP 直连对端在 KAKAKE_TRUSTED_PROXIES 列表内时，
 * 才信任 X-Forwarded-For（从右往左跳过可信代理）或 X-Real-IP。
 * 直连对端未配置为可信代理时，代理头全部忽略，返回 TCP 对端地址。
 *
 * 用途：登录限速、审计日志、按来源限流等。
 * 注意：本机/内网信任边界判断（tokenless 放行、/api/local、桌面信任）继续用
 * remoteAddressOf()，避免伪造代理头绕过本机限制。
 */
export function clientAddressOf(
  req: RemoteAddressSource,
  ranges?: TrustedProxyRange[],
): string {
  const direct = remoteAddressOf(req);
  const trusted = ranges ?? trustedProxyRangesFromEnv();
  if (!direct || trusted.length === 0 || !isTrustedProxyAddress(direct, trusted)) {
    return direct;
  }
  const headers = req.headers;
  if (!headers) return direct;

  const xff = headerText(headers, 'x-forwarded-for');
  if (xff.trim()) {
    const entries = xff
      .split(',')
      .map((part) => normalizeIpAddress(part))
      .filter((part) => part.length > 0);
    let leftmostTrusted = '';
    let malformed = false;
    for (let i = entries.length - 1; i >= 0; i--) {
      const candidate = entries[i]!;
      if (isIP(candidate) === 0) {
        malformed = true;
        break;
      }
      if (isTrustedProxyAddress(candidate, trusted)) {
        leftmostTrusted = candidate;
        continue;
      }
      return candidate;
    }
    if (!malformed && leftmostTrusted) return leftmostTrusted;
  }

  const realIp = normalizeIpAddress(headerText(headers, 'x-real-ip'));
  if (realIp && isIP(realIp) !== 0) return realIp;
  return direct;
}

/**
 * 反向代理痕迹探测：返回请求里出现的代理专属头名列表（空数组 = 直连）。
 *
 * 为什么需要它：`remoteAddressOf` 刻意不读 X-Forwarded-For（可伪造），于是
 * 「无 Access Token 时只信本机/内网」这条策略在反代环境下会静默失效——
 * 反代后的请求 TCP 对端必然是代理本机（127.0.0.1），`isTrustedLocalAddress`
 * 一律放行，等于把入口开放给反代背后的所有人。
 *
 * 这里的判据是**头是否存在**，不是头的内容：直连的 NapCat / QQ 官方 / KOOK
 * 都不会发这些头，只有代理会加。所以「头存在」本身就是「前方有代理」的可靠
 * 信号，与头内容是否被伪造无关。
 *
 * 注意 `X-Real-IP` 与 `X-Forwarded-Server` 也纳入：前者常被 nginx 默认加上，
 * 后者是代理链标识，二者同样只在有代理时出现。
 */
const PROXY_HEADER_NAMES = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-server',
  'x-real-ip',
  'forwarded',
] as const;

export function proxyHeadersPresent(
  headers: Record<string, unknown> | undefined | null,
): string[] {
  if (!headers) return [];
  const present: string[] = [];
  for (const name of PROXY_HEADER_NAMES) {
    const v = headers[name];
    // 空串 / 空数组都视为未出现：代理偶尔会带一个空的 X-Forwarded-For
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    present.push(name);
  }
  return present;
}

/** 日志展示用：空地址给个占位，避免出现 "来源 " 这种断句 */
export function describeRemoteAddress(raw: string | undefined | null): string {
  return normalizeIpAddress(raw) || '未知来源';
}

/**
 * 「没配 Access Token」时的来源放行判定——**四个入口共用同一套逻辑**：
 * OneBot HTTP 上报、OneBot HTTP SSE 取流、OneBot 反向 WS、`/api/local`。
 *
 * 判定顺序（先严后宽）：
 *   1. 有反向代理痕迹 → **一律拒绝**。此时 TCP 对端必然是代理本机，
 *      「只信内网」已经失效，唯一安全的做法是要求 Access Token。
 *      这不是误杀：直连的协议端不会带代理头，带头就只有代理一种解释。
 *   2. 来源是本机/内网 → 放行（传统部署形态）。
 *   3. 其它 → 拒绝。
 *
 * 之所以把这条从各调用点收上来：此前四处各自判断，其中三处漏了代理检测，
 * 而漏掉的那三处正是「反代 + 无 token = 全网可写」的入口。
 */
export function tokenlessSourceVerdict(
  headers: Record<string, unknown> | undefined | null,
  from: string,
): { ok: true } | { ok: false; reason: string } {
  const proxyHeaders = proxyHeadersPresent(headers);
  if (proxyHeaders.length > 0) {
    return {
      ok: false,
      reason: `检测到反向代理头（${proxyHeaders.join('、')}）：请求来源已不可信，`
        + '远程访问必须为该连接配置 Access Token（或不要把反代暴露到公网）',
    };
  }
  if (isTrustedLocalAddress(from)) return { ok: true };
  return {
    ok: false,
    reason: `未配置 Access Token，仅接受本机 / 内网来源（当前来源 ${describeRemoteAddress(from)}）`,
  };
}
