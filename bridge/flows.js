// 流程：本机流程目录里的 Node 模块，挂成 MCP 工具。
// 录制只能照着录下来的步骤和接口重放；要先查一个接口、按结果算、判断要不要往下走的多步业务（比如上品），
// 写成流程：流程自己决定调哪个接口、怎么算、什么时候停，接口还是经扩展在用户已登录的浏览器里发（ctx.call）。
//
// 流程是用户自己装在这台电脑上的代码，可信度和装一个 MCP 服务一样：只从流程目录加载，
// 不从中心、共享、局域网、录制包里来；目录要是本人的、别人写不了。
//
// 一个流程：<流程目录>/<名字>/flow.mjs（或直接 <流程目录>/<名字>.mjs），默认导出
//   { name: '希音上品', description?, tools: [{ name, description, inputSchema?, annotations?, run(args, ctx) }] }
// ctx：
//   call(recording, api, args?, { timeout?, browser? })  调脚本库里某条脚本的接口，返回扩展的原始调用结果
//                                                       { ok, status, data, error, unknown, fromPage, ... }：data 是接口返回体，
//                                                       和 call_api 不同，套在字符串里的 JSON 不展开。所有流程的调用排队一个个发
//   list()                                              脚本库列表（和 list_recordings 的原始数据一样）
//   importPackage(pkg)                                  把录制包导入脚本库（流程自带的接口包，缺的时候装上）
//   log(text)                                           过程记录，随结果一起给 AI
//   signal                                              超时后 abort；之后再调 call / list / importPackage 都会报错，不再发请求
'use strict';
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// 不带连续下划线：录制拆出的工具都是「脚本__接口」，流程工具名这样就永远不会和它们撞
const NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const RUN_TIMEOUT_MS = 20 * 60000; // 一个流程工具最长跑多久（刊登要等平台审核结果，给足）
const IMPORT_TIMEOUT_MS = 10000; // 加载一个流程最多等多久：卡住的流程不能拖住整个工具列表
const MAX_LOG = 300;

