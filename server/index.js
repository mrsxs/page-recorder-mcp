// 数据上报中心的入口：node server/index.js
// 环境变量：ADMIN_PASSWORD（必填，后台登录密码）、PORT（默认 17330）、HOST（默认 0.0.0.0）、DATA_DIR（默认 server/data，Docker 里是 /data）、
// TLS_CERT + TLS_KEY（证书和私钥文件路径，两个都设了就用 HTTPS）。
'use strict';
const fs = require('fs');
const path = require('path');
const { createApp } = require('./lib/app');

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const password = process.env.ADMIN_PASSWORD || '';
if (!password.trim()) {
  fail([
    '没有设置管理员密码，不启动。',
    '后台能看到所有人上报的数据、能发 Key，必须有密码。请设置环境变量 ADMIN_PASSWORD 再启动：',
    '  本机直接跑：ADMIN_PASSWORD=换成你的密码 node server/index.js',
    '  Docker：在 server/.env 里写一行 ADMIN_PASSWORD=换成你的密码，再 docker compose up -d',
  ].join('\n'));
}
if (password.length < 8) log('提醒：管理员密码不到 8 位，容易被猜到，建议换长一点的');

const port = process.env.PORT ? Number(process.env.PORT) : 17330;
if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`PORT 不对：${process.env.PORT}（要是 1–65535 的整数）`);
const host = process.env.HOST || '0.0.0.0';
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));

// 库里有 Key 全文和买家数据：新建的文件（数据库、WAL）只让自己读写
process.umask(0o077);
try {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
} catch (e) {
  fail(`数据目录 ${dataDir} 读写不了：${e.message}\nDocker 里服务以 node 用户（uid 1000）运行，宿主机上挂进来的目录要先 sudo chown 1000:1000（见 server/README.md）`);
}

// HTTPS：证书和私钥要一起给；只给一个多半是配错了，不启动，免得以为开了 HTTPS 其实没有
let tls = null;
const certFile = process.env.TLS_CERT || '';
const keyFile = process.env.TLS_KEY || '';
if (certFile || keyFile) {
  if (!certFile || !keyFile) fail('TLS_CERT 和 TLS_KEY 要一起设（证书文件和私钥文件的路径），只设了一个');
  try {
    tls = { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  } catch (e) {
    fail(`读不了证书或私钥：${e.message}\nDocker 里服务以 node 用户（uid 1000）运行，私钥文件要让它读得到（见 server/README.md）`);
  }
}

let app;
try {
  app = createApp({ dataDir, adminPassword: password, log, tls });
} catch (e) {
  fail(`启动失败（数据库 ${path.join(dataDir, 'report.db')}）：${e.message}`);
}

app.listen(port, host).then(() => {
  log(`数据上报中心 ${app.version} 已启动：${tls ? 'https' : 'http'}://${host}:${port}　数据目录：${dataDir}`);
  if (!tls) log('提醒：没有配 HTTPS，后台登录密码、新发的 Key、后台看到的数据在局域网里是明文传的（上报接口本身是加密的）');
  app.startCleanup();
}, (e) => fail(`监听 ${host}:${port} 失败：${e.code === 'EADDRINUSE' ? '端口被占用了' : e.message}`));

// docker stop 发 SIGTERM：不再接新请求，等进行中的处理完（最多 10 秒），把数据库收好再退（WAL 合回主文件）。
// compose 里 stop_grace_period 给了 15 秒，够用
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    log('正在停止…');
    setTimeout(() => process.exit(0), 14000).unref();
    app.close({ timeout: 10000 }).catch((e) => log(`停止时出错：${e.message}`)).finally(() => process.exit(0));
  });
}
