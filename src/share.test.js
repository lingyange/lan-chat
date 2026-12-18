import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShareVersion, ensureShareVersion, writeShareVersion } from "./share.js";

test("share: ensureShareVersion 无文件时初始化 build:1", () => {
  const dir = mkdtempSync(join(tmpdir(), "share-test-"));
  try {
    const v = ensureShareVersion(dir);
    assert.equal(v.build, 1);
    assert.ok(existsSync(join(dir, "version.json")));
    const onDisk = JSON.parse(readFileSync(join(dir, "version.json"), "utf8"));
    assert.equal(onDisk.build, 1);
    assert.equal(typeof onDisk.publishedAt, "string");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("share: ensureShareVersion 有文件时原样返回", () => {
  const dir = mkdtempSync(join(tmpdir(), "share-test-"));
  try {
    writeShareVersion(dir, { build: 5, publishedAt: 100, releaseNotes: "r", zip: "x.zip" });
    const v = ensureShareVersion(dir);
    assert.equal(v.build, 5);
    assert.equal(v.zip, "x.zip");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("share: readShareVersion 读取已写文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "share-test-"));
  try {
    writeShareVersion(dir, { build: 7, publishedAt: 200, releaseNotes: "note", zip: "s.zip" });
    const v = readShareVersion(dir);
    assert.equal(v.build, 7);
    assert.equal(v.releaseNotes, "note");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("share: readShareVersion 缺文件或坏 JSON 返回 null", () => {
  const dir = mkdtempSync(join(tmpdir(), "share-test-"));
  try {
    assert.equal(readShareVersion(dir), null, "缺文件");
    writeFileSync(join(dir, "version.json"), "{oops", "utf8");
    assert.equal(readShareVersion(dir), null, "坏 JSON");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("share: ensureShareVersion 文件存在但非法不覆写并抛错", () => {
  const dir = mkdtempSync(join(tmpdir(), "share-test-"));
  try {
    writeFileSync(join(dir, "version.json"), JSON.stringify({ build: "3" }), "utf8");
    assert.throws(() => ensureShareVersion(dir), /invalid/);
    const preserved = JSON.parse(readFileSync(join(dir, "version.json"), "utf8"));
    assert.equal(preserved.build, "3");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});