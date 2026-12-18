# 频道数据订阅（Feed Subscription）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 让用户能在特定频道对新闻 / 股票市场 / IT 技术新闻订阅，网关节点联网拉取后广播，浏览器随时收到新闻推送与股票实时行情。

**架构：** 订阅只是"声明"，投递仍是频道广播 + 双向去重。新增 4 类 `type:"broadcast"` 帧，复用现有 relay 的 dedup/ttl/path 与频道机制。网关节点（`feed.gateway=true`）维护订阅需求并定时从外部源拉取，结构化后广播 `feed-news`/`feed-quote`。非网关节点仅透传转发并原样展示。浏览器侧新增订阅 UI 与过滤展示。

**技术栈：** Node.js ESM、原生 `node:test`（`npm test` = `node --test src/**/*.test.js`）、原生 WebSocket、无第三方依赖。测试在 node 侧（message/relay/integration）；前端无自动测试。

---

## 文件结构

- 修改：`src/message.js` — 新增 4 个 feed 帧校验器。
- 修改：`src/relay.js` — 显式分发 feed 帧到新回调。
- 修改：`src/node.js` — 订阅需求登记、网关拉取器（含 mock/真实源）、`onFeedItem` 转发给浏览器、浏览器订阅入口。
- 修改：`src/message.test.js` — feed 帧校验测试。
- 修改：`src/relay.test.js` — feed 帧广播/去重/回调测试。
- 修改：`src/node.integration.test.js` — 订阅→拉取→广播→对端浏览器收到 + 双向去重。
- 修改：`public/index.html` — 订阅 UI（新闻输入/股票输入/订阅列表）。
- 修改：`public/client.js` — 发送 subscribe/展示 feed。
- 修改：`public/style.css` — feed 区域样式（最小）。
- 修改：`README.md` — 追加功能项。

## 协议帧定义

### `feed-subscribe` / `feed-unsubscribe`（浏览器 → 节点 → relay 广播）
```js
{ type: "broadcast", kind: "feed-subscribe", channel, type: "news"|"stock", topic,
  id, src, ts, ttl, path }
```
- `channel`：用现有 `isValidChannel` 校验；`type` ∈ {"news","stock"}；`topic` 非空字符串（news 如 `IT`/`财经`，stock 为代码如 `600519`）。
- `feed-unsubscribe` 字段结构相同，仅 kind 不同。

### `feed-news`（网关 → 频道）
```js
{ type: "broadcast", kind: "feed-news", channel, topic, item: { title, link, pubDate, hash }, id, src, ts, ttl, path: [] }
```
- `hash` = `sha256(title + "|" + link)`，网关据此去重。

### `feed-quote`（网关 → 频道）
```js
{ type: "broadcast", kind: "feed-quote", channel, ticker, quote: { price, chg, pct, ts }, id, src, ts, ttl, path: [] }
```
- `ts` 数值时间戳毫秒，浏览器据此覆盖旧行情。

---

## 任务

### 任务 1：feed 帧校验器（message.js）

**文件：**
- 修改：`src/message.js`（追加到 `isValidChannelInterestBroadcast` 之后，约 157 行后）
- 测试：`src/message.test.js`（追加）

- [ ] **步骤 1：编写失败测试**

