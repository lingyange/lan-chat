# 聊天室增强：在线人数 / emoji / 收藏 / 渲染去重 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法跟踪进度。
>
> **重要：本项目用户明确【不使用 git】。** 因此每个任务的 "Commit" 步骤一律跳过，绝不执行任何 git 命令、不建 worktree。

**目标：** 在现有局域网 P2P 聊天室上新增全网在线人数汇总、emoji 表情库、收藏夹，并修复"断线重连后本人消息渲染两次"缺陷。

**架构：** 服务端新增 `favorites.js` 持久化模块；`relay.js` 识别 `kind:"count"` 广播控制帧路由到 `onCount` 回调（不推给浏览器聊天）；`node.js` 把 `browserSockets` 从 `Set` 改为按 `clientId+nick` 为键的 `Map`，并用定时器广播自身人数、汇总各来源后向本地浏览器发 `online` 事件；前端加在线人数、emoji 弹格、收藏按钮/面板，并用"客户端自带稳定 id + 统一 seen 过滤"修复重复渲染。

**技术栈：** Node ≥22、`node:test`、`node:http`/`node:fs`、`ws`^8、纯静态前端（无框架）。

**测试命令：** `cwd=/Users/ex-hujinxing808/Documents/study/lan-p2p-chat`，运行 `node --test "src/**/*.test.js"`。

**自启动入口**：`src/node.js` 末尾已有被守卫的 ESM 自启动块，`npm start` 正常工作；本次改动的测试均通过 `startNode()` import 调用，不触发自启动。

---

## 文件结构

- 创建：`src/favorites.js` — 收藏夹本地 JSON 持久化 `data/favorites-<nodeId>.json`
- 创建：`src/favorites.test.js`
- 修改：`src/message.js` — 新增 `isValidCountBroadcast`
- 修改：`src/message.test.js` — 新增 count 帧校验用例
- 修改：`src/relay.js` — `createRelay` 新增 `onCount`，count 帧不走浏览器分支
- 修改：`src/relay.test.js` — 新增 count 帧路由用例
- 修改：`src/node.js` — `browserSockets`→Map、在线广播/汇总、收藏处理、定时器清理
- 修改：`src/node.integration.test.js` — 新增在线人数与收藏端到端测试
- 修改：`public/index.html`、`public/client.js`
- 修改：`public/style.css`

模块边界不变：`message.js` 纯函数协议；`relay.js` 依赖注入可独立测试；`history.js`/`favorites.js` 隔离文件 IO；`node.js` 只做装配与 I/O。

---

### 任务 1：favorites.js — 收藏夹持久化

**文件：**
- 创建：`src/favorites.js`
- 创建：`src/favorites.test.js`

> 签名与 `history.js` 对齐：`createFavorites({ dataDir, nodeId })`，文件 `dataDir/favorites-<nodeId>.json`。（规格头部简写 `createFavorites({dataDir})`，但文件名需 nodeId，故与 history 一致带 nodeId。）

- [ ] **步骤 1：编写失败的测试 `src/favorites.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFavorites } from "./favorites.js";

test("add 去重并持久化，重启后仍可读，remove 移除", () => {
  const dir = mkdtempSync(join(tmpdir(), "fav-"));
  try {
    const f1 = createFavorites({ dataDir: dir, nodeId: "c-3000" });
    assert.equal(f1.add({ id: "a:1", nick: "n", text: "hi", ts: 1 }), true);
    assert.equal(f1.add({ id: "a:1", nick: "n", text: "dup", ts: 1 }), false, "同 id 去重");
    assert.equal(f1.add({}) , false, "缺少 id 拒绝");

    const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000" });
    const list = f2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, "a:1");
    assert.equal(list[0].text, "hi");

    assert.equal(f2.remove("a:1"), true);
    assert.equal(f2.remove("missing"), false);
    assert.equal(f2.list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/favorites.test.js`
预期：FAIL，报 `Cannot find module './favorites.js'`。

- [ ] **步骤 3：编写最少实现 `src/favorites.js`**

