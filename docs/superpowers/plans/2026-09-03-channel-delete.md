# 频道删除（全员同意）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 除 general 外，任何频道可由在线订阅者「全员同意」后自动删除。

**架构：** 发起人把当前在线订阅者快照成固定 `voters` 清单随 `channel-delete-propose` 泛洪；每个节点独立收集该清单内每个 id 的 `channel-delete-agree`，全票即本地删除并发 `channel-delete-done` 补偿；固定超时未全票则本地取消。三个新 kind 均走 relay 无条件泛洪。

**技术栈：** Node.js（ESM）、`ws`、`node --test`、浏览器原生 JS。

---

### 文件结构

- 修改 `src/message.js`：新增 3 个删除 kind 的校验器 + `DELETION_TIMEOUT_MS` 常量（放 `node.js`）。
- 修改 `src/relay.js`：`incoming` 分发表加 3 分支 + 新增 `channelSubscribers` 只读接口 + 透传 3 个回调。
- 修改 `src/history.js`：新增 `removeByChannel(channel)`。
- 修改 `src/node.js`：`pendingDeletes` 协同（propose/agree/done/timeout/commit）、发起快照、接入 connectPeer 与 wss 浏览器门。
- 修改 `public/client.js`：删除按钮、邀请模态、channel-deleted/cancelled 处理。
- 测试：`src/message.test.js`、`src/relay.test.js`、`src/history.test.js`、`src/node.integration.test.js`。

---

### 任务 1：message.js 新增三个删除 kind 校验器

**文件：**
- 修改：`src/message.js`
- 测试：`src/message.test.js`

设计：新增 `isValidChannelDeleteProposeBroadcast`、`isValidChannelDeleteAgreeBroadcast`、`isValidChannelDeleteDoneBroadcast`。共用辅助 `isValidDeleteControl(m, kind)` 校验 kind 匹配、channel 合法且≠general、id/src 非空、ts/ttl/path。propose 额外要求 `voters` 为非空字符串数组。

- [ ] **步骤 1：写失败测试**

在 `src/message.test.js` 末尾追加：

```js
import { isValidChannelDeleteProposeBroadcast, isValidChannelDeleteAgreeBroadcast, isValidChannelDeleteDoneBroadcast } from "./message.js";

const base = { type: "broadcast", id: "d:1", src: "c-a", channel: "proj", ts: 1, ttl: 6, path: [] };

test("channel-delete-propose 合法帧通过", () => {
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", voters: ["c-a", "c-b"] }), true);
});
test("channel-delete-propose 需 voters 非空字符串数组", () => {
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", voters: [] }), false);
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", voters: ["c-a", ""] }), false);
});
test("channel-delete-propose 拒绝 general", () => {
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", channel: "general", voters: ["c-a"] }), false);
});
test("channel-delete-agree / done 合法帧通过", () => {
  const a = { ...base, kind: "channel-delete-agree", reqId: "d:1" };
  const d = { ...base, kind: "channel-delete-done", reqId: "d:1" };
  assert.equal(isValidChannelDeleteAgreeBroadcast(a), true);
  assert.equal(isValidChannelDeleteDoneBroadcast(d), true);
});
test("channel-delete-agree / done 缺 reqId 拒绝", () => {
  assert.equal(isValidChannelDeleteAgreeBroadcast({ ...base, kind: "channel-delete-agree" }), false);
  assert.equal(isValidChannelDeleteDoneBroadcast({ ...base, kind: "channel-delete-done" }), false);
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/message.test.js`
预期：FAIL——三个函数未导出。

- [ ] **步骤 3：实现**

在 `src/message.js` 末尾追加：

```js
function isValidDeleteControlBase(m, kind) {
  if (!m || m.type !== "broadcast" || m.kind !== kind) return false;
  if (!isValidChannel(m.channel) || m.channel === DEFAULT_CHANNEL) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidChannelDeleteProposeBroadcast(m) {
  if (!isValidDeleteControlBase(m, "channel-delete-propose")) return false;
  return Array.isArray(m.voters) && m.voters.length > 0 && m.voters.every((v) => typeof v === "string" && v.length > 0);
}

export function isValidChannelDeleteAgreeBroadcast(m) {
  if (!isValidDeleteControlBase(m, "channel-delete-agree")) return false;
  return typeof m.reqId === "string" && m.reqId.length > 0;
}

export function isValidChannelDeleteDoneBroadcast(m) {
  if (!isValidDeleteControlBase(m, "channel-delete-done")) return false;
  return typeof m.reqId === "string" && m.reqId.length > 0;
}
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/message.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/message.js src/message.test.js
git commit -m "频道删除：message 新增 propose/agree/done 三个 kind 校验"
```

