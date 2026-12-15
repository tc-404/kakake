/**
 * 今日头条直链解析（文章 / 中长视频 / 微头条图集）。
 *
 * 移植自 ucmao/media-parser 的 MIT 实现（src/parsers/toutiao_parser.py）：
 * 移动端落地页的 #RENDER_DATA → articleInfo → ByteDance VOD 取最高码率 MP4；
 * articleInfo.thread.threadBase（微头条）/ 正文 HTML 内嵌 img（长文图集）单独归一化。
 * 若 SSR 取不到数据，回退到现有抖音解析器按同一 ID 再试一轮。
 *
 * 上游：https://github.com/ucmao/media-parser （MIT License, Copyright (c) 2025-2026 ucmao）
 * 移植时保留其算法与字段口径，按本项目的归一化数据契约改写为 TypeScript。
 */
import { fetchText, fetchWithTimeout } from './http-utils.js';
import { parse as parseDy } from './dy.js';

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

type Json = Record<string, any>;

export interface ToutiaoMediaData {
  type: 'video' | 'image' | 'live' | 'animated' | 'unknown';
  title: string;
  desc: string;
  author: { name: string; id: string; avatar: string };
  cover: string;
  url: string | null;
  duration: number | null;
  create_time?: number;
  video_backup: string[] | null;
  images: string[];
  live_photo: Array<{ image: string; video: string }>;
  music: { title: string; author: string; url: string; cover: string };
  tags: string[];
  stats: { views: number; likes: number; comments: number; shares: number; favorites: number };
}

export interface ToutiaoApiResult {
  code: number;
  msg: string;
  data?: ToutiaoMediaData;
}

