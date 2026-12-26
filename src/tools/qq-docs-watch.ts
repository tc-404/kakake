/**
 * QQ 开放平台文档更新检测（工具：QQ开放平台文档更新）。
 *
 * B 路线：不看官方变更记录，而是把 api-v2 全站逐页抓下来做「快照 + 结构化 diff」：
 *   1. 从官方 sitemap.xml 发现所有 `/wiki/develop/api-v2/` 页面（含 autogen/api 自动生成接口页）
 *   2. 抓 HTML，只取 `<div class="theme-default-content content__default">` 正文，
 *      按标题切成 section，产出规范化文本行（段落 / 列表 / 表格整行 / 代码块）
 *   3. 存整站快照；下次扫描逐页比较 hash，再对变化页做 section 级 + 行级 diff
 *   4. 输出报告：新增页面 / 移除页面 / 修改页面（新增 section、删除 section、section 内新增行与删除行）
 *
 * 噪音过滤：页头、侧边栏、页脚「上次更新」、移动端二维码、header-anchor 的 `#`、
 * 代码块行号、脚本样式等都不进入正文；空白 / 实体统一归一化。抓取失败（超时、404、5xx）
 * 不会把旧页面误判为「已删除」，失败页沿用旧快照，下次再试。
 *
 * 纯脚本、零额外依赖（自带最小 HTML 解析器），只访问 bot.q.qq.com 官方域名。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../paths.js';
import { readJsonSafe, writeJsonAtomic } from '../storage/atomic-file.js';

const DOCS_ROOT = 'https://bot.q.qq.com/wiki/develop/api-v2/';
const SITEMAP_URL = 'https://bot.q.qq.com/wiki/sitemap.xml';
const WATCH_DIR = path.join(PATHS.data, 'qq-docs-watch');
const SNAPSHOT_FILE = path.join(WATCH_DIR, 'snapshot.json');
const REPORT_FILE = path.join(WATCH_DIR, 'last-report.json');
const HISTORY_FILE = path.join(WATCH_DIR, 'history.json');
const META_FILE = path.join(WATCH_DIR, 'meta.json');

const FETCH_CONCURRENCY = 5;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_RETRIES = 2;
const MAX_SECTION_REPORT_LINES = 160;
/** 单个变更页面报告中新增/删除行的总预算（注意是「每页」预算，不是整份报告） */
const MAX_PAGE_REPORT_LINES = 1200;
/** 历史变更记录最多保留的条数（只归档有变更的检测结果） */
const MAX_HISTORY_ENTRIES = 30;
const MAX_REPORT_LINE_CHARS = 2000;
const MAX_CHANGED_PAGE_DETAILS = 60;
const MAX_DISCOVERED_PAGES = 2000;
const MAX_HTML_DEPTH = 80;
/** 快照格式版本；结构变化时递增，旧快照自动失效并重建基线，避免把格式升级误报成文档变更 */
const SNAPSHOT_VERSION = 2 as const;
/** 正文提取 / 归一化规则版本；解析规则升级同样强制重建基线 */
const PARSER_VERSION = 2;

export interface DocSection {
  level: number;
  heading: string;
  lines: string[];
}

export interface DocPageSnapshot {
  url: string;
  title: string;
  hash: string;
  sections: DocSection[];
}

export interface DocsSnapshot {
  version: typeof SNAPSHOT_VERSION;
  parserVersion: number;
  scannedAt: number;
  sitemapUrl: string;
  pages: Record<string, DocPageSnapshot>;
}

export interface DocsMeta {
  parserVersion: number;
  scannedAt: number;
  pageCount: number;
  sitemapUrl: string;
}

export interface AddedSectionReport {
  level: number;
  heading: string;
  /** 父级标题路径（如「申请图片上传」），用于区分同名章节 */
  path?: string;
  lines: string[];
  truncatedLines?: boolean;
}

export interface ChangedSectionReport {
  level: number;
  heading: string;
  /** 父级标题路径（如「申请图片上传」），用于区分同名章节 */
  path?: string;
  added: string[];
  removed: string[];
  truncatedLines?: boolean;
}

export interface ChangedPageReport {
  key: string;
  url: string;
  title: string;
  addedSections: AddedSectionReport[];
  removedSections: AddedSectionReport[];
  changedSections: ChangedSectionReport[];
}

export interface DocsPageRef {
  key: string;
  url: string;
  title: string;
  sectionCount?: number;
}

export interface DocsHistoryFile {
  version: 1;
  /** 按时间倒序，只包含有变更的检测报告 */
  entries: DocsReport[];
}

export interface DocsReport {
  scannedAt: number;
  durationMs: number;
  baseline: boolean;
  summary: {
    totalPages: number;
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
    failed: number;
  };
  addedPages: DocsPageRef[];
  removedPages: DocsPageRef[];
  changedPages: ChangedPageReport[];
  /** 修改页面过多时明细只展示前 N 个，这里给出被省略明细的页数（总数仍在 summary.changed） */
  omittedChangedDetails?: number;
  failedPages: Array<{ url: string; error: string }>;
  truncated?: boolean;
}

export interface DocsWatchJob {
  running: boolean;
  phase: 'idle' | 'discovering' | 'fetching' | 'diffing' | 'done' | 'error';
  startedAt: number;
  finishedAt: number;
  total: number;
  done: number;
  failed: number;
  current: string;
  message: string;
}

