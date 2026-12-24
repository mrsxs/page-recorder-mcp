// Service worker：录制状态与事件、脚本库、AI 解读接口、在浏览器中执行脚本、连接本地 AI 桥接服务。
/* global PR_EXPORTER, PR_PLATFORMS */
importScripts('lib/runtime.js', 'lib/exporter.js', 'lib/platforms.js');

const DEFAULT_SETTINGS = {
  maskPasswords: true,   // 密码输入不保存明文
  maskHeaders: true,     // 导出时隐藏 Authorization / Token / Cookie 等请求头
  ignoreTracking: true,  // 忽略统计、埋点、监控请求
  dataOnly: true,        // 只保留数据接口（忽略 js/css/图片/字体等）
  recordScroll: true,
  altExtract: true,      // Alt+点击 标记要提取的数据
  maxBodyKB: 512,        // 单个请求/响应体最多保存多少 KB
  sampleKB: 20,          // 导出脚本中每个接口的示例响应大小上限
  excludePattern: '',    // 额外排除的 URL 正则
  // AI 解读接口
  aiProvider: 'openai',  // openai = OpenAI 兼容接口（OpenAI / DeepSeek / 通义 / Kimi / OpenRouter / Ollama…）；anthropic = Claude
  aiBaseUrl: 'https://api.openai.com/v1',
  aiApiKey: '',
  aiModel: '',
  // 本地 AI 桥接服务（供 Claude Code / Accio 等 AI 工具调用）
  bridgeEnabled: true,
  bridgeUrl: 'ws://127.0.0.1:17321/ext',
  // 回放时用浏览器调试接口发真实的鼠标、键盘输入（回放期间页面上方会出现“正在调试此浏览器”的提示条）
  realInput: true,
  autoUpdate: true,      // 桥接发现新版时自动更新扩展目录并重新加载（录制、回放中不动）
  // 多个浏览器资料都装了扩展时，桥接用这个名字区分（AI 调用时可用 browser 参数指定）
  profileLabel: '',
  autoReceiveShared: false, // 别的环境共享的脚本自动收进来，不用在脚本库里点「接收」
};

const TRACKING = /google-analytics\.com|googletagmanager\.com|analytics\.google\.com|doubleclick\.net|googlesyndication|hm\.baidu\.com|cnzz\.com|umeng\.com|umengcloud|sentry\.io|ingest\.sentry|\/sentry\/api|hotjar\.|segment\.(io|com)|mixpanel\.com|amplitude\.com|clarity\.ms|facebook\.com\/tr|connect\.facebook\.net|bat\.bing\.com|newrelic\.com|nr-data\.net|datadoghq|browser-intake|growingio|sensorsdata|arms-retcode|mmstat\.com|zhugeio|fullstory\.com|intercom\.io|bytedance\.com\/.*\/(log|monitor)|mcs\.zijieapi|snssdk\.com\/.*log|log\.zhihu|\/collect\?v=|\/gen_204|\/log204|beacon/i;
const STATIC_CT = /^(image|font|audio|video)\/|text\/css|wasm/i;

// 令牌、回放编号、offsetId 都靠它生成：用密码学随机数，不能被页面预测
const uid = () => {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('') + Date.now().toString(36);
};
const BAD_KEY = (k) => k === '__proto__' || k === 'constructor' || k === 'prototype';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ======================= 存储 =======================
// 当前录制：state / events / apiOverrides / aiDocs；脚本库：libIndex + lib:<id>
let cache = null;
let loading = null;
function load() {
  if (cache) return Promise.resolve(cache);
  if (!loading) {
    loading = chrome.storage.local.get(['state', 'events', 'settings', 'apiOverrides', 'aiDocs', 'libIndex', 'aiStatus']).then((d) => {
      // 后台刚启动时不可能有进行中的 AI 任务，存着 running 说明上次被浏览器回收了
      const ai = d.aiStatus && d.aiStatus.running
        ? { ...d.aiStatus, running: false, error: 'AI 分析被中断了（浏览器回收了扩展后台），请重试', finishedAt: Date.now() }
        : d.aiStatus || null;
      cache = {
        state: d.state || { recording: false },
        events: d.events || [],
        settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) },
        apiOverrides: d.apiOverrides || {},
        aiDocs: d.aiDocs || {},
        libIndex: d.libIndex || [],
        aiStatus: ai,
      };
      return cache;
    });
  }
  return loading;
}
let saveTimer = null;
function persist(now) {
  clearTimeout(saveTimer);
  const run = () => chrome.storage.local.set({ state: cache.state, events: cache.events, settings: cache.settings, apiOverrides: cache.apiOverrides, aiDocs: cache.aiDocs });
  if (now) return run();
  saveTimer = setTimeout(run, 400);
  return Promise.resolve();
}

// 录制中输入过的密码（只在内存 / 会话存储里，停止录制就清掉）
let secretCache = null;
let secretLoad = null;
let secretGen = 0;
async function secretsOf() {
  if (secretCache) return secretCache;
  if (!secretLoad) {
    const gen = secretGen;
    secretLoad = chrome.storage.session.get('secrets').then((d) => {
      if (gen === secretGen && !secretCache) secretCache = d.secrets || [];
      return secretCache || [];
    }).catch(() => {
      if (gen === secretGen && !secretCache) secretCache = [];
      return secretCache || [];
    }).finally(() => { secretLoad = null; });
  }
  return secretLoad;
}
function clearSecrets() {
  secretGen++;
  secretCache = [];
  secretLoad = null;
  chrome.storage.session.remove('secrets').catch(() => {});
}
// 对同一 storage key 的读改写串行化，防止并发覆盖
const storageLocks = new Map();
function withLock(key, fn) {
  const prev = storageLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  // tail 只用来排队：吞掉 rejection（调用方从 next 拿到错误），免得出现未处理的 Promise 拒绝
  const tail = next.then(() => {}, () => {}).finally(() => { if (storageLocks.get(key) === tail) storageLocks.delete(key); });
  storageLocks.set(key, tail);
  return next;
}
function counts(c) {
  let steps = 0, requests = 0;
  // 语义步骤的成员（原始点击）不单独算一步
  const ids = new Set(c.events.map((e) => e.id));
  for (const e of c.events) {
    if (e.kind === 'request') requests++;
    else if (!(e.groupedIn && ids.has(e.groupedIn))) steps++;
  }
  return { steps, requests };
}
function lastStep(c) {
  for (let i = c.events.length - 1; i >= 0; i--) if (c.events[i].kind === 'step') return c.events[i];
  return null;
}
function addEvent(c, ev) { c.events.push(ev); groupMembers(c, ev); persist(); }
// 语义步骤（设置日期、选择选项、双击）的成员：原始点击保留但归到它下面，时间线和回放都由它负责
function groupMembers(c, ev) {
  if (!Array.isArray(ev.members)) return;
  const ids = new Set(ev.members);
  for (const e of c.events) {
    if (e === ev) continue;
    if (ids.has(e.id)) e.groupedIn = ev.id;
    else if (e.groupedIn === ev.id) delete e.groupedIn;
  }
}

