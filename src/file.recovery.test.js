import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, WebSocket as NodeSocket } from "ws";
import { createFileStore } from "./file.store.js";
import { createIdentity } from "./identity.js";
import { probeFreePort, startNode } from "./node.js";
import { deriveKey, deriveChannelKey, encryptBuffer, decryptBuffer } from "./crypto.js";

const host = "127.0.0.1";
const bytes = ["A", "bcdef", "GH"];
const hash = s => createHash("sha256").update(s).digest("hex");
const base = { type: "broadcast", fileId: "f", ttl: 6, path: [], ts: Date.now() };
const meta = { ...base, kind: "file-meta", id: "meta", chunks: 3, size: 8, clientId: "cl",
  name: "actual.txt", mime: "text/plain", srcNick: "alice", channel: "general" };
const part = (idx, s = bytes[idx]) => ({ ...base, kind: "file-part", idx, id: `p${idx}`,
  payload: Buffer.from(s).toString("base64"), hash: hash(s) });
const request = (id, missing) => ({ ...base, id, kind: "file-request", src: "peer", missing });
let nextPort = 43840;

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function storeAt(dataDir, pass = process.env.STORAGE_PASSPHRASE) {
  const key = pass && deriveChannelKey(deriveKey(pass, readFileSync(join(dataDir, "enc-salt"))), "__files__");
  return createFileStore({ dataDir, enc: key && {
    encryptBuffer: (b, aad) => encryptBuffer(b, key, aad),
    decryptBuffer: (p, aad) => decryptBuffer(p, key, aad),
  } });
}

async function deleteRoom({send, until}, channel = 'room') {
  send({ type: 'channel-delete-propose', channel });
  const invite = (await until(m => m.type === 'channel-delete-invite')).at(-1);
  assert.equal(invite.channel, channel);
  send({ type: 'channel-delete-agree', channel, reqId: invite.reqId });
  return until(m => m.type === 'channel-deleted' || m.type === 'channel-delete-cancelled');
}

// Collect outgoing frames up to a protocol barrier on the same socket.
function inbox(ws) {
  const frames = [];
  ws.addEventListener("message", e => frames.push(JSON.parse(e.data)));
  return async predicate => {
    const signal = AbortSignal.timeout(3500);
    while (!frames.some(predicate)) await once(ws, "message", { signal });
    return frames.splice(0, frames.findIndex(predicate) + 1);
  };
}

async function run(t, dataDir, id, peers = [], reservedPort, admin = false, allowLegacyHello = false) {
  const port = reservedPort ?? await probeFreePort(nextPort);
  nextPort = Math.max(nextPort, port + 1);
  const self = { id, host, port };
  const ident = createIdentity({ dataDir: join(dataDir, "browser"), nodeId: 'browser' });
  const access = admin ? { admin: [ident.pubB64] } : undefined;
  const node = await startNode({ cfg: { self, peers, access, allowLegacyHello }, dataDir, publicDir: dataDir,
    shareDir: join(dataDir, "share"), listenHost: host, discoveryEnabled: false });
  const ws = new WebSocket(`ws://${host}:${port}`);
  let stopped = false;
  function close() {
    if (!stopped) { stopped = true; ws.close(); node.close(); }
  }
  t.after(close);
  const until = inbox(ws);
  const send = frame => ws.send(JSON.stringify(frame));
  await once(ws, "open", { signal: AbortSignal.timeout(3000) });
  const challenge = await until(m => m.type === "challenge").then(ms => ms.find(m => m.type === "challenge").challenge);
  const clientId = 'cl';
  send({ type: "hello", clientId, nick: "alice", pub: ident.pubB64, challenge,
    sig: ident.sign(`hello|${clientId}|alice|${ident.pubB64}|${challenge}`) });
  await until(m => m.type === "history");
  return { ws, send, close, until, self, store: storeAt(dataDir), history: node.history, ident, clientId,
    barrier() { send({ type: "switch_channel", channel: "general" }); return until(m => m.type === "history"); } };
}

async function visitor(t, b) {
  const ws = new WebSocket(`ws://${host}:${b.self.port}`);
  t.after(() => ws.close());
  const until = inbox(ws);
  const {challenge} = (await until(m => m.type === 'challenge')).at(-1);
  const send = frame => ws.send(JSON.stringify(frame));
  function login(clientId, legacy = false) {
    const pub = b.ident.pubB64;
    send({type:'hello', clientId, nick:'bob', pub, challenge:legacy ? undefined : challenge,
      sig:b.ident.sign(`hello|${clientId}|bob|${pub}` + (legacy ? '' : `|${challenge}`))});
  }
  return {ws, send, until, login};
}

for (const legacy of [true,false]) test(`identity rejects ${legacy ? 'offline bound legacy' : 'runtime corrupt bindings'}`, async t => {
  const dir = sandbox(t);
  const b = await run(t, dir, 'local', [], undefined, false, true);
  const file = join(dir,'identity-bindings-local.json');
  const original = readFileSync(file);
  if (legacy) { b.ws.close(); await once(b.ws,'close'); }
  else writeFileSync(file,'{');
  const v = await visitor(t,b);
  const closed = once(v.ws,'close',{signal:AbortSignal.timeout(1500)});
  v.login('cl',legacy);
  assert.equal((await closed)[0].code,4403);
  assert.deepEqual(readFileSync(file),legacy ? original : Buffer.from('{'));
  writeFileSync(file,original);
  const next = await visitor(t,b);
  next.login('new');
  await next.until(m => m.type === 'history');
});

test('identity rejects anonymous and foreign file publications and browser rename broadcasts', async t => {
  const b = await run(t,sandbox(t),'local');
  const v = await visitor(t,b);
  for (const id of ['anon','foreign']) {
    v.send({...base,kind:'rename',clientId:'cl',nick:'wrong',id:'r'+id,path:['peer']});
    v.send({...meta,id,fileId:id});
    bytes.forEach((_,i) => v.send({...part(i),fileId:id}));
    if (id === 'anon') v.login('other');
    else v.send({type:'switch_channel',channel:'general'});
    await v.until(m => m.type === 'history');
  }
  const events = await b.barrier();
  assert.deepEqual(events.filter(e => ['renamed','file'].includes(e.type)),[]);
  assert.deepEqual(b.history.list(),[]);
  for (const id of ['anon','foreign']) assert.equal(b.store.hasIndex(id),false);
});

