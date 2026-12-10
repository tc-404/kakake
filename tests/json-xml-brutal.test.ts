/**
 * 暴力对抗测试：字符级定位、畸形输入、语义保真、折叠/高亮不变量。
 *
 * 期望值从 JSON / XML 语法规则推导，不从实现反抄：
 *  - 报错位置指向“第一个无法继续解析的字符”；
 *  - 一键修正后必须可被标准解析，且有效内容不得被改写或吞掉；
 *  - 高亮 token 拼接必须逐字还原输入；
 *  - 折叠范围必须来自真实容器配对，不能把 CDATA / 注释里的尖括号算进去。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectKind,
  fixJson,
  fixXml,
  formatJson,
  formatXml,
  positionToLineCol,
  validateJson,
  validateXml,
  type FormatResult,
} from '../src/web/pages/tools/json-xml-codec.js';
import { highlightJson, highlightXml, type HighlightToken } from '../src/web/pages/tools/json-xml-highlight.js';
import { buildFoldLines } from '../src/web/pages/tools/json-xml-fold.js';

function okText(result: FormatResult): string {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.message} @ ${result.error.line}:${result.error.column}`);
  return result.ok ? result.text : '';
}

function tokenText(tokens: HighlightToken[]): string {
  return tokens.map((token) => token.value).join('');
}

/* ───────────── 字符级报错定位 ───────────── */

test('JSON 报错定位：连续逗号指向第二个逗号，而不是第一个', () => {
  const src = '[1,,2]';
  const result = formatJson(src);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.position, 3);
    assert.equal(result.error.column, 4);
    assert.equal(src[result.error.position], ',');
  }
});

test('JSON 报错定位：对象缺逗号时指向后一个键的起始引号', () => {
  const src = '{"a":1 "b":2}';
  const result = formatJson(src);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.position, 7);
    assert.equal(result.error.column, 8);
  }
});

test('JSON 报错定位：非法转义指向反斜杠', () => {
  const src = '{"a":"x\\q"}';
  const result = formatJson(src);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.position, 7);
    assert.equal(src[result.error.position], '\\');
  }
});

test('JSON 报错定位：数字前导零指向多余的那一位', () => {
  const result = formatJson('[01]');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.position, 2);
});

test('JSON 报错定位：根值后多余内容指向第一个多余字符', () => {
  const result = formatJson('true false');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.position, 5);
});

test('行列换算：CR-only 换行也算换行，不能全挤到第 1 行', () => {
  const text = '{\r  "a": 1,\r}';
  assert.deepEqual(positionToLineCol(text, 12), { line: 3, column: 1 });
  assert.deepEqual(positionToLineCol('a\r\nb', 3), { line: 2, column: 1 });
});

test('BOM 输入报错位置必须映射回用户看到的原文', () => {
  const src = '\uFEFF[1,,2]';
  const result = formatJson(src);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.position, 4);
    assert.equal(result.error.column, 5);
  }
});

test('JSON 报错信息永不为空，且错误位置不越界', () => {
  for (const src of ['', ' ', '{', '[', '{"a":', '"unterminated', '[1e]', 'nul', '{"a":1} garbage']) {
    const result = formatJson(src);
    assert.equal(result.ok, false, `应判非法：${JSON.stringify(src)}`);
    if (!result.ok) {
      assert.ok(result.error.message.length > 0);
      assert.ok(result.error.position >= 0 && result.error.position <= src.length);
      assert.ok(result.error.line >= 1 && result.error.column >= 1);
    }
  }
});

/* ───────────── XML 严格校验与定位 ───────────── */

test('XML 校验：裸 & 必须报错并定位到 & 字符', () => {
  const src = '<root>a & b</root>';
  const issues = validateXml(src);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].position, 8);
  assert.equal(issues[0].column, 9);
});

test('XML 校验：合法实体与字符引用不报错', () => {
  assert.deepEqual(validateXml('<root>&amp;&lt;&#x1F600;&#65;</root>'), []);
});

