/* global PR_EXPORTER, PR_PLATFORMS */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const send = (msg) => chrome.runtime.sendMessage(msg).catch((e) => ({ error: String((e && e.message) || e) }));

// 线条图标（lucide 的路径），颜色跟着文字走
const svg = (d) => `<svg viewBox="0 0 24 24">${d}</svg>`;
const ICON = {
  warn: svg('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>'),
  share: svg('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98M15.41 6.51l-6.82 3.98"/>'),
  folder: svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
  chev: svg('<path d="m6 9 6 6 6-6"/>'),
  ok: svg('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
  err: svg('<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>'),
  spin: svg('<path d="M21 12a9 9 0 1 1-6.22-8.56"/>'),
  link: svg('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'),
  pin: svg('<path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>'),
  zap: svg('<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>'),
};
// 每 800ms 刷新一次：内容没变就不重写，免得按钮闪、鼠标悬停丢失
const shownHtml = new WeakMap();
const setHtml = (el, html) => { if (shownHtml.get(el) !== html) { shownHtml.set(el, html); el.innerHTML = html; } };

// ---------------- 下拉菜单 / 输入弹层 ----------------
// items: [{ label, desc, danger, sub: [...], run }]，'-' 是分隔线。菜单挂在 body 上，按按钮位置摆，放不下就往上、往左翻
let menuEls = [];
function closeMenus() {
  menuEls.forEach((m) => m.remove());
  menuEls = [];
}
function placeAt(el, rect, side) {
  const W = document.documentElement.clientWidth;
  const H = document.documentElement.clientHeight;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (!rect || (!rect.width && !rect.height)) { // 锚点按钮已经被重画掉了：放在中间
    el.style.left = Math.max(6, (W - w) / 2) + 'px';
    el.style.top = Math.max(6, (H - h) / 3) + 'px';
    return;
  }
  let left = side ? rect.left - w + 4 : rect.right - w;
  if (side && left < 6) left = rect.right - 4;
  let top = side ? rect.top - 4 : rect.bottom + 4;
  if (top + h > H - 6) top = Math.max(6, (side ? rect.bottom + 4 : rect.top - 4) - h);
  el.style.left = Math.max(6, Math.min(left, W - w - 6)) + 'px';
  el.style.top = top + 'px';
}
function openMenu(anchor, items, level = 0) {
  menuEls.splice(level).forEach((m) => m.remove());
  const m = document.createElement('div');
  m.className = 'menu';
  m.innerHTML = items.map((it, i) => (it === '-' ? '<hr />' : `<button class="mi${it.danger ? ' danger-text' : ''}${it.sub ? ' sub' : ''}" data-i="${i}">${esc(it.label)}${it.desc ? `<small>${esc(it.desc)}</small>` : ''}</button>`)).join('');
  document.body.appendChild(m);
  placeAt(m, anchor.getBoundingClientRect(), level > 0);
  menuEls.push(m);
  m.addEventListener('click', (e) => {
    const b = e.target.closest('.mi');
    if (!b) return;
    e.stopPropagation();
    const it = items[+b.dataset.i];
    if (it.sub) {
      m.querySelectorAll('.mi').forEach((x) => x.classList.toggle('hl', x === b));
      openMenu(b, it.sub, level + 1);
      return;
    }
    closeMenus();
    it.run();
  });
  m.addEventListener('mouseover', (e) => {
    const b = e.target.closest('.mi');
    if (!b || b.classList.contains('hl')) return;
    m.querySelectorAll('.mi').forEach((x) => x.classList.remove('hl'));
    if (items[+b.dataset.i].sub) { b.classList.add('hl'); openMenu(b, items[+b.dataset.i].sub, level + 1); } else menuEls.splice(level + 1).forEach((x) => x.remove());
  });
}
// 新建 / 重命名分组用的小弹层：回车确定，Esc 取消
function openPop(anchor, title, value, onOk) {
  closeMenus();
  const p = document.createElement('div');
  p.className = 'pop';
  p.innerHTML = `<b>${esc(title)}</b><input maxlength="30" /><div class="pop-btns"><button class="text sm" data-pop="0">取消</button><button class="primary sm" data-pop="1">确定</button></div>`;
  document.body.appendChild(p);
  placeAt(p, anchor.getBoundingClientRect(), false);
  menuEls.push(p);
  const inp = p.querySelector('input');
  inp.value = value || '';
  inp.focus();
  inp.select();
  const done = async (ok) => {
    if (!ok) return closeMenus();
    const name = inp.value.trim();
    if (!name) return toast('分组名不能为空');
    if ((await onOk(name)) !== false) closeMenus();
  };
  inp.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 中文输入法正在选字，回车是上屏
    if (e.key === 'Enter') done(true);
    if (e.key === 'Escape') { e.preventDefault(); done(false); }
  });
  p.addEventListener('click', (e) => { e.stopPropagation(); const b = e.target.closest('[data-pop]'); if (b) done(b.dataset.pop === '1'); });
}
document.addEventListener('click', (e) => { if (!e.target.closest('.menu, .pop, #btnMore, .dots, #btnNewGroup')) closeMenus(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuEls.length) { e.preventDefault(); closeMenus(); } });

let data = null;
let tab = null;
let activeTab = 'steps';
let lastEventSig = '';
let apiCntSig = '';
let refreshSeq = 0;
let savingOverrides = false;

// 显示时长按文字长度算，长消息停留更久；点击可提前关闭
function toast(text, ms) {
  document.querySelectorAll('.toast').forEach((x) => x.remove());
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  t.title = '点击关闭';
  t.onclick = () => t.remove();
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms || Math.min(8000, 1800 + text.length * 120));
}

async function refresh(force) {
  if (!force && savingOverrides) return;
  const seq = ++refreshSeq;
  const next = await send({ type: 'getData' });
  if (!next || next.error || seq !== refreshSeq || (!force && savingOverrides)) return;
  data = next;
  renderHeader();
  renderAiStatus();
  // 语义步骤的成员是录完之后才归组的（事件数不变），所以归组数/脚本库/末尾事件变更也要重画
  const tail = data.events[data.events.length - 1];
  const sh = data.sharedInfo || {};
  const rp = data.report || {};
  const libSig = (data.libIndex || []).map((x) => `${x.id}:${x.savedAt}`).join(',') + `|${data.bridge}|${JSON.stringify([sh.ready, sh.shared, (sh.offers || []).map((x) => [x.id, x.savedAt, x.name]), sh.notices, data.lanInfo, data.libraryOffers, rp.enabled, rp.off, rp.stores])}`;
  const evSig = `${data.events.length}:${data.events.reduce((n, e) => n + (e.groupedIn ? 1 : 0), 0)}:${tail ? `${tail.id}:${tail.value ?? ''}:${tail.commitTs ?? ''}` : ''}:${data.state.id}`;
  const sig = `${evSig}:${libSig}`;
  if (force || sig !== lastEventSig) {
    lastEventSig = sig;
    renderTimeline();
    if (activeTab === 'apis' && !document.activeElement.closest('.api')) renderApis();
    else if (data.state.recording) $('#cntApis').textContent = '';
    else if (evSig !== apiCntSig) {
      apiCntSig = evSig;
      try { $('#cntApis').textContent = PR_EXPORTER.analyze(data.events, data.settings, data.state, data.apiOverrides, data.aiDocs).apis.length || ''; } catch (e) { /* 只是计数 */ }
    }
    if (activeTab === 'library') renderLibrary();
  }
  if (activeTab === 'settings') renderReport();
}

let entryShown = null;
function renderHeader() {
  const st = data.state || {};
  const rec = !!st.recording;
  const here = rec && tab && st.tabId === tab.id;
  const paused = !rec && data.events.length > 0;
  $('#dot').classList.toggle('on', rec);
  $('#dot').classList.toggle('paused', paused);
  $('#status').className = 'status' + (rec ? ' on' : paused ? ' paused' : '');
  $('#status').textContent = rec ? (here ? '录制中' : '正在录制其他标签页') : paused ? '已停止' : '未录制';
  const label = String(data.settings.profileLabel || '').trim();
  $('#profileName').hidden = !label;
  $('#profileName').textContent = label;
  $('#profileName').title = `这个浏览器叫「${label}」，在「设置」里改`;
  // 只算顶层步骤：归到语义步骤下的原始操作不算（和导出的步骤数一致）
  const member = grouping(data.events).member;
  const nTop = data.events.filter((e) => e.kind === 'step' && !member.has(e.id)).length;
  $('#nSteps').textContent = nTop;
  $('#nReqs').textContent = data.counts.requests;
  $('#cntSteps').textContent = nTop + data.counts.requests || '';
  $('#cntLib').textContent = (data.libIndex || []).length || '';
  $('#btnStart').hidden = rec;
  setHtml($('#btnStart'), `<i class="rec-dot"></i>${data.events.length ? '重新录制' : '开始录制'}`);
  $('#btnContinue').hidden = rec || !data.events.length;
  $('#btnStop').hidden = !rec;
  const n = $('#notice');
  if (rec && !here && !n.dataset.sticky) {
    n.hidden = false;
    if (!n.dataset.other) {
      n.dataset.other = '1';
      n.innerHTML = ICON.warn + '正在录制另一个标签页。<button id="goRec">切换过去</button><button id="recHere">改为录制当前页</button>';
      $('#goRec').onclick = () => chrome.tabs.update(st.tabId, { active: true });
      $('#recHere').onclick = () => start(false);
    }
  } else if (!n.dataset.sticky) {
    n.hidden = true;
    delete n.dataset.other;
  }
  // 起始地址带会过期的参数（令牌、签名、时间戳）：以后回放直接打开它多半已失效，提醒回到来源页再点进来录（每次录制提醒一次）
  if (rec && here && st.entry && entryShown !== st.id && !n.dataset.sticky) {
    entryShown = st.id;
    const keys = esc((st.entry.removed || []).join('、'));
    let from = '';
    try { from = st.entry.from ? new URL(st.entry.from).host + new URL(st.entry.from).pathname : ''; } catch (e) { /* ignore */ }
    showNotice(`这个页面的地址带会过期的参数（${keys}），以后回放直接打开它可能已经失效。` + (from
      ? `它是从 <b>${esc(from)}</b> 打开的，建议回到那里再点进来，把“点进来”这一步也录进去。<button id="goEntry">回到来源页重新录制</button>`
      : '建议从站点首页开始录制，把点进这个页面的那一步也录进去。'));
    const go = $('#goEntry');
    if (go) go.onclick = async () => { hideNotice(); await send({ type: 'restartAtEntry' }); refresh(true); };
  }
  const b = $('#bridge');
  b.classList.toggle('on', !!data.bridge);
  b.textContent = data.bridge ? '已连接' : '未连接';
  $('#bridgeState').textContent = data.bridge ? '已连接' : (data.bridgeRejected || '未连接（请先运行 node bridge/server.js）');
  $('#bridgeBox').classList.toggle('on', !!data.bridge);
  b.title = !data.bridge && data.bridgeRejected ? data.bridgeRejected : '本地 AI 桥接服务（供 Claude Code / Accio 等调用）';
  const nm = $('#recName');
  if (document.activeElement !== nm) nm.value = st.name || '';
  nm.placeholder = data.aiDocs && data.aiDocs.title ? `AI 建议：${data.aiDocs.title}` : '给录制起个名字，停止后自动存入脚本库';
  const has = data.events.length > 0;
  ['#btnExportJs', '#btnCopyJs', '#btnMore'].forEach((s) => { $(s).disabled = !has; });
  $('.foot-name').classList.toggle('none', !has);
  $('#footName').textContent = has ? st.name || (data.aiDocs && data.aiDocs.title) || '未命名录制' : '暂无录制';
}

// 提示会一直显示，直到点 × 关闭（弹窗每 800ms 刷新一次，不能依赖自动隐藏）
function showNotice(html, kind) {
  const n = $('#notice');
  n.hidden = false;
  n.className = 'notice' + (kind === 'error' ? ' error' : '');
  n.dataset.sticky = '1';
  delete n.dataset.other;
  n.innerHTML = '<button class="x" title="关闭">×</button>' + ICON.warn + html;
  n.querySelector('.x').onclick = hideNotice;
}
function hideNotice() {
  const n = $('#notice');
  n.hidden = true;
  n.className = 'notice';
  delete n.dataset.sticky;
}

