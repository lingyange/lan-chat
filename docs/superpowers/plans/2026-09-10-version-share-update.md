# 版本分享目录 + 自动更新提醒 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 新增根目录 `share/` 分享目录（version.json + 历史版本包 + 生成脚本 + docs 快照），并让每个 P2P 节点自动对比全网最新版本，浏览器右上角弹出"有新版本"提示、点击确认后从播报节点 HTTP 下载新版本包。

**架构：** 节点层（node）统一管理版本：读 `share/version.json` 作为本机 build，经 relay 新增 `kind="version-update"` 广播无条件泛洪；接收端 `m.build > 本机build` 时给本机所有浏览器推 `type:"version"`；浏览器显示角标并从播报方 `http://<host>:<port>/share/<zip>` 下载。生成脚本改造为写入 `share/` 并递增 build。

**技术栈：** Node.js（ESM，`node --test`）、node:http/node:ws、bash（生成脚本）、浏览器原生 JS。

**规格：** `docs/superpowers/specs/2026-09-10-version-share-update-design.md`

---

## 文件结构

- `src/message.js` — 新增 `isValidVersionUpdateBroadcast(m)` 校验导出（+测试）。
- `src/share.js`（**新建**）— `convertShareVersion(dir)` 语义的：`readShareVersion(dir)`/`ensureShareVersion(dir)`/`writeShareVersion(dir, data)` 读写 `version.json`（+测试）。单一职责、可单测。
- `src/relay.js` — createRelay 新增 `onVersionUpdate` 回调；incoming 分发表加 `kind==="version-update"` 分支（+测试）。
- `src/node.js` — 接入：startNode 支持 `shareDir`；启动读/初始化 build → 定时广播 → 收到 `version-update` 对比并对浏览器下发；HTTP `/share/*` 静态暴露；CLI 保持。
- `public/index.html` — header 右上角新增 `#vUpdate` 按钮。
- `public/client.js` — `onmessage` 加 `type:"version"` 分支 → 显示角标 + 点击确认下载。
- `make-share-zip.command` — 改造为：build+1 → 打包 public/src/config/start.sh/README/docs/share/scripts → 输出 `share/lan-p2p-chat-share-v<N>-<ts>.zip` → 更新 `version.json` → 生成脚本自含于 `share/scripts/`。

**任务分解**（每任务独立可测）：T1 message 校验 → T2 share.js 模块 → T3 relay 泛洪 → T4 node 接入（含 HTTP share + 对比下发）→ T5 浏览器 UI → T6 生成脚本。

---

### 任务 1：message.js — `isValidVersionUpdateBroadcast` 校验

**文件：**
- 修改：`src/message.js`（`isValidRecallBroadcast` 之后）
- 测试：`src/message.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/message.test.js` 末尾新增（沿用该文件既有 import 风格，把 `isValidVersionUpdateBroadcast` 加入顶部 import 列表）：

```js
function validVersionUpdate(over) {
  return Object.assign(
    { type: "broadcast", kind: "version-update", id: "n1:1:aa", src: "n1",
      build: 3, zip: "lan-p2p-chat-share-v3-20260910140000.zip",
      host: "192.168.1.20", port: 8000, ts: 1700000000000, ttl: 6, path: ["n1"] },
    over || {}
  );
}

test("isValidVersionUpdateBroadcast: 合法帧通过", () => {
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate()), true);
});

test("isValidVersionUpdateBroadcast: 非法字段被拒", () => {
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ kind: "chat" })), false, "kind 非 version-update");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ type: "chat" })), false, "type 非 broadcast");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ build: 0 })), false, "build 非正整");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ build: "3" })), false, "build 非整数");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ zip: "" })), false, "zip 空");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ host: "" })), false, "host 空");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ port: 0 })), false, "port 非法");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ path: [] })), false, "path 空");
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/message.test.js`
预期：FAIL，`does not provide an export named 'isValidVersionUpdateBroadcast'`。

