// 登录会话过期的旧页面：认出来、新开一页重试一次；已有的标签页不刷新、不关闭、不导航；写请求最多发一次
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const E = createRequire(import.meta.url)('../lib/exporter.js');
const runtimeSrc = readFileSync(join(root, 'lib', 'runtime.js'), 'utf8');
const b64 = (s) => Buffer.from(s).toString('base64');
const plain = (x) => JSON.parse(JSON.stringify(x));

// ======================= 认出地址里藏着的旧会话 =======================
const GO = (inner) => `https://www.erp.test/index.php?mod=main.goPublish&url=${encodeURIComponent(b64(inner))}`;
test('exporter: 主页面地址的 base64 参数里带登录会话编号的认得出；普通 base64、短值、别的参数不算', () => {
  for (const u of [GO('https://pub.erp.test/#/edit?id=510002&cKey=MABANG_abcdef123456&memcacheKey=0011223344556677'), GO('#/edit?memcacheKey=0011223344556677'), `https://www.erp.test/#/go?u=${b64('a=1&cMKey=0011223344556677')}`, GO(encodeURIComponent('/edit?cKey=MABANG_abcdef123456'))]) assert.equal(E.encodedSession(u), true, u);
  for (const u of [GO('https://pub.erp.test/#/edit?id=510002&platform=shein'), GO('https://pub.erp.test/#/edit?id=1&cKey=1'), 'https://www.erp.test/index.php?mod=main.gotoApp&menuKey=M001089967', 'https://pub.erp.test/#/list?cKey=MABANG_abcdef123456', 'not a url', '']) assert.equal(E.encodedSession(u), false, u);
});

