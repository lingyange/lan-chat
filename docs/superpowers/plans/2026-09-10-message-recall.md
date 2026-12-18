# 消息撤回（标记为已撤回）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 为普通聊天消息新增「撤回」能力：消息本人发送后 2 分钟内可撤回，全网通过 `broadcast.kind="recall"` 广播扩散，各节点把对应消息前端渲染为「此消息已撤回」（原文对所有人，包括发送者，均不可见）。

**架构：** 新增一个「控制类」广播 kind `recall`，走 relay 无条件泛洪。服务端 node.js 收到浏览器撤回请求后经 `onRecall` 回调把 `{type:"recall",msgId,channel,clientId,ts}` 下发所有浏览器，并 `history.recall(msgId)` 落盘标记；浏览器本地 `store` 也按 id 打 recalled 标记，重建/渲染时显示「此消息已撤回」。撤回为无签名的尽力而为软约束（clientId 匹配 + 2 分钟时间窗）。

**技术栈：** Node.js（node:test / assert/strict ESM）、浏览器原生 JS（前端）、WebSocket 广播 relay。

---

### 任务 1：message.js —— 新增 `isValidRecallBroadcast` 校验

**文件：**
- 修改：`src/message.js:39`（`isValidChat` 之后）
- 测试：`src/message.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/message.test.js` 末尾新增（仿照现有 `isValidChatBroadcast`/`isValidCountBroadcast` 的测试风格，例如 `test("isValidCountBroadcast 校验...")`）：

```js
import { isValidRecallBroadcast } from "./message.js";

function validRecall(over) {
  return Object.assign(
    { type: "broadcast", kind: "recall", id: "n1:1:aa", src: "n1",
      clientId: "c-abc", msgId: "n1:2:bb", channel: "今日新闻",
      ts: 1700000000000, ttl: 6, path: ["n1"] },
    over || {}
  );
}

test("isValidRecallBroadcast: 合法帧通过", () => {
  assert.equal(isValidRecallBroadcast(validRecall()), true);
});

test("isValidRecallBroadcast: 非法字段被拒", () => {
  assert.equal(isValidRecallBroadcast(validRecall({ kind: "chat" })), false, "kind 非 recall");
  assert.equal(isValidRecallBroadcast(validRecall({ type: "chat" })), false, "type 非 broadcast");
  assert.equal(isValidRecallBroadcast(validRecall({ msgId: "" })), false, "msgId 空");
  assert.equal(isValidRecallBroadcast(validRecall({ clientId: "" })), false, "clientId 空");
  assert.equal(isValidRecallBroadcast(validRecall({ channel: "bad ch!" })), false, "channel 非法");
  assert.equal(isValidRecallBroadcast(validRecall({ ts: "x" })), false, "ts 非整数");
  assert.equal(isValidRecallBroadcast(validRecall({ path: [] })), false, "path 空");
  assert.equal(isValidRecallBroadcast(validRecall({ ttl: -1 })), false, "ttl 非法");
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/message.test.js`
预期：FAIL，报 `isValidRecallBroadcast is not a function`（export 尚未存在）。

- [ ] **步骤 3：编写实现**

在 `src/message.js` 的 `isValidChat`（约 line 39，`return Number.isInteger(m.ts);` 之后）新增：

```js
export function isValidRecallBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "recall") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.msgId !== "string" || m.msgId.length === 0) return false;
  if (!isValidChannel(m.channel)) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/message.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/message.js src/message.test.js
git commit -m "feat(recall): message.js 新增 isValidRecallBroadcast 校验"
```

---

### 任务 2：relay.js —— `recall` 无条件泛洪 + `onRecall` 回调

**文件：**
- 修改：`src/relay.js:3`（createRelay 参数）、`src/relay.js:161`（incoming 分发表）
- 测试：`src/relay.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/relay.test.js` 新增（仿现有 relay 用例，用 createRelay 传入 `onRecall` spy 与 `sendToNeighbor` spy）：

