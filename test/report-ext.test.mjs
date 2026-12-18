// 扩展这头的数据上报（background.js）：哪些时候记、记成什么样、不上报的跳过、交给桥接后才删
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';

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
  assert.equal(q[0].at, 1, '脚本记录的时间是这一版的保存时间（中心按它挑最新版、比新旧）');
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

test('上报（扩展）：AI 改脚本库里的说明（save_api_docs）、合并出新脚本，都排进上报；上报关着不排', async () => {
  const nav = { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://sellerhub.shein.com/#/goods/list' };
  const lib = { ...item('d1'), events: [nav], savedAt: 1 };
  const { bg, store } = loadBackground({ reportCfg: { enabled: true, stores: {} }, 'lib:d1': lib, libIndex: [{ id: 'd1', name: '脚本 d1', savedAt: 1 }] });
  const c = await bg.load();
  assert.equal((await bg.saveDocsTo(c, 'd1', { description: '新说明' })).ok, true);
  assert.equal(store.get('lib:d1').aiDocs.description, '新说明');
  assert.ok(Object.hasOwn(store.get('rqScriptDue') || {}, 'd1'), '改了说明是新的一版，排进上报');
  const m = await bg.mergeRecordings(c, { parts: [{ recording: 'd1' }], name: '合并的' });
  assert.ok(Object.hasOwn(store.get('rqScriptDue'), m.id), '合并出来的新脚本也报');

  assert.equal((await bg.handle({ type: 'reportSet', enabled: false }, {})).ok, true);
  store.set('rqScriptDue', {});
  await bg.saveDocsTo(c, 'd1', { description: '再改' });
  assert.deepEqual(store.get('rqScriptDue'), {}, '上报关着不排');
});

test('set_step_wait（扩展）：按 get_recording 的步骤号设到原始操作上；0 恢复默认；有一项不对就都不改；编辑区开着的改编辑区；总时长自动放宽', async () => {
  const nav = { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://gemini.google.com/app' };
  const click = (id, ts) => ({ kind: 'step', id, ts, type: 'click', target: { selectors: ['#' + id], tag: 'button', desc: '按钮 "' + id + '"' } });
  const lib = { ...item('w1', 'https://gemini.google.com/app'), name: '生图', events: [nav, click('s2', 2), click('s3', 3)], savedAt: 1 };
  const { bg, store } = loadBackground({ reportCfg: { enabled: true, stores: {} }, 'lib:w1': lib, libIndex: [{ id: 'w1', name: '生图', savedAt: 1 }] });
  const c = await bg.load();
  const evOf = (id) => store.get('lib:w1').events.find((e) => e.id === id);
  let r = plain(await bg.setStepWaits(c, '生图', [{ step: 3, seconds: 180 }]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps.map((x) => [x.step, x.seconds]), [[3, 180]]);
  assert.match(r.steps[0].desc, /s3/);
  assert.equal(evOf('s3').maxWait, 180000);
  assert.ok(store.get('lib:w1').savedAt > 1, '改了是新的一版');
  assert.ok(Object.hasOwn(store.get('rqScriptDue') || {}, 'w1'), '和改说明一样排进上报');

  const b = bg.buildItem(store.get('lib:w1')).bundle;
  assert.equal(b.recording.steps[2].maxWait, 180000);
  assert.equal(bg.runTimeout(b, {}), 370000, '没给总时长：默认 3 分钟加上设的等待（每步再加 10 秒余量）');
  assert.equal(bg.runTimeout(b, { timeout: 60000 }), 60000, '调用方给了就按给的');
  assert.equal(bg.runTimeout(b, { timeout: 180000, timeoutAuto: true }), 370000);
  assert.equal(bg.runTimeout(b, { timeout: 900000, timeoutAuto: true }), 900000);
  assert.deepEqual(plain(await bg.bridgeHandle('runBudget', { recording: '生图' })), { ms: 370000 }, '桥接按这个时间等回放结果');

  await assert.rejects(bg.setStepWaits(c, 'w1', [{ step: 2, seconds: 30 }, { step: 9, seconds: 30 }]), /没有第 9 步：这条脚本共 3 步/);
  assert.equal(evOf('s2').maxWait, undefined, '有一项不对就都不改');
  await assert.rejects(bg.setStepWaits(c, 'w1', [{ step: 2, seconds: 601 }]), /0 到 600/);
  await assert.rejects(bg.setStepWaits(c, 'w1', [{ step: 1.5, seconds: 1 }]), /整数/);
  await assert.rejects(bg.setStepWaits(c, 'w1', []), /至少给一项/);
  await assert.rejects(bg.setStepWaits(c, '没有这条', [{ step: 1, seconds: 1 }]), /脚本库中没有/);

  r = plain(await bg.setStepWaits(c, 'w1', [{ step: 3, seconds: 0 }]));
  assert.equal(r.steps[0].seconds, null);
  assert.equal(evOf('s3').maxWait, undefined, '0 是恢复默认');

  // 这条正在编辑区打开着：改编辑区的，再同步进脚本库
  Object.assign(c.state, { id: 'w1', recording: true, startUrl: lib.state.startUrl });
  c.events = structuredClone(lib.events);
  await assert.rejects(bg.setStepWaits(c, 'w1', [{ step: 2, seconds: 5 }]), /正在录制/);
  c.state.recording = false;
  await bg.setStepWaits(c, 'w1', [{ step: 2, seconds: 5 }]);
  assert.equal(c.events.find((e) => e.id === 's2').maxWait, 5000);
  assert.equal(evOf('s2').maxWait, 5000, '同步进了脚本库');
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

test('经中心同步（扩展）：读列表记下团队共享状态、清掉脚本库里没了的接收记录；接收时带上确认时的版本，收下后记住是中心的哪一版', async () => {
  const { bg, store, sent } = loadBackground({
    instanceId: 'inst1', reportCfg: { enabled: true, stores: {} },
    'lib:a': { ...item('a'), savedAt: 7 }, 'lib:t': { ...item('t'), savedAt: 8 },
    libIndex: [{ id: 'a', name: '脚本 a', savedAt: 7 }, { id: 't', name: '脚本 t', savedAt: 8 }],
    centerRecv: { t: { personId: 2, version: 'old', savedAt: 1, localSavedAt: 8 }, gone: { personId: 2, version: 'x', savedAt: 1, localSavedAt: 1 } },
  });
  const c = await bg.load();
  c.settings.bridgeEnabled = true;
  c.settings.bridgeUrl = 'ws://127.0.0.1:17321/ext';
  bg.bridgeConnect();
  const reply = async (event, data) => {
    await settle();
    const ask = sent.filter((m) => m.event === event).pop();
    await bg.bridgeHandle('bridgeReply', { req: ask.req, ok: true, data });
    return ask;
  };

  const p = bg.handle({ type: 'centerList' }, {});
  await reply('centerScripts', { person: '张三', personId: 1, mine: [{ personId: 1, id: 'a', shared: true }, { personId: 1, id: 'b', shared: false }], team: [] });
  const r = plain(await p);
  assert.equal(r.instanceId, 'inst1');
  assert.equal(r.list.person, '张三');
  assert.deepEqual(Object.keys(r.recv), ['t'], '脚本库里已经没有的接收记录清掉');
  assert.deepEqual(store.get('centerShared'), { a: true });
  assert.deepEqual(plain((await bg.handle({ type: 'getData' }, {})).centerShared), { a: true }, '弹窗拿得到，卡片「⋯」按它显示');
  // 新版中心给 sharedIds（含还没传上去就先共享的）：按它记
  const p2 = bg.handle({ type: 'centerList' }, {});
  await reply('centerScripts', { person: '张三', personId: 1, mine: [{ personId: 1, id: 'a', shared: true }], team: [], sharedIds: ['a', 'notyet'] });
  await p2;
  assert.deepEqual(store.get('centerShared'), { a: true, notyet: true });

  const q = bg.handle({ type: 'centerReceive', center: 'http://c', items: [{ personId: 2, id: 't' }, { personId: 'x', id: 'bad' }, { personId: 3, id: 'new' }] }, {});
  const ask = await reply('centerReceive', { received: [{ id: 't', personId: 2, version: 'v2', savedAt: 5, localSavedAt: 9 }], failed: [{ id: 'new', error: '中心没有这条脚本' }] });
  assert.deepEqual(plain(ask.items), [{ personId: 2, id: 't' }, { personId: 3, id: 'new' }], '格式不对的不发给桥接');
  assert.deepEqual(plain(ask.expect), { t: 8, new: 0 }, '确认时这里的版本，没有的是 0');
  assert.equal(ask.center, 'http://c', '弹窗看的是哪个中心的列表，桥接核对');
  assert.equal(plain(await q).received.length, 1);
});

test('经中心同步（扩展）：收下一条就记下是哪个中心上谁的哪一版（和脚本一起落盘）；之前排着没报的那次不报了，免得把收来的当成自己的传上去', async () => {
  const { bg, store } = loadBackground({
    instanceId: 'inst1', reportCfg: { enabled: true, stores: {} }, rqScriptDue: { t: Date.now() + 5000, other: Date.now() + 5000 },
    'lib:t': { ...item('t'), savedAt: 8 }, libIndex: [{ id: 't', name: '脚本 t', savedAt: 8 }],
  });
  const c = await bg.load();
  const raw = { ...item('t'), name: '李四的 t', savedAt: 5, state: { id: 't', startUrl: 'https://sellerhub.shein.com/' }, events: [] };
  const r = await bg.applySharedItem(c, raw, { fromLan: true, expectAt: 8, center: { url: 'http://c', personId: 2, version: 'v2', savedAt: 5 } });
  assert.equal(r.ok, true);
  assert.deepEqual(store.get('centerRecv').t, { center: 'http://c', personId: 2, version: 'v2', savedAt: 5, localSavedAt: r.savedAt });
  assert.deepEqual(Object.keys(store.get('rqScriptDue')), ['other'], '这条之前排着的上报撤掉，别的不动');
  // 排着的上报读到的刚好是收来、没改过的内容：不报（不把收来的当成自己的新版）
  store.set('rqScriptDue', { t: Date.now() - 1 });
  await bg.reportScriptNow('t');
  assert.equal(queued(store).length, 0);
  assert.deepEqual(store.get('rqScriptDue'), {});
  // 脚本 id 叫 __proto__ 也按普通的一条记
  const p = await bg.applySharedItem(c, { ...raw, id: '__proto__', state: { id: '__proto__', startUrl: 'https://sellerhub.shein.com/' } }, { fromLan: true, expectAt: 0, center: { url: 'http://c', personId: 2, version: 'v9', savedAt: 5 } });
  assert.equal(p.ok, true);
  assert.equal(Object.hasOwn(store.get('centerRecv'), '__proto__'), true);
});

test('经中心同步（扩展）：共享到团队要上报开着、这条没设成不上报；中心还没有这条就马上传一份；补传跳过不上报的', async () => {
  const { bg, store, sent } = loadBackground({
    instanceId: 'inst1', reportCfg: { enabled: false, stores: {} },
    'lib:a': { ...item('a'), savedAt: 7 }, 'lib:n': { ...item('n'), savedAt: 8 },
    libIndex: [{ id: 'a', name: '脚本 a', savedAt: 7 }, { id: 'n', name: '脚本 n', savedAt: 8 }],
  });
  const c = await bg.load();
  c.settings.bridgeEnabled = true;
  c.settings.bridgeUrl = 'ws://127.0.0.1:17321/ext';
  bg.bridgeConnect();
  await assert.rejects(bg.handle({ type: 'centerShare', id: 'a', on: true }, {}), /打开上报开关/);
  await assert.rejects(bg.handle({ type: 'centerUpload', ids: ['a'] }, {}), /打开上报开关/);
  await bg.handle({ type: 'reportSet', enabled: true }, {});
  await bg.handle({ type: 'reportOffSet', id: 'n', off: true }, {});
  await assert.rejects(bg.handle({ type: 'centerShare', id: 'n', on: true }, {}), /不上报/);
  await assert.rejects(bg.handle({ type: 'centerShare', id: 'zz', on: true }, {}), /没有这条/);

  const p = bg.handle({ type: 'centerShare', id: 'a', on: true }, {});
  await settle();
  const ask = sent.filter((m) => m.event === 'centerShare').pop();
  assert.deepEqual([ask.id, ask.on], ['a', true]);
  await bg.bridgeHandle('bridgeReply', { req: ask.req, ok: true, data: { shared: true, exists: false } });
  assert.deepEqual(plain(await p), { shared: true, exists: false, uploading: true });
  assert.deepEqual(store.get('centerShared'), { a: true });
  assert.ok(Object.hasOwn(store.get('rqScriptDue'), 'a'), '中心还没有：排进上报');
  // 中心上有，但比这里旧（上报关着时改过）：也补传；中心上的不比这里旧就不传
  for (const [savedAt, want] of [[3, true], [7, false]]) {
    await bg.handle({ type: 'reportSet', enabled: true }, {});
    const x = bg.handle({ type: 'centerShare', id: 'a', on: true }, {});
    await settle();
    const k = sent.filter((m) => m.event === 'centerShare').pop();
    await bg.bridgeHandle('bridgeReply', { req: k.req, ok: true, data: { shared: true, exists: true, savedAt } });
    assert.equal(plain(await x).uploading, want, `中心上的保存时间 ${savedAt}，这里 7`);
  }

  const u = plain(await bg.handle({ type: 'centerUpload', ids: ['a', 'n', 'zz'] }, {}));
  assert.equal(u.queued, 1, '设成不上报的、脚本库里没有的不传');

  const off = bg.handle({ type: 'centerShare', id: 'a', on: false }, {});
  await settle();
  const ask2 = sent.filter((m) => m.event === 'centerShare').pop();
  await bg.bridgeHandle('bridgeReply', { req: ask2.req, ok: true, data: { shared: false, exists: true } });
  assert.equal(plain(await off).uploading, false);
  assert.deepEqual(store.get('centerShared'), {});
});

test('经中心同步（扩展）：上报出去的录制包经中心收回来，能放进另一个浏览器的脚本库，按导入的对待；中心发来的格式不对的不收', async () => {
  const { centerItem } = createRequire(import.meta.url)('../bridge/center.js');
  const { bg } = loadBackground();
  const c = await bg.load();
  const target = { selectors: ['input[name=kw]'], tag: 'input', kind: '输入框', label: '商品名称', desc: '商品名称', ctx: {} };
  const events = [
    { kind: 'step', id: 's0', ts: 1, type: 'navigate', url: 'https://sellerhub.shein.com/#/goods/list' },
    { kind: 'step', id: 's1', ts: 3, type: 'fill', target, value: '手机壳' },
    { kind: 'request', id: 'r1', ts: 5, endTs: 6, via: 'fetch', method: 'GET', url: 'https://sellerhub.shein.com/api/goods/list?keyword=x&page=1', pageUrl: 'https://sellerhub.shein.com/#/goods/list', requestHeaders: { authorization: 'Bearer secret' }, status: 200, responseHeaders: {}, responseBody: { type: 'json', value: { code: 0, data: { list: [{ a: 1 }] } } } },
    { kind: 'request', id: 'r2', ts: 7, endTs: 8, via: 'fetch', method: 'POST', url: 'https://sellerhub.shein.com/api/goods/export', pageUrl: 'https://sellerhub.shein.com/#/goods/list', requestHeaders: { 'content-type': 'application/json' }, requestBody: { type: 'json', value: { keyword: '手机壳', page: 1 } }, status: 200, responseHeaders: {}, responseBody: { type: 'json', value: { ok: 1 } } },
  ];
  const mine = { id: 'abc_1', name: 'SHEIN 商品搜索', description: '搜商品', savedAt: 123, state: { id: 'abc_1', startUrl: 'https://sellerhub.shein.com/#/goods/list' }, events, apiOverrides: {}, aiDocs: {}, settings: c.settings };
  // 中心存的就是上报记录的 data（JSON 存取一遍），桥接按 centerItem 换成脚本库的一条
  const data = JSON.parse(JSON.stringify(bg.packageOf(mine)));
  const raw = centerItem({ name: 'SHEIN 商品搜索', savedAt: 456, data }, 'abc_1');
  const r = await bg.applySharedItem(c, raw, { fromLan: true, expectAt: 0 });
  assert.equal(r.ok, true);
  const got = c.libIndex.find((x) => x.id === 'abc_1');
  assert.equal(got.name, 'SHEIN 商品搜索');
  assert.equal(got.imported, true, '经中心收来的按导入的对待');
  const lib = await bg.getLibItem(c, 'abc_1');
  assert.equal(lib.description, '搜商品');
  assert.equal(lib.events.length, 4);
  assert.equal(JSON.stringify(lib.events).includes('Bearer secret'), false, '上报时就脱敏了');

  assert.throws(() => centerItem({ data: { format: 'other', item: {} } }, 'x'), /不是录制包/);
  assert.throws(() => centerItem({ data: { preview: '{"format"' } }, 'x'), /不是录制包/);
  // 地址不是 http(s) 的、内容乱的，扩展照导入录制包的规矩拒收
  const evil = centerItem({ savedAt: 1, data: { format: 'page-recorder-package', item: { name: 'x', state: { startUrl: 'javascript:alert(1)' }, events: [] } } }, 'evil');
  await assert.rejects(async () => bg.applySharedItem(c, evil, { fromLan: true, expectAt: 0 }), /格式不对|http\(s\)/);
});
