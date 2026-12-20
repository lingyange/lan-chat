// src/file.dispatcher.js
import { trackTransfer } from "./filetransfer.js";

const RETRY_LIMIT = 3;
const MAX_CHUNKS = 8192;
const MAX_ACTIVE = 32;
const MAX_PART_PAYLOAD = 96 * 1024; // base64 分片 payload 上限（PART_SIZE=65536 的 base64 ≈ 87.4KB）

// Buffer.from 会跳过非法字符，不能仅凭解码结果非空判定有效进展。
export function validPartPayload(payload) {
  return typeof payload === 'string' && payload.length <= MAX_PART_PAYLOAD &&
    payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload);
}

export function createFileDispatcher({ readyCb, missingCb, failCb }) {
  const metas = new Map();      // fileId -> meta
  const parts = new Map();      // fileId -> Buffer[]
  const trackers = new Map();   // fileId -> tracker
  const reqCount = new Map();   // fileId -> 连续无进展的轮询次数

  function meta(m) {
    if (!Number.isInteger(m.chunks) || m.chunks <= 0 || m.chunks > MAX_CHUNKS) return;
    if (metas.has(m.fileId)) return;
    if (metas.size >= MAX_ACTIVE) return; // 在途文件数上限，防多文件并发预分配撑爆内存
    metas.set(m.fileId, m);
    parts.set(m.fileId, new Array(m.chunks).fill(null));
    trackers.set(m.fileId, trackTransfer({ fileId: m.fileId, totalChunks: m.chunks }));
    reqCount.set(m.fileId, 0);
  }
  function part(src, fileId, idx, payload) {
    if (!trackers.has(fileId)) return;
    if (!validPartPayload(payload)) return;
    const t = trackers.get(fileId);
    const slot = parts.get(fileId);
    if (!Number.isInteger(idx) || idx < 0 || idx >= slot.length || slot[idx] != null) return;
    slot[idx] = Buffer.from(payload, "base64");
    t.add(idx);
    reqCount.set(fileId, 0);
    if (t.complete()) {
      const m = metas.get(fileId);
      const buf = Buffer.concat(slot);
      cancel(fileId);
      if (readyCb) readyCb(m, buf, slot.map(b => b.length));
    }
  }
  function pollMissing() {
    for (const [fileId, t] of trackers) {
      if (t.complete()) continue;
      const n = (reqCount.get(fileId) || 0) + 1;
      reqCount.set(fileId, n);
      if (n > RETRY_LIMIT) {
        if (failCb) failCb({ fileId, reason: "retries exhausted" });
        cancel(fileId);
        continue;
      }
      // 两次轮询之间没有新片才广播一次，避免追着在途分片重复请求。
      if (n === 2 && missingCb) missingCb({ fileId, missing: t.missing() });
    }
  }
  function contains(fileId) { return metas.has(fileId); }
  function cancel(fileId) {
    metas.delete(fileId); parts.delete(fileId); trackers.delete(fileId); reqCount.delete(fileId);
  }

  return { meta, part, pollMissing, contains, cancel,
    getPart: (fileId, idx) => parts.get(fileId)?.[idx],
    discard(fileId, idx) {
      if (!parts.get(fileId)?.[idx]) return;
      parts.get(fileId)[idx] = null;
      trackers.get(fileId).remove(idx);
    },
  };
}
