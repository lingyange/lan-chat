import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createPairService } from './dm-pair.js';

const id = '@alice:lan.invalid';
const b64 = bytes => bytes.toString('base64').replace(/=+$/, '');
const key = () => b64(randomBytes(32));
const scan = ['m.qr_code.scan.v1', 'm.reciprocate.v1'];
const show = ['m.qr_code.show.v1', 'm.reciprocate.v1'];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dm-pair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pin = key();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const devices = { primary: { user_id: id, device_id: 'primary', keys: {
    'ed25519:primary': b64(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
  } } };
  const lookup = async p => p === pin ? { signature: 'verified', payload: JSON.stringify({ id,
    snapshot: { device_keys: { [id]: devices } } }) } : null;
  function client(node = 'A') {
    const handle = createPairService(dir, node, lookup);
    return async (body, status = 200, options = {}) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'POST', url: '/dm/v1/pair', socket: { encrypted: true },
        headers: { 'content-type': 'application/json' }, ...options,
      });
      const headers = {};
      const res = { setHeader(k, v) { headers[k] = v; }, end(data) { this.body = data; } };
      await handle(req, res);
      assert.equal(headers['Cache-Control'], 'no-store');
      assert.equal(res.statusCode, status, body.op);
      return res.body && JSON.parse(res.body);
    };
  }
  const post = client();
  async function proof() {
    const { challenge } = await post({ op: 'challenge' });
    const payload = JSON.stringify({ type: 'lan.dm.pair.v1', pin, device: 'primary', challenge });
    return { op: 'create', payload, signature: b64(sign(null, Buffer.from(payload), privateKey)) };
  }
  const device = { user_id: id, device_id: 'new', algorithms: ['m.olm.v1.curve25519-aes-sha2', 'm.megolm.v1.aes-sha2'],
    keys: { 'ed25519:new': key(), 'curve25519:new': key() }, signatures: { [id]: { 'ed25519:new': b64(randomBytes(64)) } } };
  return { post, client, proof, device, pin, devices, dir };
}

test('HTTPS JSON only; challenge bound to node, device and single creation', async t => {
  const { post, client, proof } = fixture(t);
  await post({}, 403, { socket: {} });
  await post({}, 405, { method: 'GET' });
  await post({}, 404, { url: '/dm/v1/pair?code=x' });
  await post({}, 415, { headers: {} });
  await post('x'.repeat(65536), 413);
  const create = await proof();
  await post({ ...create, signature: b64(randomBytes(64)) }, 403);
  await client('B')(create, 403);
  await post(create);
  await post(create, 403);
  await client()(create, 403);
});

test('single join, isolated credentials, public keys only, restart and revocation', async t => {
  const { post, client, proof, device, pin, devices, dir } = fixture(t);
  const { token, code } = await post(await proof());
  assert.match(code, /^[\w-]{43}$/);
  assert.notEqual(token, code);
  assert.deepEqual(await post({ op: 'info', code }), { id, pin, device: 'primary' });
  const joinBody = { op: 'join', code, device };
  await post({ ...joinBody, device: { ...device, private: 'no' } }, 400);
  await post({ ...joinBody, device: { ...device, keys: { ...device.keys, secret: key() } } }, 400);
  const [guest] = await Promise.all([post(joinBody), post(joinBody, 404)]);
  assert.notEqual(guest.token, token);
  assert.notEqual(guest.token, code);
  const stored = readFileSync(join(dir, readdirSync(dir)[0]), 'utf8');
  for (const value of [code, token, guest.token]) assert.ok(!stored.includes(value));
  const restart = client();
  await restart(joinBody, 404);
  await restart({ op: 'poll', token: code }, 404);
  assert.deepEqual((await restart({ op: 'poll', token })).device, device);
  assert.equal((await restart({ op: 'poll', token: guest.token })).device, undefined);
  delete devices.primary;
  await restart({ op: 'poll', token }, 403);
});

function send(token, kind, extra = {}, transaction_id = 'flow') {
  return { op: 'send', token, type: `m.key.verification.${kind}`, content: { transaction_id, ...extra } };
}

test('Matrix QR sequence is directional, single-flow, bounded and replay resistant', async t => {
  const { post, proof, device, client } = fixture(t);
  const { token: a, code } = await post(await proof());
  const { token: b } = await post({ op: 'join', code, device });
  const request = { timestamp: Date.now(), from_device: 'primary', methods: scan };
  await post(send(a, 'request', { ...request, timestamp: Date.now() - 600000 }), 400);
  await post(send(a, 'request', { ...request, qr: 'MATRIX' }), 400);
  await post(send(b, 'request', request), 409);
  await post(send(a, 'request', request), 204);
  await post(send(a, 'request', request), 409);
  assert.deepEqual((await post({ op: 'poll', token: a })).events, []);
  const ready = { from_device: 'new', methods: show };
  await post(send(b, 'ready', ready, 'other'), 409);
  await post(send(b, 'ready', ready), 204);
  const start = { from_device: 'primary', method: 'm.reciprocate.v1' };
  await post(send(a, 'start', { ...start, secret: b64(randomBytes(100)) }), 400);
  await post(send(a, 'start', { ...start, secret: b64(randomBytes(16)) }), 204);
  await post(send(b, 'done'), 204);
  await post(send(a, 'done'), 204);
  const restart = client();
  await restart(send(a, 'done'), 409);
  const { events } = await restart({ op: 'poll', token: b, after: 1 });
  assert.deepEqual(events.map(e => e.type), ['m.key.verification.start', 'm.key.verification.done']);
  assert.equal(events[0].sender, id);
});

test('expired challenge cannot create; queued request expires before invitation', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { post, proof, device, client } = fixture(t);
  const stale = await proof();
  now += 60000;
  await post(stale, 403);
  const { token, code } = await post(await proof());
  const guest = await post({ op: 'join', code, device });
  await post(send(token, 'request', { timestamp: now - 599999, from_device: 'primary', methods: scan }), 204);
  now++;
  await client()({ op: 'poll', token: guest.token }, 404);
});

test('cancel survives restart; expiry exclusive; challenge pool bounded', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { post, proof, client, device } = fixture(t);
  const first = await post(await proof());
  const guest = await post({ op: 'join', code: first.code, device });
  const req = { timestamp: now, from_device: 'primary', methods: scan };
  await post(send(first.token, 'request', req), 204);
  await post({ op: 'cancel', token: guest.token }, 204);
  await client()({ op: 'poll', token: first.token }, 404);
  const next = await post(await proof());
  await post({ op: 'join', code: next.code, device });
  await post(send(next.token, 'request', req), 409);
  for (let i = 0; i < 64; i++) await post({ op: 'challenge' });
  await post({ op: 'challenge' }, 429);
  now += 600000;
  await client()({ op: 'poll', token: next.token }, 404);
  await post({ op: 'challenge' });
});
