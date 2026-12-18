import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, readdirSync, statSync, linkSync } from "node:fs";
import { join } from "node:path";

// 索引条目归一化：兼容旧格式 {received:[int]} 与新格式 {received:[{idx,hash}]}。
// 返回 { idx, hash } 数组；旧格式数字条目的 hash 为 null（无法校验，信任旧数据）。
export function normalizeReceived(idx) {
  const rec = Array.isArray(idx && idx.received) ? idx.received : [];
  const out = [];
  for (const e of rec) {
    if (typeof e === "number" && Number.isInteger(e) && e >= 0) out.push({ idx: e, hash: null });
    else if (e && Number.isInteger(e.idx) && e.idx >= 0) out.push({ idx: e.idx, hash: typeof e.hash === "string" ? e.hash : null });
  }
  out.sort((a, b) => a.idx - b.idx);
  return out;
}

export function receivedSet(idx) {
  return new Set(normalizeReceived(idx).map((e) => e.idx));
}

export function createFileStore({ dataDir, ttlMs, enc }) {
  const dir = join(dataDir, "files");
  const blobDir = join(dir, "blobs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(blobDir, { recursive: true });

  // V3：落盘文件加密开关。enc = { encryptBuffer(buf, aad)->{iv,authTag,data}, decryptBuffer(packet, aad)->Buffer }。
  // 未提供 enc（无主钥口令）时保持明文落盘（向后兼容）。
  const MAGIC = Buffer.from("ENC1\n", "utf8");
  function writeEnc(path, plainBuf, aad) {
    if (!enc) { writeFileSync(path, plainBuf); return; }
    const p = enc.encryptBuffer(plainBuf, aad);
    const head = Buffer.concat([MAGIC, Buffer.from(p.iv + "\n", "utf8"), Buffer.from(p.authTag + "\n", "utf8")]);
    writeFileSync(path, Buffer.concat([head, Buffer.from(p.data, "base64")]));
  }
  function readEnc(path, aad) {
    const raw = readFileSync(path);
    if (!enc || raw.length <= MAGIC.length || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
      return raw; // 无加密或旧明文文件 → 原样返回（向后兼容）
    }
    // 信封头顺序：MAGIC "ENC1\n"、一行 iv(base64)、一行 authTag(base64)，其后为原始密文字节。
    const s1 = MAGIC.length;
    const e1 = raw.indexOf(0x0a, s1) + 1;
    const e2 = raw.indexOf(0x0a, e1) + 1;
    const iv = raw.subarray(s1, e1 - 1).toString("utf8");
    const authTag = raw.subarray(e1, e2 - 1).toString("utf8");
    const cipher = raw.subarray(e2);
    return enc.decryptBuffer({ iv, authTag, data: cipher.toString("base64") }, aad);
  }

  function metaPath(fileId) { return join(dir, fileId + ".meta.json"); }
  function dataPath(fileId) { return join(dir, fileId); }
  function blobPath(hash) { return join(blobDir, hash); }
  function partPath(fileId, idx) { return join(dir, fileId + ".part-" + idx); }

  function getOrPutBlock(hash, buffer) {
    const p = blobPath(hash);
    if (existsSync(p)) return p;
    try {
      mkdirSync(blobDir, { recursive: true });
      writeEnc(p, buffer, "blob:" + hash); // V3：blob 落盘加密，AAD 绑定内容 hash
    } catch (e) { /* 写入失败(如磁盘满/权限)：不阻断上层，由上层自行决定重试或丢弃 */ }
    return p;
  }
  function readMeta(fileId) {
    try { return JSON.parse(readFileSync(metaPath(fileId), "utf8")); }
    catch { return null; }
  }

  return {
    dir,
    save(fileId, buffer, meta) {
      try {
        mkdirSync(dir, { recursive: true });
        writeEnc(dataPath(fileId), buffer, "file:" + fileId); // V3：整文件落盘加密，AAD 绑定 fileId
        writeFileSync(metaPath(fileId), JSON.stringify({ ...meta, fileId, storedAt: Date.now() }));
      } catch (e) { /* 落盘失败不抛给上层，避免外部数据单帧导致节点崩溃 */ }
    },
    has(fileId) { return existsSync(dataPath(fileId)); },
    read(fileId) {
      if (!existsSync(dataPath(fileId))) return null;
      try { return { buffer: readEnc(dataPath(fileId), "file:" + fileId), meta: readMeta(fileId) }; }
      catch { return null; } // 解密失败（密钥不符/损坏）视为不可读
    },
    readMeta,
    stat(fileId) { return existsSync(dataPath(fileId)) ? statSync(dataPath(fileId)) : null; },
    saveIndex(fileId, idx) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, fileId + ".parts.json"), JSON.stringify(idx));
      } catch (e) { /* 索引写入失败不抛给上层 */ }
    },
    readIndex(fileId) {
      try { return JSON.parse(readFileSync(join(dir, fileId + ".parts.json"), "utf8")); }
      catch { return null; }
    },
    removeIndex(fileId) {
      let idx = null;
      try { idx = JSON.parse(readFileSync(join(dir, fileId + ".parts.json"), "utf8")); } catch {}
      try { unlinkSync(join(dir, fileId + ".parts.json")); } catch {}
      for (const e of normalizeReceived(idx)) { try { unlinkSync(join(dir, fileId + ".part-" + e.idx)); } catch {} }
    },
    hasIndex(fileId) { return existsSync(join(dir, fileId + ".parts.json")); },
    savePart(fileId, idx, buffer, hash) {
      if (!buffer.length) return;
      if (typeof hash === "string" && hash.length) {
        getOrPutBlock(hash, buffer);
        try {
          const view = partPath(fileId, idx);
          if (!existsSync(view)) linkSync(blobPath(hash), view);
        } catch (e) { /* 硬链接失败（目标已存在/路径异常等）不抛给上层，交给拉取侧重试 */ }
      } else {
        // 无 hash 的直写分块：V3 落盘加密（AAD 绑定 fileId:idx），旧明文分块也能被 readEnc 兼容读回
        try { writeEnc(partPath(fileId, idx), buffer, "part:" + fileId + ":" + idx); } catch (e) {}
      }
    },
    readPart(fileId, idx, hash) {
      const p = partPath(fileId, idx);
      if (!existsSync(p)) return null;
      try {
        // 带 hash 的分块是「加密 blob」的硬链接，须用 blob 的 AAD=blob:<hash> 解密；
        // 否则按直写分块 part:fileId:idx 解；旧明文文件由 readEnc 原样返回。
        return readEnc(p, hash ? "blob:" + hash : "part:" + fileId + ":" + idx);
      } catch { return null; }
    },
    cleanup(now) {
      const removed = [];
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".meta.json")) continue;
        const p = join(dir, f);
        let st;
        try { st = statSync(p); } catch { continue; }
        if (st.isDirectory()) continue;
        if (now - st.mtimeMs > ttlMs) {
          unlinkSync(p);
          try { unlinkSync(metaPath(f)); } catch {}
          removed.push(f);
        }
      }
      return removed;
    },
    getOrPutBlock,
    dir,
    blobDir,
  };
}