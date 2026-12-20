import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFavorites } from "./favorites.js";

const PUB_A = Buffer.alloc(32, 1).toString("base64");
const PUB_B = Buffer.alloc(32, 2).toString("base64");
const PASS = "favorites-test-pass";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "fav-"));
  try { return fn(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function fileOf(dir, nodeId = "c-3000") {
  return join(dir, `favorites-${nodeId}.json`);
}

test("按 pub 隔离：A 的记录对 B 不可见，互不覆盖", () => withDir((dir) => {
  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.equal(f.add(PUB_A, { id: "a:1", nick: "a", text: "secret-a", ts: 1 }), true);
  assert.equal(f.add(PUB_A, { id: "a:1", nick: "a", text: "dup", ts: 1 }), false);
  assert.equal(f.add(PUB_B, { id: "b:1", nick: "b", text: "secret-b", ts: 2 }), true);

  assert.deepEqual(f.list(PUB_A).map((m) => m.id), ["a:1"]);
  assert.deepEqual(f.list(PUB_B).map((m) => m.id), ["b:1"]);
  assert.equal(f.remove(PUB_A, "b:1"), false, "A 不能删除 B 的记录");
  assert.equal(f.remove(PUB_A, "a:1"), true);
  assert.deepEqual(f.list(PUB_A), []);
  assert.deepEqual(f.list(PUB_B).map((m) => m.id), ["b:1"]);

  const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.deepEqual(f2.list(PUB_A), []);
  assert.deepEqual(f2.list(PUB_B).map((m) => m.id), ["b:1"]);
}));

test("无 passphrase：仅内存，encrypted === false，不写文件", () => withDir((dir) => {
  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: "" });
  assert.equal(f.encrypted, false);
  assert.equal(f.locked, false);
  assert.equal(f.add(PUB_A, { id: "a:1", text: "x" }), true);
  assert.equal(f.add(PUB_A, {}), false, "缺少 id 拒绝");
  assert.equal(f.add(PUB_A, null), false);
  assert.deepEqual(f.list(PUB_A).map((m) => m.id), ["a:1"]);
  assert.equal(existsSync(fileOf(dir)), false, "无口令不得落盘");
  assert.equal(f.remove(PUB_A, "a:1"), true);
  assert.equal(f.remove(PUB_A, "a:1"), false);
  assert.deepEqual(f.list(PUB_A), []);

  const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: "" });
  assert.deepEqual(f2.list(PUB_A), [], "新实例内存为空");
}));

test("有 passphrase：加密落盘不含明文，重启可读，错钥锁定且不覆盖", () => withDir((dir) => {
  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.equal(f.encrypted, true);
  assert.equal(f.locked, false);
  assert.equal(f.add(PUB_A, { id: "a:1", nick: "alice", text: "TOPSECRET-PLAINTEXT", ts: 1 }), true);
  const rawText = readFileSync(fileOf(dir), "utf8");
  assert.ok(!rawText.includes("TOPSECRET-PLAINTEXT"), "文件不得含明文");
  assert.ok(!rawText.includes(PUB_A), "文件不得含公钥明文");
  const raw = JSON.parse(rawText);
  assert.equal(raw.v, 1);
  assert.equal(typeof raw.salt, "string");
  assert.equal(Buffer.from(raw.salt, "base64").length, 16);
  assert.equal(raw.enc, true);
  assert.deepEqual(Object.keys(raw.data).sort(), ["authTag", "data", "iv"]);

  const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.equal(f2.encrypted, true);
  assert.equal(f2.locked, false);
  assert.equal(f2.list(PUB_A)[0].text, "TOPSECRET-PLAINTEXT");
  assert.deepEqual(f2.list(PUB_B), []);

  const before = readFileSync(fileOf(dir), "utf8");
  const wrong = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: "wrong-pass" });
  assert.equal(wrong.encrypted, true);
  assert.equal(wrong.locked, true);
  assert.deepEqual(wrong.list(PUB_A), [], "锁定后不暴露记录");
  assert.throws(() => wrong.add(PUB_A, { id: "a:2", text: "y" }), /favorites-locked/);
  assert.throws(() => wrong.remove(PUB_A, "a:1"), /favorites-locked/);
  assert.equal(readFileSync(fileOf(dir), "utf8"), before, "错钥不得覆盖文件");
  assert.equal(existsSync(join(dir, ".tmp-fav")), false);
}));

test("损坏新格式文件：locked、保留原文件、不暴露记录", () => withDir((dir) => {
  const file = fileOf(dir);
  for (const corrupt of ["{not json", JSON.stringify({ v: 99 }), JSON.stringify({ v: 1, salt: "short", enc: true, data: {} }), JSON.stringify({ v: 1, salt: Buffer.alloc(16).toString("base64"), enc: true, data: { iv: "x", authTag: "y", data: "z" } })]) {
    writeFileSync(file, corrupt);
    const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
    assert.equal(f.encrypted, true);
    assert.equal(f.locked, true, "损坏必须锁定: " + corrupt);
    assert.deepEqual(f.list(PUB_A), []);
    assert.throws(() => f.add(PUB_A, { id: "x", text: "y" }), /favorites-locked/);
    assert.throws(() => f.remove(PUB_A, "x"), /favorites-locked/);
    assert.equal(readFileSync(file, "utf8"), corrupt, "损坏文件必须保留现场");
  }
}));