/* ────────────────────────── 最小 HTML 解析器 ────────────────────────── */

interface HtmlNode {
  type: 'element' | 'text';
  tag?: string;
  attrs?: Record<string, string>;
  children?: HtmlNode[];
  text?: string;
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const RAW_SKIP_TAGS = new Set(['script', 'style', 'svg', 'noscript', 'template']);
const BLOCK_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'pre', 'blockquote', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'figure', 'figcaption',
  'details', 'summary', 'dl', 'dt', 'dd', 'hr',
]);
const SKIP_CLASSES = new Set([
  'header-anchor', 'line-numbers-wrapper', 'line-numbers', 'line-number', 'copy', 'table-of-contents',
]);

function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body: string) => {
    switch (body) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'nbsp': return ' ';
      default: break;
    }
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return m; }
      }
    }
    return m;
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

/** 把一段 HTML 解析成简单节点树（只支持文档站生成的规范 HTML） */
function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { type: 'element', tag: '#root', attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  const tagRe = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    if (m[1]) {
      const tag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      if (RAW_SKIP_TAGS.has(tag)) {
        const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
        const cm = closeRe.exec(html.slice(tagRe.lastIndex));
        if (cm) tagRe.lastIndex += cm.index + cm[0].length;
        continue;
      }
      const node: HtmlNode = { type: 'element', tag, attrs: parseAttrs(m[3] || ''), children: [] };
      stack[stack.length - 1].children!.push(node);
      if (!VOID_TAGS.has(tag) && m[4] !== '/') stack.push(node);
      continue;
    }
    if (m[5]) {
      stack[stack.length - 1].children!.push({ type: 'text', text: m[5] });
    }
  }
  return root;
}

function classOf(node: HtmlNode): string {
  return node.attrs?.class || '';
}

function isSkipped(node: HtmlNode): boolean {
  if (node.type !== 'element') return false;
  if (node.tag && RAW_SKIP_TAGS.has(node.tag)) return true;
  if (node.tag === 'button') return true;
  const cls = classOf(node).split(/\s+/).filter(Boolean);
  return cls.some((c) => SKIP_CLASSES.has(c));
}

/** 迭代式取纯文本：不递归，深层畸形嵌套也不会栈溢出（保持文档顺序） */
function collectRawText(root: HtmlNode, keepBr = false): string {
  const parts: string[] = [];
  const stack: HtmlNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'text') {
      parts.push(node.text || '');
      continue;
    }
    if (isSkipped(node)) continue;
    if (node.tag === 'br') {
      parts.push(keepBr ? '\n' : ' ');
      continue;
    }
    const children = node.children || [];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return parts.join('');
}

function normInline(raw: string): string {
  return decodeEntities(raw)
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    // 中文之间的排版空白不承载语义（HTML 换行/模板缩进会产生），去掉可避免格式化抖动误报
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .trim();
}

/** 文档静态资源带上站点版本号（/-/v1.55.1/assets/img/...）；版本升级不代表内容变化，归一成 vX */
function normalizeAssetUrl(url: string): string {
  return url.replace(/(\/-\/)v\d+(?:\.\d+)*(\/)/g, '$1vX$2');
}

/**
 * 行内标记序列化（未解码实体，交给 normInline 统一处理）：
 * - 文本原样拼接
 * - <a href> 非页内锚点时输出 `[文本](href)`：链接目标变了也能检测到
 * - <img> 输出 `![alt](src)`（跳过 emoji 图标）：文档配图换了能检测到
 * - header-anchor / 行号 / 按钮等跳过
 */
function inlineRawMarkup(node: HtmlNode, depth = 0): string {
  if (node.type === 'text') return node.text || '';
  if (isSkipped(node)) return '';
  // 防御性上限：极端深层行内嵌套退化为纯文本，避免递归栈溢出
  if (depth > MAX_HTML_DEPTH) return collectRawText(node);
  const tag = node.tag || '';
  if (tag === 'br') return ' ';
  if (tag === 'img') {
    const cls = classOf(node).split(/\s+/).filter(Boolean);
    if (cls.includes('emoji')) return '';
    const alt = node.attrs?.alt || '';
    const src = normalizeAssetUrl(node.attrs?.src || '');
    if (!src) return alt;
    return `![${alt}](${src})`;
  }
  if (tag === 'a') {
    const text = (node.children || []).map((c) => inlineRawMarkup(c, depth + 1)).join('');
    const href = node.attrs?.href || '';
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return text;
    const url = normalizeAssetUrl(href);
    return text ? `[${text}](${url})` : `(${url})`;
  }
  return (node.children || []).map((c) => inlineRawMarkup(c, depth + 1)).join('');
}

function inlineText(node: HtmlNode): string {
  return normInline(inlineRawMarkup(node));
}

function preText(node: HtmlNode): string {
  const raw = decodeEntities(collectRawText(node, true)).replace(/\r\n?/g, '\n');
  const lines = raw.split('\n').map((l) => l.replace(/[ \t]+$/g, ''));
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === '' && out.length && out[out.length - 1] === '') continue;
    out.push(line);
  }
  return out.join('\n');
}

function collectNodes(node: HtmlNode, tag: string, out: HtmlNode[], depth = 0): void {
  if (node.type !== 'element' || isSkipped(node)) return;
  if (depth > MAX_HTML_DEPTH * 2) return;
  if (node.tag === tag) {
    out.push(node);
    return;
  }
  for (const child of node.children || []) collectNodes(child, tag, out, depth + 1);
}

