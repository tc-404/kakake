import type { Request, Response, NextFunction } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AuthKeyUnavailableError, getSessionEpoch, getSessionSecret, matchesAuthKey } from './auth-key.js';
import {
  clientAddressOf,
  describeRemoteAddress,
  isLoopbackAddress,
  remoteAddressOf,
} from '../core/net-address.js';
import { IS_ANDROID } from '../core/runtime-env.js';
import { rootLogger } from '../core/logger.js';
import type { LoginBlockReason, LoginGuardVerdict } from './login-throttle.js';
import {
  describeBlockReason,
  globalBlockedMs,
  inspectLoginGuard,
  isBannedSource,
  pauseLoginResponse,
  recordLoginFailure,
  recordLoginSuccess,
  sourceBlockedMs,
} from './login-throttle.js';

export const SESSION_COOKIE = 'kakake_session';

/**
 * 桌面 exe 专用免登录票据。
 *
 * Electron 壳启动时生成一次随机 token，只通过环境变量告诉后端、通过专属请求头/会话 Cookie
 * 告诉内嵌 WebView。它不落盘、不进 URL，也不在系统浏览器里；因此「桌面窗口免登录」不会
 * 顺手把 127.0.0.1:8787、局域网或公网访问也变成免登录。
 */
export const DESKTOP_TOKEN_HEADER = 'x-kakake-desktop-token';
export const DESKTOP_TOKEN_COOKIE = 'kakake_desktop';

function desktopExpectedToken(): string {
  return (process.env.KAKAKE_DESKTOP_TOKEN || '').trim();
}

function desktopTokenFromRequest(req: Request): string {
  const raw = req.headers[DESKTOP_TOKEN_HEADER];
  if (typeof raw === 'string' && raw) return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  const cookie = req.headers.cookie || '';
  for (const part of cookie.split(';')) {
    const item = part.trim();
    if (item.startsWith(`${DESKTOP_TOKEN_COOKIE}=`)) return item.slice(DESKTOP_TOKEN_COOKIE.length + 1);
  }
  return '';
}

