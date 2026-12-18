import test from "node:test";
import assert from "node:assert/strict";
import { createRelay } from "./relay.js";
import { makeId, parseSeqFromId } from "./message.js";
import "../public/offline.js";

test("presence and count have independent sequence windows within one node session", () => {
  const seen = [];
  const record = m => seen.push(m.id);
  const relay = createRelay({ selfId: "self", cursor: { win: 2 }, onPresence: record, onCount: record });
  const src = "snapshot-node";
  const old = makeId(src), count = makeId(src), late = makeId(src), presence = makeId(src);
  relay.incoming({ src, kind: "presence", id: presence });
  relay.incoming({ src, kind: "count", id: count });
  relay.incoming({ src, kind: "presence", id: old });
  relay.incoming({ src, kind: "count", id: late });
  assert.deepEqual(seen, [presence, count, late]);
});

test("numeric file parts use full IDs while a node named file still has a cursor", () => {
  const parts = [], simple = [];
  const relay = createRelay({ selfId: "self", onFilePart: m => parts.push(m.idx),
    forwardToBrowser: m => simple.push(m.id) });
  for (const idx of [0, 1, 0]) {
    relay.incoming({ kind: "file-part", fileId: "123", idx, id: `file:123:${idx}` });
  }
  relay.incoming({ id: "file:123:a" });
  relay.incoming({ id: "file:123:b" });
  assert.deepEqual(parts, [0, 1]);
  assert.deepEqual(simple, ["file:123:a"]);
});

function assertPeerDelivery(frames, origin) {
  const local = [], sent = [];
  const record = m => local.push(m.id);
  const relay = createRelay({ selfId: "self", forwardToBrowser: record, onCount: record,
    getNeighbors: () => [{ id: "left" }, { id: "right" }],
    sendToNeighbor: (peer, m) => sent.push([peer.id, m.id]) });
  const ids = frames.map(m => m.id);
  for (const m of frames) relay.incoming({ ...m, ttl: 4, path: [origin, "left"] }, "left");
  for (const m of frames) relay.incoming({ ...m, ttl: 4, path: [origin, "right"] }, "right");
  assert.deepEqual(local, ids);
  assert.deepEqual(sent, ids.map(id => ["right", id]));
}

test("browser retries preserve exact IDs despite skew, equal milliseconds and reordering", (t) => {
  const { makeLocalId } = globalThis.OfflineUtil;
  let now = 1700000000000;
  t.mock.method(Date, "now", () => now);
  function chat(channel, clientId) {
    return { type: "broadcast", channel, clientId, id: makeLocalId(channel, clientId), nick: "n", text: "x", ts: now };
  }
  const first = chat("general", "a");
  const second = chat("general", "a");
  now -= 60000;
  const frames = [second, first, chat("general", "b"), chat("123", "a"), chat("123", "a")];
  assertPeerDelivery(frames, "origin");
});

test("chat cache is bounded per channel and client, even for simple sequence-shaped IDs", () => {
  const seen = [];
  const relay = createRelay({ selfId: "self", dedup: { maxPerSrc: 1 }, forwardToBrowser: m => seen.push(m.id) });
  function send(channel, clientId, id) {
    relay.incoming({ type: "broadcast", channel, clientId, id, nick: "n", text: "x", ts: 1 });
  }
  send("general", "a", "s:1:a");
  send("general", "b", "s:2:b");
  send("123", "a", "s:3:c");
  send("general", "a", "s:1:a");
  send("general", "a", "s:1:d");
  send("general", "a", "s:1:a");
  assert.deepEqual(seen, ["s:1:a", "s:2:b", "s:3:c", "s:1:d", "s:1:a"]);
});

test("a single chat filling the global cache still suppresses the newest retry", () => {
  const seen = [];
  const relay = createRelay({ selfId: "self", dedup: { maxTotal: 2 }, forwardToBrowser: m => seen.push(m.id) });
  for (const id of ["a", "b", "c", "c", "a"]) relay.incoming({ id, clientId: "alice" });
  assert.deepEqual(seen, ["a", "b", "c", "a"]);
});

