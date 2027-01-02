import 'reflect-metadata';
import path from 'node:path';
import fs from 'node:fs';
import dns from 'node:dns';
import process from 'node:process';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module.js';
import { rootLogger } from './core/logger.js';
import { setLogMinLevel, setLogToFileEnabled } from './core/log-store.js';
import { setLogAccountResolver, setLogLayoutResolver } from './core/log-layout.js';
import { resolveLogAccountFromPrefix, resolveLogLayoutForAccount } from './core/log-account-resolver.js';
import {
  bold,
  brightCyan,
  brightGreen,
  brightYellow,
  dim,
  displayWidth,
  padDisplay,
  rule,
  underline,
} from './core/console-style.js';
import { flushDau } from './core/dau.js';
import { closeLogStream } from './core/log-file-writer.js';
import {
  describeNicKind,
  detectCloudPublicIpv4,
  isWildcardHost,
  listLanIpv4Detailed,
  resolvePublicHostSync,
} from './core/public-address.js';
import {
  IS_ANDROID,
  IS_TERMUX,
  TERMUX_PREFIX,
  describeRuntime,
  isPrivilegedPort,
  isSharedStoragePath,
} from './core/runtime-env.js';
import { configService } from './core/config.service.js';
import { trustedProxyRangesFromEnv } from './core/net-address.js';
import { normalizeListenHost, normalizeListenPort } from './core/listen-address.js';
import { DEFAULT_CONFIG } from './core/types.js';
import { initDataDirs } from './core/init-data.js';
import { ConnectionManager } from './connection/connection.manager.js';
import { PluginManager } from './plugin/plugin.manager.js';
import { GfPluginManager } from './plugin/gf-plugin.manager.js';
import { WxPluginManager } from './plugin/wx-plugin.manager.js';
import { SsPluginManager } from './plugin/ss-plugin.manager.js';
import { SssxPluginManager } from './plugin/sssx-plugin.manager.js';
import { KzPluginManager } from './plugin/kz-plugin.manager.js';
import { TgPluginManager } from './plugin/tg-plugin.manager.js';
import { PluginConfigService } from './plugin/plugin-config.service.js';
import { PluginImporter } from './plugin/plugin.importer.js';
import { createPluginHttpMiddleware } from './plugin/plugin-http.handler.js';
import { createOnebotHttpClientWebhookMiddleware } from './connection/onebot-http.client.js';
import { createQqOfficialHttpsWebhookMiddleware } from './connection/qq-official-https.server.js';
import { createTelegramWebhookMiddleware } from './connection/telegram-webhook.server.js';
import { kakakeApp } from './kakake-app.js';
import { PATHS } from './paths.js';
import { createApiCompression } from './core/http-compression.js';
import { authMiddleware, banGate, clearAllSessions, isRequestAuthed, createLoginTicket, isBehindTls } from './admin/auth.middleware.js';
import { onGlobalLock } from './admin/login-throttle.js';
import { startLockdownBanner } from './admin/lockdown-banner.js';
import { inboundGuardEnabled } from './admin/inbound-guard.js';
import { ensureAuthKey } from './admin/auth-key.js';
// logger ↔ atomic-file 有循环依赖，admin-api.shared 必须排在 auth-key 之后加载
import { unloadPluginBeforeInstall } from './admin/admin-api.shared.js';
import { attachPublicWs } from './admin/public-ws.js';
import { trafficGuard, jsonBodyReader } from './admin/traffic-guard.js';
import { testFeatureAssets, testFeaturePage } from './admin/test-feature.middleware.js';
import { getFrameworkVersion } from './admin/agreement.service.js';
import { NODE_SAFE_BASELINE, printNodeSecurityNotice } from './core/node-version-guard.js';
import { setFrameworkActionHandler } from './proxy/runtime/facade.js';
import { registerRestartCleanup, requestRestart } from './admin/restart.service.js';
import { runMaintenance } from './admin/maintenance.service.js';
import { runGracefulCleanup } from './admin/graceful-cleanup.js';
import { browserService } from './admin/browser.service.js';
import type { BrowserId } from './tools/browser-defs.js';
import { syncPuppeteerBridge } from './tools/puppeteer-bridge.js';
import { startProcessTreeMonitor } from './core/process-tree.js';

function isFrameworkPassthroughPath(p: string): boolean {
  return (
    p.startsWith('/api')
    || /^\/plugin(?:\/|$)/.test(p)
    || p.startsWith('/onebot/')
    || p.startsWith('/gfbot/')
    || p.startsWith('/gf_bot/')
    || p.startsWith('/tgbot/')
  );
}

/**
 * 预压缩静态服务：vite 构建时已为文本资源生成 .br/.gz 旁文件（见 vite.config.ts 的内联插件），
 * 浏览器 Accept-Encoding 支持时直接发变体——省去每请求现场压缩的 CPU 开销，传输体积也小得多。
 */
