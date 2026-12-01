// 运行在页面主环境 (MAIN world)：拦截 fetch / XMLHttpRequest，以及 JSONP、EventSource、WebSocket、sendBeacon，
// 抓取请求与响应数据，通过 window.postMessage 交给 content script。只有在录制状态下才会读取响应体。
// 页面钩子看不到的（Worker 里的请求、表单提交、下载）由后台用 webRequest 补记（见 background.js“浏览器层面的兜底抓取”）。
(() => {
  if (window.__PAGE_RECORDER_HOOK__) return;
  // 空白 iframe（about:blank、srcdoc）没有自己的 content script 来转发：交给最近的、有地址的外层页面里的钩子
  try {
    if (/^about:/.test(location.href) && window.parent !== window) {
      let w = window.parent;
      while (/^about:/.test(w.location.href) && w.parent !== w) w = w.parent;
      if (typeof w.__PR_HOOK_PATCH__ === 'function') { w.__PR_HOOK_PATCH__(window); return; }
    }
  } catch (e) { /* 沙箱 iframe 访问不了外层：按独立页面处理 */ }
  try { Object.defineProperty(window, '__PAGE_RECORDER_HOOK__', { value: true }); } catch (e) { return; }

  const TAG = '__page_recorder__';
  let state = null; // null = 尚未得知(先缓冲) | true = 录制中 | false = 未录制
  let buffer = [];
  let maxBody = 512 * 1024;
  let port = null; // 只传录制遥测，MAIN world 不持有扩展权限或凭据
  // xml 只认 /xml、+xml（xlsx 的类型名 …openxmlformats… 里也有 xml 这几个字母，那是二进制文件）
  const TEXT_CT = /json|^text\/|[/+]xml\b|javascript|ecmascript|x-www-form-urlencoded|graphql|event-stream|csv|yaml/i;
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  function sendToContent(msg) {
    if (!port) return;
    try {
      port.postMessage(msg);
    } catch (e) {
      try { port.postMessage(JSON.parse(JSON.stringify(msg))); } catch (e2) { /* ignore */ }
    }
  }
  function post(data) {
    sendToContent({ [TAG]: 'net', data });
  }
  function emit(data) {
    if (state === true) post(data);
    else if (state === null) {
      buffer.push(data);
      if (buffer.length > 300) buffer.shift();
    }
  }
  function onContentMsg(d) {
    if (!d || typeof d !== 'object') return;
    if (d[TAG] === 'state') {
      state = !!d.recording;
      if (d.maxBody) maxBody = d.maxBody;
      if (state) buffer.forEach(post);
      buffer = [];
      syncObservers();
    }
  }
  const announce = () => window.postMessage({ [TAG]: 'ready' }, '*');
  const onInit = (e) => {
    const d = e.data;
    if (!e.isTrusted || e.source !== window || !d) return;
    if (d[TAG] === 'helloHook') { announce(); return; }
    if (d[TAG] !== 'init' || !e.ports?.[0]) return;
    e.stopImmediatePropagation();
    // 扩展更新后新的 content script 来接管：换到它的端口（这里传的只是这个页面自己的请求）
    if (port) { try { port.close(); } catch (x) { /* ignore */ } }
    port = e.ports[0];
    port.onmessage = (ev) => onContentMsg(ev.data);
    sendToContent({ [TAG]: 'initAck' });
  };
  window.addEventListener('message', onInit, true);
  announce();
  // 兜底：若 10 秒内没有任何 content script 接管（如极端沙箱帧），停止缓冲并释放内存
  setTimeout(() => {
    if (state === null) {
      state = false;
      buffer = [];
      syncObservers();
    }
  }, 10000);
  const active = () => state !== false;

  function parseText(text, ct) {
    if (typeof text !== 'string') return null;
    const size = text.length;
    const truncated = size > maxBody;
    const t = truncated ? text.slice(0, maxBody) : text;
    if (!truncated && (/json/i.test(ct || '') || /^\s*[[{]/.test(t))) {
      try { return { type: 'json', value: JSON.parse(t), size }; } catch (e) { /* not json */ }
    }
    const out = { type: 'text', value: t, size };
    if (truncated) out.truncated = true;
    return out;
  }

  // 对象的类型按标签认（空白 iframe 里的对象是另一个窗口造的，instanceof 对不上）
  const tagOf = (x) => Object.prototype.toString.call(x).slice(8, -1);
  async function serializeBody(body) {
    try {
      if (body == null) return null;
      if (typeof body === 'string') return parseText(body);
      const tag = tagOf(body);
      if (tag === 'URLSearchParams') return { type: 'form', value: body.toString() };
      if (tag === 'FormData') {
        const value = [];
        body.forEach((v, k) => value.push([k, typeof v === 'string' ? v : { file: v.name, size: v.size, mime: v.type }]));
        return { type: 'multipart', value };
      }
      if (tag === 'Blob' || tag === 'File') {
        if (body.size <= maxBody && TEXT_CT.test(body.type || '')) return parseText(await body.text(), body.type);
        return { type: 'blob', size: body.size, mime: body.type };
      }
      if (tag === 'ArrayBuffer' || ArrayBuffer.isView(body)) return { type: 'binary', size: body.byteLength };
      if (body.nodeType === 9) {
        return parseText(new XMLSerializer().serializeToString(body), 'xml');
      }
      if (tag === 'ReadableStream') return { type: 'stream' };
      return parseText(String(body));
    } catch (e) {
      return { type: 'error', value: String(e) };
    }
  }

  function headersToObj(h) {
    const o = {};
    if (!h) return o;
    try {
      if (tagOf(h) === 'Headers') h.forEach((v, k) => { o[k] = v; });
      else if (Array.isArray(h)) h.forEach(([k, v]) => { o[String(k).toLowerCase()] = String(v); });
      else Object.keys(h).forEach((k) => { o[k.toLowerCase()] = String(h[k]); });
    } catch (e) { /* ignore */ }
    return o;
  }

  function parseRawHeaders(raw) {
    const o = {};
    (raw || '').trim().split(/[\r\n]+/).forEach((line) => {
      const i = line.indexOf(':');
      if (i > 0) o[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    });
    return o;
  }

  // 头里写的 charset 对应的解码器；没写、写的是 UTF-8、浏览器不认识的编码名都是 null（照 UTF-8）
  function charsetDecoder(ct) {
    const m = /(?:^|;)\s*charset\s*=\s*["']?([\w.:-]+)["']?\s*(?:;|$)/i.exec(ct || '');
    try { const d = m && new TextDecoder(m[1]); return d && d.encoding !== 'utf-8' ? d : null; } catch (e) { return null; }
  }
  // 边收字节边解码。头里写了别的 charset 时先当 UTF-8 严格解（留着原始字节），解不开再换头里的编码从头解：
  // - 写 ISO-8859-1 / windows-1252 的（Tomcat 常这么写错，内容其实是 UTF-8）：严格解得开就是 UTF-8
  // - 写 GBK、Big5 这些的：还得解出中文这类三字节的字（BOM 也算）才认 UTF-8。只有一两个汉字的 GBK
  //   常常恰好也是合法 UTF-8（「女」解成「Ů」），但解出来只有两字节的拉丁、希腊字母
  function bodyDecoder(ct) {
    const alt = charsetDecoder(ct);
    let dec = new TextDecoder('utf-8', { fatal: !!alt, ignoreBOM: !!alt });
    let seen = alt ? [] : null;
    let sure = !alt || alt.encoding === 'windows-1252'; // 严格解得开就认 UTF-8
    const swap = () => {
      dec = alt;
      out.text = '';
      for (const b of seen) out.text += dec.decode(b, { stream: true });
      seen = null;
    };
    const add = (t) => {
      if (!sure && /[\u0800-\uffff]/.test(t)) sure = true;
      out.text += t;
    };
    const out = {
      text: '',
      push(bytes) {
        if (!seen) { out.text += dec.decode(bytes, { stream: true }); return; }
        seen.push(bytes);
        try { add(dec.decode(bytes, { stream: true })); } catch (e) { swap(); }
      },
      // flush 为 false：截断了，最后半个字不要
      end(flush = true) {
        if (seen && flush) { try { add(dec.decode()); } catch (e) { swap(); } }
        if (seen && !sure) swap();
        if (seen) { seen = null; out.text = out.text.replace(/^\uFEFF/, ''); } // 认定是 UTF-8，BOM 和 res.text() 一样去掉
        else if (flush) out.text += dec.decode();
        return out.text;
      },
    };
    return out;
  }
  const decodeBody = (buf, ct) => { const d = bodyDecoder(ct); d.push(buf); return d.end(); };

  // 以流的方式读取响应副本：超过上限或超时(长连接/SSE)就截断，不影响页面自身读取。
  // charset 是按哪个头解码，请求体传空（浏览器发字符串请求体总是 UTF-8，不管头里写的什么）
  async function readStream(res, ct, maxMs, charset = ct) {
    if (!res.body) return parseText(await res.text(), ct);
    const reader = res.body.getReader();
    const body = bodyDecoder(charset);
    let truncated = false;
    const limitMs = maxMs || (/event-stream/i.test(ct || '') ? 5000 : 30000);
    const deadline = Date.now() + limitMs;
    try {
      for (;;) {
        const remain = deadline - Date.now();
        if (remain <= 0) { truncated = true; break; }
        let tid = null;
        const r = await Promise.race([
          reader.read(),
          new Promise((resolve) => { tid = setTimeout(() => resolve({ timeout: true }), remain); }),
        ]);
        if (tid !== null) clearTimeout(tid);
        if (r.timeout) { truncated = true; break; }
        if (r.done) break;
        body.push(r.value);
        if (body.text.length > maxBody) { truncated = true; break; }
      }
    } finally {
      if (truncated) reader.cancel().catch(() => {});
    }
    const text = body.end(!truncated);
    const out = parseText(text, ct);
    if (truncated && out) { out.truncated = true; if (out.type === 'json') { out.type = 'text'; out.value = text; } }
    return out;
  }

  // ---------------- 没挂到页面上的文件框 ----------------
  // document.createElement('input') 后直接 .click() 选文件（VueUse useFileDialog、编辑器的上传按钮）：
  // change 事件不经过 document，录制端收不到，这里替它报告选了哪些文件
  try {
    const IP = HTMLInputElement.prototype;
    const watch = (input) => {
      if (input.type !== 'file' || input.isConnected || input.__prWatch) return;
      input.__prWatch = true;
      input.addEventListener('change', () => {
        if (state !== true) return;
        const files = [...(input.files || [])].map((f) => f.name);
        if (files.length) sendToContent({ [TAG]: 'filepick', files, multiple: !!input.multiple, accept: input.accept || '' });
      });
    };
    for (const name of ['click', 'showPicker']) {
      const orig = IP[name];
      if (typeof orig !== 'function') continue;
      IP[name] = function () { try { watch(this); } catch (e) { /* ignore */ } return orig.apply(this, arguments); };
    }
  } catch (e) { /* ignore */ }

  // ---------------- 原生弹窗 ----------------
  // 录下弹窗类型、内容和用户的选择，回放时按同样的选择应答
  for (const kind of ['alert', 'confirm', 'prompt']) {
    const orig = window[kind];
    if (typeof orig !== 'function') continue;
    window[kind] = function (message) {
      const result = orig.apply(this, arguments);
      if (state === true) {
        try { sendToContent({ [TAG]: 'dialog', kind, message: String(message == null ? '' : message).slice(0, 300), result: kind === 'alert' ? true : result }); } catch (e) { /* ignore */ }
      }
      return result;
    };
  }
  // 发请求的那一刻通知录制端核对字段值（选完日期立刻发请求时，请求里的值就是这一刻的）
  const reqStart = () => { if (state === true) sendToContent({ [TAG]: 'reqstart' }); };

  // ---------------- JSONP ----------------
  // <script src="…?callback=fn"> 这种请求不走 fetch / XHR（淘宝、1688 的 mtop，老系统的跨域接口）：
  // 看到带回调参数的脚本插进页面，就把那个回调包一层，返回的数据从回调的参数里拿
  const CB_KEY = /^(callback|cb|jsonp|jsoncallback|jsonpcallback|_callback|callbackname|jsonp_callback|_jsonp|_cb)$/i;
  const CB_NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
  const observers = []; // [观察器, 文档]
  function noteScript(W, s, seen) {
    if (seen.has(s) || !active()) return;
    let u;
    try { u = new URL(s.src); } catch (e) { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    let key = null;
    let name = null;
    for (const [k, v] of u.searchParams) if (CB_KEY.test(k) && CB_NAME.test(v)) { key = k; name = v; break; }
    if (!key) return;
    seen.add(s);
    const parts = name.split('.');
    const prop = parts.pop();
    let holder = W;
    for (const p of parts) holder = holder == null ? null : holder[p];
    const rec = { id: uid(), via: 'jsonp', ts: Date.now(), pageUrl: location.href, method: 'GET', url: u.href, requestHeaders: {}, credentials: 'include', jsonp: key };
    let done = false;
    const finish = (got, data, err) => {
      if (done) return;
      done = true;
      rec.endTs = Date.now();
      if (err) rec.error = err;
      else {
        rec.status = 200;
        rec.statusText = 'OK';
        rec.responseHeaders = { 'content-type': 'application/json' };
        rec.responseBody = null;
        if (got) { try { const t = JSON.stringify(data); if (t !== undefined) rec.responseBody = parseText(t, 'json'); } catch (e) { rec.responseBody = { type: 'error', value: String(e) }; } }
      }
      emit(rec);
    };
    const wrap = (fn) => function () { try { finish(true, arguments[0]); } catch (e) { /* ignore */ } return fn.apply(this, arguments); };
    let restore = null;
    if (holder && (typeof holder === 'object' || typeof holder === 'function')) {
      try {
        const desc = Object.getOwnPropertyDescriptor(holder, prop);
        // 原型链上有没有同名属性（继承来的存取器、只读属性）：有就不能在对象自己身上再定义一个把它挡住
        let inherited = false;
        if (!desc) for (let x = Object.getPrototypeOf(holder); x && !inherited; x = Object.getPrototypeOf(x)) inherited = !!Object.getOwnPropertyDescriptor(x, prop);
        const plain = !!desc && !desc.get && !desc.set && desc.writable; // 对象自己的、普通可写的属性
        const cur = holder[prop];
        if (typeof cur === 'function') {
          // 页面自己的存取器、只读属性、继承来的属性不动（只记请求，没有返回）
          if (plain) {
            const wrapped = wrap(cur);
            holder[prop] = wrapped;
            restore = () => {
              try { if (holder[prop] === wrapped) holder[prop] = cur; } catch (e) { /* ignore */ }
            };
          }
        } else if ((!desc && !inherited) || (plain && desc.configurable)) {
          // 回调在脚本插入之后才定义：临时换成存取器，等它被赋值时包上；请求结束后还原成原始函数/普通属性
          let val = cur;
          let rawVal = cur;
          const get = () => val;
          Object.defineProperty(holder, prop, {
            configurable: true,
            enumerable: desc ? desc.enumerable : true,
            get,
            set(v) { rawVal = v; val = typeof v === 'function' && !done ? wrap(v) : v; },
          });
          restore = () => {
            try {
              const now = Object.getOwnPropertyDescriptor(holder, prop);
              if (!now || now.get !== get) return; // 页面已经删掉或自己重新定义了
              // 原来没有这个属性、之后也一直没被赋值：删掉，不给页面留下多余的全局属性
              if (!desc && rawVal === undefined) delete holder[prop];
              else Object.defineProperty(holder, prop, { configurable: true, enumerable: desc ? desc.enumerable : true, writable: true, value: rawVal });
            } catch (e) { /* ignore */ }
          };
        }
      } catch (e) { /* 不能改写的属性：只记请求，没有返回 */ }
    }
    const end = (got, data, err) => { finish(got, data, err); if (restore) { const r = restore; restore = null; r(); } };
    s.addEventListener('error', () => end(false, null, 'script load error'));
    // 脚本执行完回调还没被调用（回调换了名字、被别的代码接走）：只记请求
    s.addEventListener('load', () => setTimeout(() => end(false), 0));
  }
  function watchJsonp(W) {
    try {
      const seen = new WeakSet();
      const obs = new W.MutationObserver((muts) => {
        for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1 && n.tagName === 'SCRIPT' && n.src) noteScript(W, n, seen);
      });
      observers.push([obs, W.document]);
      if (state !== false) obs.observe(W.document, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
  }
  // 不在录制时不观察页面变化（省开销），开始录制再接上；同时清理已销毁的 iframe 文档引用
  function syncObservers() {
    for (let i = observers.length - 1; i >= 0; i--) {
      const [obs, doc] = observers[i];
      const win = doc && doc.defaultView;
      if (!doc || !win || win.closed) {
        try { obs.disconnect(); } catch (e) { /* ignore */ }
        observers.splice(i, 1);
        continue;
      }
      try { obs.disconnect(); if (state !== false) obs.observe(doc, { childList: true, subtree: true }); } catch (e) { observers.splice(i, 1); }
    }
  }

  // 一个窗口里的 fetch / XHR / EventSource / sendBeacon / JSONP。除了页面自己的窗口，页面新建的空白 iframe
  // （about:blank、srcdoc，没有自己的地址）里也有一套独立的 fetch / XHR：有的页面专门从空白 iframe 里取“干净”的来发请求，
  // 所以这些窗口也照样接上，抓到的请求都算在外层页面上
  function patchNet(W) {
    if (W !== window) {
      try {
        if (W.__PAGE_RECORDER_HOOK__) return;
        Object.defineProperty(W, '__PAGE_RECORDER_HOOK__', { value: true });
      } catch (e) { return; }
    }
    const base = () => { try { return W.document.baseURI || location.href; } catch (e) { return location.href; } };
    const abs = (x) => new URL(String(x), base()).href;

    // ---------------- fetch ----------------
    const origFetch = W.fetch;
    if (typeof origFetch === 'function') {
      W.fetch = function (input, init) {
        const req = input && tagOf(input) === 'Request' ? input : null;
        if (!active()) return origFetch.apply(this, arguments);
        reqStart();
        const rec = { id: uid(), via: 'fetch', ts: Date.now(), pageUrl: location.href };
        let reqBodyP = null;
        try {
          rec.url = abs(req ? req.url : input);
          rec.method = String((init && init.method) || (req && req.method) || 'GET').toUpperCase();
          rec.requestHeaders = Object.assign(headersToObj(req && req.headers), headersToObj(init && init.headers));
          rec.credentials = (init && init.credentials) || (req && req.credentials) || 'same-origin';
          if (init && init.body != null) reqBodyP = serializeBody(init.body);
          else if (req && !/^(GET|HEAD)$/.test(rec.method) && !req.bodyUsed) {
            const ct = req.headers.get('content-type') || '';
            const cl = Number(req.headers.get('content-length') || 0);
            if ((ct && !TEXT_CT.test(ct)) || cl > maxBody) {
              reqBodyP = Promise.resolve({ type: 'binary', mime: ct, size: cl || undefined });
            } else {
              try {
                const reqClone = req.clone();
                reqBodyP = readStream(reqClone, ct, 5000, '').catch(() => null);
              } catch (e) { reqBodyP = Promise.resolve(null); }
            }
          }
        } catch (e) { /* ignore */ }
        const p = origFetch.apply(this, arguments);
        p.then(
          (res) => {
            const ct = res.headers.get('content-type') || '';
            const skipBody = res.type === 'opaque' || res.status === 204 || res.status === 304 || (ct && !TEXT_CT.test(ct));
            let clone = null;
            if (!skipBody) { try { clone = res.clone(); } catch (e) { /* body already used */ } }
            (async () => {
              rec.status = res.status;
              rec.statusText = res.statusText;
              rec.responseHeaders = headersToObj(res.headers);
              if (res.type === 'opaque' || res.status === 204 || res.status === 304) rec.responseBody = null;
              else if (ct && !TEXT_CT.test(ct)) {
                rec.responseBody = { type: 'binary', mime: ct, size: +res.headers.get('content-length') || undefined };
              } else if (!clone) rec.responseBody = null;
              else {
                try { rec.responseBody = await readStream(clone, ct); } catch (e) { rec.responseBody = { type: 'error', value: String(e) }; }
              }
              rec.requestBody = await reqBodyP;
              rec.endTs = Date.now();
              emit(rec);
            })();
          },
          async (err) => {
            rec.requestBody = await reqBodyP;
            rec.error = String((err && err.message) || err);
            rec.endTs = Date.now();
            emit(rec);
          }
        );
        return p;
      };
    }

    // ---------------- XMLHttpRequest ----------------
    const XHR = W.XMLHttpRequest.prototype;
    const oOpen = XHR.open;
    const oSend = XHR.send;
    const oSet = XHR.setRequestHeader;
    XHR.open = function (method, url) {
      try {
        this.__pr = { method: String(method || 'GET').toUpperCase(), url: abs(url), headers: {} };
      } catch (e) { this.__pr = null; }
      return oOpen.apply(this, arguments);
    };
    XHR.setRequestHeader = function (k, v) {
      try { if (this.__pr) this.__pr.headers[String(k).toLowerCase()] = String(v); } catch (e) { /* ignore */ }
      return oSet.apply(this, arguments);
    };
    XHR.send = function (body) {
      const info = this.__pr;
      if (info && active()) {
        reqStart();
        const rec = { id: uid(), via: 'xhr', ts: Date.now(), pageUrl: location.href, method: info.method, url: info.url, requestHeaders: info.headers, credentials: this.withCredentials ? 'include' : 'same-origin' };
        const reqBodyP = serializeBody(body);
        const xhr = this;
        xhr.addEventListener('loadend', async () => {
          rec.status = xhr.status;
          rec.statusText = xhr.statusText;
          rec.endTs = Date.now();
          rec.responseHeaders = parseRawHeaders(xhr.getAllResponseHeaders());
          try {
            const rt = xhr.responseType;
            const ct = xhr.getResponseHeader('content-type') || '';
            if (xhr.status === 0) rec.responseBody = null;
            else if (rt === '' || rt === 'text') rec.responseBody = parseText(xhr.responseText, ct);
            else if (rt === 'json') {
              const s = JSON.stringify(xhr.response);
              rec.responseBody = s && s.length > maxBody
                ? { type: 'text', value: s.slice(0, maxBody), truncated: true, size: s.length }
                : { type: 'json', value: xhr.response, size: s ? s.length : 0 };
            } else if (rt === 'document') {
              rec.responseBody = xhr.responseXML ? parseText(new XMLSerializer().serializeToString(xhr.responseXML), ct) : null;
            } else if (rt === 'blob' && TEXT_CT.test(ct) && xhr.response && xhr.response.size <= maxBody) {
              rec.responseBody = parseText(decodeBody(await xhr.response.arrayBuffer(), ct), ct);
            } else if (rt === 'arraybuffer' && TEXT_CT.test(ct) && xhr.response && xhr.response.byteLength <= maxBody) {
              rec.responseBody = parseText(decodeBody(xhr.response, ct), ct); // 老页面读 GBK 接口常这么写，自己再用 TextDecoder 解
            } else {
              const r = xhr.response;
              rec.responseBody = { type: 'binary', mime: ct, size: (r && (r.size || r.byteLength)) || undefined };
            }
          } catch (e) {
            rec.responseBody = { type: 'error', value: String(e) };
          }
          if (xhr.status === 0) rec.error = 'network error / aborted';
          rec.requestBody = await reqBodyP;
          emit(rec);
        }, { once: true });
      }
      return oSend.apply(this, arguments);
    };

    // ---------------- EventSource（服务端推送） ----------------
    // 连接本身是一次 GET；返回是一条条推过来的消息，记下开头的几条
    try {
      const OES = W.EventSource;
      if (typeof OES === 'function') {
        // 用 Proxy 只拦“构造”：静态属性、prototype、instanceof 和继承它的子类（new.target）都照旧
        W.EventSource = new Proxy(OES, {
          construct(target, args, newTarget) {
            const es = Reflect.construct(target, args, newTarget);
            if (active()) { try { tapEventSource(es, abs(args[0]), args[1]); } catch (e) { /* ignore */ } }
            return es;
          },
        });
      }
    } catch (e) { /* ignore */ }

    // ---------------- WebSocket ----------------
    // 长连接不是“一次请求一次返回”，不能重发；记下连到哪、开头收发了什么，方便看懂页面的数据是从哪来的
    try {
      const OWS = W.WebSocket;
      if (typeof OWS === 'function') {
        W.WebSocket = new Proxy(OWS, {
          construct(target, args, newTarget) {
            const ws = Reflect.construct(target, args, newTarget);
            if (active()) { try { tapWebSocket(ws, ws.url || abs(args[0])); } catch (e) { /* ignore */ } }
            return ws;
          },
        });
      }
    } catch (e) { /* ignore */ }

    // ---------------- sendBeacon ----------------
    // 页面关闭、跳转前用它发数据（多数是埋点，也有保存草稿的）；浏览器不给返回，只记请求
    try {
      const NP = W.Navigator && W.Navigator.prototype;
      const oBeacon = NP && NP.sendBeacon;
      if (typeof oBeacon === 'function') {
        NP.sendBeacon = function (url, data) {
          const queued = oBeacon.apply(this, arguments);
          if (active()) {
            try {
              const rec = { id: uid(), via: 'beacon', ts: Date.now(), pageUrl: location.href, method: 'POST', url: abs(url), requestHeaders: {}, credentials: 'include', status: 0, responseBody: null, noResponse: true };
              if (!queued) rec.error = 'sendBeacon 没有排上队';
              serializeBody(data).then((b) => { rec.requestBody = b; rec.endTs = Date.now(); emit(rec); });
            } catch (e) { /* ignore */ }
          }
          return queued;
        };
      }
    } catch (e) { /* ignore */ }

    watchJsonp(W);

    // 页面取 iframe.contentWindow / contentDocument 时，空白 iframe 的窗口也接上
    try {
      const seenForeign = new WeakSet();
      const adopt = (w) => {
        if (!w || w === W || (typeof w !== 'object' && typeof w !== 'function') || seenForeign.has(w)) return;
        try { if (!w.__PAGE_RECORDER_HOOK__ && /^about:/.test(w.location.href)) patchNet(w); } catch (e) { seenForeign.add(w); /* 跨域的 iframe 有它自己的一套钩子 */ }
      };
      const FP = W.HTMLIFrameElement.prototype;
      const dw = Object.getOwnPropertyDescriptor(FP, 'contentWindow');
      if (dw && dw.get) Object.defineProperty(FP, 'contentWindow', { configurable: true, enumerable: dw.enumerable, get() { const w = dw.get.call(this); adopt(w); return w; } });
      const dd = Object.getOwnPropertyDescriptor(FP, 'contentDocument');
      if (dd && dd.get) Object.defineProperty(FP, 'contentDocument', { configurable: true, enumerable: dd.enumerable, get() { const d = dd.get.call(this); try { adopt(d && d.defaultView); } catch (e) { /* ignore */ } return d; } });
    } catch (e) { /* ignore */ }
  }

  function tapWebSocket(ws, url) {
    const rec = { id: uid(), via: 'websocket', ts: Date.now(), pageUrl: location.href, method: 'WS', url, requestHeaders: {}, credentials: 'include' };
    let sent = '';
    let got = '';
    let n = 0;
    let done = false;
    let timer = null;
    const line = (d) => (typeof d === 'string' ? d : `（二进制 ${(d && (d.byteLength || d.size)) || 0} 字节）`) + '\n';
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rec.endTs = Date.now();
      if (err && !n) rec.error = err;
      else { rec.status = 101; rec.statusText = 'Switching Protocols'; rec.responseHeaders = {}; }
      // 只是开头的几条，标成截断：不能当成完整的请求、返回
      rec.requestBody = sent ? { type: 'text', value: sent.slice(0, maxBody), size: sent.length, truncated: true } : null;
      rec.responseBody = got ? { type: 'text', value: got.slice(0, maxBody), size: got.length, truncated: true } : null;
      emit(rec);
    };
    const count = () => { if (++n >= 20 || sent.length + got.length > maxBody) finish(); };
    const oSend = ws.send;
    ws.send = function (d) { try { if (!done) { sent += line(d); count(); } } catch (e) { /* ignore */ } return oSend.apply(this, arguments); };
    ws.addEventListener('message', (e) => { if (!done) { got += line(e.data); count(); } });
    ws.addEventListener('open', () => { timer = setTimeout(() => finish(), 3000); });
    ws.addEventListener('error', () => finish('连接失败'));
    ws.addEventListener('close', () => finish(n ? '' : '连接已关闭'));
  }

  function tapEventSource(es, url, init) {
    const rec = { id: uid(), via: 'eventsource', ts: Date.now(), pageUrl: location.href, method: 'GET', url, requestHeaders: { accept: 'text/event-stream' }, credentials: init && init.withCredentials ? 'include' : 'same-origin' };
    let text = '';
    let n = 0;
    let done = false;
    let timer = null;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rec.endTs = Date.now();
      if (err && !n) rec.error = err;
      else {
        rec.status = 200;
        rec.statusText = 'OK';
        rec.responseHeaders = { 'content-type': 'text/event-stream' };
        // 推送流没有“完整的返回”：只是开头的几条，标成截断（不能当成可重放的完整返回）
        rec.responseBody = { type: 'text', value: text.slice(0, maxBody), size: text.length, truncated: true };
      }
      emit(rec);
    };
    const push = (type, e) => {
      if (done) return;
      text += `${type === 'message' ? '' : `event: ${type}\n`}data: ${typeof e.data === 'string' ? e.data : ''}\n\n`;
      if (++n >= 20 || text.length > maxBody) finish();
    };
    const add = es.addEventListener;
    const types = new Set(['message', 'open', 'error']);
    add.call(es, 'message', (e) => push('message', e));
    add.call(es, 'open', () => { timer = setTimeout(() => finish(), 3000); });
    add.call(es, 'error', () => finish('连接失败或已断开'));
    // 自定义事件名（event: xxx）只有页面监听了才收得到：页面监听哪个就跟着听哪个
    es.addEventListener = function (type) {
      try { if (typeof type === 'string' && !types.has(type)) { types.add(type); add.call(es, type, (e) => push(type, e)); } } catch (e) { /* ignore */ }
      return add.apply(this, arguments);
    };
  }

  patchNet(window);
  // 空白 iframe 里注入的本脚本找到外层页面的这一套接上（见文件开头）
  try { Object.defineProperty(window, '__PR_HOOK_PATCH__', { value: patchNet }); } catch (e) { /* ignore */ }
})();
