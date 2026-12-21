import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Server } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { startNode } from './node.js';
import { createIdentity } from './identity.js';
import { createHistory } from './history.js';
import { encrypt } from './crypto.js';
import { createHistorySync } from './history.sync.js';

const host = '127.0.0.1';
const row = (id, channel = 'general') => ({ id, channel, clientId: 'alice', nick: 'A', text: 'synthetic', ts: 1 });

test('failed sync commit logs no hostile error code or name and sends no notification', t => {
  const lines = [], sent = [];
  t.mock.method(console, 'warn', (...args) => lines.push(args.join(' ')));
  const sync = createHistorySync({ history: {
    select: () => new Map(),
    merge: () => { throw Object.assign(new Error('CANARY_SYNC_MESSAGE'), { code: 'CANARY_SYNC_CODE', name: 'CANARY_SYNC_NAME' }); },
  }, send: m => sent.push(m), notify: () => assert.fail('failed commit must not notify') });
  t.after(() => sync.close());
  sync.start('general');
  sync.receive({ ...sent.pop(), op: 'manifest', entries: [{ id: 'synthetic', recalled: false }], next: null });
  sync.receive({ ...sent.pop(), op: 'page', messages: [row('synthetic')] });
  assert.equal(sent.length, 0);
  assert.match(lines.join('\n'), /history/);
  assert.doesNotMatch(lines.join('\n'), /CANARY_SYNC_/);
});
function proof(key, msgId, channel = 'general', clientId = 'alice') {
  const ts = Date.now();
  return { msgId, channel, clientId, ts, pub: key.pubB64, sig: key.sign(`recall|${channel}|${clientId}|${msgId}|${ts}`) };
}
async function wait(check) {
  for (let i = 0; i < 150 && !check(); i++) await delay(20);
}
function hello(ws, key, clientId = 'alice', nick = 'A') {
  return new Promise(resolve => {
    const h = data => {
      const m = JSON.parse(data);
      if (m.type !== 'challenge') return;
      ws.off('message', h);
      const sig = key.sign(`hello|${clientId}|${nick}|${key.pubB64}|${m.challenge}`);
      ws.send(JSON.stringify({ type: 'hello', clientId, nick, pub: key.pubB64, challenge: m.challenge, sig }));
      resolve(m.challenge);
    };
    ws.on('message', h);
  });
}
function challengeOf(ws) {
  return new Promise(resolve => {
    const h = data => {
      const m = JSON.parse(data);
      if (m.type !== 'challenge') return;
      ws.off('message', h);
      resolve(m.challenge);
    };
    ws.on('message', h);
  });
}
async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sync-'));
  const env = process.env;
  process.env = { ...env, CHANNEL_PASSES: '{}', STORAGE_PASSPHRASE: '', WIRE_SECRET: '', TLS_PEERS: '', TLS: '' };
  const nodes = new Set();
  t.after(() => {
    for (const n of nodes) n.close();
    process.env = env;
    rmSync(dataDir, { recursive: true, force: true });
  });
  async function address(id) {
    const s = new Server().listen(0, host);
    await once(s, 'listening');
    const port = s.address().port;
    await new Promise(resolve => s.close(resolve));
    return { id, host, port };
  }
  const a = await address('a'), b = await address('b');
  async function start(self, other) {
    const n = await startNode({ cfg: { self, peers: [other] }, dataDir, publicDir: dataDir, shareDir: dataDir,
      listenHost: host, discoveryEnabled: false });
    nodes.add(n);
    return n;
  }
  const key = createIdentity({ dataDir, nodeId: 'alice' });
  const seed = (id, general) => writeFileSync(join(dataDir, `history-${id}.json`), JSON.stringify({ v: 1, channels: { general } }));
  return { dataDir, a, b, start, key, seed };
}

test('same timestamp history crosses 500, then catches up both ways after restart', async t => {
  const { a, b, start, seed } = await fixture(t);
  seed('a', Array.from({ length: 600 }, (_, i) => row(`m${i}`)));
  seed('b', [row('local')]);
  const x = await start(a, b), y = await start(b, a);
  await wait(() => y.history.list().length === 601 && x.history.list().length === 601);
  const rows = y.history.list();
  assert.equal(rows.length, 601);
  assert.equal(new Set(rows.map(r => r.id)).size, 601);
  assert.equal(x.history.list().length, 601);
  y.close();
  x.history.append(row('offline'));
  const z = await start(b, a);
  await wait(() => z.history.list().length === 602);
  assert.equal(z.history.list().length, 602);
});

