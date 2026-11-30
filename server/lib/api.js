// 给桥接用的接口（PROTOCOL.md）：ping 认人、config 发平台规则、ingest 收记录，scripts* 是脚本同步（列表、取一条、共享到团队）。
// 请求、回应都是信封，接口路径做 AAD。处理分两段：
//   认证前（收包、看信封格式、按 kid 找 Key、AES-GCM 校验）：出错回明文 { error, message }，一律 400 bad_envelope，
//     kid 不存在时拿假 Key 走完同样的流程，回应和 secret 不对时一模一样，没法用来试探哪些 kid 存在；
//   认证后（确认是这个 Key 发的之后）：出错也装进信封回（res 密钥 + 同一路径），明文 { ok: false, error, message }，
//     桥接只信自己解得开的错误回应：中间人伪造不了「Key 停用了」「这批数据坏了」让它停发。
// 认证后的顺序：先看 Key 停没停用（停了直接拒，不解压）→ 防重放 → 解压 → JSON → ts → 各接口
'use strict';
const zlib = require('zlib');
const { promisify } = require('util');
const { keyOf, fakeKey, parseBox, decrypt, inflate, seal, EnvelopeError } = require('./envelope');
const { normalize, searchText, MAX_RECORD } = require('./records');
const { RevokedError } = require('./store');
const { platformOf } = require('./platforms');
const { HttpError, Aborted, sendJson, sendError, sendAndClose, readBody, clientIp } = require('./http');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const ROUTES = new Set(['/api/v1/ping', '/api/v1/config', '/api/v1/ingest', '/api/v1/scripts', '/api/v1/scripts/get', '/api/v1/scripts/share']);
const HOUR = 3600 * 1000;
const MB = 1024 * 1024;

// 都可以在测试里调小
const DEFAULT_LIMITS = {
  maxBody: 64 * MB, // 信封 JSON 最大 64 MB（协议定的）
  maxPlain: 96 * MB, // 解压后的明文最大 96 MB（协议定的）
  maxRecords: 1000, // 一次最多 1000 条（协议定的）
  maxRecord: MAX_RECORD, // 单条记录 JSON 最大 50 MB（协议定的）
  maxReceiving: 8, // 同时在收请求体的（认证前）：再多回明文 429
  idleMs: 30000, // 收请求体时这么久一点数据都没来就断开
  maxProcessing: 4, // 认证后同时在处理的：再多回封好的 429
  plainBudget: 256 * MB, // 所有正在处理的请求解压后加起来最多这么多，超了回封好的 429
  tsWindow: 24 * HOUR, // 请求里的 ts 和中心时钟最多差这么多
};
// 防重放：每个 Key 记住用过的 iv。ts 前后各放宽 24 小时，一个信封最多 48 小时内都「新鲜」，所以记 48 小时
const REPLAY_KEEP = 48 * HOUR;
const REPLAY_PER_KID = 20000;
const REPLAY_MAX_KIDS = 5000;

