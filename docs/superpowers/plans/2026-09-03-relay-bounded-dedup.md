# Relay 有界去重（Bounded LRU Dedup）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 把 relay 的全局无界 `seen` 去重表替换为「按 src 分片的有界 LRU」，消除满 20000 全清导致的重复窗口，内存上界稳定、绝不丢消息。

**架构：** 用 `Map<src, { ids: Map<id>, last: 序号 }>` 替代单一 `Set`；每源为「插入序即 LRU 序」的 Map，超 `maxPerSrc` 逐源淘汰最旧；总超 `maxTotal` 淘汰最久未活跃的整源桶。去重仍以完全唯一 `id` 为准。`incoming` 对外接口与 `track` 语义不变。上限通过 `createRelay({ dedup })` 传入并带默认值，便于测试注入小容量。

**技术栈：** Node.js（ESM）、`node --test`。无新依赖、不改 package.json。

---

### 任务 1：新增有界去重行为的失败测试

**文件：**
- 测试：`src/relay.test.js`（末尾追加）

设计：`createRelay` 新增可选参数 `dedup = { maxPerSrc, maxTotal }`，默认分别 1000 / 20000。测试注入小容量验证：每源 LRU 超限淘汰最旧后可被再次接受（新事件）；同源未淘汰的重复 id 仍去重；全局累计超 `maxTotal` 时淘汰最旧整源、且可被再次接受。

- [ ] **步骤 1：追加失败测试**

在 `src/relay.test.js` 末尾追加：

```js
test("LRU 每源超限淘汰最旧 id，被淘汰后可重新处理", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 3, maxTotal: 100 },
  });
  relay.incoming({ id: "s:1", text: "a", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "s:2", text: "b", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "s:3", text: "c", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "s:4", text: "d", ts: 1, ttl: 6, path: [] }); // 超 maxPerSrc=3 → 淘汰最旧 s:1
  relay.incoming({ id: "s:1", text: "a-again", ts: 1, ttl: 6, path: [] }); // s:1 已被淘汰 → 重新处理
  assert.equal(sent.length, 5, "被淘汰的旧 id 应作为新事件再次转发");
});

test("同源未淘汰的重复 id 仍被去重", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 100, maxTotal: 100 },
  });
  const msg = { id: "s:5", text: "x", ts: 1, ttl: 6, path: [] };
  relay.incoming(msg);
  relay.incoming(msg);
  assert.equal(sent.length, 1, "同源内重复 id 只分发一次");
});

test("不同源互不影响，各自独立 LRU", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 2, maxTotal: 100 },
  });
  relay.incoming({ id: "a:1", text: "1", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "a:2", text: "2", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "b:1", text: "3", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "b:2", text: "4", ts: 1, ttl: 6, path: [] });
  assert.equal(sent.length, 4, "b 源的容量不挤占 a 源");
});

test("MAX_TOTAL 全局上限：淘汰最久未活跃的整源，其旧 id 可被重新接受", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 100, maxTotal: 2 },
  });
  relay.incoming({ id: "a:1", text: "1", ts: 1, ttl: 6, path: [] }); // a 活跃钟=1
  relay.incoming({ id: "b:1", text: "2", ts: 1, ttl: 6, path: [] }); // b 活跃钟=2
  relay.incoming({ id: "c:1", text: "3", ts: 1, ttl: 6, path: [] }); // c 活跃钟=3，总量超2 → 淘汰最久未活跃的 a
  relay.incoming({ id: "a:1", text: "4", ts: 1, ttl: 6, path: [] }); // a 已被淘汰 → 重新处理
  assert.equal(sent.length, 4, "被整体淘汰的整源旧 id 可被重新接受");
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`npm test`
预期：红。新增 4 个测试失败 / 报错（因为 `createRelay` 尚无 `dedup` 参数，且去重仍是全局 `seen`）。

---

### 任务 2：实现按 src 分桶的有界 LRU 去重

**文件：**
- 修改：`src/relay.js`：`createRelay` 签名、`seen`/`maxSeen`/`track` 段（现第 4、5、16-21 行）

- [ ] **步骤 1：给 `createRelay` 签名加入 `dedup` 配置并替换去重结构**

把：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onFileCancel, onIdent, onChannelAnnounce, onChannelInterest, onChannelDeletePropose, onChannelDeleteAgree, onChannelDeleteDone }) {
  const seen = new Set();
  const maxSeen = 20000;
```

改成：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onFileCancel, onIdent, onChannelAnnounce, onChannelInterest, onChannelDeletePropose, onChannelDeleteAgree, onChannelDeleteDone, dedup }) {
  const { maxPerSrc = 1000, maxTotal = 20000 } = dedup || {};
  const srcSeen = new Map(); // src -> { ids: Map<id,0>, last: number }
  let clock = 0;
  let total = 0;
```

把（第 16-21 行）：

```js
  function track(id) {
    if (seen.size >= maxSeen) seen.clear();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }
```

改成：

```js
  function srcOf(id) {
    const i = id.indexOf(":");
    return i < 0 ? id : id.slice(0, i);
  }

  function evictOldestSource() {
    let oldest = null;
    let oldestKey = null;
    for (const [k, b] of srcSeen) {
      if (!oldest || b.last < oldest.last) { oldest = b; oldestKey = k; }
    }
    if (oldestKey !== null) {
      total -= oldest.ids.size;
      srcSeen.delete(oldestKey);
    }
  }

  function track(id) {
    if (typeof id !== "string" || id.length === 0) return true;
    const src = srcOf(id);
    let b = srcSeen.get(src);
    if (!b) { b = { ids: new Map(), last: 0 }; srcSeen.set(src, b); }
    b.last = ++clock;
    if (b.ids.has(id)) return false;
    b.ids.set(id, 0);
    total += 1;
    if (b.ids.size > maxPerSrc) { b.ids.delete(b.ids.keys().next().value); total -= 1; }
    while (total > maxTotal) evictOldestSource();
    return true;
  }
```

- [ ] **步骤 2：运行测试验证通过（含回归）**

运行：`node --test src/relay.test.js`、`npm test`
预期：`relay.test.js` 全绿（含新增 4 条 + 既有用例全过）；全部 src 测试仍通过。

- [ ] **步骤 3：Commit**

```bash
git add src/relay.js src/relay.test.js
git commit -m "feat(relay): 按源分桶的有界 LRU 去重，消除全局 seen 满量重置洞"
```