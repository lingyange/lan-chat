import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from 'node:net';
import { WebSocket as ServerSocket, WebSocketServer } from 'ws';
import { once } from 'node:events';
import { startNode } from './node.js';
import { createIdentity } from './identity.js';
import { createRelay } from './relay.js';
import { isValidChatAtAiBroadcast } from './message.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
function element() {
  return {
    children: [], dataset: {}, style: { setProperty: noop }, value: '',
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    set textContent(v) { this.children = []; this.text = v; },
    get textContent() { return this.text || this.children.map(c => c.textContent).join(''); },
    append(...nodes) { this.children.push(...nodes); }, appendChild(n) { this.append(n); },
    insertBefore(n, ref) {
      this.children = this.children.filter(c => c !== n);
      this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, n);
      n.remove = () => { this.children = this.children.filter(c => c !== n); };
    },
    remove: noop,
    get firstChild() { return this.children[0]; },
    getBoundingClientRect() { return {top:0, bottom:1}; },
    set innerHTML(v) { this.textContent = v; },
    querySelector(s) { return this.children.find(c => '.' + c.className === s); },
    addEventListener(k, fn) { this[k] = fn; }, removeEventListener: noop, focus: noop, click() { this.onclick?.(); },
  };
}

async function browser({offline = false, protection} = {}) {
  const sent = [], signed = [], els = new Map(), timers = new Map();
  const get = key => {
    if (key.startsWith('.file-item')) return null;
    if (!els.has(key)) els.set(key, element());
    return els.get(key);
  };
  const data = { p2p_nick: 'test', p2p_private_channels: '["room"]', p2p_feed_subs: '{"priv:room":["123456"]}' };
  const ctx = vm.createContext({
    document: { ...element(), documentElement: element(), createElement: element, getElementById: get,
      querySelector: get, querySelectorAll: () => get('#messages').children },
    localStorage: { getItem: k => data[k], setItem: (k,v) => { data[k] = v; }, removeItem: k => { delete data[k]; } },
    WebSocket: class { static OPEN = 1; readyState = 1; send(s) { sent.push(JSON.parse(s)); } },
    location: {}, crypto, atob, btoa, TextEncoder, TextDecoder, addEventListener: noop,
    setTimeout: (fn, ms) => { if (!ms) queueMicrotask(fn); return ms; }, clearTimeout: noop, setInterval: (fn,ms) => timers.set(ms,fn), clearInterval: noop,
    Ed25519: { generate: () => ({ pub: [1], priv: [2] }), sign: (_, bytes) => { signed.push(Buffer.from(bytes).toString()); return [3]; } },
    initScreenshot: opts => { ctx.shot = opts.onShot; },
  });
  ctx.window = ctx;
  const run = code => vm.runInContext(code, ctx);
  for (const name of ['offline', 'db', 'protocol', 'client']) {
    if (name === 'client' && protection) {
      const store = ctx.OfflineStore.create();
      store.hasEncrypted = protection;
      ctx.OfflineStore.create = () => store;
    }
    run(readFileSync(new URL(`../public/${name}.js`, import.meta.url), 'utf8'));
  }
  await tick();
  const deliver = () => run('ws').onmessage({ data: JSON.stringify({ type: 'challenge', challenge: 'a'.repeat(32) }) });
  const open = async () => {
    const p = run('ws.onopen()');
    await tick();
    deliver();
    await p;
    await tick();
  };
  const connect = async () => { await run('connect("test")'); await open(); };
  const reconnect = async () => { run('ws.readyState = 3; ws.onclose()'); await connect(); };
  if (!offline) await open();
  sent.length = signed.length = 0;
  return { run, get, sent, signed, ctx, store: run('store'), timers, open, connect, reconnect, deliver,
    receive: m => run('ws').onmessage({ data: JSON.stringify({ channel: 'room', ...m }) }),
    send: text => { get('#input').value = text; get('#send').click(); },
    select: (type, name = 'room') => run('switchChannel')(name, type) };
}

test('channel deletion cancellation does not claim a vote failed without a reason', async () => {
  const b = await browser();
  b.receive({ type: 'channel-delete-cancelled', reqId: 'r', channel: 'room' });
  const text = b.get('#toastHost').children.at(-1).textContent;
  assert.match(text, /room/);
  assert.doesNotMatch(text, /未获全员同意/);
});

test('browser AI request reaches relay once', async () => {
  const b = await browser();
  b.send('@ai hello');
  const m = b.sent.find(isValidChatAtAiBroadcast);
  assert.ok(m);
  const received = [];
  const relay = createRelay({ selfId: 'a', onChatAtAi: msg => received.push(msg.text) });
  relay.incoming(m);
  relay.incoming(m);
  assert.deepEqual(received, ['hello']);
});

test('private text stays local online and offline, including actions and services', async () => {
  const b = await browser();
  await b.select('private');
  b.send('secret');
  const row = b.get('#messages').children.at(-1);
  b.run('toggleFav({id:"test", text:"secret"})');
  b.ctx.document.contextmenu({ target: { closest: s => s.startsWith('.msg') ? row : null }, preventDefault: noop });
  b.run('ctxMenu._onRecall?.()');
  b.get('#favToggle').click();
  b.get('#shotBtn').click();
  b.run('sendFileBytes(new Uint8Array([1]), "secret", "text/plain")');
  b.send('@ai secret');
  b.run('ws.readyState = 3');
  b.send('offline');
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  assert.deepEqual(b.sent, []);
  assert.deepEqual(b.signed, []);
  assert.equal(b.ctx.shot, undefined);
  assert.ok((await b.store.getAll('priv:room')).some(m => m.text === 'offline'));
  assert.equal((await b.store.getAll('room')).length, 0);
});

test('public frames never enter same-name private view or store', async () => {
  const b = await browser();
  await b.select('private');
  b.receive({ type: 'history', messages: [{ id: 'past' }] });
  b.receive({ type: 'chat', id: 'live' });
  b.receive({ type: 'file', id: 'file', fileId: 'file' });
  b.receive({ type: 'recall', msgId: 'live' });
  b.receive({ type: 'ai-reply', text: 'reply' });
  b.receive({ type: 'feed-quote', ticker: '123456' });
  await tick();
  assert.equal(b.get('#messages').children.length, 0);
  assert.equal((await b.store.getAll('priv:room')).length, 0);
  assert.equal(b.run('aiHistory.has("priv:room") || feedHistory.has("priv:room")'), false);
  await b.select('public');
  b.receive({ type: 'history', channel: 'general', messages: [{ id: 'stale' }] });
  b.receive({ type: 'history', requestId:b.sent.findLast(m => m.type === 'switch_channel').requestId, messages: [{ id: 'bad', channel: 'other' }, { id: 'ok', channel: 'room' }] });
  await tick();
  assert.equal(b.run('seen.has("ok") && !seen.has("bad") && !seen.has("stale")'), true);
});

test('late private load, draft and quote cannot follow a switch', async () => {
  const b = await browser();
  const pending = Promise.withResolvers();
  b.store.getAll = ch => ch === 'priv:room' ? pending.promise : [];
  const load = b.select('private');
  await tick();
  b.run('setPendingQuote({text:"secret"})');
  await b.select('public');
  pending.resolve([{ id: 'private', text: 'secret', channel: 'priv:room' }]);
  await load;
  b.send('public');
  await tick();
  assert.equal(b.run('seen.has("private")'), false);
  assert.equal(b.sent.find(m => m.type === 'chat').quote, undefined);
});

test('delayed screenshot and file reads cannot send into a different public channel', async () => {
  const b = await browser();
  const file = { size: 1, arrayBuffer: async () => new ArrayBuffer(1) };
  b.get('#shotBtn').click();
  const reading = b.get('#fileInput').onchange({ target: { files: [file] } });
  await b.select('public');
  b.ctx.shot(file);
  await reading;
  await tick();
  assert.equal(b.sent.some(m => m.kind?.startsWith('file-')), false);
});

test('upload backpressure waits before meta, resumes and needs a file confirmation', async () => {
  const b = await browser();
  const timers = [];
  b.ctx.setTimeout = fn => timers.push(fn);
  const socket = b.run('ws');
  socket.bufferedAmount = 8 << 20;
  const sending = b.run('sendFileBytes(new Uint8Array(65537), "x", "text/plain")');
  await tick();
  assert.equal(b.sent.length, 0);
  socket.bufferedAmount = 0;
  timers.shift()();
  await tick();
  assert.deepEqual(b.sent.map(m => m.kind), ['file-meta', 'file-part', 'file-part']);
  assert.equal(b.run('uploads.size'), 1);
  b.receive({ type: 'file', fileId: b.sent[0].fileId });
  timers.shift()();
  await sending;
  assert.equal(b.run('uploads.size'), 0);
});

test('upload backpressure aborts on replacement without sending more or reporting success', async () => {
  const b = await browser();
  const errors = [];
  b.ctx.toast = (_, level) => errors.push(level);
  const socket = b.run('ws');
  const send = socket.send.bind(socket);
  socket.send = s => { send(s); socket.bufferedAmount = 8 << 20; };
  b.ctx.setTimeout = fn => { b.run('ws = new WebSocket()'); queueMicrotask(fn); };
  await b.run('sendFileBytes(new Uint8Array(65537), "x", "text/plain")');
  assert.deepEqual(b.sent.map(m => m.kind), ['file-meta']);
  assert.deepEqual(errors, ['error']);
  assert.equal(b.run('uploads.size'), 0);
});

