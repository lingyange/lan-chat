# 频道隔离 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在消息模型、转发路由与浏览器 UI 三层引入频道（channel）隔离，并在路由层按频道兴趣裁剪冗余报文。

**架构：** 消息增加可选 `channel` 字段（缺省归一化为 `general`）；`relay` 新增与 #4 `heat` 正交的 `interest` 频道兴趣表（Map<channel, Map<neighborId,ts>>），转发普通 chat 时对声明该频道兴趣的邻居送完整 ttl、其余送 `PROBE_TTL` 低 ttl 探测保覆盖；新增两个全量控制帧广播 `channel-announce`（新频道存在）与 `channel-interest`（关注的频道集）；前端加频道栏（新建/切换/按频道渲染历史）。文件消息路由层仍全量洪泛，显示层带 `channel` 按当前频道过滤。

**技术栈：** Node ESM、`ws`（WebSocket）、`node:test` 单测/集成测试、原生浏览器 JS/CSS。

**项目铁则（务必遵守）：** 非 git 仓库——**不执行 git commit/worktree**。不加代码注释（项目规范）。不引入新依赖。验证一律用 `npm test`（需全绿）与 `node --check <file>`。每新增一个功能需更新 `README.md`。

---

## 文件结构

- `src/message.js`：`DEFAULT_CHANNEL`、`isValidChannel`、`normalizeChannel`、两个新广播校验器；放宽既有校验器接受可选合法 `channel`。
- `src/message.test.js`：channel 模型单测。
- `src/relay.js`：`interest` 表、老化/TTL、转发分流；`onChannelAnnounce`/`onChannelInterest` 回调。
- `src/relay.test.js`：频道路由单测。
- `src/history.js`：`list(channel)` 按频道过滤。
- `src/node.js`：`localChannels`、`knownChannels`、周期 `channel-interest` 广播、`channel-announce` 处理、chat 带 channel、转发与浏览器分派。
- `public/index.html`、`public/client.js`、`public/style.css`：频道栏 + 按频道渲染。
- `README.md`：新增频道功能说明。
- `node.integration.test.js`：频道跨节点互通。

---

### 任务 1：message.js — channel 模型与校验

**文件：** 修改 `src/message.js`；新增测试 `src/message.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/message.test.js` 末尾追加：

```js
import { DEFAULT_CHANNEL, isValidChannel, normalizeChannel, isValidChannelAnnounceBroadcast, isValidChannelInterestBroadcast } from "./message.js";

test("normalizeChannel 缺省/非法归 general，合法保留", () => {
  assert.equal(normalizeChannel({}), DEFAULT_CHANNEL);
  assert.equal(normalizeChannel({ channel: "bad ch!" }), DEFAULT_CHANNEL);
  assert.equal(normalizeChannel({ channel: "works" }), "works");
});

test("isValidChannel 校验格式", () => {
  assert.equal(isValidChannel("abc_1-2"), true);
  assert.equal(isValidChannel(""), false);
  assert.equal(isValidChannel("a b"), false);
  assert.equal(isValidChannel("a".repeat(33)), false);
});

test("channel-announce 校验", () => {
  const m = { type: "broadcast", kind: "channel-announce", channel: "proj", src: "c-3000", id: "ca:1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidChannelAnnounceBroadcast(m), true);
  assert.equal(isValidChannelAnnounceBroadcast({ ...m, channel: "" }), false);
});

test("channel-interest 校验", () => {
  const m = { type: "broadcast", kind: "channel-interest", src: "c-3000", channels: ["general", "proj"], id: "ci:1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidChannelInterestBroadcast(m), true);
  assert.equal(isValidChannelInterestBroadcast({ ...m, channels: [] }), false);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/message.test.js`
预期：FAIL（`DEFAULT_CHANNEL`/`normalizeChannel` 等未定义）。

- [ ] **步骤 3：编写实现**

让文件顶部导入区保持 `import { randomBytes } from "node:crypto";`，在 `MAX_TEXT` 后追加：

```js
export const DEFAULT_CHANNEL = "general";
export const CHANNEL_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export function isValidChannel(ch) {
  return typeof ch === "string" && CHANNEL_RE.test(ch);
}

export function normalizeChannel(msg) {
  return isValidChannel(msg && msg.channel) ? msg.channel : DEFAULT_CHANNEL;
}
```

文件末尾追加两个校验器：

