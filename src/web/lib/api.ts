import type { AnnouncementSource } from './announcement';
import type {
  ConnectionMode,
  ConnectionStatus,
  ConnectionType,
  KakakeConfig,
  LogEntry,
  LogFileInfo,
  PluginItem,
  ExtensionPage,
  ConfigSchemaItem,
  StoreResource,
  StoreComment,
  MediaParseResult,
  OpenPlatformState,
  OpenPlatformProfile,
  OpenPlatformInsight,
  OpenPlatformChannel,
  OpenPlatformMediaList,
  OpenPlatformMediaUploadResult,
  MenuItem,
  PanelItem,
  PanelRecord,
  PanelScope,
  QqDocsWatchState,
  QqDocsWatchJob,
  SponsorItem,
} from './types';
import type {
  AppearanceSettings,
  AppearanceState,
  AppearanceResetSection,
  BackgroundFit,
  BackgroundOrientation,
  BackgroundPreset,
} from './appearance';
import type {
  SimulateAccount,
  SimulateEventInput,
  SimulateSendInput,
  SimulateTranscript,
} from './simulate-types';
import type { NavLayout } from './nav-layout';
import { DEFAULT_API_TIMEOUT_MS } from './types';
import { androidDownloadMedia, androidSaveBlob } from './android-download';
import { getSelectedMirror } from './update-mirror';

const TOKEN_KEY = 'token';

export function getStoredToken(): string {
  if (typeof window === 'undefined') return '';
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setStoredToken(token: string): void {
  if (typeof window === 'undefined') return;
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** 更新中心里用户选定的镜像 id（与设置页卡片、资源界面共用同一份状态） */
function selectedMirrorId(): string {
  return getSelectedMirror();
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function authHeaders(extra?: HeadersInit): HeadersInit {
  const h: Record<string, string> = { ...(extra as Record<string, string>) };
  const t = getStoredToken();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}

let apiTimeoutMs = DEFAULT_API_TIMEOUT_MS;

export function setApiTimeoutMs(ms: unknown): void {
  const n = Number(ms);
  apiTimeoutMs = Number.isFinite(n) && n > 0
    ? Math.min(600_000, Math.max(5_000, Math.floor(n)))
    : DEFAULT_API_TIMEOUT_MS;
}

export function getApiTimeoutMs(): number {
  return apiTimeoutMs;
}

/**
 * 给 fetch 用的超时信号。老浏览器内核（如部分安卓自带浏览器 / WebView / QQ·UC 内核）
 * 没有 AbortSignal.timeout，登录页直接调它会抛
 * 「TypeError: AbortSignal.timeout is not a function」，请求根本发不出去。
 * 这里统一降级到 AbortController + setTimeout，行为与原生一致。
 */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

export const UPLOAD_TIMEOUT_MS = 30 * 60_000;

/**
 * 收到 401 时的全局回调（跳登录），由 AuthGuard 注册——api 层不依赖 router。
 * 登录 / 设密端点自身的 401 是凭据错误，交调用方提示，不触发全局跳转。
 */
let unauthorizedHandler: (() => void) | null = null;
let unauthorizedHandledAt = 0;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

/**
 * 会话失效后的统一收敛：进程重启会清空内存会话，旧 Cookie 会让并发请求同时 401。
 * 这里只跳一次登录，并主动清掉 HttpOnly Cookie，避免刷新后继续用旧 Cookie 再炸一轮。
 */
function handleUnauthorized(): void {
  const now = Date.now();
  if (now - unauthorizedHandledAt < 1500) return;
  unauthorizedHandledAt = now;
  setStoredToken('');
  if (!ANDROID_NO_LOGIN) {
    void fetch('/api/auth/logout', { method: 'POST', credentials: 'include', cache: 'no-store' })
      .catch(() => {});
  }
  if (unauthorizedHandler) unauthorizedHandler();
  else if (typeof window !== 'undefined' && !ANDROID_NO_LOGIN && !location.pathname.startsWith('/login')) {
    location.replace('/login');
  }
}

const ANDROID_NO_LOGIN = import.meta.env.VITE_KAKAKE_ANDROID_NO_LOGIN === true;
const AUTH_EXEMPT_PATHS = ANDROID_NO_LOGIN
  ? []
  : ['/api/auth/login', '/api/auth/setup-password'];

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    credentials: 'include',
    headers: {
      ...authHeaders(),
      ...(init?.headers as Record<string, string>),
    },
    signal: init?.signal ?? timeoutSignal(apiTimeoutMs),
  });
  /**
   * 带 Retry-After 的 401 是**限流/封禁**，不是会话失效。
   * 两者都不带时无法区分，但一旦混为一谈，前端会主动 POST /api/auth/logout
   * 把还能用的会话销毁，然后被限流挡在登录入口外——「怎么弄都进不去」。
   */
  const throttled = res.status === 401 && Number(res.headers.get('retry-after') || 0) > 0;
  const unauthenticated = res.status === 401 && !throttled && !AUTH_EXEMPT_PATHS.some((p) => url.includes(p));
  if (unauthenticated) handleUnauthorized();
  if (!res.ok) {
    let msg = unauthenticated
      ? '登录状态已失效，正在跳转登录页'
      : throttled
        ? '登录防护已临时限流，请稍后再试（不要反复重试）'
        : res.statusText;
    try {
      const j = await res.json();
      if (!unauthenticated) msg = j.message || j.error || msg;
    } catch { /* ignore */ }
    throw new ApiError(msg || `HTTP ${res.status}`, res.status);
  }
  return res.json() as Promise<T>;
}

/** blob 下载公共路径：拉取 → 取 Content-Disposition 文件名 → 触发浏览器保存 */
async function downloadBlob(res: Response, fallbackName: string): Promise<void> {
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = (await res.json()) as { message?: string };
      msg = j.message || msg;
    } catch { /* ignore */ }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const dispo = res.headers.get('Content-Disposition') || '';
  const match = dispo.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  const filename = match?.[1] || fallbackName;
  if (androidSaveBlob(blob, filename, blob.type || 'application/octet-stream')) return;
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objUrl);
}

export type UpdateMirrorView = {
  id: string;
  label: string;
  url: string;
  /** 最近一次探测延迟（ms）；未测/失败为 null */
  latencyMs: number | null;
  reachable: boolean;
  version: string;
  error: string;
  /** 最近一次探测时间（ISO），用于列表排序 */
  lastCheckedAt: string;
};

/**
 * 发布通道：stable = 正式版；beta/rc/alpha 为预发布。
 * unknown = 版本号带预发布后缀但认不出通道（如 0.6.9-bta.2）——
 * 它仍然是预发布，界面显示 PRE，绝不能当作正式版 / LTS。
 */
export type UpdateChannel = 'stable' | 'beta' | 'rc' | 'alpha' | 'unknown';

export type UpdateVersionInfo = {
  version: string;
  tag: string;
  name: string;
  url: string;
  publishedAt: string;
  /** 发布通道 */
  channel: UpdateChannel;
};

/** 用户自定义镜像源（实例级持久化，只含新增项） */
export type CustomMirrorItem = {
  id: string;
  label: string;
  prefix: string;
  createdAt: string;
};

export type UpdateStateResp = {
  ok: boolean;
  status: 'idle' | 'checking' | 'latest' | 'update' | 'unreachable';
  checkedThisSession: boolean;
  currentVersion: string;
  /** 当前安装版本所属通道 */
  currentChannel: UpdateChannel;
  remoteVersion: string;
  /** remoteVersion 所属通道（正式版用户只会是 stable） */
  remoteChannel: UpdateChannel;
  /** 比当前更高的预发布版本（不点亮 NEW，只做提示） */
  latestPrerelease: string;
  latestPrereleaseTag: string;
  hasUpdate: boolean;
  hasPrerelease: boolean;
  activeMirrorId: string;
  message: string;
  releaseUrl: string;
  mirrors: UpdateMirrorView[];
  versions: UpdateVersionInfo[];
};

/** 维护自检报告（重启前由当前进程生成并落盘，重启后设置页读取展示） */
export type MaintenanceCheck = { key: string; label: string; ok: boolean; detail: string };
export type MaintenanceReport = {
  at: number;
  version: string;
  ok: boolean;
  checks: MaintenanceCheck[];
};