// AI 解读在后台运行，这里显示进度和失败原因；失败信息一直保留到手动关闭或下次解读
let aiSeen = null;
let aiHtml = '';
function renderAiStatus() {
  const st = data.aiStatus;
  const running = !!(st && st.running);
  const btn = $('#btnAi');
  btn.disabled = running;
  btn.textContent = running ? '分析中…' : '✨ AI 解读接口';
  if (aiSeen && aiSeen.running && st && st.ok && st.startedAt === aiSeen.startedAt) {
    toast(`AI 解读完成，已解读 ${st.apis} 个接口`);
    if (activeTab === 'apis') renderApis();
  }
  aiSeen = st;
  const mine = st && (running || !st.recId || st.recId === data.state.id);
  let html = '';
  let cls = '';
  if (mine && running) {
    cls = 'running';
    html = `AI 正在分析${st.model ? '（' + esc(st.model) + '）' : ''}… 已用 ${Math.round((Date.now() - st.startedAt) / 1000)} 秒，${st.chars ? '已收到 ' + st.chars + ' 字' : '等待返回'}
      <div class="tip">可以关掉弹窗，后台会继续分析，结果自动保存。</div>`;
  } else if (mine && st.error) {
    cls = 'error';
    html = `<button class="x" title="关闭">×</button><b>AI 解读失败</b><span class="time">${new Date(st.finishedAt || Date.now()).toLocaleTimeString()}</span>
      <div>${esc(st.error)}</div>
      <div class="tip">检查「设置」里的接口类型、Base URL、API Key 和模型；也可以「复制提示词」交给任意 AI，再「粘贴 AI 结果」。</div>`;
  }
  if (html === aiHtml) return;
  aiHtml = html;
  const box = $('#aiStatus');
  box.className = 'aistatus ' + cls;
  box.innerHTML = html;
  box.hidden = !html;
  const x = box.querySelector('.x');
  if (x) x.onclick = async () => { await send({ type: 'aiDismiss' }); refresh(true); };
}

function shortUrl(u) {
  try { const x = new URL(u); return x.pathname + x.search; } catch (e) { return u; }
}

// ---------------- 时间线（含编辑模式：批量删除步骤） ----------------
let tlEditing = false;
const tlSel = new Set();
let tlAnchor = null; // Shift 连选的起点
let tlShown = [];    // 当前列表里显示的事件 id，按顺序（含展开的原始操作）
const tlOpen = new Set(); // 展开了原始操作的语义步骤 id
// 录制中新录进来的一行闪一下：按事件 id 认「新的」（切换显示请求、删掉末行、轮询重画都不算新）
const tlSeen = new Set();
let tlSeenRec = null; // tlSeen 记的是哪条录制的

const sortedEvents = () => [...data.events].sort((a, b) => a.ts - b.ts);
// 语义步骤（设置日期、选择选项、双击等）的成员：原始操作挂在它下面，不单独占一行。
// 和导出的规则一致：groupedIn 指向的步骤存在且带 members 才算成员；父步骤被删后成员自动回到顶层
function grouping(evs) {
  const groups = new Set(evs.filter((e) => e.kind === 'step' && Array.isArray(e.members)).map((e) => e.id));
  const children = new Map(); // 父步骤 id -> [成员]
  const member = new Set();
  for (const e of evs) {
    if (e.kind !== 'step' || !e.groupedIn || e.groupedIn === e.id || !groups.has(e.groupedIn)) continue;
    member.add(e.id);
    if (!children.has(e.groupedIn)) children.set(e.groupedIn, []);
    children.get(e.groupedIn).push(e);
  }
  return { children, member };
}
const TYPE_LABEL = { click: '点击', dblclick: '双击', contextmenu: '右键', hover: '悬停', fill: '输入', select: '选择', check: '勾选', press: '按键', scroll: '滚动', drag: '拖动', navigate: '打开', url: '路由', extract: '提取', upload: '上传' };
const typeLabel = (e) => (e.type === 'fill' && e.pick === 'date' ? '日期' : e.type === 'fill' && e.pick === 'choice' ? '选择' : TYPE_LABEL[e.type] || e.type);

