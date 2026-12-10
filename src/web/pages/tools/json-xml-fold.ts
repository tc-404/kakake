/**
 * 折叠范围解析（纯函数）：把格式化后的 JSON / XML 文本按行拆开，
 * 算出每个「容器起始行」折叠时要隐藏到哪一行。界面据此渲染折叠箭头与折叠占位。
 */

import { tokenizeXml, type CodecKind } from './json-xml-codec.js';

export interface FoldLine {
  /** 该行的原始文本（不含换行） */
  text: string;
  /** 层级深度，从 0 起 */
  depth: number;
  /** 该行是否为可折叠容器（对象/数组/元素的起始行） */
  collapsible: boolean;
  /**
   * 折叠本行时要隐藏到的行下标（含）。仅 collapsible 时有效，否则为 -1。
   * 折叠后：隐藏 (lineIndex, foldEnd] 区间的行，并在本行末尾显示占位提示。
   */
  foldEnd: number;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 13 && text.charCodeAt(i + 1) !== 10) starts.push(i + 1);
    else if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: number[], position: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= position) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * 计算折叠信息。
 * - JSON：按 { [ 打开、} ] 闭合的行号配对。
 * - XML：复用校验器的 token 流，CDATA / 注释 / DOCTYPE 里的尖括号不参与配对。
 */
export function buildFoldLines(text: string, kind: CodecKind): FoldLine[] {
  const lines = text.split('\n');
  const result: FoldLine[] = lines.map((line) => ({
    text: line,
    depth: 0,
    collapsible: false,
    foldEnd: -1,
  }));

  const stack: number[] = [];
  const pairs: Array<[number, number]> = [];
  const deltas = new Array<number>(lines.length).fill(0);

  if (kind === 'json') {
    for (let li = 0; li < lines.length; li++) {
      let inStr = false;
      let esc = false;
      for (let i = 0; i < lines[li].length; i++) {
        const c = lines[li][i];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') inStr = true;
        else if (c === '{' || c === '[') {
          stack.push(li);
          deltas[li]++;
        } else if (c === '}' || c === ']') {
          deltas[li]--;
          const open = stack.pop();
          if (open !== undefined) pairs.push([open, li]);
        }
      }
    }
  } else {
    const starts = lineStarts(text);
    const { tokens } = tokenizeXml(text);
    for (const token of tokens) {
      const li = lineAt(starts, token.start);
      if (token.type === 'open') {
        stack.push(li);
        deltas[li]++;
      } else if (token.type === 'close') {
        deltas[li]--;
        const open = stack.pop();
        if (open !== undefined && open < li) pairs.push([open, li]);
      }
    }
  }

  // 配对去重（同一 open 行只保留最大的 foldEnd），写回 foldEnd
  const foldEndByLine = new Map<number, number>();
  for (const [open, close] of pairs) {
    if (open < 0) continue;
    const prev = foldEndByLine.get(open);
    if (prev === undefined || close > prev) foldEndByLine.set(open, close);
  }

  let depth = 0;
  for (let li = 0; li < lines.length; li++) {
    result[li].depth = depth;
    const fe = foldEndByLine.get(li);
    if (fe !== undefined && fe > li) {
      result[li].collapsible = true;
      result[li].foldEnd = fe;
    }
    depth = Math.max(0, depth + deltas[li]);
  }

  return result;
}
