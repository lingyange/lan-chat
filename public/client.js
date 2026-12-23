const { DEFAULT_CHANNEL, isValidChannel } = globalThis.LanChatProtocol;
const $ = (s) => document.querySelector(s);

function safeHref(url) {
  if (typeof url !== "string") return "";
  try {
    const p = new URL(url, location.href);
    return p.protocol === "http:" || p.protocol === "https:" ? p.href : "";
  } catch { return ""; }
}

let nick = localStorage.getItem("p2p_nick") || "";
let myClientId = localStorage.getItem("p2p_client_id");
if (!myClientId) {
  myClientId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  localStorage.setItem("p2p_client_id", myClientId);
}
let nickOverridden = false;

// —— 浏览器持久身份：Ed25519 密钥对（WebCrypto，原生支持），绑定 clientId/nick，防冒名。——
// pub 为 32B 裸公钥，priv 为 64B 裸私钥，均以 base64 存 localStorage；下次回访复用同一身份。
let idPubB64 = localStorage.getItem("p2p_id_pub") || "";
let idPrivRawB64 = localStorage.getItem("p2p_id_priv") || "";
function b64ToBuf(b) { return Uint8Array.from(atob(b), (c) => c.charCodeAt(0)).buffer; }
function bufToB64(buf) {
  const u = new Uint8Array(buf);
  let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s);
}
function encStr(s) { return new TextEncoder().encode(s); }
// 确保账号私有钥可用：优先 WebCrypto Ed25519（Chrome/Firefox 现代版），不支持时回退纯 JS 实现
// （Safari 及旧版 Firefox 不支持 WebCrypto Ed25519，见 public/ed25519.js）。两者产出的 64B 私钥
// 均为 seed||pub 布局，可互用；signFields 按可用签名器派发。
let idPrivKey = null; // WebCrypto CryptoKey（导自 localStorage，仅内存）
let jsPrivBytes = null; // 纯 JS 模式下的 64B 裸私钥（Uint8Array）
let webcryptoEdProbe = null; // 缓存探测结果
// 探测当前浏览器是否支持 WebCrypto Ed25519 的 import/sign。
function probeWebcryptoEd() {
  if (webcryptoEdProbe !== null) return webcryptoEdProbe;
  webcryptoEdProbe = (async () => {
    try {
      if (!crypto || !crypto.subtle || !crypto.subtle.importKey) return false;
      await crypto.subtle.importKey("raw", new Uint8Array(64), { name: "Ed25519" }, false, ["sign"]);
      return true;
    } catch { return false; }
  })();
  return webcryptoEdProbe;
}
async function ensureClientIdentity() {
  const wcEd = await probeWebcryptoEd();
  if (!wcEd && !(window && window.Ed25519)) throw new Error("当前浏览器不支持 Ed25519");
  if (!idPrivRawB64 || !idPubB64) {
    let kp;
    if (wcEd) {
      kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
      idPubB64 = bufToB64(await crypto.subtle.exportKey("raw", kp.publicKey));
      idPrivRawB64 = bufToB64(await crypto.subtle.exportKey("raw", kp.privateKey));
    } else {
      const gen = await window.Ed25519.generate();
      idPubB64 = bufToB64(gen.pub);
      idPrivRawB64 = bufToB64(gen.priv);
    }
    try { localStorage.setItem("p2p_id_pub", idPubB64); localStorage.setItem("p2p_id_priv", idPrivRawB64); } catch {}
  }
  if (wcEd) {
    idPrivKey = await crypto.subtle.importKey("raw", b64ToBuf(idPrivRawB64), { name: "Ed25519" }, false, ["sign"]);
    jsPrivBytes = null;
  } else {
    idPrivKey = null;
    jsPrivBytes = new Uint8Array(b64ToBuf(idPrivRawB64)); // Uint8Array，作为纯 JS 签名私钥
  }
}
// 对给定字段串做 Ed25519 签名，返回 base64；签名内容为固定有序字段，客户端/服务端两侧保持一致。
async function signFields(fields) {
  const data = encStr(Array.isArray(fields) ? fields.join("|") : String(fields));
  let sig;
  if (idPrivKey) sig = await crypto.subtle.sign({ name: "Ed25519" }, idPrivKey, data);
  else sig = await window.Ed25519.sign(jsPrivBytes, data);
  return bufToB64(sig);
}
// 统一为出站帧补充 身份签名(pub+sig)：hello 绑定 clientId|nick|pub；chat/recall/rename 各按其身份字段签名。
// 无法签名时不注入（离线/初始化除外），节点侧会按需校验；返回 Promise<obj> 供 send。
async function signOutbound(m) {
  if (!idPubB64) return m;
  let canon = null;
  if (m.type === "hello") {
    if (ws && ws._challenge) {
      m.challenge = ws._challenge;
      canon = ["hello", String(m.clientId || ""), String(m.nick || ""), idPubB64, String(ws._challenge)];
    } else {
      canon = ["hello", String(m.clientId || ""), String(m.nick || ""), idPubB64];
    }
  }
  else if (m.type === "chat") canon = ["chat", String(m.channel || ""), String(m.clientId || ""), String(m.nick || ""), String(m.text || ""), String(m.ts || 0), String(m.id || "")];
  else if (m.type === "recall") canon = ["recall", String(m.channel || ""), String(m.clientId || ""), String(m.msgId || ""), String(m.ts || 0)];
  else if (m.type === "rename") canon = ["rename", String(m.clientId || ""), String(m.nick || "")];
  if (canon && (idPrivKey || jsPrivBytes)) {
    try { m.pub = idPubB64; m.sig = await signFields(canon); } catch { /* 签名失败则不附加，节点按未认证处理 */ }
  }
  return m;
}

function applyNick(n) {
  if (nickOverridden || !n) return;
  nick = n;
  localStorage.setItem("p2p_nick", nick);
  $("#myNick").textContent = nick;
}

$("#myNick").textContent = nick;

const feedRequestId = () => 'f' + crypto.getRandomValues(new Uint32Array(4)).join('-');
let ws;
const seen = new Set();
const favIds = new Set();
const nickMap = new Map();
const receiptEls = new Map();
const inFlight = new Map();
const cancelledChats = new Set();
const retryMs = 5000;
let windowEnd = 0, remaining = 0;
let retryNeeded = false;
let flushing = false;
let flushAgain = false;
const identBadges = new Map();
let currentChannel = DEFAULT_CHANNEL;
let currentType = "public"; // "public" | "private"：决定同名频道的存储/订阅/数据源归属
const UNREAD_KEY = "p2p_unread_channels";
const unreadChannels = new Map(); // 频道名 -> 未读消息数（持久化到 localStorage；切到该频道阅读后清零）
try { for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem(UNREAD_KEY) || "{}"))) if (v > 0) unreadChannels.set(k, v); } catch {}
function persistUnread() { try { localStorage.setItem(UNREAD_KEY, JSON.stringify(Object.fromEntries(unreadChannels))); } catch {} }
const knownChannels = new Set([DEFAULT_CHANNEL]);
// 纯私人订阅频道：仅本浏览器可见，不进 knownChannels、不广播 new_channel/channel-announce
let privateChannels = new Set();
try { privateChannels = new Set(JSON.parse(localStorage.getItem("p2p_private_channels") || "[]")); } catch {}
function isPrivateChannel(c) { return privateChannels.has(c); }
function persistPrivateChannels() { try { localStorage.setItem("p2p_private_channels", JSON.stringify([...privateChannels])); } catch {} }
// 频道隔离键：公开频道用频道名（沿用历史数据，同名共存互不影响）；私人频道用 priv: 前缀，避免与公共同名数据混杂
function chanKeyFor(type, name) { return type === "private" ? "priv:" + name : name; }
function chanKey() { return chanKeyFor(currentType, currentChannel); }
const feedSubs = new Set(); // 当前频道已订阅的 topic（news 或 stock ticker）
const feedRequests = new Map();
let store = OfflineStore.create();
let online = false;
let view = 0;
let switching = true;
function publicReady() {
  return currentType === "public" && !switching && online && ws?.readyState === WebSocket.OPEN;
}
async function sendSigned(m, pending) {
  const socket = ws, origin = view;
  const frame = await signOutbound(m);
  if (!frame.sig || !frame.pub || !publicReady() || socket !== ws || origin !== view || frame.channel !== currentChannel) return false;
  if (m.type === "chat" && cancelledChats.has(m.id)) return false;
  if (pending && (pending.clearing || inFlight.get(m.id) !== pending)) return false;
  socket.send(JSON.stringify(frame));
  return true;
}

// 现代化提示：自定义模态框（替代 confirm/alert/prompt）+ Toast（替代 alert）
function toast(message, type = "info") {
  const host = $("#toastHost");
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => {
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 260);
  }, 2600);
}
function showModal(opts) {
  const overlay = $("#modalOverlay");
  const modal = $("#modal");
  const onInput = opts.showInput === true;
  $("#modalTitle").textContent = opts.title || "";
  $("#modalMessage").textContent = opts.message || "";
  $("#modalMessage").style.display = opts.message ? "" : "none";
  const input = $("#modalInput");
  input.style.display = onInput ? "" : "none";
  input.value = opts.inputValue != null ? opts.inputValue : "";
  const chipsHost = $("#modalChips");
  chipsHost.textContent = "";
  const chips = opts.chips || [];
  let chipMade = false;
  const ok = $("#modalOk");
  ok.textContent = opts.confirmLabel || "确定";
  ok.style.display = "none";
  const cancel = $("#modalCancel");
  cancel.textContent = opts.cancelLabel || "取消";
  cancel.style.display = "none";
  modal.classList.toggle("danger", opts.danger === true);

  return new Promise((resolve) => {
    let settle;
    const cleanup = () => {
      overlay.classList.add("hidden");
      ok.removeEventListener("click", onOk);
      cancel.removeEventListener("click", onCancel);
      overlay.removeEventListener("mousedown", onOverlay);
      chipsHost.textContent = "";
      document.removeEventListener("keydown", onKey);
    };
    settle = (val) => { cleanup(); resolve(val); };
    function onKey(ev) {
      if (ev.key === "Enter" && onInput) { ev.preventDefault(); settle(input.value); }
      else if (ev.key === "Escape") { ev.preventDefault(); settle(onInput ? null : false); }
    }
    function onOverlay(ev) {
      if (ev.target === overlay) settle(onInput ? null : false);
    }
    function onOk() {
      if (onInput && input.value.trim() !== "") { settle(input.value); return; } // 已输入文字则用输入值，忽略芯片默认
      if (chips.length && !chipMade) { settle(chips[0]); return; } // 未点选芯片时默认第一个
      settle(onInput ? input.value : true);
    }
    function onCancel() { settle(onInput ? null : false); }

    ok.onclick = onOk;
    cancel.onclick = onCancel;
    ok.style.display = "";
    cancel.style.display = "";
    overlay.addEventListener("mousedown", onOverlay);
    document.addEventListener("keydown", onKey);
    overlay.classList.remove("hidden");
    if (onInput) input.focus();
    else ok.focus();

    if (chips.length) {
      chipsHost.style.display = "";
      for (const c of chips) {
        const cb = document.createElement("button");
        cb.type = "button";
        cb.className = "chip";
        cb.textContent = c;
        cb.onclick = () => { chipMade = true; settle(c); };
        chipsHost.appendChild(cb);
      }
    } else {
      chipsHost.style.display = "none";
    }
  });
}

function displayNick(clientId, fallback) {
  const n = nickMap.get(clientId);
  return (n && n.length) ? n : fallback;
}

// Encryption spans multiple IndexedDB transactions. A recall must finish after any pending write.
const writes = new Map();
function writeMessage(channel, id, action) {
  const key = JSON.stringify([channel, id]);
  const pending = (writes.get(key) || Promise.resolve()).then(action).catch(() => {});
  writes.set(key, pending);
  pending.then(() => { if (writes.get(key) === pending) writes.delete(key); });
}
function persist(m) {
  const channel = chanKey();
  writeMessage(channel, m.id, () => store.upsertMessage({ ...m, channel }));
}

// 遍历 #messages 子元素按 data-id 等值匹配（禁止把对端可控的 id 拼进 CSS 选择器，防选择器注入）
function findMsgEl(id) {
  const rows = document.querySelectorAll("#messages .msg");
  for (const row of rows) if ((row.dataset.id ?? row.dataset.fileKey) === String(id)) return row;
  return null;
}

