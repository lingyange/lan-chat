# 设计规格：自动发现 + 文件传输

日期：2026-09-01
状态：已批准

## 背景与目标

在现有"无中心 P2P 局域网聊天室"（node↔node WS 网格 + relay 广播去重防环）基础上，落地两个可立即使用且契合现有架构的功能：

1. **组播自动发现**（A1）：节点通过 UDP 组播自动发现同网段未配置节点并自动加入，解决"同事互相看不到、手动改 `config/nodes.json` 麻烦"的核心痛点。
2. **WS 分片文件传输**（B1）：基于现有 relay/flooding 广播发送 ≤50MB 文件，零新增端口、复用去重防环。

两个功能均为**轻量、零外部依赖**（仅用 Node 内置 `dgram`），契合"无中心"设计哲学。

## 范围

- 新增 `src/discovery.js`（UDP 组播发现，纯 Node `dgram`）
- 新增 `src/filetransfer.js`（分片/重组纯逻辑，便于单测）
- 扩展 `src/message.js`（新校验器 + fileId）
- 扩展 `src/relay.js`（file-meta / file-part / file-request / peer-hello 路由）
- 接线 `src/node.js`（发现装配、文件重组、重传、浏览器推送）
- 前端 `public/client.js` / `index.html` / `style.css`（📎 选文件、分片发送、进度条、下载气泡）

## 非目标（明确不做）

- 不做 IPv6 组播
- 不做 HTTP 直连/B2 大文件直传（后续）
- 不做已发现节点写回 `config/` 持久化
- 不做断点/离线队列

## 1. 自动发现（src/discovery.js）

- 组播地址 `239.255.42.12`，端口复用所配节点端口（默认 3000），仅 IPv4。
- 每 3s 广播一次 JSON（明文）：
  ```json
  { "kind": "announce", "nodeId": "c-2999", "nick": "余小杭", "port": 3000 }
  ```
- 监听组播：收到 `announce` 且 `nodeId !== 自己` 且未在 `neighbors` → 视为**动态邻居**，回调 `onPeer({ nodeId, host(组播来源IP), port, nick })`。
- 动态邻居**不进配置文件**，与本机 config peers（静态邻居）**共存**。
- 接口：`createDiscovery({ nodeId, nick, port, multicastAddr, onPeer })`，返回 `{ close() }`。
- 收不到组播（Wi-Fi 隔离/路由限制）时 fallback 手配 `config/nodes.json` 不变。

## 2. 文件传输（B1）

### 消息类型（复用 `type:"broadcast"` + `kind`，走现有 relay）

- **meta**：`kind:"file-meta"`
  ```json
  { "type":"broadcast", "kind":"file-meta", "id", "fileId", "name", "size", "mime",
    "chunks", "srcNick", "ts", "ttl", "path" }
  ```
  仅告知存在，不携带本体。`id = makeId(nodeId)`（每个 meta 独一无二，避免被 seen 误去重）。
- **part**：`kind:"file-part"`
  ```js
  { "type":"broadcast", "kind":"file-part", "id", "src", "fileId", "idx", "payload",
    "ts", "ttl", "path" }
  ```
  - `payload`：分片内容 **base64**。
  - `id = "file:"+fileId+":"+idx` → 复用现有 `relay.seen` 天然按片去重，无需新机制。
  - 分片大小由客户端切好；节点只转发与重组。
- **重传请求**：`kind:"file-request"`
  ```js
  { "type":"broadcast", "kind":"file-request", "id", "fileId", "missing": [idx,...], "ts", "ttl", "path" }
  ```
  接收节点检测缺片后向全网广播缺片索引，发送方重发这些片。

### 流转

1. 发送方浏览器选文件 → 读为 ArrayBuffer → 切成 **64KB** 片 → base64。
2. 浏览器先发 `file-meta`，再逐片依次 `ws.send(file-part)`。
3. 本机节点收到浏览器的 meta/part → 原样 `relay.incoming()` 转发全网。
4. 每帧节点：`onFilePart` 按 `fileId` 把 `payload` 解 base64 存到内存 Buffer 分区。
5. `onFilePart` 收齐 `chunks` 后，`reassemble` 出完整 `Buffer`；
   - 缺片 → 本节点发 `file-request`（带 missing）回源 → 发送方补发；**单文件重试 ≤ 3 次**，超限标记失败并 UI 报错（fail loud）。
6. 完整后节点 `sendBrowser({ type:"file", fileId, name, mime, data:ArrayBuffer, ... })` 推给浏览器 → 前端 `URL.createObjectURL` 渲染 `<a download>` 下载 + 进度条。

### 大小与确认

- 文件上限 **50MB**（客户端在选文件时即拒绝）。
- 前端切 **64KB** 分片。
- 节点重组仅存**内存**（≤50MB），不清盘 `data/`，隐私更优；节点退出即释放。

## 3. 模块接口

### src/message.js 新增
- `isValidFileMetaBroadcast(m)`，`isValidFilePartBroadcast(m)`，`isValidFileRequestBroadcast(m)`，`isValidPeerHelloBroadcast(m)`
- 复用 `makeId`；`fileId` 用 `makeId(nodeId)` 生成

### src/relay.js
- 新回调：`onFileMeta / onFilePart / onFileRequest`，按 `kind` 分发（对齐现有 count/rename/presence 分支）

### src/node.js 接线
- 初始化 `createDiscovery`，`onPeer` 动态加入 neighbors + 建立连接
- 浏览器 WS 处理 `file-meta/file-part/file-request`（经 `isValid*` 后 `relay.incoming`）
- 装配文件重组的 dispatcher：
  - `onFilePart` → store/拼接 → 齐 → sendBrowser(file)
  - `onFileMeta`记录
  - `onFileRequest` → 补发缺失片

### 前端
- `📎` 按钮 → `<input type="file">` → 分片发送 + 进度
- 接收：`type==="file"` → objectURL 下载链接

## 安全

- 白名单 MIME：文本/图片/PDF/zip 等常见类型才接受抓取到内存；其他立即丢弃并提示
- ≥50MB 客户端拒绝
- 重试≤3，超限 fail loud
- 分片在 node↔node 仍走现存 `encrypt`（crypto.key 配置存在即加密）；浏览器↔节点明文（现有设计）
- 组播明文仅为身份在场，不承载文件内容安全

## 测试

- `discovery.test.js`：两实例互发 → 互相 discover、滤掉自己
- `filetransfer.test.js`：slice/reassemble 往返、空文件、边界（整片/余片）、缺片检测
- `relay.test.js`：file-meta/part/request 分发
- `message.test.js`：新增校验器合法/非法
- `node.integration.test.js`：双节点真实发送 2KB + 131KB（跨 64KB 边界）→ 对端重组成功；缺片 → 触发重传

## 验收标准

1. `npm test` 全绿（原 34 + 新增用例）
2. 双节点：A 发文件到 B，B 前端能下载且字节一致（hash 相同）
3. 自动发现：不写 config，两个节点启动后能互相发现并入邻