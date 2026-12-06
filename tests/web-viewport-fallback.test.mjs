/**
 * 旧 WebView dvh 兜底的回归测试。
 *
 * 这不是普通的样式偏好，而是 Android 13 / OPPO 等旧 WebView 机型上
 * 「全局无法上下滑动」的直接修复。必须保证：
 *  1. 兜底文件在 globals.css 最后导入（未分层规则要压过 Tailwind utilities）
 *  2. 兜底被 @supports not (height: 1dvh) 守卫（支持 dvh 的浏览器零变化）
 *  3. 源码里用到的每个 dvh 工具类都有对应兜底（防将来新增遗漏）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const WEB = path.join(process.cwd(), 'src', 'web');
const GLOBALS = path.join(WEB, 'styles', 'globals.css');
const FALLBACK = path.join(WEB, 'styles', 'viewport-fallback.css');

/** Tailwind 类名里的特殊字符转义成 CSS 选择器可用的形式 */
function toCssClass(cls) {
  return cls.replace(/[[\]().,]/g, '\\$&');
}

test('globals.css 在最后导入 viewport-fallback.css', () => {
  const css = fs.readFileSync(GLOBALS, 'utf8');
  const imports = [...css.matchAll(/@import\s+'([^']+)'/g)].map((m) => m[1]);
  assert.ok(imports.includes('./viewport-fallback.css'), '必须导入兜底文件');
  assert.equal(imports.at(-1), './viewport-fallback.css', '必须最后导入');
});

/** 去掉 CSS 注释，避免注释里的 dvh 字样干扰断言 */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

test('兜底规则被 @supports not (height: 1dvh) 守卫', () => {
  const css = stripComments(fs.readFileSync(FALLBACK, 'utf8'));
  const guard = css.match(/@supports\s+not\s*\(height:\s*1dvh\)\s*\{[\s\S]*\}/);
  assert.ok(guard, '必须有守卫，否则影响新浏览器');
  // 守卫之外不允许出现高度声明（否则会无条件生效）
  const outside = css.replace(guard[0], '');
  assert.doesNotMatch(outside, /(height|max-height|min-height)\s*:/, '高度声明必须全在守卫内');
});

test('源码用到的每个 dvh 工具类都有兜底', () => {
  const used = new Set();
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(tsx?|css)$/.test(name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      // 匹配 h-dvh / max-h-dvh / min-h-[100dvh] / h-[100dvh] / max-h-[min(...dvh...)]
      const re = /(?:^|[\s"'`{])((?:max-h|min-h|h)-(?:\[[^\s"'`}]*dvh[^\s"'`}]*\]|dvh))/g;
      let m;
      while ((m = re.exec(text))) used.add(m[1]);
    }
  };
  walk(WEB);

  assert.ok(used.size > 0, '夹具前提：源码里确实用了 dvh');
  const fallback = fs.readFileSync(FALLBACK, 'utf8');
  const missing = [...used].filter((cls) => {
    // 兜底文件里类名可能用逗号分组，逐行拆开匹配
    return !fallback.includes('.' + toCssClass(cls));
  });
  assert.deepEqual(missing, [], `缺少兜底的类：${missing.join(', ')}`);
});

test('兜底值使用 vh 而非 dvh', () => {
  const css = stripComments(fs.readFileSync(FALLBACK, 'utf8'));
  const body = css.match(/@supports\s+not\s*\(height:\s*1dvh\)\s*\{([\s\S]*)\}/)?.[1] ?? '';
  // 只取每条声明的值部分（冒号右、分号左），选择器类名里的 dvh 不算
  const values = [...body.matchAll(/:\s*([^;{}]+);/g)].map((m) => m[1].trim());
  assert.ok(values.length > 0, '夹具前提：有可检查的声明');
  assert.doesNotMatch(values.join('|'), /\d+dvh/, '兜底值里不能再出现 dvh');
  assert.ok(values.includes('100vh'), '必须有 100vh 主兜底');
});