test('identity takes file author from current session', async t => {
  const b = await run(t,sandbox(t),'local');
  b.send({...meta,srcNick:'wrong'});
  bytes.forEach((_,i) => b.send(part(i)));
  assert.equal((await b.until(m => m.type === 'file')).at(-1).nick,'alice');
  assert.equal(b.history.list()[0].nick,'alice');
});

test('identity requires the upload channel for parts and cancellation', async t => {
  const b = await run(t,sandbox(t),'local');
  b.send(meta);
  b.send({type:'switch_channel',channel:'other'});
  b.send(part(0,'Z'));
  b.send({...base,kind:'file-cancel',id:'cancel'});
  await b.until(m => m.type === 'history' && m.channel === 'other');
  await b.barrier();
  assert.equal(b.store.hasIndex('f'),false);
  bytes.forEach((_,i) => b.send(part(i)));
  await b.barrier();
  assert.equal(b.store.read('f').buffer.toString(),bytes.join(''));
});

test('identity rejects another login supplying parts or cancelling an active upload', async t => {
  const b = await run(t,sandbox(t),'local');
  const v = await visitor(t,b);
  v.login('other');
  await v.until(m => m.type === 'history');
  b.send(meta);
  await b.barrier();
  v.send(part(0,'Z'));
  v.send({...base,kind:'file-cancel',id:'cancel'});
  v.send({type:'switch_channel',channel:'general'});
  await v.until(m => m.type === 'history');
  assert.equal(b.store.hasIndex('f'),false);
  bytes.forEach((_,i) => b.send(part(i)));
  await b.barrier();
  assert.equal(b.store.read('f').buffer.toString(),bytes.join(''));
});

async function observed(t, dataDir = sandbox(t), admin = false, id = 'local', peerId = 'peer') {
  const server = new WebSocketServer({ host, port: 0 });
  t.after(() => { for (const ws of server.clients) ws.terminate(); server.close(); });
  await once(server, "listening");
  const connected = once(server, 'connection').then(([ws]) => ({ outgoing: inbox(ws), peerSend: m => ws.send(JSON.stringify(m)) }));
  const b = await run(t, dataDir, id, [{ host, port: server.address().port, id: peerId }], undefined, admin);
  const {outgoing, peerSend} = await connected;
  async function peerPart(frame) {
    peerSend({...frame, src:peerId, path:[peerId]});
    const marker = 'seen-' + frame.id;
    peerSend(request(marker,[9999]));
    await outgoing(m => m.id === marker);
  }
  return { ...b, outgoing, peerSend, peerPart };
}

async function slowLinks(t) {
  const sockets = new Map();
  const original = NodeSocket.prototype.send;
  t.mock.method(NodeSocket.prototype, 'send', function (...args) {
    sockets.set(this.url ? new URL(this.url).port : '', this);
    return original.apply(this, args);
  });
  const peers = [], links = [];
  for (const id of ['peer', 'fast']) {
    const server = new WebSocketServer({ host, port: 0 });
    t.after(() => { for (const ws of server.clients) ws.terminate(); server.close(); });
    await once(server, 'listening');
    peers.push({ host, port: server.address().port, id });
    links.push(once(server, 'connection').then(([ws]) => ({ server, ws, until: inbox(ws) })));
  }
  const b = await run(t, sandbox(t), 'local', peers);
  const [slow, fast] = await Promise.all(links);
  await Promise.all([slow, fast].map(link => link.until(m => m.kind === 'version-update')));
  const peer = sockets.get(String(peers[0].port));
  const browser = sockets.get('');
  for (const s of [peer, browser]) Object.defineProperty(s, 'bufferedAmount', { writable: true, value: 8 << 20 });
  return { b, peer, browser, fast, slow, ask: m => fast.ws.send(JSON.stringify(m)) };
}

test('backpressure isolates relay, direct pulls, resends and browser notifications', async t => {
  const { b, peer, browser, fast, slow, ask } = await slowLinks(t);
  const sends = t.mock.method(peer, 'send');
  const notices = t.mock.method(browser, 'send');
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  const frames = await fast.until(m => m.id === meta.id);
  ask(request('ask', [0, 1, 2]));
  await fast.until(m => m.id === 'ask');
  assert.ok(frames.some(m => m.id === meta.id));
  assert.equal(sends.mock.callCount(), 0);
  assert.equal(notices.mock.callCount(), 0);
  peer.bufferedAmount = browser.bufferedAmount = 0;
  const resumed = await slow.until(m => m.id === 'ask');
  assert.ok(resumed.some(m => m.kind === 'file-request' && m.src === 'local'));
  assert.deepEqual(resumed.filter(m => m.kind === 'file-part').map(m => m.idx), [0, 1, 2]);
  await b.until(m => m.type === 'file');
});

test('overlapping resends coalesce per connection and allow a later retry', async t => {
  const { b, peer, browser, slow, fast, ask } = await slowLinks(t);
  browser.bufferedAmount = 0;
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  await b.until(m => m.type === 'file');
  for (let i = 0; i < 10; i++) ask(request('repeat' + i, i ? [1, 2] : [0, 1]));
  ask({ ...request('healthy', [1]), src: 'fast' });
  const healthy = await fast.until(m => m.id === 'healthy');
  const indices = frames => frames.filter(m => m.kind === 'file-part').map(m => m.idx);
  assert.deepEqual(indices(healthy), [1]);
  peer.bufferedAmount = 0;
  assert.deepEqual(indices(await slow.until(m => m.id === 'healthy')), [0, 1, 2]);
  ask(request('retry', [1]));
  assert.deepEqual(indices(await slow.until(m => m.id === 'retry')), [1]);
});

