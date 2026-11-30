// 数据上报中心后台页面。不用框架；所有数据都来自各人浏览器里抓的网页，不可信：
// 一律用 textContent / 文本节点填进页面，不拼 HTML（服务端另有 CSP 禁止内联脚本，双保险）。
'use strict';
(() => {
  const $ = (sel) => document.querySelector(sel);
  const TYPE_LABEL = { run: '运行结果', script: '录制包', requests: '请求记录' };
  const SOURCE_LABEL = { popup: '弹窗', ai: 'AI', http: 'HTTP', recording: '录制' };
  const MODE_LABEL = { ui: '页面回放', api: '直接请求' };
  const TZ = -new Date().getTimezoneOffset(); // 比 UTC 快多少分钟，按天统计、CSV 时间用
  const JSON_SHOW_MAX = 2 * 1024 * 1024; // 详情里最多显示这么多字：再多浏览器会卡住，完整的用复制或下载
  const TABS = ['records', 'persons', 'stats', 'settings'];

  // 建元素：文字走文本节点，属性走 setAttribute（属性值不会被当成代码执行）
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }

  // ---------- 小工具 ----------

  const pad = (n) => String(n).padStart(2, '0');
  function fmtTime(ms) {
    if (ms == null) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${i === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
  }
  const fmtNum = (n) => Number(n || 0).toLocaleString('zh-CN');
  let platformNames = {};
  const platformName = (id) => (id ? platformNames[id] || id : '（未识别）');
  const okBadge = (ok) => (ok == null ? h('span', { class: 'muted' }, '—')
    : ok ? h('span', { class: 'badge ok' }, '成功') : h('span', { class: 'badge fail' }, '失败'));

  let toastTimer = null;
  function toast(msg, isError) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = isError ? 'toast error' : 'toast';
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 5000 : 2500);
  }

  // 局域网里是 http://IP 访问，不算安全上下文，navigator.clipboard 用不了，退回老办法
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* 下面再试 */ }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }
  // 下载：服务端回 content-disposition: attachment，页面不会跳走
  function download(url) {
    const a = h('a', { href: url, download: '' });
    document.body.append(a);
    a.click();
    a.remove();
  }

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  // 改数据的请求带 x-pr-admin: 1（服务端防 CSRF 要求的）
  async function api(path, { method = 'GET', body } = {}) {
    const opt = { method, headers: {}, credentials: 'same-origin' };
    if (method !== 'GET') {
      opt.headers['x-pr-admin'] = '1';
      opt.headers['content-type'] = 'application/json';
      opt.body = JSON.stringify(body || {});
    }
    let res;
    try { res = await fetch(path, opt); } catch (e) { throw new ApiError(0, '连不上中心，请检查网络'); }
    let data = null;
    try { data = await res.json(); } catch (e) { /* 不是 JSON */ }
    if (res.status === 401 && path !== '/admin/api/login') {
      showLogin();
      throw new ApiError(401, '登录已过期，请重新登录');
    }
    if (!res.ok) throw new ApiError(res.status, (data && data.message) || `出错了（${res.status}）`);
    return data;
  }
  const report = (e) => { if (e.status !== 401) toast(e.message, true); };

  // ---------- 登录 ----------

  // 回登录框（退出、会话过期）：把页面上已经显示的数据都清掉，重新登录后从头加载
  function showLogin() {
    $('#app').hidden = true;
    closeDrawer();
    closeModal();
    recordsLoaded = false;
    listSeq++; // 还在路上的列表请求回来了也不再填
    state.page = 1;
    state.total = 0;
    $('#records-body').replaceChildren();
    $('#records-empty').hidden = true;
    $('#records-total').textContent = '';
    $('#page-info').textContent = '';
    for (const id of ['#persons-list', '#stats-cards', '#stats-daily', '#stats-person', '#stats-platform', '#stats-store']) $(id).replaceChildren();
    $('#platforms-text').value = '';
    $('#login').hidden = false;
    $('#login-password').focus();
  }
  function showApp() {
    $('#login').hidden = true;
    $('#app').hidden = false;
    loadOptions().catch(report).finally(route);
  }
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    const btn = e.target.querySelector('button');
    err.textContent = '';
    btn.disabled = true;
    try {
      await api('/admin/api/login', { method: 'POST', body: { password: $('#login-password').value } });
      $('#login-password').value = '';
      showApp();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false;
    }
  });
  $('#logout').addEventListener('click', async () => {
    try { await api('/admin/api/logout', { method: 'POST' }); } catch (e) { /* 反正要回登录页 */ }
    showLogin();
  });

  // ---------- 页签 ----------

  let recordsLoaded = false;
  function route() {
    if ($('#app').hidden) return;
    const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'records';
    for (const t of TABS) $(`#tab-${t}`).hidden = t !== tab;
    for (const a of document.querySelectorAll('.tabs a')) a.classList.toggle('active', a.dataset.tab === tab);
    if (tab === 'records') {
      if (!recordsLoaded) { recordsLoaded = true; loadRecords(); } else loadOptions().catch(report);
    } else if (tab === 'persons') loadPersons();
    else if (tab === 'stats') loadStats();
    else loadSettings();
  }
  window.addEventListener('hashchange', route);

  // ---------- 记录 ----------

  const filtersForm = $('#filters');
  const state = { page: 1, size: 50, total: 0, filters: {} };
  let listSeq = 0;

  // 下拉框：「全部」和「（没填的）」的 value 都是空，靠 data-empty 区分；真实的值原样放，不去空格
  const optKey = (o) => (o ? (o.dataset.empty ? '\u0000empty' : `v:${o.value}`) : '');
  function fillSelect(sel, items) {
    const keep = optKey(sel.selectedOptions[0]);
    sel.replaceChildren(h('option', { value: '' }, '全部'), ...items.map((it) => h('option', { value: it.value, 'data-empty': it.empty ? '1' : null }, it.label)));
    const i = [...sel.options].findIndex((o) => optKey(o) === keep);
    sel.selectedIndex = i >= 0 ? i : 0;
  }
  const emptyOr = (v, label, show = (x) => x) => (v ? { value: v, label: show(v) } : { value: '', empty: true, label });
  async function loadOptions() {
    const d = await api('/admin/api/options');
    platformNames = Object.fromEntries((d.platformRules || []).map((p) => [p.id, p.name]));
    const el = filtersForm.elements;
    fillSelect(el.person, d.persons.map((p) => ({ value: String(p.id), label: p.name })));
    fillSelect(el.platform, d.platforms.map((v) => emptyOr(v, '（未识别）', (x) => `${platformName(x)}${platformNames[x] && platformNames[x] !== x ? `（${x}）` : ''}`)));
    fillSelect(el.store, d.stores.map((v) => emptyOr(v, '（没填店铺）')));
    fillSelect(el.script, d.scripts.map((v) => emptyOr(v, '（没有脚本）')));
    const sources = [...new Set([...Object.keys(SOURCE_LABEL), ...d.sources])];
    fillSelect(el.source, sources.map((v) => emptyOr(v, '（没有来源）', (x) => SOURCE_LABEL[x] || x)));
  }

  // 日期按看的人这边的时区算：开始日期 0 点起，到结束日期第二天 0 点前
  function readFilters() {
    const fd = new FormData(filtersForm);
    const el = filtersForm.elements;
    const out = {};
    // 下拉框的值原样提交；选了「（没填的）」用 <名字>_empty=1
    for (const k of ['person', 'platform', 'store', 'type', 'source', 'script', 'ok']) {
      const o = el[k].selectedOptions[0];
      if (o && o.dataset.empty) out[`${k}_empty`] = '1';
      else if (o && o.value !== '') out[k] = o.value;
    }
    const q = String(fd.get('q') || '').trim();
    if (q) out.q = q;
    const from = String(fd.get('from') || '');
    const to = String(fd.get('to') || '');
    if (from) out.from = String(new Date(`${from}T00:00:00`).getTime());
    if (to) {
      const d = new Date(`${to}T00:00:00`);
      d.setDate(d.getDate() + 1);
      out.to = String(d.getTime());
    }
    if (out.from && out.to && Number(out.from) >= Number(out.to)) throw new Error('开始日期不能晚于结束日期');
    return out;
  }
  const qs = (obj) => new URLSearchParams(obj).toString();

  function recordRow(r) {
    const open = () => openDetail(r.n);
    return h('tr', { tabindex: '0', 'data-n': r.n, class: r.n === detail.n ? 'active' : null, onclick: open, onkeydown: (e) => { if (e.key === 'Enter') open(); } },
      h('td', { class: 'time', title: r.at == null ? '没有客户端时间，这里是中心收到的时间' : `中心收到：${fmtTime(r.received_at)}` }, fmtTime(r.t)),
      h('td', null, r.person || ''),
      h('td', null, platformName(r.platform)),
      h('td', { class: 'clip', title: r.store || null }, r.store || h('span', { class: 'muted' }, '—')),
      h('td', null, h('span', { class: TYPE_LABEL[r.type] ? `badge type-${r.type}` : 'badge' }, TYPE_LABEL[r.type] || r.type)),
      h('td', null, SOURCE_LABEL[r.source] || r.source || h('span', { class: 'muted' }, '—')),
      h('td', { class: 'clip', title: r.script_name || null }, r.script_name || h('span', { class: 'muted' }, '—')),
      h('td', null, okBadge(r.ok)),
      h('td', { class: 'num' }, r.truncated ? h('span', { class: 'badge fail', title: '数据太大，扩展只发了前一部分' }, '截断') : null, ' ', fmtBytes(r.size)));
  }

  async function loadRecords() {
    const seq = ++listSeq;
    const filters = { ...state.filters }; // 这次查询用的条件：查成功了才记成「列表上显示的」，导出照它来
    const body = $('#records-body');
    body.replaceChildren(h('tr', null, h('td', { colspan: '9', class: 'muted' }, '加载中…')));
    $('#records-empty').hidden = true;
    try {
      const d = await api(`/admin/api/records?${qs({ ...state.filters, page: state.page, size: state.size })}`);
      if (seq !== listSeq) return; // 已经有更新的查询了
      state.total = d.total;
      state.shown = { filters, total: d.total };
      body.replaceChildren(...d.items.map(recordRow));
      $('#records-empty').hidden = d.items.length > 0;
      const pages = Math.max(1, Math.ceil(d.total / state.size));
      $('#records-total').textContent = `共 ${fmtNum(d.total)} 条`;
      $('#page-info').textContent = `第 ${state.page} / ${fmtNum(pages)} 页`;
      $('#page-prev').disabled = state.page <= 1;
      $('#page-next').disabled = state.page >= pages;
    } catch (e) {
      if (seq !== listSeq) return;
      body.replaceChildren();
      report(e);
    }
  }
  function search() {
    try { state.filters = readFilters(); } catch (e) { toast(e.message, true); return; }
    const terms = String(state.filters.q || '').split(/\s+/).filter(Boolean);
    $('#keyword-hint').hidden = !terms.some((t) => [...t].length < 3);
    state.page = 1;
    loadRecords();
  }
  filtersForm.addEventListener('submit', (e) => { e.preventDefault(); search(); });
  $('#filters-reset').addEventListener('click', () => { filtersForm.reset(); search(); });
  $('#page-size').addEventListener('change', (e) => { state.size = Number(e.target.value) || 50; state.page = 1; loadRecords(); });
  $('#page-prev').addEventListener('click', () => { if (state.page > 1) { state.page--; loadRecords(); } });
  $('#page-next').addEventListener('click', () => { state.page++; loadRecords(); });

  // 导出按列表上最后一次查询成功时的条件（和看到的一致）：新条件还在查、或者查失败了，都不用新条件
  function exportAs(kind) {
    const shown = state.shown;
    if (!shown || !shown.total) { toast('没有可导出的记录', true); return; }
    download(`/admin/api/export.${kind}?${qs({ ...shown.filters, tz: TZ })}`);
    toast(`开始导出 ${fmtNum(shown.total)} 条，浏览器会下载文件`);
  }
  $('#export-json').addEventListener('click', () => exportAs('json'));
  $('#export-csv').addEventListener('click', () => exportAs('csv'));

  // ---------- 详情 ----------

  let detail = { n: null, text: '' };
  function safeLink(url) {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') return h('a', { href: u.href, target: '_blank', rel: 'noopener noreferrer' }, url);
    } catch (e) { /* 不是网址，按文字显示 */ }
    return url;
  }
  async function openDetail(n) {
    detail = { n, text: '' };
    // 列表里点开的这一行保持高亮，关掉详情后还找得到刚看的是哪条
    for (const tr of $('#records-body').querySelectorAll('tr[data-n]')) tr.classList.toggle('active', Number(tr.dataset.n) === n);
    $('#drawer').hidden = false;
    $('#drawer-title').textContent = '记录详情';
    $('#drawer-meta').replaceChildren();
    $('#drawer-cut').hidden = true;
    $('#drawer-json').textContent = '加载中…';
    let d;
    try { d = await api(`/admin/api/records/${n}`); } catch (e) {
      if (detail.n === n) $('#drawer-json').textContent = e.message;
      return;
    }
    if (detail.n !== n) return; // 已经点了别的
    const m = d.meta;
    $('#drawer-title').textContent = m.script_name || TYPE_LABEL[m.type] || '记录详情';
    const rows = [
      ['记录 ID', m.id],
      ['时间', m.at == null ? `${fmtTime(m.t)}（没有客户端时间，用的是收到时间）` : fmtTime(m.at)],
      ['收到时间', fmtTime(m.received_at)],
      ['人员', m.person],
      ['电脑', m.machine],
      ['浏览器', [m.browser_label, m.browser_id && `（${m.browser_id}）`].filter(Boolean).join('')],
      ['平台', m.platform ? `${platformName(m.platform)}（${m.platform}）` : '（未识别）'],
      ['店铺', m.store],
      ['类型', `${TYPE_LABEL[m.type] || m.type}（${m.type}）`],
      ['来源', m.source && `${SOURCE_LABEL[m.source] || m.source}（${m.source}）`],
      ['脚本', [m.script_name, m.script_id && `（${m.script_id}）`].filter(Boolean).join('')],
      ['网址', m.url && safeLink(m.url)],
      ['模式', m.mode && `${MODE_LABEL[m.mode] || m.mode}（${m.mode}）`],
      ['接口', m.api],
      ['结果', m.ok == null ? '' : okBadge(m.ok)],
      ['错误', m.error],
      ['耗时', m.duration_ms == null ? '' : `${fmtNum(m.duration_ms)} ms`],
      ['大小', `${fmtBytes(m.size)}（压缩后存 ${fmtBytes(m.stored)}）`],
      ['截断', m.truncated ? '是：数据太大，扩展只发了前一部分' : ''],
      ['版本', [m.ext_version && `扩展 ${m.ext_version}`, m.bridge_version && `桥接 ${m.bridge_version}`].filter(Boolean).join('　')],
      ['Key', m.kid && `prk_${m.kid}_…`],
    ];
    $('#drawer-meta').replaceChildren(...rows.filter(([, v]) => v !== '' && v != null).flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
    detail.text = JSON.stringify(d.record, null, 2);
    const cut = detail.text.length > JSON_SHOW_MAX;
    $('#drawer-json').textContent = cut ? detail.text.slice(0, JSON_SHOW_MAX) : detail.text;
    $('#drawer-cut').hidden = !cut;
    $('#drawer-cut').textContent = cut ? `内容有 ${fmtBytes(detail.text.length)}，这里只显示前 ${fmtBytes(JSON_SHOW_MAX)}；完整的请点「复制」或「下载」。` : '';
  }
  function closeDrawer() { $('#drawer').hidden = true; detail = { n: null, text: '' }; $('#drawer-json').textContent = ''; }
  for (const el of document.querySelectorAll('#drawer [data-close]')) el.addEventListener('click', closeDrawer);
  $('#drawer-copy').addEventListener('click', async () => {
    if (!detail.text) return;
    const ok = await copyText(detail.text);
    toast(ok ? '已复制完整 JSON' : '复制失败，请用「下载」', !ok);
  });
  $('#drawer-download').addEventListener('click', () => { if (detail.n != null) download(`/admin/api/records/${detail.n}?download=1`); });

  // ---------- 人员与 Key ----------

  async function loadPersons() {
    let d;
    try { d = await api('/admin/api/persons'); } catch (e) { report(e); return; }
    $('#persons-list').replaceChildren(...(d.persons.length ? d.persons.map(personCard)
      : [h('div', { class: 'panel muted' }, '还没有人员。先在右上角新建一个，再给他发 Key。')]));
  }
  function personCard(p) {
    const active = p.keys.filter((k) => k.revoked_at == null).length;
    return h('div', { class: 'person' },
      h('div', { class: 'person-head' },
        h('h3', null, p.name),
        h('span', { class: 'muted small' }, `${fmtNum(p.records)} 条记录 · ${active} 个在用的 Key · ${fmtTime(p.created_at)} 新建`),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn small primary', type: 'button', onclick: () => issueKey(p) }, '发 Key')),
      p.keys.length
        ? h('table', { class: 'grid' },
          h('thead', null, h('tr', null, h('th', null, 'Key'), h('th', null, '状态'), h('th', null, '创建时间'), h('th', null, '最后使用'), h('th', null, '最后来自'), h('th', null, ''))),
          h('tbody', null, p.keys.map((k) => keyRow(p, k))))
        : h('div', { class: 'none' }, '还没有 Key'));
  }
  function keyRow(p, k) {
    const revoked = k.revoked_at != null;
    return h('tr', null,
      h('td', { class: 'kid' }, `prk_${k.kid}_…`),
      h('td', null, revoked ? h('span', { class: 'badge off' }, `${fmtTime(k.revoked_at)} 停用`) : h('span', { class: 'badge ok' }, '在用')),
      h('td', null, fmtTime(k.created_at)),
      h('td', null, k.last_used_at ? fmtTime(k.last_used_at) : h('span', { class: 'muted' }, '还没用过')),
      h('td', null, k.last_ip || ''),
      h('td', { class: 'num' }, revoked ? null : h('button', { class: 'btn small danger', type: 'button', onclick: () => revokeKey(p, k) }, '停用')));
  }
  $('#person-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = e.target.elements.name;
    try {
      const d = await api('/admin/api/persons', { method: 'POST', body: { name: input.value } });
      input.value = '';
      toast(`已新建「${d.person.name}」，接着给他发个 Key`);
      loadPersons();
    } catch (ex) { report(ex); }
  });
  async function issueKey(p) {
    let d;
    try { d = await api(`/admin/api/persons/${p.id}/keys`, { method: 'POST' }); } catch (e) { report(e); return; }
    $('#modal-title').textContent = `给「${p.name}」的新 Key`;
    $('#modal-key').textContent = d.key;
    $('#modal').hidden = false;
    loadPersons();
  }
  async function revokeKey(p, k) {
    if (!window.confirm(`停用「${p.name}」的 Key prk_${k.kid}_… ？\n\n停用后用这个 Key 的电脑就发不上来了，不能恢复（需要的话再发一个新的）。`)) return;
    try {
      await api(`/admin/api/keys/${k.kid}/revoke`, { method: 'POST' });
      toast('已停用');
      loadPersons();
    } catch (e) { report(e); }
  }
  // 关掉弹窗就把 Key 从页面上清掉
  function closeModal() { $('#modal').hidden = true; $('#modal-key').textContent = ''; }
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-copy').addEventListener('click', async () => {
    const ok = await copyText($('#modal-key').textContent);
    toast(ok ? '已复制 Key' : '复制失败，请手动选中复制', !ok);
  });

  // ---------- 统计 ----------

  // 建 SVG 元素：和 h() 一样，文字走文本节点、属性走 setAttribute
  function svgEl(tag, attrs, ...kids) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }
  // 最近 30 天柱状图：按容器宽度画（字不会被拉伸），三条刻度线、日均线，今天的柱子用绿色，悬停整列显示日期和条数
  function dailyChart(daily, width) {
    const W = Math.max(480, Math.round(width || 900));
    const H = 200, padL = 44, padR = 12, padT = 22, padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const max = Math.max(1, ...daily.map((x) => x.count));
    const avg = daily.length ? daily.reduce((s, x) => s + x.count, 0) / daily.length : 0;
    const step = plotW / Math.max(1, daily.length);
    const barW = Math.max(6, Math.min(22, step * 0.62));
    const yOf = (v) => Math.round(padT + plotH * (1 - v / max)) + 0.5;
    const grids = [0, 0.5, 1].map((r) => svgEl('g', { class: 'chart-grid' },
      svgEl('line', { x1: padL, y1: yOf(max * r), x2: W - padR, y2: yOf(max * r) }),
      svgEl('text', { x: padL - 8, y: yOf(max * r) + 4, 'text-anchor': 'end' }, fmtNum(Math.round(max * r)))));
    const avgLine = avg > 0 ? [
      svgEl('line', { class: 'chart-avg', x1: padL, y1: yOf(avg), x2: W - padR, y2: yOf(avg) }),
      svgEl('text', { class: 'chart-avg-label', x: W - padR, y: yOf(avg) - 5, 'text-anchor': 'end' }, `日均 ${fmtNum(Math.round(avg))}`),
    ] : [];
    const cols = daily.map((x, i) => {
      const cx = padL + i * step + step / 2;
      const bh = x.count ? Math.max(3, (x.count / max) * plotH) : 1.5;
      const by = padT + plotH - bh;
      const today = i === daily.length - 1;
      const label = i === 0 || i % 5 === 4 || today;
      return svgEl('g', { class: `chart-col${today ? ' is-today' : ''}${x.count ? '' : ' is-zero'}` },
        svgEl('title', null, `${x.day}：${fmtNum(x.count)} 条`),
        svgEl('rect', { class: 'chart-hit', x: cx - step / 2, y: padT, width: step, height: plotH, rx: 4 }),
        svgEl('rect', { class: 'chart-bar', x: cx - barW / 2, y: by, width: barW, height: bh, rx: 3 }),
        svgEl('text', { class: 'chart-tip', x: Math.min(W - padR - 40, Math.max(padL + 40, cx)), y: Math.max(13, Math.min(by, padT + plotH - 12) - 7), 'text-anchor': 'middle' }, `${x.day.slice(5)}：${fmtNum(x.count)} 条`),
        label ? svgEl('text', { class: 'chart-x', x: cx, y: H - 8, 'text-anchor': 'middle' }, today ? '今天' : x.day.slice(5)) : null);
    });
    return svgEl('svg', { class: 'chart-svg', viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `最近 30 天每天的记录数，日均 ${Math.round(avg)} 条` }, grids, avgLine, cols);
  }
  let lastDaily = null;
  function drawDaily() {
    if (!lastDaily) return;
    const box = $('#stats-daily');
    box.replaceChildren(dailyChart(lastDaily, box.clientWidth));
  }
  let resizeTimer = null;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawDaily, 150); });

  function card(label, value, sub) {
    return h('div', { class: 'card' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), sub ? h('div', { class: 'sub' }, sub) : null);
  }
  function rank(items, nameOf) {
    if (!items.length) return h('div', { class: 'muted' }, '暂无数据');
    const max = Math.max(1, ...items.map((x) => x.count));
    const total = items.reduce((s, x) => s + x.count, 0) || 1;
    return h('div', { class: 'rank' }, items.flatMap((x) => {
      const fill = h('div');
      fill.style.width = `${(x.count / max) * 100}%`;
      const name = nameOf(x);
      const share = (x.count / total) * 100;
      return [h('div', { class: 'name', title: name }, name),
        h('div', { class: 'count' }, fmtNum(x.count), h('span', { class: 'share' }, `${share >= 10 ? Math.round(share) : share.toFixed(1)}%`)),
        h('div', { class: 'track' }, fill)];
    }));
  }
  async function loadStats() {
    let d;
    try { d = await api(`/admin/api/stats?tz=${TZ}`); } catch (e) { report(e); return; }
    const last30 = d.daily.reduce((s, x) => s + x.count, 0);
    const today = d.daily.length ? d.daily[d.daily.length - 1].count : 0;
    const byType = Object.fromEntries(d.byType.map((x) => [x.type, x]));
    $('#stats-cards').replaceChildren(
      card('总记录数', fmtNum(d.total.count), `原始 ${fmtBytes(d.total.size)} · 压缩后 ${fmtBytes(d.total.stored)}`),
      card('占用空间', fmtBytes(d.disk), '数据库文件（含全文索引）'),
      card('今天', fmtNum(today), `最近 30 天 ${fmtNum(last30)} 条`),
      ...['run', 'script', 'requests'].map((t) => card(TYPE_LABEL[t], fmtNum(byType[t] ? byType[t].count : 0), `压缩后 ${fmtBytes(byType[t] ? byType[t].stored : 0)}`)));

    lastDaily = d.daily;
    drawDaily();
    $('#stats-person').replaceChildren(rank(d.byPerson, (x) => x.name));
    $('#stats-platform').replaceChildren(rank(d.byPlatform, (x) => platformName(x.platform)));
    $('#stats-store').replaceChildren(rank(d.byStore, (x) => `${x.store || '（没填店铺）'} · ${platformName(x.platform)}`));
  }

  // ---------- 设置 ----------

  let defaultPlatforms = [];
  async function loadSettings() {
    let d;
    try { d = await api('/admin/api/settings'); } catch (e) { report(e); return; }
    const el = $('#retention-form').elements;
    for (const t of ['run', 'script', 'requests']) el[t].value = d.retention[t];
    defaultPlatforms = d.defaultPlatforms;
    $('#platforms-text').value = JSON.stringify(d.platforms, null, 2);
    $('#platforms-error').textContent = '';
  }
  $('#retention-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const el = e.target.elements;
    try {
      await api('/admin/api/settings/retention', { method: 'POST', body: { run: Number(el.run.value), script: Number(el.script.value), requests: Number(el.requests.value) } });
      toast('保留期已保存，下次清理（每小时一次）时生效');
    } catch (ex) { report(ex); }
  });
  function parsePlatforms() {
    try { return JSON.parse($('#platforms-text').value); } catch (e) { throw new Error(`JSON 格式不对：${e.message}`); }
  }
  $('#platforms-format').addEventListener('click', () => {
    try {
      $('#platforms-text').value = JSON.stringify(parsePlatforms(), null, 2);
      $('#platforms-error').textContent = '';
    } catch (e) { $('#platforms-error').textContent = e.message; }
  });
  $('#platforms-default').addEventListener('click', () => {
    if (!window.confirm('把编辑框换成默认规则？点「保存平台规则」后才生效。')) return;
    $('#platforms-text').value = JSON.stringify(defaultPlatforms, null, 2);
    $('#platforms-error').textContent = '';
  });
  $('#platforms-save').addEventListener('click', async () => {
    const err = $('#platforms-error');
    err.textContent = '';
    try {
      const d = await api('/admin/api/settings/platforms', { method: 'POST', body: { platforms: parsePlatforms() } });
      $('#platforms-text').value = JSON.stringify(d.platforms, null, 2);
      platformNames = Object.fromEntries(d.platforms.map((p) => [p.id, p.name]));
      toast(`平台规则已保存（${d.platforms.length} 个平台），各台桥接下次取配置时用新的`);
    } catch (e) {
      if (e.status !== 401) err.textContent = e.message;
    }
  });

  // ---------- 启动 ----------

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#modal').hidden) closeModal();
    else if (!$('#drawer').hidden) closeDrawer();
  });
  api('/admin/api/session').then((s) => (s && s.loggedIn ? showApp() : showLogin()), showLogin);
})();
