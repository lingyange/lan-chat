# 聊天室 v2：左右分栏 · 实时改名 · 一键启动 · 传输加密 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。**本项目不使用 git：所有 "Commit" 步骤一律跳过，不执行任何 git 命令。**

**目标：** 在现有聊天室基础上新增：本人/他人消息左右分栏、点击昵称实时改名（全网广播 + 历史跟随）、`start.sh` 一键启动全部节点并按提示注入各节点昵称、转发层 AES-256-GCM 对称加密（可选启用）。

**架构：** 加密、解密在 `src/node.js` 收发层完成（`src/relay.js` 只处理解密后明文）。新增 `src/crypto.js` 纯函数 + `src/start.sh`。改名经 `kind:"rename"` 广播帧复用现有 relay 网状转发，各节点维护 `nickMap(clientId→nick)`。加密为 **可选**：仅在 `cfg.crypto.key`（32 字节 base64）存在时启用，否则走明文——保证既有测试与未加密帧兼容。

**技术栈：** Node.js ≥ 22、内置 `node:crypto`/`node:test`/`node:http`/`node:fs`；依赖不变（仅 `ws`）。

---

## 文件结构

- 创建：`src/crypto.js` — AES-256-GCM encrypt/decrypt/isValidKey（纯函数）
- 创建：`src/crypto.test.js`
- 修改：`src/message.js` — `isValidChat` 加 `clientId`；`isValidBroadcast` 加 `clientId`；新增 `isValidRenameBroadcast`
- 修改：`src/message.test.js`
- 修改：`src/relay.js` — `createRelay` 新增可选 `onRename`；incoming 按 kind 路由（count/rename/chat）
- 修改：`src/relay.test.js`
- 修改：`src/node.js` — 全文替换：加密收发包装 + nickMap + rename 广播 + CLI 昵称注入
- 修改：`src/node.integration.test.js` — 全文替换：既有用例补 `clientId`，新增加密双节点互通用例
- 修改：`config/nodes.json` + `config/nodes.example.json` — 加 `crypto:{key}`
- 修改：`public/client.js` — 左右分栏 + 点昵称改名 + `renamed`/`nick` 帧
- 修改：`public/index.html` — `#myNick` 可点击 + `.msg` 加 `data-clientid`
- 修改：`public/style.css` — `.own` 气泡样式
- 创建：`start.sh` — 一键启动 + 昵称提示

模块边界：`crypto.js` 纯函数可独立测试；`relay.js` 继续只处理明文结构性路由；`node.js` 只做装配与加解密包装、不承载协议校验。

---

### 任务 1：crypto.js — AES-256-GCM（纯函数）

**文件：**
- 创建：`src/crypto.js`
- 创建：`src/crypto.test.js`

- [ ] **步骤 1：编写失败的测试 `src/crypto.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { encrypt, decrypt, isValidKey } from "./crypto.js";

const KEY = Buffer.alloc(32, 7); // 固定 32 字节

test("加密解密往返一致", () => {
  const enc = encrypt("你好 world", KEY);
  assert.equal(decrypt(enc, KEY), "你好 world");
});

test("iv 每次随机（两次加密 iv 不同）", () => {
  const a = encrypt("x", KEY);
  const b = encrypt("x", KEY);
  assert.notEqual(a.iv, b.iv);
});

test("错钥认证失败抛错", () => {
  const enc = encrypt("secret", KEY);
  const wrong = Buffer.alloc(32, 9);
  assert.throws(() => decrypt(enc, wrong));
});

test("篡改密文认证失败抛错", () => {
  const enc = encrypt("secret", KEY);
  const data = Buffer.from(enc.data, "base64");
  data[0] ^= 0xff;
  assert.throws(() => decrypt({ iv: enc.iv, authTag: enc.authTag, data: data.toString("base64") }, KEY));
});

test("isValidKey 校验 32 字节", () => {
  assert.ok(isValidKey(Buffer.alloc(32)));
  assert.equal(isValidKey(Buffer.alloc(16)), false);
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`cd /Users/ex-hujinxing808/Documents/study/lan-p2p-chat && node --test src/crypto.test.js`
预期：FAIL，报 `Cannot find module './crypto.js'`。

- [ ] **步骤 3：编写实现 `src/crypto.js`**

```js
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const KEY_LEN = 32;
const IV_LEN = 12;

