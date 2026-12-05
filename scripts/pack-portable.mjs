#!/usr/bin/env node
/**
 * 便携版双平台打包：产出 dist/kakake-win-x64 与 dist/kakake-linux-x64（目录），
 * 并各自压成同名 zip（dist/kakake-win-x64.zip / dist/kakake-linux-x64.zip），可直接分发。
 * 仅开发机发版用；最终用户无需安装系统 Node。
 *
 * 用法: node scripts/pack-portable.mjs
 * 环境变量:
 *   KAKAKE_PORTABLE_NODE=v22.23.4  指定内置 Node 版本（需带 v 前缀）
 *   KAKAKE_NODE_MIRROR=https://npmmirror.com/mirrors/node  优先镜像（默认会回退国内镜像）
 *   KAKAKE_PACK_VERBOSE=1  直通子进程原始输出（不用转轮，便于排查构建/安装报错）
 *   KAKAKE_PACK_PLAIN=1 / NO_COLOR=1  关闭颜色与动画（纯文本，适合日志重定向 / CI）
 *   KAKAKE_NPM_REGISTRY=https://registry.npmmirror.com  指定 npm 下载源（设置后跳过镜像选择菜单）
 *   KAKAKE_PACK_ZIP_LEVEL=1  成品 zip 压缩级别（1 最快，9 最小；默认 1，失败自动回退系统工具）
 */
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import readline from 'node:readline';
import path from 'node:path';
import zlib from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { acquireBuildLock } from './build-lock.mjs';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const CACHE = path.join(DIST, '.cache', 'node-dist');
const isWin = process.platform === 'win32';

/* ─────────────────── 临时目录（绕开系统 %TEMP% 权限问题） ───────────────────
 * 症状：Vite 构建收尾时 esbuild 清理系统 %TEMP% 报
 *   [vite:esbuild-transpile] remove C:\Users\...\AppData\Local\Temp\esbuild-xxxx: Access is denied.
 * 这是安全软件 / 目录权限导致的，换台机器就复现不了，但一发作就把整个打包打死。
 * 对策：把 TMP/TEMP/TMPDIR 指到项目内目录。子进程（vite / npm / esbuild）继承此 env，
 * Node 的 os.tmpdir() 每次调用都重读 env，因此运行时改是生效的。
 */
const PACK_TMP = path.join(ROOT, '.pack-tmp');

function useProjectTmp() {
  try {
    fs.rmSync(PACK_TMP, { recursive: true, force: true });
    fs.mkdirSync(PACK_TMP, { recursive: true });
    // 先探一次真实写入再改 env：万一项目目录也不可写，改了反而更糟
    const probe = path.join(PACK_TMP, '.probe');
    fs.writeFileSync(probe, 'x', 'utf8');
    fs.rmSync(probe, { force: true });
    process.env.TMP = PACK_TMP;
    process.env.TEMP = PACK_TMP;
    process.env.TMPDIR = PACK_TMP;
    return true;
  } catch {
    return false;
  }
}

function cleanupProjectTmp() {
  try { fs.rmSync(PACK_TMP, { recursive: true, force: true }); } catch { /* 清理失败无所谓 */ }
}

// 顶层立即生效，保证后续所有子进程都继承；退出（含 fail 抛错）时清掉
const PACK_TMP_ON = useProjectTmp();
process.on('exit', cleanupProjectTmp);

/** 用 node 直接跑 npm-cli，避免 Windows 上 shell:true 触发 DEP0190 */
function resolveNpmCli() {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/** 内置运行时：Node 22 LTS。选 22 线是因为官方 2026-10 安全修复只发了 26.x/24.x/22.x，20.x 已 EOL 且无补丁 */
const NODE_VER = String(process.env.KAKAKE_PORTABLE_NODE || 'v22.23.4').trim();

const WIN_NAME = `node-${NODE_VER}-win-x64`;
const LINUX_NAME = `node-${NODE_VER}-linux-x64`;
const WIN_ZIP = `${WIN_NAME}.zip`;
const LINUX_TGZ = `${LINUX_NAME}.tar.gz`;

/* ───────────────────────── 终端 UI（零依赖，纯 ANSI） ───────────────────────── */

const PLAIN = process.env.KAKAKE_PACK_PLAIN === '1';
const VERBOSE = process.env.KAKAKE_PACK_VERBOSE === '1';
const IS_TTY = !!process.stdout.isTTY && !PLAIN;
const USE_COLOR = process.env.FORCE_COLOR
  ? true
  : (!process.env.NO_COLOR && !PLAIN && IS_TTY);
// Windows Terminal / VSCode / 现代终端字体带 Braille；老 conhost 退回 ASCII 转轮
const FANCY_GLYPH = !!(process.env.WT_SESSION || process.env.TERM_PROGRAM || process.env.VSCODE_PID);

const wrap = (open, close) => (s) => (USE_COLOR ? `\x1b[${open}m${s}\x1b[${close}m` : `${s}`);
const c = {
  reset: (s) => s,
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
  teal: (s) => (USE_COLOR ? `\x1b[38;5;44m${s}\x1b[39m` : `${s}`),
};

/** 显示宽度：CJK/全角算 2 列，用于横线与对齐 */
function dispWidth(str) {
  // eslint-disable-next-line no-control-regex
  const clean = str.replace(/\x1b\[[0-9;]*m/g, '');
  let w = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    w += (cp >= 0x1100 && (
      cp <= 0x115f
      || (cp >= 0x2e80 && cp <= 0xa4cf)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe30 && cp <= 0xfe4f)
      || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
    )) ? 2 : 1;
  }
  return w;
}

const CURSOR_HIDE = '\x1b[?25l';
const CURSOR_SHOW = '\x1b[?25h';
const CLEAR_LINE = '\x1b[2K';
let cursorHidden = false;
function hideCursor() { if (IS_TTY && !cursorHidden) { process.stdout.write(CURSOR_HIDE); cursorHidden = true; } }
function showCursor() { if (IS_TTY && cursorHidden) { process.stdout.write(CURSOR_SHOW); cursorHidden = false; } }
process.on('exit', showCursor);