test("a fresh node session restarts its sequence without colliding with the previous session", async () => {
  const fresh = await import("./message.js?restart");
  const a = makeId("restart-node"), b = fresh.makeId("restart-node");
  assert.equal(parseSeqFromId(a), 1);
  assert.equal(parseSeqFromId(b), 1);
  assert.notEqual(a, b);
  assertPeerDelivery([a, b].map(id => ({ type: "broadcast", kind: "count", src: "restart-node",
    id, count: 1, ts: 1 })), "restart-node");
});

test("late recall and file frames survive unrelated high sequences exactly once", () => {
  const seen = [];
  const record = m => seen.push(m.id);
  const relay = createRelay({ selfId: "self", onRecall: record, onFilePart: record });
  relay.incoming({ id: "n:100:x", kind: "presence" });
  for (const kind of ["recall", "file-part"]) {
    const id = `n:1:${kind}`;
    relay.incoming({ id, kind });
    relay.incoming({ id, kind });
  }
  assert.deepEqual(seen, ["n:1:recall", "n:1:file-part"]);
});

function setup() {
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: (m) => sentToBrowser.push(m.text),
  });
  return { relay, sentToNeighbors, sentToBrowser };
}

test("新消息转发给所有邻居并分发给本地浏览器", () => {
  const { relay, sentToNeighbors, sentToBrowser } = setup();
  relay.incoming({ id: "a:1", nick: "n", text: "hi", ts: 1, ttl: 6, path: [] });
  assert.equal(sentToNeighbors.length, 2);
  assert.equal(sentToBrowser.length, 1);
});

test("重复 id 被去重丢弃", () => {
  const { relay, sentToNeighbors, sentToBrowser } = setup();
  const msg = { id: "dup:1", nick: "n", text: "hi", ts: 1, ttl: 6, path: ["c-3001"] };
  relay.incoming(msg);
  relay.incoming(msg);
  assert.equal(sentToNeighbors.length, 1);
  assert.equal(sentToBrowser.length, 1);
});

test("path 已含自身时视为返环，不转发给邻居", () => {
  const { relay, sentToNeighbors } = setup();
  relay.incoming({ id: "a:2", nick: "n", text: "loop", ts: 1, ttl: 6, path: ["c-3001", "c-3000"] });
  assert.equal(sentToNeighbors.length, 0);
});

test("ttl 为 0 时不继续转发给邻居", () => {
  const { relay, sentToNeighbors } = setup();
  relay.incoming({ id: "a:3", nick: "n", text: "dead", ts: 1, ttl: 0, path: ["c-3001"] });
  assert.equal(sentToNeighbors.length, 0);
});

test("转发时 ttl 递减、path 追加自身", () => {
  const { relay, sentToNeighbors } = setup();
  relay.incoming({ id: "a:4", nick: "n", text: "path", ts: 1, ttl: 6, path: ["c-3001"] });
  const m = sentToNeighbors[0];
  assert.equal(m.ttl, 5);
  assert.ok(m.path.includes("c-3000"));
});

test("count 帧走 onCount，不触发浏览器聊天分发，仍转发邻居", () => {
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const countMsgs = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: (m) => sentToBrowser.push(m),
    onCount: (m) => countMsgs.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "count", src: "c-3001", count: 3, id: "cnt:1", ts: 1, ttl: 6, path: [] });
  assert.equal(countMsgs.length, 1);
  assert.equal(countMsgs[0].count, 3);
  assert.equal(sentToBrowser.length, 0, "count 帧不应推给浏览器聊天");
  assert.equal(sentToNeighbors.length, 1);
});

test("rename 帧走 onRename，不触发浏览器聊天分发，仍转发邻居", () => {
  const renamed = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onRename: (m) => renamed.push(m.nick),
  });
  relay.incoming({ type: "broadcast", kind: "rename", id: "r:1", clientId: "cl", nick: "新名", ts: 1, ttl: 6, path: [] });
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0], "新名");
  assert.equal(sentToBrowser.length, 0);
  assert.equal(sentToNeighbors.length, 1);
});

test("presence 帧走 onPresence，不触发浏览器聊天分发，仍转发邻居", () => {
  const presences = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onPresence: (m) => presences.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "presence", id: "p:1", src: "c-3002", nicks: ["张三"], ts: 1, ttl: 6, path: [] });
  assert.equal(presences.length, 1);
  assert.deepEqual(presences[0].nicks, ["张三"]);
  assert.equal(sentToBrowser.length, 0);
  assert.equal(sentToNeighbors.length, 1);
});