for (const fault of ['timeout', 'throw', 'closed']) test(`upload backpressure cleans up on ${fault}`, async () => {
  const b = await browser();
  const errors = [];
  b.ctx.toast = (_, level) => errors.push(level);
  const socket = b.run('ws');
  if (fault === 'throw') socket.send = () => { throw Error('send'); };
  b.ctx.setTimeout = fn => {
    if (fault === 'closed') socket.readyState = 3;
    b.run('Date.now = () => 1e14');
    queueMicrotask(fn);
  };
  await b.run('sendFileBytes(new Uint8Array(1), "x", "text/plain")');
  assert.deepEqual(errors, ['error']);
  assert.equal(b.run('uploads.size'), 0);
});

for (const stop of ['cancel', 'file_error']) test(`upload backpressure stops on ${stop} while saturated`, async () => {
  const b = await browser();
  const socket = b.run('ws');
  const send = socket.send.bind(socket);
  socket.send = s => { send(s); socket.bufferedAmount = 8 << 20; };
  const timers = [];
  b.ctx.setTimeout = fn => timers.push(fn);
  const pending = b.run('sendFileBytes(new Uint8Array(1), "x", "text/plain")');
  const fileId = b.sent[0].fileId;
  if (stop === 'cancel') b.run('uploads').get(fileId).cancelled = true;
  else b.receive({ type: 'file_error', fileId, message: 'failed' });
  timers.shift()();
  await pending;
  assert.equal(b.run('uploads.size'), 0);
  assert.equal(b.sent.some(m => m.kind === 'file-part'), false);
});

for (const stop of ['cancel', 'reconnect', 'timeout']) test(`hung read releases upload slots on ${stop} and ignores late results`, async () => {
  const b = await browser();
  const timers = new Set();
  b.ctx.setInterval = fn => { timers.add(fn); return fn; };
  b.ctx.clearInterval = fn => timers.delete(fn);
  const read = Promise.withResolvers();
  const file = { size: 1, arrayBuffer: () => read.promise };
  const jobs = Array.from({ length: 4 }, () => b.run('sendImageBlob')(file, 'x', 'image/png'));
  assert.equal(b.run('uploads.size'), 4);
  if (stop === 'cancel') b.run('for (const u of uploads.values()) u.cancelled = true');
  if (stop === 'reconnect') b.run('ws = new WebSocket()');
  if (stop === 'timeout') b.run('Date.now = () => 1e14');
  for (const fn of timers) fn();
  await tick();
  assert.equal(b.run('uploads.size'), 0);
  assert.equal(timers.size, 0);
  await Promise.all(jobs);
  read.resolve(new ArrayBuffer(1));
  await tick();
  assert.deepEqual(b.sent, []);
});

test('upload backpressure limits concurrent reads before allocating file buffers', async () => {
  const b = await browser();
  const read = Promise.withResolvers();
  let reads = 0;
  const file = { size: 1, arrayBuffer() { reads++; return read.promise; } };
  const jobs = Array.from({ length: 10 }, () => b.run('sendImageBlob')(file, 'x', 'image/png'));
  assert.equal(reads, 4);
  b.run('ws.readyState = 3');
  read.resolve(new ArrayBuffer(1));
  await Promise.all(jobs);
  assert.equal(b.run('uploads.size'), 0);
  assert.deepEqual(b.sent, []);
});

test('upload backpressure binds pending file and image reads to the original connection', async () => {
  const b = await browser();
  const file = { size: 1, name: 'x', arrayBuffer: async () => new ArrayBuffer(1) };
  const reading = b.get('#fileInput').onchange({ target: { files: [file] } });
  b.run('sendImageBlob')(file, 'x', 'image/png');
  b.run('ws = new WebSocket()');
  await reading;
  await tick();
  assert.deepEqual(b.sent, []);
  assert.equal(b.run('uploads.size'), 0);
});

test('scheduled reconnect restores public selection and only replays explicitly public rows', { timeout: 5000 }, async () => {
  const b = await browser();
  const old = b.run('ws');
  const reconnect = Promise.withResolvers();
  b.ctx.setTimeout = (fn, ms) => {
    if (ms === 1500) setTimeout(() => { fn(); reconnect.resolve(); }, ms);
  };
  b.run('ws.readyState = 3; ws.onclose()');
  await b.select('public');
  b.send('safe');
  assert.equal((await b.store.listOutbox())[0].channelType, 'public');
  await b.store.enqueue({ id: 'old', channel: 'room', text: 'secret' });
  await reconnect.promise;
  assert.notEqual(b.run('ws'), old);
  await b.open();
  await tick();
  assert.deepEqual(b.sent.map(m => [m.type, m.channel, m.text]), [
    ['hello', undefined, undefined], ['switch_channel', 'room', undefined], ['chat', 'room', 'safe'],
  ]);
  assert.equal(b.sent[0].skipHistory, true);
  assert.ok(b.sent[2].sig);
  assert.deepEqual(Array.from(await b.store.listOutbox(), r => r.id), [b.sent[2].id, 'old']);
  b.receive({ type: 'chat-ack', id: b.sent[2].id, clientId: b.sent[2].clientId, storage: 'memory' });
  await tick();
  assert.match(b.get('#messages').textContent, /仅内存/);
  assert.deepEqual(Array.from(await b.store.listOutbox(), r => r.id), ['old']);
});

test('online commit precedes signed replay; lost ACK retries and only matching acceptance clears', async () => {
  const b = await browser();
  const gate = Promise.withResolvers();
  const enqueue = b.store.enqueue.bind(b.store);
  b.store.enqueue = async row => { await gate.promise; await enqueue(row); };
  b.send('retry');
  await tick();
  assert.equal(b.sent.length, 0);
  gate.resolve();
  await tick();
  const [m] = b.sent;
  assert.ok(m.sig);
  const ack = { type: 'chat-ack', id: m.id, channel: m.channel, clientId: m.clientId, storage: 'persisted' };
  for (const bad of [{channel:'other'}, {channel:undefined}, {clientId:'other'}, {id:'other'}, {storage:'failed'}, {type:'delivered', msgId:m.id}]) b.receive({...ack, ...bad});
  await tick();
  assert.equal((await b.store.listOutbox()).length, 1);
  assert.doesNotMatch(b.get('#messages').textContent, /已送达/);
  await b.run('flushOutbox()');
  assert.equal(b.sent.length, 1);
  b.run('Date.now = () => 9e14');
  b.timers.get(5000)();
  await tick();
  assert.deepEqual(b.sent, [m, m]);
  const old = b.run('ws');
  await b.connect();
  await tick();
  assert.deepEqual(b.sent.at(-1), m);
  old.onmessage({data: JSON.stringify(ack)});
  assert.equal((await b.store.listOutbox()).length, 1);
  b.receive(ack);
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  assert.match(b.get('#messages').textContent, /已持久化/);
});

test('bounded backlog replay advances past lost ACKs and stops on a private switch', async () => {
  const b = await browser();
  const clientId = b.run('myClientId');
  for (let i=0; i<30; i++) await b.store.enqueue({id:String(i), channel:'room', channelType:'public', clientId, nick:'n', text:'batch', ts:i, created:i});
  await b.select('public');
  await tick();
  const chats = () => b.sent.filter(m => m.type === 'chat');
  assert.equal(chats().length, 10);
  for (let i=1; i<=2; i++) {
    b.run(`Date.now = () => 9e14 + ${i} * 5000`);
    b.timers.get(5000)();
    await tick();
  }
  assert.equal(new Set(chats().map(m => m.id)).size, 30);
  await b.select('private');
  b.timers.get(5000)();
  await tick();
  assert.equal(chats().length, 30);
});

test('ACK while retry is signing prevents stale resend', async () => {
  const b = await browser();
  b.send('race');
  await tick();
  const [m] = b.sent;
  const gate = Promise.withResolvers();
  b.ctx.Ed25519.sign = () => gate.promise;
  b.run('Date.now = () => 9e14');
  b.timers.get(5000)();
  await tick();
  b.receive({...m, type:'chat-ack', storage:'persisted'});
  await tick();
  gate.resolve([3]);
  await tick();
  assert.equal(b.sent.length, 1);
  assert.match(b.get('#messages').textContent, /已持久化/);
});

test('failed signature and failed ACK deletion both retain the retry', async () => {
  const b = await browser();
  const sign = b.ctx.Ed25519.sign;
  b.ctx.Ed25519.sign = () => { throw Error('signing'); };
  b.send('signed only');
  await tick();
  assert.equal(b.sent.length, 0);
  b.ctx.Ed25519.sign = sign;
  b.timers.get(5000)();
  await tick();
  const [m] = b.sent;
  assert.ok(m.sig);
  b.store.clearOutbox = async () => { throw Error('quota'); };
  b.receive({...m, type:'chat-ack', storage:'persisted'});
  await tick();
  assert.equal((await b.store.listOutbox()).length, 1);
  b.run('Date.now = () => 9e14');
  b.timers.get(5000)();
  await tick();
  assert.deepEqual(b.sent, [m,m]);
});

test('queue failure never sends or renders a successful chat', async () => {
  const b = await browser();
  b.store.enqueue = async () => { throw Error('quota'); };
  b.send('unsaved');
  await tick();
  assert.equal(b.sent.length, 0);
  assert.equal(b.get('#input').value, 'unsaved');
  assert.equal((await b.store.getAll('general')).length, 0);
});

