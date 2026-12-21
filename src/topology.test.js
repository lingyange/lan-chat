import assert from 'node:assert/strict';
import test from 'node:test';
import { graphs, metrics, deliveries, benchmark } from '../scripts/topology.mjs';

test('exact bidirectional neighbors in A/B/C/D order', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(graphs).map(([name, graph]) =>
    [name, [...'ABCD'].map(id => graph[id].join(''))])), {
    mesh: ['BCD', 'ACD', 'ABD', 'ABC'], chain: ['B', 'AC', 'BD', 'C'],
    star: ['BCD', 'A', 'A', 'A'], ring: ['BD', 'AC', 'BD', 'AC'],
  });
});

test('nearest ranks and original messages per second', () => {
  const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(sorted[Math.ceil(0.95 * 100) - 1], 95);
  assert.deepEqual(metrics(sorted.reverse(), 2500), {
    latencyMs: { p50: 50, p95: 95, p99: 99 }, messagesPerSecond: 40,
  });
});

test('last inbound observation per message, including sender echo', () => {
  const expected = new Map([['1', { text: 'sample', start: 10 }]]);
  const frames = [12, 19, 13, 15].map(at => [{ id: '1', text: 'sample', channel: 'general', at }]);
  assert.deepEqual(deliveries(expected, frames), [9]);
  assert.throws(() => deliveries(expected, [[], ...frames.slice(1)]), /missing/);
  assert.throws(() => deliveries(expected, [frames[0].concat(frames[0]), ...frames.slice(1)]), /duplicate/);
  for (const change of [{ id: '2' }, { channel: 'wrong' }, { text: 'wrong' }]) {
    assert.throws(() => deliveries(expected, [[{ ...frames[0][0], ...change }], ...frames.slice(1)]), /unexpected/);
  }
});

for (const stalled of ['send', 'outbox']) {
  test(`round deadline interrupts ${stalled} without starting another round`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = { pid: process.pid, exitCode: null, signalCode: null, connected: true, neighborsReady: () => true };
    const sent = [], blocked = Promise.withResolvers(), started = Promise.withResolvers();
    const pages = [...'ABCD'].map(id => ({
      id, wait() {},
      frames: () => [{ type: 'hello' }, ...sent.filter(f => f.id === id)],
      received: () => [...sent, { id, clientId: id, channel: 'general', type: 'chat-ack', storage: 'persisted' }],
      send(text) {
        sent.push({ type: 'chat', id, clientId: id, text, channel: 'general', at: performance.now() });
        if (stalled === 'send') return blocked.promise;
        return new Promise(resolve => setTimeout(resolve, 29000));
      },
      outbox() { started.resolve(); return blocked.promise; },
    }));
    const run = benchmark('mesh', pages, pages.map(() => child), child, { check() {}, monitor() {} });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    assert.equal(sent.length, 4);
    t.mock.timers.tick(29000);
    if (stalled === 'outbox') await started.promise;
    t.mock.timers.tick(1000);
    await assert.rejects(Promise.race([run, flush()]), /round 1 timeout/);
    blocked.resolve([]);
    await flush();
    assert.equal(sent.length, 4);
  });
}