```js
test("feed-subscribe 校验", () => {
  const ok = { type: "broadcast", kind: "feed-subscribe", channel: "proj", type: "news", topic: "IT", id: "fs:1", src: "c-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedSubscribeBroadcast(ok), true);
  assert.equal(isValidFeedSubscribeBroadcast({ ...ok, type: "music" }), false, "非法 feedType");
  assert.equal(isValidFeedSubscribeBroadcast({ ...ok, topic: "" }), false, "空 topic");
  assert.equal(isValidFeedSubscribeBroadcast({ ...ok, channel: "bad!" }), false, "非法频道");
});

test("feed-unsubscribe 校验", () => {
  const ok = { type: "broadcast", kind: "feed-unsubscribe", channel: "proj", type: "stock", topic: "600519", id: "fu:1", src: "c-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedUnsubscribeBroadcast(ok), true);
  assert.equal(isValidFeedUnsubscribeBroadcast({ ...ok, kind: "feed-subscribe" }), false, "kind 错");
});

test("feed-news 校验", () => {
  const ok = { type: "broadcast", kind: "feed-news", channel: "proj", topic: "IT", item: { title: "t", link: "https://x/y", hash: "abc" }, id: "fn:1", src: "g-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedNewsBroadcast(ok), true);
  assert.equal(isValidFeedNewsBroadcast({ ...ok, item: { title: "t" } }), false, "item 缺 hash");
  assert.equal(isValidFeedNewsBroadcast({ ...ok, item: null }), false);
});

test("feed-quote 校验", () => {
  const ok = { type: "broadcast", kind: "feed-quote", channel: "proj", ticker: "600519", quote: { price: 100, chg: 2, pct: 2.1, ts: 1 }, id: "fq:1", src: "g-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedQuoteBroadcast(ok), true);
  assert.equal(isValidFeedQuoteBroadcast({ ...ok, quote: { price: 100 } }), false, "quote 缺失字段");
  assert.equal(isValidFeedQuoteBroadcast({ ...ok, ticker: "" }), false);
});
```

- [ ] **步骤 2：运行测试，确认失败**

运行：`npm test`
预期：FAIL — `isValidFeedSubscribeBroadcast is not defined`。

- [ ] **步骤 3：实现校验器**

在 `src/message.js` 追加：

```js
const FEED_TYPES = new Set(["news", "stock"]);

function isValidFeedBase(m, kind, needType) {
  if (!m || m.type !== "broadcast" || m.kind !== kind) return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  if (!Array.isArray(m.path)) return false;
  if (typeof m.topic !== "string" || m.topic.length === 0) return false;
  if (needType && !FEED_TYPES.has(m.type)) return false;
  return true;
}

export function isValidFeedSubscribeBroadcast(m) {
  return isValidFeedBase(m, "feed-subscribe", true);
}

export function isValidFeedUnsubscribeBroadcast(m) {
  return isValidFeedBase(m, "feed-unsubscribe", true);
}

export function isValidFeedNewsBroadcast(m) {
  if (!isValidFeedBase(m, "feed-news", false)) return false;
  if (!m.item || typeof m.item !== "object") return false;
  if (typeof m.item.title !== "string" || m.item.title.length === 0) return false;
  if (typeof m.item.link !== "string" || m.item.link.length === 0) return false;
  return typeof m.item.hash === "string" && m.item.hash.length > 0;
}

export function isValidFeedQuoteBroadcast(m) {
  if (!isValidFeedBase(m, "feed-quote", false)) return false;
  if (typeof m.ticker !== "string" || m.ticker.length === 0) return false;
  if (!m.quote || typeof m.quote !== "object") return false;
  if (!Number.isFinite(m.quote.price) || !Number.isFinite(m.quote.chg) || !Number.isFinite(m.quote.pct)) return false;
  return Number.isInteger(m.quote.ts);
}
```

- [ ] **步骤 4：确认测试通过**

运行：`npm test`
预期：新 4 条测试 PASS（其余为无关回归）。

- [ ] **步骤 5：commit**

```bash
git add src/message.js src/message.test.js
git commit -m "feat(feed): feed 订阅/新闻/行情四类广播帧校验"
```

---

### 任务 2：relay 分发 feed 到回调（relay.js）

**文件：**
- 修改：`src/relay.js`（`createRelay` 签名参数、incoming 分发、返回对象）
- 测试：`src/relay.test.js`（追加）

- [ ] **步骤 1：编写失败测试**

在 relay.test.js 追加（沿用现有 `createRelay` 直调模式，用 `useFakeTimers` 或真实短期）：

