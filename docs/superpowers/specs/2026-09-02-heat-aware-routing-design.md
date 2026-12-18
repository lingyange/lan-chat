# 热度感知智能路由 设计规格

> 2026-09-02 · 功能 #4
> 项目：LAN P2P 分布式聊天室（`lan-p2p-chat`）

## 背景与问题

当前 `src/relay.js` 的路由是**纯全网洪泛**：每条消息沿 `incoming → for (const n of getNeighbors()) if (!path.includes(n.id)) sendToNeighbor(n, next)` 无条件转发给所有不在路径上的邻居。在局域网多节点全网中，这会为每条消息产生 `O(节点数 × 邻居数)` 的重复转发，冗余报文随规模增长。

## 目标与非目标

**目标**
- 在**保证可达性**的前提下，用「沿发送者热度的定向转发」降低每消息的冗余转发量（收敛全局洪泛）。
- 不改变既有控制帧语义，不透支正确性。

**非目标**
- 不保证全局最优最短路径、不做全网拓扑计算。
- 不追求 100% 零重包（保留必要探索探测以保证新节点可达）。

## 四个已确认决策

1. **热度主题键 = 发送者 `clientId`/`src`**。把同一发送者的消息归为一组；每个（发送者）各自维护一组热邻居。
2. **加热信号（被动）**：从邻居 `N` 收到发送者为 `clientId` 的消息 → 把 `N` 记为 `clientId` 的热邻居（带时间戳）。无额外往返、无额外控制报文。
3. **路由行为（热 + 探测混合）**：转发时对每个邻居按「对当前 clientId 是否热」二分：
   - **热邻居** → 发送**完整 ttl** 的消息变体，消息沿既有活跃路径深入传播。
   - **冷/未确认邻居** → 发送**低 ttl（固定 `ttl=2`）的探索变体**，只做浅层探测，避免消息在某个冷子网内继续洪泛，进而从全局降低冗余，同时不丢消息。
4. **适用消息范围仅普通多接收消息**：`chat`（以及语义上多接收的 `presence`）走热度路由；控制/文件帧（`count`/`rename`/`read`/`ident`/`file-meta`/`file-part`/`file-request`）保持全洪泛（量小、需全网）。

## 数据流

### 热度表
在 `src/relay.js` 内（或由 `createRelay` 装配的 option 提供存储）持有：
```
heat: Map<clientId, Map<neighborId, lastSeenTs>>
```
- 键：发送者标识（`msg.clientId`，普通消息；若为控制帧但带 `src`，则用 `msg.src`）。
- 值：该 clientId 到邻居 id 的时间戳映射。
- 过期策略：按时间戳老化，超过阈值（**会话级 `30000`ms / 或达到 `maxHeat` 条目上限）清除，避免无限增长。与既有 `seen`(20000) 上限策略同风格。

### 加热
在 `relay.incoming(msg)` 顶部（拿到 `msg`、确认 id 合法后），若 `msg.clientId`（或 `msg.src`）存在，执行：
```
heat.get-or-create(topic).set(fromNeighbor, Date.now())
```
要求 `incoming` 需知道「这条消息来自哪个邻居」——因此 `incoming` 签名需调整以携带 `fromId`（见下「接口改动」）。

### 转发分流
现有转发循环：
```js
const next = { ...msg, ttl: ttl - 1, path: [...path, selfId] };
for (const n of getNeighbors()) {
  if (!path.includes(n.id)) sendToNeighbor(n, next);
}
```
改造为：当 `msg` 属于「可路由」类型（普通消息）时：
```js
for (const n of getNeighbors()) {
  if (path.includes(n.id)) continue;
  const isHot = heat.get(topic)?.has(n.id);
  const out = isHot ? next : { ...next, ttl: 2 };
  sendToNeighbor(n, out);
}
```
对控制/文件帧：维持现有的无条件 `sendToNeighbor(n, next)`（不区分冷热、不用低 ttl）。

### 适用判定
`isRoutable(msg)`：`msg.kind === undefined`（普通 chat broadcast）或 `msg.kind === "presence"` 时视为可路由；否则（count/rename/read/ident/file-*）视为控制帧，直接全量洪泛。

## 接口改动

为把改动最小化并保持 relay 自包含，采用以下方案：

- `incoming(msg, fromId)`：新增可选第二参数 `fromId`（来源邻居 id，用于加热）。缺省 `undefined`（浏览器侧消息、自发消息）时不加热——自己发的不给自己加热。
- `relay.js` 在 `createRelay` 闭包内自持 `heat` 表（无需外部注入存储）。
- 暴露内部常量 `PROBE_TTL = 2` 作为冷探测 ttl。

> 结论：改动完全局限在 `relay.js` 单文件。`node.js` 只需在两处节点入向（`connectPeer` 的 `sock.onmessage` 与 `wss.on("message")`）把来源邻居 id 作为 `fromId` 传给 `relay.incoming`，即可让加热生效、热度随真实拓扑学习。

## 边界 / 错误处理

- **全新节点 / 新 clientId**：热度表为空 → 所有邻居视为「冷」→ 首条都走 `ttl=2` 探测；一方收到即加热，后续升级为完整 ttl。学习期短暂、可达性不丢。
- **冷探测的实际语义（实现后勘正）**：冷邻居收到的 `{ ...next, ttl: 2 }` 是**每跳重置为 2**，而非 `ttl-1` 递减——因此冷分支并不存在"2 跳即止"的硬上限。一次冷转发在纯冷链上是靠**全局 `seen` 去重**（`src/relay.js` 的 `maxSeen`）与防环 `path.includes(selfId)` 终止，`ttl<=0` 仅对入站 `ttl=0`（热衰减路径）生效。**影响**：可达性不丢（任一冷节点仍会转发），代价是"降冗余"仅作用于 ttl 外壳、并未真正裁剪冷分支深度。这是有意保留的取舍，勿把"ttl=2 ⇒ 到第二跳即止"当作硬约束去裁剪网络，否则会丢覆盖。
- **自身消息**：`fromId` 缺省不加热，避免给自己重复加热（虽然无害）。
- **热表增长**：按时间戳过期 + 上限清理（对齐 `seen` 风格）。
- **与 ident/read 等控制帧互不影响**：不进入热逻辑分支。

## 测试计划（预计 62 → 65~67）

1. `src/relay.test.js`（mock `getNeighbors` 返回多个邻居）：
   - 给定某 `clientId` 的 `heat` 热邻居，断言其收到**完整 ttl**（`out.ttl === msg.ttl-1`）。
   - 断言冷邻居收到 `PROBE_TTL`（`out.ttl === 2`）变体。
   - 断言加热：模拟从邻居 `N` 收到 `clientId` 消息后，`N` 被升级为热邻居。
   - 断言控制帧（`kind:'ident'/'count'/'file-*`）所有邻居都收到完整 ttl（不区分冷热、不高位）。
2. （可选）`node.integration.test.js` 双节点验证热度链路整体可用、不回归 62 全绿。

## 文件

- `src/relay.js`：新增 `heat` 表、`incoming(msg, fromId)`、`isRoutable` 分流、`PROBE_TTL`、转发冷热逻辑。
- `src/relay.test.js`：新增热度路由单测。
- `src/node.js`：可选——在节点入向把来源邻居 id 传入 `relay.incoming`（让加热生效）。

## 范围边界

- 不引入新依赖、不改控制帧格式、不改 `message.js`、不改前端。
- 只对「转发出」做热度化；`forwardToBrowser`/`history` 等本地消费逻辑不变。