test('XML 校验：属性缺引号必须报错并定位到值起点', () => {
  const src = '<root id=abc/>';
  const issues = validateXml(src);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].position, 9);
});

test('XML 校验：重复属性必须报错并定位到第二个属性', () => {
  const src = '<root a="1" a="2"/>';
  const issues = validateXml(src);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].position, 12);
});

test('XML 校验：多个根元素 / 根外文本必须报错', () => {
  assert.ok(validateXml('<a/><b/>').length > 0, '多个根元素');
  assert.ok(validateXml('junk<a/>').length > 0, '根前文本');
  assert.ok(validateXml('<a/>junk').length > 0, '根后文本');
  assert.deepEqual(validateXml('  \n<a/>\n  '), []);
});

test('XML 校验：未闭合的尖括号指向该标签起点', () => {
  const src = '<root><a';
  const issues = validateXml(src);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].position, 6);
});

test('XML 校验：DOCTYPE 内部子集里的 > 不能截断声明', () => {
  const src = '<!DOCTYPE root [<!ELEMENT root (#PCDATA)>]><root/>';
  assert.deepEqual(validateXml(src), []);
  const formatted = okText(formatXml(src));
  assert.ok(formatted.includes('<!DOCTYPE root [<!ELEMENT root (#PCDATA)>]>'), formatted);
});

test('XML 校验：CDATA 里的尖括号和 & 不当作结构', () => {
  const src = '<root><![CDATA[<a>&<b>]]></root>';
  assert.deepEqual(validateXml(src), []);
  const formatted = okText(formatXml(src));
  assert.ok(formatted.includes('<![CDATA[<a>&<b>]]>'), formatted);
});

test('XML 校验：中文标签名合法，且高亮仍识别为标签', () => {
  const src = '<根><子>值</子></根>';
  assert.deepEqual(validateXml(src), []);
  const tokens = highlightXml(src);
  assert.ok(tokens.some((token) => token.type === 'tag' && token.value === '<根'), '中文开始标签应高亮');
  assert.ok(tokens.some((token) => token.type === 'tag' && token.value === '</子'), '中文闭合标签应高亮');
});

test('XML 报错信息永不为空，且错误位置不越界', () => {
  for (const src of ['', '  ', '<', '</a>', '<a></b>', '<a><!--', '<a><![CDATA[x', '<a>&&;', '<a b=>', '<a></a></a>']) {
    const result = formatXml(src);
    assert.equal(result.ok, false, `应判非法：${JSON.stringify(src)}`);
    if (!result.ok) {
      assert.ok(result.error.message.length > 0);
      assert.ok(result.error.position >= 0 && result.error.position <= src.length);
      assert.ok(result.error.line >= 1 && result.error.column >= 1);
    }
  }
});

/* ───────────── 一键修正：语义保真 ───────────── */

test('fixJson：数组元素之间缺逗号（数字 / 布尔 / null）', () => {
  for (const [dirty, expected] of [
    ['[1 2 3]', [1, 2, 3]],
    ['[true false null]', [true, false, null]],
    ['[1,2 3]', [1, 2, 3]],
  ] as const) {
    const formatted = okText(formatJson(fixJson(dirty).text));
    assert.deepEqual(JSON.parse(formatted), expected, dirty);
  }
});

test('fixJson：双引号字符串里的非法转义不得吞掉 Windows 路径', () => {
  const dirty = String.raw`{"path":"C:\temp\new\q"}`;
  const formatted = okText(formatJson(fixJson(dirty).text));
  assert.equal(JSON.parse(formatted).path, String.raw`C:\temp\new\q`);
});

test('fixJson：带连字符 / 中文的无引号键', () => {
  const dirty = "{user-name:'x', 名字:'值'}";
  const formatted = okText(formatJson(fixJson(dirty).text));
  const parsed = JSON.parse(formatted) as Record<string, string>;
  assert.equal(parsed['user-name'], 'x');
  assert.equal(parsed['名字'], '值');
});