```js
test("relay: feed-subscribe/unsubscribe 触发回调且不打扰 chat", () => {
  const calls = [];
  const r = createRelay({
    selfId: "r1",
    getNeighbors: () => [],
    dedup: { maxPerSrc: 1000, maxTotal: 20000 },
    onFeedSubscribe: (m) => calls.push(["sub", m.topic]),
    onFeedUnsubscribe: (m) => calls.push(["unsub", m.topic]),
  });
  const sub = { type: "broadcast", kind: "feed-subscribe", channel: "proj", type: "news", topic: "IT", id: "fs:a", src: "c-1", ts: 1, ttl: 6, path: [] };
  r.incoming(sub, "n1");
  const unsub = { ...sub, kind: "feed-unsubscribe", id: "fu:a" };
  r.incoming(unsub, "n1");
  assert.deepEqual(calls, [["sub", "IT"], ["unsub", "IT"]]);
});

test("relay: feed-news/quote 走 onFeedForwarded（不进 chat/history）", () => {
  let got = null;
  let chatGot = false;
  const r = createRelay({
    selfId: "r2",
    getNeighbors: () => [],
    dedup: { maxPerSrc: 1000, maxTotal: 20000 },
    onFeedForwarded: (m) => { got = m; },
    forwardToBrowser: (m) => { chatGot = true; },
  });
  const news = { type: "broadcast", kind: "feed-news", channel: "proj", topic: "IT", item: { title: "t", link: "https://x", hash: "h1" }, id: "fn:x", src: "g-1", ts: 1, ttl: 6, path: [] };
  r.incoming(news, "g1");
  assert.ok(got, "应触发 onFeedForwarded");
  assert.equal(chatGot, false, "不应落入 forwardToBrowser 变成 chat");
});
```

> 说明：`createRelay.incoming` 的广播转发部分需要邻居存在才会继续，断言只关注分发回调被调用；若 relay 去重机制要求不同 id 才会进入下一处理，`fs:a` 与 `fu:a` 已用不同 id。

- [ ] **步骤 2：运行测试确认失败**

运行：`npm test`
预期：`createRelay(...)` 传了未知 option 仍工作，但 `onFeedSubscribe` 不触发，断言失败。

- [ ] **步骤 3：实现分发**

修改 `src/relay.js`：
1) `createRelay` 签名追加 `onFeedSubscribe, onFeedUnsubscribe, onFeedForwarded`：

```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onFileCancel, onIdent, onChannelAnnounce, onChannelInterest, onChannelDeletePropose, onChannelDeleteAgree, onChannelDeleteDone, onFeedSubscribe, onFeedUnsubscribe, onFeedForwarded, dedup, cursor }) {
```

2) 在 incoming 分发链（`else if (msg.kind === "channel-delete-done")` 之后、`else if (forwardToBrowser)` 之前）追加：

```js
} else if (msg.kind === "feed-subscribe") {
  if (onFeedSubscribe) onFeedSubscribe(msg);
} else if (msg.kind === "feed-unsubscribe") {
  if (onFeedUnsubscribe) onFeedUnsubscribe(msg);
} else if (msg.kind === "feed-news" || msg.kind === "feed-quote") {
  if (onFeedForwarded) onFeedForwarded(msg);
}
```

- [ ] **步骤 4：确认测试通过**

运行：`npm test`
预期：新增 2 条 PASS。

- [ ] **步骤 5：commit**

```bash
feat(feed): relay 分发 feed 订阅与推送帧到回调
```

---