const T0 = Date.now();
function fmtDur(ms) {
  const s = ms / 1000;
  if (s < 1) return `${Math.round(ms)}ms`;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(Math.round(s - m * 60)).padStart(2, '0')}s`;
}

/** 顶部横幅 */
function banner() {
  const width = 52;
  const rule = c.teal('─'.repeat(width));
  console.log('');
  console.log(rule);
  console.log(`  ${c.bold(c.teal('咔咔珂'))} ${c.bold('· 便携版双平台打包')}   ${c.dim('Kakake Portable Packer')}`);
  console.log(`  ${c.dim(`内置 Node ${NODE_VER}   ·   Windows x64  +  Linux x64`)}`);
  if (!PACK_TMP_ON) {
    console.log(`  ${c.yellow('!')} ${c.dim('无法改用项目内临时目录，若 esbuild 报 Access is denied 请手动指定 TMP')}`);
  }
  console.log(rule);
}

let phaseNo = 0;
const PHASE_TOTAL = 6;
/** 阶段标题 */
function phase(title) {
  phaseNo += 1;
  console.log('');
  console.log(`${c.bold(c.cyan(`[${phaseNo}/${PHASE_TOTAL}]`))} ${c.bold(title)}`);
}

/** 次级信息行（缩进 · 灰） */
function log(msg) {
  console.log(`   ${c.gray('·')} ${c.gray(String(msg))}`);
}
function okLine(msg, extra) {
  console.log(`   ${c.green('✓')} ${msg}${extra ? `  ${c.dim(extra)}` : ''}`);
}
function warnLine(msg) {
  console.log(`   ${c.yellow('!')} ${c.yellow(String(msg))}`);
}

function fail(msg, code = 1) {
  showCursor();
  console.error(`\n${c.red('✗')} ${c.bold(c.red('打包失败'))} ${c.dim('· ' + fmtDur(Date.now() - T0))}`);
  console.error(`  ${c.red(String(msg))}`);
  process.exit(code);
}

const SPIN_FRAMES = FANCY_GLYPH
  ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  : ['-', '\\', '|', '/'];

/** 转轮：仅在 TTY 下动画；非 TTY 打一行静态提示 */
function spinner(label) {
  const start = Date.now();
  if (!IS_TTY) {
    process.stdout.write(`   ${c.gray('·')} ${label}…\n`);
    let text = label;
    return {
      text: (t) => { text = t; },
      succeed: (extra) => okLine(text, extra || fmtDur(Date.now() - start)),
      fail: () => {},
      stop: () => {},
    };
  }
  let i = 0;
  let text = label;
  hideCursor();
  const render = () => {
    const f = SPIN_FRAMES[i = (i + 1) % SPIN_FRAMES.length];
    process.stdout.write(`\r${CLEAR_LINE}   ${c.cyan(f)} ${text}  ${c.dim(fmtDur(Date.now() - start))}`);
  };
  const timer = setInterval(render, 90);
  render();
  const finish = (mark, extra) => {
    clearInterval(timer);
    process.stdout.write(`\r${CLEAR_LINE}   ${mark} ${text}  ${c.dim(extra ?? fmtDur(Date.now() - start))}\n`);
    showCursor();
  };
  return {
    text: (t) => { text = t; },
    succeed: (extra) => finish(c.green('✓'), extra),
    fail: () => finish(c.red('✗')),
    stop: () => { clearInterval(timer); process.stdout.write(`\r${CLEAR_LINE}`); showCursor(); },
  };
}

/**
 * 跑子进程并显示转轮（TTY）或直通输出（非 TTY / VERBOSE）。
 * 静默模式下捕获输出，失败时打印尾部日志便于排查。
 */
function run(label, cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...(opts.env || {}) };
    const cwd = opts.cwd ?? ROOT;

    if (opts.live || VERBOSE || !IS_TTY) {
      console.log(`   ${c.cyan('▶')} ${label}`);
      const child = spawn(cmd, args, { cwd, stdio: 'inherit', env });
      child.on('error', (e) => reject(e));
      child.on('close', (code) => (code === 0
        ? resolve()
        : reject(new Error(`${label} 失败（exit ${code}）`))));
      return;
    }

    const sp = spinner(label);
    let tail = '';
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
    const onData = (d) => { tail = (tail + d.toString()).slice(-6000); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { sp.fail(); reject(e); });
    child.on('close', (code) => {
      if (code === 0) { sp.succeed(); resolve(); return; }
      sp.fail();
      const lines = tail.trim().split(/\r?\n/).slice(-12);
      if (lines.length) {
        console.log(c.dim('     ── 子进程输出末尾 ──'));
        for (const ln of lines) console.log(c.dim(`     ${ln}`));
      }
      reject(new Error(`${label} 失败（exit ${code}）`));
    });
  });
}

/** 同步跑子进程（仅内部短命令用，如 tar 列表/解压），失败即退出 */
function runSyncQuiet(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    stdio: opts.stdio ?? 'ignore',
    encoding: opts.encoding,
    shell: false,
    maxBuffer: opts.maxBuffer,
    env: { ...process.env, ...(opts.env || {}) },
  });
  return r;
}

function ensureNodeVersion() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (!Number.isFinite(major) || major < 20) {
    fail(`打包需要本机 Node.js 20+（当前 ${process.versions.node}）`);
  }
}

/** 下载进度条（TTY 单行原地刷新） */
function renderDownloadBar(received, total, elapsedMs) {
  const rMb = (received / 1048576).toFixed(1);
  const speed = elapsedMs > 0 ? received / 1048576 / (elapsedMs / 1000) : 0;
  const spd = `${speed.toFixed(1)} MB/s`;
  if (total > 0) {
    const width = 22;
    const ratio = Math.min(1, received / total);
    const filled = Math.round(ratio * width);
    const bar = c.teal('█'.repeat(filled)) + c.dim('░'.repeat(width - filled));
    const pct = String(Math.floor(ratio * 100)).padStart(3, ' ');
    process.stdout.write(`\r${CLEAR_LINE}   ${c.cyan('↓')} ${bar} ${pct}%  ${rMb}/${(total / 1048576).toFixed(1)} MB  ${c.dim(spd)}`);
  } else {
    process.stdout.write(`\r${CLEAR_LINE}   ${c.cyan('↓')} ${rMb} MB  ${c.dim(spd)}`);
  }
}

function download(url, dest, { idleMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const file = createWriteStream(dest);
    let settled = false;
    let idleTimer = null;
    let received = 0;
    let total = 0;
    let lastLog = 0;
    const dlStart = Date.now();
    hideCursor();

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (IS_TTY) { process.stdout.write(`\r${CLEAR_LINE}`); showCursor(); }
    };
    const failDownload = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      file.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const ok = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const bumpIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        failDownload(new Error(`download stalled (no data for ${Math.round(idleMs / 1000)}s): ${url}`));
      }, idleMs);
    };

    const get = (u, redirects = 0) => {
      if (redirects > 8) {
        failDownload(new Error('too many redirects'));
        return;
      }
      const lib = u.startsWith('https') ? https : http;
      const req = lib.get(u, { timeout: 30_000 }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          get(res.headers.location, redirects + 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          failDownload(new Error(`HTTP ${res.statusCode} for ${u}`));
          return;
        }
        total = Number(res.headers['content-length']) || 0;
        bumpIdle();
        res.on('data', (chunk) => {
          received += chunk.length;
          bumpIdle();
          const now = Date.now();
          const interval = IS_TTY ? 90 : 1500;
          if (now - lastLog > interval) {
            lastLog = now;
            if (IS_TTY) {
              renderDownloadBar(received, total, now - dlStart);
            } else {
              const mb = (received / (1024 * 1024)).toFixed(1);
              const of = total ? ` / ${(total / (1024 * 1024)).toFixed(1)}` : '';
              log(`  … ${mb}${of} MB`);
            }
          }
        });
        pipeline(res, file).then(ok).catch(failDownload);
      });
      req.on('timeout', () => {
        req.destroy();
        failDownload(new Error(`connect timeout: ${u}`));
      });
      req.on('error', failDownload);
    };
    get(url);
  });
}

function mirrorUrls(fileName) {
  const custom = String(process.env.KAKAKE_NODE_MIRROR || '').trim().replace(/\/$/, '');
  const urls = [];
  if (custom) urls.push(`${custom}/${NODE_VER}/${fileName}`);
  // 国内常用镜像优先，避免 nodejs.org 长时间 0 字节卡住
  urls.push(`https://cdn.npmmirror.com/binaries/node/${NODE_VER}/${fileName}`);
  urls.push(`https://npmmirror.com/mirrors/node/${NODE_VER}/${fileName}`);
  urls.push(`https://nodejs.org/dist/${NODE_VER}/${fileName}`);
  return [...new Set(urls)];
}