test('offline signed recall reaches a known ID; wrong author and bare ID do not', async t => {
  const { a, b, start, seed, key } = await fixture(t);
  const knownId = 'known';
  const originals = [knownId, 'other', 'bare'].map(id => ({ ...row(id), pub: key.pubB64 }));
  seed('b', originals);
  seed('a', originals.map((r, i) => ({ ...r, recalled: true, rec: i === 2 ? {} : proof(key, r.id, 'general', i ? 'bob' : 'alice') })));
  await start(a, b);
  const y = await start(b, a);
  await wait(() => y.history.list()[0].recalled);
  const rows = y.history.list();
  assert.equal(rows.find(r => r.id === knownId).recalled, true);
  assert.ok(!rows[1].recalled && !rows[2].recalled);
});

test('recall rollback, retry, restart and late author check', async t => {
  const { dataDir, key } = await fixture(t);
  const open = () => createHistory({ dataDir, nodeId: 'storage' });
  const h = open(), rec = proof(key, 'late');
  h.append({ ...row('known'), pub: key.pubB64 });
  const obstacle = join(dataDir, 'history-storage.json.bak');
  mkdirSync(obstacle);
  assert.throws(() => h.recall('known', 'general', proof(key, 'known')));
  assert.ok(!h.list()[0].recalled);
  assert.throws(() => h.recall('late', 'general', rec));
  assert.equal(h.list().length, 1);
  rmSync(obstacle, { recursive: true });
  h.recall('late', 'general', rec);
  h.recall('late', 'general', rec);
  h.recall('other', 'general', proof(key, 'other', 'general', 'bob'));
  const next = open();
  next.append({ ...row('late'), pub: key.pubB64 });
  next.append(row('other'));
  assert.equal(next.list().length, 3);
  assert.deepEqual(next.list()[1].rec, rec);
  assert.equal(next.list()[1].recalled, true);
  assert.ok(!next.list()[2].recalled);
});

test('join pulls both ways; no unsolicited browser reply, private rows or recalled body', async t => {
  const { a, b, start, key, seed } = await fixture(t);
  seed('a', [{ ...row('hidden'), pub: key.pubB64, text: 'DO_NOT_SEND', recalled: true, rec: proof(key, 'hidden') },
    ...Array.from({length: 55}, (_, i) => row(`item${i}`)),
    { ...row('end'), pub: key.pubB64, text: 'DO_NOT_SEND', recalled: true, rec: proof(key, 'end') }]);
  const x = await start(a, b), y = await start(b, a);
  await wait(() => y.history.list().length === 57);
  x.history.append(row('one', 'room'));
  y.history.append(row('two', 'room'));
  const ws = new WebSocket(`ws://${host}:${a.port}`);
  t.after(() => ws.terminate());
  const frames = [];
  ws.on('message', data => frames.push(JSON.parse(data)));
  const hi = hello(ws, key);
  await once(ws, 'open');
  await hi;
  const send = m => ws.send(JSON.stringify(m));
  send({ type: 'broadcast', kind: 'history-sync-reply', src: 'b', id: 'fake', ts: 1, path: [], ttl: 5,
    channel: 'general', messages: [row('injected')] });
  send({ type: 'switch_channel', channel: 'priv:room' });
  send({ type: 'switch_channel', channel: 'room' });
  await wait(() => [x,y].every(n => n.history.list('room').length === 2));
  for (const n of [x,y]) {
    assert.equal(n.history.list('room').length, 2);
    assert.equal(n.history.list('general').length, 57);
  }
  assert.ok(frames.find(m => m.type === 'history').messages.length <= 50);
  assert.ok(!JSON.stringify([frames, y.history.list()]).includes('DO_NOT_SEND'));
  assert.ok(!frames.some(m => m.channel === 'priv:room'));
});

