// 测试共用：起一个中心（临时数据目录、20000–30000 的随机端口、可以往后拨的时钟、可调小的限额）、
// 按 PROTOCOL.md 自己写的客户端加解密（故意不用服务端的 envelope.js：两边要是错得一样，测试就查不出来）、后台登录。
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApp } = require('../lib/app.js');

export const PASSWORD = 'test-admin-password';
export const DAY = 86400000;

export async function startCenter({ limits, dir, tls } = {}) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'pr-center-'));
  const clock = { offset: 0 };
  const logs = [];
  const app = createApp({ dataDir: dir, adminPassword: PASSWORD, now: () => Date.now() + clock.offset, log: (m) => logs.push(m), limits, tls });
  let port = 0;
  for (let i = 0; !port; i++) {
    try {
      port = await app.listen(20000 + Math.floor(Math.random() * 10000), '127.0.0.1');
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || i > 30) throw e;
      await new Promise((r) => app.server.close(() => r()));
    }
  }
  return {
    app, dir, port, clock, logs, base: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`, cookie: '',
    async stop() {
      await app.close({ timeout: 2000 });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------- 客户端加密（照协议写） ----------

const keyOf = (fullKey, use) => Buffer.from(crypto.hkdfSync('sha256', fullKey, 'page-recorder-report-v1', use, 32));
// aad：接口路径；use：req/res。测试里故意传错来验证服务端拦得住
export function sealReq(fullKey, aad, obj, { use = 'req', plain } = {}) {
  const kid = fullKey.split('_')[1];
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(fullKey, use), iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const body = plain || zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  const data = Buffer.concat([c.update(body), c.final(), c.getAuthTag()]);
  return { v: 1, kid, iv: iv.toString('base64'), data: data.toString('base64') };
}
export function openRes(fullKey, box, aad, use = 'res') {
  const raw = Buffer.from(box.data, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(fullKey, use), Buffer.from(box.iv, 'base64'));
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()])).toString('utf8'));
}
const isBox = (j) => !!j && j.v === 1 && typeof j.iv === 'string' && typeof j.data === 'string';
// 回应的 AAD：路径 + 换行 + 这次请求信封的 iv（base64，和请求里写的一样）
export const resAad = (p, reqBox) => `${p}\n${(typeof reqBox === 'string' ? JSON.parse(reqBox) : reqBox).iv}`;

export async function post(base, p, body, headers = {}) {
  const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 不是 JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}
// 中心的时钟（测试会往后拨），请求里的 ts 跟着它走
export const centerNow = (c) => Date.now() + ((c.clock && c.clock.offset) || 0);
// 发一个协议请求；回应是信封的（成功、认证后的错误）顺手解开放进 msg。
// msg 里没写 ts 就自动补上中心当前时间；要测「缺 ts」就显式写 ts: undefined
export async function send(c, p, fullKey, msg = {}) {
  const body = 'ts' in msg ? msg : { ts: centerNow(c), ...msg };
  const box = sealReq(fullKey, p, body);
  const r = await post(c.base, p, JSON.stringify(box));
  r.box = box;
  if (isBox(r.json)) r.msg = openRes(fullKey, r.json, resAad(p, box));
  return r;
}
export const ingest = (c, key, records) => send(c, '/api/v1/ingest', key, { records });

// 用 http.request 发原始请求：fetch 不让随便写 content-length、不让半路停
export function rawRequest(port, p, { headers = {}, write, onSocket } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (x) => chunks.push(x));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* 不是 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, socket: req.socket });
      });
    });
    if (onSocket) req.on('socket', onSocket);
    req.on('error', (e) => {
      if (e.code === 'ECONNRESET' || e.code === 'EPIPE' || e.code === 'ECONNABORTED') resolve({ status: 0, error: e.code });
      else reject(e);
    });
    if (write) write(req); else req.end();
  });
}

// ---------- 后台 ----------

export async function admin(c, method, p, body, { cookie = c.cookie, csrf = true } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (csrf && method !== 'GET') headers['x-pr-admin'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(c.base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8'); // res.text() 会吃掉 CSV 开头的 BOM
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 导出的 CSV 等 */ }
  return { status: res.status, headers: res.headers, text, json };
}
export async function login(c) {
  const r = await admin(c, 'POST', '/admin/api/login', { password: PASSWORD }, { cookie: '' });
  if (r.status !== 200) throw new Error(`登录失败：${r.status} ${r.text}`);
  c.cookie = r.headers.get('set-cookie').split(';')[0];
  return r;
}
// 新建人员并发一个 Key
export async function personWithKey(c, name) {
  const p = await admin(c, 'POST', '/admin/api/persons', { name });
  if (p.status !== 200) throw new Error(`新建人员失败：${p.text}`);
  const k = await admin(c, 'POST', `/admin/api/persons/${p.json.person.id}/keys`);
  return { id: p.json.person.id, key: k.json.key, kid: k.json.kid };
}

export function rec(over = {}) {
  return {
    id: crypto.randomUUID(),
    type: 'run',
    source: 'popup',
    at: Date.now(),
    browser: { label: '店铺B', instanceId: 'inst-1' },
    machine: 'DESKTOP-01',
    client: { extension: '1.10.0', bridge: '1.10.0' },
    platform: 'shein',
    store: 'SHEIN 美国站',
    script: { id: 's-1', name: 'SHEIN 商品搜索' },
    url: 'https://sellerhub.shein.com/#/goods/list',
    mode: 'api',
    api: 'searchGoods',
    params: { keyword: 'dress' },
    ok: true,
    durationMs: 312,
    data: { list: [] },
    truncated: false,
    ...over,
  };
}