async function ensureCached(fileName) {
  fs.mkdirSync(CACHE, { recursive: true });
  const dest = path.join(CACHE, fileName);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1_000_000) {
    okLine(`${fileName}`, `缓存命中 · ${(fs.statSync(dest).size / 1048576).toFixed(1)} MB`);
    return dest;
  }
  const tmp = `${dest}.part`;
  const urls = mirrorUrls(fileName);
  let lastErr = null;
  for (const url of urls) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      let host = url;
      try { host = new URL(url).host; } catch { /* keep raw */ }
      log(`下载 ${fileName} ← ${host}`);
      await download(url, tmp);
      const size = fs.statSync(tmp).size;
      if (size < 1_000_000) throw new Error(`文件过小（${size} bytes）`);
      fs.renameSync(tmp, dest);
      okLine(`${fileName}`, `${(size / 1048576).toFixed(1)} MB`);
      return dest;
    } catch (e) {
      lastErr = e;
      warnLine(`源失败：${e.message || e}`);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
  throw lastErr || new Error(`failed to download ${fileName}`);
}

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
}

function copyFile(src, dest) {
  mkdirp(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

/** 递归复制，可跳过目录名 */
function copyTree(src, dest, { skipDirNames = [] } = {}) {
  if (!fs.existsSync(src)) return;
  const st = fs.statSync(src);
  if (st.isFile()) {
    copyFile(src, dest);
    return;
  }
  mkdirp(dest);
  for (const name of fs.readdirSync(src)) {
    if (skipDirNames.includes(name)) continue;
    copyTree(path.join(src, name), path.join(dest, name), { skipDirNames });
  }
}

/**
 * 异步递归复制：每复制若干文件就让出事件循环，
 * 让转轮能实时转动并回报已复制文件数。返回文件总数。
 */
async function copyTreeCounted(src, dest, { skipDirNames = [], onTick } = {}) {
  if (!fs.existsSync(src)) return 0;
  let count = 0;
  const stack = [[src, dest]];
  while (stack.length) {
    const [s, d] = stack.pop();
    const st = fs.statSync(s);
    if (st.isFile()) {
      copyFile(s, d);
      count += 1;
      if (count % 250 === 0) {
        onTick?.(count);
        await new Promise((r) => setImmediate(r));
      }
      continue;
    }
    mkdirp(d);
    for (const name of fs.readdirSync(s)) {
      if (skipDirNames.includes(name)) continue;
      stack.push([path.join(s, name), path.join(d, name)]);
    }
  }
  onTick?.(count);
  return count;
}

/** Windows 自带的 bsdtar（支持 zip）。PATH 里若混进 Git/MSYS 的 GNU tar 则不支持 zip。 */
function windowsSystemTar() {
  if (process.platform !== 'win32') return null;
  const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(p) ? p : null;
}

// 统一 tar 可执行文件。Windows 上必须优先用系统的 bsdtar，原因有两个：
//   1) Git Bash / MSYS 的 GNU tar 不支持 zip，解 .zip 会报「not look like a tar archive」
//   2) GNU tar 遇到「C:/...」这类绝对路径会把盘符当远程主机名，报「Cannot connect to C: resolve failed」
// 两者 bsdtar 都没问题。非 Windows 没有盘符概念，直接用 PATH 里的 tar。
const TAR_BIN = windowsSystemTar() || 'tar';

function extractZip(zipPath, outDir) {
  rmrf(outDir);
  mkdirp(outDir);
  // Linux CI 上的 tar 是 GNU tar，不支持 zip；优先用 unzip / python3 zipfile。
  if (process.platform !== 'win32') {
    const u = runSyncQuiet('unzip', ['-q', '-o', zipPath, '-d', outDir]);
    if (!u.error && u.status === 0) return;
    const py = runSyncQuiet('python3', ['-m', 'zipfile', '-e', zipPath, outDir]);
    if (!py.error && py.status === 0) return;
  }
  // Windows 10+ 自带 bsdtar 可解 zip，无需 adm-zip。
  // 坑：PATH 里若混进 Git Bash / MSYS 的 GNU tar（不支持 zip），`tar -xf x.zip` 会报
  // 「This does not look like a tar archive」。所以 Windows 上先点名 System32\tar.exe，
  // 再回退 PATH 里的 tar，最后用 PowerShell Expand-Archive 兜底。
  const sysTar = windowsSystemTar();
  if (sysTar) {
    const r = runSyncQuiet(sysTar, ['-xf', zipPath, '-C', outDir]);
    if (!r.error && r.status === 0) return;
  }
  const r2 = runSyncQuiet(TAR_BIN, ['-xf', zipPath, '-C', outDir]);
  if (!r2.error && r2.status === 0) return;

  const ps = runSyncQuiet('powershell', [
    '-NoProfile', '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`,
  ]);
  if (ps.error || ps.status !== 0) fail(`tar extract zip failed: ${zipPath}`);
}

function extractTarGz(tgzPath, outDir) {
  rmrf(outDir);
  mkdirp(outDir);
  // Windows 10+ / 各平台自带 tar
  const r = runSyncQuiet(TAR_BIN, ['-xzf', tgzPath, '-C', outDir]);
  if (r.error) fail(`tar: ${r.error.message}（请确认系统有 tar）`);
  if (r.status !== 0) fail(`tar extract failed: ${tgzPath}`);
}

/**
 * 在 Windows 上解压完整 Linux Node 会因 npm/npx 符号链接失败。
 * 便携运行只需 bin/node，单独抽出该文件。
 */
function extractLinuxNodeBinary(tgzPath, runtimeDest) {
  const tmp = path.join(CACHE, 'extract-linux-node');
  rmrf(tmp);
  mkdirp(tmp);

  const list = runSyncQuiet(TAR_BIN, ['-tzf', tgzPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (list.error) fail(`tar -tzf: ${list.error.message}`);
  if (list.status !== 0) fail(`tar list failed: ${tgzPath}`);

  const entries = String(list.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const nodeEntry = entries.find(
    (e) => /(^|\/)bin\/node$/.test(e) && !e.includes('node_modules'),
  );
  if (!nodeEntry) fail(`在 ${path.basename(tgzPath)} 中未找到 bin/node`);

  const ext = runSyncQuiet(TAR_BIN, ['-xzf', tgzPath, '-C', tmp, nodeEntry]);
  if (ext.error) fail(`tar extract node: ${ext.error.message}`);
  if (ext.status !== 0) fail('tar extract bin/node failed');

  const extracted = path.join(tmp, ...nodeEntry.split('/'));
  if (!fs.existsSync(extracted)) fail(`解压后缺少 ${extracted}`);

  rmrf(runtimeDest);
  mkdirp(path.join(runtimeDest, 'bin'));
  const destNode = path.join(runtimeDest, 'bin', 'node');
  fs.copyFileSync(extracted, destNode);
  try {
    fs.chmodSync(destNode, 0o755);
  } catch { /* Windows 上 chmod 可能无效 */ }
  rmrf(tmp);
}

function findExtractedRoot(parent, expectPrefix) {
  const ents = fs.readdirSync(parent, { withFileTypes: true });
  const dir = ents.find((e) => e.isDirectory() && e.name.startsWith(expectPrefix));
  if (dir) return path.join(parent, dir.name);
  // 有的解压直接就是一层
  if (ents.length === 1 && ents[0].isDirectory()) {
    return path.join(parent, ents[0].name);
  }
  fail(`解压后未找到 ${expectPrefix}* 目录于 ${parent}`);
}

async function buildProject() {
  await run('构建 Web 控制台（Vite）', process.execPath, ['scripts/ensure-web.mjs', 'build', '--force']);
  await run('打包服务端 Bundle', process.execPath, ['scripts/build-server.mjs']);
  const serverMain = path.join(ROOT, 'packages', 'server', 'main.mjs');
  const webIndex = path.join(ROOT, 'packages', 'web', 'dist', 'index.html');
  if (!fs.existsSync(serverMain)) fail('缺少 packages/server/main.mjs');
  if (!fs.existsSync(webIndex)) fail('缺少 packages/web/dist/index.html');
}

/* ─────────────────── npm 镜像测速与选择 ───────────────────
 * npm install 每次都从零装生产依赖，走官方源在国内动辄数分钟。
 * 这里在开工前测一轮 TCP 连接延迟，让用户选下载源；
 * 选中的源通过 npm_config_registry 环境变量传给子进程，不改动用户的全局 npm 配置。
 * 内置 Node 运行时的下载链路自带国内镜像优先（见 mirrorUrls），无需在此选择。
 */
const NPM_MIRRORS = [
  { name: 'npmmirror（淘宝）', url: 'https://registry.npmmirror.com' },
  { name: '腾讯云镜像', url: 'https://mirrors.cloud.tencent.com/npm/' },
  { name: '华为云镜像', url: 'https://mirrors.huaweicloud.com/repository/npm/' },
  { name: 'npm 官方源', url: 'https://registry.npmjs.org' },
];

/** TCP 连接延迟（ms）：对镜像主机 443 端口做握手计时；失败 / 超时返回 null */
function tcpPingMs(host, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port: 443 });
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(Date.now() - started));
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}

/** 测一个镜像：连 3 次取最小值（最小往返最能反映线路质量）；全失败返回 null */
async function probeMirror(host) {
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const ms = await tcpPingMs(host);
    if (ms !== null) samples.push(ms);
  }
  return samples.length ? Math.min(...samples) : null;
}

/** 当前 npm 配置的 registry（读不到 / 非法返回空串） */
function currentNpmRegistry() {
  try {
    const npmCli = resolveNpmCli();
    let r;
    if (npmCli) {
      r = spawnSync(process.execPath, [npmCli, 'config', 'get', 'registry'], { encoding: 'utf8', timeout: 15_000 });
    } else if (isWin) {
      r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm config get registry'], { encoding: 'utf8', timeout: 15_000 });
    } else {
      r = spawnSync('npm', ['config', 'get', 'registry'], { encoding: 'utf8', timeout: 15_000 });
    }
    const out = String((r && r.stdout) || '').trim().replace(/\/$/, '');
    return /^https?:\/\//.test(out) ? out : '';
  } catch {
    return '';
  }
}

/** 单行问答（打包脚本是顺序流程，用完即关，不常驻） */
function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans ?? '').trim());
    });
  });
}

