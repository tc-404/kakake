import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 向上查找含 name=kakake 的 package.json（兼容 src/ 与 packages/server/ 打包入口） */
function resolveProjectRoot(startDir: string): string {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    const pkgPath = path.join(cur, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { name?: string };
        if (pkg.name === 'kakake') return cur;
      } catch { /* keep walking */ }
    }
    if (fs.existsSync(path.join(cur, 'scripts', 'bootstrap.mjs'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, '..');
}

/**
 * 项目根目录（kakake/）——代码/产物根目录，不等于运行时数据根目录。
 * 单文件 EXE 的临时解包目录里没有可向上探测的源码标记，改由桌面壳通过
 * KAKAKE_APP_ROOT 显式传入资源目录；源码版 / 便携版继续走原来的向上探测。
 */
export const ROOT_DIR = (() => {
  const raw = (process.env.KAKAKE_APP_ROOT || '').trim();
  return raw ? path.resolve(raw) : resolveProjectRoot(__dirname);
})();

/**
 * 运行时数据根目录。
 * 源码版 / 便携版默认与代码根目录相同；桌面 EXE 版由启动器把
 * KAKAKE_DATA_ROOT 设为「exe 被启动时所在的目录」，于是 data / plugins / log
 * 等全部落在用户启动 exe 的地方，而不是程序安装目录。
 */
export const DATA_ROOT = (() => {
  const raw = (process.env.KAKAKE_DATA_ROOT || '').trim();
  if (!raw) return ROOT_DIR;
  return path.resolve(raw);
})();

/** 源码目录 */
export const SRC_DIR = path.join(ROOT_DIR, 'src');

/** 数据目录 - 所有持久化读写 */
export const DATA_DIR = path.join(DATA_ROOT, 'data');

/** 插件安装目录（kakake-* / GF-* / WX-* 统一存放，按文件夹名前缀区分） */
export const PLUGINS_DIR = path.join(DATA_ROOT, 'plugins');

/**
 * 按账号隔离的插件运行副本目录：plugins_two/<QQ或AppID>/<pluginId>
 * （旧 GF_plugins 仅作迁移来源，不再作为安装目录）
 */
export const PLUGINS_TWO_DIR = path.join(DATA_ROOT, 'plugins_two');

/** @deprecated 旧官方插件目录，启动时迁入 plugins/ */
export const GF_PLUGINS_DIR = path.join(DATA_ROOT, 'GF_plugins');

/** 静态资源目录（旧 EJS 资源，保留兼容） */
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

/** Web UI 源码（src/web）；依赖与 Vite 产物在可删除的 packages/web */
export const WEB_APP_DIR = path.join(ROOT_DIR, 'src', 'web');
/** @deprecated 旧 Next 产物路径，保留兼容引用 */
export const WEB_DIST_DIR = path.join(ROOT_DIR, 'packages', 'web', '.next');
export const WEB_SPA_DIST_DIR = path.join(ROOT_DIR, 'packages', 'web', 'dist');
export const WEB_PKG_DIR = path.join(ROOT_DIR, 'packages', 'web');

/** 运行日志目录 */
export const LOG_DIR = path.join(DATA_ROOT, 'log');

export const PATHS = {
  root: ROOT_DIR,
  /** 运行时数据根目录（EXE 版 = exe 启动目录） */
  dataRoot: DATA_ROOT,
  /** 插件兼容用的 config 目录，与数据同根 */
  configRoot: path.join(DATA_ROOT, 'config'),
  src: SRC_DIR,
  data: DATA_DIR,
  plugins: PLUGINS_DIR,
  pluginsTwo: PLUGINS_TWO_DIR,
  /** @deprecated 仅迁移用 */
  gfPluginsLegacy: GF_PLUGINS_DIR,
  /** @deprecated 与 plugins 相同，兼容旧引用 */
  gfPlugins: PLUGINS_DIR,
  public: PUBLIC_DIR,
  webApp: WEB_APP_DIR,
  /** @deprecated Next 产物目录；现改为 webSpaDist */
  webDist: WEB_DIST_DIR,
  /** Vite SPA 构建产物 */
  webSpaDist: path.join(ROOT_DIR, 'packages', 'web', 'dist'),
  webPkg: WEB_PKG_DIR,
  log: LOG_DIR,
  /** 图文 / 插件开发等教程原文 */
  tutorials: path.join(ROOT_DIR, '使用教程'),
  config: path.join(DATA_DIR, 'config.json'),
  pluginsStatus: path.join(DATA_DIR, 'plugins.json'),
  gfPluginsStatus: path.join(DATA_DIR, 'gf-plugins.json'),
  wxPluginsStatus: path.join(DATA_DIR, 'wx-plugins.json'),
  ssPluginsStatus: path.join(DATA_DIR, 'ss-plugins.json'),
  /** Telegram Bot 插件（TG-plugin-*）启停总开关 */
  tgPluginsStatus: path.join(DATA_DIR, 'tg-plugins.json'),
  /** 双生插件（sssx-plugin-*，OneBot + QQ 官方双协议）启停总开关 */
  sssxPluginsStatus: path.join(DATA_DIR, 'sssx-plugins.json'),
  /** 扩展插件（kz-plugin-*，不绑连接）启停总开关 */
  kzPluginsStatus: path.join(DATA_DIR, 'kz-plugins.json'),
  connectionPlugins: path.join(DATA_DIR, 'connection-plugins.json'),
  connections: path.join(DATA_DIR, 'connections.json'),
  /** 连接头像 base64 缓存（统一 JSON，非图片文件） */
  connectionAvatars: path.join(DATA_DIR, 'connection-avatars.json'),
  /** 后台登录密钥（强制鉴权） */
  authKey: path.join(DATA_DIR, 'auth-key.json'),
  /**
   * 登录防护的持久化部分：曾成功登录过的「可信来源」。
   * 只存 IP / 网段与时间戳，不存任何密钥；用于全局冷却时放行本人，
   * 避免「攻击者狂打 → 把管理员自己也锁在门外」。
   */
  loginGuard: path.join(DATA_DIR, 'login-guard.json'),
  /** 控制台外观参数（动效速度 / 透明度 / 模糊度） */
  appearance: path.join(DATA_DIR, 'appearance.json'),
  /** 侧边栏导航自定义：显示顺序 + 隐藏项（存 data/ 而非浏览器，换设备/清缓存不丢） */
  navLayout: path.join(DATA_DIR, 'nav-layout.json'),
  /** 控制台语言（实例级：谁改了，所有在线登录者一起变） */
  language: path.join(DATA_DIR, 'language.json'),
  testFeature: path.join(DATA_DIR, 'test-feature.json'),
  /** 自定义背景图存放目录（竖屏 / 横屏各一张） */
  appearanceDir: path.join(DATA_DIR, 'appearance'),
  /** 远程公告更新状态（版本对比 / 待弹提示，非门禁） */
  announcementUpdate: path.join(DATA_DIR, 'announcement-update.json'),
  /** 自定义镜像源（实例级持久化，只存用户新增的项，内置镜像不受影响） */
  customMirrors: path.join(DATA_DIR, 'custom-mirrors.json'),
  /** 在线更新：下载好的新版本包暂存目录（应用后清空；不可放业务数据） */
  updateStaging: path.join(DATA_DIR, 'update-staging'),
  /** 在线更新：待应用清单（apply-update.mjs 在两次进程之间读取） */
  updatePending: path.join(DATA_DIR, 'update-pending.json'),
  /**
   * 在线更新：源码包无官方签名、已下载完成但等待用户确认「自担风险」的包清单。
   * 它把 tag / 镜像选择持久化，使用户点确认时可直接复用 update-staging 里已下载的包，
   * 不必把同一个 tarball 再下载一遍。
   */
  updateUnsignedPending: path.join(DATA_DIR, 'update-unsigned-pending.json'),
  /** 资源商店来源开关（kakake / github）持久化 */
  pluginStoreState: path.join(DATA_DIR, 'plugin-store.json'),
  /** GitHub API Token（可选；仅直连官方域名时附带，用于提升匿名限流额度） */
  githubAuth: path.join(DATA_DIR, 'github-auth.json'),
  /** 开放平台登录态（QQ 互联 AppID/AppKey 配置 + 登录用户信息） */
  openPlatform: path.join(DATA_DIR, 'open-platform.json'),
  /** QQ 官方机器人日活统计（按 AppID 聚合，openid 去重） */
  dau: path.join(DATA_DIR, 'dau.json'),
  /** 资源商店列表本地缓存（跨重启秒开 + 后台刷新兜底） */
  pluginStoreCache: path.join(DATA_DIR, 'plugin-store-cache.json'),
  /** QQ 官方群 / 用户 openid → 可读名字缓存（避免日志里摆 32 位 ID） */
  entityNames: path.join(DATA_DIR, 'entity-names.json'),
  /** 临时数据目录：仅做「下载远程包 → 取版本号 → 即删」等一次性用途 */
  tmp: path.join(DATA_DIR, 'tmp'),
  /** 技能包持久化目录：每个已安装技能一个子目录（含 SKILL.md 等），data/skills/<name>/ */
  skills: path.join(DATA_DIR, 'skills'),
  /** 渲染工具：三浏览器各自的模式 / 端口 / 空闲参数配置（data/browsers.json） */
  browsers: path.join(DATA_DIR, 'browsers.json'),
  /** 渲染工具：kakake 安装的浏览器根目录（与 sharp 同在 data/runtime-deps 下） */
  browsersDir: path.join(DATA_DIR, 'runtime-deps', 'browsers'),
} as const;