test('backpressure rechecks between resend parts and relays incoming peer parts independently', async t => {
  const { b, peer, browser, fast, slow, ask } = await slowLinks(t);
  peer.bufferedAmount = browser.bufferedAmount = 0;
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  await b.until(m => m.type === 'file');
  const send = peer.send.bind(peer);
  const sent = [];
  peer.send = (data, cb) => {
    const frame = JSON.parse(data);
    if (frame.kind === 'file-part') {
      sent.push(frame.idx);
      if (frame.idx === 0) peer.bufferedAmount = 8 << 20;
    }
    send(data, cb);
  };
  ask(request('resend', [0, 1]));
  await fast.until(m => m.id === 'resend');
  ask(request('overlap', [0, 1, 2]));
  await fast.until(m => m.id === 'overlap');
  fast.ws.send(JSON.stringify({ ...part(3, 'x'), src: 'fast', path: ['fast'] }));
  fast.ws.send(JSON.stringify({ ...request('barrier', [0]), src: 'other', path: ['other'] }));
  await fast.until(m => m.id === 'barrier');
  assert.deepEqual(sent, [0]);
  peer.bufferedAmount = 0;
  await slow.until(m => m.id === 'p3');
  assert.deepEqual(sent, [0, 1, 2, 3]);
});

test('backpressure resumes an in-flight resend after completion releases dispatcher parts', async t => {
  const { b, peer, browser, fast, slow, ask } = await slowLinks(t);
  peer.bufferedAmount = browser.bufferedAmount = 0;
  b.send(meta);
  b.send(part(0));
  b.send(part(1));
  const send = peer.send.bind(peer);
  peer.send = (data, cb) => {
    if (JSON.parse(data).idx === 0) peer.bufferedAmount = 8 << 20;
    send(data, cb);
  };
  await b.barrier();
  ask(request('during', [0, 1]));
  await fast.until(m => m.id === 'during');
  b.send(part(2));
  await b.until(m => m.type === 'file');
  peer.bufferedAmount = 0;
  const frames = await slow.until(m => m.id === 'during');
  assert.deepEqual(frames.filter(m => m.kind === 'file-part').map(m => m.payload), [part(0).payload, part(1).payload]);
});

test('backpressure isolates asynchronous write failure from healthy neighbors', async t => {
  const { b, peer, fast } = await slowLinks(t);
  peer.bufferedAmount = 0;
  peer.send = (_, cb) => queueMicrotask(() => cb?.(Error('write failed')));
  const closed = once(peer, 'close', { signal: AbortSignal.timeout(1500) });
  b.send(meta);
  await Promise.all([closed, fast.until(m => m.id === meta.id)]);
});

test('backpressure overflow disconnects only the stalled socket and never replays its backlog', async t => {
  const { ask, peer, fast, slow } = await slowLinks(t);
  const next = once(slow.server, 'connection').then(([ws]) => inbox(ws));
  const closed = once(peer, 'close', { signal: AbortSignal.timeout(1500) });
  for (let i = 0; i < 600; i++) ask(request('q' + i, [0]));
  await Promise.all([closed, fast.until(m => m.id === 'q599')]);
  assert.equal(peer.readyState, NodeSocket.CLOSED);
  const until = await next;
  ask(request('fresh', [0]));
  const frames = await until(m => m.id === 'fresh');
  assert.equal(frames.some(m => m.id.startsWith('q')), false);
});

for (const damage of ["shared", "detached", "missing"]) {
  test(`restore requests only the ${damage} bad part and accepts a verified retry`, async t => {
    const b = await observed(t);
    const store = b.store;
    const received = bytes.map((s, idx) => ({ idx, hash: hash(s) }));
    for (const e of received) assert.ok(store.savePart("f", e.idx, Buffer.from(bytes[e.idx]), e.hash));
    store.saveIndex("f", { chunks: 3, received });
    const view = join(store.dir, "f.part-1");
    if (damage !== "shared") unlinkSync(view);
    if (damage !== "missing") writeFileSync(view, "wrong");
    b.send(meta);
    const frames = await b.outgoing(m => m.id === meta.id);
    assert.deepEqual(frames.filter(m => m.kind === "file-request").map(m => m.missing), [[1]]);
    assert.deepEqual(store.readIndex("f").received, [received[0], received[2]]);
    b.send(part(1, "other"));
    await b.barrier();
    assert.equal(store.has("f"), false);
    b.send(part(1));
    const events = await b.barrier();
    assert.equal(events.filter(m => m.type === "file").length, 1);
    assert.equal(store.read("f").buffer.toString(), bytes.join(""));
    assert.equal(store.hasIndex("f"), false);
    assert.ok(store.savePart("reuse", 0, Buffer.from(bytes[1]), received[1].hash));
  });
}

test("restart serves original boundaries to a real receiver with a partial index", async t => {
  const dir = sandbox(t);
  const first = await run(t, dir, "source");
  first.send(meta);
  for (const idx of [2, 0, 1]) first.send(part(idx));
  await first.barrier();
  const original = first.store.readMeta("f");
  assert.equal(original.name, meta.name);
  first.close();
  // Observe the receiver's actual missing set and relay it to the restarted source.
  const receiver = await observed(t);
  const source = await observed(t, dir, false, 'source', receiver.self.id);
  const middle = hash(bytes[1]);
  receiver.store.savePart("f", 1, Buffer.from(bytes[1]), middle);
  receiver.store.saveIndex("f", { chunks: 3, received: [{ idx: 1, hash: middle }] });
  receiver.send(meta);
  const frames = await receiver.outgoing(m => m.id === meta.id);
  const pull = frames.find(m => m.kind === "file-request");
  assert.deepEqual(pull.missing, [0, 2]);
  source.peerSend(pull);
  const replies = await source.outgoing(m => m.kind === 'file-part' && m.idx === 2);
  const parts = replies.filter(m => m.kind === 'file-part');
  assert.deepEqual(parts.map(m => m.idx), [0,2]);
  for (const frame of parts) receiver.peerSend(frame);
  const events = await receiver.until(m => m.type === "file");
  const file = events.at(-1);
  assert.equal(file.name, meta.name);
  assert.equal(file.nick, meta.srcNick);
  assert.equal(file.mime, meta.mime);
  assert.equal(file.clientId, meta.clientId);
  assert.equal(file.channel, meta.channel);
  assert.equal(await (await fetch(`http://${host}:${receiver.self.port}${file.url}`)).text(), bytes.join(""));
  assert.deepEqual(source.store.readMeta("f"), original);
  assert.equal(receiver.history.list("general").filter(m => m.fileId === "f").length, 1);
  assert.equal(receiver.store.hasIndex("f"), false);
  if (process.env.STORAGE_PASSPHRASE) assert.equal(readFileSync(join(dir, "files", "f")).subarray(0, 5).toString(), "ENC1\n");
});

