// src/filetransfer.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { sliceFile, reassemble, trackTransfer } from "./filetransfer.js";

test("sliceFile 默认 64KB 切分，往返字节一致", () => {
  const buf = Buffer.alloc(200 * 1024 + 1, 7); // 200KB+1 强制多片
  const { chunks, count } = sliceFile(buf);
  assert.equal(count, Math.ceil(buf.length / 65536));
  const joined = reassemble(chunks);
  assert.ok(joined.equals(buf));
});

test("sliceFile 空文件返回 0 片", () => {
  const { chunks, count } = sliceFile(Buffer.alloc(0));
  assert.equal(count, 0);
  assert.equal(chunks.length, 0);
});

test("sliceFile 恰好整片边界", () => {
  const buf = Buffer.alloc(3 * 65536, 1);
  const { count } = sliceFile(buf);
  assert.equal(count, 3);
});

test("reassemble 严格按传入顺序拼接", () => {
  const a = Buffer.from("abc");
  const b = Buffer.from("def");
  assert.equal(reassemble([a, b]).toString(), "abcdef");
  assert.equal(reassemble([b, a]).toString(), "defabc");
});

test("trackTransfer 检测缺片", () => {
  const t = trackTransfer({ fileId: "f1", totalChunks: 3 });
  assert.equal(t.received(), 0);
  assert.deepEqual(t.missing(), [0, 1, 2]);
  t.add(0);
  t.add(2);
  assert.deepEqual(t.missing(), [1]);
  assert.equal(t.complete(), false);
  t.add(1);
  assert.equal(t.complete(), true);
});

test("trackTransfer 忽略越界/非法索引且幂等去重", () => {
  const t = trackTransfer({ fileId: "f1", totalChunks: 3 });
  t.add(-1);
  t.add(3);
  t.add(NaN);
  t.add(1.5);
  assert.equal(t.received(), 0);
  assert.deepEqual(t.missing(), [0, 1, 2]);
  t.add(0);
  t.add(0);
  assert.equal(t.received(), 1);
  assert.deepEqual(t.missing(), [1, 2]);
});