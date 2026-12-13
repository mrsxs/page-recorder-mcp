# 数据上报中心（服务端）

Page Recorder 扩展采集的数据（脚本运行结果、录制包、录制的原始请求）由各台电脑上的桥接加密发到这里。中心按 Key 认人，存进一个 SQLite 文件，后台可以按人员、平台、店铺、日期、类型、关键词筛选、查看、导出。

- 各台电脑的扩展、AI 工具怎么接上中心：[SETUP.md](SETUP.md)
- 协议（桥接和中心之间唯一的约定）：[PROTOCOL.md](PROTOCOL.md)
- 零依赖，只用 Node 自带模块，数据库是 `node:sqlite`；需要 Node 24 及以上
- 默认端口 17330，部署在局域网 `192.168.0.36`

## 部署到 192.168.0.36（Docker）

1. 把仓库里的 `server/` 目录放到 192.168.0.36 上（`git clone` 整个仓库，或者只拷 `server/`），进到这个目录：

   ```sh
   cd page-recorder/server
   ```

2. 设管理员密码：

   ```sh
   cp .env.example .env
   vi .env          # ADMIN_PASSWORD=换成一个长一点的密码
   chmod 600 .env
   ```

   密码里有 `$` 的话，整段用单引号包起来：`ADMIN_PASSWORD='ab$cd...'`（不然 compose 会把 `$cd` 当变量）。没设密码服务不启动。

3. 建数据目录。容器里以 `node` 用户（uid 1000）运行，挂进去的目录要归它：

   ```sh
   mkdir -p data
   sudo chown 1000:1000 data
   chmod 700 data
   ```

4. 启动：

   ```sh
   docker compose up -d --build
   docker compose logs -f        # 看到「数据上报中心 1.0.0 已启动」就好了
   ```

5. 打开 `http://192.168.0.36:17330`，用上面的密码登录。服务器有防火墙的话放行 17330 端口（只对局域网放行，**不要映射到公网**）。

升级：拉新代码后在 `server/` 里再 `docker compose up -d --build`，数据在 `data/` 里不受影响。

### 不用 Docker 直接跑

```sh
ADMIN_PASSWORD=你的密码 node server/index.js
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ADMIN_PASSWORD` | 无（必填） | 后台登录密码 |
| `PORT` | `17330` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `server/data`（Docker 里 `/data`） | 数据库放哪 |
| `TLS_CERT`、`TLS_KEY` | 无 | 证书、私钥文件路径，两个都设了就用 HTTPS（见下面「开 HTTPS」） |

Node 24 上会打一行 `SQLite is an experimental feature` 的提醒，不影响使用；不想看到就加 `--disable-warning=ExperimentalWarning`。

### 开 HTTPS（推荐）

默认是 HTTP。上报接口本身有信封加密，不受影响；但**后台登录密码、会话 cookie、新发 Key 时弹出的 Key 全文、在后台查看的买家数据，在局域网里都是明文传的**，同一网段里抓包就能看到。建议开 HTTPS：

1. 在 192.168.0.36 的 `server/` 里生成自签证书（10 年，带上 IP）：

   ```sh
   mkdir -p certs
   openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
     -keyout certs/key.pem -out certs/cert.pem \
     -subj "/CN=192.168.0.36" -addext "subjectAltName=IP:192.168.0.36"
   sudo chown -R 1000:1000 certs && chmod 700 certs && chmod 600 certs/key.pem
   ```

2. 打开 `docker-compose.yml` 里 `TLS_CERT`、`TLS_KEY` 两行和 `./certs:/certs:ro` 那行的注释，`docker compose up -d`。日志里显示 `https://` 就开好了。

3. 各台电脑：
   - 扩展里的中心地址改成 `https://192.168.0.36:17330`。
   - 桥接（Node）默认不信自签证书：把 `cert.pem` 拷到这台电脑上，设系统环境变量 `NODE_EXTRA_CA_CERTS` 指向它（Windows：系统属性 → 环境变量；macOS：`launchctl setenv NODE_EXTRA_CA_CERTS /路径/cert.pem`），然后**完全退出再打开浏览器**，让桥接带着这个变量重新启动。
   - 浏览器打开后台时会提示证书不受信任：把 `cert.pem` 导入系统的受信任根证书，或者第一次手动「继续访问」。

开了 HTTPS 后会话 cookie 自动加 `Secure`。`TLS_CERT`、`TLS_KEY` 只设一个会拒绝启动。

## 给人发 Key

1. 后台「人员与 Key」→ 填姓名 →「新建人员」。
2. 在这个人那一栏点「发 Key」，弹窗里是 Key 全文（`prk_` 开头）。**只显示这一次**，关掉就再也看不到了，当场复制。
3. 在这个人那台电脑上打开扩展弹窗 →「设置 → 数据上报」，中心地址填 `http://192.168.0.36:17330`（开了 HTTPS 填 `https://`），API Key 粘进去，点「保存并测试」，显示出人名就通了。

