'use strict';

/**
 * kakake.exe — Windows 桌面壳。
 *
 * 设计约束（与 EXE 打包脚本一一对应）：
 *  - src/ 是纯源码目录，这里不放任何 node_modules；壳源码在 src/desktop/，Electron 依赖在根 node_modules。
 *  - 数据跟着「exe 被启动时的目录」走：dataRoot = process.cwd()。
 *    代码、产物、内置 Node 仍在 exe 安装目录 appDir，二者通过 KAKAKE_DATA_ROOT 打通。
 *  - 后端是隐藏子进程，不弹控制台；stdout/stderr 写进 dataRoot/log/desktop-backend.log。
 *  - 内嵌 WebView 带每进程一次性票据访问本地服务，因此桌面窗口免登录；
 *    系统浏览器 / 局域网 / 公网请求没有该票据，仍走原有登录鉴权。
 *  - 单文件 exe 不支持在线更新：更新唯一途径是去 GitHub 发布页手动下载新 exe，
 *    覆盖用户双击的那个文件后重新启动；data/plugins/log/config 都在同目录，原样保留。
 *  - 后端以退出码 86 请求「受管重启」时，本壳重新拉起后端并刷新窗口，不再尝试在线更新。
 */

const { app, BrowserWindow, dialog, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const DESKTOP_TOKEN_HEADER = 'x-kakake-desktop-token';
const DESKTOP_TOKEN_COOKIE = 'kakake_desktop';
// 每次启动生成一次，只给本进程后端和内嵌 WebView；不落盘、不进 URL。
const desktopToken = crypto.randomBytes(32).toString('hex');

/**
 * 单文件 portable exe 由 electron-builder 启动：
 *  - process.resourcesPath 指向临时解包目录，代码/内置 Node 在那里。
 *  - PORTABLE_EXECUTABLE_DIR 是用户双击的那个 exe 所在目录 —— 数据必须落这里。
 * 普通目录版（开发用）则退回 exe 上级目录与 process.cwd()。
 */
const portableDir = (process.env.PORTABLE_EXECUTABLE_DIR || '').trim();
const dataRoot = path.resolve(portableDir || process.cwd());
// 打包后所有负载都在 resources/app.asar 里：__dirname 即 app.asar 根目录。
// 只解包一个 asar（而不是上万个碎文件），低端机械盘首次启动也能明显更快。
// 开发直跑 src/desktop/main.cjs 时回退到 dist/.exe-app。
const appRoot = fs.existsSync(path.join(__dirname, 'packages', 'server', 'main.mjs'))
  ? __dirname
  : path.join(__dirname, '..', '..', 'dist', '.exe-app');
const resourcesDir = appRoot;
// Electron 45 自带 Node v24.23.0。用 ELECTRON_RUN_AS_NODE=1 让同一个 exe 兼作 Node 运行时，
// 不再单独打包 87MB 的 node.exe —— 仍然完全不依赖系统 Node。
const runtimeNode = process.execPath;
const serverEntry = path.join(appRoot, 'packages', 'server', 'main.mjs');
const logDir = path.join(dataRoot, 'log');
const dataDir = path.join(dataRoot, 'data');
const logFile = path.join(logDir, 'desktop-backend.log');

let backend = null;
let win = null;
let quitting = false;
let logStream = null;
// Electron 的 BrowserWindow 没有 JS 引用会被 GC 回收、窗口自动关闭；子窗口必须持有到关闭。
const childWindows = new Set();

function ensureDirs() {
  for (const dir of [dataRoot, dataDir, logDir]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 由后端报错兜底 */ }
  }
}

function appendLog(text) {
  try {
    if (!logStream) logStream = fs.createWriteStream(logFile, { flags: 'a' });
    logStream.write(text);
  } catch { /* 日志失败不能把应用带崩 */ }
}

function fatal(message, detail) {
  if (quitting) return;
  quitting = true;
  dialog.showErrorBox('咔咔珂启动失败', detail ? `${message}\n\n${detail}` : message);
  app.quit();
}

