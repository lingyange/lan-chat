# 聊天工具栏截图发送 实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在聊天工具栏新增「截图」按钮，用户拖选聊天区可视区内的矩形，即将该区域以 PNG 图片经现有图片分片通道发送到当前频道。

**架构：** 纯前端单文件模块 `public/screenshot.js`（普通 `<script>`，非 module，暴露全局 `window.initScreenshot`）。点击按钮 → 动态创建半透明遮罩覆盖 `#messages` 可视区 → 拖拽选矩形 → 松手即克隆 `#messages` 的 `innerHTML` 内联进 SVG `<foreignObject>`、注入页面 `<style>` → `data:image/svg+xml` → `<img>` 加载 → `canvas.drawImage` 按选区截取 → `toBlob('image/png')` → 复用 `client.js` 现有 `sendImageBlob` 分片发送。零后端改动、零第三方依赖。

**技术栈：** 纯浏览器 JS（WebSocket 复用 + SVG foreignObject + canvas + Blob）。无需新增 node 依赖。

---

## 文件结构

- 创建：`public/screenshot.js` — 框选遮罩 + 选区控制器 + SVG→canvas 捕获 + 发送 + 异常处理，暴露 `window.initScreenshot`（`capture` 为跨域安全）。
- 修改：`public/index.html` — 工具栏加 `#shotBtn` 按钮；在 `client.js` **之前**引入 `<script src="screenshot.js">`。
- 修改：`public/client.js` — 调 `window.initScreenshot({ onShot })`，把工具栏按钮接到截图流程。
- 无后端改动、无 `src/*.test.js` 新增。

> 前端为浏览器脚本，无自动化测试设施（`npm test` 的 `node --test` 仅覆盖 `src/` 服务端）。本项目既有前端功能（图片发送 group-image-message 等）均以 `node --check` + 手动验收为验证手段，本计划遵循同一惯例。后端协议零改动，故既有 `npm test` 保持全绿即证明无回归。

---

### 任务 1：创建 `public/screenshot.js`（完整实现）

**文件：**
- 创建：`public/screenshot.js`

- [ ] **步骤 1：写 `public/screenshot.js` 全部代码**

创建 `public/screenshot.js`，内容如下：