interface SectionCollector {
  pushLine: (line: string) => void;
  startSection: (level: number, heading: string) => void;
}

function handleTable(node: HtmlNode, ctx: SectionCollector): void {
  const rows: HtmlNode[] = [];
  collectNodes(node, 'tr', rows);
  for (const row of rows) {
    const cells = (row.children || []).filter((c) => c.type === 'element' && (c.tag === 'th' || c.tag === 'td'));
    if (cells.length === 0) continue;
    const texts = cells.map((c) => inlineText(c));
    if (texts.every((t) => !t)) continue;
    ctx.pushLine(`| ${texts.join(' | ')} |`);
  }
}

function handleLi(li: HtmlNode, ctx: SectionCollector, depth: number, level = 0): void {
  let own = '';
  for (const child of li.children || []) {
    if (child.type === 'text') { own += child.text || ''; continue; }
    if (child.tag === 'ul' || child.tag === 'ol' || child.tag === 'pre' || child.tag === 'table') continue;
    if (isSkipped(child)) continue;
    own += inlineRawMarkup(child);
  }
  const text = normInline(own);
  if (text) ctx.pushLine(`${'  '.repeat(depth)}- ${text}`);
  for (const child of li.children || []) {
    if (child.type !== 'element' || isSkipped(child)) continue;
    if (child.tag === 'ul' || child.tag === 'ol') handleBlock(child, ctx, depth + 1, level + 1);
    else if (child.tag === 'pre' || child.tag === 'table') handleBlock(child, ctx, depth, level + 1);
  }
}

function handleBlock(node: HtmlNode, ctx: SectionCollector, depth: number, level = 0): void {
  if (node.type !== 'element' || isSkipped(node)) return;
  // 防御性上限：文档模板就算出现极深嵌套，也只把超出部分折叠成文本行，不递归爆栈、不抛错
  if (level > MAX_HTML_DEPTH) {
    const text = normInline(collectRawText(node));
    if (text) ctx.pushLine(text);
    return;
  }
  const tag = node.tag || '';
  if (/^h[1-6]$/.test(tag)) {
    const heading = inlineText(node);
    if (heading) ctx.startSection(Number(tag[1]), heading);
    return;
  }
  if (tag === 'p') {
    const text = inlineText(node);
    if (text) ctx.pushLine(text);
    return;
  }
  if (tag === 'ul' || tag === 'ol') {
    for (const li of node.children || []) {
      if (li.type === 'element' && li.tag === 'li') handleLi(li, ctx, depth, level);
    }
    return;
  }
  if (tag === 'li') {
    handleLi(node, ctx, depth, level);
    return;
  }
  if (tag === 'table') {
    handleTable(node, ctx);
    return;
  }
  if (tag === 'pre') {
    const code = preText(node);
    if (!code) return;
    for (const line of code.split('\n')) {
      ctx.pushLine(line.trim() === '' ? '' : `    ${line}`);
    }
    return;
  }
  if (tag === 'blockquote') {
    const lines: string[] = [];
    walkBlocks(node.children || [], { pushLine: (l) => lines.push(l), startSection: () => undefined }, depth, level + 1);
    for (const line of lines) if (line) ctx.pushLine(`> ${line}`);
    return;
  }
  if (tag === 'hr') return;
  if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main' || tag === 'header'
    || tag === 'footer' || tag === 'aside' || tag === 'figure' || tag === 'figcaption' || tag === 'details'
    || tag === 'summary' || tag === 'dl' || tag === 'dt' || tag === 'dd') {
    walkBlocks(node.children || [], ctx, depth, level + 1);
    return;
  }
  // 块级位置出现的其他元素：按行内文本处理
  const text = inlineText(node);
  if (text) ctx.pushLine(text);
}

function walkBlocks(children: HtmlNode[], ctx: SectionCollector, depth: number, level = 0): void {
  let buf = '';
  const flush = () => {
    if (!buf) return;
    const s = normInline(buf);
    buf = '';
    if (s) ctx.pushLine(s);
  };
  for (const child of children) {
    if (child.type === 'text') {
      buf += child.text || '';
      continue;
    }
    if (isSkipped(child)) continue;
    const tag = child.tag || '';
    if (tag === 'br') {
      buf += ' ';
      continue;
    }
    if (!BLOCK_TAGS.has(tag)) {
      buf += inlineRawMarkup(child);
      continue;
    }
    flush();
    handleBlock(child, ctx, depth, level + 1);
  }
  flush();
}

function findFirstByClass(node: HtmlNode, className: string): HtmlNode | null {
  if (node.type !== 'element') return null;
  if (classOf(node).split(/\s+/).includes(className)) return node;
  for (const child of node.children || []) {
    const hit = findFirstByClass(child, className);
    if (hit) return hit;
  }
  return null;
}

function extractTitleFromHtml(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return '';
  return normInline(m[1]).replace(/\s*\|\s*QQ\s*机器人官方文档\s*$/i, '').trim();
}