/** 在线安装（下载+校验+暂存）任务快照 */
export type UpdateInstallJob = {  phase: 'idle' | 'resolving' | 'downloading' | 'verifying' | 'staged' | 'error';
  tag: string;
  version: string;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  message: string;
  error: string;
  /** 机器可读错误码（unsigned_source_update=源码包无签名，需用户确认自担风险） */
  errorCode?: string;
};

/** 在线更新环境能力 + 当前任务 + 已暂存待应用信息 */
export type UpdateInstallState = {
  ok: boolean;
  currentVersion: string;
  edition: 'source' | 'portable' | 'desktop';
  platform: 'win' | 'linux' | 'other';
  /** 当前启动方式是否支持网页触发的自动重启 */
  canRestart: boolean;
  /** 当前环境是否支持在线更新（单文件 exe 恒为 false，只能去 GitHub 手动下载） */
  onlineUpdateSupported: boolean;
  /** 不可重启 / 不支持时的说明文案 */
  launchNote: string;
  inflight: boolean;
  job: UpdateInstallJob | null;
  pending: { tag: string; version: string; edition: 'source' | 'portable' | 'desktop'; format?: string; publicPath?: string } | null;
  /** Android APK 已复制到公共下载目录的绝对路径 */
  apkPath?: string;
  /** 无签名、已下载完成等待用户确认的包；确认后直接复用，不会重新下载 */
  unsignedPending: { tag: string; version: string; mirrorId: string | null } | null;
};

export type UpdateRestartResp = {
  ok: boolean;
  canRestart: boolean;
  willApplyUpdate: boolean;
  message: string;
  /** 发起本次重启的进程实例标识；新进程接管后 /api/version 会返回不同的 bootId */
  bootId?: string;
};

/** 图片引擎（sharp）安装任务：安装中按 1s 轮询，lines 是日志尾部 */
export type SharpInstallJob = {
  phase: 'idle' | 'running' | 'done' | 'error';
  message: string;
  error: string;
  exitCode: number | null;
  command: string;
  startedAt: string;
  finishedAt: string;
  lines: string[];
  /** 已写入磁盘的引擎文件字节数 */
  downloadedBytes: number;
  /** 预期落盘总量（后端未提供时用前端估算分母，只做进度换算） */
  totalBytes?: number;
  /** 本次安装使用的 npm 依赖源 */
  registry: string;
};

/** 图片引擎环境状态（设置页「图片引擎环境」卡片） */
export type SharpEnvState = {
  ok: boolean;
  root: string;
  /** 一键安装的目标目录：data/runtime-deps（与 MKbot 插件共用同一份 sharp） */
  installDir: string;
  /** 当前实际用的那一份在哪（共享目录 / 项目内置副本 / null） */
  loadedDir: string | null;
  edition: 'source' | 'portable' | 'desktop';
  platform: 'win' | 'linux' | 'other';
  arch: string;
  nodeVersion: string;
  /** node_modules 里有 sharp 包（不代表能用：可能缺本平台预编译二进制） */
  packagePresent: boolean;
  packageVersion: string | null;
  /** 实测能否 import —— 界面以这个为「可用」判据 */
  loadable: boolean;
  version: string | null;
  vips: string | null;
  error: string | null;
  npm: { available: boolean; label: string; version: string | null };
  /** 当前缺失的依赖（必需 + 可选） */
  missingDeps: string[];
  canInstall: boolean;
  /** 当前平台需要的 @img 预编译包名 */
  platformPackage: string;
  /** 该预编译包是否已落地；缺它就是「依赖不完整」最常见的原因 */
  platformPackageInstalled: boolean;
  /** 共享目录里实际装到的 @img 包 */
  platformPackages: string[];
  note: string;
  command: string;
  /** 安装会使用的 npm 依赖源（跟随检查更新的镜像选择） */
  npmRegistry: string;
  npmRegistrySource: 'env' | 'mirror' | 'default';
  job: SharpInstallJob | null;
  updatedAt: string;
};

/* ============ 渲染工具：浏览器安装与进程管理 ============ */

export type BrowserId = 'chrome' | 'edge' | 'chromium';
export type BrowserMode = 'always' | 'plugin' | 'idle';

export type BrowserSetting = {
  mode: BrowserMode;
  port: number;
  idleGraceSec: number;
  idleActiveSec: number;
  headless: boolean;
  extraArgs: string;
};
export type BrowserSettings = Record<BrowserId, BrowserSetting>;

export type SystemBrowser = {
  id: BrowserId;
  label: string;
  /** 固定路径 / PATH 命中了可执行文件（found 的语义保持兼容：只看磁盘） */
  found: boolean;
  executablePath: string;
  /** 由咔咔珂安装（可卸载管理） */
  managed: boolean;
  version: string;
  archiveBytes: number;
  unpackedBytes: number;
  homepage: string;
  /** 已确认存在：路径命中或检测到运行中的进程；旧后端缺字段时回退 found */
  verified?: boolean;
  /** 检测到正在运行的浏览器进程（即便路径未命中也为 true） */
  runningProcess?: boolean;
  /** 发现途径：固定路径 / PATH 环境变量 / 仅进程 / 未发现 */
  detectedVia?: 'path' | 'path-env' | 'process' | 'none';
  /** 安装前置校验（status 合并进每条浏览器记录） */
  installBlock?: InstallBlock;
};

/** 安装前置校验事实：四档由映射函数推导，禁止靠 reason 猜档位 */
export type InstallBlock = {
  downloadSourceOk: boolean;
  platformSupported: boolean;
  reason: string;
  /** 源降级/不确定（响应慢或尝试其他镜像）：安装按钮仍可用 */
  degraded?: boolean;
};
export type InstallBlocks = Record<BrowserId, InstallBlock>;

export type BrowserInstallJob = {
  phase: 'idle' | 'resolving' | 'downloading' | 'extracting' | 'deps' | 'verifying' | 'done' | 'error';
  percent: number;
  message: string;
  error: string;
  browserId: BrowserId | '';
  downloadedBytes: number;
  totalBytes: number;
  /** 后端按 500ms 采样的实时下行速度（字节/秒） */
  bytesPerSec?: number;
  /** cancelled=用户取消，timeout=安装超时 */
  errorCode?: string;
  startedAt: string;
  finishedAt: string;
};

export type BrowserRuntime = {
  id: BrowserId;
  label: string;
  setting: BrowserSetting;
  running: boolean;
  pid: number | null;
  cdpUrl: string;
  holders: string[];
  startedAt: number;
  idleRemainSec: number;
};

export type BrowserStatusResponse = {
  ok: boolean;
  /** 渲染引擎：webview=Android 系统 WebView（无需下载浏览器）；native=桌面原生 Chrome */
  engine?: 'webview' | 'native';
  browsers: SystemBrowser[];
  /** 三浏览器安装前置校验事实 */
  installBlocks?: InstallBlocks;
  runtimes: BrowserRuntime[];
  settings: BrowserSettings;
  job: BrowserInstallJob;
};

/**
 * Telegram Bot 连接的可写配置（前后端共享形状）。
 * 新增 / 编辑共用，字段名与后端 ConnectionConfig 一一对应；密钥类字段留空表示不修改。
 * 'polling' = getUpdates 长轮询，'webhook' = setWebhook HTTPS 回调。
 */
export interface TelegramConnectionConfig {
  telegramToken?: string;
  telegramBotUserId?: string;
  telegramBotUsername?: string;
  telegramBotFirstName?: string;
  telegramBotAvatar?: string;
  /** 默认 https://api.telegram.org，可填本地 Bot API Server 的 http://127.0.0.1:8081 */
  telegramApiBase?: string;
  /** 测试环境：/bot<token>/test/METHOD */
  telegramTestEnv?: boolean;
  telegramWebhookUrl?: string;
  /** secret_token，1-256 位 A-Za-z0-9_- */
  telegramWebhookSecret?: string;
  /** 1-100，本地 server 可到 100000 */
  telegramWebhookMaxConnections?: number;
  telegramWebhookIpAddress?: string;
  telegramWebhookCertificatePath?: string;
  telegramAllowedUpdates?: string[];
  telegramDropPendingUpdates?: boolean;
  telegramPollingTimeout?: number;
  telegramPollingLimit?: number;
  telegramOffset?: number;
  telegramProxyUrl?: string;
  telegramWebhookReplyInResponse?: boolean;
  telegramParseMode?: 'HTML' | 'MarkdownV2' | 'Markdown';
  telegramMode?: 'polling' | 'webhook';
}