function createFlows({ dir, reserved, extCall, log, runTimeoutMs = RUN_TIMEOUT_MS, importTimeoutMs = IMPORT_TIMEOUT_MS }) {
  let cache = { key: null, tools: new Map(), errors: [] };
  let queue = Promise.resolve();

  // 同一台电脑上别的账号能写进来的目录不加载：不然它放进去的代码会以本人身份跑
  function unsafe(p, st) {
    if (process.platform === 'win32') return '';
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return `${p} 不是当前用户的`;
    if (st.mode & 0o022) return `${p} 别的用户也能写（权限 ${(st.mode & 0o777).toString(8)}），改成 755 或更严`;
    return '';
  }
  // 流程目录里的代码和数据文件：最后改动时间（改了下次列工具就重新加载），以及有没有别人能改的
  function scan(p, depth, acc) {
    for (const name of fs.readdirSync(p)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const full = path.join(p, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) { if (depth > 0) { acc.bad = acc.bad || unsafe(full, st); scan(full, depth - 1, acc); } } else if (/\.(m?js|cjs|json)$/.test(name)) {
        acc.stamp = Math.max(acc.stamp, st.mtimeMs);
        acc.bad = acc.bad || unsafe(full, st);
      }
    }
    return acc;
  }
  function entries(errors) {
    let st;
    try { st = fs.statSync(dir); } catch (e) { return []; }
    if (!st.isDirectory()) { errors.push(`${dir} 不是文件夹`); return []; }
    const why = unsafe(dir, st);
    if (why) { errors.push(why); return []; }
    const out = [];
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const full = path.join(dir, name);
      try {
        const s = fs.statSync(full); // 跟着链接走：流程可以是链到开发目录的软链接
        if (s.isDirectory()) {
          const file = path.join(full, 'flow.mjs');
          if (!fs.existsSync(file)) continue;
          const acc = scan(full, 3, { stamp: 0, bad: unsafe(full, s) });
          if (acc.bad) { errors.push(acc.bad); continue; }
          out.push({ file, stamp: acc.stamp });
        } else if (name.endsWith('.mjs')) {
          const bad = unsafe(full, s);
          if (bad) { errors.push(bad); continue; }
          out.push({ file: full, stamp: s.mtimeMs });
        }
      } catch (e) { errors.push(`${full}：${e.message}`); }
    }
    return out;
  }
  const withTimeout = (p, ms, why) => {
    let timer;
    return Promise.race([p, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(why)), ms); })]).finally(() => clearTimeout(timer));
  };
  // 一个流程的工具要么全挂上，要么一个都不挂（只挂一半，可能有提交的工具却没有它要先做的检查）
  async function loadOne(e, tools) {
    // 带上改动时间：改过的流程重新加载（它引用的其他文件 Node 会沿用已加载的，MCP 进程重启后才换）
    const mod = await withTimeout(import(pathToFileURL(e.file).href + '?v=' + Math.floor(e.stamp)), importTimeoutMs, `加载超过 ${importTimeoutMs / 1000} 秒`);
    const flow = mod.default || mod;
    const title = String(flow.name || path.basename(path.dirname(e.file))).slice(0, 60);
    if (!Array.isArray(flow.tools) || !flow.tools.length) throw new Error('没有导出 tools');
    const mine = new Map();
    for (const t of flow.tools) {
      const name = String(t && t.name);
      if (!t || name.length < 3 || name.length > 64 || !NAME_RE.test(name) || typeof t.run !== 'function') throw new Error(`工具 ${name} 不对：名字要小写字母开头、只用小写字母数字和单个下划线，3–64 个字符，并且有 run`);
      if (reserved(name) || tools.has(name) || mine.has(name)) throw new Error(`工具名 ${name} 和已有的工具重名`);
      mine.set(name, {
        flow: title,
        run: t.run,
        def: {
          name,
          description: `【流程：${title}】${String(t.description || '')}`,
          inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
          ...(t.annotations && typeof t.annotations === 'object' ? { annotations: t.annotations } : {}),
        },
      });
    }
    for (const [k, v] of mine) tools.set(k, v);
  }
  // 出什么错都只影响流程：返回空的工具表并记下原因，脚本和接口工具照常
  async function load() {
    const errors = [];
    try {
      const list = entries(errors);
      const key = JSON.stringify(list.map((e) => [e.file, e.stamp]).concat(errors));
      if (key === cache.key) return cache;
      const tools = new Map();
      for (const e of list) {
        try { await loadOne(e, tools); } catch (err) { errors.push(`${e.file}：${err.message}`); }
      }
      for (const x of errors) if (!cache.errors.includes(x)) log('流程加载失败：' + x);
      cache = { key, tools, errors };
    } catch (err) {
      errors.push(`读流程目录出错：${err.message}`);
      if (!cache.errors.includes(errors[0])) log('流程加载失败：' + errors[0]);
      cache = { key: null, tools: new Map(), errors };
    }
    return cache;
  }
  // 所有流程的接口调用排队：同时发的话扩展可能另开一个没有登录会话的标签页
  function queued(fn) {
    const job = queue.then(fn);
    queue = job.catch(() => {});
    return job;
  }
  async function list() {
    return [...(await load()).tools.values()].map((x) => x.def);
  }
  // 不是流程工具返回 null
  async function call(name, args, opts) {
    const t = (await load()).tools.get(name);
    if (!t) return null;
    const lines = [];
    const browser = (opts && opts.browser) || '';
    // 超时后这次运行作废：流程代码可能还在跑，但它之后发的请求一律不发（免得超时后又提交一次）
    const ac = new AbortController();
    const endAt = Date.now() + runTimeoutMs;
    // 单次调用最多等到流程自己的截止时间：流程超时停了，已经派出去、还没发的请求也不能再发
    // （截止时刻也原样传过去：桥接可能先等扩展连上，等完再按时长算就推后了）
    const budget = (ms) => Math.max(1, Math.min(ms, endAt - Date.now()));
    const live = (fn) => () => { if (ac.signal.aborted) throw new Error('这次流程已超时停止，不再发请求'); return fn(); };
    const guard = (fn) => { if (ac.signal.aborted) return Promise.reject(new Error('这次流程已超时停止，不再发请求')); return queued(live(fn)); };
    const ctx = Object.freeze({
      call: (recording, api, a, o) => guard(() => extCall('call', { source: 'ai', recording, api, args: a || {}, deadline: endAt }, budget((o && o.timeout) || 90000), (o && o.browser) || browser)),
      list: () => guard(() => extCall('list', {}, 60000, browser)),
      importPackage: (pkg) => guard(() => extCall('importPackage', { pkg }, 60000, browser)),
      log: (s) => { if (lines.length < MAX_LOG) lines.push(String(s).slice(0, 1000)); },
      signal: ac.signal,
    });
    try {
      const result = await withTimeout(Promise.resolve().then(() => t.run(args && typeof args === 'object' ? args : {}, ctx)), runTimeoutMs,
        `流程跑了 ${Math.round(runTimeoutMs / 60000)} 分钟还没结束，已停止（之前发出的请求可能已经生效，先查状态再决定要不要重做）`);
      return { result, log: lines };
    } catch (e) {
      ac.abort();
      throw Object.assign(new Error(String((e && e.message) || e) + (lines.length ? '\n过程：\n' + lines.join('\n') : '')), { flowLog: lines });
    }
  }
  return { list, call, errors: async () => (await load()).errors, dir };
}

module.exports = { createFlows };
