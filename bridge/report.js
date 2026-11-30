// 数据上报：扩展交来的记录（脚本运行结果、脚本、录制的原始请求）先落到发件箱，再加密发给中心（server/PROTOCOL.md）。
// 扩展不直接连中心：指纹浏览器把局域网地址走环境代理，连不到；桥接在这台电脑上跑，能直接连。
// 中心连不上、Key 不对都不丢：留在发件箱里，恢复后按顺序补发，中心按记录 id 去重，发重了也只存一份。
// 中心地址和 Key 一台电脑一份（report.json），这台电脑上所有浏览器、指纹浏览器环境的数据都算这个人的。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');

const DEFAULT_URL = 'http://192.168.0.36:17330';
const KEY_RE = /^prk_([a-z0-9]{10})_[a-z2-7]{32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BATCH_BYTES = 8 * 1024 * 1024; // 一次发多少：太大一次失败重发的也多
const BATCH_COUNT = 500;
const MAX_RESPONSE = 1024 * 1024;
const MAX_BODY = 60 * 1024 * 1024; // 中心收的请求体最多 64 MB，留点余量；单条封好还超过就不发，放到 oversize/
const RETRY_MIN = 30 * 1000;
const RETRY_MAX = 30 * 60 * 1000;
const PLATFORMS_TTL = 6 * 3600 * 1000;
const LOCK_STALE = 5 * 60 * 1000; // 发一批最多等 2 分钟，每批前续一次，超过这么久没续就算持锁的进程没了

const keyOf = (apiKey, use) => Buffer.from(crypto.hkdfSync('sha256', apiKey, 'page-recorder-report-v1', use, 32));
// 接口路径绑进 AAD：截获的信封挪到别的接口上解不开
function seal(apiKey, obj, p) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(apiKey, 'req'), iv);
  c.setAAD(Buffer.from(p, 'utf8'));
  const data = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(obj))), c.final(), c.getAuthTag()]);
  return { v: 1, kid: KEY_RE.exec(apiKey)[1], iv: iv.toString('base64'), data: data.toString('base64') };
}
// 中心的回应（含认证过的错误回应）：Key 不对、被改过、不是中心发的、不是这个接口、不是回给这次请求的都解不开，返回 null。
// aad = 路径 + "\n" + 这次请求信封的 iv（server/PROTOCOL.md「信封」）
const resAad = (p, reqBox) => `${p}\n${reqBox.iv}`;
function open(apiKey, box, aad, maxOut = 16 * 1024 * 1024) {
  try {
    if (!box || box.v !== 1 || typeof box.iv !== 'string' || typeof box.data !== 'string') return null;
    const iv = Buffer.from(box.iv, 'base64');
    const raw = Buffer.from(box.data, 'base64');
    if (iv.length !== 12 || raw.length < 17) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', keyOf(apiKey, 'res'), iv);
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(raw.subarray(raw.length - 16));
    // 解压上限：回应一般很小（取脚本的除外，调用的人给上限），中心出了问题发来高压缩比的东西也撑不爆桥接
    return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]), { maxOutputLength: maxOut }).toString('utf8'));
  } catch (e) { return null; }
}

// 中心地址只收 http(s)://主机[:端口]，后面的路径、参数不要（接口路径由这里拼）
function normUrl(u) {
  const s = String(u == null ? '' : u).trim() || DEFAULT_URL;
  let x;
  try { x = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'http://' + s); } catch (e) { throw new Error('中心地址不对，例如 http://192.168.0.36:17330'); }
  if (!/^https?:$/.test(x.protocol) || !x.hostname || x.username || x.password) throw new Error('中心地址要是 http:// 或 https:// 开头的地址，例如 http://192.168.0.36:17330');
  return `${x.protocol}//${x.host}`;
}
const keyHint = (k) => (KEY_RE.test(k || '') ? `prk_${KEY_RE.exec(k)[1]}_…` : '');

function postJson(base, p, text, timeoutMs, maxResponse = MAX_RESPONSE, signal) {
  const u = new URL(p, base);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method: 'POST', agent: false, timeout: timeoutMs, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxResponse) return req.destroy(new Error('中心的回应太大（地址填的可能不是中心）'));
        chunks.push(c);
      });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* 下面按状态码说 */ }
        resolve({ status: res.statusCode, body: j });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('连中心超时')));
    // 不等了（弹窗取消、整批到时限、浏览器断开）：正在下载的这一条也断掉。这一条完了就摘掉监听（一批要发很多条）
    if (signal) {
      const onAbort = () => req.destroy(new Error(String(signal.reason || '已取消')));
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
      }
    }
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? new Error('中心拒绝连接（地址、端口不对，或者中心没启动）')
      : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? new Error('连不上中心（不在同一个网络？）') : e));
    req.end(text);
  });
}

