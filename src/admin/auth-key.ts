import fs from 'node:fs';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { PATHS } from '../paths.js';
import { IS_ANDROID } from '../core/runtime-env.js';
// 注意 import 顺序：logger ↔ atomic-file 存在循环依赖，先落存储层
import { writeJsonAtomic } from '../storage/atomic-file.js';
import { rootLogger } from '../core/logger.js';

/** initial=启动自动生成的初始密钥；custom=用户首次登录后自行设置 */
export type AuthKeyKind = 'initial' | 'custom';

const KEY_LEN = 20;

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
/**
 * 符号只取 URL 安全字符（- _）：快捷登录/票据链接会把密钥或票据拼进 query，
 * 含 = & # + 等保留字符就得百分号编码，复制/点开容易让人误以为失效。
 */
const SYMBOL = '-_';
const ALL = UPPER + LOWER + DIGIT + SYMBOL;

function pick(charset: string): string {
  const buf = randomBytes(1);
  return charset[buf[0]! % charset.length]!;
}

/** 生成约 20 位英文+数字+符号混搭密钥 */
export function generateLoginKey(length = KEY_LEN): string {
  const len = Math.max(16, Math.min(32, length));
  const chars: string[] = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SYMBOL)];
  while (chars.length < len) {
    chars.push(pick(ALL));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomBytes(1)[0]! % (i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

function normalizeKind(raw: unknown): AuthKeyKind {
  return raw === 'custom' ? 'custom' : 'initial';
}

/** v2 文件结构：登录密码只存 scrypt 哈希；会话签名密钥独立随机、与密码解耦 */
export interface AuthKeyFile {
  version: 2;
  kind: AuthKeyKind;
  updatedAt: number;
  salt: string;
  keyHash: string;
  sessionSecret: string;
}

const SCRYPT_LEN = 64;

function hashWithSalt(key: string, salt: string): Buffer {
  return scryptSync(key, salt, SCRYPT_LEN);
}

interface AuthKeyCache {
  /** 这条缓存对应哪个文件：路径变了（测试换目录 / 多实例）就不能再复用 */
  absFile: string;
  kind: AuthKeyKind;
  stamp: string;
  salt: string;
  keyHash: string;
  sessionSecret: string;
}

let keyCache: AuthKeyCache | null = null;

/**
 * 会话签名密钥的「代号」：每换一次 sessionSecret 就 +1。
 * 鉴权中间件据此判断缓存的 keyTag 是否还能复用——否则每个请求都要读盘。
 */
let secretEpoch = 0;

export function getSessionEpoch(): number {
  return secretEpoch;
}

/**
 * 凭据文件存在但读不出来 / 解析不了。
 *
 * 这是一个**必须向上暴露**的错误：以前这里被当成「文件不存在」，
 * 于是 loadCache 会写一份新的随机初始密钥回去——结果是一次瞬时读盘失败
 * 就把管理员的密码永久换掉、并把 sessionSecret 轮换导致所有会话同时失效，
 * 表现为「全站掉登录 + 怎么都登不进去 + 重启也没用」。
 */
export class AuthKeyUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`登录凭据文件不可用：${reason}`);
    this.name = 'AuthKeyUnavailableError';
    this.reason = reason;
  }
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fileStamp(): string {
  try {
    const st = fs.statSync(PATHS.authKey);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/** 凭据文件出问题的日志节流：每个请求都失败时不能把运行日志刷爆 */
const PROBLEM_LOG_INTERVAL_MS = 60_000;
let problemLoggedAt = 0;

function logKeyProblem(what: string): void {
  const now = Date.now();
  if (now - problemLoggedAt < PROBLEM_LOG_INTERVAL_MS) return;
  problemLoggedAt = now;
  rootLogger.error(`[鉴权] data/auth-key.json ${what}；已保留内存中的凭据，不会重建或覆盖该文件`);
}

/** 用内存里的凭据把坏文件原样写回去（同一份 salt/哈希/sessionSecret，密码不变） */
const REPAIR_INTERVAL_MS = 60_000;
let lastRepairAt = 0;

function repairFromCache(cache: AuthKeyCache): void {
  const now = Date.now();
  if (now - lastRepairAt < REPAIR_INTERVAL_MS) return;
  lastRepairAt = now;
  try {
    writeJsonAtomic(PATHS.authKey, {
      version: 2,
      kind: cache.kind,
      updatedAt: now,
      salt: cache.salt,
      keyHash: cache.keyHash,
      sessionSecret: cache.sessionSecret,
    } satisfies AuthKeyFile, { trailingNewline: true });
    keyCache = { ...cache, absFile: PATHS.authKey, stamp: fileStamp() };
    rootLogger.warn('[鉴权] data/auth-key.json 内容异常，已用内存中的凭据原样修复（密码未变）');
  } catch (err) {
    rootLogger.error(`[鉴权] 修复 data/auth-key.json 失败：${toMessage(err)}`);
  }
}

function persist(key: string, kind: AuthKeyKind, prevSessionSecret?: string): void {
  const salt = randomBytes(16).toString('hex');
  const keyHash = hashWithSalt(key, salt).toString('hex');
  const data: AuthKeyFile = {
    version: 2,
    kind,
    updatedAt: Date.now(),
    salt,
    keyHash,
    sessionSecret: prevSessionSecret || randomBytes(32).toString('hex'),
  };
  writeJsonAtomic(PATHS.authKey, data, { trailingNewline: true });
  keyCache = { absFile: PATHS.authKey, kind, stamp: fileStamp(), salt, keyHash, sessionSecret: data.sessionSecret };
  secretEpoch += 1;
  // 密码变了就把比对缓存清掉：否则旧密码还能靠 5 分钟的缓存继续登录
  resetVerifyCache();
}

type RawAuthKey = {
  v2: AuthKeyFile | null;
  legacy: { key: string; kind: AuthKeyKind } | null;
  /** 文件确实不存在（首次启动） */
  missing: boolean;
  /** 文件存在但读不出来 / 解析不了；空串表示没问题 */
  error: string;
};

/**
 * 读凭据文件。
 *
 * 与通用的 readJsonSafe 有两点**刻意**不同：
 * 1. 不会把解析失败的文件隔离改名（那把用户密码永久废掉）；
 * 2. 把「不存在」和「读不出来」区分开——只有前者才允许新建密钥。
 */
function readRaw(): RawAuthKey {
  let raw: string;
  try {
    if (!fs.existsSync(PATHS.authKey)) return { v2: null, legacy: null, missing: true, error: '' };
    raw = fs.readFileSync(PATHS.authKey, 'utf-8');
  } catch (err) {
    return { v2: null, legacy: null, missing: false, error: `读取失败（${toMessage(err)}）` };
  }

  let parsed: Record<string, unknown>;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { v2: null, legacy: null, missing: false, error: '内容不是 JSON 对象' };
    }
    parsed = v as Record<string, unknown>;
  } catch (err) {
    return { v2: null, legacy: null, missing: false, error: `解析失败（${toMessage(err)}）` };
  }

  if (
    parsed.version === 2
    && typeof parsed.salt === 'string' && parsed.salt
    && typeof parsed.keyHash === 'string' && parsed.keyHash
    && typeof parsed.sessionSecret === 'string' && parsed.sessionSecret
  ) {
    return {
      v2: {
        version: 2,
        kind: normalizeKind(parsed.kind),
        updatedAt: Number(parsed.updatedAt) || Date.now(),
        salt: parsed.salt,
        keyHash: parsed.keyHash,
        sessionSecret: parsed.sessionSecret,
      },
      legacy: null,
      missing: false,
      error: '',
    };
  }

  // 旧版明文文件：key 字段还在，读到就立即升级为哈希存储
  const key = typeof parsed.key === 'string' ? parsed.key.trim() : '';
  if (key) return { v2: null, legacy: { key, kind: normalizeKind(parsed.kind) }, missing: false, error: '' };
  return { v2: null, legacy: null, missing: false, error: '缺少 salt / keyHash / sessionSecret 字段' };
}

