/**
 * QQ 开放平台文档更新工具的解析 / diff 回归测试。
 * 只测纯函数，不访问网络。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendChangeHistory,
  diffLines,
  diffPageSections,
  extractDocSections,
  hashSections,
  isRedirectedDoc,
  isRemovalWaveSuspicious,
  isSitemapShrinkSuspicious,
  matchSectionGroup,
  reportHasChanges,
  sliceChangedPageDetails,
} from '../src/tools/qq-docs-watch.js';
import type { DocsReport } from '../src/tools/qq-docs-watch.js';

const SAMPLE_HTML = `<!doctype html><html><head><title>素材管理 | QQ 机器人官方文档</title></head><body>
<header>站点导航 不该进正文</header>
<main class="page">
  <div class="theme-default-content content__default">
    <h1 id="素材管理"><a href="#素材管理" class="header-anchor">#</a> 素材管理</h1>
    <p>开发者可将图片预先上传到平台，获得 <code>qqbot-media://</code> 引用。</p>
    <h2 id="限制说明"><a href="#限制说明" class="header-anchor">#</a> 限制说明</h2>
    <table>
      <thead><tr><th>项目</th><th>限制</th></tr></thead>
      <tbody>
        <tr><td>单张图片大小</td><td>不超过 10MB</td></tr>
        <tr><td>单机器人数量上限</td><td>100 张</td></tr>
      </tbody>
    </table>
    <h2 id="示例"><a href="#示例" class="header-anchor">#</a> 示例</h2>
    <ul>
      <li><strong>第一步</strong>：申请上传</li>
      <li>第二步：直传图片
        <ul><li>子步骤：提交 ETag</li></ul>
      </li>
    </ul>
    <div class="language-text line-numbers-mode">
      <pre class="language-text"><code>POST /v2/media-images/prepare
{
  &quot;file_name&quot;: &quot;kline.png&quot;
}</code></pre>
      <div class="line-numbers-wrapper"><span class="line-number">1</span><br><span class="line-number">2</span><br></div>
    </div>
  </div>
  <footer class="page-edit"><span>上次更新: 10/21/2026</span></footer>
</main>
<aside>侧边栏 不该进正文</aside>
</body></html>`;

test('extractDocSections：按标题切 section，表格整行/列表/代码块与实体归一化正确，噪音被剔除', () => {
  const doc = extractDocSections(SAMPLE_HTML);
  assert.ok(doc, '应能提取正文');
  assert.equal(doc!.title, '素材管理');
  assert.deepEqual(doc!.sections.map((s) => `${s.level}:${s.heading}`), [
    '1:素材管理',
    '2:限制说明',
    '2:示例',
  ]);
  const allLines = doc!.sections.flatMap((s) => s.lines);
  // 段落 + 内联 code 拼成一行
  assert.ok(allLines.includes('开发者可将图片预先上传到平台，获得 qqbot-media:// 引用。'));
  // 表格按行输出
  assert.ok(allLines.includes('| 项目 | 限制 |'));
  assert.ok(allLines.includes('| 单机器人数量上限 | 100 张 |'));
  // 列表（含嵌套缩进），header-anchor 的 # 不进正文
  assert.ok(allLines.includes('- 第一步：申请上传'));
  assert.ok(allLines.includes('- 第二步：直传图片'));
  assert.ok(allLines.includes('  - 子步骤：提交 ETag'));
  // 代码块实体解码、缩进保留，行号 wrapper 不进正文
  assert.ok(allLines.some((l) => l === '    POST /v2/media-images/prepare'));
  assert.ok(allLines.some((l) => l === '      "file_name": "kline.png"'));
  assert.ok(!allLines.some((l) => /^#/.test(l) || l === '1' || l === '2'), '不应混入锚点 # 或行号');
  // 页头/页脚/侧边栏噪音不进入正文
  assert.ok(!allLines.some((l) => l.includes('上次更新')));
  assert.ok(!allLines.some((l) => l.includes('不该进正文')));
});

test('extractDocSections：找不到正文容器时返回 null（模板改版告警而非静默空快照）', () => {
  assert.equal(extractDocSections('<html><body><main><p>改版了</p></main></body></html>'), null);
});

test('diffLines：返回新增行与删除行', () => {
  const d = diffLines(['a', 'b', 'c'], ['a', 'b2', 'c', 'd']);
  assert.deepEqual(d, { added: ['b2', 'd'], removed: ['b'] });
  assert.deepEqual(diffLines([], ['x']), { added: ['x'], removed: [] });
  assert.deepEqual(diffLines(['x'], []), { added: [], removed: ['x'] });
});

test('diffPageSections：区分新增章节 / 删除章节 / 章节内行修改', () => {
  const pred = [
    { level: 1, heading: '素材管理', lines: ['简介'] },
    { level: 2, heading: '限制说明', lines: ['| 单张图片大小 | 不超过 10MB |', '| 单机器人数量上限 | 100 张 |'] },
    { level: 2, heading: '旧章节', lines: ['旧内容'] },
  ];
  const next = [
    { level: 1, heading: '素材管理', lines: ['简介'] },
    { level: 2, heading: '限制说明', lines: ['| 单张图片大小 | 不超过 10MB |', '| 单机器人数量上限 | 200 张 |'] },
    { level: 2, heading: '新章节', lines: ['新内容'] },
  ];
  const d = diffPageSections(pred, next);
  assert.deepEqual(d.addedSections.map((s) => s.heading), ['新章节']);
  assert.deepEqual(d.removedSections.map((s) => s.heading), ['旧章节']);
  assert.equal(d.changedSections.length, 1);
  assert.equal(d.changedSections[0].heading, '限制说明');
  assert.deepEqual(d.changedSections[0].added, ['| 单机器人数量上限 | 200 张 |']);
  assert.deepEqual(d.changedSections[0].removed, ['| 单机器人数量上限 | 100 张 |']);
});

test('hashSections：内容相同 hash 相同，改一行 hash 不同', () => {
  const a = extractDocSections(SAMPLE_HTML)!.sections;
  const b = extractDocSections(SAMPLE_HTML)!.sections;
  assert.equal(hashSections(a), hashSections(b));
  const changed = JSON.parse(JSON.stringify(a));
  changed[0].lines[0] += '（新增说明）';
  assert.notEqual(hashSections(a), hashSections(changed));
});

test('链接与图片：外部/站内页链接保留目标，页内锚点只留文本；配图保留并归一化站点版本号', () => {
  const html = `<html><body><main><div class="theme-default-content content__default">
    <h2 id="x"><a href="#x" class="header-anchor">#</a> 参考</h2>
    <p>请看 <a href="/wiki/develop/api-v2/error.html">错误码说明</a>，以及 <a href="#schema">Data</a>。</p>
    <p><img src="https://qq-ai.cdn-go.cn/web/bot-docs/-/v1.55.1/assets/img/23.dcdba41f.png" alt="23"></p>
    <p>表情 <img class="emoji" src="https://cdn/emoji/smile.png" alt="smile"></p>
  </div></main></body></html>`;
  const doc = extractDocSections(html)!;
  const lines = doc.sections.flatMap((s) => s.lines);
  assert.ok(lines.includes('请看 [错误码说明](/wiki/develop/api-v2/error.html)，以及 Data。'));
  // 版本段 /v1.55.1/ 归一成 /vX/；内容 hash（文件名里的 dcdba41f）保留
  assert.ok(lines.includes('![23](https://qq-ai.cdn-go.cn/web/bot-docs/-/vX/assets/img/23.dcdba41f.png)'));
  // emoji 图标不进入正文
  assert.ok(!lines.some((l) => l.includes('smile.png')));
});

test('路径感知匹配：在中间插入同名子章节不会让后面的「示例」全部错位', () => {
  const oldSections = [
    { level: 1, heading: '文档', lines: [] },
    { level: 2, heading: '接口A', lines: ['A 说明'] },
    { level: 3, heading: '示例', lines: ['A 示例'] },
    { level: 2, heading: '接口B', lines: ['B 说明'] },
    { level: 3, heading: '示例', lines: ['B 示例'] },
  ];
  const newSections = [
    { level: 1, heading: '文档', lines: [] },
    { level: 2, heading: '接口A', lines: ['A 说明'] },
    { level: 3, heading: '示例', lines: ['A 示例'] },
    { level: 2, heading: '接口C', lines: ['C 说明'] },
    { level: 3, heading: '示例', lines: ['C 示例'] },
    { level: 2, heading: '接口B', lines: ['B 说明'] },
    { level: 3, heading: '示例', lines: ['B 示例'] },
  ];
  const d = diffPageSections(oldSections, newSections);
  assert.deepEqual(d.changedSections, [], '原有接口 A/B 的示例不应被错配成修改');
  assert.deepEqual(d.removedSections, []);
  assert.deepEqual(
    d.addedSections.map((s) => `${s.path} > ${s.heading}`),
    ['文档 > 接口C', '文档 > 接口C > 示例'],
  );
  assert.deepEqual(d.addedSections[1].lines, ['C 示例']);
});

test('路径感知匹配：同一接口下重复同名的兄弟章节按序号区分', () => {
  const oldSections = [
    { level: 1, heading: '接口', lines: [] },
    { level: 2, heading: '示例', lines: ['第一个示例'] },
    { level: 2, heading: '示例', lines: ['第二个示例'] },
  ];
  const newSections = [
    { level: 1, heading: '接口', lines: [] },
    { level: 2, heading: '示例', lines: ['第一个示例'] },
    { level: 2, heading: '示例', lines: ['第二个示例（改了描述）'] },
  ];
  const d = diffPageSections(oldSections, newSections);
  assert.equal(d.addedSections.length, 0);
  assert.equal(d.removedSections.length, 0);
  assert.equal(d.changedSections.length, 1);
  assert.deepEqual(d.changedSections[0].removed, ['第二个示例']);
  assert.deepEqual(d.changedSections[0].added, ['第二个示例（改了描述）']);
});

test('sitemap 断崖式缩水保护：页面数不足旧快照一半时判为可疑，避免整站误报下线', () => {
  assert.equal(isSitemapShrinkSuspicious(198, 198), false);
  assert.equal(isSitemapShrinkSuspicious(198, 100), false);
  assert.equal(isSitemapShrinkSuspicious(198, 99), false, '恰好一半不触发保护');
  assert.equal(isSitemapShrinkSuspicious(198, 98), true);
  assert.equal(isSitemapShrinkSuspicious(19, 1), false, '小基线不触发保护');
});

test('兜底重定向识别：不存在的页面 302 回首页时判为重定向/已下线，尾部斜杠差异不算', () => {
  assert.equal(
    isRedirectedDoc(
      'https://bot.q.qq.com/wiki/develop/api-v2/ghost.html',
      'https://bot.q.qq.com/wiki/develop/api-v2/',
    ),
    true,
  );
  assert.equal(
    isRedirectedDoc(
      'https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/',
      'https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message',
    ),
    false,
  );
  assert.equal(
    isRedirectedDoc('https://bot.q.qq.com/wiki/develop/api-v2/a.html', 'https://bot.q.qq.com/wiki/develop/api-v2/a.html'),
    false,
  );
});

test('配图版本升级不算变化，图片内容 hash 变化才算', () => {
  const wrap = (v: string, hash: string) => `<html><body><main><div class="theme-default-content content__default">
    <h1>图</h1><p><img src="https://qq-ai.cdn-go.cn/web/bot-docs/-/${v}/assets/img/23.${hash}.png" alt="23"></p>
  </div></main></body></html>`;
  const h1 = hashSections(extractDocSections(wrap('v1.55.1', 'dcdba41f'))!.sections);
  const h2 = hashSections(extractDocSections(wrap('v1.55.2', 'dcdba41f'))!.sections);
  const h3 = hashSections(extractDocSections(wrap('v1.55.2', 'aaaaaaaa'))!.sections);
  assert.equal(h1, h2, '仅站点版本号升级不应触发变更');
  assert.notEqual(h2, h3, '图片内容 hash 变了必须能检测到');
});

test('奇奇怪怪的格式抖动：缩进/换行/注释/标签大小写/属性引号与顺序/class 顺序变化都不算改内容', () => {
  const compact = `<main><div class="theme-default-content content__default"><h1 id="a"><a href="#a" class="header-anchor">#</a>标题</h1><p>中文内容。<a href="/wiki/x.html">链接</a></p><ul><li>一</li><li>二</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></div></main>`;
  const pretty = `<main>
    <DIV class='content__default theme-default-content'>
      <!-- 模板注释不该进正文 -->
      <H1><a class="header-anchor" href="#a">#</a>标题</H1>
      <P>中文内容。<a href="/wiki/x.html">链接</a></P>
      <UL>
        <LI>一</LI>
        <LI>二</LI>
      </UL>
      <TABLE>
        <TR><TH>A</TH><TH>B</TH></TR>
        <TR><TD>1</TD><TD>2</TD></TR>
      </TABLE>
    </DIV>
  </main>`;
  const a = extractDocSections(compact)!;
  const b = extractDocSections(pretty)!;
  assert.equal(hashSections(a.sections), hashSections(b.sections), '排版变化不应触发误报');
});

test('内联脚本里出现 "</main>" 不会把正文截断', () => {
  const html = `<html><body><main><div class="theme-default-content content__default">
    <h1>接口说明</h1><p>第一段正文。</p>
    <script>var s = "</main>"; if (a < b) {}</script>
    <p>脚本后面的正文也必须保留。</p>
  </div></main></body></html>`;
  const doc = extractDocSections(html)!;
  const lines = doc.sections.flatMap((s) => s.lines);
  assert.ok(lines.includes('第一段正文。'));
  assert.ok(lines.includes('脚本后面的正文也必须保留。'), '不能被内联脚本里的 </main> 提前截断');
});

test('畸形 / 未闭合 HTML 不抛异常，块级/自定义元素内容尽量保留', () => {
  const cases = [
    '<main><div class="theme-default-content content__default"><h1>标题<p>没闭合段落<div>悬空 div',
    '<!DOCTYPE html><main class="page"><div class="theme-default-content content__default"><h1>题</h1><p title="a>b" data-x=\'c>d\'>带 > 的属性<img src="x.png" alt="a>b">结尾</p></div></main>',
    '<main><div class="theme-default-content content__default"><h1>详情</h1><details open><summary>展开项</summary><p>折叠内容</p></details><blockquote><p>引用段落</p></blockquote><dl><dt>术语</dt><dd>解释</dd></dl><ol><li>第一</li><li>第二</li></ol></div></main>',
    '<main><div class="theme-default-content content__default"><h1>表</h1><table><tbody><tr><td rowspan="2">A<br>B</td><td>1 &amp; 2</td></tr><tr><td><code>x &lt; y</code></td></tr></tbody></table></div></main>',
    '<main><div class="theme-default-content content__default"><h1>怪标签</h1><my-widget data-a="1">自定义元素内容</my-widget><p>1 < 2 &mdash; ok</p></div></main>',
    '<div class="theme-default-content content__default"><h1>没有 main 包装</h1><p>照样提取</p></div>',
    '<main><div class="theme-default-content content__default"><h1>空内容页</h1></div></main>',
    '',
    '<',
    '<main><div class="theme-default-content content__default"><h1>坏实体</h1><p>&#x110000; &#0; &bogus; 正文</p></div></main>',
  ];
  for (const html of cases) {
    assert.doesNotThrow(() => extractDocSections(html));
    const doc = extractDocSections(html);
    if (doc) {
      assert.equal(typeof doc.title, 'string');
      assert.ok(Array.isArray(doc.sections));
      assert.equal(typeof hashSections(doc.sections), 'string');
      // 两次解析必须稳定
      assert.equal(hashSections(doc.sections), hashSections(extractDocSections(html)!.sections));
    }
  }
  const details = extractDocSections(cases[2])!;
  const lines = details.sections.flatMap((s) => s.lines);
  assert.ok(lines.includes('折叠内容'));
  assert.ok(lines.includes('> 引用段落'));
  const table = extractDocSections(cases[3])!;
  assert.ok(table.sections.flatMap((s) => s.lines).includes('| A B | 1 & 2 |'));
});

test('超深嵌套（2000 层 div / span）不会栈溢出，内容不丢', () => {
  const depth = 2000;
  const html = `<main><div class="theme-default-content content__default"><h1>深</h1>${'<div>'.repeat(depth)}深层文本${'</div>'.repeat(depth)}<p>${'<span>'.repeat(500)}行内深层${'</span>'.repeat(500)}</p></div></main>`;
  const doc = extractDocSections(html);
  assert.ok(doc);
  const lines = doc.sections.flatMap((s) => s.lines).join('\n');
  assert.ok(lines.includes('深层文本'));
  assert.ok(lines.includes('行内深层'));
});

test('随机畸形 HTML fuzz：不抛异常、可稳定序列化、两次解析 hash 一致', () => {
  let seed = 0x12345678;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const tokens = [
    '<div>', '</div>', '<p>', '</p>', '<table>', '<tr>', '<td>', '</td>', '</tr>', '</table>',
    '<main>', '</main>', '<pre>', '</pre>', '<code>', '</code>', '<a href="x">', '</a>',
    '<img src="y" alt="z">', '&amp;', '&lt;', '&gt;', '&#x1F600;', '&bogus;', '<!-- c -->',
    '<h1>', '</h1>', '<h2>', '</h2>', '<h3>', '</h3>', '<ul>', '<li>', '</li>', '</ul>',
    '<script>', '</script>', '<style>', '</style>', '<br>', '<', '>', '"', "'", '文本', '中文 空格', ' ', '\n',
  ];
  const wrap = (body: string) => `<main><div class="theme-default-content content__default">${body}</div></main>`;
  for (let i = 0; i < 160; i += 1) {
    const n = Math.floor(rand() * 60);
    let body = '';
    for (let j = 0; j < n; j += 1) body += tokens[Math.floor(rand() * tokens.length)];
    const html = i % 2 === 0 ? wrap(body) : body;
    // 这里若抛异常，测试直接失败（等价于断言不抛）
    const doc = extractDocSections(html);
    if (doc) {
      assert.doesNotThrow(() => JSON.stringify(doc));
      assert.equal(hashSections(doc.sections), hashSections(extractDocSections(html)!.sections), `fuzz case ${i} 不稳定`);
    }
    // diff 同样不能抛
    if (doc) {
      assert.doesNotThrow(() => diffPageSections(doc.sections, doc.sections));
    }
  }
});

test('超长行进报告时被截断（≤2000 字符 + 省略号），快照 hash 仍按完整内容比较', () => {
  const long = 'A'.repeat(5000);
  const pred = [{ level: 1, heading: 'X', lines: [long] }];
  const next = [{ level: 1, heading: 'X', lines: [`${long}B`] }];
  const d = diffPageSections(pred, next);
  assert.equal(d.changedSections.length, 1);
  for (const line of [...d.changedSections[0].added, ...d.changedSections[0].removed]) {
    assert.ok(line.length <= 2001);
    assert.ok(line.endsWith('…'));
  }
  assert.notEqual(hashSections(pred), hashSections(next));
});

test('修改页面过多时明细切片：只展开前 60 个并给出省略数量', () => {
  const pages = Array.from({ length: 75 }, (_, i) => i);
  const { detailed, omitted } = sliceChangedPageDetails(pages);
  assert.equal(detailed.length, 60);
  assert.equal(omitted, 15);
  assert.deepEqual(sliceChangedPageDetails(pages.slice(0, 10)), { detailed: pages.slice(0, 10), omitted: 0 });
});

test('同名章节删除/插入：按内容认回原位，不会整体错位成删一节+加一节', () => {
  // 删掉第一个同名「示例」，第二个「示例」内容不变
  const before = [
    { level: 1, heading: '接口', lines: [] },
    { level: 2, heading: '示例', lines: ['第一个示例'] },
    { level: 2, heading: '示例', lines: ['第二个示例'] },
  ];
  const afterDeleteFirst = [
    { level: 1, heading: '接口', lines: [] },
    { level: 2, heading: '示例', lines: ['第二个示例'] },
  ];
  const d1 = diffPageSections(before, afterDeleteFirst);
  assert.equal(d1.addedSections.length, 0, '不应报新增');
  assert.equal(d1.changedSections.length, 0, '不应报修改');
  assert.equal(d1.removedSections.length, 1);
  assert.deepEqual(d1.removedSections[0].lines, ['第一个示例']);

  // 在第一个位置插入新的同名「示例」，原有两条内容不变
  const afterInsert = [
    { level: 1, heading: '接口', lines: [] },
    { level: 2, heading: '示例', lines: ['全新示例'] },
    { level: 2, heading: '示例', lines: ['第一个示例'] },
    { level: 2, heading: '示例', lines: ['第二个示例'] },
  ];
  const d2 = diffPageSections(before, afterInsert);
  assert.equal(d2.removedSections.length, 0, '不应报删除');
  assert.equal(d2.changedSections.length, 0, '不应报修改');
  assert.equal(d2.addedSections.length, 1);
  assert.deepEqual(d2.addedSections[0].lines, ['全新示例']);

  // 组内配对：内容相同的优先成对
  assert.deepEqual(matchSectionGroup([['A'], ['B']], [['B']]), [[0, 1]]);
});

test('历史记录归档：零变更/基线扫描不会覆盖或清空已有变更记录', () => {
  const mk = (scannedAt: number, changed: number, baseline = false): DocsReport => ({
    scannedAt,
    durationMs: 10,
    baseline,
    summary: { totalPages: 10, added: 0, removed: 0, changed, unchanged: 10 - changed, failed: 0 },
    addedPages: [],
    removedPages: [],
    changedPages: [],
    failedPages: [],
  });
  const changedReport = mk(1000, 2);
  const zeroReport = mk(2000, 0);
  const baselineReport = mk(500, 0, true);
  const changed2 = mk(3000, 1);

  assert.equal(reportHasChanges(changedReport), true);
  assert.equal(reportHasChanges(zeroReport), false);
  assert.equal(reportHasChanges(baselineReport), false);

  // 场景复现：先有变更，再点一次刷新（零变更），历史里那条变更记录仍在
  let history = appendChangeHistory([], changedReport);
  history = appendChangeHistory(history, zeroReport);
  assert.equal(history.length, 1);
  assert.equal(history[0].scannedAt, 1000);
  assert.equal(history[0].summary.changed, 2);

  // 再来一次新变更：最新在前
  history = appendChangeHistory(history, changed2);
  assert.deepEqual(history.map((h) => h.scannedAt), [3000, 1000]);

  // 同 scannedAt 不重复入档
  history = appendChangeHistory(history, changed2);
  assert.deepEqual(history.map((h) => h.scannedAt), [3000, 1000]);

  // 条数上限
  const many = Array.from({ length: 40 }, (_, i) => mk(100 + i, 1));
  const capped = many.reduce<DocsReport[]>((acc, r) => appendChangeHistory(acc, r), []);
  assert.equal(capped.length, 30);
  assert.equal(capped[0].scannedAt, 139);
});

test('异常下线潮保护：超过一半页面同时下线时判为可疑，避免清空快照', () => {
  assert.equal(isRemovalWaveSuspicious(198, 0), false);
  assert.equal(isRemovalWaveSuspicious(198, 99), false, '恰好一半不触发');
  assert.equal(isRemovalWaveSuspicious(198, 100), true);
  assert.equal(isRemovalWaveSuspicious(19, 19), false, '小基线不触发');
});
