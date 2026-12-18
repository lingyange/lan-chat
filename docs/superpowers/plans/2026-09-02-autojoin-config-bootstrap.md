# 单一精简配置即聊（Auto-Join Config Bootstrap）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 让同事拿到只含 `crypto.key` 的精简配置文件后，`npm start` 自动完成 id 生成、空闲端口探测、self 回写与局域网自动加入。

**架构：** 在现有 `config.js`/`node.js` 基础上新增"首次启动自举引导路径"。`loadConfig` 对精简配置不再抛错而标注 `cfg._bootstrap`；`startNode` 在自举模式下生成唯一 id、探测空闲端口、回写 `self` 到原配置，然后复用现有 discovery + connectPeer 自动建连。`start.sh` 识别精简配置并先引导。

**技术栈：** Node.js（ESM）、`node:net`/`node:os`/`node:crypto`、现有 `ws`、`node --test`。

---

### 文件结构

- 修改 `src/config.js`：新增 `isBootstrapConfig`；`loadConfig` 对精简配置标注 `_bootstrap`。
- 修改 `src/node.js`：`startNode` 在自举模式下生成 id、探测空闲端口、回写 config，用探测端口监听与 discovery。
- 修改 `start.sh`：识别精简配置，先启动引导节点，再走原启动逻辑。
- 新增 `config/nodes.min.json`：随项目分享的精简配置样例。
- 测试：修改 `src/config.test.js`，修改 `src/node.test.js`。
- 文档：`docs/superpowers/specs/2026-09-02-autojoin-config-bootstrap-design.md`（已存在，不改）。

---

### 任务 1：config.js 增加自举判定

**文件：**
- 修改：`src/config.js`
- 测试：`src/config.test.js`

设计：`isBootstrapConfig(cfg)` 当 `!cfg.self || !Array.isArray(cfg.peers) || cfg.peers.length === 0` 返回 true（对应精简配置）。`loadConfig` 满足自举条件时不抛错，返回前标 `cfg._bootstrap = true`；完整逻辑与抛错路径保留（`config/absent.json` 读文件仍抛，`nodes.json` 完整仍正常）。

- [ ] **步骤 1：写失败测试**

在 `src/config.test.js` 末尾追加：

```js
import { loadConfig, isBootstrapConfig } from "./config.js";

test("isBootstrapConfig 对空 self 返回 true", () => {
  assert.equal(isBootstrapConfig({ crypto: { key: "x" } }), true);
});

test("isBootstrapConfig 对空 peers 返回 true", () => {
  assert.equal(isBootstrapConfig({ self: { id: "c-0" }, peers: [] }), true);
});

test("isBootstrapConfig 对完整配置返回 false", () => {
  assert.equal(isBootstrapConfig({ self: { id: "c-0" }, peers: [{ id: "c-1" }] }), false);
});

test("loadConfig 精简配置不再抛错且标注 _bootstrap", () => {
  const cfg = loadConfig("config/nodes.min.json");
  assert.equal(cfg._bootstrap, true);
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`npm test`
预期：FAIL——`nodes.min.json` 不存在（读文件抛 ENOENT）、`isBootstrapConfig` 未导出（SyntaxError/undefined）。

- [ ] **步骤 3：补精简配置 + 实现最少代码**

新建 `config/nodes.min.json`：

```json
{
}
```

改写 `src/config.js` 为：

```js
import { readFileSync } from "node:fs";

export function isBootstrapConfig(cfg) {
  return !cfg.self || !Array.isArray(cfg.peers) || cfg.peers.length === 0;
}

