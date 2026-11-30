// Docker 健康检查：请求本机的 /healthz。开了 HTTPS 就走 HTTPS（本机自查，不校验证书）
'use strict';
const tls = !!(process.env.TLS_CERT && process.env.TLS_KEY);
const mod = require(tls ? 'https' : 'http');
// 只监听某块网卡（HOST=192.168.x.x）时连它；没设或监听全部时连本机
const h = process.env.HOST || '';
const host = !h || h === '0.0.0.0' ? '127.0.0.1' : h === '::' ? '::1' : h;
const req = mod.get({ host, port: Number(process.env.PORT) || 17330, path: '/healthz', timeout: 4000, rejectUnauthorized: false }, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', () => process.exit(1));