// channel 参数来自 recall 帧，避免跨频道撤回把标记写进当前频道（内部按频道类型隔离键标记 store）
function recallMessage(msgId, channel) {
  const ch = channel || DEFAULT_CHANNEL;
  recalledIds.add(JSON.stringify([ch, msgId]));
  writeMessage(ch, msgId, () => store.markRecalled(ch, msgId));
  if (currentType !== "public" || currentChannel !== ch) return;
  const row = findMsgEl(msgId);
  if (row) {
    clearRowActions(row);
    const c = row.querySelector(".content");
    if (c) c.innerHTML = '<span class="recalled">此消息已撤回</span>';
  }
}

function tsCmp(a, b) {
  return ((a.ts || 0) - (b.ts || 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

async function renderChannelFromStore(ch) {
  resetMessageActions();
  const origin = view;
  seen.clear();
  receiptEls.clear();
  $("#messages").textContent = "";
  
  let list;
  try { list = publicReady() ? [] : await store.getAll(ch); }
  catch { toast("本地历史读取失败", "error"); return; }
  if (origin !== view || ch !== chanKey()) return;
  // 持久化后端(IndexedDB)的 getAll 按主键 [channel,id] 字典序返回——makeId 的序列号是递增字符串，
  // 字典序下 10 < 2，导致 seq 位数增长后最新消息反被排到最前。统一按 ts 时间序稳定排序
  //（ts 相同用 id 兜底），使内存/IndexedDB 两种后端行为一致。
  list.sort(tsCmp);
  if (currentType === 'public' && list.length > 50) {
    localEarlier = list.slice(0, -50);
    list = list.slice(-50);
    earlier.disabled = false;
    $('#messages').appendChild(earlier);
  }
  // 切回本频道时重现期间收到的 feed 资讯（新闻/行情）。聊天与资讯按 ts 交错合并：
  // 实时渲染是“边到边插”，后发的个人消息会排在已到新闻之下；重建若先渲染全部聊天再垫新闻，
  // 会把聊天整体顶到已到新闻上方，与实时次序相反。故合并后统一按 ts 排序。
  const items = [];
  for (const m of list) items.push({ kind: (!m.recalled && m.fileId && m.text === undefined) ? "file" : "chat", m });
  for (const fm of (feedHistory.get(ch) || [])) items.push({ kind: "feed", m: fm });
  for (const am of (aiHistory.get(ch) || [])) items.push({ kind: "ai", m: am });
  // 混合序：聊天/文件/行情(RSS 实时)以到帧 ts 排；资讯以新闻发布时间 pubDate 排（旧在上、新在下）。
  // 仅按 ts 排会把同批拉取的资讯按到帧次序重排成倒序，此处需按各自“真实显示时间”比较。
  items.sort((a, b) => {
    const ta = a.kind === "feed" ? newsTime(a.m) : (a.m.ts || 0);
    const tb = b.kind === "feed" ? newsTime(b.m) : (b.m.ts || 0);
    return (ta - tb) || (a.m.id < b.m.id ? -1 : a.m.id > b.m.id ? 1 : 0);
  });
  for (const it of items) {
    if (it.kind === "feed") renderSysFeed(it.m);
    else if (it.kind === "ai") renderAiReply(it.m);
    else if (it.kind === "file") renderFile(it.m);
    else render(it.m, store.hasKey(ch)); // Re-encrypt older plaintext after enabling protection.
  }
}

function chatStatus(id, text) {
  const row = findMsgEl(id);
  if (!row || row.dataset.clientid !== myClientId) return;
  let el = receiptEls.get(id);
  if (!el) {
    el = document.createElement("span");
    el.className = "state";
    row.appendChild(el);
    receiptEls.set(id, el);
  }
  el.textContent = text;
}

function render(m, save = true, before) {
  if (!m || !m.id || seen.has(m.id)) return;
  seen.add(m.id);
  if (save) persist(m);
  const row = document.createElement("div");
  row.className = "msg";
  row.dataset.id = m.id;
  if (m.nick) row.dataset.nick = m.nick;
  if (m.ts) row.dataset.ts = m.ts;
  if (m.clientId && m.clientId === myClientId) row.classList.add("own");
  if (m.clientId) row.dataset.clientid = m.clientId;
  const isOwn = m.clientId === myClientId;
  if (!isOwn) {
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = displayNick(m.clientId, m.nick) + ":";
    row.appendChild(who);
  }
  const content = document.createElement("span");
  content.className = "content";
  if (!m.recalled && m.quote) {
    content.classList.add("quoted"); // 引用块与回复正文上下排列
    const q = document.createElement("div");
    q.className = "quote";
    const qHead = document.createElement("div");
    qHead.className = "quote-head";
    qHead.textContent = (m.quote.kind === "news" ? "📰 引用新闻 · " : "引用 ") + (m.quote.nick || m.quote.clientId || "") + ":";
    if (m.quote.ts) {
      const t = document.createElement("span");
      t.className = "quote-time";
      t.textContent = new Date(m.quote.ts).toLocaleString("zh-CN");
      qHead.appendChild(t);
    }
    q.appendChild(qHead);
    const qText = document.createElement("div");
    qText.className = "quote-body";
    const qt = m.quote.text || "";
    qText.textContent = qt;
    if (m.quote.link) {
      const qa = document.createElement("a");
      qa.href = safeHref(m.quote.link) || "#";
      qa.target = "_blank";
      qa.rel = "noopener";
      qa.textContent = " 查看原文";
      qText.appendChild(qa);
    }
    q.appendChild(qText);
    // 点击引用 → 定位到被引用消息所在位置（仅聊天消息；新闻引用保留链接跳转）
    if (m.quote.kind !== "news" && m.quote.id) {
      q.classList.add("quote-jump");
      q.dataset.quoteId = m.quote.id;
      q.addEventListener("click", (e) => {
        if (e.target.closest("a")) return; // 引用正文里的链接不劫持
        jumpToMessage(m.quote.id);
      });
    }
    content.appendChild(q);
  }
  if (m.recalled) {
    const rl = document.createElement("span");
    rl.className = "recalled";
    rl.textContent = "此消息已撤回";
    content.appendChild(rl);
  } else {
    const txt = document.createElement("span");
    txt.className = "chat-text";
    txt.textContent = m.text;
    const fav = document.createElement("button");
    fav.className = "fav";
    fav.textContent = favIds.has(m.id) ? "★" : "☆";
    content.appendChild(txt);
    if (currentType === "public") {
      fav.onclick = () => toggleFav(m);
      content.appendChild(fav);
    }
  }
  row.appendChild(content);
  insertMessage(row, before);
}

function insertMessage(row, before) {
  const box = $('#messages');
  const follow = before === undefined && box.scrollHeight - box.scrollTop - box.clientHeight < 32;
  box.insertBefore(row, before ?? null);
  if (follow) box.scrollTop = box.scrollHeight;
}

function renderFile(m, before) {
  if (!m || !m.fileId) return;
  const key = m.id || ('file:' + m.fileId);
  if (seen.has(key)) return;
  seen.add(key);
  // Older live frames carried only the file ID, not the publication's history ID.
  const existing = [...$('#messages').children].find(el => el.dataset.fileId === m.fileId);
  if (existing) {
    if (m.id) existing.dataset.fileKey = key;
    return;
  }
  persist({ ...m, id: key });
  const url = m.url || "/file/" + m.fileId;
  const isImage = m.mime && m.mime.startsWith("image/") && m.size <= INLINE_MAX;
  const row = document.createElement("div");
  row.className = "msg " + (isImage ? "img" : "file");
  row.dataset.fileKey = key;
  row.dataset.fileId = m.fileId;
  if (m.nick) row.dataset.nick = m.nick;
  if (m.clientId) row.dataset.clientid = m.clientId;
  if (m.clientId && m.clientId === myClientId) row.classList.add("own");
  const isOwn = m.clientId === myClientId;
  if (!isOwn) {
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = displayNick(m.clientId, m.nick) + ":";
    row.appendChild(who);
  }
  const content = document.createElement("span");
  content.className = "content";
  if (isImage) {
    const img = document.createElement("img");
    img.src = url; img.alt = m.name;
    img.onclick = () => {
      lightboxUrl = url;
      $("#lightboxImg").src = url;
      $("#lightbox").classList.remove("hidden");
    };
    content.appendChild(img);
  } else {
    const a = document.createElement("a");
    a.href = url; a.download = m.name; a.className = "file";
    a.textContent = "📄 " + m.name;
    content.appendChild(a);
  }
  row.appendChild(content);
  insertMessage(row, before);
}

function refreshNickNames(clientId) {
  // 避免把对端可控的 clientId 拼进 CSS 选择器（防选择器注入），改为遍历取 data-clientid 属性做等值匹配
  document.querySelectorAll("#messages .msg[data-clientid] .nick").forEach((el) => {
    const row = el.closest(".msg");
    if (row && row.dataset.clientid === clientId) el.textContent = displayNick(clientId, el.textContent.replace(/:$/, "")) + ":";
  });
}

function jumpToMessage(id) {
  const target = findMsgEl(id);
  if (!target) { toast("引用的消息不存在或不在当前会话", "info"); return; }
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("msg-jump");
  clearTimeout(jumpToMessage._t);
  jumpToMessage._t = setTimeout(() => {
    document.querySelectorAll(".msg-jump").forEach((el) => el.classList.remove("msg-jump"));
  }, 1800);
}

function toggleFav(m) {
  if (!publicReady() || currentType === "private") return;
  // 收藏只发本地节点，仅带正文所需字段；不携带文件/图片/附件，避免收藏帧外发或夹带大字段
  if (m && (m.fileId || m.url || m.private)) return;
  const add = !favIds.has(m.id);
  if (add) {
    const fav = { id: m.id, nick: m.nick, text: m.text, ts: m.ts, clientId: m.clientId, channel: m.channel };
    ws.send(JSON.stringify({ type: "favorite_add", msg: fav }));
  } else ws.send(JSON.stringify({ type: "favorite_remove", id: m.id }));
}

function renderFavPanel(list, status = {}) {
  favIds.clear();
  list.forEach((m) => favIds.add(m.id));
  for (const row of $("#messages").children) {
    const star = row.querySelector('.fav');
    if (star) star.textContent = favIds.has(row.dataset.id) ? '★' : '☆';
  }
  const box = $("#favList");
  box.innerHTML = "";
  const notice = document.createElement("div");
  notice.className = "favnotice";
  if (status.locked) notice.textContent = "收藏已锁定：存储口令不匹配或文件损坏，无法读取或保存";
  else if (status.error) notice.textContent = "收藏操作失败：" + status.error;
  else if (status.encrypted === false) notice.textContent = "未启用加密，仅存于本节点内存";
  if (notice.textContent) box.appendChild(notice);
  list.forEach((m) => {
    const row = document.createElement("div");
    row.className = "msg favrow";
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = (m.nick || "") + " · ";
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = m.ts ? new Date(m.ts).toLocaleString("zh-CN") : "";
    const txt = document.createElement("span");
    txt.textContent = m.text;
    const rm = document.createElement("button");
    rm.className = "fav";
    rm.textContent = "★ 取消";
    rm.onclick = () => toggleFav(m);
    row.append(who, time, txt, rm);
    box.appendChild(row);
  });
}

const recalledIds = new Set();
let historySerial = 0, pendingPage, historyDirty = false;
let oldestId, latestId, moreHistory = false, historyLoaded = false;
let localEarlier = [];
// An initially empty room can receive a long series of sync batches. Until the
// reader asks for older rows, only the last window of that backfill is visible.
let initialBackfill;
const earlier = document.createElement('button');
earlier.id = 'loadEarlier';
earlier.type = 'button';
earlier.textContent = '加载更早消息';
earlier.onclick = () => {
  if (pendingPage) return;
  if (publicReady() && moreHistory) {
    initialBackfill = undefined;
    requestPage({ older: true, before: oldestId });
  }
  else if (localEarlier.length) {
    const box = $('#messages');
    earlier.remove();
    const anchor = box.firstChild;
    const top = anchor?.getBoundingClientRect().top;
    for (const m of localEarlier.splice(-50)) mergeMessage(currentChannel, m, m.recalled, anchor);
    if (localEarlier.length) box.insertBefore(earlier, box.firstChild);
    if (anchor) box.scrollTop += anchor.getBoundingClientRect().top - top;
  }
};

function beginPage(options = {}) {
  earlier.disabled = true;
  pendingPage = { ...options, requestId: ++historySerial };
  return pendingPage.requestId;
}

function requestPage(options) {
  ws.send(JSON.stringify({ type: 'history-page', channel: currentChannel,
    requestId: beginPage(options), before: options.before }));
}

function refreshHistory(recheck = false) {
  if (!publicReady()) return;
  if (pendingPage) {
    historyDirty = recheck || historyDirty === 'recheck' ? 'recheck' : 'latest';
    return;
  }
  historyDirty = false;
  requestPage({ stop: recheck ? oldestId : latestId });
}

async function localRecall(channel, msg) {
  if (msg.recalled) return true;
  try { return !!(await store.getMessage(channel, msg.id))?.recalled; }
  catch { return true; }
}

function mergeMessage(channel, msg, recalled, before) {
  if (recalled || recalledIds.has(JSON.stringify([channel, msg.id]))) {
    if (msg.recalled) recallMessage(msg.id, channel);
    render({ id: msg.id, nick: msg.nick, clientId: msg.clientId, ts: msg.ts, recalled: true }, false, before);
  } else if (msg.fileId && msg.text === undefined) renderFile(msg, before);
  else render(msg, true, before);
}

async function receivePage(m, channel) {
  const page = pendingPage;
  if (!page || page.requestId !== m.requestId || page.reading || !Array.isArray(m.messages) || m.messages.length > 50) return;
  page.reading = true;
  const rows = m.messages.filter(r => r && typeof r.id === 'string' && r.id && !r.private &&
    r.channelType !== 'private' && (r.channel === undefined || r.channel === channel));
  // Memory-only node channels may be empty after restart. Keep the local archive accessible.
  if (!historyLoaded && !rows.length) {
    const cached = await store.getAll(channel).catch(() => []);
    if (pendingPage !== page || !publicReady()) return;
    localEarlier = cached.filter(r => !seen.has(r.id)).sort(tsCmp);
  }
  const recalls = await Promise.all(rows.map(r => localRecall(channel, r)));
  if (pendingPage !== page || !publicReady()) return;
  const box = $('#messages');
  const follow = !page.older && (!historyLoaded || box.scrollHeight - box.scrollTop - box.clientHeight < 32);
  const anchor = !follow && [...box.children].find(el => el !== earlier && el.getBoundingClientRect().bottom > box.getBoundingClientRect().top);
  const top = anchor && anchor.getBoundingClientRect().top;
  earlier.remove();
  if (!historyLoaded && !rows.length) initialBackfill = new Set();
  // An empty reconnect response doesn't supersede the visible window or its cursor.
  const replaceWindow = initialBackfill && rows.length > 0;
  if (replaceWindow) {
    const keep = new Set(rows.map(row => row.id));
    for (const id of initialBackfill) {
      if (keep.has(id)) continue;
      initialBackfill.delete(id);
      const row = findMsgEl(id);
      if (row) {
        clearRowActions(row);
        row.remove();
      }
      seen.delete(id);
    }
  }
  const first = rows[0]?.id;
  const hasMore = !!first && first !== page.before && m.hasMore === true;
  let before = m.reset ? null : page.older || !historyLoaded ? box.firstChild : page.before ? findMsgEl(page.before) : null;
  const stop = m.reset || initialBackfill ? -1 : rows.findIndex(r => r.id === page.stop);
  // A resolved candidate can fill a hole between already visible messages.
  const reachedStart = stop >= 0 && page.stop === oldestId && !moreHistory;
  const start = stop < 0 || reachedStart ? 0 : rows.findIndex(row => seen.has(row.id));
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (initialBackfill && !seen.has(row.id)) initialBackfill.add(row.id);
    if (i < start) {
      if (row.recalled) recallMessage(row.id, channel);
      continue;
    }
    mergeMessage(channel, row, recalls[i], before);
    before = findMsgEl(row.id) || before;
  }
  if (!historyLoaded && !rows.length) {
    for (const row of localEarlier.splice(-50)) mergeMessage(channel, row, row.recalled, before);
  }
  // Keep the user's backward cursor independent of the temporary gap-fill cursor.
  const gap = !m.reset && !initialBackfill && page.stop !== undefined && stop < 0 && hasMore;
  if (m.reset || replaceWindow || page.older || reachedStart || !historyLoaded || !oldestId) {
    oldestId = first ?? oldestId;
    moreHistory = hasMore;
  }
  if (m.reset || (!page.older && !page.before && rows.length)) latestId = rows.at(-1)?.id;
  historyLoaded = true;
  pendingPage = null;
  if (moreHistory || localEarlier.length) box.insertBefore(earlier, box.firstChild);
  if (follow) box.scrollTop = box.scrollHeight;
  else if (anchor) box.scrollTop += anchor.getBoundingClientRect().top - top;
  if (gap) requestPage({ stop: page.stop, before: first });
  else if (historyDirty) refreshHistory(historyDirty === 'recheck');
  else earlier.disabled = false;
}

async function checkDefaultChannel() {
  if (view !== 0) return;
  switching = true;
  try {
    const locked = !store.hasKey(DEFAULT_CHANNEL) && await store.hasEncrypted(DEFAULT_CHANNEL);
    if (view !== 0) return;
    if (locked) await switchChannel(DEFAULT_CHANNEL, "public");
    else switching = false;
  } catch { toast("无法检查频道加密状态，请重新选择频道", "error"); }
}

function connect(url) {
  online = false;
  feedRequests.clear();
  pendingPage = null;
  historyDirty = false;
  inFlight.clear();
  windowEnd = 0;
  // Offline composition must not depend on a successful WebSocket handshake.
  const ready = checkDefaultChannel();
  let socket;
  try { socket = ws = new WebSocket(url); }
  catch { setTimeout(() => connect(url), 1500); return; }
  ws.onopen = async () => {
    $("#conn").textContent = "已连接 " + url;
    $("#conn").classList.add("ok");
    try { await ensureClientIdentity(); } catch (e) { toast("生成浏览器身份失败：" + String(e && e.message || e), "error"); }
    if (!ws._challenge) {
      await new Promise((resolve) => {
        let done = false, timer = null;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); ws._challengeTimer = null; ws._challengeWait = null; resolve(); };
        ws._challengeWait = finish;
        timer = setTimeout(finish, 1500);
        ws._challengeTimer = timer;
        if (done) { clearTimeout(timer); ws._challengeTimer = null; }
      });
    }
    if (socket !== ws || socket.readyState !== WebSocket.OPEN) return;
    const hello = await signOutbound({ type: "hello", nick, clientId: myClientId });
    await ready;
    if (socket !== ws || socket.readyState !== WebSocket.OPEN) return;
    if (!switching && currentType === 'public' && currentChannel === DEFAULT_CHANNEL) hello.requestId = beginPage({stop: oldestId});
    else hello.skipHistory = true;
    socket.send(JSON.stringify(hello));
    online = true;
    if (switching) return;
    if (currentType === "public" && currentChannel !== DEFAULT_CHANNEL) socket.send(JSON.stringify({ type: "switch_channel", channel: currentChannel, requestId: beginPage({stop: oldestId}) }));
    flushOutbox();
    restoreFeedSubsFor(currentChannel);
    renderFeedList();
    if (publicReady()) {
      for (const [channel, topics] of Object.entries(loadSavedFeedSubs())) {
        if (!channel || channel.startsWith("priv:") || !Array.isArray(topics) || !topics.length) continue;
        resubChannel(channel, new Set(topics));
      }
    }
    if (!historyLoaded && !seen.size) renderChannelFromStore(chanKey());
  };
  ws.onmessage = (e) => {
    if (socket !== ws || socket.readyState !== WebSocket.OPEN) return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === "challenge") {
      ws._challenge = m.challenge;
      const wait = ws._challengeWait;
      if (wait) { try { wait(); } catch {} }
      else if (ws._challengeTimer) { clearTimeout(ws._challengeTimer); ws._challengeTimer = null; }
      return;
    }
    const ch = m.channel === undefined ? DEFAULT_CHANNEL : m.channel;
    const active = !switching && currentType === "public" && ch === currentChannel;
    if (m.private || m.channelType === "private" || typeof ch !== "string" || ch.startsWith("priv:")) return;
    if (m.type === "channels") {
      (Array.isArray(m.list) ? m.list : []).forEach((c) => knownChannels.add(c));
      renderChannels();
    }
    else if (m.type === "history") {
      if (active && publicReady()) receivePage(m, ch);
    }
    else if (m.type === 'history-changed') { if (active) refreshHistory(m.recheck === true); }
    else if (m.type === "chat") {
      if (active) {
        const origin = view;
        localRecall(ch, m).then(recalled => {
          if (socket === ws && origin === view && publicReady()) mergeMessage(ch, m, recalled);
        });
      }
      else { unreadChannels.set(ch, (unreadChannels.get(ch) || 0) + 1); persistUnread(); renderChannels(); }
    }
    else if (m.type === "recall") {
      recallMessage(m.msgId, m.channel);
    }
    else if (m.type === "chat-ack") {
      const pending = inFlight.get(m.id);
      if (!active || !publicReady() || !pending || pending.channel !== m.channel || m.clientId !== myClientId ||
          !["persisted", "memory"].includes(m.storage) || pending.clearing) return;
      pending.clearing = true;
      chatStatus(m.id, m.storage === "persisted" ? "本机节点已持久化" : "本机节点已接收（仅内存）");
      store.clearOutbox([m.id]).then(() => {
        if (inFlight.get(m.id) === pending) inFlight.delete(m.id);
      }).catch(() => { pending.clearing = false; retryNeeded = true; });
    }
    else if (m.type === "read-receipt") { const el = receiptEls.get(m.msgId); if (el) el.textContent = "已读 " + m.count + " 人"; }
    else if (m.type === "online") $("#online").textContent = "在线 " + m.total + " 人";
    else if (m.type === "users") {
      const others = [...new Set((Array.isArray(m.list) ? m.list : []).filter((n) => n !== nick))];
      $("#userList").textContent = others.join(", ");
    }
    else if (m.type === "ident") {
      let badge = identBadges.get(m.nodeId);
      if (!badge) { badge = document.createElement("span"); badge.className = "fingerprint"; identBadges.set(m.nodeId, badge); $("#identities").appendChild(badge); }
      badge.textContent = "🆔 " + m.fp;
      badge.title = (m.nick || "") + " " + m.fp;
      if (m.known === false) $("#disclaimer").classList.remove("hidden");
    }
    else if (m.type === "favorites") renderFavPanel(Array.isArray(m.list) ? m.list : [], m);
    else if (m.type === "nick") { applyNick(m.nick); }
    else if (m.type === "renamed") {
      if (m.clientId === myClientId) { nick = m.nick; localStorage.setItem("p2p_nick", nick); $("#myNick").textContent = nick; }
      nickMap.set(m.clientId, m.nick);
      refreshNickNames(m.clientId);
    }
    else if (m.type === "file") {
      const upload = uploads.get(m.fileId);
      if (upload?.socket === socket && upload.sent) upload.done = true;
      if (!active) return;
      renderFile(m);
    }
    else if (m.type === "file_error") {
      const upload = uploads.get(m.fileId);
      if (upload?.socket === socket) upload.failed = true;
      toast(m.message, "error");
    }
    else if (m.type === "channel-delete-invite") showInvite(m);
    else if (m.type === "channel-deleted") {
      knownChannels.delete(m.channel);
      initiatedDeletes.delete(m.channel);
      store.deleteChannel(m.channel);
      if (currentType === "public" && currentChannel === m.channel) switchChannel(DEFAULT_CHANNEL, "public");
      renderChannels();
      toast("频道 #" + m.channel + " 已删除", "success");
    }
    else if (m.type === "channel-delete-cancelled") {
      initiatedDeletes.delete(m.channel);
      renderChannels();
      toast("频道 #" + m.channel + " 的删除操作已取消", "info");
    }
    else if (m.type === 'feed-subscribed' || m.type === 'feed-unsubscribed') {
      const request = feedRequests.get(m.id);
      if (!request || request.channel !== ch || request.topic !== m.topic || request.kind + 'd' !== m.type) return;
      feedRequests.delete(m.id);
      commitFeedTopic(ch, m.topic, m.type === 'feed-subscribed');
    }
    else if (m.type === "feed-news" || m.type === "feed-quote") {
      const topic = m.type === "feed-news" ? m.topic : String(m.ticker);
      if (active ? !feedSubs.has(topic) : !loadSavedFeedSubs()[ch]?.includes?.(topic)) return;
      noteFeed(m);
      if (active && m.type === "feed-news") queueFeedNews(m);
      else if (active) renderSysFeed(m);
    }
    else if (m.type === "ai-reply") { noteAi(m); if (active) renderAiReply(m); }
    else if (m.type === 'denied' && m.action !== 'feed-probe') {
      const request = feedRequests.get(m.id);
      if (request?.channel === ch && request.kind === m.action) feedRequests.delete(m.id);
      if (m.action === 'feed-subscribe' || m.action === 'feed-unsubscribe') {
        const reason = m.code === 'feed-limit' ? '订阅数量已达上限，请先退订其他主题' :
          m.code === 'feed-unavailable' ? '当前节点未开启订阅网关，请联系管理员' :
          m.code === 'feed-rate' ? '订阅操作过于频繁，请稍后重试' :
          m.code === 'feed-topic' ? '订阅主题过长或股票代码无效' : '当前节点未开放订阅权限，请联系管理员';
        toast(reason, 'error');
      } else toast('没有权限执行此操作：' + m.action, 'error');
    }
    else if (m.type === "feed-probe-result" || (m.type === "denied" && m.action === "feed-probe")) {
      if (!active || !pendingProbe || m.id !== pendingProbe.id || m.channel !== pendingProbe.channel) return;
      pendingProbe = null;
      const st = $("#fcmStatus");
      if (m.type === "denied") st.textContent = "没有权限测试新闻源";
      else if (m.ok) st.textContent = "解析成功：共 " + m.count + " 条。示例：" + ((Array.isArray(m.titles) ? m.titles : []).join(" | ") || "（无标题）");
      else st.textContent = "解析失败：" + (m.error || "未知错误");
    }
    else if (m.type === "feed-config-ack") {
      const request = feedRequests.get(m.id);
      if (!request || request.channel !== ch || !request.kind.startsWith('channel-feeds-')) return;
      feedRequests.delete(m.id);
      if (!m.ok) return toast(m.error || '源配置保存失败', 'error');
      if (!!m.reset !== (request.kind === 'channel-feeds-reset')) return;
      commitFeedSource(ch, request.config);
    }
    else if (m.type === "version") showVersionUpdate(m);
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    if (ws._challengeTimer) { clearTimeout(ws._challengeTimer); ws._challengeTimer = null; }
    const wait = ws._challengeWait;
    if (wait) { try { wait(); } catch {} }
    pendingPage = null;
    earlier.disabled = true;
    online = false;
    $("#conn").textContent = "连接已断开，正在重连...";
    $("#conn").classList.remove("ok");
    setTimeout(() => connect(url), 1500);
  };
  ws.onerror = () => { $("#conn").textContent = "连接错误"; };
}

