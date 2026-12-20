import { randomBytes } from "node:crypto";

export const TTL_DEFAULT = 6;
export const MAX_TEXT = 4000;
export const DEFAULT_CHANNEL = "general";
export const CHANNEL_RE = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,32}$/;

export function isValidChannel(ch) {
  return typeof ch === "string" && CHANNEL_RE.test(ch);
}

export function normalizeChannel(msg) {
  return isValidChannel(msg && msg.channel) ? msg.channel : DEFAULT_CHANNEL;
}

const session = `s${randomBytes(12).toString("hex")}`;
const seq = Object.create(null);
function nextSeq(nodeId) {
  seq[nodeId] = (seq[nodeId] || 0) + 1;
  return seq[nodeId];
}

export function makeId(nodeId) {
  return `${nodeId}:${nextSeq(nodeId)}:${session}`;
}

export function parseSeqFromId(id) {
  if (typeof id !== "string") return null;
  const m = /^[^:]+:(\d+):[^:]+$/.exec(id);
  return m && Number.isSafeInteger(Number(m[1])) ? Number(m[1]) : null;
}

export const isValidMessageId = id => typeof id === 'string' && id.length > 0 && id.length <= 512;

export function isValidChat(m) {
  if (!m || m.type !== "chat") return false;
  if (!isValidMessageId(m.id)) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.nick !== "string" || m.nick.length === 0) return false;
  if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > MAX_TEXT) return false;
  return Number.isInteger(m.ts);
}

export function isValidRecallBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "recall") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.msgId !== "string" || m.msgId.length === 0) return false;
  if (!isValidChannel(m.channel)) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidVersionUpdateBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "version-update") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.build) || m.build <= 0) return false;
  if (typeof m.zip !== "string" || m.zip.length === 0) return false;
  if (typeof m.host !== "string" || m.host.length === 0) return false;
  if (!Number.isInteger(m.port) || m.port <= 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidBroadcast(m) {
  if (!m || m.type !== "broadcast") return false;
  if (!isValidMessageId(m.id)) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.nick !== "string" || m.nick.length === 0) return false;
  if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > MAX_TEXT) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidRenameBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "rename") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.nick !== "string" || m.nick.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidCountBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "count") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.count)) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidPresenceBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "presence") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Array.isArray(m.nicks) || m.nicks.some((n) => typeof n !== "string" || n.length === 0)) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidReadBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "read") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (typeof m.msgId !== "string" || m.msgId.length === 0) return false;
  if (typeof m.author !== "string" || m.author.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

// fileId 最终被拼接进数据目录路径(file.store 的 join(dir, fileId))，必须阻止路径穿越。
// 允许应用自身格式(如 c-a:1:aa、img<base36>、f<base36>)所用到的字符，但拒绝路径分隔符、空字符、
// .. 与反斜杠等任何可能改变路径解析的内容，防止跨目录写文件。
export function isSafeFileId(fileId) {
  if (typeof fileId !== "string" || fileId.length === 0 || fileId.length > 128) return false;
  if (/[\\/\u0000-\u001f\u007f]/.test(fileId)) return false;   // 目录/路径分隔符与控制字符一律拒绝
  if (fileId.includes("..")) return false;                      // 上级目录穿越
  // 只允许文件名安全字符集：字母、数字、: - _ 与单个点
  return /^[A-Za-z0-9:._-]+$/.test(fileId);
}

export function isValidFileMetaBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "file-meta") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.clientId !== "string" || m.clientId.length === 0) return false;
  if (!isSafeFileId(m.fileId)) return false;
  if (typeof m.name !== "string" || m.name.length === 0) return false;
  if (typeof m.mime !== "string" || m.mime.length === 0) return false;
  if (typeof m.size !== "number" || !Number.isInteger(m.size) || m.size < 0) return false;
  if (typeof m.chunks !== "number" || !Number.isInteger(m.chunks) || m.chunks < 0) return false;
  if (typeof m.srcNick !== "string") return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidFilePartBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "file-part") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!isSafeFileId(m.fileId)) return false;
  if (!Number.isInteger(m.idx) || m.idx < 0) return false;
  if (typeof m.payload !== "string" || m.payload.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

export function isValidFileRequestBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "file-request") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!isSafeFileId(m.fileId)) return false;
  if (!Array.isArray(m.missing) || m.missing.length === 0) return false;
  if (m.missing.length > 8192) return false;
  if (m.missing.some((i) => !Number.isInteger(i) || i < 0)) return false;
  return true;
}

export function isValidFileCancelBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "file-cancel") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!isSafeFileId(m.fileId)) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidChannelAnnounceBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "channel-announce") return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidChannelInterestBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "channel-interest") return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Array.isArray(m.channels) || m.channels.length === 0) return false;
  if (m.channels.some((c) => !isValidChannel(c))) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

