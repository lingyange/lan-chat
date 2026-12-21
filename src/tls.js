import { execFileSync } from "node:child_process";
import { createSecureContext } from "node:tls";
import { X509Certificate } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tlsFailures = new WeakMap();

function tlsError(message, code, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  tlsFailures.set(error, code);
  return error;
}

export function tlsFailureCode(error) {
  return error !== null && (typeof error === "object" || typeof error === "function") ? tlsFailures.get(error) || "config" : "config";
}

function envFlag(value, name) {
  if (value === undefined || value === "") return false;
  if (typeof value === "string") {
    if (/^(1|true|yes|on)$/i.test(value.trim())) return true;
    if (/^(0|false|no|off)$/i.test(value.trim())) return false;
  }
  throw new Error(`[tls] ${name} 必须为 1/0、true/false、yes/no 或 on/off`);
}

function checkPeer(peer) {
  if (peer?.tls !== undefined && typeof peer.tls !== "boolean") {
    throw new Error("TLS peer.tls 必须为布尔值");
  }
}

function checkText(value, name) {
  if (value !== undefined && (typeof value !== "string" || !value.trim())) {
    throw new Error(`TLS ${name} 必须为非空字符串`);
  }
}

function checkCaPaths(cfg, env) {
  if (env?.TLS_CA_FILE !== "") checkText(env?.TLS_CA_FILE, "TLS_CA_FILE");
  checkText(cfg?.caFile, "cfg.tls.caFile");
}

function readText(path, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw tlsError(`TLS ${label} 读取失败`, "missing-file", e);
  }
  const trimmed = text.trim();
  if (!trimmed) throw new Error(`TLS ${label} 内容为空`);
  return trimmed;
}

function resolveCa(cfg, env) {
  const envPath = env?.TLS_CA_FILE?.trim();
  const path = envPath || cfg?.caFile;
  if (!path && cfg?.ca === undefined) return undefined;
  const text = path ? readText(path, "CA") : cfg.ca;
  try {
    // OpenSSL may silently ignore malformed entries in a CA bundle.
    const pem = text.trim();
    const blocks = pem.split(/(?<=-----END CERTIFICATE-----)\s+/);
    for (const block of blocks) {
      const match = /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----$/.exec(block);
      if (!match || new X509Certificate(block).raw.toString("base64") !== match[1].replace(/[\r\n]/g, "")) {
        throw new Error("预期完整的 PEM 证书");
      }
    }
    return pem;
  } catch (e) {
    throw tlsError("TLS CA 无效", "invalid-pem", e);
  }
}

function validatePair(key, cert) {
  if (!key) throw new Error("TLS 已启用但缺少密钥 (key)");
  if (!cert) throw new Error("TLS 已启用但缺少证书 (cert)");
  try {
    createSecureContext({ key, cert });
  } catch (e) {
    throw tlsError("TLS 密钥/证书无效", "invalid-pem", e);
  }
  return { key, cert };
}