test("file-meta 走 onFileMeta，不推浏览器聊天，仍转发邻居", () => {
  const metas = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onFileMeta: (m) => metas.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "file-meta", id: "a:1", clientId: "cl", fileId: "f", name: "n", size: 1, mime: "text/plain", chunks: 1, srcNick: "x", ts: 1, ttl: 6, path: [] });
  assert.equal(metas.length, 1);
  assert.equal(sentToBrowser.length, 0);
  assert.equal(sentToNeighbors.length, 1);
});

test("file-part 走 onFilePart，不推浏览器聊天", () => {
  const parts = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onFilePart: (m) => parts.push(m.idx),
  });
  relay.incoming({ type: "broadcast", kind: "file-part", id: "file:f:0", src: "c-1", fileId: "f", idx: 0, payload: "AA==", ts: 1, ttl: 6, path: [] });
  assert.deepEqual(parts, [0]);
  assert.equal(sentToBrowser.length, 0);
  assert.equal(sentToNeighbors.length, 1);
});

test("file-request 走 onFileRequest，不推浏览器聊天", () => {
  const reqs = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onFileRequest: (m) => reqs.push(m.missing),
  });
  relay.incoming({ type: "broadcast", kind: "file-request", id: "a:1", fileId: "f", missing: [2], ts: 1, ttl: 6, path: [] });
  assert.deepEqual(reqs, [[2]]);
  assert.equal(sentToBrowser.length, 0);
  assert.equal(sentToNeighbors.length, 1);
});

test("kind:read 走 onRead，不推浏览器聊天，仍转邻居", () => {
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const reads = [];
  const relay2 = createRelay({ selfId: "c-3000", getNeighbors: () => [{ id: "c-3001" }], sendToNeighbor: (n, m) => sentToNeighbors.push(m), forwardToBrowser: (m) => sentToBrowser.push(m), onRead: (m) => reads.push(m) });
  relay2.incoming({ type: "broadcast", kind: "read", id: "rr1", clientId: "readerA", msgId: "msg1", author: "authorA", ts: 1, ttl: 6, path: [] });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].msgId, "msg1");
  assert.equal(sentToBrowser.length, 0, "读回执不应落聊天渲染");
  assert.equal(sentToNeighbors.length, 1, "仍转发邻居");
});

test("频道兴趣路由：声明兴趣的邻居完整 ttl，未声明邻居 PROBE_TTL", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push({ nid: n.id, m }),
  });
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: "c-3001", channels: ["proj"], id: "ci:w", ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ id: "h1", clientId: "alice", channel: "proj", text: "a", ts: 1, ttl: 6, path: [] }, "c-3001");
  const hot = out.find((o) => o.nid === "c-3001" && o.m.id === "h1");
  const cold = out.find((o) => o.nid === "c-3002" && o.m.id === "h1");
  assert.equal(hot.m.ttl, 5, "兴趣邻居收完整 ttl-1");
  assert.equal(cold.m.ttl, 2, "未声明兴趣邻居收 PROBE_TTL");
});

test("general 默认订阅：无 fromId 时所有邻居也完整 ttl", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
  });
  relay.incoming({ id: "h2", clientId: "alice", text: "a", ts: 1, ttl: 6, path: [] }); // no fromId
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5), "general 频道默认订阅全量完整 ttl");
});

test("控制帧（ident）仍全量洪泛，所有邻居都收完整 ttl，不受冷热影响", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
    onIdent: () => {},
  });
  relay.incoming({ type: "broadcast", kind: "ident", id: "i1", src: "c-3001", pub: "p", fp: "f", nick: "n", sig: "s", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5), "控制帧所有邻居完整 ttl-1");
});

test("presence（可路由）按热度路由：热邻居完整 ttl、冷邻居 PROBE_TTL", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push({ nid: n.id, m }),
  });
  relay.incoming({ type: "broadcast", kind: "presence", id: "p1", src: "c-bob", nicks: ["bob"], ts: 1, ttl: 6, path: [] }, "c-3001");
  const hot = out.find((o) => o.nid === "c-3001");
  const cold = out.find((o) => o.nid === "c-3002");
  assert.equal(hot.m.ttl, 5);
  assert.equal(cold.m.ttl, 2);
});

