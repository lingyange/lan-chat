import test from "node:test";
import assert from "node:assert/strict";

// 与 public/client.js renderChannelFromStore 相同的稳定时间排序：
// 先按 ts 升序，ts 相同用 id 兜底，避免 IndexedDB keyPath 字典序打乱聊天记录时间序。
function byTime(a, b) {
  return ((a.ts || 0) - (b.ts || 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
function sortMessagesByTime(list) { return [...list].sort(byTime); }

// makeId 的 id 形如 `c-<node>:<seq>:<hex>`，seq 递增但字符串字典序下 `:10:` < `:2:`。
// 复制该 id 生成格式以体现 IndexedDB 主键排序的字典序陷阱。
function makeIdLike(node, seq) { return `${node}:${seq}:aa0b`; }

test("排序修复：IndexedDB 字典序(seq 10<2)输入经 byTime 后恢复正确时间序", () => {
  // 模拟时间戳与 seq 同步递增的 12 条真实消息
  const msgs = [];
  for (let seq = 1; seq <= 12; seq++) {
    msgs.push({ id: makeIdLike("c-3000", seq), ts: 1000 * seq, text: "m" + seq });
  }
  // IndexedDB keyPath [channel,id] 字典序：将 id 序列打乱为 10,11,12,1,2,...（引擎实际返回顺序）
  const indexedDbOrder = [...msgs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  assert.deepEqual(indexedDbOrder.map((m) => Number(m.id.split(":")[1])).slice(0, 3), [10, 11, 12],
    "前置场景：字典序把 seq 10-12 排到最前（复现 bug）");
  // 修复后按 ts 排序 → 恢复时间序
  const fixed = sortMessagesByTime(indexedDbOrder);
  assert.deepEqual(fixed.map((m) => Number(m.id.split(":")[1])), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    "按 ts 排序后 seq 恢复 1..12 递增");
});

test("排序稳定：ts 相同时用 id 兜底，不破坏同刻消息的稳定次序", () => {
  const msgs = [
    { id: "n:b:...", ts: 5, text: "x" },
    { id: "n:a:...", ts: 5, text: "y" },
    { id: "n:c:...", ts: 3, text: "z" },
  ];
  const sorted = sortMessagesByTime(msgs);
  assert.deepEqual(sorted.map((m) => m.id), ["n:c:...", "n:a:...", "n:b:..."]);
});

test("排序容错：缺失/非法 ts 视为 0 排到最早，不因乱 ts 崩坏", () => {
  const msgs = [
    { id: "n:1:", text: "no-ts" },
    { id: "n:2:", ts: 10, text: "t10" },
    { id: "n:3:", ts: 2, text: "t2" },
  ];
  const sorted = sortMessagesByTime(msgs);
  assert.deepEqual(sorted.map((m) => m.text), ["no-ts", "t2", "t10"]);
});