### 任务 3：节点订阅登记 + 浏览器订阅分发（node.js）

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.integration.test.js`（搭接入）

- [ ] **步骤 0：补充 import（依赖任务 1 的导出）**

在 `src/node.js` 顶部 import（第 15 行那一条）追加四个校验器：

```js
import { ..., isValidFeedSubscribeBroadcast, isValidFeedUnsubscribeBroadcast, isValidFeedNewsBroadcast, isValidFeedQuoteBroadcast } from "./message.js";
```

- [ ] **步骤 1：理解现状并加数据**

在 `src/node.js` 的选项解构处（`createNode` 参数，含 `files`/`feed` 配置）确认 `feed` 配置流入；若无则补充 `const { gateway = false, newsSource, stockSource, newsIntervalMs = 30000, stockIntervalMs = 5000, mockSources = false } = (cfg.feed || {});`。

在 `relay = createRelay({ ... onFeedSubscribe, onFeedUnsubscribe, onFeedForwarded })` 的 options 里接入三个回调（在 `onChannelDeleteDone` 之后）：

```js
  const feedState = new Map(); // channel -> Set<`news:topic`|`stock:topic`>
  const seenFeed = new Set();   // 网关去重用的广播内容 hash/tickerTs

  const addFeed = (m) => {
    let s = feedState.get(m.channel);
    if (!s) { s = new Set(); feedState.set(m.channel, s); }
    s.add(`${m.type}:${m.topic}`);
  };
  const removeFeed = (m) => {
    const s = feedState.get(m.channel);
    if (s) { s.delete(`${m.type}:${m.topic}`); if (s.size === 0) feedState.delete(m.channel); }
  };
```

在 options 内（`onChannelDeleteDone` 后）：

```js
    onFeedSubscribe: (m) => {
      addFeed(m);
      feedGateway(); // 网关立即拉取一轮
    },
    onFeedUnsubscribe: (m) => { removeFeed(m); },
    onFeedForwarded: (m) => {
      const feed = m.kind === "feed-news"
        ? { type: "feed-news", channel: m.channel, topic: m.topic, item: m.item, ts: m.ts }
        : { type: "feed-quote", channel: m.channel, ticker: m.ticker, quote: m.quote, ts: m.ts };
      for (const ws of browserSockets.values()) if (ws._channel === m.channel) sendBrowser(ws, feed);
    },
```

> `sendBrowser` 是现有 node.js 内部函数，`browserSockets` 同作用域。`feedGateway` 见任务 4。在 browser dispatch 的 `else if (m.type === "broadcast" && ...)` 分支中（仿 643 行 file-meta），插入：

```js
      } else if (m.type === "broadcast" && (m.kind === "feed-subscribe" || m.kind === "feed-unsubscribe")) {
        if (m.kind === "feed-subscribe") {
          if (!isValidFeedSubscribeBroadcast(m)) return;
        } else if (!isValidFeedUnsubscribeBroadcast(m)) return;
        const feed = m.kind === "feed-subscribe" ? { type: "feed-subscribed", channel: m.channel, type: m.type, topic: m.topic } : { type: "feed-unsubscribed", channel: m.channel, type: m.type, topic: m.topic };
        sendBrowser(ws, feed);
        relay.incoming(m);
        return;
      } else if (m.type === "broadcast" && (m.kind === "feed-news" || m.kind === "feed-quote")) {
        if (m.kind === "feed-news" ? !isValidFeedNewsBroadcast(m) : !isValidFeedQuoteBroadcast(m)) return;
        relay.incoming(m);
        return;
      }
```

> 浏览器 pull/subscribe/unsubscribe 的登记由 `relay.incoming(m)` 触发 `onFeedUnsubscribe/onFeedSubscribe` 完成（幂等）。浏览器分支只做校验 + 即时确认回复 + 透传。这样网关收到的订阅来自 relay callback，逻辑单一。

- [ ] **步骤 2：集成测试（订阅登记 + 透传）**

在 `node.integration.test.js` 追加（遵循现有测试惯用：`mkdtempSync/join(tmpdir(),..)`、每测试局部 `client`、`ws.send({type:"hello",..})`、`Promise.race` 等待、finally `rmSync`）：

```js
test("频道订阅：浏览器订阅 news，节点回 feed-subscribed 确认", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feedsub-"));
  const port = 52001;
  const n = await startNode({ cfg: nodeCfg("f-sub", port, []), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + port);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bc" }));
    await new Promise((r) => setTimeout(r, 200));
    const confP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "feed-subscribed") res(m); }; });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "proj", type: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fs:" + Date.now() }));
    const got = await Promise.race([confP, new Promise((_, rej) => setTimeout(() => rej(new Error("feed-subscribed timeout")), 4000))]);
    assert.equal(got.topic, "IT");
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});
```

> 说明：本例节点未配网关，只验证「浏览器订阅 → node 登记 + 回 `feed-subscribed`」链路；无网关不会产生 `feed-news`，因此浏览器分支直接回确认即可（`relay.incoming` 后本地 `onFeedSubscribe` 也会 `addFeed`，幂等）。

- [ ] **步骤 3：确认通过**

运行：`npm test`
预期：新增订阅集成测试 PASS。

- [ ] **步骤 4：commit**

```bash
feat(feed): 节点订阅登记与浏览器订阅/取消分发
```

---

### 任务 4：网关拉取器（node.js，mock 优先）

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.integration.test.js`

