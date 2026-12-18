# 版本分享目录 + 自动更新提醒 设计

日期：2026-09-10

## 背景与目标

P2P 无中心聊天室采用"分享 zip 包 → 接收方 npm install + start.sh"的方式分发新版本。现状没有统一的分享目录，也没有任何版本号/更新检测概念，新版本生成了别人无从得知。

目标：
1. 在项目根目录新增 **`share/` 版本分享目录**，作为分享源：存放 `version.json`（版本清单）、历史版本分享包、生成分享文件的脚本、以及项目的 `docs/` 快照。
2. 每次发布新版本时，由生成脚本把可分享版本提交进 `share/`，版本号（build）自增。
3. 任意进入聊天室的节点自动对比本地与全网最新版本；若对方更新，窗口**右上角**提示"有新版本"，点击后询问是否下载新版本。
4. 任何人一生成新分享版本，全网其余节点都会收到更新提醒。

## 关键决策（已与用户确认）

1. **主体 = 节点层（node）统一管理**：node 进程持有/读取本地版本号、负责广播与对比、判定新旧；浏览器只负责展示右上角角标与下载提示。（浏览器无法访问分享目录文件，也非 P2P 邻接实体）
2. **分享目录 = 根目录 `share/` + 单一事实源 `share/version.json`**。
3. **下载载体 = 节点 HTTP 静态服务暴露 `share/`**：浏览器点击下载时，指向播报方节点 `http://<host>:<port>/share/<zip>`（播报方即"分享该版本、能提供下载"的节点）。
4. **版本号 = 自增整数 `build`**（如 1,2,3…），天然可比大小 `>` 判定更新。
5. **广播时机 = 启动 + 周期性 + 手动触发**：node 启动广播本地版本；每 N 分钟周期重读并广播；生成脚本/手动入口可触发一次即时广播。

## 现有架构关键事实

- 每节点 = WS 服务器 + HTTP 静态服务（serve `public/`）+ 邻居 WS 客户端，按 `config/nodes.json` 互联。
- node.js `createHttpServer` serve `public/`（root=resolve(publicDir), `/`→index.html）。
- 控制类广播（ident/channel-announce/presence/recall/feed-*）在 relay.js `incoming()` 分发表按 `kind` 走**无条件泛洪**；`kind` 非 undefined 天然落入该分支（防环+TTL 复用）。
- `message.js` 有一系列 `isValidXxxBroadcast(m)` 校验导出；relay 泛洪不挑频道。
- 浏览器通过 `ws://location.host` 连本机 node，`onmessage` 按 type 分发。
- 现有 `make-share-zip.command`（bash）打包 public/src/精简配置/start.sh/README 到根目录 `lan-p2p-chat-share-<ts>.zip`（node_modules 不在包内）。
- 尚无任何版本概念（grep 无匹配）。

## 方案

### 1. 分享目录结构（`share/`）

```
share/
  version.json                          # 单一事实源：本地最新版本
  lan-p2p-chat-share-v<N>-<YYYYMMDDHHMMSS>.zip   # 本次发布版本分享包
  docs/                                 # 项目 docs 目录快照副本
  scripts/                              # 生成分享文件的脚本（自包含，随包分发）
  README.md                             # 版本说明
```

**`share/version.json`**：

```json
{
  "build": 3,
  "publishedAt": "2026-09-10T14:00:00.000Z",
  "releaseNotes": "新增消息撤回",
  "zip": "lan-p2p-chat-share-v3-20260910140000.zip"
}
```

- `build`：自增整数，节点读取作为本机版本号；收到对方 `version-update` 用 `m.build > 本机build` 判定更新。
- `zip`：指向本版分享包文件名，供构造下载 URL。
- 首次初始化：若 `share/` 或 `version.json` 不存在，生成脚本/nod 相遇时自动以 `build:1` 初始化（幂等）。

### 2. 生成分享脚本（改造并自包含）

改造现有 `make-share-zip.command`（或由其调用的新脚本 `make-share.command`）逻辑：