```js
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createFavorites({ dataDir, nodeId }) {
  const file = join(dataDir, `favorites-${nodeId}.json`);
  mkdirSync(dataDir, { recursive: true });

  let list = [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(raw)) list = raw;
  } catch { list = []; }

  const ids = new Set(list.map((m) => m.id));

  function persist() {
    writeFileSync(file, JSON.stringify(list));
  }

  return {
    add(msg) {
      if (!msg || typeof msg.id !== "string" || ids.has(msg.id)) return false;
      ids.add(msg.id);
      list.push(msg);
      persist();
      return true;
    },
    remove(id) {
      const i = list.findIndex((m) => m.id === id);
      if (i === -1) return false;
      ids.delete(id);
      list.splice(i, 1);
      persist();
      return true;
    },
    list() { return list; },
  };
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/favorites.test.js`
预期：1 个测试 PASS。

- [ ] **步骤 5：Skip Commit（本项目不用 git）**

---

### 任务 2：message.js — 新增 count 广播帧校验

**文件：**
- 修改：`src/message.js`（追加导出 `isValidCountBroadcast`）
- 修改：`src/message.test.js`（追加用例）

- [ ] **步骤 1：在 `src/message.test.js` 末尾追加测试**

```js
test("isValidCountBroadcast 校验在线计数帧", () => {
  const c = { type: "broadcast", kind: "count", src: "c-3000", count: 2, id: "a:1", ts: 1, ttl: 6, path: ["c-3001"] };
  assert.ok(isValidCountBroadcast(c));
  assert.equal(isValidCountBroadcast({ ...c, kind: "chat" }), false);
  assert.equal(isValidCountBroadcast({ ...c, src: "" }), false);
  assert.equal(isValidCountBroadcast({ ...c, count: "x" }), false);
  assert.equal(isValidCountBroadcast({ ...c, path: [] }), false);
  assert.equal(isValidCountBroadcast({ ...c, type: "chat" }), false);
});
```

同时把 `import` 行改为：

```js
import { makeId, isValidChat, isValidBroadcast, isValidCountBroadcast, TTL_DEFAULT } from "./message.js";
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/message.test.js`
预期：FAIL，报 `isValidCountBroadcast is not a function`。

- [ ] **步骤 3：实现 `src/message.js` 追加：

```js
export function isValidCountBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "count") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.count)) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}
```

> 说明：count 帧无 `nick`/`text`，因此现有 `isValidBroadcast` 会拒绝它；`isValidCountBroadcast` 是专用于 count 帧的补充校验，二者以 `kind` 区分。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/message.test.js`
预期：4 个测试全过（3 旧+1 新，均 PASS）。

- [ ] **步骤 5：Skip Commit**

---

### 任务 3：relay.js — count 帧路由到 onCount

**文件：**
- 修改：`src/relay.js`
- 修改：`src/relay.test.js`

- [ ] **步骤 1：在 `src/relay.test.js` 末尾追加测试**

```js
test("count 帧走 onCount，不触发浏览器聊天分发，仍转发邻居", () => {
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const countMsgs = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: (m) => sentToBrowser.push(m),
    onCount: (m) => countMsgs.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "count", src: "c-3001", count: 3, id: "cnt:1", ts: 1, ttl: 6, path: [] });
  assert.equal(countMsgs.length, 1);
  assert.equal(countMsgs[0].count, 3);
  assert.equal(sentToBrowser.length, 0, "count 帧不应推给浏览器聊天");
  assert.equal(sentToNeighbors.length, 1);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/relay.test.js`
预期：FAIL，`onCount` 使糟糕（现行 relay 不传 onCount 也不会 route，count 帧会走到 forwardToBrowser）。查看 FAIL 因 count 命中 forwardToBrowser 分支导致 sentToBrowser.length !== 0。

- [ ] **步骤 3：实现 `src/relay.js`**

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount }) {
  const seen = new Set();
  const maxSeen = 20000;

  function track(id) {
    if (seen.size >= maxSeen) seen.clear();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }

  return {
    incoming(msg) {
      if (!msg || typeof msg.id !== "string" || !track(msg.id)) return;

      const path = Array.isArray(msg.path) ? msg.path : [];
      const ttl = Number.isInteger(msg.ttl) ? msg.ttl : 6;

      // count 控制帧：路由到 onCount，不发浏览器聊天
      if (msg.kind === "count") {
        if (onCount) onCount(msg);
      } else if (forwardToBrowser) {
        forwardToBrowser(msg);
      }

      // 防环 + TTL 上限
      if (path.includes(selfId) || ttl <= 0) return;

      const next = { ...msg, ttl: ttl - 1, path: [...path, selfId] };
      for (const n of getNeighbors()) {
        if (!path.includes(n.id)) sendToNeighbor(n, next);
      }
    },
  };
}
```

