import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serializeDetail } from '../src/core/log-format.js';

const root = new URL('../', import.meta.url);

test('上传请求的大 base64 载荷只留长度标记，不进日志详情', () => {
  const payload = {
    file_type: 4,
    file_name: 'video.mp4',
    file_data: 'A'.repeat(3_000_000),
  };
  const detail = serializeDetail(payload) ?? '';
  assert.ok(detail.length <= 2048, `详情应当有上限，实际 ${detail.length}`);
  assert.match(detail, /video\.mp4/);
  assert.match(detail, /已省略 3000000 字符/);
  assert.ok(!detail.includes('AAAAAAAA'), '不能保留 base64 原文');
});

test('传入本身就是长字符串时同样截断并保留原长度', () => {
  const detail = serializeDetail('B'.repeat(10_000), 200) ?? '';
  assert.ok(detail.length <= 200, `详情应当有上限，实际 ${detail.length}`);
  assert.match(detail, /已省略 9800 字符/);
});

test('QQ 官方动作日志不再 JSON.stringify 整个请求参数', () => {
  const manager = fs.readFileSync(fileURLToPath(new URL('src/connection/connection.manager.ts', root)), 'utf8');
  const facade = fs.readFileSync(fileURLToPath(new URL('src/proxy/runtime/facade.ts', root)), 'utf8');
  assert.ok(!manager.includes('JSON.stringify(params ?? {})'));
  assert.ok(!manager.includes('JSON.stringify(result)'));
  assert.ok(!facade.includes('JSON.stringify(call.params ?? {})'));
  assert.ok(!facade.includes('JSON.stringify(raw.payload ?? null)'));
});

test('日志写入端有单行上限，清空接口同时清磁盘文件', () => {
  const writer = fs.readFileSync(fileURLToPath(new URL('src/core/log-file-writer.ts', root)), 'utf8');
  const controller = fs.readFileSync(fileURLToPath(new URL('src/admin/api.controller.ts', root)), 'utf8');
  assert.match(writer, /serializeDetail\(rawDetail, 4096\)/);
  assert.match(writer, /export function clearLogFiles/);
  assert.match(controller, /clearLogsApi\(\)[\s\S]{0,200}clearLogFiles\(\)/);
});

test('官方群消息事件：深层字段保留、长字符串省略，结果仍是可解析的合法 JSON', () => {
  const event = {
    author: {
      avatar: `https://thirdqq.qlogo.cn/bqqthird?key=${'A'.repeat(600)}`,
      bot: false,
      id: '925A7E1C3564AD5C0424436B0AAF3819',
      member_nickname: '三个句号(有事艾特/私聊)',
      member_openid: '925A7E1C3564AD5C0424436B0AAF3819',
      member_role: 'admin',
      union_openid: '',
      username: '三个句号',
    },
    content: ' <@AC0212464E97D5C7489B0F45881D00DF> 到火山口了？',
    group_id: 'E5FBB0D46E756C2022F49EA3CF3344AE',
    group_openid: 'E5FBB0D46E756C2022F49EA3CF3344AE',
    id: `ROBOT1.0_${'x'.repeat(180)}`,
    mentions: [{
      bot: false,
      id: 'AC0212464E97D5C7489B0F45881D00DF',
      is_you: false,
      member_nickname: '外界☆不想上早八',
      member_role: 'member',
      scope: 'single',
      username: '不想上早八',
    }],
    message_scene: { ext: ['ref_msg_idx=REFIDX_x', 'msg_idx=REFIDX_y', `auth_token=${'t'.repeat(120)}`], source: 'default' },
    message_type: 103,
    msg_elements: [{
      attachments: [{
        content: '',
        content_type: 'image/jpeg',
        filename: '6C8B2DE83E38D5505D3455D67C3B4FEC.jpg',
        height: 1200,
        size: 345678,
        url: `https://multimedia.nt.qq.com.cn/download?${'u'.repeat(700)}`,
        width: 900,
      }],
      content: '',
      message_type: 103,
      msg_idx: 'REFIDX_Fn5llI4bkfPqDzCXOY83Dtmn6epBPSpMLG0S20KmXBFPrzCgZ0tSREeVZrGlzzHKEM+jmHlLw/ciOPjdKs2tnGrST66AOsvI7hZvf6Y05ryWCcOUF6DGHWl66VL+DoFZ',
    }],
    parallel_message: { msg_nodes: [{ content: '[图片]', message_type: 7 }] },
    timestamp: 1798213591,
  };
  const detail = serializeDetail(event) ?? '';
  assert.ok(detail.length <= 2048, `详情应有上限，实际 ${detail.length}`);
  const parsed = JSON.parse(detail) as typeof event;
  // 深层（第 5 层）的标量字段不能被误杀成「[…]」
  assert.equal(parsed.msg_elements[0].attachments[0].height, 1200);
  assert.equal(parsed.msg_elements[0].attachments[0].width, 900);
  assert.equal(parsed.msg_elements[0].attachments[0].content_type, 'image/jpeg');
  assert.equal(parsed.parallel_message.msg_nodes[0].content, '[图片]');
  assert.equal(parsed.group_openid, event.group_openid);
  // 超长字符串收敛成省略标记，不能留原文
  assert.match(String(parsed.author.avatar), /^\[已省略 \d+ 字符\]$/);
  assert.ok(!detail.includes('A'.repeat(600)));
  assert.ok(!detail.includes('u'.repeat(700)));
  // 不允许出现「切坏 JSON 的尾巴」
  assert.ok(!detail.includes('…[已截断'), '对象详情不应再用字符串硬切尾巴');
});

