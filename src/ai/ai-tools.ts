import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { PATHS } from '../paths.js';
import { configService } from '../core/config.service.js';
import { checkPath, audit, MAX_READ_BYTES, isSensitiveRel, AI_WORK_DIR_REL } from './ai-security.js';
import { truncSafe } from './ai-text.js';
import { stageWrite } from './ai-write-gate.js';
import { requestExecAuth, isAutoApproved, type ExecDecision } from './ai-exec-gate.js';
import type { FileChange } from './ai-session.js';

/**
 * AI 工具集：
 * - 文件类 list_dir / read_file / write_file / edit_file / search_text 先过安全层，操作与拒绝都写审计；
 * - http_request 允许自由调接口；
 * - run_command 执行命令/脚本，工作目录锁在 data/AI_data/，且必须经用户授权。
 */

/** 命令执行目录：AI 专属工作区，绝不落到项目其它位置 */
const EXEC_CWD = path.join(PATHS.root, ...AI_WORK_DIR_REL.split('/'));
const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_OUTPUT = 40_000;
const HTTP_TIMEOUT_MS = 30_000;
const HTTP_MAX_BODY = 200_000;

/** diff 行：`+` 新增 / `-` 删除 / `=` 未变（含「……」折叠标记） */
export interface DiffLine {
  t: string;
  s: string;
}

export interface DiffResult {
  /** 可直接渲染的 diff 行（已做上下文收缩与长度截断） */
  ops: DiffLine[];
  /** 真实新增行数——在截断与收缩之前统计，不受展示长度影响 */
  added: number;
  /** 真实删除行数 */
  removed: number;
  /** ops 是否因过长被截断（计数仍是真实值） */
  truncated: boolean;
}

/** 变更块前后各保留几行上下文 */
const DIFF_CTX = 3;
/** LCS 矩阵边长上限，超出不做精确匹配 */
const LCS_LIMIT = 1500;

/**
 * 行级 diff（LCS），返回「展示行 + 真实增删数」。
 * 增删数必须在收缩 / 截断前统计：diff 数组会裁上下文、截断 maxLines，前端数它只会得到
 * 展示部分（历史上出现过固定 +0 -400）。比较前统一 CRLF/LF，并先裁公共前后缀。
 */
export function lineDiffResult(oldText: string, newText: string, maxLines = 400): DiffResult {
  // 空串 split 会得到 ['']，凭空多出一行；新建 / 清空文件要用真正的空数组
  const a = oldText ? oldText.replace(/\r\n?/g, '\n').split('\n') : [];
  const b = newText ? newText.replace(/\r\n?/g, '\n').split('\n') : [];
  const ops = diffOps(a, b);

  // 真实增删数：必须在收缩 / 截断之前统计
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.t === '+') added += 1;
    else if (op.t === '-') removed += 1;
  }

  const shown = shrink(ops, DIFF_CTX);
  const truncated = shown.length > maxLines;
  return {
    ops: truncated
      ? [...shown.slice(0, maxLines), { t: '=', s: `（diff 过长，仅展示前 ${maxLines} 行；增删统计为完整值 +${added} -${removed}）` }]
      : shown,
    added,
    removed,
    truncated,
  };
}

/** 旧签名：只要展示行。保留给外部直接调用，内部一律用 lineDiffResult */
export function lineDiff(oldText: string, newText: string, maxLines = 400): DiffLine[] {
  return lineDiffResult(oldText, newText, maxLines).ops;
}

/** 完整的行级操作序列（未收缩、未截断） */
function diffOps(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  // 先裁掉公共前后缀：大文件的小改动也能走精确 LCS，不必整段替换
  let p = 0;
  while (p < n && p < m && a[p] === b[p]) p += 1;
  let s = 0;
  while (s < n - p && s < m - p && a[n - 1 - s] === b[m - 1 - s]) s += 1;

  const out: DiffLine[] = [];
  for (let i = 0; i < p; i++) out.push({ t: '=', s: a[i] });
  out.push(...lcsOps(a.slice(p, n - s), b.slice(p, m - s)));
  for (let i = m - s; i < m; i++) out.push({ t: '=', s: b[i] });
  return out;
}

