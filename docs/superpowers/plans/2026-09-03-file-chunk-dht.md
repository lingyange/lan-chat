# 文件块级去重/消泛洪 + 续传 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** file-part 不再泛洪，改由 file-request 按需直取；分片索引持久化支持断点续传。

**架构：** 复用车 `file-meta/file-request/file-part/file-store/sendDirectPeer`。改动集中在 node.js 与 file.store.js：
1. 去泛洪：浏览器上传的 `file-part` 只存本机 sourceParts，不再 `relay.incoming`；任何持块节点接 `file-request` 后用 `sendDirectPeer` 直回块（不走 relay）。
2. 续传：`file.store` 增 `saveIndex/readIndex/removeIndex`，节点记录收到哪些分片 idx；遇 `file-meta` 且索引缺块 → 自动发 `file-request(missing)`。
3. 对端回块不经泛洪：仅浏览器连接（`ws._key` 存在）才允许 file 帧进 relay；对端补块直接落 sourceParts+索引。

**技术栈：** Node.js ESM，`node --test`，`ws`。无新依赖、不改 package.json、不加注释。

---

### 任务 1：file.store.js 增加分片索引持久化

**文件：**
- 修改：`src/file.store.js`

- [x] **步骤 1：追加 saveIndex/readIndex/removeIndex/hasParts**

在 `createFileStore` 返回对象里追加三方法（置于 `save` 旁）：

```js
    },
    saveIndex(fileId, idx) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, fileId + ".parts.json"), JSON.stringify(idx));
    },
    readIndex(fileId) {
      try { return JSON.parse(readFileSync(join(dir, fileId + ".parts.json"), "utf8")); }
      catch { return null; }
    },
    removeIndex(fileId) {
      try { unlinkSync(join(dir, fileId + ".parts.json")); } catch {}
    },
    hasIndex(fileId) { return existsSync(join(dir, fileId + ".parts.json")); },
```

（`dir`=dataDir/files 已 mkdir。）

- [x] **步骤 2：验证**

运行：`node --check src/file.store.js`
预期：SYNTAX_OK。

- [x] **步骤 3：Commit**

```bash
git add src/file.store.js
git commit -m "fileStore: 分片索引 saveIndex/readIndex/removeIndex 持久化"
```

---

### 任务 2：node.js 去泛洪 + 直接应答 + 续传索引

**文件：**
- 修改：`src/node.js`

- [x] **步骤 1：file-part 浏览器分支停止泛洪，改持索引**

将 wss 浏览器 `file-part` 分支（现 line 527-533）改为只存本机并更新持久索引、**删除 `relay.incoming(m)`**：

```js
      } else if (m.type === "broadcast" && m.kind === "file-part") {
        if (!(typeof m.fileId === "string" && m.fileId && Number.isInteger(m.idx) && m.idx >= 0 && typeof m.payload === "string" && m.payload.length > 0)) return;
        if (!sourceParts.has(m.fileId)) sourceParts.set(m.fileId, []);
        sourceParts.get(m.fileId)[m.idx] = Buffer.from(m.payload, "base64");
        persistSourceFile(m.fileId);
        const idx = fileStore.readIndex(m.fileId) || { received: [], chunks: Number.isInteger(m.chunks) ? m.chunks : sourceChunks.get(m.fileId) || null };
        if (!idx.received.includes(m.idx)) idx.received.push(m.idx);
        fileStore.saveIndex(m.fileId, idx);
        if (sourceChunks.has(m.fileId) && Number.isInteger(m.chunks) && m.chunks > 0) sourceChunks.set(m.fileId, m.chunks);
        return;
      } else if (m.type === "broadcast" && m.kind === "file-meta") {
        if (!(typeof m.fileId === "string" && m.fileId && Number.isInteger(m.size) && m.size >= 0)) return;
        if (m.size > MAX_FILE_SIZE) { sendBrowser(ws, { type: "file_error", fileId: m.fileId, message: "文件超过 50MB，已拒绝" }); return; }
        sourceParts.set(m.fileId, []);
        sourceChunks.set(m.fileId, m.chunks || 0);
        relay.incoming(m);   // file-meta 仍广播
        // 续传：本地有索引但未收拢，自动拉缺块
        const idx = fileStore.readIndex(m.fileId);
        const chunks = Number.isInteger(m.chunks) ? m.chunks : sourceChunks.get(m.fileId);
        const incomplete = fileStore.hasIndex(m.fileId) && Number.isInteger(chunks) && chunks > 0 && idx.received.length < chunks;
        if (incomplete) {
          const missing = [];
          for (let i = 0; i < chunks; i++) if (!idx.received.includes(i)) missing.push(i);
          if (missing.length) {
            for (let i = 0; i < missing.length; i += SYNC_MAX) {
              const slice = missing.slice(i, i + SYNC_MAX);
              const r = { type: "broadcast", kind: "file-request", id: makeId(self.id), src: self.id, fileId: m.fileId, missing: slice, ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
              if (getNeighbors().length) relay.incoming(r);
            }
          }
        }
        return;
      }
```

> 注：需引入分块上限常量，见步骤 3。`m.chunks` 已被旧 file-meta 校验（`Number.isInteger`）覆盖。

- [x] **步骤 2：`onFileMeta`/`onFilePart` 回调同步本地索引（对端/浏览器补块）**

把 `createRelay` 里的 `onFileMeta/onFilePart/onFileRequest`（现 ~312-314）改为：