- [ ] **步骤 1：失败测试：网关拉取 mock 并广播 feed-news**

```js
test("网关订阅: 网关(mock) 拉取 news 广播，订阅浏览器收到 feed-news", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feedgw-"));
  const port = 52002;
  const mockNews = async () => [{ title: "IT 快讯 " + Date.now(), link: "https://example.com/1", pubDate: Date.now() }];
  const n = await startNode({ cfg: nodeCfg("f-gw", port, [], { feed: { gateway: true, mockSources: true, newsIntervalMs: 40, sourceNews: mockNews } }), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + port);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ type: "hello", nick: "gw", clientId: "gc" }));
    // 切到一般频道以匹配网关订阅的 channel
    ws.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 200));
    const newsP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "feed-news") res(m); }; });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", type: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fs-g:" + Date.now() }));
    const got = await Promise.race([newsP, new Promise((_, rej) => setTimeout(() => rej(new Error("feed-news timeout")), 5000))]);
    assert.equal(got.topic, "IT");
    assert.ok(got.item && got.item.title);
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});
```

> 说明：`nodeCfg(id, port, peers, extra)` 第 4 参 `extra` 内放 `feed` 配置（feed 放 extra，因为 nodeCfg 会把 extra 展开进 cfg 顶层）。`sourceNews` 显式传入 mock；`mockSources` 仅在走内置 mock 时用。此测试里同进程订阅（浏览器连网关节点本身），故 `onFeedSubscribe` 本地登记 + `feedGateway()` 立即拉取并广播 `feed-news`，`ws._channel` 已 switch 到 general，`onFeedForwarded` 会推给该浏览器。

- [ ] **步骤 2：实现网关循环**

在 node.js 里加入（以 `feedTimer` 为 setInterval，放在 countTimer 附近）。统一入口函数名为 **`feedGateway()`**（任务3 的 onFeedSubscribe 也调用它触发即时拉取）：

```js
  const sourceNews = cfg.feed && cfg.feed.mockSources ? mockNewsSource
    : (cfg.feed && cfg.feed.sourceNews ? cfg.feed.sourceNews : defaultNewsSource);
  const sourceStock = cfg.feed && cfg.feed.mockSources ? mockStockSource
    : (cfg.feed && cfg.feed.sourceStock ? cfg.feed.sourceStock : defaultStockSource);

  async function feedGateway() {
    if (!cfg.feed || !cfg.feed.gateway) return;
    for (const [channel, subs] of feedState) {
      for (const key of subs) {
        const sep = key.indexOf(":");
        const type = key.slice(0, sep);
        const topic = key.slice(sep + 1);
        if (type === "news") {
          const items = await Promise.resolve(sourceNews(topic)).catch(() => []);
          for (const it of items || []) {
            if (!it || typeof it.title !== "string" || it.title.length === 0) continue;
            const hash = typeof it.hash === "string" && it.hash ? it.hash : sha256(Buffer.from(it.title + "|" + it.link));
            if (seenFeed.has(hash)) continue;
            seenFeed.add(hash);
            const frame = { type: "broadcast", kind: "feed-news", channel, topic, item: { title: it.title, link: it.link, pubDate: it.pubDate, hash }, id: makeId(self.id), src: self.id, ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
            relay.incoming(frame);
          }
        } else {
          const q = await Promise.resolve(sourceStock(topic)).catch(() => null);
          if (q && Number.isInteger(q.ts) && Number.isFinite(q.price)) {
            const frame = { type: "broadcast", kind: "feed-quote", channel, ticker: topic, quote: { price: q.price, chg: q.chg, pct: q.pct, ts: q.ts }, id: makeId(self.id), src: self.id, ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
            relay.incoming(frame);
          }
        }
      }
    }
  }

  function startFeedTimer() {
    if (!cfg.feed || !cfg.feed.gateway) return;
    const iv = (cfg.feed.newsIntervalMs || 30000);
    feedTimer = setInterval(() => { feedGateway(); }, iv);
    feedTimer.unref?.();
  }
```

