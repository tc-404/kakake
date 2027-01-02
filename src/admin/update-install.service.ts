import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { PATHS } from '../paths.js';
import { rootLogger } from '../core/logger.js';
import { githubAuthHeaders } from '../core/github-token.js';
import { readJsonSafe, writeJsonAtomic } from '../storage/atomic-file.js';
import { getFrameworkVersion } from './agreement.service.js';
import { compareReleaseVersions, REPO, mirrorPrefixFor, pickAndroidApkAsset } from './update-check.service.js';
import { detectEdition, currentPlatformToken, getLaunchModeInfo, isAndroidRuntime, type Edition } from './launch-mode.js';
import { verifyUpdateSignatureDigest } from '../update/verify-keys.js';

/**
 * 在线更新「下载 + 校验 + 暂存」：流式下载到 data/update-staging，边下边算 sha256，
 * 验签（Ed25519 + Release digest + gzip 头）后写 update-pending.json。全程不替换现有文件。
 * 真正的解压 / 替换 / 重启由外层启动器调用 scripts/apply-update.mjs 完成。
 * 约束：单飞、流式哈希、体积上限、超时 / 停顿看门狗、失败清理、无重试风暴。
 */

/** 包体硬上限：便携包约 40~50MB，留足冗余，超过即判为异常 */
const MAX_ARCHIVE_BYTES = 400 * 1024 * 1024;
/** 流式下载的临时文件名：无签名失败时保留在暂存目录，供用户确认后直接复用 */
const PART_NAME = 'download.part';
/** 连接建立超时 */
const CONNECT_TIMEOUT_MS = 20_000;
/** 停顿看门狗：超过该时长无新数据即中止下载 */
const STALL_TIMEOUT_MS = 60_000;
/**
 * 期望包体（估）：镜像代理常以 chunked 回包（无 Content-Length），进度只好按它
 * 铺一条渐近曲线。包体大小随版本浮动，取中庸值——曲线只求平滑单调，不追求精确。
 */
const DOWNLOAD_SIZE_ESTIMATE = 96 * 1024 * 1024;

type InstallPhase =
  | 'idle'
  | 'resolving'
  | 'downloading'
  | 'verifying'
  | 'staged'
  | 'error';

type PendingManifest = {
  tag: string;
  version: string;
  edition: Edition;
  platform: string;
  /** 'zip' | 'tar.gz' | 'apk' */
  format: 'zip' | 'tar.gz' | 'apk';
  /** 相对项目根目录的暂存包路径（apply-update 以根目录为 cwd） */
  archiveRel: string;
  /** Android APK 更新：已复制到公共下载目录的绝对路径，供通知点击安装 */
  publicPath?: string;
  /** 十六进制 sha256；源码包无官方 digest 时为空串 */
  sha256: string;
  assetName: string;
  createdAt: string;
};

type InstallJob = {
  phase: InstallPhase;
  tag: string;
  version: string;
  edition: Edition;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  message: string;
  error: string;
  /** 机器可读错误码（如 unsigned_source_update），前端据此弹「自担风险继续」确认 */
  errorCode: string;
  startedAt: string;
  finishedAt: string;
};

/**
 * 源码包无官方签名时的暂存清单：包已经完整下载并通过格式校验，只差用户点头。
 * 它持久化到磁盘（而非内存 job），因此进程重启 / 页面刷新后仍能复用同一个包，
 * 避免用户确认风险时把同一个 tarball 再下载一遍。
 */
type UnsignedPending = {
  tag: string;
  version: string;
  edition: Edition;
  platform: string;
  format: 'zip' | 'tar.gz' | 'apk';
  /** 下载时流式算出的 sha256（源码包无官方 digest，仅作记录） */
  sha256: string;
  assetName: string;
  /** 用户发起下载时选的镜像，确认时沿用，刷新页面也不丢 */
  mirrorId: string | null;
  createdAt: string;
};

let job: InstallJob | null = null;
let inflight = false;
let cancelRequested = false;