/** 从整页 HTML 提取规范化 sections；找不到正文容器时返回 null */
export function extractDocSections(html: string): { title: string; sections: DocSection[] } | null {
  // 先剥掉脚本/样式：正文里若出现内联 script 且字符串中包含 "</main>"，
  // 直接正则截 <main> 会被提前截断导致正文丢一半。官方页面脚本都在正文外，剥离无副作用。
  const cleanedHtml = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  const mainMatch = /<main[^>]*>([\s\S]*?)<\/main>/i.exec(cleanedHtml);
  const scopeHtml = mainMatch ? mainMatch[1] : cleanedHtml;
  const tree = parseHtml(scopeHtml);
  const content = findFirstByClass(tree, 'theme-default-content') || findFirstByClass(tree, 'content__default');
  if (!content) return null;

  const sections: DocSection[] = [];
  let current: DocSection | null = null;
  const ensure = (): DocSection => {
    if (!current) {
      current = { level: 0, heading: '', lines: [] };
      sections.push(current);
    }
    return current;
  };
  const ctx: SectionCollector = {
    pushLine(line: string) {
      if (line === '') {
        const s = ensure();
        if (s.lines.length && s.lines[s.lines.length - 1] !== '') s.lines.push('');
        return;
      }
      ensure().lines.push(line);
    },
    startSection(level: number, heading: string) {
      current = { level, heading, lines: [] };
      sections.push(current);
    },
  };
  walkBlocks(content.children || [], ctx, 0);

  // 去掉空 section 与末尾空行；全部为空视为解析异常
  const cleaned: DocSection[] = [];
  for (const s of sections) {
    const lines = [...s.lines];
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (s.heading || lines.length) cleaned.push({ level: s.level, heading: s.heading, lines });
  }
  if (cleaned.length === 0) return null;
  const title = cleaned.find((s) => s.level === 1 && s.heading)?.heading || extractTitleFromHtml(html);
  return { title, sections: cleaned };
}

export function hashSections(sections: DocSection[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(sections)).digest('hex');
}

/* ────────────────────────── 行级 / section 级 diff ────────────────────────── */

export function diffLines(oldLines: string[], newLines: string[]): { added: string[]; removed: string[] } {
  const a = oldLines;
  const b = newLines;
  const n = a.length;
  const m = b.length;
  if (n === 0) return { added: [...b], removed: [] };
  if (m === 0) return { added: [], removed: [...a] };
  if (n * m > 6_000_000) {
    const aSet = new Set(a);
    const bSet = new Set(b);
    return { added: b.filter((l) => !aSet.has(l)), removed: a.filter((l) => !bSet.has(l)) };
  }
  const dp = new Uint32Array((n + 1) * (m + 1));
  const cols = m + 1;
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * cols + j] = a[i] === b[j]
        ? dp[(i + 1) * cols + (j + 1)] + 1
        : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      removed.push(a[i]);
      i += 1;
    } else {
      added.push(b[j]);
      j += 1;
    }
  }
  while (i < n) { removed.push(a[i]); i += 1; }
  while (j < m) { added.push(b[j]); j += 1; }
  return { added, removed };
}

/**
 * 为每个 section 计算稳定身份：父级标题路径 + 本级标题（同一父级下同名章节再加序号）。
 * 只按「级别+标题」匹配时，文档里大量重复的「示例」「请求参数」会按出现顺序硬配，
 * 一旦中间插入/删除一个同名章节，后面全部错位；带上父级路径后各归其位。
 */
export function sectionIdentity(sections: DocSection[]): Array<{ key: string; base: string; path: string }> {
  const stack: Array<{ level: number; heading: string }> = [];
  const used = new Map<string, number>();
  return sections.map((s) => {
    const level = s.level || 0;
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    const path = stack.map((x) => x.heading).filter(Boolean).join(' > ');
    const base = `${level}|${path}|${s.heading}`;
    const occ = (used.get(base) || 0) + 1;
    used.set(base, occ);
    if (level > 0) stack.push({ level, heading: s.heading });
    return { key: occ > 1 ? `${base}#${occ}` : base, base, path };
  });
}

/** 行集合相似度（Jaccard）；用于同名重复章节按内容配对，而不是死板按出现顺序 */
function linesSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let both = 0;
  for (const line of setA) if (setB.has(line)) both += 1;
  const union = setA.size + setB.size - both;
  return union === 0 ? 1 : both / union;
}

/**
 * 同一身份（同父级、同级、同标题）下的章节配对：
 * - 先按行内容相似度贪心匹配（内容相同的优先成对）
 * - 剩下没配上的按出现顺序两两配对（视为章节被改写，报 changed 而不是删除+新增）
 * - 多出来的旧章节记为删除，多出来的新章节记为新增
 * 这样删掉/插入同名兄弟章节时，后面的同名章节会按内容认回原位，不会整体错位成「删一节+加一节」。
 */
