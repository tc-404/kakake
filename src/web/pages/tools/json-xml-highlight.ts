/**
 * JSON / XML 语法高亮的 token 化（纯函数，不依赖 DOM）。
 * 输出扁平 token 序列，界面层按 token.type 上色即可；行号由界面按 \n 切分渲染。
 */

export type TokenType =
  | 'punct'      // { } [ ] , :
  | 'key'        // JSON 键
  | 'string'     // 字符串值
  | 'number'
  | 'boolean'
  | 'null'
  | 'tag'        // XML 标签名
  | 'attr'       // XML 属性名
  | 'attrvalue'  // XML 属性值
  | 'comment'
  | 'decl'
  | 'text'
  | 'plain';

export interface HighlightToken {
  type: TokenType;
  value: string;
}

/** 把已格式化的 JSON 文本切成高亮 token */
export function highlightJson(text: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const re = /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false)\b|\bnull\b|[{}[\],:]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) tokens.push({ type: 'plain', value: text.slice(last, m.index) });
    const raw = m[0];
    let type: TokenType = 'plain';
    if (raw.startsWith('"')) {
      type = text.slice(re.lastIndex).match(/^\s*:/) ? 'key' : 'string';
    } else if (raw === 'true' || raw === 'false') type = 'boolean';
    else if (raw === 'null') type = 'null';
    else if (/^[{}[\],:]$/.test(raw)) type = 'punct';
    else type = 'number';
    tokens.push({ type, value: raw });
    last = re.lastIndex;
  }
  if (last < text.length) tokens.push({ type: 'plain', value: text.slice(last) });
  return tokens;
}

/** 把已格式化的 XML 文本切成高亮 token */
export function highlightXml(text: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[\s\S]*?\]>|<!DOCTYPE[^>]*>|<\/?[A-Za-z_\u00C0-\uFFFF][\w:.\-\u00C0-\uFFFF]*|\/?>|[A-Za-z_\u00C0-\uFFFF][\w:.\-\u00C0-\uFFFF]*(?==)|="[^"]*"|='[^']*'|<|[^<\s]+|\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const raw = m[0];
    let type: TokenType = 'text';
    if (raw.startsWith('<!--')) type = 'comment';
    else if (raw.startsWith('<?') || raw.startsWith('<!')) type = 'decl';
    else if (raw.startsWith('<')) type = 'tag';
    else if (raw === '>' || raw === '/>') type = 'tag';
    else if (raw.startsWith('=')) type = 'attrvalue';
    else if (/^[\w:.-]+$/.test(raw)) type = 'attr';
    tokens.push({ type, value: raw });
  }
  return tokens;
}
