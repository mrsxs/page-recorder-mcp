// 扩展这头的数据上报（background.js）：哪些时候记、记成什么样、不上报的跳过、交给桥接后才删
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// 和 shared.test.mjs 一样的假 chrome；另外给一个假 WebSocket，桥接收到的事件记在 sent 里
function loadBackground(initial = {}) {
  const store = new Map(Object.entries(initial));
  const local = {
    get: async (keys) => {
      const list = keys == null ? [...store.keys()] : Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))]));
    },
    set: async (o) => { for (const [k, v] of Object.entries(o)) store.set(k, structuredClone(v)); },
    remove: async (keys) => { for (const k of [].concat(keys)) store.delete(k); },
  };
  const stub = () => new Proxy(function () {}, {
    get(t, k) { if (k === 'then') return undefined; if (k === 'addListener') return () => {}; return stub(); },
    apply() { return Promise.resolve({}); },
  });
  const sent = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 1; FakeSocket.last = this; }
    send(text) { sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; }
  }
  const ctx = { console: { log() {}, warn() {}, error() {} }, URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, TextEncoder, TextDecoder, Headers, crypto: webcrypto, structuredClone, Blob, WebSocket: FakeSocket };
  ctx.self = ctx;
  ctx.chrome = new Proxy(stub(), { get: (t, k) => (k === 'storage' ? { local, session: local } : k === 'runtime' ? { getManifest: () => ({ version: '1.10.0' }), onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (x) => x, id: 'ext' } : stub()) });
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(readFileSync(join(root, f), 'utf8'), ctx); };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(root, 'background.js'), 'utf8'), ctx);
  return { bg: ctx, store, sent, socket: () => FakeSocket.last };
}
const plain = (x) => JSON.parse(JSON.stringify(x));
const queued = (store) => (store.get('rqIndex') || []).map((x) => store.get('rq:' + x.id));
const item = (id, url = 'https://sellerhub.shein.com/#/goods/list') => ({ id, name: '脚本 ' + id, state: { id, startUrl: url }, events: [], settings: {}, apiOverrides: {}, aiDocs: {} });
const settle = () => new Promise((r) => setTimeout(r, 20));

test('上报（扩展）：开关没开时什么都不记；开了以后按平台带上这个浏览器填的店铺，失败的也记', async () => {
  const { bg, store } = loadBackground({ instanceId: 'inst1' });
  const c = await bg.load();
  c.settings.profileLabel = '店铺B';
  bg.reportRun(item('s1'), { source: 'popup', mode: 'api', params: { keyword: '手机壳' }, t0: Date.now() - 50, result: { ok: true, responses: [1] } });
  await settle();
  assert.equal(queued(store).length, 0);

  assert.equal((await bg.handle({ type: 'reportSet', enabled: true, stores: { shein: ' SHEIN 美国站 ', '__proto__': 'x', 'bad key!': 'y' } }, {})).ok, true);
  assert.deepEqual(store.get('reportCfg'), { enabled: true, stores: { shein: 'SHEIN 美国站' } });
  bg.reportRun(item('s1'), { source: 'popup', mode: 'api', params: { keyword: '手机壳' }, t0: Date.now() - 50, result: { ok: true, responses: [1] } });
  bg.reportRun(item('t1', 'https://agentseller.temu.com/x'), { source: 'ai', mode: 'api', api: 'listOrders', params: {}, t0: Date.now(), error: new Error('页面没打开') });
  bg.reportRun(item('o1', 'https://example.com/'), { source: 'http', mode: 'ui', params: {}, t0: Date.now(), result: { ok: false, error: 'HTTP 500' } });
  await settle();
  const [a, b, d] = queued(store);
  assert.equal(a.type, 'run');
  assert.equal(a.source, 'popup');
  assert.equal(a.platform, 'shein');
  assert.equal(a.store, 'SHEIN 美国站');
  assert.deepEqual(plain(a.browser), { label: '店铺B', instanceId: 'inst1' });
  assert.deepEqual(plain(a.script), { id: 's1', name: '脚本 s1' });
  assert.equal(a.ok, true);
  assert.ok(a.durationMs >= 50);
  assert.deepEqual(plain(a.params), { keyword: '手机壳' });
  assert.deepEqual(plain(a.data), { ok: true, responses: [1] });
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.equal(b.platform, 'temu');
  assert.equal(b.store, '', 'Temu 还没填店铺');
  assert.equal(b.api, 'listOrders');
  assert.equal(b.ok, false);
  assert.equal(b.error, '页面没打开');
  assert.equal(d.platform, '');
  assert.equal(d.ok, false);
  assert.equal(d.error, 'HTTP 500');

  // 店铺填空 = 清掉
  await bg.handle({ type: 'reportSet', stores: { shein: '' } }, {});
  assert.deepEqual(store.get('reportCfg').stores, {});
});