test('bounded pages, append mid-round, stale and unsolicited frames, failed page retry', async t => {
  const { dataDir, seed, key } = await fixture(t);
  const { createHistorySync } = await import('./history.sync.js');
  seed('a', Array.from({ length: 80 }, (_, i) => ({ ...row(`large${i}`), text: '\0'.repeat(4000) })));
  const source = createHistory({ dataDir, nodeId: 'a' }), target = createHistory({ dataDir, nodeId: 'b' });
  const queue = [];
  const side = history => createHistorySync({ history, verify: key.verify, notify() {}, send(m) {
    assert.ok(Buffer.byteLength(JSON.stringify(m)) <= 128 * 1024);
    queue.push(m);
  } });
  const x = side(source), y = side(target);
  y.start('priv:room');
  assert.equal(queue.length, 0);
  y.start('general');
  x.receive(queue.shift());
  const first = queue.shift();
  y.receive(first);
  y.receive(first);
  assert.equal(queue.length, 1);
  x.receive(queue.shift());
  const page = queue.shift();
  y.receive({ ...page, channel: 'wrong' });
  y.receive({ ...page, messages: [row('injected')] });
  y.receive({ ...page, messages: page.messages.map(m => ({ ...m, channel: 'other' })) });
  assert.equal(target.list().length, 0);
  const obstacle = join(dataDir, 'history-b.json');
  mkdirSync(obstacle);
  y.receive(page);
  assert.equal(queue.length, 0);
  assert.equal(target.list().length, 0);
  rmSync(obstacle, { recursive: true });
  y.start('general');
  y.receive(page);
  assert.equal(target.list().length, 0);
  x.receive(queue.shift());
  source.append(row('during'));
  for (let i = 0; queue.length && i < 200; i++) {
    y.receive(queue.shift());
    if (queue.length) x.receive(queue.shift());
  }
  assert.equal(target.list().length, 81);
  assert.equal(queue.length, 0);
});

test('legacy only accepts a single requested window on the original outbound socket', { timeout: 6000 }, async t => {
  const { a, b, start } = await fixture(t);
  const old = new WebSocketServer({ host, port: b.port });
  await once(old, 'listening');
  t.after(() => { for (const ws of old.clients) ws.terminate(); old.close(); });
  const request = Promise.withResolvers();
  old.on('connection', ws => ws.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.kind === 'history-sync-request') request.resolve([m, ws]);
  }));
  const x = await start(a, b);
  const [req, trusted] = await request.promise;
  assert.equal(req.channel, 'general');
  const back = new WebSocket(`ws://${host}:${a.port}`);
  await once(back, 'open');
  t.after(() => back.terminate());
  const reply = (ws, messages) => ws.send(JSON.stringify({ ...req, kind: 'history-sync-reply', src: 'b', messages }));
  reply(back, [row('spoofed')]);
  back.ping();
  await once(back, 'pong');
  assert.deepEqual(x.history.list(), []);
  reply(trusted, [row('old'), { ...row('bad'), recalled: true }, row('foreign', 'other')]);
  reply(trusted, [row('unsolicited')]);
  trusted.ping();
  await once(trusted, 'pong');
  assert.deepEqual(x.history.list().map(r => r.id), ['old']);
});

test('browser proof survives restart and encrypted sync; wrong key and forged live recall fail', async t => {
  const { dataDir, a, b, start, key, seed } = await fixture(t);
  process.env.WIRE_SECRET = 'synthetic wire only';
  const impostor = createIdentity({ dataDir, nodeId: 'impostor' });
  const x = await start(a, b);
  const ws = new WebSocket(`ws://${host}:${a.port}`);
  t.after(() => ws.terminate());
  const hi = hello(ws, key);
  await once(ws, 'open');
  const send = m => ws.send(JSON.stringify(m));
  await hi;
  const chat = { type: 'chat', ...row('signed'), pub: key.pubB64, sig: key.sign('chat|general|alice|A|synthetic|1|signed') };
  send(chat);
  const fake = { type: 'broadcast', kind: 'recall', src: 'b', path: ['b'], ttl: 1 };
  send({ ...fake, id: 'fake', ...proof(impostor, chat.id) });
  send({ ...fake, id: 'bad', ...proof(key, 'elsewhere'), msgId: chat.id });
  ws.ping();
  await once(ws, 'pong');
  assert.equal(x.history.list()[0].pub, key.pubB64);
  assert.ok(!x.history.list()[0].recalled);
  seed('b', x.history.list());
  const rec = proof(key, chat.id);
  send({ type: 'recall', ...rec });
  send(chat);
  ws.ping();
  await once(ws, 'pong');
  assert.deepEqual(x.history.list()[0].rec, rec);
  x.close();
  await start(a, b);
  const y = await start(b, a);
  await wait(() => y.history.list()[0].recalled);
  assert.deepEqual(y.history.list()[0].rec, rec);
});