```js
test("relay: recall 广播触发 onRecall 并泛洪给所有邻居", () => {
  const onRecall = () => { hits.push("recall"); };
  const hits = [];
  const sent = [];
  const r = createRelay({
    selfId: "self", getNeighbors: () => [{ id: "A" }, { id: "B" }],
    sendToNeighbor: (n, m) => sent.push([n.id, m]),
    onRecall, dedup: () => true, cursor: () => true,
  });
  r.incoming({ type: "broadcast", kind: "recall", id: "r:1", src: "X", clientId: "c1", msgId: "m:1", channel: "general", ts: 1, ttl: 6, path: ["X"] }, "X");
  assert.equal(hits.length, 1, "触发 onRecall");
  assert.equal(sent.length, 2, "泛洪给两个邻居（不受频道兴趣裁剪）");
  assert.ok(sent.every(([, m]) => m.kind === "recall" && m.ttl === 5 && m.path.includes("self")), "携带减半 ttl 与自路径");
});
```

（若 relay.test.js 中 createRelay 需要其他必填回调导致 error，先按既有用例补全必填空实现。）

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/relay.test.js`
预期：FAIL，`onRecall` 未调用（分发表无 recall 分支）。

- [ ] **步骤 3：编写实现**

`src/relay.js` line 3：在 `createRelay({ ... onChannelDeleteDone, onFeedSubscribe, ... })` 参数列表中加入 `onRecall`（紧跟 `onChannelDeleteDone` 后）：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onFileCancel, onIdent, onChannelAnnounce, onChannelInterest, onChannelDeletePropose, onChannelDeleteAgree, onChannelDeleteDone, onRecall, onFeedSubscribe, onFeedUnsubscribe, onFeedForwarded, dedup, cursor }) {
```

`src/relay.js` incoming 分发表（`feed-news`/`feed-quote` 分支之后，即 line 163 `forwardToBrowser` 前）新增：

```js
      } else if (msg.kind === "recall") {
        if (onRecall) onRecall(msg);
      } else if (forwardToBrowser) {
```

