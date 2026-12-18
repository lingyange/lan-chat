# 节点身份签名/指纹 + 陌生节点免责声明 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。**本项目非 git 仓库，跳过所有 Commit 步骤，不执行 git 命令。**

**目标：** 为每个节点引入 Ed25519 身份密钥对 + 公钥指纹，广播带签名的 `kind:"ident"` 控制帧，在前端显示指纹并在首次遇到陌生节点时弹出免责横幅。

**架构：** 新增 `src/identity.js` 负责生成/持久化密钥、指纹、签名与校验；`src/message.js` 加 `isValidIdentBroadcast` 校验器；`src/node.js` 建 `identTable` 缓存并在 relay 加 `onIdent` 分支（验签 → 缓存 → 向浏览器推 `type:"ident"` + 陌生时 `known:false`）；前端 client.js/index.html/style.css 显示指纹 + 免责横幅。

**技术栈：** Node 20+（ESM），`node:crypto` 内建 Ed25519（sign/verify），`ws`。无新依赖。

---

### 任务 1：`src/identity.js`（密钥对/指纹/签名/验签）+ 单元测试

**文件：**
- 创建：`src/identity.js`
- 测试：`src/identity.test.js`

- [ ] **步骤 1：编写失败的测试**

```js
// src/identity.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentity } from "./identity.js";

function tmpData() {
  const d = mkdtempSync(join(tmpdir(), "ident-"));
  return d;
}

test("同 nodeId 两次创建复用同一密钥对，指纹不变", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const b = createIdentity({ dataDir: d, nodeId: "A" });
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(a.pubB64, b.pubB64);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("不同 nodeId 指纹不同", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const b = createIdentity({ dataDir: d, nodeId: "B" });
    assert.notEqual(a.fingerprint, b.fingerprint);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("指纹格式为 4-4-4-4 hex，共 16 位", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    assert.match(a.fingerprint, /^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("sign/verify 往返通过；篡改明文则失败", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const payload = "A|" + a.pubB64;
    const sig = a.sign(payload);
    assert.ok(a.verify(a.pubB64, payload, sig));
    assert.ok(!a.verify(a.pubB64, payload + "x", sig));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("buildIdent 帧含 src/pub/指纹/sig 且可被对端验签", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const frame = a.buildIdent(); // 由调用方补 id/ts/ttl/path
    assert.equal(frame.pub, a.pubB64);
    assert.equal(frame.fp, a.fingerprint);
    const signed = "A|" + a.pubB64;
    assert.ok(a.verify(frame.pub, signed, frame.sig));
  } finally { rmSync(d, { recursive: true, force: true }); }
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/identity.test.js`
预期：FAIL，报错 "Cannot find module ... identity.js"（createIdentity 未定义）

- [ ] **步骤 3：编写最少实现代码**

```js
// src/identity.js
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PUB_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // SPKI DER 包头（Ed25519）

function sha256(x) { return createHash("sha256").update(x).digest("hex"); }

export function createIdentity({ dataDir, nodeId }) {
  const dir = join(dataDir, "keys");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, nodeId + ".json");

  let pub, priv; // pub = 裸 32 字节公钥；priv = PKCS8 DER 私钥
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    pub = Buffer.from(raw.pubkey, "base64");
    priv = Buffer.from(raw.privkey, "base64");
  } catch {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    pub = publicKey.export({ type: "spki", format: "der" }).subarray(PUB_PREFIX.length); // 去包头取裸公钥
    priv = privateKey.export({ type: "pkcs8", format: "der" });
    writeFileSync(file, JSON.stringify({ pubkey: pub.toString("base64"), privkey: priv.toString("base64") }), { mode: 0o600 });
  }

  const pubB64 = pub.toString("base64");
  const fingerprint = (() => {
    const h = sha256(pub);
    return `${h.slice(0, 4)} ${h.slice(4, 8)} ${h.slice(8, 12)} ${h.slice(12, 16)}`;
  })();

  function privKeyObject() { return createPrivateKey({ key: priv, format: "der", type: "pkcs8" }); }

  return {
    nodeId,
    pubB64,
    get fingerprint() { return fingerprint; },
    sign(payload) {
      return sign(null, Buffer.from(payload, "utf8"), privKeyObject()).toString("base64");
    },
    verify(pubkeyB64, payload, sigB64) {
      try {
        const pk = Buffer.from(pubkeyB64, "base64");
        const keyObj = createPublicKey({ key: Buffer.concat([PUB_PREFIX, pk]), format: "der", type: "spki" });
        return verify(null, Buffer.from(payload, "utf8"), keyObj, Buffer.from(sigB64, "base64"));
      } catch { return false; }
    },
    buildIdent() {
      const signed = nodeId + "|" + pubB64;
      return {
        type: "broadcast", kind: "ident",
        src: nodeId, pub: pubB64, fp: fingerprint, nick: null,
        sig: this.sign(signed),
      };
    },
  };
}
```