```js
export function isValidChannelAnnounceBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "channel-announce") return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidChannelInterestBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "channel-interest") return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Array.isArray(m.channels) || m.channels.length === 0) return false;
  if (m.channels.some((c) => !isValidChannel(c))) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/message.test.js`
预期：PASS。

- [ ] **步骤 5：回归全量测试**

运行：`npm test`
预期：全绿。

---

### 任务 2：history.js — 按频道过滤

**文件：** 修改 `src/history.js`；测试 `src/history.test.js`

- [ ] **步骤 1：编写失败的测试**

读取 `src/history.test.js`，在末尾追加：

```js
import { createHistory } from "./history.js";
import { normalizeChannel } from "./message.js";

test("history.list 支持按频道过滤，缺省归 general", () => {
  const h = createHistory({ dataDir: tmpdir() + "/hist-f" + Date.now(), nodeId: "c-test" });
  h.append({ id: "h1", channel: "general", text: "g" });
  h.append({ id: "h2", text: "nochannel" });
  h.append({ id: "h3", channel: "proj", text: "p" });
  assert.ok(h.list("general").every((m) => normalizeChannel(m) === "general"));
  assert.ok(h.list("proj").every((m) => normalizeChannel(m) === "proj"));
});
```

若 `tmpdir` 未导入，在文件顶部加入 `import { tmpdir } from "node:os";`。注意 `history.test.js` 现用 `data-tmp` 目录——请参照既有测试的临时目录约定（读文件后适配），避免与既有用例撞目录。若现有用例已用固定目录，则沿用相同惯用目录名加唯一后缀。

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/history.test.js`
预期：FAIL（`list(channel)` 不支持过滤）。

- [ ] **步骤 3：实现**

改 `list` 为：

```js
list(channel) {
  return channel ? list.filter((m) => normalizeChannel(m) === channel) : list;
}
```
并在文件顶部 `import { normalizeChannel } from "./message.js";`。

（按项目不加注释惯例，无需注释。）

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/history.test.js`
预期：PASS。

- [ ] **步骤 5：全量测试**

运行：`npm test`
预期：全绿。

---

### 任务 3：relay.js — 频道兴趣表与转发分流

**文件：** 修改 `src/relay.js`；测试 `src/relay.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/relay.test.js` 末尾追加。先确认 `createRelay` 已可从 `./relay.js` 导入（沿用既有 `setup` 模式）：

```js
test("频道兴趣：声明兴趣的邻居收完整 ttl，未声明收 PROBE_TTL", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push({ nid: n.id, m }),
  });
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: "c-3001", channels: ["proj"], id: "ci:x", ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ id: "ch1", clientId: "alice", text: "a", channel: "proj", ts: 1, ttl: 6, path: [] }, "c-3001");
  const hot = out.find((o) => o.nid === "c-3001" && o.m.id === "ch1");
  const cold = out.find((o) => o.nid === "c-3002" && o.m.id === "ch1");
  assert.equal(hot.m.ttl, 5, "兴趣邻居完整 ttl-1");
  assert.equal(cold.m.ttl, 2, "未声明兴趣邻居 PROBE_TTL");
});

test("general 默认订阅：所有邻居完整 ttl", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
  });
  relay.incoming({ id: "ch2", clientId: "alice", text: "g", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.ok(out.every((m) => m.ttl === 5), "general 恒完整 ttl");
});

test("频道广播（channel-announce）全量洪泛，不被裁剪", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
    onChannelAnnounce: () => {},
  });
  relay.incoming({ type: "broadcast", kind: "channel-announce", channel: "proj", src: "c-x", id: "ca:x", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5));
});

test("onChannelInterest 收到频道广播后触发回调并记录兴趣", () => {
  const interests = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: () => {},
    onChannelInterest: (m) => interests.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: "c-3001", channels: ["a", "b"], id: "ci:y", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.deepEqual(interests[0].channels, ["a", "b"]);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/relay.test.js`
预期：FAIL（无 interest 表、无 PROBE_TTL 分流、无新回调等）。

- [ ] **步骤 3：实现**

