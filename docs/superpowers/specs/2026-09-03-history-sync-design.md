# 消息缺席同步（History Id-Delta Sync）设计

## 目标
当某节点或其浏览器离线期间错过某频道的消息时，重新联网后能**增量补齐**错过的消息，而不是只靠在线广播断续接收。同步为**点到点拉取**、**按 id 差量**、**幂等入库**。

## 原则与边界

- 只补齐「本节点已看到的频道历史」缺口；不追求全局因果序、不跨频道全量复制。
- 历史以**唯一 id** 判重：`history.append` 已按 id 去重（`history.js:23`），同步结果天然幂等，重复拉取不产生重复消息。
- 同步是**节点之间直接投递消息**，**绝不走 relay 泛洪**（否则会广播、产生环路）。新增两个 kind 仅在 peer 链路上直接处理。
- 不新增依赖、不改 package.json；不加代码注释。

## 机制

### 新增 kind（`message.js`）
- `history-sync-request`：请求方（节点)发往某一邻居。字段：`src`=请求方 nodeId、`channel`、`ids`（请求方该频道已拥有的消息 id 数组，用于差量）、`ts`/`ttl`/`path` 沿用广播帧格式以便校验。
  - 校验：`isValidHistorySyncRequestBroadcast(m)`：type=broadcast、kind 匹配、`channel` 合法、`Array.isArray(m.ids)`、`m.src` 非空。
- `history-sync-reply`：被请求方向请求方返回增量。字段：`src`（被请求方 nodeId）、`channel`、`messages`（该频道内 id∉请求方 ids 的消息，限 `SYNC_MAX` 条，按历史倒序优先最新的）、`ts`/`ttl`/`path`。
  - 校验：`isValidHistorySyncReplyBroadcast(m)`——type=broadcast、kind、channel 合法、`Array.isArray(m.messages)`。

### 直接对端投递（非泛洪）
在 node 的 wss 服务器入向 handler（现 line 403 段）读取到这两个 kind 时直接处理，不调用 `relay.incoming`：
- `history-sync-request`：接收节点从本地 `history.list(channel)` 过滤出 `!ids.includes(m.id)` 的消息，限 `SYNC_MAX` 条，构造 `history-sync-reply` **直接写回 `peerSockets.get(m.src)`**（出向连接）。
- `history-sync-reply`：接收方把 `m.messages` 逐条 `history.append`，新增消息推送给处于该频道的浏览器（`type:"chat"`）。不转发邻居。

### 触发（`node.js`）
- 当浏览器 `hello` / `switch_channel` 进入某个非 general 频道、且该频道有已连邻居（`getNeighbors().length>0`）时，向**其中一个邻居**（取首个）发送 `history-sync-request`（携带当前本地该频道已知 id）。
- 仅在首次进入某频道时同步一次，避免频繁请求。
- general 频道同步可选（默认同步，因 general 是强一致期望）。

### 常量
- `SYNC_MAX = 500`：单次 reply 最多返回的消息条数（防大包）。可配 `historySync: { max }`。

## 影响范围
- `src/message.js`：新增 2 个 kind 校验器（`isValidHistorySyncRequestBroadcast`/`isValidHistorySyncReplyBroadcast`）。
- `src/node.js`：wss 入站 handler 分支处理 request/reply、触发逻辑、直连投递。
- `src/history.js`：无需改（`append`/`list` 已够）。
- 测试：`src/message.test.js` 新增两个校验器用例；`src/node.integration.test.js` 新增双节点缺席同步用例（B 在线时 A 发消息，B 短暂离线后重连，可会话后同步到该频道历史）。

## 明确不做（Out of scope）
- 不做水位增量推进（否决的分险项）；不做全局全量复制。
- 不做跨多跳 request（仅直连邻居、单跳）。
- 不改频道删除的共识流程。