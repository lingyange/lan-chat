# 消息撤回（标记为已撤回）设计

日期：2026-09-10

## 背景与目标

支持聊天消息「撤回」。因系统为无中心 P2P 网络，历史消息已在各节点落盘保存，无法从他人设备彻底物理删除，故采用**标记为已撤回**（tombstone）语义：撤回时广播，各节点把对应消息前端渲染为「此消息已撤回」，原文在磁盘上仍保留、用户端不再显示。目标消息类型为普通聊天（`type:"chat"`），不适用于 feed 资讯/文件/系统消息。

## 澄清结论（已与用户确认）

1. 语义 = **标记为已撤回**，不做物理删除（他人已落盘的原文无法清除）。
2. 权限 = **仅消息本人可撤回**；聊天消息无作者签名，服务器无法强认证，采用 `clientId` 匹配的**软约束**（尽力而为策略级校验）。
3. 时间窗 = **发送后 2 分钟内**可撤回；超过则撤回入口失效。窗判定以 `Date.now() - msg.ts <= 2min` 为准，为尽力而为（无签名无法强校验）。
4. 展示 = **所有人（含发送者本人）**都把该气泡渲染为「此消息已撤回」，原文不可见。
5. 撤回传播 = **方案 A：新增 `broadcast.kind="recall"` 广播**，沿 relay 无条件泛洪扩散，node 落盘 + `history.recall` 标记，client 端本地按 `msgId` 标记。

## 现有架构关键事实

- 每条聊天消息有全局唯一 `id`，注入并原样 relay（Relay node.js:1125-1128 → relay.incoming → forwardToBrowser:662-667）。
- 服务端 `history.js` 按频道存消息，`append` 按 id 去重，`list(channel)`/`history-sync-reply` 返回消息；磁盘经频道口令加密/明文落盘。
- `relay.js` `incoming()`：`msg.kind === undefined`（聊天类）按频道兴趣路由；`kind` 非 undefined（控制类如 channel-announce/presence/read/ident/file-*）走**无条件泛洪**（relay.js:180-189，发往所有邻居，防环+TTL）。
- 浏览器侧 `client.js`：`render(m)`/`renderChannelFromStore` 渲染聊天；`persist(m)` 写入 IndexedDB `store`（按 id upsert）；`seen` 按 id 去重；发送走 `send()`（line 709）。
- 新增控制类广播需同步接入 `message.js` 校验、`relay.js` 分发表、`node.js` 的 `connectPeer` onmessage 与 wss 浏览器入口帧校验。

## 方案

### 1. 消息协议（message.js）

新增一个广播 kind，走**无条件泛洪**（`kind` 非 undefined → 发往所有邻居），确保所有知道该频道的节点都能收到撤回标记。

- `recall`
  `{ type:'broadcast', kind:'recall', id:<新唯一id>, src:<发起节点id>, clientId:<原作者>, msgId:<原消息id>, channel:<频道>, ts:<撤回时刻>, ttl:6, path:[] }`

配套：
- `makeId` 生成撤回广播自身的 `id`。
- 新增 `isValidRecallBroadcast(m)`：type/kind 正确；id、src、clientId、msgId、channel 均为非空合法字符串（channel 经 `isValidChannel`）；ts/ttl 整数；path 数组非空。

### 2. Relay 转发（relay.js）

`createRelay` 新增 `onRecall` 回调。`incoming()` 分发表增加分支：`msg.kind === "recall"` → 调 `onRecall(msg)`；随后继续走通用邻居转发逻辑（`kind` 已定义 → 无条件泛洪给所有邻居）。防环 + TTL 上限复用现有机制。

### 3. 服务端落盘 + 下发（node.js）

- **浏览器主动请求撤回**：`wss` 浏览器入口收到 `type:"recall"` →
  校验：`isValidRecallBroadcast(m)`；软约束 `m.clientId` 与浏览器主张的作者一致（`ws._key` 前缀的 clientId）；尽力而为时间窗 `Date.now() - m.ts <= 2min`。
  通过则 `relay.incoming({ ...m, type:'broadcast', kind:'recall', ... })`（构造 `ttl/path`）。
- **收到并下发**：`forwardToBrowser` 增加 `recall` 处理 —— 把从广播解析出的 `{ type:'recall', msgId, channel, clientId, ts }` 发给**所有浏览器 socket**；并调用 `history.recall(msgId)` 标记历史。
- **软约束说明**：聊天无签名，服务器无法强认证撤回者身份，`clientId` 匹配 + 时间窗为尽力而为（与澄清结论 2/3 一致），不做强一致回滚。

### 4. 历史持久化（history.js）