- [ ] **步骤 3：编写实现**

在 `src/message.js` 的 `isValidRecallBroadcast` 之后新增（沿用既有 `isValidXxxBroadcast` 风格，复用 `isValidChannel`—本校验不需 channel，但保持同构）：

```js
export function isValidVersionUpdateBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "version-update") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.build) || m.build <= 0) return false;
  if (typeof m.zip !== "string" || m.zip.length === 0) return false;
  if (typeof m.host !== "string" || m.host.length === 0) return false;
  if (!Number.isInteger(m.port) || m.port <= 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/message.test.js`
预期：PASS，且全部既有用例仍通过。

- [ ] **步骤 5：Commit**

```bash
git add src/message.js src/message.test.js
git commit -m "feat(version): message.js 新增 isValidVersionUpdateBroadcast 校验"
```

---

### 任务 2：share.js — version.json 读写/初始化模块

**文件：**
- 创建：`src/share.js`
- 测试：`src/share.test.js`

`share/version.json` 结构：`{ build: <int>, publishedAt: <ISO string>, releaseNotes: <string|"">, zip: <string> }`。

- [ ] **步骤 1：编写失败的测试**

创建 `src/share.test.js`（用 `mkdtempSync` + `tmpdir()` + `join`，仿 `config.test.js` 风格）：

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShareVersion, ensureShareVersion, writeShareVersion } from "./share.js";

function tmpDir() { return mkdtempSync(join(tmpdir(), "share-test-")); }

test("readShareVersion: 缺省返回 null", () => {
  assert.equal(readShareVersion(tmpDir()), null);
});

test("ensureShareVersion: 缺省初始化 build:1 并写盘", () => {
  const d = tmpDir();
  mkdirSync(d, { recursive: true });
  const v = ensureShareVersion(d);
  assert.equal(v.build, 1);
  assert.equal(v.zip, "");
  const onDisk = readShareVersion(d);
  assert.equal(onDisk.build, 1);
});

test("ensureShareVersion: 已存在则原样返回不覆盖", () => {
  const d = tmpDir();
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "version.json"), JSON.stringify({ build: 5, publishedAt: "", releaseNotes: "", zip: "x.zip" }));
  const v = ensureShareVersion(d);
  assert.equal(v.build, 5);
});

test("writeShareVersion: 写入可再次读出", () => {
  const d = tmpDir();
  mkdirSync(d, { recursive: true });
  writeShareVersion(d, { build: 2, publishedAt: "t", releaseNotes: "note", zip: "z.zip" });
  const v = readShareVersion(d);
  assert.equal(v.build, 2);
  assert.equal(v.zip, "z.zip");
  assert.equal(v.releaseNotes, "note");
});
```

- [ ] **步骤 2：运行测试验证失败**

运行：`node --test src/share.test.js`
预期：FAIL，`Cannot find module './share.js'`。

- [ ] **步骤 3：编写实现**

创建 `src/share.js`（同步 fs 即可，`readShareVersion` 缺文件返回 null，其余语义见测试）：

```js
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function readShareVersion(dir) {
  const p = join(dir, "version.json");
  if (!existsSync(p)) return null;
  try {
    const d = JSON.parse(readFileSync(p, "utf8"));
    if (!d || typeof d.build !== "number") return null;
    return {
      build: d.build,
      publishedAt: typeof d.publishedAt === "string" ? d.publishedAt : "",
      releaseNotes: typeof d.releaseNotes === "string" ? d.releaseNotes : "",
      zip: typeof d.zip === "string" ? d.zip : "",
    };
  } catch { return null; }
}

export function ensureShareVersion(dir) {
  mkdirSync(dir, { recursive: true });
  const existing = readShareVersion(dir);
  if (existing) return existing;
  const init = { build: 1, publishedAt: "", releaseNotes: "", zip: "" };
  writeShareVersion(dir, init);
  return init;
}

