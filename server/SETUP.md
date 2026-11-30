# 数据上报接入指南

中心已经部署在 `http://192.168.0.36:17330`（部署、升级、HTTPS 见 [README.md](README.md)）。接进来按这几步：

1. 管理员在中心后台给每个人建人员、发 Key；
2. 每台电脑在扩展里填中心地址和 Key，每个浏览器打开上报开关、填店铺；
3. （可选）在 WorkBuddy、Claude Code 这些 AI 工具里接上中心，直接让 AI 查数据、做汇总；
4. （可选）经中心同步脚本：自己的几台电脑之间、同事之间传脚本。

```
浏览器扩展 ──▶ 本机桥接（加密、断线补发）──▶ 中心 192.168.0.36:17330 ◀── 后台网页 / AI 工具（MCP）
```

## 一、管理员：建人员、发 Key

1. 用普通浏览器打开 `http://192.168.0.36:17330`，输入管理员密码登录。
2. 「人员与 Key」→ 填姓名 →「新建人员」。
3. 在这个人那一栏点「发 Key」（要让这个人用 AI 查所有人的数据就点「发管理员 Key」）。弹窗里是 Key 全文（`prk_` 开头），**只显示这一次**，当场复制，私下发给本人。

- **一台电脑一个 Key**：那台电脑上所有浏览器、指纹浏览器环境上报的数据都算这个人的。一个人有几台电脑就发几个 Key。
- **普通 Key 和管理员 Key** 上报数据时一样，区别只在接 AI 工具时：普通 Key 只看得到自己名下的数据，管理员 Key 看所有人的，还能管人员、Key 和设置。发了以后在 Key 那一行点「设为管理员」「改成普通」随时改。
- 电脑换人、丢了、人走了：点那个 Key 的「停用」，马上生效、不能恢复，需要的话再发新的。

## 二、每台电脑：在扩展里接上中心

### 1. 装好扩展、让桥接跑着

数据不是扩展直接发的，是经这台电脑上的桥接加密后发出去：指纹浏览器把局域网地址走环境代理，扩展自己连不到中心。