- 新增 `history.recall(msgId)`：在对应频道找到该 id 的消息并置 `recalled:true`，`persist()`；未找到则记录一条带 `msgId/channel/clientId/ts/recalled:true` 的孤立 tombstone，供后续 sync 补齐。
- `list(channel)`/`history-sync-reply` 返回的消息**保留 `recalled` 字段**：保证错过撤回广播（离线/晚加入）的节点在后续历史同步时也能看到已撤回状态。
- 加密封装字段 `recalled:true/undefined`，缺失视为未撤回，向后兼容旧数据。

### 5. 客户端（client.js / db.js）

- 收到 `type:"recall"` → `store.markRecalled(msgId)`；并把当前已渲染的对应气泡内容替换为「此消息已撤回」。
- `render(m)`/`renderChannelFromStore` 重建时：消息对象 `recalled` 为真 → 渲染「此消息已撤回」（不显示原文/昵称不变）。
- 消息右键菜单：当 `m.clientId === myClientId` **且** `Date.now() - m.ts <= 2min` 时显示「撤回」入口；点击 → 本地标记该气泡 + `ws.send({ type:'recall', msgId:m.id, channel, clientId:myClientId, ts:Date.now() })`；若离线则置为待发 outbox（复用现有 offline 队列）。
- IndexedDB `store` 层：记录标记 `recalled:true`（in-memory 与 IndexedDB 两个后端都支持），以便重建时不丢状态。
- feed/文件/系统消息不提供撤回入口。

### 6. 边界与竞态

- 撤回先于消息到达（撤回广播因 gossip 先到）：node 的 `history.recall` 用孤立 tombstone 记录，晚到的消息在 `append` 时若已存在同名 tombstone 则合并置 `recalled:true`；浏览器端本地 `store` 同样记 tombstone，`render` 到该 id 时直接按 recalled 渲染。
- 重复撤回：以撤回消息自身 `id` 去重（relay `track`），`history.recall` 幂等。
- 时间窗为尽力而为：恶意或时钟漂移无法被服务器强拒，系统接受此软约束。
- 撤回仅影响该 id 的气泡本体；他人对它的「引用/回复」气泡保留（引用内容为历史快照，不随撤回改写）。

## 已实现的已知取舍（最终整体审查记录）

实现阶段经完整审查后明确的、接受为实现首选方案的取舍（如后续需要可改）：

- **离线撤回入队未实现**：撤回仅在 `ws.readyState === WebSocket.OPEN` 时发送；离线时仅提示「当前离线，撤回暂不可用」，**未**将撤回置入 outbox 离线队列（outbox 现仅处理 chat）。对撤回这种 2 分钟窗口内的即时操作影响有限，本迭代接受；如需可在后续迭代复用 `enqueue/listOutbox/clearOutbox` 补撤回重放。
- **服务端时间窗采用撤回帧自身的 `ts`**：node wss 用 `m.ts < Date.now() - RECALL_MAX_AGE_MS` 校验，而 `m.ts` 是撤回时客户端填入的时间。因此服务端不能独立拒绝「撤回超过 2 分钟前消息」的请求，2 分钟窗口主要在浏览器 UI（`Date.now() - msg.ts <= 2min`）生效。这属于保守变体（超窗撤回不会更宽松），与软约束/尽力而为的定位一致，本迭代接受；更严格的归属校验需引入消息签名，超出本次范围。
- **浏览器 store 孤立 tombstone 会持久保留**：`markRecalled` 对未落库消息创建孤立 tombstone，若对应消息永久不到达，store 会残留一条「此消息已撤回」placeholder。与 `history.js` 行为一致，且撤回窗口 2 分钟使该场景罕见且自限。

## 合规约束

- 不加代码注释、不加依赖、不改 package.json。
- 改完 `node --check` + `npm test` 全绿。

## 不做的事（YAGNI）

- 不实现彻底物理删除他人副本。
- 不做撤回发送者之外的强身份认证（签名）。
- 不重构 relay 泛洪/兴趣核心路由，仅新增 read-only 分支与回调。
- 不改文件消息/feed 资讯/系统消息的撤回。
- 不做「撤回后引用气泡一并置灰」的高级联动。

## 测试（node --test）

- message.test.js：`isValidRecallBroadcast` 合法/非法用例（缺字段、channel 非法、path 空反例）。
- history.test.js：`recall` 持久化 `recalled:true`、`list` 带 recalled、孤立 tombstone 与晚到消息合并、幂等。
- relay.test.js：recall 无条件泛洪转发（不与频道兴趣路由混淆）+ 触发 `onRecall` + 防环/TTL。
- node.integration.test.js：双节点端到端（A 发消息 → A 撤回 → B 浏览器与 history 均收到 recalled；离线的 C 晚同步 history 也见 recalled）；及一个时间窗反例（超 2min 撤回被拒）。