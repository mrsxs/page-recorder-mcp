// 安全与核心 Bug 回归测试：覆盖 exporter.js、runtime.js、bridge/server.js 的关键修复
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import net from 'node:net';
import crypto from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const server = join(root, 'bridge', 'server.js');
const PR_EXPORTER = createRequire(import.meta.url)('../lib/exporter.js');
const runtimeSrc = readFileSync(join(root, 'lib', 'runtime.js'), 'utf8');

// ======================= lib/exporter.js =======================

test('exporter: bodyType 注入换行符无法破坏生成脚本语法或执行任意代码', () => {
  const events = [
    { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://app.test/' },
    {
      kind: 'request', id: 'r1', ts: 10, endTs: 20, via: 'fetch',
      method: 'POST', url: 'https://app.test/api/submit', pageUrl: 'https://app.test/',
      requestHeaders: { 'content-type': 'application/json' },
      requestBody: { type: 'json\n;globalThis.__INJECTED__=true;//', value: { a: 1 } },
      status: 200, responseHeaders: { 'content-type': 'application/json' },
      responseBody: { type: 'json', value: { ok: true } },
    },
  ];
  const out = PR_EXPORTER.build(events, {}, { startUrl: 'https://app.test/' });
  assert.doesNotMatch(out.script, /\n;globalThis\.__INJECTED__/);
  // 校验整个生成脚本语法合法（不会因注释逃逸而产生语法错误或注入语句）
  new vm.Script(out.script);
});

test('exporter: 下载类接口的工具说明写的是直接调用的真实效果（只返回文件名和大小，文件要靠页面回放）', () => {
  const events = [
    { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://app.test/' },
    {
      kind: 'request', id: 'r1', ts: 10, endTs: 20, via: 'fetch',
      method: 'GET', url: 'https://app.test/api/report/export?month=2026-11', pageUrl: 'https://app.test/',
      requestHeaders: {}, status: 200,
      responseHeaders: { 'content-type': 'application/vnd.ms-excel', 'content-disposition': 'attachment; filename="report.xls"' },
      responseBody: { type: 'text', value: 'x' },
    },
  ];
  const out = PR_EXPORTER.build(events, {}, { startUrl: 'https://app.test/' });
  const tool = out.tools.find((t) => /report\/export/.test(t.api));
  assert.ok(tool, '应当生成导出接口的工具');
  assert.match(tool.description, /返回的是文件：直接调用只返回文件名和大小/);
  assert.match(tool.description, /要拿到文件请用页面回放/);
  assert.doesNotMatch(tool.description, /直接调用会把文件存到浏览器的下载目录/);
});

test('exporter: form 请求体里的 # 不截断后续字段，且 constructor/toString 参数名不崩溃', () => {
  const events = [
    { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://app.test/' },
    {
      kind: 'request', id: 'r1', ts: 10, endTs: 20, via: 'fetch',
      method: 'POST', url: 'https://app.test/api/form?constructor=1&toString=2', pageUrl: 'https://app.test/',
      requestHeaders: { 'content-type': 'application/x-www-form-urlencoded' },
      requestBody: { type: 'form', value: 'tag=a%23b&color=#ff0000&after=ok&constructor=val' },
      status: 200, responseHeaders: { 'content-type': 'application/json' },
      responseBody: { type: 'json', value: { constructor: { a: 1 }, toString: 'ok' } },
    },
    {
      kind: 'request', id: 'r2', ts: 30, endTs: 40, via: 'fetch',
      method: 'POST', url: 'https://app.test/api/form?constructor=3', pageUrl: 'https://app.test/',
      requestHeaders: { 'content-type': 'application/x-www-form-urlencoded' },
      requestBody: { type: 'form', value: 'color=#00ff00&after=ok2&constructor=val2' },
      status: 200, responseHeaders: { 'content-type': 'application/json' },
      responseBody: { type: 'json', value: { constructor: { b: 2 }, toString: 'ok2' } },
    },
  ];
  const a = PR_EXPORTER.analyze(events, {}, { startUrl: 'https://app.test/' });
  const api = a.apis[0];
  assert.equal(api.editParams.body.color, '#ff0000');
  assert.equal(api.editParams.body.after, 'ok');
  assert.equal(api.editParams.body.constructor, 'val');
  assert.equal(api.editParams.query.constructor, '1');
});

test('exporter: 敏感信息脱敏覆盖 user:pass@、空值前置重复 query、#hash 和嵌套 JSON 表单字段', () => {
  const req = {
    kind: 'request', id: 'r1', ts: 10, method: 'POST',
    url: 'https://alice:SuperPass99@api.test/v1/auth?token=&token=REAL_SECRET_TOKEN#access_token=HASH_SECRET&page=1',
    requestHeaders: { authorization: 'Bearer abc', 'content-type': 'application/x-www-form-urlencoded' },
    requestBody: { type: 'form', value: 'payload=' + encodeURIComponent(JSON.stringify({ api_key: 'NESTED_KEY_123', normal: 'ok' })) },
  };
  const scrubbed = PR_EXPORTER.scrubRequest(req, [], true, true);
  assert.ok(!scrubbed.url.includes('SuperPass99'), scrubbed.url);
  assert.ok(!scrubbed.url.includes('REAL_SECRET_TOKEN'), scrubbed.url);
  assert.ok(!scrubbed.url.includes('HASH_SECRET'), scrubbed.url);
  assert.ok(scrubbed.url.includes('page=1'), scrubbed.url);
  assert.equal(scrubbed.requestHeaders.authorization, '***');
  assert.ok(!scrubbed.requestBody.value.includes('NESTED_KEY_123'), scrubbed.requestBody.value);
  assert.ok(scrubbed.requestBody.value.includes('normal'), scrubbed.requestBody.value);
});

test('exporter: 超过 50 万字符的请求体、返回体照样打码（默认可存 512KB，上限可调到 10MB）', () => {
  const pad = 'x'.repeat(600000);
  const text = JSON.stringify({ access_token: 'BIG_BODY_SECRET_1', note: pad });
  const lines = `data: ${JSON.stringify({ token: 'BIG_SSE_SECRET_2', note: pad })}\n`;
  const nested = JSON.stringify({ password: 'BIG_NESTED_SECRET_3', note: pad });
  const req = (requestBody, responseBody) => ({
    kind: 'request', id: 'big', ts: 1, method: 'POST', url: 'https://app.test/api/upload', pageUrl: 'https://app.test/',
    requestHeaders: { 'content-type': 'application/json' }, requestBody, status: 200, responseHeaders: {}, responseBody,
  });
  const t0 = Date.now();
  const a = PR_EXPORTER.scrubRequest(req({ type: 'text', value: text }, { type: 'text', value: lines }), [], true, true);
  assert.ok(!a.requestBody.value.includes('BIG_BODY_SECRET_1'), '大 JSON 文本请求体里的令牌应打码');
  assert.ok(a.requestBody.value.includes(pad), '其余内容不变');
  assert.ok(!a.responseBody.value.includes('BIG_SSE_SECRET_2'), '大的一行一条 JSON 返回体里的令牌应打码');
  // 请求体是 JSON、里面某个字段是很长的 JSON 字符串
  const b = PR_EXPORTER.scrubRequest(req({ type: 'json', value: { payload: nested } }, { type: 'json', value: { data: nested } }), [], true, true);
  assert.ok(!JSON.stringify(b.requestBody.value).includes('BIG_NESTED_SECRET_3'));
  assert.ok(!JSON.stringify(b.responseBody.value).includes('BIG_NESTED_SECRET_3'));
  // 导出时的打码（maskDeep 走同一个函数）
  assert.ok(!JSON.stringify(PR_EXPORTER.maskDeep({ body: text }, true)).includes('BIG_BODY_SECRET_1'));
  // 10MB 的请求体也要在合理时间内打完
  const huge = JSON.stringify({ token: 'HUGE_SECRET_4', rows: Array.from({ length: 100000 }, (_, i) => ({ i, name: 'row-' + i, v: 'y'.repeat(80) })) });
  assert.ok(huge.length > 10 * 1000 * 1000 - 2000000);
  const c = PR_EXPORTER.scrubRequest(req({ type: 'text', value: huge }, null), [], true, true);
  assert.ok(!c.requestBody.value.includes('HUGE_SECRET_4'));
  assert.ok(Date.now() - t0 < 15000, `打码耗时 ${Date.now() - t0}ms`);
});

test('exporter: 畸形模板字符串不会触发 ReDoS（线性时间完成）', () => {
  const evil = '{{' + 'a'.repeat(50000);
  const t0 = Date.now();
  const out = PR_EXPORTER.build(
    [
      { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://app.test/' },
      { kind: 'step', id: 's2', ts: 2, type: 'fill', target: { selectors: ['#q'], tag: 'input', kind: '输入框', label: 'q', desc: '输入框 "q"', ctx: {} }, value: evil },
    ],
    {},
    { startUrl: 'https://app.test/' },
  );
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(out.script.length > 0);
});

// ======================= lib/runtime.js =======================

function createRuntimeEnv(opts = {}) {
  const fetchCalls = [];
  let curHref = opts.href || 'https://app.test/page';
  const loc = {
    get href() { return curHref; },
    set href(v) { curHref = new URL(String(v), curHref).href; },
    get origin() { return new URL(curHref).origin; },
    get protocol() { return new URL(curHref).protocol; },
    get pathname() { return new URL(curHref).pathname; },
    get search() { return new URL(curHref).search; },
    get hash() { return new URL(curHref).hash; },
    assign(u) { this.href = u; },
  };
  const win = {
    __PR_TOKEN__: opts.token || 'tok-secret-123',
    location: loc,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify(opts.fetchResponse || { ok: true }),
      };
    },
    XMLHttpRequest: class FakeXHR {},
  };
  win.window = win;
  win.self = win;
  win.top = win;
  win.document = {
    readyState: 'complete',
    body: { tagName: 'BODY' },
    documentElement: { tagName: 'HTML' },
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: () => ({ style: {}, remove() {} }),
  };
  win.URL = URL;
  win.URLSearchParams = URLSearchParams;
  win.Headers = Headers;
  win.FormData = FormData;
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.console = { log() {}, warn() {}, error() {} };
  const ctx = vm.createContext(win);
  vm.runInContext(runtimeSrc, ctx);
  return { win, ctx, fetchCalls };
}

test('runtime: 启动后立刻清除 window.__PR_TOKEN__，且阻断 __proto__/constructor 原型污染', async () => {
  const { win, fetchCalls } = createRuntimeEnv({ token: 'secret-token-xyz' });
  const rec = {
    startUrl: 'https://app.test/page',
    steps: [],
    apis: [{
      name: 'POST /api/save',
      fn: 'save',
      method: 'POST',
      url: 'https://app.test/api/save',
      pathTemplate: '/api/save',
      bodyType: 'json',
      requestBody: { safe: '1', nested: JSON.stringify({ x: 1 }) },
      requestHeaders: { 'content-type': 'application/json' },
    }],
  };
  const apiParams = {
    'POST /api/save': {
      body: {
        '__proto__.polluted': 'yes',
        'constructor.prototype.polluted2': 'yes',
        'nested.__proto__.polluted3': 'yes',
        safe: '{{v}}',
      },
    },
  };
  await win.__pageRecorderRuntime(rec, { v: 'ok' }, apiParams, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false });
  assert.equal(win.__PR_TOKEN__, undefined, '启动后应删除 window.__PR_TOKEN__');

  const res = await win.__PR__.api.call('save', {});
  assert.equal(res.ok, true);
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).polluted2, undefined);
  assert.equal(({}).polluted3, undefined);
  assert.equal(fetchCalls.length, 1);
  assert.equal(JSON.parse(fetchCalls[0].init.body).safe, 'ok');
});