/**
 * 取凭据缓存。
 *
 * 铁律：**只在文件确实不存在时才新建**。任何「读不出来 / 解析不了 / 中途消失」
 * 都必须保留内存里已有的凭据（密码哈希与 sessionSecret），绝不能写一份新的回去。
 */
function loadCache(seed?: string): { cache: AuthKeyCache; createdKey: string | null } {
  // 路径被换掉（测试换目录 / 极端多实例）：旧缓存与这个文件无关，按冷启动重来
  if (keyCache && keyCache.absFile !== PATHS.authKey) keyCache = null;
  const stamp = fileStamp();

  if (keyCache) {
    // 文件戳没变（且能读到）：直接复用，全程不碰磁盘内容
    if (stamp !== '' && keyCache.stamp === stamp) return { cache: keyCache, createdKey: null };
    const existing = readRaw();
    if (existing.v2) {
      const v = existing.v2;
      if (v.sessionSecret !== keyCache.sessionSecret || v.keyHash !== keyCache.keyHash) secretEpoch += 1;
      keyCache = { absFile: PATHS.authKey, kind: v.kind, stamp: fileStamp(), salt: v.salt, keyHash: v.keyHash, sessionSecret: v.sessionSecret };
      return { cache: keyCache, createdKey: null };
    }
    if (existing.legacy) {
      persist(existing.legacy.key, existing.legacy.kind, keyCache.sessionSecret);
      return { cache: keyCache!, createdKey: null };
    }
    logKeyProblem(existing.missing ? '在运行期消失了' : existing.error);
    // 文件被截断/写坏（非删除）：用内存里的同一份凭据原样写回，密码与 secret 都不变。
    // 否则这份坏文件会一直躺在那儿，下次重启直接起不来。
    if (existing.error) repairFromCache(keyCache);
    return { cache: keyCache, createdKey: null };
  }

  const existing = readRaw();
  if (existing.v2) {
    const v = existing.v2;
    secretEpoch += 1;
    keyCache = { absFile: PATHS.authKey, kind: v.kind, stamp: fileStamp(), salt: v.salt, keyHash: v.keyHash, sessionSecret: v.sessionSecret };
    return { cache: keyCache, createdKey: null };
  }
  if (existing.legacy) {
    persist(existing.legacy.key, existing.legacy.kind);
    return { cache: keyCache!, createdKey: null };
  }
  if (existing.error) {
    // 启动就遇到坏文件：宁可启动失败并给出明确指引，也不静默重置密码
    throw new AuthKeyUnavailableError(existing.error);
  }

  const key = (seed ?? '').trim() || generateLoginKey();
  persist(key, 'initial');
  return { cache: keyCache!, createdKey: key };
}