// ======================= 脚本库 =======================
function defaultName(c) {
  if (c.state.name) return c.state.name;
  if (c.aiDocs && c.aiDocs.title) return c.aiDocs.title;
  let host = '';
  try { host = new URL(c.state.startUrl).host; } catch (e) { /* ignore */ }
  const d = new Date(c.state.startedAt || Date.now());
  return `${c.state.title || host || '录制'} ${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
async function syncLibrary(c) {
  if (!c.state.id) return;
  if (!c.events.length) {
    // 录制被删光了（停止录制或删除步骤时都会走到这里）：脚本库里这条也删掉，免得还能运行旧步骤
    if (c.libIndex.some((x) => x.id === c.state.id)) await deleteLibItem(c, c.state.id);
    return;
  }
  // 导入的录制包打开改过再存还是导入的（不能改个名就换成本机录的权限）。按脚本库里那条算；旧版本的索引没记这个，读一次原来那条；
  // 脚本库里已经没有了（编辑时被删掉）就看打开时记在编辑区的
  const prev = c.libIndex.find((x) => x.id === c.state.id);
  let imported = prev ? !!prev.imported : !!c.state.imported;
  if (prev && prev.imported === undefined) imported = !!((await chrome.storage.local.get('lib:' + prev.id))['lib:' + prev.id] || {}).imported;
  const item = {
    id: c.state.id,
    name: defaultName(c), // 未手动命名时：优先用 AI 建议的名称，否则用页面标题 + 时间
    description: c.state.description || (c.aiDocs && c.aiDocs.description) || '',
    imported,
    savedAt: Date.now(),
    state: { ...c.state, recording: false },
    events: c.events,
    apiOverrides: c.apiOverrides,
    aiDocs: c.aiDocs,
    settings: c.settings,
  };
  const entry = libEntryOf(item);
  c.libIndex = [entry, ...c.libIndex.filter((x) => x.id !== item.id)];
  await chrome.storage.local.set({ ['lib:' + item.id]: item, libIndex: c.libIndex, state: c.state });
  bridgeNotify('libraryChanged');
  await reportScriptSoon(item.id).catch((e) => console.warn('[上报] 记不下这条脚本：', e)); // 待报先落盘，后台被杀也能接着报
}
function libEntryOf(item) {
  const cnt = counts({ events: item.events });
  let params = {};
  let direct = false; // 有没有关联输入参数的接口（能不能直接请求）
  try {
    const A = PR_EXPORTER.analyze(item.events, item.settings, item.state, item.apiOverrides, item.aiDocs);
    params = A.params;
    direct = A.apis.some((a) => !a.ignore && /\{\{[^{}]+\}\}/.test(JSON.stringify(a.editParams || {})));
  } catch (e) { /* ignore */ }
  const docs = item.aiDocs;
  return { id: item.id, name: item.name, description: item.description, startUrl: item.state.startUrl, savedAt: item.savedAt, imported: !!item.imported, steps: cnt.steps, requests: cnt.requests, hasDocs: !!(docs && (docs.title || Object.values(docs.apis || {}).some((d) => d.fn || d.title || d.description))), params, direct };
}
async function deleteLibItem(c, id) {
  c.libIndex = c.libIndex.filter((x) => x.id !== id);
  await chrome.storage.local.remove('lib:' + id);
  await chrome.storage.local.set({ libIndex: c.libIndex });
  await noteLibDeleted(id);
  bridgeNotify('libraryChanged');
}
async function forgetLibDeleted(id) {
  await withLock('libDeleted', async () => {
    const all = (await chrome.storage.local.get('libDeleted')).libDeleted || {};
    if (!Object.hasOwn(all, id)) return;
    await chrome.storage.local.set({ libDeleted: Object.fromEntries(Object.entries(all).filter(([k]) => k !== id)) });
  });
}
// 删掉的脚本记下来：桥接没开时删的，下次连上也要从本机目录里删，不能被恢复回来
async function noteLibDeleted(id) {
  await withLock('libDeleted', async () => {
    const all = (await chrome.storage.local.get('libDeleted')).libDeleted || {};
    const next = Object.fromEntries(Object.entries({ ...all, [id]: Date.now() }).sort((a, b) => b[1] - a[1]).slice(0, 1000));
    await chrome.storage.local.set({ libDeleted: next });
  });
}
// 请求是哪个页面发的（直接请求时在这个页面里调，带它的 Cookie）、iframe 里的还有嵌着它的主页面（iframe 地址里的令牌由主页面现发，
// 直接请求时打开主页面再找这个 iframe）：只认浏览器给的 sender，页面自己报的 pageUrl、frameUrl、topUrl 可以随便填（比如填成别的站）
function senderUrls(ev, sender) {
  const out = Object.assign({}, ev);
  delete out.pageUrl;
  delete out.frameUrl;
  delete out.topUrl;
  if (typeof sender.url === 'string') out.pageUrl = sender.url;
  if (sender.frameId) { out.frameUrl = sender.url; out.topUrl = sender.tab && sender.tab.url; }
  return out;
}
// 按名字找：完全一样的优先；只是名字里包含的，只有一个、并且 partialOk 说可以时才用
// （接口：会改数据的要写完整名字，传 "order" 不能落到唯一的 cancelOrder 上）
function byName(list, ref, names, what, partialOk) {
  const exact = list.find((x) => names(x).some((n) => n === ref));
  if (exact) return exact;
  const part = list.filter((x) => typeof names(x)[0] === 'string' && names(x)[0].includes(ref)); // 只比完整名称，和导出脚本一致
  if (part.length > 1) throw new Error(`有 ${part.length} 个${what}的名字包含「${ref}」：${part.slice(0, 10).map((x) => names(x)[0]).join('、')}。请写完整的名字`);
  if (part.length && partialOk && !partialOk(part[0])) throw new Error(`名字包含「${ref}」的${what} ${names(part[0]).filter(Boolean).join(' / ')} 会改数据，要写完整的名字才调用`);
  return part[0] || null;
}
async function getLibItem(c, ref) {
  const r = ref == null ? '' : String(ref).trim();
  if (!r) throw new Error('缺少 recording 参数（脚本 id 或名称）');
  const e = c.libIndex.find((x) => x.id === r) || byName(c.libIndex, r, (x) => [x.name], '脚本');
  if (!e) throw new Error(`脚本库中没有「${ref}」。可用：${c.libIndex.map((x) => x.name).join('、') || '（空）'}`);
  const d = await chrome.storage.local.get('lib:' + e.id);
  const item = d['lib:' + e.id];
  if (!item) throw new Error('脚本数据丢失：' + e.name);
  return item;
}
function buildItem(item) {
  return PR_EXPORTER.build(item.events, item.settings || DEFAULT_SETTINGS, item.state, item.apiOverrides, item.aiDocs);
}

// ======================= 浏览器层面的兜底抓取 =======================
// 页面里的钩子只看得到页面自己发的 fetch / XHR（加上 JSONP、EventSource、sendBeacon）。Worker 里发的请求、表单提交、
// 点链接下载导出的文件、在钩子装上之前就把 fetch 拿走的代码，钩子都看不到。录制期间用 webRequest 看着录制标签页的全部请求：
// 钩子没抓到的补记一条（地址、方法、请求头、请求体、状态、返回头都有，只是没有返回内容）
const NET_TYPES = ['xmlhttprequest', 'main_frame', 'sub_frame', 'script', 'ping', 'object', 'other'];
const JSONP_KEY = /^(callback|cb|jsonp|jsoncallback|jsonpcallback|_callback|callbackname|jsonp_callback|_jsonp|_cb)$/i;
// 浏览器自己加的头不是页面代码设的，重发时不该带
const BROWSER_HDR = /^(user-agent|sec-.*|upgrade-insecure-requests|host|connection|content-length|x-client-data|origin|referer|if-none-match|if-modified-since|range|priority|dnt|cache-control|pragma|accept-encoding|accept-language|purpose|cookie)$/i;
const netSeen = new Map();     // requestId → 进行中的请求
let netDone = [];              // 已结束、等着和钩子抓到的对账
const pairedIds = new Set();   // 已经和浏览器层面的记录对上的钩子事件
let netTimer = null;
const netTabs = (c) => (c && c.state.recording ? [c.state.tabId, ...(c.state.childTabs || [])] : []);
const headerObj = (list) => {
  const o = {};
  for (const h of list || []) o[String(h.name).toLowerCase()] = h.value != null ? String(h.value) : '';
  return o;
};
const isDownload = (r) => {
  const h = r.responseHeaders || {};
  return /attachment/i.test(h['content-disposition'] || '') || /octet-stream|zip|excel|spreadsheet|officedocument|msword|\/csv|x-download|force-download/i.test(h['content-type'] || '');
};
function fileNameOf(h) {
  const cd = String((h || {})['content-disposition'] || '');
  const star = cd.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch (e) { return star[1].trim(); } }
  const m = cd.match(/filename\s*=\s*("([^"]*)"|[^;]+)/i);
  return m ? (m[2] !== undefined ? m[2] : m[1]).trim() : '';
}
function onNetStart(d) {
  const c = cache;
  if (!netTabs(c).includes(d.tabId)) return;
  // 重定向（POST /submit → 303 → GET /success）沿用同一个编号再来一次：记的是页面最初发的那个请求（方法、请求体），不覆盖
  const prev = netSeen.get(d.requestId);
  if (prev) { prev.redirectedTo = d.url; return; }
  if (d.type === 'script') {
    // 脚本里只有 JSONP（地址带回调参数）是数据接口
    try { if (![...new URL(d.url).searchParams].some(([k, v]) => JSONP_KEY.test(k) && /^[A-Za-z_$][\w$.]*$/.test(v))) return; } catch (e) { return; }
  }
  if (netSeen.size > 2000) netSeen.delete(netSeen.keys().next().value);
  netSeen.set(d.requestId, { url: d.url, method: d.method, type: d.type, ts: Math.round(d.timeStamp), tabId: d.tabId, frameId: d.frameId, pageUrl: d.documentUrl || d.initiator || '', body: d.requestBody || null });
}
function onNetHeaders(d) {
  const r = netSeen.get(d.requestId);
  if (r && !r.requestHeaders) r.requestHeaders = headerObj(d.requestHeaders); // 重定向之后那一跳的头不算
}
function onNetResponse(d) {
  const r = netSeen.get(d.requestId);
  if (!r) return;
  r.status = d.statusCode;
  r.statusText = String(d.statusLine || '').replace(/^\S+\s+\d+\s*/, '');
  r.responseHeaders = headerObj(d.responseHeaders);
}
function onNetEnd(d) {
  const r = netSeen.get(d.requestId);
  if (!r) return;
  netSeen.delete(d.requestId);
  r.endTs = Math.round(d.timeStamp);
  if (d.statusCode) r.status = d.statusCode;
  if (d.responseHeaders) r.responseHeaders = headerObj(d.responseHeaders);
  // 变成下载的跳转会以“中止”结束：返回头已经到了就不算失败
  if (d.error && !(r.status && isDownload(r))) r.error = d.error;
  const nav = r.type === 'main_frame' || r.type === 'sub_frame';
  // 页面跳转本身是操作步骤，不是接口；提交表单（非 GET）和下载文件才记
  if (nav && r.method === 'GET' && !isDownload(r)) return;
  // 跨域预检不是页面发的
  if (r.method === 'OPTIONS' && (r.requestHeaders || {})['access-control-request-method']) return;
  netDone.push(r);
  if (!netTimer) netTimer = setTimeout(() => { netTimer = null; netFlush(false); }, 1000);
}
function netBody(b, ct, max) {
  if (!b) return null;
  if (b.formData) {
    const pairs = [];
    for (const [k, vs] of Object.entries(b.formData)) for (const v of vs) pairs.push([k, String(v)]);
    // multipart 多半带文件，浏览器层面拿不到文件内容：标成不完整，不能照着重发
    if (/multipart/i.test(ct)) return { type: 'multipart', value: pairs, truncated: true };
    return { type: 'form', value: new URLSearchParams(pairs).toString() };
  }
  if (!Array.isArray(b.raw) || !b.raw.length) return null;
  if (b.raw.some((x) => !x.bytes)) return { type: 'blob', mime: ct };
  const size = b.raw.reduce((n, x) => n + x.bytes.byteLength, 0);
  if (ct && !/json|^text\/|[/+]xml\b|javascript|x-www-form-urlencoded|graphql|csv|yaml/i.test(ct)) return { type: 'binary', size };
  const buf = new Uint8Array(size);
  let at = 0;
  for (const x of b.raw) { buf.set(new Uint8Array(x.bytes), at); at += x.bytes.byteLength; }
  let text = '';
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { return { type: 'binary', size }; }
  if (text.length > max) return { type: 'text', value: text.slice(0, max), size: text.length, truncated: true };
  if (/json/i.test(ct) || /^\s*[[{]/.test(text)) { try { return { type: 'json', value: JSON.parse(text), size: text.length }; } catch (e) { /* 不是 JSON */ } }
  if (/x-www-form-urlencoded/i.test(ct)) return { type: 'form', value: text };
  return { type: 'text', value: text, size: text.length };
}
function netEvent(r, c) {
  const reqH = {};
  for (const [k, v] of Object.entries(r.requestHeaders || {})) {
    if (BROWSER_HDR.test(k) || (k === 'accept' && (/^\*\/\*$/.test(v) || /^text\/html/.test(v)))) continue;
    reqH[k] = v;
  }
  const ev = {
    kind: 'request', id: uid(), via: 'browser', resType: r.type, ts: r.ts, endTs: r.endTs, pageUrl: r.pageUrl, method: r.method, url: r.url,
    requestHeaders: reqH, requestBody: netBody(r.body, String((r.requestHeaders || {})['content-type'] || ''), (c.settings.maxBodyKB || 512) * 1024),
    status: r.status || 0, statusText: r.statusText || '', responseHeaders: r.responseHeaders || {}, responseBody: null, noBody: true,
  };
  if (r.error) ev.error = r.error;
  if (r.tabId !== c.state.tabId) { ev.otherTab = true; const k = recTabNo(c, r.tabId); if (k) ev.tab = k; }
  if (isDownload(r)) ev.download = fileNameOf(r.responseHeaders) || true;
  return ev;
}
// 对账：钩子抓到了同一条（方法、地址相同，时间相近）就以钩子的为准，没抓到的补记
let netFlushChain = Promise.resolve();
function netFlush(all, onlyTabId) {
  netFlushChain = netFlushChain.then(() => doNetFlush(all, onlyTabId), () => doNetFlush(all, onlyTabId));
  return netFlushChain;
}
async function doNetFlush(all, onlyTabId) {
  const c = await load();
  const now = Date.now();
  const wait = [];
  for (const r of netDone.splice(0)) {
    if (onlyTabId != null && r.tabId !== onlyTabId) { wait.push(r); continue; }
    if (!netTabs(c).includes(r.tabId)) continue;
    if (!all && onlyTabId == null && now - r.endTs < 2500) { wait.push(r); continue; }
    try {
      // 先按入库的方式脱敏再比：钩子那条存的是脱敏后的地址（sign=…已经换成标记），拿原始地址比永远对不上
      const ev = PR_EXPORTER.scrubRequest(netEvent(r, c), await secretsOf(), c.settings.maskPasswords !== false, c.settings.maskHeaders !== false);
      const twin = c.events.find((e) => e.kind === 'request' && e.via !== 'browser' && !pairedIds.has(e.id) && sameRequest(e, ev));
      if (twin) { pairedIds.add(twin.id); continue; }
      await ingestRequest(c, ev, true);
    } catch (e) { /* 一条坏数据不影响别的 */ }
  }
  netDone = wait.concat(netDone);
  if (netDone.length && !netTimer) netTimer = setTimeout(() => { netTimer = null; netFlush(false); }, 1000);
}
// 后台刚被唤醒、录制状态还没从存储里读出来时，网络事件先按顺序排着，读完再一起处理
// （不然开始事件等着读状态，同一条请求的请求头、返回、结束事件先到，找不到记录就丢了）
const netWaiting = [];
const netDefer = (fn) => (d) => {
  if (cache && !netWaiting.length) return fn(d);
  netWaiting.push([fn, d]);
  if (netWaiting.length === 1) load().then(() => { for (const [f, x] of netWaiting.splice(0)) { try { f(x); } catch (e) { /* ignore */ } } });
};
const netOnStart = netDefer(onNetStart);
const netOnHeaders = netDefer(onNetHeaders);
const netOnResponse = netDefer(onNetResponse);
const netOnEnd = netDefer(onNetEnd);
function netListen(on) {
  const wr = chrome.webRequest;
  if (!wr || !wr.onBeforeRequest) return; // 没有这个权限（旧的安装）：只靠页面钩子
  const f = { urls: ['http://*/*', 'https://*/*'], types: NET_TYPES };
  const has = wr.onBeforeRequest.hasListener(netOnStart);
  if (on && !has) {
    wr.onBeforeRequest.addListener(netOnStart, f, ['requestBody']);
    wr.onSendHeaders.addListener(netOnHeaders, f, ['requestHeaders']);
    wr.onHeadersReceived.addListener(netOnResponse, f, ['responseHeaders']);
    wr.onCompleted.addListener(netOnEnd, f, ['responseHeaders']);
    wr.onErrorOccurred.addListener(netOnEnd, f);
  } else if (!on && has) {
    wr.onBeforeRequest.removeListener(netOnStart);
    wr.onSendHeaders.removeListener(netOnHeaders);
    wr.onHeadersReceived.removeListener(netOnResponse);
    wr.onCompleted.removeListener(netOnEnd);
    wr.onErrorOccurred.removeListener(netOnEnd);
    clearTimeout(netTimer);
    netTimer = null;
    netSeen.clear();
    netDone = [];
    pairedIds.clear();
  }
}
// 后台被请求事件唤醒的那一刻就得同步挂上（不然唤醒它的那条收不到）；读完状态发现没在录制再摘掉，平时不占用
netListen(true);
load().then((c) => { if (!c.state.recording) netListen(false); });

// ======================= 录制控制 =======================
function keepRequest(r, s) {
  if (!r.url || !(/^https?:/i.test(r.url) || (r.via === 'websocket' && /^wss?:/i.test(r.url)))) return false;
  if (s.ignoreTracking && TRACKING.test(r.url)) return false;
  if (s.excludePattern) { try { if (new RegExp(s.excludePattern, 'i').test(r.url)) return false; } catch (e) { /* bad regex */ } }
  if (s.dataOnly && r.method === 'GET' && r.via !== 'jsonp') {
    const h = r.responseHeaders || {};
    const ct = h['content-type'] || '';
    // 静态资源：图片、字体、音视频、样式、wasm，和地址本身就是静态文件的。返回类型是 javascript 的可能是 JSONP、
    // 是 octet-stream 的多半是导出的文件：地址不像静态文件就留下；明确是下载（attachment）的都留下
    if (!/attachment/i.test(h['content-disposition'] || '') && (STATIC_CT.test(ct) || /\.(js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map|wasm)(\?|$)/i.test(r.url))) return false;
  }
  return true;
}
// 一条请求进当前录制：过滤 → 脱敏 → 入库。页面钩子后到的完整记录顶掉浏览器层面先补的那条（见“浏览器层面的兜底抓取”）
const sameRequest = (a, b) => a.method === b.method && String(a.url).split('#')[0] === String(b.url).split('#')[0] && Math.abs(a.ts - b.ts) < 5000;
// scrubbed：后台自己已经脱敏过的（浏览器层面补记的）。只认这个参数，不看事件对象上的字段（事件对象来自页面，可以伪造）
// 录制中最近几个返回里的字符串值（脱敏前的原值，只在后台内存里、录制结束就清掉）：
// 之后的请求里像令牌、票据的值在这里出现过，就记下它的“发放接口”（见 PR_EXPORTER.findSources）
const recentResponses = [];
function rememberResponse(ev) {
  const values = PR_EXPORTER.responseValues(ev.responseBody);
  if (!values.size) return;
  recentResponses.push({ id: ev.id, endTs: Number(ev.endTs) || Number(ev.ts) || 0, values, method: ev.method, url: ev.url, pageUrl: ev.pageUrl, frameUrl: ev.frameUrl });
  while (recentResponses.length > 40) recentResponses.shift();
}
async function ingestRequest(c, ev, scrubbed) {
  if (!keepRequest(ev, c.settings)) return false;
  if (!scrubbed) {
    // 发放接口按脱敏前的原值对（入库后令牌都打了码就对不上了）；页面传来的同名字段不认
    ev = Object.assign({}, ev);
    delete ev.sources;
    delete ev.generated; // 页面现算字段的标记只在打码时记
    const sources = PR_EXPORTER.findSources(ev, recentResponses);
    if (c.state.recording) rememberResponse(ev);
    // 追到发放接口的值是令牌一类（名字看不出来的也是）：入库前按位置打码，直接请求时先调发放接口拿新的
    if (Object.keys(sources).length) ev = Object.assign(PR_EXPORTER.maskSourced(ev, sources), { sources });
  }
  // 请求入库前脱敏：录到的密码按值换成占位符，名字像令牌、签名的字段换成标记（明文不进本地存储、导出和 AI 提示词）
  // 鉴权、令牌、签名一类的请求头入库时就换成 ***（设置里关掉“隐藏请求头”的除外）
  if (!scrubbed) ev = PR_EXPORTER.scrubRequest(ev, await secretsOf(), c.settings.maskPasswords !== false, c.settings.maskHeaders !== false);
  if (ev.via !== 'browser') {
    const i = c.events.findIndex((e) => e.kind === 'request' && e.via === 'browser' && sameRequest(e, ev));
    // 这条钩子记录已经和那条浏览器层面的对上了：之后同地址的另一条请求不能再和它配对
    if (i >= 0) { c.events.splice(i, 1); pairedIds.add(ev.id); }
  }
  addEvent(c, ev);
  return true;
}
function setBadge(on) {
  chrome.action.setBadgeText({ text: on ? 'REC' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#e5484d' });
}
// 几个浏览器都装了扩展时，鼠标停在扩展图标上就能看出是哪个
function setActionTitle(c) {
  const label = String(c.settings.profileLabel || '').trim().slice(0, 40);
  chrome.action.setTitle({ title: label ? `Page Recorder · ${label}` : 'Page Recorder' }).catch(() => {});
}
async function notifyTab(tabId, c, injectIfMissing) {
  const { maxBodyKB, maskPasswords, altExtract, recordScroll } = c.settings;
  const msg = { type: 'state', recording: !!(c.state.recording && (c.state.tabId === tabId || recTabNo(c, tabId))), settings: { maxBodyKB, maskPasswords, altExtract, recordScroll }, counts: counts(c) };
  try {
    await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
    chrome.tabs.sendMessage(tabId, msg).catch(() => {}); // 页面里的 iframe 也要知道录制状态
  } catch (e) {
    if (!injectIfMissing || !msg.recording) return;
    // 扩展安装前就打开的页面没有 content script，手动注入（之前的请求无法抓到）
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['inject/hook.js'], world: 'MAIN' }).catch(() => {});
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/recorder.js'] }).catch(() => {});
  }
}
let recGen = 0;
let stopInFlight = null;
let recKeep = null;
function setRecKeep(on) {
  if (on && !recKeep) recKeep = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  else if (!on && recKeep) { clearInterval(recKeep); recKeep = null; }
}
// 起始地址带会过期的参数（令牌、签名、时间戳）时，记下它是从哪个页面打开的（打开它的标签页、上一页）：
// 弹窗里提醒回到那个页面再点进来录，点进来的那一步录进去，以后回放每次都由站点发新参数。来源页只存去掉这类参数的地址
async function entryOf(tab) {
  const removed = PR_EXPORTER.stripDynamic(tab.url || '').removed;
  if (!removed.length) return undefined;
  // 先看上一页（同一标签页里点进来的就是它）；没有再看打开这个标签页的那个标签页，它现在还在同一站点才算
  let from = '';
  const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => document.referrer }).catch(() => []);
  if (r && typeof r.result === 'string' && /^https?:/i.test(r.result)) from = r.result;
  if (!from && tab.openerTabId != null) {
    const o = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    if (o && /^https?:/i.test(o.url || '') && siteOf(o.url) === siteOf(tab.url)) from = o.url;
  }
  if (from && PR_EXPORTER.pageKey(from) === PR_EXPORTER.pageKey(tab.url)) from = '';
  return { removed: [...new Set(removed)].slice(0, 10), from: from ? PR_EXPORTER.stripDynamic(from).url : undefined };
}
async function start(c, tabId, fresh) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^(https?|file):/i.test(tab.url || '')) throw new Error('当前页面不支持录制（仅支持 http/https/file 页面）');
  recGen++;
  const prevTab = c.state.recording ? c.state.tabId : null;
  if (fresh || !c.events.length) {
    clearSecrets();
    recentResponses.length = 0;
    c.events = [];
    c.apiOverrides = {};
    c.aiDocs = {};
    c.state = { recording: true, tabId, id: uid(), name: '', startedAt: Date.now(), startUrl: tab.url, title: tab.title, entry: await entryOf(tab) };
  } else {
    c.state = { ...c.state, recording: true, tabId, childTabs: (c.state.childTabs || []).filter((id) => id !== tabId) };
  }
  netListen(true);
  setRecKeep(true);
  const last = lastStep(c);
  if (!(last && last.type === 'navigate' && last.url === tab.url)) {
    addEvent(c, { kind: 'step', type: 'navigate', id: uid(), ts: Date.now(), url: tab.url, title: tab.title });
  }
  await persist(true);
  setBadge(true);
  if (prevTab && prevTab !== tabId) notifyTab(prevTab, c, false);
  await notifyTab(tabId, c, true);
}
async function stop(c) {
  const gen = recGen;
  if (stopInFlight?.gen === gen) return stopInFlight.promise;
  const promise = (async () => {
    // 页面里还没提交的输入（键入后不到 1.5 秒就在弹窗里点了「停止」）：趁还算在录制中先让它交上来。
    // 只等顶层或最先回话的那个框架，其余框架靠下面那 350 毫秒；页面里是旧版脚本（不认这条消息）就不等
    // 新开的标签页里也在录：一起让它们交上来，共用这 800 毫秒
    const flushTabs = [c.state.tabId, ...(c.state.childTabs || [])].filter((id) => id != null);
    if (flushTabs.length) await Promise.race([Promise.all(flushTabs.map((id) => chrome.tabs.sendMessage(id, { type: 'flush' }).catch(() => null))), sleep(800)]);
    if (gen !== recGen) return;
    // 刚结束的请求：页面钩子的那条可能还在路上，等一下再对账，免得补记成没有返回内容的
    await sleep(350);
    if (gen !== recGen) return;
    await netFlush(true);
    if (gen !== recGen) return;
    netListen(false);
    setRecKeep(false);
    clearSecrets();
    recentResponses.length = 0;
    const tabId = c.state.tabId;
    const kidTabs = c.state.childTabs || [];
    for (const id of kidTabs) chrome.tabs.sendMessage(id, { type: 'capture', on: false }).catch(() => {});
    // 新标签页的编号表里是浏览器的标签页 id，不留进脚本；只记用到第几个了，继续录制时接着往后排
    const tabSeq = (c.state.tabSeq || 0) + Object.keys(c.state.tabNos || {}).length;
    c.state = { ...c.state, recording: false, stoppedAt: Date.now(), childTabs: [], tabNos: undefined, tabSeq: tabSeq || undefined };
    await persist(true);
    if (gen !== recGen) return;
    setBadge(false);
    if (tabId != null) notifyTab(tabId, c, false);
    for (const id of kidTabs) notifyTab(id, c, false); // 新开的标签页里也在录：一起停
    await syncLibrary(c); // 停止后自动存入脚本库
    // 等原始请求写进上报队列再返回：停止后扩展更新、浏览器关掉也不丢（快照：停止后马上清空、重新录制也不影响）
    await reportRequests({ state: { ...c.state }, events: c.events.slice(), aiDocs: c.aiDocs }).catch((e) => console.warn('[上报] 记不下这次录制的请求：', e));
  })().finally(() => { if (stopInFlight?.gen === gen) stopInFlight = null; });
  stopInFlight = { gen, promise };
  return promise;
}

// ======================= AI 解读接口 =======================
// MV3 的 service worker 在 fetch 响应超过 30 秒没到时会被 Chrome 终止，而 AI 分析经常要更久：
// 所以用流式返回（响应头几秒内就到），分析期间定时调用扩展 API 重置空闲计时，
// 并且分析作为后台任务运行，状态存在 aiStatus 里，关掉弹窗也能继续，重新打开能看到结果或错误。
function parseJsonLoose(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (e) { /* fallthrough */ }
  const i = t.indexOf('{');
  const j = t.lastIndexOf('}');
  if (i >= 0 && j > i) return JSON.parse(t.slice(i, j + 1));
  throw new Error('AI 返回的不是 JSON');
}
function aiEndpoint(s) {
  const anthropic = s.aiProvider === 'anthropic';
  let base = String(s.aiBaseUrl || '').trim().replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '');
  if (!base || (anthropic && base === 'https://api.openai.com/v1')) base = anthropic ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1';
  return base + (anthropic ? '/messages' : '/chat/completions');
}
function errText(e) {
  if (typeof e === 'string') return e;
  return (e && (e.message || e.msg)) || JSON.stringify(e);
}
async function httpError(res) {
  const raw = await res.text().catch(() => '');
  let msg = '';
  try { const j = JSON.parse(raw); msg = errText(j.error || j); } catch (e) { msg = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }
  return new Error(`HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}：${(msg || '无返回内容').slice(0, 300)}`);
}
async function readSSE(res, onData) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const flush = (all) => {
    let i;
    while ((i = buf.indexOf('\n')) >= 0 || (all && buf)) {
      const line = (i >= 0 ? buf.slice(0, i) : buf).trim();
      buf = i >= 0 ? buf.slice(i + 1) : '';
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      let j;
      try { j = JSON.parse(d); } catch (e) { continue; }
      onData(j);
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      flush(false);
    }
    flush(true);
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  }
}
async function callLLM(s, prompt, onProgress, signal) {
  const anthropic = s.aiProvider === 'anthropic';
  if (!s.aiApiKey && anthropic) throw new Error('请先在「设置」中填写 AI 的 API Key');
  if (!s.aiModel) throw new Error('请先在「设置」中填写 AI 模型名称');
  const system = '你是资深前端与接口分析专家，擅长从抓包数据中理解接口的业务含义。只输出 JSON。';
  const url = aiEndpoint(s);
  const headers = { 'content-type': 'application/json' };
  let body;
  if (anthropic) {
    Object.assign(headers, { 'x-api-key': s.aiApiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' });
    if (!/\/\/api\.anthropic\.com\//.test(url)) headers.authorization = 'Bearer ' + s.aiApiKey; // 中转服务多数认 Bearer
    body = { model: s.aiModel, max_tokens: 8000, system, messages: [{ role: 'user', content: prompt }] };
  } else {
    if (s.aiApiKey) headers.authorization = 'Bearer ' + s.aiApiKey;
    // 不传 temperature：gpt-5 / o 系列等推理模型会直接拒绝这个参数
    body = { model: s.aiModel, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] };
  }
  const post = async (stream) => {
    try {
      return await fetch(url, { method: 'POST', headers, body: JSON.stringify(Object.assign({}, body, stream ? { stream: true } : {})), signal });
    } catch (e) {
      if (signal && signal.aborted) throw new Error('AI 超过 5 分钟没有完成，已取消。接口太多时可以先删掉无关的步骤和请求再试');
      throw new Error(`连不上 ${url}（${e.message}）。请检查 Base URL、网络或代理`);
    }
  };
  let res = await post(true);
  if (!res.ok) {
    const err = await httpError(res);
    if (res.status !== 400 || !/stream/i.test(err.message)) throw err;
    res = await post(false); // 少数服务不支持流式
    if (!res.ok) throw await httpError(res);
  }
  let text = '';
  let stop = '';
  if (/event-stream/i.test(res.headers.get('content-type') || '')) {
    await readSSE(res, (j) => {
      if (j.error || j.type === 'error') throw new Error('AI 返回错误：' + errText(j.error || j));
      if (anthropic) {
        if (j.type === 'content_block_delta' && j.delta && j.delta.type === 'text_delta') text += j.delta.text;
        if (j.type === 'message_delta' && j.delta && j.delta.stop_reason) stop = j.delta.stop_reason;
      } else {
        const ch = j.choices && j.choices[0];
        if (ch && ch.delta && typeof ch.delta.content === 'string') text += ch.delta.content;
        if (ch && ch.finish_reason) stop = ch.finish_reason;
      }
      if (onProgress) onProgress(text.length);
    });
  } else {
    const raw = await res.text();
    let j;
    try { j = JSON.parse(raw); } catch (e) { throw new Error('AI 服务返回的不是 JSON（Base URL 可能填错了）：' + raw.replace(/\s+/g, ' ').slice(0, 200)); }
    if (j.error) throw new Error('AI 返回错误：' + errText(j.error));
    if (anthropic) {
      text = (j.content || []).map((x) => x.text || '').join('');
      stop = j.stop_reason || '';
    } else {
      const ch = (j.choices && j.choices[0]) || {};
      const content = ch.message && ch.message.content;
      text = Array.isArray(content) ? content.map((x) => x.text || '').join('') : content || '';
      stop = ch.finish_reason || '';
    }
  }
  if (!text.trim()) throw new Error(`AI 没有返回内容${stop ? '（结束原因：' + stop + '）' : ''}，请检查模型名称或换个模型`);
  return { text, stop };
}

let aiRunning = false;
async function setAiStatus(c, st) {
  c.aiStatus = st;
  await chrome.storage.local.set({ aiStatus: st });
}
async function startAiJob(c) {
  if (aiRunning) return;
  const startedAt = Date.now();
  const recId = c.state.id;
  const s = c.settings;
  let prompt;
  try {
    if (!s.aiModel) throw new Error('请先在「设置」中填写 AI 模型名称');
    if (!s.aiApiKey && s.aiProvider === 'anthropic') throw new Error('请先在「设置」中填写 AI 的 API Key');
    const out = PR_EXPORTER.build(c.events, s, c.state, c.apiOverrides, c.aiDocs);
    if (!out.analysis.apis.length) throw new Error('还没有抓到接口');
    prompt = out.prompt;
  } catch (e) {
    await setAiStatus(c, { error: e.message, startedAt, finishedAt: Date.now(), recId });
    return;
  }
  aiRunning = true;
  await setAiStatus(c, { running: true, startedAt, chars: 0, recId, model: s.aiModel });
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 300000);
  try {
    const { text, stop } = await callLLM(s, prompt, (n) => { c.aiStatus.chars = n; }, ctl.signal);
    let docs;
    try { docs = parseJsonLoose(text); } catch (e) {
      throw new Error(stop === 'length' || stop === 'max_tokens'
        ? 'AI 输出太长被截断了。可以先删掉无关的步骤和请求，或换一个输出上限更大的模型'
        : 'AI 返回的不是有效 JSON，开头是：' + text.replace(/\s+/g, ' ').slice(0, 150));
    }
    await saveDocsTo(c, recId || 'current', docs);
    await setAiStatus(c, { ok: true, startedAt, finishedAt: Date.now(), recId, apis: Object.keys(docs.apis || {}).length });
  } catch (e) {
    await setAiStatus(c, { error: String((e && e.message) || e), startedAt, finishedAt: Date.now(), recId, model: s.aiModel });
  } finally {
    clearInterval(keepAlive);
    clearTimeout(timer);
    aiRunning = false;
  }
}
function mergeDocs(old, docs) {
  const out = Object.assign({}, old || {});
  if (docs.title) out.title = docs.title;
  if (docs.slug) out.slug = docs.slug;
  if (docs.description) out.description = docs.description;
  out.apis = Object.assign({}, (old && old.apis) || {});
  for (const [k, v] of Object.entries(docs.apis || {})) out.apis[k] = Object.assign({}, out.apis[k] || {}, v);
  return out;
}
async function saveDocsTo(c, ref, docs) {
  if (!ref || ref === c.state.id || ref === 'current') {
    c.aiDocs = mergeDocs(c.aiDocs, docs);
    await persist(true);
    if (!c.state.recording) await syncLibrary(c);
    return { ok: true, id: c.state.id };
  }
  const found = await getLibItem(c, ref);
  if (found.id === c.state.id) return saveDocsTo(c, 'current', docs);
  const res = await withLock('lib:' + found.id, async () => {
    const item = await getLibItem(c, found.id); // 排队期间可能被共享来的更新换过：重新读
    item.aiDocs = mergeDocs(item.aiDocs, docs);
    if (!item.state.name && item.aiDocs.title) item.name = item.aiDocs.title;
    item.savedAt = Date.now();
    c.libIndex = c.libIndex.map((x) => (x.id === item.id ? { ...x, name: item.name, savedAt: item.savedAt, hasDocs: true, description: item.description || item.aiDocs.description || '' } : x));
    await chrome.storage.local.set({ ['lib:' + item.id]: item, libIndex: c.libIndex });
    bridgeNotify('libraryChanged');
    return { ok: true, id: item.id };
  });
  // 改了说明也是新的一版：和存进脚本库一样报给中心（上报开着才报），团队里收过的看到「有更新」
  await reportScriptSoon(found.id).catch((e) => console.warn('[上报] 记不下这条脚本：', e));
  return res;
}

// 给脚本的几步设「找元素最多等多久」（AI 用 set_step_wait 设）：页面要等很久才出现的按钮（生成图片、导出完成）
// 不再按默认 10 秒判失败。步骤号和 get_recording 一样从 1 开始；秒数 0 是恢复默认。先全部核对，有一项不对就都不改
function applyStepWaits(events, settings, state, apiOverrides, aiDocs, waits) {
  const max = PR_EXPORTER.MAX_STEP_WAIT / 1000;
  const list = Array.isArray(waits) ? waits : [];
  if (!list.length) throw new Error('waits 至少给一项，如 [{"step": 9, "seconds": 180}]');
  const steps = PR_EXPORTER.build(events, settings || DEFAULT_SETTINGS, state, apiOverrides, aiDocs).analysis.steps;
  const byId = new Map(events.filter((e) => e.kind === 'step').map((e) => [e.id, e]));
  const want = list.map((w) => {
    const step = Number(w && w.step);
    const seconds = Number(w && w.seconds);
    if (!Number.isInteger(step) || step < 1) throw new Error(`步骤号要是从 1 开始的整数，收到 ${JSON.stringify(w && w.step)}`);
    if (step > steps.length) throw new Error(`没有第 ${step} 步：这条脚本共 ${steps.length} 步（步骤号见 get_recording）`);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > max) throw new Error(`第 ${step} 步：秒数要在 0 到 ${max} 之间（0 是恢复默认的 10 秒）`);
    const ev = byId.get(steps[step - 1].id);
    if (!ev) throw new Error(`第 ${step} 步找不到原始记录，设不了`);
    return { step, ev, ms: Math.round(seconds * 1000), desc: PR_EXPORTER.stepDesc(steps[step - 1]) };
  });
  for (const w of want) { if (w.ms) w.ev.maxWait = w.ms; else delete w.ev.maxWait; }
  return want.map((w) => ({ step: w.step, desc: w.desc, seconds: w.ms ? w.ms / 1000 : null }));
}
async function setStepWaits(c, ref, waits) {
  const found = await getLibItem(c, ref);
  if (found.id === c.state.id) {
    // 正在编辑区打开着：改编辑区的，再照常同步进脚本库（不然下次同步会把改动盖掉）
    if (c.state.recording) throw new Error('这条脚本正在录制，停止录制后再设等待时间');
    const steps = applyStepWaits(c.events, c.settings, c.state, c.apiOverrides, c.aiDocs, waits);
    await persist(true);
    await syncLibrary(c);
    await reportScriptSoon(found.id).catch((e) => console.warn('[上报] 记不下这条脚本：', e));
    return { ok: true, id: found.id, steps };
  }
  const res = await withLock('lib:' + found.id, async () => {
    const item = await getLibItem(c, found.id); // 排队期间可能被共享来的更新换过：重新读
    const steps = applyStepWaits(item.events || [], item.settings, item.state, item.apiOverrides, item.aiDocs, waits);
    item.savedAt = Date.now();
    c.libIndex = c.libIndex.map((x) => (x.id === item.id ? { ...x, savedAt: item.savedAt } : x));
    await chrome.storage.local.set({ ['lib:' + item.id]: item, libIndex: c.libIndex });
    bridgeNotify('libraryChanged');
    return { ok: true, id: item.id, steps };
  });
  await reportScriptSoon(found.id).catch((e) => console.warn('[上报] 记不下这条脚本：', e));
  return res;
}
// 回放总时长：调用方给了就按给的；没给（或说明可以放宽）时默认 3 分钟，再加上各步设的等待，最多 30 分钟
const MAX_RUN_MS = 1800000;
function runTimeout(b, opts) {
  const given = Number(opts && opts.timeout) || 0;
  if (given && !(opts && opts.timeoutAuto)) return given;
  // 每个设了等待的步骤：设的时间（整步共用一个截止时间）+ 10 秒余量（等按钮能点至少 5 秒、点之前的定位）
  const extra = ((b && b.recording && b.recording.steps) || []).reduce((n, s) => n + (PR_EXPORTER.stepWait(s) ? PR_EXPORTER.stepWait(s) + 10000 : 0), 0);
  return Math.min(MAX_RUN_MS, Math.max(given || 180000, 180000 + extra));
}

// ======================= 在浏览器中执行 =======================
async function waitTabComplete(tabId, timeout) {
  const end = Date.now() + (timeout || 30000);
  let reloaded = false;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'complete') return t;
    // 被浏览器丢弃（内存节省）的标签页一直是 unloaded，不会自己加载：重新加载一次，不干等
    if ((t.discarded || t.status === 'unloaded') && !reloaded) { reloaded = true; await chrome.tabs.reload(tabId).catch(() => {}); }
    await sleep(200);
  }
  return chrome.tabs.get(tabId);
}
// 返回注入的文档 id（Chrome 106+），之后用它判断框架里是不是还是同一个页面
async function injectRuntime(tabId, frameId, world = 'ISOLATED') {
  const r = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId || 0] }, files: ['lib/runtime.js'], world });
  return (r && r[0] && r[0].documentId) || null;
}
// 回放在扩展的 ISOLATED world 执行，页面主环境仅装网络观测和改写。
// seg = { from, to }：只执行这一段步骤（同一个框架里的连续步骤）；resume：扩展收到的最新断点
async function pageReplay(rec, params, apiParams, config, from, opened, seg, resume, skip, token, probeId) {
  window.__PR_ALIVE__ = probeId;
  const send = (msg) => chrome.runtime.sendMessage({ ...msg, token });
  const hooks = {
    progress: (data) => send({ type: 'replayProgress', data }).catch(() => {}),
    network: () => send({ type: 'replayNetwork' }).then((r) => r?.entries || [], () => []),
  };
  if (window.__pageRecorderInput) hooks.input = (req) => window.__pageRecorderInput(token, req);
  const runtime = await window.__pageRecorderRuntime(rec, params, apiParams, {
    ...config, autoRun: false, expose: false, netLog: false, rewriteRequests: false,
  }, hooks);
  window.__pageRecorderCancel = runtime.cancel;
  try {
    return await runtime.replay(Object.assign({ segment: seg, skip }, from === null ? { resume: resume || undefined } : { from, opened }));
  } finally {
    if (window.__pageRecorderCancel === runtime.cancel) delete window.__pageRecorderCancel;
  }
}
// 回放中页面回传的断点：回放段 → 最新的断点（时间戳最大的）
const replayProgress = new Map();
const replayContexts = new Map();
// 页面在 executeScript 等待期间整页跳转时，Chrome 不会让这个 Promise 返回（会一直挂起），
// 所以每秒探测一次：框架里的文档换了（或者框架已经没了），就说明已经跳转，交给下一轮从断点继续
async function execReplay(tabId, frameId, docId, runId, args, deadline) {
  const token = runId + '|' + uid();
  const probeId = uid();
  const fid = frameId || 0;
  const target = docId ? { tabId, documentIds: [docId] } : { tabId, frameIds: [fid] };
  const probeTarget = { tabId, frameIds: [fid] };
  const rs = realTabs.get(tabId);
  if (rs) Object.assign(rs, { token, frameId: fid, docId });
  replayContexts.set(token, { tabId, frameId: fid, docId, target, runId });
  let settled = null;
  try {
    const [rec, params, apiParams] = args;
    // 两个 world 之间转交组件适配用的事件名（见 runtime.js 的 pageOp），每次回放随机生成
    const config = { ...args[3], pageBridge: 'pr:' + uid() };
    await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['lib/runtime.js'] });
    const rewriteParams = Object.fromEntries(tplNames(apiParams).filter((key) => Object.hasOwn(params, key)).map((key) => [key, params[key]]));
    const pageRec = { ...rec, steps: config.realInput ? [] : rec.steps.map((step) => ({
      dialogs: step.dialogs, members: step.members?.map((member) => ({ dialogs: member.dialogs })),
    })) };
    await chrome.scripting.executeScript({
      target, world: 'MAIN', func: (rec, params, apiParams, config) => {
        const net = window.__PR_NET__;
        if (net) net.log.length = 0;
        return window.__pageRecorderRuntime(rec, params, apiParams, {
          ...config, autoRun: false, expose: false, realInput: false, networkOnly: true, pageDialogs: !config.realInput,
        }).then((runtime) => { window.__pageRecorderFinishNetwork = runtime.finish; });
      }, args: [pageRec, rewriteParams, apiParams, config],
    });
    const isolateConfig = { ...config, realInput: !!config.realInput && fid === 0 };
    chrome.scripting.executeScript({ target, world: 'ISOLATED', func: pageReplay, args: [rec, params, apiParams, isolateConfig, ...args.slice(4), token, probeId] })
      .then((r) => { settled = { result: r && r[0] && r[0].result }; }, (e) => { settled = { error: e }; });
    let failures = 0;
    while (!settled && Date.now() < deadline) {
      await sleep(1000);
      if (settled) break;
      const alive = await Promise.race([
        chrome.scripting.executeScript({ target: probeTarget, world: 'ISOLATED', func: (p) => window.__PR_ALIVE__ === p, args: [probeId] })
          .then((r) => (docId && r && r[0] && r[0].documentId ? r[0].documentId === docId : r && r[0] && r[0].result), () => 'error'),
        sleep(3000).then(() => null),
      ]);
      failures = alive === 'error' ? failures + 1 : 0;
      if ((alive === false || failures >= 2) && !settled) return { navigated: true };
    }
    if (!settled) {
      // 超时：让页面里的回放停下，避免用户重试时出现两份操作
      await chrome.scripting.executeScript({ target: probeTarget, world: 'ISOLATED', func: () => { window.__pageRecorderCancel?.(); } }).catch(() => {});
      await sleep(1000); // 给页面里正在等待/输入的步骤一点时间停下来
      throw new Error('超时');
    }
    if (settled.error) throw settled.error;
    return settled;
  } finally {
    replayContexts.delete(token);
    if (rs?.token === token) rs.token = null;
    await chrome.scripting.executeScript({ target, world: 'MAIN', func: () => {
      window.__pageRecorderFinishNetwork?.();
      delete window.__pageRecorderFinishNetwork;
    } }).catch(() => {});
  }
}

// ---------- 真实输入：通过浏览器调试接口发鼠标、键盘事件 ----------
// 页面收到的是浏览器真正产生的事件（isTrusted）：CSS 悬停菜单、焦点、Tab、回车提交、双击、右键、滚轮
// 都和人手操作一样，不用再为各种控件逐个模拟事件。只在回放期间连接，结束就断开；
// 连不上（页面开着别的调试器等）就回退到合成事件。原生弹窗（alert/confirm/prompt/离开页面确认）
// 也在这里按录制时的选择应答，不会把回放卡住
const realTabs = new Map(); // tabId → { runId, plan: 下一个动作预期的弹窗, dialogs: 弹出过的, mouse: 鼠标位置 }
const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params || {});
// files：这次回放允许上传的本机文件（只能是参数里给的路径，页面不能借扩展读别的文件）
// 录制里所有步骤（含语义步骤的成员）录下的原生弹窗应答：按“类型 + 文字”匹配，不依赖弹出的时机
// （接口返回后隔一会儿才弹的 confirm，下一步已经开始了也认得出）
function recordedDialogs(b) {
  const out = [];
  for (const s of b.recording.steps) for (const x of [s, ...(s.members || [])]) for (const d of x.dialogs || []) out.push({ kind: d.kind, message: String(d.message || ''), result: d.result });
  return out;
}
function matchDialog(list, type, message) {
  const m = String(message || '').slice(0, 120);
  const i = list.findIndex((d) => d.kind === type && (d.message === m || (m && d.message && (m.startsWith(d.message.slice(0, 40)) || d.message.startsWith(m.slice(0, 40))))));
  return i < 0 ? null : list.splice(i, 1)[0];
}
async function attachReal(tabId, runId, files, dialogs) {
  if (!chrome.debugger) return false;
  try { await chrome.debugger.attach({ tabId }, '1.3'); } catch (e) { return false; }
  realTabs.set(tabId, { runId, plan: [], known: (dialogs || []).slice(), dialogs: [], mouse: null, files: new Set(files || []) });
  await cdp(tabId, 'Page.enable').catch(() => {});
  // 后台标签页也当作有焦点：focus/blur 事件、聚焦才弹出的日期框和下拉框都正常
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // 回放期间拦下系统的选文件对话框（点“上传”按钮不会弹出一个没人关的对话框），由上传步骤把参数里的文件设进去
  await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
  await sleep(300); // 调试提示条出现会改变视口高度，等它出现后再算坐标
  const st = realTabs.get(tabId);
  return !!(st && st.runId === runId);
}
async function detachReal(tabId) {
  const st = realTabs.get(tabId);
  realTabs.delete(tabId);
  if (st) await chrome.debugger.detach({ tabId }).catch(() => {});
  return st;
}
if (chrome.debugger) {
  chrome.debugger.onDetach.addListener((src) => { realTabs.delete(src.tabId); });
  chrome.debugger.onEvent.addListener((src, method, p) => {
    const st = realTabs.get(src.tabId);
    if (!st) return;
    if (method === 'Page.fileChooserOpened') {
      // 上传步骤正等着：把文件设进去；不是上传步骤点出来的（点按钮的那一步先于上传步骤）：记下来，上传步骤直接用
      if (st.pendingFiles) { const w = st.pendingFiles; st.pendingFiles = null; w.resolve(p); } else st.lastChooser = { backendNodeId: p.backendNodeId, ts: Date.now() };
      return;
    }
    if (method !== 'Page.javascriptDialogOpening') return;
    // 按触发它的动作录下的应答处理；没录到的：alert 点确定、离开页面放行，confirm / prompt 取消并在结果里标出
    const want = (st.plan.length && st.plan[0].kind === p.type ? st.plan.shift() : null) || matchDialog(st.known || [], p.type, p.message);
    let accept = p.type === 'alert' || p.type === 'beforeunload';
    let promptText;
    if (want) {
      accept = p.type === 'alert' || (want.result !== false && want.result !== null);
      if (p.type === 'prompt' && accept) promptText = String(want.result);
    }
    st.dialogs.push({ type: p.type, message: String(p.message || '').slice(0, 200), accepted: accept, expected: !!want });
    cdp(src.tabId, 'Page.handleJavaScriptDialog', promptText !== undefined ? { accept, promptText } : { accept }).catch(() => {});
  });
}
// [keyCode, code, 输入的字符]
const KEY_DEFS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], ' ': [32, 'Space', ' '],
  '-': [189, 'Minus', '-'], '=': [187, 'Equal', '='], ',': [188, 'Comma', ','], '.': [190, 'Period', '.'], '/': [191, 'Slash', '/'],
  ';': [186, 'Semicolon', ';'], "'": [222, 'Quote', "'"], '[': [219, 'BracketLeft', '['], ']': [221, 'BracketRight', ']'], '\\': [220, 'Backslash', '\\'], '`': [192, 'Backquote', '`'],
};
// 带 Shift 的符号按它所在的那个键算（美式键盘）：? 是 / 键、! 是 1 键
const SHIFT_KEYS = { _: '-', '+': '=', '<': ',', '>': '.', '?': '/', ':': ';', '"': "'", '{': '[', '}': ']', '|': '\\', '~': '`', '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0' };
function keyDef(key) {
  if (KEY_DEFS[key]) return KEY_DEFS[key];
  if (Object.hasOwn(SHIFT_KEYS, key)) { const d = keyDef(SHIFT_KEYS[key]); return [d[0], d[1], key]; }
  if (/^[a-z]$/i.test(key)) return [key.toUpperCase().charCodeAt(0), 'Key' + key.toUpperCase(), key];
  if (/^[0-9]$/.test(key)) return [48 + Number(key), 'Digit' + key, key];
  if (/^F\d{1,2}$/.test(key)) return [111 + Number(key.slice(1)), key];
  return [0, '', key.length === 1 ? key : undefined];
}
async function realKey(tabId, key, mods) {
  mods = mods || {};
  const [keyCode, code, ch] = keyDef(key);
  const modifiers = (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.meta ? 4 : 0) | (mods.shift ? 8 : 0);
  const text = mods.ctrl || mods.meta || mods.alt ? undefined : ch;
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
  started(tabId);
  await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: text ? 'keyDown' : 'rawKeyDown', text, unmodifiedText: text }, base));
  await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
}
// 逐个字符按键（keydown / keypress / input / keyup 都有，靠 keyup 触发搜索的页面也能响应）；
// 中文等键盘上没有的字符按输入法上屏的方式插入：前后补输入法的按键事件（key = Process、keyCode 229），
// 和真人用输入法打字时页面收到的一样
const started = (tabId) => { const st = realTabs.get(tabId); if (st) st.started = true; };
async function imeCommit(tabId, text) {
  const k = { key: 'Process', code: '', windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
  await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, k));
  await cdp(tabId, 'Input.insertText', { text });
  await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, k));
}
async function realType(tabId, text) {
  text = String(text);
  started(tabId);
  if (text.length > 200) return imeCommit(tabId, text);
  // 连续的非 ASCII 字符一次上屏（像输入法选完词）
  for (const part of text.match(/[\x20-\x7e]|[^\x20-\x7e]+/g) || []) {
    if (/^[\x20-\x7e]$/.test(part)) await realKey(tabId, part);
    else await imeCommit(tabId, part);
  }
}
async function realMouse(tabId, a) {
  const st = realTabs.get(tabId);
  const btn = a.button === 2 ? 'right' : 'left';
  const mask = btn === 'right' ? 2 : 1;
  const ev = (type, x, y, extra) => cdp(tabId, 'Input.dispatchMouseEvent', Object.assign({ type, x, y }, extra));
  await ev('mouseMoved', a.x, a.y);
  if (st) st.mouse = { x: a.x, y: a.y };
  if (a.type === 'move') return;
  started(tabId);
  if (a.type === 'wheel') return ev('mouseWheel', a.x, a.y, { deltaX: a.dx || 0, deltaY: a.dy || 0 });
  if (a.type === 'drag') {
    await ev('mousePressed', a.x, a.y, { button: 'left', buttons: 1, clickCount: 1 });
    const n = 8;
    for (let k = 1; k <= n; k++) {
      await ev('mouseMoved', a.x + (a.tx - a.x) * k / n, a.y + (a.ty - a.y) * k / n, { button: 'left', buttons: 1 });
      await sleep(16);
    }
    await ev('mouseReleased', a.tx, a.ty, { button: 'left', buttons: 0, clickCount: 1 });
    if (st) st.mouse = { x: a.tx, y: a.ty };
    return;
  }
  const count = a.type === 'dblclick' ? 2 : 1;
  for (let c = 1; c <= count; c++) {
    await ev('mousePressed', a.x, a.y, { button: btn, buttons: mask, clickCount: c });
    await ev('mouseReleased', a.x, a.y, { button: btn, buttons: 0, clickCount: c });
  }
}
// 一次回放里允许上传的本机文件：每个上传步骤的参数值，调用时传了就用传的（传空 = 这次不上传），没传用存着的默认值
function uploadWhitelist(b, params) {
  const given = params && typeof params === 'object' ? params : {};
  const saved = b.params && typeof b.params === 'object' ? b.params : {};
  return b.recording.steps.filter((s) => s.type === 'upload' && s.param)
    .flatMap((s) => String((Object.hasOwn(given, s.param) ? given[s.param] : Object.hasOwn(saved, s.param) ? saved[s.param] : '') || '').split('|').map((x) => x.trim()).filter(Boolean));
}
// 上传：页面给文件框打了临时标记，这里在各个框架里按标记找到它，把本机文件设进去。
// 文件框可能在 open 的 Shadow DOM 里（组件库的上传组件）：document.querySelector 进不去，一层层进 shadowRoot 找
const findUploadExpr = (mark) => `(function find(root) {
  var hit = root.querySelector('[data-pr-upload="${mark}"]');
  if (hit) return hit;
  var all = root.querySelectorAll('*');
  for (var i = 0; i < all.length; i++) {
    if (!all[i].shadowRoot) continue;
    hit = find(all[i].shadowRoot);
    if (hit) return hit;
  }
  return null;
})(document)`;
async function realFiles(tabId, mark, files) {
  const tree = await cdp(tabId, 'Page.getFrameTree');
  const ids = [];
  (function walk(n) { ids.push(n.frame.id); (n.childFrames || []).forEach(walk); })(tree.frameTree);
  for (const frameId of ids) {
    try {
      const w = await cdp(tabId, 'Page.createIsolatedWorld', { frameId, worldName: 'page-recorder-upload' });
      const r = await cdp(tabId, 'Runtime.evaluate', { expression: findUploadExpr(mark), contextId: w.executionContextId });
      if (r.result && r.result.objectId) {
        started(tabId);
        await cdp(tabId, 'DOM.setFileInputFiles', { files, objectId: r.result.objectId });
        return true;
      }
    } catch (e) { /* 跨进程的 iframe 在这里拿不到，换下一个 */ }
  }
  return false;
}
async function realInputAction(tabId, a) {
  const st = realTabs.get(tabId);
  st.plan = Array.isArray(a.dialogs) ? a.dialogs.slice() : []; // 这个动作可能弹出的原生弹窗，动作前装好
  const num = (v) => typeof v === 'number' && isFinite(v);
  const allowed = () => {
    if (!Array.isArray(a.files) || !a.files.length) throw new Error('上传参数不对');
    const bad = a.files.map(String).filter((f) => !st.files.has(f));
    if (bad.length) throw new Error('只能上传回放参数里给的文件：' + bad.join(', '));
    return a.files.map(String);
  };
  if (a.type === 'key') await realKey(tabId, String(a.key), a.mods);
  else if (a.type === 'text') await realType(tabId, a.text);
  else if (a.type === 'files') {
    if (!/^[a-z0-9]+$/i.test(String(a.mark))) throw new Error('上传参数不对');
    if (!(await realFiles(tabId, a.mark, allowed()))) throw new Error('找不到上传控件（在跨域 iframe 或封闭的 Shadow DOM 里的上传暂不支持）');
  } else if (a.type === 'chooser' && num(a.x) && num(a.y)) {
    // 点上传按钮 → 浏览器要弹选文件对话框（已被拦下）→ 把文件设到对话框对应的文件框上
    const files = allowed();
    let node = st.lastChooser && Date.now() - st.lastChooser.ts < 60000 ? st.lastChooser.backendNodeId : null;
    st.lastChooser = null;
    if (!node) {
      let p = null;
      try {
        const opened = new Promise((resolve) => { st.pendingFiles = { resolve }; });
        await realMouse(tabId, { type: 'click', x: a.x, y: a.y });
        p = await Promise.race([opened, sleep(5000).then(() => null)]);
      } finally {
        st.pendingFiles = null;
      }
      if (!p) throw Object.assign(new Error('点了上传按钮，但页面没有打开选文件对话框'), { unknown: false });
      node = p.backendNodeId;
    }
    started(tabId);
    await cdp(tabId, 'DOM.setFileInputFiles', { files, backendNodeId: node });
  } else if (a.type === 'dropFiles' && num(a.x) && num(a.y)) {
    // 从桌面拖文件进上传区
    const data = { items: [], files: allowed(), dragOperationsMask: 1 };
    started(tabId);
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp(tabId, 'Input.dispatchDragEvent', { type, x: a.x, y: a.y, data });
  } else if (num(a.x) && num(a.y) && (a.type !== 'drag' || (num(a.tx) && num(a.ty)))) await realMouse(tabId, a);
  else throw new Error('真实输入参数不对');
  return st.dialogs.splice(0);
}

