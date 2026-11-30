// 脚本同步：自己各台电脑传的脚本互相拿得到，别人的要作者「共享到团队」才拿得到；每条只给最新的那版
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCenter, login, admin, personWithKey, ingest, send, rec, centerNow } from './helpers.mjs';

const pkg = (name, mark = '') => ({ format: 'page-recorder-package', version: 1, name, item: { name, state: { startUrl: 'https://sellerhub.shein.com/' }, events: [{ kind: 'step', mark }] } });
const script = (id, name, at, over = {}) => rec({ type: 'script', source: 'recording', at, script: { id, name }, data: pkg(name, `v@${at}`), ...over });
const list = async (c, key) => (await send(c, '/api/v1/scripts', key)).msg;
const get = async (c, key, person, id) => (await send(c, '/api/v1/scripts/get', key, { person, id })).msg;
const share = async (c, key, id, on) => (await send(c, '/api/v1/scripts/share', key, { id, on })).msg;

async function setup() {
  const c = await startCenter();
  await login(c);
  const zhang = await personWithKey(c, '张三');
  const li = await personWithKey(c, '李四');
  return { c, zhang, li };
}

test('自己的脚本：各台电脑、各个浏览器传的都列出来，每条只给保存时间最新的那版；拿得到完整录制包', async () => {
  const { c, zhang } = await setup();
  try {
    const t = centerNow(c) - 60000;
    // 同一条脚本 a：电脑 1 存了两版，电脑 2 又存了一版更新的；后到的旧版（离线补发）不算最新
    await ingest(c, zhang.key, [
      script('a', '商品搜索', t, { machine: 'PC-1', browser: { label: '主 Chrome', instanceId: 'i-1' } }),
      script('a', '商品搜索 v2', t + 1000, { machine: 'PC-1', browser: { label: '主 Chrome', instanceId: 'i-1' } }),
      script('b', '订单导出', t + 500),
    ]);
    await ingest(c, zhang.key, [script('a', '商品搜索 v3', t + 3000, { machine: 'PC-2', browser: { label: '店铺B', instanceId: 'i-2' } })]);
    await ingest(c, zhang.key, [script('a', '商品搜索 旧版补发', t + 2000)]);
    // 不是脚本的记录、没有脚本 id 的不算
    await ingest(c, zhang.key, [rec({ script: { id: 'a', name: '运行结果' } }), script('', '没 id', t)]);

    const r = await list(c, zhang.key);
    assert.equal(r.ok, true);
    assert.equal(r.person, '张三');
    assert.deepEqual(r.mine.map((x) => [x.id, x.name]), [['a', '商品搜索 v3'], ['b', '订单导出']]);
    const a = r.mine[0];
    assert.equal(a.savedAt, t + 3000);
    assert.equal(a.machine, 'PC-2');
    assert.deepEqual(a.browser, { label: '店铺B', instanceId: 'i-2' });
    assert.equal(a.shared, false);
    assert.equal(typeof a.version, 'string');
    assert.deepEqual(r.team, []);

    const g = await get(c, zhang.key, zhang.id, 'a');
    assert.equal(g.script.version, a.version);
    assert.equal(g.script.name, '商品搜索 v3');
    assert.equal(g.script.data.item.events[0].mark, `v@${t + 3000}`);
  } finally {
    await c.stop();
  }
});