test("无发送者标识的普通消息（无 clientId 无 src）不冷热分流，仍完整转发", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
  });
  relay.incoming({ id: "h3", text: "no sender", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5), "无发送者标识消息维持完整转发");
});

test("频道广播（channel-announce）全量洪泛，不被裁剪", () => {
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
    onChannelAnnounce: () => {},
  });
  relay.incoming({ type: "broadcast", kind: "channel-announce", channel: "proj", src: "c-x", id: "ca:x", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(out.length, 2);
  assert.ok(out.every((m) => m.ttl === 5));
});

test("onChannelInterest 收到频道广播后触发回调并记录兴趣", () => {
  const interests = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }],
    sendToNeighbor: () => {},
    onChannelInterest: (m) => interests.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: "c-3001", channels: ["a", "b"], id: "ci:y", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.deepEqual(interests[0].channels, ["a", "b"]);
});

test("channel-delete-* 触发各自回调且仍泛洪邻居", () => {
  const calls = { propose: [], agree: [], done: [] };
  const out = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: (n, m) => out.push(m),
    onChannelDeletePropose: (m) => calls.propose.push(m),
    onChannelDeleteAgree: (m) => calls.agree.push(m),
    onChannelDeleteDone: (m) => calls.done.push(m),
  });
  relay.incoming({ type: "broadcast", kind: "channel-delete-propose", id: "p1", src: "c-3001", channel: "proj", voters: ["c-3000", "c-3001"], ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ type: "broadcast", kind: "channel-delete-agree", id: "a1", src: "c-3001", channel: "proj", reqId: "p1", ts: 1, ttl: 6, path: [] }, "c-3001");
  relay.incoming({ type: "broadcast", kind: "channel-delete-done", id: "d1", src: "c-3001", channel: "proj", reqId: "p1", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.equal(calls.propose.length, 1);
  assert.equal(calls.agree.length, 1);
  assert.equal(calls.done.length, 1);
  assert.ok(out.every((m) => m.ttl === 5), "删除控制帧应完整泛洪所有邻居");
});

test("channelSubscribers 返回频道当前登记了兴趣的邻居 id", () => {
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "c-3001" }, { id: "c-3002" }],
    sendToNeighbor: () => {},
  });
  relay.incoming({ type: "broadcast", kind: "channel-interest", src: "c-3001", channels: ["proj"], id: "ci:subs", ts: 1, ttl: 6, path: [] }, "c-3001");
  assert.deepEqual(relay.channelSubscribers("proj"), ["c-3001"]);
  assert.deepEqual(relay.channelSubscribers("nope"), []);
});

test("LRU 每源超限淘汰最旧 id，被淘汰后可重新处理", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 3, maxTotal: 100 },
  });
  relay.incoming({ id: "s:1", text: "a", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "s:2", text: "b", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "s:3", text: "c", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "s:4", text: "d", ts: 1, ttl: 6, path: [] }); // 超 maxPerSrc=3 → 淘汰最旧 s:1
  relay.incoming({ id: "s:1", text: "a-again", ts: 1, ttl: 6, path: [] }); // s:1 已被淘汰 → 重新处理
  assert.equal(sent.length, 5, "被淘汰的旧 id 应作为新事件再次转发");
});

test("同源未淘汰的重复 id 仍被去重", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 100, maxTotal: 100 },
  });
  const msg = { id: "s:5", text: "x", ts: 1, ttl: 6, path: [] };
  relay.incoming(msg);
  relay.incoming(msg);
  assert.equal(sent.length, 1, "同源内重复 id 只分发一次");
});

test("不同源互不影响，各自独立 LRU", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 2, maxTotal: 100 },
  });
  relay.incoming({ id: "a:1", text: "1", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "a:2", text: "2", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "b:1", text: "3", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "b:2", text: "4", ts: 1, ttl: 6, path: [] });
  assert.equal(sent.length, 4, "b 源的容量不挤占 a 源");
});

