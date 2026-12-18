import test from "node:test";
import assert from "node:assert/strict";
import { createChannelLock } from "./channelLock.js";
import { deriveChannelKeyFromPassphrase } from "./crypto.js";

test("setPassphrase 后 getKey 返回 32 字节 BF/密钥与直接派生一致", () => {
  const lock = createChannelLock();
  assert.equal(lock.setPassphrase("proj", "口令A"), true);
  const k = lock.getKey("proj");
  assert.ok(k);
  assert.equal(k.key.length, 32);
  assert.ok(k.key.equals(deriveChannelKeyFromPassphrase("口令A", "proj")));
});

test("不同频道口令独立且互不影响", () => {
  const lock = createChannelLock();
  lock.setPassphrase("proj", "aa");
  lock.setPassphrase("news", "bb");
  const p = lock.getKey("proj");
  const n = lock.getKey("news");
  assert.ok(!p.key.equals(n.key));
});

test("未解锁频道 getKey 为 null", () => {
  const lock = createChannelLock();
  assert.equal(lock.getKey("proj"), null);
  assert.equal(lock.has("proj"), false);
});

test("rotate 递增 keyId，新钥与旧钥不同", () => {
  const lock = createChannelLock();
  lock.setPassphrase("proj", "p1");
  const k1 = lock.getKey("proj");
  assert.equal(lock.rotate("proj", "p2"), true);
  const k2 = lock.getKey("proj");
  assert.equal(k2.keyId, k1.keyId + 1);
  assert.ok(!k2.key.equals(k1.key));
});

test("drop 丢弃内存密钥", () => {
  const lock = createChannelLock();
  lock.setPassphrase("proj", "p");
  assert.equal(lock.drop("proj"), true);
  assert.equal(lock.getKey("proj"), null);
});

test("rotate 后 getKeys 保留当前+旧钥，旧钥可读（S1 轮换不丢历史）", () => {
  const lock = createChannelLock();
  lock.setPassphrase("proj", "p1");
  const k1 = lock.getKey("proj");
  lock.rotate("proj", "p2");
  const k2 = lock.getKey("proj");
  const keys = lock.getKeys("proj");
  assert.equal(keys.length, 2, "应保留当前钥 + 已退休旧钥");
  const ids = new Set(keys.map((e) => e.keyId));
  assert.ok(ids.has(k1.keyId), "旧钥 keyId 应可访问");
  assert.ok(ids.has(k2.keyId), "当前钥 keyId 应可访问");
  const old = keys.find((e) => e.keyId === k1.keyId);
  assert.ok(old.key.equals(k1.key), "旧钥密钥值应保持一致，供解密历史");
});

test("keyring 收紧：最多保留 MAX_RETIRED_KEYS 个旧钥（不无限增长）", () => {
  const lock = createChannelLock();
  for (let i = 1; i <= 8; i++) lock.setPassphrase("proj", "p" + i);
  const keys = lock.getKeys("proj");
  assert.ok(keys.length <= 4 + 1, "旧钥数有上界，当前钥 + 有限个旧钥");
});