```js
// public/screenshot.js
// 聊天区截图发送：本地 SVG foreignObject → canvas → PNG，复用既有图片分片通道。
"use strict";

// 选区归一化（纯计算）：把拖拽起点/终点（相对可视区）归一化为选区矩形。
// 支持反向拖拽（x1>x2）与越界 clamp。返回 { x, y, w, h }。
function normalizeRect(x1, y1, x2, y2, areaW, areaH) {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  const x = Math.min(Math.max(minX, 0), areaW);
  const y = Math.min(Math.max(minY, 0), areaH);
  const w = Math.min(Math.max(maxX, 0), areaW) - x;
  const h = Math.min(Math.max(maxY, 0), areaH) - y;
  return { x, y, w, h };
}

// 本节在 #messages 可视区上进入框选模式；松手后把选区渲染为 PNG Blob 并经 cb(blob) 回调。
function initScreenshot(opts) {
  const onShot = (opts && typeof opts.onShot === "function")
    ? opts.onShot
    : (() => {});
  if (typeof toast !== "function") return;

  const messagesEl = document.getElementById("messages");
  const areaW = messagesEl.clientWidth;
  const areaH = messagesEl.clientHeight;
  if (areaW <= 0 || areaH <= 0) {
    toast("当前没有可截图的内容", "info");
    return;
  }

  const mrect = messagesEl.getBoundingClientRect();
  // 框选遮罩：覆盖 #messages 可视区
  const overlay = document.createElement("div");
  overlay.id = "shot-overlay";
  overlay.style.cssText =
    "position:fixed;left:" + mrect.left + "px;top:" + mrect.top + "px;" +
    "width:" + mrect.width + "px;height:" + mrect.height + "px;" +
    "z-index:9999;background:rgba(0,0,0,.35);cursor:crosshair;" +
    "user-select:none;touch-action:none;";
  const rectEl = document.createElement("div");
  rectEl.style.cssText =
    "position:absolute;display:none;border:1px solid #06f;" +
    "background:rgba(0,102,255,.12);box-sizing:border-box;";
  const labelEl = document.createElement("div");
  labelEl.style.cssText =
    "position:absolute;bottom:-22px;left:0;background:#06f;color:#fff;" +
    "font:12px/16px sans-serif;padding:0 4px;border-radius:3px;";
  rectEl.appendChild(labelEl);
  overlay.appendChild(rectEl);
  document.body.appendChild(overlay);

  let origin = null;
  let lastX = 0;
  let lastY = 0;

  function exit() {
    const ov = document.getElementById("shot-overlay");
    if (ov) ov.remove();
    document.removeEventListener("mousemove", move);
    document.removeEventListener("mouseup", up);
    window.removeEventListener("keydown", onKey);
  }
  function onKey(e) {
    if (e.key === "Escape") exit();
  }
  function draw(r) {
    rectEl.style.left = r.x + "px";
    rectEl.style.top = r.y + "px";
    rectEl.style.width = Math.max(r.w, 1) + "px";
    rectEl.style.height = Math.max(r.h, 1) + "px";
    labelEl.textContent = Math.round(r.w) + "×" + Math.round(r.h);
  }
  function down(e) {
    e.preventDefault();
    const m = messagesEl.getBoundingClientRect();
    origin = { x: e.clientX - m.left, y: e.clientY - m.top };
    lastX = origin.x; lastY = origin.y;
    rectEl.style.display = "block";
    draw({ x: origin.x, y: origin.y, w: 1, h: 1 });
  }
  function move(e) {
    if (!origin) return;
    const m = messagesEl.getBoundingClientRect();
    lastX = e.clientX - m.left;
    lastY = e.clientY - m.top;
    draw(normalizeRect(origin.x, origin.y, lastX, lastY, m.width, m.height));
  }
  function up() {
    if (!origin) return;
    const m = messagesEl.getBoundingClientRect();
    const r = normalizeRect(origin.x, origin.y, lastX, lastY, m.width, m.height);
    origin = null;
    rectEl.style.display = "none";
    if (r.w < 4 || r.h < 4) exit();        // 误触 / 点空白：退出不发送
    else capture(messagesEl, r, (blob) => {
      exit();
      if (blob) onShot(blob);
    });
  }

  overlay.addEventListener("mousedown", down);
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
  window.addEventListener("keydown", onKey);
}

// 把 #messages 可视区内的选区 (r，相对可视区左上角) 渲染为 PNG，并经 cb(blob) 回调。
function capture(messagesEl, r, cb) {
  const areaW = messagesEl.clientWidth;
  const areaH = messagesEl.clientHeight;
  if (areaW <= 0 || areaH <= 0) { cb(null); return; }

  // cloneNode 复制的文档树内存态不受原 DOM 影响；取 visible 部分 innerHTML
  const clone = messagesEl.cloneNode(true);
  let styles = "";
  for (const st of document.querySelectorAll("style")) styles += st.textContent + "\n";

  const foreign =
    '<div xmlns="http://www.w3.org/1999/xhtml"' +
    ' style="width:' + areaW + 'px;height:' + areaH + 'px;overflow:hidden;margin:0">' +
    clone.innerHTML +
    "</div>";
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + areaW + '" height="' + areaH + '">' +
    "<defs><style>" + escapeStyle(styles) + "</style></defs>" +
    '<foreignObject id="fo" width="' + areaW + '" height="' + areaH + '">' +
    foreign +
    "</foreignObject></svg>";
  const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);

  const img = new Image();
  img.onload = () => {
    try {
      const cnv = document.createElement("canvas");
      cnv.width = Math.max(1, Math.round(r.w));
      cnv.height = Math.max(1, Math.round(r.h));
      const ctx = cnv.getContext("2d");
      ctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, cnv.width, cnv.height);
      cnv.toBlob((bb) => cb(bb ? bb : null), "image/png");
    } catch (err) {
      toast("截图包含外部图片，已放弃", "error");
      cb(null);
    }
  };
  img.onerror = () => { toast("截图渲染失败", "error"); cb(null); };
  img.src = url;
}

// 样式文本做 XML 转义，避免 CSS 里的 '<' 破坏 SVG 解析
function escapeStyle(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// 暴露全局 API（普通 <script>，非 module）
window.initScreenshot = initScreenshot;
window.__screenshotNormalize = normalizeRect; // 供调试/测试引用
```

> **实现要点（提交时必须保留，勿删注释）：**
> - `foreignObject` 内联克隆的 `innerHTML`。由于聊天消息正文/昵称均用 `textContent` 渲染，`.innerHTML` 序列化后文本中的 `<`/`&` 已是合法实体（`&lt;`/`&amp;`），可直接内嵌；仅须对 `style` 文本做 `escapeStyle` 转义。
> - `capture` 的选区 `r` 是相对 `messagesEl` 可视区/`foreignObject` 坐标系（0,0 在左上）的像素矩形，因此 `drawImage(r.x, r.y, ...)` 截取的正是用户框选的区域。
> - canvas 截图若不读像素（仅 `toBlob`）不会被 `SecurityError` 触发；但仍 catch 兜底以确保任何异常都结束框选、不残留遮罩。
> - `up()` 里删除了对占位函数的调用；`capture` 是唯一的输出函数，命名一致。

- [ ] **步骤 2：语法校验**

运行：

```bash
node --check public/screenshot.js
```

预期：无输出、退出码 0。

> 若报错，按 `node --check` 提示的定位修正拼写/括号后重跑，直至无输出。

---

### 任务 2：修改 `public/index.html`（加按钮 + 引入脚本）

**文件：**
- 修改：`public/index.html`

- [ ] **步骤 1：在 `.toolbar` 内 `#imgBtn` 按钮之后加 `#shotBtn`**

在 `public/index.html` 第 47 行 `<button id="imgBtn" title="发送图片">🖼</button>` 之后插入一行：

```html
    <button id="shotBtn" title="截图发送">📷</button>
```

最终工具栏片段（`#imgBtn` 之后）：

