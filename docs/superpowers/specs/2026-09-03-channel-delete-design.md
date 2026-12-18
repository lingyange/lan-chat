# 频道删除（全员同意）设计

日期：2026-09-03

## 背景与目标

除 general 外，其他频道都支持删除。删除前需在群内广播通知即将删除，需「全员同意」后频道自动删除。

## 澄清结论（已与用户确认）

1. 「全员同意」= **只需当前在线且订阅该频道者全票**；离线/掉线者自动弃权，删除后其上线的本地频道择机清理。
2. 投票主体 = **按节点/人一票**（同一节点多个浏览器标签只算一票）。
3. 采用**固定超时**：删提出后收集固定时长（15s）内在线者全票则删；超时未全票则不删（取消）。
4. 在线端**立即删除**本地频道与聊天记录；离线端下次上线收到 done 时择机清理。
5. 不设「拒绝」消息：不同意=不点同意，靠全票达不到→超时取消。
6. 删除协同方式 =**方案 A：发起人快照投票清单 + 全票**，保证各节点对「是否全票」得出一致结论。

## 现有架构关键事实

- 广播路由：`relay.js` 中 `msg.kind === undefined` 的「聊天类」按频道兴趣路由（general 总是转发，其余需邻居订阅）；而 `kind` 非 undefined 的「控制类」（channel-announce/interest/presence/read/ident/file-*）走**无条件泛洪**（relay.js:130-131，发往所有邻居，防环+TTL）。
- relay 内部有 `interest` Map(channel → neighborId → ts)，30s TTL，由 channel-interest 广播维护（relay.js:47-62），当前仅用于路由、未对外暴露。
- `history.js` 按频道存消息，`list(channel)` 过滤；现有 `removeByFileIds` 但**无按频道整清能力**，需新增 `removeByChannel`。
- 浏览器侧 `client.js` 有 `knownChannels`/`currentChannel`/`switchChannel`/`renderChannels`；节点经 `channel-announce`/`channel-interest` 维护 knownChannels。
- 新增控制类广播需同步接入 `message.js` 校验、`relay.js` 分发表、`node.js` 的 `connectPeer` onmessage 与 wss 浏览器入口的帧校验。

## 方案

### 1. 消息协议

新增 3 个广播 kind，全部走**无条件泛洪**，确保所有知道该频道的节点（含未订阅者）都能收到删除结果。

- `channel-delete-propose`（发起删除提议）
  `{ type:'broadcast', kind:'channel-delete-propose', id:reqId(UUID), src:发起节点id, channel, voters:[nodeId...], ts, ttl, path }`
  `voters` = 发起时的在线订阅者快照（含发起节点自身）。
- `channel-delete-agree`（某节点同意）
  `{ ..., kind:'channel-delete-agree', id, src:同意节点id, channel, reqId, ts, ttl, path }`
  每 `reqId` 每节点只投一票（同节点多浏览器聚合为一次）。
- `channel-delete-done`（达成全票后的提交广播）
  `{ ..., kind:'channel-delete-done', id, src, channel, reqId, ts, ttl, path }`
  任一节点收到它即对其本地执行删除（幂等），用于补偿消息丢失/掉线后再同步。

约束：`channel` 合法且 ≠ general；`voters` 为非空数组、成员为非空 nodeId 字符串；src/id/reqId 非空；ts/ttl 整数；path 数组。

### 2. 节点端删除协同（node.js）

维护 `pendingDeletes`：Map(reqId → { channel, voters:Set, agrees:Set, timer })。

- **收到 propose**：校验（channel 合法且≠general、src∈voters、reqId 未见）→ 记录 pending、timer(15s)→ 把 `channel-delete-invite` 帧发给**本节点订阅该频道的浏览器**；发起人自己的浏览器点同意后进入收集。
- **收到 agree**：reqId 有 pending 且 src∈voters → `agrees.add(src)`；当 `agrees ⊇ voters` → `commitDelete(reqId)`。
- **收到 done**：若本地有该 reqId pending → commitDelete（补偿）；若未记录但频道仍存在 → 直接幂等删除该频道。
- **timeout**：到点未全票 → 删 pending，向本频道浏览器发 `channel-delete-cancelled`，频道保留。
- **commitDelete(reqId)**：清 pending/timer → 广播 `channel-delete-done` → 从 `knownChannels`/`localChannels` 移除 → `history.removeByChannel(channel)` → 把当前正停在该频道的浏览器踢回 general 并发 `channel-deleted` → 向所有浏览器刷新频道列表。

