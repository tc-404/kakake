import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import { PATHS } from '../paths.js';
import { configService } from '../core/config.service.js';
import { rootLogger } from '../core/logger.js';
import { pluginAccountService } from './plugin-account.service.js';
import { isKzPluginDir } from './kz-plugin-id.js';
import { extractArchive } from './archive.js';
import {
  pluginStoreService,
  StoreFetchError,
  StoreInstallCancelledError,
} from './plugin-store.service.js';

/**
 * 插件分享：把插件本体（可选携带账号数据）打包成单个 zip，
 * 传到免注册的临时文件存储点，拿到公开下载链接；另一端凭链接下载并自动识别安装。
 *
 * 分享包结构（外层 zip）：
 *   plugin.zip   —— 插件本体（plugins/<id> 的目录内容打包，与「上传安装」的 zip 形态一致）
 *   data.zip     —— 可选；目录结构为 <账号Key>/<插件Id>/...，与 data/ 的账号隔离布局一致
 *   share.json   —— 清单：{ format, pluginId, name, version, kind, mode, hasData, accounts }
 *
 * 只收录有官方公开 API 的存储点；非官方接口（奶牛快传 / AirPortal 等）一律不接，
 * 无契约的接口随时会改，挂进功能里就是埋雷。
 */

/** 上传体积硬上限：插件本体 + 数据远用不到这么大，超过直接拒绝 */
export const SHARE_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/** 下载体积上限：同上 */
const SHARE_DOWNLOAD_MAX_BYTES = 300 * 1024 * 1024;
/**
 * 分享包下载的「停滞超时」：连续这么久没收到任何新数据才中断。
 *
 * 不能用总时长卡：插件包几 MB 到几十 MB，慢速但持续的下载（实测 Filebin 只有
 * 30–50 KB/s）会被 2 分钟的 API 超时误杀，包还没下完就报「下载超时」。
 * 只要数据还在流动就一直等，真正卡死（90 秒零字节）才放弃。
 */
const SHARE_DOWNLOAD_STALL_MS = 90_000;
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const UA = 'kakake-plugin-share/1.0';

export type ShareProviderId = 'filebin' | 'file48' | 'tempsh';

export interface ShareProvider {
  id: ShareProviderId;
  name: string;
  host: string;
  maxBytesLabel: string;
  /** 双语文案：前端按当前语言取 */
  retention: { zh: string; en: string };
  maxBytes: number;
  /** 卡片上的补充说明（双语） */
  note?: { zh: string; en: string };
}

/**
 * 临时存储点清单（2026-12-05 实测）。
 *
 * 只保留能完整走通「压缩包上传 → 下载 → 解包」的源：
 *  - Uguu：国内直连不通，3 小时过期，扩展名白名单拉黑 zip；
 *  - TmpFiles：上传能通，下载直链要抓查看页 token，改版即失效，1 小时过期；
 *  - tmpfile.link：小文件能传，真实 zip 上传 502「Failed to store uploaded file」；
 *  - temp.sh 下载要 POST 表单（页面按钮），导入端已按域名处理。
 *
 * 三个源都通过真实 zip 上传 + 下载校验，按保留期从长到短排列，失败自动换下一个。
 */
export const SHARE_PROVIDERS: ShareProvider[] = [
  {
    id: 'filebin',
    name: 'Filebin',
    host: 'filebin.net',
    maxBytesLabel: '2 GB',
    retention: { zh: '7 天', en: '7 days' },
    maxBytes: 2 * 1024 * 1024 * 1024,
    note: {
      zh: '匿名上传，链接即下载地址',
      en: 'Anonymous upload; the link downloads directly',
    },
  },
  {
    id: 'file48',
    name: 'File48',
    host: 'file48.com',
    maxBytesLabel: '10 GB',
    retention: { zh: '48 小时', en: '48 hours' },
    maxBytes: 10 * 1024 * 1024 * 1024,
    note: {
      zh: '上传返回直链，48 小时后自动删除',
      en: 'Returns a direct link; auto-deletes after 48 hours',
    },
  },
  {
    id: 'tempsh',
    name: 'Temp.sh',
    host: 'temp.sh',
    maxBytesLabel: '10 GB',
    retention: { zh: '3 天', en: '3 days' },
    maxBytes: 10 * 1024 * 1024 * 1024,
    note: {
      zh: '浏览器打开后点页面按钮下载（导入端已自动处理）',
      en: 'Open in a browser and click the page button (handled automatically on import)',
    },
  },
];

export interface ShareAccountInfo {
  key: string;
  label: string;
}