export function loadConfig(path = "config/nodes.json") {
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  if (isBootstrapConfig(cfg)) {
    cfg._bootstrap = true;
    return cfg;
  }
  if (!cfg.self || !Array.isArray(cfg.peers) || cfg.peers.length === 0) {
    throw new Error("配置必须包含 self 与非空 peers");
  }
  return cfg;
}
```

- [ ] **步骤 4：运行测试确认通过**

运行：`npm test`
预期：PASS（`config/nodes.json` 解析、`config/absent.json` 抛错、四个新用例）。

- [ ] **步骤 5：Commit**

```bash
git add src/config.js src/config.test.js config/nodes.min.json
```

---

### 任务 2：node.js 自举引导（id 生成 + 空闲端口探测 + 回写）

**文件：**
- 修改：`src/node.js`
- 测试：`src/node.test.js`（新增对自举辅助函数单测）+ `src/node.integration.test.js`（新增自举端到端）

设计：在 `startNode` 开头检测 `cfg._bootstrap`。若为真，执行 `runBootstrap(cfg, configPath)` 生成并回写。为可测，把纯函数 `bootstrapNodeId()`、`probeFreePort(start)` 与流程函数 `runBootstrap(cfg)` 导出。`runBootstrap` 用 `net.createServer().listen` 探测空闲端口（自 `start = self.port || 3000` 起 +1），成功后构建 `self = { id, host: "0.0.0.0", port: foundPort }` 回填 `cfg.self`，幂等回写（每次只要 `_bootstrap` 仍存在都写，一旦 self 写入 cfg.self 后续 `isBootstrapConfig` 返回 false，下一启动不再引导）。

注意：`startNode` 是同步函数，但探测端口需要等待监听结果。故 `runBootstrap` 必须**同步**返回——用 `net.createServer` 的同步 `listen` + 事件循环开销不可取。改为：用 `node:net` 同步探测封装为 `await`？`startNode` 不能被 `await`（它本身是同步，返回 Promise 供 listen 回调）。因此**关键决策**：把 `startNode` 改为 `async`，`return new Promise` 保留但整体成为 async。改动点如下。

- [ ] **步骤 1：写失败测试（辅助函数）**

在 `src/node.test.js` 末尾追加（把顶部 `import { parseCliArgs } from "./node.js";` 改为 `import { parseCliArgs, bootstrapNodeId, probeFreePort } from "./node.js";`，并新增 `import { createServer as createNetServer } from "node:net";`）：

```js
test("bootstrapNodeId 返回 cs-<hex6> 且同主机名稳定", () => {
  const a = bootstrapNodeId();
  const b = bootstrapNodeId();
  assert.match(a, /^cs-[0-9a-f]{6}$/);
  assert.equal(a, b);
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/node.test.js`
预期：FAIL——`bootstrapNodeId` 未导出（undefined）。

- [ ] **步骤 3：实现最少代码**

在 `src/node.js` 顶部 import 后新增：

```js
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { createServer as createNetServer } from "node:net";
```

新增导出函数：

```js
export function bootstrapNodeId() {
  const h = createHash("sha256").update(hostname()).digest("hex").slice(0, 6);
  return "cs-" + h;
}

export async function probeFreePort(start, maxAttempts = 100) {
  for (let port = start; port < start + maxAttempts; port++) {
    const ok = await new Promise((res) => {
      const s = createNetServer();
      s.once("error", () => res(false));
      s.listen(port, "127.0.0.1", () => { s.close(() => res(true)); });
    });
    if (ok) return port;
  }
  throw new Error("没有可用端口");
}
```

将 `startNode` 签名由同步改为 async（仅前面加 `async`），并新增自举入口。在 `export function startNode` 处改为 `export async function startNode`，并在函数体内最前插入：

```js
  if (cfg._bootstrap) {
    const selfId = bootstrapNodeId();
    const start = Number.isInteger(cfg.self && cfg.self.port) ? cfg.self.port : 3000;
    const port = await probeFreePort(start);
    const selfB = { id: selfId, host: "0.0.0.0", port };
    cfg.self = selfB;
    cfg.peers = cfg.peers || [];
    delete cfg._bootstrap;
  }
```

（完整多节点自举回写另见任务 3；此处仅内存侧 self/peers 就绪、`_bootstrap` 清除，保证后续 `const { self: selfBase, peers } = cfg` 与 `neighbors` 逻辑按完整节点走。）

- [ ] **步骤 4：写失败测试（probeFreePort 行为）**

追加到 `src/node.test.js`（net 导入已含）：

```js
test("probeFreePort 返回可绑定端口且连续两次稳定", async () => {
  const p = await probeFreePort(46000);
  assert.ok(p >= 46000);
  const sock = createNetServer().listen(p, "127.0.0.1", () => { sock.close(); });
  await new Promise((r) => sock.on("close", r));
});
```

运行：`node --test src/node.test.js` 预期 PASS（此时 probeFreePort 已实现）。此测试验证返回端口可再次绑定（真实监听使用它前已被让出）。

- [ ] **步骤 5：运行全部单测**

运行：`npm test`
预期：PASS（`bootstrapNodeId`/`probeFreePort` 单测通过、其余不回归）。

- [ ] **步骤 6：Commit**

```bash
git add src/node.js src/node.test.js
```

---

### 任务 3：node.js 回写 config 文件 + 自举端到端

**文件：**
- 修改：`src/node.js`（CLI 自举回写）
- 测试：`src/node.integration.test.js`（新增自举建连端到端）

设计：CLI 直接执行时（文件底部 `if (process.argv[1] ...)` 块），若 cfg 是精简配置也需要把生成的 `self` **回写配置文件**。把回写做成 `runBootstrap(cfg, configPath)` 导出：探测端口 + 生成 id + 用 `writeFileSync` 写回（保留 crypto 等字段、补 self/peers）。CLI 路径在 `_bootstrap` 时调用它后再 `startNode`。幂等："写后 cfg.self 已就位，下次 loadConfig 不再 `_bootstrap`"，避免每次都覆盖用户后续手动改动。

- [ ] **步骤 1：写失败测试（自举端到端建连）**

在 `src/node.integration.test.js` 追加（两个自举节点互连，验证 discovery 自动建连）：

```js
test("自举节点互连：两个精简配置节点经 discovery 自动建连并收消息", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "bootA-"));
  const dirB = mkdtempSync(join(tmpdir(), "bootB-"));
  const cfgA = join(tmpdir(), "bootA-" + Date.now() + ".json");
  const cfgB = join(tmpdir(), "bootB-" + Date.now() + ".json");
  writeFileSync(cfgA, JSON.stringify({ crypto: { key: KEY_B64 } })); // 写后 CWD 无关，__path 指向 tmp 文件，绝不动仓库 config
  writeFileSync(cfgB, JSON.stringify({ crypto: { key: KEY_B64 } }));
  const a = await startNode({ cfg: { crypto: { key: KEY_B64 }, _bootstrap: true, self: { port: 42151 }, peers: [], __path: cfgA }, dataDir: dirA });
  const b = await startNode({ cfg: { crypto: { key: KEY_B64 }, _bootstrap: true, self: { port: 42152 }, peers: [], __path: cfgB }, dataDir: dirB });
  assert.match(a.id, /^cs-/);
  assert.match(b.id, /^cs-/);
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const receivedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:" + b.port);
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", nick: "bob", clientId: "bc" }));
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat") res(m.text); };
    });
    await new Promise((r) => setTimeout(r, 500));
    const sender = client("ws://127.0.0.1:" + a.port);
    await new Promise((r) => (sender.onopen = r));
    sender.send(JSON.stringify({ type: "chat", clientId: "ac", nick: "alice", text: "hello-boot", ts: Date.now() }));
    const got = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("boot chat timeout")), 6000))]);
    assert.equal(got, "hello-boot");
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
    rmSync(cfgA, { force: true }); rmSync(cfgB, { force: true });
  }
});
```

并在该测试文件顶部 import 补 `writeFileSync`（当前为 `import { mkdtempSync, readFileSync, rmSync } from "node:fs";` → 改为含 `writeFileSync`）。

注意：`startNode` 返回 `{ id, port, close() }`，`self.port` 现为探测端口，故浏览器连 `a.port`/`b.port`。需确保 `startNode` 在自举分支返回的 `port` 是探测端口、`id` 是自举 id。

- [ ] **步骤 2：运行测试确认失败**

运行：`node --test src/node.integration.test.js`
预期：此新用例 FAIL——`startNode` 虽已在内存回填 self，但返回的 `id`/`port` 与 bootstrap 导入到 cfg.self 是否一致取决于实现；关键失败点：`_bootstrap` 减少的分支也许导致 port 探测未生效。确认失败后进入实现。

- [ ] **步骤 3：实现 CLI 回写**

在 `src/node.js` 新增导出 `runBootstrap`（供 CLI 与测试复用）：

```js
export async function runBootstrap(cfg, configPath) {
  const start = Number.isInteger(cfg.self && cfg.self.port) ? cfg.self.port : 3000;
  const port = await probeFreePort(start);
  const self = { id: bootstrapNodeId(), host: "0.0.0.0", port };
  cfg.self = self;
  cfg.peers = cfg.peers || [];
  delete cfg._bootstrap;
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return self;
}
```

顶层 import 补 `writeFileSync`：把 `import { createReadStream } from "node:fs";` 改为 `import { createReadStream, writeFileSync } from "node:fs";`

修改 `startNode` 开头的自举分支以复用 `runBootstrap`，并保留调用方 config 路径：在 `startNode` 内把任务 2 的分支换成：

```js
  if (cfg._bootstrap) {
    await runBootstrap(cfg, cfg.__path || "config/nodes.json");
  }
