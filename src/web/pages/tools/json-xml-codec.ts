/**
 * JSON / XML 格式化与校验的纯逻辑层。
 *
 * 不依赖 DOM / React：XML 用轻量扫描器做标签配对与缩进，JSON 直接走原生
 * JSON.parse / JSON.stringify。放在 web 目录但不是组件，便于 Node 侧回归测试
 * 直接 import（tsconfig 虽 exclude src/web，测试 import 仍会纳入类型检查，
 * 因此这里只用 ES 标准类型，不碰 document / Node 等 DOM 类型）。
 */

export type CodecKind = 'json' | 'xml';

export interface CodecError {
  message: string;
  /** 从 1 起 */
  line: number;
  /** 从 1 起 */
  column: number;
  /** 从 0 起，字符下标 */
  position: number;
}

export type FormatResult = { ok: true; text: string } | { ok: false; error: CodecError };

export interface FixResult {
  text: string;
  changed: boolean;
}

/** 去掉 UTF-8 BOM，避免它把首个 token 的位置带偏 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 字符下标 → 从 1 起的行列；\r、\n、\r\n 都算换行 */
export function positionToLineCol(text: string, position: number): { line: number; column: number } {
  const end = Math.max(0, Math.min(position, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 /* \n */) {
      line++;
      lineStart = i + 1;
    } else if (code === 13 /* \r */ && text.charCodeAt(i + 1) !== 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}

function codecError(text: string, position: number, message: string): CodecError {
  const safe = Math.max(0, Math.min(position, text.length));
  const { line, column } = positionToLineCol(text, safe);
  return { message, line, column, position: safe };
}

/** 反复剥掉前缀空白与 JSON / XML 注释，看第一个实质字符是什么 */
export function detectKind(input: string): CodecKind {
  let s = stripBom(input).trimStart();
  let prev = '';
  while (s !== prev) {
    prev = s;
    if (s.startsWith('//')) {
      const nl = s.indexOf('\n');
      s = (nl < 0 ? '' : s.slice(nl + 1)).trimStart();
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = (end < 0 ? '' : s.slice(end + 2)).trimStart();
    } else if (s.startsWith('<!--')) {
      const end = s.indexOf('-->');
      s = (end < 0 ? '' : s.slice(end + 3)).trimStart();
    }
  }
  return s.startsWith('<') ? 'xml' : 'json';
}

/* ───────────────────────── JSON ───────────────────────── */

interface ScanFailure {
  position: number;
  message: string;
}

/**
 * JSON 语法扫描器。V8 的报错消息并不总带 position（例如 `[1,,2]` 只说
 * "Unexpected token ','"），按 token 文本反查会指向第一个逗号而不是出错的那个。
 * 这里自己走一遍语法，拿到第一个“无法继续解析”的精确字符位置。
 */
function scanJsonError(text: string): ScanFailure | null {
  let i = 0;
  const len = text.length;
  const fail = (message: string, at = i): ScanFailure => ({ message, position: at });
  const isDigit = (c: string | undefined): boolean => !!c && c >= '0' && c <= '9';
  const skipWs = (): void => {
    while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };

  function parseString(): ScanFailure | null {
    const start = i;
    i++;
    while (i < len) {
      const c = text[i];
      if (c === '"') {
        i++;
        return null;
      }
      if (c === '\\') {
        const slash = i;
        i++;
        const esc = text[i];
        if (esc === undefined) return fail('字符串转义未完成', slash);
        if (esc === 'u') {
          for (let k = 1; k <= 4; k++) {
            const hex = text[i + k];
            if (hex === undefined || !/[0-9a-fA-F]/.test(hex)) {
              return fail('\\u 转义需要 4 位十六进制数字', i + k - 1);
            }
          }
          i += 5;
          continue;
        }
        if ('"\\/bfnrt'.includes(esc)) {
          i++;
          continue;
        }
        return fail(`非法转义 \\${esc}`, slash);
      }
      if (c.charCodeAt(0) < 0x20) return fail('字符串里出现未转义的控制字符', i);
      i++;
    }
    return fail('字符串未闭合', start);
  }

  function parseNumber(): ScanFailure | null {
    const start = i;
    if (text[i] === '-') i++;
    if (i >= len) return fail('数字不完整', start);
    if (text[i] === '0') {
      i++;
    } else if (isDigit(text[i])) {
      while (i < len && isDigit(text[i])) i++;
    } else {
      return fail('数字格式错误', i);
    }
    if (text[i] === '.') {
      i++;
      if (!isDigit(text[i])) return fail('小数点后缺少数字', i);
      while (i < len && isDigit(text[i])) i++;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i++;
      if (text[i] === '+' || text[i] === '-') i++;
      if (!isDigit(text[i])) return fail('指数部分缺少数字', i);
      while (i < len && isDigit(text[i])) i++;
    }
    return null;
  }

  function parseLiteral(word: string): ScanFailure | null {
    if (text.startsWith(word, i)) {
      i += word.length;
      return null;
    }
    return fail(`应为 ${word}`, i);
  }

  function parseValue(): ScanFailure | null {
    skipWs();
    if (i >= len) return fail('JSON 在此处意外结束');
    const c = text[i];
    if (c === '"') return parseString();
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === 't') return parseLiteral('true');
    if (c === 'f') return parseLiteral('false');
    if (c === 'n') return parseLiteral('null');
    if (c === '-' || isDigit(c)) return parseNumber();
    return fail(`意外的字符 ${JSON.stringify(c)}`);
  }

  function parseObject(): ScanFailure | null {
    i++; // {
    skipWs();
    if (text[i] === '}') {
      i++;
      return null;
    }
    for (;;) {
      skipWs();
      if (text[i] !== '"') return fail('对象键必须使用双引号', i);
      const keyError = parseString();
      if (keyError) return keyError;
      skipWs();
      if (text[i] !== ':') return fail('键后缺少冒号', i);
      i++;
      const valueError = parseValue();
      if (valueError) return valueError;
      skipWs();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === '}') {
        i++;
        return null;
      }
      return fail('对象成员之间缺少逗号，或缺少结束的 }', i);
    }
  }

  function parseArray(): ScanFailure | null {
    i++; // [
    skipWs();
    if (text[i] === ']') {
      i++;
      return null;
    }
    for (;;) {
      const valueError = parseValue();
      if (valueError) return valueError;
      skipWs();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === ']') {
        i++;
        return null;
      }
      return fail('数组元素之间缺少逗号，或缺少结束的 ]', i);
    }
  }

  skipWs();
  const rootError = parseValue();
  if (rootError) return rootError;
  skipWs();
  if (i < len) return fail('根值之后有多余内容', i);
  return null;
}