test('general startup does not accept history or send while the lock check is pending or skipped', async () => {
  const b = await browser();
  const check = Promise.withResolvers();
  b.store.hasEncrypted = () => check.promise;
  const opened = (async () => { await b.run('connect("test")'); await b.open(); })();
  await tick();
  b.receive({type:'history', channel:'general', messages:[{id:'locked', text:'locked'}]});
  b.send('early');
  await tick();
  assert.equal(b.get('#messages').children.length, 0);
  check.resolve(true);
  await tick();
  b.get('#modalCancel').click();
  await opened;
  b.send('skipped');
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  assert.equal((await b.store.getAll('general')).length, 0);
  assert.ok(!b.sent.some(m => m.type === 'chat'));
});

test('protection lookup failure blocks sending without rejecting the socket handler', async () => {
  const b = await browser();
  b.store.hasEncrypted = async () => { throw Error('read failure'); };
  await b.connect();
  b.send('blocked');
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  assert.ok(!b.sent.some(m => m.type === 'chat'));
});

test('offline startup gates general before any socket opens and permits unprotected offline sends', async () => {
  const gate = Promise.withResolvers();
  const b = await browser({offline:true, protection: () => gate.promise});
  b.send('blocked');
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  gate.resolve(true);
  await tick();
  assert.match(b.get('#modalTitle').textContent, /口令/);
  b.get('#modalCancel').click();
  await tick();
  b.send('still blocked');
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  const plain = await browser({offline:true});
  plain.send('offline');
  await tick();
  assert.equal((await plain.store.listOutbox())[0].text, 'offline');
  assert.deepEqual(plain.sent, []);
});

function recallOwn(b) {
  const row = b.get('#messages').children.at(-1);
  b.ctx.document.contextmenu({target:{closest:s => s.startsWith('.msg') ? row : null}, preventDefault:noop});
  b.run('ctxMenu._onRecall()');
}

for (const phase of ['offline','signing','awaiting ACK']) {
  test(`local recall cancels ${phase} queue and prevents reconnect replay`, async () => {
    const b = await browser({offline:phase === 'offline'});
    const gate = Promise.withResolvers();
    const sign = b.ctx.Ed25519.sign;
    if (phase === 'signing') b.ctx.Ed25519.sign = () => gate.promise;
    b.send('cancel me');
    await tick();
    const [queued] = await b.store.listOutbox();
    assert.ok(queued);
    b.ctx.Ed25519.sign = sign;
    recallOwn(b);
    gate.resolve([3]);
    await tick();
    b.run('Date.now = () => 9e14');
    b.timers.get(5000)();
    await tick();
    await b.connect();
    await tick();
    assert.equal(b.sent.filter(m => m.type === 'chat').length, phase === 'awaiting ACK' ? 1 : 0);
    assert.equal((await b.store.listOutbox()).length, 0);
    assert.ok((await b.store.getMessage('general',queued.id)).recalled);
  });
}

test('restored queue skips a recalled row after failed deletion and leaves legacy rows untouched', async () => {
  const b = await browser();
  const row = {id:'cancelled', channel:'general', channelType:'public', clientId:b.run('myClientId'), nick:'test', text:'cancelled', ts:Date.now()};
  const legacy = {...row,id:'legacy',channelType:undefined};
  await b.store.enqueue(row);
  await b.store.enqueue(legacy);
  await b.store.markRecalled('general',row.id);
  await b.store.markRecalled('general',legacy.id);
  await b.run('flushOutbox()');
  assert.equal(b.sent.length,0);
  assert.deepEqual(Array.from(await b.store.listOutbox(), r => r.id), ['legacy']);
});

test('enabling memory protection encrypts existing rows without promoting legacy rows', async () => {
  const b = await browser();
  const row = {id:'legacy',channel:'room',text:'never send'};
  await b.store.enqueue(row);
  await b.store.setChannelPassphrase('room','key');
  assert.ok((await b.store.firstEncrypted('room'))?.enc);
  await b.select('public');
  await tick();
  assert.deepEqual(structuredClone(await b.store.listOutbox()), [row]);
  assert.equal(b.sent.some(m => m.type === 'chat'), false);
});

test('protected memory outbox verifies passphrase and skips unreadable entries', async () => {
  const {store} = await browser();
  await store.setChannelPassphrase('room', 'key');
  await store.enqueue({channel:'room', channelType:'public', id:'x', text:'secret'});
  assert.ok((await store.firstEncrypted('room'))?.enc);
  assert.equal((await store.verifyPassphrase('room','wrong')).ok, false);
  await store.setChannelPassphrase('room','wrong');
  assert.equal((await store.listOutbox()).length, 0);
  await store.setChannelPassphrase('room','key');
  assert.equal((await store.listOutbox())[0].text, 'secret');
});