const queuedStatus = store.persistent ? "本地已暂存，待确认" : "本地仅内存，待确认";
setInterval(() => { if (retryNeeded || inFlight.size) flushOutbox(); }, retryMs);

function ownQueuedChat(item, channel) {
  return typeof item.id === "string" && item.id.length > 0 && item.channelType === "public" &&
    !item.private && item.channel === channel && item.clientId === myClientId;
}

async function flushOutbox() {
  if (!publicReady()) return;
  if (flushing) { flushAgain = true; return; }
  flushing = true;
  retryNeeded = false;
  const origin = view, socket = ws, channel = currentChannel;
  const attempts = new Map(inFlight);
  try {
    if (!store.hasKey(channel) && await store.hasEncrypted(channel)) return;
    const list = OfflineUtil.indexOutboundMsgs(await store.listOutbox(channel));
    // Give unsent rows priority over retries, then retry the oldest attempt.
    list.sort((a, b) => (attempts.get(a.id)?.retryAt || 0) - (attempts.get(b.id)?.retryAt || 0));
    for (const it of list) {
      if (origin !== view || socket !== ws || !publicReady()) return;
      // Legacy rows have no reliable provenance, even after a private channel is deleted.
      if (!ownQueuedChat(it, channel)) continue;
      const pending = attempts.get(it.id);
      const now = Date.now();
      if (pending?.clearing || pending?.retryAt > now || pending !== inFlight.get(it.id)) continue;
      if (now >= windowEnd) { windowEnd = now + retryMs; remaining = 10; }
      if (!remaining) { retryNeeded = true; return; }
      if (cancelledChats.has(it.id) || (await store.getMessage(channel, it.id))?.recalled) {
        await store.clearOutbox([it.id]);
        continue;
      }
      if (origin !== view || socket !== ws || !publicReady()) return;
      const m = { id: it.id, type: "chat", clientId: it.clientId, nick: it.nick, text: it.text, ts: it.ts, channel };
      if (it.quote) m.quote = it.quote;
      if (!await sendSigned(m, pending)) { retryNeeded = true; return; }
      if (origin !== view || socket !== ws) return;
      remaining--;
      inFlight.set(it.id, { channel, retryAt: Date.now() + retryMs });
      if (!pending) {
        render(m);
        chatStatus(it.id, queuedStatus);
      }
    }
  } catch { retryNeeded = true; }
  finally {
    flushing = false;
    if (flushAgain) { flushAgain = false; flushOutbox(); }
  }
}

