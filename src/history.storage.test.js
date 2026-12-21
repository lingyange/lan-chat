import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistory } from "./history.js";
import { probeFreePort, startNode } from "./node.js";
import { createIdentity } from "./identity.js";

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "history-storage-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, "history-test.json");
  const open = encryption => createHistory({ dataDir, nodeId: "test", encryption });
  return { dataDir, file, open, read: () => JSON.parse(readFileSync(file, "utf8")).channels };
}

const keys = byte => ({ getKey: ch => ch === "private" ? { key: Buffer.alloc(32, byte), keyId: 1 } : Buffer.alloc(32, byte) });

for (const mode of ["missing", "wrong"]) {
  for (const channel of ["general", "private"]) {
    test(`${mode} key: writes preserve locked ${channel}`, t => {
      const { open, read } = fixture(t);
      open(keys(1)).append({ id: "original", channel });
      const raw = read()[channel];
      const other = channel === "general" ? "private" : "general";
      const enc = { getKey: ch => ch === channel && mode === "missing" ? null : keys(2).getKey(ch) };
      const h = open(enc);
      h.append({ id: "other", channel: other });
      h.append({ id: "local", channel });
      assert.deepEqual(read()[channel], raw);
      assert.equal(open(keys(1)).list(channel)[0].id, "original");
      assert.equal(open(enc).list(other)[0].id, "other");
    });
  }
}

for (const bad of ["{", "{}", '{"v":1,"channels":[]}', '{"v":1,"channels":{"general":[null]}}', '{"v":1,"channels":{"private":{"data":"bad"}}}']) {
  test(`reject corrupt history: ${bad}`, t => {
    const { file, open } = fixture(t);
    writeFileSync(file, bad);
    assert.throws(() => open().append({ id: "new" }), /history/i);
    assert.equal(readFileSync(file, "utf8"), bad);
  });
}