> 现有 `setup()` 未传 `onCount`，因其为可选项，既有 5 测试保持通过。

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/relay.test.js`
预期：6 个测试全 PASS。

- [ ] **步骤 5：Skip Commit**

---

### 任务 4：node.js — 装配 Map/在线汇总/收藏

**文件：**
- 修改：`src/node.js`
- 修改：`src/node.integration.test.js`

> 一次性替换 `src/node.js` 为下方完整实现（它包含本任务目标）。先写集成测试并确认失败，再实现。

- [ ] **步骤 1：在 `src/node.integration.test.js` 追加两个测试**（在文件末尾追加；并且在文件顶部 import 加入 `readFileSync`）

顶部 import 改为：

```js
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
```

追加测试：

```js
test("在线人数：浏览器连接后收到 online 且 total 至少含自身", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({
    cfg: { self: { id: "c-a", host: "127.0.0.1", port: 41803 }, peers: [{ id: "c-b", host: "127.0.0.1", port: 41804 }] },
    dataDir: dirA,
  });
  const b = await startNode({
    cfg: { self: { id: "c-b", host: "127.0.0.1", port: 41804 }, peers: [{ id: "c-a", host: "127.0.0.1", port: 41803 }] },
    dataDir: dirB,
  });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const onlineP = new Promise((res, rej) => {
      const ws = client("ws://127.0.0.1:41804");
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bcl1" }));
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "online") res(m);
      };
    });
    const m = await Promise.race([
      onlineP,
      new Promise((_, rej) => setTimeout(() => rej(new Error("online timeout")), 3000)),
    ]);
    assert.ok(Number.isInteger(m.total));
    assert.ok(m.total >= 1, `期望 total>=1，得到 ${m.total}`);
  } finally {
    a.close();
    b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("收藏：add 回显并持久化，remove 移除", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nF-"));
  const n = await startNode({
    cfg: { self: { id: "c-f", host: "127.0.0.1", port: 41805 }, peers: [] },
    dataDir: dir,
  });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const ws = client("ws://127.0.0.1:41805");
    await new Promise((r) => (ws.onopen = r));

    ws.send(JSON.stringify({ type: "favorite_list" }));
    const l1 = await new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; });
    assert.deepEqual(l1.list, []);

    const msg = { id: "fav:1", nick: "bob", text: "hello", ts: 10 };
    ws.send(JSON.stringify({ type: "favorite_add", msg }));
    const l2 = await new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; });
    assert.equal(l2.list.length, 1);
    assert.equal(l2.list[0].id, "fav:1");

    ws.send(JSON.stringify({ type: "favorite_remove", id: "fav:1" }));
    const l3 = await new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; });
    assert.equal(l3.list.length, 0);

    const persisted = JSON.parse(readFileSync(join(dir, "favorites-c-f.json"), "utf8"));
    assert.equal(persisted.length, 0);
  } finally {
    n.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **步骤 2：运行确认失败**

运行：`node --test src/node.integration.test.js`
预期：至少 `favorite_list` 场景失败（现行 node.js 不处理 favorite 消息），或在线场景失败 / 超时。

- [ ] **步骤 3：实现 `src/node.js` 全文替换**

```js
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { extname, resolve, join, sep } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { fileURLToPath } from "node:url";
import { createRelay } from "./relay.js";
import { createHistory } from "./history.js";
import { createFavorites } from "./favorites.js";
import { loadConfig } from "./config.js";
import { makeId, isValidChat, isValidBroadcast, isValidCountBroadcast, TTL_DEFAULT } from "./message.js";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const COUNT_INTERVAL_MS = 2000;
const OFFLINE_TIME_MS = 5000;

export function startNode({ cfg, dataDir = "data", publicDir = "public" }) {
  const { self, peers } = cfg;
  const history = createHistory({ dataDir, nodeId: self.id });
  const favorites = createFavorites({ dataDir, nodeId: self.id });

  const neighbors = peers.filter((p) => p.id !== self.id);
  const peerSockets = new Map();
  const browserSockets = new Map(); // key=clientId:nick -> ws，保证每浏览器单活跃 socket
  const countTable = new Map(); // nodeId -> { count, ts }

  function broadcastCount() {
    relay.incoming({ type: "broadcast", kind: "count", src: self.id, count: browserSockets.size, id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
  function pushOnline() {
    const now = Date.now();
    countTable.set(self.id, { count: browserSockets.size, ts: now });
    for (const [id, v] of countTable) if (now - v.ts > OFFLINE_TIME_MS) countTable.delete(id);
    let total = 0;
    for (const v of countTable.values()) total += v.count;
    const msg = JSON.stringify({ type: "online", total });
    for (const ws of browserSockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  }

  // —— relay 装配 ——
  const relay = createRelay({
    selfId: self.id,
    getNeighbors: () => neighbors.filter((n) => {
      const st = peerSockets.get(n.id);
      return st && st.sock && st.sock.readyState === WebSocket.OPEN;
    }),
    sendToNeighbor: (n, m) => {
      const st = peerSockets.get(n.id);
      if (st && st.sock && st.sock.readyState === WebSocket.OPEN) st.sock.send(JSON.stringify(m));
    },
    forwardToBrowser: (m) => {
      const chat = { type: "chat", id: m.id, nick: m.nick, text: m.text, ts: m.ts };
      for (const ws of browserSockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(chat));
      history.append(m);
    },
    onCount: (m) => countTable.set(m.src, { count: m.count, ts: m.ts }),
  });

  // —— 邻居客户端 ——
  neighbors.forEach((n) => {
    const state = { stopped: false, timer: null, sock: null };
    peerSockets.set(n.id, state);
    const connect = () => {
      if (state.stopped) return;
      const sock = new WebSocket(`ws://${n.host}:${n.port}`);
      state.sock = sock;
      sock.onmessage = (event) => {
        let m; try { m = JSON.parse(event.data); } catch { return; }
        if (isValidBroadcast(m) || isValidCountBroadcast(m)) relay.incoming(m);
      };
      const retry = () => {
        if (state.stopped) return;
        state.timer = setTimeout(connect, 300);
      };
      sock.onerror = () => {};
      sock.onclose = retry;
    };
    connect();
  });

  const root = resolve(publicDir);

  // —— HTTP 静态 + WS 服务器 ——
  const server = createServer((req, res) => {
    const url = (req.url === "/" ? "/index.html" : req.url).split("?")[0];
    const file = resolve(join(root, url));
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403); res.end("Forbidden"); return;
    }
    const ext = extname(file);
    createReadStream(file)
      .on("error", () => { res.writeHead(404); res.end("Not found"); })
      .once("open", () => { res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" }); })
      .pipe(res);
  });

  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    ws._key = null;
    ws.on("message", (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }

      // 邻居/控制广播帧：走 relay
      if (isValidBroadcast(m) || isValidCountBroadcast(m)) { relay.incoming(m); return; }

      if (m.type === "chat") {
        const chat = { ...m, id: m.id || makeId(self.id) };
        if (isValidChat(chat)) {
          const p = { type: "broadcast", id: chat.id, nick: chat.nick, text: chat.text, ts: chat.ts, ttl: TTL_DEFAULT, path: [] };
          relay.incoming(p);
        }
      } else if (m.type === "hello") {
        ws._nick = m.nick;
        const key = String(m.clientId || "") + ":" + m.nick;
        ws._key = key;
        const old = browserSockets.get(key);
        if (old && old !== ws) { try { old.close(); } catch {} }
        browserSockets.set(key, ws);
        ws.send(JSON.stringify({ type: "history", messages: history.list() }));
        ws.send(JSON.stringify({ type: "users", list: [...browserSockets.values()].map((s) => s._nick) }));
        broadcastCount();
        pushOnline();
      } else if (m.type === "favorite_add") {
        if (m.msg && typeof m.msg.id === "string") favorites.add(m.msg);
        ws.send(JSON.stringify({ type: "favorites", list: favorites.list() }));
      } else if (m.type === "favorite_remove") {
        if (typeof m.id === "string") favorites.remove(m.id);
        ws.send(JSON.stringify({ type: "favorites", list: favorites.list() }));
      } else if (m.type === "favorite_list") {
        ws.send(JSON.stringify({ type: "favorites", list: favorites.list() }));
      }
    });
    ws.on("close", () => { if (ws._key) browserSockets.delete(ws._key); });
    ws.on("error", () => { if (ws._key) browserSockets.delete(ws._key); });
  });

  const countTimer = setInterval(() => {
    broadcastCount();
    pushOnline();
  }, COUNT_INTERVAL_MS);

  return new Promise((resolve) => {
    server.listen(self.port, () => {
      resolve({
        port: self.port,
        close() {
          clearInterval(countTimer);
          for (const ws of browserSockets.values()) { try { ws.close(); } catch {} }
          browserSockets.clear();
          for (const st of peerSockets.values()) {
            try {
              st.stopped = true;
              if (st.timer) clearTimeout(st.timer);
              if (st.sock && st.sock.readyState === WebSocket.OPEN) st.sock.close();
            } catch {}
          }
          peerSockets.clear();
          try { wss.close(); } catch {}
          try { server.close(); } catch {}
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        },
      });
    });
  });
}

