// 在线备份数据库：服务开着也能备，备出来的是一个完整、一致的文件（WAL 里还没合进主文件的也在里面）。
// 用法：node server/backup.js [备份文件路径]
// 不给路径就放在数据目录里：backup-年月日-时分秒.db。Docker 里：docker compose exec report node backup.js
'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const src = path.join(dataDir, 'report.db');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const to = path.resolve(process.argv[2] || path.join(dataDir, `backup-${stamp}.db`));

if (!fs.existsSync(src)) {
  console.error(`找不到数据库：${src}（DATA_DIR 设对了吗）`);
  process.exit(1);
}
if (fs.existsSync(to)) {
  console.error(`备份文件已经存在：${to}，换个名字`);
  process.exit(1);
}
process.umask(0o077); // 备份里一样有 Key 全文和买家数据
const db = new DatabaseSync(src);
db.exec('PRAGMA busy_timeout = 10000');
db.prepare('VACUUM INTO ?').run(to);
db.close();
console.log(`已备份到 ${to}（${(fs.statSync(to).size / 1048576).toFixed(1)} MB）`);
