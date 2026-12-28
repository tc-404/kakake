/**
 * 设置页镜像卡的快速切换：不依赖异步 mirrors 列表刷新，同步生效、不回退。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getSelectedMirror,
  setSelectedMirror,
  subscribeSelectedMirror,
  resolveCardSelectedMirror,
  resolveSelectedMirror,
} from '../src/web/lib/update-mirror.js';

test('快速来回切换时选择态与订阅通知同步生效', () => {
  const seen: string[] = [];
  const off = subscribeSelectedMirror((id) => seen.push(id));
  try {
    const ids = ['custom_a', 'github', 'custom_b', 'gh_proxy_com', 'custom_c'];
    for (let i = 0; i < 20; i += 1) {
      const id = ids[i % ids.length];
      setSelectedMirror(id);
      assert.equal(getSelectedMirror(), id);
    }
    assert.equal(seen.length, 20);
    assert.equal(seen[19], 'custom_c');
  } finally {
    off();
  }
});

test('卡片显式选择优先，不因 mirrors 尚未刷新而回退到自动镜像', () => {
  // 悬浮窗的解析规则：selected 必须在 mirrors 白名单内，否则回退到 activeMirrorId
  assert.equal(resolveSelectedMirror([{ id: 'github' }], 'github', 'custom_a'), 'github');
  // 卡片修复后：用户明确点选即生效，即使 mirrors 快照还是空的
  assert.equal(resolveCardSelectedMirror('custom_a', [], 'github'), 'custom_a');
  // 未显式选择时才回退到自动镜像，且必须存在于 mirrors 列表中
  assert.equal(resolveCardSelectedMirror('', [{ id: 'github' }], 'github'), 'github');
  assert.equal(resolveCardSelectedMirror('', [], 'github'), '');
});
