// 认证失败限速（按来源地址）：连错 5 次锁 1 分钟，之后每错一次锁的时间翻倍，最长 30 分钟；一小时没再错就清零。
// 后台登录、MCP 各用一份，互不影响
'use strict';

const MIN = 60 * 1000;

function createLimiter({ now, max = 5000 }) {
  const fails = new Map(); // ip → { n, last, until }；按最近一次失败排（Map 的顺序）
  function blockedFor(ip) {
    const f = fails.get(ip);
    return f && f.until > now() ? f.until - now() : 0;
  }
  function failed(ip) {
    const old = fails.get(ip);
    const f = old && now() - old.last < 60 * MIN ? old : { n: 0 };
    f.n++;
    f.last = now();
    f.until = f.n >= 5 ? now() + Math.min(30 * MIN, MIN * 2 ** (f.n - 5)) : 0;
    fails.delete(ip); // 先删再加：Map 里的顺序就是最近失败的顺序，淘汰时丢的是最久没动静的
    fails.set(ip, f);
    if (fails.size > max) {
      for (const [k, v] of fails) if (now() - v.last >= 60 * MIN && v.until <= now()) fails.delete(k);
      while (fails.size > max) fails.delete(fails.keys().next().value);
    }
  }
  return { blockedFor, failed, clear: (ip) => fails.delete(ip) };
}

module.exports = { createLimiter, MIN };