/** 扫描器兜底：仍拿不到位置时，从 V8 消息里尽量提取 */
function jsonParseError(text: string, err: unknown, original: string, bomOffset: number): CodecError {
  const message = err instanceof Error ? err.message : String(err);
  let position = text.length;
  const at = /at position (\d+)/.exec(message);
  if (at) {
    position = Number(at[1]);
  } else {
    const token = /Unexpected token '([^']*)'/.exec(message);
    if (token && token[1]) {
      const found = text.indexOf(token[1]);
      if (found >= 0) position = found;
    }
  }
  return codecError(original, position + bomOffset, message);
}

export function formatJson(input: string, indent = 2): FormatResult {
  const bomOffset = input.charCodeAt(0) === 0xfeff ? 1 : 0;
  const text = stripBom(input);
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, text: JSON.stringify(value, null, indent) };
  } catch (err) {
    const scanned = scanJsonError(text);
    const error = scanned
      ? codecError(input, scanned.position + bomOffset, scanned.message)
      : jsonParseError(text, err, input, bomOffset);
    return { ok: false, error };
  }
}

export function validateJson(input: string): CodecError[] {
  const r = formatJson(input);
  return r.ok ? [] : [r.error];
}

/* ───────────────────────── XML 扫描器 ───────────────────────── */

type XmlTokenType = 'decl' | 'comment' | 'cdata' | 'doctype' | 'open' | 'close' | 'selfclose' | 'text';

export interface XmlToken {
  type: XmlTokenType;
  raw: string;
  name: string;
  start: number;
}

/** XML 名称允许 Unicode（中文标签名是合法的） */
const XML_NAME_START = 'A-Za-z_\\u00C0-\\uFFFF';
const XML_NAME_CHAR = '\\w:.\\-\\u00C0-\\uFFFF';
const XML_OPEN_NAME = new RegExp(`<([${XML_NAME_START}][${XML_NAME_CHAR}]*)`, 'y');
const XML_CLOSE_NAME = new RegExp(`</([${XML_NAME_START}][${XML_NAME_CHAR}]*)`, 'y');