test("requests cannot serve unannounced or stale cached data", async t => {
  const b = await observed(t);
  await b.peerPart(part(0));
  assert.ok(b.store.hasIndex('f'));
  b.peerSend(request("before", [0]));
  const early = await b.outgoing(m => m.id === "before");
  assert.equal(early.some(m => m.kind === "file-part"), false);
  b.send(meta); b.send(part(1)); b.send(part(2));
  await b.barrier();
  assert.ok(b.store.has("f"));
  unlinkSync(join(b.store.dir, "f"));
  b.peerSend(request("after", [0, 1, 2]));
  const late = await b.outgoing(m => m.id === "after");
  assert.equal(late.some(m => m.kind === "file-part"), false);
});

test("missing and wrong keys do not expose or overwrite encrypted parts", t => {
  const dir = sandbox(t);
  writeFileSync(join(dir, "enc-salt"), Buffer.alloc(16, 7));
  const store = storeAt(dir, "correct");
  const buf = Buffer.from(bytes[0]);
  const h = hash(buf);
  assert.ok(store.savePart("f", 0, buf, h));
  const path = join(store.dir, "f.part-0");
  const raw = readFileSync(path);
  for (const pass of ["wrong", ""]) {
    const other = storeAt(dir, pass);
    assert.equal(other.readPart("f", 0, h), null);
    assert.equal(other.savePart("f", 0, buf, h), false);
    assert.deepEqual(readFileSync(path), raw);
    assert.deepEqual(readFileSync(join(store.blobDir, h)), raw);
  }
  assert.deepEqual(store.readPart("f", 0, h), buf);
});

test("two live nodes recover after restart without a request proxy", async t => {
  const dir = sandbox(t);
  const first = await run(t, dir, "source");
  first.send(meta);
  for (const idx of [1, 2, 0]) first.send(part(idx));
  await first.barrier();
  assert.ok(first.store.has("f"));
  first.close();
  const port = await probeFreePort(nextPort);
  nextPort = port + 1;
  const receiver = await run(t, sandbox(t), "sink", [{ id: "source", host, port }]);
  const source = await run(t, dir, "source", [receiver.self], port);
  const h = hash(bytes[0]);
  assert.ok(receiver.store.savePart("f", 0, Buffer.from(bytes[0]), h));
  receiver.store.saveIndex("f", { chunks: 3, received: [{ idx: 0, hash: h }] });
  writeFileSync(join(receiver.store.dir, "f.part-0"), "bad");
  // A fresh announcement after reconnect triggers the receiver's own pull.
  await source.until(m => m.type === "online" && m.total === 2);
  source.send(meta);
  const events = await receiver.until(m => m.type === "file");
  assert.equal(events.some(m => m.type === "file_error"), false);
  const saved = receiver.store.read("f");
  assert.equal(saved.buffer.toString(), bytes.join(""));
  assert.deepEqual(saved.meta.partSizes, [1, 5, 2]);
  assert.equal(saved.meta.name, meta.name);
  assert.equal(saved.meta.nick, meta.srcNick);
  assert.equal(receiver.store.hasIndex("f"), false);
});

test("duplicate meta invalidates a previously cached part and preserves the first name", async t => {
  const b = await observed(t);
  b.send(meta); b.send(part(0));
  await b.barrier();
  b.peerSend(request("active", [0, 0, 99]));
  const before = await b.outgoing(m => m.id === "active");
  assert.deepEqual(before.filter(m => m.kind === "file-part").map(m => m.payload), [part(0).payload]);
  writeFileSync(join(b.store.dir, "f.part-0"), "bad");
  b.send({ ...meta, id: "repeat", name: "different" });
  await b.barrier();
  b.peerSend(request("stale", [0]));
  const after = await b.outgoing(m => m.id === "stale");
  assert.equal(after.some(m => m.kind === "file-part"), false);
  b.send(part(1)); b.send(part(2));
  await b.barrier();
  assert.equal(b.store.has("f"), false);
  b.send(part(0));
  await b.barrier();
  assert.equal(b.store.readMeta("f").name, meta.name);
});

test("a detached valid view repairs an independently damaged blob", async t => {
  const b = await observed(t);
  const h = hash(bytes[0]);
  const buf = Buffer.from(bytes[0]);
  assert.ok(b.store.savePart("f", 0, buf, h));
  b.store.saveIndex("f", { chunks: 3, received: [{ idx: 0, hash: h }] });
  const blob = join(b.store.blobDir, h);
  unlinkSync(blob);
  writeFileSync(blob, "bad");
  b.send(meta);
  await b.barrier();
  assert.notEqual(readFileSync(blob).toString(), "bad");
  assert.ok(b.store.savePart("other", 0, buf, h));
  assert.deepEqual(b.store.readPart("other", 0, h), buf);
});

test("authentication failure preserves the exact index, blob and view even after another part arrives", async t => {
  const dir = sandbox(t);
  writeFileSync(join(dir, "enc-salt"), Buffer.alloc(16, 5));
  const original = storeAt(dir, "other-key");
  const h = hash(bytes[0]);
  assert.ok(original.savePart("f", 0, Buffer.from(bytes[0]), h));
  original.saveIndex("f", { received: [{ idx: 0, hash: h }], chunks: 3 });
  const snapshot = () => ["f.parts.json", "f.part-0", "blobs/" + h].map(p => readFileSync(join(original.dir, p)).toString("base64"));
  const before = snapshot();
  const b = await observed(t, dir);
  b.send(meta);
  await b.outgoing(m => m.id === meta.id);
  await b.peerPart(part(0));
  await b.peerPart(part(1));
  const events = await b.barrier();
  assert.ok(events.some(m => m.type === "file_error"));
  assert.equal(events.some(m => m.type === "file"), false);
  assert.deepEqual(snapshot(), before);
});

test("conflicting chunk count cannot trim a persisted index", async t => {
  const b = await observed(t);
  const h = hash(bytes[2]);
  const index = { chunks: 3, received: [{ idx: 2, hash: h }] };
  assert.ok(b.store.savePart("f", 2, Buffer.from(bytes[2]), h));
  b.store.saveIndex("f", index);
  b.send({ ...meta, id: "wrong-count", chunks: 1 });
  await b.barrier();
  assert.deepEqual(b.store.readIndex("f"), index);
  b.send(meta); b.send(part(0)); b.send(part(1));
  await b.barrier();
  assert.equal(b.store.read("f").buffer.toString(), bytes.join(""));
});