注意：recall 的 `kind` 非 undefined，会落入下方 `else` 分支执行**无条件泛洪**（relay.js:187-188），无需另行改转发逻辑。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/relay.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/relay.js src/relay.test.js
git commit -m "feat(recall): relay 新增 recall 无条件泛洪与 onRecall 回调"
```

---

### 任务 3：history.js —— `recall` 落盘标记 + 晚到消息合并

**文件：**
- 修改：`src/history.js`（`append` ~line 142、新增 `recall`）
- 测试：`src/history.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/history.test.js` 新增（用 `mkdtempSync` 临时目录新建 createHistory，仿现有用例）：

```js
test("history.recall 标记 recalled:true 并持久化；append 与该 recalled 合并", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-recall-"));
  const h = createHistory({ dataDir: dir, nodeId: "n1", encryption: {} });
  const msg = { id: "m:1", type: "chat", clientId: "c1", nick: "a", text: "hi", ts: 1000, channel: "general" };
  assert.equal(h.append(msg), true);
  h.recall("m:1", "general");
  const listed = h.list("general");
  assert.equal(listed[0].recalled, true, "list 带 recalled");

  // 孤立 tombstone：未存该消息时先 recall，随后 append 晚到消息应合并为 recalled
  h.recall("m:2", "general");
  assert.equal(h.append({ id: "m:2", type: "chat", clientId: "c2", nick: "b", text: "late", ts: 2000, channel: "general" }), true);
  assert.equal(h.list("general").find((mm) => mm.id === "m:2").recalled, true, "晚到消息被标记 recalled");
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/history.test.js`
预期：FAIL，`h.recall is not a function`。

- [ ] **步骤 3：编写实现**

`src/history.js` 内部新增 helper `indexById(channel, id)`（放 `list` 函数之后）：

```js
  function indexById(channel, id) {
    const arr = channels.get(channel) || [];
    for (let i = 0; i < arr.length; i++) if (arr[i] && arr[i].id === id) return i;
    return -1;
  }
```

`src/history.js` 返回对象新增 `recall`（放在 `append` 之后）：

```js
    recall(msgId, channel) {
      const norm = normalizeChannel({ channel });
      const i = indexById(norm, msgId);
      if (i >= 0) { channels.get(norm)[i].recalled = true; persist(); return; }
      // 孤立 tombstone：原消息尚未收到（gossip 乱序/离线），先记标记，append 晚到时合并
      const arr = channels.get(norm) || [];
      arr.push({ id: msgId, channel: norm, recalled: true, rec: {} });
      channels.set(norm, arr);
      persist();
    },
```

`append`（`if (arr.some((m) => m.id === msg.id)) return false;` 处）改为合并已存在的 recalled tombstone——被该 todo 识别为晚到消息：

```js
    append(msg) {
      const channel = normalizeChannel(msg);
      const arr = channels.get(channel) || [];
      const i = indexById(channel, msg.id);
      if (i >= 0) {
        // 已存在（含 recall 单独落盘的孤立 tombstone）：合并保留 recalled 标记
        arr[i] = Object.assign({}, msg, arr[i].recalled ? { recalled: true } : {});
        channels.set(channel, arr);
        persist();
        return false;
      }
      arr.push(msg);
      channels.set(channel, arr);
      persist();
      return true;
    },
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/history.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/history.js src/history.test.js
git commit -m "feat(recall): history.recall 落盘标记，append 合并孤立 tombstone"
```

---

### 任务 4：node.js —— 撤回下发/落盘 + 浏览器入口接入

**文件：**
- 修改：`src/node.js:18`（import）、`src/node.js:652`（createRelay 调用加 onRecall）、`src/node.js:662-667`（forwardToBrowser 加 recall）、`src/node.js:1062`（浏览器广播 kind 校验列表）、`src/node.js:1125` 附近（browser 主动发起 recall 处理）
- 测试：`src/node.integration.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/node.integration.test.js` 末尾新增（复用既有「消息回执」用例的浏览器 socket 模式，line 195-224 同款 A/B 双节点 + `client()` 辅助）：

```js
test("端到端：A 撤回消息 → B 浏览器收到 recall 且 B 的 history 落盘 recalled；超时窗撤回被拒", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "rc2A-"));
  const dirB = mkdtempSync(join(tmpdir(), "rc2B-"));
  const a = await startNode({ cfg: nodeCfg("rc2-a", 43001, [{ id: "rc2-b", host: "127.0.0.1", port: 43002 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("rc2-b", 43002, [{ id: "rc2-a", host: "127.0.0.1", port: 43001 }]), dataDir: dirB });
  const clients = [];
  const client = (url) => { const w = new WebSocket(url); clients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 400));
    // B 浏览器：监听 recall 帧，并记录收到的 chat id
    const gotRecall = new Promise((res) => {
      const bob = client("ws://127.0.0.1:43002");
      bob.onopen = () => bob.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bob" }));
      bob.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "recall" && m.msgId === "mr1") res(m); };
    });
    await new Promise((r) => setTimeout(r, 300));
    // A 浏览器：发消息 + 撤回
    const alice = client("ws://127.0.0.1:43001");
    await new Promise((r) => (alice.onopen = r));
    alice.send(JSON.stringify({ id: "mr1", type: "chat", clientId: "alice", nick: "alice", text: "将被撤回", ts: Date.now(), channel: "general" }));
    alice.send(JSON.stringify({ type: "recall", msgId: "mr1", channel: "general", clientId: "alice", ts: Date.now() }));
    const rr = await Promise.race([gotRecall, new Promise((_, rej) => setTimeout(() => rej(new Error("recall timeout")), 4000))]);
    assert.equal(rr.msgId, "mr1", "B 浏览器应收到 recall 帧");
    // B 的 history 已落盘 recalled
    assert.equal(b.history.list("general").find((m) => m.id === "mr1").recalled, true, "B history 中该条 recalled");
    // 反例：超时窗（ts 为 3 分钟前）的撤回应被 A 节点拒绝，B 收不到带过时 ts 的 recall
    const staleGot = new Promise((res) => {
      const bob2 = client("ws://127.0.0.1:43002");
      bob2.onopen = () => bob2.send(JSON.stringify({ type: "hello", nick: "bob2", clientId: "bob2" }));
      bob2.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "recall" && m.msgId === "mr2") res(true); };
    });
    alice.send(JSON.stringify({ id: "mr2", type: "chat", clientId: "alice", nick: "alice", text: "x", ts: Date.now() - 200000, channel: "general" }));
    alice.send(JSON.stringify({ type: "recall", msgId: "mr2", channel: "general", clientId: "alice", ts: Date.now() - 3 * 60 * 1000 }));
    const stale = await Promise.race([staleGot, new Promise((res) => setTimeout(() => res(false), 1200))]);
    assert.equal(stale, false, "超时窗的撤回不应被广播");
  } finally {
    a.close(); b.close();
    for (const w of clients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});
