import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentity } from "./identity.js";

function tmpData() {
  const d = mkdtempSync(join(tmpdir(), "ident-"));
  return d;
}

for (const fault of ['json', 'fields', 'pair', 'encoding', 'read', 'race']) test(`identity preserves original on ${fault}`, t => {
  const dataDir = tmpData();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const opts = { dataDir, nodeId: 'a' };
  createIdentity(opts);
  const file = join(dataDir, 'keys', 'a.json');
  const raw = JSON.parse(readFileSync(file));
  if (fault === 'fields') delete raw.privkey;
  if (fault === 'pair') raw.pubkey = createIdentity({ dataDir, nodeId: 'b' }).pubB64;
  if (fault === 'encoding') raw.privkey += '!';
  const before = fault === 'json' ? '{' : JSON.stringify(raw);
  writeFileSync(file, before);
  const read = fs.readFileSync;
  if (fault === 'read' || fault === 'race') {
    const mock = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(Error('read'), {code: fault === 'read' ? 'EIO' : 'ENOENT'}); });
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  }
  assert.throws(() => createIdentity(opts));
  assert.ok(read(file, 'utf8') === before);
});

test("同 nodeId 两次创建复用同一密钥对，指纹不变", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const b = createIdentity({ dataDir: d, nodeId: "A" });
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(a.pubB64, b.pubB64);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("不同 nodeId 指纹不同", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const b = createIdentity({ dataDir: d, nodeId: "B" });
    assert.notEqual(a.fingerprint, b.fingerprint);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("指纹格式为 4-4-4-4 hex，共 16 位", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    assert.match(a.fingerprint, /^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("sign/verify 往返通过；篡改明文则失败", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const payload = "A|" + a.pubB64;
    const sig = a.sign(payload);
    assert.ok(a.verify(a.pubB64, payload, sig));
    assert.ok(!a.verify(a.pubB64, payload + "x", sig));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("buildIdent 帧含 src/pub/指纹/sig 且可被对端验签", () => {
  const d = tmpData();
  try {
    const a = createIdentity({ dataDir: d, nodeId: "A" });
    const frame = a.buildIdent();
    assert.equal(frame.pub, a.pubB64);
    assert.equal(frame.fp, a.fingerprint);
    const signed = "A|" + a.pubB64;
    assert.ok(a.verify(frame.pub, signed, frame.sig));
  } finally { rmSync(d, { recursive: true, force: true }); }
});