/** 找到标签结束的 '>'，跳过引号内的 '>'；找不到返回 -1 */
function findTagEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    }
  }
  return -1;
}

/** <!DOCTYPE ... [ <!ELEMENT ...> ]> 里的 > 不能提前收口 */
function findDeclEnd(text: string, from: number): number {
  let quote = '';
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[') depth++;
    else if (c === ']') depth = Math.max(0, depth - 1);
    else if (c === '>' && depth === 0) return i;
  }
  return -1;
}

/** 把剩余内容作为 text token 收进去，保证修复路径不吞数据 */
function pushRestAsText(text: string, tokens: XmlToken[], start: number): void {
  if (start < text.length) tokens.push({ type: 'text', raw: text.slice(start), name: '', start });
}

export function tokenizeXml(text: string): { tokens: XmlToken[]; error?: CodecError } {
  const tokens: XmlToken[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '<') {
      const start = i;
      while (i < text.length && text[i] !== '<') i++;
      tokens.push({ type: 'text', raw: text.slice(start, i), name: '', start });
      continue;
    }
    const start = i;
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) {
        pushRestAsText(text, tokens, start);
        return { tokens, error: codecError(text, start, 'XML 注释未闭合（缺少 -->）') };
      }
      i = end + 3;
      tokens.push({ type: 'comment', raw: text.slice(start, i), name: '', start });
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end < 0) {
        pushRestAsText(text, tokens, start);
        return { tokens, error: codecError(text, start, 'CDATA 未闭合（缺少 ]]>）') };
      }
      i = end + 3;
      tokens.push({ type: 'cdata', raw: text.slice(start, i), name: '', start });
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end < 0) {
        pushRestAsText(text, tokens, start);
        return { tokens, error: codecError(text, start, '处理指令未闭合（缺少 ?>）') };
      }
      i = end + 2;
      tokens.push({ type: 'decl', raw: text.slice(start, i), name: '', start });
      continue;
    }
    if (text.startsWith('<!', i)) {
      const end = findDeclEnd(text, i + 2);
      if (end < 0) {
        pushRestAsText(text, tokens, start);
        return { tokens, error: codecError(text, start, '声明未闭合（缺少 >）') };
      }
      i = end + 1;
      tokens.push({ type: 'doctype', raw: text.slice(start, i), name: '', start });
      continue;
    }
    XML_CLOSE_NAME.lastIndex = i;
    const closeMatch = XML_CLOSE_NAME.exec(text);
    if (closeMatch) {
      const end = findTagEnd(text, i + 2);
      if (end < 0) {
        pushRestAsText(text, tokens, start);
        return { tokens, error: codecError(text, start, '闭合标签缺少 >') };
      }
      i = end + 1;
      tokens.push({ type: 'close', raw: text.slice(start, i), name: closeMatch[1], start });
      continue;
    }
    XML_OPEN_NAME.lastIndex = i;
    const openMatch = XML_OPEN_NAME.exec(text);
    if (openMatch) {
      const end = findTagEnd(text, i + 1);
      if (end < 0) {
        pushRestAsText(text, tokens, start);
        return { tokens, error: codecError(text, start, `标签 <${openMatch[1]}> 缺少 >`) };
      }
      const raw = text.slice(start, end + 1);
      const selfclose = /\/\s*>$/.test(raw);
      i = end + 1;
      tokens.push({ type: selfclose ? 'selfclose' : 'open', raw, name: openMatch[1], start });
      continue;
    }
    // 裸 <：保留为文本，严格校验阶段再报出精确位置
    tokens.push({ type: 'text', raw: '<', name: '', start });
    i++;
  }
  return { tokens };
}

/** 属性值与重复属性的精确定位 */
function checkTagAttributes(raw: string, base: number, text: string): CodecError | undefined {
  const head = /^<[A-Za-z_\u00C0-\uFFFF][\w:.\-\u00C0-\uFFFF]*([\s\S]*?)\/?>$/.exec(raw);
  if (!head) return undefined;
  const attrs = head[1];
  const tagName = /^<\s*([^\s/>]+)/.exec(raw)?.[1].length ?? 0;
  const attrsBase = base + 1 + tagName;
  const seen = new Set<string>();
  const re = /\s+([A-Za-z_\u00C0-\uFFFF][\w:.\-\u00C0-\uFFFF]*)\s*(=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrs))) {
    const name = m[1];
    const nameIndex = m.index + m[0].indexOf(name);
    if (seen.has(name)) return codecError(text, attrsBase + nameIndex, `属性 ${name} 重复`);
    seen.add(name);
    const bare = m[5];
    if (bare !== undefined) {
      return codecError(text, attrsBase + m.index + m[0].indexOf(bare), `属性 ${name} 的值缺少引号`);
    }
    if (m[3] === undefined && m[4] === undefined) {
      return codecError(text, attrsBase + re.lastIndex, `属性 ${name} 缺少值`);
    }
  }
  return undefined;
}

