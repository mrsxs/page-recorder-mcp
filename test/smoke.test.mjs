// 冒烟测试：所有脚本能解析；桥接服务能启动并应答；extension 子命令能生成可加载的扩展目录
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync, chmodSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const server = join(root, 'bridge', 'server.js');
// 桥接写的口令文件、后台桥接的日志放临时目录，不碰 ~/.page-recorder
process.env.PR_BRIDGE_DIR = mkdtempSync(join(tmpdir(), 'pr-state-'));
writeFileSync(join(process.env.PR_BRIDGE_DIR, 'trusted-extensions.json'), JSON.stringify({ ids: ['abcdef'] })); // 测试用的假扩展：桥接认得它

test('所有脚本语法正确', () => {
  for (const f of ['bridge/server.js', 'background.js', 'content/recorder.js', 'inject/hook.js', 'lib/runtime.js', 'lib/exporter.js', 'popup/popup.js']) {
    const r = spawnSync(process.execPath, ['--check', join(root, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test('manifest 和 package.json 版本一致', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, pkg.version);
});

test('--version 输出包版本', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const r = spawnSync(process.execPath, [server, '--version'], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), pkg.version);
});

test('extension 子命令生成扩展目录', () => {
  const out = mkdtempSync(join(tmpdir(), 'pr-ext-'));
  try {
    const r = spawnSync(process.execPath, [server, 'extension', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const f of ['manifest.json', 'background.js', 'content/recorder.js', 'inject/hook.js', 'lib/runtime.js', 'lib/exporter.js', 'popup/popup.html', 'icons/icon128.png']) {
      assert.ok(existsSync(join(out, f)), `缺少 ${f}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('extension 子命令：中文路径下再生成一次（覆盖已有文件）也成功', () => {
  const base = mkdtempSync(join(tmpdir(), 'pr-ext-'));
  const out = join(base, '靖云', 'page-recorder-1.6.0');
  try {
    for (let i = 0; i < 2; i++) {
      // 第二次：旧文件内容不同、还是只读的，照样换成新的
      if (i === 1) { writeFileSync(join(out, 'lib', 'runtime.js'), 'old'); chmodSync(join(out, 'lib', 'runtime.js'), 0o444); }
      const r = spawnSync(process.execPath, [server, 'extension', out], { encoding: 'utf8', env: { ...process.env, PR_BRIDGE_DIR: join(base, 'state') } });
      assert.equal(r.status, 0, r.stderr);
    }
    assert.equal(readFileSync(join(out, 'lib', 'runtime.js'), 'utf8'), readFileSync(join(root, 'lib', 'runtime.js'), 'utf8'));
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).version, pkg.version);
    assert.ok(existsSync(join(out, 'lib', 'runtime.js')));
    const state = JSON.parse(readFileSync(join(base, 'state', 'update.json'), 'utf8'));
    assert.deepEqual(state.extensionDirs, [out]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('extension 子命令不能生成到程序自己的目录（会把源文件删掉）', () => {
  // 在复制出来的一份程序里试，不碰仓库本身
  const base = mkdtempSync(join(tmpdir(), 'pr-self-'));
  try {
    for (const f of ['bridge', 'package.json', 'manifest.json', 'background.js', 'content', 'inject', 'lib', 'popup', 'icons']) cpSync(join(root, f), join(base, f), { recursive: true });
    const r = spawnSync(process.execPath, [join(base, 'bridge', 'server.js'), 'extension', base], { encoding: 'utf8', env: { ...process.env, PR_BRIDGE_DIR: join(base, '.state') } });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /不能把扩展生成到 page-recorder-mcp 自己的目录/);
    assert.ok(existsSync(join(base, 'manifest.json')) && existsSync(join(base, 'lib', 'runtime.js')), '源文件还在');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('桥接服务启动并应答 /api/status（--port 生效）', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [server, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
      p.on('exit', (code) => { clearTimeout(t); reject(new Error('进程退出 ' + code)); });
    });
    const res = await fetch(`http://127.0.0.1:${port}/api/status`);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.extensionConnected, false);
  } finally {
    p.kill();
  }
});

test('--no-daemon：扩展没连上时 tools/list 也很快返回固定工具（自己监听端口、转发给别的实例都一样）', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const listTools = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [server, '--stdio', '--no-daemon', '--port', String(port)], { stdio: ['pipe', 'pipe', 'ignore'] });
    const t0 = Date.now();
    const t = setTimeout(() => { p.kill(); reject(new Error('tools/list 超过 8 秒')); }, 8000);
    let buf = '';
    p.stdout.on('data', (c) => {
      buf += c;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        const m = JSON.parse(buf.slice(0, i));
        if (m.id === 2) { clearTimeout(t); p.kill(); resolve({ ms: Date.now() - t0, names: m.result.tools.map((x) => x.name) }); }
      }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  });
  const primary = await listTools();
  assert.ok(primary.ms < 5000, `用了 ${primary.ms}ms`);
  assert.ok(primary.names.includes('list_recordings'));
  const p = spawn(process.execPath, [server, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    const forwarded = await listTools();
    assert.ok(forwarded.ms < 5000, `用了 ${forwarded.ms}ms`);
    assert.ok(forwarded.names.includes('list_recordings'));
  } finally {
    p.kill();
  }
});

test('initialize：支持的协议版本原样回；不支持的（含取消了握手的 2026-07-28）回本服务最新支持的版本', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [server, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    const init = async (params) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }) })).json()).result.protocolVersion;
    for (const v of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) assert.equal(await init({ protocolVersion: v }), v);
    for (const params of [{ protocolVersion: '2026-07-28' }, { protocolVersion: '1900-01-01' }, { protocolVersion: 20251125 }, {}, undefined]) assert.equal(await init(params), '2025-11-25');
  } finally {
    p.kill();
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };
const kill = (pid) => { try { process.kill(pid); } catch (e) { /* 已经退出 */ } };
async function waitFor(fn, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return;
  throw new Error('等待超时：' + what);
}
// 在 perl 里起 stdio 实例：perl 就是「启动它的程序」（AI 客户端），杀掉 perl 等于关掉客户端
function mcpUnderApp(port) {
  const app = spawn('/usr/bin/perl', ['-e', 'system @ARGV; sleep 600', process.execPath, server, '--stdio', '--port', String(port)], { stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  const notes = [];
  let id = 0;
  let buf = '';
  app.stdout.on('data', (c) => {
    buf += c;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      if (m.id != null && waiting.has(m.id)) waiting.get(m.id)(m.result);
      else if (m.method) notes.push(m.method);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    app.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
  return { app, rpc, notes };
}
// 假扩展：连上、报个 hello；list 请求过 listDelay 毫秒回一个脚本（不传就不回）
function fakeExt(port, listDelay, path = '/ext') {
  const s = net.connect(port, '127.0.0.1');
  const send = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj));
    const mask = crypto.randomBytes(4);
    s.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]));
  };
  s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: chrome-extension://abcdef\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  let buf = null;
  s.on('data', (d) => {
    if (!buf) { // 握手响应
      buf = d.slice(d.indexOf('\r\n\r\n') + 4);
      send({ type: 'hello', version: 'test', instanceId: 'test1', profile: 'main' });
    } else buf = Buffer.concat([buf, d]);
    while (buf.length >= 2 && buf.length >= 2 + (buf[1] & 0x7f)) { // 服务端发的都是短帧、不带掩码
      const m = JSON.parse(buf.slice(2, 2 + (buf[1] & 0x7f)).toString());
      buf = buf.slice(2 + (buf[1] & 0x7f));
      if (m.method === 'list' && listDelay != null) setTimeout(() => send({ type: 'response', id: m.id, ok: true, data: [{ id: 'r1', name: '慢脚本', slug: 'slow' }] }), listDelay);
    }
  });
  s.on('error', () => {});
  return s;
}