test("restart during repair keeps the expected hash and rejects a self-consistent wrong reply", async t => {
  const dir = sandbox(t);
  const first = await run(t, dir, "local");
  first.send(meta); first.send(part(0)); first.send(part(1));
  await first.barrier();
  writeFileSync(join(first.store.dir, "f.part-0"), "X");
  first.send({ ...meta, id: "again" });
  await first.barrier();
  first.close();
  const b = await observed(t, dir);
  b.send(meta); b.send(part(0, "Z")); b.send(part(2));
  await b.barrier();
  assert.equal(b.store.has("f"), false);
  assert.deepEqual(b.store.readIndex("f").received.map(e => e.idx), [1, 2]);
  b.send(part(0));
  await b.barrier();
  assert.equal(b.store.read("f").buffer.toString(), bytes.join(""));
});

test("early high part survives smaller meta when chunks is null", async t => {
  const b = await observed(t);
  await b.peerPart(part(2));
  const indexPath = join(b.store.dir, "f.parts.json");
  const original = readFileSync(indexPath, "utf8");
  assert.deepEqual(JSON.parse(original), { chunks: null, received: [{ idx: 2, hash: hash(bytes[2]) }] });
  b.send({ ...meta, id: "short", chunks: 1, size: 1 });
  await b.outgoing(m => m.id === 'short');
  await b.peerPart(part(0));
  assert.equal(readFileSync(indexPath, "utf8"), original);
  assert.equal(b.store.has("f"), false);
  assert.equal(b.store.readPart("f", 2, hash(bytes[2])).toString(), bytes[2]);
  b.send(meta); b.send(part(2, "ZZ")); b.send(part(0)); b.send(part(1));
  await b.barrier();
  assert.equal(b.store.read("f").buffer.toString(), bytes.join(""));
});

test("early missing hash also blocks a smaller meta", async t => {
  const b = await observed(t);
  const index = { chunks: null, received: [], missingHashes: { 2: hash(bytes[2]) } };
  b.store.saveIndex("f", index);
  b.send({ ...meta, id: "short", chunks: 1, size: 1 });
  await b.outgoing(m => m.id === 'short');
  await b.peerPart(part(0));
  assert.deepEqual(b.store.readIndex("f"), index);
  assert.equal(b.store.has("f"), false);
});

const prefix = "ENC1\nAAAAAAAAAAAAAAAA\nAAAAAAAAAAAAAAAAAAAAAA==\nplain";

test("ENC1 prefix is downloadable and resent byte-for-byte after restart", async t => {
  const dir = sandbox(t);
  const first = await run(t, dir, "local");
  first.send({ ...meta, chunks: 2, size: prefix.length + 1 });
  first.send(part(0, prefix)); first.send(part(1, "!"));
  await first.barrier();
  first.close();
  const b = await observed(t, dir);
  const download = await fetch(`http://${host}:${b.self.port}/file/f`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), prefix + "!");
  b.peerSend(request("retry", [0, 1]));
  const frames = await b.outgoing(m => m.id === "retry");
  assert.deepEqual(frames.filter(m => m.kind === "file-part").map(m => Buffer.from(m.payload, "base64").toString()), [prefix, "!"]);
});

test("ENC1 prefix parts can be restored and reused via the blob", async t => {
  const b = await observed(t);
  const h = hash(prefix);
  await b.peerPart(part(0, prefix));
  assert.ok(b.store.savePart("another", 0, Buffer.from(prefix), h));
  b.send({ ...meta, chunks: 2, size: prefix.length + 1 }); b.send(part(1, "!"));
  await b.barrier();
  assert.equal(b.store.read("f").buffer.toString(), prefix + "!");
});

test("ENC1 plaintext store round trip and no unauthenticated fallback for encrypted or ambiguous legacy data", t => {
  const dir = sandbox(t);
  writeFileSync(join(dir, "enc-salt"), Buffer.alloc(16, 9));
  const plain = storeAt(dir, "");
  const locked = storeAt(dir, "secret");
  const wrong = storeAt(dir, "wrong");
  const data = Buffer.from(prefix);
  assert.ok(locked.save("locked", data, { hash: hash(data) }));
  const raw = readFileSync(join(locked.dir, "locked"));
  writeFileSync(join(locked.dir, "legacy"), raw);
  writeFileSync(join(locked.dir, "legacy.meta.json"), "{}");
  for (const store of [plain, wrong]) {
    assert.equal(store.read("locked"), null);
    assert.equal(store.read("legacy"), null);
  }
  assert.deepEqual(locked.read("locked").buffer, data);
  assert.ok(plain.save("plain", data, {}));
  assert.deepEqual(plain.read("plain")?.buffer, data);
  assert.deepEqual(locked.read("plain")?.buffer, data);
});

test("first part cannot overwrite a completed f.parts.json download", async t => {
  const b = await run(t, sandbox(t), "local");
  const body = Buffer.from('{"received":[]}');
  assert.ok(b.store.save("f.parts.json", body, {}));
  b.send(meta);
  b.send(part(0));
  const events = await b.barrier();
  const response = await fetch(`http://${host}:${b.self.port}/file/f.parts.json`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body.toString());
  assert.ok(events.some(m => m.type === "file_error" && m.fileId === "f"));
});

test("GC runs on restart without waiting a week and preserves a fresh transfer", async t => {
  const dir = sandbox(t);
  const first = await run(t, dir, "local");
  const s = first.store;
  assert.ok(s.savePart("live", 0, Buffer.from(bytes[0]), hash(bytes[0])));
  assert.ok(s.saveIndex("live", { received: [{ idx: 0, hash: hash(bytes[0]) }] }));
  const orphan = s.getOrPutBlock(hash(bytes[1]), Buffer.from(bytes[1]));
  utimesSync(orphan, 1, 1);
  utimesSync(join(s.blobDir, hash(bytes[0])), 1, 1);
  first.close();
  const b = await run(t, dir, "local");
  assert.equal(existsSync(orphan), false);
  assert.equal(b.store.readPart("live", 0, hash(bytes[0])).toString(), bytes[0]);
});