test('fixJson：负号 Infinity / NaN 转成字符串而不是留下非法减法', () => {
  const dirty = '{"a":-Infinity,"b":-NaN,"c":Infinity}';
  const formatted = okText(formatJson(fixJson(dirty).text));
  const parsed = JSON.parse(formatted) as Record<string, string>;
  assert.deepEqual(parsed, { a: '-Infinity', b: '-NaN', c: 'Infinity' });
});

test('fixJson：全角字符只在结构区替换，字符串内部保持原样', () => {
  const dirty = '｛"文本":"｛不是结构｝，：","n":[1,2,]，｝';
  const formatted = okText(formatJson(fixJson(dirty).text));
  assert.equal(JSON.parse(formatted).文本, '｛不是结构｝，：');
});

test('fixJson：深层嵌套与超长数组不崩溃', () => {
  const deep = '{"a":'.repeat(200) + '1' + '}'.repeat(200);
  assert.equal(formatJson(deep).ok, true);
  const large = '[' + Array.from({ length: 5000 }, (_, i) => i).join(',') + ']';
  assert.equal(formatJson(large).ok, true);
});

test('fixXml：合法 CDATA 不得被改写（&, < 原样保留）', () => {
  const src = '<root><![CDATA[a & b < c]]></root>';
  const fixed = fixXml(src);
  assert.equal(fixed.changed, false, fixed.text);
  assert.equal(fixed.text, src);
});

test('fixXml：正文里的 id=abc 不是属性，不得被引号包起来', () => {
  const src = '<root>id=abc</root>';
  const fixed = fixXml(src);
  assert.equal(fixed.changed, false, fixed.text);
  assert.equal(fixed.text, src);
});

test('fixXml：重复属性去重后必须通过校验', () => {
  const fixed = fixXml('<root a="1" a="2"/>');
  assert.equal(fixed.text, '<root a="1"/>');
  assert.deepEqual(validateXml(fixed.text), []);
});

test('fixXml：未闭合 CDATA 应在第一个合理闭合标签处收口，不能吞掉后面结构', () => {
  const dirty = '<root><name><![CDATA[未闭合</name><item id="1"/></root>';
  const formatted = okText(formatXml(fixXml(dirty).text));
  assert.ok(formatted.includes('<![CDATA[未闭合]]>'), formatted);
  assert.ok(formatted.includes('<item id="1"/>'), formatted);
  assert.ok(formatted.includes('</root>'), formatted);
});

test('fixXml：深层嵌套不崩溃', () => {
  const depth = 300;
  const deep = '<n>'.repeat(depth) + 'x' + '</n>'.repeat(depth);
  assert.equal(formatXml(deep).ok, true);
});

/* ───────────── 高亮 / 折叠不变量 ───────────── */

test('高亮：token 逐字还原输入，且没有空 token', () => {
  const jsonSamples = [
    '{"a":"x\\ny","b":-1.2e+3,"c":true,"d":null,"e":{"f":[1,2]}}',
    '{"文本":"值","全角":"｛｝"}',
    '{"bad"::1,,}',
  ];
  const xmlSamples = [
    '<?xml version="1.0"?><!DOCTYPE r [<!ELEMENT r (#PCDATA)>]><r a="x > y" b=\'z\'><!-- c --><![CDATA[<a>&]]></r>',
    '<根><子>值</子></根>',
    '<r a=1 b="2" c=\'3\'>text &amp; more<!!>',
  ];
  for (const src of jsonSamples) {
    const tokens = highlightJson(src);
    assert.equal(tokenText(tokens), src);
    assert.ok(tokens.every((token) => token.value.length > 0));
  }
  for (const src of xmlSamples) {
    const tokens = highlightXml(src);
    assert.equal(tokenText(tokens), src);
    assert.ok(tokens.every((token) => token.value.length > 0));
  }
});