// ======================= lib/runtime.js =======================
function runtime(routes, config = {}, more = []) {
  const sent = [];
  const win = {
    location: { href: 'https://pub.erp.test/ui/', origin: 'https://pub.erp.test', pathname: '/ui/', search: '', hash: '', protocol: 'https:' }, innerWidth: 1, innerHeight: 1, addEventListener() {}, removeEventListener() {}, postMessage() {},
    fetch: async (url, init) => {
      const p = new URL(String(url)).pathname; sent.push({ p, init });
      const r = await routes[p]();
      return { status: r.status || 200, ok: (r.status || 200) < 400, redirected: false, url: String(url), headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(r.body) };
    },
    XMLHttpRequest: class {},
  };
  win.window = win; win.self = win; win.top = win;
  win.document = { readyState: 'complete', body: {}, documentElement: {}, querySelectorAll: () => [], querySelector: () => null, createElement: () => ({ style: {}, remove() {} }) };
  Object.assign(win, { URL, URLSearchParams, Headers, FormData, AbortSignal, atob, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(runtimeSrc, vm.createContext(win));
  const apis = [
    { name: 'GET /user', fn: 'user', method: 'GET', url: 'https://pub.erp.test/user', pathTemplate: '/user' },
    { name: 'POST /save', fn: 'save', method: 'POST', url: 'https://pub.erp.test/save', pathTemplate: '/save', bodyType: 'json', requestBody: { a: 1 }, params: { body: { a: 1 } }, requestHeaders: { authorization: '***', key: '***' },
      sources: [{ field: 'header.authorization', api: 'GET /user', path: 'data.token' }] },
    { name: 'GET /plain', fn: 'plain', method: 'GET', url: 'https://pub.erp.test/plain', pathTemplate: '/plain', requestHeaders: { key: '***' } }, ...more,
  ];
  return win.__pageRecorderRuntime({ steps: [], apis }, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, expose: false, ...config }, { live: { headers: {}, fields: {} } }).then((rt) => ({ call: async (n, a = {}) => plain(await rt.api.call(n, a)), sent }));
}
test('runtime: 来源接口说没登录（401，或 code=-1 / success=false 且消息是未登录）→ authFailed，目标没发', async () => {
  for (const r of [{ status: 401, body: {} }, { body: { code: -1, msg: '用户未登录' } }, { body: { success: false, message: '未登录，请先登录' } }, { body: { code: -1, msg: '操作失败：当前用户未登录' } }, { body: { code: -1, msg: '当前账户未登录' } }]) {
    const { call, sent } = await runtime({ '/user': () => r, '/save': () => ({ body: {} }) }), x = await call('save');
    assert.equal(x.authFailed, true, JSON.stringify(r)); assert.equal(x.notSent, true); assert.deepEqual(sent.map((s) => s.p), ['/user']);
  }
});
test('runtime: 来源接口别的失败、返回里碰巧有「未登录」字样，都不算登录失效', async () => {
  for (const r of [{ status: 500, body: {} }, { body: { code: -1, msg: '参数错误' } }, { body: { code: 200, msg: '未登录用户数 3' } }, { body: { code: -1, msg: '该店铺未登录' } }, { body: { success: false, msg: '第三方账号未登录，请先授权' } }, { body: { success: false, msg: '用户未登录过APP' } }, { body: { code: -1, msg: '未登录用户数统计失败' } }]) {
    const { call } = await runtime({ '/user': () => r, '/save': () => ({ body: {} }) }), x = await call('save');
    assert.equal(x.authFailed, undefined, JSON.stringify(r)); assert.equal(x.notSent, true);
  }
});
test('runtime: 请求没拿到返回时，说清楚少带了哪些打码的请求头', async () => {
  const { call } = await runtime({ '/plain': () => { throw new TypeError('Failed to fetch'); } }), x = await call('plain');
  assert.equal(x.unknown, true); assert.deepEqual(x.omittedHeaders, ['key']); assert.match(x.error, /Failed to fetch.*没带.*key/);
});
test('runtime: 过了截止时间不再发目标请求（来源接口很慢时）', async () => {
  const { call, sent } = await runtime({ '/user': async () => { await new Promise((r) => setTimeout(r, 120)); return { body: { data: { token: 'T' } } }; }, '/save': () => ({ body: {} }) }, { callTimeout: 60000, deadline: Date.now() + 60 }), x = await call('save');
  assert.equal(x.notSent, true); assert.ok(!sent.some((s) => s.p === '/save')); assert.match(x.error, /超时|截止|没调成功/);
});

// ======================= background.js：callApi =======================
const START = 'https://www.erp.test/index.php?mod=main.gotoApp&menuKey=M1', LIST = 'https://pub.erp.test/ui/#/list';
// tabs：{ id, url, frames: [iframe 地址], login }；login=false 的页面里来源接口都说没登录。create：新开页变成什么样
function browser(tabs, create = () => ({})) {
  const log = { created: [], removed: [], reloaded: [], navigated: [], sent: [] }, store = {};
  let next = 100;
  const stub = () => new Proxy(function () {}, { get(t, k) { if (k === 'then') return undefined; if (k === 'addListener') return () => {}; return stub(); }, apply() { return Promise.resolve({}); } });
  const over = (o) => new Proxy(stub(), { get: (t, k) => (k in o ? o[k] : t[k]) });
  const ctx = { console: { log() {}, warn() {}, error() {} }, URL, URLSearchParams, setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 5)), clearTimeout, setInterval: () => 0, clearInterval() {}, TextEncoder, TextDecoder, Headers, atob, btoa, crypto: webcrypto };
  ctx.self = ctx;
  ctx.chrome = over({
    storage: over({ local: over({ get: async (k) => (typeof k === 'string' ? { [k]: store[k] } : { ...store }), set: async (o) => { Object.assign(store, plain(o)); } }) }),
    tabs: over({
      query: async () => tabs.map((t) => ({ ...t })),
      get: async (id) => { const t = tabs.find((x) => x.id === id); if (!t) throw new Error('No tab with id'); return { status: 'complete', ...t }; },
      create: async ({ url }) => { const t = { id: next++, url, frames: ['https://pub.erp.test/ui/#/list?memcacheKey=NEW'], login: true, ...create(url) }; tabs.push(t); log.created.push(url); return t; },
      remove: async (id) => { log.removed.push(id); tabs.splice(tabs.findIndex((t) => t.id === id), 1); },
      reload: async (id) => { log.reloaded.push(id); },
      update: async (id, o) => { if (o.url) log.navigated.push([id, o.url]); return {}; },
    }),
    scripting: over({ executeScript: async ({ target, args }) => {
      const t = tabs.find((x) => x.id === target.tabId), api = args[4]; log.sent.push([t.id, api]);
      if (t.boom) throw new Error('Frame with ID 0 was removed.');
      return [{ result: t.login ? { ok: true, status: 200, url: 'https://pub.erp.test/save', data: { code: 200 } } : { ok: false, rejected: true, notSent: !t.really, authFailed: true, status: t.really ? 401 : undefined, error: '未登录' } }];
    } }),
  });
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(readFileSync(join(root, f), 'utf8'), ctx); };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(root, 'background.js'), 'utf8'), ctx);
  ctx.listFrames = async (id) => { const t = tabs.find((x) => x.id === id); return t ? [{ frameId: 0, url: t.url, ready: 'complete' }, ...(t.frames || []).map((url, i) => ({ frameId: i + 1, url, ready: 'complete' }))] : []; };
  ctx.waitTabComplete = async () => {}; ctx.injectRuntime = async () => 'doc'; ctx.liveForCall = () => null;
  return { ctx, tabs, log, store, remembered: () => store.ourTabs && store.ourTabs['call:https://pub.erp.test'] && store.ourTabs['call:https://pub.erp.test'].tabId };
}
const item = (hostUrl = START) => ({ id: 'r1', name: '保存', events: [
  { kind: 'step', id: 's0', ts: 1, type: 'navigate', url: START },
  { kind: 'request', id: 'q1', ts: 10, endTs: 12, via: 'fetch', method: 'POST', url: 'https://pub.erp.test/save', pageUrl: LIST, frameUrl: LIST, topUrl: hostUrl, requestHeaders: { 'content-type': 'application/json' }, requestBody: { type: 'json', value: { a: 1 } }, status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { type: 'json', value: { code: 200 } } },
], state: { startUrl: START } });
const quiet = (log) => { assert.deepEqual(log.reloaded, []); assert.deepEqual(log.navigated, []); };