for (const fault of ['finishHistory', 'append']) test(`channel deletion invalidates old ${fault} markers but allows new uploads after recreation`, async t => {
  const dir = sandbox(t);
  const b = await run(t, dir, 'pub', [], undefined, true);
  const room = { ...meta, channel: 'room' };
  b.send({ type: 'new_channel', channel: 'room' });
  b.send({ type: 'switch_channel', channel: 'room' });
  await b.until(m => m.type === 'history' && m.channel === 'room');
  const path = join(b.store.dir, 'f.meta.json');
  const rename = fs.renameSync;
  const failure = fault === 'append' ? t.mock.method(b.history, 'append', () => { throw Error('disk'); }) :
    t.mock.method(fs, 'renameSync', (src, dest) => {
      if (dest === path) throw Error('marker write');
      return rename(src, dest);
    });
  syncBuiltinESMExports();
  try {
    b.send(room);
    bytes.forEach((_, i) => b.send(part(i)));
    const events = await b.barrier();
    assert.ok(events.some(e => e.type === (fault === 'append' ? 'file_error' : 'file')));
    assert.equal(b.store.readMeta('f').pendingHistory, 'pub');
    const evs = await deleteRoom(b);
    assert.ok(evs.some(e => e.type === 'channel-deleted'), "admin delete should complete");
    assert.deepEqual(b.history.list('room'), []);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }
  b.close();
  const next = await run(t, dir, 'pub');
  assert.deepEqual(next.history.list('room'), []);
  assert.equal(next.store.read('f').buffer.toString(), bytes.join(''));
  next.send({ type: 'new_channel', channel: 'room' });
  next.send({ type: 'switch_channel', channel: 'room' });
  await next.until(m => m.type === 'history' && m.channel === 'room');
  next.send({ ...room, id: 'replay' });
  assert.ok(!(await next.barrier()).some(e => e.type === 'file'));
  const fail = t.mock.method(next.history, 'append', () => { throw Error('disk'); });
  next.send({ type: 'switch_channel', channel: 'room' });
  await next.until(m => m.type === 'history' && m.channel === 'room');
  next.send({ ...room, id: 'new', fileId: 'new' });
  bytes.forEach((_, i) => next.send({ ...part(i), fileId: 'new' }));
  assert.ok((await next.barrier()).some(e => e.type === 'file_error'));
  fail.mock.restore();
  next.close();
  const again = await run(t, dir, 'pub');
  assert.deepEqual(again.history.list('room').map(r => r.fileId), ['new']);
});

test('channel deletion failure cancels locally, preserves original data and emits no completion', async t => {
  const dir = sandbox(t);
  const node = await observed(t, dir, true);
  const {send, until, store, barrier} = node;
  send({ type: 'new_channel', channel: 'room' });
  send({ type: 'switch_channel', channel: 'room' });
  await until(m => m.type === 'history' && m.channel === 'room');
  node.history.append({ id: 'keep', channel: 'room', text: 'keep' });
  const path = join(dir, 'history-local.json');
  const original = readFileSync(path);
  writeFileSync(path, 'external snapshot');
  const room = { ...meta, channel: 'room' };
  send(room);
  bytes.forEach((_, i) => send(part(i)));
  assert.ok((await barrier()).some(e => e.type === 'file_error'));
  const marker = readFileSync(join(store.dir, 'f.meta.json'));
  send({ type: 'channel-delete-propose', channel: 'room' });
  const invite = (await until(m => m.type === 'channel-delete-invite')).at(-1);
  send({ type: 'channel-delete-agree', channel: 'room', reqId: invite.reqId });
  const events = await until(m => m.type === 'channel-delete-cancelled' || m.type === 'channel-deleted');
  assert.ok(events.some(e => e.type === 'channel-delete-cancelled'));
  assert.ok(!events.some(e => e.type === 'channel-deleted'));
  assert.equal(readFileSync(path, 'utf8'), 'external snapshot');
  assert.deepEqual(readFileSync(join(store.dir, 'f.meta.json')), marker);
  assert.equal(node.history.list('room')[0].text, 'keep');
  send({type:'switch_channel', channel:'room'});
  assert.ok((await until(m => m.type === 'channels')).at(-1).list.includes('room'));
  send({...base, kind:'count',src:'local',count:1,id:'after-cancel',path:['browser']});
  const outgoing = await node.outgoing(m => m.id === 'after-cancel');
  assert.ok(outgoing.some(m => m.kind === 'channel-delete-propose' && m.id === invite.reqId));
  assert.ok(!outgoing.some(m => m.kind === 'channel-delete-done'));
  writeFileSync(path, original);
  send({ ...room, id: 'retry' });
  const retryEv = await barrier();
  assert.ok(retryEv.some(e => e.type === 'file'));
  assert.deepEqual(node.history.list('room').map(m => m.id), ['keep', 'file:meta']);
  send({ type: 'channel-delete-propose', channel: 'room' });
  const invite2 = (await until(m => m.type === 'channel-delete-invite' && m.reqId !== invite.reqId)).at(-1);
  send({ type: 'channel-delete-agree', channel: 'room', reqId: invite2.reqId });
  assert.ok((await until(m => m.type === 'channel-deleted')).some(e => e.channel === 'room'));
});

test('file publication recovers a failed history write once on restart using original metadata', async t => {
  const dir = sandbox(t);
  const b = await run(t, dir, 'pub');
  const path = join(dir, 'history-pub.json');
  writeFileSync(path, 'external change');
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  const events = await b.barrier();
  assert.ok(events.some(e => e.type === 'file_error'));
  assert.ok(!events.some(e => e.type === 'file'));
  assert.ok(b.store.has('f'));
  assert.deepEqual(b.history.list(), []);
  unlinkSync(path);
  b.send({type:'switch_channel', channel:'other'});
  await b.until(m => m.type === 'history' && m.channel === 'other');
  b.send({ ...meta, id: 'foreign', channel: 'other', name: 'substitute' });
  assert.ok(!(await b.barrier()).some(e => e.type === 'file'));
  assert.deepEqual(b.history.list(), []);
  b.close();
  const restarted = await run(t, dir, 'pub');
  const rows = restarted.history.list();
  assert.deepEqual(rows.map(r => [r.id, r.fileId, r.channel, r.name]), [['file:meta', 'f', 'general', meta.name]]);
  restarted.history.recall(rows[0].id, 'general');
  restarted.close();
  const again = await run(t, dir, 'pub');
  again.send({ ...meta, id: 'again' });
  again.send({type:'switch_channel', channel:'other'});
  assert.ok(!(await again.until(m => m.type === 'history' && m.channel === 'other')).some(e => e.type === 'file'));
  again.send({ ...meta, id: 'other', channel: 'other' });
  assert.ok(!(await again.barrier()).some(e => e.type === 'file'));
  assert.deepEqual(again.history.list().map(r => [r.id, r.recalled]), [['file:meta', true]]);
});

