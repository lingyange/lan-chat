import test from "node:test";
import assert from "node:assert/strict";
import { encrypt, decrypt, isValidKey, deriveKey, deriveChannelKey, deriveChannelKeyFromPassphrase } from "./crypto.js";

const KEY = Buffer.alloc(32, 7); // 固定 32 字节

test("加密解密往返一致", () => {
  const enc = encrypt("你好 world", KEY);
  assert.equal(decrypt(enc, KEY), "你好 world");
});

test("iv 每次随机（两次加密 iv 不同）", () => {
  const a = encrypt("x", KEY);
  const b = encrypt("x", KEY);
  assert.notEqual(a.iv, b.iv);
});

test("错钥认证失败抛错", () => {
  const enc = encrypt("secret", KEY);
  const wrong = Buffer.alloc(32, 9);
  assert.throws(() => decrypt(enc, wrong));
});

test("篡改密文认证失败抛错", () => {
  const enc = encrypt("secret", KEY);
  const data = Buffer.from(enc.data, "base64");
  data[0] ^= 0xff;
  assert.throws(() => decrypt({ iv: enc.iv, authTag: enc.authTag, data: data.toString("base64") }, KEY));
});

test("isValidKey 校验 32 字节", () => {
  assert.ok(isValidKey(Buffer.alloc(32)));
  assert.equal(isValidKey(Buffer.alloc(16)), false);
});

test("deriveKey 口令派生确定性（同口令同盐同密钥）", () => {
  const salt = Buffer.from("0123456789abcdef");
  const k1 = deriveKey("my-passphrase", salt);
  const k2 = deriveKey("my-passphrase", salt);
  assert.equal(k1.length, 32);
  assert.ok(k1.equals(k2));
});

test("deriveKey 不同盐或口令得到不同密钥", () => {
  const salt = Buffer.from("0123456789abcdef");
  const other = Buffer.from("fedcba9876543210");
  const a = deriveKey("p", salt);
  const b = deriveKey("p", other);
  const c = deriveKey("q", salt);
  assert.ok(!a.equals(b));
  assert.ok(!a.equals(c));
});

test("deriveKey 拒绝 <16 字节盐（S4）", () => {
  assert.throws(() => deriveKey("p", "short-salt"));
  assert.throws(() => deriveKey("p", Buffer.from("")));
  assert.ok(deriveKey("p", "0123456789abcdef").length === 32);
});

test("deriveChannelKey 为每个频道派生不同 32 字节子密钥", () => {
  const master = Buffer.alloc(32, 3);
  const a = deriveChannelKey(master, "proj");
  const b = deriveChannelKey(master, "news");
  const c = deriveChannelKey(master, "proj");
  assert.equal(a.length, 32);
  assert.ok(a.equals(c)); // 同频道确定性
  assert.ok(!a.equals(b)); // 不同频道隔离
});

test("deriveChannelKey 要求 32 字节 masterKey", () => {
  assert.throws(() => deriveChannelKey(Buffer.alloc(16), "proj"));
});

test("频道口令派生确定性，且频道间独立", () => {
  const a1 = deriveChannelKeyFromPassphrase("secret", "proj");
  const a2 = deriveChannelKeyFromPassphrase("secret", "proj");
  const b = deriveChannelKeyFromPassphrase("secret", "news");
  assert.equal(a1.length, 32);
  assert.ok(a1.equals(a2));
  assert.ok(!a1.equals(b));
});