// ---------- iframe：按录制时的框架地址找到当前页面里对应的框架 ----------
// 源、路径、hash 路由、路由参数（mod 等）必须一致；其余参数（如每次不同的 cMKey）只用来在多个候选里挑最像的
const FRAME_ROUTE_KEY = /^(mod|module|act|action|method|route|op|cmd|do|service|api|func|ctl|controller|m|c|a|r|s)$/i;
function frameScore(recUrl, curUrl) {
  let a;
  let b;
  try { a = new URL(recUrl); b = new URL(curUrl); } catch (e) { return -1; }
  const [ah, aq] = a.hash.split('?');
  const [bh, bq] = b.hash.split('?');
  if (a.origin !== b.origin || a.pathname !== b.pathname || ah !== bh) return -1;
  let s = 1;
  for (const [A, B] of [[a.searchParams, b.searchParams], [new URLSearchParams(aq || ''), new URLSearchParams(bq || '')]]) {
    for (const k of new Set([...A.keys(), ...B.keys()])) {
      const same = A.getAll(k).join(',') === B.getAll(k).join(',');
      if (FRAME_ROUTE_KEY.test(k) && !same) return -1; // 路由参数（两边任一有的）必须一致
      if (same && A.has(k)) s += 1;
    }
  }
  return s;
}
async function listFrames(tabId) {
  const res = await Promise.race([
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => ({ url: location.href, ready: document.readyState, shown: innerWidth > 0 && innerHeight > 0 }) }).catch(() => []),
    sleep(3000).then(() => []),
  ]);
  return (res || []).filter((r) => r && r.result && typeof r.result.url === 'string').map((r) => ({ frameId: r.frameId, url: r.result.url, ready: r.result.ready, shown: r.result.shown !== false }));
}
async function findFrame(tabId, url, timeout) {
  const end = Date.now() + timeout;
  for (;;) {
    const frames = await listFrames(tabId);
    let best = null;
    for (const f of frames) {
      if (f.frameId === 0) continue; // 录的是 iframe 里的步骤，不能落到顶层页面
      // 同一个地址的 iframe 有好几个（后台的多标签页布局，旧标签页藏着）：优先显示着的
      const sc = frameScore(url, f.url) + (f.shown ? 0.5 : 0);
      if (sc > 0 && (!best || sc > best.sc)) best = Object.assign({ sc }, f);
    }
    if (best && (best.ready === 'complete' || Date.now() > end)) return best.frameId;
    if (Date.now() > end) throw new Error(`页面里找不到 iframe ${url}（当前框架：${frames.map((f) => f.url).join('、') || '无'}）`);
    await sleep(400);
  }
}
const retryTabs = new Set(); // 旧页登录过期、换页重试时临时开的标签页：成功前不让其他调用选中
const staleFrames = new Map(); // 标签页 → 登录已过期的那个页面（或 iframe）的地址
async function findOriginFrame(origin, siteOrigin) {
  // 正在回放或正在导航的标签页不用：在里面初始化接口调用会覆盖回放用的运行时
  // 重试时临时开的（不成就关掉）、已经知道登录过期的（地址变了再算）、被浏览器休眠的（要刷新才能用）也不用
  const tabs = (await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })).filter((t) => !runningTabs.has(t.id) && !retryTabs.has(t.id) && !t.discarded && t.status !== 'unloaded');
  const own = tabs.find((t) => t.url && t.url.startsWith(origin + '/') && staleFrames.get(t.id) !== t.url);
  if (own) return { tabId: own.id, frameId: 0 };
  for (const t of tabs.filter((x) => siteOrigin && x.url && x.url.startsWith(siteOrigin + '/'))) {
    const f = (await listFrames(t.id)).find((x) => x.url.startsWith(origin + '/') && staleFrames.get(t.id) !== x.url);
    if (f) return { tabId: t.id, frameId: f.frameId };
  }
  return null;
}
async function pageCall(rec, params, apiParams, config, api, args, live) {
  try {
    if (config.origin && location.origin !== config.origin) return { ok: false, rejected: true, notSent: true, error: `页面跳到了 ${location.origin}，没有发送` };
    const runtime = await window.__pageRecorderRuntime(rec, params, apiParams, {
      ...config, expose: false, autoRun: false, verbose: false, rewriteRequests: false, netLog: false,
    }, { live });
    return await runtime.api.call(api, args || {});
  } catch (e) {
    return { ok: false, rejected: true, notSent: true, error: String((e && e.message) || e) };
  }
}
function mergeApiParams(base, extra) {
  const out = Object.create(null);
  for (const source of [base, extra]) for (const [name, sections] of Object.entries(source || {})) {
    if (BAD_KEY(name) || !sections || typeof sections !== 'object') continue;
    const api = out[name] ||= Object.create(null);
    for (const section of ['path', 'query', 'body']) {
      if (!Object.hasOwn(sections, section) || !sections[section] || typeof sections[section] !== 'object') continue;
      const fields = api[section] ||= Object.create(null);
      for (const [key, value] of Object.entries(sections[section])) if (!BAD_KEY(key)) fields[key] = value;
    }
  }
  return out;
}
async function pickTab(url, opts) {
  if (opts.tabId) return { tabId: opts.tabId, created: false };
  if (opts.reuseTab) {
    let origin = '';
    try { origin = new URL(url).origin; } catch (e) { /* ignore */ }
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => {
      try { return origin && new URL(x.url).origin === origin; } catch (e) { return false; }
    });
    if (t) return { tabId: t.id, created: false };
  }
  const t = await chrome.tabs.create({ url, active: !!opts.active });
  return { tabId: t.id, created: true };
}
// ---------- 复用标签页 ----------
// 扩展为回放、接口调用打开的标签页留着不关，之后同一个站点的回放和调用都用它，省掉打开页面的时间。
// 记在本地存储里（扩展重新加载后也还认得；浏览器重启后标签页编号会变，按站点核对，对不上就不用）
// 返回的标签页可能已被别的任务占用：调用方拿到后要同步再检查一次再占用
function siteOf(u) {
  try {
    const h = new URL(u).hostname;
    if (/^[\d.]+$/.test(h) || !h.includes('.')) return h;
    const p = h.split('.');
    const n = p.length >= 3 && /^(com|net|org|gov|edu|co|ac)$/.test(p[p.length - 2]) && p[p.length - 1].length === 2 ? 3 : 2;
    return p.slice(-n).join('.');
  } catch (e) { return ''; }
}
async function ourTabs() {
  try { return (await chrome.storage.local.get('ourTabs')).ourTabs || {}; } catch (e) { return {}; }
}
// key：run:<录制> 或 call:<源>；url：要去的页面。先找这个 key 记下的，再找扩展在同一站点开过的其他标签页
// why：没找到能复用的标签页时写上原因（回放结果里给出来，排查为什么每次都新开标签页）
// callOnly：只在里面发请求、不动页面的（接口调用）。回放要操作、跳转页面，用户接手了的不能拿来用
async function reusedTab(key, url, why, callOnly) {
  const all = await ourTabs();
  const site = siteOf(url);
  const list = [all[key], ...Object.entries(all).filter(([k, x]) => k !== key && x && x.site === site).map(([, x]) => x)].filter(Boolean);
  const note = (reason) => { if (why && !why.reason) why.reason = reason; };
  if (!list.length) note('这个站点还没有留着的回放标签页（第一次回放，或者浏览器重启过）');
  const deadIds = new Set();
  const pruneDead = () => {
    if (!deadIds.size) return Promise.resolve();
    return withLock('ourTabs', async () => {
      const latest = await ourTabs();
      let changed = false;
      for (const [k, v] of Object.entries(latest)) if (v && deadIds.has(v.tabId)) { delete latest[k]; changed = true; }
      if (changed) await chrome.storage.local.set({ ourTabs: latest }).catch(() => {});
    });
  };
  for (const x of list) {
    let t = null;
    try { t = await chrome.tabs.get(x.tabId); } catch (e) { /* 已关闭 */ }
    if (!t) { deadIds.add(x.tabId); note('上次留着的标签页已经关了'); continue; }
    const at = siteOf(t.url || t.pendingUrl || '');
    if (at !== site) { note(`上次留着的标签页现在在 ${at || '空白页'}，不是 ${site}`); continue; }
    if (runningTabs.has(t.id)) { note('上次留着的标签页还在回放或跳转（上一次调用可能还没结束）'); continue; }
    if (!callOnly && Object.values(all).some((y) => y && y.tabId === t.id && takenOver(t, y))) { note('上次留着的标签页后来被切到了别的页面，可能正在用，没动它'); continue; }
    if (t.discarded || t.status === 'unloaded') {
      if (callOnly) { note('上次留着的标签页被浏览器休眠了'); continue; }
      await chrome.tabs.reload(t.id).catch(() => {});
    }
    await pruneDead();
    if (why) why.reason = ''; // 前面不能用的候选留下的原因不算
    return t;
  }
  await pruneDead();
  return null;
}
// 留着的标签页被用户接手了：扩展放下它（刚开好、上次回放完，at / left）之后用户点开过它或者正开着，而且已经不在当时那个页面上。
// 只是点开看一眼、页面没换的不算；没人碰、页面自己跳走的也不算。标过一次就一直算（user），直到回放重新用它
function takenOver(t, x) {
  if (x.user) return true;
  return !!x.at && !!t.url && PR_EXPORTER.pageKey(t.url) !== PR_EXPORTER.pageKey(x.at) && (!!t.active || (t.lastAccessed || 0) > (x.left || 0));
}
// 回放完放下标签页：记下停在哪一页。提交后页面常会自己再跳一下，过几秒再记一次——这中间用户点开了它、或者它正开着，就分不清是谁换的页面，不再记
async function releaseTab(key, tabId, url) {
  await rememberTab(key, tabId, url, true).catch(() => {});
  const at = Date.now();
  setTimeout(async () => {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (t && !t.active && !((t.lastAccessed || 0) > at) && !runningTabs.has(tabId)) await rememberTab(key, tabId, url, true).catch(() => {});
  }, 3000);
}
// 地址里写着登录的算登录页（只是跳到别的子域名的不算，可能是正常的应用页）
function atLogin(url) {
  try {
    const u = new URL(url);
    return /(^|[/._=&?#-])(login|log-in|signin|sign-in|passport|sso|cas)([/._=&?#-]|$)/i.test(u.hostname + u.pathname + u.search + u.hash);
  } catch (e) { return false; }
}
// replayed：回放用的，页面是回放自己换的，从现在这一页重新算。接口调用只在页面里发请求，不改 at / left（改了就认不出用户在那之前点开过）
async function rememberTab(key, tabId, url, replayed) {
  // 留着复用的标签页不让浏览器在后台丢弃（丢弃后每次调用都要重新加载整页）
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  await withLock('ourTabs', async () => {
    const all = await ourTabs();
    const t = await chrome.tabs.get(tabId).catch(() => null);
    const same = Object.values(all).filter((x) => x && x.tabId === tabId);
    const was = replayed ? null : same.find((x) => x.at);
    const here = t && /^https?:/.test(t.url || '') ? t.url : ''; // 刚新开的还没有地址，调用完再记
    const now = was ? { at: was.at, left: was.left, user: (!!t && same.some((x) => takenOver(t, x))) || undefined }
      : { at: here, left: here ? Date.now() : 0, user: undefined };
    now.ts = Date.now();
    for (const x of same) Object.assign(x, now);
    all[key] = Object.assign({ tabId, site: siteOf(url) }, now);
    const keys = Object.keys(all).sort((a, b) => ((all[b] || {}).ts || 0) - ((all[a] || {}).ts || 0));
    for (const k of keys.slice(100)) delete all[k];
    try { await chrome.storage.local.set({ ourTabs: all }); } catch (e) { /* ignore */ }
  });
}
// 接口调用占用中的标签页（可以同时有多个调用）；回放要独占，等调用结束再用
const callingTabs = new Map();
const callBegin = (id) => callingTabs.set(id, (callingTabs.get(id) || 0) + 1);
const callEnd = (id) => { const n = (callingTabs.get(id) || 1) - 1; if (n > 0) callingTabs.set(id, n); else callingTabs.delete(id); };
// 直接请求模式：不操作页面，把输入参数填进关联了它的接口（字段值是 {{参数}} 的那些），在开着的页面里直接调用。
// 页面复用规则同 call_api：第一次在后台打开并留着，之后直接在里面发请求
const tplNames = (v) => {
  const out = new Set();
  JSON.stringify(v === undefined ? null : v).replace(/\{\{([^{}|]+)(?:\|[^{}]*)?\}\}/g, (m, n) => { const k = n.trim(); if (k) out.add(k); return m; });
  return [...out];
};
function linkedApis(b) {
  return b.recording.apis.filter((a) => !a.ignore && tplNames(b.apiParams[a.name] || {}).length);
}
// 这次实际用的参数里，和最初录到的值不一样的（弹窗里改过的默认值也算改了；下拉框填选项文字和录制的选项值是同一个就不算改）
// 单选按参数找选项（和 lib/runtime.js 的 radioFor 同一个规则）：显示文字唯一就是它，否则值唯一就是它，否则 -1（没有或分不清）
function radioPick(options, token) {
  const t = String(token == null ? '' : token);
  const byText = options.map((o, i) => (String(o[1]).trim() === t.trim() ? i : -1)).filter((i) => i >= 0);
  if (byText.length === 1) return byText[0];
  const byVal = options.map((o, i) => (o[0] === t ? i : -1)).filter((i) => i >= 0);
  if (byVal.length === 1) return byVal[0];
  // 文字和值都分不清时用序号（#2 = 第 2 个选项）
  const n = !byText.length && !byVal.length && t.match(/^#(\d+)$/);
  return n && +n[1] >= 1 && +n[1] <= options.length ? +n[1] - 1 : -1;
}
function changedParams(b, given) {
  const out = [];
  const eff = Object.assign({}, b.params, given || {});
  const rec = b.paramRecorded || b.params;
  for (const [k, v] of Object.entries(eff)) {
    let x = v == null ? '' : String(v);
    const s = b.recording.steps.find((st) => st.type === 'select' && st.value === `{{${k}}}` && Array.isArray(st.options));
    // 多选：每一项按值或文字对到选项，和录制时选中的那组比（不看顺序）；对不上的项算改了
    if (s && Array.isArray(rec[k])) {
      // 和录制时的值原样相同就是没改（选项表只存了前 200 个，后面的对不上）
      const supplied = [].concat(v == null ? [] : v).map(String).sort();
      const recorded = rec[k].map(String).sort();
      if (supplied.length === recorded.length && supplied.every((x2, i) => x2 === recorded[i])) continue;
      const ids = [].concat(v == null ? [] : v).map((t) => { const o = s.options.find((op) => op[0] === String(t)) || s.options.find((op) => String(op[1]).trim() === String(t).trim()); return o ? o[0] : null; });
      const got = ids.slice().sort();
      if (ids.includes(null) || got.length !== recorded.length || got.some((x2, i) => x2 !== recorded[i])) out.push(k);
      continue;
    }
    if (s) { const o = s.options.find((op) => op[0] === x) || s.options.find((op) => String(op[1]).trim() === x.trim()); if (o) x = String(o[0]); }
    // 单选：和回放同一个规则（radioPick）对到选项，比选项是不是同一个；对不上或分不清的算改了
    const r = b.recording.steps.find((st) => st.type === 'check' && st.value === `{{${k}}}` && Array.isArray(st.options));
    if (r) { const i = radioPick(r.options, v), ri = radioPick(r.options, rec[k]); if (i < 0 || ri < 0 || i !== ri) out.push(k); continue; }
    // 复选框：1/0 和 true/false 一样
    if (b.recording.steps.some((st) => st.type === 'check' && st.checked === `{{${k}}}`)) x = { 1: 'true', 0: 'false' }[x] || x;
    if (x !== String(rec[k] == null ? '' : rec[k])) out.push(k);
  }
  return out;
}
// 页面回放校准过的参数：{ 录制 id: { savedAt, params: { 参数: 'ok' | 'mismatch' } } }。录制改过（savedAt 变了）就作废
// 每个参数的校准结论和“这个名字现在对应哪个步骤、哪些接口字段”绑在一起：起名规则变了、名字换了主人，旧结论不再算数
function paramSig(b, k) {
  const steps = b.recording.steps.filter((st) => tplNames([st.value, st.checked]).includes(k)).map((st) => [st.type, st.desc, ((st.target && st.target.selectors) || []).join('|')]);
  const apis = Object.entries(b.apiParams || {}).filter(([, v]) => tplNames(v).includes(k)).map(([n, v]) => [n, v]);
  return JSON.stringify([steps, apis]);
}
async function verifiedOf(item, b) {
  try {
    const v = ((await chrome.storage.local.get('directVerified')).directVerified || {})[item.id];
    if (!v || v.savedAt !== item.savedAt) return {};
    const out = {};
    for (const [k, r] of Object.entries(v.params || {})) if (v.sigs && b && v.sigs[k] === paramSig(b, k)) out[k] = r;
    return out;
  } catch (e) { return {}; }
}
// 直接请求被服务端明确拒绝（签名、登录态要页面现算，比如淘宝 mtop 的 sign）：一天内这条录制不再先试直接请求
async function markDirectRejected(item, reason) {
  await withLock('directVerified', async () => {
    try {
      const all = (await chrome.storage.local.get('directVerified')).directVerified || {};
      const cur = all[item.id] && all[item.id].savedAt === item.savedAt ? all[item.id] : { savedAt: item.savedAt, params: {} };
      all[item.id] = Object.assign(cur, { rejectedAt: Date.now(), rejectedReason: String(reason || '').slice(0, 200) });
      await chrome.storage.local.set({ directVerified: all });
    } catch (e) { /* ignore */ }
  });
}
async function directRejectedOf(item) {
  try {
    const v = ((await chrome.storage.local.get('directVerified')).directVerified || {})[item.id];
    return v && v.savedAt === item.savedAt && v.rejectedAt && Date.now() - v.rejectedAt < 24 * 3600 * 1000 ? v.rejectedReason || '直接请求最近被服务端拒绝' : null;
  } catch (e) { return null; }
}
async function saveVerified(item, verdicts, b) {
  const got = Object.entries(verdicts || {}).filter(([, r]) => r === 'ok' || r === 'mismatch');
  if (!got.length) return;
  await withLock('directVerified', async () => {
    try {
      const all = (await chrome.storage.local.get('directVerified')).directVerified || {};
      const same = all[item.id] && all[item.id].savedAt === item.savedAt;
      const cur = same ? all[item.id].params || {} : {};
      const sigs = same ? all[item.id].sigs || {} : {};
      for (const [k, r] of got) {
        const sig = paramSig(b, k);
        // 名字换了主人：旧结论作废，用这次的
        cur[k] = sigs[k] === sig && cur[k] === 'mismatch' ? 'mismatch' : r;
        sigs[k] = sig;
      }
      all[item.id] = Object.assign({}, same ? all[item.id] : {}, { savedAt: item.savedAt, params: cur, sigs });
      const keys = Object.keys(all);
      for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete all[k];
      await chrome.storage.local.set({ directVerified: all });
    } catch (e) { /* ignore */ }
  });
}
async function runApiMode(item, b, apis, opts) {
  const t0 = Date.now();
  const deadline = opts.deadline || t0 + (opts.timeout || 180000);
  const out = { ok: true, mode: 'api', recording: b.name, params: PR_EXPORTER.maskDeep(Object.assign({}, b.params, opts.params || {}), true), responses: [], extracted: {}, log: [] };
  for (const [key, info] of Object.entries(b.paramInfo || {})) if (info.kind === 'secret') delete out.params[key];
  for (const a of apis) {
    const left = deadline - Date.now();
    if (left <= 0) { out.ok = false; out.error = '超时，后面的接口没有调用'; break; }
    try {
      // newTab：用全新标签页（默认跑完关掉）；否则复用开着的页面。fresh 对直接请求没有意义（不依赖页面状态）
      const r = await callApi(item, a.name, {}, {
        params: opts.params, apiParams: opts.apiParams, tabId: opts.tabId, active: opts.active, deadline, startUrl: opts.startUrl,
        reuseTab: opts.newTab ? false : undefined, keepTab: opts.keepTab,
      });
      out.responses.push({ api: a.name, fn: a.fn, status: r.status, ok: r.ok, url: PR_EXPORTER.maskUrl(r.url, true), data: PR_EXPORTER.maskDeep(r.data, true), error: r.error });
      out.log.push({ api: a.name, ok: !!r.ok, status: r.status, error: r.error, notSent: r.notSent || undefined });
      if (r.tab) out.tab = r.tab;
      if (r.ok) { out.succeeded = (out.succeeded || 0) + 1; continue; }
      out.ok = false;
      out.error = `${a.name}：${r.error || 'HTTP ' + r.status}`;
      // 服务端明确拒绝（业务码不对、4xx）或者根本没发出去才算“没执行”；超时、5xx、网络错误结果未知
      out.rejected = !!r.rejected || !!r.notSent || (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429);
      if (out.rejected && !PR_EXPORTER.canFallback(a.method, r)) out.writeRejected = true;
      if (r.unknown) out.unknown = true;
      if (r.needLogin) out.needLogin = true;
      // 只是没登录（401/403 除外，那可能是缺签名头）：登录好就能直接请求，不记成“这条脚本不能直接请求”
      if (r.retried || (r.authFailed && r.status !== 401 && r.status !== 403)) out.loginLost = true;
      break; // 一个失败就停，后面的不再发
    } catch (e) {
      out.ok = false;
      out.error = `${a.name}：${(e && e.message) || e}`;
      if (e && e.unknown) out.unknown = true;
      out.log.push({ api: a.name, ok: false, error: String((e && e.message) || e) });
      break;
    }
  }
  out.ms = Date.now() - t0;
  return out;
}
// mode：'api' 直接请求；'ui' 回放页面操作；默认 'auto'：
//   改了的参数都关联到了接口字段、并且在页面回放里校准过（页面自己发的值和模板算的一致）→ 直接请求；
//   否则回放页面操作（同时校准，下次就能直接请求）。没改参数时有能重发的接口就直接请求
async function runRecording(item, opts) {
  opts = opts || {};
  const b = buildItem(item).bundle;
  // 整次运行一个截止时间：直接请求没成、改成页面回放时，两段加起来也不超过调用方等的时间
  if (!opts.deadline) opts = Object.assign({}, opts, { deadline: Date.now() + runTimeout(b, opts) });
  const mode = opts.mode || 'auto';
  const given = Object.assign({}, opts.params || {});
  // 多选参数要数组；传来的是字符串（脚本库卡片、只能传字符串的客户端）就按 JSON 数组解析，不按逗号拆（选项文字里可能有逗号）
  for (const [k, v] of Object.entries(given)) {
    if (!Array.isArray(b.params[k]) || Array.isArray(v)) continue;
    let a = null;
    try { a = JSON.parse(String(v)); } catch (e) { /* 下面报错 */ }
    if (!Array.isArray(a)) throw new Error(`参数 ${k} 是多选，要传选项组成的数组，比如 ${JSON.stringify(b.params[k])}`);
    given[k] = a.map(String);
  }
  opts = Object.assign({}, opts, { params: given });
  if (opts.startUrl != null && opts.startUrl !== '' && !givenStart(opts.startUrl, b.recording.startUrl)) {
    throw new Error(`start_url 要是这条脚本的起始页面（令牌、签名、时间戳这类参数可以不同）：${PR_EXPORTER.maskUrl(PR_EXPORTER.stripDynamic(b.recording.startUrl).url, true)}`);
  }
  // start_url 换了 Google 账号（/u/4/app）：页面回放时后面的「打开页面」也改到这个号；直接请求的地址、请求头都是录制那个号的，不能用
  const fromAcct = PR_EXPORTER.googleAccount(b.recording.startUrl);
  const toAcct = opts.startUrl ? PR_EXPORTER.googleAccount(opts.startUrl) : '';
  const switchedAccount = !!(fromAcct && toAcct && fromAcct !== toAcct);
  let startHost = '';
  try { startHost = new URL(b.recording.startUrl).hostname; } catch (e) { /* ignore */ }
  if (switchedAccount) opts = Object.assign({}, opts, { config: Object.assign({}, opts.config, { googleAccount: { from: fromAcct, to: toAcct, host: startHost } }) });
  const unknownNames = Object.keys(given).filter((k) => !Object.hasOwn(b.params, k));
  if (unknownNames.length) throw new Error(`这条录制没有这些输入参数：${unknownNames.join('、')}。可用的参数：${Object.keys(b.params).join('、') || '（无）'}`);
  const changed = changedParams(b, given);
  const linked = linkedApis(b);
  const callable = linked.filter((a) => a.replayable !== false && !a.optionalOnly);
  const used = new Set(callable.flatMap((a) => tplNames(b.apiParams[a.name])));
  // 页面回放时：这次改过、关联了任何接口字段的参数，这些字段都不改写（让页面自己发，误关联的字段不会被改错），
  // 同时拿来校准；判定能不能直接请求只看直接请求会调的每个接口里引用它的每个字段（required）
  const linkedAny = new Set(linked.flatMap((a) => tplNames(b.apiParams[a.name])));
  let calibrateNames = changed.filter((k) => linkedAny.has(k));
  const required = {};
  for (const a of callable) {
    for (const sec of ['path', 'query', 'body']) {
      for (const [k, v] of Object.entries((b.apiParams[a.name] || {})[sec] || {})) for (const n of tplNames(v)) (required[n] = required[n] || []).push(`${a.name} ${sec}.${k}`);
    }
  }
  let route = null;
  if (mode !== 'ui') {
    const reasons = [];
    if (switchedAccount) reasons.push(`换了 Google 账号（录制时 ${fromAcct} 号，这次 ${toAcct} 号），直接请求会发到录制时那个号上，只能回放页面操作`);
    if (!callable.length) reasons.push('没有关联输入参数、能直接重发的接口');
    const unlinked = changed.filter((k) => !used.has(k));
    if (unlinked.length) reasons.push(`参数 ${unlinked.join('、')} 没有关联到接口字段（改了直接请求也不会生效）`);
    const raw = linked.filter((a) => a.replayable === false && !a.optionalOnly);
    if (raw.length) reasons.push(`接口 ${raw.map((a) => a.name).join('、')} 的请求体不能直接重发`);
    const gen = callable.filter((a) => (a.pageGenerated || []).length);
    if (gen.length) reasons.push(`接口 ${gen.map((a) => a.name).join('、')} 带页面每次请求现算的反爬串（${[...new Set(gen.flatMap((a) => a.pageGenerated))].join('、')}），只有页面自己发才有效`);
    if (b.recording.steps.some((s) => s.type === 'extract')) reasons.push('录制里有提取页面内容的步骤，只有页面回放拿得到');
    // 选择参数靠录到的选项表把文字换成接口要的编码：表里没有这个值就换不出来
    const eff = Object.assign({}, b.params, opts.params || {});
    const squash = (x) => String(x == null ? '' : x).trim().replace(/\s+/g, ' ');
    const noOpt = changed.filter((k) => {
      const tbl = (b.recording.paramOptions || {})[k];
      const v = squash(eff[k]);
      if (!tbl || !tbl.length || v === '') return false;
      return callable.some((a) => JSON.stringify(b.apiParams[a.name] || {}).includes(`{{${k}|opt`)) && !tbl.some((o) => String(o[0]) === v || squash(o[1]) === v);
    });
    if (noOpt.length) reasons.push(`参数 ${noOpt.join('、')} 的值不在录到的选项里，换不出接口要的编码`);
    const ver = await verifiedOf(item, b);
    const rejected = mode === 'auto' ? await directRejectedOf(item) : null;
    if (rejected) reasons.push(`直接请求最近被服务端拒绝过（${rejected}），一天内先用页面回放`);
    const mism = changed.filter((k) => ver[k] === 'mismatch');
    const unverified = changed.filter((k) => used.has(k) && ver[k] !== 'ok');
    if (mode === 'api') {
      if (reasons.length || mism.length) {
        return { ok: false, mode: 'api', recording: b.name, rejected: true, notSent: true, error: '不能直接请求：' + reasons.concat(mism.length ? [`参数 ${mism.join('、')} 上次页面回放校准时，页面发的值和直接请求算出来的不一样`] : []).join('；') };
      }
      const r = await runApiMode(item, b, callable, opts);
      if (unverified.length) r.warnings = [`参数 ${unverified.join('、')} 还没有在页面回放里校准过，直接请求的字段格式可能和页面发的不一样`];
      return r;
    }
    if (!reasons.length && !mism.length && !unverified.length) {
      const r = await runApiMode(item, b, callable, opts);
      // 直接请求被服务端明确拒绝（缺签名、登录态要页面现算等）或根本没发出去，而且这次没有任何接口已经成功：
      // 改成回放页面操作，让页面自己发请求、只改参数。已经有接口成功、失败原因不确定（超时、5xx）、
      // 或者写接口返回了业务错误时不回退，免得把已经生效的提交再做一遍
      // 新开一页也没登录的，回放页面操作一样没登录，也不记成“这条脚本不能直接请求”
      if (r.ok || !b.recording.steps.length || !r.rejected || r.succeeded || r.needLogin) return r;
      if (r.writeRejected) {
        r.warnings = (r.warnings || []).concat('这是写接口，返回失败时说不准有没有生效，没有自动再发一次。确认没生效后再用 mode: "ui" 重试');
        return r;
      }
      if (!r.loginLost) await markDirectRejected(item, r.error);
      const ui = await runRecording(item, Object.assign({}, opts, { mode: 'ui', fallbackFrom: 'api' }));
      ui.fallback = { from: 'api', reason: r.error || '直接请求失败' };
      return ui;
    }
    route = { mode: 'ui', reason: reasons.concat(mism.length ? [`参数 ${mism.join('、')} 校准时对不上`] : [], unverified.length ? [`参数 ${unverified.join('、')} 第一次改，先用页面回放校准`] : []).join('；') };
  }
  const ui = await runUi(item, b, opts, calibrateNames, required);
  if (route) ui.route = route;
  if (ui.calibration) await saveVerified(item, ui.calibration.params, b);
  return ui;
}
async function runUi(item, b, opts, calibrateNames, required) {
  const params = Object.assign({}, b.params, opts.params || {});
  const apiParams = mergeApiParams(b.apiParams, opts.apiParams);
  const config = Object.assign({}, b.config, { highlight: !!opts.active, verbose: false }, opts.config || {});
  const deadline = opts.deadline || Date.now() + runTimeout(b, opts);
  // 同一个标签页同时只跑一个回放：指定了标签页时先占上（检查和占用之间不能有 await）
  if (opts.tabId) {
    if (runningTabs.has(opts.tabId) || callingTabs.has(opts.tabId)) throw new Error('这个标签页正在回放或调用接口，请等它结束再试');
    runningTabs.add(opts.tabId);
  }
  let picked;
  // 默认复用这条录制上次用的回放标签页（还开着的话），跑完留着；newTab: true 时用全新的标签页、跑完关掉
  const reuse = !opts.tabId && !opts.newTab;
  const keep = !!opts.keepTab || reuse;
  let locked = opts.tabId || null;
  const why = { reason: opts.newTab ? '调用时传了 new_tab' : '' };
  const capture = opts.capture !== false; // 回放期间抓下这个标签页里所有框架的接口返回，放在结果的 network 里
  // 起始地址带会过期的参数：用调用时传的 start_url，或者开着的同一页面现在的地址，或者去掉这些参数再打开（见 liveUrlOf）；
  // 去掉参数打开前，先到录制时的来源页上找指向它的链接（见 viaSource）
  let start = givenStart(opts.startUrl, b.recording.startUrl) || await liveUrlOf(b.recording.startUrl);
  // 去掉参数打开的起始页面本身返回了什么状态码（只在去参数打开时看，用来判断“令牌过期被拒”）
  const navSeen = [];
  const navWatch = (d) => { if (d.type === 'main_frame') navSeen.push({ url: d.url.split('#')[0], status: d.statusCode }); };
  const stopNavWatch = () => { try { chrome.webRequest?.onCompleted.removeListener(navWatch); } catch (e) {} };
  if (start.adjusted === 'stripped') { try { chrome.webRequest?.onCompleted.addListener(navWatch, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] }); } catch (e) {} }
  let openedStart = false; // 真的用 start.url 打开或跳转过（没动标签页就不说“调整了地址”）
  let navigated = false; // 复用的标签页确实跳过去了（看到它离开了旧页面）：之后被站点重定向，第一步也算完成，不再打开录制时的地址
  try {
    let old = reuse ? await reusedTab('run:' + item.id, b.recording.startUrl, why) : null;
    for (let k = 0; old && callingTabs.has(old.id) && k < 50; k++) await sleep(100);
    if (old) { old = await chrome.tabs.get(old.id).catch(() => null); if (!old) why.reason = '上次留着的标签页刚被关掉了'; }
    if (old && (runningTabs.has(old.id) || callingTabs.has(old.id))) { old = null; why.reason = '上次留着的标签页正在回放或调用接口'; } // 拿到后同步复查再占用
    if (old) {
      runningTabs.add(old.id);
      locked = old.id;
      // 传了 start_url、或者用户开着带新参数的同一页面（比如按提示刚打开的）就一定打开它；
      // 停在别的页面（同一路径下别的 hash 路由、别的记录也算）就重新打开起始页面
      const reopen = opts.fresh || start.adjusted === 'given' || (start.adjusted === 'open-tab' && old.url !== start.url);
      const away = PR_EXPORTER.pageKey(old.url) !== PR_EXPORTER.pageKey(b.recording.startUrl);
      if (reopen || away) start = await viaSource(old.id, item, b, start, deadline);
      if (capture) startCapture(old.id, start.left); // 还在来源页上：不让来源页的请求混进来，跳过去之后的页面照常抓
      // 默认不刷新（最快）；fresh: true 时回到起始页面重新加载（含 hash SPA 同文档时显式 reload），从干净的页面状态开始
      if (start.left) { // 去来源页找过链接，标签页已经不在原来的页面上了
        navigated = await navigateTab(old.id, start.url);
        openedStart = true;
      } else if (reopen) {
        const sameDoc = sameSitePath(old.url, start.url) && (() => { try { return new URL(old.url).search === new URL(start.url).search; } catch (e) { return false; } })();
        if (old.url !== start.url) navigated = await navigateTab(old.id, start.url);
        if (sameDoc) navigated = (await navigateTab(old.id, '')) || navigated;
        openedStart = true;
      } else if (away) {
        navigated = await navigateTab(old.id, start.url);
        openedStart = true;
      }
      if (opts.active) await chrome.tabs.update(old.id, { active: true });
      picked = { tabId: old.id, created: false };
      await rememberTab('run:' + item.id, old.id, b.recording.startUrl, true);
    } else {
      // 先开空白页、打开抓包，再跳到起始页面：页面一加载发的请求也能抓到（要先去来源页找链接时也先开空白页）
      const blank = (capture || !!sourceOf(item, b, start)) && !opts.tabId;
      picked = await pickTab(blank ? 'about:blank' : start.url, { ...opts, reuseTab: false });
      runningTabs.add(picked.tabId); // 新开的标签页立刻占上，免得导航期间被接口调用选走
      locked = picked.tabId;
      if (blank && picked.created) start = await viaSource(picked.tabId, item, b, start, deadline);
      if (capture) startCapture(picked.tabId, start.left);
      if (blank && picked.created) navigated = await navigateTab(picked.tabId, start.url);
      openedStart = !!picked.created;
      if (reuse) await rememberTab('run:' + item.id, picked.tabId, b.recording.startUrl);
    }
  } catch (e) {
    stopNavWatch();
    if (locked) runningTabs.delete(locked);
    if (picked) stopCapture(picked.tabId);
    if (locked) stopCapture(locked);
    if (picked && picked.created) chrome.tabs.remove(picked.tabId).catch(() => {}); // 没准备好的新标签页不留
    throw e;
  }
  const { tabId, created } = picked;
  const runId = uid();
  runningTabs.add(tabId);
  const kids = { root: tabId, list: [], at: new Map(), used: new Map(), entered: new Set() }; // 这次回放里新开的标签页（按打开顺序），见 chrome.tabs.onCreated
  // 真实输入：连上调试接口后，页面里的点击、输入、按键都由浏览器真实产生；连不上就用合成事件
  // 这次回放允许设进文件框的文件：上传参数里给的路径（| 分隔）；没传这个参数就是用户在这台电脑的弹窗里给它存的默认路径
  // （默认路径只留在本机：导出、共享、导入、恢复备份时都会去掉，别人给的录制里带不进来）
  const uploadFiles = uploadWhitelist(b, opts.params);
  const wantReal = (await load().catch(() => ({ settings: {} }))).settings.realInput !== false && opts.realInput !== false;
  let real = false;
  // 按所在框架把步骤切成几段：顶层页面的连续步骤一段，同一个 iframe 里的连续步骤一段，依次在对应框架里执行
  // 录制时在新开的标签页里做的步骤（tab: k）单独成段，到这次回放新开的对应标签页里做
  const segs = [];
  b.recording.steps.forEach((s, i) => {
    const key = `${s.tab || 0}|${s.frame ? s.frame.url : ''}`;
    const last = segs[segs.length - 1];
    if (last && last.key === key) { last.to = i + 1; last.allOptional = last.allOptional && !!s.optional; }
    else segs.push({ key, tab: s.tab || 0, frame: s.frame || null, from: i, to: i + 1, allOptional: !!s.optional });
  });
  const total = { ok: true, total: b.recording.steps.length, completed: 0, extracted: {}, responses: [], log: [], input: 'synthetic', tab: Object.assign({ id: tabId, reused: !created }, created && why.reason ? { newBecause: why.reason } : {}) };
  let skip = false; // 可选步骤组的跳过状态，跨段传递
  if (calibrateNames && calibrateNames.length) config.calibrate = calibrateNames;
  const verdicts = {}; // 各段校准结果汇总：有一段对不上就是对不上，有一段没看清就不算校准过
  const details = [];
  try {
    replayKids.set(runId, kids);
    // 连调试接口放在 try 里：之后任何异常都会在 finally 里断开
    real = wantReal ? await attachReal(tabId, runId, uploadFiles, recordedDialogs(b)) : false;
    config.realInput = real;
    if (real && segs.some((seg) => !seg.frame)) total.input = 'real';
    for (let si = 0; si < segs.length; si++) {
      const seg = segs[si];
      if (si > 0) await sleep(config.stepDelay || 400);
      const key = runId + '.' + si; // 断点按“这次回放的第几段”归档，避免上一段迟到的断点混进来
      activeRuns.add(key);
      let r;
      let segTab = tabId;
      let segCfg = config;
      let segRun = seg;
      if (seg.tab) {
        const kid = await kidTab(kids, seg.tab, b.recording.steps[seg.from], deadline);
        if (!kid || kid.ambiguous) {
          total.ok = false;
          total.error = kid ? `第 ${seg.from + 1} 步录制时是在前面的操作新开的标签页里做的，这次同时有 ${kid.ambiguous} 个新开的标签页，分不清是哪个，没往下做（别在回放用的标签页里点开别的页面）`
            : `第 ${seg.from + 1} 步录制时是在前面的操作新开的标签页里做的，这次等了 ${KID_WAIT / 1000} 秒没有新标签页打开（页面可能改成在当前标签页打开，或者弹出窗口被浏览器拦了）`;
          break;
        }
        segTab = kid.id;
        // 第一次到这个新标签页：开头的「打开页面」是站点自己打开、跳转的（auth?ticket=一次性票据 → 账单页），不照录制时的地址再打开。
        // 中间的跳转在同一站点就算走过了；最后一个要和现在的页面对上（同一路径）才算到了，对不上交给回放引擎按地址去
        const steps = b.recording.steps;
        let k = seg.from;
        if (!kids.entered.has(seg.tab)) {
          kids.entered.add(seg.tab);
          const isNav = (x) => x && (x.type === 'navigate' || x.type === 'url');
          while (k < seg.to && isNav(steps[k]) && siteOf(kid.url) && siteOf(kid.url) === siteOf(steps[k].url)
            && (isNav(steps[k + 1]) && k + 1 < seg.to ? true : pathKey(kid.url) === pathKey(steps[k].url))) {
            total.log.push({ step: k + 1, desc: steps[k].desc, ok: true, tab: seg.tab, opened: PR_EXPORTER.maskUrl(kid.url, true) });
            k++;
          }
        }
        total.completed = k;
        if (k >= seg.to) continue;
        segRun = Object.assign({}, seg, { from: k });
        if (wantReal && !realTabs.has(segTab)) await attachReal(segTab, runId, uploadFiles, recordedDialogs(b));
        segCfg = Object.assign({}, config, { realInput: !!(realTabs.get(segTab) && realTabs.get(segTab).runId === runId) });
        if (segCfg.realInput && !segRun.frame) total.input = 'real';
      }
      try {
        r = await runSegment(segTab, key, b, params, apiParams, segCfg, segRun, si === 0 && (created || navigated) ? b.recording.startUrl : null, skip, deadline);
      } catch (e) {
        // 超时、页面一直没准备好：把这一段已经做完的步骤（最新断点）带回去，AI 才知道提交类的步骤做没做
        const prog = replayProgress.get(key);
        total.ok = false;
        total.unknown = true;
        total.error = `${(e && e.message) || e}${prog ? `（已经做完第 ${prog.i} 步，之后的结果未知）` : ''}`;
        if (prog) {
          Object.assign(total.extracted, prog.extracted || {});
          total.responses.push(...(prog.responses || []));
          total.log.push(...(prog.log || []));
          total.completed = prog.i;
        }
        break;
      }
      skip = !!r.skip;
      Object.assign(total.extracted, r.extracted || {});
      total.responses.push(...(r.responses || []));
      total.log.push(...(r.log || []));
      if (r.dialogs) total.dialogs = (total.dialogs || []).concat(r.dialogs);
      if (r.warnings) total.warnings = (total.warnings || []).concat(r.warnings);
      if (r.calibration) details.push(...(r.calibration.details || []));
      total.completed = r.completed;
      if (!r.ok) {
        total.ok = false;
        total.error = r.error;
        break;
      }
    }
    if (calibrateNames && calibrateNames.length) {
      // 每个参数：直接请求会调的接口里引用它的每个字段都在页面回放里看到、且一致才算 ok；有一处不一致就是 mismatch。
      // 页面回放全部成功才拿来校准（失败的回放里页面发的值不可信）
      for (const n of calibrateNames) {
        const need = (required && required[n]) || [];
        const needApis = new Set(need.map((f) => f.slice(0, f.lastIndexOf(' '))));
        // 只看直接请求会调的接口（可选接口、不可重放接口上的对不上不影响直接请求）；
        // extra = 这些接口里没关联参数、页面却也改了的字段（直接请求改不了它）
        const seen = details.filter((d) => (d.params || []).includes(n) && (need.includes(`${d.api} ${d.field}`) || (d.extra && needApis.has(d.api))));
        if (seen.some((d) => d.result === 'mismatch')) verdicts[n] = 'mismatch';
        else if (need.length && need.every((f) => seen.some((d) => `${d.api} ${d.field}` === f && d.result === 'ok'))) verdicts[n] = 'ok';
        else verdicts[n] = 'unknown';
      }
      total.calibration = { params: total.ok ? verdicts : Object.fromEntries(calibrateNames.map((n) => [n, 'unknown'])), details: details.slice(0, 40) };
    }
    const l1 = total.log.find((l) => l && l.step === 1);
    if (start.adjusted && start.adjusted !== 'open-tab' && openedStart) {
      // 日志第 1 步写的是录制时的地址，补上实际打开的地址，免得误导
      // 新地址里的令牌不给出来，只说带了哪些
      const shown = PR_EXPORTER.maskUrl(PR_EXPORTER.stripDynamic(start.url).url, true);
      const fresh = PR_EXPORTER.stripDynamic(start.url).removed.join('、');
      const how = start.adjusted === 'source-link' ? `${shown}，带 ${PR_EXPORTER.maskUrl(start.from, true)} 上的链接里新的 ${fresh}`
        : start.adjusted === 'given' ? `${shown}，带调用时传的 start_url 里的 ${fresh || '参数'}` : `${shown}，已去掉 ${start.removed.join('、')}`;
      if (l1 && typeof l1.desc === 'string' && l1.desc.startsWith('打开页面')) l1.desc += `（实际打开：${how}）`;
    }
    if (start.adjusted === 'stripped' && openedStart) {
      // 去掉过期参数打开后，第 2 步及以后才失败：页面多半因令牌过期没给出正常内容，不是页面改版
      // 只有起始页面本身返回 401/403/404/410 才加提示；拿不到状态码就不加
      let k = navSeen.findIndex((x) => x.url === start.url.split('#')[0]);
      while (k >= 0 && k < navSeen.length - 1 && navSeen[k].status >= 300 && navSeen[k].status < 400) k++;
      const st = k >= 0 ? navSeen[k].status : 0;
      if (!total.ok && total.error && l1 && l1.ok && [401, 403, 404, 410].includes(st)) {
        total.error += `。提示：起始地址里会过期的参数（${start.removed.join('、')}）已去掉再打开，但页面拒绝了请求；如果这个页面必须带有效令牌才能打开，请先在浏览器里打开带新令牌的同一页面再回放，或者调用时用 start_url 传新地址（该页面返回了 HTTP ${st}）`;
      }
    }
    if (start.adjusted && openedStart) {
      total.startPage = { how: START_HOW[start.adjusted], removed: start.removed };
      if (start.source && start.adjusted === 'stripped') total.startPage.source = `录制时的来源页 ${PR_EXPORTER.maskUrl(start.source, true)} 上没找到指向这个页面的链接`;
    }
    // 只是去掉参数打开的才提醒：用了站点新发的地址（来源页的链接、start_url、开着的页面）还被跳走，是站点正常的跳转
    const moved = start.adjusted === 'stripped' && total.log.find((l) => l && l.step === 1 && l.redirected);
    if (moved) {
      const from = b.recording.entry && b.recording.entry.from;
      total.warnings = (total.warnings || []).concat(`起始地址带会过期的参数（${start.removed.join('、')}），打开后跳到了 ${PR_EXPORTER.maskUrl(moved.redirected, true)}：可能参数过期或登录失效。可以调用时用 start_url 传带新令牌的地址；${from ? `这个页面录制时是从 ${PR_EXPORTER.maskUrl(from, true)} 打开的，也可以从那里开始重新录制（把点进来的那一步也录进去）` : '也可以从站点首页开始重新录制，把点进这个页面的那一步也录进去'}`);
    }
    for (const l of total.log) if (l && typeof l.redirected === 'string') l.redirected = PR_EXPORTER.maskUrl(l.redirected, true);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    total.finalUrl = PR_EXPORTER.maskUrl(tab?.url || '', true);
    total.responses = total.responses.map((r) => ({ ...r, url: PR_EXPORTER.maskUrl(r.url, true), data: PR_EXPORTER.maskDeep(r.data, true) }));
    total.recording = b.name;
    const cap = captures.get(tabId);
    if (cap) {
      // 等某个接口（只让页面自己发、页面一打开就发的那个）：页面加载完之后才异步发的也等到，最多 10 秒
      if (typeof opts.waitCapture === 'function') {
        const until = Math.min(deadline, Date.now() + 10000);
        while (Date.now() < until && !cap.list.some(opts.waitCapture)) await sleep(300);
      }
      await drainCapture(cap);
      total.network = cap.list.slice().sort((x, y) => x.ts - y.ts);
    }
    // 页面操作都做完了，可这条脚本要取的接口（有说明、不是无关的、查询类的）一个都没抓到，页面上也没提取到内容：不算成功，明说
    // （点了新开标签页的链接、页面换了接口、数据没加载出来都会这样；让页面自己发某个接口时由 triggerApi 自己判断）
    if (opts.dataCheck !== false) checkData(b, total);
    return total;
  } finally {
    stopNavWatch();
    if (realTabs.has(tabId) && realTabs.get(tabId).runId === runId) {
      const st = await detachReal(tabId);
      if (st && st.dialogs.length) total.dialogs = (total.dialogs || []).concat(st.dialogs);
    }
    stopCapture(tabId);
    runningTabs.delete(tabId);
    for (const k of [...activeRuns]) if (k.startsWith(runId + '.')) { activeRuns.delete(k); replayProgress.delete(k); }
    if (created && !keep) chrome.tabs.remove(tabId).catch(() => {});
    else if (reuse) {
      await releaseTab('run:' + item.id, tabId, b.recording.startUrl);
    }
    // 这次回放新开的标签页：抓完了就关掉（keepTab 时留着）。回放跑在用户指定的标签页里时，只关回放用到的
    // （用户自己在那一页点开的不动）
    replayKids.delete(runId);
    const usedKids = new Set(kids.used.values());
    for (const id of kids.list) {
      if (realTabs.has(id) && realTabs.get(id).runId === runId) {
        const st = await detachReal(id);
        if (st && st.dialogs.length) total.dialogs = (total.dialogs || []).concat(st.dialogs);
      }
      stopCapture(id);
      runningTabs.delete(id);
      if (!opts.keepTab && (usedKids.has(id) || !opts.tabId)) chrome.tabs.remove(id).catch(() => {});
    }
  }
}
function checkData(b, total) {
  if (!total.ok || !total.network || total.network.length >= CAPTURE_MAX || Object.keys(total.extracted || {}).length) return; // 抓满了说不准
  const steps = b.recording.steps || [];
  const byAction = (a) => a.newTab || (a.triggeredBy || []).some((n) => steps[n - 1] && steps[n - 1].type !== 'navigate' && steps[n - 1].type !== 'url');
  // 只看操作之后（点查询、新开的页面里）才发的、页面钩子抓得到的查询接口：页面一打开就发的初始化接口，复用开着的页面时本来就不会再发；
  // 下载、JSONP、浏览器层面补记的抓包里没有
  const want = (b.recording.apis || []).filter((a) => !a.ignore && (a.title || a.description) && !PR_EXPORTER.sideEffectApi(a.name)
    && !a.download && !a.jsonp && (!a.via || a.via === 'fetch' || a.via === 'xhr') && byAction(a));
  // 只算成功拿到的（HTTP 2xx、没报错）
  const okRes = (x) => !x.error && Number(x.status) >= 200 && Number(x.status) < 300;
  const seen = (a) => (total.responses || []).some((x) => x.api === a.name && okRes(x)) || total.network.some((x) => x.method === a.method && apiUrlOk(a, x.url) && (x.op || '') === (a.op || '') && okRes(x));
  if (!want.length || want.some(seen)) return;
  total.ok = false;
  total.noData = want.slice(0, 8).map((a) => a.fn || a.name);
  total.error = `页面操作都做完了（${total.completed}/${total.total} 步），但没抓到这条脚本要取数据的接口（${want.slice(0, 3).map((a) => a.title || a.fn || a.name).join('、')}${want.length > 3 ? ' 等' : ''}）：页面可能没加载出数据、换了接口，或者数据在没录到的页面里。操作已经做过了，提交类的不要因此重做`;
}
// 同一个页面（不比查询参数）：源 + 路径 + hash 路由
const pathKey = (u) => { try { const x = new URL(u); return x.origin + x.pathname + x.hash.split('?')[0]; } catch (e) { return ''; } };
// 回放中新开的标签页：runId → { root, list（按打开顺序）, used（录制时的第几个 → 这次的标签页）, entered（到过的） }
const replayKids = new Map();
const KID_WAIT = 20000;
// 录制时的第 k 个新标签页对应这次回放新开的哪个：按打开顺序取还没用过的，和这一步的页面同一站点的优先（多弹了个别的页面也不会认错）。
// 第一次出现候选后再等 1.5 秒看还有没有别的：同时冒出几个同站点的（用户在回放的标签页里也点开了一个）就分不清，返回 { ambiguous: 个数 }。
// 等它加载完，返回 chrome.tabs 的标签页；等不到返回 null。等待都算在 KID_WAIT 和回放剩下的时间里
async function kidTab(kids, k, step, deadline) {
  const want = step && typeof step.url === 'string' ? siteOf(step.url) : '';
  const until = Math.min(deadline, Date.now() + KID_WAIT);
  let firstSeen = 0;
  while (Date.now() < until) {
    let id = kids.used.get(k);
    if (id != null && !(await chrome.tabs.get(id).catch(() => null))) { kids.used.delete(k); id = null; } // 被关掉了：重新找
    if (id == null) {
      const taken = new Set(kids.used.values());
      const free = [];
      for (const x of kids.list) {
        if (taken.has(x)) continue;
        const t = await chrome.tabs.get(x).catch(() => null);
        if (t && /^https?:/i.test(t.pendingUrl || t.url || '')) free.push(t); // 还是空白页（about:blank）的先不认，等它跳过去
      }
      if (free.length && !firstSeen) firstSeen = Date.now();
      const settled = firstSeen && (Date.now() - firstSeen >= 1500 || Date.now() + 300 >= until);
      if (settled) {
        const same = want ? free.filter((t) => siteOf(t.pendingUrl || t.url || '') === want) : [];
        if (same.length > 1) return { ambiguous: same.length };
        let hit = same[0] || null;
        if (!hit && (!want || Date.now() - firstSeen > 5000)) {
          if (free.length > 1) return { ambiguous: free.length };
          hit = free[0] || null;
        }
        if (hit) { id = hit.id; kids.used.set(k, id); }
      }
    }
    if (id != null) {
      await waitTabComplete(id, Math.max(50, until - Date.now())).catch(() => {});
      const t = await chrome.tabs.get(id).catch(() => null);
      if (t) return t;
      kids.used.delete(k); // 等的时候被关了：剩下的时间里接着找
      continue;
    }
    await sleep(300);
  }
  return null;
}
// ---------- 回放期间全量抓包 ----------
// 回放标签页里所有框架（包括整页跳转后的新页面、跨域 iframe）发出的 fetch / XHR 及返回，
// 由录制用的 hook.js / recorder.js 抓下来送到这里（它们在页面一开始加载时就注入，页面加载时的请求也能抓到）
const captures = new Map(); // tabId → { list, bytes }
const CAPTURE_MAX = 300;
const CAPTURE_BYTES = 8 * 1024 * 1024;
// quiet：只记下要抓，不通知当前页面（马上要离开的页面）；之后打开的页面加载时自己会来问
function startCapture(tabId, quiet) {
  if (!captures.has(tabId)) captures.set(tabId, { list: [], bytes: 0 });
  if (!quiet) chrome.tabs.sendMessage(tabId, { type: 'capture', on: true }).catch(() => {});
}
// 最后一步发出的请求可能还没返回：等到 1 秒内没有新请求进来（最多 5 秒）再收
async function drainCapture(cap) {
  const end = Date.now() + 5000;
  let n = -1;
  let quietSince = Date.now();
  while (Date.now() < end) {
    if (cap.list.length !== n) { n = cap.list.length; quietSince = Date.now(); }
    if (Date.now() - quietSince >= 1000) break;
    await sleep(200);
  }
}
function stopCapture(tabId) {
  if (captures.delete(tabId)) chrome.tabs.sendMessage(tabId, { type: 'capture', on: false }).catch(() => {});
}
function addCapture(cap, ev, sender) {
  ev = PR_EXPORTER.exportRequest(ev, {});
  if (cap.list.length >= CAPTURE_MAX) return;
  const rb = ev.responseBody;
  let data = rb ? (rb.value !== undefined ? rb.value : null) : null;
  const size = data == null ? 0 : (typeof data === 'string' ? data.length : JSON.stringify(data).length);
  if (cap.bytes + size > CAPTURE_BYTES) data = '(总量过大，已省略)';
  else cap.bytes += size;
  const tab = cap.kids && sender.tab ? cap.kids.indexOf(sender.tab.id) + 1 : 0; // 回放中新开的第几个标签页里发的
  const op = PR_EXPORTER.opOf(ev.requestBody); // 网关式接口请求体里的操作（同一地址不同操作是不同接口）
  cap.list.push({
    ts: ev.ts, method: ev.method, url: ev.url, op: op || undefined, status: ev.status, error: ev.error,
    frame: sender.frameId ? PR_EXPORTER.maskUrl(sender.url, true) : undefined, tab: tab || undefined, type: rb ? rb.type : null, truncated: !!(rb && rb.truncated), data,
  });
}
// 要打开的页面地址带会过期的参数（令牌、签名、票据、时间戳、录制时打了码的）：先找浏览器里开着的同一页面，
// 用它现在的地址（参数是站点新发的）；没有就去掉这些参数再打开，让站点自己重新发。返回 { url, adjusted?, removed? }
async function liveUrlOf(url) {
  const { url: stripped, removed } = PR_EXPORTER.stripDynamic(url || '');
  if (!removed.length) return { url };
  const key = PR_EXPORTER.pageKey(url);
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).catch(() => []);
  // 扩展自己留着复用的标签页不算（上面可能还是录制时的旧参数）；只认用户自己开着、地址里带着这类参数的
  // （不带的和去掉参数打开一样，还会挡掉后面去来源页找链接）
  const ours = new Set(Object.values(await ourTabs()).map((x) => x && x.tabId));
  const open = tabs.find((t) => t.url && !t.incognito && !ours.has(t.id) && !retryTabs.has(t.id) && PR_EXPORTER.hasDynamic(t.url) && PR_EXPORTER.pageKey(t.url) === key);
  if (open) return { url: open.url, adjusted: 'open-tab', removed };
  return { url: stripped, adjusted: 'stripped', removed };
}
const START_HOW = {
  given: '用了调用时传的 start_url',
  'open-tab': '用了开着的同一页面现在的地址',
  'source-link': '从录制时的来源页上找到指向这个页面的链接，用它现在的地址打开',
  stripped: '去掉了会过期的参数再打开',
  'start-page': '录制时的主页面地址里带着过期的登录会话，改从录制的起始页打开',
};
// 调用时传的起始页面新地址（start_url）：只认 http(s)、和要打开的页面是同一页面的（去掉会过期的参数后一致），不能拿来打开别的页面
function webUrl(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) && !u.username && !u.password; } catch (e) { return false; }
}
function givenStart(url, page) {
  if (typeof url !== 'string' || !webUrl(url)) return null;
  // Google 的页面换个登录账号（/u/4/app、?authuser=4）也算同一页面：同一条脚本可以换号跑
  const a = PR_EXPORTER.withoutAccount(url);
  const b = PR_EXPORTER.withoutAccount(page || '');
  if (PR_EXPORTER.pageKey(a) !== PR_EXPORTER.pageKey(b)) return null;
  // 同一页面的判断不管末尾的 /、hash 里第二个 ? 之后的部分；拿来放行调用方给的地址要严一些
  try {
    const x = new URL(a);
    const y = new URL(b);
    if (x.pathname !== y.pathname || x.hash.split('?')[0] !== y.hash.split('?')[0] || x.hash.split('?').length > 2) return null;
  } catch (e) { return null; }
  return { url, adjusted: 'given', removed: PR_EXPORTER.stripDynamic(page || '').removed };
}
// 只能去掉参数打开时，录制时记下的来源页（从哪个页面点进来的）。只认同一站点的：别的站点的页面可以放一个指向这里、
// 却带着它自己令牌的链接（跨站时上一页一般也只记得到对方首页，本来就找不到）。最近找过没找到的，一小时内不再找（省掉多开一次页面）
const sourceMiss = new Map(); // 录制 id + 页面 → 没找到的时间
function sourceOf(item, b, start) {
  const from = b.recording.entry && b.recording.entry.from;
  if (start.adjusted !== 'stripped' || typeof from !== 'string' || !webUrl(from)) return '';
  if (siteOf(from) !== siteOf(b.recording.startUrl)) return '';
  // 导入的录制包里的来源页别人能随便填：只认和起始页面同源的；打开就会改数据的地址（退出登录、删除……）都不去
  try {
    if (item.imported && new URL(from).origin !== new URL(b.recording.startUrl).origin) return '';
    // 路径、查询参数、hash 路由里有 logout、delete 这类词的不去（解码后看，%6C%6Fgout 也认得出；
    // GBK 编码的参数解不出来就看原串）
    const u = new URL(from);
    const raw = (u.pathname + '/' + u.search + '/' + u.hash).replace(/[?#&=+]/g, '/');
    let text = raw;
    try { text = decodeURIComponent(raw); } catch (e) { /* 不是 UTF-8 编码 */ }
    if (PR_EXPORTER.writeApi('GET', text) || PR_EXPORTER.writeApi('GET', raw)) return '';
  } catch (e) { return ''; }
  if (Date.now() - (sourceMiss.get(item.id + ' ' + PR_EXPORTER.pageKey(b.recording.startUrl)) || 0) < 3600000) return '';
  return from;
}
// 让标签页打开 url（url 为空就是刷新），等它离开原来的页面（update 返回时可能还没开始加载，这时注入的脚本会落在旧页面上），
// 最多 3 秒。返回是否看到它离开了
async function navigateTab(tabId, url) {
  // 页面从缓存里瞬间加载完时，轮询可能一次都看不到 loading：同时听标签页开始加载的事件
  let started = false;
  const seen = (id, info) => { if (id === tabId && (info.status === 'loading' || info.url)) started = true; };
  chrome.tabs.onUpdated?.addListener(seen);
  try {
    const before = await chrome.tabs.get(tabId).catch(() => null);
    if (url) await chrome.tabs.update(tabId, { url });
    else await chrome.tabs.reload(tabId);
    for (let k = 0; k < 15; k++) {
      if (started) return true;
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || t.status !== 'complete' || !before || t.url !== before.url) return true;
      await sleep(200);
    }
    return started;
  } finally { chrome.tabs.onUpdated?.removeListener(seen); }
}
// 页面上所有链接的地址，和这个框架的源（注入页面执行，不能引用外部变量）
function pageLinks() {
  return { origin: location.origin, links: Array.from(document.querySelectorAll('a[href], area[href]'), (a) => a.href).filter((h) => typeof h === 'string').slice(0, 3000) };
}
// 先在这个标签页打开来源页，找指向起始页面、带着会过期参数的链接（去掉这些参数后一致），用它现在的地址：参数是站点刚发的。
// 不带这些参数的链接和去掉参数打开一样，不算。找不到照旧去掉参数打开。left：标签页已经离开原来的页面（调用方要重新打开起始页面）
async function viaSource(tabId, item, b, start, deadline, wait = 6000) {
  const from = sourceOf(item, b, start);
  if (!from) return start;
  const want = PR_EXPORTER.pageKey(b.recording.startUrl);
  let looked = false; // 来源页打开了、也等满了时间还没找到，才记下“没找到”（超时、标签页被关不算）
  let scanned = false; // 成功取到过来源页（同源框架）的链接
  const origin = new URL(from).origin;
  try {
    await navigateTab(tabId, from);
    await waitTabComplete(tabId, Math.max(1000, Math.min(20000, deadline - Date.now())));
    // 被跳到别的源上了（登录页、别的站）：那里的链接不认
    const at = await chrome.tabs.get(tabId);
    if (!webUrl(at.url) || new URL(at.url).origin !== origin) throw new Error('来源页被跳走了');
    // 链接可能是页面加载完后才渲染出来的：最多再等 6 秒
    const full = deadline - Date.now() >= wait; // 时间够等满
    const end = Math.min(deadline, Date.now() + wait);
    for (;;) {
      // 只看和来源页同源的框架（广告之类别的源的 iframe 里的链接别人能随便放）
      const r = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageLinks }).catch(() => []);
      const mine = (r || []).filter((x) => x && x.result && x.result.origin === origin);
      if (mine.length) scanned = true;
      const href = mine.flatMap((x) => (Array.isArray(x.result.links) ? x.result.links : []))
        .find((h) => webUrl(h) && PR_EXPORTER.hasDynamic(h) && PR_EXPORTER.pageKey(h) === want);
      if (href) {
        sourceMiss.delete(item.id + ' ' + want);
        return { url: href, adjusted: 'source-link', removed: start.removed, from, left: true };
      }
      if (Date.now() >= end) break;
      await sleep(500);
    }
    // 等满了、真的扫到过来源页、来源页也还好好开着（中途被关、注入不了脚本、被跳到同源的登录页，都不算没找到）
    const now = await chrome.tabs.get(tabId).catch(() => null);
    looked = full && scanned && !!now && now.status === 'complete' && webUrl(now.url) && PR_EXPORTER.pageKey(now.url) === PR_EXPORTER.pageKey(from);
  } catch (e) { looked = false; /* 来源页打不开：照旧去掉参数打开 */ }
  if (looked) sourceMiss.set(item.id + ' ' + want, Date.now());
  return Object.assign({}, start, { source: from, left: true });
}
// 复用的标签页还在同一个站点同一个路径上，就不用重新打开
function sameSitePath(a, b) {
  try { const x = new URL(a); const y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch (e) { return false; }
}
const runningTabs = new Set(); // 同一个标签页同时只跑一个回放
const activeRuns = new Set();  // 正在进行的回放段，只接收它们回传的断点
async function runSegment(tabId, runId, b, params, apiParams, config, seg, opened, skip, deadline) {
  // 整段都是可选步骤（比如只在未登录时出现的登录 iframe）：iframe 不在就整段跳过
  if (seg.frame && seg.allOptional) {
    await waitTabComplete(tabId);
    const found = await findFrame(tabId, seg.frame.url, config.optionalTimeout || 3000).then(() => true, () => false);
    if (!found) {
      const steps = b.recording.steps.slice(seg.from, seg.to);
      return { ok: true, skip: true, completed: seg.to, extracted: {}, responses: [], log: steps.map((s, k) => ({ step: seg.from + k + 1, desc: s.desc, ok: true, skipped: true, reason: '页面里没有这个 iframe' })) };
    }
  }
  let lastErr = null;
  for (let round = 0; round < 20 && Date.now() < deadline; round++) {
    let resume = null;
    if (round > 0) {
      await sleep(800);
      // 整页跳转后：以页面回传的最新断点为准。最后一步引起的跳转，这一段其实已经做完了
      resume = replayProgress.get(runId) || null;
      if (resume && resume.i >= seg.to) {
        return { ok: true, skip: !!resume.skip, completed: resume.i, extracted: resume.extracted || {}, responses: resume.responses || [], log: resume.log || [] };
      }
      if (resume && resume.i < seg.from) resume = null;
    }
    await waitTabComplete(tabId);
    try {
      const frameId = seg.frame ? await findFrame(tabId, seg.frame.url, Math.min(20000, deadline - Date.now())) : 0;
      const docId = await injectRuntime(tabId, frameId);
      const r = await execReplay(tabId, frameId, docId, runId, [b.recording, params, apiParams, config, round === 0 ? seg.from : null, round === 0 ? opened : null, { from: seg.from, to: seg.to }, resume, skip], deadline);
      const result = r.navigated ? null : r.result;
      if (result && typeof result === 'object' && 'ok' in result && !result.navigating) return result;
    } catch (e) {
      lastErr = e; // 整页跳转会中断当前执行，下一轮从断点继续
    }
  }
  throw new Error(`第 ${seg.from + 1}～${seg.to} 步执行未完成：${(lastErr && lastErr.message) || '超时'}`);
}
// 单页应用的同一个路由：源、路径、# 后面的路由（#/list）都一样，不比参数
function sameRoute(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const route = (u) => u.hash.split('?')[0];
    return x.origin === y.origin && x.pathname === y.pathname && route(x).startsWith('#/') && route(x) === route(y);
  } catch (e) { return false; }
}
const freshTabs = new Map(); // 接口所在的源 → 因为旧页登录过期新开的那页 { tabId, findFrame, url }
const opening = new Map(); // 正在第一次打开页面的源 → { page, done: 打开好了是 null，没成是 { error, login } }
const switching = new Map(); // 正在换页重试的源 → 几个调用在排
const freshFailed = new Map(); // 接口所在的源 → 最近一次新开一页也没成：{ at, error（不是没登录、是没等到 iframe 的才有） }
async function callApi(item, api, args, opts) {
  opts = opts || {};
  const began = Date.now();
  const b = buildItem(item).bundle;
  const a = byName(b.recording.apis, String(api == null ? '' : api), (x) => [x.name, x.fn], '接口', (x) => !PR_EXPORTER.sideEffectApi(x.name));
  if (!a) throw new Error(`「${b.name}」中没有接口 ${api}。可用：${b.recording.apis.map((x) => x.fn + ' (' + x.name + ')').join(', ')}`);
  // 带页面每次现算反爬串的接口：旧值发出去必被风控拒，也不拿页面上采来的值伪造，只让页面自己发
  if ((a.pageGenerated || []).length && !opts.noTrigger) return triggerApi(item, b, a, args, opts);
  // 在“发出这个接口的页面”里调用：iframe 里的接口在那个 iframe 的页面里调；跨域接口也照页面当初的方式发
  // （带着浏览器的 Cookie、登录态，不额外跨域）
  const ctxUrl = a.pageUrl || b.recording.startUrl;
  if (item.imported && !pageVisited(b, ctxUrl)) {
    return { ok: false, rejected: true, notSent: true, api: a.name,
      error: `这是导入的录制，接口 ${a.name} 记的页面 ${PR_EXPORTER.maskUrl(ctxUrl, true)} 不在这条录制打开过的网站里，不直接请求（可能是被改过的录制包）。要用就 run_recording mode="ui" 回放页面操作，由页面自己发` };
  }
  let ctx = '';
  let siteOrigin = '';
  try { ctx = new URL(ctxUrl).origin; siteOrigin = new URL(b.recording.startUrl).origin; } catch (e) { /* ignore */ }
  // 没有开着的页面、要打开一个时打开哪个地址：iframe 里的接口打开嵌着它的主页面（iframe 地址里的令牌由主页面现发，
  // 直接打开录制时的 iframe 地址多半已经过期），再在里面找这个 iframe；地址带会过期的参数时见 liveUrlOf
  // 主页面地址来自录制数据（导入的录制包不可信）：只认 http(s)、和录制的起始页面或接口页面同一站点的
  const hostUrl = typeof a.hostUrl === 'string' && /^https?:\/\//i.test(a.hostUrl) && [siteOf(ctxUrl), siteOf(b.recording.startUrl)].includes(siteOf(a.hostUrl)) ? a.hostUrl : null;
  // 主页面地址里藏着录制时的登录会话（马帮 goPublish 的 base64 参数）：打开就是过期的页面，改开录制的起始页
  const page = hostUrl || ctxUrl;
  const start = b.recording.startUrl;
  // 接口页面本身就是顶层页的，起始页得在同一个源上才能换（在别的源里发就成了跨域请求）
  // （起始页也藏着会话的照样换：主页面地址入库时打过码，起始页留着原地址，当天重放还能用）
  const swapped = PR_EXPORTER.encodedSession(page) && webUrl(start) && (hostUrl ? siteOf(start) === siteOf(page) : start.startsWith(ctx + '/'));
  const toOpen = swapped ? start : page;
  // 打开的是主页面，要在里面找 iframe（起始页自己就在接口的源上时不用找）
  const findFrame = !!hostUrl && !(swapped && start.startsWith(ctx + '/'));
  let opened = null;
  const given = givenStart(opts.startUrl, page) || (swapped ? givenStart(opts.startUrl, toOpen) : null);
  const openUrl = async () => opened || (opened = given || Object.assign(await liveUrlOf(toOpen), swapped && !PR_EXPORTER.encodedSession(start) ? { adjusted: 'start-page' } : {}));
  const url = given ? given.url : PR_EXPORTER.stripDynamic(toOpen).url;
  // 打开的地址自己就藏着录制时的登录会话：没登录多半是它过期了，重新登录也换不掉，不能只叫用户去登录
  const needLogin = (r, why) => Object.assign(r, PR_EXPORTER.encodedSession(url)
    ? { error: `${r.error}。${why}：起始页地址里带着录制时的登录会话，多半已经过期，重新登录也换不掉。请先在浏览器里打开这个页面再调，或者从站点首页开始重新录一遍` }
    : { needLogin: true, error: `${r.error}。${why}，请在浏览器里登录后再试` });
  const deadline = opts.deadline || Date.now() + (opts.timeout || 90000);
  // 默认复用：先找上次为这个页面源开的接口调用标签页，再找其他开着的页面（包括 iframe）；都没有才新开一个并留着。
  // reuseTab: false 时用全新标签页，默认用完关掉（keepTab: true 保留）
  const reuse = !opts.tabId && opts.reuseTab !== false;
  const keep = opts.keepTab !== undefined ? !!opts.keepTab : reuse;
  let target = null;
  if (opts.tabId) {
    const f = (await listFrames(opts.tabId)).find((x) => x.url.startsWith(ctx + '/'));
    target = { tabId: opts.tabId, frameId: f ? f.frameId : 0 };
  } else if (reuse) {
    const choose = async () => {
      // 扩展开过的同站点标签页：页面（或其中某个 iframe）就在这个源上直接用。不在了（用户切到了别的页面）就不碰它，另找或另开一页
      const kept = await reusedTab('call:' + ctx, ctxUrl, null, true);
      // 先同步检查并占用（回放会等占用结束），再去看框架
      if (kept && !callingTabs.has(kept.id) && !runningTabs.has(kept.id)) {
        callBegin(kept.id);
        try {
          if (kept.url && kept.url.startsWith(ctx + '/') && staleFrames.get(kept.id) !== kept.url) target = { tabId: kept.id, frameId: 0, how: 'kept' }; else {
            const f = (await listFrames(kept.id)).find((x) => x.url.startsWith(ctx + '/') && staleFrames.get(kept.id) !== x.url);
            if (f) target = { tabId: kept.id, frameId: f.frameId, how: 'kept-frame' };
          }
        } finally { if (!target) callEnd(kept.id); }
        if (target) target.claimed = true;
      }
      if (!target) { target = await findOriginFrame(ctx, siteOrigin); if (target) target.how = 'open-page'; }
    };
    // 别的调用正在打开页面、或者正在换页（旧页登录过期）：等它好了再选，不各开各的
    for (let n = 0; n < 50; n++) {
      const o = opening.get(ctx);
      const failed = o ? await o.done : null;
      await choose();
      if (target) break;
      // 刚才那次打开的就是这一页、没成：再开一次也一样
      if (failed && o.page === toOpen && failed.login) return needLogin({ api: a.name, fn: a.fn, ok: false, rejected: true, notSent: true, authFailed: true, error: failed.error }, '刚才打开的页面没登录');
      if (failed && o.page === toOpen) throw new Error(failed.error);
      if (switching.has(ctx)) await withLock('fresh:' + ctx, async () => {});
      else if (!opening.has(ctx)) break; // 到下面占上 opening 之前没有 await
    }
  }
  // 选的时候还空着，可能已经被回放占了：同步复查后立刻占用（中间不能有 await）
  if (target && !target.claimed && (runningTabs.has(target.tabId))) {
    if (opts.tabId) throw new Error('这个标签页正在回放，请等它结束再调用接口');
    target = null;
  }
  let created = false;
  let openedOk = () => {}; // 新开的页能用了（或没成）：放行在等的调用
  if (target) { if (!target.claimed) callBegin(target.tabId); } else {
    if (reuse && keep && !opening.has(ctx)) {
      const o = { page: toOpen };
      o.done = new Promise((resolve) => { openedOk = (failed) => { if (opening.get(ctx) === o) opening.delete(ctx); resolve(failed || null); }; });
      opening.set(ctx, o);
    }
    let t;
    try { t = await pickTab((await openUrl()).url, { ...opts, tabId: undefined, reuseTab: false }); } catch (e) { openedOk({ error: String((e && e.message) || e) }); throw e; }
    created = t.created;
    target = { tabId: t.tabId, frameId: 0, findFrame };
    callBegin(t.tabId);
    target.how = 'new';
    if (created && reuse && keep) await rememberTab('call:' + ctx, t.tabId, ctxUrl).catch(() => {}); // 记不下来也往下走，后面还有调用在等
  }
  const left = () => deadline - Date.now();
  // 在选好的页面里发一次。fresh：换页重试的那次（发之前再核对一遍页面没跳到别的网站）；state.sending：已经交给页面去发了
  const attempt = async (target, fresh, state) => {
  const tabId = target.tabId;
  try {
    await waitTabComplete(tabId, Math.max(1000, Math.min(30000, left())));
    // 打开的是主页面：等它把 iframe 建出来（iframe 地址里的参数是主页面刚发的）
    if (target.findFrame) {
      const end = Date.now() + Math.max(1000, Math.min(15000, left()));
      let f = null;
      // 等到和录制时同一页面的那个 iframe（同源的别的框架先出来也不要）；到时间还没有，才退而用同源的子框架
      const want = PR_EXPORTER.pageKey(ctxUrl);
      let frames = [];
      let last = '';
      let still = 0; // 地址连着几次没变
      // 请求要从页面地址里取的参数（会话编号）都在了才算准备好，不在地址还没写全时就拿旧值发
      // （先调的发放接口也要用，一起算）
      const chain = [a];
      for (const x of chain) for (const s of x.sources || []) { const src = b.recording.apis.find((y) => s && y.name === s.api); if (src && !chain.includes(src)) chain.push(src); }
      const needs = [...chain.flatMap((x) => (x.pageParams || []).map((y) => y && y.param)), ...Object.values((args && args.fromPage) || {})].filter((x) => typeof x === 'string');
      const ready = (x) => { const q = PR_EXPORTER.pageUrlParams(x.url); return x.ready === 'complete' && needs.every((k) => q[k]); };
      while (!f && Date.now() < end) {
        frames = (await listFrames(tabId)).filter((x) => x.frameId && x.url.startsWith(ctx + '/'));
        f = swapped ? null : frames.find((x) => PR_EXPORTER.pageKey(x.url) === want && ready(x));
        // 只有一个同源的、已经加载好：路由（#/list）和录制时一样就用，参数不同（会话编号每次都换）不干等到超时；
        // 从起始页打开的，里面多半不是录制时那一页，等它的地址稳定下来（可能先经过登录中转页）也用它
        const only = frames.length === 1 ? frames[0].url : '';
        still = only && only === last ? still + 1 : 0;
        last = only;
        if (!f && only && ready(frames[0]) && (swapped ? still >= 3 : sameRoute(only, ctxUrl))) f = frames[0];
        if (!f) await sleep(400);
      }
      if (!f) f = frames.find((x) => PR_EXPORTER.pageKey(x.url) === want) || (frames.length === 1 ? frames[0] : null);
      if (!f) {
        const top = await chrome.tabs.get(tabId).catch(() => null);
        const head = { api: a.name, fn: a.fn, ok: false, rejected: true, notSent: true };
        if (top && atLogin(top.url)) return { ...head, authFailed: true, error: `打开主页面后跳到了登录页（${PR_EXPORTER.maskUrl(top.url, true)}），没有发送` };
        if (fresh) return { ...head, error: `新开的页面里没等到 ${ctx} 的 iframe（主页面可能要先点开菜单才会嵌进来），没有发送，请用 run_recording 回放页面操作` };
      }
      if (!f) throw new Error(`打开主页面后没等到 ${ctx} 的 iframe（主页面可能要先点开菜单才会嵌进来），请用 run_recording 回放页面操作`);
      target.frameId = f.frameId;
    }
    if (fresh) {
      const at = target.frameId ? ((await listFrames(tabId)).find((x) => x.frameId === target.frameId) || {}).url : ((await chrome.tabs.get(tabId).catch(() => null)) || {}).url;
      if (!at) throw new Error('新开的页面读不到地址');
      if (!at.startsWith(ctx + '/')) return { api: a.name, fn: a.fn, ok: false, rejected: true, notSent: true, authFailed: true, error: `新开的页面跳到了 ${PR_EXPORTER.maskUrl(at, true)}，没有发送` };
    }
    if (left() <= 0) throw new Error('超时：页面还没准备好');
    if (!fresh) openedOk();
    // mtop 的站点 SDK 需要 MAIN world。它不接收扩展缓存的鉴权信息。
    const pageSdk = !item.imported && /^\/h5\/[^/]+\/[^/]+\/?$/i.test(new URL(a.url).pathname);
    const world = pageSdk ? 'MAIN' : 'ISOLATED';
    const docId = await injectRuntime(tabId, target.frameId, world);
    if (left() <= 0) throw new Error('超时：页面还没准备好');
    const config = { ...b.config, callTimeout: left(), deadline, origin: fresh || swapped ? ctx : undefined, imported: !!item.imported };
    const live = pageSdk ? undefined : liveForCall(tabId, docId, a.url);
    if (state) state.sending = true;
    // 页面在调用期间整页跳转时 executeScript 不会返回，所以也按截止时间兜底
    const [r] = await Promise.race([
      chrome.scripting.executeScript({
        target: docId ? { tabId, documentIds: [docId] } : { tabId, frameIds: [target.frameId] }, world, func: pageCall,
        args: [b.recording, Object.assign({}, b.params, opts.params || {}), mergeApiParams(b.apiParams, opts.apiParams), config, a.name, args || {}, live || null],
      }),
      sleep(left() + 500).then(() => { throw Object.assign(new Error('超时：接口没有在规定时间内返回（请求可能已经发出）'), { unknown: true }); }),
    ]);
    // 登录过期的不再记回去（别的调用可能已经换好了新页）
    const lost = r && r.result && r.result.authFailed;
    const swappedTo = freshTabs.get(ctx);
    const replaced = !!swappedTo && swappedTo.tabId !== tabId && ((await ourTabs())['call:' + ctx] || {}).tabId === swappedTo.tabId;
    if (!lost && !replaced && !fresh && (target.how === 'kept' || target.how === 'kept-frame' || (target.how === 'new' && reuse && keep))) await rememberTab('call:' + ctx, tabId, ctxUrl).catch(() => {}); // 请求已经发完，记不下来不能盖掉结果
    const head = { api: a.name, fn: a.fn, tab: Object.assign({ id: tabId, how: target.how }, target.findFrame ? { via: '主页面里的 iframe' } : {}) };
    if (opened && opened.adjusted && target.how === 'new') head.page = { how: START_HOW[opened.adjusted], removed: opened.removed };
    if (!r || !r.result || typeof r.result !== 'object') return Object.assign(head, { ok: false, unknown: true, error: '页面里的调用没有返回结果（页面可能跳转或刷新了），请求可能已经发出' });
    const result = r.result;
    const secrets = Object.entries(b.paramInfo || {}).filter(([key, info]) => info.kind === 'secret' && typeof opts.params?.[key] === 'string')
      .map(([key], index) => ({ id: 'result' + index, value: opts.params[key] }));
    const masked = PR_EXPORTER.scrubRequest({ url: result.url, responseBody: { type: 'json', value: result.data } }, secrets, true, true);
    if (result.ok) {
      staleFrames.delete(tabId);
    } else if (result.authFailed && result.notSent) {
      const at = ((await listFrames(tabId)).find((x) => x.frameId === target.frameId) || {}).url;
      if (at) staleFrames.set(tabId, at);
    }
    return { ...head, ...result, url: PR_EXPORTER.maskUrl(masked.url, true), data: PR_EXPORTER.maskDeep(masked.responseBody.value, true) };
  } finally {
    callEnd(tabId);
  }
  };
  let out;
  const first = {};
  try { out = await attempt(target, false, first); } catch (e) {
    // 已经交给页面去发了才出错：说不准发没发（页面、框架早就不在的，浏览器会直接说没有这个，那是没发出去）
    if (first.sending && !/^No (frame|tab|document) with id/i.test((e && e.message) || '')) e.unknown = true;
    openedOk({ error: String((e && e.message) || e) });
    throw e;
  } finally {
    openedOk(out && out.authFailed && out.notSent ? { login: true, error: out.error } : null);
    if (created) {
      // 新开的页没停在接口的源上（跳到了登录页、没有那个 iframe）：下次也用不上，不留着，免得每调一次多一个标签页
      // （读不到框架的说不准，留着：有的 iframe 一直加载不完）
      const top = await chrome.tabs.get(target.tabId).catch(() => null);
      const on = (x) => String((x && x.url) || '').startsWith(ctx + '/');
      const frames = keep && !on(top) ? await listFrames(target.tabId) : [];
      const usable = keep && (on(top) || !frames.length || frames.some(on));
      if (!usable && !callingTabs.has(target.tabId) && !runningTabs.has(target.tabId)) chrome.tabs.remove(target.tabId).catch(() => {});
    }
  }
  // 页面的登录会话过期了（取令牌的接口说没登录），而且目标请求确定没发出去：会话编号在页面地址里，刷新旧页也换不掉，
  // 新开一页再试一次。已有的标签页不刷新、不关闭、不导航（上面可能有用户没保存的内容）
  if (!out.authFailed || !out.notSent) return out;
  const inUse = (id) => callingTabs.has(id) || runningTabs.has(id);
  // 这次刚开的页也没登录：不留着（关掉前没人在用才关）
  if (created && opened && opened.url === url) {
    freshFailed.set(ctx, { at: Date.now() });
    if (keep && !inUse(target.tabId)) chrome.tabs.remove(target.tabId).catch(() => {});
    return needLogin(out, '刚打开的页面也没登录');
  }
  if (!reuse || !keep || left() < 5000) return out;
  switching.set(ctx, (switching.get(ctx) || 0) + 1);
  return withLock('fresh:' + ctx, async () => {
    // 排队时别的调用刚试过、新开一页也没登录：不再一页一页地开
    const before = freshFailed.get(ctx);
    if (before && before.at >= began) return before.error ? Object.assign(out, { retried: true, error: `${out.error}。${before.error}` }) : needLogin(out, '刚才新开一页也没登录');
    // 别的调用已经换好了新页：先用它；它也过期了（隔了一夜）再新开
    const known = freshTabs.get(ctx);
    const tries = known && known.tabId !== target.tabId && known.findFrame === findFrame && (!given || given.url === known.url) && !runningTabs.has(known.tabId)
      && await chrome.tabs.get(known.tabId).then(() => true, () => false) ? [known.tabId, 0] : [0];
    for (const id of tries) {
      if (left() < 5000) return out;
      if (id && runningTabs.has(id)) continue; // 查完之后刚被回放占了
      const tabId = id || (await chrome.tabs.create({ url, active: false })).id;
      if (!id) retryTabs.add(tabId);
      callBegin(tabId);
      const state = {};
      let good = false;
      try {
        const again = await attempt({ tabId, frameId: 0, findFrame, how: id ? 'kept' : 'new' }, true, state);
        good = !!again.ok || (!again.authFailed && !again.notSent && !again.unknown);
        if (id && again.authFailed && again.notSent) continue;
        again.retried = '原来的页面登录会话过期了，换了一个新开的页面再发（原来的页面没动）';
        if (!again.authFailed || !again.notSent) {
          if (again.notSent && !again.ok) freshFailed.set(ctx, { at: Date.now(), error: again.error });
          return again;
        }
        freshFailed.set(ctx, { at: Date.now() });
        return needLogin(again, '新开一页也没登录');
      } catch (e) {
        // 已经交给页面去发了才出错：说不准发没发；还没交出去的，照第一次的结果报（没发出去）
        if (state.sending) throw Object.assign(e, { unknown: true });
        if (id) continue;
        return Object.assign(out, { error: `${out.error}。新开一页重试也没成（${(e && e.message) || e}）` });
      } finally {
        if (!id) {
          retryTabs.delete(tabId);
          if (good) {
            freshTabs.set(ctx, { tabId, findFrame, url });
            await rememberTab('call:' + ctx, tabId, ctxUrl).catch(() => {}); // 记不下来不影响这次的结果
            // 这次调用自己刚开的那页（登录也是过期的）：没有别的调用在用才关
            if (created && !inUse(target.tabId)) chrome.tabs.remove(target.tabId).catch(() => {});
          } else chrome.tabs.remove(tabId).catch(() => {});
        }
      }
    }
    return out;
  }).finally(() => { const n = switching.get(ctx) - 1; if (n > 0) switching.set(ctx, n); else switching.delete(ctx); });
}

