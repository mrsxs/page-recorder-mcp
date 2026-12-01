// 给桥接的三个接口：ping 认人、config、ingest 去重和 rejected；AAD 绑路径、ts、防重放；
// 认证前的错误（明文、kid 不存在和 secret 不对一模一样）、认证后的错误（封进信封）；停用、超大、太忙、断开
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startCenter, login, admin, personWithKey, send, ingest, post, rawRequest, sealReq, openRes, rec, centerNow, resAad } from './helpers.mjs';

const { RevokedError } = createRequire(import.meta.url)('../lib/store.js');
const { version: VERSION } = createRequire(import.meta.url)('../package.json');

let c;
let zhang;
before(async () => {
  c = await startCenter();
  await login(c);
  zhang = await personWithKey(c, '张三');
});
after(() => c.stop());

const PING = '/api/v1/ping';
const INGEST = '/api/v1/ingest';
const waitClosed = (socket, ms = 3000) => new Promise((resolve) => {
  if (!socket || socket.destroyed) return resolve(true);
  const t = setTimeout(() => resolve(false), ms);
  socket.once('close', () => { clearTimeout(t); resolve(true); });
});

test('ping：按 Key 认出人员，回服务端版本；回应用 res 密钥 + 同一路径封；Key 的最后使用时间、地址记下来', async () => {
  const r = await send(c, PING, zhang.key);
  assert.equal(r.status, 200);
  assert.equal('kid' in r.json, false);
  assert.deepEqual(r.msg, { ok: true, person: '张三', server: VERSION });
  assert.throws(() => openRes(zhang.key, r.json, resAad(PING, r.box), 'req'));
  assert.throws(() => openRes(zhang.key, r.json, resAad('/api/v1/config', r.box)));
  assert.throws(() => openRes(zhang.key, r.json, PING), '回应绑定了这次请求的 iv：只用路径解不开');
  assert.throws(() => openRes(zhang.key, r.json, resAad(PING, sealReq(zhang.key, PING, { ts: 1 }))), '换成别的请求的 iv 也解不开');
  const k = (await admin(c, 'GET', '/admin/api/persons')).json.persons.find((p) => p.name === '张三').keys[0];
  assert.ok(k.last_used_at > Date.now() - 60000);
  assert.equal(k.last_ip, '127.0.0.1');
});

test('config：发平台规则（首次启动写入的默认规则）', async () => {
  const r = await send(c, '/api/v1/config', zhang.key);
  assert.equal(r.status, 200);
  const byId = Object.fromEntries(r.msg.platforms.map((p) => [p.id, p]));
  assert.equal(r.msg.platforms.length, 13);
  assert.deepEqual(byId.shein.hosts, ['shein.com', 'sheincorp.cn', 'sheincorp.com', 'geiwohuo.com']);
  assert.deepEqual(byId.temu.hosts, ['temu.com', 'kuajingmaihuo.com']);
  assert.equal(byId.amazon.hosts.length, 8);
  for (const id of ['1688', 'taobao', 'pinduoduo', 'aliexpress', 'tiktok', 'shopee', 'lazada', 'ozon', 'walmart', 'ebay']) assert.ok(byId[id], id);
});

test('ingest：新的收下，重复的（同批、之前收过）回 duplicate，格式不对的进 rejected，不影响别的', async () => {
  const a = rec();
  const b = rec({ type: 'script', source: 'recording', data: { steps: [1, 2] } });
  const first = await ingest(c, zhang.key, [a, b]);
  assert.equal(first.status, 200);
  assert.deepEqual(first.msg, { ok: true, accepted: [a.id, b.id], duplicate: [], rejected: [] });

  const fresh = rec();
  const bad = [
    { ...rec(), at: '2025-01-01' },
    { ...rec(), ok: 'yes' },
    { ...rec(), browser: ['x'] },
    { ...rec(), durationMs: '12' },
    { ...rec(), type: 'other' },
    { ...rec(), script: { name: 123 } },
    { id: 'no-type' },
    { type: 'run' },
    'not an object',
  ];
  const second = await ingest(c, zhang.key, [a, fresh, fresh, ...bad]);
  assert.equal(second.status, 200);
  assert.deepEqual(second.msg.accepted, [fresh.id]);
  assert.deepEqual(second.msg.duplicate.sort(), [a.id, fresh.id].sort());
  assert.equal(second.msg.rejected.length, bad.length);
  assert.deepEqual(second.msg.rejected.slice(0, 7).map((x) => x.id), bad.slice(0, 7).map((x) => x.id));
  assert.equal(second.msg.rejected[7].id, null);
  assert.equal(second.msg.rejected[8].id, null);
  assert.match(second.msg.rejected[0].error, /at/);
  assert.match(second.msg.rejected[4].error, /type/);
  assert.equal(second.msg.accepted.length + second.msg.duplicate.length + second.msg.rejected.length, 3 + bad.length);

  const again = await ingest(c, zhang.key, [a, b]);
  assert.deepEqual(again.msg, { ok: true, accepted: [], duplicate: [a.id, b.id], rejected: [] });
});

