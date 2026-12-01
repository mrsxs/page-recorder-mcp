// 管理后台：没登录拒绝、登录限速、会话 cookie、缺 x-pr-admin 的改动请求被拒、人员和 Key、设置
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startCenter, login, admin, personWithKey, send, PASSWORD, DAY } from './helpers.mjs';

let c;
before(async () => { c = await startCenter(); });
after(() => c.stop());

test('页面本身不用登录就能打开，带 CSP，不许内联脚本、不许被嵌进别的网页', async () => {
  const r = await fetch(`${c.base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(await r.text(), /数据上报中心/);
  for (const f of ['/app.js', '/style.css']) assert.equal((await fetch(c.base + f)).status, 200, f);
  assert.equal((await fetch(`${c.base}/../lib/store.js`)).status, 404);
  assert.equal((await fetch(`${c.base}/package.json`)).status, 404);
});

test('没登录：管理接口一律 401（读的、改的、导出）', async () => {
  const gets = ['/admin/api/records', '/admin/api/records/1', '/admin/api/options', '/admin/api/persons', '/admin/api/stats',
    '/admin/api/settings', '/admin/api/export.json', '/admin/api/export.csv'];
  for (const p of gets) {
    const r = await admin(c, 'GET', p, undefined, { cookie: '' });
    assert.equal(r.status, 401, p);
    assert.equal(r.json.error, 'unauthorized');
  }
  const posts = ['/admin/api/persons', '/admin/api/persons/1/keys', '/admin/api/keys/abcdefghij/revoke', '/admin/api/keys/abcdefghij/role', '/admin/api/settings/retention', '/admin/api/settings/platforms'];
  for (const p of posts) assert.equal((await admin(c, 'POST', p, {}, { cookie: '' })).status, 401, p);
  // 瞎编的 cookie 也不行
  assert.equal((await admin(c, 'GET', '/admin/api/persons', undefined, { cookie: 'pr_admin=forged' })).status, 401);
  assert.equal((await admin(c, 'GET', '/admin/api/session', undefined, { cookie: '' })).json.loggedIn, false);
});

test('登录：密码对了发 HttpOnly + SameSite=Strict、12 小时的 cookie；登录本身也要 x-pr-admin', async () => {
  const noHeader = await admin(c, 'POST', '/admin/api/login', { password: PASSWORD }, { cookie: '', csrf: false });
  assert.equal(noHeader.status, 403);
  const wrong = await admin(c, 'POST', '/admin/api/login', { password: 'nope' }, { cookie: '' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error, 'bad_password');

  const r = await login(c);
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /^pr_admin=[A-Za-z0-9_-]{40,};/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Max-Age=43200/);
  assert.doesNotMatch(cookie, /Secure/); // 没开 HTTPS 时不能加，不然浏览器不存
  assert.equal((await admin(c, 'GET', '/admin/api/session')).json.loggedIn, true);
  assert.equal((await admin(c, 'GET', '/admin/api/persons')).status, 200);
});

test('登录后，改数据的请求缺 x-pr-admin 头 → 403，什么都没改', async () => {
  const cases = [
    ['/admin/api/persons', { name: '王五' }],
    ['/admin/api/persons/1/keys', {}],
    ['/admin/api/keys/abcdefghij/revoke', {}],
    ['/admin/api/settings/retention', { run: 1, script: 1, requests: 1 }],
    ['/admin/api/settings/platforms', { platforms: [] }],
    ['/admin/api/keys/abcdefghij/role', { role: 'admin' }],
    ['/admin/api/logout', {}],
  ];
  for (const [p, body] of cases) {
    const r = await admin(c, 'POST', p, body, { csrf: false });
    assert.equal(r.status, 403, p);
    assert.equal(r.json.error, 'csrf');
  }
  const persons = (await admin(c, 'GET', '/admin/api/persons')).json.persons;
  assert.equal(persons.some((p) => p.name === '王五'), false);
  assert.deepEqual((await admin(c, 'GET', '/admin/api/settings')).json.retention, { run: 0, script: 0, requests: 0 });
  assert.equal((await admin(c, 'GET', '/admin/api/session')).json.loggedIn, true); // 没退出
});

test('人员和 Key：新建人员（重名拒绝）、发 Key（全文只回这一次）、停用、看最后使用时间', async () => {
  const p = await personWithKey(c, '赵六');
  assert.match(p.key, /^prk_[a-z0-9]{10}_[a-z2-7]{32}$/);
  const dup = await admin(c, 'POST', '/admin/api/persons', { name: '赵六' });
  assert.equal(dup.status, 400);
  assert.match(dup.json.message, /已经有/);
  assert.equal((await admin(c, 'POST', '/admin/api/persons', { name: '   ' })).status, 400);
  assert.equal((await admin(c, 'POST', '/admin/api/persons/99999/keys')).status, 400);

  let list = await admin(c, 'GET', '/admin/api/persons');
  // 列表里不带 Key 全文
  assert.equal(list.text.includes(p.key.split('_')[2]), false);
  let k = list.json.persons.find((x) => x.name === '赵六').keys[0];
  assert.equal(k.kid, p.kid);
  assert.equal(k.last_used_at, null);
  assert.equal(k.revoked_at, null);

  await send(c, '/api/v1/ping', p.key);
  list = await admin(c, 'GET', '/admin/api/persons');
  k = list.json.persons.find((x) => x.name === '赵六').keys[0];
  assert.ok(k.last_used_at > 0);

  assert.equal((await admin(c, 'POST', `/admin/api/keys/${p.kid}/revoke`)).status, 200);
  k = (await admin(c, 'GET', '/admin/api/persons')).json.persons.find((x) => x.name === '赵六').keys[0];
  assert.ok(k.revoked_at > 0);
  assert.equal((await send(c, '/api/v1/ping', p.key)).msg.error, 'revoked');
  assert.equal((await admin(c, 'POST', '/admin/api/keys/zzzzzzzzzz/revoke')).status, 400);
});

test('设置：保留期要是 0–36500 的整数；平台规则格式不对拒绝并说明，改了以后 config 发新的', async () => {
  assert.equal((await admin(c, 'POST', '/admin/api/settings/retention', { run: -1, script: 0, requests: 0 })).status, 400);
  assert.equal((await admin(c, 'POST', '/admin/api/settings/retention', { run: 1.5, script: 0, requests: 0 })).status, 400);
  const ok = await admin(c, 'POST', '/admin/api/settings/retention', { run: 7, script: 0, requests: 30 });
  assert.deepEqual(ok.json.retention, { run: 7, script: 0, requests: 30 });
  assert.deepEqual((await admin(c, 'GET', '/admin/api/settings')).json.retention, { run: 7, script: 0, requests: 30 });

  const bads = [
    'x',
    [{ id: 'Bad Id', name: 'x', hosts: ['a.com'] }],
    [{ id: 'a', name: 'A', hosts: ['a.com'] }, { id: 'a', name: 'B', hosts: ['b.com'] }],
    [{ id: 'a', name: '', hosts: ['a.com'] }],
    [{ id: 'a', name: 'A', hosts: [] }],
    [{ id: 'a', name: 'A', hosts: ['https://a.com/x'] }],
  ];
  for (const platforms of bads) {
    const r = await admin(c, 'POST', '/admin/api/settings/platforms', { platforms });
    assert.equal(r.status, 400, JSON.stringify(platforms));
    assert.equal(typeof r.json.message, 'string');
  }
  const saved = await admin(c, 'POST', '/admin/api/settings/platforms', { platforms: [{ id: 'shein', name: ' SHEIN ', hosts: ['.SHEIN.com', 'shein.com', 'sheincorp.cn'] }] });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.platforms, [{ id: 'shein', name: 'SHEIN', hosts: ['shein.com', 'sheincorp.cn'] }]);

  const p = await personWithKey(c, '配置测试');
  const cfg = await send(c, '/api/v1/config', p.key);
  assert.deepEqual(cfg.msg.platforms, saved.json.platforms);
  // 默认规则一直给得出来（「填入默认规则」用）
  assert.equal((await admin(c, 'GET', '/admin/api/settings')).json.defaultPlatforms.length, 13);
});

test('会话 12 小时过期；退出登录后 cookie 失效', async () => {
  await login(c);
  c.clock.offset = 12 * 3600 * 1000 - 60000;
  assert.equal((await admin(c, 'GET', '/admin/api/persons')).status, 200);
  c.clock.offset = 12 * 3600 * 1000 + 1000;
  assert.equal((await admin(c, 'GET', '/admin/api/persons')).status, 401);
  c.clock.offset = 0;

  await login(c);
  const out = await admin(c, 'POST', '/admin/api/logout', {});
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await admin(c, 'GET', '/admin/api/persons')).status, 401);
});

test('登录连错 5 次就限速：密码对了也先 429，过一阵子才行', async () => {
  const d = await startCenter();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await admin(d, 'POST', '/admin/api/login', { password: `wrong${i}` }, { cookie: '' })).status, 401);
    const blocked = await admin(d, 'POST', '/admin/api/login', { password: PASSWORD }, { cookie: '' });
    assert.equal(blocked.status, 429);
    assert.match(blocked.json.message, /分钟后再试/);
    d.clock.offset = 61 * 1000; // 第一次锁 1 分钟
    assert.equal((await admin(d, 'POST', '/admin/api/login', { password: PASSWORD }, { cookie: '' })).status, 200);
  } finally {
    d.clock.offset = 0;
    await d.stop();
  }
});

test('时间拨到很久以后，Key 的最后使用时间跟着假时钟走（确认测试时钟接上了）', async () => {
  await login(c);
  const p = await personWithKey(c, '时钟');
  c.clock.offset = 3 * DAY;
  await send(c, '/api/v1/ping', p.key);
  c.clock.offset = 0;
  const k = (await admin(c, 'GET', '/admin/api/persons')).json.persons.find((x) => x.name === '时钟').keys[0];
  assert.ok(k.last_used_at > Date.now() + 2 * DAY);
});

test('登录并发绕不过限速：同一个地址一下子发 20 个错密码，最多比对 5 次就锁住，密码对了也 429', async () => {
  const d = await startCenter();
  try {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => admin(d, 'POST', '/admin/api/login', { password: `wrong${i}` }, { cookie: '' })));
    const counts = {};
    for (const r of all) counts[r.status] = (counts[r.status] || 0) + 1;
    assert.ok((counts[401] || 0) <= 5, JSON.stringify(counts));
    assert.equal((counts[401] || 0) + (counts[429] || 0), 20, JSON.stringify(counts));
    // 再串行补到 5 次失败，之后就锁住
    for (let i = counts[401] || 0; i < 5; i++) await admin(d, 'POST', '/admin/api/login', { password: 'nope' }, { cookie: '' });
    assert.equal((await admin(d, 'POST', '/admin/api/login', { password: PASSWORD }, { cookie: '' })).status, 429);
  } finally {
    await d.stop();
  }
});