/** 中间块的 LCS；过大时退化为整块替换（计数仍准确，只是展示不精确） */
function lcsOps(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  const out: DiffLine[] = [];
  if (!n) { for (const s of b) out.push({ t: '+', s }); return out; }
  if (!m) { for (const s of a) out.push({ t: '-', s }); return out; }

  if (n <= LCS_LIMIT && m <= LCS_LIMIT) {
    // 扁平矩阵：嵌套数组在 1500×1500 时的开销远大于 4 字节/格的 Int32Array
    const w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = a[i] === b[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { out.push({ t: '=', s: a[i] }); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { out.push({ t: '-', s: a[i] }); i++; }
      else { out.push({ t: '+', s: b[j] }); j++; }
    }
    while (i < n) { out.push({ t: '-', s: a[i] }); i++; }
    while (j < m) { out.push({ t: '+', s: b[j] }); j++; }
    return out;
  }

  // 超出矩阵上限：整块替换。真实增删数依然是准确的，只是展示上不区分哪些行真改了
  for (const s of a) out.push({ t: '-', s });
  for (const s of b) out.push({ t: '+', s });
  return out;
}

/** 收缩：只保留变更块前后各 ctx 行上下文，其余压成一枚「……」 */
function shrink(ops: DiffLine[], ctx: number): DiffLine[] {
  const keep = new Array(ops.length).fill(false);
  ops.forEach((op, idx) => {
    if (op.t !== '=') {
      for (let k = Math.max(0, idx - ctx); k <= Math.min(ops.length - 1, idx + ctx); k++) keep[k] = true;
    }
  });
  const out: DiffLine[] = [];
  let skipping = false;
  for (let idx = 0; idx < ops.length; idx++) {
    if (keep[idx]) { out.push(ops[idx]); skipping = false; }
    else if (!skipping) { out.push({ t: '=', s: '……' }); skipping = true; }
  }
  return out;
}

function truncStr(s: string, max = 4000): string {
  // truncSafe 而非 slice：切点撞上 emoji 会劈出半截代理项，被严格上游判 400
  return s.length > max ? `${truncSafe(s, max)}\n……（内容过长已截断）` : s;
}

/** read_file 单次返回的默认行数（防止一次把长文件全塞进上下文） */
const READ_DEFAULT_LINES = 400;
/** read_file 单次返回的最大行数（模型显式指定 limit 时的上限） */
const READ_MAX_LINES = 2000;
/** 单行内容在搜索结果里的截断长度 */
const SEARCH_LINE_MAX = 240;
/** 搜索结果条数上限（每条含文件:行号 + 该行内容） */
const SEARCH_HIT_CAP = 120;

export interface ToolResult {
  ok: boolean;
  output: string;
  change?: FileChange;
}

/**
 * 按行切出 [offset, offset+limit) 区间的文本，并返回带「总行数 / 本次区间 / 继续读法」的头部。
 * 这是「读到文件后半段」的唯一正路——历史 bug：read_file 只返回文件开头，
 * 于是模型为了看第 675 行只能换个关键词反复 search_text，形成死循环。
 */
function readRange(text: string, cwdRel: string, offset: number, limit: number): string {
  const lines = text.split('\n');
  const total = lines.length;
  const start = Math.min(Math.max(1, offset), total);
  const end = Math.min(start + limit - 1, total);
  const body = lines.slice(start - 1, end).join('\n');
  const more = end < total ? `。可用 read_file {path:"${cwdRel}", offset:${end + 1}} 继续读后面` : '';
  return `文件 ${cwdRel}：共 ${total} 行，本次返回第 ${start}-${end} 行${more}\n${body}`;
}

export function runTool(name: string, args: Record<string, unknown>, sessionId: string): ToolResult {
  const argPath = typeof args.path === 'string' ? args.path : '';
  // 缺 path 与「非法路径」是两回事：分开报，否则模型会误以为路径写错而反复改路径。
  if (!argPath.trim() && name !== 'search_text') {
    return fail(name, '', sessionId, `缺少 path 参数（${name} 必须传相对路径，如 plugins/xxx/index.js）`);
  }
  try {
    switch (name) {
      case 'list_dir': {
        const c = checkPath(argPath, 'read');
        if (!c.ok) return fail(name, argPath, sessionId, c.reason);
        const entries = fs.readdirSync(c.absPath, { withFileTypes: true });
        const lines = entries.slice(0, 500).map((e) => `${e.isDirectory() ? '[目录]' : '[文件]'} ${e.name}`);
        return ok(name, argPath, sessionId, lines.length ? lines.join('\n') : '（空目录）');
      }
      case 'read_file': {
        const c = checkPath(argPath, 'read');
        if (!c.ok) return fail(name, argPath, sessionId, c.reason);
        const st = fs.statSync(c.absPath);
        if (st.isDirectory()) return fail(name, argPath, sessionId, '目标是目录，不是文件（列目录请用 list_dir）');
        if (st.size > MAX_READ_BYTES) {
          return fail(name, argPath, sessionId, `文件过大（${st.size} 字节），超过单次读取上限 ${MAX_READ_BYTES} 字节`);
        }
        const content = fs.readFileSync(c.absPath, 'utf-8');
        // offset 为 1 起的起始行号；不给 limit 时默认 400 行（小文件一次读完，大文件自动分页）
        const rawOffset = Number(args.offset);
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 1;
        const rawLimit = Number(args.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), READ_MAX_LINES)
          : READ_DEFAULT_LINES;
        return ok(name, argPath, sessionId, readRange(content, c.relPath, offset, limit));
      }
      case 'write_file': {
        const content = typeof args.content === 'string' ? args.content : '';
        const c = checkPath(argPath, 'write');
        if (!c.ok) return fail(name, argPath, sessionId, c.reason);
        if (fs.existsSync(c.absPath) && fs.statSync(c.absPath).isDirectory()) {
          return fail(name, argPath, sessionId, '目标路径是目录，无法写入');
        }
        const existed = fs.existsSync(c.absPath);
        const oldText = existed ? fs.readFileSync(c.absPath, 'utf-8') : '';
        const d = lineDiffResult(oldText, content);
        const change: FileChange = {
          path: c.relPath,
          kind: existed ? 'modify' : 'create',
          diff: d.ops,
          added: d.added,
          removed: d.removed,
          truncated: d.truncated,
        };
        // 人工确认闸门：开启时先入暂存区，用户在 AI 页应用后才真正写盘。
        // 关闭（aiWriteConfirm=false）则保持直写行为，工作流与旧版完全一致。
        if (configService.getConfig().aiWriteConfirm !== false) {
          const record = stageWrite({
            sessionId,
            relPath: c.relPath,
            kind: change.kind,
            oldContent: existed ? oldText : null,
            newContent: content,
          });
          audit({ action: 'write_file.staged', relPath: c.relPath, ok: true, sessionId });
          return {
            ok: true,
            output: `已暂存对 ${c.relPath} 的${existed ? '修改' : '新建'}（${content.length} 字符，diff 已展示给用户）。`
              + `该文件尚未写入磁盘——用户确认应用后才会生效。请勿重复提交相同改动，`
              + `可告知用户在「待应用改动」面板中应用或放弃。`,
            change: { ...change, staged: true, stagedId: record.id },
          };
        }
        fs.mkdirSync(path.dirname(c.absPath), { recursive: true });
        fs.writeFileSync(c.absPath, content, 'utf-8');
        return { ok: true, output: `已${existed ? '修改' : '创建'}文件 ${c.relPath}（${content.length} 字符）`, change };
      }
      case 'edit_file': {
        const oldTextArg = typeof args.oldText === 'string' ? args.oldText : '';
        const newTextArg = typeof args.newText === 'string' ? args.newText : '';
        const c = checkPath(argPath, 'write');
        if (!c.ok) return fail(name, argPath, sessionId, c.reason);
        if (!fs.existsSync(c.absPath)) return fail(name, argPath, sessionId, '文件不存在，请先用 write_file 创建');
        const text = fs.readFileSync(c.absPath, 'utf-8');
        if (!oldTextArg || !text.includes(oldTextArg)) {
          return fail(name, argPath, sessionId, 'oldText 在文件中未找到精确匹配，请读取文件后重试（注意空白与换行）');
        }
        const next = text.replace(oldTextArg, newTextArg);
        const d = lineDiffResult(text, next);
        const change: FileChange = {
          path: c.relPath,
          kind: 'modify',
          diff: d.ops,
          added: d.added,
          removed: d.removed,
          truncated: d.truncated,
        };
        // 同 write_file：闸门开启时入暂存区，等用户应用
        if (configService.getConfig().aiWriteConfirm !== false) {
          const record = stageWrite({
            sessionId,
            relPath: c.relPath,
            kind: 'modify',
            oldContent: text,
            newContent: next,
          });
          audit({ action: 'edit_file.staged', relPath: c.relPath, ok: true, sessionId });
          return {
            ok: true,
            output: `已暂存对 ${c.relPath} 的修改（diff 已展示给用户）。该文件尚未写入磁盘——`
              + `用户确认应用后才会生效。请勿重复提交相同改动，可告知用户在「待应用改动」面板中应用或放弃。`,
            change: { ...change, staged: true, stagedId: record.id },
          };
        }
        fs.writeFileSync(c.absPath, next, 'utf-8');
        return { ok: true, output: `已修改文件 ${c.relPath}`, change };
      }
      case 'search_text': {
        const query = typeof args.query === 'string' ? args.query : '';
        if (!query) return fail(name, argPath, sessionId, '缺少 query 参数');
        const base = argPath || 'plugins';
        const c = checkPath(base, 'read');
        if (!c.ok) return fail(name, argPath, sessionId, c.reason);
        const hits: string[] = [];
        let truncated = false;
        const walk = (dir: string, depth: number) => {
          if (hits.length >= SEARCH_HIT_CAP || depth > 8) return;
          let entries: fs.Dirent[];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (hits.length >= SEARCH_HIT_CAP) { truncated = true; return; }
            const full = path.join(dir, e.name);
            // 逐文件过黑名单：search_text 只在入口校验一次的话，搜 data/ 会把 config.json 等内容带出来
            const rel = path.relative(PATHS.root, full).split(path.sep).join('/');
            if (isSensitiveRel(rel)) continue;
            if (e.isDirectory()) { walk(full, depth + 1); continue; }
            try {
              const st = fs.statSync(full);
              if (st.size > MAX_READ_BYTES) continue;
              const text = fs.readFileSync(full, 'utf-8');
              const lines = text.split('\n');
              // 逐行扫描：一个文件里的所有命中都要列出（历史 bug：只用 indexOf 取第一处，
              // 且只回「文件:行号」不给内容，模型无法判断命中是否相关，只能再 read_file 瞎猜）
              for (let ln = 0; ln < lines.length; ln++) {
                if (!lines[ln].includes(query)) continue;
                if (hits.length >= SEARCH_HIT_CAP) { truncated = true; return; }
                hits.push(`${rel}:${ln + 1}: ${truncStr(lines[ln].trim(), SEARCH_LINE_MAX)}`);
              }
            } catch { /* 二进制或不可读文件跳过 */ }
          }
        };
        walk(c.absPath, 0);
        if (!hits.length) return ok(name, argPath, sessionId, `无匹配结果（在 ${c.relPath} 下未找到包含「${query}」的文本）`);
        const head = `命中 ${hits.length}${truncated ? '+' : ''} 处（${c.relPath}）`;
        const tail = truncated ? `\n……（命中过多，已截断到 ${SEARCH_HIT_CAP} 条）` : '';
        return ok(name, argPath, sessionId, `${head}\n${hits.join('\n')}${tail}`);
      }
      default:
        return fail(name, argPath, sessionId, `未知工具：${name}`);
    }
  } catch (err) {
    return fail(name, argPath, sessionId, err instanceof Error ? err.message : String(err));
  }
}

