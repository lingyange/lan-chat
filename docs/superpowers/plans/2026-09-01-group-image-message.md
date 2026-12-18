# 截图/图片消息 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在局域网 P2P 群聊中支持发送图片消息（选图/剪贴板粘贴），接收端内联展示 `<img>` 而非下载链接。

**架构：** 复用现有 `file-meta`+`file-part` 64KB 分片传输管道，后端零改动。只能前端改三处：`public/index.html` 加图片按钮+输入、`public/client.js` 抽出可复用 `sendImageBlob` + 加粘贴监听 + 重构 `m.type==="file"` 接收分支按 MIME 区分内联/下载、`public/style.css` 加图片气泡样式。

**技术栈：** 纯前端浏览器 JS（WebSocket + Blob/File + URL.createObjectURL），无 node 依赖新增。

---

## 文件结构

- 修改：`public/index.html` — footer 加 `#imgBtn` 按钮与 `#imgInput` 文件选择器。
- 修改：`public/client.js` — 新增 `INLINE_MAX`/`sendImageBlob`/`extFor`，加 `paste` 监听，重构 `m.type==="file"` 接收分支。
- 修改：`public/style.css` — 追加图片气泡样式 `.msg.img`。

零后端改动、零新增单元测试（前端纯浏览器行为；分片/重组已由 `filetransfer.test.js`/`file.dispatcher.test.js` 覆盖）。

---

### 任务 1：前端图片发送 + 接收内联展示

**文件：**
- 修改：`public/index.html`（footer 内 `#fileBtn` 之后）
- 修改：`public/client.js`（新增常量/函数、`paste` 监听、重构 `m.type==="file"` 分支）
- 修改：`public/style.css`（末尾追加）

- [ ] **步骤 1：改 `public/index.html`，在 `#fileBtn` 后加图片按钮与隐藏文件选择器**

在 `public/index.html` 第 25-26 行（`#fileBtn` 按钮与 `#fileInput` 之间）插入两行，最终 footer 变为：

```html
<footer>
  <button id="emojiBtn" title="选择表情">😊</button>
  <button id="fileBtn" title="发送文件">📎</button>
  <button id="imgBtn" title="发送图片">🖼</button>
  <input type="file" id="imgInput" accept="image/*" hidden>
  <input type="file" id="fileInput" hidden>
  <div id="emojiPanel" class="hidden"></div>
  <input id="input" placeholder="输入消息，回车发送" autocomplete="off">
  <button id="send">发送</button>
</footer>
```

- [ ] **步骤 2：改 `public/client.js` —— 新增常量与可复用发送函数**

在 `public/client.js` 现有 `const CHUNK = 65536;`（第 161 行）之后追加常量：

```js
const INLINE_MAX = 5 * 1024 * 1024;
```

并把现有 `#fileInput.onchange`（第 164-181 行）的分片逻辑抽出为可复用的 `sendImageBlob` 函数（紧随 `arrayBufToBase64` 之后，即第 199 行后插入；`sendImageBlob` 与 `extFor` 都写在这里）：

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

function extFor(mime) {
  return ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" })[mime] || "png";
}
```

> 注意：这里 `blob.size === 0` 判空用的是 `blob.size`（图片 Blob 同理）。`fileId` 用 `"img"` 前缀以区分文件，与后端 sourceParts key 无冲突。

- [ ] **步骤 3：改 `public/client.js` —— `#imgBtn` 触发文件选择、`#imgInput.onchange` 走 `sendImageBlob`**

在 `#fileInput.onchange`（现有代码，第 164 行）之后新增图片按钮与选择器接线：

```js
$("#imgBtn").onclick = () => $("#imgInput").click();
$("#imgInput").onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  sendImageBlob(file, file.name, file.type || "image/png");
};
```

> `file.type || "image/png"`：若浏览器未填 MIME 且选中文件又不是图片，`sendImageBlob` 的白名单校验会拒绝，安全兜底。

- [ ] **步骤 4：改 `public/client.js` —— 窗口级 `paste` 粘贴图片发送**

在 `$("#imgBtn").onclick` 接线（步骤 3 新增代码）之后追加：

```js
window.addEventListener("paste", (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.kind === "file" && it.type.startsWith("image/")) {
      const blob = it.getAsFile();
      if (blob) { sendImageBlob(blob, "screenshot-" + Date.now() + "." + extFor(it.type), it.type); break; }
    }
  }
});
```

- [ ] **步骤 5：改 `public/client.js` —— 重构 `m.type==="file"` 接收分支，按 MIME 内联图片**

把现有第 110-122 行的 `else if (m.type === "file") { ... }` 整体替换为：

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
          win.document.write(`<html><title>${m.name}</title><body style="margin:0"><img src="${url}" style="max-width:100%"></body></html>`);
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

> 内联分支用 `window.open().document.write` 放大展示大图，5 秒后 revoke 释放对象 URL。非图片（如 zip/doc）走 else 分支维持原下载链接。

- [ ] **步骤 6：改 `public/style.css` —— 追加图片气泡样式**

在 `public/style.css` 文件末尾（第 30 行 `.msg.file { display: block; }` 之后）追加：

```css
.msg.img { display: block; }
.msg.img img { max-width: 260px; max-height: 260px; border-radius: 8px; cursor: zoom-in; display: block; }
```

- [ ] **步骤 7：语法与回归验证**

运行：

```bash
node --check public/client.js
```

预期：无输出、退出码 0（语法 OK）。

```bash
npm test
```

预期：**51 pass / 0 fail**（无回归；本特性无新增后端测试。若存在预已修复的 config 断言则应为 51/51 全绿）。

- [ ] **步骤 8：Commit**

```bash
git add public/index.html public/client.js public/style.css
```

> 本会话约定为**非 git 仓库，跳过 Commit 步骤**。改为在完成路径执行步骤 7 的验证即可。

---

## 自检

**规格覆盖度：**
- index.html 加 `🖼` 按钮 + `accept="image/*"` 选择器 → 步骤 1 ✅
- `INLINE_MAX` 常量 + 抽出 `sendImageBlob`（白名单/50MB/空图守卫）→ 步骤 2 ✅
- 选图接线/`#imgInput.onchange` → 步骤 3 ✅
- 剪贴板 `paste` 监听 + `extFor` → 步骤 4 ✅
- 接收 `m.type==="file"` 按 MIME 内联 `<img>`/下载链接分支 → 步骤 5 ✅
- `.msg.img` 样式 → 步骤 6 ✅
- 验证（`node --check` + `npm test` 51 全绿）→ 步骤 7 ✅

**占位符扫描：** 无「待定/TODO/后续」。所有代码块具体完整。

**类型一致性：** `sendImageBlob(blob,fileName,mime)`、`extFor(mime)`、`INLINE_MAX` 三者在规格、步骤 2/3/4/5 中命名与调用一致；发送端局部 `fileId` 变量与消息字段 `fileId` 同名一致，无 `fileID`/`fileId` 大小写冲突。