/** 只有「桌面壳进程 + 回环来源 + 当次随机票据」三者同时成立才免鉴权。 */
export function isDesktopTrustedRequest(req: Request): boolean {
  const expected = desktopExpectedToken();
  if (!expected) return false;
  if (!isLoopbackAddress(remoteAddressOf(req))) return false;
  const presented = desktopTokenFromRequest(req);
  if (!presented) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 无互动空闲超时：桌面 30 分钟失效。
 * Android 版（APK / Termux）：用户是本机独占使用，没有多人共机场景，
 * 超时踢登录只会打断使用（后台保活期间被踢要重新输密码），故关闭——
 * 用一个足够大的值等效「永不超时」。
 */
export const SESSION_IDLE_MS = IS_ANDROID ? 365 * 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
/** 绝对上限：桌面自登录起最多 3 小时；Android 版同样关闭 */
export const SESSION_ABSOLUTE_MS = IS_ANDROID ? 366 * 24 * 60 * 60 * 1000 : 3 * 60 * 60 * 1000;

/** @deprecated 兼容旧引用，等同空闲超时 */
export const SESSION_TTL_MS = SESSION_IDLE_MS;

type SessionRecord = {
  createdAt: number;
  lastActiveAt: number;
  keyTag: string;
};

const sessions = new Map<string, SessionRecord>();

function signSession(raw: string, secret: string): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

/**
 * 会话校验用的 keyTag。
 *
 * 以前这里每个请求都会 `getSessionSecret()` → 读一次 `data/auth-key.json`：
 * 一次瞬时读盘失败就能让每个请求都抛出 EPERM/EISDIR，同步中间件里会变成
 * 满屏 500，异步路径则会挂住不响应——就是「后台全局死」。
 * 现按 sessionSecret 的代号缓存，稳态下鉴权路径完全不再碰磁盘。
 */
let tagCache: { epoch: number; tag: string } | null = null;

function sessionKeyTag(secret?: string): string {
  if (secret !== undefined) return signSession('session', secret);
  const epoch = getSessionEpoch();
  if (!tagCache || tagCache.epoch !== epoch) {
    tagCache = { epoch, tag: signSession('session', getSessionSecret()) };
  }
  return tagCache.tag;
}

/* ───────────── 一次性快捷登录票据 ─────────────
 * 快捷登录不再把长期密钥拼进 URL（会落浏览器历史/聊天记录且永不过期），
 * 改为「创建即倒计时、用一次即焚」的短时票据。启动横幅与控制台接口各用各的。 */
const loginTickets = new Map<string, number>();
const LOGIN_TICKET_MAX = 64;

export function createLoginTicket(ttlMs = 5 * 60_000): string {
  const now = Date.now();
  for (const [t, exp] of loginTickets) {
    if (exp <= now) loginTickets.delete(t);
  }
  while (loginTickets.size >= LOGIN_TICKET_MAX) {
    const oldest = [...loginTickets.entries()].sort((a, b) => a[1] - b[1])[0]?.[0];
    if (!oldest) break;
    loginTickets.delete(oldest);
  }
  const ticket = randomBytes(32).toString('hex');
  loginTickets.set(ticket, now + ttlMs);
  return ticket;
}

function consumeLoginTicket(ticket: string): boolean {
  const exp = loginTickets.get(ticket);
  if (exp === undefined || exp <= Date.now()) return false;
  loginTickets.delete(ticket);
  return true;
}

function pruneExpiredSessions(now = Date.now()): void {
  for (const [id, rec] of sessions) {
    if (
      now - rec.createdAt >= SESSION_ABSOLUTE_MS
      || now - rec.lastActiveAt >= SESSION_IDLE_MS
    ) {
      sessions.delete(id);
    }
  }
}

export function createSession(): string {
  pruneExpiredSessions();
  const now = Date.now();
  const secret = getSessionSecret();
  const raw = randomBytes(24).toString('hex');
  const session = signSession(raw, secret);
  sessions.set(session, {
    createdAt: now,
    lastActiveAt: now,
    keyTag: sessionKeyTag(secret),
  });
  return session;
}

export function destroySession(session: string): void {
  sessions.delete(session);
}

export function clearAllSessions(): void {
  sessions.clear();
}

export function readSessionId(req: Request): string | undefined {
  const fromCookie = (req as Request & { cookies?: Record<string, string> }).cookies?.[SESSION_COOKIE];
  if (typeof fromCookie === 'string' && fromCookie) return fromCookie;

  const header = req.headers.cookie;
  if (!header) return undefined;
  const part = header
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${SESSION_COOKIE}=`));
  return part?.slice(SESSION_COOKIE.length + 1);
}

export function getSessionRecord(sessionId: string | undefined): SessionRecord | undefined {
  if (!sessionId) return undefined;
  pruneExpiredSessions();
  return sessions.get(sessionId);
}

export function isValidSession(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  pruneExpiredSessions();
  const rec = sessions.get(sessionId);
  if (!rec) return false;
  const now = Date.now();
  if (now - rec.createdAt >= SESSION_ABSOLUTE_MS) {
    sessions.delete(sessionId);
    return false;
  }
  if (now - rec.lastActiveAt >= SESSION_IDLE_MS) {
    sessions.delete(sessionId);
    return false;
  }
  if (rec.keyTag !== sessionKeyTag()) {
    sessions.delete(sessionId);
    return false;
  }
  return true;
}

/** 互动续期：重置空闲计时（不超过绝对上限） */
export function touchSession(sessionId: string | undefined): boolean {
  if (!sessionId || !isValidSession(sessionId)) return false;
  const rec = sessions.get(sessionId);
  if (!rec) return false;
  rec.lastActiveAt = Date.now();
  return true;
}

/** 请求是否经 TLS 到达：反代在 X-Forwarded-Proto 标记 https，或连接本身加密 */
export function isBehindTls(req: Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]!.trim().toLowerCase() === 'https') return true;
  return Boolean((req.socket as unknown as { encrypted?: boolean }).encrypted);
}

export function sessionCookieValue(session: string, createdAt?: number, req?: Request): string {
  const started = createdAt ?? getSessionRecord(session)?.createdAt ?? Date.now();
  const remainMs = Math.max(0, SESSION_ABSOLUTE_MS - (Date.now() - started));
  const maxAge = Math.max(1, Math.floor(remainMs / 1000));
  // 纯 HTTP 直连不加 Secure（否则登录不上）；反代 TLS 终结时补上，防会话 cookie 明文外泄
  const secure = req && isBehindTls(req) ? '; Secure' : '';
  return `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=${maxAge}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export function isRequestAuthed(req: Request): boolean {
  // 桌面 exe 仅放行带当次票据的内嵌 WebView 请求；其它浏览器/局域网/公网请求照样走会话。
  if (isDesktopTrustedRequest(req)) return true;
  // Android 版是本机独占形态：连 127.0.0.1:8787 用别的浏览器打开也不走登录。
  if (process.platform === 'android') return true;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.trim()) {
    const presented = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
    if (matchesAuthKey(presented)) return true;
  }

  return isValidSession(readSessionId(req));
}

/** 请求是否自带登录密钥（用于把失败尝试计入限速，会话过期的 401 不算） */
function presentsAuthKey(req: Request): boolean {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && auth.trim() !== '';
}

/** 取请求自带的密钥原文：仅用于失败时取指纹（HMAC，不落明文），不用于比对 */
function presentedAuthKey(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.trim()) return undefined;
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
}