function indexedFixture() {
  const rows = {messages: new Map(), outbox: new Map()};
  const request = result => {
    const req = {result};
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const indexedDB = {open: () => request({transaction(name) {
    const table = rows[name];
    const tx = {objectStore: () => ({
      index() {return this;}, getAll: () => {
        const snapshot = structuredClone([...table.values()]);
        if (name === 'outbox') rows.afterSnapshot?.();
        return request(snapshot);
      },
      get: key => request(table.get(key)), put: row => { table.set(row.id, structuredClone(row)); },
    })};
    setImmediate(() => tx.oncomplete());
    return tx;
  }})};
  const load = () => {
    const ctx = vm.createContext({crypto, TextEncoder, TextDecoder, atob, btoa, indexedDB, IDBKeyRange:{only:x=>x}});
    vm.runInContext(readFileSync(new URL('../public/db.js', import.meta.url), 'utf8'),ctx);
    return ctx.OfflineStore.create();
  };
  return {load, rows};
}

test('IndexedDB migration encrypts queued public and untyped rows without reviving ACKs or overwriting replacements', async () => {
  const {load,rows} = indexedFixture();
  const store = load();
  const legacy = {id:'old',channel:'room',text:'secret'};
  const typed = {...legacy,id:'new',channelType:'public'};
  for (const item of [legacy, typed, {...typed,id:'acked'}, {...typed,id:'changed'}]) await store.enqueue(item);
  const replacement = {id:'changed',channel:'other',text:'new value'};
  rows.afterSnapshot = () => {
    delete rows.afterSnapshot;
    rows.outbox.delete('acked');
    rows.outbox.set('changed',replacement);
  };
  await store.setChannelPassphrase('room','key');
  for (const id of ['old','new']) assert.deepEqual(Object.keys(rows.outbox.get(id)).sort(), ['channel','enc','id']);
  assert.equal(rows.outbox.has('acked'), false);
  assert.deepEqual(rows.outbox.get('changed'), replacement);
  assert.deepEqual(structuredClone(await store.listOutbox('room')), [legacy,typed]);
  assert.equal((await load().listOutbox('room')).length, 0);
});

test('IndexedDB reload locks even general with only encrypted outbox data', async () => {
  const {load,rows} = indexedFixture();
  const row = {channel:'general', channelType:'public', id:'x', text:'secret', nick:'hidden'};
  const first = load();
  await first.setChannelPassphrase('general', 'key');
  await first.enqueue(row);
  assert.deepEqual(Object.keys(rows.outbox.get('x')).sort(), ['channel','enc','id']);
  const fresh = load();
  assert.ok(await fresh.hasEncrypted('general'));
  assert.equal((await fresh.listOutbox()).length, 0);
  await assert.rejects(fresh.enqueue({...row,id:'y'}));
  await assert.rejects(fresh.upsertMessage(row));
  assert.equal(rows.messages.size, 0);
  assert.equal(rows.outbox.size, 1);
  await fresh.setChannelPassphrase('general','key');
  assert.deepEqual(structuredClone(await fresh.listOutbox()), [row]);
  const db = await fresh.dbp();
  db.transaction = () => {
    const req = {error: Error('read failed')};
    const tx = {error:req.error, objectStore: () => ({getAll: () => req})};
    queueMicrotask(() => { req.onerror?.(); tx.onerror(); });
    return tx;
  };
  await assert.rejects(fresh.listOutbox(), /read failed/);
  await tick();
});

test('all untyped rows survive private deletion and public switches unchanged and unsigned', async () => {
  const b = await browser();
  const rows = [{ id: 'old', channel: 'room', text: 'secret' }, { id: 'other', channel: 'other' }, { id: 'bare' }];
  for (const row of rows) await b.store.enqueue(row);
  await b.select('private');
  b.run('confirmDeleteChannel("room", "private")');
  b.get('#modalOk').click();
  await tick();
  assert.equal(b.run('privateChannels.has("room")'), false);
  for (const name of ['room', 'other', 'general']) { await b.select('public', name); await tick(); }
  assert.deepEqual(b.signed, []);
  assert.equal(b.sent.some(m => m.type === 'chat'), false);
  assert.deepEqual(structuredClone(await b.store.listOutbox()), rows);
});

test('reconnect restores all public subscriptions and saved sources before subscribing', async () => {
  const b = await browser();
  b.run(`localStorage.setItem('p2p_feed_subs', JSON.stringify({general:['IT'],room:['600519'],'priv:room':['secret']}));
    localStorage.setItem('p2p_channel_feeds_general', JSON.stringify({newsUrl:'https://example.invalid/',newsParser:'rss'}))`);
  await b.connect();
  const frames = b.sent.filter(m => m.kind === 'feed-subscribe' || m.type === 'channel-feeds-set');
  assert.deepEqual(frames.map(m => [m.channel,m.newsUrl || m.topic]), [['general','https://example.invalid/'],['general','IT'],['room','600519']]);
  assert.deepEqual([...b.run('feedSubs')], ['IT']);
});

test('feed request IDs remain distinct across clients and reloads', async () => {
  const ids = new Set();
  for (let i = 0; i < 3; i++) {
    const b = await browser();
    await b.select('public');
    b.get('#feedTopic').value = 'IT';
    b.get('#feedAdd').click();
    const frame = b.sent.at(-1);
    assert.equal(frame.kind, 'feed-subscribe');
    assert.ok(frame.id);
    ids.add(frame.id);
  }
  assert.equal(ids.size, 3);
});

test('public feed add, remove and clear commit only acknowledged topics', async () => {
  const b = await browser();
  await b.select('public');
  const topics = () => [...b.run('feedSubs')];
  const saved = () => [...(b.run('loadSavedFeedSubs().room') || [])];
  const add = () => { b.get('#feedTopic').value = 'IT'; b.get('#feedAdd').click(); };
  const deny = () => { const {id,kind} = b.sent.at(-1); b.receive({type:'denied',id,action:kind,ok:false}); };
  add(); deny();
  assert.match(b.get('#toastHost').children.at(-1).textContent, /订阅权限/);
  assert.deepEqual(topics(),[]);
  assert.deepEqual(saved(),[]);
  add();
  b.receive({type:'feed-subscribed',topic:'IT',id:b.sent.at(-1).id});
  assert.deepEqual(saved(),['IT']);
  b.receive({type:'feed-news',topic:'IT',item:{title:'stored'}});
  b.get('#feedList').firstChild.firstChild.click(); deny();
  assert.deepEqual(topics(),['IT']);
  b.get('#feedClear').click(); deny();
  assert.deepEqual(saved(),['IT']);
  assert.equal(b.run('feedHistory.get("room").length'),1);
  b.get('#feedClear').click();
  const {id} = b.sent.at(-1);
  await b.select('private');
  b.receive({type:'feed-unsubscribed',topic:'IT',id});
  assert.deepEqual(saved(),[]);
  assert.deepEqual(topics(),['123456']);
});

test('public feed source save and reset wait for matching ACK, never commit denied changes', async () => {
  const b = await browser();
  await b.select('public');
  const saved = () => b.run('savedFeedSource("room")?.newsUrl');
  const url = 'https://example.invalid/feed';
  const save = () => { b.get('#feedConfig').click(); b.get('#fcmUrl').value=url; b.get('#fcmSave').click(); return b.sent.at(-1); };
  const first = save();
  b.receive({type:'denied',action:first.type,id:first.id,ok:false});
  assert.equal(saved(),undefined);
  const second = save();
  b.receive({type:'feed-config-ack',id:first.id,ok:true});
  assert.equal(saved(),undefined);
  b.receive({type:'feed-config-ack',id:second.id,ok:true});
  assert.equal(saved(),url);
  b.get('#feedConfig').click(); b.get('#fcmReset').click();
  b.receive({type:'denied',action:'channel-feeds-reset',id:b.sent.at(-1).id,ok:false});
  assert.equal(saved(),url);
  assert.equal(b.get('#fcmUrl').value,url);
  b.get('#fcmReset').click();
  b.receive({type:'feed-config-ack',id:b.sent.at(-1).id,ok:true,reset:true});
  assert.equal(saved(),undefined);
});

test('only the latest probe for the open public channel can update status', async () => {
  const b = await browser();
  await b.select('public');
  b.get('#feedConfig').click();
  b.get('#fcmTest').click();
  const first = b.sent.at(-1);
  b.get('#fcmTest').click();
  const latest = b.sent.at(-1);
  assert.notEqual(first.id, latest.id);
  const status = b.get('#fcmStatus'), waiting = status.textContent;
  const reply = (id, channel) => b.receive({ type: 'feed-probe-result', id, channel, ok: false, error: 'result' });
  reply(first.id, 'room');
  reply(latest.id, 'other');
  reply(undefined, 'room');
  assert.equal(status.textContent, waiting);
  reply(latest.id, 'room');
  assert.match(status.textContent, /result/);
  b.get('#fcmTest').click();
  const stale = b.sent.at(-1);
  await b.select('private');
  await b.select('public');
  b.get('#feedConfig').click();
  reply(stale.id, 'room');
  assert.equal(status.textContent, '');
});

test('denied probe finishes only the matching pending request', async () => {
  const b = await browser();
  await b.select('public');
  b.get('#feedConfig').click();
  b.get('#fcmTest').click();
  const {id} = b.sent.at(-1);
  b.receive({type:'denied', action:'feed-probe', id, ok:false});
  assert.match(b.get('#fcmStatus').textContent,/权限/);
  assert.equal(b.run('pendingProbe'),null);
});

test('public signing interrupted by a private switch defers to the original public channel', async () => {
  const b = await browser();
  await b.select('public');
  b.sent.length = 0;
  b.send('later');
  await b.select('private');
  await tick();
  assert.deepEqual(b.sent, []);
  await b.connect();
  await tick();
  assert.deepEqual(b.sent.map(m => m.type), ['hello']);
  await b.select('public');
  await tick();
  assert.equal(b.sent.at(-1).text, 'later');
});

test('switch waits for the local key check and ignores a superseded selection', async () => {
  const b = await browser();
  const pending = Promise.withResolvers();
  b.store.hasEncrypted = ch => ch === 'room' ? pending.promise : false;
  const load = b.select('public');
  b.receive({ type: 'history', messages: [{ id: 'locked', text: 'early' }] });
  await b.select('private', 'general');
  pending.resolve(false);
  await load;
  assert.deepEqual(b.sent, []);
  assert.equal((await b.store.getAll('room')).length, 0);
});

async function loopback(t, peers = [], feed, cfgExtra = {}) {
  const env = process.env;
  process.env = {...env, STORAGE_PASSPHRASE:'', CHANNEL_PASSES:'{}', WIRE_SECRET:''};
  t.after(() => {process.env = env;});
  const dir = mkdtempSync(join(tmpdir(), 'channel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = createIdentity({ dataDir: dir, nodeId: 'browser' });
  const cfg = { self: { id: 'node', port: 0, host: '127.0.0.1' }, peers, feed,
    access: { admin: [id.pubB64], gateway: [id.pubB64] }, ...cfgExtra };
  let port;
  const start = async () => {
    const listen = t.mock.method(Server.prototype, 'listen', { times: 1 });
    const node = await startNode({ cfg, dataDir: dir, shareDir: dir, listenHost: cfg.self.host, discoveryEnabled: false });
    port = listen.mock.calls[0].result.address().port;
    return node;
  };
  let node = await start();
  t.after(() => node.close());
  const user = { clientId: 'cid', nick: 'nick', pub: id.pubB64 };
  const cidId = createIdentity({ dataDir: dir, nodeId: 'browser-cid' });
  const cidUser = { clientId: 'cid', nick: 'nick', pub: cidId.pubB64 };
  const hello = { ...user, type: 'hello', sig: id.sign(`hello|cid|nick|${user.pub}`) };
  const loginFrame = (clientId = 'cid', challenge, nick = 'nick', extra = {}) =>
    ({ ...user, clientId, nick, ...extra, type: 'hello', challenge,
      sig: id.sign(`hello|${clientId}|${nick}|${user.pub}|${challenge}`) });
  const login = (ws, clientId = 'cid', challenge, nick = 'nick', extra = {}) => {
    ws.send(JSON.stringify(loginFrame(clientId, challenge, nick, extra)));
  };
  const loginCid = (ws, challenge, extra = {}) => {
    ws.send(JSON.stringify({ ...cidUser, type: 'hello', challenge,
      sig: cidId.sign(`hello|cid|nick|${cidUser.pub}|${challenge}`), ...extra }));
  };
  const loginAs = (ws, clientId, challenge, nick, extra = {}) => {
    const id = createIdentity({ dataDir: dir, nodeId: `browser-${clientId}` });
    ws.send(JSON.stringify({ ...user, clientId, nick, ...extra, type: 'hello', challenge,
      sig: id.sign(`hello|${clientId}|${nick}|${id.pubB64}|${challenge}`) }));
  };
  const open = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    t.after(() => ws.close());
    const challenge = new Promise(resolve => {
      ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'challenge') { ws._challenge = m.challenge; resolve(m.challenge); } };
    });
    await new Promise(resolve => { ws.onopen = resolve; });
    ws._challenge = await challenge;
    return ws;
  };
  return { open, login, loginFrame, loginAs, loginCid, id, cidId, user, cidUser, hello, dir, get history() { return node.history; }, file: join(dir, 'history-node.json'), restart: async () => { node.close(); node = await start(); } };
}