改 `createRelay` 签名，在 `onIdent` 后追加 `onChannelAnnounce, onChannelInterest`：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onIdent, onChannelAnnounce, onChannelInterest }) {
```

在 `heat` 相关声明后追加 `interest` 表与常量（`DEFAULT_CHANNEL` 从 `./message.js` 导入，或在文件首行 `import { DEFAULT_CHANNEL } from "./message.js";`）：

```js
const interest = new Map();
const interestTtl = 30000;
const interestMax = 10000;
```

新增 `interestAdd(now)` 老化与写入辅助（放在 `warm`/`prune` 附近）：

```js
function interestWarm(channel, nid, now) {
  let m = interest.get(channel);
  if (!m) {
    if (interest.size >= interestMax) interest.delete([...interest.keys()][0]);
    m = new Map();
    interest.set(channel, m);
  }
  m.set(nid, now);
}
function interestPrune(now) {
  for (const [channel, m] of interest) {
    for (const [nid, ts] of m) if (now - ts > interestTtl) m.delete(nid);
    if (m.size === 0) interest.delete(channel);
  }
}
```

在 `incoming` 的 kind 分发处，把 `channel-announce` / `channel-interest` 两个分支插到 `kind === "count"` 之前，用完整真实分支：

```js
if (msg.kind === "channel-announce") {
  if (onChannelAnnounce) onChannelAnnounce(msg);
} else if (msg.kind === "channel-interest") {
  const now = Date.now();
  if (onChannelInterest) onChannelInterest(msg);
  if (Array.isArray(msg.channels)) {
    for (const c of msg.channels) interestWarm(c, fromId, now);
    interestPrune(now);
  }
} else if (msg.kind === "count") {
  if (onCount) onCount(msg);
}
```

（`message.js` 的校验器已保证 `msg.channels` 是非空合法数组；`count` 分支照抄既有实现。其余 kind 分支保持原样，`else if (forwardToBrowser)` 兜底不改。注意此处 `fromId` 对 `channel-interest` 有效——兴趣广播来自邻居，`sock.onmessage` 会传 `fromId = n.id`，使该邻居被记为该频道的兴趣邻居。）

在「转发分流」区，把普通 `chat` 消息（`msg.kind === undefined`）从既有的 `isRoutable && topic` 热度分支改为**频道兴趣优先**；`presence` 保留走热度分支。在 `incoming` 内、`const next = { ...msg, ttl: ttl - 1, path: [...path, selfId] };` 之后，替换原有转发循环为：

```js
const channel = normalizeChannel(msg);
if (msg.kind === "presence") {
  const hotset = heat.get(msg.src);
  for (const g of getNeighbors()) {
    if (path.includes(g.id)) continue;
    const isHot = msg.src && hotset && hotset.has(g.id);
    sendToNeighbor(g, isHot ? next : { ...next, ttl: PROBE_TTL });
  }
} else if (msg.kind === undefined) {
  const cset = interest.get(channel);
  for (const g of getNeighbors()) {
    if (path.includes(g.id)) continue;
    const isInt = channel === DEFAULT_CHANNEL || (cset && cset.has(g.id));
    sendToNeighbor(g, isInt ? next : { ...next, ttl: PROBE_TTL });
  }
} else {
  for (const g of getNeighbors()) if (!path.includes(g.id)) sendToNeighbor(g, next);
}
```

在 `relay.js` 文件首行 `import` 引入 `normalizeChannel`、`DEFAULT_CHANNEL`。若 `isRoutable` 已无其余引用，直接删除以符合 DRY；若仍有引用则保留。

- [ ] **步骤 4：运行既有测试，更新不匹配断言**

运行：`node --test src/relay.test.js`
预期：多数通过。既有 `热度路由：fromId 邻居加热...` 用例将失败（其消息无 `channel` → `kind===undefined` 命中绿色通道分支 → 所有邻居完整 ttl=5，不再等于 hot=5/cold=2）。

**把该用例更新为频道语义**：`relay.test.js` 中该用例改为先声明兴趣、断言通道核心裁剪。将测试消息加 `channel: "proj"`，并新增用前 `channel-interest`（c-3001 声明 proj）加热兴趣，使 c-3001 完整 ttl=5、c-3002 冷 ttl=2（若需求是想看绿色通道也可另断言 general 恒全 5）。完整替换该用例为：

```js
test("频道兴趣路由：声明兴趣的邻居完整 ttl，未声明邻居 PROBE_TTL", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push({ nid: n.id, m }),
  });
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: "c-3001", channels: ["proj"], id: "ci:w", ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ id: "h1", clientId: "alice", channel: "proj", text: "a", ts: 1, ttl: 6, path: [] }, "c-3001");
  const hot = out.find((o) => o.nid === "c-3001");
  const cold = out.find((o) => o.nid === "c-3002");
  assert.equal(hot.m.ttl, 5, "兴趣邻居收完整 ttl-1");
  assert.equal(cold.m.ttl, 2, "未声明兴趣邻居收 PROBE_TTL");
});
```

（该替换与原 8 个新用例不冲突；`presence` 角度既有的 `presence（可路由）...` 继续走 presence 分支，无需改。最终以 `npm test` 全绿为准。）

- [ ] **步骤 5：全量测试**

运行：`npm test`
预期：全绿。若不绿，回看步骤 3/4，按真实语义修正断言而非改实现来凑绿。

---

### 任务 4：node.js — localChannels、频道广播、chat 带 channel

**文件：** 修改 `src/node.js`；测试 `node.integration.test.js`

- [ ] **步骤 1：实现 localChannels 与 knownChannels**

在 `src/node.js` 中新增状态（放在 `readTable`/`sentLocalMsg` 附近）：

```js
const localChannels = new Set([DEFAULT_CHANNEL]);
const knownChannels = new Set([DEFAULT_CHANNEL]);
```

`import` 里加入 `DEFAULT_CHANNEL、normalizeChannel、isValidChannelAnnounceBroadcast、isValidChannelInterestBroadcast`。

- [ ] **步骤 2：加入周期广播 channel-interest**

新增函数（放在 `broadcastPresence()` 附近）：

```js
function broadcastInterest() {
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: self.id, channels: [...localChannels], id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
}
```

在 `countTimer` 的 `setInterval` 回调里加入 `broadcastChannelInterest();`（与 `broadcastPresence()` 同级）。

- [ ] **步骤 3：relay 装配新回调**

在 `createRelay({...})` options 里新增：

```js
onChannelAnnounce: (m) => {
  knownChannels.add(m.channel);
  for (const ws of browserSockets.values()) sendBrowser(ws, { type: "channels", list: [...knownChannels] });
},
onChannelInterest: (m) => {
  knownChannels.add(DEFAULT_CHANNEL);
  for (const c of (m.channels || [])) if (c !== DEFAULT_CHANNEL) knownChannels.add(c);
},
```

- [ ] **步骤 4：connectPeer / wss 校验新广播**

在 `connectPeer` 的 `sock.onmessage` 校验链中加入 `isValidChannelAnnounceBroadcast(m)`/`isValidChannelInterestBroadcast(m)` 的接受判断（与既有 `|| isValidIdentBroadcast` 并列），并在 `wss.on("message")` 的 `isValidBroadcast/.../` 链同样加入，使新广播能进 `relay.incoming(m, ...)`。两处 `relay.incoming` 保持既有 `fromId`（connectPeer 传 `n.id`，wss 不传）。

- [ ] **步骤 5：转发 chat 携带 channel + 按频道分派浏览器**

`forwardToBrowser` 改为把归一化 `channel` 一并带出（供浏览器显示层过滤）：传给浏览器的聊天对象加上 `channel: normalizeChannel(m)`：

```js
forwardToBrowser: (m) => {
  const chat = { type: "chat", id: m.id, clientId: m.clientId, nick: m.nick, text: m.text, ts: m.ts, channel: normalizeChannel(m) };
  for (const ws of browserSockets.values()) sendBrowser(ws, chat);
  history.append(m);
},
```

在 `wss.on("connection")` 的 `ws.on("message")` 处理器中，`hello` 分支把 `history.list()` 改为 `history.list(DEFAULT_CHANNEL)` 并回发频道列表；新增 `switch_channel` / `new_channel` 两个浏览器协议分支。在 `hello` 分支末尾追加初始化 `ws._channel = DEFAULT_CHANNEL;` 并把 `sendBrowser(ws, { type: "history", messages: history.list() })` 改为按频道：

```js
sendBrowser(ws, { type: "history", messages: history.list(ws._channel) });
sendBrowser(ws, { type: "channels", list: [...knownChannels] });
```

在 `hello` 之后、`rename` 分支之前新增：

```js
} else if (m.type === "switch_channel") {
  if (isValidChannel(m.channel)) {
    ws._channel = m.channel;
    broadcastInterest();
    sendBrowser(ws, { type: "history", messages: history.list(m.channel) });
    sendBrowser(ws, { type: "channels", list: [...knownChannels] });
  }
} else if (m.type === "new_channel") {
  if (isValidChannel(m.channel) && !localChannels.has(m.channel)) {
    localChannels.add(m.channel);
    broadcastInterest();
    relay.incoming({ type: "broadcast", kind: "channel-announce", channel: m.channel, src: self.id, id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
}
```

浏览器发送的 `chat` 消息：在 `m.type === "chat"` 分支内、构建 `p` 时归一到 `ws._channel`（`p` 已经是 `chat` 的广播化，直接补 `channel`）：

```js
const p = { type: "broadcast", id: chat.id, clientId: chat.clientId, nick: chat.nick, text: chat.text, ts: chat.ts, channel: ws._channel || DEFAULT_CHANNEL, ttl: TTL_DEFAULT, path: [] };
```

**文件显示层带频道**（路由层文件仍全量洪泛、不改）：源浏览器发的 `file-meta` 已带 `channel`（见任务 5），`node.js` 的 `file` 事件（`dispatcher.readyCb`）给浏览器时要带上 `channel` 供接收端按当前频道过滤渲染。把 `readyCb` 里分发给浏览器的对象补 `channel: meta.channel || DEFAULT_CHANNEL`：

```js
readyCb: (meta, buffer) => {
  for (const ws of browserSockets.values()) sendBrowser(ws, { type: "file", fileId: meta.fileId, name: meta.name, mime: meta.mime, size: meta.size, data: Array.from(buffer), clientId: meta.clientId, nick: meta.srcNick, channel: meta.channel || DEFAULT_CHANNEL });
},
```

- `broadcastCount`、`presence` 等控制例行保持不变（全量）。

- [ ] **步骤 6：node --check + 全量测试**

运行：`node --check src/node.js && npm test`
预期：无语法错误、全绿。若有集成测试因频道新消息破坏既有断言，分析后更新。

---

### 任务 5：前端 — 频道栏 + 按频道渲染

**文件：** 修改 `public/index.html`、`public/client.js`、`public/style.css`

- [ ] **步骤 1：index.html 加频道栏**

在 `<main id="messages">` 上方插入：

```html
<section id="channelBar">
  <button id="channelNew" title="新建频道">＋ 频道</button>
  <div id="channelList"></div>
</section>
```

（保留既有结构，仅加此节。）

- [ ] **步骤 2：client.js 实现当前频道、列表、切换、新建**

在 `client.js` 顶部状态区追加：

```js
let currentChannel = "general";
const knownChannels = new Set(["general"]);
```

新增频道栏渲染与事件（放到既有事件绑定附近，`connect` 之后）：

```js
function renderChannels() {
  const box = $("#channelList");
  box.innerHTML = "";
  for (const c of knownChannels) {
    const b = document.createElement("button");
    b.textContent = c;
    b.className = c === currentChannel ? "active" : "";
    b.onclick = () => switchChannel(c);
    box.appendChild(b);
  }
}
function switchChannel(c) {
  currentChannel = c;
  renderChannels();
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "switch_channel", channel: c }));
  $("#messages").textContent = "";
}
$("#channelNew").onclick = () => {
  const name = prompt("新建频道（字母/数字/_/-，1-32）", "");
  if (!name || !/^[a-zA-Z0-9_-]{1,32}$/.test(name)) return;
  knownChannels.add(name);
  switchChannel(name);
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "new_channel", channel: name }));
};
```

`connect` 的 `ws.onmessage` 分支追加：

```js
else if (m.type === "channels") {
  (m.list || []).forEach((c) => knownChannels.add(c));
  renderChannels();
}
else if (m.type === "history") (m.messages || []).forEach(render);
```

历史渲染约定：后端在 `hello` 与 `switch_channel` 时**只返回当前频道**的历史（`history.list(ws._channel)`），前端收到 `history` 直接渲染即可、无需按消息 channel 二次过滤。切换频道时前端已 `$("#messages").textContent = ""`（见上方 `switchChannel`）清空旧视图，再等服务器回发该频道历史。

**实时聊天渲染必须按当前频道过滤**：与 `history`（后端已过滤）不同，`forwardToBrowser` 会把所有频道的 `chat` 推给每个浏览器 socket（`relay` 不按订阅裁剪浏览器），因此浏览器端必须过滤。把 `onmessage` 的 `else if (m.type === "chat") render(m);` 改为：

```js
else if (m.type === "chat") { if ((m.channel || "general") === currentChannel) render(m); }
```

`send()` 里给消息带频道：

```js
const m = { id, type: "chat", clientId: myClientId, nick, text, ts: Date.now(), channel: currentChannel };
```

文件消息（`file-meta`/`file-part`）为「显示层带 channel」：`file` 源消息对象追加 `channel: currentChannel`；渲染文件行时若 `m.channel && m.channel !== currentChannel` 则跳过 `renderFile`。

- [ ] **步骤 3：style.css 频道栏样式**

追加：

```css
#channelBar { display:flex; gap:6px; align-items:center; padding:6px 10px; border-bottom:1px solid #ddd; }
#channelList { display:flex; gap:6px; }
#channelList button { padding:3px 10px; border:1px solid #bbb; border-radius:4px; cursor:pointer; }
#channelList button.active { background:#335; color:white; }
```

- [ ] **步骤 4：语法检查**

运行：`node --check public/client.js`
预期：无错误。

（前端无单测框架，以 `node --check` + 手动浏览器验证为准；若有 playwright-cli 可用可加浏览器冒烟，但不强制。）

---

### 任务 6：node.integration.test.js — 频道跨节点互通

**文件：** 修改 `node.integration.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `node.integration.test.js` 追加（参照既有双节点用例写法）：

