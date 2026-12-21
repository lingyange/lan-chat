import test from "node:test";
import assert from "node:assert/strict";
import { startNode as launchNode, runBootstrap, reachableBroadcastHost } from "./node.js";
import { createIdentity } from "./identity.js";
import { writeShareVersion } from "./share.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Server } from "node:net";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync } from "node:child_process";

const KEY = Buffer.alloc(32, 11);
const KEY_B64 = KEY.toString("base64");

const nodeCfg = (id, port, peers, extra) => ({ self: { id, host: "127.0.0.1", port }, peers, ...extra });

test('history node failures omit synthetic exception fields without accepting failed chat, recall or deletion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'diag-history-node-'));
  const logs = [];
  const calls = { chat: 0, recall: 0, deletion: 0 };
  const logWaiters = new Map();
  t.mock.method(console, 'warn', (...args) => {
    const line = args.join(' ');
    logs.push(line);
    for (const [event, resolve] of logWaiters) if (line.includes(`[${event}]`)) { logWaiters.delete(event); resolve(); }
  });
  const waitLog = event => {
    if (logs.some(line => line.includes(`[${event}]`))) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { logWaiters.delete(event); reject(new Error(`${event} timeout`)); }, 3000);
      logWaiters.set(event, () => { clearTimeout(timer); resolve(); });
    });
  };
  const frames = [];
  const waitFrame = (predicate, label) => new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    };
    const onMessage = e => {
      const frame = JSON.parse(e.data);
      if (!predicate(frame)) return;
      cleanup();
      resolve(frame);
    };
    const onClose = () => { cleanup(); reject(new Error(`${label} socket closed`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${label} timeout`)); }, 3000);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
  });
  let n, ws;
  const collectFrame = e => frames.push(JSON.parse(e.data));
  try {
    const admin = createIdentity({ dataDir: dir, nodeId: 'diag-history-admin' });
    n = await isolatedNode({ cfg: nodeCfg('diag-history', await loopbackPort(), [], { access: { admin: [admin.pubB64] } }), dataDir: dir });
    const failure = () => { throw Object.assign(new Error('CANARY_NODE_MESSAGE'), { code: 'CANARY_NODE_CODE', name: 'CANARY_NODE_NAME' }); };
    n.history.acceptChat = () => { calls.chat++; failure(); };
    n.history.recall = () => { calls.recall++; failure(); };
    n.history.removeByChannel = () => { calls.deletion++; failure(); };
    ws = new WebSocket(`ws://127.0.0.1:${n.port}`);
    const challenge = waitFrame(m => m.type === 'challenge', 'login challenge');
    const connection = new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('login connection failed')); };
      const onClose = () => { cleanup(); reject(new Error('login connection closed')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('login connection timeout')); }, 3000);
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
    const [, { challenge: nonce }] = await Promise.all([connection, challenge]);
    ws.addEventListener('message', collectFrame);
    const ready = waitFrame(m => m.type === 'history' && m.channel === 'general', 'login history');
    ws.send(JSON.stringify({ type: 'hello', nick: 'alice', clientId: 'alicecl', pub: admin.pubB64, challenge: nonce,
      sig: admin.sign(['hello', 'alicecl', 'alice', admin.pubB64, nonce].join('|')) }));
    await ready;

    const chat = { type: 'chat', id: 'failed-chat', channel: 'general', clientId: 'alicecl', nick: 'alice', text: 'synthetic', ts: Date.now() };
    const chatLog = waitLog('history-chat-failed');
    ws.send(JSON.stringify({ ...chat, pub: admin.pubB64, sig: admin.sign(['chat', chat.channel, chat.clientId, chat.nick, chat.text, chat.ts, chat.id].join('|')) }));
    await chatLog;
    const chatBarrier = waitFrame(m => m.type === 'history' && m.requestId === 91, 'chat barrier');
    ws.send(JSON.stringify({ type: 'history-page', channel: 'general', requestId: 91 }));
    await chatBarrier;
    assert.equal(calls.chat, 1);
    assert.ok(!frames.some(m => m.type === 'chat-ack' && m.id === chat.id));
    assert.ok(!frames.some(m => m.type === 'chat' && m.id === chat.id));
    assert.deepEqual(n.history.list(), []);

    n.history.append({ id: 'recall-target', channel: 'general', clientId: 'alicecl', pub: admin.pubB64, nick: 'alice', text: 'existing', ts: Date.now() });
    const recall = { type: 'recall', clientId: 'alicecl', channel: 'general', msgId: 'recall-target', ts: Date.now() };
    const recallLog = waitLog('history-recall-failed');
    ws.send(JSON.stringify({ ...recall, pub: admin.pubB64, sig: admin.sign(['recall', recall.channel, recall.clientId, recall.msgId, recall.ts].join('|')) }));
    await recallLog;
    const recallBarrier = waitFrame(m => m.type === 'history' && m.requestId === 92, 'recall barrier');
    ws.send(JSON.stringify({ type: 'history-page', channel: 'general', requestId: 92 }));
    await recallBarrier;
    assert.equal(calls.recall, 1);
    assert.ok(!frames.some(m => m.type === 'recall' && m.msgId === recall.msgId));
    assert.equal(n.history.list().find(m => m.id === recall.msgId).recalled, undefined);

    n.history.append({ id: 'keep-channel', channel: 'proj', text: 'existing' });
    ws.send(JSON.stringify({ type: 'new_channel', channel: 'proj' }));
    const invite = waitFrame(m => m.type === 'channel-delete-invite' && m.channel === 'proj', 'delete invite');
    ws.send(JSON.stringify({ type: 'channel-delete-propose', channel: 'proj' }));
    const { reqId } = await invite;
    const cancelled = waitFrame(m => m.type === 'channel-delete-cancelled' && m.reqId === reqId, 'delete cancelled');
    const deleteLog = waitLog('history-delete-failed');
    ws.send(JSON.stringify({ type: 'channel-delete-agree', channel: 'proj', reqId }));
    await deleteLog;
    await cancelled;
    assert.equal(calls.deletion, 1);
    assert.ok(!frames.some(m => m.type === 'channel-deleted' && m.channel === 'proj'));
    assert.deepEqual(n.history.list('proj').map(m => m.id), ['keep-channel']);
    assert.deepEqual(logs.filter(line => /\[history-(chat|recall|delete)-failed\]/.test(line)), [
      '[history-chat-failed] code=unknown', '[history-recall-failed] code=unknown', '[history-delete-failed] code=unknown',
    ]);
    assert.doesNotMatch(logs.join('\n'), /CANARY_NODE_/);
  } finally {
    ws?.removeEventListener('message', collectFrame);
    ws?.close(); n?.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// 共享测试身份：浏览器帧需要 Ed25519 签名（node 端 hello/chat/recall/rename 会校验 sig）。
// canonical 与 public/client.js 的 signOutbound 保持一致。
const identityDir = mkdtempSync(join(tmpdir(), "tcid-"));
test.after(() => rmSync(identityDir, {recursive:true, force:true}));
const testIdent = createIdentity({dataDir:identityDir, nodeId:'test-browser'});

async function loopbackPort() {
  const server = new Server().listen(0, '127.0.0.1');
  await once(server,'listening');
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
function isolatedNode({cfg,dataDir,shareDir=dataDir}) {
  return launchNode({cfg,dataDir,shareDir,publicDir:dataDir,listenHost:'127.0.0.1',discoveryEnabled:false});
}
const startNode = isolatedNode;
function signedHello(nick, clientId, challenge) {
  const canon = challenge
    ? ["hello", String(clientId || ""), String(nick || ""), testIdent.pubB64, String(challenge)]
    : ["hello", String(clientId || ""), String(nick || ""), testIdent.pubB64];
  const frame = { type: "hello", nick, clientId, pub: testIdent.pubB64, sig: testIdent.sign(canon.join("|")) };
  if (challenge) frame.challenge = challenge;
  return frame;
}
// 新协议：连接先收 challenge，再签 hello；返回发送 hello 的 Promise 便于链式使用。
function sendHello(ws, nick, clientId) {
  return sendHelloAs(ws, nick, clientId, testIdent);
}
function sendHelloAs(ws, nick, clientId, ident) {
  return new Promise(resolve => {
    const onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type !== "challenge") return;
      ws.removeEventListener("message", onmessage);
      const sig = ident.sign(["hello", String(clientId || ""), String(nick || ""), ident.pubB64, String(m.challenge)].join("|"));
      ws.send(JSON.stringify({ type: "hello", nick, clientId, pub: ident.pubB64, challenge: m.challenge, sig }));
      resolve(m.challenge);
    };
    ws.addEventListener("message", onmessage);
  });
}
function signFrame(frame) {
  const cid = frame.clientId || "";
  const nick = frame.nick || "";
  const ch = frame.channel || "";
  if (frame.type === "chat") frame.sig = testIdent.sign(["chat", String(ch), String(cid), String(nick), String(frame.text || ""), String(frame.ts || 0), String(frame.id || "")].join("|"));
  else if (frame.type === "recall") frame.sig = testIdent.sign(["recall", String(ch), String(cid), String(frame.msgId || ""), String(frame.ts || 0)].join("|"));
  else if (frame.type === "rename") frame.sig = testIdent.sign(["rename", String(cid), String(nick)].join("|"));
  if (frame.type !== "hello") frame.pub = testIdent.pubB64;
  return frame;
}