function isEntityValid(raw: string, index: number): boolean {
  const rest = raw.slice(index + 1);
  return /^(?:[A-Za-z_][\w.:-]*|#\d+|#x[0-9a-fA-F]+);/.test(rest);
}

/** 标签配对 + 实体 + 属性 + 单根，全部返回第一个问题 */
function checkXmlStructure(text: string): CodecError | undefined {
  const { tokens, error } = tokenizeXml(text);
  if (error) return error;

  const stack: XmlToken[] = [];
  let rootCount = 0;
  for (const t of tokens) {
    if (t.type === 'text') {
      const amp = /&/.exec(t.raw);
      if (amp && !isEntityValid(t.raw, amp.index)) {
        return codecError(text, t.start + amp.index, '文本中的 & 未转义为实体');
      }
      const bareLt = /<(?![A-Za-z_\u00C0-\uFFFF\/?!])/.exec(t.raw);
      if (bareLt) return codecError(text, t.start + bareLt.index, '文本中的 < 未转义为 &lt;');
      const cdataEnd = /]]>/.exec(t.raw);
      if (cdataEnd) return codecError(text, t.start + cdataEnd.index, '文本中不能出现 ]]>');
      if (!t.raw.trim() || stack.length > 0) continue;
      const first = t.raw.search(/\S/);
      return codecError(text, t.start + first, '根元素之外不能有文本');
    }
    if (t.type === 'open') {
      if (!stack.length && ++rootCount > 1) return codecError(text, t.start, 'XML 只能有一个根元素');
      const attrError = checkTagAttributes(t.raw, t.start, text);
      if (attrError) return attrError;
      stack.push(t);
    } else if (t.type === 'selfclose') {
      if (!stack.length && ++rootCount > 1) return codecError(text, t.start, 'XML 只能有一个根元素');
      const attrError = checkTagAttributes(t.raw, t.start, text);
      if (attrError) return attrError;
    } else if (t.type === 'close') {
      const top = stack[stack.length - 1];
      if (!top || top.name !== t.name) {
        const got = top ? `<${top.name}>` : '无';
        return codecError(text, t.start, `闭合标签 </${t.name}> 与 ${got} 不匹配`);
      }
      stack.pop();
    }
  }
  if (rootCount === 0) return codecError(text, 0, 'XML 缺少根元素');
  if (stack.length) {
    const first = stack[0];
    return codecError(text, first.start, `标签 <${first.name}> 未闭合`);
  }
  return undefined;
}

export function formatXml(input: string, indent = 2): FormatResult {
  const text = stripBom(input);
  const structure = checkXmlStructure(text);
  if (structure) return { ok: false, error: structure };
  const { tokens } = tokenizeXml(text);
  const pad = (depth: number) => ' '.repeat(depth * indent);
  const lines: string[] = [];
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'text') {
      const trimmed = t.raw.trim();
      if (trimmed) lines.push(pad(depth) + trimmed);
      continue;
    }
    if (t.type === 'close') {
      depth = Math.max(0, depth - 1);
      lines.push(pad(depth) + t.raw.trim());
      continue;
    }
    if (t.type === 'open') {
      const next = tokens[i + 1];
      const after = tokens[i + 2];
      // 纯文本元素 <a>text</a> 保持同行
      if (next?.type === 'text' && after?.type === 'close' && after.name === t.name) {
        lines.push(pad(depth) + t.raw.trim() + next.raw.trim() + after.raw.trim());
        i += 2;
      } else {
        lines.push(pad(depth) + t.raw.trim());
        depth++;
      }
      continue;
    }
    // decl / comment / cdata / doctype / selfclose 各占一行（自闭合按当前深度）
    lines.push(pad(depth) + t.raw.trim());
  }
  return { ok: true, text: lines.join('\n') };
}

