import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createIdentity } from "./identity.js";
import { createIdentityBindings } from "./identity.bind.js";

function sandbox(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "identity-bind-"));
  t.after(() => {
    try { chmodSync(dataDir, 0o700); } catch {}
    rmSync(dataDir, { recursive: true, force: true });
  });
  return dataDir;
}

const challenge = () => randomBytes(16).toString("hex");
const helloProof = (id, clientId, ch, nick = "alice") => id.sign(`hello|${clientId}|${nick}|${id.pubB64}|${ch}`);
const open = (dataDir, nodeId = "node", verify) => createIdentityBindings({ dataDir, nodeId, verify: verify || createIdentity({ dataDir: join(dataDir, "verifier"), nodeId: "verifier" }).verify });
const check = (bind, id, clientId, ch = challenge(), nick = "alice") => bind.check(clientId, id.pubB64, ch, helloProof(id, clientId, ch, nick), nick);

test("first binding persists and a restarted instance accepts the same key", t => {
  const dataDir = sandbox(t);
  const id = createIdentity({ dataDir: join(dataDir, "browser"), nodeId: "browser" });
  const bind = open(dataDir);
  assert.deepEqual(check(bind, id, "client-a"), { ok: true, first: true });
  const file = join(dataDir, "identity-bindings-node.json");
  assert.equal(bind.bindingsFile, file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, clients: { "client-a": { pub: id.pubB64 } } });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const restarted = open(dataDir);
  const again = check(restarted, id, "client-a");
  assert.deepEqual(again, { ok: true });
  assert.equal(again.first, undefined);
});

test("a different key for a bound client is rejected and never overwrites the file", t => {
  const dataDir = sandbox(t);
  const original = createIdentity({ dataDir: join(dataDir, "b1"), nodeId: "b" });
  const intruder = createIdentity({ dataDir: join(dataDir, "b2"), nodeId: "b" });
  const bind = open(dataDir);
  assert.deepEqual(check(bind, original, "client-a"), { ok: true, first: true });
  const before = readFileSync(bind.bindingsFile);
  assert.deepEqual(check(bind, intruder, "client-a"), { ok: false, error: "pubkey-mismatch" });
  assert.deepEqual(readFileSync(bind.bindingsFile), before);
  assert.equal(check(open(dataDir), intruder, "client-a").ok, false);
  assert.deepEqual(check(open(dataDir), original, "client-a"), { ok: true });
});

test("a corrupt bindings file makes construction throw and keeps the file untouched", t => {
  const dataDir = sandbox(t);
  for (const bad of ["{", "null", "[]", '"x"', '{"v":2,"clients":{}}', '{"clients":{}}', '{"v":1,"clients":[]}', '{"v":1,"clients":{"a":"x"}}', '{"v":1,"clients":{"a":{"pub":5}}}']) {
    const dir = mkdtempSync(join(dataDir, "corrupt-"));
    const file = join(dir, "identity-bindings-node.json");
    writeFileSync(file, bad);
    assert.throws(() => open(dir), /bindings|corrupt|invalid/i, `should reject ${bad}`);
    assert.equal(readFileSync(file, "utf8"), bad);
    assert.equal(existsSync(file + ".tmp"), false);
  }
});

test("separate instances sharing one file cannot overwrite a binding made after they were constructed", t => {
  const dataDir = sandbox(t);
  const first = createIdentity({ dataDir: join(dataDir, "b1"), nodeId: "b" });
  const second = createIdentity({ dataDir: join(dataDir, "b2"), nodeId: "b" });
  const early = open(dataDir);
  const stale = open(dataDir);
  assert.deepEqual(check(early, first, "client-a"), { ok: true, first: true });
  assert.deepEqual(check(stale, second, "client-a"), { ok: false, error: "pubkey-mismatch" });
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "identity-bindings-node.json"), "utf8")),
    { v: 1, clients: { "client-a": { pub: first.pubB64 } } });
});

test("a stale instance merges a new binding written by another instance", t => {
  const dataDir = sandbox(t);
  const first = createIdentity({ dataDir: join(dataDir, "b1"), nodeId: "b" });
  const second = createIdentity({ dataDir: join(dataDir, "b2"), nodeId: "b" });
  const early = open(dataDir);
  const stale = open(dataDir);
  assert.deepEqual(check(early, first, "client-a"), { ok: true, first: true });
  assert.deepEqual(check(stale, second, "client-b"), { ok: true, first: true });
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "identity-bindings-node.json"), "utf8")),
    { v: 1, clients: { "client-a": { pub: first.pubB64 }, "client-b": { pub: second.pubB64 } } });
  assert.deepEqual(check(stale, first, "client-a"), { ok: true });
});

test("a stale temp file left by a crash does not block binding", t => {
  const dir = sandbox(t);
  const id = createIdentity({ dataDir: join(dir, "browser"), nodeId: "browser" });
  writeFileSync(join(dir, "identity-bindings-node.json.tmp"), "stale");
  const bind = open(dir);
  assert.deepEqual(check(bind, id, "client-a"), { ok: true, first: true });
  assert.equal(existsSync(join(dir, "identity-bindings-node.json.tmp")), true, "stale temp from another writer is untouched");
  assert.deepEqual(JSON.parse(readFileSync(bind.bindingsFile, "utf8")), { v: 1, clients: { "client-a": { pub: id.pubB64 } } });
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith("identity-bindings-node.json.") && n !== "identity-bindings-node.json.tmp"), []);
});