test('超长对象 / 极深结构：仍返回合法 JSON 且有省略标记', () => {
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 200; i += 1) big[`field_${i}`] = `value_${i}_${'z'.repeat(80)}`;
  const detail = serializeDetail(big, 800) ?? '';
  assert.ok(detail.length <= 800, `应压在预算内，实际 ${detail.length}`);
  const parsed = JSON.parse(detail) as Record<string, unknown>;
  assert.ok(parsed && typeof parsed === 'object');
  assert.ok(parsed['…'] || parsed._已省略, '应有省略标记');

  let deep: unknown = { leaf: '尾部数据' };
  for (let i = 0; i < 30; i += 1) deep = { [`level_${i}`]: deep };
  // 小体积的深层结构在预算内应完整保留，不因深度被提前折叠
  const deepDetail = serializeDetail(deep, 1200) ?? '';
  assert.ok(deepDetail.length <= 1200);
  const deepParsed = JSON.parse(deepDetail) as Record<string, unknown>;
  let cursor: unknown = deepParsed;
  for (let i = 29; i >= 0; i -= 1) {
    cursor = (cursor as Record<string, unknown>)[`level_${i}`];
  }
  assert.equal((cursor as Record<string, unknown>).leaf, '尾部数据');

  // 正常事件结构 + 多键数组：只截断值即可放进预算时，所有键和数组项都不能丢
  const wide = {
    content: '正文',
    list: Array.from({ length: 30 }, (_, i) => `item-${i}`),
    long: 'x'.repeat(100),
  };
  const wideDetail = serializeDetail(wide, 1200) ?? '';
  assert.ok(wideDetail.length <= 1200);
  const wideParsed = JSON.parse(wideDetail) as { list: unknown[]; content: string };
  assert.equal(wideParsed.content, '正文');
  assert.deepEqual(wideParsed.list, wide.list);
});

test('传入 JSON 字符串形式的大对象同样结构化裁剪，不被切坏', () => {
  const json = JSON.stringify({ content: '你好', items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: `条目${i}` })) });
  const detail = serializeDetail(json, 400) ?? '';
  assert.ok(detail.length <= 400);
  const parsed = JSON.parse(detail) as Record<string, unknown>;
  assert.equal(parsed.content, '你好');
  assert.ok(Array.isArray(parsed.items));
});