test("两个节点：A 发送，B 收到（明文，无加密 key）", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41801, [{ id: "c-b", host: "127.0.0.1", port: 41802 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41802, [{ id: "c-a", host: "127.0.0.1", port: 41801 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const receivedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41802");
      ws.onopen = () => { sendHello(ws, 'bob', 'bobcl'); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat") res(m.text); };
    });
    await new Promise((r) => setTimeout(r, 400));
    const sender = client("ws://127.0.0.1:41801");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'alicecl');
    sender.send(JSON.stringify(signFrame({ type: "chat", clientId: "alicecl", nick: "alice", text: "ping", ts: Date.now() })));
    const got = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout waiting for chat")), 4000))]);
    assert.equal(got, "ping");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("两个节点：加密 key 下 A 发送，B 收到（密文端到端）", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41806, [{ id: "c-b", host: "127.0.0.1", port: 41807 }], { crypto: { key: KEY_B64 } }), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41807, [{ id: "c-a", host: "127.0.0.1", port: 41806 }], { crypto: { key: KEY_B64 } }), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const receivedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41807");
      ws.onopen = () => { sendHello(ws, 'bob', 'bobcl'); };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "chat") res(m.text);
      };
    });
    await new Promise((r) => setTimeout(r, 600));
    const sender = client("ws://127.0.0.1:41806");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'alicecl');
    const frame = { type: "chat", clientId: "alicecl", nick: "alice", text: "secret-ping", ts: Date.now() };
    sender.send(JSON.stringify(signFrame(frame)));
    const got = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout encrypted chat")), 4000))]);
    assert.equal(got, "secret-ping");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("在线人数（明文，无 key）", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41809, [{ id: "c-b", host: "127.0.0.1", port: 41810 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41810, [{ id: "c-a", host: "127.0.0.1", port: 41809 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const onlineP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41810");
      ws.onopen = () => { sendHello(ws, 'bob', 'bobcl'); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "online") res(m); };
    });
    const m = await Promise.race([onlineP, new Promise((_, rej) => setTimeout(() => rej(new Error("online timeout")), 3000))]);
    assert.ok(Number.isInteger(m.total));
    assert.ok(m.total >= 1);
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("改名：广播 rename 后 B 侧浏览器收到 renamed", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "nA-"));
  const dirB = mkdtempSync(join(tmpdir(), "nB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 41811, [{ id: "c-b", host: "127.0.0.1", port: 41812 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41812, [{ id: "c-a", host: "127.0.0.1", port: 41811 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const renamedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41812");
      ws.onopen = () => { sendHello(ws, 'bob', 'bobcl'); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "renamed") res(m); };
    });
    await new Promise((r) => setTimeout(r, 500));
    const sender = client("ws://127.0.0.1:41811");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'bob', 'bobcl');
    sender.send(JSON.stringify(signFrame({ type: "rename", clientId: "bobcl", nick: "bob2" })));
    const m = await Promise.race([renamedP, new Promise((_, rej) => setTimeout(() => rej(new Error("rename timeout")), 4000))]);
    assert.equal(m.nick, "bob2");
    assert.equal(m.clientId, "bobcl");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("收藏（未启用加密：按已登录身份隔离，仅内存不落盘；未登录忽略）", async () => {
  const env = process.env;
  process.env = { ...env, STORAGE_PASSPHRASE: "", CHANNEL_PASSES: "{}", WIRE_SECRET: "" };
  const dir = mkdtempSync(join(tmpdir(), "nF-"));
  const port = await loopbackPort();
  const n = await isolatedNode({ cfg: nodeCfg("c-f", port, []), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const sendFav = (ws, frame) => new Promise((res) => {
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); };
      ws.send(JSON.stringify(frame));
    });

    // 未 hello：收藏帧被忽略（无响应）
    const anon = client(`ws://127.0.0.1:${port}`);
    await new Promise((r) => (anon.onopen = r));
    let anonMsgs = 0;
    anon.onmessage = (e) => { if (JSON.parse(e.data).type === "favorites") anonMsgs++; };
    anon.send(JSON.stringify({ type: "favorite_list" }));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(anonMsgs, 0, "未登录收藏帧必须忽略");

    const ws = client(`ws://127.0.0.1:${port}`);
    await new Promise((r) => (ws.onopen = r));
    await sendHello(ws, "bob", "bobcl");
    await new Promise((r) => setTimeout(r, 100));

    let r = await sendFav(ws, { type: "favorite_list" });
    assert.deepEqual(r.list, []);
    assert.equal(r.encrypted, false);
    assert.equal(r.locked, false);
    assert.equal(r.ok, true);

    const msg = { id: "fav:1", nick: "bob", text: "hello", ts: 10 };
    r = await sendFav(ws, { type: "favorite_add", msg });
    assert.equal(r.list.length, 1); assert.equal(r.list[0].id, "fav:1");
    assert.equal(r.encrypted, false);

    const duplicate = await sendFav(ws, { type: 'favorite_add', msg: {...msg, text:'changed'} });
    assert.equal(duplicate.ok, true);
    assert.deepEqual(duplicate.list, [msg]);
    for (const frame of [{type:'favorite_add'}, {type:'favorite_add', msg:{id:msg.id,text:123}},
      {type:'favorite_add', msg:{id:'large',text:'x'.repeat(65536)}}, {type:'favorite_remove',id:''}]) {
      const rejected = await sendFav(ws, frame);
      assert.equal(rejected.ok, false);
      assert.deepEqual(rejected.list, [msg]);
    }
    r = await sendFav(ws, { type: "favorite_remove", id: "fav:1" });
    assert.equal(r.list.length, 0);
    assert.equal((await sendFav(ws, {type:'favorite_remove',id:msg.id})).ok, true);

    assert.equal(existsSync(join(dir, "favorites-c-f.json")), false, "无主钥口令时收藏只驻内存");
  } finally {
    process.env = env;
    n.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("收藏（STORAGE_PASSPHRASE：加密落盘不含明文，重启可读，错口令锁定不覆盖）", async () => {
  const env = process.env;
  process.env = { ...env, STORAGE_PASSPHRASE: "fav-test-pass", CHANNEL_PASSES: "{}", WIRE_SECRET: "" };
  const dir = mkdtempSync(join(tmpdir(), "nFE-"));
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const port = await loopbackPort();
    const start = () => isolatedNode({ cfg: nodeCfg("c-fe", port, []), dataDir: dir });
    let n = await start();
    try {
      const ws = client(`ws://127.0.0.1:${port}`);
      await new Promise((r) => (ws.onopen = r));
      await sendHello(ws, "bob", "bobcl");
      await new Promise((r) => setTimeout(r, 100));
      const fav = (frame) => new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; ws.send(JSON.stringify(frame)); });
      let r = await fav({ type: "favorite_add", msg: { id: "fav:1", nick: "bob", text: "TOP-SECRET-FAV", ts: 10 } });
      assert.equal(r.encrypted, true);
      assert.equal(r.locked, false);
      assert.equal(r.list.length, 1);
      const rawText = readFileSync(join(dir, "favorites-c-fe.json"), "utf8");
      assert.ok(!rawText.includes("TOP-SECRET-FAV"), "收藏文件不得含明文");
      const raw = JSON.parse(rawText);
      assert.equal(raw.v, 1); assert.equal(raw.enc, true);

      ws.close();
      await new Promise((r) => setTimeout(r, 100));
      n.close();
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      try { n.close(); } catch {}
    }

    process.env.STORAGE_PASSPHRASE = "wrong-pass";
    n = await start();
    const ws2 = client(`ws://127.0.0.1:${port}`);
    await new Promise((r) => (ws2.onopen = r));
    await sendHello(ws2, "bob", "bobcl");
    await new Promise((r) => setTimeout(r, 100));
    const before = readFileSync(join(dir, "favorites-c-fe.json"), "utf8");
    const fav2 = (frame) => new Promise((res) => { ws2.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; ws2.send(JSON.stringify(frame)); });
    let r = await fav2({ type: "favorite_list" });
    assert.equal(r.ok, false); assert.equal(r.error, "locked"); assert.equal(r.locked, true); assert.equal(r.encrypted, true);
    assert.deepEqual(r.list, []);
    r = await fav2({ type: "favorite_add", msg: { id: "x", text: "y" } });
    assert.equal(r.ok, false); assert.equal(r.error, "locked"); assert.equal(r.locked, true);
    assert.equal(readFileSync(join(dir, "favorites-c-fe.json"), "utf8"), before, "错口令不得覆盖文件");
    ws2.close();
    await new Promise((r) => setTimeout(r, 100));
    n.close();
    await new Promise((r) => setTimeout(r, 100));

    process.env.STORAGE_PASSPHRASE = "fav-test-pass";
    n = await start();
    const ws3 = client(`ws://127.0.0.1:${port}`);
    await new Promise((r) => (ws3.onopen = r));
    await sendHello(ws3, "bob", "bobcl");
    await new Promise((r) => setTimeout(r, 100));
    const fav3 = (frame) => new Promise((res) => { ws3.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "favorites") res(m); }; ws3.send(JSON.stringify(frame)); });
    r = await fav3({ type: "favorite_list" });
    assert.equal(r.locked, false);
    assert.equal(r.list.length, 1);
    assert.equal(r.list[0].text, "TOP-SECRET-FAV");
    ws3.close();
    await new Promise((r) => setTimeout(r, 100));
    n.close();
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    process.env = env;
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

async function verifyReceivedFile(dir, port, url, bytes) {
  const stored = readFileSync(join(dir, "files", url.slice("/file/".length)));
  if (process.env.STORAGE_PASSPHRASE) assert.equal(stored.subarray(0, 5).toString(), "ENC1\n");
  else assert.deepEqual(stored, bytes);
  const response = await fetch(`http://127.0.0.1:${port}${url}`);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
}