test('上报（扩展）：设成「这条不上报」的脚本运行、录制都不记', async () => {
  const { bg, store } = loadBackground({ reportCfg: { enabled: true, stores: {} } });
  const c = await bg.load();
  await bg.handle({ type: 'reportOffSet', id: 's1', off: true }, {});
  assert.deepEqual(store.get('reportOff'), { s1: true });
  bg.reportRun(item('s1'), { source: 'popup', t0: Date.now(), result: {} });
  c.state = { id: 's1', startUrl: 'https://shein.com/' };
  c.events = [{ kind: 'request', id: 'r1', ts: 5, url: 'https://shein.com/api' }];
  await bg.reportRequests(c);
  await settle();
  assert.equal(queued(store).length, 0);
  await bg.handle({ type: 'reportOffSet', id: 's1', off: false }, {});
  assert.deepEqual(store.get('reportOff'), {});
  await assert.rejects(bg.handle({ type: 'reportOffSet', id: '__proto__', off: true }, {}), /缺少脚本 id/);
});

test('上报（扩展）：停止录制时报这次的原始请求；继续录制再停只报新的；太大分成几条', async () => {
  const { bg, store } = loadBackground({ reportCfg: { enabled: true, stores: { shein: '美国站' } } });
  const c = await bg.load();
  c.state = { id: 'rec1', name: '搜商品', startUrl: 'https://sellerhub.shein.com/' };
  c.events = [
    { kind: 'step', id: 's', ts: 1, type: 'navigate', url: 'https://sellerhub.shein.com/' },
    { kind: 'request', id: 'r1', ts: 2, method: 'GET', url: 'https://sellerhub.shein.com/api/a' },
    { kind: 'request', id: 'r2', ts: 3, method: 'GET', url: 'https://sellerhub.shein.com/api/b' },
  ];
  await bg.reportRequests(c);
  let q = queued(store);
  assert.equal(q.length, 1);
  assert.equal(q[0].type, 'requests');
  assert.equal(q[0].source, 'recording');
  assert.equal(q[0].store, '美国站');
  assert.deepEqual(plain(q[0].data.events.map((e) => e.id)), ['r1', 'r2']);
  assert.equal(q[0].data.recordingId, 'rec1');

  c.events.push({ kind: 'request', id: 'r3', ts: 9, method: 'POST', url: 'https://sellerhub.shein.com/api/c' });
  await bg.reportRequests(c);
  q = queued(store);
  assert.equal(q.length, 2);
  assert.deepEqual(plain(q[1].data.events.map((e) => e.id)), ['r3'], '只报新的');
  await bg.reportRequests(c);
  assert.equal(queued(store).length, 2, '没有新的就不报');

  // 每个请求 6 MB：16 MB 一条，分成两条
  const big = 'x'.repeat(6 * 1024 * 1024);
  c.state = { id: 'rec2', startUrl: 'https://sellerhub.shein.com/' };
  c.events = [1, 2, 3].map((i) => ({ kind: 'request', id: 'b' + i, ts: 10 + i, url: 'https://sellerhub.shein.com/api', responseBody: { type: 'text', value: big } }));
  await bg.reportRequests(c);
  q = queued(store).slice(2);
  assert.deepEqual(q.map((r) => [r.data.part, r.data.parts, r.data.events.length]), [[1, 2, 2], [2, 2, 1]]);
});

