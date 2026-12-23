import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { once } from 'node:events';
import * as directory from './dm-directory.mjs';
const { openDirectory } = directory;

const bob = ['bob', 'phone', 1];
const keys = { k1: { key: 'synthetic-one' } };
if (!isMainThread) {
  const db = openDirectory(workerData);
  parentPort.postMessage('ready');
  parentPort.once('message', () => {
    try { parentPort.postMessage(db.claim(...bob)); } finally { db.close(); }
  });
} else {
  test('only one of two concurrent claimants gets the last key, including after a restart', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dm-directory-'));
    const file = join(dir, 'test.db');
    const workers = [];
    t.after(async () => {
      await Promise.all(workers.map(w => w.terminate()));
      await rm(dir, { recursive: true, force: true });
    });
    const home = openDirectory(file);
    home.publish(...bob, keys);
    home.close();
    assert.throws(() => home.claim(...bob), /statement has been finalized|closed|not open/i);
    await Promise.all([1, 2].map(async () => {
      const worker = new Worker(new URL(import.meta.url), { workerData: file });
      workers.push(worker);
      assert.deepEqual(await once(worker, 'message'), ['ready']);
    }));
    const results = await Promise.all(workers.map(async worker => {
      const result = once(worker, 'message');
      worker.postMessage('claim');
      return (await result)[0];
    }));
    assert.deepEqual(results.filter(Boolean), [keys]);
    assert.equal(results.filter(r => r === null).length, 1);
    const reopened = openDirectory(file);
    try {
      reopened.publish(...bob, { ...keys, alias: keys.k1 });
      assert.equal(reopened.claim(...bob), null);
    } finally { reopened.close(); }
  });

  test('unavailable home waits for reconnect without using a cached key', async () => {
    const db = openDirectory(':memory:');
    try {
      db.publish(...bob, keys);
      const request = directory.pendingClaim(...bob);
      assert.equal(await request.attempt(null), 'waiting');
      const offline = { claim: async () => { throw Object.assign(Error('offline'), { code: 'ENETUNREACH' }); } };
      assert.equal(await request.attempt(offline), 'waiting');
      assert.deepEqual(await Promise.all([request.attempt(db), request.attempt(db)]), [keys, 'pending']);
      assert.equal(await request.attempt(db), 'finished');
      assert.equal(db.claim(...bob), null);
    } finally { db.close(); }
  });

  test('stale directory, revoked device and same device name on another account', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'dm-revoke-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'test.db');
    const db = openDirectory(file);
    const peer = openDirectory(file);
    try {
      db.publish(...bob, keys);
      db.publish('alice', 'phone', 1, { a: { key: 'alice-key' } });
      assert.equal(db.claim('bob', 'phone', 2), null);
      db.revoke('bob', 'phone', 2);
      peer.publish(...bob, keys);
      peer.publish('bob', 'phone', 2, { other: { key: 'another' } });
      assert.equal(peer.claim(...bob), null);
      assert.equal(peer.claim('bob', 'phone', 2), null);
      assert.deepEqual(db.claim('alice', 'phone', 1), { a: { key: 'alice-key' } });
    } finally { peer.close(); db.close(); }
  });
}