- 一台电脑一个 Key：那台电脑上所有浏览器、指纹浏览器环境发来的数据都算这个人的。一个人有几台电脑就发几个 Key。
- 电脑换人、丢了、人走了：在后台点那个 Key 的「停用」。停用后它发的请求一律被拒（桥接会停发并提示），不能恢复；需要的话再发新的。
- 「最后使用」「最后来自」能看出每个 Key 最近一次连中心的时间和 IP。
- Key 分**普通**和**管理员**：上报数据两种一样；区别在接 AI 工具（下面的 MCP）时能看到什么。发 Key 时点「发 Key」或「发管理员 Key」，之后在 Key 那一行点「设为管理员」「改成普通」改。老版本发的 Key 都算普通。

## 接 AI 工具（MCP）

每个工具的参数、返回和用法见 [MCP.md](MCP.md)。

中心自带 MCP 接口：`http://192.168.0.36:17330/mcp`（Streamable HTTP，开了 HTTPS 就是 `https://`）。WorkBuddy、Claude 等支持 MCP 的 AI 工具接上后，可以直接让它查记录、做汇总。认证用请求头 `Authorization: Bearer <API Key>`，Key 就是上面发给各人的那个。后台「设置 → AI 工具（MCP）」里有现成的配置可以复制：

```json
{ "mcpServers": { "page-recorder-center": { "type": "http", "url": "http://192.168.0.36:17330/mcp", "headers": { "Authorization": "Bearer <API Key>" } } } }
```

- **普通 Key** 只看得到自己名下的数据：`whoami`、`list_records`（按人员以外的条件筛）、`get_record`（完整内容，长的分段读）、`export_records`（CSV 表格或完整 JSON）、`get_filter_options`、`get_stats` 都只算自己的；看别人的记录和「没有这条」回得一样。
- **管理员 Key** 看全部人员的数据（`person` 参数按人筛），另外有 `list_persons`、`create_person`、`issue_key`、`revoke_key`、`set_key_role`、`get_settings`、`set_retention`、`add_platform`、`update_platform`、`delete_platform`、`set_platforms`，和后台网页的功能一一对应，写操作记在日志里（`MCP 人名（kid）：…`）。
- 日期参数写 `2026-11-30` 就按北京时间算整天（`tz` 可改），也可以给带时区的完整时间或毫秒时间戳。
- 每次请求都重新查 Key（批量请求里每一项都查，结果发出前再查一次）：停用、改权限立刻生效。Key 错 5 次锁这个 IP，规则和后台登录一样（两边分开算）。带 `Origin` 头的（网页里发的）请求必须和中心同一个地址。
- 同时最多执行 4 个 MCP 请求，再多回 `429 busy`；`get_record` 一次最多给 100 万字（长的用 `offset` 分段读），`export_records` 一次最多 800 万字，单条太大的只给说明（`tooLarge`）。
- Key 放在请求头里是明文：没开 HTTPS 时同一局域网的人抓得到，拿到 Key 的人能看这个 Key 能看的数据、也能用它上报。管理员 Key 只发给该看全部数据的人。

## 备份

所有数据都在一个文件里：**`server/data/report.db`**（Docker 里是 `/data/report.db`）。旁边的 `report.db-wal`、`report.db-shm` 是它没合并完的日志，运行时会一直在。

- **在线备份（推荐，不用停服务）**：

  ```sh
  docker compose exec report node backup.js
  # 不用 Docker：DATA_DIR=server/data node server/backup.js
  ```

  会在 `data/` 里生成 `backup-年月日-时分秒.db`，是一个完整、一致的副本，把它拷到别的机器保存。也可以指定路径：`node backup.js /data/xxx.db`。

- **停机备份**：`docker compose stop`，把整个 `data/` 目录拷走，再 `docker compose start`。服务运行时只拷 `report.db` 一个文件可能缺最近的数据。

- **恢复**：`docker compose stop`，删掉 `data/` 里的 `report.db-wal`、`report.db-shm`，把备份文件改名成 `report.db` 放进去（属主还是 uid 1000、权限 600），再 `docker compose start`。

## 安全：这个库要管好

数据库里有两样敏感的东西：

1. **每个 Key 的全文**。中心要用它解密，所以存的是原文，不是哈希。拿到库文件的人能冒充任何一个人上报。
2. **未脱敏的业务数据**。扩展是原样上报的，里面可能有买家姓名、电话、地址、订单号等。

所以：