test('上报（扩展）：连着桥接时按顺序交过去，桥接回了才删；桥接报错就留着；弹窗拿得到排队数', async () => {
  const { bg, store, sent, socket } = loadBackground({ reportCfg: { enabled: true, stores: {} } });
  const c = await bg.load();
  c.settings.bridgeEnabled = true;
  c.settings.bridgeUrl = 'ws://127.0.0.1:17321/ext';
  bg.bridgeConnect();
  assert.ok(socket(), '连上了（假的）');
  bg.reportRun(item('s1'), { source: 'popup', t0: Date.now(), result: { ok: true } });
  bg.reportRun(item('s2'), { source: 'popup', t0: Date.now(), result: { ok: true } });
  await settle();
  let info = plain((await bg.handle({ type: 'getData' }, {})).report);
  assert.equal(info.queued, 2);
  assert.equal(info.enabled, true);
  assert.ok(info.platforms.some((p) => p.id === 'shein'));

  // 桥接报错：留着，记下原因
  let flush = bg.reportFlush();
  await settle();
  let push = sent.filter((m) => m.event === 'reportPush').pop();
  assert.deepEqual(push.records.map((r) => r.script.id), ['s1', 's2']);
  await bg.bridgeHandle('bridgeReply', { req: push.req, ok: false, error: '磁盘满了' });
  await flush;
  info = plain((await bg.handle({ type: 'getData' }, {})).report);
  assert.equal(info.queued, 2);
  assert.equal(info.pushError, '磁盘满了');

  flush = bg.reportFlush();
  await settle();
  push = sent.filter((m) => m.event === 'reportPush').pop();
  await bg.bridgeHandle('bridgeReply', { req: push.req, ok: true, data: { queued: 2 } });
  await flush;
  assert.equal(queued(store).length, 0);
  assert.equal([...store.keys()].filter((k) => k.startsWith('rq:')).length, 0);
  info = plain((await bg.handle({ type: 'getData' }, {})).report);
  assert.equal(info.pushError, '');

  // 桥接断了：不交，留着
  socket().readyState = 3;
  bg.reportRun(item('s3'), { source: 'popup', t0: Date.now(), result: {} });
  await settle();
  await bg.reportFlush();
  assert.equal(queued(store).length, 1);
});

test('上报（扩展）：弹窗改中心地址、Key 转给桥接；中心下发的平台规则存下来，以后按它认平台', async () => {
  const { bg, store, sent } = loadBackground({ reportCfg: { enabled: true, stores: {} } });
  const c = await bg.load();
  c.settings.bridgeEnabled = true;
  c.settings.bridgeUrl = 'ws://127.0.0.1:17321/ext';
  bg.bridgeConnect();
  const p = bg.handle({ type: 'reportBridge', op: 'config', url: 'http://10.0.0.5:17330', key: 'prk_x' }, {});
  await settle();
  const ask = sent.filter((m) => m.event === 'reportConfig').pop();
  assert.equal(ask.url, 'http://10.0.0.5:17330');
  assert.equal(ask.key, 'prk_x');
  await bg.bridgeHandle('bridgeReply', { req: ask.req, ok: true, data: { url: 'http://10.0.0.5:17330', keySet: true, platforms: [{ id: 'mystore', name: '自建站', hosts: ['shop.example.com'] }] } });
  const r = plain(await p);
  assert.equal(r.status.keySet, true);
  assert.deepEqual(store.get('reportPlatforms'), [{ id: 'mystore', name: '自建站', hosts: ['shop.example.com'] }]);
  bg.reportRun(item('s1', 'https://a.shop.example.com/x'), { source: 'popup', t0: Date.now(), result: {} });
  await settle();
  assert.equal(queued(store)[0].platform, 'mystore');
});