export function matchSectionGroup(
  oldLines: string[][],
  newLines: string[][],
): Array<[newIndex: number, oldIndex: number]> {
  const n = oldLines.length;
  const m = newLines.length;
  const pairs: Array<[number, number]> = [];
  if (n === 0 || m === 0) return pairs;
  const usedOld = new Array<boolean>(n).fill(false);
  const usedNew = new Array<boolean>(m).fill(false);
  const candidates: Array<{ ni: number; oi: number; score: number; dist: number }> = [];
  for (let ni = 0; ni < m; ni += 1) {
    for (let oi = 0; oi < n; oi += 1) {
      const score = linesSimilarity(oldLines[oi], newLines[ni]);
      if (score > 0) candidates.push({ ni, oi, score, dist: Math.abs(ni - oi) });
    }
  }
  candidates.sort((x, y) => (y.score - x.score) || (x.dist - y.dist) || (x.ni - y.ni) || (x.oi - y.oi));
  for (const c of candidates) {
    if (usedNew[c.ni] || usedOld[c.oi]) continue;
    usedNew[c.ni] = true;
    usedOld[c.oi] = true;
    pairs.push([c.ni, c.oi]);
  }
  const restNew: number[] = [];
  const restOld: number[] = [];
  for (let ni = 0; ni < m; ni += 1) if (!usedNew[ni]) restNew.push(ni);
  for (let oi = 0; oi < n; oi += 1) if (!usedOld[oi]) restOld.push(oi);
  const zip = Math.min(restNew.length, restOld.length);
  for (let k = 0; k < zip; k += 1) pairs.push([restNew[k], restOld[k]]);
  return pairs;
}

export function diffPageSections(oldSections: DocSection[], newSections: DocSection[]): {
  addedSections: AddedSectionReport[];
  removedSections: AddedSectionReport[];
  changedSections: ChangedSectionReport[];
} {
  const capLines = (lines: string[], budget: { left: number }): { lines: string[]; truncated: boolean } => {
    const clip = (line: string): string => (
      line.length > MAX_REPORT_LINE_CHARS ? `${line.slice(0, MAX_REPORT_LINE_CHARS)}…` : line
    );
    const limit = Math.min(MAX_SECTION_REPORT_LINES, Math.max(0, budget.left));
    if (lines.length <= limit) {
      budget.left -= lines.length;
      return { lines: lines.map(clip), truncated: false };
    }
    budget.left = 0;
    return { lines: lines.slice(0, limit).map(clip), truncated: true };
  };
  const budget = { left: MAX_PAGE_REPORT_LINES };

  const oldIds = sectionIdentity(oldSections);
  const newIds = sectionIdentity(newSections);
  const oldGroups = new Map<string, Array<{ section: DocSection; order: number }>>();
  const newGroups = new Map<string, Array<{ section: DocSection; order: number }>>();
  oldSections.forEach((section, i) => {
    const base = oldIds[i].base;
    const list = oldGroups.get(base);
    if (list) list.push({ section, order: i });
    else oldGroups.set(base, [{ section, order: i }]);
  });
  newSections.forEach((section, i) => {
    const base = newIds[i].base;
    const list = newGroups.get(base);
    if (list) list.push({ section, order: i });
    else newGroups.set(base, [{ section, order: i }]);
  });

  // newIndex -> oldIndex
  const matchMap = new Map<number, number>();
  const matchedOld = new Set<number>();
  for (const [base, newList] of newGroups) {
    const oldList = oldGroups.get(base) || [];
    if (oldList.length === 0) continue;
    const pairs = matchSectionGroup(
      oldList.map((e) => e.section.lines),
      newList.map((e) => e.section.lines),
    );
    for (const [ni, oi] of pairs) {
      matchMap.set(newList[ni].order, oldList[oi].order);
      matchedOld.add(oldList[oi].order);
    }
  }

  const addedSections: AddedSectionReport[] = [];
  const removedSections: AddedSectionReport[] = [];
  const changedSections: ChangedSectionReport[] = [];

  newSections.forEach((next, i) => {
    const id = newIds[i];
    const oldIndex = matchMap.get(i);
    if (oldIndex === undefined) {
      const capped = capLines(next.lines, budget);
      addedSections.push({
        level: next.level,
        heading: next.heading,
        ...(id.path ? { path: id.path } : {}),
        lines: capped.lines,
        ...(capped.truncated ? { truncatedLines: true } : {}),
      });
      return;
    }
    const prev = oldSections[oldIndex];
    const d = diffLines(prev.lines, next.lines);
    if (d.added.length === 0 && d.removed.length === 0) return;
    const addedCap = capLines(d.added, budget);
    const removedCap = capLines(d.removed, budget);
    changedSections.push({
      level: next.level,
      heading: next.heading,
      ...(id.path ? { path: id.path } : {}),
      added: addedCap.lines,
      removed: removedCap.lines,
      ...(addedCap.truncated || removedCap.truncated ? { truncatedLines: true } : {}),
    });
  });
  oldSections.forEach((s, i) => {
    if (matchedOld.has(i)) return;
    const capped = capLines(s.lines, budget);
    removedSections.push({
      level: s.level,
      heading: s.heading,
      ...(oldIds[i].path ? { path: oldIds[i].path } : {}),
      lines: capped.lines,
      ...(capped.truncated ? { truncatedLines: true } : {}),
    });
  });
  return { addedSections, removedSections, changedSections };
}

/** 修改页面过多时只展开前 N 个的明细，避免整站模板改版时报告/页面卡死；总数仍计入 summary.changed */
export function sliceChangedPageDetails<T>(pages: T[]): { detailed: T[]; omitted: number } {
  const detailed = pages.slice(0, MAX_CHANGED_PAGE_DETAILS);
  return { detailed, omitted: pages.length - detailed.length };
}

/* ────────────────────────── 抓取 ────────────────────────── */

function decodeXmlEntities(s: string): string {
  return decodeEntities(s);
}

async function fetchText(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<{ status: number; text: string; finalUrl: string }> {
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': 'kakake-qq-docs-watch/1.0 (+local tool; snapshot diff)',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
  });
  const text = await res.text();
  return { status: res.status, text, finalUrl: res.url || url };
}

