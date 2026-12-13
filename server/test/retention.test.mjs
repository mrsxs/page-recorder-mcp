// 保留期清理：按类型、按收到时间删；0 = 不删；正文、全文索引跟着删干净；分批删、每批之后让出事件循环
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startCenter, login, admin, personWithKey, ingest, send, rec, DAY } from './helpers.mjs';

const centers = [];
after(() => Promise.all(centers.map((c) => c.stop())));

test('保留期：超过天数的按类型删（看收到时间），0 = 不删；正文和全文索引一起删', async () => {
  const c = await startCenter();
  centers.push(c);
  await login(c);
  const p = await personWithKey(c, '张三');

  // 10 天前收到的
  c.clock.offset = -10 * DAY;
  const oldRun = rec({ id: 'old-run', data: { note: '过期的运行结果甲' } });
  const oldScript = rec({ id: 'old-script', type: 'script', source: 'recording', data: { note: '老录制包' } });
  const oldReq = rec({ id: 'old-req', type: 'requests', source: 'recording', data: { note: '老请求记录' } });
  await ingest(c, p.key, [oldRun, oldScript, oldReq]);
  // 2 天前收到的；客户端时间故意写成很久以前：清理不看它
  c.clock.offset = -2 * DAY;
  await ingest(c, p.key, [rec({ id: 'mid-run', at: 1000 }), rec({ id: 'mid-req', type: 'requests' })]);
  c.clock.offset = 0;
  await ingest(c, p.key, [rec({ id: 'new-run' })]);

  // 默认都不删
  assert.deepEqual(await c.app.cleanup(), { run: 0, script: 0, requests: 0 });

  await admin(c, 'POST', '/admin/api/settings/retention', { run: 5, script: 0, requests: 1 });
  assert.deepEqual(await c.app.cleanup(), { run: 1, script: 0, requests: 2 });
  const left = (await admin(c, 'GET', '/admin/api/records')).json.items.map((x) => x.id).sort();
  assert.deepEqual(left, ['mid-run', 'new-run', 'old-script']);
  assert.deepEqual((await admin(c, 'GET', `/admin/api/records?${new URLSearchParams({ q: '过期的运行结果' })}`)).json.items, []);

  // 直接看库：三张表行数对得上，没有留下孤儿正文、孤儿索引
  const db = new DatabaseSync(path.join(c.dir, 'report.db'), { readOnly: true });
  const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  assert.equal(count('records'), 3);
  assert.equal(count('bodies'), 3);
  assert.equal(count('record_fts'), 3);
  db.close();

  // 再清一次没有可删的；全改成 0 以后时间拨到很久以后也不删
  assert.deepEqual(await c.app.cleanup(), { run: 0, script: 0, requests: 0 });
  await admin(c, 'POST', '/admin/api/settings/retention', { run: 0, script: 0, requests: 0 });
  c.clock.offset = 1000 * DAY;
  assert.deepEqual(await c.app.cleanup(), { run: 0, script: 0, requests: 0 });
  c.clock.offset = 0;
  assert.equal((await admin(c, 'GET', '/admin/api/records')).json.total, 3);
});

test('清理分批进行、每批之后让出事件循环：清理没跑完的时候 ping 照样有回应；一轮有批数上限，剩下的下一轮接着删', async () => {
  const c = await startCenter();
  centers.push(c);
  await login(c);
  const p = await personWithKey(c, '批量');
  c.clock.offset = -3 * DAY;
  await ingest(c, p.key, Array.from({ length: 300 }, (_, i) => ({ id: `old-${i}`, type: 'run' })));
  c.clock.offset = 0;
  await admin(c, 'POST', '/admin/api/settings/retention', { run: 1, script: 0, requests: 0 });

  let cleaning = true;
  let batches = 0;
  // 一批 5 条，每批之后停 2 毫秒：一共要 60 批，至少一百多毫秒
  const pause = () => { batches++; return new Promise((r) => setTimeout(r, 2)); };
  const run = c.app.cleanup({ batchSize: 5, pause }).then((x) => { cleaning = false; return x; });
  const ping = await send(c, '/api/v1/ping', p.key);
  assert.equal(ping.status, 200);
  assert.equal(cleaning, true, 'ping 应该在清理跑完之前就回来了');
  assert.ok(batches > 0 && batches < 60);
  assert.equal((await run).run, 300);

  // 一轮最多 maxBatches 批
  c.clock.offset = -3 * DAY;
  await ingest(c, p.key, Array.from({ length: 30 }, (_, i) => ({ id: `again-${i}`, type: 'run' })));
  c.clock.offset = 0;
  assert.equal((await c.app.cleanup({ batchSize: 10, maxBatches: 2 })).run, 20);
  assert.equal((await c.app.cleanup({ batchSize: 10, maxBatches: 2 })).run, 10);
});

