/**
 * 哔哩哔哩官方域名集合。
 * 短链域名与内容域名分开：短链只用于「跟随跳转」，跳转终点仍须是 B 站内容域名。
 * 参考公开域名清单与实测跳转：bili2233.cn / bili22.cn / bili23.cn / bili33.cn
 * 均会跳往 bilibili.cc / bilibili.com。
 */

/** 会跳到 B 站内容的短链域名（分享链接常见形态） */
export const BILI_SHORT_LINK_HOSTS = [
  'b23.tv',
  'bili2233.cn',
  'bili22.cn',
  'bili23.cn',
  'bili33.cn',
] as const;

/** B 站内容域名；子域名（www / m / api / live / t 等）一并放行 */
export const BILI_CONTENT_HOST_SUFFIXES = [
  'bilibili.com',
  'bilibili.cn',
  'bilibili.cc',
  'bilibili.net',
  'bilibili.tv',
  'biliintl.com',
  'acg.tv',
] as const;

/** 跳链过程中允许经过的全部 B 站域名 */
export const BILI_HOST_SUFFIXES = [
  ...BILI_SHORT_LINK_HOSTS,
  ...BILI_CONTENT_HOST_SUFFIXES,
] as const;

function hostMatches(host: string, list: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  return list.some((suffix) => h === suffix || h.endsWith(`.${suffix}`));
}

export function isBiliShortLinkHost(host: string): boolean {
  return hostMatches(host, BILI_SHORT_LINK_HOSTS);
}

export function isBiliContentHost(host: string): boolean {
  return hostMatches(host, BILI_CONTENT_HOST_SUFFIXES);
}

export function isBiliHost(host: string): boolean {
  return hostMatches(host, BILI_HOST_SUFFIXES);
}

/** 用于检测文本里的 B 站短链，域名部分自动生成 */
export const BILI_SHORT_LINK_RE = new RegExp(
  `https?:\\/\\/(?:${BILI_SHORT_LINK_HOSTS.map((h) => h.replace(/\./g, '\\.')).join('|')})\\/[^\\s"'<>]+`,
  'i',
);

/** B 站内容页链接（video / bangumi / opus） */
export const BILI_CONTENT_URL_RE = new RegExp(
  `https?:\\/\\/[^\\s"'<>]*(?:${BILI_CONTENT_HOST_SUFFIXES.map((h) => h.replace(/\./g, '\\.')).join('|')})\\/(?:video|bangumi|opus)\\/[^\\s"'<>]+`,
  'i',
);

/** 从文本中取第一个 B 站短链完整 URL */
export function findBiliShortLink(text: string): string | null {
  return String(text || '').match(BILI_SHORT_LINK_RE)?.[0] ?? null;
}

/** 从文本中去掉所有 B 站短链，避免短链编码被误当 av / ep 号 */
export function stripBiliShortLinks(text: string): string {
  return String(text || '').replace(new RegExp(BILI_SHORT_LINK_RE, 'gi'), ' ');
}
