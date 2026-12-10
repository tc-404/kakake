import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFoldLines, type FoldLine } from '../src/web/pages/tools/json-xml-fold.js';
import { formatJson, formatXml } from '../src/web/pages/tools/json-xml-codec.js';

function foldOf(text: string, kind: 'json' | 'xml'): FoldLine[] {
  return buildFoldLines(text, kind);
}

test('JSON 折叠：根对象与子数组各自可折叠，范围正确', () => {
  const r = formatJson('{"a":1,"b":[2,3]}', 2);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const lines = foldOf(r.text, 'json');
  // {
  //   "a": 1,
  //   "b": [
  //     2,
  //     3
  //   ]
  // }
  assert.equal(lines.length, 7);
  assert.equal(lines[0].collapsible, true);
  assert.equal(lines[0].foldEnd, 6, '根对象折叠到最后一行');
  assert.equal(lines[2].collapsible, true, '"b": [ 可折叠');
  assert.equal(lines[2].foldEnd, 5, '数组折叠到对应的 ]');
  assert.equal(lines[1].collapsible, false, '"a": 1 不可折叠');
  assert.equal(lines[0].depth, 0);
  assert.equal(lines[1].depth, 1);
  assert.equal(lines[3].depth, 2);
});

test('JSON 折叠：字符串里的括号不干扰配对', () => {
  const r = formatJson('{"s":"a{b[c]}"}', 2);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const lines = foldOf(r.text, 'json');
  assert.equal(lines[0].collapsible, true);
  assert.equal(lines.filter((l) => l.collapsible).length, 1, '只有根对象可折叠');
});

test('XML 折叠：嵌套元素配对，纯文本元素不折叠', () => {
  const r = formatXml('<root><a>1</a><b><c>2</c></b></root>', 2);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const lines = foldOf(r.text, 'xml');
  // <root>
  //   <a>1</a>
  //   <b>
  //     <c>2</c>
  //   </b>
  // </root>
  assert.equal(lines.length, 6);
  assert.equal(lines[0].collapsible, true);
  assert.equal(lines[0].foldEnd, 5);
  assert.equal(lines[1].collapsible, false, '纯文本 <a>1</a> 同行不折叠');
  assert.equal(lines[2].collapsible, true, '<b> 可折叠');
  assert.equal(lines[2].foldEnd, 4);
});
