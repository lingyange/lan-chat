# 浏览器离线优先（Offline-First）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 浏览器以 IndexedDB 为权威消息源：断线时仍可阅读已收历史、可发送文本（写入离线 outbox），重连后自动补发并按 id 幂等合并；离线仅支持文本（文件/图片仍要求在线）。

**架构：** 新增 `db.js`（IDB promise 封装，暴露 `window.OfflineStore`）与 `offline.js`（纯逻辑也算 node 可测）。`client.js` 改为「IDB 权威源」：`#messages` 始终由 `render`/`renderFile` 经 `store.upsertMessage` 决定是否新增渲染；在线消息/历史仅按 id 去重 upsert；离线发送写入 outbox，断线 `ws.onopen` 时 `flushOutbox` 按序补发。

**技术栈：** 浏览器原生 JS（classic script）、IndexedDB、`ws`。无新依赖、不改 package.json、不加代码注释。

---

### 文件结构

- 创建 `public/db.js`：IDB 封装（仓库 `messages` keyPath `[channel,id]`、`outbox` keyPath `id`）。
- 创建 `public/offline.js`：纯逻辑（`makeLocalId`/`mergeIncoming`/`indexOutboundMsgs`）+ node 可测 UMD 尾。
- 修改 `public/index.html`：`client.js` 之前引入 `db.js`、`offline.js`。
- 修改 `public/client.js`：接入 store/online/flush、改写 render/renderFile/send/onopen/onclose/channel-deleted。
- 测试：新增 `src/offline.test.js`（node 单测，针对 offline.js）；浏览器 JS 用 `node --check`。

---

### 任务 1：public/offline.js 纯逻辑 + 单测

**文件：**
- 创建：`public/offline.js`
- 测试：`src/offline.test.js`

- [ ] **步骤 1：写失败测试**

创建 `src/offline.test.js`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { makeLocalId, mergeIncoming, indexOutboundMsgs } from "../public/offline.js";

