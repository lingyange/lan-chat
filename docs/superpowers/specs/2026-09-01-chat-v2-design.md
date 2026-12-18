# 聊天室 v2：左右分栏 · 实时改名 · 一键启动 · 传输加密 设计规格

## 1. 背景与目标

现聊天室已具备：P2P 网状消息转发、历史持久化、收藏、在线人数、emoji 面板。本迭代新增/调整需求：

1. **本人消息靠右，他人消息靠左**（气泡式左右分栏）
2. **点击昵称实时修改昵称**，全网广播 + 历史消息昵称跟随
3. **项目启动脚本**，一键启动全部节点，并在启动时提示输入各节点昵称
4. **emoji 表情面板**：仅在点击时弹出，再点隐藏 —— 现状已实现，仅复核
5. **传输全程加密**：防局域网内中间人攻击/偷窥，采用节点转发层 AES-GCM 对称加密

## 2. 关键决策总结

| 决策点 | 结论 |
|---|---|
| 加密强度 | `共享密钥对称加密（AES-256-GCM）`，密钥配置在 `config/nodes.json` |
| 加密层 | `节点转发层加密`：节点对浏览器、节点对邻居、浏览器对节点 的帧在发送时加密、收到时解密。局域网抓包只见密文 |
| 稳定身份 | 消息广播帧新增 `clientId`（发送者稳定身份），渲染时用 `clientId` 判断「是否本人」而非昵称（昵称可改） |
| 改名传播 | `全网广播 + 历史跟随`：昵称由 `clientId` 标识，服务端维护 `Map<clientId,nickname>`，历史/在线按最新昵称渲染 |
| 启动脚本 | 脚本遍历 `nodes.json` 逐节点提示昵称，经 CLI 参数注入节点，浏览器打开即用，不再弹窗 |
| emoji 面板 | 当前 `client.js` 已用 `classList.toggle("hidden")` 实现，无需改动 |

## 3. 模块与文件变更

### 3.1 新增 `src/crypto.js`

纯函数，AES-256-GCM：

- `encrypt(plaintext, key) -> { iv, authTag, data }`（iv/authTag/data 均 base64 字符串）
  - `iv = crypto.randomBytes(12)`；`cipher = createCipheriv("aes-256-gcm", key, iv)`；加密后取 `authTag`=final()+getAuthTag() 拼 base64。
- `decrypt({iv, authTag, data}, key) -> plaintext`
  - 校验长度/解密，GCM 认证失败（篡改/错钥）抛 `Error`。
- `key`：Buffer(32 字节)。`isValidKey(key)` 校验为 32 字节。

测试：`src/crypto.test.js`（加密解密往返、错钥/篡改抛错、iv 随机）。

### 3.2 `src/message.js`

- 现有 `isValidChat`：新增要求 `clientId`（非空字符串）。
- 新增广播帧类型扩展：
  - `isValidRenameBroadcast(m)`：`type==="broadcast" && kind==="rename"`，`clientId` 非空串、`nick` 非空串、`ts` 整数、`id/ttl/path` 与 `isValidBroadcast` 一致（用于改名广播）。
  - `isValidCountBroadcast` 不变。
- 校验均沿用「节点间转发帧」结构（`broadcast` 型，带 `id/ttl/path`）。

### 3.3 `src/relay.js`

- 不改 relay 路由逻辑（加密/解密在 node.js 层完成；relay 仍处理解密后的明文结构）。
- 但 `onCount` 与 chat/rename 的区分：新增依赖 `onRename`（可选）。`incoming` 中 `msg.kind==="count" → onCount`；`msg.type+msg.kind === rename` → `onRename`；否则 `forwardToBrowser`。
- 纯函数测试沿用现有，追加 rename 帧路由用例。

### 3.4 `src/node.js`（加密 + 昵称表）

- 读取 `cfg.crypto.key`，缺省则生成随机 key 并提示（或直接要求配置）。
- **加密收发包装**：
  - 所有「发给浏览器 / 发给邻居」的字符串帧在 `ws.send` 前经 `encrypt(JSON.stringify(frame), key)`，发送 `JSON.stringify({ enc: { iv, authTag, data } })`。
  - `ws.onmessage` 顶层先 `JSON.parse`，若非 `{enc}` 结构（如内部测试/明文 hello）则容错；收到 `{enc}` → `decrypt(...)` → `JSON.parse` 得明文帧 → 走原分发逻辑。
- **昵称表**：`nickMap = new Map()`（clientId → nickname）。hello 时：客户端法携带 `clientId`+`nick`；服务端 `nicknames.set(clientId, nick)`；若该 clientId 首次且服务端已有现代名称（来自脚本 `--nickname`）则以下发为准。（下发方式见 3.5）
- **rename 广播**：收到浏览器 `{type:"rename", clientId, nick}` → 生成 `broadcast {type, kind:"rename", clientId, nick, ts, ttl, path:[]}` 入 relay → 各节点 `onRename` 更新 `nicknames` 并向本地浏览器发 `{type:"users", list}` 或 `{type:"renamed", clientId, nick}`。
- **hello 响应**：`回 history + users + online` 之外，新增 `{type:"nick", nick: nicknames.get(clientId)}` 让浏览器可同步脚本注入昵称。
- `close()` 清理昵称表无额外资源。

