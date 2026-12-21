import test from "node:test";
import assert from "node:assert/strict";
import { CHANNEL_RE } from "./message.js";
import { parseSeqFromId, makeId, isValidChat, isValidBroadcast, isValidCountBroadcast, isValidRenameBroadcast, isValidPresenceBroadcast, isValidReadBroadcast, isValidFileMetaBroadcast, isValidFilePartBroadcast, isValidFileRequestBroadcast, isValidFileCancelBroadcast, isValidIdentBroadcast, isFreshIdent, IDENT_MAX_AGE_MS, TTL_DEFAULT, DEFAULT_CHANNEL, isValidChannel, normalizeChannel, isValidChannelAnnounceBroadcast, isValidChannelInterestBroadcast, isValidChannelDeleteProposeBroadcast, isValidChannelDeleteAgreeBroadcast, isValidChannelDeleteDoneBroadcast, isValidHistorySyncRequestBroadcast, isValidHistorySyncReplyBroadcast, isValidFeedSubscribeBroadcast, isValidFeedUnsubscribeBroadcast, isValidFeedNewsBroadcast, isValidFeedQuoteBroadcast, isSafeFileId, isValidRecallBroadcast, isValidVersionUpdateBroadcast, isValidChatAtAiBroadcast, isValidAiReplyBroadcast } from "./message.js";

test("共享频道规则", () => {
  const api = globalThis.LanChatProtocol;
  assert.ok(api);
  assert.ok(Object.isFrozen(api));
  assert.equal(api.DEFAULT_CHANNEL, "general");
  assert.equal(DEFAULT_CHANNEL, api.DEFAULT_CHANNEL);
  assert.ok(api.CHANNEL_RE instanceof RegExp);
  assert.equal(CHANNEL_RE, api.CHANNEL_RE);
  assert.equal(isValidChannel, api.isValidChannel);
  for (const value of ["a", "123", "项目-1_v2", "一", "\u9fa5", "a".repeat(32)]) {
    assert.equal(isValidChannel(value), true, JSON.stringify(value));
  }
  for (const value of ["", "a".repeat(33), "\u4dff", "\u9fa6", " a", "!", 123, null, ["abc"]]) {
    assert.equal(isValidChannel(value), false, JSON.stringify(value));
  }
});

test("makeId 生成带节点前缀的唯一 id", () => {
  const a = makeId("c-3000");
  const b = makeId("c-3000");
  assert.ok(a.startsWith("c-3000:"));
  assert.notEqual(a, b);
});

test("parseSeqFromId 解析 id 内嵌的每节点单调 seq", () => {
  assert.equal(parseSeqFromId("c-3000:5:ab12cd34"), 5);
  assert.equal(parseSeqFromId("c-3000:123:ff"), 123);
  assert.ok(Number.isInteger(parseSeqFromId(makeId("fresh-node"))));
});

test("parseSeqFromId 对无内嵌 seq 的 id 返回 null", () => {
  assert.equal(parseSeqFromId("file:node:7:part"), null);
  assert.equal(parseSeqFromId("c:123:alice:1700000000000:1"), null);
  assert.equal(parseSeqFromId("node:9007199254740993:x"), null);
  assert.equal(parseSeqFromId("c-3000:5"), null);
  assert.equal(parseSeqFromId("file:file-abc:0"), null);
  assert.equal(parseSeqFromId("plainid"), null);
  assert.equal(parseSeqFromId(""), null);
  assert.equal(parseSeqFromId(null), null);
  assert.equal(parseSeqFromId(undefined), null);
});

test("isValidChat 校验合法帧并拒绝缺字段", () => {
  assert.ok(isValidChat({ id: "a:1", nick: "n", text: "t", ts: 1, type: "chat", clientId: "cl1" }));
  assert.equal(isValidChat({ nick: "n", text: "t", ts: 1, type: "chat" }), false);
  assert.equal(isValidChat({ id: "a:1", text: "t", ts: 1, type: "chat" }), false);
  assert.equal(isValidChat({ id: "a:1", nick: "n", ts: 1, type: "chat" }), false);
});

test("isValidBroadcast 校验节点间转发帧", () => {
  const b = { type: "broadcast", id: "a:1", nick: "n", text: "t", ts: 1, ttl: 6, path: ["c-3000"], clientId: "cl1" };
  assert.ok(isValidBroadcast(b));
  assert.equal(isValidBroadcast({ ...b, ttl: -1 }), false);
  assert.equal(isValidBroadcast({ ...b, path: [] }), false);
  assert.equal(isValidBroadcast({ ...b, type: "chat" }), false);
});

