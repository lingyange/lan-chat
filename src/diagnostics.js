const EVENTS = new Set([
  "node-start", "node-start-failed", "tls-start-failed", "tls-peer-failed", "ai-failed",
  "feed-proxy-failed", "feed-fetch", "feed-http-failed", "feed-parse-failed",
  "feed-cycle", "feed-news", "feed-quote", "feed-duplicate",
  "history-locked", "history-memory-only", "history-persist-paused", "history-sync-failed",
  "history-delete-failed", "history-cleanup-failed", "history-marker-failed",
  "history-recall-failed", "history-chat-failed",
]);
const CODES = new Set(["unknown", "timeout", "connection", "certificate", "http", "parse", "config", "missing-file", "invalid-pem", "generation"]);
const LEVELS = new Set(["log", "warn", "error"]);
const NUMBERS = ["status", "bytes", "count", "channels", "subscriptions"];
const ERROR_CODES = new Map([
  ["ETIMEDOUT", "timeout"], ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["ECONNREFUSED", "connection"], ["ECONNRESET", "connection"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate"], ["CERT_HAS_EXPIRED", "certificate"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "certificate"], ["DEPTH_ZERO_SELF_SIGNED_CERT", "certificate"],
]);

function ownValue(obj, key) {
  if (obj === null || typeof obj !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch { return undefined; }
}

export function logEvent(event, fields = {}, level = "log") {
  if (!EVENTS.has(event) || !LEVELS.has(level)) return;
  if (fields === null || typeof fields !== "object") return;
  let keys;
  try { keys = Object.keys(fields); } catch { return; }
  if (keys.some((key) => key !== "code" && !NUMBERS.includes(key))) return;
  const parts = [`[${event}]`];
  const code = ownValue(fields, "code");
  if (keys.includes("code") && !CODES.has(code)) return;
  if (CODES.has(code)) parts.push(`code=${code}`);
  for (const key of NUMBERS) {
    const value = ownValue(fields, key);
    if (keys.includes(key) && (!Number.isSafeInteger(value) || value < (key === "status" ? 100 : 0) || (key === "status" && value > 599))) return;
    if (keys.includes(key)) {
      parts.push(`${key}=${value}`);
    }
  }
  console[level](parts.join(" "));
}

export function errorCode(err, fallback = "unknown") {
  return ERROR_CODES.get(ownValue(err, "code")) || (CODES.has(fallback) ? fallback : "unknown");
}