test('browser handoff: sync candidates are invisible until matched to originals', async t => {
  const { a,b,start,key,seed } = await fixture(t);
  const ids = ['wrong','right'];
  seed('a',ids.map(id=>({id,channel:'general',recalled:true,rec:proof(key,id,'general',id==='wrong'?'bob':'alice')})));
  const y = await start(b,a), ws = new WebSocket(`ws://${host}:${b.port}`), frames = [];
  t.after(()=>ws.terminate());
  ws.on('message',data=>frames.push(JSON.parse(data)));
  const hi = hello(ws, key);
  await once(ws,'open');
  await hi;
  await wait(()=>frames.some(m=>m.type==='history'));
  const x = await start(a,b);
  await wait(()=>y.history.list().length===2);
  assert.equal(y.history.list().length,2);
  const page = async requestId => {
    ws.send(JSON.stringify({type:'history-page',channel:'general',requestId}));
    await wait(()=>frames.some(m=>m.requestId===requestId));
    return frames.find(m=>m.requestId===requestId).messages;
  };
  assert.deepEqual(await page(1),[]);
  assert.ok(!frames.some(m=>m.type==='recall' || m.type==='history-changed'));
  x.close();
  seed('a',ids.map(id=>({...row(id),pub:key.pubB64})));
  await start(a,b);
  await wait(()=>frames.some(m=>m.type==='recall'));
  assert.deepEqual(frames.filter(m=>m.type==='recall').map(m=>m.msgId),['right']);
  assert.deepEqual((await page(2)).map(m=>[m.id,m.text,!!m.recalled]),[['wrong','synthetic',false],['right',undefined,true]]);
  assert.ok(frames.some(m=>m.type==='history-changed' && m.recheck));
});

test('a signed orphan from someone else cannot suppress a later synchronized original', async t => {
  const { a, b, start, seed, key } = await fixture(t);
  seed('a', [{ id: 'collision', channel: 'general', recalled: true, rec: proof(key, 'collision', 'general', 'bob') }]);
  seed('b', [row('collision'), row('marker')]);
  const x = await start(a, b), y = await start(b, a);
  await wait(() => x.history.list().length === 2);
  for (const n of [x, y]) assert.equal(n.history.list()[0].text, 'synthetic');
});

test('expired requests cannot apply or occupy all channel slots', async t => {
  const { dataDir, key } = await fixture(t);
  const { createHistorySync } = await import('./history.sync.js');
  const sent = [], history = createHistory({ dataDir, nodeId: 'a' });
  const sync = createHistorySync({ history, verify: key.verify, send: m => sent.push(m), notify() {} });
  const now = Date.now();
  for (let i = 0; i < 64; i++) sync.start(`room${i}`);
  t.mock.method(Date, 'now', () => now + 60000);
  sync.receive({ ...sent[0], op: 'manifest', entries: [{ id: 'late', recalled: false }], next: null });
  assert.equal(sent.length, 64);
  sync.start('general');
  assert.equal(sent.at(-1).channel, 'general');
});

test('active room resyncs both ways on reconnect without overwriting same ID in general', async t => {
  const { a, b, start, seed, key } = await fixture(t);
  process.env.CHANNEL_PASSES = JSON.stringify({ room: 'synthetic room' });
  seed('a', [row('same')]);
  const x = await start(a, b), y = await start(b, a);
  const ws = new WebSocket(`ws://${host}:${a.port}`);
  t.after(() => ws.terminate());
  const hi = hello(ws, key);
  await once(ws, 'open');
  await hi;
  ws.send(JSON.stringify({ type: 'switch_channel', channel: 'room' }));
  await wait(() => y.history.list().length === 1);
  assert.equal(y.history.list('general').length, 1);
  y.history.append(row('fromB', 'room'));
  y.close();
  x.history.append({ ...row('same', 'room'), pub: key.pubB64 });
  x.history.recall('same', 'room', proof(key, 'same', 'room'));
  const z = await start(b, a);
  await wait(() => [x,z].every(n => n.history.list('room').length === 2));
  for (const n of [x,z]) {
    assert.equal(n.history.list('room').length, 2);
    assert.equal(n.history.list('room').find(r => r.id === 'same').recalled, true);
    assert.ok(!n.history.list('general')[0].recalled);
  }
});

