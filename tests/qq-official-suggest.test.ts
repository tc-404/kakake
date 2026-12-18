import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeConnection,
  normalizeSuggestPrompts,
  QQ_SUGGEST_MAX_CHARS,
} from '../src/core/types.js';
import { withQqOfficialSuggest } from '../src/connection/qq-official-suggest.js';

const qq = (suggestPrompts?: string[]) => ({ type: 'qq_official' as const, suggestPrompts });

test('normalizeSuggestPrompts：去空白 / 去空项 / 去重 / 最多 3 条', () => {
  assert.deepEqual(normalizeSuggestPrompts(['  帮我总结  ', '', '   ', '帮我总结', '翻译一下', '还有呢', '第四条']), [
    '帮我总结', '翻译一下', '还有呢',
  ]);
});

test('normalizeSuggestPrompts：按 Unicode 码点截断到 20 字', () => {
  const long = '一二三四五六七八九十一二三四五六七八九十多出来';
  const [clipped] = normalizeSuggestPrompts([long]);
  assert.equal(Array.from(clipped ?? '').length, QQ_SUGGEST_MAX_CHARS);
  assert.equal(clipped, long.slice(0, 20));
  // 非数组 / 非字符串输入一律视作空配置
  assert.deepEqual(normalizeSuggestPrompts(undefined), []);
  assert.deepEqual(normalizeSuggestPrompts('abc'), []);
});

test('normalizeConnection：保留 qq_official 的 suggestPrompts 并清洗，空配置不落字段', () => {
  const kept = normalizeConnection({
    id: 'a', name: 'bot', type: 'qq_official', enable: true,
    suggestPrompts: [' 继续 ', '继续', ''],
  } as Parameters<typeof normalizeConnection>[0]);
  assert.deepEqual(kept.suggestPrompts, ['继续']);
  const cleared = normalizeConnection({
    id: 'a', name: 'bot', type: 'qq_official', enable: true, suggestPrompts: [],
  } as Parameters<typeof normalizeConnection>[0]);
  assert.equal('suggestPrompts' in cleared, false);
});

test('withQqOfficialSuggest：单聊文本与 Markdown 注入 suggest_prompt', () => {
  const conn = qq(['继续', '换个说法']);
  const text = withQqOfficialSuggest(conn, 'POST', '/v2/users/OPENID/messages', {
    msg_type: 0, content: '你好', msg_id: 'm1', msg_seq: 1,
  });
  assert.deepEqual(text?.suggest_prompt, [{ text: '继续' }, { text: '换个说法' }]);
  assert.equal(text?.content, '你好');

  const md = withQqOfficialSuggest(conn, 'post', '/v2/users/OPENID/messages?x=1', {
    msg_type: 2, content: '**hi**',
  });
  assert.deepEqual(md?.suggest_prompt, [{ text: '继续' }, { text: '换个说法' }]);
});

test('withQqOfficialSuggest：群聊 / 富媒体 / 非 POST / 显式传入 均不注入', () => {
  const conn = qq(['继续']);
  const groupBody = { msg_type: 0, content: 'hi' };
  assert.equal(withQqOfficialSuggest(conn, 'POST', '/v2/groups/GID/messages', groupBody), groupBody);

  const mediaBody = { msg_type: 7, content: ' ', media: { file_info: 'x' } };
  assert.equal(withQqOfficialSuggest(conn, 'POST', '/v2/users/OPENID/messages', mediaBody), mediaBody);

  const getBody = { msg_type: 0, content: 'hi' };
  assert.equal(withQqOfficialSuggest(conn, 'GET', '/v2/users/OPENID/messages', getBody), getBody);

  const filesBody = { msg_type: 0 };
  assert.equal(withQqOfficialSuggest(conn, 'POST', '/v2/users/OPENID/files', filesBody), filesBody);

  const explicitBody = { msg_type: 0, content: 'hi', suggest_prompt: [{ text: '自己传的' }] };
  assert.equal(withQqOfficialSuggest(conn, 'POST', '/v2/users/OPENID/messages', explicitBody), explicitBody);

  const noConfigBody = { msg_type: 0, content: 'hi' };
  assert.equal(withQqOfficialSuggest(qq([]), 'POST', '/v2/users/OPENID/messages', noConfigBody), noConfigBody);
  assert.equal(withQqOfficialSuggest(qq(undefined), 'POST', '/v2/users/OPENID/messages', noConfigBody), noConfigBody);
  assert.equal(withQqOfficialSuggest({ type: 'onebot', suggestPrompts: ['x'] }, 'POST', '/v2/users/O/messages', noConfigBody), noConfigBody);
});