/** 源码包缺签名：需要用户显式确认自担风险才允许继续 */
class UnsignedSourceUpdateError extends Error {
  readonly code = 'unsigned_source_update';
  constructor() {
    super('源码更新包没有可验证的官方签名，无法确认未被篡改。包已下载完成，如仍要继续，请点击「了解风险，强制安装」直接应用');
    this.name = 'UnsignedSourceUpdateError';
  }
}

/** 版本号三元组比较；解析失败返回 null（无法判断时放行，由签名/摘要把关） */
function parseSemver(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(v || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function rmrf(p: string): void {
  try {
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* 清理失败不致命，下一轮再扫 */
  }
}

/** 只读文件前 n 个字节（复用已下载包时校验格式魔数，避免把整包读进内存） */
function readHead(p: string, n = 2): Buffer {
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(n);
    const bytes = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

/** 流式重算本地文件 sha256（复用包时确认文件未被截断 / 替换，不走网络） */
async function hashFile(p: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(p)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * 启动时清扫无主暂存：没有有效 pending 清单、也没有待确认的已下载包时，删掉整个暂存目录。
 * 待确认包（update-unsigned-pending.json + download.part）是用户确认风险后要直接复用的，
 * 不能当残留清掉，否则又得重新下载一遍。
 */
export function sweepStaleStaging(): void {
  try {
    // Android 版先清「已安装完成」的待应用记录，否则会被下面的保留逻辑一直留着
    cleanupAppliedAndroidPending();
    if (!fs.existsSync(PATHS.updateStaging)) return;
    const hasPending = fs.existsSync(PATHS.updatePending);
    const unsigned = readUnsignedPending();
    const keepUnsignedPart = !!unsigned && fs.existsSync(path.join(PATHS.updateStaging, PART_NAME));
    if (!hasPending && !keepUnsignedPart) {
      rmrf(PATHS.updateStaging);
      rmrf(PATHS.updateUnsignedPending);
      return;
    }
    const keep = new Set<string>();
    if (hasPending) {
      const manifest = readPending();
      if (manifest) keep.add(path.basename(manifest.archiveRel));
    }
    if (keepUnsignedPart) keep.add(PART_NAME);
    for (const name of fs.readdirSync(PATHS.updateStaging)) {
      if (!keep.has(name)) rmrf(path.join(PATHS.updateStaging, name));
    }
    // 标记还在但包没了：标记已失效，清掉避免确认时误判
    if (unsigned && !keepUnsignedPart) rmrf(PATHS.updateUnsignedPending);
  } catch (e) {
    rootLogger.warn(`[update] 清扫暂存失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

function readPending(): PendingManifest | null {
  return readJsonSafe<PendingManifest | null>(PATHS.updatePending, null, { label: 'update-pending.json' });
}

function writePending(m: PendingManifest): void {
  writeJsonAtomic(PATHS.updatePending, m, { trailingNewline: true });
}

/**
 * Android 版「安装即生效」：用户通过系统安装器装完新版 APK 后，data/update-pending.json
 * 仍留在公共目录（/storage/emulated/0/kakake/data，卸载重装/版本升级都不清），
 * 导致每次启动都弹「新版本已就绪，请重启」——而 Android 上根本没有重启这一步。
 * 启动时（以及读取待应用状态时）若待应用版本 <= 当前运行版本，说明已经装上了：
 * 清掉清单、暂存副本与下载目录里的安装包，后续启动不再弹窗。
 */
function cleanupAppliedAndroidPending(): void {
  if (!isAndroidRuntime()) return;
  const m = readPending();
  if (!m) return;
  const cur = getFrameworkVersion();
  if (compareReleaseVersions(m.version, cur) > 0) return; // 尚未安装，保留待安装记录
  rootLogger.info(`[update] Android 当前已运行 v${cur}（待应用记录为 v${m.version}），清理已安装的更新记录`);
  rmrf(PATHS.updatePending);
  rmrf(PATHS.updateUnsignedPending);
  rmrf(PATHS.updateStaging);
  if (m.publicPath) {
    try { fs.rmSync(m.publicPath, { force: true }); } catch { /* 删不掉不影响流程 */ }
  }
}

function readUnsignedPending(): UnsignedPending | null {
  return readJsonSafe<UnsignedPending | null>(PATHS.updateUnsignedPending, null, {
    label: 'update-unsigned-pending.json',
  });
}

function writeUnsignedPending(m: UnsignedPending): void {
  writeJsonAtomic(PATHS.updateUnsignedPending, m, { trailingNewline: true });
}

/** 等待用户确认的包是否还完整可用：同 tag / 同版本形态 / 文件仍在 */
function reusableUnsigned(tag: string, edition: Edition): UnsignedPending | null {
  const m = readUnsignedPending();
  if (!m || m.tag !== tag || m.edition !== edition) return null;
  if (!fs.existsSync(path.join(PATHS.updateStaging, PART_NAME))) return null;
  return m;
}

/** 供 UI：是否已有暂存好、待重启应用的更新 */
export function getPendingUpdate(): {
  tag: string; version: string; edition: Edition;
  format: 'zip' | 'tar.gz' | 'apk'; publicPath?: string;
} | null {
  // Android 上已装完的待应用记录在这里顺手清掉（启动清理之外的双保险）
  cleanupAppliedAndroidPending();
  const m = readPending();
  if (!m) return null;
  return { tag: m.tag, version: m.version, edition: m.edition, format: m.format, publicPath: m.publicPath };
}

/** 取消暂存并清理（若已 staged 也允许撤销） */
export function cancelInstall(): { ok: boolean } {
  cancelRequested = true;
  if (!inflight) {
    // 没有进行中的任务：清掉已暂存的 pending 和等待确认的无签名包
    rmrf(PATHS.updatePending);
    rmrf(PATHS.updateUnsignedPending);
    rmrf(PATHS.updateStaging);
    if (job && (job.phase === 'staged' || job.errorCode === 'unsigned_source_update')) job = null;
  }
  return { ok: true };
}

type ResolvedTarget = {
  url: string;
  format: 'zip' | 'tar.gz' | 'apk';
  sha256: string;
  assetName: string;
  /** 同伴签名文件 <包>.sig 的下载地址（与包体同源，可能走镜像前缀） */
  sigUrl: string;
};

type GithubAsset = { name?: string; browser_download_url?: string; digest?: string; size?: number };
type GithubRelease = { tag_name?: string; assets?: GithubAsset[]; tarball_url?: string };

/** 解析选定 tag 的下载目标（便携包资产 / 源码 tarball），带镜像加速前缀 */
async function resolveTarget(tag: string, edition: Edition, mirrorId?: string | null): Promise<ResolvedTarget> {
  const prefix = mirrorPrefixFor(mirrorId);
  const apiUrl = `${prefix}https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`;
  const resp = await fetch(apiUrl, {
    headers: {
      'User-Agent': 'Kakake-Update/1.0',
      Accept: 'application/vnd.github+json, application/json, */*',
      // 直连官方 API 时附带 Token；镜像前缀 url 的主机是代理域名，自动不带
      ...githubAuthHeaders(apiUrl),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`获取版本信息失败 HTTP ${resp.status}`);
  const rel = (await resp.json()) as GithubRelease;

  // Android 专属：只认 Release 里的 APK 资产，后续由系统安装器安装。
  // 不再下载 source tarball——那个包在 Android 上没有外层启动器可应用。
  if (isAndroidRuntime()) {
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    // 与更新检查共用同一套挑选规则：精确名优先，避免 Release 里多出 APK 时选错
    const apk = pickAndroidApkAsset(assets);
    if (!apk || !apk.browser_download_url) throw new Error('该版本未提供 APK 安装资产');
    if (apk.size && apk.size > MAX_ARCHIVE_BYTES) throw new Error('APK 体积异常');
    const digest = String(apk.digest || '');
    const sha256 = digest.startsWith('sha256:') ? digest.slice('sha256:'.length).trim() : '';
    const assetName = String(apk.name || 'kakake-android-arm64.apk');
    return {
      url: `${prefix}${apk.browser_download_url}`,
      format: 'apk',
      sha256,
      assetName,
      sigUrl: `${prefix}${apk.browser_download_url}.sig`,
    };
  }

  if (edition === 'portable') {
    const platform = currentPlatformToken();
    if (platform === 'other') throw new Error('当前平台无对应便携发行包');
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    // 优先精确名 kakake-<plat>-x64.zip，其次含平台标识的 zip
    const platRe = platform === 'win' ? /win/i : /linux/i;
    const exact = assets.find((a) => new RegExp(`kakake-${platform}-x64\\.zip$`, 'i').test(String(a.name || '')));
    const loose = assets.find(
      (a) => platRe.test(String(a.name || '')) && /\.zip$/i.test(String(a.name || '')),
    );
    const asset = exact || loose;
    if (!asset || !asset.browser_download_url) {
      throw new Error(`该版本未提供 ${platform} 便携包资产`);
    }
    if (asset.size && asset.size > MAX_ARCHIVE_BYTES) throw new Error('便携包体积异常');
    const digest = String(asset.digest || '');
    const sha256 = digest.startsWith('sha256:') ? digest.slice('sha256:'.length).trim() : '';
    const assetName = String(asset.name || `kakake-${platform}-x64.zip`);
    return {
      url: `${prefix}${asset.browser_download_url}`,
      format: 'zip',
      sha256,
      assetName,
      // 同伴签名：与包体同名 + .sig，由发版流程（CI 或手动）一并上传
      sigUrl: `${prefix}${asset.browser_download_url}.sig`,
    };
  }

  // 源码版：GitHub 源码 tarball（无官方 digest，靠 gzip 头 + 结构校验兜底）
  const tarball = String(rel.tarball_url || `https://api.github.com/repos/${REPO}/tarball/${tag}`);
  const assetName = `kakake-${tag}-source.tar.gz`;
  // 源码包默认没有官方 .sig（GitHub 自动 tarball 非 Release 资产）。
  // 若维护者手动上传了 <assetName>.sig 资产则优先使用它；否则回退到 <tarball>.sig
  // （通常为 404 → 降级为仅 gzip 魔数校验，并在验签环节告警）。
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const sigAsset = assets.find((a) => String(a.name || '') === `${assetName}.sig`);
  const sigUrl =
    sigAsset && sigAsset.browser_download_url
      ? `${prefix}${sigAsset.browser_download_url}`
      : `${prefix}${tarball}.sig`;
  return {
    url: `${prefix}${tarball}`,
    format: 'tar.gz',
    sha256: '',
    assetName,
    sigUrl,
  };
}

/** 流式下载到 dest，边下边算 sha256；返回十六进制哈希与首 2 字节（校验 gzip 头用） */
async function downloadWithHash(url: string, dest: string): Promise<{ sha256: string; head: Buffer }> {
  const controller = new AbortController();
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Kakake-Update/1.0',
      Accept: 'application/octet-stream, */*',
      // 官方 github.com / codeload 直连时带 Token（私有仓库需要）；镜像代理不带
      ...githubAuthHeaders(url),
    },
    redirect: 'follow',
    signal: controller.signal,
  });
  if (!resp.ok || !resp.body) {
    controller.abort();
    throw new Error(`下载失败 HTTP ${resp.status}`);
  }
  const total = Number(resp.headers.get('content-length')) || 0;
  if (total && total > MAX_ARCHIVE_BYTES) {
    controller.abort();
    throw new Error('包体超过大小上限');
  }
  if (job) job.totalBytes = total;

  const out = fs.createWriteStream(dest);
  const hash = createHash('sha256');
  let received = 0;
  const head: number[] = [];

  let stallTimer: NodeJS.Timeout | null = null;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), STALL_TIMEOUT_MS);
  };

  try {
    armStall();
    // resp.body 是 Web ReadableStream，Node 20 支持 for await 迭代
    for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
      if (cancelRequested) {
        controller.abort();
        throw new Error('已取消');
      }
      const buf = Buffer.from(chunk);
      received += buf.length;
      if (received > MAX_ARCHIVE_BYTES) {
        controller.abort();
        throw new Error('包体超过大小上限');
      }
      if (head.length < 2) for (const b of buf) { if (head.length < 2) head.push(b); }
      hash.update(buf);
      if (!out.write(buf)) await once(out, 'drain');
      armStall();
      if (job) {
        job.receivedBytes = received;
        // 下载阶段占进度条 5% ~ 90%
        job.percent = total > 0
          ? 5 + Math.floor((received / total) * 85)
          // 无 Content-Length：按期望包体走渐近曲线。旧的「每 MB 涨 1%、84MB 顶死」
          // 会让起步几次轮询就冲到 30%+，之后长下载的大部分时间卡在 90% 附近不动
          : Math.min(89, 5 + Math.floor(84 * (1 - Math.exp(-received / DOWNLOAD_SIZE_ESTIMATE))));
      }
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (!out.destroyed) out.destroy();
  }

  return { sha256: hash.digest('hex'), head: Buffer.from(head) };
}

