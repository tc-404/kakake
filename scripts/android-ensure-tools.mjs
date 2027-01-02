#!/usr/bin/env node
/**
 * Android 工具链完整性校验 + 自动修补。
 *
 * 打包前的统一入口：检查 JDK / Android SDK / Gradle / libnode / 签名 keystore
 * 是否"存在且可用"（不只是文件存在）。缺失或损坏时自动下载/修补，全部核实
 * 通过后才允许打包。所有数据仍在 kakake/ 同级的 Android-build-tools/ 下。
 *
 * 被 Android打包.bat 与 android-build.mjs 共同调用，可重复执行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LIBNODE_SO_SHA256, sha256File } from './android-pins.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MK15 = path.dirname(ROOT);
const TOOLS = path.join(MK15, 'Android-build-tools');
const CACHE = path.join(TOOLS, '.cache');
const ANDROID_SDK = path.join(TOOLS, 'android-sdk');
const JDK_DIR = path.join(TOOLS, 'jdk-17');
const GRADLE_DIR = path.join(TOOLS, 'gradle-8.14.3');
const LIBNODE = path.join(TOOLS, 'libnode');
const KEYSTORE = path.join(TOOLS, 'keystore', 'Android_kakake-release.jks');
const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

// 与 build.gradle.kts 保持一致
const STORE_PASS = 'kakake2026';
const KEY_ALIAS = 'Android_kakake';
const KEY_PASS = 'kakake2026';

function log(msg) { console.log(`[工具链校验] ${msg}`); }
function fail(msg) { throw new Error(msg); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }

function runScript(name, label) {
  log(label);
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, name)], {
    cwd: ROOT, stdio: 'inherit',
  });
  if (r.error) throw r.error;
  if (r.status !== 0) fail(`${name} 执行失败（退出码 ${r.status}）`);
}

/** zip 是否完整：末尾 64KB 内应有 EOCD 签名 PK\x05\x06。截断的缓存会被删掉重下。 */
function isZipComplete(file) {
  if (!fs.existsSync(file)) return false;
  const size = fs.statSync(file).size;
  if (size < 22) return false;
  const len = Math.min(size, 65557);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, size - len);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) return true;
  }
  return false;
}

function purgeTruncatedZips() {
  const zips = [
    path.join(CACHE, 'jdk17.zip'),
    path.join(CACHE, 'cmdline-tools.zip'),
    path.join(CACHE, 'android-libnode.zip'),
    path.join(CACHE, 'gradle-8.14.3-bin.zip'),
  ];
  for (const zip of zips) {
    if (fs.existsSync(zip) && !isZipComplete(zip)) {
      log(`缓存不完整，删除后重新下载：${path.basename(zip)}`);
      fs.rmSync(zip, { force: true });
    }
  }
}

function dirHas(p) {
  try { return fs.statSync(p).isDirectory() && fs.readdirSync(p).length > 0; } catch { return false; }
}
function fileMin(p, bytes) {
  try { return fs.statSync(p).isFile() && fs.statSync(p).size >= bytes; } catch { return false; }
}