function autoGenerate(dataDir, opensslBin = "openssl") {
  const keyFile = join(dataDir, "tls-key.pem");
  const certFile = join(dataDir, "tls-cert.pem");
  const parts = (text) => text.replace(/\r\n/g, "\n").trim();
  let hasKey, hasCert;
  try {
    hasKey = lstatSync(keyFile, { throwIfNoEntry: false });
    hasCert = lstatSync(certFile, { throwIfNoEntry: false });
  } catch (e) {
    throw tlsError("TLS 自动模式文件检查失败", "generation", e);
  }
  if (hasKey && hasCert) {
    const key = parts(readText(keyFile, "密钥文件 tls-key.pem"));
    const cert = parts(readText(certFile, "证书文件 tls-cert.pem"));
    validatePair(key, cert);
    return { key, cert };
  }
  if (hasKey || hasCert) {
    throw tlsError("TLS 自动模式文件不完整（保留已有文件，不覆盖）", "missing-file");
  }
  let tmpDir;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), "lan-tls-"));
  } catch (e) {
    throw tlsError("TLS 自签名证书生成失败（需 openssl）", "generation", e);
  }
  let keyPart, certPart;
  try {
    mkdirSync(dataDir, { recursive: true });
    const tmpKey = join(tmpDir, "key.pem");
    const tmpCert = join(tmpDir, "cert.pem");
    execFileSync(opensslBin, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", tmpKey, "-out", tmpCert, "-days", "3650", "-subj", "/CN=lan-p2p-chat"], { maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    keyPart = parts(readFileSync(tmpKey, "utf8"));
    certPart = parts(readFileSync(tmpCert, "utf8"));
  } catch (e) {
    throw tlsError("TLS 自签名证书生成失败（需 openssl）", "generation", e);
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  const pair = validatePair(keyPart, certPart);
  try {
    writeFileSync(keyFile, keyPart + "\n", { flag: "wx", mode: 0o600 });
    writeFileSync(certFile, certPart + "\n", { flag: "wx", mode: 0o644 });
  } catch (e) {
    throw tlsError("TLS 自签名证书保存失败", "generation", e);
  }
  return pair;
}

export function resolveServerTls(cfg, env = {}, dataDir = "data") {
  const e = env || {};
  const tlsCfg = cfg && typeof cfg === "object" ? cfg.tls : undefined;
  const isObj = typeof tlsCfg === "object" && tlsCfg !== null && !Array.isArray(tlsCfg);
  if (tlsCfg !== undefined && typeof tlsCfg !== "boolean" && !isObj) {
    throw new Error("TLS cfg.tls 必须为布尔值或对象");
  }
  const globalTls = envFlag(e.TLS, "TLS");
  envFlag(e.TLS_PEERS, "TLS_PEERS");
  for (const peer of cfg?.peers ?? []) checkPeer(peer);
  const obj = isObj ? tlsCfg : {};
  checkCaPaths(obj, e);
  for (const name of ["TLS_KEY", "TLS_CERT", "TLS_KEY_FILE", "TLS_CERT_FILE"]) {
    if (e[name] !== "") checkText(e[name], name);
  }
  for (const name of ["key", "cert", "keyFile", "certFile"]) checkText(obj[name], `cfg.tls.${name}`);
  const auto = tlsCfg === true || globalTls || obj.auto === true || obj.autoGen === true;
  if (!isObj && !auto && !e.TLS_CERT && !e.TLS_KEY && !e.TLS_CERT_FILE && !e.TLS_KEY_FILE) return null;
  const opensslBin = typeof obj.openssl === "string" && obj.openssl ? obj.openssl : (typeof e.TLS_OPENSSL === "string" && e.TLS_OPENSSL ? e.TLS_OPENSSL : "openssl");
  const ca = resolveCa(obj, e);
  const withCa = (pair) => (ca ? { ...pair, ca } : pair);

  const pick = (inline, file, envInline, envFile, label) => {
    if (typeof inline === "string" && inline.trim()) return inline.trim();
    if (typeof file === "string" && file.trim()) return readText(file, `${label}文件`);
    if (typeof envInline === "string" && envInline.trim()) return envInline.trim();
    if (typeof envFile === "string" && envFile.trim()) return readText(envFile, `${label}文件`);
    return "";
  };

  const key = pick(obj.key, obj.keyFile, e.TLS_KEY, e.TLS_KEY_FILE, "密钥 key");
  const cert = pick(obj.cert, obj.certFile, e.TLS_CERT, e.TLS_CERT_FILE, "证书 cert");

  if (key || cert) return withCa(validatePair(key, cert));
  if (auto) return withCa(autoGenerate(dataDir, opensslBin));
  throw new Error("TLS 已启用但未提供密钥/证书（cfg.tls.key/cert/keyFile/certFile 或 TLS_KEY/TLS_CERT/TLS_KEY_FILE/TLS_CERT_FILE）");
}

export function tlsPeerOptions(cfgTls, env = {}) {
  checkCaPaths(cfgTls, env);
  const ca = resolveCa(cfgTls, env);
  return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}

export function peerTlsEnabled(peer, env) {
  checkPeer(peer);
  return envFlag(env?.TLS_PEERS, "TLS_PEERS") || peer?.tls === true;
}

export function resolvePeerTls(peer, cfgTls, env = {}) {
  const e = env || {};
  if (!peerTlsEnabled(peer, e)) return { enabled: false };
  return { enabled: true, options: tlsPeerOptions(cfgTls, e) };
}
