// 把各部分装起来：一个 HTTP(S) 服务，/api/v1/* 给桥接，/mcp 给 AI 工具，其余给管理后台；外加每小时一次的过期清理。
// index.js 从环境变量读配置后调这里；测试直接调，传临时数据目录、假时钟、调小的限额。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { openStore } = require('./store');
const { createApi } = require('./api');
const { createAdmin } = require('./admin');
const { createMcp } = require('./mcp');
const { HttpError, Aborted, sendError, sendAndClose } = require('./http');

const VERSION = require('../package.json').version;
const HOUR = 3600 * 1000;
const defaultLog = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

// tls：{ cert, key }（PEM 内容），给了就用 HTTPS，会话 cookie 加 Secure
function createApp({ dataDir, adminPassword, now = Date.now, log = defaultLog, limits, tls = null }) {
  if (!adminPassword) throw new Error('没有设置管理员密码（ADMIN_PASSWORD）');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // 已经存在的目录也收紧：库里有 Key 全文和买家数据
  try { fs.chmodSync(dataDir, 0o700); } catch (e) { log(`改不了数据目录 ${dataDir} 的权限：${e.message}`); }
  const store = openStore(path.join(dataDir, 'report.db'), { now });
  const api = createApi({ store, version: VERSION, now, log, limits });
  const admin = createAdmin({ store, adminPassword, now, log, secure: !!tls });
  const mcp = createMcp({ store, now, log, version: VERSION, secure: !!tls });

  // 正在处理的请求数：停机时等它们处理完再关库
  let active = 0;
  let idleWaiters = [];
  const settle = () => {
    active--;
    if (!active) { const w = idleWaiters; idleWaiters = []; for (const fn of w) fn(); }
  };
  const handler = (req, res) => {
    active++;
    const pathname = req.url.split('?')[0];
    const go = pathname.startsWith('/api/') ? api.handle(req, res)
      : pathname === '/healthz' ? Promise.resolve(res.end('ok'))
        : pathname === '/mcp' ? mcp.handle(req, res)
          : admin.handle(req, res);
    Promise.resolve(go).catch((e) => {
      if (e instanceof Aborted) return req.destroy(); // 对方断了，不用回
      if (e instanceof HttpError) {
        // 超大请求体：回 413 后尽快断开，不陪对方慢慢传完（和上报接口一样）
        if (e.status === 413) return sendAndClose(req, res, e.status, e.code, e.message);
        return sendError(res, e.status, e.code, e.message);
      }
      log(`处理 ${req.method} ${pathname} 出错：${e.stack || e.message}`);
      if (res.headersSent) return res.destroy();
      return sendError(res, 500, 'server_error', '服务端出错了');
    }).finally(settle);
  };
  const server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
  // 64 MB 的上报在慢网络上要传一阵子，整个请求给 10 分钟；请求头 1 分钟内要发完
  server.requestTimeout = 10 * 60 * 1000;
  server.headersTimeout = 60 * 1000;

  function listen(port, host = '0.0.0.0') {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(server.address().port); });
    });
  }

  // ---- 过期清理：同一时间只跑一轮 ----
  let closing = false;
  let running = null;
  function cleanup(opts = {}) {
    if (running) return running;
    running = store.cleanup({ ...opts, shouldStop: () => closing }).then((removed) => {
      const n = removed.run + removed.script + removed.requests;
      if (n) log(`清理过期记录 ${n} 条（运行 ${removed.run}，录制包 ${removed.script}，请求 ${removed.requests}）`);
      return removed;
    }, (e) => {
      log(`清理过期记录出错：${e.message}`);
      return null;
    }).finally(() => { running = null; });
    return running;
  }
  let timer = null;
  let first = null;
  function startCleanup(every = HOUR) {
    if (timer) return;
    first = setTimeout(cleanup, 10 * 1000); // 启动后先清一次，不用等一小时
    timer = setInterval(cleanup, every);
    first.unref();
    timer.unref();
  }

  // ---- 停机：不再接新连接，关掉空闲的；等进行中的请求处理完（最多 timeout），还没完的再强行断开，最后关库 ----
  const waitIdle = (ms) => new Promise((resolve) => {
    if (!active) return resolve(true);
    const t = setTimeout(() => { idleWaiters = idleWaiters.filter((fn) => fn !== done); resolve(false); }, ms);
    const done = () => { clearTimeout(t); resolve(true); };
    idleWaiters.push(done);
  });
  let closed = null;
  function close({ timeout = 10000 } = {}) {
    if (closed) return closed;
    closing = true;
    clearTimeout(first);
    clearInterval(timer);
    closed = (async () => {
      const stopped = new Promise((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      if (!(await waitIdle(timeout))) {
        log('还有请求没处理完，强行断开');
        server.closeAllConnections();
        await waitIdle(3000);
      }
      server.closeAllConnections();
      await stopped;
      if (running) await running;
      store.close();
    })();
    return closed;
  }

  return { server, store, listen, close, cleanup, startCleanup, version: VERSION, get active() { return active; } };
}

module.exports = { createApp, VERSION };