test('旧页登录失效、目标没发出：新开一页重试一次，成功后以后都用新页；旧页不动', async () => {
  const b = browser([{ id: 1, url: START, frames: ['https://pub.erp.test/ui/#/list?memcacheKey=OLD'], login: false }]);
  const r = await b.ctx.callApi(item(), 'postSave', {}, {});
  assert.equal(r.ok, true, r.error); assert.deepEqual(b.log.sent.map((x) => x[0]), [1, 100]); assert.deepEqual(b.log.created, [START]);
  assert.equal(b.remembered(), 100); assert.deepEqual(b.log.removed, []); quiet(b.log); assert.ok(r.retried);
  await b.ctx.callApi(item(), 'postSave', {}, {}); assert.deepEqual(b.log.sent.map((x) => x[0]), [1, 100, 100], '下一次直接用新页');
});
test('新页也没登录：只试一次，关掉自己开的页，说清楚要登录', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ login: false }));
  const r = await b.ctx.callApi(item(), 'postSave', {}, {});
  assert.equal(r.ok, false); assert.equal(r.notSent, true); assert.equal(r.needLogin, true); assert.match(r.error, /请在浏览器里登录/); assert.equal(b.log.created.length, 1); assert.deepEqual(b.log.removed, [100]); assert.notEqual(b.remembered(), 100); quiet(b.log);
});
test('新页跳到别的网站（登录页）：不在那里发请求', async () => {
  const b = browser([{ id: 1, url: LIST, login: false }], () => ({ url: 'https://login.erp.test/', frames: ['https://login.erp.test/x'] }));
  const it = item(); delete it.events[1].topUrl; delete it.events[1].frameUrl;
  const r = await b.ctx.callApi(it, 'postSave', {}, {});
  assert.equal(r.notSent, true); assert.deepEqual(b.log.sent.map((x) => x[0]), [1]); assert.deepEqual(b.log.removed, [100]); quiet(b.log);
});
test('目标请求已经发出（服务端回 401）：不重试', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false, really: true }]);
  const r = await b.ctx.callApi(item(), 'postSave', {}, {});
  assert.equal(r.ok, false); assert.equal(b.log.created.length, 0); assert.equal(b.log.sent.length, 1);
});
test('重试时页面在执行中消失：说不准发没发，按结果不明报，不当成没发', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ boom: true }));
  await assert.rejects(b.ctx.callApi(item(), 'postSave', {}, {}), (e) => e.unknown === true); assert.deepEqual(b.log.removed, [100]);
});
test('指定了标签页、要求用全新标签页的：不自己换页重试', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ login: false }));
  assert.equal((await b.ctx.callApi(item(), 'postSave', {}, { tabId: 1 })).notSent, true); assert.equal(b.log.created.length, 0);
  await b.ctx.callApi(item(), 'postSave', {}, { reuseTab: false }); assert.equal(b.log.created.length, 1);
});
test('两个调用同时遇到旧页：只新开一页', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }]);
  const r = await Promise.all([1, 2].map(() => b.ctx.callApi(item(), 'postSave', {}, {})));
  assert.deepEqual(r.map((x) => x.ok), [true, true]); assert.equal(b.log.created.length, 1); assert.equal(b.log.sent.filter((x) => x[0] !== 1).length, 2);
});
test('主页面地址的 base64 里带旧会话：改开录制的起始页，在里面的 iframe 里发', async () => {
  const b = browser([]), r = await b.ctx.callApi(item(GO('https://pub.erp.test/ui/#/edit?id=1&cKey=MABANG_abcdef123456&memcacheKey=0011223344556677')), 'postSave', {}, {});
  assert.equal(r.ok, true, r.error); assert.deepEqual(b.log.created, [START]); assert.match(r.page.how, /起始页/);
});
test('找 iframe：同一个路由、参数不同的马上用；路由不同的先等；有两个同源的不乱挑', async () => {
  const b = browser([]);
  assert.equal(b.ctx.sameRoute('https://pub.erp.test/ui/#/list?cKey=NEW&t=2', 'https://pub.erp.test/ui/#/list?cKey=OLD&t=1'), true);
  for (const u of ['https://pub.erp.test/ui/#/edit?id=1', 'https://pub.erp.test/index.php?mod=list', 'https://pub.erp.test/ui/', 'https://other.test/ui/#/list', 'x']) assert.equal(b.ctx.sameRoute(u, 'https://pub.erp.test/ui/#/list?t=1'), false, u);
  assert.equal(b.ctx.sameRoute('https://pub.erp.test/index.php?mod=list', 'https://pub.erp.test/index.php?mod=edit'), false, '靠参数区分页面的站点不算');
});