(async function init() {
  if (!nick) {
    nick = await showModal({
      title: "设置昵称",
      message: "请输入昵称",
      showInput: true,
      confirmLabel: "进入",
      cancelLabel: "匿名进入",
      danger: false,
    });
    nick = (nick && nick.trim()) || "匿名";
    localStorage.setItem("p2p_nick", nick);
  }
  $("#myNick").textContent = nick;
  renderChannels();
  connect((location.protocol === "https:" ? "wss://" : "ws://") + location.host);
})();

$("#myNick").onclick = () => {
  showModal({
    title: "修改昵称",
    message: "输入新的昵称",
    showInput: true,
    inputValue: nick,
    confirmLabel: "保存",
    cancelLabel: "取消",
  }).then((n) => {
    if (!n || !n.trim()) return;
    nick = n.trim();
    nickOverridden = true;
    localStorage.setItem("p2p_nick", nick);
    $("#myNick").textContent = nick;
    if (ws && ws.readyState === WebSocket.OPEN) {
      signOutbound({ type: "rename", clientId: myClientId, nick }).then((sm) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(sm)); });
    }
  });
};

$("#send").onclick = () => {
  closeTools();
  return send();
};
$("#input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });

function renderChannels() {
  const box = $("#channelList");
  box.innerHTML = "";
  for (const c of knownChannels) {
    const wrap = document.createElement("div");
    wrap.className = "chanrow";
    const b = document.createElement("button");
    b.textContent = c;
    // 公开频道仅在“当前频道且非私人同名占用”时高亮：避免与同名的私人频道同时“选中”混淆
    b.className = "pick " + (c === currentChannel && currentType === "public" ? "active" : "");
    b.onclick = () => switchChannel(c, "public");
    wrap.appendChild(b);
    if (c !== DEFAULT_CHANNEL) {
      const x = document.createElement("button");
      x.className = "delchan";
      x.textContent = "✕";
      x.title = "删除频道 " + c;
      x.onclick = () => confirmDeleteChannel(c);
      wrap.appendChild(x);
    }
    // 未读消息红点：频道标签左上角
    if (c !== chanKey() && unreadChannels.has(c)) {
      const badge = document.createElement("span");
      badge.className = "chan-unread";
      const n = unreadChannels.get(c);
      badge.textContent = n > 99 ? "99+" : String(n);
      wrap.appendChild(badge);
    }
    box.appendChild(wrap);
  }
  if (privateChannels.size > 0) {
    const sep = document.createElement("div");
    sep.className = "chan-sep";
    sep.textContent = "🔒 私人频道";
    box.appendChild(sep);
    for (const c of privateChannels) {
      const wrap = document.createElement("div");
      wrap.className = "chanrow";
      const b = document.createElement("button");
      b.textContent = "🔒 " + c;
      b.className = "pick " + (c === currentChannel && currentType === "private" ? "active" : "");
      b.title = "私人频道：仅本机可见";
      b.onclick = () => switchChannel(c, "private");
      wrap.appendChild(b);
      const x = document.createElement("button");
      x.className = "delchan";
      x.textContent = "✕";
      x.title = "删除私人频道 " + c;
      x.onclick = () => confirmDeleteChannel(c, "private");
      wrap.appendChild(x);
      if (c !== currentChannel && unreadChannels.has("priv:" + c)) {
        const badge = document.createElement("span");
        badge.className = "chan-unread";
        const n = unreadChannels.get("priv:" + c);
        badge.textContent = n > 99 ? "99+" : String(n);
        wrap.appendChild(badge);
      }
      box.appendChild(wrap);
    }
  }
}

function markChannelViewed(c) {
  // 未读计数按频道类型隔离键记录（私人频道带 priv: 前缀），避免与公开同名频道互相串扰
  const key = chanKeyFor(currentType, c);
  if (unreadChannels.delete(key)) { persistUnread(); renderChannels(); }
}

const pendingInvites = new Map(); // reqId -> { channel, initiator, voters }
const initiatedDeletes = new Set(); // channel 上已由本浏览器发起删除，等待同意
const votedAgree = new Set(); // 本节点已投过同意的 reqId（每节点一票）

function confirmDeleteChannel(c, type) {
  if (type === "private") {
    showModal({
      title: "删除私人频道",
      message: "删除私人频道 #" + c + "？将清除其本地记录，且不影响局域网。",
      confirmLabel: "删除",
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      privateChannels.delete(c);
      persistPrivateChannels();
      store.deleteChannel(chanKeyFor("private", c));
      feedHistory.delete(chanKeyFor("private", c));
      if (currentChannel === c && currentType === "private") switchChannel(DEFAULT_CHANNEL, "public");
      renderChannels();
    });
    return;
  }
  showModal({
    title: "删除频道",
    message: "删除频道 #" + c + "？\n将通知所有在线成员，需全员同意后删除。",
    confirmLabel: "删除",
    danger: true,
  }).then((ok) => {
    if (!ok) return;
    initiatedDeletes.add(c);
    renderChannels();
    ws.send(JSON.stringify({ type: "channel-delete-propose", channel: c }));
  });
}

function showInvite(inv) {
  showModal({
    title: "删除请求",
    message: "「" + (inv.initiator || "成员") + "」提议删除频道 #" + inv.channel + "，是否同意？",
    confirmLabel: "同意",
    danger: true,
  }).then((ok) => {
    if (!ok) return;
    if (!votedAgree.has(inv.reqId)) {
      votedAgree.add(inv.reqId);
      ws.send(JSON.stringify({ type: "channel-delete-agree", channel: inv.channel, reqId: inv.reqId }));
    }
  });
}
async function switchChannel(c, type) {
  if (!isValidChannel(c)) return;
  const origin = ++view;
  pendingPage = null;
  oldestId = latestId = undefined;
  initialBackfill = undefined;
  localEarlier = [];
  moreHistory = historyLoaded = historyDirty = false;
  switching = true;
  inFlight.clear();
  windowEnd = 0;
  receiptEls.clear();
  currentChannel = c;
  // 指定类型则遵守；未指定时按历史行为：同名字在 private 集合中则视为私人频道
  currentType = type === "private" ? "private" : (type === "public" ? "public" : (isPrivateChannel(c) ? "private" : "public"));
  const key = chanKey();
  clearPendingQuote();
  resetMessageActions();
  $("#messages").textContent = "";
  $("#favPanel").classList.add("hidden");
  closeFeedConfigModal();
  $("#feedTopic").value = $("#fcmUrl").value = "";
  for (const id of ["fileBtn", "imgBtn", "shotBtn", "favToggle"]) $("#" + id).disabled = currentType === "private";
  $("#input").value = ""; // 频道切换不携带上一频道已输入内容
  renderChannels();
  markChannelViewed(c);
  seen.clear();
  $("#feedBar").classList.toggle("hidden", currentType !== "public" || !RECOMMENDED_FEED_CHANNELS.has(c));
  restoreFeedSubsFor(c);
  renderFeedList();
  // 保护频道（存在密文但未解锁）→ 提示输入该频道口令（带外分发，仅内存）；
  let locked;
  try { locked = !store.hasKey(key) && await store.hasEncrypted(key); }
  catch { toast("无法检查频道加密状态，请重新选择频道", "error"); return; }
  if (locked) {
    // S2：解锁前用口令试解既有密文校验，避免口令错误时静默丢数据；口令不对则重输
    for (let attempt = 0; attempt < 3; attempt++) {
      if (origin !== view) return;
      const pass = await showModal({
        title: "该频道受口令保护",
        message: attempt > 0 ? "口令不正确，请重新输入（本地数据仍加密，仅内存）。" : "此频道本地记录已加密。请输入该频道口令解锁（密钥仅内存）。",
        showInput: true,
        confirmLabel: "解锁",
        cancelLabel: "跳过",
      });
      if (origin !== view) return;
      if (!pass || !pass.trim()) break;
      if (typeof store.verifyPassphrase === "function") {
        const v = await store.verifyPassphrase(key, pass.trim());
        if (!v.ok) continue;
      }
      await store.setChannelPassphrase(key, pass.trim());
      break;
    }
    if (!store.hasKey(key)) return;
  }
  if (origin !== view) return;
  switching = false;
  if (publicReady()) {
    ws.send(JSON.stringify({ type: "switch_channel", channel: c, requestId: beginPage() }));
    resubChannel(c, feedSubs);
    flushOutbox();
  }
  await renderChannelFromStore(key);
}
$("#channelNew").onclick = () => {
  showModal({
    title: "新建频道",
    message: "频道名（中文/字母/数字/_/-，1-32）；或点击下方推荐频道（可订阅资讯/行情）",
    showInput: true,
    chips: ["IT科技", "财经行情", "今日新闻"],
    confirmLabel: "创建",
    cancelLabel: "取消",
  }).then(async (name) => {
    if (!isValidChannel(name)) { if (name !== null) toast("频道名不合法", "error"); return; }
    // 选择频道类型：公开（局域网可见）或纯私人（仅本机，不广播）
    const chType = await showModal({
      title: "频道类型",
      message: "公开频道对局域网内其他人可见；私人频道仅本机可见、不对外广播。",
      chips: ["公开频道", "🔒 私人频道"],
      confirmLabel: "创建",
      cancelLabel: "取消",
    });
    if (!chType) return;
    const isPrivate = chType.includes("私人");
    // 可选：为该频道设定带外口令，只有持口令的人才能解密其本地记录
    const protect = await showModal({
      title: "此频道需要口令保护？",
      message: "输入口令则该频道本地记录加密（密钥仅内存）。口令请通过线下/其他安全渠道告知想加入的人，切勿在本聊天频道内发送。留空 = 公开频道。",
      showInput: true,
      confirmLabel: "确定",
      cancelLabel: (isPrivate ? "仅加密" : "公开频道"),
    });
    if (protect && protect.trim()) {
      // S2：设置口令前校验其与既有密文匹配（新频道无密文则跳过），避免错误口令静默锁死既有记录
      if (typeof store.verifyPassphrase === "function") {
        const v = await store.verifyPassphrase(chanKeyFor(isPrivate?"private":"public", name), protect.trim());
        if (!v.ok) { toast("口令与该频道既有密文不匹配，未设置", "error"); return; }
      }
      if (!await store.setChannelPassphrase(chanKeyFor(isPrivate?"private":"public", name), protect.trim())) {
        toast("无法加密，未创建频道", "error"); return;
      }
    }
    if (isPrivate) {
      privateChannels.add(name);
      persistPrivateChannels();
      feedSubs.clear();
      switchChannel(name, "private");
      toast("已创建私人频道（仅本机可见）", "info");
      return;
    }
    knownChannels.add(name);
    switchChannel(name, "public");
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "new_channel", channel: name }));
  });
};