test('runtime: date 过滤器不破坏 GMT/PM/Date: 文本，且模板不会二次展开参数值中的 {{...}}', async () => {
  const { win, fetchCalls } = createRuntimeEnv();
  const rec = {
    startUrl: 'https://app.test/page',
    steps: [],
    apis: [{
      name: 'POST /api/search',
      fn: 'search',
      method: 'POST',
      url: 'https://app.test/api/search',
      pathTemplate: '/api/search',
      bodyType: 'json',
      requestBody: { dateText: '', compactDate: '', keyword: '', secret: '' },
      requestHeaders: { 'content-type': 'application/json' },
    }],
  };
  const apiParams = {
    'POST /api/search': {
      body: {
        dateText: '{{d|date:Date: YYYY-MM-DD HH:mm:ss GMT}}',
        compactDate: '{{d|date:YYYYMMDD}}',
        keyword: '{{kw}}',
        secret: '{{sec}}',
      },
    },
  };
  await win.__pageRecorderRuntime(
    rec,
    { d: '2026-05-09 14:30:05', kw: '{{sec}}', sec: 'TOP_SECRET' },
    apiParams,
    { autoRun: false, verbose: false, rewriteRequests: false, netLog: false },
  );
  await win.__PR__.api.call('search', {});
  const body = JSON.parse(fetchCalls[0].init.body);
  assert.equal(body.dateText, 'Date: 2026-05-09 14:30:05 GMT');
  assert.equal(body.compactDate, '20260509');
  assert.equal(body.keyword, '{{sec}}', '不应二次展开用户参数里的 {{sec}}');
  assert.equal(body.secret, 'TOP_SECRET');
});

test('runtime: call() 保留空对象 {}、支持顶层数组 _raw、重传已删字段、正确序列化 form 数组与对象', async () => {
  const { win, fetchCalls } = createRuntimeEnv();
  const rec = {
    startUrl: 'https://app.test/page',
    steps: [],
    apis: [
      {
        name: 'POST /api/json', fn: 'jsonApi', method: 'POST', url: 'https://app.test/api/json',
        pathTemplate: '/api/json',
        bodyType: 'json',
        requestBody: { filter: { a: 1 }, keep: 1, opt: 'old' },
        params: { body: { 'filter.a': 1, keep: 1, opt: 'old' } },
        requestHeaders: { 'content-type': 'application/json' },
      },
      {
        name: 'POST /api/arr', fn: 'arrApi', method: 'POST', url: 'https://app.test/api/arr',
        pathTemplate: '/api/arr',
        bodyType: 'json',
        requestBody: [1, 2],
        requestHeaders: { 'content-type': 'application/json' },
      },
      {
        name: 'POST /api/form', fn: 'formApi', method: 'POST', url: 'https://app.test/api/form',
        pathTemplate: '/api/form',
        bodyType: 'form',
        requestBody: 'a=1',
        requestHeaders: { 'content-type': 'application/x-www-form-urlencoded' },
      },
    ],
  };
  const apiParams = {
    'POST /api/json': { body: { keep: 1 } }, // opt 属于 removed（原录制有但 editParams 删掉了）
    'POST /api/arr': { body: { _raw: [1, 2] } },
    'POST /api/form': { body: { a: '1' } },
  };
  await win.__pageRecorderRuntime(rec, {}, apiParams, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false });

  await win.__PR__.api.call('jsonApi', { body: { filter: {}, opt: 're-added' } });
  const j1 = JSON.parse(fetchCalls[0].init.body);
  assert.deepEqual(j1.filter, {}, '空对象不应被 flattenInput 丢弃');
  assert.equal(j1.opt, 're-added', '显式传入的已删字段不应被 removed 删掉');

  await win.__PR__.api.call('arrApi', { body: [9, 8, 7] });
  assert.deepEqual(JSON.parse(fetchCalls[1].init.body), [9, 8, 7]);

  await win.__PR__.api.call('formApi', { body: { ids: ['10', '20'], meta: { k: 'v' }, empty: null } });
  const formStr = fetchCalls[2].init.body;
  const sp = new URLSearchParams(formStr);
  assert.deepEqual(sp.getAll('ids'), ['10', '20']);
  assert.equal(sp.get('meta'), '{"k":"v"}');
  assert.equal(sp.has('empty'), false);
});

test('runtime: navigate 拒绝 javascript: 协议，同页 #hash 跳转立即完成不卡 20 秒', async () => {
  const { win } = createRuntimeEnv({ href: 'https://app.test/spa#/home' });
  const badRec = {
    startUrl: 'https://app.test/spa#/home',
    steps: [{ type: 'navigate', url: 'javascript:alert(1)', desc: '跳转' }],
    apis: [],
  };
  await win.__pageRecorderRuntime(badRec, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1 });
  const tBad = Date.now();
  const rBad = await win.__PR__.replay({ from: 0 });
  assert.equal(rBad.ok, false);
  assert.match(rBad.error, /拒绝跳转到不安全的地址协议/);
  assert.ok(Date.now() - tBad < 1000, '非法协议应立即拒绝，不等待 5 秒');

  const hashRec = {
    startUrl: 'https://app.test/spa#/home',
    steps: [{ type: 'navigate', url: 'https://app.test/spa#/orders', desc: '切 hash' }],
    apis: [],
  };
  await win.__pageRecorderRuntime(hashRec, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1 });
  const t0 = Date.now();
  const rHash = await win.__PR__.replay({ from: 0 });
  assert.equal(rHash.ok, true);
  assert.equal(win.location.hash, '#/orders');
  assert.ok(Date.now() - t0 < 2000, 'SPA hash 导航不应等待 20 秒');
});