// ---------- 只让页面自己发这一个接口 ----------
// call_api 的参数（工具参数名或 { path, query, body }）→ 页面回放时改写这个接口用的 { path, query, body }（JSON 请求体按 a.b.c 展开）
function argsToSections(a, args) {
  args = args && typeof args === 'object' ? args : {};
  const out = { path: Object.create(null), query: Object.create(null), body: Object.create(null) };
  const list = a.toolArgs || [];
  const known = (a.params && a.params.body) || {};
  const gen = new Set(a.pageGenerated || []);
  const put = (sec, k, v) => {
    if (BAD_KEY(k) || gen.has(`${sec}.${k}`)) return; // 页面现算的反爬串由页面自己填，不拿调用方给的覆盖
    if (sec === 'body' && a.bodyType === 'json' && v && typeof v === 'object' && !Array.isArray(v) && !Object.hasOwn(known, k)) {
      for (const [kk, vv] of Object.entries(v)) put(sec, `${k}.${kk}`, vv);
    } else out[sec][k] = v;
  };
  // 让页面自己发时用不上 fromPage（页面自己带当前地址里的值），拿掉再分；文件得由页面上的控件选，传不进去
  if (Object.hasOwn(args, 'files') && !list.some((t) => t.arg === 'files')) throw new Error('让页面自己发时不能传文件（files），请用直接请求');
  if (Object.hasOwn(args, 'fromPage') && !list.some((t) => t.arg === 'fromPage')) args = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'fromPage'));
  const structured = ['path', 'query', 'body', 'headers', 'rawBody'];
  if (Object.keys(args).some((k) => structured.includes(k) && !list.some((t) => t.arg === k))) {
    if (args.headers || args.rawBody !== undefined) throw new Error('让页面自己发时不能改请求头、整个请求体（页面会自己组）');
    for (const sec of ['path', 'query', 'body']) for (const [k, v] of Object.entries(args[sec] || {})) put(sec, k, v);
    return out;
  }
  for (const [k, v] of Object.entries(args)) {
    const t = list.find((x) => x.arg === k) || list.find((x) => !x.path && x.key === k);
    if (t && t.path) throw new Error(`参数 ${k} 在 JSON 字符串字段 ${t.key} 里面，让页面自己发时改不了，请用 run_recording mode="ui" 改页面上的控件`);
    if (t) put(t.sec, t.key, v);
    else put(/^(GET|HEAD|DELETE)$/.test(a.method) ? 'query' : 'body', k, v);
  }
  return out;
}
// 抓到的请求地址是不是这个接口：主机、路径模板、路由参数都对上（方法由调用方比）
function apiUrlOk(a, url) {
  try {
    const u = new URL(url);
    const A = String(a.pathTemplate || '').split('/');
    const B = u.pathname.split('/');
    return u.host === a.host && A.length === B.length && A.every((x, i) => /^\{.+\}$/.test(x) || x === B[i])
      && Object.entries(a.route || {}).every(([k, v]) => u.searchParams.getAll(k).join(',') === String(v));
  } catch (e) { return false; }
}
// 接口带页面每次现算的反爬串（拼多多 anti-content / crawlerInfo 这类）：不直接请求，只重做发出它的那一步
// （点「查询」「翻页」；页面一打开就发的就重新打开那个页面），由页面自己组请求、现算反爬串，
// 发出前在页面里按调用参数改写业务字段。比整段回放快；做不到时返回 next，告诉 AI 改用整段页面回放
async function triggerApi(item, b, a, args, opts) {
  const steps = b.recording.steps;
  const head = { api: a.name, fn: a.fn, via: 'page', pageGenerated: a.pageGenerated };
  let sections;
  try { sections = argsToSections(a, args); } catch (e) { return Object.assign(head, { ok: false, rejected: true, notSent: true, error: e.message }); }
  const apiParams = { [a.name]: sections };
  const next = { tool: 'run_recording', args: { recording: b.name, mode: 'ui', api_params: apiParams } };
  const changed = ['path', 'query', 'body'].some((sec) => Object.keys(sections[sec]).length);
  // 发出它的步骤：参数模板取自的那次调用的步骤（triggerStep）；它是打开页面时，取录制里发出过它的最后一个操作步骤（点查询、翻页）；
  // 都是打开页面（页面一打开就发）就重新打开那一页
  const isNav = (s) => s && (s.type === 'navigate' || s.type === 'url');
  const at = (n) => (Number.isInteger(n) && n >= 1 && n <= steps.length ? n - 1 : null);
  const base = at(a.triggerStep);
  // 接口在不在 iframe 里：参数模板那次是操作步骤就看它，否则看接口有没有主页面（hostUrl）
  const inFrame = base !== null && !isNav(steps[base]) ? !!steps[base].frame : !!a.hostUrl;
  const acts = (a.triggeredBy || []).map(at).filter((i) => i !== null && !isNav(steps[i]) && !!steps[i].frame === inFrame);
  let trig = base !== null && !isNav(steps[base]) ? base : acts.pop();
  // 接口只在新开的标签页里发过、录制时在新标签页里也点过查询这类：重做新标签页里那一步（参数改得了），不重做打开新标签页的那一步
  if (a.newTab && trig != null && !(steps[trig] && steps[trig].tab)) {
    const kidActs = (a.triggeredBy || []).map(at).filter((i) => i !== null && !isNav(steps[i]) && steps[i].tab);
    if (kidActs.length) trig = kidActs.pop();
  }
  // 页面前置：这一步前面最后一次打开 / 切换到的顶层页面（单页应用的路由变化也算）的步骤下标，没有就是 -1（起始页面）。
  // 录制时在新开的标签页里做的（tab: k）只看同一个标签页里的；重做时直接在一个标签页里打开那一页，不再经过新开标签页
  const tabOf = (s) => (s && s.tab) || 0;
  const oneTab = (s) => { if (!s.tab) return s; const o = { ...s }; delete o.tab; return o; };
  const navBefore = (i) => { for (let k = i - 1; k >= 0; k--) if (isNav(steps[k]) && !steps[k].frame && steps[k].url && tabOf(steps[k]) === tabOf(steps[i])) return k; return -1; };
  const openAt = (k) => (k >= 0 ? { type: 'navigate', url: steps[k].url, desc: steps[k].desc || '打开页面', jump: true }
    : { type: 'navigate', url: b.recording.startUrl, desc: '打开起始页面', jump: true });
  let plan;
  if (trig !== undefined && trig !== null) {
    // 打开那一页后，把从那里到这一步之间的操作（填日期、选筛选条件、切标签）也照录制做一遍，再做这一步：
    // 页面只按和录制值不同的字段改写，跳过前面的操作，没传的条件就成了页面默认值（日期可能是空的），结果却当成功
    const k = navBefore(trig);
    if (k < 0 && tabOf(steps[trig])) {
      return Object.assign(head, { ok: false, rejected: true, notSent: true, next,
        error: `接口 ${a.name} 是在新开的标签页里第 ${trig + 1} 步（${steps[trig].desc || ''}）发的，录制里没有那个页面的地址，没法直接在一个标签页里重做。请用 run_recording mode="ui" 整段回放` });
    }
    // nums：每一步在录制里是第几步（打开起始页面是 0），出错时按它报
    const kept = [];
    for (let i = k + 1; i <= trig; i++) if (tabOf(steps[i]) === tabOf(steps[trig])) kept.push(i);
    plan = { stepNo: trig + 1, fresh: false, steps: [openAt(k), ...kept.map((i) => oneTab(steps[i]))], nums: [k + 1, ...kept.map((i) => i + 1)] };
  } else {
    // 页面加载时就发的：请求在回放能改写之前就发出去了，参数改不了
    if (changed) {
      return Object.assign(head, { ok: false, rejected: true, notSent: true, next,
        error: `接口 ${a.name} 是页面一打开就自动发的，带页面现算的反爬串，参数改不了（页面加载时的请求来不及改写）。改条件请用 run_recording mode="ui"，通过 params 改页面上的控件` });
    }
    const navAt = (a.triggeredBy || []).map(at).filter((i) => i !== null && isNav(steps[i]) && !steps[i].frame).pop();
    plan = { stepNo: navAt == null ? 0 : navAt + 1, fresh: true, pageLoad: true, steps: [navAt == null ? openAt(-1) : oneTab(Object.assign({}, steps[navAt], { type: 'navigate', jump: true }))] };
  }
  // 接口只在录制中新开的标签页里发过、发出它的却是主标签页里的一步（点「对账中心」新开一页，那一页一打开就发）：
  // 重做这一步后从新开的标签页里抓它；那一页一打开就发，参数改不了
  const viaKid = !!a.newTab && !plan.pageLoad && !tabOf(steps[trig]);
  if (viaKid && changed) {
    return Object.assign(head, { ok: false, rejected: true, notSent: true, next,
      error: `接口 ${a.name} 是第 ${plan.stepNo} 步（${steps[trig].desc || ''}）新开的标签页一打开就自动发的，参数改不了（新页面加载时的请求来不及改写）。要按条件查，请重新录制：在新开的页面里也操作一遍（选条件、点查询），新标签页里的操作也会录下来；或者用 run_recording mode="ui" 拿页面默认条件的数据` });
  }
  // 要重做的步骤里还顺带发了会改动数据的接口（点“删除”后页面刷新列表）：重做会把那个操作再做一遍，不自动做，也不给能直接照着调的 next。
  // 看不出是查询的（不带 delete、submit 这类词的 POST、GraphQL 的 mutation）也算，宁可拦下
  // （打开页面不算：用户每次打开那一页都会这样发）
  const risky = (s) => (isNav(s) ? [] : [...new Set([...(s.sends || []).filter((n) => n !== a.name && PR_EXPORTER.sideEffectApi(n)), ...(s.writes || []).filter((n) => n !== a.name)])]);
  const writer = plan.steps.find((s) => risky(s).length);
  if (writer) {
    return Object.assign(head, { ok: false, rejected: true, notSent: true,
      error: `发出 ${a.name} 要重做的第 ${plan.nums ? plan.nums[plan.steps.indexOf(writer)] : steps.indexOf(writer) + 1} 步（${writer.desc || ''}）还会发可能改动数据的接口（${risky(writer).slice(0, 3).join('、')}），重做会把那个操作再做一遍，没有自动执行。请先问用户，确认可以再做一遍后用 run_recording mode="ui"` });
  }
  // 只改写这一个接口（别的接口不动）
  const only = Object.assign({}, b, {
    apiParams: { [a.name]: (b.apiParams || {})[a.name] || {} },
    recording: Object.assign({}, b.recording, { startUrl: plan.steps[0].url || b.recording.startUrl, steps: plan.steps }),
  });
  const out = Object.assign(head, { trigger: { step: plan.stepNo, desc: plan.steps[plan.steps.length - 1].desc || '' } });
  const pathOk = (url) => apiUrlOk(a, url);
  const fromKid = plan.pageLoad || viaKid; // 从抓到的请求里找（页面一打开就发的、新开的标签页里发的）
  const matches = (x) => x.method === a.method && x.status && pathOk(x.url) && (x.op || '') === (a.op || '') && (!viaKid || x.tab);

  let r;
  try {
    // 桥接等 call 的结果最多 90 秒：页面加载、注入、收尾都要时间，留足余量，超时前自己先结束（runUi 先看 deadline，也要一起收紧）
    const until = Math.min(opts.deadline || Infinity, Date.now() + 55000);
    r = await runUi(item, only, Object.assign({}, opts, { params: opts.params || {}, apiParams, fresh: plan.fresh, config: Object.assign({}, opts.config, { strictWait: true }),
      dataCheck: false, waitCapture: fromKid ? matches : undefined, timeout: Math.max(10000, until - Date.now()), deadline: until }), null, null);
  } catch (e) {
    // 说不准那一步做没做（提交类的可能已经生效）：不给能直接重跑的 next
    return Object.assign(out, { ok: false, unknown: true, error: `让页面自己发没有完成：${(e && e.message) || e}。结果未知，先查询确认，再决定要不要用 run_recording mode="ui" 重来` });
  }
  out.tab = r.tab;
  if (r.warnings) out.warnings = r.warnings;
  if (r.startPage) out.page = r.startPage;
  // 返回只认这一步等到的这个接口；页面一打开就发的，从这次重新打开后抓到的请求里按方法、路径、路由参数找（pathOk）
  const fromStep = (r.responses || []).filter((x) => x.api === a.name && x.step === plan.steps.length).pop();
  const hit = fromStep || (fromKid ? (r.network || []).filter(matches).pop() : null);
  if (!hit) {
    const trigDone = (r.completed || 0) >= plan.steps.length;
    const notReached = (r.completed || 0) < plan.steps.length - 1;
    if (notReached) return Object.assign(out, { ok: false, rejected: true, notSent: true, next, error: `没走到第 ${plan.stepNo} 步（${r.error || '页面没准备好'}），请求没有发出。请用 run_recording mode="ui" 整段回放` });
    return Object.assign(out, { ok: false, unknown: true,
      error: trigDone ? `重做了第 ${plan.stepNo} 步，但没等到 ${a.name} 的返回（这一步可能依赖前面的操作，或者页面换了别的接口）。结果未知：查询类接口可以用 run_recording mode="ui" 整段回放；提交类先确认有没有生效`
        : `第 ${plan.stepNo} 步执行到一半出错（${r.error || '未知'}），说不准请求发没发出去。先查询确认，再决定要不要用 run_recording mode="ui" 重来` });
  }
  const st = Number(hit.status) || 0;
  const bad = st >= 200 && st < 300 ? PR_EXPORTER.okCheck(a, hit.data)
    : st >= 400 && st < 500 && st !== 408 && st !== 429 ? { rejected: true, error: `HTTP ${st}` } : { unknown: true, error: `HTTP ${st}` };
  Object.assign(out, { ok: !bad, status: st, url: PR_EXPORTER.maskUrl(hit.url, true), data: PR_EXPORTER.maskDeep(hit.data, true) });
  if (bad) {
    out.error = bad.error;
    if (bad.rejected) out.rejected = true;
    if (bad.unknown) out.unknown = true;
    // 页面自己发、只改写了参数也被拒：反爬串可能连业务参数一起算进去了，改写不得，只能改页面上的控件让页面按新条件组请求
    if (bad.rejected && changed) out.next = Object.assign({}, next, { note: '页面自己发、只改写参数也被拒：反爬串可能绑定了请求内容。改用 run_recording mode="ui" 并通过 params 改页面上的控件。提交类接口先确认没有生效再调' });
  }
  return out;
}

