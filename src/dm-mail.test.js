import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as sdk from '@matrix-org/matrix-sdk-crypto-wasm';

await sdk.initAsync();
const users = new Map();
async function account(name, devices) {
  const pin = randomBytes(32).toString('base64').slice(0, -1);
  const id = `@${name}:lan.invalid`;
  const keys = {};
  const directory = { id, revision: 1, snapshot: { device_keys: { [id]: keys } } };
  users.set(pin, directory);
  const result = [];
  for (const device of devices) {
    const machine = await sdk.OlmMachine.initialize(new sdk.UserId(id), new sdk.DeviceId(device));
    const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
    const body = JSON.parse(upload.body);
    keys[device] = body.device_keys;
    await machine.markRequestAsSent(upload.id, upload.type, JSON.stringify({ one_time_key_counts: { signed_curve25519: 50 } }));
    async function sign(op, fields = {}) {
      const payload = JSON.stringify({ pin, device, op, nonce: randomUUID(), time: Date.now(), ...fields });
      const signatures = await machine.sign(payload);
      try { return { payload, signature: JSON.parse(signatures.asJSON())[id][`ed25519:${device}`] }; }
      finally { signatures.free(); }
    }
    result.push({ pin, id, device, machine, sign, keys: Object.fromEntries(Object.entries(body.one_time_keys).slice(0, 1)) });
  }
  return result;
}

const [a] = await account('alice', ['a']);
const [b, c] = await account('bob', ['b', 'c']);
test.after(() => { for (const user of [a, b, c]) user.machine.close(); });
const bob = () => new sdk.UserId(b.id);
const query = a.machine.queryKeysForUsers([bob()]);
await a.machine.markRequestAsSent(query.id, query.type, JSON.stringify({ failures: {}, ...users.get(b.pin).snapshot }));
const claim = await a.machine.getMissingSessions([bob()]);
await a.machine.markRequestAsSent(claim.id, claim.type, JSON.stringify({ failures: {}, one_time_keys: { [b.id]: { b: b.keys, c: c.keys } } }));
const packets = {};
for (const device of ['b', 'c']) {
  const peer = await a.machine.getDevice(bob(), new sdk.DeviceId(device));
  packets[device] = JSON.parse(await peer.encryptToDeviceEvent('org.lanchat.test', { body: 'synthetic greeting' }));
}
const target = { target: b.pin, revision: 1 };
const id = randomUUID();
const batch = { ...target, id, packets };
const ack = { target: a.pin, senderDevice: 'a', id };

async function fixture(t) {
  const { createMailService } = await import('./dm-mail.js');
  const dir = mkdtempSync(join(tmpdir(), 'dm-mail-'));
  const records = structuredClone(users);
  const open = () => createMailService(dir, 'A', async pin => records.has(pin) ? { payload: JSON.stringify(records.get(pin)) } : null);
  let service = open();
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(body, status = 200, options = {}) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(await body))]), {
      method: 'POST', url: '/dm/v1/mail', headers: { 'content-type': 'application/json' }, socket: { encrypted: true }, ...options,
    });
    const headers = {};
    const res = { setHeader(k, v) { headers[k.toLowerCase()] = v; }, end(value) { this.body = value; } };
    await service(req, res);
    assert.equal(headers['cache-control'], 'no-store');
    if (status === 'any') return res.statusCode;
    assert.equal(res.statusCode, status);
    if (status === 200) return JSON.parse(res.body);
  }
  return { request, records, restart() { service.close(); service = open(); }, close: () => service.close(),
    file: join(dir, 'dm-mail-A.json') };
}

test('unacknowledged first batch cannot starve later mail; rotation is durable and per device', async t => {
  const { request, file, restart } = await fixture(t);
  await request(a.sign('send', batch));
  const state = JSON.parse(readFileSync(file, 'utf8'));
  const unknown = randomBytes(32).toString('base64').slice(0, -1);
  const earlier = Array.from({ length: 32 }, () => ({ ...state.mail[0], pin: unknown, id: randomUUID() }));
  state.mail.unshift(...earlier);
  writeFileSync(file, JSON.stringify(state));
  const pull = async user => (await request(user.sign('pull'))).messages.map(m => m.id);
  const first = earlier.map(m => m.id);
  assert.deepEqual(await pull(b), first);
  restart();
  assert.deepEqual(await pull(c), first);
  assert.deepEqual(await pull(b), [id]);
  await request(b.sign('ack', ack));
  assert.deepEqual(await pull(b), first);
  assert.deepEqual(await pull(c), [id]);
});

test('startup releases expired ciphertext without a request', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { request, restart, close, file } = await fixture(t);
  await request(a.sign('send', batch));
  now += 7 * 86400000;
  restart();
  await close();
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(state.mail[0].copies.every(copy => !copy.content));
  assert.deepEqual(state.nonces, {});
});

test('idle sweep skips absent or unchanged storage, expires summaries and stops on close', async t => {
  let now = Date.now(), sweep;
  t.mock.method(Date, 'now', () => now);
  const timer = { unref() {} };
  t.mock.method(globalThis, 'setInterval', fn => { sweep = fn; return timer; });
  const clear = t.mock.method(globalThis, 'clearInterval', () => {});
  const { request, close, file } = await fixture(t);
  await sweep();
  assert.equal(existsSync(file), false);
  await request(a.sign('send', batch));
  const inode = statSync(file).ino;
  await sweep();
  assert.equal(statSync(file).ino, inode);
  now += 7 * 86400000;
  await sweep();
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).mail[0].copies.every(copy => !copy.content));
  now += 7 * 86400000;
  await sweep();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).mail, []);
  await close();
  assert.equal(clear.mock.calls[0].arguments[0], timer);
});