test("isValidCountBroadcast 校验在线计数帧", () => {
  const c = { type: "broadcast", kind: "count", src: "c-3000", count: 2, id: "a:1", ts: 1, ttl: 6, path: ["c-3001"] };
  assert.ok(isValidCountBroadcast(c));
  assert.equal(isValidCountBroadcast({ ...c, kind: "chat" }), false);
  assert.equal(isValidCountBroadcast({ ...c, src: "" }), false);
  assert.equal(isValidCountBroadcast({ ...c, count: "x" }), false);
  assert.equal(isValidCountBroadcast({ ...c, path: [] }), false);
  assert.equal(isValidCountBroadcast({ ...c, type: "chat" }), false);
});

test("isValidChat 要求 clientId", () => {
  const base = { id: "a:1", nick: "n", text: "t", ts: 1, type: "chat", clientId: "cl1" };
  assert.ok(isValidChat(base));
  assert.equal(isValidChat({ ...base, clientId: "" }), false);
  assert.equal(isValidChat({ ...base, text: "", clientId: "cl1" }), false);
});

test("isValidBroadcast 要求 clientId", () => {
  const b = { type: "broadcast", id: "a:1", nick: "n", text: "t", ts: 1, ttl: 6, path: ["c-3000"], clientId: "cl1" };
  assert.ok(isValidBroadcast(b));
  assert.equal(isValidBroadcast({ ...b, clientId: "" }), false);
  assert.equal(isValidBroadcast({ ...b, text: "x".repeat(4001) }), false);
  assert.equal(isValidBroadcast({ ...b, text: "x".repeat(4000) }), true);
});

test("isValidRenameBroadcast 校验改名广播帧", () => {
  const r = { type: "broadcast", kind: "rename", id: "a:1", clientId: "cl1", nick: "newname", ts: 1, ttl: 6, path: ["c-3000"] };
  assert.ok(isValidRenameBroadcast(r));
  assert.equal(isValidRenameBroadcast({ ...r, nick: "" }), false);
  assert.equal(isValidRenameBroadcast({ ...r, kind: "count" }), false);
  assert.equal(isValidRenameBroadcast({ ...r, ttl: -1 }), false);
});

test("isValidPresenceBroadcast 校验昵称在场广播帧", () => {
  const base = { type: "broadcast", kind: "presence", id: "a:1", src: "c-3000", nicks: ["张三", "李四"], ts: 1, ttl: 6, path: ["c-3000"] };
  assert.ok(isValidPresenceBroadcast(base));
  assert.equal(isValidPresenceBroadcast({ ...base, nicks: [""] }), false);
  assert.equal(isValidPresenceBroadcast({ ...base, nicks: "张三" }), false);
  assert.equal(isValidPresenceBroadcast({ ...base, kind: "count" }), false);
  assert.equal(isValidPresenceBroadcast({ ...base, ttl: -1 }), false);
});

test("isValidFileMetaBroadcast 校验文件元信息帧", () => {
  const base = { type: "broadcast", kind: "file-meta", id: "a:1", fileId: "c-a:1:aa", name: "a.pdf", size: 10, mime: "application/pdf", chunks: 1, srcNick: "x", ts: 1, ttl: 6, path: ["c-1"], clientId: "cl" };
  assert.ok(isValidFileMetaBroadcast(base));
  assert.equal(isValidFileMetaBroadcast({ ...base, fileId: "" }), false);
  assert.equal(isValidFileMetaBroadcast({ ...base, chunks: "x" }), false);
  assert.equal(isValidFileMetaBroadcast({ ...base, name: "" }), false);
  assert.equal(isValidFileMetaBroadcast({ ...base, mime: "" }), false);
  assert.equal(isValidFileMetaBroadcast({ ...base, kind: "count" }), false);
  assert.equal(isValidFileMetaBroadcast({ ...base, ttl: -1 }), false);
  assert.equal(isValidFileMetaBroadcast({ ...base, path: [] }), false);
});

