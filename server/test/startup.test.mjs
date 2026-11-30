// 入口 index.js：没设 ADMIN_PASSWORD 不启动；设了能起来、SIGTERM 正常退出；backup.js 备份出能打开的库；
// 启动时收紧数据目录和库文件的权限；停机等进行中的请求处理完；可选 HTTPS
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import https from 'node:https';
import { startCenter, login, personWithKey, sealReq, openRes, resAad, rawRequest, PASSWORD } from './helpers.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const index = path.join(root, 'index.js');
const env = (extra) => {
  const e = { ...process.env, ...extra };
  if (!extra.ADMIN_PASSWORD) delete e.ADMIN_PASSWORD;
  return e;
};

test('没设 ADMIN_PASSWORD：拒绝启动，说明怎么设，也不建数据库', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-center-'));
  try {
    const r = spawnSync(process.execPath, [index], { env: env({ DATA_DIR: dir, PORT: '29999' }), encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ADMIN_PASSWORD/);
    assert.equal(fs.existsSync(path.join(dir, 'report.db')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function start(dir) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 10000);
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', index], {
      env: env({ DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', ADMIN_PASSWORD: 'startup-test-password' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`没起来：${out}`)); }, 15000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('已启动')) { clearTimeout(timer); resolve({ child, port }); } });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => { clearTimeout(timer); reject(Object.assign(new Error(`退出了 ${code}：${out}`), { out })); });
  });
}

test('设了密码：能起来、/healthz 通、SIGTERM 正常退出；数据库文件只有自己能读写；backup.js 能在线备份', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-center-'));
  try {
    let s;
    for (let i = 0; !s; i++) {
      try { s = await start(dir); } catch (e) { if (i > 5 || !/端口被占用/.test(e.out || '')) throw e; }
    }
    const r = await fetch(`http://127.0.0.1:${s.port}/healthz`);
    assert.equal(await r.text(), 'ok');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'report.db')).mode & 0o077, 0);

    const to = path.join(dir, 'copy.db');
    const b = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'backup.js'), to], { env: env({ DATA_DIR: dir }), encoding: 'utf8', timeout: 15000 });
    assert.equal(b.status, 0, b.stderr);
    const db = new DatabaseSync(to, { readOnly: true });
    assert.ok(db.prepare("SELECT v FROM meta WHERE k = 'platforms'").get().v.includes('shein'));
    db.close();

    const exited = new Promise((resolve) => s.child.on('exit', (code, sig) => resolve({ code, sig })));
    s.child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 0, sig: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动时收紧权限：已经存在的数据目录改成 700，库文件和 -wal、-shm 改成 600', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-center-'));
  fs.chmodSync(dir, 0o755);
  const db = new DatabaseSync(path.join(dir, 'report.db'));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE x (a); INSERT INTO x VALUES (1);');
  db.close();
  fs.chmodSync(path.join(dir, 'report.db'), 0o644);
  const c = await startCenter({ dir });
  try {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const f of ['report.db', 'report.db-wal', 'report.db-shm']) {
      const file = path.join(dir, f);
      if (fs.existsSync(file)) assert.equal(fs.statSync(file).mode & 0o777, 0o600, f);
    }
  } finally {
    await c.stop();
  }
});

test('停机：不再接新请求，等进行中的请求处理完再关库（请求体发到一半也等它发完）', async () => {
  const c = await startCenter();
  let closed = false;
  try {
    await login(c);
    const p = await personWithKey(c, '停机');
    const body = JSON.stringify(sealReq(p.key, '/api/v1/ping', { ts: Date.now() }));
    const half = body.length >> 1;
    let resume;
    const pending = rawRequest(c.port, '/api/v1/ping', {
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      write: (req) => { req.write(body.slice(0, half)); resume = () => req.end(body.slice(half)); },
    });
    await new Promise((r) => setTimeout(r, 50));
    const closing = c.app.close({ timeout: 5000 }).then(() => { closed = true; });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(closed, false, '还有请求没处理完，不该关');
    await assert.rejects(fetch(`${c.base}/healthz`)); // 新连接不接了
    resume();
    const r = await pending;
    assert.equal(r.status, 200);
    assert.equal(openRes(p.key, r.json, resAad('/api/v1/ping', body)).person, '停机');
    await closing;
    assert.equal(closed, true);
  } finally {
    await c.stop();
  }
});

test('停机超时：进行中的请求一直不发完，到点强行断开，照样关得掉', async () => {
  const c = await startCenter();
  const pending = rawRequest(c.port, '/api/v1/ping', {
    headers: { 'content-type': 'application/json', 'content-length': '1000' },
    write: (req) => req.write('{"v":1'),
  });
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  await c.app.close({ timeout: 200 });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal((await pending).status, 0);
  await c.stop();
});

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;
test('HTTPS：TLS_CERT、TLS_KEY 只设一个不启动；都设了用 HTTPS，会话 cookie 带 Secure，健康检查走 HTTPS', { skip: !hasOpenssl && '没有 openssl 命令，生成不了测试证书' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-tls-'));
  try {
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    const g = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=127.0.0.1'], { encoding: 'utf8' });
    assert.equal(g.status, 0, g.stderr);

    const half = spawnSync(process.execPath, [index], { env: env({ ADMIN_PASSWORD: 'x'.repeat(12), DATA_DIR: path.join(dir, 'd1'), PORT: '29998', TLS_CERT: cert }), encoding: 'utf8', timeout: 15000 });
    assert.equal(half.status, 1);
    assert.match(half.stderr, /TLS_CERT 和 TLS_KEY/);

    const c = await startCenter({ tls: { cert: fs.readFileSync(cert), key: fs.readFileSync(key) } });
    try {
      const ca = fs.readFileSync(cert);
      const call = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', port: c.port, path: p, method, ca, checkServerIdentity: () => undefined, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
          const chunks = [];
          res.on('data', (x) => chunks.push(x));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
        });
        req.on('error', reject);
        req.end(body);
      });
      const r = await call('POST', '/admin/api/login', JSON.stringify({ password: PASSWORD }), { 'x-pr-admin': '1' });
      assert.equal(r.status, 200);
      assert.match(r.headers['set-cookie'][0], /; Secure/);
      // 上报接口在 HTTPS 上照常
      c.cookie = r.headers['set-cookie'][0].split(';')[0];
      const person = await call('POST', '/admin/api/persons', JSON.stringify({ name: 'TLS' }), { 'x-pr-admin': '1', cookie: c.cookie });
      const k = await call('POST', `/admin/api/persons/${person.json.person.id}/keys`, '{}', { 'x-pr-admin': '1', cookie: c.cookie });
      const pingBox = sealReq(k.json.key, '/api/v1/ping', { ts: Date.now() });
      const ping = await call('POST', '/api/v1/ping', JSON.stringify(pingBox));
      assert.equal(openRes(k.json.key, ping.json, resAad('/api/v1/ping', pingBox)).person, 'TLS');
      // 中心就跑在这个进程里，不能用 spawnSync（会把自己卡住，健康检查连不上）
      const hc = spawn(process.execPath, [path.join(root, 'healthcheck.js')], { env: env({ PORT: String(c.port), TLS_CERT: cert, TLS_KEY: key }), stdio: 'ignore' });
      assert.equal(await new Promise((resolve) => hc.on('exit', resolve)), 0);
    } finally {
      await c.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