export function validateXml(input: string): CodecError[] {
  const err = checkXmlStructure(stripBom(input));
  return err ? [err] : [];
}

/* ───────────────────────── 一键修正 ───────────────────────── */

/** 字符串占位符：\u0001<序号>\u0001，避免结构替换误伤字符串内容 */
const STR_PLACEHOLDER = /\u0001(\d+)\u0001/g;

/** 单引号 → 双引号；双引号里非法转义按“字面反斜杠”修复，合法转义不动 */
function repairStringLiteral(match: string): string {
  if (match.startsWith("'")) {
    let inner = match.slice(1, -1);
    inner = inner.replace(/\\'/g, '\u0002');
    inner = inner.replace(/\\/g, '\\\\');
    inner = inner.replace(/\u0002/g, "'");
    inner = inner.replace(/"/g, '\\"');
    return `"${inner}"`;
  }
  try {
    JSON.parse(match);
    return match;
  } catch {
    // 只有非法字面量才做修复，合法 JSON 字符串必须原样保真
  }
  const inner = match.slice(1, -1);
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      out += '\\\\';
      break;
    }
    if (next === '"' || next === '\\') {
      out += '\\' + next;
      i++;
      continue;
    }
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(inner.slice(i + 2, i + 6))) {
      out += '\\u' + inner.slice(i + 2, i + 6);
      i += 5;
      continue;
    }
    out += '\\\\' + next;
    i++;
  }
  return `"${out}"`;
}

/** 用占位符保护字符串内容，只在结构性区域做替换，再还原 */
function fixJsonStructure(text: string): string {
  const literals: string[] = [];
  let skeleton = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (match) => {
    const fixed = repairStringLiteral(match);
    literals.push(fixed);
    return `\u0001${literals.length - 1}\u0001`;
  });

  // 全角结构标点 → 半角
  const fullwidthMap: Record<string, string> = {
    '\uFF5B': '{', // ｛
    '\uFF5D': '}', // ｝
    '\uFF3B': '[', // ［
    '\uFF3D': ']', // ］
    '\uFF1A': ':', // ：
    '\uFF0C': ',', // ，
    '\uFF02': '"', // ＂
  };
  skeleton = skeleton.replace(/[\uFF5B\uFF5D\uFF3B\uFF3D\uFF1A\uFF0C\uFF02]/g, (c) => fullwidthMap[c] ?? c);

  // 去注释（此时字符串已被占位，不会误伤）
  skeleton = skeleton.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  // Python 字面量 → JSON 字面量；NaN / Infinity 标准 JSON 无法表示，转字符串保留原意
  skeleton = skeleton
    .replace(/-?(?:\bNaN\b|\bInfinity\b)/g, (match) => `"${match}"`)
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false')
    .replace(/\bNone\b/g, 'null');

  // 无引号 key：{user: / user-name: / 中文键:
  skeleton = skeleton.replace(
    /([{,]\s*)([A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff-]*)(\s*:)/g,
    '$1"$2"$3',
  );

  // 空值补 null：{"a":,} / {"a":} → {"a":null,} / {"a":null}
  skeleton = skeleton.replace(/:\s*(?=[,}\]])/g, ':null');

  // 两个“值 token”相邻时补逗号。字符串已被占位，这里只处理结构骨架。
  skeleton = skeleton.replace(
    /(\u0001\d+\u0001|(?<!\u0001)-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\btrue\b|\bfalse\b|\bnull\b|[\]}])(\s*)(?=\u0001|[{\[]|-?\d|\b(?:true|false|null)\b)/g,
    (_match, tail: string, gap: string) => `${tail},${gap}`,
  );

  // 尾随逗号
  skeleton = skeleton.replace(/,\s*([}\]])/g, '$1');

  // 还原字符串内容
  return skeleton.replace(STR_PLACEHOLDER, (_, idx: string) => literals[Number(idx)] ?? '');
}

/** 结构修正后仍非法时，尝试补齐缺失的闭合括号（仅在能 parse 时采用） */
function tryCloseBrackets(text: string): string {
  const stack: string[] = [];
  const re = /"(?:\\.|[^"\\])*"|[{}[\]]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const tok = m[0];
    if (tok.startsWith('"')) continue;
    if (tok === '{' || tok === '[') stack.push(tok);
    else if (tok === '}' || tok === ']') stack.pop();
  }
  if (!stack.length) return text;
  let closed = text;
  for (let i = stack.length - 1; i >= 0; i--) closed += stack[i] === '{' ? '}' : ']';
  try {
    JSON.parse(closed);
    return closed;
  } catch {
    return text;
  }
}

