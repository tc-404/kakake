#!/usr/bin/env node
/**
 * 构建 Web 控制台到 packages/web/dist。
 *
 * 依赖统一装在项目根 node_modules，不再往 src/web 里创建 junction / 复制依赖：
 * src/ 只允许存在源码，任何 node_modules、tsbuildinfo 等依赖/构建产物都必须留在 src 之外。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = path.join(ROOT, 'src', 'web');
const WEB_PKG = path.join(ROOT, 'packages', 'web');
/** Web 依赖统一从项目根 node_modules 解析；src/web 内不得放任何依赖 */
const WEB_MODULES = path.join(ROOT, 'node_modules');
const WEB_DIST = path.join(WEB_PKG, 'dist');
const DIST_INDEX = path.join(WEB_DIST, 'index.html');
const isWin = process.platform === 'win32';
/** Termux（安卓）：Node 为安卓构建，platform 是 'android' */
const isTermux = process.platform === 'android'
  || Boolean(process.env.TERMUX_VERSION)
  || String(process.env.PREFIX || '').includes('com.termux');
const force = process.env.KAKAKE_FORCE_WEB_BUILD === '1'
  || process.argv.includes('--force')
  || process.argv.includes('force');
/** KAKAKE_VERBOSE_BOOT=1：连“没事可做”的过程信息也打印 */
const VERBOSE = process.env.KAKAKE_VERBOSE_BOOT === '1';

function log(msg) {
  console.log(`[前端构建] ${msg}`);
}

/** 无事可做时的过程信息：默认静默 */
function note(msg) {
  if (VERBOSE) log(msg);
}

function shellCommand(cmd, args) {
  return [cmd, ...args]
    .map((part) => (/[\s"]/.test(part) ? `"${part}"` : part))
    .join(' ');
}

function run(cmd, args, opts = {}) {
  const shell = opts.shell ?? false;
  const r = shell
    ? spawnSync(shellCommand(cmd, args), {
      cwd: opts.cwd ?? ROOT,
      stdio: 'inherit',
      shell: true,
      env: { ...process.env, ...(opts.env || {}) },
    })
    : spawnSync(cmd, args, {
      cwd: opts.cwd ?? ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...(opts.env || {}) },
    });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    if (typeof opts.onFail === 'function') opts.onFail(r.status ?? 1);
    process.exit(r.status ?? 1);
  }
}

/*
 * esbuild 临时目录兜底（Windows 上最容易踩到）。
 *
 * esbuild 的 JS 端要把内容交给 Go 二进制时，会先在 os.tmpdir() 下写一个临时文件
 * （名字形如 esbuild-<64 位随机>），Go 端处理完负责 os.Remove 掉。Windows 上
 * os.tmpdir() 就是 %TEMP%（C:\Users\<用户名>\AppData\Local\Temp），一旦这个目录被
 * 「受控文件夹访问」、杀软实时扫描或同步盘占用，Go 端删除就会拿到 ERROR_ACCESS_DENIED，
 * 错误原文是：
 *   remove C:\Users\<用户名>\AppData\Local\Temp\esbuild-xxxx: Access is denied
 * vite 构建随即 exit 1 —— 控制台起不来，但项目代码其实一个错都没有。
 *
 * 这是系统临时目录的策略问题，改不动 esbuild；能让它的临时文件换个地方落盘即可：
 * Node 的 os.tmpdir() 在 Windows 上走 GetTempPath，读的就是 TMP/TEMP/TMPDIR，
 * spawn vite 前把这三个变量指到项目内的目录就能绕开。默认位置 packages/web/.build-tmp，
 * 也可以用 KAKAKE_BUILD_TMP=<目录> 指定（比如放到另一个盘的目录）。
 */
function buildTempDirPath() {
  const custom = (process.env.KAKAKE_BUILD_TMP || '').trim();
  const dir = custom ? path.resolve(custom) : path.join(WEB_PKG, '.build-tmp');
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    // 目录建不出来就退回系统默认，让构建照原样跑（失败信息也照原样，便于排查）
    return null;
  }
}

/**
 * 构建结束后只扫 esbuild 自己的残留（esbuild-*）；
 * 同一个目录里还会有 Node 的编译缓存（node-compile-cache）之类的东西，
 * 留着能让下次构建更快，不要一起清掉。删不掉就算了，不影响下次构建。
 */
function sweepBuildTemp(dir) {
  if (!dir) return;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('esbuild-')) continue;
      try {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 1 });
      } catch { /* 被占用等，忽略 */ }
    }
  } catch { /* 目录已被删等，忽略 */ }
}

function newestMtime(dir) {
  let newest = 0;
  if (!fs.existsSync(dir)) return 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.next' || ent.name === 'scripts') continue;
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else {
        try {
          newest = Math.max(newest, fs.statSync(p).mtimeMs);
        } catch { /* ignore */ }
      }
    }
  }
  return newest;
}

function ensurePkgDir() {
  fs.mkdirSync(WEB_PKG, { recursive: true });
  const srcPkg = path.join(WEB_SRC, 'package.json');
  if (!fs.existsSync(srcPkg)) {
    console.error('[前端构建] 缺少 src/web/package.json');
    process.exit(1);
  }
  fs.copyFileSync(srcPkg, path.join(WEB_PKG, 'package.json'));
}

/** 低内存机型（手机为主）给 Vite 一个明确的堆上限，避免构建中途被系统杀掉 */
function viteNodeOptions() {
  const existing = (process.env.NODE_OPTIONS || '').trim();
  if (/max-old-space-size/.test(existing)) return existing;
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  if (!Number.isFinite(totalMb) || totalMb <= 0) return existing;
  if (!isTermux && totalMb > 4096) return existing;
  const capMb = Math.max(512, Math.min(2048, Math.floor(totalMb * 0.6)));
  return `${existing ? `${existing} ` : ''}--max-old-space-size=${capMb}`.trim();
}

