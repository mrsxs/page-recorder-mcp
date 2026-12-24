// 流程：流程目录里的模块挂成 MCP 工具（bridge/flows.js）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createFlows } = createRequire(import.meta.url)('../bridge/flows.js');
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'pr-flows-')); chmodSync(d, 0o700); return d; };
const put = (dir, name, src) => { mkdirSync(join(dir, name), { recursive: true, mode: 0o755 }); chmodSync(join(dir, name), 0o755); writeFileSync(join(dir, name, 'flow.mjs'), src); };
const echo = `export default { name: '示例', tools: [
  { name: 'demo_echo', description: '回声', inputSchema: { type: 'object', properties: { x: { type: 'string' } } }, annotations: { readOnlyHint: true },
    run: async (args, ctx) => { ctx.log('开始'); const r = await ctx.call('脚本A', 'getX', { q: args.x }); return { got: r.data, x: args.x }; } },
  { name: 'demo_fail', run: async (args, ctx) => { ctx.log('第一步做完'); throw new Error('第二步失败'); } },
] };`;
const fakeExt = () => {
  const calls = [];
  let active = 0, peak = 0;
  const extCall = async (method, params, timeout, browser) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    calls.push({ method, params, timeout, browser });
    return { ok: true, data: { echo: params.args && params.args.q } };
  };
  return { calls, extCall, peak: () => peak };
};
const make = (dir, ext, reserved = () => false) => createFlows({ dir, reserved, extCall: ext.extCall, log: () => {} });

test('流程目录里的模块挂成工具：说明带流程名，调用经 extCall 发、带过程记录', async () => {
  const dir = fresh(); put(dir, 'demo', echo);
  const ext = fakeExt(), flows = make(dir, ext);
  const tools = await flows.list();
  assert.deepEqual(tools.map((t) => t.name), ['demo_echo', 'demo_fail']);
  assert.match(tools[0].description, /^【流程：示例】回声/);
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true });
  assert.deepEqual(tools[1].inputSchema, { type: 'object', properties: {} });
  const r = await flows.call('demo_echo', { x: 'hi' }, { browser: '主 Chrome' });
  assert.deepEqual(r, { result: { got: { echo: 'hi' }, x: 'hi' }, log: ['开始'] });
  const { deadline } = ext.calls[0].params; delete ext.calls[0].params.deadline;
  assert.ok(deadline > Date.now() + 15 * 60000 && deadline <= Date.now() + 20 * 60000, '带上流程自己的截止时刻');
  assert.deepEqual(ext.calls[0], { method: 'call', params: { source: 'ai', recording: '脚本A', api: 'getX', args: { q: 'hi' } }, timeout: 90000, browser: '主 Chrome' });
  assert.equal(await flows.call('not_a_flow', {}), null);
  await assert.rejects(flows.call('demo_fail', {}), (e) => /第二步失败/.test(e.message) && /第一步做完/.test(e.message));
});

test('流程快到总时限时，单次调用也只等到流程的截止时间（流程停了，派出去还没发的请求不能再发）', async () => {
  const dir = fresh(); put(dir, 'demo', echo);
  const ext = fakeExt(), flows = createFlows({ dir, reserved: () => false, extCall: ext.extCall, log: () => {}, runTimeoutMs: 3000 });
  await flows.call('demo_echo', { x: '1' }); assert.ok(ext.calls[0].timeout > 0 && ext.calls[0].timeout <= 3000, String(ext.calls[0].timeout));
});

test('几个流程同时调接口也一个个发', async () => {
  const dir = fresh(); put(dir, 'demo', echo);
  const ext = fakeExt(), flows = make(dir, ext);
  await Promise.all([1, 2, 3, 4].map((i) => flows.call('demo_echo', { x: String(i) })));
  assert.equal(ext.peak(), 1);
  assert.equal(ext.calls.length, 4);
});

test('名字不对、和已有工具重名的流程不加载，记下原因；别的流程照常', async () => {
  const dir = fresh();
  put(dir, 'a', echo);
  put(dir, 'b', `export default { tools: [{ name: 'Bad-Name', run() {} }] };`);
  put(dir, 'c', `export default { tools: [{ name: 'list_recordings', run() {} }] };`);
  put(dir, 'd', `export default { tools: [{ name: 'demo_echo', run() {} }] };`);
  const flows = make(dir, fakeExt(), (n) => n === 'list_recordings');
  assert.deepEqual((await flows.list()).map((t) => t.name), ['demo_echo', 'demo_fail']);
  const errs = (await flows.errors()).join('\n');
  assert.match(errs, /Bad-Name/); assert.match(errs, /list_recordings.*重名/); assert.match(errs, /demo_echo.*重名/);
});