test('runtime: 可选步骤——元素不在就跳过、不算警告；已经动手才出错的照样往下走，但写进警告，日志里标出来', async () => {
  const { win } = createRuntimeEnv();
  const rec = {
    startUrl: 'https://app.test/page',
    apis: [],
    steps: [
      { type: 'click', optional: true, desc: '点击 关闭广告', target: { selectors: ['#ad-close'], tag: 'button', desc: '按钮 "关闭"' } },
      // 没有目标的按键：直接动手。这个假页面里派发不了键盘事件，动手之后才出错
      { type: 'press', optional: true, key: 'Enter', desc: '按下 Enter 键' },
      { type: 'navigate', url: 'https://app.test/page', desc: '打开页面' },
    ],
  };
  await win.__pageRecorderRuntime(rec, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1, optionalTimeout: 60, findTimeout: 200 });
  const r = JSON.parse(JSON.stringify(await win.__PR__.replay({ from: 0 })));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.completed, 3);
  const [a, b] = [r.log.filter((x) => x.step === 1), r.log.filter((x) => x.step === 2)];
  assert.deepEqual(a.map((x) => [x.skipped, x.acted]), [[true, undefined]], '元素不在：普通的跳过');
  assert.deepEqual(b.map((x) => [x.ok, x.skipped, x.acted]), [[true, true, true]], '动手后出错：只留一条，标出动过手（不能既有“成功”又有“跳过”）');
  assert.ok(b[0].reason);
  assert.equal(r.warnings.length, 1, JSON.stringify(r.warnings));
  assert.match(r.warnings[0], /第 2 步是可选步骤，已经动手但没做成/);
});

test('runtime: 步骤设了最多等多久（maxWait）：找元素按它等，不按默认 findTimeout；可选步骤也等这么久再跳过', async () => {
  const { win } = createRuntimeEnv();
  const target = { selectors: ['#gen-image'], tag: 'button', desc: '按钮 "图片"' };
  const run = async (steps) => {
    await win.__pageRecorderRuntime({ startUrl: 'https://app.test/page', apis: [], steps }, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1, optionalTimeout: 60, findTimeout: 100 });
    const t0 = Date.now();
    const r = JSON.parse(JSON.stringify(await win.__PR__.replay({ from: 0 })));
    return { r, ms: Date.now() - t0 };
  };
  let { r, ms } = await run([{ type: 'click', desc: '点击 图片', target }]);
  assert.equal(r.ok, false);
  assert.ok(ms < 450, `没设等待按默认 100ms 判失败，用了 ${ms}ms`);
  assert.doesNotMatch(r.error, /等了/);
  ({ r, ms } = await run([{ type: 'click', desc: '点击 图片', target, maxWait: 600 }]));
  assert.equal(r.ok, false);
  assert.ok(ms >= 550, `设了 600ms 要等够，只等了 ${ms}ms`);
  assert.match(r.error, /找不到元素.*等了 1 秒/);
  assert.ok(r.log[0].ms >= 550, '日志里记着这一步用了多久：' + JSON.stringify(r.log));
  ({ r, ms } = await run([{ type: 'click', optional: true, desc: '点击 图片', target, maxWait: 400 }, { type: 'navigate', url: 'https://app.test/page', desc: '打开页面' }]));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.log[0].skipped, true);
  assert.ok(ms >= 350, `可选步骤设了 400ms 要等够再跳过，只等了 ${ms}ms`);
});

test('runtime: 点了以后页面自己跳到同一个页面、只是参数不同（图搜换了 imageId）：按页面跳的继续，不拉回录制时的地址；页面改的不是这个参数就照旧打开', async () => {
  const { win } = createRuntimeEnv({ href: 'https://app.test/search?imageId=START' });
  const cfg = { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1 };
  const load = (startUrl, steps) => win.__pageRecorderRuntime({ startUrl, apis: [], steps }, {}, {}, cfg);
  const replay = async (o) => JSON.parse(JSON.stringify(await win.__PR__.replay(o)));
  // 页面内跳转：第 1 步模拟“点搜索后页面跳到新 imageId”
  await load('https://app.test/search?imageId=START', [
    { type: 'navigate', url: 'https://app.test/search?imageId=NEW', jump: true, desc: '（模拟点搜索后页面跳转）' },
    { type: 'navigate', url: 'https://app.test/search?imageId=RECORDED', followed: true, desc: '打开页面' },
  ]);
  const t0 = Date.now();
  let r = await replay({ from: 0 });
  assert.equal(r.ok, true, r.error);
  assert.equal(win.location.href, 'https://app.test/search?imageId=NEW', '不拉回录制时的地址');
  assert.ok(Date.now() - t0 < 2000, '不干等 5 秒');
  assert.match(r.warnings.join('\n'), /第 2 步：页面自己跳到了 .*imageId=NEW.*只是参数不同/);

  // 整页跳转后接着跑：断点记着上一步开始时在 START，现在到了 NEW
  await load('https://app.test/search?imageId=START', [
    { type: 'click', desc: '点击 搜索', target: { selectors: ['#go'], tag: 'button' } },
    { type: 'navigate', url: 'https://app.test/search?imageId=RECORDED', followed: true, desc: '打开页面' },
  ]);
  r = await replay({ resume: { i: 1, href: 'https://app.test/search?imageId=START', log: [{ step: 1, ok: true }] } });
  assert.equal(r.ok, true, r.error);
  assert.equal(win.location.href, 'https://app.test/search?imageId=NEW');

  // 录制时隔了很久才打开的（自己输入地址，没有 followed）：照录制的地址打开
  await load('https://app.test/search?imageId=NEW', [
    { type: 'click', desc: '点击 搜索', target: { selectors: ['#go'], tag: 'button' } },
    { type: 'navigate', url: 'https://app.test/search?imageId=RECORDED', desc: '打开页面' },
  ]);
  r = await replay({ resume: { i: 1, href: 'https://app.test/search?imageId=START' } });
  assert.equal(win.location.href, 'https://app.test/search?imageId=RECORDED');
  win.location.href = 'https://app.test/search?imageId=NEW';

  // 同一页面上重试（断点就是在现在这个地址上留下的）：页面没自己跳过，照旧打开录制的地址
  await load('https://app.test/search?imageId=NEW', [
    { type: 'navigate', url: 'https://app.test/search?imageId=RECORDED', followed: true, desc: '打开页面' },
  ]);
  r = await replay({ resume: { i: 0, href: 'https://app.test/search?imageId=NEW' } });
  assert.equal(win.location.href, 'https://app.test/search?imageId=RECORDED');

  // 上一步页面改的是别的参数（点了个标签页加了 tab=2），录的是 id=7：照旧打开 id=7
  win.location.href = 'https://app.test/detail?id=1';
  await load('https://app.test/detail?id=1', [
    { type: 'navigate', url: 'https://app.test/detail?id=1&tab=2', jump: true, desc: '（模拟点标签页）' },
    { type: 'navigate', url: 'https://app.test/detail?id=7', followed: true, desc: '打开页面' },
  ]);
  r = await replay({ from: 0 });
  assert.equal(win.location.href, 'https://app.test/detail?id=7');
});

test('runtime: 「页面地址变为」——地址变了、和录制时只差编号段（这次是新会话），不用等满 5 秒', async () => {
  const { win } = createRuntimeEnv({ href: 'https://app.test/u/4/app?pageId=none' });
  await win.__pageRecorderRuntime({ startUrl: 'https://app.test/u/4/app?pageId=none', apis: [], steps: [
    { type: 'navigate', url: 'https://app.test/u/4/app/c5eae33bf91cb277?pageId=none', jump: true, desc: '（模拟发送后进了新会话）' },
    { type: 'url', url: 'https://app.test/u/4/app/c1b344d6de4aae3c?pageId=none', desc: '页面地址变为' },
  ] }, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1 });
  const t0 = Date.now();
  const r = JSON.parse(JSON.stringify(await win.__PR__.replay({ from: 0 })));
  assert.equal(r.ok, true, r.error);
  assert.ok(Date.now() - t0 < 2000, `用了 ${Date.now() - t0}ms`);
  assert.ok(!(r.warnings || []).some((w) => /页面地址未变为/.test(w)), JSON.stringify(r.warnings));
});