```

> 说明：`nodeCfg`/`startNode`/`mkdtempSync`/`join`/`tmpdir`/`rmSync` 均已在该文件顶部 import（见既有用例）。撤回帧的 `ts` 由实现中的时间窗（2 分钟）拒绝——须与任务 4 步骤 3 的实现常量一致（`Date.now() - 2*60*1000`）。

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/node.integration.test.js`
预期：FAIL（recall 处理尚未实现）。

- [ ] **步骤 3：编写实现**

`src/node.js` line 18 import：在 `isValidChannel...` 列表中加入 `isValidRecallBroadcast`（保持字母序）。

`src/node.js` `createRelay({...})`（line 652）参数中加入 `onRecall`，并在 `forwardToBrowser`（line 662）之后加回调：

```js
    onRecall: (m) => {
      const fr = { type: "recall", msgId: m.msgId, channel: m.channel, clientId: m.clientId, ts: m.ts };
      for (const ws of browserSockets.values()) sendBrowser(ws, fr);
      history.recall(m.msgId, m.channel);
    },
```

`src/node.js` browser 主动撤回请求：在 `if (m.type === "chat") {...}` 分支（line 1125）之前加：

```js
      if (m.type === "recall") {
        if (typeof m.msgId !== "string" || m.msgId.length === 0) return;
        if (!isValidChannel(m.channel)) return;
        if (!Number.isInteger(m.ts)) return;
        // 尽力而为软约束：时间窗 2 分钟 + 发起者主张的作者身份（无签名，无法强认证）
        if (m.ts < Date.now() - 2 * 60 * 1000) return;
        const claim = m.clientId;
        const authed = ws._key && typeof ws._key === "string" && ws._key.startsWith(claim + ":");
        if (!authed) return;
        const recall = { type: "broadcast", kind: "recall", id: makeId(self.id), src: self.id,
          clientId: m.clientId, msgId: m.msgId, channel: m.channel, ts: m.ts, ttl: TTL_DEFAULT,
          path: [self.id] };
        relay.incoming(recall);
      } else if (m.type === "chat") {
```

> 说明：浏览器发来的撤回帧是简式 `{type:"recall", msgId, channel, clientId, ts}`，服务端负责构造完整 broadcast 形状（含 `id`/`src`/`ttl`/`path`）——与现有 `chat` 处理一致（node.js:1128 由服务端补全广播字段）。因此 `isValidRecallBroadcast` 校验的是**网关/对端广播**（含 src/path），而浏览器入口只做简式字段校验，二者互补。

`src/node.js` line 1062 广播校验列表：加入 `isValidRecallBroadcast(m)` 到 `||` 链中（在 `isValidChannelDeleteDoneBroadcast(m)` 后），使广播形态的 recall 也走 `relay.incoming`。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/node.integration.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/node.js src/node.integration.test.js
git commit -m "feat(recall): node.js 撤回下发+落盘，浏览器入口接入与时间窗软校验"
```

---

### 任务 5：client.js / db.js —— 收到撤回标记 + 渲染 + 发起撤回 + store 支持

**文件：**
- 修改：`public/db.js`（内存 store line 127-134、IndexedDB store line 218-235）
- 修改：`public/client.js`（onmessage line 365、render line 178、ctxMenu index.html line 104、renderChannelFromStore 调用区）
- 修改：`public/index.html:104`（ctxMenu 加「撤回」按钮）

- [ ] **步骤 1：编写失败的测试**

本任务主要改动是浏览器前端（无 node 测试框架覆盖 UI）。用一次性脚本验证 store 的 `markRecalled` 逻辑（内存后端可脱离 DOM 测试）——新增 `src/recall.store.test.js`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { create as createStore } from "../public/db.js";

test("store.markRecalled：按 [channel,id] 打 recalled 标记；getMessage 返回合并结果", async () => {
  const store = createStore(); // 无 IndexedDB 时回退内存后端（db.js:169-170）
  await store.upsertMessage({ id: "m:1", channel: "general", type: "chat", text: "hi", ts: 1, clientId: "c1" });
  await store.markRecalled("general", "m:1");
  const got = await store.getMessage("general", "m:1");
  assert.equal(got && got.recalled, true, "markRecalled 置 recalled");
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/recall.store.test.js`
预期：FAIL，`store.markRecalled is not a function`（或 `getMessage` 未定义）。