// ======================= 本地 AI 桥接 =======================
let ws = null;
let wsKeep = null;
let bridgeRejected = ''; // 桥接拒绝连接的原因（没认这个扩展时）
function bridgeConnected() { return !!(ws && ws.readyState === 1); }
function bridgeNotify(event) { if (bridgeConnected()) ws.send(JSON.stringify({ type: 'event', event })); }
function recordingSummary(item) {
  const out = buildItem(item);
  const A = out.analysis;
  return {
    id: item.id,
    name: A.name,
    slug: (item.aiDocs && item.aiDocs.slug) || '',
    description: A.description,
    startUrl: PR_EXPORTER.maskUrl(A.startUrl, true), // 给 AI 看的：地址里的令牌、签名打码（回放用库里的原地址）
    dynamicStart: PR_EXPORTER.hasDynamic(A.startUrl) || undefined, // 起始地址带会过期的参数：运行时可以传 start_url
    sourcePage: (item.state && item.state.entry && typeof item.state.entry.from === 'string') ? PR_EXPORTER.maskUrl(item.state.entry.from, true) : undefined, // 回放时会先去这里找新链接
    savedAt: item.savedAt,
    steps: A.steps.map((s, i) => `${i + 1}. ${s.desc}`),
    params: A.params,
    paramInfo: A.paramInfo,
    tools: out.tools,
    hasDocs: !!(item.aiDocs && item.aiDocs.apis),
  };
}
// ---------- 录制包：导出给别的机器、同事、备份；导入成脚本库里的新条目 ----------
// 不带设置（里面有 AI 的 API Key），请求按名字再脱敏一遍（旧版本录的请求入库时没脱敏）
function packageOf(item) {
  const s = item.settings || DEFAULT_SETTINGS;
  // 分析时才认出的页面现算长串（入库时没打码）也按位置打码
  let raw = item.events || [];
  try { raw = PR_EXPORTER.maskGenerated(raw, PR_EXPORTER.analyze(raw, s, item.state, item.apiOverrides, item.aiDocs)); } catch (e) { /* 分析不了就按名字脱敏 */ }
  const events = raw.map((e) => e.kind === 'request' ? PR_EXPORTER.exportRequest(e, s) : PR_EXPORTER.stripUpload(PR_EXPORTER.maskStepUrls(e, s.maskPasswords !== false)));
  const state = { ...item.state };
  state.startUrl = PR_EXPORTER.maskUrl(state.startUrl, s.maskPasswords !== false);
  if (state.entry && typeof state.entry.from === 'string') state.entry = { ...state.entry, from: PR_EXPORTER.maskUrl(state.entry.from, s.maskPasswords !== false) };
  delete state.tabId;
  delete state.imported; // 编辑区自己记的，导出的录制包和备份里有没有导入标记看 item
  return {
    format: 'page-recorder-package',
    version: 1,
    exportedAt: new Date().toISOString(),
    name: item.name || defaultName({ state, aiDocs: item.aiDocs }),
    item: { name: item.name, description: item.description || '', state, events, apiOverrides: PR_EXPORTER.maskDeep(item.apiOverrides || {}, s.maskPasswords !== false), aiDocs: item.aiDocs || {} },
  };
}
// 别人给的 JSON 里的 __proto__ 键：复制对象时（Object.assign）会被当成原型，读到没经过地址校验的字段
const noProto = (k, v) => (k === '__proto__' ? undefined : v);
function untrusted(x) {
  if (typeof x === 'string') return JSON.parse(x, noProto);
  return x && typeof x === 'object' ? JSON.parse(JSON.stringify(x), noProto) : x;
}
// 别人给的脚本（录制包、局域网另一台电脑）：起始地址、跳转、接口都只能是不带账号密码的 http(s) 地址
function validPackageUrls(state, events) {
  const validUrl = (value) => {
    try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password; } catch (e) { return false; }
  };
  return validUrl(state && state.startUrl) && !events.some((e) => (e.url != null &&
    (e.kind === 'step' || e.via !== 'websocket') && !validUrl(e.url)) || (e.frame?.url && !validUrl(e.frame.url)));
}
async function importPackage(c, pkg) {
  try { pkg = untrusted(pkg); } catch (e) { throw new Error('录制包不是有效的 JSON'); }
  // 「导出 JSON」的文件也认：按里面的步骤、请求和接口说明还原
  const fromExport = PR_EXPORTER.exportedJson(pkg);
  if (fromExport) pkg = PR_EXPORTER.packageFromExport(pkg);
  if (!pkg || pkg.format !== 'page-recorder-package' || !pkg.item || !Array.isArray(pkg.item.events)) throw new Error('不是 Page Recorder 导出的录制包（.prpkg.json）或导出 JSON');
  if (pkg.version > 1) throw new Error(`录制包版本 ${pkg.version} 比扩展新，请先升级扩展`);
  const src = pkg.item;
  const events = src.events.filter((e) => e && typeof e === 'object' && (e.kind === 'step' || e.kind === 'request') && Number.isFinite(e.ts))
    .map((e) => (e.kind !== 'step' ? e : PR_EXPORTER.bareStep(PR_EXPORTER.stripUpload(e))));
  if (!events.length) throw new Error('录制包里没有步骤');
  const id = uid();
  const state = Object.assign({}, src.state || {}, { id, recording: false });
  delete state.tabId;
  if (!validPackageUrls(state, events)) throw new Error('导入录制包的起始地址、跳转和接口必须使用无内嵌凭据的有效地址');
  const name = String(src.name || pkg.name || '导入的录制').slice(0, 100);
  if (!state.name) state.name = name;
  const item = { id, name, imported: true, description: String(src.description || ''), savedAt: Date.now(), state, events, apiOverrides: src.apiOverrides || {}, aiDocs: src.aiDocs || {}, settings: c.settings };
  // 分析不了的进了脚本库也运行不了
  try { PR_EXPORTER.analyze(events, c.settings, state, item.apiOverrides, item.aiDocs); } catch (e) { throw new Error('录制包内容不对，分析不了：' + e.message); }
  c.libIndex = [libEntryOf(item), ...c.libIndex];
  await chrome.storage.local.set({ ['lib:' + id]: item, libIndex: c.libIndex });
  bridgeNotify('libraryChanged');
  return { ok: true, id, name, fromExport: fromExport || undefined };
}
// ---------- 合并：几条脚本按 AI 排好的顺序接成一条新脚本，原来的不动 ----------
async function mergeRecordings(c, p) {
  const parts = Array.isArray(p.parts) ? p.parts : [];
  if (!parts.length || parts.length > 20) throw new Error('parts 要给 1 到 20 段');
  const step = (v) => (v == null || v === '' ? undefined : Number(v));
  const items = await Promise.all(parts.map(async (x) => {
    const item = await getLibItem(c, x && x.recording);
    return { item: { ...item, settings: item.settings || DEFAULT_SETTINGS }, from: step(x.from_step), to: step(x.to_step) };
  }));
  const id = uid();
  const m = PR_EXPORTER.mergeRecordings(items, { id, name: p.name, description: p.description });
  // 有一段是导入的就按导入的对待（不用页面 SDK）
  const item = { id, name: m.state.name, imported: items.some((x) => x.item.imported), description: m.state.description, savedAt: Date.now(), ...m, settings: c.settings };
  c.libIndex = [libEntryOf(item), ...c.libIndex];
  await chrome.storage.local.set({ ['lib:' + id]: item, libIndex: c.libIndex });
  bridgeNotify('libraryChanged');
  await reportScriptSoon(id).catch((e) => console.warn('[上报] 记不下这条脚本：', e)); // 合并出来的新脚本和录的一样报给中心
  const s = recordingSummary(item);
  return { ok: true, id, name: s.name, steps: s.steps, params: s.params };
}
// ---------- 脚本库同步到本机目录（桥接来取、来补）----------
let libraryOffers = [];
// 一条脚本分段发给桥接时留着的快照，按这次读取的编号（tx）分开：备份和共享同时读同一条也不会拼出两个版本。发完就放掉
const libExports = new Map(); // tx → { id, text, at }
const libImports = new Map(); // id → 分段收到的文字
// 桥接分段发来的一条脚本：收齐了返回整段文字，没收齐返回 null。按这次传输的编号（tx）拼，同一条同时传两次也不串
const MAX_ITEM_CHARS = 512 * 1024 * 1024;
function joinChunks(parts, p) {
  const key = typeof p.tx === 'string' && p.tx ? p.tx.slice(0, 64) : String(p.id || '');
  // 前面的分段已经没了（中断后被清掉）：直接说中断，不把后半段当成新开头拼
  if (!p.start && !parts.has(key)) throw new Error('分段传输中断了，请重试');
  const text = (p.start ? '' : parts.get(key).text) + String(p.chunk || '');
  if (text.length > MAX_ITEM_CHARS) { parts.delete(key); throw new Error('脚本太大'); }
  if (!p.done) { parts.set(key, { text, at: Date.now() }); sweepLater(); return null; }
  parts.delete(key);
  return text;
}
// 分段传到一半断了（桥接那边出错、超时，连接却没断）：这么久没有下一段，半截内容就丢掉，不一直占着后台内存
const PART_TTL_MS = 2 * 60 * 1000;
let sweepTimer = null;
function sweepParts(now = Date.now()) {
  for (const m of [libImports, sharedParts, libExports]) for (const [k, v] of m) if (now - v.at > PART_TTL_MS) m.delete(k);
  sweepTimer = null;
  sweepLater();
}
function sweepLater() {
  if (!sweepTimer && (libImports.size || sharedParts.size || libExports.size)) sweepTimer = setTimeout(sweepParts, 30000);
}
// 步骤可能录在 about:srcdoc、blob: 这样的框架里；起始页面只能是真实地址
const validLibUrl = (value, inFrame) => {
  try {
    const u = new URL(value);
    return (inFrame ? /^(https?|wss?|file|about|blob):$/ : /^(https?|file):$/).test(u.protocol) && !u.username && !u.password;
  } catch (e) { return false; }
};
// 本机目录里的文件也当外部输入：格式不对、地址不对的不进脚本库
// 别人给的录制（导入的录制包、别的扩展存的备份）：接口记的“在哪个页面发的”可以随便填。直接请求时就在那个页面里发、
// 带那个站的登录态，所以只认录制里确实打开过的网站（起始页、跳转步骤、步骤所在的 iframe，同一站点）
function pageVisited(b, url) {
  const site = siteOf(url);
  if (!site || !/^https?:/i.test(String(url))) return false;
  return [b.recording.startUrl, ...b.recording.steps.flatMap((s) => [s.url, s.frame && s.frame.url])].some((u) => u && siteOf(u) === site);
}
function validLibItem(x) {
  return !!(x && typeof x === 'object' && /^[A-Za-z0-9_-]{1,128}$/.test(x.id || '') && Number.isFinite(x.savedAt) && x.state && typeof x.state === 'object' && Array.isArray(x.events)
    && validLibUrl(x.state.startUrl) && x.events.every((e) => e && typeof e === 'object' && (e.kind === 'step' || e.kind === 'request') && Number.isFinite(e.ts)
      && (e.url == null || validLibUrl(e.url, true)) && (!e.frame?.url || validLibUrl(e.frame.url, true))));
}
function libraryChunk(id, item, offset, limit, tx) {
  const key = typeof tx === 'string' && tx ? tx.slice(0, 64) : id; // 旧版桥接不带 tx
  const start = Math.max(0, Number(offset) || 0);
  let snap = libExports.get(key);
  if (start && snap && snap.id !== id) snap = null;
  // 读到一半快照没了（过期清掉、扩展后台重启过）：说中断，不拿现在的内容切后半截拼成坏的
  if (start && !snap) throw new Error('分段读取中断了，请重新读取');
  if (!snap || !start) {
    // 和录制包同样脱敏，并清掉密码框的值，不看这条录制自己的开关：这个目录会长期留在磁盘上
    const { item: clean } = packageOf({ ...PR_EXPORTER.scrubBackup(item), settings: DEFAULT_SETTINGS });
    snap = { id, at: Date.now(), text: JSON.stringify({ ...clean, id: item.id, savedAt: item.savedAt, imported: !!item.imported }) };
  }
  const end = start + Math.min(8e6, Math.max(1, Number(limit) || 4e6));
  const done = end >= snap.text.length;
  const chunk = snap.text.slice(start, end);
  // 一段读完的不用留快照；还要接着读的留着，从最后一次读算起两分钟没人读就清掉
  if (done) libExports.delete(key);
  else { libExports.set(key, { ...snap, at: Date.now() }); sweepLater(); }
  return { chunk, done };
}
// ---------- 发给桥接、等它回结果（局域网同步用）：事件带 req 编号，桥接做完调 bridgeReply ----------
const bridgeWaits = new Map(); // req → { resolve, reject }
// timeoutMs 是多久没有进展就不等了：做得久的（批量接收）桥接每做完一条报一次进度（bridgeProgress），等待时间从那时重新算
function bridgeRequest(event, params, timeoutMs = 15000) {
  if (!bridgeConnected()) return Promise.reject(new Error('桥接没有连接：要先让 AI 工具（或 npx page-recorder-mcp）运行起来'));
  const req = uid();
  return new Promise((resolve, reject) => {
    let progress = null;
    const giveUp = () => {
      bridgeWaits.delete(req);
      // 告诉桥接不等了：还在跑的批量接收停下来，不在弹窗报失败之后接着写
      if (bridgeConnected()) ws.send(JSON.stringify({ type: 'event', event: 'cancel', req }));
      reject(new Error(progress
        ? `桥接 ${Math.round(timeoutMs / 1000)} 秒没有新进展，先不等了：已处理 ${progress.done} / ${progress.total} 条（收到 ${progress.received} 条，已经在脚本库里）。没收到的请再接收一次`
        : '桥接没有回应（可能版本太旧，不支持局域网同步）'));
    };
    let timer = setTimeout(giveUp, timeoutMs);
    const done = (fn) => (x) => { clearTimeout(timer); bridgeWaits.delete(req); fn(x); };
    bridgeWaits.set(req, {
      resolve: done(resolve),
      reject: done(reject),
      progress: (p) => { progress = p; clearTimeout(timer); timer = setTimeout(giveUp, timeoutMs); },
    });
    ws.send(JSON.stringify({ ...params, type: 'event', event, req }));
  });
}
let lanInfo = { on: false }; // 这台电脑的局域网同步：{ on, port, code, addresses, count }
// 脚本同步（经中心）的请求：旧版桥接不认这些事件，不回应
async function centerRequest(event, params, timeoutMs) {
  try {
    return await bridgeRequest(event, params, timeoutMs);
  } catch (e) {
    if (/桥接没有回应（/.test(e.message)) throw new Error('桥接没有回应：版本太旧，不支持经中心同步脚本（重启 AI 工具让桥接升级）');
    throw e;
  }
}

