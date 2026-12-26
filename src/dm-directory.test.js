import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createDirectoryService } from './dm-directory.js';

function identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pin = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64').slice(0, -1);
  const id = '@alice:lan.invalid';
  const master = { user_id: id, usage: ['master'], keys: { [`ed25519:${pin}`]: pin } };
  return { pin, issue(revision, expiresAt = Date.now() + 60000) {
    const snapshot = { failures: {}, master_keys: { [id]: master }, device_keys: { [id]: {} }, self_signing_keys: {} };
    const payload = JSON.stringify({ type: 'lan.dm.directory.v1', id, revision, expiresAt, snapshot });
    return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64').slice(0, -2) };
  } };
}

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dm-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function client(dir, node = 'A') {
  const handle = createDirectoryService(dir, node);
  return async (method, body, status, options = {}) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method, url: '/dm/v1/directory', headers: { 'content-type': 'application/json' },
      socket: { encrypted: true }, ...options,
    });
    const headers = {};
    const res = {
      setHeader(name, value) { headers[name.toLowerCase()] = value; },
      end(value = '') { this.body = value; },
    };
    await handle(req, res);
    if (Array.isArray(status)) assert.ok(status.includes(res.statusCode));
    else assert.equal(res.statusCode, status);
    assert.equal(headers['cache-control'], 'no-store');
    if (status === 200) return JSON.parse(res.body);
    assert.equal(res.body, '');
    return { headers, status: res.statusCode };
  };
}

test('H-01 clock rollback never advertises a live directory as missing, including after restart', async t => {
  const dir = directory(t), request = client(dir), a = identity();
  const now = Date.now(), query = { pin: a.pin };
  t.mock.method(Date, 'now', () => now);
  const original = a.issue(1, now + 86400000);
  await request('PUT', original, 204);
  Date.now.mock.mockImplementation(() => now - 1000);
  for (const call of [request, client(dir)]) {
    const { status, headers } = await call('POST', query, [404, 503]);
    const put = await call('PUT', a.issue(2), 412, {
      headers: { 'content-type': 'application/json', 'if-none-match': '*' },
    });
    assert.deepEqual([status, headers['dm-directory-create'], put.status], [503, undefined, 412]);
  }
  Date.now.mock.mockImplementation(() => now);
  assert.deepEqual(await request('POST', query, 200), original);
  assert.deepEqual(await client(dir)('POST', query, 200), original);
});

test('R5 conditional creation serializes with writes and never replaces a live directory', async t => {
  const dir = directory(t), request = client(dir), a = identity();
  const options = { headers: { 'content-type': 'application/json', 'if-none-match': '*' } };
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const query = { pin: a.pin };
  const missing = await request('POST', query, 404);
  assert.equal(missing.headers['dm-directory-create'], 'if-none-match');
  const candidates = [a.issue(1), a.issue(2)];
  const results = await Promise.all(candidates.map(value => request('PUT', value, [204, 412], options)));
  assert.deepEqual(results.map(r => r.status).sort(), [204, 412]);
  const winner = candidates[results.findIndex(r => r.status === 204)];
  await request('PUT', winner, 412, options);
  await request('PUT', a.issue(5), 412, options);
  await request('PUT', a.issue(6), 400, { headers: { ...options.headers, 'if-none-match': 'bad' } });
  assert.deepEqual(await client(dir)('POST', query, 200), winner);
  Date.now.mock.mockImplementation(() => now + 60000);
  await request('PUT', a.issue(7), 204, options);
});

test('same account, independent masters and nodes; restart preserves signed revisions', async t => {
  const dir = directory(t);
  const request = client(dir);
  const a = identity(), b = identity();
  const first = a.issue(2), other = b.issue(1);
  await request('POST', { pin: a.pin }, 404);
  await request('PUT', first, 204);
  await request('PUT', first, 204);
  await request('PUT', other, 204);
  await client(dir, 'B')('POST', { pin: a.pin }, 404);
  const restart = client(dir);
  await restart('PUT', a.issue(1), 409);
  await restart('PUT', a.issue(2, Date.now() + 90000), 409);
  assert.deepEqual(await restart('POST', { pin: a.pin }, 200), first);
  assert.deepEqual(await restart('POST', { pin: b.pin }, 200), other);
});

test('invalid signature, revision and expiry; expiry is exclusive', async t => {
  const request = client(directory(t));
  const { issue, pin } = identity();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const valid = issue(1, now + 86400000);
  await request('PUT', { ...valid, signature: identity().issue(1).signature }, 400);
  await request('PUT', issue(0), 400);
  await request('PUT', issue(1, now), 400);
  await request('PUT', issue(1, now + 86400001), 400);
  await request('PUT', valid, 204);
  Date.now.mock.mockImplementation(() => now + 86400000);
  await request('POST', { pin }, 404);
});

test('concurrent updates preserve all masters and highest revision on disk', async t => {
  const dir = directory(t);
  const request = client(dir);
  const a = identity(), b = identity();
  const latest = a.issue(3), other = b.issue(1);
  await Promise.all([request('PUT', latest, 204), request('PUT', other, 204),
    request('PUT', a.issue(2), [204, 409])]);
  const restart = client(dir);
  assert.deepEqual(await restart('POST', { pin: a.pin }, 200), latest);
  assert.deepEqual(await restart('POST', { pin: b.pin }, 200), other);
});

test('only HTTPS JSON requests on the exact route, bounded even without Content-Length', async t => {
  const request = client(directory(t));
  await request('GET', {}, 405);
  await request('POST', {}, 404, { url: '/dm/v1/directory?pin=private' });
  await request('POST', {}, 403, { socket: {} });
  await request('POST', {}, 415, { headers: {} });
  await request('POST', { pin: 'private' }, 400);
  await request('POST', { pin: 'a'.repeat(1024) }, 413);
  await request('PUT', { payload: 'x'.repeat(65536) }, 413);
});

test('full cache permits updates and reclaims expired entries', async t => {
  const request = client(directory(t));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = identity(), b = identity();
  await request('PUT', a.issue(1), 204);
  for (let i = 1; i < 128; i++) await request('PUT', identity().issue(1, now + 1000), 204);
  await request('PUT', b.issue(1), 507);
  await request('PUT', a.issue(2), 204);
  Date.now.mock.mockImplementation(() => now + 1000);
  await request('PUT', b.issue(1), 204);
});

test('failed persistence leaves the previous version visible and permits retry', async t => {
  const dir = directory(t);
  const path = join(dir, 'data');
  const backup = join(dir, 'backup');
  const request = client(path);
  const a = identity(), first = a.issue(1), next = a.issue(2);
  await request('PUT', first, 204);
  renameSync(path, backup);
  writeFileSync(path, 'blocked');
  await request('PUT', next, 503);
  assert.deepEqual(await request('POST', { pin: a.pin }, 200), first);
  rmSync(path);
  renameSync(backup, path);
  await request('PUT', next, 204);
  assert.deepEqual(await client(path)('POST', { pin: a.pin }, 200), next);
});

test('corrupt storage is not silently replaced', async t => {
  const dir = directory(t);
  const a = identity();
  await client(dir)('PUT', a.issue(2), 204);
  writeFileSync(join(dir, readdirSync(dir)[0]), '{');
  const restart = client(dir);
  await restart('PUT', a.issue(1), 503);
  await restart('POST', { pin: a.pin }, 503);
});
