import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PUB_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // SPKI DER 包头（Ed25519）

function sha256(x) { return createHash("sha256").update(x).digest("hex"); }

export function verifyRaw(pubkeyB64, payload, sigB64) {
  try {
    const pk = Buffer.from(pubkeyB64, "base64");
    const keyObj = createPublicKey({ key: Buffer.concat([PUB_PREFIX, pk]), format: "der", type: "spki" });
    return verify(null, Buffer.from(payload, "utf8"), keyObj, Buffer.from(sigB64, "base64"));
  } catch { return false; }
}

export function createIdentity({ dataDir, nodeId }) {
  const dir = join(dataDir, "keys");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, nodeId + ".json");

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    text = JSON.stringify({
      pubkey: publicKey.export({ type: 'spki', format: 'der' }).subarray(PUB_PREFIX.length).toString('base64'),
      privkey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    });
    writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  }

  let key, pub;
  try {
    const raw = JSON.parse(text);
    if (typeof raw.privkey !== 'string') throw Error();
    key = createPrivateKey({ key: Buffer.from(raw.privkey, 'base64'), format: 'der', type: 'pkcs8' });
    pub = createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(PUB_PREFIX.length);
    if (key.asymmetricKeyType !== 'ed25519' || pub.toString('base64') !== raw.pubkey ||
        key.export({ type: 'pkcs8', format: 'der' }).toString('base64') !== raw.privkey) throw Error();
  } catch { throw new Error(`Invalid node identity: ${file}`); }
  const pubB64 = pub.toString('base64');
  const fingerprint = (() => {
    const h = sha256(pub);
    return `${h.slice(0, 4)} ${h.slice(4, 8)} ${h.slice(8, 12)} ${h.slice(12, 16)}`;
  })();

  return {
    nodeId,
    pubB64,
    get fingerprint() { return fingerprint; },
    sign(payload) {
      return sign(null, Buffer.from(payload, "utf8"), key).toString("base64");
    },
    verify: verifyRaw,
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
