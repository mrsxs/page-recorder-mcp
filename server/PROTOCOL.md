# 数据上报协议（v1）

扩展把采集的数据交给本机桥接，桥接按这里的格式发给中心服务端（默认 `http://192.168.0.36:17330`）。
扩展不直接连中心：HubStudio 这类指纹浏览器把局域网地址走环境代理，连不到。

## API Key

管理员在中心后台给每个人发一个 Key，格式 `prk_<kid>_<secret>`：

- `kid`：10 位小写字母数字，公开，用来找是哪个 Key；
- `secret`：32 位 base32（`a-z2-7`）。

Key 全文只在创建时显示一次。服务端要用它解密，所以库里存的是全文（数据库文件要管好权限）。
Key 填在桥接里（`~/.page-recorder/report.json`），一台电脑一个，这台电脑上所有浏览器、指纹浏览器环境的数据都算这个人的。

## 信封

请求和回应都装在信封里，局域网抓包看不到内容；Key 不对、内容被改过、挪到别的接口都解不开。

```
密钥  = HKDF-SHA256(ikm = Key 全文, salt = "page-recorder-report-v1", info = "req" | "res", 32 字节)
明文  = gzip(UTF-8 JSON)
AAD   = 请求：接口路径，比如 "/api/v1/ingest"
        回应：接口路径 + "\n" + 这次请求信封的 iv（base64，原样），比如 "/api/v1/ingest\nq3Zx…=="
信封  = { "v": 1, "kid": "<kid>", "iv": base64(12 字节随机), "data": base64(AES-256-GCM 密文 ‖ 16 字节 tag) }
```

- 请求用 `req` 密钥，回应用 `res` 密钥：拿到的回应不能当请求发回去。回应的信封不带 `kid`。
- 请求的 AES-GCM 把接口路径设成 AAD（`setAAD(Buffer.from(path, 'utf8'))`）：截下来的信封挪到别的接口上解不开。
- 回应的 AAD 再加上这次请求的 iv：回应只对得上这一个请求，局域网里有人把旧回应（旧的「成功」「Key 停用」「这批不收」）换到新请求上，桥接解不开、当成没收到。
- 每次发送都重新封信封（新的随机 iv），重试也一样。

## 接口

都是 `POST`，`content-type: application/json`，请求体是信封。

| 路径 | 请求明文 | 回应明文 |
|---|---|---|
| `/api/v1/ping` | `{ "ts": 毫秒 }` | `{ "ok": true, "person": "张三", "server": "1.0.0" }` |
| `/api/v1/config` | `{ "ts": 毫秒 }` | `{ "ok": true, "platforms": [平台规则] }` |
| `/api/v1/ingest` | `{ "ts": 毫秒, "records": [记录] }` | `{ "ok": true, "accepted": [id], "duplicate": [id], "rejected": [{ "id", "error" }] }` |
| `/api/v1/scripts` | `{ "ts": 毫秒 }` | 能同步的脚本列表，见「脚本同步」 |
| `/api/v1/scripts/get` | `{ "ts": 毫秒, "person": 人员 id, "id": "脚本 id" }` | 一条脚本最新那版的录制包 |
| `/api/v1/scripts/share` | `{ "ts": 毫秒, "id": "脚本 id", "on": true \| false }` | `{ "ok": true, "shared": 布尔, "exists": 布尔, "savedAt": 中心上最新那版的保存时间（没有是 0） }` |

- **`ts` 必填**：发送时的本机时间（毫秒，数字）。和中心时钟相差超过 24 小时回 `422 stale`。
- **防重放**：中心记住每个 Key 用过的请求 iv，同一个 iv 再来回 `409 replay`。至少记 48 小时（`ts` 前后各放宽 24 小时，一个信封最长在这么久里都算「新鲜」）；只存在内存里，中心重启后清空，由 `ts` 的窗口兜底。
- **限制**：请求体（信封 JSON）最大 64 MB；解压后的明文最大 96 MB；一次最多 1000 条记录；单条记录的 JSON 最大 50 MB（超了这一条进 `rejected`）。

`ingest` 按记录 `id` 去重，同一条发几次只存一次（`duplicate` 里回）；`rejected` 的是格式不对的，不用重发。
`accepted` + `duplicate` + `rejected` 覆盖请求里的每一条；缺 `id` 的记录在 `rejected` 里 `id` 是 `null`。