test("写入失败：抛错、内存旧数据保持不变、原文件保持不变、清理临时文件", () => withDir((dir) => {
  const file = fileOf(dir);
  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.equal(f.add(PUB_A, { id: "a:1", text: "keep" }), true);
  const before = readFileSync(file, "utf8");
  // 只读数据目录阻止 tmp 文件创建（root 运行时跳过，权限不生效）
  if (process.getuid && process.getuid() === 0) return;
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => f.add(PUB_A, { id: "a:2", text: "lost" }));
    assert.throws(() => f.remove(PUB_A, "a:1"));
    assert.deepEqual(f.list(PUB_A).map((m) => m.id), ["a:1"], "失败后内存不变");
    assert.equal(readFileSync(file, "utf8"), before, "失败后原文件不变");
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(f.add(PUB_A, { id: "a:2", text: "ok" }), true, "恢复权限后可继续写");
  assert.deepEqual(f.list(PUB_A).map((m) => m.id), ["a:1", "a:2"]);
  const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.deepEqual(f2.list(PUB_A).map((m) => m.id), ["a:1", "a:2"]);
}));

test("旧共享数组格式：读取不导入、原样保留；首次写入另存 legacy 后写新格式", () => withDir((dir) => {
  const file = fileOf(dir);
  const legacy = JSON.stringify([{ id: "old:1", nick: "x", text: "legacy", ts: 1 }]);
  writeFileSync(file, legacy);

  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.equal(f.encrypted, true);
  assert.equal(f.locked, false);
  assert.deepEqual(f.list(PUB_A), [], "不自动导入旧收藏");
  assert.equal(readFileSync(file, "utf8"), legacy, "只读不修改旧文件");

  const legacyFile = join(dir, "favorites-c-3000.legacy.json");
  assert.equal(existsSync(legacyFile), false, "未写入前不移动旧文件");

  assert.equal(f.add(PUB_A, { id: "new:1", text: "new" }), true);
  assert.equal(readFileSync(legacyFile, "utf8"), legacy, "旧数组原样另存");
  const current = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(current.v, 1);
  assert.ok(!readFileSync(file, "utf8").includes("legacy"));
  assert.deepEqual(f.list(PUB_A).map((m) => m.id), ["new:1"]);

  const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  assert.deepEqual(f2.list(PUB_A).map((m) => m.id), ["new:1"], "新格式重启可读");
  assert.equal(readFileSync(legacyFile, "utf8"), legacy, "legacy 不被覆盖");
}));

test("无效 pub 抛 Error('invalid pub')，不回退共享列表", () => withDir((dir) => {
  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  for (const bad of ["", "abc", Buffer.alloc(16).toString("base64"), Buffer.alloc(32, 1).toString("base64").replace(/=+$/, ""), 123, null, undefined, {}]) {
    assert.throws(() => f.list(bad), /^Error: invalid pub$/);
    assert.throws(() => f.add(bad, { id: "x" }), /^Error: invalid pub$/);
    assert.throws(() => f.remove(bad, "x"), /^Error: invalid pub$/);
  }
  assert.equal(f.add(PUB_A, { id: "x", text: "y" }), true);
  assert.throws(() => f.list("bad"), /invalid pub/);
  assert.equal(existsSync(join(dir, "favorites-legacy.json")), false);
}));

test("短暂非法 msg 不写入，合法字段可持久化往返", () => withDir((dir) => {
  const f = createFavorites({ dataDir: dir, nodeId: "c-3000", passphrase: PASS });
  for (const bad of [null, undefined, "s", [], {}, { id: "" }, { id: 1 }, { id: "x", text: 5 }]) {
    assert.equal(f.add(PUB_A, bad), false);
  }
  assert.deepEqual(f.list(PUB_A), []);
  const msg = { id: "m:1", nick: "n", text: "hello", ts: 10, channel: "general" };
  assert.equal(f.add(PUB_A, msg), true);
  const got = f.list(PUB_A);
  assert.deepEqual(got, [msg]);
  assert.notEqual(got, f.list(PUB_A), "list 返回副本，外部修改不影响内部");
}));

test("同一数据目录不同 nodeId 文件互不干扰", () => withDir((dir) => {
  const f1 = createFavorites({ dataDir: dir, nodeId: "c-1", passphrase: PASS });
  const f2 = createFavorites({ dataDir: dir, nodeId: "c-2", passphrase: PASS });
  assert.equal(f1.add(PUB_A, { id: "m", text: "1" }), true);
  assert.equal(f2.add(PUB_A, { id: "m", text: "2" }), true);
  assert.equal(createFavorites({ dataDir: dir, nodeId: "c-1", passphrase: PASS }).list(PUB_A)[0].text, "1");
  assert.equal(createFavorites({ dataDir: dir, nodeId: "c-2", passphrase: PASS }).list(PUB_A)[0].text, "2");
}));
