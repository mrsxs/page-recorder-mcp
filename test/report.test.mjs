// 数据上报（bridge/report.js）：发件箱、加密发给中心、退避重试、Key 不对停发
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const R = createRequire(import.meta.url)('../bridge/report.js');
const KEY = 'prk_abcdefghij_' + 'a'.repeat(32);
const keyOf = (use) => Buffer.from(crypto.hkdfSync('sha256', KEY, 'page-recorder-report-v1', use, 32));
function openReq(box, p) {
  const raw = Buffer.from(box.data, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf('req'), Buffer.from(box.iv, 'base64'));
  d.setAAD(Buffer.from(p, 'utf8'));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()])).toString());
}
function sealRes(obj, p) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf('res'), iv);
  c.setAAD(Buffer.from(p, 'utf8'));
  return { v: 1, iv: iv.toString('base64'), data: Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(obj))), c.final(), c.getAuthTag()]).toString('base64') };
}
// 按协议实现的假中心：handler(path, 明文) 返回 [状态码, 明文回应或错误体, 错误体要不要封进信封（认证过的错误）]
function fakeCenter(handler) {
  const got = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const box = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(box.kid, 'abcdefghij');
      const msg = openReq(box, req.url);
      assert.ok(Math.abs(msg.ts - Date.now()) < 60000, '每个请求都带 ts');
      got.push({ path: req.url, msg });
      const [status, body, sealed] = handler(req.url, msg);
      res.writeHead(status, { 'content-type': 'application/json' });
      const aad = `${req.url}\n${box.iv}`; // 回应绑定这次请求的 iv
      res.end(JSON.stringify(status === 200 ? sealRes(body, aad) : sealed ? sealRes({ ok: false, ...body }, aad) : body));
    });
  });
  return new Promise((resolve) => {
    const port = 20000 + Math.floor(Math.random() * 10000);
    srv.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${port}`, got, close: () => new Promise((r) => srv.close(r)) }));
  });
}
const accept = (p, msg) => (p === '/api/v1/ingest' ? [200, { ok: true, accepted: msg.records.map((r) => r.id), duplicate: [], rejected: [] }]
  : p === '/api/v1/ping' ? [200, { ok: true, person: '张三', server: '1.0.0' }]
    : [200, { ok: true, platforms: [{ id: 'shein', name: 'SHEIN', hosts: ['shein.com'] }] }]);
const rec = (id, extra = {}) => ({ id, type: 'run', source: 'popup', at: Date.now(), ok: true, data: { n: 1 }, ...extra });
function setup(url) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-report-'));
  if (url) writeFileSync(join(dir, 'report.json'), JSON.stringify({ url, key: KEY }));
  const logs = [];
  const rp = R.createReporter({ dir, version: '9.9.9', machine: 'PC-1', log: (x) => logs.push(x) });
  return { dir, rp, logs, outbox: () => readdirSync(join(dir, 'outbox')).filter((f) => f.endsWith('.json')), done: () => { rp.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test('上报：记录落到发件箱，补上电脑名、桥接版本、浏览器，发给中心后删掉', async () => {
  const c = await fakeCenter(accept);
  const s = setup(c.url);
  try {
    assert.deepEqual(s.rp.enqueue([rec('a1'), rec('a2', { browser: { label: '自己填的' }, at: -5 }), { id: '../bad' }, null], { profile: '店铺B', instanceId: 'i1' }), { queued: 2 });
    assert.equal(s.outbox().length, 2);
    await s.rp.flush();
    const ingest = c.got.filter((x) => x.path === '/api/v1/ingest');
    assert.equal(ingest.length, 1);
    assert.deepEqual(ingest[0].msg.records.map((r) => r.id), ['a1', 'a2']);
    const r = ingest[0].msg.records[0];
    assert.equal(r.machine, 'PC-1');
    assert.equal(r.client.bridge, '9.9.9');
    assert.deepEqual(r.browser, { label: '店铺B', instanceId: 'i1' });
    assert.deepEqual(ingest[0].msg.records[1].browser, { label: '自己填的', instanceId: 'i1' }, '空的 instanceId 补上，填了的不动');
    assert.equal(s.outbox().length, 0);
    assert.equal(s.rp.status().sent, 2);
    assert.equal(s.rp.status().queued, 0);
  } finally { s.done(); await c.close(); }
});

test('上报：中心连不上时留在发件箱，记下原因；中心恢复后补发，中心回 duplicate 的也删掉', async () => {
  const s = setup('http://127.0.0.1:19999'); // 没人监听
  try {
    s.rp.enqueue([rec('b1')]);
    await s.rp.flush();
    const st = s.rp.status();
    assert.equal(st.queued, 1);
    assert.match(st.lastError, /拒绝连接|连不上/);
    assert.ok(st.nextAt > Date.now(), '退避重试');
    assert.equal(st.blocked, '');
    const c = await fakeCenter((p, msg) => (p === '/api/v1/ingest' ? [200, { ok: true, accepted: [], duplicate: msg.records.map((r) => r.id), rejected: [] }] : accept(p, msg)));
    try {
      await s.rp.setConfig({ url: c.url });
      await s.rp.flush();
      assert.equal(s.rp.status().queued, 0);
      assert.equal(s.rp.status().lastError, '');
    } finally { await c.close(); }
  } finally { s.done(); }
});

test('上报：中心（认证过的回应）说 Key 停用了就停发，改了配置再发；解不开的 400、401 只退避不停发', async () => {
  let mode = 401;
  const c = await fakeCenter((p, msg) => (mode === 401 ? [401, { error: 'revoked', message: '已停用' }, true] : mode === 400 ? [400, { error: 'bad_envelope' }] : mode === 'fake401' ? [401, { error: 'revoked' }] : accept(p, msg)));
  const s = setup(c.url);
  try {
    s.rp.enqueue([rec('c1')]);
    await s.rp.flush();
    assert.match(s.rp.status().blocked, /停用/);
    const n = c.got.length;
    await s.rp.flush();
    assert.equal(c.got.length, n, '停发：不再去问中心');
    mode = 400;
    const r = await s.rp.setConfig({ key: KEY });
    assert.equal(r.test.ok, false);
    assert.match(r.test.error, /解不开/);
    assert.equal(r.blocked, '', '没认证的 400 可能是别人冒充的：不停发');
    mode = 'fake401';
    await s.rp.setConfig({ url: c.url });
    s.rp.enqueue([rec('c2')]);
    await s.rp.flush();
    assert.equal(s.rp.status().blocked, '', '没认证的 401 也不停发');
    assert.ok(s.rp.status().nextAt > Date.now(), '退避重试');
    mode = 200;
    const ok = await s.rp.setConfig({ url: c.url, key: KEY });
    assert.deepEqual(ok.test, { ok: true, person: '张三' });
    assert.equal(ok.person, '张三');
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 0);
    assert.deepEqual(s.rp.status().platforms.map((x) => x.id), ['shein'], '试通后顺手拿平台规则');
  } finally { s.done(); await c.close(); }
});

test('上报：一次太多（413）就拆小；单条还是太大就丢掉并记日志；rejected 的不再重发', async () => {
  const c = await fakeCenter((p, msg) => {
    if (p !== '/api/v1/ingest') return accept(p, msg);
    if (msg.records.some((r) => r.id === 'huge')) return [413, { error: 'too_large' }, msg.records.length === 1];
    if (msg.records.length > 1) return [413, { error: 'too_large' }];
    return [200, { ok: true, accepted: msg.records.filter((r) => r.id !== 'x2').map((r) => r.id), duplicate: [], rejected: msg.records.filter((r) => r.id === 'x2').map((r) => ({ id: r.id, error: 'type 不对' })) }];
  });
  const s = setup(c.url);
  try {
    s.rp.enqueue([rec('x1', { at: 1 }), rec('x2', { at: 2 }), rec('huge', { at: 3 }), rec('x3', { at: 4 })]);
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 0);
    assert.ok(s.logs.some((l) => /太大.*huge/.test(l)));
    assert.ok(s.logs.some((l) => /没收这条记录（x2）/.test(l)));
    const sent = c.got.filter((x) => x.path === '/api/v1/ingest' && x.msg.records.length === 1).map((x) => x.msg.records[0].id);
    assert.deepEqual(sent.filter((id) => id !== 'huge'), ['x1', 'x2', 'x3'], '按时间顺序一条条发');
  } finally { s.done(); await c.close(); }
});

test('上报：没填 Key 时只排队不发；配置文件只给自己读；地址和 Key 格式不对报中文错误', async () => {
  const s = setup();
  try {
    s.rp.enqueue([rec('d1')]);
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 1);
    assert.equal(s.rp.status().keySet, false);
    assert.equal(s.rp.status().url, R.DEFAULT_URL);
    await assert.rejects(s.rp.setConfig({ key: 'abc' }), /prk_/);
    await assert.rejects(s.rp.setConfig({ url: 'ftp://x' }), /http/);
    const r = await s.rp.setConfig({ url: '10.0.0.5:8080/admin?x=1', key: '' });
    assert.equal(r.url, 'http://10.0.0.5:8080');
    assert.equal(r.test, null);
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      assert.equal(statSync(join(s.dir, 'report.json')).mode & 0o777, 0o600);
    }
    assert.ok(!readFileSync(join(s.dir, 'report.json'), 'utf8').includes('prk_'));
  } finally { s.done(); }
});

test('上报：另一个桥接进程正在发（拿着锁）就不发；锁太久没更新、持锁的进程没了都算过期', async () => {
  const c = await fakeCenter(accept);
  const s = setup(c.url);
  try {
    s.rp.enqueue([rec('e1')]);
    const lock = join(s.dir, 'outbox', '.lock');
    writeFileSync(lock, String(process.ppid)); // 活着的另一个进程
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 1);
    const { utimesSync } = await import('node:fs');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lock, old, old);
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 0);
    s.rp.enqueue([rec('e2')]);
    writeFileSync(lock, '999999'); // 已经退出的进程留下的
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 0);
  } finally { s.done(); await c.close(); }
});

test('上报：换成别人的 Key 时，旧 Key 名下没发的先放着不发；换回来接着发。中心回 413 的单条挪到旁边不删', async () => {
  const KEY2 = 'prk_zzzzzzzzzz_' + 'b'.repeat(32);
  const s = setup('http://127.0.0.1:19999');
  try {
    s.rp.enqueue([rec('h1'), rec('h2')]);
    await s.rp.flush(); // 连不上
    const r = await s.rp.setConfig({ key: KEY2 });
    assert.equal(r.queued, 0);
    assert.equal(r.parked, 2);
    assert.ok(readdirSync(join(s.dir, 'outbox', 'held-abcdefghij')).length === 2);
    s.rp.enqueue([rec('h3')]);
    const back = await s.rp.setConfig({ key: KEY });
    assert.equal(back.queued, 2, '换回原来的 Key：它名下的挪回来');
    assert.equal(back.parked, 1, '第二个 Key 期间产生的归第二个 Key，先放着');
  } finally { s.done(); }
  let sealed413 = false;
  const c = await fakeCenter((p, msg) => (p === '/api/v1/ingest' ? [413, { error: 'too_large' }, sealed413] : accept(p, msg)));
  const s2 = setup(c.url);
  try {
    s2.rp.enqueue([rec('big1')]);
    await s2.rp.flush();
    assert.equal(s2.rp.status().queued, 1, '没认证的 413（可能是冒充的）：单条不挪走，退避重试');
    sealed413 = true;
    await s2.rp.setConfig({ url: c.url }); // 清掉退避
    await s2.rp.flush();
    assert.equal(s2.rp.status().queued, 0);
    assert.equal(s2.rp.status().parked, 1);
    assert.deepEqual(readdirSync(join(s2.dir, 'outbox', 'oversize')).length, 1);
    // 发件箱里 id 不合法的文件：隔离到 bad/，不打转
    writeFileSync(join(s2.dir, 'outbox', '000000000000001-x.json'), JSON.stringify({ id: 123, type: 'run' }));
    s2.rp.enqueue([rec('ok1')]);
    sealed413 = false;
    await s2.rp.flush();
    assert.equal(readdirSync(join(s2.dir, 'outbox', 'bad')).length, 1);
  } finally { s2.done(); await c.close(); }
});

test('上报：退避期间新来的记录不提前发', async () => {
  const s = setup('http://127.0.0.1:19999');
  try {
    s.rp.enqueue([rec('w1')]);
    await s.rp.flush();
    const next = s.rp.status().nextAt;
    assert.ok(next > Date.now() + 20000);
    s.rp.enqueue([rec('w2')]);
    await s.rp.flush(); // 手动调也不发：还没到点
    assert.equal(s.rp.status().nextAt, next);
    assert.equal(s.rp.status().queued, 2);
  } finally { s.done(); }
});

test('上报：旧回应换到新请求上解不开（回应绑定请求 iv），不删文件；认证过的错误代码和状态码对不上，不按它停发', async () => {
  let saved = null;
  let mode = 'replay';
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const box = JSON.parse(Buffer.concat(chunks).toString());
      const msg = openReq(box, req.url);
      if (req.url !== '/api/v1/ingest') { res.writeHead(200); res.end(JSON.stringify(sealRes(accept(req.url, msg)[1], `${req.url}\n${box.iv}`))); return; }
      if (mode === 'replay') {
        // 第一次：正常回成功并记下来；之后：把第一次的回应原样回给新请求
        if (!saved) saved = sealRes({ ok: true, accepted: msg.records.map((r) => r.id), duplicate: [], rejected: [] }, `${req.url}\n${box.iv}`);
        res.writeHead(200); res.end(JSON.stringify(saved)); return;
      }
      // 401 里写的不是 revoked
      res.writeHead(401); res.end(JSON.stringify(sealRes({ ok: false, error: 'busy', message: 'x' }, `${req.url}\n${box.iv}`)));
    });
  });
  const port = 20000 + Math.floor(Math.random() * 10000);
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  const s = setup(`http://127.0.0.1:${port}`);
  try {
    s.rp.enqueue([rec('r1')]);
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 0, '第一次正常');
    s.rp.enqueue([rec('r2')]);
    await s.rp.setConfig({ url: `http://127.0.0.1:${port}` });
    await s.rp.flush();
    assert.equal(s.rp.status().queued, 1, '旧回应解不开：r2 留着');
    assert.match(s.rp.status().lastError, /解不开/);
    mode = 'mismatch';
    await s.rp.setConfig({ url: `http://127.0.0.1:${port}` });
    await s.rp.flush();
    assert.equal(s.rp.status().blocked, '', '代码对不上：不停发');
    assert.equal(s.rp.status().queued, 1);
  } finally { s.done(); await new Promise((r) => srv.close(r)); }
});