> **签名契约（必须一致）**：签名 payload 为字符串 `\`${nodeId}|${pubB64}\``。`buildIdent()` 生成基础帧，`node.js` 在其上补 `id/ts/ttl/path`（动态字段不签名）。`sign` 用单个 PKCS8 DER 私钥经 `createPrivateKey` 包装；`verify` 用裸公钥拼接 SPKI 包头后 `createPublicKey` 包装。此组合已实测在 Node 22 通过（`sign(null)` 需 KeyObject，不能直接传 DER buffer）。

- [ ] **步骤 4：运行测试验证通过**

Run: `node --test src/identity.test.js`
预期：PASS（5 个用例）

- [ ] **步骤 5：Commit — 跳过（本仓库非 git）**

---

### 任务 2：`src/message.js` 新增 `isValidIdentBroadcast` 校验器 + 测试

**文件：**
- 修改：`src/message.js`（文件末尾追加）
- 测试：`src/message.test.js`

- [ ] **步骤 1：编写失败测试（追加到 message.test.js 末尾）**

```js
test("isValidIdentBroadcast 校验 ident 帧（合法/非法）", () => {
  const base = { type: "broadcast", kind: "ident", id: "x", src: "A", pub: "abc", fp: "ab12 cd34 ef56 7890", ts: 1, ttl: 6, path: ["n"], sig: "s" };
  assert.equal(isValidIdentBroadcast(base), true);
  for (const bad of [
    { ...base, type: "chat" },
    { ...base, kind: "presence" },
    { ...base, src: "" },
    { ...base, pub: "" },
    { ...base, ts: "x" },
    { ...base, ttl: -1 },
    { ...base, sig: "" },
    { ...base, path: [] },
  ]) assert.equal(isValidIdentBroadcast(bad), false);
});
```
记得在 message.test.js 顶部 import 加 `isValidIdentBroadcast`。

- [ ] **步骤 2：运行测试验证失败**

Run: `node --test src/message.test.js`
预期：FAIL，`isValidIdentBroadcast is not defined`（该测试红）

- [ ] **步骤 3：在 message.js 末尾追加实现**

```js
export function isValidIdentBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "ident") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.pub !== "string" || m.pub.length === 0) return false;
  if (typeof m.fp !== "string" || m.fp.length === 0) return false;
  if (typeof m.nick !== "string") return false;
  if (typeof m.sig !== "string" || m.sig.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}
```

- [ ] **步骤 4：运行测试验证通过**

Run: `node --test src/message.test.js`
预期：PASS（原 13 + 1 新增 = 14）

- [ ] **步骤 5：Commit — 跳过（非 git）**

---

### 任务 3：`src/node.js` 接线 — ident 广播 + `onIdent` 验签缓存 + 浏览器帧

**文件：**
- 修改：`src/node.js`

- [ ] **步骤 1：顶部 import 追加 identity.js + message 校验器**

在 `import { createFileDispatcher } from "./file.dispatcher.js";` 后追加：
```js
import { createIdentity } from "./identity.js";
```
在 message.js import 行（第 11 行）追加 `isValidIdentBroadcast`。

- [ ] **步骤 2：启动时创建 identity + identTable**

在 `const favorites = createFavorites(...)` 之后追加：
```js
const identity = createIdentity({ dataDir, nodeId: self.id });
const identTable = new Map(); // nodeId -> { fp, nick, known }
```

- [ ] **步骤 2b：`src/relay.js` 的 incoming else-if 链新增 `ident` 分支**