async function chatSession(f, clientId = 'cid') {
  const ws = await f.open();
  const frames = [];
  const auth = clientId === 'cid' ? f.cidUser : f.user;
  const authId = clientId === 'cid' ? f.cidId : f.id;
  const send = m => ws.send(JSON.stringify(m));
  const batch = async (messages, channel = 'general') => {
    const done = Promise.withResolvers();
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'history') done.resolve(m.messages);
      if (['chat', 'chat-ack', 'delivered'].includes(m.type)) frames.push(m);
    };
    messages.forEach(send);
    send({type:'switch_channel', channel});
    return done.promise;
  };
  await new Promise(resolve => {
    ws.onmessage = e => { if (JSON.parse(e.data).type === 'history') resolve(); };
    send({ ...auth, clientId, type: 'hello', challenge: ws._challenge,
      sig: authId.sign(`hello|${clientId}|nick|${auth.pub}|${ws._challenge}`) });
  });
  const ts = Date.now();
  const chat = (text, channel = 'general') => {
    const id = 'stable'; const ts = Date.now();
    return { ...auth, pub: authId.pubB64, clientId, type: 'chat', text, channel, ts, id,
      sig: authId.sign(`chat|${channel}|${clientId}|nick|${text}|${ts}|${id}`) };
  };
  return {batch, frames, chat};
}

test('browser handoff: unconfirmed live recalls never poison local history', {timeout:5000}, async t => {
  const f = await loopback(t), socket = await f.open(), b = await browser();
  const frames = [], send = m => socket.send(JSON.stringify(m));
  const barrier = async () => {
    await b.select('public','general');
    const req = b.sent.findLast(m => m.type === 'switch_channel');
    const ready = Promise.withResolvers();
    socket.onmessage = e => {
      const m = JSON.parse(e.data);
      frames.push(m);
      b.receive(m);
      if (m.type === 'history' && m.requestId === req.requestId) ready.resolve();
    };
    send(req);
    await ready.promise;
    await tick();
  };
  f.login(socket, 'cid', socket._challenge, 'nick', { skipHistory: true });
  const ts = Date.now();
  for (const [msgId, clientId] of [['wrong','other'],['right','cid']]) {
    send({type:'broadcast',kind:'recall',channel:'general',msgId,clientId,ts,id:'r'+msgId,src:'other',ttl:1,path:['other'],
      pub:f.user.pub,sig:f.id.sign(`recall|general|${clientId}|${msgId}|${ts}`)});
  }
  await barrier();
  assert.equal(f.history.list('general').length,2);
  assert.deepEqual(frames.filter(m=>m.type==='recall'),[]);
  assert.deepEqual(frames.find(m=>m.type==='history').messages,[]);
  assert.equal((await b.store.getAll('general')).length,0);
  for (const id of ['wrong','right']) send({...f.user,type:'chat',channel:'general',id,text:id,ts,
    sig:f.id.sign(`chat|general|cid|nick|${id}|${ts}|${id}`)});
  await barrier();
  assert.deepEqual(frames.filter(m=>m.type==='recall').map(m=>m.msgId),['right']);
  assert.equal((await b.store.getMessage('general','wrong')).text,'wrong');
  assert.equal((await b.store.getMessage('general','right')).recalled,true);
  assert.match(b.get('#messages').textContent,/wrong/);
  assert.doesNotMatch(b.get('#messages').textContent,/right/);
});

test('browser pages: empty first response plus continuous 601-row sync stays on demand', async () => {
  const b = await browser(), box = b.get('#messages');
  const rows = Array.from({length:601},(_,i)=>({id:`sync${i}`,text:`sync${i}`,ts:1}));
  const request = () => b.sent.findLast(m=>['switch_channel','history-page'].includes(m.type));
  const reply = async end => {
    b.receive({type:'history',requestId:request().requestId,messages:rows.slice(Math.max(0,end-50),end),hasMore:end>50});
    await tick();
  };
  await b.select('public');
  await reply(0);
  for (const end of [64,128,192,256,320,384,448,512,576,601]) {
    b.receive({type:'history-changed'});
    await reply(end);
    assert.equal(request().before,undefined);
    assert.deepEqual(box.children.map(el=>el.dataset.id).filter(Boolean),rows.slice(end-50,end).map(m=>m.id));
  }
  const visible = () => box.children.map(el=>el.dataset.id).filter(Boolean);
  const latest = rows.slice(-50).map(m=>m.id);
  await b.reconnect();
  await reply(0);
  assert.equal(visible().length,50);
  assert.deepEqual(visible(),latest);
  assert.equal(box.firstChild.id,'loadEarlier');
  b.receive({type:'history-changed'});
  await reply(601);
  assert.deepEqual(visible(),latest);
  assert.ok(!b.sent.some(m=>m.before));
  box.firstChild.click();
  assert.equal(request().before,'sync551');
  await reply(551);
  assert.equal(box.children.length,101);
});

test('browser handoff: resolved candidate inside the loaded range and reset after deleted anchor', async () => {
  const b = await browser(), box = b.get('#messages');
  await b.select('public');
  const request = () => b.sent.findLast(m=>['switch_channel','history-page'].includes(m.type));
  const page = async (ids, reset=false) => {
    b.receive({type:'history',requestId:request().requestId,messages:ids.map(id=>({id,text:id})),hasMore:true,reset});
    await tick();
  };
  await page(['a','c']);
  b.receive({type:'history-changed'});
  await page(['before','a','b','c']);
  assert.deepEqual(box.children.map(el=>el.dataset.id).filter(Boolean),['a','b','c']);
  box.firstChild.click();
  assert.equal(request().before,'a');
  await page(['b','c','d'],true);
  box.firstChild.click();
  assert.equal(request().before,'b');
});

test('browser handoff: resolved candidate before a formerly complete window is reachable', async () => {
  const b = await browser(), box = b.get('#messages');
  await b.select('public');
  const page = async ids => {
    const req = b.sent.findLast(m=>['switch_channel','history-page'].includes(m.type));
    b.receive({type:'history',requestId:req.requestId,messages:ids.map(id=>({id,text:id})),hasMore:false});
    await tick();
  };
  await page(['last']);
  b.receive({type:'history-changed',recheck:true});
  await page(['resolved','last']);
  assert.deepEqual(box.children.map(el=>el.dataset.id),['resolved','last']);
});

test('browser pages: legacy long anchor and missing cursor both answer', {timeout:10000}, async t => {
  const f = await loopback(t), ws = await f.open(), pages = [];
  const long = 'x'.repeat(1025);
  for (let i=0;i<51;i++) f.history.append({id:i===1?long:'m'+i,channel:'general',text:'old',ts:1});
  const done = Promise.withResolvers();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'history') pages.push(m);
    if (m.requestId === 4) done.resolve();
  };
  const send = m => ws.send(JSON.stringify(m));
  send(f.loginFrame('cid', ws._challenge, 'nick', { requestId: 1 }));
  for (const [before,requestId] of [[long,2],['deleted',3],[undefined,4]]) send({type:'history-page',channel:'general',before,requestId});
  await done.promise;
  assert.equal(pages[0].messages[0].id,long);
  assert.deepEqual(pages.map(m=>m.requestId),[1,2,3,4]);
  assert.deepEqual(pages[1].messages.map(m=>m.id),['m0']);
  assert.equal(pages[2].reset,true);
  assert.equal(pages[2].hasMore,true);
});

test('new chat and live broadcast share sync ID limit', async t => {
  const f = await loopback(t), {chat,batch,frames} = await chatSession(f);
  const signed = n => {
    const m = chat('new'), id = 'x'.repeat(n);
    return {...m,id,sig:f.cidId.sign(`chat|general|cid|nick|new|${m.ts}|${id}`)};
  };
  const rows = await batch([signed(512),signed(513),{...signed(1025),type:'broadcast',ttl:1,path:['a']}]);
  assert.deepEqual(rows.map(m=>m.id.length),[512]);
  assert.deepEqual(frames.filter(m=>m.type==='chat-ack').map(m=>m.id.length),[512]);
});

test('browser pages: exclusive ID, bounded UTF-8, current channel only', {timeout:10000}, async t => {
  const f = await loopback(t), ws = await f.open(), pages = [];
  const send = m => ws.send(JSON.stringify(m));
  const done = Promise.withResolvers();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'history') pages.push(m);
    if (m.type === 'history' && m.channel === 'room') done.resolve();
  };
  send(f.loginFrame('cid', ws._challenge, 'nick', { requestId: 1 }));
  const ts = Date.now();
  for (let i=0; i<70; i++) {
    const id = 'm'+i, text = i<20 ? '页'.repeat(3900) : id;
    send({...f.user,type:'chat',channel:'general',id,text,ts,sig:f.id.sign(`chat|general|cid|nick|${text}|${ts}|${id}`)});
  }
  send({type:'switch_channel',channel:'general',requestId:2});
  const read = {type:'history-page',channel:'general',before:'m20',requestId:3};
  send(read);
  send({...read,channel:'room'});
  send({...read,channel:'priv:room'});
  send({type:'switch_channel',channel:'room',requestId:4});
  await done.promise;
  assert.equal(pages[1].messages.length,50);
  assert.equal(pages[1].messages[0].id,'m20');
  assert.deepEqual(pages.map(p=>p.requestId),[1,2,3,4]);
  assert.equal(pages[2].messages.at(-1).id,'m19');
  assert.ok(pages[2].hasMore && Buffer.byteLength(JSON.stringify(pages[2])) <= 128*1024);
});