function extractQueryKey(req: Request): string {
  const q = req.query?.key;
  if (typeof q === 'string') return q;
  if (Array.isArray(q) && typeof q[0] === 'string') return q[0];
  return '';
}

function extractQueryTicket(req: Request): string {
  const q = req.query?.ticket;
  if (typeof q === 'string') return q;
  if (Array.isArray(q) && typeof q[0] === 'string') return q[0];
  return '';
}

function stripAuthParamsFromUrl(req: Request): string {
  const path = req.path || '/';
  const rawQuery = (req.url || '').includes('?') ? (req.url || '').slice((req.url || '').indexOf('?') + 1) : '';
  if (!rawQuery) return path;
  const params = new URLSearchParams(rawQuery);
  params.delete('key');
  params.delete('ticket');
  const rest = params.toString();
  return rest ? `${path}?${rest}` : path;
}

/**
 * 免鉴权路径白名单。
 *
 * 新增条目前先想清楚：这里的路径对**公网任何人**都开放，因为框架要支持远程
 * 访问后台，监听地址通常是 0.0.0.0。任何会吐出运行数据的接口都不该加进来
 * （例如 /api/events 是全量运行日志流，必须保持在白名单之外）。
 *
 * 另有 PUBLIC_EXACT_PATHS 放登录页必须读取的只读端点（版本 / 测试功能开关），
 * 精确匹配，不能把同前缀的写操作或未来子路径一起放行。
 *
 * v0.6.5 起 `/api/status` **已移出白名单**：它回传全部连接的 host / port /
 * mode / listenUrl / hasAccessToken 与插件清单，匿名可读既是信息泄露，也是
 * 攻击者判断「这条连接有没有配 Access Token」的侦察手段——而那个布尔值恰好
 * 是 OneBot 无 token 入口的触发前提。控制台仪表盘改走带会话的请求即可
 * （见 web/pages/DashboardPage.tsx）。
 */
const PUBLIC_PREFIXES = [
  '/login',
  '/announcement',
  '/setup-password',
  '/announcement-fallback.md',
  '/assets/',
  '/favicon.ico',
  '/plugin/',
  '/onebot/',
  '/gfbot/',
  '/gf_bot/',
  '/api/auth/state',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/touch',
  '/api/announcement',
  '/api/agreement/state',
  '/api/Plugin/DefaultIcon',
  // 登录页要套用同一套自定义外观，故只读的外观参数与背景图字节对未登录者开放；
  // 该前缀下只有 GET，改参数 / 传图 / 删图仍在 /api/appearance 下且需要会话。
  '/api/appearance/public',
  // 语言是实例级设置，登录页也要按它显示，故只读端点对未登录开放；
  // 改语言走 /api/language（PUT），不在白名单内、仍需会话。
  '/api/language/public',
  // 本机 / 内网专用接口：加进白名单只是为了让本机脚本不必先登录，公网来源
  // 会在控制器里按来源 IP 被 403 拒绝。新增这类路径时，控制器**必须**自带
  // 来源校验（参考 admin/local-api.controller.ts），否则等于对公网开放。
  '/api/local/connections',
  // 外放 API：免登录只读概览。默认关闭，是否放行由控制器读「外放 API 开关」决定，
  // 开启后刻意对任意来源公开（含同局域网），不做来源校验。
  '/api/public',
  // 接口代理外放：加进白名单只是为了绕过会话中间件，**真正的鉴权在控制器里**——
  // 校验控制台 Bearer 密钥 + 按来源限流 + 读 proxyApiEnabled 开关。
  // 与 /api/public 不同，这里不是「免登录」，是「换一种登录方式」，
  // 所以控制器里三道校验一道都不能少（见 admin/proxy-api.controller.ts 头部注释）。
  '/api/v1/',
];

/** 被动轮询不重置空闲计时（不算「互动」） */
const PASSIVE_NO_TOUCH_PREFIXES = [
  '/api/system/metrics',
  '/api/events',
  '/api/status',
  '/api/auth/state',
];