// ---------- 数据上报：运行结果、脚本、录制的原始请求交给本机桥接，桥接加密发给中心（server/PROTOCOL.md） ----------
// 设置不放进 settings（settings 会跟着脚本存、导出）：reportCfg = { enabled, stores: { 平台 id: 店铺名 } }，
// reportOff = { 脚本 id: true }（这条不上报），reportPlatforms = 中心下发的平台规则。
// 记录先存在这里的队列（rq:<id> + rqIndex），桥接收下了才删：桥接没开、版本太旧都不丢，连上后补交
const RQ_MAX_BYTES = 200 * 1024 * 1024; // 本地队列上限，满了丢最早的
const RQ_RECORD_MAX = 48 * 1024 * 1024; // 单条再大只留预览：桥接 WebSocket 一条消息最多 64 MB
const RQ_PUSH_BYTES = 16 * 1024 * 1024; // 一次交给桥接多少
const RQ_PART_BYTES = 16 * 1024 * 1024; // 录制的原始请求按这个大小分成几条
let reportCfgCache = null; // 这几个键只有这里写，写完清掉
let reportCfgGen = 0; // 写一次加一：读到一半被改了，读出来的旧值不缓存
const reportCfgDirty = () => { reportCfgCache = null; reportCfgGen++; };
let reportPushError = ''; // 最近一次交给桥接失败的原因（弹窗显示）
let reportBridgeStatus = null; // 桥接回的上报状态：{ url, keySet, person, queued, lastError, blocked, … }
async function reportCfg() {
  if (reportCfgCache) return reportCfgCache;
  const gen = reportCfgGen;
  const d = await chrome.storage.local.get(['reportCfg', 'reportOff', 'reportPlatforms']);
  const cfg = d.reportCfg || {};
  const v = { enabled: cfg.enabled === true, stores: cfg.stores && typeof cfg.stores === 'object' ? cfg.stores : {}, off: d.reportOff || {}, platforms: d.reportPlatforms || null };
  if (gen === reportCfgGen) reportCfgCache = v;
  return v;
}
const isOff = (cfg, id) => Object.hasOwn(cfg.off, id); // 脚本 id 可能叫 constructor 这类名字，不能直接取

// 一条记录：item 是脚本（或正在录的这条），extra 是类型自己的字段（server/PROTOCOL.md「记录」）。上报没开、这条不上报时返回 null
async function buildRecord(type, item, extra) {
  const cfg = await reportCfg();
  if (!cfg.enabled || !item || !item.id || isOff(cfg, item.id)) return null;
  const url = (item.state && item.state.startUrl) || '';
  const platform = PR_PLATFORMS.platformOf(url, cfg.platforms);
  const c = await load();
  const instanceId = await ensureInstanceId();
  return {
    id: crypto.randomUUID(), type, at: Date.now(),
    browser: { label: String(c.settings.profileLabel || '').slice(0, 40), instanceId: instanceId || '' },
    client: { extension: chrome.runtime.getManifest().version },
    platform, store: (platform && Object.hasOwn(cfg.stores, platform) && cfg.stores[platform]) || '',
    script: { id: item.id, name: item.name || defaultName({ state: item.state || {}, aiDocs: item.aiDocs }) },
    url, ...extra,
  };
}
// 这个浏览器资料的编号：平时第一次连桥接时生成；还没连过桥接就上报的，在这里先生成
async function ensureInstanceId() {
  let { instanceId } = await chrome.storage.local.get('instanceId');
  if (!instanceId) { instanceId = uid(); await chrome.storage.local.set({ instanceId }); }
  return instanceId;
}
// 桥接 WebSocket 一条消息按字节算上限，中文一个字 3 字节：大小都按 UTF-8 字节数算
const bytesOf = (text) => new Blob([text]).size;
// 几条记录和要一起写的进度（also）放在同一次 storage.set 里：后台被杀也不会只写了一半
async function enqueueRecords(recs, also = {}) {
  const items = [];
  for (let rec of recs) {
    let text = JSON.stringify(rec);
    let size = bytesOf(text);
    if (size > RQ_RECORD_MAX) {
      rec = { ...rec, data: { preview: JSON.stringify(rec.data).slice(0, 256 * 1024) }, truncated: true };
      text = JSON.stringify(rec);
      size = bytesOf(text);
    }
    items.push({ rec, size });
  }
  await withLock('rq', async () => {
    const idx = (await chrome.storage.local.get('rqIndex')).rqIndex || [];
    for (const x of items) idx.push({ id: x.rec.id, size: x.size, sid: (x.rec.script && x.rec.script.id) || '' });
    let total = idx.reduce((n, x) => n + x.size, 0);
    const drop = [];
    while (total > RQ_MAX_BYTES && idx.length > 1) { const x = idx.shift(); total -= x.size; drop.push('rq:' + x.id); }
    await chrome.storage.local.set({ ...Object.fromEntries(items.map((x) => ['rq:' + x.rec.id, x.rec])), rqIndex: idx, ...also });
    if (drop.length) await chrome.storage.local.remove(drop);
  });
  if (items.length) reportFlushSoon();
}
async function report(type, item, extra) {
  const rec = await buildRecord(type, item, extra);
  if (rec) await enqueueRecords([rec]);
}
// 还没交给桥接的：关掉上报时全清（sid 不传），设成「这条不上报」时清这条脚本的
async function reportDropQueued(sid) {
  await withLock('rq', async () => {
    const idx = (await chrome.storage.local.get('rqIndex')).rqIndex || [];
    const drop = idx.filter((x) => sid === undefined || x.sid === sid);
    if (!drop.length) return;
    await chrome.storage.local.set({ rqIndex: idx.filter((x) => !drop.includes(x)) });
    await chrome.storage.local.remove(drop.map((x) => 'rq:' + x.id));
  });
}
// 运行结束（成功、失败都报）：source = popup | ai | http
// 调用方 await 它：先记下再回复，回复完后台可能马上被回收。记不下也不影响运行结果
async function reportRun(item, { source, mode, api, params, t0, result, error }) {
  const ok = !error && !(result && result.ok === false);
  const err = error ? String((error && error.message) || error) : result && result.ok === false ? String(result.error || '运行失败') : '';
  try {
    await report('run', item, { source, mode, ...(api ? { api } : {}), params: params || {}, ok, ...(err ? { error: err } : {}), durationMs: Date.now() - t0, data: result === undefined ? null : result });
  } catch (e) { console.warn('[上报] 记不下这次运行：', e); }
}
// 脚本：存进脚本库后等 5 秒没再改才报（编辑参数时会连着存好几次）。
// 要报的先记在 rqScriptDue 里：这 5 秒里后台被杀、扩展更新，下次启动接着报
const rqScriptTimers = new Map();
function reportScriptTimer(id, at) {
  clearTimeout(rqScriptTimers.get(id));
  rqScriptTimers.set(id, setTimeout(() => { rqScriptTimers.delete(id); reportScriptNow(id).catch((e) => console.warn('[上报] 记不下这条脚本：', e)); }, Math.max(0, at - Date.now())));
}
async function reportScriptSoon(id) {
  if (!(await reportCfg()).enabled) return;
  const at = Date.now() + 5000;
  await withLock('rqScriptDue', async () => {
    const due = (await chrome.storage.local.get('rqScriptDue')).rqScriptDue || {};
    await chrome.storage.local.set({ rqScriptDue: { ...due, [id]: at } });
  });
  reportScriptTimer(id, at);
}
async function reportScriptNow(id) {
  const c = await load();
  const item = c.libIndex.some((x) => x.id === id) ? await getLibItem(c, id) : null;
  // at 用这一版的保存时间：中心按它挑每条脚本最新的那版，扩展按它判断别的电脑上的是不是更新
  const rec = item && (await buildRecord('script', item, { source: 'recording', data: packageOf(item), at: item.savedAt }));
  await withLock('rqScriptDue', async () => {
    const due = (await chrome.storage.local.get('rqScriptDue')).rqScriptDue || {};
    if (!Object.hasOwn(due, id)) return;
    delete due[id];
    // 记录和「报过了」一起写进去。读到的已经是从中心收来、没改过的内容（读的时候刚好收完）：不是自己的新版，不报
    if (rec && !(await receivedUntouched(c, id))) await enqueueRecords([rec], { rqScriptDue: due });
    else await chrome.storage.local.set({ rqScriptDue: due });
  });
}
async function reportScriptsPending() {
  const due = (await chrome.storage.local.get('rqScriptDue')).rqScriptDue || {};
  for (const [id, at] of Object.entries(due)) reportScriptTimer(id, at);
}
// 停止录制时：这次录到的原始请求（继续录制再停时只报新的），太大分成几条。
// 报过哪些按请求的 id 记（rqReqIds）：按时间记会漏掉开始得早、结束得晚、停止后才补记进来的请求
const RQ_REQ_RECS = 50; // 记最近这么多条录制报过的请求
async function reportRequests(c) {
  const cfg = await reportCfg();
  if (!cfg.enabled || !c.state.id || isOff(cfg, c.state.id)) return;
  const seen = (await chrome.storage.local.get('rqReqIds')).rqReqIds || {};
  const had = new Set(seen[c.state.id] || []);
  const reqs = c.events.filter((e) => e.kind === 'request' && e.id && !had.has(e.id));
  if (!reqs.length) return;
  const item = { id: c.state.id, name: c.state.name || defaultName(c), state: c.state, aiDocs: c.aiDocs };
  const parts = [[]];
  let size = 0;
  for (const e of reqs) {
    const n = JSON.stringify(e).length;
    if (parts[parts.length - 1].length && size + n > RQ_PART_BYTES) { parts.push([]); size = 0; }
    parts[parts.length - 1].push(e);
    size += n;
  }
  const recs = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = await buildRecord('requests', item, { source: 'recording', data: { recordingId: c.state.id, part: i + 1, parts: parts.length, events: parts[i] } });
    if (!rec) return;
    recs.push(rec);
  }
  // 这条录制挪到最后（最近用过），只留最近 RQ_REQ_RECS 条
  const { [c.state.id]: _old, ...rest } = seen;
  const next = Object.fromEntries(Object.entries({ ...rest, [c.state.id]: [...had, ...reqs.map((e) => e.id)].slice(-20000) }).slice(-RQ_REQ_RECS));
  await enqueueRecords(recs, { rqReqIds: next });
}