/**
 * 官方 wiki 对不存在的路径会 302 回 api-v2 首页并返回 200 首页正文（SPA/兜底路由）。
 * 只看 HTTP 状态会把「已下线页面」误当成「页面还在、只是内容变成首页」——
 * 所以必须比较请求地址与跟随重定向后的最终地址（忽略尾部斜杠差异）。
 */
export function isRedirectedDoc(originalUrl: string, finalUrl: string): boolean {
  try {
    const a = new URL(originalUrl);
    const b = new URL(finalUrl);
    const norm = (p: string): string => p.replace(/\/+$/g, '') || '/';
    return a.hostname !== b.hostname || norm(a.pathname) !== norm(b.pathname);
  } catch {
    return true;
  }
}

class DocsHttpError extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = 'DocsHttpError';
    this.status = status;
  }
}

class DocsGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocsGoneError';
  }
}

async function fetchTextWithRetry(url: string): Promise<{ text: string; finalUrl: string }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt += 1) {
    try {
      const r = await fetchText(url);
      if (r.status >= 200 && r.status < 300) return { text: r.text, finalUrl: r.finalUrl };
      lastError = new DocsHttpError(r.status);
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) break;
    } catch (e) {
      lastError = e;
    }
    if (attempt < FETCH_RETRIES) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 从官方 sitemap 发现 api-v2 全部页面 */
export function isSitemapShrinkSuspicious(prevCount: number, sitemapCount: number): boolean {
  return prevCount >= 20 && sitemapCount < prevCount * 0.5;
}

/**
 * 大面积「下线」保护：若一次扫描把超过一半的原有页面判成 404/重定向，
 * 更可能是整站被临时重定向或站点故障，而不是官方真删了一半文档。
 * 这种情况下中止本次检测、保留旧快照，避免把快照清空。
 */
export function isRemovalWaveSuspicious(prevCount: number, removedCount: number): boolean {
  return prevCount >= 20 && removedCount > prevCount * 0.5;
}

export async function discoverDocsUrls(): Promise<string[]> {
  const { status, text } = await fetchText(SITEMAP_URL, 30_000);
  if (status < 200 || status >= 300) throw new Error(`sitemap 请求失败（HTTP ${status}）`);
  const urls = new Set<string>([DOCS_ROOT]);
  for (const m of text.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)) {
    const loc = decodeXmlEntities(m[1]).trim();
    let normalized: string;
    try {
      const u = new URL(loc);
      // 按解析后的协议 / 主机 / 路径判断，不依赖原始字符串大小写或前缀写法
      if (u.protocol !== 'https:' || u.hostname !== 'bot.q.qq.com' || u.port) continue;
      if (!u.pathname.startsWith('/wiki/develop/api-v2/')) continue;
      if (u.username || u.password) continue;
      u.hash = '';
      normalized = u.toString();
    } catch { continue; }
    urls.add(normalized);
    if (urls.size > MAX_DISCOVERED_PAGES) {
      throw new Error(`sitemap 页面数超过上限 ${MAX_DISCOVERED_PAGES}，已中止本次检测`);
    }
  }
  return [...urls].sort();
}

/* ────────────────────────── 快照 / 报告存储 ────────────────────────── */

function readSnapshot(): DocsSnapshot | null {
  const snap = readJsonSafe<DocsSnapshot | null>(SNAPSHOT_FILE, null, { label: 'qq-docs-watch/snapshot.json' });
  if (!snap || snap.version !== SNAPSHOT_VERSION || snap.parserVersion !== PARSER_VERSION || !snap.pages) return null;
  return snap;
}

function readMeta(): DocsMeta | null {
  return readJsonSafe<DocsMeta | null>(META_FILE, null, { label: 'qq-docs-watch/meta.json' });
}

function isValidReport(r: unknown): r is DocsReport {
  if (!r || typeof r !== 'object') return false;
  const o = r as Partial<DocsReport>;
  if (typeof o.scannedAt !== 'number' || !o.summary || typeof o.summary !== 'object') return false;
  return Array.isArray(o.addedPages) && Array.isArray(o.removedPages)
    && Array.isArray(o.changedPages) && Array.isArray(o.failedPages)
    && typeof o.summary.added === 'number' && typeof o.summary.removed === 'number'
    && typeof o.summary.changed === 'number';
}

/** 报告是否包含实际变更（基线报告与零变更报告都不算） */
export function reportHasChanges(r: DocsReport | null | undefined): boolean {
  if (!r || r.baseline) return false;
  return r.summary.added + r.summary.removed + r.summary.changed > 0;
}

/** 把有变更的报告追加进历史（最新在前、按 scannedAt 去重、限制条数）；零变更扫描原样返回历史 */
export function appendChangeHistory(
  history: DocsReport[],
  report: DocsReport,
  max = MAX_HISTORY_ENTRIES,
): DocsReport[] {
  if (!reportHasChanges(report)) return history;
  if (history.some((e) => e.scannedAt === report.scannedAt)) return history;
  return [report, ...history].sort((a, b) => b.scannedAt - a.scannedAt).slice(0, max);
}

function readLastReport(): DocsReport | null {
  const raw = readJsonSafe<DocsReport | null>(REPORT_FILE, null, { label: 'qq-docs-watch/last-report.json' });
  return isValidReport(raw) ? raw : null;
}

