import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PATHS } from '../paths.js';
import { githubAuthHeaders, getGithubToken } from '../core/github-token.js';
import { readJsonSafe, writeJsonAtomic } from '../storage/atomic-file.js';
import { verifyUpdateSignature } from '../update/verify-keys.js';
import { apiTimeoutMs } from '../core/api-timeout.js';
import { fetchTextWithProxy, isGithubOfficialUrl } from '../tools/media/http-proxy.js';

export { isGithubOfficialUrl };

/** 资源商店来源（咔咔珂自有源已下线，旧值在 getOrigin 强制迁移到 github） */
export type StoreOrigin = 'github' | 'custom';

/** 自定义源地址：必须是精确到 .json 的 http(s) 链接 */
export function isCustomIndexUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s.length < 8 || s.length > 2000) return false;
  let u: URL;
  try { u = new URL(s); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return /\.json$/i.test(u.pathname);
}

/** 分类名（GitHub index.json 沿用此名，仅用于归类展示） */
export const PLUGIN_STORE_CAT_NAME = '咔咔插件';

/** GitHub 源：index.json raw 直链（可替换为自定义商店仓库） */
export const GITHUB_INDEX_URL =
  'https://raw.githubusercontent.com/tc-404/kakake-plugin-main/main/index.json';

/** 默认来源（可在设置页切换） */
const DEFAULT_ORIGIN: StoreOrigin = 'github';

const LIST_CACHE_TTL_MS = 60_000;
/** GitHub 仓库元信息（星数 / 更新时间）缓存更久，避开限流 */
const REPO_META_TTL_MS = 15 * 60_000;
/** GitHub 仓库下载次数：变化慢、每仓库一次 API，缓存更久 */
const REPO_DOWNLOADS_TTL_MS = 30 * 60_000;
/** README 缓存 */
const README_TTL_MS = 10 * 60_000;
const COVER_MAX_BYTES = 12 * 1024 * 1024;
const DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;

/** 安装级并发闸：商城安装与链接导入共享；每个安装峰值可达数百 MB，不设上限就是 OOM 排队 */
const INSTALL_MAX_CONCURRENT = 2;
let installRunning = 0;

/** 申请一个安装槽位，返回幂等的释放函数；槽位满立刻抛错（异步任务在受理前同步申请，避免先受理再失败） */
export function acquireInstallSlot(): () => void {
  if (installRunning >= INSTALL_MAX_CONCURRENT) {
    throw new Error('已有插件安装任务进行中，请等待完成后再试');
  }
  installRunning += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    installRunning -= 1;
  };
}

export async function withInstallSlot<T>(fn: () => Promise<T>): Promise<T> {
  const release = acquireInstallSlot();
  try {
    return await fn();
  } finally {
    release();
  }
}

/** 插件商城安装下载进度（前端凭 taskId 轮询，随任务结束清除） */
export type StoreInstallProgress = {
  downloaded: number;
  /** 0 表示响应未带 Content-Length，总量未知 */
  total: number;
  phase: 'downloading' | 'installing';
  /** installing 阶段子步骤：解压 / 移动 / 卸载旧版 / 校验 / 注册 */
  stage?: StoreInstallStage;
  /** 解压条目进度：已处理条目数（缺省 0） */
  done?: number;
  /** 解压条目总数（未知为 0） */
  count?: number;
  /** 任务开始时间（供孤儿账清扫判龄） */
  startedAt?: number;
  /** 用户已请求取消，读包循环据此把中断翻译成「已取消」而不是网络错误 */
  cancelled?: boolean;
};

/** 安装结果暂存：页面刷新后 install 的 POST 已随页面断开，结果留给重连方取走 */
export type StashedInstallResult = {
  ok: boolean;
  code?: string;
  message: string;
  pluginId?: string;
  kind?: string;
  at: number;
};

const INSTALL_RESULT_TTL_MS = 15 * 60_000;
const INSTALL_RESULT_MAX = 20;
/** 孤儿进度账判龄：超过该时长仍未收尾的任务强制清账并掐断（正常安装有各步硬超时，不会走到这里） */
const INSTALL_PROGRESS_STALE_MS = 30 * 60_000;

/**
 * 下载空闲超时：超过该时长没收到任何新字节才判超时，**不限制下载总时长**。
 * 与全局 API 超时（apiTimeoutMs）彻底分开：大包慢网下载多久都行，断流才失败。
 * 环境变量仅供测试/排障缩短，不暴露到界面。
 */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
export function downloadIdleTimeoutMs(): number {
  const raw = Number(process.env.KAKAKE_STORE_DOWNLOAD_IDLE_MS);
  return Number.isFinite(raw) && raw >= 20 ? Math.floor(raw) : DOWNLOAD_IDLE_TIMEOUT_MS;
}
/** HEAD 探测 / 签名文件拉取的独立短超时（不继承全局 API 超时） */
const STORE_PROBE_TIMEOUT_MS = 10_000;
const STORE_SIGNATURE_TIMEOUT_MS = 10_000;

/** 安装阶段：installing 下的具体子阶段，供前端进度窗展示 */
export type StoreInstallStage = 'extract' | 'move' | 'unload' | 'validate' | 'register';

/** 插件下载配置（设置页「多线程下载」）；multiThread 仅对 GitHub/URL 直链源生效 */
export const DEFAULT_DOWNLOAD_THREADS = 4;
export const MIN_DOWNLOAD_THREADS = 2;
export const MAX_DOWNLOAD_THREADS = 16;

export type StoreDownloadConfig = {
  multiThread: boolean;
  mode: 'always' | 'minSize';
  minSizeMB: number;
  /** 多线程分段并发数（2–16），对 GitHub 源且套用所选镜像后的下载链接生效 */
  threads: number;
};

const DEFAULT_DOWNLOAD_CONFIG: StoreDownloadConfig = {
  multiThread: false,
  mode: 'minSize',
  minSizeMB: 4,
  threads: DEFAULT_DOWNLOAD_THREADS,
};

export function sanitizeDownloadConfig(raw: unknown): StoreDownloadConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<StoreDownloadConfig>;
  const mb = Number.isFinite(r.minSizeMB) ? Math.round(Number(r.minSizeMB)) : DEFAULT_DOWNLOAD_CONFIG.minSizeMB;
  const th = Number.isFinite(r.threads) ? Math.round(Number(r.threads)) : DEFAULT_DOWNLOAD_THREADS;
  return {
    multiThread: r.multiThread === true,
    mode: r.mode === 'always' ? 'always' : 'minSize',
    minSizeMB: Math.min(1024, Math.max(1, mb)),
    threads: Math.min(MAX_DOWNLOAD_THREADS, Math.max(MIN_DOWNLOAD_THREADS, th)),
  };
}

/** 把 total 字节切成最多 parts 个连续区间，线程数不超过字节数，不产生空段 */
export function rangeSegments(total: number, parts: number): Array<{ start: number; end: number }> {
  const count = Math.max(1, Math.min(Math.floor(parts), Math.max(1, total)));
  const seg = Math.ceil(total / count);
  const out: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const start = i * seg;
    const end = Math.min(total, start + seg) - 1;
    if (start <= end) out.push({ start, end });
  }
  return out;
}

