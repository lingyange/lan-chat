import test from "node:test";
import assert from "node:assert/strict";
import "../public/db.js";
const { create: createStore } = globalThis.OfflineStore;

test("store.markRecalled：按 [channel,id] 打 recalled 标记；getMessage 返回合并结果", async () => {
  const store = createStore(); // 无 IndexedDB 时回退内存后端
  await store.upsertMessage({ id: "m:1", channel: "general", type: "chat", text: "hi", ts: 1, clientId: "c1" });
  await store.markRecalled("general", "m:1");
  const got = await store.getMessage("general", "m:1");
  assert.equal(got && got.recalled, true, "markRecalled 置 recalled");
});

test("store.markRecalled：对未落库的 id 创建孤立 tombstone（对齐 history.recall）", async () => {
  const store = createStore();
  const ret = await store.markRecalled("general", "no-such-id");
  assert.equal(ret && ret.recalled, true, "未落库时返回所建 tombstone 并标记 recalled");
  const got = await store.getMessage("general", "no-such-id");
  assert.equal(got && got.recalled, true, "getMessage 读到 tombstone");
});

test("store 乱序回归：先 markRecalled（未落库建 tombstone）后 upsertMessage，晚到 chat 不覆盖 recalled", async () => {
  const store = createStore();
  await store.markRecalled("general", "m:late"); // 撤回先到：消息未落库，创建 tombstone
  await store.upsertMessage({ id: "m:late", channel: "general", type: "chat", text: "晚到的原文", ts: 2, clientId: "c2" });
  const got = await store.getMessage("general", "m:late");
  assert.equal(got && got.recalled, true, "晚到的 chat 合并保留 recalled，不覆盖为原文");
});