// 收发 HTTP 的几个小工具：带安全头回 JSON、按上限收请求体、取对方地址。
'use strict';

// 每个回应都带：不让浏览器猜类型、不带 Referer 出去、不许别的网页把后台嵌进 iframe
const BASE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
};

class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
// 对方中途断开、太久不发数据：不用回什么（也回不出去），直接断开连接
class Aborted extends Error {}

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent || res.destroyed) { if (!res.writableEnded) res.end(); return; }
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}
const sendError = (res, status, code, message, headers) => sendJson(res, status, { error: code, message }, headers);

// 回完就关连接：请求体太大、收包阶段太忙时用。不在后台陪着把剩下的几十 MB 读完，
// 但也不立刻断：对方还在发的时候马上断开，它常常收不到这个回应（TCP 被重置），留一秒让它读到
function sendAndClose(req, res, status, code, message) {
  req.resume();
  res.once('finish', () => setTimeout(() => req.destroy(), 1000).unref());
  sendError(res, status, code, message, { connection: 'close' });
}

// 收请求体：超过 limit 是 413；idleMs 内一点数据都没来、或者对方中途断开，算 Aborted（调用方直接断开，不回应）
function readBody(req, limit, idleMs = 30000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    // 先挂上 error：后面无论哪一步出错都不会变成没人接的异常
    req.on('error', () => finish(reject, new Aborted('连接出错')));
    req.on('close', () => finish(reject, new Aborted('请求没发完连接就断了')));
    if (Number(req.headers['content-length']) > limit) {
      return finish(reject, new HttpError(413, 'too_large', `请求体超过 ${Math.round(limit / 1048576)} MB，请拆小再发`));
    }
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(reject, new Aborted(`${Math.round(idleMs / 1000)} 秒没收到数据`)), idleMs);
      timer.unref();
    };
    idle();
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        return finish(reject, new HttpError(413, 'too_large', `请求体超过 ${Math.round(limit / 1048576)} MB，请拆小再发`));
      }
      chunks.push(c);
      idle();
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks, size)));
  });
}

const clientIp = (req) => String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');

module.exports = { BASE_HEADERS, HttpError, Aborted, sendJson, sendError, sendAndClose, readBody, clientIp };