let rqTimer = null;
let rqFlushing = null;
let rqRetry = 0; // 交给桥接失败后的重试间隔
let rqNoSupport = null; // { sock, until }：这个连接上的桥接没回应（多半太旧，不支持上报）：这段时间里不再问
function reportFlushSoon(ms = 1500) {
  clearTimeout(rqTimer);
  rqTimer = setTimeout(() => { rqTimer = null; reportFlush().catch((e) => console.warn('[上报] 交给桥接失败：', e)); }, ms);
}
// 按顺序交给桥接，桥接收下（写进它的发件箱）才从这里删
async function reportFlush() {
  if (rqFlushing) return rqFlushing;
  rqFlushing = (async () => {
    while (bridgeConnected() && !(rqNoSupport && rqNoSupport.sock === ws && Date.now() < rqNoSupport.until)) {
      const idx = (await chrome.storage.local.get('rqIndex')).rqIndex || [];
      if (!idx.length) { reportPushError = ''; return; }
      const pick = [];
      let bytes = 0;
      for (const x of idx) {
        if (pick.length && (bytes + x.size > RQ_PUSH_BYTES || pick.length >= 200)) break;
        pick.push(x);
        bytes += x.size;
      }
      const keys = pick.map((x) => 'rq:' + x.id);
      const d = await chrome.storage.local.get(keys);
      // 交出去之前再查一次：记下这些之后用户关了上报、或者把脚本设成了不上报，就不发了
      const cfg = await reportCfg();
      const records = cfg.enabled ? keys.map((k) => d[k]).filter((r) => r && !(r.script && isOff(cfg, r.script.id))) : [];
      if (records.length) {
        try {
          await bridgeRequest('reportPush', { records }, 60000);
          reportPushError = '';
          rqRetry = 0;
        } catch (e) {
          if (/没有回应/.test(e.message)) {
            rqNoSupport = { sock: ws, until: Date.now() + 10 * 60000 }; // 也可能只是桥接忙：10 分钟后再试
            reportPushError = '桥接没有回应：版本太旧，不支持数据上报（重启 AI 工具让桥接升级）';
          } else {
            reportPushError = e.message;
            rqRetry = rqRetry ? Math.min(30 * 60000, rqRetry * 2) : 30000;
            reportFlushSoon(rqRetry);
          }
          return;
        }
      }
      await withLock('rq', async () => {
        const done = new Set(pick.map((x) => x.id));
        const cur = (await chrome.storage.local.get('rqIndex')).rqIndex || [];
        await chrome.storage.local.set({ rqIndex: cur.filter((x) => !done.has(x.id)) });
        await chrome.storage.local.remove(keys);
      });
    }
  })().finally(() => { rqFlushing = null; });
  return rqFlushing;
}
// 弹窗问桥接的上报状态、改中心地址和 Key、测试连接；顺手把中心下发的平台规则存下来
async function reportBridge(op, msg) {
  const ev = op === 'config' ? 'reportConfig' : op === 'test' ? 'reportTest' : 'reportStatus';
  // API Key 只交给本机的桥接：设置里的桥接地址改成了别的电脑，WebSocket 是明文的
  if (op === 'config' && msg.key) {
    let host = '';
    try { host = new URL(ws ? ws.url : cache.settings.bridgeUrl).hostname; } catch (e) { /* 下面报错 */ } // 按现在真在用的连接判断，不按设置里刚改的地址
    if (!/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(host)) throw new Error('桥接地址不是本机，API Key 不能经明文连接发过去。在本机运行桥接，地址用 ws://127.0.0.1:17321/ext');
  }
  const params = op === 'config' ? { url: msg.url, key: msg.key } : {};
  let st;
  try {
    st = await bridgeRequest(ev, params, op === 'status' ? 10000 : 30000);
  } catch (e) {
    throw new Error(/没有回应/.test(e.message) ? '桥接没有回应：版本太旧，不支持数据上报（重启 AI 工具让桥接升级）' : e.message);
  }
  reportBridgeStatus = { ...st, at: Date.now() };
  if (Array.isArray(st.platforms) && st.platforms.length) {
    const prev = (await chrome.storage.local.get('reportPlatforms')).reportPlatforms;
    if (JSON.stringify(prev) !== JSON.stringify(st.platforms)) { await chrome.storage.local.set({ reportPlatforms: st.platforms }); reportCfgDirty(); }
  }
  return reportBridgeStatus;
}

// ---------- 共享脚本：同一台电脑上别的环境共享的，桥接发来、或者让这里删掉 ----------
let sharedInfo = { ready: false, shared: [], offers: [], notices: [] }; // 桥接每次同步时发来，弹窗显示
const sharedParts = new Map(); // id → 分段收到的文字
// 能连上桥接的扩展都是桥接认过的（同一台电脑上用户自己装的），所以按这里录的对待；导入的录制包共享过来还是导入的。
// 局域网另一台电脑来的（fromLan）不知道是谁的电脑，和别人给的录制包一样按导入的对待，地址也按录制包的规矩查。
// expectAt：桥接上次看到的这条的 savedAt（0 = 这里还没有），对不上说明用户刚改过，不覆盖，桥接下一轮再对。
// 保存时间沿用共享版本的（同一台电脑同一个时钟），两边都改过时才比得出谁改得晚
// 编辑区正忙（录制、改动、AI 解读进行中）：共享来的更新、删除先不碰正打开着的这条
const editorBusy = (c, id) => c.state.id === id && !!(c.state.recording || editing || stopInFlight || aiRunning);
function applySharedItem(c, raw, p) {
  raw = untrusted(raw);
  if (!validLibItem(raw)) throw new Error('共享的脚本格式不对');
  const fromLan = p.fromLan === true;
  if (fromLan && !validPackageUrls(raw.state, raw.events)) throw new Error('另一台电脑发来的脚本，起始地址、跳转和接口必须是无内嵌凭据的 http(s) 地址');
  const copyName = typeof p.copyName === 'string' && p.copyName ? p.copyName.slice(0, 100) : '';
  const copyId = typeof p.copyId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(p.copyId) ? p.copyId : '';
  if (copyName && !copyId) throw new Error('另存副本缺少 id');
  const id = copyName ? copyId : raw.id;
  // 和给 AI 解读存说明的那条路一样按脚本排队，读改写不交错。
  // 别的电脑、中心来的：撤掉这条排着的上报（报的时候才读内容，会把收来的当成自己的新版传上去）、记下是中心上谁的哪一版，
  // 和脚本在同一次写存储里落盘。锁按 lib → rqScriptDue → centerRecv 的顺序拿（别处只单拿后两个，不会反过来等）
  const center = validCenterVersion(p.center) ? p.center : null;
  const extraLocks = (fn) => (fromLan || center ? () => withLock('rqScriptDue', () => withLock('centerRecv', fn)) : fn);
  return withLock('lib:' + id, extraLocks(async () => {
    const pre = await chrome.storage.local.get(['libDeleted', 'rqScriptDue', 'centerRecv']);
    const deleted = (pre.libDeleted || {})[id];
    // 从这里到写存储前不 await：检查和改内存一气做完，之后进来的改动都基于新内容
    const cur = c.libIndex.find((x) => x.id === id);
    // 副本已经存过（同一次冲突重试）、或用户删掉了：不再存
    if (copyName && (cur || deleted)) return { ok: true, id, existed: true };
    // 另存是为了接着把原脚本换掉：原脚本正在录、正在改就先都不做，免得另存了、换不了
    if (copyName && typeof p.busyFor === 'string' && editorBusy(c, p.busyFor)) return { ok: false, busy: true };
    if (!copyName && (cur ? cur.savedAt : 0) !== (Number(p.expectAt) || 0)) return { ok: false, changed: true };
    if (editorBusy(c, id)) return { ok: false, busy: true };
    const open = c.state.id === id;
    const name = copyName || String(raw.name || '');
    // 上传步骤里的本机文件路径不带过来（和恢复备份、导入录制包一样）：另一个环境回放时要传文件就在参数里给。
    // 另一台电脑来的还和导入录制包一样：去掉步骤上分析时算出来的字段（按这里的分析重算），分析不了的不收
    const events = raw.events.map((e) => {
      const step = PR_EXPORTER.stripUpload(e);
      return fromLan && step.kind === 'step' ? PR_EXPORTER.bareStep(step) : step;
    });
    const plainObj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    const apiOverrides = plainObj(raw.apiOverrides);
    const aiDocs = plainObj(raw.aiDocs);
    if (fromLan) {
      try { PR_EXPORTER.analyze(events, c.settings, raw.state, apiOverrides, aiDocs); } catch (e) { throw new Error('另一台电脑发来的脚本内容不对，分析不了：' + e.message); }
    }
    const savedAt = copyName || fromLan || !Number.isFinite(raw.savedAt) ? Date.now() : raw.savedAt;
    const imported = fromLan || !!raw.imported;
    // 只拿脚本该有的字段，别的（对方塞进来的）不存
    const item = {
      id, name, description: String(raw.description || ''), imported, savedAt, events,
      state: { ...raw.state, id, recording: false, imported, ...(copyName ? { name } : {}) },
      apiOverrides,
      aiDocs,
      settings: c.settings,
    };
    c.libIndex = [libEntryOf(item), ...c.libIndex.filter((x) => x.id !== id)];
    // 正打开着编辑的就是这条：编辑区也换成新的，不然下次改动会把旧内容存回去
    if (open) {
      c.state = { ...item.state };
      c.events = item.events;
      c.apiOverrides = item.apiOverrides || {};
      c.aiDocs = item.aiDocs || {};
    }
    const also = {};
    if (fromLan && Object.hasOwn(pre.rqScriptDue || {}, id)) {
      also.rqScriptDue = { ...pre.rqScriptDue };
      delete also.rqScriptDue[id];
    }
    if (center) {
      also.centerRecv = { ...(pre.centerRecv || {}) };
      setOwn(also.centerRecv, id, { center: center.url.slice(0, 300), personId: center.personId, version: center.version.slice(0, 128), savedAt: Number(center.savedAt) || 0, localSavedAt: item.savedAt });
    }
    await chrome.storage.local.set({ ['lib:' + id]: item, libIndex: c.libIndex, ...also });
    if (open) await persist(true);
    if (deleted) await forgetLibDeleted(id); // 删过的又收回来了：删除记录作废，不然备份那边会当它已删
    bridgeNotify('libraryChanged');
    return { ok: true, id, savedAt: item.savedAt };
  }));
}
// 脚本 id 可能叫 __proto__：按普通属性写进去，不碰原型
const setOwn = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true });
// 经中心收下的一条是哪个中心（地址 + Key）上谁的哪一版：{ url, personId, version, savedAt }。
// 记在 centerRecv 里（加上收进来时这里的保存时间），弹窗按它提示「有更新」「这里改过」，补传、共享时跳过收来后没改过的
const validCenterVersion = (x) => !!x && typeof x === 'object' && typeof x.url === 'string' && Number.isSafeInteger(x.personId) && typeof x.version === 'string';
// 这条是从中心（这个中心）收来、之后没改过的
async function receivedUntouched(c, id, center) {
  const recv = (await chrome.storage.local.get('centerRecv')).centerRecv || {};
  const rv = Object.hasOwn(recv, id) ? recv[id] : null;
  const local = c.libIndex.find((x) => x.id === id);
  return !!(rv && local && local.savedAt === rv.localSavedAt && (center == null || rv.center === center));
}
function removeSharedItem(c, id, expectAt) {
  return withLock('lib:' + id, async () => {
    const cur = c.libIndex.find((x) => x.id === id);
    if (!cur || cur.savedAt !== expectAt) return { ok: false, changed: true };
    if (editorBusy(c, id)) return { ok: false, busy: true };
    // 正打开着编辑：清掉编辑区，不然下次改动又把它存回脚本库
    const open = c.state.id === id;
    if (open) {
      c.state = { recording: false };
      c.events = [];
      c.apiOverrides = {};
      c.aiDocs = {};
    }
    await deleteLibItem(c, id);
    if (open) await persist(true);
    return { ok: true };
  });
}
async function restoreLibItem(c, raw, sourceExtension) {
  raw = untrusted(raw);
  if (!validLibItem(raw)) throw new Error('本机保存的脚本格式不对');
  const deletedAt = ((await chrome.storage.local.get('libDeleted')).libDeleted || {})[raw.id] || 0;
  const cur = c.libIndex.find((x) => x.id === raw.id);
  if (deletedAt >= raw.savedAt || (cur && cur.savedAt >= raw.savedAt)) return { ok: true, skipped: true };
  // 不带本机文件路径。这个扩展自己录的照常用；别的扩展 ID 存的按导入的录制包对待（不用页面 SDK，实时身份不跟随重定向）
  const events = raw.events.map(PR_EXPORTER.stripUpload);
  const own = sourceExtension === chrome.runtime.id && !raw.imported;
  const item = { ...raw, events, imported: !own, state: { ...raw.state, recording: false }, settings: c.settings };
  c.libIndex = [libEntryOf(item), ...c.libIndex.filter((x) => x.id !== item.id)];
  await chrome.storage.local.set({ ['lib:' + item.id]: item, libIndex: c.libIndex });
  bridgeNotify('libraryChanged');
  return { ok: true };
}
// ---------- 自动更新：写文件前先确认空闲，写完立刻重新加载（否则页面里注入的是新代码、后台还是旧代码）----------
let updateUntil = 0;
let activeOps = 0; // 进行中的回放、接口调用（包括还没占上标签页的准备阶段）
const updateBusy = (c) => !!(activeOps || stopInFlight || c.state.recording || aiRunning || runningTabs.size || callingTabs.size);
function assertNotUpdating() {
  if (Date.now() < updateUntil) throw new Error('扩展正在更新，请几秒后重试');
}
async function trackOp(fn) {
  assertNotUpdating();
  activeOps++;
  try { return await fn(); } finally { activeOps--; }
}
async function bridgeHandle(method, p) {
  const c = await load();
  switch (method) {
    case 'libraryManifest': {
      const all = (await chrome.storage.local.get('libDeleted')).libDeleted || {};
      const here = new Set(c.libIndex.map((x) => x.id));
      return { items: c.libIndex.map((x) => ({ id: x.id, savedAt: x.savedAt })), deleted: Object.entries(all).filter(([id]) => !here.has(id)).map(([id, at]) => ({ id, at })), autoReceiveShared: c.settings.autoReceiveShared === true };
    }
    case 'libraryGet': {
      const item = (await chrome.storage.local.get('lib:' + p.id))['lib:' + p.id];
      return item ? libraryChunk(p.id, item, p.offset, p.limit, p.tx) : null;
    }
    case 'libraryRestore': {
      const text = joinChunks(libImports, p);
      if (text === null) return { ok: true };
      return restoreLibItem(c, JSON.parse(text), p.sourceExtension);
    }
    case 'libraryOffer':
      libraryOffers = Array.isArray(p.offers) ? p.offers.slice(0, 20) : [];
      return { ok: true };
    case 'sharedApply': {
      const text = joinChunks(sharedParts, p);
      if (text === null) return { ok: true };
      return applySharedItem(c, JSON.parse(text), p);
    }
    case 'sharedRemove': return removeSharedItem(c, String(p.id || ''), p.expectAt);
    case 'bridgeReply': {
      const w = bridgeWaits.get(String(p.req || ''));
      if (w) (p.ok ? w.resolve(p.data) : w.reject(new Error(String(p.error || '桥接处理失败'))));
      return { ok: true };
    }
    case 'bridgeProgress': {
      const w = bridgeWaits.get(String(p.req || ''));
      const n = (x) => (Number.isFinite(x) ? x : 0);
      if (w) w.progress({ done: n(p.done), total: n(p.total), received: n(p.received) });
      return { ok: true };
    }
    case 'lanState':
      lanInfo = p && p.on ? p : { on: false };
      if (!lanInfo.on) await chrome.storage.session.remove('lan').catch(() => {}); // 在别的浏览器里关掉了
      return { ok: true };
    case 'sharedState':
      // 只带提示的是共享、停止共享的结果；列表在每次同步时整份发
      sharedInfo = {
        ready: true,
        shared: Array.isArray(p.shared) ? p.shared.slice(0, 1000) : sharedInfo.shared,
        offers: Array.isArray(p.offers) ? p.offers.slice(0, 100) : sharedInfo.offers,
        notices: [...sharedInfo.notices, ...(Array.isArray(p.notices) ? p.notices.map(String) : [])].slice(-10),
      };
      return { ok: true };
    case 'updatePrepare':
      if (c.settings.autoUpdate === false) return { ok: false, disabled: true };
      if (updateBusy(c)) return { ok: false, busy: true };
      updateUntil = Date.now() + 120000;
      return { ok: true };
    case 'updateAbort':
      updateUntil = 0;
      return { ok: true };
    case 'updateReload':
      if (c.settings.autoUpdate === false) throw new Error('自动更新已关闭');
      if (updateBusy(c)) return { ok: false, busy: true };
      await persist(true);
      setTimeout(() => chrome.runtime.reload(), 150); // 先把这次的响应发回去
      return { ok: true };
    case 'list': {
      const out = [];
      for (const e of c.libIndex) { try { out.push(recordingSummary(await getLibItem(c, e.id))); } catch (err) { /* skip */ } }
      return out;
    }
    case 'get': {
      const item = await getLibItem(c, p.recording);
      const out = buildItem(item);
      const A = out.analysis;
      return {
        id: item.id, name: A.name, description: A.description, startUrl: PR_EXPORTER.maskUrl(A.startUrl, true),
        steps: A.steps.map((s, i) => ({ index: i + 1, desc: s.desc, apis: [...new Set(s.requests.map((r) => r.api))] })),
        params: A.params,
        paramInfo: A.paramInfo,
        apis: A.apis.map((a) => ({
          name: a.name, fn: a.fn, title: a.title, description: a.description, returns: a.returns, ignore: a.ignore,
          url: a.url, status: a.status, contentType: a.contentType, triggeredBy: a.triggeredBy, count: a.count,
          params: a.editParams, paramNotes: a.paramMeta, responseSchema: a.schema, responseSample: a.sample,
        })),
        tools: out.tools,
        analysisPrompt: out.prompt,
      };
    }
    case 'script': {
      const item = await getLibItem(c, p.recording);
      return { name: item.name, script: buildItem(item).script };
    }
    case 'run':
    case 'call': {
      const item = await getLibItem(c, p.recording);
      const tag = { source: p.source === 'http' ? 'http' : 'ai', mode: method === 'call' ? 'api' : p.mode || 'ui', api: method === 'call' ? String(p.api || '') : '', params: method === 'call' ? p.args : p.params, t0: Date.now() };
      let result;
      try {
        // 已经交给页面去发、说不准发没发的错误：按结果返回，不然传回桥接只剩一句话，调用方分不清
        const sure = (e) => { if (e && e.unknown) return { ok: false, unknown: true, error: String(e.message || e) }; throw e; };
        result = await trackOp(async () => (method === 'call' ? callApi(item, p.api, p.args, p).catch(sure) : runRecording(item, p)));
      } catch (e) { await reportRun(item, { ...tag, error: e }); throw e; }
      await reportRun(item, { ...tag, result });
      return result;
    }
    case 'saveDocs': return saveDocsTo(c, p.recording, p.docs || {});
    case 'setStepWaits': return setStepWaits(c, p.recording, p.waits);
    // 桥接问这条脚本跑一次最多要多久（没给 timeout_ms 时按各步设的等待放宽），按这个时间等回放结果
    case 'runBudget': return { ms: runTimeout(buildItem(await getLibItem(c, p.recording)).bundle, { timeoutAuto: true }) };
    case 'exportPackage': return packageOf(await getLibItem(c, p.recording));
    case 'importPackage': return importPackage(c, p.pkg);
    case 'mergeRecordings': return mergeRecordings(c, p);
    default: throw new Error('未知方法 ' + method);
  }
}
function bridgeConnect() {
  if (!cache || !cache.settings.bridgeEnabled || !cache.settings.bridgeUrl) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  bridgeRejected = ''; // 这次还被拒的话，桥接马上会再发一次原因
  try { ws = new WebSocket(cache.settings.bridgeUrl); } catch (e) { ws = null; return; }
  const sock = ws;
  sock.onopen = async () => {
    // 实例 ID：每个 Chrome 用户资料里的扩展各有一个，桥接据此区分多个资料、替换同一资料的旧连接
    const instanceId = await ensureInstanceId();
    if (ws !== sock || sock.readyState !== 1) return;
    // profile：多个浏览器资料都装了扩展时给桥接看的名字（设置里可以填，没填就空着，桥接按 instanceId 区分）
    const profile = String((cache && cache.settings.profileLabel) || '').slice(0, 40);
    sock.send(JSON.stringify({ type: 'hello', version: chrome.runtime.getManifest().version, instanceId, profile, capabilities: ['librarySync', 'selfUpdate', 'sharedSync', 'lanSync', 'report'] }));
    reportFlushSoon(3000); // 桥接没开时排着的上报，连上后补交
    clearInterval(wsKeep);
    wsKeep = setInterval(() => { if (ws === sock && sock.readyState === 1) sock.send(JSON.stringify({ type: 'ping' })); }, 20000);
    // 局域网同步开着（这次浏览器会话里打开过）：重连后再告诉桥接一次，桥接重启过也能接着开
    // 带上这次开启的编号：在这期间被别的浏览器关掉过的，桥接不会再打开
    const { lan } = await chrome.storage.session.get('lan').catch(() => ({}));
    if (lan && lan.on) {
      bridgeRequest('lanSet', { on: true, resume: lan.session || '', code: lan.code }).then((info) => {
        lanInfo = info && info.on ? info : { on: false };
        if (info && info.on) chrome.storage.session.set({ lan: { on: true, code: info.code, session: info.session } }).catch(() => {});
        else chrome.storage.session.remove('lan').catch(() => {});
      }, () => {});
    }
  };
  sock.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    // 桥接没认这个扩展：记下原因给弹窗看（怎么放行），连接由桥接关掉
    if (m && m.type === 'rejected') { bridgeRejected = String(m.reason || '桥接没认这个扩展').slice(0, 300); return; }
    if (!m || m.type !== 'request') return;
    bridgeRejected = '';
    try {
      const data = await bridgeHandle(m.method, m.params || {});
      if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'response', id: m.id, ok: true, data }));
    } catch (e) {
      if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'response', id: m.id, ok: false, error: String((e && e.message) || e) }));
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    clearInterval(wsKeep);
    wsKeep = null;
    // 下次连上的可能是旧版桥接（不支持共享）：等它发来共享状态再显示共享按钮；收了一半的分段也不要了
    sharedInfo = { ready: false, shared: [], offers: [], notices: sharedInfo.notices };
    lanInfo = { on: false };
    for (const w of bridgeWaits.values()) w.reject(new Error('桥接连接断开了'));
    bridgeWaits.clear();
    sharedParts.clear();
    libImports.clear();
    libExports.clear();
  };
  sock.onerror = () => {};
}
chrome.alarms.create('bridge', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'bridge') return;
  load().then(bridgeConnect);
  if (bridgeConnected() && !rqTimer) reportFlushSoon(0); // 交给桥接失败过、一直连着没重连的，也定期再试
});