test('TLS, body limits, device signature, freshness and persistent nonce', async t => {
  const { request, records, restart } = await fixture(t);
  const valid = await a.sign('pull');
  await request(valid, 403, { socket: {} });
  await request(valid, 405, { method: 'GET' });
  await request(valid, 415, { headers: {} });
  await request('x'.repeat(1024 * 1024), 413);
  await request({ ...valid, signature: (await b.sign('pull')).signature }, 403);
  await request(a.sign('pull', { time: Date.now() - 600001 }), 403);
  await request(a.sign('pull', { time: Date.now() + 600001 }), 403);
  await request(valid);
  restart();
  await request(valid, 409);
  records.delete(a.pin);
  await request(a.sign('pull'), 403);
});

test('signed SDK keys, atomic multi-device claim and no reuse after restart or reupload', async t => {
  const { request, restart } = await fixture(t);
  await request(b.sign('upload', { keys: c.keys }), 400);
  assert.deepEqual(await request(b.sign('upload', { keys: b.keys })), { count: 1 });
  const take = devices => a.sign('claim', { ...target, devices });
  await request(take(['b', 'c']), 409);
  const results = await Promise.all([1, 2].map(() => request(take(['b']), 'any')));
  assert.deepEqual(results.sort(), [200, 409]);
  restart();
  assert.deepEqual(await request(b.sign('upload', { keys: b.keys })), { count: 0 });
  await request(take(['b']), 409);
  await request(c.sign('upload', { keys: c.keys }));
  assert.deepEqual(await request(take(['c'])), { keys: { c: c.keys } });
});

test('atomic SDK ciphertext batch, retries, receipt isolation and durable release', async t => {
  const { request, restart, file } = await fixture(t);
  await request(a.sign('send', { ...batch, revision: 2 }), 409);
  for (const content of [packets.b, { ...packets.c, body: 'plaintext' }, { ...packets.c, ciphertext: {} }]) {
    await request(a.sign('send', { ...batch, packets: { b: packets.b, c: content } }), 400);
  }
  assert.deepEqual(await request(b.sign('pull')), { messages: [] });
  await request(a.sign('send', batch));
  const changed = structuredClone(batch);
  changed.packets.b['org.matrix.msgid'] = randomUUID();
  await request(a.sign('send', changed), 409);
  restart();
  const expected = { messages: [{ pin: a.pin, device: 'a', id, content: packets.b }] };
  assert.deepEqual(await request(b.sign('pull')), expected);
  assert.deepEqual(await request(b.sign('pull')), expected);
  await request(c.sign('ack', { ...ack, senderDevice: 'x' }), 404);
  const receipt = await b.sign('ack', ack);
  await request(receipt);
  await request(b.sign('ack', ack));
  await request(a.sign('send', batch));
  restart();
  assert.deepEqual(await request(b.sign('pull')), { messages: [] });
  assert.deepEqual(await request(a.sign('status', { id })), { receipts: [receipt] });
  await request(b.sign('status', { id }), 404);
  assert.deepEqual((await request(c.sign('pull'))).messages[0].content, packets.c);
  const disk = readFileSync(file, 'utf8');
  assert.ok(!disk.includes('synthetic greeting') && !disk.includes(Object.values(packets.b.ciphertext)[0].body));
});

test('failed write rolls back; revocation and seven-day cutoff survive retries', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { request, file, records, restart } = await fixture(t);
  await request(a.sign('pull'));
  renameSync(file, file + '.bak');
  mkdirSync(file);
  const send = await a.sign('send', batch);
  await request(send, 503);
  rmdirSync(file);
  renameSync(file + '.bak', file);
  assert.deepEqual(await request(b.sign('pull')), { messages: [] });
  await request(send);
  now += 7 * 86400000 - 1;
  await request(a.sign('send', batch));
  delete records.get(b.pin).snapshot.device_keys[b.id].c;
  await request(c.sign('pull'), 403);
  assert.equal((await request(b.sign('pull'))).messages.length, 1);
  now++;
  restart();
  assert.deepEqual(await request(b.sign('pull')), { messages: [] });
  assert.ok(!readFileSync(file, 'utf8').includes(Object.values(packets.c.ciphertext)[0].body));
  writeFileSync(file, '{');
  restart();
  await request(b.sign('pull'), 503);
});

test('sender quota rejects a whole batch without blocking pull or ack', async t => {
  const { request, file } = await fixture(t);
  await request(a.sign('send', batch));
  const state = JSON.parse(readFileSync(file, 'utf8'));
  while (state.mail.length < 256) state.mail.push({ ...state.mail[0], id: randomUUID() });
  writeFileSync(file, JSON.stringify(state));
  const extra = randomUUID();
  await request(a.sign('send', { ...batch, id: extra }), 507);
  await request(a.sign('status', { id: extra }), 404);
  assert.equal((await request(b.sign('pull'))).messages.length, 32);
  await request(b.sign('ack', ack));
});

test('invalid device requests never resolve a target directory', async t => {
  const { request, records } = await fixture(t);
  const valid = await a.sign('send', batch);
  records.get(b.pin).broken = 1n;
  await request({ ...valid, signature: (await b.sign('pull')).signature }, 403);
});
