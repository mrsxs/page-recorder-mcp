// 记录查询：各筛选条件、关键词（3 字以上走 FTS、不到 3 字走 LIKE）、分页、下拉选项、详情、导出 JSON/CSV、统计
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startCenter, login, admin, personWithKey, ingest, rec, DAY } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { keywordClause } = require('../lib/store.js');
const { csvCell } = require('../lib/admin.js');

let c;
const base = Date.now() - 10 * DAY;
const D1 = base;
const D2 = base + DAY;
const D3 = base + 2 * DAY;
// 字段都写全，不用 helpers 里的默认值：关键词测试要确切知道每条里有哪些文字
const mk = (id, over) => ({ id, type: 'run', machine: 'PC-1', browser: { label: '环境1', instanceId: 'i1' }, client: { extension: '1.10.0', bridge: '1.10.0' }, ...over });
const r1 = mk('r1', { source: 'popup', at: D1, platform: 'shein', store: 'SHEIN 美国站', script: { id: 's1', name: 'SHEIN 商品搜索' }, url: 'https://sellerhub.shein.com/#/goods/list', mode: 'api', api: 'searchGoods', params: { keyword: 'dress' }, ok: true, durationMs: 120, data: { title: '夏季连衣裙 红色', sku: 'SKU-ABC-001' } });
const r2 = mk('r2', { source: 'ai', at: D2, platform: 'temu', store: 'Temu 一店', script: { id: 's2', name: 'Temu 订单导出' }, mode: 'ui', params: { page: 1 }, ok: false, error: '登录过期了，请重新登录', data: { orders: [{ no: 'PO-778899' }] } });
const r3 = mk('r3', { type: 'script', source: 'recording', at: D3, platform: 'shein', store: 'SHEIN 欧洲站', script: { id: 's1', name: 'SHEIN 商品搜索' }, data: { steps: [{ action: 'click', text: '下一页' }] } });
const r4 = mk('r4', { type: 'requests', source: 'recording', at: D3 + 3600000, platform: '', store: '', data: { recordingId: 'rec-1', events: [{ url: 'https://x.test/api', body: '满100%_off 折扣' }] } });
const r5 = mk('r5', { source: 'http', platform: 'temu', store: '=HYPERLINK("http://evil.test","点我")', script: { id: 's2', name: 'Temu 订单导出' }, ok: true, data: { total: 3 } });

let zhang;
let li;
before(async () => {
  c = await startCenter();
  await login(c);
  zhang = await personWithKey(c, '张三');
  li = await personWithKey(c, '李四');
  assert.deepEqual((await ingest(c, zhang.key, [r1, r2])).msg.accepted, ['r1', 'r2']);
  assert.deepEqual((await ingest(c, li.key, [r3, r4, r5])).msg.accepted, ['r3', 'r4', 'r5']);
});
after(() => c.stop());

async function ids(params) {
  const r = await admin(c, 'GET', `/admin/api/records?${new URLSearchParams({ size: '200', ...params })}`);
  assert.equal(r.status, 200, r.text);
  return r.json.items.map((x) => x.id);
}

test('不筛：全部，按时间倒序（没有客户端时间的按收到时间）；列表不带错误、正文这些大字段', async () => {
  const r = await admin(c, 'GET', '/admin/api/records');
  assert.equal(r.json.total, 5);
  assert.deepEqual(r.json.items.map((x) => x.id), ['r5', 'r4', 'r3', 'r2', 'r1']);
  for (const it of r.json.items) {
    assert.equal('error' in it, false);
    assert.equal('gz' in it, false);
  }
  assert.equal(r.json.items[4].person, '张三');
  assert.equal(r.json.items[4].size, Buffer.byteLength(JSON.stringify(r1)));
});