/** sha256 校验失败：可被控制器识别并回传专属错误码 */
export class Sha256MismatchError extends Error {
  readonly code = 'sha256_mismatch';
  constructor(message = '安装包校验未通过，文件可能被篡改或损坏') {
    super(message);
    this.name = 'Sha256MismatchError';
  }
}

/** 用户主动取消下载：控制器回传 code='cancelled'，且不触发单流回退 */
export class StoreInstallCancelledError extends Error {
  constructor(message = '已取消下载') {
    super(message);
    this.name = 'StoreInstallCancelledError';
  }
}

/**
 * 商城网络错误（超时 / 连不上 / 证书 / HTTP 状态码）。
 *
 * 带 `code` 是为了让控制台能按码翻译：以前底层 fetch 超时抛的是英文
 * （"This operation was aborted due to timeout"）或 Node 的原始错误串，
 * 直接上屏既不通顺、英文模式下也没法翻。这里统一归一成中文 + 错误码。
 */
export class StoreFetchError extends Error {
  readonly code: 'timeout' | 'network' | 'tls' | 'http';
  constructor(code: 'timeout' | 'network' | 'tls' | 'http', message: string) {
    super(message);
    this.name = 'StoreFetchError';
    this.code = code;
  }
}

/** 错误码对应的默认中文文案 */
const STORE_FETCH_MESSAGE: Record<StoreFetchError['code'], string> = {
  timeout: '请求超时，请检查网络后重试',
  network: '网络连接失败，请检查网络后重试',
  tls: 'HTTPS 证书校验失败，请检查系统时间或网络环境',
  http: '服务端返回异常状态码',
};

/** 把底层 fetch 异常（超时 / DNS / 连接被拒 / 证书…）归一成 StoreFetchError */
function classifyFetchError(e: unknown): StoreFetchError {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  const name = e instanceof Error ? e.name : '';
  const msg = e instanceof Error ? e.message : String(e ?? '');

  if (name === 'TimeoutError' || name === 'AbortError' || /timed ?out|timeout|aborted/i.test(msg)) {
    return new StoreFetchError('timeout', STORE_FETCH_MESSAGE.timeout);
  }
  if (code === 'ETIMEDOUT') return new StoreFetchError('timeout', STORE_FETCH_MESSAGE.timeout);
  if (
    code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED'
    || code === 'ECONNRESET' || code === 'ECONNABORTED' || code === 'EHOSTUNREACH'
    || code === 'ENETUNREACH' || code === 'EPIPE' || code === 'EHOSTDOWN'
    || /fetch failed|failed to fetch|network/i.test(msg)
  ) {
    return new StoreFetchError('network', STORE_FETCH_MESSAGE.network);
  }
  if (/certificate|SSL|TLS|self.signed/i.test(msg)) {
    return new StoreFetchError('tls', STORE_FETCH_MESSAGE.tls);
  }
  return new StoreFetchError('network', STORE_FETCH_MESSAGE.network);
}

/** 根据文件头识别真实图片类型（远端 Content-Type 常不准，PNG 透明图尤甚） */
function sniffImageContentType(buf: Buffer, headerType = ''): string | null {
  if (buf.length >= 8) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return 'image/png';
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return 'image/gif';
    }
    if (
      buf.length >= 12
      && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  const clean = (headerType || '').split(';')[0].trim().toLowerCase();
  if (clean.startsWith('image/') && clean !== 'image/*') return clean;
  return null;
}

export type StoreCategory = { id: number; name: string };

export type StoreResource = {
  id: number;
  title: string;
  version: string;
  author: string;
  category_id: number;
  cat_name: string;
  /** 上游类型：官鸡 / 野鸡 / wxbot（咔咔源）；或 野生 / 官方 / 双生 / 微信 / 其他（GitHub 源，见 type） */
  resource_type: string;
  summary: string;
  description: string;
  update_notes: string;
  sort_order: number;
  preview_count: number;
  /**
   * 下载次数。咔咔珂源由商城接口直出，恒为数字；
   * GitHub 源**无值 = 拿不到**（未配置 Token，或接口限流失败），前端遇到无值不显示。
   */
  download_count?: number;
  tags: string[];
  allow_list: 0 | 1;
  allow_detail: 0 | 1;
  allow_cover_preview: 0 | 1;
  allow_download: 0 | 1;
  download_block_reason: string;
  uploader_name: string;
  created_at: string;
  updated_at: string;
  links: { cover: string; download: string };

  /** 数据来源 */
  origin?: StoreOrigin;
  /** 插件包标识（= 插件 plugin.json 的 name），用于「已安装/可更新」判断 */
  plugin_id?: string;
  /** 作者 GitHub 用户名（login） */
  github?: string;
  /** 归一化类型：野生 / 官方 / 双生 / 微信 / 其他 */
  type?: string;
  /** 要求的咔咔珂最低版本 */
  min_kakake?: string;
  /** 源码仓库地址 */
  homepage?: string;
  /** 头像直链（GitHub 源用作卡片图标） */
  avatar_url?: string;
  /** 仓库星数（best-effort，可能缺省） */
  stars?: number;
  /** 安装包 sha256（可选，安装时校验） */
  sha256?: string;
};

export type StoreComment = {
  id: number;
  nickname: string;
  body: string;
  created_at: string;
  created_at_label: string;
};

/** GitHub index.json 里的插件对象（精简后的 kakake-plugins-v1） */
type GithubPlugin = {
  title?: string;
  version?: string;
  plugin_id?: string;
  name?: string;
  type?: string;
  min_kakake?: string;
  homepage?: string;
  summary?: string;
  description?: string;
  update_notes?: string;
  tags?: string[];
  pinned?: boolean;
  download?: string;
  sha256?: string;
};

type ListCache = {
  at: number;
  catId: number;
  categories: StoreCategory[];
  resources: StoreResource[];
  pinned: StoreResource[];
};

/** 稳定字符串 → 正整数（作为 GitHub 源资源的合成 id） */
function stableId(key: string): number {
  let h = 5381;
  for (let i = 0; i < key.length; i++) {
    h = ((h << 5) + h + key.charCodeAt(i)) | 0;
  }
  return (h & 0x7fffffff) || 1;
}

/**
 * 归一化 type：只接受 野生/官方/双生/微信/其他，其它一律 其他。
 *
 * 「双生」= OneBot + QQ 官方双协议插件（目录前缀 sssx-plugin-*）。
 * index.json 里也可能写作 sssx / twin / 双生插件，这里一律并到「双生」，
 * 否则会被下面的兜底吞成「其他」，前端就永远显示不出双生角标。
 */
