import test from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from '@matrix-org/matrix-sdk-crypto-wasm';
import { signDirectory, verifyDirectory } from '../public/dm-directory.js';
import { restoreDirectory } from '../public/dm-restore.js';

await sdk.initAsync();
const DAY = 86400000;
const headers = { 'DM-Directory-Create': 'if-none-match' };
const missing = () => new Response(null, { status: 404, headers });

async function account(t) {
  const user = crypto.randomUUID(), device = crypto.randomUUID();
  const id = `@${user}:lan.invalid`;
  const machine = await sdk.OlmMachine.initialize(new sdk.UserId(id), new sdk.DeviceId(device));
  t.after(() => machine.close());
  const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
  const own = JSON.parse(upload.body).device_keys;
  const bootstrap = await machine.bootstrapCrossSigning(false);
  const { master_key, self_signing_key, user_signing_key } = JSON.parse(bootstrap.uploadSigningKeysRequest.body);
  Object.assign(own.signatures[id], JSON.parse(bootstrap.uploadSignaturesRequest.body)[id][device].signatures[id]);
  const snapshot = { failures: {}, master_keys: { [id]: master_key }, self_signing_keys: { [id]: self_signing_key },
    user_signing_keys: { [id]: user_signing_key }, device_keys: { [id]: { [device]: own } } };
  const key = machine.identityKeys.ed25519.toBase64();
  const master = Object.values(master_key.keys)[0];
  const sign = (rev, exp, snap = snapshot) => signDirectory(machine, rev, exp, snap);
  const directory = await sign(1, Date.now() - 1000);
  const pendingDirectory = await sign(2, Date.now() - 1);
  return { id, device, machine, snapshot, master, sign,
    record: { user, device, key, master, sync: true, revision: 1, directory, pendingDirectory } };
}

async function withSecondary(t, a) {
  const device = crypto.randomUUID();
  const m = await sdk.OlmMachine.initialize(new sdk.UserId(a.id), new sdk.DeviceId(device));
  t.after(() => m.close());
  const profile = JSON.parse((await m.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload).body).device_keys;
  const snapshot = structuredClone(a.snapshot);
  snapshot.device_keys[a.id][device] = profile;
  const query = a.machine.queryKeysForUsers([new sdk.UserId(a.id)]);
  await a.machine.markRequestAsSent(query.id, query.type, JSON.stringify(snapshot));
  const peer = await a.machine.getDevice(new sdk.UserId(a.id), new sdk.DeviceId(device));
  const request = await peer.verify();
  Object.assign(profile.signatures[a.id], JSON.parse(request.body)[a.id][device].signatures[a.id]);
  return { snapshot, device };
}

test('R1 only expired, ordered, locally bound signed directories allow recovery', async t => {
  const a = await account(t), b = await account(t);
  const now = Date.now();
  const wrong = structuredClone(a.snapshot);
  wrong.device_keys[a.id][a.device].keys[`ed25519:${a.device}`] = b.record.key;
  for (const change of [{ sync: false }, { secondary: true }, { revision: 3 }, { key: b.record.key },
    { master: b.master }, { directory: b.record.directory }, { pendingDirectory: b.record.pendingDirectory },
    { directory: await a.sign(1, now - 2000, wrong) }, { pendingDirectory: await a.sign(2, now, wrong) },
    { directory: { ...a.record.directory, signature: b.record.directory.signature } },
    { pendingDirectory: { ...a.record.pendingDirectory, signature: b.record.pendingDirectory.signature } },
    ...[await a.sign(1, now), await a.sign(2, now + DAY), await a.sign(3, -1), await a.sign(4, null),
      await a.sign(Number.MAX_SAFE_INTEGER, now)].map(pendingDirectory => ({ pendingDirectory }))]) {
    await assert.rejects(restoreDirectory(a.machine, { ...a.record, ...change }, missing()));
  }
  await assert.rejects(restoreDirectory(b.machine, a.record, missing()));
});

test('R2 valid directory, old node, nonempty 404 and errors cannot offer recovery', async t => {
  const a = await account(t);
  const before = structuredClone(a.record);
  for (const response of [Response.json(await a.sign(3, Date.now() + DAY)), new Response(null, { status: 404 }),
    new Response('error', { status: 404, headers }), new Response(null, { status: 500, headers })]) {
    await assert.rejects(restoreDirectory(a.machine, a.record, response));
    assert.deepEqual(a.record, before);
  }
});

for (const removal of [false, true]) test(`R3 expired ${removal ? 'removal' : 'pairing'} lists revoked devices and signs only primary`, async t => {
  const a = await account(t);
  const second = await withSecondary(t, a);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const revision = now + 5;
  const directory = await a.sign(1, now - 1, removal ? second.snapshot : a.snapshot);
  const pendingDirectory = await a.sign(revision, now, removal ? a.snapshot : second.snapshot);
  const record = { ...a.record, directory, pendingDirectory };
  const before = structuredClone(record);
  const plan = await restoreDirectory(a.machine, record, missing());
  assert.deepEqual(plan.victims, [second.device]);
  const result = await verifyDirectory(await plan.sign(), a.id);
  assert.equal(result.master, a.master);
  assert.equal(result.revision, revision + 1);
  assert.equal(result.expiresAt, now + DAY);
  assert.deepEqual(result.snapshot, a.snapshot);
  assert.deepEqual(record, before);
});
