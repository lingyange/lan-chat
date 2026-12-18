# 频道隔离 设计规格

> 2026-09-02 · 功能 #6
> 项目：LAN P2P 分布式聊天室（`lan-p2p-chat`）

## 背景与问题

当前 `src/relay.js` 面向单一聊天会话：所有 `chat` 消息沿全网洪泛，每个节点只有一块 `#messages` 视图。局域网内多组同事共用时，无法按话题/小组把消息隔离开，也无法在路由层按「小组兴趣」裁剪冗余报文——所有流量无差别传遍全网。本功能引入 **频道（channel）**，在消息模型、转发路由与浏览器 UI 三层实现频道隔离，核心收益是在路由层做到**真正带宽裁剪**。

## 目标与非目标

**目标**
- 消息携带 `channel`，按频道区分不同会话（默认 `general`）。
- 路由层对频道做兴趣感知裁剪：只有「关注某频道」的节点及路径才接收/转发该频道消息（未声明兴趣的邻居走低 TTL 探测保覆盖，避免跨跳丢消息）。
- 浏览器端提供频道栏：新建、切换当前频道、按频道收发与看历史。

**非目标**
- 不做权限/密码/成员白名单房间（本功能是隔离 semantics，不是访问控制）。
- 不做全局频道名单持久化（频道靠 `channel-announce` 广播存在、本节点内存记录）。
- 不重写既有方向转发（heat）逻辑，`interest` 与既 `heat` **正交**共存。

## 已确认决策

1. **频道动态创建**，创建时全网 `channel-announce` 广播「频道存在」。未在名单里的频道照常按低 TTL 探测收发，保证频道被探索到。
2. **订阅/兴趣为邻居级**：节点周期广播自己关注的频道集（`channel-interest`），接收方记录「邻居 → 频道」的兴趣。
3. **丢覆盖兜底 = 低 TTL 探测变体**（同功能 #4 的 `PROBE_TTL`）：对未确认兴趣的邻居仍发 `PROBE_TTL` 低 ttl 变体，保住跨跳真实订阅者。
4. **默认频道 `general`**：无 `channel` 字段的旧消息（含历史、异构节点）自动归入 `general`，全程兼容、无需数据迁移。
5. **`interest` 频道表与 #4 的 `heat` 发送者热度表正交独立**，职责分离：heat 管「传输快慢优化」，interest 管「某个频道该不该转发出去」。

## 数据流

### 频道字段与归一化
- 任一消息（`chat` / `broadcast`，含文件与各类 `kind`）新增可选字段 `channel`。
- 频道 ID 合法范围：`/^[a-zA-Z0-9_-]{1,32}$/`。
- 归一化：`normalizeChannel(m)` 返回 `m.channel`（若合法）否则 `DEFAULT_CHANNEL="general"`。用于所有本地化消费（`forwardToBrowser`、history）与转发语义判定。
- 既有校验器（`isValidChat`/`isValidBroadcast` 等）**放宽**：`channel` 可选；若有则必须是合法格式才能通过。

### 兴趣表（relay）
```
interest: Map<channel, Map<neighborId, lastSeenTs>>
```
- 与 `heat` 同文件相邻、独立存储，独立清理（时间戳老化 + 上限，对齐 `heat`/`seen` 风格）。

### 两条新频道广播（控制帧、全量洪泛、不参与频道裁剪）
- `broadcast.kind = "channel-announce"`：用于新建频道。字段 `channel`、`src`、`id`、`ts`、`ttl`、`path`。目的：让全网节点「知道某频道存在」并加入前端频道列表。
- `broadcast.kind = "channel-interest"`：节点周期广播「关注的频道集」。字段 `channels: string[]`、`src`、`id`、`ts`、`ttl`、`path`。目的：让邻居填充 `interest` 表。量小、常驻（如同 `presence` 的周期节奏）。

### 转发判定（relay）
对普通 `chat`（`msg.kind === undefined`）消息，带（归一化后）`channel c`：
```
for (const n of getNeighbors()) {
  if (path.includes(n.id)) continue;
  const hot = interest.get(c)?.has(n.id);
  const out = hot ? next : { ...next, ttl: PROBE_TTL };
  sendToNeighbor(n, out);
}
```
- 邻居对 `c` 有兴趣 → 完整 ttl 转发，消息随活跃频道路径深入。
- 邻居对 `c` 无兴趣 / 未知 → `PROBE_TTL` 低 ttl 探测变体（覆盖多跳链式订阅者、探索新频道）。
- 对 `general` 频道：任何节点初始即默认订阅（见「默认频道」），故 `general` 实际始终走完整 ttl，不受裁剪。