// 直接运行 `node src/node.js` 时自启动（被测试 import 时不触发）
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const cfg = loadConfig();
  const { port } = await startNode({ cfg });
  console.log(`[node] ${cfg.self.id} 已启动，监听 http://127.0.0.1:${port}`);
}
```

- [ ] **步骤 4：运行全部测试验证通过**

运行：`node --test "src/**/*.test.js"`
预期：原有单测（message 4、relay 6、history 2、config 2、favorites 1）+ 集成（chat、online、favorites）全部 PASS。重点：`node --test src/node.integration.test.js` 两个新用例 PASS。

> 若因端口残留导致 EADDRINUSE：先 `lsof -iTCP:<PORT>` 找到并 kill 残留 node 进程再重跑（非代码 bug）。`COUNT_INTERVAL_MS=2000` 的 interval 已在 `close()` 用 `clearInterval` 清理，测试进程不会吊死。

- [ ] **步骤 5：Skip Commit**

---

### 任务 5：前端 public/ — emoji / 收藏 / 在线人数 / 渲染修复

**文件：**
- 修改：`public/index.html`
- 修改：`public/client.js`
- 修改：`public/style.css`

> 纯静态，无单测；以「本地启动 + 浏览器手动验证」为准。关键修复：客户端为每条发给服务器的消息分配稳定 `id` 并乐观入 `seen`；服务器回包沿用同一 id，`seen` 过滤后不再重复 → 修复"断线重连后本人消息渲染两次"。

- [ ] **步骤 1：替换 `public/index.html`**

```html
<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>局域网 P2P 聊天室</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header>
  <div id="conn">未连接</div>
  <div id="self">昵称: <span id="myNick"></span></div>
  <div id="online">在线 0 人</div>
  <div id="users">伙伴: <span id="userList"></span></div>
  <button id="favToggle">收藏 ★</button>