function normalizeType(t?: string): string {
  const v = (t || '').trim();
  if (v === '野生' || v === '官方' || v === '微信' || v === '其他' || v === '扩展') return v;
  const low = v.toLowerCase();
  if (v === '双生' || v === '双生插件' || low === 'sssx' || low === 'sssx-plugin' || low === 'twin') {
    return '双生';
  }
  // 扩展插件（kz-plugin-*，不绑任何连接）：与列表页的类型徽标同口径
  if (v === '扩展插件' || low === 'kz' || low === 'kz-plugin' || low === 'extension' || low === 'ext' || low.startsWith('kz-plugin')) {
    return '扩展';
  }
  return '其他';
}

/** 从 homepage 解析 GitHub owner/repo */
function parseRepo(homepage?: string): { owner: string; repo: string } | null {
  const s = (homepage || '').trim();
  const m = /github\.com\/([^/\s]+)\/([^/\s#?]+)/i.exec(s);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, '');
  if (!owner || !repo) return null;
  return { owner, repo };
}

function parseJsonTolerant<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    let out = '';
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] !== '\\') {
        out += text[i];
        continue;
      }
      const next = text[i + 1];
      if (next && /[a-zA-Z]/.test(next)) {
        let end = i + 2;
        while (end < text.length && /[a-zA-Z]/.test(text[end])) end += 1;
        if (end - (i + 1) >= 2) {
          out += `\\\\${text.slice(i + 1, end)}`;
          i = end - 1;
          continue;
        }
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += text.slice(i, i + 6);
        i += 5;
        continue;
      }
      if (next && /["\\/bfnrt]/.test(next)) {
        out += text.slice(i, i + 2);
        i += 1;
        continue;
      }
      out += '\\\\';
    }
    return JSON.parse(out) as T;
  }
}

export function parseStoreJson<T>(text: string): T {
  return parseJsonTolerant<T>(text);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'Kakake-PluginStore/0.1',
    ...(init?.headers as Record<string, string> | undefined),
  };
  let res: Response;
  try {
    res = await fetchTextWithProxy(url, headers, apiTimeoutMs());
  } catch (e) {
    // 超时 / DNS / 连接被拒：归一成带错误码的中文错误，控制台才能双语展示
    throw classifyFetchError(e);
  }
  if (!res.ok) {
    throw new Error(`商城接口 HTTP ${res.status}`);
  }
  return parseJsonTolerant<T>(await res.text());
}

/**
 * 按更新中心选定的镜像前缀改写 GitHub 系列地址（与在线更新共用同一个源）。
 * prefix 形如 `https://gh-proxy.com/`；官方直连镜像 prefix 为空，返回原地址。
 */
function applyMirror(url: string, prefix?: string): string {
  const p = (prefix || '').trim();
  if (!p) return url;
  if (/^https:\/\/(api\.github\.com|github\.com|raw\.githubusercontent\.com|codeload\.github\.com|objects\.githubusercontent\.com)\//i.test(url)) {
    return `${p}${url}`;
  }
  return url;
}

