# 文件消息显示改进 · 设计规格

## 背景与问题

在局域网 P2P 分布式聊天室（`lan-p2p-chat`）中，发送文件/图片时接收方或本人看到异常：

1. **发送者显示 `undefined`**：文件/图片消息旁没有发送者昵称，图片消息显示 `undefined:`，文件消息完全没有昵称栏。
2. **无统一文件图标**：非图片文件仅显示 `⬇ 下载：文件名` 文本，无统一的文件图标。
3. **本人消息未右侧对齐**：本人发送的图片/文件消息没有 `.own` 右侧对齐（普通文本消息已有右侧对齐）。
4. **图片放大查看正常**（已有能力，保留），但希望本人图片也右侧显示并带昵称。

## 根因

`src/node.js:108` 的 `dispatcher.readyCb` 在文件分片重组完成后送给浏览器一条 `{type:"file"}` 帧，仅包含 `fileId/name/mime/size/data`，**丢失了 `clientId` 与 `srcNick`**。前端 `public/client.js` 的 file 分支使用 `displayNick(m.clientId, m.nick)` 时两个入参都是 `undefined`，故显示 `undefined:`；且因帧无 `clientId`，前端无法判断消息是否本人发送，无法加 `.own` 右侧类。

`readyCb` 的入参 `meta` 是完整的 file-meta 广播帧（`dispatcher.meta(m)` 在 node.js:157 存入的就是整帧，含 `clientId` 与 `srcNick`），可直接从 `meta` 取这些字段补进 `{type:"file"}` 帧，无需后端逻辑改动。

## 目标与非目标

### 目标
- 文件/图片消息正确显示发送者昵称（不出现 `undefined`）。
- 非图片文件显示统一文件图标（📄）+ 文件名，整行可点击下载（保持现有 `a.download` 行为）。
- 本人发送的图片与文件消息在其气泡右侧对齐（`.own`），与普通文本消息一致。
- 图片保持现有点击放大查看能力。

### 非目标

- 不改变文件传输、分片重组、补发、进度条、加密链路等已有机制。
- 不改变下载交互形态（仍为整行点击即下载，不新增独立「下载」按钮）。
- 不做 N/M 分母、实名等与本需求无关的增强。
- 不改变发送者的自回显行为（本人也会在自己的浏览器看到自己发送的文件/图片，并正确右侧显示）。

## 数据流

```
发送方浏览器
  → file-meta {type:"broadcast",kind:"file-meta", ..., clientId, srcNick}
  → 各节点 relay.onFileMeta → dispatcher.meta(m)（m 为完整帧，存 clientId/srcNick）
  → 分片重组完成后 dispatcher.part → readyCb(m, buffer)
  → node.js:108 推送 {type:"file", fileId, name, mime, size, data, clientId, nick}
  → 前端 file 分支：displayNick(m.clientId, m.nick) 显昵称；clientId === myClientId 加 .own
```

## 详细设计

### 1. 后端帧补全 — `src/node.js:108` 的 `readyCb`

在 `sendBrowser(ws, {...})` 中补充两个字段：

```js
sendBrowser(ws, {
  type: "file",
  fileId: meta.fileId,
  name: meta.name,
  mime: meta.mime,
  size: meta.size,
  data: Array.from(buffer),
  clientId: meta.clientId,   // 新增：发送方 clientId
  nick: meta.srcNick,        // 新增：发送方昵称（frame-meta 用 srcNick 存昵称）
});
```

`meta` 是完整 file-meta 帧，`meta.clientId` 与 `meta.srcNick` 均已存在（见 node.js:157）。无其他后端逻辑改动。

### 2. 前端渲染重构 — `public/client.js` 的 `file` 分支（当前 L118-153）

统一提取行构建逻辑，图片与文件两条子分支各补齐昵称栏与 `.own`：

**通用（两分支共享）：**
- `row.classList.add("own")`，当 `m.clientId && m.clientId === myClientId`（本人消息 → 右侧）。
- `row.dataset.clientid = m.clientId`（当有值）。
- 昵称栏：`const who = span.nick; who.textContent = displayNick(m.clientId, m.nick) + ":";` 追加到行首。

**图片分支（`isImage`，当前 L120-139）：**
- 保留现有 `row.className = "msg img"` + `who` 昵称 + `<img>` + 点击放大逻辑不变。
- 追加 `row.classList.add("own")` 本人判断、`row.dataset.clientid`。
- 昵称栏使用 `displayNick(m.clientId, m.nick)`。

**文件分支（非图片，当前 L140-152）：**
- 保留 `<a class="file" href=download="name">` 整行点击下载。
- 内容由 `"⬇ 下载：" + m.name` 改为 `"📄 " + m.name`（统一图标 + 文件名）。
- 追加 `row.classList.add("own")`、`row.dataset.clientid`。
- 行首追加昵称栏 `who`（同一 `displayNick`）。

### 3. 样式 — `public/style.css`

为图片与文件消息恢复 flex 布局并为 `.own` 右侧对齐：

```
.msg.img, .msg.file { display: flex; flex-wrap: wrap; align-items: center; }
.msg.img img { max-width: 100%; }
.msg.img.own, .msg.file.own { align-self: flex-end; background: #bbdefb; }
.msg.img .nick, .msg.file .nick { flex: 0 0 auto; }
```

说明：
- 现 `.msg.img`/`.msg.file` 为 `display:block`（L30-31），改为 `flex` 以便 `.nick` 栏与内容同行且支持 `.own` 背景。
- `.msg.img` 的 `img` 保持 `max-width: 260px; max-height: 260px;`（原 L32），加 `max-width:100%` 防溢出（可保留原值，不强制改）。
- `.own` 背景采用与文本消息一致的 `#bbdefb`，与只读气泡不同。

## 边界情况

- **本人自回显**：发送方自己的文件/图片消息经中继回到自己浏览器，`clientId === myClientId` → `.own` 右侧显示。符合需求（本人右侧显示）。
- **昵称解析**：`displayNick(clientId, m.nick)` 优先用 nickMap 中的实时昵称，帧内 `m.nick`（= srcNick）为兜底。
- **myClientId 缺省**：`m.clientId` 为空时不加 `.own`，不破坏现状。
- **图片/文件名**：图片分支已在 isImage 判断（L19）内执行，非图片走文件分支；文件名原样展示（含扩展名）。

## 测试计划

- 纯前端渲染改动（后端仅补 2 个字段）、无新逻辑，既有 `npm test` 应保持 **54 pass** 全绿。
- `node --check public/client.js` 语法校验通过。
- 手动验收（双节点）：
  - A 发一张图片 → 本人右侧显示、昵称正确（非 undefined）、可点击放大。
  - A 发一个文本文件 → 本人右侧显示 `📄 文件名`、可下载。
  - B 看到 A 发的图片/文件 → 昵称正确（非 undefined）、非本人不右侧、文件可下载。