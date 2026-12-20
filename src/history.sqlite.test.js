import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistory } from "./history.js";

test("SQLite rolls back interrupted encrypted snapshots and restores a protected backup", async t => {
  let sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch (err) {
    if (err.code !== "ERR_UNKNOWN_BUILTIN_MODULE" || parseInt(process.versions.node, 10) >= 24) throw err;
    return t.skip("node:sqlite unavailable on this runtime");
  }
  const { DatabaseSync, backup } = sqlite;
  const dataDir = mkdtempSync(join(tmpdir(), "history-sqlite-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const open = (nodeId, key) => createHistory({
    dataDir, nodeId, encryption: { getKey: () => ({ key, keyId: 7 }) },
  });
  const key = randomBytes(32);
  const history = open("source", key);
  const message = { id: "one", channel: "private", text: "synthetic-sqlite-secret" };
  history.removeByChannel(message.channel);
  history.append(message);
  const source = join(dataDir, "history-source.json");
  const original = readFileSync(source);
  assert.equal(original.includes(message.text), false);
  assert.equal(JSON.parse(original).channels.private.kId, 7);
  const next = { ...message, id: "two", text: "synthetic-interrupted-secret" };
  history.append(next);
  const replacement = readFileSync(source);
  assert.notDeepEqual(replacement, original);

  const file = join(dataDir, "history.db");
  const destination = join(dataDir, "backup.db");
  const read = db => Buffer.from(db.prepare("SELECT payload FROM snapshot WHERE id = 1").get().payload);
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE snapshot (id INTEGER PRIMARY KEY, payload BLOB NOT NULL) STRICT");
    const put = db.prepare("INSERT OR REPLACE INTO snapshot (id, payload) VALUES (1, ?)");
    function store(bytes, interrupt = false) {
      db.exec("BEGIN IMMEDIATE");
      try {
        put.run(bytes);
        if (interrupt) {
          assert.deepEqual(read(db), bytes);
          throw new Error("interrupted write");
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }
    store(original);
    assert.equal(db.prepare("SELECT count(*) AS n FROM snapshot").get().n, 1);
    assert.throws(() => store(replacement, true), /interrupted write/);
    assert.deepEqual(read(db), original);
    await backup(db, destination);
  } finally {
    db.close();
  }

  for (const path of [file, destination]) {
    const bytes = readFileSync(path);
    for (const row of [message, next]) assert.equal(bytes.includes(row.text), false);
  }
  const copy = new DatabaseSync(destination, { readOnly: true });
  const target = join(dataDir, "history-restored.json");
  try {
    const restored = read(copy);
    assert.deepEqual(restored, original);
    writeFileSync(target, restored, { flag: "wx", mode: 0o600 });
  } finally {
    copy.close();
  }
  const locked = open("restored", randomBytes(32));
  assert.deepEqual(locked.list(), []);
  assert.equal(locked.acceptChat(next).storage, "memory");
  assert.deepEqual(readFileSync(target), original);
  const reopened = open("restored", key);
  assert.deepEqual(reopened.list(), [message]);
  assert.equal(reopened.fileEpoch(message.channel), history.fileEpoch(message.channel));
});