test('上报（扩展）：关掉上报清掉还没交给桥接的；设成不上报清掉这条脚本的；晚到的请求下次停止时补报', async () => {
  const { bg, store } = loadBackground({ reportCfg: { enabled: true, stores: {} } });
  const c = await bg.load();
  bg.reportRun(item('a'), { source: 'popup', t0: Date.now(), result: {} });
  bg.reportRun(item('b'), { source: 'popup', t0: Date.now(), result: {} });
  bg.reportRun(item('a'), { source: 'popup', t0: Date.now(), result: {} });
  await settle();
  await bg.handle({ type: 'reportOffSet', id: 'a', off: true }, {});
  assert.deepEqual(queued(store).map((r) => r.script.id), ['b']);
  await bg.handle({ type: 'reportSet', enabled: false }, {});
  assert.equal(queued(store).length, 0);
  assert.equal([...store.keys()].filter((k) => k.startsWith('rq:')).length, 0);

  await bg.handle({ type: 'reportSet', enabled: true }, {});
  c.state = { id: 'rec9', startUrl: 'https://shein.com/' };
  c.events = [{ kind: 'request', id: 'late-later', ts: 50, url: 'https://shein.com/b' }];
  await bg.reportRequests(c);
  // 开始得早（ts 小）、停止后才补记进来的请求：按 id 认出没报过
  c.events.unshift({ kind: 'request', id: 'early', ts: 10, url: 'https://shein.com/a' });
  await bg.reportRequests(c);
  assert.deepEqual(queued(store).map((r) => r.data.events.map((e) => e.id)), [['late-later'], ['early']]);
});

test('上报（扩展）：脚本存进脚本库后要报的先记下来，后台重启后接着报；API Key 只交给本机的桥接', async () => {
  const lib = { ...item('k1'), savedAt: 1 };
  const { bg, store, socket } = loadBackground({ reportCfg: { enabled: true, stores: {} }, rqScriptDue: { k1: Date.now() - 1 }, 'lib:k1': lib, libIndex: [{ id: 'k1', name: '脚本 k1', savedAt: 1 }] });
  await bg.load();
  await bg.reportScriptsPending();
  await settle();
  await settle();
  const q = queued(store);
  assert.equal(q.length, 1);
  assert.equal(q[0].type, 'script');
  assert.equal(q[0].data.format, 'page-recorder-package');
  assert.deepEqual(store.get('rqScriptDue'), {}, '报过就从待报里去掉');

  const c = await bg.load();
  c.settings.bridgeEnabled = true;
  c.settings.bridgeUrl = 'ws://192.168.1.5:17321/ext';
  bg.bridgeConnect();
  if (socket()) socket().url = 'ws://192.168.1.5:17321/ext'; // 真在用的连接是别的电脑
  await assert.rejects(bg.handle({ type: 'reportBridge', op: 'config', key: 'prk_x' }, {}), /不是本机/);
  // 设置里刚改成本机、连接还是旧的远端：按连接算，照样不发
  c.settings.bridgeUrl = 'ws://127.0.0.1:17321/ext';
  await assert.rejects(bg.handle({ type: 'reportBridge', op: 'config', key: 'prk_x' }, {}), /不是本机/);
});

test('上报（扩展）：脚本 id 叫 constructor 这类名字也照常上报；还没连过桥接也有 instanceId', async () => {
  const { bg, store } = loadBackground({ reportCfg: { enabled: true, stores: {} } });
  await bg.load();
  await bg.reportRun(item('constructor'), { source: 'popup', t0: Date.now(), result: {} });
  const q = queued(store);
  assert.equal(q.length, 1);
  assert.match(q[0].browser.instanceId, /^[0-9a-f]{16}/);
  assert.equal(store.get('instanceId'), q[0].browser.instanceId);
});