function renderTimeline() {
  const showReqs = $('#showReqs').checked;
  const evs = sortedEvents();
  const g = grouping(evs);
  const list = evs.filter((e) => !g.member.has(e.id) && (showReqs || e.kind === 'step'));
  // 展开的语义步骤后面紧跟它的原始操作（缩进显示）
  const rows = [];
  for (const e of list.slice(-400)) {
    rows.push({ e, sub: false });
    const kids = g.children.get(e.id);
    if (kids && tlOpen.has(e.id)) kids.forEach((k) => rows.push({ e: k, sub: true }));
  }
  for (const id of tlOpen) if (!g.children.has(id)) tlOpen.delete(id);
  tlShown = rows.map((r) => r.e.id);
  // 新录进来的：这条录制里之前没见过的事件。刚打开弹窗、换了一条录制时，已有的都算见过
  let freshId = null;
  if (tlSeenRec !== data.state.id) {
    tlSeen.clear();
    evs.forEach((e) => tlSeen.add(e.id));
    tlSeenRec = data.state.id;
  } else {
    const fresh = evs.filter((e) => !tlSeen.has(e.id));
    fresh.forEach((e) => tlSeen.add(e.id));
    const shownIds = new Set(rows.map((r) => r.e.id));
    if (data.state.recording) freshId = (fresh.filter((e) => shownIds.has(e.id)).pop() || {}).id || null;
  }
  $('#emptyTip').hidden = evs.length > 0;
  const pick = () => (tlEditing ? '<span class="pick"></span>' : '');
  const del = (e) => (tlEditing ? '' : `<button class="del" data-id="${esc(e.id)}" title="删除">×</button>`);
  const html = rows.map(({ e, sub }) => {
    const sel = tlEditing && tlSel.has(e.id) ? ' sel' : '';
    if (e.kind === 'request') {
      const err = e.error || !(e.status >= 200 && e.status < 400);
      let host = '';
      try { host = new URL(e.url).host; } catch (x) { /* ignore */ }
      const sub2 = [host, e.endTs ? e.endTs - e.ts + ' ms' : '', e.responseBody ? e.responseBody.type : ''].filter(Boolean).map(esc).join(' · ');
      return `<li class="req${sel}${e.id === freshId ? ' is-new' : ''}" data-id="${esc(e.id)}">${pick(e)}<span class="ico"><span class="badge ${err ? 't-err' : 't-req'}">${esc(e.method)} ${esc(e.status || '×')}</span></span>
        <div class="body"><div class="main" title="${esc(e.url)}">${esc(shortUrl(e.url))}</div>
        <div class="sub">${sub2}</div></div>
        ${del(e)}</li>`;
    }
    const kids = sub ? null : g.children.get(e.id);
    const cls = e.type === 'extract' ? 't-extract' : e.type === 'navigate' || e.type === 'url' ? 't-nav' : kids ? 't-grp' : 't-act';
    let frameTag = '';
    if (e.frame) {
      let fh = '';
      try { fh = new URL(e.frame.url).host; } catch (x) { /* ignore */ }
      frameTag = `<span class="frametag" title="${esc(e.frame.url)}">iframe · ${esc(fh)}</span>`;
    }
    if (e.tab) frameTag += `<span class="frametag" title="录制时前面的操作新开的第 ${e.tab} 个标签页，回放时到新开的那个标签页里做">新标签页 ${e.tab}</span>`;
    // 原始操作由语义步骤负责回放，不单独设可选
    const opt = tlEditing || sub ? '' : `<button class="opt${e.optional ? ' on' : ''}" data-id="${esc(e.id)}" title="可选步骤：回放时页面上有这个元素就执行，没有就跳过（比如只在未登录时出现的登录）">可选</button>`;
    const grp = kids ? `<button class="grp${tlOpen.has(e.id) ? ' on' : ''}" data-grp="${esc(e.id)}" title="这一步是由几个原始操作合成的，回放时按这一步执行">${tlOpen.has(e.id) ? '收起原始操作' : `展开 ${kids.length} 个原始操作`}</button>` : '';
    const liCls = (sel + (e.optional && !sub ? ' optional' : '') + (sub ? ' member' : '') + (e.id === freshId ? ' is-new' : '')).trim();
    // 合成步骤的类型徽标显示「合成」，原来的类型（日期、选择、双击…）放到悬停提示里
    return `<li class="${liCls}" data-id="${esc(e.id)}">${pick(e)}<span class="ico"><span class="badge ${cls}"${kids ? ` title="${esc(typeLabel(e))}"` : ''}>${kids ? '合成' : esc(typeLabel(e))}</span></span>
      <div class="body"><div class="main" title="${esc(PR_EXPORTER.stepDesc(e))}">${esc(PR_EXPORTER.stepDesc(e))}${frameTag}${e.optional && !sub ? '<span class="opttag">可选 · 没有就跳过</span>' : ''}${!sub && PR_EXPORTER.stepWait(e) ? `<span class="opttag" title="回放时找这一步的元素最多等这么久（默认 10 秒），AI 用 set_step_wait 设的">最多等 ${Math.round(PR_EXPORTER.stepWait(e) / 1000)} 秒</span>` : ''}</div>
      ${e.target && !kids ? `<div class="sub" title="${esc((e.target.selectors || []).join('\n'))}">${esc((e.target.selectors || [])[0] || '')}</div>` : !e.target && cls === 't-nav' && e.url ? `<div class="sub" title="${esc(e.url)}">${esc(String(e.url).replace(/^https?:\/\//, ''))}</div>` : ''}${grp}</div>
      ${opt}${del(e)}</li>`;
  }).join('');
  const tl = $('#timeline');
  tl.classList.toggle('editing', tlEditing);
  const box = $('main');
  const atBottom = !tlEditing && activeTab === 'steps' && box.scrollTop + box.clientHeight >= box.scrollHeight - 20;
  tl.innerHTML = html;
  if (atBottom) box.scrollTop = box.scrollHeight;
  if (tlEditing) updateEditBar();
}

// 步骤触发的请求：从该步骤到下一个顶层步骤之间发出的请求（和导出时的归属规则一致：原始操作不算分界，它们的请求归语义步骤）
function ownRequests(evs, id, member) {
  const i = evs.findIndex((e) => e.id === id);
  const out = [];
  if (i < 0 || evs[i].kind !== 'step' || member.has(id)) return out;
  for (let k = i + 1; k < evs.length; k++) {
    if (evs[k].kind === 'step') { if (member.has(evs[k].id)) continue; break; }
    out.push(evs[k].id);
  }
  return out;
}
function pickEvent(id, range) {
  const evs = sortedEvents();
  const member = grouping(evs).member;
  const withReqs = $('#tlWithReqs').checked;
  const expand = (ids) => ids.flatMap((x) => (withReqs ? [x, ...ownRequests(evs, x, member)] : [x]));
  const a = tlShown.indexOf(tlAnchor);
  const b = tlShown.indexOf(id);
  if (range && a >= 0 && b >= 0) {
    expand(tlShown.slice(Math.min(a, b), Math.max(a, b) + 1)).forEach((x) => tlSel.add(x));
  } else {
    const on = !tlSel.has(id);
    expand([id]).forEach((x) => (on ? tlSel.add(x) : tlSel.delete(x)));
  }
  tlAnchor = id;
}
function selCounts() {
  let steps = 0;
  let reqs = 0;
  for (const e of data.events) if (tlSel.has(e.id)) { if (e.kind === 'step') steps++; else reqs++; }
  return { steps, reqs };
}
function updateEditBar() {
  const alive = new Set(data.events.map((e) => e.id));
  for (const id of tlSel) if (!alive.has(id)) tlSel.delete(id);
  const n = selCounts();
  $('#tlSel').textContent = tlSel.size ? `已选 ${n.steps} 步${n.reqs ? `、${n.reqs} 个请求` : ''}` : '已选 0 项';
  $('#tlDelete').disabled = !tlSel.size;
  $('#tlOpt').disabled = !n.steps;
  $('#tlNoOpt').disabled = !n.steps;
}
async function setSelOptional(optional) {
  const r = (await send({ type: 'setOptional', ids: [...tlSel], optional })) || {};
  toast(optional ? `已把 ${r.changed || 0} 个步骤设为可选：回放时页面上没有就跳过` : `已取消 ${r.changed || 0} 个步骤的可选`);
  tlSel.clear();
  tlAnchor = null;
  await refresh(true);
}
$('#tlOpt').onclick = () => setSelOptional(true);
$('#tlNoOpt').onclick = () => setSelOptional(false);
function setEditing(on) {
  tlEditing = on;
  tlSel.clear();
  tlAnchor = null;
  $('#tlEditBar').hidden = !on;
  $('#tab-steps .filter').hidden = on; // 编辑栏顶替筛选栏，用「完成」退出
  $('#btnEditTl').textContent = on ? '退出编辑' : '编辑';
  renderTimeline();
}

$('#timeline').addEventListener('click', async (e) => {
  // 展开 / 收起语义步骤的原始操作（编辑模式下也能展开，好单独选中成员）
  const g = e.target.closest('.grp');
  if (g) {
    const id = g.dataset.grp;
    if (tlOpen.has(id)) tlOpen.delete(id); else tlOpen.add(id);
    renderTimeline();
    return;
  }
  if (tlEditing) {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    if (e.shiftKey) window.getSelection().removeAllRanges();
    pickEvent(li.dataset.id, e.shiftKey);
    renderTimeline();
    return;
  }
  const o = e.target.closest('.opt');
  if (o) {
    await send({ type: 'setOptional', ids: [o.dataset.id], optional: !o.classList.contains('on') });
    return refresh(true);
  }
  const b = e.target.closest('.del');
  if (!b) return;
  await send({ type: 'deleteEvents', ids: [b.dataset.id] });
  refresh(true);
});
$('#showReqs').addEventListener('change', () => renderTimeline());
$('#btnEditTl').onclick = () => setEditing(!tlEditing);
$('#tlDone').onclick = () => setEditing(false);
$('#tlNone').onclick = () => { tlSel.clear(); tlAnchor = null; renderTimeline(); };
$('#tlDelete').onclick = async () => {
  if (!tlSel.size) return;
  const n = selCounts();
  if (!confirm(`删除所选的 ${n.steps} 个步骤、${n.reqs} 个请求？删除后不能恢复。`)) return;
  const r = await send({ type: 'deleteEvents', ids: [...tlSel] });
  tlSel.clear();
  tlAnchor = null;
  toast(!r || r.error ? '删除失败：' + ((r && r.error) || '后台没有响应') : `已删除 ${r.deleted} 项`);
  await refresh(true);
};

// ---------------- 接口参数编辑 ----------------
const display = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
function parseVal(text, orig) {
  if (typeof orig === 'string' || orig === undefined) return text;
  try { return JSON.parse(text); } catch (e) { return text; }
}
const SEC_NAME = { path: '路径', query: 'Query', body: 'Body' };

// 「输入参数」：录制时在输入框里填的内容。改这里就是改回放时填的值，关联的接口字段（{{参数}}）会跟着变
function renderParams(A) {
  const box = $('#paramBox');
  if (box.contains(document.activeElement)) return;
  const fills = A.steps.filter((s) => s.param && (s.type === 'fill' || s.type === 'select' || s.type === 'upload' || s.type === 'check'));
  box.hidden = !fills.length;
  if (!fills.length) return;
  box.innerHTML = '<div class="ptitle">输入参数 · 改这里就能换搜索内容<span>回放时填进输入框，接口里关联的字段会跟着变</span></div>' + fills.map((s) => {
    const n = A.steps.indexOf(s) + 1;
    const from = `<span class="pfrom">步骤 ${n}${s.frame ? ' · iframe' : ''}</span>`;
    const name = `<span class="pname" title="${esc(s.desc)}">${esc(s.param)}</span>`;
    // 单选、复选框、多选下拉框只能选组件里已有的选项：用下拉/勾选列表，不让手填
    const opt = (v, t, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(t)}</option>`;
    // 单选按序号提交：值可能重复（没写 value 的单选框都是 on）
    if (s.type === 'check' && Array.isArray(s.options)) {
      let cur = Number.isInteger(s.optionIndex) && s.options[s.optionIndex] ? s.optionIndex : s.options.findIndex(([v, t]) => t === s.optionText && v === s.value);
      if (cur < 0) cur = s.options.findIndex(([, t]) => t === s.optionText);
      return `<label class="prow">${name}<select data-param-step="${esc(s.id)}" data-param-index="1">${s.options.map(([, t], i) => opt(i, t, i === cur)).join('')}</select>${from}</label>`;
    }
    if (s.type === 'check') return `<label class="prow">${name}<select data-param-step="${esc(s.id)}">${opt('true', '勾选', s.checked)}${opt('false', '不勾选', !s.checked)}</select>${from}</label>`;
    if (s.type === 'select' && Array.isArray(s.value)) {
      // 选中的值不在选项表里（老录制只存了前 200 个选项）：也列出来，改别的项时不丢
      const opts = (s.options || []).concat(s.value.filter((v) => !(s.options || []).some((o) => o[0] === v)).map((v) => [v, v]));
      return `<div class="prow">${name}<span class="pmulti" data-param-multi="${esc(s.id)}">${opts.map(([v, t]) => `<label><input type="checkbox" value="${esc(v)}"${s.value.includes(v) ? ' checked' : ''} />${esc(t)}</label>`).join('')}</span>${from}</div>`;
    }
    return `<label class="prow">${name}
      <input data-param-step="${esc(s.id)}" value="${esc(s.sensitive ? '' : s.type === 'select' ? s.optionText || s.value || '' : s.value || '')}"${s.sensitive ? ' disabled placeholder="密码不保存，回放时通过参数传入"' : s.type === 'upload' ? ' placeholder="本机文件完整路径，多个用 | 分隔"' : s.type === 'select' ? ` title="${esc((s.options || []).map((o) => o[1]).join('、'))}"` : ''} />
      <span class="pfrom">步骤 ${n}${s.frame ? ' · iframe' : ''}</span></label>`;
  }).join('');
}
$('#paramBox').addEventListener('change', async (e) => {
  const multi = e.target.closest('[data-param-multi]');
  const inp = multi ? e.target : e.target.closest('input[data-param-step],select[data-param-step]');
  if (!inp) return;
  const value = multi ? [...multi.querySelectorAll('input:checked')].map((x) => x.value) : inp.value;
  const r = await send(Object.assign({ type: 'setParam', id: multi ? multi.dataset.paramMulti : inp.dataset.paramStep, value }, inp.dataset.paramIndex ? { index: Number(inp.value) } : {}));
  if (r && r.error) { showNotice(esc(r.error), 'error'); return; }
  inp.blur();
  const shown = multi ? [...multi.querySelectorAll('input:checked')].map((x) => x.parentElement.textContent).join('、') : inp.tagName === 'SELECT' ? inp.selectedOptions[0].textContent : inp.value;
  toast(`已改成「${shown}」，回放和导出的脚本都会用这个值`);
  await refresh(true);
  renderApis();
});

function renderApis() {
  const A = PR_EXPORTER.analyze(data.events, data.settings, data.state, data.apiOverrides, data.aiDocs);
  // 不带手动修改时的接口参数：用来判断某个字段原本是不是关联着输入参数
  const base = Object.keys(data.apiOverrides || {}).length ? PR_EXPORTER.analyze(data.events, data.settings, data.state, {}, data.aiDocs) : A;
  const baseOf = (name) => base.apis.find((x) => x.name === name);
  const linkOf = (v) => { const m = typeof v === 'string' && v.match(/^\{\{([^{}]+)\}\}$/); return m ? m[1].split('|')[0].trim() : null; };
  renderParams(A);
  $('#apiEmpty').hidden = A.apis.length > 0;
  const info = $('#aiInfo');
  if (data.aiDocs && (data.aiDocs.title || data.aiDocs.description)) {
    info.hidden = false;
    info.innerHTML = `<b>${esc(data.aiDocs.title || '')}</b>${esc(data.aiDocs.description || '')}`;
  } else info.hidden = true;
  $('#apiList').innerHTML = A.apis.map((a, ai) => {
    const ov = data.apiOverrides[a.name] || {};
    const b0 = baseOf(a.name);
    const rows = [];
    for (const sec of ['path', 'query', 'body']) {
      for (const [k, v] of Object.entries(a.editParams[sec] || {})) {
        const mod = !!ov[sec] && Object.hasOwn(ov[sec], k);
        const m = a.paramMeta[`${sec}.${k}`];
        const link = linkOf(v);
        const wasLink = mod && b0 ? linkOf((b0.editParams[sec] || {})[k]) : null;
        let cell;
        if (link) {
          // 关联着输入参数：不在这里改，改上面的「输入参数」
          cell = `<div class="linked">${ICON.link}= 输入参数「${esc(link)}」<span>当前：${esc(A.params[link] == null ? '' : A.params[link])}</span></div>`;
        } else {
          cell = `<input class="${mod ? 'mod' : ''}" data-api="${ai}" data-sec="${sec}" data-key="${esc(k)}" value="${esc(display(v))}" />
          ${wasLink ? `<div class="warn">${ICON.pin} 已固定成这个值，不再跟着输入参数「${esc(wasLink)}」变 <button data-relink="${ai}" data-sec="${sec}" data-key="${esc(k)}">恢复关联</button></div>` : m ? `<div class="meta">${esc(m)}</div>` : ''}`;
        }
        rows.push(`<tr><td class="sec"><span>${SEC_NAME[sec]}</span></td><td class="key">${esc(k)}</td>
          <td class="val">${cell}</td>
          <td class="rm">${sec === 'path' || link ? '' : `<button data-rm="${ai}" data-sec="${sec}" data-key="${esc(k)}" title="从请求中移除此参数">×</button>`}</td></tr>`);
      }
    }
    const trig = a.triggeredBy.map((x) => (x === 0 ? '页面加载' : '步骤' + x)).join('、');
    const doc = `<div class="api-doc"><span class="fn">${esc(a.fn)}()</span>${a.title ? ' · <b>' + esc(a.title) + '</b>' : ''}${a.ignore ? ' · 无关接口' : ''}${a.description ? '<br>' + esc(a.description) : ''}${a.returns ? '<br>返回：' + esc(a.returns) : ''}</div>`;
    const path = String(a.name).startsWith(a.method + ' ') ? String(a.name).slice(a.method.length + 1) : a.name;
    return `<div class="api ${a.overridden ? 'changed' : ''} ${a.ignore ? 'ignored' : ''}" data-name="${esc(a.name)}">
      <div class="api-head"><div><div class="api-title"><span class="badge ${a.method === 'GET' ? 't-get' : 't-act'}">${esc(a.method)}</span><span class="api-name">${esc(path)}</span></div>
        <div class="api-meta">${[a.status, a.contentType || a.bodyType, a.count + ' 次', trig].filter(Boolean).map(esc).join(' · ')}</div></div>
        <div class="api-ops"><label class="check aiuse" title="勾选的接口才会作为工具提供给 AI（MCP），直接请求模式也只调用勾选的"><input type="checkbox" data-aiuse="${ai}" ${a.ignore ? '' : 'checked'} /><i></i>AI 可调用</label>
        ${a.overridden ? `<button class="text sm" data-reset="${ai}">重置</button>` : ''}</div></div>
      ${doc}
      ${rows.length ? `<table>${rows.join('')}</table>` : '<div class="noparam">无参数</div>'}
      <div class="add"><select data-addsec="${ai}"><option value="query">Query</option>${a.method !== 'GET' ? '<option value="body">Body</option>' : ''}</select>
        <input placeholder="新参数名" data-addkey="${ai}" /><input placeholder="值" data-addval="${ai}" /><button data-add="${ai}">添加</button></div>
      ${a.schema || a.sample ? `<details><summary>响应结构 / 示例</summary><pre>${esc(a.schema ? a.schema.join('\n') : '')}${a.schema ? '\n\n' : ''}${esc(typeof a.sample === 'string' ? a.sample : JSON.stringify(a.sample, null, 2))}</pre></details>` : ''}
    </div>`;
  }).join('');
  renderApis.cache = A;
  $('#cntApis').textContent = A.apis.length || '';
  const bar = $('#apiBar');
  const used = A.apis.filter((a) => !a.ignore).length;
  bar.hidden = !A.apis.length;
  bar.innerHTML = `<div class="ab-text"><b>AI 可调用 ${used} / ${A.apis.length} 个接口</b><span>只勾你要用的，MCP 里就只出现这几个工具</span></div>
    <button class="text sm" data-aiall="1">全选</button><button class="text sm" data-aiall="0">全不选</button>`;
}
// 「AI 可调用」：存成 AI 文档里的 ignore 标记（和 AI 解读标出的无关接口是同一个开关）
async function setAiUse(names, use) {
  const apis = {};
  names.forEach((n) => { apis[n] = { ignore: !use }; });
  const r = await send({ type: 'saveAiDocs', docs: { apis } });
  if (r && r.error) return showNotice(esc(r.error), 'error');
  await refresh(true);
  renderApis();
}
$('#apiBar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-aiall]');
  if (b) setAiUse(renderApis.cache.apis.map((a) => a.name), b.dataset.aiall === '1');
});

async function saveOverrides() {
  await send({ type: 'saveApiOverrides', apiOverrides: data.apiOverrides });
}
function setOverride(a, sec, key, value) {
  const o = (data.apiOverrides[a.name] = data.apiOverrides[a.name] || {});
  o[sec] = o[sec] || {};
  const orig = (a.params[sec] || {})[key];
  if (value !== undefined && JSON.stringify(value) === JSON.stringify(orig)) delete o[sec][key];
  else o[sec][key] = value;
  if (!Object.keys(o[sec]).length) delete o[sec];
  if (!Object.keys(o).length) delete data.apiOverrides[a.name];
}

$('#apiList').addEventListener('change', async (e) => {
  const use = e.target.closest('input[data-aiuse]');
  if (use) return setAiUse([renderApis.cache.apis[+use.dataset.aiuse].name], use.checked);
  const inp = e.target.closest('input[data-api]');
  if (!inp) return;
  const a = renderApis.cache.apis[+inp.dataset.api];
  const { sec, key } = inp.dataset;
  const v = parseVal(inp.value, (a.params[sec] || {})[key]);
  savingOverrides = true;
  try {
    setOverride(a, sec, key, v);
    inp.classList.add('mod');
    inp.closest('.api').classList.add('changed');
    await saveOverrides();
  } finally { savingOverrides = false; }
});
$('#apiList').addEventListener('click', async (e) => {
  const t = e.target;
  const A = renderApis.cache;
  savingOverrides = true;
  try {
    if (t.dataset.reset != null) {
      delete data.apiOverrides[A.apis[+t.dataset.reset].name];
    } else if (t.dataset.relink != null) {
      const a = A.apis[+t.dataset.relink];
      const { sec, key } = t.dataset;
      const o = data.apiOverrides[a.name];
      if (o && o[sec]) {
        delete o[sec][key];
        if (!Object.keys(o[sec]).length) delete o[sec];
        if (!Object.keys(o).length) delete data.apiOverrides[a.name];
      }
      toast('已恢复关联输入参数');
    } else if (t.dataset.rm != null) {
      const a = A.apis[+t.dataset.rm];
      const { sec, key } = t.dataset;
      if ((a.params[sec] || {})[key] !== undefined) setOverride(a, sec, key, { __deleted: true });
      else { const o = data.apiOverrides[a.name]; if (o && o[sec]) delete o[sec][key]; }
    } else if (t.dataset.add != null) {
      const ai = t.dataset.add;
      const a = A.apis[+ai];
      const sec = $(`[data-addsec="${ai}"]`).value;
      const key = $(`[data-addkey="${ai}"]`).value.trim();
      if (!key) return toast('请填写参数名');
      setOverride(a, sec, key, parseVal($(`[data-addval="${ai}"]`).value, 0));
    } else return;
    await saveOverrides();
    renderApis();
  } finally { savingOverrides = false; }
});

// ---------------- 设置 ----------------
function renderSettings() {
  document.querySelectorAll('[data-k]').forEach((el) => {
    const v = data.settings[el.dataset.k];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v == null ? '' : v;
  });
}
document.querySelectorAll('[data-k]').forEach((el) => {
  el.addEventListener('change', async () => {
    const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
    const settings = { [el.dataset.k]: v };
    if (el.dataset.k === 'aiProvider') settings.aiBaseUrl = v === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1';
    if (el.dataset.k === 'excludePattern' && v) { try { new RegExp(v); } catch (e) { toast('正则表达式无效'); return; } }
    const r = await send({ type: 'saveSettings', settings });
    if (!r?.settings || r.error || !data) {
      if (data) renderSettings();
      toast(r?.error || '保存失败');
      return;
    }
    data.settings = r.settings;
    renderSettings();
    toast('已保存');
  });
});

// ---------------- 数据上报 ----------------
// 开关和店铺表存在这个浏览器里；中心地址和 API Key 存在桥接里（一台电脑一份），这里只是转交
const extraPlatforms = new Set(); // 这次手动加的平台行（还没填店铺名）
let reportAsking = false;
let reportErr = null; // 最近一次问桥接失败：{ msg, at }，30 秒内不再自动问
async function askReport(op, extra) {
  reportAsking = true;
  try {
    const r = (await send({ type: 'reportBridge', op, ...extra })) || { error: '后台没有响应' };
    if (r.status) { data.report.bridge = r.status; reportErr = null; }
    if (r.error) reportErr = { msg: r.error, at: Date.now() };
    return r;
  } finally { reportAsking = false; }
}
const pfName = (id) => PR_PLATFORMS.nameOf(id, data.report.platforms);
// 脚本库里用到的平台（按脚本起始网址认）：店铺表默认列这些
function libPlatforms(skipOff) {
  const n = new Map();
  for (const x of data.libIndex || []) {
    if (skipOff && Object.hasOwn(data.report.off, x.id)) continue;
    const pf = PR_PLATFORMS.platformOf(x.startUrl || '', data.report.platforms);
    if (pf) n.set(pf, (n.get(pf) || 0) + 1);
  }
  return n;
}
function reportStateHtml() {
  const rp = data.report || {};
  const st = rp.bridge;
  const local = rp.queued ? `；这个浏览器里还有 ${rp.queued} 条等着交给桥接` : '';
  if (!data.bridge) return ['warn', `桥接没有连接：上报的数据先存在这个浏览器里${rp.queued ? `（${rp.queued} 条）` : ''}，连上后补交`];
  if (rp.pushError) return ['err', rp.pushError];
  if (reportErr && (!st || reportErr.at > st.at)) return ['err', reportErr.msg];
  if (!st) return ['', '正在问桥接…'];
  if (st.blocked) return ['err', `${st.blocked}${st.queued ? `（${st.queued} 条等着发）` : ''}`];
  if (!st.keySet) return ['warn', `还没填 API Key：数据先存在这台电脑的桥接里${st.queued ? `（${st.queued} 条）` : ''}，填好后补发${local}`];
  if (st.lastError) return ['err', `发不到中心：${st.lastError}。${st.queued} 条等着重发${st.nextAt ? `（${new Date(st.nextAt).toLocaleTimeString()} 再试）` : ''}${local}`];
  const parked = st.parked ? ` · ${st.parked} 条放在旁边没发（换 Key 前旧 Key 的、中心嫌太大的，见桥接日志）` : '';
  return ['on', `已连上中心${st.person ? ` · ${st.person}` : ''}${st.sent ? ` · 这次已发 ${st.sent} 条` : ''}${st.queued ? ` · 排队 ${st.queued} 条` : ''}${parked}${local}${rp.enabled ? '' : ' · 上报开关没开'}`];
}
function renderReport() {
  const rp = data.report;
  if (!rp) return;
  const [cls, text] = reportStateHtml();
  const box = $('#reportState');
  box.className = 'bridgebox ' + cls;
  setHtml(box, `<span>${esc(text)}</span>`);
  $('#reportOn').checked = !!rp.enabled;
  const st = rp.bridge;
  if (st && document.activeElement !== $('#reportUrl') && !$('#reportUrl').dataset.dirty) $('#reportUrl').value = st.url || '';
  $('#reportKey').placeholder = st && st.keySet ? `已填 ${st.keyHint}；要换就填新的` : 'prk_ 开头，找管理员在中心后台要';
  ['#reportSave', '#reportTest'].forEach((s) => { $(s).disabled = !data.bridge || reportAsking; });
  // 店铺表：脚本库里用到的平台 + 填过店铺的 + 手动加的
  const used = libPlatforms();
  const ids = [...new Set([...used.keys(), ...Object.keys(rp.stores || {}), ...extraPlatforms])];
  const box2 = $('#reportStores');
  if (!box2.contains(document.activeElement)) {
    setHtml(box2, ids.map((id) => `<label class="setrow num"><span><b>${esc(pfName(id))}${used.get(id) ? `<small>${used.get(id)} 条脚本</small>` : ''}</b></span><input data-store="${esc(id)}" maxlength="60" placeholder="店铺名" value="${esc(Object.hasOwn(rp.stores || {}, id) ? rp.stores[id] : '')}" /></label>`).join(''));
  }
  setHtml($('#reportAddPf'), rp.platforms.filter((p) => !ids.includes(p.id)).map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join(''));
  $('#reportAddBtn').disabled = !$('#reportAddPf').options.length;
  // 桥接的状态隔几秒问一次（发出去了没有、排了几条）
  if (data.bridge && !reportAsking && (!reportErr || Date.now() - reportErr.at > 30000) && (!st || Date.now() - st.at > 5000)) askReport('status').then(() => renderReport(), () => {});
}
$('#reportOn').addEventListener('change', async (e) => {
  const r = await send({ type: 'reportSet', enabled: e.target.checked });
  if (!r || r.error) { toast('保存失败：' + ((r && r.error) || '后台没有响应')); e.target.checked = !e.target.checked; return; }
  data.report.enabled = e.target.checked;
  const st = data.report.bridge;
  toast(!e.target.checked ? '已关闭数据上报' : st && !st.keySet ? '已打开数据上报。还要在下面填中心发的 API Key，数据才发得出去' : '已打开数据上报');
  renderReport();
});
$('#reportUrl').addEventListener('input', (e) => { e.target.dataset.dirty = '1'; });
$('#reportSave').onclick = async () => {
  const key = $('#reportKey').value.trim();
  const r = await askReport('config', { url: $('#reportUrl').value.trim(), ...(key ? { key } : {}) });
  renderReport();
  if (r.error) return toast('保存失败：' + r.error);
  delete $('#reportUrl').dataset.dirty;
  $('#reportKey').value = '';
  // 换了中心地址、Key：「中心」区块里的列表是旧的，作废，下次打开重新读
  centerData = null;
  centerError = '';
  centerGen++;
  const t = r.status.test;
  toast(!t ? '已保存（还没填 API Key）' : t.ok ? `已保存，连上中心了：${t.person || '已认出这个 Key'}` : `已保存，但连不上中心：${t.error}`);
};
$('#reportTest').onclick = async () => {
  const r = await askReport('test');
  renderReport();
  if (r.error) return toast('测试失败：' + r.error);
  const t = r.status.test;
  toast(t && t.ok ? `连上中心了：${t.person || '已认出这个 Key'}` : `连不上中心：${(t && t.error) || '未知原因'}`);
};
$('#reportStores').addEventListener('change', async (e) => {
  const inp = e.target.closest('input[data-store]');
  if (!inp) return;
  const r = await send({ type: 'reportSet', stores: { [inp.dataset.store]: inp.value } });
  if (!r || r.error) return toast('保存失败：' + ((r && r.error) || '后台没有响应'));
  data.report.stores = r.cfg.stores;
  inp.blur();
  toast(inp.value.trim() ? `${pfName(inp.dataset.store)} 的店铺记成「${inp.value.trim()}」` : `已清掉 ${pfName(inp.dataset.store)} 的店铺`);
  renderReport();
});
$('#reportAddBtn').onclick = () => {
  const id = $('#reportAddPf').value;
  if (!id) return;
  extraPlatforms.add(id);
  renderReport();
  const inp = [...document.querySelectorAll('#reportStores input[data-store]')].find((x) => x.dataset.store === id);
  if (inp) inp.focus();
};
// 脚本库顶上：上报开着、脚本用到的平台还没填店铺时提醒（上报的数据分不出是哪个店）
function renderReportNotice() {
  const rp = data.report || {};
  const box = $('#reportNotice');
  const missing = rp.enabled ? [...libPlatforms(true).keys()].filter((id) => !Object.hasOwn(rp.stores || {}, id)) : [];
  box.hidden = !missing.length;
  if (missing.length) setHtml(box, `${ICON.warn}数据上报：这个浏览器里 ${missing.map((id) => esc(pfName(id))).join('、')} 还没填店铺，上报的数据分不出是哪个店<button id="goStores">去填</button>`);
}
$('#reportNotice').addEventListener('click', (e) => {
  if (!e.target.closest('#goStores')) return;
  document.querySelector('.tabs [data-tab=settings]').click();
  $('#reportCard').scrollIntoView({ block: 'start' });
  const empty = [...document.querySelectorAll('#reportStores input[data-store]')].find((x) => !x.value);
  if (empty) empty.focus();
});

// ---------------- tabs ----------------
document.querySelectorAll('.tabs button').forEach((b) => {
  b.addEventListener('click', () => {
    activeTab = b.dataset.tab;
    closeMenus();
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((x) => { x.hidden = x.id !== 'tab-' + activeTab; });
    // 导出针对的是当前录制：脚本库、设置页用不上，收起来给内容让地方
    $('footer').classList.toggle('off', activeTab === 'library' || activeTab === 'settings');
    $('main').scrollTop = 0;
    if (activeTab === 'apis') renderApis();
    if (activeTab === 'settings') { renderSettings(); renderReport(); }
    if (activeTab === 'library') renderLibrary();
  });
});

// ---------------- 控制 ----------------
async function start(fresh) {
  if (!data || !tab) return;
  if (fresh && data.events.length && !confirm('重新录制会清空当前录制内容，确定吗？')) return;
  const r = await send({ type: 'start', tabId: tab.id, fresh });
  if (r && r.error) { showNotice(esc(r.error), 'error'); return; }
  hideNotice();
  if (fresh) showNotice('录制已开始。如果页面是在安装扩展之前打开的，建议<b>刷新页面</b>以抓取首屏请求。<button id="reload">刷新页面</button>');
  const rb = $('#reload');
  if (rb) rb.onclick = () => { chrome.tabs.reload(tab.id); window.close(); };
  refresh(true);
}
$('#btnStart').onclick = () => start(true);
$('#btnContinue').onclick = () => start(false);
$('#btnStop').onclick = async () => { await send({ type: 'stop' }); if (!$('#notice').classList.contains('error')) hideNotice(); refresh(true); };
$('#btnClear').onclick = async () => {
  if (!data) return;
  if (data.events.length && !confirm('确定清空所有录制内容？')) return;
  await send({ type: 'clear' });
  refresh(true);
};

// ---------------- 导出 ----------------
function fileBase() {
  let host = 'page';
  try { host = new URL(data.state.startUrl || data.events[0].url).host.replace(/[^\w.-]/g, '_'); } catch (e) { /* ignore */ }
  const nm = (data.state.name || (data.aiDocs && data.aiDocs.title) || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  if (nm) host = nm;
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `recording-${host}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
function download(text, name, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function buildOut() { return PR_EXPORTER.build(data.events, data.settings, data.state, data.apiOverrides, data.aiDocs); }
const safeFile = (s) => String(s || 'recording').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
// 录制包：带版本号、已脱敏的 JSON，可以在别的电脑 / 别的浏览器资料里「脚本库 → 导入录制包」导回
async function exportPackage(id, fallbackName) {
  const r = await send(id ? { type: 'exportPackage', id } : { type: 'exportPackage' });
  if (!r || r.error || !r.pkg) { showNotice('导出录制包失败：' + esc((r && r.error) || '后台没有响应'), 'error'); return; }
  download(JSON.stringify(r.pkg, null, 2), safeFile(r.pkg.name || fallbackName) + '.prpkg.json', 'application/json');
  toast('录制包已导出（密码、登录令牌等已去掉）');
}

$('#btnExportJs').onclick = () => { download(buildOut().script, fileBase() + '.js', 'text/javascript'); };
$('#btnCopyJs').onclick = async () => { await navigator.clipboard.writeText(buildOut().script); toast('脚本已复制'); };
$('#btnMore').onclick = () => {
  if (menuEls.length) return closeMenus();
  openMenu($('#btnMore'), [
    { label: '复制说明', desc: 'Markdown 格式的步骤、接口与响应结构说明，适合直接发给 AI', run: async () => { await navigator.clipboard.writeText(buildOut().summary); toast('说明已复制（Markdown）'); } },
    { label: '导出 JSON', desc: '分析结果：步骤、请求和响应、接口说明。也能「导入录制包」导回，但不带来源页等录制状态', run: () => download(JSON.stringify(buildOut().raw, null, 2), fileBase() + '.json', 'application/json') },
    { label: '导出录制包', desc: '带版本号、已脱敏，可以在别的电脑或浏览器资料里「导入录制包」导回', run: () => exportPackage(null, fileBase()) },
  ]);
};

// ---------------- 名称 ----------------
$('#recName').addEventListener('change', async (e) => {
  await send({ type: 'setMeta', name: e.target.value });
  toast('名称已保存');
  refresh(true);
});

// ---------------- AI 解读 ----------------
// 只负责启动；进度、结果和失败原因由 renderAiStatus 根据后台的 aiStatus 显示
$('#btnAi').onclick = async () => {
  $('#btnAi').disabled = true;
  try {
    const r = await send({ type: 'aiAnalyze' });
    if (r && r.error) throw new Error(r.error);
  } catch (e) {
    showNotice('AI 解读启动失败：' + esc(e.message), 'error');
  }
  await refresh(true);
};
$('#btnPrompt').onclick = async () => {
  const r = await send({ type: 'getPrompt' });
  if (!r || r.error || !r.prompt) { showNotice('生成提示词失败：' + esc((r && r.error) || '后台没有响应'), 'error'); return; }
  await navigator.clipboard.writeText(r.prompt);
  toast('提示词已复制，发给 AI 后把返回的 JSON 粘贴回来');
};
$('#btnPasteDocs').onclick = async () => {
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch (e) { /* ignore */ }
  if (!text || !text.includes('{')) text = prompt('粘贴 AI 返回的 JSON：') || '';
  if (!text) return;
  try {
    const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const docs = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    const r = await send({ type: 'saveAiDocs', docs });
    if (r.error) throw new Error(r.error);
    toast('已应用 AI 解读');
    await refresh(true);
    renderApis();
  } catch (e) { showNotice('粘贴的内容不是有效的 JSON：' + esc(e.message), 'error'); }
};

// ---------------- 脚本库 ----------------
// 本机目录里有、这个浏览器没有的脚本（重装扩展前的、别的浏览器资料的）：由用户决定要不要放进来
function renderLibOffers() {
  const offers = data.libraryOffers || [];
  const box = $('#libOffers');
  box.hidden = !offers.length;
  box.innerHTML = offers.map((x) => `<div>本机保存着 ${Number(x.count) || 0} 条脚本（${esc(x.profile || '未命名资料')} · ${new Date(x.savedAt).toLocaleString()}）<button data-offer="${esc(x.owner)}">恢复到这个浏览器</button></div>`).join('');
}
$('#libOffers').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-offer]');
  if (!b) return;
  b.disabled = true;
  const r = await send({ type: 'libRestoreOffer', owner: b.dataset.offer });
  toast(r && r.error ? '恢复失败：' + r.error : '正在恢复，稍后出现在脚本库里');
  await refresh(true);
  renderLibrary();
});
// 同一台电脑上别的环境共享的脚本：点接收才进这个环境的脚本库（设置里可以改成自动接收）；共享、删除时的提示也放这里
function renderShared() {
  const sh = data.sharedInfo || {};
  const offers = data.bridge ? sh.offers || [] : [];
  const notices = sh.notices || [];
  const box = $('#sharedBox');
  box.hidden = !offers.length && !notices.length;
  box.innerHTML = (notices.length ? `${notices.map((n) => `<div class="row-item">${esc(n)}</div>`).join('')}<button class="x" data-shared-dismiss title="知道了">×</button>` : '')
    + (offers.length ? `<div class="row-item head">${ICON.share}这台电脑上其他环境共享了 ${offers.length} 个脚本${offers.length > 1 ? '<button data-receive-all>全部接收</button>' : ''}</div>`
      + offers.map((x) => `<div class="row-item">「${esc(x.name)}」<small>${esc(x.from)} · ${new Date(x.savedAt).toLocaleString()}</small><button data-receive="${esc(x.id)}">接收</button></div>`).join('') : '');
}
$('#sharedBox').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.matches('[data-shared-dismiss]')) {
    await send({ type: 'sharedDismiss' });
  } else {
    const ids = b.matches('[data-receive-all]') ? ((data.sharedInfo || {}).offers || []).map((x) => x.id) : [b.dataset.receive];
    b.disabled = true;
    const r = await send({ type: 'sharedReceive', ids });
    toast(r && r.error ? '接收失败：' + r.error : '正在接收，稍后出现在脚本库里，之后会跟着共享的环境更新');
  }
  await refresh(true);
  renderLibrary();
});
// ---------------- 局域网 ----------------
// 开关：桥接开一个局域网端口，显示地址和口令给另一台电脑填；只在这次浏览器会话里有效
// 桥接支持局域网（新版桥接）：连上后会发来共享状态
const lanReady = () => !!(data.bridge && (data.sharedInfo || {}).ready);
function renderLan() {
  const info = data.lanInfo || { on: false };
  $('#lanOn').checked = !!info.on;
  $('#lanOn').disabled = !lanReady();
  $('#lanFetch').disabled = !lanReady();
  const box = $('#lanInfo');
  box.hidden = !info.on && lanReady();
  if (!data.bridge) {
    box.textContent = '桥接没有连接：要先让 AI 工具（或终端里的 npx page-recorder-mcp）运行起来';
  } else if (!lanReady()) {
    box.textContent = '正在等桥接回应；一直这样的话，桥接版本太旧，请升级（重启 AI 工具）';
  } else if (info.on) {
    const addrs = (info.addresses || []).map((a) => `<div class="lrow"><span>本机地址</span><code title="${esc(a.name || '')}">${esc(a.address)}:${esc(info.port)}</code><button class="text sm" data-copy="${esc(`${a.address}:${info.port}`)}">复制</button></div>`);
    box.innerHTML = (addrs.join('') || '<div class="lrow"><span>本机地址</span>没找到局域网地址，确认连着网络</div>')
      + `<div class="lrow"><span>口令</span><code>${esc(info.code)}</code><button class="text sm" data-copy="${esc(info.code)}">复制</button></div>`
      + `<div class="hint">在另一台电脑的弹窗里填这里的地址和口令，或者 <a href="#" id="lanCopy">复制两样一起发过去</a>。现在有 ${Number(info.count) || 0} 条共享的脚本${(info.owners || []).length ? `；由 ${esc(info.owners.join('、'))} 打开，关掉它（们）的浏览器就自动关闭` : ''}。有几个地址时填和对方同一网络的那个（Wi-Fi、网线）。第一次开时系统可能问是否允许 node 接收连接，选允许（专用网络）。</div>`;
  }
  const peer = data.lanPeer || {};
  if (!$('#lanAddr').value && peer.addr) $('#lanAddr').value = peer.addr;
  if (!$('#lanCode').value && peer.code) $('#lanCode').value = peer.code;
}
$('#lanOn').addEventListener('change', async (e) => {
  const on = e.target.checked;
  e.target.disabled = true;
  const r = await send({ type: 'lanToggle', on });
  e.target.disabled = false;
  if (!r || r.error) toast((on ? '开启' : '关闭') + '失败：' + ((r && r.error) || '后台没有响应'));
  else data.lanInfo = r.lanInfo;
  renderLan();
});
$('#lanInfo').addEventListener('click', async (e) => {
  const one = e.target.closest('[data-copy]');
  if (one) {
    try { await navigator.clipboard.writeText(one.dataset.copy); toast('已复制'); } catch (err) { toast('复制失败，请手动抄下来'); }
    return;
  }
  if (e.target.id !== 'lanCopy') return;
  e.preventDefault();
  const info = data.lanInfo || {};
  const text = `Page Recorder 局域网同步\n地址：${(info.addresses || []).map((a) => `${a.address}:${info.port}`).join(' 或 ')}\n口令：${info.code}`;
  try { await navigator.clipboard.writeText(text); toast('已复制，发给另一台电脑'); } catch (err) { toast('复制失败，请手动抄下来'); }
});
let lanRemote = null; // { addr, code, device, scripts }
function renderLanList() {
  const box = $('#lanList');
  if (!lanRemote) { box.innerHTML = ''; return; }
  const have = new Set((data.libIndex || []).map((x) => x.id));
  const list = lanRemote.scripts || [];
  box.innerHTML = !list.length ? `<div class="hint">${esc(lanRemote.device)} 上还没有共享的脚本：在那边脚本卡片的「⋯」里点「共享」</div>`
    : `<div class="lanitem head"><span>${esc(lanRemote.device)} 共享了 ${list.length} 条</span>${list.length > 1 ? '<button data-lan-all class="sm">全部接收</button>' : ''}</div>`
      + list.map((x) => `<div class="lanitem"><div class="li-main">「${esc(x.name)}」${have.has(x.id) ? '<span class="tag have">这里已有</span>' : ''}${x.from ? `<small>来自 ${esc(x.from)}</small>` : ''}</div><button data-lan-get="${esc(x.id)}" class="sm${have.has(x.id) ? '' : ' primary'}">${have.has(x.id) ? '再接收（覆盖）' : '接收'}</button></div>`).join('');
}
$('#lanFetch').onclick = async () => {
  const addr = $('#lanAddr').value.trim();
  const code = $('#lanCode').value.trim();
  if (!addr || !code) return toast('地址和口令都要填');
  $('#lanFetch').disabled = true;
  const r = await send({ type: 'lanList', addr, code });
  $('#lanFetch').disabled = false;
  if (!r || r.error) { lanRemote = null; renderLanList(); return toast('读取失败：' + ((r && r.error) || '后台没有响应')); }
  lanRemote = { addr, code, device: r.list.device || '对方', scripts: r.list.scripts || [] };
  renderLanList();
};
$('#lanList').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || !lanRemote) return;
  const ids = b.matches('[data-lan-all]') ? lanRemote.scripts.map((x) => x.id) : [b.dataset.lanGet];
  const local = new Map((data.libIndex || []).map((x) => [x.id, x]));
  const over = ids.filter((id) => local.has(id));
  if (over.length) {
    const sharedHere = over.filter((id) => sharedOf(id));
    const names = over.slice(0, 5).map((id) => `「${local.get(id).name}」`).join('、') + (over.length > 5 ? ` 等 ${over.length} 条` : '');
    const note = sharedHere.length ? `\n其中 ${sharedHere.length} 条在这台电脑上和别的环境共享，覆盖后它们也会更新成对方的版本。` : '';
    if (!confirm(`这个浏览器里已经有 ${names}，再接收会用对方的版本覆盖这里的。${note}\n\n确定？`)) return;
  }
  // 确认时这里每条的版本：桥接写入前核对，期间这里又变过的不覆盖
  const expect = Object.fromEntries(ids.map((id) => [id, local.has(id) ? local.get(id).savedAt : 0]));
  b.disabled = true;
  const r = await send({ type: 'lanReceive', addr: lanRemote.addr, code: lanRemote.code, ids, expect });
  b.disabled = false;
  if (!r || r.error) {
    // 超时、出错时可能已经收进来几条：刷新一下，脚本库里看得到
    await refresh(true);
    renderLibrary();
    renderLanList();
    return toast('接收失败：' + ((r && r.error) || '后台没有响应'));
  }
  const failed = r.failed || [];
  toast(`已接收 ${(r.received || []).length} 条${failed.length ? `，${failed.length} 条失败：${[...new Set(failed.map((x) => x.error))].join('；')}` : ''}。之后两边各管各的，要更新就再接收一次（按导入的录制包对待）`);
  await refresh(true);
  renderLibrary();
  renderLanList();
});
const sharedOf = (id) => ((data.sharedInfo || {}).shared || []).find((x) => x.id === id);
// ---------------- 经中心同步脚本 ----------------
// 「我的」：自己各台电脑、各个浏览器传上去的；「团队共享」：别人在「⋯」里点了「共享到团队」的。中心上的脚本就是上报的，每条给最新的那版。
// 收进来按导入的录制包对待；记着收的是中心上的哪一版（recv），中心有新版时提示「有更新」，这里改过的覆盖前先问
let centerData = null; // { list: { center, person, personId, mine, team }, instanceId, recv }
let centerBusy = false;
let centerError = ''; // 打开区块时自动读取失败的原因：显示在区块里（不弹提示）
let centerGen = 0; // 改一次中心地址、Key 加一：改之前发出去、之后才回来的列表不要
// 收过的记录要是这个中心的才算（换过中心，旧中心的版本号对不上这里的）
const centerRecvOf = (id) => (centerData && Object.hasOwn(centerData.recv, id) && centerData.recv[id].center === centerData.list.center ? centerData.recv[id] : null);
// 一条中心脚本在这个浏览器里的情况：tag 显示的标签，btn 按钮（没有就不显示），ask 覆盖前要问（这里改过、或者不是从中心收的）
function centerState(x, mine, lib) {
  const local = lib.get(x.id);
  const rv = centerRecvOf(x.id);
  if (x.tooLarge) return { tag: '太大，同步不了' };
  if (!local) return { btn: '接收', primary: true, fresh: true };
  // 中心上最新的就是这个浏览器传的（收过别处的版本、这里又改了传上去的也是）：不是更新
  if (mine && x.browser && x.browser.instanceId && x.browser.instanceId === centerData.instanceId) return { tag: '这个浏览器传的' };
  if (rv && rv.personId === x.personId) {
    const changed = local.savedAt !== rv.localSavedAt;
    if (rv.version === x.version) return { tag: changed ? '已接收，这里改过' : '已是最新', btn: '再接收', ask: changed };
    // 中心上的比收的那版还旧（新版被保留期清掉了）：不算更新，收之前要问
    if (x.savedAt < rv.savedAt) return { tag: '中心上的比这里收的旧', btn: '接收旧版', ask: true };
    return { tag: changed ? '有更新，这里也改过' : '有更新', hot: true, btn: '更新', primary: !changed, ask: changed, update: !changed };
  }
  if (mine) {
    if (x.savedAt > local.savedAt) return { tag: '别处有更新的版本', hot: true, btn: '更新', ask: true };
    return { tag: '这里已有', btn: '再接收', ask: true };
  }
  return { tag: '这里有同一条脚本', btn: '接收（覆盖）', ask: true };
}
// 这个浏览器里该传到中心还没传的：中心没有、或者这里的比中心新；从中心收来以后没改过的不算（不然收一次就又传一版回去）
function centerPending() {
  // 列表到了上限（5000 条）时不全，没列出来的不能当成中心上没有
  if (!centerData || !data.report || !data.report.enabled || centerData.list.mine.length >= 5000) return [];
  const onCenter = new Map(centerData.list.mine.map((x) => [x.id, x]));
  return (data.libIndex || []).filter((l) => {
    if (Object.hasOwn(data.report.off, l.id)) return false;
    const rv = centerRecvOf(l.id);
    if (rv && l.savedAt === rv.localSavedAt) return false;
    const m = onCenter.get(l.id);
    return !m || m.savedAt < l.savedAt;
  });
}
function renderCenter() {
  const st = data.report && data.report.bridge;
  const ready = !!data.bridge && !(st && !st.keySet);
  $('#centerFetch').disabled = !ready || centerBusy;
  $('#centerFetch').textContent = centerData ? '刷新' : '从中心读取';
  const info = $('#centerInfo');
  if (!data.bridge) setHtml(info, '桥接没有连接：要先让 AI 工具（或终端里的 npx page-recorder-mcp）运行起来');
  else if (st && !st.keySet) setHtml(info, '还没填中心地址和 API Key：在「设置 → 数据上报」里填好，就能和自己的其他电脑、同事同步脚本');
  else {
    setHtml(info, `${centerError ? `<div class="err">读取失败：${esc(centerError)}</div>` : ''}${centerData ? `以「${esc(centerData.list.person)}」的身份读取。` : ''}「我的」是你各台电脑、各个浏览器传到中心的脚本；「团队共享」是同事在脚本「⋯」里点了「共享到团队」的。`
      + '<div class="hint">脚本是随数据上报传到中心的（上报开关要开着）。收进来按导入的录制包对待（部分要页面签名的接口用页面回放）；之后中心有新版会标「有更新」，点了才覆盖。</div>');
  }
  const pending = centerPending();
  const up = $('#centerUpload');
  up.hidden = !centerData || !pending.length;
  up.textContent = `把这里的 ${pending.length} 条传上去`;
  up.title = '上报打开之前存的、或者这里改过还没传的脚本。设成不上报的不传';
  renderCenterList();
}
// 一键收的：没收过的、有更新且这里没改过的。几个同事共享了同一条（同 id）的不算，要逐条点选收谁的
function centerEasy(list, mine, lib) {
  const n = new Map();
  for (const x of list) n.set(x.id, (n.get(x.id) || 0) + 1);
  return list.filter((x) => { if (n.get(x.id) > 1) return false; const s = centerState(x, mine, lib); return s.fresh || s.update; });
}
function renderCenterList() {
  const box = $('#centerList');
  if (!centerData) return setHtml(box, '');
  const lib = new Map((data.libIndex || []).map((x) => [x.id, x]));
  const when = (t) => (t ? new Date(t).toLocaleString() : '');
  const row = (x, mine) => {
    const s = centerState(x, mine, lib);
    const where = mine ? [x.machine, x.browser && x.browser.label].filter(Boolean).join(' · ') : '';
    const sub = [where, when(x.savedAt), x.shared && mine ? '已共享到团队' : ''].filter(Boolean).join(' · ');
    return `<div class="lanitem"><div class="li-main">「${esc(x.name)}」${s.tag ? `<span class="tag ${s.hot ? 'hot' : 'have'}">${esc(s.tag)}</span>` : ''}<small>${esc(sub)}</small></div>`
      + (s.btn ? `<button data-center-get="${esc(`${x.personId}:${x.id}`)}" class="sm${s.primary ? ' primary' : ''}">${esc(s.btn)}</button>` : '') + '</div>';
  };
  const easy = (list, mine) => centerEasy(list, mine, lib);
  const head = (title, list, mine) => {
    const n = easy(list, mine).length;
    return `<div class="lanitem head"><span>${esc(title)}</span>${n > 1 ? `<button data-center-all="${mine ? 'mine' : 'team'}" class="sm">收下新的和有更新的（${n}）</button>` : ''}</div>`;
  };
  const { mine, team } = centerData.list;
  const byPerson = [...team].sort((a, b) => a.person.localeCompare(b.person, 'zh') || b.savedAt - a.savedAt);
  let html = head(`我的（${mine.length}）`, mine, true) + (mine.length ? mine.map((x) => row(x, true)).join('') : '<div class="hint">中心上还没有你的脚本：打开数据上报后保存脚本，或者点上面的「传上去」</div>');
  html += head(`团队共享（${team.length}）`, team, false);
  let last = null;
  for (const x of byPerson) {
    if (x.person !== last) { html += `<div class="lanitem head"><span>${esc(x.person)}</span></div>`; last = x.person; }
    html += row(x, false);
  }
  if (!team.length) html += '<div class="hint">还没有同事共享的脚本：在脚本卡片的「⋯」里点「共享到团队」</div>';
  setHtml(box, html);
}
async function loadCenter(quiet) {
  if (centerBusy) return; // 正在接收、正在读：不叠着来
  centerBusy = true;
  renderCenter();
  const gen = centerGen;
  const r = await send({ type: 'centerList' });
  centerBusy = false;
  if (gen !== centerGen) return renderCenter(); // 读的时候改了中心地址、Key：这份是旧的
  if (!r || r.error) {
    centerError = (r && r.error) || '后台没有响应';
    if (!quiet) toast('读取失败：' + centerError);
    renderCenter();
    return;
  }
  centerError = '';
  centerData = { list: r.list, instanceId: r.instanceId, recv: r.recv || {} };
  // 和后台记的一样：中心给了 sharedIds（含还没传上去就先共享的）按它，没给按 mine 里的 shared
  data.centerShared = Object.fromEntries((Array.isArray(r.list.sharedIds) ? r.list.sharedIds : r.list.mine.filter((x) => x.shared).map((x) => x.id)).map((id) => [id, true]));
  renderCenter();
}
$('#centerBox').addEventListener('toggle', () => { if ($('#centerBox').open && !centerData && !centerBusy && !$('#centerFetch').disabled) loadCenter(true); });
$('#centerFetch').onclick = () => loadCenter(false);
$('#centerUpload').onclick = async () => {
  if (centerBusy) return toast('正在接收或读取，等它完了再传');
  const ids = centerPending().map((x) => x.id);
  if (!ids.length) return;
  const r = await send({ type: 'centerUpload', ids });
  if (!r || r.error) return toast('传不上去：' + ((r && r.error) || '后台没有响应'));
  toast(`${r.queued} 条脚本排进上报队列，几秒后传到中心；点「刷新」看结果`);
};
$('#centerList').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || !centerData || centerBusy) return;
  const lib = new Map((data.libIndex || []).map((x) => [x.id, x]));
  const all = [...centerData.list.mine.map((x) => [x, true]), ...centerData.list.team.map((x) => [x, false])];
  let pick;
  if (b.dataset.centerAll) {
    const mine = b.dataset.centerAll === 'mine';
    const ok = new Set(centerEasy(all.filter(([, m]) => m === mine).map(([x]) => x), mine, lib));
    pick = all.filter(([x, m]) => m === mine && ok.has(x));
  } else {
    pick = all.filter(([x]) => `${x.personId}:${x.id}` === b.dataset.centerGet);
    const [x, m] = pick[0] || [];
    if (!x) return;
    const s = centerState(x, m, lib);
    if (s.ask && !confirm(`这个浏览器里的「${lib.get(x.id).name}」会换成中心上${m ? '' : ` ${x.person} 的`}这一版，这里的改动会丢掉。\n\n确定？`)) return;
  }
  // 同一条脚本 id 只收一份（「我的」和「团队」里都有同 id 的，按点的那一条）
  const seen = new Set();
  // version：看到的是中心上哪一版，中心现在给的不是这一版就不收（刚更新、回退了），刷新了再看
  const items = pick.map(([x]) => x).filter((x) => !seen.has(x.id) && seen.add(x.id)).map((x) => ({ personId: x.personId, id: x.id, version: x.version }));
  if (!items.length) return;
  // 这台电脑上和别的环境共享着的：覆盖后那些环境也跟着变成这一版（和局域网接收一样先说）
  const sharedHere = items.filter((x) => lib.has(x.id) && sharedOf(x.id));
  if (sharedHere.length && !confirm(`${sharedHere.slice(0, 5).map((x) => `「${lib.get(x.id).name}」`).join('、')}${sharedHere.length > 5 ? ` 等 ${sharedHere.length} 条` : ''}在这台电脑上和别的环境共享着，收下中心的版本后，那些环境也会跟着更新。\n\n确定？`)) return;
  centerBusy = true;
  b.disabled = true;
  renderCenter();
  const r = await send({ type: 'centerReceive', items, center: centerData.list.center, expect: Object.fromEntries(items.map((x) => [x.id, lib.has(x.id) ? lib.get(x.id).savedAt : 0])) });
  b.disabled = false;
  // 先把脚本库刷新完再放开（不然刚收进来的、还没拿到来源记录的会被算进「传上去」）
  await refresh(true);
  centerBusy = false;
  renderLibrary();
  // 重新读一遍列表和收过的版本，标签按收下的版本算
  await loadCenter(true);
  if (!r || r.error) return toast('接收失败：' + ((r && r.error) || '后台没有响应'));
  const failed = r.failed || [];
  toast(`已接收 ${(r.received || []).length} 条${failed.length ? `，${failed.length} 条失败：${[...new Set(failed.map((x) => x.error))].join('；')}` : ''}`);
});
// ---------------- 脚本分组 ----------------
// 分组只记在这个浏览器里（chrome.storage 的 libGroups），不写进脚本：共享、局域网、录制包、桥接备份都不带分组，
// 改分组也不会让一起用的环境当成脚本改了去同步。{ list: [{ id, name }], of: { 脚本 id: 分组 id }, closed: [收起的分组 id，未分组是 'none'] }
let groups = { list: [], of: {}, closed: [] };
let libFilter = 'all'; // 'all' | 'none' | 分组 id
let libQuery = '';
const libOut = new Map(); // 脚本 id → 运行状态和结果 { cls, html }：脚本库重画时不丢
const libBusy = new Map(); // 脚本 id → 正在做的事（run / query / share / unshare），没做完不让再点
let libPending = false; // 填参数时跳过了一次重画
const libDraft = new Map(); // 脚本 id → { 参数名: 填的值 }：卡片上改了还没运行的参数，重画卡片时照样填回去
function normGroups(g) {
  const list = Array.isArray(g && g.list) ? g.list.filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string') : [];
  const ids = new Set(list.map((x) => x.id));
  const of = {};
  for (const [k, v] of Object.entries((g && g.of) || {})) if (ids.has(v)) of[k] = v;
  const closed = Array.isArray(g && g.closed) ? g.closed.filter((x) => x === 'none' || ids.has(x)) : [];
  return { list, of, closed };
}
async function loadGroups() {
  try { groups = normGroups((await chrome.storage.local.get('libGroups')).libGroups); } catch (e) { /* 读不到就当没有分组 */ }
}
// 改分组：拿存储里最新的一份来改（另一个窗口可能刚改过），几个窗口之间排队；fn 返回 false 就不存
async function updateGroups(fn) {
  const run = async () => {
    const latest = normGroups((await chrome.storage.local.get('libGroups')).libGroups);
    if ((await fn(latest)) === false) return false;
    groups = normGroups(latest);
    await chrome.storage.local.set({ libGroups: groups });
    return true;
  };
  const ok = navigator.locks ? await navigator.locks.request('pr-libGroups', run) : await run();
  renderLibrary();
  return ok;
}
// 在标签页里也开着同一个界面时，那边改了这边跟着变
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local' || !ch.libGroups) return;
  const next = normGroups(ch.libGroups.newValue);
  if (JSON.stringify(next) === JSON.stringify(groups)) return; // 自己刚写进去的
  groups = next;
  if (data && activeTab === 'library') renderLibrary();
});
const groupTaken = (g, name, except) => g.list.some((x) => x.name === name && x.id !== except) || name === '未分组' || name === '全部';
function newGroup(anchor, moveId) {
  openPop(anchor, '新建分组', '', async (name) => {
    const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const ok = await updateGroups((g) => {
      if (groupTaken(g, name)) return false;
      g.list.push({ id, name });
      if (moveId) g.of[moveId] = id;
    });
    if (!ok) { toast(`已经有叫「${name}」的分组了`); return false; }
    toast(moveId ? `已移到新分组「${name}」` : `已新建分组「${name}」，在脚本的「⋯ → 移动到分组」里把脚本放进来`);
  });
}
function groupMenu(anchor, g0) {
  const gid = g0.id; // 按 id 改：弹层开着时另一个窗口可能已经换掉了这份分组
  openMenu(anchor, [
    { label: '重命名', run: () => openPop(anchor, '重命名分组', g0.name, async (name) => {
      let gone = false;
      const ok = await updateGroups((g) => {
        const x = g.list.find((y) => y.id === gid);
        if (!x) { gone = true; return false; }
        if (groupTaken(g, name, gid)) return false;
        x.name = name;
      });
      if (!ok) { toast(gone ? '这个分组已经被删掉了' : `已经有叫「${name}」的分组了`); return gone ? undefined : false; }
    }) },
    '-',
    { label: '删除分组', desc: '里面的脚本回到未分组，脚本本身不删', danger: true, run: async () => {
      const n = Object.values(groups.of).filter((v) => v === gid).length;
      if (n && !confirm(`删除分组「${g0.name}」？里面的 ${n} 条脚本回到未分组，脚本本身不删。`)) return;
      if (libFilter === gid) libFilter = 'all';
      await updateGroups((g) => { g.list = g.list.filter((x) => x.id !== gid); });
    } },
  ]);
}
function cardMenu(anchor, x) {
  const sh = sharedOf(x.id);
  const cur = Object.hasOwn(groups.of, x.id) ? groups.of[x.id] : '';
  const move = (gid) => () => updateGroups((g) => {
    if (gid && !g.list.some((y) => y.id === gid)) return false; // 分组刚被别的窗口删了
    if (gid) g.of[x.id] = gid; else delete g.of[x.id];
  });
  const items = [
    { label: '导出 .js', run: () => libAction('export', x.id) },
    { label: '导出录制包', desc: '带版本号、已脱敏，可在别的电脑或浏览器资料里导入', run: () => libAction('pkg', x.id) },
  ];
  if (lanReady()) {
    items.push(sh
      ? { label: '停止共享', desc: `这个环境不再跟着同步，脚本留在这里；别的环境照旧${sh.others.length ? ` · 现在与 ${sh.others.length} 个环境共享` : ''}`, run: () => libAction('unshare', x.id) }
      : { label: '共享', desc: '这台电脑上连着桥接的其他环境（浏览器资料、指纹浏览器）可以接收，之后哪边改了都会同步', run: () => libAction('share', x.id) });
  }
  if (data.bridge) {
    const team = Object.hasOwn(data.centerShared || {}, x.id);
    items.push(team
      ? { label: '取消团队共享', desc: '同事在中心看不到这条了；已经收下的留在他们那里', run: () => setTeamShare(x, false) }
      : { label: '共享到团队', desc: '经中心给同事：他们在脚本库「中心」里能接收（按导入的对待）；你之后改了，他们那边会提示有更新', run: () => setTeamShare(x, true) });
  }
  items.push({ label: '移动到分组', sub: [
    ...groups.list.map((g) => ({ label: (cur === g.id ? '✓ ' : '') + g.name, run: move(g.id) })),
    { label: (cur ? '' : '✓ ') + '未分组', run: move('') },
    '-',
    { label: '＋ 新建分组…', run: () => newGroup(anchor, x.id) },
  ] });
  const off = Object.hasOwn(data.report.off, x.id);
  items.push(off
    ? { label: '恢复上报', desc: '现在这条不上报。恢复后它的运行结果、脚本和录制的请求照常发到中心（上报开关打开时）', run: () => setReportOff(x, false) }
    : { label: '这条不上报', desc: '数据上报打开时，这条脚本的运行结果、脚本和录制的请求都不发到中心', run: () => setReportOff(x, true) });
  items.push('-', { label: '删除', danger: true, run: () => libAction('del', x.id) });
  openMenu(anchor, items);
}

async function setTeamShare(x, on) {
  const r = await send({ type: 'centerShare', id: x.id, on });
  if (!r || r.error) return toast(`${on ? '共享' : '取消共享'}失败：${(r && r.error) || '后台没有响应'}`);
  data.centerShared = Object.fromEntries(Object.entries(data.centerShared || {}).filter(([id]) => id !== x.id).concat(on ? [[x.id, true]] : []));
  if (centerData) { const m = centerData.list.mine.find((y) => y.id === x.id); if (m) m.shared = on; }
  toast(on ? `「${x.name}」已共享到团队${r.uploading ? '：脚本正在传到中心，传上去后同事就能看到' : ''}` : `「${x.name}」已取消团队共享`);
  renderLibrary();
}
async function setReportOff(x, off) {
  const r = await send({ type: 'reportOffSet', id: x.id, off });
  if (!r || r.error) return toast('保存失败：' + ((r && r.error) || '后台没有响应'));
  data.report.off = { ...data.report.off };
  if (off) data.report.off[x.id] = true; else delete data.report.off[x.id];
  toast(off ? `「${x.name}」不再上报` : `「${x.name}」恢复上报`);
  renderLibrary();
}
function renderLibrary() {
  renderReportNotice();
  renderLibOffers();
  renderShared();
  renderLan();
  renderLanList();
  renderCenter();
  const list = data.libIndex || [];
  $('#libEmpty').hidden = list.length > 0;
  $('#cntLib').textContent = list.length || '';
  const gOf = (x) => (Object.hasOwn(groups.of, x.id) ? groups.of[x.id] : 'none');
  if (libFilter !== 'all' && libFilter !== 'none' && !groups.list.some((g) => g.id === libFilter)) libFilter = 'all';
  // 没建过分组时不显示分组筛选和分组标题，和以前一样一张张排
  const n = (gid) => list.filter((x) => gOf(x) === gid).length;
  setHtml($('#libChips'), groups.list.length
    ? [['all', '全部', list.length], ...groups.list.map((g) => [g.id, g.name, n(g.id)]), ['none', '未分组', n('none')]]
      .map(([id, name, c]) => `<button class="chip${libFilter === id ? ' on' : ''}" data-chip="${esc(id)}">${esc(name)}<span>${c}</span></button>`).join('')
    : '');
  if ($('#libList').contains(document.activeElement) && document.activeElement.matches('input')) { libPending = true; return; } // 正在填参数，别刷掉，失焦后补画
  // 有输入参数的脚本，运行前可以直接在卡片上改（只影响这次运行）
  const paramRows = (x) => {
    const ps = Object.entries(x.params || {});
    if (!ps.length) return '';
    // 多选参数是数组：按 JSON 显示和提交（["apple","cherry"]），不拼成逗号字符串
    const draft = libDraft.get(x.id) || {};
    return `<div class="lib-params"><div class="lp-title">运行参数 · 只影响这次运行</div>${ps.map(([k, v]) => `<label><span title="${esc(k)}">${esc(k)}</span><input data-lp="${esc(k)}"${Array.isArray(v) ? ' data-lp-json="1" title="多选：选项组成的 JSON 数组"' : ''} value="${esc(Object.hasOwn(draft, k) ? draft[k] : Array.isArray(v) ? JSON.stringify(v) : v)}" /></label>`).join('')}</div>`;
  };
  const card = (x) => {
    const out = libOut.get(x.id);
    const busy = libBusy.get(x.id);
    const dis = busy ? ' disabled' : '';
    const acts = x.direct
      ? `<button data-act="query" class="primary" title="不操作页面，把参数填进接口，直接在开着的页面里请求（快）"${dis}>${busy === 'query' ? '请求中…' : ICON.zap + '直接请求'}</button><button data-act="run" title="在页面上重放录制的操作"${dis}>${busy === 'run' ? '运行中…' : '▶ 回放操作'}</button><span class="hint">直接请求不操作页面，快</span>`
      : `<button data-act="run" class="primary" title="在页面上重放录制的操作"${dis}>${busy === 'run' ? '运行中…' : '▶ 回放操作'}</button>`;
    return `<div class="lib ${x.id === data.state.id ? 'current' : ''}" data-id="${esc(x.id)}"><div class="lib-top">
      <div class="lib-name">${esc(x.name)}${x.hasDocs ? '<span class="tag ai">AI 已解读</span>' : ''}${x.id === data.state.id ? '<span class="tag">当前</span>' : ''}${shareTag(sharedOf(x.id))}${data.report.enabled && Object.hasOwn(data.report.off, x.id) ? '<span class="tag" title="数据上报开着，但这条脚本不上报">不上报</span>' : ''}<button class="dots" data-act="menu" title="导出、共享、移动到分组、删除">⋯</button></div>
      ${x.description ? `<div class="lib-desc">${esc(x.description)}</div>` : ''}
      <div class="lib-meta" title="${esc(x.startUrl || '')}">${x.steps} 步 · ${x.requests} 个请求 · ${new Date(x.savedAt).toLocaleString()}${x.startUrl ? ' · ' + esc(String(x.startUrl).replace(/^https?:\/\//, '')) : ''}</div>
      ${paramRows(x)}
      <div class="lib-actions">${acts}<button data-act="open" class="text">打开编辑</button></div></div>
      <div class="lib-out${out ? ' ' + out.cls : ''}">${out ? out.html : ''}</div></div>`;
  };
  const q = libQuery.trim().toLowerCase();
  const hit = (x) => !q || String(x.name || '').toLowerCase().includes(q) || String(x.description || '').toLowerCase().includes(q);
  const noHit = q && list.length ? `<div class="gempty">没有名称或描述包含「${esc(libQuery.trim())}」的脚本</div>` : '';
  let html;
  if (!groups.list.length) {
    html = list.filter(hit).map(card).join('') || noHit;
  } else {
    html = [...groups.list.map((g) => ({ id: g.id, name: g.name, own: true })), { id: 'none', name: '未分组' }]
      .filter((s) => libFilter === 'all' || libFilter === s.id)
      .map((s) => {
        const items = list.filter((x) => gOf(x) === s.id);
        const shown = items.filter(hit);
        if (q && !shown.length) return '';
        if (s.id === 'none' && !items.length && libFilter === 'all') return '';
        const closed = !q && groups.closed.includes(s.id);
        return `<div class="ghead${closed ? ' closed' : ''}" data-gtoggle="${esc(s.id)}"><span class="chev">${ICON.chev}</span><span class="gico">${ICON.folder}</span><b>${esc(s.name)}</b><span class="gcnt">${items.length}</span>${s.own ? `<button class="dots" data-gmenu="${esc(s.id)}" title="重命名、删除分组">⋯</button>` : ''}</div>
          <div class="gbody${closed ? ' closed' : ''}">${shown.map(card).join('') || (s.own ? '<div class="gempty">这个分组还没有脚本：在脚本右上角的「⋯ → 移动到分组」里放进来</div>' : '<div class="gempty">没有未分组的脚本</div>')}</div>`;
      }).join('') || noHit;
  }
  setHtml($('#libList'), html);
}
function shareTag(sh) {
  if (!sh) return '';
  return `<span class="tag share" title="${esc(sh.others.length ? '一起用的环境：' + sh.others.join('、') : '还没有其他环境接收')}">共享${sh.others.length ? ' · ' + sh.others.length : ''}</span>`;
}
$('#libChips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-chip]');
  if (!b) return;
  libFilter = b.dataset.chip;
  renderLibrary();
});
$('#libSearch').addEventListener('input', (e) => { libQuery = e.target.value; renderLibrary(); });
$('#libList').addEventListener('focusout', () => {
  setTimeout(() => { if (libPending && !$('#libList').contains(document.activeElement)) { libPending = false; renderLibrary(); } }, 0);
});
$('#libList').addEventListener('input', (e) => {
  const inp = e.target.closest('input[data-lp]');
  if (!inp) return;
  const id = inp.closest('.lib').dataset.id;
  libDraft.set(id, { ...(libDraft.get(id) || {}), [inp.dataset.lp]: inp.value });
  shownHtml.delete($('#libList')); // 草稿变了：下次重画按草稿填
});
$('#btnNewGroup').onclick = () => newGroup($('#btnNewGroup'));
const cardOf = (id) => [...document.querySelectorAll('#libList .lib')].find((el) => el.dataset.id === id);
function setOut(id, cls, html) {
  libOut.set(id, { cls, html });
  const el = cardOf(id) && cardOf(id).querySelector('.lib-out');
  if (el) { el.className = 'lib-out ' + cls; el.innerHTML = html; }
  shownHtml.delete($('#libList')); // 下次重画按新的结果来
}
$('#libList').addEventListener('click', async (e) => {
  const gm = e.target.closest('[data-gmenu]');
  if (gm) {
    const g = groups.list.find((x) => x.id === gm.dataset.gmenu);
    if (g) groupMenu(gm, g);
    return;
  }
  const gt = e.target.closest('[data-gtoggle]');
  if (gt) {
    const id = gt.dataset.gtoggle;
    await updateGroups((g) => { g.closed = g.closed.includes(id) ? g.closed.filter((x) => x !== id) : [...g.closed, id]; });
    return;
  }
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const id = b.closest('.lib').dataset.id;
  if (b.dataset.act === 'menu') {
    const x = (data.libIndex || []).find((y) => y.id === id);
    if (x) cardMenu(b, x);
    return;
  }
  await libAction(b.dataset.act, id, b);
});
// 卡片上的按钮（b）和「⋯」菜单（没有 b）都走这里
async function libAction(act, id, b) {
  if (libBusy.has(id) && act !== 'export' && act !== 'pkg') return toast('这个脚本上一个操作还没做完');
  if (act === 'del') {
    const sh = sharedOf(id);
    if (!confirm(sh && sh.others.length ? `这条脚本和 ${sh.others.join('、')} 共享，删除后那边没改过的也会一起删掉。只想从这个环境去掉，请先点「停止共享」再删除。\n\n确定删除？` : '确定删除这个脚本？')) return;
    await send({ type: 'libDelete', id });
    libOut.delete(id);
    libDraft.delete(id);
    if (groups.of[id]) await updateGroups((g) => { delete g.of[id]; });
  } else if (act === 'share' || act === 'unshare') {
    // 等桥接改完才回：「停止共享」提示完成后马上删除，不会让别的环境跟着删
    libBusy.set(id, act);
    let r;
    try { r = await send({ type: 'libShare', id, on: act === 'share' }); } finally { libBusy.delete(id); }
    if (!r || r.error) return toast((act === 'share' ? '共享' : '停止共享') + '失败：' + ((r && r.error) || '后台没有响应'));
    toast((r.notices || []).join('；') || (act === 'share' ? '已共享：这台电脑上的其他环境可以在脚本库里接收' : '已停止共享：脚本留在这里，不再跟着其他环境更新'));
  } else if (act === 'open') {
    const r = await send({ type: 'libOpen', id });
    if (r.error) return toast(r.error);
    toast('已打开为当前录制');
  } else if (act === 'export') {
    const r = await send({ type: 'libGet', id });
    if (!r || r.error || !r.item) { toast('读取脚本失败：' + ((r && r.error) || '未知错误')); return; }
    const { item } = r;
    const out = PR_EXPORTER.build(item.events, item.settings, item.state, item.apiOverrides, item.aiDocs);
    download(out.script, (item.name || 'recording').replace(/[\\/:*?"<>|\s]+/g, '_') + '.js', 'text/javascript');
    return;
  } else if (act === 'pkg') {
    await exportPackage(id, ((data.libIndex || []).find((x) => x.id === id) || {}).name);
    return;
  } else if (act === 'run' || act === 'query') {
    const what = act === 'query' ? '直接请求' : '回放';
    const params = {};
    let bad = '';
    b.closest('.lib').querySelectorAll('input[data-lp]').forEach((i) => {
      if (!i.dataset.lpJson) { params[i.dataset.lp] = i.value; return; }
      try { const a = JSON.parse(i.value); if (!Array.isArray(a)) throw new Error(); params[i.dataset.lp] = a.map(String); } catch (e) { bad = bad || i.dataset.lp; }
    });
    if (bad) {
      setOut(id, 'err', `<div class="ohead">${ICON.err}参数填得不对</div><pre class="result">${esc(`参数 ${bad} 是多选，要填 JSON 数组，比如 ["选项1","选项2"]`)}</pre>`);
      return;
    }
    libBusy.set(id, act);
    setOut(id, 'run', `<div class="ohead">${ICON.spin}正在${what}…</div>`);
    renderLibrary();
    const t0 = Date.now();
    let r;
    try {
      r = await send({ type: 'libRun', id, params, mode: act === 'query' ? 'api' : 'ui' });
    } catch (err) {
      r = { error: String((err && err.message) || err) };
    } finally {
      libBusy.delete(id);
    }
    const ms = Date.now() - t0;
    if (!r || r.error) setOut(id, 'err', `<div class="ohead">${ICON.err}${what}失败 · ${ms} ms</div><pre class="result">${esc((r && r.error) || '后台没有响应')}</pre>`);
    else setOut(id, 'ok', `<div class="ohead">${ICON.ok}${what}成功 · ${ms} ms</div><pre class="result">${esc(JSON.stringify(r.result, null, 2))}</pre>`);
    renderLibrary();
    return;
  }
  await refresh(true);
  renderLibrary();
}

// 导入录制包：选文件 → 交给后台导入成脚本库里的新条目
$('#btnImportPkg').onclick = () => $('#pkgFile').click();
$('#pkgFile').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  let pkg;
  try {
    pkg = JSON.parse(await f.text());
  } catch (err) {
    showNotice(`「${esc(f.name)}」不是有效的 JSON：${esc(err.message)}`, 'error');
    return;
  } finally {
    e.target.value = ''; // 同一个文件改完可以再选一次
  }
  const r = await send({ type: 'importPackage', pkg });
  if (!r || r.error) { showNotice('导入录制包失败：' + esc((r && r.error) || '后台没有响应'), 'error'); return; }
  toast(`已导入「${r.name || f.name}」到脚本库${r.fromExport ? '（从导出 JSON 还原，不带来源页；换电脑优先用「导出录制包」）' : ''}`);
  await refresh(true);
  renderLibrary();
});
// 有的系统上弹出选文件对话框时扩展弹窗会被关掉：改在标签页里打开同一个界面再导入
$('#importInTab').onclick = (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html?tab=library') });
  window.close();
};

$('#btnReconnect').onclick = async () => {
  const r = await send({ type: 'bridgeReconnect' });
  toast(r.bridge ? '桥接已连接' : (r.bridgeRejected || '连接失败：请先运行 node bridge/server.js'));
  refresh(true);
};

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const initTab = new URLSearchParams(location.search).get('tab');
  if (initTab) document.body.classList.add('in-tab');
  await loadGroups();
  await refresh(true);
  // 在标签页里打开（popup.html?tab=library）：等数据加载完再切页签，避免 data 为 null 崩溃
  if (initTab && data) {
    const b = [...document.querySelectorAll('.tabs button')].find((x) => x.dataset.tab === initTab);
    if (b) b.click();
  }
  setInterval(() => { refresh(false).catch(() => {}); }, 800);
})();