**voters 快照**：relay.js 新增 `channelSubscribers(channel)`，返回 interest map 中该频道的邻居 id 数组（复用现有 interest 跟踪）。发起时 `voters = [selfId, ...channelSubscribers(channel)]` 去重。

**接入点汇总**：`message.js` 新增三个校验函数；`relay.js` 在 `incoming` 分发表加三个 kind 分支并新增 `channelSubscribers`；`createRelay` 新增 onChannelDeletePropose/Agree/Done 三回调；`node.js` 的 `connectPeer` onmessage 与 wss 浏览器入口加这三个 kind 的合法帧校验。

### 3. 浏览器端 UI（client.js）

频道列表中每个非 general 频道项增加「删除」入口（小 ✕）。

- **发起删除**：点删除 → 确认框「删除频道 #ch？将通知所有在线成员并需全员同意」[继续/取消]。确认后发 `channel-delete-propose`，本地把该频道标为「待删除，等待同意」。
- **收到邀请**：收到 `channel-delete-invite` → 横幅/模态「「某昵称」提议删除频道 #ch，是否同意？」[同意/忽略]。点同意发 `channel-delete-agree`（每节点一票，同节点多浏览器只发一次）；点忽略=不发任何消息（等超时全网取消）。
- **被删**：收到 `channel-deleted` 且 `currentChannel === 被删频道` → 自动切回 general，频道从列表移除，toast「频道 #ch 已删除」。
- **取消**：收到 `channel-delete-cancelled` → 移除「等待同意」标记、关闭邀请，toast「删除未获全票，已取消」。

浏览器端不自行改 knownChannels，以节点下发的 `channel-deleted` 为权威。

### 4. 校验 / 边界 / 测试

新增 message.js 校验（仿 `isValidChannelAnnounceBroadcast` 风格，字段全齐 + path 数组）：
- `isValidChannelDeleteProposeBroadcast`：kind、channel 合法且≠general、src、id、`voters` 非空数组且全为非空字符串、ts/ttl、path。
- `isValidChannelDeleteAgreeBroadcast`：channel 合法≠general、src、id、reqId、ts/ttl/path。
- `isValidChannelDeleteDoneBroadcast`：同上。

边界与竞态：
- 无条件泛洪保证到达所有知道频道的节点。
- voters 快照可能带上「刚离开频道仍处 interest TTL」的节点 → 它不点同意 → 全票达不到 → 超时取消。这是最终一致性下的一致行为，非 bug。
- 同频道并发多次删除提议：以 `reqId` 区分，各自独立 pending；先全票者先删，余者收到 done 后清理该 reqId不再重复删除；done 幂等 → 最终收敛为「已删」。
- 发起节点也在 voters，其浏览器须点同意否则全票也达不到。
- 节点刷新/重启：pending 丢，但收到 done 仍幂等清理；已广播 propose 无响应则超时取消。
- 罕见边界（明确接受）：done 无 reqId 匹配时仍按频道名幂等删除。若某频道被删后、恰好又有人重建同名字频道，一条旧 done 可能误删新频道。因频道名无版本号、概率低，且本工具为最终一致性聊天室，判定可接受、不做频道版本化。

测试（node --test）：
- message.test.js：三个 kind 的合法/非法用例（channel=general 反例、voters 空/含空串反例、缺字段反例）。
- relay.test.js：三个 kind 按无条件泛洪转发（不与频道兴趣路由混淆）。
- history.test.js：`removeByChannel` 只清该频道并持久化。
- node.integration.test.js：双节点全票删除端到端（A 提议 → B 同意 → 双端 channel-deleted、knownChannels 去 ch、history 清空、done 补偿到达）；及一个超时取消用例（同意不足、到 timer 未全票、双端保留频道且不删除）。

## 合规约束

- 不加代码注释、不加依赖、不改 package.json。
- 改完 `node --check` + `npm test` 全绿。

## 不做的事（YAGNI）

- 不引入「拒绝/否决」消息。
- 不实现绝对一致（离线者必须删）的强制收敛。
- 不改 general 默认频道。
- 不重构 relay 泛洪/兴趣的核心路由机制，仅新增可读只读接口 `channelSubscribers`。