/**
 * Web 依赖是否真的装齐了。
 *
 * 依赖清单来自 src/web/package.json（纯源码声明），实际安装位置是项目根 node_modules。
 * 与 scripts/bootstrap.mjs 的后端依赖自检同一原因：在线更新只替换源码与 package.json
 * （apply-update.mjs 保留 node_modules），新版新增的前端依赖不会自动装上；旧逻辑只看
 * vite 在不在，于是构建时报 “Failed to resolve import …”——启动同样失败。
 * dependencies + devDependencies 都检查（vite/tailwind/typescript 都在 devDependencies）。
 */
function declaredWebDeps() {
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(WEB_SRC, 'package.json'), 'utf8'));
  } catch { /* 读不到就当作没有依赖声明，交给下面的 vite 检查 */ }
  return [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})];
}

function resolvableFromWeb(name) {
  try {
    createRequire(path.join(ROOT, 'package.json')).resolve(name);
    return true;
  } catch {
    // 有些包的 exports 只给 import 条件，require.resolve 会失败，但包其实装好了
    return fs.existsSync(path.join(WEB_MODULES, ...name.split('/'), 'package.json'));
  }
}

function missingWebDeps() {
  return declaredWebDeps().filter((n) => !resolvableFromWeb(n));
}

function ensureDeps() {
  const marker = path.join(WEB_MODULES, 'vite', 'package.json');
  const missing = missingWebDeps();

  if (fs.existsSync(marker) && missing.length === 0) {
    note('Web 依赖已就绪');
  } else {
    log(missing.length
      ? `补齐 Web 依赖 → 项目根 node_modules（缺 ${missing.join(', ')}）`
      : '安装 Web 依赖 → 项目根 node_modules');
    const env = {};
    if (isTermux) {
      // 手机上关掉 audit/fund 并降并发，移动网络下更容易一次装完
      env.npm_config_audit = 'false';
      env.npm_config_fund = 'false';
      env.npm_config_maxsockets = '8';
    }
    run(isWin ? 'npm.cmd' : 'npm', [
      'install',
      '--registry',
      'https://registry.npmmirror.com',
      ...(process.env.KAKAKE_NPM_HTTP_LOG === '1' ? ['--loglevel=http'] : []),
    ], {
      cwd: ROOT,
      shell: isWin,
      env,
    });
    const still = missingWebDeps();
    if (!fs.existsSync(marker) || still.length > 0) {
      console.error(`[前端构建] Web 依赖仍然缺失: ${still.join(', ') || 'vite'}`);
      console.error(`[前端构建] 请在 ${ROOT} 下手动执行 npm install 后重试`);
      process.exit(1);
    }
  }
}

function needsBuild() {
  if (force) return true;
  if (!fs.existsSync(DIST_INDEX)) return true;
  let buildAt = 0;
  try {
    buildAt = fs.statSync(DIST_INDEX).mtimeMs;
  } catch {
    return true;
  }
  return newestMtime(WEB_SRC) > buildAt + 500;
}

function runVite(args) {
  const viteBin = path.join(WEB_MODULES, 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) {
    console.error('[前端构建] vite 未安装，请在项目根目录执行 npm install');
    process.exit(1);
  }
  const env = {
    ...process.env,
    NODE_PATH: [WEB_MODULES, process.env.NODE_PATH].filter(Boolean).join(path.delimiter),
  };
  // esbuild 的临时文件改落在项目内，绕开可能禁删的 %TEMP%（见 buildTempDirPath 的说明）
  const buildTmp = buildTempDirPath();
  if (buildTmp) {
    env.TMP = buildTmp;
    env.TEMP = buildTmp;
    env.TMPDIR = buildTmp;
    note(`临时目录 → ${buildTmp}`);
  }
  const nodeOptions = viteNodeOptions();
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
  run(process.execPath, [viteBin, ...args], {
    cwd: WEB_SRC,
    env,
    onFail: () => {
      console.error('[前端构建] 构建失败。若上面出现 "esbuild-…: Access is denied"，'
        + '说明系统临时目录不让 esbuild 删自己的临时文件；本项目已把临时目录改到 '
        + `${buildTmp || '（创建失败，仍在使用系统临时目录）'}，`
        + '仍失败可用 KAKAKE_BUILD_TMP=<别的目录> 指定，或手动清理 %TEMP% 下的 esbuild-* 文件。');
    },
  });
  sweepBuildTemp(buildTmp);
}

function ensureBuild() {
  if (!needsBuild()) {
    note('Web 控制台已是最新（packages/web/dist）');
    return;
  }
  if (force) log('强制重建 Web 控制台…');
  else log('构建 Web 控制台 → packages/web/dist');
  if (fs.existsSync(WEB_DIST)) {
    fs.rmSync(WEB_DIST, { recursive: true, force: true });
  }
  runVite(['build']);
  if (!fs.existsSync(DIST_INDEX)) {
    console.error('[前端构建] 构建结束，但 dist/index.html 不存在');
    process.exit(1);
  }
  log('构建完成 → packages/web/dist');
}

const mode = process.argv[2] || 'ensure';
ensurePkgDir();
ensureDeps();

if (mode === 'dev') {
  runVite(['--port', '5173']);
} else if (mode === 'build' || mode === 'ensure' || mode === '--force' || mode === 'force') {
  ensureBuild();
} else if (mode === 'start') {
  ensureBuild();
  log('前端由 kakake 主进程直接托管；启动请用 npm start 或 start.bat');
} else {
  ensureBuild();
}