function readPort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    const port = Number(cfg.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch { /* 用默认端口 */ }
  return 8787;
}

function openLog() {
  try {
    if (!logStream) logStream = fs.createWriteStream(logFile, { flags: 'a' });
  } catch { /* ignore */ }
}

function startBackend() {
  if (!fs.existsSync(serverEntry)) {
    fatal('缺少服务端产物', `期望位置：${serverEntry}`);
    return;
  }

  ensureDirs();
  openLog();

  const env = {
    ...process.env,
    KAKAKE_DATA_ROOT: dataRoot,
    // 让后端从解包后的 resources 目录读代码/产物/版本，而不是从数据目录瞎猜。
    KAKAKE_APP_ROOT: resourcesDir,
    // 让 Electron 可执行文件以 Node 模式运行服务端（内置 Node v24.23.0）
    ELECTRON_RUN_AS_NODE: '1',
    KAKAKE_DESKTOP_EXE: '1',
    KAKAKE_MANAGED_RELAUNCH: '1',
    KAKAKE_DESKTOP_TOKEN: desktopToken,
  };
  delete env.NODE_OPTIONS;
  env.NODE_OPTIONS = '--max-old-space-size=2048';

  backend = spawn(runtimeNode, [serverEntry], {
    cwd: dataRoot,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  backend.stdout.on('data', (buf) => appendLog(buf.toString()));
  backend.stderr.on('data', (buf) => appendLog(buf.toString()));

  backend.on('error', (err) => {
    if (!quitting) fatal('后端进程启动失败', err && err.message ? err.message : String(err));
  });

  backend.on('exit', (code, signal) => {
    backend = null;
    if (quitting) return;
    if (code === 86) {
      // 后端已禁用在线安装，退出码 86 现在只表示「受管重启」。
      // 不再调用 apply-update，也不弹更新提示：更新只能由用户去 GitHub 手动
      // 下载新 exe 覆盖旧文件后启动，数据目录始终跟着 exe 所在目录走。
      appendLog(`\n[desktop] 后端请求重启，重新拉起（${new Date().toISOString()}）\n`);
      void (async () => {
        startBackend();
        const port = readPort();
        if (await waitForPort(port) && win && !quitting) {
          win.loadURL(`http://127.0.0.1:${port}/`);
        }
      })();
      return;
    }
    if (code === 0) {
      app.quit();
      return;
    }
    const tail = (() => {
      try {
        const txt = fs.readFileSync(logFile, 'utf8');
        return txt.split(/\r?\n/).filter(Boolean).slice(-20).join('\n');
      } catch { return ''; }
    })();
    fatal(`后端已退出（code=${code}, signal=${signal || '-'}）`, tail || `日志：${logFile}`);
  });
}

function waitForPort(port, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (quitting) return resolve(false);
      const socket = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        socket.destroy();
        if (ok) resolve(true);
        else if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 300);
      };
      socket.setTimeout(1000);
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('timeout', () => finish(false));
    };
    attempt();
  });
}

/**
 * 把当次票据装进内嵌 WebView：HTTP 请求用专属头，WebSocket 握手用 Cookie 兜底。
 * 两者都只存在于 Electron 的会话里，系统浏览器 / 局域网 / 公网请求拿不到。
 */
async function installDesktopToken(port) {
  const origin = `http://127.0.0.1:${port}`;
  session.defaultSession.webRequest.onBeforeSendHeaders({
    urls: [`${origin}/*`, `ws://127.0.0.1:${port}/*`],
  }, (details, callback) => {
    details.requestHeaders[DESKTOP_TOKEN_HEADER] = desktopToken;
    callback({ requestHeaders: details.requestHeaders });
  });
  await session.defaultSession.cookies.remove(origin, 'kakake_session');
  await session.defaultSession.cookies.set({
    url: origin,
    name: DESKTOP_TOKEN_COOKIE,
    value: desktopToken,
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
  });
}