// ---- 审查补充 ----
test('旧页还开着，之后并行调用：都用换好的新页，不再多开', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }]);
  await b.ctx.callApi(item(), 'postSave', {}, {});
  await Promise.all([1, 2, 3].map(() => b.ctx.callApi(item(), 'postSave', {}, {})));
  assert.equal(b.log.created.length, 1); assert.deepEqual(b.log.sent.map((x) => x[0]), [1, 100, 100, 100, 100]);
});
test('真的掉了登录，并行调用：只新开一页试，不一页一页地开', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ login: false }));
  const r = await Promise.all([1, 2, 3].map(() => b.ctx.callApi(item(), 'postSave', {}, {})));
  assert.deepEqual(r.map((x) => x.needLogin), [true, true, true]); assert.equal(b.log.created.length, 1); assert.deepEqual(b.log.removed, [100]);
});
test('换好的新页后来也过期了：再新开一页', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }]);
  await b.ctx.callApi(item(), 'postSave', {}, {}); b.tabs.find((t) => t.id === 100).login = false;
  const r = await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(r.ok, true, r.error); assert.equal(b.remembered(), 101); assert.equal(b.log.created.length, 2); quiet(b.log);
});
test('重试中临时开的页，别的调用不会选中（不成会被关掉）', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }]);
  let pick; const wait = b.ctx.injectRuntime;
  b.ctx.injectRuntime = async (id) => { if (id === 100 && pick === undefined) pick = await b.ctx.findOriginFrame('https://pub.erp.test', 'https://www.erp.test'); return wait(); };
  await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(pick, null);
});
test('调用时给了新的起始地址：换页重试就用它', async () => {
  const given = START + '&token=FRESHTOKEN12345', b = browser([{ id: 1, url: START, frames: [LIST], login: false }]);
  await b.ctx.callApi(item(), 'postSave', {}, { startUrl: given }); assert.deepEqual(b.log.created, [given]);
});
test('接口页面是顶层页、起始页在别的源：不换到起始页去发', async () => {
  const b = browser([], (url) => ({ url, frames: [] })), it = item(), top = `https://pub.erp.test/go?u=${b64('https://x/#/e?cKey=MABANG_abcdef123456')}`;
  Object.assign(it.events[1], { pageUrl: top }); delete it.events[1].topUrl; delete it.events[1].frameUrl;
  await b.ctx.callApi(it, 'postSave', {}, {}); assert.ok(b.log.created[0].startsWith('https://pub.erp.test/go'), b.log.created[0]);
});
test('改从起始页打开：等 iframe 地址稳定、会话参数到了再发，不在登录中转页里发', async () => {
  const b = browser([], () => ({ frames: ['https://pub.erp.test/sso'] })), at = [];
  let n = 0; const list = b.ctx.listFrames;
  b.ctx.listFrames = async (id) => { const t = b.tabs.find((x) => x.id === id); if (t && ++n === 3) t.frames = ['https://pub.erp.test/ui/#/home?memcacheKey=NEW']; return list(id); };
  b.ctx.injectRuntime = async (id) => { at.push(b.tabs.find((x) => x.id === id).frames[0]); return 'doc'; };
  const r = await b.ctx.callApi(item(GO('https://pub.erp.test/ui/#/edit?cKey=MABANG_abcdef123456')), 'postSave', { fromPage: { 'header.key': 'memcacheKey' } }, {});
  assert.equal(r.ok, true, r.error); assert.deepEqual(at, ['https://pub.erp.test/ui/#/home?memcacheKey=NEW']);
});
test('run_recording：新开一页也没登录就直接说，不再整段回放、不把脚本记成不能直接请求', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ login: false }));
  let ui = 0; b.ctx.runUi = async () => { ui++; return { ok: true }; };
  b.ctx.linkedApis = (x) => x.recording.apis; // 当成有关联输入参数，走直接请求
  const r = await b.ctx.runRecording(item(), { mode: 'auto' });
  assert.equal(r.needLogin, true, JSON.stringify(r)); assert.equal(ui, 0); assert.equal(b.store.directRejected, undefined);
});
test('导出、给 AI 看的地址：base64 里的登录会话编号打码，别的部分留着，照样认得出要改开起始页', () => {
  const u = GO('https://pub.erp.test/#/edit?id=510002&cKey=MABANG_abcdef123456&memcacheKey=0011223344556677'), m = E.maskUrl(u, true), inner = Buffer.from(new URL(m).searchParams.get('url'), 'base64').toString();
  assert.doesNotMatch(inner, /MABANG_abcdef|00112233/); assert.match(inner, /id=510002&cKey=__PR_MASKED__&memcacheKey=__PR_MASKED__/);
  assert.equal(E.encodedSession(m), true); assert.equal(E.maskUrl(m, true), m, '打过码的不再变');
  for (const x of ['title=50%&cKey=MABANG_abcdef123456', 'title=%E4%B8%AD&cKey=MABANG_abcdef123456', encodeURIComponent('a=1&cKey=MABANG_abcdef123456')]) { const g = GO('https://pub.erp.test/#/edit?' + x), d = Buffer.from(new URL(E.maskUrl(g, true)).searchParams.get('url'), 'base64').toString(); assert.equal(E.encodedSession(g), true, x); assert.doesNotMatch(decodeURIComponent(d.replace('50%', '')), /MABANG_abcdef/, x); }
  const same = GO('https://pub.erp.test/#/edit?id=1'); assert.equal(E.maskUrl(same, true), same); assert.equal(E.maskUrl(u, false), u);
});