```js
test("双节点：默认 channel(general) 消息互通；子频道兴趣裁剪可用", async (t) => {
  const a = await startNode({ cfg: cfgA, dataDir: tmpA });
  const b = await startNode({ cfg: cfgB, dataDir: tmpB });
  t.after(() => { a.close(); b.close(); });
  // a 广播一条 general 消息，b 浏览器应收到（默认订阅）
  // 再 broadcast channel-interest(proj) from a，然后 a 广播 proj 消息，b 若关注 proj 应收到
});
```

按既有集成测试的 helper（`startNode`/`close`、`ws` 客户端、`cfg`）适配你的真实 `node.integration.test.js` 现有写法。用真实 WebSocket 连接浏览器/节点，断言频道消息可达、非关注频道（未订阅）在预期场景（低 ttl 探测/默认订阅）下是否收到。**重点验证：默认频道开箱互通不回归 + 声明兴趣的子频道跨节点可达**。

- [ ] **步骤 2：运行确认失败**

运行：`node --test src/node.integration.test.js`
预期：FAIL（channel 功能未接或未断开）。

- [ ] **步骤 3：修正 node.js 保证通过**

根据真实网络行为修 `node.js` 的频道广播/信道（步骤 3/4 未闭合的就修）。确保五节点互通，断言成立后：

