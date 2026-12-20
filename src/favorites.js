import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { encrypt, decrypt, deriveKey } from "./crypto.js";

const MAX_MSG_BYTES = 64 * 1024;
const MAX_MSG_FIELDS = 32;
const SALT_LEN = 16;

function validPub(pub) {
  if (typeof pub !== "string" || !pub) return false;
  const buf = Buffer.from(pub, "base64");
  return buf.length === 32 && buf.toString("base64") === pub;
}

function assertPub(pub) {
  if (!validPub(pub)) throw new Error("invalid pub");
}

function validId(id) { return typeof id === 'string' && id.length > 0 && id.length <= 512; }

function normalizeMsg(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  if (!validId(msg.id)) return null;
  if (Object.keys(msg).length > MAX_MSG_FIELDS) return null;
  if (msg.text !== undefined && (typeof msg.text !== "string" || msg.text.length > MAX_MSG_BYTES)) return null;
  if (msg.nick !== undefined && (typeof msg.nick !== "string" || msg.nick.length > 256)) return null;
  if (msg.ts !== undefined && (typeof msg.ts !== "number" || !Number.isFinite(msg.ts))) return null;
  if (msg.channel !== undefined && (typeof msg.channel !== "string" || msg.channel.length > 64)) return null;
  let json;
  try { json = JSON.stringify(msg); } catch { return null; }
  if (Buffer.byteLength(json, "utf8") > MAX_MSG_BYTES) return null;
  return JSON.parse(json);
}

function writeAtomic(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function createFavorites({ dataDir, nodeId, passphrase }) {
  const file = join(dataDir, `favorites-${nodeId}.json`);
  const legacyFile = join(dataDir, `favorites-${nodeId}.legacy.json`);
  const encrypted = typeof passphrase === "string" && passphrase.length > 0;
  const aad = "favorites|" + nodeId;

  let records = {};
  let salt = null;
  let saltKey = null;
  let legacyPresent = false;
  let legacyText = null;
  let locked = false;

  if (encrypted) {
    try { mkdirSync(dataDir, { recursive: true }); } catch {}
    let text = null;
    try { text = readFileSync(file, "utf8"); } catch (err) { if (!err || err.code !== "ENOENT") locked = true; }
    if (text !== null) {
      let raw;
      try { raw = JSON.parse(text); } catch { locked = true; }
      if (!locked && Array.isArray(raw)) {
        legacyPresent = true;
        legacyText = text;
      } else if (!locked) {
        if (!raw || typeof raw !== "object" || raw.v !== 1 || raw.enc !== true ||
            typeof raw.salt !== "string" || !raw.data || typeof raw.data !== "object") {
          locked = true;
        } else {
          const saltBuf = Buffer.from(raw.salt, "base64");
          if (saltBuf.length !== SALT_LEN) {
            locked = true;
          } else {
            try {
              const plain = JSON.parse(decrypt(raw.data, deriveKey(passphrase, saltBuf), aad));
              if (!plain || typeof plain !== "object" || Array.isArray(plain)) throw new Error("bad plain");
              const next = {};
              for (const [pub, list] of Object.entries(plain)) {
                if (!validPub(pub) || !Array.isArray(list)) throw new Error("bad entry");
                next[pub] = list;
              }
              records = next;
              salt = saltBuf;
              saltKey = deriveKey(passphrase, saltBuf);
            } catch {
              locked = true;
            }
          }
        }
      }
    }
  }

  function ensureLegacyArchived() {
    if (!legacyPresent) return;
    let existing = null;
    try { existing = readFileSync(legacyFile); } catch (err) { if (!err || err.code !== "ENOENT") throw err; }
    const legacyBuf = Buffer.from(legacyText, "utf8");
    if (existing && !existing.equals(legacyBuf)) throw new Error("favorites-legacy-conflict");
    if (!existing) writeAtomic(legacyFile, legacyBuf);
    legacyPresent = false;
  }

  function persist(next) {
    ensureLegacyArchived();
    let useSalt = salt;
    let useKey = saltKey;
    if (!useSalt) {
      useSalt = randomBytes(SALT_LEN);
      useKey = deriveKey(passphrase, useSalt);
    }
    const data = encrypt(JSON.stringify(next), useKey, aad);
    writeAtomic(file, JSON.stringify({ v: 1, enc: true, salt: useSalt.toString("base64"), data }));
    salt = useSalt;
    saltKey = useKey;
  }

  function mutate(pub, fn) {
    assertPub(pub);
    if (locked) throw new Error("favorites-locked");
    const list = records[pub] ? records[pub].slice() : [];
    if (!fn(list)) return false;
    const next = { ...records, [pub]: list };
    if (encrypted) persist(next);
    records = next;
    return true;
  }

  return {
    get encrypted() { return encrypted; },
    get locked() { return locked; },
    add(pub, msg, { idempotent = false } = {}) {
      assertPub(pub);
      if (locked) throw new Error("favorites-locked");
      const clean = normalizeMsg(msg);
      if (!clean) return false;
      return mutate(pub, (list) => {
        if (list.some((m) => m.id === clean.id)) return false;
        list.push(clean);
        return true;
      }) || idempotent;
    },
    remove(pub, id, { idempotent = false } = {}) {
      assertPub(pub);
      if (locked) throw new Error("favorites-locked");
      if (!validId(id)) return false;
      return mutate(pub, (list) => {
        const i = list.findIndex((m) => m.id === id);
        if (i === -1) return false;
        list.splice(i, 1);
        return true;
      }) || idempotent;
    },
    list(pub) {
      assertPub(pub);
      if (locked) return [];
      return (records[pub] || []).map((m) => JSON.parse(JSON.stringify(m)));
    },
  };
}