/**
 * 下载并解析 <包>.sig 同伴签名文件（JSON：{ keyId, alg, signature, signedAt, sha256 }）。
 *
 * 任何异常 / 404 / 非 JSON / 关键字段缺失都返回 null，交由调用方决定
 * 「fail-closed 拒绝」还是「降级放行」。签名文件极小（< 64KB），单独限大防异常膨胀。
 */
async function downloadSignature(
  sigUrl: string,
): Promise<{ keyId: string; signature: string } | null> {
  try {
    const resp = await fetch(sigUrl, {
      headers: {
        'User-Agent': 'Kakake-Update/1.0',
        Accept: 'application/json, */*',
        // 官方 github.com / codeload 直连时带 Token；镜像代理不带（与包体一致）
        ...githubAuthHeaders(sigUrl),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    });
    if (!resp.ok || !resp.body) return null;
    const MAX_SIG = 64 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
      const b = Buffer.from(chunk);
      size += b.length;
      if (size > MAX_SIG) return null;
      chunks.push(b);
    }
    const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!obj || typeof obj.keyId !== 'string' || typeof obj.signature !== 'string') return null;
    return { keyId: obj.keyId, signature: obj.signature };
  } catch {
    return null;
  }
}

/** 开始一次安装（下载 + 校验 + 暂存）。同一时刻只允许一个任务。 */
export function startInstall(
  tag: string,
  mirrorId?: string | null,
  opts?: { acknowledgeRisk?: boolean },
): { ok: boolean; message?: string } {
  const cleanTag = String(tag || '').trim();
  if (!cleanTag) return { ok: false, message: '缺少目标版本' };
  if (inflight) return { ok: false, message: '已有安装任务进行中' };

  // 降级保护：目标版本低于当前版本直接拒绝（历史 tag 同样带有效签名，签名拦不住回滚）
  const target = parseSemver(cleanTag);
  const current = parseSemver(getFrameworkVersion());
  if (target && current
    && (target[0] < current[0]
      || (target[0] === current[0] && target[1] < current[1])
      || (target[0] === current[0] && target[1] === current[1] && target[2] < current[2]))) {
    return { ok: false, message: `不能从 v${getFrameworkVersion()} 降级到 ${cleanTag}（如确需回退请手动下载安装）` };
  }

  const info = getLaunchModeInfo();
  if (!info.onlineUpdateSupported) {
    return { ok: false, message: info.note || '当前环境不支持在线更新' };
  }

  const edition = detectEdition();
  const acknowledgeRisk = opts?.acknowledgeRisk === true;
  // 源码包无签名失败时已把完整包留在暂存目录；同 tag 再来时直接复用，不重新下载
  const reuse = reusableUnsigned(cleanTag, edition);
  inflight = true;
  cancelRequested = false;
  job = {
    phase: reuse ? 'verifying' : 'resolving',
    tag: cleanTag,
    version: cleanTag.replace(/^v/i, ''),
    edition,
    percent: reuse ? 92 : 2,
    receivedBytes: 0,
    totalBytes: 0,
    message: reuse ? '正在校验已下载的安装包…' : '正在解析下载地址…',
    error: '',
    errorCode: '',
    startedAt: nowIso(),
    finishedAt: '',
  };

  void (async () => {
    const partPath = path.join(PATHS.updateStaging, PART_NAME);
    try {
      if (reuse) {
        // 复用分支：包已完整下载，绝不能清暂存；只推进到校验阶段
        rootLogger.info(`[update] 复用已下载的无签名包 ${reuse.assetName}，跳过重新下载`);
      } else {
        // 全新任务：清掉旧暂存与旧 pending，避免叠加
        rmrf(PATHS.updatePending);
        rmrf(PATHS.updateUnsignedPending);
        rmrf(PATHS.updateStaging);
        ensureDir(PATHS.updateStaging);
      }

      let target: ResolvedTarget;
      let sha256: string;
      let head: Buffer;
      if (reuse) {
        target = {
          url: '',
          format: reuse.format,
          sha256: reuse.sha256,
          assetName: reuse.assetName,
          sigUrl: '',
        };
        // 本地重读文件头 + 重算哈希：确认复用的是当初那个完整包，且不经网络、不整包入内存
        head = readHead(partPath);
        sha256 = await hashFile(partPath);
      } else {
        target = await resolveTarget(cleanTag, edition, mirrorId);
        if (cancelRequested) throw new Error('已取消');
        if (job) {
          job.phase = 'downloading';
          job.percent = 5;
          job.message = `正在下载 ${target.assetName}…`;
        }
        ({ sha256, head } = await downloadWithHash(target.url, partPath));
      }

      if (job) {
        job.phase = 'verifying';
        job.percent = 92;
        job.message = '正在校验完整性…';
      }

      // 校验
      if (target.format === 'tar.gz') {
        // gzip 魔数 1f 8b
        if (head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b) {
          throw new Error('源码包不是有效的 gzip 归档');
        }
      } else {
        // zip 魔数 PK\x03\x04
        if (head.length < 2 || head[0] !== 0x50 || head[1] !== 0x4b) {
          throw new Error('便携包不是有效的 zip 归档');
        }
      }

      // ===== V2 离线签名验签（核心防线）=====
      // 即便走恶意镜像（可同时换包 + 换 GitHub 声明的 digest），伪造不出本公钥能验过的
      // 签名 → 一律拒绝。这是比 GitHub 自身 digest 更可信的校验，因此放在前面。
      if (reuse) {
        // 复用标记存在本身就说明该包没有可验证的官方签名；只有用户显式确认才放行。
        // 不再发 .sig 请求 —— 上一轮已经确认它是 404 了。
        if (!acknowledgeRisk) throw new UnsignedSourceUpdateError();
        rootLogger.warn('[update] 复用已下载的无签名源码包，用户已确认自担风险');
      } else {
        const sig = await downloadSignature(target.sigUrl);
        if (!sig) {
          if (target.format === 'tar.gz') {
            // 源码包无官方 .sig：把已下载的包留在暂存并写标记，用户确认后直接复用，
            // 不再把同一个 tarball 重下一遍（zip 仍是 fail-closed）
            if (!acknowledgeRisk) {
              writeUnsignedPending({
                tag: cleanTag,
                version: cleanTag.replace(/^v/i, ''),
                edition,
                platform: currentPlatformToken(),
                format: target.format,
                sha256,
                assetName: target.assetName,
                mirrorId: mirrorId ?? null,
                createdAt: nowIso(),
              });
              throw new UnsignedSourceUpdateError();
            }
            rootLogger.warn('[update] 源码包无签名且用户已确认自担风险，降级为仅 gzip 魔数校验');
          } else {
            throw new Error('未找到更新包签名文件，已拒绝更新（来源不可信，请确认发版已上传 .sig）');
          }
        } else if (!verifyUpdateSignatureDigest(sha256, sig.signature, sig.keyId)) {
          throw new Error('更新包签名验证失败，已拒绝更新（包体可能被篡改或来源不可信）');
        }
      }

      // 既有完整性校验（GitHub 资产 digest）：作为签名之外的第二道防线保留
      if (target.sha256) {
        if (sha256.toLowerCase() !== target.sha256.toLowerCase()) {
          throw new Error('sha256 校验不通过（包体可能损坏或被篡改）');
        }
      }

      // 落定：重命名为正式包名并写 pending
      const ext = target.format === 'apk' ? 'apk' : target.format === 'zip' ? 'zip' : 'tar.gz';
      const finalName = target.format === 'apk'
        ? `kakake-v${cleanTag.replace(/^v/i, '')}-arm64.apk`
        : `kakake-update.${ext}`;
      const finalPath = path.join(PATHS.updateStaging, finalName);
      rmrf(finalPath);
      fs.renameSync(partPath, finalPath);

      // Android：把验签通过的 APK 复制到公共下载目录，交给系统安装器；
      // 不自动安装，也不在启动时索取安装权限。
      let publicPath: string | undefined;
      if (target.format === 'apk' && isAndroidRuntime()) {
        const dir = '/storage/emulated/0/kakake/downloads';
        fs.mkdirSync(dir, { recursive: true });
        publicPath = path.join(dir, finalName);
        fs.copyFileSync(finalPath, publicPath);
      }
      // 包已落定，清掉「等待确认」标记（复用路径下也存在）
      rmrf(PATHS.updateUnsignedPending);

      const manifest: PendingManifest = {
        tag: cleanTag,
        version: cleanTag.replace(/^v/i, ''),
        edition,
        platform: currentPlatformToken(),
        format: target.format,
        archiveRel: path.posix.join('data', 'update-staging', finalName),
        publicPath,
        sha256: target.sha256 ? target.sha256.toLowerCase() : '',
        assetName: target.assetName,
        createdAt: nowIso(),
      };
      writePending(manifest);

      if (job) {
        job.phase = 'staged';
        job.percent = 100;
        job.message = publicPath ? '新版本 APK 已就绪，点击通知安装' : '新版本已就绪，可点击重启应用';
        job.finishedAt = nowIso();
      }
      rootLogger.info(`[update] 已暂存新版本 v${manifest.version}（${edition}），等待重启应用`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const code = e instanceof UnsignedSourceUpdateError ? e.code : '';
      if (job) {
        job.phase = 'error';
        job.error = msg;
        job.errorCode = code;
        job.message = `安装失败：${msg}`;
        job.finishedAt = nowIso();
      }
      // 无签名待确认是有意保留的完整包，不能删；其余失败一律清掉半包污染
      if (!(e instanceof UnsignedSourceUpdateError)) {
        rmrf(partPath);
        rmrf(PATHS.updateUnsignedPending);
        rmrf(PATHS.updatePending);
      }
      rootLogger.warn(`[update] 安装失败：${msg}`);
    } finally {
      inflight = false;
    }
  })();

  return { ok: true };
}

/** 面向前端的可序列化状态 */
export function getInstallView() {
  const info = getLaunchModeInfo();
  const pending = getPendingUpdate();
  const unsigned = readUnsignedPending();
  return {
    ok: true,
    currentVersion: getFrameworkVersion(),
    edition: info.edition,
    platform: info.platform,
    canRestart: info.canRestart,
    onlineUpdateSupported: info.onlineUpdateSupported,
    launchNote: info.note,
    inflight,
    job: job
      ? {
          phase: job.phase,
          tag: job.tag,
          version: job.version,
          percent: job.percent,
          receivedBytes: job.receivedBytes,
          totalBytes: job.totalBytes,
          message: job.message,
          error: job.error,
          errorCode: job.errorCode,
        }
      : null,
    pending,
    /** Android APK 已复制到公共下载目录的绝对路径；前端据此发布安装通知 */
    apkPath: pending?.publicPath || '',
    /** 无签名、已下载完成等待用户确认的包；前端据此沿用发起下载时的镜像 */
    unsignedPending: unsigned
      ? { tag: unsigned.tag, version: unsigned.version, mirrorId: unsigned.mirrorId }
      : null,
  };
}
