import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistory } from "./history.js";
import { normalizeChannel, DEFAULT_CHANNEL } from "./message.js";
import { deriveKey, deriveChannelKey } from "./crypto.js";
import { createChannelLock } from "./channelLock.js";

test("append 后能读出历史，重启后仍可读", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const h1 = createHistory({ dataDir: dir, nodeId: "c-3000" });
    h1.append({ id: "a:1", nick: "n", text: "hi", ts: 1 });
    const h2 = createHistory({ dataDir: dir, nodeId: "c-3000" });
    const msgs = h2.load();
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, "hi");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("append 立即变更并被去重", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const h = createHistory({ dataDir: dir, nodeId: "c-3000" });
    h.append({ id: "x:1", nick: "a", text: "one", ts: 1 });
    h.append({ id: "x:1", nick: "a", text: "dup", ts: 1 });
    assert.equal(h.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history.list 支持按频道过滤，缺省归 general", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const h = createHistory({ dataDir: dir, nodeId: "c-test" });
    h.append({ id: "h1", channel: "general", text: "g" });
    h.append({ id: "h2", text: "nochannel" });
    h.append({ id: "h3", channel: "proj", text: "p" });
    assert.equal(h.list("general").length, 2);
    assert.ok(h.list("general").every((m) => normalizeChannel(m) === "general"));
    assert.equal(h.list("proj").length, 1);
    assert.ok(h.list("proj").every((m) => normalizeChannel(m) === "proj"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removeByChannel 只清除该频道并持久化", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const h1 = createHistory({ dataDir: dir, nodeId: "c-del" });
    h1.append({ id: "d1", channel: "proj", text: "p" });
    h1.append({ id: "d2", channel: "general", text: "g" });
    h1.removeByChannel("proj");
    const h2 = createHistory({ dataDir: dir, nodeId: "c-del" });
    assert.equal(h2.list("proj").length, 0);
    assert.equal(h2.list("general").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("加密：非 general 频道整频道加密落盘，general 频道明文", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const pass = "s3cret";
    const salt = Buffer.from("0123456789abcdef");
    const master = deriveKey(pass, salt);
    const encryption = {
      getKey(channel) { return channel === DEFAULT_CHANNEL ? null : deriveChannelKey(master, channel); },
    };
    const h = createHistory({ dataDir: dir, nodeId: "c-enc", encryption });
    h.append({ id: "e1", channel: "proj", text: "机密" });
    h.append({ id: "e2", channel: "general", text: "公开" });
    const raw = JSON.parse(readFileSync(join(dir, "history-c-enc.json"), "utf8"));
    // general 明文；proj 为密文对象（含 iv/authTag/data）
    assert.ok(Array.isArray(raw.channels[DEFAULT_CHANNEL]));
    assert.equal(raw.channels[DEFAULT_CHANNEL][0].text, "公开");
    assert.ok(raw.channels.proj && typeof raw.channels.proj.data === "string");
    assert.ok(!JSON.stringify(raw).includes("机密")); // 明文不应出现在落盘内容中
    // 换一个错口令无法解密
    const wrongEnc = {
      getKey(channel) { return channel === DEFAULT_CHANNEL ? null : deriveChannelKey(deriveKey("WRONG", salt), channel); },
    };
    const hWrong = createHistory({ dataDir: dir, nodeId: "c-enc", encryption: wrongEnc });
    assert.equal(hWrong.list("proj").length, 0); // 错口令被丢弃
    // 正确口令可读回
    const hOk = createHistory({ dataDir: dir, nodeId: "c-enc", encryption });
    assert.equal(hOk.list("proj").length, 1);
    assert.equal(hOk.list("proj")[0].text, "机密");
    assert.equal(hOk.list(DEFAULT_CHANNEL).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("迁移：兼容 v0 扁平明文数组历史并归类", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    // 预写旧格式扁平数组
    writeFileSync(join(dir, "history-old.json"), JSON.stringify([
      { id: "m1", channel: "proj", text: "p1" },
      { id: "m2", channel: "general", text: "g1" },
    ]));
    const h = createHistory({ dataDir: dir, nodeId: "old" });
    assert.equal(h.list("proj").length, 1);
    assert.equal(h.list("general").length, 1);
    assert.equal(h.load().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("频道口令：保护频道以版本化密文落盘，无口令无法读回", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const lock = createChannelLock();
    lock.setPassphrase("proj", "频道秘密");
    const encryption = { getKey(channel) { return channel === DEFAULT_CHANNEL ? null : lock.getKey(channel); } };
    const h = createHistory({ dataDir: dir, nodeId: "c-lock", encryption });
    h.append({ id: "L1", channel: "proj", text: "机密" });
    h.append({ id: "L2", channel: "general", text: "公开" });
    const raw = JSON.parse(readFileSync(join(dir, "history-c-lock.json"), "utf8"));
    // proj 为版本化密文（不含明文），general 仍为明文数组
    assert.equal(raw.channels.proj.ver, 1);
    assert.ok(raw.channels.proj.kId >= 1);
    assert.ok(typeof raw.channels.proj.v.data === "string");
    assert.ok(!JSON.stringify(raw).includes("机密"));
    // 无口令的 encryption 无法读取
    const noLock = createHistory({ dataDir: dir, nodeId: "c-lock", encryption: { getKey() { return null; } } });
    assert.equal(noLock.list("proj").length, 0);
    // 正确口令可读回
    const okLock = createHistory({ dataDir: dir, nodeId: "c-lock", encryption });
    assert.equal(okLock.list("proj").length, 1);
    assert.equal(okLock.list("proj")[0].text, "机密");
    assert.equal(okLock.list(DEFAULT_CHANNEL).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("频道口令轮换：rotate 后旧历史仍可按旧钥（keyring）读回（S1 不丢数据）", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-"));
  try {
    const lock = createChannelLock();
    lock.setPassphrase("proj", "旧口令");
    const encryption = {
      getKey(channel) { return channel === DEFAULT_CHANNEL ? null : lock.getKey(channel); },
      getKeys(channel) { return channel === DEFAULT_CHANNEL ? [] : lock.getKeys(channel); },
    };
    const h1 = createHistory({ dataDir: dir, nodeId: "c-rot", encryption });
    h1.append({ id: "R1", channel: "proj", text: "早期机密" });
    // 轮换口令 → channelLock 只用新钥，旧钥进 keyring
    assert.equal(lock.rotate("proj", "新口令"), true);
    const h2 = createHistory({ dataDir: dir, nodeId: "c-rot", encryption });
    h2.append({ id: "R2", channel: "proj", text: "轮换后" });
    // 重新加载：凭借 keyring 中的旧钥，R1（旧口令密文）与 R2（新口令密文）都应可读回
    const h3 = createHistory({ dataDir: dir, nodeId: "c-rot", encryption });
    const texts = h3.list("proj").map((m) => m.text);
    assert.ok(texts.includes("早期机密"), "rotate 后旧历史应仍可解密读回");
    assert.ok(texts.includes("轮换后"), "新历史可读");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history.recall 标记 recalled:true 并持久化；append 与该 recalled 合并", () => {
  const dir = mkdtempSync(join(tmpdir(), "hist-recall-"));
  try {
    const h = createHistory({ dataDir: dir, nodeId: "n1", encryption: {} });
    const msg = { id: "m:1", type: "chat", clientId: "c1", nick: "a", text: "hi", ts: 1000, channel: "general" };
    assert.equal(h.append(msg), true);
    h.recall("m:1", "general");
    const listed = h.list("general");
    assert.equal(listed[0].recalled, true, "list 带 recalled");

    h.recall("m:2", "general");
    assert.equal(h.append({ id: "m:2", type: "chat", clientId: "c2", nick: "b", text: "late", ts: 2000, channel: "general" }), false, "晚到消息并入既有 tombstone 视为重复");
    assert.equal(h.list("general").find((mm) => mm.id === "m:2").recalled, true, "晚到消息被标记 recalled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});