```js
    onFileMeta: (m) => { if (m.size > MAX_FILE_SIZE) return; dispatcher.meta(m); },
    onFilePart: (m) => {
      dispatcher.part(m.src, m.fileId, m.idx, m.payload);
      if (!sourceParts.has(m.fileId)) sourceParts.set(m.fileId, []);
      const pb = Buffer.from(m.payload, "base64");
      if (pb.length) { sourceParts.get(m.fileId)[m.idx] = pb; persistSourceFile(m.fileId); }
      const idx = fileStore.readIndex(m.fileId) || { received: [], chunks: null };
      if (!idx.received.includes(m.idx)) idx.received.push(m.idx);
      fileStore.saveIndex(m.fileId, idx);
    },
    onFileRequest: (m) => resendMissing(m),
```

并在 `readyCb`（dispatcher 完成文件，~246）里 `fileStore.save` 后加 `fileStore.removeIndex(meta.fileId);`。

- [x] **步骤 3：`resendMissing` 改为直接应答（不走 relay 泛洪）**

替换现 resendMissing（~259-267）：

```js
  function resendMissing(m) {
    const parts = sourceParts.get(m.fileId);
    if (!parts || !m.missing) return;
    for (const idx of m.missing) {
      if (!(Number.isInteger(idx) && idx >= 0)) continue;
      const buf = parts[idx];
      if (buf) {
        const frame = { type: "broadcast", kind: "file-part", id: "file:" + m.fileId + ":" + idx, src: self.id, fileId: m.fileId, idx, payload: buf.toString("base64"), ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
        sendDirectPeer({ id: m.src }, frame);
      }
    }
  }
```

- [x] **步骤 4：新增 `SYNC_MAX_CHUNKS` 常量**

在 `SYNC_MAX` 后加：`const SYNC_MAX_CHUNKS = 500;`

- [x] **步骤 5：验证**

运行：`node --check src/node.js && npm test`
预期：SYNTAX_OK；文件传输相关用例红（因泛洪移除），见任务 3 适配。

- [x] **步骤 6：Commit**

```bash
git add src/node.js
git commit -m "feat: 文件分片按需拉取（去泛洪/direct 应答）并持久化续传索引"
```

---

### 任务 3：适配文件传输集成测试为「按需拉」模型

**文件：**
- 修改：`src/node.integration.test.js`（~line 173 文件传输用例）与新增续传用例。

- [x] **步骤 1：改写现有「单节点文件传输」用例为浏览器直传即可完成**

若该用例仅单节点（本地浏览器上传→本机存储），去泛洪不影响。若用例跨节点，则改为：
- 浏览器 A 发 file-meta（全网）+ file-part（只发给本机）。
- 节点 B 因 file-meta 自动发起 file-request(missing=[0,1])，可断言 B 侧浏览器收到 `type:"file"`。

- [x] **步骤 2：新增「续传：源只回缺块」集成用例**

（依实际文件结构补，断点续传：浏览器 A 发部分块 → B 记索引 → 另起 B 同 dataDir 重启后 A 再发 file-meta → B 只 file-request/missing，A 只回未收块 → B 文件完整。）

- [x] **步骤 3：验证**

运行：`npm test`
预期：全绿。

- [x] **步骤 4：Commit**

```bash
git add src/node.integration.test.js
git commit -m "test: 文件按需拉取/续传用例"
```

---

### 任务 4：收尾（全量回归 + 文档）

- [x] **步骤 1：全量回归** `npm test` 全绿、进程正常退出。
- [x] **步骤 2：git status** 仅期望文件有改动，无 package.json。
- [x] **步骤 3：提交设计文档** `docs/superpowers/specs/2026-09-03-file-chunk-dht-design.md`、`docs/superpowers/plans/2026-09-03-file-chunk-dht.md` 若未提交则补 commit。

---

### 实现完成记录（2026-09-03）

本计划已实现并提交，113/113 测试全绿。提交：

- `de8e8f4` fileStore: 分片索引与分块字节持久化（saveIndex/readIndex/removeIndex/savePart/readPart）
- `d6a5ed2` feat: 文件分片按需拉取（去泛洪/direct 应答）并持久化续传索引
- `b6596dc` test: 文件按需拉取/续传用例
- `dd85f54` docs + 续传设计文档

**相较计划的偏差（均为实现验证后的演进）：**

- **分块字节持久化（新增 `savePart/readPart`）**：计划仅持久化分片**索引**。实测复现：断点续传 B 重启后仅据索引补缺块，但已收分块字节在内存中丢失 → dispatcher 永不完成。故 `absorbPart` 额外写回 `file-{id}.part-N`，`restoreParts` 重启时从磁盘恢复已收块并重喂 dispatcher。这是使续传真正生效的关键修复。
- **浏览器 `file-meta` 续传自动拉取落点**：计划在 wss 浏览器 file-meta 分支内联续传逻辑；实现改为复用 relay `onFileMeta` 的 `teleMissing`（`chunks>0 && 未收齐` 时 `pullRequest` 按 `SYNC_MAX_CHUNKS` 切片发 file-request），逻辑更集中、避免与浏览分支重复。
- **`removeIndex` 增强**：读索引后同时清理对应 `.part-N` 文件，避免残留分块。
- **`persistSourceFile` 兜底**：源侧收齐时在 `fileStore.save` 前也调用 `removeIndex`，与 `readyCb` 双保险清索引。
- **任务 3 步骤 1 单节点用例**：去泛洪对单节点本地直传无影响，原用例保持全绿，未改动。