test("isSafeFileId 拒绝路径穿越，放行应用自身 fileId 格式", () => {
  // 合法：应用自身生成的 fileId（base36 / 冒号分段）
  assert.ok(isSafeFileId("imgab12cd34"));
  assert.ok(isSafeFileId("fab12cd34"));
  assert.ok(isSafeFileId("c-a:1:aa"));   // 旧节点/其他客户端可能使用冒号分段
  // 非法：路径穿越与分隔符
  assert.equal(isSafeFileId("../../etc/passwd"), false); // ..
  assert.equal(isSafeFileId("a/../b"), false);
  assert.equal(isSafeFileId("a\\b"), false);            // 反斜杠
  assert.equal(isSafeFileId("a/b"), false);             // 正斜杠
  assert.equal(isSafeFileId(".."), false);
  assert.equal(isSafeFileId(""), false);
  assert.equal(isSafeFileId("a\u0000b"), false);        // 空字符
  assert.equal(isSafeFileId("a b"), false);             // 空格/空白
  assert.equal(isSafeFileId(undefined), false);
});

test("isValidFilePartBroadcast 校验分片帧", () => {
  const base = { type: "broadcast", kind: "file-part", id: "file:f:0", src: "c-2", fileId: "f", idx: 0, payload: "aGVsbG8=", ts: 1, ttl: 6, path: ["c-1"] };
  assert.ok(isValidFilePartBroadcast(base));
  assert.equal(isValidFilePartBroadcast({ ...base, idx: -1 }), false);
  assert.equal(isValidFilePartBroadcast({ ...base, payload: "" }), false);
  assert.equal(isValidFilePartBroadcast({ ...base, src: "" }), false);
  assert.equal(isValidFilePartBroadcast({ ...base, kind: "file-meta" }), false);
});

test("isValidFileRequestBroadcast 校验缺片请求帧", () => {
  const base = { type: "broadcast", kind: "file-request", id: "a:1", fileId: "f", missing: [1, 2], ts: 1, ttl: 6, path: ["c-1"] };
  assert.ok(isValidFileRequestBroadcast(base));
  assert.equal(isValidFileRequestBroadcast({ ...base, missing: [] }), false);
  assert.equal(isValidFileRequestBroadcast({ ...base, missing: ["x"] }), false);
  assert.equal(isValidFileRequestBroadcast({ ...base, fileId: "" }), false);
  assert.equal(isValidFileRequestBroadcast({ ...base, kind: "file-part" }), false);
  assert.equal(isValidFileRequestBroadcast({ ...base, missing: Array.from({ length: 8193 }, (_, i) => i) }), false);
  assert.equal(isValidFileRequestBroadcast({ ...base, missing: Array.from({ length: 8192 }, (_, i) => i) }), true);
});

test("isValidFileCancelBroadcast 校验取消帧（合法/非法）", () => {
  const base = { type: "broadcast", kind: "file-cancel", id: "c:1", fileId: "f", ts: 1, ttl: 6, path: ["c-1"] };
  assert.ok(isValidFileCancelBroadcast(base));
  assert.equal(isValidFileCancelBroadcast({ ...base, fileId: "" }), false);
  assert.equal(isValidFileCancelBroadcast({ ...base, id: "" }), false);
  assert.equal(isValidFileCancelBroadcast({ ...base, kind: "file-part" }), false);
  assert.equal(isValidFileCancelBroadcast({ ...base, path: 42 }), false);
});

test("isValidReadBroadcast 校验 read 帧（合法/非法）", () => {
  const base = { type: "broadcast", kind: "read", id: "r1", clientId: "reader1", msgId: "local-a-1", author: "authorA", ts: 100, ttl: 6, path: ["n1"] };
  assert.equal(isValidReadBroadcast(base), true);
  assert.equal(isValidReadBroadcast({ ...base, type: "chat" }), false);
  assert.equal(isValidReadBroadcast({ ...base, kind: "presence" }), false);
  assert.equal(isValidReadBroadcast({ ...base, id: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, clientId: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, msgId: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, author: "" }), false);
  assert.equal(isValidReadBroadcast({ ...base, ts: "x" }), false);
  assert.equal(isValidReadBroadcast({ ...base, ttl: -1 }), false);
  assert.equal(isValidReadBroadcast({ ...base, path: [] }), false);
});

test("isValidIdentBroadcast 校验 ident 帧（合法/非法）", () => {
  const base = { type: "broadcast", kind: "ident", id: "x", src: "A", pub: "abc", fp: "ab12 cd34 ef56 7890", ts: 1, ttl: 6, path: ["n"], sig: "s" };
  assert.equal(isValidIdentBroadcast(base), true);
  assert.equal(isValidIdentBroadcast({ ...base, nick: undefined }), true);
  for (const bad of [
    { ...base, type: "chat" },
    { ...base, kind: "presence" },
    { ...base, id: "" },
    { ...base, fp: "" },
    { ...base, src: "" },
    { ...base, pub: "" },
    { ...base, ts: "x" },
    { ...base, ttl: -1 },
    { ...base, sig: "" },
    { ...base, path: [] },
  ]) assert.equal(isValidIdentBroadcast(bad), false);
});