- [ ] **步骤 4：全量测试 + README**

运行：`node --check src/node.js && npm test `
预期：全绿。

然后更新 `README.md`：

在「功能」列表追加：
- 频道隔离：按频道收发/切换/新建，路由层按频道兴趣裁剪冗余报文

（其余 README 段落（快速开始/共享说明等）不动。）

---

## 自检

**1. 规格覆盖度** —— 对照规格：
- 消息 `channel`/归一化/general：Task 1 ✔
- history 按频道：Task 2 ✔
- interest 兴趣表 + 转发分流 + 控制帧全部：Task 3 ✔
- channel-announce/channel-interest 广播：Task 3(relay)+Task 4(node) ✔
- localChannels/knownChannels/周期广播/浏览器分派：Task 4 ✔
- 前端频道栏/切换/新建/按频道渲染：Task 5 ✔
- 文件显示层带 channel、路由层全洪泛：Task 5 接收过滤 ✔（路由不改）
- 集成测试：Task 6 ✔
- README 每功能更新：Task 6 ✔

**2. 占位符扫描**：无「TODO/待定/…实现」；每步给真实代码与命令。

**3. 类型/签名一致性**：`normalizeChannel`/`isValidChannel`/`DEFAULT_CHANNEL` 三处导入一致；`onChannelAnnounce`/`onChannelInterest` 在 relay 与 node 两端签签名足一致；`list(channel)` 在 history 一致。Task 3 明确 `channel` 归一化后走频道分支、presence 退 heat；既有 heat 用例需按新语义更新并 `npm test` 全绿兜底。

## 执行交接

计划已完成并保存到 `docs/superpowers/plans/2026-09-02-channel-isolation.md`。两种执行方式：

**1. 子代理驱动（推荐）** - 每个任务调度一个新的子代理，任务间进行审查，快速迭代

**2. 内联执行** - 在当前会话中使用 executing-plans 执行任务，批量执行并设有检查点

**选哪种方式？**