test('browser pages: bounded cache, earlier, refresh through overlap, recall and stale rounds', async () => {
  const b = await browser(), box = b.get('#messages');
  const row = i => ({id:'m'+i, text:'body'+i, channel:'room', ts:i});
  for (let i=0;i<110;i++) await b.store.upsertMessage(row(i));
  await b.store.markRecalled('room','m5');
  const request = () => b.sent.findLast(m => ['switch_channel','history-page'].includes(m.type));
  const page = (messages,hasMore=true,req=request()) => b.receive({type:'history',requestId:req.requestId,messages,hasMore});
  const ids = () => box.children.map(c=>c.dataset.id).filter(Boolean);
  await b.select('public');
  assert.ok(ids().length<=50);
  page([row(108),row(109)]);
  await tick();
  assert.deepEqual(ids(),['m108','m109']);
  box.firstChild.click();
  const earlier = request();
  assert.equal(earlier.before,'m108');
  b.receive({...row(110),type:'chat'});
  b.receive({type:'recall',msgId:'m6'});
  page([row(5),row(6),row(7)],false);
  await tick();
  page([row(4)],false,earlier);
  assert.deepEqual(ids(),['m5','m6','m7','m108','m109','m110']);
  assert.doesNotMatch(box.textContent,/body[56]\b/);
  b.receive({type:'history-changed'});
  await tick();
  assert.equal(request().type,'history-page');
  assert.equal(request().before,undefined);
  page([row(112),row(113)]);
  await tick();
  assert.equal(request().before,'m112');
  page([{...row(109),recalled:true},row(110),row(111)]);
  await tick();
  assert.deepEqual(ids(),['m5','m6','m7','m108','m109','m110','m111','m112','m113']);
  assert.doesNotMatch(box.textContent,/body109/);
  await b.select('public');
  const stale = request();
  await b.select('private');
  await b.select('public');
  page([row(120)],true,stale);
  page([row(121)],true,{});
  const old = request();
  await b.connect();
  page([row(122)],true,old);
  await tick();
  for (const id of ['m120','m121','m122']) assert.equal(await b.store.getMessage('room',id),null);
});

test('browser pages: empty node keeps local history paged and queued text visible', async () => {
  const b = await browser(), box = b.get('#messages');
  for (let i=0;i<60;i++) await b.store.upsertMessage({id:`cached${i}`,ts:i,channel:'room',text:`cached${i}`});
  await b.select('public');
  const {requestId} = b.sent.findLast(m => m.type === 'switch_channel');
  b.send('pending');
  await tick();
  b.receive({type:'history',requestId,messages:[],hasMore:false});
  await tick();
  assert.match(box.textContent,/cached59/);
  assert.doesNotMatch(box.textContent,/cached9\b/);
  box.firstChild.click();
  await tick();
  assert.match(box.textContent,/cached9\b/);
  assert.match(box.textContent,/pending/);
  assert.equal((await b.store.listOutbox()).length,1);
});

test('browser pages: refresh merges existing live file and does not reveal older tombstones', async () => {
  const b = await browser(), box = b.get('#messages');
  await b.select('public');
  const page = async messages => {
    const {requestId} = b.sent.findLast(m => ['history-page','switch_channel'].includes(m.type));
    b.receive({type:'history',requestId,messages,hasMore:true});
    await tick();
  };
  const file = {fileId:'file1',name:'sample'};
  await page([{id:'first',text:'first'}]);
  b.receive({...file,type:'file'});
  b.receive({type:'history-changed'});
  await page([{id:'outside',recalled:true},{id:'first',text:'first'},{...file,id:'file:meta'}]);
  assert.equal(box.children.filter(el=>el.dataset.fileKey).length,1);
  assert.equal(b.run('seen.has("outside")'),false);
  assert.equal((await b.store.getMessage('room','outside')).recalled,true);
  const delayed = Promise.withResolvers();
  b.store.getMessage = () => delayed.promise;
  box.firstChild.click();
  await page([{id:'delayed',text:'delayed'}]);
  await b.select('private');
  await b.select('public');
  delayed.resolve(null);
  await tick();
  assert.doesNotMatch(box.textContent,/delayed/);
});

test('browser signs explicit channel and ID and never replays malformed legacy entries', async () => {
  const b = await browser();
  const row = {channel:'general',channelType:'public',clientId:b.run('myClientId'),nick:'test',text:'no ID',ts:1};
  await b.store.enqueue(row);
  await b.store.enqueue({...row, id:'',text:'empty ID'});
  b.send('reliable');
  await tick();
  assert.deepEqual(b.sent.map(m => m.text), ['reliable']);
  const [m] = b.sent;
  assert.equal(m.channel,'general');
  assert.ok(m.id && m.sig);
  assert.deepEqual(b.signed, [`chat|general|${m.clientId}|test|reliable|${m.ts}|${m.id}`]);
});

test('legacy incomplete frames are one-shot, never ACKed and cannot move after switching', {timeout:5000}, async t => {
  const f = await loopback(t);
  const {batch,frames} = await chatSession(f);
  const ts = Date.now();
  const u = f.cidUser, i = f.cidId;
  const legacy = (text, id, channel) => ({...u,pub:i.pubB64,type:'chat',text,id,channel,ts,
    sig:i.sign(`chat|${channel || ''}|cid|nick|${text}|${ts}|${id || ''}`)});
  const items = [legacy('both'), legacy('no channel','stable'), legacy('no id',undefined,'general')];
  const history = await batch([...items,...items]);
  assert.deepEqual(history.map(m => m.text), ['both','no channel','no id']);
  assert.deepEqual(frames.map(m => m.type), ['chat','chat','chat']);
  await batch([], 'room');
  assert.deepEqual(await batch(items, 'room'), []);
  await f.restart();
  const again = await chatSession(f);
  await again.batch([], 'room');
  assert.deepEqual(await again.batch(items,'room'), []);
});

test('ordinary broadcast cannot impersonate a peer before or after browser login', {timeout:5000}, async t => {
  const f = await loopback(t), ws = await f.open();
  const send = m => ws.send(JSON.stringify(m));
  const fake = {type:'broadcast',clientId:'victim',nick:'victim',text:'forged',ts:1,src:'peer',channel:'general',ttl:5,path:['peer']};
  const ready = new Promise(resolve => { ws.onmessage = e => { const m=JSON.parse(e.data); if (m.requestId===9) resolve(m.messages); }; });
  send({...fake,id:'anon'});
  f.login(ws,'cid',ws._challenge);
  send({...fake,id:'logged'});
  send({type:'switch_channel',channel:'general',requestId:9});
  assert.deepEqual(await ready,[]);
  assert.deepEqual(f.history.list(),[]);
});

test('sync before live forwards once downstream without repeating echo, ACK relay or disk write', {timeout:5000}, async t => {
  const downstream = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(downstream,'listening');
  t.after(() => { for (const ws of downstream.clients) ws.terminate(); downstream.close(); });
  const connected = once(downstream,'connection');
  const f = await loopback(t,[{id:'next',host:'127.0.0.1',port:downstream.address().port}]);
  const [peer] = await connected;
  const forwarded = [], browserBarrier = Promise.withResolvers(), barrier = Promise.withResolvers();
  peer.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.id === 'stable') forwarded.push(m);
    if (m.id === 'browser-barrier') browserBarrier.resolve();
    if (m.id === 'barrier') barrier.resolve();
  });
  const {batch,frames,chat} = await chatSession(f);
  const m = chat('synced');
  const live = {type:'broadcast', id:m.id, ts:m.ts, clientId:m.clientId, nick:m.nick, channel:m.channel, text:m.text, ttl:5, path:['source']};
  // Respond on the configured legacy peer socket, not via an unsolicited browser frame.
  const sync = {type:'broadcast',kind:'history-sync-reply',channel:'general',ts:m.ts,id:'sync',src:'next',ttl:5,path:[],messages:[live]};
  peer.send(JSON.stringify(sync));
  peer.ping();
  await once(peer, 'pong');
  assert.deepEqual((await batch([])).map(r => r.id), ['stable']);
  const marker = {type:'broadcast',kind:'count',src:'source',count:1,ts:m.ts,ttl:5,path:['source']};
  await batch([m]);
  peer.send(JSON.stringify({...live,text:'conflict'}));
  peer.send(JSON.stringify({...marker,id:'browser-barrier'}));
  await browserBarrier.promise;
  assert.deepEqual(forwarded, []);
  for (const msg of [live,live,{...marker,id:'barrier'}]) peer.send(JSON.stringify(msg));
  await barrier.promise;
  await batch([]);
  assert.deepEqual(forwarded.map(x => [x.text,x.path]), [['synced',['source','node']]]);
  assert.deepEqual(frames.map(x => x.type), ['chat-ack']);
  assert.equal(existsSync(f.file+'.bak'), false);
});

test('VM browser recovers a dropped loopback ACK with one echo and one disk write', {timeout:5000}, async t => {
  const f = await loopback(t);
  const b = await browser();
  const socket = await f.open();
  b.ctx.WebSocket = class {
    static OPEN = 1;
    constructor() { return socket; }
  };
  b.ctx.Ed25519.sign = (_, bytes) => Buffer.from(f.id.sign(Buffer.from(bytes).toString()), 'base64');
  b.run(`idPubB64 = ${JSON.stringify(f.user.pub)}; connect('fixture')`);
  const receive = socket.onmessage;
  const ready = Promise.withResolvers(), lost = Promise.withResolvers(), accepted = Promise.withResolvers();
  const echoes = [];
  let acks = 0;
  socket.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'chat') echoes.push(m.id);
    if (m.type === 'chat-ack' && ++acks === 1) { lost.resolve(m); return; }
    receive(e);
    if (m.type === 'history') ready.resolve();
    if (m.type === 'chat-ack') accepted.resolve(m);
  };
  await socket.onopen();
  b.deliver();
  await ready.promise;
  b.send('drop first ack');
  const first = await lost.promise;
  assert.equal((await b.store.listOutbox())[0].id, first.id);
  b.run('Date.now = () => 9e14');
  b.timers.get(5000)();
  assert.deepEqual(await accepted.promise, first);
  await tick();
  assert.equal((await b.store.listOutbox()).length, 0);
  assert.deepEqual(echoes, [first.id]);
  assert.equal(existsSync(f.file + '.bak'), false);
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')).channels.general.map(m => m.id), [first.id]);
});

