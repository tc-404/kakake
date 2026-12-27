import { randomBytes, createDecipheriv } from 'node:crypto';
import { apiTimeoutMs } from '../core/api-timeout.js';

/**
 * QQ 开放平台扫码绑定（q.qq.com/lite/*），不属于机器人 OpenAPI。
 *
 * 协议对齐腾讯官方 SDK `@tencent-connect/qqbot-connector@1.2.0`：
 * dist/esm/qqbot-session.js 与 qr-connect.js。端点、状态枚举、AES 帧结构、
 * 二维码 URL 均按该版本实现。官方包公开可下载，但 license 为 UNLICENSED
 * 且硬依赖 qrcode-terminal，不适合整包分发，故在此按协议自实现。
 *
 * 本文件等价于 SDK 的回调模式 `startQrConnect({ displayQrCodeToConsole: false,
 * onQrDisplayed })`：二维码由 Web 控制台自行渲染，轮询与过期换图由上层驱动。
 * 流程：本地生成 AES-256 密钥 → create_bind_task → 轮询 poll_bind_result → 本地解密 AppSecret。
 */

/** 对齐 SDK getQQBotHost('production')；SDK 另有 test.q.qq.com，本项目只用正式环境 */
const PORTAL = 'https://q.qq.com';
/** 对齐 SDK createBindTask() / pollBindResult() 的请求路径 */
const CREATE_PATH = '/lite/create_bind_task';
const POLL_PATH = '/lite/poll_bind_result';
/** 对齐 SDK buildConnectUrl()；二维码 URL 始终使用正式域名 */
const QR_PAGE = `${PORTAL}/qqbot/openclaw/connect.html`;
/**
 * 接入方标识，对应 SDK 的 options.source（默认 ''）。
 * 官方 README：留空时扫码页显示「第三方机器人」；要在扫码页展示平台名称，
 * 须先邮件 qq_bot_api@tencent.com 申请。本项目尚未申请，故留空，
 * 不向官方接口传递未经许可的平台标识。
 */
const SOURCE = '';

/**
 * 浏览器 UA 与 Referer/Cookie 均为 kakake 自加，不在官方 SDK 协议内。
 * q.qq.com 有 JS 挑战页，用浏览器 UA 才不会被挡；官方 SDK 只发 Content-Type/Accept/Content-Length。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/** 对齐 SDK generateBindKey()：randomBytes(32).toString('base64') */
const KEY_BYTES = 32;
/** 对齐 SDK decryptSecret() 的密文格式：IV(12) + ciphertext(N) + AuthTag(16) */
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type QqBindStatus = 'none' | 'pending' | 'completed' | 'expired';

/** 一个被授权出来的机器人：AppID + 仍处于加密状态的 AppSecret */
export interface QqBoundBot {
  appId: string;
  encryptedSecret: string;
  userOpenid?: string;
}

export interface QqBindPollResult {
  status: QqBindStatus;
  /**
   * SDK 的 pollBindResult 目前只回单个对象；但其 startQrConnect 的 onSuccess
   * 把凭据包成数组，README 明确说未来可能支持多机器人并建议遍历，故这里兼容数组。
   */
  bots: QqBoundBot[];
}

interface BindResultData {
  status?: number | string;
  bot_appid?: number | string;
  bot_encrypt_secret?: string;
  user_openid?: string;
}

interface Envelope<T> {
  retcode?: number;
  msg?: string;
  data?: T;
}

let portalCookie = '';
let portalCookieAt = 0;
const COOKIE_TTL_MS = 30 * 60 * 1000;

/** 预取 q.qq.com 首页 cookie，避免撞 JS 挑战页（kakake 自加，官方 SDK 无此步骤） */
async function portalHeaders(): Promise<Record<string, string>> {
  if (!portalCookie || Date.now() - portalCookieAt > COOKIE_TTL_MS) {
    try {
      const res = await fetch(`${PORTAL}/`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(apiTimeoutMs()),
      });
      const list = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie') ?? ''];
      const jar = list
        .map((s) => String(s).split(';')[0]?.trim() ?? '')
        .filter(Boolean)
        .join('; ');
      if (jar) {
        portalCookie = jar;
        portalCookieAt = Date.now();
      }
    } catch { /* 拿不到也能调，只是可能被挡，失败会在下面如实报出来 */ }
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'User-Agent': UA,
    Referer: `${PORTAL}/`,
  };
  if (portalCookie) headers.Cookie = portalCookie;
  return headers;
}

