// 上报记录的检查和整理：桥接发来的一条记录（格式见 PROTOCOL.md 的「记录」）变成存库用的一行元数据 + 原样的 JSON + 搜索用的文字。
// 字段类型不对的这一条进 rejected，不影响同一批的其他条；「type 外的字段都可以缺」，缺的存空。
// 元数据列只是方便筛选的副本，太长的截短存；完整的记录原样（gzip 后）存在另一张表，详情、导出都从那里取。
'use strict';

const TYPES = ['run', 'script', 'requests'];
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TEXT = 1024 * 1024; // 一条记录进全文索引的文字最多这么多字节：再多索引就太大了，搜的一般也是前面的内容
const MAX_RECORD = 50 * 1024 * 1024; // 单条记录的 JSON 最大 50 MB（协议定的；再大扩展会把 data 换成 preview）
const MAX_DATE = 8.64e15; // JS Date 能表示的最大毫秒数
const YEAR = 365 * 86400000;

class Bad extends Error {}
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);

// 下面这几个：null 和缺了一样存空，类型不对就整条拒收
function str(v, name, max = 1000) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new Bad(`${name} 应该是文字`);
  return cut(v, max);
}
// 数字：类型不对拒收；是数字但不在合理范围（负数、超出安全整数）当成没填，不为一个怪值丢掉整条数据
function num(v, name) {
  if (v == null) return null;
  if (typeof v !== 'number') throw new Bad(`${name} 应该是数字`);
  const n = Math.round(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
// 客户端时间：要是合理的毫秒时间戳（大于 0、不晚于一年后、Date 表示得了）。
// 不合理的当成没填，排序、按日期筛就用收到时间：电脑时钟乱了的数据不会永远排在最前面，也不会让导出时格式化日期出错
function at(v, now) {
  const n = num(v, 'at');
  return n != null && n > 0 && n < now + YEAR && n <= MAX_DATE ? n : null;
}
function bool(v, name) {
  if (v == null) return null;
  if (typeof v !== 'boolean') throw new Bad(`${name} 应该是 true 或 false`);
  return v ? 1 : 0;
}
function obj(v, name) {
  if (v == null) return {};
  if (!isObj(v)) throw new Bad(`${name} 应该是对象`);
  return v;
}

// 返回 { id, error } 或 { id, meta, json }：meta 是元数据列，json 是原样的记录（存库、算大小用）
function normalize(rec, { now = Date.now(), maxRecord = MAX_RECORD } = {}) {
  const id = rec && typeof rec.id === 'string' ? rec.id : null;
  try {
    if (!isObj(rec)) throw new Bad('记录应该是对象');
    if (id == null) throw new Bad('缺 id（要是文字）');
    if (!ID_RE.test(id)) throw new Bad('id 格式不对（最多 128 个字母、数字、横线）');
    if (!TYPES.includes(rec.type)) throw new Bad('type 只能是 run、script、requests');
    const browser = obj(rec.browser, 'browser');
    const client = obj(rec.client, 'client');
    const script = obj(rec.script, 'script');
    const meta = {
      type: rec.type,
      source: str(rec.source, 'source', 32),
      at: at(rec.at, now),
      machine: str(rec.machine, 'machine', 256),
      browser_label: str(browser.label, 'browser.label', 256),
      browser_id: str(browser.instanceId, 'browser.instanceId', 256),
      ext_version: str(client.extension, 'client.extension', 64),
      bridge_version: str(client.bridge, 'client.bridge', 64),
      platform: str(rec.platform, 'platform', 64),
      store: str(rec.store, 'store', 256),
      script_id: str(script.id, 'script.id', 256),
      script_name: str(script.name, 'script.name', 512),
      url: str(rec.url, 'url', 4096),
      mode: str(rec.mode, 'mode', 16),
      api: str(rec.api, 'api', 256),
      ok: bool(rec.ok, 'ok'),
      error: str(rec.error, 'error', 4000),
      duration_ms: num(rec.durationMs, 'durationMs'),
      truncated: bool(rec.truncated, 'truncated') || 0,
    };
    let json;
    try { json = JSON.stringify(rec); } catch (e) { throw new Bad('数据嵌套太深，存不了'); }
    if (json.length > maxRecord || Buffer.byteLength(json) > maxRecord) {
      throw new Bad(`记录超过 ${Math.round(maxRecord / 1048576)} MB（太大的应该把 data 换成 preview 再发）`);
    }
    return { id, meta, json };
  } catch (e) {
    if (e instanceof Bad) return { id, error: e.message };
    throw e;
  }
}

// 全文索引用的文字：脚本名、错误、params、data 里的所有字符串值（和数字），一行一个，最多 MAX_TEXT 字节。
// 用自己的栈一层层往下找，不用递归：抓来的页面数据嵌套多深都有可能
function searchText(rec) {
  const parts = [];
  let bytes = 0;
  const full = () => bytes >= MAX_TEXT;
  const add = (s) => {
    if (!s || full()) return;
    let b = Buffer.byteLength(s);
    if (bytes + b > MAX_TEXT) {
      // 先按字数截（字数不多于字节数），再按字节截，截断处半个汉字去掉
      const left = MAX_TEXT - bytes;
      s = Buffer.from(s.slice(0, left), 'utf8').subarray(0, left).toString('utf8').replace(/�+$/, '');
      b = left;
    }
    parts.push(s);
    bytes += b + 1;
  };
  const walk = (root) => {
    const stack = [root];
    while (stack.length && !full()) {
      const v = stack.pop();
      if (typeof v === 'string') add(v);
      else if (typeof v === 'number' && Number.isFinite(v)) add(String(v)); // 商品 ID、订单号常是数字，也要搜得到
      else if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
      else if (v && typeof v === 'object') {
        const vals = Object.values(v);
        for (let i = vals.length - 1; i >= 0; i--) stack.push(vals[i]);
      }
    }
  };
  if (isObj(rec.script) && typeof rec.script.name === 'string') add(rec.script.name);
  if (typeof rec.error === 'string') add(rec.error);
  walk(rec.params);
  walk(rec.data);
  return parts.join('\n');
}

module.exports = { TYPES, normalize, searchText, MAX_TEXT, MAX_RECORD };