test("a write failure returns persist-failed and does not register the binding in memory", t => {
  const dir = sandbox(t);
  const id = createIdentity({ dataDir: join(dir, "browser"), nodeId: "browser" });
  const readOnly = join(dir, "ro");
  mkdirSync(readOnly, { mode: 0o500 });
  t.after(() => { try { chmodSync(readOnly, 0o700); } catch {} });
  const bind = createIdentityBindings({ dataDir: readOnly, nodeId: "node", verify: id.verify });
  if (process.getuid && process.getuid() === 0) {
    t.skip("root bypasses directory permissions");
    return;
  }
  assert.deepEqual(check(bind, id, "client-a"), { ok: false, error: "persist-failed" });
  assert.equal(existsSync(bind.bindingsFile), false);
  chmodSync(readOnly, 0o700);
  assert.deepEqual(check(bind, id, "client-a"), { ok: true, first: true });
  assert.equal(existsSync(bind.bindingsFile), true);
});

test("invalid pub, clientId, challenge and signature are rejected before binding", t => {
  const dataDir = sandbox(t);
  const id = createIdentity({ dataDir: join(dataDir, "browser"), nodeId: "browser" });
  const other = createIdentity({ dataDir: join(dataDir, "other"), nodeId: "browser" });
  const bind = open(dataDir);
  const ch = challenge();
  const cases = [
    ["invalid-pub", "client-a", "not-base64!!", ch, "sig"],
    ["invalid-pub", "client-a", Buffer.alloc(31, 1).toString("base64"), ch, "sig"],
    ["invalid-pub", "client-a", Buffer.alloc(33, 1).toString("base64"), ch, "sig"],
    ["invalid-pub", "client-a", id.pubB64.slice(0, -1), ch, "sig"],
    ["invalid-pub", "client-a", "", ch, "sig"],
    ["invalid-pub", "client-a", 42, ch, "sig"],
    ["invalid-clientId", "", id.pubB64, ch, id.sign(`hello||alice|${id.pubB64}|${ch}`)],
    ["invalid-clientId", "c".repeat(257), id.pubB64, ch, id.sign(`hello|${"c".repeat(257)}|alice|${id.pubB64}|${ch}`)],
    ["invalid-clientId", null, id.pubB64, ch, "sig"],
    ["stale-challenge", "client-a", id.pubB64, "not-hex", id.sign(`hello|client-a|alice|${id.pubB64}|not-hex`)],
    ["stale-challenge", "client-a", id.pubB64, "abcd", id.sign(`hello|client-a|alice|${id.pubB64}|abcd`)],
    ["stale-challenge", "client-a", id.pubB64, "", id.sign(`hello|client-a|alice|${id.pubB64}|`)],
    ["stale-challenge", "client-a", id.pubB64, undefined, id.sign(`hello|client-a|alice|${id.pubB64}|undefined`)],
    ["invalid-signature", "client-a", id.pubB64, ch, id.sign(`hello|client-b|alice|${id.pubB64}|${ch}`)],
    ["invalid-signature", "client-a", id.pubB64, ch, other.sign(`hello|client-a|alice|${id.pubB64}|${ch}`)],
    ["invalid-signature", "client-a", id.pubB64, ch, "bad"],
    ["invalid-signature", "client-a", id.pubB64, ch, ""],
    ["invalid-signature", "client-a", id.pubB64, ch, id.sign(`login|client-a|${ch}`)],
  ];
  for (const [error, clientId, pub, c, sig] of cases) {
    assert.deepEqual(bind.check(clientId, pub, c, sig, "alice"), { ok: false, error }, `case ${clientId}/${pub}/${c}/${sig}`);
  }
  assert.equal(existsSync(bind.bindingsFile), false);
  const max = "c".repeat(256);
  assert.deepEqual(check(bind, id, max), { ok: true, first: true });
  const missingNick = challenge();
  assert.deepEqual(bind.check("client-b", id.pubB64, missingNick, helloProof(id, "client-b", missingNick), undefined),
    { ok: false, error: "invalid-signature" });
  assert.deepEqual(bind.check("client-b", id.pubB64, missingNick, helloProof(id, "client-b", missingNick), 7),
    { ok: false, error: "invalid-signature" });
});

test("a throwing verify is reported as invalid-signature", t => {
  const dataDir = sandbox(t);
  const id = createIdentity({ dataDir: join(dataDir, "browser"), nodeId: "browser" });
  const bind = open(dataDir, "node", () => { throw new Error("boom"); });
  assert.deepEqual(check(bind, id, "client-a"), { ok: false, error: "invalid-signature" });
});

test("check throws and never overwrites a corrupt bindings file appearing after construction", t => {
  const dataDir = sandbox(t);
  const id = createIdentity({ dataDir: join(dataDir, "browser"), nodeId: "browser" });
  const bind = open(dataDir);
  const bad = '{"v":1,"clients":';
  writeFileSync(bind.bindingsFile, bad);
  const ch = challenge();
  assert.throws(
    () => bind.check("client-a", id.pubB64, ch, helloProof(id, "client-a", ch), "alice"),
    /bindings|corrupt|invalid/i
  );
  assert.equal(readFileSync(bind.bindingsFile, "utf8"), bad);
});
