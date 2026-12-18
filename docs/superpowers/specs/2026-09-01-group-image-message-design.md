# 截图/图片消息 设计规格

## 目标

在局域网 P2P 群聊中支持发送「图片消息」：用户可通过选图按钮或剪贴板粘贴，把截图/图片以消息形式发出，其他成员在聊天流中**内联展示图片**（而非现有文件传输的下载链接）。

## 核心原则

- **复用现有文件传输管道**（`file-meta` + `file-part`，64KB 分片），**后端零改动**。
- 接收端按 MIME 区分：`mime` 以 `image/` 开头 → 内联 `<img>`；否则维持现有下载链接。
- 图片**不持久化**（跟随现有文件传输，纯内存，不写入 history）。
- 类型白名单：`image/png`、`image/jpeg`、`image/gif`、`image/webp`。
- 内联渲染限 ≤5MB，超限退回下载链接，避免大图内联卡顿。

## 当前实现背景

项目根 `/Users/ex-hujinxing808/Documents/study/lan-p2p-chat`（非 git）。

- `public/client.js` 现有 `fileBtn` + `fileInput.onchange`（`MAX_FILE=50MB`、`CHUNK=65536`）把图片/文件切成 64KB 分片，发 `file-meta`（含 `mime: file.type`）与 `file-part`（base64 payload）。
- 后端 `node.js` 经 relay 洪泛转发，`readyCb` 向每个浏览器发 `{ type:"file", fileId, name, mime, size, data:Array ] }`。**后端不区分图片/文件。**
- 前端 `client.js` 在 `m.type==="file"` 分支渲染一个 `<a download>` 下载链接（client.js:110-122）。
- `arrayBufToBase64` 已存在（client.js:191-199）。

## 需求

1. **选图发送**：footer 新增「🖼 发送图片」按钮，点击弹文件选择器（`accept="image/*"`），选中图片后走现有分片管道发送。
2. **剪贴板粘贴发送**：在窗口级监听 `paste` 事件，若剪贴板含图片（`clipboardData.files` 中 MIME 为图片），自动走分片管道发送（无需用户再点发送）。
3. **内联展示**：接收端 `m.type==="file"` 且 `m.mime.startsWith("image/")` 且 `m.size<=5MB` 时，渲染内联 `<img>`；否则维持下载链接。
4. **点击放大/下载**：内联图片点击后显示大图并可下载。
5. **类型与大小守卫**：
   - 发送端仅允许 `image/png|jpeg|gif|webp`，其他图片类型 alert 拒绝。
   - 发送端沿用 `MAX_FILE=50MB` 上限。
   - 内联渲染阈值 `INLINE_MAX = 5MB`。

## 设计详解

### 数据流（复用现有管道，无后端改动)

```
发送端
  🖼按钮/粘贴 → image Blob
    → type 白名单 + size≤MAX_FILE 校验
    → 拆 64KB 分片
    → file-meta{ mime:<image/*>, name, size, chunks, ... }
    → file-part ×N
        ↓ relay 洪泛
接收端 (node.js 原样转发，readyCb 发 type:"file" 含 mime)
  client.js m.type==="file"
    → mime.startsWith("image/") && size<=5MB
        → 内联 <img> 气泡 + 点击放大/下载
    → else → 维持现有 <a download> 下载链接
```

### 复用要点

- 不新增任何消息 kind / 校验器 / relay 分支 / dispatcher / node 分支。
- `file-meta` 的 `mime` 字段已携带图片类型，作为唯一区分信号。

### 前端改动（`public/index.html`、`public/client.js`、`public/style.css`）

#### `public/index.html`
- footer 在 `#fileBtn` 后新增：
  - `+<button id="imgBtn" title="发送图片">🖼</button>`
  - `+<input type="file" id="imgInput" accept="image/*" hidden>`