async function post<T>(path: string, payload: Record<string, unknown>): Promise<T> {
  const headers = await portalHeaders();
  let res: Response;
  try {
    res = await fetch(`${PORTAL}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(apiTimeoutMs()),
    });
  } catch (e) {
    throw new Error(`请求 q.qq.com 失败：${e instanceof Error ? e.message : String(e)}`);
  }
  const body = (await res.json().catch(() => null)) as Envelope<T> | null;
  if (!body || (body.retcode !== undefined && body.retcode !== 0)) {
    const detail = body?.msg || `HTTP ${res.status}`;
    const code = body?.retcode !== undefined ? `（retcode ${body.retcode}）` : '';
    throw new Error(`q.qq.com 返回失败：${detail}${code}`);
  }
  return body.data as T;
}

/** 对齐 SDK BindStatus：NONE=0 / PENDING=1 / COMPLETED=2 / EXPIRED=3 */
function statusOf(raw: unknown): QqBindStatus {
  switch (Number(raw)) {
    case 0: return 'none';
    case 2: return 'completed';
    case 3: return 'expired';
    default: return 'pending';
  }
}

function botsOf(data: BindResultData | BindResultData[] | undefined): QqBoundBot[] {
  const entries = data === undefined ? [] : Array.isArray(data) ? data : [data];
  const bots: QqBoundBot[] = [];
  for (const entry of entries) {
    const appId = entry?.bot_appid;
    const secret = entry?.bot_encrypt_secret;
    if (appId === undefined || appId === '' || typeof secret !== 'string' || secret === '') continue;
    bots.push({
      appId: String(appId),
      encryptedSecret: secret,
      ...(typeof entry?.user_openid === 'string' ? { userOpenid: entry.user_openid } : {}),
    });
  }
  return bots;
}

/** 对齐 SDK createBindTask()：开绑定任务，返回 task_id 与本次 AES 密钥（密钥只留在内存） */
export async function createBindTask(): Promise<{ taskId: string; key: string }> {
  const key = randomBytes(KEY_BYTES).toString('base64');
  const data = await post<{ task_id?: string }>(CREATE_PATH, { key });
  const taskId = typeof data?.task_id === 'string' ? data.task_id.trim() : '';
  if (!taskId) throw new Error('q.qq.com 未返回绑定任务 ID');
  return { taskId, key };
}

/** 对齐 SDK buildConnectUrl()：二维码里编码的链接（服务端不访问，由手机 QQ 打开） */
export function bindQrUrl(taskId: string): string {
  return `${QR_PAGE}?task_id=${encodeURIComponent(taskId)}&source=${encodeURIComponent(SOURCE)}&_wv=2`;
}

/** 对齐 SDK pollBindResult()：轮询扫码状态，expired 由上层换 task 重出二维码 */
export async function pollBindResult(taskId: string): Promise<QqBindPollResult> {
  const data = await post<BindResultData | BindResultData[]>(POLL_PATH, { task_id: taskId });
  const first = Array.isArray(data) ? data[0] : data;
  return { status: statusOf(first?.status), bots: botsOf(data) };
}

/**
 * 对齐 SDK decryptSecret()：解密 bot_encrypt_secret。
 * key 为 createBindTask 时生成的 base64 AES-256 密钥（32 字节）；密文格式不自描述：
 * base64 解码后前 12 字节 IV、后 16 字节 AuthTag、中间是密文。
 * 比 SDK 多做了密钥长度、载荷长度与空结果校验。
 */
export function decryptBotSecret(keyBase64: string, encryptedBase64: string): string {
  const key = Buffer.from(keyBase64, 'base64');
  const payload = Buffer.from(encryptedBase64, 'base64');
  if (key.length !== KEY_BYTES) throw new Error('绑定密钥不是 32 字节 AES 密钥');
  if (payload.length <= IV_BYTES + TAG_BYTES) throw new Error('加密载荷过短，无法解密');

  const iv = payload.subarray(0, IV_BYTES);
  const tag = payload.subarray(payload.length - TAG_BYTES);
  const ciphertext = payload.subarray(IV_BYTES, payload.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('AppSecret 解密失败（密钥不匹配或载荷损坏）');
  }
  const secret = plaintext.toString('utf8');
  if (!secret) throw new Error('解密结果为空');
  return secret;
}