test('按人员、平台、店铺、类型、来源、脚本、成功失败筛；<名字>_empty=1 筛没填的', async () => {
  assert.deepEqual(await ids({ person: String(zhang.id) }), ['r2', 'r1']);
  assert.deepEqual(await ids({ person: String(li.id) }), ['r5', 'r4', 'r3']);
  assert.deepEqual(await ids({ platform: 'shein' }), ['r3', 'r1']);
  assert.deepEqual(await ids({ platform: 'temu' }), ['r5', 'r2']);
  assert.deepEqual(await ids({ platform_empty: '1' }), ['r4']);
  assert.deepEqual(await ids({ store: 'SHEIN 美国站' }), ['r1']);
  assert.deepEqual(await ids({ store_empty: '1' }), ['r4']);
  assert.deepEqual(await ids({ type: 'script' }), ['r3']);
  assert.deepEqual(await ids({ type: 'requests' }), ['r4']);
  assert.deepEqual(await ids({ type: 'run' }), ['r5', 'r2', 'r1']);
  assert.deepEqual(await ids({ source: 'ai' }), ['r2']);
  assert.deepEqual(await ids({ source: 'recording' }), ['r4', 'r3']);
  assert.deepEqual(await ids({ script: 'SHEIN 商品搜索' }), ['r3', 'r1']);
  assert.deepEqual(await ids({ script_empty: '1' }), ['r4']);
  assert.deepEqual(await ids({ ok: '1' }), ['r5', 'r1']);
  assert.deepEqual(await ids({ ok: '0' }), ['r2']);
  assert.deepEqual(await ids({ person: String(li.id), type: 'run' }), ['r5']);
  assert.deepEqual(await ids({ platform: 'temu', ok: '0' }), ['r2']);
});

test('筛选值原样比较：不去空格，__none__ 这类值也只当普通值；空值参数和值一起给、给错 → 400', async () => {
  assert.deepEqual(await ids({ store: ' SHEIN 美国站' }), []);
  assert.deepEqual(await ids({ store: '__none__' }), []);
  assert.deepEqual(await ids({ source_empty: '1' }), []);
  for (const q of ['store=x&store_empty=1', 'store_empty=2', 'platform=shein&platform_empty=1']) {
    assert.equal((await admin(c, 'GET', `/admin/api/records?${q}`)).status, 400, q);
  }
});

test('按日期范围筛（from 含，to 不含）', async () => {
  assert.deepEqual(await ids({ from: String(D2), to: String(D3) }), ['r2']);
  assert.deepEqual(await ids({ from: String(D3) }), ['r5', 'r4', 'r3']);
  assert.deepEqual(await ids({ to: String(D2) }), ['r1']);
  assert.deepEqual(await ids({ from: String(D1), to: String(D1 + 1) }), ['r1']);
});

test('筛选条件不对：400，不默默忽略', async () => {
  for (const q of ['type=bad', 'ok=2', 'from=abc', 'person=-1', 'to=1.5']) {
    assert.equal((await admin(c, 'GET', `/admin/api/records?${q}`)).status, 400, q);
  }
});

test('关键词 3 个字以上：走 FTS trigram，搜得到 data、params、脚本名、error 里的字，不分大小写', async () => {
  assert.deepEqual(await ids({ q: '连衣裙' }), ['r1']);
  assert.deepEqual(await ids({ q: 'sku-abc' }), ['r1']);
  assert.deepEqual(await ids({ q: 'PO-778899' }), ['r2']);
  assert.deepEqual(await ids({ q: '登录过期' }), ['r2']);
  assert.deepEqual(await ids({ q: 'dress' }), ['r1']);
  assert.deepEqual(await ids({ q: '商品搜索' }), ['r3', 'r1']);
  assert.deepEqual(await ids({ q: '下一页' }), ['r3']);
  assert.deepEqual(await ids({ q: '不存在的词' }), []);
  // 关键词和别的条件一起
  assert.deepEqual(await ids({ q: '商品搜索', person: String(li.id) }), ['r3']);
  const k = keywordClause('连衣裙');
  assert.match(k.sql, /record_fts MATCH \?/);
  assert.doesNotMatch(k.sql, /LIKE/);
  assert.deepEqual(k.args, ['"连衣裙"']);
});