test('tools/list 最多等 6 秒；脚本列表晚到时通知客户端，重新拉就有', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [server, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ext = null;
  let events = null;
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    ext = fakeExt(port, 7000);
    await waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()).extensionConnected, 5000, '假扩展连上');
    let changed = 0;
    events = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => res.on('data', (d) => { if (String(d).includes('event: tools')) changed++; }));
    events.on('error', () => {});
    const list = async () => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools.map((t) => t.name);
    const t0 = Date.now();
    const first = await list();
    assert.ok(Date.now() - t0 < 7000, `用了 ${Date.now() - t0}ms`);
    assert.ok(!first.includes('slow__run'));
    await waitFor(() => changed > 0, 5000, '列表晚到后通知');
    assert.ok((await list()).includes('slow__run'));
  } finally {
    if (events) events.destroy();
    if (ext) ext.destroy();
    p.kill();
  }
});

test('stdio 在后台起桥接，别的 stdio 复用它；启动它们的程序都退出后桥接自动关闭', { skip: !existsSync('/usr/bin/perl') && '没有 perl' }, async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const status = async () => (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
  const pids = [];
  let ext = null;
  try {
    const a = mcpUnderApp(port);
    pids.push(a.app.pid);
    const t0 = Date.now();
    const list = await a.rpc('tools/list');
    assert.ok(Date.now() - t0 < 5000, `用了 ${Date.now() - t0}ms`);
    assert.ok(list.tools.some((t) => t.name === 'list_recordings'));
    let s = await status();
    const bridgePid = s.pid;
    pids.push(bridgePid);
    assert.equal(s.background, true);
    await waitFor(async () => (s = await status()).owners.includes(a.app.pid), 5000, '登记启动 a 的程序');
    const stdioA = s.owners.find((x) => x !== a.app.pid);
    pids.push(stdioA);

    const b = mcpUnderApp(port);
    pids.push(b.app.pid);
    await b.rpc('tools/list');
    await waitFor(async () => (s = await status()).owners.includes(b.app.pid), 5000, '登记启动 b 的程序');
    assert.equal(s.pid, bridgePid, '第二个 stdio 复用同一个后台桥接');
    pids.push(...s.owners.filter((x) => !pids.includes(x)));

    ext = fakeExt(port);
    await waitFor(() => a.notes.includes('notifications/tools/list_changed') && b.notes.includes('notifications/tools/list_changed'), 8000, '扩展连上后两个 stdio 都通知客户端重新拉工具');

    kill(a.app.pid);
    kill(stdioA);
    await sleep(3000);
    assert.ok(alive(bridgePid), '还有程序在用，桥接不关');
    for (const pid of pids) if (pid !== bridgePid) kill(pid);
    await waitFor(() => !alive(bridgePid), 8000, '程序都退出后桥接关闭');
    assert.ok(!existsSync(join(process.env.PR_BRIDGE_DIR, `bridge-${port}.json`)), '退出时删掉口令文件');
  } finally {
    if (ext) ext.destroy();
    pids.forEach(kill);
  }
});