test("双节点文件传输：A 浏览器发 meta+part，B 侧浏览器收到 type==='file'", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "fA-"));
  const dirB = mkdtempSync(join(tmpdir(), "fB-"));
  const ttl = 6;
  const a = await startNode({ cfg: nodeCfg("c-a", 41901, [{ id: "c-b", host: "127.0.0.1", port: 41902 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 41902, [{ id: "c-a", host: "127.0.0.1", port: 41901 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const recvP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:41902");
      ws.onopen = () => { sendHello(ws, 'bob', 'bobcl'); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "file") res(m); };
    });
    await new Promise((r) => setTimeout(r, 400));
    const bytes = Buffer.alloc(70000, 3); // 跨 64KB 边界 => 2 片
    const sender = client("ws://127.0.0.1:41901");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'alicecl');
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "m1", clientId: "alicecl", fileId: "f1", name: "blob.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "alice", ts: Date.now(), ttl, path: [] }));
    for (let i = 0; i < 2; i++) {
      const part = bytes.subarray(i * 65536, Math.min((i + 1) * 65536, bytes.length));
      sender.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:f1:" + i, src: "c-a", fileId: "f1", idx: i, payload: part.toString("base64"), ts: Date.now(), ttl, path: [] }));
    }
    const m = await Promise.race([recvP, new Promise((_, rej) => setTimeout(() => rej(new Error("file receive timeout")), 5000))]);
    assert.equal(m.name, "blob.bin");
    assert.equal(m.size, bytes.length);
    assert.equal(typeof m.url, "string");
    assert.ok(m.url.startsWith("/file/"), "file 消息应带稳定 url");
    await verifyReceivedFile(dirB, 41902, m.url, bytes);
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("消息回执：A 发消息 → B 已读 → A 收到 read-receipt count≥1", async () => {
  const dirA = join(tmpdir(), "rcA-" + Date.now());
  const dirB = join(tmpdir(), "rcB-" + Date.now());
  const ttl = 6;
  const a = await startNode({ cfg: nodeCfg("c-rA", 41000, [{ id: "c-rB", host: "127.0.0.1", port: 41001 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-rB", 41001, [{ id: "c-rA", host: "127.0.0.1", port: 41000 }]), dataDir: dirB });
  const clients = [];
  const client = (url) => { const w = new WebSocket(url); clients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 400));
    const bobReady = new Promise((r) => {
      const bob = client("ws://127.0.0.1:41001");
      bob.onopen = () => { sendHello(bob, 'bob', 'bob').then(() => { r();  }); };
      bob.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "chat" && m.id === "m1") {
          // 占位值说明：read 帧的 path 必须非空才能通过 isValidReadBroadcast 校验（该校验要求 path.length>0），而浏览器侧无法生成真实的网络转发路径，故用与本网无关的非空占位值 "gateway"：既可通过校验，又不触发节点防环/邻居跳过的丢弃逻辑，从而能可靠地经 relay 泛洪回到作者节点。
          bob.send(JSON.stringify({ type: "broadcast", kind: "read", id: "rr" + Date.now(), clientId: "bob", msgId: "m1", author: "alice", ts: Date.now(), ttl, path: ["gateway"] }));
        }
      };
    });
    await bobReady;
    await new Promise((r) => setTimeout(r, 300));
    const gotReceipt = new Promise((res) => {
      const alice = client("ws://127.0.0.1:41000");
      alice.onopen = async () => {
        alice.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "read-receipt" && m.msgId === "m1") res(m); };
        await sendHello(alice, 'alice', 'alice');
        const msg = { id: "m1", type: "chat", clientId: "alice", nick: "alice", text: "你好", ts: Date.now() };
        alice.send(JSON.stringify(signFrame(msg)));
      };
    });
    const r = await Promise.race([gotReceipt, new Promise((_, rej) => setTimeout(() => rej(new Error("read-receipt timeout")), 4000))]);
    assert.ok(r.count >= 1, "A 应收到已读 ≥1 人的回执");
  } finally {
    a.close(); b.close();
    for (const w of clients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("A 广播 ident → B 收到带指纹的浏览器 ident 帧，且验签通过", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "idA-"));
  const dirB = mkdtempSync(join(tmpdir(), "idB-"));
  const a = await startNode({ cfg: nodeCfg("c-a", 42021, [{ id: "c-b", host: "127.0.0.1", port: 42022 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b", 42022, [{ id: "c-a", host: "127.0.0.1", port: 42021 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    const identP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:42022");
      ws.onopen = () => { sendHello(ws, 'bob', 'bobcl'); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "ident" && m.nodeId === "c-a") res(m); };
    });
    // A 的身份由 countTimer(2s) 周期广播 ident；等待窗口 ≥ 2 个周期
    const m = await Promise.race([identP, new Promise((_, rej) => setTimeout(() => rej(new Error("ident broadcast timeout")), 6000))]);
    const idA = createIdentity({ dataDir: dirA, nodeId: "c-a" });
    assert.ok(m.nodeId, "nodeId 非空");
    assert.match(m.fp, /^[0-9a-f]{4} /, "fp 应以 4 位 hex + 空格开头");
    assert.equal(m.fp, idA.fingerprint, "fp 应与 A 的真实指纹一致");
    assert.ok(m.nick, "nick 非空");
    assert.equal(typeof m.known, "boolean", "known 应为布尔值");
    // 验签契约 = `${src}|${pub}`：用重建的 A 身份对同数据自验，确认 buildIdent 的签名可验证
    const frame = idA.buildIdent();
    assert.equal(idA.verify(frame.pub, frame.src + "|" + frame.pub, frame.sig), true, "A 的 ident 帧应通过自身验签");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("篡改 pub 的 ident 帧被丢弃，浏览器不收到该 ident", async () => {
  const dirB = mkdtempSync(join(tmpdir(), "idT-B-"));
  const dirEvil = mkdtempSync(join(tmpdir(), "idT-evil-"));
  const dirGood = mkdtempSync(join(tmpdir(), "idT-good-"));
  // B 无 peer 配置，单节点；stub 以 WS 客户端身份拨入 B 的 wss(42024)，从「对方拨号本节点」入向走 wss gate(node.js:246)
  const b = await startNode({ cfg: nodeCfg("c-b", 42024, []), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  // 用一个恶意身份生成真实签名帧，再篡改 pub：伪造者无法重新签对篡改后的 pub
  const evil = createIdentity({ dataDir: dirEvil, nodeId: "c-evil" });
  const realEvil = evil.buildIdent();
  const goodIdent = createIdentity({ dataDir: dirGood, nodeId: "c-good" });
  const tampered = {
    ...realEvil,
    nick: "聊天室",
    id: "tamper-" + Date.now(),
    ts: Date.now(), ttl: 6, path: ["gateway"],
    pub: goodIdent.pubB64, // 篡改 pub，保留原 sig（sig 是对 c-evil+"|"+evil.pubB64 签的）
  };
  const legit = { ...goodIdent.buildIdent(), nick: "聊天室", id: "legit-" + Date.now(), ts: Date.now(), ttl: 6, path: ["gateway"] };
  assert.equal(createIdentity({ dataDir: dirB, nodeId: "c-b" }).verify(tampered.pub, tampered.src + "|" + tampered.pub, tampered.sig), false, "篡改 pub 后应验签失败");
  assert.equal(createIdentity({ dataDir: dirB, nodeId: "c-b" }).verify(legit.pub, legit.src + "|" + legit.pub, legit.sig), true, "未篡改的合法帧应验签通过");

  const received = [];
  const browserP = new Promise((res) => {
    const ws = client("ws://127.0.0.1:42024");
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "ident") received.push(m.nodeId); };
    ws.onopen = () => { sendHello(ws, 'bob', 'bobcl').then(() => { res();  }); };
  });
  try {
    // 先让浏览器注册（browserSockets 就绪），再让 stub 拨入；否则 ident 会在浏览器未注册时被丢弃
    await Promise.race([browserP, new Promise((_, rej) => setTimeout(() => rej(new Error("browser connect timeout")), 4000))]);
    await new Promise((r) => setTimeout(r, 400)); // 等 B 的 wss 处理完 hello 并注册 browserSockets
    // stub 以 WS 客户端身份拨入 B 的 wss(42024)，帧从 wss.on("message") gate(node.js:246) 进入
    const stub = new WebSocket("ws://127.0.0.1:42024");
    clientClients.push(stub);
    await new Promise((res, rej) => { stub.onopen = res; stub.onerror = () => rej(new Error("stub dial failed")); });
    stub.send(JSON.stringify(tampered));
    stub.send(JSON.stringify(legit));
    // 等待 B 处理 ident 帧；窗口 ≥ 1 个周期以便观察是否被丢弃
    await new Promise((r) => setTimeout(r, 2500));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(received.includes("c-good"), "合法的 c-good ident 应到达 B 浏览器");
    assert.ok(!received.includes("c-evil"), "篡改 pub 的 c-evil ident 不应到达 B 浏览器");
  } finally {
    b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirB, { recursive: true, force: true }); rmSync(dirEvil, { recursive: true, force: true }); rmSync(dirGood, { recursive: true, force: true });
  }
});

test("频道隔离：general 开箱互通不回归；声明兴趣的子频道跨节点可达", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "chA-"));
  const dirB = mkdtempSync(join(tmpdir(), "chB-"));
  const a = await startNode({ cfg: nodeCfg("ch-a", 42131, [{ id: "ch-b", host: "127.0.0.1", port: 42132 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("ch-b", 42132, [{ id: "ch-a", host: "127.0.0.1", port: 42131 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const ws = new WebSocket(url); clientClients.push(ws); return ws; };
  try {
    let bobWs;
    const receivedP = new Promise((res) => {
      bobWs = client("ws://127.0.0.1:42132");
      bobWs.onopen = () => { sendHello(bobWs, 'bob', 'bobcl'); };
      bobWs.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat") res(m.text); };
    });
    await new Promise((r) => setTimeout(r, 400));
    const sender = client("ws://127.0.0.1:42131");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'alicecl');
    sender.send(JSON.stringify(signFrame({ type: "chat", clientId: "alicecl", nick: "alice", text: "g1", ts: Date.now() })));
    const g1 = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout waiting for general chat")), 4000))]);
    assert.equal(g1, "g1");

    bobWs.send(JSON.stringify({ type: "switch_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 4300));
    const receivedP2 = new Promise((res) => {
      bobWs.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat" && m.text === "p1") res(m.text); };
    });
    sender.send(JSON.stringify({ type: "switch_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 100));
    sender.send(JSON.stringify(signFrame({ type: "chat", id: "ch:1", clientId: "alicecl", nick: "alice", text: "p1", channel: "proj", ts: Date.now() })));
    const p1 = await Promise.race([receivedP2, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout waiting for proj chat")), 5000))]);
    assert.equal(p1, "p1");
  } finally {
    a.close(); b.close();
    for (const ws of clientClients) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("配置防护：peer 节点 id 与本节点相同应抛错（避免在线/昵称互相覆盖）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "g-"));
  try {
    await assert.rejects(
      startNode({ cfg: nodeCfg("c-x", 45101, [{ id: "c-x", host: "127.0.0.1", port: 45102 }]), dataDir: dir }),
      /peer "c-x".*相同|节点 id 相同/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runBootstrap 回写精简配置：生成 self/peers 并写回文件，保留 crypto", async () => {
  const p = join(tmpdir(), "rb-" + Date.now() + ".json");
  writeFileSync(p, JSON.stringify({ crypto: { key: KEY_B64 } }));
  try {
    const r = await runBootstrap({ crypto: { key: KEY_B64 }, _bootstrap: true, self: { port: 42160 }, peers: [] }, p);
    assert.match(r.id, /^cs-/);
    assert.ok(r.port >= 42160, "探测端口应不低于起始端口");
    const w = JSON.parse(readFileSync(p, "utf8"));
    assert.equal(w.self.id, r.id, "回写 self.id 应与返回一致");
    assert.equal(w.self.port, r.port, "回写 self.port 应与返回一致");
    assert.equal(w.crypto.key, KEY_B64, "crypto 字段应保留");
    assert.equal(w._bootstrap, undefined, "回写后不应再含 _bootstrap");
  } finally {
    rmSync(p, { force: true });
  }
});

test("startNode 精简配置自举：写回 __path 配置并返回 cs- 节点", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-"));
  const p = join(tmpdir(), "sb-start-" + Date.now() + ".json");
  writeFileSync(p, JSON.stringify({ crypto: { key: KEY_B64 } }));
  let n;
  try {
    n = await startNode({ cfg: { crypto: { key: KEY_B64 }, _bootstrap: true, self: { port: 42170 }, peers: [], __path: p }, dataDir: dir });
    assert.match(n.id, /^cs-/);
    const w = JSON.parse(readFileSync(p, "utf8"));
    assert.equal(w.self.id, n.id, "startNode 应经 __path 回写自举配置");
    assert.equal(w.crypto.key, KEY_B64, "crypto 字段应保留");
    assert.equal(w._bootstrap, undefined, "回写后不应再含 _bootstrap");
  } finally {
    if (n) n.close();
    rmSync(p, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("自举节点互连：自举出的 cs- 节点与普通节点经显式邻居建连并收消息", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "bootA-"));
  const dirB = mkdtempSync(join(tmpdir(), "bootB-"));
  const cfgA = join(tmpdir(), "bootA-" + Date.now() + ".json");
  writeFileSync(cfgA, JSON.stringify({ crypto: { key: KEY_B64 } }));
  const baseA = await runBootstrap({ crypto: { key: KEY_B64 }, _bootstrap: true, self: { port: 42151 }, peers: [] }, cfgA);
  const bPort = baseA.port + 1;
  const a = await startNode({ cfg: { crypto: { key: KEY_B64 }, self: baseA, peers: [{ id: "c-b2", host: "127.0.0.1", port: bPort }] }, dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-b2", bPort, [{ id: a.id, host: "127.0.0.1", port: a.port }], { crypto: { key: KEY_B64 } }), dataDir: dirB });
  assert.match(a.id, /^cs-/);
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const receivedP = new Promise((res) => {
      const ws = client("ws://127.0.0.1:" + b.port);
      ws.onopen = () => { sendHello(ws, 'bob', 'bc'); };
      ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat") res(m.text); };
    });
    await new Promise((r) => setTimeout(r, 500));
    const sender = client("ws://127.0.0.1:" + a.port);
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'ac');
    sender.send(JSON.stringify(signFrame({ type: "chat", clientId: "ac", nick: "alice", text: "hello-boot", ts: Date.now() })));
    const got = await Promise.race([receivedP, new Promise((_, rej) => setTimeout(() => rej(new Error("boot chat timeout")), 6000))]);
    assert.equal(got, "hello-boot");
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
    rmSync(cfgA, { force: true });
  }
});
test("频道删除：本地发起+本地同意后删除成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "del-"));
  const admin = createIdentity({ dataDir: dir, nodeId: "bob-admin" });
  const n = await isolatedNode({ cfg: nodeCfg("c-del", await loopbackPort(), [], { access: { admin: [admin.pubB64] } }), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + n.port);
    await new Promise((r) => (ws.onopen = r));
    await sendHelloAs(ws, 'bob', 'bobcl', admin);
    ws.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 300));

    let reqId = null;
    const waiting = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-delete-invite" && m.channel === "proj") { reqId = m.reqId; res(); } }; });
    ws.send(JSON.stringify({ type: "channel-delete-propose", channel: "proj" }));
    await Promise.race([waiting, new Promise((_, rej) => setTimeout(() => rej(new Error("invite timeout")), 4000))]);

    const deletedP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-deleted" && m.channel === "proj") res(m); }; });
    ws.send(JSON.stringify({ type: "channel-delete-agree", channel: "proj", reqId }));
    const got = await Promise.race([deletedP, new Promise((_, rej) => setTimeout(() => rej(new Error("channel-deleted timeout")), 4000))]);
    assert.equal(got.channel, "proj");
} finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("跨频道订阅：订阅者当前在 A 频道，订阅 B 频道新闻，仍应收到该条 feed-news（不被 _channel 过滤饿死）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feedcross-"));
  const port = await loopbackPort();
  const mockNews = async () => [{ title: "跨频道快讯 " + Date.now(), link: "https://example.com/cross", pubDate: Date.now() }];
  const n = await isolatedNode({ cfg: nodeCfg("f-cross", port, [], { feed: { gateway: true, mockSources: true, newsIntervalMs: 40, sourceNews: mockNews } }), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + port);
    await new Promise((r) => (ws.onopen = r));
    await sendHello(ws, 'cc', 'ccc');
    // 订阅者当前停留在 general 频道，但订阅的是 proj 频道的新闻
    await new Promise((r) => setTimeout(r, 200));
    ws.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 200));
    const newsP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "feed-news" && m.channel === "proj") res(m); }; });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "proj", feedType: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fs-cross:" + Date.now() }));
    const got = await Promise.race([newsP, new Promise((_, rej) => setTimeout(() => rej(new Error("跨频道订阅未收到 feed-news：被 _channel 过滤饿死")), 6000))]);
    assert.equal(got.channel, "proj");
    assert.ok(got.item && got.item.title, "跨频道订阅者即使不在该频道也应收到 feed-news");
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("多源竞速（方向1）：块0 只在 A、块1 只在 B，接收方 D 定向分摊请求后从 A/B 分头补齐", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "msA-"));
  const dirB = mkdtempSync(join(tmpdir(), "msB-"));
  const dirD = mkdtempSync(join(tmpdir(), "msD-"));
  const portA = 51001, portB = 51002, portD = 51003;
  // 星形拓扑：D 同时是 A、B 的邻居（A 与 B 互不相邻）
  const a = await startNode({ cfg: nodeCfg("ms-a", portA, [{ id: "ms-d", host: "127.0.0.1", port: portD }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("ms-b", portB, [{ id: "ms-d", host: "127.0.0.1", port: portD }]), dataDir: dirB });
  const d = await startNode({ cfg: nodeCfg("ms-d", portD, [{ id: "ms-a", host: "127.0.0.1", port: portA }, { id: "ms-b", host: "127.0.0.1", port: portB }]), dataDir: dirD });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  const hex = (bb) => createHash("sha256").update(bb).digest("hex");
  const fid = "msf1";
  const bytes = Buffer.alloc(70000, 9); // 跨 64KB 边界 => 2 片
  const c0 = bytes.subarray(0, 65536);
  const c1 = bytes.subarray(65536);
  try {
    // 在 A 磁盘预置块0、在 B 磁盘预置块1（各自只持有一个块）
    writeFileSync(join(dirA, "files", fid + ".part-0"), c0);
    writeFileSync(join(dirA, "files", fid + ".parts.json"), JSON.stringify({ received: [{ idx: 0, hash: hex(c0) }], chunks: 2 }));
    writeFileSync(join(dirB, "files", fid + ".part-1"), c1);
    writeFileSync(join(dirB, "files", fid + ".parts.json"), JSON.stringify({ received: [{ idx: 1, hash: hex(c1) }], chunks: 2 }));
    await new Promise((r) => setTimeout(r, 700));
    // 收件方 D 的浏览器监听 type:file 完成事件
    const recvP = new Promise((res) => {
      const w = client("ws://127.0.0.1:" + portD);
      w.onopen = () => { sendHello(w, 'dd', 'ms-cl'); };
      w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "file") res(m); };
    });
    // 由 A 侧注入 file-meta（A 会转发给邻居 B 与 D），触发各方 existing missing/pending
    let sender;
    { const w = client("ws://127.0.0.1:" + portA); await new Promise((r) => (w.onopen = r)); sender = w; }
    await sendHello(sender, 'msa', 'msa-cl');
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "msm1", clientId: "msa-cl", fileId: fid, name: "ms.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "msa", ts: Date.now(), ttl: 6, path: [] }));
    const m = await Promise.race([recvP, new Promise((_, rej) => setTimeout(() => rej(new Error("多源竞速拉齐超时")), 9000))]);
    assert.ok(existsSync(join(dirD, "files", m.url.slice("/file/".length))), "D 应能从 A(块0) 与 B(块1) 分头补齐：只靠单一 plain 无法到位");
  } finally {
    a.close(); b.close(); d.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); rmSync(dirD, { recursive: true, force: true });
  }
});

test("自适应退避（方向5）：块1 延迟可达，接收方经 sweep 调度器在退避后补拉到位", async () => {
  const dirS = mkdtempSync(join(tmpdir(), "abS-"));
  const dirD = mkdtempSync(join(tmpdir(), "abD-"));
  const portS = 51011, portD = 51012;
  const s = await startNode({ cfg: nodeCfg("ab-s", portS, [{ id: "ab-d", host: "127.0.0.1", port: portD }]), dataDir: dirS });
  const d = await startNode({ cfg: nodeCfg("ab-d", portD, [{ id: "ab-s", host: "127.0.0.1", port: portS }]), dataDir: dirD });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  const hex = (bb) => createHash("sha256").update(bb).digest("hex");
  const fid = "abf1";
  const bytes = Buffer.alloc(70000, 7);
  const c0 = bytes.subarray(0, 65536);
  const c1 = bytes.subarray(65536);
  try {
    // 源 S 只先持有块0；块1 稍后才放上磁盘（模拟慢速源 / 分批到达）
    writeFileSync(join(dirS, "files", fid + ".part-0"), c0);
    writeFileSync(join(dirS, "files", fid + ".parts.json"), JSON.stringify({ received: [{ idx: 0, hash: hex(c0) }], chunks: 2 }));
    await new Promise((r) => setTimeout(r, 700));
    const recvP = new Promise((res) => {
      const w = client("ws://127.0.0.1:" + portD);
      w.onopen = () => { sendHello(w, 'dd', 'ab-cl'); };
      w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "file") res(m); };
    });
    let sw;
    { const w = client("ws://127.0.0.1:" + portS); await new Promise((r) => (w.onopen = r)); sw = w; }
    await sendHello(sw, 'abs', 'abs-cl');
    // 第一轮 meta：S 只有块0 → D 收块0，块1 空转
    sw.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "abm1", clientId: "abs-cl", fileId: fid, name: "ab.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "abs", ts: Date.now(), ttl: 6, path: [] }));
    await new Promise((r) => setTimeout(r, 1200));
    // 块1 延迟上架并再广播 meta（触发 S 补跑 restoreParts）
    writeFileSync(join(dirS, "files", fid + ".part-1"), c1);
    writeFileSync(join(dirS, "files", fid + ".parts.json"), JSON.stringify({ received: [{ idx: 0, hash: hex(c0) }, { idx: 1, hash: hex(c1) }], chunks: 2 }));
    sw.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "abm2", clientId: "abs-cl", fileId: fid, name: "ab.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "abs", ts: Date.now(), ttl: 6, path: [] }));
    const m = await Promise.race([recvP, new Promise((_, rej) => setTimeout(() => rej(new Error("自适应退避补拉超时")), 9000))]);
    assert.ok(existsSync(join(dirD, "files", m.url.slice("/file/".length))), "块1 延迟提供后仍应在调度器的自适应退避重拉下补齐");
  } finally {
    s.close(); d.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirS, { recursive: true, force: true }); rmSync(dirD, { recursive: true, force: true });
  }
});

test("双节点：A 发起删除 proj，B 浏览器同意后双端均删除", {timeout:10000}, async () => {
  const dirA = mkdtempSync(join(tmpdir(), "delA-"));
  const dirB = mkdtempSync(join(tmpdir(), "delB-"));
  const admin = createIdentity({ dataDir: dirA, nodeId: "alice-admin" });
  const access = { admin: [admin.pubB64], peers: ["c-da", "c-db"] };
  const [pa,pb] = await Promise.all([loopbackPort(),loopbackPort()]);
  const a = await isolatedNode({ cfg: nodeCfg("c-da", pa, [{ id: "c-db", host: "127.0.0.1", port: pb }], { access }), dataDir: dirA });
  const b = await isolatedNode({ cfg: nodeCfg("c-db", pb, [{ id: "c-da", host: "127.0.0.1", port: pa }], { access }), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const wb = client("ws://127.0.0.1:" + pb);
    await new Promise((r) => (wb.onopen = r));
    await sendHelloAs(wb, 'bob', 'bobcl', admin);
    wb.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 400));

    const wa = client("ws://127.0.0.1:" + pa);
    await new Promise((r) => (wa.onopen = r));
    await sendHelloAs(wa, 'alice', 'alicecl', admin);
    wa.send(JSON.stringify({ type: "new_channel", channel: "proj" }));
    await new Promise((r) => setTimeout(r, 400));

    let reqId = null;
    const inviteWait = new Promise((res) => { wb.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-delete-invite" && m.channel === "proj") { reqId = m.reqId; res(); } }; });
    wa.send(JSON.stringify({ type: "channel-delete-propose", channel: "proj" }));
    await Promise.race([inviteWait, new Promise((_, rej) => setTimeout(() => rej(new Error("invite timeout")), 5000))]);

    const doneAtA = new Promise((res) => { wa.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "channel-deleted" && m.channel === "proj") res(); }; });
    const doneAtB = new Promise(resolve => { wb.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'channel-deleted') resolve(m.channel); }; });
    wa.send(JSON.stringify({ type: "channel-delete-agree", channel: "proj", reqId }));
    wb.send(JSON.stringify({ type: "channel-delete-agree", channel: "proj", reqId }));
    await Promise.race([doneAtA, new Promise((_, rej) => setTimeout(() => rej(new Error("delete done timeout")), 6000))]);
    assert.equal(await doneAtB, 'proj');
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("缺席同步：B 节点离线期间 A 发的 proj 消息，B 用全新目录重启后切换 proj 可同步补齐", {timeout:15000}, async t => {
  const env = process.env;
  process.env = {...env, CHANNEL_PASSES:'{}', STORAGE_PASSPHRASE:'', WIRE_SECRET:'', TLS_PEERS:'', TLS:''};
  t.after(() => { process.env = env; });
  const dirA = mkdtempSync(join(tmpdir(), "hsA-"));
  const dirB1 = mkdtempSync(join(tmpdir(), "hsB1-"));
  const dirB2 = mkdtempSync(join(tmpdir(), "hsB2-"));
  const start = (cfg, dataDir) => startNode({cfg, dataDir, publicDir:dataDir, shareDir:dataDir,
    listenHost:'127.0.0.1', discoveryEnabled:false});
  const cfgB = nodeCfg('hs-b',42182,[{id:'hs-a',host:'127.0.0.1',port:42181}]);
  const a = await start(nodeCfg('hs-a',42181,[cfgB.self]),dirA);
  let b = await start(cfgB,dirB1);
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    b.close(); // B 节点整体下线
    await new Promise((r) => setTimeout(r, 500));

    const wa = client("ws://127.0.0.1:42181");
    await new Promise((r) => (wa.onopen = r));
    await sendHello(wa, 'alice', 'alicecl');
    wa.send(JSON.stringify({ type: "switch_channel", channel: "proj" }));
    const chat = signFrame({ type: 'chat', id: 'hs:1', clientId: 'alicecl', nick: 'alice', text: 'missed-msg', channel: 'proj', ts: Date.now() });
    const accepted = Promise.withResolvers();
    wa.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'chat-ack' && m.id === chat.id) accepted.resolve();
    };
    wa.send(JSON.stringify(chat));
    await accepted.promise;
    // Do not let A's active channel trigger reverse sync before B's browser joins.
    const closed = new Promise(resolve => { wa.onclose = resolve; });
    wa.close();
    await closed;

    b = await start(cfgB,dirB2);
    const wb2 = client("ws://127.0.0.1:42182");
    await new Promise((r) => (wb2.onopen = r));
    await sendHello(wb2, 'bob', 'bobcl3');
    const result = Promise.withResolvers(), events = [];
    wb2.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.channel !== 'proj') return;
      if (m.type === 'history-changed') {
        events.push('changed');
        wb2.send(JSON.stringify({type:'history-page',channel:'proj',requestId:2}));
      } else if (m.type === 'history' && m.requestId === 1) events.push(m.messages);
      else if (m.type === 'history' && m.requestId === 2) result.resolve(m.messages);
      else if (m.type === 'chat') events.push(m);
    };
    wb2.send(JSON.stringify({ type: 'switch_channel', channel: 'proj', requestId:1 }));
    const rows = await result.promise;
    assert.deepEqual(events, [[], 'changed']);
    assert.deepEqual(rows.map(m => [m.id,m.channel,m.clientId,m.text]), [['hs:1','proj','alicecl','missed-msg']]);
    assert.deepEqual(JSON.parse(JSON.stringify(b.history.list('proj'))), rows);
  } finally {
    a.close(); if (b) b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB1, { recursive: true, force: true }); rmSync(dirB2, { recursive: true, force: true });
  }
});