test('file publication clears an interrupted marker without replaying recalled history', async t => {
  const dir = sandbox(t);
  const b = await run(t, dir, 'pub');
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  await b.until(m => m.type === 'file');
  b.history.recall('file:meta', 'general');
  const saved = b.store.readMeta('f');
  b.close();
  writeFileSync(join(b.store.dir, 'f.meta.json'), JSON.stringify({ ...saved, pendingHistory: 'pub' }));
  const next = await run(t, dir, 'pub');
  assert.equal(next.store.readMeta('f').pendingHistory, undefined);
  next.send(meta);
  assert.ok(!(await next.barrier()).some(e => e.type === 'file' || e.type === 'file_error'));
  assert.deepEqual(next.history.list().map(m => m.recalled), [true]);
});

test('file publication retries a matching announcement without adopting its new id', async t => {
  const b = await run(t, sandbox(t), 'pub');
  const fault = t.mock.method(b.history, 'append', () => { throw Error('disk'); });
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  assert.ok((await b.barrier()).some(e => e.type === 'file_error'));
  fault.mock.restore();
  b.send({ ...meta, id: 'retry' });
  b.send({ ...meta, id: 'retry2' });
  assert.equal((await b.barrier()).filter(e => e.type === 'file').length, 1);
  assert.deepEqual(b.history.list().map(r => r.id), ['file:meta']);
});

test('file publication never acknowledges a recall tombstone or an occupied history id', async t => {
  const b = await run(t, sandbox(t), 'pub');
  b.history.recall('file:meta', 'general');
  b.history.append({ id: 'file:occupied', channel: 'general', text: 'keep' });
  for (const id of ['meta', 'occupied']) {
    b.send({ ...meta, id, fileId: id });
    bytes.forEach((_, i) => b.send({ ...part(i), fileId: id }));
    const events = await b.barrier();
    assert.ok(!events.some(e => e.type === 'file'));
    assert.ok(events.some(e => e.type === 'file_error'));
  }
  assert.ok(b.history.list().every(r => !r.fileId));
});

test('invalid base64 cannot create progress in the persisted index', async t => {
  const b = await run(t, sandbox(t), 'invalid');
  b.send(meta);
  b.send({ ...part(0), payload: 'Q!Q==' });
  await b.barrier();
  assert.equal(b.store.hasIndex('f'), false);
});

test('slow progress keeps node pulls alive beyond six sweeps', async t => {
  const timers = captureIntervals(t);
  const b = await observed(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  b.send({ ...meta, size: 8, chunks: 8 });
  const pulls = frames => frames.filter(m => m.kind === 'file-request' && m.src === 'local');
  assert.equal(pulls(await b.outgoing(m => m.id === meta.id)).length, 1);
  for (let i = 0; i < 7; i++) {
    b.send(part(i, 'a'));
    await b.barrier();
    now += 2000;
    timers.get(2000)();
    assert.equal((await b.barrier()).some(m => m.type === 'file_error'), false, `sweep ${i + 1}`);
  }
  b.peerSend(request('moving', [99]));
  assert.equal(pulls(await b.outgoing(m => m.id === 'moving')).length, 0);
  now += 2000;
  timers.get(2000)();
  b.peerSend(request('stalled', [99]));
  assert.deepEqual(pulls(await b.outgoing(m => m.id === 'stalled')).map(m => m.missing), [[7]]);
  b.send(part(7, 'a'));
  assert.ok((await b.barrier()).some(m => m.type === 'file'));
});

function captureIntervals(t) {
  const timers = new Map();
  const original = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (fn, ms, ...args) => {
    timers.set(ms, fn);
    return original(fn, ms, ...args);
  });
  return timers;
}

test('GC retries history after restart and preserves unrelated records and orphan metadata', async t => {
  const timers = captureIntervals(t);
  const dir = sandbox(t);
  const b = await run(t, dir, 'gc');
  b.send(meta);
  bytes.forEach((_, i) => b.send(part(i)));
  await b.until(m => m.type === 'file');
  b.history.append({ id: 'keep', text: 'other', channel: 'general' });
  b.history.append({ id: 'other-generation', fileId: 'f', channel: 'general' });
  b.history.append({ id: 'other-file', fileId: 'other', channel: 'general' });
  assert.ok(b.store.save('other', Buffer.from('other'), {}));
  unlinkSync(join(b.store.dir, 'other'));
  utimesSync(join(b.store.dir, 'other.meta.json'), 1, 1);
  utimesSync(join(b.store.dir, 'f'), 1, 1);
  const fault = t.mock.method(b.history, 'removeByFileIds', () => { throw Error('injected'); });
  timers.get(7 * 86400000)();
  assert.equal(fault.mock.callCount(), 1);
  assert.equal(b.store.has('f'), false);
  b.close();
  const restarted = await run(t, dir, 'gc');
  assert.deepEqual(restarted.history.list().map(r => r.id), ['keep', 'other-generation', 'other-file']);
  assert.equal(restarted.store.readMeta('f'), null);
  restarted.close();
  const again = await run(t, dir, 'gc');
  assert.deepEqual(again.history.list().map(r => r.id), ['keep', 'other-generation', 'other-file']);
});

test("GC timer tolerates a history persistence failure", async t => {
  const timers = captureIntervals(t);
  const b = await run(t, sandbox(t), "local");
  assert.ok(b.store.save("old", Buffer.from("old"), {}));
  utimesSync(join(b.store.dir, "old"), 1, 1);
  const fail = t.mock.method(b.history, "removeByFileIds", () => { throw new Error("injected"); });
  const warn = t.mock.method(console, "warn", () => {});
  timers.get(7 * 86400000)();
  assert.equal(fail.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 1);
});

