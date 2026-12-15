import type { MediaPlatform } from './types';

/** 取出 URL 主机名；非法 URL 返回空串 */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * 前端 <video>/<img> 是否必须走服务端预览代理。
 * 头条 VOD 节点存在证书 / Referer 限制，和抖音、B站一样不能让浏览器直连；
 * 下载走服务端接口所以不受影响，只有在线播放需要这里判定。
 */
export function needsServerProxyFor(
  url: string,
  platform?: MediaPlatform | null,
): boolean {
  const host = hostOf(url);
  if (
    /(^|\.)twimg\.(com|co)$/i.test(host)
    || /(^|\.)telesco\.pe$/i.test(host)
  ) {
    return true;
  }
  if (platform === 'x' || platform === 'tg' || platform === 'toutiao') return true;
  if (platform === 'blbl' || platform === 'dy' || platform === 'xhs' || platform === 'ks') {
    return true;
  }
  // 未传 platform 时按 CDN 域名兜底
  return /bili|hdslb|douyin|iesdouyin|byteimg|snssdk|amemv|toutiaovod|toutiaoimg|toutiaostatic|xiaohongshu|xhscdn|xhslink|kuaishou|kwimgs|yximgs|gifshow/i.test(host);
}