export interface SharePackageResult {
  ok: boolean;
  url?: string;
  provider?: ShareProviderId;
  size?: number;
  message: string;
}

/* ─────────────────────────── 账号清单 ─────────────────────────── */

/** 枚举「用过这个插件」的账号：以 data/<账号>/<插件Id> 的存在为痕迹 */
export function listShareAccounts(pluginId: string): {
  accounts: ShareAccountInfo[];
  single: boolean;
  hasAny: boolean;
} {
  const id = String(pluginId || '').trim();
  const seen = new Map<string, string>();
  if (id) {
    // 扩展插件没有账号层：data/<插件Id> 存在即视为有数据，用插件 ID 占位账号键
    if (isExtensionPlugin(id)) {
      const dir = path.resolve(PATHS.data, id);
      const exists = dir.startsWith(path.resolve(PATHS.data) + path.sep)
        && fs.existsSync(dir)
        && fs.statSync(dir).isDirectory();
      return exists
        ? { accounts: [{ key: id, label: '扩展插件数据（无账号）' }], single: true, hasAny: true }
        : { accounts: [], single: false, hasAny: false };
    }
    for (const conn of configService.getConnections().connections) {
      const key = pluginAccountService.resolveAccountKey(conn);
      if (!key || seen.has(key)) continue;
      seen.set(key, conn.name ? `${conn.name}（${key}）` : key);
    }
  }
  const accounts: ShareAccountInfo[] = [];
  for (const [key, label] of seen) {
    if (hasDataDir(key, id)) accounts.push({ key, label });
  }
  // 未绑定账号时期写入的数据（data/tmp/<插件Id>）也算一份痕迹
  if (id && hasDataDir('tmp', id)) {
    accounts.push({ key: 'tmp', label: '未绑定账号（临时数据）' });
  }
  return { accounts, single: accounts.length === 1, hasAny: accounts.length > 0 };
}

function hasDataDir(accountKey: string, pluginId: string): boolean {
  const dir = path.resolve(PATHS.data, accountKey, pluginId);
  // 边界断言：账号键/插件 ID 一旦被构造成上跳写法，这里直接判无
  if (!dir.startsWith(path.resolve(PATHS.data) + path.sep)) return false;
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
}

/**
 * 扩展插件（kz-plugin-*）不绑任何连接，数据直接落在 data/<插件Id>，没有账号层。
 * 分享/还原全程仍沿用「账号 Key」这一栏，用**插件 ID 本身**占位：
 * 数据包顶层目录就是插件 ID，还原时按顶层目录名对拷，正好落回 data/<插件Id>。
 */
function isExtensionPlugin(pluginId: string): boolean {
  return isKzPluginDir(pluginId);
}

/** 分享用的数据目录：扩展插件无账号层，普通插件为 data/<账号>/<插件Id> */
function shareDataDir(pluginId: string, accountKey: string): string {
  return isExtensionPlugin(pluginId)
    ? path.resolve(PATHS.data, pluginId)
    : path.resolve(PATHS.data, accountKey, pluginId);
}