</header>
<section id="favPanel" class="hidden">
  <h3>收藏夹</h3>
  <div id="favList"></div>
</section>
<main id="messages"></main>
<footer>
  <button id="emojiBtn" title="选择表情">😊</button>
  <div id="emojiPanel" class="hidden"></div>
  <input id="input" placeholder="输入消息，回车发送" autocomplete="off">
  <button id="send">发送</button>
</footer>
<script src="client.js"></script>
</body>
</html>
```

- [ ] **步骤 2：替换 `public/client.js`**

```js
const $ = (s) => document.querySelector(s);

let nick = localStorage.getItem("p2p_nick") || prompt("请输入昵称") || "匿名";
localStorage.setItem("p2p_nick", nick);
$("#myNick").textContent = nick;

let clientId = localStorage.getItem("p2p_client_id");
if (!clientId) {
  clientId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  localStorage.setItem("p2p_client_id", clientId);
}

let localSeq = 0;
let ws;
const seen = new Set();
const favIds = new Set();

function render(m) {
  if (!m || !m.id || seen.has(m.id)) return;
  seen.add(m.id);
  const row = document.createElement("div");
  row.className = "msg";
  const who = document.createElement("span");
  who.className = "nick";
  who.textContent = m.nick + ":";
  const txt = document.createElement("span");
  txt.textContent = m.text;
  const fav = document.createElement("button");
  fav.className = "fav";
  fav.textContent = favIds.has(m.id) ? "★" : "☆";
  fav.onclick = () => toggleFav(m);
  row.append(who, txt, fav);
  $("#messages").appendChild(row);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}

