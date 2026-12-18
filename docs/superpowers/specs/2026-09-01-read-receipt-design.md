# 消息送达/已读回执 设计规格

## 目标

为局域网 P2P 群聊增加「消息回执」：发送者在**自己发送**的消息气泡上看到两级状态——先「已送达」(✓)，再「已读 N 人」(✓✓ 带计数)。面向广播群聊，回执由各「读到该消息的浏览器」逐个发出，发送端聚合去重后计数。

## 已确认决策（用户选择）

| 决策点 | 结论 |
|---|---|
| 回执粒度 | **送达 + 已读 两层级**（对端节点到达 → 对端浏览器渲染） |
| 已读展示 | **「已读 N 人」计数**（N = 去重后的不同 reader 数） |
| 展示范围 | **只在本人发消息的气泡**显示回执（他人消息不显示，避免噪音） |
| 数据持久化 | 不持久化（回执是瞬态；刷新/重连后回执计数可归零重新收敛） |

## 核心原则

- **复用现有广播控制帧机制**：回执用 `kind:"read"` 广播帧，经 relay 洪泛转发，与 `count`/`rename`/`presence` 同族。
- **backend 新增一个 kind + 一个聚合表**，不改 relay 洪泛/去重/防环/TTL 核心。
- **不回显分母**：只显示「已读 N 人」，不显示「已读 N/M」（在线数是单独的 `count` 汇总，时序独立，避免竞态）。
- 前端只在 own 消息气泡加 badge；不会改动文字/图片/文件等既有渲染路径。

## 当前实现背景

- 广播洪水：`relay.incoming({type:"broadcast", ...})` 用 `msg.id` 去重（`seen` Set）、`path.includes(selfId)` 防环、`ttl` 递减。既有 kind 分支：`count`→`onCount`、`rename`→`onRename`、`presence`→`onPresence`、`file-meta`→`onFileMeta`、`file-part`→`onFilePart`、`file-request`→`onFileRequest`，其余 → `forwardToBrowser`（聊天）。
- 浏览器身份：每个浏览器 `localStorage` 有稳定 `clientId`（`client.js` 的 `p2p_client_id`，`myClientId` 变量）；聊天消息 `chat`/`broadcast` 帧带 `clientId`（作者身份）。
- 前端 `render()` 有 `seen` 去重（`client.js`），每条消息每浏览器只渲染一次；`send()` 以 `"local-"+myClientId+"-"+Date.now()+"-"+(++localSeq)` 生成本地 id。own 气泡 `m.clientId === myClientId`。
- `npm test` 现 51 全绿（`node --test src/*.test.js`）。

## 协议设计

### 回执帧（新 `kind:"read"`）

浏览器**首次渲染**某条消息时，`ws.send` 一条回执（未联网则忽略；`seen`+本地 `sentReceipts` 双去重保证同一浏览器对同一消息只发一次）：

```json
{ "type":"broadcast", "kind":"read", "id":"<makeId>", "clientId":"<接收者浏览器clientId>", "msgId":"<被读消息id>", "author":"<消息作者clientId>", "ts":<整数>, "ttl":6, "path":[] }
```

- `msgId` = 被「读」的那条消息的 `id`（发送端的本地消息 id）。
- `author` = 那条消息的 `clientId`（作者）。回执要聚合到作者所在节点。
- 该帧经 `relay.incoming` 洪泛到全网节点；任一节点：
  1. relay 去重/防环/转发邻居（复用既有链路）；
  2. 若 `author` 是本节点**某个浏览器**的 clientId → 派 `onRead(msg)`。

### 作者端聚合（node.js）

- `readTable = Map<msgId, Set<readerClientId>>`（新建于 `startNode` 内）。
- `sentLocalMsg = Set<msgId>`：记录「本地浏览器发过的消息 id」（`chat` 分支加入）。
- relay 装配 `onRead: (m) => { if (!sentLocalMsg.has(m.msgId)) return; /* 只处理本节点浏览器发的消息 */ let set = readTable.get(m.msgId); if (!set) { set = new Set(); readTable.set(m.msgId, set); } if (set.has(m.clientId)) return; set.add(m.clientId); pushReceipt(m.msgId, set.size); }`。
- `pushReceipt(msgId, count)`：向本地浏览器广播 `{type:"read-receipt", msgId, count}`（`browserSockets` 遍历 `sendBrowser`）。前端用 `receiptEls` 过滤，只更新作者自己消息的气泡，故广播无副作用。

> **只在本人消息显示**：agent 端用 `sentLocalMsg.has(msgId)` 判定「这是本节点浏览器发的消息」才聚合/下发；对他人消息的 `read` 回执直接 return，不建表不推送。前端 `receiptEls` 只在 `send()` 时填入（自己发的消息），因此他人消息即使收到 `read-receipt` 也不会更新任何气泡。

### 前端状态机（client.js）

作者 own 消息气泡右侧加 `<span class="state"></span>`，**三态**：

```
发送中（乐观渲染时）            —— 初始 textContent = "发送中"
已送达                        —— 作者 node 已把该广播交给 ≥1 个 OPEN 邻居节点后，向本地浏览器推一条 delivered → textContent = "已送达"
已读 N 人                     —— 收到 {type:"read-receipt", msgId, count>0}，textContent = "已读 N 人"
```

推送给浏览器的两种帧：

```json
{ "type":"delivered", "msgId":"<作者消息id>" }
{ "type":"read-receipt", "msgId":"<被读消息id>", "count":<去重后reader数> }
```

