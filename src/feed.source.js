import { ProxyAgent } from "undici";
import { errorCode, logEvent } from "./diagnostics.js";

export function sanitizeFeedNewsHtml(html) {
  const src = String(html == null ? "" : html);
  if (!src) return "";
  const isDanger = (u) => /^(?:javascript|vbscript|data|text):/i.test(String(u || "").trim());
  const cleanQ = (v) => v.replace(/^["']|["']$/g, "").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  const escH = (v) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
  let out = "", aDepth = 0, last = 0, mm;
  while ((mm = tagRe.exec(src))) {
    out += src.slice(last, mm.index);
    last = mm.index + mm[0].length;
    const name = (mm[2] || "").toLowerCase();
    if (mm[1] === "/") {
      if (name === "a" && aDepth > 0) { out += "</a>"; aDepth--; }
      continue;
    }
    const attrs = mm[3] || "";
    if (name === "a") {
      const h = /href\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs);
      const href = h ? cleanQ(h[1]) : "";
      if (href && !isDanger(href)) { out += '<a href="' + escH(href) + '" target="_blank" rel="noopener">'; aDepth++; }
      continue;
    }
    if (name === "img") {
      let sattr = /src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs);
      const resolvedSrc = () => { const a = /src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs); return a ? cleanQ(a[1]) : ""; };
      const firstSrcset = () => { const m = /srcset\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs); if (!m) return ""; const v = cleanQ(m[1]); const first = (v.split(",")[0] || "").trim().split(/\s+/)[0] || ""; return first; };
      if (!resolvedSrc() || isDanger(resolvedSrc())) {
        let sid2 = "";
        const fallbacks = [
          () => { const re = /data-src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          () => { const re = /data-original\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          () => { const re = /data-lazy-src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          () => { const re = /data-url\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          firstSrcset,
        ];
        for (const get of fallbacks) { const v = get(); if (v && !isDanger(v)) { sid2 = v; break; } }
        if (sid2) sattr = [null, sid2];
      }
      const sid = sattr ? cleanQ(sattr[1]) : "";
      if (sid && !isDanger(sid)) {
        const aattr = /alt\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs);
        const alt = aattr ? cleanQ(aattr[1]) : "";
        out += '<img src="' + escH(sid) + '"' + (alt ? ' alt="' + escH(alt) + '"' : "") + ">";
      }
    }
  }
  out += src.slice(last);
  return out.trim();
}

export function decodeHtmlEntities(s) {
  return String(s == null ? "" : s).replace(/&(?:lt|gt|quot|apos|nbsp|amp|#\d+|#[xX][0-9a-fA-F]+);/g, (m) => {
    switch (m) {
      case "&lt;": return "<";
      case "&gt;": return ">";
      case "&quot;": return '"';
      case "&apos;": return "'";
      case "&nbsp;": return "\u00a0";
      case "&amp;": return "&";
      default: {
        const hex = /^&#[xX]([0-9a-fA-F]+);$/.exec(m);
        const dec = /^&#(\d+);$/.exec(m);
        const code = hex ? parseInt(hex[1], 16) : dec ? parseInt(dec[1], 10) : NaN;
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
    }
  });
}

export function createFeedSource({ feedConfig = {}, env = process.env, fetchImpl = (...args) => fetch(...args), log = logEvent, proxyAgentClass = ProxyAgent } = {}) {
  let feedProxyAgent = null;
  function buildFeedProxyAgent() {
    const raw = (env.FEED_PROXY || feedConfig.proxy || "").trim();
    if (!raw) return null;
    let uri = raw;
    if (!/^[a-z]+:\/\//i.test(uri)) uri = "http://" + uri;
    const opts = { uri, requestTls: { rejectUnauthorized: false } };
    const at = uri.indexOf("@");
    if (at > 0) {
      const cred = uri.slice(uri.indexOf("//") + 2, at);
      if (cred.includes(":")) {
        const [u, p] = cred.split(":");
        opts.token = "Basic " + Buffer.from(u + ":" + p).toString("base64");
      }
    }
    try { return new proxyAgentClass(opts); } catch (e) { log("feed-proxy-failed", { code: errorCode(e, "config") }, "warn"); return null; }
  }
  async function feedFetch(url, init) {
    if (!feedProxyAgent) feedProxyAgent = buildFeedProxyAgent();
    if (feedProxyAgent) return fetchImpl(url, Object.assign({}, init, { dispatcher: feedProxyAgent }));
    return fetchImpl(url, init);
  }
  function decodeText(buf) {
    try {
      const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(buf);
      if (!utf8.includes("\uFFFD")) return utf8;
      const gbk = new TextDecoder("gbk").decode(buf);
      return gbk.includes("\uFFFD") ? utf8 : gbk;
    } catch { return buf.toString("utf-8"); }
  }
  function stripHtml(s) { return String(s).replace(/<[^>]+>/g, "").trim(); }

  async function fetchParseNews(u, parser, topic, probe = false) {
    const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
    try {
      log("feed-fetch");
      const extraHeaders = parser === "jin10" ? { "x-app-id": "bVBF4FyRTn5NJF5n", "x-version": "1.0.0", "Accept": "application/json" } : {};
      const res = await feedFetch(u, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": UA, ...extraHeaders } });
      if (!res.ok) {
        log("feed-http-failed", { code: "http", ...(Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? { status: res.status } : {}) }, "warn");
        if (probe) return "http";
        return [];
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const text = decodeText(buf);
      log("feed-fetch", { bytes: buf.length });
      const items = [];
      const seen = new Set();
      const MAX = 15;
      if (parser === "rss") {
        const openItemRe = /<item(?=[\s>])/g;
        const closeItemRe = /<\/item>/g;
        const nextItemTag = (re, from) => {
          re.lastIndex = from;
          let next = re.exec(text);
          let cdata = text.indexOf("<![CDATA[", from);
          while (next && cdata >= 0 && cdata < next.index) {
            const end = text.indexOf("]]>", cdata + 9);
            if (end < 0) return null;
            if (next.index < end + 3) {
              re.lastIndex = end + 3;
              next = re.exec(text);
            }
            cdata = text.indexOf("<![CDATA[", end + 3);
          }
          return next;
        };
        const field = (block, lower, name, insensitive = false) => {
          const source = insensitive ? lower : block;
          const tag = insensitive ? name.toLowerCase() : name;
          const open = `<${tag}>`, close = `</${tag}>`;
          const nextFieldTag = (needle, from) => {
            let cursor = from;
            while (true) {
              const at = source.indexOf(needle, cursor);
              if (at < 0) return -1;
              const cdata = block.indexOf("<![CDATA[", cursor);
              if (cdata < 0 || cdata > at) return at;
              const end = block.indexOf("]]>", cdata + 9);
              if (end < 0) return -1;
              cursor = end + 3;
            }
          };
          const start = nextFieldTag(open, 0);
          if (start < 0) return null;
          const from = start + open.length;
          const end = nextFieldTag(close, from);
          if (end < 0) return null;
          let value = block.slice(from, end);
          if (value.startsWith("<![CDATA[")) value = value.slice(9);
          if (value.endsWith("]]>") ) value = value.slice(0, -3);
          return value;
        };
        const channel = /<channel\b/i.exec(text);
        const channelOpenEnd = channel ? text.indexOf(">", channel.index + channel[0].length) : -1;
        const channelClose = /<\/channel\s*>/ig;
        if (channelOpenEnd >= 0) channelClose.lastIndex = channelOpenEnd + 1;
        if (!/^\s*(?:<\?xml\b[^>]*\?>\s*)?<rss\b[^>]*>[\s\S]*<\/rss\s*>\s*$/i.test(text) ||
          (channel && (channelOpenEnd < 0 || !channelClose.exec(text)))) {
          log("feed-parse-failed", { code: "parse" }, "warn");
          if (probe) return "parse";
          return [];
        }
        let cursor = 0, reportedMissingField = false;
        while (items.length < MAX) {
          const next = nextItemTag(openItemRe, cursor);
          if (!next) break;
          const close = nextItemTag(closeItemRe, openItemRe.lastIndex);
          const following = close ? nextItemTag(openItemRe, openItemRe.lastIndex) : null;
          if (!close || following && following.index < close.index || !text.startsWith("<item>", next.index)) {
            log("feed-parse-failed", { code: "parse" }, "warn");
            if (probe) return "parse";
            return items;
          }
          const block = text.slice(next.index, closeItemRe.lastIndex);
          cursor = closeItemRe.lastIndex;
          const lower = block.toLowerCase();
          const title = field(block, lower, "title");
          const link = field(block, lower, "link");
          if (title === null || link === null) {
            if (!reportedMissingField) log("feed-parse-failed", { code: "parse" }, "warn");
            if (probe) return "parse";
            reportedMissingField = true;
            continue;
          }
          const dd = field(block, lower, "description", true);
          const desc = dd !== null ? sanitizeFeedNewsHtml(decodeHtmlEntities(dd)).replace(/\s+/g, " ").trim() : "";
          const pm = field(block, lower, "pubDate", true);
          const rawPub = pm !== null ? decodeHtmlEntities(pm).trim() : "";
          const pubDate = rawPub ? Date.parse(rawPub) : NaN;
          items.push({ title: stripHtml(decodeHtmlEntities(title)), link: stripHtml(decodeHtmlEntities(link)) || "", desc, hash: "", pubDate });
        }
        log("feed-fetch", { count: items.length });
        return items;
      }
      if (parser === "jin10") {
        let j = null;
        try { j = JSON.parse(text); } catch {
          log("feed-parse-failed", { code: "parse" }, "warn");
          if (probe) return "parse";
          return [];
        }
        if (j === null || typeof j !== "object" || Array.isArray(j)) {
          log("feed-parse-failed", { code: "parse" }, "warn");
          if (probe) return "parse";
          return [];
        }
        const list = Array.isArray(j.data) ? j.data : [];
        for (const it of list) {
          if (items.length >= MAX) break;
          const d = it && it.data;
          if (!d || d.lock) continue;
          const rawHtml = String(d.content || "");
          const body = stripHtml(rawHtml).replace(/\s+/g, " ").trim();
          if (!body) continue;
          let head = stripHtml(String(d.title || "")).replace(/\s+/g, " ").trim();
          let desc = sanitizeFeedNewsHtml(rawHtml).replace(/\s+/g, " ").trim();
          if (!head) {
            const z = /^(【[^】]*】\s*)/.exec(body);
            if (z) { head = z[1]; desc = desc.replace(/^【[^】]*】\s*/, "").trim() || desc; }
            else { head = body.length > 60 ? body.slice(0, 60) + "…" : body; }
          }
          const key = String((it && it.id) || "") || body;
          if (seen.has(key)) continue;
          seen.add(key);
          const timeText = (it && it.time) || "";
          items.push({
            title: head, desc,
            link: it && it.id ? "https://flash.jin10.com/detail/" + it.id : "",
            hash: "", pubDate: timeText ? Date.parse(timeText.replace(" ", "T")) : Date.now(),
          });
        }
        log("feed-fetch", { count: items.length });
        return items;
      }
      if (/^\s*[\[{]/.test(text)) {
        try {
          JSON.parse(text);
          log("feed-parse-failed", { code: "parse" }, "warn");
          if (probe) return "parse";
          return [];
        } catch { /* Not confirmed JSON; an empty page may still be valid. */ }
      }
      const linkRe = /<a[^>]+href="((?:\/\/|https:\/\/)blog\.csdn\.net\/[^".]+\/article\/details\/\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
      const titleRe = /<h4[^>]*>([\s\S]*?)<\/h4>/;
      let mm;
      while ((mm = linkRe.exec(text)) && items.length < MAX) {
        const url = mm[1].startsWith("//") ? "https:" + mm[1] : mm[1];
        if (seen.has(url)) continue;
        seen.add(url);
        const block = mm[2];
        const h4 = titleRe.exec(block);
        const title = stripHtml(h4 ? h4[1] : block).replace(/\s+/g, " ").trim();
        if (title) items.push({ title, link: url, hash: "" });
      }
      log("feed-fetch", { count: items.length });
      return items;
    } catch (err) {
      log("feed-parse-failed", { code: errorCode(err) }, "warn");
      if (probe) throw err;
      return [];
    }
  }

  async function defaultStockSource(t) {
    try {
      const raw = (t || "").trim().toLowerCase();
      let code = "";
      if (/^\d{6}$/.test(raw)) code = (raw[0] === "6" || raw[0] === "5" || raw[0] === "9") ? "sh" + raw : "sz" + raw;
      else if (/^[a-z]{2}\d{6}$/.test(raw)) code = raw;
      if (!code) return null;
      const res = await feedFetch(`https://hq.sinajs.cn/list=${code}`, { signal: AbortSignal.timeout(6000), headers: { Referer: "https://finance.sina.com.cn" } });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      const text = decodeText(buf);
      const mm = /="(.*?)"/.exec(text);
      if (!mm) return null;
      const p = mm[1].split(",");
      if (p.length < 4 || !p[3]) return null;
      const price = parseFloat(p[3]);
      const prev = parseFloat(p[2]);
      const ok = (chg) => Number.isFinite(chg);
      const chg = ok(prev) ? parseFloat((price - prev).toFixed(3)) : 0;
      const pct = ok(prev) && prev !== 0 ? parseFloat(((price - prev) / prev * 100).toFixed(2)) : 0;
      return { price, chg, pct, ts: Date.now() };
    } catch { return null; }
  }

  return { fetchParseNews, defaultStockSource, close() { if (feedProxyAgent) { feedProxyAgent.destroy?.(); feedProxyAgent = null; } } };
}
