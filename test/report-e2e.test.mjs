// 端到端：桥接的上报（bridge/report.js）发给真的中心（server/），后台查得到。中心要 node:sqlite（Node 22.5+），老版本跳过
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let hasSqlite = true;
try { require('node:sqlite'); } catch (e) { hasSqlite = false; }

test('端到端：桥接发到中心，按人员、店铺、关键词（含数字）查得到；停用 Key 后桥接停发、数据留着', { skip: !hasSqlite && '这个 Node 没有 node:sqlite' }, async () => {
  const H = await import('../server/test/helpers.mjs');
  const { createReporter } = require('../bridge/report.js');
  const c = await H.startCenter();
  const dir = mkdtempSync(join(tmpdir(), 'pr-e2e-'));
  try {
    await H.login(c);
    const zhang = await H.personWithKey(c, '张三');
    writeFileSync(join(dir, 'report.json'), JSON.stringify({ url: c.base }));
    const rp = createReporter({ dir, version: '9.9.9', machine: 'PC-张三' });
    const st = await rp.setConfig({ key: zhang.key });
    assert.deepEqual(st.test, { ok: true, person: '张三' });
    assert.ok(st.platforms.some((p) => p.id === 'shein'), '中心下发了平台规则');

    rp.enqueue([
      { id: crypto.randomUUID(), type: 'run', source: 'ai', at: Date.now(), platform: 'shein', store: 'SHEIN 美国站', script: { id: 's1', name: 'SHEIN 商品搜索' }, mode: 'api', params: { keyword: '手机壳' }, ok: true, data: { list: [{ skc: 'sz2311081', orderNo: 880012345 }] } },
      { id: crypto.randomUUID(), type: 'requests', source: 'recording', at: Date.now(), platform: 'temu', store: 'Temu 店', script: { id: 's2', name: 'Temu 订单' }, data: { events: [] } },
    ], { profile: '店铺B', instanceId: 'inst-1' });
    await rp.flush();
    assert.equal(rp.status().queued, 0);
    assert.equal(rp.status().sent, 2);

    const list = async (qs) => (await H.admin(c, 'GET', '/admin/api/records?' + qs)).json;
    let r = await list('store=' + encodeURIComponent('SHEIN 美国站'));
    assert.equal(r.total, 1);
    assert.equal(r.items[0].machine, 'PC-张三');
    r = await list('q=' + encodeURIComponent('手机壳'));
    assert.equal(r.total, 1);
    r = await list('q=880012345');
    assert.equal(r.total, 1, '数字也能搜到');
    r = await list('person=' + zhang.id + '&type=requests');
    assert.equal(r.total, 1);

    // 停用 Key：桥接停发，新记录留在发件箱
    const rv = await H.admin(c, 'POST', `/admin/api/keys/${zhang.kid}/revoke`);
    assert.equal(rv.status, 200, rv.text);
    rp.enqueue([{ id: crypto.randomUUID(), type: 'run', at: Date.now(), ok: true }]);
    await rp.flush();
    assert.match(rp.status().blocked, /停用/);
    assert.equal(rp.status().queued, 1);
    rp.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await c.stop();
  }
});
