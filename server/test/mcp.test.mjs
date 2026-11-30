// MCP 接口：Bearer API Key 认证；普通 Key 只看得到自己名下的数据，管理员 Key 全部 + 管人员、Key、设置
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { startCenter, login, admin, personWithKey, ingest, rec, rawRequest } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { openStore } = require('../lib/store.js');

const USER_TOOLS = ['whoami', 'list_records', 'get_record', 'export_records', 'get_filter_options', 'get_stats'];
const ADMIN_TOOLS = [...USER_TOOLS, 'list_persons', 'create_person', 'issue_key', 'revoke_key', 'set_key_role', 'get_settings',
  'set_retention', 'add_platform', 'update_platform', 'delete_platform', 'set_platforms'];

async function mcp(c, key, body, headers = {}) {
  const r = await fetch(`${c.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 202 没有内容 */ }
  return { status: r.status, headers: r.headers, json };
}
let rid = 0;
async function call(c, key, name, args = {}) {
  const r = await mcp(c, key, { jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const res = r.json.result;
  const text = res.content[0].text;
  return { isError: !!res.isError, text, data: res.isError ? null : JSON.parse(text), content: res.content };
}
async function adminKey(c, name) {
  const p = await admin(c, 'POST', '/admin/api/persons', { name });
  const k = await admin(c, 'POST', `/admin/api/persons/${p.json.person.id}/keys`, { role: 'admin' });
  assert.equal(k.json.role, 'admin');
  return { id: p.json.person.id, key: k.json.key, kid: k.json.kid };
}
async function setup() {
  const c = await startCenter();
  await login(c);
  return c;
}

test('认证：不带 Key、Key 不对、停用了都 401（带 WWW-Authenticate）；只收 POST；网页里发来的 403', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '甲');
    const init = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const none = await mcp(c, null, init);
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), /^Bearer/);
    assert.equal((await mcp(c, `prk_${a.kid}_${'a'.repeat(32)}`, init)).status, 401);
    assert.equal((await mcp(c, 'not-a-key', init)).status, 401);
    assert.equal((await mcp(c, a.key, init)).status, 200);
    assert.equal((await fetch(`${c.base}/mcp`, { headers: { authorization: `Bearer ${a.key}` } })).status, 405);
    assert.equal((await mcp(c, a.key, init, { origin: 'http://evil.test' })).status, 403);
    assert.equal((await mcp(c, a.key, init, { origin: c.base })).status, 200); // 同一个地址的可以
    await admin(c, 'POST', `/admin/api/keys/${a.kid}/revoke`);
    assert.equal((await mcp(c, a.key, init)).status, 401);
    // 用过就记最后使用时间
    const persons = (await admin(c, 'GET', '/admin/api/persons')).json.persons;
    assert.ok(persons.find((p) => p.name === '甲').keys[0].last_used_at);
  } finally {
    await c.stop();
  }
});

test('Key 连错 5 次就锁这个地址：之后对的 Key 也先 429（和后台登录分开算）', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '乙');
    const bad = `prk_${a.kid}_${'b'.repeat(32)}`;
    for (let i = 0; i < 5; i++) assert.equal((await mcp(c, bad, { jsonrpc: '2.0', id: i, method: 'ping' })).status, 401);
    assert.equal((await mcp(c, a.key, { jsonrpc: '2.0', id: 9, method: 'ping' })).status, 429);
    assert.equal((await admin(c, 'GET', '/admin/api/persons')).status, 200); // 后台不受影响
  } finally {
    await c.stop();
  }
});

test('握手、工具列表：普通 Key 只有查看的工具，管理员 Key 全部；普通 Key 调管理员工具报错；通知回 202，批量按顺序回', async () => {
  const c = await setup();
  try {
    const u = await personWithKey(c, '丙');
    const ad = await adminKey(c, '管理员甲');
    const init = await mcp(c, u.key, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    assert.equal(init.json.result.serverInfo.name, 'page-recorder-center');
    assert.match(init.json.result.instructions, /「丙」的普通 Key/);
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } })).json.result.protocolVersion, '2025-11-25');

    const names = async (key) => (await mcp(c, key, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).json.result.tools.map((t) => t.name);
    assert.deepEqual(await names(u.key), USER_TOOLS);
    assert.deepEqual(await names(ad.key), ADMIN_TOOLS);
    // 普通 Key 调管理员工具、调没有的工具：协议错误 -32602（和不在 tools/list 里的一样）
    const denied = await mcp(c, u.key, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'create_person', arguments: { name: '冒充' } } });
    assert.equal(denied.json.error.code, -32602);
    assert.match(denied.json.error.message, /要管理员 Key/);
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).json.error.code, -32602);
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'whoami', arguments: [1] } })).json.error.code, -32602);
    // 不是 JSON-RPC 2.0 的、method 不是文字的：-32600
    assert.equal((await mcp(c, u.key, { id: 8, method: 'ping' })).json.error.code, -32600);
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 9, method: 5 })).json.error.code, -32600);
    // 没有 id 的 tools/call 是通知：不回，也不执行
    assert.equal((await mcp(c, ad.key, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_person', arguments: { name: '通知建的' } } })).status, 202);
    assert.equal((await admin(c, 'GET', '/admin/api/persons')).json.persons.some((p) => p.name === '通知建的'), false);
    // 客户端发来的回应：收下不回
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 10, result: {} })).status, 202);
    // 协议版本头：支持的照常，不支持的 400
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 11, method: 'ping' }, { 'mcp-protocol-version': '2025-06-18' })).status, 200);
    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', id: 12, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' })).status, 400);

    assert.equal((await mcp(c, u.key, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const batch = await mcp(c, u.key, [{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 'b', method: 'nope' }]);
    assert.deepEqual(batch.json.map((x) => x.id), ['a', 'b']);
    assert.equal(batch.json[1].error.code, -32601);
    assert.equal((await mcp(c, u.key, '{bad json')).json.error.code, -32700);
    assert.equal((await call(c, ad.key, 'whoami')).data.role, 'admin');
  } finally {
    await c.stop();
  }
});

test('普通 Key 只看得到自己名下的：列表、详情、导出、统计、筛选选项；指定别人报错。管理员看全部', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '阿一');
    const b = await personWithKey(c, '阿二');
    const ad = await adminKey(c, '老板');
    await ingest(c, a.key, [rec({ id: 'a-1', store: 'A店' }), rec({ id: 'a-2', store: 'A店', platform: 'temu', ok: false, error: '超时' })]);
    await ingest(c, b.key, [rec({ id: 'b-1', store: 'B店', data: { note: '阿二的秘密数据' } })]);

    const mine = (await call(c, a.key, 'list_records')).data;
    assert.equal(mine.total, 2);
    assert.ok(mine.items.every((x) => x.person === '阿一'));
    assert.ok(mine.items[0].time);
    assert.equal((await call(c, a.key, 'list_records', { person: '阿一' })).data.total, 2);
    assert.match((await call(c, a.key, 'list_records', { person: '阿二' })).text, /只能看自己/);
    assert.match((await call(c, a.key, 'list_records', { person: String(b.id) })).text, /只能看自己/);
    assert.equal((await call(c, a.key, 'list_records', { q: '秘密' })).data.total, 0);
    assert.equal((await call(c, a.key, 'list_records', { ok: false })).data.total, 1);

    const all = (await call(c, ad.key, 'list_records', { size: 10 })).data;
    assert.equal(all.total, 3);
    const bN = all.items.find((x) => x.id === 'b-1').n;
    const other = await call(c, a.key, 'get_record', { n: bN });
    assert.equal(other.isError, true);
    assert.match(other.text, /没有这条记录/);
    assert.equal((await call(c, a.key, 'get_record', { id: 'b-1' })).isError, true);
    const own = (await call(c, a.key, 'get_record', { id: 'a-1' })).data;
    assert.equal(own.record.id, 'a-1');
    assert.equal(own.meta.person, '阿一');
    assert.equal((await call(c, ad.key, 'get_record', { n: bN })).data.record.data.note, '阿二的秘密数据');
    assert.equal((await call(c, ad.key, 'list_records', { person: '阿二' })).data.total, 1);
    assert.match((await call(c, ad.key, 'list_records', { person: '没这人' })).text, /没有叫「没这人」的人员/);

    const csv = await call(c, a.key, 'export_records');
    assert.equal(JSON.parse(csv.content[0].text).rows, 2);
    assert.doesNotMatch(csv.content[1].text, /B店/);
    const st = (await call(c, a.key, 'get_stats')).data;
    assert.equal(st.total.count, 2);
    assert.equal(st.disk, undefined);
    assert.deepEqual(st.byPerson.map((x) => x.name), ['阿一']);
    assert.equal((await call(c, ad.key, 'get_stats')).data.total.count, 3);
    const opt = (await call(c, a.key, 'get_filter_options')).data;
    assert.deepEqual(opt.stores, ['A店']);
    assert.deepEqual(opt.persons.map((p) => p.name), ['阿一']);
    assert.equal(opt.platformRules.length, 12);
    assert.deepEqual((await call(c, ad.key, 'get_filter_options')).data.stores, ['A店', 'B店']);
  } finally {
    await c.stop();
  }
});

test('时间筛选：日期按 tz 算整天（默认北京时间）；看不懂的时间、不对的参数报错', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '时间');
    await ingest(c, a.key, [
      rec({ id: 't-30', at: Date.UTC(2026, 10, 29, 16, 30) }), // 北京时间 11-30 00:30
      rec({ id: 't-29', at: Date.UTC(2026, 10, 29, 15, 30) }), // 北京时间 11-29 23:30
    ]);
    const ids = async (args) => (await call(c, a.key, 'list_records', args)).data.items.map((x) => x.id).sort();
    assert.deepEqual(await ids({ from: '2026-11-30', to: '2026-11-30' }), ['t-30']);
    assert.deepEqual(await ids({ from: '2026-11-29', to: '2026-11-29' }), ['t-29']);
    assert.deepEqual(await ids({ from: '2026-11-30', tz: 0 }), []);
    assert.deepEqual(await ids({ from: '2026-11-29T23:00:00+08:00', to: String(Date.UTC(2026, 10, 29, 16, 0)) }), ['t-29']);
    assert.deepEqual(await ids({ from: '2026-11-30 00:00', to: '2026-11-30 01:00' }), ['t-30']); // 没写时区的按 tz（北京时间）
    assert.match((await call(c, a.key, 'list_records', { from: '昨天' })).text, /看不懂/);
    assert.match((await call(c, a.key, 'list_records', { from: '2026-02-30' })).text, /看不懂/); // 不顺延到 3 月
    assert.deepEqual(await ids({ from: '2026-11-30T00:00:00' }), ['t-30']);
    assert.match((await call(c, a.key, 'list_records', { size: 500 })).text, /size/);
    assert.match((await call(c, a.key, 'list_records', { size: true })).text, /size 要是整数/);
    assert.match((await call(c, a.key, 'list_records', { ok: 'yes' })).text, /ok 只能是/);
    assert.match((await call(c, a.key, 'list_records', { type: 'x' })).text, /type/);
  } finally {
    await c.stop();
  }
});

test('get_record 分段读：超过 max_chars 就按 offset 一段段给，拼起来和原样一致；导出超过 limit 时说明截断了', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '大记录');
    await ingest(c, a.key, [rec({ id: 'big', data: { text: 'x'.repeat(5000) } }), rec({ id: 's1' }), rec({ id: 's2' })]);
    let offset = 0;
    let text = '';
    let total = 0;
    for (let i = 0; i < 10; i++) {
      const d = (await call(c, a.key, 'get_record', { id: 'big', max_chars: 2000, offset })).data;
      text += d.recordText;
      total = d.totalChars;
      if (d.nextOffset == null) break;
      offset = d.nextOffset;
    }
    assert.equal(text.length, total);
    assert.equal(JSON.parse(text).data.text.length, 5000);

    const json = await call(c, a.key, 'export_records', { format: 'json', limit: 2 });
    const info = JSON.parse(json.content[0].text);
    assert.equal(info.rows, 2);
    assert.equal(info.truncated, true);
    const rows = JSON.parse(json.content[1].text);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].person, '大记录');
    assert.ok(rows[0].n && rows[0].receivedAt);
    // 单条比 max_chars 还大：只给个说明
    const tinyOut = await call(c, a.key, 'export_records', { format: 'json', max_chars: 1000, q: 'xxxxxxxx' });
    const tiny = JSON.parse(tinyOut.content[1].text);
    assert.equal(tiny[0].tooLarge, true);
    assert.equal(JSON.parse(tinyOut.content[0].text).omitted, 1);
    assert.match(JSON.parse(tinyOut.content[0].text).note, /1 条太大/);
    assert.equal(JSON.parse((await call(c, a.key, 'export_records', { limit: 3 })).content[0].text).truncated, false);
  } finally {
    await c.stop();
  }
});

test('管理员 Key：人员、Key、权限、保留期、平台都能管，和后台网页一样生效，写操作记日志', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '管理');
    assert.equal((await call(c, ad.key, 'create_person', { name: '小王' })).data.person.name, '小王');
    assert.match((await call(c, ad.key, 'create_person', { name: '小王' })).text, /已经有叫「小王」/);
    const k = (await call(c, ad.key, 'issue_key', { person: '小王', role: 'admin' })).data;
    assert.match(k.key, /^prk_[a-z0-9]{10}_/);
    assert.equal((await call(c, k.key, 'whoami')).data.role, 'admin');
    const listed = (await call(c, ad.key, 'list_persons')).data.persons.find((p) => p.name === '小王');
    assert.equal(listed.keys[0].role, 'admin');
    assert.equal(listed.keys[0].key, undefined); // 不给全文
    assert.equal((await call(c, ad.key, 'set_key_role', { kid: `prk_${k.kid}_…`, role: 'user' })).data.role, 'user');
    assert.equal((await mcp(c, k.key, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.result.tools.length, USER_TOOLS.length);
    assert.equal((await call(c, ad.key, 'set_key_role', { kid: k.kid, role: 'root' })).isError, true);
    assert.equal((await call(c, ad.key, 'revoke_key', { kid: k.kid })).data.revoked, true);
    assert.equal((await mcp(c, k.key, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);

    assert.deepEqual((await call(c, ad.key, 'set_retention', { run: 7 })).data.retention, { run: 7, script: 0, requests: 0 });
    assert.equal((await call(c, ad.key, 'set_retention', { script: -1 })).isError, true);

    await ingest(c, ad.key, [rec({ id: 'mb', platform: '', url: 'https://aamz.mabangerp.com/x' })]);
    const added = (await call(c, ad.key, 'add_platform', { name: '马帮', hosts: 'https://www.mabangerp.com/index.php?mod=x' })).data;
    assert.equal(added.filled, 1);
    assert.deepEqual(added.platforms.at(-1), { id: 'mabangerp', name: '马帮', hosts: ['mabangerp.com'] });
    assert.match((await call(c, ad.key, 'add_platform', { name: '测试', hosts: 'us.shein.com' })).text, /会被「SHEIN」的 shein.com 认走/);
    assert.match((await call(c, ad.key, 'add_platform', { name: '父域', hosts: 'mabangerp.com.cn, com' })).text, /不是域名|认走/);
    assert.equal((await call(c, ad.key, 'add_platform', { name: '子平台', hosts: 'shop.example.com' })).isError, false);
    assert.match((await call(c, ad.key, 'add_platform', { name: '父平台', hosts: 'example.com' })).text, /会把「子平台」的 shop.example.com 也认走/);
    assert.equal((await call(c, ad.key, 'delete_platform', { platform: '子平台' })).isError, false);
    const upd = (await call(c, ad.key, 'update_platform', { platform: '马帮', name: '马帮ERP', add_hosts: 'mabang.net, erp.mabangerp.com' })).data;
    assert.deepEqual(upd.platforms.at(-1).hosts, ['mabangerp.com', 'mabang.net']);
    assert.match((await call(c, ad.key, 'update_platform', { platform: 'mabangerp', remove_hosts: 'mabangerp.com, mabang.net' })).text, /不能去光/);
    assert.equal((await call(c, ad.key, 'delete_platform', { platform: '马帮ERP' })).data.platforms.length, 12);
    assert.match((await call(c, ad.key, 'delete_platform', { platform: '马帮ERP' })).text, /没有平台/);
    const s = (await call(c, ad.key, 'get_settings')).data;
    assert.equal((await call(c, ad.key, 'set_platforms', { platforms: s.defaultPlatforms.slice(0, 2) })).data.platforms.length, 2);
    assert.match((await call(c, ad.key, 'set_platforms', { platforms: [{ id: 'Bad Id', name: 'x', hosts: ['a.com'] }] })).text, /id/);
    assert.ok(c.logs.some((l) => /^MCP 管理（[a-z0-9]{10}）：新建人员「小王」/.test(l)));
    assert.ok(c.logs.some((l) => /MCP 管理.*平台规则：已添加平台「马帮」；1 条/.test(l)));
  } finally {
    await c.stop();
  }
});

test('后台发 Key 可以选权限、之后能改；权限不对 400', async () => {
  const c = await setup();
  try {
    const p = await admin(c, 'POST', '/admin/api/persons', { name: '后台发' });
    const id = p.json.person.id;
    assert.equal((await admin(c, 'POST', `/admin/api/persons/${id}/keys`)).json.role, 'user');
    const k = await admin(c, 'POST', `/admin/api/persons/${id}/keys`, { role: 'admin' });
    assert.equal(k.json.role, 'admin');
    assert.equal((await admin(c, 'POST', `/admin/api/persons/${id}/keys`, { role: 'root' })).status, 400);
    assert.equal((await admin(c, 'POST', `/admin/api/keys/${k.json.kid}/role`, { role: 'user' })).json.role, 'user');
    assert.equal((await admin(c, 'POST', `/admin/api/keys/${k.json.kid}/role`, { role: '' })).status, 400);
    assert.equal((await admin(c, 'POST', '/admin/api/keys/zzzzzzzzzz/role', { role: 'user' })).status, 400);
    const keys = (await admin(c, 'GET', '/admin/api/persons')).json.persons.find((x) => x.id === id).keys;
    assert.deepEqual(keys.map((x) => x.role), ['user', 'user']);
  } finally {
    await c.stop();
  }
});

test('老库升级：api_keys 没有 role 列的，打开时补上，原来的 Key 都算普通', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-mig-'));
  try {
    const file = path.join(dir, 'report.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE persons (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE api_keys (kid TEXT PRIMARY KEY, key TEXT NOT NULL, person_id INTEGER NOT NULL REFERENCES persons(id),
        created_at INTEGER NOT NULL, revoked_at INTEGER, last_used_at INTEGER, last_ip TEXT NOT NULL DEFAULT '');
      INSERT INTO persons VALUES (1, '老人', 1);
      INSERT INTO api_keys (kid, key, person_id, created_at) VALUES ('abcdefghij', 'prk_abcdefghij_${'a'.repeat(32)}', 1, 1);`);
    old.close();
    const store = openStore(file);
    try {
      assert.equal(store.keyByKid('abcdefghij').role, 'user');
      assert.equal(store.createKey(1, 'admin').role, 'admin');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('权限随时生效：批量里前一项停用了自己的 Key，后面的项不再执行', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '自停');
    const r = await mcp(c, ad.key, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'revoke_key', arguments: { kid: ad.kid } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_person', arguments: { name: '停用后建的' } } },
    ]);
    // Key 停用了：整批不给结果（401），后面的项没执行；停用本身已经生效
    assert.equal(r.status, 401);
    assert.equal((await admin(c, 'GET', '/admin/api/persons')).json.persons.some((p) => p.name === '停用后建的'), false);
    const keys = (await admin(c, 'GET', '/admin/api/persons')).json.persons.find((p) => p.name === '自停').keys;
    assert.ok(keys[0].revoked_at);
  } finally {
    await c.stop();
  }
});