- 服务自己建的文件都是 `600`（只有运行用户能读写），`data/` 目录建议 `700`、属主 uid 1000；`.env` 也设成 `600`。
- 192.168.0.36 上能登录、能 `docker` 的人都能读到这个库，控制好服务器账号。
- 备份文件和库一样敏感：放在有权限控制的地方，不要发群、不要放网盘公开链接。
- 只在局域网里开放 17330，不要做端口映射到公网。
- 默认 HTTP 时，后台密码、会话、新发的 Key 全文、后台看到的买家数据、MCP 请求头里的 Key 和查到的数据在局域网里是明文的（上报接口有信封加密，不受影响）。建议按上面「开 HTTPS」配好。
- 服务启动时会把数据目录改成 `700`、库文件（含 `-wal`、`-shm`）改成 `600`。
- 后台连错 5 次密码会锁这个 IP 1 分钟，再错翻倍，最长 30 分钟；同一个 IP 同时只处理一个登录请求。会话 12 小时过期，服务重启后要重新登录。

## 功能说明

- **记录**：按人员、平台、店铺、类型、来源、脚本、成功/失败、日期范围、关键词筛选。下拉选项来自库里已有的值；「（未识别）」「（没填店铺）」筛的是没填的。点一行看详情：元数据 + 完整 JSON（可复制、下载）。按当前筛选导出 JSON（完整记录，每条另加 `person`、`receivedAt`）或 CSV（只有元数据列，Excel 直接打开不乱码）。
- **关键词**：在 data、params、脚本名、错误里的文字中找，不分大小写；空格分开的几个词要同时出现。3 个字以上的词走全文索引（FTS5 trigram），很快；不到 3 个字的只能逐条比对，数据多时会慢。每条记录最多前 1 MB 文字进索引。
- **时间**：列表里的时间是记录产生的时间（各人电脑的时钟）；没带时间、或者时间不合理（早于 1970、晚于一年以后）的用中心收到的时间。另存了中心收到的时间。
- **统计**：最近 30 天每天的记录数，按人员、平台、店铺的数量，总记录数和数据库占用空间。
- **保留期**：按类型（运行结果 run / 录制包 script / 请求记录 requests）设天数，0 = 不删（默认都不删）。每小时清理一次，按**中心收到的时间**算。录制包里每人每条脚本最新的那一版不删（不然只存过一版的脚本过期后同事就拿不到了），旧版照常删。分批删，每批之后让出处理时间，清理期间接收、后台照常；一轮删不完的下一轮接着删。
- **脚本同步**：上报来的脚本（`script` 记录）按人员 + 脚本 id 取最新的那版，各人在扩展里能收自己各台电脑传的，和同事「共享到团队」的。共享记在 `script_shares` 表里，作者在扩展里开关。接口见 [PROTOCOL.md](PROTOCOL.md#脚本同步)，用法见 [SETUP.md](SETUP.md#四经中心同步脚本可选)。
- **平台规则**：首次启动写入默认的 13 个平台（SHEIN、Temu、1688、淘宝/天猫、拼多多、速卖通、亚马逊、TikTok、Shopee、Lazada、Ozon、沃尔玛、eBay），后台「设置 → 平台规则」填平台名称和域名就能加（可以直接粘网址，子域名也算；不同平台的域名不能重叠、名字不能重复），桥接取配置时拿到的是这里的。扩展没认出平台的记录，中心收下时按这份从网址再认；加了新平台，之前没认出的记录也会补上。

## 限制

- 一次上报：请求体（信封）最大 64 MB，解压后最大 96 MB，最多 1000 条；单条记录最大 50 MB。超了的处理见 [PROTOCOL.md](PROTOCOL.md) 的「出错」。
- 同时最多收 8 个请求体、处理 4 个请求，正在处理的数据解压后合计最多 256 MB；再多回 429，桥接退避重试。收请求体时 30 秒没有数据就断开。
- 请求里的 `ts` 和中心时间差超过 24 小时会被拒（`422 stale`）：服务器和各台电脑的时间都要大致准（开着自动对时就行）。
- 停机（`docker compose stop`）时等进行中的请求处理完，最多 10 秒。

## 存储结构

一个 SQLite 文件（WAL 模式）：

| 表 | 存什么 |
|---|---|
| `persons` | 人员 |
| `api_keys` | Key：kid、全文、所属人员、创建 / 停用 / 最后使用时间、最后来自的 IP |
| `records` | 每条记录的元数据（类型、来源、客户端时间、收到时间、人员、电脑、浏览器、平台、店铺、脚本、网址、模式、接口、成功、错误、耗时、截断、大小），常用筛选字段都有索引 |
| `bodies` | 完整记录 JSON，gzip 后的 BLOB；列表不读它，只有看详情和导出时读 |
| `record_fts` | 全文索引（FTS5 trigram） |
| `script_shares` | 脚本同步：哪些人把自己的哪条脚本共享到了团队 |
| `meta` | 设置：保留期、平台规则 |

## 测试

```sh
node --test "server/test/*.test.mjs"
# 或者在 server/ 里：npm test
```

测试用临时数据目录和 20000–30000 之间的随机端口，跑完自动清理。