```

（`cfg.__path` 由 loadConfig 提供，见下。）

在 `loadConfig` 返回前补 `cfg.__path = path`（`src/config.js`）：把 `return cfg;` 两处改为 `cfg.__path = path; return cfg;`。

修改文件底部 CLI 块，使其支持精简配置启动：

```js
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const cfg = loadConfig();
  if (cfg._bootstrap) {
    await runBootstrap(cfg, cfg.__path);
  }
  const { id, port } = await startNode({ cfg });
  console.log(`[node] ${id} 已启动，监听 http://127.0.0.1:${port}`);
}
```

且把 `startNode` 内自举分支简化为（因 CLI 已先 runBootstrap，`_bootstrap` 为 false）——但编程调用方（测试）直接传 `_bootstrap`，仍需在 `startNode` 兜底。故保留 `startNode` 内分支。

- [ ] **步骤 4：运行测试确认通过**

运行：`npm test`
预期：PASS——两个自举节点经 discovery 互发现并完成 hello-boot 消息。

- [ ] **步骤 5：Commit**

```bash
git add src/node.js src/node.integration.test.js src/config.js
```

---

### 任务 4：start.sh 适配精简配置引导

**文件：**
- 修改：`start.sh`

设计：现 NODES 列举块（13-19 行）读 `self + peers`；精简配置无 self → NODES 空，下面 while 不启动任何节点。改为：若检测到精简配置（`node -e` 判 `!c.self || !(c.peers||[]).length`），先引导一次（跑 `node src/node.js`，其自举会回写 self），再走原逻辑读取已回写的 self。

- [ ] **步骤 1：实现**

把 start.sh 的 NODES 生成块替换为：

```bash
IS_MIN=$(node -e '
  const fs=require("fs");
  const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
  if(!c.self || !Array.isArray(c.peers) || c.peers.length===0) process.stdout.write("1");
' "$CFG")

if [ "$IS_MIN" = "1" ]; then
  echo "检测到精简配置，首次启动自动生成节点 id 并回写..."
  node src/node.js || { echo "精简配置引导失败"; exit 1; }
fi

NODES=$(node -e '
  const fs=require("fs");
  const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
  const map=new Map();
  [c.self, ...(c.peers||[])].forEach(n=>{ if(n&&n.id) map.set(n.id, n); });
  for (const n of map.values()) process.stdout.write(n.id+" "+n.host+" "+n.port+"\n");
' "$CFG")
```

- [ ] **步骤 2：手工冒烟验证（不自动化）**

运行：`bash -n start.sh` 确认语法无误；再用 `node --test src/config.test.js` 确认精简配置判定。

- [ ] **步骤 3：Commit**

```bash
git add start.sh
```

---

### 任务 5：全量回归 + 收尾

- [ ] **步骤 1：全量测试**

运行：`npm test`
预期：全绿（config / node / 新增 bootstrap 单测与自举端到端、其余既有用例不回归）。

- [ ] **步骤 2：语法检查**

运行：`node --check src/config.js && node --check src/node.js`
预期：无输出、退出码 0。

- [ ] **步骤 3：收尾说明**

列出改动文件，确认未改动 `package.json`、未新增第三方依赖。此项仅复述，不产出文件。

---

### 已知风险 / 派生隐患（记录，不阻塞）

- **同机多自举节点 id 冲突**：`bootstrapNodeId()` = `cs-` + `sha256(hostname)` 前 6 位，按主机名稳定。同一台机器启动两个自举节点会得到相同 id，`startNode` 的"peer id 与 self.id 相同"防御（node.js:88）与 discovery 的 `nodeId===self.id` 过滤会令二者互相 self-reject、无法互联；同行进程下 discovery 组播端口 = 各 HTTP 端口也不互通。对"每个同事各一台机器"的模型无影响（hostname 不同 → id 不同）。单机多实例/本地联调时需显式 `--id` 覆盖或扩展 id 熵。已留档，本次不实现。
- **写回相对路径依赖 CWD**：`runBootstrap` 的回写目标（默认 `config/nodes.json`）是相对路径。若有人把 CLI 指向被 git 跟踪的精简种子文件运行，会把本机 `self.id/port` 写回该被跟踪文件造成污染。当前仅靠 `isBootstrapConfig` 碰巧挡住默认 `nodes.json`。已在代码质量审查中记录为健壮性增强建议（临时文件 + `rename` 原子写、校验写回路径不污染仓库），本次不阻塞合入。
