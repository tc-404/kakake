import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeSlug from 'rehype-slug';
import rehypeHighlight from 'rehype-highlight';
import type { Element, Root, RootContent } from 'hast';
import type { PluggableList } from 'unified';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { copyToClipboard } from '@/lib/clipboard';
import { bindCodeScrollPassthrough } from '@/lib/code-scroll';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { parseGithubRepoUrl, parseMarkdownBase, resolveMarkdownUrl, type MarkdownBase } from '@/lib/markdown-url';
import { MermaidDiagram } from '@/components/markdown-mermaid';

/** 递归取出节点内的纯文本（用于复制代码块） */
function toText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(toText).join('');
  if (isValidElement(node)) {
    return toText((node.props as { children?: ReactNode }).children);
  }
  return '';
}

/* ======================= 原始 HTML / 链接 / 锚点 ======================= */

/**
 * 默认 schema 是 GitHub 风格白名单（details、summary、img、kbd、sub/sup、align/width/height 都在），
 * 这里只补两处：
 * 1. clobberPrefix 置空 —— remark-rehype 生成的脚注 id 已经带 user-content- 前缀，
 *    再用默认前缀会变成 user-content-user-content-fn-1，正文脚注链接与注脚 id 对不上；
 * 2. 允许 tel: 链接（MarkdownLink 支持电话链接，默认 schema 会把它剥掉）。
 */
const MD_SANITIZE_SCHEMA = {
  ...defaultSchema,
  clobberPrefix: '',
  protocols: {
    ...defaultSchema.protocols,
    href: Array.from(new Set([...(defaultSchema.protocols?.href ?? []), 'tel'])),
  },
};

const HIGHLIGHT_OPTIONS = {
  detect: false,
  plainText: ['mermaid', 'text', 'txt', 'plaintext', 'plain'],
};

/** 脚注节点的 id 由 remark-rehype 生成且互相引用，必须原样保留 */
const FOOTNOTE_ID_RE = /^(?:user-content-)?(?:fn|fnref)-\d+$|^(?:user-content-)?footnote-label$/;

function walkElements(node: Root | RootContent | Element, fn: (el: Element) => void): void {
  if (node.type === 'element') fn(node);
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (child.type === 'element') walkElements(child, fn);
    }
  }
}

/**
 * 原始 HTML 里的 id / name 会参与 DOM clobber（与页面自身节点撞 id），GitHub 会给它们统一加前缀。
 * 这里直接删掉非脚注的 id/name：标题 id 由后面的 rehype-slug 统一生成，不会受影响。
 */
function rehypeCleanRawIds() {
  return (tree: Root) => {
    walkElements(tree, (el) => {
      const props = el.properties ?? {};
      const id = typeof props.id === 'string' ? props.id : '';
      const isFootnote = FOOTNOTE_ID_RE.test(id)
        || props.dataFootnoteRef !== undefined
        || props.dataFootnoteBackref !== undefined
        || props.dataFootnotes !== undefined;
      if (id && !isFootnote) delete props.id;
      if (props.name !== undefined) delete props.name;
      el.properties = props;
    });
  };
}

/**
 * 把 README 里的相对链接 / 相对图片地址改写到来源仓库（GitHub blob / raw）。
 * 必须在 sanitize 之前执行：相对地址本身允许，但改写后是 https 绝对地址，后续白名单校验更明确。
 */
function rehypeResolveUrls(options: { base?: MarkdownBase | null } = {}) {
  const base = options.base ?? null;
  return (tree: Root) => {
    if (!base) return;
    walkElements(tree, (el) => {
      const props = el.properties ?? {};
      if (el.tagName === 'a' && typeof props.href === 'string') {
        props.href = resolveMarkdownUrl(props.href, 'link', base);
      } else if ((el.tagName === 'img' || el.tagName === 'source') && typeof props.src === 'string') {
        props.src = resolveMarkdownUrl(props.src, 'image', base);
      }
      // <picture><source srcSet="./a.webp 1x, ./b.webp 2x"> 的候选地址同样需要解析
      if (el.tagName === 'source' && typeof props.srcSet === 'string') {
        props.srcSet = props.srcSet
          .split(',')
          .map((candidate) => {
            const trimmed = candidate.trim();
            if (!trimmed) return trimmed;
            const [url, ...descriptor] = trimmed.split(/\s+/);
            return [resolveMarkdownUrl(url, 'image', base), ...descriptor].join(' ');
          })
          .join(', ');
      }
      el.properties = props;
    });
  };
}

/** 页内锚点平滑滚动：限定在 Markdown 根容器内查找，避免 SPA 路由 hash 变化 / 找不到标题 */
function scrollToAnchor(root: HTMLElement, anchor: HTMLAnchorElement): void {
  const href = anchor.getAttribute('href') ?? '';
  const rawId = href.startsWith('#') ? href.slice(1) : '';
  if (!rawId) return;
  let id = rawId;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    /* 保留原始值 */
  }
  let target: HTMLElement | null = null;
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    target = root.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
  }
  if (!target) {
    target = root.querySelector<HTMLElement>(`[id="${id.replace(/["\\]/g, '\\$&')}"]`);
  }
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  target.classList.remove('kk-md-anchor-flash');
  // 强制重排后重新加上，连续点同一个锚点也能再次触发闪烁
  void target.offsetWidth;
  target.classList.add('kk-md-anchor-flash');
  window.setTimeout(() => target.classList.remove('kk-md-anchor-flash'), 1200);
}

/* ======================= 渲染组件 ======================= */

