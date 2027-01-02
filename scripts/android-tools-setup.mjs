#!/usr/bin/env node
/**
 * Android 构建工具链本地安装器。
 *
 * 硬性要求：所有工具链落在 D:/MK15/Android-build-tools/（即 MK15 文件夹内），
 * 禁止写入 C 盘。通过显式设置 JAVA_HOME / ANDROID_HOME / GRADLE_USER_HOME
 * 并传给子进程实现；脚本不会修改系统环境变量、不写注册表、不碰用户目录。
 *
 * 下载内容：
 *  1. JDK 17 (Windows x64)      ~180 MB
 *  2. Android commandline-tools ~150 MB
 *  3. Android platform 36 + build-tools 36 + platform-tools  ~250 MB
 *  4. libnode.so (Node 24.22.1, arm64) + 对应官方 headers  ~100 MB
 *  5. Gradle wrapper 在首次构建时由 wrapper 自动下载（走腾讯云镜像，落在 D 盘）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LIBNODE_APK_URL, LIBNODE_APK_SHA256, LIBNODE_SO_SHA256, sha256File } from './android-pins.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// MK15 根目录 = kakake/ 的上一级；工具链固定放在 MK15/Android-build-tools
const MK15 = path.dirname(ROOT);
const TOOLS = path.join(MK15, 'Android-build-tools');
const ANDROID_SDK = path.join(TOOLS, 'android-sdk');
const JDK_DIR = path.join(TOOLS, 'jdk-17');
const GRADLE_HOME = path.join(TOOLS, 'gradle-home');
const CACHE = path.join(TOOLS, '.cache');

const JDK_VERSION = '17.0.13+11';
const JDK_URL = `https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.13%2B11/OpenJDK17U-jdk_x64_windows_hotspot_17.0.13_11.zip`;
const CMDLINE_URL = 'https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip';
const NODE_VERSION = '24.22.1';
// DSH-Android 公开 release APK 里的 arm64 libnode.so（内含 v24.22.1）；
// 头文件用 Node 官方包。固定哈希见 android-pins.mjs，下载后必须校验。
const NODE_HEADERS_URL = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-headers.tar.gz`;

// Android SDK 许可证 hash：从本机已接受过的 licenses/ 目录抄录。
// CI 里 sdkmanager --licenses 的交互式 stdin 在某些 shell 下喂不进去，
// 直接预写这些文件最稳。缺哪个就跳装哪个包，但 sdkmanager 仍返回 0，
// 所以必须由下游 sdkOk() 做最终校验。
const SDK_LICENSES = {
  'android-sdk-license': '24333f8a63b6825ea9c5514f83c2829b004d1fee',
  'android-sdk-preview-license': '84831b9409646a918e30573bab4c9c91346d8abd',
  'android-googletv-license': '601085b94cd77f0b54ff86406957099ebe79c4d6',
  'android-googlexr-license': 'ceff83576aac4f7f37cb98fe189e9fb3c49d3b81',
  'android-sdk-arm-dbt-license': '859f317696f67ef3d7f30a50a5560e7834b43903',
  'google-gdk-license': '33b6a2b64607f11b759f320ef9dff4ae5c47d97a',
  'microxr-sysimage-license': '3a7848b1d7366ca5cfa0be477627644ca73f47e3',
  'mips-android-sysimage-license': 'e9acab5b5fbb560a72cfaecce8946896ff6aab9d',
};

function log(msg) { console.log(`[Android工具链] ${msg}`); }
function fail(msg) { console.error(`[Android工具链] 失败：${msg}`); process.exit(1); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, {
    cwd: TOOLS,
    shell: true,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}`);
}

/** 用 curl 下载：Git Bash 下比 PowerShell -Command 稳，不走 shell 转义 */
function download(url, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    log(`已缓存 ${path.basename(dest)}，跳过下载`);
    return;
  }
  mkdirp(path.dirname(dest));
  log(`下载 ${path.basename(dest)} …`);
  const r = spawnSync('curl', ['-fL', '--retry', '3', '-o', dest, url], {
    env: { ...process.env }, stdio: 'inherit',
  });
  if (r.error) throw r.error;
  if (r.status !== 0 || !fs.existsSync(dest)) fail(`下载失败：${url}`);
}