test("GC timer skips a resumed transfer until cancellation", async t => {
  const timers = captureIntervals(t);
  const b = await observed(t);
  await b.peerPart(part(0));
  utimesSync(join(b.store.dir, "f.parts.json"), 1, 1);
  utimesSync(join(b.store.dir, "f.part-0"), 1, 1);
  b.send(meta);
  await b.barrier();
  const sweep = timers.get(7 * 86400000);
  sweep();
  assert.ok(b.store.hasIndex("f"));
  assert.equal(b.store.readPart("f", 0, hash(bytes[0])).toString(), bytes[0]);
  b.send({ ...base, kind: "file-cancel", id: "stop" });
  await b.barrier();
  sweep();
  assert.equal(b.store.hasIndex("f"), false);
  assert.equal(existsSync(join(b.store.blobDir, hash(bytes[0]))), false);
});

test("GC does not start pull caches for a rejected transfer", async t => {
  const b = await observed(t);
  for (let i = 0; i <= 32; i++) b.send({ ...meta, id: `m${i}`, fileId: `f${i}` });
  const frames = await b.outgoing(m => m.id === "m32");
  const pulls = frames.filter(m => m.kind === "file-request");
  assert.ok(pulls.some(m => m.fileId === "f31"));
  assert.equal(pulls.some(m => m.fileId === "f32"), false);
});

test("GC releases a frozen transfer only after its conflicting index expires", async t => {
  const timers = captureIntervals(t);
  const b = await observed(t);
  assert.ok(b.store.saveIndex("f", { chunks: 2, received: [] }));
  b.send(meta);
  await b.barrier();
  const sweep = timers.get(7 * 86400000);
  sweep();
  await b.peerPart(part(0));
  assert.deepEqual(b.store.readIndex("f").received, []);
  utimesSync(join(b.store.dir, "f.parts.json"), 1, 1);
  sweep();
  assert.equal(b.store.hasIndex("f"), false);
  await b.peerPart({...part(0), id:'after-gc'});
  assert.deepEqual(b.store.readIndex("f")?.received, [{ idx: 0, hash: hash(bytes[0]) }]);
});

test("GC releasing a cancelled transfer keeps the disk index bounds for late parts", async t => {
  const b = await observed(t);
  b.send(meta);
  b.send(part(0));
  b.send({ ...base, kind: "file-cancel", id: "stop" });
  await b.barrier();
  const before = b.store.readIndex("f");
  assert.equal(before.chunks, 3);
  await b.peerPart(part(3, 'late'));
  assert.deepEqual(b.store.readIndex("f"), before);
  assert.equal(b.store.readPart("f", 3, hash("late")), null);
});

for (const end of ["cancel", "retry exhaustion"]) {
  test(`GC drops pending pulls on ${end}`, async t => {
    const timers = captureIntervals(t);
    const b = await observed(t);
    b.send(meta);
    await b.outgoing(m => m.id === meta.id);
    if (end === "cancel") {
      b.send({ ...base, kind: "file-cancel", id: "stop" });
      await b.barrier();
    } else {
      for (let i = 0; i < 4; i++) timers.get(2000)();
      const events = await b.barrier();
      assert.ok(events.some(m => m.type === "file_error"));
    }
    const later = Date.now() + 3000;
    const clock = t.mock.method(Date, "now", () => later);
    timers.get(2000)();
    clock.mock.restore();
    b.peerSend(request("barrier", [0]));
    const frames = await b.outgoing(m => m.id === "barrier");
    assert.deepEqual(frames.filter(m => m.kind === "file-request" && m.src === "local" && m.missing.length === 3 && m.ts === later), []);
  });
}

for (const fault of ['finishHistory', 'append']) test(`channel deletion after restoring ${fault} writes still invalidates old markers across restart`, async t => {
  const dir = sandbox(t);
  const b = await run(t, dir, 'pub', [], undefined, true);
  const room = { ...meta, channel: 'room' };
  b.send({ type: 'new_channel', channel: 'room' });
  b.send({ type: 'switch_channel', channel: 'room' });
  await b.until(m => m.type === 'history' && m.channel === 'room');
  const path = join(b.store.dir, 'f.meta.json');
  const rename = fs.renameSync;
  const failure = fault === 'append' ? t.mock.method(b.history, 'append', () => { throw Error('disk'); }) :
    t.mock.method(fs, 'renameSync', (src, dest) => {
      if (dest === path) throw Error('marker write');
      return rename(src, dest);
    });
  syncBuiltinESMExports();
  try {
    b.send(room);
    bytes.forEach((_, i) => b.send(part(i)));
    const events = await b.barrier();
    assert.ok(events.some(e => e.type === (fault === 'append' ? 'file_error' : 'file')));
    assert.equal(b.store.readMeta('f').pendingHistory, 'pub');
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok((await deleteRoom(b)).some(e => e.type === 'channel-deleted'));
  assert.deepEqual(b.history.list('room'), []);
  b.close();
  const next = await run(t, dir, 'pub');
  assert.deepEqual(next.history.list('room'), []);
  assert.equal(next.store.read('f').buffer.toString(), bytes.join(''));
  next.send({ type: 'new_channel', channel: 'room' });
  next.send({ type: 'switch_channel', channel: 'room' });
  await next.until(m => m.type === 'history' && m.channel === 'room');
  next.send({ ...room, id: 'replay' });
  assert.ok(!(await next.barrier()).some(e => e.type === 'file'));
  const fail = t.mock.method(next.history, 'append', () => { throw Error('disk'); });
  next.send({ type: 'switch_channel', channel: 'room' });
  await next.until(m => m.type === 'history' && m.channel === 'room');
  next.send({ ...room, id: 'new', fileId: 'new' });
  bytes.forEach((_, i) => next.send({ ...part(i), fileId: 'new' }));
  assert.ok((await next.barrier()).some(e => e.type === 'file_error'));
  fail.mock.restore();
  next.close();
  const again = await run(t, dir, 'pub');
  assert.deepEqual(again.history.list('room').map(r => r.fileId), ['new']);
});