function readHistory(): DocsReport[] {
  const file = readJsonSafe<Partial<DocsHistoryFile> | null>(HISTORY_FILE, null, {
    label: 'qq-docs-watch/history.json',
  });
  if (!file || !Array.isArray(file.entries)) return [];
  return file.entries.filter(isValidReport).slice(0, MAX_HISTORY_ENTRIES);
}

/**
 * 读取历史记录；旧版本只有 last-report.json，若里面是一份有变更的报告，
 * 而历史里还没有它，就把它补进历史，避免升级时丢掉已有记录。
 */
function readHistoryWithLegacy(): DocsReport[] {
  const history = readHistory();
  const last = readLastReport();
  if (reportHasChanges(last) && !history.some((e) => e.scannedAt === last!.scannedAt)) {
    return appendChangeHistory(history, last!);
  }
  return history;
}

function writeHistory(entries: DocsReport[]): void {
  const file: DocsHistoryFile = { version: 1, entries: entries.slice(0, MAX_HISTORY_ENTRIES) };
  writeJsonFile(HISTORY_FILE, file);
}

function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, data, { indent: null, trailingNewline: true });
}

/* ────────────────────────── 扫描任务 ────────────────────────── */

let job: DocsWatchJob = {
  running: false,
  phase: 'idle',
  startedAt: 0,
  finishedAt: 0,
  total: 0,
  done: 0,
  failed: 0,
  current: '',
  message: '',
};

export function getQqDocsWatchState() {
  const meta = readMeta();
  return {
    ok: true,
    job: { ...job },
    report: readLastReport(),
    history: readHistoryWithLegacy(),
    baseline: meta ? { scannedAt: meta.scannedAt, pageCount: meta.pageCount } : null,
  };
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'TimeoutError') return '请求超时';
    return e.message || e.name;
  }
  return String(e);
}

