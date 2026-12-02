#!/usr/bin/env node
/**
 * 初始化 Gradle Wrapper：把 wrapper jar + Gradle 发行版下载到 D 盘工具链目录。
 * 不走 C:\Users\<用户>\.gradle（默认位置），全部落在 MK15/Android-build-tools。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MK15 = path.dirname(ROOT);
const TOOLS = path.join(MK15, 'Android-build-tools');
const ANDROID_SDK = path.join(TOOLS, 'android-sdk');
const GRADLE_HOME = path.join(TOOLS, 'gradle-home');
const CACHE = path.join(TOOLS, '.cache');
const WRAPPER_DIR = path.join(ROOT, 'src', 'Android', 'gradle', 'wrapper');
const GRADLE_ZIP = path.join(CACHE, 'gradle-8.14.3-bin.zip');
// 腾讯云镜像；失败回退 services.gradle.org
const GRADLE_URL = 'https://mirrors.cloud.tencent.com/gradle/gradle-8.14.3-bin.zip';
const GRADLE_FALLBACK = 'https://services.gradle.org/distributions/gradle-8.14.3-bin.zip';

function log(m) { console.log(`[Gradle初始化] ${m}`); }
function fail(m) { console.error(`[Gradle初始化] 失败：${m}`); process.exit(1); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }

function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, {
    cwd: TOOLS, shell: true, env: { ...process.env, ...env }, stdio: 'inherit',
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}`);
}

function download(url, dest) {
  let r = spawnSync('curl', ['-fL', '--retry', '3', '-o', dest, url], { stdio: 'inherit' });
  if (r.status === 0 && !r.error) return;
  log('镜像失败，回退官方源');
  r = spawnSync('curl', ['-fL', '--retry', '3', '-o', dest, GRADLE_FALLBACK], { stdio: 'inherit' });
  if (r.status !== 0 || r.error) fail('Gradle 下载失败');
}

function main() {
  mkdirp(CACHE); mkdirp(WRAPPER_DIR); mkdirp(GRADLE_HOME);

  if (!fs.existsSync(GRADLE_ZIP)) {
    log('下载 Gradle 8.14.3（落在 D 盘）…');
    download(GRADLE_URL, GRADLE_ZIP);
  } else {
    log('Gradle 发行版已缓存');
  }

  // 解压 Gradle，取其 lib/plugins/gradle-wrapper-*.jar
  const unpacked = path.join(CACHE, 'gradle-unpacked');
  const gradleRoot = path.join(unpacked, 'gradle-8.14.3');
  // Gradle 8.x 把 wrapper 拆成 gradle-wrapper-main-<ver>.jar（plugins/ 下）
  // 与 gradle-wrapper-shared-<ver>.jar（lib/ 下）；wrapper 实际只需要 main jar。
  const pluginsDir = path.join(gradleRoot, 'lib', 'plugins');
  const wrapperJar = fs.readdirSync(pluginsDir)
    .filter(n => /^gradle-wrapper-main-.*\.jar$/.test(n))
    .map(n => path.join(pluginsDir, n))[0]
    || path.join(pluginsDir, 'gradle-wrapper-8.14.3.jar');
  if (!fs.existsSync(wrapperJar)) {
    log('解压 Gradle …');
    fs.rmSync(unpacked, { recursive: true, force: true });
    mkdirp(unpacked);
    // Git Bash 的 GNU tar 遇到 D: 盘符会当远程主机（Cannot connect to D:），
    // 这里统一走 PowerShell Expand-Archive，避免盘符冒号问题。
    const ps = `Expand-Archive -LiteralPath '${GRADLE_ZIP}' -DestinationPath '${unpacked}' -Force`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'inherit' });
    if (r.status !== 0 || r.error) fail('Gradle 解压失败');
  }
  if (!fs.existsSync(wrapperJar)) fail('找不到 gradle-wrapper jar');

  // 把 Gradle 本体解压到工具链目录，android-build.mjs 直接调用 D 盘 gradle.bat
  const gradleInstall = path.join(TOOLS, 'gradle-8.14.3');
  if (!fs.existsSync(path.join(gradleInstall, 'bin', 'gradle.bat'))) {
    fs.cpSync(gradleRoot, gradleInstall, { recursive: true });
  }
  log(`Gradle 本体 → ${gradleInstall}`);

  // 用 Gradle 自己的 wrapper 任务生成 jar + 脚本，避免手工拼 jar 漏掉 shared 依赖。
  // GRADLE_USER_HOME 指向 D 盘，C 盘零写入。
  // 写 local.properties：AGP 优先读它，彻底摆脱对环境变量的依赖
  const localProps = path.join(ROOT, 'src', 'Android', 'local.properties');
  const escapedSdk = ANDROID_SDK.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  fs.writeFileSync(localProps, `# 自动生成：SDK 固定落在 MK15 文件夹，禁止污染 C 盘\nsdk.dir=${escapedSdk}\n`);
  log(`local.properties → ${ANDROID_SDK}`);

  const env = {
    JAVA_HOME: path.join(TOOLS, 'jdk-17'),
    ANDROID_HOME: ANDROID_SDK,
    ANDROID_SDK_ROOT: ANDROID_SDK,
    GRADLE_USER_HOME: GRADLE_HOME,
  };
  log('生成 Gradle Wrapper …');
  const gradleBat = path.join(gradleInstall, 'bin', 'gradle.bat');
  const r = spawnSync(gradleBat, ['wrapper', '--gradle-version', '8.14.3', '--distribution-type', 'bin'], {
    cwd: path.join(ROOT, 'src', 'Android'),
    env: { ...process.env, ...env },
    shell: true,
    stdio: 'inherit',
  });
  if (r.status !== 0 || r.error) fail('gradle wrapper 任务失败');

  const destJar = path.join(WRAPPER_DIR, 'gradle-wrapper.jar');
  if (!fs.existsSync(destJar)) fail('wrapper 任务未生成 gradle-wrapper.jar');
  log(`wrapper jar → ${destJar}`);
}

main();
