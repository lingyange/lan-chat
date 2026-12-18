# 设计文档：聊天工具栏截图发送

日期：2026-09-07
范围：纯前端功能，不改动任何后端协议。

## 目标

在聊天工具栏新增「截图」按钮：用户点击后进入框选模式，可用鼠标在聊天区拖拽出一个矩形，松手即将该区域内**当前可视**的消息内容以 PNG 图片形式经现有图片分片通道发送到当前频道。

## 约束（已与用户确认）

- **零第三方依赖**：不使用 html2canvas，改用浏览器原生 `SVG <foreignObject>` 内嵌 HTML → `canvas` 绘制 → `toBlob` 输出。
- **截图来源**：用户拖选聊天区的任意矩形区域（框选）。
- **交互**：拖拽出矩形即截图发送，无预览，松手后自动退出框选。
- **捕获范围**：仅捕获 `#messages` 的**当前可视区**视图（与所见一致），不截滚出屏幕的滚动内容。

## 架构与组件

新增独立前端模块 `public/screenshot.js`，导出 `initScreenshot({ onShot })`，由 `client.js` 在启动时调用并注册工具栏按钮。

组件：

1. **框选遮罩层**（运行时动态创建，关闭后移除，非持久 DOM）
   - 位置：覆盖 `#messages` 可视区（用其 `getBoundingClientRect()` 定位，`position: fixed`）。
   - 作用：半透明降亮，`pointer-events` 捕获鼠标，阻止事件穿透到聊天区。
   - 其上叠加一个高亮选区矩形（带当前尺寸提示 `WxH`）。

2. **选区控制器**
   - `mousedown` 记起点，`mousemove` 实时更新高亮矩形，`mouseup` 归一化得到 `{x, y, w, h}`（相对 `#messages` 可视区左上角的像素矩形，clamp/min/max 处理反向拖拽与越界）。

3. **DOM 捕获器**
   - 克隆 `#messages` 的整个 `innerHTML` 到临时元素。
   - 注入样式：拷贝 `document.querySelectorAll('style')`（含 `--chat-bg-*` 自定义属性）内联到 SVG 前置 `<style>`。
   - 以 `foreignObject` 内嵌克隆 HTML，`width/height` 取 `#messages` 的可视宽高（clientWidth/clientHeight，对应可视区）。
   - 序列化为 `encodeURIComponent` 后的 `data:image/svg+xml;charset=utf-8,` URL。

4. **Canvas 渲染器**
   - 创建 `Image` 以 SVG URL 加载（`onload`），渲染到与选区同尺寸的目标 canvas。
   - `ctx.drawImage(img, x, y, w, h, 0, 0, w, h)`：从全量可视图按 source 矩形 `(x,y,w,h)` 截取选区到目标。
   - canvas 拥有 `willReadFrequently`/无需读像素，仅用于输出。

5. **发送器**
   - `canvas.toBlob(cb, 'image/png')` → `sendImageBlob(blob, 'chat-screenshot.png', 'image/png')`（复用现有分片/进度）。

**数据流**
```
点截图按钮 → 显示遮罩+进入框选 → 用户拖拽 → mouseup → 隐藏遮罩退出框选
→ 克隆 #messages 可视HTML → 注入 <style> → foreignObject → svg URL
→ <img> 加载 → drawImage 截取选区到 canvas → toBlob(PNG)
→ sendImageBlob → file-meta/file-part 分片 → 其他端以 <img> 显示
```

## 异常与边界

- **canvas 被污染**（选区含跨域/`data:` 背景图或跨域图片）：`toBlob` 抛 `SecurityError`。捕获后 `toast('截图包含外部图片，已放弃')` 并结束框选模式；不发送。
- **选区过小**（`w<4 || h<4` 像素）：视为误触，忽略不发送，退出框选。
- **尺寸超限**：`sendImageBlob` 自带 `>50MB` 拒绝与 toast。
- **中断**：`Escape` 键、或点击遮罩空白处退出框选且不发送。
- **空聊天区**（无可视消息）：`toast('当前没有可截图的内容')`，退出。
- 捕获/绘制过程全程 `try/catch`，任何异常都保证退出框选模式、不遗留遮罩 DOM。

## 测试

- 单元层面：极难对 foreignObject/canvas 做真实渲染单测，重点覆盖纯逻辑（选区归一化、base64 URL 生成）。
- 手动/集成验证路径（作为接受标准）：
  1. 有点消息后点截图按钮 → 拖小矩形 → 收到一张与选区一致的 PNG，其他端可正常查看。
  2. Esc / 点空白退出，无遮罩残留。
  3. 空聊天区点截图 → 提示且不进入异常状态。
  4. 含跨域图片的通道内截图 → 提示含外部图片，未发送。
- 后端协议不变，既有 `npm test`（158 项）应保持全绿。

## 不做（YAGNI）

- 不做预览确认、连拍、图片水印/边框、截全量滚动内容。
- 不引入任何第三方依赖。
- 不改动发送协议、后端、存储。
---

## 设计修订（2026-09-09）：改用 html-to-image 库

### 修订原因
原设计采用零第三方依赖的自绘 `SVG <foreignObject>` → `canvas` 链路。在真实 Chromium 中验证发现该链路对
“真实聊天内容（滚动容器 #messages）+ 完整 CSS + 多张图片”渲染**不可靠且基本不可用**：同样是整页内容，
有时 `img.onload` 后整张画布 0% 像素（全白），有时直接 `img.onerror`（13% 简写、165KB 正常图等等均无法复现）。
进一步定位：Chromium 对 foreignObject 内嵌 HTML 的绘制存在约 700px 的高度上限，且对克隆内容做任何位置平移
（`transform:translateY(-scrollTop)` 或 `margin-top`）都会使整张渲染变空白。据此判断**整条管线本就不可用**
——这也解释了“截图功能依旧失效”（与图片内联工作正交）。已按上述约束尝试 4 种规避方案（content-shift、
margin-shift、tall-svg+slice、仅渲染可视行）均失败。

### 决策（用户批准）
- 引入经广泛验证的 **html-to-image**（UMD 构建，`public/vendor/html-to-image.js`，通过内网 npm 镜像取得后本地 vendored，20KB）。
- `index.html` 在 `screenshot.js` 前引入 `vendor/html-to-image.js`。

### 重写后的 capture()
- 用 `htmlToImage.toCanvas(messagesEl, opts)` 按真实 DOM 布局把 `#messages` 整条历史画到 canvas。
  - `width/height`、`canvasWidth/canvasHeight` 取 `scrollWidth/scrollHeight`（整条内容摊开绘制，容器 `overflow:visible`，不做位移）。
  - `skipFonts:true`、`pixelRatio:1`、`backgroundColor:#fff`。
  - 同源 `<img>` 由库自动 fetch 内联为 data: URI；跨域/外链图不发送（保留原“外部图片不发”约定），单图失败不阻断整体。
- 用户选区 `r` 相对可视区：源区间纵向上移 `scrollTop`（`sy = scrollTop + r.y`），再 `drawImage` 切出所选 PNG。

### 验证结论（真实浏览器 + 像素统计）
捕获当前滚动可视区（1256×523）得到 165KB PNG，全高 20 条 band 从顶到底均有内容（约 13% 有色像素，
远非旧方案的 0% 空白）。可视区内的 3 张聊天图片在截图中均以真实内容呈现（对应区域 distinctColors 数百、非白占比 45%/88%/62%），
且出现位置与 `scrollTop+viewportY` 精确吻合。单项实验：截图功能现可真正捕获聊天区文本与图片。