---

### 任务 2：relay.js 分发三个 kind + channelSubscribers 只读接口

**文件：**
- 修改：`src/relay.js`
- 测试：`src/relay.test.js`

设计：`incoming` 分发表加三个分支回调（onChannelDeletePropose/Agree/Done）；这三个 kind 走 `else` 无条件泛洪（现成，因为 kind 非 undefined）；新增 `channelSubscribers(channel)` 返回 `interest.get(channel)` 的邻居 id 数组（过滤未生存项由回调负责，直接取 keys）。

- [ ] **步骤 1：写失败测试（分发回调触发 + 仍泛洪）**

在 `src/relay.test.js` 追加：

```js
test("channel-delete-* 触发各自回调且仍泛洪邻居", () => {
  const calls = { propose: [], agree: [], done: [] };
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
    onChannelDeletePropose: (m) => calls.propose.push(m),
    onChannelDeleteAgree: (m) => calls.agree.push(m),
    onChannelDeleteDone: (m) => calls.done.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "channel-delete-propose", id: "p1", src: "c-3001", channel: "proj", voters: ["c-3000", "c-3001"], ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ type: "broadcast", kind: "channel-delete-agree", id: "a1", src: "c-3001", channel: "proj", reqId: "p1", ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ type: "broadcast", kind: "channel-delete-done", id: "d1", src: "c-3001", channel: "proj", reqId: "p1", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(calls.propose.length, 1);
  assert.equal(calls.agree.length, 1);
  assert.equal(calls.done.length, 1);
  assert.ok(out.every((m) => m.ttl === 5), "删除控制帧应完整泛洪所有邻居");
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/relay.test.js`
预期：FAIL——createRelay 不识别新回调，或回调未触发。

- [ ] **步骤 3：实现**

在 `relay.js` 的 `createRelay` 参数解构中追加 `onChannelDeletePropose, onChannelDeleteAgree, onChannelDeleteDone`；在 `channel-interest` 分支之后加三个分支：

```js
      } else if (msg.kind === "channel-delete-propose") {
        if (onChannelDeletePropose) onChannelDeletePropose(msg);
      } else if (msg.kind === "channel-delete-agree") {
        if (onChannelDeleteAgree) onChannelDeleteAgree(msg);
      } else if (msg.kind === "channel-delete-done") {
        if (onChannelDeleteDone) onChannelDeleteDone(msg);
```

在返回对象中追加 `channelSubscribers`：

```js
    channelSubscribers(channel) {
      const m = interest.get(channel);
      return m ? [...m.keys()] : [];
    },
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/relay.test.js`
预期：PASS（新增用例 + channel-subscribers 未单独测，核心在 node 层同任务验证）。

- [ ] **步骤 5：Commit**

```bash
git add src/relay.js src/relay.test.js
git commit -m "频道删除：relay 分发删除控制帧并暴露频道订阅者只读接口"
```

---

### 任务 3：history.js 新增 removeByChannel

**文件：**
- 修改：`src/history.js`
- 测试：`src/history.test.js`

设计：按频道整清该频道消息并持久化，复用 `normalizeChannel` 归并 general。

- [ ] **步骤 1：写失败测试**

在 `src/history.test.js` 追加：

```js
test("removeByChannel 只清除该频道并持久化", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const h1 = createHistory({ dataDir: dir, nodeId: "c-del" });
    h1.append({ id: "d1", channel: "proj", text: "p" });
    h1.append({ id: "d2", channel: "general", text: "g" });
    h1.removeByChannel("proj");
    const h2 = createHistory({ dataDir: dir, nodeId: "c-del" });
    assert.equal(h2.list("proj").length, 0);
    assert.equal(h2.list("general").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/history.test.js`
