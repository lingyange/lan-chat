# 文件消息显示改进 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 修复文件/图片消息的发送者昵称 undefined、为非图片文件添加统一图标、让本人发送的图片/文件消息右侧对齐（`.own`）。

**架构：** 后端 `src/node.js:108` 的 `readyCb` 在为文件补传 `clientId`/`nick`（取自完整 file-meta 帧的 `meta.clientId`/`meta.srcNick`）；前端 `public/client.js` 的 `file` 分支重构为「昵称栏 + 本人 `.own` 右侧 + 图片内联/文件图标（📄）+ 文件名可下载」；`public/style.css` 为图片/文件消息启用 flex 布局与 `.own` 右侧对齐。

**技术栈：** 纯 JS ESM（Node + 浏览器原生，仅依赖 `ws`），无框架、无构建。

**项目根：** `/Users/ex-hujinxing808/Documents/study/lan-p2p-chat`（**非 git 仓库，全程不执行任何 git 命令，跳过 Commit 步骤**）。测试脚本：`npm test`（=`node --test "src/**/*.test.js"`）。本特性为前端渲染改动，无 DOM 单测，靠 `node --check` + 既有全量测试（基线 **54 pass**）回归 + 手动双节点验收。

---

## 文件结构与职责

| 文件 | 改动 | 职责 |
|---|---|---|
| `src/node.js:108` | 修改 | `readyCb` 推送的 `{type:"file"}` 帧补 `clientId`/`nick` 字段（后端唯一改动） |
| `public/client.js` | 修改 | `file` 分支重构：昵称栏、`.own`、图片内联、文件图标；常量 `FILE_ICON` |
| `public/style.css` | 修改 | `.msg.img`/`.msg.file` flex + `.own` 右侧对齐 |

---

### 任务 0：现状基线确认

> 使实现者认址当前代码与测试基线，避免误改。

**文件：** `src/node.js`、`public/client.js`、`public/style.css`

- [ ] **步骤 1：确认测试基线全绿**

运行：`npm test`
预期：末尾 `# pass 54  # fail 0`（当前基线）。

- [ ] **步骤 2：确认待改代码在位**

运行：`node --check public/client.js`（预期 SYNTAX OK）并 Read 下列位置：
- `src/node.js:107-109`：`readyCb: (meta, buffer) => { for (const ws of browserSockets.values()) sendBrowser(ws, { type: "file", fileId: meta.fileId, name: meta.name, mime: meta.mime, size: meta.size, data: Array.from(buffer) }); }`
- `public/client.js:118-153`：`else if (m.type === "file") { ... }` 分支
- `public/style.css:30-32`：`.msg.file`、`.msg.img` 规则
预期：与计划「现状代码」小节一致（见下方任务各自的"现状代码"标注）。

---

## 任务 1：后端帧补全 `clientId`/`nick`

**文件：**
- 修改：`src/node.js:108`（`readyCb` 内的 `sendBrowser`）

- [ ] **步骤 1：补 2 个字段**

将 `src/node.js:108`：

```js
sendBrowser(ws, { type: "file", fileId: meta.fileId, name: meta.name, mime: meta.mime, size: meta.size, data: Array.from(buffer) });
```

改为：

```js
sendBrowser(ws, { type: "file", fileId: meta.fileId, name: meta.name, mime: meta.mime, size: meta.size, data: Array.from(buffer), clientId: meta.clientId, nick: meta.srcNick });
```

（`meta` 是完整 file-meta 帧，经 `dispatcher.meta(m)`（node.js:157）存入，含 `clientId` 与 `srcNick`。无其他改动。）

- [ ] **步骤 2：回归验证**

运行：`npm test`
预期：`# pass 54  # fail 0`（新增字段不改变任何节点行为/测试）。

- [ ] **步骤 3：Commit**

跳过（非 git 仓库）。

---

## 任务 2：前端 `file` 分支重构 + 文件图标 + `.own` 右侧