function toggleFav(m) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const add = !favIds.has(m.id);
  if (add) ws.send(JSON.stringify({ type: "favorite_add", msg: m }));
  else ws.send(JSON.stringify({ type: "favorite_remove", id: m.id }));
}

function renderFavPanel(list) {
  favIds.clear();
  list.forEach((m) => favIds.add(m.id));
  const box = $("#favList");
  box.innerHTML = "";
  list.forEach((m) => {
    const row = document.createElement("div");
    row.className = "msg favrow";
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = m.nick + ":";
    const txt = document.createElement("span");
    txt.textContent = m.text;
    const rm = document.createElement("button");
    rm.className = "fav";
    rm.textContent = "★ 取消";
    rm.onclick = () => toggleFav(m);
    row.append(who, txt, rm);
    box.appendChild(row);
  });
}

function connect(url) {
  ws = new WebSocket(url);
  ws.onopen = () => {
    $("#conn").textContent = "已连接 " + url;
    $("#conn").classList.add("ok");
    ws.send(JSON.stringify({ type: "hello", nick, clientId }));
  };
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === "history") (m.messages || []).forEach(render);
    else if (m.type === "chat") render(m);
    else if (m.type === "online") $("#online").textContent = "在线 " + m.total + " 人";
    else if (m.type === "users") $("#userList").textContent = (m.list || []).join(", ");
    else if (m.type === "favorites") renderFavPanel(m.list || []);
  };
  ws.onclose = () => {
    $("#conn").textContent = "连接已断开，正在重连...";
    $("#conn").classList.remove("ok");
    setTimeout(() => connect(url), 1500);
  };
  ws.onerror = () => { $("#conn").textContent = "连接错误"; };
}

connect("ws://" + location.host);

$("#send").onclick = send;
$("#input").addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });

function send() {
  const text = $("#input").value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  const id = "local-" + clientId + "-" + (++localSeq);
  const m = { id, type: "chat", nick, text, ts: Date.now() };
  render(m);                       // 乐观入 seen
  ws.send(JSON.stringify(m));      // 服务器沿用 id 回显，seen 过滤不重复
  $("#input").value = "";
}