/** data/ 下真实存在的顶层账号目录名（上传端白名单的依据，与还原端同一口径） */
function listDataAccountKeys(): Set<string> {
  try {
    return new Set(
      fs
        .readdirSync(PATHS.data, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    );
  } catch {
    return new Set();
  }
}

/**
 * 上传端账号白名单：只接受 data/ 下真实存在的目录名（外加 'tmp' 未绑定账号痕迹），
 * 拒绝 `..`、路径分隔符、盘符等一切可疑写法——还原端白名单防写入，这里防读取越界。
 */
function sanitizeUploadAccounts(accounts: unknown, pluginId: string): string[] {
  const known = listDataAccountKeys();
  const out: string[] = [];
  // 扩展插件：只认插件 ID 这一个占位键，且 data/<插件Id> 必须真实存在
  if (isExtensionPlugin(pluginId)) {
    const selected = (Array.isArray(accounts) ? accounts : []).map((a) => String(a ?? '').trim());
    if (!selected.includes(pluginId)) return [];
    const dir = shareDataDir(pluginId, pluginId);
    if (!dir.startsWith(path.resolve(PATHS.data) + path.sep)) return [];
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? [pluginId] : [];
  }
  for (const raw of Array.isArray(accounts) ? accounts : []) {
    const key = String(raw ?? '').trim();
    if (!key) continue;
    if (/[\\/]|\.\.|:|[\0-\x1f]/.test(key)) continue;
    if (key !== 'tmp' && !known.has(key)) continue;
    if (!hasDataDir(key, pluginId)) continue;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/** 递归统计目录体积；跳过符号链接，条目数超限即中止（防异常目录拖死上传） */
function dirSizeSafe(dir: string, maxEntries = 20_000): { bytes: number; entries: number } {
  let bytes = 0;
  let entries = 0;
  const walk = (p: string): void => {
    if (entries > maxEntries) throw new Error('目录条目过多');
    for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
      entries += 1;
      const full = path.join(p, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        bytes += fs.statSync(full).size;
        if (entries > maxEntries) throw new Error('目录条目过多');
      }
    }
  };
  walk(dir);
  return { bytes, entries };
}

/** 数据包体积硬上限：与上传端点 200MB 量级对齐，超出直接拒绝 */
const SHARE_DATA_DIR_MAX_BYTES = 200 * 1024 * 1024;

/* ─────────────────────────── 打包上传 ─────────────────────────── */

interface ShareMeta {
  pluginId: string;
  name: string;
  version?: string;
  kind: string;
}

/**
 * 打包并上传：外层 zip = plugin.zip + data.zip（可选）+ share.json。
 * staging 全部放在 data/tmp 里，用完即删，任何一步失败都不留垃圾。
 */
export async function buildAndUploadSharePackage(opts: {
  pluginPath: string;
  meta: ShareMeta;
  providerId: ShareProviderId | 'auto';
  mode: 'plugin' | 'plugin_data';
  accounts: string[];
  /** 上传进度账的 taskId：前端轮询 /api/plugin-store/install/progress 取百分比与速度 */
  taskId?: string;
}): Promise<SharePackageResult> {
  // 指定了源就优先它，失败后按清单顺序继续兜底；auto 直接按清单顺序
  const ordered = opts.providerId === 'auto'
    ? [...SHARE_PROVIDERS]
    : [
        ...SHARE_PROVIDERS.filter((p) => p.id === opts.providerId),
        ...SHARE_PROVIDERS.filter((p) => p.id !== opts.providerId),
      ];
  if (ordered.length === 0) return { ok: false, message: '未知的上传源' };

  const stamp = Date.now().toString(36);
  const workDir = path.join(PATHS.tmp, `share-${stamp}`);
  const outZipPath = path.join(PATHS.tmp, `share-${stamp}.zip`);
  const pluginZipPath = path.join(workDir, 'plugin.zip');
  const dataZipPath = path.join(workDir, 'data.zip');

  try {
    fs.mkdirSync(workDir, { recursive: true });

    // 1. 插件本体：目录内容打到 zip 根（与上传安装的包形态一致，导入端不用特判）
    const pluginZip = new AdmZip();
    pluginZip.addLocalFolder(opts.pluginPath);
    pluginZip.writeZip(pluginZipPath);

    // 2. 数据包（可选）：<账号Key>/<插件Id>/...，还原时按顶层目录对号入座
    const wantedAccounts = opts.mode === 'plugin_data'
      ? sanitizeUploadAccounts(opts.accounts, opts.meta.pluginId)
      : [];
    const hasData = wantedAccounts.length > 0;
    if (opts.mode === 'plugin_data' && !hasData) {
      return { ok: false, message: '选了「插件+数据」，但所选账号下没有该插件的数据目录' };
    }
    if (hasData) {
      let dataBytes = 0;
      for (const key of wantedAccounts) {
        dataBytes += dirSizeSafe(shareDataDir(opts.meta.pluginId, key)).bytes;
      }
      if (dataBytes > SHARE_DATA_DIR_MAX_BYTES) {
        return {
          ok: false,
          message: `数据共 ${(dataBytes / 1024 / 1024).toFixed(1)} MB，超出分享导入的数据上限（${Math.round(SHARE_DATA_DIR_MAX_BYTES / 1024 / 1024)} MB）`,
        };
      }
      const dataZip = new AdmZip();
      const extension = isExtensionPlugin(opts.meta.pluginId);
      for (const key of wantedAccounts) {
        // 包内必须保留 <账号>/<插件Id>/ 两级结构：
        // 源数据在 data/<账号>/<插件Id>/，还原时按顶层账号目录对拷回 data/，
        // 丢了插件层文件就会落到 data/<账号>/ 根下，插件自己找不到。
        // 扩展插件没有账号层（data/<插件Id>），包内就只剩插件 ID 这一级。
        dataZip.addLocalFolder(
          shareDataDir(opts.meta.pluginId, key),
          extension ? opts.meta.pluginId : `${key}/${opts.meta.pluginId}`,
        );
      }
      dataZip.writeZip(dataZipPath);
    }

    // 3. 外层容器：share.json 一并写进 staging（统一 zip，现有源都收）
    const shareInfo = {
      format: 1,
      pluginId: opts.meta.pluginId,
      name: opts.meta.name,
      version: opts.meta.version ?? '',
      kind: opts.meta.kind,
      mode: opts.mode,
      hasData,
      accounts: wantedAccounts,
      sharedAt: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(workDir, 'share.json'),
      JSON.stringify(shareInfo, null, 2),
      'utf8',
    );
    const outer = new AdmZip();
    outer.addLocalFile(pluginZipPath);
    if (hasData) outer.addLocalFile(dataZipPath);
    outer.addFile('share.json', Buffer.from(JSON.stringify(shareInfo, null, 2), 'utf8'));
    outer.writeZip(outZipPath);

    const size = fs.statSync(outZipPath).size;
    // 打包完成、开始上传时才建账：前端在上传阶段轮询这个 taskId
    if (opts.taskId) pluginStoreService.beginInstallProgress(opts.taskId, size);

    // 4. 上传：按顺序试，第一个成功就返回。单个源失败只记原因，不中断后续
    const failures: string[] = [];
    for (const provider of ordered) {
      if (size > Math.min(provider.maxBytes, SHARE_UPLOAD_MAX_BYTES)) {
        failures.push(`${provider.name}：超出体积上限（${provider.maxBytesLabel}）`);
        continue;
      }
      try {
        const url = await uploadToProvider(
          provider,
          outZipPath,
          shareFileNameFor(opts.meta.pluginId),
          (sent) => {
            if (opts.taskId) pluginStoreService.reportInstallProgress(opts.taskId, sent, size);
          },
        );
        rootLogger.info(`[插件分享] ${opts.meta.pluginId} → ${provider.name}: ${url}`);
        return { ok: true, url, provider: provider.id, size, message: 'ok' };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        failures.push(`${provider.name}：${msg}`);
        rootLogger.warn(`[插件分享] 上传失败（${provider.name}）: ${msg}`);
      }
    }
    return { ok: false, message: `所有上传源均失败：${failures.join('；')}` };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    const cause = e instanceof Error && e.cause
      ? ` cause=${JSON.stringify({ code: (e.cause as { code?: string }).code, message: (e.cause as { message?: string }).message })}`
      : '';
    rootLogger.warn(`[插件分享] 打包/上传失败: ${msg}${cause}`);
    return { ok: false, message: `上传失败：${msg}` };
  } finally {
    if (opts.taskId) pluginStoreService.clearInstallProgress(opts.taskId);
    for (const p of [workDir, outZipPath]) {
      if (fs.existsSync(p)) {
        try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
}

/** 上传流分块大小：256 KB 报一次进度，10 MB 包约 40 次，足够顺滑 */
const UPLOAD_CHUNK_BYTES = 256 * 1024;

/**
 * 把整包缓冲包成可读流：undici 按背压拉取，每块入队时回报已读字节。
 * fetch 本身不暴露「已发送字节」，这是 Node 侧最接近真实进度的做法。
 */
function makeUploadStream(
  buf: Buffer,
  onProgress?: (sent: number) => void,
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= buf.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, buf.length);
      controller.enqueue(buf.subarray(offset, end));
      offset = end;
      onProgress?.(offset);
    },
  });
}

/**
 * 上传文件名只保留 ASCII。
 *
 * HTTP header 的值必须是 ByteString（0–255），中文插件 ID 拼进 `filename` header 后，
 * fetch 会直接抛 `Cannot convert argument to a ByteString ...`。URL 路径虽然能
 * percent-encode，但 header 不行；统一换成 ASCII 最省事，插件真实 ID 在 share.json 里。
 */
function shareFileNameFor(pluginId: string): string {
  const cleaned = String(pluginId || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  // 纯中文 ID 会清洗成空串：用短哈希兜底，避免所有中文插件都叫 plugin-share.zip
  const stem = cleaned || `plugin-${createHash('sha1').update(String(pluginId || '')).digest('hex').slice(0, 6)}`;
  return `${stem}-share.zip`;
}

/**
 * 手搓 multipart/form-data 包体（单文件、字段名 file）。
 *
 * 不用 FormData 是因为它内部自成一棵流，外面包不了进度统计；这里拼成 Buffer
 * 后仍走 makeUploadStream，三个源都能报上传进度，且 Content-Length 可显式给。
 */
function makeMultipartBody(buf: Buffer, fileName: string): { body: Buffer; contentType: string } {
  const boundary = `----kakake${randomBytes(8).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n`
    + `Content-Type: application/zip\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([head, buf, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function uploadToProvider(
  provider: ShareProvider,
  filePath: string,
  fileName: string,
  onProgress?: (sent: number) => void,
): Promise<string> {
  const buf = await fs.promises.readFile(filePath);
  const mime = 'application/zip';
  const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);

  switch (provider.id) {
    case 'filebin': {
      // Filebin 的 bin id 自己生成，POST 到 /<bin>/<文件名> 即上传；下载加 ?download=1
      // 直接回文件本体，否则浏览器打开的是它的查看页（HTML 外壳）。
      const bin = `kakake-${randomBytes(8).toString('hex')}`;
      const url = `https://filebin.net/${bin}/${encodeURIComponent(fileName)}`;
      const res = await fetch(url, {
        method: 'POST',
        body: makeUploadStream(buf, onProgress),
        // 流式 body 必须显式声明 half duplex（Node fetch 的额外要求）
        duplex: 'half',
        headers: {
          'Content-Type': mime,
          'User-Agent': UA,
          'Accept': 'application/json',
          'filename': fileName,
          // 流式 body 默认走 chunked，Filebin 会回 411；显式给长度
          'Content-Length': String(buf.length),
        },
        signal,
      } as RequestInit & { duplex: 'half' });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      // Filebin 的 201 响应里带 file.bytes；用它校验落盘大小，
      // 不再 HEAD 下载地址——那个地址对非 curl/wget UA 会回查看页 HTML。
      const info = await res.json().catch(() => null) as
        | { file?: { bytes?: number } }
        | null;
      const uploaded = Number(info?.file?.bytes ?? 0);
      if (uploaded !== buf.length) {
        throw new Error(`上传后校验失败：服务端记录 ${uploaded} 字节，本地 ${buf.length} 字节`);
      }
      return `${url}?download=1`;
    }
    case 'file48':
    case 'tempsh': {
      // 两家都是「POST multipart → 纯文本 URL」；下载方式不同，见 downloadSharePackage
      const endpoint = provider.id === 'file48'
        ? 'https://file48.com'
        : 'https://temp.sh/upload';
      const { body, contentType } = makeMultipartBody(buf, fileName);
      const res = await fetch(endpoint, {
        method: 'POST',
        body: makeUploadStream(body, onProgress),
        duplex: 'half',
        headers: {
          'Content-Type': contentType,
          'User-Agent': UA,
          'Content-Length': String(body.length),
        },
        signal,
      } as RequestInit & { duplex: 'half' });
      const text = (await res.text()).trim();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      if (!/^https:\/\//.test(text)) throw new Error(`响应不是链接：${text.slice(0, 120)}`);
      return text;
    }
    default:
      throw new Error('未知的上传源');
  }
}

/* ─────────────────────────── 下载导入 ─────────────────────────── */

export interface DownloadedShare {
  /** 是否为「插件+数据」分享包（含 share.json）；否则按普通插件 zip 处理 */
  isShare: boolean;
  shareInfo?: {
    pluginId: string;
    name: string;
    version?: string;
    kind?: string;
    hasData: boolean;
    accounts: string[];
  };
  /** 交给 importFromZip 的插件包路径（分享包时是内层 plugin.zip） */
  pluginZipPath: string;
  /** 下载的原始压缩包（importFromZip 会把它删掉） */
  extractedDir: string;
  downloadedPath: string;
}

/** 从用户粘贴的文本里取第一个 http(s) 链接 */
export function extractFirstUrl(text: string): string | null {
  const m = /https?:\/\/[^\s"'<>)\]]+/i.exec(String(text || ''));
  return m ? m[0] : null;
}

/**
 * SSRF 防护：链接导入会让后端发起请求，必须把目标限定在公网 http(s)。
 * 实现收敛在 core/public-url.ts（头像抓取等功能共用同一套判定）。
 */
export { assertPublicHttpUrl } from '../core/public-url.js';
import { assertPublicHttpUrl } from '../core/public-url.js';

/**
 * 下载 + 解压 + 识别。插件本体的导入与注册由控制器做（要用 kakakeApp），
 * 这里只负责把包拿到手、认出是不是分享包。
 */
export async function downloadSharePackage(text: string, taskId?: string): Promise<DownloadedShare> {
  const raw = extractFirstUrl(text);
  if (!raw) throw new Error('没有识别到链接：请粘贴分享链接或插件包的直链');
  const url = assertPublicHttpUrl(raw);

  const stamp = Date.now().toString(36);
  const extractedDir = path.join(PATHS.tmp, `share-ex-${stamp}`);

  // 流式下载，带 taskId 记账（复用商城安装的进度/取消通道）；取消共用一颗控制器，
  // 超时改成「停滞」判定：每收到一块数据就重置计时，慢速下载不会因为总时长被判死
  const ac = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const bumpStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => ac.abort(), SHARE_DOWNLOAD_STALL_MS);
  };
  bumpStall();
  if (taskId) pluginStoreService.registerInstallAbort(taskId, ac);
  let buf: Buffer;
  try {
    // Filebin 只对 curl / wget 类 UA 直接回文件本体；浏览器或自定义 UA 拿到的是
    // 查看页 HTML（1900 字节左右），当 zip 解会直接报「不是压缩包」。
    const ua = url.hostname === 'filebin.net' || url.hostname.endsWith('.filebin.net')
      ? 'curl/8.5.0'
      : UA;
    // Temp.sh 的下载是页面上的一个表单按钮：GET 只回查看页，POST 同一地址才给文件
    const isTempSh = url.hostname === 'temp.sh';
    const res = await fetch(url, {
      method: isTempSh ? 'POST' : 'GET',
      headers: { 'User-Agent': ua },
      signal: ac.signal,
      redirect: 'follow',
    });
    // 重定向的最终落点也要过一遍内网检查，防止「公网链接 302 到内网」绕过
    if (res.url && res.url !== url.toString()) assertPublicHttpUrl(res.url);
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || '0');
    const total = len > 0 ? Math.round(len) : 0;
    if (len > SHARE_DOWNLOAD_MAX_BYTES) throw new Error(`文件过大（${(len / 1024 / 1024).toFixed(1)} MB），超出分享导入上限`);
    if (taskId) pluginStoreService.beginInstallProgress(taskId, total);

    const chunks: Buffer[] = [];
    let downloaded = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bumpStall();
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        downloaded += chunk.length;
        if (downloaded > SHARE_DOWNLOAD_MAX_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error('文件过大，超出分享导入上限');
        }
        if (taskId) pluginStoreService.reportInstallProgress(taskId, downloaded, total);
      }
    } else {
      chunks.push(Buffer.from(await res.arrayBuffer()));
      downloaded = chunks[0].length;
    }
    buf = Buffer.concat(chunks);
  } catch (e) {
    // 取消/超时都发生在读包阶段，统一在这里翻译成各自的语义
    if (taskId && pluginStoreService.getInstallProgress(taskId)?.cancelled) throw new StoreInstallCancelledError();
    if (e instanceof StoreInstallCancelledError) throw e;
    if (e instanceof Error && e.name === 'AbortError') {
      throw new StoreFetchError('timeout', '下载超时，请检查链接或网络后重试');
    }
    throw e;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (taskId) pluginStoreService.clearInstallAbort(taskId);
  }
  if (!buf.length) throw new Error('下载到的文件是空的');

  // 扩展名跟随魔数：gzip 家族必须落成 .tar.gz（detectArchiveType 靠扩展名区分
  // targz 与普通 gz），否则下载一个 .tar.gz 插件包会被当成单文件 gz 解错
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const downloadedPath = path.join(PATHS.tmp, `share-dl-${stamp}${isGzip ? '.tar.gz' : '.zip'}`);
  fs.writeFileSync(downloadedPath, buf);

  try {
    fs.mkdirSync(extractedDir, { recursive: true });
    await extractArchive(downloadedPath, extractedDir);
  } catch (e) {
    cleanup(extractedDir);
    try { fs.unlinkSync(downloadedPath); } catch { /* ignore */ }
    throw e instanceof Error ? e : new Error(String(e));
  }

  // 识别分享包：share.json 在根目录或单层子目录里
  const info = readShareInfo(extractedDir);
  if (info) {
    const pluginZip = path.join(info.dir, 'plugin.zip');
    if (!fs.existsSync(pluginZip)) {
      cleanup(extractedDir);
      try { fs.unlinkSync(downloadedPath); } catch { /* ignore */ }
      throw new Error('分享包缺 plugin.zip，结构无效');
    }
    return {
      isShare: true,
      shareInfo: {
        pluginId: String(info.json.pluginId || ''),
        name: String(info.json.name || info.json.pluginId || ''),
        version: info.json.version ? String(info.json.version) : undefined,
        kind: info.json.kind ? String(info.json.kind) : undefined,
        hasData: info.json.hasData === true && fs.existsSync(path.join(info.dir, 'data.zip')),
        accounts: Array.isArray(info.json.accounts) ? info.json.accounts.map(String) : [],
      },
      pluginZipPath: pluginZip,
      extractedDir,
      downloadedPath,
    };
  }

  // 普通插件 zip：直接交给 importFromZip
  return { isShare: false, pluginZipPath: downloadedPath, extractedDir, downloadedPath };
}