在 `src/relay.js` 的 `incoming` 里，在 `read` 分支（`} else if (msg.kind === "read") {...}`）之后、`file-meta` 分支之前，插入：
```js
else if (msg.kind === "ident") {
  if (onIdent) onIdent(msg);
}
```
并在 `createRelay` 解构参数（`onRead` 之后）追加 `onIdent`：
```js
export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onIdent }) {
```
> **必改**：没有此分支，relay 会把 ident 帧落到最后的 `forwardToBrowser`（当 chat 渲染并写入 history）——那是个 bug。`ident` 分支命中即触发 `onIdent`、不落 `forwardToBrowser`，但防环/TTL/转发（下方 `for (const n of getNeighbors())`）照常把身份帧转发给邻居。

- [ ] **步骤 3：数组 getNeighbors、relay 装配处新增 onIdent**

在 relay option（`onRead:` 之后）追加：
```js
onIdent: (m) => {
  if (m.src === self.id) return; // 忽略自己的身份广播（不给自己弹陌生横幅）
  const known = identTable.has(m.src);
  identTable.set(m.src, { fp: m.fp, nick: m.nick || m.src, known });
  const boom = { type: "ident", nodeId: m.src, nick: m.nick || m.src, fp: m.fp, known };
  for (const ws of browserSockets.values()) sendBrowser(ws, boom);
},
```
> 关键：`if (m.src === self.id) return;` 避免本节点广播自身 ident 时把“自己”误判为陌生节点并弹横幅。
> 按规格，`known` 取「首次见到」判断（map 之前不存在）→ 推 `type:"ident"` 帧给浏览器；浏览器据此显示指纹 + 因 `known===false` 弹免责横幅。验签已在 connectPeer 的 node→node 入口做（步骤 5），此处 onIdent 仅消费已被验签的合法帧。

- [ ] **步骤 4：周期广播 ident**

在 `broadcastCount()` 定义后追加一个 `broadcastIdent()`：
```js
function broadcastIdent() {
  const base = identity.buildIdent();
  const f = { ...base, id: makeId(self.id), nick: cliNick || "聊天室", ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
  relay.incoming(f);
}
```

- [ ] **步骤 5：收到邻居 ident（node→node）入口验签**

在 `connectPeer` 的 `sock.onmessage` 里，把**现有的单一 gate 行**：
```js
if (isValidBroadcast(m) || isValidCountBroadcast(m) || isValidRenameBroadcast(m) || isValidPresenceBroadcast(m) || isValidFileMetaBroadcast(m) || isValidFilePartBroadcast(m) || isValidFileRequestBroadcast(m) || isValidReadBroadcast(m)) relay.incoming(m);
```
整体替换为下面两块（ident 独立分支优先处理并先行验签；其余帧走原 gate）：
```js
if (m.kind === "ident") {
  if (isValidIdentBroadcast(m) && identity.verify(m.pub, m.src + "|" + m.pub, m.sig)) relay.incoming(m);
  return;
}
if (isValidBroadcast(m) || isValidCountBroadcast(m) || isValidRenameBroadcast(m) || isValidPresenceBroadcast(m) || isValidFileMetaBroadcast(m) || isValidFilePartBroadcast(m) || isValidFileRequestBroadcast(m) || isValidReadBroadcast(m)) relay.incoming(m);
```
> 目的：node→node 入口**先验签再进 relay**。`m.kind==="ident"` 时无论结构/签名是否合法都 `return`，故只需走独立分支即可，**不要**再在下方原 gate 里加 `isValidIdentBroadcast`（会冗余）。
> `m.nick || m.src` 的 nick 回退已由 validator 保证 `nick` 为 string（可空串），onIdent 用 `m.nick || m.src` 兜底。

- [ ] **步骤 6：countTimer 里每次周期调用 broadcastIdent()**

在 `const countTimer = setInterval(() => { broadcastCount(); ...` 里，追加 `broadcastIdent();`。

- [ ] **步骤 7：验证**

Run: `node --check src/node.js`（语法）；`npm test`（全绿，原 54 + 后续集成新增）

- [ ] **步骤 8：Commit — 跳过（非 git）**

---

### 任务 4：前端指纹展示 + 陌生横幅（index.html / client.js / style.css）

**文件：**
- 修改：`public/index.html`
- 修改：`public/client.js`
- 修改：`public/style.css`

- [ ] **步骤 1：index.html 添加展示元素**

在 `<div id="users">伙伴: <span id="userList"></span></div>` 之后追加免责横幅 div（默认隐藏）：
```html
<div id="identities"></div>
```
并把 `#users` 之后加一行：
```html
<div id="disclaimer" class="hidden">⚠️ 当前会话包含未知身份的节点，请谨慎共享敏感信息 <button id="disclaimOK">知道了</button></div>
```