控制帧（`count`/`rename`/`read`/`ident`/`file-meta`/`file-part`/`file-request`）及频道广播（`channel-announce`/`channel-interest`）不进入该裁剪，维持现有全量转发。

### 默认频道订阅
- 每个节点开机即默认「关注 `general`」。因此所有节点在 `interest` 表里对 `general` 都标记兴趣，`general` 频道消息达成全量可达，保证「开箱即正常聊天」的行为不回退。

## 接口改动

- `src/message.js`：
  - 导出 `DEFAULT_CHANNEL`、`normalizeChannel(m)`、`isValidChannel(ch)`。
  - 新增 `isValidChannelAnnounceBroadcast(m)`、`isValidChannelInterestBroadcast(m)`。
  - 放宽既有校验器：`channel` 可选且合法。
- `src/relay.js`：
  - 新增 `interest` 表、`interest` 相关老化/清理；新增 `channelInterestOf` 判定。
  - `incoming` 转发分支对普通 chat 消息按 `interest` + `PROBE_TTL` 分流。
  - `createRelay` 新增回调 `onChannelAnnounce`、`onChannelInterest`。
- `src/node.js`：
  - 启动时维护「本节点关注的频道集」`localChannels`（默认含 `general`）。
  - 周期广播 `channel-interest`（节奏同 `broadcastPresence`/`pushOnline`）。
  - 收到 `channel-announce` → 记入 `knownChannels`，并在 `channel-announce` 缓存给浏览器推送频道列表。
  - 转发 `chat` 时给消息带当前频道（来自当前浏览器/当前浏览器连接，见 UI 节）。
  - 浏览器 `chat`：根据当前频道打 `channel`；浏览器收到 `chat` 时按其频道分派。
- 前端（`public/`）：频道栏、当前频道状态、列表、切换、按频道渲染与历史。

## 历史与本地消费

- `history`：按 channel 过滤读取（`history.list(channel)`）。旧消息（无 channel）视为 `general`。
- `forwardToBrowser`：读取 `normalizeChannel(m.channel)`，把带频道的 `chat` 推给浏览器；浏览器端按频道渲染（节 UI）。

## 边界 / 错误处理

- **新频道**：`channel-announce` 让全网列表更新；频道消息在兴趣未确认前走探测，被关注的邻居随即建立兴趣。探索期短暂、覆盖不丢。
- **多跳未兴趣链**：邻居自己无兴趣但下游有 → 由于对不信邻居仍发 `PROBE_TTL` 探测，下游真实订阅者仍可达（代价：保留少量冗余，同 #4 语义，勿当硬 2 跳真实裁剪）。
- **默认频道**：`general` 恒 `interest` → 完整转发，保证开箱可用。
- **表增长**：`interest` 时间戳老化 + 上限清理（对齐 `heat`/`seen`）。
- **与既有 heat 无关**：heat 是发送者级传输优化，`interest` 是频道语义裁剪；两者共存互不干扰。

## 测试计划（预计 relay ~17 → +6，整体 67 → ~73+）

1. `src/message.test.js`：`normalizeChannel`（缺省→general、非法→general、合法保留）、`isValidChannel`（空/超长/非法字符拒绝）、两个新 kind 校验器。
2. `src/relay.test.js`（mock 多邻居）：
   - 兴趣邻居收到该频道消息（完整 ttl）。
   - 非兴趣邻居收到 `PROBE_TTL` 低 ttl 变体。
   - `general` 邻居默认完整 ttl（默认订阅）。
   - 控制帧/频道广播不进裁剪（全量）。
3. `node.integration.test.js` 双节点：频道消息跨节点互通、默认 `general` 行为不回归。

## 文件清单

- `src/message.js`（+channel 模型/校验/常量）
- `src/message.test.js`（+channel 单测）
- `src/relay.js`（interest 表 / 转发分流 / 新回调）
- `src/relay.test.js`（频道路由单测）
- `src/node.js`（localChannels、interest/announce 广播、chat 带 channel、history 过滤）
- `public/index.html` / `public/client.js` / `public/style.css`（频道栏 + 按频道渲染）
- `node.integration.test.js`（频道互通集成）
- 本文档引述设计留底

## 范围边界

- 不引入新依赖；不重写既有 heat 路由；不改 node↔node 加密协议。
- 本次不做权限/密码房间、不做频道 leave 之后的消息删除（仅隔离 semantics）。
- 文件消息（`file-meta`/`file-part`/`file-request`）在**路由层仍按控制帧全量洪泛**（不限频道，保证分片可跨频道送达）；浏览器**显示层**给文件消息也带上其所属 `channel`（发送方打标、接收方按当前频道过滤显示）。即：文件时分频带消费，仍不分频道路由。