test('runtime: 来源接口说没登录、返回里却还有值：不拿来用，目标不发；errorMsg 字段也认', async () => {
  for (const body of [{ code: -1, msg: '未登录', data: { token: 'OLD' } }, { success: false, errorMsg: '用户未登录', data: { token: 'OLD' } }]) {
    const { call, sent } = await runtime({ '/user': () => ({ body }), '/save': () => ({ body: {} }) }), x = await call('save');
    assert.equal(x.authFailed, true); assert.equal(x.notSent, true); assert.deepEqual(sent.map((s) => s.p), ['/user']);
  }
});
test('慢的那个调用不会把过期的旧页重新记回去：只新开一页', async () => {
  const b = browser([]); await b.ctx.callApi(item(), 'postSave', {}, {}); // 100 是扩展留着的页
  b.tabs[0].login = false; const inject = b.ctx.injectRuntime; let n = 0;
  b.ctx.injectRuntime = async (id) => { if (id === 100 && n++ === 0) await new Promise((r) => setTimeout(r, 60)); return inject(); };
  const r = await Promise.all([b.ctx.callApi(item(), 'postSave', {}, {}), b.ctx.callApi(item(), 'postSave', {}, {})]);
  assert.deepEqual(r.map((x) => x.ok), [true, true]); assert.equal(b.log.created.length, 2, '第一次的 100，加换页的 101'); assert.equal(b.remembered(), 101);
});
test('主页面地址带旧会话、调用时给了起始页的新地址：用给的', async () => {
  const given = START + '&token=FRESHTOKEN12345', b = browser([]);
  await b.ctx.callApi(item(GO('https://pub.erp.test/ui/#/edit?cKey=MABANG_abcdef123456')), 'postSave', {}, { startUrl: given }); assert.deepEqual(b.log.created, [given]);
});

// ---- 留着的标签页被用户接手 ----
const kept = (b, x) => { b.store.ourTabs = { 'call:https://pub.erp.test': { tabId: 1, site: 'erp.test', ts: 1000, left: 1000, at: START, ...x } }; };
test('接口调用：留着的标签页被切到了别的页面（可能正在编辑），不跳转、不刷新，另开一页，以后用新页', async () => {
  const b = browser([{ id: 1, url: 'https://www.erp.test/index.php?mod=stock.edit&id=5', frames: [], login: true, active: true }]); kept(b);
  for (let i = 0; i < 2; i++) assert.equal((await b.ctx.callApi(item(), 'postSave', {}, {})).ok, true);
  quiet(b.log); assert.deepEqual(b.log.removed, []); assert.equal(b.log.created.length, 1); assert.deepEqual(b.log.sent.map((x) => x[0]), [100, 100]);
});
test('接口调用：留着的标签页被浏览器休眠了，不强行刷新', async () => {
  const b = browser([{ id: 1, url: START, frames: [], login: true, discarded: true }]); kept(b);
  assert.equal((await b.ctx.callApi(item(), 'postSave', {}, {})).ok, true); quiet(b.log); assert.equal(b.log.created.length, 1);
});
test('回放挑标签页：用户点开过又换了页面的不用；只看一眼、没人碰页面自己跳的、前台回放给他看的，照旧复用', async () => {
  const EDIT = 'https://www.erp.test/index.php?mod=stock.edit&id=5', t = (x) => ({ id: 1, url: START, frames: [], login: true, ...x });
  for (const [name, tab, entry, want] of [
    ['点开过、换了页面', { url: EDIT, lastAccessed: 2000 }, {}, false], ['正开着、换了页面', { url: EDIT, active: true, lastAccessed: 500 }, {}, false],
    ['点开过、页面没换', { lastAccessed: 2000 }, {}, true], ['没人碰，页面自己跳了', { url: EDIT, lastAccessed: 500 }, {}, true],
    ['以前标过用户在用', {}, { user: true }, false], ['旧版本记的（没有 at）', { url: EDIT, lastAccessed: 2000 }, { at: undefined }, true],
  ]) { const b = browser([t(tab)]); kept(b, entry); const why = {}; assert.equal(!!(await b.ctx.reusedTab('run:r9', START, why)), want, name); if (!want) assert.match(why.reason, /可能正在用/); }
});
test('用户接手的标签页，后来又被接口调用顺带用过：还是算用户的，回放不拿走；刚回放完的不算', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: true, lastAccessed: 2000 }]); kept(b);
  b.tabs[0].url = 'https://www.erp.test/index.php?mod=stock.edit&id=5';
  assert.equal((await b.ctx.callApi(item(), 'postSave', {}, {})).tab.how, 'kept-frame'); assert.equal(b.store.ourTabs['call:https://pub.erp.test'].user, true);
  assert.equal(await b.ctx.reusedTab('run:r9', START), null);
  const c = browser([{ id: 1, url: LIST, frames: [], login: true, lastAccessed: Date.now() + 9e6 }]); kept(c);
  await c.ctx.rememberTab('run:r9', 1, START, true); assert.equal(c.store.ourTabs['run:r9'].user, undefined); assert.equal(c.store.ourTabs['run:r9'].at, LIST);
});