test('同时执行的 MCP 请求有上限：第 5 个回 429 busy，前面的照常做完；慢慢发请求体的不占名额', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '并发');
    // 慢慢发请求体：4 个连接都卡在请求体中间，不影响别人
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const resumes = [];
    const slow = [];
    for (let i = 0; i < 4; i++) {
      slow.push(rawRequest(c.port, '/mcp', {
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ad.key}`, 'content-length': String(body.length) },
        write: (req) => { req.write(body.slice(0, 5)); resumes.push(() => req.end(body.slice(5))); },
      }));
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await mcp(c, ad.key, body)).status, 200);
    resumes.forEach((f) => f());
    for (const p of slow) assert.equal((await p).status, 200);

    // 执行中的占名额：补平台那步换成等信号才返回，4 个 add_platform 卡在执行里，第 5 个请求回 busy
    const { store } = c.app;
    const real = store.fillPlatforms;
    let release;
    const gate = new Promise((r) => { release = r; });
    let entered = 0;
    store.fillPlatforms = async () => { entered++; await gate; return 0; };
    try {
      const busy = [1, 2, 3, 4].map((i) => call(c, ad.key, 'add_platform', { name: `卡${i}`, hosts: `stuck${i}.test` }));
      for (let i = 0; i < 50 && entered < 4; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(entered, 4);
      const fifth = await mcp(c, ad.key, body);
      assert.equal(fifth.status, 429);
      assert.equal(fifth.json.error, 'busy');
      release();
      for (const r of await Promise.all(busy)) assert.equal(r.isError, false);
      assert.equal((await mcp(c, ad.key, body)).status, 200);
    } finally {
      store.fillPlatforms = real;
    }
  } finally {
    await c.stop();
  }
});

test('又存了一次平台规则：前一轮补平台看到就停，不按旧规则往里写', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '补平台');
    await ingest(c, a.key, [1, 2, 3].map((i) => rec({ id: `g-${i}`, platform: '', url: 'https://aamz.mabangerp.com/' })));
    const { store } = c.app;
    let nested = false;
    const filled = await store.fillPlatforms([{ id: 'mabang', name: '马帮', hosts: ['mabangerp.com'] }], {
      batchSize: 1,
      pause: async () => { if (!nested) { nested = true; await store.fillPlatforms([]); } },
    });
    assert.equal(filled, 1); // 第一批补完让出时，新的一轮（规则里已经没有马帮）开始了，旧的这轮停下
    const r = await admin(c, 'GET', '/admin/api/records?platform_empty=1');
    assert.equal(r.json.total, 2);
  } finally {
    await c.stop();
  }
});

test('参数类型从严：布尔、数组、对象不悄悄转换；停用的 Key 不能改权限；工号当名字也找得到人', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '严格');
    assert.match((await call(c, ad.key, 'set_retention', { run: true })).text, /run 要是整数/);
    assert.match((await call(c, ad.key, 'set_retention', { run: '  ' })).isError ? 'x' : 'ok', /ok/); // 空白当没给
    assert.match((await call(c, ad.key, 'create_person', { name: { a: 1 } })).text, /name 要写成文字/);
    assert.match((await call(c, ad.key, 'set_key_role', { kid: ad.kid, role: ['admin'] })).text, /role 要写成文字/);
    assert.match((await call(c, ad.key, 'list_records', { platform: ['shein'] })).text, /platform 要写成文字/);
    assert.match((await call(c, ad.key, 'list_records', { from: { t: 1 } })).text, /时间要写成文字/);

    const num = (await call(c, ad.key, 'create_person', { name: '10086' })).data.person;
    const k = (await call(c, ad.key, 'issue_key', { person: '10086' })).data;
    assert.equal(k.person, '10086');
    assert.equal((await call(c, ad.key, 'issue_key', { person: num.id })).data.person, '10086'); // 数字 id 也行
    await call(c, ad.key, 'revoke_key', { kid: k.kid });
    assert.match((await call(c, ad.key, 'set_key_role', { kid: k.kid, role: 'admin' })).text, /已经停用/);
    assert.equal((await admin(c, 'POST', `/admin/api/keys/${k.kid}/role`, { role: 'admin' })).status, 400);

    // 1970 年以前的日期、秒级时间戳
    const p = await personWithKey(c, '秒');
    await ingest(c, p.key, [rec({ id: 'sec', at: Date.UTC(2026, 10, 29, 16, 30) })]);
    assert.equal((await call(c, p.key, 'list_records', { from: '1970-01-01' })).data.total, 1);
    assert.equal((await call(c, p.key, 'list_records', { from: String(Math.floor(Date.UTC(2026, 10, 29, 16) / 1000)) })).data.total, 1);
    assert.equal((await call(c, p.key, 'list_records', { from: String(Math.floor(Date.UTC(2026, 10, 29, 17) / 1000)) })).data.total, 0);
  } finally {
    await c.stop();
  }
});

test('限速不被有效 Key 清零；Origin 连协议一起比', async () => {
  const c = await setup();
  try {
    const a = await personWithKey(c, '限速');
    const bad = `prk_${a.kid}_${'c'.repeat(32)}`;
    const ping = (key, h) => mcp(c, key, { jsonrpc: '2.0', id: 1, method: 'ping' }, h);
    assert.equal((await ping(a.key, { origin: c.base.replace('http:', 'https:') })).status, 403);
    for (let i = 0; i < 4; i++) assert.equal((await ping(bad)).status, 401);
    assert.equal((await ping(a.key)).status, 200); // 对的一次不清掉前面错的
    assert.equal((await ping(bad)).status, 401); // 第 5 次错
    assert.equal((await ping(a.key)).status, 429);
  } finally {
    await c.stop();
  }
});

test('平台：名字不能重；粘的网址带逗号不拆开；删域名按原样比；只给已经算在里面的域名会说明', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '平台管');
    const base = (await call(c, ad.key, 'get_settings')).data.defaultPlatforms;
    assert.match((await call(c, ad.key, 'set_platforms', { platforms: [...base, { id: 'x2', name: 'shein', hosts: ['x2.com'] }] })).text, /名字「shein」和前面的重复了/);
    const added = (await call(c, ad.key, 'add_platform', { name: '富途', hosts: 'https://erp.futu.com/list?ids=1,2;3 futu.net' })).data;
    assert.deepEqual(added.platforms.at(-1).hosts, ['erp.futu.com', 'futu.net']);
    assert.match((await call(c, ad.key, 'update_platform', { platform: '富途', add_hosts: 'a.erp.futu.com' })).text, /已经算在「富途」里了/);
    const withWww = [...base, { id: 'intra', name: '内网', hosts: ['www.intra.com', 'erp'] }];
    assert.equal((await call(c, ad.key, 'set_platforms', { platforms: withWww })).isError, false);
    const upd = (await call(c, ad.key, 'update_platform', { platform: '内网', remove_hosts: 'WWW.intra.com' })).data;
    assert.deepEqual(upd.platforms.at(-1).hosts, ['erp']);
  } finally {
    await c.stop();
  }
});

test('第二轮复核：时间一套规则、数字 person 只当 id、整份平台规则也查重叠、后台保留期不收布尔、降权后不给这次的结果', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '复核');
    const p = await personWithKey(c, '时间二');
    await ingest(c, p.key, [rec({ id: 'z', at: Date.UTC(2026, 10, 29, 16, 30, 0, 500) })]);
    const total = async (args) => (await call(c, p.key, 'list_records', args)).data.total;
    assert.equal(await total({ from: '2026-11-30T00:30:00.400+08:00' }), 1);
    assert.equal(await total({ from: '2026-11-30 00:30:00.600' }), 0); // 毫秒不丢
    assert.equal(await total({ from: '2026-11-29T16:30:00Z' }), 1);
    assert.match((await call(c, p.key, 'list_records', { from: '2026-02-30T08:00:00+08:00' })).text, /看不懂/); // 带时区的也不顺延
    assert.equal(await total({ from: '1969-12-31T23:59:59Z' }), 1); // 早于 1970 夹到 0
    assert.equal(await total({ from: '86400' }), 1); // 文字和数字一样当秒
    assert.match((await call(c, p.key, 'list_records', { tz: true })).text, /tz 要是整数/);
    assert.match((await call(c, p.key, 'export_records', { format: ['json'] })).text, /format 要写成文字/);
    assert.match((await call(c, p.key, 'get_record', { id: ['z'] })).text, /id 要写成文字/);

    // 名字是「2」的人和 id 是 2 的人：数字 2 只当 id，文字 "2" 先当名字
    const id2 = (await call(c, ad.key, 'list_persons')).data.persons.find((x) => x.id === 2);
    await call(c, ad.key, 'create_person', { name: '2' });
    assert.equal((await call(c, ad.key, 'issue_key', { person: 2 })).data.person, id2.name);
    assert.equal((await call(c, ad.key, 'issue_key', { person: '2' })).data.person, '2');

    const base = (await call(c, ad.key, 'get_settings')).data.defaultPlatforms;
    assert.match((await call(c, ad.key, 'set_platforms', { platforms: [...base, { id: 'sub', name: '子', hosts: ['seller.temu.com'] }] })).text, /重叠/);
    assert.equal((await admin(c, 'POST', '/admin/api/settings/retention', { run: true, script: 0, requests: 0 })).status, 400);

    // 普通 Key 不受「降权」影响；管理员 Key 在这次调用结束前被降成普通：结果不给
    const ad2 = await adminKey(c, '要降的');
    const r = await mcp(c, ad2.key, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_key_role', arguments: { kid: ad2.kid, role: 'user' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_persons' } },
    ]);
    assert.equal(r.status, 401);
    assert.equal((await call(c, ad2.key, 'whoami')).data.role, 'user');
  } finally {
    await c.stop();
  }
});

test('agy 第二轮：逗号连着两个网址拆得开；platform、remove_hosts 只收文字，空的报错', async () => {
  const c = await setup();
  try {
    const ad = await adminKey(c, '拆网址');
    const d = (await call(c, ad.key, 'add_platform', { name: '两站', hosts: 'https://a.example-one.com/list,https://b.example-two.com/home' })).data;
    assert.deepEqual(d.platforms.at(-1).hosts, ['a.example-one.com', 'b.example-two.com']);
    assert.match((await call(c, ad.key, 'delete_platform', { platform: ['两站'] })).text, /平台要写成文字/);
    assert.match((await call(c, ad.key, 'update_platform', { platform: '两站', remove_hosts: ' ,, ' })).text, /要去掉的域名是空的/);
    assert.match((await call(c, ad.key, 'update_platform', { platform: '两站', remove_hosts: { a: 1 } })).text, /要写成文字/);
  } finally {
    await c.stop();
  }
});
