/**
 * JSON/XML 编辑器界面的纯逻辑：行号栏尺寸与折叠状态。
 * 抽离出来是为了可测试，并保证高亮层、行号层、textarea 三层使用完全一致的尺寸与状态。
 */

import type { FoldLine } from './json-xml-fold.js';

/** 行号栏里除数字之外固定占用的宽度：折叠箭头槽 + 与正文的间距（px） */
export const GUTTER_EXTRA_PX = 28;

export interface GutterMetrics {
  /** 行号需要的数字位数，至少 1 */
  digits: number;
  /** 直接用于 CSS width / padding-left 的表达式 */
  widthCss: string;
}

/**
 * 按行数决定行号栏宽度：100 行只预留 3 位数字，不会按固定 6 位留白。
 * 使用 ch 单位，保证在等宽字体下数字占位与 textarea 完全一致。
 */
export function gutterMetrics(lineCount: number): GutterMetrics {
  const safe = Number.isFinite(lineCount) ? Math.max(1, Math.floor(lineCount)) : 1;
  const digits = String(safe).length;
  return { digits, widthCss: `calc(${digits}ch + ${GUTTER_EXTRA_PX}px)` };
}

/** 点击折叠箭头：新增或移除该行，返回新集合，不修改入参 */
export function toggleFold(collapsed: ReadonlySet<number>, line: number): Set<number> {
  const next = new Set(collapsed);
  if (next.has(line)) next.delete(line);
  else next.add(line);
  return next;
}

/** 根据已折叠起点算出被隐藏的行号集合；非法起点与不可折叠行直接忽略 */
export function foldedHiddenLines(collapsed: ReadonlySet<number>, foldLines: readonly FoldLine[]): Set<number> {
  const hidden = new Set<number>();
  for (const start of collapsed) {
    const f = foldLines[start];
    if (!f?.collapsible || f.foldEnd <= start) continue;
    for (let i = start + 1; i <= f.foldEnd; i++) hidden.add(i);
  }
  return hidden;
}

/** 源行（0 起）被哪个折叠起点隐藏；未被隐藏返回 undefined */
export function foldStartForLine(
  collapsed: ReadonlySet<number>,
  foldLines: readonly FoldLine[],
  sourceLine: number,
): number | undefined {
  let found: number | undefined;
  for (const start of collapsed) {
    const f = foldLines[start];
    if (f?.collapsible && sourceLine > start && sourceLine <= f.foldEnd) {
      // 多层折叠同时覆盖时取最内层，展开它即可露出目标行，外层折叠保持不动
      if (found === undefined || start > found) found = start;
    }
  }
  return found;
}

/** 折叠后的编辑视图：隐藏行真的不在视图文本里，但源文本一字不改 */
export interface FoldView {
  /** textarea 实际显示的文本 */
  text: string;
  /** 完整源文本按行拆分（折叠不删数据） */
  sourceLines: string[];
  /** 视图行下标 → 源行下标 */
  viewToSource: number[];
  /** 源行下标 → 视图行下标；-1 表示当前被折叠隐藏 */
  sourceToView: number[];
}

export function buildFoldView(
  source: string,
  collapsed: ReadonlySet<number>,
  foldLines: readonly FoldLine[],
): FoldView {
  const sourceLines = source.split('\n');
  const hidden = foldedHiddenLines(collapsed, foldLines);
  const viewToSource: number[] = [];
  const sourceToView = new Array<number>(sourceLines.length).fill(-1);
  for (let si = 0; si < sourceLines.length; si++) {
    if (hidden.has(si)) continue;
    sourceToView[si] = viewToSource.length;
    viewToSource.push(si);
  }
  return {
    text: viewToSource.map((si) => sourceLines[si]).join('\n'),
    sourceLines,
    viewToSource,
    sourceToView,
  };
}

/** 校验报错的源行列（均 1 起）映射到视图行列；行被折叠隐藏时返回 null */
export function sourceToViewPosition(
  view: FoldView,
  sourceLine: number,
  sourceColumn: number,
): { line: number; column: number } | null {
  const vi = view.sourceToView[sourceLine - 1];
  if (vi === undefined || vi < 0) return null;
  return { line: vi + 1, column: sourceColumn };
}
