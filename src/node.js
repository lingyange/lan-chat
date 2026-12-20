import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createReadStream, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { extname, resolve, join, sep } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { fileURLToPath } from "node:url";
import { createRelay } from "./relay.js";
import { createHistory, pendingRecall } from "./history.js";
import { createHistorySync, recallProof } from './history.sync.js';
import { createChannelLock } from "./channelLock.js";
import { ensureShareVersion } from "./share.js";
import { createFileStore, receivedSet, normalizeReceived } from "./file.store.js";
import { createFavorites } from "./favorites.js";
import { loadConfig } from "./config.js";
import { encrypt, decrypt, isValidKey, deriveKey, deriveChannelKey, deriveWireKey, encryptBuffer, decryptBuffer } from "./crypto.js";
import { createHash, randomBytes } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { createServer as createNetServer } from "node:net";
import { makeId, isValidChat, isValidBroadcast, isValidCountBroadcast, isValidRenameBroadcast, isValidPresenceBroadcast, isValidFileMetaBroadcast, isValidFilePartBroadcast, isValidFileRequestBroadcast, isValidFileCancelBroadcast, isValidReadBroadcast, isValidIdentBroadcast, isFreshIdent, normalizeChannel, DEFAULT_CHANNEL, RECALL_MAX_AGE_MS, isValidChannelAnnounceBroadcast, isValidChannelInterestBroadcast, isValidChannelDeleteProposeBroadcast, isValidChannelDeleteAgreeBroadcast, isValidChannelDeleteDoneBroadcast, isValidHistorySyncRequestBroadcast, isValidHistorySyncReplyBroadcast, isValidRecallBroadcast, isValidVersionUpdateBroadcast, isValidChannel, TTL_DEFAULT, isValidFeedSubscribeBroadcast, isValidFeedUnsubscribeBroadcast, isValidFeedNewsBroadcast, isValidFeedQuoteBroadcast, isSafeFileId, isValidChatAtAiBroadcast, isValidAiReplyBroadcast, MAX_TEXT } from "./message.js";
import { createDiscovery } from "./discovery.js";
import { ProxyAgent } from "undici";
import { createFileDispatcher, validPartPayload } from "./file.dispatcher.js";
import { createIdentity, verifyRaw } from "./identity.js";
import { createIdentityBindings } from "./identity.bind.js";
import { resolveServerTls, peerTlsEnabled, tlsPeerOptions } from "./tls.js";
import { createAccess } from "./access.js";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const COUNT_INTERVAL_MS = 2000;
const OFFLINE_TIME_MS = 5000;
const FILE_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_FILE_SIZE = 50 * 1024 * 1024;
// 单个文件最大分片数：由 50MB / 65536 上取整 + 1 得出（与文件分片大小上限对应），用于拦截恶意超大 chunks 造成 CPU/内存/网络放大
const MAX_FILE_CHUNKS = Math.ceil(MAX_FILE_SIZE / 65536) + 1;
// pendingPulls 并发拉取记录上限，防止大量一过性 fileId 撑爆内存/循环
const MAX_PENDING_PULLS = 64;
const MAX_PART_PAYLOAD = 96 * 1024; // base64 分片 payload 上限（PART_SIZE=65536 的 base64 ≈ 87.4KB）
const DELETION_TIMEOUT_MS = 15000;
const SYNC_MAX_CHUNKS = 500;
// C5：本节点可见频道数上限，防止恶意 peer 用 channel-announce/interest 刷爆 knownChannels 并推给所有浏览器
const MAX_KNOWN_CHANNELS = 64;
// V1：节点↔节点链路加密的 AAD 前缀（再拼上对端 peer id 作为身份绑定，防止把加密分组转发/重放到其他节点）
const WIRE_AAD = "lnp2p-wire/v2";
// 自适应退避拉取（方向5）：每 file 独立 backoff，进度随机放宽/紧缩，仅在 countTimer 里调度，不额外起 interval
const MIN_BACKOFF_MS = 1000;
const BASE_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 12000;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// 判断当前时间是否在 A 股交易日交易时段（Asia/Shanghai，UTC+8，与机器时区无关）
// 交易日：周一至周五；时段：上午 09:30-11:30、下午 13:00-15:00
export function isTradingTime(date = new Date()) {
  const sh = new Date(date.getTime() + 8 * 3600 * 1000); // 换算成上海（UTC+8）钟面
  const weekday = sh.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const mins = sh.getUTCHours() * 60 + sh.getUTCMinutes();
  return (mins >= 9 * 60 + 30 && mins < 11 * 60 + 30) || (mins >= 13 * 60 && mins < 15 * 60);
}

const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0"]);

export function reachableBroadcastHost(selfHost) {
  if (selfHost == null || WILDCARD_HOSTS.has(selfHost)) {
    for (const infos of Object.values(networkInterfaces())) {
      for (const info of infos || []) {
        if (!info.internal && info.family === "IPv4" && !info.address.startsWith("127.")) {
          return info.address;
        }
      }
    }
    return "127.0.0.1";
  }
  return selfHost;
}

export function bootstrapNodeId() {
  const h = createHash("sha256").update(hostname()).digest("hex").slice(0, 6);
  return "cs-" + h;
}

export async function probeFreePort(start, maxAttempts = 100) {
  for (let port = start; port < start + maxAttempts; port++) {
    const ok = await new Promise((res) => {
      const s = createNetServer();
      s.once("error", () => res(false));
      s.listen(port, "127.0.0.1", () => { s.close(() => res(true)); });
    });
    if (ok) return port;
  }
  throw new Error("没有可用端口");
}

export async function runBootstrap(cfg, configPath) {
  const start = Number.isInteger(cfg.self && cfg.self.port) ? cfg.self.port : 3000;
  const port = await probeFreePort(start);
  cfg.self = { id: bootstrapNodeId(), host: "0.0.0.0", port };
  cfg.peers = cfg.peers || [];
  delete cfg._bootstrap;
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return cfg.self;
}

export function parseCliArgs(argv) {
  const out = { nick: "", id: "", port: undefined, passphrase: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config") { out.config = argv[++i]; if (!out.config) throw new Error("--config 缺少路径"); continue; }
    if (a === "--nickname" || a === "-n" || a === "--nick") { out.nick = argv[++i] ?? ""; continue; }
    if (a.startsWith("--nick=")) { out.nick = a.slice("--nick=".length); continue; }
    if (a === "--id") { out.id = argv[++i] ?? ""; continue; }
    if (a.startsWith("--id=")) { out.id = a.slice("--id=".length); continue; }
    if (a === "--port") { out.port = Number(argv[++i]); continue; }
    if (a.startsWith("--port=")) { out.port = Number(a.slice("--port=".length)); continue; }
    if (a === "--passphrase") { out.passphrase = argv[++i] ?? ""; continue; }
    if (a.startsWith("--passphrase=")) { out.passphrase = a.slice("--passphrase=".length); continue; }
  }
  return out;
}

