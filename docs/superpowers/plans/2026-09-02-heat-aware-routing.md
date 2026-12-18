# 热度感知智能路由 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。**本项目非 git 仓库，跳过所有 Commit 步骤，不执行 git 命令。**

**目标：** 用「沿发送者热度的定向转发」降低每消息的冗余洪泛，同时用「热+探测」混合保证新节点可达。

**架构：** 在 `src/relay.js` 闭包内自持 `heat` 热度表（`Map<topic, Map<neighborId, ts>>`）。`incoming(msg, fromId?)` 从邻居收到消息时由 `fromId` 加热；转发时对「可路由且带发送者标识」的消息按邻居冷/热分流：热邻居发完整 ttl、冷邻居发 `PROBE_TTL=2` 探测变体；控制/文件帧与无发送者标识的普通消息维持原全洪泛。`node.js` 只需在`connectPeer` 节点入向把来源邻居 id 传入即生效。

**技术栈：** Node 20+（ESM）、`ws`。无新依赖。

---

### 任务 1：`src/relay.js` 热度路由 + 加热 + 分流 + 单元测试

**文件：**
- 修改：`src/relay.js`（48 行整文件，`createRelay` 闭包内）
- 测试：`src/relay.test.js`（末尾追加）

- [ ] **步骤 1：追加失败测试（追加到 relay.test.js 末尾）**

```js
test("热度路由：fromId 邻居加热升为热，热邻居收完整 ttl、冷邻居收 PROBE_TTL=2", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push({ nid: n.id, m }),
  });
  relay.incoming({ id: "h1", clientId: "alice", text: "a", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  const hot = out.find((o) => o.nid === "c-3001");
  const cold = out.find((o) => o.nid === "c-3002");
  assert.equal(hot.m.ttl, 5, "热邻居收完整 ttl-1");
  assert.equal(cold.m.ttl, 2, "冷邻居收 PROBE_TTL");
});

test("无 fromId 时不加热，所有邻居按冷探测 ttl=2 转发", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
  });
  relay.incoming({ id: "h2", clientId: "alice", text: "a", ts: 1, ttl: 6, path: [] }); // no fromId
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 2), "未加热时全部走冷探测 ttl=2");
});

test("控制帧（ident）仍全量洪泛，所有邻居都收完整 ttl，不受冷热影响", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
    onIdent: () => {},
  });
  relay.incoming({ type: "broadcast", kind: "ident", id: "i1", src: "c-3001", pub: "p", fp: "f", nick: "n", sig: "s", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5), "控制帧所有邻居完整 ttl-1");
});

test("presence（可路由）按热度路由：热邻居完整 ttl、冷邻居 PROBE_TTL", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push({ nid: n.id, m }),
  });
  relay.incoming({ type: "broadcast", kind: "presence", id: "p1", src: "c-bob", nicks: ["bob"], ts: 1, ttl: 6, path: [] }, "c-3001");
  const hot = out.find((o) => o.nid === "c-3001");
  const cold = out.find((o) => o.nid === "c-3002");
  assert.equal(hot.m.ttl, 5);
  assert.equal(cold.m.ttl, 2);
});

test("无发送者标识的普通消息（无 clientId 无 src）不冷热分流，仍完整转发", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
  });
  relay.incoming({ id: "h3", text: "no sender", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5), "无发送者标识消息维持完整转发");
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/relay.test.js`
预期：新增 5 个失败（因 `createRelay` 尚不认识 `fromId`/热度逻辑，冷热断言不满足）。

- [ ] **步骤 3：在 relay.js 实现热度路由**

