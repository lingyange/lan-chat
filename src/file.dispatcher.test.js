// src/file.dispatcher.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { createFileDispatcher } from "./file.dispatcher.js";

function metaOf(over = {}) {
  return { fileId: "f1", name: "a.bin", mime: "application/octet-stream", size: 3 * 65536, chunks: 3, ...over };
}
const CH = { id: "file:x:0", src: "c-9", fileId: "f1", idx: 0, payload: Buffer.alloc(65536, 9).toString("base64") };

test("100 sequential transfers release active slots", () => {
  let count = 0;
  const d = createFileDispatcher({ readyCb: () => count++ });
  for (let i = 0; i < 100; i++) {
    const fileId = `file-${i}`;
    d.meta(metaOf({ fileId, size: 1, chunks: 1 }));
    d.part("a", fileId, 0, "YQ==");
    d.part("a", fileId, 0, "YQ==");
  }
  assert.equal(count, 100);
  assert.equal(d.contains("file-0"), false);
});

test("收齐全部分片触发 ready，缓冲字节正确", () => {
  const ready = [];
  const d = createFileDispatcher({ readyCb: (meta, buf) => ready.push({ meta, buf }) });
  d.meta(metaOf());
  for (let i = 0; i < 3; i++) d.part("c-9", "f1", i, Buffer.alloc(65536, 9).toString("base64"));
  assert.equal(ready.length, 1);
  assert.equal(ready[0].meta.fileId, "f1");
  assert.equal(ready[0].buf.length, 3 * 65536);
});

test("缺片时 pollMissing 回调 missing，且不去重自已已有", () => {
  const missing = [];
  const d = createFileDispatcher({ missingCb: (evt) => missing.push(evt) });
  d.meta(metaOf());
  d.part("c-9", "f1", 0, Buffer.alloc(65536, 1).toString("base64"));
  d.pollMissing();
  d.pollMissing(); // 多次 poll 不应重复回调（已标记请求）
  assert.equal(missing.length, 1);
  assert.deepEqual(missing[0].missing, [1, 2]);
});

test('continuous progress defers missing requests until the first idle interval', () => {
  const requests = [];
  const d = createFileDispatcher({ missingCb: e => requests.push(e.missing) });
  d.meta(metaOf({ chunks: 8 }));
  for (let i = 0; i < 7; i++) {
    d.part('', 'f1', i, 'YQ==');
    d.pollMissing();
  }
  assert.equal(requests.length, 0);
  d.pollMissing();
  d.pollMissing();
  assert.deepEqual(requests, [[7]]);
});

test('slow progress renews missing requests only for new valid parts', () => {
  const requests = [], failed = [], ready = [];
  const d = createFileDispatcher({ missingCb: e => requests.push(e.missing), failCb: e => failed.push(e), readyCb: (_, b) => ready.push(b.toString()) });
  d.meta(metaOf());
  for (let i = 0; i < 3; i++) {
    for (let n = 0; n < 3; n++) d.pollMissing();
    d.part('', 'f1', i, 'YQ==');
  }
  assert.deepEqual(failed, []);
  assert.deepEqual(ready, ['aaa']);
  assert.deepEqual(requests, [[0, 1, 2], [1, 2], [2]]);
  d.meta(metaOf());
  d.part('', 'f1', 0, 'YQ==');
  for (let n = 0; n < 4; n++) {
    d.part('', 'f1', 0, 'YQ==');
    d.part('', 'f1', 10 + n, 'YQ==');
    d.part('', 'f1', 1, '!!!');
    d.part('', 'f1', 1, 'Y!Q==');
    d.pollMissing();
  }
  assert.deepEqual(requests.at(-1), [1, 2]);
  assert.equal(failed.length, 1);
});

test("重试超过 3 次触发 failCb", () => {
  const fails = [];
  const d = createFileDispatcher({ missingCb: () => {}, failCb: (e) => fails.push(e) });
  d.meta(metaOf());
  for (let i = 0; i < 4; i++) d.pollMissing();
  assert.equal(fails.length, 1);
  assert.equal(fails[0].reason, "retries exhausted");
});

test("cancel 清除该文件的组装状态，后续分片不再触发 ready", () => {
  const ready = [];
  const d = createFileDispatcher({ readyCb: (meta, buf) => ready.push({ meta, buf }) });
  d.meta(metaOf());
  d.cancel("f1");
  d.part("c-9", "f1", 0, Buffer.alloc(65536, 1).toString("base64"));
  d.part("c-9", "f1", 1, Buffer.alloc(65536, 2).toString("base64"));
  d.part("c-9", "f1", 2, Buffer.alloc(65536, 3).toString("base64"));
  assert.equal(ready.length, 0);
  assert.equal(d.contains("f1"), false);
});

test("超大/非法 chunks 的 meta 被拒绝，不分配数组也不触发 ready（防 OOM 崩溃）", () => {
  const ready = [];
  const d = createFileDispatcher({ readyCb: (meta, buf) => ready.push({ meta, buf }) });
  d.meta(metaOf({ chunks: 2 ** 31, size: 2 ** 31 * 65536 }));
  d.meta(metaOf({ chunks: 0 }));
  d.meta(metaOf({ chunks: -1 }));
  d.meta(metaOf({ chunks: 8193 }));
  for (let i = 0; i < 1; i++) d.part("c-9", "f1", i, Buffer.alloc(1, 1).toString("base64"));
  assert.equal(ready.length, 0);
  assert.equal(d.contains("f1"), false);
  const ok = [];
  const okd = createFileDispatcher({ readyCb: (m, buf) => ok.push({ m, buf }) });
  okd.meta(metaOf());
  for (let i = 0; i < 3; i++) okd.part("c-9", "f1", i, Buffer.alloc(65536, i).toString("base64"));
  assert.equal(ok.length, 1);
});

test("超大/非法分片 payload 与超限在途文件数被拒绝（防内存/放大 DoS）", () => {
  const ready = [];
  const d = createFileDispatcher({ readyCb: (m, buf) => ready.push({ m, buf }) });
  d.meta(metaOf({ fileId: "f2", chunks: 1, size: 65536 }));
  d.part("c-9", "f2", 0, Buffer.alloc(96 * 1024 + 1, 1).toString("base64"));
  assert.equal(ready.length, 0);
  assert.equal(d.contains("f2"), true);
  d.part("c-9", "f2", 0, Buffer.alloc(65536, 1).toString("base64"));
  assert.equal(ready.length, 1);
  const caps = [];
  const dc = createFileDispatcher({ readyCb: (m, buf) => caps.push({ m, buf }) });
  for (let i = 0; i < 33; i++) dc.meta(metaOf({ fileId: "cap" + i, size: 65536 }));
  assert.equal(dc.contains("cap0"), true);
  assert.equal(dc.contains("cap32"), false);
});