/** java.exe 存在还不够，实际跑一次 -version，排除残缺安装 */
function jdkOk() {
  const java = path.join(JDK_DIR, 'bin', 'java.exe');
  if (!fileMin(java, 1024)) return false;
  const r = spawnSync(java, ['-version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

function sdkOk() {
  return fileMin(path.join(ANDROID_SDK, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat'), 64)
    && fileMin(path.join(ANDROID_SDK, 'platforms', 'android-36', 'android.jar'), 1024)
    && fileMin(path.join(ANDROID_SDK, 'build-tools', '36.0.0', 'aapt2.exe'), 1024)
    && fileMin(path.join(ANDROID_SDK, 'build-tools', '36.0.0', 'apksigner.bat'), 64)
    && fileMin(path.join(ANDROID_SDK, 'platform-tools', 'adb.exe'), 1024);
}

function libnodeOk() {
  const marker = path.join(LIBNODE, 'version.txt');
  let versionOk = false;
  try {
    versionOk = fs.readFileSync(marker, 'utf8').trim() === '24.22.1';
  } catch { /* 旧工具链没有版本标记，视为不合格，让安装器升级 */ }
  return versionOk
    && fileMin(path.join(LIBNODE, 'arm64-v8a', 'libnode.so'), 1_000_000)
    && sha256File(path.join(LIBNODE, 'arm64-v8a', 'libnode.so')) === LIBNODE_SO_SHA256
    && dirHas(path.join(LIBNODE, 'include', 'node'));
}

function gradleOk() {
  return fileMin(path.join(GRADLE_DIR, 'bin', 'gradle.bat'), 64)
    && dirHas(path.join(GRADLE_DIR, 'lib'));
}

/** keystore 存在且含指定别名的私钥条目 */
function keystoreOk() {
  if (!fileMin(KEYSTORE, 512) || !jdkOk()) return false;
  const keytool = path.join(JDK_DIR, 'bin', 'keytool.exe');
  const r = spawnSync(keytool, [
    '-list', '-keystore', KEYSTORE, '-storepass', STORE_PASS, '-alias', KEY_ALIAS,
  ], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

function generateKeystore() {
  // 签名身份必须保持一致，否则用户手机上已装的 APK 无法覆盖更新（只能卸载重装）。
  // 修补时优先从 .cache 恢复历史 keystore；只有真正的全新环境才生成新密钥。
  const backups = [
    path.join(CACHE, 'keystore-backup.jks'),
    path.join(CACHE, 'Android_kakake-release.jks'),
  ];
  for (const backup of backups) {
    if (!fileMin(backup, 512)) continue;
    log(`从缓存恢复历史 keystore：${path.basename(backup)}（保持签名一致）`);
    mkdirp(path.dirname(KEYSTORE));
    fs.copyFileSync(backup, KEYSTORE);
    if (keystoreOk()) return;
    log('缓存 keystore 不可用，继续尝试其它方式');
    fs.rmSync(KEYSTORE, { force: true });
  }

  log('签名 keystore 缺失且无历史备份，自动生成新密钥（全新安装）…');
  const keytool = path.join(JDK_DIR, 'bin', 'keytool.exe');
  if (!fs.existsSync(keytool)) fail('keytool 不可用，无法生成签名密钥');
  mkdirp(path.dirname(KEYSTORE));
  const r = spawnSync(keytool, [
    '-genkeypair',
    '-alias', KEY_ALIAS,
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
    '-keystore', KEYSTORE,
    '-storetype', 'PKCS12',
    '-storepass', STORE_PASS,
    '-keypass', KEY_PASS,
    '-dname', 'CN=Kakake Android, OU=Kakake, O=Kakake, L=Local, ST=Local, C=CN',
  ], { stdio: 'inherit' });
  if (r.error || r.status !== 0) fail('keystore 生成失败');
  // 生成后立即留一份备份，后续修补可恢复同一签名身份
  try { fs.copyFileSync(KEYSTORE, path.join(CACHE, 'keystore-backup.jks')); } catch { /* 备份失败不影响本次 */ }
  // 留给 android-build.mjs 的标记：本次打包用的是全新签名身份，收尾时要醒目警告
  try { fs.writeFileSync(path.join(path.dirname(KEYSTORE), '.freshly-generated'), new Date().toISOString()); } catch { /* 标记失败不影响打包 */ }
  log(`keystore 已生成：${KEYSTORE}`);
  log('⚠ 注意：这是全新的签名密钥，与线上正式版不是同一身份。');
  log('  用它可以正常打包自用/测试，但签名出的 APK 无法覆盖安装到已装正式版的设备（只能卸载重装）；');
  log('  要发布正式版请用线上那份 Android_kakake-release.jks（并保持 keystore-backup.jks 的离线备份）。');
}

function main() {
  log(`工具链目录：${TOOLS}`);
  if (!fs.existsSync(TOOLS)) {
    log('工具链目录不存在，将完整安装');
  }
  mkdirp(TOOLS); mkdirp(CACHE);

  // 先处理截断的下载缓存（否则安装器会误以为已缓存而跳过）
  purgeTruncatedZips();

  const before = {
    JDK: jdkOk(),
    'Android SDK': sdkOk(),
    'libnode.so': libnodeOk(),
    Gradle: gradleOk(),
    keystore: keystoreOk(),
  };
  // 只打一次逐项状态；修补完只在结尾给一句结论，避免同一份清单刷两遍
  for (const [name, ok] of Object.entries(before)) {
    log(`  ${ok ? '正常' : '需要修补'}  ${name}`);
  }
  const missingBefore = Object.entries(before).filter(([, ok]) => !ok).map(([name]) => name);
  if (missingBefore.length === 0) {
    log('工具链全部校验通过（5/5），可以打包');
    return;
  }
  log(`需要修补的项目：${missingBefore.join('、')}`);

  // 1) JDK / SDK / libnode 由同一个安装器负责，它是幂等的（已装好的会跳过）
  if (!before.JDK || !before['Android SDK'] || !before['libnode.so']) {
    // java.exe 在但跑不起来 → 删掉让安装器重装
    if (!before.JDK && fs.existsSync(JDK_DIR)) {
      log('JDK 残缺，移除后重装');
      fs.rmSync(JDK_DIR, { recursive: true, force: true });
    }
    runScript('android-tools-setup.mjs', '安装/修补 JDK、Android SDK、libnode.so …');
  }

  // 2) Gradle：gradle.bat 在但 lib 缺失 → 删掉安装目录让初始化脚本重铺
  if (!gradleOk()) {
    if (fs.existsSync(GRADLE_DIR)) fs.rmSync(GRADLE_DIR, { recursive: true, force: true });
    runScript('android-gradle-init.mjs', '安装/修补 Gradle 8.14.3 …');
  }

  // 3) keystore：Java 就位后用 keytool 生成（补上旧流程缺失的自动生成能力）
  if (!keystoreOk()) generateKeystore();

  // 全部重新核实，仍有问题则拒绝打包
  const after = {
    JDK: jdkOk(),
    'Android SDK': sdkOk(),
    'libnode.so': libnodeOk(),
    Gradle: gradleOk(),
    keystore: keystoreOk(),
  };
  const broken = Object.entries(after).filter(([, ok]) => !ok).map(([name]) => name);
  if (broken.length) fail(`修补后仍不完整：${broken.join('、')}`);

  log('工具链已修补并全部校验通过，可以打包');
}

try {
  main();
} catch (e) {
  console.error(`[工具链校验] 失败：${e && e.message ? e.message : String(e)}`);
  process.exitCode = 1;
}