- **「已送达」判定**：作者节点在 `chat` 分支调用 `relay.incoming` 时，若 `relay` 的 `getNeighbors()` 有 ≥1 个 OPEN 邻居（即广播实际会转发出去），则立即 `sendBrowser` 一条 `delivered`（仅当有过本地浏览器发此消息）。这是对「广播已进入 peer 网络」的最小诚实表达；无任何邻居时不下发，badge 停在「发送中」。
- **「已读 N 人」**：收到 `read-receipt`（count>0）时覆盖为「已读 N 人」。若先收到 `delivered` 再收到 `read-receipt`，则从「已送达」升级为「已读 N 人」；若 `read-receipt` 先到（理论上在 delivered 之后才可能，但时序无关紧要——后端 `delivered` 在发送当下即发），以最新帧为准。
- 无任何成员在线：无邻居 → 无 `delivered`；无回执 → 停在「发送中」。可接受。

### 服务端改动清单

- **`src/message.js`**：新增 `isValidReadBroadcast(m)`（校验 `type==="broadcast"`、`kind==="read"`、`id/clientId/msgId/author` 非空串、`ts/ttl` 整数、`ttl>=0`、`path` 非空数组）。风格与 `isValidRenameBroadcast` 对齐。
- **`src/relay.js`**：`incoming` 增加 `else if (msg.kind === "read") onRead(msg);`（在 presence/file 分支同位置）；`createRelay` 解构新增可选 `onRead`。
- **`src/node.js`**：
  - 新增 `readTable`、`sentLocalMsg = new Set()`；`chat` 分支记 `sentLocalMsg.add(chat.id)`（非派生广播复用，聊天仅在本地发送）。
  - 装配 `onRead: (m) => { if (!sentLocalMsg.has(m.msgId)) return; /* 他人消息不回执 */ let set = readTable.get(m.msgId); if (!set) { set = new Set(); readTable.set(m.msgId, set); } if (set.has(m.clientId)) return; set.add(m.clientId); for (const ws of browserSockets.values()) sendBrowser(ws, {type:"read-receipt", msgId:m.msgId, count:set.size}); }`（与上文「作者端聚合」的 onRead 定义一致）。
  - `close()` 无需额外清理 readTable（随 node 结束）。

- **前端 `public/client.js`**：
  - `render()` 为每条渲染的消息行补 `row.dataset.id = m.id`（让后续可按消息 id 找到 DOM 行；不影响他人消息，也无 `<span>` 状态展示）。
  - `send()` 发送本职消息并乐观 `render` 后，查找刚发消息的 DOM 行并挂状态 span：
    ```js
    const row = document.querySelector(`.msg[data-id="${id}"]`);
    if (row) {
      const span = document.createElement("span");
      span.className = "state";
      span.textContent = "发送中";
      row.appendChild(span);
      receiptEls.set(id, span);
    }
    ```
  - `receiptEls = new Map<msgId, span>`：只装「自己刚发」的消息的状态 span（`send()` 时填入）。
  - `onmessage` 增加两个分支：
    ```js
    else if (m.type === "delivered") { const el = receiptEls.get(m.msgId); if (el && el.textContent === "发送中") el.textContent = "已送达"; }
    else if (m.type === "read-receipt") { const el = receiptEls.get(m.msgId); if (el) el.textContent = "已读 " + m.count + " 人"; }
    ```
    （`el.textContent === "发送中"` 守卫避免把「已读 N 人」降级回「已送达」。）
  - **他人消息不添加 `state` span**（`render()` 不因非自身消息生成状态）。

> **展示范围控制（只在本人消息）**：前端 `receiptEls` 只在 `send()`（自己发的消息）时填充；`read-receipt` 只更新 `receiptEls` 里的元素。他人消息的渲染不添加 `state` span。

### 边界与去重

- 同浏览器同一消息只发一次回执：接收端 `seen` 已保证渲染一次；再加 `sentReceipts` Set 幂等。
- `onRead` 用 reader clientId 去重（Set），重复回执不重复计数。
- 断线重连：本地 `sentLocalMsg`/`readTable` 是 node 内瞬态，不持久化；重连后回执归零重收敛，可接受。

## 测试计划

- `src/message.test.js`：新增 `isValidReadBroadcast` 合法 + 非法用例（缺字段/kind/ts/ttl/path 各破坏性）。
- `src/relay.test.js`：新增 `kind:"read"` → 走 `onRead`、不推聊天、仍转发邻居。
- `src/node.integration.test.js`：新增双节点用例——
  - A 浏览器发消息 → B 浏览器收到后应发 `read` 回执 → A 节点收到回执 → A 浏览器收到 `read-receipt` 且 `count` 递增（≥1）。
  - 验证跨节点回执闭环（A 启动在 41x01，B 在 41x02）。
- 期望 `npm test` 全绿：原 51 + 新增（message/relay各处 + integration 一条）≈ 54。

## 范围外（YAGNI）

- 不做「已读 N/M」分母、不做「送达」独立控制帧、不做回执持久化/history。
- 不做「谁已读」实名明细（只计数，不列名字——只展示计数）。
- 不做私聊定向回执（保持广播群聊语义）。

## 兼容性

- 新增 `kind:"read"` 是新增广播类型；旧节点若收到未知 `kind` 的 broadcast，仍按 `forwardToBrowser` 无副作用（不加 `kind` 分支的旧 relay 会把 `read` 当聊天推给浏览器 —— 需确认：**我方 relay 必须新增 read 分支**，否则旧版本/测试会把 read 当 chat 渲染成垃圾）。本项目同仓库一起升级，可接受；但 relay 测试要确保 read 不落 `forwardToBrowser`。
- Node ≥22、`ws`、`node:test` 不变。