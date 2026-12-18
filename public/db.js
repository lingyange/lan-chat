(function () {
  const DB_NAME = "lan-p2p-chat";
  const DB_VERSION = 1;
  const STORE_MESSAGES = "messages";
  const STORE_OUTBOX = "outbox";
  const GENERAL_CHANNEL = "general";

  // 浏览器端本地静态加密：每频道口令（带外分发）-> WebCrypto PBKDF2 派生 AES-GCM 密钥（仅内存）。
  // 为频道口令设置了口令的频道（含 general）整条消息内容加密后存入 IndexedDB，channel/id 保留明文(keyPath)。
  // S4：加密时以频道名作为 AAD 绑定密文；解密时先按 AAD 试、失败回退无 AAD（兼容早期未带 AAD 的旧记录）。
  const cipher = {
    keyByChannel: new Map(), // channel -> CryptoKey(AES-GCM)
    async setChannelPassphrase(channel, pass) {
      const ch = String(channel ?? "");
      if (!pass || !crypto || !crypto.subtle) return false;
      const enc = new TextEncoder();
      const base = await crypto.subtle.importKey("raw", enc.encode(String(pass)), "PBKDF2", false, ["deriveKey"]);
      const salt = enc.encode("lnp2p-channel:" + ch);
      const keyBits = await crypto.subtle.deriveKey(
        { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      );
      this.keyByChannel.set(ch, keyBits);
      return true;
    },
    hasKey(channel) { return this.keyByChannel.has(String(channel ?? "")); },
    // derive(channel, pass)：仅派生、不提交（用于校验口令是否与既有密文匹配，见 verifyPassphrase）
    async derive(channel, pass) {
      const ch = String(channel ?? "");
      if (!pass || !crypto || !crypto.subtle) return null;
      const enc = new TextEncoder();
      const base = await crypto.subtle.importKey("raw", enc.encode(String(pass)), "PBKDF2", false, ["deriveKey"]);
      const salt = enc.encode("lnp2p-channel:" + ch);
      return crypto.subtle.deriveKey(
        { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["decrypt"]
      );
    },
    async encryptRecord(channel, record) {
      const ch = channel || GENERAL_CHANNEL;
      if (!this.hasKey(ch)) return record;
      const payload = Object.assign({}, record, { channel: ch, id: record.id });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const enc = new TextEncoder();
      const aad = enc.encode("lnp2p:" + ch);
      const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        this.keyByChannel.get(ch),
        enc.encode(JSON.stringify(payload))
      );
      return { channel: ch, id: record.id, enc: { s: true, iv: b64(new Uint8Array(iv)), d: b64(new Uint8Array(ct)) } };
    },
    async decryptObject(record) {
      if (!record) return record;
      if (record.enc && record.enc.s) {
        const ch = record.channel || "";
        const key = this.keyByChannel.get(ch);
        if (!key) return null; // 未解锁该频道口令，无法解密
        const iv = fromB64(record.enc.iv);
        const ct = fromB64(record.enc.d);
        const aad = new TextEncoder().encode("lnp2p:" + ch);
        // S2：先按 AAD 解，失败回退无 AAD（兼容早期未绑定 AAD 的记录）；两者都失败才视为解密失败
        const tryDec = (withAad) => crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: withAad ? aad : undefined }, key, ct);
        let pt;
        try { pt = await tryDec(true); } catch {
          try { pt = await tryDec(false); } catch { return null; }
        }
        return JSON.parse(new TextDecoder().decode(pt));
      }
      return record;
    },
  };

  function b64(u8) { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); }
  function fromB64(s) { const bin = atob(s); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; }

  // S2：在提交口令前，用「该口令派生的密钥」去试解该频道第一条既有密文，区分：
  //   * none-encrypted   — 频道还没有密文（首次设置 / 空频道），无法校验，视为可接受
  //   * wrong-passphrase — 有密文但口令不匹配（AES-GCM 认证失败）→ UI 提示重输，避免静默丢数据
  //   * ok               — 口令正确
  // getFirst(channel) 由各 store 提供，返回该频道第一条 enc 记录。
  async function verifyPassphraseCore(getFirst, channel, pass) {
    const ch = String(channel ?? "");
    const first = await getFirst(ch);
    if (!first || !first.enc) return { ok: true, reason: "none-encrypted" };
    const key = await cipher.derive(ch, pass);
    if (!key) return { ok: false, reason: "no-crypto" };
    const iv = fromB64(first.enc.iv);
    const ct = fromB64(first.enc.d);
    const aad = new TextEncoder().encode("lnp2p:" + ch);
    const tryDec = (withAad) => crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: withAad ? aad : undefined }, key, ct);
    try { await tryDec(true); return { ok: true, reason: "ok" }; } catch {
      try { await tryDec(false); return { ok: true, reason: "ok" }; } catch { return { ok: false, reason: "wrong-passphrase" }; }
    }
  }

  function idbSupported() {
    return typeof indexedDB !== "undefined" && indexedDB;
  }

  async function readableOutbox(rows, channel) {
    const items = [];
    for (const row of rows) {
      if (channel !== undefined && row.channel !== channel) continue;
      try {
        const item = await cipher.decryptObject(row);
        if (item && item.id === row.id && item.channel === row.channel) items.push(item);
      } catch { /* Keep malformed ciphertext isolated, not deleted. */ }
    }
    return items;
  }

  async function encode(store, channel, record) {
    if (!cipher.hasKey(channel) && await store.hasEncrypted(channel)) throw new Error('Channel locked');
    return cipher.encryptRecord(channel, record);
  }

  function createMemoryStore() {
    const messages = new Map(); // "ch:"+channel -> Map<id, msg>
    const outbox = new Map();
    return {
      persistent: false,
      async setChannelPassphrase(channel, pass) {
        if (!await cipher.setChannelPassphrase(channel, pass)) return false;
        for (const row of [...outbox.values()]) {
          if (row.channel !== channel || row.enc?.s) continue;
          const encrypted = await cipher.encryptRecord(channel, row);
          if (outbox.get(row.id) === row) outbox.set(row.id, encrypted);
        }
        return true;
      },
      hasKey(channel) { return cipher.hasKey(channel); },
      async getAll(channel) {
        const map = messages.get(channel);
        const rows = map ? [...map.values()] : [];
        const out = [];
        for (const row of rows) { const d = await cipher.decryptObject(row); if (d) out.push(d); }
        return out;
      },
      async upsertMessage(msg) {
        const ch = msg.channel || GENERAL_CHANNEL;
        let map = messages.get(ch);
        if (!map) { map = new Map(); messages.set(ch, map); }
        const existing = map.get(msg.id);
        const old = existing ? await cipher.decryptObject(existing) : null;
        const isNew = !old;
        // 同 id 已存在且标记了 recalled：晚到的 chat 合并保留，避免覆盖已撤回标记
        const payload = old && old.recalled ? Object.assign({}, msg, { recalled: true }) : Object.assign({}, msg);
        map.set(msg.id, await cipher.encryptRecord(ch, payload));
        return isNew;
      },
      async getMessage(channel, id) {
        const map = messages.get(channel);
        const row = map ? map.get(id) : undefined;
        return row ? cipher.decryptObject(row) : null;
      },
      async markRecalled(channel, id) {
        const map = messages.get(channel);
        const row = map ? map.get(id) : undefined;
        if (row) {
          const d = await cipher.decryptObject(row);
          if (d) {
            // 已落库：合并 recalled 标记
            map.set(id, await cipher.encryptRecord(channel, Object.assign({}, d, { recalled: true })));
            return d;
          }
        }
        // 未落库或无法解密：创建孤立 tombstone，晚到的 chat 由 upsertMessage 合并保留（对齐 history.recall）
        let map2 = messages.get(channel);
        if (!map2) { map2 = new Map(); messages.set(channel, map2); }
        const tomb = { id, channel, recalled: true, rec: {} };
        map2.set(id, await cipher.encryptRecord(channel, tomb));
        return tomb;
      },
      async hasEncrypted(channel) {
        return !!await this.firstEncrypted(channel);
      },
      async firstEncrypted(channel) {
        const map = messages.get(channel);
        if (map) for (const row of map.values()) if (row?.enc?.s) return row;
        for (const row of outbox.values()) if (row.channel === channel && row.enc?.s) return row;
        return null;
      },
      verifyPassphrase(channel, pass) {
        return verifyPassphraseCore(() => this.firstEncrypted(channel), channel, pass);
      },
      async deleteChannel(channel) {
        messages.delete(channel);
      },
      async enqueue(item) {
        const row = cipher.hasKey(item.channel) ? await cipher.encryptRecord(item.channel, item) : { ...item };
        outbox.set(item.id, row);
      },
      async listOutbox(channel) {
        return readableOutbox([...outbox.values()], channel);
      },
      async clearOutbox(ids) {
        for (const id of ids || []) outbox.delete(id);
      },
      close() {},
    };
  }

  function create() {
    if (!idbSupported()) return createMemoryStore();

    let dbPromise = null;
    function dbp() {
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          const open = indexedDB.open(DB_NAME, DB_VERSION);
          open.onupgradeneeded = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
              const s = db.createObjectStore(STORE_MESSAGES, { keyPath: ["channel", "id"] });
              s.createIndex("channel", "channel", { unique: false });
            }
            if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
              db.createObjectStore(STORE_OUTBOX, { keyPath: "id" });
            }
          };
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
      }
      return dbPromise;
    }

    function tx(storeName, mode, fn) {
      return dbp().then((db) => new Promise((resolve, reject) => {
        const t = db.transaction(storeName, mode);
        const s = t.objectStore(storeName);
        const request = fn(s);
        t.oncomplete = () => resolve(request?.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }));
    }

    return {
      dbp,
      persistent: true,
      async setChannelPassphrase(channel, pass) {
        if (!await cipher.setChannelPassphrase(channel, pass)) return false;
        const rows = await tx(STORE_OUTBOX, "readonly", s => s.getAll());
        const updates = [];
        for (const row of rows) {
          if (row.channel !== channel || row.enc?.s) continue;
          updates.push([row, await cipher.encryptRecord(channel, row)]);
        }
        // Crypto runs outside the transaction. An ACK or another tab may have
        // removed or replaced the snapshot before the write lock was acquired.
        if (updates.length) await tx(STORE_OUTBOX, "readwrite", s => {
          for (const [row, encrypted] of updates) {
            const request = s.get(row.id);
            request.onsuccess = () => {
              if (JSON.stringify(request.result) === JSON.stringify(row)) s.put(encrypted);
            };
          }
        });
        return true;
      },
      hasKey(channel) { return cipher.hasKey(channel); },
      async getAll(channel) {
        const rows = await tx(STORE_MESSAGES, "readonly", s => s.index("channel").getAll(IDBKeyRange.only(channel)));
        const out = [];
        for (const row of rows) { const d = await cipher.decryptObject(row); if (d) out.push(d); }
        return out;
      },
      async upsertMessage(msg) {
        const ch = msg.channel || GENERAL_CHANNEL;
        // 加密前置：先读旧记录并解密（在开 readwrite 事务之前），判断是否已 recalled 以便合并保留
        const old = await this.getMessage(ch, msg.id);
        const isNew = !old;
        const payload = old && old.recalled ? Object.assign({}, msg, { recalled: true }) : Object.assign({}, msg);
        const record = Object.assign({}, payload, { channel: ch });
        const stored = await encode(this, ch, record);
        return dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_MESSAGES, "readwrite");
          t.objectStore(STORE_MESSAGES).put(stored);
          t.oncomplete = () => resolve(isNew);
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        }));
      },
      async getMessage(channel, id) {
        return dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_MESSAGES, "readonly");
          const g = t.objectStore(STORE_MESSAGES).get([channel, id]);
          // decryptObject 是异步，拒绝以 Promise 形式抛出，同步 try/catch 捕获不到，故用 then 兜底
          g.onsuccess = () => cipher.decryptObject(g.result).then(resolve, () => resolve(null));
          g.onerror = () => reject(g.error);
          t.oncomplete = () => {};
        }));
      },
      async markRecalled(channel, id) {
        // 加密前置：先在事务外完成 读原记录密文 -> 解密 -> 合并 recalled:true -> 重加密。
        // 避免 readwrite 事务在 get 完成后自动提交，事务内再 await crypto.subtle 导致
        // `s.put` 落在已提交事务上抛 TransactionInactiveError（对齐 upsertMessage 风格）。
        const row = await this.getMessage(channel, id);
        let target;
        if (row) {
          target = Object.assign({}, row, { recalled: true });
        } else {
          // 未落库或无法解密：创建孤立 tombstone，晚到的 chat 由 upsertMessage 合并保留（对齐 history.recall）
          target = { id, channel, recalled: true, rec: {} };
        }
        const stored = await encode(this, channel, target);
        await dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_MESSAGES, "readwrite");
          t.objectStore(STORE_MESSAGES).put(stored);
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        }));
        return row || target; // 成功返回有 recall 标记前的记录，未落库则返回所建 tombstone
      },
      async hasEncrypted(channel) {
        return !!await this.firstEncrypted(channel);
      },
      async firstEncrypted(channel) {
        const rows = await tx(STORE_MESSAGES, "readonly", s => s.index("channel").getAll(IDBKeyRange.only(channel)));
        const first = rows.find(r => r?.enc?.s);
        if (first) return first;
        const queued = await tx(STORE_OUTBOX, "readonly", s => s.getAll());
        return queued.find(r => r.channel === channel && r.enc?.s) || null;
      },
      verifyPassphrase(channel, pass) {
        return verifyPassphraseCore(() => this.firstEncrypted(channel), channel, pass);
      },
      async deleteChannel(channel) {
        return dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_MESSAGES, "readwrite");
          const s = t.objectStore(STORE_MESSAGES);
          const idx = s.index("channel");
          const req = idx.openKeyCursor(IDBKeyRange.only(channel));
          req.onsuccess = () => {
            const cursor = req.result;
            if (cursor) {
              s.delete(cursor.primaryKey);
              cursor.continue();
            }
          };
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        }));
      },
      async enqueue(item) {
        const row = await encode(this, item.channel, item);
        await tx(STORE_OUTBOX, "readwrite", s => s.put(row));
      },
      async listOutbox(channel) {
        const rows = await tx(STORE_OUTBOX, "readonly", s => s.getAll());
        return readableOutbox(rows, channel);
      },
      async clearOutbox(ids) {
        await dbp().then((db) => new Promise((resolve, reject) => {
          const t = db.transaction(STORE_OUTBOX, "readwrite");
          const s = t.objectStore(STORE_OUTBOX);
          for (const id of ids || []) s.delete(id);
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        }));
      },
      close() {
        if (dbPromise) {
          dbPromise.then((db) => { try { db.close(); } catch {} });
          dbPromise = null;
        }
      },
    };
  }

  if (typeof globalThis !== "undefined") globalThis.OfflineStore = { create };
  if (typeof module !== "undefined" && module.exports) module.exports = { create };
})();