/**
 * 开工前选择 npm 下载源。
 * 返回 registry URL（注入 npm_config_registry）或 null（保持当前配置）。
 * KAKAKE_NPM_REGISTRY 环境变量显式指定时跳过菜单；非 TTY（CI / 重定向）同样跳过。
 */
async function pickNpmMirror() {
  const envOverride = String(process.env.KAKAKE_NPM_REGISTRY || '').trim();
  if (envOverride) {
    okLine('npm 下载源', `环境变量指定 ${envOverride}`);
    return envOverride;
  }
  if (!IS_TTY) return null;

  const current = currentNpmRegistry();
  const candidates = [...NPM_MIRRORS];
  if (current && !candidates.some((m) => m.url.replace(/\/$/, '') === current)) {
    candidates.unshift({ name: '当前 npm 配置', url: current });
  }

  console.log(`   ${c.cyan('i')} 本步骤需要下载：npm 生产依赖（数百个包，含 sharp 预编译二进制）`);
  console.log(`   ${c.dim('内置 Node 运行时另有国内镜像加速与下载进度条，无需选择')}`);
  console.log(`   ${c.dim('正在测速（TCP 连接延迟，3 次取最小值）…')}`);

  const probed = await Promise.all(candidates.map(async (m) => ({
    ...m,
    ms: await probeMirror(new URL(m.url).host),
  })));
  probed.sort((a, b) => (a.ms ?? Number.POSITIVE_INFINITY) - (b.ms ?? Number.POSITIVE_INFINITY));

  console.log('');
  console.log('   请选择 npm 下载源：');
  probed.forEach((m, i) => {
    const ms = (m.ms === null || m.ms === undefined) ? c.red('超时') : `${m.ms}ms`;
    const mark = [];
    if (i === 0 && m.ms !== null) mark.push('最快');
    if (current && m.url.replace(/\/$/, '') === current) mark.push('当前');
    console.log(`   [${i + 1}] ${m.name}  ${ms}${mark.length ? c.dim(`（${mark.join(' · ')}）`) : ''}`);
  });
  console.log('   [0] 不切换，保持当前 npm 配置');

  const ans = await ask(`   选择 [0-${probed.length}]（直接回车 = 用最快的）: `);
  let picked = null;
  if (ans === '') {
    picked = probed[0];
  } else if (/^\d+$/.test(ans)) {
    const n = Number(ans);
    if (n >= 1 && n <= probed.length) picked = probed[n - 1];
  }

  if (!picked) {
    okLine('npm 下载源', '保持当前配置');
    return null;
  }
  if (current && picked.url.replace(/\/$/, '') === current) {
    okLine('npm 下载源', `${picked.name}（与当前配置一致）`);
    return null;
  }
  okLine('npm 下载源', `${picked.name} · ${picked.url}`);
  return picked.url;
}