function createApi({ store, version, now, log, limits = {} }) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  let receiving = 0;
  let processing = 0;
  let plainUsed = 0;
  const seen = new Map(); // kid → Map(iv hex → 第一次见到的时间)

  // 见过这个 iv 返回 true；没见过就记下。超过上限先丢最早的（ts 窗口还兜着底）
  function replayed(kid, ivHex) {
    const t = now();
    let m = seen.get(kid);
    if (m) { seen.delete(kid); seen.set(kid, m); } else {
      m = new Map();
      seen.set(kid, m);
      if (seen.size > REPLAY_MAX_KIDS) seen.delete(seen.keys().next().value);
    }
    for (const [k, at] of m) {
      if (t - at <= REPLAY_KEEP) break;
      m.delete(k);
    }
    const old = m.get(ivHex);
    if (old != null && t - old <= REPLAY_KEEP) return true;
    m.set(ivHex, t);
    if (m.size > REPLAY_PER_KID) m.delete(m.keys().next().value);
    return false;
  }

  async function ingest(msg, key) {
    const list = msg.records;
    msg.records = null;
    if (!Array.isArray(list)) throw new HttpError(422, 'bad_request', '请求里的 records 不是列表');
    if (list.length > L.maxRecords) throw new HttpError(422, 'bad_request', `一次最多发 ${L.maxRecords} 条，这次有 ${list.length} 条，请拆开发`);
    const total = list.length;
    const accepted = [];
    const duplicate = [];
    const rejected = [];
    const seenIds = new Set();
    const todo = [];
    // 一条一条处理：检查 → 压缩 → 拼搜索文字，做完就把原对象从数组里摘掉，
    // 不让整批的原对象、JSON 文本、压缩结果、搜索文字同时都留在内存里
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      list[i] = null;
      const r = normalize(raw, { now: now(), maxRecord: L.maxRecord });
      if (r.error) { rejected.push({ id: r.id, error: r.error }); continue; }
      // 同一批里重复的、库里已经有的，都不用再压缩一遍
      if (seenIds.has(r.id) || store.hasRecord(r.id)) { duplicate.push(r.id); continue; }
      seenIds.add(r.id);
      let buf = Buffer.from(r.json, 'utf8');
      r.json = null;
      const size = buf.length;
      const gz = await gzip(buf); // 压缩走线程池，不卡别的请求
      buf = null;
      todo.push({ id: r.id, meta: r.meta, size, gz, text: searchText(raw) });
    }
    // 扩展没认出平台的（它用的规则是桥接隔几个小时才取一次的），按中心现在的规则从网址再认一次；只改元数据列，原样的记录不动。
    // 紧挨着写库读规则（中间不让出）：后台刚存了新规则，这批就按新的认，补平台那一轮也不会漏掉它们
    const rules = store.getPlatforms();
    for (const it of todo) if (!it.meta.platform && it.meta.url) it.meta.platform = platformOf(it.meta.url, rules);
    const got = store.insertRecords(todo, { personId: key.person_id, kid: key.kid, receivedAt: now() });
    todo.length = 0;
    accepted.push(...got.inserted);
    duplicate.push(...got.duplicate);
    if (total) log(`收到 ${key.person}（${key.kid}）${total} 条：新 ${accepted.length}，重复 ${duplicate.length}，格式不对 ${rejected.length}`);
    return { ok: true, accepted, duplicate, rejected };
  }

  // ---- 脚本同步：自己各台电脑传的脚本互相拿，别人「共享到团队」的也能拿（PROTOCOL.md「脚本同步」） ----
  const scriptId = (v) => {
    if (typeof v !== 'string' || !v || v.length > 256) throw new HttpError(422, 'bad_request', '脚本 id 不对');
    return v;
  };
  const scriptOf = (r, mine) => ({
    person: r.person || '', personId: r.person_id, id: r.script_id, name: r.script_name, version: r.version, savedAt: r.saved_at,
    platform: r.platform, store: r.store, size: r.size, tooLarge: !!r.truncated, shared: !!r.shared,
    // 哪台电脑、哪个浏览器传的只给本人看：扩展拿它认出「这个浏览器自己传的」
    ...(mine ? { machine: r.machine, browser: { label: r.browser_label, instanceId: r.browser_id } } : {}),
  });
  function scriptList(key) {
    const { mine, team, sharedIds } = store.scriptLists(key.person_id);
    return { ok: true, person: key.person, personId: key.person_id, mine: mine.map((r) => scriptOf(r, true)), team: team.map((r) => scriptOf(r, false)), sharedIds };
  }
  // 拿不到（没有、没共享、太大当时只传了预览）不算出错：回 script: null 和原因，桥接照原因提示
  async function scriptGet(msg, key) {
    const owner = msg.person;
    if (!Number.isSafeInteger(owner) || owner <= 0) throw new HttpError(422, 'bad_request', 'person 要是人员 id');
    const r = store.scriptFor(key.person_id, owner, scriptId(msg.id));
    if (!r) return { ok: true, script: null, reason: '中心没有这条脚本，或者作者已经取消共享' };
    if (r.truncated) return { ok: true, script: null, reason: '这条脚本太大，上报时只传了一部分，同步不了' };
    const gz = store.body(r.n);
    let rec = null;
    // 存的时候单条最大 50 MB（协议定的），解压上限给宽一点
    try { rec = gz && JSON.parse((await gunzip(gz, { maxOutputLength: 64 * 1024 * 1024 })).toString('utf8')); } catch (e) { rec = null; }
    if (!rec || !rec.data || typeof rec.data !== 'object') return { ok: true, script: null, reason: '中心存的这条脚本读不出来' };
    // 读包、解压要一会儿：这期间 Key 停用了、作者取消共享了，这次不给
    const now = store.keyByKid(key.kid);
    if (!now || now.revoked_at != null) throw new RevokedError('这个 Key 已经停用');
    if (!store.scriptFor(key.person_id, owner, r.script_id)) return { ok: true, script: null, reason: '作者刚取消了共享' };
    return { ok: true, script: { ...scriptOf(r, owner === key.person_id), data: rec.data } };
  }
  function scriptShare(msg, key) {
    if (typeof msg.on !== 'boolean') throw new HttpError(422, 'bad_request', 'on 要是 true 或 false');
    const id = scriptId(msg.id);
    const out = store.setScriptShared(key.person_id, id, msg.on, key.kid);
    log(`${key.person}（${key.kid}）${msg.on ? '共享到团队' : '取消团队共享'}：脚本 ${id}`);
    return { ok: true, ...out };
  }

  async function handle(req, res) {
    const path = req.url.split('?')[0];
    const refuse = (status, code, message, headers) => { req.resume(); return sendError(res, status, code, message, headers); };
    if (!ROUTES.has(path)) return refuse(404, 'not_found', '没有这个接口');
    if (req.method !== 'POST') return refuse(405, 'method_not_allowed', '只接受 POST', { allow: 'POST' });

    // ---- 认证前：收包 ----
    if (receiving >= L.maxReceiving) return sendAndClose(req, res, 429, 'busy', '中心正忙，请稍后再发');
    receiving++;
    let body;
    try {
      body = await readBody(req, L.maxBody, L.idleMs);
    } catch (e) {
      if (e instanceof HttpError && e.status === 413) return sendAndClose(req, res, 413, 'too_large', e.message);
      // 中途断开、太久没数据：不回（对方收不到，也不能让旧桥接把它当成 Key 不对）
      if (e instanceof Aborted) return req.destroy();
      throw e;
    } finally {
      receiving--;
    }
    const badEnvelope = () => sendError(res, 400, 'bad_envelope', 'Key 不对，或者内容被改过、发错了接口，解不开');
    let parsed;
    try { parsed = parseBox(JSON.parse(body.toString('utf8'))); } catch (e) { parsed = null; }
    body = null;
    if (!parsed) return badEnvelope();
    const key = store.keyByKid(parsed.kid);
    let gz = decrypt(keyOf(key ? key.key : fakeKey(parsed.kid), 'req'), parsed, path);
    parsed.raw = null;
    if (!gz || !key) return badEnvelope();

    // ---- 认证后：错误也封进信封 ----
    // 回应的 AAD = 路径 + 换行 + 这次请求的 iv：回应绑定到这一个请求，旧回应换到别的请求上解不开
    const resKey = keyOf(key.key, 'res');
    const resAad = `${path}\n${parsed.iv.toString('base64')}`;
    const reply = async (status, obj) => sendJson(res, status, await seal(resKey, obj, resAad));
    const fail = (status, code, message) => reply(status, { ok: false, error: code, message });
    if (key.revoked_at != null) return fail(401, 'revoked', '这个 Key 已经停用，请找管理员要新的');
    if (replayed(key.kid, parsed.iv.toString('hex'))) return fail(409, 'replay', '这个请求已经收到过了（重放）');
    if (processing >= L.maxProcessing) return fail(429, 'busy', '中心正忙，请稍后再发');
    processing++;
    let taken = 0;
    const take = (n) => {
      if (plainUsed + n > L.plainBudget) return false;
      plainUsed += n;
      taken += n;
      return true;
    };
    try {
      let msg;
      try {
        let plain = await inflate(gz, L.maxPlain, take);
        gz = null;
        try { msg = JSON.parse(plain.toString('utf8')); } catch (e) { throw new EnvelopeError('bad_request', '解开后不是 JSON'); }
        plain = null;
      } catch (e) {
        if (!(e instanceof EnvelopeError)) throw e;
        const status = { too_large: 413, busy: 429 }[e.code] || 422;
        return fail(status, e.code, e.message);
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return fail(422, 'bad_request', '解开后不是对象');
      if (typeof msg.ts !== 'number' || !Number.isFinite(msg.ts)) return fail(422, 'stale', '请求里缺少 ts（毫秒时间戳）');
      const skew = msg.ts - now();
      if (Math.abs(skew) > L.tsWindow) {
        return fail(422, 'stale', `这台电脑的时间和中心差了 ${Math.round(Math.abs(skew) / HOUR)} 小时，请校准电脑时间`);
      }
      store.touchKey(key.kid, clientIp(req));

      let out;
      if (path === '/api/v1/ping') out = { ok: true, person: key.person, server: version };
      else if (path === '/api/v1/config') out = { ok: true, platforms: store.getPlatforms() };
      else if (path === '/api/v1/scripts') out = scriptList(key);
      else if (path === '/api/v1/scripts/get') out = await scriptGet(msg, key);
      else if (path === '/api/v1/scripts/share') out = scriptShare(msg, key);
      else out = await ingest(msg, key);
      msg = null;
      return await reply(200, out);
    } catch (e) {
      if (e instanceof RevokedError) return fail(401, 'revoked', '这个 Key 已经停用，请找管理员要新的');
      if (e instanceof HttpError) return fail(e.status, e.code, e.message);
      log(`处理 ${path} 出错：${e.stack || e.message}`);
      // 服务端自己的毛病回明文 500：桥接解不开，会退避重试
      return sendError(res, 500, 'server_error', '中心处理出错，请稍后重试');
    } finally {
      processing--;
      plainUsed -= taken;
    }
  }

  return { handle };
}

module.exports = { createApi, DEFAULT_LIMITS };