let lightboxUrl = "";
$("#lightbox").addEventListener("click", () => {
  $("#lightbox").classList.add("hidden");
  if (lightboxUrl) { URL.revokeObjectURL(lightboxUrl); lightboxUrl = ""; }
});

function sendAtAi(promptText) {
  if (!publicReady()) { toast("私人频道或离线时无法调用 AI", "error"); return; }
  const reqId = "ai:" + (crypto.randomUUID ? crypto.randomUUID() : crypto.getRandomValues(new Uint32Array(4)).join("-"));
  ws.send(JSON.stringify({
    type: "broadcast",
    kind: "chat-at-ai",
    channel: currentChannel,
    text: promptText,
    src: myClientId,
    nick,
    id: reqId,
    reqId,
    ts: Date.now(),
    ttl: 6,
    path: []
  }));
}

async function send() {
  if (switching) { toast("请先解锁频道", "error"); return; }
  const text = $("#input").value.trim();
  if (!text) return;
  const aiMatch = text.match(/^@ai(?:\s+(.*))?$/is);
  if (aiMatch) {
    if (currentType === "private") { toast("私人频道无法调用 AI", "error"); return; }
    const prompt = (aiMatch[1] || "").trim();
    if (!prompt) { toast("请在 @ai 后输入问题", "error"); return; }
    sendAtAi(prompt);
    $("#input").value = "";
    return;
  }
  const id = OfflineUtil.makeLocalId(currentChannel, myClientId);
  const m = { id, type: "chat", clientId: myClientId, nick, text, ts: Date.now(), channel: currentChannel };
  if (pendingQuote) { m.quote = pendingQuote; clearPendingQuote(); }
  $("#input").value = "";
  if (currentType === "private") { render(m); return; }
  const origin = view;
  try {
    await store.enqueue({ ...m, channelType: "public", created: m.ts });
  } catch {
    if (origin === view && !$("#input").value) $("#input").value = text;
    toast("无法写入发件箱，消息未发送", "error");
    return;
  }
  if (origin === view) { render(m); chatStatus(id, queuedStatus); }
  if (currentChannel === m.channel) flushOutbox();
}

let quoteBreathByTicker = new Map(); // 各股票代码最新行情气泡 .content（醒目标记以追加呼吸效果），Map<ticker, el>

let pendingQuote = null; // 待引用的消息（引用新闻或其他聊天记录）

function clearPendingQuote() {
  pendingQuote = null;
  $("#quoteBar").classList.add("hidden");
  $("#quoteText").textContent = "";
}

function setPendingQuote(q) {
  pendingQuote = q;
  $("#quoteText").textContent = (q.kind === "news" ? "📰 " : "") + (q.nick || "") + ": " + (q.text || "");
  $("#quoteBar").classList.remove("hidden");
  $("#input").focus();
}

// 右键和长按共用当前消息；选择只在当前视图内有效。
const ctxMenu = $("#ctxMenu");
const selectedRows = new Set();
let menuRow = null, selecting = false, press = null, heldRow = null;
function hideMenu() {
  ctxMenu.classList.add('hidden');
  ctxMenu._onQuote = ctxMenu._onEmoji = ctxMenu._onRecall = null;
  menuRow = null;
}
function cancelPress() {
  if (press) clearTimeout(press.timer);
  press = null;
}
function resetMessageActions() {
  cancelPress();
  heldRow = null;
  hideMenu();
  if (!selecting) return;
  selecting = false;
  for (const row of selectedRows) row.classList.remove('selected');
  selectedRows.clear();
  $('#messages').classList.remove('selecting');
  $('#selectionBar').classList.add('hidden');
}
function clearRowActions(row) {
  if (menuRow === row) hideMenu();
  if (heldRow === row) heldRow = null;
  if (selectedRows.delete(row)) {
    row.classList.remove('selected');
    updateSelection();
  }
}
function updateSelection() {
  $('#selectionCount').textContent = `已选 ${selectedRows.size} 条`;
  $('#copySelected').disabled = !selectedRows.size;
}
function toggleRow(row) {
  if (!selectedRows.delete(row)) selectedRows.add(row);
  row.classList.toggle('selected', selectedRows.has(row));
  updateSelection();
}
function messageText(row) {
  return row.querySelector('.chat-text')?.textContent ?? row.querySelector('img')?.alt ?? row.querySelector('.content')?.textContent ?? '';
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'info');
  } catch {
    const dialog = $('#manualCopy');
    const field = dialog.querySelector('textarea');
    field.value = text;
    dialog.showModal();
    field.select();
    dialog.onclose = () => { field.value = ''; };
  }
}
$('#cancelSelect').onclick = resetMessageActions;
$('#copySelected').onclick = () => {
  const rows = [...$('#messages').children].filter(row => selectedRows.has(row));
  if (rows.length) copyText(rows.map(messageText).join('\n'));
};
$('#ctxSelect').onclick = () => {
  const row = menuRow;
  hideMenu();
  closeTools();
  $('#input').blur();
  selecting = true;
  $('#messages').classList.add('selecting');
  $('#selectionBar').classList.remove('hidden');
  toggleRow(row);
};
$('#ctxCopy').onclick = () => {
  copyText(messageText(menuRow));
  hideMenu();
};
$('#ctxFav').onclick = () => {
  menuRow.querySelector('.fav')?.click();
  hideMenu();
};
function showCtxMenu(x, y, onQuote, onEmoji, onRecall) {
  ctxMenu._onQuote = onQuote;
  ctxMenu._onEmoji = onEmoji || null;
  ctxMenu._onRecall = onRecall || null;
  const emojiBtn = $("#ctxEmoji");
  emojiBtn.classList.toggle("hidden", !onEmoji);
  const recallBtn = $("#ctxRecall");
  recallBtn.classList.toggle("hidden", !onRecall);
  ctxMenu.classList.remove("hidden");
  ctxMenu.style.left = Math.max(8, Math.min(x, window.innerWidth - ctxMenu.offsetWidth - 8)) + 'px';
  ctxMenu.style.top = Math.max(8, Math.min(y, window.innerHeight - ctxMenu.offsetHeight - 8)) + 'px';
}
function showVersionUpdate(m) {
  const btn = document.getElementById("vUpdate");
  if (!btn) return;
  btn.textContent = `🔄 有新版本 v${m.build}`;
  btn.classList.remove("hidden");
  btn.onclick = () => {
    if (!confirm(`发现新版本 v${m.build}，是否下载？`)) return;
    const a = document.createElement("a");
    a.href = m.url;
    a.download = m.zip || "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
}
$("#ctxQuote").onclick = (e) => {
  e.stopPropagation();
  const cb = ctxMenu._onQuote;
  hideMenu();
  if (cb) cb();
};
$("#ctxEmoji").onclick = (e) => {
  e.stopPropagation();
  const cb = ctxMenu._onEmoji;
  hideMenu();
  if (cb) cb();
};
$("#ctxRecall").onclick = (e) => {
  e.stopPropagation();
  const cb = ctxMenu._onRecall;
  hideMenu();
  if (cb) cb();
};
document.addEventListener("click", (e) => {
  if (menuRow && !e.target.closest('#ctxMenu')) hideMenu();
});
const actionRows = '.msg[data-id], .msg[data-file-key], .feed-news';
$('#messages').addEventListener('click', e => {
  const row = e.target.closest(actionRows);
  if (!row || (!selecting && row !== heldRow)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (selecting && !row.matches('.feed-news') && !row.querySelector('.recalled')) toggleRow(row);
  heldRow = null;
}, true);
document.addEventListener('pointerdown', e => {
  cancelPress();
  heldRow = null;
  if (selecting || e.pointerType !== 'touch' || !e.isPrimary) return;
  const row = e.target.closest(actionRows);
  if (!row) return;
  press = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
    press = null;
    if (!row.isConnected || row.querySelector('.recalled')) return;
    heldRow = row;
    openMessageMenu(e);
  }, 500) };
});
document.addEventListener('pointermove', e => {
  if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancelPress();
});
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, cancelPress);
$('#messages').addEventListener('scroll', () => { cancelPress(); hideMenu(); });
document.addEventListener("contextmenu", (e) => {
  if (!e.target.closest(actionRows)) return;
  e.preventDefault();
  if (selecting || e.pointerType === 'touch' || heldRow) return;
  openMessageMenu(e);
});
function openMessageMenu(e) {
  const msgRow = e.target.closest(".msg[data-id], .msg[data-file-key]");
  const newsRow = e.target.closest(".feed-news");
  hideMenu();
  if (msgRow?.querySelector('.recalled')) return;
  menuRow = newsRow || msgRow;
  $('#ctxSelect').classList.toggle('hidden', !!newsRow);
  $('#ctxCopy').classList.toggle('hidden', !!newsRow);
  $('#ctxFav').classList.toggle('hidden', !msgRow?.querySelector('.fav') || !publicReady());
  $('#ctxFav').textContent = favIds.has(msgRow?.dataset.id) ? '取消收藏' : '收藏';
  const x = e.clientX;
  const y = e.clientY;
  if (newsRow) {
    const t = newsRow.querySelector(".feed-title");
    const title = (t && t.textContent) || e.target.textContent || "";
    const link = (t && t.getAttribute && t.getAttribute("href")) || "";
    showCtxMenu(x, y, () => setPendingQuote({ kind: "news", id: "", nick: "sys", text: title, link: link && link !== "#" ? link : "" }));
  } else {
    const id = msgRow.dataset.id || msgRow.dataset.fileKey;
    const nick = displayNick(msgRow.dataset.clientid, msgRow.dataset.nick || "");
    const srcTs = msgRow.dataset.ts ? Number(msgRow.dataset.ts) : null;
    const text = messageText(msgRow);
    // 图片消息才允许“收藏为自定义表情”：从文件地址取回 Blob
    let onEmoji = null;
    if (msgRow.classList.contains("img")) {
      const imgEl = msgRow.querySelector("img");
      const src = (imgEl && (imgEl.getAttribute("src") || imgEl.getAttribute("data-src"))) || "";
      if (src && !/^data:/.test(src)) {
        onEmoji = async () => {
          try {
            const res = await fetch(src);
            const blob = await res.blob();
            await collectCustomEmoji(blob, nick + "-emoji.png");
          } catch {
            toast("收藏自定义表情失败（无法读取图片）", "error");
          }
        };
      }
    }
    const isOwnMsg = Boolean(msgRow.dataset.clientid && msgRow.dataset.clientid === myClientId);
    const inWindow = srcTs != null && Date.now() - srcTs <= 2 * 60 * 1000;
    const onRecall = (currentType === "public" && isOwnMsg && inWindow)
      ? () => {
          const channel = currentChannel;
          cancelledChats.add(id);
          inFlight.delete(id);
          recallMessage(id, channel);
          chatStatus(id, "本地已撤回");
          store.listOutbox(channel).then(rows => {
            if (rows.some(row => row.id === id && ownQueuedChat(row, channel))) return store.clearOutbox([id]);
          }).catch(() => { retryNeeded = true; toast("发件箱清理失败，已暂停重发该消息", "error"); });
          if (publicReady()) sendSigned({ type: "recall", msgId: id, channel, clientId: myClientId, ts: Date.now() });
          else toast("已取消本地重发，离线时无法撤回远端消息", "info");
        }
      : null;
    showCtxMenu(x, y, () => setPendingQuote({ kind: "chat", id, nick, text, ts: srcTs }), onEmoji, onRecall);
  }
}