async function installProdDeps(prodRoot, registryOverride) {
  rmrf(prodRoot);
  mkdirp(prodRoot);
  copyFile(path.join(ROOT, 'package.json'), path.join(prodRoot, 'package.json'));
  const lock = path.join(ROOT, 'package-lock.json');
  if (fs.existsSync(lock)) copyFile(lock, path.join(prodRoot, 'package-lock.json'));
  // sharp 不在主 package.json 里（源码版由「设置 → 图片引擎环境」按需装到 data/runtime-deps，
  // 与 MKbot 插件共用一份），但便携版内置的 Node 不带 npm、装不了，所以这里把它注入生产依赖，
  // 让便携包自带一份可用的 sharp；运行时若没有共享副本，就会回退用这一份。
  injectPortableSharp(path.join(prodRoot, 'package.json'));
  const npmArgs = ['install', '--omit=dev', '--no-audit', '--no-fund'];
  // 选中镜像时用 npm_config_registry 环境变量传给子进程，不改用户的全局 npm 配置
  const npmEnv = registryOverride ? { npm_config_registry: registryOverride } : undefined;
  // live = 像 start.bat 一样直通 npm 原生输出与进度条（转轮模式会吞掉全部进度，看着像卡死）
  const npmOpts = { cwd: prodRoot, env: npmEnv, live: true };
  const npmCli = resolveNpmCli();
  const label = 'npm install 生产依赖（--omit=dev）';
  if (npmCli) {
    await run(label, process.execPath, [npmCli, ...npmArgs], npmOpts);
  } else if (isWin) {
    // 回退：cmd /c，且不把 args 交给 shell:true（避免 DEP0190）
    await run(label, process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm ${npmArgs.join(' ')}`], npmOpts);
  } else {
    await run(label, 'npm', npmArgs, npmOpts);
  }
  if (!fs.existsSync(path.join(prodRoot, 'node_modules'))) {
    fail('生产 node_modules 安装失败');
  }
}

/** 便携包专用：把 sharp 写进生产依赖（版本范围与 src/tools/sharp-loader.ts 的常量保持一致） */
const PORTABLE_SHARP_RANGE = '^0.35.5';

function injectPortableSharp(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.optionalDependencies = { ...(pkg.optionalDependencies || {}), sharp: PORTABLE_SHARP_RANGE };
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  } catch (e) {
    fail(`写入便携包 package.json 失败：${e && e.message ? e.message : e}`);
  }
}

function writeReadme(destDir, platform) {
  const text = `咔咔珂（Kakake）便携版 — ${platform}

无需安装系统 Node.js。

启动:
  Windows: 双击 启动.bat
  Linux:   chmod +x 启动.sh && ./启动.sh

默认控制台: http://127.0.0.1:8787

说明:
  - 内置 Node ${NODE_VER}
  - 数据目录 data/、log/、plugins/ 会在首次运行时自动创建
  - 请勿删除 runtime/ 与 node_modules/
  - 本包不含开发用 bootstrap；与源码版 start.bat 相互独立

【重要声明 · 关于更新】
  - 本免 Node.js 便携版为「一次性产品」，不支持在线更新，只能手动部署更新：
    下载新版便携包 → 解压 → 覆盖到原目录（保留 data/、log/、plugins/、plugins_two/ 数据目录即可）。
  - 只有开发版（源码版）才支持控制台内一键在线更新。
  - 控制台内若出现更新入口，对便携版一律以本声明为准，请勿用于便携版自更新。

版本见 package.json
`;
  fs.writeFileSync(path.join(destDir, 'README.txt'), text, 'utf8');
}

/**
 * 写入真实发行 tag，供控制台识别 beta/rc（package.json 的版本可能没带后缀）。
 * 打包时传 KAKAKE_RELEASE_TAG=0.7.0-rc.3；未传则回落 package.json 版本。
 */
function writeBuildInfo(destDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const envTag = String(process.env.KAKAKE_RELEASE_TAG || process.env.GITHUB_REF_NAME || '').trim();
  const tag = /^v?\d/i.test(envTag) ? envTag : `v${pkg.version}`;
  fs.writeFileSync(
    path.join(destDir, 'build-info.json'),
    `${JSON.stringify({ version: tag.replace(/^v/i, ''), tag, builtAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
}

function writeWinStarter(destDir) {
  const bat = `@echo off
setlocal EnableExtensions
cd /d "%~dp0"

REM ---- ANSI colors (ASCII-only: cmd.exe misparses UTF-8 under CJK code pages) ----
set "ESC="
if not defined NO_COLOR (
  for /F %%a in ('echo prompt $E ^| cmd') do set "ESC=%%a"
)
set "C_RED=%ESC%[31m"
set "C_CYAN=%ESC%[36m"
set "C_OFF=%ESC%[0m"

if not exist "runtime\\node.exe" (
  echo %C_RED%[ERROR]%C_OFF% Missing runtime\\node.exe
  pause
  exit /b 1
)
if not exist "packages\\server\\main.mjs" (
  echo %C_RED%[ERROR]%C_OFF% Missing packages\\server\\main.mjs
  pause
  exit /b 1
)

if not exist "data" mkdir data
if not exist "log" mkdir log
if not exist "plugins" mkdir plugins
if not exist "plugins_two" mkdir plugins_two

echo.
echo   ==============================================
echo     kakake  .  portable        bundled Node
echo     starting runtime, please wait...
echo   ==============================================
echo.

set KAKAKE_MANAGED_RELAUNCH=1

:run_loop
echo %C_CYAN%[Kakake]%C_OFF% Portable start (bundled Node)...
"runtime\\node.exe" "packages\\server\\main.mjs"
set EXIT_CODE=%ERRORLEVEL%
if "%EXIT_CODE%"=="86" (
  echo %C_CYAN%[Kakake]%C_OFF% Applying update / restarting...
  if exist "scripts\\apply-update.mjs" "runtime\\node.exe" "scripts\\apply-update.mjs"
  if exist "runtime\\node.exe.new" move /y "runtime\\node.exe.new" "runtime\\node.exe" >nul 2>&1
  goto run_loop
)
if not "%EXIT_CODE%"=="0" pause
exit /b %EXIT_CODE%
`;
  const out = path.join(destDir, '启动.bat');
  // ASCII + CRLF, NO BOM — UTF-8 BOM becomes 锘緻echo on Chinese Windows cmd
  fs.writeFileSync(out, bat.replace(/\r?\n/g, '\r\n'), 'utf8');
}

function writeLinuxStarter(destDir) {
  // UTF-8 without BOM; shebang must be first bytes (BOM would break Linux)
  const sh = `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# ---------- 着色 ----------
# 只在**屏幕**上带控制符（与 src/core/console-style.ts 同一套规则）：NO_COLOR 或 stdout
# 不是终端时全部留空——否则转义序列会写进重定向文件/日志里变成乱码。
# 这里用 tput 取色而不是手写 ESC：本段是 JS 模板字符串，八进制转义属于非法转义。
if [ -t 1 ] && [ -z "\${NO_COLOR:-}" ] && command -v tput >/dev/null 2>&1; then
  RD="$(tput setaf 1 2>/dev/null || true)"
  CY="$(tput setaf 6 2>/dev/null || true)"
  GY="$(tput setaf 8 2>/dev/null || tput setaf 7 2>/dev/null || true)"
  WT="$(tput bold 2>/dev/null || true)"
  RS="$(tput sgr0 2>/dev/null || true)"
else
  RD=""; CY=""; GY=""; WT=""; RS=""
fi

NODE_BIN="./runtime/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  if [[ -f "$NODE_BIN" ]]; then
    chmod +x "$NODE_BIN" || true
  else
    echo "\${RD}[ERROR]\${RS} Missing $NODE_BIN"
    exit 1
  fi
fi
if [[ ! -f "./packages/server/main.mjs" ]]; then
  echo "\${RD}[ERROR]\${RS} Missing packages/server/main.mjs"
  exit 1
fi

mkdir -p data log plugins plugins_two

# 顶部横幅
echo "  $CY▌$RS $WT咔咔珂$RS  $GY便携版 · kakake$RS"
echo "  $CY▌$RS $GY内置 Node 运行时启动中…$RS"
echo "  $CY————————————————————————————————————————$RS"
echo ""

# 受管重启：后端以退出码 86 请求「应用暂存更新并重启」；本启动器据此循环。
export KAKAKE_MANAGED_RELAUNCH=1
while :; do
  echo "\${CY}[Kakake]\${RS} Portable start (bundled Node)..."
  set +e
  "$NODE_BIN" "./packages/server/main.mjs"
  status=$?
  set -e
  if [ "$status" = "86" ]; then
    echo "\${CY}[Kakake]\${RS} Applying update / restarting..."
    if [ -f "./scripts/apply-update.mjs" ]; then
      "$NODE_BIN" "./scripts/apply-update.mjs" || true
    fi
    continue
  fi
  exit "$status"
done
`;
  const shPath = path.join(destDir, '启动.sh');
  fs.writeFileSync(shPath, sh.replace(/\r\n/g, '\n'), 'utf8');
  try {
    fs.chmodSync(shPath, 0o755);
  } catch { /* Windows 上可能无效，tar 时再处理 */ }
}

async function copySharedApp(destDir, prodDepsRoot) {
  // package.json
  copyFile(path.join(ROOT, 'package.json'), path.join(destDir, 'package.json'));

  // 在线更新应用器：便携版 启动 脚本在退出码 86 后调用它应用暂存更新
  mkdirp(path.join(destDir, 'scripts'));
  copyFile(
    path.join(ROOT, 'scripts', 'apply-update.mjs'),
    path.join(destDir, 'scripts', 'apply-update.mjs'),
  );

  // server bundle
  copyTree(
    path.join(ROOT, 'packages', 'server'),
    path.join(destDir, 'packages', 'server'),
  );

  // web SPA only (skip web node_modules)
  mkdirp(path.join(destDir, 'packages', 'web'));
  copyTree(
    path.join(ROOT, 'packages', 'web', 'dist'),
    path.join(destDir, 'packages', 'web', 'dist'),
  );
  const webPkg = path.join(ROOT, 'packages', 'web', 'package.json');
  if (fs.existsSync(webPkg)) {
    copyFile(webPkg, path.join(destDir, 'packages', 'web', 'package.json'));
  }

  // production node_modules（最耗时，带实时文件计数的转轮）
  const sp = spinner('复制生产依赖 node_modules');
  const n = await copyTreeCounted(
    path.join(prodDepsRoot, 'node_modules'),
    path.join(destDir, 'node_modules'),
    { onTick: (cnt) => sp.text(`复制生产依赖 node_modules  ${c.dim(`${cnt} 个文件`)}`) },
  );
  sp.succeed(`${n} 个文件`);

  // 控制台「插件开发」等教程原文
  const tutorials = path.join(ROOT, '使用教程');
  if (fs.existsSync(tutorials)) {
    copyTree(tutorials, path.join(destDir, '使用教程'), {
      skipDirNames: ['node_modules'],
    });
  }

  // empty data placeholders
  for (const d of ['data', 'log', 'plugins', 'plugins_two']) {
    mkdirp(path.join(destDir, d));
    fs.writeFileSync(path.join(destDir, d, '.gitkeep'), '', 'utf8');
  }
}

function dirSizeMb(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else {
        try {
          total += fs.statSync(p).size;
        } catch { /* ignore */ }
      }
    }
  }
  return (total / (1024 * 1024)).toFixed(1);
}

async function assembleWin(prodDepsRoot, winZip) {
  const out = path.join(DIST, 'kakake-win-x64');
  rmrf(out);
  mkdirp(out);

  log('解压 Windows Node 运行时');
  const extractTo = path.join(CACHE, 'extract-win');
  extractZip(winZip, extractTo);
  const nodeRoot = findExtractedRoot(extractTo, 'node-');
  mkdirp(path.join(out, 'runtime'));
  copyFile(path.join(nodeRoot, 'node.exe'), path.join(out, 'runtime', 'node.exe'));

  await copySharedApp(out, prodDepsRoot);
  writeWinStarter(out);
  writeReadme(out, 'Windows x64');
  writeBuildInfo(out);

  okLine(`kakake-win-x64/`, `≈ ${dirSizeMb(out)} MB`);
  return out;
}

async function assembleLinux(prodDepsRoot, linuxTgz) {
  const staging = path.join(DIST, 'kakake-linux-x64');
  rmrf(staging);
  mkdirp(staging);

  log('抽取 Linux Node 二进制（bin/node）');
  // 只抽出 bin/node，避免 Windows tar 无法创建 Linux 符号链接
  extractLinuxNodeBinary(linuxTgz, path.join(staging, 'runtime'));

  await copySharedApp(staging, prodDepsRoot);
  writeLinuxStarter(staging);
  writeReadme(staging, 'Linux x64');
  writeBuildInfo(staging);

  const nodeBin = path.join(staging, 'runtime', 'bin', 'node');
  try {
    fs.chmodSync(nodeBin, 0o755);
    fs.chmodSync(path.join(staging, '启动.sh'), 0o755);
  } catch { /* ignore */ }

  okLine(`kakake-linux-x64/`, `≈ ${dirSizeMb(staging)} MB`);
  return staging;
}

/* ─────────────────── 多线程快速 zip ───────────────────
 * 旧实现 bsdtar/zip 单线程 deflate level 6，几百 MB 成品要一分多钟。
 * 这里用内置 zlib（级别 KAKAKE_PACK_ZIP_LEVEL，默认 1）+ worker_threads 按核数并行，
 * 主线程按标准 zip 格式（本地头 + 中央目录 + EOCD）直接写文件：
 * - 产物是标准 zip（deflate/store），Windows 资源管理器 / unzip / bsdtar 都能正常解压；
 * - 压不掉的条目自动改 store；超过 zip 格式限制或任何异常，整体回退旧 bsdtar/zip 路径。
 */
const ZIP_LEVEL = Math.min(9, Math.max(1, Number(process.env.KAKAKE_PACK_ZIP_LEVEL) || 1));
const ZIP_WORKER_SRC = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');
const fs = require('node:fs');
const LEVEL = Math.min(9, Math.max(1, Number(workerData.level) || 1));
parentPort.on('message', (jobs) => {
  if (!jobs || !jobs.length) { parentPort.close(); return; }
  const out = [];
  for (const job of jobs) {
    try {
      const raw = fs.readFileSync(job.abs);
      const crc = zlib.crc32(raw) >>> 0;
      let method = 0;
      let data = raw;
      if (raw.length > 0) {
        const deflated = zlib.deflateRawSync(raw, { level: LEVEL });
        if (deflated.length < raw.length) { method = 8; data = deflated; }
      }
      out.push({ idx: job.idx, crc, method, usize: raw.length, data });
    } catch (e) {
      out.push({ idx: job.idx, error: String((e && e.message) || e) });
    }
  }
  parentPort.postMessage(out);
});
`;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let v = n;
    for (let k = 0; k < 8; k++) v = (v & 1) ? (0xedb88320 ^ (v >>> 1)) : (v >>> 1);
    t[n] = v >>> 0;
  }
  return t;
})();

function crc32Of(buf) {
  // Node ≥ 20.15 有原生 zlib.crc32；没有就走查表（只在极老 Node 上才会发生）
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function walkZipFiles(root) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) {
        const st = fs.statSync(abs);
        out.push({ abs, rel, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(root, '');
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

function dosDateTime(mtimeMs) {
  const d = new Date(mtimeMs);
  return {
    dosTime: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    dosDate: (((d.getFullYear() - 1980) & 0x7f) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** worker 池并行压缩，返回按输入顺序对齐的 {crc, method, usize, data} 数组；任一失败抛错 */
async function runZipWorkers(files, level) {
  const results = new Array(files.length);
  const workerCount = Math.max(2, Math.min(16, os.cpus().length));
  const BATCH = 32;
  let next = 0;
  let failed = null;
  let idleWorkers = 0;

  await new Promise((resolve, reject) => {
    let settled = false;
    const trySettle = () => {
      if (settled) return;
      if (failed) { settled = true; reject(failed); return; }
      if (idleWorkers >= workerCount) { settled = true; resolve(); }
    };
    const dispatch = (w) => {
      if (failed) { w.postMessage(null); return; }
      if (next < files.length) {
        const batch = [];
        while (batch.length < BATCH && next < files.length) {
          batch.push({ idx: next, abs: files[next].abs });
          next++;
        }
        w.postMessage(batch);
        return;
      }
      idleWorkers++;
      w.postMessage(null);
      trySettle();
    };
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(ZIP_WORKER_SRC, { eval: true, workerData: { level } });
      w.on('message', (msgs) => {
        for (const m of msgs) {
          if (m.error) failed = failed || new Error(`${files[m.idx].rel}: ${m.error}`);
          else results[m.idx] = m;
        }
        dispatch(w);
      });
      w.on('error', (e) => { failed = failed || e; trySettle(); });
      dispatch(w);
    }
  });

  for (let i = 0; i < files.length; i++) {
    if (!results[i] || results[i].error) throw new Error(`缺少压缩结果: ${files[i].rel}`);
  }
  return results;
}

/**
 * 多线程快速 zip：把 srcDir 压成标准 zip 写到 zipPath。
 * 能处理返回 true；超出 zip 格式限制 / 环境不支持返回 false（调用方回退系统工具）；异常向上抛。
 */
async function zipDirFast(srcDir, zipPath) {
  if (typeof zlib.crc32 !== 'function') return false;
  const files = walkZipFiles(srcDir);
  if (files.length === 0 || files.length > 65000) return false;
  let total = 0;
  for (const f of files) {
    if (f.size >= 0x7fffffff) return false; // 单文件超 2GB：非 zip64 写不了，回退
    total += f.size;
  }
  if (total >= 0xffff0000) return false;   // 总量逼近 4GB 上限：回退

  const results = await runZipWorkers(files, ZIP_LEVEL);

  const fd = fs.openSync(zipPath, 'w');
  try {
    const central = [];
    let offset = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const r = results[i];
      const nameBuf = Buffer.from(f.rel, 'utf8');
      const { dosTime, dosDate } = dosDateTime(f.mtimeMs);
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);   // local file header 签名
      local.writeUInt16LE(20, 4);           // 解压所需版本
      local.writeUInt16LE(0x0800, 6);       // 标志位：UTF-8 文件名
      local.writeUInt16LE(r.method, 8);     // 0=store 8=deflate
      local.writeUInt16LE(dosTime, 10);
      local.writeUInt16LE(dosDate, 12);
      local.writeUInt32LE(r.crc >>> 0, 14);
      local.writeUInt32LE(r.data.length, 18);
      local.writeUInt32LE(r.usize, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);           // extra 长度
      nameBuf.copy(local, 30);
      fs.writeSync(fd, local);
      fs.writeSync(fd, r.data);
      central.push({ nameBuf, crc: r.crc, method: r.method, csize: r.data.length, usize: r.usize, dosTime, dosDate, offset });
      offset += local.length + r.data.length;
    }

    const cdOffset = offset;
    for (const e of central) {
      const rec = Buffer.alloc(46 + e.nameBuf.length);
      rec.writeUInt32LE(0x02014b50, 0);     // central directory 签名
      rec.writeUInt16LE(20, 4);             // 创建方版本
      rec.writeUInt16LE(20, 6);             // 解压所需版本
      rec.writeUInt16LE(0x0800, 8);
      rec.writeUInt16LE(e.method, 10);
      rec.writeUInt16LE(e.dosTime, 12);
      rec.writeUInt16LE(e.dosDate, 14);
      rec.writeUInt32LE(e.crc >>> 0, 16);
      rec.writeUInt32LE(e.csize, 20);
      rec.writeUInt32LE(e.usize, 24);
      rec.writeUInt16LE(e.nameBuf.length, 28);
      rec.writeUInt32LE(0, 38);             // 外部属性
      rec.writeUInt32LE(e.offset, 42);      // 本地头偏移
      e.nameBuf.copy(rec, 46);
      fs.writeSync(fd, rec);
      offset += rec.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);      // EOCD 签名
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(offset - cdOffset, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    fs.writeSync(fd, eocd);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * 把成品目录压成同名 zip（省得手动压缩），带转轮动画。
 * 优先走多线程快速压缩（Node zlib + worker_threads）；不可用 / 出错时依次尝试：
 * bsdtar（Windows 10+/macOS 自带，`tar -a` 按扩展名产出 zip）→ 系统 zip 命令（多数 Linux/macOS）。
 * 都不可用时告警并返回 null，不影响已生成的目录，可事后自行压缩。
 */
async function zipFolder(distDir, folderName) {
  const zipName = `${folderName}.zip`;
  const zipPath = path.join(distDir, zipName);
  rmrf(zipPath);
  const srcDir = path.join(distDir, folderName);

  const trySpawn = (cmd, args, cwd) => new Promise((res) => {
    const child = spawn(cmd, args, { cwd, stdio: 'ignore' });
    child.on('error', () => res(false));
    child.on('close', (code) => res(code === 0));
  });
  const good = () => fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0;

  const sp = spinner(`压缩 ${zipName}`);

  // 1) 多线程快速压缩（标准 zip 格式，解压兼容性不变）
  try {
    if (await zipDirFast(srcDir, zipPath) && good()) {
      sp.succeed(`${dirFileSizeMb(zipPath)} MB`);
      return zipPath;
    }
    rmrf(zipPath);
  } catch (e) {
    try { rmrf(zipPath); } catch { /* ignore */ }
    warnLine(`多线程压缩失败，回退系统工具：${e && e.message ? e.message : e}`);
  }

  // 2) bsdtar：-a 依据 .zip 扩展名选 zip 格式；-C 切到 dist 再收 folderName，使 zip 内含顶层目录
  //    先点名系统 bsdtar，再试 PATH 里的 tar（Git Bash 环境下 PATH 首位的 GNU tar 没有 -a）
  const zipArgs = ['-a', '-c', '-f', zipPath, '-C', distDir, folderName];
  let ok = await trySpawn(TAR_BIN, zipArgs, ROOT);
  if (!(ok && good()) && TAR_BIN !== 'tar') {
    rmrf(zipPath);
    ok = await trySpawn('tar', zipArgs, ROOT);
  }
  if (!(ok && good())) {
    rmrf(zipPath);
    // 3) 系统 zip 命令（GNU tar 不会做 zip，Linux 走这条）
    ok = await trySpawn('zip', ['-r', '-q', zipName, folderName], distDir);
  }
  if (ok && good()) {
    sp.succeed(`${dirFileSizeMb(zipPath)} MB`);
    return zipPath;
  }
  rmrf(zipPath);
  sp.fail();
  warnLine(`未能自动压缩 ${folderName}（本机缺少可创建 zip 的 tar/zip）；目录已生成，可自行压缩`);
  return null;
}

/** 单个文件大小（MB，一位小数） */
function dirFileSizeMb(file) {
  try {
    return (fs.statSync(file).size / (1024 * 1024)).toFixed(1);
  } catch {
    return '?';
  }
}

async function runMain() {
  ensureNodeVersion();
  if (!NODE_VER.startsWith('v')) fail('KAKAKE_PORTABLE_NODE 需形如 v22.23.4');

  banner();
  mkdirp(DIST);

  phase('构建项目');
  await buildProject();

  phase('准备生产依赖');
  const prodDepsRoot = path.join(CACHE, 'prod-deps');
  const npmRegistry = await pickNpmMirror();
  await installProdDeps(prodDepsRoot, npmRegistry);

  phase('获取内置 Node 运行时');
  const winZip = await ensureCached(WIN_ZIP);
  const linuxTgz = await ensureCached(LINUX_TGZ);

  phase('组装 Windows x64');
  const winOut = await assembleWin(prodDepsRoot, winZip);

  phase('组装 Linux x64');
  const linuxOut = await assembleLinux(prodDepsRoot, linuxTgz);

  phase('压缩成品');
  const winZipOut = await zipFolder(DIST, path.basename(winOut));
  const linuxZipOut = await zipFolder(DIST, path.basename(linuxOut));

  // 收尾汇总
  const width = 52;
  const rule = c.teal('─'.repeat(width));
  console.log('');
  console.log(rule);
  console.log(`  ${c.green('✓')} ${c.bold('打包完成')}   ${c.dim(`总耗时 ${fmtDur(Date.now() - T0)}`)}`);
  console.log('');
  const rel = (p) => (p ? path.relative(ROOT, p).replace(/\\/g, '/') : null);
  console.log(`  ${c.cyan('Windows')}  ${rel(winOut)}${c.dim('/')}`);
  if (winZipOut) console.log(`           ${c.dim(rel(winZipOut))}`);
  console.log(`  ${c.cyan('Linux')}    ${rel(linuxOut)}${c.dim('/')}`);
  if (linuxZipOut) console.log(`           ${c.dim(rel(linuxZipOut))}`);
  console.log('');
  console.log(`  ${c.dim('最终用户请使用各目录内「启动」脚本；请勿分发 打包.bat / 源码 bootstrap。')}`);
  console.log(rule);
  console.log('');
}

async function main() {
  acquireBuildLock('Windows/Linux 便携包打包');
  await runMain();
}

main().catch((e) => {
  fail(e instanceof Error ? e.message : String(e));
});