test('换页时别的慢调用在旧页上发完了（不管成没成）：不把旧页记回去', async () => {
  const b = browser([]); await b.ctx.callApi(item(), 'postSave', {}, {}); b.tabs[0].login = false; // 100 过期了
  const inject = b.ctx.injectRuntime; let slow = true;
  b.ctx.injectRuntime = async (id) => { if (id === 100 && slow) { slow = false; await new Promise((r) => setTimeout(r, 60)); b.tabs.find((t) => t.id === 100).really = true; } return inject(); };
  const [x] = await Promise.all([b.ctx.callApi(item(), 'postSave', {}, {}), b.ctx.callApi(item(), 'postSave', {}, {})]);
  assert.equal(x.authFailed, true); assert.equal(x.notSent, false); assert.equal(b.remembered(), 101);
});
test('别人换好的新页和这次指定的起始地址不是同一个：不拿来用，按指定的开', async () => {
  const given = START + '&token=FRESHTOKEN12345', b = browser([{ id: 1, url: START, frames: [LIST], login: false }]);
  await Promise.all([b.ctx.callApi(item(), 'postSave', {}, {}), b.ctx.callApi(item(), 'postSave', {}, { startUrl: given })]);
  assert.deepEqual(b.log.created.sort(), [START, given].sort());
});
test('同一个地址重新登录好了（用 Cookie 的站点）：用成功过一次就不再当过期', async () => {
  const b = browser([{ id: 1, url: LIST, frames: [], login: false }], () => ({ login: false })), it = item(); delete it.events[1].topUrl; delete it.events[1].frameUrl;
  await b.ctx.callApi(it, 'postSave', {}, {}); assert.equal(await b.ctx.findOriginFrame('https://pub.erp.test', ''), null);
  b.tabs[0].login = true; await b.ctx.callApi(it, 'postSave', {}, { tabId: 1 }); assert.equal((await b.ctx.findOriginFrame('https://pub.erp.test', '')).tabId, 1);
});

// 等 iframe 的 15 秒按假时钟走完
const hurry = (b) => { const now = Date.now; let skew = 0; b.ctx.Date = class extends Date { static now() { return now() + skew; } }; b.ctx.setTimeout = (f, ms) => { if (ms === 400) skew += 4000; return ms > 5000 ? 0 : setTimeout(f, 1); }; return b; };
// ---- 第二轮复核 ----
test('runtime: 目标接口 HTTP 200 里说没登录：算失败，不算成功；已经发出去了，不标没发送', async () => {
  const { call } = await runtime({ '/plain': () => ({ body: { code: -1, msg: '用户未登录' } }) }), x = await call('plain');
  assert.equal(x.ok, false); assert.equal(x.authFailed, true); assert.equal(x.notSent, undefined); assert.match(x.error, /没登录/);
});
test('首次调用时页面在执行中消失：按结果不明报；浏览器说没有这个页面的（没发出去）不算', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: true, boom: true }]);
  await assert.rejects(b.ctx.callApi(item(), 'postSave', {}, {}), (e) => e.unknown === true);
  const inject = b.ctx.chrome.scripting; b.ctx.chrome = new Proxy(b.ctx.chrome, { get: (t, k) => (k === 'scripting' ? { executeScript: async () => { throw new Error('No tab with id: 1.'); } } : t[k]) });
  await assert.rejects(b.ctx.callApi(item(), 'postSave', {}, {}), (e) => !e.unknown); assert.ok(inject);
});
test('留着的旧页已知过期、另有一个登录有效的页开着：用有效的，不开新页', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ login: false })); kept(b);
  await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(b.log.created.length, 1);
  b.tabs.push({ id: 2, url: START, frames: ['https://pub.erp.test/ui/#/list?memcacheKey=OK'], login: true });
  const r = await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(r.ok, true); assert.equal(r.tab.id, 2); assert.equal(b.log.created.length, 1);
});
test('错开启动的并行调用：后来的等前面换完页，不另开', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: false }]), wait = b.ctx.waitTabComplete;
  b.ctx.waitTabComplete = async (id) => { if (id === 100) await new Promise((r) => setTimeout(r, 60)); return wait(id); };
  const a = b.ctx.callApi(item(), 'postSave', {}, {}); await new Promise((r) => setTimeout(r, 20));
  const r = await Promise.all([a, b.ctx.callApi(item(), 'postSave', {}, {})]); assert.deepEqual(r.map((x) => x.ok), [true, true]); assert.equal(b.log.created.length, 1);
});
test('一直没登录：刚开的页不留着，反复调用标签页也不会越积越多', async () => {
  const b = browser([], () => ({ login: false }));
  for (let i = 0; i < 3; i++) { const r = await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(r.needLogin, true); assert.equal(b.tabs.length, 0); }
  const n = await b.ctx.callApi(item(), 'postSave', {}, { reuseTab: false }); assert.equal(n.needLogin, true, '要求用全新标签页的也说清楚'); assert.equal(b.tabs.length, 0);
});
test('起始页自己也藏着旧会话：开起始页（原地址），不开打过码的主页面地址', async () => {
  const raw = GO('https://pub.erp.test/ui/#/edit?cKey=MABANG_abcdef123456'), b = browser([], () => ({ frames: ['https://pub.erp.test/ui/#/edit?x=1'] })), it = item(E.maskUrl(raw, true)); it.state.startUrl = raw; it.events[0].url = raw;
  await b.ctx.callApi(it, 'postSave', {}, {}); assert.deepEqual(b.log.created, [raw]);
});
test('导出录制包：起始页、来源页、主页面地址里藏着的会话都打码', () => {
  const raw = GO('https://pub.erp.test/#/edit?id=7&cKey=MABANG_abcdef123456'), it = item(raw); Object.assign(it.state, { startUrl: raw, entry: { from: raw } }); it.events[0].url = raw;
  const text = JSON.stringify(browser([]).ctx.packageOf(it)), coded = [...text.matchAll(/url=([A-Za-z0-9%+/=]{24,})/g)].map((m) => Buffer.from(decodeURIComponent(m[1]), 'base64').toString());
  assert.ok(coded.length >= 4, String(coded.length)); for (const c of coded) { assert.doesNotMatch(c, /MABANG_abcdef/); assert.match(c, /id=7/); }
});