将 `src/relay.js` 整文件替换为（保持既有 `seen/track/maxSeen` 与全部 kind 回调不变，在其上加热度）：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onIdent }) {
  const seen = new Set();
  const maxSeen = 20000;

  const heat = new Map(); // topic(clientId|src) -> Map<neighborId, lastSeenTs>
  const heatTtl = 30000;
  const heatMax = 10000;
  const PROBE_TTL = 2;

  function track(id) {
    if (seen.size >= maxSeen) seen.clear();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }

  function topicOf(msg) {
    if (typeof msg.clientId === "string" && msg.clientId) return msg.clientId;
    if (typeof msg.src === "string" && msg.src) return msg.src;
    return "";
  }

  function isRoutable(msg) {
    return msg.kind === undefined || msg.kind === "presence";
  }

  function warm(topic, nid, now) {
    let m = heat.get(topic);
    if (!m) {
      if (heat.size >= heatMax) heat.clear();
      m = new Map();
      heat.set(topic, m);
    }
    m.set(nid, now);
    if (m.size > 500) m.clear();
  }

  function prune(now) {
    for (const [topic, m] of heat) {
      for (const [nid, ts] of m) if (now - ts > heatTtl) m.delete(nid);
      if (m.size === 0) heat.delete(topic);
    }
  }

  return {
    incoming(msg, fromId) {
      if (!msg || typeof msg.id !== "string" || !track(msg.id)) return;

      // 加热：从邻居 fromId 收到该发送者（topic）的消息 → 记为热邻居
      const topic = topicOf(msg);
      const now = Date.now();
      if (topic && fromId) {
        warm(topic, fromId, now);
        prune(now);
      }

      const path = Array.isArray(msg.path) ? msg.path : [];
      const ttl = Number.isInteger(msg.ttl) ? msg.ttl : 6;

      if (msg.kind === "count") {
        if (onCount) onCount(msg);
      } else if (msg.kind === "rename") {
        if (onRename) onRename(msg);
      } else if (msg.kind === "presence") {
        if (onPresence) onPresence(msg);
      } else if (msg.kind === "read") {
        if (onRead) onRead(msg);
      } else if (msg.kind === "ident") {
        if (onIdent) onIdent(msg);
      } else if (msg.kind === "file-meta") {
        if (onFileMeta) onFileMeta(msg);
      } else if (msg.kind === "file-part") {
        if (onFilePart) onFilePart(msg);
      } else if (msg.kind === "file-request") {
        if (onFileRequest) onFileRequest(msg);
      } else if (forwardToBrowser) {
        forwardToBrowser(msg);
      }

      // 防环 + TTL 上限
      if (path.includes(selfId) || ttl <= 0) return;

      const next = { ...msg, ttl: ttl - 1, path: [...path, selfId] };

      // 可路由且存在发送者标识 → 热度分流；否则全量转发
      if (isRoutable(msg) && topic) {
        const hotset = heat.get(topic);
        for (const n of getNeighbors()) {
          if (path.includes(n.id)) continue;
          const isHot = hotset && hotset.has(n.id);
          sendToNeighbor(n, isHot ? next : { ...next, ttl: PROBE_TTL });
        }
      } else {
        for (const n of getNeighbors()) {
          if (!path.includes(n.id)) sendToNeighbor(n, next);
        }
      }
    },
  };
}
```

- [ ] **步骤 4：运行测试验证通过**

运行：`node --test src/relay.test.js`
预期：PASS（原 11 + 新增 5 = 16）

- [ ] **步骤 5：Commit — 跳过（非 git）**

---

### 任务 2：`src/node.js` — 节点入向把来源邻居 id 传入 relay.incoming（让加热生效）

**文件：**
- 修改：`src/node.js`

- [ ] **步骤 1：修改 connectPeer 的 sock.onmessage**

在 `connectPeer(n)` 的 `sock.onmessage`（约 node.js:191-199）里，把两处 `relay.incoming(m)` 都改为传入来源邻居 id `n.id`。改前：

```js
if (m.kind === "ident") {
  if (isValidIdentBroadcast(m) && identity.verify(m.pub, m.src + "|" + m.pub, m.sig)) relay.incoming(m);
  return;
}
if (isValidBroadcast(m) || ... || isValidReadBroadcast(m)) relay.incoming(m);
```

改后（补 `, n.id` 作为 fromId）：

```js
if (m.kind === "ident") {
  if (isValidIdentBroadcast(m) && identity.verify(m.pub, m.src + "|" + m.pub, m.sig)) relay.incoming(m, n.id);
  return;
}
if (isValidBroadcast(m) || ... || isValidReadBroadcast(m)) relay.incoming(m, n.id);
```

> 说明：`connectPeer` 是「本节点 dial 出」的入站接收端，`n` 即来源邻居，`n.id` 是它的 id，加热无误。`wss.on("message")`（浏览器/入向被拨的 peer，node.js:242）来源邻居 id 不可靠判断、不入热逻辑，保持 `relay.incoming(m)` 不带 fromId（不加热）即可——该路径多为浏览器帧，加热收益小。这也与规格「只需 connectPeer 传 fromId 即可」一致。

- [ ] **步骤 2：验证（保持 62 全绿，不回归）**

运行：`node --check src/node.js`
运行：`npm test`
预期：PASS（62 + relay 5 新增 = **67 pass / 0 fail**，任务 1 新增 relay 测试计数已含）

- [ ] **步骤 3：Commit — 跳过（非 git）**

---

## 自检记录（实现者须知）

- `warm()` 仅在 `topic && fromId` 时执行；`fromId` 缺省（浏览器/自发）时不热，避免给自己加热。
- `warm()` 中 `m.set(fromId, now)` 覆盖旧 ts，实现「加热/续热」；`m.size>500` 清理防单 topic 无界；`heat.size>=heatMax` 全局清理；`prune` 按 `heatTtl=30000` 老化。
- `isRoutable` = `kind===undefined || kind==='presence'`；在 `kind` else-if 之外、`forwardToBrowser` 落地的就是普通 chat。控制帧（count/rename/read/ident/file-*）是 `kind` 有值且非 presence → `isRoutable` 返回 false → 全量转发。
- 普通消息含 `clientId`/`src` → 热度分流；普通消息无标识 → `topic===空串` → 走 else 全量。这保障既有 test「转发时 ttl 递减」（relay.test.js:45-51）等无 clientId 用例仍通过。
- 冷探测 `ttl=2`：下一条一跳 `ttl-1`,`ttl<=0` 停止，浅层传播不深网。
- **全程不执行 git 命令，跳过 Commit steps。**

## 文件清单
- 修改：`src/relay.js`、`src/relay.test.js`、`src/node.js`