#!/usr/bin/env node
/**
 * EXE 桌面版打包器 —— 由根目录「EXE程序打包.bat」调用。
 *
 * 产物：dist/kakake-exe-v<version>-win-x64.exe
 * 这是**一个 exe 文件**（Electron portable 自解包），不是 zip、不是文件夹。
 * 双击后：桌面窗口即控制台；Node 24 内置；无需系统 Node；无终端黑框。
 * 数据目录 = 用户双击该 exe 时所在的目录（PORTABLE_EXECUTABLE_DIR）。
 *
 * 构建机需要 Node/npm；最终用户不需要。
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const CACHE = path.join(DIST, '.cache', 'exe-dist');
// 桌面壳源码在 src/desktop（纯源码），Electron/electron-builder 依赖走上级目录的根 node_modules，
// 与 Android（源码 src/Android、依赖走上级工具目录）保持同一种布局。
const SHELL_SRC = path.join(ROOT, 'src', 'desktop');
const ROOT_MODULES = path.join(ROOT, 'node_modules');
const APP_SRC = path.join(DIST, '.exe-app');
const IS_WIN = process.platform === 'win32';

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = String(pkg.version || '0.0.0').trim();
const ELECTRON_VER = String(process.env.KAKAKE_EXE_ELECTRON || '45.6.1').trim();
// Electron 45.x 内置 Node v24.x（45.6.1 = v24.23.0），直接复用，不再单独打包 node.exe。
const NODE_VER = 'Electron 内置 Node v24.x';
const EXE_PATH = path.join(DIST, `kakake-exe-v${VERSION}-win-x64.exe`);
// npmmirror 在部分网络环境下会 ECONNREFUSED；官方源更稳，需要加速时用 KAKAKE_NPM_REGISTRY 覆盖。
const NPM_REGISTRY = String(process.env.KAKAKE_NPM_REGISTRY || 'https://registry.npmjs.org').trim();
// 图片引擎（sharp）内置进 exe：桌面壳的 npm 安装链路依赖系统 npm，普通用户机器上没有。
// 只安 Windows x64 需要的预编译包（约 29MB 解压 / 7z 后约 10MB），渲染工具开箱即用。
const SHARP_RANGE = '^0.35.5';
const ELECTRON_MIRROR = String(process.env.KAKAKE_ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/').trim();
// 默认 7z 是 -mx=9，压缩 240MB 的 Electron 二进制很慢；-mx=5 体积略增但构建/解包都更快。
const COMPRESSION_LEVEL = String(process.env.KAKAKE_EXE_COMPRESSION_LEVEL || '5').trim();

/* ─────────────────── 基础工具 ─────────────────── */

const BUILD_START = Date.now();
function log(msg) { console.log(`[EXE打包] ${msg}`); }
/** 各阶段耗时，便于判断打包慢是构建本身还是下载/安装导致的 */
function stage(msg) { log(`[+${((Date.now() - BUILD_START) / 1000).toFixed(1)}s] ${msg}`); }
function fail(msg) { console.error(`\n[EXE打包] 失败：${msg}`); process.exit(1); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 }); } catch { /* ignore */ } }