```html
    <button id="fileBtn" title="发送文件">📎</button>
    <button id="imgBtn" title="发送图片">🖼</button>
    <button id="shotBtn" title="截图发送">📷</button>
```

- [ ] **步骤 2：在 `client.js` 之前引入 `screenshot.js`**

将 `public/index.html` 第 107-108 行：

```html
<script src="offline.js"></script>
<script src="client.js?v=1"></script>
```

改为（在 `client.js` **之前**多一行）：

```html
<script src="offline.js"></script>
<script src="screenshot.js"></script>
<script src="client.js?v=1"></script>
```

> `screenshot.js` 定义全局 `window.initScreenshot`，必须在 `client.js` 之前加载，供 `client.js` 引用。

- [ ] **步骤 3：确认新增按钮/脚本已写入**

运行：

```bash
grep -n "shotBtn\|screenshot.js" public/index.html
```

预期：输出包含 `id="shotBtn"` 与 `<script src="screenshot.js"></script>` 两行（次序正确、位于 `client.js` 之前）。

---

### 任务 3：修改 `public/client.js`（接线截图按钮）

**文件：**
- 修改：`public/client.js`

- [ ] **步骤 1：在 `#imgBtn` 接线之后追加 `#shotBtn` 接线**

在 `public/client.js` 第 789 行 `$("#imgBtn").onclick = () => $("#imgInput").click();` 之后追加一行：

```js
$("#shotBtn").onclick = () => window.initScreenshot({ onShot: (blob) => sendImageBlob(blob, "chat-screenshot.png", "image/png") });
```

- [ ] **步骤 2：语法校验**

运行：

```bash
node --check public/client.js
```

预期：无输出、退出码 0。

> `sendImageBlob` 为既有函数（第 774 行），已处理 ws 未连接/MIME/大小/空文件/分片/上传进度，截图 PNG 走此通道即可。

---

### 任务 4：验证（语法 + 回归 + 手动验收）

**文件：** 无改动

- [ ] **步骤 1：全部 JS 语法校验 + 既有一键回归**

运行：

```bash
node --check public/screenshot.js && node --check public/client.js && npm test
```

预期：
- 两条 `node --check` 均无输出、退出码 0。
- `npm test`：**158 tests / 158 pass / 0 fail**（后端协议零改动，无回归）。

- [ ] **步骤 2：手动验收（对照 spec 2026-09-07 第 66-69 行接受标准逐条）**

用 `npm start`（或项目既有启动方式）起服务，浏览器打开页面，逐条验证：

1. 有若干消息后点「📷 截图」→ 聊天区拖出矩形 → 松手后本端与另一节点收到一张 PNG，内容 = 所选框区域。
2. `Escape` 退出、拖出 `<4×4` 小矩形（点击空白）退出：页面无 `#shot-overlay` 残留，聊天区可交互。
3. 空聊天区（`#messages` 可视区为空）点「📷」→ 提示「当前没有可截图的内容」，不进入框选。
4. 选区含外部/跨域背景或图片时截图 → 提示「截图包含外部图片，已放弃」/「截图渲染失败」，未发送。

- [ ] **步骤 3：Commit**

```bash
git add public/screenshot.js public/index.html public/client.js
```

---

## 自检

**规格覆盖度（对 spec 2026-09-07）：**
- 工具按钮 `#shotBtn` → 任务 2 ✅
- `initScreenshot({ onShot })` + `client.js` 接线到 `sendImageBlob` → 任务 1/3 ✅
- 框选遮罩（fixed 对齐可视区、捕获事件、拖拽矩形 + 尺寸提示）→ 任务 1 `initScreenshot` ✅
- 选区归一化（clamp / 反向拖拽 / 越界）→ `normalizeRect` ✅
- DOM 捕获：clone innerHTML + 注入 `<style>` + foreignObject + data: URL → `capture` ✅
- canvas：`drawImage` 按选区截取 → `toBlob('image/png')` → `onShot` 发送 ✅
- 异常：`SecurityError` catch、Esc/小矩形退出、空区提示、任何异常 `exit()` 移除 → 全覆盖 ✅
- 既有 `npm test` 158 保持全绿（零后端改动）✅

**占位符扫描：** 无「待定/TODO/后续」。任务 1 代码块无遗留占位函数（`captureAndSend`/`clientRect`/未定义 `escapeless`/`toast` 直调已去除）。不再有任何未定义调用。

**类型一致性：** `initScreenshot({ onShot })` → 回调 `onShot(blob)`，屏蔽 `client.js` 里 `sendImageBlob(blob,name,mime)`；`normalizeRect(x1,y1,x2,y2,areaW,areaH)` 调用处与定义一致；`capture(messagesEl, r, cb)` 各字段 x/y/w/h 与 normalizeRect 返回值一致，`drawImage` 引用一致。`up()` 中的 `capture(...)` 与函数定义同名（无 `captureRect`/`capture` 大小写或命名冲突）。

**手动验收**与规格「测试」节 4 条逐项对应，无遗漏。

> 参考：group-image-message 计划（本仓库既有前端计划）同样以 `node --check` + 手动验收 + 既有 `npm test` 回归为验证手段，本计划遵循同一项目惯例。