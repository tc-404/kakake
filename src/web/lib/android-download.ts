/**
 * Android APK 内嵌 WebView 的统一下载入口。
 *
 * WebView 里 <a download> 对 blob: 不触发 DownloadListener，对外部 http(s) 又容易
 * 在 shouldOverrideUrlLoading 里被拦掉，用户点完什么都看不到。这里统一走 Kotlin
 * 的 KakakeDownload 桥接：文件全部落到 /storage/emulated/0/kakake/downloads/，
 * 进度与保存路径由系统任务栏通知显示。
 */

export type KakakeDownloadBridge = {
  saveBytes?: (name: string, mime: string, base64: string) => string;
  downloadUrl?: (url: string, name: string, mime: string) => string;
  downloadUrls?: (urlsJson: string, name: string, mime: string) => string;
  downloadMedia?: (bodyJson: string, name: string, mime: string) => string;
  taskProgress?: (key: string, title: string, percent: number, detail: string) => string;
  taskDone?: (key: string, title: string, ok: boolean, detail: string) => string;
  apkReady?: (path: string, version: string) => string;
  /**
   * 拉起系统安装器安装已下载的新版 APK。
   * requestPermission=false 时未授权「安装未知应用」只返回 NEED_PERMISSION（无副作用）；
   * true 时未授权会打开系统授权页。返回 "OK" / "NEED_PERMISSION" / "ERROR: …"。
   */
  installApk?: (path: string, version: string, requestPermission: boolean) => string;
  downloadsDir?: () => string;
};

export function isKakakeAndroid(): boolean {
  return typeof navigator !== 'undefined' && /KakakeAndroid/i.test(navigator.userAgent);
}

export function getKakakeDownloadBridge(): KakakeDownloadBridge | null {
  // 不看 UA：只要 WebView 注入了桥就是 Android。UA 万一没带上 KakakeAndroid，
  // 之前那种判断会让下载按钮彻底哑火——点了没网速也没通知。
  const bridge = (window as unknown as { KakakeDownload?: KakakeDownloadBridge }).KakakeDownload;
  return bridge && Object.keys(bridge).length > 0 ? bridge : null;
}

/** 外部 http(s) 资源：交给 Android 原生下载器。返回 true 表示已成功排队 */
export function androidDownloadUrl(url: string, name: string, mime: string): boolean {
  return androidDownloadUrls([url], name, mime);
}

/**
 * 多候选地址：按给定顺序重试（镜像优先、直连兜底），Kotlin 侧串在一个通知里完成。
 */
export function androidDownloadUrls(urls: string[], name: string, mime: string): boolean {
  const bridge = getKakakeDownloadBridge();
  if (!bridge) return false;
  const list = urls.filter((u) => /^https?:\/\//i.test(u));
  if (!list.length) return false;
  try {
    if (bridge.downloadUrls) {
      const result = bridge.downloadUrls(JSON.stringify(list), name, mime);
      return typeof result !== 'string' || result.startsWith('OK');
    }
    if (bridge.downloadUrl) {
      const result = bridge.downloadUrl(list[0]!, name, mime);
      return typeof result !== 'string' || result.startsWith('OK');
    }
  } catch { /* 桥接异常按未处理返回 */ }
  return false;
}

/** 视频解析下载：本机后端代理流式下载，原生侧显示真实进度条 */
export function androidDownloadMedia(body: Record<string, unknown>, name: string, mime: string): boolean {
  const bridge = getKakakeDownloadBridge();
  if (!bridge?.downloadMedia) return false;
  try {
    bridge.downloadMedia(JSON.stringify(body), name, mime);
    return true;
  } catch {
    return false;
  }
}

/** 后台任务进度（插件安装 / 在线更新），无桥接时静默 no-op */
export function androidTaskProgress(key: string, title: string, percent: number, detail = ''): void {
  try { getKakakeDownloadBridge()?.taskProgress?.(key, title, Math.round(percent), detail); } catch { /* ignore */ }
}

export function androidTaskDone(key: string, title: string, ok: boolean, detail = ''): void {
  try { getKakakeDownloadBridge()?.taskDone?.(key, title, ok, detail); } catch { /* ignore */ }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 把已经拿到的字节直接写进公共下载目录。返回 true 表示调用方不要再走 <a download> */
export function androidSaveBytes(bytes: Uint8Array, name: string, mime: string): boolean {
  const bridge = getKakakeDownloadBridge();
  if (!bridge?.saveBytes) return false;
  try {
    bridge.saveBytes(name, mime, bytesToBase64(bytes));
    return true;
  } catch {
    return false;
  }
}

/** Blob 版本：异步转 ArrayBuffer，但立即返回「已接管」，避免调用方再触发浏览器下载 */
export function androidSaveBlob(blob: Blob, name: string, mime?: string): boolean {
  const bridge = getKakakeDownloadBridge();
  if (!bridge?.saveBytes) return false;
  void blob.arrayBuffer()
    .then((buf) => bridge.saveBytes?.(name, mime || blob.type || 'application/octet-stream', bytesToBase64(new Uint8Array(buf))))
    .catch(() => { /* Kotlin 通知里会写明失败原因 */ });
  return true;
}

/**
 * 兜底拦截：外部 http(s) 的 <a download> 在 Android 上一律走系统下载器。
 * blob: 不在全局拦截——调用方常在 click() 后立刻 revokeObjectURL，异步 fetch 会扑空；
 * blob 下载由 androidSaveBlob() 在拿到 Blob 时显式接管。
 */
export function installAndroidDownloadInterceptor(): void {
  // 同样以桥接对象是否存在为准，避免 UA 丢失时下载完全失效
  if (!getKakakeDownloadBridge()) return;
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('a[download]') as HTMLAnchorElement | null;
    if (!anchor) return;
    const bridge = getKakakeDownloadBridge();
    if (!bridge?.downloadUrl) return;

    const href = anchor.href;
    if (href.startsWith('http:') || href.startsWith('https:')) {
      event.preventDefault();
      bridge.downloadUrl(href, anchor.download || 'download', anchor.type || 'application/octet-stream');
    }
  }, true);
}
