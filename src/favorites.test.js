import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFavorites } from "./favorites.js";

test("add 去重并持久化，重启后仍可读，remove 移除", () => {
  const dir = mkdtempSync(join(tmpdir(), "fav-"));
  try {
    const f1 = createFavorites({ dataDir: dir, nodeId: "c-3000" });
    assert.equal(f1.add({ id: "a:1", nick: "n", text: "hi", ts: 1 }), true);
    assert.equal(f1.add({ id: "a:1", nick: "n", text: "dup", ts: 1 }), false, "同 id 去重");
    assert.equal(f1.add({}) , false, "缺少 id 拒绝");

    const f2 = createFavorites({ dataDir: dir, nodeId: "c-3000" });
    const list = f2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, "a:1");
    assert.equal(list[0].text, "hi");

    assert.equal(f2.remove("a:1"), true);
    assert.equal(f2.remove("missing"), false);
    assert.equal(f2.list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});