test('点开留着的页之后中间调过接口，再切到编辑页、又切走：仍然认得出用户在用', async () => {
  const b = browser([{ id: 1, url: START, frames: [LIST], login: true, lastAccessed: 2000 }]); kept(b);
  await b.ctx.callApi(item(), 'postSave', {}, {}); // 调用时页面还没换
  Object.assign(b.tabs[0], { url: 'https://www.erp.test/index.php?mod=stock.edit&id=5', active: false }); // lastAccessed 不会因为在页面里操作而变
  assert.equal(await b.ctx.reusedTab('run:r9', START), null);
});
test('接口调用新开的页也记下停在哪：用户切到别的页面后，回放不拿走', async () => {
  const b = browser([]); await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(b.store.ourTabs['call:https://pub.erp.test'].at, START);
  Object.assign(b.tabs[0], { url: 'https://www.erp.test/index.php?mod=stock.edit&id=5', active: true }); assert.equal(await b.ctx.reusedTab('run:r9', START), null);
});
test('新开的页跳到登录页、没有要的 iframe：不留着，反复调用不会越积越多；换页重试遇到的按没登录报', async () => {
  const quick = hurry;
  const b = quick(browser([], () => ({ url: 'https://login.erp.test/', frames: [] })));
  for (let i = 0; i < 3; i++) { const r = await b.ctx.callApi(item(), 'postSave', {}, {}); assert.equal(r.needLogin, true); assert.match(r.error, /登录页/); assert.equal(b.tabs.length, 0); }
  const c = quick(browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ url: 'https://login.erp.test/', frames: [] })));
  const r = await Promise.all([1, 2, 3].map(() => c.ctx.callApi(item(), 'postSave', {}, {})));
  assert.deepEqual(r.map((x) => x.needLogin), [true, true, true]); assert.equal(c.log.created.length, 1); assert.equal(c.tabs.length, 1);
});
test('接口调用：顶层就在接口源上的页被休眠了，也不刷新', async () => {
  const b = browser([{ id: 1, url: LIST, frames: [], login: true, discarded: true }], (url) => ({ url, frames: [] })), it = item(); delete it.events[1].topUrl; delete it.events[1].frameUrl; kept(b, { at: LIST });
  assert.equal((await b.ctx.callApi(it, 'postSave', {}, {})).ok, true); quiet(b.log); assert.deepEqual(b.log.sent.map((x) => x[0]), [100]);
});
test('接口参数是带会话的 base64、录制时打过码：没给新值就不发，不把占位符当会话发出去', async () => {
  const masked = new URL(E.maskUrl(GO('/edit?id=1&cKey=MABANG_abcdef123456'), true)).searchParams.get('url');
  const rt = await runtime({ '/go': () => ({ body: {} }) }, {}, [{ name: 'GET /go', fn: 'go', method: 'GET', url: 'https://pub.erp.test/go?u=' + encodeURIComponent(masked), pathTemplate: '/go', params: { query: { u: masked } } }]);
  const r = await rt.call('go'); assert.equal(r.notSent, true); assert.match(r.error, /query\.u 录制时脱敏了/); assert.equal(rt.sent.length, 0);
  assert.equal((await rt.call('go', { u: 'NEW' })).ok, true);
});