function readShareInfo(extractedDir: string): { dir: string; json: Record<string, unknown> } | null {
  for (const dir of [extractedDir, firstSubDir(extractedDir)]) {
    if (!dir) continue;
    const p = path.join(dir, 'share.json');
    if (!fs.existsSync(p)) continue;
    try {
      const json = JSON.parse(fs.readFileSync(p, 'utf-8')) as Record<string, unknown>;
      if (json && json.format === 1 && json.pluginId) return { dir, json };
    } catch { /* ignore */ }
  }
  return null;
}

function firstSubDir(dir: string): string | null {
  try {
    const sub = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    return sub.length === 1 ? path.join(dir, sub[0]!.name) : null;
  } catch {
    return null;
  }
}

/* ─────────────────────────── 数据暂存与还原 ─────────────────────────── */

const STAGING_ROOT = path.join(PATHS.tmp, 'share-import');
const STAGING_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * 把分享包里的 data.zip 暂存起来，返回 token；导入端确认后再真正落盘。
 *
 * meta 由**导入方**（刚解包完成的真实结果）写入，不取分享包里的自述：
 * 还原端靠它判断「这次导入的到底是不是扩展插件、插件 ID 是什么」。
 */
export function stageDataZip(
  extractedDir: string,
  dataZipRelDir: string,
  meta?: { kind?: string; pluginId?: string },
): string {
  ensureStagingSweeper();
  const src = path.join(extractedDir, dataZipRelDir, 'data.zip');
  if (!fs.existsSync(src)) throw new Error('分享包里没有 data.zip');
  if (stagingTotalBytes() > STAGING_MAX_TOTAL_BYTES) {
    throw new Error('暂存区已满（1 GB），请稍后再试或重启框架清理');
  }
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(STAGING_ROOT, token);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(src, path.join(dir, 'data.zip'));
  if (meta?.pluginId) {
    fs.writeFileSync(
      path.join(dir, 'meta.json'),
      JSON.stringify({ kind: meta.kind ?? '', pluginId: meta.pluginId }, null, 2),
      'utf8',
    );
  }
  pruneStaging();
  return token;
}

