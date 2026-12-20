import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

const HEX32 = /^[0-9a-f]{32}$/;

function validPub(pub) {
  if (typeof pub !== "string" || !pub) return false;
  const buf = Buffer.from(pub, "base64");
  return buf.length === 32 && buf.toString("base64") === pub;
}

function validClientId(clientId) {
  return typeof clientId === "string" && clientId.length > 0 && clientId.length <= 256;
}

function corrupt(file, cause) {
  return new Error(`identity bindings corrupt: ${file}`, cause ? { cause } : undefined);
}

export function createIdentityBindings({ dataDir, nodeId, verify }) {
  if (typeof dataDir !== "string" || !dataDir || typeof nodeId !== "string" || !nodeId) {
    throw new Error("identity bindings need dataDir and nodeId");
  }
  const bindingsFile = join(dataDir, `identity-bindings-${nodeId}.json`);
  const clients = new Map();

  function load() {
    let text = null;
    try { text = readFileSync(bindingsFile, "utf8"); }
    catch (err) {
      if (err && err.code === "ENOENT" && !clients.size) return new Map();
      throw new Error(`identity bindings unreadable: ${bindingsFile}`, { cause: err });
    }
    const entries = new Map();
    if (text === null) return entries;
    let raw;
    try { raw = JSON.parse(text); } catch (err) { throw corrupt(bindingsFile, err); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== 1 ||
        !raw.clients || typeof raw.clients !== "object" || Array.isArray(raw.clients)) {
      throw corrupt(bindingsFile);
    }
    for (const [clientId, entry] of Object.entries(raw.clients)) {
      if (!validClientId(clientId) || !entry || typeof entry !== "object" || Array.isArray(entry) ||
          typeof entry.pub !== "string" || !validPub(entry.pub)) {
        throw corrupt(bindingsFile);
      }
      entries.set(clientId, entry.pub);
    }
    for (const [id, pub] of clients) if (entries.get(id) !== pub) throw corrupt(bindingsFile);
    return entries;
  }

  for (const [clientId, pub] of load()) clients.set(clientId, pub);

  function persist(next) {
    const tmp = `${bindingsFile}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(bindingsFile), { recursive: true });
      writeFileSync(tmp, JSON.stringify({
        v: 1,
        clients: Object.fromEntries([...next].map(([id, pub]) => [id, { pub }])),
      }), { mode: 0o600, flag: "wx" });
      renameSync(tmp, bindingsFile);
      return true;
    } catch {
      try { unlinkSync(tmp); } catch {}
      return false;
    }
  }

  return {
    bindingsFile,
    allowsLegacy(clientId) { return validClientId(clientId) && !load().has(clientId); },
    check(clientId, pub, challenge, sig, nick) {
      if (!validPub(pub)) return { ok: false, error: "invalid-pub" };
      if (!validClientId(clientId)) return { ok: false, error: "invalid-clientId" };
      if (typeof challenge !== "string" || !HEX32.test(challenge)) return { ok: false, error: "stale-challenge" };
      if (typeof sig !== "string" || !sig) return { ok: false, error: "invalid-signature" };
      let sigOk = false;
      try { sigOk = typeof nick === "string" && verify(pub, `hello|${clientId}|${nick}|${pub}|${challenge}`, sig); } catch {}
      if (!sigOk) return { ok: false, error: "invalid-signature" };
      const current = load();
      const existing = current.get(clientId);
      if (existing !== undefined) {
        if (existing !== pub) return { ok: false, error: "pubkey-mismatch" };
        if (clients.get(clientId) === undefined) clients.set(clientId, pub);
        return { ok: true };
      }
      const next = new Map(current);
      next.set(clientId, pub);
      if (!persist(next)) return { ok: false, error: "persist-failed" };
      clients.clear();
      for (const [id, p] of next) clients.set(id, p);
      return { ok: true, first: true };
    },
  };
}