export function writeShareVersion(dir, data) {
  mkdirSync(dir, { recursive: true });
  const normalized = {
    build: data.build,
    publishedAt: data.publishedAt,
    releaseNotes: data.releaseNotes,
    zip: data.zip,
  };
  writeFileSync(join(dir, "version.json"), JSON.stringify(normalized, null, 2), "utf8");
}
```

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/share.test.js`
预期：PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/share.js src/share.test.js
git commit -m "feat(version): share.js version.json 读写/初始化模块"
```

---

### 任务 3：relay.js — `onVersionUpdate` 回调 + 泛洪分支

**文件：**
- 修改：`src/relay.js:3`（createRelay 参数）、`src/relay.js` incoming 分发表
- 测试：`src/relay.test.js`

- [ ] **步骤 1：编写失败的测试**

在 `src/relay.test.js` 新增（仿任务 recall 现有用例风格，读自 `src/relay.test.js` 既有 recall 用例）：

```js
test("relay: version-update 广播触发 onVersionUpdate 并泛洪给所有邻居", () => {
  const hits = [];
  const sent = [];
  const r = createRelay({
    selfId: "self", getNeighbors: () => [{ id: "A" }, { id: "B" }],
    sendToNeighbor: (n, m) => sent.push([n.id, m]),
    onVersionUpdate: () => { hits.push("version"); }, dedup: () => true, cursor: () => true,
  });
  r.incoming({ type: "broadcast", kind: "version-update", id: "r:1", src: "X", build: 3, zip: "z.zip", host: "h", port: 8000, ts: 1, ttl: 6, path: ["X"] }, "X");
  assert.equal(hits.length, 1, "触发 onVersionUpdate");
  assert.equal(sent.length, 2, "泛洪给两个邻居");
  assert.ok(sent.every(([, m]) => m.kind === "version-update" && m.path.includes("self")), "携带自路径");
});
```

注意：先读 `src/relay.test.js` 既有 recall 用例确认 createRelay 必填回调与 `sent` 记录格式，保持一致（若需 `cursor`/`dedup` 等对象属性则照既有补全）。

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/relay.test.js`
预期：FAIL，`onVersionUpdate` 未调用。

- [ ] **步骤 3：编写实现**

`src/relay.js:3`：在 `createRelay({...})` 参数解构列表加入 `onVersionUpdate`（紧跟 `onRecall` 后，以实际现有参数列表为准插入）。在 incoming 分发表中（`recall` 分支之后、现有 `else if (forwardToBrowser)` 之前）新增：

```js
      } else if (msg.kind === "version-update") {
        if (onVersionUpdate) onVersionUpdate(msg);
      } else if (forwardToBrowser) {
```

**注意：** `version-update` 的 `kind` 非 undefined，会落入下方无条件泛洪 else 分支（与 recall 一致），无需改动泛洪逻辑。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/relay.test.js`
预期：PASS，全部既有用例仍通过。

- [ ] **步骤 5：Commit**

```bash
git add src/relay.js src/relay.test.js
git commit -m "feat(version): relay 新增 version-update 无条件泛洪与 onVersionUpdate 回调"
```

---

### 任务 4：node.js — 接入版本广播、对比下发、HTTP share 暴露

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.integration.test.js`、`src/share.test.js`（已有）

本任务较大的文件，按子步骤推进。TDD 以 `node.integration.test.js` 端到端用例为准。

- [ ] **步骤 1：编写失败测试（端到端）**

在 `src/node.integration.test.js` 末尾新增，完全仿照既有"端到端：A 撤回消息 → B 浏览器收到 recall"用例（line 831-869）的 `nodeCfg`/`startNode`/`client()`/Promise 等待模式。关键：给 A 和 B 都传 `shareDir`（A build 高、B build 低），并在 A 的 shareDir 放一个测试 zip 文件以便验证 `/share/*` HTTP 可拉取。先在文件顶部 import 加入 `writeShareVersion`（来自 `./share.js`）：