/** 读暂存时写入的受信元信息（旧暂存没有这个文件，按普通插件处理） */
function readStagingMeta(token: string): { kind: string; pluginId: string } | null {
  try {
    const raw = fs.readFileSync(path.join(STAGING_ROOT, token, 'meta.json'), 'utf8');
    const j = JSON.parse(raw) as { kind?: unknown; pluginId?: unknown };
    return { kind: String(j?.kind ?? ''), pluginId: String(j?.pluginId ?? '') };
  } catch {
    return null;
  }
}

/** 确认后落盘：data.zip 的顶层目录是账号 Key，逐个还原到 data/<账号>/ 下 */
export async function restoreStagedData(token: string): Promise<{ restored: string[]; failed: string[] }> {
  const safe = String(token || '').replace(/[^a-zA-Z0-9]/g, '');
  const zipPath = path.join(STAGING_ROOT, safe, 'data.zip');
  if (!safe || !fs.existsSync(zipPath)) throw new Error('暂存的数据不存在或已过期，请重新导入');

  // 白名单：只允许还原进「本机连接对应的账号目录」或 tmp。
  // 分享包是别人构造的，顶层目录名不可信任——放行任意目录等于允许
  // 覆盖 data/skills、data/appearance 等框架自有目录（skills 注入尤其危险）。
  const allowed = new Set<string>(['tmp']);
  for (const conn of configService.getConnections().connections) {
    const key = pluginAccountService.resolveAccountKey(conn);
    if (key) allowed.add(key);
  }
  // 扩展插件：包内顶层就是插件 ID，数据要落回 data/<插件Id>。
  // 只认「本次导入真实识别出的那个插件」（meta 由导入方写入，不取分享包自述），
  // 且必须确实装在 plugins/ 下——否则等于允许数据包往 data 根目录乱写。
  const meta = readStagingMeta(safe);
  if (meta?.kind === 'kz'
    && isKzPluginDir(meta.pluginId)
    && fs.existsSync(path.join(PATHS.plugins, meta.pluginId))) {
    allowed.add(meta.pluginId);
  }

  const workDir = path.join(PATHS.tmp, `share-restore-${Date.now().toString(36)}`);
  const restored: string[] = [];
  const failed: string[] = [];
  try {
    fs.mkdirSync(workDir, { recursive: true });
    await extractArchive(zipPath, workDir);
    for (const ent of fs.readdirSync(workDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      // 防御性检查：正常解压不该出现这些，但白名单之外一律不落盘
      if (ent.name.startsWith('.') || ent.name.includes('/') || ent.name.includes('\\')) continue;
      if (!allowed.has(ent.name)) {
        rootLogger.warn(`[插件分享] 数据包里的目录「${ent.name}」不在本机账号白名单内，已跳过还原`);
        continue;
      }
      // 逐文件合并复制而不是整目录 cpSync：目标账号目录常被运行中的框架进程
      // 占用，整目录操作会整批 EIO/EPERM；逐文件 + 重试能把能还原的都还原掉
      const copied = await copyTreeInto(path.join(workDir, ent.name), path.join(PATHS.data, ent.name));
      if (copied.failed.length) {
        failed.push(...copied.failed.map((f) => `${ent.name}/${f}`));
        rootLogger.warn(`[插件分享] 账号 ${ent.name} 有 ${copied.failed.length} 个文件还原失败（可能被进程占用）`);
      }
      if (copied.count > 0) restored.push(ent.name);
    }
    rootLogger.info(`[插件分享] 数据还原完成：${restored.join(', ')}${failed.length ? `（${failed.length} 个文件失败）` : ''}`);
  } finally {
    cleanup(workDir);
    cleanup(path.join(STAGING_ROOT, safe));
  }
  return { restored, failed };
}

/** 把 srcDir 的内容合并进 destDir（逐文件 + 失败重试），返回成功/失败清单 */
async function copyTreeInto(
  srcDir: string,
  destDir: string,
): Promise<{ count: number; failed: string[] }> {
  let count = 0;
  const failed: string[] = [];
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    // 符号链接一律不复制：copyFileSync 会跟随链接读任意文件，这是恶意 data.zip 的任意读通道
    if (ent.isSymbolicLink()) {
      rootLogger.warn(`[插件分享] 还原时跳过符号链接 ${ent.name}`);
      continue;
    }
    const src = path.join(srcDir, ent.name);
    const dest = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      const sub = await copyTreeInto(src, dest);
      count += sub.count;
      failed.push(...sub.failed.map((f) => `${ent.name}/${f}`));
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let done = false;
    for (let attempt = 0; attempt < 6 && !done; attempt++) {
      try {
        fs.copyFileSync(src, dest);
        done = true;
        count += 1;
      } catch (e) {
        const code = e && typeof e === 'object' && 'code' in e ? String((e as { code?: string }).code) : '';
        if (attempt === 5 || !['EPERM', 'EACCES', 'EBUSY', 'EIO'].includes(code)) {
          failed.push(ent.name);
          rootLogger.warn(`[插件分享] 文件还原失败 ${dest}: ${e instanceof Error ? e.message : e}`);
        } else {
          await new Promise<void>((r) => setTimeout(r, 120 * (attempt + 1)));
        }
      }
    }
  }
  return { count, failed };
}