test('关键词不到 3 个字：退回 LIKE，% 和 _ 按字面找', async () => {
  assert.deepEqual(await ids({ q: '红色' }), ['r1']);
  assert.deepEqual(await ids({ q: '折扣' }), ['r4']);
  assert.deepEqual(await ids({ q: '0%' }), ['r4']);
  assert.deepEqual(await ids({ q: '%' }), ['r4']);
  assert.deepEqual(await ids({ q: '_' }), ['r4']);
  assert.deepEqual(await ids({ q: '甲乙' }), []);
  const k = keywordClause('红色');
  assert.doesNotMatch(k.sql, /MATCH/);
  assert.match(k.sql, /text LIKE \? ESCAPE/);
  assert.deepEqual(k.args, ['%红色%']);
  assert.deepEqual(keywordClause('0%_').args, ['"0%_"']); // 正好 3 个字：走 FTS
  assert.deepEqual(keywordClause('a%').args, ['%a\\%%']);
});

test('多个关键词用空格分开：都要出现，长的走 FTS、短的走 LIKE；奇怪的字符不报错', async () => {
  assert.deepEqual(await ids({ q: 'SHEIN 搜索' }), ['r3', 'r1']);
  assert.deepEqual(await ids({ q: 'Temu 过期' }), ['r2']);
  assert.deepEqual(await ids({ q: '连衣裙 PO-778899' }), []);
  const k = keywordClause('SHEIN 搜索');
  assert.match(k.sql, /MATCH \? AND text LIKE \?/);
  for (const q of ['"OR', 'a" OR "b', 'NEAR(x y)', '*', "'; DROP TABLE records; --", '\\']) {
    assert.equal((await admin(c, 'GET', `/admin/api/records?${new URLSearchParams({ q })}`)).status, 200, q);
  }
  assert.equal((await admin(c, 'GET', '/admin/api/records')).json.total, 5);
});

test('分页', async () => {
  const p1 = (await admin(c, 'GET', '/admin/api/records?size=2&page=1')).json;
  assert.equal(p1.total, 5);
  assert.deepEqual(p1.items.map((x) => x.id), ['r5', 'r4']);
  assert.deepEqual((await admin(c, 'GET', '/admin/api/records?size=2&page=2')).json.items.map((x) => x.id), ['r3', 'r2']);
  assert.deepEqual((await admin(c, 'GET', '/admin/api/records?size=2&page=3')).json.items.map((x) => x.id), ['r1']);
  assert.deepEqual((await admin(c, 'GET', '/admin/api/records?size=2&page=9')).json.items, []);
});

test('下拉选项从库里已有的值取', async () => {
  const o = (await admin(c, 'GET', '/admin/api/options')).json;
  assert.deepEqual(o.persons.map((p) => p.name).sort(), ['张三', '李四'].sort());
  assert.deepEqual(o.platforms, ['', 'shein', 'temu']);
  assert.ok(o.stores.includes('SHEIN 美国站') && o.stores.includes('') && o.stores.includes('Temu 一店'));
  assert.ok(o.scripts.includes('SHEIN 商品搜索') && o.scripts.includes('Temu 订单导出') && o.scripts.includes(''));
  assert.deepEqual(o.sources.sort(), ['ai', 'http', 'popup', 'recording']);
  assert.equal(o.platformRules.find((p) => p.id === 'shein').name, 'SHEIN');
});

test('详情：元数据 + 完整记录；可以下载；没有的 404', async () => {
  const n = (await admin(c, 'GET', '/admin/api/records?q=连衣裙')).json.items[0].n;
  const d = (await admin(c, 'GET', `/admin/api/records/${n}`)).json;
  assert.deepEqual(d.record, r1);
  assert.equal(d.meta.person, '张三');
  assert.equal(d.meta.api, 'searchGoods');
  assert.equal(d.meta.kid, zhang.kid);
  const dl = await admin(c, 'GET', `/admin/api/records/${n}?download=1`);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="record-r1\.json"/);
  assert.deepEqual(JSON.parse(dl.text), r1);
  assert.equal((await admin(c, 'GET', '/admin/api/records/999999')).status, 404);
});

