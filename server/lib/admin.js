// 管理后台：静态页面（public/）和 /admin/api/* 接口。
// 登录：密码来自环境变量 ADMIN_PASSWORD；会话是随机 token，放在 HttpOnly + SameSite=Strict 的 cookie 里（HTTPS 时再加 Secure），
// 12 小时过期，只存在内存（重启要重新登录）。
// 防 CSRF：cookie 是 SameSite=Strict，改数据的请求还要带请求头 x-pr-admin: 1（别的网站的页面加不了自定义头，除非我们允许跨域，而我们不允许）。
// 页面上显示的数据都来自各人浏览器里抓的网页，不可信：页面只用 textContent 填，这里再加一道 CSP，禁止内联脚本。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const { HttpError, BASE_HEADERS, sendJson, sendError, readBody, clientIp } = require('./http');
const { StoreError } = require('./store');
const { TYPES } = require('./records');
const { DEFAULT_PLATFORMS, validatePlatforms } = require('./platforms');

const gunzip = promisify(zlib.gunzip);
const COOKIE = 'pr_admin';
const SESSION_MS = 12 * 3600 * 1000;
const MIN = 60 * 1000;
const MAX_ADMIN_BODY = 2 * 1024 * 1024;
const BOM = '﻿'; // CSV 开头的 BOM：Windows 上的 Excel 靠它认出是 UTF-8，不然中文乱码
const PUBLIC = path.join(__dirname, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const badRequest = (message) => new HttpError(400, 'bad_request', message);

// ---------- 筛选条件 ----------

// 从网址参数里取筛选条件。值不对直接报错，不默默忽略：不然导出时会多导出不该导的。
// 下拉框里的值原样比较（不去空格）；「没填的」用单独的参数 <名字>_empty=1 表示，不用特殊值，免得和真实的店铺名、脚本名撞上
function parseFilters(q) {
  const value = (k, max = 512, emptyable = false) => {
    const v = q.get(k);
    const empty = emptyable ? q.get(`${k}_empty`) : null;
    if (empty != null && empty !== '') {
      if (empty !== '1') throw badRequest(`${k}_empty 只能是 1`);
      if (v != null && v !== '') throw badRequest(`${k} 和 ${k}_empty 不能同时用`);
      return '';
    }
    if (v == null || v === '') return null;
    return v.slice(0, max);
  };
  const int = (k) => {
    const v = q.get(k);
    if (v == null || v === '') return null;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < 0) throw badRequest(`${k} 要是不小于 0 的整数`);
    return n;
  };
  const type = q.get('type') || null;
  if (type && !TYPES.includes(type)) throw badRequest('type 只能是 run、script、requests');
  const ok = q.get('ok') || null;
  if (ok && ok !== '1' && ok !== '0') throw badRequest('ok 只能是 1 或 0');
  return {
    person: int('person'),
    platform: value('platform', 64, true),
    store: value('store', 256, true),
    script: value('script', 512, true),
    type,
    source: value('source', 32, true),
    ok: ok == null ? null : Number(ok),
    from: int('from'),
    to: int('to'),
    q: (q.get('q') || '').trim().slice(0, 200) || null,
  };
}
// 浏览器那边比 UTC 快多少分钟（中国 = 480），按天统计、CSV 里的时间按这个算
function parseTz(q) {
  const tz = Number(q.get('tz') || 0);
  return Number.isInteger(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0;
}

// ---------- 导出 ----------

// 坏数据（超出 Date 范围的时间）格式化成空，不让一条怪数据把整个导出弄断
function fmtTime(ms, tz) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = new Date(ms + tz * MIN);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace('T', ' ').slice(0, 19);
}
const stamp = (ms, tz) => fmtTime(ms, tz).replace(/[-:]/g, '').replace(' ', '-');
const CSV_COLS = [
  ['记录ID', (r) => r.id],
  ['时间', (r, tz) => fmtTime(r.t, tz)],
  ['收到时间', (r, tz) => fmtTime(r.received_at, tz)],
  ['人员', (r) => r.person],
  ['电脑', (r) => r.machine],
  ['浏览器', (r) => r.browser_label],
  ['平台', (r) => r.platform],
  ['店铺', (r) => r.store],
  ['类型', (r) => r.type],
  ['来源', (r) => r.source],
  ['脚本ID', (r) => r.script_id],
  ['脚本', (r) => r.script_name],
  ['网址', (r) => r.url],
  ['模式', (r) => r.mode],
  ['接口', (r) => r.api],
  ['成功', (r) => (r.ok == null ? '' : r.ok ? '是' : '否')],
  ['错误', (r) => r.error],
  ['耗时(ms)', (r) => r.duration_ms],
  ['截断', (r) => (r.truncated ? '是' : '')],
  ['大小(字节)', (r) => r.size],
];
// 单元格：= + - @（含全角的 ＝＋－＠，前面带空白的也算）开头、或者以制表符、换行开头的，Excel 可能当公式执行
// （数据是抓来的网页内容，可能有人故意写），前面加个 ' 当文字
const FORMULA_RE = /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/;
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (FORMULA_RE.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 边写边等浏览器收：导出几个 GB 也不会全堆在内存里。drain、close 谁先到都算，另一个的监听随手摘掉
// 浏览器取消下载、断开了：返回 false，导出循环看到就停（不能去等一个不会再来的 drain）
const gone = (res) => res.destroyed || res.closed || res.writableEnded || !res.writable;
function write(res, chunk) {
  if (gone(res)) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve(!gone(res));
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

async function exportCsv(res, store, f, tz, now) {
  const cur = store.cursor(f);
  try {
    res.writeHead(200, {
      ...BASE_HEADERS,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="records-${stamp(now(), tz)}.csv"`,
    });
    await write(res, `${BOM}${CSV_COLS.map(([h]) => csvCell(h)).join(',')}\r\n`);
    for (let rows = cur.next(); rows.length && !gone(res); rows = cur.next()) {
      await write(res, rows.map((r) => `${CSV_COLS.map(([, get]) => csvCell(get(r, tz))).join(',')}\r\n`).join(''));
    }
    res.end();
  } finally {
    cur.close();
  }
}

// JSON：每条是原样的记录，末尾加上中心这边的 person（人员）和 receivedAt（收到时间）。
// 直接在存的 JSON 文本后面拼，不解析再序列化：一条可能几十 MB。加在末尾，万一记录里也有同名字段，读出来以中心的为准
async function exportJson(res, store, f, tz, now) {
  const cur = store.cursor(f);
  try {
    res.writeHead(200, {
      ...BASE_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="records-${stamp(now(), tz)}.json"`,
    });
    await write(res, '[');
    let first = true;
    // 一批 100 条：每条都要读正文、解压，一批太大会占着内存
    for (let rows = cur.next(100); rows.length && !gone(res); rows = cur.next(100)) {
      for (const r of rows) {
        if (gone(res)) break;
        const gz = store.body(r.n);
        if (!gz) continue;
        const json = (await gunzip(gz)).toString('utf8');
        const extra = `"person":${JSON.stringify(r.person || '')},"receivedAt":${r.received_at}}`;
        const item = json.length > 2 ? `${json.slice(0, -1)},${extra}` : `{${extra}`;
        await write(res, `${first ? '\n' : ',\n'}${item}`);
        first = false;
      }
    }
    res.end('\n]\n');
  } finally {
    cur.close();
  }
}

// ---------- 后台 ----------

function createAdmin({ store, adminPassword, now, log, secure = false }) {
  const passHash = sha256(adminPassword);
  const sessions = new Map(); // sha256(token) → 过期时间
  const fails = new Map(); // ip → { n, last, until }：登录失败次数；按最近一次失败排（Map 的顺序）
  const loggingIn = new Set(); // 正在处理登录的 ip：同一个地址同时只处理一个
  const cookieAttrs = `HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}`;
  const files = {};
  for (const [url, [name, type]] of Object.entries(STATIC)) files[url] = { body: fs.readFileSync(path.join(PUBLIC, name)), type };

  // ---- 会话 ----
  function cookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }
  const tokenHash = (req) => { const t = cookies(req)[COOKIE]; return t ? sha256(t).toString('hex') : ''; };
  function loggedIn(req) {
    const h = tokenHash(req);
    const exp = h && sessions.get(h);
    if (!exp) return false;
    if (exp <= now()) { sessions.delete(h); return false; }
    return true;
  }
  function newSession() {
    const t = crypto.randomBytes(32).toString('base64url');
    const n = now();
    for (const [h, exp] of sessions) if (exp <= n) sessions.delete(h);
    if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value);
    sessions.set(sha256(t).toString('hex'), n + SESSION_MS);
    return `${COOKIE}=${t}; ${cookieAttrs}; Max-Age=${SESSION_MS / 1000}`;
  }

  // ---- 登录限速：同一个地址连错 5 次，锁 1 分钟；之后每错一次锁的时间翻倍，最长 30 分钟。一小时没再错就清零 ----
  function blockedFor(ip) {
    const f = fails.get(ip);
    return f && f.until > now() ? f.until - now() : 0;
  }
  function failed(ip) {
    const old = fails.get(ip);
    const f = old && now() - old.last < 60 * MIN ? old : { n: 0 };
    f.n++;
    f.last = now();
    f.until = f.n >= 5 ? now() + Math.min(30 * MIN, MIN * 2 ** (f.n - 5)) : 0;
    fails.delete(ip); // 先删再加：Map 里的顺序就是最近失败的顺序，淘汰时丢的是最久没动静的
    fails.set(ip, f);
    if (fails.size > 5000) {
      for (const [k, v] of fails) if (now() - v.last >= 60 * MIN && v.until <= now()) fails.delete(k);
      while (fails.size > 5000) fails.delete(fails.keys().next().value);
    }
  }
  const tooMany = (res, wait) => sendError(res, 429, 'too_many_attempts', `密码错误次数太多，请 ${Math.ceil(wait / MIN)} 分钟后再试`);

  async function jsonBody(req) {
    const buf = await readBody(req, MAX_ADMIN_BODY);
    if (!buf.length) return {};
    try {
      const v = JSON.parse(buf.toString('utf8'));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch (e) { /* 下面报错 */ }
    throw badRequest('请求体要是 JSON 对象');
  }

  async function login(req, res) {
    const ip = clientIp(req);
    const wait = blockedFor(ip);
    if (wait) { req.resume(); return tooMany(res, wait); }
    // 同一个地址同时只处理一个登录：不然一下子并发几十个，都在锁定之前进来比对，限速就形同虚设
    if (loggingIn.has(ip)) { req.resume(); return sendError(res, 429, 'too_many_attempts', '登录请求太频繁，请稍后再试'); }
    loggingIn.add(ip);
    try {
      const { password } = await jsonBody(req);
      const again = blockedFor(ip); // 读请求体的这段时间里可能已经被锁了
      if (again) return tooMany(res, again);
      if (typeof password !== 'string' || !crypto.timingSafeEqual(sha256(password), passHash)) {
        failed(ip);
        log(`后台登录失败：${ip}`);
        return sendError(res, 401, 'bad_password', '密码不对');
      }
      fails.delete(ip);
      return sendJson(res, 200, { ok: true }, { 'set-cookie': newSession() });
    } finally {
      loggingIn.delete(ip);
    }
  }
  function logout(req, res) {
    sessions.delete(tokenHash(req));
    return sendJson(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; ${cookieAttrs}; Max-Age=0` });
  }

  async function recordDetail(req, res, n, q) {
    const meta = store.detail(n);
    if (!meta) return sendError(res, 404, 'not_found', '没有这条记录（可能已经过了保留期被清理了）');
    const gz = store.body(n);
    const json = gz ? (await gunzip(gz)).toString('utf8') : 'null';
    if (q.get('download') === '1') {
      res.writeHead(200, {
        ...BASE_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="record-${meta.id.replace(/[^A-Za-z0-9_-]/g, '_')}.json"`,
      });
      return res.end(json);
    }
    // 记录原样拼进去，不再解析一遍
    return sendJson(res, 200, `{"ok":true,"meta":${JSON.stringify(meta)},"record":${json}}`);
  }

  // [方法, 路径, 处理函数]；路径里的 (...) 作为参数传进去
  const routes = [
    ['GET', /^\/admin\/api\/options$/, (req, res) => sendJson(res, 200, { ok: true, ...store.options(), platformRules: store.getPlatforms() })],
    ['GET', /^\/admin\/api\/records$/, (req, res, q) => {
      const page = Math.max(1, Math.min(1e6, Number.parseInt(q.get('page'), 10) || 1));
      const size = Math.max(1, Math.min(200, Number.parseInt(q.get('size'), 10) || 50));
      return sendJson(res, 200, { ok: true, page, size, ...store.listRecords(parseFilters(q), page, size) });
    }],
    ['GET', /^\/admin\/api\/records\/(\d{1,15})$/, (req, res, q, n) => recordDetail(req, res, Number(n), q)],
    ['GET', /^\/admin\/api\/export\.json$/, (req, res, q) => exportJson(res, store, parseFilters(q), parseTz(q), now)],
    ['GET', /^\/admin\/api\/export\.csv$/, (req, res, q) => exportCsv(res, store, parseFilters(q), parseTz(q), now)],
    ['GET', /^\/admin\/api\/persons$/, (req, res) => sendJson(res, 200, { ok: true, persons: store.listPersons() })],
    ['POST', /^\/admin\/api\/persons$/, async (req, res) => {
      const { name } = await jsonBody(req);
      const p = store.createPerson(name);
      log(`新建人员：${p.name}`);
      return sendJson(res, 200, { ok: true, person: p });
    }],
    ['POST', /^\/admin\/api\/persons\/(\d{1,15})\/keys$/, (req, res, q, id) => {
      const k = store.createKey(Number(id));
      log(`给 ${k.person} 发了 Key：${k.kid}`);
      return sendJson(res, 200, { ok: true, kid: k.kid, key: k.key });
    }],
    ['POST', /^\/admin\/api\/keys\/([a-z0-9]{10})\/revoke$/, (req, res, q, kid) => {
      store.revokeKey(kid);
      log(`停用了 Key：${kid}`);
      return sendJson(res, 200, { ok: true });
    }],
    ['GET', /^\/admin\/api\/stats$/, (req, res, q) => sendJson(res, 200, { ok: true, ...store.stats(parseTz(q)) })],
    ['GET', /^\/admin\/api\/settings$/, (req, res) => sendJson(res, 200, {
      ok: true, retention: store.getRetention(), platforms: store.getPlatforms(), defaultPlatforms: DEFAULT_PLATFORMS,
    })],
    ['POST', /^\/admin\/api\/settings\/retention$/, async (req, res) => {
      const retention = store.setRetention(await jsonBody(req));
      log(`保留期改为：${JSON.stringify(retention)}`);
      return sendJson(res, 200, { ok: true, retention });
    }],
    ['POST', /^\/admin\/api\/settings\/platforms$/, async (req, res) => {
      let platforms;
      try { platforms = validatePlatforms((await jsonBody(req)).platforms); } catch (e) {
        if (e instanceof HttpError) throw e;
        throw badRequest(e.message);
      }
      store.setPlatforms(platforms);
      log(`平台规则已更新：${platforms.length} 个平台`);
      return sendJson(res, 200, { ok: true, platforms });
    }],
  ];

  async function handle(req, res) {
    const [pathname, query = ''] = req.url.split('?');
    const q = new URLSearchParams(query);
    const method = req.method;

    if (!pathname.startsWith('/admin/api/')) {
      const file = (method === 'GET' || method === 'HEAD') && Object.hasOwn(files, pathname) && files[pathname];
      if (!file) { req.resume(); return sendError(res, 404, 'not_found', '没有这个页面'); }
      const headers = { ...BASE_HEADERS, 'content-type': file.type, 'content-length': file.body.length, 'cache-control': 'no-cache' };
      if (file.type.startsWith('text/html')) headers['content-security-policy'] = CSP;
      res.writeHead(200, headers);
      return res.end(method === 'HEAD' ? undefined : file.body);
    }
    // 改数据的请求（包括登录）都要带这个头：别的网站的页面带不了
    if (method !== 'GET' && req.headers['x-pr-admin'] !== '1') { req.resume(); return sendError(res, 403, 'csrf', '请求缺少 x-pr-admin 头，请从后台页面操作'); }
    if (pathname === '/admin/api/session' && method === 'GET') return sendJson(res, 200, { ok: true, loggedIn: loggedIn(req) });
    if (pathname === '/admin/api/login' && method === 'POST') return login(req, res);
    if (!loggedIn(req)) { req.resume(); return sendError(res, 401, 'unauthorized', '没有登录或登录已过期'); }
    if (pathname === '/admin/api/logout' && method === 'POST') return logout(req, res);

    let pathMatched = false;
    for (const [m, re, fn] of routes) {
      const hit = re.exec(pathname);
      if (!hit) continue;
      pathMatched = true;
      if (m !== method) continue;
      try {
        return await fn(req, res, q, ...hit.slice(1));
      } catch (e) {
        if (e instanceof StoreError) return sendError(res, 400, 'bad_request', e.message);
        throw e;
      }
    }
    req.resume();
    return pathMatched ? sendError(res, 405, 'method_not_allowed', '不支持这个方法') : sendError(res, 404, 'not_found', '没有这个接口');
  }

  return { handle };
}

module.exports = { createAdmin, parseFilters, csvCell, fmtTime };
