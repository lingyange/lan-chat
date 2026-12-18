# 单一精简配置即聊（Auto-Join Config Bootstrap）设计

日期：2026-09-02

## 背景与目标

同事收到分享的项目后，运行 `start.sh` 即可自动加入局域网聊天室，无需手动编辑配置文件。

**需求（用户原文摘要）**：点击 start.sh → 自动搜索局域网在线同事 → 自动取唯一 id 写入配置文件 → 加入聊天。经澄清确认：

- 不需要"在线人员许可"，**自动加入**。
- id 采用**随机/基于主机名生成的唯一 id，回写本地 config**。
- 若默认端口被占用，**自动换一个空闲端口**。
- 核心成功标准：只导入一个精简配置文件即可开聊。

## 现有架构（关键事实）

- 局域网自动发现已存在：`src/discovery.js` 的 `createDiscovery({nodeId,nick,port,onPeer})` 用 UDP 组播（`239.255.42.12`）周期性广播 `{kind:'announce',nodeId,nick,port}`；收到来自他人的 announce 且 nodeId≠自己时，去重后回调 `onPeer({nodeId,host,port,nick})`。
- `node.js`（255-267 行）已接入 discovery：遇新 announce 自动 `neighbors.push + connectPeer`，即**自动建连**。
- `connectPeer`（229-254 行）用 `new WebSocket('ws://host:port')`，带重连。
- 节点间消息用共享 AES-256-GCM 密钥（`crypto.key`）加密；加密仅用于 node↔node，浏览器侧明文。
- **当前唯一的启动障碍**：`src/config.js` 的 `loadConfig`（5 行）要求 config **必须含 self 且 peers 非空**，否则抛错。新同事拿到极简配置无法启动。

## 结论

用户所提"公告新 id / 许可 / 更新所有已许可人员配置文件"在现有架构下**不需要**：连接靠 UDP 组播自发现 + 共享 crypto.key 自动建立，无需写任何其他节点的 config。核心工作是为"精简配置"增加一条首次启动自举引导路径。

## 方案

采用**方案 A：新增"极简引导"（first-boot bootstrap）**——保持现有多节点 config 机制完全不动，新增"首次启动自举"路径。开聊只需要一个只含 `crypto.key` 的配置文件。

### 1. 精简配置文件与自举判定

新增 `config/nodes.min.json`（随项目分享给同事）：

```json
{}
```

`src/config.js` 新增 `isBootstrapConfig(cfg)`：当 `!cfg.self || !Array.isArray(cfg.peers) || cfg.peers.length === 0` 时返回 true。

`loadConfig` 行为调整：满足自举条件时**不再抛错**，改为返回时标注 `cfg._bootstrap = true`；完整 config 行为不变。

### 2. 启动引导（生成唯一 id + 探测空闲端口 + 回写）

在 `node.js` 的 `startNode` 中，当 `cfg._bootstrap` 为 true 时进入引导：

1. **生成唯一 id**：取本机 `os.hostname()`，做 SHA-256，取前 6 位十六进制，拼成 `cs-<hex6>`（如同一机器 `cs-a1b2c3`）。同一台机器每次固定同一 id，不同机器几乎必不同。
2. **探测空闲端口**：自 `self.port || 3000` 起，用 `node:net` `createServer().listen(port)` 试探；被占用则 `port+1` 重试，直到找到一个可监听的端口。
3. **回写 config**：把 `self = { id, host:'0.0.0.0', port: 空闲端口 }` 写回原配置文件，保留其余字段（如 crypto.key 不动）。仅回写一次（幂等），后续启动读到完整 self，不再触发 `_bootstrap`。

### 3. 发现与建连（复用现有能力）

- 空 peers 时 `neighbors` 为空，discovery `onPeer` 遇新 announce 自动 `neighbors.push + connectPeer`，为现成路径，`node.js` 无需改动。
- 自举节点的 discovery `port` 用探测到的空闲端口；完整 config 节点照旧用自己的 `self.port`。
- 探测到空闲端口即实际监听端口，二者同一值，避免 announce 端口连不上。极端竞态由 UDP + 现有 WS 重连兜底。

### 4. start.sh 适配 + 错误处理 + 测试

`start.sh` 适配：现节点列出块（start.sh 13-19 行）依赖 `self` 读取——极简 config 无 `self`，会列出 0 行导致一个节点都不启动。因此需检测极简 config：此时以"引导模式"启动一个无参节点（`node src/node.js`，由 node 端自举回写 self 并打印新自举出的 self），随后照常提示昵称并启动；完整 config 走原逻辑。

竞争说明：两个 (或多个) 同事是否同时自举互不影响——各自生成独立 id、探测独立空闲端口，discovery 会自动互相发现并建连，无需协调锁。

错误处理：
- 生成 id / 写 config 失败：明确报错并停止。
- 空闲端口探测彻底失败（全部占用）：报错退出。
- 两个同时自举各自独立 id + 独立端口，不冲突；discovery 自动互相发现。

测试（遵循项目 `node --test` + 现有测试风格）：
- `config.js`：`isBootstrapConfig` 对 空self / 空peers / 完整 三态返回值；`loadConfig` 空配置不再抛错而标 `_bootstrap`。
- 空闲端口探测：端口被占用时返回其他端口。
- id 生成：同主机名稳定、格式 `cs-<hex6>`。
- 回写：写后文件含新 self，crypto 保留。

## 合规约束（协作规则）

- 不加代码注释。
- 不新增依赖、不改 package.json。
- 改完必须 `node --check` + `npm test` 全绿。

## 不做的事（明确排除 / YAGNI）

- 不解析或写入其他任何同事的配置文件。
- 不引入"许可 / 审批"流程。
- 不重构 `discovery.js` / `relay.js` / 加密链路。
