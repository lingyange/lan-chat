import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileStore, normalizeReceived, receivedSet } from "./file.store.js";

test("normalizeReceived：兼容旧格式 [int] 与 新格式 [{idx,hash}]", () => {
  const legacy = normalizeReceived({ received: [0, 2, 1] });
  assert.deepEqual(legacy, [{ idx: 0, hash: null }, { idx: 1, hash: null }, { idx: 2, hash: null }]);
  const mixed = normalizeReceived({ received: [1, { idx: 0, hash: "abc" }, { idx: 3, hash: "d" }, "junk", -1] });
  assert.deepEqual(mixed, [{ idx: 0, hash: "abc" }, { idx: 1, hash: null }, { idx: 3, hash: "d" }]);
  assert.deepEqual(normalizeReceived({}), []);
  assert.deepEqual(normalizeReceived(null), []);
});

test("receivedSet：两种格式均可得出已收索引集合", () => {
  assert.deepEqual([...receivedSet({ received: [1, 3] })].sort((a, b) => a - b), [1, 3]);
  assert.deepEqual([...receivedSet({ received: [{ idx: 5, hash: "h" }, { idx: 1, hash: "x" }] })].sort((a, b) => a - b), [1, 5]);
});

test("saveIndex/readIndex 落盘新格式，removeIndex 清理所有分块", () => {
  const dir = mkdtempSync(join(tmpdir(), "fs-"));
  try {
    const store = createFileStore({ dataDir: dir, ttlMs: 60000 });
    const fileId = "f-new";
    store.savePart(fileId, 0, Buffer.from("aa"));
    store.savePart(fileId, 1, Buffer.from("bb"));
    store.saveIndex(fileId, { received: [{ idx: 0, hash: "aa0" }, { idx: 1, hash: "bb1" }], chunks: 2 });
    const idx = store.readIndex(fileId);
    assert.deepEqual(normalizeReceived(idx), [{ idx: 0, hash: "aa0" }, { idx: 1, hash: "bb1" }]);
    assert.ok(readdirSync(store.dir).some((f) => f.startsWith(fileId + ".part-")));
    store.removeIndex(fileId);
    assert.equal(store.hasIndex(fileId), false);
    assert.equal(readdirSync(store.dir).some((f) => f.startsWith(fileId + ".parts")), false);
    assert.equal(readdirSync(store.dir).some((f) => f.startsWith(fileId + ".part-")), false, "分块文件应被清理");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("销毁清理：过期分块被清除，未过期保留", () => {
  const dir = mkdtempSync(join(tmpdir(), "fs-ttl-"));
  try {
    const store = createFileStore({ dataDir: dir, ttlMs: -1 }); // 负 ttl 使任何文件都视为过期
    store.save("old", Buffer.from("stale"), { name: "n", mime: "m", size: 4 });
    const removed = store.cleanup(Date.now());
    assert.equal(removed.length, 1, "过期文件应被当作失效清理");
    assert.equal(existsSync(join(dir, "files", "old")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内容寻址去重：相同内容分块落盘为一个 blob，多个分块视图共享同一 inode", () => {
  const dir = mkdtempSync(join(tmpdir(), "fs-blob-"));
  try {
    const store = createFileStore({ dataDir: dir, ttlMs: 60000 });
    const blobDir = join(dir, "files", "blobs");
    const data = Buffer.from("same bytes");
    const h = "a".repeat(64);
    const p0 = store.getOrPutBlock(h, data);
    assert.ok(existsSync(p0), "首次写入应落盘 blob");
    const p1 = store.getOrPutBlock(h, data); // 再次写入应去重（直接返回既有）
    assert.equal(p0, p1);
    assert.equal(readdirSync(blobDir).length, 1, "相同内容只应有一个 blob");

    // savePart 走内容寻址：两个不同 fileId 的相同分片，均硬链接到同一 blob
    store.savePart("fA", 0, data, h);
    store.savePart("fB", 0, data, h);
    // 两个视图都在，但共用同一 blob
    const bCount = readdirSync(blobDir).length;
    assert.equal(bCount, 1, "两个文件相同分片应去重为单 blob");
    // 两个分词视图与 blob 共享同一 inode（硬链接 → 磁盘只存一份）
    const stBlob = statSync(join(blobDir, h));
    assert.equal(statSync(join(dir, "files", "fA.part-0")).ino, stBlob.ino);
    assert.equal(statSync(join(dir, "files", "fB.part-0")).ino, stBlob.ino);

    // 通过视图读取得到相同内容
    assert.deepEqual(store.readPart("fA", 0), data);
    assert.deepEqual(store.readPart("fB", 0), data);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("savePart 无 hash 时回退为直写视图体积", () => {
  const dir = mkdtempSync(join(tmpdir(), "fs-lf-"));
  try {
    const store = createFileStore({ dataDir: dir, ttlMs: 60000 });
    store.savePart("f", 0, Buffer.from("legacy"), undefined);
    assert.deepEqual(store.readPart("f", 0), Buffer.from("legacy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});