预期：FAIL——`removeByChannel` 未定义。

- [ ] **步骤 3：实现**

在 `history.js` 返回对象中 `removeByFileIds` 之后追加：

```js
    removeByChannel(channel) {
      const before = list.length;
      list = list.filter((m) => normalizeChannel(m) !== channel);
      if (list.length !== before) persist();
    },
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/history.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/history.js src/history.test.js
git commit -m "频道删除：history 支持按频道整清并持久化"
```

---

### 任务 4：node.js 删除协同核心（pendingDeletes + commit + timeout）

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.integration.test.js`

设计：在 `startNode` 内维护 `pendingDeletes = new Map()`（reqId → { channel, voters:Set, agrees:Set, timer }）。实现 `createDeleteProposal(reqId, channel)`、`handleDeletePropose/gree/done`、`commitDelete(reqId)`、`scheduleTimeout(reqId)`。`commitDelete` 广播 done、移除 knownChannels/localChannels、`history.removeByChannel`、踢回 general 浏览器发 `channel-deleted`、向所有浏览器刷新列表。新增常量 `DELETION_TIMEOUT_MS = 15000`（模块顶部）。

- [ ] **步骤 1：写失败测试（单节点本地发起+本地同意）**

依赖「发起后节点向浏览器回发 `channel-delete-invite`（含 reqId）」，浏览器据此回 agree。在 `src/node.integration.test.js` 追加：

```js
test("频道删除：本地发起+本地同意后删除成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "del-"));
  const n = await startNode({ cfg: nodeCfg("c-del", 42161, []), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:42161");
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl" }));
    ws.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 300));

    let reqId = null;
    const waiting = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-delete-invite" && m.channel === "proj") { reqId = m.reqId; res(); } }; });
    ws.send(JSON.stringify({ type: "channel-delete-propose", channel: "proj" }));
    await Promise.race([waiting, new Promise((_, rej) => setTimeout(() => rej(new Error("invite timeout")), 4000))]);

    const deletedP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-deleted" && m.channel === "proj") res(m); }; });
    ws.send(JSON.stringify({ type: "channel-delete-agree", channel: "proj", reqId }));
    const got = await Promise.race([deletedP, new Promise((_, rej) => setTimeout(() => rej(new Error("channel-deleted timeout")), 4000))]);
    assert.equal(got.channel, "proj");
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});
```

运行：`node --test src/node.integration.test.js`
预期：FAIL——`handleDeletePropose` 未实现，无 invite 事件。

- [ ] **步骤 2：实现**

在 `src/node.js` 模块顶部常量区追加 `const DELETION_TIMEOUT_MS = 15000;`。

在 `startNode` 内（`const knownChannels = new Set(...)` 之后）追加：

```js
  const pendingDeletes = new Map(); // reqId -> { channel, voters:Set, agrees:Set, timer }

  function scheduleDeleteTimer(reqId) {
    const p = pendingDeletes.get(reqId);
    if (!p || p.timer) return;
    p.timer = setTimeout(() => {
      pendingDeletes.delete(reqId);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "channel-delete-cancelled", reqId, channel: p.channel });
    }, DELETION_TIMEOUT_MS);
  }

  function commitDelete(reqId, channel) {
    const prev = pendingDeletes.get(reqId);
    if (prev) { clearTimeout(prev.timer); pendingDeletes.delete(reqId); }
    relay.incoming({ type: "broadcast", kind: "channel-delete-done", id: makeId(self.id), src: self.id, channel, reqId, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
    localChannels.delete(channel);
    knownChannels.delete(channel);
    history.removeByChannel(channel);
    const deleted = { type: "channel-deleted", channel };
    for (const ws of browserSockets.values()) {
      if (ws._channel === channel) { ws._channel = DEFAULT_CHANNEL; sendBrowser(ws, deleted); }
    }
    for (const ws of browserSockets.values()) sendBrowser(ws, { type: "channels", list: [...knownChannels] });
  }

  function handleDeletePropose(m) {
    if (m.src === self.id) {
      if (pendingDeletes.has(m.id)) return;
      pendingDeletes.set(m.id, { channel: m.channel, voters: new Set(m.voters), agrees: new Set(), timer: null });
      scheduleDeleteTimer(m.id);
      return;
    }
    if (pendingDeletes.has(m.id)) return;
    pendingDeletes.set(m.id, { channel: m.channel, voters: new Set(m.voters), agrees: new Set(), timer: null });
    scheduleDeleteTimer(m.id);
    if (m.voters.includes(self.id)) {
      const invite = { type: "channel-delete-invite", reqId: m.id, channel: m.channel, initiator: m.src, voters: m.voters };
      for (const ws of browserSockets.values()) if (ws._channel === m.channel) sendBrowser(ws, invite);
    }
  }

  function handleDeleteAgree(m) {
    const p = pendingDeletes.get(m.reqId);
    if (!p) return;
    if (!p.voters.has(m.src)) return;
    if (p.agrees.has(m.src)) return;
    p.agrees.add(m.src);
    const all = [...p.voters].every((v) => p.agrees.has(v));
    if (all) commitDelete(m.reqId, p.channel);
  }

  function handleDeleteDone(m) {
    const p = pendingDeletes.get(m.reqId);
    if (p) { commitDelete(m.reqId, m.channel); return; }
    if (knownChannels.has(m.channel) && m.channel !== DEFAULT_CHANNEL) commitDelete(m.channel, m.channel);
  }
```

在 `createRelay` 的 `onChannelInterest` 之后追加三个回调：

```js
    onChannelDeletePropose: (m) => handleDeletePropose(m),
    onChannelDeleteAgree: (m) => handleDeleteAgree(m),
    onChannelDeleteDone: (m) => handleDeleteDone(m),
```

在 `close()` 返回对象内，遍历 pendingDeletes 清 timer：

```js
          for (const p of pendingDeletes.values()) if (p.timer) clearTimeout(p.timer);
          pendingDeletes.clear();
```

- [ ] **步骤 3：接入浏览器门（propose/agree）供测试用**

在 `src/node.js` 的 wss 浏览器入口 `if (m.type === "favorite_list")` 分支之后添加三类帧处理（需按上行 kind）：

```js
      } else if (m.type === "channel-delete-propose") {
        if (isValidChannel(m.channel) && m.channel !== DEFAULT_CHANNEL) {
          const voters = [self.id, ...relay.channelSubscribers(m.channel)].filter((v, i, a) => a.indexOf(v) === i);
          const reqId = makeId(self.id);
          relay.incoming({ type: "broadcast", kind: "channel-delete-propose", id: reqId, src: self.id, channel: m.channel, voters, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
        }
      } else if (m.type === "channel-delete-agree") {
        if (isValidChannel(m.channel) && m.channel !== DEFAULT_CHANNEL && typeof m.reqId === "string") {
          const p = pendingDeletes.get(m.reqId);
          if (p && p.voters.has(self.id)) relay.incoming({ type: "broadcast", kind: "channel-delete-agree", id: makeId(self.id), src: self.id, channel: m.channel, reqId: m.reqId, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
        }
      }
```

（`relay.incoming` 会经分发表触发 `handleDeletePropose/Agree`；节点自身作为发起人走 `handleDeletePropose` 的 `self` 分支。）

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/node.integration.test.js`
预期：新用例 PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/node.js src/node.integration.test.js
git commit -m "频道删除：节点端删除协同与提交逻辑"
```

---

### 任务 5：node 接入 connectPeer 门 + 浏览器收到删除帧刷新

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.integration.test.js`

设计：`connectPeer` 的 onmessage 校验链加入三个新 kind（对端 gateway），使节点间能传删除控制帧。浏览器端不需要特殊校验（本次浏览器帧已在任务 4 接入）。

- [ ] **步骤 1：写失败测试（双节点跨节点选举，B 同意 → A commit）**

在 `src/node.integration.test.js` 追加双节点 end-to-end（A、B 都有 proj，A 发起，浏览器在 B 上点同意，A 与 B 双端都删）：

```js
test("双节点：A 发起删除 proj，B 浏览器同意后双端均删除", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "delA-"));
  const dirB = mkdtempSync(join(tmpdir(), "delB-"));
  const a = await startNode({ cfg: nodeCfg("c-da", 42171, [{ id: "c-db", host: "127.0.0.1", port: 42172 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-db", 42172, [{ id: "c-da", host: "127.0.0.1", port: 42171 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    // B 侧浏览器进入 proj
    const wb = client("ws://127.0.0.1:42172");
    await new Promise((r) => (wb.onopen = r));
    wb.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl" }));
    wb.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 400));

    // A 侧浏览器发起删除（A 快照 voters 含 A 自身 + B）
    const wa = client("ws://127.0.0.1:42171");
    await new Promise((r) => (wa.onopen = r));
    wa.send(JSON.stringify({ type: "hello", nick: "alice", clientId: "alicecl" }));
    wa.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 400));

    // B 收到 invite，捕获 reqId
    let reqId = null;
    const inviteWait = new Promise((res) => { wb.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-delete-invite" && m.channel === "proj") { reqId = m.reqId; res(); } }; });
    wa.send(JSON.stringify({ type: "channel-delete-propose", channel: "proj" }));
    await Promise.race([inviteWait, new Promise((_, rej) => setTimeout(() => rej(new Error("invite timeout")), 5000))]);

    // B 同意（B 浏览器在 proj），A 侧先自己同意再等 done
    const doneAtA = new Promise((res) => { wa.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-deleted" && m.channel === "proj") res(); }; });
    wa.send(JSON.stringify({ type: "channel-delete-agree", channel: "proj", reqId }));
    wb.send(JSON.stringify({ type: "channel-delete-agree", channel: "proj", reqId }));
    await Promise.race([doneAtA, new Promise((_, rej) => setTimeout(() => rej(new Error("delete done timeout")), 6000))]);
    assert.ok(true, "A 已删除 proj");
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});
```

> B 侧浏览器点同意调 `channel-delete-agree`，经 B 的 wss 门发给本地 relay → 由 B 节点 `handleDeleteAgree` 处理（B 在 voters 中）。A 侧同理。双端各自收集到同清单全票（A 同意 + B 同意）→ 各自 commit → A 浏览器收到 `channel-deleted`。

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/node.integration.test.js`
预期：FAIL——对端 `connectPeer` 不识别新 kind，`handleDeleteAgree` 收不到 B 的同意 → A 永不 commit，超时。

- [ ] **步骤 3：实现**

在 `src/node.js` `connectPeer` 的 `isValidBroadcast(m) || ...` 长链加三个 kind：

```js
        if (isValidBroadcast(m) || isValidCountBroadcast(m) || isValidRenameBroadcast(m) || isValidPresenceBroadcast(m) || isValidFileMetaBroadcast(m) || isValidFilePartBroadcast(m) || isValidFileRequestBroadcast(m) || isValidFileCancelBroadcast(m) || isValidReadBroadcast(m) || isValidChannelAnnounceBroadcast(m) || isValidChannelInterestBroadcast(m) || isValidChannelDeleteProposeBroadcast(m) || isValidChannelDeleteAgreeBroadcast(m) || isValidChannelDeleteDoneBroadcast(m)) relay.incoming(m, n.id);
```

同时把任务 4 步骤 4 的 wss 浏览器门 `relay.incoming(...)` 的广播帧 `path: []` 改为经 `wss` 门上行的同类校验——浏览器门也用 `if (m.kind === "channel-delete-*") relay.incoming(m)` 收上来转发。**注意：浏览器发来的 `channel-delete-propose/agree` 为顶层 `type` 帧**（见任务 4步骤4），已在任务 4 处理；此处无需浏览器门再改。

在文件顶部 import 加入三个新校验器：

```js
import { ..., isValidChannelDeleteProposeBroadcast, isValidChannelDeleteAgreeBroadcast, isValidChannelDeleteDoneBroadcast } from "./message.js";
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/node.integration.test.js`
预期：新增用例 PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/node.js src/node.integration.test.js
git commit -m "频道删除：对端连接门接受删除控制帧实现跨节点协同"
```

---

### 任务 6：浏览器端 UI（client.js）

**文件：**
- 修改：`public/client.js`

设计：频道列表每个非 general 频道加「删除」✕；点删除确认后发 propose 并标记「等待同意」；收到 `channel-delete-invite` 显示模态 [同意/忽略]；点同意发 agree（每节点一票，同节点多浏览器只发一次）；收到 `channel-deleted` 自动切回 general 并移除；收到 `channel-delete-cancelled` 恢复。

为“每节点一票”，用一个 `pendingAgree` Set 记录已随本节点同意过的 reqId，避免同节点多标签重复发 agree。

- [ ] **步骤 1：实现 renderChannels 加删除按钮**

替换 `renderChannels`：

```js
function renderChannels() {
  const box = $("#channelList");
  box.innerHTML = "";
  for (const c of knownChannels) {
    const wrap = document.createElement("div");
    wrap.className = "chanrow";
    const b = document.createElement("button");
    b.textContent = c;
    b.className = c === currentChannel ? "active" : "";
    b.onclick = () => switchChannel(c);
    wrap.appendChild(b);
    if (c !== "general") {
      const x = document.createElement("button");
      x.className = "delchan";
      x.textContent = "✕";
      x.title = "删除频道 " + c;
      x.onclick = () => confirmDeleteChannel(c);
      wrap.appendChild(x);
    }
    box.appendChild(wrap);
  }
}
```

进程内变量与 confirm/邀请处理（追加到 `renderChannels` 之后）：

```js
const pendingInvites = new Map(); // reqId -> { channel, initiator, voters }
const initiatedDeletes = new Set(); // channel 上已由本浏览器发起删除，等待同意
const votedAgree = new Set(); // 本节点已投过同意的 reqId（每节点一票）

function confirmDeleteChannel(c) {
  if (!confirm("删除频道 #" + c + "？\n将通知所有在线成员，需全员同意。")) return;
  initiatedDeletes.add(c);
  renderChannels();
  ws.send(JSON.stringify({ type: "channel-delete-propose", channel: c }));
}

function showInvite(inv) {
  const ok = confirm("「" + (inv.initiator || "成员") + "」提议删除频道 #" + inv.channel + "，是否同意？");
  if (ok) {
    if (!votedAgree.has(inv.reqId)) {
      votedAgree.add(inv.reqId);
      ws.send(JSON.stringify({ type: "channel-delete-agree", channel: inv.channel, reqId: inv.reqId }));
    }
  }
}
```

在 `ws.onmessage` 处理链新增分支：

```js
    else if (m.type === "channel-delete-invite") showInvite(m);
    else if (m.type === "channel-deleted") {
      knownChannels.delete(m.channel);
      initiatedDeletes.delete(m.channel);
      if (currentChannel === m.channel) { currentChannel = "general"; $("#messages").textContent = ""; ws.send(JSON.stringify({ type: "switch_channel", channel: "general" })); }
      renderChannels();
      alert("频道 #" + m.channel + " 已删除");
    }
    else if (m.type === "channel-delete-cancelled") {
      initiatedDeletes.delete(m.channel);
      renderChannels();
      alert("删除频道 #" + m.channel + " 未获全员同意，已取消");
    }
```

- [ ] **步骤 2：语法检查**

运行：`node --check public/client.js` 会失败（浏览器全局 document/ws）。改为用 `node -e "new Function(require('fs').readFileSync('public/client.js','utf8'))"` 校验语法：

运行：`node -e "new Function(require('fs').readFileSync('public/client.js','utf8'))" && echo SYNTAX_OK`
预期：输出 SYNTAX_OK。

- [ ] **步骤 3：Commit**

```bash
git add public/client.js
git commit -m "频道删除：浏览器端删除入口与邀请同意交互"
```

---

### 任务 7：全量回归 + 收尾

- [ ] **步骤 1：全量测试**

运行：`npm test`
预期：全绿（原 91 用例 + 新增全部通过）。

- [ ] **步骤 2：语法检查**

运行：`node --check src/message.js && node --check src/relay.js && node --check src/history.js && node --check src/node.js`
预期：退出码 0、无输出。

- [ ] **步骤 3：收尾确认**

git status 应仅含预期改动；未改 package.json、未加依赖、无代码注释。此步仅确认，不产出文件。

```bash
git log --oneline -10
```

（可选）把临时软件尾：确认 `docs/superpowers/specs/2026-09-03-channel-delete-design.md` 已存在于仓库。