type GithubQuota = { remaining: number; limit: number };
type GithubTokenVerify = {
  valid: boolean;
  status: number;
  remaining?: number;
  limit?: number;
  quotas?: { core?: GithubQuota; search?: GithubQuota };
  message?: string;
};

export const api = {
  authState: () =>
    request<{
      authed: boolean;
      authRequired: boolean;
      sessionTtlMs?: number;
      idleTimeoutMs?: number;
      absoluteTimeoutMs?: number;
      idleRemainingMs?: number;
      absoluteRemainingMs?: number;
      needsPasswordSetup?: boolean;
      authKeyKind?: 'initial' | 'custom';
    }>('/api/auth/state'),
  ...(ANDROID_NO_LOGIN ? {} : {
    login: (token: string) =>
      request<{
        ok: boolean;
        message?: string;
        authRequired?: boolean;
        expiresInMs?: number;
        idleTimeoutMs?: number;
        absoluteTimeoutMs?: number;
      }>('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
  }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  /** 后台互动续期（重置空闲 30 分钟） */
  touchSession: () =>
    request<{
      ok: boolean;
      idleTimeoutMs?: number;
      absoluteTimeoutMs?: number;
      idleRemainingMs?: number;
      absoluteRemainingMs?: number;
    }>('/api/auth/touch', { method: 'POST' }),

  /** 首次设密（仅初始密钥）：Android 版没有登录/设密界面，不打包这段 */
  ...(ANDROID_NO_LOGIN ? {} : {
    setupPassword: (password: string, confirm: string) =>
      request<{ ok: boolean; needsPasswordSetup?: boolean; message?: string }>('/api/auth/setup-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, confirm }),
      }),
  }),

  /** 服务端版本协议门禁（data/agreement/<version>.json） */
  agreementState: () =>
    request<{ version: string; agreed: boolean }>('/api/agreement/state'),
  agreementAgree: () =>
    request<{ ok: boolean; version: string; agreed: boolean; agreedAt: string }>('/api/agreement/agree', {
      method: 'POST',
    }),

  /** 公告版本提示（与门禁独立）：进入后台读一次，决定是否弹出公告更新 */
  announcementUpdate: () =>
    request<{ ok: boolean; hasUpdate: boolean; showVersion: string; seenVersion: string }>(
      '/api/announcement/update',
    ),
  announcementUpdateAck: (version?: string) =>
    request<{ ok: boolean; seenVersion: string }>('/api/announcement/update/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: version ?? '' }),
    }),

  /** 更新检查（GitHub 路线）状态：进入后台读一次，后端本次会话自动检查一次 */
  updateState: (skipAuto = false) =>
    request<UpdateStateResp>(`/api/update/state${skipAuto ? '?skipAuto=1' : ''}`),
  /** 手动 ping / 测试访问：不传 mirrorIds = 一键 Ping 全部；传单个 = 测试该镜像 */
  updatePing: (mirrorIds?: string[]) =>
    request<UpdateStateResp>('/api/update/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mirrorIds: mirrorIds ?? null }),
    }),

  /** 自定义镜像源：只管理新增项，内置镜像源不受影响 */
  customMirrors: {
    list: () =>
      request<{ ok: boolean; mirrors: CustomMirrorItem[] }>('/api/custom-mirrors'),
    add: (prefix: string, label?: string) =>
      request<{ ok: boolean; mirror?: CustomMirrorItem; mirrors: CustomMirrorItem[]; message?: string }>(
        '/api/custom-mirrors',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(label === undefined ? { prefix } : { prefix, label }),
        },
      ),
    remove: (id: string) =>
      request<{ ok: boolean; mirrors: CustomMirrorItem[]; message?: string }>(
        '/api/custom-mirrors/delete',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        },
      ),
  },

  /** 在线更新 · 安装此版本：开始下载并暂存选定 tag（不替换现有文件）；acknowledgeRisk=用户确认无签名源码包风险 */
  updateInstall: (tag: string, mirrorId?: string | null, acknowledgeRisk?: boolean) =>
    request<UpdateInstallState>('/api/update/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag, mirrorId: mirrorId ?? null, acknowledgeRisk: acknowledgeRisk === true }),
    }),
  /** 在线更新 · 安装进度与环境能力 */
  updateInstallState: () => request<UpdateInstallState>('/api/update/install/state'),
  /** 在线更新 · 取消/撤销暂存 */
  updateInstallCancel: () =>
    request<UpdateInstallState>('/api/update/install/cancel', { method: 'POST' }),
  /** 在线更新 · 确定重启（仅受管启动器可用） */
  updateRestart: () =>
    request<UpdateRestartResp>('/api/update/restart', { method: 'POST' }),

  /** 远程公告代理；失败时前端改用本地备用 Markdown。mirrorId 指定 GitHub 镜像（设置页远程协议用） */
  announcement: async (signal?: AbortSignal, mirrorId?: string) => {
    const q = mirrorId ? `?mirror=${encodeURIComponent(mirrorId)}` : '';
    const res = await fetch(`/api/announcement${q}`, {
      credentials: 'include',
      headers: authHeaders(),
      signal,
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      source?: string;
      markdown?: string;
      message?: string;
    };
    if (!res.ok || !data.ok || !data.markdown?.trim()) {
      throw new Error(data.message || `公告加载失败 HTTP ${res.status}`);
    }
    // 后端唯一来源就是 GitHub；非 github 一律按 github 处理，兼容旧后端返回值
    const source: AnnouncementSource = 'github';
    return { ok: true as const, source, markdown: data.markdown };
  },

  status: () =>
    request<{
      framework: string;
      version: string;
      connections: ConnectionStatus[];
      plugins: { id: string; loaded: boolean; enable: boolean }[];
    }>('/api/status'),

  systemMetrics: () =>
    request<{
      time: number;
      uptimeSec: number;
      /** 系统开机运行时长（秒），旧版本后端可能没有 */
      systemUptimeSec?: number;
      frameworkVersion: string;
      host: {
        hostname: string;
        platform: string;
        platformLabel: string;
        /** windows / macos / linux / termux / android（旧版本后端可能没有） */
        runtime?: string;
        release: string;
        arch: string;
        type: string;
        nodeVersion: string;
      };
      cpu: {
        processPercent: number;
        /** 整机所有核心的总占用（旧版本后端可能没有） */
        systemPercent?: number;
        /** 每核占用（旧版本后端可能没有） */
        perCore?: number[];
        cores: number;
        /** 真实物理核心数；超线程机器上小于 cores（旧版本后端可能没有） */
        physicalCores?: number;
        /** 当前在线核心数；安卓会下线空闲核（旧版本后端可能没有） */
        coresOnline?: number;
        model: string;
        speedMHz: number;
      };
      memory: {
        processPercent: number;
        processRssBytes: number;
        processHeapUsedBytes: number;
        nodeRssBytes?: number;
        nodeProcessCount?: number;
        nodeSelfRssBytes?: number;
        nodePercent?: number;
        nodeHeapUsedBytes?: number;
        systemUsedBytes: number;
        systemTotalBytes: number;
        systemPercent: number;
      };
      disk: {
        usedPercent: number;
        usedBytes: number;
        totalBytes: number;
        freeBytes: number;
        path: string;
        /** 咔咔珂在该卷上的占用（后台统计，首轮为 0） */
        appBytes?: number;
      };
      disks?: {
        usedPercent: number;
        usedBytes: number;
        totalBytes: number;
        freeBytes: number;
        path: string;
        appBytes?: number;
      }[];
      /** 咔咔珂自身总占用（异步低频统计） */
      appFootprint?: { bytes: number; ready: boolean };
    }>('/api/system/metrics'),

  /** 高频实时 CPU/内存（面积图用，毫秒级轮询）；比 systemMetrics 轻得多，不含磁盘与主机信息 */
  systemMetricsLive: () =>
    request<{
      time: number;
      cpu: {
        systemPercent: number;
        processPercent: number;
      };
      memory: {
        systemPercent: number;
        nodePercent: number;
        systemUsedBytes: number;
        systemTotalBytes: number;
        nodeRssBytes: number;
        nodeProcessCount?: number;
        nodeSelfRssBytes?: number;
        nodeHeapUsedBytes: number;
      };
    }>('/api/system/metrics/live'),

  /**
   * 图片引擎环境（sharp）：设置页「图片引擎环境」卡片用。
   * 状态只读探测；安装是手动触发（POST），安装中按 1s 轮询状态接口看 job.lines。
   */
  systemSharp: (mirrorId?: string) =>
    request<SharpEnvState>(
      `/api/system/sharp${mirrorId ? `?mirrorId=${encodeURIComponent(mirrorId)}` : ''}`,
    ),
  systemSharpInstall: (mirrorId?: string) =>
    request<SharpEnvState>('/api/system/sharp/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mirrorId ? { mirrorId } : {}),
    }),

  /** 渲染工具：浏览器安装 / 进程管理 */
  browser: {
    /** force=true 跳过服务端探测缓存（「重新检测」入口用） */
    status: (force = false) =>
      request<BrowserStatusResponse>(`/api/browser/status${force ? '?refresh=1' : ''}`),
    config: () => request<{ ok: boolean; settings: BrowserSettings }>('/api/browser/config'),
    saveConfig: (settings: BrowserSettings) =>
      request<{ ok: boolean; settings: BrowserSettings }>('/api/browser/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      }),
    install: (browserId: BrowserId) =>
      request<{ ok: boolean; message?: string }>('/api/browser/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ browserId }),
      }),
    /** 取消下载/解析阶段的安装（真实 AbortController 中止） */
    cancel: () =>
      request<{ ok: boolean; message: string }>('/api/browser/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    uninstall: (browserId: BrowserId) =>
      request<{ ok: boolean; message: string }>('/api/browser/uninstall', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ browserId }),
      }),
    start: (browserId: BrowserId) =>
      request<{ ok: boolean; message?: string }>('/api/browser/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ browserId }),
      }),
    stop: (browserId: BrowserId) =>
      request<{ ok: boolean; message: string }>('/api/browser/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ browserId }),
      }),
    restart: (browserId: BrowserId) =>
      request<{ ok: boolean; message?: string }>('/api/browser/restart', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ browserId }),
      }),
  },

  settings: {
    get: () =>
      request<{
        config: KakakeConfig;
        defaults: KakakeConfig;
        paths: Record<string, string>;
      }>('/api/settings'),
    save: (config: Partial<KakakeConfig>) =>
      request<{ ok: boolean; config: KakakeConfig }>('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      }),
    reset: () =>
      request<{ ok: boolean; config: KakakeConfig }>('/api/settings/reset', {
        method: 'POST',
      }),
    /** GitHub API Token：直连官方接口时附带，提升匿名限流额度（可选） */
    githubToken: () =>
      request<{
        ok: boolean;
        token: string;
        configured: boolean;
        verify?: GithubTokenVerify | null;
      }>('/api/settings/github-token'),
    saveGithubToken: (token: string) =>
      request<{
        ok: boolean;
        message?: string;
        token: string;
        configured: boolean;
        verify?: GithubTokenVerify | null;
      }>('/api/settings/github-token', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
  },

  appearance: {
    get: () =>
      request<{
        ok: boolean;
        appearance: AppearanceState;
        defaults: AppearanceSettings;
      }>('/api/appearance'),
    /** 公开只读：登录页 / 设置密码页在无会话时取同一套外观 */
    getPublic: () =>
      request<{ ok: boolean; appearance: AppearanceState }>('/api/appearance/public'),
    save: (settings: AppearanceSettings) =>
      request<{ ok: boolean; appearance: AppearanceState }>('/api/appearance', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      }),
    /** 自定义标题名（手机置顶栏 / 电脑侧边栏顶部品牌字）；空串恢复默认 */
    saveTitle: (title: string) =>
      request<{ ok: boolean; title: string; appearance: AppearanceState }>('/api/appearance/title', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      }),
    /** 页面水印文字：非空即开启、平铺在所有界面最上层；空串即关闭 */
    saveWatermark: (text: string) =>
      request<{ ok: boolean; watermarkText: string; appearance: AppearanceState }>('/api/appearance/watermark', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      }),
    /** 背景适配方式：cover 铺满裁切 / stretch 拉伸铺满 / contain 完整显示 */
    saveBackgroundFit: (fit: BackgroundFit) =>
      request<{ ok: boolean; bgFit: BackgroundFit; appearance: AppearanceState }>('/api/appearance/bg-fit', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fit }),
      }),
    /** 背景预设：default 出厂氛围底 / waves 波浪；有自定义背景时不生效 */
    saveBackgroundPreset: (preset: BackgroundPreset) =>
      request<{ ok: boolean; bgPreset: BackgroundPreset; appearance: AppearanceState }>(
        '/api/appearance/bg-preset',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset }),
        },
      ),
    /** 恢复默认：不传 sections 时整份回出厂；传节点数组只重置所选节点 */
    reset: (sections?: AppearanceResetSection[]) =>
      request<{ ok: boolean; appearance: AppearanceState }>('/api/appearance/reset', {
        method: 'POST',
        ...(sections
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sections }) }
          : {}),
      }),
    /**
     * 背景图上传。用 XHR 而不是 fetch：只有 XHR 的 upload.onprogress
     * 能拿到「已发送字节 / 总字节」，设置页背景卡的进度条靠它。
     * 走 multipart 直传，10MB 图不必先转 base64（会膨胀到 13MB+ 撞 JSON 限制）。
     */
    uploadBackground: (
      orientation: BackgroundOrientation,
      file: File,
      onProgress?: (loaded: number, total: number) => void,
    ) =>
      new Promise<{ ok: boolean; message?: string; appearance?: AppearanceState }>((resolve, reject) => {
        const form = new FormData();
        form.append('file', file, file.name);
        const url = `/api/appearance/background/${orientation}`;
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        xhr.timeout = UPLOAD_TIMEOUT_MS;
        xhr.withCredentials = true;
        for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
        xhr.upload.onprogress = (e) => {
          // 个别代理不带 Content-Length，lengthComputable 为 false，用文件本身大小兜底
          const total = e.lengthComputable ? e.total : file.size;
          if (total > 0) onProgress?.(e.loaded, total);
        };
        xhr.onload = () => {
          let data: { ok?: boolean; message?: string; appearance?: AppearanceState } | null = null;
          try {
            data = JSON.parse(xhr.responseText) as typeof data;
          } catch {
            /* 非 JSON 响应按 HTTP 状态处理 */
          }
          // 与 request() 同一套语义：带 Retry-After 的 401 是限流，不是会话失效
          const throttled = xhr.status === 401 && Number(xhr.getResponseHeader('retry-after') || 0) > 0;
          const unauthenticated = xhr.status === 401 && !throttled;
          if (unauthenticated) handleUnauthorized();
          if (xhr.status >= 200 && xhr.status < 300) {
            if (data) resolve(data as { ok: boolean; message?: string; appearance?: AppearanceState });
            else reject(new Error(`HTTP ${xhr.status}`));
          } else {
            const msg = (data as { message?: string } | null)?.message;
            reject(new Error(msg || (
              unauthenticated
                ? '登录状态已失效，正在跳转登录页'
                : throttled
                  ? '登录防护已临时限流，请稍后再试（不要反复重试）'
                  : `HTTP ${xhr.status}`
            )));
          }
        };
        xhr.onerror = () => reject(new Error('网络连接失败，上传中断'));
        xhr.ontimeout = () => reject(new Error('上传超时'));
        xhr.send(form);
      }),
    deleteBackground: (orientation: BackgroundOrientation) =>
      request<{ ok: boolean; message?: string; appearance?: AppearanceState }>(
        `/api/appearance/background/${orientation}`,
        { method: 'DELETE' },
      ),
  },

  /** 侧边栏导航自定义：顺序与隐藏项，存后端 data/nav-layout.json */
  navLayout: {
    get: () =>
      request<{
        ok: boolean;
        layout: NavLayout;
        hidable: string[];
        defaults: NavLayout;
        all: string[];
      }>('/api/nav-layout'),
    save: (layout: Partial<NavLayout>) =>
      request<{ ok: boolean; layout: NavLayout }>('/api/nav-layout', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(layout),
      }),
    reset: () =>
      request<{ ok: boolean; layout: NavLayout }>('/api/nav-layout/reset', { method: 'POST' }),
  },

  /**
   * 控制台语言：实例级设置，存后端 data/language.json。
   * 读用免鉴权端点（登录页也要按同一门语言显示），写需要登录。
   */
  language: {
    get: () => request<{ ok: boolean; lang: 'zh' | 'en'; default: 'zh' | 'en' }>('/api/language/public'),
    save: (lang: 'zh' | 'en') =>
      request<{ ok: boolean; lang: 'zh' | 'en' }>('/api/language', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang }),
      }),
    reset: () => request<{ ok: boolean; lang: 'zh' | 'en' }>('/api/language/reset', { method: 'POST' }),
  },

  testFeature: {
    get: () => request<{ ok: boolean; enabled: boolean }>('/api/test-feature'),
    save: (enabled: boolean) =>
      request<{ ok: boolean; enabled: boolean }>('/api/test-feature', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      }),
  },

  maintenance: {
    restart: (opts: { cleanTemp?: boolean; clearBrowserStorage?: boolean }) =>
      request<{
        ok: boolean;
        canRestart: boolean;
        willApplyUpdate: boolean;
        message: string;
        report: MaintenanceReport;
        bootId?: string;
      }>('/api/maintenance/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      }),
    lastReport: () =>
      request<{ ok: boolean; report: MaintenanceReport | null }>('/api/maintenance/last-report'),
  },

  version: {
    /** 轻量版本号（公开）：供前端检测「服务端已更新而页面还是旧版」的漂移 */
    get: () => request<{ ok: boolean; version: string; bootId?: string }>('/api/version'),
  },

  connections: {
    list: () => request<{ connections: ConnectionStatus[] }>('/api/connections'),
    /** 导出连接配置：含密钥与每条连接的插件开关（界面列表里密钥是被抹掉的，只能走这个接口） */
    exportConfig: () =>
      request<{
        format?: string;
        exportedAt?: number;
        connections: Array<Record<string, unknown>>;
      }>('/api/connections/export'),
    /** 导入连接配置：payload 已经过前端 JSON 语法校验，后端按指纹决定覆盖还是新增 */
    importConfig: (payload: unknown) =>
      request<{
        ok: boolean;
        message?: string;
        added?: number;
        updated?: number;
        skipped?: number;
        total?: number;
      }>('/api/connections/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    add: async (body: {
      name?: string;
      type?: ConnectionType;
      mode?: ConnectionMode;
      host?: string;
      port?: number;
      accessToken?: string;
      apiUrl?: string;
      appId?: string;
      appSecret?: string;
      sandbox?: boolean;
      enable?: boolean;
      webhookBaseUrl?: string;
      kookToken?: string;
    } & TelegramConnectionConfig) => {
      const res = await request<{ ok?: boolean; message?: string; connection?: unknown }>(
        '/api/connections',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      if (res && res.ok === false) {
        throw new Error(res.message || '添加失败');
      }
      return res;
    },
    updateQqOfficial: (
      id: string,
      body: {
        name?: string;
        appId?: string;
        appSecret?: string;
        sandbox?: boolean;
        /** Intents 位标志；0 = 回到内置默认 */
        intents?: number;
        webhookBaseUrl?: string;
        reconnectIntervalMs?: number;
        reconnectMaxAttempts?: number;
      },
    ) =>
      request(`/api/connections/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    update: (
      id: string,
      body: {
        name?: string;
        /** 切换 Telegram 接入方式（polling / webhook）时透传 */
        mode?: ConnectionMode;
        host?: string;
        port?: number;
        accessToken?: string;
        apiUrl?: string;
        appId?: string;
        appSecret?: string;
        sandbox?: boolean;
        kookToken?: string;
        reconnectIntervalMs?: number;
        reconnectMaxAttempts?: number;
        resetReconnect?: boolean;
      } & TelegramConnectionConfig,
    ) =>
      request<{ ok: boolean; message?: string; connection?: unknown }>(`/api/connections/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    getSecret: (id: string) =>
      request<{ ok: boolean; message?: string; accessToken?: string; appSecret?: string; kookToken?: string; telegramToken?: string; telegramWebhookSecret?: string }>(`/api/connections/${id}/secret`),
    toggle: (id: string) =>
      request<{ ok: boolean; message?: string; enable?: boolean }>(`/api/connections/${id}/toggle`, {
        method: 'POST',
      }),
    setLogLayout: (id: string, layout: 'legacy' | 'account') =>
      request<{ ok: boolean; logLayout?: string; message?: string }>(`/api/connections/${id}/log-layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ layout }),
      }),
    reconnect: (id: string) => request(`/api/connections/${id}/reconnect`, { method: 'POST' }),
    updateForwardReconnect: (
      id: string,
      body: { reconnectIntervalMs?: number; reconnectMaxAttempts?: number; resetReconnect?: boolean },
    ) =>
      request(`/api/connections/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    remove: (id: string, opts?: { clearData?: boolean }) =>
      request(`/api/connections/${id}${opts?.clearData ? '?clearData=1' : ''}`, { method: 'DELETE' }),
    avatar: (id: string) =>
      request<{ ok: boolean; dataUrl?: string; updatedAt?: string; message?: string }>(
        `/api/connections/${id}/avatar`,
      ),
    refreshBotProfile: (id: string) =>
      request<{
        ok: boolean;
        profile?: ConnectionStatus['botProfile'];
        connections?: ConnectionStatus[];
        message?: string;
      }>(`/api/connections/${id}/refresh-bot-profile`, { method: 'POST' }),
    previewQqOfficial: (body: { appId: string; appSecret: string; sandbox?: boolean }) =>
      request<{ ok: boolean; profile?: ConnectionStatus['botProfile']; message?: string }>(
        '/api/connections/qq-official/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      ),
    /** Telegram Bot：用 getMe 预览机器人身份（@username），不落库、不改连接 */
    previewTelegramBot: (body: { token: string; apiBase?: string; testEnv?: boolean }) =>
      request<{
        ok: boolean;
        profile?: {
          id: string | number;
          username: string;
          first_name?: string;
          can_join_groups?: boolean;
          can_read_all_group_messages?: boolean;
          supports_inline_queries?: boolean;
        };
        message?: string;
      }>('/api/connections/telegram/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    weixinQrcode: (id: string) =>
      request<{
        ok: boolean;
        qrcode?: string;
        loginUrl?: string;
        qrcodeImgContent?: string;
        qrImageDataUrl?: string;
        message?: string;
      }>(
        `/api/connections/${id}/weixin/qrcode`,
        { method: 'POST' },
      ),
    weixinQrcodeStatus: (id: string, qrcode: string) =>
      request<{
        ok: boolean;
        status?: 'wait' | 'scaned' | 'confirmed' | 'expired';
        accountId?: string;
        message?: string;
        connections?: ConnectionStatus[];
      }>(`/api/connections/${id}/weixin/qrcode-status?qrcode=${encodeURIComponent(qrcode)}`),
    weixinLogout: (id: string) =>
      request<{ ok: boolean; message?: string; connections?: ConnectionStatus[] }>(
        `/api/connections/${id}/weixin/logout`,
        { method: 'POST' },
      ),
  },

  plugins: {
    list: (connectionId?: string) =>
      request<{
        code: number;
        data: { plugins: PluginItem[]; extensionPages: ExtensionPage[] };
      }>(`/api/Plugin/List${connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : ''}`),
    setStatus: async (id: string, enable: boolean, connectionId?: string) => {
      const res = await request<{
        code: number;
        message: string;
        data?: { plugin: PluginItem };
      }>('/api/Plugin/SetStatus', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, enable, ...(connectionId ? { connectionId } : {}) }),
      });
      if (res.code !== 0) throw new Error(res.message || '操作失败');
      return res;
    },
    getConfig: (id: string, accountKey?: string) =>
      request<{
        code: number;
        data: {
          schema: ConfigSchemaItem[];
          config: Record<string, unknown>;
          supportReactive: boolean;
        };
      }>(
        `/api/Plugin/Config?id=${encodeURIComponent(id)}`
        + (accountKey ? `&account=${encodeURIComponent(accountKey)}` : ''),
      ),
    saveConfig: (id: string, config: Record<string, unknown>, accountKey?: string) =>
      request('/api/Plugin/Config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, config, ...(accountKey ? { account: accountKey } : {}) }),
      }),
    reload: (id: string) => request(`/api/plugins/${id}/reload`, { method: 'POST' }),
    getDocs: (id: string) =>
      request<{
        ok: boolean;
        pluginId?: string;
        name?: string;
        markdown?: string;
        message?: string;
      }>(`/api/plugins/${encodeURIComponent(id)}/docs`),
    getMeta: (id: string) =>
      request<{
        ok: boolean;
        meta?: { name: string; displayName: string; version: string; author: string };
        message?: string;
      }>(`/api/plugins/${encodeURIComponent(id)}/meta`),
    updateMeta: (
      id: string,
      payload: { name: string; displayName: string; version: string; author: string },
    ) =>
      request<{
        ok: boolean;
        code?: string;
        message?: string;
        pluginId?: string;
        renamed?: boolean;
        plugin?: PluginItem;
      }>(`/api/plugins/${encodeURIComponent(id)}/meta`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    rescan: (connectionId?: string) =>
      request<{
        code: number;
        message: string;
        data: {
          count: number;
          plugins: PluginItem[];
          extensionPages: ExtensionPage[];
        };
      }>(`/api/plugins/rescan${connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : ''}`, {
        method: 'POST',
      }),
    uninstall: async (id: string, cleanData = false) => {
      const data = await request<{ ok: boolean; message?: string }>(
        `/api/plugins/${encodeURIComponent(id)}?cleanData=${cleanData ? '1' : '0'}`,
        { method: 'DELETE' },
      );
      if (!data.ok) throw new Error(data.message || '卸载失败');
      return data;
    },
    /** 仅删除连接账号下 plugins_two 副本，不删 plugins/ */
    removeConnectionRuntime: async (
      connectionId: string,
      pluginId: string,
      cleanData = false,
    ) => {
      const data = await request<{ ok: boolean; message?: string }>(
        `/api/connections/${encodeURIComponent(connectionId)}/plugins/${encodeURIComponent(pluginId)}?cleanData=${cleanData ? '1' : '0'}`,
        { method: 'DELETE' },
      );
      if (!data.ok) throw new Error(data.message || '删除运行副本失败');
      return data;
    },
    /**
     * 上传安装插件包。用 XHR 而不是 fetch：只有 XHR 的 upload.onprogress
     * 能拿到「已发送字节 / 总字节」，上传悬浮窗的进度条靠它。
     */
    importZip: (
      file: File,
      timeoutMs = UPLOAD_TIMEOUT_MS,
      onProgress?: (loaded: number, total: number) => void,
    ) =>
      new Promise<{
        ok: boolean;
        pluginId?: string;
        kind?: 'kakake' | 'gf' | 'wx' | 'ss' | 'sssx' | 'kz' | 'tg';
        message: string;
      }>((resolve, reject) => {
        const fd = new FormData();
        fd.append('file', file, file.name || 'plugin.zip');
        const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : UPLOAD_TIMEOUT_MS;
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/plugins/import');
        xhr.timeout = ms;
        xhr.withCredentials = true;
        for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
        // 记录最后一次发送进度：区分「发送中断」和「字节已全部发出但没收到响应」。
        // 后者是公网反代超时 / ERR_CONNECTION_RESET 的典型表现，文案要区别对待。
        let lastLoaded = 0;
        let lastTotal = 0;
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            lastLoaded = e.loaded;
            lastTotal = e.total;
            onProgress?.(e.loaded, e.total);
          }
        };
        xhr.onload = () => {
          let data: { ok?: boolean; message?: string; pluginId?: string; kind?: 'kakake' | 'gf' | 'wx' | 'ss' | 'sssx' | 'kz' | 'tg' } | null = null;
          try {
            data = JSON.parse(xhr.responseText) as typeof data;
          } catch {
            /* 非 JSON 响应按 HTTP 状态处理 */
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            if (data) resolve(data as { ok: boolean; pluginId?: string; kind?: 'kakake' | 'gf' | 'wx' | 'ss' | 'sssx' | 'kz' | 'tg'; message: string });
            else reject(new Error(`HTTP ${xhr.status}`));
          } else {
            // 显式断言后取 message：TS 会把此分支的 data 收窄成 never，直接 data?.message 会报 TS2339
            const msg = (data as { message?: string } | null)?.message;
            reject(new Error(msg || `HTTP ${xhr.status}`));
          }
        };
        xhr.onerror = () => {
          // 带 code 的结构化错误：errText 优先按 code 翻译，英文界面不再是硬编码中文。
          // 字节发完才断连 = 连接被重置（多为公网反代超时），给更明确的排查提示。
          const fullySent = lastTotal > 0 && lastLoaded >= lastTotal;
          const err = new Error('网络连接失败，上传中断') as Error & { code?: string };
          err.code = fullySent ? 'upload_connection_reset' : 'upload_network';
          reject(err);
        };
        xhr.ontimeout = () => {
          const err = new Error('上传超时') as Error & { code?: string };
          err.code = 'upload_timeout';
          reject(err);
        };
        xhr.send(fd);
      }),
  },

  /**
   * 插件分享：免注册临时存储点的上传与链接导入。
   * 上传 / 链接导入是慢操作，走独立的 fetch + 5 分钟超时，不共用 request。
   */
  pluginShare: {
    providers: () =>
      request<{
        ok: boolean;
        providers: Array<{
          id: string;
          name: string;
          host: string;
          maxBytesLabel: string;
          retention: { zh: string; en: string };
          maxBytes: number;
          note?: { zh: string; en: string };
          unavailable?: { zh: string; en: string };
        }>;
        maxUploadBytes: number;
      }>('/api/plugin-share/providers'),
    accounts: (pluginId: string) =>
      request<{
        ok: boolean;
        message?: string;
        accounts: Array<{ key: string; label: string }>;
        single: boolean;
        hasAny: boolean;
      }>(`/api/plugin-share/accounts?id=${encodeURIComponent(pluginId)}`),
    upload: async (
      pluginId: string,
      provider: string,
      mode: 'plugin' | 'plugin_data',
      accounts: string[],
      taskId?: string,
      timeoutMs = UPLOAD_TIMEOUT_MS,
    ) => {
      const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : UPLOAD_TIMEOUT_MS;
      const res = await fetch('/api/plugin-share/upload', {
        method: 'POST',
        credentials: 'include',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ pluginId, provider, mode, accounts, taskId: taskId || undefined }),
        signal: timeoutSignal(ms),
      }).catch((e: unknown) => {
        const name = e instanceof Error ? e.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') throw new Error('上传超时');
        throw e instanceof Error ? e : new Error(String(e));
      });
      const data = await res.json() as { ok: boolean; message?: string; url?: string; provider?: string; size?: number };
      if (!res.ok || !data.ok) throw new Error(data.message || `HTTP ${res.status}`);
      return data;
    },
    importFromText: async (text: string, timeoutMs = UPLOAD_TIMEOUT_MS, taskId?: string) => {
      const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : apiTimeoutMs;
      const res = await fetch('/api/plugin-share/import', {
        method: 'POST',
        credentials: 'include',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, taskId: taskId || undefined }),
        signal: timeoutSignal(ms),
      }).catch((e: unknown) => {
        const name = e instanceof Error ? e.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') throw new Error('下载超时');
        throw e instanceof Error ? e : new Error(String(e));
      });
      const data = await res.json() as {
        ok: boolean;
        code?: string;
        message?: string;
        pluginId?: string;
        kind?: 'kakake' | 'gf' | 'wx' | 'ss' | 'sssx' | 'kz' | 'tg';
        name?: string;
        hasData?: boolean;
        accounts?: string[];
        token?: string;
      };
      if (!res.ok || !data.ok) throw new Error(data.message || `HTTP ${res.status}`);
      return data;
    },
    importData: async (token: string) => {
      const data = await request<{ ok: boolean; message?: string; restored?: string[]; failed?: string[] }>(
        '/api/plugin-share/import-data',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        },
      );
      if (!data.ok) throw new Error(data.message || '数据还原失败');
      return data;
    },
  },

  pluginStore: {
    /** 教程视频候选下载地址：当前镜像优先，其余镜像与直连兜底 */
    uploadGuideUrls: (mirror?: string) =>
      request<{ ok: boolean; urls: string[] }>(
        `/api/plugin-store/upload-guide-urls${mirror ? `?mirror=${encodeURIComponent(mirror)}` : ''}`,
      ),
    origin: () =>
      request<{ ok: boolean; origin?: 'github' | 'custom'; customIndexUrl?: string; message?: string }>(
        '/api/plugin-store/origin',
      ),
    setOrigin: (origin: 'github' | 'custom', customIndexUrl?: string) =>
      request<{ ok: boolean; origin?: 'github' | 'custom'; message?: string }>(
        '/api/plugin-store/origin',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ origin, customIndexUrl }),
        },
      ),
    getCustomUrl: () =>
      request<{ ok: boolean; customIndexUrl?: string; message?: string }>(
        '/api/plugin-store/custom-url',
      ),
    setCustomUrl: (customIndexUrl: string) =>
      request<{ ok: boolean; customIndexUrl?: string; message?: string }>(
        '/api/plugin-store/custom-url',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ customIndexUrl }),
        },
      ),
    validateCustom: (customIndexUrl: string) =>
      request<{ ok: boolean; valid?: boolean; code?: string; message?: string }>(
        '/api/plugin-store/validate-custom',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ customIndexUrl }),
          signal: timeoutSignal(getApiTimeoutMs() + 5000),
        },
      ),
    list: (refresh = false, origin?: 'github' | 'custom') => {
      const q = new URLSearchParams();
      if (refresh) q.set('refresh', '1');
      if (origin) q.set('origin', origin);
      const mirror = selectedMirrorId();
      if (mirror) q.set('mirror', mirror);
      const qs = q.toString();
      return request<{
        ok: boolean;
        message?: string;
        origin?: 'github' | 'custom';
        catName?: string;
        catId?: number;
        pinned?: StoreResource[];
        resources?: StoreResource[];
        stale?: boolean;
        /** 数据能力：GitHub 源的下载次数依赖本机 GitHub Token */
        capabilities?: { downloadCounts?: boolean };
      }>(`/api/plugin-store/list${qs ? `?${qs}` : ''}`);
    },
    readme: (repo: string, refresh = false) => {
      const q = new URLSearchParams({ repo });
      if (refresh) q.set('refresh', '1');
      const mirror = selectedMirrorId();
      if (mirror) q.set('mirror', mirror);
      return request<{ ok: boolean; markdown?: string; message?: string }>(
        `/api/plugin-store/readme?${q.toString()}`,
      );
    },
    comments: (id: number, limit = 50) =>
      request<{
        ok: boolean;
        message?: string;
        resource_id?: number;
        total?: number;
        comments?: StoreComment[];
      }>(`/api/plugin-store/comments?id=${id}&limit=${limit}`),
    coverUrl: (id: number) => `/api/plugin-store/cover?id=${id}&v=3`,
    /**
     * 提交安装任务：带 taskId 时后端立即返回 `{ ok:true, accepted:true }`，
     * 实际下载/解压/注册在后台进行，前端轮询 installProgress 与 installResult。
     */
    install: (id: number, taskId?: string) =>
      request<{
        ok: boolean;
        accepted?: boolean;
        taskId?: string;
        pluginId?: string;
        kind?: 'kakake' | 'gf';
        /** sha256 校验失败时为 'sha256_mismatch' */
        code?: string;
        message: string;
      }>('/api/plugin-store/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, mirror: selectedMirrorId() || undefined, taskId: taskId || undefined }),
      }),
    /** 安装下载进度轮询（后端凭 taskId 记账，含安装子阶段与解压条目进度） */
    installProgress: (taskId: string) =>
      request<{
        ok: boolean;
        downloaded?: number;
        total?: number;
        phase?: 'downloading' | 'installing';
        stage?: 'extract' | 'move' | 'unload' | 'validate' | 'register';
        done?: number;
        count?: number;
      }>(`/api/plugin-store/install/progress?taskId=${encodeURIComponent(taskId)}`),
    /** 取消下载：后端掐断在途 fetch，install 的 POST 会以 code='cancelled' 收场 */
    cancelInstall: (taskId: string) =>
      request<{ ok: boolean; message?: string }>('/api/plugin-store/install/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId }),
      }),
    /** 刷新重连 / 后台任务查询：安装结果可重复查询（服务端按 TTL 清理） */
    installResult: (taskId: string) =>
      request<{
        found: boolean;
        result?: { ok: boolean; code?: string; message: string; pluginId?: string; kind?: string };
      }>(`/api/plugin-store/install/result?taskId=${encodeURIComponent(taskId)}`),
    /** 下载配置（设置页「多线程下载」，仅 GitHub/URL 源生效，含所选镜像前缀） */
    downloadConfig: () =>
      request<{
        ok: boolean;
        multiThread: boolean;
        mode: 'always' | 'minSize';
        minSizeMB: number;
        threads: number;
      }>('/api/plugin-store/download-config'),
    setDownloadConfig: (patch: {
      multiThread?: boolean;
      mode?: 'always' | 'minSize';
      minSizeMB?: number;
      threads?: number;
    }) =>
      request<{
        ok: boolean;
        multiThread: boolean;
        mode: 'always' | 'minSize';
        minSizeMB: number;
        threads: number;
      }>('/api/plugin-store/download-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }),
  },

  logs: {
    list: (params?: { limit?: number; level?: string; category?: string }) => {
      const q = new URLSearchParams();
      if (params?.limit) q.set('limit', String(params.limit));
      if (params?.level) q.set('level', params.level);
      if (params?.category) q.set('category', params.category);
      return request<{ logs: LogEntry[] }>(`/api/logs?${q}`);
    },
    clear: () => request('/api/logs/clear', { method: 'POST' }),
    /** 日志目录下的 .log 文件列表（临时查看用） */
    files: () => request<{ files: LogFileInfo[] }>('/api/logs/files'),
    /** 读取指定日志文件内容（临时查看，不进内存环形缓冲） */
    file: (name: string) =>
      request<{ logs: LogEntry[] }>(`/api/logs/file?name=${encodeURIComponent(name)}`),
    download: async (params?: { limit?: number; level?: string; category?: string }) => {
      const q = new URLSearchParams();
      if (params?.limit) q.set('limit', String(params.limit));
      if (params?.level) q.set('level', params.level);
      if (params?.category) q.set('category', params.category);
      const res = await fetch(`/api/logs/download?${q}`, {
        credentials: 'include',
        headers: authHeaders(),
        signal: timeoutSignal(apiTimeoutMs),
      });
      await downloadBlob(res, `kakake-runtime-${Date.now()}.log`);
    },
  },

  sponsors: {
    list: (signal?: AbortSignal) =>
      request<{ ok: boolean; sponsors: SponsorItem[]; updatedAt: number }>(
        '/api/sponsors',
        { signal },
      ),
  },

  tools: {
    /**
     * 页面内展示用的媒体地址：twimg（X 的媒体 CDN）浏览器直连被墙，
     * 展示统一改走服务端预览端点；其他平台保持原直连地址。
     */
    mediaViewUrl: (params: {
      url: string;
      kind?: 'video' | 'cover';
      platform?: string | null;
    }) => {
      const qs = new URLSearchParams({
        url: params.url,
        kind: params.kind || 'cover',
        ...(params.platform ? { platform: params.platform } : {}),
      });
      return `/api/tools/media-view?${qs.toString()}`;
    },
    mediaParse: (text: string, opts?: { signal?: AbortSignal }) =>
      request<MediaParseResult>('/api/tools/media-parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        // 解析一次最长可能几十秒（各平台串行重试），必须能被调用方取消
        signal: opts?.signal,
      }),
    mediaDownload: async (params: {
      url: string;
      kind: 'video' | 'cover';
      platform?: string | null;
      cookie?: string | null;
    }) => {
      const body = {
        url: params.url,
        kind: params.kind,
        platform: params.platform || undefined,
        cookie: params.cookie || undefined,
      };
      const fallback = params.kind === 'cover'
        ? `cover-${Date.now()}.jpg`
        : `video-${Date.now()}.mp4`;
      if (androidDownloadMedia(body, fallback, params.kind === 'cover' ? 'image/jpeg' : 'video/mp4')) return;
      const res = await fetch('/api/tools/media-download', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...authHeaders({ 'Content-Type': 'application/json' }),
        },
        body: JSON.stringify(body),
      });
      await downloadBlob(res, fallback);
    },
    /** QQ 开放平台文档更新：读取检测状态、上次报告与基线 */
    qqDocsState: () => request<QqDocsWatchState>('/api/tools/qq-docs/state'),
    /** QQ 开放平台文档更新：启动一次后台抓取 + 快照对比 */
    qqDocsScan: () =>
      request<{ ok: boolean; started: boolean; job: QqDocsWatchJob; message?: string }>(
        '/api/tools/qq-docs/scan',
        { method: 'POST' },
      ),
  },

  openPlatform: {
    state: () => request<OpenPlatformState>('/api/open-platform/state'),
    qr: () =>
      request<{ ok: boolean; id?: string; url?: string; qrDataUrl?: string; version?: number; message?: string }>(
        '/api/open-platform/qr',
        { method: 'POST' },
      ),
    poll: (id: string) =>
      request<{
        ok: boolean;
        stage: 'pending' | 'done' | 'error';
        message?: string;
        version?: number;
        qrDataUrl?: string;
        appIds?: string[];
        openid?: string;
      }>('/api/open-platform/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      }),
    cancelQr: (id: string) =>
      request<{ ok: boolean }>('/api/open-platform/qr/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      }),
    probe: (appId: string, appSecret: string, sandbox: boolean) =>
      request<{ ok: boolean; message?: string; appId?: string; profile?: OpenPlatformProfile | null }>(
        '/api/open-platform/probe',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ appId, appSecret, sandbox }),
        },
      ),
    addPending: (appId: string, name: string) =>
      request<{ ok: boolean; message?: string; duplicated?: boolean }>('/api/open-platform/pending', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId, name }),
      }),
    removePending: (appId: string) =>
      request<{ ok: boolean }>('/api/open-platform/pending/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId }),
      }),
    insight: (id: string) =>
      request<OpenPlatformInsight>(`/api/open-platform/insight?id=${encodeURIComponent(id)}`),
    channels: (id: string, guildId: string) =>
      request<{ ok: boolean; message?: string; channels?: OpenPlatformChannel[] }>(
        `/api/open-platform/channels?id=${encodeURIComponent(id)}&guildId=${encodeURIComponent(guildId)}`,
      ),
    getMenu: (id: string) =>
      request<{ ok: boolean; message?: string; version?: number; items?: MenuItem[] }>(
        `/api/open-platform/menu?id=${encodeURIComponent(id)}`,
      ),
    putMenu: (id: string, items: MenuItem[]) =>
      request<{ ok: boolean; message?: string; version?: number }>('/api/open-platform/menu', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, items }),
      }),
    getPanels: (id: string, scope: PanelScope) =>
      request<{ ok: boolean; message?: string; scope?: string; records?: PanelRecord[] }>(
        `/api/open-platform/panels?id=${encodeURIComponent(id)}&scope=${encodeURIComponent(scope)}`,
      ),
    createPanel: (body: {
      id: string;
      scope: PanelScope;
      targetType: 'all' | 'specific';
      userOpenids?: string[];
      groupOpenids?: string[];
      items: PanelItem[];
      remark?: string;
    }) =>
      request<{ ok: boolean; message?: string; panelId?: string }>('/api/open-platform/panels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    updatePanel: (panelId: string, id: string, items: PanelItem[], remark?: string) =>
      request<{ ok: boolean; message?: string }>(
        `/api/open-platform/panels/${encodeURIComponent(panelId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, items, remark }),
        },
      ),
    deletePanel: (panelId: string, id: string) =>
      request<{ ok: boolean; message?: string }>(
        `/api/open-platform/panels/${encodeURIComponent(panelId)}?id=${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    getSuggest: (id: string) =>
      request<{ ok: boolean; message?: string; prompts?: string[] }>(
        `/api/open-platform/suggest?id=${encodeURIComponent(id)}`,
      ),
    putSuggest: (id: string, prompts: string[]) =>
      request<{ ok: boolean; message?: string; prompts?: string[] }>('/api/open-platform/suggest', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, prompts }),
      }),
    /** 素材库：分页查询有效素材图片与额度占用 */
    getMedia: (id: string, cursor?: string) =>
      request<OpenPlatformMediaList>(
        `/api/open-platform/media?id=${encodeURIComponent(id)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      ),
    /** 素材库：删除指定素材并释放 1 张额度 */
    deleteMedia: (id: string, imageId: string) =>
      request<{ ok: boolean; message?: string }>(
        `/api/open-platform/media/${encodeURIComponent(imageId)}?id=${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    /** 素材库：一键清空当前机器人的全部素材（后端分页收齐后并发逐个删除，释放全部额度） */
    clearMedia: (id: string) =>
      request<{ ok: boolean; message?: string; deleted?: number; failed?: number; total?: number }>(
        `/api/open-platform/media/clear?id=${encodeURIComponent(id)}`,
        { method: 'POST', signal: timeoutSignal(300_000) },
      ),
    /** 素材库：上传图片（multipart 字段 file），服务端代为直传官方预签名 URL */
    uploadMedia: (id: string, file: File) => {
      const form = new FormData();
      form.append('file', file, file.name);
      return request<OpenPlatformMediaUploadResult>(
        `/api/open-platform/media/upload?id=${encodeURIComponent(id)}`,
        { method: 'POST', body: form, signal: timeoutSignal(UPLOAD_TIMEOUT_MS) },
      );
    },
    /**
     * 素材库：下载单张素材图片。
     * 走统一 downloadBlob：桌面端触发浏览器保存；Android WebView 自动走 KakakeDownload
     * 桥接保存到 /storage/emulated/0/kakake/downloads/（与其它下载入口一致）。
     */
    downloadMedia: async (id: string, imageId: string, fallbackName?: string) => {
      const res = await fetch(
        `/api/open-platform/media/${encodeURIComponent(imageId)}/download?id=${encodeURIComponent(id)}`,
        {
          credentials: 'include',
          headers: authHeaders(),
          signal: timeoutSignal(180_000),
        },
      );
      await downloadBlob(res, fallbackName || `media-${imageId}`);
    },
  },

  simulate: {
    accounts: () =>
      request<{ code: number; data: SimulateAccount[] }>('/api/simulate/accounts'),
    history: (accountKey: string) =>
      request<{ code: number; data: SimulateTranscript }>(
        `/api/simulate/history?accountKey=${encodeURIComponent(accountKey)}`,
      ),
    send: (accountKey: string, input: SimulateSendInput) =>
      request<{ code: number; message?: string; data?: { dispatched: number; captured: number } }>(
        '/api/simulate/send',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountKey, input }),
        },
      ),
    event: (accountKey: string, input: SimulateEventInput) =>
      request<{ code: number; message?: string; data?: { dispatched: number; captured: number } }>(
        '/api/simulate/event',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountKey, input }),
        },
      ),
    clear: (accountKey: string) =>
      request<{ code: number; message?: string }>('/api/simulate/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountKey }),
      }),
  },

  tutorials: {
    pluginDev: () =>
      request<{
        code: number;
        message: string;
        data: {
          introMarkdown: string;
          /** 首屏「总览」卡片文案 */
          introCard: { title: string; subtitle: string; description: string };
          tracks: Array<{
            id: string;
            label: string;
            /** 首屏卡片文案 */
            cardTitle: string;
            cardSubtitle: string;
            cardDescription: string;
            dir: string;
            guide: string;
            guideMarkdown: string;
            canReplicate?: boolean;
            files: Array<{
              path: string;
              title: string;
              downloadName: string;
              language: string;
              content: string;
              heading?: string;
            }>;
          }>;
        };
      }>('/api/tutorials/plugin-dev'),

    /** 把插件开发教程自带的示例插件复刻到 plugins/（同名时自动追加 _1 / _2…） */
    replicatePluginDev: (trackId: string) =>
      request<{
        code: number;
        message: string;
        data: {
          pluginId: string;
          kind: string;
          installPath: string;
          registered: boolean;
        };
      }>(`/api/tutorials/plugin-dev/${encodeURIComponent(trackId)}/replicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
  },

  /**
   * 「接口代理」页：一次性拉全部注册表条目（含 examples / impl）。
   * 后端刻意不返回摘要——控制台要点开一条看请求参数与三种返回示例。
   */
  proxyApis: () =>
    request<{
      ok: true;
      count: number;
      items: Array<Record<string, unknown>>;
      /** 框架 / 对内 / 对外 三类非代理接口目录（只展示，不分发） */
      endpoints: Array<Record<string, unknown>>;
      endpointCount: number;
    }>('/api/proxy/apis'),

  /**
   * 登录防护：状态与手动解除。
   * 全局冷却触发后管理员要能看懂「为什么登不进来」，并且不用重启就能解封。
   */
  loginGuard: {
    state: () =>
      request<{
        ok: boolean;
        pressure: boolean;
        globalLockedMs: number;
        failsInWindow: number;
        distinctSources: number;
        trackedSources: number;
        trackedNetworks: number;
        trackedKeys: number;
        trustedSources: number;
      }>('/api/security/login-guard'),
    clear: () =>
      request<{ ok: boolean }>('/api/security/login-guard/clear', { method: 'POST' }),
  },
};