const FORCE_DEPS = process.env.KAKAKE_EXE_FORCE_DEPS === '1';
/** 用 package.json / lock 的 size+mtime 当缓存指纹，避免每次构建都重跑 npm install */
function depsKey(files) {
  return files.map((f) => {
    try {
      const st = fs.statSync(f);
      return `${path.basename(f)}:${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {
      return `${path.basename(f)}:missing`;
    }
  }).join('|');
}
function cacheFresh(dir, marker, keyFiles) {
  const file = path.join(dir, marker);
  if (!fs.existsSync(file)) return false;
  try { return fs.readFileSync(file, 'utf8') === depsKey(keyFiles); } catch { return false; }
}
function markCache(dir, marker, keyFiles) {
  mkdirp(dir);
  fs.writeFileSync(path.join(dir, marker), depsKey(keyFiles));
}

/** 按负载内容算构建 ID：覆盖安装同版本号的新 exe 时，解包缓存会正确失效。 */
function computeBuildId(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (current, rel = '') => {
    for (const ent of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(current, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(p, r);
      else if (ent.isFile()) {
        hash.update(`${r}\0`);
        hash.update(fs.readFileSync(p));
      }
    }
  };
  walk(dir);
  return hash.digest('hex').slice(0, 12);
}

function copyFile(src, dest) {
  mkdirp(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function copyTree(src, dest, { skipDirNames = [] } = {}) {
  if (!fs.existsSync(src)) fail(`缺少源目录：${src}`);
  mkdirp(dest);
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipDirNames.includes(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyTree(s, d, { skipDirNames });
    else if (ent.isFile()) copyFile(s, d);
  }
}

function run(label, cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    stdio: opts.quiet ? 'ignore' : 'inherit',
    shell: opts.shell ?? false,
    env: { ...process.env, ...(opts.env || {}) },
  });
  if (r.error) fail(`${label}：${r.error.message}`);
  if (r.status !== 0) fail(`${label} 退出码 ${r.status}`);
}

function npmCliPath() {
  const dir = path.dirname(process.execPath);
  const candidates = [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || '';
}

function npmInstall(cwd, args, extraEnv = {}) {
  // 必须继承 process.env：缺少 HOME/APPDATA 等变量时 npm 会报 "Exit handler never called!"。
  const env = { ...process.env, npm_config_registry: NPM_REGISTRY, ...extraEnv };
  // 构建机上的代理变量会让 npm 去连没开的本地代理（ECONNREFUSED），显式清掉。
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[k];
  }
  const cli = npmCliPath();
  if (cli) { run('安装依赖', process.execPath, [cli, ...args], { cwd, env }); return; }
  if (IS_WIN) {
    run('安装依赖', process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `npm ${args.join(' ')}`], { cwd, env, shell: false });
    return;
  }
  run('安装依赖', 'npm', args, { cwd, env });
}

function installProdDeps(prodRoot) {
  const keyFiles = [path.join(ROOT, 'package.json'), path.join(ROOT, 'package-lock.json')];
  const nodeModules = path.join(prodRoot, 'node_modules');
  const sharpEntry = path.join(nodeModules, 'sharp', 'package.json');
  if (!FORCE_DEPS && fs.existsSync(sharpEntry) && cacheFresh(prodRoot, '.deps-key', keyFiles)) {
    log('命中生产依赖缓存（含内置 sharp），跳过 npm install');
    return;
  }

  rmrf(prodRoot);
  mkdirp(prodRoot);
  // 只在打包用临时 package.json 里声明 sharp，不污染源码 package.json（按需安装的语义留给源码版）。
  const prodPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  prodPkg.dependencies = { ...(prodPkg.dependencies || {}), sharp: SHARP_RANGE };
  fs.writeFileSync(path.join(prodRoot, 'package.json'), `${JSON.stringify(prodPkg, null, 2)}\n`, 'utf8');
  const lock = path.join(ROOT, 'package-lock.json');
  if (fs.existsSync(lock)) copyFile(lock, path.join(prodRoot, 'package-lock.json'));
  log('安装生产依赖（--omit=dev，含内置 sharp 图片引擎）…');
  // sharp 的 optionalDependencies 覆盖十几个平台包；网络不好时逐个拉元数据会卡到超时。
  // 构建机优先用本地 npm 缓存（构建前已能 npm install sharp 成功），失败再回源。
  npmInstall(prodRoot, [
    'install', '--omit=dev', '--include=optional', '--no-audit', '--no-fund',
    '--prefer-offline', '--fetch-retries=0', '--fetch-timeout=30000',
  ]);
  if (!fs.existsSync(sharpEntry)) fail('生产依赖安装失败：sharp 未落地');
  markCache(prodRoot, '.deps-key', keyFiles);
}

/**
 * electron-builder 的 portable NSIS 模板每次启动都会 `RMDir /r $INSTDIR` 再整包重解，
 * 退出时又删掉。这里改成「解包一次 + 构建 ID 校验，后续启动直接复用」，交付物仍只有一个 exe。
 * 用负载内容哈希当 ID：即使用户用同版本号的新 exe 覆盖旧文件，旧缓存也会自动失效。
 */
function patchPortableTemplate(buildId) {
  const tpl = path.join(ROOT_MODULES, 'app-builder-lib', 'templates', 'nsis', 'portable.nsi');
  if (!fs.existsSync(tpl)) fail(`找不到 portable NSIS 模板：${tpl}`);
  let src = fs.readFileSync(tpl, 'utf8');

  const initFrom = '  RMDir /r $INSTDIR\n  SetOutPath $INSTDIR';
  const legacyInitTo = [
    '  IfFileExists "$INSTDIR\\.kakake-ready" 0 kakake_extract',
    '    SetOutPath $INSTDIR',
    '    Goto kakake_launch',
    'kakake_extract:',
    '  RMDir /r $INSTDIR',
    '  SetOutPath $INSTDIR',
  ].join('\n');
  const initTo = [
    '  ClearErrors',
    '  FileOpen $R3 "$INSTDIR\\.kakake-build-id" r',
    '  IfErrors kakake_extract kakake_read_id',
    'kakake_read_id:',
    '  FileRead $R3 $R2',
    '  FileClose $R3',
    '  StrCmp $R2 "${KAKAKE_BUILD_ID}" kakake_cached kakake_extract',
    'kakake_cached:',
    '  SetOutPath $INSTDIR',
    '  Goto kakake_launch',
    'kakake_extract:',
    '  RMDir /r $INSTDIR',
    '  SetOutPath $INSTDIR',
  ].join('\n');
  const execFrom = '\tExecWait "$INSTDIR\\${APP_EXECUTABLE_FILENAME} $R0" $0';
  const tailFrom = '  SetOutPath $EXEDIR\n\tRMDir /r $INSTDIR\nSectionEnd';
  const legacyTailTo = '  SetOutPath $EXEDIR\n  ; 保留解包缓存，下次启动直接复用（.kakake-ready）\nSectionEnd';
  const tailTo = '  SetOutPath $EXEDIR\n  ; 保留解包缓存，下次启动直接复用（.kakake-build-id）\nSectionEnd';
  const envLine = "  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i (\"PORTABLE_EXECUTABLE_DIR\", \"$EXEDIR\").r0'";
  const legacyMarker = '  FileOpen $R1 "$INSTDIR\\.kakake-ready" w\n  FileClose $R1\nkakake_launch:\n';
  const markerBlock = [
    '  FileOpen $R1 "$INSTDIR\\.kakake-build-id" w',
    '  FileWrite $R1 "${KAKAKE_BUILD_ID}"',
    '  FileClose $R1',
    'kakake_launch:',
    '',
  ].join('\n');
  // 缓存命中必须跳到环境变量赋值之后：PORTABLE_EXECUTABLE_DIR 决定数据落在 exe 所在目录。
  const markerAndLabel = markerBlock + envLine;

  // 先把任意历史补丁还原成原始模板，保证重复构建不会出现重复 label。
  src = src.replace(/^!define KAKAKE_BUILD_ID .*\r?\n/gm, '');
  if (src.includes(legacyInitTo)) src = src.replace(legacyInitTo, initFrom);
  if (src.includes(initTo)) src = src.replace(initTo, initFrom);
  while (src.includes(legacyMarker)) src = src.replace(legacyMarker, '');
  while (src.includes(markerBlock)) src = src.replace(markerBlock, '');
  if (src.includes(legacyTailTo)) src = src.replace(legacyTailTo, tailFrom);
  if (src.includes(tailTo)) src = src.replace(tailTo, tailFrom);

  for (const [label, needle] of [['初始化段', initFrom], ['环境变量段', envLine], ['启动段', execFrom], ['退出段', tailFrom]]) {
    if (!src.includes(needle)) fail(`portable NSIS 模板的${label}结构与预期不符，无法打缓存补丁`);
  }
  src = src.replace(initFrom, initTo).replace(envLine, markerAndLabel).replace(tailFrom, tailTo);
  src = `!define KAKAKE_BUILD_ID ${buildId}\n${src}`;
  fs.writeFileSync(tpl, src, 'utf8');
  log(`已给 portable NSIS 打上构建 ID 缓存补丁（${buildId}）：同版本号覆盖安装也会重新解包`);
}

/* ─────────────────── 主流程 ─────────────────── */

async function main() {
  log(`目标版本：${VERSION} · 内置 Node ${NODE_VER} · Electron ${ELECTRON_VER} · 压缩级别 ${COMPRESSION_LEVEL}`);
  if (!fs.existsSync(path.join(SHELL_SRC, 'main.cjs'))) fail('缺少 src/desktop/main.cjs');
  if (!fs.existsSync(path.join(SHELL_SRC, 'electron-builder.yml'))) fail('缺少 src/desktop/electron-builder.yml');

  rmrf(APP_SRC);
  mkdirp(APP_SRC);
  mkdirp(DIST);
  if (fs.existsSync(EXE_PATH)) fs.rmSync(EXE_PATH, { force: true });
  rmrf(path.join(DIST, 'win-unpacked'));
  // 清掉旧实现的产物，避免用户拿错 zip / 目录版。
  for (const old of [
    path.join(DIST, `kakake-exe-v${VERSION}-win-x64`),
    path.join(DIST, `kakake-exe-v${VERSION}-win-x64.zip`),
  ]) rmrf(old);

  stage('开始构建 Web 控制台（源码无变更则复用缓存）');
  run('Web 构建', process.execPath, [path.join(ROOT, 'scripts', 'ensure-web.mjs'), 'build'], {
    env: { KAKAKE_NPM_REGISTRY: NPM_REGISTRY },
  });
  stage('Web 构建完成，开始服务端 bundle');
  run('服务端构建', process.execPath, [path.join(ROOT, 'scripts', 'build-server.mjs')]);

  const prodRoot = path.join(DIST, '.cache', 'exe-prod-deps');
  stage('开始安装生产依赖');
  installProdDeps(prodRoot);
  stage('生产依赖安装完成');

  const desktopKeyFiles = [path.join(ROOT, 'package.json'), path.join(ROOT, 'package-lock.json')];
  const electronPkg = path.join(ROOT_MODULES, 'electron');
  const electronExe = path.join(electronPkg, 'dist', 'electron.exe');
  const builderCli = path.join(ROOT_MODULES, 'electron-builder', 'cli.js');
  const desktopFresh = !FORCE_DEPS
    && fs.existsSync(electronExe) && fs.existsSync(builderCli)
    && cacheFresh(ROOT, '.exe-deps-key', desktopKeyFiles);
  if (desktopFresh) {
    stage('桌面壳构建依赖命中缓存（根目录 node_modules），跳过 npm install');
  } else {
    stage('开始安装桌面壳构建依赖（项目根目录）');
    npmInstall(ROOT, ['install', '--no-audit', '--no-fund'], { ELECTRON_MIRROR });
    if (!fs.existsSync(electronExe)) {
      log('补齐 Electron 二进制…');
      run('Electron 二进制下载', process.execPath, [path.join(electronPkg, 'install.js')], {
        cwd: electronPkg,
        env: { ELECTRON_MIRROR },
      });
    }
    markCache(ROOT, '.exe-deps-key', desktopKeyFiles);
  }
  if (!fs.existsSync(builderCli)) fail('electron-builder 未安装');

  stage('开始组装单文件 EXE 的应用负载');
  copyFile(path.join(SHELL_SRC, 'main.cjs'), path.join(APP_SRC, 'main.cjs'));
  fs.writeFileSync(path.join(APP_SRC, 'package.json'), `${JSON.stringify({
    name: 'kakake',
    version: VERSION,
    private: true,
    main: 'main.cjs',
    // electron-builder 只收集 package.json 里声明过的生产依赖；不写这里 node_modules 会被排除。
    // sharp 必须显式声明，否则内置的图片引擎会被 asar 收集阶段丢掉。
    dependencies: { ...(pkg.dependencies || {}), sharp: SHARP_RANGE },
  }, null, 2)}\n`, 'utf8');
  copyTree(path.join(ROOT, 'packages', 'server'), path.join(APP_SRC, 'packages', 'server'));
  copyTree(path.join(ROOT, 'packages', 'web', 'dist'), path.join(APP_SRC, 'packages', 'web', 'dist'));
  copyTree(path.join(prodRoot, 'node_modules'), path.join(APP_SRC, 'node_modules'));
  // 不打包 apply-update.mjs：单文件 exe 没有在线更新，唯一途径是去 GitHub 手动下载新 exe 覆盖。

  // 不预置 data/plugins/log：exe 在哪里启动，它们就在哪里生成。
  fs.writeFileSync(path.join(APP_SRC, 'README.txt'), [
    '咔咔珂（kakake）Windows 桌面版',
    `版本：${VERSION}`,
    `内置 Node：${NODE_VER}`,
    '',
    '双击 kakake-exe-v<版本>-win-x64.exe 启动：桌面窗口即控制台，无终端黑框。',
    '内置 Node 24 已包含在 Electron 运行时中，不需要系统 Node，也没有重复的 node.exe。',
    '图片引擎 sharp 0.35.x 已内置，渲染工具开箱即用，不需要系统 Node 或 npm。',
    '首次启动只解包单个 asar 负载到系统临时目录；之后启动复用解包缓存，秒级打开。',
    '',
    '数据目录规则：',
    '  exe 在哪个目录被启动，data / plugins / plugins_two / log / config 就生成在该目录。',
    '  更新：到 GitHub 发布页 https://github.com/tc-404/kakake/releases 下载最新版 exe，',
    '  放到本文件所在目录覆盖旧 exe 后重新启动即可；data / plugins / log / config 原样保留。',
    '',
  ].join('\r\n'), 'utf8');

  const buildId = computeBuildId(APP_SRC);
  patchPortableTemplate(buildId);
  stage(`应用负载组装完成（构建 ID ${buildId}），开始 portable EXE 压缩打包`);
  run('electron-builder', process.execPath, [
    builderCli,
    '--win', 'portable',
    '--x64',
    '-c', path.join(SHELL_SRC, 'electron-builder.yml'),
  ], {
    // 配置在 src/desktop/，相对路径 ../../dist 指向项目根 dist。
    cwd: SHELL_SRC,
    env: {
      ELECTRON_MIRROR,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      ELECTRON_BUILDER_COMPRESSION_LEVEL: COMPRESSION_LEVEL,
      // 打包机常驻的代理变量会让 electron-builder 去连一个没开的本地代理
      // （ECONNREFUSED 127.0.0.1:7890）。Electron 二进制已有本地缓存，打包不需要代理。
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
      http_proxy: '', https_proxy: '', all_proxy: '',
      NO_PROXY: '*', no_proxy: '*',
    },
  });

  // electron-builder 的 artifactName 偶有规范化差异，统一成我们约定的文件名。
  if (!fs.existsSync(EXE_PATH)) {
    const found = fs.readdirSync(DIST).find((n) => n.startsWith('kakake-exe-v') && n.endsWith('-win-x64.exe'));
    if (found) fs.renameSync(path.join(DIST, found), EXE_PATH);
  }
  if (!fs.existsSync(EXE_PATH)) fail('单文件 EXE 未生成');
  // portable 打包的中间产物不是交付物，删掉，dist 里只留最终 exe（外加隐藏构建缓存）。
  rmrf(path.join(DIST, 'win-unpacked'));
  rmrf(path.join(DIST, `kakake-exe-v${VERSION}-win-x64`));
  const debugLog = path.join(DIST, 'builder-debug.yml');
  if (fs.existsSync(debugLog)) fs.rmSync(debugLog, { force: true });

  const sizeMb = (fs.statSync(EXE_PATH).size / 1024 / 1024).toFixed(1);
  stage(`完成：${EXE_PATH}（${sizeMb} MB）`);
  log('说明：这是单个 exe 文件；解压运行在临时目录，数据始终落在你启动 exe 的目录。');
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
