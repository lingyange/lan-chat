import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DEFAULT_CHANNEL, normalizeChannel } from "./message.js";
import { encrypt, decrypt } from "./crypto.js";
import { logEvent } from "./diagnostics.js";

export const MAX_RECALL_PROOFS = 8;
export function pendingRecall(row) {
  return row?.recalled && row.text === undefined && !row.fileId && !recallCandidates(row).some(r => r.local);
}
export function recallCandidates(row) {
  return [row.rec, ...(Array.isArray(row.alternates) ? row.alternates.slice(0, MAX_RECALL_PROOFS - 1) : [])].filter(Boolean);
}
export function matchesAuthor(row, rec) {
  return !!row.pub && row.pub === rec.pub && row.clientId === rec.clientId;
}

// 按频道二次加密的历史存储。
// 数据格式 v1：{ v:1, channels: { '<general>': [msg...], '<channel>': {iv,authTag,data} | {v:1,kId,v:{iv,authTag,data}} } }
//   - general 频道默认明文（用户要求）；若为 general 显式配了频道口令，则同样加密。
//   - 其余频道以 AES-256-GCM 整频道加密存储，密钥绑定频道名作 AAD。
//       * encryption.getKey(channel) 返回 Buffer：无版本号存储（主钥 HKDF 派生子钥，仅内存）。
//       * encryption.getKey(channel) 返回 {key, keyId}：带版本号存储（频道口令带外门控，支持轮换，仅内存）。
//   - 加密决定取决于「是否有密钥」：general 无密钥=明文落盘（默认）；non-general 无密钥=仅内存不落盘。
// 兼容 v0 旧文件（扁平数组）：迁移时按频道归类。
function replaceFile(path, contents) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, contents, { mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, path);
  } catch (err) {
    if (err.code !== "EEXIST") rmSync(temp, { force: true });
    throw err;
  }
}

