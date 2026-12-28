/**
 * 性能模式（低配档）下更新中心「选择其他版本」菜单回归测试。
 *
 * 三个已确认问题都在 AppMenu 的低配档 Radix 分支：
 * 1. 触发器是裸 <button>，没有套用 triggerSize，浏览器默认 16px 字号导致文字/按钮
 *    变大，与完整特效档（12px / 14px）不一致；
 * 2. Radix 弹层默认 z-50，而更新中心悬浮窗是 z-[60] / z-[61]，列表被压在悬浮窗下面；
 * 3. 弹层默认 overflow-hidden，max-h-[320px] 只裁切不滚动，条目多时无法滑动。
 *
 * 本测试锁死低配档触发器尺寸与弹层层级 / 滚动兜底，改坏任一处必须变红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SOURCE_PATH = new URL('../src/web/components/glisse-menu.tsx', import.meta.url);
const src = readFileSync(SOURCE_PATH, 'utf8');

test('低配档触发器套用 triggerSize（字号 / 内边距 / 圆角 / 间距），不再回退 16px 默认按钮字', () => {
  assert.match(src, /const lowTriggerStyle:\s*CSSProperties\s*\|\s*undefined\s*=\s*triggerSize/, '必须为低配档生成 triggerSize 内联样式');
  assert.match(src, /fontSize:\s*triggerSize\.fontSize\s*\?\?\s*'0\.875rem'/, '低配档触发器必须把 triggerSize.fontSize 落到按钮上');
  assert.match(src, /paddingLeft:\s*triggerSize\.paddingX\s*\?\?\s*0/, '低配档触发器必须应用横向内边距');
  assert.match(src, /borderRadius:\s*triggerSize\.radius/, '低配档触发器必须应用圆角');
  assert.match(src, /style=\{lowTriggerStyle\}/, '低配档 <button> 必须挂上 lowTriggerStyle');
});

test('低配档弹层层级高于更新中心悬浮窗（z-60 / z-61）', () => {
  const z = src.match(/const lowContentStyle:[\s\S]*?zIndex:\s*(\d+)/);
  assert.ok(z, 'lowContentStyle 必须显式设置 zIndex');
  assert.ok(Number(z![1]) > 61, `低配档弹层 z-index 必须大于 61，当前 ${z![1]}`);
});

test('低配档弹层可纵向滚动且保留最大高度兜底', () => {
  const block = src.match(/const lowContentStyle:[\s\S]*?\n  \};/)?.[0] ?? '';
  assert.match(block, /overflowY:\s*'auto'/, '低配档弹层必须 overflow-y:auto，否则 max-h 只裁切不能滚动');
  assert.match(block, /overflowX:\s*'hidden'/, '低配档弹层横向不应出现滚动条');
  assert.match(block, /maxHeight:\s*maxH\s*\?\?\s*'min\(70vh,\s*calc\(100vh - 96px\)\)'/, '未传 maxHeightClass 时也要有高度上限');
  assert.match(block, /touchAction:\s*'pan-y'/, '触屏纵向滑动不能被阻断');
  assert.match(src, /style=\{lowContentStyle\}/, '低配档弹层必须挂上 lowContentStyle');
});