```js
import { writeShareVersion } from "./share.js";

test("版本更新：高 build 节点广播 → 低 build 节点浏览器收到 version 提醒并可下载", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "vaA-"));
  const dirB = mkdtempSync(join(tmpdir(), "vaB-"));
  const shareA = mkdtempSync(join(tmpdir(), "vaSH-"));
  const shareB = mkdtempSync(join(tmpdir(), "vaSL-"));
  writeShareVersion(shareA, { build: 3, publishedAt: "", releaseNotes: "r", zip: "pkg.zip" });
  writeShareVersion(shareB, { build: 1, publishedAt: "", releaseNotes: "", zip: "" });
  writeFileSync(join(shareA, "pkg.zip"), Buffer.from("PKG"), "utf8");
  const a = await startNode({ cfg: nodeCfg("va-a", 43201, [{ id: "va-b", host: "127.0.0.1", port: 43202 }]), dataDir: dirA, shareDir: shareA });
  const b = await startNode({ cfg: nodeCfg("va-b", 43202, [{ id: "va-a", host: "127.0.0.1", port: 43201 }]), dataDir: dirB, shareDir: shareB });
  const clients = [];
  const client = (url) => { const w = new WebSocket(url); clients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 400));
    const got = new Promise((res) => {
      const bob = client("ws://127.0.0.1:43202");
      bob.onopen = () => bob.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bob" }));
      bob.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "version") res(m); };
    });
    const v = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error("version timeout")), 4000))]);
    assert.equal(v.build, 3, "B 浏览器应收到版本 build 3");
    assert.equal(v.zip, "pkg.zip");
    assert.ok(v.url.startsWith("http://127.0.0.1:43201/share/pkg.zip"), "url 指向 A 的 /share/pkg.zip");
    const http = await fetch(v.url);
    assert.equal(http.status, 200, "A 的 /share/ 可下载该 zip");
    assert.equal(await http.text(), "PKG");
  } finally {
    a.close(); b.close();
    for (const w of clients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
    rmSync(shareA, { recursive: true, force: true }); rmSync(shareB, { recursive: true, force: true });
  }
});
```

