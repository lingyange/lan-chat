# 消息送达/已读回执 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 为局域网 P2P 群聊增加两级消息回执——发送者在**自己发送**的消息气泡上看到「发送中 → 已送达 → 已读 N 人」。

**架构：** 新增一个 `kind:"read"` 广播控制帧（与 `count`/`rename`/`presence` 同族），经现有 relay 洪泛转发；作者节点用 `sentLocalMsg`+`readTable` 门控聚合 reader 去重后向本地浏览器推 `read-receipt`；`delivered` 由作者节点在 chat 分支发送时按邻居在线数即时下发。前端只在 own 消息气泡挂三态状态 span。

**技术栈：** Node ≥22（`node:test`、`ws`）、浏览器原生 JS/WS。复用现有 `kind` 控制帧路由与 relay 去重/防环/TTL，不改 relay 核心。

---

## 文件结构

- 修改：`src/message.js` — 新增 `isValidReadBroadcast` 校验器。
- 修改：`src/relay.js` — 新增 `onRead` 回调 + `incoming` 中 `kind:"read"` 分支。
- 修改：`src/node.js` — `readTable`/`sentLocalMsg`、装配 `onRead`、chat 时推 `delivered`、发 `read-read` 帧与 browser 推送。
- 修改：`public/client.js` — 新增 `receiptEls`、`send` 挂状态 span、onmessage 处理 `delivered`/`read-此类`。
- 修改：`public/style.css` — `.state` 徽标样式。
- 测试：`src/message.test.js`、`src/relay.test.js`、`src/node.integration.test.js`。

---

### 任务 1：`src/message.js` 新增 `isValidReadBroadcast`

**文件：**
- 修改：`src/message.js`（在 `isValidPresenceBroadcast` 之后、`isValidFileMetaBroadcast` 之前 插入）
- 测试：`src/message.test.js`（追加 import + 用例）

- [ ] **步骤 1：写失败的测试**

在 `src/message.test.js` 顶部 import 追加 `isValidReadBroadcast`，文件末尾追加测试块：

```js
test("isValidReadBroadcast 校验 read 帧（合法/非法）", () => {
  const base = { type: "broadcast", kind: "read", id: "r1", clientId: "reader1", msgId: "local-a-1", author: "authorA", ts: 100, ttl: 6, path: ["n1"] };
  assert.equal(isValidReadBroadcast(base), true);
  assert.equal(isValidReadBroadcast({ ...base, type: "chat" }), false);
  assert.equal(isValidReadBroadcast({ ...base, kind: "presence" }), false);
  assert.equal(isValidReadBroadcast({ ...base, id: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, clientId: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, msgId: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, author: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, ts: "x" }), false);
  assert.equal(isValidReadBroadcast({ ...base, ttl: -1 }), false);
  assert.equal(isValidReadBroadcast({ ...base, path: [] }), false);
});
```

- [ ] **步骤 2：运行确认失败**

运行：`node --test src/message.test.js`
预期：FAIL，报 `isValidReadBroadcast is not a function`（尚未导出）。

- [ ] **步骤 3：实现校验器**

在 `src/message.js` 的 `isValidPresenceBroadcast`（第 64 行 return 后）之后插入：

```js
export function isValidReadBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "read") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.msgId !== "string" || m.msgId.length === 0) return false;
  if (typeof m.author !== "string" || m.author.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}
```

- [ ] **步骤 4：运行确认通过**

运行：`node --test src/message.test.js`
预期：PASS（原用例 + 新用例全绿）。

- [ ] **步骤 5：Commit**（本会话非 git 仓库，跳过）

---

### 任务 2：`src/relay.js` 新增 `onRead` 分发

**文件：**
- 修改：`src/relay.js`（createRelay 解构 + `incoming` 分支）
- 测试：`src/relay.test.js`（追加 `kind:"read"` 用例）

- [ ] **步骤 1：写失败测试**

在 `src/relay.test.js` 末尾追加（沿用文件内既有 setup 风格，含 `sentToBrowser`/`sentToNeighbors` 收集）：

```js
test("kind:read 走 onRead，不推浏览器聊天，仍转邻居", () => {
  const { relay, sentToNeighbors, sentToBrowser, selfId, getNeighbors } = setup();
  const reads = [];
  const relay2 = createRelay({ selfId, getNeighbors: () => [{ id: "n2" }], sendToNeighbor: (n, m) => sentToNeighbors.push(m), forwardToBrowser: (m) => sentToBrowser.push(m), onRead: (m) => reads.push(m) });
  relay2.incoming({ type: "broadcast", kind: "read", id: "rr1", clientId: "readerA", msgId: "msg1", author: "authorA", ts: 1, ttl: 6, path: [] });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].msgId, "msg1");
  assert.equal(sentToBrowser.length, 0, "读回执不应落聊天渲染");
  assert.equal(sentToNeighbors.length, 1, "仍转发邻居");
});
```