test('导入录制包：没设 token 时，转发来的请求带本机口令才放行', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [server, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    const post = (headers) => fetch(`http://127.0.0.1:${port}/api/ext`, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers), body: JSON.stringify({ method: 'importPackage', params: {}, wait: 0 }) });
    assert.equal((await post({})).status, 403);
    const { secret } = JSON.parse(readFileSync(join(process.env.PR_BRIDGE_DIR, `bridge-${port}.json`), 'utf8'));
    const r = await post({ 'x-page-recorder-secret': secret });
    assert.match((await r.json()).error, /浏览器扩展未连接/);
  } finally {
    p.kill();
  }
});

test('流程带来的截止时刻：等扩展连上时已经过了就不派发', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [server, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ext;
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    const { secret } = JSON.parse(readFileSync(join(process.env.PR_BRIDGE_DIR, `bridge-${port}.json`), 'utf8'));
    const call = async (deadline) => (await (await fetch(`http://127.0.0.1:${port}/api/ext`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-page-recorder-secret': secret }, body: JSON.stringify({ method: 'call', params: { recording: 'r', api: 'a', args: {}, deadline }, timeout: 5000, wait: 8000 }) })).json());
    const late = call(Date.now() + 300); // 扩展 600 毫秒后才连上
    await sleep(600);
    ext = fakeExt(port);
    const r = await late;
    assert.equal(r.data.notSent, true, JSON.stringify(r));
    assert.match(r.data.error, /截止时间，没有发送/);
  } finally {
    if (ext) ext.destroy();
    p.kill();
  }
});

test('监听非本机地址但没设 token 时拒绝启动', () => {
  const r = spawnSync(process.execPath, [server, '--host', '0.0.0.0', '--port', '0'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /必须同时设置 --token/);
});

test('设置了 token：扩展连接不带 token 被拒，带上才放行', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [server, '--port', String(port), '--token', 'abc'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const http = await import('node:http');
  const upgrade = (path) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: 'chrome-extension://x', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('error', () => resolve('closed'));
    req.end();
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    assert.notEqual(await upgrade('/ext'), 101);
    assert.equal(await upgrade('/ext?token=abc'), 101);
  } finally {
    p.kill();
  }
});

// 端口上放一个假服务，记下它收到的每个请求头；stdio 实例起来后调一次工具
async function fakeOnPort(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ path: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return { port: srv.address().port, seen, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
function stdioCall(port, env, args = []) {
  const p = spawn(process.execPath, [server, '--stdio', '--port', String(port), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    const t = setTimeout(() => { p.kill(); reject(new Error('tools/call 超过 20 秒：' + err)); }, 20000);
    let buf = '';
    p.stdout.on('data', (c) => {
      buf += c;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        const m = JSON.parse(buf.slice(0, i));
        if (m.id === 2) { clearTimeout(t); p.kill(); resolve({ result: m.result, error: m.error, log: () => err }); }
      }
    });
  });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_recordings', arguments: {} } }) + '\n');
  return done;
}
const leaked = (seen, token, secret) => seen.filter((x) => JSON.stringify(x.headers).includes(token) || JSON.stringify(x.headers).includes(secret) || /token=/.test(x.path));

test('端口被别的程序占着：stdio 实例探测时不带 token 和本机口令，不把它当成桥接，工具调用报清楚原因', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-state-'));
  const fake = await fakeOnPort((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"data":[]}'); });
  // 之前在这个端口跑过的桥接留下的口令文件
  writeFileSync(join(dir, `bridge-${fake.port}.json`), JSON.stringify({ pid: 1, version: '1.0.0', secret: 'LOCAL-SECRET-XYZ' }));
  try {
    for (const args of [[], ['--no-daemon']]) {
      const r = await stdioCall(fake.port, { PR_BRIDGE_DIR: dir, PR_BRIDGE_TOKEN: 'TOKEN-SHOULD-NOT-LEAK' }, args);
      const msg = JSON.stringify(r.result || r.error);
      assert.match(msg, /不是 Page Recorder 桥接/, msg);
      assert.match(msg, new RegExp(`端口 ${fake.port}`));
      assert.deepEqual(leaked(fake.seen, 'TOKEN-SHOULD-NOT-LEAK', 'LOCAL-SECRET-XYZ'), [], JSON.stringify(fake.seen));
      assert.ok(fake.seen.length > 0, '应该探测过端口');
      assert.ok(fake.seen.every((x) => x.path === '/api/status'), '只探测状态，不往它那儿转发工具调用：' + fake.seen.map((x) => x.path).join(','));
    }
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('端口上是设了 token 的旧版桥接（不带凭据只回固定的 403）：认得出来，确认后才带 token 转发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-state-'));
  const TOKEN = 'TOKEN-OLD-BRIDGE';
  // 照旧版桥接的 sendJson 回：两格缩进的 JSON 和两个固定的响应头
  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
    res.end(JSON.stringify(obj, null, 2));
  };
  const fake = await fakeOnPort(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + TOKEN) return json(res, 403, { ok: false, error: 'forbidden' });
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/api/ext') return json(res, 200, { ok: true, data: [{ id: 'r1', name: '旧版桥接里的脚本', slug: 'old' }] });
    if (req.url === '/api/events') { res.writeHead(404); return res.end(); }
    return json(res, 200, { ok: true, name: 'page-recorder-bridge', version: '1.9.0', browsers: [] });
  });
  try {
    const r = await stdioCall(fake.port, { PR_BRIDGE_DIR: dir, PR_BRIDGE_TOKEN: TOKEN }, ['--no-daemon']);
    assert.match(JSON.stringify(r.result), /旧版桥接里的脚本/, JSON.stringify(r.result || r.error) + r.log());
    const ext = fake.seen.filter((x) => x.path === '/api/ext');
    assert.equal(ext.length, 1);
    assert.equal(ext[0].headers.authorization, 'Bearer ' + TOKEN);
    // 第一次碰端口时不带凭据
    assert.equal(fake.seen[0].path, '/api/status');
    assert.equal(fake.seen[0].headers.authorization, undefined);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('设了 token 的新版桥接：不带凭据访问状态地址回 403 但带服务名；stdio 实例照常带 token 转发过去', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const dir = mkdtempSync(join(tmpdir(), 'pr-state-'));
  writeFileSync(join(dir, 'trusted-extensions.json'), JSON.stringify({ ids: ['abcdef'] }));
  const p = spawn(process.execPath, [server, '--port', String(port), '--token', 'NEW-TOKEN'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PR_BRIDGE_DIR: dir } });
  let ext = null;
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('启动超时')), 10000);
      p.stderr.on('data', (d) => { if (String(d).includes('已启动')) { clearTimeout(t); resolve(); } });
    });
    const res = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(res.status, 403);
    const j = await res.json();
    assert.deepEqual(j, { ok: false, error: 'forbidden', name: 'page-recorder-bridge' });
    assert.equal(j.version, undefined);
    // 别的地址的 403 不带
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/recordings`)).json(), { ok: false, error: 'forbidden' });
    // 连上一个假扩展：脚本列表转发过去拿得到，说明认出来了也带了 token（不带会 403）
    ext = fakeExt(port, 0, '/ext?token=NEW-TOKEN');
    const r = await stdioCall(port, { PR_BRIDGE_DIR: dir, PR_BRIDGE_TOKEN: 'NEW-TOKEN' }, ['--no-daemon']);
    assert.match(JSON.stringify(r.result), /慢脚本/, JSON.stringify(r.result || r.error));
  } finally {
    if (ext) ext.destroy();
    p.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