function precompressedStatic(rootDir: string) {
  const rootAbs = path.resolve(rootDir);
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { next(); return; }
    const rawPath = (req.path || '/').split('?')[0] ?? '/';
    if (/\.(?:br|gz)$/i.test(rawPath)) {
      // 变体只随协商压缩下发，直连一律 404（express.static 在后面会原样发出这些文件）
      res.status(404).type('text').send('Not Found');
      return;
    }
    const accept = String(req.headers['accept-encoding'] || '');
    const variants: [string, string][] = [];
    if (accept.includes('br')) variants.push(['br', '.br']);
    if (accept.includes('gzip')) variants.push(['gzip', '.gz']);
    if (variants.length === 0) { next(); return; }

    let filePath: string;
    try {
      filePath = path.resolve(rootAbs, decodeURIComponent(rawPath));
    } catch {
      next();
      return;
    }
    // 防目录穿越：必须仍落在 dist 内
    if (filePath !== rootAbs && !filePath.startsWith(rootAbs + path.sep)) { next(); return; }

    for (const [encoding, ext] of variants) {
      const variant = filePath + ext;
      try {
        if (!fs.existsSync(variant)) continue;
      } catch {
        continue;
      }
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Vary', 'Accept-Encoding');
      res.sendFile(variant, (err) => {
        if (err && !res.headersSent) next();
      });
      return;
    }
    next();
  };
}

