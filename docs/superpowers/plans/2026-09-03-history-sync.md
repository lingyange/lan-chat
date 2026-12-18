# 消息缺席同步（History Id-Delta Sync）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 当浏览器进入某频道时，节点向其一个已连邻居**点到点**拉取该频道的 id 差量历史，补齐离线期间错过的消息；通过 history 按 id 去重实现幂等。

**架构：** 新增 `history-sync-request`/`history-sync-reply` 两个 kind；在 wss 入站 handler 里直接处理（**不进入 relay.incoming、不泛洪**）：请求方带自身已知 id 集合，被请求方用本地 `history.list(channel)` 过滤出未含 id 的增量、限 `SYNC_MAX` 条直接写回 `peerSockets.get(src)`；回复方 `history.append` 入库并把新增推给该频道浏览器。

**技术栈：** Node.js（ESM）、`ws`、`node --test`。无新依赖、不改 package.json、不加代码注释。

---

### 任务 1：message.js 新增两个 kind 校验器

**文件：**
- 修改：`src/message.js`（文件末尾追加）
- 测试：`src/message.test.js`（末尾追加）

- [ ] **步骤 1：追加失败测试**

在 `src/message.test.js` 末尾（导入已在文件顶部，若缺失则补充 `import { isValidHistorySyncRequestBroadcast, isValidHistorySyncReplyBroadcast } from "./message.js"`）追加：

```js
test("history-sync-request 合法帧通过", () => {
  const m = { type: "broadcast", kind: "history-sync-request", src: "c-a", channel: "proj", ids: ["a:1"], ts: 1, ttl: 6, path: [] };
  assert.equal(isValidHistorySyncRequestBroadcast(m), true);
});
test("history-sync-request 需 ids 为数组、channel 合法、src 非空", () => {
  const base = { type: "broadcast", kind: "history-sync-request", src: "c-a", channel: "proj", ids: [], ts: 1, ttl: 6, path: [] };
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, ids: "x" }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, ids: null }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, channel: "bad chan!" }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, src: "" }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, ids: ["a:1"] }), true);
});
test("history-sync-reply 合法帧通过，messages 需为数组", () => {
  const ok = { type: "broadcast", kind: "history-sync-reply", src: "c-b", channel: "proj", messages: [{ id: "a:1" }], ts: 1, ttl: 6, path: [] };
  assert.equal(isValidHistorySyncReplyBroadcast(ok), true);
  assert.equal(isValidHistorySyncReplyBroadcast({ ...ok, messages: "nope" }), false);
  assert.equal(isValidHistorySyncReplyBroadcast({ ...ok, messages: null }), false);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/message.test.js`
预期：红。报错 `isValidHistorySyncRequestBroadcast is not a function`。

- [ ] **步骤 3：实现两个校验器**

在 `src/message.js` 末尾追加（放在现有 `isValidChannelDeleteDoneBroadcast` 之后）：

```js
export function isValidHistorySyncRequestBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "history-sync-request") return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Array.isArray(m.ids)) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidHistorySyncReplyBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "history-sync-reply") return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Array.isArray(m.messages)) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/message.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/message.js src/message.test.js
git commit -m "message: 新增 history-sync-request/reply 校验器"
```

---

### 任务 2：node.js 直接对端处理两个 kind + 触发同步

**文件：**
- 修改：`src/node.js`：import 加两个校验器；wss 入向 handler 新增分支（现 line 403 的 peer gate 前）；触发逻辑（hello / switch_channel 非 general 频道）。
- 测试：`src/node.integration.test.js`（追加双节点缺席同步用例）。

- [ ] **步骤 1：import 两个校验器**

把 `src/node.js` line 15 的 import 末尾常量 `TTL_DEFAULT` 后追加：

```js
, isValidHistorySyncRequestBroadcast, isValidHistorySyncReplyBroadcast
```

并在常量区（line 25 `DELETION_TIMEOUT_MS` 后）加：

```js
const SYNC_MAX = 500;
```

- [ ] **步骤 2：wss 入向 handler 新增直接处理分支**

在 `src/node.js` wss `ws.on("message")` 处理链中，把「ident 分支（现 line 398-401）」之后、「isValidBroadcast…(line 403)」之前，插入两个 kind 的直接处理：

```js
      if (m.kind === "history-sync-request") {
        if (!isValidHistorySyncRequestBroadcast(m)) return;
        if (m.src === self.id) return;
        const known = new Set(m.ids);
        const missing = history.list(m.channel).filter((mm) => !known.has(mm.id)).slice(-SYNC_MAX);
        const reply = { type: "broadcast", kind: "history-sync-reply", id: makeId(self.id), src: self.id, channel: m.channel, messages: missing, ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
        const st = peerSockets.get(m.src);
        if (st && st.sock && st.sock.readyState === WebSocket.OPEN) {
          st.sock.send(key ? JSON.stringify({ enc: encrypt(JSON.stringify(reply), key) }) : JSON.stringify(reply));
        }
        return;
      }
      if (m.kind === "history-sync-reply") {
        if (!isValidHistorySyncReplyBroadcast(m)) return;
        let added = 0;
        for (const mm of m.messages) {
          if (history.append(mm)) {
            added += 1;
            const chat = { type: "chat", id: mm.id, clientId: mm.clientId, nick: mm.nick, text: mm.text, ts: mm.ts, channel: normalizeChannel(mm) };
            for (const ws of browserSockets.values()) if (ws._channel === normalizeChannel(mm)) sendBrowser(ws, chat);
          }
        }
        if (added > 0) for (const ws of browserSockets.values()) if (ws._channel === m.channel) sendBrowser(ws, { type: "history", messages: history.list(m.channel) });
        return;
      }
```

