import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

function graph(edges) {
  return Object.fromEntries([...'ABCD'].map(id => [id, edges.split(' ')
    .filter(edge => edge.includes(id)).map(edge => edge.replace(id, '')).sort()]));
}

export const graphs = {
  mesh: graph('AB AC AD BC BD CD'), chain: graph('AB BC CD'),
  star: graph('AB AC AD'), ring: graph('AB BC CD DA'),
};

export function metrics(samples, elapsedMs) {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { latencyMs: { p50: rank(.5), p95: rank(.95), p99: rank(.99) },
    messagesPerSecond: +(samples.length * 1000 / elapsedMs).toFixed(3) };
}

export function deliveries(expected, inboxes) {
  assert.equal(inboxes.length, 4);
  const last = new Map();
  for (const inbox of inboxes) {
    const seen = new Set();
    for (const { id, text, channel, at } of inbox) {
      const sent = expected.get(id);
      assert(sent && sent.text === text && channel === 'general' && at >= sent.start, 'unexpected delivery');
      assert(!seen.has(id), 'duplicate delivery');
      seen.add(id);
      last.set(id, Math.max(last.get(id) ?? 0, at - sent.start));
    }
    assert.equal(seen.size, expected.size, 'missing delivery');
  }
  return [...last.values()];
}

export async function benchmark(name, pages, nodes, chrome, cdp) {
  const children = [...nodes, chrome];
  const pids = children.map(p => p.pid);
  const rssKiB = {};
  function check() {
    cdp.check();
    for (const p of children) assert(p.exitCode === null && p.signalCode === null && !p.killed, 'process lost');
    for (const node of nodes) assert(node.connected && node.neighborsReady(), 'peer connection changed');
  }
  function sample() {
    check();
    const stats = execFileSync('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 3000 });
    const rss = new Map(stats.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number)));
    rss.set(process.pid, Math.round(process.memoryUsage.rss() / 1024));
    [...pages.map(p => p.id), 'chromeMain', 'runner'].forEach((key, i) => {
      const end = rss.get(pids[i] ?? process.pid);
      assert(Number.isSafeInteger(end) && end > 0, 'missing RSS: ' + key);
      const entry = rssKiB[key] ??= { initial: end, peak: end };
      Object.assign(entry, { peak: Math.max(entry.peak, end), end, delta: end - entry.initial });
    });
  }

  const expected = new Map();
  const chats = frames => frames.filter(f => f.type === 'chat');
  const inboxes = () => pages.map(p => chats(p.received()));
  const ready = `!!document.querySelector('#conn.ok') && document.querySelector('#online').textContent === '在线 4 人' && chanKey() === 'general' && publicReady()`;
  await Promise.all(pages.map(p => p.wait(ready)));
  for (const p of pages) assert.equal(p.frames().filter(f => f.type === 'hello').length, 1);
  cdp.monitor();
  sample();
  async function runRound(round, guard) {
    const batch = await Promise.all(pages.map(async p => {
      guard();
      const text = `${name}-${round}-${p.id}`;
      const start = performance.now();
      await p.send(text);
      return { p, text, start };
    }));
    guard();
    while (batch.some(({ p }) => chats(p.frames()).length < round)) {
      guard();
      await delay(1);
    }
    for (const item of batch) {
      const sent = chats(item.p.frames())[round - 1];
      assert(sent.id && sent.clientId && sent.channel === 'general' && sent.text === item.text && !expected.has(sent.id), 'invalid send');
      expected.set(sent.id, item);
    }
    while (true) {
      guard();
      const frames = inboxes();
      if (frames.every(list => list.length >= expected.size) && pages.every(p =>
        p.received().filter(f => f.type === 'chat-ack').length >= round)) {
        deliveries(expected, frames);
        for (const { p } of batch) {
          const sent = chats(p.frames())[round - 1];
          const ack = p.received().filter(f => f.type === 'chat-ack')[round - 1];
          assert(ack.id === sent.id && ack.clientId === sent.clientId && ack.channel === 'general' && ack.storage === 'persisted', 'invalid ACK');
        }
        if ((await Promise.all(pages.map(p => p.outbox()))).every(keys => !keys.length)) break;
      }
      await delay(1);
    }
    guard();
  }
  const begin = performance.now();
  let elapsedMs;
  for (let round = 1; round <= 25; round++) {
    const timeout = Error(`round ${round} timeout`);
    const deadline = performance.now() + 30000;
    let timer, timedOut = false;
    function guard() {
      if (timedOut || performance.now() >= deadline) throw timeout;
      check();
    }
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(timeout);
      }, 30000);
    });
    try {
      await Promise.race([runRound(round, guard), expired]);
    } finally {
      clearTimeout(timer);
    }
    elapsedMs = performance.now() - begin;
    sample();
  }
  await delay(2000);
  sample();
  await Promise.all(pages.map(async p => {
    assert(await p.evaluate(ready), 'page disconnected');
    assert.equal((await p.outbox()).length, 0);
    const rows = await p.rows();
    assert.equal(rows.length, expected.size);
    assert.equal(new Set(rows.map(r => r.id)).size, expected.size);
    for (const row of rows) assert(expected.has(row.id) && expected.get(row.id).text === row.text, 'invalid render');
  }));
  check();
  assert.equal(chats(cdp.frames).length, 100);
  assert.equal(cdp.received.filter(f => f.type === 'chat-ack').length, 100);
  const received = chats(cdp.received).length;
  assert.equal(received, 400);
  const samples = deliveries(expected, inboxes());
  return { topology: name, messages: samples.length, received, crossNode: received - samples.length,
    elapsedMs: +elapsedMs.toFixed(3), ...metrics(samples, elapsedMs), rssKiB };
}