test('导出 JSON：按筛选，每条是完整记录（含 data）加上人员和收到时间', async () => {
  const r = await admin(c, 'GET', `/admin/api/export.json?person=${zhang.id}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="records-\d{8}-\d{6}\.json"/);
  const list = JSON.parse(r.text);
  assert.deepEqual(list.map((x) => x.id), ['r2', 'r1']);
  const { person, receivedAt, ...rest } = list[1];
  assert.equal(person, '张三');
  assert.ok(receivedAt > 0);
  assert.deepEqual(rest, r1);
  assert.equal(JSON.parse((await admin(c, 'GET', '/admin/api/export.json')).text).length, 5);
  assert.deepEqual(JSON.parse((await admin(c, 'GET', '/admin/api/export.json?q=折扣')).text).map((x) => x.id), ['r4']);
  assert.deepEqual(JSON.parse((await admin(c, 'GET', '/admin/api/export.json?q=不存在的词')).text), []);
});

test('导出 CSV：只有元数据列，带 BOM，时间按传来的时区，公式开头的格子加 \' 防注入', async () => {
  const r = await admin(c, 'GET', '/admin/api/export.csv?tz=480');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="records-\d{8}-\d{6}\.csv"/);
  assert.equal(r.text.charCodeAt(0), 0xfeff);
  const lines = r.text.slice(1).trim().split('\r\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^记录ID,时间,收到时间,人员,/);
  assert.ok(lines[0].includes('店铺') && lines[0].includes('脚本') && lines[0].includes('成功'));
  // data 里的东西不在 CSV 里
  for (const s of ['连衣裙', 'PO-778899', '折扣', 'recordingId']) assert.equal(r.text.includes(s), false, s);
  const row1 = lines.find((l) => l.startsWith('r1,'));
  const t = new Date(D1 + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
  assert.ok(row1.includes(`,${t},`), row1);
  assert.ok(row1.includes(',张三,'));
  assert.ok(row1.includes(',SHEIN 美国站,'));
  const row5 = lines.find((l) => l.startsWith('r5,'));
  assert.ok(row5.includes(`"'=HYPERLINK(""http://evil.test"",""点我"")"`), row5);
  const filtered = (await admin(c, 'GET', '/admin/api/export.csv?type=requests')).text.slice(1).trim().split('\r\n');
  assert.equal(filtered.length, 2);
  assert.ok(filtered[1].startsWith('r4,'));
});

test('统计：总数、按天（最近 30 天）、按人员、按店铺、按平台、按类型、占用空间', async () => {
  const s = (await admin(c, 'GET', '/admin/api/stats?tz=480')).json;
  assert.equal(s.total.count, 5);
  assert.ok(s.total.size > 0 && s.total.stored > 0);
  assert.ok(s.disk > 0);
  assert.equal(s.daily.length, 30);
  assert.equal(s.daily.reduce((n, d) => n + d.count, 0), 5);
  assert.ok(s.daily[29].count >= 1); // r5 是今天收到的
  assert.match(s.daily[0].day, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(Object.fromEntries(s.byPerson.map((x) => [x.name, x.count])), { 李四: 3, 张三: 2 });
  assert.deepEqual(Object.fromEntries(s.byPlatform.map((x) => [x.platform, x.count])), { temu: 2, shein: 2, '': 1 });
  assert.deepEqual(Object.fromEntries(s.byType.map((x) => [x.type, x.count])), { run: 3, script: 1, requests: 1 });
  assert.equal(s.byStore.find((x) => x.store === 'SHEIN 美国站').count, 1);
});

test('CSV 防公式注入：= + - @、全角的 ＝＋－＠、前面带空白的、制表符换行开头的都加 \'', () => {
  for (const v of ['=1+1', '+1', '-1', '@SUM(A1)', ' =1', '  +cmd', '\t=1', '\n=1', '\r1', '＝1', '＋1', '－1', '＠1', ' ＝1']) {
    assert.ok(csvCell(v).replace(/^"/, '').startsWith("'"), JSON.stringify(v));
  }
  for (const v of ['normal', '1-2', 'a=b', '2026-11-30 10:00:00', 12, null]) {
    assert.equal(csvCell(v).startsWith("'"), false, JSON.stringify(v));
  }
});

test('导出按游标分批取：每批不超过 500，合起来不重不漏、按时间倒序；坏时间（超出 Date 范围）不影响导出；行号不复用；有 (source, t) 索引', async () => {
  const d = await startCenter();
  try {
    await login(d);
    const p = await personWithKey(d, '批量');
    const base2 = Date.now() - 5 * DAY;
    const all = Array.from({ length: 1203 }, (_, i) => ({ id: `b${i}`, type: 'run', source: 'http', at: base2 + (i % 7) * 1000, data: { i, tag: i % 2 ? '奇数行' : '偶数行' } }));
    assert.equal((await ingest(d, p.key, all.slice(0, 1000))).msg.accepted.length, 1000);
    assert.equal((await ingest(d, p.key, all.slice(1000))).msg.accepted.length, 203);

    const cur = d.app.store.cursor({});
    const batches = [];
    for (let rows = cur.next(); rows.length; rows = cur.next()) batches.push(rows);
    cur.close();
    assert.deepEqual(batches.map((b) => b.length), [500, 500, 203]);
    const flat = batches.flat();
    assert.equal(new Set(flat.map((r) => r.n)).size, 1203);
    for (let i = 1; i < flat.length; i++) {
      const [a, b] = [flat[i - 1], flat[i]];
      assert.ok(a.t > b.t || (a.t === b.t && a.n > b.n), `第 ${i} 条顺序不对`);
    }
    const listed = (await admin(d, 'GET', '/admin/api/records?size=200')).json.items.map((x) => x.id);
    const json = JSON.parse((await admin(d, 'GET', '/admin/api/export.json')).text);
    assert.equal(json.length, 1203);
    assert.deepEqual(json.slice(0, 200).map((x) => x.id), listed);
    const csv = (await admin(d, 'GET', '/admin/api/export.csv')).text;
    assert.equal(csv.charCodeAt(0), 0xfeff);
    assert.equal(csv.slice(1).trim().split('\r\n').length, 1204);
    // 关键词导出（命中的行号先放进临时表，分批时反复用）
    assert.equal(JSON.parse((await admin(d, 'GET', `/admin/api/export.json?${new URLSearchParams({ q: '奇数行' })}`)).text).length, 601);
    assert.equal(JSON.parse((await admin(d, 'GET', `/admin/api/export.json?${new URLSearchParams({ q: '奇数' })}`)).text).length, 601);
    assert.equal((await admin(d, 'GET', `/admin/api/records?${new URLSearchParams({ q: '偶数' })}`)).json.total, 602);

    // 直接改库造一条时间超出 Date 范围的：列表、两种导出都不出错
    const db = new DatabaseSync(path.join(d.dir, 'report.db'));
    db.exec("UPDATE records SET t = 9e15, received_at = 9e15 WHERE id = 'b5'");
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'records_source'").get());
    db.close();
    const csv2 = await admin(d, 'GET', '/admin/api/export.csv?tz=480');
    assert.equal(csv2.status, 200);
    const bad = csv2.text.split('\r\n').find((l) => l.startsWith('b5,'));
    assert.ok(bad.startsWith('b5,,,'), bad);
    assert.equal(csv2.text.slice(1).trim().split('\r\n').length, 1204);
    assert.equal(JSON.parse((await admin(d, 'GET', '/admin/api/export.json')).text).length, 1203);
    assert.equal((await admin(d, 'GET', '/admin/api/records')).status, 200);
  } finally {
    await d.stop();
  }
});

test('行号不复用：最大行号那条被清理掉以后，新记录拿到更大的行号', async () => {
  const d = await startCenter();
  try {
    await login(d);
    const p = await personWithKey(d, '行号');
    await ingest(d, p.key, [rec({ id: 'keep-1' }), rec({ id: 'keep-2' })]);
    d.clock.offset = -3 * DAY;
    await ingest(d, p.key, [rec({ id: 'old-max' })]);
    d.clock.offset = 0;
    const rows = (await admin(d, 'GET', '/admin/api/records')).json.items;
    const maxN = rows.find((x) => x.id === 'old-max').n;
    assert.equal(maxN, Math.max(...rows.map((x) => x.n)));
    await admin(d, 'POST', '/admin/api/settings/retention', { run: 1, script: 0, requests: 0 });
    assert.equal((await d.app.cleanup()).run, 1);
    await ingest(d, p.key, [rec({ id: 'new-1' })]);
    const n2 = (await admin(d, 'GET', '/admin/api/records')).json.items.find((x) => x.id === 'new-1').n;
    assert.ok(n2 > maxN, `${n2} 应该大于 ${maxN}`);
    assert.equal((await admin(d, 'GET', `/admin/api/records/${maxN}`)).status, 404);
  } finally {
    await d.stop();
  }
});