test("断点续传：B 收齐 1/2 块后重启，A 再发 meta，B 只补缺块并收齐", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "rsA-"));
  const dirB = mkdtempSync(join(tmpdir(), "rsB-"));
  const ttl = 6;
  const a = await startNode({ cfg: nodeCfg("c-rsa", 42191, [{ id: "c-rsb", host: "127.0.0.1", port: 42192 }]), dataDir: dirA });
  let b = await startNode({ cfg: nodeCfg("c-rsb", 42192, [{ id: "c-rsa", host: "127.0.0.1", port: 42191 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  const bytes = Buffer.alloc(70000, 7);
  try {
    await new Promise((r) => setTimeout(r, 400));
    const sender = client("ws://127.0.0.1:42191");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'alicecl');
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "rm1", clientId: "alicecl", fileId: "rf1", name: "res.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "alice", ts: Date.now(), ttl, path: [] }));
    const c0 = bytes.subarray(0, 65536);
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:rf1:0", src: "c-rsa", fileId: "rf1", idx: 0, payload: c0.toString("base64"), ts: Date.now(), ttl, path: [] }));
    await new Promise((r) => setTimeout(r, 300));
    b.close(); // 存下只含块0的索引后重启
    b = await startNode({ cfg: nodeCfg("c-rsb", 42192, [{ id: "c-rsa", host: "127.0.0.1", port: 42191 }]), dataDir: dirB });
    await new Promise((r) => setTimeout(r, 500));
    const recvP = new Promise((res) => {
      const w = client("ws://127.0.0.1:42192");
      w.onopen = () => { sendHello(w, 'bob', 'bobcl'); };
      w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "file") res(m); };
    });
    await new Promise((r) => setTimeout(r, 300));
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "rm2", clientId: "alicecl", fileId: "rf1", name: "res.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "alice", ts: Date.now(), ttl, path: [] }));
    const c1 = bytes.subarray(65536);
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:rf1:1", src: "c-rsa", fileId: "rf1", idx: 1, payload: c1.toString("base64"), ts: Date.now(), ttl, path: [] }));
    const m = await Promise.race([recvP, new Promise((_, rej) => setTimeout(() => rej(new Error("resume timeout")), 5000))]);
    assert.equal(m.fileId, "rf1");
    await verifyReceivedFile(dirB, 42192, m.url, bytes);
  } finally {
    a.close(); if (b) b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("内容哈希校验（方向3）：hash 不匹配的 file-part 被丢弃，有效重发后才落盘收齐", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "chA-"));
  const dirB = mkdtempSync(join(tmpdir(), "chB-"));
  const ttl = 6;
  const a = await startNode({ cfg: nodeCfg("c-cha", 42291, [{ id: "c-chb", host: "127.0.0.1", port: 42292 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("c-chb", 42292, [{ id: "c-cha", host: "127.0.0.1", port: 42291 }]), dataDir: dirB });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  const bytes = Buffer.alloc(70000, 5); // 跨 64KB 边界 => 2 片
  const c0 = bytes.subarray(0, 65536);
  const c1 = bytes.subarray(65536);
  const hex = (b) => createHash("sha256").update(b).digest("hex");
  try {
    await new Promise((r) => setTimeout(r, 400));
    const sender = client("ws://127.0.0.1:42291");
    await new Promise((r) => (sender.onopen = r));
    await sendHello(sender, 'alice', 'alicecl');
    // 先发 meta，触发 B 建立拉取任务
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-meta", id: "cm1", clientId: "alicecl", fileId: "chf1", name: "ch.bin", mime: "application/octet-stream", size: bytes.length, chunks: 2, srcNick: "alice", ts: Date.now(), ttl, path: [] }));
    // 块0 带错误 hash → B 应丢弃，不落盘
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:chf1:0", src: "c-cha", fileId: "chf1", idx: 0, payload: c0.toString("base64"), hash: "00".repeat(32), ts: Date.now(), ttl, path: [] }));
    await new Promise((r) => setTimeout(r, 600));
    // 若坏块被丢弃，B 不会有块0 的 part 文件
    assert.equal(existsSync(join(dirB, "files", "chf1.part-0")), false, "hash 不匹配的块不应被落盘");
    // 块1 合法 hash → 落盘
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:chf1:1", src: "c-cha", fileId: "chf1", idx: 1, payload: c1.toString("base64"), hash: hex(c1), ts: Date.now(), ttl, path: [] }));
    await new Promise((r) => setTimeout(r, 600));
    // 重新合法补发块0（模拟对被丢弃块的重拉）→ B 应接受并最终收齐
    sender.send(JSON.stringify({ type: "broadcast", kind: "file-part", id: "file:chf1:0", src: "c-cha", fileId: "chf1", idx: 0, payload: c0.toString("base64"), hash: hex(c0), ts: Date.now(), ttl, path: [] }));
    const recvP = new Promise((res) => {
      const w = client("ws://127.0.0.1:42292");
      w.onopen = () => { sendHello(w, 'bob', 'bobcl'); };
      w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "file") res(m); };
    });
    const m = await Promise.race([recvP, new Promise((_, rej) => setTimeout(() => rej(new Error("content-hash resume timeout")), 6000))]);
    assert.ok(existsSync(join(dirB, "files", m.url.slice("/file/".length))), "哈希校验后的合法块应最终落盘成完整文件");
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("频道订阅：浏览器订阅 news，节点回 feed-subscribed 确认并登记订阅", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feedsub-"));
  const port = await loopbackPort();
  const n = await isolatedNode({ cfg: nodeCfg("f-sub", port, []), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + port);
    await new Promise((r) => (ws.onopen = r));
    await sendHello(ws, 'bob', 'bc');
    await new Promise((r) => setTimeout(r, 200));
    const confP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "feed-subscribed") res(m); }; });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "proj", feedType: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fs:" + Date.now() }));
    const got = await Promise.race([confP, new Promise((_, rej) => setTimeout(() => rej(new Error("feed-subscribed timeout")), 4000))]);
    assert.equal(got.topic, "IT");
    assert.equal(got.feedType, "news");
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("网关订阅: 网关(mock) 拉取 news 广播，订阅浏览器收到 feed-news", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feedgw-"));
  const port = await loopbackPort();
  const mockNews = async () => [{ title: "IT 快讯 " + Date.now(), link: "https://example.com/1", pubDate: Date.now() }];
  const n = await isolatedNode({ cfg: nodeCfg("f-gw", port, [], { feed: { gateway: true, mockSources: true, newsIntervalMs: 40, sourceNews: mockNews } }), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + port);
    await new Promise((r) => (ws.onopen = r));
    await sendHello(ws, 'gw', 'gc');
    ws.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 200));
    const newsP = new Promise((res) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "feed-news") res(m); }; });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", feedType: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fs-g:" + Date.now() }));
    const got = await Promise.race([newsP, new Promise((_, rej) => setTimeout(() => rej(new Error("feed-news timeout")), 5000))]);
    assert.equal(got.topic, "IT");
    assert.ok(got.item && got.item.title);
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("频道订阅/退订重订：同一频道退订后再订阅，需重新广播当前批次（不被 seenFeed 去重卡住）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feedresub-"));
  const port = await loopbackPort();
  const stableNews = async () => [{ title: "固定快讯 测试去重", link: "https://example.com/fixed", pubDate: Date.now() }];
  const rsUser = createIdentity({ dataDir: dir, nodeId: "rs-user" });
  const n = await isolatedNode({ cfg: nodeCfg("f-rs", port, [], { feed: { gateway: true, mockSources: false, newsIntervalMs: 40, sourceNews: stableNews }, access: { gateway: [rsUser.pubB64] } }), dataDir: dir });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  const sub = (ws) => JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", feedType: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fs-rs:" + Date.now() });
  const unsub = (ws) => JSON.stringify({ type: "broadcast", kind: "feed-unsubscribe", channel: "general", feedType: "news", topic: "IT", src: n.id, ts: Date.now(), ttl: 6, path: [], id: "fu-rs:" + Date.now() });
  const waitFeedNews = (ws, label) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(label + ": feed-news timeout")), 5000);
    const h = (e) => { const m = JSON.parse(e.data); if (m.type === "feed-news") { clearTimeout(t); ws.removeEventListener("message", h); res(m); } };
    ws.addEventListener("message", h);
  });
  try {
    const ws1 = client("ws://127.0.0.1:" + port);
    await new Promise((r) => (ws1.onopen = r));
    await sendHelloAs(ws1, 'rs', 'rsc', rsUser);
    ws1.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 300));

    ws1.send(sub(ws1));
    const first = await Promise.race([waitFeedNews(ws1, "首次订阅"), new Promise((_, rj) => setTimeout(() => rj(new Error("首次订阅 feed-news 超时")), 6000))]);
    assert.ok(first.item && first.item.title, "首次订阅应收到 feed-news");

    ws1.send(unsub(ws1));
    await new Promise((r) => setTimeout(r, 400));

    ws1.send(sub(ws1));
    const second = await Promise.race([waitFeedNews(ws1, "退订重订"), new Promise((_, rj) => setTimeout(() => rj(new Error("退订重订后未收到 feed-news：被 seenFeed 去重卡住")), 6000))]);
    assert.ok(second.item && second.item.title, "同频道退订重订后应重新广播当前批次 feed-news");
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端：A 撤回消息 → B 浏览器收到 recall 且 B 的 history 落盘 recalled；超时窗撤回被拒", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "rc2A-"));
  const dirB = mkdtempSync(join(tmpdir(), "rc2B-"));
  const a = await startNode({ cfg: nodeCfg("rc2-a", 43001, [{ id: "rc2-b", host: "127.0.0.1", port: 43002 }]), dataDir: dirA });
  const b = await startNode({ cfg: nodeCfg("rc2-b", 43002, [{ id: "rc2-a", host: "127.0.0.1", port: 43001 }]), dataDir: dirB });
  const clients = [];
  const client = (url) => { const w = new WebSocket(url); clients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 400));
    const gotRecall = new Promise((res) => {
      const bob = client("ws://127.0.0.1:43002");
      bob.onopen = () => { sendHello(bob, 'bob', 'bob'); };
      bob.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "recall" && m.msgId === "mr1") res(m); };
    });
    await new Promise((r) => setTimeout(r, 300));
    const alice = client("ws://127.0.0.1:43001");
    await new Promise((r) => (alice.onopen = r));
    await sendHello(alice, 'alice', 'alice');
    alice.send(JSON.stringify(signFrame({ id: "mr1", type: "chat", clientId: "alice", nick: "alice", text: "将被撤回", ts: Date.now(), channel: "general" })));
    alice.send(JSON.stringify(signFrame({ type: "recall", msgId: "mr1", channel: "general", clientId: "alice", ts: Date.now() })));
    const rr = await Promise.race([gotRecall, new Promise((_, rej) => setTimeout(() => rej(new Error("recall timeout")), 4000))]);
    assert.equal(rr.msgId, "mr1", "B 浏览器应收到 recall 帧");
    assert.equal(b.history.list("general").find((m) => m.id === "mr1").recalled, true, "B history 中该条 recalled");
    const staleGot = new Promise((res) => {
      const bob2 = client("ws://127.0.0.1:43002");
      bob2.onopen = () => { sendHello(bob2, 'bob2', 'bob2'); };
      bob2.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "recall" && m.msgId === "mr2") res(true); };
    });
    alice.send(JSON.stringify(signFrame({ id: "mr2", type: "chat", clientId: "alice", nick: "alice", text: "x", ts: Date.now() - 200000, channel: "general" })));
    alice.send(JSON.stringify(signFrame({ type: "recall", msgId: "mr2", channel: "general", clientId: "alice", ts: Date.now() - 3 * 60 * 1000 })));
    const stale = await Promise.race([staleGot, new Promise((res) => setTimeout(() => res(false), 1200))]);
    assert.equal(stale, false, "超时窗的撤回不应被广播");
  } finally {
    a.close(); b.close();
    for (const w of clients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test("版本更新：高 build 节点广播 → 低 build 节点浏览器收到 version 提醒并可下载", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "vaA-"));
  const dirB = mkdtempSync(join(tmpdir(), "vaB-"));
  const shareA = mkdtempSync(join(tmpdir(), "vaSH-"));
  const shareB = mkdtempSync(join(tmpdir(), "vaSL-"));
  writeShareVersion(shareA, { build: 3, publishedAt: "", releaseNotes: "r", zip: "pkg.zip" });
  writeShareVersion(shareB, { build: 1, publishedAt: "", releaseNotes: "", zip: "" });
  writeFileSync(join(shareA, "pkg.zip"), Buffer.from("PKG"), "utf8");
  const a = await startNode({ cfg: nodeCfg("va-a", 43201, [{ id: "va-b", host: "127.0.0.1", port: 43202 }]), dataDir: dirA, shareDir: shareA });
  const b = await startNode({ cfg: nodeCfg("va-b", 43202, [{ id: "va-a", host: "127.0.0.1", port: 43201 }]), dataDir: dirB, shareDir: shareB });
  const clients = [];
  const client = (url) => { const w = new WebSocket(url); clients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 400));
    const got = new Promise((res) => {
      const bob = client("ws://127.0.0.1:43202");
      bob.onopen = () => { sendHello(bob, 'bob', 'bob'); };
      bob.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "version") res(m); };
    });
    const v = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error("version timeout")), 4000))]);
    assert.equal(v.build, 3, "B 浏览器应收到版本 build 3");
    assert.equal(v.zip, "pkg.zip");
    assert.ok(v.url.startsWith("http://127.0.0.1:43201/share/pkg.zip"), "url 指向 A 的 /share/pkg.zip");
    const http = await fetch(v.url);
    assert.equal(http.status, 200, "A 的 /share/ 可下载该 zip");
    assert.equal(await http.text(), "PKG");
  } finally {
    a.close(); b.close();
    for (const w of clients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
    rmSync(shareA, { recursive: true, force: true }); rmSync(shareB, { recursive: true, force: true });
  }
});