function str(v: unknown): string {
  return v == null ? '' : typeof v === 'string' ? v : String(v);
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function decodeHtml(s: string): string {
  return s
    .replace(/&nbsp;/gi, '\u00a0')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'");
}

export function extractToutiaoId(text: string): string | null {
  const s = String(text || '');
  // 路径正则只在头条域名下生效，避免把 example.com/article/123 误判成头条。
  if (!/(?:^|\/\/)(?:[\w-]+\.)*toutiao\.com\//i.test(s)) return null;
  const patterns = [
    /\/article\/(\d+)/i,
    /\/video\/(\d+)/i,
    /\/i(\d+)(?:[/?]|$)/i,
    /\/w\/(\d+)/i,
    /\/group\/(\d+)/i,
    /\/item\/(\d+)/i,
    /[?&](?:item_id|group_id)=(\d+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (m) return m[1];
  }
  return null;
}

export function cleanToutiaoDescription(content: unknown): string | undefined {
  if (typeof content !== 'string' || !content) return undefined;
  let s = content
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  s = decodeHtml(s).replace(/\xa0/g, ' ');
  const lines = s
    .split(/\r?\n/)
    .map((line) => line.replace(/[\t\f\v ]+/g, ' ').trim())
    .filter(Boolean);
  return lines.join('\n') || undefined;
}

export function normalizeToutiaoArticle(raw: Json): Json | null {
  const source = raw?.articleInfo;
  if (!source || typeof source !== 'object') return null;
  const info: Json = { ...source };
  const threadBase: Json = source.thread?.threadBase ?? {};
  if (threadBase && Object.keys(threadBase).length) {
    if (!info.title) {
      const seo = str(raw.seoTDK?.title).replace(/-今日头条\s*$/, '').trim();
      info.title = seo || threadBase.title;
    }
    if (!info.content) info.content = threadBase.content || threadBase.richContent;
    if (!info.mediaUser && threadBase.user?.info) {
      info.mediaUser = {
        screenName: threadBase.user.info.name,
        avatarUrl: threadBase.user.info.avatarUrl,
      };
    }
    info.threadImageList = (threadBase.largeImageList || threadBase.originImageList || [])
      .filter((img: unknown) => img && typeof img === 'object' && str((img as Json).url))
      .map((img: Json) => decodeHtml(str(img.url)));
  }
  if (!info.title && raw.seoTDK?.title) {
    info.title = str(raw.seoTDK.title).replace(/-今日头条\s*$/, '').trim();
  }
  return info;
}

export function collectToutiaoImages(info: Json): string[] {
  const images: string[] = [];
  for (const url of info?.threadImageList ?? []) {
    if (typeof url === 'string' && url) images.push(decodeHtml(url));
  }
  const content = info?.content;
  if (typeof content === 'string') {
    for (const m of content.matchAll(/<img\b[^>]*?(?:src|data-src)\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
      images.push(decodeHtml(m[1]));
    }
  }
  return [...new Set(images.filter(Boolean))];
}

export function selectBestVodUrl(vodData: Json): string | null {
  const list = Array.isArray(vodData?.PlayInfoList) ? vodData.PlayInfoList : [];
  const valid = list
    .filter((p: unknown) => p && typeof p === 'object' && (str((p as Json).MainPlayUrl) || str((p as Json).BackupPlayUrl)))
    .sort((a: Json, b: Json) => (num(b.Bitrate) ?? 0) - (num(a.Bitrate) ?? 0));
  if (valid.length) {
    const best = valid[0] as Json;
    return str(best.MainPlayUrl || best.BackupPlayUrl) || null;
  }
  return null;
}

function renderDataScript(html: string): Json | null {
  const m = /<script\b[^>]*id=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(decodeURIComponent(m[1].trim())) as Json;
  } catch {
    return null;
  }
}

function vodTokenUrl(token: unknown): string | null {
  if (typeof token !== 'string' || !token) return null;
  try {
    const decoded = JSON.parse(Buffer.from(token, 'base64').toString('utf8')) as Json;
    const query = str(decoded.GetPlayInfoToken);
    return query ? `https://vod.bytedanceapi.com/?${query}` : null;
  } catch {
    return null;
  }
}

async function fetchVodData(token: unknown): Promise<Json | null> {
  const url = vodTokenUrl(token);
  if (!url) return null;
  try {
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { 'User-Agent': MOBILE_UA },
    });
    const json = (await res.json()) as Json;
    return json?.Result?.Data ?? null;
  } catch {
    return null;
  }
}

function buildResult(info: Json, vod: Json | null, id: string): ToutiaoApiResult {
  const url = selectBestVodUrl(vod ?? {})
    || str(info?.playUrlList?.[0]?.mainUrl || info?.playUrlList?.[0]?.backupUrl)
    || null;
  const images = collectToutiaoImages(info);
  const title = str(info?.title);
  const user = info?.mediaUser ?? {};
  const desc = cleanToutiaoDescription(info?.content) ?? '';
  const type: ToutiaoMediaData['type'] = url ? 'video' : images.length ? 'image' : 'unknown';
  return {
    code: 200,
    msg: '解析成功',
    data: {
      type,
      title,
      desc,
      author: {
        name: str(user.screenName || info?.userName || info?.source),
        id: str(user.id || info?.creatorUid),
        avatar: decodeHtml(str(user.avatarUrl)),
      },
      cover: decodeHtml(str(info?.posterUrl || vod?.CoverUrl)),
      url: url ? decodeHtml(url) : null,
      duration: num(info?.videoDuration) ?? null,
      create_time: num(info?.publishTime),
      video_backup: null,
      images,
      live_photo: [],
      music: { title: '', author: '', url: '', cover: '' },
      tags: Array.isArray(info?.tags) ? info.tags.map(str).filter(Boolean) : [],
      stats: {
        views: num(info?.videoPlayCount || info?.impressionCount) ?? 0,
        likes: num(info?.diggCount) ?? 0,
        comments: num(info?.commentCount) ?? 0,
        shares: num(info?.repostCount) ?? 0,
        favorites: num(info?.repinCount) ?? 0,
      },
    },
  };
}

export async function parse(text: string): Promise<ToutiaoApiResult> {
  const id = extractToutiaoId(text);
  if (!id) return { code: 400, msg: '链接格式错误，无法提取头条作品 ID' };

  const primary = /\/article\//i.test(text)
    ? `https://m.toutiao.com/article/${id}/`
    : `https://m.toutiao.com/video/${id}/`;
  const candidates = [
    primary,
    `https://m.toutiao.com/w/${id}/`,
    `https://m.toutiao.com/i${id}/`,
    `https://m.toutiao.com/group/${id}/`,
    `https://m.toutiao.com/item/${id}/`,
  ];

  for (const target of candidates) {
    try {
      const html = await fetchText(target, {
        headers: {
          'User-Agent': MOBILE_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
        },
      }, MOBILE_UA);
      const raw = renderDataScript(html);
      if (!raw) continue;
      const info = normalizeToutiaoArticle(raw);
      if (!info) continue;
      const vod = await fetchVodData(info.playAuthTokenV2);
      const result = buildResult(info, vod, id);
      // 纯文字长文没有视频/图集，但标题和正文本身也是有效解析结果。
      if (result.data?.url || result.data?.images.length || result.data?.desc) return result;
    } catch {
      // 换下一个移动端落地页形态
    }
  }

  // SSR 没拿到可用素材时，同一 ID 再走抖音链路（头条短视频常与抖音同源）。
  const fallback = await parseDy(`https://www.douyin.com/video/${id}`);
  if (fallback.code === 200 && fallback.data) {
    return {
      code: 200,
      msg: fallback.msg,
      data: { ...fallback.data, type: fallback.data.type === 'unknown' ? 'unknown' : fallback.data.type },
    };
  }
  return { code: 404, msg: '头条解析失败：SSR 与抖音兜底均未取到素材' };
}
