# 浏览器离线优先（Offline-First with IndexedDB）设计

## 目标
浏览器在断线时仍可**读取**本频道已收到的历史消息、并**发送**文本消息（进入离线队列）；重连后自动按序补发、并从服务端增量合并错过的消息。实现为「本地持久化 + 离线读写」，文件/图片不纳入离线队列。

## 架构一句话
IndexedDB（`public/db.js` 封装）作为**本地消息权威源**，`#messages` 始终从它渲染；服务端历史快照/`history-sync`/实时 `chat`/`file` 都只做**按 id 去重的 upsert（reconcile）**；离线发送写入 `outbox`，重连后按序补发。纯决策逻辑抽到 `public/offline.js`（无 DOM/IDB，可被 `node` 单测）。

## 组件

### `public/db.js`（经典脚本，暴露 `window.OfflineStore` 到消息）
一个无依赖的 IndexedDB promise 封装，打开/升级数据库 `lan-p2p-chat`（version 1）：

- 仓库 `messages`：keyPath `[channel, id]`（复合主键，`idGenerator` 自增即可），存 `{ channel, id, clientId, nick, text, ts, fileId?, mime?, name?, size?, url?, own }`。
- 仓库 `outbox`：keyPath `id`，存 `{ id, channel, text, nick, clientId, ts, created }`，供离线发送队列。

暴露：
- `open()` → 返回 promise（可多等，保证 init 前 ready）。
- `getAll(channel)` → Promise<Array>。
- `upsertMessage(msg)` → Promise<boolean>（true=该 id 首次入库）。
- `deleteChannel(channel)`（频道删除时清本地）。
- `enqueue(entry)` / `listOutbox()` / `clearOutbox(ids[])`。
- IDB 不可用或打开失败时（隐私模式/受限）：降级为**内存实现**（模块内 `memoryMessages`/`memoryOutbox`），不抛错、不崩溃；同时由 UI 提示"本地存储不可用，仅当前会话可见"一次。

### `public/offline.js`（浏览器脚本，同时暴露给 `node` 用于单测；无 DOM/无 IDB 依赖）
- `makeLocalId(channel, clientId)` → 形如 `c:{channel}:{clientId}:{ts}:{seq}` 的相对唯一本地 id（页面内经计数器保证递增）。
- `mergeIncoming(list, msg)` → `{ isNew, index }`：判断 `msg.id` 是否已存在于 `list`（按 id 判重），不新则跳过；新增则返回插入索引。
- `nextOutboundMsgs(outbox)`：返回按 `createdAt` 稳定的待补发列表（先进先出）。
- UMD 尾：`if (typeof module !== "undefined" && module.exports) module.exports = { makeLocalId, mergeIncoming, indexOutbound }`，使 `node`/`src/offline.test.js` 能 `require` 它。

### `public/index.html`
在 `<script src="client.js"></script>` 之前插入两行：
```html
<script src="db.js"></script>
<script src="offline.js"></script>
```

### `public/client.js`（改写）
- 模块内持有 `let store = OfflineStore.create()`（可 `await store.get()`），`let online = false`。
- **渲染统一经 IDB**：`render(m)`/`renderFile(m)` 改为基础逻辑：先 `await store.latestMessage(m)`？不——为保持 `seen` 语义，改为：
  1. `const wasNew = await store.upsertMessage(normalize(m))`（`normalize` 补 `own`、`channel`）。
  2. 若 `wasNew` **且** `(m.channel||'general')===currentChannel` 才进 DOM（沿用原 `render`/`renderFile` 的 DOM 生成），否则跳过。
  - 这样 IDB 是权威、去重在 IDB 层完成，实时聊天与历史 reconcile 走同一路径（替代原 `seen` 作为判重主源；`seen` 只用来快速防同一次 reconcile 内的重复 DOM）。
- **初始化**：`await store.open()` 后，若此时 `ws` 未连接（离线开页），`renderChannelFromStore(currentChannel)`；已连接则等 `hello` 回包的 `history` reconcile 进来。
- **`renderChannelFromStore(ch)`**：`const list = await store.getAll(ch)`；清空 `#messages`、清 `seen`，按 `list` 顺序 `render` 每条。
- **`send()`** 改写：
  - 在线（`online && ws OPEN`）：`store.upsert`sent` 本地消息 + `ws.send(chat)` + 本地渲染（原发送中/已送达回执保留）。
  - 离线（否则）：`await flush`?? 不；直接 `store new id` 写 `outbox`（`enqueueOut`，内容含 channel/nick/clientId/text/ts），并 `render` 本地；`toast("已离线，消息已暂存待发送")`。
- **`ws.onopen`**：置 `online=true`，更新连接徽标"已连接"；然后：
  1. `flushOutbox()`：读取 `listOutbox()` 按序把每条转成 `chat` 帧 `ws.send`，成功后 `clearOutbox(id)`。全部补发间隙淡入。
  2. 对当前频道 `ws.send(switch_channel currentChannel)`（触发 reconcile，拿到该频道最新 history）。
- **`ws.onclose`**：`online=false`，徽标"已断开，重连中"，保留自动重连（`setTimeout connect 1500`）。
- **`channel-deleted`** 分支：调用 `store.deleteChannel(m.channel)` 清理本地再切回。

### 边界/错误处理
- 服务端 history 快照跨会话、含消息按 id 去重 → 重连 reconcile 不重复。
- 离线入队仅文本；文件/图片选择仍要求在线（`sendFileBytes` 保持"未连接则 toast 失败"）。
- 大频道先不做分页（YAGNI）；`getAll` 一次取回，社区规模 ≈ 数百条可接受。
- IDB 降级模式：`store` 落到内存实现，离线只在该会话内可读、重连后从服务端 reconcile（不丢）。

## 测试
- `src/offline.test.js`（node）：`mergeIncoming` 按 id 判重/新增、`makeLocalId` 唯一性、`indexOutboundMsgs` 排序。
- `node --check` 验证 `db.js`/`offline.js`/`client.js` 语法。
- 全量 `npm test`（原 109 用例不回归）。
- 手动 E2E：起 `npm start` 双节点；A 浏览器发消息→断 A 的网/停节点→离线发 2 条→恢复→自动补发且对端收到；刷新浏览器离线仍可见历史。

## 明确不做（Out of scope）
- 文件/图片离线队列（需分片存量，且消息语义不同）。
- 频道历史分页 / 无限滚动。
- 多标签页跨 Tab 同步协调（各 Tab 独立 DB，依赖本仓库时以最新 upsert 胜出）。
- 消息回执在离线期间的本地乐观回执状态机。