/**
 * 确保登录密钥文件存在；不存在则新建为初始密钥。
 * key 仅在该次调用**新建**了密钥时返回（明文只在创建那一刻在内存里存在过）。
 */
export function ensureAuthKey(seed?: string): { key: string; created: boolean; kind: AuthKeyKind } {
  const { cache, createdKey } = loadCache(seed);
  return { key: createdKey ?? '', created: createdKey !== null, kind: cache.kind };
}

/** 会话签名密钥：与登录密码解耦的随机值，改密码不影响它，会话失效由内存表负责 */
export function getSessionSecret(): string {
  return loadCache().cache.sessionSecret;
}

/**
 * 与登录密钥比对：对输入做同盐 scrypt 后恒定时间比较。
 * Bearer 头每个请求都会走到这里，同输入 5 分钟内缓存结果，避免反复跑 scrypt。
 */
const verifyCache = new Map<string, { ok: boolean; until: number }>();
const VERIFY_TTL_MS = 5 * 60_000;
const VERIFY_CACHE_MAX = 64;

/** 凭据被改写（改密 / 修复）后清空比对缓存，避免旧密码在缓存窗口内继续可用 */
function resetVerifyCache(): void {
  verifyCache.clear();
}

export function matchesAuthKey(input: string): boolean {
  // Android 版是本机独占使用，登录页不要求记密码：任意输入（含空）都通过校验。
  // 桌面版仍走下面的严格哈希比对。放在函数入口统一短路，登录/改密/API 鉴权一致。
  if (IS_ANDROID) return true;
  const { cache } = loadCache();
  const fp = createHash('sha256').update(input).digest('hex');
  const hit = verifyCache.get(fp);
  const now = Date.now();
  if (hit && hit.until > now) return hit.ok;
  const a = hashWithSalt(input, cache.salt);
  const b = Buffer.from(cache.keyHash, 'hex');
  const ok = a.length === b.length && timingSafeEqual(a, b);
  if (verifyCache.size >= VERIFY_CACHE_MAX && !verifyCache.has(fp)) {
    const oldest = verifyCache.keys().next().value;
    if (oldest !== undefined) verifyCache.delete(oldest);
  }
  verifyCache.set(fp, { ok, until: now + VERIFY_TTL_MS });
  return ok;
}

export function getAuthKeyKind(): AuthKeyKind {
  return loadCache().cache.kind;
}

export function isInitialAuthKey(): boolean {
  return getAuthKeyKind() === 'initial';
}

export function saveAuthKey(key: string, kind: AuthKeyKind): void {
  persist(key.trim(), kind, keyCache?.sessionSecret);
}

/** 用户首次设密：写入自定义密码并标记为 custom */
export function setCustomAuthKey(password: string): void {
  const key = password.trim();
  if (!key) throw new Error('密码不能为空');
  saveAuthKey(key, 'custom');
}

/** 内部兼容：空串则重新生成初始密钥 */
export function setAuthKey(next: string): string {
  const key = next.trim();
  if (!key) {
    const generated = generateLoginKey();
    saveAuthKey(generated, 'initial');
    return generated;
  }
  saveAuthKey(key, 'custom');
  return key;
}
