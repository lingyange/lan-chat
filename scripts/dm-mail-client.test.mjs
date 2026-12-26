import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as sdk from '@matrix-org/matrix-sdk-crypto-wasm';
import { signDirectory } from '../public/dm-directory.js';
import { createMailService } from '../src/dm-mail.js';

await sdk.initAsync();

function database(rows) {
  return { close() {}, createObjectStore() {}, transaction() {
    const tx = { objectStore: () => store };
    const store = { transaction: tx, getAllKeys: () => ({ result: [...rows.keys()] }),
      getAll: () => ({ result: structuredClone([...rows.values()]) }),
      get(key) {
        const req = { result: structuredClone(rows.get(key)) };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      }, put(value, key) {
        if (rows.failWrite) throw Error('disk full');
        rows.set(key, structuredClone(value));
      } };
    setImmediate(() => tx.oncomplete?.());
    return tx;
  } };
}

function element() {
  return { children: [], value: '', textContent: '', setAttribute() {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    field(id) { return this.children.find(child => child.id === `dm${id}`); },
    history() { return this.field('Messages').children.map(n => n.textContent).join('\n'); } };
}

async function account(t, auxiliary = false) {
  const id = `@${crypto.randomUUID()}:lan.invalid`;
  const machines = [];
  const devices = {};
  for (let i = 0; i < (auxiliary ? 2 : 1); i++) {
    const name = crypto.randomUUID();
    const m = await sdk.OlmMachine.initialize(new sdk.UserId(id), new sdk.DeviceId(name));
    machines.push(m);
    t.after(() => m.close());
    devices[name] = JSON.parse((await m.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload).body).device_keys;
  }
  const primary = machines[0];
  const bootstrap = await primary.bootstrapCrossSigning(true);
  const keys = JSON.parse(bootstrap.uploadSigningKeysRequest.body);
  const master = Object.values(keys.master_key.keys)[0];
  const snapshot = { failures: {}, master_keys: { [id]: keys.master_key }, self_signing_keys: { [id]: keys.self_signing_key },
    device_keys: { [id]: devices } };
  const query = primary.queryKeysForUsers([new sdk.UserId(id)]);
  await primary.markRequestAsSent(query.id, query.type, JSON.stringify(snapshot));
  for (const [i, name] of Object.keys(devices).entries()) {
    const request = i ? await (await primary.getDevice(new sdk.UserId(id), new sdk.DeviceId(name))).verify() : bootstrap.uploadSignaturesRequest;
    Object.assign(devices[name].signatures[id], JSON.parse(request.body)[id][name].signatures[id]);
  }
  const machine = machines.at(-1);
  const device = machine.deviceId.toString();
  const trusted = new Map();
  return { machine, sdk, record: { master, device, key: machine.identityKeys.ed25519.toBase64() }, id, trusted,
    contacts: async () => database(trusted), directory: await signDirectory(primary, 1, Date.now() + 60000, snapshot) };
}

test('signed Olm mail: persisted retry, trusted auxiliary sender, lost ack, verified receipt and lock', async t => {
  const { startMail } = await import('../public/dm-mail.js');
  const dir = await mkdtemp(join(tmpdir(), 'dm-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = await account(t, true), b = await account(t);
  const directories = new Map([a, b].map(u => [u.record.master, u.directory]));
  const service = createMailService(dir, 'test', async pin => directories.get(pin));
  const stores = new Map();
  globalThis.indexedDB = { open(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    const req = { result: database(stores.get(name)) };
    queueMicrotask(() => req.onsuccess());
    return req;
  } };
  globalThis.document = { createElement: element };
  const attempts = [];
  let acks = 0, forge = true, offline = true, claims = 0;
  globalThis.fetch = async (url, options) => {
    const envelope = JSON.parse(options.body);
    if (url === '/dm/v1/directory') {
      if (offline) throw Error('offline');
      return Response.json(directories.get(envelope.pin));
    }
    assert.equal(url, '/dm/v1/mail');
    const request = JSON.parse(envelope.payload);
    if (request.op === 'claim' && ++claims === 1) return Response.json({}, { status: 409 });
    if (request.op === 'send') attempts.push(request);
    if (request.op === 'ack' && ++acks === 1) throw Error('lost ack');
    const req = Object.assign(Readable.from([Buffer.from(options.body)]), { url, method: 'POST', socket: { encrypted: true },
      headers: { 'content-type': 'application/json' } });
    const res = { setHeader() {}, end(body) { this.body = body; } };
    await service(req, res);
    if (request.op === 'send' && attempts.length === 1) throw Error('lost response');
    const body = JSON.parse(res.body);
    if (forge && body.receipts?.length) body.receipts[0].signature = 'A'.repeat(86);
    return Response.json(body, { status: res.statusCode });
  };
  const timers = [];
  t.mock.method(globalThis, 'setTimeout', fn => timers.push(fn));
  async function idle() {
    for (let i = 0; !timers.length && i < 50000; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(timers.length);
    return timers.shift();
  }
  async function open(user) {
    const root = element(), controller = new AbortController();
    const cleanup = startMail({ ...user, root, signal: controller.signal });
    assert.equal(typeof cleanup, 'function');
    const tick = await idle();
    return { root, tick, async close() {
      controller.abort();
      assert.deepEqual(root.children, []);
      await cleanup();
    } };
  }
  const { snapshot, expiresAt } = JSON.parse(b.directory.payload);
  a.trusted.set(b.id, { pin: b.record.master, canonical: JSON.stringify({ snapshot, expiresAt }) });
  await (await open(b)).close();
  let sender = await open(a);
  const secret = '<b>synthetic private message</b>';
  sender.root.field('Text').value = secret;
  sender.root.field('Send').onclick();
  await idle();
  assert.equal(attempts.length, 0);
  assert.match(sender.root.history(), /等待发送/);
  await sender.close();
  offline = false;
  sender = await open(a);
  assert.equal(claims, 1);
  assert.equal(attempts.length, 0);
  sender.tick();
  await idle();
  assert.equal(claims, 2);
  assert.equal(attempts.length, 1, sender.root.field('MailStatus').textContent);
  await sender.close();
  sender = await open(a);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].packets, attempts[1].packets);
  assert.equal(attempts[0].id, attempts[1].id);
  assert.notEqual(attempts[0].nonce, attempts[1].nonce);
  assert.match(sender.root.history(), /已暂存/);
  const unknown = await open(b);
  assert.equal(unknown.root.history(), '');
  assert.equal(acks, 0);
  await unknown.close();
  b.trusted.set(a.id, { pin: a.record.master });
  const local = [...stores.values()][0];
  local.failWrite = true;
  const receiver = await open(b);
  assert.equal(acks, 0);
  assert.equal(receiver.root.history(), '');
  local.failWrite = false;
  receiver.tick();
  await idle();
  assert.ok(receiver.root.history().includes(secret), receiver.root.field('MailStatus').textContent);
  await receiver.close();
  const restored = await open(b);
  assert.equal(restored.root.history().split(secret).length, 2);
  assert.equal(acks, 2);
  await restored.close();
  sender.tick();
  const next = await idle();
  assert.doesNotMatch(sender.root.history(), /送达/);
  forge = false;
  next();
  await idle();
  assert.match(sender.root.history(), /已送达/);
  await sender.close();
  // A device absent from the local snapshot cannot receive this draft or block its delivery.
  const old = JSON.parse(a.directory.payload);
  const devices = old.snapshot.device_keys[a.id];
  delete devices[Object.keys(devices).find(name => name !== a.record.device)];
  b.trusted.set(a.id, { pin: a.record.master, canonical: JSON.stringify(old) });
  const reply = await open(b);
  reply.root.field('Text').value = 'before pairing';
  reply.root.field('Send').onclick();
  await idle();
  assert.equal(attempts.length, 3);
  assert.deepEqual(Object.keys(attempts.at(-1).packets), Object.keys(old.snapshot.device_keys[a.id]));
  await reply.close();
  const auxiliary = await open(a);
  assert.match(auxiliary.root.history(), /before pairing/);
  await auxiliary.close();
  assert.ok(stores.size >= 2);
  for (const store of stores.values()) assert.ok(!JSON.stringify([...store]).includes(secret));
});
