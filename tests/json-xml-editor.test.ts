import test from 'node:test';
import assert from 'node:assert/strict';
import {
  foldedHiddenLines,
  gutterMetrics,
  toggleFold,
} from '../src/web/pages/tools/json-xml-editor.js';
import { buildFoldLines, type FoldLine } from '../src/web/pages/tools/json-xml-fold.js';
import { formatJson } from '../src/web/pages/tools/json-xml-codec.js';

test('行号栏位数按行数位数决定，而不是固定预留', () => {
  assert.equal(gutterMetrics(0).digits, 1);
  assert.equal(gutterMetrics(1).digits, 1);
  assert.equal(gutterMetrics(9).digits, 1);
  assert.equal(gutterMetrics(10).digits, 2);
  assert.equal(gutterMetrics(99).digits, 2);
  assert.equal(gutterMetrics(100).digits, 3);
  assert.equal(gutterMetrics(999).digits, 3);
  assert.equal(gutterMetrics(1000).digits, 4);
  // 宽度表达式必须真的随位数变化，且两层共用一个值
  assert.match(gutterMetrics(3).widthCss, /^calc\(1ch \+ \d+px\)$/);
  assert.match(gutterMetrics(300).widthCss, /^calc\(3ch \+ \d+px\)$/);
  assert.notEqual(gutterMetrics(3).widthCss, gutterMetrics(300).widthCss);
});

test('折叠状态切换是幂等且可逆的，不修改原集合', () => {
  const original = new Set<number>([2]);
  const collapsed = toggleFold(original, 0);
  assert.deepEqual([...original], [2], '原集合不得被修改');
  assert.deepEqual([...collapsed].sort((a, b) => a - b), [0, 2]);
  assert.deepEqual([...toggleFold(collapsed, 0)].sort((a, b) => a - b), [2]);
});

test('折叠区间只隐藏 start+1..foldEnd，展开后恢复', () => {
  const r = formatJson('{"a":1,"b":[2,3]}', 2);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const foldLines = buildFoldLines(r.text, 'json');
  assert.deepEqual([...foldedHiddenLines(new Set([0]), foldLines)].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...foldedHiddenLines(new Set([2]), foldLines)].sort((a, b) => a - b), [3, 4, 5]);
  assert.equal(foldedHiddenLines(toggleFold(new Set([0]), 0), foldLines).size, 0);
});

test('非折叠行与越界折叠起点不会产生隐藏行', () => {
  const foldLines: FoldLine[] = [
    { text: '{', depth: 0, collapsible: true, foldEnd: 2 },
    { text: '  "a": 1', depth: 1, collapsible: false, foldEnd: -1 },
    { text: '}', depth: 0, collapsible: false, foldEnd: -1 },
  ];
  assert.equal(foldedHiddenLines(new Set([1]), foldLines).size, 0);
  assert.equal(foldedHiddenLines(new Set([2]), foldLines).size, 0);
  assert.equal(foldedHiddenLines(new Set([99]), foldLines).size, 0);
  assert.deepEqual([...foldedHiddenLines(new Set([0]), foldLines)], [1, 2]);
});