$("#quoteCancel").onclick = clearPendingQuote;

const MAX_FILE = 50 * 1024 * 1024;
const CHUNK = 65536;
const INLINE_MAX = 5 * 1024 * 1024;

function pickAttachment(input) {
  if (!publicReady()) return;
  input.originView = view;
  input.originSocket = ws;
  input.click();
}
$("#fileBtn").onclick = () => pickAttachment($("#fileInput"));
$("#fileInput").onchange = async (e) => {
  const origin = view;
  const file = e.target.files[0];
  e.target.value = "";
  if (!publicReady() || (e.target.originView !== undefined && e.target.originView !== origin)) return;
  if (!file) return;
  if (file.size === 0) { toast("文件为空，无法发送", "error"); return; }
  if (file.size > MAX_FILE) { toast("文件超过 50MB，无法发送", "error"); return; }
  if (e.target.originSocket && e.target.originSocket !== ws) return toast("连接已更换，请重新发送", "error");
  await sendFileBytes(file, file.name, file.type || "application/octet-stream");
};

const uploads = new Map();
function showUpload(fileId, name) {
  const box = $("#fileProgress");
  box.classList.remove("hidden");
  const item = document.createElement("div");
  item.className = "file-item";
  item.dataset.fid = fileId;
  const head = document.createElement("div");
  head.className = "uphead";
  const nm = document.createElement("span");
  nm.className = "upname";
  nm.textContent = name;
  const pct = document.createElement("span");
  pct.className = "uppct";
  pct.textContent = "0%";
  const cancel = document.createElement("button");
  cancel.className = "upcancel";
  cancel.textContent = "取消";
  cancel.onclick = () => { const u = uploads.get(fileId); if (u) u.cancelled = true; };
  head.append(nm, pct, cancel);
  const bar = document.createElement("div");
  bar.className = "bar";
  const fill = document.createElement("div");
  fill.className = "fill";
  bar.appendChild(fill);
  item.append(head, bar);
  box.appendChild(item);
}
function setUploadPct(fileId, frac) {
  const item = document.querySelector(`.file-item[data-fid="${fileId}"]`);
  if (!item) return;
  item.querySelector(".fill").style.width = Math.round(frac * 100) + "%";
  item.querySelector(".uppct").textContent = Math.round(frac * 100) + "%";
}
function clearUpload(fileId) {
  const item = document.querySelector(`.file-item[data-fid="${fileId}"]`);
  if (item) item.remove();
  uploads.delete(fileId);
  if (!$("#fileProgress").querySelector(".file-item")) $("#fileProgress").classList.add("hidden");
}
async function sendFileBytes(file, name, mime) {
  if (!publicReady()) { toast("私人频道或离线时无法发送附件", "error"); return; }
  if (uploads.size >= 4) return toast("正在上传的文件过多，请稍后重试", "error");
  const origin = view, socket = ws;
  const fileId = (mime && mime.startsWith("image/") ? "img" : "f") + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const upload = { socket, cancelled: false };
  uploads.set(fileId, upload);
  showUpload(fileId, name);
  try {
    let i = -1, deadline = Date.now() + 30000;
    const interrupted = () => origin !== view || socket !== ws || !publicReady() || Date.now() >= deadline;
    let bytes = file;
    if (!(file instanceof Uint8Array)) {
      // Blob.arrayBuffer 不可中止，迟到的结果不能重新进入发送循环。
      let timer;
      try {
        const buffer = await Promise.race([file.arrayBuffer(), new Promise((resolve, reject) => {
          timer = setInterval(() => {
            if (upload.cancelled || upload.failed) resolve(null);
            else if (interrupted()) reject(Error());
          }, 25);
        })]);
        if (buffer === null) return;
        bytes = new Uint8Array(buffer);
      } finally { clearInterval(timer); }
    }
    const chunks = Math.ceil(bytes.length / CHUNK);
    while (!upload.failed && !upload.done) {
      if (interrupted()) throw Error();
      if (upload.cancelled) {
        if (i >= 0) socket.send(JSON.stringify({ type: "broadcast", kind: "file-cancel", id: "c" + Date.now() + Math.random(), fileId, ts: Date.now(), ttl: 6, path: [] }));
        return;
      }
      // 末片进入发送缓冲不代表落盘；等待原连接返回 file 或 file_error。
      if (upload.sent || socket.bufferedAmount >= 1024 * 1024) {
        await new Promise(r => setTimeout(r, 25));
        continue;
      }
      if (i < 0) {
        socket.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "m" + Date.now() + Math.random(), clientId: myClientId, fileId, name, mime, size: bytes.length, chunks, srcNick: nick, channel: currentChannel, ts: Date.now(), ttl: 6, path: [] }));
      } else {
        const slice = bytes.subarray(i * CHUNK, (i + 1) * CHUNK);
        socket.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:" + fileId + ":" + i, src: "self", fileId, idx: i, payload: arrayBufToBase64(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength)), ts: Date.now(), ttl: 6, path: [] }));
        setUploadPct(fileId, Math.min(0.99, (i + 1) / chunks));
      }
      deadline = Date.now() + 30000;
      upload.sent = ++i === chunks;
      if (i && i % 8 === 0) await new Promise(r => setTimeout(r, 0));
    }
    if (upload.done && !upload.failed) setUploadPct(fileId, 1);
  } catch {
    toast("文件发送中断或未收到确认，请检查后重试", "error");
  } finally {
    clearUpload(fileId);
  }
}

// ArrayBuffer -> base64：分块拼接，避免大数组转字符串栈溢出
function arrayBufToBase64(buf) {
  let bin = "";
  const bytes = new Uint8Array(buf);
  const len = bytes.length;
  for (let i = 0; i < len; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function sendImageBlob(blob, fileName, mime) {
  if (!publicReady()) return;
  if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(mime)) { toast("仅支持 PNG/JPEG/GIF/WebP 图片", "error"); return; }
  if (blob.size > MAX_FILE) { toast("图片超过 50MB，无法发送", "error"); return; }
  if (blob.size === 0) { toast("图片为空，无法发送", "error"); return; }
  return sendFileBytes(blob, fileName, mime);
}

function extFor(mime) {
  return ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" })[mime] || "png";
}

$("#imgBtn").onclick = () => pickAttachment($("#imgInput"));
$("#shotBtn").onclick = () => {
  if (!publicReady()) return;
  const origin = view, socket = ws;
  window.initScreenshot({ onShot: blob => {
    if (socket !== ws) return toast("连接已更换，请重新发送", "error");
    if (origin === view) sendImageBlob(blob, "chat-screenshot.png", "image/png");
  } });
};
$("#imgInput").onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (e.target.originSocket && e.target.originSocket !== ws) return toast("连接已更换，请重新发送", "error");
  if (e.target.originView === undefined || e.target.originView === view) sendImageBlob(file, file.name, file.type || "image/png");
};

window.addEventListener("paste", (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.kind === "file" && it.type.startsWith("image/")) {
      e.preventDefault();
      const blob = it.getAsFile();
      if (blob) { sendImageBlob(blob, "screenshot-" + Date.now() + "." + extFor(it.type), it.type); break; }
    }
  }
});

$("#disclaimOK").onclick = () => $("#disclaimer").classList.add("hidden");
$("#favToggle").onclick = () => {
  if (!publicReady()) return;
  $("#favPanel").classList.toggle("hidden");
  ws.send(JSON.stringify({ type: "favorite_list" }));
};
(function initColors() {
  const map = [
    ["chatBgColor", "--chat-bg", "#fafafa"],
    ["peerBubColor", "--peer-bub", "#f1f8f4"],
    ["ownBubColor", "--own-bub", "#bbdefb"],
  ];
  const root = document.documentElement.style;
  const savedBg = localStorage.getItem("p2p_chat_bg_img");
  if (savedBg) { root.setProperty("--chat-bg-img", "url(" + savedBg + ")"); root.setProperty("--chat-bg-size", "cover"); }
  map.forEach(([elId, varName, def]) => {
    const el = document.getElementById(elId);
    const saved = localStorage.getItem("p2p_" + varName);
    const val = saved || def;
    el.value = val;
    root.setProperty(varName, val);
    el.addEventListener("input", () => {
      root.setProperty(varName, el.value);
      localStorage.setItem("p2p_" + varName, el.value);
    });
  });
  function withBg(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 1600 / img.width);
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const dataUrl = c.toDataURL("image/jpeg", 0.82);
        root.setProperty("--chat-bg-img", "url(" + dataUrl + ")");
        root.setProperty("--chat-bg-size", "cover");
        try { localStorage.setItem("p2p_chat_bg_img", dataUrl); } catch { }
};
  img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }
  $("#bgUploadBtn").onclick = () => $("#bgInput").click();
  $("#bgInput").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) withBg(f); };
  $("#bgClearBtn").onclick = () => {
    root.removeProperty("--chat-bg-img");
    root.removeProperty("--chat-bg-size");
    localStorage.removeItem("p2p_chat_bg_img");
  };
})();