/**
 * 只有本机回环地址属于「应用自己的页面」——插件扩展后台、插件管理页、
 * 控制台内链等。这些在应用内另开窗口，不丢给系统浏览器。
 * GitHub 发布页、插件仓库主页等真正的外站仍交系统浏览器。
 */
function isLocalAppUrl(rawUrl) {
  try {
    // 相对路径按当前控制台地址解析，避免误判成外站。
    const base = win && !win.isDestroyed()
      ? win.webContents.getURL()
      : `http://127.0.0.1:${readPort()}/`;
    const u = new URL(rawUrl, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/** 应用内新窗口：和主窗口共用默认 session，因此自动继承桌面票据，免登录。 */
function openChildWindow(url) {
  const child = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 640,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    title: '咔咔珂',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  childWindows.add(child);
  child.on('closed', () => { childWindows.delete(child); });
  child.once('ready-to-show', () => { if (!quitting) child.show(); });
  installWindowOpenHandler(child.webContents);
  child.loadURL(url);
  return child;
}

/** 所有窗口统一按 URL 分流：本地页面开应用内窗口，外站交系统浏览器。 */
function installWindowOpenHandler(webContents) {
  webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalAppUrl(url)) openChildWindow(url);
    else shell.openExternal(url);
    return { action: 'deny' };
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    title: '咔咔珂',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.loadURL('data:text/html;charset=utf-8,'
    + '<body style="margin:0;background:%23f4faf7;color:%232dc478;'
    + 'font:16px system-ui;display:flex;align-items:center;justify-content:center;height:100vh">'
    + '正在启动咔咔珂…</body>');
  win.once('ready-to-show', () => { if (!quitting) win.show(); });
  // 只有主窗口关闭才退出；子窗口关闭只是关掉那个插件页。
  win.on('closed', () => { win = null; if (!quitting) { quitting = true; app.quit(); } });
  installWindowOpenHandler(win.webContents);
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(800);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function bootstrap() {
  const startedAt = Date.now();
  ensureDirs();
  appendLog(`\n[desktop] 启动 bootstrap ${new Date().toISOString()}\n`);
  appendLog(`[desktop] 应用目录=${resourcesDir} 数据目录=${dataRoot}\n`);
  if (!fs.existsSync(runtimeNode) || !fs.existsSync(serverEntry)) {
    fatal('EXE 包不完整', `缺少 ${!fs.existsSync(runtimeNode) ? runtimeNode : serverEntry}`);
    return;
  }
  const port = readPort();
  if (await portInUse(port)) {
    fatal('咔咔珂已在运行', `端口 ${port} 上已有服务（多半是上一个窗口还没退出）。\n请先关闭已打开的咔咔珂窗口，或改 ${path.join(dataDir, 'config.json')} 里的 port 后重试。`);
    return;
  }
  createWindow();
  appendLog(`[desktop] 窗口创建 +${Date.now() - startedAt}ms\n`);
  startBackend();
  appendLog(`[desktop] 后端进程已拉起 +${Date.now() - startedAt}ms\n`);
  const ok = await waitForPort(port);
  if (!ok || quitting) {
    fatal('本地服务启动超时', `端口 ${port} 未在 90 秒内就绪。日志：${logFile}`);
    return;
  }
  appendLog(`[desktop] 端口就绪 +${Date.now() - startedAt}ms\n`);
  await installDesktopToken(port);
  appendLog(`[desktop] 桌面票据就绪 +${Date.now() - startedAt}ms\n`);
  if (!win || quitting) return;
  win.loadURL(`http://127.0.0.1:${port}/`);
}

app.on('before-quit', () => {
  quitting = true;
  if (backend && !backend.killed) {
    try { backend.kill(); } catch { /* ignore */ }
  }
  if (logStream) {
    try { logStream.end(); } catch { /* ignore */ }
  }
});

// 不用 Electron 单实例锁：portable exe 反复启动时它可能误判为「已有实例」而静默退出。
// 重复启动由 bootstrap 里的端口占用检测给出明确提示。
app.whenReady().then(bootstrap);

app.on('window-all-closed', () => {
  quitting = true;
  app.quit();
});