async function runScan(): Promise<void> {
  const startedAt = Date.now();
  const dir = WATCH_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const prev = readSnapshot();

  job.phase = 'discovering';
  job.message = '正在从官方 sitemap 发现文档页面…';
  let sitemapUrls: string[];
  try {
    sitemapUrls = await discoverDocsUrls();
  } catch (e) {
    throw new Error(`发现文档页面失败：${errorMessage(e)}`);
  }
  const prevKeys = prev ? Object.keys(prev.pages) : [];
  // 防误报：官方 sitemap 偶尔可能返回残缺列表；页面数断崖式减少时中止本次检测，保留旧快照
  if (isSitemapShrinkSuspicious(prevKeys.length, sitemapUrls.length)) {
    throw new Error(`官方 sitemap 页面数异常减少（${sitemapUrls.length}/${prevKeys.length}），已中止本次检测以避免误报下线`);
  }
  // 抓取集合 = sitemap 页面 ∪ 旧快照页面：
  // - sitemap 漏掉的旧页仍会被复查，不会误报为下线
  // - 是否下线以实际抓取返回 404/410 为准，而不是只看 sitemap 是否还列着
  const urls = [...new Set([...sitemapUrls, ...prevKeys])].sort();
  job.total = urls.length;
  job.done = 0;
  job.failed = 0;
  job.phase = 'fetching';
  job.message = `抓取文档页面 0/${urls.length}`;

  type Outcome =
    | { url: string; ok: true; title: string; sections: DocSection[] }
    | { url: string; ok: false; gone: boolean; error: string };
  const outcomes = new Map<string, Outcome>();
  let cursor = 0;
  let doneCount = 0;
  const worker = async () => {
    for (;;) {
      const at = cursor;
      cursor += 1;
      if (at >= urls.length) return;
      const url = urls[at];
      job.current = url;
      try {
        const fetched = await fetchTextWithRetry(url);
        if (isRedirectedDoc(url, fetched.finalUrl)) {
          throw new DocsGoneError(`页面已重定向到 ${new URL(fetched.finalUrl).pathname}`);
        }
        const doc = extractDocSections(fetched.text);
        if (!doc) {
          outcomes.set(url, { url, ok: false, gone: false, error: '正文提取失败（页面结构可能已改版）' });
          job.failed += 1;
        } else {
          outcomes.set(url, { url, ok: true, title: doc.title, sections: doc.sections });
        }
      } catch (e) {
        const gone = e instanceof DocsGoneError
          || (e instanceof DocsHttpError && (e.status === 404 || e.status === 410));
        outcomes.set(url, { url, ok: false, gone, error: errorMessage(e) });
        // 已确认下线的页面不算抓取失败；进度里的失败数只反映网络/解析异常
        if (!gone) job.failed += 1;
      } finally {
        doneCount += 1;
        job.done = doneCount;
        job.message = `抓取文档页面 ${doneCount}/${urls.length}`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, urls.length) }, () => worker()));

  job.phase = 'diffing';
  job.message = '正在对比快照并生成报告…';

  const baseline = !prev || !prev.pages || Object.keys(prev.pages).length === 0;
  const newPages: Record<string, DocPageSnapshot> = {};
  const addedPages: DocsPageRef[] = [];
  const changedPages: ChangedPageReport[] = [];
  const removedPages: DocsPageRef[] = [];
  const failedPages: Array<{ url: string; error: string }> = [];
  let unchanged = 0;

  for (const url of urls) {
    const out = outcomes.get(url);
    if (!out || !out.ok) {
      const err = out && !out.ok ? out.error : '未知错误';
      const prevPage = prev?.pages?.[url];
      if (out && !out.ok && out.gone) {
        // 官方明确返回 404/410：旧快照里存在的页面才算本次下线；新页面 404 归入失败列表
        if (prevPage) {
          removedPages.push({ key: url, url, title: prevPage.title, sectionCount: prevPage.sections.length });
        } else {
          failedPages.push({ url, error: err });
        }
        continue;
      }
      failedPages.push({ url, error: err });
      // 抓取失败不视为删除：有旧快照就沿用，避免把网络抖动误报成文档下线
      if (prevPage) newPages[url] = prevPage;
      continue;
    }
    const hash = hashSections(out.sections);
    const snap: DocPageSnapshot = { url, title: out.title, hash, sections: out.sections };
    newPages[url] = snap;
    const old = prev?.pages?.[url];
    if (baseline) continue;
    if (!old) {
      addedPages.push({ key: url, url, title: out.title, sectionCount: out.sections.length });
      continue;
    }
    if (old.hash === hash) {
      unchanged += 1;
      continue;
    }
    const diff = diffPageSections(old.sections, out.sections);
    changedPages.push({
      key: url,
      url,
      title: out.title || old.title,
      ...diff,
    });
  }

  // 异常下线潮保护：官方整站临时重定向/故障时不要把快照清空，保留旧快照等下次复查
  if (isRemovalWaveSuspicious(prevKeys.length, removedPages.length)) {
    throw new Error(
      `检测到 ${removedPages.length}/${prevKeys.length} 个页面同时下线（超过一半），疑似整站临时重定向或站点故障，已中止本次检测并保留旧快照`,
    );
  }

  addedPages.sort((a, b) => a.url.localeCompare(b.url));
  removedPages.sort((a, b) => a.url.localeCompare(b.url));
  changedPages.sort((a, b) => a.url.localeCompare(b.url));
  failedPages.sort((a, b) => a.url.localeCompare(b.url));

  const scannedAt = Date.now();
  const snapshot: DocsSnapshot = {
    version: SNAPSHOT_VERSION,
    parserVersion: PARSER_VERSION,
    scannedAt,
    sitemapUrl: SITEMAP_URL,
    pages: newPages,
  };
  const meta: DocsMeta = {
    parserVersion: PARSER_VERSION,
    scannedAt,
    pageCount: Object.keys(newPages).length,
    sitemapUrl: SITEMAP_URL,
  };

  const totalAdded = baseline ? 0 : addedPages.length;
  const totalRemoved = removedPages.length;
  const totalChanged = changedPages.length;
  const { detailed: detailedChangedPages, omitted: omittedChangedDetails } = sliceChangedPageDetails(changedPages);
  const report: DocsReport = {
    scannedAt,
    durationMs: scannedAt - startedAt,
    baseline,
    summary: {
      totalPages: Object.keys(newPages).length,
      added: totalAdded,
      removed: totalRemoved,
      changed: totalChanged,
      unchanged,
      failed: failedPages.length,
    },
    addedPages: baseline ? [] : addedPages,
    removedPages,
    changedPages: baseline ? [] : detailedChangedPages,
    ...(omittedChangedDetails > 0 ? { omittedChangedDetails } : {}),
    failedPages,
    ...(omittedChangedDetails > 0
      || detailedChangedPages.some((p) => [...p.addedSections, ...p.removedSections, ...p.changedSections].some((s) => s.truncatedLines))
      ? { truncated: true }
      : {}),
  };
  // 写入顺序：先归档变更报告，再写本次报告，最后推进快照。
  // 任何一步中途失败都不会把「已检测到的变更」弄丢（最坏是下次重扫再报一次）。
  const history = appendChangeHistory(readHistoryWithLegacy(), report);
  if (reportHasChanges(report)) writeHistory(history);
  writeJsonFile(REPORT_FILE, report);
  writeJsonFile(SNAPSHOT_FILE, snapshot);
  writeJsonFile(META_FILE, meta);

  job.finishedAt = Date.now();
  job.phase = 'done';
  job.current = '';
  const summary = baseline
    ? `基线已建立：共 ${report.summary.totalPages} 页${failedPages.length ? `，失败 ${failedPages.length} 页` : ''}`
    : `检测完成：新增 ${totalAdded} 页 · 删除 ${totalRemoved} 页 · 修改 ${totalChanged} 页${failedPages.length ? ` · 失败 ${failedPages.length} 页` : ''}`;
  job.message = summary;
}

export function startQqDocsWatchScan(): { ok: boolean; started: boolean; job: DocsWatchJob; message?: string } {
  if (job.running) {
    return { ok: true, started: false, job: { ...job }, message: '已有检测任务正在进行' };
  }
  job = {
    running: true,
    phase: 'discovering',
    startedAt: Date.now(),
    finishedAt: 0,
    total: 0,
    done: 0,
    failed: 0,
    current: '',
    message: '准备开始检测…',
  };
  void runScan()
    .then(() => {
      job.running = false;
    })
    .catch((e) => {
      job.running = false;
      job.finishedAt = Date.now();
      job.phase = 'error';
      job.current = '';
      job.message = errorMessage(e);
    });
  return { ok: true, started: true, job: { ...job } };
}

// 仅测试用：把提取/归一化工具暴露出来
export const __testing = { parseHtml, walkBlocks, normInline, decodeEntities };