/** 工具执行结果携带的授权事件（供 agent 转发到 SSE） */
export interface AsyncToolResult extends ToolResult {
  events?: Record<string, unknown>[];
}

/**
 * http_request：自由发起 HTTP(S) 请求。
 * 只允许 http/https，禁止 file:// 等协议；响应体截断到 HTTP_MAX_BODY。
 */
export async function httpRequestTool(args: Record<string, unknown>, sessionId: string): Promise<ToolResult> {
  const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return fail('http_request', rawUrl, sessionId, 'url 不是合法地址');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return fail('http_request', rawUrl, sessionId, '只允许 http/https 协议');
  }
  const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
    return fail('http_request', rawUrl, sessionId, `不支持的方法 ${method}`);
  }
  const headers: Record<string, string> = {};
  if (args.headers && typeof args.headers === 'object') {
    for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k.slice(0, 120)] = v.slice(0, 4000);
    }
  }
  let body: string | undefined;
  if (args.body !== undefined && args.body !== null) {
    body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
    if (body.length > HTTP_MAX_BODY) return fail('http_request', rawUrl, sessionId, '请求体过大');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(u, { method, headers, body, signal: ac.signal, redirect: 'follow' });
    const text = await res.text();
    const cut = text.length > HTTP_MAX_BODY;
    const out = [
      `HTTP ${res.status} ${res.statusText}`,
      `URL: ${res.url}`,
      `响应头: ${JSON.stringify(Object.fromEntries(res.headers.entries()))}`,
      '',
      cut ? truncSafe(text, HTTP_MAX_BODY) + `\n……（响应体 ${text.length} 字符，已截断）` : text,
    ].join('\n');
    return ok('http_request', rawUrl, sessionId, out);
  } catch (e) {
    return fail('http_request', rawUrl, sessionId, `请求失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * run_command：执行命令/脚本。必须经用户授权（本次 / 本会话自动 / 拒绝）。
 * 工作目录强制锁在 data/AI_data/，命令里出现的路径如果指向项目其它目录由用户自行负责，
 * 但进程的 cwd 一定是 AI 工作区，脚本产物不会落到别处。
 */
export async function runCommandTool(
  args: Record<string, unknown>,
  sessionId: string,
  broadcast: (ev: Record<string, unknown>) => void,
): Promise<AsyncToolResult> {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) return fail('run_command', '', sessionId, '缺少 command 参数');
  // cwd 锁在 data/AI_data 只限制「默认落点」，命令里的 ../ 仍能读写 plugins/ 等目录，
  // 一旦写文件就绕过写入确认闸门。这里在弹授权之前先拦掉路径穿越；
  // 读插件代码请用 read_file（白名单已含 plugins/），写文件请用 write_file 走确认。
  if (/(?:^|[\s"'`(])[^\s"'`()]*\.\.[\\/]/.test(command)) {
    return fail(
      'run_command',
      command,
      sessionId,
      '命令包含 ../ 或 ..\\ 形式的路径穿越，可能写出 AI 工作区并绕过写入确认闸门。'
        + '读项目内文件请用 read_file，写文件请用 write_file / edit_file，由用户在「待应用改动」面板确认。',
    );
  }
  fs.mkdirSync(EXEC_CWD, { recursive: true });

  let decision: ExecDecision;
  if (isAutoApproved(sessionId)) {
    decision = 'session';
  } else {
    decision = await requestExecAuth(sessionId, command, broadcast);
  }
  if (decision === 'deny') {
    return { ...fail('run_command', command, sessionId, '用户拒绝了本次命令执行'), events: [{ type: 'exec_auth_resolved', decision: 'deny' }] };
  }

  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const out = await new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    let done = false;
    const finish = (r: { code: number; stdout: string; stderr: string; timedOut: boolean }) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    // 用 exec（内部走 shell -c）而不是 execFile(cmd.exe, ['/d', '/c', command])：
    // 后者在 Windows 会再给 command 整体加一层引号，把 `python -c "..." ` 里的双引号吃掉，
    // 明明授权通过、命令也跑了，却报 SyntaxError。交给 shell 自己解析才与模型写命令的直觉一致。
    const child = exec(
      command,
      {
        cwd: EXEC_CWD,
        shell,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_OUTPUT * 2,
        windowsHide: true,
        env: { ...process.env, KAKAKE_AI_EXEC: '1' },
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null }) | null;
        finish({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || '').slice(0, EXEC_MAX_OUTPUT),
          stderr: String(stderr || '').slice(0, EXEC_MAX_OUTPUT),
          timedOut: Boolean(e && (e.code === 'ETIMEDOUT' || (e.killed && e.signal === 'SIGTERM'))),
        });
      },
    );
    void child;
  });

  const text = [
    `工作目录: ${AI_WORK_DIR_REL}/`,
    `授权方式: ${decision === 'session' ? '本会话自动同意' : '本次同意'}`,
    `退出码: ${out.code}${out.timedOut ? '（超时）' : ''}`,
    out.stdout ? `\n--- stdout ---\n${out.stdout}` : '',
    out.stderr ? `\n--- stderr ---\n${out.stderr}` : '',
  ].filter(Boolean).join('\n');
  const events = decision === 'once' ? [{ type: 'exec_auth_resolved', decision: 'once' }] : undefined;
  return out.code === 0
    ? { ...ok('run_command', command, sessionId, text), events }
    : { ...execFail(command, sessionId, text), events };
}

/** 命令已获授权但退出码非 0：这是执行失败，不是权限拒绝，文案必须区分开 */
function execFail(command: string, sessionId: string, output: string): ToolResult {
  audit({ action: 'run_command', relPath: command, ok: false, reason: output, sessionId });
  return { ok: false, output };
}

function ok(name: string, rel: string, sessionId: string, output: string): ToolResult {
  audit({ action: name, relPath: rel || undefined, ok: true, sessionId });
  return { ok: true, output };
}

function fail(name: string, rel: string, sessionId: string, reason: string): ToolResult {
  audit({ action: name, relPath: rel || undefined, ok: false, reason, sessionId });
  return { ok: false, output: `操作被拒绝：${reason}` };
}