test("MAX_TOTAL 全局上限：淘汰最久未活跃的整源，其旧 id 可被重新接受", () => {
  const sent = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    dedup: { maxPerSrc: 100, maxTotal: 2 },
  });
  relay.incoming({ id: "a:1", text: "1", ts: 1, ttl: 6, path: [] }); // a 活跃=1
  relay.incoming({ id: "b:1", text: "2", ts: 1, ttl: 6, path: [] }); // b 活跃=2
  relay.incoming({ id: "c:1", text: "3", ts: 1, ttl: 6, path: [] }); // c 活跃=3，总量超2 → 淘汰最久未活跃的 a
  relay.incoming({ id: "a:1", text: "4", ts: 1, ttl: 6, path: [] }); // a 已被淘汰 → 重新处理
  assert.equal(sent.length, 4, "被整体淘汰的源旧 id 可被重新接受");
});

test("单调游标：同源重复 seq 被丢弃，第二条不进浏览器且不转发", () => {
  const sent = [];
  const browser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sent.push(m),
    forwardToBrowser: (m) => browser.push(m),
  });
  relay.incoming({ id: "src:8:aaa", text: "a", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "src:8:bbb", text: "b", ts: 1, ttl: 6, path: [] }); // 同 src 同 seq → 游标丢弃
  assert.equal(browser.length, 1, "重复 seq 不应进入浏览器分发");
  assert.equal(sent.length, 1, "重复 seq 不应转发邻居");
});

test("单调游标：窗口内晚到合法不同 seq 不被误弃", () => {
  const browser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [],
    forwardToBrowser: (m) => browser.push(m.text),
  });
  relay.incoming({ id: "src:100:aaa", text: "one", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "src:101:bbb", text: "two", ts: 1, ttl: 6, path: [] }); // 在 (high-W, high] 内合法
  assert.deepEqual(browser, ["one", "two"], "窗口内晚到合法帧应全部接收");
});

test("单调游标：超出滑动窗口的 stale seq 被丢弃", () => {
  const browser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [],
    sendToNeighbor: () => {},
    forwardToBrowser: (m) => browser.push(m.text),
    cursor: { win: 3 },
  });
  relay.incoming({ id: "src:10:aaa", text: "new", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "src:1:bbb", text: "old", ts: 1, ttl: 6, path: [] }); // 10-1>=3 → 退窗 stale → 丢
  assert.deepEqual(browser, ["new"], "退窗外的旧 seq 应被丢弃");
});

test("单调游标：同窗口内边界的 stale seq 不被丢弃", () => {
  const browser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [],
    sendToNeighbor: () => {},
    forwardToBrowser: (m) => browser.push(m.text),
    cursor: { win: 3 },
  });
  relay.incoming({ id: "src:10:aaa", text: "new", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "src:8:bbb", text: "late", ts: 1, ttl: 6, path: [] }); // 10-8=2 < 3 → 在窗口内合法
  relay.incoming({ id: "src:7:ccc", text: "edge", ts: 1, ttl: 6, path: [] }); // 10-7=3 >= 3 → 丢
  assert.deepEqual(browser, ["new", "late"], "窗口内的晚到 seq 应保留");
});

test("单调游标：不同源窗口相互独立", () => {
  const browser = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [],
    sendToNeighbor: () => {},
    forwardToBrowser: (m) => browser.push(m.text),
    cursor: { win: 3 },
  });
  relay.incoming({ id: "a:10:aaa", text: "a-new", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "a:11:bbb", text: "a-two", ts: 1, ttl: 6, path: [] });
  relay.incoming({ id: "b:5:ccc", text: "b-one", ts: 1, ttl: 6, path: [] }); // b 独立，不被 a 的 high 影响
  assert.deepEqual(browser, ["a-new", "a-two", "b-one"], "srcB 的窗口不受 srcA 影响");
});

test("单调游标：无内嵌 seq 的 id（file 应答帧）不被游标处理，走 LRU 正常接收", () => {
  const parts = [];
  const relay = createRelay({
    selfId: "c-3000",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: () => {},
    forwardToBrowser: () => {},
    onFilePart: (m) => parts.push(m.idx),
  });
  relay.incoming({ type: "broadcast", kind: "file-part", id: "file:file-f:0", src: "c-1", fileId: "f", idx: 0, payload: "AA==", ts: 1, ttl: 6, path: [] });
  relay.incoming({ type: "broadcast", kind: "file-part", id: "file:file-f:1", src: "c-1", fileId: "f", idx: 1, payload: "AA==", ts: 1, ttl: 6, path: [] });
  assert.deepEqual(parts, [0, 1], "无 seq 的 file-part 走 LRU 正常接收");
});