test("reject changes to the store after load", t => {
  const { file, open } = fixture(t);
  const h = open();
  h.append({ id: "one" });
  writeFileSync(file, "{");
  assert.throws(() => h.append({ id: "two" }), /history/i);
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("replace atomically with a private previous snapshot", t => {
  const { file, open } = fixture(t);
  const h = open();
  h.append({ id: "one" });
  const before = readFileSync(file);
  const inode = statSync(file).ino;
  h.append({ id: "two" });
  assert.notEqual(statSync(file).ino, inode);
  assert.deepEqual(readFileSync(file + ".bak"), before);
  for (const path of [file, file + ".bak"]) assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('channel deletion refuses locked or paused history and preserves its snapshot', t => {
  const { file, open } = fixture(t);
  open(keys(1)).append({ id: 'keep', channel: 'private' });
  const encrypted = readFileSync(file);
  assert.throws(() => open(keys(2)).removeByChannel('private'));
  assert.deepEqual(readFileSync(file), encrypted);
  const legacy = JSON.stringify([{ id: 'keep', channel: 'private' }]);
  writeFileSync(file, legacy);
  const paused = open();
  assert.throws(() => paused.removeByChannel('private'));
  assert.equal(paused.list('private')[0].id, 'keep');
  assert.equal(readFileSync(file, 'utf8'), legacy);
});

test('GC retries history removal after write failure without changing live rows', t => {
  const { file, open } = fixture(t);
  const h = open();
  h.append({ id: 'file:old', fileId: 'old' });
  h.append({ id: 'chat', text: 'keep' });
  const snapshot = readFileSync(file);
  writeFileSync(file, 'changed');
  const remove = () => h.removeByFileIds(new Set(['old']));
  assert.throws(remove, /history/i);
  assert.deepEqual(h.list().map(m => m.id), ['file:old', 'chat']);
  writeFileSync(file, snapshot);
  remove();
  assert.deepEqual(open().list().map(m => m.id), ['chat']);
});

test("backup failure leaves primary intact", t => {
  const { file, open } = fixture(t);
  const h = open();
  h.append({ id: "one" });
  const before = readFileSync(file);
  mkdirSync(file + ".bak");
  assert.throws(() => h.append({ id: "two" }));
  assert.deepEqual(readFileSync(file), before);
});

test('encryption startup error does not forward synthetic filesystem message', async t => {
  const { dataDir } = fixture(t);
  const salt = join(dataDir, 'enc-salt');
  mkdirSync(salt);
  const env = process.env;
  process.env = { ...env, STORAGE_PASSPHRASE: 'synthetic', CHANNEL_PASSES: '{}' };
  t.after(() => { process.env = env; });
  await assert.rejects(startNode({ cfg: { self: { id: 'test', host: '127.0.0.1', port: 0 }, peers: [] },
    dataDir, publicDir: dataDir, shareDir: dataDir, discoveryEnabled: false }), err => {
    assert.ok(err.cause);
    assert.doesNotMatch(err.message, /history-storage-|EISDIR|read.*directory/);
    return true;
  });
});

test('history warnings omit synthetic channel names while locked and memory-only rows remain protected', t => {
  const { open, file } = fixture(t);
  const channel = 'CANARY_HISTORY_CHANNEL';
  const lines = [];
  t.mock.method(console, 'warn', (...args) => lines.push(args.join(' ')));
  const key = byte => ({ getKey: () => Buffer.alloc(32, byte) });
  open(key(1)).append({ id: 'locked', channel });
  const before = readFileSync(file);
  const locked = open(key(2));
  locked.append({ id: 'memory', channel });
  assert.deepEqual(readFileSync(file), before);
  const { open: openMemory } = fixture(t);
  const memory = openMemory();
  memory.append({ id: 'memory-only', channel: 'CANARY_MEMORY_CHANNEL' });
  assert.equal(memory.list('CANARY_MEMORY_CHANNEL').length, 1);
  assert.ok(lines.some(line => line.includes('[history-locked]')));
  assert.ok(lines.some(line => line.includes('[history-memory-only]')));
  assert.doesNotMatch(lines.join('\n'), /CANARY_HISTORY_CHANNEL|CANARY_MEMORY_CHANNEL/);
});

test("legacy private plaintext without a key survives unrelated network chat", { timeout: 5000 }, async t => {
  const { dataDir, file, open } = fixture(t);
  const legacy = JSON.stringify([{ id: "old", channel: "private" }]);
  writeFileSync(file, legacy);
  const cfg = { self: { id: "test", host: "127.0.0.1", port: await probeFreePort(42800) }, peers: [] };
  const env = process.env;
  process.env = { ...env, STORAGE_PASSPHRASE: "", CHANNEL_PASSES: "{}" };
  let node, ws;
  try {
    node = await startNode({ cfg, dataDir, publicDir: dataDir, shareDir: dataDir, listenHost: cfg.self.host, discoveryEnabled: false });
    assert.equal(node.history.list("private")[0].id, "old");
    const { pubB64: pub, sign } = createIdentity({ dataDir, nodeId: "browser" });
    ws = new WebSocket(`ws://127.0.0.1:${node.port}`);
    await new Promise((resolve, reject) => {
      t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true });
      ws.onerror = reject;
      ws.onopen = () => {};
      ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.type === "challenge") {
          const sender = { clientId: "alicecl", nick: "alice", pub };
          const ts = Date.now();
          ws.send(JSON.stringify({ ...sender, type: "hello", challenge: m.challenge, sig: sign(`hello|alicecl|alice|${pub}|${m.challenge}`) }));
          ws.send(JSON.stringify({ ...sender, type: "chat", text: "ping", ts, sig: sign(`chat||alicecl|alice|ping|${ts}|`) }));
        }
        if (m.type === "chat") resolve();
      };
    });
    assert.equal(node.history.list("general")[0].text, "ping");
    assert.ok(readFileSync(file, "utf8") === legacy);
    assert.equal(open().list("private")[0].id, "old");
    assert.ok(!existsSync(file + ".bak"));
  } finally {
    ws?.close();
    node?.close();
    process.env = env;
  }
});

