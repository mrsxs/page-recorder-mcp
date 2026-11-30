// 中心的数据库（node:sqlite，一个文件 report.db）：人员、Key、记录元数据、gzip 过的记录本体、全文索引、设置。
// 记录分三张表存：records 只放筛选、列表要用的元数据（小，带索引）；bodies 放 gzip 后的完整记录，只有看详情、导出才读；
// record_fts 是 FTS5 trigram 索引，按任意 3 个字以上的片段搜。三张表用同一个行号 n 对上。
// 库里有 Key 全文（解密要用）和各人浏览器里抓来的原始数据，文件权限要管好，见 README。
'use strict';
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { newKey } = require('./envelope');
const { DEFAULT_PLATFORMS } = require('./platforms');
const { TYPES } = require('./records');

const DAY = 86400000;
const SCHEMA_VERSION = 1;
const DEFAULT_RETENTION = { run: 0, script: 0, requests: 0 };

// records 的行号用 AUTOINCREMENT：删掉的行号不再分给新记录，导出、详情拿着旧行号不会串到别的数据上
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS persons (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  kid TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  person_id INTEGER NOT NULL REFERENCES persons(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  last_ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS api_keys_person ON api_keys(person_id);
CREATE TABLE IF NOT EXISTS records (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  at INTEGER,
  received_at INTEGER NOT NULL,
  t INTEGER NOT NULL,
  person_id INTEGER NOT NULL REFERENCES persons(id),
  kid TEXT NOT NULL DEFAULT '',
  machine TEXT NOT NULL DEFAULT '',
  browser_label TEXT NOT NULL DEFAULT '',
  browser_id TEXT NOT NULL DEFAULT '',
  ext_version TEXT NOT NULL DEFAULT '',
  bridge_version TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  store TEXT NOT NULL DEFAULT '',
  script_id TEXT NOT NULL DEFAULT '',
  script_name TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT '',
  api TEXT NOT NULL DEFAULT '',
  ok INTEGER,
  error TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  truncated INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  stored INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS records_t ON records(t);
CREATE INDEX IF NOT EXISTS records_person ON records(person_id, t);
CREATE INDEX IF NOT EXISTS records_platform ON records(platform, t);
CREATE INDEX IF NOT EXISTS records_store ON records(store, t);
CREATE INDEX IF NOT EXISTS records_type ON records(type, t);
CREATE INDEX IF NOT EXISTS records_source ON records(source, t);
CREATE INDEX IF NOT EXISTS records_script ON records(script_name, t);
CREATE INDEX IF NOT EXISTS records_received ON records(type, received_at);
CREATE TABLE IF NOT EXISTS bodies (n INTEGER PRIMARY KEY, gz BLOB NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS record_fts USING fts5(text, tokenize='trigram');
`;

// t：客户端时间 at，缺了（或不合理）用收到时间。列表排序、按日期筛、按天统计都看它
const LIST_COLS = `r.n, r.id, r.type, r.source, r.at, r.received_at, r.t, r.person_id, p.name AS person, r.machine,
  r.browser_label, r.platform, r.store, r.script_id, r.script_name, r.url, r.mode, r.api, r.ok, r.duration_ms, r.truncated, r.size, r.stored`;
const DETAIL_COLS = `${LIST_COLS}, r.kid, r.browser_id, r.ext_version, r.bridge_version, r.error`;
const FROM = 'FROM records r LEFT JOIN persons p ON p.id = r.person_id';

class StoreError extends Error {}
// 写入时发现 Key 已经停用（停用发生在这个请求处理到一半时）：整批不写
class RevokedError extends Error {}

const pauseTurn = () => new Promise((resolve) => setImmediate(resolve));

// 关键词：按空白分成几个词，都要出现。3 个字以上的走 trigram 索引（短语查询，等于找连续的这段文字），
// 不到 3 个字的 trigram 用不上，退回对索引里存的文字做 LIKE（慢，要扫全表）。
// 返回的是对 record_fts 的 WHERE 条件
function keywordClause(q) {
  // NUL 会让 FTS5 的词法解析截断、引号不闭合（报语法错）：去掉
  const terms = [...new Set(String(q || '').replace(/\u0000/g, '').trim().split(/\s+/).filter(Boolean))].slice(0, 10);
  if (!terms.length) return null;
  const conds = [];
  const args = [];
  const long = terms.filter((t) => [...t].length >= 3);
  if (long.length) {
    conds.push('record_fts MATCH ?');
    args.push(long.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND '));
  }
  for (const t of terms.filter((x) => [...x].length < 3)) {
    conds.push("text LIKE ? ESCAPE '\\'");
    args.push(`%${t.replace(/[\\%_]/g, '\\$&')}%`);
  }
  return { sql: conds.join(' AND '), args };
}

function openStore(file, { now = Date.now } = {}) {
  const db = new DatabaseSync(file);
  // auto_vacuum 只能在建表之前设：设成增量的，清理过期数据后能把空出来的页还给磁盘
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
  db.exec(SCHEMA);
  // 库文件只给自己读写（-wal、-shm 是 SQLite 照着主文件的权限建的，已经存在的也一起改）
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try { fs.chmodSync(f, 0o600); } catch (e) { /* 不存在，或者 Windows 上不管这个 */ }
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) { /* 已经回滚了 */ }
      throw e;
    }
  }

  const getMeta = db.prepare('SELECT v FROM meta WHERE k = ?');
  const setMeta = db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  const readJson = (k, dflt) => {
    const row = getMeta.get(k);
    if (!row) return dflt;
    try { return JSON.parse(row.v); } catch (e) { return dflt; }
  };
  // 第一次启动写入默认设置；以后不覆盖后台改过的
  if (!getMeta.get('schema')) setMeta.run('schema', String(SCHEMA_VERSION));
  if (!getMeta.get('platforms')) setMeta.run('platforms', JSON.stringify(DEFAULT_PLATFORMS));
  if (!getMeta.get('retention')) setMeta.run('retention', JSON.stringify(DEFAULT_RETENTION));

  const st = {
    keyByKid: db.prepare(`SELECT k.kid, k.key, k.person_id, k.revoked_at, p.name AS person
      FROM api_keys k JOIN persons p ON p.id = k.person_id WHERE k.kid = ?`),
    keyRevoked: db.prepare('SELECT revoked_at FROM api_keys WHERE kid = ?'),
    touchKey: db.prepare('UPDATE api_keys SET last_used_at = ?, last_ip = ? WHERE kid = ?'),
    hasKid: db.prepare('SELECT 1 FROM api_keys WHERE kid = ?'),
    insertKey: db.prepare('INSERT INTO api_keys (kid, key, person_id, created_at) VALUES (?, ?, ?, ?)'),
    revokeKey: db.prepare('UPDATE api_keys SET revoked_at = ? WHERE kid = ? AND revoked_at IS NULL'),
    personById: db.prepare('SELECT id, name, created_at FROM persons WHERE id = ?'),
    personByName: db.prepare('SELECT id FROM persons WHERE name = ?'),
    insertPerson: db.prepare('INSERT INTO persons (name, created_at) VALUES (?, ?)'),
    hasRecord: db.prepare('SELECT 1 FROM records WHERE id = ?'),
    insertRecord: db.prepare(`INSERT OR IGNORE INTO records (id, type, source, at, received_at, t, person_id, kid, machine,
      browser_label, browser_id, ext_version, bridge_version, platform, store, script_id, script_name, url, mode, api,
      ok, error, duration_ms, truncated, size, stored)
      VALUES ($id, $type, $source, $at, $received_at, $t, $person_id, $kid, $machine,
      $browser_label, $browser_id, $ext_version, $bridge_version, $platform, $store, $script_id, $script_name, $url, $mode, $api,
      $ok, $error, $duration_ms, $truncated, $size, $stored)`),
    insertBody: db.prepare('INSERT INTO bodies (n, gz) VALUES (?, ?)'),
    insertFts: db.prepare('INSERT INTO record_fts (rowid, text) VALUES (?, ?)'),
    body: db.prepare('SELECT gz FROM bodies WHERE n = ?'),
    detail: db.prepare(`SELECT ${DETAIL_COLS} ${FROM} WHERE r.n = ?`),
    expired: db.prepare('SELECT n FROM records WHERE type = ? AND received_at < ? LIMIT ?'),
    freePages: db.prepare('PRAGMA freelist_count'),
  };

  // ---------- 人员和 Key ----------

  function createPerson(name) {
    const nm = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!nm || nm.length > 64) throw new StoreError('人员名字要填，最多 64 个字');
    if (st.personByName.get(nm)) throw new StoreError(`已经有叫「${nm}」的人员了`);
    const r = st.insertPerson.run(nm, now());
    return { id: Number(r.lastInsertRowid), name: nm };
  }
  // 给人员发一个新 Key，返回全文：只有这一次能拿到，后台不再显示
  function createKey(personId) {
    const person = st.personById.get(personId);
    if (!person) throw new StoreError('没有这个人员');
    let k = newKey();
    while (st.hasKid.get(k.kid)) k = newKey();
    st.insertKey.run(k.kid, k.key, person.id, now());
    return { kid: k.kid, key: k.key, person: person.name };
  }
  function revokeKey(kid) {
    if (!st.hasKid.get(kid)) throw new StoreError('没有这个 Key');
    st.revokeKey.run(now(), kid);
  }
  const keyByKid = (kid) => st.keyByKid.get(kid) || null;
  const touchKey = (kid, ip) => st.touchKey.run(now(), String(ip || '').slice(0, 64), kid);

  // 人员列表：每人的 Key（不含全文）和记录数
  function listPersons() {
    const persons = db.prepare('SELECT id, name, created_at FROM persons ORDER BY created_at, id').all();
    const keys = db.prepare('SELECT kid, person_id, created_at, revoked_at, last_used_at, last_ip FROM api_keys ORDER BY created_at, kid').all();
    const counts = new Map(db.prepare('SELECT person_id, COUNT(*) AS c FROM records GROUP BY person_id').all().map((r) => [r.person_id, r.c]));
    return persons.map((p) => ({
      ...p,
      records: counts.get(p.id) || 0,
      keys: keys.filter((k) => k.person_id === p.id).map(({ person_id, ...k }) => k),
    }));
  }

  // ---------- 记录 ----------

  const hasRecord = (id) => !!st.hasRecord.get(id);
  // items: [{ id, meta, size, gz, text }]。INSERT OR IGNORE：两个请求同时送来同一条时，后到的算重复。
  // 事务里再查一次 Key：停用发生在这个请求处理到一半时，整批不写
  function insertRecords(items, { personId, kid, receivedAt }) {
    const inserted = [];
    const duplicate = [];
    tx(() => {
      const k = st.keyRevoked.get(kid);
      if (!k || k.revoked_at != null) throw new RevokedError('这个 Key 已经停用');
      for (const it of items) {
        const r = st.insertRecord.run({
          ...it.meta, id: it.id, received_at: receivedAt, t: it.meta.at == null ? receivedAt : it.meta.at,
          person_id: personId, kid, size: it.size, stored: it.gz.length,
        });
        if (!r.changes) { duplicate.push(it.id); continue; }
        const n = Number(r.lastInsertRowid);
        st.insertBody.run(n, it.gz);
        if (it.text) st.insertFts.run(n, it.text);
        inserted.push(it.id);
      }
    });
    return { inserted, duplicate };
  }

  // 有关键词时，先把命中的行号放进一张临时表（只扫一遍全文索引），COUNT、分页、导出的每一批都直接用它。
  // 每次用完删掉；名字带序号，同时有几个查询、导出也不会互相影响
  let hitsSeq = 0;
  function openHits(q) {
    const kw = keywordClause(q);
    if (!kw) return null;
    const name = `kw_hits_${++hitsSeq}`;
    db.exec(`CREATE TEMP TABLE ${name} (n INTEGER PRIMARY KEY)`);
    try {
      db.prepare(`INSERT INTO temp.${name} (n) SELECT rowid FROM record_fts WHERE ${kw.sql}`).run(...kw.args);
    } catch (e) {
      db.exec(`DROP TABLE IF EXISTS temp.${name}`);
      throw e;
    }
    return name;
  }
  const closeHits = (name) => { if (name) db.exec(`DROP TABLE IF EXISTS temp.${name}`); };

  // f 是 admin 那边整理好的筛选条件：值为 null/undefined 的不筛。after：导出的游标 [t, n]，只要排在它后面的
  function where(f = {}, hits = null, after = null) {
    const w = [];
    const a = [];
    const eq = (col, v) => { if (v != null) { w.push(`${col} = ?`); a.push(v); } };
    eq('r.person_id', f.person);
    eq('r.platform', f.platform);
    eq('r.store', f.store);
    eq('r.script_name', f.script);
    eq('r.type', f.type);
    eq('r.source', f.source);
    eq('r.ok', f.ok);
    if (f.from != null) { w.push('r.t >= ?'); a.push(f.from); }
    if (f.to != null) { w.push('r.t < ?'); a.push(f.to); }
    if (hits) w.push(`r.n IN (SELECT n FROM temp.${hits})`);
    if (after) { w.push('(r.t, r.n) < (?, ?)'); a.push(after[0], after[1]); }
    return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
  }

  function listRecords(f, page = 1, size = 50) {
    const hits = openHits(f && f.q);
    try {
      const { sql, args } = where(f, hits);
      const total = db.prepare(`SELECT COUNT(*) AS c FROM records r ${sql}`).get(...args).c;
      const items = db.prepare(`SELECT ${LIST_COLS} ${FROM} ${sql} ORDER BY r.t DESC, r.n DESC LIMIT ? OFFSET ?`)
        .all(...args, size, (page - 1) * size);
      return { total, items };
    } finally {
      closeHits(hits);
    }
  }
  // 导出用的游标：按 (t, n) 倒序一批批往下取，不先把所有行号读进内存；导出中途有删有增也不会重复、错位。
  // 用完（包括浏览器中途断开）一定要 close
  function cursor(f) {
    let hits = openHits(f && f.q);
    let after = null;
    let done = false;
    return {
      next(limit = 500) {
        if (done) return [];
        const { sql, args } = where(f, hits, after);
        const rows = db.prepare(`SELECT ${DETAIL_COLS} ${FROM} ${sql} ORDER BY r.t DESC, r.n DESC LIMIT ?`).all(...args, limit);
        if (rows.length < limit) done = true;
        if (rows.length) after = [rows[rows.length - 1].t, rows[rows.length - 1].n];
        return rows;
      },
      close() { closeHits(hits); hits = null; done = true; },
    };
  }
  const detail = (n) => st.detail.get(n) || null;
  const body = (n) => { const row = st.body.get(n); return row ? row.gz : null; };

  // 筛选下拉框的选项：库里已有的值
  function options() {
    const distinct = (col) => db.prepare(`SELECT DISTINCT ${col} AS v FROM records`).all().map((r) => r.v)
      .sort((x, y) => x.localeCompare(y, 'zh-CN'));
    return {
      persons: db.prepare('SELECT id, name FROM persons ORDER BY name').all(),
      platforms: distinct('platform'),
      stores: distinct('store'),
      scripts: distinct('script_name'),
      sources: distinct('source'),
    };
  }

  // ---------- 统计 ----------

  // tzMin：浏览器所在时区比 UTC 快多少分钟，「按天」按看的人那边的日子分
  function stats(tzMin = 0) {
    const off = tzMin * 60000;
    const today = Math.floor((now() + off) / DAY);
    const firstDay = today - 29;
    const rows = db.prepare(`SELECT CAST((t + ?) / ${DAY} AS INTEGER) AS d, COUNT(*) AS c FROM records
      WHERE t >= ? AND t < ? GROUP BY d`).all(off, firstDay * DAY - off, (today + 1) * DAY - off);
    const byDay = new Map(rows.map((r) => [r.d, r.c]));
    const daily = [];
    for (let d = firstDay; d <= today; d++) daily.push({ day: new Date(d * DAY).toISOString().slice(0, 10), count: byDay.get(d) || 0 });
    const total = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS size, COALESCE(SUM(stored), 0) AS stored FROM records').get();
    const fileSize = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
    return {
      total,
      disk: fileSize(file) + fileSize(`${file}-wal`) + fileSize(`${file}-shm`),
      daily,
      byType: db.prepare('SELECT type, COUNT(*) AS count, COALESCE(SUM(stored), 0) AS stored FROM records GROUP BY type ORDER BY count DESC').all(),
      byPerson: db.prepare(`SELECT p.name, COUNT(*) AS count FROM records r JOIN persons p ON p.id = r.person_id
        GROUP BY r.person_id ORDER BY count DESC`).all(),
      byPlatform: db.prepare('SELECT platform, COUNT(*) AS count FROM records GROUP BY platform ORDER BY count DESC').all(),
      byStore: db.prepare('SELECT platform, store, COUNT(*) AS count FROM records GROUP BY platform, store ORDER BY count DESC LIMIT 100').all(),
    };
  }

  // ---------- 设置和清理 ----------

  const getPlatforms = () => readJson('platforms', DEFAULT_PLATFORMS);
  const setPlatforms = (list) => setMeta.run('platforms', JSON.stringify(list));
  const getRetention = () => ({ ...DEFAULT_RETENTION, ...readJson('retention', {}) });
  function setRetention(input) {
    const out = {};
    for (const type of TYPES) {
      const v = input && input[type] != null ? Number(input[type]) : 0;
      if (!Number.isInteger(v) || v < 0 || v > 36500) throw new StoreError(`${type} 的保留天数要是 0 到 36500 的整数（0 = 不删）`);
      out[type] = v;
    }
    setMeta.run('retention', JSON.stringify(out));
    return out;
  }

  // 按类型删超过保留期的（看收到时间，不看客户端时间：电脑时钟不准时不会误删刚收到的）。
  // 一批一个事务，每批之后让出事件循环，接收、后台照常响应；一轮最多删 maxBatches 批或 maxMs 毫秒，剩下的下一轮（一小时后）接着删。
  // 删完把空出来的页分批还给磁盘（incremental_vacuum 每次最多 1000 页，中间也让出）。shouldStop：服务要停了就尽快收手
  async function cleanup({ batchSize = 500, maxBatches = 2000, maxMs = 60000, pause = pauseTurn, shouldStop = () => false } = {}) {
    const keep = getRetention();
    const removed = { run: 0, script: 0, requests: 0 };
    const started = Date.now();
    let batches = 0;
    const enough = () => shouldStop() || batches >= maxBatches || Date.now() - started > maxMs;
    for (const type of TYPES) {
      if (!keep[type]) continue;
      const cutoff = now() - keep[type] * DAY;
      while (!enough()) {
        const ns = st.expired.all(type, cutoff, batchSize).map((r) => r.n);
        if (!ns.length) break;
        const list = ns.map(() => '?').join(',');
        tx(() => {
          db.prepare(`DELETE FROM record_fts WHERE rowid IN (${list})`).run(...ns);
          db.prepare(`DELETE FROM bodies WHERE n IN (${list})`).run(...ns);
          db.prepare(`DELETE FROM records WHERE n IN (${list})`).run(...ns);
        });
        removed[type] += ns.length;
        batches++;
        await pause();
      }
    }
    // 不管这一轮删没删：上一轮没还完的空闲页接着还给磁盘（一次删了很多 GB 时要分好几轮）
    for (let i = 0; i < 200 && !shouldStop() && st.freePages.get().freelist_count > 0; i++) {
      db.exec('PRAGMA incremental_vacuum(1000)');
      await pause();
    }
    return removed;
  }

  // 在线备份：VACUUM INTO 出一个完整、一致的副本（WAL 里还没并回主文件的也在里面）
  function backup(to) {
    db.prepare('VACUUM INTO ?').run(to);
  }

  return {
    file, createPerson, createKey, revokeKey, keyByKid, touchKey, listPersons,
    hasRecord, insertRecords, listRecords, cursor, detail, body, options, stats,
    getPlatforms, setPlatforms, getRetention, setRetention, cleanup, backup,
    close: () => db.close(),
  };
}

module.exports = { openStore, StoreError, RevokedError, keywordClause, DAY };