test("isFreshIdent 新鲜度窗口：拒绝过期重放，容忍时钟漂移（C4）", () => {
  const now = 1_000_000_000_000;
  const mk = (ts) => ({ type: "broadcast", kind: "ident", id: "x", src: "A", pub: "abc", fp: "ab12 cd34 ef56 7890", ts, ttl: 6, path: ["n"], sig: "s" });
  // 合法：当前时刻、近过去、近未来（时钟漂移容忍内）
  assert.equal(isFreshIdent(mk(now), now), true);
  assert.equal(isFreshIdent(mk(now - 60_000), now), true);
  assert.equal(isFreshIdent(mk(now + 60_000), now), true);
  // 过期重放：超过 5 分钟
  assert.equal(isFreshIdent(mk(now - IDENT_MAX_AGE_MS - 1000), now), false);
  // 未来偏差超容忍（>2 分钟）
  assert.equal(isFreshIdent(mk(now + 3 * 60_000), now), false);
  // 非整数/缺失 ts
  assert.equal(isFreshIdent(mk("x"), now), false);
  assert.equal(isFreshIdent({}, now), false);
});

test("normalizeChannel 缺省/非法归 general，合法保留", () => {
  assert.equal(normalizeChannel({}), DEFAULT_CHANNEL);
  assert.equal(normalizeChannel({ channel: "bad ch!" }), DEFAULT_CHANNEL);
  assert.equal(normalizeChannel({ channel: "works" }), "works");
});

test("isValidChannel 校验格式", () => {
  assert.equal(isValidChannel("abc_1-2"), true);
  assert.equal(isValidChannel(""), false);
  assert.equal(isValidChannel("a b"), false);
  assert.equal(isValidChannel("a".repeat(33)), false);
  assert.equal(isValidChannel("项目讨论"), true);
  assert.equal(isValidChannel("项目-1_v2"), true);
  assert.equal(isValidChannel("项目 讨论"), false);
  assert.equal(isValidChannel("项目!专题"), false);
});

test("channel-announce 校验", () => {
  const m = { type: "broadcast", kind: "channel-announce", channel: "proj", src: "c-3000", id: "ca:1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidChannelAnnounceBroadcast(m), true);
  assert.equal(isValidChannelAnnounceBroadcast({ ...m, channel: "" }), false);
});

test("channel-interest 校验", () => {
  const m = { type: "broadcast", kind: "channel-interest", src: "c-3000", channels: ["general", "proj"], id: "ci:1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidChannelInterestBroadcast(m), true);
  assert.equal(isValidChannelInterestBroadcast({ ...m, channels: [] }), false);
});

test("normalizeChannel 对 null/undefined 空值安全", () => {
  assert.equal(normalizeChannel(null), DEFAULT_CHANNEL);
  assert.equal(normalizeChannel(undefined), DEFAULT_CHANNEL);
});

test("channel-interest 拒绝含非法元素的 channels", () => {
  const m = { type: "broadcast", kind: "channel-interest", src: "c-1", channels: ["a", "bad!"], id: "ci:2", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidChannelInterestBroadcast(m), false);
  assert.equal(isValidChannelInterestBroadcast({ ...m, channels: "notarray" }), false);
});

test("channel-announce 拒绝非法 channel", () => {
  const m = { type: "broadcast", kind: "channel-announce", channel: "bad ch!", src: "c-1", id: "ca:2", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidChannelAnnounceBroadcast(m), false);
  assert.equal(isValidChannelAnnounceBroadcast({ ...m, path: "nope" }), false);
});

test("isValidChannel 拒绝非字符串入参", () => {
  assert.equal(isValidChannel(123), false);
  assert.equal(isValidChannel(null), false);
});

const base = { type: "broadcast", id: "d:1", src: "c-a", channel: "proj", ts: 1, ttl: 6, path: [] };

test("channel-delete-propose 合法帧通过", () => {
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", voters: ["c-a", "c-b"] }), true);
});
test("channel-delete-propose 需 voters 非空字符串数组", () => {
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", voters: [] }), false);
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", voters: ["c-a", ""] }), false);
});
test("channel-delete-propose 拒绝 general", () => {
  assert.equal(isValidChannelDeleteProposeBroadcast({ ...base, kind: "channel-delete-propose", channel: "general", voters: ["c-a"] }), false);
});
test("channel-delete-agree / done 合法帧通过", () => {
  const a = { ...base, kind: "channel-delete-agree", reqId: "d:1" };
  const d = { ...base, kind: "channel-delete-done", reqId: "d:1" };
  assert.equal(isValidChannelDeleteAgreeBroadcast(a), true);
  assert.equal(isValidChannelDeleteDoneBroadcast(d), true);
});
test("channel-delete-agree / done 缺 reqId 拒绝", () => {
  assert.equal(isValidChannelDeleteAgreeBroadcast({ ...base, kind: "channel-delete-agree" }), false);
  assert.equal(isValidChannelDeleteDoneBroadcast({ ...base, kind: "channel-delete-done" }), false);
});
test("history-sync-request 合法帧通过", () => {
  const m = { type: "broadcast", kind: "history-sync-request", src: "c-a", channel: "proj", id: "hs:1", ids: ["a:1"], ts: 1, ttl: 6, path: [] };
  assert.equal(isValidHistorySyncRequestBroadcast(m), true);
});
test("history-sync-request 需 ids 为数组、channel 合法、src 非空", () => {
  const base = { type: "broadcast", kind: "history-sync-request", src: "c-a", channel: "proj", id: "hs:1", ids: [], ts: 1, ttl: 6, path: [] };
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, ids: "x" }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, ids: null }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, channel: "bad chan!" }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, src: "" }), false);
  assert.equal(isValidHistorySyncRequestBroadcast({ ...base, ids: ["a:1"] }), true);
});
test("history-sync-reply 合法帧通过，messages 需为数组", () => {
  const ok = { type: "broadcast", kind: "history-sync-reply", src: "c-b", channel: "proj", id: "hs:2", messages: [{ id: "a:1" }], ts: 1, ttl: 6, path: [] };
  assert.equal(isValidHistorySyncReplyBroadcast(ok), true);
  assert.equal(isValidHistorySyncReplyBroadcast({ ...ok, messages: "nope" }), false);
  assert.equal(isValidHistorySyncReplyBroadcast({ ...ok, messages: null }), false);
});