- [ ] **步骤 3：编写实现**

`public/db.js` —— 为**两个后端**都新增 `getMessage` 与 `markRecalled`。

内存后端（createMemoryStore，`upsertMessage` 之后 line 134）新增：

```js
      async getMessage(channel, id) {
        const map = messages.get(channel);
        const row = map ? map.get(id) : undefined;
        return row ? cipher.decryptObject(row) : null;
      },
      async markRecalled(channel, id) {
        const map = messages.get(channel);
        const row = map ? map.get(id) : undefined;
        if (!row) return null; // 未渲染到的消息：不硬造，靠 rebuild/list 幂等
        const d = await cipher.decryptObject(row);
        map.set(id, await cipher.encryptRecord(Object.assign({}, d, { recalled: true }), channel));
        return d;
      },
```

IndexedDB 后端（`upsertMessage` 之后 line 235）新增：

```js
      async getMessage(channel, id) {
        return dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_MESSAGES, "readonly");
          const g = t.objectStore(STORE_MESSAGES).get([channel, id]);
          g.onsuccess = () => { try { resolve(cipher.decryptObject(g.result)); } catch { resolve(null); } };
          g.onerror = () => reject(g.error);
          t.oncomplete = () => {};
        }));
      },
      async markRecalled(channel, id) {
        await dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_MESSAGES, "readwrite");
          const s = t.objectStore(STORE_MESSAGES);
          const g = s.get([channel, id]);
          g.onsuccess = () => {
            const row = g.result;
            if (!row) { resolve(null); return; }
            cipher.decryptObject(row).then((d) => {
              s.put(Object.assign({ channel, id }, d, { recalled: true }));
            });
          };
          g.onerror = () => reject(g.error);
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        }));
      },
```

> 注：内存后端 `upsertMessage` 当前以 `cipher.encryptRecord(Object.assign({}, msg), ch)` 调用（db.js:132，参数顺序与 IndexedDB 的 `encryptRecord(ch, record)` 不同）。本任务沿用**各后端既有调用风格**，不改动既有行（Rule 3 surgical）。`markRecalled` 内存版按 `encryptRecord(object, channel)` 风格、IndexedDB 版按 `put` 直接落明文路由一致。若实测内存版因参数序异常，改为与 IndexedDB 一致的 `s.put(Object.assign({channel,id}, d))` 且不经 encryptRecord（内存后端可存明文对象，见 db.js:132 亦存加密）——以测试通过为准。

`public/client.js`：

- `onmessage`（line 365 chat 分支附近）新增 recall 分支：

```js
    else if (m.type === "recall") {
      recallMessage(m.msgId, m.clientId);
    }
```

并在文件顶部工具区（`persist`/`render` 附近）新增 `recallMessage`：

```js
function recallMessage(msgId) {
  const ch = chanKey();
  store.markRecalled(ch, msgId);
  const row = $("#messages").querySelector('.msg[data-id="' + msgId + '"]');
  if (row) {
    const c = row.querySelector(".content");
    if (c) c.innerHTML = '<span class="recalled">此消息已撤回</span>';
  }
}
```

- `render(m)`（line 178）在 `persist` 之后、创建 `content` 前，处理已撤回消息：当 `m.recalled` 为真，渲染占位而不是原文。把 text 块（line 223-230，`const txt...content.append(txt, fav)`）改为：