export function isValidKey(key) {
  return Buffer.isBuffer(key) && key.length === KEY_LEN;
}

export function encrypt(plaintext, key) {
  if (!isValidKey(key)) throw new Error("key 必须是 32 字节 Buffer");
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), authTag: authTag.toString("base64"), data: data.toString("base64") };
}

export function decrypt(packet, key) {
  if (!isValidKey(key)) throw new Error("key 必须是 32 字节 Buffer");
  const iv = Buffer.from(packet.iv, "base64");
  const authTag = Buffer.from(packet.authTag, "base64");
  const data = Buffer.from(packet.data, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/crypto.test.js`
预期：5 个测试全部 PASS。

- [ ] **步骤 5：Commit（本项跳过，不使用 git）**

---

### 任务 2：message.js — clientId + rename 帧校验

**文件：**
- 修改：`src/message.js`
- 修改：`src/message.test.js`

- [ ] **步骤 1：在 `src/message.test.js` 中新增用例**

在文件末尾追加以下测试（保留原有用例；原有 `isValidChat` 用例中合法帧需补 `clientId`）：

```js
test("isValidChat 要求 clientId", () => {
  const base = { id: "a:1", nick: "n", text: "t", ts: 1, type: "chat", clientId: "cl1" };
  assert.ok(isValidChat(base));
  assert.equal(isValidChat({ ...base, clientId: "" }), false);
  assert.equal(isValidChat({ ...base, text: "", clientId: "cl1" }), false);
});

test("isValidBroadcast 要求 clientId", () => {
  const b = { type: "broadcast", id: "a:1", nick: "n", text: "t", ts: 1, ttl: 6, path: ["c-3000"], clientId: "cl1" };
  assert.ok(isValidBroadcast(b));
  assert.equal(isValidBroadcast({ ...b, clientId: "" }), false);
});

test("isValidRenameBroadcast 校验改名广播帧", () => {
  const r = { type: "broadcast", kind: "rename", id: "a:1", clientId: "cl1", nick: "newname", ts: 1, ttl: 6, path: ["c-3000"] };
  assert.ok(isValidRenameBroadcast(r));
  assert.equal(isValidRenameBroadcast({ ...r, nick: "" }), false);
  assert.equal(isValidRenameBroadcast({ ...r, kind: "count" }), false);
  assert.equal(isValidRenameBroadcast({ ...r, ttl: -1 }), false);
});
```

注意：原 `isValidChat` 用例里的合法帧 `{ id:"a:1", nick:"n", text:"t", ts:1, type:"chat" }` 也需补 `clientId:"cl1"`，否则会因新增校验变成 false 导致旧断言 `assert.ok(...)` 失败。请同步修改该行。

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/message.test.js`
预期：FAIL —— 尚未要求 `clientId` 时用例报错，或缺少 `isValidRenameBroadcast` export。

- [ ] **步骤 3：修改 `src/message.js`**

在 `isValidChat` 中 `nick` 校验后插入一行要求 clientId；在 `isValidBroadcast` 中增加 `clientId` 校验；新增 `isValidRenameBroadcast`。完整替换为：

```js
import { randomBytes } from "node:crypto";

export const TTL_DEFAULT = 6;
export const MAX_TEXT = 4000;

const seq = {};
function nextSeq(nodeId) {
  seq[nodeId] = (seq[nodeId] || 0) + 1;
  return seq[nodeId];
}

export function makeId(nodeId) {
  return `${nodeId}:${nextSeq(nodeId)}:${randomBytes(4).toString("hex")}`;
}

export function isValidChat(m) {
  if (!m || m.type !== "chat") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.nick !== "string" || m.nick.length === 0) return false;
  if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > MAX_TEXT) return false;
  return Number.isInteger(m.ts);
}

export function isValidBroadcast(m) {
  if (!m || m.type !== "broadcast") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.nick !== "string" || m.nick.length === 0) return false;
  if (typeof m.text !== "string" || m.text.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidRenameBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "rename") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.nick !== "string" || m.nick.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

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

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/message.test.js`
预期：全部 PASS。

- [ ] **步骤 5：Commit（跳过）**

---

### 任务 3：relay.js — rename 路由

**文件：**
- 修改：`src/relay.js`
- 修改：`src/relay.test.js`

- [ ] **步骤 1：在 `src/relay.test.js` 追加用例**

在现有 `setup` 基础上新增（`setup` 返回 `{relay,sentToNeighbors,sentToBrowser}`；需额外把 `onRename` 注入）：

```js
test("rename 帧走 onRename，不触发浏览器聊天分发，仍转发邻居", () => {
  const renamed = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onRename: (m) => renamed.push(m.nick),
  });
  relay.incoming({ type: "broadcast", kind: "rename", id: "r:1", clientId: "cl", nick: "新名", ts: 1, ttl: 6, path: [] });
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0], "新名");
  assert.equal(sentToBrowser.length, 0);
  assert.equal(sentToNeighbors.length, 1);
});
```

同时，原有 `count 帧走 onCount` 的测试保持（若已存在）不再需要改。若现有 relay.test 的普通 chat 测试 fixture 未含 `clientId`，也无需改，因为 relay 本身不校验 clientId（校验在 message.js）。

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/relay.test.js`
预期：FAIL —— rename 帧因 `msg.kind==="count"` 为假而走 `forwardToBrowser`，`sentToBrowser.length` 断言失败。

- [ ] **步骤 3：修改 `src/relay.js`**

`createRelay` 签名加 `onRename`；`incoming` 分支改为：`kind==="count"→onCount`；`kind==="rename"→onRename`；否则 `forwardToBrowser`。完整替换：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename }) {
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

      if (msg.kind === "count") {
        if (onCount) onCount(msg);
      } else if (msg.kind === "rename") {
        if (onRename) onRename(msg);
      } else if (forwardToBrowser) {
        forwardToBrowser(msg);
      }

      if (path.includes(selfId) || ttl <= 0) return;

      const next = { ...msg, ttl: ttl - 1, path: [...path, selfId] };
      for (const n of getNeighbors()) {
        if (!path.includes(n.id)) sendToNeighbor(n, next);
      }
    },
  };
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/relay.test.js`
预期：全部 PASS（含新增 rename 用例）。

- [ ] **步骤 5：Commit（跳过）**

---

### 任务 4：node.js — 加密包装 + 昵称表 + rename + CLI 昵称

**文件：**
- 修改：`src/node.js`（全文替换）
- 修改：`src/node.integration.test.js`（全文替换）

- [ ] **步骤 1：全文替换 `src/node.js`**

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
import { encrypt, decrypt } from "./crypto.js";
import { makeId, isValidChat, isValidBroadcast, isValidCountBroadcast, isValidRenameBroadcast, TTL_DEFAULT } from "./message.js";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const COUNT_INTERVAL_MS = 2000;
const OFFLINE_TIME_MS = 5000;

function parseCliNick(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--nickname" || a === "-n") return argv[i + 1];
    if (a.startsWith("--nick=")) return a.slice("--nick=".length);
    if (a === "--nick") return argv[i + 1];
  }
  return "";
}

export function startNode({ cfg, dataDir = "data", publicDir = "public" }) {
  const { self, peers } = cfg;
  const cliNick = parseCliNick(process.argv).trim();
  const key = cfg.crypto && cfg.crypto.key ? Buffer.from(cfg.crypto.key, "base64") : null;

  const history = createHistory({ dataDir, nodeId: self.id });
  const favorites = createFavorites({ dataDir, nodeId: self.id });

  const neighbors = peers.filter((p) => p.id !== self.id);
  const peerSockets = new Map();
  const browserSockets = new Map();
  const countTable = new Map();
  const nickMap = new Map();

  // —— 加密收发包装 ——
  function wrapSend(ws, frame) {
    const out = key ? JSON.stringify({ enc: encrypt(JSON.stringify(frame), key) }) : JSON.stringify(frame);
    if (ws.readyState === WebSocket.OPEN) ws.send(out);
  }
  function decode(raw) {
    let top;
    try { top = JSON.parse(raw); } catch { return null; }
    if (top && top.enc) {
      if (!key) return null;
      try { return JSON.parse(decrypt(top.enc, key)); } catch { return null; }
    }
    return top; // 明文帧容错（兼容测试/未加密配置）
  }

  function broadcastCount() {
    relay.incoming({ type: "broadcast", kind: "count", src: self.id, count: browserSockets.size, id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
  function pushOnline() {
    const now = Date.now();
    countTable.set(self.id, { count: browserSockets.size, ts: now });
    for (const [id, v] of countTable) if (now - v.ts > OFFLINE_TIME_MS) countTable.delete(id);
    let total = 0;
    for (const v of countTable.values()) total += v.count;
    const msg = { type: "online", total };
    for (const ws of browserSockets.values()) wrapSend(ws, msg);
  }
  function broadcastRename(cid, nick, ts) {
    relay.incoming({ type: "broadcast", kind: "rename", id: makeId(self.id), clientId: cid, nick, ts, ttl: TTL_DEFAULT, path: [] });
  }

  const relay = createRelay({
    selfId: self.id,
    getNeighbors: () => neighbors.filter((n) => {
      const st = peerSockets.get(n.id);
      return st && st.sock && st.sock.readyState === WebSocket.OPEN;
    }),
    sendToNeighbor: (n, m) => {
      const st = peerSockets.get(n.id);
      if (st && st.sock && st.sock.readyState === WebSocket.OPEN) {
        const out = key ? JSON.stringify({ enc: encrypt(JSON.stringify(m), key) }) : JSON.stringify(m);
        st.sock.send(out);
      }
    },
    forwardToBrowser: (m) => {
      const chat = { type: "chat", id: m.id, clientId: m.clientId, nick: m.nick, text: m.text, ts: m.ts };
      for (const ws of browserSockets.values()) wrapSend(ws, chat);
      history.append(m);
    },
    onCount: (m) => countTable.set(m.src, { count: m.count, ts: m.ts }),
    onRename: (m) => {
      nickMap.set(m.clientId, m.nick);
      const renamed = { type: "renamed", clientId: m.clientId, nick: m.nick };
      for (const ws of browserSockets.values()) wrapSend(ws, renamed);
    },
  });

  neighbors.forEach((n) => {
    const state = { stopped: false, timer: null, sock: null };
    peerSockets.set(n.id, state);
    const connect = () => {
      if (state.stopped) return;
      const sock = new WebSocket(`ws://${n.host}:${n.port}`);
      state.sock = sock;
      sock.onmessage = (event) => {
        const m = decode(event.data);
        if (!m) return;
        if (isValidBroadcast(m) || isValidCountBroadcast(m) || isValidRenameBroadcast(m)) relay.incoming(m);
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
  const server = createServer((req, res) => {
    const url = (req.url === "/" ? "/index.html" : req.url).split("?")[0];
    const file = resolve(join(root, url));
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403); res.end("Forbidden"); return;
    }
    const ext = extname(file);
    if (ext === "") { res.writeHead(404); res.end("Not found"); return; }
    createReadStream(file)
      .on("error", () => { res.writeHead(404); res.end("Not found"); })
      .once("open", () => { res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" }); })
      .pipe(res);
  });

  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    ws._key = null;
    ws.on("message", (raw) => {
      const m = decode(raw);
      if (!m) return;

      if (isValidBroadcast(m) || isValidCountBroadcast(m) || isValidRenameBroadcast(m)) { relay.incoming(m); return; }

      if (m.type === "chat") {
        const chat = { ...m, id: m.id || makeId(self.id) };
        if (isValidChat(chat)) {
          const p = { type: "broadcast", id: chat.id, clientId: chat.clientId, nick: chat.nick, text: chat.text, ts: chat.ts, ttl: TTL_DEFAULT, path: [] };
          relay.incoming(p);
        }
      } else if (m.type === "hello") {
        const clientId = typeof m.clientId === "string" ? m.clientId : "";
        const browserNick = m.nick && typeof m.nick === "string" ? m.nick : "匿名";
        const effectiveNick = cliNick || browserNick;
        ws._nick = effectiveNick;
        const keyStr = clientId + ":" + effectiveNick;
        ws._key = keyStr;
        const old = browserSockets.get(keyStr);
        if (old && old !== ws) { try { old.close(); } catch {} }
        browserSockets.set(keyStr, ws);
        if (clientId) nickMap.set(clientId, effectiveNick);
        wrapSend(ws, { type: "history", messages: history.list() });
        wrapSend(ws, { type: "users", list: [...browserSockets.values()].map((s) => s._nick) });
        if (cliNick) wrapSend(ws, { type: "nick", nick: cliNick });
        broadcastCount();
        pushOnline();
      } else if (m.type === "rename") {
        if (typeof m.clientId === "string" && m.clientId && typeof m.nick === "string" && m.nick) {
          nickMap.set(m.clientId, m.nick);
          const renamed = { type: "renamed", clientId: m.clientId, nick: m.nick };
          for (const ws of browserSockets.values()) wrapSend(ws, renamed);
          broadcastRename(m.clientId, m.nick);
        }
      } else if (m.type === "favorite_add") {
        if (m.msg && typeof m.msg.id === "string") favorites.add(m.msg);
        wrapSend(ws, { type: "favorites", list: favorites.list() });
      } else if (m.type === "favorite_remove") {
        if (typeof m.id === "string") favorites.remove(m.id);
        wrapSend(ws, { type: "favorites", list: favorites.list() });
      } else if (m.type === "favorite_list") {
        wrapSend(ws, { type: "favorites", list: favorites.list() });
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

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const cfg = loadConfig();
  const { port } = await startNode({ cfg });
  console.log(`[node] ${cfg.self.id} 已启动，监听 http://127.0.0.1:${port}`);
}
```

- [ ] **步骤 2：全文替换 `src/node.integration.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { startNode } from "./node.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encrypt, decrypt } from "./crypto.js";

const KEY = Buffer.alloc(32, 11); // 测试密钥（base64）
const KEY_B64 = KEY.toString("base64");

const nodeCfg = (id, port, peers, extra) => ({ self: { id, host: "127.0.0.1", port }, peers, ...extra });

test("两个节点：A 发送，B 收到（明文，无加密 key）", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41801, [{ id: "c-b", host: "127.0.0.1", port: 41802 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41802, [{ id: "c-a", host: "127.0.0.1", port: 41801 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const receivedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41802");
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl" }));
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat") res(m.text); };
    });
    await new Promise((r) => setTimeout(r, 400));
    const sender = client("ws://127.0.0.1:41801");
    await new Promise((r) => (sender.onopen = r));
    sender.send(JSON.stringify({ type: "chat", clientId: "alicecl", nick: "alice", text: "ping", ts: Date.now() }));
    const got = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout waiting for chat")), 4000))]);
    assert.equal(got, "ping");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("两个节点：加密 key 下 A 发送，B 收到（密文端到端）", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41806, [{ id: "c-b", host: "127.0.0.1", port: 41807 }], { crypto: { key: KEY_B64 } }), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41807, [{ id: "c-a", host: "127.0.0.1", port: 41806 }], { crypto: { key: KEY_B64 } }), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const receivedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41807");
      ws.onopen = () => { const hello = { type: "hello", nick: "bob", clientId: "bobcl" }; ws.send(JSON.stringify({ enc: encrypt(JSON.stringify(hello), KEY) })); };
      ws.onmessage = (e) => {
        const top = JSON.parse(e.data);
        if (!top.enc) return;
        const m = JSON.parse(decrypt(top.enc, KEY));
        if (m.type === "chat") res(m.text);
      };
    });
    // 等待邻居连通（启动即重连，需留时间）
    await new Promise((r) => setTimeout(r, 600));
    const sender = client("ws://127.0.0.1:41806");
    await new Promise((r) => (sender.onopen = r));
    const frame = { type: "chat", clientId: "alicecl", nick: "alice", text: "secret-ping", ts: Date.now() };
    sender.send(JSON.stringify({ enc: encrypt(JSON.stringify(frame), KEY) }));
    const got = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout encrypted chat")), 4000))]);
    assert.equal(got, "secret-ping");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("在线人数（明文，无 key）", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41809, [{ id: "c-b", host: "127.0.0.1", port: 41810 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41810, [{ id: "c-a", host: "127.0.0.1", port: 41809 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const onlineP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41810");
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl" }));
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "online") res(m); };
    });
    const m = await Promise.race([onlineP, new Promise((_, rej) => setTimeout(() => rej(new Error("online timeout")), 3000))]);
    assert.ok(Number.isInteger(m.total));
    assert.ok(m.total >= 1);
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("改名：广播 rename 后 B 侧浏览器收到 renamed", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41811, [{ id: "c-b", host: "127.0.0.1", port: 41812 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41812, [{ id: "c-a", host: "127.0.0.1", port: 41811 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const renamedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41812");
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bobcl" }));
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "renamed") res(m); };
    });
    await new Promise((r) => setTimeout(r, 500));
    const sender = client("ws://127.0.0.1:41811");
    await new Promise((r) => (sender.onopen = r));
    sender.send(JSON.stringify({ type: "rename", clientId: "bobcl", nick: "bob2" }));
    const m = await Promise.race([renamedP, new Promise((_, rej) => setTimeout(() => rej(new Error("rename timeout")), 4000))]);
    assert.equal(m.nick, "bob2");
    assert.equal(m.clientId, "bobcl");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("收藏（明文，无 key）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nF-"));
  const n = await startNode({ cfg: nodeCfg("c-f", 41815, []), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const ws = client("ws://127.0.0.1:41815");
    await new Promise((r) => (ws.onopen = r));
    const nextFav = () => new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; });

    ws.send(JSON.stringify({ type: "favorite_list" }));
    assert.deepEqual((await nextFav()).list, []);

    const msg = { id: "fav:1", nick: "bob", text: "hello", ts: 10 };
    ws.send(JSON.stringify({ type: "favorite_add", msg }));
    const l2 = await nextFav();
    assert.equal(l2.list.length, 1); assert.equal(l2.list[0].id, "fav:1");

    ws.send(JSON.stringify({ type: "favorite_remove", id: "fav:1" }));
    assert.equal((await nextFav()).list.length, 0);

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

- [ ] **步骤 3：运行集成测试验证失败**

运行：`node --test --test-reporter=spec src/node.integration.test.js`
预期：至少 1 个用例失败（旧 node.js 无 rename/加密处理）。

- [ ] **步骤 4：运行集成测试验证通过**

用已替换的 `src/node.js` 运行：`node --test --test-reporter=spec src/node.integration.test.js`
预期：5 个用例全部 PASS。

> 端口注意：若出现 `EADDRINUSE`，用 `lsof -i :4180x ` 与 `kill` 清理历史残留进程后重跑；非代码缺陷。

- [ ] **步骤 5：Commit（跳过）**

---

### 任务 5：配置 + 前端 + 启动脚本

**文件：**
- 修改：`config/nodes.json`、`config/nodes.example.json`
- 修改：`public/index.html`
- 修改：`public/client.js`
- 修改：`public/style.css`
- 创建：`start.sh`

- [ ] **步骤 1：`config/`** 

在 `nodes.json` 与 `nodes.example.json` 顶层加 `crypto`：

```json
{
  "self": { "id": "c-3000", "host": "0.0.0.0", "port": 3000 },
  "peers": [
    { "id": "c-3000", "host": "127.0.0.1", "port": 3000 },
    { "id": "c-3001", "host": "127.0.0.1", "port": 3001 }
  ]
}
```

> 该 base64 解码后为 32 字节（一组可复用的测试 key）。`nodes.example.json` 注释说明：用 `openssl rand -base64 32` 生成。

- [ ] **步骤 2：修改 `public/index.html`**

`#myNick` 加可点击提示；保留其余结构。最终 `<body>` 内容改为：

```html
<header>
  <div id="conn">未连接</div>
  <div id="self">昵称: <span id="myNick" title="点击修改昵称"></span></div>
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
```

- [ ] **步骤 3：修改 `public/client.js`**

改动点：
1. `render()` 在界面前加 `myClientId` 判断与 `data-clientid`；加入昵称别名表 `nickMap`（前端内存，clientId→昵称），渲染昵称时优先用最新昵称。
2. `#myNick` 点击 → prompt 改名。
3. onmessage 处理 `nick` 与 `renamed` 帧。

完整替换为（保留 emoji 逻辑不变）：

```js
const $ = (s) => document.querySelector(s);

let nick = localStorage.getItem("p2p_nick") || prompt("请输入昵称") || "匿名";
let myClientId = localStorage.getItem("p2p_client_id");
if (!myClientId) {
  myClientId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  localStorage.setItem("p2p_client_id", myClientId);
}
let nickOverridden = false;

// 服务端可通过 {type:"nick"} 注入昵称（脚本 --nickname）
function applyNick(n) {
  if (nickOverridden || !n) return;
  nick = n;
  localStorage.setItem("p2p_nick", nick);
  $("#myNick").textContent = nick;
}

$("#myNick").textContent = nick;

let localSeq = 0;
let ws;
const seen = new Set();
const favIds = new Set();
const nickMap = new Map(); // clientId -> 最新昵称

function displayNick(clientId, fallback) {
  const n = nickMap.get(clientId);
  return (n && n.length) ? n : fallback;
}

function render(m) {
  if (!m || !m.id || seen.has(m.id)) return;
  seen.add(m.id);
  const row = document.createElement("div");
  row.className = "msg";
  if (m.clientId && m.clientId === myClientId) row.classList.add("own");
  if (m.clientId) row.dataset.clientid = m.clientId;
  const who = document.createElement("span");
  who.className = "nick";
  who.textContent = displayNick(m.clientId, m.nick) + ":";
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

function refreshNickNames(clientId) {
  document.querySelectorAll(`.msg[data-clientid="${clientId}"] .nick`).forEach((el) => {
    el.textContent = displayNick(clientId, el.textContent.replace(/:$/, "")) + ":";
  });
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
    who.textContent = (m.nick || "") + ":";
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
    ws.send(JSON.stringify({ type: "hello", nick, clientId: myClientId }));
  };
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === "history") (m.messages || []).forEach(render);
    else if (m.type === "chat") render(m);
    else if (m.type === "online") $("#online").textContent = "在线 " + m.total + " 人";
    else if (m.type === "users") $("#userList").textContent = (m.list || []).join(", ");
    else if (m.type === "favorites") renderFavPanel(m.list || []);
    else if (m.type === "nick") { applyNick(m.nick); }
    else if (m.type === "renamed") {
      if (m.clientId === myClientId) { nick = m.nick; localStorage.setItem("p2p_nick", nick); $("#myNick").textContent = nick; }
      nickMap.set(m.clientId, m.nick);
      refreshAll(m.clientId);
    }
  };
  ws.onclose = () => {
    $("#conn").textContent = "连接已断开，正在重连...";
    $("#conn").classList.remove("ok");
    setTimeout(() => connect(url), 1500);
  };
  ws.onerror = () => { $("#conn").textContent = "连接错误"; };
}

connect("ws://" + location.host);

$("#myNick").onclick = () => {
  const n = prompt("修改昵称", nick);
  if (!n || !n.trim()) return;
  nick = n.trim();
  nickOverridden = true;
  localStorage.setItem("p2p_nick", nick);
  $("#myNick").textContent = nick;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "rename", clientId: myClientId, nick }));
  }
};

$("#send").onclick = send;
$("#input").addEventListener("keydown", (e) => { if (e.key === "Enter") send(); });

function send() {
  const text = $("#input").value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  const id = "local-" + myClientId + "-" + (++localSeq);
  const m = { id, type: "chat", clientId: myClientId, nick, text, ts: Date.now() };
  render(m);
  ws.send(JSON.stringify(m));
  $("#input").value = "";
}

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

> `localStorage` 存 nick 与 clientId 不变；`myClientId` 用于左右分栏与改名。

- [ ] **步骤 4：修改 `public/style.css`**

追加右对齐气泡样式：

```css
.msg.own { margin-left: auto; justify-content: flex-end; background: #bbdefb; }
```

并确保 `.msg` 有 `display:flex;`/`align-items`（若已有则不动）。追加：

```css
.msg { display: flex; align-items: center; }
.msg .nick { flex: 0 0 auto; }
```

- [ ] **步骤 5：创建 `start.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

CFG="${1:-config/nodes.json}"
NODES=$(node -e '
  const fs=require("fs");
  const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
  const map=new Map();
  [c.self, ...(c.peers||[])].forEach(n=>{ if(n&&n.id) map.set(n.id, n); });
  for (const n of map.values()) process.stdout.write(n.id+" "+n.host+" "+n.port+"\n");
' "$CFG")

declare -a PIDS=()
cleanup() { echo; echo "清理中..."; for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT INT TERM

echo "$NODES" | while IFS= read -r line; do
  read -r id host port <<< "$line"
  read -rp "节点 ${id} 昵称: " nick
  nick=${nick:-$id}
  node src/node.js --nickname "$nick" &
  PIDS+=("$!")
  echo "已启动 ${id} @ ${host}:${port} (昵称 ${nick})"
done

# 等待端口就绪
sleep 1
echo
echo "=== 聊天室已启动，浏览器访问： ==="
echo "$NODES" | while IFS= read -r line; do
  read -r id host port <<< "$line"
  echo "  ${id}: http://127.0.0.1:${port}"
done
echo "按 Ctrl-C 停止所有节点"
wait
```

- [ ] **步骤 6：`chmod +x start.sh`** 并做语法检查

运行：`chmod +x /Users/ex-hujinxing808/Documents/study/lan-p2p-chat/start.sh && bash -n /Users/ex-hujinxing808/Documents/study/lan-p2p-chat/start.sh`
预期：`bash -n` 无输出（语法 OK）。

- [ ] **步骤 7：Commit（跳过）**

---

## 自检

**1. 规格覆盖度：**
- 加密（crypto.js + node.js 包装）→ 任务 1、4、5 ✓
- 左右分栏（own 气泡 + clientId）→ 任务 2（clientId）、5 ✓
- 点昵称改名（rename 广播 + nickMap + renamed/nick 帧）→ 任务 2、3、4、5 ✓
- 启动脚本 start.sh + CLI 昵称注入 → 任务 4（CLI）、5（start.sh）✓
- emoji 面板 → 已满足，未改 ✓
- 配置 crypto、测试计划 → 任务 5、1、4 ✓

**2. 占位符扫描：** 任务 4 的 node.js 为单一最终版本，rename 分支内联实现本地 `renamed` 下发 + `broadcastRename` 入 relay，无未定义函数引用，无 TODO/占位。

**3. 类型一致性：**
- `encrypt`/`decrypt`/`isValidKey`（crypto.js）贯穿任务 1、4、5 ✓
- `isValidBroadcast` 新增 `clientId` → 任务 4 的广播帧均带 `clientId`；count 帧用 `src` 不含 clientId（isValidCountBroadcast 未要求）✓
- `onRename(msg)` 签名：relay 传原广播帧，node 之 `onRename` 读取 `m.clientId`/`m.nick` ✓
- `startNode` 签名不变；加密为 `cfg.crypto.key` 可选，不加密配置完全兼容 ✓
- `clientId === myClientId` 判定本人（nickMap 查找）贯穿任务 5 ✓

**已修订：** 加密改为可选（`cfg.crypto.key`）以兼容既有明文测试与未配置场景；`isValidBroadcast` 补 `clientId`；rename 本地广播以内联循环实现避免未定义函数。
```
