import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileStore } from "./file.store.js";

const data = Buffer.from("shared");
const hash = createHash("sha256").update(data).digest("hex");
const index = { received: [{ idx: 0, hash }] };
const age = path => utimesSync(path, 1, 1);

function sandbox(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "file-gc-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return createFileStore({ dataDir, ttlMs: 60000 });
}

test("GC expires only the stale transfer sharing an old inode", t => {
  const s = sandbox(t);
  assert.ok(s.savePart("old", 0, data, hash));
  assert.ok(s.saveIndex("old", index));
  const blob = join(s.blobDir, hash);
  age(blob);
  age(join(s.dir, "old.parts.json"));
  assert.ok(s.savePart("live.v2", 0, data, hash));
  assert.ok(s.saveIndex("live.v2", index));
  const removed = s.cleanup(Date.now());
  assert.deepEqual(s.readPart("live.v2", 0, hash), data);
  assert.deepEqual(s.readIndex("live.v2"), index);
  assert.equal(statSync(blob).nlink, 2);
  assert.equal(s.hasIndex("old"), false);
  assert.equal(s.readPart("old", 0, hash), null);
  assert.deepEqual(removed, []);
  s.removeIndex("live.v2");
  s.cleanup(Date.now());
  assert.equal(existsSync(blob), false);
});

test("GC reclaims expired orphan blobs and views, not recent blobs or unrelated files", t => {
  const s = sandbox(t);
  const blob = s.getOrPutBlock(hash, data);
  const other = join(s.blobDir, "notes");
  writeFileSync(other, data);
  age(other);
  assert.ok(s.savePart("lost", 0, data));
  age(join(s.dir, "lost.part-0"));
  s.cleanup(Date.now());
  assert.equal(s.readPart("lost", 0), null);
  assert.ok(existsSync(blob));
  age(blob);
  s.cleanup(Date.now());
  assert.equal(existsSync(blob), false);
  assert.ok(existsSync(other));
});

test("GC protects an indexed blob even after its view disappears", t => {
  const s = sandbox(t);
  assert.ok(s.savePart("live", 0, data, hash));
  assert.ok(s.saveIndex("live", index));
  const blob = join(s.blobDir, hash);
  unlinkSync(join(s.dir, "live.part-0"));
  age(blob);
  s.cleanup(Date.now());
  assert.ok(existsSync(blob));
  age(join(s.dir, "live.parts.json"));
  s.cleanup(Date.now());
  assert.equal(existsSync(blob), false);
});

test("GC preserves views on failed index unlink and continues with other files", t => {
  const s = sandbox(t);
  assert.ok(s.savePart("a", 0, data));
  assert.ok(s.saveIndex("a", { received: [0] }));
  assert.ok(s.save("z", data, {}));
  const blocked = join(s.dir, "a.parts.json");
  for (const path of [blocked, join(s.dir, "a.part-0"), join(s.dir, "z")]) age(path);
  const unlink = fs.unlinkSync;
  fs.unlinkSync = path => {
    if (path === blocked) throw new Error("injected unlink failure");
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(s.cleanup(Date.now()), ["z"]);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  assert.ok(s.hasIndex("a"));
  assert.deepEqual(s.readPart("a", 0), data);
  assert.equal(s.readMeta("z"), null);
  assert.deepEqual(s.cleanup(Date.now()), []);
  assert.equal(s.readPart("a", 0), null);
});

test("GC tolerates a missing store directory", t => {
  const s = sandbox(t);
  rmSync(s.dir, { recursive: true });
  assert.deepEqual(s.cleanup(Date.now()), []);
});

test("GC retries stale orphan metadata without deleting unrelated files", t => {
  const s = sandbox(t);
  assert.ok(s.save("gone", data, {}));
  unlinkSync(join(s.dir, "gone"));
  const meta = join(s.dir, "gone.meta.json");
  const other = join(s.dir, "notes.txt");
  writeFileSync(other, data);
  age(other);
  s.cleanup(Date.now());
  assert.ok(existsSync(meta));
  age(meta);
  assert.deepEqual(s.cleanup(Date.now()), []);
  assert.ok(s.save("gone", data, {}));
  assert.ok(existsSync(other));
});

test("GC skips the blob sweep on index EIO and retries after recovery", t => {
  const s = sandbox(t);
  assert.ok(s.savePart("live", 0, data, hash));
  assert.ok(s.saveIndex("live", index));
  unlinkSync(join(s.dir, "live.part-0"));
  const blob = join(s.blobDir, hash);
  const orphan = s.getOrPutBlock("a".repeat(64), Buffer.from("other"));
  age(blob);
  age(orphan);
  const read = fs.readFileSync;
  const fault = t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === join(s.dir, "live.parts.json")) throw Object.assign(new Error("injected"), { code: "EIO" });
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  try { s.cleanup(Date.now()); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(existsSync(blob));
  assert.ok(existsSync(orphan));
  s.cleanup(Date.now());
  assert.deepEqual(read(blob), data);
  assert.equal(existsSync(orphan), false);
});

for (const op of ["read", "reuse", "repair", "remove"]) {
  test(`part ${op} protects a completed f.part-0`, t => {
    const s = sandbox(t);
    const body = Buffer.from("original");
    assert.ok(s.save("f.part-0", body, {}));
    assert.ok(s.saveIndex("f", index));
    if (op === "read") assert.equal(s.readPart("f", 0), null);
    if (op === "reuse") assert.equal(s.savePart("f", 0, body), false);
    if (op === "repair") assert.equal(s.savePart("f", 0, data, hash, true), false);
    if (op === "remove") s.removeIndex("f");
    assert.deepEqual(s.read("f.part-0")?.buffer, body);
  });
}

for (const op of ["readIndex", "hasIndex", "saveIndex", "removeIndex"]) {
  test(`${op} protects a completed file named f.parts.json`, t => {
    const s = sandbox(t);
    const body = Buffer.from('{"received":[]}');
    assert.ok(s.save("f.parts.json", body, {}));
    const result = s[op]("f", index);
    assert.deepEqual(s.read("f.parts.json")?.buffer, body);
    if (op === "readIndex") assert.equal(result, null);
    if (op === "hasIndex" || op === "saveIndex") assert.equal(result, false);
  });
}