test('sender-only acceptance survives restart; conflicts, mismatches and invalid signatures get no ACK', {timeout:5000}, async t => {
  const f = await loopback(t);
  const witness = await chatSession(f, 'watch');
  await witness.batch([]);
  const {batch, frames, chat} = await chatSession(f);
  const m = chat('first');
  await batch([m]);
  const snapshot = readFileSync(f.file, 'utf8');
  const history = await batch([m, chat('conflict'), {...m, sig:'bad'}, chat('other','room')]);
  await witness.batch([]);
  const ack = {type:'chat-ack', channel:'general', clientId:'cid', id:m.id, storage:'persisted'};
  assert.deepEqual(frames.filter(x => x.type !== 'chat'), [ack,ack]);
  assert.deepEqual(witness.frames.map(x => x.type), ['chat']);
  assert.deepEqual(history.map(x => x.text), ['first']);
  assert.equal(readFileSync(f.file,'utf8'), snapshot);
  assert.equal(existsSync(f.file+'.bak'), false);
  await f.restart();
  const again = await chatSession(f);
  await again.batch([m, chat('conflict')], 'room');
  assert.deepEqual(again.frames, [ack]);
  const transient = chat('temporary', 'room');
  await again.batch([transient, transient], 'room');
  assert.deepEqual(again.frames.slice(1).map(x => x.storage || x.type), ['chat','memory','memory']);
  assert.ok(!readFileSync(f.file,'utf8').includes('temporary'));
});

test('encrypted restart re-acks without rewriting and locked general never falls back to plaintext', {timeout:5000}, async t => {
  const f = await loopback(t);
  process.env.CHANNEL_PASSES = '{"general":"fixture"}';
  await f.restart();
  const sender = await chatSession(f);
  const m = sender.chat('secret');
  await sender.batch([m]);
  const stored = readFileSync(f.file,'utf8');
  assert.ok(!stored.includes('secret'));
  await f.restart();
  const again = await chatSession(f);
  await again.batch([m]);
  assert.deepEqual(again.frames.map(x => x.storage || x.type), ['persisted']);
  assert.equal(readFileSync(f.file,'utf8'), stored);
  process.env.CHANNEL_PASSES = '{}';
  await f.restart();
  const locked = await chatSession(f);
  await locked.batch([locked.chat('new plaintext')]);
  assert.deepEqual(locked.frames.map(x => x.storage || x.type), ['chat','memory']);
  assert.equal(readFileSync(f.file,'utf8'), stored);
});

test('disk failure rolls back before relay and same ID can retry', {timeout:5000}, async t => {
  const f = await loopback(t);
  const {batch, frames, chat} = await chatSession(f);
  const m = chat('recover');
  await batch([], 'room');
  await batch([chat('seed','room')]);
  frames.length = 0;
  mkdirSync(f.file+'.bak');
  assert.deepEqual(await batch([m]), []);
  assert.deepEqual(frames, []);
  rmSync(f.file+'.bak', {recursive:true});
  assert.equal((await batch([m])).length, 1);
  assert.deepEqual(frames.map(x => x.storage || x.type), ['chat','persisted']);
});

test('mock gateway never fetches a channel override or probe', {timeout:5000}, async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ok:false}));
  const f = await loopback(t, [], {gateway:true,mockSources:true});
  const ws = await f.open();
  const probe = Promise.withResolvers(), news = Promise.withResolvers();
  const source = {channel:'general',newsUrl:'https://example.invalid/',newsParser:'rss'};
  f.login(ws, 'cid', ws._challenge);
  await new Promise(resolve => {
    ws.onmessage = e => { if (JSON.parse(e.data).type === 'history') resolve(); };
  });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'feed-probe-result') probe.resolve(m);
    if (m.type === 'feed-news') news.resolve(m);
  };
  ws.send(JSON.stringify({type:'channel-feeds-set',...source}));
  ws.send(JSON.stringify({type:'feed-probe',...source}));
  assert.equal((await probe.promise).ok,false);
  ws.send(JSON.stringify({type:'broadcast',kind:'feed-subscribe',channel:'general',topic:'IT',feedType:'news',id:'sub',src:'node',ts:1,ttl:6,path:[]}));
  assert.equal(fetch.mock.callCount(),0);
  assert.match((await news.promise).item.title,/模拟新闻/);
});

test('node echoes probe id and channel even on validation failure', { timeout: 5000 }, async t => {
  const f = await loopback(t, [], { gateway: true, mockSources: true });
  const ws = await f.open();
  const result = new Promise(resolve => { ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'feed-probe-result') resolve(m);
  }; });
  f.login(ws, 'cid', ws._challenge);
  ws.send(JSON.stringify({ type: 'feed-probe', id: 'test', channel: 'room', newsUrl: 'https://example.invalid/' }));
  const m = await result;
  assert.deepEqual([m.id, m.channel, m.ok], ['test', 'room', false]);
});

test('old socket close and error leave its replacement registered for broadcasts', { timeout: 5000 }, async t => {
  const { open, login: helloLogin, user, id } = await loopback(t);
  const old = await open();
  const closed = Promise.withResolvers();
  const close = ServerSocket.prototype.close;
  t.mock.method(ServerSocket.prototype, 'close', function(...args) {
    this.once('close', () => closed.resolve(this));
    return close.apply(this, args);
  });
  const login = async ws => {
    const ready = new Promise(resolve => { ws.onmessage = e => { if (JSON.parse(e.data).type === 'history') resolve(); }; });
    helloLogin(ws, 'cid', ws._challenge);
    await ready;
  };
  await login(old);
  const next = await open();
  await login(next);
  const retired = await closed.promise;
  retired.emit('error', new Error('late error'));
  retired.emit('message', JSON.stringify({type:'new_channel',channel:'retired'}));
  const chats = [];
  const done = new Promise(resolve => { next.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'chat') chats.push(m.text);
    if (m.type === 'history') resolve();
  }; });
  const ts = Date.now();
  next.send(JSON.stringify({ ...user, type: 'chat', ts, text: 'live', sig: id.sign(`chat||cid|nick|live|${ts}|`) }));
  next.send(JSON.stringify({ type: 'switch_channel', channel: 'general' }));
  await done;
  assert.deepEqual(chats, ['live']);
  const channels = await new Promise(resolve => {
    next.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'channels') resolve(m.list); };
    next.send(JSON.stringify({type:'switch_channel',channel:'general'}));
  });
  assert.ok(!channels.includes('retired'));
});

test('node tags history and rejects explicit mismatch but accepts omitted channel', { timeout: 5000 }, async t => {
  const { open, login, id, user } = await loopback(t);
  const ws = await open();
  const history = [];
  const done = new Promise(resolve => { ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'history' && history.push(m) === 3) resolve();
  }; });
  const send = m => ws.send(JSON.stringify(m));
  login(ws, 'cid', ws._challenge);
  send({ type: 'switch_channel', channel: 'room' });
  for (const channel of ['general', undefined, 'room']) {
    const ts = Date.now(), text = channel || 'legacy';
    send({ ...user, type: 'chat', channel, text, ts, sig: id.sign(`chat|${channel || ''}|cid|nick|${text}|${ts}|`) });
  }
  send({ type: 'switch_channel', channel: 'room' });
  await done;
  assert.deepEqual(history[2].messages.map(m => m.text), ['legacy', 'room']);
  assert.deepEqual(history.map(m => m.channel), ['general', 'room', 'room']);
});

test('hello requires the issued challenge, rejects replay, wrong keys and legacy frames', { timeout: 5000 }, async t => {
  const f = await loopback(t);
  const closeOf = ws => new Promise(resolve => { ws.onclose = ev => resolve(ev.code); });
  const attempt = async (ws, frame) => {
    const closed = closeOf(ws);
    ws.send(JSON.stringify(frame));
    return Promise.race([closed, new Promise(r => setTimeout(() => r('open'), 300))]);
  };
  const a = await f.open();
  assert.equal(a._challenge && a._challenge.length, 32);
  assert.equal(await attempt(a, { ...f.user, type: 'hello', challenge: 'b'.repeat(32), sig: f.id.sign(`hello|cid|nick|${f.user.pub}|${'b'.repeat(32)}`) }), 4403);
  const b = await f.open();
  assert.equal(await attempt(b, { ...f.user, type: 'hello', sig: f.id.sign(`hello|cid|nick|${f.user.pub}`) }), 4403);
  const c = await f.open();
  const good = f.loginFrame('cid', c._challenge);
  assert.equal(await attempt(c, good), 'open');
  assert.equal(await attempt(c, good), 4403);
  const other = createIdentity({ dataDir: f.dir, nodeId: 'o' });
  const d = await f.open();
  assert.equal(await attempt(d, { ...f.user, pub: other.pubB64, type: 'hello', challenge: d._challenge,
    sig: other.sign(`hello|cid|nick|${other.pubB64}|${d._challenge}`) }), 4403);
  await f.restart();
  const e = await f.open();
  const mismatch = f.loginFrame('cid', e._challenge);
  mismatch.pub = other.pubB64;
  mismatch.sig = other.sign(`hello|cid|nick|${other.pubB64}|${e._challenge}`);
  assert.equal(await attempt(e, mismatch), 4403);
  const g = await f.open();
  assert.equal(await attempt(g, f.loginFrame('cid', g._challenge)), 'open');
});

