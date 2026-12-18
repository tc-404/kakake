/**
 * Markdown 文档内的相对地址解析。
 *
 * 插件市场的文档来自 GitHub 仓库根目录的 README.md（列表拉取的是 raw 文件），
 * 原文里的 `./docs/xxx.md`、`./.github/assets/chart.svg` 在控制台里没有「当前仓库」
 * 这个概念：不重写就会被当成控制台自己的相对路径（图片 404、链接变纯文本）。
 * 这里把仓库主页翻译成 GitHub 的 blob / raw 地址：
 * - 普通链接 → github.com/<owner>/<repo>/blob/HEAD/<path>
 * - 图片 → raw.githubusercontent.com/<owner>/<repo>/HEAD/<path>
 */

export interface MarkdownBase {
  repo: { owner: string; name: string } | null;
  /** 非 GitHub 来源的页面地址（作为相对路径基址） */
  url: string | null;
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

/** 从仓库主页 URL 拆出 owner/repo；不是 GitHub 仓库地址返回 null */
export function parseGithubRepoUrl(input: string | null | undefined): { owner: string; name: string } | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const name = parts[1].replace(/\.git$/i, '');
  if (!owner || !name) return null;
  return { owner, name };
}

/** 把 MarkdownContent 的 baseUrl（通常是插件主页）翻译成解析上下文 */
export function parseMarkdownBase(homepage: string | null | undefined): MarkdownBase | null {
  const raw = (homepage ?? '').trim();
  if (!raw) return null;
  const repo = parseGithubRepoUrl(raw);
  if (repo) return { repo, url: null };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`;
    parsed.hash = '';
    parsed.search = '';
    return { repo: null, url: parsed.toString() };
  } catch {
    return null;
  }
}

/**
 * 解析文档里的一个 href / src。
 * 绝对地址、页内锚点原样返回（javascript: 等交给 sanitize 拦截）；相对地址才按 base 展开。
 */
export function resolveMarkdownUrl(
  rawUrl: string,
  kind: 'link' | 'image',
  base: MarkdownBase | null,
): string {
  const raw = rawUrl.trim();
  if (!raw) return raw;
  if (raw.startsWith('#')) return raw;
  // 已带协议（http:、https:、mailto:、tel:、data:、javascript: …）或协议相对地址
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
  if (raw.startsWith('//')) return `${raw}`;
  if (!base) return raw;

  // 以 / 开头的路径按仓库根目录处理，避免被 new URL 吃掉仓库段落到 github.com 根上
  const relative = raw.replace(/^\/+/, '');
  if (base.repo) {
    const { owner, name } = base.repo;
    const root = kind === 'image'
      ? `https://raw.githubusercontent.com/${owner}/${name}/HEAD/`
      : `https://github.com/${owner}/${name}/blob/HEAD/`;
    try {
      return new URL(relative, root).toString();
    } catch {
      return raw;
    }
  }
  if (base.url) {
    try {
      return new URL(raw, base.url).toString();
    } catch {
      return raw;
    }
  }
  return raw;
}
