import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFoldView,
  foldStartForLine,
  sourceToViewPosition,
} from '../src/web/pages/tools/json-xml-editor.js';
import { buildFoldLines, type FoldLine } from '../src/web/pages/tools/json-xml-fold.js';
import { formatJson } from '../src/web/pages/tools/json-xml-codec.js';

function fixture() {
  const r = formatJson('{"a":1,"b":[2,3]}', 2);
  if (!r.ok) throw new Error(r.error.message);
  const foldLines = buildFoldLines(r.text, 'json');
  return { source: r.text, foldLines };
}

test('折叠视图真实删除被隐藏的行，不再留下空行', () => {
  const { source, foldLines } = fixture();
  const base = buildFoldView(source, new Set(), foldLines);
  assert.equal(base.text, source);
  assert.equal(base.viewToSource.length, 7);

  const root = buildFoldView(source, new Set([0]), foldLines);
  assert.equal(root.text, '{', '根对象折叠后视图只剩起始行');
  assert.equal(root.viewToSource.length, 1);
  assert.deepEqual(root.viewToSource, [0]);

  const nested = buildFoldView(source, new Set([2]), foldLines);
  assert.equal(nested.text, '{\n  "a": 1,\n  "b": [\n}', '数组折叠后视图少 3 行');
  assert.equal(nested.viewToSource.length, 4);
  assert.deepEqual(nested.viewToSource, [0, 1, 2, 6]);
});

test('折叠视图仍保留完整源文本，折叠不是删除数据', () => {
  const { source, foldLines } = fixture();
  for (const collapsed of [new Set<number>(), new Set([0]), new Set([2]), new Set([0, 2])]) {
    const view = buildFoldView(source, collapsed, foldLines);
    assert.equal(view.sourceLines.join('\n'), source);
    assert.equal(view.text.split('\n').length, view.viewToSource.length);
    for (let vi = 0; vi < view.viewToSource.length; vi++) {
      assert.equal(view.text.split('\n')[vi], source.split('\n')[view.viewToSource[vi]]);
    }
  }
});

test('错误位置可从源行映射到视图行，隐藏行返回 null', () => {
  const { source, foldLines } = fixture();
  const nested = buildFoldView(source, new Set([2]), foldLines);
  assert.deepEqual(sourceToViewPosition(nested, 1, 2), { line: 1, column: 2 });
  assert.deepEqual(sourceToViewPosition(nested, 3, 3), { line: 3, column: 3 });
  assert.deepEqual(sourceToViewPosition(nested, 7, 1), { line: 4, column: 1 });
  assert.equal(sourceToViewPosition(nested, 4, 1), null, '被折叠的源行在视图里不存在');
  assert.equal(sourceToViewPosition(nested, 99, 1), null);
});

test('校验错误落在折叠区时可定位到使其隐藏的折叠起点', () => {
  const { foldLines } = fixture();
  const collapsed = new Set([0, 2]);
  assert.equal(foldStartForLine(collapsed, foldLines, 0), undefined, '折叠起始行本身不会被隐藏');
  assert.equal(foldStartForLine(collapsed, foldLines, 1), 0);
  assert.equal(foldStartForLine(collapsed, foldLines, 3), 2);
  assert.equal(foldStartForLine(collapsed, foldLines, 4), 2);
  assert.equal(foldStartForLine(collapsed, foldLines, 6), 0, '根对象折叠也隐藏它的结束行');
  assert.equal(foldStartForLine(new Set(), foldLines, 3), undefined);
});
