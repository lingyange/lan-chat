// src/filetransfer.js
export const PART_SIZE = 65536;

export function sliceFile(buffer) {
  const chunks = [];
  for (let i = 0; i < buffer.length; i += PART_SIZE) {
    chunks.push(buffer.subarray(i, Math.min(i + PART_SIZE, buffer.length)));
  }
  return { chunks, count: chunks.length };
}

// chunks: Buffer[]，按数组顺序拼接（索引已排序即可）
export function reassemble(chunks) {
  return Buffer.concat(chunks);
}

export function trackTransfer({ fileId, totalChunks }) {
  const have = new Set();
  return {
    fileId,
    add(idx) {
      if (Number.isInteger(idx) && idx >= 0 && idx < totalChunks) have.add(idx);
    },
    remove(idx) { have.delete(idx); },
    received() { return have.size; },
    missing() {
      const miss = [];
      for (let i = 0; i < totalChunks; i++) if (!have.has(i)) miss.push(i);
      return miss;
    },
    complete() { return totalChunks > 0 && have.size === totalChunks; },
  };
}