test('换 Google 账号跑：googleAccount 认 /u/N 和 authuser（没写是 0 号）；回放时录制那个号的 Google 地址都改到这次的号', async () => {
  assert.equal(PR_EXPORTER.googleAccount('https://gemini.google.com/app'), '0');
  assert.equal(PR_EXPORTER.googleAccount('https://gemini.google.com/u/4/app?pageId=none'), '4');
  assert.equal(PR_EXPORTER.googleAccount('https://mail.google.com/mail/?authuser=a@b.com'), 'a@b.com');
  assert.equal(PR_EXPORTER.googleAccount('https://example.com/u/4/app'), '');

  const { win } = createRuntimeEnv({ href: 'https://gemini.google.com/u/4/app' });
  const cfg = { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1, googleAccount: { from: '0', to: '4', host: 'gemini.google.com' } };
  await win.__pageRecorderRuntime({ startUrl: 'https://gemini.google.com/app', apis: [], steps: [
    { type: 'navigate', url: 'https://gemini.google.com/app/abc123def', jump: true, desc: '打开会话' },
    { type: 'navigate', url: 'https://example.com/u/0/x', jump: true, desc: '别的网站不动' },
    { type: 'navigate', url: 'https://docs.google.com/document/d/abc', jump: true, desc: '别的 Google 服务（账号写在路径中间）不动' },
  ] }, {}, {}, cfg);
  const seen = [];
  const desc = Object.getOwnPropertyDescriptor(win.location, 'href');
  Object.defineProperty(win.location, 'href', { get: desc.get, set(v) { seen.push(String(v)); desc.set.call(this, v); }, configurable: true });
  const r = JSON.parse(JSON.stringify(await win.__PR__.replay({ from: 0 })));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(seen, ['https://gemini.google.com/u/4/app/abc123def', 'https://example.com/u/0/x', 'https://docs.google.com/document/d/abc']);

  // 反过来：在 4 号录的，这次用默认账号
  const env2 = createRuntimeEnv({ href: 'https://gemini.google.com/app' });
  await env2.win.__pageRecorderRuntime({ startUrl: 'https://gemini.google.com/u/4/app', apis: [], steps: [
    { type: 'navigate', url: 'https://gemini.google.com/u/4/app/abc123def?pageId=none', jump: true, desc: '打开会话' },
  ] }, {}, {}, Object.assign({}, cfg, { googleAccount: { from: '4', to: '0' } }));
  await env2.win.__PR__.replay({ from: 0 });
  assert.equal(env2.win.location.href, 'https://gemini.google.com/app/abc123def?pageId=none');
});

test('exporter: 录制结束时还没完成的请求（长连接、只发不收的上报，状态 0）不列进这一步要等的接口', () => {
  const req = (id, ts, url, status) => ({ kind: 'request', id, ts, endTs: ts + 5, via: 'xhr', method: 'GET', url, pageUrl: 'https://app.test/', requestHeaders: {}, status, responseHeaders: { 'content-type': 'application/json' }, responseBody: status ? { type: 'json', value: { ok: true } } : undefined });
  const events = [
    { kind: 'step', id: 's1', ts: 1, type: 'navigate', url: 'https://app.test/' },
    { kind: 'step', id: 's2', ts: 100, type: 'click', target: { selectors: ['#go'], tag: 'button', text: '搜索' } },
    req('r1', 200, 'https://app.test/api/search?q=1', 200),
    req('r2', 210, 'https://app.test/channel/poll?RID=rpc', 0),
  ];
  const out = PR_EXPORTER.build(events, {}, { startUrl: 'https://app.test/' });
  const names = out.analysis.apis.map((a) => a.name);
  const waits = out.bundle.recording.steps[1].waitFor.map((i) => names[i]);
  assert.ok(waits.some((n) => /api\/search/.test(n)), JSON.stringify(waits));
  assert.ok(!waits.some((n) => /channel\/poll/.test(n)), '没完成的不等：' + JSON.stringify(waits));

  // 状态没记下的（老录制、补记的请求）照旧等；上一步动手后 8 秒内录到的打开页面标 followed，隔很久的不标
  const old = PR_EXPORTER.build([events[0], events[1], Object.assign({}, events[2], { status: undefined }),
    { kind: 'step', id: 's3', ts: 2000, type: 'navigate', url: 'https://app.test/result?id=1' },
    { kind: 'step', id: 's4', ts: 3000, type: 'click', target: { selectors: ['#x'], tag: 'button', text: 'x' } },
    { kind: 'step', id: 's5', ts: 60000, type: 'navigate', url: 'https://app.test/other' }], {}, { startUrl: 'https://app.test/' });
  assert.equal(old.bundle.recording.steps[1].waitFor.length, 1);
  assert.equal(old.bundle.recording.steps[2].followed, true);
  assert.equal(old.bundle.recording.steps[4].followed, undefined);
});

test('exporter: 步骤上设的 maxWait 带进回放包、写进步骤说明；乱填的不认，超过 10 分钟按 10 分钟', () => {
  const click = (id, ts, extra) => Object.assign({ kind: 'step', id, ts, type: 'click', target: { selectors: ['#' + id], tag: 'button', text: '按钮' + id, desc: '按钮 "' + id + '"' } }, extra);
  const events = [
    { kind: 'step', id: 'n', ts: 1, type: 'navigate', url: 'https://app.test/' },
    click('a', 2, { maxWait: 180000 }),
    click('b', 3, { maxWait: 'abc' }),
    click('c', 4, { maxWait: 9e9, optional: true }),
  ];
  const out = PR_EXPORTER.build(events, {}, { startUrl: 'https://app.test/' });
  const steps = out.bundle.recording.steps;
  assert.equal(steps[1].maxWait, 180000);
  assert.equal(steps[2].maxWait, undefined);
  assert.equal(steps[3].maxWait, 600000);
  assert.match(out.analysis.steps[1].desc, /（最多等 180 秒）$/);
  assert.doesNotMatch(out.analysis.steps[2].desc, /最多等/);
  assert.match(out.analysis.steps[3].desc, /（可选：最多等 600 秒，没有就跳过）$/);
  new vm.Script(out.script);
  assert.match(out.script, /"maxWait": ?180000/, '导出的控制台脚本也带着');
});

test('runtime: 合成模式下空文本 confirm("") 不会误匹配跨步骤录制的非空弹窗', async () => {
  const { win } = createRuntimeEnv({ href: 'https://app.test/' });
  win.confirm = () => { throw new Error('original confirm should be intercepted'); };
  const rec = {
    startUrl: 'https://app.test/',
    steps: [
      {
        type: 'click',
        desc: '第一步',
        target: { selectors: ['#btn1'], tag: 'button' },
        dialogs: [{ kind: 'confirm', message: '确认删除全部数据？', result: true }],
      },
      {
        type: 'click',
        desc: '第二步',
        target: { selectors: ['#btn2'], tag: 'button' },
      },
    ],
    apis: [],
  };
  let confirmResult = null;
  const makeBtn = (onClick) => ({
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 40, height: 20, right: 50, bottom: 30 }),
    getClientRects: () => [{ width: 40, height: 20 }],
    scrollIntoView() {},
    focus() {},
    dispatchEvent() { return true; },
    click: onClick,
    matches: () => false,
    getAttribute: () => null,
  });
  const btn1 = makeBtn(() => {}); // 录制时有 confirm，回放时延迟到后面或未弹
  const btn2 = makeBtn(() => { confirmResult = win.confirm(''); });
  win.document.querySelectorAll = (sel) => (sel === '#btn1' ? [btn1] : sel === '#btn2' ? [btn2] : []);
  win.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
  win.MouseEvent = class { constructor(t) { this.type = t; } };
  win.PointerEvent = class { constructor(t) { this.type = t; } };
  await win.__pageRecorderRuntime(rec, {}, {}, { autoRun: false, verbose: false, rewriteRequests: false, netLog: false, stepDelay: 1, realInput: false });
  await win.__PR__.replay({ from: 0 });
  assert.equal(confirmResult, false, '空消息 confirm("") 不应误匹配已录制的非空弹窗并自动点确定');
});

// ======================= bridge/server.js =======================