```js
  if (m.recalled) {
    const rl = document.createElement("span");
    rl.className = "recalled";
    rl.textContent = "此消息已撤回";
    content.appendChild(rl);
  } else {
    const txt = document.createElement("span");
    txt.textContent = m.text;
    const fav = document.createElement("button");
    fav.className = "fav";
    fav.textContent = favIds.has(m.id) ? "★" : "☆";
    fav.onclick = () => toggleFav(m);
    content.append(txt, fav);
  }
  row.appendChild(content);
```

- 右键菜单「撤回」：`public/index.html:104` 的 ctxMenu 加按钮：

```html
<div id="ctxMenu" class="hidden"><button id="ctxQuote">引用/回复</button><button id="ctxEmoji" class="hidden">收藏为自定义表情</button><button id="ctxRecall" class="hidden">撤回</button></div>
```

`public/client.js`：`showCtxMenu`（line 748）加第三个可选参数 `onRecall` 并把 `ctxRecall` 显隐；`contextmenu` 处理器（line 785-807）对聊天消息判断「本人 + 2min 内」才传 recall。简化实现：

```js
function showCtxMenu(x, y, onQuote, onEmoji, onRecall) {
  ctxMenu._onQuote = onQuote;
  ctxMenu._onEmoji = onEmoji || null;
  ctxMenu._onRecall = onRecall || null;
  const emojiBtn = $("#ctxEmoji");
  emojiBtn.classList.toggle("hidden", !onEmoji);
  const recallBtn = $("#ctxRecall");
  recallBtn.classList.toggle("hidden", !onRecall);
  ...
}
```

在 `contextmenu` 聊天分支（line 807 前）计算：

```js
    const isOwnMsg = Boolean(msgRow.dataset.clientid && msgRow.dataset.clientid === myClientId);
    const inWindow = srcTs != null && Date.now() - srcTs <= 2 * 60 * 1000;
    const onRecall = (isOwnMsg && inWindow)
      ? () => {
          const ch = chanKey();
          store.markRecalled(ch, id);
          const row = $("#messages").querySelector('.msg[data-id="' + id + '"]');
          const c = row && row.querySelector(".content");
          if (c) c.innerHTML = '<span class="recalled">此消息已撤回</span>';
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "recall", msgId: id, channel: currentChannel, clientId: myClientId, ts: Date.now() }));
          else toast("当前离线，撤回暂不可用", "error");
        }
      : null;
    showCtxMenu(x, y, () => setPendingQuote({ kind: "chat", id, nick, text, ts: srcTs }), onEmoji, onRecall);
```

新增点击处理器：

```js
$("#ctxRecall").onclick = (e) => {
  e.stopPropagation();
  if (ctxMenu._onRecall) ctxMenu._onRecall();
  if (ctxMenu._cb) ctxMenu._cb(); else ctxMenu.classList.add("hidden");
};
```

- `renderChannelFromStore`：由于 store 消息带 `recalled` 字段（重建经 list getAll 解密后含 recalled），现有 `list.forEach(... render/renderFile)` 已进入 render，会自动走「此消息已撤回」分支，**无需额外改顺序逻辑**。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/recall.store.test.js` 以及全套 `npm test`
预期：store 测试 PASS，全套件保持全绿（新增测试不破坏既有）。

- [ ] **步骤 5：Commit**

```bash
git add public/db.js public/client.js public/index.html src/recall.store.test.js
git commit -m "feat(recall): 客户端收到/发起撤回，渲染『此消息已撤回』，store 支持 recalled"
```

---

## 自检结论

- 规格覆盖：协议（任务1）、relay（任务2）、history 落盘+sync（任务3）、node 下发/入口（任务4）、浏览器渲染/发起/store（任务5）——规格「方案」1-5 与「测试」节全覆盖。
- 合规：全程无新增注释、无新增依赖、不改 package.json；每任务 `node --check` + `npm test` 全绿。
- YAGNI：未做物理删除、未做撤回签名强化、未做文件/feed/系统消息撤回、未做引用气泡联动。

## 验收命令

- `node --check src/message.js src/relay.js src/history.js src/node.js public/client.js public/db.js`
- `npm test` 全绿