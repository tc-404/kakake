import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectKind,
  formatJson,
  formatXml,
  positionToLineCol,
  validateJson,
  validateXml,
  fixJson,
  fixXml,
  type CodecKind,
} from '../src/web/pages/tools/json-xml-codec.js';

/* ───────── 自动识别 ───────── */

test('detectKind: 空白默认 json，对象/数组为 json，尖括号为 xml', () => {
  assert.equal(detectKind('   '), 'json');
  assert.equal(detectKind('{"a":1}'), 'json');
  assert.equal(detectKind('[1,2]'), 'json');
  // 前导 BOM 与注释不应干扰识别
  assert.equal(detectKind('\uFEFF// c\n{"a":1}'), 'json');
  assert.equal(detectKind('<root/>'), 'xml');
  assert.equal(detectKind('<?xml version="1.0"?><root/>'), 'xml');
  assert.equal(detectKind('<!-- c --><root/>'), 'xml');
});

/* ───────── 位置换算 ───────── */

test('positionToLineCol: 行列从 1 起，覆盖多行与末尾', () => {
  const text = '{\n  "a": 1,\n}';
  assert.deepEqual(positionToLineCol(text, 0), { line: 1, column: 1 });
  assert.deepEqual(positionToLineCol(text, 12), { line: 3, column: 1 });
  assert.deepEqual(positionToLineCol(text, text.length), { line: 3, column: 2 });
});

/* ───────── JSON 格式化 ───────── */

test('formatJson: 2 空格缩进，中文不转义', () => {
  const r = formatJson('{"a":1,"b":[2,3],"名":"值"}', 2);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.text, '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ],\n  "名": "值"\n}');
  }
});

test('formatJson: 4 空格缩进', () => {
  const r = formatJson('{"a":{"b":1}}', 4);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.text, '{\n    "a": {\n        "b": 1\n    }\n}');
});

test('formatJson: 非法输入返回带行列的错误', () => {
  const r = formatJson('{\n  "a": 1,\n}', 2);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.line, 3);
    assert.equal(r.error.column, 1);
    assert.ok(r.error.message.length > 0);
  }
});

/* ───────── XML 格式化 ───────── */

test('formatXml: 嵌套元素分级缩进，纯文本元素同行', () => {
  const r = formatXml('<root><a>1</a><b><c>2</c></b></root>', 2);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.text, '<root>\n  <a>1</a>\n  <b>\n    <c>2</c>\n  </b>\n</root>');
});

test('formatXml: 保留声明、属性与自闭合标签', () => {
  const r = formatXml('<?xml version="1.0"?><root id="x"><empty/></root>', 2);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.text, '<?xml version="1.0"?>\n<root id="x">\n  <empty/>\n</root>');
  }
});

test('formatXml: 标签错配返回带行列的错误', () => {
  const r = formatXml('<root><a></b></root>', 2);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.line, 1);
    assert.equal(r.error.column, 10);
  }
});

/* ───────── 校验（独立入口） ───────── */

test('validateJson / validateXml: 合法返回空数组，非法返回问题列表', () => {
  assert.deepEqual(validateJson('{"a":1}'), []);
  assert.ok(validateJson('{"a":}').length > 0);
  assert.deepEqual(validateXml('<root/>'), []);
  assert.ok(validateXml('<root><a></root>').length > 0);
});

/* ───────── 一键修正 JSON ───────── */

test('fixJson: 尾随逗号、行注释、块注释、单引号、Python 字面量修完可格式化', () => {
  const dirty = `{
    // 头部注释
    "a": 1,
    "b": [2,3,], /* 尾注释 */
    'c': True,
    "d": None,
  }`;
  const fixed = fixJson(dirty);
  assert.equal(fixed.changed, true);
  const fmt = formatJson(fixed.text, 2);
  assert.equal(fmt.ok, true, `修正后应可格式化，实际: ${fmt.ok ? '' : fmt.error.message}\n${fixed.text}`);
  if (fmt.ok) {
    const parsed = JSON.parse(fmt.text);
    assert.equal(parsed.a, 1);
    assert.deepEqual(parsed.b, [2, 3]);
    assert.equal(parsed.c, true);
    assert.equal(parsed.d, null);
  }
});

test('fixJson: 全角标点（冒号/逗号/花括号/引号）修正', () => {
  const dirty = '｛"名"："值"，"n"：1｝';
  const fixed = fixJson(dirty);
  assert.equal(fixed.changed, true);
  const fmt = formatJson(fixed.text, 2);
  assert.equal(fmt.ok, true, `修正后应可格式化: ${fixed.text}`);
  if (fmt.ok) assert.equal(JSON.parse(fmt.text).名, '值');
});

test('fixJson: 已合法内容不产生改动', () => {
  const src = '{\n  "a": 1\n}';
  const fixed = fixJson(src);
  assert.equal(fixed.changed, false);
  assert.equal(fixed.text, src);
});

/* ───────── 一键修正 XML ───────── */

test('fixXml: 缺失闭合标签自动补齐后可校验通过', () => {
  const dirty = '<root><a>1</root>';
  const fixed = fixXml(dirty);
  assert.equal(fixed.changed, true);
  assert.equal(fixed.text, '<root><a>1</a></root>');
  assert.deepEqual(validateXml(fixed.text), []);
});

test('fixXml: 全角尖括号与属性缺引号修正', () => {
  const dirty = '＜root id=abc＞＜item n=1/＞＜/root＞';
  const fixed = fixXml(dirty);
  assert.equal(fixed.changed, true);
  assert.deepEqual(validateXml(fixed.text), []);
  assert.ok(fixed.text.includes('id="abc"'), fixed.text);
});

test('fixXml: 已合法内容不产生改动', () => {
  const src = '<root>\n  <a>1</a>\n</root>';
  const fixed = fixXml(src);
  assert.equal(fixed.changed, false);
  assert.equal(fixed.text, src);
});

/* ───────── 契约 ───────── */

test('detectKind 只返回受支持的两种类型', () => {
  const kinds: CodecKind[] = [detectKind('{}'), detectKind('<a/>')];
  assert.deepEqual(kinds.sort(), ['json', 'xml']);
});