export function fixJson(input: string): FixResult {
  const text = stripBom(input);
  let out = fixJsonStructure(text);
  try {
    JSON.parse(out);
  } catch {
    out = tryCloseBrackets(out);
  }
  return { text: out, changed: out !== input };
}

/** 全角 → 半角，仅针对 XML 语法符号 */
function normalizeXmlSymbols(text: string): string {
  return text
    .replace(/[\uFF1C\uFF1E]/g, (c) => (c === '\uFF1C' ? '<' : '>'))
    .replace(/\uFF0F/g, '/')
    .replace(/\uFF1D/g, '=')
    .replace(/[\uFF02\u201C\u201D]/g, '"')
    .replace(/[\uFF07\u2018\u2019]/g, "'");
}

/** 未闭合 CDATA / 注释：在下一个合理闭合标签前收口，保住后面的结构 */
function closeUnterminatedXml(text: string): string {
  let out = text;
  let cursor = 0;
  for (;;) {
    const start = out.indexOf('<![CDATA[', cursor);
    if (start < 0) break;
    const end = out.indexOf(']]>', start + 9);
    if (end >= 0) {
      cursor = end + 3;
      continue;
    }
    const closeRe = new RegExp(`</[${XML_NAME_START}][${XML_NAME_CHAR}]*\\s*>`, 'g');
    closeRe.lastIndex = start + 9;
    const close = closeRe.exec(out);
    const at = close ? close.index : out.length;
    out = out.slice(0, at) + ']]>' + out.slice(at);
    cursor = start + 12;
  }
  let commentCursor = 0;
  for (;;) {
    const start = out.indexOf('<!--', commentCursor);
    if (start < 0) break;
    const end = out.indexOf('-->', start + 4);
    if (end >= 0) {
      commentCursor = end + 3;
      continue;
    }
    const closeRe = new RegExp(`</[${XML_NAME_START}][${XML_NAME_CHAR}]*\\s*>`, 'g');
    closeRe.lastIndex = start + 4;
    const close = closeRe.exec(out);
    const at = close ? close.index : out.length;
    out = out.slice(0, at) + '-->' + out.slice(at);
    commentCursor = start + 7;
  }
  return out;
}

interface XmlSegment {
  text: string;
  protected: boolean;
}

/** 把 CDATA / 注释 / PI / DOCTYPE 切出来，转义与属性修复只能作用于其余部分 */
function splitXmlProtected(text: string): XmlSegment[] {
  const segments: XmlSegment[] = [];
  let plainStart = 0;
  let i = 0;
  const pushPlain = (end: number): void => {
    if (end > plainStart) segments.push({ text: text.slice(plainStart, end), protected: false });
  };
  while (i < text.length) {
    let end = -1;
    if (text.startsWith('<!--', i)) end = text.indexOf('-->', i + 4) + 3;
    else if (text.startsWith('<![CDATA[', i)) end = text.indexOf(']]>', i + 9) + 3;
    else if (text.startsWith('<?', i)) end = text.indexOf('?>', i + 2) + 2;
    else if (text.startsWith('<!', i)) end = findDeclEnd(text, i + 2) + 1;
    if (end >= plainStart + 2) {
      pushPlain(i);
      segments.push({ text: text.slice(i, end), protected: true });
      i = end;
      plainStart = end;
      continue;
    }
    i++;
  }
  pushPlain(text.length);
  return segments;
}