test('保留期不删脚本的最新版：每人每条脚本（按脚本 id）最新那版一直留着，旧版照常过期；没有脚本 id 的录制包照常删', async () => {
  const c = await startCenter();
  centers.push(c);
  await login(c);
  const zhang = await personWithKey(c, '张三');
  const li = await personWithKey(c, '李四');
  const pkg = (name) => ({ format: 'page-recorder-package', version: 1, name, item: { name, state: { startUrl: 'https://sellerhub.shein.com/' }, events: [] } });
  const script = (id, sid, name, at) => rec({ id, type: 'script', source: 'recording', at, script: { id: sid, name }, data: pkg(name) });

  c.clock.offset = -30 * DAY;
  const t = Date.now() - 30 * DAY;
  await ingest(c, zhang.key, [
    script('a-1', 'a', '商品搜索 v1', t),
    script('a-2', 'a', '商品搜索 v2', t + 1000), // a 的最新版，也是 30 天前收到的
    script('only', 'only', '只存过一版', t),
    script('no-id', '', '没有脚本 id', t),
  ]);
  // 同一个脚本 id，李四名下只有一版：按人分开算，也要留
  await ingest(c, li.key, [script('li-a', 'a', '李四的 a', t)]);
  c.clock.offset = -20 * DAY;
  // b：新版先到、旧版后到（离线补发），最新版按保存时间算，不按收到时间
  await ingest(c, zhang.key, [script('b-new', 'b', '订单导出 新', t + 5000)]);
  c.clock.offset = -10 * DAY;
  await ingest(c, zhang.key, [script('b-old', 'b', '订单导出 旧', t + 2000)]);
  c.clock.offset = 0;

  await admin(c, 'POST', '/admin/api/settings/retention', { run: 0, script: 7, requests: 0 });
  assert.deepEqual(await c.app.cleanup(), { run: 0, script: 3, requests: 0 });
  const left = (await admin(c, 'GET', '/admin/api/records')).json.items.map((x) => x.id).sort();
  assert.deepEqual(left, ['a-2', 'b-new', 'li-a', 'only']);

  // 同事、自己都还拿得到
  const get = async (key, person, id) => (await send(c, '/api/v1/scripts/get', key, { person, id })).msg;
  assert.equal((await get(zhang.key, zhang.id, 'a')).script.name, '商品搜索 v2');
  assert.equal((await get(zhang.key, zhang.id, 'only')).script.name, '只存过一版');
  assert.equal((await get(zhang.key, zhang.id, 'b')).script.name, '订单导出 新');
  await send(c, '/api/v1/scripts/share', zhang.key, { id: 'only', on: true });
  assert.equal((await get(li.key, zhang.id, 'only')).script.name, '只存过一版');

  // 再清一次也不动最新版；新版到了以后，老的最新版才跟着过期
  assert.deepEqual(await c.app.cleanup(), { run: 0, script: 0, requests: 0 });
  await ingest(c, zhang.key, [script('a-3', 'a', '商品搜索 v3', Date.now())]);
  assert.deepEqual(await c.app.cleanup(), { run: 0, script: 1, requests: 0 });
  assert.equal((await get(zhang.key, zhang.id, 'a')).script.name, '商品搜索 v3');
});
