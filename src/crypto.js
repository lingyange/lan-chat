import { randomBytes, createCipheriv, createDecipheriv, pbkdf2Sync, createHmac } from "node:crypto";

const KEY_LEN = 32;
const IV_LEN = 12;
const PBKDF2_ITER = 100000;
const HKDF_INFO = Buffer.from("lan-p2p-chat atrest v1");

export function deriveKey(passphrase, salt) {
  const p = String(passphrase ?? "");
  const s = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt ?? ""), "utf8");
  // S4：PBKDF2 至少需要 ≥16 字节的随机盐，否则暴力破解成本急剧降低；拒绝短盐以强制正确用法。
  if (s.length < 16) throw new Error("salt 必须至少 16 字节");
  return pbkdf2Sync(p, s, PBKDF2_ITER, KEY_LEN, "sha256");
}

export function deriveChannelKey(masterKey, channel) {
  if (!isValidKey(masterKey)) throw new Error("masterKey 必须是 32 字节 Buffer");
  const c = String(channel ?? "");
  const info = Buffer.concat([HKDF_INFO, Buffer.from(":" + c, "utf8")]);
  const prk = createHmac("sha256", masterKey).update(info).digest();
  return createHmac("sha256", prk).update(Buffer.from("derive", "utf8")).digest();
}

// 频道口令带外门控：频道静态密钥 = PBKDF2(口令, salt="lnp2p-channel:<频道名>", 100k, 32B)。
// 口令不在网络上广播；知道该频道口令即可解密该频道本地记录，频道间密钥互相独立。
export function deriveChannelKeyFromPassphrase(passphrase, channel) {
  const p = String(passphrase ?? "");
  const c = String(channel ?? "");
  const s = Buffer.from("lnp2p-channel:" + c, "utf8");
  return pbkdf2Sync(p, s, PBKDF2_ITER, KEY_LEN, "sha256");
}

export function isValidKey(key) {
  return Buffer.isBuffer(key) && key.length === KEY_LEN;
}

// 节点↔节点链路密钥：从 WIRE_SECRET（带外短语，勿入库）经 PBKDF2 派生 32 字节，固定盐不落盘。
// 不再直接信任提交进仓库的静态 cfg.crypto.key；有 WIRE_SECRET 优先用它，干净且可绕开仓库泄露。
const WIRE_INFO = Buffer.from("lnp2p-chain-" + "7d2f9c04ba1e", "utf8");
export function deriveWireKey(secret) {
  const s = String(secret ?? "");
  if (!s) throw new Error("缺少 WIRE_SECRET，无法派生链路密钥");
  return pbkdf2Sync(s, WIRE_INFO, PBKDF2_ITER, KEY_LEN, "sha256");
}

// aad（额外认证数据）把密文与上下文（如频道名）绑定，防止把某频道的密文整体搬到另一频道/重放。
// 不传 aad 时行为与旧版完全一致，保证向后兼容（旧历史文件无 aad 仍可解）。
export function encrypt(plaintext, key, aad) {
  if (!isValidKey(key)) throw new Error("key 必须是 32 字节 Buffer");
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined && aad !== null && aad !== "") cipher.setAAD(toBuf(aad));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), authTag: authTag.toString("base64"), data: data.toString("base64") };
}

export function decrypt(packet, key, aad) {
  if (!isValidKey(key)) throw new Error("key 必须是 32 字节 Buffer");
  const iv = Buffer.from(packet.iv, "base64");
  const authTag = Buffer.from(packet.authTag, "base64");
  const data = Buffer.from(packet.data, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined && aad !== null && aad !== "") decipher.setAAD(toBuf(aad));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

// 二进制安全的落盘加密：任意字节（文件分块/整文件）AES-256-GCM，IV/认证标签/base64 密文存储。
// 与字符串版 encrypt 共享信封结构，仅 data 为原始字节（不做 UTF-8 编解码，保证任意二进制无损往返）。
export function encryptBuffer(buf, key, aad) {
  if (!isValidKey(key)) throw new Error("key 必须是 32 字节 Buffer");
  const plain = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined && aad !== null && aad !== "") cipher.setAAD(toBuf(aad));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), authTag: authTag.toString("base64"), data: data.toString("base64") };
}

export function decryptBuffer(packet, key, aad) {
  if (!isValidKey(key)) throw new Error("key 必须是 32 字节 Buffer");
  const iv = Buffer.from(packet.iv, "base64");
  const authTag = Buffer.from(packet.authTag, "base64");
  const data = Buffer.from(packet.data, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined && aad !== null && aad !== "") decipher.setAAD(toBuf(aad));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function toBuf(v) {
  return Buffer.isBuffer(v) ? v : Buffer.from(String(v), "utf8");
}