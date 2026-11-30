// 上报信封（格式见 PROTOCOL.md）：桥接发来的请求、中心回的应答都装在这里面，局域网抓包看不到内容。
// Key 全文经 HKDF 派生出请求、回应各一把 AES-256-GCM 密钥；明文是 gzip 过的 JSON；
// 接口路径作为 AAD 一起参与校验：截下来的信封挪到别的接口上解不开。
// 写法照 bridge/lan.js 的 seal/open，多了 gzip、kid 和 AAD：kid 是公开的，用来找是哪个 Key，真正的钥匙是全文。
'use strict';
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');

const gzip = promisify(zlib.gzip);

const SALT = 'page-recorder-report-v1';
const KID_RE = /^[a-z0-9]{10}$/;
const KEY_RE = /^prk_([a-z0-9]{10})_([a-z2-7]{32})$/;
const KID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const B32_CHARS = 'abcdefghijklmnopqrstuvwxyz234567';

// 出错时带上协议里的错误代码，接口那边直接拿去回
class EnvelopeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// 请求和回应各用一把：拿到的回应不能当请求发回去
const keyOf = (fullKey, use) => Buffer.from(crypto.hkdfSync('sha256', fullKey, SALT, use, 32));

const randomSecret = () => Array.from(crypto.randomBytes(32), (b) => B32_CHARS[b & 31]).join('');
// 新 Key：kid 10 位小写字母数字，secret 32 位 base32（160 bit）。
// kid 用拒绝采样（36 不整除 256，直接取余会偏），secret 每个字节取低 5 位正好不偏
function newKey() {
  let kid = '';
  while (kid.length < 10) {
    for (const b of crypto.randomBytes(16)) if (b < 252 && kid.length < 10) kid += KID_CHARS[b % 36];
  }
  return { kid, key: `prk_${kid}_${randomSecret()}` };
}
const validKey = (key) => KEY_RE.test(String(key || ''));
// kid 不存在时拿来「解」的假 Key：照样跑一遍 HKDF 和解密，让回应、耗时都和 secret 不对时一样，没法靠它试出哪些 kid 存在
const FAKE_SECRET = randomSecret();
const fakeKey = (kid) => `prk_${kid}_${FAKE_SECRET}`;

// 只看格式：v、kid、iv、data 都在，iv 是 12 字节，密文至少有 tag 那 16 字节。格式不对返回 null
function parseBox(box) {
  if (!box || typeof box !== 'object' || Array.isArray(box)) return null;
  if (box.v !== 1 || typeof box.kid !== 'string' || !KID_RE.test(box.kid)) return null;
  if (typeof box.iv !== 'string' || typeof box.data !== 'string') return null;
  const iv = Buffer.from(box.iv, 'base64');
  const raw = Buffer.from(box.data, 'base64');
  if (iv.length !== 12 || raw.length < 17) return null;
  return { kid: box.kid, iv, raw };
}

// 解密并校验（AES-GCM 的 tag + AAD）。Key 不对、内容被改过、挪了接口都返回 null；通过了才算确认是这个 Key 发的
function decrypt(key, parsed, aad) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, parsed.iv);
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(parsed.raw.subarray(parsed.raw.length - 16));
    return Buffer.concat([d.update(parsed.raw.subarray(0, parsed.raw.length - 16)), d.final()]);
  } catch (e) {
    return null;
  }
}

// 解压：边解边数，超过 max 是 too_large；take(n) 向全局预算要内存，要不到是 busy（防 gzip 炸弹、防几个大请求一起把内存撑爆）。
// 不是 gzip 是 bad_request：到这一步 Key 已经核对过了，是发送端的毛病
function inflate(gz, max, take = () => true) {
  return new Promise((resolve, reject) => {
    const z = zlib.createGunzip();
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (e) => {
      if (done) return;
      done = true;
      chunks.length = 0;
      z.destroy();
      reject(e);
    };
    z.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > max) return fail(new EnvelopeError('too_large', `解压后超过 ${Math.round(max / 1048576)} MB，请拆小再发`));
      if (!take(c.length)) return fail(new EnvelopeError('busy', '中心正忙，请稍后再发'));
      chunks.push(c);
    });
    z.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, size));
    });
    z.on('error', () => fail(new EnvelopeError('bad_request', '解开后不是 gzip 数据')));
    z.end(gz);
  });
}

// 装回应：用 res 密钥、同一个接口路径做 AAD，不带 kid
async function seal(key, obj, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const gz = await gzip(Buffer.from(JSON.stringify(obj), 'utf8'));
  const data = Buffer.concat([c.update(gz), c.final(), c.getAuthTag()]);
  return { v: 1, iv: iv.toString('base64'), data: data.toString('base64') };
}

module.exports = { keyOf, newKey, validKey, fakeKey, parseBox, decrypt, inflate, seal, EnvelopeError, KID_RE, KEY_RE };
