# Relay 去重内存有界化（Bounded LRU id Dedup）设计

## 目标
解决 relay 当前去重结构的两个问题：
1. **无界内存**：单个全局 `seen` Set 可无限增长（上限仅靠 `maxSeen=20000` 全清兜底）。
2. **全清重置洞**：`seen` 满 20000 时整表清空，会在一段窗口内把已广播过的帧当作「新消息」再次分发/落库，造成重复。

## 原则

- **正确性不变**：去重仍以消息的**唯一 `id`**（`${nodeId}:${seq}:${hex}`，`makeId` 生成）为准。id 相同即同一帧，只处理/泛洪一次。
- **不引入水印丢包**：现有 `makeId` 的 seq 是「全局节点计数器」，同一 src 不同频道交错占用，mesh 多路径下可能乱序到达；不能用 `seq ≤ watermark` 直接丢弃（会永久丢消息）。**这是被否决的方案，明确不采用。**
- **绝不舍弃合法消息**：任何同 id 之外的消息都必须转发到底。

## 方案：按 src 分片的有界 LRU seen

用 `Map<src, LRU<id>>` 取代单一 `Set`，并在每源内部做有界 LRU（插入新 id、把命中的旧 id 移到最近端、超过容量淘汰最旧）。

等价实现（不改排序也可）：`Map<src, { head: Map<id, ts>, ... }>`，但为可测与简单，用「数组 + 编序」更直观。不过为兼顾 O(N) 敲击，纳入改进的最近淘汰（LRU）用 O(1) 双链或有序 Map（插入序即 LRU 序）。实现细节见下方。

### 数据结构

- `srcSeen: Map<src, Map<id, null>>`：外键为 src（nodeId/浏览器 clientId），值为按「插入序」排序的 `Map`（Map 保持插入序，插入即最近，`map.keys().next()` 即最旧），天然实现 LRU。
- 淘汰阈值（双上界，均为常量）：
  - `MAX_PER_SRC = 1000`：每源最多记住最近 1000 条已见 id，超则逐源淘汰最旧。
  - `MAX_TOTAL = 20000`：所有源累计 id 上限，超则整体淘汰「最旧活跃源」（按该源最近一次插入时间），保证内存上界恒定。
- `track(id)`：解析 `src`（取 id 的 `:` 前段），取出该源 Map；命中→false（重复）；否则新插尾、超 `MAX_PER_SRC` 删该源最旧、超 `MAX_TOTAL` 淘汰最旧活跃源；返回 true。

### 为何 src 分片足够

- 去重判断只对「同源重复」有意义：不同 `src` 的 id 前缀不同，本就不会重复。
- 每源仅记住最近 N 条，已处理过的陈旧 id 自然淘汰；不会把很久以前的重复当新（只要该源很久没再发，等价于原有语义）。
- 节点整网规模变大时内存随「活跃源」增长而非随总量，符合「内存有界、可收敛」。

### 保留 TTL/path 防环

本设计**不改变**既有的 `path.includes(selfId) || ttl<=0` 泛洪与 `PROBE_TTL` 机制。去重与防环正交：去重管重复，path/TTL 管环路与 TTL 生命周期。

## 策略要点（兼容现有测试）

`track(id)` — 保持返回布尔、仅依赖 `typeof id`。变化点仅在内部存储结构，接口与 relay.incoming 不变。

## 影响范围

- `src/relay.js`：仅替换「去重数据结构」段（`seen`→`srcSeen` per-source LRU），`incoming` 逻辑不变。
- 测试：`src/relay.test.js` 新增/调整对去重行为的断言（重复 id 只处理一次；跨源 id 互不影响；LRU 容量达上限淘汰最旧后可再次接受同一 id 的新帧）。

## 参考

- `src/message.js:22 makeId` → `${nodeId}:${seq}:${hex}`（seq 全局计数器）。
- `src/relay.js` 现 `seen/track/maxSeen`。

## 明确不做（Out of scope）

- 不引入 seq 水印去重（已否决）。
- 不改变 path/TTL/PROBE 机制。
- 不新增依赖、不改 package.json。

<dcp-message-id>m0169</dcp-message-id>