test('ingest：只有 type 的也收，缺的存空；at 存客户端时间、另存收到时间；完整记录原样保存', async () => {
  const bare = { id: 'bare-1', type: 'requests' };
  const old = rec({ at: 1764480000000, extra: { 未知字段: true } });
  const r = await ingest(c, zhang.key, [bare, old]);
  assert.deepEqual(r.msg.accepted, ['bare-1', old.id]);

  const list = (await admin(c, 'GET', '/admin/api/records?size=200')).json.items;
  const row = list.find((x) => x.id === 'bare-1');
  assert.equal(row.at, null);
  assert.equal(row.platform, '');
  assert.equal(row.ok, null);
  assert.equal(row.person, '张三');
  assert.ok(Math.abs(row.received_at - Date.now()) < 60000);
  assert.equal(row.t, row.received_at);
  const o = list.find((x) => x.id === old.id);
  assert.equal(o.at, 1764480000000);
  assert.equal(o.t, 1764480000000);
  const d = (await admin(c, 'GET', `/admin/api/records/${o.n}`)).json;
  assert.deepEqual(d.record, old);
  assert.equal(d.meta.kid, zhang.kid);
});

test('at 不在合理范围（≤0、一年以后、超出 Date 范围）当成没填，用收到时间；durationMs 超出安全整数、负数存空；记录照收', async () => {
  const items = [
    rec({ id: 'at-zero', at: 0 }),
    rec({ id: 'at-neg', at: -5 }),
    rec({ id: 'at-future', at: Date.now() + 2 * 365 * 86400000 }),
    rec({ id: 'at-huge', at: 9e15 }),
    rec({ id: 'dur-huge', durationMs: 1e300 }),
    rec({ id: 'dur-neg', durationMs: -1 }),
  ];
  const r = await ingest(c, zhang.key, items);
  assert.deepEqual(r.msg.accepted, items.map((x) => x.id));
  const list = (await admin(c, 'GET', '/admin/api/records?size=200')).json.items;
  for (const id of ['at-zero', 'at-neg', 'at-future', 'at-huge']) {
    const row = list.find((x) => x.id === id);
    assert.equal(row.at, null, id);
    assert.equal(row.t, row.received_at, id);
  }
  assert.equal(list.find((x) => x.id === 'dur-huge').duration_ms, null);
  assert.equal(list.find((x) => x.id === 'dur-neg').duration_ms, null);
});

test('AAD 绑定路径：ping 的信封发到 config、ingest 上 → 400 bad_envelope（明文）', async () => {
  const box = JSON.stringify(sealReq(zhang.key, PING, { ts: Date.now() }));
  for (const p of ['/api/v1/config', INGEST]) {
    const r = await post(c.base, p, box);
    assert.equal(r.status, 400, p);
    assert.equal(r.json.error, 'bad_envelope');
  }
  assert.equal((await post(c.base, PING, box)).status, 200);
});

test('ts：缺了、不是数字、和中心差超过 24 小时 → 422 stale（封好的）；差 23 小时照常', async () => {
  for (const ts of [undefined, '1', Date.now() - 25 * 3600000, Date.now() + 25 * 3600000, 1]) {
    const r = await send(c, PING, zhang.key, { ts });
    assert.equal(r.status, 422, String(ts));
    assert.equal(r.msg.ok, false);
    assert.equal(r.msg.error, 'stale');
  }
  assert.equal((await send(c, PING, zhang.key, { ts: Date.now() - 23 * 3600000 })).status, 200);
  // ingest 也要 ts
  const r = await send(c, INGEST, zhang.key, { ts: undefined, records: [rec()] });
  assert.equal(r.msg.error, 'stale');
});

test('防重放：同一个信封原样再发 → 409 replay（封好的）；重新封一个（新 iv）照常', async () => {
  const box = JSON.stringify(sealReq(zhang.key, INGEST, { ts: Date.now(), records: [rec()] }));
  const first = await post(c.base, INGEST, box);
  assert.equal(first.status, 200);
  const again = await post(c.base, INGEST, box);
  assert.equal(again.status, 409);
  assert.deepEqual(openRes(zhang.key, again.json, resAad(INGEST, box)).error, 'replay');
  assert.equal((await send(c, INGEST, zhang.key, { records: [] })).status, 200);
});