test('no author key: a valid signature for a self-claimed clientId cannot recall a legacy row', async t => {
  const { a, b, start, seed, key } = await fixture(t);
  seed('a', [row('legacy')]);
  seed('b', [{ id: 'legacy', channel: 'general', recalled: true, rec: proof(key, 'legacy') }, row('marker')]);
  const x = await start(a, b);
  await start(b, a);
  await wait(() => x.history.list().length === 2);
  assert.equal(x.history.list().length, 2);
  assert.ok(!x.history.list()[0].recalled);
  assert.deepEqual(x.history.merge('general', [{ id: 'legacy', channel: 'general', recalled: true, rec: {} }]), []);
  assert.equal(x.history.recall('legacy', 'general', proof(key, 'legacy')), false);
});

test('competing signed orphans sync before original, survive restart and resolve only to its key', async t => {
  const { a, b, start, seed, key, dataDir } = await fixture(t);
  const other = createIdentity({ dataDir, nodeId: 'other' });
  const tomb = rec => ({ id: rec.msgId, channel: rec.channel, recalled: true, rec });
  const valid = proof(key, 'collision');
  seed('a', [tomb(proof(other, 'collision'))]);
  seed('b', [tomb(valid), row('marker')]);
  const x = await start(a, b);
  await start(b, a);
  await wait(() => x.history.list().length === 2);
  assert.equal(x.history.list().length, 2);
  x.close();
  const open = () => createHistory({ dataDir, nodeId: 'a' });
  const h = open();
  const original = { ...row('collision'), pub: key.pubB64 };
  assert.equal(h.acceptChat(original).added, false);
  assert.deepEqual(open().list()[0].rec, valid);
  assert.equal(open().list()[0].recalled, true);
  const incoming = open();
  incoming.recall('late', 'general', proof(other, 'late'));
  const late = proof(key, 'late');
  incoming.recall('late', 'general', late);
  incoming.recall('late', 'general', late);
  incoming.merge('general', [{ ...original, id: 'late' }]);
  const stored = open().list().find(r => r.id === 'late');
  assert.equal(stored.recalled, true);
  assert.deepEqual(stored.rec, late);
});

test('orphan candidates are bounded and deduplicated by author rather than signature', async t => {
  const { key, dataDir } = await fixture(t);
  const h = createHistory({ dataDir, nodeId: 'bounded' });
  for (let i = 0; i < 30; i++) h.recall('id', 'general', proof(key, 'id', 'general', `client${i % 15}`));
  const [r] = createHistory({ dataDir, nodeId: 'bounded' }).list();
  assert.equal(r.alternates.length, 7);
  assert.equal(new Set([r.rec, ...r.alternates].map(p => p.clientId)).size, 8);
});

