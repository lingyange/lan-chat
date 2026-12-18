# 单调游标去重（入口加速）设计

> 对应创新方案 v2 的**方向 2**。本 spec 将方向 2 从「待执行」落地为可实现的详细设计。实现范围仅方向 2，不涉及其余方向。

## 目标
在 relay 现有「按源分桶有界 LRU(id) 去重」之上，增加一个**每源单调游标（高水标记 + 小窗口）入口加速**，让「同源相同/陈旧的帧」在尚未进入 LRU 记账前就被识别并丢弃，从而在**零正确性损失**前提下进一步降低重复帧的中继与 LRU 振荡。

## 核心发现（决定实现方式）
- `makeId(nodeId)` 已生成 `"${nodeId}:${seq}:${hex}"`（`src/message.js:22-24`），其中 `seq` 为**每节点全局单调计数器**（`nextSeq` 闭包变量，非 per-kind），同一节点所有地址的 seq 严格互异。
- relay 已有 `srcOf(id)` 提取第 1 段 node 前缀（`src/relay.js:18-21`）。
- 因此**无需新增 `seq` 协议字段**，只需从 id 第 2 段解析出 per-node 单调 seq 即可当作游标。

## 原则与边界
- **不改 dispatch、ttl/path、重传/重试语义**。方向 2 仅作为入口快速丢弃的「加速器」，LRU 保持权威。
- 不做序列号否认/重传、不做严格乱序丢弃——mesh 广播不保证严格到序，任何会误丢「窗口内晚到合法帧」的方案都不可接受。
- 不加第三方依赖、不改 package.json、不加代码注释、不新增协议字段到 message 校验器。
- 只改动 `src/relay.js`，并在 `src/message.js` 提供可复用的 id→seq 解析辅助。

## 机制

### 1. 解析 id 内嵌 seq
在 `src/message.js` 新增导出 `parseSeqFromId(id)`：
- 入参：`id` 字符串。
- 规则：若匹配 `/^.*?:(\d+):.+$/`（至少 3 段，第 2 段为十进制整数），返回该整数；否则返回 `null`。
- 说明：`file:*…` 等非 `nodeId:seq:hex` 形态的 `id`（如 relay 内以 `"file:"+fileId+":"+idx` 构造的应答帧 id）返回 `null`，跳过游标，走原 LRU。

### 2. relay 入口前置游标（`incoming` 内、`track()` 之前）
对每个入站帧：
1. `const seq = parseSeqFromId(msg.id)`。
2. 若 `seq == null` → 跳过游标检查，直接进入原有 `track()` 去重。
3. 否则：
   - `src = srcOf(msg.id)`（复用现有）。
   - 取该源桶 `bucket`（无则初始化为含 `{ ids: Map, last, high: 0, winSet: Set }`；沿用现有 `srcSeen` 结构扩展字段）。
   - **丢弃判定**（命中任意即 `return`，不再 route/dispatch）：
     - `bucket.winSet.has(seq)` —— 窗口内已收到过该 seq（同源重复）。
     - `bucket.high - seq >= WIN_MAX`（即 `seq <= bucket.high - W`）→ 该 seq 比高水标记退出了滑动窗口，视为与 LRU 已淘汰者等价（stale 重复）。
   - **接受**：
     - `bucket.winSet.add(seq)`。
     - `if (seq > bucket.high) bucket.high = seq;`
     - 清理窗口：从 `winSet` 移除所有 `seq'` 满足 `seq' <= bucket.high - W`（使 `winSet` 恒 ≤ W）。
     - 继续走现有 `track() `（LRU）与后续 dispatch/转发逻辑，行为不变。
4. 窗口宽 `win` 可经 `createRelay({ cursor: { win } })` 注入，默认 `win=64`，便于测试注入小窗口。

## 状态结构与内存
- 复用 `srcSeen` Map；每源桶 `{ ids, last, high, winSet }` 中 `winSet` 为有界 `Set`（容量 ≤ `win`=64），`high` 为单整数。
- 源桶总数仍受现有 `maxTotal/maxPerSrc` LRU 淘汰约束（`evictOldestSource` 同步回收该桶的 `winSet/high`）。
- 每个源桶的 `winSet` 上界显式恒 ≤ `win`，内存开销每源 O(win)，可忽略。

## 正确性论证（为何不失真）
- **seq 唯一**：makeId 的每 node 全局单调计数 → 同源新合法帧 seq 必然不同，命中 `winSet` 的一定是同源旧帧。
- **窗口兜底乱序**：晚到但 seq 落在 `( high - W, high ]` 的合法帧仍未被淘汰（`seq > high-W`）→ 不被丢弃，正常经 LRU 保留。只有 `seq <= high - W`（比最新还退 W 之外）才丢——这与现有 LRU 把早于淘汰窗口的 id 视为去重等价，不引入额外消息丢失。
- **winSet 命中仅是近似**：仅用于快速入口丢弃；即便某帧因同源高频被标 stale 而过早未命中 winSet，它仍会落到 LRU 处理，正确性始终由 LRU 兜底。

## 影响范围
- `src/message.js`：新增导出 `parseSeqFromId(id)`（无副作用，含基础单测）。
- `src/relay.js`：`createRelay` 可选参数 `cursor`（默认 `{ win: 64 }`）；`srcSeen` 桶扩展 `high/winSet`；`incoming` 增加入口游标快速丢弃路径。
- 测试：`src/message.test.js` 增加 `parseSeqFromId` 用例；`src/relay.test.js` 新增方向 2 的去重用例。

## 验收（relay.test.js）
1. **同源重复 seq 被丢**：同一 src 发两条 `seq` 相同的帧，第二条不进 `forwardToBrowser`/回调。
2. **窗口内晚到合法**：两条不同 seq（如 100 与 101），后到的在 `(high-W, high]` 内不被误弃。
3. **退窗 stale 被丢**：设置小 `win` 注入（如 `win: 3`），先到 seq=10，再 seq=1（`10-1>=3`）→ seq=1 被丢弃。
4. **不同源独立**：srcA 的窗口变化（high/winSet 更新）不影响 srcB 的已见窗口与丢弃判定。
5. **无 seq 帧跳过**：`id` 形如 `file:…`（无第二段数字）→ 不由游标处理，走 LRU 正常接收。
6. 全量 `npm test` 113+ 全绿，无回归。

## 明确不做（Out of scope）
- 不做序列否认/重传、不做严格乱序区；不为本方向新增任何进程间协议字段。
- 不改 `dispatch`/`ttl`/`path`/`relay` 回调签名与行为。
- 不退役现有 LRU（它是正确性兜底）。