export function createHistory({ dataDir, nodeId, encryption }) {
  const file = join(dataDir, `history-${nodeId}.json`);
  mkdirSync(dataDir, { recursive: true });

  const channels = new Map(); // channel -> Msg[]
  const fileEpochs = new Map(); // 删除频道与失效旧文件发布标记必须共用一次快照替换。
  const persisted = new WeakSet();
  const locked = new Map();
  let snapshot = null;
  const plaintext = new Set();
  let warnedOnce = false;
  const warnOnce = (event) => { if (!warnedOnce) { warnedOnce = true; logEvent(event, {}, "warn"); } };

  function channelKey(channel) {
    // 由 encryption.getKey 统一决定：一般频道带口令即返回密钥；general 默认无密钥（明文），
    // 但若为 general 显式配了频道口令也返回密钥（可加密）。返回 Buffer | {key,keyId} | null。
    if (!encryption || typeof encryption.getKey !== "function") return null;
    return encryption.getKey(channel);
  }

  // 供解密用的候选密钥集合：可能是 Buffer（无版本号主钥子钥）、{key,keyId}（频道口令当前钥）、
  // 或 {key,keyId}[]（频道口令当前+已退休旧钥，S1：rotate 后仍能按 keyId 读回旧历史）。
  function keyOptions(channel) {
    const k = channelKey(channel);
    if (Buffer.isBuffer(k)) return [{ keyId: undefined, key: k }];
    if (k && typeof k === "object" && k.key) {
      // 若 encryption 提供 getKeys（channelLock 新接口），优先返回全部密钥按 keyId 匹配；
      // 否则退回当前单钥。
      if (encryption && typeof encryption.getKeys === "function") {
        const all = encryption.getKeys(channel);
        if (Array.isArray(all) && all.length) return all.map((e) => ({ keyId: e.keyId, key: e.key }));
      }
      return [{ keyId: k.keyId, key: k.key }];
    }
    return k ? [k] : [];
  }

  function decryptWith(keyList, entry, channel) {
    // keyList 为候选密钥数组；AAD 绑定频道名；旧文件未带 AAD，故先按 AAD 解，失败回退无 AAD。
    const tryDecrypt = (keyHandle, aad) => {
      if (!keyHandle || !keyHandle.key) return null;
      if (entry && typeof entry.v === "object" && (entry.v.data !== undefined || entry.v.authTag !== undefined)) {
        // 频道口令 keyed 格式 { ver, kId, v:{iv,authTag,data} }：用 entry.v 解，需 icipher iv/authTag 齐全
        return JSON.parse(decrypt(entry.v, keyHandle.key, aad));
      }
      // 主钥子钥无版本号格式 {iv,authTag,data}（entry 即密文对象）
      return JSON.parse(decrypt(entry, keyHandle.key, aad));
    };
    const candidates = Array.isArray(keyList) && keyList.length ? keyList : (keyList ? [keyList] : []);
    for (const cand of candidates) {
      try { return tryDecrypt(cand, channel); } catch { /* 该钥/该 AAD 失败则换下一个 */ }
    }
    for (const cand of candidates) {
      try { return tryDecrypt(cand, undefined); } catch { /* no-AAD fallback */ }
    }
    return null;
  }

  function put(channel, msg) {
    if (!msg || !msg.id) return;
    const arr = channels.get(channel) || [];
    if (arr.some((m) => m.id === msg.id)) return;
    arr.push(msg);
    channels.set(channel, arr);
  }

  function readSnapshot() {
    try { return readFileSync(file, "utf8"); } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  function load() {
    snapshot = readSnapshot();
    if (snapshot === null) return;
    const invalid = new Error(`Invalid history store: ${file}`);
    let raw;
    try { raw = JSON.parse(snapshot); } catch { throw invalid; }
    const validMessages = msgs => Array.isArray(msgs) && msgs.every(m => m && typeof m.id === "string" && m.id);

    // v0 旧格式：扁平数组
    if (Array.isArray(raw)) {
      if (!validMessages(raw)) throw invalid;
      for (const m of raw) put(normalizeChannel(m), m);
      for (const channel of channels.keys()) plaintext.add(channel);
      return;
    }
    if (raw?.v !== 1 || !raw.channels || typeof raw.channels !== "object" || Array.isArray(raw.channels)) throw invalid;
    if (raw.fileEpochs !== undefined) {
      if (!raw.fileEpochs || typeof raw.fileEpochs !== 'object' || Array.isArray(raw.fileEpochs)) throw invalid;
      for (const [channel, epoch] of Object.entries(raw.fileEpochs)) {
        if (typeof epoch !== 'string' || !epoch) throw invalid;
        fileEpochs.set(channel, epoch);
      }
    }

    for (const channel of Object.keys(raw.channels)) {
      const val = raw.channels[channel];
      if (channel === DEFAULT_CHANNEL && Array.isArray(val)) {
        if (!validMessages(val)) throw invalid;
        plaintext.add(channel);
        for (const m of val) put(channel, m);
        continue;
      }
      const keyed = val?.ver !== undefined || val?.v !== undefined;
      if (keyed && (val.ver !== 1 || !Number.isInteger(val.kId))) throw invalid;
      const packet = keyed ? val.v : val;
      for (const [field, length] of [["iv", 12], ["authTag", 16], ["data", null]]) {
        const text = packet?.[field];
        if (!text || typeof text !== "string") throw invalid;
        const bytes = Buffer.from(text, "base64");
        if ((length && bytes.length !== length) || bytes.toString("base64") !== text) throw invalid;
      }
      const msgs = decryptWith(keyOptions(channel), val, channel);
      if (msgs === null) {
        locked.set(channel, val);
        warnOnce("history-locked");
        continue;
      }
      if (!validMessages(msgs)) throw invalid;
      channels.set(channel, msgs);
    }
  }

  function buildStore(source) {
    const chanObj = Object.create(null);
    for (const [channel, entry] of locked) chanObj[channel] = entry;
    for (const [channel, msgs] of source) {
      if (locked.has(channel)) continue;
      const key = channelKey(channel);
      if (Buffer.isBuffer(key)) {
        chanObj[channel] = encrypt(JSON.stringify(msgs), key, channel);
      } else if (key && typeof key === "object" && key.key) {
        chanObj[channel] = { ver: 1, kId: key.keyId, v: encrypt(JSON.stringify(msgs), key.key, channel) };
      } else if (key != null) {
        throw new Error(`Invalid history key: ${channel}`);
      } else if (channel === DEFAULT_CHANNEL) {
        chanObj[channel] = msgs; // general 无口令：明文落盘（默认）
      } else {
        warnOnce("history-memory-only");
      }
    }
    return { v: 1, channels: chanObj };
  }

  function migrationBackup() {
    // Reconstruct the pre-mutation plaintext, including deleted channels.
    const raw = JSON.parse(snapshot);
    if (!Array.isArray(raw)) {
      const general = buildStore([[DEFAULT_CHANNEL, raw.channels[DEFAULT_CHANNEL]]]);
      raw.channels[DEFAULT_CHANNEL] = general.channels[DEFAULT_CHANNEL];
      return JSON.stringify(raw);
    }
    const previous = new Map();
    for (const msg of raw) {
      const channel = normalizeChannel(msg);
      if (!previous.has(channel)) previous.set(channel, []);
      previous.get(channel).push(msg);
    }
    return JSON.stringify(buildStore(previous));
  }

  let paused = false;
  function persist() {
    let migrating = false;
    for (const channel of plaintext) {
      if (channelKey(channel)) migrating = true;
      else if (channel !== DEFAULT_CHANNEL) {
        warnOnce("history-persist-paused");
        return;
      }
    }
    // A locked snapshot cannot safely replace a known-good backup.
    if (migrating && locked.size) {
      if (!paused) console.warn("[history] 存在无法解密的频道，暂停迁移及全部历史落盘");
      paused = true;
      return;
    }
    const store = buildStore(channels);
    if (fileEpochs.size) store.fileEpochs = Object.fromEntries(fileEpochs);
    const next = JSON.stringify(store);
    if (readSnapshot() !== snapshot) throw new Error(`History changed on disk: ${file}`);
    if (snapshot !== null && !locked.size) {
      replaceFile(file + ".bak", migrating ? migrationBackup() : snapshot);
    }
    replaceFile(file, next);
    snapshot = next;
    for (const [channel, rows] of channels) {
      if (!locked.has(channel) && Object.hasOwn(store.channels, channel)) {
        for (const row of rows) persisted.add(row);
      }
    }
    plaintext.clear();
    if (Array.isArray(store.channels[DEFAULT_CHANNEL])) plaintext.add(DEFAULT_CHANNEL);
    return true;
  }

  function list(channel, start, end) {
    if (!channel) {
      const all = [];
      for (const arr of channels.values()) all.push(...arr);
      return all;
    }
    const norm = normalizeChannel({ channel });
    return (channels.get(norm) || []).slice(start, end);
  }

  function indexById(channel, id) {
    const arr = channels.get(channel) || [];
    for (let i = 0; i < arr.length; i++) if (arr[i] && arr[i].id === id) return i;
    return -1;
  }

  // Apply a validated page in one snapshot. Never mutate objects in the old snapshot.
  function merge(channel, messages, localRecall = false) {
    const previous = channels.get(channel);
    const rows = new Map((previous || []).map(m => [m.id, m]));
    const changed = [];
    for (const m of messages) {
      if (m.channel !== channel) throw new Error('History channel mismatch');
      const old = rows.get(m.id);
      const orphan = old?.recalled && old.text === undefined && !old.fileId;
      let next = m;
      if (m.recalled) {
        const candidates = localRecall ? [{ local: true }] : recallCandidates(m).filter(r =>
          r.clientId && r.pub && r.sig && r.msgId === m.id && r.channel === channel && !r.local);
        if (old && !orphan) {
          if (old.recalled) continue;
          const rec = candidates.find(r => localRecall || matchesAuthor(old, r));
          if (!rec) continue;
          next = { ...old, recalled: true, rec };
        } else {
          // Until the original arrives, one signer's claim cannot exclude another's.
          const proofs = old ? recallCandidates(old) : [];
          const before = proofs.length;
          for (const rec of candidates) {
            if (proofs.length >= MAX_RECALL_PROOFS) break;
            if (!proofs.some(r => matchesAuthor(r, rec) || (localRecall && r.local))) proofs.push(rec);
          }
          if (proofs.length === before) continue;
          next = { id: m.id, channel, recalled: true, rec: proofs[0] };
          if (proofs.length > 1) next.alternates = proofs.slice(1);
        }
      } else if (old) {
        if (!orphan) continue;
        const rec = recallCandidates(old).find(r => r.local || matchesAuthor(m, r));
        if (rec) next = { ...m, recalled: true, rec };
      }
      rows.set(m.id, next);
      changed.push(next);
    }
    if (!changed.length) return changed;
    channels.set(channel, [...rows.values()]);
    try {
      if (locked.has(channel) || !persist()) throw new Error('History persistence paused');
    } catch (err) {
      if (previous) channels.set(channel, previous);
      else channels.delete(channel);
      throw err;
    }
    return changed;
  }

  load();
  for (const [channel, rows] of channels) for (const row of rows) {
    // Only pre-existing local snapshots used an empty proof for orphan recalls.
    if (row.recalled === true && row.text === undefined && !row.fileId &&
        (row.channel ?? DEFAULT_CHANNEL) === channel && row.rec && typeof row.rec === 'object' &&
        !Array.isArray(row.rec) && Object.keys(row.rec).length === 0) {
      row.rec = { local: true };
    }
    persisted.add(row);
  }

  return {
    append(msg, { publication = false } = {}) {
      const channel = normalizeChannel(msg);
      const arr = channels.get(channel) || [];
      const i = indexById(channel, msg.id);
      const old = arr[i];
      if (publication && (old || locked.has(channel))) return false;
      // Only a standalone recall tombstone can be filled by a later message.
      if (old && !(old.recalled && old.text === undefined && !old.fileId)) return false;
      const rec = old && recallCandidates(old).find(r => r.local || matchesAuthor(msg, r));
      if (old) arr[i] = rec ? { ...msg, recalled: true, rec } : msg;
      else arr.push(msg);
      channels.set(channel, arr);
      try {
        if (!persist() && publication) throw new Error('History persistence paused');
      } catch (err) {
        if (old) arr[i] = old;
        else arr.pop();
        if (!arr.length) channels.delete(channel);
        throw err;
      }
      return !rec;
    },
    acceptChat(msg) {
      const channel = normalizeChannel(msg);
      const previous = channels.get(channel)?.[indexById(channel, msg.id)];
      const added = this.append(msg);
      const row = added ? msg : channels.get(channel)[indexById(channel, msg.id)];
      if (['clientId', 'nick', 'text', 'ts'].some(k => row[k] !== msg[k])) return null;
      return { added, recalled: row.recalled, confirmed: row.recalled && pendingRecall(previous) ? row : undefined,
        storage: persisted.has(row) ? 'persisted' : 'memory' };
    },
    merge(channel, messages) { return merge(channel, messages); },
    recall(msgId, channel, rec) {
      const norm = normalizeChannel({ channel });
      // Only the local storage API may explicitly recall without a wire proof.
      return merge(norm, [{ id: msgId, channel: norm, recalled: true, rec }], rec === undefined).length > 0;
    },
    load() {
      const all = [];
      for (const arr of channels.values()) all.push(...arr);
      return all;
    },
    list,
    indexById,
    *backwards(channel, end) {
      const rows = channels.get(channel) || [];
      for (let i = end ?? rows.length; i > 0; i--) yield rows[i - 1];
    },
    select(channel, ids) {
      const found = new Map();
      for (const row of channels.get(channel) || []) {
        if (ids.has(row.id)) found.set(row.id, row);
        if (found.size === ids.size) break;
      }
      return found;
    },
    removeByFileIds(fileIdSet, metadata = new Map()) {
      if (!fileIdSet || fileIdSet.size === 0) return;
      for (const meta of metadata.values()) {
        if (locked.has(normalizeChannel(meta))) throw new Error('File history locked');
      }
      const previous = new Map();
      for (const [channel, arr] of channels) {
        const next = arr.filter(m => {
          if (!m.fileId || !fileIdSet.has(m.fileId) || m.text !== undefined) return true;
          const meta = metadata.get(m.fileId);
          return meta && (channel !== normalizeChannel(meta) || (meta.historyId && meta.historyId !== m.id));
        });
        if (next.length !== arr.length) { previous.set(channel, arr); channels.set(channel, next); }
      }
      try {
        if (previous.size && !persist()) throw new Error('History persistence paused');
      } catch (err) {
        for (const [channel, arr] of previous) channels.set(channel, arr);
        throw err;
      }
    },
    fileEpoch(channel) { return fileEpochs.get(channel); },
    removeByChannel(channel) {
      const norm = normalizeChannel({ channel });
      if (locked.has(norm)) throw new Error('Channel history locked');
      const previous = channels.get(norm);
      const epoch = fileEpochs.get(norm);
      // 即使历史尚无该频道的行，也可能有正文已保存但 append 失败的旧标记。
      fileEpochs.set(norm, randomUUID());
      channels.delete(norm);
      try {
        if (!persist()) throw new Error('History persistence paused');
      } catch (err) {
        if (previous) channels.set(norm, previous);
        if (epoch) fileEpochs.set(norm, epoch);
        else fileEpochs.delete(norm);
        throw err;
      }
    },
  };
}