test('认证前：kid 不存在和 kid 对但 secret 不对，回应一模一样（状态码、头、回应体）；都是明文 400', async () => {
  const unknown = await send(c, PING, 'prk_zzzzzzzzzz_' + 'a'.repeat(32));
  const wrong = await send(c, PING, `prk_${zhang.kid}_${'a'.repeat(32)}`);
  assert.equal(unknown.status, 400);
  assert.equal(wrong.status, 400);
  assert.equal(unknown.text, wrong.text);
  assert.equal(unknown.json.error, 'bad_envelope');
  assert.equal(unknown.msg, undefined); // 明文，不是信封
  for (const h of ['content-type', 'content-length']) assert.equal(unknown.headers.get(h), wrong.headers.get(h), h);

  for (const body of ['not json', '{}', JSON.stringify({ ...sealReq(zhang.key, PING, { ts: 1 }), v: 2 })]) {
    const r = await post(c.base, PING, body);
    assert.equal(r.status, 400, body);
    assert.equal(r.text, unknown.text);
  }
});

test('认证后：解得开但 gzip 坏、JSON 坏、不是对象、records 不是列表 → 422 bad_request，回应是封好的信封', async () => {
  const cases = [
    sealReq(zhang.key, INGEST, null, { plain: Buffer.from('not gzip at all') }),
    sealReq(zhang.key, INGEST, null, { plain: (await import('node:zlib')).gzipSync('{not json') }),
  ];
  for (const box of cases) {
    const r = await post(c.base, INGEST, JSON.stringify(box));
    assert.equal(r.status, 422);
    assert.equal('error' in r.json, false); // 不是明文错误
    const m = openRes(zhang.key, r.json, resAad(INGEST, box));
    assert.deepEqual([m.ok, m.error], [false, 'bad_request']);
    assert.equal(typeof m.message, 'string');
  }
  for (const msg of [{ records: 'x' }, { records: { a: 1 } }]) {
    const r = await send(c, INGEST, zhang.key, msg);
    assert.equal(r.status, 422);
    assert.equal(r.msg.error, 'bad_request');
  }
  const arrBox = sealReq(zhang.key, PING, [1, 2]);
  const arr = await post(c.base, PING, JSON.stringify(arrBox));
  assert.equal(arr.status, 422);
  assert.equal(openRes(zhang.key, arr.json, resAad(PING, arrBox)).error, 'bad_request');
});

test('一次超过 1000 条 → 422 bad_request（封好的），一条都不收；正好 1000 条照收', async () => {
  const many = Array.from({ length: 1001 }, (_, i) => ({ id: `many-${i}`, type: 'run' }));
  const r = await ingest(c, zhang.key, many);
  assert.equal(r.status, 422);
  assert.equal(r.msg.error, 'bad_request');
  assert.match(r.msg.message, /1000/);
  const okR = await ingest(c, zhang.key, many.slice(0, 1000));
  assert.equal(okR.status, 200);
  assert.equal(okR.msg.accepted.length, 1000);
});

test('停用的 Key：校验通过后立刻 401 revoked（封好的），不再解压（明文是坏 gzip 也一样回 401）', async () => {
  const li = await personWithKey(c, '李四');
  const second = (await admin(c, 'POST', `/admin/api/persons/${li.id}/keys`)).json;
  assert.equal((await send(c, PING, li.key)).status, 200);
  assert.equal((await admin(c, 'POST', `/admin/api/keys/${li.kid}/revoke`)).status, 200);
  for (const p of [PING, '/api/v1/config', INGEST]) {
    const r = await send(c, p, li.key, p === INGEST ? { records: [rec()] } : {});
    assert.equal(r.status, 401, p);
    assert.equal(r.msg.error, 'revoked');
  }
  const garbageBox = sealReq(li.key, INGEST, null, { plain: Buffer.from('not gzip') });
  const garbage = await post(c.base, INGEST, JSON.stringify(garbageBox));
  assert.equal(garbage.status, 401);
  assert.equal(openRes(li.key, garbage.json, resAad(INGEST, garbageBox)).error, 'revoked');
  assert.equal((await send(c, PING, second.key)).msg.person, '李四'); // 同一个人的其他 Key 照常
});

test('写库时再查一次：处理到一半 Key 被停用，整批不写', async () => {
  const wang = await personWithKey(c, '王五');
  const { store } = c.app;
  await admin(c, 'POST', `/admin/api/keys/${wang.kid}/revoke`);
  const item = { id: 'race-1', meta: { type: 'run', source: '', at: null, machine: '', browser_label: '', browser_id: '', ext_version: '', bridge_version: '', platform: '', store: '', script_id: '', script_name: '', url: '', mode: '', api: '', ok: null, error: '', duration_ms: null, truncated: 0 }, size: 2, gz: Buffer.from('x'), text: '' };
  assert.throws(() => store.insertRecords([item], { personId: wang.id, kid: wang.kid, receivedAt: Date.now() }), RevokedError);
  assert.equal(store.hasRecord('race-1'), false);
});