**文件：**
- 修改：`public/client.js:118-153`（`else if (m.type === "file")`）
- 修改：`public/style.css:29-32`

**现状代码（`public/client.js:118-153`）：**

```js
else if (m.type === "file") {
  const isImage = m.mime && m.mime.startsWith("image/") && m.size <= INLINE_MAX;
  if (isImage) {
    const blob = new Blob([new Uint8Array(m.data)], { type: m.mime });
    const url = URL.createObjectURL(blob);
    const row = document.createElement("div");
    row.className = "msg img";
    if (m.clientId) row.dataset.clientid = m.clientId;
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = displayNick(m.clientId, m.nick) + ":";
    const img = document.createElement("img");
    img.src = url; img.alt = m.name;
    img.onclick = () => {
      const win = window.open("", "_blank");
      if (!win) return;
      win.document.write(`<html><title>${escAttr(m.name)}</title><body style="margin:0"><img src="${url}" alt="${escAttr(m.name)}" style="max-width:100%"></body></html>`);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    row.append(who, img);
    $("#messages").appendChild(row);
    $("#messages").scrollTop = $("#messages").scrollHeight;
  } else {
    const blob = new Blob([new Uint8Array(m.data)], { type: m.mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = m.name; a.className = "file";
    a.textContent = "⬇ 下载：" + m.name;
    const row = document.createElement("div");
    row.className = "msg file";
    row.appendChild(a);
    $("#messages").appendChild(row);
    $("#messages").scrollTop = $("#messages").scrollHeight;
    a.onclick = () => setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}
```

- [ ] **步骤 1：重构 `file` 分支**

将 `public/client.js:118-153` 整体替换为：

```js
else if (m.type === "file") {
  const isImage = m.mime && m.mime.startsWith("image/") && m.size <= INLINE_MAX;
  const row = document.createElement("div");
  row.className = "msg " + (isImage ? "img" : "file");
  if (m.clientId) row.dataset.clientid = m.clientId;
  if (m.clientId && m.clientId === myClientId) row.classList.add("own");
  const who = document.createElement("span");
  who.className = "nick";
  who.textContent = displayNick(m.clientId, m.nick) + ":";
  row.appendChild(who);
  if (isImage) {
    const blob = new Blob([new Uint8Array(m.data)], { type: m.mime });
    const url = URL.createObjectURL(blob);
    const img = document.createElement("img");
    img.src = url; img.alt = m.name;
    img.onclick = () => {
      const win = window.open("", "_blank");
      if (!win) return;
      win.document.write(`<html><title>${escAttr(m.name)}</title><body style="margin:0"><img src="${url}" alt="${escAttr(m.name)}" style="max-width:100%"></body></html>`);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    row.appendChild(img);
  } else {
    const blob = new Blob([new Uint8Array(m.data)], { type: m.mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = m.name; a.className = "file";
    a.textContent = "📄 " + m.name;
    a.onclick = () => setTimeout(() => URL.revokeObjectURL(url), 5000);
    row.appendChild(a);
  }
  $("#messages").appendChild(row);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}
```

**说明**：
- 图片与文件共用行容器 `row`，昵称栏 `who` 统一 append 到行首。
- `.own` 判断：当 `m.clientId === myClientId` 时加 `own`（本人消息 → 右侧），否则不加。
- 文件分支内容由 `⬇ 下载：name` 改为 `📄 name`（统一图标 + 文件名，`a.download` 保留整行点击下载）。
- 图片分支保留点击放大（`window.open(...document.write)` 与 `revokeObjectURL` 逻辑不变）。
- `displayNick(m.clientId, m.nick)`：`m.nick` 为后端补的 `nick`（= srcNick 值），`displayNick` 优先用 nickMap 实时昵称。
- 图片 `img` 元素新增 `style="max-width:100%;max-height:260px"` 可选，见 CSS。

- [ ] **步骤 2：更新 `public/style.css`**