记录 `id` 中心收 `[A-Za-z0-9_.:-]`，最长 128 位；桥接只发 `[A-Za-z0-9_-]`、最长 64 位的（扩展生成的是 uuid）。

## 出错

错误回应分两种，**桥接只信自己能用 Key 解开的错误回应**（停发、搁置都只按这种来）；解不开的一律当成暂时的问题退避重试（30 秒起，翻倍，最长 30 分钟）。这样局域网里的中间人伪造不出「Key 停用了」「这批数据坏了」让桥接停发或丢数据。

**认证后的错误**：AES-GCM 校验通过、确认是这个 Key 发的之后才发现的错。回应体是信封（`res` 密钥，AAD 是路径 + 请求 iv），明文 `{ "ok": false, "error": "<代码>", "message": "<中文说明>" }`，HTTP 状态码见下表。桥接还要核对明文里的 `error` 和状态码对得上（比如 401 必须是 `revoked`），对不上当成解不开。

| 状态码 | error | 什么情况 | 桥接怎么办 |
|---|---|---|---|
| 401 | `revoked` | Key 已在后台停用（校验通过后立刻查，不再解压；写库时再查一次，停用了整批不写） | 停发，等改配置；状态里显示「Key 已停用」 |
| 409 | `replay` | 同一个请求 iv 又来了 | 正常不会出现（每次都重新封）；当一次失败，重新封信封退避重试 |
| 413 | `too_large` | 解压后超过 96 MB | 拆小再发；单条还是太大就挪到发件箱的 `oversize/` 里留着 |
| 422 | `bad_request` | 解得开但 gzip 坏了、JSON 坏了、不是对象、`records` 不是列表、超过 1000 条 | 一批里不止一条就拆小再发，拆到单条还不收的挪到发件箱的 `bad/`（不再自动重发），记日志，其他记录照常发；是发送端的毛病，不是 Key 的 |
| 422 | `stale` | 缺 `ts`，或者和中心时钟差超过 24 小时 | 状态里提示「电脑时间不对」，退避重试（对好时间后自动恢复） |
| 429 | `busy` | 认证后同时处理的太多，或者正在处理的数据量超了预算 | 退避重试 |

**认证前的错误**：还没确认是谁发的，回不加密的 JSON `{ "error": "<代码>", "message": "<中文说明>" }`。

| 状态码 | error | 什么情况 | 桥接怎么办 |
|---|---|---|---|
| 400 | `bad_envelope` | 信封格式不对、kid 不存在、解不开（Key 不对、内容被改过、挪了接口） | 退避重试；状态里提示「中心解不开，Key 或地址可能填错了」 |
| 413 | `too_large` | 请求体超过 64 MB | 拆小再发（伪造的也无害） |
| 429 | `busy` | 收包阶段同时在收的太多 | 退避重试 |
| 404 / 405 | `not_found` / `method_not_allowed` | 地址不对 | 退避重试；提示「地址填的可能不是中心」 |
| 5xx | `server_error` 等 | 中心自己出错 | 退避重试 |

- kid 不存在时，中心拿一个假 Key 照样跑完 HKDF 和解密，状态码、回应体、耗时都和「kid 存在但 secret 不对」一样，没法用来试探哪些 kid 存在。
- 请求体没发完连接就断了、或者 30 秒一点数据都没来：中心直接断开，不回应（桥接按连接失败退避重试）。

## 其他约定

- 保留期按中心收到的时间算，不按记录自带的 `at`：哪台电脑时钟不准，也不会把刚收到的数据误删。
- `at` 要是合理的毫秒时间戳（大于 0、不晚于中心时间一年后）；不合理的当成没填，排序和按日期筛就用收到时间。
- 关键词搜索：data、params 里的字符串和数字，加上脚本名、错误信息。

## 记录