test('local backlog advances on completion, timeout and cancellation; remote requests cannot queue after close', async t => {
  const { createHistorySync } = await import('./history.sync.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const sent = [];
  const sync = createHistorySync({ history: { list: () => [], select: () => new Map() }, send: m => sent.push(m) });
  for (let i = 0; i < 132; i++) sync.start(`room${i}`, true);
  assert.equal(sent.length, 64);
  for (let i = 0; i < 200; i++) sync.receive({ ...sent[0], channel: `remote${i}` });
  const lists = () => sent.filter(m => m.op === 'list');
  sync.receive({ ...sent[0], op: 'manifest', entries: [], next: null });
  assert.equal(lists().at(-1).channel, 'room64');
  sync.cancel('room65');
  sync.cancel('room1');
  assert.equal(lists().at(-1).channel, 'room66');
  t.mock.timers.tick(30001);
  assert.equal(lists().at(-1).channel, 'room130');
  t.mock.timers.tick(30001);
  assert.equal(lists().at(-1).channel, 'room131');
  assert.equal(lists().length, 131);
  for (let i = 0; i < 100; i++) sync.start(`more${i}`);
  const count = sent.length;
  sync.close();
  t.mock.timers.tick(60001);
  sync.receive(sent[0]);
  assert.equal(sent.length, count);
});

test('132 local channels complete in both directions across the active limit', async t => {
  const { createHistorySync } = await import('./history.sync.js');
  const history = { list: () => [], select: () => new Map() };
  const frames = [], reverse = new Set();
  const x = createHistorySync({ history: {
    list: channel => [row('one', channel)], select: channel => new Map([['one', row('one', channel)]])
  }, send: m => frames.push([y, m]) });
  const y = createHistorySync({ history: { ...history, merge: () => [] }, send: m => {
    if (m.op === 'list') reverse.add(m.channel);
    frames.push([x, m]);
  } });
  t.after(() => { x.close(); y.close(); });
  for (let i = 0; i < 132; i++) x.start(`room${i}`, true);
  for (let i = 0; frames.length && i < 1000; i++) {
    const [receiver, m] = frames.shift();
    receiver.receive(m);
  }
  assert.equal(frames.length, 0);
  assert.equal(reverse.size, 132);
});

test('legacy backlog advances on reply and timeout, and stops on disconnect', async t => {
  const { createHistorySync } = await import('./history.sync.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const sent = [];
  const sync = createHistorySync({ legacy: true, selfId: 'a', history: { list: () => [], merge: () => [] }, send: m => sent.push(m) });
  for (let i = 0; i < 140; i++) sync.start(`room${i}`);
  assert.equal(sent.length, 64);
  sync.receive({ ...sent[0], src: 'b', kind: 'history-sync-reply', messages: [] });
  assert.equal(sent.length, 65);
  t.mock.timers.tick(10001);
  assert.equal(sent.length, 129);
  sync.close();
  t.mock.timers.tick(30000);
  assert.equal(sent.length, 129);
});

test('remote reverse requests retain at most one waiting window', async t => {
  const { createHistorySync } = await import('./history.sync.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const lists = [];
  const sync = createHistorySync({ history: { list: () => [] }, send: m => { if (m.op === 'list') lists.push(m.channel); } });
  for (let i = 0; i < 500; i++) sync.receive({ op: 'list', offset: 0, token: 'a'.repeat(36), reverse: true, channel: `remote${i}` });
  assert.equal(lists.length, 64);
  for (let i = 0; i < 10; i++) t.mock.timers.tick(30001);
  assert.equal(lists.length, 128);
  sync.close();
});

for (const route of ['append', 'merge']) {
  test(`persisted legacy orphan stays recalled after ${route} replay and restart`, async t => {
    const { dataDir, key } = await fixture(t);
    const secret = Buffer.alloc(32, 17);
    for (const format of ['flat', 'plain', 'encrypted']) {
      const channel = format === 'encrypted' ? 'room' : 'general';
      const rows = [{ id: 'late', channel, recalled: true, rec: {} }];
      const snapshot = format === 'flat' ? rows : { v: 1, channels: {
        [channel]: format === 'encrypted' ? encrypt(JSON.stringify(rows), secret, channel) : rows
      } };
      writeFileSync(join(dataDir, `history-${format}.json`), JSON.stringify(snapshot));
      const open = () => createHistory({ dataDir, nodeId: format, encryption: { getKey: ch => ch === 'room' ? secret : null } });
      const h = open(), replay = { ...row('late', channel), pub: key.pubB64 };
      if (route === 'append') assert.equal(h.append(replay), false, format);
      else assert.ok(h.merge(channel, [replay]).every(r => r.recalled), format);
      assert.equal(h.list(channel)[0].recalled, true, format);
      const again = open();
      assert.equal(again.list(channel)[0].recalled, true, format);
      assert.equal(again.acceptChat(replay)?.added, false, format);
      assert.equal(again.list(channel).length, 1);
    }
  });
}

test('requested wire pages cannot create empty or local-only recall proofs', async t => {
  const { dataDir, key } = await fixture(t);
  const { createHistorySync } = await import('./history.sync.js');
  const open = () => createHistory({ dataDir, nodeId: 'target' });
  const history = open(), sent = [];
  const sync = createHistorySync({ history, verify: key.verify, send: m => sent.push(m), notify: () => assert.fail('untrusted recall') });
  t.after(() => sync.close());
  for (const rec of [{}, { local: true }]) {
    sync.start('general');
    sync.receive({ ...sent.pop(), op: 'manifest', next: null, entries: [{ id: 'late', recalled: true,
      authors: [{ clientId: 'alice', pub: key.pubB64 }] }] });
    const fetch = sent.pop();
    assert.equal(fetch.op, 'fetch');
    const forged = { id: 'late', channel: 'general', recalled: true, rec };
    sync.receive({ ...fetch, op: 'page', messages: [forged] });
    assert.deepEqual(history.merge('general', [forged]), []);
    assert.deepEqual(history.list(), []);
  }
  history.append(row('marker'));
  assert.equal(open().append(row('late')), true);
});