/** 文本节点里未转义的 & → &amp;（已有实体不重复转义） */
function escapeAmpersands(text: string): string {
  return text.replace(/&(?!(?:[A-Za-z_][\w.:-]*|#\d+|#x[\da-fA-F]+);)/g, '&amp;');
}

/** 文本节点里的裸 <（后面不是标签名 / 闭合 / 注释 / 声明）转义为 &lt; */
function escapeBareLessThan(text: string): string {
  return text.replace(new RegExp(`<(?![${XML_NAME_START}\\/?!])`, 'g'), '&lt;');
}

/** 属性补引号 + 同名属性只保留第一个；不碰正文里的 id=abc */
function normalizeAttributes(attrs: string): string {
  const seen = new Set<string>();
  let out = '';
  let last = 0;
  const re = new RegExp(
    `(\\s+)([${XML_NAME_START}][${XML_NAME_CHAR}]*)(\\s*=\\s*)?(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\/]+))?`,
    'g',
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrs))) {
    out += attrs.slice(last, m.index);
    const space = m[1];
    const name = m[2];
    const eq = m[3] ?? '';
    const value = m[4] !== undefined ? `"${m[4]}"` : m[5] !== undefined ? `"${m[5]}"` : m[6] !== undefined ? `"${m[6]}"` : '';
    if (!seen.has(name)) {
      seen.add(name);
      out += `${space}${name}${eq}${eq ? value || '""' : ''}`;
    }
    last = re.lastIndex;
  }
  out += attrs.slice(last);
  return out;
}

function normalizeTagsInPlainText(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '<') {
      out += text[i++];
      continue;
    }
    const end = findTagEnd(text, i + 1);
    if (end < 0 || text[end] !== '>') {
      out += text[i++];
      continue;
    }
    const raw = text.slice(i, end + 1);
    if (!raw.startsWith('</')) {
      const match = new RegExp(`<([${XML_NAME_START}][${XML_NAME_CHAR}]*)([\\s\\S]*)(\\/?)>$`).exec(raw);
      if (match) {
        out += `<${match[1]}${normalizeAttributes(match[2])}${match[3]}>`;
        i = end + 1;
        continue;
      }
    }
    out += raw;
    i = end + 1;
  }
  return out;
}

/**
 * 修复失配的闭合标签。按 close 名字与栈的关系分三种处理，核心是保住内容：
 *  - 名字 === 栈顶：正常闭合；
 *  - 名字在栈中但不在栈顶：说明中间有标签忘了闭合，按逆序补齐它们，再闭合本层；
 *  - 名字不在栈中：这是多余的闭合标签（没有配对内容），丢弃它。
 * 扫描结束栈里还有剩的，按逆序补齐。open / text / cdata 等内容 token 一律保留。
 */
function balanceXmlTags(text: string): string {
  const { tokens } = tokenizeXml(text);
  const out: string[] = [];
  const stack: string[] = [];
  let changed = false;
  for (const t of tokens) {
    if (t.type === 'open') {
      stack.push(t.name);
      out.push(t.raw);
    } else if (t.type === 'close') {
      const pos = stack.lastIndexOf(t.name);
      if (pos === stack.length - 1) {
        stack.pop();
        out.push(t.raw);
      } else if (pos >= 0) {
        changed = true;
        for (let i = stack.length - 1; i > pos; i--) out.push(`</${stack[i]}>`);
        stack.length = pos;
        out.push(t.raw);
      } else {
        changed = true;
      }
    } else {
      out.push(t.raw);
    }
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    changed = true;
    out.push(`</${stack[i]}>`);
  }
  return changed ? out.join('') : text;
}

/** 多个根元素时套一层 <root>，不丢任何原有内容 */
function wrapMultipleRoots(text: string): string {
  const { tokens } = tokenizeXml(text);
  let depth = 0;
  let roots = 0;
  let firstStart = -1;
  let lastEnd = -1;
  for (const t of tokens) {
    if (t.type === 'open') {
      if (depth === 0) {
        roots++;
        if (firstStart < 0) firstStart = t.start;
      }
      depth++;
    } else if (t.type === 'selfclose') {
      if (depth === 0) {
        roots++;
        if (firstStart < 0) firstStart = t.start;
      }
      lastEnd = Math.max(lastEnd, t.start + t.raw.length);
    } else if (t.type === 'close') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) lastEnd = Math.max(lastEnd, t.start + t.raw.length);
    }
  }
  if (roots <= 1 || firstStart < 0 || lastEnd < firstStart) return text;
  let out = text.slice(0, lastEnd) + '</root>' + text.slice(lastEnd);
  out = out.slice(0, firstStart) + '<root>' + out.slice(firstStart);
  return out;
}

export function fixXml(input: string): FixResult {
  const text = stripBom(input);
  let out = normalizeXmlSymbols(closeUnterminatedXml(text));
  out = splitXmlProtected(out)
    .map((segment) => {
      if (segment.protected) return segment.text;
      return normalizeTagsInPlainText(escapeBareLessThan(escapeAmpersands(segment.text)));
    })
    .join('');
  out = wrapMultipleRoots(balanceXmlTags(out));
  return { text: out, changed: out !== input };
}