test('请求体超过 64 MB → 413 too_large（明文），回完很快断开连接', async () => {
  const declared = await rawRequest(c.port, INGEST, {
    headers: { 'content-type': 'application/json', 'content-length': String(64 * 1024 * 1024 + 1) },
    write: (req) => req.write('{'),
  });
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error, 'too_large');
  assert.equal(declared.headers.connection, 'close');
  assert.ok(await waitClosed(declared.socket), '连接应该很快被关掉');

  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const streamed = await rawRequest(c.port, INGEST, {
    headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    write: (req) => {
      let n = 0;
      const pump = () => {
        while (n < 66) {
          n++;
          if (!req.write(chunk)) { req.once('drain', pump); return; }
        }
        req.end();
      };
      pump();
    },
  });
  assert.equal(streamed.status, 413);
  assert.equal(streamed.json.error, 'too_large');
  assert.ok(await waitClosed(streamed.socket));
  assert.equal((await send(c, PING, zhang.key)).status, 200);
});

test('不是 POST → 405；没有的接口 → 404', async () => {
  assert.equal((await fetch(`${c.base}${PING}`)).status, 405);
  assert.equal((await post(c.base, '/api/v1/nothing', '{}')).status, 404);
});

test('限额：解压后超了 → 413（封好的）；单条超了 → 这条进 rejected；收包太忙 → 429 明文；处理太忙、预算不够 → 429 封好的', async () => {
  const d = await startCenter({ limits: { maxPlain: 4096, maxRecord: 1500 } });
  try {
    await login(d);
    const p = await personWithKey(d, '限额');
    const big = await ingest(d, p.key, [rec({ data: { s: 'x'.repeat(10000) } })]);
    assert.equal(big.status, 413);
    assert.equal(big.msg.error, 'too_large');
    const one = await ingest(d, p.key, [rec({ id: 'small' }), rec({ id: 'large', data: { s: 'y'.repeat(2000) } })]);
    assert.deepEqual(one.msg.accepted, ['small']);
    assert.equal(one.msg.rejected[0].id, 'large');
    assert.match(one.msg.rejected[0].error, /MB/);
  } finally { await d.stop(); }

  const e = await startCenter({ limits: { maxReceiving: 0 } });
  try {
    await login(e);
    const p = await personWithKey(e, '忙');
    const r = await send(e, PING, p.key);
    assert.equal(r.status, 429);
    assert.equal(r.json.error, 'busy');
    assert.equal(r.msg, undefined);
  } finally { await e.stop(); }

  for (const limits of [{ maxProcessing: 0 }, { plainBudget: 10 }]) {
    const f = await startCenter({ limits });
    try {
      await login(f);
      const p = await personWithKey(f, '忙');
      const r = await ingest(f, p.key, [rec()]);
      assert.equal(r.status, 429, JSON.stringify(limits));
      assert.equal(r.msg.error, 'busy');
    } finally { await f.stop(); }
  }
});

test('请求体没发完就断开、太久没数据：不回应直接断开，收包名额还回来，后面的请求照常', async () => {
  const d = await startCenter({ limits: { maxReceiving: 1, idleMs: 200 } });
  try {
    await login(d);
    const p = await personWithKey(d, '断开');
    for (let i = 0; i < 3; i++) {
      const r = await rawRequest(d.port, PING, {
        headers: { 'content-type': 'application/json', 'content-length': '1000' },
        write: (req) => { req.write('{"v":1'); setTimeout(() => req.destroy(), 50); },
      });
      assert.equal(r.status, 0);
    }
    const t0 = Date.now();
    const idle = await rawRequest(d.port, PING, {
      headers: { 'content-type': 'application/json', 'content-length': '1000' },
      write: (req) => req.write('{"v":1'),
    });
    assert.equal(idle.status, 0); // 没有回应，连接被断开
    assert.ok(Date.now() - t0 < 3000);
    assert.equal((await send(d, PING, p.key)).status, 200);
    assert.equal(d.logs.some((l) => /出错/.test(l)), false, d.logs.join('\n'));
  } finally { await d.stop(); }
});

test('ts 跟着中心时钟：时钟拨了以后用中心时间封的照常', async () => {
  c.clock.offset = 3 * 86400000;
  try {
    const r = await send(c, PING, zhang.key, { ts: centerNow(c) });
    assert.equal(r.status, 200);
    assert.equal((await send(c, PING, zhang.key, { ts: Date.now() })).msg.error, 'stale');
  } finally { c.clock.offset = 0; }
});