// —— emoji ——
$("#emojiBtn").onclick = () => $("#emojiPanel").classList.toggle("hidden");
$("#favToggle").onclick = () => {
  $("#favPanel").classList.toggle("hidden");
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "favorite_list" }));
};
const EMOJIS = ["😀", "😁", "😂", "🤣", "😊", "😍", "😘", "😎", "🤗", "😇", "🙂", "😉", "😜", "🤔", "🙃", "😴", "🤤", "😭", "😤", "😡", "👍", "👎", "👌", "✌️", "🤝", "🙏", "💪", "👏", "🎉", "❤️", "💔", "✨"];
EMOJIS.forEach((e) => {
  const b = document.createElement("button");
  b.textContent = e;
  b.onclick = () => insertEmoji(e);
  $("#emojiPanel").appendChild(b);
});
function insertEmoji(e) {
  const el = $("#input");
  el.focus();
  el.setRangeText(e, el.selectionStart, el.selectionEnd, "end");
  $("#emojiPanel").classList.add("hidden");
}
```

> 说明：index.html 步骤 1 已把收藏按钮写成 `<button id="favToggle">收藏 ★</button>`，与 client.js 的 `$("#favToggle")` 保持一致。

- [ ] **步骤 3：替换 `public/style.css`**（在原文基础上追加以下规则）

```css
/* 新增：在线人数 / 收藏 / emoji */
#online { color: #a5d6a7; }
.hidden { display: none; }
#favPanel { padding: 8px 14px; background: #fff3e0; border-bottom: 1px solid #ffcc80; max-height: 180px; overflow-y: auto; }
#favPanel h3 { margin: 0 0 6px; font-size: 13px; color: #e65100; }
#favList .msg { margin-bottom: 4px; }
button.fav { margin-left: 8px; cursor: pointer; background: none; border: none; color: #e65100; font-size: 14px; }
#emojiPanel { position: absolute; bottom: 56px; left: 8px; background: #fff; border: 1px solid #ccc; border-radius: 8px; padding: 6px; display: grid; grid-template-columns: repeat(8, 1fr); gap: 4px; z-index: 10; }
#emojiPanel button { font-size: 18px; border: none; background: none; cursor: pointer; }
#emojiBtn { font-size: 18px; border: none; background: none; cursor: pointer; }
```

> `public/style.css` 保留原 body/header/footer 布局。若原文无 `#favPanel` 等规则，整体不改写旧文件，仅在文件末尾追加。

- [ ] **步骤 4：本地启动手动验证**

运行：`node src/node.js`（端口 3000）。
浏览器打开 `http://127.0.0.1:3000`。预期：
1. 出现昵称输入，发送一条 emoji/文本，实时显示一次（不重复）。
2. 断开服务器（Ctrl+C）再启动，等 1.5s 自动重连，重连后再发一条，不出现「本人连发两条」。
3. 点 😊 弹出 emoji 格，点击插入光标处。
4. 顶部显示「在线 N 人」。
5. 点消息旁 ☆ 收藏，顶部收藏按钮展开面板可见该条；点★/取消 移除。

- [ ] **步骤 5：Skip Commit**

---

## 自检

**1. 规格覆盖度：**
- 收藏夹持久化 `favorites-<nodeId>.json` → 任务1 ✓
- count 帧校验 → 任务2 ✓
- relay 把 count 路由到 onCount 不推浏览器 → 任务3 ✓
- node：browserSockets→Map、在线广播/汇总/离线剔除、收藏处理 → 任务4 ✓
- 前端 online/emoji/收藏/渲染去重 → 任务5 ✓
- 测试计划（message、relay、favorites、node.integration）→ 任务1-4 ✓
- 兼容性（`isValidBroadcast` 接受无 kind 旧帧；更新 on-ws 同步）✓

所有任务的函数签名一致：`createFavorites({dataDir,nodeId})`、`isValidCountBroadcast`、`createRelay({selfId,getNeighbors,sendToNeighbor,forwardToBrowser,onCount})`、`startNode({cfg,dataDir,publicDir})`；`browserSockets` 的 value 是 ws、key 是 `clientId:nick`。

**2. 占位符扫描：** 无 TODO / 无 "添加适当错误处理"。每步含完整代码与命令。

**3. 类型一致性：** `browserSockets.values()` 在前端迭代中以 ws 对象被 `forwardToBrowser`/`pushOnline` 使用；key 规则任务4/5 相同（前端 hello 传 `clientId`，服务端拼 `String(m.clientId||"")+":"+m.nick`）✓。relay 的 `onCount` 在 node 里 `countTable.set(m.src,{count,ts})`，与广播帧字段 `src/count/ts` 一致 ✓。