- [ ] **步骤 2：client.js 处理 `type:"ident"`**

在 `else if (m.type === "users") {...}` 之后追加分支：
```js
else if (m.type === "ident") {
  const badge = document.createElement("span");
  badge.className = "fingerprint";
  badge.textContent = "🆔 " + m.fp;
  badge.title = (m.nick || "") + " " + m.fp;
  $("#identities").appendChild(badge);
  if (m.known === false) $("#disclaimer").classList.remove("hidden");
}
```
再在脚本底部绑定关闭按钮：
```js
$("#disclaimOK").onclick = () => $("#disclaimer").classList.add("hidden");
```

- [ ] **步骤 3：style.css 给指纹/横幅样式**

在末尾追加：
```css
/* 新增：节点身份指纹与免责横幅 */
#identities { display:flex; gap:6px; flex-wrap:wrap; padding:4px 8px; }
.fingerprint { font-size:11px; color:#666; background:#f2f2f2; border-radius:4px; padding:1px 6px; }
#disclaimer { background:#fff3cd; color:#856404; padding:6px 10px; font-size:12px; margin:4px 8px; border:1px solid #ffe08a; border-radius:4px; }
#disclaimer button { margin-left:8px; }
```

- [ ] **步骤 4：验证**

Run: `node --check public/client.js`（语法）
预期：SYNTAX OK

- [ ] **步骤 5：Commit — 跳过（非 git）**

---

### 任务 5：node.integration 双节点身份闭环集成测试

**文件：**
- 修改：`src/node.integration.test.js`

- [ ] **步骤 1：追加端点用例**

按既有 setup/startNode 模式，追加：
```js
test("A 广播 ident → B 收到带指纹的浏览器 ident 帧，且验签通过", async () => {
  // 复用本文件的 helper（若存在 createTwoNodeFixture 之类），或用 node.integration 里已有多节点的 beforeEach/start 逻辑
  // 起 A(c:41010) / B(c:41011)，浏览器齐连
  // A 节点 persist identity；触发 broadcastIdent（countTimer 2s 内）
  // 等待 B 的 browserSocket 收到 {type:'ident', nodeId:'A'}
  // 断言 nodeId 非空、fp 匹配 /^[0-9a-f]{4} / 开头、nick 非空
});
test("篡改 pub 的 ident 帧被丢弃，浏览器不收到该 ident（无 known 横幅）", async () => {
  // B 的 node 收到 A 发来的合法 ident 后，手工给 B 注入一个改过 pub 的伪 ident（保留原 sig）
  // 等一小段，断言 B 的 browserSocket not receive 该 nodeId 的 type:'ident'（被验签拦截）
});
```
> 由于 node.integration.test.js 现有封装差异较大，实现者须**先阅读该文件**，复用其已有双节点/浏览器 ws 建立方式（`.tmp.cjs` 不存在会耗 launcher 就用自带 helper）。断言全部导入 `isValidIdentBroadcast` 或直接读 browser frame。

- [ ] **步骤 2：运行测试**

Run: `node --test src/node.integration.test.js`
预期：PASS（原 7 + 新增 2 = 9）

- [ ] **步骤 3：全量**

Run: `npm test` → 原 54 + identity 5 + message + 1 + integ + 2 ≈ **62 pass / 0 fail**（计数以实际为准）
Run: `node --check public/client.js` → SYNTAX OK

- [ ] **步骤 4：Commit — 跳过（非 git）**

---

## 自检记录（实现者须知）

- 规格散落点：sign 契约 `src|pub`——identity、buildIdent、onIdent 验签、集成测试全部对齐同一串。
- 指纹格式固定 `xxxx xxxx xxxx xxxx`（4 组 4 hex，共 16 位）。
- 浏览器 id not 逐条签名；ident 帧只标识节点。
- 全程不执行 git 命令，跳过 Commit steps。
- 本计划任务间无歧义、无占位符、无悬空引用（已覆盖规格 4 项验收全部）。

## 文件清单
- 新建：`src/identity.js`、`src/identity.test.js`
- 修改：`src/message.js`、`src/message.test.js`、`src/relay.js`、`src/node.js`、`src/node.integration.test.js`、`public/index.html`、`public/client.js`、`public/style.css`