for (const mode of ["wrong key", "damaged tag", "mixed migration"]) {
  test(`healthy backup survives ${mode}`, t => {
    const { file, open, read } = fixture(t);
    const h = open(keys(1));
    h.append({ channel: "private", id: "recoverable" });
    h.append({ channel: "private", id: "latest" });
    const good = readFileSync(file + ".bak");
    const channels = read();
    if (mode !== "wrong key") {
      const tag = Buffer.from(channels.private.v.authTag, "base64");
      tag[0] ^= 1;
      channels.private.v.authTag = tag.toString("base64");
    }
    if (mode === "mixed migration") channels.general = [{ id: "plaintext" }];
    const before = JSON.stringify({ v: 1, channels });
    writeFileSync(file, before);
    const current = open(keys(mode === "wrong key" ? 2 : 1));
    assert.equal(current.list("private").length, 0);
    current.append({ id: "other" });
    assert.ok(existsSync(file + ".bak") && good.equals(readFileSync(file + ".bak")));
    if (mode === "mixed migration") assert.equal(readFileSync(file, "utf8"), before);
    else assert.ok(read().general.data);
  });
}

test("migration backs up deleted general before replacement", t => {
  const { file, open } = fixture(t);
  open().append({ id: "previous" });
  open(keys(1)).removeByChannel("general");
  assert.equal(open(keys(1)).load().length, 0);
  assert.ok(existsSync(file + ".bak"));
  const backup = readFileSync(file + ".bak", "utf8");
  assert.ok(!backup.includes("previous"));
  assert.equal(statSync(file + ".bak").mode & 0o777, 0o600);
  writeFileSync(file, backup);
  assert.equal(open(keys(1)).list("general")[0].id, "previous");
});

test("encryption migration leaves no plaintext backup", t => {
  const { file, open } = fixture(t);
  const h = open();
  h.append({ id: "secret" });
  h.append({ id: "second" });
  writeFileSync(file + ".bak", readFileSync(file));
  open(keys(1)).append({ id: "third" });
  for (const path of [file, file + ".bak"]) {
    assert.ok(existsSync(path) && !readFileSync(path, "utf8").includes("secret"));
  }
  assert.equal(open(keys(1)).list("general").length, 3);
  writeFileSync(file, readFileSync(file + ".bak"));
  assert.deepEqual(open(keys(1)).list("general").map(m => m.id), ["secret", "second"]);
});

test("mixed legacy migration does not back up private plaintext", t => {
  const { file, open } = fixture(t);
  writeFileSync(file, JSON.stringify([{ id: "public" }, { id: "secret", channel: "private" }]));
  const enc = { getKey: ch => ch === "private" ? Buffer.alloc(32, 1) : null };
  open(enc).append({ id: "new" });
  assert.equal(open(enc).list("private")[0].id, "secret");
  assert.ok(existsSync(file + ".bak") && !readFileSync(file + ".bak", "utf8").includes("secret"));
  writeFileSync(file, readFileSync(file + ".bak"));
  assert.deepEqual(open(enc).load().map(m => m.id).sort(), ["public", "secret"]);
});

test("deleting general without migration keeps previous backup", t => {
  const { file, open } = fixture(t);
  const h = open();
  h.append({ id: "first" });
  const before = readFileSync(file);
  h.removeByChannel("general");
  assert.ok(existsSync(file + ".bak"));
  assert.deepEqual(readFileSync(file + ".bak"), before);
});

for (const invalid of ["salt", "channel config"]) {
  test(`startup refuses invalid ${invalid}`, async t => {
    const { dataDir } = fixture(t);
    const salt = join(dataDir, "enc-salt");
    const bytes = Buffer.alloc(invalid === "salt" ? 3 : 16, 7);
    writeFileSync(salt, bytes);
    const env = process.env;
    process.env = { ...env, STORAGE_PASSPHRASE: "fixture", CHANNEL_PASSES: invalid === "salt" ? "{}" : "{" };
    t.after(() => { process.env = env; });
    const cfg = { self: { id: "test", host: "127.0.0.1", port: 0 }, peers: [] };
    await assert.rejects(async () => {
      const n = await startNode({ cfg, dataDir, publicDir: dataDir, shareDir: dataDir, listenHost: cfg.self.host, discoveryEnabled: false });
      n.close();
    }, invalid === "salt" ? /enc-salt/ : /CHANNEL_PASSES/);
    assert.deepEqual(readFileSync(salt), bytes);
  });
}