// ======================= 消息 =======================
const liveRequests = new Map();
const LIVE_HEADER = /authorization|token|csrf|xsrf|api[-_]?key|signature|^sign$|credential/i;
// 页面最新的鉴权头：名字像鉴权的，和导出时会打码的非标准长串头（x-gw-auth 这类）；页面每次现算的反爬串不记（直接请求不拿它发）
const liveHeader = (name, value) => (LIVE_HEADER.test(name) || PR_EXPORTER.secretHeader(name, value)) && !PR_EXPORTER.antiKey(name) && !/^cookie$/i.test(name);
const SHARED_HEADER = /^(authorization|x-csrf-token|x-xsrf-token|x-token|token|x-auth-token|x-access-token)$/i;
function watchLiveRequest(d) {
  if (!cache || d.tabId < 0 || !d.documentId || !d.initiator || d.url.length > 8192) return;
  const url = new URL(d.url);
  // 按目标接口记（见 liveForCall）：页面在 app.x、接口在 api.x 时，直调同一个接口也能补上页面刚用过的鉴权头
  const sites = [siteOf(url.href), siteOf(d.initiator)].filter(Boolean);
  if (!netTabs(cache).includes(d.tabId) && !captures.has(d.tabId) && !callingTabs.has(d.tabId) &&
      !cache.libIndex.some((item) => sites.includes(siteOf(item.startUrl)))) return;
  const headers = Object.fromEntries((d.requestHeaders || []).filter((h) =>
    typeof h.value === 'string' && h.value.length <= 8192 && liveHeader(h.name, h.value)).map((h) => [h.name.toLowerCase(), h.value]));
  const fields = Object.fromEntries([...url.searchParams].filter(([k, v]) => PR_EXPORTER.sensitiveKey(k) && !PR_EXPORTER.antiKey(k) &&
    !/password|passwd|pwd|pin|otp|code/i.test(k) && v.length <= 4096));
  if (!Object.keys(headers).length && !Object.keys(fields).length) return;
  const put = (scope, data) => {
    const key = JSON.stringify([d.tabId, d.documentId, scope]);
    const previous = liveRequests.get(key);
    const now = Date.now();
    const old = previous?.expires > now ? previous : null;
    const update = (before, after) => Object.fromEntries(Object.entries({ ...before, ...after }).slice(-32));
    liveRequests.delete(key);
    liveRequests.set(key, { headers: update(old?.headers, data.headers), fields: update(old?.fields, data.fields), expires: now + 300000 });
    while (liveRequests.size > 256) liveRequests.delete(liveRequests.keys().next().value);
  };
  put(url.origin + url.pathname, { headers, fields });
  // 会话类鉴权头（x-gw-auth、x-auth-token 这类，名字带 auth / token / session、不是签名）整个站点通用：
  // 页面刚给别的接口发过，直调这个接口也能补上；签名类只认同一路径
  const shared = Object.fromEntries(Object.entries(headers).filter(([k]) => SHARED_HEADER.test(k) || (/auth|token|session/i.test(k) && !/sign/i.test(k))));
  if (Object.keys(shared).length) put(url.origin, { headers: shared });
}
chrome.webRequest?.onSendHeaders.addListener(watchLiveRequest, { urls: ['http://*/*', 'https://*/*'], types: ['xmlhttprequest'] }, ['requestHeaders']);
function liveForCall(tabId, docId, url) {
  if (!docId) return null;
  const u = new URL(url);
  const get = (scope) => {
    const r = liveRequests.get(JSON.stringify([tabId, docId, scope]));
    return r?.expires > Date.now() ? r : null;
  };
  const current = get(u.origin + u.pathname);
  const shared = get(u.origin);
  return { headers: { ...shared?.headers, ...current?.headers }, fields: current?.fields || {} };
}
const CONTENT_MESSAGES = new Set(['hello', 'event', 'updateEvent', 'secret', 'stop', 'realInput', 'replayProgress', 'replayNetwork']);
function replayContext(msg, sender) {
  const context = replayContexts.get(msg.token);
  if (!context || context.tabId !== sender.tab?.id || context.frameId !== sender.frameId ||
      (context.docId && context.docId !== sender.documentId)) return null;
  return context;
}
// 改编辑区、存回脚本库的消息：进行中时共享来的更新不碰编辑区（不然改了一半的内容会被换掉）
const EDIT_MESSAGES = new Set(['start', 'stop', 'restartAtEntry', 'clear', 'deleteEvent', 'deleteEvents', 'setParam', 'setOptional', 'setMeta', 'saveApiOverrides', 'saveToLibrary', 'saveAiDocs', 'libOpen', 'updateEvent']);
let editing = 0;
async function handle(msg, sender) {
  if (!EDIT_MESSAGES.has(msg.type)) return handleMessage(msg, sender);
  editing++;
  try { return await handleMessage(msg, sender); } finally { editing--; }
}
async function handleMessage(msg, sender) {
  const c = await load();
  if (sender.tab && sender.url !== chrome.runtime.getURL('popup/popup.html') &&
      !sender.url?.startsWith(chrome.runtime.getURL('popup/popup.html') + '?')) {
    if (!CONTENT_MESSAGES.has(msg.type)) return { error: '未授权的消息' };
    if (['updateEvent', 'secret', 'stop'].includes(msg.type) &&
        !recordingTab(c, sender.tab.id)) return { error: '当前标签页未在录制' };
  }
  switch (msg.type) {
    case 'hello': {
      // 录制中的标签页打开的新标签页（第 k 个）也照样录：操作记下 tab: k，回放时到回放中新开的第 k 个标签页里做
      const tabNo = sender.tab && !runningTabs.has(sender.tab.id) ? recTabNo(c, sender.tab.id) : 0;
      const rec = !!(c.state.recording && sender.tab && (sender.tab.id === c.state.tabId || tabNo));
      const capture = !!(sender.tab && (captures.has(sender.tab.id) || (c.state.recording && (c.state.childTabs || []).includes(sender.tab.id))));
      if (rec && sender.frameId === 0) { // iframe 加载不算一步，只记顶层页面的跳转
        const last = lastStep(c);
        const dup = last && last.url === msg.url && (last.tab || 0) === tabNo && (last.type === 'navigate' || Date.now() - last.ts < 1500) && Date.now() - last.ts < 3000;
        if (!dup) addEvent(c, Object.assign({ kind: 'step', type: 'navigate', id: uid(), ts: Date.now(), url: msg.url, title: msg.title }, tabNo ? { tab: tabNo } : {}));
      }
      const { maxBodyKB, maskPasswords, altExtract, recordScroll } = c.settings;
      return { recording: rec, capture, settings: { maxBodyKB, maskPasswords, altExtract, recordScroll }, counts: counts(c) };
    }
    case 'event': {
      const ev = msg.event;
      if (!ev || typeof ev !== 'object' || !sender.tab || (ev.kind !== 'step' && ev.kind !== 'request') ||
          !Number.isFinite(ev.ts) || typeof ev.id !== 'string' || ev.id.length > 128) return { ignored: true };
      if (!c.state.recording || !sender.tab || sender.tab.id !== c.state.tabId) {
        // 录制中的标签页打开的新标签页（详情页、导出页、对账中心）：请求和操作都记，标上是第几个新标签页
        const tabNo = c.state.recording && !runningTabs.has(sender.tab.id) ? recTabNo(c, sender.tab.id) : 0;
        if (tabNo) {
          if (ev.kind === 'request') await ingestRequest(c, Object.assign(senderUrls(ev, sender), { otherTab: true, tab: tabNo }));
          else addEvent(c, Object.assign(ev, { tab: tabNo }, sender.frameId ? { frame: { url: sender.url || ev.url } } : {}));
          return { counts: counts(c) };
        }
        // 不是录制中的标签页：回放抓包时收下请求
        const cap = sender.tab && captures.get(sender.tab.id);
        if (cap && ev.kind === 'request' && keepRequest(ev, c.settings)) addCapture(cap, ev, sender);
        return { ignored: !cap };
      }
      // 回放中的标签页：真实输入产生的步骤和请求都不能混进当前录制（若开启了回放抓包则交给 captures）
      if (runningTabs.has(sender.tab.id)) {
        const cap = captures.get(sender.tab.id);
        if (cap && ev.kind === 'request' && keepRequest(ev, c.settings)) addCapture(cap, ev, sender);
        return { ignored: true };
      }
      // 来自 iframe：步骤记下所在框架（回放时按地址找到这个框架再执行）；请求的页面地址见 senderUrls
      if (ev.kind === 'step' && sender.frameId) ev.frame = { url: sender.url || ev.url };
      if (ev.kind === 'request') await ingestRequest(c, senderUrls(ev, sender));
      else addEvent(c, ev);
      return { counts: counts(c) };
    }
    case 'secret': {
      // 录制中的密码框：明文只放在会话存储（内存里，不落盘、浏览器关掉就没了），用来把之后请求里的同一个值换成占位符
      if (!sender.tab || !recordingTab(c, sender.tab.id)) return { ok: false };
      const id = String(msg.id || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24);
      if (!id || typeof msg.value !== 'string') return { ok: false };
      const gen = secretGen;
      return withLock('secrets', async () => {
        const cur = await secretsOf();
        if (gen !== secretGen || !c.state.recording) return { ok: false };
        const list = cur.filter((x) => x.id !== id);
        if (msg.value.length >= 3) list.push({ id, value: msg.value });
        secretCache = list.slice(-20);
        if (c.settings.maskPasswords !== false && msg.value.length >= 3) {
          const cutoff = Date.now() - 5000;
          c.events = c.events.map((event) => event.kind === 'request' && event.ts >= cutoff ?
            PR_EXPORTER.scrubRequest(event, secretCache, true, c.settings.maskHeaders !== false) : event);
        }
        await chrome.storage.session.set({ secrets: secretCache }).catch(() => {});
        return { ok: true };
      });
    }
    case 'updateEvent': {
      const ev = c.events.find((e) => e.id === msg.id && (!sender.tab || e.kind === 'step'));
      if (ev) { Object.assign(ev, msg.patch); if (msg.patch && msg.patch.members) groupMembers(c, ev); persist(); }
      return { ok: !!ev };
    }
    case 'start': await trackOp(() => start(c, msg.tabId, !!msg.fresh)); return { ok: true };
    case 'restartAtEntry': {
      // 起始地址带会过期的参数：回到打开它的来源页，加载完再重新开始录制，“点进来”的那一步就能录进去
      const from = c.state.recording && c.state.entry && c.state.entry.from;
      if (!from || !/^https?:/i.test(from)) return { ok: false };
      const tabId = c.state.tabId;
      const recId = c.state.id;
      await chrome.tabs.update(tabId, { url: from });
      await sleep(300);
      const loaded = await waitTabComplete(tabId, 20000).then((t) => !!t && t.status === 'complete', () => false);
      // 等页面加载时用户停了录制、换了标签页或重新开始了一条：不动它；来源页没加载完也不重开
      if (!loaded || !c.state.recording || c.state.tabId !== tabId || c.state.id !== recId) return { ok: false };
      await trackOp(() => start(c, tabId, true));
      return { ok: true };
    }
    case 'stop': await stop(c); return { ok: true };
    case 'getData': {
      const rc = await reportCfg();
      const rqIndex = (await chrome.storage.local.get('rqIndex')).rqIndex || [];
      const reportInfo = { enabled: rc.enabled, stores: rc.stores, off: rc.off, platforms: PR_PLATFORMS.list(rc.platforms), queued: rqIndex.length, queuedBytes: rqIndex.reduce((n, x) => n + x.size, 0), pushError: reportPushError, bridge: reportBridgeStatus };
      return { report: reportInfo, state: c.state, events: c.events, settings: c.settings, apiOverrides: c.apiOverrides, aiDocs: c.aiDocs, aiStatus: c.aiStatus, counts: counts(c), libIndex: c.libIndex, libraryOffers, sharedInfo, lanInfo, centerShared: (await chrome.storage.local.get('centerShared')).centerShared || {}, lanPeer: (await chrome.storage.session.get('lanPeer').catch(() => ({}))).lanPeer || null, bridge: bridgeConnected(), bridgeRejected: bridgeConnected() ? '' : bridgeRejected };
    }
    case 'clear':
      c.events = [];
      c.apiOverrides = {};
      c.aiDocs = {};
      c.state = c.state.recording ? { ...c.state, id: uid(), name: '', imported: false } : { recording: false };
      await persist(true);
      return { ok: true };
    case 'deleteEvent':
    case 'deleteEvents': {
      const ids = new Set(msg.ids || [msg.id]);
      const firstStep = (list) => list.filter((e) => e.kind === 'step' && !e.frame).reduce((a, e) => (!a || e.ts < a.ts ? e : a), null);
      const first = firstStep(c.events);
      c.events = c.events.filter((e) => !ids.has(e.id));
      // 删掉的是语义步骤：它的成员（原始点击）重新出现
      for (const e of c.events) if (e.groupedIn && ids.has(e.groupedIn)) delete e.groupedIn;
      // 删掉了开头的顶层步骤（比如打开页面 + 登录），起始页面改成剩下第一个顶层步骤所在的页面
      if (first && ids.has(first.id)) {
        const next = firstStep(c.events);
        if (next && next.url) c.state.startUrl = next.url;
      }
      await persist(true);
      if (!c.state.recording) await syncLibrary(c);
      return { ok: true, deleted: ids.size };
    }
    case 'setParam': {
      // 修改输入参数的默认值 = 修改对应输入步骤录下的值（导出脚本的 PARAMS、回放、关联的接口字段都跟着变）
      const ev = c.events.find((e) => e.id === msg.id && e.kind === 'step' && /^(fill|select|upload|check)$/.test(e.type));
      if (!ev) throw new Error('找不到这个输入步骤');
      if (ev.sensitive) throw new Error('密码类参数不保存，回放时通过参数传入');
      // 只接受组件里已有的选项：单选填组里的选项，复选框填 true/false，多选下拉框填选项列表
      const optOf = (x) => { const t = String(x == null ? '' : x); return (ev.options || []).find((o) => o[0] === t) || (ev.options || []).find((o) => o[1] === t.trim()); };
      const listed = () => (ev.options || []).slice(0, 20).map((o) => o[1]).join('、');
      if (ev.type === 'check' || (ev.type === 'select' && Array.isArray(ev.value))) {
        if (ev.type === 'check' && !Array.isArray(ev.options)) {
          const b = { true: true, false: false, 1: true, 0: false }[String(msg.value)];
          if (b === undefined) throw new Error(`复选框只能填 true（勾选）或 false（不勾选）`);
          if (ev.recordedChecked === undefined) ev.recordedChecked = !!ev.checked;
          ev.checked = b;
        } else if (ev.type === 'check') {
          // 弹窗里按选项序号选（值可能重复，比如没写 value 的单选框都是 on）；手填的文字/值只认唯一的
          let opt = Number.isInteger(msg.index) ? ev.options[msg.index] : null;
          if (!opt) {
            const t = String(msg.value == null ? '' : msg.value).trim();
            const i = radioPick(ev.options, t);
            opt = i >= 0 ? ev.options[i] : null;
            if (opt) msg.index = i;
            if (!opt && ev.options.some((o) => String(o[1]).trim() === t || o[0] === t)) throw new Error(`单选项「${t}」对应好几个选项，分不清是哪个（可选：${listed()}）`);
          }
          if (!opt) throw new Error(`单选项里没有「${msg.value != null ? msg.value : `第 ${Number(msg.index) + 1} 个`}」（可选：${listed()}）`);
          if (ev.recordedText === undefined) { ev.recordedText = ev.optionText; ev.recordedRadio = ev.value; ev.recordedIndex = ev.optionIndex; }
          ev.optionIndex = msg.index;
          ev.value = opt[0];
          ev.optionText = opt[1];
        } else {
          const list = Array.isArray(msg.value) ? msg.value : [];
          // 原来就选着、但不在选项表里的（老录制只存了前 200 个选项）照样接受
          const had = Array.isArray(ev.value) ? ev.value.map(String) : [];
          // 先按值精确对（选项表里的、原来就选着的），再按显示文字
          const opts = list.map((x) => {
            const code = String(x);
            return (ev.options || []).find((o) => o[0] === code) || (had.includes(code) ? [code, code] : optOf(x));
          });
          const miss = list.filter((x, i) => !opts[i]);
          if (miss.length) throw new Error(`下拉框里没有选项：${miss.join('、')}（可选：${listed()}）`);
          if (ev.recordedValue === undefined) ev.recordedValue = ev.value;
          ev.value = opts.map((o) => o[0]);
          ev.optionText = opts.map((o) => o[1]).join(', ');
        }
        await persist(true);
        if (!c.state.recording) await syncLibrary(c);
        return { ok: true };
      }
      let v = String(msg.value == null ? '' : msg.value);
      // 下拉框：填选项文字或值都行，存成选项的值
      if (ev.type === 'select') {
        const opt = (ev.options || []).find((o) => o[0] === v) || (ev.options || []).find((o) => o[1] === v.trim());
        if (!opt) throw new Error(`下拉框里没有「${v}」这个选项（可选：${(ev.options || []).slice(0, 20).map((o) => o[1]).join('、')}）`);
        v = opt[0];
        if (ev.recordedValue === undefined) ev.recordedValue = ev.value;
        ev.optionText = opt[1];
      }
      if (ev.type === 'upload') { ev.value = v; await persist(true); if (!c.state.recording) await syncLibrary(c); return { ok: true }; }
      // 留着最初录到的值：接口字段和输入参数的关联是按录制值对上的，改了默认值也不能断
      if (ev.recordedValue === undefined) ev.recordedValue = ev.value;
      ev.value = v;
      await persist(true);
      if (!c.state.recording) await syncLibrary(c);
      return { ok: true };
    }
    case 'setOptional': {
      // 可选步骤：回放时页面上有这个元素就执行，没有就跳过（比如只在未登录时出现的登录步骤）
      const ids = new Set(msg.ids || []);
      let n = 0;
      for (const e of c.events) {
        if (e.kind !== 'step' || !ids.has(e.id)) continue;
        if (msg.optional) e.optional = true; else delete e.optional;
        n++;
      }
      await persist(true);
      if (!c.state.recording) await syncLibrary(c);
      return { ok: true, changed: n };
    }
    case 'setMeta':
      if (msg.name != null) c.state.name = String(msg.name).trim();
      if (msg.description != null) c.state.description = String(msg.description).trim();
      await persist(true);
      if (!c.state.recording) await syncLibrary(c);
      return { ok: true };
    case 'saveSettings': {
      const prevBridge = c.settings.bridgeUrl + c.settings.bridgeEnabled;
      const prevLabel = c.settings.profileLabel;
      const prevAuto = c.settings.autoReceiveShared;
      c.settings = { ...c.settings, ...msg.settings };
      await persist(true);
      if (prevAuto !== c.settings.autoReceiveShared) bridgeNotify('libraryChanged'); // 打开自动接收：让桥接马上把共享的发过来
      if (prevLabel !== c.settings.profileLabel) setActionTitle(c);
      // 名字在连上桥接时告诉它：改了名重新连一次，桥接马上用新名字
      if (prevBridge !== c.settings.bridgeUrl + c.settings.bridgeEnabled || prevLabel !== c.settings.profileLabel) { if (ws) ws.close(); ws = null; bridgeConnect(); }
      return { settings: c.settings };
    }
    case 'saveApiOverrides':
      c.apiOverrides = msg.apiOverrides || {};
      await persist(true);
      if (!c.state.recording) await syncLibrary(c);
      return { ok: true };
    case 'saveToLibrary': await syncLibrary(c); return { ok: true };
    case 'realInput': {
      const context = replayContext(msg, sender);
      const st = realTabs.get(context?.tabId);
      if (!st || st.token !== msg.token || sender.frameId !== 0 || st.inputPending) return { ok: false, error: '当前没有在用真实输入回放' };
      const tabId = context.tabId;
      const req = { ...msg.req };
      // 输入已经开始派发后出错（比如按下了但松开时调试连接断了）：结果未知，回放引擎不能再补一次模拟操作
      st.started = false;
      st.inputPending = true;
      try { return { ok: true, dialogs: await realInputAction(tabId, req) }; }
      catch (e) { return { ok: false, error: e.message, unknown: typeof e.unknown === 'boolean' ? e.unknown : !!st.started }; }
      finally { st.inputPending = false; }
    }
    case 'replayNetwork': {
      const context = replayContext(msg, sender);
      if (!context) return { entries: [] };
      const [r] = await chrome.scripting.executeScript({ target: context.target, world: 'MAIN', func: () => {
        const log = window.__PR_NET__?.log;
        if (!Array.isArray(log)) return [];
        const entries = [];
        let bytes = 0;
        for (const e of log.slice(-200).reverse()) {
          const size = JSON.stringify(e)?.length || 0;
          if (size > 2e6) continue;
          if (bytes + size > 4e6) break;
          bytes += size;
          entries.unshift(e);
        }
        return entries;
      } }).catch(() => []);
      return { entries: Array.isArray(r?.result) ? r.result.filter((e) => e && typeof e.url === 'string') : [] };
    }
    case 'replayProgress': {
      const runId = replayContext(msg, sender)?.runId;
      if (!activeRuns.has(runId) || typeof msg.data !== 'string' || msg.data.length > 4e6) return { ok: false };
      let data = null;
      try { data = JSON.parse(msg.data); } catch (e) { return { ok: false }; }
      const cur = replayProgress.get(runId);
      if (runId && data && typeof data.i === 'number' && (!cur || data.t >= cur.t)) replayProgress.set(runId, data);
      return { ok: true };
    }
    case 'aiAnalyze':
      assertNotUpdating();
      startAiJob(c); // 后台运行，进度和结果通过 getData 的 aiStatus 查看
      await sleep(50);
      return { ok: true, aiStatus: c.aiStatus };
    case 'aiDismiss':
      if (c.aiStatus && !c.aiStatus.running) await setAiStatus(c, null);
      return { ok: true };
    case 'getPrompt': return { prompt: PR_EXPORTER.build(c.events, c.settings, c.state, c.apiOverrides, c.aiDocs).prompt };
    case 'saveAiDocs': return saveDocsTo(c, 'current', msg.docs || {});
    case 'libGet': return { item: await getLibItem(c, msg.id) };
    case 'exportPackage': {
      // 不传 id：当前录制（先存进脚本库再导出）
      if (!msg.id) {
        if (!c.events.length) throw new Error('当前没有录制内容');
        return { pkg: packageOf({ id: c.state.id, name: defaultName(c), description: c.state.description || '', state: c.state, events: c.events, apiOverrides: c.apiOverrides, aiDocs: c.aiDocs, settings: c.settings }) };
      }
      return { pkg: packageOf(await getLibItem(c, msg.id)) };
    }
    case 'importPackage': return importPackage(c, msg.pkg);
    case 'libOpen': {
      if (c.state.recording) throw new Error('请先停止录制');
      const item = await getLibItem(c, msg.id);
      c.state = { ...item.state, recording: false, imported: !!item.imported };
      c.events = item.events;
      c.apiOverrides = item.apiOverrides || {};
      c.aiDocs = item.aiDocs || {};
      await persist(true);
      return { ok: true };
    }
    case 'libDelete':
      await deleteLibItem(c, msg.id);
      return { ok: true };
    case 'libShare': {
      if (!bridgeConnected()) throw new Error('桥接没有连接，暂时不能共享');
      if (!c.libIndex.some((x) => x.id === msg.id)) throw new Error('脚本库里没有这条脚本');
      // 等桥接真的改完再回：「停止共享」后马上删除，不能被当成在共享时删的（那会让别的环境也删）
      const r = await bridgeRequest('shareSet', { id: String(msg.id), on: msg.on === true }, 120000);
      const mine = (r && r.state && r.state.shared) || null;
      if (mine) sharedInfo = { ...sharedInfo, ready: true, shared: mine.slice(0, 1000) };
      return { ok: true, notices: (r && r.notices) || [] };
    }
    case 'sharedReceive': {
      if (!bridgeConnected()) throw new Error('桥接没有连接，暂时不能接收');
      const ids = (Array.isArray(msg.ids) ? msg.ids : []).map(String).slice(0, 200);
      ws.send(JSON.stringify({ type: 'event', event: 'sharedReceive', ids }));
      sharedInfo = { ...sharedInfo, offers: sharedInfo.offers.filter((x) => !ids.includes(x.id)) };
      return { ok: true };
    }
    case 'sharedDismiss':
      sharedInfo = { ...sharedInfo, notices: [] };
      return { ok: true };
    // 局域网同步的开关只记在这次浏览器会话里（chrome.storage.session）：关掉浏览器就没了，下次要重新打开
    case 'lanToggle': {
      const on = msg.on === true;
      const { lan } = await chrome.storage.session.get('lan');
      const info = await bridgeRequest('lanSet', { on, code: on && lan ? lan.code : undefined });
      if (on && info && info.on) await chrome.storage.session.set({ lan: { on: true, code: info.code, session: info.session } });
      else await chrome.storage.session.remove('lan');
      lanInfo = info && info.on ? info : { on: false };
      return { lanInfo };
    }
    case 'lanList': {
      const peer = { addr: String(msg.addr || '').trim().slice(0, 300), code: String(msg.code || '').trim().slice(0, 64) };
      const r = await bridgeRequest('lanList', peer, 20000);
      await chrome.storage.session.set({ lanPeer: peer }); // 这次会话里记着，不用每次重填
      return { list: r };
    }
    case 'lanReceive': {
      // 不在这里截断：超过一次能收的条数，桥接会把多出来的逐条列成失败，弹窗看得到
      const ids = [...new Set((Array.isArray(msg.ids) ? msg.ids : []).map(String))].slice(0, 2000);
      // 用户确认时这里每条的版本（没有 = 0）：桥接写入前核对，期间这里变过的不覆盖
      const expect = Object.fromEntries(ids.map((id) => [id, (c.libIndex.find((x) => x.id === id) || {}).savedAt || 0]));
      if (msg.expect && typeof msg.expect === 'object') for (const id of ids) if (Number.isFinite(msg.expect[id])) expect[id] = msg.expect[id];
      return bridgeRequest('lanReceive', { addr: String(msg.addr || ''), code: String(msg.code || ''), ids, expect }, 5 * 60 * 1000);
    }
    case 'centerList': {
      // 桥接连中心等 30 秒，这里多等一会儿：中心慢时报的是中心的原因，不是「桥接太旧」
      const list = await centerRequest('centerScripts', {}, 40000);
      // 团队共享的状态记下来（含还没传上去就先共享了的），脚本卡片的「⋯」按它显示；收过的记录里，脚本库里已经没有的清掉
      const shared = Object.fromEntries((Array.isArray(list.sharedIds) ? list.sharedIds : list.mine.filter((x) => x.shared).map((x) => x.id)).map((id) => [id, true]));
      const have = new Set(c.libIndex.map((x) => x.id));
      const recv = await withLock('centerRecv', async () => {
        const cur = (await chrome.storage.local.get('centerRecv')).centerRecv || {};
        const next = Object.fromEntries(Object.entries(cur).filter(([id]) => have.has(id)));
        await chrome.storage.local.set({ centerRecv: next, centerShared: shared });
        return next;
      });
      return { list, instanceId: await ensureInstanceId(), recv };
    }
    case 'centerReceive': {
      const items = (Array.isArray(msg.items) ? msg.items : []).filter((x) => x && Number.isSafeInteger(x.personId) && typeof x.id === 'string').slice(0, 2000).map((x) => ({ personId: x.personId, id: x.id, ...(typeof x.version === 'string' ? { version: x.version.slice(0, 128) } : {}) }));
      // 用户确认时这里每条的版本（没有 = 0）：桥接写入前核对，期间这里变过的不覆盖
      const expect = Object.fromEntries(items.map((x) => [x.id, (c.libIndex.find((y) => y.id === x.id) || {}).savedAt || 0]));
      if (msg.expect && typeof msg.expect === 'object') for (const x of items) if (Number.isFinite(msg.expect[x.id])) expect[x.id] = msg.expect[x.id];
      // 收的是中心上的哪一版，桥接每收一条就随脚本交过来记下（sharedApply 的 center）
      return centerRequest('centerReceive', { items, expect, ...(typeof msg.center === 'string' ? { center: msg.center } : {}) }, 5 * 60 * 1000);
    }
    case 'centerShare': {
      const id = String(msg.id || '');
      if (!c.libIndex.some((x) => x.id === id)) throw new Error('脚本库里没有这条脚本');
      const on = msg.on === true;
      const cfg = await reportCfg();
      // 中心上的脚本就是上报来的：上报关着、这条设成不上报，共享了队友也拿不到
      if (on && !cfg.enabled) throw new Error('要先在「设置 → 数据上报」打开上报开关，脚本才传得到中心');
      if (on && isOff(cfg, id)) throw new Error('这条设成了不上报，传不到中心：先在「⋯」里点「恢复上报」');
      const r = await centerRequest('centerShare', { id, on }, 40000);
      await withLock('centerRecv', async () => {
        const cur = (await chrome.storage.local.get('centerShared')).centerShared || {};
        if (on) setOwn(cur, id, true); else delete cur[id];
        await chrome.storage.local.set({ centerShared: cur });
      });
      // 中心还没有这条、或者中心上的比这里旧（上报关着时改过）：现在传一份。从中心收来以后没改过的不传（传了就是同样的内容又多一版）
      const local = c.libIndex.find((x) => x.id === id);
      const untouched = await receivedUntouched(c, id, typeof r.center === 'string' ? r.center : undefined);
      const upload = on && !untouched && (!r.exists || (local && local.savedAt > (Number(r.savedAt) || 0)));
      if (upload) await reportScriptSoon(id);
      return { ...r, uploading: upload };
    }
    // 补传：上报打开之前存的、在别的地方改过没传上去的。设成不上报的不传
    case 'centerUpload': {
      const cfg = await reportCfg();
      if (!cfg.enabled) throw new Error('要先在「设置 → 数据上报」打开上报开关');
      const ids = [];
      for (const id of [...new Set((Array.isArray(msg.ids) ? msg.ids : []).map(String))].slice(0, 2000)) {
        if (c.libIndex.some((x) => x.id === id) && !isOff(cfg, id) && !(await receivedUntouched(c, id))) ids.push(id);
      }
      for (const id of ids) await reportScriptSoon(id);
      return { queued: ids.length };
    }
    case 'libRestoreOffer':
      if (!bridgeConnected()) throw new Error('桥接没有连接，暂时不能恢复');
      ws.send(JSON.stringify({ type: 'event', event: 'libraryRestore', owner: String(msg.owner || '') }));
      libraryOffers = libraryOffers.filter((x) => x.owner !== msg.owner);
      return { ok: true };
    case 'libRun': {
      const item = await getLibItem(c, msg.id);
      const t0 = Date.now();
      const tag = { source: 'popup', mode: msg.mode || 'ui', params: msg.params, t0 };
      let result;
      try {
        result = await trackOp(async () => runRecording(item, { active: true, keepTab: true, params: msg.params || undefined, fresh: !!msg.fresh, newTab: !!msg.newTab, mode: msg.mode || 'ui' }));
      } catch (e) { await reportRun(item, { ...tag, error: e }); throw e; }
      await reportRun(item, { ...tag, result });
      return { result };
    }
    // 开关、店铺表、不上报：读改写放在一个锁里，两个窗口同时改不会互相盖掉
    case 'reportSet': return withLock('reportCfg', async () => {
      const cfg = (await chrome.storage.local.get('reportCfg')).reportCfg || {};
      const next = { enabled: msg.enabled === undefined ? cfg.enabled === true : msg.enabled === true, stores: { ...(cfg.stores || {}) } };
      for (const [k, v] of Object.entries(msg.stores || {})) {
        if (BAD_KEY(k) || !/^[\w.-]{1,40}$/.test(k)) continue;
        const name = String(v == null ? '' : v).trim().slice(0, 60);
        if (name) next.stores[k] = name; else delete next.stores[k];
      }
      await chrome.storage.local.set({ reportCfg: next });
      reportCfgDirty();
      // 关掉上报：还没交给桥接的也不发了（已经交给桥接的由桥接照常发）
      if (!next.enabled && cfg.enabled) { await reportDropQueued(); await chrome.storage.local.remove('rqScriptDue'); }
      if (next.enabled) reportFlushSoon(0);
      return { ok: true, cfg: next };
    });
    case 'reportOffSet': return withLock('reportCfg', async () => {
      const off = (await chrome.storage.local.get('reportOff')).reportOff || {};
      const id = String(msg.id || '');
      if (!id || BAD_KEY(id)) throw new Error('缺少脚本 id');
      if (msg.off) off[id] = true; else delete off[id];
      await chrome.storage.local.set({ reportOff: off });
      reportCfgDirty();
      if (msg.off) await reportDropQueued(id);
      return { ok: true };
    });
    case 'reportBridge': return { status: await reportBridge(msg.op, msg) };
    case 'bridgeReconnect': if (ws) ws.close(); ws = null; bridgeConnect(); await sleep(600); return { bridge: bridgeConnected(), bridgeRejected: bridgeConnected() ? '' : bridgeRejected };
    default:
      return { error: 'unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  handle(msg || {}, sender).then(sendResponse, (e) => sendResponse({ error: String((e && e.message) || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  for (const key of liveRequests.keys()) if (key.startsWith('[' + tabId + ',')) liveRequests.delete(key);
  const c = await load();
  if (c.state.recording && c.state.tabId === tabId) await stop(c);
  else if ((c.state.childTabs || []).includes(tabId)) {
    await netFlush(false, tabId);
    c.state.childTabs = (c.state.childTabs || []).filter((id) => id !== tabId);
    persist();
  }
});
// 录制中的标签页（和它打开的标签页）新开的标签页：里面的请求也算这次录制的（点开详情、导出在新标签页里发的接口）
// 回放中的标签页（和它打开的）新开的：记到那次回放下，里面的请求一起抓
function adoptReplayKid(tab) {
  if (tab.openerTabId == null) return;
  for (const kids of replayKids.values()) {
    if (kids.root !== tab.openerTabId && !kids.list.includes(tab.openerTabId)) continue;
    kids.list.push(tab.id);
    kids.at.set(tab.id, Date.now());
    runningTabs.add(tab.id);
    const cap = captures.get(kids.root);
    if (cap) { cap.kids = kids.list; captures.set(tab.id, cap); }
  }
}
async function onTabCreated(tab) {
  adoptReplayKid(tab); // 要在新页面问 hello 之前登记上，所以放在 await 前面
  const c = await load();
  if (!c.state.recording || tab.openerTabId == null || runningTabs.has(tab.openerTabId)) return;
  const mine = [c.state.tabId, ...(c.state.childTabs || [])];
  if (!mine.includes(tab.openerTabId) || mine.includes(tab.id)) return;
  c.state.childTabs = [...(c.state.childTabs || []), tab.id].slice(-30);
  // 按打开顺序编号（关掉了也不重排；继续录制接着往后排）：录下的步骤用它指明在第几个新标签页里
  c.state.tabNos = Object.assign({}, c.state.tabNos, { [tab.id]: (c.state.tabSeq || 0) + Object.keys(c.state.tabNos || {}).length + 1 });
  persist(true);
  // 新页面要是抢在登记前就问过 hello（当成不在录制）：补一次状态，让它开始录
  notifyTab(tab.id, c, false);
}
chrome.tabs.onCreated.addListener(onTabCreated);
// 录制中打开的第几个新标签页（不是就是 0）
const recTabNo = (c, tabId) => (c.state.recording && (c.state.childTabs || []).includes(tabId) && Number((c.state.tabNos || {})[tabId])) || 0;
// 这个标签页在录制：录制标签页，或者它新开的（回放中的不算）
const recordingTab = (c, tabId) => !!(c.state.recording && (c.state.tabId === tabId || (recTabNo(c, tabId) && !runningTabs.has(tabId))));

// 浏览器重启后标签页编号会重新分配，记下的“扩展开过的标签页”可能对到用户自己的标签页上：清掉
chrome.runtime.onStartup.addListener(() => { chrome.storage.local.remove('ourTabs').catch(() => {}); });
// 更新后打开着的页面里，旧的 content script 已失效（录不到接口、真实输入发不出去）：换上新的，不用用户刷新页面
async function reinjectOpenTabs() {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  await Promise.all(tabs.filter((t) => !t.discarded).map((t) => chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content/recorder.js'] }).catch(() => {})));
}
// 重新加载（自动更新、手动点）后定时器可能没了：靠这个事件唤醒后台，马上连回桥接
chrome.runtime.onInstalled.addListener((d) => {
  load().then(bridgeConnect);
  if (d.reason === 'update') reinjectOpenTabs().catch(() => {});
});

load().then((c) => { setBadge(!!c.state.recording); setRecKeep(!!c.state.recording); setActionTitle(c); bridgeConnect(); reportScriptsPending().catch(() => {}); });