// ---- 发布前复核 ----
test('没有现成页面时错开着并行调用：只开一页，后来的等它的 iframe 出来再用', async () => {
  const b = browser([], () => ({ frames: [] })), wait = b.ctx.waitTabComplete;
  setTimeout(() => { b.tabs[0].frames = [LIST]; }, 40);
  const all = []; for (let i = 0; i < 5; i++) { all.push(b.ctx.callApi(item(), 'postSave', {}, {})); await new Promise((r) => setTimeout(r, 3)); }
  assert.deepEqual((await Promise.all(all)).map((x) => x.ok), [true, true, true, true, true]); assert.equal(b.log.created.length, 1); assert.ok(wait);
});
test('并行调用，打开的页面一直没有 iframe：一起报错，不一页页地开', async () => {
  const b = hurry(browser([], () => ({ frames: [] })));
  const r = await Promise.allSettled([1, 2, 3].map(() => b.ctx.callApi(item(), 'postSave', {}, {})));
  assert.deepEqual(r.map((x) => /没等到.*iframe/.test(String(x.reason))), [true, true, true]); assert.equal(b.log.created.length, 1); assert.equal(b.tabs.length, 0);
});
test('换页后停在主页面、只是没有 iframe（要先点菜单）：不说没登录，可以改走页面回放；真停在登录页的才说', async () => {
  const b = hurry(browser([{ id: 1, url: START, frames: [LIST], login: false }], () => ({ frames: [] })));
  const r = await Promise.all([1, 2].map(() => b.ctx.callApi(item(), 'postSave', {}, {})));
  for (const x of r) { assert.equal(x.needLogin, undefined); assert.equal(x.notSent, true); assert.ok(x.retried); assert.match(x.error, /没等到.*iframe/); }
  assert.equal(b.log.created.length, 1); assert.equal(b.tabs.length, 1);
  for (const [u, want] of [['https://login.erp.test/', true], ['https://www.erp.test/index.php?mod=main.login', true], ['https://www.erp.test/#/login?to=x', true], ['https://app.erp.test/home', false], ['https://www.erp.test/index.php?mod=blogin.list', false], [START, false]]) assert.equal(b.ctx.atLogin(u), want, u);
});
test('新开的页面能用、但里面有个 iframe 一直加载不完（读不到框架）：不关掉', async () => {
  const b = browser([], (url) => ({ url, frames: [] })), it = item(); delete it.events[1].topUrl; delete it.events[1].frameUrl; it.events[1].pageUrl = LIST; it.state.startUrl = LIST; it.events[0].url = LIST;
  const list = b.ctx.listFrames; b.ctx.listFrames = async (id) => (b.log.sent.length ? [] : list(id));
  assert.equal((await b.ctx.callApi(it, 'postSave', {}, {})).ok, true); assert.equal(b.tabs.length, 1); assert.deepEqual(b.log.removed, []);
});
test('回放完几秒内：页面自己又跳了一下的跟着记；用户正开着或点开过的不再记，免得把他的编辑页当成回放停的那页', async () => {
  const EDIT = 'https://www.erp.test/index.php?mod=stock.edit&id=5';
  for (const [x, at] of [[{}, EDIT], [{ active: true }, START], [{ lastAccessed: Date.now() + 9e6 }, START]]) {
    const b = browser([{ id: 1, url: START, frames: [], login: true }]), key = 'run:r1';
    await b.ctx.releaseTab(key, 1, START); Object.assign(b.tabs[0], { url: EDIT }, x); await new Promise((r) => setTimeout(r, 30));
    assert.equal(b.store.ourTabs[key].at, at, JSON.stringify(x)); assert.equal(!!(await b.ctx.reusedTab(key, START)), at === EDIT);
  }
});
test('起始页地址自己就带着录制时的登录会话：不光叫用户登录（登录了也换不掉），说清楚怎么办', async () => {
  const raw = GO('https://pub.erp.test/ui/#/edit?cKey=MABANG_abcdef123456'), b = browser([], () => ({ login: false, frames: ['https://pub.erp.test/ui/#/edit?x=1'] })), it = item(E.maskUrl(raw, true)); it.state.startUrl = raw; it.events[0].url = raw;
  const r = await b.ctx.callApi(it, 'postSave', {}, {}); assert.equal(r.needLogin, undefined); assert.equal(r.notSent, true); assert.match(r.error, /重新登录也换不掉/); assert.equal(b.tabs.length, 0);
});
test('run_recording：接口只是说没登录，不记成“一天内不能直接请求”；401 照旧记', async () => {
  for (const [res, marked] of [[{ status: 200, ok: false, rejected: true, authFailed: true, notSent: true, error: '来源接口说没登录' }, false], [{ status: 401, ok: false, rejected: true, authFailed: true, error: 'HTTP 401' }, true]]) {
    const b = browser([]), it = item(); let mark = false; b.ctx.markDirectRejected = async () => { mark = true; };
    b.ctx.linkedApis = (x) => x.recording.apis; b.ctx.callApi = async () => ({ api: 'x', ...res }); b.ctx.runUi = async () => ({ ok: true });
    const r = await b.ctx.runRecording(it, {}); assert.ok(r.fallback, JSON.stringify(r).slice(0, 200)); assert.equal(mark, marked, String(res.status));
  }
});
test('请求发完后记标签页出错（浏览器存储写不了）：不盖掉已经成功的结果', async () => {
  const b = browser([]); b.ctx.rememberTab = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  assert.equal((await b.ctx.callApi(item(), 'postSave', {}, {})).ok, true);
});