test('relogin under another nickname retires the previous client ID session', {timeout:5000}, async t => {
  const f = await loopback(t);
  const openAs = async nick => {
    const ws = await f.open();
    const ready = new Promise(resolve => { ws.onmessage = e => { if (JSON.parse(e.data).type === 'history') resolve(); }; });
    f.login(ws,'cid',ws._challenge,nick);
    await ready;
    return ws;
  };
  const previous = await openAs('first');
  const closed = new Promise(resolve => { previous.onclose = resolve; });
  const current = await openAs('second');
  const nick = 'third';
  const users = new Promise(resolve => { current.onmessage = e => { const m=JSON.parse(e.data); if (m.type==='users' && m.list.includes(nick)) resolve(m.list); }; });
  current.send(JSON.stringify({...f.user,type:'rename',nick,sig:f.id.sign(`rename|cid|${nick}`)}));
  assert.deepEqual(await users,[nick]);
  await closed;
});

test('duplicate hello revokes queued operations before socket close', {timeout:5000}, async t => {
  const f = await loopback(t), ws = await f.open();
  const hello = JSON.stringify(f.loginFrame('cid',ws._challenge));
  const closed = new Promise(resolve => { ws.onclose = e => resolve(e.code); });
  ws.send(hello);
  ws.send(hello);
  ws.send(JSON.stringify({type:'new_channel',channel:'late'}));
  assert.equal(await closed,4403);
  const next = await f.open();
  const list = new Promise(resolve => { next.onmessage = e => {const m = JSON.parse(e.data); if (m.type==='channels') resolve(m.list);}; });
  f.login(next,'cid',next._challenge);
  assert.ok(!(await list).includes('late'));
});

test('legacy hello is rejected by default and accepted only with allowLegacyHello', { timeout: 5000 }, async t => {
  const closeOf = ws => new Promise(resolve => { ws.onclose = ev => resolve(ev.code); });
  const attempt = async (ws, frame) => {
    const closed = closeOf(ws);
    ws.send(JSON.stringify(frame));
    return Promise.race([closed, new Promise(r => setTimeout(() => r('open'), 300))]);
  };
  const strict = await loopback(t);
  const a = await strict.open();
  assert.equal(await attempt(a, strict.hello), 4403);
  const permissive = await loopback(t, [], undefined, { allowLegacyHello: true });
  const b = await permissive.open();
  assert.equal(await attempt(b, permissive.hello), 'open');
  const ts = Date.now();
  const got = new Promise(resolve => { b.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'chat') resolve(m); }; });
  b.send(JSON.stringify({ ...permissive.user, type: 'chat', channel: 'general', text: 'legacy-ok', ts,
    sig: permissive.id.sign(`chat|general|cid|nick|legacy-ok|${ts}|`) }));
  assert.equal((await got).text, 'legacy-ok', 'legacy hello leaves the socket usable');
  const response = new Promise(resolve => { b.onmessage = e => { const m = JSON.parse(e.data); if (['denied','feed-config-ack'].includes(m.type)) resolve(m.type); }; });
  b.send(JSON.stringify({type:'channel-feeds-reset',channel:'general'}));
  assert.equal(await response,'denied');
});

test('browser signs the server challenge and falls back to legacy hello only without one', async () => {
  const b = await browser();
  await b.run('connect("test")');
  const pending = b.run('ws.onopen()');
  await tick();
  assert.deepEqual(b.sent, []);
  b.deliver();
  await pending;
  await tick();
  const hello = b.sent.find(m => m.type === 'hello');
  assert.equal(hello.challenge, 'a'.repeat(32));
  assert.ok(b.signed.includes(`hello|${b.run('myClientId')}|test|${b.run('idPubB64')}|${'a'.repeat(32)}`));

  b.sent.length = 0; b.signed.length = 0;
  b.ctx.setTimeout = (fn, ms) => { if (ms === 1500) fn(); return ms; };
  await b.run('connect("legacy")');
  await b.run('ws.onopen()');
  await tick();
  assert.equal(b.sent[0].type, 'hello');
  assert.equal('challenge' in b.sent[0], false);
  assert.ok(b.signed.includes(`hello|${b.run('myClientId')}|test|${b.run('idPubB64')}`));
});

test('favorites panel warns when unencrypted, locked or failed and favorites frames omit attachments', async () => {
  const b = await browser();
  b.receive({ type: 'favorites', list: [], encrypted: false, locked: false });
  await tick();
  const box = b.get('#favList');
  assert.match(box.children[0].textContent, /未启用加密，仅存于本节点内存/);

  b.receive({ type: 'favorites', list: [], encrypted: true, locked: true, ok: false, error: 'locked' });
  await tick();
  assert.match(box.children[0].textContent, /锁定/);

  b.receive({ type: 'favorites', list: [{ id: 'm1', nick: 'n', text: 'hi' }], encrypted: true, locked: false, ok: true });
  await tick();
  assert.equal(box.children.length, 1);
  assert.equal(box.children[0].className, 'msg favrow');

  b.sent.length = 0;
  b.run('toggleFav({id:"img1", nick:"n", text:"[img]", ts:1, fileId:"f1", url:"/file/f1", mime:"image/png"})');
  assert.deepEqual(b.sent, [], '附件/图片收藏不外发');
  b.run('toggleFav({id:"m2", nick:"n", text:"hi", ts:1, channel:"general", clientId:"c", fileId:"f2", url:"/x"})');
  assert.deepEqual(b.sent, [], '附件收藏不外发');
  b.run('toggleFav({id:"m1", nick:"n", text:"hi", ts:1, channel:"general", clientId:"c"})');
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0].type, 'favorite_remove', '已收藏 m1 再点取消');

  await b.select('private');
  b.sent.length = 0;
  b.run('toggleFav({id:"p1", nick:"n", text:"secret"})');
  assert.deepEqual(b.sent, [], '私人频道不发送收藏帧');
});

test('favorites are isolated by verified identity and ignore unauthenticated frames', { timeout: 8000 }, async t => {
  const env = process.env;
  process.env = { ...env, STORAGE_PASSPHRASE: '', CHANNEL_PASSES: '{}', WIRE_SECRET: '' };
  t.after(() => { process.env = env; });
  const dir = mkdtempSync(join(tmpdir(), 'fav-iso-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = { self: { id: 'favnode', port: 0, host: '127.0.0.1' }, peers: [] };
  const listen = t.mock.method(Server.prototype, 'listen', { times: 1 });
  const node = await startNode({ cfg, dataDir: dir, shareDir: dir, listenHost: '127.0.0.1', discoveryEnabled: false });
  t.after(() => node.close());
  const port = listen.mock.calls[0].result.address().port;
  const url = `ws://127.0.0.1:${port}`;
  const idA = createIdentity({ dataDir: dir, nodeId: 'browser-a' });
  const idB = createIdentity({ dataDir: dir, nodeId: 'browser-b' });

  const open = async () => {
    const ws = new WebSocket(url);
    t.after(() => ws.close());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('open timeout')), 3000);
      ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'challenge') { clearTimeout(timer); ws._challenge = m.challenge; resolve(); } };
    });
    return ws;
  };
  const login = async (ws, id, clientId, nick) => {
    const hello = { type: 'hello', clientId, nick, pub: id.pubB64, challenge: ws._challenge,
      sig: id.sign(`hello|${clientId}|${nick}|${id.pubB64}|${ws._challenge}`) };
    const done = new Promise(resolve => { ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'history' || m.type === 'channels') resolve(); }; });
    ws.send(JSON.stringify(hello));
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('login timeout')), 3000))]);
  };
  const fav = (ws, frame) => new Promise((resolve, reject) => {
    ws._fav = resolve;
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'favorites') resolve(m); };
    ws.send(JSON.stringify(frame));
    setTimeout(() => reject(new Error('favorites timeout')), 3000);
  });

  const anon = await open();
  let frames = [];
  anon.onmessage = e => frames.push(JSON.parse(e.data));
  anon.send(JSON.stringify({ type: 'favorite_list' }));
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(frames.filter(m => m.type === 'favorites'), [], 'unauthenticated favorites ignored');

  const wsA = await open(); await login(wsA, idA, 'ca', 'alice');
  const wsB = await open(); await login(wsB, idB, 'cb', 'bob');
  let r = await fav(wsA, { type: 'favorite_add', msg: { id: 'a:1', nick: 'alice', text: 'secret-a', ts: 1 } });
  assert.equal(r.ok, true);
  assert.equal(r.encrypted, false);
  r = await fav(wsB, { type: 'favorite_list' });
  assert.deepEqual(r.list, [], 'B 看不到 A 的收藏');
  r = await fav(wsA, { type: 'favorite_list' });
  assert.deepEqual(r.list.map(m => m.id), ['a:1']);
  r = await fav(wsB, { type: 'favorite_add', msg: { id: 'b:1', nick: 'bob', text: 'bob', ts: 2 } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.list.map(m => m.id), ['b:1']);
  assert.equal(existsSync(join(dir, 'favorites-favnode.json')), false, 'no passphrase keeps favorites in memory');
});