1. 读 `share/version.json` 的 `build`，`NEW_BUILD = build + 1`（不存在则 `1`）。
2. 打包 public/src/精简引导 config/nodes.json/start.sh/README.md/**docs/**（快照）/share 自身所需生成脚本，输出到 `share/lan-p2p-chat-share-v<N>-<ts>.zip`。
3. 更新 `share/version.json`：`build=NEW_BUILD`、`publishedAt`、`releaseNotes`（可加一个临时占位/读参数）、`zip=新包文件名`。
4. 把生成脚本本身写入 `share/scripts/`（自包含；满足"生成分享文件的脚本也加入分享文件内"）。

发布后节点重读 version.json，若想立即通知全网可触发一次 `version-update` 广播。

### 3. 协议：`broadcast.kind="version-update"`

新增控制类广播，沿 relay **无条件泛洪**（与 ident/recall 同构），防环+TTL 复用既有机制。

**帧结构**：

```js
{ type:"broadcast", kind:"version-update", id:makeId(self.id), src:self.id,
  build:3,
  zip:"lan-p2p-chat-share-v3-20260910140000.zip",
  host:"192.168.1.20", port:8000,
  ts:<该帧创建时间>, ttl:6, path:[] }
```

- `build`：播报节点的本地版本（自增整）。
- `zip`：本版分享包文件名。
- `host`/`port`：播报节点自身 HTTP 服务地址（供接收端构造下载 URL）。
- `message.js` 新增导出 `isValidVersionUpdateBroadcast(m)`：type/kind 正确；id/src 非空串；`Number.isInteger(build) && build>0`；zip 非空串；host 非空串、port 正整数；`Number.isInteger(ts)`；path 数组非空。

### 4. node 层（广播、对比、下发）

**广播（启动/周期/手动/浏览器接入）**：
- 启动时读 `share/version.json` 取 `build`；若文件缺失则初始化 `build:1` 并写回（幂等）。
- 把当前 build（+zip/host/port）构造成 `version-update` 广播，`relay.incoming(broadcast)` 发往邻居。
- 定时器每 N 分钟重读 version.json 并重新广播（兜底晚加入/晚发布）。
- **浏览器进入聊天室时也触发一次广播**：新浏览器连接后 node 重新广播自身版本，保证"任何进聊天室的人立即触发一次版本对比"（即使错过上次泛洪也能尽快收敛）。

**接收与对比（node 收到任一邻居广播）**：
- 校验通过后，若 `m.build > 本机 build`：
  - 记录 `latest={ build, zip, host, port }`；
  - 向**本机所有浏览器**推送 `{ type:"version", build, zip, url:"http://<host>:<port>/share/<zip>" }`（host/port 用播报方，构造下载URL）。
- 若 `m.build <= 本机 build`：忽略。
- 顶点分发：kind 泛洪走 relay，`onVersionUpdate` 回调在 node.js 注册（仿 `onRecall`/`onChannelAnnounce` 接入方式）；两处广播校验链（peer socket 与浏览器 wss）加 `isValidVersionUpdateBroadcast`。

**手动触发**：提供独立入口（如 CLI 参数 `--share-version-check` 或由生成脚本在发布后提示），调用时 node 立即重读 version.json 并广播一次。主要更新传播仍依赖周期广播兜底——生成脚本每次发布后，节点在下一周期即会以新 build 广播，满足"任何人一生成新版本，其他人都收到提醒"。为保持简单，本迭代不做浏览器侧"检查新版本"手动入口。

### 5. 浏览器 UI 提示与下载

**右上角角标**：`<header>` 右上角区域（`#identities`/`#disclaimer` 附近）新增：

```html
<button id="vUpdate" class="hidden">🔄 有新版本 v<N></button>
```

- 默认 `hidden`；浏览器收到 `type:"version"` 时更新文本为 `v${m.build}` 并显示。
- 点击 → `confirm("发现新版本 v<N>，是否下载？")`；确认后创建 `<a href=url download=zip>` 触发原生下载。

**浏览器 onmessage**：新增 `type:"version"` 分支，更新角标。

**去打扰（可选，先不做）**：本地持久化"已见版本号"，已下载/已忽略会话内不重复提示。为保持简单本迭代不做，靠 build 单调递增+仅显式广播控制提醒频率。

## 边界与竞态

- **无版本号/无 share/ 时**：node 启动初始化 `build:1`；不广播自己不存在的版本（若 version.json 缺失，不参与广播或仅广播 1）。
- **时钟/顺序**：`build > 比较` 是节点间本地直观判定；跨节点以各自看到的最大 build 为准，单调递增无回退。
- **广播自环**：relay 防环+ttl；`version-update` 与自身 build 相同会被"<= 本机"忽略，不会反复提醒。
- **下载源仅播报方**：若播报方 node 离线，下载可能失败——接受为本次范围限制（见已知取舍）。
- **多节点同版本**：多家播报相同 build，接收端只记录一个 `latest`（以先到为准），不影响提醒正确性。

## 合规约束

- 不加计划外注释、不加依赖、不改 package.json。
- 改完 `node --check` + `npm test` 全绿。
- 遵循既有 broadcast 校验/relay 分发表/node 接入/浏览器 onmessage 的既有风格。

## 不做的事（YAGNI）

- 不实现"下载→解压→原地升级/重启"的自更新；只做提示 + 提供下载包。
- 不做强认证校验来自谁；`version-update` 为尽力而为的可信节点播报。
- 不做下载源多路容灾（播报方离线即下载失败）。
- 不做"已下载/已忽略"持久化去打扰逻辑。

## 测试（node --test）

- `message.test.js`：`isValidVersionUpdateBroadcast` 合法/非法用例（缺字段、build 非正整、port 非法、zip 空、path 空反例）。
- `relay.test.js`：version-update 无条件泛洪转发 + 触发 `onVersionUpdate` 回调 + 防环/TTL。
- `node.integration.test.js`：双节点端到端——A 节点（build 高）启动广播 → B 节点（build 低）方向浏览器收到 `type:"version"` 且含正确 url；反例：A build 相同/更低时 B 浏览器不收到提醒。
- `share.version.test.js`（或并入 node.test）：version.json 读写/初始化/递增逻辑（用 mkdtempSync 临时 share 目录）。

## 实现交接

本设计完成后调用 `writing-plans` 生成实现计划，采用 subagent-driven-development 逐任务实现。