**关键**：仿照既有用例（line 831-869）——`nodeCfg(id,port,peers)` 构建 cfg、`startNode({cfg,dataDir,shareDir})`、`client()` 建立 WebSocket、用 Promise 等待 `type:"version"`、finally 里 close + `rmSync` 清理。若 `fetch` 在现有测试中不可用（该文件内查是否已用 `fetch`/`http`），改用 `http.get` 轮询 A 的 `/share/pkg.zip` 断言 200；保持一致即可。

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/node.integration.test.js`
预期：FAIL（`onVersionUpdate` 未接/`type:"version"` 未收/`/share` 未暴露）。

- [ ] **步骤 3：实现 node.js 变更**

**a. startNode 支持 `shareDir`**（`src/node.js:244`）：

```js
export async function startNode({ cfg, dataDir = "data", publicDir = "public", shareDir = "share" }) {
```

**b. HTTP `/share/*` 暴露**：在 `handler`（`src/node.js:1004`）的 `/file/` 分支后、`const file = resolve(join(root, url))` 之前插入：

```js
    if (url.startsWith("/share/")) {
      const shareRoot = resolve(shareDir);
      const rel = url.slice("/share/".length);
      const f = resolve(join(shareRoot, rel));
      if (f !== shareRoot && !f.startsWith(shareRoot + sep)) { res.writeHead(403); res.end("Forbidden"); return; }
      const e = extname(f);
      if (e === "") { res.writeHead(404); res.end("Not found"); return; }
      createReadStream(f)
        .on("error", () => { res.writeHead(404); res.end("Not found"); })
        .once("open", () => { res.writeHead(200, { "Content-Type": MIME[e] || "application/octet-stream" }); })
        .pipe(res);
      return;
    }
```

**c. 读取/初始化本地 build**（在 `createRelay` 附近，access `shareDir`）：

```js
  const localVersion = ensureShareVersion(shareDir);
```

**d. 构造并广播 version-update**（新增函数，供启动/周期/手动调用）：

```js
  function broadcastVersion() {
    const v = ensureShareVersion(shareDir);
    const pathSeed = typeof self.host === "string" && typeof self.port === "number" ? { host: self.host, port: self.port } : {};
    relay.incoming({
      type: "broadcast", kind: "version-update", id: makeId(self.id), src: self.id,
      build: v.build, zip: v.zip, host: (pathSeed.host || "localhost"), port: (pathSeed.port || self.port),
      ts: Date.now(), ttl: TTL_DEFAULT, path: [],
    });
  }
```

（`self` 为节点自身对象，含 `id`/`host`/`port`。若 node.js 中 `self.host`/`self.port` 已有同名，直接使用。）

**e. 启动后广播一次 + 周期广播 + 浏览器接入触发**（在 startNode 中 server 启动后调用 `broadcastVersion()`；并在浏览器 hello/建立连接后（node.js 中 `sendBrowser(ws,{type:"history",...})` line 1164 附近）追加 `broadcastVersion()`，确保"任何进聊天室的立即触发一次对比"；周期用 `setInterval`）：

```js
  broadcastVersion();
  const versionTimer = setInterval(broadcastVersion, 3 * 60 * 1000);
  versionTimer.unref && versionTimer.unref();
```

（清理：`close` 内 `clearInterval(versionTimer)`。）

**f. createRelay 注册 `onVersionUpdate`**（`src/node.js:652` createRelay 回调处新增，仿 `onRecall`）：

```js
    onVersionUpdate: (m) => {
      if (!(m.build > localVersion.build)) return;
      localVersion.build = m.build; localVersion.zip = m.zip;
      const url = `http://${m.host}:${m.port}/share/${m.zip}`;
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "version", build: m.build, zip: m.zip, url });
    },
```

**g. 广播校验链加 `isValidVersionUpdateBroadcast`**：在 peer socket 链（`src/node.js:976`）与浏览器 wss 链（`src/node.js:1067`）的 if 条件里追加 `|| isValidVersionUpdateBroadcast(m)`；并在 `src/node.js:18` import 列表加 `isValidVersionUpdateBroadcast`。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test src/node.integration.test.js`
预期：PASS。再 `node --check src/node.js`、`node --test src/share.test.js`。

- [ ] **步骤 5：Commit**

```bash
git add src/node.js src/node.integration.test.js
git commit -m "feat(version): node 接入版本广播/对比下发/HTTP /share 暴露"
```

---

### 任务 5：浏览器 UI — 右上角版本角标 + 确认下载

**文件：**
- 修改：`public/index.html`、`public/client.js`
- 测试：无独立单测（依赖 T4 的端到端 `type:"version"` 覆盖；`node --check` 校验语法）

- [ ] **步骤 1：加入分享/UI 结构**

在 `public/index.html` 的 `<header>` 右上角区域（`#identities`/`#disclaimer` 附近）新增按钮：

```html
<button id="vUpdate" class="hidden">🔄 新版本</button>
```

- [ ] **步骤 2：实现 client.js onmessage + 点击下载**

在 `public/client.js` 中新增 `type:"version"` 分支（在 onmessage 现有各 type 分支附近），并在某处初始化点击处理：

```js
// onmessage 内新增分支
else if (m.type === "version") {
  showVersionUpdate(m);
}

// 新增函数（放在 showCtxMenu 附近）：
function showVersionUpdate(m) {
  const btn = document.getElementById("vUpdate");
  if (!btn) return;
  btn.textContent = `🔄 有新版本 v${m.build}`;
  btn.classList.remove("hidden");
  btn.onclick = () => {
    if (!confirm(`发现新版本 v${m.build}，是否下载？`)) return;
    const a = document.createElement("a");
    a.href = m.url;
    a.download = m.zip || "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
}
```

- [ ] **步骤 3：语法校验**

运行：`node --check public/client.js`
预期：SYNTAX OK。

- [ ] **步骤 4：Commit**

```bash
git add public/index.html public/client.js
git commit -m "feat(version): 浏览器右上角版本角标与确认下载"
```

---

### 任务 6：生成脚本 — 写入 share/ + build 递增

**文件：**
- 修改：`make-share-zip.command`（或在根目录新增 `make-share.command` 并让 .command 调用它——选择其一，保持单一入口）
- 测试：无 node 测试；提供命令可手动运行验证

- [ ] **步骤 1：改造脚本内容**

在 `make-share-zip.command` 中，于现有"打包到临时目录"之前注入版本号计算与 `version.json` 维护，并将输出目录从根目录改为 `share/`。核心新增（插到 `OUT=` 前后）：

```bash
# 读/初始化 build
VJSON="$BASE_DIR/share/version.json"
OLD_BUILD=0
if [ -f "$VJSON" ]; then
  OLD_BUILD=$(grep -o '"build"[[:space:]]*:[[:space:]]*[0-9]*' "$VJSON" | grep -o '[0-9]*$' | head -1 || echo "0")
fi
[ -n "$OLD_BUILD" ] || OLD_BUILD=0
NEW_BUILD=$((OLD_BUILD + 1))
STAMP=$(date +%Y%m%d-%H%M%S)
ZIP_NAME="lan-p2p-chat-share-v${NEW_BUILD}-${STAMP}.zip"
OUT="$BASE_DIR/share/$ZIP_NAME"
mkdir -p "$BASE_DIR/share"
```

将原先 `OUT="$BASE_DIR/lan-p2p-chat-share-$STAMP.zip"` 替换为上述。在 zip 成功生成后，写回 `version.json`：

```bash
mkdir -p "$BASE_DIR/share/scripts"
cp "$0" "$BASE_DIR/share/scripts/$(basename "$0")"
cat > "$VJSON" <<EOF
{
  "build": $NEW_BUILD,
  "publishedAt": "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)",
  "releaseNotes": "",
  "zip": "$ZIP_NAME"
}
EOF
```

并将分享包内容加入 `docs/`（在现有的 file 复制段补 `cp -R docs "$TMP/docs/"`）。

- [ ] **步骤 2：手动验证**

运行：`bash make-share-zip.command`
预期：在 `share/` 生成 `lan-p2p-chat-share-v<N>-<ts>.zip`，`share/version.json` build 递增、zip 正确，`share/scripts/` 含脚本副本，包内含 docs。再次运行 build 再 +1。（可用 `rm -rf share/` 后重跑验证初始化 build:1。）

- [ ] **步骤 3：Commit**

```bash
git add make-share-zip.command
git commit -m "feat(version): 生成脚本写入 share/ 并递增 build"
```

---

## 规格覆盖核对（自检）

- 分享目录 `share/` + version.json：T2、T6 ✅
- 版本号自增 build：T2（ensure/write）、T6（脚本 +1）✅
- 生成脚本入分享文件：T6（cp $0 → share/scripts）✅
- docs 入分享：T6（cp -R docs）✅
- 节点对比本地 vs 最新：T4（onVersionUpdate `m.build > localVersion.build`）✅
- 右上角提示有新版本：T4（发 type:"version"）+ T5（#vUpdate 角标）✅
- 点击询问是否下载：T5（confirm + a.download）✅
- 传播载体（HTTP /share 暴露）：T4 🅑 ✅
- 广播（启动+周期+手动）：T4（broadcastVersion 启动/interval；手动 CLI 未做，按规格 YAGNI，周期兜底）✅
- 广播泛洪：T3 ✅
- 任何人新生成 → 其他人收到：T4 周期广播 + T6 发布后下一周期播报 ✅
- 校验：T1 ✅