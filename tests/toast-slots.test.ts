import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assignDynamicSlot,
  DYNAMIC_TOAST_SLOTS,
  MAX_VISIBLE_TOASTS,
  NORMAL_TOAST_SLOTS,
  normalVisibleCount,
  releaseDynamicSlot,
} from '../src/web/lib/toast-slot-order.js';

test('全局可见上限为 6：前 3 动态槽 + 后 3 普通槽', () => {
  assert.equal(DYNAMIC_TOAST_SLOTS, 3);
  assert.equal(NORMAL_TOAST_SLOTS, 3);
  assert.equal(MAX_VISIBLE_TOASTS, 6);
});

test('动态槽按实际占用预留，普通区拿剩余名额：0+6 / 1+5 / 2+4 / 3+3', () => {
  assert.equal(normalVisibleCount(0), 6);
  assert.equal(normalVisibleCount(1), 5);
  assert.equal(normalVisibleCount(2), 4);
  assert.equal(normalVisibleCount(3), 3);
});

test('动态气泡超过 3 条时普通区不再继续缩水，异常值被夹到合法范围', () => {
  assert.equal(normalVisibleCount(4), 3);
  assert.equal(normalVisibleCount(9), 3);
  assert.equal(normalVisibleCount(-1), 6);
});

test('任意动态占用下总数恒为 6', () => {
  for (let dynamic = 0; dynamic <= 8; dynamic++) {
    assert.equal(Math.min(dynamic, DYNAMIC_TOAST_SLOTS) + normalVisibleCount(dynamic), 6);
  }
});

test('前三条动态气泡拿专属槽，第四条起走普通通知机制', () => {
  let order: string[] = [];
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    const result = assignDynamicSlot(order, id);
    order = result.order;
    assert.equal(result.dedicated, ['a', 'b', 'c'].includes(id));
  }
  assert.deepEqual(order, ['a', 'b', 'c', 'd', 'e']);
});

test('同一动态气泡反复刷新不改变槽位与顺序', () => {
  const first = assignDynamicSlot([], 'a');
  const repeated = assignDynamicSlot(first.order, 'a');
  assert.equal(first.dedicated, true);
  assert.equal(repeated.dedicated, true);
  assert.deepEqual(repeated.order, ['a']);
});

test('专属槽空出时提升普通区最早的动态气泡', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  const released = releaseDynamicSlot(order, 'b');
  assert.deepEqual(released.order, ['a', 'c', 'd', 'e']);
  assert.equal(released.promote, 'd');
});

test('普通区的动态气泡被回收不改变专属槽分配', () => {
  const order = ['a', 'b', 'c', 'd'];
  const released = releaseDynamicSlot(order, 'd');
  assert.deepEqual(released.order, ['a', 'b', 'c']);
  assert.equal(released.promote, undefined);
});

test('释放不存在的 id 不改变队列', () => {
  const released = releaseDynamicSlot(['a', 'b'], 'missing');
  assert.deepEqual(released.order, ['a', 'b']);
  assert.equal(released.promote, undefined);
});
