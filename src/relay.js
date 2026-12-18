import { normalizeChannel, DEFAULT_CHANNEL, parseSeqFromId } from "./message.js";

export function createRelay({ selfId, getNeighbors = () => [], sendToNeighbor, forwardToBrowser, onCount, onRename, onPresence, onRead, onFileMeta, onFilePart, onFileRequest, onFileCancel, onIdent, onChannelAnnounce, onChannelInterest, onChannelDeletePropose, onChannelDeleteAgree, onChannelDeleteDone, onRecall, onVersionUpdate, onFeedSubscribe, onFeedUnsubscribe, onFeedForwarded, onChatAtAi, onAiReply, dedup, cursor }) {
  const { maxPerSrc = 1000, maxTotal = 20000 } = dedup || {};
  const sourceLimit = Math.min(maxPerSrc, maxTotal);
  const { win = 64 } = cursor || {};
  const srcSeen = new Map(); // source -> bounded IDs and per-kind sequence windows
  let clock = 0;
  let total = 0;

  const heat = new Map(); // topic(clientId|src) -> Map<neighborId, lastSeenTs>
  const heatTtl = 30000;
  const heatMax = 10000;
  const PROBE_TTL = 2;

  const interest = new Map();
  const interestTtl = 30000;
  const interestMax = 10000;

  function srcOf(msg) {
    const { id } = msg;
    if (msg.kind === undefined && msg.clientId) {
      return `chat:${normalizeChannel(msg)}:${msg.clientId}`;
    }
    const session = /^([^:]+):\d+:(s[0-9a-f]{24})$/.exec(id);
    if (session) return `${session[1]}:${session[2]}`;
    const i = id.indexOf(":");
    return i < 0 ? id : id.slice(0, i);
  }

  function evictOldestSource() {
    let oldest = null;
    let oldestKey = null;
    for (const [k, b] of srcSeen) {
      if (!oldest || b.last < oldest.last) { oldest = b; oldestKey = k; }
    }
    if (oldestKey !== null) {
      total -= oldest.ids.size;
      srcSeen.delete(oldestKey);
    }
  }

  function track(msg) {
    const { id } = msg;
    if (!id || sourceLimit <= 0) return true;
    const src = srcOf(msg);
    let b = srcSeen.get(src);
    if (!b) { b = { ids: new Map(), last: 0, cursors: {} }; srcSeen.set(src, b); }
    b.last = ++clock;
    if (b.ids.has(id)) return false;
    // Kind disambiguates file:123:0 (part zero) from a node named file.
    const sequenced = msg.kind === "presence" || msg.kind === "count" ||
      (msg.kind === undefined && !msg.clientId);
    if (sequenced && !cursorAccepted(b.cursors, msg.kind ?? "simple", id)) return false;
    b.ids.set(id, 0);
    total += 1;
    if (b.ids.size > sourceLimit) { b.ids.delete(b.ids.keys().next().value); total -= 1; }
    while (total > maxTotal) evictOldestSource();
    return true;
  }

  function cursorAccepted(cursors, kind, id) {
    const seq = parseSeqFromId(id);
    if (seq == null) return true;
    const b = cursors[kind] ??= { high: 0, winSet: new Set() };
    if (b.winSet.has(seq)) return false;
    if (b.high - seq >= win) return false;
    b.winSet.add(seq);
    if (seq > b.high) b.high = seq;
    for (const s of b.winSet) if (b.high - s >= win) b.winSet.delete(s);
    return true;
  }

  function topicOf(msg) {
    if (typeof msg.clientId === "string" && msg.clientId) return msg.clientId;
    if (typeof msg.src === "string" && msg.src) return msg.src;
    return "";
  }

  function warm(topic, nid, now) {
    let m = heat.get(topic);
    if (!m) {
      if (heat.size >= heatMax) heat.clear();
      m = new Map();
      heat.set(topic, m);
    }
    m.set(nid, now);
    if (m.size > 500) m.clear();
  }

  function prune(now) {
    for (const [topic, m] of heat) {
      for (const [nid, ts] of m) if (now - ts > heatTtl) m.delete(nid);
      if (m.size === 0) heat.delete(topic);
    }
  }

  function interestWarm(channel, nid, now) {
    if (!nid) return;
    let m = interest.get(channel);
    if (!m) {
      if (interest.size >= interestMax) interest.delete([...interest.keys()][0]);
      m = new Map();
      interest.set(channel, m);
    }
    m.set(nid, now);
  }
  function interestPrune(now) {
    for (const [channel, m] of interest) {
      for (const [nid, ts] of m) if (now - ts > interestTtl) m.delete(nid);
      if (m.size === 0) interest.delete(channel);
    }
  }

  return {
    channelSubscribers(channel) {
      const m = interest.get(channel);
      return m ? [...m.keys()] : [];
    },
    incoming(msg, fromId, { echo = true } = {}) {
      if (!msg || typeof msg.id !== "string" || !track(msg)) return;

      // 加热：从邻居 fromId 收到该发送者（topic）的消息 → 记为热邻居
      const topic = topicOf(msg);
      const now = Date.now();
      if (topic && fromId) {
        warm(topic, fromId, now);
        prune(now);
      }

      const path = Array.isArray(msg.path) ? msg.path : [];
      const ttl = Number.isInteger(msg.ttl) ? msg.ttl : 6;

      if (msg.kind === "channel-announce") {
        if (onChannelAnnounce) onChannelAnnounce(msg);
      } else if (msg.kind === "channel-interest") {
        const now = Date.now();
        if (onChannelInterest) onChannelInterest(msg);
        if (Array.isArray(msg.channels)) {
          for (const c of msg.channels) interestWarm(c, fromId, now);
          interestPrune(now);
        }
      } else if (msg.kind === "channel-delete-propose") {
        if (onChannelDeletePropose) onChannelDeletePropose(msg);
      } else if (msg.kind === "channel-delete-agree") {
        if (onChannelDeleteAgree) onChannelDeleteAgree(msg);
      } else if (msg.kind === "channel-delete-done") {
        if (onChannelDeleteDone) onChannelDeleteDone(msg);
      } else if (msg.kind === "count") {
        if (onCount) onCount(msg);
      } else if (msg.kind === "rename") {
        if (onRename) onRename(msg);
      } else if (msg.kind === "presence") {
        if (onPresence) onPresence(msg);
      } else if (msg.kind === "read") {
        if (onRead) onRead(msg);
      } else if (msg.kind === "ident") {
        if (onIdent) onIdent(msg);
      } else if (msg.kind === "file-meta") {
        if (onFileMeta) onFileMeta(msg);
      } else if (msg.kind === "file-part") {
        if (onFilePart) onFilePart(msg);
      } else if (msg.kind === "file-request") {
        if (onFileRequest) onFileRequest(msg);
      } else if (msg.kind === "file-cancel") {
        if (onFileCancel) onFileCancel(msg);
      } else if (msg.kind === "feed-subscribe") {
        if (onFeedSubscribe) onFeedSubscribe(msg);
      } else if (msg.kind === "feed-unsubscribe") {
        if (onFeedUnsubscribe) onFeedUnsubscribe(msg);
      } else if (msg.kind === "feed-news" || msg.kind === "feed-quote") {
        if (onFeedForwarded) onFeedForwarded(msg);
      } else if (msg.kind === "chat-at-ai") {
        if (onChatAtAi) onChatAtAi(msg);
      } else if (msg.kind === "ai-reply") {
        if (onAiReply) onAiReply(msg);
      } else if (msg.kind === "recall") {
        if (onRecall) onRecall(msg);
      } else if (msg.kind === "version-update") {
        if (onVersionUpdate) onVersionUpdate(msg);
      } else if (echo && forwardToBrowser) {
        forwardToBrowser(msg);
      }

      // 防环 + TTL 上限
      if (path.includes(selfId) || ttl <= 0) return;

      const next = { ...msg, ttl: ttl - 1, path: [...path, selfId] };

      const channel = normalizeChannel(msg);
      if (msg.kind === "presence") {
        const hotset = heat.get(msg.src);
        for (const g of getNeighbors()) {
          if (path.includes(g.id)) continue;
          const isHot = msg.src && hotset && hotset.has(g.id);
          sendToNeighbor(g, isHot ? next : { ...next, ttl: PROBE_TTL });
        }
      } else if (msg.kind === undefined) {
        const cset = interest.get(channel);
        for (const g of getNeighbors()) {
          if (path.includes(g.id)) continue;
          const isInt = channel === DEFAULT_CHANNEL || (cset && cset.has(g.id));
          sendToNeighbor(g, isInt ? next : { ...next, ttl: PROBE_TTL });
        }
      } else {
        for (const g of getNeighbors()) if (!path.includes(g.id)) sendToNeighbor(g, next);
      }
    },
  };
}