test('别的用户能写的流程目录不加载', { skip: process.platform === 'win32' }, async () => {
  const dir = fresh(); put(dir, 'demo', echo);
  chmodSync(dir, 0o777);
  const flows = make(dir, fakeExt());
  assert.deepEqual(await flows.list(), []);
  assert.match((await flows.errors()).join(), /别的用户也能写/);
  chmodSync(dir, 0o700); chmodSync(join(dir, 'demo'), 0o777);
  assert.deepEqual(await make(dir, fakeExt()).list(), []);
});

test('流程改了，下次列工具就是新的；没有流程目录时没有工具', async () => {
  assert.deepEqual(await make(join(tmpdir(), 'pr-flows-没有这个目录'), fakeExt()).list(), []);
  const dir = fresh(); put(dir, 'demo', echo);
  const flows = make(dir, fakeExt());
  assert.equal((await flows.list()).length, 2);
  put(dir, 'demo', `export default { name: '示例2', tools: [{ name: 'demo_new', run: () => 1 }] };`);
  const later = new Date(Date.now() + 5000); utimesSync(join(dir, 'demo', 'flow.mjs'), later, later);
  assert.deepEqual((await flows.list()).map((t) => t.name), ['demo_new']);
});

test('流程目录是个文件、流程加载卡住：只是没有流程工具，不报错不卡住', async () => {
  const base = fresh();
  const file = join(base, 'flows'); writeFileSync(file, 'x');
  const flows = make(file, fakeExt());
  assert.deepEqual(await flows.list(), []);
  assert.match((await flows.errors()).join(), /不是文件夹/);
  const dir = fresh(); put(dir, 'hang', `await new Promise(() => {}); export default {};`); put(dir, 'ok', echo);
  const slow = createFlows({ dir, reserved: () => false, extCall: fakeExt().extCall, log: () => {}, importTimeoutMs: 50 });
  assert.deepEqual((await slow.list()).map((t) => t.name), ['demo_echo', 'demo_fail']);
  assert.match((await slow.errors()).join(), /加载超过/);
});

test('工具名不能带连续下划线（录制拆出的工具都是 脚本__接口）；一个工具不合格整个流程都不挂', async () => {
  const dir = fresh();
  put(dir, 'a', `export default { tools: [{ name: 'shein__run', run() {} }] };`);
  put(dir, 'b', `export default { tools: [{ name: 'shop_submit', run() {} }, { name: 'shop_check', run: 1 }] };`);
  const flows = make(dir, fakeExt());
  assert.deepEqual(await flows.list(), []);
  const errs = (await flows.errors()).join('\n');
  assert.match(errs, /shein__run/); assert.match(errs, /shop_check/);
});

test('超时：AI 拿到超时错误，之后流程再调接口一律拦下', async () => {
  const dir = fresh();
  put(dir, 'slow', `export default { tools: [{ name: 'slow_submit', run: async (a, ctx) => { await new Promise((r) => setTimeout(r, 80)); globalThis.__late = await ctx.call('脚本A', 'submit').then(() => 'sent', (e) => e.message); } }] };`);
  const ext = fakeExt();
  const flows = createFlows({ dir, reserved: () => false, extCall: ext.extCall, log: () => {}, runTimeoutMs: 20 });
  await assert.rejects(flows.call('slow_submit', {}), /还没结束，已停止/);
  await new Promise((r) => setTimeout(r, 150));
  assert.match(globalThis.__late, /已超时停止/);
  assert.equal(ext.calls.length, 0);
});

test('别的用户能改的流程文件不加载', { skip: process.platform === 'win32' }, async () => {
  const dir = fresh(); put(dir, 'demo', echo);
  writeFileSync(join(dir, 'single.mjs'), echo.replace(/demo_/g, 'single_'));
  chmodSync(join(dir, 'single.mjs'), 0o666);
  mkdirSync(join(dir, 'demo', 'lib')); writeFileSync(join(dir, 'demo', 'lib', 'x.mjs'), 'export const x = 1;');
  chmodSync(join(dir, 'demo', 'lib', 'x.mjs'), 0o666);
  const flows = make(dir, fakeExt());
  assert.deepEqual(await flows.list(), []);
  assert.match((await flows.errors()).join('\n'), /single\.mjs 别的用户也能写[\s\S]*x\.mjs 别的用户也能写|x\.mjs 别的用户也能写[\s\S]*single\.mjs 别的用户也能写/);
});