test('折叠：JSON 字符串里的括号不产生额外折叠点', () => {
  const formatted = okText(formatJson('{"s":"}{[]","b":[1,2]}', 2));
  const lines = buildFoldLines(formatted, 'json');
  assert.equal(lines.filter((line) => line.collapsible).length, 2);
  assert.equal(lines[0].foldEnd, lines.length - 1);
});

test('折叠：CDATA / 注释里的尖括号不得当作标签', () => {
  const formatted = okText(formatXml('<root><![CDATA[<a>&<b>]]><!-- <ghost> --><child/></root>', 2));
  const lines = buildFoldLines(formatted, 'xml');
  assert.equal(lines[0].collapsible, true, '根元素应可折叠到最后一行');
  assert.equal(lines[0].foldEnd, lines.length - 1);
  assert.equal(lines.filter((line) => line.collapsible).length, 1, '只有根元素可折叠');
});

test('折叠：UTF-16 代理对、全角符号与深层嵌套下范围仍然闭合', () => {
  const formatted = okText(formatJson('{"😀":"}","深":{"嵌":[[1,2],[3,4]]}}', 2));
  const lines = buildFoldLines(formatted, 'json');
  assert.equal(lines[0].foldEnd, lines.length - 1);
  assert.ok(lines.every((line) => !line.collapsible || line.foldEnd > 0));
});

test('detectKind：刁难前缀仍能识别真实类型', () => {
  assert.equal(detectKind('\uFEFF// c\r\n/* b */  {"a":1}'), 'json');
  assert.equal(detectKind('\uFEFF<!-- c -->\n<?xml version="1.0"?><root/>'), 'xml');
  assert.equal(detectKind('" <root/> "'), 'json', '整体是 JSON 字符串，不是 XML');
  assert.equal(detectKind('   [1,2]   '), 'json');
});

test('校验入口与格式化入口结论一致', () => {
  for (const src of ['{"a":1}', '[1,,2]', '<root/>', '<root><a></b></root>']) {
    const kind = detectKind(src);
    const formatted = kind === 'json' ? formatJson(src) : formatXml(src);
    const issues = kind === 'json' ? validateJson(src) : validateXml(src);
    assert.equal(formatted.ok, issues.length === 0, src);
  }
});

test('确定性 fuzz：500 个单字符变异不得抛异常、越界或吞字符', () => {
  const seeds = [
    '{"id":1,"name":"张三","tags":["a","b"],"nested":{"ok":true,"n":-1.5e3}}',
    '<?xml version="1.0"?><root id="x"><![CDATA[a & b]]><item n="1"/><note>中文</note></root>',
    String.raw`{'a':[1,2,],'b':True,}`,
    '<root><a><b>x</b></a><c/></root>',
  ];
  const alphabet = '{}[],:"\'<>/&;\\ \n\r\t\u0001\uFEFFabc123中';
  let seed = 20261210;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let n = 0; n < 500; n++) {
    const base = seeds[n % seeds.length];
    const at = Math.floor(random() * base.length);
    const ch = alphabet[Math.floor(random() * alphabet.length)];
    const mutated = random() < 0.4 ? base.slice(0, at) + base.slice(at + 1) : base.slice(0, at) + ch + base.slice(at);
    const kind = detectKind(mutated);
    const formatted = kind === 'json' ? formatJson(mutated) : formatXml(mutated);
    if (!formatted.ok) {
      assert.ok(formatted.error.position >= 0 && formatted.error.position <= mutated.length, `越界：${JSON.stringify(mutated)}`);
      assert.ok(formatted.error.line >= 1 && formatted.error.column >= 1);
      assert.ok(formatted.error.message.length > 0);
    }
    const fixed = kind === 'json' ? fixJson(mutated) : fixXml(mutated);
    assert.equal(typeof fixed.text, 'string');
    const tokens = kind === 'json' ? highlightJson(mutated) : highlightXml(mutated);
    assert.equal(tokenText(tokens), mutated, `高亮吞字符：${JSON.stringify(mutated)}`);
    assert.doesNotThrow(() => buildFoldLines(mutated, kind), `折叠抛错：${JSON.stringify(mutated)}`);
  }
});