function mountSpa(expressApp: express.Application): void {
  if (process.env.KAKAKE_NO_WEB === '1') {
    rootLogger.info('已设置 KAKAKE_NO_WEB=1：本次启动不提供网页控制台（只运行机器人与接口）');
    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      if (isFrameworkPassthroughPath(req.path || '')) {
        next();
        return;
      }
      res.status(503).type('text').send('Web UI disabled (KAKAKE_NO_WEB=1)');
    });
    return;
  }

  const dist = PATHS.webSpaDist;
  const indexHtml = path.join(dist, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    rootLogger.warn('网页控制台界面还没构建：请先执行 npm run build:web 后重启（未构建期间只能通过接口使用）');
    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      if (isFrameworkPassthroughPath(req.path || '')) {
        next();
        return;
      }
      res.status(503).type('html').send(
        '<h1>Web UI 未构建</h1><p>请运行: <code>npm install && npm run build:web</code></p>',
      );
    });
    return;
  }

  rootLogger.debug(`Web SPA: ${dist}`);
  expressApp.use(precompressedStatic(dist));
  expressApp.use(express.static(dist, {
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        // 带 hash 的构建产物：内容永不变化，可永久缓存
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        // 入口 html 等：每次协商，保证发版后浏览器立即拿到新入口
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));
  expressApp.use((req: Request, res: Response, next: NextFunction) => {
    if (isFrameworkPassthroughPath(req.path || '')) {
      next();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    // 必须带回调：不带回调时 sendFile 失败会落到 Express 默认错误页（生产模式只有一行
    // "Not Found"、开发模式是 ENOENT 堆栈），WebView 里就是全白屏一行字。
    res.sendFile(indexHtml, (err) => {
      if (!err || res.headersSent) return;
      rootLogger.error(`[web] 读取控制台入口页失败：${err.message}`);
      res.status(503).type('html').send(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<body style="font-family:system-ui,sans-serif;padding:32px;color:#222">'
        + '<h3>控制台页面文件缺失</h3>'
        + '<p>请完全退出应用后重新打开；仍无法恢复，请覆盖安装新版本或重新安装。</p></body>',
      );
    });
  });
}

/**
 * 可选的 DNS 结果顺序覆盖。
 * 云服务器上偶发的 `fetch failed`（连接阶段超时）常见于：同时存在 IPv4 与不通的 IPv6，
 * 或 DNS 返回的首个地址在本机网络不可达。Node 默认按 DNS 返回顺序（verbatim）尝试，
 * 设 KAKAKE_DNS_RESULT_ORDER=ipv4first 可强制优先 IPv4，用于快速验证是否属于该情况。
 */
function applyDnsResultOrder(): void {
  const raw = (process.env.KAKAKE_DNS_RESULT_ORDER ?? '').trim();
  if (!raw) return;
  const allowed = ['ipv4first', 'ipv6first', 'verbatim'];
  if (!allowed.includes(raw)) {
    rootLogger.warn(`KAKAKE_DNS_RESULT_ORDER=${raw} 无效，可选：${allowed.join(' / ')}`);
    return;
  }
  try {
    dns.setDefaultResultOrder(raw as 'ipv4first' | 'ipv6first' | 'verbatim');
    rootLogger.info(`DNS 解析顺序已设为 ${raw}`);
  } catch (err: unknown) {
    rootLogger.warn(`设置 DNS 解析顺序失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Termux（安卓手机）专属的启动前自检。
 * 这些问题在手机上非常常见，报错信息又很难看懂，所以提前用中文讲清楚。
 */
function checkTermuxEnvironment(port: number): void {
  if (!IS_TERMUX) return;

  rootLogger.info(`Termux 环境已识别${TERMUX_PREFIX ? ` · PREFIX=${TERMUX_PREFIX}` : ''}`);

  if (isSharedStoragePath(PATHS.root)) {
    rootLogger.warn(`项目位于安卓共享存储: ${PATHS.root}`);
    rootLogger.warn('共享存储没有可执行位、不支持符号链接，npm 安装与前端构建会失败');
    rootLogger.warn('请把项目移到 Termux 家目录，例如: mv 当前目录 ~/kakake && cd ~/kakake');
  }

  if (isPrivilegedPort(port)) {
    rootLogger.warn(`后台端口 ${port} 小于 1024，安卓非 root 无法监听，建议改成 8787 之类的高位端口`);
  }

  rootLogger.info('建议先执行 termux-wake-lock，否则息屏后安卓可能杀掉后台进程');
}

/**
 * 完整快捷登录链接（含明文密钥）只打印到屏幕，不进日志文件；
 * rootLogger 写打码版，避免 log/*.log 留存可直接登录的明文密钥。
 *
 * 密钥会按 URL 规则编码后拼进 query（服务端解析时会自动还原）。
 * 新生成的初始密钥只含 URL 安全字符，链接原样呈现；用户自定义密钥
 * 若含特殊字符，输出会在链接后附一句转义说明，避免误以为链接失效。
 */
/**
 * 屏幕专用行：label 按显示宽度对齐，value 高亮。
 * 只写 stdout —— 带明文密钥的内容绝不能进日志文件（后台「日志」页也读得到）。
 */
interface ScreenRow {
  label: string;
  value: string;
  paint?: (s: string) => string;
}

/**
 * 收成一块对齐的横幅再一次性输出。
 * 分开 println 会被启动过程中的插件日志插断，用户翻屏时找不到地址。
 */
function printScreenBanner(title: string, rows: ScreenRow[]): void {
  const line = dim(rule());
  // 按最长标签定宽：写死宽度的话「登录密钥（自定义）」这类长标签会顶到值上
  const width = rows.reduce((w, r) => Math.max(w, displayWidth(r.label)), 0) + 2;
  process.stdout.write(`\n${line}\n`);
  process.stdout.write(`  ${bold(brightGreen(title))}\n`);
  for (const r of rows) {
    const paint = r.paint ?? brightCyan;
    process.stdout.write(`  ${dim(padDisplay(r.label, width))}${paint(r.value)}\n`);
  }
  process.stdout.write(`${line}\n\n`);
}

/** 快捷登录横幅：一次性票据版（?ticket=），短时有效、用一次即焚 */
function printTicketLogin(
  label: string,
  host: string,
  port: number,
  ticket: string,
  rows?: ScreenRow[],
): void {
  const url = `http://${host}:${port}/?ticket=${ticket}`;
  const row: ScreenRow = {
    label,
    value: url,
    paint: (s) => underline(brightGreen(s)),
  };
  if (rows) rows.push(row);
  else printScreenBanner('快捷登录', [row]);
  rootLogger.info(`${label}: ${url.replace(/([?&]ticket=)[^&]+/, '$1***')}`);
}

/** 渲染工具浏览器接口：framework 动作分发（kakake_api 与外放 API 共用入口） */
async function handleBrowserAction(
  name: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; data?: unknown; message?: string }> {
  const rawId = String(params?.browserId ?? 'chrome');
  const id = (rawId === 'chrome' || rawId === 'edge' || rawId === 'chromium') ? rawId as BrowserId : 'chrome';
  const pluginId = String(params?.pluginId ?? '');
  switch (name) {
    case 'browser_start': {
      const r = await browserService.start(id, pluginId || 'manual');
      return { ok: r.ok, data: r.ok ? { cdpUrl: r.cdpUrl, pid: r.pid, mode: r.mode } : undefined, message: r.ok ? '' : r.message };
    }
    case 'browser_acquire': {
      const r = await browserService.acquire(id, pluginId);
      return { ok: r.ok, data: r.ok ? { cdpUrl: r.cdpUrl, pid: r.pid, mode: r.mode } : undefined, message: r.ok ? '' : r.message };
    }
    case 'browser_release': {
      const closed = browserService.release(id, pluginId);
      return { ok: true, data: { closed } };
    }
    case 'browser_stop': {
      const ok = browserService.stop(id);
      return { ok: true, data: { stopped: ok } };
    }
    case 'browser_restart': {
      const r = await browserService.restart(id);
      return { ok: r.ok, data: r.ok ? { cdpUrl: r.cdpUrl, pid: r.pid } : undefined, message: r.ok ? '' : r.message };
    }
    case 'browser_touch': {
      browserService.markActive(id);
      return { ok: true, data: { touched: true } };
    }
    case 'browser_status': {
      return { ok: true, data: browserService.getAllStatus() };
    }
    default:
      return { ok: false, message: `未知的浏览器动作 ${name}` };
  }
}

async function bootstrap() {
  setLogAccountResolver(resolveLogAccountFromPrefix);
  setLogLayoutResolver(resolveLogLayoutForAccount);
  initDataDirs();

  // 框架本地动作接线：restart_kakake + 渲染工具浏览器接口（kakake_api / 外放 API 可调）
  setFrameworkActionHandler(async (name: string, params: Record<string, unknown>) => {
    if (name === 'browser_start' || name === 'browser_acquire' || name === 'browser_stop'
      || name === 'browser_restart' || name === 'browser_status'
      || name === 'browser_touch' || name === 'browser_release') {
      return handleBrowserAction(name, params);
    }
    if (name === 'restart_kakake') {
      // 默认：重启咔咔珂进程（受管启动器才会真正执行）
      const r = requestRestart();
      return { ok: r.ok, data: r, message: r.message };
    }
    // 新增 framework: true 条目必须在这里显式接线。绝不设「兜底执行某个动作」的
    // default 分支——以前把未知名字一律当重启，将来漏接线的查询接口会直接重启进程。
    return { ok: false, message: `未知的框架本地动作 ${name}，请检查 main.ts 的接线` };
  });

  // 常驻模式的浏览器跟随宿主启动拉起
  try { browserService.initOnBoot(); } catch (e) { rootLogger.warn('[渲染工具] 启动自检失败:', e); }
  // 刷新 Puppeteer 插件桥接：让已装浏览器（含旧版本装的）在系统重启后仍能被插件检测到
  try { syncPuppeteerBridge(); } catch (e) { rootLogger.warn('[渲染工具] Puppeteer 桥接自检失败:', e); }
  // 后台定时刷新进程树内存：HTTP 接口只读缓存，避免同步系统命令阻塞事件循环
  try { startProcessTreeMonitor(); } catch (e) { rootLogger.warn('[进程树] 监控启动失败:', e); }

  const legacyToken = configService.getConfig().token?.trim();
  // Docker/容器部署可通过环境变量指定首次启动的初始登录密码：
  // 只在 data/auth-key.json 不存在（新建凭据）时生效，已有数据卷/已有密码文件时完全忽略。
  const initialPasswordFromEnv = (process.env.KAKAKE_INITIAL_PASSWORD || '').trim();
  let auth: ReturnType<typeof ensureAuthKey>;
  try {
    auth = ensureAuthKey(legacyToken || initialPasswordFromEnv || undefined);
  } catch (err) {
    // 坏文件不再被静默重建成随机初始密钥（那会把用户密码永久废掉）。
    // 启动即失败、并明确告诉用户该怎么办。
    rootLogger.error(
      `登录凭据文件无法使用：${PATHS.authKey}\n`
      + `原因：${err instanceof Error ? err.message : String(err)}\n`
      + '处理：如果是被误改/截断，请恢复备份；确认要重置密码时再删除该文件后重启（会生成新的初始密钥）。',
    );
    throw err;
  }
  if (initialPasswordFromEnv && !auth.created) {
    rootLogger.info('已设置 KAKAKE_INITIAL_PASSWORD，但检测到已有登录密码，本次不使用该初始密码（继续沿用原密码）');
  } else if (initialPasswordFromEnv && !legacyToken && auth.created) {
    rootLogger.info('首次启动的初始登录密码已按 KAKAKE_INITIAL_PASSWORD 设置（首次登录后仍需修改为自己的密码）');
  }
  // 明文只在「本次新建」的这一瞬间存在于内存。交接文件必须立刻写，
  // 不能等到打印横幅时再写：中间要初始化插件，任何一步抛错都会让
  // auth-key.json 已经落盘、明文却再也拿不回来（只能重置密码）。
  const initKeyHandoffFile = (process.env.KAKAKE_INIT_KEY_FILE || '').trim();
  let initKeyHandedOff = false;
  if (auth.created && initKeyHandoffFile) {
    try {
      fs.writeFileSync(initKeyHandoffFile, auth.key, { mode: 0o600 });
      initKeyHandedOff = true;
    } catch {
      initKeyHandedOff = false;
    }
  }
  clearAllSessions();
  onGlobalLock(clearAllSessions);
  onGlobalLock(() => {
    if (!inboundGuardEnabled()) return;
    kakakeApp.connectionManager?.dropTokenlessInbound();
  });

  const config = configService.getConfig();
  startLockdownBanner(() => configService.getConfig().port);
  rootLogger.setLevel(config.logLevel);
  // 落盘/内存/SSE 的最小级别与控制台级别保持一致（仅启动时设置一次）
  setLogMinLevel(config.logLevel);
  // 「日志写进文件」开关：启动时注入，运行中由设置保存接口实时同步
  setLogToFileEnabled(config.logToFile !== false);
  applyDnsResultOrder();

  // 旧版本可能落盘过非法 host/port：启动时兜底成安全值（只改内存，不回写磁盘）
  {
    const safeHost = normalizeListenHost(config.host, '0.0.0.0');
    const safePort = normalizeListenPort(config.port, DEFAULT_CONFIG.port);
    if (safeHost !== config.host) {
      rootLogger.error(`监听地址 ${JSON.stringify(config.host)} 不合法，本次启动改用 ${safeHost}；请在设置页重新填写并保存`);
      config.host = safeHost;
    }
    if (safePort !== config.port) {
      rootLogger.error(`后台端口 ${config.port} 不合法，本次启动改用 ${safePort}；请在设置页重新填写并保存`);
      config.port = safePort;
    }
  }

  // Android 版：App 侧（节点运行时、WebView、通知）全部写死连 127.0.0.1:8787。
  // data/config.json 在公共目录，一旦被设置页改过端口（或旧版本把它存成 0.0.0.0/别的端口），
  // 服务端改听别的地址 → App 永远连不上 8787；大退/清缓存/卸载重装/版本升级都不会清公共目录，
  // 表现为"彻底进不去"。这里在 Android 上强制钉死回环 127.0.0.1:8787（只改内存、不写盘），
  // 顺带避免把本机控制台暴露到局域网。
  if (IS_ANDROID) {
    if (config.host !== '127.0.0.1' || config.port !== 8787) {
      rootLogger.warn(`Android 版固定监听 127.0.0.1:8787（忽略已保存的 ${config.host}:${config.port}）`);
    }
    config.host = '127.0.0.1';
    config.port = 8787;
  }

  process.stdout.write(`${dim(rule())}\n`);
  process.stdout.write(`  ${bold(brightCyan('咔咔珂 Kakake'))}  ${dim(`v${getFrameworkVersion()}`)}\n`);
  process.stdout.write(`${dim(rule())}\n`);
  rootLogger.info(`咔咔珂 Kakake v${getFrameworkVersion()} 启动中...`);
  rootLogger.info(`运行环境: ${describeRuntime()}`);
  checkTermuxEnvironment(config.port);
  if (auth.created) {
    rootLogger.info('首次启动：已生成登录密码凭据文件（保存在数据目录，请勿删除，删除后需要重新设置登录密码）');
  }

  const connectionManager = new ConnectionManager(rootLogger.child('[连接] '));
  const pluginManager = new PluginManager(
    rootLogger.child('[插件] '),
    connectionManager,
    config.host,
    config.port,
    true,
  );
  const gfPluginManager = new GfPluginManager(
    rootLogger.child('[GF插件] '),
    connectionManager,
    config.host,
    config.port,
    true,
  );
  const wxPluginManager = new WxPluginManager(
    rootLogger.child('[微信插件] '),
    connectionManager,
    config.host,
    config.port,
    true,
  );
  const ssPluginManager = new SsPluginManager(
    rootLogger.child('[其他插件] '),
    connectionManager,
    config.host,
    config.port,
    true,
  );
  const sssxPluginManager = new SssxPluginManager(
    rootLogger.child('[双生插件] '),
    connectionManager,
    config.host,
    config.port,
    true,
  );
  const kzPluginManager = new KzPluginManager(
    rootLogger.child('[扩展插件] '),
    config.host,
    config.port,
    true,
  );
  const tgPluginManager = new TgPluginManager(
    rootLogger.child('[Telegram插件] '),
    connectionManager,
    config.host,
    config.port,
    true,
  );

  kakakeApp.connectionManager = connectionManager;
  kakakeApp.pluginManager = pluginManager;
  kakakeApp.gfPluginManager = gfPluginManager;
  kakakeApp.wxPluginManager = wxPluginManager;
  kakakeApp.ssPluginManager = ssPluginManager;
  kakakeApp.sssxPluginManager = sssxPluginManager;
  kakakeApp.kzPluginManager = kzPluginManager;
  kakakeApp.tgPluginManager = tgPluginManager;
  kakakeApp.pluginConfigService = new PluginConfigService(
    pluginManager,
    gfPluginManager,
    wxPluginManager,
    ssPluginManager,
    sssxPluginManager,
    kzPluginManager,
    tgPluginManager,
  );
  kakakeApp.tgPluginConfigService = kakakeApp.pluginConfigService;
  kakakeApp.pluginImporter = new PluginImporter(
    rootLogger.child('[导入] '),
    unloadPluginBeforeInstall,
  );

  const app = await NestFactory.create(AppModule, {
    logger: false,
    bodyParser: false,
  }) as NestExpressApplication;
  const expressApp = app.getHttpAdapter().getInstance() as express.Application;
  kakakeApp.expressApp = expressApp;
  // 不对外暴露 Express 指纹，降低针对性探测价值
  expressApp.disable('x-powered-by');

  // 响应压缩必须在所有路由之前挂：日志接口单次可返回数 MB JSON，公网窄带宽下
  // 不压缩就是几十秒且前端 120s 超时内不报错。SSE / 图片等流式与已压缩格式由
  // shouldCompressResponse 排除，见 src/core/http-compression.ts。
  app.use(createApiCompression());

  app.use(banGate());
  app.use(trafficGuard());
  // 这里只是「按是否已登录选 body 上限」，鉴权本身由 authMiddleware 负责。
  // 必须兜住异常：它跑在 Express 的同步中间件里，抛出去会变成 500，
  // 一次瞬时读盘故障就会被放大成整站 500（详见 auth-key.ts / auth.middleware.ts）。
  app.use(jsonBodyReader((req) => {
    try {
      return isRequestAuthed(req);
    } catch {
      return false;
    }
  }));
  app.use(express.urlencoded({ extended: true }));
  app.use((err: Error & { type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ ok: false, code: -1, message: '请求体过大' });
      return;
    }
    next(err);
  });

  // ===== 基础安全响应头（纵深加固，不影响任何功能）=====
  // 刻意**不下发 script-src**：控制台 index.html 里有插件 ESM 的 import map（内联
  // script），加了 script-src 就必须放开 'unsafe-inline'，反而形同虚设；插件
  // 生态依赖同源直载，这里只加零破坏面的头。
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    // 防 MIME 嗅探：所有响应都有明确 Content-Type，nosniff 零副作用
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // 不把内页 URL 泄露给外链跳转目标
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // 反代 TLS 终结时补 HSTS；纯 HTTP 直连不加（加了会把 http 访问锁死）
    if (isBehindTls(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    // 跨站写请求校验（SameSite=Strict 的第二道保险，覆盖不带 SameSite 的旧客户端）：
    // 带 Origin 的写请求，Origin 必须与 Host / X-Forwarded-Host 之一同源；
    // 不带 Origin 的非浏览器客户端不受影响。webhook/插件/外放通道有自己的鉴权，不在此列。
    const method = (req.method || 'GET').toUpperCase();
    const origin = req.headers.origin;
    const csrfExempt = ['/onebot/', '/gfbot/', '/gf_bot/', '/tgbot/', '/plugin/', '/api/v1/', '/api/public'].some((p) =>
      req.path.startsWith(p),
    );
    if (
      method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
      && typeof origin === 'string' && origin && !csrfExempt
    ) {
      const hostHeader = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim()
        || req.headers.host
        || '';
      let sameSite = false;
      try {
        sameSite = new URL(origin).host === hostHeader;
      } catch { /* 非法 Origin 一律拒绝 */ }
      if (!sameSite || !hostHeader) {
        res.status(403).json({ ok: false, message: '跨站请求被拒绝（Origin 与站点不一致）' });
        return;
      }
    }
    // 禁止被第三方页面 iframe（插件 legacy 页由控制台同源框入，'self' 恰好放行）
    res.setHeader(
      'Content-Security-Policy',
      'frame-ancestors \'self\'',
    );
    // 控制台自身的响应再收紧三项（/plugin/* 是第三方插件 HTML，不套用以免破坏插件）
    if (!req.path.startsWith('/plugin/')) {
      const csp = res.getHeader('Content-Security-Policy') as string;
      res.setHeader('Content-Security-Policy', `${csp}; base-uri 'self'; form-action 'self'; object-src 'none'`);
    }
    next();
  });

  app.use(testFeatureAssets());
  app.use(testFeaturePage());
  app.use(createPluginHttpMiddleware());
  app.use(createOnebotHttpClientWebhookMiddleware());
  app.use(createQqOfficialHttpsWebhookMiddleware());
  app.use(createTelegramWebhookMiddleware());

  app.use(authMiddleware());

  // SPA 必须在 Nest init 之前挂上：否则 /login 等会被 Nest 直接 404，
  // 后续 static / index.html 回退永远走不到。
  mountSpa(expressApp);

  const tmpDir = path.join(PATHS.data, 'tmp');
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  pluginManager.bindEvents();
  gfPluginManager.bindEvents();
  wxPluginManager.bindEvents();
  ssPluginManager.bindEvents();
  sssxPluginManager.bindEvents();
  kzPluginManager.bindEvents();
  tgPluginManager.bindEvents();

  process.on('unhandledRejection', (reason: unknown) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    rootLogger.error('[进程] 未捕获的 Promise 拒绝（框架继续运行）:', msg);
  });

  process.on('uncaughtException', (error: Error) => {
    rootLogger.error('[进程] 未捕获的异常（框架继续运行）:', error);
  });

  // 退出前统一清理：SIGTERM 优雅退出与在线更新重启（exit 86）共用同一份逻辑。
  // 必须在 process.exit 之前 await 完成——exit 事件只跑同步代码，异步的
  // plugin_cleanup（停插件 spawn 的常驻子进程）在 exit 钩子里根本来不及执行。
  const gracefulCleanup = async (): Promise<void> => {
    await runGracefulCleanup({
      browserService,
      connectionManager,
      pluginManagers: [
        pluginManager, gfPluginManager, wxPluginManager, ssPluginManager,
        sssxPluginManager, kzPluginManager, tgPluginManager,
      ],
      flushDau,
      closeLogStream,
    });
  };
  // 在线更新重启路径注入同一份清理，杜绝「网页重启跳过插件清理 → 孤儿进程累积 CPU 翻倍」
  registerRestartCleanup(gracefulCleanup);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLogger.info(`收到 ${signal}，正在优雅退出（最长等待 8 秒）...`);
    // 硬超时兜底：清理卡死也强制退出
    const hardExit = setTimeout(() => process.exit(0), 8000);
    try { hardExit.unref?.(); } catch { /* ignore */ }
    void gracefulCleanup().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  // 同步兜底：任何 process.exit() 路径（含启动失败 / 异常退出）都先关浏览器。
  // SIGKILL / 断电等无法捕获的场景，由浏览器 watchdog 的 stdin EOF 机制回收。
  process.on('exit', () => {
    try { browserService.shutdown(); } catch { /* ignore */ }
  });

  await app.init();
  try {
    await app.listen(config.port, config.host);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'EADDRINUSE') {
      rootLogger.error(`端口 ${config.port} 已被占用：先停掉占用它的进程，或改 data/config.json 里的 port`);
    } else if (code === 'EACCES') {
      rootLogger.error(
        `没有权限监听端口 ${config.port}`
        + (isPrivilegedPort(config.port) ? '：1024 以下端口在安卓和普通用户下都不可用，请改成 8787 之类的高位端口' : ''),
      );
    } else if (code === 'EADDRNOTAVAIL') {
      rootLogger.error(`监听地址 ${config.host} 在本机不存在：改回 0.0.0.0 即可`);
    }
    throw err;
  }

  // 外放 API 的 WebSocket 推送：与主服务共用同一 IP+端口（路径 /api/public/ws）
  attachPublicWs(app.getHttpServer());
  (app.getHttpServer() as import('node:http').Server).maxConnections = 2048;

  // 端口已经监听、Android WebView 可以直接出首页。插件/连接加载放到后台，
  // 不再让一个大插件把整个启动流程卡在白屏后面；前端靠 /api/events 的 status 增量刷新。
  void (async () => {
    const opened = await Promise.allSettled([
      pluginManager.open(),
      gfPluginManager.open(),
      wxPluginManager.open(),
      ssPluginManager.open(),
      sssxPluginManager.open(),
      kzPluginManager.open(),
      tgPluginManager.open(),
    ]);
    for (const r of opened) {
      if (r.status === 'rejected') {
        rootLogger.error('[启动] 插件管理器打开失败', r.reason);
      }
    }
    connectionManager.reload();
    rootLogger.info('[启动] 插件与连接加载完成');

    // 启动自检：任何启动方式（手动 / 控制台重启 / 桌面壳 / Android）都跑同一轮，
    // 报告落盘后由设置页「启动自检」卡片读取。放在插件加载后，插件扫描数量才准确。
    try {
      runMaintenance();
    } catch (e) {
      rootLogger.warn('[启动] 自检失败，不影响框架继续运行：', e instanceof Error ? e.message : String(e));
    }
  })();

  // 关键信息集中在最后几行输出，避免被启动过程的日志顶走
  const wildcard = isWildcardHost(config.host);
  const localHost = wildcard ? '127.0.0.1' : config.host;
  const publicHost = wildcard ? resolvePublicHostSync() : null;
  const lanCandidates = wildcard ? listLanIpv4Detailed() : [];
  const lanPrimary = lanCandidates[0] ?? null;
  const lanHost = lanPrimary?.address ?? null;
  const panelUrl = (() => {
    if (!wildcard) return `http://${config.host}:${config.port}`;
    const parts = [`http://127.0.0.1:${config.port}（本机）`];
    if (lanHost) parts.push(`http://${lanHost}:${config.port}（局域网）`);
    // 手机上没有公网 IP，就不提示“外网”，免得照着填一个不存在的地址
    if (!IS_TERMUX) parts.push(`http://${publicHost ?? '<服务器IP>'}:${config.port}（外网）`);
    return parts.join(' / ');
  })();

  rootLogger.info(`启动完成 · 网页控制台地址（在浏览器打开）: ${panelUrl}`);
  const trustedProxyRaw = (process.env.KAKAKE_TRUSTED_PROXIES || '').trim();
  if (trustedProxyRaw) {
    const trustedProxyRanges = trustedProxyRangesFromEnv();
    if (trustedProxyRanges.length > 0) {
      rootLogger.info(
        `已信任的反向代理地址: ${trustedProxyRanges.map((r) => r.text).join(', ')}`
        + '（只有从这些地址转发进来的请求，才会被采信真实访客 IP）',
      );
    } else {
      rootLogger.warn(`KAKAKE_TRUSTED_PROXIES 填写格式无效，已忽略: ${trustedProxyRaw}（应填用逗号分隔的 IP 或网段，如 127.0.0.1,172.17.0.1）`);
    }
  }
  if (auth.kind === 'initial') {
    rootLogger.info('当前使用初始登录密码：首次登录并同意用户协议后，需要设置自己的新登录密码');
  }
  // 原话「登录有效期：单次登录最长 3 小时」被不少新手读成「框架只能运行 3 小时」——
  // 这里明确写清楚：到期的只是网页登录状态，框架与机器人在后台一直运行，不关也不重启
  rootLogger.info(
    IS_ANDROID
      ? '网页登录说明：Android 版不需要重新登录；重启框架后才要重新登录（不会关闭，也不影响机器人运行）'
      : '网页登录说明：30 分钟无操作或单次登录满 3 小时后，只是网页需要重新登录；框架和机器人仍在后台正常运行，不会停止',
  );

  // ===== 屏幕横幅：地址 / 登录密钥 / 快捷登录，不进日志文件 =====
  const rows: ScreenRow[] = [];
  // 启动横幅票据：30 分钟、单次有效；登录后还可在控制台调 /api/auth/ticket 另开 5 分钟票据。
  // 长期密钥不再进 URL——它会落浏览器历史/聊天记录且永不过期。
  const bootTicket = createLoginTicket(30 * 60_000);
  if (wildcard) {
    rows.push({ label: '本机地址', value: `http://127.0.0.1:${config.port}` });
    if (lanHost) rows.push({ label: '局域网', value: `http://${lanHost}:${config.port}` });
    if (!IS_TERMUX) {
      rows.push({
        label: '外网',
        value: publicHost
          ? `http://${publicHost}:${config.port}`
          : `http://<服务器IP>:${config.port}`,
      });
    }
  } else {
    rows.push({ label: '控制台', value: `http://${config.host}:${config.port}` });
  }

  if (auth.created) {
    if (initKeyHandedOff) {
      rows.push({
        label: '初始登录密码',
        value: dim('已生成，请在启动它的窗口里查看'),
      });
      rootLogger.info('初始登录密码: ***（已交给启动器，不写入日志）');
    } else if (initialPasswordFromEnv && !legacyToken) {
      // 用户已经通过环境变量指定了初始密码，不把明文再回显到容器日志/终端里
      rows.push({
        label: '初始登录密码',
        value: dim('已按 KAKAKE_INITIAL_PASSWORD 设置'),
      });
      rootLogger.info('初始登录密码: ***（已按 KAKAKE_INITIAL_PASSWORD 设置，不写入日志）');
    } else {
      rows.push({
        label: '初始登录密码',
        value: auth.key,
        paint: (s) => bold(brightYellow(s)),
      });
      rows.push({ label: '', value: '只显示这一次，请记好', paint: dim });
      rootLogger.info('初始登录密码: ***（已生成，仅显示在启动画面）');
    }
  } else {
    rows.push({
      label: auth.kind === 'custom' ? '登录密码' : '初始登录密码',
      value: dim('已加密保存；忘记密码需停止框架后清空数据目录重新初始化（详见文档）'),
    });
    rootLogger.info('登录密码: ***（已加密保存）');
  }

  printTicketLogin(`快捷登录${wildcard ? '（本机）' : ''}`, localHost, config.port, bootTicket, rows);
  if (lanHost && lanPrimary) {
    printTicketLogin(
      `快捷登录（局域网 · ${describeNicKind(lanPrimary.kind)}）`,
      lanHost,
      config.port,
      bootTicket,
      rows,
    );
    if (lanCandidates.length > 1) {
      const others = lanCandidates
        .slice(1)
        .map((c) => `${c.address}（${c.iface}/${describeNicKind(c.kind)}）`)
        .join('、');
      rootLogger.info(`本机还有其它内网地址，上面那个连不上就换着试: ${others}`);
    }
    if (IS_TERMUX && lanPrimary.kind !== 'wifi' && lanPrimary.kind !== 'ethernet') {
      rootLogger.warn(
        `上面这个地址来自${describeNicKind(lanPrimary.kind)}，同一 Wi-Fi 的设备很可能访问不到`,
      );
      rootLogger.warn('手机请确认已连上 Wi-Fi；若同时开着蜂窝数据或 VPN，可先关掉再重启咔咔');
    }
  }
  if (publicHost) {
    printTicketLogin('快捷登录（公网）', publicHost, config.port, bootTicket);
  }
  rows.push({
    label: '网页登录',
    value: IS_ANDROID
      ? 'Android 版登录长期有效、不会自动退出；重启框架后需要重新登录'
      : '30 分钟无操作或单次登录满 3 小时，只是网页要重新登录；框架和机器人一直正常运行',
    paint: dim,
  });

  printScreenBanner(`咔咔珂 Kakake v${getFrameworkVersion()} 已启动`, rows);

  // 运行时安全提示单独划一块，放在启动横幅之后：
  // 混进横幅里会被地址/密钥那几行盖过去，而它是「不升级就可能被动崩溃」的事
  const nodeNotice = printNodeSecurityNotice();
  if (nodeNotice) {
    // 屏幕提示只在启动那一刻可见，这里再留一条日志，后台「日志」页也能查到
    rootLogger.warn(
      `当前 Node.js v${nodeNotice.current} 未达到安全基线（${nodeNotice.reason}）；`
      + `建议升级到 ${NODE_SAFE_BASELINE.map((b) => `v${b.version}`).join(' / ')} 之一并重启本框架`,
    );
  }

  // NAT / 弹性公网 IP 机型的网卡上看不到公网地址，向云厂商元数据接口补问一次（失败就安静跳过）
  if (wildcard && !publicHost) {
    void detectCloudPublicIpv4()
      .then((ip) => {
        if (!ip) return;
        printTicketLogin('快捷登录（公网）', ip, config.port, bootTicket);
      })
      .catch(() => undefined);
  }
}

bootstrap().catch((err) => {
  rootLogger.error('启动失败:', err);
  // Android 嵌入式 libnode 里 process.exit() 可能连带整个 App 进程一起结束（用户看到的就是闪退）。
  // 这里只记日志、让 Node 线程自然退出：Android 侧会检测到线程退出并停在启动页显示失败原因。
  if (!IS_ANDROID) process.exit(1);
});