/**
 * 只放行精确路径的只读端点。与 PUBLIC_PREFIXES 分开，避免以后同前缀新增子路径
 * 时被自动放行。/api/test-feature 的 PUT 仍由控制器里的 isRequestAuthed 兜底。
 */
const PUBLIC_EXACT_PATHS = [
  '/api/version',
  '/api/test-feature',
];

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_EXACT_PATHS.includes(pathname)
    || PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(p));
}

function shouldAutoTouch(pathname: string): boolean {
  if (pathname === '/api/auth/touch') return false;
  if (PASSIVE_NO_TOUCH_PREFIXES.some((p) => pathname === p || pathname.startsWith(p))) {
    return false;
  }
  return pathname.startsWith('/api/');
}

/**
 * 触发限速后的统一拒绝响应。
 *
 * 401 分支会带 `Retry-After`：前端据此区分「限流」与「会话失效」。
 * 少了这个头，限流会被当成掉登录——前端会主动 POST /api/auth/logout 把还能
 * 用的会话自己销毁，然后又被限流挡在登录入口外，形成「怎么弄都进不去」的死局。
 */
function denyThrottled(req: Request, res: Response, remainingMs: number, reason: LoginBlockReason | null): void {
  const pathname = req.path || '';
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil(remainingMs / 1000))));
  if (reason === 'global') {
    if (pathname === '/api/auth/login') {
      res.status(401).json({ ok: false, message: '登录密钥错误' });
      return;
    }
    if (pathname.startsWith('/api/')) {
      res.status(401).json({ code: -1, message: 'Unauthorized' });
      return;
    }
    res.redirect('/login');
    return;
  }
  const message = describeBlockReason(reason, remainingMs);
  res.status(429);
  if (pathname.startsWith('/api/')) {
    res.json({ ok: false, code: -1, message });
    return;
  }
  res.type('text').send(message);
}

const BAN_LOG_INTERVAL_MS = 60_000;
const banLoggedAt = new Map<string, number>();

function logBanOnce(from: string): void {
  const now = Date.now();
  const last = banLoggedAt.get(from) ?? 0;
  if (now - last < BAN_LOG_INTERVAL_MS) return;
  if (banLoggedAt.size >= 512 && !banLoggedAt.has(from)) {
    const oldest = banLoggedAt.keys().next().value;
    if (oldest !== undefined) banLoggedAt.delete(oldest);
  }
  banLoggedAt.set(from, now);
  const ms = Math.max(sourceBlockedMs(from), globalBlockedMs());
  rootLogger.warn(
    `[鉴权] 已拦截来源 ${describeRemoteAddress(from)}：临时封禁剩余约 ${Math.ceil(ms / 60_000)} 分钟`,
  );
}

function denyBanned(req: Request, res: Response): void {
  const pathname = req.path || '';
  res.setHeader('Retry-After', '60');
  if (pathname === '/api/auth/login') {
    res.status(401).json({ ok: false, message: '登录密钥错误' });
    return;
  }
  if (pathname.startsWith('/api/')) {
    res.status(401).json({ code: -1, message: 'Unauthorized' });
    return;
  }
  res.status(404).type('text').send('Not Found');
}

const BAN_EXEMPT_PREFIXES = ['/onebot/', '/gfbot/', '/gf_bot/'];

export function banGate() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const pathname = req.path || '';
    if (BAN_EXEMPT_PREFIXES.some((p) => pathname.startsWith(p))) {
      next();
      return;
    }
    if (isDesktopTrustedRequest(req)) {
      next();
      return;
    }
    // Android 版是本机独占：Node 直接跑在 App 进程里、页面由内置 WebView 从 127.0.0.1 加载，
    // 不存在"外部来源爆破登录"的场景（authMiddleware 本身也整体旁路）。这里若仍按来源封禁，
    // 一旦限速状态被触发（例如旧版本遗留配置、插件请求打错密钥、同机其它程序请求），
    // 非 API 页面就会被 denyBanned 返回 404 纯文本 "Not Found" —— WebView 全白屏一行字，
    // 且重启/清缓存/重装都未必能恢复。与 authMiddleware 保持一致：Android 直接放行。
    if (process.platform === 'android') {
      next();
      return;
    }
    const from = clientAddressOf(req);
    if (isBannedSource(from, req.headers)) {
      logBanOnce(from);
      denyBanned(req, res);
      return;
    }
    next();
  };
}

