import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import * as sdk from '@matrix-org/matrix-sdk-crypto-wasm';
import { createPairService } from '../src/dm-pair.js';
import { signDirectory } from '../public/dm-directory.js';
import { startPair, joinPair } from '../public/dm-pair.js';

class Element {
  children = [];
  ownerDocument = { createElement: () => new Element() };
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  find(id) { return this.id === id ? this : this.children.map(node => node.find(id)).find(Boolean); }
  click() { if (!this.disabled && !this.hidden) this.onclick?.(); }
}

async function until(fn) {
  for (let i = 0; i < 600; i++) {
    const result = fn();
    if (result) return result;
    await sleep(20);
  }
  throw Error(`timeout: ${fn}`);
}

async function setup(t) {
  await sdk.initAsync();
  const dir = await mkdtemp(join(tmpdir(), 'dm-client-'));
  const user = crypto.randomUUID(), device = crypto.randomUUID();
  const id = `@${user}:lan.invalid`;
  const machine = await sdk.OlmMachine.initialize(new sdk.UserId(id), new sdk.DeviceId(device));
  const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
  const own = JSON.parse(upload.body).device_keys;
  const bootstrap = await machine.bootstrapCrossSigning(false);
  const { master_key, self_signing_key, user_signing_key } = JSON.parse(bootstrap.uploadSigningKeysRequest.body);
  Object.assign(own.signatures[id], JSON.parse(bootstrap.uploadSignaturesRequest.body)[id][device].signatures[id]);
  const snapshot = { failures: {}, master_keys: { [id]: master_key }, self_signing_keys: { [id]: self_signing_key },
    user_signing_keys: { [id]: user_signing_key }, device_keys: { [id]: { [device]: own } } };
  const record = { user, device, key: machine.identityKeys.ed25519.toBase64(), master: Object.values(master_key.keys)[0], sync: true };
  let revision = 0, envelope, failed = false;
  async function publish(next, expiresAt = Date.now() + 600000) {
    if (failed) throw Error('publication failed');
    envelope = await signDirectory(machine, ++revision, expiresAt, next);
  }
  await publish(snapshot);
  const service = createPairService(dir, 'A', async pin => pin === record.master ? envelope : null);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    options.signal.throwIfAborted();
    assert.equal(options.method, 'POST');
    if (url === '/dm/v1/directory') return Response.json(envelope);
    assert.equal(url, '/dm/v1/pair');
    const req = Object.assign(Readable.from([Buffer.from(options.body)]), {
      url, method: 'POST', socket: { encrypted: true }, headers: { 'content-type': 'application/json' },
    });
    const res = { setHeader() {}, end(data) { this.body = data; } };
    await service(req, res);
    return new Response(res.body, { status: res.statusCode });
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  const root = new Element(), guest = new Element(), controller = new AbortController();
  let bytes, closed = false;
  const cleanup = startPair({ sdk, machine, record, snapshot, root, signal: controller.signal,
    publish: (next, signal) => { signal.throwIfAborted(); return publish(next); },
    scanQR: async () => new Uint8Array(bytes) });
  t.after(async () => {
    controller.abort();
    await cleanup();
    machine.close();
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
    await rm(dir, { recursive: true, force: true });
  });
  const pass = 'test only passphrase';
  const memorySDK = { ...sdk, OlmMachine: { async initialize(uid, did, name, password) {
    assert.equal(name, `lan-dm-device-v1-${did}`);
    assert.equal(password, pass);
    const other = await sdk.OlmMachine.initialize(uid, did);
    const close = other.close.bind(other);
    other.close = () => { closed = true; close(); };
    return other;
  } } };
  return { root, guest, cleanup, record, id, snapshot, publish, closed: () => closed, failPublish: () => { failed = true; },
    current: () => JSON.parse(envelope.payload).snapshot.device_keys[id],
    join: code => joinPair({ sdk: memorySDK, code, pass, root: guest, signal: controller.signal,
      showQR: async (_, data) => { bytes = data.slice(); } }), qr: () => bytes };
}

test('real SDK and node service: scan, both confirmations, signed activation and removal', async t => {
  const f = await setup(t);
  const { root, guest } = f;
  root.find('dmInvite').click();
  const code = await until(() => root.find('dmCode')?.value);
  const joined = f.join(code);
  joined.catch(() => {});
  await Promise.race([joined, until(f.qr)]);
  assert.equal(Object.keys(f.current()).length, 1);
  (await until(() => root.find('dmScan'))).click();
  (await until(() => root.find('dmPairConfirm'))).click();
  (await until(() => guest.find('dmPairConfirm'))).click();
  const result = await joined;
  assert.equal(f.closed(), true);
  assert.equal(result.user, f.record.user);
  assert.equal(result.master, f.record.master);
  assert.ok(result.secondary && result.sync);
  assert.notEqual(result.key, f.record.key);
  assert.equal(f.current()[result.device].keys[`ed25519:${result.device}`], result.key);
  (await until(() => root.find('dmRemove'))).click();
  (await until(() => root.find('dmPairConfirm'))).click();
  await until(() => !f.current()[result.device]);
  assert.deepEqual(f.current(), f.snapshot.device_keys[f.id]);
});

test('cleanup cancels invitation and clears UI; expired directory cannot join', async t => {
  const f = await setup(t);
  f.root.find('dmInvite').click();
  const code = await until(() => f.root.find('dmCode')?.value);
  await f.publish(f.snapshot, Date.now() - 1);
  await assert.rejects(f.join(code), /directory/);
  await f.publish(f.snapshot);
  await f.cleanup();
  assert.equal(f.root.children.length, 0);
  await assert.rejects(f.join(code), /404/);
});

test('existing record prevents join; directory change during scan prevents authorization', async t => {
  const f = await setup(t);
  f.root.find('dmInvite').click();
  const code = await until(() => f.root.find('dmCode')?.value);
  localStorage.getItem = () => '{}';
  await assert.rejects(f.join(code), /invalid join/);
  localStorage.getItem = () => null;
  const joined = f.join(code);
  const rejected = assert.rejects(joined, /404/);
  await until(f.qr);
  (await until(() => f.root.find('dmScan'))).click();
  const confirm = await until(() => f.root.find('dmPairConfirm'));
  await f.publish({ ...f.snapshot, failures: { changed: {} } });
  confirm.click();
  await rejected;
  assert.equal(f.closed(), true);
  assert.deepEqual(f.current(), f.snapshot.device_keys[f.id]);
});

test('failed publication cancels the mailbox even after SDK verification', async t => {
  const f = await setup(t);
  f.root.find('dmInvite').click();
  const code = await until(() => f.root.find('dmCode')?.value);
  const joined = f.join(code);
  const rejected = assert.rejects(joined, /404/);
  await until(f.qr);
  (await until(() => f.root.find('dmScan'))).click();
  (await until(() => f.root.find('dmPairConfirm'))).click();
  f.failPublish();
  (await until(() => f.guest.find('dmPairConfirm'))).click();
  await until(() => f.root.find('dmInvite'));
  await until(f.closed);
  await rejected;
});
