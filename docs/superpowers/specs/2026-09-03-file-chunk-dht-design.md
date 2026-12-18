# 文件块级去重/消泛洪 + 续传（DHT-style chunk pull）设计

## 目标
文件分片在 mesh 下从「全部泛洪」改为「按需拉取」，并支持断点续传：
1. **消泛洪**：`file-part` 不再广播给所有节点，只发给真正需要的节点。
2. **分片索引持久化**：节点本地记录「某 fileId 已收到哪些分片」，重启/断线后再遇同文件，只补缺块，不重传整个文件。
3. 块级去重：依赖 relay 现有有界 LRU（特性2），不新增路由/DHT 表。

## 原则与边界
- 复用现有 `file-request`/`file-part`/`file-store`/`sendDirectPeer` 机制，不新造帧 kind，不引入第三层路由。
- 不加依赖、不改 package.json、不加代码注释。
- 当前浏览器直传大文件：浏览器把每块发给本机源节点（sourceParts + persistSourceFile），由源节点应答 `file-request`。多源/接力天然成立（任何有块的节点都以 `sourceParts` 应答）。
- 不做 k-跳寻址/路由表、多 Tab、上传窗口重传的原生 file API 抽象。

## 机制

### 1. file-part 不再泛洪（去重/消泛洪）
- 浏览器上传 `file-meta`（仍 relay.incoming 广播，全网知道文件存在）与 `file-part`（源节点存到 `sourceParts` 并 `persistSourceFile`，但**不再 `relay.incoming`**，即不下发到邻居）。
- 邻居节点因 `file-meta` 知道文件 → 按缺失补块发起 `file-request`(relay 泛洪到全网) → 任何 `sourceParts` 有对应块的节点用 `sendDirectPeer({id:m.src}, filePart)` 直联回包（不走 relay 泛洪）。

### 2. 分片索引持久化（续传）
- `fileStore` 扩展：`saveIndex(fileId, {chunks,received:idx[], name,mime,size,channel})` 与 `readIndex(fileId)`，序列化到 `dataDir/files/file-{fileId}.parts.json`。
- 节点在以下场景更新索引：(a) 收到 `file-part`（无论来自浏览器上传还是对端补块）；(b) `resendMissing` 已完成。
- 事件驱动续传：
  - `onFileMeta(m)`（收到 file-meta）：若 `fileStore.has(fileId)`（文件已完整保存）→ 忽略；否则根据 `readIndex` 的 `received[]`，与 `m.chunks` 对比算出 `missing`，若非空且已持久化（簇已存在索引）→ 自动广播 `file-request {fileId, missing}` 拉缺块。
  - 重启节点后再遇同一 `file-meta`（全网重广播）→ 依索引只拉缺块。
- `dispatcher.part` 组装完成（readyCb）后：`fileStore.save` 且删除分片索引（文件已完整）。

### 3. 应答发送 Direct（不走 relay 泛洪）
- `resendMissing(m)` 改为对每个 `idx`：`sendDirectPeer({id:m.src}, {kind:"file-part", fileId, idx, payload})`（m.src = 请求方节点 id）。

### 4. relay 顺序/边界
- `onFilePart(m)`（对端/浏览器补块落到 `dispatcher.part`）仍需把块写入 `sourceParts`（sourceParts.set(fileId)[idx]=base64decode）+ 更新持久化索引（为他人可 served 与断点）。这块的写入是**本节点**行为，不影响泛洪。
- `readyCb`（完整保存）时 `fileStore.save` + 清索引 + 广播浏览器 `type:"file"` 保持一致。

## 影响范围
- `src/file.store.js`：新增 saveIndex/readIndex/hasParts 等分片清单读写。
- `src/file.dispatcher.js`：`meta/part` 增加对持久索引的同步（或由 node.js 在 onFileMeta/onFilePart 里负责落盘，不变 dispatcher API——采用后者，node 层调用 fileStore 索引）。
- `src/node.js`：
  - 服务器入向 `file-part` 分支去掉 `relay.incoming(m)`（不再泛洪）；仍 `sourceParts` 存。
  - `onFileMeta`：收到 file-meta 时若本地索引不完整且缺块存在 → 自动 `file-request`。
  - `onFilePart`：写入 sourceParts + 更新持久索引。
  - `resendMissing`：改 `sendDirectPeer` 直应答。
  - 完成文件保存时清索引。
- 测试：`src/file.transfer.test.js`（或新增独立）补充断言：
  - 文件分片在「源→收件器」不再通过 relay 泛洪：构造两个节点，源节点浏览器发 file-meta+全部 file-part，验证收件器经 file-request 补齐完整文件；（兼容现有 file transfer 集成用例）。
  - 续传：源发一部分块 → 收件器记索引 → 模拟「重启」（或发残留 file-meta）→ 只请求 `file-request` 带 missing，源只回未收的块 → 文件完整。
- 现有 `node.integration.test.js` 文件传输用例需适配（file-part 不再泛涌，改用按需拉）。可能需改为「浏览器 A 上传 → A/上游 file-meta → 等 B 先 file-request → 源回包 → B 收到」。

## 明确不做（Out of scope）
- 不做 DHT 路由表 / k- 跳寻址。
- 不做完全点对点 lookup 传递。
- 不做浏览器级断点续传 UI（进度已存在）的交互改动。
- 不降低最大文件大小限制策略（仍 50MB）。