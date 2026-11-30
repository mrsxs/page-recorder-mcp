// 平台：记录没带平台时中心按自己的规则从网址认；后台改了规则，之前没认出的补上，认过的不动
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCenter, login, admin, personWithKey, ingest, rec } from './helpers.mjs';

const MABANG = { id: 'mabang', name: '马帮', hosts: ['mabangerp.com'] };
const MB_URL = 'https://aamz.mabangerp.com/index.php?mod=order.orderSearch';

async function setup() {
  const c = await startCenter();
  await login(c);
  const p = await personWithKey(c, '平台测试');
  const defaults = (await admin(c, 'GET', '/admin/api/settings')).json.defaultPlatforms;
  return { c, p, defaults };
}
// 按平台筛出来的记录 id（列表默认新的在前，这里排个序好比较）；'' = 没认出平台的
async function idsOf(c, platform) {
  const q = platform ? `platform=${encodeURIComponent(platform)}` : 'platform_empty=1';
  const r = await admin(c, 'GET', `/admin/api/records?${q}&size=200`);
  assert.equal(r.status, 200);
  return r.json.items.map((x) => x.id).sort();
}

test('收到的记录没带平台：按中心的规则从网址认（子域名也算），带了的照扩展的；原样的记录不改', async () => {
  const { c, p, defaults } = await setup();
  try {
    assert.equal((await admin(c, 'POST', '/admin/api/settings/platforms', { platforms: [...defaults, MABANG] })).status, 200);
    const r = await ingest(c, p.key, [
      rec({ id: 'mb-sub', platform: '', url: MB_URL }),
      rec({ id: 'mb-root', platform: '', url: 'https://mabangerp.com/' }),
      rec({ id: 'mb-but-shein', platform: 'shein', url: MB_URL }),
      rec({ id: 'look-alike', platform: '', url: 'https://notmabangerp.com/' }),
      rec({ id: 'no-url', platform: '', url: '' }),
      rec({ id: 'bad-url', platform: '', url: 'not a url' }),
    ]);
    assert.equal(r.msg.accepted.length, 6);
    assert.deepEqual(await idsOf(c, 'mabang'), ['mb-root', 'mb-sub']);
    assert.ok((await idsOf(c, 'shein')).includes('mb-but-shein'));
    assert.deepEqual(await idsOf(c, ''), ['bad-url', 'look-alike', 'no-url']);

    const list = (await admin(c, 'GET', '/admin/api/records?platform=mabang')).json.items;
    const d = await admin(c, 'GET', `/admin/api/records/${list.find((x) => x.id === 'mb-sub').n}`);
    assert.equal(d.json.meta.platform, 'mabang');
    assert.equal(d.json.record.platform, ''); // 原样存的还是扩展发来的
  } finally {
    await c.stop();
  }
});

test('改了平台规则：之前没认出平台的记录按新规则补上，认过的不动；回应里说补了几条', async () => {
  const { c, p, defaults } = await setup();
  try {
    await ingest(c, p.key, [
      rec({ id: 'old-mb', platform: '', url: MB_URL }),
      rec({ id: 'old-temu', platform: 'temu', url: MB_URL }),
      rec({ id: 'old-other', platform: '', url: 'https://erp.other.test/' }),
      rec({ id: 'old-shein', platform: '', url: 'https://sellerhub.shein.com/' }),
    ]);
    // 默认规则下：马帮认不出，SHEIN 进来时就认出了
    assert.deepEqual(await idsOf(c, ''), ['old-mb', 'old-other']);
    assert.ok((await idsOf(c, 'shein')).includes('old-shein'));

    const saved = await admin(c, 'POST', '/admin/api/settings/platforms', { platforms: [...defaults, MABANG] });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.filled, 1);
    assert.deepEqual(await idsOf(c, 'mabang'), ['old-mb']);
    assert.deepEqual(await idsOf(c, 'temu'), ['old-temu']);
    assert.deepEqual(await idsOf(c, ''), ['old-other']);
    // 再存一次没有可补的
    assert.equal((await admin(c, 'POST', '/admin/api/settings/platforms', { platforms: [...defaults, MABANG] })).json.filled, 0);
    // 筛选下拉里有了新平台
    assert.ok((await admin(c, 'GET', '/admin/api/options')).json.platforms.includes('mabang'));
  } finally {
    await c.stop();
  }
});

test('补平台分批做：一批的条数比要补的少也都补全，认不出的跳过', async () => {
  const { c, p } = await setup();
  try {
    const recs = [];
    for (let i = 0; i < 7; i++) recs.push(rec({ id: `b-${i}`, platform: '', url: i % 3 === 0 ? 'https://x.unknown.test/' : MB_URL }));
    await ingest(c, p.key, recs);
    let pauses = 0;
    const filled = await c.app.store.fillPlatforms([MABANG], { batchSize: 2, pause: async () => { pauses++; } });
    assert.equal(filled, 4);
    assert.ok(pauses >= 3, `分了 ${pauses + 1} 批`);
    assert.deepEqual(await idsOf(c, 'mabang'), ['b-1', 'b-2', 'b-4', 'b-5']);
  } finally {
    await c.stop();
  }
});