/**
 * 登录入口鉴权。
 *
 * 返回的中间件是 async 的：登录失败时会按失败次数「慢一点再回」，这条延迟
 * 对真人无感，但能把爆破脚本的成本抬一个量级（配合 login-throttle 的四层
 * 计数，换 IP 撞库也会被全局层与密钥指纹层拦下）。
 *
 * 外面包一层兜底：鉴权是**每个请求的必经之路**，它一旦抛出，同步路径会变成
 * 满屏 500「Internal Server Error」，异步路径（Express 4 不接 async 拒绝）会
 * 变成永不响应的挂起请求——两种都是「整站看起来死了」。这里统一降级成
 * 503 + 明确文案，让故障可见、可恢复，而不是伪装成服务崩了。
 */
export function authMiddleware() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await runAuthMiddleware(req, res, next);
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof AuthKeyUnavailableError) {
        rootLogger.error(`[鉴权] 登录凭据不可用，已拒绝本次请求（${err.reason}）`);
        res.status(503).json({
          ok: false,
          code: -1,
          message: '登录凭据文件 data/auth-key.json 不可读，已拒绝请求以免密码被重置；请修复该文件后重启（切勿删除）',
        });
        return;
      }
      rootLogger.error('[鉴权] 鉴权流程异常，已拒绝本次请求:', err);
      res.status(503).json({ ok: false, code: -1, message: '鉴权服务暂时不可用，请稍后重试' });
    }
  };
}

async function runAuthMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  // 桌面 exe 的内嵌窗口带一次性票据，直接放行；其它来源一律保持原鉴权链。
  if (isDesktopTrustedRequest(req)) {
    next();
    return;
  }
  // Android 版本机服务不做登录门禁；无论从 App 内 WebView 还是外部浏览器访问都一样。
  if (process.platform === 'android') {
    next();
    return;
  }
  const clientIp = clientAddressOf(req);

  // 一次性快捷登录票据：有效即建会话，无效按普通未登录请求继续走
  const queryTicket = extractQueryTicket(req);
  if (queryTicket && consumeLoginTicket(queryTicket)) {
    recordLoginSuccess(clientIp, '快捷登录票据');
    const session = createSession();
    const rec = getSessionRecord(session);
    res.setHeader('Set-Cookie', sessionCookieValue(session, rec?.createdAt, req));
    let dest = stripAuthParamsFromUrl(req);
    if (dest === '/login' || dest.startsWith('/login?')) dest = '/';
    res.redirect(dest);
    return;
  }

  const queryKey = extractQueryKey(req);
  if (queryKey) {
    const verdict = inspectLoginGuard(clientIp, queryKey);
    if (verdict.blockedMs > 0) {
      denyThrottled(req, res, verdict.blockedMs, verdict.reason);
      return;
    }
    if (matchesAuthKey(queryKey)) {
      recordLoginSuccess(clientIp, '快捷登录链接');
      const session = createSession();
      const rec = getSessionRecord(session);
      res.setHeader('Set-Cookie', sessionCookieValue(session, rec?.createdAt, req));
      let dest = stripAuthParamsFromUrl(req);
      if (dest === '/login' || dest.startsWith('/login?')) dest = '/';
      res.redirect(dest);
      return;
    }
    recordLoginFailure(clientIp, '快捷登录链接', queryKey);
    if (verdict.delayMs > 0) await pauseLoginResponse(verdict.delayMs);
    res.redirect('/login');
    return;
  }

  if (isPublicPath(req.path)) {
    next();
    return;
  }

  // 自带密钥的请求同样受限速约束，否则可以绕开登录接口直接爆破 Authorization
  const withKey = presentsAuthKey(req);
  let verdict: LoginGuardVerdict | null = null;
  if (withKey) {
    const presented = presentedAuthKey(req) ?? '';
    verdict = inspectLoginGuard(clientIp, presented);
    if (verdict.blockedMs > 0) {
      denyThrottled(req, res, verdict.blockedMs, verdict.reason);
      return;
    }
  }

  if (isRequestAuthed(req)) {
    if (shouldAutoTouch(req.path || '')) {
      const sid = readSessionId(req);
      if (touchSession(sid)) {
        const rec = getSessionRecord(sid);
        if (sid && rec) {
          res.setHeader('Set-Cookie', sessionCookieValue(sid, rec.createdAt, req));
        }
      }
    }
    next();
    return;
  }

  if (withKey) {
    const presented = presentedAuthKey(req) ?? '';
    recordLoginFailure(clientIp, 'Authorization 密钥', presented);
    if (verdict && verdict.delayMs > 0) await pauseLoginResponse(verdict.delayMs);
  }

  if (req.path.startsWith('/api/')) {
    res.status(401).json({ code: -1, message: 'Unauthorized' });
    return;
  }

  res.redirect('/login');
}