function createReporter({ dir, version = '', log = () => {}, machine = os.hostname() }) {
  const configFile = path.join(dir, 'report.json');
  const outbox = path.join(dir, 'outbox');
  const lockFile = path.join(outbox, '.lock');
  const maxBytes = Math.max(10, Number(process.env.PR_REPORT_OUTBOX_MB) || 1024) * 1024 * 1024;
  let config = null; // { url, key, person, platforms, platformsAt }
  let state = { lastOkAt: 0, lastError: '', blocked: '', nextAt: 0, sent: 0 };
  let backoff = 0;
  let timer = null;
  let timerAt = 0;
  let flushing = null;
  let again = false; // 发着的时候又该发了（新记录、配置改了）：这轮发完再来一轮
  let cfgGen = 0; // 配置改一次加一：改之前发出去的请求回来失败，不拿它去改现在的状态
  let batchBytes = BATCH_BYTES;
  let batchCount = BATCH_COUNT;
  let stopped = false;

  function loadConfig() {
    if (config) return config;
    try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { config = null; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) config = {}; // 文件写坏了：当成没配过
    if (typeof config.url !== 'string') config.url = DEFAULT_URL;
    if (!KEY_RE.test(config.key || '')) delete config.key;
    return config;
  }
  function saveConfig() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${configFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 }); // 有 Key，只给自己读
    fs.renameSync(tmp, configFile);
  }

  // 发件箱：一条记录一个文件，文件名按时间排，补发时先发早的
  const files = () => {
    try { return fs.readdirSync(outbox).filter((f) => f.endsWith('.json')).sort(); } catch (e) { return []; }
  };
  const sizeOf = (f) => { try { return fs.statSync(path.join(outbox, f)).size; } catch (e) { return 0; } };
  // 发件箱总量（待发的 + bad/、oversize/、held-*/ 里放着的）超过上限：先丢 bad/、oversize/ 里最早的（中心不收的），再丢待发里最早的。
  // held-*（换 Key 前别人名下的）不丢
  function trim() {
    const sub = (d) => { try { return fs.readdirSync(path.join(outbox, d)).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(d, f)); } catch (e) { return []; } };
    let dirs = [];
    try { dirs = fs.readdirSync(outbox, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (e) { /* 还没有 */ }
    const parkedList = dirs.flatMap(sub);
    const order = [...parkedList.filter((f) => !f.startsWith('held-')), ...files()];
    let total = [...parkedList, ...files()].reduce((n, f) => n + sizeOf(f), 0);
    let dropped = 0;
    for (const f of order) {
      if (total <= maxBytes) break;
      total -= sizeOf(f);
      try { fs.unlinkSync(path.join(outbox, f)); dropped++; } catch (e) { /* 别的进程刚发走 */ }
    }
    if (dropped) log(`上报发件箱超过 ${Math.round(maxBytes / 1048576)} MB，丢掉最早的 ${dropped} 条（中心一直连不上、或者有很多中心不收的？）`);
    if (total > maxBytes) log(`上报发件箱里换 Key 前别人名下的记录（held-*）占了 ${Math.round(total / 1048576)} MB，超过上限 ${Math.round(maxBytes / 1048576)} MB；换回那个 Key 发掉，或者手动清理`);
  }

  // 扩展交来的记录：补上电脑名、桥接版本，落盘后尽快发
  function enqueue(records, from = {}) {
    if (!Array.isArray(records)) throw new Error('records 要是数组');
    fs.mkdirSync(outbox, { recursive: true, mode: 0o700 });
    let n = 0;
    for (const r of records.slice(0, 500)) {
      if (!r || typeof r !== 'object' || !ID_RE.test(String(r.id || ''))) continue;
      const rec = { ...r, machine, client: { ...(r.client && typeof r.client === 'object' ? r.client : {}), bridge: version } };
      const b = rec.browser && typeof rec.browser === 'object' ? rec.browser : {};
      rec.browser = { ...b, label: b.label || from.profile || '', instanceId: b.instanceId || from.instanceId || '' };
      // 文件名按时间排：负数、小数会打乱顺序
      const at = Number.isFinite(rec.at) && rec.at > 0 ? Math.trunc(rec.at) : Date.now();
      const name = `${String(at).padStart(15, '0')}-${rec.id}.json`;
      const file = path.join(outbox, name);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
      fs.renameSync(tmp, file);
      n++;
    }
    if (n) { trim(); schedule(2000); }
    return { queued: n };
  }

  // 退避期间新来的记录不提前发；已经排了更早的一次就不往后推（一直有新记录进来也不会一直拖着）
  function schedule(ms, force) {
    if (stopped) return;
    const at = force ? Date.now() + ms : Math.max(Date.now() + ms, state.nextAt || 0);
    if (timer && timerAt <= at && !force) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timer = null;
      timerAt = 0;
      if (flushing) { again = true; return; }
      flush().catch((e) => log(`上报失败：${e.message}`));
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
  }

  // 同一个发件箱可能有两个桥接进程看着（换了主进程时）：发之前拿锁。
  // 持锁的进程已经退出、或者太久没续，就算没人拿着；拿不到过一会儿再试，不能等下一条记录进来才想起来
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  function lock(retried) {
    fs.mkdirSync(outbox, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (!retried) {
        try {
          const pid = Number(fs.readFileSync(lockFile, 'utf8'));
          if (!(pid > 0) || pid === process.pid || !alive(pid) || Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE) { fs.unlinkSync(lockFile); return lock(true); }
        } catch (x) { return lock(true); /* 刚被删掉 */ }
      }
      schedule(RETRY_MIN, true);
      return false;
    }
  }
  const unlock = () => { try { if (fs.readFileSync(lockFile, 'utf8') === String(process.pid)) fs.unlinkSync(lockFile); } catch (e) { /* 已经没了 */ } };

  // 挪到发件箱下的子目录里留着（不发也不删）
  // 挪不动（权限、占用）时抛错：发送循环拿它退避，不能当成挪走了接着处理同一批
  function park(f, sub) {
    const aside = path.join(outbox, sub);
    fs.mkdirSync(aside, { recursive: true, mode: 0o700 });
    try { fs.renameSync(path.join(outbox, f), path.join(aside, f)); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`发件箱里的文件挪不动（${e.code || e.message}）：${f}`); }
  }
  // 发完删掉；文件已经没了（别的进程处理了、trim 删了）也算
  function drop(f) {
    try { fs.unlinkSync(path.join(outbox, f)); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`发件箱里的文件删不掉（${e.code || e.message}）：${f}`); }
  }

  // 中心说 Key 不对：停发，等改配置；网络问题、中心忙：退避重试
  function failed(e, permanent, gen) {
    if (gen !== undefined && gen !== cfgGen) return; // 改配置之前发出的请求：结果不算数
    state.lastError = e.message;
    if (permanent) {
      state.blocked = e.message;
      state.nextAt = 0;
      return;
    }
    backoff = backoff ? Math.min(RETRY_MAX, backoff * 2) : RETRY_MIN;
    state.nextAt = Date.now() + backoff;
    schedule(backoff);
  }
  // 中心核对过 Key 才报的错，回应装在信封里（能用 Key 解开）：照它说的停发、搁置。
  // 解不开的错误回应可能不是中心回的（局域网里谁都能伪造一个 400、401、413）：只退避重试，不停发、不搁置
  const SEALED_CODES = { 401: ['revoked'], 409: ['replay'], 413: ['too_large'], 422: ['bad_request', 'stale'], 429: ['busy'] };
  function errorOf(res, key, aad) {
    const said = (x) => (x && typeof x.message === 'string' ? x.message.slice(0, 200) : '');
    let sealed = open(key, res.body, aad);
    // 解得开，但错误代码和状态码对不上（比如 401 里写的不是 revoked）：不按它停发、搁置
    if (sealed && (sealed.ok !== false || !(SEALED_CODES[res.status] || []).includes(sealed.error))) sealed = null;
    if (sealed) {
      if (res.status === 401) return { permanent: true, error: new Error(sealed.error === 'revoked' ? 'API Key 已被中心停用，请找管理员要新的' : `中心不认这个 API Key${said(sealed) ? '：' + said(sealed) : ''}`) };
      if (res.status === 413) return { tooLarge: true, sure: true, error: new Error('一次发的太多，中心不收') };
      if (res.status === 422 && sealed.error === 'stale') return { error: new Error('这台电脑的时钟和中心差太多（超过 24 小时），请校准系统时间') };
      // 中心确认是这个 Key 发的，但内容它不收：拆开找出是哪条，单条就挪到 bad/（重发也没用）
      if (res.status === 422) return { badBatch: true, error: new Error(`中心不收这批记录${said(sealed) ? '：' + said(sealed) : ''}`) };
      return { error: new Error(`中心返回 ${res.status}${said(sealed) ? '：' + said(sealed) : ''}`) };
    }
    if (res.status === 400 || res.status === 401) return { error: new Error('中心解不开上报的内容：API Key 不对，或者地址填的不是中心') };
    if (res.status === 413) return { tooLarge: true, error: new Error('一次发的太多，中心不收') };
    if (res.status === 404 || res.status === 405) return { error: new Error(`中心返回 ${res.status}：地址填的可能不是中心`) };
    return { error: new Error(`中心返回 ${res.status}${said(res.body) ? '：' + said(res.body) : ''}`) };
  }

  // c：这一轮用的配置快照（地址、Key），发送途中改了配置也不会拿新 Key 发旧一轮的东西
  // limits：回应大小上限 { maxResponse, maxOut }，只有取脚本这种回应大的才给；signal：中途不等了就断开
  async function call(p, body, timeoutMs = 60000, c = snapshot(), limits = {}) {
    if (!c.key) throw Object.assign(new Error('还没填 API Key'), { permanent: true });
    const box = seal(c.key, { ...body, ts: Date.now() }, p); // ts：中心按它拒收太旧的请求（防重放）
    const text = JSON.stringify(box);
    if (text.length > MAX_BODY) throw Object.assign(new Error('一次发的太多，超过中心能收的大小'), { tooLarge: true, sure: true });
    const res = await postJson(c.url, p, text, timeoutMs, limits.maxResponse, limits.signal);
    const aad = resAad(p, box);
    if (res.status !== 200) { const x = errorOf(res, c.key, aad); throw Object.assign(x.error, { status: res.status, permanent: x.permanent, tooLarge: x.tooLarge, sure: x.sure, badBatch: x.badBatch }); }
    const msg = open(c.key, res.body, aad, limits.maxOut);
    if (!msg || msg.ok !== true) throw new Error('中心的回应解不开（地址填的可能不是中心）');
    return msg;
  }
  const snapshot = () => { const c = loadConfig(); return { url: c.url, key: c.key, gen: cfgGen }; };

  async function flush() {
    if (flushing) { again = true; return flushing; }
    again = false;
    flushing = (async () => {
      const c = loadConfig();
      const snap = snapshot();
      const gen = cfgGen;
      if (!c.key || state.blocked || !files().length) return;
      if (state.nextAt > Date.now()) { schedule(0); return; } // 还在退避：到点再发
      if (!lock()) return;
      try {
        for (;;) {
          if (gen !== cfgGen) { again = true; break; } // 配置改了：这一轮到此为止，按新配置重新排
          if (stopped || state.blocked) break;
          const list = files();
          if (!list.length) break;
          const batch = [];
          let bytes = 0;
          for (const f of list) {
            const sz = sizeOf(f);
            if (batch.length && (bytes + sz > batchBytes || batch.length >= batchCount)) break;
            let rec = null;
            try { rec = JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8')); } catch (e) { /* 坏文件 */ }
            if (!rec || typeof rec.id !== 'string' || !ID_RE.test(rec.id)) { park(f, 'bad'); continue; }
            batch.push({ f, rec });
            bytes += sz;
          }
          if (!batch.length) break; // 剩下的都读不了也删不掉：别在这里空转，下次再说
          try { fs.utimesSync(lockFile, new Date(), new Date()); } catch (e) { /* 锁被当成过期删了：这批照发，中心按 id 去重 */ } // 还在发，锁不算过期
          let msg;
          try {
            msg = await call('/api/v1/ingest', { records: batch.map((x) => x.rec) }, 120000, snap);
          } catch (e) {
            // 中心嫌一次太多：下一批按条数、大小都减半（一条一条也嫌大的下面丢掉）
            // 拆小再发对谁回的 413 都安全；单条确定太大（自己算出来的、或者中心认证过的回应）才放到一边，不删
            if (e.tooLarge && batch.length > 1) { batchCount = Math.max(1, Math.floor(batch.length / 2)); batchBytes = Math.max(1, Math.floor(bytes / 2)); continue; }
            if (e.badBatch && batch.length > 1) { batchCount = Math.max(1, Math.floor(batch.length / 2)); continue; }
            if (e.badBatch) {
              park(batch[0].f, 'bad');
              log(`中心不收这条记录，放到 ${path.join(outbox, 'bad')}：${batch[0].rec.type} ${batch[0].rec.id}（${e.message}）`);
              continue;
            }
            if (e.tooLarge && e.sure) {
              park(batch[0].f, 'oversize');
              log(`上报的一条记录太大，中心不收，先放到 ${path.join(outbox, 'oversize')}：${batch[0].rec.type} ${batch[0].rec.id}`);
              continue;
            }
            return failed(e, e.permanent, gen);
          }
          const done = new Set([...(msg.accepted || []), ...(msg.duplicate || []), ...(msg.rejected || []).map((x) => x && x.id)]);
          for (const x of msg.rejected || []) log(`中心没收这条记录（${x && x.id}）：${x && x.error}`);
          let removed = 0;
          for (const x of batch) {
            if (!done.has(x.rec.id)) continue;
            drop(x.f); // 删不掉（不是已经没了）就抛错，下面退避，不当成发完
            removed++;
          }
          // 中心回的 id 一条都对不上：别死循环重发同一批
          if (!removed) return failed(new Error('中心的回应里没有这批记录的编号'), false, gen);
          state.sent += removed;
          state.lastOkAt = Date.now();
          state.lastError = '';
          state.nextAt = 0;
          backoff = 0;
          batchBytes = BATCH_BYTES;
          batchCount = BATCH_COUNT;
        }
        if (gen === cfgGen && Date.now() - (c.platformsAt || 0) > PLATFORMS_TTL) await refreshPlatforms().catch(() => {});
      } catch (e) {
        failed(e, false, gen);
      } finally {
        unlock();
      }
    })().finally(() => {
      flushing = null;
      if (again) schedule(0);
    });
    return flushing;
  }

  async function refreshPlatforms() {
    const gen = cfgGen;
    const msg = await call('/api/v1/config', {}, 15000);
    if (gen !== cfgGen || !Array.isArray(msg.platforms)) return; // 等回应期间换了中心或 Key：不把旧中心的规则写进新配置
    const c = loadConfig();
    c.platforms = msg.platforms.filter((p) => p && typeof p.id === 'string' && Array.isArray(p.hosts)).slice(0, 200)
      .map((p) => ({ id: p.id.slice(0, 40), name: String(p.name || p.id).slice(0, 64), hosts: p.hosts.map(String).filter(Boolean).slice(0, 100) }));
    c.platformsAt = Date.now();
    saveConfig();
  }

  // 试一下中心认不认这个 Key：认就记下是谁，顺手拿平台规则
  async function test() {
    const gen = cfgGen;
    try {
      const msg = await call('/api/v1/ping', {}, 15000);
      if (gen !== cfgGen) return { ok: false, error: '测试期间改了配置，这次结果作废' };
      const c = loadConfig();
      c.person = String(msg.person || '').slice(0, 60);
      saveConfig();
      state.blocked = '';
      state.lastError = '';
      state.nextAt = 0;
      backoff = 0;
      await refreshPlatforms().catch(() => {});
      schedule(0, true);
      return { ok: true, person: c.person };
    } catch (e) {
      if (gen === cfgGen) {
        state.lastError = e.message;
        if (e.permanent) state.blocked = e.message;
      }
      return { ok: false, error: e.message };
    }
  }

  // 改中心地址、Key：改完马上试一次。key 传空串 = 清掉，不传 = 不改
  async function setConfig({ url, key }) {
    const c = loadConfig();
    const nextUrl = url === undefined ? c.url : normUrl(url);
    let nextKey = c.key;
    if (key !== undefined) {
      const k = String(key || '').trim();
      if (k && !KEY_RE.test(k)) throw new Error('API Key 格式不对：应该是 prk_ 开头的一串，从中心后台复制完整的');
      nextKey = k || undefined;
    }
    if (nextUrl !== c.url || nextKey !== c.key) {
      cfgGen++;
      const kidOf = (k) => (k ? KEY_RE.exec(k)[1] : '');
      if (kidOf(c.key) !== kidOf(nextKey)) holdFor(kidOf(c.key), kidOf(nextKey));
      c.url = nextUrl;
      c.key = nextKey;
      delete c.person;
      delete c.platformsAt;
      saveConfig();
    }
    state.blocked = '';
    state.lastError = '';
    state.nextAt = 0;
    backoff = 0;
    const t = c.key ? await test() : null;
    return { ...status(), test: t };
  }

  // 发件箱里的记录是在旧 Key 下产生的（中心按 Key 认人）：换成别人的 Key 时不能当成新 Key 的人发出去。
  // 旧 Key 的挪到 held-<旧 kid>/ 里先不发；换回那个 Key 时挪回来接着发。还没填过 Key 时攒下的，给第一个填上的 Key
  function holdFor(oldKid, newKid) {
    const list = files();
    if (oldKid && list.length) {
      const held = path.join(outbox, 'held-' + oldKid);
      fs.mkdirSync(held, { recursive: true, mode: 0o700 });
      // 挪不动的（权限、占用）：不换 Key，免得它们用新 Key 发出去、算到别人头上
      const stuck = [];
      for (const f of list) { try { fs.renameSync(path.join(outbox, f), path.join(held, f)); } catch (e) { if (e.code !== 'ENOENT') stuck.push(f); } }
      if (stuck.length) throw new Error(`换 Key 前要把旧 Key 名下没发的 ${stuck.length} 条挪到 ${held}，有挪不动的（文件被占用或没权限），这次没换 Key，请稍后再试`);
      log(`换了 API Key：旧 Key（${oldKid}）名下还有 ${list.length} 条没发出，先放在 ${held}，换回那个 Key 时接着发`);
    }
    const back = newKid && path.join(outbox, 'held-' + newKid);
    if (back && fs.existsSync(back)) {
      for (const f of fs.readdirSync(back)) { try { fs.renameSync(path.join(back, f), path.join(outbox, f)); } catch (e) { /* ignore */ } }
      try { fs.rmdirSync(back); } catch (e) { /* 没挪完 */ }
    }
  }
  // 放在旁边没发的：换 Key 前旧 Key 的、中心嫌太大的
  function parked() {
    try {
      return fs.readdirSync(outbox, { withFileTypes: true }).filter((d) => d.isDirectory())
        .reduce((n, d) => n + fs.readdirSync(path.join(outbox, d.name)).filter((f) => f.endsWith('.json')).length, 0);
    } catch (e) { return 0; }
  }

  // 一问一答的请求（脚本同步）：不经发件箱，用现在的地址和 Key 发一次，出错原样抛给弹窗看。
  // Key 被停用时顺带让发件箱也停发（和上报遇到时一样）
  // c：配置快照，一批请求用同一份（中途改了中心地址、Key 也不会混着发）
  async function request(p, body, { timeoutMs = 60000, maxResponse, maxOut, signal, c = snapshot() } = {}) {
    const gen = c.gen; // 这份配置是哪一代的：拿旧 Key 发的被停用了，不拿它去停现在的发件箱
    try {
      return await call(p, body, timeoutMs, c, { maxResponse, maxOut, signal });
    } catch (e) {
      if (e.permanent && e.status === 401) failed(e, true, gen);
      if (e.status === 404) throw new Error('中心不认这个接口：中心版本太旧（脚本同步要 1.2.0 以上，找管理员升级），或者地址填的不是中心');
      if (e.badBatch) throw new Error(e.message.replace('中心不收这批记录', '中心不收这个请求'));
      throw e;
    }
  }

  function status() {
    const c = loadConfig();
    const list = files();
    return {
      url: c.url,
      keySet: !!c.key,
      keyHint: keyHint(c.key),
      person: c.person || '',
      queued: list.length,
      queuedBytes: list.reduce((n, f) => n + sizeOf(f), 0),
      lastOkAt: state.lastOkAt,
      lastError: state.lastError,
      blocked: state.blocked,
      nextAt: state.nextAt,
      sent: state.sent,
      parked: parked(),
      platforms: Array.isArray(c.platforms) ? c.platforms : null,
    };
  }

  function start() {
    stopped = false;
    if (files().length) schedule(3000);
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
  }

  return { enqueue, flush, test, setConfig, status, start, stop, request, snapshot };
}

module.exports = { createReporter, seal, open, normUrl, KEY_RE, DEFAULT_URL };