#### `public/client.js`
- 新增常量 `INLINE_MAX = 5 * 1024 * 1024`。
- 抽出可复用发送函数（把现有 `fileInput.onchange` 的分片逻辑重构出来）：
  ```js
  function sendImageBlob(blob, fileName, mime) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(mime)) { alert("仅支持 PNG/JPEG/GIF/WebP 图片"); return; }
    if (blob.size > MAX_FILE) { alert("图片超过 50MB，无法发送"); return; }
    if (blob.size === 0) { alert("图片为空，无法发送"); return; }
    blob.arrayBuffer().then((ab) => {
      const bytes = new Uint8Array(ab);
      const fileId = "img" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      const chunks = Math.ceil(bytes.length / CHUNK);
      ws.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "m" + Date.now() + Math.random(), clientId: myClientId, fileId, name: fileName, mime, size: blob.size, chunks, srcNick: nick, ts: Date.now(), ttl: 6, path: [] }));
      showProgress({ title: fileName, frac: 0 });
      for (let i = 0; i < chunks; i++) {
        const slice = bytes.subarray(i * CHUNK, Math.min((i + 1) * CHUNK, bytes.length));
        ws.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:" + fileId + ":" + i, src: "self", fileId, idx: i, payload: arrayBufToBase64(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength)), ts: Date.now(), ttl: 6, path: [] }));
        showProgress({ title: fileName, frac: (i + 1) / chunks });
      }
      setTimeout(() => $("#fileProgress").classList.add("hidden"), 3000);
    });
  }
  ```
- `#imgBtn.onclick = () => $("#imgInput").click();`
- `#imgInput.onchange`：取 `file`，`e.target.value=""`，调 `sendImageBlob(file, file.name, file.type)`。`file.type` 可能为空串——对剪贴板图片，mime 取 `image/png`（截图默认）或从 blob 推断；对文件选择器，浏览器通常填好 `file.type`。
- 剪贴板粘贴：窗口级
  ```js
  window.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) {
      if (it.kind === "file" && it.type.startsWith("image/")) {
        const blob = it.getAsFile();
        if (blob) { sendImageBlob(blob, "screenshot-" + Date.now() + extFor(it.type), it.type); break; }
      }
    }
  });
  ```
  其中 `extFor(mime)` 把 mime 映射到扩展名（png→png、jpeg→jpg、webp→webp、gif→gif）。具体实现：
  ```js
  function extFor(mime) {
    return ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" })[mime] || "png";
  }
  ```
- 接收 `m.type==="file"` 分支重构：
  ```js
  else if (m.type === "file") {
    const isImage = m.mime && m.mime.startsWith("image/") && m.size <= INLINE_MAX;
    if (isImage) {
      const blob = new Blob([new Uint8Array(m.data)], { type: m.mime });
      const url = URL.createObjectURL(blob);
      const row = document.createElement("div");
      row.className = "msg img";
      row.dataset.clientid = m.clientId;
      const who = document.createElement("span");
      who.className = "nick";
      who.textContent = displayNick(m.clientId, m.nick) + ":";
      const img = document.createElement("img");
      img.src = url; img.alt = m.name;
      img.onclick = () => {
        const win = window.open("", "_blank");
        if (!win) return;
        win.document.write(`<html><title>${m.name}</title><body style="margin:0"><img src="${url}" style="max-width:100%"></body></html>`);
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      };
      row.append(who, img);
      $("#messages").appendChild(row);
      $("#messages").scrollTop = $("#messages").scrollHeight;
    } else {
      // 现有下载链接逻辑不变（client.js 111-122）
    }
  }
  ```
  - **图片来源局限**：mime/gif 动画内联 `<img>` 天然支持动图。

#### `public/style.css`
- 追加样式：
  ```css
  #imgBtn {}
  .msg.img { display: block; }
  .msg.img img { max-width: 260px; max-height: 260px; border-radius: 8px; cursor: zoom-in; display:block; }
  .msg.img .nick { /* 与 .msg .nick 一致（复用） */ }
  ```

> 说明：图片发送者昵称展示沿用 `render()` 的 `<span class="nick">` 结构，与文字消息一致。

### 错误处理

- 非白名单类型 / 超 50MB / 空图：发送端 alert 拒绝。
- 剪贴板无图片：忽略 paste（不打断正常文本粘贴）。
- 大图（>5MB）仍走下载链接（不内联），但可正常传输。

## 测试策略

- **无新增后端校验器/relay/dispatcher/node 逻辑** → 后端现有测试不受影响，`npm test` 应维持全绿（51 pass）。
- **前端逻辑为纯浏览器行为**，不引入 node 单测；核心分片/重组已由 `filetransfer.test.js`、`file.dispatcher.test.js` 覆盖。
- 提交前验证：
  - `node --check public/client.js`（语法）
  - `npm test`（应仍 51/51 全绿，无回归）
  - 手动双浏览器/双节点：A 选图与粘贴 → B 内联展示图片；发非图片文件 → B 仍显示下载链接。

## 范围外（YAGNI）

- 不做图片压缩/缩放上传。
- 不做图片持久化（history 不存图，刷新后图片消息不保留图片本体）。
- 不做服务端 MIME 白名单校验（沿用现有文件管道可信模型）。
- 不做图片消息的收藏（收藏仅针对 `chat` 文本）。