### 3.5 `src/node.js` CLI 昵称注入

- 解析 `process.argv`：`--nickname <n>` 或 `--nick=<n>`（也支持 `-n`）。
- `cfg.self.nickname = cliNick`（若提供）；在 hello 响应与首次 `users` 下发时用该昵称作为默认昵称发给浏览器。

### 3.6 配置 `config/nodes.json` / `nodes.example.json`

- 增加 `crypto: { "key": "<32byte base64>" }`。示例值用 `openssl rand -base64 32` 生成并在 example 中说明。

### 3.7 前端 `public/client.js` / `index.html` / `style.css`

- **clientId**：已有 `p2p_client_id`（localStorage），沿用。
- **hello**：`{type:"hello", nick, clientId}` 已含。
- **#1 左右分栏**：`render()` 判断 `m.clientId === myClientId` → `row.classList.add("own")`；CSS `.own` 右对齐（`margin-left:auto`、浅色气泡左对齐），他人左侧浅灰气泡。
- **#2 点昵称改名**：
  - `#myNick`（header 自己的昵称）`click` → `prompt("修改昵称")`；合法则更新 `nick`、`localStorage.setItem("p2p_nick", nick)`、改 DOM、`ws.send({type:"rename", clientId, nick})`。
  - `onmessage` 新增 `renamed` 帧：若广播给本人则更新 `#myNick`；同时刷新已有气泡昵称（遍历 `.msg[data-clientid=...]` 改名）。
  - 收到 `nick` 帧（脚本注入的名称）→ 若未手动改过则设 `nick` 并 `#myNick`。
- **#4 emoji**：不修改。
- **`index.html`**：`#myNick` 加 `title="点击修改昵称"` 与 `cursor:pointer`；给 `.msg` 加 `data-clientid` 属性以支持改名跟随时批量刷新。
- **style.css**：新增 `.own` 气泡右对齐样式。

### 3.8 启动脚本 `start.sh`（项目根）

- 读取 `config/nodes.json`。
- 收集去重后的所有 `self` + `peers` 节点 id/port。
- 对每个节点 `read -p "节点 ${id} 昵称: " nick`。
- 后台并行启动：`node src/node.js --nickname "$nick" &`（保存 PID）。
- 等待端口就绪，打印各 `http://127.0.0.1:<port>`。
- `trap` 收尾时 kill 全部后台 node 进程。
- `chmod +x start.sh`。

### 3.9 测试计划

- `src/crypto.test.js`：加密/解密往返、错钥/篡改抛错、iv 长度。
- `src/message.test.js`：追加 `clientId` 校验、`isValidRenamed` 用例。
- `src/relay.test.js`：追加 rename 帧路由（走 onRename 不推聊天）。
- `src/node.integration.test.js`：可能追加「加密下双节点 chat 互通」用例（配置 crypto.key，验证密文帧仍能端到端解密到达）。端口用 41806/41807。

## 4. 数据流

发送：浏览器 → `ws.send({enc})` → 节点 A `decrypt` → 校验 → `relay.incoming` → 节点 A `encrypt` → 邻居节点 → … → 目标节点 `decrypt` ×→ 浏览器 `decrypt` → 渲染。全程明文只在浏览器内存与可信节点内存出现。

改名：浏览器 `{rename}` → A → `encrypt`→relay 广播 → 各节点 `onRename` → 更新 `nicknames` → 下发给本地浏览器 `{renamed}`。

## 5. 测试计划

- 单元层：crypto / message (含 rename + clientId) / relay (rename 路由)。
- 集成层：node.integration 双节点加密互通；现有用例回归。
- 手动：`start.sh` 启动 → 两浏览器左右分栏正确、点昵称改全网生效、历史跟随、emoji 点击才显短语。

## 6. 范围与不在范围

- 在：加密（转发层）、左右分栏、点昵称改名、启动脚本、emoji 复核。
- 不在：密钥轮换、用户认证、多房间、离线私信、跨设备同一用户同步。

## 7. 兼容性

- 现有未加密帧（历史遗留/测试）需容错：`{enc}` 缺失时报「未加密帧」而不是崩溃。
- `git` 不使用（既定约束）。
- Node ≥22，`ws^18`，依赖不变（仅用内置 `node:crypto`）。

## 备注：emoji 需求 `#4`

当前 `public/client.js:104` 已实现 `$("#emojiBtn").onclick = () => $("#emojiPanel").classList.toggle("hidden")`，`insertEmoji` 后自动 `add("hidden")`。已满足「点击显示、再点隐藏」，本次无改动。