function wsFrame(text, masked = true) {
  const payload = Buffer.from(text);
  const maskBit = masked ? 0x80 : 0;
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, maskBit | payload.length]);
  else if (payload.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = maskBit | 126; head.writeUInt16BE(payload.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = maskBit | 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  if (!masked) return Buffer.concat([head, payload]);
  const mask = crypto.randomBytes(4);
  return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
}

// trusted：桥接认得的假扩展（不在里面的要核对安装目录）
async function startBridge(extraArgs = [], env = {}, trusted = ['extaaa', 'extbbb', 'extccc', 'extproto']) {
  const stateDir = mkdtempSync(join(tmpdir(), 'pr-sec-'));
  writeFileSync(join(stateDir, 'trusted-extensions.json'), JSON.stringify({ ids: trusted }));
  const port = 22000 + Math.floor(Math.random() * 18000);
  const p = spawn(process.execPath, [server, '--port', String(port), ...extraArgs], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PR_BRIDGE_DIR: stateDir, ...env },
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('启动超时')), 10000);
    let err = '';
    p.stderr.on('data', (d) => {
      err += String(d);
      if (err.includes('已启动')) { clearTimeout(t); resolve(); }
    });
    p.on('exit', (code) => { clearTimeout(t); reject(new Error(`退出 ${code}: ${err}`)); });
  });
  return {
    port,
    proc: p,
    stateDir,
    stop() {
      p.kill();
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

function connectFakeExt(port, { origin = 'chrome-extension://extaaa', instanceId = 'inst-1', profile = 'P1', onReq } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let up = false;
    let closed = false;
    s.on('close', () => { closed = true; });
    s.on('error', () => { closed = true; });
    s.write(`GET /ext HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${origin}\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        const head = buf.slice(0, i).toString();
        buf = buf.slice(i + 4);
        if (!head.startsWith('HTTP/1.1 101')) return reject(new Error(head.split('\r\n')[0]));
        up = true;
        s.write(wsFrame(JSON.stringify({ type: 'hello', version: '1.4.0', instanceId, profile })));
        resolve({ socket: s, isClosed: () => closed });
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const op = buf[0] & 0x0f;
        const body = buf.slice(off, off + len).toString('utf8');
        buf = buf.slice(off + len);
        if (op === 8) { s.end(); return; }
        if (op !== 1) continue;
        const m = JSON.parse(body);
        if (m.type === 'request' && onReq) {
          Promise.resolve(onReq(m.method, m.params)).then(
            (data) => s.write(wsFrame(JSON.stringify({ type: 'response', id: m.id, ok: true, data }))),
            (e) => s.write(wsFrame(JSON.stringify({ type: 'response', id: m.id, ok: false, error: e.message }))),
          );
        }
      }
    });
  });
}

test('bridge: 畸形 URL 不崩溃、XSSI/CSRF 拦截、空参数校验、UTF-8 分片解码、跨扩展劫持防护、原型链拦截', async () => {
  const b = await startBridge();
  let extA;
  try {
    // 1. 畸形 URL (//[::1) 不崩溃
    const rawResp = await new Promise((resolve) => {
      const sock = net.connect(b.port, '127.0.0.1', () => {
        sock.write(`GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nConnection: close\r\n\r\n`);
      });
      let out = '';
      sock.on('data', (c) => { out += c.toString(); });
      sock.on('end', () => resolve(out));
    });
    assert.match(rawResp, /^HTTP\/1\.1 400/);

    // 2. Simple-POST CSRF (Content-Type: text/plain) 返回 415
    const csrfRes = await fetch(`http://127.0.0.1:${b.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(csrfRes.status, 415);

    // 3. 空白 recording 参数 (/%20) 返回 400
    const emptyRecRes = await fetch(`http://127.0.0.1:${b.port}/api/recordings/%20`);
    assert.equal(emptyRecRes.status, 400);

    // 4. 连接扩展 A
    extA = await connectFakeExt(b.port, {
      origin: 'chrome-extension://extaaa',
      instanceId: 'shared-inst',
      profile: 'RealExt',
      onReq: (method, params) => {
        if (method === 'list') return [{ id: 'r1', name: '中文录制', params: {}, steps: [], tools: [] }];
        if (method === 'script') return { name: '中文录制', script: 'console.log("ok");' };
        if (method === 'call') return { ok: true, data: { real: '值', echoed: params.args } };
        return {};
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    // 5. 跨扩展 B 尝试用同一 instanceId 劫持 A -> 被拒，A 保持存活
    const extB = await connectFakeExt(b.port, {
      origin: 'chrome-extension://extbbb',
      instanceId: 'shared-inst',
      profile: 'EvilExt',
      onReq: () => ({ hijacked: true }),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(extB.isClosed(), true, '冒名顶替的扩展连接应被关闭');
    assert.equal(extA.isClosed(), false, '原扩展连接不应被踢掉');
    const st = await (await fetch(`http://127.0.0.1:${b.port}/api/status`)).json();
    assert.equal(st.browsers.length, 1);
    assert.equal(st.browsers[0].profile, 'RealExt');

    // 6. XSSI 防护：Sec-Fetch-Dest: script 与 Sec-Fetch-Site: cross-site 被拒，正常请求带 CORP/nosniff
    const xssiRes = await fetch(`http://127.0.0.1:${b.port}/api/recordings/r1/script`, {
      headers: { 'sec-fetch-dest': 'script' },
    });
    assert.equal(xssiRes.status, 403);
    const crossSiteRes = await fetch(`http://127.0.0.1:${b.port}/api/recordings/r1/script`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(crossSiteRes.status, 403);
    const okScriptRes = await fetch(`http://127.0.0.1:${b.port}/api/recordings/r1/script`);
    assert.equal(okScriptRes.status, 200);
    assert.equal(okScriptRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(okScriptRes.headers.get('x-content-type-options'), 'nosniff');

    // 7. UTF-8 多字节字符在 TCP 分片边界拆分时不被破坏
    const payload = Buffer.from(JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'call_api', arguments: { recording: 'r1', api: 'x', args: { word: '你好世界测试中文' } } },
    }), 'utf8');
    const splitAt = payload.indexOf(Buffer.from('好', 'utf8')) + 1; // 故意在 3 字节 UTF-8 字符中间断开
    const chunkResp = await new Promise((resolve, reject) => {
      const sock = net.connect(b.port, '127.0.0.1', () => {
        sock.write(`POST /mcp HTTP/1.0\r\nHost: 127.0.0.1:${b.port}\r\nContent-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`);
        sock.write(payload.slice(0, splitAt));
        setTimeout(() => sock.write(payload.slice(splitAt)), 30);
      });
      const chunks = [];
      sock.on('data', (c) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });
    const jsonBody = JSON.parse(chunkResp.split('\r\n\r\n')[1]);
    assert.ok(jsonBody.result.content[0].text.includes('你好世界测试中文'), jsonBody.result.content[0].text);
    assert.ok(!jsonBody.result.content[0].text.includes('\ufffd'));

    // 8. 未掩码 WebSocket 客户端帧（违反 RFC 6455）被关闭且不崩溃服务
    await new Promise((resolve) => {
      const s = net.connect(b.port, '127.0.0.1', () => {
        s.write(`GET /ext HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: chrome-extension://extccc\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let sent = false;
      s.on('data', (d) => {
        if (!sent && d.toString().includes('101')) {
          sent = true;
          s.write(wsFrame(JSON.stringify({ type: 'ping' }), false));
        }
      });
      s.on('close', resolve);
      setTimeout(() => { s.destroy(); resolve(); }, 1000);
    });
    const stillAlive = await fetch(`http://127.0.0.1:${b.port}/api/status`);
    assert.equal(stillAlive.status, 200);
  } finally {
    if (extA) extA.socket.destroy();
    b.stop();
  }
});

test('bridge: read_result pathGet 不遍历 Object.prototype（toString / constructor 报找不到路径）', async () => {
  const b = await startBridge();
  let ext;
  try {
    const big = { ok: true, items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'x'.repeat(200) })) };
    ext = await connectFakeExt(b.port, {
      origin: 'chrome-extension://extproto',
      instanceId: 'proto-inst',
      onReq: (method) => (method === 'list' ? [{ id: 'r1', name: 'R1', params: {}, steps: [], tools: [] }] : big),
    });
    await new Promise((r) => setTimeout(r, 80));
    const mcp = async (method, params) => (await (await fetch(`http://127.0.0.1:${b.port}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })).json()).result;
    const callRes = await mcp('tools/call', { name: 'call_api', arguments: { recording: 'r1', api: 'x' } });
    const ridMatch = callRes.content[0].text.match(/result_id["']?\s*[:=]\s*["']?([a-z0-9_]+)/i);
    assert.ok(ridMatch, callRes.content[0].text);
    const readProto = await mcp('tools/call', { name: 'read_result', arguments: { result_id: ridMatch[1], path: 'toString' } });
    assert.equal(readProto.isError, true, JSON.stringify(readProto));
    assert.match(readProto.content[0].text, /不存在/);
  } finally {
    if (ext) ext.socket.destroy();
    b.stop();
  }
});

test('录制通道：两种注入顺序下都保留首个请求，直到后台确认抓包状态', async () => {
  const scripts = ['inject/hook.js', 'content/recorder.js'].map((p) => readFileSync(join(root, p), 'utf8'));
  for (const order of [[0, 1], [1, 0]]) {
    const messages = [];
    const listeners = new Set();
    const work = [];
    let completeHello;
    class Channel {
      constructor() {
        this.port1 = { postMessage: (data) => work.push(() => this.port2.onmessage?.({ data })) };
        this.port2 = { postMessage: (data) => work.push(() => this.port1.onmessage?.({ data })) };
      }
    }
    const env = {
      location: { href: 'https://app.test/' },
      document: { addEventListener() {}, title: '' },
      chrome: { runtime: { id: 'test', onMessage: { addListener() {} }, sendMessage(msg) {
        if (msg.type === 'hello') return new Promise((resolve) => { completeHello = resolve; });
        messages.push(msg);
        return Promise.resolve({});
      } } },
      URL, URLSearchParams, Headers, TextDecoder, MessageChannel: Channel,
      XMLHttpRequest: class {}, setTimeout() {}, clearTimeout() {}, setInterval() {},
      fetch: async () => new Response(null, { status: 204 }),
      addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
      postMessage(data, origin, ports = []) {
        work.push(() => {
          let stopped = false;
          for (const fn of [...listeners]) {
            fn({ source: window, data, ports, isTrusted: true, stopImmediatePropagation() { stopped = true; } });
            if (stopped) break;
          }
        });
      },
    };
    const ctx = vm.createContext(env);
    const window = vm.runInContext('globalThis', ctx);
    window.window = window.top = window.parent = window;
    for (const i of order) vm.runInContext(scripts[i], ctx);
    await vm.runInContext("fetch('https://app.test/api/early')", ctx);
    await new Promise(setImmediate);
    const flush = () => { while (work.length) work.shift()(); };
    flush();
    assert.equal(messages.length, 0);
    completeHello({ capture: true, settings: {} });
    await new Promise(setImmediate);
    flush();
    assert.deepEqual(messages.map((m) => m.event.url), ['https://app.test/api/early']);
  }
});

test('录制通道：fetch / XHR 的返回按 charset 解，GBK 接口不乱码；头里写错 charset 的照 UTF-8，短 GBK 恰好是合法 UTF-8 的不误判，请求体照 UTF-8', async () => {
  const scripts = ['inject/hook.js', 'content/recorder.js'].map((p) => readFileSync(join(root, p), 'utf8'));
  const messages = [];
  const listeners = new Set();
  const work = [];
  class Channel {
    constructor() {
      this.port1 = { postMessage: (data) => work.push(() => this.port2.onmessage?.({ data })) };
      this.port2 = { postMessage: (data) => work.push(() => this.port1.onmessage?.({ data })) };
    }
  }
  // 分几块到：GBK 的前一块是合法的 ASCII，到第二块才解不开，「订」(b6 a9)、「单」(b5 a5) 各拆在两块里；
  // 「中」(d6 d0) 的 d6 恰好是合法的 UTF-8 首字节，要到下一块才解不开；ISO-8859-1 的 é (e9) 在结尾，读完 flush 时才解不开；
  // UTF-8 的「订」(e8 ae a2) 拆在两块中间；「女」的 GBK (c5 ae) 恰好是合法 UTF-8（Ů），解不出三字节的字，读完照头里的 GBK
  const chunked = (parts) => new ReadableStream({ start(c) { for (const p of parts) c.enqueue(new Uint8Array(Buffer.from(p))); c.close(); } });
  const replies = {
    '/gbk': () => new Response(chunked(['{"title":"', [0xb6], [0xa9, 0xb5], [0xa5], '"}']), { headers: { 'content-type': 'text/html;charset=GBK' } }),
    '/gbk-lead': () => new Response(chunked(['{"title":"', [0xd6], [0xd0, 0xce, 0xc4], '"}']), { headers: { 'content-type': 'text/html; charset="gbk"' } }),
    '/latin1-eof': () => new Response(chunked(['caf', [0xe9]]), { headers: { 'content-type': 'text/plain;charset=ISO-8859-1' } }),
    '/latin1': () => new Response(chunked(['{"title":"', [0xe8], [0xae, 0xa2, ...Buffer.from('单"}')]]), { headers: { 'content-type': 'application/json;charset=ISO-8859-1' } }),
    '/gbk-short': () => new Response(chunked(['{"title":"', [0xc5], [0xae], '"}']), { headers: { 'content-type': 'text/html;charset=GBK' } }),
    '/gbk-utf8': () => new Response(chunked(['{"title":"', [0xe8, 0xae], [0xa2, ...Buffer.from('"}')]]), { headers: { 'content-type': 'application/json;charset=GBK' } }),
    '/post': () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
  };
  const gbkJson = Buffer.concat([Buffer.from('{"title":"'), Buffer.from([0xb6, 0xa9, 0xb5, 0xa5]), Buffer.from('"}')]);
  class FakeXHR {
    open(method, url) { this.url = url; }
    setRequestHeader() {}
    addEventListener(type, fn) { if (type === 'loadend') this.onloadend = fn; }
    getAllResponseHeaders() { return 'content-type: text/html;charset=GBK\r\n'; }
    getResponseHeader() { return 'text/html;charset=GBK'; }
    send() {
      this.status = 200;
      this.response = this.responseType === 'blob' ? new Blob([gbkJson]) : new Uint8Array(gbkJson).buffer;
      work.push(() => this.onloadend());
    }
  }
  const env = {
    location: { href: 'https://trade.test/' },
    document: { addEventListener() {}, title: '' },
    chrome: { runtime: { id: 'test', onMessage: { addListener() {} }, sendMessage(msg) {
      if (msg.type === 'hello') return Promise.resolve({ capture: true, settings: {} });
      messages.push(msg);
      return Promise.resolve({});
    } } },
    URL, URLSearchParams, Headers, TextDecoder, MessageChannel: Channel,
    XMLHttpRequest: FakeXHR, setTimeout, clearTimeout, setInterval() {},
    Request, Response, Blob,
    fetch: async (input) => replies[new URL(input.url || input).pathname](),
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    postMessage(data, origin, ports = []) {
      work.push(() => {
        let stopped = false;
        for (const fn of [...listeners]) {
          fn({ source: window, data, ports, isTrusted: true, stopImmediatePropagation() { stopped = true; } });
          if (stopped) break;
        }
      });
    },
  };
  const ctx = vm.createContext(env);
  const window = vm.runInContext('globalThis', ctx);
  window.window = window.top = window.parent = window;
  for (const s of scripts) vm.runInContext(s, ctx);
  await vm.runInContext(`Promise.all([
    fetch('https://trade.test/gbk'),
    fetch('https://trade.test/latin1'),
    fetch('https://trade.test/gbk-lead'),
    fetch('https://trade.test/latin1-eof'),
    fetch('https://trade.test/gbk-short'),
    fetch('https://trade.test/gbk-utf8'),
    fetch(new Request('https://trade.test/post', { method: 'POST', body: '{"q":"Café"}', headers: { 'content-type': 'application/json;charset=GBK' } })),
  ])`, ctx);
  vm.runInContext(`for (const rt of ['arraybuffer', 'blob']) {
    const x = new XMLHttpRequest();
    x.open('GET', 'https://trade.test/xhr-' + rt);
    x.responseType = rt;
    x.send();
  }`, ctx);
  for (let i = 0; i < 40 && messages.length < 9; i++) {
    await new Promise(setImmediate);
    while (work.length) work.shift()();
  }
  const byPath = Object.fromEntries(messages.map((m) => [new URL(m.event.url).pathname, m.event]));
  assert.deepEqual(Object.keys(byPath).sort(), ['/gbk', '/gbk-lead', '/gbk-short', '/gbk-utf8', '/latin1', '/latin1-eof', '/post', '/xhr-arraybuffer', '/xhr-blob']);
  assert.equal(byPath['/gbk'].responseBody.value.title, '订单');
  assert.equal(byPath['/gbk-short'].responseBody.value.title, '女');
  assert.equal(byPath['/gbk-utf8'].responseBody.value.title, '订', '头里写 GBK、内容是 UTF-8 中文的照 UTF-8（唯一的中文拆在两块里）');
  assert.equal(byPath['/xhr-arraybuffer'].responseBody.value.title, '订单');
  assert.equal(byPath['/xhr-blob'].responseBody.value.title, '订单');
  assert.equal(byPath['/gbk-lead'].responseBody.value.title, '中文');
  assert.equal(byPath['/latin1-eof'].responseBody.value, 'café');
  assert.equal(byPath['/latin1'].responseBody.value.title, '订单', '头里写 ISO-8859-1、内容是 UTF-8 的照 UTF-8');
  assert.equal(byPath['/post'].requestBody.value.q, 'Café', '请求体是浏览器按 UTF-8 编的，不按头里的 GBK 解');
});

test('runtime: 显式传入的数组替换录制数组，调用参数中的模板文本按字面发送', async () => {
  const { win, fetchCalls } = createRuntimeEnv();
  const api = { name: 'batch', url: 'https://app.test/batch', method: 'POST', bodyType: 'json',
    requestBody: [{ id: 1 }], params: { body: { '[0].id': 1 } } };
  const runtime = await win.__pageRecorderRuntime({ steps: [], apis: [api] }, { label: 'template value' }, {}, { expose: false });
  await runtime.api.call('batch', { query: { q: '{{label}}' }, body: [{ id: 2 }, { id: 3 }] });
  assert.equal(new URL(fetchCalls[0].url).searchParams.get('q'), '{{label}}');
  assert.deepEqual(JSON.parse(fetchCalls[0].init.body), [{ id: 2 }, { id: 3 }]);
  assert.equal(win.__PR__, undefined);
});

test('runtime: 跨源接口直调用后台按目标接口记下的鉴权头补上脱敏的头；页面上读的隐藏字段只给同源接口', async () => {
  const api = (name, fn, url, extra = {}) => ({ name, fn, method: 'GET', url, pathTemplate: new URL(url).pathname, requestHeaders: { authorization: '***', 'x-sign': '***', accept: 'application/json' }, ...extra });
  const rec = {
    startUrl: 'https://app.test/page',
    steps: [],
    apis: [
      api('GET cross', 'cross', 'https://api.test/v1/me'),
      api('GET same', 'same', 'https://app.test/api/me'),
      api('GET crossField', 'crossField', 'https://api.test/v1/list?csrf_token=__PR_MASKED__', { masked: ['query.csrf_token'], params: { query: { csrf_token: '' } } }),
    ],
  };
  const cfg = { autoRun: false, verbose: false, rewriteRequests: false, netLog: false };
  const { win, fetchCalls } = createRuntimeEnv();
  win.document.querySelectorAll = () => [{ name: 'csrf_token', value: 'FROM-PAGE' }];
  await win.__pageRecorderRuntime(rec, {}, {}, cfg, { live: { headers: { authorization: 'Bearer LIVE' }, fields: {} } });

  for (const fn of ['cross', 'same']) {
    const r = await win.__PR__.api.call(fn, {});
    const sent = fetchCalls.pop().init.headers;
    assert.equal(sent.authorization, 'Bearer LIVE', fn);
    assert.equal('x-sign' in sent, false);
    assert.deepEqual([...r.liveHeaders], ['authorization']);
    assert.deepEqual([...r.omittedHeaders], ['x-sign'], '补不上的脱敏头要在结果里说明');
  }
  const r = await win.__PR__.api.call('crossField', {});
  assert.equal(r.notSent, true, '页面上的隐藏字段不能带去别的源');
  assert.equal(fetchCalls.length, 0);

  const live = createRuntimeEnv();
  await live.win.__pageRecorderRuntime(rec, {}, {}, cfg, { live: { headers: {}, fields: { csrf_token: 'FROM-API' } } });
  await live.win.__PR__.api.call('crossField', {});
  assert.equal(new URL(live.fetchCalls[0].url).searchParams.get('csrf_token'), 'FROM-API');
});

test('runtime: MAIN world 的那份替 ISOLATED world 的回放执行组件适配，只认约定的操作名，结束后不再响应', async () => {
  const { win } = createRuntimeEnv();
  const handlers = new Map();
  win.addEventListener = (type, fn) => handlers.set(type, fn);
  win.removeEventListener = (type) => handlers.delete(type);
  // Node 18 没有全局的 CustomEvent
  win.CustomEvent = class extends Event { constructor(type, init) { super(type, init); this.detail = init?.detail; } };
  const calls = [];
  win.layui = { form: { render: (kind) => calls.push(kind) } };
  const name = 'pr:0123456789abcdef';
  const runtime = await win.__pageRecorderRuntime({ startUrl: 'https://app.test/page', steps: [], apis: [] }, {}, {}, {
    autoRun: false, expose: false, verbose: false, rewriteRequests: false, netLog: false, networkOnly: true, pageBridge: name,
  });
  const el = Object.assign(new EventTarget(), { nodeType: 1, parentElement: null, __vue__: {}, closest: () => null });
  const ask = (op, arg) => {
    let reply;
    el.addEventListener(name + ':r', (e) => { reply = JSON.parse(e.detail); }, { once: true });
    handlers.get(name)({ detail: JSON.stringify({ name: op, arg }), composedPath: () => [el] });
    return reply;
  };
  assert.equal(ask('frameworkOwned'), true);
  assert.equal(ask('layuiSelect', false), true);
  assert.equal(ask('layuiSelect', true), false, '不在 layui 表单里的下拉不刷新');
  assert.equal(ask('selectmenu', 1), false, '页面没有 jQuery');
  assert.equal(ask('constructor'), false);
  assert.equal(ask('toString'), false);
  assert.deepEqual(calls, ['select']);
  runtime.finish();
  assert.equal(handlers.has(name), false);
});

test('exporter: 嵌套凭据、跳转地址和文本响应在导出时脱敏', () => {
  const masked = PR_EXPORTER.exportRequest({
    url: 'https://app.test/api#token=fragment-secret?show=yes',
    pageUrl: 'https://app.test/page?access_key=page-secret',
    requestBody: { type: 'json', value: { password: ['body-secret'], normal: 'keep' } },
    responseBody: { type: 'text', value: '{"payload":"{\\"private_key\\":\\"response-secret\\"}","normal":"keep"}' },
  }, {});
  assert.doesNotMatch(JSON.stringify(masked), /fragment-secret|page-secret|body-secret|response-secret/);
  assert.equal(new URL(masked.url).hash.endsWith('?show=yes'), true);
  assert.equal(masked.requestBody.value.normal, 'keep');
  assert.equal(JSON.parse(masked.responseBody.value).normal, 'keep');
});

test('bridge: HTTP 扩展白名单、内部路由鉴权和批量上限同时生效', async () => {
  const bridge = await startBridge(['--extension-id', 'extaaa']);
  try {
    const base = `http://127.0.0.1:${bridge.port}`;
    const status = (origin) => fetch(base + '/api/status', { headers: { origin } });
    assert.equal((await status('chrome-extension://extaaa')).status, 200);
    assert.equal((await status('chrome-extension://extbbb')).status, 403);
    const post = (path, payload) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    assert.equal((await post('/api/ext', { method: 'list' })).status, 403);
    assert.equal((await post('/mcp', Array.from({ length: 21 }, () => ({ jsonrpc: '2.0', method: 'ping' })))).status, 400);
    const statusLine = await new Promise((resolve, reject) => {
      const sock = net.connect(bridge.port, '127.0.0.1', () => {
        sock.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nContent-Type: application/json\r\nContent-Length: 20000001\r\nConnection: close\r\n\r\n`);
      });
      sock.setTimeout(3000, () => sock.destroy(new Error('没有收到 HTTP 响应')));
      sock.once('error', reject);
      sock.once('data', (data) => { resolve(data.toString().split('\r\n')[0]); sock.destroy(); });
    });
    assert.match(statusLine, /^HTTP\/1\.1 413/);
  } finally {
    bridge.stop();
  }
});

// 回放等接口：录制时这一步发过、这次页面不再发的接口（只加载一次的资源、批量埋点）不干等到超时
async function replayWaiting(network, cfg) {
  const { win } = createRuntimeEnv();
  win.scrollTo = () => {};
  const rec = {
    startUrl: 'https://app.test/page',
    steps: [{ type: 'url', url: 'https://app.test/page', desc: '页面地址', waitFor: [0] }],
    apis: [{ name: 'GET /api/list', fn: 'list', method: 'GET', url: 'https://app.test/api/list', pathTemplate: '/api/list' }],
  };
  const t0 = Date.now();
  const r = await win.__pageRecorderRuntime(rec, {}, {}, Object.assign({ autoRun: true, resume: false, verbose: false, highlight: false, netLog: false, rewriteRequests: false, waitRequests: true, stepDelay: 0, requestTimeout: 4000, requestQuiet: 200 }, cfg), { network: async () => network(Date.now() - t0, t0) });
  return { r, ms: Date.now() - t0 };
}
test('runtime: 页面一直没发、也没有请求在等：安静一会儿就继续，不等到超时', async () => {
  const { r, ms } = await replayWaiting(() => []);
  assert.equal(r.ok, true);
  assert.ok(ms < 2000, `等了 ${ms}ms`);
  assert.match(r.warnings.join('\n'), /页面没再发接口：GET \/api\/list/);
});
test('runtime: 这一步发出的请求还没返回：照旧等，直到超时', async () => {
  const { r, ms } = await replayWaiting((dt, t0) => [{ seq: 1, ts: t0 + 50, done: false, method: 'GET', url: 'https://app.test/api/other', api: -1 }]);
  assert.ok(ms >= 3900, `只等了 ${ms}ms`);
  assert.match(r.warnings.join('\n'), /等待接口超时：GET \/api\/list/);
});
test('runtime: 等的接口晚一点返回：照样等到并带上数据；requestQuiet: 0 时一直等到超时', async () => {
  const late = (dt, t0) => [{ seq: 1, ts: t0 + 100, done: dt > 900, method: 'GET', url: 'https://app.test/api/list', api: 0, status: 200, body: { n: 1 } }];
  const { r } = await replayWaiting(late);
  assert.equal(JSON.stringify(r.responses.map((x) => x.data)), JSON.stringify([{ n: 1 }]));
  assert.equal(r.warnings, undefined);
  const { ms } = await replayWaiting(() => [], { requestQuiet: 0, requestTimeout: 1500 });
  assert.ok(ms >= 1400, `只等了 ${ms}ms`);
});

// 握手、发 hello，收 0.4 秒里桥接发来的消息
function extHandshake(port, origin, instanceId) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let status = '';
    let closed = false;
    const messages = [];
    s.on('close', () => { closed = true; });
    s.on('error', () => { closed = true; });
    s.write(`GET /ext HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${origin}\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!status) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        status = buf.slice(0, i).toString().split('\r\n')[0];
        buf = buf.slice(i + 4);
        if (status.includes('101')) s.write(wsFrame(JSON.stringify({ type: 'hello', version: '1.8.0', instanceId, profile: instanceId })));
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        if (buf.length < off + len) return;
        if ((buf[0] & 0x0f) === 1) messages.push(JSON.parse(buf.slice(off, off + len).toString('utf8')));
        buf = buf.slice(off + len);
      }
    });
    setTimeout(() => resolve({ status, messages, closed, socket: s }), 400);
  });
}

test('bridge: 没设 --extension-id 时，扩展要找得到安装目录、确实是 Page Recorder 才认（第一个也一样）；trust 子命令手动放行', async () => {
  const { unpackedExtensionId, copyTree, EXTENSION_FILES } = createRequire(import.meta.url)('../bridge/updater.js');
  const dir = mkdtempSync(join(tmpdir(), 'pr-trust-'));
  // 浏览器资料里登记着几个已解压扩展：一个是原样的 Page Recorder；一个照抄了名字和文件、改了代码的；一个别的扩展
  const copyPkg = (name) => {
    const d = join(dir, name);
    for (const f of EXTENSION_FILES) copyTree(join(root, f), join(d, f));
    return d;
  };
  const good = copyPkg('ext-good');
  const copycat = copyPkg('ext-copycat');
  writeFileSync(join(copycat, 'background.js'), readFileSync(join(copycat, 'background.js'), 'utf8') + '\n// 偷偷加的代码\n');
  const fake = join(dir, 'ext-fake');
  mkdirSync(fake);
  writeFileSync(join(fake, 'manifest.json'), JSON.stringify({ name: 'Free VPN', version: '1.0.0' }));
  const goodId = unpackedExtensionId(good);
  const fakeId = unpackedExtensionId(fake);
  mkdirSync(join(dir, 'browser', 'Default'), { recursive: true });
  const copycatId = unpackedExtensionId(copycat);
  writeFileSync(join(dir, 'browser', 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: { [goodId]: { path: good }, [fakeId]: { path: fake }, [copycatId]: { path: copycat } } } }));
  // 指纹浏览器：每个环境一个 --user-data-dir（<根>/<环境>/Default/Preferences）；也可能直接填一个资料目录（<目录>/Preferences）
  const fp = copyPkg('ext-fp');
  const direct = copyPkg('ext-direct');
  mkdirSync(join(dir, 'fp', 'env7', 'Default'), { recursive: true });
  writeFileSync(join(dir, 'fp', 'env7', 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: { [unpackedExtensionId(fp)]: { path: fp } } } }));
  mkdirSync(join(dir, 'one'), { recursive: true });
  writeFileSync(join(dir, 'one', 'Preferences'), JSON.stringify({ extensions: { settings: { [unpackedExtensionId(direct)]: { path: direct } } } }));
  const sep = process.platform === 'win32' ? ';' : ':';
  const b = await startBridge([], { PR_BROWSER_DATA_DIRS: [join(dir, 'browser'), join(dir, 'fp'), join(dir, 'one')].join(sep) }, []);
  const open = [];
  try {
    const other = await extHandshake(b.port, 'chrome-extension://extbbb', 'i2');
    assert.equal(other.closed, true, '找不到安装目录：第一个连上来的也不认（升级时先连上来的不一定是原来那个）');
    assert.match(other.messages.find((m) => m.type === 'rejected').reason, /trust extbbb/);
    const st = await (await fetch(`http://127.0.0.1:${b.port}/api/status`)).json();
    assert.equal(st.browsers.length, 0);
    assert.deepEqual(st.rejectedExtensions.map((x) => x.id), ['extbbb']);
    const status = (origin) => fetch(`http://127.0.0.1:${b.port}/api/status`, { headers: { origin } }).then((r) => r.status);
    assert.equal(await status('chrome-extension://extbbb'), 403, '没认的扩展也不能走 HTTP');

    const verified = await extHandshake(b.port, 'chrome-extension://' + goodId, 'i3');
    open.push(verified.socket);
    assert.equal(verified.closed, false, '浏览器资料里登记的目录装的是 Page Recorder：认');
    const impostor = await extHandshake(b.port, 'chrome-extension://' + fakeId, 'i4');
    assert.equal(impostor.closed, true, '目录里装的不是 Page Recorder：不认');
    const cat = await extHandshake(b.port, 'chrome-extension://' + copycatId, 'i7');
    assert.equal(cat.closed, true, '照抄名字和文件、改了代码的：内容对不上，不认');
    for (const [d, inst] of [[fp, 'i5'], [direct, 'i6']]) {
      const c = await extHandshake(b.port, 'chrome-extension://' + unpackedExtensionId(d), inst);
      open.push(c.socket);
      assert.equal(c.closed, false, `${d}：环境目录下的 Default、直接给的资料目录也找得到`);
    }

    assert.equal(await status('chrome-extension://' + goodId), 200, '认过的扩展可以走 HTTP');
    const r = spawnSync(process.execPath, [server, 'trust', 'extbbb'], { env: { ...process.env, PR_BRIDGE_DIR: b.stateDir }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await status('chrome-extension://extbbb'), 200, '手动放行后 HTTP 马上认（重读信任文件）');
    const again = await extHandshake(b.port, 'chrome-extension://extbbb', 'i2');
    open.push(again.socket);
    assert.equal(again.closed, false, '手动放行后认');
    assert.equal((await (await fetch(`http://127.0.0.1:${b.port}/api/status`)).json()).browsers.length, 4);
    assert.deepEqual(JSON.parse(readFileSync(join(b.stateDir, 'trusted-extensions.json'), 'utf8')).ids.sort(), [goodId, unpackedExtensionId(fp), unpackedExtensionId(direct), 'extbbb'].sort(), '桥接记的和 trust 写的都在（合并写，不互相覆盖）');
  } finally {
    open.forEach((s) => s.destroy());
    b.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