/** 清掉超过 2 小时没人认领的暂存数据 */
function pruneStaging(): void {
  if (!fs.existsSync(STAGING_ROOT)) return;
  const now = Date.now();
  for (const ent of fs.readdirSync(STAGING_ROOT, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(STAGING_ROOT, ent.name);
    try {
      if (now - fs.statSync(dir).mtimeMs > STAGING_TTL_MS) cleanup(dir);
    } catch { /* ignore */ }
  }
}

/** staging 总量硬上限：TTL 内反复导入可堆任意多份 data.zip，超限拒绝新的暂存 */
const STAGING_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

function stagingTotalBytes(): number {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(STAGING_ROOT, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      total += dirSizeSafe(path.join(STAGING_ROOT, ent.name), 5000).bytes;
    }
  } catch { /* ignore */ }
  return total;
}

let stagingSweepStarted = false;

/** 定时兜底：pruneStaging 原本只在下一次 stageDataZip 时被调用，没人再来就一直占着磁盘 */
function ensureStagingSweeper(): void {
  if (stagingSweepStarted) return;
  stagingSweepStarted = true;
  try {
    pruneStaging();
  } catch { /* ignore */ }
  const timer = setInterval(() => {
    try {
      pruneStaging();
    } catch { /* ignore */ }
  }, 30 * 60_000);
  timer.unref?.();
}

function cleanup(dir: string): void {
  if (dir && fs.existsSync(dir)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
