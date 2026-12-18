// src/file.dispatcher.js
import { trackTransfer } from "./filetransfer.js";

const RETRY_LIMIT = 3;
const MAX_CHUNKS = 8192;
const MAX_ACTIVE = 32;
const MAX_PART_PAYLOAD = 96 * 1024; // base64 分片 payload 上限（PART_SIZE=65536 的 base64 ≈ 87.4KB）

export function createFileDispatcher({ readyCb, missingCb, failCb }) {
  const metas = new Map();      // fileId -> meta
  const parts = new Map();      // fileId -> Buffer[]
  const trackers = new Map();   // fileId -> tracker
  const asked = new Map();      // fileId -> boolean（本轮是否已发出 missing 请求）
  const reqCount = new Map();   // fileId -> 累计 pollMissing 缺片次数

  function meta(m) {
    if (!Number.isInteger(m.chunks) || m.chunks <= 0 || m.chunks > MAX_CHUNKS) return;
    if (metas.has(m.fileId)) return;
    if (metas.size >= MAX_ACTIVE) return; // 在途文件数上限，防多文件并发预分配撑爆内存
    metas.set(m.fileId, m);
    parts.set(m.fileId, new Array(m.chunks).fill(null));
    trackers.set(m.fileId, trackTransfer({ fileId: m.fileId, totalChunks: m.chunks }));
    asked.set(m.fileId, false);
    reqCount.set(m.fileId, 0);
  }
  function part(src, fileId, idx, payload) {
    if (!trackers.has(fileId)) return;
    if (typeof payload !== "string" || payload.length === 0 || payload.length > MAX_PART_PAYLOAD) return;
    const t = trackers.get(fileId);
    const slot = parts.get(fileId);
    if (slot[idx] != null) return;
    slot[idx] = Buffer.from(payload, "base64");
    t.add(idx);
    if (t.complete()) {
      const m = metas.get(fileId);
      const buf = Buffer.concat(slot);
      cancel(fileId);
      if (readyCb) readyCb(m, buf);
    }
  }
  function pollMissing() {
    for (const [fileId, t] of trackers) {
      if (t.complete()) continue;
      const misses = t.missing();
      if (misses.length === 0) continue;
      const n = (reqCount.get(fileId) || 0) + 1;
      reqCount.set(fileId, n);
      if (n > RETRY_LIMIT) {
        if (failCb) failCb({ fileId, reason: "retries exhausted" });
        cancel(fileId);
        continue;
      }
      if (!asked.get(fileId)) {
        asked.set(fileId, true);
        if (missingCb) missingCb({ fileId, missing: misses });
      }
    }
  }
  function contains(fileId) { return metas.has(fileId); }
  function cancel(fileId) {
    metas.delete(fileId); parts.delete(fileId); trackers.delete(fileId); asked.delete(fileId); reqCount.delete(fileId);
  }

  return { meta, part, pollMissing, contains, cancel };
}