// ---- feed 订阅（新闻 / 股票行情）----
const RECOMMENDED_FEED_CHANNELS = new Set(["IT科技", "财经行情", "今日新闻"]);
function guessFeedType(topic) {
  return /^\d{6}$/.test(topic) ? "stock" : "news";
}
// ---- 订阅持久化：按频道保存在 localStorage，刷新/重连后恢复并重新注册 ----
function loadSavedFeedSubs() {
  try { return JSON.parse(localStorage.getItem("p2p_feed_subs") || "{}") || {}; } catch { return {}; }
}
function commitFeedTopic(channel, topic, subscribe) {
  const all = loadSavedFeedSubs();
  const active = channel === chanKey();
  const topics = active ? feedSubs : new Set(Array.isArray(all[channel]) ? all[channel] : []);
  if (subscribe) {
    if (active && !topics.has(topic)) toast('已订阅 #' + channel + ' 的「' + topic + '」', 'success');
    topics.add(topic);
    if (active && $('#feedTopic').value.trim() === topic) $('#feedTopic').value = '';
  } else {
    topics.delete(topic);
    if (active) quoteBreathByTicker.delete(topic);
    const rows = feedHistory.get(channel);
    if (rows) feedHistory.set(channel, rows.filter(m => String(m.ticker || m.topic) !== topic));
  }
  all[channel] = [...topics];
  try { localStorage.setItem("p2p_feed_subs", JSON.stringify(all)); } catch { }
  if (active) renderFeedList();
}
function restoreFeedSubsFor(ch) {
  const all = loadSavedFeedSubs();
  const arr = Array.isArray(all[chanKey()]) ? all[chanKey()] : [];
  feedSubs.clear();
  for (const t of arr) feedSubs.add(t);
}
function resubChannel(channel, topics) {
  const saved = savedFeedSource(channel);
  if (typeof saved?.newsUrl === "string" && saved.newsUrl.trim()) {
    ws.send(JSON.stringify({ type: "channel-feeds-set", channel, newsUrl: saved.newsUrl, newsParser: saved.newsParser }));
  }
  for (const t of topics) if (typeof t === "string" && t) feedSend("feed-subscribe", t, channel);
}
function feedSend(kind, topic, channel = currentChannel) {
  // 私人频道：订阅仅为本地记录，不向网络/网关发送任何帧，避免泄露
  if (currentType === 'private') return commitFeedTopic(chanKey(), topic, kind === 'feed-subscribe');
  if (!publicReady()) { toast("未连接", "error"); return; }
  const id = feedRequestId();
  feedRequests.set(id, {kind, channel, topic});
  ws.send(JSON.stringify({
    type: "broadcast",
    kind,
    channel,
    feedType: guessFeedType(topic),
    topic,
    id,
    src: myClientId,
    ts: Date.now(),
    ttl: 6,
    path: []
  }));
}
$("#feedAdd").onclick = () => {
  const t = ($("#feedTopic").value || "").trim();
  if (!t) { toast("请输入订阅主题", "error"); return; }
  if (feedSubs.has(t)) { toast("已订阅该主题", "error"); return; }
  feedSend("feed-subscribe", t);
};
$("#feedClear").onclick = () => {
  for (const t of [...feedSubs]) { feedSend("feed-unsubscribe", t); }
};
// ---- 频道新闻源个性化配置（URL + 解析方式 + 测试按钮；代理凭据始终走环境变量，不进消息）----
const feedConfigModal = $("#feedConfigModal");
let pendingProbe = null;
function savedFeedSource(ch) {
  try { return JSON.parse(localStorage.getItem("p2p_channel_feeds_" + ch) || "null"); } catch { return null; }
}
function openFeedConfig(ch) {
  pendingProbe = null;
  $("#fcmChannel").textContent = ch;
  // 损坏的本地数据不能让订阅配置弹窗抛异常（与其他 localStorage 读取一致地兜底）
  const saved = savedFeedSource(ch);
  $("#fcmUrl").value = (saved && saved.newsUrl) || "";
  $("#fcmParser").value = (saved && saved.newsParser) || "rss";
  $("#fcmStatus").textContent = "";
  feedConfigModal.classList.toggle("hidden", false);
}
function closeFeedConfigModal() {
  pendingProbe = null;
  feedConfigModal.classList.add("hidden");
}
function feedConfigSend(type) {
  pendingProbe = null;
  const config = type === 'channel-feeds-reset' ? null : {newsUrl: $('#fcmUrl').value.trim(), newsParser: $('#fcmParser').value};
  if (currentType === 'private') {
    if (type !== 'feed-probe') commitFeedSource(chanKey(), config);
    return;
  }
  if (!publicReady()) { toast("未连接", "error"); return; }
  const id = feedRequestId();
  if (type === "feed-probe") {
    pendingProbe = { id, channel: currentChannel };
    $("#fcmStatus").textContent = "测试中…";
  } else feedRequests.set(id, {kind:type, channel:currentChannel, config});
  ws.send(JSON.stringify({
    type,
    channel: currentChannel,
    ...config,
    id,
    ts: Date.now(),
  }));
}
$("#feedConfig").onclick = () => openFeedConfig(chanKey());
$("#fcmClose").onclick = closeFeedConfigModal;
$("#fcmTest").onclick = () => feedConfigSend("feed-probe");
$("#fcmSave").onclick = () => {
  const url = $("#fcmUrl").value.trim();
  if (!url) { toast("请输入新闻源 URL", "error"); return; }
  feedConfigSend('channel-feeds-set');
};
$('#fcmReset').onclick = () => feedConfigSend('channel-feeds-reset');
function commitFeedSource(channel, config) {
  const key = 'p2p_channel_feeds_' + channel;
  if (config) localStorage.setItem(key, JSON.stringify(config));
  else localStorage.removeItem(key);
  if (channel !== chanKey()) return;
  if (config) {
    closeFeedConfigModal();
    toast('已保存该频道新闻源配置', 'info');
  } else {
    $('#fcmUrl').value = '';
    $('#fcmParser').value = 'rss';
    $('#fcmStatus').textContent = '已重置为默认';
  }
}
$("#feedTopic").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); $("#feedAdd").click(); }
});
function renderFeedList() {
  const box = $("#feedList");
  box.textContent = "";
  for (const t of feedSubs) {
    const chip = document.createElement("span");
    chip.className = "feedTag " + guessFeedType(t);
    chip.textContent = (guessFeedType(t) === "stock" ? "📈 " : "📰 ") + t;
    const x = document.createElement("button");
    x.textContent = "✕";
    x.className = "feed-del";
    x.onclick = () => feedSend('feed-unsubscribe', t);
    chip.appendChild(x);
    box.appendChild(chip);
  }
}
function feedSysText(m) {
  if (m.kind === "feed-quote" || m.type === "feed-quote" || (m.quote && m.ticker)) {
    const q = m.quote || {};
    return "股票代码:" + m.ticker + " 实时价格:" + String(q.price) + " 涨跌幅:" + String(q.pct) + '%';
  }
  return (m.item && m.item.title) || m.topic || "";
}
// 新闻的时间取 item.pubDate（抓取/发布的真实时间），无 pubDate 时回退到帧时间 m.ts
function newsTime(m) {
  const p = Number(m && m.item && m.item.pubDate) || 0;
  return p ? p : (m && m.ts ? m.ts : 0);
}
// 渲染新闻正文：仅认可 <a>（链接）与 <img>（图片）两个标签，其余标签一律过滤，样式去掉，
// 仅保留其文字内容。一切内容经由新建节点注入，杜绝脚本/注入风险（防 peer 传来的原始 HTML）。
function appendRichBody(parent, html) {
  const doc = new DOMParser().parseFromString("<div>" + String(html || "") + "</div>", "text/html");
  const root = doc.body.firstChild;
  const danger = (u) => /^(?:javascript|vbscript|data|text):/i.test(String(u || "").trim());
  const walk = (node, target) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { target.appendChild(document.createTextNode(child.nodeValue)); continue; } // 文本
      if (child.nodeType !== 1) continue; // 仅处理元素
      const tag = child.tagName.toLowerCase();
      if (tag === "a") {
        let href = child.getAttribute("href") || "";
        if (danger(href)) href = "";
        const a = document.createElement("a");
        a.className = "feed-link";
        a.target = "_blank";
        a.rel = "noopener";
        a.href = href || "#";
        walk(child, a);
        target.appendChild(a);
      } else if (tag === "img") {
        let s = child.getAttribute("src") || "";
        if (!s || /^data:/i.test(s)) { // 懒加载图片 src 常为空/占位(data: 图)，回退读取 data-src 等属性
          for (const k of ["data-src", "data-original", "data-lazy-src", "data-url"]) {
            const v = child.getAttribute(k);
            if (v) { s = v; break; }
          }
          // 现代响应式图片可能只用 <img srcset="url 1x, url 2x">（无 src），取第一个 URL 兜底
          if (!s) { const ss = (child.getAttribute("srcset") || "").split(",")[0] || ""; s = ss.trim().split(/\s+/)[0] || ""; }
        }
        if (danger(s)) s = "";
        if (s) {
          const im = document.createElement("img");
          im.className = "feed-img";
          im.src = s;
          im.alt = child.getAttribute("alt") || "";
          target.appendChild(im);
        } else {
          walk(child, target); // 无有效 src 时退化为文本
        }
      } else {
        walk(child, target); // 其余标签过滤，仅保留其内部文字
      }
    }
  };
  walk(root, parent);
}
const feedHistory = new Map();   // channel -> 已收到的 feed-news/feed-quote（内存保留，切回频道时重现）
const newsColor = new Map();     // channel -> 下次新闻用哪种颜色（0/1交替）
function feedHistoryKey(m) {
  return m.channel || DEFAULT_CHANNEL;
}
function noteFeed(m) {
  const ch = feedHistoryKey(m);
  let arr = feedHistory.get(ch);
  if (!arr) { arr = []; feedHistory.set(ch, arr); }
  arr.push(m);
  // 按发布时间升序（旧在上、新在下）稳定排序，保证切回频道 store 重建时 RSS 资讯与聊天按时间对齐
  arr.sort((a, b) => newsTime(a) - newsTime(b));
  if (arr.length > 500) arr.splice(0, arr.length - 500); // 封顶防泄漏
}
function clearFeedFor(ch) { feedHistory.delete(ch); }
function nextNewsColor(ch) {
  const cur = newsColor.get(ch) || 0;
  newsColor.set(ch, cur ? 0 : 1);
  return cur ? "color-b" : "color-a";
}
const aiHistory = new Map();   // channel -> 已收到的 ai-reply（内存保留，切回频道时重现）
function noteAi(m) {
  const ch = feedHistoryKey(m);
  let arr = aiHistory.get(ch);
  if (!arr) { arr = []; aiHistory.set(ch, arr); }
  arr.push(m);
  if (arr.length > 500) arr.splice(0, arr.length - 500); // 封顶防泄漏
}
function renderAiReply(m) {
  const box = $("#messages");
  const row = document.createElement("div");
  row.className = "msg ai";
  const who = document.createElement("span");
  who.className = "nick";
  who.textContent = "🤖 AI " + new Date(m.ts).toLocaleTimeString();
  row.appendChild(who);
  const content = document.createElement("span");
  content.className = "content";
  content.textContent = m.text;
  row.appendChild(content);
  box.appendChild(row);
  box.scrollTop = box.scrollHeight;
}

// 一次(时间窗口)收到超过 FEED_GROUP_THRESHOLD 条新闻时，合并成一张“缩略图组”，否则逐条展示
const FEED_GROUP_THRESHOLD = 10;
const FEED_GROUP_WINDOW_MS = 600;
const feedBatch = new Map();   // channel -> 时间窗口内累积的待分组 feed-news
let feedBatchTimer = null;

function queueFeedNews(m) {
  const ch = feedHistoryKey(m);
  let a = feedBatch.get(ch);
  if (!a) { a = []; feedBatch.set(ch, a); }
  a.push(m);
  if (feedBatchTimer) clearTimeout(feedBatchTimer);
  feedBatchTimer = setTimeout(flushFeedBatches, FEED_GROUP_WINDOW_MS);
}

function flushFeedBatches() {
  feedBatchTimer = null;
  const copy = [...feedBatch];
  feedBatch.clear();
  for (const [ch, arr] of copy) {
    // 仅当该批次的频道仍是当前频道才渲染，否则这批新闻已由 noteFeed 写入 feedHistory，
    // 切回该频道时会在 renderChannelFromStore 重现，避免把 A 频道新闻渲染进 B 频道视图（串台）
    if (chanKey() !== ch) continue;
    if (arr.length > FEED_GROUP_THRESHOLD) renderNewsGroup(ch, arr);
    else for (const m of arr) renderSysFeed(m);
  }
}

function renderNewsGroup(ch, items) {
  const box = $("#messages");
  const row = document.createElement("div");
  row.className = "msg sys feed-news group " + nextNewsColor(ch);
  const who = document.createElement("span");
  who.className = "nick";
  who.textContent = "sys:";
  row.appendChild(who);
  const content = document.createElement("div");
  content.className = "content";
  const head = document.createElement("div");
  head.className = "group-head";
  head.textContent = "▸ " + items.length + " 条新闻（点击展开）";
  content.appendChild(head);
  const thumbs = document.createElement("div");
  thumbs.className = "thumbs hidden";
  const sortedItems = [...items].sort((a, b) => {
    const pa = Number(a && a.item && a.item.pubDate) || 0;
    const pb = Number(b && b.item && b.item.pubDate) || 0;
    return pa - pb;
  });
  for (const m of sortedItems) {
    const text = feedSysText(m);
    const t = document.createElement("div");
    t.className = "feed-thumb";
    const a = document.createElement("a");
    a.className = "feed-title";
    if (m.item && m.item.link) { a.href = safeHref(m.item.link) || "#"; a.target = "_blank"; a.rel = "noopener"; }
    a.textContent = (newsTime(m) ? "[" + new Date(newsTime(m)).toLocaleTimeString() + "] " : "") + text;
    t.appendChild(a);
    const desc = (m.item && m.item.desc) || "";
    if (desc) {
      const body = document.createElement("div");
      body.className = "feed-body hidden";
      appendRichBody(body, desc);
      t.appendChild(body);
      a.addEventListener("click", (e) => {
        body.classList.toggle("hidden");
        e.preventDefault();
        e.stopPropagation();
      });
    }
    thumbs.appendChild(t);
  }
  content.appendChild(thumbs);
  row.appendChild(content);
  box.appendChild(row);
  head.addEventListener("click", () => {
    const open = thumbs.classList.toggle("hidden") === false;
    head.textContent = (open ? "▾ " : "▸ ") + items.length + " 条新闻，" + (open ? "点击收起" : "点击展开");
  });
  box.scrollTop = box.scrollHeight;
}

