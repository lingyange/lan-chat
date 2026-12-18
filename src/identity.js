import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PUB_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // SPKI DER 包头（Ed25519）

function sha256(x) { return createHash("sha256").update(x).digest("hex"); }

export function createIdentity({ dataDir, nodeId }) {
  const dir = join(dataDir, "keys");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, nodeId + ".json");

  let pub, priv; // pub = 裸 32 字节公钥；priv = PKCS8 DER 私钥
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    pub = Buffer.from(raw.pubkey, "base64");
    priv = Buffer.from(raw.privkey, "base64");
  } catch {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    pub = publicKey.export({ type: "spki", format: "der" }).subarray(PUB_PREFIX.length);
    priv = privateKey.export({ type: "pkcs8", format: "der" });
    writeFileSync(file, JSON.stringify({ pubkey: pub.toString("base64"), privkey: priv.toString("base64") }), { mode: 0o600 });
  }

  const pubB64 = pub.toString("base64");
  const fingerprint = (() => {
    const h = sha256(pub);
    return `${h.slice(0, 4)} ${h.slice(4, 8)} ${h.slice(8, 12)} ${h.slice(12, 16)}`;
  })();

  function privKeyObject() { return createPrivateKey({ key: priv, format: "der", type: "pkcs8" }); }

  return {
    nodeId,
    pubB64,
    get fingerprint() { return fingerprint; },
    sign(payload) {
      return sign(null, Buffer.from(payload, "utf8"), privKeyObject()).toString("base64");
    },
    verify(pubkeyB64, payload, sigB64) {
      try {
        const pk = Buffer.from(pubkeyB64, "base64");
        const keyObj = createPublicKey({ key: Buffer.concat([PUB_PREFIX, pk]), format: "der", type: "spki" });
        return verify(null, Buffer.from(payload, "utf8"), keyObj, Buffer.from(sigB64, "base64"));
      } catch { return false; }
    },
    buildIdent() {
      const signed = nodeId + "|" + pubB64;
      return {
        type: "broadcast", kind: "ident",
        src: nodeId, pub: pubB64, fp: fingerprint, nick: null,
        sig: this.sign(signed),
      };
    },
  };
}