test("feed-subscribe 校验", () => {
  const ok = { type: "broadcast", kind: "feed-subscribe", channel: "proj", feedType: "news", topic: "IT", id: "fs:1", src: "c-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedSubscribeBroadcast(ok), true);
  assert.equal(isValidFeedSubscribeBroadcast({ ...ok, feedType: "music" }), false, "非法 feedType");
  assert.equal(isValidFeedSubscribeBroadcast({ ...ok, topic: "" }), false, "空 topic");
  assert.equal(isValidFeedSubscribeBroadcast({ ...ok, channel: "bad!" }), false, "非法频道");
});

test("feed-unsubscribe 校验", () => {
  const ok = { type: "broadcast", kind: "feed-unsubscribe", channel: "proj", feedType: "stock", topic: "600519", id: "fu:1", src: "c-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedUnsubscribeBroadcast(ok), true);
  assert.equal(isValidFeedUnsubscribeBroadcast({ ...ok, kind: "feed-subscribe" }), false, "kind 错");
});

test("feed-news 校验", () => {
  const ok = { type: "broadcast", kind: "feed-news", channel: "proj", topic: "IT", item: { title: "t", link: "https://x/y", hash: "abc" }, id: "fn:1", src: "g-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedNewsBroadcast(ok), true);
  assert.equal(isValidFeedNewsBroadcast({ ...ok, item: { title: "t" } }), false, "item 缺 hash");
  assert.equal(isValidFeedNewsBroadcast({ ...ok, item: null }), false);
});

test("feed-quote 校验（ticker，无 topic 字段）", () => {
  const ok = { type: "broadcast", kind: "feed-quote", channel: "proj", ticker: "600519", quote: { price: 100, chg: 2, pct: 2.1, ts: 1 }, id: "fq:1", src: "g-1", ts: 1, ttl: 6, path: [] };
  assert.equal(isValidFeedQuoteBroadcast(ok), true);
  assert.equal(isValidFeedQuoteBroadcast({ ...ok, quote: { price: 100 } }), false, "quote 缺失字段");
  assert.equal(isValidFeedQuoteBroadcast({ ...ok, ticker: "" }), false);
});

function validRecall(over) {
  return Object.assign(
    { type: "broadcast", kind: "recall", id: "n1:1:aa", src: "n1",
      clientId: "c-abc", msgId: "n1:2:bb", channel: "今日新闻",
      ts: 1700000000000, ttl: 6, path: ["n1"] },
    over || {}
  );
}

test("isValidRecallBroadcast: 合法帧通过", () => {
  assert.equal(isValidRecallBroadcast(validRecall()), true);
});

test("isValidRecallBroadcast: 非法字段被拒", () => {
  assert.equal(isValidRecallBroadcast(validRecall({ kind: "chat" })), false, "kind 非 recall");
  assert.equal(isValidRecallBroadcast(validRecall({ type: "chat" })), false, "type 非 broadcast");
  assert.equal(isValidRecallBroadcast(validRecall({ msgId: "" })), false, "msgId 空");
  assert.equal(isValidRecallBroadcast(validRecall({ clientId: "" })), false, "clientId 空");
  assert.equal(isValidRecallBroadcast(validRecall({ channel: "bad ch!" })), false, "channel 非法");
  assert.equal(isValidRecallBroadcast(validRecall({ ts: "x" })), false, "ts 非整数");
  assert.equal(isValidRecallBroadcast(validRecall({ path: [] })), false, "path 空");
  assert.equal(isValidRecallBroadcast(validRecall({ ttl: -1 })), false, "ttl 非法");
});

function validVersionUpdate(over) {
  return Object.assign(
    { type: "broadcast", kind: "version-update", id: "n1:1:vv", src: "n1",
      build: 3, zip: "lan-p2p-chat-share-v3-20260910.zip", host: "127.0.0.1",
      port: 43201, ts: 1700000000000, ttl: 6, path: ["n1"] },
    over || {}
  );
}

test("isValidVersionUpdateBroadcast: 合法帧通过", () => {
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate()), true);
});

test("isValidVersionUpdateBroadcast: 非法字段被拒", () => {
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ kind: "chat" })), false, "kind 非 version-update");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ type: "chat" })), false, "type 非 broadcast");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ build: 0 })), false, "build 非正数");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ build: "3" })), false, "build 非整数");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ zip: "" })), false, "zip 空");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ host: "" })), false, "host 空");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ port: 0 })), false, "port 非正数");
  assert.equal(isValidVersionUpdateBroadcast(validVersionUpdate({ path: [] })), false, "path 空");
});

