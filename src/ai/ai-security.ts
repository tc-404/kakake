import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../paths.js';

/**
 * AI 文件操作安全层：
 * - 白名单目录（相对项目根），模型的一切文件工具都必须经过这里校验
 * - 五重校验：规范化 / 白名单 / 非法输入 / 符号链接逃逸 / 敏感文件黑名单
 * - 全操作写入审计（data/ai/audit/），拒绝同样记录
 */

/** 可读写的白名单目录（相对项目根） */
const WRITE_ROOTS = ['plugins', 'plugins_two', 'data', 'log'];

/**
 * 额外只读目录（AI 创作插件、查阅 kakake 使用教程与最新版资料的参考，整文件夹只读）。
 * README / README.en-US 是单文件，也按前缀精确匹配放行；更新记录含版本变动事实，
 * 让 AI 能核对「当前版本到底有哪些能力」，而不是拿旧教程硬答。
 */
const READ_EXTRA_ROOTS = [
  path.join('使用教程'),
  path.join('更新记录'),
  'README.md',
  'README.en-US.md',
];

/** AI 专属自由工作区：读写不受敏感目录/文件黑名单限制，脚本与临时产物都落这里 */
export const AI_WORK_DIR_REL = 'data/AI_data';

/** 敏感文件黑名单（相对项目根，读写均拒绝）：含登录密钥、连接 Token、框架关键配置 */
const SENSITIVE_FILES = new Set([
  path.join('data', 'auth-key.json'),
  path.join('data', 'connections.json'),
  path.join('data', 'github-auth.json'),
  // 框架关键配置：改 config.json 即可关掉 aiWriteConfirm / inboundGuard 等安全闸门
  path.join('data', 'config.json'),
  path.join('data', 'connection-plugins.json'),
  path.join('data', 'login-guard.json'),
  path.join('data', 'nav-layout.json'),
  path.join('data', 'language.json'),
  // 插件启停状态：改写即可启停任意插件（含对 AI 自身的开关）
  path.join('data', 'plugins.json'),
  path.join('data', 'gf-plugins.json'),
  path.join('data', 'wx-plugins.json'),
  path.join('data', 'ss-plugins.json'),
  path.join('data', 'sssx-plugins.json'),
  path.join('data', 'update-pending.json'),
  // 上游 AI 档案（明文 apiKey）与 QQ 互联状态（AppKey）：
  // 模型读走即外带、改写即可把 activeId 指向攻击者 baseUrl 实现持久化劫持，
  // 因此整体列入黑名单（Provider/互联管理走各自 API，不经过文件工具，不受影响）。
  path.join('data', 'ai', 'providers.json'),
  path.join('data', 'open-platform.json'),
].map((p) => p.split(path.sep).join('/')));

/** 整目录禁访（前缀匹配，读写均拒）：会话/写入暂存/审计与上游密钥同权，更新与下载目录由框架独占 */
const SENSITIVE_DIRS = ['data/ai', 'data/update-staging', 'data/tmp'];

/** 供 search_text 等逐文件扫描的调用方复用：rel 必须是「/」分隔的项目根相对路径 */
export function isSensitiveRel(rel: string): boolean {
  // AI 自己的工作区不敏感，允许 search_text 等逐文件扫描
  if (rel === AI_WORK_DIR_REL || rel.startsWith(`${AI_WORK_DIR_REL}/`)) return false;
  if (SENSITIVE_FILES.has(rel)) return true;
  return SENSITIVE_DIRS.some((d) => rel === d || rel.startsWith(`${d}/`));
}

/** 单文件读取上限（8MB）：read_file 现在按行分页返回，落进上下文只有一小段，
 *  所以这里的上限只防「把超大二进制/巨型文件整个读进内存」，不再是上下文护栏。 */
export const MAX_READ_BYTES = 8 * 1024 * 1024;

export type SecurityCheck =
  | { ok: true; absPath: string; relPath: string; readonly: boolean }
  | { ok: false; reason: string };

function hasNulOrIllegal(p: string): boolean {
  return p.includes('\0') || p.trim() === '' || /[\u0000-\u001f]/.test(p.replace(/\n|\t/g, ''));
}

