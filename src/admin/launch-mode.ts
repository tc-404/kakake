import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../paths.js';

/**
 * 启动方式 / 版本形态识别：只有外层启动器设置 KAKAKE_MANAGED_RELAUNCH=1 才支持网页重启；
 * 其余方式只暂存更新并提示手动重启。source 走源码 tarball，portable 走平台 zip。
 * desktop 是单文件 exe：本体就是用户双击的那个文件，在线下载的源码包/zip 无法应用到它，
 * 唯一更新途径是 GitHub Release 手动下载新 exe 覆盖同目录旧文件。
 * docker 是容器镜像：镜像内既没有 bootstrap 也没有便携 runtime，按目录特征会被误判成 source，
 * 必须先按镜像注入的 KAKAKE_DOCKER=1 识别；代码在镜像层里，网页在线更新会把容器内的
 * /app 与镜像内容弄错位、重建容器又全部回滚，所以 docker 一律禁掉应用内更新，
 * 升级方式是拉取新镜像并重建容器（entrypoint 也不再做 86 重启循环）。
 */

/** 约定的「请应用暂存更新并重启」退出码；外层启动器只认这一个码做重启循环 */
export const RELAUNCH_EXIT_CODE = 86;

export type Edition = 'source' | 'portable' | 'desktop' | 'docker';

/** 当前是否运行在单文件 exe 的桌面壳里（由 desktop/main.cjs 设置） */
export function isDesktopExe(): boolean {
  return process.env.KAKAKE_DESKTOP_EXE === '1';
}

/** 当前是否运行在官方 Docker 镜像里（由 Dockerfile ENV 与 entrypoint 设置） */
export function isDockerRuntime(): boolean {
  return process.env.KAKAKE_DOCKER === '1';
}

/** 当前启动器是否支持网页触发的自动重启（桌面壳也实现了受管重启循环） */
export function isManagedRelaunch(): boolean {
  return process.env.KAKAKE_MANAGED_RELAUNCH === '1';
}

function fileExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/** 版本形态判定（与 mk 脚本 kakake_is_portable / kakake_is_source 对齐） */
export function detectEdition(): Edition {
  // 单文件 exe 的负载在 asar 内，没有 bootstrap / runtime，按目录特征会被判成 source；
  // 必须先按桌面壳注入的标志识别，否则会错误开放在线安装。
  if (isDesktopExe()) return 'desktop';
  // Docker 镜像里只有 packages/server + packages/web/dist，同样没有 bootstrap / runtime；
  // 也必须先按镜像注入的标志识别，不能落到 source。
  if (isDockerRuntime()) return 'docker';
  const root = PATHS.root;
  const hasBootstrap = fileExists(path.join(root, 'scripts', 'bootstrap.mjs'));
  const hasPackageJson = fileExists(path.join(root, 'package.json'));
  const hasRuntimeWin = fileExists(path.join(root, 'runtime', 'node.exe'));
  const hasRuntimeNix = fileExists(path.join(root, 'runtime', 'bin', 'node'));
  const hasServerBundle = fileExists(path.join(root, 'packages', 'server', 'main.mjs'));
  // 便携版：有内置 runtime 与打包产物，且没有开发用 bootstrap
  if (!hasBootstrap && hasServerBundle && (hasRuntimeWin || hasRuntimeNix)) {
    return 'portable';
  }
  // 其余含 package.json + bootstrap 的按源码版处理（默认也回落到 source）
  void hasPackageJson;
  return 'source';
}

/** 便携包 / 源码包对应的平台标识（用于选择 Release 资产） */
export function isAndroidRuntime(): boolean {
  return process.platform === 'android';
}

export function currentPlatformToken(): 'win' | 'linux' | 'other' {
  if (process.platform === 'win32') return 'win';
  if (process.platform === 'linux' || process.platform === 'android') return 'linux';
  return 'other';
}

export type LaunchModeInfo = {
  /** 是否可网页触发自动重启 */
  canRestart: boolean;
  edition: Edition;
  platform: 'win' | 'linux' | 'other';
  /** 当前环境是否允许在线下载并安装更新（单文件 exe / Docker 版恒为 false） */
  onlineUpdateSupported: boolean;
  /** 面向用户的说明（不可重启 / 平台不支持 / 单文件 exe / Docker 版时给出提示） */
  note: string;
};

export function getLaunchModeInfo(): LaunchModeInfo {
  const edition = detectEdition();
  const platform = currentPlatformToken();
  const canRestart = isManagedRelaunch();
  // 便携版依赖 Release 里的 win/linux 包；macOS 等无包，无法在线安装便携更新。
  // 单文件 exe 没有可替换的目录结构：在线下载源码包/zip 是无效操作，直接禁掉。
  // Docker 版代码在镜像层，应用内替换 /app 会在重建容器时回滚，也必须禁掉。
  const onlineUpdateSupported =
    edition !== 'desktop'
    && edition !== 'docker'
    && (edition === 'source' || platform !== 'other');
  let note = '';
  if (edition === 'desktop') {
    note = '单文件 exe 不支持在线更新。请到 GitHub 发布页下载最新版 exe，放到当前目录覆盖旧文件后重新启动；data / plugins / plugins_two / log / config 等数据会原样保留。';
  } else if (edition === 'docker') {
    note = 'Docker 版不支持应用内在线更新。请在宿主机拉取新镜像（docker pull ghcr.io/tc-404/kakake:latest）后重建容器，或使用 mk 菜单 [2] 重新选择「Docker 版」；data / plugins / plugins_two / config / log 挂在卷上会原样保留。';
  } else if (!canRestart) {
    note = '当前启动方式不支持自动重启：可下载并暂存新版本，但需你自己手动重启进程后生效。';
  } else if (!onlineUpdateSupported) {
    note = '当前平台缺少对应的便携发行包，暂不支持在线更新，请手动下载安装。';
  }
  return { canRestart, edition, platform, onlineUpdateSupported, note };
}