```jsonc
{
  "id": "uuid v4，扩展生成，用来去重",
  "type": "run | script | requests",
  "source": "popup | ai | http | recording",   // run：在哪触发的；script、requests：recording
  "at": 1764480000000,                          // 产生时间（客户端时钟，毫秒）
  "browser": { "label": "店铺B", "instanceId": "…" },
  "machine": "DESKTOP-01",                      // 桥接填电脑名
  "client": { "extension": "1.10.0", "bridge": "1.10.0" },
  "platform": "shein",                          // 平台规则里的 id，认不出是 ""
  "store": "SHEIN 美国站",                       // 这个浏览器里给这个平台填的店铺名，没填是 ""
  "script": { "id": "…", "name": "SHEIN 商品搜索" },
  "url": "https://sellerhub.shein.com/#/goods/list",

  // type = run
  "mode": "ui | api",                           // 页面回放 / 直接请求
  "api": "searchGoods",                         // call_api 调的接口，整段运行时没有
  "params": {},
  "ok": true,
  "error": "失败原因（ok=false 时）",
  "durationMs": 312,

  "data": {},                                   // run：运行结果；script：脱敏的录制包；requests：{ "recordingId", "events": [请求事件] }
  "truncated": false                            // data 太大被截掉了一部分
}
```

- 单条记录的 JSON 按 UTF-8 超过 48 MB 时，扩展把 `data` 换成 `{ "preview": data 的 JSON 文本的前 256K 个字符 }` 并标 `truncated: true`（中心单条上限 50 MB）。
- `type` 外的字段都可以缺；服务端缺什么存空。
- 是谁（人员）不在记录里，服务端按 Key 认。
- `type = script` 的 `at` 是这一版脚本的保存时间（1.11.0 起；之前的扩展填的是上报时间，晚几秒）：脚本同步按它挑最新的那版。

## 脚本同步

中心上的脚本就是上报来的 `script` 记录（脱敏的录制包）。一个人的一条脚本（按 `script.id`）存了很多版时，只给保存时间（记录的 `at`，没有就用收到时间）最新的那版；一样新的取后收到的。

- **自己的**：同一个人（人员）名下各个 Key、各台电脑传的都算。
- **别人的**：作者用 `scripts/share` 把这条「共享到团队」后，其他人才在列表里看得到、`scripts/get` 拿得到；取消共享后就拿不到了（已经收下的留在他们那里）。共享按「人员 + 脚本 id」记，只管自己名下的：别人传了同 id 的脚本不会被带出来。还没传上来的脚本也可以先共享（`exists: false`），传上来就出现。

`/api/v1/scripts` 回应：

```jsonc
{
  "ok": true, "person": "张三", "personId": 1,
  "mine": [{ "personId": 1, "person": "张三", "id": "脚本 id", "name": "SHEIN 商品搜索", "version": "记录 id", "savedAt": 毫秒,
             "platform": "shein", "store": "SHEIN 美国站", "size": 字节, "tooLarge": false, "shared": true,
             "machine": "DESKTOP-01", "browser": { "label": "店铺B", "instanceId": "…" } }],   // machine、browser 只给本人
  "team": [{ "personId": 2, "person": "李四", "id": "…", "name": "…", "version": "…", "savedAt": 毫秒, … }],
  "sharedIds": ["自己共享到团队的脚本 id，含还没传上来的"]
}
```

- `version` 是那一版记录的 `id`：扩展记下收的是哪一版，之后不一样了就提示「有更新」。
- `tooLarge`：那一版太大，上报时只传了预览（`truncated: true`），同步不了。
- 每个列表最多 5000 条。
- 扩展开团队共享时，中心上没有这条、或者中心上的比本地旧（`savedAt` 更早），就马上补传一份。

`/api/v1/scripts/get` 回应 `{ "ok": true, "script": { …列表里那些字段, "data": 录制包 } }`；拿不到（没有这条、没共享、太大、读不出来）时 `script` 是 `null`，`reason` 写原因，不算出错。
参数类型不对（`person` 不是正整数、`id` 不是 1–256 个字的文字、`on` 不是布尔）回 `422 bad_request`。

收进脚本库时，扩展按导入的录制包对待（和局域网接收一样）：中心只认得出是哪个 Key 传的，认不出录的时候在哪台电脑上。

## 平台规则

```json
{ "id": "shein", "name": "SHEIN", "hosts": ["shein.com", "sheincorp.cn"] }
```

网址的主机名等于某个 host，或以 `.host` 结尾，就算这个平台。扩展内置一份，连上中心后用中心下发的（后台可改）。
记录的 `platform` 是空的，中心收下时按自己现在的规则从 `url` 再认一次（只改元数据，原样存的记录不动）；后台改了规则，之前没认出平台的记录也按新规则补上，已经认出的不改。