test("reachableBroadcastHost：通配/缺失 host 解析为可达局域网 IPv4，具体 host 原样返回", () => {
  const lans = [];
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos || []) {
      if (!info.internal && info.family === "IPv4" && !info.address.startsWith("127.")) lans.push(info.address);
    }
  }
  assert.ok(!["", "0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", null, undefined].some((h) => reachableBroadcastHost(h) === "0.0.0.0"), "通配/缺失不应返回 0.0.0.0");
  assert.ok(!["", "0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", null, undefined].some((h) => reachableBroadcastHost(h) === "127.0.0.1") === (lans.length > 0), "无局域网网卡时才回退 127.0.0.1");
  assert.equal(reachableBroadcastHost("192.168.1.20"), "192.168.1.20", "具体 host 原样返回");
  assert.equal(reachableBroadcastHost("127.0.0.1"), "127.0.0.1", "回环具体 host 原样返回");
});

test("diagnostic redaction: gateway broadcasts news without logging source, subscription or AI errors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diag-node-"));
  const port = await loopbackPort();
  const canary = "CANARY_USER:SECRET@host/path";
  const topic = "CANARY_TOPIC";
  const channel = "CANARY_CHANNEL";
  const title = "CANARY_TITLE";
  const logs = [];
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  let calls = 0;
  const sourceNews = async () => {
    if (++calls === 1) return [{ title, link: "https://example.invalid/" + canary, pubDate: Date.now() }];
    throw new Error(canary);
  };
  const aiUser = createIdentity({ dataDir: dir, nodeId: "diag-user" });
  let n;
  let ws;
  try {
    n = await isolatedNode({ cfg: nodeCfg("diag", port, [], {
      feed: { gateway: true, sourceNews, newsIntervalMs: 30, proxy: canary },
      ai: { gateway: true, complete: async () => { throw new Error(canary); } },
      access: { gateway: [aiUser.pubB64] },
    }), dataDir: dir });
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, "open");
    await sendHelloAs(ws, "diag", "diag-client", aiUser);
    ws.send(JSON.stringify({ type: "switch_channel", channel }));
    await new Promise((r) => setTimeout(r, 100));
    const newsP = new Promise((resolve) => {
      const onMessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "feed-news") { ws.removeEventListener("message", onMessage); resolve(m); }
      };
      ws.addEventListener("message", onMessage);
    });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel, topic, feedType: "news", src: "diag-client", ts: Date.now(), ttl: 6, path: [], id: "diag-sub" }));
    const news = await Promise.race([newsP, new Promise((_, reject) => setTimeout(() => reject(new Error("feed timeout")), 3000))]);
    assert.equal(news.item.title, title);
    assert.equal(news.topic, topic);
    await new Promise((r) => setTimeout(r, 100));
    ws.send(JSON.stringify({ type: "broadcast", kind: "chat-at-ai", channel, text: "hello", src: "diag", nick: "diag", reqId: "diag-ai", ts: Date.now(), ttl: 6, path: [], id: "diag-ai-request" }));
    await new Promise((r) => setTimeout(r, 150));
    const output = logs.join("\n");
    assert.match(output, /\[feed-cycle\]/);
    assert.match(output, /\[feed-news\]/);
    assert.match(output, /\[ai-failed\]/);
    assert.doesNotMatch(output, /CANARY_USER|CANARY_TOPIC|CANARY_CHANNEL|CANARY_TITLE|https:\/\/example\.invalid/);
  } finally {
    ws?.close();
    n?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostic redaction: default feed fetch logs neither URL nor response body", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diag-fetch-"));
  const port = await loopbackPort();
  const canary = "CANARY_USER:SECRET@host/path";
  const logs = [];
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) return { ok: false, status: 503 };
    if (calls === 2) throw Object.assign(new Error(canary), { code: "ECONNRESET" });
    return { ok: true, arrayBuffer: async () => Buffer.from(`<rss><item><title>${canary}</title><link>https://example.invalid/item</link></item></rss>`) };
  });
  const aiUser = createIdentity({ dataDir: dir, nodeId: "diag-fetch-user" });
  let n;
  let ws;
  try {
    n = await isolatedNode({ cfg: nodeCfg("diag-fetch", port, [], {
      feed: { gateway: true, newsUrl: `https://${canary}`, newsParser: "rss", newsIntervalMs: 30 },
      access: { gateway: [aiUser.pubB64] },
    }), dataDir: dir });
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, "open");
    await sendHelloAs(ws, "diag", "diag-fetch-client", aiUser);
    ws.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 100));
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "CANARY_TOPIC", feedType: "news", src: "diag-fetch-client", ts: Date.now(), ttl: 6, path: [], id: "diag-fetch-sub" }));
    const until = Date.now() + 3000;
    while (calls < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls >= 3, "default feed fetch must exercise HTTP, network and successful response paths");
    const output = logs.join("\n");
    assert.match(output, /\[feed-http-failed\] code=http status=503/);
    assert.match(output, /\[feed-parse-failed\] code=connection/);
    assert.doesNotMatch(output, /CANARY_USER|CANARY_TOPIC|https:\/\/example\.invalid/);
  } finally {
    ws?.close();
    n?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostic redaction: invalid proxy construction logs a safe failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diag-proxy-"));
  const port = await loopbackPort();
  const canary = "CANARY_PROXY_USER:SECRET@host/path";
  const logs = [];
  let notify;
  const logged = new Promise(resolve => { notify = resolve; });
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...args) => {
    logs.push(args.join(" "));
    if (logs.some(line => line.includes("[feed-proxy-failed]"))) notify();
  });
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 503 }));
  const user = createIdentity({ dataDir: dir, nodeId: "diag-proxy-user" });
  let n;
  let ws;
  try {
    n = await isolatedNode({ cfg: nodeCfg("diag-proxy", port, [], {
      feed: { gateway: true, proxy: `http://${canary}`, newsIntervalMs: 60000 },
      access: { gateway: [user.pubB64] },
    }), dataDir: dir });
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, "open");
    await sendHelloAs(ws, "proxy", "proxy-client", user);
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "proxy", feedType: "news", src: "proxy-client", ts: Date.now(), ttl: 6, path: [], id: "diag-proxy-sub" }));
    const timeout = setTimeout(() => notify(Promise.reject(new Error("proxy failure not logged"))), 3000);
    try { await logged; } finally { clearTimeout(timeout); }
    const output = logs.join("\n");
    assert.match(output, /\[feed-proxy-failed\] code=config/);
    assert.doesNotMatch(output, /CANARY_PROXY_USER|SECRET@host\/path/);
  } finally {
    ws?.close();
    n?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostic redaction: quote broadcast omits ticker from logs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diag-quote-"));
  const port = await loopbackPort();
  const ticker = "CANARY_TICKER";
  const user = createIdentity({ dataDir: dir, nodeId: "diag-quote-user" });
  const logs = [];
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  const RealDate = Date;
  t.mock.method(globalThis, "Date", class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.UTC(2026, 9, 2, 2, 0)])); }
    static now() { return RealDate.now(); }
  });
  let n;
  let ws;
  try {
    n = await isolatedNode({ cfg: nodeCfg("diag-quote", port, [], {
      feed: { gateway: true, sourceStock: async () => ({ price: 42, chg: 1, pct: 2, ts: Date.now() }), newsIntervalMs: 60000 },
      access: { gateway: [user.pubB64] },
    }), dataDir: dir });
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, "open");
    await sendHelloAs(ws, "quote", "quote-client", user);
    const waitQuote = () => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
      };
      const onMessage = e => {
        const m = JSON.parse(e.data);
        if (m.type !== "feed-quote" || m.ticker !== ticker) return;
        cleanup();
        resolve(m);
      };
      const onClose = () => { cleanup(); reject(new Error("quote socket closed")); };
      const timeout = setTimeout(() => { cleanup(); reject(new Error("quote timeout")); }, 3000);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
    });
    const quote = waitQuote();
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: ticker, feedType: "stock", src: "quote-client", ts: Date.now(), ttl: 6, path: [], id: "diag-quote-sub" }));
    assert.equal((await quote).ticker, ticker);
    const output = logs.join("\n");
    assert.match(output, /\[feed-quote\] count=1/);
    assert.doesNotMatch(output, /CANARY_TICKER/);
    await assert.rejects(waitQuote(), /quote timeout/);
    const pending = waitQuote();
    ws.close();
    let closeGuard;
    try {
      await Promise.race([
        assert.rejects(pending, /quote socket closed/),
        new Promise((_, reject) => { closeGuard = setTimeout(() => reject(new Error("quote close did not reject")), 500); }),
      ]);
    } finally { clearTimeout(closeGuard); }
  } finally {
    ws?.close();
    n?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostic redaction: WSS failure log omits peer ID, address and certificate CN marker", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "diag-wss-"));
  const logs = [];
  let notify;
  const logged = new Promise(resolve => { notify = resolve; });
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...args) => {
    logs.push(args.join(" "));
    if (logs.some(line => line.includes("[tls-peer-failed]"))) notify();
  });
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  let server;
  let n;
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
      "-days", "1", "-subj", "/CN=CANARY_HANDSHAKE_ERROR"], { stdio: "ignore" });
    server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = `127.0.0.1:${server.address().port}`;
    const previousEnv = process.env;
    process.env = { ...previousEnv, TLS_CA_FILE: cert };
    t.after(() => { process.env = previousEnv; });
    n = await isolatedNode({ cfg: nodeCfg("diag-wss", await loopbackPort(), [
      { id: "CANARY_PEER_ID", host: "127.0.0.1", port: server.address().port, tls: true },
    ]), dataDir: dir });
    const timeout = setTimeout(() => notify(Promise.reject(new Error("WSS failure not logged"))), 3000);
    try { await logged; } finally { clearTimeout(timeout); }
    const output = logs.join("\n");
    assert.match(output, /\[tls-peer-failed\] code=unknown/);
    assert.doesNotMatch(output, /CANARY_PEER_ID|CANARY_HANDSHAKE_ERROR/);
    assert.ok(!output.includes(address), "peer address must not be logged");
  } finally {
    n?.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redacted error reply: probe distinguishes fetch failures from empty and preserves successful titles", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reply-probe-"));
  const port = await loopbackPort();
  const canary = "CANARY_USER:SECRET@host/path";
  const user = createIdentity({ dataDir: dir, nodeId: "probe-user" });
  const realFetch = globalThis.fetch;
  const logs = [];
  t.mock.method(console, "warn", (...args) => logs.push(args.join(" ")));
  let mode = "throw";
  const rss = {
    empty: "<rss><channel></channel></rss>",
    brokenChannel: "<rss><channel></rss>",
    extraItems: `<rss><channel>${Array.from({ length: 16 }, (_, i) => `<item><title>item ${i}</title><link>https://example.invalid/${i}</link></item>`).join("")}<item><title>unfinished</channel></rss>`,
    broken: "<rss><item><title>broken",
    missingLink: "<rss><channel><item><title>incomplete</title></item></channel></rss>",
    missingTitle: "<rss><channel><item><link>https://example.invalid/a</link></item></channel></rss>",
    manyOpenItems: `<rss><channel>${"<item>".repeat(30000)}</channel></rss>`,
    manyOpenChannels: `<rss>${"<channel>".repeat(12000)}</rss>`,
    manyOpenTitles: `<rss><channel><item>${"<title>".repeat(12000)}</item></channel></rss>`,
    cdata: '<rss><channel><item><title><![CDATA[fixture <b>title</b>]]></title><link><![CDATA[https://example.invalid/a]]></link><description><![CDATA[hello]]></description><pubDate>Wed, 02 Oct 2002 08:00:00 GMT</pubDate></item></channel></rss>',
    cdataItem: '<rss><item><title><![CDATA[hello <item> world]]></title><link>https://example.invalid/a</link></item></rss>',
    cdataClose: '<rss><item><title><![CDATA[hello </item> world]]></title><link>https://example.invalid/a</link></item></rss>',
    cdataBoth: '<rss><item><title><![CDATA[hello <item> and </item> world]]></title><link>https://example.invalid/a</link></item></rss>',
    cdataFields: '<rss><item><title><![CDATA[hello </title> world]]></title><link><![CDATA[https://example.invalid/a</link>b]]></link><description><![CDATA[hello </description> world]]></description><pubDate>Wed, 02 Oct 2002 08:00:00 GMT</pubDate></item></rss>',
    cdataOpenField: '<rss><item><title><![CDATA[文字 <link>假地址</link>]]></title><link>https://example.invalid/real</link><description><![CDATA[hello <description> world]]></description><pubDate>Wed, 02 Oct 2002 08:00:00 GMT</pubDate></item></rss>',
    cdataOnlyField: '<rss><item><title><![CDATA[文字 <link>假地址</link>]]></title></item></rss>',
    nestedItem: '<rss><item><title>outer</title><item><title>inner</title><link>https://example.invalid/b</link></item><link>https://example.invalid/a</link></item></rss>',
    nonRss: "<html><body>not a feed</body></html>",
    csdnEmpty: "<!doctype html><html><body><p>No articles today</p></body></html>",
    csdnJson: '{"data":[]}',
    jin10Null: "null",
    success: "<rss><item><title>fixture title</title><link>https://example.invalid/a</link></item></rss>",
  };
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    if (mode === "throw") throw Object.assign(new Error(canary), { code: "ECONNRESET" });
    if (mode === "unknown") throw new Error(canary);
    if (mode === "http") return { ok: false, status: 503 };
    return { ok: true, arrayBuffer: async () => Buffer.from(rss[mode]) };
  };
  let n;
  let ws;
  try {
    n = await isolatedNode({ cfg: nodeCfg("reply-probe", port, [], {
      feed: { gateway: true, newsIntervalMs: 60000, newsUrl: "https://example.invalid/rss", newsParser: "rss" }, access: { admin: [user.pubB64], gateway: [user.pubB64] },
    }), dataDir: dir });
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, "open");
    await sendHelloAs(ws, "probe", "probe-client", user);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("probe login timeout")), 3000);
      const onMessage = (e) => {
        if (JSON.parse(e.data).type !== "history") return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve();
      };
      ws.addEventListener("message", onMessage);
    });
    const probe = (id, newsParser = "rss") => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error("probe timeout")); }, 3000);
      const onMessage = (e) => {
        const frame = JSON.parse(e.data);
        if (frame.type === "denied" && frame.id === id) {
          clearTimeout(timer);
          ws.removeEventListener("message", onMessage);
          reject(new Error(`probe denied: ${frame.action}`));
          return;
        }
        if (frame.type !== "feed-probe-result" || frame.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(frame);
      };
      ws.addEventListener("message", onMessage);
      ws.send(JSON.stringify({ type: "feed-probe", id, channel: "general", newsUrl: "https://example.invalid/rss", newsParser }));
    });
    const failure = await probe("network");
    assert.equal(failure.channel, "general");
    assert.equal(failure.ok, false);
    assert.equal(failure.error, "新闻源暂不可用");
    assert.equal(failure.code, "connection");
    assert.doesNotMatch(JSON.stringify(failure), /CANARY_USER|SECRET@host/);
    mode = "unknown";
    const unknown = await probe("unknown");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, "unknown");
    assert.doesNotMatch(JSON.stringify(unknown), /CANARY_USER|SECRET@host/);
    mode = "http";
    const http = await probe("http");
    assert.equal(http.ok, false);
    assert.equal(http.code, "http");
    mode = "empty";
    const beforeJin10 = logs.length;
    const parse = await probe("parse", "jin10");
    assert.equal(parse.ok, false);
    assert.equal(parse.code, "parse");
    assert.deepEqual(logs.slice(beforeJin10).filter(line => line.includes("[feed-parse-failed]")), ["[feed-parse-failed] code=parse"]);
    mode = "jin10Null";
    const beforeJin10Null = logs.length;
    assert.deepEqual(await probe("jin10Null", "jin10"), { type: "feed-probe-result", id: "jin10Null", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    assert.deepEqual(logs.slice(beforeJin10Null).filter(line => line.includes("[feed-parse-failed]")), ["[feed-parse-failed] code=parse"]);
    mode = "empty";
    assert.deepEqual(await probe("empty"), { type: "feed-probe-result", id: "empty", channel: "general", ok: true, count: 0, titles: [] });
    mode = "brokenChannel";
    assert.deepEqual(await probe("brokenChannel"), { type: "feed-probe-result", id: "brokenChannel", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    mode = "extraItems";
    assert.deepEqual(await probe("extraItems"), { type: "feed-probe-result", id: "extraItems", channel: "general", ok: true, count: 15, titles: ["item 0", "item 1", "item 2", "item 3", "item 4"] });
    mode = "csdnJson";
    const beforeCsdnJson = logs.length;
    assert.deepEqual(await probe("csdnJson", "csdn"), { type: "feed-probe-result", id: "csdnJson", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    assert.deepEqual(logs.slice(beforeCsdnJson).filter(line => line.includes("[feed-parse-failed]")), ["[feed-parse-failed] code=parse"]);
    mode = "csdnEmpty";
    assert.deepEqual(await probe("csdnEmpty", "csdn"), { type: "feed-probe-result", id: "csdnEmpty", channel: "general", ok: true, count: 0, titles: [] });
    mode = "broken";
    assert.deepEqual(await probe("broken"), { type: "feed-probe-result", id: "broken", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    mode = "manyOpenItems";
    const originalExec = RegExp.prototype.exec;
    let fullItemScans = 0;
    RegExp.prototype.exec = function (...args) {
      if (this.source === String.raw`<item>[\s\S]*?<\/item>`) {
        fullItemScans++;
        throw new Error("RSS must not scan for complete items from each opening tag");
      }
      return originalExec.apply(this, args);
    };
    try {
      assert.deepEqual(await probe("manyOpenItems"), { type: "feed-probe-result", id: "manyOpenItems", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
      assert.equal(fullItemScans, 0, "大量未闭合 item 不应调用完整 item 正则");
    } finally {
      RegExp.prototype.exec = originalExec;
    }
    for (const [id, forbidden] of [
      ["manyOpenChannels", String.raw`<channel\b[^>]*>[\s\S]*<\/channel\s*>`],
      ["manyOpenTitles", String.raw`<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>`],
    ]) {
      mode = id;
      let scans = 0;
      RegExp.prototype.exec = function (...args) {
        if (this.source === forbidden) scans++;
        return originalExec.apply(this, args);
      };
      try {
        assert.deepEqual(await probe(id), { type: "feed-probe-result", id, channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
        assert.equal(scans, 0, `${id} 不应以未锚定的闭标签正则重复扫描后缀`);
      } finally {
        RegExp.prototype.exec = originalExec;
      }
    }
    for (const id of ["missingLink", "missingTitle", "nonRss"]) {
      mode = id;
      assert.deepEqual(await probe(id), { type: "feed-probe-result", id, channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    }
    mode = "success";
    assert.deepEqual(await probe("success"), { type: "feed-probe-result", id: "success", channel: "general", ok: true, count: 1, titles: ["fixture title"] });
    mode = "cdata";
    assert.deepEqual(await probe("cdata"), { type: "feed-probe-result", id: "cdata", channel: "general", ok: true, count: 1, titles: ["fixture title"] });
    mode = "cdataItem";
    assert.deepEqual(await probe("cdataItem"), { type: "feed-probe-result", id: "cdataItem", channel: "general", ok: true, count: 1, titles: ["hello  world"] });
    mode = "cdataClose";
    assert.deepEqual(await probe("cdataClose"), { type: "feed-probe-result", id: "cdataClose", channel: "general", ok: true, count: 1, titles: ["hello  world"] });
    mode = "cdataBoth";
    assert.deepEqual(await probe("cdataBoth"), { type: "feed-probe-result", id: "cdataBoth", channel: "general", ok: true, count: 1, titles: ["hello  and  world"] });
    mode = "cdataFields";
    assert.deepEqual(await probe("cdataFields"), { type: "feed-probe-result", id: "cdataFields", channel: "general", ok: true, count: 1, titles: ["hello  world"] });
    mode = "cdataOpenField";
    assert.deepEqual(await probe("cdataOpenField"), { type: "feed-probe-result", id: "cdataOpenField", channel: "general", ok: true, count: 1, titles: ["文字 假地址"] });
    mode = "cdataOnlyField";
    assert.deepEqual(await probe("cdataOnlyField"), { type: "feed-probe-result", id: "cdataOnlyField", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    mode = "nestedItem";
    assert.deepEqual(await probe("nestedItem"), { type: "feed-probe-result", id: "nestedItem", channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
    mode = "missingLink";
    const frames = [];
    ws.addEventListener("message", e => frames.push(JSON.parse(e.data)));
    let finishCycle;
    const cycle = new Promise(resolve => { finishCycle = resolve; });
    t.mock.method(console, "log", (...args) => {
      if (args.join(" ").includes("[feed-news] count=0")) finishCycle();
    });
    const before = fetches;
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "fixture", feedType: "news", src: "probe-client", ts: Date.now(), ttl: 6, path: [], id: "probe-sub" }));
    let guard;
    try {
      await Promise.race([cycle, new Promise((_, reject) => { guard = setTimeout(() => reject(new Error("gateway cycle timeout")), 3000); })]);
    } finally { clearTimeout(guard); }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetches, before + 1, "订阅即时触发一次网关 fetch，不等待定时器");
    assert.equal(frames.some(frame => frame.type === "feed-news"), false, "同一损坏响应不能产生 feed-news");
    mode = "cdata";
    const cdataNews = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error("CDATA news timeout")); }, 3000);
      const onMessage = (e) => {
        const frame = JSON.parse(e.data);
        if (frame.type !== "feed-news" || frame.topic !== "fixture") return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(frame.item);
      };
      ws.addEventListener("message", onMessage);
    });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "cdata-fixture", feedType: "news", src: "probe-client", ts: Date.now(), ttl: 6, path: [], id: "cdata-sub" }));
    const cdataItem = await cdataNews;
    assert.equal(cdataItem.link, "https://example.invalid/a");
    assert.equal(cdataItem.desc, "hello");
    assert.equal(cdataItem.pubDate, Date.parse("Wed, 02 Oct 2002 08:00:00 GMT"));
    mode = "cdataBoth";
    const bothNews = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error("CDATA item news timeout")); }, 3000);
      const onMessage = (e) => {
        const frame = JSON.parse(e.data);
        if (frame.type !== "feed-news" || frame.topic !== "fixture" || frame.item.title !== "hello  and  world") return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(frame);
      };
      ws.addEventListener("message", onMessage);
    });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "cdata-both-fixture", feedType: "news", src: "probe-client", ts: Date.now(), ttl: 6, path: [], id: "cdata-both-sub" }));
    const bothFrame = await bothNews;
    assert.equal(bothFrame.item.link, "https://example.invalid/a");
    mode = "cdataFields";
    const fieldsNews = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error("CDATA fields news timeout")); }, 3000);
      const onMessage = (e) => {
        const frame = JSON.parse(e.data);
        if (frame.type !== "feed-news" || frame.topic !== "fixture" || frame.item.title !== "hello  world") return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(frame.item);
      };
      ws.addEventListener("message", onMessage);
    });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "cdata-fields-fixture", feedType: "news", src: "probe-client", ts: Date.now(), ttl: 6, path: [], id: "cdata-fields-sub" }));
    const fieldsItem = await fieldsNews;
    assert.equal(fieldsItem.link, "https://example.invalid/ab");
    assert.equal(fieldsItem.desc, "hello world");
    assert.equal(fieldsItem.pubDate, Date.parse("Wed, 02 Oct 2002 08:00:00 GMT"));
    mode = "cdataOpenField";
    const openFieldNews = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error("CDATA opening field news timeout")); }, 3000);
      const onMessage = (e) => {
        const frame = JSON.parse(e.data);
        if (frame.type !== "feed-news" || frame.topic !== "fixture" || frame.item.title !== "文字 假地址") return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(frame.item);
      };
      ws.addEventListener("message", onMessage);
    });
    ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: "cdata-open-fixture", feedType: "news", src: "probe-client", ts: Date.now(), ttl: 6, path: [], id: "cdata-open-sub" }));
    const openFieldItem = await openFieldNews;
    assert.equal(openFieldItem.link, "https://example.invalid/real");
    assert.equal(openFieldItem.desc, "hello world");
    assert.equal(openFieldItem.pubDate, Date.parse("Wed, 02 Oct 2002 08:00:00 GMT"));
  } finally {
    ws?.close();
    n?.close();
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RSS gateway logs only damaged feeds and retains complete items before bad entries", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rss-partial-"));
  const user = createIdentity({ dataDir: dir, nodeId: "rss-partial-user" });
  const realFetch = globalThis.fetch;
  const logs = [];
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  const complete = '<item><title>complete fixture</title><link>https://example.invalid/complete</link><description>safe body</description><pubDate>Wed, 02 Oct 2002 08:00:00 GMT</pubDate></item>';
  const feeds = {
    damaged: `<rss><channel>${complete}<item><title>CANARY_BAD_ITEM</title></channel></rss>`,
    missing: `<rss><channel>${complete}<item><title>CANARY_BAD_ITEM</title></item></channel></rss>`,
    structural: "<rss><channel>CANARY_BAD_ITEM</rss>",
    badOnly: "<rss><channel><item><title>CANARY_BAD_ITEM</title></item></channel></rss>",
    empty: "<rss><channel></channel></rss>",
  };
  let body;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => Buffer.from(body) });
  try {
    for (const [kind, xml] of Object.entries(feeds)) {
      body = xml;
      const port = await loopbackPort();
      let n, ws;
      try {
        n = await isolatedNode({ cfg: nodeCfg(`rss-partial-${kind}`, port, [], {
          feed: { gateway: true, newsIntervalMs: 60000, newsUrl: "https://example.invalid/rss", newsParser: "rss" },
          access: { admin: [user.pubB64], gateway: [user.pubB64] },
        }), dataDir: dir });
        ws = new WebSocket(`ws://127.0.0.1:${port}`);
        await once(ws, "open");
        await sendHelloAs(ws, "partial", `partial-${kind}`, user);
        const awaitFrame = (predicate, label) => new Promise((resolve, reject) => {
          const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error(`${label} timeout`)); }, 3000);
          const onMessage = e => {
            const frame = JSON.parse(e.data);
            if (!predicate(frame)) return;
            clearTimeout(timer);
            ws.removeEventListener("message", onMessage);
            resolve(frame);
          };
          ws.addEventListener("message", onMessage);
        });
        await awaitFrame(frame => frame.type === "history", "login");
        const beforeProbe = logs.length;
        const probe = awaitFrame(frame => frame.type === "feed-probe-result" && frame.id === kind, "probe");
        ws.send(JSON.stringify({ type: "feed-probe", id: kind, channel: "general", newsUrl: "https://example.invalid/rss", newsParser: "rss" }));
        assert.deepEqual(await probe, kind === "empty"
          ? { type: "feed-probe-result", id: kind, channel: "general", ok: true, count: 0, titles: [] }
          : { type: "feed-probe-result", id: kind, channel: "general", ok: false, error: "新闻源暂不可用", code: "parse" });
        const parseLogs = () => logs.slice(beforeProbe).filter(line => line.includes("[feed-parse-failed]"));
        assert.deepEqual(parseLogs(), kind === "empty" ? [] : ["[feed-parse-failed] code=parse"]);

        const frames = [];
        ws.addEventListener("message", e => frames.push(JSON.parse(e.data)));
        let finishCycle;
        const cycle = new Promise(resolve => { finishCycle = resolve; });
        const logStart = logs.length;
        const logMock = t.mock.method(console, "log", (...args) => {
          const line = args.join(" ");
          logs.push(line);
          if (line === `[feed-news] count=${kind === "damaged" || kind === "missing" ? 1 : 0}`) finishCycle();
        });
        const news = kind === "damaged" || kind === "missing"
          ? awaitFrame(frame => frame.type === "feed-news" && frame.topic === kind, "partial news") : null;
        ws.send(JSON.stringify({ type: "broadcast", kind: "feed-subscribe", channel: "general", topic: kind, feedType: "news", src: `partial-${kind}`, ts: Date.now(), ttl: 6, path: [], id: `partial-sub-${kind}` }));
        let guard;
        try {
          await Promise.race([cycle, new Promise((_, reject) => { guard = setTimeout(() => reject(new Error("gateway cycle timeout")), 3000); })]);
          if (news) {
            const frame = await news;
            assert.equal(frame.channel, "general");
            assert.equal(frame.item.title, "complete fixture");
            assert.equal(frame.item.link, "https://example.invalid/complete");
            assert.equal(frame.item.desc, "safe body");
            assert.equal(frame.item.pubDate, Date.parse("Wed, 02 Oct 2002 08:00:00 GMT"));
          } else {
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(frames.some(frame => frame.type === "feed-news"), false);
          }
          assert.deepEqual(logs.slice(logStart).filter(line => line.includes("[feed-parse-failed]")),
            kind === "empty" ? [] : ["[feed-parse-failed] code=parse"]);
          assert.doesNotMatch(logs.join("\n"), /CANARY_BAD_ITEM|example\.invalid\/complete/);
        } finally { clearTimeout(guard); logMock.mock.restore(); }
      } finally {
        ws?.close();
        n?.close();
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redacted error reply: AI failure retains request correlation without exception text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reply-ai-"));
  const port = await loopbackPort();
  const canary = "CANARY_USER:SECRET@host/path";
  const user = createIdentity({ dataDir: dir, nodeId: "reply-ai-user" });
  let n;
  let ws;
  try {
    n = await isolatedNode({ cfg: nodeCfg("reply-ai", port, [], {
      ai: { gateway: true, complete: async () => { throw new Error(canary); } },
      access: { gateway: [user.pubB64] },
    }), dataDir: dir });
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(ws, "open");
    await sendHelloAs(ws, "ai", "ai-client", user);
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.removeEventListener("message", onMessage); reject(new Error("AI reply timeout")); }, 3000);
      const onMessage = (e) => {
        const frame = JSON.parse(e.data);
        if (frame.type !== "ai-reply" || frame.reqId !== "reply-request") return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        resolve(frame);
      };
      ws.addEventListener("message", onMessage);
    });
    ws.send(JSON.stringify({ type: "broadcast", kind: "chat-at-ai", channel: "general", text: "synthetic prompt", src: "ai-client", nick: "ai", reqId: "reply-request", ts: Date.now(), ttl: 6, path: [], id: "reply-frame" }));
    const frame = await reply;
    assert.equal(frame.channel, "general");
    assert.equal(frame.prompt, "synthetic prompt");
    assert.equal(frame.text, "AI 暂时不可用");
    assert.doesNotMatch(JSON.stringify(frame), /CANARY_USER|SECRET@host/);
  } finally {
    ws?.close();
    n?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AI: 网关(mock) 处理 chat-at-ai 返回 ai-reply（总结词附新闻）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-"));
  const mockComplete = async (messages) => {
    const sys = messages.find((m) => m.role === "system");
    return sys ? "新闻：今日A股大涨，已按频道新闻总结。" : "通用回复：你好！";
  };
  const aiUser = createIdentity({ dataDir: dir, nodeId: "ai-user" });
  const n = await isolatedNode({
    cfg: nodeCfg("a-gw", await loopbackPort(), [], {
      feed: { gateway: true, mockSources: true },
      ai: { gateway: true, complete: mockComplete },
      access: { gateway: [aiUser.pubB64], peers: ["a-gw", "a-nongw", "b-gw"] },
    }),
    dataDir: dir,
  });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + n.port);
    await new Promise((r) => (ws.onopen = r));
    await sendHelloAs(ws, 'alice', 'alicec', aiUser);
    ws.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 200));
    ws.send(JSON.stringify({type:'broadcast',kind:'feed-subscribe',channel:'general',topic:'IT',feedType:'news',src:'alicec',ts:Date.now(),ttl:6,path:[],id:'ai-feed'}));
    await new Promise((r) => setTimeout(r, 300));
    const replyP = new Promise((res) => { ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.type === "ai-reply") res(m); }); });
    ws.send(JSON.stringify({
      type: "broadcast", kind: "chat-at-ai", channel: "general", text: "帮我总结今天新闻",
      src: "a-gw", nick: "alice", reqId: "r1", ts: Date.now(), ttl: 6, path: [], id: "ai-r1:" + Date.now(),
    }));

    const got = await Promise.race([replyP, new Promise((_, rej) => setTimeout(() => rej(new Error("ai-reply timeout")), 5000))]);
    assert.equal(got.type, "ai-reply");
    assert.equal(got.reqId, "r1");
    assert.ok(got.text.includes("新闻"));
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AI: 非网关节点收到 chat-at-ai 不返回 ai-reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-nogw-"));
  const n = await isolatedNode({
    cfg: nodeCfg("a-ng", await loopbackPort(), [], { feed: { gateway: false }, ai: { gateway: false }, access:{gateway:[testIdent.pubB64]} }),
    dataDir: dir,
  });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    const ws = client("ws://127.0.0.1:" + n.port);
    await new Promise((r) => (ws.onopen = r));
    await sendHello(ws, 'bob', 'bobc');
    ws.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 200));
    let gotReply = false;
    ws.onmessage = (e) => { if (JSON.parse(e.data).type === "ai-reply") gotReply = true; };
    ws.send(JSON.stringify({
      type: "broadcast", kind: "chat-at-ai", channel: "general", text: "你好",
      src: "bobc", nick: "bob", reqId: "r2", ts: Date.now(), ttl: 6, path: [], id: "ai-r2:" + Date.now(),
    }));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(gotReply, false);
  } finally {
    n.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AI: 多节点（浏览器A→网关→浏览器B）chat-at-ai 全链路 ai-reply", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "ai-mA-"));
  const dirB = mkdtempSync(join(tmpdir(), "ai-mB-"));
  const [PORT_A, PORT_B] = await Promise.all([loopbackPort(),loopbackPort()]);
  const mockComplete = async (messages) => {
    const hasUser = messages.some((m) => m.role === "user" && typeof m.content === "string" && m.content.length > 0);
    return "多节点回答：" + (hasUser ? "已收到问题" : "未收到问题");
  };
  // 节点1：浏览器A所在，非网关，仅把 chat-at-ai 透传给邻居（节点2网关）
  const aiUser = createIdentity({ dataDir: dirA, nodeId: "ai-multi" });
  const access = { gateway: [aiUser.pubB64], peers: ["a-nongw", "b-gw"] };
  const a = await isolatedNode({
    cfg: nodeCfg("a-nongw", PORT_A, [{ id: "b-gw", host: "127.0.0.1", port: PORT_B }], {
      feed: { gateway: false },
      ai: { gateway: false },
      access,
    }),
    dataDir: dirA,
  });
  // 节点2：网关，浏览器B所在，真正调用 mockComplete 并广播 ai-reply。
  // 为使 ai-reply 能沿邻居链路路由回节点1，需把节点1声明为对等 peer（双向邻居）。
  const b = await isolatedNode({
    cfg: nodeCfg("b-gw", PORT_B, [{ id: "a-nongw", host: "127.0.0.1", port: PORT_A }], {
      feed: { gateway: false },
      ai: { gateway: true, complete: mockComplete },
      access,
    }),
    dataDir: dirB,
  });
  const clientClients = [];
  const client = (url) => { const w = new WebSocket(url); clientClients.push(w); return w; };
  try {
    await new Promise((r) => setTimeout(r, 600)); // 等待 A/B 节点 peer 建连与频道就绪

    // 浏览器 B（网关本地）监听 ai-reply
    const wb = client("ws://127.0.0.1:" + PORT_B);
    await new Promise((r) => (wb.onopen = r));
    await sendHello(wb, 'bob', 'bobcl');
    wb.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    const replyAtB = new Promise((res) => { wb.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "ai-reply") res(m); }; });

    // 浏览器 A（提问方，跨节点转发）监听 ai-reply
    const wa = client("ws://127.0.0.1:" + PORT_A);
    await new Promise((r) => (wa.onopen = r));
    await sendHelloAs(wa, 'alice', 'alicecl', aiUser);
    wa.send(JSON.stringify({ type: "switch_channel", channel: "general" }));
    await new Promise((r) => setTimeout(r, 300));
    const reqId = "req-multi-" + Date.now();
    const replyAtA = new Promise((res) => { wa.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "ai-reply") res(m); }; });

    // 浏览器 A 发起提问：节点1 非网关不回复，但帧透传给邻居节点2网关 → 网关 mock 回 ai-reply → 广播回节点1 → 浏览器 A 收到
    wa.send(JSON.stringify({
      type: "broadcast", kind: "chat-at-ai", channel: "general", text: "今天新闻有哪些？",
      src: "a-nongw", nick: "alice", reqId, ts: Date.now(), ttl: 6, path: [], id: "ai-m" + Date.now(),
    }));

    const gotA = await Promise.race([replyAtA, new Promise((_, rej) => setTimeout(() => rej(new Error("跨节点 ai-reply 未到达浏览器 A（邻居转发 + id 路由失败）")), 6000))]);
    assert.equal(gotA.type, "ai-reply", "浏览器 A 应收到 ai-reply（经节点间转发路径）");
    assert.equal(gotA.reqId, reqId, "提问方 reqId 应回显");
    assert.ok(gotA.text.includes("多节点回答"), "ai-reply text 应为网关 mock 回复");

    const gotB = await Promise.race([replyAtB, new Promise((_, rej) => setTimeout(() => rej(new Error("ai-reply 未到达网关本地浏览器 B")), 4000))]);
    assert.equal(gotB.reqId, reqId, "同频道浏览器 B 也应收到同一 reqId 的 ai-reply");
  } finally {
    a.close(); b.close();
    for (const w of clientClients) w.close();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});