/** 链接：外链走新窗口；页内锚点由容器上的点击委托接管；相对地址无来源解析时降级为纯文本 */
function MarkdownLink(props: ComponentProps<'a'> & { node?: unknown }) {
  const { href, children, title, node: _node, ...rest } = props;
  const url = typeof href === 'string' ? href : '';
  if (!url) return <span>{children}</span>;

  if (url.startsWith('#')) {
    // 保留 id / data-footnote-ref / data-footnote-backref 等属性，脚注来回跳转靠它们
    return <a {...rest} href={url} title={title}>{children}</a>;
  }

  if (url.startsWith('mailto:') || url.startsWith('tel:')) {
    return <a {...rest} href={url} title={title}>{children}</a>;
  }

  if (/^https?:\/\//i.test(url)) {
    return (
      <a {...rest} href={url} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }

  // 其它协议（javascript: 等）只显示文字，不给可点
  return <span>{children}</span>;
}

/** 图片：透传宽度 / 高度 / 标题等属性；加载失败时给出可读占位，而不是浏览器破图图标 */
function MarkdownImage(props: ComponentProps<'img'> & { node?: unknown }) {
  const t = useT();
  const { src, alt, node: _node, ...rest } = props;
  const url = typeof src === 'string' ? src : '';
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (!url || failed) {
    const label = typeof alt === 'string' && alt.trim() ? alt.trim() : t('components.imageUnavailable');
    return <span className="kk-md-img-fallback">{label}</span>;
  }

  return (
    <img
      {...rest}
      src={url}
      alt={typeof alt === 'string' ? alt : ''}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

/** 代码块（非 Mermaid）：顶部语言标签 + 复制按钮；保留高亮后的子节点 */
function CodeBlock({
  language,
  code,
  children,
}: {
  language: string;
  code: string;
  children: ReactNode;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const el = preRef.current;
    if (!el) return;
    return bindCodeScrollPassthrough(el);
  }, []);

  async function onCopy() {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      toast.success(t('components.codeCopied'));
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error(t('components.copyFailed'));
    }
  }

  return (
    <div className="kk-md-code">
      <div className="kk-md-code-head">
        <span className="kk-md-code-lang">{language || t('components.code')}</span>
        <button type="button" onClick={() => void onCopy()} className="kk-md-code-copy">
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {t('btn.copy')}
        </button>
      </div>
      <pre ref={preRef} className="kk-md-code-body kk-scroll">
        {isValidElement(children) ? children : <code>{code}</code>}
      </pre>
    </div>
  );
}

/** 围栏代码块分发：mermaid 交给图表组件，其余走带复制/高亮的代码块 */
function MarkdownPre({ children }: ComponentProps<'pre'>) {
  let language = '';
  if (isValidElement(children)) {
    const props = children.props as { className?: string; children?: ReactNode };
    language = /language-([\w+-]+)/.exec(props.className ?? '')?.[1] ?? '';
  }
  const code = toText(children);
  if (language.toLowerCase() === 'mermaid') {
    return <MermaidDiagram code={code} />;
  }
  return (
    <CodeBlock language={language} code={code}>
      {children}
    </CodeBlock>
  );
}

/** 表格：外面套一层可横向滚动的容器，避免撑破排版；键盘也能聚焦滚动 */
function MarkdownTable({ children }: ComponentProps<'table'>) {
  return (
    <div className="kk-md-table-wrap kk-scroll" tabIndex={0} role="group">
      <table>{children}</table>
    </div>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownLink,
  pre: MarkdownPre,
  table: MarkdownTable,
  img: MarkdownImage,
};

const REMARK_PLUGINS: PluggableList = [remarkGfm];
const REHYPE_HIGHLIGHT_PLUGIN: PluggableList[number] = [rehypeHighlight, HIGHLIGHT_OPTIONS];

/**
 * 统一 Markdown 渲染器：教程页 / 公告页 / 插件说明弹窗共用。
 *
 * 语法兼容（在 remark-gfm 之外）：
 * - 原始 HTML（GitHub README 常见的 <div align="center">、<img width>、<details>、<br>、<sup> 等），
 *   经 rehype-raw 解析后过 GitHub 风格白名单净化，注释节点自动丢弃；
 * - 标题自动生成 GitHub 同款锚点 id，文档里的目录 / 锚点链接可跳转；
 * - baseUrl 传入来源仓库主页时，相对链接 / 图片解析到 GitHub blob / raw 地址；
 * - 代码块按语言高亮（mermaid 走图表渲染），无法解析时保留源码。
 */
export function MarkdownContent({
  markdown,
  className,
  baseUrl,
}: {
  markdown: string;
  className?: string;
  /** 文档来源页面（通常是插件主页）；用于解析相对链接与图片 */
  baseUrl?: string | null;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const repo = useMemo(() => parseGithubRepoUrl(baseUrl), [baseUrl]);
  const base = useMemo(() => parseMarkdownBase(baseUrl), [baseUrl]);

  const rehypePlugins = useMemo<PluggableList>(() => [
    rehypeRaw,
    [rehypeResolveUrls, { base }],
    rehypeCleanRawIds,
    [rehypeSanitize, MD_SANITIZE_SCHEMA],
    rehypeSlug,
    REHYPE_HIGHLIGHT_PLUGIN,
  ], [base]);

  function onContentClick(e: MouseEvent<HTMLDivElement>) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('a');
    if (!anchor || !(anchor instanceof HTMLAnchorElement)) return;
    const href = anchor.getAttribute('href') ?? '';
    if (!href.startsWith('#')) return;
    e.preventDefault();
    if (rootRef.current) scrollToAnchor(rootRef.current, anchor);
  }

  return (
    <div
      ref={rootRef}
      onClick={onContentClick}
      className={cn('kk-md-prose', className)}
      data-doc-repo={repo ? `${repo.owner}/${repo.name}` : undefined}
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={MARKDOWN_COMPONENTS}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
