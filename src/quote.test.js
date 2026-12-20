import test from 'node:test';
import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity } from './identity.js';
import { startNode } from './node.js';

test('signed browser quotes: only bounded chat/news fields enter history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lan-quote-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = '127.0.0.1';
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const node = await startNode({ cfg: { self: { id: 'quote', host, port }, peers: [] },
    dataDir: join(root, 'node'), shareDir: join(root, 'share'), listenHost: host, discoveryEnabled: false });
  t.after(() => node.close());
  const ws = new WebSocket(`ws://${host}:${port}`);
  t.after(() => ws.close());
  const signal = AbortSignal.timeout(5000);
  const challenge = new Promise(resolve => {
    const h = e => { const m = JSON.parse(e.data); if (m.type === 'challenge') { ws.removeEventListener('message', h); resolve(m.challenge); } };
    ws.addEventListener('message', h);
  });
  await once(ws, 'open', { signal });
  const { pubB64: pub, sign } = createIdentity({ dataDir: root, nodeId: 'browser' });
  const user = { clientId: 'test', nick: 'alice', pub };
  const messages = on(ws, 'message', { signal });
  t.after(() => messages.return());
  const ch = await challenge;
  ws.send(JSON.stringify({ ...user, type: 'hello', challenge: ch, sig: sign(`hello|test|alice|${pub}|${ch}`) }));
  const chat = { kind: 'chat', id: 'source', nick: 'bob', text: 'hello', ts: Date.now() };
  const news = { kind: 'news', id: '', nick: 'sys', text: 'title', link: 'https://example.org/article' };
  const cases = [
    [{ ...chat, extra: { nested: true }, link: news.link }, chat],
    [{ ...news, extra: true, ts: 123 }, news],
    ...[{ kind: 'bad' }, { nick: {} }, { id: [] }, { text: 2 }, { ts: '123' }, { ts: -1 },
      { nick: 'n'.repeat(129) }, { id: 'i'.repeat(257) }, { text: 'x'.repeat(4001) }]
      .map(fields => [{ ...chat, ...fields }, undefined]),
    ...[{}, 'javascript:void(0)', 'https://example.org/' + 'x'.repeat(2048)].map(link => [{ ...news, link }, undefined]),
  ];
  for (const [i, [quote]] of cases.entries()) {
    const id = `reply-${i}`, ts = Date.now();
    ws.send(JSON.stringify({ ...user, type: 'chat', channel: 'general', id, ts, text: 'reply', quote,
      sig: sign(`chat|general|test|alice|reply|${ts}|${id}`) }));
    let ack;
    do { ack = JSON.parse((await messages.next()).value[0].data); } while (ack.type !== 'chat-ack');
    assert.equal(ack.id, id);
    assert.equal(ack.storage, 'persisted');
  }
  const history = node.history.list('general');
  assert.equal(history.length, cases.length);
  for (const [i, [, expected]] of cases.entries()) assert.deepEqual(history.find(m => m.id === `reply-${i}`).quote, expected);
});