test('别人的脚本：作者共享到团队之前列表里没有、也拿不到；共享后能拿最新版，取消共享后又拿不到', async () => {
  const { c, zhang, li } = await setup();
  try {
    const t = centerNow(c) - 60000;
    await ingest(c, zhang.key, [script('a', '张三的脚本', t), script('b', '没共享的', t)]);

    assert.deepEqual((await list(c, li.key)).team, []);
    const before = await get(c, li.key, zhang.id, 'a');
    assert.equal(before.script, null);
    assert.match(before.reason, /没有这条脚本|取消共享/);

    const s = await share(c, zhang.key, 'a', true);
    assert.deepEqual(s, { ok: true, shared: true, exists: true, savedAt: t });
    let team = (await list(c, li.key)).team;
    assert.deepEqual(team.map((x) => [x.person, x.personId, x.id, x.name]), [['张三', zhang.id, 'a', '张三的脚本']]);
    assert.equal(team[0].machine, undefined, '别人的不给电脑名、浏览器');
    assert.equal(team[0].browser, undefined);
    assert.equal((await list(c, zhang.key)).mine.find((x) => x.id === 'a').shared, true);
    // 作者又存了新版：队友拿到的跟着是新版
    await ingest(c, zhang.key, [script('a', '张三的脚本 v2', t + 1000)]);
    team = (await list(c, li.key)).team;
    assert.equal(team[0].name, '张三的脚本 v2');
    assert.equal((await get(c, li.key, zhang.id, 'a')).script.name, '张三的脚本 v2');
    // 没共享的那条照样拿不到
    assert.equal((await get(c, li.key, zhang.id, 'b')).script, null);

    assert.deepEqual(await share(c, zhang.key, 'a', false), { ok: true, shared: false, exists: true, savedAt: t + 1000 });
    assert.deepEqual((await list(c, li.key)).team, []);
    assert.equal((await get(c, li.key, zhang.id, 'a')).script, null);
  } finally {
    await c.stop();
  }
});

test('共享只管自己名下的：别人传了同 id 的脚本不会被带出来；还没传上来的先记下，传上来就出现', async () => {
  const { c, zhang, li } = await setup();
  try {
    const t = centerNow(c) - 60000;
    await ingest(c, li.key, [script('x', '李四自己的 x', t)]);
    // 张三共享一条自己还没传上来的 x：先记下（exists: false），不会把李四的 x 共享出去
    assert.deepEqual(await share(c, zhang.key, 'x', true), { ok: true, shared: true, exists: false, savedAt: 0 });
    assert.deepEqual((await list(c, zhang.key)).sharedIds, ['x'], '还没传上来就共享的也列在 sharedIds 里（扩展按它显示「取消团队共享」）');
    const other = await personWithKey(c, '王五');
    assert.deepEqual((await list(c, other.key)).team, []);
    assert.equal((await get(c, other.key, li.id, 'x')).script, null);
    await ingest(c, zhang.key, [script('x', '张三的 x', t + 1000)]);
    assert.deepEqual((await list(c, other.key)).team.map((x) => [x.person, x.name]), [['张三', '张三的 x']]);
    // 李四看团队列表：只有张三的 x；自己的 x 在 mine 里
    const l = await list(c, li.key);
    assert.deepEqual(l.team.map((x) => x.person), ['张三']);
    assert.deepEqual(l.mine.map((x) => x.name), ['李四自己的 x']);
  } finally {
    await c.stop();
  }
});

test('太大只传了预览的脚本：列表里标出来，拿的时候说明原因；参数不对、Key 停用照规矩拒', async () => {
  const { c, zhang } = await setup();
  try {
    const t = centerNow(c) - 60000;
    await ingest(c, zhang.key, [script('big', '大脚本', t, { data: { preview: '{"format":"page-rec' }, truncated: true })]);
    const r = await list(c, zhang.key);
    assert.equal(r.mine[0].tooLarge, true);
    const g = await get(c, zhang.key, zhang.id, 'big');
    assert.equal(g.script, null);
    assert.match(g.reason, /太大/);

    for (const body of [{ person: 'x', id: 'big' }, { person: zhang.id, id: '' }, { person: zhang.id, id: 'a'.repeat(257) }]) {
      const x = await send(c, '/api/v1/scripts/get', zhang.key, body);
      assert.equal(x.status, 422, JSON.stringify(body));
      assert.equal(x.msg.error, 'bad_request');
    }
    assert.equal((await send(c, '/api/v1/scripts/share', zhang.key, { id: 'big', on: 'yes' })).status, 422);

    assert.equal((await admin(c, 'POST', `/admin/api/keys/${zhang.kid}/revoke`)).status, 200);
    const revoked = await send(c, '/api/v1/scripts', zhang.key);
    assert.equal(revoked.status, 401);
    assert.equal(revoked.msg.error, 'revoked');
  } finally {
    await c.stop();
  }
});