test("makeLocalId 结构与页面内递增", () => {
  const a = makeLocalId("proj", "c1");
  const b = makeLocalId("proj", "c1");
  assert.match(a, /^c:proj:c1:/);
  assert.notEqual(a, b);
  const tsA = a.split(":")[3];
  const seqA = +a.split(":")[4];
  const c = makeLocalId("proj", "c1");
  assert.ok(+c.split(":")[4] > seqA || c.split(":")[3] > tsA);
});
test("mergeIncoming 按 id 判重，isNew 与 index 正确", () => {
  const list = [{ id: "a" }, { id: "b" }];
  assert.deepEqual(mergeIncoming(list, { id: "b" }), { isNew: false });
  const r = mergeIncoming(list, { id: "c" });
  assert.equal(r.isNew, true);
  assert.equal(r.index, 2);
});
test("indexOutboundMsgs 按 created 稳定先入先出", () => {
  const o = [{ id: "o1", created: 1 }, { id: "o2", created: 1 }, { id: "o3", created: 2 }];
  const ids = indexOutboundMsgs(o).map((x) => x.id);
  assert.deepEqual(ids, ["o1", "o2", "o3"]);
});
```

- [ ] **步骤 2：运行确认失败**

运行：`node --test src/offline.test.js`
预期：红，报 `Cannot find module '../public/offline.js'`。

- [ ] **步骤 3：实现 `public/offline.js`**

```js
(function (global) {
  "use strict";

  let localSeq = 0;

  function makeLocalId(channel, clientId) {
    return "c:" + channel + ":" + clientId + ":" + Date.now() + ":" + (++localSeq);
  }

  function mergeIncoming(list, msg) {
    if (!msg || !msg.id) return { isNew: false };
    const i = list.findIndex((m) => m.id === msg.id);
    if (i >= 0) return { isNew: false, index: i };
    return { isNew: true, index: list.length };
  }

  function indexOutboundMsgs(outbox) {
    return outbox.slice().sort((a, b) => (Number(a.created) - Number(b.created)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  const api = { makeLocalId, mergeIncoming, indexOutboundMsgs };
  global.OfflineUtil = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
```

- [ ] **步骤 4：运行通过**

运行：`node --test src/offline.test.js`
预期：PASS（3 用例）。

- [ ] **步骤 5：Commit**

```bash
git add public/offline.js src/offline.test.js
git commit -m "feat(offline): offline.js 纯逻辑与单测"
```

---

### 任务 2：`public/db.js` IndexedDB 封装

**文件：**
- 创建：`public/db.js`

- [ ] **步骤 1：实现**

```js
(function (global) {
  "use strict";

  const DB_NAME = "lan-p2p-chat";
  const DB_VER = 1;
  const STORE_MESSAGES = "messages";
  const STORE_OUTBOX = "outbox";

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) { reject(new Error("no-idb")); return; }
      const req = global.indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
          const s = db.createObjectStore(STORE_MESSAGES, { keyPath: ["channel", "id"] });
          s.createIndex("channel", "channel", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          db.createObjectStore(STORE_OUTBOX, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  const memory = { messages: new Map(), outbox: new Map() };

  function create() {
    let db = null;
    const ready = openDb().then((d) => { db = d; }).catch(() => { db = null; });

    function store(name, mode) { return db.transaction(name, mode).objectStore(name); }

    function getAll(channel) {
      if (channel == null) {
        return ready.then(() => {
          if (!db) return [...memory.messages.values()];
          return new Promise((res, rej) => {
            const r = store(STORE_MESSAGES, "readonly").getAll();
            r.onsuccess = () => res(r.result || []);
            r.onerror = () => rej(r.error);
          });
        });
      }
      return ready.then(() => {
        if (!db) return [...memory.messages.values()].filter((m) => m.channel === channel);
        return new Promise((res, rej) => {
          const idx = store(STORE_MESSAGES, "readonly").index("channel");
          const r = idx.getAll(IDBKeyRange.only(channel));
          r.onsuccess = () => res(r.result || []);
          r.onerror = () => rej(r.error);
        });
      });
    }

    function upsertMessage(msg) {
      const m = Object.assign({ channel: "general" }, msg);
      return ready.then(() => {
        if (!db) { memory.messages.set(m.channel + "|" + m.id, m); return false; }
        return new Promise((res, rej) => {
          const t = db.transaction(STORE_MESSAGES, "readwrite");
          const s = t.objectStore(STORE_MESSAGES);
          const found = s.get([m.channel, m.id]);
          found.onsuccess = () => {
            if (found.result) { res(false); return; }
            s.add(m);
            res(true);
          };
          found.onerror = () => rej(found.error);
        });
      });
    }

    function deleteChannel(channel) {
      return ready.then(() => {
        if (!db) { for (const [k, v] of memory.messages) if (v.channel === channel) memory.messages.delete(k); return; }
        return new Promise((res, rej) => {
          const t = db.transaction(STORE_MESSAGES, "readwrite");
          const idx = t.objectStore(STORE_MESSAGES).index("channel");
          const r = idx.openKeyCursor(IDBKeyRange.only(channel));
          r.onsuccess = () => {
            const cur = r.result;
            if (!cur) { res(); return; }
            t.objectStore(STORE_MESSAGES).delete(cur.primaryKey);
            cur.continue();
          };
          r.onerror = () => rej(r.error);
        });
      });
    }

    function enqueue(item) {
      return ready.then(() => {
        if (!db) { memory.outbox.set(item.id, item); return; }
        return new Promise((res, rej) => {
          const t = db.transaction(STORE_OUTBOX, "readwrite");
          t.objectStore(STORE_OUTBOX).add(item);
          t.oncomplete = () => res();
          t.onerror = () => rej(t.error);
        });
      });
    }

    function listOutbox() {
      return ready.then(() => {
        if (!db) return [...memory.outbox.values()];
        return new Promise((res, rej) => {
          const r = store(STORE_OUTBOX, "readonly").getAll();
          r.onsuccess = () => res(r.result || []);
          r.onerror = () => rej(r.error);
        });
      });
    }

    function clearOutbox(ids) {
      return ready.then(() => {
        if (!db) { ids.forEach((i) => memory.outbox.delete(i)); return; }
        const t = db.transaction(STORE_OUTBOX, "readwrite");
        ids.forEach((i) => { const r = t.objectStore(STORE_OUTBOX).delete(i); r.onerror = () => {}; });
      });
    }

    return {
      getAvailable: () => Boolean(db),
      open: ready,
      getAll,
      upsertMessage,
      deleteChannel,
      enqueue,
      listOutbox,
      clearOutbox,
    };
  }

  global.OfflineStore = { create };
})(typeof globalThis !== "undefined" ? globalThis : window);
```

- [ ] **步骤 2：语法校验**

运行：`node --check public/db.js && node --check public/offline.js`
预期：SYNTAX_OK，无输出错误。

- [ ] **步骤 3：Commit**

```bash
git add public/db.js
git commit -m "feat(offline): db.js IndexedDB 消息/出队封装"
```

---

### 任务 3：`public/index.html` 引入脚本

**文件：**
- 修改：`public/index.html`（`<script src="client.js">` 之前）

- [ ] **步骤 1：插入两个脚本标签**

在 `public/index.html` 中 `client.js` 的 `<script ...>`（现约 line71）之前插入：

```html
  <script src="db.js"></script>
  <script src="offline.js"></script>
```

- [ ] **步骤 2：Commit**

```bash
git add public/index.html
git commit -m "feat(offline): index.html 引入 db/offline 脚本"
```

---

### 任务 4：`public/client.js` 接入离线优先

**文件：**
- 修改：`public/client.js`

- [ ] **步骤 1：顶部初始化 store/online/渲染辅助**

在 `let currentChannel = "general";`（line 27）之后加入：

```js
let store = window.OfflineStore.create();
let online = false;
```

- [ ] **步骤 2：新增 store 渲染辅助 + 改写 render/renderFile**

把 `render(m)`（line 96-123）整体改为「先 upsert 入库，新消息且属当前频道才进 DOM」：

```js
async function render(m) {
  if (!m || !m.id) return;
  const ch = (m.channel || "general");
  const wasNew = await store.upsertMessage(Object.assign({}, m, { channel: ch }));
  if (!wasNew || ch !== currentChannel || seen.has(m.id)) return;
  seen.add(m.id);
  const row = document.createElement("div");
  row.className = "msg";
  row.dataset.id = m.id;
  if (m.clientId && m.clientId === myClientId) row.classList.add("own");
  if (m.clientId) row.dataset.clientid = m.clientId;
  const isOwn = m.clientId === myClientId;
  if (!isOwn) {
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = displayNick(m.clientId, m.nick) + ":";
    row.appendChild(who);
  }
  const content = document.createElement("span");
  content.className = "content";
  const txt = document.createElement("span");
  txt.textContent = m.text;
  const fav = document.createElement("button");
  fav.className = "fav";
  fav.textContent = favIds.has(m.id) ? "★" : "☆";
  fav.onclick = () => toggleFav(m);
  content.append(txt, fav);
  row.appendChild(content);
  $("#messages").appendChild(row);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}

async function renderFile(m) {
  if (!m || !m.fileId) return;
  const ch = (m.channel || "general");
  const id = m.id || ("file:" + m.fileId);
  const msg = Object.assign({}, m, { channel: ch, id });
  const wasNew = await store.upsertMessage(msg);
  if (!wasNew || seen.has(id)) return;
  seen.add(id);
  const url = m.url || "/file/" + m.fileId;
  const isImage = m.mime && m.mime.startsWith("image/") && m.size <= INLINE_MAX;
  const row = document.createElement("div");
  row.className = "msg " + (isImage ? "img" : "file");
  if (m.clientId) row.dataset.clientid = m.clientId;
  if (m.clientId && m.clientId === myClientId) row.classList.add("own");
  const isOwn = m.clientId === myClientId;
  if (!isOwn) {
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = displayNick(m.clientId, m.nick) + ":";
    row.appendChild(who);
  }
  const content = document.createElement("span");
  content.className = "content";
  if (isImage) {
    const img = document.createElement("img");
    img.src = url; img.alt = m.name;
    img.onclick = () => {
      lightboxUrl = url;
      $("#lightboxImg").src = url;
      $("#lightbox").classList.remove("hidden");
    };
    content.appendChild(img);
  } else {
    const a = document.createElement("a");
    a.href = url; a.download = m.name; a.className = "file";
    a.textContent = "📄 " + m.name;
    content.appendChild(a);
  }
  row.appendChild(content);
  $("#messages").appendChild(row);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}
```

新增「从仓库渲染某频道」函数（放在 `renderFile` 之后）：

```js
async function renderChannelFromStore(ch) {
  currentChannel = ch;
  seen.clear();
  $("#messages").textContent = "";
  const list = await store.getAll(ch);
  for (const msg of list) {
    if (msg.fileId && msg.text === undefined) renderFile(msg);
    else render(msg);
  }
}
```

- [ ] **步骤 3：改写 send()（在线发送 + 离线入队）**

把 `send()`（line 391-401）整体替换：

```js
function send() {
  const text = $("#input").value.trim();
  if (!text) return;
  const answer = ws && ws.readyState === WebSocket.OPEN;
  if (!answer) {
    const out = {
      id: window.OfflineUtil.makeLocalId(currentChannel, myClientId),
      channel: currentChannel, text, nick, clientId: myClientId, ts: Date.now(), created: Date.now(),
    };
    store.enqueue(out).then(() => {
      render({ type: "chat", id: out.id, clientId: myClientId, nick, text, ts: out.ts, channel: currentChannel });
      toast("已离线，消息已暂存，联网后自动发送", "info");
    });
    $("#input").value = "";
    return;
  }
  const id = "local-" + myClientId + "-" + Date.now() + "-" + (++localSeq);
  const m = { id, type: "chat", clientId: myClientId, nick, text, ts: Date.now(), channel: currentChannel };
  render(m);
  const row = $("#messages").querySelector('.msg[data-id="' + id + '"]');
  if (row) { const st = document.createElement("span"); st.className = "state"; st.textContent = "发送中"; row.appendChild(st); receiptEls.set(id, st); }
  ws.send(JSON.stringify(m));
  $("#input").value = "";
}
```

- [ ] **步骤 4：改写 connect() 的 onopen/onclose + flushOutbox**

把 `connect(url)` 的 `onopen`（line 205-209）替换为：

```js
ws.onopen = () => {
  online = true;
  $("#conn").textContent = "已连接 " + url;
  $("#conn").classList.add("ok");
  ws.send(JSON.stringify({ type: "hello", nick, clientId: myClientId }));
  flushOutbox();
  if (currentChannel) ws.send(JSON.stringify({ type: "switch_channel", channel: currentChannel }));
};
```

把 `onclose`（line 258-262）替换为：

```js
ws.onclose = () => {
  online = false;
  $("#conn").textContent = "连接已断开，正在重连...";
  $("#conn").classList.remove("ok");
  setTimeout(() => connect(url), 1500);
};
```

在 `onclose` 之后新增：

```js
async function flushOutbox() {
  const items = await store.listOutbox();
  for (const m of window.OfflineUtil.indexOutboundMsgs(items)) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "chat", id: m.id, clientId: m.clientId, nick: m.nick, text: m.text, ts: m.ts, channel: m.channel }));
    store.clearOutbox([m.id]);
  }
}
```

- [ ] **步骤 5：channel-deleted 分支 + switchChannel 联动**

把 `channel-deleted` 分支（line 245-251）里、`knownChannels.delete(m.channel)` 之后加：

```js
store.deleteChannel(m.channel);
```

把 `switchChannel(c)`（line 362-369）改为从仓库渲染：

```js
function switchChannel(c) {
  if (!/^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,32}$/.test(c)) return;
  currentChannel = c;
  renderChannels();
  renderChannelFromStore(c);
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "switch_channel", channel: c }));
}
```

- [ ] **步骤 6：语法校验**

运行：`node --check public/client.js`
预期：SYNTAX_OK，无错误。

- [ ] **步骤 7：全量回归**

运行：`npm test`
预期：109 用例全绿（新增 offline 用例 + 既有不回归）。浏览器端为手动 E2E（见任务 5）。

- [ ] **步骤 8：Commit**

```bash
git add public/client.js
git commit -m "feat(offline): client 接入 IDB 权威源与离线发送队列"
```

---

### 任务 5：收尾与文档

**文件：**
- 创建：`docs/superpowers/specs/2026-09-03-offline-first-design.md`（规格已写于 brainstorming，若存在则复用）
- 手动 E2E 清单（无自动化浏览器测试，仅记录说明）

- [ ] **步骤 1：补充手工验证说明（不写文件，仅在对话记录）**

步骤：
1. 启动节点，浏览器进 `general` 收发若干消息，刷新页面确认历史仍在（IDB 权威源）。
2. 杀节点，浏览器仍可读取已收历史，`#messages` 已暂存文本并 toast「已离线…暂存」。
3. 重启节点，浏览器 `onopen` 后自动补发 outbox 消息，对端可收到；当前频道 reconcile 后历史含离线消息。
4. 删除频道后，该频道本地消息从 IDB 移除（`store.deleteChannel`）。

- [ ] **步骤 2：全量最终回归**

运行：`npm test`
预期：全绿。`node --check` 三个浏览器 JS 均 SYNTAX_OK。

- [ ] **步骤 3：提交设计文档（若新写）**

```bash
git add docs/superpowers/specs/2026-09-03-offline-first-design.md
git commit -m "docs(offline): 离线优先设计规格"
```

自检：任务覆盖规格全部要素（存储层、纯逻辑、接入、日志、边界）。无占位符。离线发仅文本、IDB 权威源、渲染入口统一 render/renderFile + renderChannelFromStore、退出在 clearOutbox/deleteChannel 收敛。收尾。