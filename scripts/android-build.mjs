#!/usr/bin/env node
/**
 * Android APK 构建器。
 * 由 Android打包.bat 调用；不修改 pack-portable.mjs，不影响桌面端打包链。
 *
 * 产出：dist/kakake-android-arm64.apk（与 win/linux 便携包同目录）
 * 隔离：所有工具链走 MK15/Android-build-tools，环境变量只在本进程树内生效。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireBuildLock } from './build-lock.mjs';
import { copyTreeIncremental, ensureDownloaded, pruneOrphans, readDevTopLevel } from './android-fs-utils.mjs';
import { generateAssetManifest } from './android-asset-manifest.mjs';
import { renderProgressBar, GradleStreamParser, formatDuration } from './android-build-ui.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const MK15 = path.dirname(ROOT);
const TOOLS = path.join(MK15, 'Android-build-tools');
const CACHE = path.join(TOOLS, '.cache');
const ANDROID_SDK = path.join(TOOLS, 'android-sdk');
const JDK_DIR = path.join(TOOLS, 'jdk-17');
const GRADLE_HOME = path.join(TOOLS, 'gradle-home');
const GRADLE_BIN = path.join(TOOLS, 'gradle-8.14.3', 'bin', 'gradle.bat');

const ANDROID_SRC = path.join(ROOT, 'src', 'Android');
// assets 中转资源属于构建数据，统一放工具链目录（Gradle sourceSets 已重定向）
const ASSETS_DIR = path.join(TOOLS, 'android-assets', 'nodejs-project');
const DIST = path.join(ROOT, 'dist');
const APK_OUT = path.join(DIST, 'kakake-android-arm64.apk');
// 可选签名：项目根目录（与 Android打包.bat 同目录）放 kakake-sign.key 时，
// 自动为 APK 生成同名 .sig。
const SIGN_KEY = path.join(ROOT, 'kakake-sign.key');
const SIG_OUT = `${APK_OUT}.sig`;

const isTTY = Boolean(process.stdout.isTTY);
const C = isTTY ? {
  dim: '\x1b[2m', bold: '\x1b[1m', cyan: '\x1b[36m', green: '\x1b[32m',
  yellow: '\x1b[33m', red: '\x1b[31m', reset: '\x1b[0m',
} : { dim: '', bold: '', cyan: '', green: '', yellow: '', red: '', reset: '' };

const phaseStart = Date.now();
function log(msg) { console.log(`[Android打包] ${msg}`); }
function phase(n, total, title) {
  console.log(`\n${C.cyan}${C.bold}[${n}/${total}] ${title}${C.reset}`);
  console.log(`${C.dim}${'─'.repeat(46)}${C.reset}`);
}
function phaseDone(label, startedAt) {
  console.log(`${C.green}  ✓ ${label}${C.reset} ${C.dim}(${formatDuration(Date.now() - startedAt)})${C.reset}`);
}
function warn(msg) { console.log(`${C.yellow}  ! ${msg}${C.reset}`); }

/** 流式跑 Gradle：把富控制台噪音转成中文进度，错误/警告原样透传。 */
function runGradle(env, cwd) {
  return new Promise((resolve, reject) => {
    // shell:true 必须保留：GRADLE_BIN 带空格与引号，shell:false 会把引号当字面量
    // 传给 cmd /c，报“不是内部或外部命令”。--console=plain 关掉富控制台的
    // <====> 72% EXECUTING / IDLE 刷新行，由下面的解析器重写成中文进度。
    const child = spawn('cmd', ['/c', `"${GRADLE_BIN}" assembleRelease --no-daemon --console=plain`], {
      cwd, shell: true, env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const parser = new GradleStreamParser();
    let lastLine = '';
    let stdout = '';
    let stderr = '';
    const started = Date.now();
    // 已知任务总数（assembleRelease 常见 51 个），仅用于进度条比例，
    // 实际数量以解析到的任务行推进，不依赖硬编码的准确性。
    const EST_TOTAL = 51;

    function render(ev) {
      if (ev.type === 'noise') return;
      if (ev.type === 'task') {
        // 分母不硬编码：实测任务数随 AGP 版本变化（51~58），显示假分母会出现 57/51。
        // 进度条按预估总量饱和显示，计数用真实值，两者都不撒谎。
        const bar = renderProgressBar(ev.count, EST_TOTAL, { width: 16 });
        const state = ev.status === 'running' ? '' : ` ${C.dim}(${ev.status})${C.reset}`;
        const text = `${C.cyan}  ${bar} ${String(ev.count).padStart(2)} 个任务${C.reset}  ${ev.label}${state}`;
        if (isTTY) {
          process.stdout.write(`\r\x1b[2K${text}`);
        } else {
          // 非 TTY 每 5 个任务打一行，日志文件不至于爆炸
          if (ev.count % 5 === 1 || ev.count >= EST_TOTAL) console.log(text);
        }
        lastLine = text;
        return;
      }
      if (ev.type === 'result') {
        if (isTTY && lastLine) process.stdout.write('\n');
        console.log(`${ev.success ? C.green : C.red}  ${ev.success ? '✓' : '✗'} ${ev.success ? '构建成功' : '构建失败'}${ev.detail ? ` in ${ev.detail}` : ''}${C.reset}`);
        return;
      }
      // passthrough：错误、警告、异常原文，绝不吞
      if (isTTY && lastLine) { process.stdout.write('\n'); lastLine = ''; }
      console.log(`    ${ev.raw}`);
    }

    child.stdout.on('data', (buf) => {
      const s = buf.toString('utf8');
      stdout += s;
      for (const line of s.split(/\r?\n/)) render(parser.feed(line));
    });
    child.stderr.on('data', (buf) => {
      const s = buf.toString('utf8');
      stderr += s;
      for (const line of s.split(/\r?\n/)) render(parser.feed(line));
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (isTTY && lastLine) process.stdout.write('\n');
      if (code === 0) resolve({ code, ms: Date.now() - started, stdout, stderr });
      else reject(new Error(`Gradle 退出码 ${code}\n${stderr.slice(-2000)}`));
    });
  });
}
// 不能用 process.exit：它会绕过 buildApk 的 finally，把 libnode.so 硬链接和
// .gradle/.cxx 缓存留在 src/Android 里（曾导致源码树涨到 117MB）。抛异常即可，
// 由 main().catch 统一收口退出码，finally 一定执行。
function fail(msg) { throw new Error(msg); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }

function run(cmd, args, env, cwd = ROOT) {
  const r = spawnSync(cmd, args, {
    cwd, shell: true, env: { ...process.env, ...env }, stdio: 'inherit',
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}`);
}

/**
 * 把根 package.json 的版本号同步进 build.gradle.kts 的 versionName。
 * Android 版与桌面版共用同一版本号与 正式/beta/rc 通道，不搞 -android 特殊后缀。
 * 这样升级版本只改 package.json 一处即可，不会漏改 gradle。
 */
function syncGradleVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!version) fail('package.json 缺少 version');
  const gradle = path.join(ANDROID_SRC, 'build.gradle.kts');
  const text = fs.readFileSync(gradle, 'utf8');
  const next = text.replace(
    /(versionName\s*=\s*)"[^"]*"/,
    (_, prefix) => `${prefix}"${version}"`,
  );
  if (next !== text) {
    fs.writeFileSync(gradle, next, 'utf8');
    log(`versionName 已同步为 ${version}`);
  }
}

/** 根目录 node_modules 可能被清理/中断的安装删掉，这里自愈补齐后再打包 */
function ensureRootDeps() {
  const marker = path.join(ROOT, 'node_modules', '@nestjs', 'core', 'package.json');
  const esbuild = path.join(ROOT, 'node_modules', 'esbuild', 'package.json');
  if (fs.existsSync(marker) && fs.existsSync(esbuild)) return;

  const npmCli = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((p) => fs.existsSync(p));
  if (!npmCli) fail('找不到 npm-cli.js，无法自动补齐根依赖');

  log('根目录 node_modules 缺失，自动 npm install …');
  const r = spawnSync(process.execPath, [
    npmCli, 'install', '--registry', 'https://registry.npmmirror.com',
    '--no-audit', '--no-fund',
  ], { cwd: ROOT, stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) fail('根目录依赖安装失败，已中止 Android 打包');
  if (!fs.existsSync(marker)) fail('根目录依赖安装后仍缺少 @nestjs/core，已中止 Android 打包');
}

/** 把桌面端产物 + 生产依赖复制进 Android assets */
async function prepareAssets() {
  log('准备 Android assets …');
  // 只重建「源码产物」目录，保留 node_modules / runtime-deps：
  // 这两处是依赖与预置资源，内容稳定，全量删掉会让增量复制永远失效。
  for (const dir of ['packages', 'sharp-shim.mjs', 'Android_manifest.sha256', 'Android_asset-version.txt']) {
    fs.rmSync(path.join(ASSETS_DIR, dir), { recursive: true, force: true });
  }
  mkdirp(ASSETS_DIR);

  const serverBundle = path.join(ROOT, 'packages', 'server', 'main.mjs');
  const webDist = path.join(ROOT, 'packages', 'web', 'dist');

  // 每次打包都从源码重建，避免把上一次桌面版 dist / 旧服务端 bundle 混进 APK。
  // Web 产物强制带 KAKAKE_ANDROID_NO_LOGIN=1，确保 8787 端口无论从哪个浏览器
  // 打开都是无登录界面版本。
  const buildForAndroid = (script, args, label, extraEnv = {}) => {
    log(`重建 ${label} …`);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
      cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...extraEnv },
    });
    if (r.error) throw r.error;
    if (r.status !== 0) fail(`${label} 失败，已中止 Android 打包`);
  };
  buildForAndroid('build-server.mjs', [], 'npm run build:server');
  buildForAndroid('ensure-web.mjs', ['build', '--force'], 'npm run build:web:npm', {
    KAKAKE_ANDROID_NO_LOGIN: '1',
  });

  // server bundle
  mkdirp(path.join(ASSETS_DIR, 'packages/server'));
  fs.copyFileSync(serverBundle, path.join(ASSETS_DIR, 'packages/server/main.mjs'));
  // web dist：排除 .gz / .br 预压缩副本。
  // 原因：AGP 的 aapt2 把 xxx.js 与 xxx.js.gz 视为同名资源，报 Duplicate resources；
  // 且 App 内 WebView 走本地文件读取，预压缩副本本就用不上。
  mkdirp(path.join(ASSETS_DIR, 'packages/web'));
  const webOut = path.join(ASSETS_DIR, 'packages/web/dist');
  fs.cpSync(webDist, webOut, {
    recursive: true,
    filter: (src) => !/\.(gz|br)$/.test(src),
  });

  // package.json（保留 name=kakake，供 resolveProjectRoot 识别）
  // 版本沿用根 package.json 原值，不加 -android 之类平台后缀：
  // Android 版与桌面版共用同一版本号与正式/beta/rc 通道，不搞特殊命名。
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(ASSETS_DIR, 'package.json'), JSON.stringify(pkg, null, 2));

  // Android 版 sharp 兼容垫片：插件里 `import sharp from 'sharp'` 走 ESM 裸导入，
  // 绕不过 sharp-loader，需由 plugin ESM hook 重定向到这个纯 JS shim。
  const sharpShim = path.join(ROOT, 'src', 'tools', 'sharp-shim.mjs');
  if (fs.existsSync(sharpShim)) {
    fs.copyFileSync(sharpShim, path.join(ASSETS_DIR, 'sharp-shim.mjs'));
    log('Android sharp 兼容垫片已注入');
  }

  // 运行时依赖：build-server.mjs 用 --packages=external，main.mjs 里的裸 ESM import
  // （reflect-metadata / @nestjs/* / express / rxjs 等）需要真实 node_modules。
  // ESM 不认 NODE_PATH，只按文件所在路径向上找 node_modules，
  // 所以必须在 nodejs-project/ 根放一份（main.mjs 在 packages/server/ 下，向上两级命中）。
  // 复制整个 node_modules 并排除开发期大包/无用文件——依赖的次级依赖也要带上。
  const nmSrc = path.join(ROOT, 'node_modules');
  const nmDest = path.join(ASSETS_DIR, 'node_modules');
  const skipTop = new Set([
    'tsx', 'typescript', 'esbuild', '@types', 'ts-node',
    '.cache', '.bin', 'playwright', 'playwright-core', 'puppeteer',
    // 平台专用原生二进制：Android 上永远用不到，且 lockfile 的 dev 标记不一定覆盖
    '@esbuild', '@rollup', '@img',
    // @electron scope 下有非 dev 包，不能整体按 dev 排除；这两个是纯打包工具
    '@electron', '@electron-internal',
  ]);
  // 关键：按 lockfile 的 dev 标记过滤。electron(358MB)、electron-winstaller(31MB)
  // 等桌面端打包工具是 dev 依赖，误复制进 assets 会让 APK 凭空涨 400MB。
  // lockfile 里带 dev 标记的传递依赖（如 electron-winstaller）也一并排除。
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const devTop = readDevTopLevel(path.join(ROOT, 'package-lock.json'), rootPkg.dependencies);
  const topEntries = fs.readdirSync(nmSrc)
    .filter(n => !skipTop.has(n) && !devTop.has(n));
  // 清掉源码侧已不存在的顶层包，否则旧包会残留进 APK 且混进版本戳。
  const removed = pruneOrphans(nmDest, topEntries);
  if (removed.length > 0) log(`已清理源码侧不再存在的依赖包：${removed.join('、')}`);
  const copyStat = { copied: 0, skipped: 0, errors: 0 };
  for (const name of topEntries) {
    const src = path.join(nmSrc, name);
    if (!fs.statSync(src).isDirectory()) continue;
    if (name.startsWith('@') && fs.readdirSync(src).every(s => skipTop.has(`${name}/${s}`))) continue;
    const st = copyTreeIncremental(src, path.join(nmDest, name), {
      // 保留 .node/.wasm 等二进制；丢弃文档、source map、类型声明、测试
      filter: (s) => !/\.(md|map|d\.ts)$/.test(s)
        && !/[\\/](test|tests|__tests__|examples?|docs?)[\\/]/.test(s),
    });
    copyStat.copied += st.copied;
    copyStat.skipped += st.skipped;
    copyStat.errors += st.errors;
    if (st.errors > 0) throw new Error(`复制依赖 ${name} 失败 ${st.errors} 个文件`);
  }
  log(`运行时依赖已就绪：${topEntries.length} 个顶层包，新增/更新 ${copyStat.copied} 个文件，跳过未变 ${copyStat.skipped} 个`);

  // Android 图片引擎：sharp 原生二进制依赖 glibc（libc.so.6 / ld-linux-aarch64.so.1），
  // Android 是 bionic libc，物理上无法 dlopen，预置进去也是死包（还白占 ~8MB）。
  // 改用零原生依赖的纯 JS 库：pngjs（PNG 编解码）+ jpeg-js（JPEG 解码），
  // 由 js-image-engine.ts 适配成 sharp 同形状接口，插件零改动（图片混淆已不依赖 sharp）。
  const rtDeps = path.join(ASSETS_DIR, 'runtime-deps');
  // js-image-engine.ts 用 createRequire(<runtime-deps>/package.json) 解析纯 JS 包，
  // 基准文件必须存在（内容无所谓，createRequire 只用它的目录定位 node_modules）。
  mkdirp(rtDeps);
  // SVG 中文渲染用的精简字体（GB2312 + 插件用字，约 5.8MB）。
  // 系统自带 NotoSansCJK 是 32MB 的 TTC，resvg-wasm 每次构造 Resvg 都要重新解析，
  // 真机上会让 fortune 的 composite 蒙层超过 30 秒插件超时。
  const fontSrc = path.join(TOOLS, 'fonts', 'android-cjk-subset.ttf');
  const fontDestDir = path.join(rtDeps, 'fonts');
  if (fs.existsSync(fontSrc)) {
    mkdirp(fontDestDir);
    fs.copyFileSync(fontSrc, path.join(fontDestDir, 'android-cjk-subset.ttf'));
    log('Android 中文子集字体已预置（runtime-deps/fonts）');
  }
  const rtPkg = path.join(rtDeps, 'package.json');
  if (!fs.existsSync(rtPkg)) {
    fs.writeFileSync(rtPkg, JSON.stringify({ name: 'kakake-runtime-deps', private: true }, null, 2));
  }
  const sharpNm = path.join(rtDeps, 'node_modules');
  // 清掉旧版预置的 sharp 原生包（glibc 死包），保留 @img 目录（下面装 wasm32）
  for (const stale of ['sharp', 'detect-libc', 'semver']) {
    const p = path.join(sharpNm, ...stale.split('/'));
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }
  // 完整 sharp（WASM 后端）： fortune 等插件需要 create/composite/blur/resize 全套图像合成，
  // 精简 shim 覆盖不了。sharp 官方 @img/sharp-wasm32 是 libvips 的 WASM 编译版，
  // 通过 @emnapi/runtime 提供纯 JS 的 N-API 实现，不依赖 libnode 的原生 N-API 符号
  // （resvg-js 的 napi 版正是栽在缺少 napi_get_reference_value）。
  // sharp 主包在原生模块加载失败后会自动 fallback 到 @img/sharp-wasm32/sharp.node。
  const SHARP_WASM_VER = '0.35.6';
  const jsImagePackages = [
    ['pngjs', '7.0.0'],
    ['jpeg-js', '0.4.4'],
    ['sharp', SHARP_WASM_VER],
    ['@img/sharp-wasm32', SHARP_WASM_VER],
    ['@emnapi/runtime', '1.11.3'],
    ['@img/colour', '1.1.0'],
    ['detect-libc', '2.1.2'],
    ['semver', '7.8.6'],
  ];
  let jsImageReady = true;
  for (const [name, ver] of jsImagePackages) {
    const dest = path.join(sharpNm, name);
    if (fs.existsSync(path.join(dest, 'package.json'))) continue;
    // scope 包（@img/xxx）的 URL 用 %2f 编码 scope，缓存文件名把 @ / 替换掉避免当成路径分隔符
    const urlName = name.replace('/', '%2f');
    const baseName = name.split('/').pop();
    const url = `https://registry.npmmirror.com/${urlName}/-/${baseName}-${ver}.tgz`;
    const tgz = path.join(CACHE, `${name.replace(/[@/]/g, '-')}-${ver}.tgz`);
    try {
      if (!fs.existsSync(tgz) || fs.statSync(tgz).size < 1000) {
        const r = spawnSync('curl', ['-fL', '--retry', '3', '-o', tgz, url], { stdio: 'inherit' });
        if (r.status !== 0) throw new Error('download failed');
      }
      // GNU tar 在 Windows 上遇到 D: 盘符会当远程主机。
      // 先解压到 CACHE 下的纯英文短目录，再用 Node fs 搬到目标（fs 不怕盘符）。
      const localTgz = path.basename(tgz);
      fs.copyFileSync(tgz, path.join(CACHE, localTgz));
      const stage = path.join(CACHE, '_jsimg_stage');
      fs.rmSync(stage, { recursive: true, force: true });
      mkdirp(stage);
      const r = spawnSync('tar', ['-xzf', localTgz, '-C', '_jsimg_stage', '--strip-components=1'], {
        cwd: CACHE, stdio: 'inherit',
      });
      if (r.status !== 0) throw new Error('extract failed');
      mkdirp(path.dirname(dest));
      fs.cpSync(stage, dest, { recursive: true, force: true });
      fs.rmSync(stage, { recursive: true, force: true });
    } catch (e) {
      log(`警告：纯 JS 图片引擎 ${name} 预置失败：${e.message}`);
      jsImageReady = false;
    }
  }
  if (jsImageReady) {
    log('纯 JS 图片引擎已预置到 assets/runtime-deps（pngjs + jpeg-js）');
  } else {
    log('警告：纯 JS 图片引擎预置失败，Android 版图片处理不可用');
  }

  // SVG 渲染：插件用 sharp(Buffer.from(svg)).png().toBuffer() 把卡片 SVG 转成 PNG。
  // 试过 resvg-js 的 napi Android 原生模块，真机 dlopen 失败：
  //   cannot locate symbol "napi_get_reference_value" —— nodejs-mobile 的 libnode.so
  //   没导出完整 N-API 符号，napi-rs 模块在这套运行时上用不了。
  // 改用纯 WebAssembly 的 @resvg/resvg-wasm：不依赖 N-API / glibc，Node 的
  // WebAssembly.compile() 直接能跑，是目前唯一能在 Android 上栅格化 SVG 的方案。
  const RESVG_VER = '2.6.2';
  // 清掉之前失败的 napi 原生包
  const staleResvg = path.join(sharpNm, '@resvg', 'resvg-js');
  if (fs.existsSync(staleResvg)) fs.rmSync(staleResvg, { recursive: true, force: true });
  const resvgWasmDir = path.join(sharpNm, '@resvg', 'resvg-wasm');
  try {
    if (!fs.existsSync(path.join(resvgWasmDir, 'index_bg.wasm'))) {
      const url = `https://registry.npmmirror.com/@resvg/resvg-wasm/-/resvg-wasm-${RESVG_VER}.tgz`;
      const tgz = path.join(CACHE, `resvg-wasm-${RESVG_VER}.tgz`);
      ensureDownloaded({ url, dest: tgz, log });
      const localTgz = path.basename(tgz);
      fs.copyFileSync(tgz, path.join(CACHE, localTgz));
      const stage = path.join(CACHE, '_resvgwasm_stage');
      fs.rmSync(stage, { recursive: true, force: true });
      mkdirp(stage);
      const r = spawnSync('tar', ['-xzf', localTgz, '-C', '_resvgwasm_stage', '--strip-components=1'], {
        cwd: CACHE, stdio: 'inherit',
      });
      if (r.status !== 0) throw new Error('解压失败');
      mkdirp(path.dirname(resvgWasmDir));
      fs.cpSync(stage, resvgWasmDir, { recursive: true, force: true });
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(path.join(CACHE, localTgz), { force: true });
    }
    log('SVG 渲染引擎已预置（resvg-wasm，纯 WebAssembly）');
  } catch (e) {
    log(`警告：resvg-wasm 预置失败：${e.message}`);
  }

  // 教程资源：插件开发页 api.tutorials.pluginDev() 要读 使用教程/插件开发/，
  // 缺了它页面就"加载失败"。PATHS.tutorials 指向 <root>/使用教程。
  const tutorialsSrc = path.join(ROOT, '使用教程');
  if (fs.existsSync(tutorialsSrc)) {
    const tutorialsDest = path.join(ASSETS_DIR, '使用教程');
    // 手动递归复制：Node 的 fs.cpSync 在 Git Bash 下遇到中文目录名会崩（EXIT 127）
    const copyDir = (src, dest) => {
      mkdirp(dest);
      for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        const d = path.join(dest, name);
        if (fs.statSync(s).isDirectory()) copyDir(s, d);
        else fs.copyFileSync(s, d);
      }
    };
    copyDir(tutorialsSrc, tutorialsDest);
    // 用户协议一并放进「使用教程」：Android 侧会把整个教程目录同步到公共目录，
    // 协议随教程一起落到 /storage/emulated/0/kakake/使用教程/，便于用户离线查阅。
    const agreementSrc = path.join(ROOT, 'src', 'web', 'content', 'announcement-fallback.md');
    if (fs.existsSync(agreementSrc)) {
      fs.copyFileSync(agreementSrc, path.join(tutorialsDest, '用户协议.md'));
      log('用户协议已并入教程资源（使用教程/用户协议.md）');
    }
    log('教程资源已复制（使用教程/）');
  }

  // config.json：固定本机 8787，关掉需要外部工具的能力
  const config = {
    port: 8787,
    host: '127.0.0.1',
    launchMode: 'android',
    enableBrowserTools: false,
  };
  fs.writeFileSync(path.join(ASSETS_DIR, 'config.json'), JSON.stringify(config, null, 2));

  // 固定登录密钥：预置哈希文件，密码恒为 kakake-android。
  // Kotlin 侧用同一密码自动完成登录，用户看不到登录页。
  mkdirp(path.join(ASSETS_DIR, 'data'));
  const androidAuthKey = path.join(ANDROID_SRC, 'auth-key.android.json');
  if (!fs.existsSync(androidAuthKey)) fail('缺少 src/Android/auth-key.android.json');
  fs.copyFileSync(androidAuthKey, path.join(ASSETS_DIR, 'data', 'auth-key.json'));

  // 生成 SHA256 清单。全量文件参与（版本戳依赖全部内容），有限并发读取 +
  // 定期进度输出，避免 2 万文件同步哈希时终端数分钟静默、看起来像卡死。
  log('生成资源清单（全量文件校验）…');
  let lastReport = 0;
  const { lines, versionStamp } = await generateAssetManifest(ASSETS_DIR, {
    onProgress: (done, total) => {
      // 每 2000 个或结束时打一次，2 万文件约 10 行，既能看到进度又不刷屏
      if (done - lastReport >= 2000 || done === total) {
        lastReport = done;
        log(`  清单进度 ${done}/${total}`);
      }
    },
  });
  fs.writeFileSync(path.join(ASSETS_DIR, 'Android_manifest.sha256'), lines.join('\n') + '\n');

  // 版本戳基于资源内容 hash，而非构建时间：
  // 用 Date.now() 会让「每次构建」都被判定版本变化 → 每次更新都全量解压 + 重建目录，
  // 既慢又平白增加一次触碰数据软链的机会。改成内容 hash 后，只有资源真的变了才解压；
  // 同一份资源反复构建版本戳一致，更新时直接跳过解压，用户数据目录完全不被触碰。
  fs.writeFileSync(path.join(ASSETS_DIR, 'Android_asset-version.txt'), versionStamp);
  log(`assets 就绪：${lines.length} 个文件，清单已生成，版本戳 ${versionStamp}`);
}

// libnode.so 存在工具链目录（不属于源码）。构建前硬链接到 jniLibs，
// 构建完立刻删除链接——src/Android/ 始终不保留 112MB 二进制文件。
const toolSo = path.join(TOOLS, 'libnode', 'arm64-v8a', 'libnode.so');
const jniSo = path.join(ANDROID_SRC, 'src', 'main', 'jniLibs', 'arm64-v8a', 'libnode.so');
const localProps = path.join(ANDROID_SRC, 'local.properties');

/** 清掉源码树里所有非源码残留：libnode 链接、local.properties、AGP/CMake 缓存 */
function cleanAndroidSrc() {
  if (fs.existsSync(jniSo)) fs.rmSync(jniSo, { force: true });
  if (fs.existsSync(localProps)) fs.rmSync(localProps, { force: true });
  for (const cache of ['.gradle', '.cxx', '.kotlin']) {
    fs.rmSync(path.join(ANDROID_SRC, cache), { recursive: true, force: true });
  }
  // 连 jniLibs 目录本身一起清掉：构建时会重新建，构建后源码树不该留下任何
  // 二进制目录壳（历史上双 ABI 实验还留过 x86_64 空目录，违反「src 内无二进制」）。
  const jniLibsRoot = path.join(ANDROID_SRC, 'src', 'main', 'jniLibs');
  if (fs.existsSync(jniLibsRoot)) fs.rmSync(jniLibsRoot, { recursive: true, force: true });
}

async function buildApk() {
  // 先自愈：上次构建若中途崩溃（旧版 fail() 用 process.exit 会跳过 finally），
  // 可能残留 112MB 硬链接与构建缓存，开build 前先清干净。
  cleanAndroidSrc();

  if (!fs.existsSync(path.join(JDK_DIR, 'bin', 'java.exe'))) {
    fail('JDK 未安装。请先运行 Android打包.bat 的工具链安装步骤');
  }
  if (!fs.existsSync(path.join(ANDROID_SDK, 'platforms', 'android-36'))) {
    fail('Android SDK platform 36 未安装。请先运行 Android打包.bat 的工具链安装步骤');
  }
  if (!fs.existsSync(toolSo)) fail('缺少 libnode.so。请先运行 Android打包.bat tools');
  mkdirp(path.dirname(jniSo));
  if (!fs.existsSync(jniSo)) {
    try {
      fs.linkSync(toolSo, jniSo); // 硬链接：秒级，不额外占磁盘
    } catch {
      fs.copyFileSync(toolSo, jniSo);
    }
    log('libnode.so 已临时链接到 jniLibs（构建后自动清理）');
  }

  // AGP 强制从项目根读 local.properties 拿 SDK 路径。它属于本地环境配置，
  // 构建前临时写入项目根，构建后删掉，源码树不残留。
  const escapedSdk = ANDROID_SDK.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  fs.writeFileSync(localProps, `# 构建时自动生成，SDK 位于工具链目录\nsdk.dir=${escapedSdk}\n`);

  const env = {
    JAVA_HOME: JDK_DIR,
    ANDROID_HOME: ANDROID_SDK,
    ANDROID_SDK_ROOT: ANDROID_SDK,
    GRADLE_USER_HOME: GRADLE_HOME,
    // 强制 Gradle 守护进程用本地 JDK，不读系统 JAVA_HOME
    PATH: `${path.join(JDK_DIR, 'bin')}${path.delimiter}${process.env.PATH}`,
  };

  try {
    // 保留 --no-daemon：实测复用 daemon 会残留 1.3GB 僵死进程，且因 JVM 参数
    // 不兼容无法真正复用，零收益。Profile 数据表明瓶颈在 mergeReleaseAssets /
    // compressReleaseAssets 对 2 万+ 散装文件的逐文件处理，与 daemon 无关。
    await runGradle(env, ANDROID_SRC);

    // AGP 产物名带 rootProject 前缀；签名后是 Android_Kakake-release.apk。
    // 构建目录已重定向到 MK15/Android-build-tools/android-build（不污染 src/）。
    const releaseDir = path.join(TOOLS, 'android-build', 'outputs', 'apk', 'release');
    const candidates = fs.readdirSync(releaseDir).filter(n => n.endsWith('.apk'));
    const apk = candidates
      .map(n => path.join(releaseDir, n))
      .sort((a, b) => {
        // 优先已签名产物
        const aSigned = a.endsWith('-release.apk') ? 0 : 1;
        const bSigned = b.endsWith('-release.apk') ? 0 : 1;
        return aSigned - bSigned || fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      })[0];
    if (!apk) fail(`未找到 APK 产物（在 ${releaseDir} 中）`);
    mkdirp(DIST);
    fs.copyFileSync(apk, APK_OUT);
    const sizeMb = (fs.statSync(APK_OUT).size / 1024 / 1024).toFixed(1);
    log(`APK 已输出：${APK_OUT}（${sizeMb} MB）`);
  } finally {
    // 无论构建成功失败，都清理临时文件，源码树不残留非源码数据
    cleanAndroidSrc();
    log('已清理临时链接、local.properties 与构建缓存，src/Android 仅保留源码');
  }
}

/** 若项目根有私钥，就给 APK 生成同名 .sig；没有则清理旧 sig，避免错配 */
function maybeSignApk() {
  if (!fs.existsSync(SIGN_KEY)) {
    if (fs.existsSync(SIG_OUT)) fs.unlinkSync(SIG_OUT);
    log(`未找到项目根的 ${SIGN_KEY}，跳过 .sig 生成（已清理旧 sig）`);
    return;
  }
  log('检测到项目根 kakake-sign.key，正在生成 APK .sig …');
  const res = spawnSync(process.execPath, [
    path.join(SCRIPT_DIR, 'sign-release.mjs'), APK_OUT, 'kakake-2026',
  ], {
    cwd: ROOT,
    env: { ...process.env, KAKAKE_SIGN_KEY_PATH: SIGN_KEY },
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error('APK .sig 生成失败');
  if (!fs.existsSync(SIG_OUT)) throw new Error('签名脚本未生成 .sig');
  log(`.sig 已输出：${SIG_OUT}`);
}

async function main() {
  const releaseLock = acquireBuildLock('Android 打包');
  const began = Date.now();
  try {
    console.log(`\n${C.cyan}${C.bold}╔══════════════════════════════════════════╗`);
    console.log(`║      咔咔珂 · Android APK 打包          ║`);
    console.log(`╚══════════════════════════════════════════╝${C.reset}`);

    // 打包前统一校验工具链：缺失/不完整则自动下载修补，核实通过再打包。
    // 直接双击 bat 时 bat 已跑过一次，这里再跑一次是幂等的（纯检查很快）。
    let t = Date.now();
    phase(1, 4, '校验工具链');
    log('校验工具链完整性 …');
    const ensure = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'android-ensure-tools.mjs')], {
      cwd: ROOT, stdio: 'inherit',
    });
    if (ensure.error) throw ensure.error;
    if (ensure.status !== 0) throw new Error('工具链完整性校验未通过，已中止打包');
    syncGradleVersion();
    ensureRootDeps();
    phaseDone('工具链就绪', t);

    t = Date.now();
    phase(2, 4, '准备运行资源');
    await prepareAssets();
    phaseDone('资源就绪', t);

    t = Date.now();
    phase(3, 4, '编译并打包 APK');
    await buildApk();
    phaseDone('编译完成', t);

    t = Date.now();
    phase(4, 4, '生成签名');
    maybeSignApk();
    phaseDone('签名完成', t);

    console.log(`\n${C.green}${C.bold}✓ 全部完成${C.reset}  ${C.dim}总耗时 ${formatDuration(Date.now() - began)}${C.reset}`);
    console.log(`  APK  ${APK_OUT}`);
    console.log(`  大小 ${(fs.statSync(APK_OUT).size / 1048576).toFixed(1)} MB\n`);
  } finally {
    releaseLock();
  }
}

main().catch((e) => {
  console.error(`\n${C.red}${C.bold}✗ 打包失败${C.reset}：${e && e.message ? e.message : String(e)}`);
  process.exitCode = 1;
});