将 `public/style.css:30-33`（`.msg.file`/`.msg.img`/`.msg.img img` 及后注释）替换为：

```css
a.file { color: #0d47a1; font-weight: 600; text-decoration: none; }
a.file { margin-left: 8px; }
.msg.img, .msg.file { display: flex; flex-wrap: wrap; align-items: center; }
.msg.img img { max-width: 260px; max-height: 260px; border-radius: 8px; cursor: zoom-in; }
.msg.img.own, .msg.file.own { align-self: flex-end; background: #bbdefb; }
.msg.img .nick, .msg.file .nick { flex: 0 0 auto; }
```

> 注意：`a.file { margin-left: 8px; }` 与 `.msg.img .nick`（`flex:0 0 auto`）为新增，其余为改动/保留。若 `.msg.file .nick` 与 `a.file` 的对齐略拥挤，可接受（`align-items:center` 已正确）。此 CSS 不破坏现有 `.msg` 文本气泡渲染（原有 `.msg { display:flex; }` L22 与其 `.own` L24 未改动）。

- [ ] **步骤 3：语法校验**

运行：`node --check public/client.js`
预期：`SYNTAX OK`。

- [ ] **步骤 4：回归验证**

运行：`npm test`
预期：`# pass 54  # fail 0`（前端改动不影响后端测试）。

> **自审检查点**：确认
> - 图片分支仍可点击放大（`img.onclick` + `window.open` 存在）。
> - own 只有本人文件/图片消息才有 `own` 类（`m.clientId === myClientId`）。
> - 非图片文件显示 `📄 name` 且整行 `<a>` 可下载（`download` 属性保留）。

- [ ] **步骤 5：Commit**

跳过（非 git 仓库）。

---

## 任务 3：手动双节点端到端验收

> 验证真实聊天闭环中的文件显示（昵称、右侧、图标/放大）。

**文件：** 无代码改动。

- [ ] **步骤 1：起节点 A**

运行：
```bash
node src/node.js --nickname 甲 --id A --port 41000 --config ...
```
> 若 CLI 无 `--config`，改用默认配置路径（见项目 `src/config.js`）。替代：直接 `node src/node.js --nickname 甲 --id A --port 41000`（配合已有 `data/`、`public/` 相对目录）。

预期：节点 A 打印 `[node] A 已启动，监听 http://127.0.0.1:41000`。

- [ ] **步骤 2：起节点 B**

运行：
```bash
node src/node.js --nickname 乙 --id B --port 41001
```
预期：B 启动；两节点通过 discovery/静态 peers 互联（间接，本步仅启动）。

- [ ] **步骤 3：浏览器侧验收**

分别打开 `http://127.0.0.1:41000` 与 `http://127.0.0.1:41001` 两标签页（均设置昵称）。

在 A 侧：
1. 发送一张图片（图片发送按钮/粘贴截图）→ 预期：右侧显示、昵称「甲:」、图片内联、可点击放大。
2. 发送一个文本/普通文件 → 预期：非图片路径，本人右侧显示「📄 <文件名>」，整行点击下载。

在 B 侧：
3. 看到 A 发的图片 → 预期：昵称「甲」（**非 undefined**）、左侧布局（非本人）。
4. 看到 A 发的文件 → 预期：昵称「甲」、图标「📄」+ 文件名、点击下载成功。

> **验收判据**：所有文件名/昵称均不出现 `undefined`；本人消息右侧；文件消息有统一图标与可下载。

---

## 自检

- **规格覆盖**：规格「目标」四项（昵称、图标、本人右侧、图片放大保留）→ 任务1（昵称来源）/任务2（全部前端）/任务3（验收）全覆盖。
- **无占位符**：所有步骤含实际代码/命令，无 TODO。
- **类型/属性一致**：后端补 `m.clientId`/`m.nick`，前端统一读 `m.clientId`/`m.nick`；`displayNick(clientId, fallback)` 已是既有函数；`m.nick` 值为 `srcNick` 值，语义一致。