export function sanitizeFeedNewsHtml(html) {
  // 解析新闻源正文时做白名单清洗：只保留 <a>（链接）与 <img>（图片）两个标签，
  // 其余标签一律剥掉（只留内部文字），样式/属性不保留；href/src 做协议白名单，杜绝脚本/样式注入。
  const src = String(html == null ? "" : html);
  if (!src) return "";
  const isDanger = (u) => /^(?:javascript|vbscript|data|text):/i.test(String(u || "").trim());
  const cleanQ = (v) => v.replace(/^["']|["']$/g, "").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  const escH = (v) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
  let out = "";
  let aDepth = 0;
  let last = 0;
  let mm;
  while ((mm = tagRe.exec(src))) {
    out += src.slice(last, mm.index);
    last = mm.index + mm[0].length;
    const name = (mm[2] || "").toLowerCase();
    const isClose = mm[1] === "/";
    if (isClose) {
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
      // 懒加载图片常把真实地址放在 data-src/data-original 等属性而 src 为空/占位（占位常为 data: 图）；
      // 此时回退读取这些属性，避免图片被丢弃。现代响应式图片还可能只用 <img srcset="url 1x, url 2x">（无 src），
      // 取列表第一个 URL 作为兜底。
      const resolvedSrc = () => { const a = /src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs); return a ? cleanQ(a[1]) : ""; };
      const firstSrcset = () => { const m = /srcset\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs); if (!m) return ""; const v = cleanQ(m[1]); const first = (v.split(",")[0] || "").trim().split(/\s+/)[0] || ""; return first; };
      if (!resolvedSrc() || isDanger(resolvedSrc())) {
        let sid2 = "";
        const fallbacks = [
          () => { const k = "data-src"; const re = /data-src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          () => { const k = "data-original"; const re = /data-original\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          () => { const k = "data-lazy-src"; const re = /data-lazy-src\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          () => { const k = "data-url"; const re = /data-url\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i; const mm2 = re.exec(attrs); return mm2 ? cleanQ(mm2[1]) : ""; },
          firstSrcset,
        ];
        for (const get of fallbacks) { const v = get(); if (v && !isDanger(v)) { sid2 = v; break; } }
        if (sid2) sattr = [null, sid2];
      }
      const sid = sattr ? cleanQ(sattr[1]) : "";
      if (sid && !isDanger(sid)) {
        const aattr = /alt\s*=\s*("[^"]*"|'[^']*'|[^\s/>]+)/i.exec(attrs);
        const alt = aattr ? cleanQ(aattr[1]) : "";
        out += '<img src="' + escH(sid) + '"' + (alt ? ' alt="' + escH(alt) + '"' : "") + '>';
      }
      continue;
    }
    // 其余标签：丢开/闭标签标记，内部文字继续累积
  }
  out += src.slice(last);
  return out.trim();
}

// RSS <title>/<description> 内的内容常是 XML 转义后的 HTML（如 &lt;img&gt;），必须先把实体
// 解码成真实 <tag>，后续 stripHtml/sanitizeFeedNewsHtml 才能按 HTML 处理；否则前端会看到
// 一串字面的 &lt;...&gt; 标签文本。单次正则消费避免双重解码（&amp;lt; 只解成 &lt; 而非 <）。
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

export function truncateText(s, max) {
  if (typeof s !== "string") return "";
  return s.length > max ? s.slice(0, max) : s;
}

const AI_NEWS_KEYWORDS = ["总结", "新闻", "汇总", "摘要", "简报", "要闻", "热点"];

export function shouldAttachNews(prompt) {
  if (typeof prompt !== "string") return false;
  return AI_NEWS_KEYWORDS.some((kw) => prompt.includes(kw));
}

export function buildAiMessages(prompt, newsArr) {
  const user = { role: "user", content: typeof prompt === "string" ? prompt : String(prompt) };
  if (!Array.isArray(newsArr) || newsArr.length === 0) return [user];
  const lines = newsArr
    .map((n) => { const t = typeof n?.title === "string" ? n.title : ""; const d = typeof n?.desc === "string" ? n.desc : ""; return (t || d) ? `- ${t}${d ? "：" + d : ""}` : null; })
    .filter(Boolean)
    .slice(0, 15);
  if (lines.length === 0) return [user];
  const sys = { role: "system", content: `以下是该频道最近抓取的新闻，请参考它们回答用户（若与问题无关可忽略）：\n${lines.join("\n")}` };
  return [sys, user];
}

export function resolveAiConfig(cfg) {
  const ai = (cfg && cfg.ai) || {};
  return {
    gateway: !!ai.gateway,
    baseUrl: ai.baseUrl || process.env.AI_BASE_URL || "https://api.openai.com/v1",
    model: ai.model || process.env.AI_MODEL || "gpt-4o-mini",
    apiKey: ai.apiKey || process.env.AI_API_KEY || "",
    complete: ai.complete || null,
  };
}

async function callOpenAIComplete(cfg, apiKey, messages) {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: cfg.model, messages, stream: false }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`AI HTTP ${res.status}`);
  const json = await res.json();
  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (typeof content !== "string" || content.length === 0) throw new Error("AI 空回复");
  return content;
}

function isValidIdentityPub(pub) {
  if (typeof pub !== "string" || !pub) return false;
  const buf = Buffer.from(pub, "base64");
  return buf.length === 32 && buf.toString("base64") === pub;
}

// Quote metadata is not part of the browser's signed chat body.
function browserQuote(q) {
  if (!q || typeof q !== "object" || Array.isArray(q)) return;
  const { kind, id, nick, text, ts, link } = q;
  if (typeof text !== "string" || !text || text.length > MAX_TEXT ||
      typeof nick !== "string" || nick.length > 128) return;
  if (kind === "chat") {
    if (typeof id !== "string" || !id || id.length > 256) return;
    if (ts != null && (!Number.isSafeInteger(ts) || ts < 0 || ts > 8640000000000000)) return;
    return { kind, id, nick, text, ts: ts ?? null };
  }
  if (kind === "news" && id === "" && typeof link === "string" && link.length <= 2048) {
    if (link && (!/^https?:\/\//i.test(link) || !URL.canParse(link))) return;
    return { kind, id, nick, text, link };
  }
}

export async function startNode({ cfg, dataDir = "data", publicDir = "public", shareDir = "share", listenHost, discoveryEnabled = true }) {
  let tlsOpts, peerOptions;
  const forcePeerTls = peerTlsEnabled(null, process.env);
  try {
    tlsOpts = resolveServerTls(cfg, process.env, dataDir);
    // Freeze trust before bootstrap, including for peers discovered later.
    peerOptions = tlsOpts ? { rejectUnauthorized: true, ca: tlsOpts.ca } : tlsPeerOptions(cfg.tls, process.env);
  } catch (e) {
    console.error("[tls] 启动失败：", String(e && e.message || e));
    throw e;
  }
  if (cfg._bootstrap) {
    await runBootstrap(cfg, cfg.__path || "config/nodes.json");
  }
  const { self: selfBase, peers } = cfg;
  const cli = parseCliArgs(process.argv);
  const cliNick = cli.nick.trim();
  const self = {
    id: cli.id || selfBase.id,
    host: selfBase.host,
    port: Number.isInteger(cli.port) ? cli.port : selfBase.port,
  };
  // V1：节点↔节点链路密钥。优先用带外 WIRE_SECRET（PBKDF2 派生，不落盘、不入库）；
  // 仅当未提供 WIRE_SECRET 时才回退到 cfg.crypto.key（此前静态提交的共享密钥，兼容旧节点/测试），并显式告警。
  let key = null;
  const wireSecret = (process.env.WIRE_SECRET || "").trim();
  if (wireSecret) {
    key = deriveWireKey(wireSecret);
  } else if (cfg.crypto && cfg.crypto.key) {
    key = Buffer.from(cfg.crypto.key, "base64");
    console.warn("[tls] 未设置 WIRE_SECRET，回退到 cfg.crypto.key（提交在仓库的静态密钥，存在泄露风险）；建议用 WIRE_SECRET=<带外短语> node src/node.js …");
  }
  if (key && !isValidKey(key)) throw new Error(`crypto.key 必须是 32 字节 base64（当前 ${key.length} 字节）`);

  // 本地静态加密：主钥(STORAGE_PASSPHRASE/--passphrase) + 每频道口令(CHANNEL_PASSES)。
  // 频道口令 keychain 优先级 > 主钥 HKDF 子钥 > 无。密钥仅内存、不落盘、不广播。
  const passphrase = process.env.STORAGE_PASSPHRASE || cli.passphrase || "";
  const channelLock = createChannelLock();

  // 通过环境变量 CHANNEL_PASSES='{"proj":"口令1","news":"口令2"}' 带外提供频道口令（勿提交到仓库）
  try {
    const chanPass = JSON.parse(process.env.CHANNEL_PASSES || "{}");
    if (!chanPass || typeof chanPass !== "object" || Array.isArray(chanPass)) throw new Error();
    for (const [ch, p] of Object.entries(chanPass)) {
      if (!ch || typeof p !== "string" || !p) throw new Error();
      channelLock.setPassphrase(ch, p);
    }
  } catch {
    throw new Error("Invalid CHANNEL_PASSES configuration");
  }

  let encryption = null;
  let fileEnc = null; // V3：文件落盘加密能力（无主钥口令时为 null，保持明文）
  if (passphrase) {
    try {
      mkdirSync(dataDir, { recursive: true });
      const saltFile = join(dataDir, "enc-salt");
      let salt;
      try { salt = readFileSync(saltFile); } catch (err) {
        if (err.code !== "ENOENT") throw err;
        salt = randomBytes(16);
        writeFileSync(saltFile, salt, { flag: "wx", mode: 0o600, flush: true });
      }
      if (salt.length !== 16) throw new Error("Invalid enc-salt: expected 16 bytes");
      const masterKey = deriveKey(passphrase, salt);
      // V3：文件落盘加密独立派生子钥（与频道历史解耦），AAD 由 file.store 各自绑定
      const fileKey = deriveChannelKey(masterKey, "__files__");
      fileEnc = {
        encryptBuffer: (buf, aad) => encryptBuffer(buf, fileKey, aad),
        decryptBuffer: (packet, aad) => decryptBuffer(packet, fileKey, aad),
      };
      encryption = {
        getKey(channel) {
          // V5：未显式配置频道口令时，一律用主钥派生子钥加密该频道（含 general），保证落盘非明文。
          // 显式配了频道口令则优先用该口令钥（更细粒度门控 + 支持轮换）。
          if (channelLock.has(channel)) return channelLock.getKey(channel); // {key, keyId}
          return deriveChannelKey(masterKey, channel); // Buffer（主钥子钥）
        },
        // 频道口令通道：返回当前+已退休旧钥，供历史按 keyId 匹配读回（S1）。主钥子钥路径无版本号，返回空。
        getKeys(channel) {
          if (!channelLock.has(channel)) return [];
          return channelLock.getKeys(channel);
        },
      };
    } catch (e) {
      throw new Error(`本地加密初始化失败：${e.message}`, { cause: e });
    }
  } else {
    console.log("[node] 未提供 STORAGE_PASSPHRASE/--passphrase，主钥子钥通道未开启；频道口令仍可加密其频道");
    // 即便无主钥，频道口令仍能用 keyed 通道加密
    encryption = {
      getKey(channel) {
        return channelLock.has(channel) ? channelLock.getKey(channel) : null;
      },
      getKeys(channel) {
        if (!channelLock.has(channel)) return [];
        return channelLock.getKeys(channel);
      },
    };
  }

  const history = createHistory({ dataDir, nodeId: self.id, encryption });
  const fileStore = createFileStore({ dataDir, ttlMs: FILE_TTL_MS, enc: fileEnc });
  const favorites = createFavorites({ dataDir, nodeId: self.id, passphrase });
  const identity = createIdentity({ dataDir, nodeId: self.id });
  const bindings = createIdentityBindings({ dataDir, nodeId: self.id, verify: verifyRaw });
  const access = createAccess(cfg);
  const mockSources = !!(cfg && cfg.feed && cfg.feed.mockSources);
  const identTable = new Map(); // nodeId -> { fp, nick, known }

  for (const p of peers) if (p && typeof p.id === "string" && p.id === self.id) {
    throw new Error(`peer "${p.id}" 与本节点 id 相同，会导致在线人数/昵称互相覆盖。请在配置中给不同机器使用不同节点 id（如 c-3000 / c-3001）。`);
  }
  const neighbors = peers.filter((p) => p.id !== self.id);
  const peerSockets = new Map();
  const configuredPeers = new Set(neighbors.map(p => p.id));
  const browserSockets = new Map();
  const countTable = new Map();
  const presenceTable = new Map();
  const nickMap = new Map();
  const sourceChunks = new Map(); // fileId -> { chunks, channel, owner }，远端传输无本地上传者
  const readTable = new Map(); // msgId -> Set<readerClientId>
  const sentLocalMsg = new Set(); // 本地浏览器发过的消息 id
  const localChannels = new Set([DEFAULT_CHANNEL]);
  const knownChannels = new Set([DEFAULT_CHANNEL]);
  // C5：统一入口，限制 knownChannels 总数，防止频道名污染刷爆上限并外推给浏览器
  function addKnownChannel(c) {
    if (typeof c !== "string" || c.length === 0) return false;
    if (knownChannels.has(c)) return true;
    if (knownChannels.size >= MAX_KNOWN_CHANNELS) return false;
    knownChannels.add(c);
    return true;
  }
  const feedState = new Map(); // channel -> Set<`news:topic`|`stock:topic`>
  const seenFeed = new Map();   // channel -> Set<hash>：网关内容去重（新闻 hash / 行情 tickerTs，按频道隔离）
  const channelFeeds = new Map(); // channel -> {newsUrl, newsParser}（个性化频道源覆盖，仅本节点本地，不广播）

  const pendingDeletes = new Map(); // reqId -> { channel, voters:Set, agrees:Set, timer }

  function scheduleDeleteTimer(reqId) {
    const p = pendingDeletes.get(reqId);
    if (!p || p.timer) return;
    p.timer = setTimeout(() => {
      pendingDeletes.delete(reqId);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "channel-delete-cancelled", reqId, channel: p.channel });
    }, DELETION_TIMEOUT_MS);
  }

  function deleteChannelLocally(reqId, channel) {
    if (reqId) {
      const prev = pendingDeletes.get(reqId);
      if (prev) { clearTimeout(prev.timer); pendingDeletes.delete(reqId); }
    }
    try { history.removeByChannel(channel); }
    catch (err) {
      console.warn('[history] channel deletion failed:', err.code || err.name);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: 'channel-delete-cancelled', reqId, channel });
      return false;
    }
    localChannels.delete(channel);
    for (const st of peerSockets.values()) st.sync?.cancel(channel);
    knownChannels.delete(channel);
    const deleted = { type: "channel-deleted", channel };
    for (const ws of browserSockets.values()) {
      if (ws._channel === channel) ws._channel = DEFAULT_CHANNEL;
      sendBrowser(ws, deleted);
    }
    for (const ws of browserSockets.values()) sendBrowser(ws, { type: "channels", list: [...knownChannels] });
    return true;
  }

  function commitDelete(reqId, channel) {
    const prev = pendingDeletes.get(reqId);
    if (!deleteChannelLocally(reqId, channel)) return;
    if (prev) relay.incoming({ type: "broadcast", kind: "channel-delete-done", id: makeId(self.id), src: self.id, channel, reqId, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }

  function handleDeletePropose(m) {
    if (pendingDeletes.has(m.id)) return;
    pendingDeletes.set(m.id, { channel: m.channel, voters: new Set(m.voters), agrees: new Set(), timer: null });
    scheduleDeleteTimer(m.id);
    if (m.voters.includes(self.id)) {
      const invite = { type: "channel-delete-invite", reqId: m.id, channel: m.channel, initiator: m.src, voters: m.voters };
      for (const ws of browserSockets.values()) sendBrowser(ws, invite);
    }
  }

  function handleDeleteAgree(m) {
    const p = pendingDeletes.get(m.reqId);
    if (!p) return;
    if (!p.voters.has(m.src)) return;
    if (p.agrees.has(m.src)) return;
    p.agrees.add(m.src);
    const all = [...p.voters].every((v) => p.agrees.has(v));
    if (all) commitDelete(m.reqId, p.channel);
  }

  function handleDeleteDone(m) {
    const p = pendingDeletes.get(m.reqId);
    if (p) { commitDelete(m.reqId, m.channel); return; }
    if (knownChannels.has(m.channel) && m.channel !== DEFAULT_CHANNEL) deleteChannelLocally(m.reqId, m.channel);
  }

  // 队列属于连接而不是 peer id。补发只排下标，轮到队首才读正文、编码分片。
  const outbound = new WeakMap();
  function sendBounded(ws, item) {
    if (ws.readyState !== WebSocket.OPEN) return;
    let q = outbound.get(ws);
    if (!q) {
      q = { items: [], bytes: 0, timer: null, stalled: 0,
        onWrite(err) { if (err && ws.readyState === WebSocket.OPEN) ws.terminate(); } };
      outbound.set(ws, q);
      ws.once('close', () => {
        clearTimeout(q.timer);
        q.items.length = 0;
        outbound.delete(ws);
      });
    }
    const size = typeof item === 'string' ? Buffer.byteLength(item) : 0;
    // 空闲连接仍可直发单条大历史帧，不允许它在积压队列中等待。
    if (q.items.length >= 256 || (q.bytes + size > 4 * 1024 * 1024 && (q.items.length || ws.bufferedAmount))) {
      ws.terminate();
      return;
    }
    q.items.push({ item, size });
    q.bytes += size;
    if (q.timer) return;
    function drain() {
      q.timer = null;
      try {
        for (let n = 0; q.items.length && ws.readyState === WebSocket.OPEN; n++) {
          const blocked = ws.bufferedAmount >= 1024 * 1024;
          if (blocked || n >= 8) {
            if (blocked) {
              q.stalled ||= Date.now();
              if (Date.now() - q.stalled >= 15000) return ws.terminate();
            }
            q.timer = setTimeout(drain, blocked ? 20 : 0);
            return;
          }
          q.stalled = 0;
          const head = q.items[0];
          if (typeof head.item === 'string') {
            ws.send(head.item, q.onWrite);
          } else {
            const part = head.item.frames.next();
            if (!part.done) { ws.send(part.value, q.onWrite); continue; }
          }
          q.items.shift();
          q.bytes -= head.size;
        }
      } catch { ws.terminate(); }
    }
    drain();
  }

  // 浏览器端无密钥：发给浏览器的帧一律明文（只有 node↔node 链路加密）
  function sendBrowser(ws, frame) {
    if (ws.readyState === WebSocket.OPEN) sendBounded(ws, JSON.stringify(frame));
  }
  function decode(raw) {
    let top;
    try { top = JSON.parse(raw); } catch { return null; }
    if (top && top.enc) {
      if (!key) return null;
      // V1：解密同样绑定 AAD = WIRE_AAD:本节点 id，与发送方加密时用的 receiver id 一致；不匹配则校验失败返回 null
      try { return JSON.parse(decrypt(top.enc, key, WIRE_AAD + ":" + self.id)); } catch { return null; }
    }
    return top;
  }

  function broadcastCount() {
    relay.incoming({ type: "broadcast", kind: "count", src: self.id, count: browserSockets.size, id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
  function broadcastIdent() {
    const base = identity.buildIdent();
    const f = { ...base, id: makeId(self.id), nick: cliNick || "聊天室", ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
    relay.incoming(f);
  }
  function pushOnline() {
    const now = Date.now();
    countTable.set(self.id, { count: browserSockets.size, ts: now });
    for (const [id, v] of countTable) if (now - v.ts > OFFLINE_TIME_MS) countTable.delete(id);
    let total = 0;
    for (const v of countTable.values()) total += v.count;
    const msg = { type: "online", total };
    for (const ws of browserSockets.values()) sendBrowser(ws, msg);
  }
  function localNicks() {
    const s = new Set();
    for (const ws of browserSockets.values()) if (ws._nick) s.add(ws._nick);
    return [...s];
  }
  function broadcastPresence() {
    relay.incoming({ type: "broadcast", kind: "presence", src: self.id, nicks: localNicks(), id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
  function broadcastInterest() {
    const chans = new Set(localChannels);
    for (const ws of browserSockets.values()) if (ws._channel && !chans.has(ws._channel)) chans.add(ws._channel);
    relay.incoming({ type: "broadcast", kind: "channel-interest", src: self.id, channels: [...chans], id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
  }
  function peerWire(id, frame) {
    // AAD 绑定目的节点，转发与直发共用相同的链路封装。
    const text = JSON.stringify(frame);
    return key ? JSON.stringify({ enc: encrypt(text, key, WIRE_AAD + ":" + id) }) : text;
  }
  function sendDirectPeer(g, frame) {
    const st = peerSockets.get(g.id);
    if (st && st.sock && st.sock.readyState === WebSocket.OPEN) {
      const next = { ...frame, path: Array.isArray(frame.path) ? frame.path : [] };
      if (!next.path.includes(self.id)) next.path.push(self.id);
      sendBounded(st.sock, peerWire(g.id, next));
    }
  }
  function syncHistoryFromNeighbor(channel) {
    for (const st of peerSockets.values()) st.sync?.start(channel, true);
  }
  function recentHistory(ws, requestId, before) {
    const channel = ws._channel, messages = [];
    const end = before === undefined ? undefined : history.indexById(channel, before);
    const reset = end === -1;
    let size = 1024, hasMore = false;
    for (const row of history.backwards(channel, reset ? undefined : end)) {
      if (pendingRecall(row) || typeof row.id !== 'string' || !row.id || (row.channel !== undefined && row.channel !== channel)) continue;
      const value = row.recalled ? { id: row.id, channel, recalled: true, clientId: row.clientId || row.rec?.clientId, ts: row.ts ?? row.rec?.ts } : row;
      const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
      if (bytes + 1024 > 128 * 1024) continue;
      if (messages.length === 50 || size + bytes > 128 * 1024) { hasMore = true; break; }
      size += bytes;
      messages.push(value);
    }
    sendBrowser(ws, { type: 'history', channel, requestId: Number.isSafeInteger(requestId) ? requestId : undefined,
      messages: messages.reverse(), hasMore, reset: reset || undefined });
  }
  function notifySync(channel, changed, recheck) {
    changed = changed.filter(r => !pendingRecall(r));
    if (!changed.length) return;
    for (const ws of browserSockets.values()) if (ws._channel === channel) {
      for (const r of changed) if (r.recalled) sendBrowser(ws, { type: 'recall', channel, msgId: r.id, clientId: r.rec.clientId, ts: r.rec.ts });
      sendBrowser(ws, { type: 'history-changed', channel, recheck });
    }
  }
  function beginSync(id, st, incoming) {
    st.sync?.close();
    st.incoming = incoming;
    // Interest sent before the reverse challenge completed was not trusted.
    if (incoming) broadcastInterest();
    st.sync = createHistorySync({ history, verify: identity.verify, notify: notifySync, selfId: self.id, legacy: !st.modern,
      send: frame => sendDirectPeer({ id }, st.modern ? { type: 'history-v2', src: self.id, ...frame } : frame) });
    const channels = new Set(localChannels);
    for (const ws of browserSockets.values()) channels.add(ws._channel);
    for (const channel of channels) st.sync.start(channel, channel !== DEFAULT_CHANNEL);
  }
  // Peers dial separately. Echo a challenge on the reverse connection before
  // accepting any pages or serving history on behalf of a claimed peer ID.
  function syncFrame(ws, m) {
    const st = peerSockets.get(m.src);
    if (ws._key || st?.stopped) return;
    // With discovery the inbound hello can precede our own dial.
    if (m.type === 'history-v2' && m.op === 'hello' && !ws._syncHello && typeof m.src === 'string' &&
        typeof m.challenge === 'string' && m.challenge.length === 32) {
      ws._syncHello = { src: m.src, challenge: m.challenge };
      if (st?.modern) sendDirectPeer({ id: m.src }, { type: 'history-v2', src: self.id, op: 'ready', challenge: m.challenge });
      return;
    }
    if (!st?.modern || ws._syncHello?.src !== m.src || st.sock.readyState !== WebSocket.OPEN) return;
    if (m.op === 'ready' && m.challenge === st.challenge && st.incoming !== ws) beginSync(m.src, st, ws);
    else if (st.incoming === ws) st.sync.receive(m);
  }
  function pushUsers() {
    const now = Date.now();
    presenceTable.set(self.id, { nicks: new Set(localNicks()), ts: now });
    for (const [id, v] of presenceTable) if (now - v.ts > OFFLINE_TIME_MS) presenceTable.delete(id);
    const all = new Set();
    for (const v of presenceTable.values()) for (const n of v.nicks) all.add(n);
    const msg = { type: "users", list: [...all] };
    for (const ws of browserSockets.values()) sendBrowser(ws, msg);
  }
  function broadcastRename(cid, nick, ts = Date.now()) {
    relay.incoming({ type: "broadcast", kind: "rename", id: makeId(self.id), clientId: cid, nick, ts, ttl: TTL_DEFAULT, path: [] });
  }

  function cleanupFiles() {
    fileStore.cleanup(Date.now(), dispatcher.contains, id => sourceChunks.delete(id), pending => {
      try {
        history.removeByFileIds(new Set(pending.keys()), pending);
        return true;
      } catch (err) {
        console.warn("[history] file cleanup failed:", err.code || err.name);
        return false;
      }
    });
  }

  function fileSaveError(fileId) {
    for (const ws of browserSockets.values()) sendBrowser(ws, { type: "file_error", fileId, message: "文件保存失败" });
  }

  function publishFile({ historyId: id, fileId, name, mime, size, clientId, nick, channel, storedAt }, recovering = false) {
    const file = { fileId, name, mime, size, clientId, nick, channel };
    const existing = history.list().find(row => row.fileId === fileId);
    try {
      if (existing) {
        if (!recovering || existing.id !== id || normalizeChannel(existing) !== channel) return fileSaveError(fileId);
      } else if (!history.append({ id, ...file, storedAt }, { publication: true })) return fileSaveError(fileId);
    } catch { return fileSaveError(fileId); }
    try { fileStore.finishHistory(fileId); }
    catch (err) { console.warn('[history] file marker cleanup failed:', err.code || err.name); }
    if (existing) return;
    for (const ws of browserSockets.values()) sendBrowser(ws, { type: 'file', id, ...file, url: '/file/' + fileId });
  }

  // 只恢复本节点标记的未发布记录，不根据新 meta 重建旧历史。
  function retryPublication(saved, m) {
    if (saved.gcPending || saved.pendingHistory !== self.id || !isValidChannel(saved.channel) ||
        saved.fileEpoch !== history.fileEpoch(saved.channel) ||
        typeof saved.historyId !== 'string' || !saved.historyId.startsWith('file:')) return;
    if (m && (saved.channel !== (m.channel || DEFAULT_CHANNEL) || saved.clientId !== m.clientId ||
        saved.name !== m.name || saved.nick !== m.srcNick || saved.mime !== m.mime ||
        saved.size !== m.size || saved.partSizes?.length !== m.chunks)) return;
    publishFile(saved, true);
  }

  const dispatcher = createFileDispatcher({
    readyCb: (meta, buffer, partSizes) => {
      sourceChunks.delete(meta.fileId);
      pendingPulls.delete(meta.fileId);
      const file = { fileId: meta.fileId, name: meta.name, mime: meta.mime, size: meta.size, clientId: meta.clientId, nick: meta.srcNick, channel: meta.channel || DEFAULT_CHANNEL,
        historyId: 'file:' + meta.id, pendingHistory: self.id, fileEpoch: history.fileEpoch(meta.channel || DEFAULT_CHANNEL), storedAt: Date.now() };
      if (!isValidChannel(file.channel) || buffer.length !== meta.size || !fileStore.save(meta.fileId, buffer, { ...file, partSizes })) return fileSaveError(meta.fileId);
      fileStore.removeIndex(meta.fileId);
      publishFile(file);
    },
    missingCb: (evt) => {
      const pull = pendingPulls.get(evt.fileId);
      if (pull) pull.nextAt = Date.now() + BASE_BACKOFF_MS;
      relay.incoming({ type: "broadcast", kind: "file-request", id: makeId(self.id), src: self.id, fileId: evt.fileId, missing: evt.missing, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
    },
    failCb: (evt) => {
      sourceChunks.delete(evt.fileId);
      pendingPulls.delete(evt.fileId);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "file_error", fileId: evt.fileId, message: "文件分片缺失过多，传输失败" });
    },
  });

  // 仅在途分片可从调度器补发；已完成文件必须以可读的落盘正文及原边界为准。
  function resendMissing(m) {
    const sock = peerSockets.get(m.src)?.sock;
    if (!isValidFileRequestBroadcast(m) || sock?.readyState !== WebSocket.OPEN) return;
    // Set 迭代期间添加的新下标也会被遍历，任务出队后允许真正的重试。
    const queued = outbound.get(sock)?.items.find(entry => entry.item.fileId === m.fileId);
    const missing = queued ? queued.item.missing : new Set();
    for (const i of m.missing) if (i < MAX_FILE_CHUNKS) missing.add(i);
    if (!queued && missing.size) sendBounded(sock, { fileId: m.fileId, missing, frames: missingFrames(m.src, m.fileId, missing) });
  }
  function savedParts(fileId) {
    const saved = fileStore.read(fileId);
    const sizes = saved?.meta.partSizes;
    if (!Array.isArray(sizes) || !sizes.length || sizes.length > MAX_FILE_CHUNKS ||
        saved.buffer.length > MAX_FILE_SIZE || !saved.meta.hash) return;
    let offset = 0;
    const parts = [];
    for (const size of sizes) {
      if (!Number.isInteger(size) || size <= 0 || size > MAX_PART_PAYLOAD * 3 / 4) return;
      parts.push(saved.buffer.subarray(offset, offset + size));
      offset += size;
    }
    if (offset === saved.buffer.length) return parts;
  }
  function* missingFrames(peerId, fileId, missing) {
    let parts;
    for (const idx of missing) {
      // 暂停期间可能已完成落盘并释放调度器中的分片。
      if (!parts && !dispatcher.contains(fileId)) {
        parts = savedParts(fileId);
        if (!parts) return;
      }
      const buf = parts ? parts[idx] : dispatcher.getPart(fileId, idx);
      if (!buf) { missing.delete(idx); continue; }
      yield peerWire(peerId, { type: "broadcast", kind: "file-part", id: makeId(self.id), src: self.id, fileId, idx, payload: buf.toString("base64"), hash: sha256(buf), ts: Date.now(), ttl: TTL_DEFAULT, path: [self.id] });
    }
  }

  function absorbPart(fileId, idx, payload, frameHash) {
    if (typeof fileId !== "string" || !fileId || !Number.isInteger(idx) || idx < 0 || !validPartPayload(payload)) return;
    // idx 上界：若已知分片总数，拒绝越界分片，防止稀疏数组注入与任意数量的 .part-<idx> 落盘（磁盘写满）
    const knownChunks = sourceChunks.get(fileId)?.chunks;
    if (idx >= (knownChunks ?? MAX_FILE_CHUNKS)) return;
    const buf = Buffer.from(payload, "base64");
    const hash = sha256(buf);
    if (typeof frameHash === "string" && frameHash !== hash) return; // 传输损坏：丢弃，交由拉取侧重取
    if (!sourceChunks.has(fileId) && fileStore.has(fileId)) return;
    const index = fileStore.readIndex(fileId);
    if (Number.isInteger(index?.chunks) && idx >= index.chunks) return;
    const prior = normalizeReceived(index).find(e => e.idx === idx);
    const expected = prior?.hash || index?.missingHashes?.[idx];
    if (expected && expected !== hash) return;
    if (!fileStore.savePart(fileId, idx, buf, prior ? prior.hash : hash, !!expected)) return fileSaveError(fileId);
    if (!prior) {
      if (index ? !Array.isArray(index.received) : fileStore.hasIndex(fileId)) return fileSaveError(fileId);
      const next = index || { received: [] };
      if (next.missingHashes && typeof next.missingHashes === "object") delete next.missingHashes[idx];
      next.received.push({ idx, hash });
      next.chunks = knownChunks || next.chunks || null;
      if (!fileStore.saveIndex(fileId, next)) return fileSaveError(fileId);
    }
    dispatcher.part("", fileId, idx, payload);
  }

  function teleMissing(m) {
    if (!m || typeof m.fileId !== "string" || !m.fileId) return;
    const chunks = m.chunks;
    if (chunks <= 0 || chunks > MAX_FILE_CHUNKS) return; // 拦截恶意超大 chunks，避免构建巨型 missing 数组引发 CPU/网络放大
    if (!sourceChunks.get(m.fileId)?.chunks) sourceChunks.set(m.fileId, { chunks, channel: m.channel || DEFAULT_CHANNEL });
    if (!restoreParts(m.fileId, chunks)) {
      // 密钥或磁盘异常时冻结后续分片，直到下一次 meta 能重新验证原索引。
      sourceChunks.set(m.fileId, { chunks: 0 });
      pendingPulls.delete(m.fileId);
      dispatcher.cancel(m.fileId);
      return fileSaveError(m.fileId);
    }
    if (!sourceChunks.has(m.fileId)) return;
    if (!getNeighbors().length) return;
    if (pendingPulls.size >= MAX_PENDING_PULLS) return; // 限制并发拉取记录数量，防 pendingPulls 无界增长
    if (pendingPulls.has(m.fileId)) return;
    pendingPulls.set(m.fileId, { chunks, attempts: 0, backoffMs: BASE_BACKOFF_MS, nextAt: 0, prevStill: chunks });
    pullRequest(m.fileId);
  }

  function restoreParts(fileId, chunks) {
    const idx = fileStore.readIndex(fileId);
    if (idx?.chunks != null && idx.chunks !== chunks) return false;
    // meta 之前到达的分片尚无总数，但已收和待补下标都限定了总数下界。
    const entries = normalizeReceived(idx);
    if (entries.some(e => e.idx >= chunks) || Object.keys(idx?.missingHashes ?? {}).some(i => Number(i) >= chunks)) return false;
    if (!idx || !Array.isArray(idx.received) || idx.received.length === 0) return true;
    const valid = new Map();
    const missingHashes = { ...idx.missingHashes };
    for (const e of entries) {
      let buf;
      try { buf = fileStore.loadPart(fileId, e.idx, e.hash); }
      catch { return false; }
      if (!buf?.length || buf.length > MAX_PART_PAYLOAD * 3 / 4 || (e.hash && sha256(buf) !== e.hash)) {
        if (e.hash) missingHashes[e.idx] = e.hash;
        dispatcher.discard(fileId, e.idx);
        continue;
      }
      if (e.hash && !fileStore.getOrPutBlock(e.hash, buf)) return false;
      valid.set(e.idx, buf);
    }
    // 先发布校验后的索引，避免末片触发完成清理后又重建索引。
    if (valid.size !== idx.received.length) {
      const received = idx.received.filter(e => valid.has(typeof e === "number" ? e : e?.idx));
      if (!fileStore.saveIndex(fileId, { ...idx, received, missingHashes })) return false;
    }
    for (const [i, buf] of valid) dispatcher.part("", fileId, i, buf.toString("base64"));
    return true;
  }

  const pendingPulls = new Map();
  // 把给出的 missing[] 不相交地分摊给各邻居，定向请求（多源竞速）：每个 peer 只补它被分到的块，
  // 过期块不再整单压给单一源，降低重复回块与风暴。
  function requestSplitToPeers(fileId, missing) {
    const peers = getNeighbors();
    if (!peers.length) return false;
    const slices = new Map(); // peerId -> 整数下标数组
    let k = 0;
    for (const idx of missing) {
      const g = peers[k % peers.length];
      k += 1;
      if (!slices.has(g.id)) slices.set(g.id, []);
      slices.get(g.id).push(idx);
    }
    for (const [pid, miss] of slices) {
      for (let i = 0; i < miss.length; i += SYNC_MAX_CHUNKS) {
        const chunk = miss.slice(i, i + SYNC_MAX_CHUNKS);
        sendDirectPeer({ id: pid }, { type: "broadcast", kind: "file-request", id: makeId(self.id), src: self.id, fileId, missing: chunk, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
      }
    }
    return true;
  }
  function pullRequest(fileId) {
    if (!getNeighbors().length) return;
    const st = pendingPulls.get(fileId);
    if (!st) return;
    const idx = fileStore.readIndex(fileId) || { received: [] };
    const received = receivedSet(idx);
    const missing = [];
    for (let i = 0; i < st.chunks; i++) if (!received.has(i)) missing.push(i);
    if (!missing.length) { pendingPulls.delete(fileId); return; }
    requestSplitToPeers(fileId, missing);
    st.prevStill = missing.length;
    st.nextAt = Date.now() + st.backoffMs;
  }
  function sweepPulls() {
    const now = Date.now();
    for (const [fileId, st] of pendingPulls) {
      if (fileStore.has(fileId)) { pendingPulls.delete(fileId); continue; }
      if (now < st.nextAt) continue; // 自适应退避：未到下一抖动时刻，本轮跳过（少打空转 request）
      const idx = fileStore.readIndex(fileId) || { received: [] };
      const received = receivedSet(idx);
      const stillMissing = [];
      for (let i = 0; i < st.chunks; i++) if (!received.has(i)) stillMissing.push(i);
      if (!stillMissing.length) { pendingPulls.delete(fileId); continue; }
      // 进度自适应：本轮确有进展（新缺失 < 上轮）→ 放宽退避；否则按缺失比例放大退避
      const progressed = stillMissing.length < st.prevStill;
      st.attempts = progressed ? 0 : st.attempts + 1;
      if (st.attempts > 5) {
        for (const ws of browserSockets.values()) sendBrowser(ws, { type: "file_error", fileId, message: "文件分片拉取超时，传输失败" });
        pendingPulls.delete(fileId);
        continue;
      }
      const ratio = st.chunks > 0 ? stillMissing.length / st.chunks : 1;
      if (progressed) {
        st.backoffMs = Math.max(MIN_BACKOFF_MS, Math.floor(st.backoffMs * 0.5));
      } else {
        st.backoffMs = Math.min(MAX_BACKOFF_MS, Math.floor(st.backoffMs * 2 * (0.5 + ratio)));
        requestSplitToPeers(fileId, stillMissing);
      }
      st.prevStill = stillMissing.length;
      st.nextAt = now + st.backoffMs;
    }
  }

  function cancelLocalFile(fileId) {
    sourceChunks.delete(fileId);
    pendingPulls.delete(fileId);
    if (typeof dispatcher === "object" && dispatcher && typeof dispatcher.cancel === "function") dispatcher.cancel(fileId);
  }

  const getNeighbors = () => neighbors.filter((n) => {
    const st = peerSockets.get(n.id);
    return st && st.sock && st.sock.readyState === WebSocket.OPEN;
  });

  const ownVersion = ensureShareVersion(shareDir);
  const localVersion = { ...ownVersion };
  function broadcastVersion() {
    const v = ensureShareVersion(shareDir);
    relay.incoming({
      type: "broadcast", kind: "version-update", id: makeId(self.id), src: self.id,
      build: v.build, zip: v.zip, host: reachableBroadcastHost(self.host), port: self.port || 0,
      ts: Date.now(), ttl: TTL_DEFAULT, path: [],
    });
  }

  const aiFeedBuf = new Map();
  const aiThrottle = new Map();
  const aiConfig = resolveAiConfig(cfg);

  function allowDenied(ws, action, extra = {}) {
    sendBrowser(ws, { type: "denied", action, ok: false, ...extra });
  }
  // Only the configured dial or its challenge-confirmed reverse socket can speak for this ID.
  function handleSensitivePeer(ws, m) {
    const admin = isValidChannelDeleteProposeBroadcast(m) || isValidChannelDeleteAgreeBroadcast(m) || isValidChannelDeleteDoneBroadcast(m);
    if (!admin && !isValidFeedNewsBroadcast(m) && !isValidFeedQuoteBroadcast(m) && !isValidAiReplyBroadcast(m) &&
        !isValidFeedSubscribeBroadcast(m) && !isValidFeedUnsubscribeBroadcast(m) && !isValidChatAtAiBroadcast(m)) return false;
    const st = peerSockets.get(m.src);
    if (configuredPeers.has(m.src) && st && !st.stopped && st.sock.readyState === WebSocket.OPEN &&
        (st.sock === ws || st.incoming === ws) && access.allow(admin ? 'peer-admin' : 'peer-gateway', m.src)) {
      relay.incoming(m, m.src);
    }
    return true;
  }

  const relay = createRelay({
    selfId: self.id,
    getNeighbors,
    sendToNeighbor: sendDirectPeer,
    forwardToBrowser: (m) => {
      const chat = { type: "chat", id: m.id, clientId: m.clientId, nick: m.nick, text: m.text, ts: m.ts, channel: normalizeChannel(m) };
      if (m.quote) chat.quote = m.quote;
      for (const ws of browserSockets.values()) sendBrowser(ws, chat);
    },
    onVersionUpdate: (m) => {
      if (!(m.build > localVersion.build)) return;
      localVersion.build = m.build; localVersion.zip = m.zip;
      localVersion.url = `http://${m.host}:${m.port}/share/${m.zip}`;
      const fr = { type: "version", build: m.build, zip: m.zip, url: localVersion.url };
      for (const ws of browserSockets.values()) sendBrowser(ws, fr);
    },
    onCount: (m) => countTable.set(m.src, { count: m.count, ts: m.ts }),
    onRename: (m) => {
      nickMap.set(m.clientId, m.nick);
      const renamed = { type: "renamed", clientId: m.clientId, nick: m.nick };
      for (const ws of browserSockets.values()) sendBrowser(ws, renamed);
    },
    onPresence: (m) => presenceTable.set(m.src, { nicks: new Set(m.nicks), ts: m.ts }),
    onFileMeta: (m) => {
      const saved = fileStore.read(m.fileId);
      if (saved) return retryPublication(saved.meta, m);
      if (dispatcher.contains(m.fileId) && sourceChunks.get(m.fileId)?.chunks !== m.chunks) return;
      if (m.size <= MAX_FILE_SIZE && m.chunks > 0 && m.chunks <= MAX_FILE_CHUNKS) {
        dispatcher.meta(m);
        if (dispatcher.contains(m.fileId)) teleMissing(m);
      }
    },
    onFilePart: (m) => absorbPart(m.fileId, m.idx, m.payload, m.hash),
    onFileRequest: (m) => resendMissing(m),
    onFileCancel: (m) => cancelLocalFile(m.fileId),
    onRead: (m) => {
      if (!sentLocalMsg.has(m.msgId)) return;
      let set = readTable.get(m.msgId);
      if (!set) { set = new Set(); readTable.set(m.msgId, set); }
      if (set.has(m.clientId)) return;
      set.add(m.clientId);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "read-receipt", msgId: m.msgId, count: set.size });
    },
    onIdent: (m) => {
      if (m.src === self.id) return;
      const known = identTable.has(m.src);
      identTable.set(m.src, { fp: m.fp, nick: m.nick || m.src, known });
      const boom = { type: "ident", nodeId: m.src, nick: m.nick || m.src, fp: m.fp, known };
      for (const ws of browserSockets.values()) sendBrowser(ws, boom);
    },
    onChannelAnnounce: (m) => {
      addKnownChannel(m.channel);
      for (const ws of browserSockets.values()) sendBrowser(ws, { type: "channels", list: [...knownChannels] });
    },
    onChannelInterest: (m) => {
      for (const c of (m.channels || [])) if (c !== DEFAULT_CHANNEL) addKnownChannel(c);
    },
    onChannelDeletePropose: (m) => {
      handleDeletePropose(m);
    },
    onChannelDeleteAgree: (m) => {
      handleDeleteAgree(m);
    },
    onChannelDeleteDone: (m) => {
      handleDeleteDone(m);
    },
    onFeedSubscribe: (m) => {
      if (m.src === self.id) return;
      addFeed(m); feedGateway(m.channel);
    },
    onFeedUnsubscribe: (m) => {
      if (m.src === self.id) return;
      removeFeed(m);
    },
    onFeedForwarded: (m) => {
      if (m.kind === "feed-news") {
        const list = aiFeedBuf.get(m.channel) || [];
        list.push({ title: m.item && m.item.title, desc: m.item && m.item.desc, ts: m.ts });
        if (list.length > 30) list.splice(0, list.length - 30);
        aiFeedBuf.set(m.channel, list);
      }
      const feed = m.kind === "feed-news"
        ? { type: "feed-news", channel: m.channel, topic: m.topic, item: m.item, ts: m.ts }
        : { type: "feed-quote", channel: m.channel, ticker: m.ticker, quote: m.quote, ts: m.ts };
      const topic = m.kind === "feed-news" ? m.topic : String(m.ticker);
      for (const ws of browserSockets.values()) {
        // 推给所有显式订阅了该 feed 的浏览器（而不只是当前连接频道 == m.channel 的），
        // 否则订阅者身处其他频道时会因 _channel 过滤漏收 feed-news，noteFeed 无法记录，切回后无从重现。
        if (ws._feeds && ws._feeds.has(m.channel) && ws._feeds.get(m.channel).has(topic)) sendBrowser(ws, feed);
      }
    },
    onAiReply: (m) => {
      const fr = { type: "ai-reply", channel: m.channel, text: m.text, prompt: m.prompt, reqId: m.reqId, nick: m.nick, ts: m.ts };
      for (const ws of browserSockets.values()) sendBrowser(ws, fr);
    },
    onChatAtAi: (m) => {
      const aiCfg = aiConfig;
      if (!aiCfg.gateway) return;
      const now = Date.now();
      const last = aiThrottle.get(m.channel) || 0;
      if (now - last < 3000) return;
      aiThrottle.set(m.channel, now);
      handleChatAtAi(m, aiCfg);
    },
  });

  function acceptRecall(m, fromId) {
    const rec = recallProof(m, identity.verify);
    if (!rec) return;
    try {
      if (!history.recall(m.msgId, m.channel, rec)) return;
    } catch (err) {
      console.warn('[history] recall not accepted:', err.code || err.name);
      return;
    }
    const row = history.select(m.channel, new Set([m.msgId])).get(m.msgId);
    if (!pendingRecall(row)) {
      const fr = { type: 'recall', msgId: m.msgId, channel: m.channel, clientId: m.clientId, ts: m.ts };
      for (const ws of browserSockets.values()) if (ws._channel === m.channel) sendBrowser(ws, fr);
    }
    relay.incoming(m, fromId);
  }

  // The relay marks IDs seen before invoking callbacks. Commit first so a
  // failed write leaves neither a browser echo nor a poisoned retry.
  function acceptChat(m, fromId) {
    if (m.rec !== undefined || m.recalled !== undefined || (m.channel !== undefined && !isValidChannel(m.channel))) return;
    let result;
    try { result = history.acceptChat(m); } catch (err) {
      console.warn("[history] chat not accepted:", err.code || err.name);
      return;
    }
    // A sync reply can precede the first live frame. Forward it without a second UI echo.
    if (result?.confirmed) notifySync(result.confirmed.channel, [result.confirmed]);
    if (result && !result.recalled && (result.added || m.path.length)) relay.incoming(m, fromId, { echo: result.added });
    return result?.storage;
  }

  async function handleChatAtAi(m, aiCfg) {
    const newsArr = shouldAttachNews(m.text) ? (aiFeedBuf.get(m.channel) || []) : [];
    const messages = buildAiMessages(m.text, newsArr);
    try {
      let content;
      if (aiCfg.complete) {
        content = await aiCfg.complete(messages);
        if (typeof content !== "string") content = String(content);
      } else {
        content = await callOpenAIComplete(aiCfg, aiCfg.apiKey, messages);
      }
      const reply = {
        type: "broadcast", kind: "ai-reply", src: self.id, channel: m.channel, id: makeId(self.id),
        text: truncateText(content, MAX_TEXT), prompt: m.text, reqId: m.reqId, nick: "AI",
        ts: Date.now(), ttl: TTL_DEFAULT, path: [],
      };
      relay.incoming(reply);
    } catch (err) {
      console.log(`[ai] 调用失败: ${err && (err.message || err)}`);
      const fallback = {
        type: "broadcast", kind: "ai-reply", src: self.id, channel: m.channel, id: makeId(self.id),
        text: `AI 暂时不可用：${err && err.message ? err.message : "未知错误"}`, prompt: m.text,
        reqId: m.reqId, nick: "AI", ts: Date.now(), ttl: TTL_DEFAULT, path: [],
      };
      relay.incoming(fallback);
    }
  }

  const addFeed = (m) => {
    if (typeof m.channel !== "string" || typeof m.topic !== "string") return false;
    const key = `${m.feedType}:${m.topic}`;
    let s = feedState.get(m.channel);
    if (!s) { s = new Set(); feedState.set(m.channel, s); }
    const fresh = !s.has(key);
    s.add(key);
    return fresh; // 该频道首次出现该订阅 → 需即时补推当前批次，避免后来订阅者被内容去重饿死
  };
  const removeFeed = (m) => {
    if (typeof m.channel !== "string" || typeof m.topic !== "string") return;
    const key = `${m.feedType}:${m.topic}`;
    const s = feedState.get(m.channel);
    if (s) { s.delete(key); if (s.size === 0) feedState.delete(m.channel); }
  };

  let mockN = 0;
  const mockNewsSource = async () => [{ title: `模拟新闻 ${++mockN}`, link: "https://example.com/n" + mockN, desc: `这是模拟新闻 ${mockN} 的内容摘要，用于本地无网演示可点击展开阅读的正文。`, pubDate: Date.now() }];
  const mockStockSource = async () => ({ price: 100 + mockN, chg: 1, pct: 1, ts: Date.now() });
  function stripHtml(s) { return String(s).replace(/<[^>]+>/g, "").trim(); }
  // 代理：优先读环境变量 FEED_PROXY（user:pass@host:port 或 host:port），其次 cfg.feed.proxy。
  // 公司 MC 网关为 TLS 中间人，需关闭远端证书严格校验（仅在使用代理时）。
  let feedProxyAgent = null;
  function buildFeedProxyAgent() {
    const raw = (process.env.FEED_PROXY || (cfg.feed && cfg.feed.proxy) || "").trim();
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
    try { return new ProxyAgent(opts); } catch (e) { console.log(`[feed] 代理初始化失败: ${e.message}`); return null; }
  }
  async function feedFetch(url, init) {
    if (!feedProxyAgent) feedProxyAgent = buildFeedProxyAgent();
    if (feedProxyAgent) return fetch(url, Object.assign({}, init, { dispatcher: feedProxyAgent }));
    return fetch(url, init);
  }
  function decodeText(buf) {
    try {
      const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(buf);
      if (!utf8.includes("\uFFFD")) return utf8;
      const gbk = new TextDecoder("gbk").decode(buf);
      return gbk.includes("\uFFFD") ? utf8 : gbk;
    } catch { return buf.toString("utf-8"); }
  }
  // 通用 JSONP-free 列表页抓取：newsUrl 为文章页/RSS 源，newsParser 决定解析方式。
  //   csdn（默认）：CSDN 首页格式，按 article/details 链接 + h4 标题解析；
  //   rss：标准 RSS/XML，按 <item> 抽 title/link。
  // 去重取前 N 条，失败回退空数组。
  async function fetchParseNews(u, parser, topic) {
    const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
    try {
      console.log(`[feed] 抓取新闻源: parser=${parser} url=${u} topic=${topic}`);
      const extraHeaders = parser === "jin10" ? { "x-app-id": "bVBF4FyRTn5NJF5n", "x-version": "1.0.0", "Accept": "application/json" } : {};
      const res = await feedFetch(u, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": UA, ...extraHeaders } });
      if (!res.ok) { console.log(`[feed] 新闻源 HTTP ${res.status}，返回空`); return []; }
      const buf = Buffer.from(await res.arrayBuffer());
      const text = decodeText(buf);
      console.log(`[feed] 新闻源已返回 ${buf.length} 字节`);
      const items = [];
      const seen = new Set();
      const MAX = 15;
      if (parser === "rss") {
        const itemRe = /<item>[\s\S]*?<\/item>/g;
        const tRe = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/;
        const lRe = /<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/;
        const dRe = /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i;
        const pubDateRe = /<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i;
        let m;
        while ((m = itemRe.exec(text)) && items.length < MAX) {
          const t = tRe.exec(m[0]);
          const l = lRe.exec(m[0]);
          if (t && l) {
            const dd = dRe.exec(m[0]);
            const desc = dd ? sanitizeFeedNewsHtml(decodeHtmlEntities(dd[1])).replace(/\s+/g, " ").trim() : "";
            const pm = pubDateRe.exec(m[0]);
            const rawPub = pm ? decodeHtmlEntities(pm[1]).trim() : "";
            const pubDate = rawPub ? Date.parse(rawPub) : NaN;
            items.push({ title: stripHtml(decodeHtmlEntities(t[1])), link: stripHtml(decodeHtmlEntities(l[1])) || "", desc, hash: "", pubDate });
          }
        }
        console.log(`[feed] rss 解析出 ${items.length} 条`);
        return items;
      }
      // jin10 快讯：flash-api JSON（data[]，VIP 锁定项跳过）
      if (parser === "jin10") {
        let j = null;
        try { j = JSON.parse(text); } catch { console.log("[feed] jin10 返回非 JSON"); return []; }
        const list = Array.isArray(j.data) ? j.data : [];
        for (const it of list) {
          if (items.length >= MAX) break;
          const d = it && it.data;
          if (!d || d.lock) continue; // VIP 锁定快讯跳过
          const rawHtml = String(d.content || "");
          const body = stripHtml(rawHtml).replace(/\s+/g, " ").trim(); // 纯文本正文（用于拆标题）
          if (!body) continue;
          // 标题：优先 data.title（页面 right-common-title，多为金十整理汇总标题）；
          // 否则取正文开头的【头条】片段作为标题，其余作为正文。
          let head = stripHtml(String(d.title || "")).replace(/\s+/g, " ").trim();
          let desc = sanitizeFeedNewsHtml(rawHtml).replace(/\s+/g, " ").trim(); // 正文保留链接/图片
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
            title: head,
            desc,
            link: it && it.id ? "https://flash.jin10.com/detail/" + it.id : "",
            hash: "",
            pubDate: timeText ? Date.parse(timeText.replace(" ", "T")) : Date.now(),
          });
        }
        console.log(`[feed] jin10 解析出 ${items.length} 条`);
        return items;
      }
      // csdn 风格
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
      console.log(`[feed] csdn 解析出 ${items.length} 条`);
      return items;
    } catch (err) { console.log(`[feed] 抓取/解析失败: ${err && (err.message || err)}`); return []; }
  }
  async function fetchRssNews(topic) {
    const u = (cfg.feed && cfg.feed.newsUrl) || "https://blog.csdn.net/";
    const parser = (cfg.feed && cfg.feed.newsParser) || "csdn";
    return fetchParseNews(u, parser, topic);
  }
  // 免费行情源：新浪美股实时（公开端点，失败回退 null）
  async function defaultStockSource(t) {
    try {
      // 兼容纯6位代码（自动补交易所前缀）与已带前缀的 sh/sz 形式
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
  const defaultNewsSource = fetchRssNews;
  const sourceNews = cfg.feed && cfg.feed.mockSources ? mockNewsSource
    : (cfg.feed && cfg.feed.sourceNews ? cfg.feed.sourceNews : defaultNewsSource);
  const sourceStock = cfg.feed && cfg.feed.mockSources ? mockStockSource
    : (cfg.feed && cfg.feed.sourceStock ? cfg.feed.sourceStock : defaultStockSource);

  const proxyRaw = ((process.env.FEED_PROXY || "").trim() || (cfg.feed && cfg.feed.proxy || "")).trim();
  if (cfg.feed && cfg.feed.gateway && !cfg.feed.mockSources && !proxyRaw) {
    console.log("[feed] 注意：本节点为真实源网关却未配置代理（FEED_PROXY 未设置）。若机器无法直连外网，真实源抓取将返回 0 条。可用：FEED_PROXY='user:pass@host:port' node src/node.js …");
  }

  async function feedGateway(freshChannel) {
    if (!cfg.feed || !cfg.feed.gateway) return;
    // 某频道刚新增订阅（freshChannel）：清空该频道内容去重，使当前批次重新推送给新订阅者，
    // 否则后来加入者因旧批次 hash 已被缓存而收不到任何新闻（“后加入的不推送”）。
    if (typeof freshChannel === "string" && freshChannel) seenFeed.delete(freshChannel);
    let nSubs = 0;
    for (const s of feedState.values()) nSubs += s.size;
    if (nSubs > 0) console.log(`[feed] 网关周期：${feedState.size} 个频道 / ${nSubs} 个订阅`);
    for (const [channel, subs] of feedState) {
      for (const key of subs) {
        const sep = key.indexOf(":");
        const type = key.slice(0, sep);
        const topic = key.slice(sep + 1);
        if (type === "news") {
          const ov = channelFeeds.get(channel);
          let items;
          if (!cfg.feed.mockSources && ov && typeof ov.newsUrl === "string" && ov.newsUrl.trim()) {
            // 该频道自定义了新闻源（URL+解析方式），用覆盖源而非节点全局默认
            items = await Promise.resolve(fetchParseNews(ov.newsUrl.trim(), (ov.newsParser || "rss"), topic)).catch(() => []);
          } else {
            items = await Promise.resolve(sourceNews(topic)).catch(() => []);
          }
          console.log(`[feed] news topic=${topic} channel=${channel} 拉取返回 ${items.length} 条`);
          for (const it of items || []) {
            if (!it || typeof it.title !== "string" || it.title.length === 0) continue;
            const hash = typeof it.hash === "string" && it.hash ? it.hash : sha256(Buffer.from(it.title + "|" + it.link));
            let chSeen = seenFeed.get(channel);
            if (!chSeen) { chSeen = new Set(); seenFeed.set(channel, chSeen); }
            if (chSeen.has(hash)) { console.log(`[feed] 已去重跳过: ${it.title.length > 24 ? it.title.slice(0, 24) + "…" : it.title}`); continue; }
            chSeen.add(hash);
            const frame = { type: "broadcast", kind: "feed-news", channel, topic, item: { title: it.title, link: it.link, pubDate: it.pubDate, hash, desc: typeof it.desc === "string" ? it.desc : "" }, id: makeId(self.id), src: self.id, ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
            relay.incoming(frame);
            console.log(`[feed] 已广播 feed-news channel=${channel} title=${it.title.length > 30 ? it.title.slice(0, 30) + "…" : it.title}`);
          }
        } else {
          if (!isTradingTime()) continue; // 非交易日/交易时段不拉取、不广播行情
          const q = await Promise.resolve(sourceStock(topic)).catch(() => null);
          if (q && Number.isInteger(q.ts) && Number.isFinite(q.price)) {
            const frame = { type: "broadcast", kind: "feed-quote", channel, ticker: topic, quote: { price: q.price, chg: q.chg, pct: q.pct, ts: q.ts }, id: makeId(self.id), src: self.id, ts: Date.now(), ttl: TTL_DEFAULT, path: [] };
            relay.incoming(frame);
            console.log(`[feed] 已广播 feed-quote channel=${channel} ticker=${topic} price=${q.price}`);
          } else {
            console.log(`[feed] 行情 topic=${topic} 返回 ${q ? "无效" : "null"}（离线或源不可用）`);
          }
        }
      }
    }
  }

  function startFeedTimer() {
    if (!cfg.feed || !cfg.feed.gateway) return;
    const iv = (cfg.feed.newsIntervalMs || 30000);
    feedTimer = setInterval(() => { feedGateway(); }, iv);
    feedTimer.unref?.();
  }
  let feedTimer = null;

  function connectPeer(n) {
    const state = { stopped: false, timer: null, sock: null };
    peerSockets.set(n.id, state);
    // 节点间 P2P 走 wss:// 还是 ws://：优先看该 peer 自身 tls 标志；TLS_PEERS=1 时强制全部走 wss（用于全员启用 TLS 的网络）。
    const peerTls = forcePeerTls || n.tls === true;
    const warnHandshake = (err) => {
      const code = (err && err.code) || (err && err.message) || "error";
      if (state.warnCode === code) return;
      state.warnCode = code;
      console.warn(`[tls] 对端 ${n.id} (${n.host}:${n.port}) wss 握手失败: ${code}；仅重试，不回退明文`);
    };
    const connect = () => {
      if (state.stopped) return;
      const sock = peerTls
        ? new WebSocket(`wss://${n.host}:${n.port}`, peerOptions)
        : new WebSocket(`ws://${n.host}:${n.port}`);
      state.sock = sock;
      sock.on('upgrade', res => { state.modern = res.headers['x-lan-history'] === '2'; });
      sock.onopen = () => {
        state.warnCode = null;
        broadcastVersion();
        if (!state.modern) return beginSync(n.id, state);
        state.challenge = randomBytes(16).toString('hex');
        sendDirectPeer(n, { type: 'history-v2', src: self.id, op: 'hello', challenge: state.challenge });
        for (const ws of wss.clients) if (ws._syncHello?.src === n.id) {
          sendDirectPeer(n, { type: 'history-v2', src: self.id, op: 'ready', challenge: ws._syncHello.challenge });
        }
      };
      sock.onmessage = (event) => {
        const m = decode(event.data);
        if (!m) return;
        if (handleSensitivePeer(sock, m)) return;
        if (!state.modern && state.sock === sock && m.src === n.id && (isValidHistorySyncRequestBroadcast(m) || isValidHistorySyncReplyBroadcast(m))) return state.sync?.receive(m);
        if (m.kind === 'recall') return isValidRecallBroadcast(m) && acceptRecall(m, n.id);
        if (m.kind === "ident") {
          if (isValidIdentBroadcast(m) && isFreshIdent(m) && identity.verify(m.pub, m.src + "|" + m.pub, m.sig)) relay.incoming(m, n.id);
          return;
        }
        if (m.kind === undefined && isValidBroadcast(m)) return acceptChat(m, n.id);
        if (isValidCountBroadcast(m) || isValidRenameBroadcast(m) || isValidPresenceBroadcast(m) || isValidFileMetaBroadcast(m) || isValidFilePartBroadcast(m) || isValidFileRequestBroadcast(m) || isValidFileCancelBroadcast(m) || isValidReadBroadcast(m) || isValidChannelAnnounceBroadcast(m) || isValidChannelInterestBroadcast(m) || isValidVersionUpdateBroadcast(m)) relay.incoming(m, n.id);
      };
      const retry = () => {
        state.sync?.close();
        state.sync = state.incoming = state.challenge = null;
        if (state.stopped) return;
        state.timer = setTimeout(connect, 300);
      };
      sock.onerror = (err) => { if (peerTls) warnHandshake(err); };
      sock.onclose = retry;
    };
    connect();
  }

  neighbors.forEach((n) => connectPeer(n));

  const root = resolve(publicDir);
  const discovery = discoveryEnabled && createDiscovery({
    nodeId: self.id,
    nick: cliNick || (browserSockets.size ? [...browserSockets.keys()][0] : "聊天室"),
    port: self.port,
    tls: !!tlsOpts, // 本节点自身是否启用 TLS，随组播 announce 广播，让自动发现的节点决定用 wss 还是 ws 连回
    onPeer: ({ nodeId, host, port, tls }) => {
      if (nodeId === self.id) return;
      if (neighbors.some((p) => p.id === nodeId)) return;
      neighbors.push({ id: nodeId, host, port, tls });
      connectPeer({ id: nodeId, host, port, tls });
    },
  });

  const handler = (req, res) => {
    const url = (req.url === "/" ? "/index.html" : req.url).split("?")[0];

    if (url.startsWith("/file/")) {
      const fileId = url.slice("/file/".length);
      const found = isSafeFileId(fileId) && fileStore.read(fileId);
      if (!found) { res.writeHead(404); res.end("Not found"); return; }
      const meta = found.meta || {};
      res.writeHead(200, { "Content-Type": meta.mime || "application/octet-stream", "Content-Length": found.buffer.length, "Content-Disposition": `attachment; filename="${encodeURIComponent(meta.name || fileId)}"` });
      res.end(found.buffer);
      return;
    }

    if (url.startsWith("/share/")) {
      const shareRoot = resolve(shareDir);
      const rel = url.slice("/share/".length);
      const f = resolve(join(shareRoot, rel));
      if (f !== shareRoot && !f.startsWith(shareRoot + sep)) { res.writeHead(403); res.end("Forbidden"); return; }
      const e = extname(f);
      if (e === "") { res.writeHead(404); res.end("Not found"); return; }
      createReadStream(f)
        .on("error", () => { res.writeHead(404); res.end("Not found"); })
        .once("open", () => { res.writeHead(200, { "Content-Type": MIME[e] || "application/octet-stream" }); })
        .pipe(res);
      return;
    }

    const file = resolve(join(root, url));
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403); res.end("Forbidden"); return;
    }
    const ext = extname(file);
    if (ext === "") { res.writeHead(404); res.end("Not found"); return; }
    createReadStream(file)
      .on("error", () => { res.writeHead(404); res.end("Not found"); })
      .once("open", () => { res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" }); })
      .pipe(res);
  };
  const server = tlsOpts ? createHttpsServer(tlsOpts, handler) : createHttpServer(handler);

  const wss = new WebSocketServer({ server, maxPayload: 2 * 1024 * 1024 });
  wss.on('headers', headers => headers.push('X-LAN-History: 2'));
  wss.on("connection", (ws) => {
    ws._key = null;
    ws._challenge = randomBytes(16).toString("hex");
    ws._helloUsed = false;
    sendBrowser(ws, { type: "challenge", challenge: ws._challenge });
    ws.on("message", (raw) => {
      if (ws.readyState !== WebSocket.OPEN || (ws._key && browserSockets.get(ws._key) !== ws)) return;
      const m = decode(raw);
      if (!m) return;
      if (m.type === 'hello' && (ws._helloUsed || ws._syncHello)) return ws.close(4403, 'unauthorized');

      if (m.kind === "ident") {
        if (isValidIdentBroadcast(m) && isFreshIdent(m) && identity.verify(m.pub, m.src + "|" + m.pub, m.sig)) relay.incoming(m);
        return;
      }

      if (m.type === 'history-v2') return syncFrame(ws, m);
      // Legacy replies have no correlation token. Only the socket we dialed can supply one.
      if (m.kind === 'history-sync-reply') return;
      if (m.kind === 'history-sync-request') {
        const st = peerSockets.get(m.src);
        if (!ws._key && st && !st.modern) st.sync?.receive(m);
        return;
      }
      if (m.kind === 'recall') return isValidRecallBroadcast(m) && acceptRecall(m, m.src);

      const peerFromId = typeof m.src === "string" && m.src ? m.src : undefined;
      if (ws._syncHello && handleSensitivePeer(ws, m)) return;
      const peerChat = m.kind === undefined && isValidBroadcast(m);
      const peerFile = m.type === 'broadcast' && !ws._key && ['file-meta','file-part','file-request','file-cancel'].includes(m.kind);
      if (peerChat || peerFile || isValidRenameBroadcast(m) || isValidChannelAnnounceBroadcast(m) || isValidChannelInterestBroadcast(m)) {
        const st = peerSockets.get(ws._syncHello?.src);
        if (st?.incoming !== ws || st.stopped || st.sock.readyState !== WebSocket.OPEN) return;
        if (peerChat) return acceptChat(m, ws._syncHello.src);
        if (peerFile) {
          if (isValidFilePartBroadcast(m)) return absorbPart(m.fileId, m.idx, m.payload, m.hash);
          if (!isValidFileMetaBroadcast(m) && !isValidFileRequestBroadcast(m) && !isValidFileCancelBroadcast(m)) return;
        }
        return relay.incoming(m, peerFromId);
      }
      if (isValidCountBroadcast(m) || isValidPresenceBroadcast(m) || isValidReadBroadcast(m) || isValidVersionUpdateBroadcast(m)) { relay.incoming(m, peerFromId); return; }

      if (m.type === "channel-feeds-set") {
        if (!access.allow(m.type, ws._verifiedPub)) return allowDenied(ws, m.type, { id: m.id, channel: m.channel });
        if (typeof m.channel === "string" && m.channel && typeof m.newsUrl === "string" && m.newsUrl.trim()) {
          channelFeeds.set(m.channel, { newsUrl: m.newsUrl.trim(), newsParser: ((p) => p === "csdn" || p === "jin10" ? p : "rss")(m.newsParser) });
          sendBrowser(ws, { type: "feed-config-ack", id: m.id, channel: m.channel, ok: true });
        } else {
          sendBrowser(ws, { type: "feed-config-ack", id: m.id, channel: m.channel, ok: false, error: "无效的 URL/频道" });
        }
        return;
      }
      if (m.type === "channel-feeds-reset") {
        if (!access.allow(m.type, ws._verifiedPub)) return allowDenied(ws, m.type, { id: m.id, channel: m.channel });
        if (typeof m.channel === "string") channelFeeds.delete(m.channel);
        sendBrowser(ws, { type: "feed-config-ack", id: m.id, channel: m.channel, ok: true, reset: true });
        return;
      }
      if (m.type === "feed-probe") {
        const reply = result => sendBrowser(ws, { type: "feed-probe-result", id: m.id, channel: m.channel, ...result });
        if (!access.allow(m.type, ws._verifiedPub)) return allowDenied(ws, m.type, { id: m.id, channel: m.channel });
        const url = typeof m.newsUrl === "string" ? m.newsUrl.trim() : "";
        const parser = ((p) => p === "csdn" || p === "jin10" ? p : "rss")(m.newsParser);
        (async () => {
          if (!url) { reply({ ok: false, error: "缺少新闻源 URL" }); return; }
          if (!cfg.feed?.gateway) { reply({ ok: false, error: "测试解析需要开启真实源网关" }); return; }
          if (cfg.feed.mockSources) { reply({ ok: false, error: "模拟源模式不抓取外部源，测试解析需要开启真实源网关" }); return; }
          try {
            const items = await fetchParseNews(url, parser, "probe");
            reply({ ok: true, count: items.length, titles: items.slice(0, 5).map((i) => i.title) });
          } catch (e) {
            reply({ ok: false, error: (e && e.message) || String(e) });
          }
        })();
        return;
      }

      if (m.type === "recall") {
        if (typeof m.msgId !== "string" || m.msgId.length === 0) return;
        if (!isValidChannel(m.channel)) return;
        if (!Number.isInteger(m.ts)) return;
        if (m.ts < Date.now() - RECALL_MAX_AGE_MS) return;
        const claim = m.clientId;
        // 只能撤回自己声明的 clientId 所发消息，且帧需由本连接私钥签名——防止借他人 clientId 冒名撤回。
        if (!ws._key || claim !== ws._key) return;
        // 身份签名校验：撤回者必须持有本连接 hello 时绑定的私钥，且签名覆盖 clientId/msgId 等字段，
        // 防止用他人 clientId 冒名撤回。
        if (!ws._verifiedPub || m.pub !== ws._verifiedPub) return;
        const recall = { type: "broadcast", kind: "recall", id: makeId(self.id), src: self.id,
          clientId: m.clientId, msgId: m.msgId, channel: m.channel, ts: m.ts, ttl: TTL_DEFAULT,
          pub: m.pub, sig: m.sig, path: [] };
        acceptRecall(recall);
      } else if (m.type === "chat") {
        if (m.channel !== undefined && m.channel !== ws._channel) return;
        if (typeof m.sig !== "string" || !m.sig) return;
        const chat = { ...m, id: m.id || `legacy:${sha256(m.sig)}` };
        if (isValidChat(chat)) {
          // 只能以自己签名 hello 时声明的 clientId 发送，且帧需由本连接私钥签名——防止借他人 clientId 冒名发言。
          if (!ws._claimedId || chat.clientId !== ws._claimedId) return;
          const canon = ["chat", String(chat.channel || ""), String(chat.clientId || ""), String(chat.nick || ""), String(chat.text || ""), String(chat.ts || 0), String(m.id || "")];
          if (!m.pub || !m.sig || !ws._pub || m.pub !== ws._pub || !identity.verify(m.pub, canon.join("|"), m.sig)) return;
          // An old client may omit the channel. Never rebind an accepted ID on replay.
          if (m.channel === undefined && history.list().some(row => row.id === chat.id)) return;
          const p = { type: "broadcast", id: chat.id, clientId: chat.clientId, nick: chat.nick, text: chat.text, ts: chat.ts, channel: ws._channel || DEFAULT_CHANNEL, pub: ws._pub, ttl: TTL_DEFAULT, path: [] };
          const quote = browserQuote(chat.quote);
          if (quote) p.quote = quote;
          const storage = acceptChat(p);
          if (!storage) return;
          sentLocalMsg.add(chat.id);
          if (m.id && m.channel) sendBrowser(ws, { type: "chat-ack", channel: p.channel, id: p.id, clientId: p.clientId, storage });
        }
      } else if (m.type === "hello") {
        const clientId = typeof m.clientId === "string" ? m.clientId : "";
        const browserNick = m.nick && typeof m.nick === "string" ? m.nick : "匿名";
        const effectiveNick = cliNick || browserNick;
        // 会话认证：客户端用持久 Ed25519 私钥对 clientId|nick|pub 签名，此处校验，把浏览器身份绑定到 ws._pub。
        // 校验失败即拒绝连接——防止用他人 clientId 冒名。
        const pub = m.pub && typeof m.pub === "string" ? m.pub : "";
        const sig = m.sig && typeof m.sig === "string" ? m.sig : "";
        const legacy = m.challenge === undefined;
        const reject = () => { try { ws.close(4403, "unauthorized"); } catch {} };
        if (!clientId || !isValidIdentityPub(pub) || !sig) return reject();
        const old = browserSockets.get(clientId);
        if (legacy && (cfg.allowLegacyHello !== true || old?._verifiedPub)) return reject();
        try {
          if (legacy) {
            if (!identity.verify(pub, ['hello', clientId, browserNick, pub].join('|'), sig) || !bindings.allowsLegacy(clientId)) return reject();
          } else {
            if (!ws._challenge || m.challenge !== ws._challenge || !bindings.check(clientId, pub, m.challenge, sig, browserNick).ok) return reject();
            ws._verifiedPub = pub;
          }
        } catch { return reject(); }
        ws._helloUsed = true;
        ws._challenge = null;
        ws._pub = pub;
        ws._claimedId = clientId;
        ws._nick = effectiveNick;
        ws._key = clientId;
        browserSockets.set(clientId, ws);
        if (old && old !== ws) { try { old.close(); } catch {} }
        if (clientId) nickMap.set(clientId, effectiveNick);
        ws._channel = DEFAULT_CHANNEL;
        if (m.skipHistory !== true) recentHistory(ws, m.requestId);
        sendBrowser(ws, { type: "channels", list: [...knownChannels] });
        if (cliNick) sendBrowser(ws, { type: "nick", nick: cliNick });
        broadcastCount();
        pushOnline();
        broadcastPresence();
        pushUsers();
        broadcastVersion();
        if (localVersion.build > ownVersion.build && localVersion.url) {
          sendBrowser(ws, { type: "version", build: localVersion.build, zip: localVersion.zip, url: localVersion.url });
        }
      } else if (m.type === 'history-page') {
        // An old ID that fitted in a history frame remains usable even if new sends reject it.
        if (ws._key && ws._channel === m.channel && isValidChannel(m.channel) && Number.isSafeInteger(m.requestId)) {
          recentHistory(ws, m.requestId, m.before);
        }
      } else if (m.type === "switch_channel") {
        if (ws._key && isValidChannel(m.channel)) {
          ws._channel = m.channel;
          broadcastInterest();
          recentHistory(ws, m.requestId);
          sendBrowser(ws, { type: "channels", list: [...knownChannels] });
          if (ws._key) syncHistoryFromNeighbor(m.channel);
        }
      } else if (m.type === "new_channel") {
        if (!ws._verifiedPub) return allowDenied(ws, m.type, {channel:m.channel});
        if (ws._key && isValidChannel(m.channel) && !localChannels.has(m.channel)) {
          localChannels.add(m.channel);
          syncHistoryFromNeighbor(m.channel);
          broadcastInterest();
          relay.incoming({ type: "broadcast", kind: "channel-announce", channel: m.channel, src: self.id, id: makeId(self.id), ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
        }
      } else if (m.type === "rename") {
        if (typeof m.clientId === "string" && m.clientId && typeof m.nick === "string" && m.nick) {
          // 身份签名校验：改名者须持有本连接 hello 绑定的私钥，且只能改自己在签名 hello 时声明的 clientId
          //（防止用一个身份去改他人 clientId 的昵称）。
          if (!ws._claimedId || m.clientId !== ws._claimedId) return;
          const nnCanon = ["rename", String(m.clientId || ""), String(m.nick || "")];
          if (!m.pub || !m.sig || !ws._pub || m.pub !== ws._pub || !identity.verify(m.pub, nnCanon.join("|"), m.sig)) return;
          ws._nick = m.nick;
          nickMap.set(m.clientId, m.nick);
          broadcastRename(m.clientId, m.nick);
          broadcastPresence();
          pushUsers();
        }
      } else if (m.type === "favorite_add" || m.type === "favorite_remove" || m.type === "favorite_list") {
        const pub = ws._verifiedPub;
        if (!isValidIdentityPub(pub)) return;
        const reply = (ok, error) => sendBrowser(ws, {
          type: "favorites",
          ok,
          ...(error ? { error } : {}),
          locked: favorites.locked,
          encrypted: favorites.encrypted,
          list: favorites.locked ? [] : favorites.list(pub),
        });
        if (favorites.locked) { reply(false, "locked"); return; }
        try {
          if (m.type === "favorite_add") {
            if (!favorites.add(pub, m.msg, { idempotent: true })) return reply(false, 'invalid');
            reply(true);
          } else if (m.type === "favorite_remove") {
            if (!favorites.remove(pub, m.id, { idempotent: true })) return reply(false, 'invalid');
            reply(true);
          } else {
            reply(true);
          }
        } catch (e) {
          reply(false, e && e.message === "favorites-locked" ? "locked" : "error");
        }
      } else if (m.type === "channel-delete-propose") {
        if (!access.allow(m.type, ws._verifiedPub)) return allowDenied(ws, m.type, { channel: m.channel });
        if (isValidChannel(m.channel) && m.channel !== DEFAULT_CHANNEL) {
          const voters = [self.id, ...relay.channelSubscribers(m.channel)].filter((v, i, a) => a.indexOf(v) === i);
          const reqId = makeId(self.id);
          relay.incoming({ type: "broadcast", kind: "channel-delete-propose", id: reqId, src: self.id, channel: m.channel, voters, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
        }
      } else if (m.type === "channel-delete-agree") {
        if (!access.allow(m.type, ws._verifiedPub)) return allowDenied(ws, m.type, { channel: m.channel, reqId: m.reqId });
        if (isValidChannel(m.channel) && m.channel !== DEFAULT_CHANNEL && typeof m.reqId === "string") {
          const p = pendingDeletes.get(m.reqId);
          if (p && p.voters.has(self.id)) relay.incoming({ type: "broadcast", kind: "channel-delete-agree", id: makeId(self.id), src: self.id, channel: m.channel, reqId: m.reqId, ts: Date.now(), ttl: TTL_DEFAULT, path: [] });
        }
      } else if (m.type === 'broadcast' && ['file-meta','file-part','file-cancel'].includes(m.kind)) {
        if (!ws._verifiedPub || !isSafeFileId(m.fileId) || (m.clientId !== undefined && m.clientId !== ws._key) ||
            (m.channel !== undefined && m.channel !== ws._channel)) return;
        const active = sourceChunks.get(m.fileId);
        if (active?.chunks && (active.owner !== ws._key || active.channel !== ws._channel)) return;
        if (m.kind === 'file-meta') {
          if (m.clientId !== ws._key || !Number.isInteger(m.size) || m.size < 0) return;
          if (m.size > MAX_FILE_SIZE) return sendBrowser(ws, { type: 'file_error', fileId: m.fileId, message: '文件超过 50MB，已拒绝' });
          relay.incoming({ ...m, src:self.id, path:[], clientId:ws._key, srcNick:ws._nick, channel:ws._channel });
          const transfer = sourceChunks.get(m.fileId);
          if (transfer?.chunks) transfer.owner = ws._key;
          return;
        }
        if (active?.owner !== ws._key) return;
        if (m.kind === 'file-part') return absorbPart(m.fileId, m.idx, m.payload, m.hash);
        if (isValidFileCancelBroadcast(m)) relay.incoming({ ...m, src:self.id, path:[] });
        return;
      } else if (isValidChatAtAiBroadcast(m) || isValidFeedSubscribeBroadcast(m) || isValidFeedUnsubscribeBroadcast(m)) {
        const gateway = access.allow(m.kind, ws._verifiedPub);
        if (!ws._verifiedPub || (!gateway && (m.kind === 'chat-at-ai' || (cfg.feed?.gateway && !mockSources)))) {
          return allowDenied(ws, m.kind, {id:m.id, channel:m.channel, reqId:m.reqId});
        }
        // Browser src is a client ID, never a node credential.
        m.src = self.id;
        m.path = [];
        if (m.kind === 'chat-at-ai') {
          m.nick = ws._nick;
          return relay.incoming(m);
        }
        const feed = { type: m.kind === 'feed-subscribe' ? 'feed-subscribed' : 'feed-unsubscribed',
          id: m.id, channel: m.channel, feedType: m.feedType, topic: m.topic };
        // 登记该浏览器对 (channel, topic) 的订阅，供 onFeedForwarded 按订阅匹配投递（而非仅按当前频道）
        if (!ws._feeds) ws._feeds = new Map();
        let perChannel = ws._feeds.get(m.channel);
        if (!perChannel) { perChannel = new Set(); ws._feeds.set(m.channel, perChannel); }
        if (m.kind === "feed-subscribe") perChannel.add(m.topic);
        else { perChannel.delete(m.topic); if (perChannel.size === 0) ws._feeds.delete(m.channel); }
        let fresh = false;
        if (m.kind === "feed-subscribe") {
          fresh = addFeed(m);
          if (fresh) seenFeed.delete(m.channel);
        } else removeFeed(m);
        sendBrowser(ws, feed);
        // Local-only subscriptions must not trigger a remote gateway fetch.
        if (gateway) relay.incoming(m);
        if (fresh) feedGateway(m.channel);
        return;
      }
    });
    function unregister() {
      ws._challenge = null;
      for (const st of peerSockets.values()) if (st.incoming === ws) {
        st.sync?.close();
        st.incoming = null;
        st.sync = null;
      }
      if (browserSockets.get(ws._key) === ws) browserSockets.delete(ws._key);
    }
    ws.on("close", unregister);
    ws.on("error", unregister);
  });

  const countTimer = setInterval(() => {
    broadcastIdent();
    broadcastCount();
    pushOnline();
    broadcastPresence();
    pushUsers();
    broadcastInterest();
    dispatcher.pollMissing();
    sweepPulls();
  }, COUNT_INTERVAL_MS);

  cleanupFiles();
  for (const id of fileStore.pendingHistory(self.id)) {
    const saved = isSafeFileId(id) && fileStore.read(id);
    if (saved) retryPublication(saved.meta);
  }
  const cleanupTimer = setInterval(cleanupFiles, FILE_TTL_MS);

  startFeedTimer();

  return new Promise((resolve) => {
    server.listen(self.port, listenHost, () => {
      broadcastVersion();
      const versionTimer = setInterval(broadcastVersion, 3 * 60 * 1000);
      versionTimer.unref && versionTimer.unref();
      resolve({
        id: self.id,
        port: self.port,
        protocol: tlsOpts ? "https" : "http",
        history,
        close() {
          clearInterval(countTimer);
          clearInterval(cleanupTimer);
          clearInterval(versionTimer);
          if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
          for (const ws of browserSockets.values()) { try { ws.close(); } catch {} }
          browserSockets.clear();
          for (const st of peerSockets.values()) {
            try {
              st.stopped = true;
              st.sync?.close();
              if (st.timer) clearTimeout(st.timer);
              if (st.sock && st.sock.readyState === WebSocket.OPEN) st.sock.close();
            } catch {}
          }
          peerSockets.clear();
          try { if (discovery) discovery.close(); } catch {}
          for (const ws of wss.clients) { try { ws.close(); } catch {} }
          try { wss.close(); } catch {}
          try { server.close(); } catch {}
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
          for (const p of pendingDeletes.values()) if (p.timer) clearTimeout(p.timer);
          pendingDeletes.clear();
        },
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const cli = parseCliArgs(process.argv);
    const cfg = loadConfig(cli.config, cli.id);
    const { id, port, protocol } = await startNode({ cfg });
    console.log(`[node] ${id} 已启动，监听 ${protocol}://127.0.0.1:${port}`);
  } catch (e) {
    console.error("[node] 启动失败：", String(e && e.message || e));
    process.exit(1);
  }
}