- [ ] **步骤 3：触发逻辑（`hello` / `switch_channel` 非 general 频道首次进入）**

在 `hello`（现 line 434）后面，以及 broadcastInterest 外的 `switch_channel`（现 line 434-440）里，调用一个同步函数。先定义 `syncHistoryFromNeighbor(channel)`（放在 `broadcastInterest()` 之后）：

```js
  const syncedOnce = new Set();
  function syncHistoryFromNeighbor(channel) {
    if (syncedOnce.has(channel)) return;
    if (getNeighbors().length === 0) return;
    if (channel === DEFAULT_CHANNEL && !localChannels.has(channel)) return;
    const ids = history.list(channel).map((mm) => mm.id);
    const req = { type: "broadcast", kind: "history-sync-request", id: makeId(self.id), src: self.id, channel, ids: ids.slice(-SYNC_MAX), ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
    const g = getNeighbors()[0];
    sendToNeighbor(g, req);
  }
```

说明：`sendToNeighbor` 已在 `createRelay` 里的 `sendToNeighbor` 定义，只能用于 relay 内部。为避免耦合，这里直接用与 relay 相同的 peer 发送逻辑——在 `createRelay` 定义后，把同步函数放在能访问 `peerSockets` 与加密 `key` 的位置，构造出向帧写回。等价实现：

```js
  function sendDirectPeer(g, frame) {
    const st = peerSockets.get(g.id);
    if (st && st.sock && st.sock.readyState === WebSocket.OPEN) {
      const out = key ? JSON.stringify({ enc: encrypt(JSON.stringify(frame), key) }) : JSON.stringify(frame);
      st.sock.send(out);
    }
  }

  const syncedOnce = new Set();
  function syncHistoryFromNeighbor(channel) {
    if (syncedOnce.has(channel)) return;
    const g = getNeighbors()[0];
    if (!g) return;
    if (channel === DEFAULT_CHANNEL) return;
    syncedOnce.add(channel);
    const ids = history.list(channel).map((mm) => mm.id);
    sendHistoryRequest(g, { type: "broadcast", kind: "history-sync-request", id: makeId(self.id), src: self.id, channel, ids: ids.slice(-SYNC_MAX), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
```

随后：在 `hello` 分支（`ws._channel = DEFAULT_CHANNEL` 之后）调用 `syncHistoryFromNeighbor(DEFAULT_CHANNEL.trim ? DEFAULT_CHANNEL : DEFAULT_CHANNEL)` —— general 不触发（上面已 `if DEFAULT_CHANNEL return`），故 hello 不调用；在 `switch_channel` 分支把 `ws._channel = m.channel` 后调用 `syncHistoryFromNeighbor(m.channel)`；在 `new_channel` 分支调用 `syncHistoryFromNeighbor(m.channel)`。

注：`self.id` 已可访问；`history` 已在作用域；`peerSockets` 是已定义 const。把以上 `sendHistoryRequest`/`syncedOnce`/`syncHistoryFromNeighbor` 定义放在 `broadcastInterest` 之后、`countTimer` 之前的位置（能访问 `getNeighbors`、`peerSockets`、`key`、`history`、`makeId`、`encrypt`）。

- [ ] **步骤 4：新增双节点缺席同步集成测试**

在 `src/node.integration.test.js` 末尾追加：

```js
test("缺席同步：B 离线期间 A 发的 proj 消息，B 重连后切换 proj 可同步补齐", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "hsA-"));
  const dirB = mkdtempSync(join(tmpdir(), "hsB-"));
  const a = await startNode({ cfg: nodeCfg("hs-a", 42181, [{ id: "hs-b", host: "127.0.0.1", port: 42182 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("hs-b", 42182, [{ id: "hs-a", host: "127.0.0.1", port: 42181 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    // 让 B 曾在线并加入 proj（使其 history 拥有 proj 记录）
    const wb = client("ws://127.0.0.1:42182");
    await new Promise((r) => (wb.onopen = r));
    wb.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl" }));
    wb.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 500));
    wb.close();
    await new Promise((r) => setTimeout(r, 200));
    // A 在 B 离线期间发一条 proj 消息
    const wa = client("ws://127.0.0.1:41981");
    await new Promise((r) => (wa.onopen = r));
    wa.send(JSON.stringify({ type: "hello", nick: "alice", clientId: "alicecl" }));
    wa.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 300));
    wa.send(JSON.stringify({ type: "switch_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 100));
    wa.send(JSON.stringify({ type: "chat", id: "hs:1", clientId: "alicecl", nick: "alice", text: "missed-msg", channel: "proj", ts: Date.now() }));
    await new Promise((r) => setTimeout(r, 500));
    // B 重连，切到 proj → 应同步到 missed-msg
    const wb2 = client("ws://127.0.0.1:41982");
    await new Promise((r) => (wb2.onopen = r));
    wb2.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl2" }));
    await new Promise((r) => setTimeout(r, 300));
    const seenTexts = [];
    wb2.onmessage = (e) => { const mm = JSON.parse(e.data); if (mm.type === "chat" && mm.channel === "proj") seenTexts.push(mm.text); };
    wb2.send(JSON.stringify({ type: "switch_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(seenTexts.includes("missed-msg"), "B 应同步到离线期间错过的消息");
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});
```

- [ ] **步骤 5：运行全部测试**

运行：`npm test`
预期：全绿。若缺席同步用例偶发因时序不稳，检查等待时长（离线/重连各留足 300-1500ms 窗口）。

- [ ] **步骤 6：Commit**

```bash
git add src/node.js src/node.integration.test.js
git commit -m "feat: 节点间 history-sync 缺席消息增量拉取与归并"
```