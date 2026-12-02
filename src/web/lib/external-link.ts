/**
 * 外链统一入口。
 *
 * Android WebView 里 window.open 会在 WebView 内部开新窗口（或直接没反应），
 * 所以有原生桥接时交给系统：由浏览器 / GitHub App / 其它支持 http(s) 的应用打开。
 * 桌面端保持 window.open 行为不变。
 */

type AndroidExternalBridge = { open?: (url: string) => string };

function bridge(): AndroidExternalBridge | null {
  if (typeof window === 'undefined') return null;
  const b = (window as unknown as { KakakeExternal?: AndroidExternalBridge }).KakakeExternal;
  return b || null;
}

/** 返回 true 表示已交给原生处理；false 表示走了浏览器 window.open */
export function openExternalUrl(url: string): boolean {
  if (!url) return false;
  try {
    const b = bridge();
    if (b?.open) {
      const r = b.open(url);
      if (typeof r !== 'string' || r.startsWith('OK')) return true;
    }
  } catch { /* 桥接异常时退回 window.open */ }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch { /* 弹窗被拦截 -> 没有可做的了 */ }
  return false;
}