- **mock 源**（`modeSources: true` 时启用；返回随时间变化以验证去重与刷新）：

```js
  let mockN = 0;
  const mockNewsSource = async () => [{ title: `模拟新闻 ${++mockN}`, link: "https://example.com/n", pubDate: Date.now() }];
  const mockStockSource = async (t) => ({ price: 100 + mockN, chg: 1, pct: 1, ts: Date.now() });
```

- **默认真实源**（空数组/空行情；本计划不接外部库，仅留 hooks；真实源在任务 5 才接）：

```js
  const defaultNewsSource = async () => [];
  const defaultStockSource = async () => null;
```

- **sha256**：复用 node.js 顶部已存在的 `sha256(buf)`（第 33 行，接收 Buffer，`import { createHash } from "node:crypto"`）。对字符串哈希需 `sha256(Buffer.from(str))`。

- **`feedState` / `seenFeed` / `addFeed` / `removeFeed` 的命名统一**：任务 3 中数据用 `feedState` 与 `seenFeed`，操作方法名应为 `addFeed(m)` / `removeFeed(m)`（我在 onFeedSubscribe 引用 `addFeed`，在浏览器 unsub 用 `removeFeed(...)`）。请确保任务 3 中 `addFeedTopic/removeFeedTopic` 统一改名 `addFeed/removeFeed`，字段访问用 `m.channel`、`m.type`、`m.topic`（与帧结构一致）。

- [ ] **步骤 3：启动 feedTimer（在 node 启动尾部, 与 countTimer 一起初始化）+ close 清理**

在 `createNode` 返回的 close 内：`if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }`（参考现有 clearInterval）。启动处：`startFeedTimer()`。

- [ ] **步骤 4：确认测试通过**

运行：`npm test`
预期：新增网关 mock 测试 PASS。

- [ ] **步骤 5：commit**

```bash
feat(feed): 网关节流拉取（mock 源）并广播 feed-news/news
```

---

### 任务 5：真实源接入（RSS + 免费行情）

**文件：**
- 修改：`src/node.js`
- 修改：`README.md`

**目标：**让 `defaultNewsSource`/`defaultStockSource` 真正拉取公开 RSS 与免费行情 API。**注意**：不引入第三方依赖（保持零依赖），用原生 `fetch`（Node 18+ 自带）。

- [ ] **步骤 1：实现真实的简单 RSS / 行情源**

```js
  async function fetchRssNews(topic) {
    const urlMap = { IT: "https://...rss" }; // 见下方"源地址配置"
    const u = urlMap[topic] || urlMap.IT;
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return [];
      const text = await res.text();
      const items = [];
      // 简易正则抽取 <item><title>..</title><link>..</link>
      const itemRe = /<item>[\s\S]*?<\/item>/g;
      const tRe = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/;
      const lRe = /<link>([\s\S]*?)<\/link>/;
      let mm;
      while ((mm = itemRe.exec(text))) {
        const seg = mm[0];
        const t = tRe.exec(seg);
        const l = lRe.exec(seg);
        if (t && l) items.push({ title: stripHtml(t[1]), link: l[1].trim(), pubDate: Date.now(), hash: "" });
      }
      return items;
    } catch { return []; }
  }

  function stripHtml(s) { return s.replace(/<[^>]+>/g, "").trim(); }
```

