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
