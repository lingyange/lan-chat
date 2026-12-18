import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { parseCliArgs, bootstrapNodeId, probeFreePort, isTradingTime, sanitizeFeedNewsHtml, decodeHtmlEntities, shouldAttachNews, buildAiMessages, truncateText } from "./node.js";

test("parseCliArgs 解析 --id/--port/--nickname 三种形态", () => {
  const a = parseCliArgs(["node", "src/node.js", "--id", "c-3001", "--port", "3001", "-n", "史金伟"]);
  assert.equal(a.id, "c-3001");
  assert.equal(a.port, 3001);
  assert.equal(a.nick, "史金伟");
});

test("parseCliArgs 支持 --id=/--port=/--nick= 等号形式", () => {
  const a = parseCliArgs(["--id=c-3002", "--port=3002", "--nick=老王"]);
  assert.equal(a.id, "c-3002");
  assert.equal(a.port, 3002);
  assert.equal(a.nick, "老王");
});

test("parseCliArgs 缺省返回空值，port 为数字或 undefined", () => {
  const a = parseCliArgs(["node", "x.js"]);
  assert.equal(a.id, "");
  assert.equal(a.port, undefined);
  assert.equal(a.nick, "");
});

test("bootstrapNodeId 返回 cs-<hex6> 且同主机名稳定", () => {
  const a = bootstrapNodeId();
  const b = bootstrapNodeId();
  assert.match(a, /^cs-[0-9a-f]{6}$/);
  assert.equal(a, b);
});

test("probeFreePort 返回可绑定端口且可再次用真实监听占用", async () => {
  const p = await probeFreePort(46000);
  assert.ok(p >= 46000);
  const sock = createNetServer().listen(p, "127.0.0.1");
  await new Promise((r) => sock.on("listening", r));
  await new Promise((r) => sock.close(r));
});

// 上海(UTC+8)某钟面时刻 → 对应的 UTC 毫秒（isTradingTime 内部会 +8h 还原为上海钟面判断）
function shToUtc(y, mo, d, h, min) {
  return Date.UTC(y, mo - 1, d, h - 8, min);
}

test("isTradingTime 工作日交易时段为真（09:30-11:30、13:00-15:00）", () => {
  // 2026-09-02 为周三
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 9, 30))), true);  // 开盘
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 10, 0))), true);
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 13, 0))), true);  // 午后开盘
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 14, 59))), true); // 收盘前
});

test("isTradingTime 非交易时段为假", () => {
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 9, 29))), false); // 开盘前
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 11, 30))), false); // 午间休市
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 11, 45))), false);
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 12, 59))), false);
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 15, 0))), false);  // 已收盘
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 2, 15, 1))), false);
});

test("isTradingTime 周末休市为假，非跨时区偏差", () => {
  const sat = new Date(shToUtc(2026, 9, 5, 10, 0));
  const mon = new Date(shToUtc(2026, 9, 7, 14, 30));
  assert.equal(sat.getUTCDay(), 6); // 09-05 确为周六
  assert.equal(mon.getUTCDay(), 1); // 09-07 确为周一
  assert.equal(isTradingTime(sat), false);
  assert.equal(isTradingTime(new Date(shToUtc(2026, 9, 6, 14, 30))), false); // 周日
  assert.equal(isTradingTime(mon), true);                                     // 周一
});

test("sanitizeFeedNewsHtml 保留 <a> 链接与 <img> 图片，过滤其余标签并去掉样式", () => {
  const html =
    '<div style="color:red"><p>大商所打击过度投机</p>' +
    '<a href="https://x.com/n" onclick="alert(1)" class="btn">原文链接</a> ' +
    '<img src="https://img/x.png" width="300" onerror="alert(2)" alt="配图">' +
    '<script>alert(3)</script><span class="muted">其余说明文字</span></div>';
  const out = sanitizeFeedNewsHtml(html);
  assert.ok(out.includes('<a href="https://x.com/n"'), "保留 a，含 href");
  assert.ok(out.includes("原文链接"), "链接文字保留");
  assert.ok(!/on(a)?click|alert\(1\)|class=/.test(out), "a 仅保留 href，去掉样式/onclick");
  assert.ok(out.includes('<img src="https://img/x.png" alt="配图">'), "图片保留，仅 src/alt");
  assert.ok(!/onerror/.test(out), "img 去掉 onerror");
  assert.ok(!/<script/.test(out), "script 被移除");
  assert.ok(!/<div|<p|<br|<span/.test(out), "其它标签被过滤");
  assert.ok(out.includes("大商所打击过度投机"), "p 文字保留");
  assert.ok(out.includes("其余说明文字"), "span 文字保留");
});

