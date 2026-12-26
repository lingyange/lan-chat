// Isolated SDK experiment. No application pages, peers or production identities.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devtools } from './browser-chat.mjs';
import { openDirectory, pendingClaim } from './dm-directory.mjs';

assert(process.argv[2], 'usage: node scripts/browser-dm.mjs <temporary npm prefix>');
const sdk = join(process.argv[2], 'node_modules/@matrix-org/matrix-sdk-crypto-wasm');
assert.equal(JSON.parse(await readFile(join(sdk, 'package.json'))).version, '19.3.1');
const assets = new Map([['/', ['text/html', '<!doctype html><title>DM test</title>']]]);
assets.set('/dm-directory.js', ['text/javascript', await readFile(new URL('../public/dm-directory.js', import.meta.url))]);
for (const file of ['index.mjs', 'pkg/matrix_sdk_crypto_wasm_bg.js', 'pkg/matrix_sdk_crypto_wasm_bg.wasm']) {
  assets.set('/' + file, [file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', await readFile(join(sdk, file))]);
}
const server = createServer((req, res) => {
  const asset = assets.get(req.url);
  if (!asset) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': asset[0], 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'" });
  res.end(asset[1]);
});
const root = await mkdtemp(join(tmpdir(), 'dm-test-'));
let active;
function interrupt() {
  process.exitCode = 1;
  active?.kill('SIGTERM');
}
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

async function device(name, action, input = null) {
  assert(!process.exitCode, 'interrupted');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless', '--remote-debugging-pipe', `--user-data-dir=${join(root, name)}`, '--no-first-run',
    '--disable-background-networking', '--disable-sync', '--no-default-browser-check', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  active = chrome;
  await once(chrome, 'spawn');
  const { call } = devtools(chrome);
  try {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.navigate', { url }, sessionId);
    const deadline = Date.now() + 5000;
    while (true) {
      const { result } = await call('Runtime.evaluate', { expression: 'document.title' }, sessionId);
      if (result.value === 'DM test') break;
      assert(Date.now() < deadline, 'fixture did not load');
    }
    const { result, exceptionDetails } = await call('Runtime.evaluate', {
      expression: `(async () => {
        const sdk = await import('/index.mjs');
        await sdk.initAsync();
        const machine = await sdk.OlmMachine.initialize(new sdk.UserId('@${name}:test.invalid'),
          new sdk.DeviceId('${name}'), 'test-store', 'synthetic-test-only');
        const { signDirectory } = await import('/dm-directory.js');
        try { return await (${action})(sdk, machine, ${JSON.stringify(input)}, ${openTrust}, signDirectory); }
        finally { machine.close(); }
      })()`, awaitPromise: true, returnByValue: true,
    }, sessionId);
    if (exceptionDetails) throw Error(`${name}: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
    return result.value;
  } finally {
    const timer = setTimeout(() => chrome.kill('SIGKILL'), 5000);
    try {
      await call('Browser.close').catch(() => {});
      if (chrome.exitCode === null && !chrome.signalCode) await once(chrome, 'exit');
    } finally { clearTimeout(timer); active = null; }
    assert.equal(chrome.exitCode, 0, 'Chrome failed to close cleanly');
  }
}

async function publish(sdk, machine) {
  const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
  const body = JSON.parse(upload.body);
  await machine.markRequestAsSent(upload.id, upload.type, JSON.stringify({ one_time_key_counts: {
    signed_curve25519: Object.keys(body.one_time_keys).length,
  } }));
  return body;
}

async function send(sdk, machine, bundle) {
  const user = '@bob:test.invalid';
  const bob = () => new sdk.UserId(user);
  const query = machine.queryKeysForUsers([bob()]);
  await machine.markRequestAsSent(query.id, query.type, JSON.stringify({ failures: {}, device_keys: {
    [user]: { bob: bundle.device_keys },
  } }));
  const claim = await machine.getMissingSessions([bob()]);
  if (!claim) throw Error('expected first contact to request a key');
  const keys = bundle.one_time_keys ? { [user]: { bob: bundle.one_time_keys } } : {};
  await machine.markRequestAsSent(claim.id, claim.type, JSON.stringify({ failures: {}, one_time_keys: keys }));
  const target = await machine.getDevice(bob(), new sdk.DeviceId('bob'));
  const file = sdk.Attachment.encrypt(new Uint8Array([0, 1, 127, 255]));
  const content = await target.encryptToDeviceEvent('org.lanchat.test', {
    body: 'synthetic offline greeting', info: file.mediaEncryptionInfo,
  });
  return { event: { type: 'm.room.encrypted', sender: '@alice:test.invalid', content: JSON.parse(content) },
    bytes: Array.from(file.encryptedData) };
}

async function receive(sdk, machine, packet) {
  const [event] = await machine.receiveSyncChanges(JSON.stringify([packet.event]), new sdk.DeviceLists(), new Map());
  if (event instanceof sdk.UTDToDeviceEvent) return 'unable-to-decrypt';
  if (!(event instanceof sdk.DecryptedToDeviceEvent)) throw Error('missing or unexpected SDK event');
  const { content } = JSON.parse(event.rawEvent);
  const bytes = sdk.Attachment.decrypt(new sdk.EncryptedAttachment(new Uint8Array(packet.bytes), content.info));
  return { body: content.body, bytes: Array.from(bytes) };
}

// Single synthetic sender. Revision and first fingerprint are trusted fixture inputs.
async function openTrust(id, envelope, initialPin, now, replace = false) {
  const { checkDirectory } = await import('/dm-directory.js');
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('dm-test-trust', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('contacts');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await checkDirectory(db, id, envelope, initialPin, () => now, replace);
  } finally { db.close(); }
}

async function pairing(sdk, primary, input, trust, signDirectory) {
  const user = () => new sdk.UserId('@primary:test.invalid');
  const secondary = await sdk.OlmMachine.initialize(user(), new sdk.DeviceId('secondary'));
  const sender = await sdk.OlmMachine.initialize(new sdk.UserId('@sender:test.invalid'), new sdk.DeviceId('sender'));
  try {
    const devices = {};
    const oneTime = {};
    for (const machine of [primary, secondary]) {
      const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
      const body = JSON.parse(upload.body);
      devices[body.device_keys.device_id] = body.device_keys;
      oneTime[body.device_keys.device_id] = Object.fromEntries(Object.entries(body.one_time_keys).slice(0, 1));
      await machine.markRequestAsSent(upload.id, upload.type, JSON.stringify({ one_time_key_counts: {
        signed_curve25519: Object.keys(body.one_time_keys).length,
      } }));
    }
    const bootstrap = await primary.bootstrapCrossSigning(true);
    const keys = JSON.parse(bootstrap.uploadSigningKeysRequest.body);
    const id = user().toString();
    const directory = { failures: {}, device_keys: { [id]: devices },
      master_keys: { [id]: keys.master_key }, self_signing_keys: { [id]: keys.self_signing_key },
      user_signing_keys: { [id]: keys.user_signing_key } };
    function mergeSignatures(upload, name) {
      const signed = JSON.parse(upload.body)[id]?.[name];
      if (signed) Object.assign(devices[name].signatures[id], signed.signatures[id]);
    }
    mergeSignatures(bootstrap.uploadSignaturesRequest, 'primary');
    for (const machine of [primary, secondary]) {
      const query = machine.queryKeysForUsers([user()]);
      await machine.markRequestAsSent(query.id, query.type, JSON.stringify(directory));
    }
    const peer = () => primary.getDevice(user(), new sdk.DeviceId('secondary'));
    if ((await peer()).isVerified()) throw Error('unexpected initial trust');
    // Simulate an out-of-band fingerprint check, independent of later directory updates.
    const initialPin = Object.values(keys.master_key.keys)[0];
    let revision = 1;
    let now = 99;
    let expiresAt = 100;
    let altered;
    let replay;
    async function issue(version) {
      const { user_signing_keys, ...snapshot } = directory;
      return signDirectory(primary, version, expiresAt, snapshot);
    }
    async function sendBatch(body, original) {
      const envelope = replay ?? await issue(revision);
      if (altered) {
        const received = JSON.parse(envelope.payload);
        altered(received);
        envelope.payload = JSON.stringify(received);
      }
      const { pin: pinned, snapshot: publicDirectory } = await trust(id, envelope, revision === 1 ? initialPin : undefined, now);
      const query = sender.queryKeysForUsers([user()]);
      await sender.markRequestAsSent(query.id, query.type, JSON.stringify(publicDirectory));
      const identity = await sender.getIdentity(user());
      if (!identity || Object.values(JSON.parse(identity.masterKey).keys)[0] !== pinned) throw Error('identity mismatch');
      const claim = !original && await sender.getMissingSessions([user()]);
      if (claim) {
        await sender.markRequestAsSent(claim.id, claim.type, JSON.stringify({ failures: {}, one_time_keys: { [id]: oneTime } }));
      }
      const packets = Object.create(null);
      for (const device of (await sender.getUserDevices(user())).devices()) {
        const name = device.deviceId.toString();
        if (device.isDeleted() || !device.isCrossSignedByOwner()) continue;
        if (original) {
          if (original[name]) packets[name] = original[name];
          continue;
        }
        packets[name] = { sender: '@sender:test.invalid', type: 'm.room.encrypted',
          content: JSON.parse(await device.encryptToDeviceEvent('org.lanchat.test', { body })) };
      }
      return Object.freeze(packets);
    }
    const first = await issue(revision);
    const result = await trust(id, first, undefined, now).then(() => 'allowed', error => error.message);
    if (result !== 'verification required') throw Error('first contact accepted without fingerprint');
    const before = await sendBatch('before');
    if (before.secondary) throw Error('unpaired device received history');
    async function deliver(machine, request, now = Date.now()) {
      const messages = JSON.parse(request.body).messages[id];
      const content = messages[machine.deviceId.toString()] ?? messages['*'];
      if (!content) throw Error('missing verification recipient');
      if (request.event_type === 'm.key.verification.request') {
        const { transaction_id: flow, timestamp } = content;
        if (!flow || !Number.isSafeInteger(timestamp) || timestamp > now || now - timestamp >= 600_000) return;
        if (invites.has(flow)) return;
        invites.add(flow);
      }
      const event = { sender: id, type: request.event_type, content };
      await machine.receiveSyncChanges(JSON.stringify([event]), new sdk.DeviceLists(), new Map());
      if (request.event_type === 'm.key.verification.request') return machine.getVerificationRequest(user(), content.transaction_id);
    }
    const { QrCodeScanV1, QrCodeShowV1, ReciprocateV1 } = sdk.VerificationMethod;
    // Single recipient and account in this fixture; no persistent replay cache.
    const invites = new Set();
    const [expired, stale] = (await peer()).requestVerification([QrCodeScanV1, ReciprocateV1]);
    if (await deliver(secondary, stale, Date.now() + 600_000) || secondary.getVerificationRequest(user(), expired.flowId)) {
      throw Error('expired invite accepted');
    }
    expired.cancel();
    const [cancelled, start] = (await peer()).requestVerification([QrCodeScanV1, ReciprocateV1]);
    const abandoned = await deliver(secondary, start);
    await deliver(primary, abandoned.cancel());
    if (await deliver(secondary, start)) throw Error('cancelled invite reopened');
    if (!cancelled.isCancelled() || !abandoned.isCancelled() || (await peer()).isVerified()) {
      throw Error('cancelled verification not rejected');
    }
    const [scan, request] = (await peer()).requestVerification([QrCodeScanV1, ReciprocateV1]);
    if (!await secondary.getDevice(user(), new sdk.DeviceId('primary'))) throw Error('primary missing from directory');
    const show = await deliver(secondary, request);
    if (await deliver(secondary, request)) throw Error('duplicate invite accepted');
    await deliver(primary, show.acceptWithMethods([QrCodeShowV1, ReciprocateV1]));
    const shown = await show.generateQrCode();
    const scanned = await scan.scanQrCode(sdk.QrCodeScan.fromBytes(shown.toBytes()));
    await deliver(secondary, scanned.reciprocate());
    if (!shown.hasBeenScanned() || (await peer()).isVerified()) throw Error('invalid pre-confirmation state');
    await deliver(primary, shown.confirmScanning());
    for (const outgoing of await primary.outgoingRequests()) {
      if (outgoing.event_type === 'm.key.verification.done') await deliver(secondary, outgoing);
      if (outgoing.type === sdk.RequestType.SignatureUpload) {
        mergeSignatures(outgoing, 'secondary');
      }
    }
    if (!shown.isDone() || !scanned.isDone()) throw Error('incomplete QR flow');
    const refresh = secondary.queryKeysForUsers([user()]);
    await secondary.markRequestAsSent(refresh.id, refresh.type, JSON.stringify(directory));
    const verified = (await peer()).isVerified() && (await secondary.getIdentity(user())).isVerified()
      && (await secondary.getDevice(user(), new sdk.DeviceId('primary'))).isVerified()
      && (await secondary.getDevice(user(), new sdk.DeviceId('secondary'))).isCrossSignedByOwner();
    if (!verified) return false;
    revision++;
    const after = await sendBatch('after');
    const paired = structuredClone(directory);
    const retry = await sendBatch('before', before);
    if (retry.secondary || retry.primary !== before.primary) throw Error('retry changed original delivery');
    delete devices.secondary;
    revision++;
    const removed = await sendBatch('removed');
    const pending = await sendBatch('after', after);
    if (pending.secondary || pending.primary !== after.primary) throw Error('retry retained revoked device');
    if (!after.secondary || removed.secondary) throw Error('incorrect recipient snapshot');
    async function read(machine, packet) {
      const [event] = await machine.receiveSyncChanges(JSON.stringify([packet]), new sdk.DeviceLists(), new Map());
      if (event instanceof sdk.UTDToDeviceEvent) return null;
      if (!(event instanceof sdk.DecryptedToDeviceEvent)) throw Error('unexpected message type');
      return JSON.parse(event.rawEvent).content.body;
    }
    for (const [batch, expected] of [[before, 'before'], [after, 'after'], [removed, 'removed']]) {
      if (await read(primary, batch.primary) !== expected) throw Error('primary missing message');
      if (await read(secondary, batch.secondary ?? batch.primary) !== (expected === 'after' ? 'after' : null)) {
        throw Error('secondary message isolation failed');
      }
    }
    async function expectStopped(reason) {
      for (const original of [undefined, after]) {
        try { await sendBatch('blocked', original); }
        catch (error) {
          if (error.message === reason) continue;
          throw error;
        }
        throw Error(`delivery continued: ${reason}`);
      }
    }
    for (altered of [
      value => { value.revision++; },
      value => { value.expiresAt++; },
      value => { value.snapshot.device_keys[id] = {}; },
      value => { value.id = '@other:test.invalid'; },
    ]) await expectStopped('invalid directory signature');
    altered = undefined;
    now = expiresAt;
    await expectStopped('expired directory');
    expiresAt++;
    await expectStopped('directory conflict');
    revision++;
    if (!(await sendBatch('renewed', after)).primary) throw Error('renewal failed');
    const current = structuredClone(directory);
    Object.assign(directory, paired);
    revision--;
    await expectStopped('stale directory');
    revision++;
    await expectStopped('directory conflict');
    Object.assign(directory, current);
    const control = await sender.bootstrapCrossSigning(true);
    const controlKey = JSON.parse(control.uploadSigningKeysRequest.body).master_key;
    const controlId = controlKey.user_id;
    const controlSnapshot = { master_keys: { [controlId]: controlKey } };
    const signedControl = await signDirectory(sender, 1, expiresAt, controlSnapshot);
    await trust(controlId, signedControl, Object.values(controlKey.keys)[0], now);
    altered = value => { value.snapshot.master_keys[id] = { ...controlKey, user_id: id }; };
    await expectStopped('invalid directory signature');
    altered = undefined;
    if (!(await sendBatch('unchanged', after)).primary) throw Error('invalid signature locked trusted contact');
    const versions = await Promise.all([revision - 1, revision, revision + 1].map(issue));
    const replacement = await primary.bootstrapCrossSigning(true);
    const changed = JSON.parse(replacement.uploadSigningKeysRequest.body);
    directory.master_keys[id] = changed.master_key;
    directory.self_signing_keys[id] = changed.self_signing_key;
    await expectStopped('identity mismatch');
    replay = versions[1];
    await expectStopped('verification required');
    return { id, versions, controlId, signedControl, controlPin: Object.values(controlKey.keys)[0], now,
      next: await issue(1), nextPin: Object.values(changed.master_key.keys)[0] };
  } finally { sender.close(); secondary.close(); }
}

async function restoredTrust(sdk, machine, { id, versions, controlId, signedControl, controlPin, now, next, nextPin }, trust) {
  const { pin } = await trust(controlId, signedControl, undefined, now);
  if (pin !== controlPin) throw Error('missing control identity');
  const outcomes = [];
  for (const envelope of versions) {
    try { await trust(id, envelope, undefined, now); outcomes.push('allowed'); }
    catch (error) { outcomes.push(error.message); }
  }
  for (const [envelope, fingerprint, replace] of [[next, nextPin, false], [next, controlPin, true],
    [next, nextPin, true], [versions[2], undefined, false], [next, undefined, false]]) {
    try { outcomes.push((await trust(id, envelope, fingerprint, now, replace)).pin === nextPin ? 'new' : 'old'); }
    catch (error) { outcomes.push(error.message); }
  }
  return outcomes;
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const state = await device('primary', pairing);
  assert(state, 'secondary not verified after pairing');
  assert.deepEqual(await device('primary', restoredTrust, state),
    ['stale directory', 'verification required', 'verification required', 'identity mismatch', 'identity mismatch',
      'new', 'retired identity', 'new']);
  console.log('PASS SDK master signatures, independent pin, directory tampering, expiry, renewal, rollback, conflict and persistent identity lock after Chrome restart');
  console.log('PASS fixture invite expiry and dedup, SDK QR cancellation and trust sync, synthetic recipients and retries');
  const bundle = await device('bob', publish);
  const home = openDirectory(join(root, 'home.db'));
  const target = ['@bob:test.invalid', 'bob', 1];
  let first;
  try {
    home.publish(...target, bundle.one_time_keys);
    const request = pendingClaim(...target);
    assert.equal(await request.attempt(null), 'waiting');
    first = await request.attempt(home);
    const second = home.claim(...target);
    assert(first && second && Object.keys(first)[0] !== Object.keys(second)[0], 'repeated first key from the same device');
  } finally { home.close(); }
  await assert.rejects(device('missing', send, { device_keys: bundle.device_keys }), /valid Olm session/);
  console.log('PASS missing one-time key blocks first contact');
  const packet = await device('alice', send, { device_keys: bundle.device_keys, one_time_keys: first });
  assert(!JSON.stringify(packet).includes('synthetic offline greeting'));
  assert.notDeepEqual(packet.bytes, [0, 1, 127, 255]);
  assert.equal(await device('other', receive, packet), 'unable-to-decrypt');
  assert.deepEqual(await device('bob', receive, packet), { body: 'synthetic offline greeting', bytes: [0, 1, 127, 255] });
  console.log('PASS offline first contact, wrong device rejected, restart and attachment');
} finally {
  server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