- **扩展**：普通 Chrome 用 `npx -y page-recorder-mcp@latest extension` 生成文件夹再「加载已解压的扩展程序」；HubStudio、紫鸟用 `npx -y page-recorder-mcp@latest pack` 打的 `.crx` 上传，HubStudio 环境还要在「端口扫描保护」里放行 `17321`。完整步骤见[仓库 README 的「安装」](../README.md#安装)。
- **桥接**：AI 工具里配了 `page-recorder`（`npx -y page-recorder-mcp@latest --stdio`）的话，打开 AI 工具就会起；没用 AI 工具就在终端运行 `npx -y page-recorder-mcp@latest`，窗口开着就行。扩展连上后，弹窗右上角显示「桥接 ●」。

桥接没开时也不丢数据：先存在浏览器里（最多 200 MB），桥接起来后补交；中心连不上时存在桥接的发件箱里（最多 1 GB），连上后按顺序补发。

### 2. 填中心地址和 Key（每台电脑一次）

扩展弹窗 →「设置」→「数据上报」：

| 项 | 填什么 |
|---|---|
| 中心地址 | `http://192.168.0.36:17330`（中心开了 HTTPS 就是 `https://`） |
| API Key | 管理员发的 `prk_` 开头那串，完整粘进去 |

点「保存并测试」，提示「已保存，连上中心了：<你的名字>」就对了。这两项存在桥接那边（`~/.page-recorder/report.json`），这台电脑上别的浏览器、指纹浏览器环境不用再填。按钮是灰的，说明桥接没连上，先做上一步。

### 3. 打开上报开关（每个浏览器一次）

同一处的「上报采集的数据」开关是**每个浏览器单独的**：每个 Chrome 资料、每个 HubStudio 环境、每个紫鸟店铺都要各开一次。不开就什么都不发，状态栏最后会写「上报开关没开」。

打开后上报这几样：

- 脚本运行结果：弹窗里点「直接请求」「回放」、AI 通过 MCP 调用、HTTP 接口调用，成功、失败都发；
- 脚本本身：存进脚本库后发一份脱敏的录制包；
- 录制时抓到的原始请求：停止录制时发。

某条脚本不想上报：脚本库里点它卡片上的「⋯」→「这条不上报」。

### 4. 填店铺（每个浏览器、每个平台一次）

中心按「平台 + 店铺」整理数据。平台按脚本的网址自动认（SHEIN、Temu、1688、亚马逊等，以中心的「平台规则」为准）；店铺名要自己填：「数据上报」下面的「店铺」表列出了脚本库里用到的平台，在后面填上这个浏览器登录的店铺名，回车或点别处就保存。用到的平台还没填时，脚本库顶上会提醒。表里没有的平台点「添加平台」加。

平台认不出来（比如公司自己的 ERP）：找管理员在中心后台「设置 → 平台规则」填名称和域名加上。中心收到的记录马上按新规则认，之前没认出的也会补上；扩展的店铺表要等桥接重新取规则（最多 6 小时），想马上用就点「测试连接」。

### 5. 确认数据到了

随便运行一次脚本，「数据上报」的状态栏会显示「已连上中心 · 你的名字 · 这次已发 … 条」。管理员在后台「记录」里按人员筛，能看到这条。

### 状态栏提示怎么办

| 提示 | 原因和处理 |
|---|---|
| 桥接没有连接：上报的数据先存在这个浏览器里 | 桥接没开：打开 AI 工具，或者运行 `npx -y page-recorder-mcp@latest`。指纹浏览器环境里一直这样，检查 HubStudio 的「端口扫描保护」放行了 `17321` |
| 还没填 API Key | 按第 2 步填 Key |
| 发不到中心：中心拒绝连接（地址、端口不对，或者中心没启动） | 核对中心地址；还不行找管理员看 NAS 上的中心是不是在运行 |
| 发不到中心：连不上中心（不在同一个网络？） | 这台电脑要和 192.168.0.36 在同一个局域网 |
| API Key 已被中心停用，请找管理员要新的 | Key 被停用了，拿新 Key 重新填 |
| 中心不认这个 API Key / 中心解不开上报的内容 | Key 少复制了或者填错了中心地址：从后台复制完整的 Key 重新填 |
| …条放在旁边没发 | 换 Key 之前旧 Key 名下的、中心嫌太大的记录，原因写在桥接日志里（`~/.page-recorder/`） |
| 已连上中心 … 上报开关没开 | 这个浏览器的开关没开，按第 3 步打开 |

Key 被停用、填错时桥接停发，数据留在发件箱里，改好配置后接着发。中心按 Key 认人，所以换成另一个 Key 后，旧 Key 名下还没发出去的不会算到新 Key 上，先放在旁边（就是上面的「放在旁边没发」），换回旧 Key 才发。还没填过 Key 时攒下的，算第一个填上的 Key 的。

## 三、在 AI 工具里查中心的数据（可选）

接上以后可以直接跟 AI 说「看看我这周 SHEIN 各店铺跑了多少次、失败的原因」。用的是同一个 Key：普通 Key 只看得到自己名下的数据，管理员 Key 看所有人的。每个工具的说明见 [MCP.md](MCP.md)。

- 地址：`http://192.168.0.36:17330/mcp`
- 请求头：`Authorization: Bearer <你的 API Key>`
- 中心后台「设置 → AI 工具（MCP）」里有现成的配置可以复制。

### WorkBuddy

编辑 `~/.workbuddy/mcp.json`（Windows 是 `C:\Users\<用户名>\.workbuddy\mcp.json`），在 `mcpServers` 里加 `page-recorder-center` 一条，已有的不要删。下面是两条都配上的样子：`page-recorder` 是本机录制、运行脚本用的（打开 WorkBuddy 时顺带启动桥接），`page-recorder-center` 是查中心数据用的：

```json
{
  "mcpServers": {
    "page-recorder": {
      "command": "npx",
      "args": ["-y", "page-recorder-mcp@latest", "--stdio"]
    },
    "page-recorder-center": {
      "type": "http",
      "url": "http://192.168.0.36:17330/mcp",
      "headers": { "Authorization": "Bearer prk_你的Key" }
    }
  }
}
```

Windows 上 `npx` 启动不了的话，`page-recorder` 那条改成 `"command": "cmd"`、`"args": ["/c", "npx", "-y", "page-recorder-mcp@latest", "--stdio"]`。改完重启 WorkBuddy。

### Claude Code

```bash
claude mcp add --transport http page-recorder-center http://192.168.0.36:17330/mcp --header "Authorization: Bearer prk_你的Key"
```

### 其他支持 MCP 的工具

照上面 JSON 里 `page-recorder-center` 那条填：类型选 Streamable HTTP（有的写成 `http` 或 `streamable-http`），填地址，加请求头。

### 装技能（推荐）

技能教 AI 怎么用这些工具查得准：先对上平台、店铺的原样写法，大记录分段读，导出被截断了分段再导，停用 Key 这类操作先问你。

Mac（WorkBuddy 把路径里的 `~/.claude` 换成 `~/.workbuddy`）：

```bash
mkdir -p ~/.claude/skills/page-recorder-center && curl -fsSL https://unpkg.com/page-recorder-mcp@latest/skills/page-recorder-center/SKILL.md -o ~/.claude/skills/page-recorder-center/SKILL.md
```

Windows PowerShell（Claude Code 把路径里的 `.workbuddy` 换成 `.claude`）：

```powershell
New-Item -ItemType Directory -Force "$HOME\.workbuddy\skills\page-recorder-center" | Out-Null; Invoke-WebRequest https://unpkg.com/page-recorder-mcp@latest/skills/page-recorder-center/SKILL.md -OutFile "$HOME\.workbuddy\skills\page-recorder-center\SKILL.md"
```

技能不会自动更新，有新版时重新跑一遍。

### 验证

新开一个对话，跟 AI 说「调一下 page-recorder-center 的 whoami」，它回出你的名字和权限（普通 / 管理员）就接通了。

## 四、经中心同步脚本（可选）

填好中心地址和 Key、打开上报开关后，存进脚本库的脚本会随上报传到中心（设成「这条不上报」的除外）。在扩展弹窗的「脚本库 → 中心」里能看到两组：

- **我的**：你各台电脑、各个浏览器传上去的脚本。在另一台电脑上点「接收」就复制一份过来；那边又改了，这里标「有更新」。
- **团队共享**：同事在脚本卡片的「⋯」里点了「共享到团队」的。点「接收」复制一份；作者之后改了，这里标「有更新」，点了才覆盖。

几点说明：

- 收进来的按导入的录制包对待（和局域网接收一样），部分要页面现算签名的接口要用页面回放。
- 收进来后各管各的：这里改了不影响中心上的，也不会自动传回去覆盖作者的；这里改过、中心又有新版时，覆盖前会先问。
- 上报开关打开之前存的脚本不在中心上：在「中心」里点「把这里的 N 条传上去」补传。
- 「共享到团队」要上报开着；中心上还没有这条时，会马上传一份上去。取消共享后，同事已经收下的留在他们那里。
- 中心要 1.2.0 以上，扩展和桥接要 1.11.0 以上（桥接跟着 AI 工具自动更新；指纹浏览器里的扩展要重新 `pack` 上传）。

## 注意

- **数据原样上报**，可能带买家姓名、电话、地址。传输是加密的，但后台、AI 工具里看得到原文，Key 和导出的文件都要管好。
- **中心没开 HTTPS 时**，AI 工具请求头里的 Key、查到的数据在局域网里是明文传的。管理员 Key 只发给该看全部数据的人。开 HTTPS 的步骤见 [README.md](README.md#开-https推荐)。
- **指纹浏览器里打不开后台**是正常的（局域网地址走了环境代理），后台用普通浏览器打开；上报经桥接走，不受影响。
- 服务器和各台电脑的时间要大致准（开着自动对时就行），差超过 24 小时的上报会被中心拒收。