/** 解析并校验一个相对路径；mode: 'read' | 'write' */
export function checkPath(input: string, mode: 'read' | 'write'): SecurityCheck {
  if (typeof input !== 'string' || hasNulOrIllegal(input)) {
    return { ok: false, reason: '非法路径输入' };
  }
  // 只接受相对路径，拒绝盘符 / 绝对路径
  const cleaned = input.replace(/\\/g, '/').replace(/^\/+/, '');
  if (path.isAbsolute(input) || /^[a-zA-Z]:/.test(input)) {
    return { ok: false, reason: '只允许相对路径，拒绝绝对路径' };
  }
  const abs = path.resolve(PATHS.root, cleaned);
  const rel = path.relative(PATHS.root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: '路径越界：不能离开项目根目录' };
  }

  const allowedRoots = mode === 'write' ? WRITE_ROOTS : [...WRITE_ROOTS, ...READ_EXTRA_ROOTS];
  const normRel = rel.split(path.sep).join('/');
  const inAllowed = allowedRoots.some((root) => {
    const rootRel = root.split(path.sep).join('/');
    return normRel === rootRel || normRel.startsWith(`${rootRel}/`);
  });
  if (!inAllowed) {
    const extra = mode === 'read' ? `（只读目录：${READ_EXTRA_ROOTS.join('、')}）` : '';
    return { ok: false, reason: `路径不在白名单内${extra}。允许的目录：${WRITE_ROOTS.join('、')}` };
  }

  // 符号链接逃逸校验：校验已存在的最深祖先真实路径
  let cur = abs;
  const toCheck: string[] = [];
  while (true) {
    toCheck.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const p of toCheck) {
    if (fs.existsSync(p)) {
      try {
        const real = fs.realpathSync(p);
        const realRel = path.relative(PATHS.root, real);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
          return { ok: false, reason: '符号链接指向项目外，拒绝访问' };
        }
      } catch {
        return { ok: false, reason: '路径解析失败' };
      }
      break; // 最深的已存在祖先即可代表整条链
    }
  }

  // AI 专属工作区：data/AI_data 自建自管，读写与脚本执行都在这里，豁免下面的敏感黑名单。
  // 注意它和框架独占的 data/ai（小写）是两个完全不同的目录，不能混为一谈。
  const inAiWorkDir = normRel === AI_WORK_DIR_REL || normRel.startsWith(`${AI_WORK_DIR_REL}/`);
  if (inAiWorkDir) {
    return { ok: true, absPath: abs, relPath: normRel, readonly: false };
  }

  // 敏感文件黑名单（读写都拒绝）
  if (SENSITIVE_FILES.has(normRel)) {
    return { ok: false, reason: '该文件包含密钥/Token 或框架关键配置，已被安全策略禁止访问' };
  }
  // 框架独占目录（读写都拒绝）
  if (SENSITIVE_DIRS.some((d) => normRel === d || normRel.startsWith(`${d}/`))) {
    return { ok: false, reason: '该目录由框架管理（会话/密钥/更新暂存等），已被安全策略禁止访问' };
  }

  // 额外只读根：目录本身或其子项、以及与单文件名精确相等的路径，都标只读。
  // 旧判定排除了 `normRel === root`（目录本身），对 README.md 这类单文件会误判成可写。
  const readonly = mode === 'read' && READ_EXTRA_ROOTS.some((root) => {
    const r = root.split(path.sep).join('/');
    return normRel === r || normRel.startsWith(`${r}/`);
  });
  return { ok: true, absPath: abs, relPath: normRel, readonly };
}

/** 审计：所有文件操作（含拒绝）落 data/ai/audit/<date>.jsonl */
export function audit(entry: {
  action: string;
  relPath?: string;
  ok: boolean;
  reason?: string;
  sessionId?: string;
}): void {
  try {
    const dir = path.join(PATHS.data, 'ai', 'audit');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `ai-audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
    const line = `${JSON.stringify({ time: Date.now(), ...entry })}\n`;
    fs.appendFileSync(file, line, 'utf-8');
  } catch {
    /* 审计失败不阻断主流程 */
  }
}
