import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, readdirSync, statSync, lstatSync, linkSync, renameSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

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
  // 索引和已核实的坏块用 rename 替换，绝不原地截断共享 inode。
  function publish(path, data, aad, replace = false) {
    if (enc && aad) {
      const p = enc.encryptBuffer(data, aad);
      data = Buffer.concat([MAGIC, Buffer.from(p.iv + "\n" + p.authTag + "\n"), Buffer.from(p.data, "base64")]);
    }
    const tmp = join(dir, ".tmp-" + randomUUID());
    try {
      writeFileSync(tmp, data, { flag: "wx" });
      if (replace) return renameSync(tmp, path);
      linkSync(tmp, path);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
    try { unlinkSync(tmp); } catch {}
  }
  function readEnc(path, aad, plainHash) {
    const raw = readFileSync(path);
    if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) return raw;
    // 合法明文也可能以完整信封头开头。只凭已知明文摘要识别，不在解密失败后回退。
    if (plainHash && sha256(raw) === plainHash) return raw;
    if (!enc) throw new Error("Encrypted file requires a key");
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
  function partPath(fileId, idx) { return cachePath(fileId + ".part-" + idx); }
  function indexPath(fileId) { return cachePath(fileId + ".parts.json"); }
  function cachePath(name) {
    // A completed file can share a name with another transfer's index or view.
    try {
      return lstatSync(metaPath(name), { throwIfNoEntry: false }) ? null : join(dir, name);
    } catch { return null; }
  }

  function getOrPutBlock(hash, buffer) {
    const p = blobPath(hash);
    try {
      if (existsSync(p)) {
        if (readEnc(p, "blob:" + hash, hash).equals(buffer)) return p;
        if (sha256(buffer) !== hash) return null;
        publish(p, buffer, "blob:" + hash, true);
        return p;
      }
      mkdirSync(blobDir, { recursive: true });
      publish(p, buffer, "blob:" + hash);
      return p;
    } catch { return null; }
  }
  function loadPart(fileId, idx, hash) {
    const view = partPath(fileId, idx);
    if (!view) return null;
    try { return readEnc(view, hash ? "blob:" + hash : "part:" + fileId + ":" + idx, hash); }
    catch (err) {
      if (err.code === "ENOENT") return null;
      throw err; // 认证失败或 I/O 错误不能当作已确认的坏块。
    }
  }
  function readMeta(fileId) {
    try {
      const meta = JSON.parse(readFileSync(metaPath(fileId), "utf8"));
      return meta && typeof meta === "object" && !Array.isArray(meta) && (meta.fileId === undefined || meta.fileId === fileId) ? meta : null;
    }
    catch { return null; }
  }
  function read(fileId) {
    if (!existsSync(dataPath(fileId))) return null;
    const meta = readMeta(fileId);
    if (!meta) return null;
    try {
      const buffer = readEnc(dataPath(fileId), "file:" + fileId, meta.hash);
      if (meta.size !== undefined && meta.size !== buffer.length) return null;
      if (meta.hash !== undefined && sha256(buffer) !== meta.hash) return null;
      return { buffer, meta };
    } catch { return null; }
  }

  return {
    dir,
    save(fileId, buffer, meta) {
      try {
        mkdirSync(dir, { recursive: true });
        if (existsSync(dataPath(fileId))) return false;
        publish(metaPath(fileId), JSON.stringify({ ...meta, fileId, size: buffer.length, hash: sha256(buffer), storedAt: Date.now() }));
        try { publish(dataPath(fileId), buffer, "file:" + fileId); }
        catch { unlinkSync(metaPath(fileId)); return false; }
        return true;
      } catch { return false; }
    },
    has(fileId) { return read(fileId) !== null; },
    read,
    readMeta,
    pendingHistory(nodeId) {
      let names;
      try { names = new Set(readdirSync(dir)); } catch { return []; }
      const ids = [];
      for (const name of names) {
        if (!name.endsWith('.meta.json') || names.has(name + '.meta.json')) continue;
        const id = name.slice(0, -'.meta.json'.length);
        if (names.has(id) && readMeta(id)?.pendingHistory === nodeId) ids.push(id);
      }
      return ids;
    },
    finishHistory(fileId) {
      const meta = readMeta(fileId);
      if (!meta?.pendingHistory || !cachePath(fileId + '.meta.json')) return;
      delete meta.pendingHistory;
      publish(metaPath(fileId), JSON.stringify(meta), null, true);
    },
    stat(fileId) { return existsSync(dataPath(fileId)) ? statSync(dataPath(fileId)) : null; },
    saveIndex(fileId, idx) {
      try {
        mkdirSync(dir, { recursive: true });
        const path = indexPath(fileId);
        if (!path) return false;
        publish(path, JSON.stringify(idx), null, true);
        return true;
      } catch { return false; }
    },
    readIndex(fileId) {
      const path = indexPath(fileId);
      if (!path) return null;
      try { return JSON.parse(readFileSync(path, "utf8")); }
      catch { return null; }
    },
    removeIndex(fileId) {
      const path = indexPath(fileId);
      if (!path) return;
      let idx = null;
      try { idx = JSON.parse(readFileSync(path, "utf8")); } catch {}
      // 索引仍在时，必须保留它引用的分片。
      try { unlinkSync(path); } catch { return; }
      for (const e of normalizeReceived(idx)) {
        const view = partPath(fileId, e.idx);
        if (view) { try { unlinkSync(view); } catch {} }
      }
    },
    hasIndex(fileId) {
      const path = indexPath(fileId);
      return !!path && existsSync(path);
    },
    savePart(fileId, idx, buffer, hash, repair = false) {
      if (!buffer?.length) return false;
      const view = partPath(fileId, idx);
      if (!view) return false;
      const aad = hash ? "blob:" + hash : "part:" + fileId + ":" + idx;
      try {
        if (existsSync(view)) {
          if (readEnc(view, aad, hash).equals(buffer)) return true;
          if (!repair || sha256(buffer) !== hash) return false;
          const blob = getOrPutBlock(hash, buffer);
          if (!blob) return false;
          const tmp = join(dir, ".tmp-" + randomUUID());
          linkSync(blob, tmp);
          try { renameSync(tmp, view); }
          catch (err) { unlinkSync(tmp); throw err; }
          return true;
        }
        if (hash) {
          const blob = getOrPutBlock(hash, buffer);
          if (!blob) return false;
          linkSync(blob, view);
        } else publish(view, buffer, aad);
        return true;
      } catch { return false; }
    },
    loadPart,
    readPart(fileId, idx, hash) {
      try { return loadPart(fileId, idx, hash); } catch { return null; }
    },
    cleanup(now, isActive = () => false, onExpireIndex, onExpireFiles) {
      const removed = [];
      const pending = new Map();
      let names;
      try {
        if (!lstatSync(dir).isDirectory()) return removed;
        names = new Set(readdirSync(dir));
      } catch { return removed; }
      const live = new Set();
      const hashes = new Set();
      const expired = new Set();
      let scanComplete = true;
      // Hard links share mtime. Only the index dates a transfer, not its views.
      for (const f of names) {
        if (!f.endsWith(".parts.json") || names.has(f + ".meta.json")) continue;
        const id = f.slice(0, -".parts.json".length);
        const path = join(dir, f);
        try {
          const st = lstatSync(path);
          if (!st.isFile()) { live.add(id); scanComplete = false; continue; }
          if (now - st.mtimeMs > ttlMs && !isActive(id)) {
            unlinkSync(path);
            expired.add(id);
            onExpireIndex?.(id);
            continue;
          }
        } catch { live.add(id); scanComplete = false; continue; }
        live.add(id);
        try {
          const index = JSON.parse(readFileSync(path, "utf8"));
          if (!Array.isArray(index?.received)) { scanComplete = false; continue; }
          for (const e of normalizeReceived(index)) if (e.hash) hashes.add(e.hash);
          for (const hash of Object.values(index.missingHashes || {})) hashes.add(hash);
        } catch { scanComplete = false; }
      }
      for (const f of names) {
        const body = names.has(f + ".meta.json");
        const part = !body && /^(.*)\.part-\d+$/.exec(f);
        if (part && live.has(part[1])) continue;
        const orphanMeta = f.endsWith(".meta.json") && !names.has(f.slice(0, -".meta.json".length));
        if (!body && !part && !orphanMeta && !/^\.tmp-[a-f0-9-]{36}$/.test(f)) continue;
        const path = join(dir, f);
        try {
          const st = lstatSync(path);
          // 只重试明确标记的清理任务，普通孤立元数据不能作为删历史的依据。
          if (onExpireFiles && orphanMeta && !body && st.isFile()) {
            const id = f.slice(0, -'.meta.json'.length);
            const meta = readMeta(id);
            if (!meta) continue;
            if (meta.gcPending === true) { pending.set(id, meta); continue; }
          }
          const stale = now - st.mtimeMs > ttlMs || (part && expired.has(part[1]));
          if (!st.isFile() || !stale) continue;
          if (body && onExpireFiles) {
            const meta = readMeta(f);
            if (!meta || names.has(f + '.meta.json.meta.json')) continue;
            // 正文删除前持久化意图，删除失败时不能提前移除历史。
            if (!meta.gcPending) publish(metaPath(f), JSON.stringify({ ...meta, gcPending: true }), null, true);
            unlinkSync(path);
            removed.push(f);
            pending.set(f, meta);
            continue;
          }
          unlinkSync(path);
          if (body) {
            removed.push(f);
            unlinkSync(metaPath(f));
          }
        } catch { /* Continue with independent entries. */ }
      }
      if (pending.size && onExpireFiles(pending)) {
        for (const id of pending.keys()) {
          try { unlinkSync(metaPath(id)); } catch { /* 下轮幂等重试 */ }
        }
      }
      // A missing view may leave the indexed blob as the only surviving copy.
      if (!scanComplete) return removed;
      let blobs;
      try {
        if (!lstatSync(blobDir).isDirectory()) return removed;
        blobs = readdirSync(blobDir);
      } catch { return removed; }
      for (const hash of blobs) {
        if (!/^[a-f0-9]{64}$/.test(hash) || hashes.has(hash)) continue;
        try {
          const path = blobPath(hash);
          const st = lstatSync(path);
          if (st.isFile() && st.nlink === 1 && now - st.mtimeMs > ttlMs) unlinkSync(path);
        } catch { /* Retry on the next sweep. */ }
      }
      return removed;
    },
    getOrPutBlock,
    dir,
    blobDir,
  };
}