/** 解压 zip：统一用 PowerShell，避开 Git Bash GNU tar 的盘符冒号问题 */
function unzip(zip, target) {
  log(`解压 ${path.basename(zip)} → ${target}`);
  mkdirp(target);
  const ps = `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${target}' -Force`;
  const p = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'inherit' });
  if (p.status !== 0 || p.error) fail(`解压失败：${zip}`);
}

function installJdk() {
  const marker = path.join(JDK_DIR, 'bin', 'java.exe');
  if (fs.existsSync(marker)) { log('JDK 17 已安装'); return; }
  const zip = path.join(CACHE, 'jdk17.zip');
  download(JDK_URL, zip);
  mkdirp(JDK_DIR);
  unzip(zip, path.join(TOOLS, '.jdk-tmp'));
  // adoptium zip 内含单层 jdk-17.0.13+11/ 目录，把内容上移到 JDK_DIR
  const tmp = path.join(TOOLS, '.jdk-tmp');
  const inner = fs.readdirSync(tmp).find(n => n.startsWith('jdk-17'));
  if (!inner) fail('JDK 解压结构异常');
  for (const name of fs.readdirSync(path.join(tmp, inner))) {
    fs.renameSync(path.join(tmp, inner, name), path.join(JDK_DIR, name));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  log(`JDK 17 就位：${marker}`);
}

function installAndroidSdk() {
  const sdkManager = path.join(ANDROID_SDK, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat');
  if (!fs.existsSync(sdkManager)) {
    const zip = path.join(CACHE, 'cmdline-tools.zip');
    download(CMDLINE_URL, zip);
    // 必须解压到 cmdline-tools/latest，否则 sdkmanager 拒绝工作
    const target = path.join(ANDROID_SDK, 'cmdline-tools', 'latest');
    mkdirp(target);
    unzip(zip, path.join(TOOLS, '.cmdline-tmp'));
    const inner = path.join(TOOLS, '.cmdline-tmp', 'cmdline-tools');
    for (const name of fs.readdirSync(inner)) {
      fs.renameSync(path.join(inner, name), path.join(target, name));
    }
    fs.rmSync(path.join(TOOLS, '.cmdline-tmp'), { recursive: true, force: true });
  }
  log('安装 Android SDK 组件（platform 36 / build-tools 36 / platform-tools）…');
  const env = {
    JAVA_HOME: JDK_DIR,
    ANDROID_HOME: ANDROID_SDK,
    ANDROID_SDK_ROOT: ANDROID_SDK,
    GRADLE_USER_HOME: GRADLE_HOME,
  };
  // 预写已接受的许可证，避免交互式 --licenses 在 CI 下 stdin 喂不进去。
  const licenseDir = path.join(ANDROID_SDK, 'licenses');
  mkdirp(licenseDir);
  for (const [name, hash] of Object.entries(SDK_LICENSES)) {
    fs.writeFileSync(path.join(licenseDir, name), `\n${hash}`);
  }
  run('cmd', ['/c', `"${sdkManager}" platforms;android-36 build-tools;36.0.0 platform-tools`], env);
}

function installLibnode() {
  // 原生库属于二进制依赖，不是源码：统一放工具链目录，src/Android 只保留代码。
  // 构建时由 android-build.mjs 临时链接进 jniLibs，构建完立即清理。
  const libRoot = path.join(TOOLS, 'libnode');
  const toolSo = path.join(libRoot, 'arm64-v8a', 'libnode.so');
  const toolInclude = path.join(libRoot, 'include', 'node');
  const marker = path.join(libRoot, 'version.txt');
  const versionOk = fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === NODE_VERSION;
  // 已就位也必须哈希吻合才算数；不吻合（旧缓存/被替换）就重新从已校验 APK 提取
  const soOk = fs.existsSync(toolSo) && sha256File(toolSo) === LIBNODE_SO_SHA256;
  if (versionOk && soOk && fs.existsSync(toolInclude)) {
    log(`libnode.so / headers ${NODE_VERSION} 已在工具链目录就位`);
    return;
  }

  const apk = path.join(CACHE, 'DSH-Android-v0.3.7-arm64.apk');
  // 固定 SHA-256：与上游 Release 资产 digest 一致，缓存命中也要复验；不符删掉重下一次
  if (fs.existsSync(apk) && sha256File(apk) !== LIBNODE_APK_SHA256) {
    log('缓存的 libnode 来源 APK 哈希不符，删除后重新下载');
    fs.rmSync(apk, { force: true });
  }
  download(LIBNODE_APK_URL, apk);
  if (sha256File(apk) !== LIBNODE_APK_SHA256) {
    fs.rmSync(apk, { force: true });
    fail(`libnode 来源 APK 的 SHA-256 与固定值不符（可能上游资产被替换或下载被篡改）：${LIBNODE_APK_URL}`);
  }
  log('libnode 来源 APK SHA-256 校验通过');
  // Expand-Archive 不认 .apk 后缀，复制成 .zip 再解
  const apkZip = path.join(CACHE, 'DSH-Android-v0.3.7.zip');
  fs.copyFileSync(apk, apkZip);
  const apkTmp = path.join(CACHE, 'dsh-apk-unpacked');
  fs.rmSync(apkTmp, { recursive: true, force: true });
  unzip(apkZip, apkTmp);
  const srcSo = path.join(apkTmp, 'lib', 'arm64-v8a', 'libnode.so');
  if (!fs.existsSync(srcSo)) fail(`APK 内缺少 ${srcSo}`);

  const headersGz = path.join(CACHE, `node-v${NODE_VERSION}-headers.tar.gz`);
  download(NODE_HEADERS_URL, headersGz);
  const headersTmp = path.join(CACHE, `node-headers-${NODE_VERSION}`);
  fs.rmSync(headersTmp, { recursive: true, force: true });
  mkdirp(headersTmp);
  // 不能用绝对路径：CI 的 shell: bash 让 Git Bash 的 GNU tar 排在 PATH 前面，
  // 它会把 D:/... 当成远程主机，报 "Cannot connect to D:" 并以退出码 2 失败。
  // 切到 CACHE 作 cwd、只传相对文件名，GNU tar 与 System32 bsdtar 都能跑。
  const headersExtract = spawnSync('tar', [
    '-xzf', path.basename(headersGz), '-C', path.basename(headersTmp),
  ], { cwd: CACHE, shell: true, stdio: 'inherit' });
  if (headersExtract.error || headersExtract.status !== 0) {
    fail(`Node headers 解压失败（tar 退出码 ${headersExtract.status}）`);
  }
  const srcInclude = path.join(headersTmp, `node-v${NODE_VERSION}`, 'include', 'node');
  if (!fs.existsSync(srcInclude)) fail(`headers 包内缺少 ${srcInclude}`);

  fs.rmSync(libRoot, { recursive: true, force: true });
  mkdirp(path.dirname(toolSo));
  mkdirp(toolInclude);
  fs.copyFileSync(srcSo, toolSo);
  fs.cpSync(srcInclude, toolInclude, { recursive: true, force: true });
  // 来源 APK 已通过固定哈希校验；这里再核对解出的 .so 是否与预期一致，
  // 不一致只告警不阻断（以防未来换版本时忘记更新 LIBNODE_SO_SHA256）
  if (sha256File(toolSo) !== LIBNODE_SO_SHA256) {
    log('提示：解压出的 libnode.so 哈希与预期常量不同（APK 本身已校验通过，继续使用）');
  }
  fs.writeFileSync(marker, `${NODE_VERSION}\n`);
  log(`libnode.so (Node ${NODE_VERSION}) → ${toolSo}`);
  log(`headers → ${toolInclude}`);
}

function main() {
  log(`工具链目录：${TOOLS}`);
  log('所有下载均落在 MK15 文件夹内，不写入 C 盘');
  mkdirp(TOOLS); mkdirp(CACHE); mkdirp(GRADLE_HOME); mkdirp(ANDROID_SDK);
  installJdk();
  installAndroidSdk();
  installLibnode();
  log('工具链安装完成');
  log(`JAVA_HOME=${JDK_DIR}`);
  log(`ANDROID_HOME=${ANDROID_SDK}`);
  log(`GRADLE_USER_HOME=${GRADLE_HOME}`);
}

main();