// C4：ident 新鲜度窗口（低风险 wall-clock 检查）。ident 是身份公告帧，新鲜才有意义；
// 拒绝「明显过旧」的 ts 防重放过期身份，同时保留时钟漂移容忍（未来偏差）。
// 形状校验(isValidIdentBroadcast)与新鲜度判定位分离：新鲜度依赖 now，故做成独立纯函数便于测试与复用。
export const IDENT_MAX_AGE_MS = 5 * 60 * 1000;   // 拒绝超过 5 分钟的旧 ident
export const RECALL_MAX_AGE_MS = 2 * 60 * 1000;  // 撤回时间窗：超过 2 分钟的 ts 拒绝
export const IDENT_MAX_SKEW_MS = 2 * 60 * 1000;  // 容忍最多 2 分钟的未来时钟漂移

export function isFreshIdent(m, now) {
  if (!Number.isInteger(m && m.ts)) return false;
  const at = Number.isFinite(now) ? now : Date.now();
  const diff = at - m.ts;
  if (diff > IDENT_MAX_AGE_MS) return false;    // 太旧：过期重放
  if (diff < -IDENT_MAX_SKEW_MS) return false;  // 未来偏差超出容忍
  return true;
}

export function isValidIdentBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "ident") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.pub !== "string" || m.pub.length === 0) return false;
  if (typeof m.fp !== "string" || m.fp.length === 0) return false;
  if (typeof m.nick !== "string" && m.nick !== undefined) return false;
  if (typeof m.sig !== "string" || m.sig.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path) && m.path.length > 0;
}

function isValidDeleteControlBase(m, kind) {
  if (!m || m.type !== "broadcast" || m.kind !== kind) return false;
  if (!isValidChannel(m.channel) || m.channel === DEFAULT_CHANNEL) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidChannelDeleteProposeBroadcast(m) {
  if (!isValidDeleteControlBase(m, "channel-delete-propose")) return false;
  return Array.isArray(m.voters) && m.voters.length > 0 && m.voters.every((v) => typeof v === "string" && v.length > 0);
}

export function isValidChannelDeleteAgreeBroadcast(m) {
  if (!isValidDeleteControlBase(m, "channel-delete-agree")) return false;
  return typeof m.reqId === "string" && m.reqId.length > 0;
}

export function isValidChannelDeleteDoneBroadcast(m) {
  if (!isValidDeleteControlBase(m, "channel-delete-done")) return false;
  return typeof m.reqId === "string" && m.reqId.length > 0;
}

function isValidHistorySyncBase(m, kind) {
  if (!m || m.type !== "broadcast" || m.kind !== kind) return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidHistorySyncRequestBroadcast(m) {
  if (!isValidHistorySyncBase(m, "history-sync-request")) return false;
  return Array.isArray(m.ids);
}

export function isValidHistorySyncReplyBroadcast(m) {
  if (!isValidHistorySyncBase(m, "history-sync-reply")) return false;
  // 限制对端单次回传的消息数量，防止恶意超大 messages 数组造成内存与逐条落盘放大
  return Array.isArray(m.messages) && m.messages.length <= 2000;
}

const FEED_TYPES = new Set(["news", "stock"]);

function isValidFeedBase(m, kind, needType, needTopic = true) {
  if (!m || m.type !== "broadcast" || m.kind !== kind) return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  if (!Array.isArray(m.path)) return false;
  if (needTopic && (typeof m.topic !== "string" || m.topic.length === 0)) return false;
  if (needType && !FEED_TYPES.has(m.feedType)) return false;
  return true;
}

export function isValidFeedSubscribeBroadcast(m) {
  return isValidFeedBase(m, "feed-subscribe", true, true);
}

export function isValidFeedUnsubscribeBroadcast(m) {
  return isValidFeedBase(m, "feed-unsubscribe", true, true);
}



export function isValidFeedNewsBroadcast(m) {
  if (!isValidFeedBase(m, "feed-news", false, true)) return false;
  if (!m.item || typeof m.item !== "object") return false;
  if (typeof m.item.title !== "string" || m.item.title.length === 0) return false;
  if (typeof m.item.link !== "string" || m.item.link.length === 0) return false;
  return typeof m.item.hash === "string" && m.item.hash.length > 0;
}

export function isValidFeedQuoteBroadcast(m) {
  if (!isValidFeedBase(m, "feed-quote", false, false)) return false;
  if (typeof m.ticker !== "string" || m.ticker.length === 0) return false;
  if (!m.quote || typeof m.quote !== "object") return false;
  if (!Number.isFinite(m.quote.price) || !Number.isFinite(m.quote.chg) || !Number.isFinite(m.quote.pct)) return false;
  return Number.isInteger(m.quote.ts);
}

export function isValidChatAtAiBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "chat-at-ai") return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > MAX_TEXT) return false;
  if (typeof m.reqId !== "string" || m.reqId.length === 0) return false;
  if (typeof m.src !== "string" || m.src.length === 0) return false;
  if (typeof m.nick !== "string") return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}

export function isValidAiReplyBroadcast(m) {
  if (!m || m.type !== "broadcast" || m.kind !== "ai-reply") return false;
  if (!isValidChannel(m.channel)) return false;
  if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > MAX_TEXT) return false;
  if (typeof m.reqId !== "string" || m.reqId.length === 0) return false;
  if (typeof m.prompt !== "string" || m.prompt.length === 0) return false;
  if (!Number.isInteger(m.ts)) return false;
  if (!Number.isInteger(m.ttl) || m.ttl < 0) return false;
  return Array.isArray(m.path);
}
