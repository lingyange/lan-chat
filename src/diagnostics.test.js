import test from "node:test";
import assert from "node:assert/strict";
import { logEvent, errorCode } from "./diagnostics.js";

const canary = "CANARY_USER:SECRET@host/path";

test("diagnostic redaction: only fixed events and validated fields reach console", (t) => {
  const lines = [];
  t.mock.method(console, "warn", (...args) => lines.push(args.join(" ")));
  logEvent("feed-cycle", { count: 3, channels: 2, subscriptions: 4, code: "connection" }, "warn");
  logEvent("feed-cycle", { code: canary, status: 600, bytes: -1, count: 2.5, secret: canary }, "warn");
  logEvent(canary, { count: 1 }, "warn");
  logEvent("feed-cycle", { count: 1 }, canary);
  logEvent("ai-failed", { error: new Error(canary), code: new Error(canary) }, "warn");
  const output = lines.join("\n");
  assert.match(output, /\[feed-cycle\].*count=3.*channels=2.*subscriptions=4/);
  assert.match(output, /code=connection/);
  assert.doesNotMatch(output, /CANARY_USER|secret=|status=600|bytes=-1|count=2\.5|\[ai-failed\]/);
  assert.equal(lines.length, 1);
});

test("diagnostic redaction: errorCode never uses message or unknown codes", () => {
  assert.equal(errorCode({ code: "ECONNRESET", message: canary }), "connection");
  assert.equal(errorCode({ code: "ETIMEDOUT", message: canary }), "timeout");
  assert.equal(errorCode({ code: "CERT_HAS_EXPIRED", message: canary }), "certificate");
  assert.equal(errorCode({ code: canary, message: canary }), "unknown");
  assert.equal(errorCode(new Error(canary), canary), "unknown");
});

test("diagnostic redaction: hostile field objects cannot throw or print", (t) => {
  const lines = [];
  t.mock.method(console, "warn", (...args) => lines.push(args.join(" ")));
  const hostile = new Proxy({}, { ownKeys() { throw new Error(canary); }, getOwnPropertyDescriptor() { throw new Error(canary); } });
  assert.doesNotThrow(() => logEvent("feed-fetch", hostile, "warn"));
  assert.doesNotThrow(() => errorCode(hostile));
  assert.deepEqual(lines, []);
});

test('history events only accept fixed names and bounded error codes', t => {
  const lines = [];
  t.mock.method(console, 'warn', (...args) => lines.push(args.join(' ')));
  for (const event of ['history-locked', 'history-memory-only', 'history-persist-paused', 'history-sync-failed',
    'history-delete-failed', 'history-cleanup-failed', 'history-marker-failed', 'history-recall-failed', 'history-chat-failed']) {
    logEvent(event, { code: 'unknown' }, 'warn');
    logEvent(event, { code: canary }, 'warn');
  }
  assert.equal(lines.length, 9);
  assert.ok(lines.every(line => /^\[history-[a-z-]+\] code=unknown$/.test(line)));
  assert.doesNotMatch(lines.join('\n'), /CANARY_USER/);
});