function withIndexCacheBuster(url: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}t=${Date.now()}`;
}

/** 条目数兜底：受信数据源也可能撑大内存，超限丢最老的键（Map 迭代序即插入序） */
function capMap<T>(m: Map<string, T>, limit: number): void {
  if (m.size <= limit) return;
  let drop = m.size - limit;
  for (const k of m.keys()) {
    if (drop <= 0) break;
    m.delete(k);
    drop -= 1;
  }
}

class PluginStoreService {
  /** 多源内存缓存（可为过期陈旧数据，用于秒开 + 兜底） */
  private listCache: Record<StoreOrigin, ListCache | null> = { github: null, custom: null };
  /** 各来源最后一次成功抓取时使用的镜像前缀；切换镜像时立刻刷新，不吃旧缓存 */
  private listCacheMirror: Record<StoreOrigin, string> = { github: '', custom: '' };
  /** 同源刷新去重：并发请求共享同一个在途 Promise（镜像不同则不复用） */
  private inflight: Record<StoreOrigin, Promise<ListCache> | null> = { github: null, custom: null };
  private inflightMirror: Record<StoreOrigin, string> = { github: '', custom: '' };
  /** 是否已尝试从磁盘载入过缓存 */
  private diskLoaded = false;
  private repoMetaCache = new Map<string, { at: number; stars?: number; updatedAt?: string }>();  /** GitHub 仓库下载次数缓存（仅配置 Token 时才会写入） */
  private repoDownloadsCache = new Map<string, { at: number; downloads: number | null }>();
  private readmeCache = new Map<string, { at: number; markdown: string | null }>();
  private originCache: StoreOrigin | null = null;
  private downloadCfg: StoreDownloadConfig | null = null;
  /** 进行中的安装下载进度，键为前端生成的 taskId */
  private installProgress = new Map<string, StoreInstallProgress>();
  /** 各 taskId 下载阶段的 AbortController，取消接口据此掐断在途 fetch */
  private installAborts = new Map<string, AbortController>();
  /** 已结束安装的结果暂存（TTL 内可被刷新后的页面取走） */
  private installResults = new Map<string, StashedInstallResult>();

  getInstallProgress(taskId: string): StoreInstallProgress | null {
    return this.installProgress.get(taskId) ?? null;
  }

  hasActiveInstall(taskId: string): boolean {
    return this.installProgress.has(taskId);
  }

  /** 局部更新进度账：保留 cancelled / stage 等既有字段，避免覆盖掉取消标记 */
  private patchInstallProgress(taskId: string, patch: Partial<StoreInstallProgress>): void {
    const cur = this.installProgress.get(taskId);
    if (!cur) return;
    this.installProgress.set(taskId, { ...cur, ...patch });
  }

  /** 清扫超龄孤儿进度账（例如进程内异常未收尾的任务），避免永久占住同名任务与取消通道 */
  private sweepStaleInstalls(): void {
    const now = Date.now();
    for (const [k, v] of this.installProgress) {
      if (!v.startedAt || now - v.startedAt <= INSTALL_PROGRESS_STALE_MS) continue;
      this.installProgress.delete(k);
      const ac = this.installAborts.get(k);
      this.installAborts.delete(k);
      try { ac?.abort(); } catch { /* ignore */ }
    }
  }

  /** 建立下载进度账（total 0 = 未知）；商城安装与链接导入共用同一套账 */
  beginInstallProgress(taskId: string, total: number): void {
    this.installProgress.set(taskId, { downloaded: 0, total, phase: 'downloading', startedAt: Date.now() });
  }

  reportInstallProgress(taskId: string, downloaded: number, total: number): void {
    this.patchInstallProgress(taskId, { downloaded, total, phase: 'downloading' });
  }

  setInstallPhase(taskId: string, phase: StoreInstallProgress['phase']): void {
    // 切阶段时清掉上一阶段的子步骤/条目计数，避免「正在解压 12/40」串到别的阶段
    this.patchInstallProgress(taskId, { phase, stage: undefined, done: undefined, count: undefined });
  }

  /** 更新 installing 子阶段与解压条目进度（不传 done/count 时保留原值） */
  setInstallStage(taskId: string, stage: StoreInstallStage, done?: number, count?: number): void {
    const patch: Partial<StoreInstallProgress> = { phase: 'installing', stage };
    if (typeof done === 'number' && Number.isFinite(done)) patch.done = done;
    if (typeof count === 'number' && Number.isFinite(count)) patch.count = count;
    this.patchInstallProgress(taskId, patch);
  }

  clearInstallProgress(taskId: string): void {
    this.installProgress.delete(taskId);
  }

  /** 请求刚进来就登记取消通道和进度，避免排队/未开始下载时点取消没反应 */
  beginInstall(taskId: string): AbortController {
    this.sweepStaleInstalls();
    const ac = new AbortController();
    this.installProgress.set(taskId, {
      downloaded: 0,
      total: 0,
      phase: 'downloading',
      startedAt: Date.now(),
    });
    this.installAborts.set(taskId, ac);
    return ac;
  }

  registerInstallAbort(taskId: string, ac: AbortController): void {
    this.installAborts.set(taskId, ac);
  }

  clearInstallAbort(taskId: string): void {
    this.installAborts.delete(taskId);
  }

  /** 取消安装：下载阶段掐断在途 fetch，安装阶段靠同一信号在解压/移动/注册步骤间生效（cleanup 另有硬超时） */
  cancelInstall(taskId: string): { ok: boolean; message?: string } {
    const entry = this.installProgress.get(taskId);
    if (!entry) return { ok: false, message: '没有进行中的下载' };
    if (entry.phase !== 'downloading' && entry.phase !== 'installing') {
      return { ok: false, message: '任务已结束，无法取消' };
    }
    if (entry.cancelled) return { ok: true };
    this.patchInstallProgress(taskId, { cancelled: true });
    const ac = this.installAborts.get(taskId);
    if (!ac) return { ok: false, message: '下载已结束，无法取消' };
    ac.abort();
    return { ok: true };
  }

  /** 暂存安装结果；顺手清理过期项并限容，映射不会无界增长 */
  stashInstallResult(taskId: string, result: Omit<StashedInstallResult, 'at'>): void {
    const now = Date.now();
    for (const [k, v] of this.installResults) {
      if (now - v.at > INSTALL_RESULT_TTL_MS) this.installResults.delete(k);
    }
    while (this.installResults.size >= INSTALL_RESULT_MAX) {
      let oldestKey = '';
      let oldestAt = Infinity;
      for (const [k, v] of this.installResults) {
        if (v.at < oldestAt) {
          oldestAt = v.at;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.installResults.delete(oldestKey);
    }
    this.installResults.set(taskId, { ...result, at: now });
  }

  /**
   * 读取安装结果（可重复查询，不消费）。
   * 前端轮询 / 页面刷新重连可能多次来取同一 taskId，一次性 pop 会导致
   * 第一次取走后重连方永远拿不到结果；过期（TTL）后自动清理。
   */
  getInstallResult(taskId: string): StashedInstallResult | null {
    const r = this.installResults.get(taskId);
    if (!r) return null;
    if (Date.now() - r.at > INSTALL_RESULT_TTL_MS) {
      this.installResults.delete(taskId);
      return null;
    }
    return r;
  }

  /** 安装流程收尾：结果先入暂存，再清进度与 abort 登记（重连方靠它收敛，顺序不能反） */
  finishInstall(
    taskId: string,
    result: { ok: boolean; code?: string; message: string; pluginId?: string; kind?: string },
  ): void {
    this.stashInstallResult(taskId, result);
    this.clearInstallProgress(taskId);
    this.clearInstallAbort(taskId);
  }

  /* ================= 来源开关与下载配置 ================= */

  private readStateFile(): { origin?: string; customIndexUrl?: string; download?: Partial<StoreDownloadConfig> } {
    return readJsonSafe<{ origin?: string; customIndexUrl?: string; download?: Partial<StoreDownloadConfig> } | null>(
      PATHS.pluginStoreState,
      null,
      { label: 'plugin-store.json' },
    ) || {};
  }

  private writeStateFile(patch: { origin?: StoreOrigin; customIndexUrl?: string; download?: StoreDownloadConfig }): void {
    try {
      writeJsonAtomic(PATHS.pluginStoreState, { ...this.readStateFile(), ...patch });
    } catch { /* ignore */ }
  }

  getOrigin(): StoreOrigin {
    if (this.originCache) return this.originCache;
    const raw = this.readStateFile();
    // 咔咔珂自有源已下线：旧配置里的 kakake 强制迁移到 github 并落盘
    if (raw.origin === 'kakake') {
      this.originCache = 'github';
      this.writeStateFile({ origin: 'github' });
      return 'github';
    }
    if (raw.origin === 'github' || raw.origin === 'custom') {
      this.originCache = raw.origin;
      return raw.origin;
    }
    this.originCache = DEFAULT_ORIGIN;
    return DEFAULT_ORIGIN;
  }

  setOrigin(origin: StoreOrigin): StoreOrigin {
    const next: StoreOrigin = origin === 'custom' ? 'custom' : 'github';
    this.originCache = next;
    this.writeStateFile({ origin: next });
    return next;
  }

  getCustomIndexUrl(): string {
    const raw = this.readStateFile().customIndexUrl;
    return isCustomIndexUrl(raw) ? raw.trim() : '';
  }

  setCustomIndexUrl(raw: unknown): string {
    if (!isCustomIndexUrl(raw)) {
      throw new Error('自定义源地址必须是精确到 .json 的 http(s) 链接');
    }
    const url = raw.trim();
    this.writeStateFile({ customIndexUrl: url });
    this.invalidateCustom();
    return url;
  }

  /** 自定义源地址变更后清掉其缓存，下次拉取即走新地址 */
  invalidateCustom(): void {
    this.listCache.custom = null;
    this.inflight.custom = null;
    this.saveDiskCache();
  }

  async validateCustomIndex(raw: unknown): Promise<{ valid: boolean; code?: string; message?: string }> {
    if (!isCustomIndexUrl(raw)) {
      return { valid: false, code: 'format', message: '地址必须是精确到 .json 的 http(s) 链接' };
    }
    const url = raw.trim();
    try {
      const data = await fetchJson<{ format?: string; plugins?: unknown }>(url, {
        headers: githubAuthHeaders(url),
      });
      if (data.format !== 'kakake-plugins-v1' || !Array.isArray(data.plugins)) {
        return { valid: false, code: 'format', message: '资源索引格式无效（需要 kakake-plugins-v1）' };
      }
      return { valid: true };
    } catch (e) {
      if (e instanceof StoreFetchError) {
        return { valid: false, code: e.code, message: e.message };
      }
      return { valid: false, code: 'http', message: e instanceof Error ? e.message : '校验失败' };
    }
  }

  getDownloadConfig(): StoreDownloadConfig {
    if (this.downloadCfg) return this.downloadCfg;
    this.downloadCfg = sanitizeDownloadConfig(this.readStateFile().download);
    return this.downloadCfg;
  }

  setDownloadConfig(patch: Partial<StoreDownloadConfig>): StoreDownloadConfig {
    const cur = this.getDownloadConfig();
    const next = sanitizeDownloadConfig({
      multiThread: typeof patch.multiThread === 'boolean' ? patch.multiThread : cur.multiThread,
      mode: patch.mode === 'always' || patch.mode === 'minSize' ? patch.mode : cur.mode,
      minSizeMB: Number.isFinite(patch.minSizeMB) ? Number(patch.minSizeMB) : cur.minSizeMB,
      threads: Number.isFinite(patch.threads) ? Number(patch.threads) : cur.threads,
    });
    this.downloadCfg = next;
    this.writeStateFile({ download: next });
    return next;
  }

  /* ================= 列表分发（陈旧即用 + 后台刷新 + 磁盘兜底） ================= */

  private pick(c: ListCache): {
    catId: number;
    categories: StoreCategory[];
    pinned: StoreResource[];
    resources: StoreResource[];
  } {
    return { catId: c.catId, categories: c.categories, pinned: c.pinned, resources: c.resources };
  }

  /** 首次访问时从磁盘载入上次成功的列表，避免冷启动干等网络 */
  private loadDiskCache(): void {
    if (this.diskLoaded) return;
    this.diskLoaded = true;
    const raw = readJsonSafe<Partial<Record<StoreOrigin, ListCache>> | null>(
      PATHS.pluginStoreCache,
      null,
      { label: 'plugin-store-cache.json' },
    );
    if (!raw) return;
    for (const src of ['github', 'custom'] as StoreOrigin[]) {
      const entry = raw[src];
      if (entry && Array.isArray(entry.resources) && !this.listCache[src]) {
        this.listCache[src] = entry;
      }
    }
  }

  private saveDiskCache(): void {
    try {
      writeJsonAtomic(
        PATHS.pluginStoreCache,
        {
          github: this.listCache.github,
          custom: this.listCache.custom,
        },
        { indent: null },
      );
    } catch { /* ignore */ }
  }

  /** 真正抓取并写入缓存（同源同镜像去重，避免并发重复请求外网） */
  private async refresh(src: StoreOrigin, mirrorPrefix?: string): Promise<ListCache> {
    const mirror = mirrorPrefix || '';
    if (this.inflight[src] && this.inflightMirror[src] === mirror) return this.inflight[src]!;
    const task = (async () => {
      let built: ListCache;
      if (src === 'custom') {
        const indexUrl = this.getCustomIndexUrl();
        if (!indexUrl) throw new Error('尚未配置自定义源地址');
        built = await this.buildGithubList(mirrorPrefix, indexUrl);
      } else {
        built = await this.buildGithubList(mirrorPrefix);
      }
      this.listCache[src] = built;
      this.listCacheMirror[src] = mirror;
      this.saveDiskCache();
      return built;
    })();
    this.inflight[src] = task;
    this.inflightMirror[src] = mirror;
    try {
      return await task;
    } finally {
      if (this.inflight[src] === task) this.inflight[src] = null;
    }
  }

  async fetchList(force = false, origin?: StoreOrigin, mirrorPrefix?: string): Promise<{
    origin: StoreOrigin;
    catId: number;
    categories: StoreCategory[];
    pinned: StoreResource[];
    resources: StoreResource[];
    stale?: boolean;
  }> {
    const src = origin || this.getOrigin();
    const mirror = mirrorPrefix || '';
    this.loadDiskCache();
    const cached = this.listCache[src];
    const sameMirror = this.listCacheMirror[src] === mirror;
    const fresh = cached && sameMirror && Date.now() - cached.at < LIST_CACHE_TTL_MS;

    // 新鲜缓存：直接返回
    if (cached && fresh && !force) {
      return { origin: src, ...this.pick(cached) };
    }

    // 有陈旧缓存或切换了镜像：前台拿新的，失败回退旧的（避免切镜像后仍用旧镜像数据）
    if (cached && (!sameMirror || force)) {
      try {
        return { origin: src, ...this.pick(await this.refresh(src, mirrorPrefix)) };
      } catch {
        this.listCacheMirror[src] = mirror;
        return { origin: src, ...this.pick(cached), stale: true };
      }
    }

    // 有陈旧缓存且镜像未变：立刻返回旧数据，后台静默刷新
    if (cached) {
      void this.refresh(src, mirrorPrefix).catch(() => { /* 后台刷新失败保留旧缓存 */ });
      return { origin: src, ...this.pick(cached) };
    }

    // 无任何缓存：只能前台等待一次冷抓取
    return { origin: src, ...this.pick(await this.refresh(src, mirrorPrefix)) };
  }

  /* ================= GitHub 源 ================= */

  private githubToResource(p: GithubPlugin): StoreResource {
    const title = (p.title || '').trim();
    const github = (p.name || '').trim();
    const key = (p.plugin_id || title).trim();
    const id = stableId(key || title || github);
    const type = normalizeType(p.type);
    return {
      id,
      title,
      version: (p.version || '').trim(),
      author: github, // 展示用作者名 = GitHub 用户名
      category_id: 1,
      cat_name: PLUGIN_STORE_CAT_NAME,
      resource_type: type,
      summary: (p.summary || '').trim(),
      description: (p.description || '').trim(),
      update_notes: (p.update_notes || '').trim(),
      sort_order: 0,
      preview_count: 0,
      // 下载次数不在这里给 0：0 与「拿不到」必须区分开，后台补数据时才会填入
      tags: Array.isArray(p.tags) ? p.tags : [],
      allow_list: 1,
      allow_detail: 1,
      allow_cover_preview: 0,
      allow_download: p.download ? 1 : 0,
      download_block_reason: p.download ? '' : '缺少下载链接',
      uploader_name: github,
      created_at: '',
      updated_at: '',
      links: { cover: '', download: (p.download || '').trim() },
      origin: 'github',
      plugin_id: (p.plugin_id || '').trim(),
      github,
      type,
      min_kakake: (p.min_kakake || '').trim(),
      homepage: (p.homepage || '').trim(),
      avatar_url: github ? `https://github.com/${encodeURIComponent(github)}.png` : '',
      sha256: (p.sha256 || '').trim().toLowerCase(),
    };
  }

  private async buildGithubList(mirrorPrefix?: string, customIndexUrl?: string): Promise<ListCache> {
    const now = Date.now();
    const sourceUrl = customIndexUrl || GITHUB_INDEX_URL;
    // Token（若已配置）只在直连官方域名时附带；走镜像前缀时主机是代理域名，自动不带
    const indexUrl = withIndexCacheBuster(applyMirror(sourceUrl, mirrorPrefix));
    const data = await fetchJson<{
      format?: string;
      plugins?: GithubPlugin[];
    }>(indexUrl, { headers: githubAuthHeaders(indexUrl) });

    if (data.format !== 'kakake-plugins-v1' || !Array.isArray(data.plugins)) {
      throw new Error('资源索引 index.json 格式无效');
    }

    const all = data.plugins
      .filter((p) => (p.title || '').trim())
      .map((p) => this.githubToResource(p));

    const pinned = all.filter((r, i) => data.plugins![i]?.pinned);
    const resources = all;

    const categories: StoreCategory[] = [{ id: 1, name: PLUGIN_STORE_CAT_NAME }];
    const built: ListCache = { at: now, catId: 1, categories, pinned, resources };

    // 先返回列表（星数/更新时间即使拿不到也不阻塞）；
    // 元数据后台补齐后回填到同一批对象并落盘，下次打开即带上。
    void this.enrichGithubMeta(resources, mirrorPrefix)
      .then(() => this.saveDiskCache())
      .catch(() => { /* 限流/网络失败：保持无星数 */ });

    return built;
  }

  /** 为 GitHub 资源补齐 stars / updated_at / 下载次数（后台执行，带独立缓存，避开限流） */
  private async enrichGithubMeta(resources: StoreResource[], mirrorPrefix?: string): Promise<void> {
    const now = Date.now();
    const targets = resources.filter((r) => parseRepo(r.homepage));
    /**
     * 下载次数要**逐个仓库**打 releases 接口，只有本机配置了 GitHub Token 时才做：
     * 匿名额度 60 次/时，几十个插件一轮补齐就能把额度打穿，还会连累星数一起 403。
     * 没配 Token → 这个字段保持无值，前端据此不显示（见 downloadCountsAvailable）。
     */
    const wantDownloads = !!getGithubToken();
    await Promise.all(targets.map(async (r) => {
      const repo = parseRepo(r.homepage);
      if (!repo) return;
      const cacheKey = `${repo.owner}/${repo.repo}`.toLowerCase();
      if (wantDownloads) await this.fillDownloadCount(r, repo, cacheKey, mirrorPrefix, now);
      const cached = this.repoMetaCache.get(cacheKey);
      if (cached && now - cached.at < REPO_META_TTL_MS) {
        if (cached.stars != null) r.stars = cached.stars;
        if (cached.updatedAt) r.updated_at = cached.updatedAt;
        return;
      }
      try {
        const metaUrl = applyMirror(`https://api.github.com/repos/${repo.owner}/${repo.repo}`, mirrorPrefix);
        const meta = await fetchJson<{ stargazers_count?: number; pushed_at?: string }>(
          metaUrl,
          { headers: { Accept: 'application/vnd.github+json', ...githubAuthHeaders(metaUrl) } },
        );
        const stars = typeof meta.stargazers_count === 'number' ? meta.stargazers_count : undefined;
        const updatedAt = typeof meta.pushed_at === 'string' ? meta.pushed_at : undefined;
        this.repoMetaCache.set(cacheKey, { at: now, stars, updatedAt });
        capMap(this.repoMetaCache, 300);
        if (stars != null) r.stars = stars;
        if (updatedAt) r.updated_at = updatedAt;
      } catch {
        // 限流 / 网络失败：保留缓存旧值或留空
        if (cached) {
          if (cached.stars != null) r.stars = cached.stars;
          if (cached.updatedAt) r.updated_at = cached.updatedAt;
        }
      }
    }));
  }

  /**
   * 取一个仓库的「下载次数」= 所有发行版里**用户上传资产**的 download_count 合计。
   * GitHub 自动生成的源码包（Source code zip/tar.gz）不在 assets 里，天然不计入。
   * 仅在已配置 Token 时被调用；失败/限流一律静默，保留上一次缓存值。
   */
  private async fillDownloadCount(
    r: StoreResource,
    repo: { owner: string; repo: string },
    cacheKey: string,
    mirrorPrefix: string | undefined,
    now: number,
  ): Promise<void> {
    const cached = this.repoDownloadsCache.get(cacheKey);
    if (cached && now - cached.at < REPO_DOWNLOADS_TTL_MS) {
      if (cached.downloads != null) r.download_count = cached.downloads;
      return;
    }
    try {
      const url = applyMirror(
        `https://api.github.com/repos/${repo.owner}/${repo.repo}/releases?per_page=100`,
        mirrorPrefix,
      );
      const list = await fetchJson<Array<{ assets?: Array<{ download_count?: number }> }>>(url, {
        headers: { Accept: 'application/vnd.github+json', ...githubAuthHeaders(url) },
      });
      if (!Array.isArray(list)) throw new Error('releases 格式无效');
      let total = 0;
      for (const rel of list) {
        if (!Array.isArray(rel?.assets)) continue;
        for (const asset of rel.assets) {
          const n = asset?.download_count;
          if (typeof n === 'number' && Number.isFinite(n) && n > 0) total += n;
        }
      }
      this.repoDownloadsCache.set(cacheKey, { at: now, downloads: total });
      capMap(this.repoDownloadsCache, 300);
      r.download_count = total;
    } catch {
      /* 限流 / 网络失败：保留旧值或无值 */
    }
  }

  /**
   * 当前源是否具备「下载次数」数据：需要本机 GitHub Token 逐个仓库查，没配就没有。
   * 前端据此决定「下载次数(多/少)」排序项是否出现。
   */
  downloadCountsAvailable(_origin?: StoreOrigin): boolean {
    return !!getGithubToken();
  }

  /** Token 变更后调用：丢掉 GitHub 列表与下载次数缓存，下次拉取即带新数据 */
  invalidateGithub(): void {
    this.listCache.github = null;
    this.repoDownloadsCache.clear();
    this.saveDiskCache();
  }

  /** 拉取插件仓库 README（GitHub 源详情「文档」区用），拉不到返回 null */
  async fetchReadme(repoParam: string, force = false, mirrorPrefix?: string): Promise<string | null> {
    const repo = parseRepo(repoParam) || parseRepo(`https://github.com/${repoParam}`);
    if (!repo) return null;
    const cacheKey = `${repo.owner}/${repo.repo}`.toLowerCase();
    const now = Date.now();
    const cached = this.readmeCache.get(cacheKey);
    if (!force && cached && now - cached.at < README_TTL_MS) {
      return cached.markdown;
    }
    const candidates = [
      `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD/README.md`,
      `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD/readme.md`,
      `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD/插件文档.md`,
    ];
    for (const url of candidates) {
      try {
        const readmeUrl = applyMirror(url, mirrorPrefix);
        const res = await fetchTextWithProxy(
          readmeUrl,
          { 'User-Agent': 'Kakake-PluginStore/0.1', ...githubAuthHeaders(readmeUrl) },
          apiTimeoutMs(),
        );
        if (!res.ok) continue;
        const text = await res.text();
        if (text && text.trim()) {
          this.readmeCache.set(cacheKey, { at: now, markdown: text });
          capMap(this.readmeCache, 300);
          return text;
        }
      } catch { /* try next */ }
    }
    this.readmeCache.set(cacheKey, { at: now, markdown: null });
    capMap(this.readmeCache, 300);
    return null;
  }

  /* ================= 通用 ================= */

  async getResourceById(id: number, origin?: StoreOrigin): Promise<StoreResource | undefined> {
    const { resources, pinned } = await this.fetchList(false, origin);
    return pinned.find((r) => r.id === id) || resources.find((r) => r.id === id);
  }

  async fetchComments(id: number, limit = 50): Promise<{
    resource_id: number;
    total: number;
    comments: StoreComment[];
  }> {
    // 自有源已下线，GitHub / 自定义源均无评论接口
    return { resource_id: id, total: 0, comments: [] };
  }

  /** 封面内存缓存：脚本可绕过浏览器缓存反复回源，这里按资源 id LRU 兜底 */
  private coverCache = new Map<string, { buffer: Buffer; contentType: string; at: number }>();
  private static readonly COVER_CACHE_MAX = 30;
  private static readonly COVER_CACHE_TTL_MS = 60 * 60_000;

  async fetchCoverBuffer(id: number): Promise<{ buffer: Buffer; contentType: string }> {
    const cacheKey = String(id);
    const cached = this.coverCache.get(cacheKey);
    if (cached && Date.now() - cached.at < PluginStoreService.COVER_CACHE_TTL_MS) {
      return { buffer: cached.buffer, contentType: cached.contentType };
    }

    const resource = await this.getResourceById(id);
    if (!resource) throw new Error('资源不存在或不在咔咔插件分区');
    if (!resource.allow_cover_preview || !resource.links.cover) {
      throw new Error('该资源不允许封面预览');
    }

    const coverUrl = resource.links.cover;
    const res = await fetch(coverUrl, {
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        'User-Agent': 'Kakake-PluginStore/0.1',
      },
      signal: AbortSignal.timeout(apiTimeoutMs()),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`封面获取失败 HTTP ${res.status}`);

    const headerType = res.headers.get('content-type') || '';
    const lenHeader = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(lenHeader) && lenHeader > COVER_MAX_BYTES) {
      throw new Error('封面过大');
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 8) throw new Error('封面内容过小');
    if (buffer.length > COVER_MAX_BYTES) throw new Error('封面过大');

    const contentType = sniffImageContentType(buffer, headerType);
    if (!contentType) {
      throw new Error(`封面不是有效图片（远端类型: ${headerType || '未知'}）`);
    }

    if (this.coverCache.size >= PluginStoreService.COVER_CACHE_MAX) {
      const oldest = [...this.coverCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]?.[0];
      if (oldest !== undefined) this.coverCache.delete(oldest);
    }
    this.coverCache.set(cacheKey, { buffer, contentType, at: Date.now() });
    return { buffer, contentType };
  }

  /** 下载 zip 到 data/tmp，返回本地路径；带 taskId 时流式记录进度供前端轮询 */
  async downloadToTemp(id: number, mirrorPrefix?: string, taskId?: string): Promise<{ zipPath: string; resource: StoreResource }> {
    const resource = await this.getResourceById(id);
    if (!resource) throw new Error('资源不存在或不在咔咔插件分区');
    if (!resource.allow_download || !resource.links.download) {
      throw new Error(resource.download_block_reason || '该资源不允许下载');
    }

    const downloadUrl = resource.origin === 'github'
      ? applyMirror(resource.links.download, mirrorPrefix)
      : resource.links.download;

    let buf: Buffer | null = null;

    // 控制器在请求入口已登记 AbortController（取消通道）；下载期间再套一层子控制器：
    // 空闲超时只掐断本次下载的 fetch，不能把安装级取消信号永久标成 aborted，
    // 否则后续步骤会把「下载超时」误判成「用户已取消」。
    const ac = (taskId ? this.installAborts.get(taskId) : undefined) ?? new AbortController();
    if (taskId) {
      this.registerInstallAbort(taskId, ac);
      // 直接调 downloadToTemp（不走 beginInstall）的旧调用方也要有进度账可写
      if (!this.installProgress.has(taskId)) this.beginInstallProgress(taskId, 0);
    }
    const dl = new AbortController();
    const onOuterAbort = () => dl.abort();
    if (ac.signal.aborted) dl.abort();
    else ac.signal.addEventListener('abort', onOuterAbort, { once: true });
    const idleMs = downloadIdleTimeoutMs();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => dl.abort(), idleMs);
    };
    try {
      // 多线程只认 GitHub/URL 直链源；咔咔珂源保持单流原机制
      const cfg = this.getDownloadConfig();
      if (resource.origin === 'github' && cfg.multiThread) {
        const probe = await this.probeRemoteSize(downloadUrl);
        const eligible = !!probe
          && probe.acceptRanges
          && probe.total > 0
          && probe.total <= DOWNLOAD_MAX_BYTES
          && (cfg.mode === 'always' || probe.total >= cfg.minSizeMB * 1024 * 1024);
        if (probe && eligible) {
          try {
            buf = await this.downloadRangeParallel(downloadUrl, probe.total, dl.signal, taskId, idleMs, cfg.threads);
          } catch {
            // 取消必须向上抛（不许回退重下）；其余分段失败 → 整体回退单流
            if (taskId && this.installProgress.get(taskId)?.cancelled) throw new StoreInstallCancelledError();
            if (ac.signal.aborted) throw new StoreInstallCancelledError();
            buf = null;
          }
        }
      }

      if (!buf) {
        try {
          let res: Response;
          try {
            touch();
            res = await fetchTextWithProxy(
              downloadUrl,
              { 'User-Agent': 'Kakake-PluginStore/0.1', ...githubAuthHeaders(downloadUrl) },
              idleMs,
              { signal: dl.signal },
            );
            touch();
          } catch (e) {
            if (ac.signal.aborted || (taskId && this.installProgress.get(taskId)?.cancelled)) {
              throw new StoreInstallCancelledError();
            }
            throw classifyFetchError(e);
          }
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(text.trim() || `下载失败 HTTP ${res.status}`);
          }

          const totalHeader = Number(res.headers.get('content-length'));
          const total = Number.isFinite(totalHeader) && totalHeader > 0 ? Math.round(totalHeader) : 0;
          if (taskId) this.patchInstallProgress(taskId, { downloaded: 0, total, phase: 'downloading' });

          // 流式收包：边读边记进度，每收到一块重置空闲计时；总时长不设上限
          const chunks: Buffer[] = [];
          let downloaded = 0;
          if (res.body) {
            const reader = res.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              touch();
              const chunk = Buffer.from(value);
              chunks.push(chunk);
              downloaded += chunk.length;
              if (downloaded > DOWNLOAD_MAX_BYTES) {
                void reader.cancel().catch(() => {});
                throw new Error('下载内容过大');
              }
              if (taskId) this.patchInstallProgress(taskId, { downloaded, total, phase: 'downloading' });
            }
          } else {
            chunks.push(Buffer.from(await res.arrayBuffer()));
            downloaded = chunks[0].length;
          }
          if (taskId) this.patchInstallProgress(taskId, { downloaded, total, phase: 'downloading' });

          buf = Buffer.concat(chunks);
        } catch (e) {
          // fetch 与读包两个阶段都可能被取消/超时打断，统一在这里翻译
          if (taskId && this.installProgress.get(taskId)?.cancelled) throw new StoreInstallCancelledError();
          if (ac.signal.aborted) throw new StoreInstallCancelledError();
          if (e instanceof StoreFetchError) throw e;
          if (e instanceof StoreInstallCancelledError) throw e;
          if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
            throw new StoreFetchError('timeout', STORE_FETCH_MESSAGE.timeout);
          }
          throw e;
        }
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      ac.signal.removeEventListener('abort', onOuterAbort);
      // 安装级 AbortController 要在 install 整体结束时才清，否则解压阶段取消会失效
    }

    if (buf.length < 32) {
      throw new Error('下载内容过小，可能不是有效插件包');
    }

    // sha256 校验（仅当资源声明了 sha256）
    const expected = (resource.sha256 || '').trim().toLowerCase();
    if (expected) {
      const actual = crypto.createHash('sha256').update(buf).digest('hex');
      if (actual !== expected) {
        throw new Sha256MismatchError(
          `安装包校验未通过：期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…，文件可能被篡改或损坏`,
        );
      }
    }

    // Ed25519 离线验签（与在线更新共用公钥环，见 src/update/verify-keys.ts）：
    // 只有同伴 <url>.sig 返回 2xx 且是带非空 keyId + signature 的 JSON 才进入验签；
    // 404、网络异常、以及镜像/自定义源对任意路径回 200 的 HTML 错误页一律按「无签名资源」跳过，
    // 避免「下载 100% 后被错误页当成签名失败」；签名结构齐全但验不过则必须拒绝安装。
    try {
      const sigUrl = `${downloadUrl}.sig`;
      const sigRes = await fetchTextWithProxy(
        sigUrl,
        { 'User-Agent': 'Kakake-PluginStore/0.1', ...githubAuthHeaders(sigUrl) },
        STORE_SIGNATURE_TIMEOUT_MS,
        { signal: AbortSignal.timeout(STORE_SIGNATURE_TIMEOUT_MS) },
      );
      if (sigRes.ok) {
        const sigText = (await sigRes.text()).trim();
        let sigObj: { keyId?: unknown; signature?: unknown } | null = null;
        try { sigObj = JSON.parse(sigText) as { keyId?: unknown; signature?: unknown }; } catch { /* 非 JSON 按无签名处理 */ }
        const keyId = typeof sigObj?.keyId === 'string' ? sigObj.keyId.trim() : '';
        const signature = typeof sigObj?.signature === 'string' ? sigObj.signature.trim() : '';
        if (keyId && signature && !verifyUpdateSignature(buf, signature, keyId)) {
          throw new Error('插件包签名验证失败，已拒绝安装（包体可能被篡改或来源不可信）');
        }
      }
    } catch (e: unknown) {
      // 只吞「取签名文件失败」，验签不通过抛出的错误必须向上传播
      if (e instanceof Error && e.message.includes('签名验证失败')) throw e;
      // 签名文件取不到（404/超时/网络异常）→ 无签名资源，按既有行为继续
    }

    const tmpDir = path.join(PATHS.data, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `store_${id}_${Date.now()}.zip`);
    await fs.promises.writeFile(zipPath, buf);
    return { zipPath, resource };
  }

  /** HEAD 探测远端大小与 Range 支持；任何失败都按「不支持」处理 */
  private async probeRemoteSize(url: string): Promise<{ total: number; acceptRanges: boolean } | null> {
    try {
      const res = await fetchTextWithProxy(
        url,
        { 'User-Agent': 'Kakake-PluginStore/0.1', ...githubAuthHeaders(url) },
        STORE_PROBE_TIMEOUT_MS,
        { method: 'HEAD', signal: AbortSignal.timeout(STORE_PROBE_TIMEOUT_MS) },
      );
      if (!res.ok) return null;
      const len = Number(res.headers.get('content-length'));
      return {
        total: Number.isFinite(len) && len > 0 ? Math.round(len) : 0,
        acceptRanges: (res.headers.get('accept-ranges') || '').toLowerCase().includes('bytes'),
      };
    } catch {
      return null;
    }
  }

  /**
   * Range 并行分段下载进预分配缓冲，固定 4 路。
   * 缓冲按 total 一次分配、运行期不增长（防溢出）；任一分段异常即整体中止，
   * 由调用方回退单流，这里不重试不吞错。
   */
  private async downloadRangeParallel(
    url: string,
    total: number,
    cancelSignal?: AbortSignal,
    taskId?: string,
    idleMs: number = downloadIdleTimeoutMs(),
    parts: number = DEFAULT_DOWNLOAD_THREADS,
  ): Promise<Buffer> {
    const segs = rangeSegments(total, parts);
    const buf = Buffer.allocUnsafe(total);
    const ac = new AbortController();
    const onOuterAbort = () => ac.abort();
    if (cancelSignal) {
      if (cancelSignal.aborted) ac.abort();
      else cancelSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    // 空闲超时（不是总时长）：任一分段持续有字节就续期，只有全体长时间无数据才掐断
    let lastActivity = Date.now();
    const idleCheck = setInterval(() => {
      if (Date.now() - lastActivity > idleMs) ac.abort();
    }, Math.max(50, Math.min(1000, Math.floor(idleMs / 4))));
    idleCheck.unref?.();
    let downloaded = 0;
    const tick = (n: number) => {
      lastActivity = Date.now();
      downloaded += n;
      if (taskId) this.patchInstallProgress(taskId, { downloaded, total, phase: 'downloading' });
    };
    try {
      await Promise.all(
        segs.map(({ start, end }) => this.downloadRangeInto(url, start, end, buf, ac, tick, idleMs)),
      );
    } finally {
      clearInterval(idleCheck);
      if (cancelSignal) cancelSignal.removeEventListener('abort', onOuterAbort);
    }
    return buf;
  }

  /** 单分段：必须 206，恰好写满 [start,end]；多发/少发/空包风暴都算失败 */
  private async downloadRangeInto(
    url: string,
    start: number,
    end: number,
    buf: Buffer,
    ac: AbortController,
    tick: (n: number) => void,
    idleMs: number,
  ): Promise<void> {
    const res = await fetchTextWithProxy(
      url,
      {
        'User-Agent': 'Kakake-PluginStore/0.1',
        ...githubAuthHeaders(url),
        Range: `bytes=${start}-${end}`,
      },
      idleMs,
      { signal: ac.signal },
    );
    if (res.status !== 206 || !res.body) {
      void res.body?.cancel().catch(() => {});
      ac.abort();
      throw new Error(`分段 ${start}-${end} 返回 HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    let pos = start;
    let emptyStreak = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) {
        if (++emptyStreak > 64) {
          ac.abort();
          throw new Error(`分段 ${start}-${end} 空包过多`);
        }
        continue;
      }
      emptyStreak = 0;
      if (pos + value.length > end + 1) {
        ac.abort();
        throw new Error(`分段 ${start}-${end} 越界`);
      }
      Buffer.from(value).copy(buf, pos);
      pos += value.length;
      tick(value.length);
    }
    if (pos !== end + 1) {
      ac.abort();
      throw new Error(`分段 ${start}-${end} 不完整`);
    }
  }

  invalidateCache(): void {
    this.listCache.github = null;
    this.repoMetaCache.clear();
    this.readmeCache.clear();
  }
}

export const pluginStoreService = new PluginStoreService();