// ---- chat-at-ai 校验 ----
const atAiOk = () => ({
  type: "broadcast",
  kind: "chat-at-ai",
  channel: "general",
  text: "帮我总结今天的新闻",
  src: "c-1",
  nick: "alice",
  reqId: "r1",
  ts: 1000,
  ttl: 6,
  path: [],
});

test("isValidChatAtAiBroadcast 命中合法帧", () => {
  assert.ok(isValidChatAtAiBroadcast(atAiOk()));
});
test("isValidChatAtAiBroadcast 拒绝非法帧", () => {
  assert.equal(isValidChatAtAiBroadcast({ ...atAiOk(), kind: "chat" }), false);
  assert.equal(isValidChatAtAiBroadcast({ ...atAiOk(), text: "" }), false);
  assert.equal(isValidChatAtAiBroadcast({ ...atAiOk(), reqId: "" }), false);
  assert.equal(isValidChatAtAiBroadcast({ ...atAiOk(), text: "x".repeat(4001) }), false);
  assert.equal(isValidChatAtAiBroadcast({ ...atAiOk(), channel: "bad channel!" }), false);
});

// ---- ai-reply 校验 ----
const aiReplyOk = () => ({
  type: "broadcast",
  kind: "ai-reply",
  channel: "general",
  text: "今天新闻要点如下……",
  prompt: "帮我总结今天的新闻",
  reqId: "r1",
  nick: "AI",
  ts: 2000,
  ttl: 6,
  path: [],
});

test("isValidAiReplyBroadcast 命中合法帧", () => {
  assert.ok(isValidAiReplyBroadcast(aiReplyOk()));
});
test("isValidAiReplyBroadcast 拒绝非法帧", () => {
  assert.equal(isValidAiReplyBroadcast({ ...aiReplyOk(), kind: "chat" }), false);
  assert.equal(isValidAiReplyBroadcast({ ...aiReplyOk(), text: "" }), false);
  assert.equal(isValidAiReplyBroadcast({ ...aiReplyOk(), reqId: "" }), false);
  assert.equal(isValidAiReplyBroadcast({ ...aiReplyOk(), prompt: "" }), false);
  assert.equal(isValidAiReplyBroadcast({ ...aiReplyOk(), text: "y".repeat(4001) }), false);
});