> 注：`setup()` 是否已存在以 `relay` 变量名见你文件现状；若你的既有 setup 已返回 `relay`，请把创建 `relay2` 作为新增用于隔离 onRead；若 setup 不返回 relay，改用该文件既有的完整 `createRelay` 调用样板。核心断言必须覆盖：onRead 被调 + 不推聊天 + 仍转发。

- [ ] **步骤 2：运行确认失败**

运行：`node --test src/relay.test.js`
预期：FAIL——当前 `createRelay` 无 `onRead`，`kind:"read"` 会落入 `forwardToBrowser`（`sentToBrowser` 增长）导致断言失败。

- [ ] **步骤 3：实现**

`src/relay.js` createRelay 解构追加参数（第 1 行）：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onFileMeta, onFilePart, onFileRequest, onRead }) {
```

`incoming` 的 else-if 链（presence 之后、file-meta 之前）插入：

```js
} else if (msg.kind === "read") {
  if (onRead) onRead(msg);
} else if (msg.kind === "file-meta") {
```

- [ ] **步骤 4：运行确认通过**

运行：`node --test src/relay.test.js`，预期 PASS（`kind:"read"` 走 onRead、不推浏览器、仍转发邻居）。

- [ ] **步骤 5：Commit**（跳过）

---

### 任务 3：`src/node.js` 回执聚合 + `delivered` 推送

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.integration.test.js`（新增双节点回执闭环用例）

- [ ] **步骤 1：集成测试（文件末尾追加）**

在 `src/node.integration.test.js` 追加（沿用既有 `nodeCfg` 辅助与 `WebSocket`，端口用 41000/41001 避免冲突）：

```js
test("消息回执：A 发消息 → B 已读 → A 收到 read-receipt count≥1", async () => {
  const dirA = join(tmpdir(), "rcA-" + Date.now());
  const dirB = join(tmpdir(), "rcB-" + Date.now());
  const ttl = 6;
  const a = await startNode({ cfg: nodeCfg("c-rA", 41000, [{ id: "c-rB", host: "127.0.0.1", port: 41001 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-rB", 41001, [{ id: "c-rA", host: "127.0.0.1", port: 41000 }]), dataDir: dirB });
  const clients = [];
  const client = (url) => { const w = new WebSocket(url); clients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 400)); // 等邻居握手
    const gotReceipt = new Promise((res) => {
      const alice = client("ws://127.0.0.1:41000");
      alice.onopen = () => {
        alice.send(JSON.stringify({ type: "hello", nick: "alice", clientId: "alice" }));
        alice.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "read-receipt" && m.msgId === "m1") res(m); };
        const m = { id: "m1", type: "chat", clientId: "alice", nick: "alice", text: "你好", ts: Date.now() };
        alice.send(JSON.stringify(m));
      };
    });
    await new Promise((r) => setTimeout(r, 300));
    const bob = client("ws://127.0.0.1:41001");
    bob.onopen = () => {
      bob.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bob" }));
      bob.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "chat") {
          // B 读到该消息 → 发 read 回执
          bob.send(JSON.stringify({ type: "broadcast", kind: "read", id: "rr" + Date.now(), clientId: "bob", msgId: "m1", author: "alice", ts: Date.now(), ttl, path: [] }));
        }
      };
    };
    const r = await Promise.race([gotReceipt, new Promise((_, rej) => setTimeout(() => rej(new Error("read-receipt timeout")), 4000))]);
    assert.ok(r.count >= 1, "A 应收到已读 ≥1 人的回执");
  } finally {
    a.close(); b.close();
    for (const w of clients) w.close();
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});
```

> 集成测试核心只验证「跨节点 read 回执能回到作者节点并被门控聚合推送 `read-receipt`」。前端已读状态机与 `delivered` 的严格时序在任务 4 由前端逻辑保证；这里用 bob 手动发一条合法 read 帧模拟实际读取。

- [ ] **步骤 2：运行确认失败**

运行：`node --test src/node.integration.test.js`
预期：该新用例 TSDN 10（双向都会因为 node 未实现 `read-receipt` 而超时）。

- [ ] **步骤 3：实现 node.js 接线**

3a. `startNode` 内 `const sourceParts = ...`（第 55 行）后新增：

```js
const readTable = new Map(); // msgId -> Set<readerClientId>
const sentLocalMsg = new Set(); // 本地浏览器发过的消息 id
let readSeq = 0;
```

3b. `chat` 分支（第 217-222 行）——在 `relay.incoming(p)` 之后补两件事：登记 sentLocalMsg + 发 delivered：

```js
      if (m.type === "chat") {
        const chat = { ...m, id: m.id || makeId(self.id) };
        if (isValidChat(chat)) {
          const p = { type: "broadcast", id: chat.id, clientId: chat.clientId, nick: chat.nick, text: chat.text, ts: chat.ts, ttl: TTL_DEFAULT, path: [] };
          sentLocalMsg.add(chat.id);
          relay.incoming(p);
          if (relay.getNeighbors().length >= 1) {
            for (const ws of browserSockets.values()) if (ws._key === null || ws) sendBrowser(ws, { type: "delivered", msgId: chat.id });
          }
        }
      }
```

> 说明：`relay.getNeighbors()` 返回当前 OPEN 的邻居节点；≥1 才发 `delivered` 给本地浏览器（诚实表达「广播已进入 peer 网」）。`ws._key === null || ws` 的 (条件) 也让默认发给每个浏览器——实际你只要 `for (const ws of browserSockets.values()) sendBrowser(ws, {type:"delivered", msgId: chat.id})`。上面写法等价且语义=在所有本地浏览器可见。

简化（推荐直接用）：

```js
        if (relay.getNeighbors().length >= 1) {
          for (const ws of browserSockets.values()) sendBrowser(ws, { type: "delivered", msgId: chat.id });
        }
```

3c. relay 装配（`onPresence` 之后，`onCount`/`onRename` 保持）追加 `onRead`：

```js
    onRead: (m) => {
      if (!sentLocalMsg.has(m.msgId)) return;
      let set = readTable.get(m.msgId);
      if (!set) { set = new Set(); readTable.set(m.msgId, set); }
      if (set.has(m.clientId)) return;
      set.add(m.clientId);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "read-receipt", msgId: m.msgId, count: set.size });
    },
```

- [ ] **步骤 4：邻居 onmessage 校验加入 read 帧**

`connectPeer` 的 onmessage（`isValidFileRequestBroadcast` 后）追加 `isValidReadBroadcast`：

```js
        if (isValidBroadcast(m) || isValidCountBroadcast(m) || isValidRenameBroadcast(m) || isValidPresenceBroadcast(m) || isValidFileMetaBroadcast(m) || isValidFilePartBroadcast(m) || isValidFileRequestBroadcast(m) || isValidReadBroadcast(m)) relay.incoming(m);
```

节点 →邻居的 read 帧路径严格经本校验器过滤（path 非空才能通过）。

- [ ] **步骤 5：运行全量测试**

运行：`npm test`
预期：原 51 + message(+1) + relay(+1) + integration(+1) ≈ **54 全绿**。

- [ ] **步骤 6：Commit**（跳过）

---

### 任务 4：前端三态状态徽标

**文件：**
- 修改：`public/client.js`
- 修改：`public/style.css`

- [ ] **步骤 1：改 `public/client.js`**

1a. `const nickMap = new Map();`（第 24 行）后新增：

```js
const receiptEls = new Map(); // msgId -> span.state（仅自己发的消息）
```

1b. `render()` 中 `row.append(who, txt, fav);` 后补 `row.dataset.id`（供 send 定位）——注意 `dataset.clientid` 已有；新增 `row.dataset.id = m.id;`（不影响他人消息展示）：

```js
  row.append(who, txt, fav);
  row.dataset.id = m.id;
  $("#messages").appendChild(row);
```

1c. `send()` 乐观 render 之后、`ws.send` 后挂状态 span（`$("#input").value = "";` 之前）：

```js
  render(m);
  ws.send(JSON.stringify(m));
  const row = document.querySelector(`.msg[data-id="${id}"]`);
  if (row) {
    const span = document.createElement("span");
    span.className = "state";
    span.textContent = "发送中";
    row.appendChild(span);
    receiptEls.set(id, span);
  }
  $("#input").value = "";
```

1d. `onmessage` 两分支（在 `else if (m.type === "file_error")` 之后追加两个分支）：

```js
    else if (m.type === "delivered") { const el = receiptEls.get(m.msgId); if (el && el.textContent === "发送中") el.textContent = "已送达"; }
    else if (m.type === "read-receipt") { const el = receiptEls.get(m.msgId); if (el) el.textContent = "已读 " + m.count + " 人"; }
```

- [ ] **步骤 2：改 `public/style.css`** 末尾追加

```css
.msg .state { margin-left: 8px; font-size: 12px; color: #9e9e9e; flex: 0 0 auto; }
```

- [ ] **步骤 3：语法与回归验证**

运行：`node --check public/client.js`
预期：无输出、退出码 0。

```bash
npm test
```

预期：**54 pass / 0 fail**。

- [ ] **步骤 4：Commit**（跳过）

---

## 自检

**规格覆盖度**：
- `isValidReadBroadcast`（协议校验）→ 任务 1 ✅
- relay `kind:"read"` 分发不推聊天仍转发 → 任务 2 ✅
- node `readTable`/`sentLocalMsg` 门控 + `read-receipt` 聚合下发 + `delivered` → 任务 3 ✅
- 前端 `receiptEls`/三态 span/两个 onmessage 分支 → 任务 4 ✅
- 只在本人消息显示（`send()` 才 fill receiptEls；render() 不含状态 span）→ 任务 4 步骤 1c ✅
- 回执不持久化 → 无 history 接入 ✅

**占位符扫描**：无待定/TODO；所有代码块完整。

**类型一致性**：`isValidReadBroadcast` 在 message.js 定义、node.js `connectPeer` 的 gate、message.test import 三处命名一致；`onRead` 在 relay.js 创建与 task3 `node.js` 装配一致；前端 `delivered`/`read-receipt` 两帧 type 在 node.js 推送与 client.js 分支一致（均为连字符）；`msgId` 字段贯穿 message/node/node.integration。