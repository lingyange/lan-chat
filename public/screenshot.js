// public/screenshot.js
// 聊天区截图发送：本地 SVG foreignObject → canvas → PNG，复用既有图片分片通道。
"use strict";

// canvas 单边/总面积上限，避免超大选区撑爆内存触发渲染失败
const MAX_CANVAS_EDGE = 8192;
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;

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

// 在此遮罩上进入框选模式；松手后把选区渲染为 PNG Blob 并经 cb(blob) 回调。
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
    if (r.w < 4 || r.h < 4) exit();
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

// 把 #messages 可视区内的选区 (r) 渲染为 PNG，并经 cb(blob) 回调。
// 使用 html-to-image 库（public/vendor/html-to-image.js，UMD 挂 window.htmlToImage）按真实 DOM 布局绘制，
// 替代此前自绘的 SVG→foreignObject→canvas 链路 —— 后者在 Chromium 下对“真实聊天内容+完整样式+多图”
// 渲染极不稳定（内容一跨 700px 或做位置平移就整张空白/onerror），根因不在图片内联而在链路本身。
function capture(messagesEl, r, cb) {
  const areaW = messagesEl.clientWidth;
  const areaH = messagesEl.clientHeight;
  if (areaW <= 0 || areaH <= 0) { cb(null); return; }
  if (typeof htmlToImage === "undefined" || typeof htmlToImage.toCanvas !== "function") {
    toast("截图组件未加载", "error"); cb(null); return;
  }
  const w = Math.max(1, Math.round(r.w));
  const h = Math.max(1, Math.round(r.h));
  if (w > MAX_CANVAS_EDGE || h > MAX_CANVAS_EDGE || w * h > MAX_CANVAS_PIXELS) {
    toast("选区过大，无法截图", "error"); cb(null); return;
  }
  // 真实内容高度：把整条历史按自然布局画出来，再切出用户选中的可视区；
  // 滚动的 #messages 内容起点在上方，选区 r 是相对可视区的坐标，故源区间纵向上移 scrollTop。
  const fullW = messagesEl.scrollWidth || areaW;
  const fullH = messagesEl.scrollHeight || areaH;
  // 中转而出的整页画布尺寸可能远超选区，需一并校验，否则长历史时仍会把整个日志画到大画布上撑爆内存
  if (fullW > MAX_CANVAS_EDGE || fullH > MAX_CANVAS_EDGE || fullW * fullH > MAX_CANVAS_PIXELS) {
    toast("内容过长，无法整页截图", "error"); cb(null); return;
  }
  htmlToImage.toCanvas(messagesEl, {
    width: fullW,
    height: fullH,
    canvasWidth: fullW,
    canvasHeight: fullH,
    backgroundColor: "#ffffff",
    skipFonts: true,
    pixelRatio: 1,
    // 让容器不做滚动裁剪，把全部内容摊开绘制；不做任何位移（避免触发裁剪/空白），选区在画布上按 scrollTop 定位
    style: { overflow: "visible" },
    // 同源 <img> 由库自动 fetch 并内联成 data: URI；跨域/外链图不发送（符合“外部图片不发”设计约束），
    // 单张图片加载失败不阻断整体截图
    onImageErrorHandler: () => {},
  }).then((full) => {
    const cnv = document.createElement("canvas");
    cnv.width = w;
    cnv.height = h;
    const ctx = cnv.getContext("2d");
    const sy = (messagesEl.scrollTop || 0) + r.y;
    ctx.drawImage(full, r.x, sy, r.w, r.h, 0, 0, cnv.width, cnv.height);
    cnv.toBlob((bb) => cb(bb ? bb : null), "image/png");
  }).catch((err) => {
    toast("截图渲染失败", "error");
    cb(null);
  });
}

// 暴露全局 API（普通 <script>，非 module）
window.initScreenshot = initScreenshot;
window.__screenshotNormalize = normalizeRect; // 供调试/测试引用