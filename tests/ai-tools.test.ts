/** 文件工具单测：按行分页读取 / 搜索返回命中内容 / 参数缺失的报错文案
 *
 *  背景（为什么要有这个测试）：
 *  历史 bug —— read_file 只返回文件开头且工具结果入库被截到 8000 字符，
 *  模型为了看日志中段只能换关键词反复 search_text（实测同一目录被搜 86 次），
 *  最后得出「我读不到」的错误结论。这里锁住修复后的三个行为。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runTool, runCommandTool } from '../src/ai/ai-tools.js';
import { decideExecAuth, requestExecAuth } from '../src/ai/ai-exec-gate.js';
import { applyPendingWrites, resetWriteGateCacheForTests } from '../src/ai/ai-write-gate.js';
import { configService } from '../src/core/config.service.js';
import { PATHS } from '../src/paths.js';

// data/tmp 已列入安全黑名单（框架独占），夹具放 notes 工作目录——它必须保持可写
const DIR = 'data/notes/ai-tools-test';
const ABS = path.join(PATHS.root, DIR);
const GATE_FILE = path.join(PATHS.data, 'ai', 'pending-writes.json');
const savedGate = fs.existsSync(GATE_FILE) ? fs.readFileSync(GATE_FILE, 'utf-8') : null;
fs.rmSync(ABS, { recursive: true, force: true });
fs.mkdirSync(ABS, { recursive: true });

// 造一个 1000 行的文件，第 675 行放一个独特标记（还原「日志中段读不到」的场景）
const lines = Array.from({ length: 1000 }, (_, i) => `row ${String(i + 1).padStart(4, '0')} filler`);
lines[674] = 'row 0675 NEEDLE_IN_MIDDLE';
fs.writeFileSync(path.join(ABS, 'big.txt'), lines.join('\n'), 'utf-8');
fs.writeFileSync(path.join(ABS, 'small.txt'), 'a\nb\nc', 'utf-8');

// —— 1. 默认只给前 400 行，并明确告知总数与后续读法 ——
let r = runTool('read_file', { path: `${DIR}/big.txt` }, 's');
assert.equal(r.ok, true);
assert.match(r.output, /共 1000 行/, '1: 头部应给出总行数');
assert.match(r.output, /本次返回第 1-400 行/, '1: 默认返回前 400 行');
assert.match(r.output, /offset:401/, '1: 应告知用 offset=401 继续读');
assert.ok(!r.output.includes('NEEDLE_IN_MIDDLE'), '1: 第 675 行不应出现在默认窗口里');

// —— 2. offset 能精确读到中段（这是「读不到」的修复点）——
r = runTool('read_file', { path: `${DIR}/big.txt`, offset: 670, limit: 10 }, 's');
assert.equal(r.ok, true);
assert.match(r.output, /本次返回第 670-679 行/, '2: offset+limit 生效');
assert.ok(r.output.includes('NEEDLE_IN_MIDDLE'), '2: 第 675 行必须能读到');

// —— 3. 超出文件尾不越界、小文件一次读完 ——
r = runTool('read_file', { path: `${DIR}/big.txt`, offset: 990, limit: 100 }, 's');
assert.match(r.output, /本次返回第 990-1000 行/, '3: 末段正确夹紧');
r = runTool('read_file', { path: `${DIR}/small.txt` }, 's');
assert.match(r.output, /共 3 行，本次返回第 1-3 行/, '3: 小文件全量返回');
assert.ok(r.output.includes('a\nb\nc'), '3: 内容完整');

// —— 4. search_text 返回「文件:行号: 该行内容」，不再是光秃秃的行号 ——
r = runTool('search_text', { query: 'NEEDLE_IN_MIDDLE', path: DIR }, 's');
assert.equal(r.ok, true);
assert.match(r.output, new RegExp(`${DIR}/big\\.txt:675: row 0675 NEEDLE_IN_MIDDLE`), '4: 命中行要带内容');

// —— 5. 一个文件里的多处命中都要列出（旧实现只用 indexOf 取第一处）——
r = runTool('search_text', { query: 'filler', path: DIR }, 's');
assert.match(r.output, /big\.txt:1: /, '5: 第 1 行命中');
assert.match(r.output, /big\.txt:10: /, '5: 第 10 行也命中（旧实现只会给第一处）');

// —— 6. 无命中时给出可诊断的信息，而不是干巴巴的「无匹配结果」——
r = runTool('search_text', { query: '绝不可能出现的串_xyz', path: DIR }, 's');
assert.equal(r.ok, true);
assert.match(r.output, /无匹配结果/, '6: 无命中');
assert.match(r.output, /绝不可能出现的串_xyz/, '6: 回显 query 便于自纠');

// —— 7. 缺 path 参数 → 报「缺少 path 参数」，不是笼统的「非法路径输入」——
r = runTool('write_file', { content: 'x' }, 's');
assert.equal(r.ok, false);
assert.match(r.output, /缺少 path 参数/, '7: 点名缺 path');
assert.ok(!r.output.includes('非法路径输入'), '7: 不应再误报非法路径');

// —— 8. search_text 的 path 可省略（默认 plugins/）——
r = runTool('search_text', { query: 'plugin_onmessage', path: '' }, 's');
assert.equal(r.ok, true, '8: 省略 path 时默认搜 plugins/');

// —— 9. write_file / edit_file：默认走「写入确认闸门」（先暂存，应用后才落盘）——
r = runTool('write_file', { path: `${DIR}/w.txt`, content: 'hello' }, 's');
assert.equal(r.ok, true);
assert.equal(r.change?.kind, 'create');
assert.equal(r.change?.staged, true, '9: 默认闸门开启，写入应先暂存');
assert.ok(!fs.existsSync(path.join(ABS, 'w.txt')), '9: 暂存阶段不落盘');
const applied = applyPendingWrites();
assert.ok(applied.applied.includes(`${DIR}/w.txt`), '9: 暂存记录应用成功');
assert.equal(fs.readFileSync(path.join(ABS, 'w.txt'), 'utf-8'), 'hello', '9: 应用后内容才落盘');

r = runTool('edit_file', { path: `${DIR}/w.txt`, oldText: 'hello', newText: 'world' }, 's');
assert.equal(r.ok, true);
assert.equal(r.change?.staged, true, '9: 编辑同样先暂存');
assert.equal(fs.readFileSync(path.join(ABS, 'w.txt'), 'utf-8'), 'hello', '9: 应用前磁盘保持旧值');
assert.ok(applyPendingWrites().applied.includes(`${DIR}/w.txt`), '9: 编辑应用成功');
assert.equal(fs.readFileSync(path.join(ABS, 'w.txt'), 'utf-8'), 'world', '9: 应用后替换生效');

// —— 9b. 关闭闸门（aiWriteConfirm=false）恢复直写行为，工作流与旧版一致 ——
const savedConfig = configService.getConfig();
const configFileExisted = fs.existsSync(PATHS.config);
configService.saveConfig({ ...savedConfig, aiWriteConfirm: false });
try {
  r = runTool('write_file', { path: `${DIR}/direct.txt`, content: 'direct' }, 's');
  assert.equal(r.ok, true);
  assert.ok(!r.change?.staged, '9b: 直写模式无 staged 标记');
  assert.equal(fs.readFileSync(path.join(ABS, 'direct.txt'), 'utf-8'), 'direct', '9b: 直写立即生效');
} finally {
  if (configFileExisted) configService.saveConfig(savedConfig);
  else fs.rmSync(PATHS.config, { force: true });
  // 重置回默认读态，避免影响后续用例
  configService.getConfig();
}

// —— 10. 越界路径仍被拒绝（白名单没被放宽）——
r = runTool('read_file', { path: 'src/ai/ai-agent.ts' }, 's');
assert.equal(r.ok, false, '10: src/ 不可读');

// —— 11. 框架关键文件/目录黑名单：防「提示注入后改 config.json 关掉自己的写确认闸门」——
// 写 config.json 被拒（config.json 持有 aiWriteConfirm / inboundGuard 两个安全开关）
r = runTool('write_file', { path: 'data/config.json', content: '{"aiWriteConfirm":false}' }, 's');
assert.equal(r.ok, false, '11: 写 data/config.json 必须被拒');
assert.match(r.output, /安全策略禁止访问/, '11: 拒绝原因应点名安全策略');
r = runTool('edit_file', { path: 'data/config.json', oldText: 'x', newText: 'y' }, 's');
assert.equal(r.ok, false, '11: 编辑 data/config.json 同样被拒');
r = runTool('read_file', { path: 'data/connections.json' }, 's');
assert.equal(r.ok, false, '11: 连接密钥文件读写均拒');
// 框架独占目录：会话/暂存/审计（data/ai）、更新暂存、一次性下载
r = runTool('read_file', { path: 'data/ai/providers.json' }, 's');
assert.equal(r.ok, false, '11: 上游档案（明文 apiKey）不可读');
r = runTool('write_file', { path: 'data/ai/sessions/evil.jsonl', content: '{}' }, 's');
assert.equal(r.ok, false, '11: 会话目录不可写');
r = runTool('write_file', { path: 'data/ai/pending-writes.json', content: '[]' }, 's');
assert.equal(r.ok, false, '11: 写入确认闸门的暂存区不可被模型改写');
r = runTool('write_file', { path: 'data/tmp/evil.txt', content: 'x' }, 's');
assert.equal(r.ok, false, '11: data/tmp 为框架独占');
r = runTool('write_file', { path: 'data/update-staging/evil.zip', content: 'x' }, 's');
assert.equal(r.ok, false, '11: 更新暂存目录不可写');
r = runTool('write_file', { path: 'data/plugins.json', content: '{}' }, 's');
assert.equal(r.ok, false, '11: 插件启停状态不可被模型改写');
// search_text 逐文件过黑名单：从 data/ 搜索不得把 config.json 的内容带进上下文
r = runTool('search_text', { query: 'aiWriteConfirm', path: 'data' }, 's');
assert.equal(r.ok, true);
assert.ok(!r.output.includes('data/config.json'), '11: 搜索结果不得含黑名单文件');
// 合法工作目录不得误伤：技能包目录仍可通过安全层（此刻闸门已复位为开 → 走暂存而非直写）
r = runTool('write_file', { path: 'data/skills/my-skill/SKILL.md', content: '# skill' }, 's');
assert.equal(r.ok, true, '11: 技能包目录必须仍可写（过安全层入暂存）');
assert.equal(r.change?.staged, true, '11: 未被黑名单拦截，正常进入写入确认流程');

// —— 12. run_command：命令里的嵌套引号必须完整传给解释器（Windows cmd 曾把引号吃掉）——
const quoteCmd = 'node -e "console.log(\'QUOTE_OK\')"';
const quoted = await runCommandTool({ command: quoteCmd }, 'quote-test', (ev) => {
  if (ev.type === 'exec_auth_required' && typeof ev.authId === 'string') {
    decideExecAuth(ev.authId, 'once', typeof ev.sessionId === 'string' ? ev.sessionId : undefined);
  }
});
assert.equal(quoted.ok, true, '12: 嵌套引号必须完整传给 node，而不是被 Windows cmd 解析掉');
assert.match(quoted.output, /QUOTE_OK/, '12: 解释器应收到完整源码并输出标记');

// —— 13. 命令已授权但退出码非 0：报「执行失败」，不能再写成「操作被拒绝」——
const nonzero = await runCommandTool({ command: 'node -e "process.exit(3)"' }, 'exit-code-test', (ev) => {
  if (ev.type === 'exec_auth_required' && typeof ev.authId === 'string') {
    decideExecAuth(ev.authId, 'once', typeof ev.sessionId === 'string' ? ev.sessionId : undefined);
  }
});
assert.equal(nonzero.ok, false, '13: 命令退出码非 0 必须判失败');
assert.match(nonzero.output, /退出码: 3/, '13: 输出应带真实退出码');
assert.ok(!nonzero.output.includes('操作被拒绝'), '13: 授权已通过的命令执行失败不应误报为权限拒绝');

// —— 13b. run_command 不得用 ../ 跳出 AI 工作区，绕过写入确认闸门 ——
let escapedAuth = false;
const escaped = await runCommandTool(
  { command: 'node --check "..\\..\\plugins\\GF-plugin-tuwen\\index.js"' },
  'escape-test',
  (ev) => { if (ev.type === 'exec_auth_required') escapedAuth = true; },
);
assert.equal(escaped.ok, false, '13b: 路径穿越命令必须被拦截');
assert.match(escaped.output, /路径穿越/, '13b: 失败原因应明确指出路径穿越');
assert.equal(escapedAuth, false, '13b: 拦截发生在授权之前，不应弹出授权窗');

// —— 14. 授权决定必须绑定会话：拿到 id 也不能跨会话替别人放行 ——
let authId = '';
const authWait = requestExecAuth('sess-a', 'echo bound', (ev) => {
  if (ev.type === 'exec_auth_required' && typeof ev.authId === 'string') authId = ev.authId;
});
assert.ok(authId, '14: 授权请求应广播 authId');
assert.equal(decideExecAuth(authId, 'once', 'sess-b'), false, '14: 跨会话决定必须被拒');
assert.equal(decideExecAuth(authId, 'once', 'sess-a'), true, '14: 本会话决定应生效');
assert.equal(await authWait, 'once', '14: 等待中的工具应收到 once');

fs.rmSync(ABS, { recursive: true, force: true });
// 恢复闸门持久化：只撤掉本次测试产生的记录，绝不删掉用户已有的应用历史
if (savedGate === null) fs.rmSync(GATE_FILE, { force: true });
else fs.writeFileSync(GATE_FILE, savedGate, 'utf-8');
// 文件恢复了还要清内存缓存：否则后续测试模块再 saveStore 会把测试态写回去
resetWriteGateCacheForTests();
console.log('文件工具 11 项场景全部通过（含黑名单扩展）');
