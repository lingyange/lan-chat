import test from "node:test";
import assert from "node:assert/strict";
import "../public/offline.js";
const { makeLocalId, mergeIncoming, indexOutboundMsgs } = globalThis.OfflineUtil;

test("makeLocalId 结构与页面内递增", () => {
  const a = makeLocalId("proj", "c1");
  const b = makeLocalId("proj", "c1");
  assert.match(a, /^c:proj:c1:/);
  assert.notEqual(a, b);
  const seqA = +a.split(":")[4];
  const c = makeLocalId("proj", "c1");
  assert.ok(+c.split(":")[4] > seqA);
});
test("mergeIncoming 按 id 判重，isNew 与 index 正确", () => {
  const list = [{ id: "a" }, { id: "b" }];
  assert.equal(mergeIncoming(list, { id: "b" }).isNew, false);
  const r = mergeIncoming(list, { id: "c" });
  assert.equal(r.isNew, true);
  assert.equal(r.index, 2);
});
test("indexOutboundMsgs 按 created 稳定先入先出", () => {
  const o = [{ id: "o1", created: 1 }, { id: "o2", created: 1 }, { id: "o3", created: 2 }];
  const ids = indexOutboundMsgs(o).map((x) => x.id);
  assert.deepEqual(ids, ["o1", "o2", "o3"]);
});