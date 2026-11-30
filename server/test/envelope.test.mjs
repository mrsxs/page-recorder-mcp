// 信封：照协议写的客户端加密，和服务端的 envelope.js 互相解得开；Key 不对、被改过、挪了接口（AAD）、gzip 炸弹都拦得住
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { sealReq, openRes } from './helpers.mjs';

const E = createRequire(import.meta.url)('../lib/envelope.js');
const KEY = 'prk_abcdefghij_' + 'a2'.repeat(16);
const P = '/api/v1/ingest';
const reqKey = () => E.keyOf(KEY, 'req');

test('新 Key 的格式：prk_<10 位小写字母数字>_<32 位 base32>，每次都不一样', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const { kid, key } = E.newKey();
    assert.match(key, /^prk_[a-z0-9]{10}_[a-z2-7]{32}$/);
    assert.equal(key.split('_')[1], kid);
    assert.ok(E.validKey(key));
    seen.add(key);
  }
  assert.equal(seen.size, 200);
  assert.ok(E.validKey(E.fakeKey('abcdefghij')));
});

test('客户端按协议封的请求（路径做 AAD），服务端解得开', async () => {
  const msg = { ts: 1, records: [{ id: 'x', type: 'run', data: { 中文: '店铺', n: 1 } }] };
  const parsed = E.parseBox(sealReq(KEY, P, msg));
  assert.equal(parsed.kid, 'abcdefghij');
  const gz = E.decrypt(reqKey(), parsed, P);
  assert.ok(gz);
  assert.deepEqual(JSON.parse(await E.inflate(gz, 1 << 20)), msg);
});

test('AAD 绑定接口路径：同一个信封换个路径就解不开', () => {
  const box = sealReq(KEY, '/api/v1/ping', { ts: 1 });
  assert.ok(E.decrypt(reqKey(), E.parseBox(box), '/api/v1/ping'));
  assert.equal(E.decrypt(reqKey(), E.parseBox(box), '/api/v1/ingest'), null);
  assert.equal(E.decrypt(reqKey(), E.parseBox(sealReq(KEY, '', { ts: 1 })), '/api/v1/ping'), null);
});

test('服务端的回应用 res 密钥 + 同一路径、不带 kid：客户端解得开；换 req 密钥或换路径解不开', async () => {
  const box = await E.seal(E.keyOf(KEY, 'res'), { ok: true, person: '张三' }, P);
  assert.equal(box.v, 1);
  assert.equal('kid' in box, false);
  assert.deepEqual(openRes(KEY, box, P), { ok: true, person: '张三' });
  assert.throws(() => openRes(KEY, box, P, 'req'));
  assert.throws(() => openRes(KEY, box, '/api/v1/ping'));
});

test('Key 不对、密文被改过、用 res 密钥封的请求：都解不开', () => {
  const other = 'prk_abcdefghij_' + 'b3'.repeat(16);
  assert.equal(E.decrypt(reqKey(), E.parseBox(sealReq(other, P, { ts: 1 })), P), null);
  const box = sealReq(KEY, P, { ts: 1 });
  const raw = Buffer.from(box.data, 'base64');
  raw[3] ^= 1;
  assert.equal(E.decrypt(reqKey(), E.parseBox({ ...box, data: raw.toString('base64') }), P), null);
  assert.equal(E.decrypt(reqKey(), E.parseBox(sealReq(KEY, P, { ts: 1 }, { use: 'res' })), P), null);
});

test('解压：不是 gzip → bad_request；超过上限 → too_large；预算不够 → busy', async () => {
  await assert.rejects(E.inflate(Buffer.from('{"ts":1}'), 1 << 20), { code: 'bad_request' });
  // 几十 KB 的 gzip 能解出 8 MB：按上限拦下
  const bomb = zlib.gzipSync(Buffer.alloc(8 << 20, 0x20));
  assert.ok(bomb.length < 64 * 1024);
  await assert.rejects(E.inflate(bomb, 1 << 20), { code: 'too_large' });
  let used = 0;
  await assert.rejects(E.inflate(bomb, 16 << 20, (n) => { if (used + n > (1 << 20)) return false; used += n; return true; }), { code: 'busy' });
  assert.equal((await E.inflate(zlib.gzipSync('abc'), 10)).toString(), 'abc');
});

test('信封格式不对：parseBox 返回 null', () => {
  const good = sealReq(KEY, P, { ts: 1 });
  for (const bad of [null, [], 'x', { ...good, v: 2 }, { ...good, kid: 'ABCDEFGHIJ' }, { ...good, kid: 'short' },
    { ...good, iv: Buffer.alloc(8).toString('base64') }, { ...good, data: Buffer.alloc(10).toString('base64') }, { ...good, data: 1 }]) {
    assert.equal(E.parseBox(bad), null, JSON.stringify(bad));
  }
});