test("sanitizeFeedNewsHtml 丢弃 javascript:/data: 危险链接与无 href 链接", () => {
  const out = sanitizeFeedNewsHtml(
    '<a href="javascript:alert(1)">x</a> <a>无链接</a> <img src="data:image/png;base64,AAA">'
  );
  assert.ok(!/<a href="javascript/.test(out), "javascript: 链接丢弃");
  assert.ok(out.includes("无链接"), "无 href 的 <a> 只留文字");
  assert.ok(!/<img/.test(out), "data: 图片丢弃");
});

test("sanitizeFeedNewsHtml 懒加载图片：src 为空/占位(data:)时回退读取 data-src/data-original", () => {
  const emptySrc = sanitizeFeedNewsHtml('<img class="lazyload" data-src="https://x.com/lazy.jpg" src="">');
  assert.ok(/<img src="https:\/\/x.com\/lazy\.jpg">/.test(emptySrc), "src 为空时取 data-src");
  const placeholder = sanitizeFeedNewsHtml('<img data-original="https://x.com/o.jpg" src="data:image/gif;base64,R0lGOD">');
  assert.ok(/<img src="https:\/\/x.com\/o\.jpg">/.test(placeholder), "src 是 data: 占位时取 data-original");
  const dataUrl = sanitizeFeedNewsHtml('<img data-url="https://x.com/u.png">');
  assert.ok(/<img src="https:\/\/x.com\/u\.png">/.test(dataUrl), "无 src 时取 data-url");
  const real = sanitizeFeedNewsHtml('<img src="https://x.com/n.jpg">');
  assert.ok(/<img src="https:\/\/x.com\/n\.jpg">/.test(real), "真实 src 不变");
});

test("sanitizeFeedNewsHtml srcset 响应式图片：src 缺失/为空(无 data-src)时取 srcset 首个 URL；危险 srcset 丢弃", () => {
  const onlySrcset = sanitizeFeedNewsHtml('<img srcset="https://x.com/s-1x.jpg 1x, https://x.com/s-2x.jpg 2x">');
  assert.ok(/<img src="https:\/\/x.com\/s-1x\.jpg">/.test(onlySrcset), "仅 srcset(无 src)时取第一个 URL");
  const emptySrc = sanitizeFeedNewsHtml('<img src="" srcset="https://x.com/e.jpg 1x">');
  assert.ok(/<img src="https:\/\/x.com\/e\.jpg">/.test(emptySrc), "src 为空时取 srcset 首个 URL");
  const priority = sanitizeFeedNewsHtml('<img src="data:image/gif;base64,R0lGOD" srcset="https://x.com/d.jpg 1x" data-src="https://x.com/real.jpg">');
  assert.ok(/<img src="https:\/\/x.com\/real\.jpg">/.test(priority), "同时有 data-src 时优先 data-src");
  const wrapped = sanitizeFeedNewsHtml('<a href="https://x.com"><img srcset="https://x.com/w.jpg 1x"></a>');
  assert.ok(/<a href="https:\/\/x\.com"[^>]*><img src="https:\/\/x\.com\/w\.jpg">/.test(wrapped), "a 包裹的 srcset 也能解析");
  const danger = sanitizeFeedNewsHtml('<img srcset="javascript:void(0) 1x">');
  assert.ok(!/<img/.test(danger), "危险 srcset 丢弃");
});

test("decodeHtmlEntities 把 RSS 里 XML 转义的 HTML 解码成真实标签，供按 HTML 解析", () => {
  // RSS <description>/<title> 常用 &lt;tag&gt; 这种转义形式：直接按 text 解析前端会看到
  // 字面的 &lt;img&gt;&lt;br&gt; 标签文本，必须先解码成 <tag> 才能按 HTML 处理。
  assert.equal(decodeHtmlEntities("&lt;b&gt;标题&lt;/b&gt; &amp; 说明"), "<b>标题</b> & 说明");
  assert.equal(decodeHtmlEntities("&amp;lt;not-a-tag&gt;"), "&lt;not-a-tag>", "&amp; 只解一次，不双重解码");
  assert.equal(decodeHtmlEntities("&#39;引号&#34; 数字"), "'引号\" 数字");
  // 解码后的路径 = 生产 parseRss 相同调用：stripHtml(title) / sanitizeFeedNewsHtml(desc)
  const title = stripHtmlT(decodeHtmlEntities("&lt;b&gt;小米发布新机&lt;/b&gt;"));
  assert.equal(title, "小米发布新机", "标题转义标签去掉后仅剩文字");
  const desc = sanitizeFeedNewsHtml(decodeHtmlEntities('&lt;img src="https://i/x.png" alt="图"&gt; 正文 &lt;br&gt;结束'));
  assert.ok(/<img src="https:\/\/i\/x.png" alt="图">/.test(desc), "图片解码后保留为 <img>");
  assert.ok(!/>|</.test(desc.replace(/<img[^>]*>/, "")), "其余转义标签被过滤，只剩文字");
});
function stripHtmlT(s) { return String(s).replace(/<[^>]+>/g, "").trim(); }

test("truncateText 按 max 截断", () => {
  assert.equal(truncateText("你好", 10), "你好");
  assert.equal(truncateText("x".repeat(20), 10).length, 10);
});

test("shouldAttachNews 命中新闻相关关键词返回 true", () => {
  assert.equal(shouldAttachNews("帮我总结今天新闻"), true);
  assert.equal(shouldAttachNews("今天的新闻汇总"), true);
  assert.equal(shouldAttachNews("这个频道有什么摘要"), true);
  assert.equal(shouldAttachNews("1+1 等于几"), false);
});

test("buildAiMessages 无新闻时只带用户消息", () => {
  const msgs = buildAiMessages("你好", []);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].content, "你好");
});

test("buildAiMessages 有新闻时插入 system 上下文", () => {
  const news = [{ title: "今日A股大涨", desc: "沪指涨1.2%", ts: 1000 }];
  const msgs = buildAiMessages("总结新闻", news);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "system");
  assert.ok(msgs[0].content.includes("今日A股大涨"));
  assert.equal(msgs[1].role, "user");
});