test("feed-subscribe/unsubscribe 触发回调且不进入浏览器聊天", () => {
  const calls = [];
  const sentToNeighbors = [];
  const sentToBrowser = [];
  const relay = createRelay({
    selfId: "r1",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: () => sentToBrowser.push("chat"),
    onFeedSubscribe: (m) => calls.push(["sub", m.feedType, m.topic]),
    onFeedUnsubscribe: (m) => calls.push(["unsub", m.feedType, m.topic]),
  });
  const sub = { type: "broadcast", kind: "feed-subscribe", channel: "proj", feedType: "news", topic: "IT", id: "fs:a", src: "c-1", ts: 1, ttl: 6, path: [] };
  relay.incoming(sub, "n1");
  const unsub = { ...sub, kind: "feed-unsubscribe", id: "fu:a" };
  relay.incoming(unsub, "n1");
  assert.deepEqual(calls, [["sub", "news", "IT"], ["unsub", "news", "IT"]]);
  assert.equal(sentToBrowser.length, 0, "订阅帧不应落进浏览器聊天");
  assert.equal(sentToNeighbors.length, 2, "订阅帧仍应转发邻居");
});

test("feed-news/quote 走 onFeedForwarded，不进 chat/history", () => {
  let got = null;
  let chatGot = false;
  const sentToNeighbors = [];
  const relay = createRelay({
    selfId: "r2",
    getNeighbors: () => [{ id: "n1" }],
    sendToNeighbor: (n, m) => sentToNeighbors.push(m),
    forwardToBrowser: (m) => { chatGot = true; },
    onFeedForwarded: (m) => { got = m; },
  });
  const news = { type: "broadcast", kind: "feed-news", channel: "proj", topic: "IT", item: { title: "t", link: "https://x", hash: "h1" }, id: "fn:x", src: "g-1", ts: 1, ttl: 6, path: [] };
  relay.incoming(news, "g1");
  assert.ok(got, "应触发 onFeedForwarded");
  assert.equal(chatGot, false, "不应落入 forwardToBrowser 变成 chat");
  assert.equal(sentToNeighbors.length, 1, "feed-news 仍应转发邻居");
});

test("relay: recall 广播触发 onRecall 并泛洪给所有邻居", () => {
  const hits = [];
  const sent = [];
  const r = createRelay({
    selfId: "self", getNeighbors: () => [{ id: "A" }, { id: "B" }],
    sendToNeighbor: (n, m) => sent.push([n.id, m]),
    onRecall: () => { hits.push("recall"); }, dedup: () => true, cursor: () => true,
  });
  r.incoming({ type: "broadcast", kind: "recall", id: "r:1", src: "X", clientId: "c1", msgId: "m:1", channel: "general", ts: 1, ttl: 6, path: ["X"] }, "X");
  assert.equal(hits.length, 1, "触发 onRecall");
  assert.equal(sent.length, 2, "泛洪给两个邻居");
  assert.ok(sent.every(([, m]) => m.kind === "recall" && m.ttl === 5 && m.path.includes("self")), "携带减半 ttl 与自路径");
});

test("relay: version-update 广播触发 onVersionUpdate 并泛洪给所有邻居", () => {
  const hits = [];
  const sent = [];
  const r = createRelay({
    selfId: "self", getNeighbors: () => [{ id: "A" }, { id: "B" }],
    sendToNeighbor: (n, m) => sent.push([n.id, m]),
    onVersionUpdate: () => { hits.push("version"); }, dedup: () => true, cursor: () => true,
  });
  r.incoming({ type: "broadcast", kind: "version-update", id: "r:1", src: "X", build: 5, zip: "pkg.zip", host: "127.0.0.1", port: 43201, ts: 1, ttl: 6, path: ["X"] }, "X");
  assert.equal(hits.length, 1, "触发 onVersionUpdate");
  assert.equal(sent.length, 2, "泛洪给两个邻居");
  assert.ok(sent.every(([, m]) => m.kind === "version-update" && m.ttl === 5 && m.path.includes("self")), "携带减半 ttl 与自路径");
});
