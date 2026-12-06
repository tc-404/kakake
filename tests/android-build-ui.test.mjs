import test from 'node:test';
import assert from 'node:assert/strict';
import { describeTask, renderProgressBar, GradleStreamParser, formatDuration } from '../scripts/android-build-ui.mjs';

test('任务名映射：常见 Gradle 任务翻译成中文', () => {
  assert.equal(describeTask(':compileReleaseKotlin'), '编译 Kotlin 代码');
  assert.equal(describeTask(':mergeReleaseAssets'), '合并资源文件');
  assert.equal(describeTask(':compressReleaseAssets'), '压缩资源文件');
  assert.equal(describeTask(':buildCMakeRelWithDebInfo[arm64-v8a]'), '编译原生库 libnode');
  assert.equal(describeTask(':packageRelease'), '生成 APK 安装包');
  assert.equal(describeTask(':lintVitalRelease'), '代码静态检查');
  assert.equal(describeTask(':assembleRelease'), '构建收尾');
});

test('任务名映射：未知任务保留原名，不吞不猜', () => {
  const unknown = ':someFutureTask';
  assert.equal(describeTask(unknown), unknown);
  assert.equal(describeTask(''), '');
});

test('进度条：按比例填充，边界不越界', () => {
  const p = renderProgressBar(5, 10, { width: 10 });
  assert.equal(p, '█████░░░░░');

  assert.equal(renderProgressBar(0, 10, { width: 10 }), '░░░░░░░░░░');
  assert.equal(renderProgressBar(10, 10, { width: 10 }), '██████████');
  // done 超过 total 不能溢出
  assert.equal(renderProgressBar(12, 10, { width: 10 }), '██████████');
  // total 为 0 不能除零
  assert.equal(renderProgressBar(0, 0, { width: 10 }), '░░░░░░░░░░');
});

test('流解析：任务行转成结构化事件，带中文名与状态', () => {
  const p = new GradleStreamParser();
  const ev = p.feed('> Task :compileReleaseKotlin');
  assert.equal(ev.type, 'task');
  assert.equal(ev.label, '编译 Kotlin 代码');
  assert.equal(ev.status, 'running');
});

test('流解析：识别 UP-TO-DATE / SKIPPED / NO-SOURCE 状态', () => {
  const p = new GradleStreamParser();
  assert.equal(p.feed('> Task :generateReleaseAssets UP-TO-DATE').status, 'UP-TO-DATE');
  assert.equal(p.feed('> Task :checkKotlinGradlePluginConfigurationErrors SKIPPED').status, 'SKIPPED');
  assert.equal(p.feed('> Task :compileReleaseJavaWithJavac NO-SOURCE').status, 'NO-SOURCE');
});

test('流解析：成功/失败结果行', () => {
  const p = new GradleStreamParser();
  const ok = p.feed('BUILD SUCCESSFUL in 2m 29s');
  assert.equal(ok.type, 'result');
  assert.equal(ok.success, true);
  assert.ok(ok.detail.includes('2m 29s'));

  const bad = p.feed('BUILD FAILED in 30s');
  assert.equal(bad.type, 'result');
  assert.equal(bad.success, false);
});

test('流解析：错误与警告原样透传，绝不吞掉', () => {
  const p = new GradleStreamParser();
  const lines = [
    'FAILURE: Build failed with an exception.',
    'e: file:///D:/x/Main.kt:10:5 Unresolved reference',
    'What went wrong:',
    'Execution failed for task :compileReleaseKotlin.',
    'w: deprecated API warning',
  ];
  for (const line of lines) {
    const ev = p.feed(line);
    assert.equal(ev.type, 'passthrough', `错误行必须透传: ${line}`);
    assert.equal(ev.raw, line, '原文必须完整保留');
  }
});

test('流解析：忽略富控制台噪音（IDLE、进度条、空行）', () => {
  const p = new GradleStreamParser();
  assert.equal(p.feed('IDLE').type, 'noise');
  assert.equal(p.feed('').type, 'noise');
  assert.equal(p.feed('<=========----> 72% EXECUTING [2m 5s]').type, 'noise');
  assert.equal(p.feed('> :compileReleaseKotlin').type, 'noise');
});

test('流解析：任务计数递增，可驱动进度条', () => {
  const p = new GradleStreamParser();
  p.feed('> Task :a');
  p.feed('> Task :b');
  p.feed('> Task :c UP-TO-DATE');
  assert.equal(p.taskCount, 3);
});

test('耗时格式化', () => {
  assert.equal(formatDuration(500), '0.5 秒');
  assert.equal(formatDuration(65000), '1 分 5 秒');
  assert.equal(formatDuration(725000), '12 分 5 秒');
});