function renderSysFeed(m) {
  const isNews = m.kind === "feed-news" || m.type === "feed-news";
  const text = feedSysText(m);
  const box = $("#messages");
  // 行情：自成一条 sys 消息；按涨跌幅给气泡底色打标（涨=红，跌=灰绿）；|涨跌幅|≥7% 时最新一条加呼吸灯闪烁
  if (!isNews) {
    const chg = Number(m.quote && m.quote.chg);
    const pct = Number(m.quote && m.quote.pct);
    let chgCls = "";
    if (Number.isFinite(chg) && chg !== 0) chgCls = chg > 0 ? " qt-up" : " qt-down";
    const row = document.createElement("div");
    row.className = "msg sys" + chgCls;
    const who = document.createElement("span");
    who.className = "nick";
    who.textContent = "sys:" + new Date(m.ts).toLocaleTimeString();
    row.appendChild(who);
    const content = document.createElement("span");
    content.className = "content";
    content.textContent = text;
    row.appendChild(content);
    box.appendChild(row);
    // 每个股票代码各自的最新一条行情：先熄灭上一节点呼吸灯，再按 |涨跌幅|≥7% 决定本代码最新气泡是否呼吸
    const ticker = String(m.ticker || "?");
    const prev = quoteBreathByTicker.get(ticker);
    if (prev) prev.classList.remove("qt-breathe");
    if (Number.isFinite(pct) && Math.abs(pct) >= 7) {
      content.classList.add("qt-breathe");
      quoteBreathByTicker.set(ticker, content);
    } else {
      quoteBreathByTicker.delete(ticker);
    }
    box.scrollTop = box.scrollHeight;
    return;
  }
  // 新闻：每条独立成一条 sys 消息，连续两条用不同颜色区分，标题不带下划线
  const ch = m.channel || DEFAULT_CHANNEL;
  const row = document.createElement("div");
  row.className = "msg sys feed-news " + nextNewsColor(ch);
  row.dataset.ts = String(newsTime(m) || 0); // 记录新闻时间，插入时据此对同类 feed-news 行保持时间序
  const who = document.createElement("span");
  who.className = "nick";
  who.textContent = "sys:" + (newsTime(m) ? " " + new Date(newsTime(m)).toLocaleTimeString() : "");
  row.appendChild(who);
  const content = document.createElement("span");
  content.className = "content";
  const titleLine = document.createElement("a");
  titleLine.href = "#";
  titleLine.className = "feed-title";
  if (m.item && m.item.link) {
    titleLine.href = safeHref(m.item.link) || "#";
    titleLine.target = "_blank";
    titleLine.rel = "noopener";
  }
  titleLine.textContent = text;
  const body = document.createElement("div");
  body.className = "feed-body hidden";
  const desc = (m.item && m.item.desc) || "";
  if (desc) {
    appendRichBody(body, desc);
    content.appendChild(titleLine);
    content.appendChild(body);
    titleLine.addEventListener("click", (e) => {
      body.classList.toggle("hidden");
      titleLine.textContent = (body.classList.contains("hidden") ? "" : "▾ ") + text;
      e.preventDefault();
      e.stopPropagation();
    });
  } else {
    content.appendChild(titleLine);
  }
  row.appendChild(content);
  insertFeedRowInTimeOrder(box, row);
  box.scrollTop = box.scrollHeight;
}

// 把一条 feed-news 行插入消息列表，使其相对其他 feed-news 行按时间升序（旧在上、新在下）排列。
// RSS 源到达顺序/批次抖动不保证升序，直接 append 会按到达次序排，故用插入定位保证实时渲染与
// 历史重建一致的时间序：从顶部找到第一条时间 ≥ 本行的 feed-news 并插到其前，找不到则放在末尾。
function insertFeedRowInTimeOrder(box, row) {
  const ts = Number(row.dataset.ts) || 0;
  for (let i = 0; i < box.children.length; i++) {
    const n = box.children[i];
    if (n.classList.contains("feed-news")) {
      const nt = Number(n.dataset.ts) || 0;
      if (nt >= ts) { box.insertBefore(row, n); return; }
    }
  }
  box.appendChild(row);
}

restoreFeedSubsFor(DEFAULT_CHANNEL);
renderFeedList();
// 仅公开推荐频道显示订阅栏
$("#feedBar").classList.add("hidden");

const toolsToggle = $("#toolsToggle");
const panels = [["emojiPanel", "emojiBtn"], ["favPanel", "favToggle"], ["colorPanel", "colorBtn"]];
function closeTools() {
  toolsToggle.ariaExpanded = "false";
  for (const [id] of panels) $("#" + id).classList.add("hidden");
}
toolsToggle.onclick = () => {
  if (toolsToggle.ariaExpanded === "true") return closeTools();
  $("#input").blur();
  toolsToggle.ariaExpanded = "true";
};
$("#input").addEventListener("focus", () => {
  if (toolsToggle.ariaExpanded === "true") closeTools();
});
$("#messages").addEventListener("click", closeTools, true);
window.matchMedia?.("(max-width: 767px)").addEventListener("change", closeTools);

document.addEventListener("click", (e) => {
  panels.forEach(([pn, btn]) => {
    const p = $("#" + pn);
    if (p.classList.contains("hidden")) return;
    if (!p.contains(e.target) && e.target.id !== btn) p.classList.add("hidden");
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  resetMessageActions();
  closeTools();
});
$("#colorBtn").onclick = () => $("#colorPanel").classList.toggle("hidden");
function toggleEmojiPanel() {
  $("#emojiPanel").classList.toggle("hidden");
}
$("#emojiBtn").onclick = toggleEmojiPanel;
const EMOJIS = ["😀","😁","😂","🤣","😊","😍","😘","😎","😜","🤔","😴","🤩","😇","🙂","🙃","😉","😌","😒","😏","🙄","😬","😐","😯","😪","😓","😥","😭","😢","😡","😠","😤","😱","😨","😰","😳","🤯","😇","🥳","🥺","😷","🤒","🤕","🤢","🤮","🤧","😺","😸","😹","😻","😼","😽","🙀","😿","😾","👍","👎","👌","✌️","🤞","🤟","🤘","👏","🤝","🙏","💪","👋","🤚","🖐️","✋","👉","👈","👆","👇","👊","✊","🤛","🤜","🫶","👀","👁️","👃","👄","👂","🦷","💅","🦾","🦿","🦶","❤️","💔","❣️","💕","💞","💓","💗","💖","💘","💝","💜","💙","💚","💛","🧡","🖤","🤍","🤎","✨","⭐","🌟","💫","🔥","💥","☄️","🌈","⚡","🎉","🎊","🎈","🎁","💐","🌸","🌹","🌺","🌻","🌞","🌙","⭐","☀️","🍎","🍊","🍋","🍌","🍉","🍇","🍓","🍒","🍑","🍍","🥭","🍕","🍔","🍟","🌭","🍿","🍩","🍪","🍰","🎂","🍦","🍭","🍬","🍫","🥤","🍺","🍷","🍸","🛠️","🔧","🔨","⚒️","🧰","🎨","📷","📁","📎","📂","🗂️","📌","🔖","📚","📖","🔒","🔓","🔑","🔨","⚙️","🔭","🔬","⏰","📅","🗓️","📈","📉","💻","🖥️","⌨️","🖨️","📱","📲","🕹️","🎮","🎲","🧩","🎤","🎧","🎷","🎸","🎻","🏀","⚽","🏈","🎾","🏐","🏓","🏸","🏏","🎽","🏊","🚴","🚗","🚕","🚌","🚑","🚓","🏍️","🚲","✈️","🚀","🚁","⛵","🚢","🌍","🌎","🌟","💫","☁️","🌤️","⛅","🌧️","⛈️","🌨️","❄️","☃️","🌬️","💨","🌊"];
EMOJIS.forEach((e) => {
  const b = document.createElement("button");
  b.textContent = e;
  b.onclick = () => insertEmoji(e);
  b.tabIndex = -1;
  $("#emojiGridDef").appendChild(b);
});
function insertEmoji(e) {
  const el = $("#input");
  if (toolsToggle.ariaExpanded !== "true") el.focus();
  el.setRangeText(e, el.selectionStart, el.selectionEnd, "end");
}

// ---- 自定义表情包：保存在本地 localStorage，聊天气泡右键收藏 + 本地上传 ----
const CUSTOM_EMOJI_KEY = "p2p_custom_emojis";
const CUSTOM_EMOJI_MAX = 2 * 1024 * 1024; // 单张压缩后 dataUrl 上限（2MB）
function loadCustomEmojis() {
  try { return JSON.parse(localStorage.getItem(CUSTOM_EMOJI_KEY) || "[]"); } catch { return []; }
}
function saveCustomEmojis(arr) {
  try { localStorage.setItem(CUSTOM_EMOJI_KEY, JSON.stringify(arr)); } catch { }
}
// 把 Blob 压缩成小缩略图 dataUrl（自定义表情用于本地缩略图展示与即时发送）
function compressImageBlob(blob, maxSide) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / img.width, maxSide / img.height);
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      let mime = "image/jpeg";
      if (blob.type === "image/png") mime = "image/png";
      else if (blob.type === "image/webp") mime = "image/webp";
      else if (blob.type === "image/gif") mime = "image/gif";
      resolve({ dataUrl: c.toDataURL(mime, 0.85), mime });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image decode failed")); };
    img.src = url;
  });
}
// 添加到自定义表情集合：同一路径去重，超过配额提示
function addCustomEmoji(dataUrl, mime, name) {
  const arr = loadCustomEmojis();
  if (arr.some((e) => e.dataUrl === dataUrl)) return arr;
  arr.push({ id: Date.now() + "_" + Math.random().toString(36).slice(2, 7), dataUrl, mime, name });
  if (arr.reduce((s, e) => s + e.dataUrl.length, 0) > 5 * 1024 * 1024) {
    while (arr.length && arr.reduce((s, e) => s + e.dataUrl.length, 0) > 4.5 * 1024 * 1024) arr.shift();
    toast("自定义表情较多，自动清理最早的表情，请谨慎上传大图", "warn");
  }
  saveCustomEmojis(arr);
  return arr;
}
// 统一收藏入口：传入 Blob（来自聊天气泡文件或本地上传）
async function collectCustomEmoji(blob, name) {
  if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(blob.type)) { toast("仅支持 PNG/JPEG/GIF/WebP 图片", "error"); return; }
  try {
    const { dataUrl, mime } = await compressImageBlob(blob, 320);
    addCustomEmoji(dataUrl, mime, name || "custom-emoji.png");
    renderCustomEmojiGrid();
    toast("已收藏为自定义表情", "ok");
  } catch {
    toast("自定义表情处理失败", "error");
  }
}
// dataUrl 转回 Blob 用于发送；对损坏/非 data: 的值做防御，避免 atob 抛异常
function dataUrlToBlob(dataUrl, mime) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return null;
  const parts = dataUrl.split(",");
  if (parts.length < 2 || !parts[1]) return null;
  let bin;
  try { bin = atob(parts[1]); } catch { return null; }
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
function renderCustomEmojiGrid() {
  const list = $("#customEmojiList");
  list.innerHTML = "";
  const arr = loadCustomEmojis();
  if (!arr.length) return;
  arr.forEach((e) => {
    const wrap = document.createElement("div");
    wrap.className = "custom-emoji-item";
    const img = document.createElement("img");
    img.src = e.dataUrl;
    img.alt = e.name || "";
    img.title = e.name || "自定义表情";
    img.onclick = () => {
      const blob = dataUrlToBlob(e.dataUrl, e.mime || "image/png");
      if (!blob) { toast("表情数据损坏，无法发送", "error"); return; }
      sendImageBlob(blob, e.name || "custom-emoji.png", e.mime || "image/png");
    };
    const del = document.createElement("button");
    del.className = "custom-emoji-del";
    del.textContent = "✕";
    del.title = "删除";
    del.onclick = (ev) => {
      ev.stopPropagation();
      const next = loadCustomEmojis().filter((i) => i.id !== e.id);
      saveCustomEmojis(next);
      renderCustomEmojiGrid();
    };
    wrap.appendChild(img);
    wrap.appendChild(del);
    list.appendChild(wrap);
  });
}
// 本地上传
$("#customEmojiUpload").onclick = () => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.onchange = async () => {
    const f = input.files[0];
    input.value = "";
    if (f) await collectCustomEmoji(f, f.name);
  };
  input.click();
};
// tab 切换
function switchEmojiTab(custom) {
  $("#emojiTabDef").classList.toggle("active", !custom);
  $("#emojiTabCustom").classList.toggle("active", custom);
  $("#emojiGridDef").classList.toggle("hidden", custom);
  $("#emojiGridCustom").classList.toggle("hidden", !custom);
  if (custom) renderCustomEmojiGrid();
}
$("#emojiTabDef").onclick = () => switchEmojiTab(false);
$("#emojiTabCustom").onclick = () => switchEmojiTab(true);
