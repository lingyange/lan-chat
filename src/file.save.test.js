import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createFileStore } from "./file.store.js";
import { createIdentity } from "./identity.js";
import { createHash } from "node:crypto";
import { deriveKey, deriveChannelKey, decryptBuffer } from "./crypto.js";
import { startNode, probeFreePort } from "./node.js";

function sandbox(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "file-save-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

test("store reports writes and preserves existing data on failure", t => {
  const store = createFileStore({ dataDir: sandbox(t) });
  const buf = Buffer.from("old");
  assert.equal(store.save("f", buf, { name: "old" }), true);
  const circular = {};
  circular.self = circular;
  assert.equal(store.save("f", Buffer.from("new"), circular), false);
  assert.deepEqual(store.read("f").buffer, buf);
  assert.equal(store.saveIndex("i", { received: [0] }), true);
  assert.equal(store.saveIndex("i", circular), false);
  assert.deepEqual(store.readIndex("i"), { received: [0] });
  assert.equal(store.savePart("i", 0, buf), true);
  assert.equal(store.savePart("i", 0, Buffer.from("new"), "other"), false);
  assert.deepEqual(store.readPart("i", 0), buf);
  mkdirSync(join(store.blobDir, "blocked"));
  assert.equal(store.getOrPutBlock("blocked", buf), null);
  assert.equal(store.savePart("i", 1, buf, "blocked"), false);
});

test("encryption failure rolls back only the new metadata", t => {
  const enc = { encryptBuffer() { throw new Error("injected"); } };
  const store = createFileStore({ dataDir: sandbox(t), enc });
  assert.equal(store.save("f", Buffer.from("ab"), { name: "file" }), false);
  assert.equal(store.readMeta("f"), null);
  assert.equal(store.read("f"), null);
  assert.equal(store.savePart("f", 0, Buffer.from("a"), "h"), false);
  assert.equal(store.readPart("f", 0, "h"), null);
});

test("legacy metadata can omit fileId but a truncated body is not downloadable", t => {
  const store = createFileStore({ dataDir: sandbox(t) });
  writeFileSync(join(store.dir, "old"), "a");
  assert.equal(store.read("old"), null);
  writeFileSync(join(store.dir, "old.meta.json"), JSON.stringify({ name: "old", size: 2 }));
  assert.equal(store.read("old"), null);
  assert.equal(store.has("old"), false);
  writeFileSync(join(store.dir, "old"), "ab");
  assert.equal(store.has("old"), true);
  assert.equal(store.read("old").buffer.toString(), "ab");
});

let nextPort = 43680;
async function browser(t) {
  const dataDir = sandbox(t);
  const port = await probeFreePort(nextPort);
  nextPort = port + 1;
  const host = "127.0.0.1";
  const node = await startNode({ cfg: { self: { id: "test", host, port }, peers: [] },
    dataDir, publicDir: dataDir, shareDir: join(dataDir, "share"), listenHost: host, discoveryEnabled: false });
  const ws = new WebSocket(`ws://${host}:${port}`);
  t.after(() => { ws.close(); node.close(); });
  const ident = createIdentity({ dataDir: join(dataDir, "browser"), nodeId: "browser" });
  const send = m => ws.send(JSON.stringify(m));
  const events = [];
  ws.onmessage = e => events.push(JSON.parse(e.data));
  const challengeP = new Promise(resolve => {
    const h = e => { const m = JSON.parse(e.data); if (m.type === "challenge") { ws.removeEventListener("message", h); resolve(m.challenge); } };
    ws.addEventListener("message", h);
  });
  await once(ws, "open", { signal: AbortSignal.timeout(3000) });
  async function historyAfter(frame) {
    const result = new Promise(resolve => {
      ws.addEventListener("message", function receive(e) {
        const msg = JSON.parse(e.data);
        if (msg.type !== "history") return;
        ws.removeEventListener("message", receive);
        resolve(msg.messages);
      });
    });
    send(frame);
    return result;
  }
  const challenge = await challengeP;
  await historyAfter({ type: "hello", clientId: "cl", nick: "alice", pub: ident.pubB64, challenge,
    sig: ident.sign(`hello|cl|alice|${ident.pubB64}|${challenge}`) });
  const base = { type: "broadcast", clientId: "cl", srcNick: "alice", ts: Date.now(), ttl: 6, path: [], channel: "general" };
  let seq = 0;
  const pass = process.env.STORAGE_PASSPHRASE;
  const key = pass && deriveChannelKey(deriveKey(pass, readFileSync(join(dataDir, "enc-salt"))), "__files__");
  const enc = key && { decryptBuffer: (packet, aad) => decryptBuffer(packet, key, aad) };
  return { events, store: createFileStore({ dataDir, enc }),
    meta: fileId => send({ ...base, kind: "file-meta", id: `m${++seq}`, fileId, name: "original.txt", mime: "text/plain", size: 2, chunks: 2 }),
    part: (fileId, idx) => send({ ...base, kind: "file-part", id: `p${++seq}`, fileId, idx, payload: idx ? "Yg==" : "YQ==" }),
    history: () => historyAfter({ type: "switch_channel", channel: "general" }),
    download: id => fetch(`http://${host}:${port}/file/${id}`) };
}

test('same-length corruption is rejected by HTTP, read and has without rewriting data', async t => {
  const b = await browser(t);
  const plain = createFileStore({ dataDir: join(b.store.dir, '..') });
  assert.ok(plain.save('bad', Buffer.from('ab'), { name: 'original' }));
  const path = join(plain.dir, 'bad');
  const meta = readFileSync(path + '.meta.json');
  assert.equal(await (await b.download('bad')).text(), 'ab');
  writeFileSync(path, 'cd');
  assert.equal((await b.download('bad')).status, 404);
  assert.equal(b.store.read('bad'), null);
  assert.equal(b.store.has('bad'), false);
  assert.equal(plain.save('bad', Buffer.from('ab'), {}), false);
  assert.deepEqual(readFileSync(path), Buffer.from('cd'));
  assert.deepEqual(readFileSync(path + '.meta.json'), meta);
});

test('same-length digest mismatch on a completed upload cannot be downloaded', async t => {
  const b = await browser(t);
  b.meta('x'); b.part('x', 0); b.part('x', 1);
  await b.history();
  const path = join(b.store.dir, 'x.meta.json');
  const meta = b.store.readMeta('x');
  writeFileSync(path, JSON.stringify({ ...meta, hash: '0'.repeat(64) }));
  assert.equal(b.store.has('x'), false);
  assert.equal((await b.download('x')).status, 404);
  writeFileSync(path, JSON.stringify(meta));
  assert.equal(await (await b.download('x')).text(), 'ab');
});

for (const obstacle of [".part-1", ".parts.json", ".meta.json", ""]) {
  test(`failed ${obstacle || "data"} write never publishes success`, { timeout: 5000 }, async t => {
    const b = await browser(t);
    const path = join(b.store.dir, "f" + obstacle);
    mkdirSync(path);
    b.meta("f"); b.part("f", 0); b.part("f", 1);
    const history = await b.history();
    assert.equal(b.events.some(e => e.type === "file"), false);
    assert.ok(b.events.some(e => e.type === "file_error"));
    assert.equal(history.some(e => e.fileId === "f"), false);
    assert.equal((await b.download("f")).status, 404);
    assert.deepEqual(b.store.readPart("f", 0, createHash("sha256").update("a").digest("hex")), Buffer.from("a"));
    if (obstacle !== ".parts.json") {
      assert.deepEqual(b.store.readIndex("f").received.map(e => e.idx), obstacle === ".part-1" ? [0] : [0, 1]);
    }
    rmSync(path, { recursive: true });
    b.meta("f"); b.part("f", 0); b.part("f", 1);
    await b.history();
    assert.equal(await (await b.download("f")).text(), "ab");
  });
}

test("index unlink failure preserves parts and the completed download", { timeout: 5000 }, async t => {
  const b = await browser(t);
  const indexPath = join(b.store.dir, "f.parts.json");
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, "unlinkSync", path => {
    if (path === indexPath) throw Object.assign(new Error("injected"), { code: "EACCES" });
    return unlink(path);
  });
  syncBuiltinESMExports();
  try {
    b.meta("f"); b.part("f", 0); b.part("f", 1);
    const history = await b.history();
    assert.equal(history.filter(e => e.fileId === "f").length, 1);
    assert.equal(b.events.filter(e => e.type === "file").length, 1);
    assert.equal(b.events.some(e => e.type === "file_error"), false);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(fault.mock.calls.some(c => c.arguments[0] === indexPath));
  assert.equal(await (await b.download("f")).text(), "ab");
  const { received } = b.store.readIndex("f");
  assert.deepEqual(received.map(e => e.idx), [0, 1]);
  for (const { idx, hash } of received) {
    assert.deepEqual(b.store.readPart("f", idx, hash), Buffer.from("ab"[idx]));
  }
  b.store.removeIndex("f");
  assert.equal(b.store.hasIndex("f"), false);
  assert.equal(await (await b.download("f")).text(), "ab");
});

test("repeated meta restores a late legacy part while the transfer is active", { timeout: 5000 }, async t => {
  const b = await browser(t);
  b.meta("late"); b.part("late", 0);
  await b.history();
  const index = b.store.readIndex("late");
  writeFileSync(join(b.store.dir, "late.part-1"), "b");
  index.received.push(1);
  b.store.saveIndex("late", index);
  b.meta("late");
  await b.history();
  assert.equal(await (await b.download("late")).text(), "ab");
});

test("legacy index and duplicate frames keep original metadata without recreating an index", { timeout: 5000 }, async t => {
  const b = await browser(t);
  writeFileSync(join(b.store.dir, "f.part-0"), "a");
  b.store.saveIndex("f", { received: [0], chunks: 2 });
  b.meta("f"); b.part("f", 0); b.part("f", 1);
  b.meta("f"); b.part("f", 1); b.part("f", 0);
  const history = await b.history();
  assert.equal(b.store.readMeta("f").name, "original.txt");
  assert.equal(b.store.readMeta("f").nick, "alice");
  assert.equal(b.store.hasIndex("f"), false);
  assert.equal(b.events.filter(e => e.type === "file").length, 1);
  assert.equal(history.filter(e => e.fileId === "f").length, 1);
  assert.equal(await (await b.download("f")).text(), "ab");
  if (process.env.STORAGE_PASSPHRASE) assert.equal(readFileSync(join(b.store.dir, "f")).subarray(0, 5).toString(), "ENC1\n");
});