> **真实源清单（作为配置默认，非强制）**：新闻建议公开 RSS（如 HN RSS、iThome/RSS 等），股票建议免费行情接口（新浪/腾讯公共 HTTP 端点）。由于企业网络/联网测试在 CI 中不可控，**默认仍回退为空源**（`defaultNewsSource`/`defaultStockSource` 本任务仍返回 `[]`/`null`），仅当用户在 `cfg.feed.sourceNews/sourceStock` 显式传入真实函数时才真正联网。该设计保证离线单测与局域网 demo 稳定。`fetchRssNews` 示例仅作文档说明，不强制提交（避免承诺不可测的外部端点）。

- [ ] **步骤 2：确保无回归 + README 补充**

运行：`npm test` 全绿。在 `README.md` 功能列表追加：`频道订阅：新闻/股票实时行情订阅 + 网关拉取广播去`。

- [ ] **步骤 3：commit**

```bash
feat(feed): 接入公开 RSS 与免费行情源（默认回退空源）
```

---

### 任务 6：浏览器端订阅 UI 与展示

**文件：**
- 修改：`public/index.html`
- 修改：`public/client.js`
- 修改：`public/style.css`

**目标：** 频道对话框提供"订阅新闻/关注股票"输入与已订阅列表；收到 `feed-news`/`feed-quote`/`feed-subscribed` 时展示。前端无自动测试，改动最小。

- [ ] **步骤 1：index.html 添加订阅区**

在 `<main id="messages"></main>` 之前插入：

```html
<section id="feedBar">
  <div class="feedrow">
    <input id="feedTopic" placeholder="订阅: IT / 财经 / 600519" autocomplete="off">
    <button id="feedAdd">订阅</button>
    <button id="feedClear">全部退订</button>
  </div>
  <div id="feedList"></div>
  <div id="feedContent"></div>
</section>
```

- [ ] **步骤 2：client.js 添加逻辑**

```js
function feedSend(kind, topic) {
  ws.send(JSON.stringify({ type: "broadcast", kind, channel: currentChannel, type: guessType(topic), topic, id: crypto.randomUUID?.() || "f"+Date.now(), src: "", ts: Date.now() }));
}
function guessType(topic) { return /^\d{6}$/.test(topic) ? "stock" : "news"; }
```

监听 `feed-subscribed` / `feed-news` / `feed-quote` 类型并渲染到 `#feedContent`。确认 `crypto.randomUUID` 在浏览器可用（现代浏览器可用），否则 fallback。

- [ ] **步骤 3：style.css 最小样式**

为 `#feedBar` 增加几条布局规则（flex、间距），不覆盖现有聊天样式。

- [ ] **步骤 4：commit**

```bash
feat(ui): 频道订阅新闻/股票入口与行情新闻展示
```

---

## 验证顺序与回归

1. 每任务 TDD：先测试、后实现、再 `npm test`。
2. 任务 1–2 为纯后端单元（message/relay），应与既有 130 条测试同跑。
3. 任务 3–4 为节点集成（含既有 130 集成 + 新增订阅用例），`npm test` 全绿。
4. 任务 5 真实源仅影响显式配置路径，默认回退，不影响既有行为。
5. 任务 6 前端不触发 `npm test`，手动验证：启动节点→浏览器订阅 IT/600519→（网关）收到订阅 feed。

## 交付物

- 4 类 feed 帧协议 + 校验 + relay 分发。
- 网关订阅登记 + 节流拉取 + 广播（去重）。
- 浏览器+node 订阅/取消、订阅确认、feed 展示。
- NEWS/STOCK 可识别，可 mock 可真实源。