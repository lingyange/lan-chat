import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { randomBytes, verify } from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { benchmark, graphs } from './topology.mjs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
if (import.meta.main && process.send) {
  // Fail closed before any multicast or wildcard bind, even on regression.
  dgram.createSocket = () => assert.fail('unexpected discovery');
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (port, addr, cb) {
    assert.equal(addr, host);
    return listen.call(this, port, addr, cb);
  };
  process.on('disconnect', () => process.exit());
  const { startNode } = await import('../src/node.js');
  const [cfg] = await once(process, 'message');
  if (cfg.topology) {
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      this.once('connect', () => {
        assert.equal(this.remoteAddress, host);
        const port = this.remotePort;
        process.send({ port, up: true });
        this.once('close', () => process.connected && process.send({ port, up: false }));
      });
      return connect.apply(this, args);
    };
  }
  const node = await startNode({ cfg, listenHost: host, discoveryEnabled: false,
    dataDir: cfg.self.id, shareDir: cfg.self.id + '-share', publicDir: join(import.meta.dirname, '../public') });
  process.once('SIGTERM', () => {
    node.close();
    process.channel?.unref();
  });
  process.send('ready');
} else if (import.meta.main) {
  const args = process.argv.slice(2);
  if (!args.length) {
    await run();
    await run(true);
  } else if (args.length === 1 && args[0] === '--topology') {
    for (const name of Object.keys(graphs)) {
      const cleanup = { forced: 0 };
      try {
        const result = await run(false, undefined, name, cleanup);
        assert(result && !process.exitCode, 'interrupted');
        console.log(JSON.stringify({ ...result, cleanup }));
      } catch (error) {
        console.error(JSON.stringify({ topology: name, failed: true, cleanup,
          location: error.stack?.split('\n').find(line => line.includes(' at ') && line.includes('/scripts/'))?.trim() }));
        process.exitCode ||= 1;
        break;
      }
    }
  } else {
    assert(args[0] === '--soak' && (args.length === 1 || (args.length === 2 && args[1] === '--short')),
      'usage: browser-chat.mjs [--topology | --soak [--short]]');
    const mode = args.length === 2 ? 'short' : '24h';
    await run(false, mode);
    if (!process.exitCode) console.log('PASS soak ' + mode);
  }
}

export function devtools(chrome, frameLimit = Infinity, timestamp = false) {
  const pending = new Map();
  let failure, monitoring = false;
  const disruptions = new Set(['Network.webSocketClosed', 'Network.webSocketFrameError',
    'Network.webSocketCreated', 'Target.detachedFromTarget', 'Inspector.detached', 'Inspector.targetCrashed']);
  function disconnect(error = Error('Chrome disconnected')) {
    failure ??= error;
    for (const finish of pending.values()) finish({ error: failure });
  }
  chrome.stdio[3].on('error', disconnect);
  chrome.stdio[4].on('error', disconnect);
  chrome.stdio[4].on('close', disconnect);
  const frames = [];
  const received = [];
  let seq = 0, buffer = '';
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    const packets = (buffer + chunk).split('\0');
    buffer = packets.pop();
    try {
      for (const packet of packets) {
        const msg = JSON.parse(packet);
        if (monitoring && disruptions.has(msg.method)) throw Error(`soak connection lost: ${msg.method}`);
        if (msg.method === 'Network.webSocketFrameSent' || msg.method === 'Network.webSocketFrameReceived') {
          const { opcode, payloadData } = msg.params.response;
          if (opcode !== 1) continue;
          const list = msg.method.endsWith('Sent') ? frames : received;
          assert(list.length < frameLimit, 'CDP frame limit exceeded');
          const frame = JSON.parse(payloadData);
          if (timestamp && list === received) frame.at = performance.now();
          if (monitoring && frame.type === 'hello') throw Error('soak unexpected hello');
          list.push({ ...frame, session: msg.sessionId });
        }
        pending.get(msg.id)?.(msg);
      }
    } catch (error) {
      disconnect(error);
    }
  });
  return { frames, received,
    monitor() { monitoring = true; },
    check() { if (failure) throw failure; },
    call(method, params = {}, sessionId) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => reject(Error('CDP timeout: ' + method)), 25000);
      pending.set(id, msg => {
        clearTimeout(timer);
        pending.delete(id);
        if (msg.error) reject(failure ?? Error(msg.error.message));
        else resolve(msg.result);
      });
      chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }};
}

async function until(label, check) {
  const end = performance.now() + 15000;
  do {
    if (await check()) return;
    await delay(100);
  } while (performance.now() < end);
  throw Error('timeout: ' + label);
}

async function openPage({ call, frames, received }, { id, port }, browserContextId) {
  const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const cmd = (method, params) => call(method, params, sessionId);
  await cmd('Network.enable');
  await cmd('Page.navigate', { url: `http://${host}:${port}/` });
  async function evaluate(expression) {
    const { result, exceptionDetails } = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw Error(id + ': ' + exceptionDetails.exception.description);
    return result.value;
  }
  const wait = expr => until(id + ': ' + expr, () => evaluate(expr));
  // The button can have layout before the stylesheet and client script load.
  await wait(`document.querySelector('#modalOverlay:not(.hidden) #modalTitle')?.textContent === '设置昵称' &&
    typeof document.querySelector('#modalOk')?.onclick === 'function' && document.querySelector('#modalOk').getClientRects().length`);
  assert(await evaluate(`document.querySelector('#modalInput').value=${JSON.stringify(id)};
    document.querySelector('#modalOk').click(); document.querySelector('#modalOverlay').classList.contains('hidden')`),
    `${id}: nickname confirmation was not handled`);
  const rows = () => evaluate(`[...document.querySelectorAll('#messages .msg[data-id]')].map(el => ({
    id: el.dataset.id, text: el.querySelector('.content > span:not(.quote)')?.textContent,
    quote: el.querySelector('.quote-body')?.textContent, author: el.querySelector('.quote-head')?.textContent,
    target: el.querySelector('.quote')?.dataset.quoteId, state: el.querySelector('.state')?.textContent,
    recalled: !!el.querySelector('.recalled') }))`);
  return { id, rows, wait, evaluate, cmd, close: () => call('Target.closeTarget', { targetId }), frames: () => frames.filter(f => f.session === sessionId),
    received: () => received.filter(f => f.session === sessionId),
    outbox: () => evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('lan-p2p-chat');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const keys = open.result.transaction('outbox').objectStore('outbox').getAllKeys();
        keys.onsuccess = () => resolve(keys.result);
        keys.onerror = () => reject(keys.error);
        open.result.close();
      };
    })`),
    send: text => evaluate(`document.querySelector('#input').value=${JSON.stringify(text)}; document.querySelector('#send').click()`),
    menu: (text, action) => evaluate(`{
      const el = [...document.querySelectorAll('.content > span')].find(e => e.textContent === '${text}');
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const btn = document.querySelector('#ctx${action}');
      if (!btn.getClientRects().length) throw Error('hidden ${action}');
      btn.click();
    }`) };
}

async function checkLayout({ cmd, evaluate }) {
  await cmd('Page.bringToFront');
  try {
    for (const [width, height] of [[1280, 800], [390, 844], [375, 667], [320, 568]]) {
      const mobile = width < 768;
      await cmd('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 });
      await cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: width === 320 ? 'reduce' : 'no-preference' }] });
      await evaluate(`(async () => {
        const get = id => document.getElementById(id);
        const check = (ok, label) => { if (!ok) throw Error('${width}px: ' + label); };
        const visible = el => {
          const r = el.getBoundingClientRect();
          check(r.width && r.height && r.top >= 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight &&
            el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), el.id || el.textContent);
        };
        const list = get('channelList');
        const bar = get('channelBar').getBoundingClientRect();
        const chat = get('messages').getBoundingClientRect();
        check(innerWidth === ${width} && document.documentElement.scrollWidth <= innerWidth, 'viewport overflow');
        for (const id of ['input', 'send', 'channelNew', 'myNick', 'conn', 'online']) visible(get(id));
        visible(list.querySelector('.pick.active'));
        const toggle = get('toolsToggle');
        const tools = document.querySelector('.toolbar');
        const settle = () => Promise.all(tools.getAnimations().map(a => a.finished));
        const folded = () => check(!tools.offsetHeight && getComputedStyle(tools).visibility === 'hidden', 'tools not folded');
        if (${mobile}) {
          await settle();
          folded();
          visible(toggle);
          toggle.click();
          check((tools.getAnimations().length > 0) === ${width !== 320}, 'motion preference');
          await settle();
          check(toggle.ariaExpanded === 'true' && tools.getBoundingClientRect().top >= get('send').getBoundingClientRect().bottom, 'tools below composer');
          check(get('fileBtn').offsetTop === get('emojiBtn').offsetTop && get('imgBtn').offsetTop > get('fileBtn').offsetTop, 'tool rows');
        } else check(!toggle?.offsetWidth, 'desktop toggle');
        for (const id of ['favToggle', 'emojiBtn', 'fileBtn', 'imgBtn', 'shotBtn', 'colorBtn']) {
          visible(get(id));
          check(get(id).getAttribute('aria-label')?.trim(), id + ' accessible label');
        }
        const sample = document.querySelector('#messages .chat-text').closest('.msg').cloneNode(true);
        sample.removeAttribute('data-id');
        const text = sample.querySelector('.chat-text');
        get('messages').append(sample);
        try {
          text.textContent = 'one';
          const line = text.offsetHeight;
          text.textContent = 'one\\ntwo';
          check(text.offsetHeight > line, 'message line breaks');
          text.textContent = 'x'.repeat(180);
          check(get('messages').scrollWidth <= get('messages').clientWidth, 'long message overflow');
        } finally { sample.remove(); }
        if (${mobile}) {
          check(bar.bottom <= chat.top, 'channel strip');
          const row = list.querySelector('.pick.active').closest('.chanrow').cloneNode(true);
          const pick = row.querySelector('.pick');
          pick.className = 'pick';
          pick.textContent = 'project';
          const del = document.createElement('button');
          del.className = 'delchan';
          del.textContent = '✕';
          del.title = '删除频道 ' + pick.textContent;
          const badge = document.createElement('span');
          badge.className = 'chan-unread';
          badge.textContent = '99+';
          row.replaceChildren(pick, del, badge);
          const rows = [...Array.from({ length: 5 }, () => row.cloneNode(true)), row];
          list.append(...rows);
          try {
            list.scrollLeft = list.scrollWidth;
            check(list.scrollLeft > 0 && rows[0].offsetTop === rows.at(-1).offsetTop, 'horizontal channels');
            visible(pick);
            const range = document.createRange();
            range.selectNodeContents(pick);
            const gap = el => {
              const text = range.getBoundingClientRect();
              const rect = el.getBoundingClientRect();
              check(text.width && rect.width, el.className + ' missing bounds');
              return rect.left - text.right;
            };
            check(getComputedStyle(badge).visibility === 'visible', 'unread badge hidden');
            const unreadGap = gap(badge);
            pick.focus({ preventScroll: true });
            visible(del);
            const deleteGap = gap(del);
            check(unreadGap >= 0 && deleteGap >= 0, 'channel text gap: unread ' + unreadGap + ', delete ' + deleteGap);
          } finally { rows.forEach(row => row.remove()); list.scrollLeft = 0; }
        } else check(bar.right <= chat.left && bar.height >= chat.height, 'channel sidebar');
        for (const [button, panel] of [['emojiBtn', 'emojiPanel'], ['favToggle', 'favPanel'], ['colorBtn', 'colorPanel']]) {
          get(button).click();
          visible(get(panel));
          visible(get('input'));
          visible(get('send'));
          if (panel === 'emojiPanel') {
            visible(get('emojiTabCustom'));
            const emoji = get('emojiGridDef').firstElementChild;
            const input = get('input');
            const draft = input.value;
            input.value = '';
            emoji.click();
            visible(emoji);
            emoji.click();
            check(input.value === emoji.textContent.repeat(2), 'continuous emoji insertion');
            input.value = draft;
          }
          if (panel === 'colorPanel') visible(get('bgClearBtn'));
          check(document.documentElement.scrollWidth <= innerWidth, panel + ' overflow');
          get(button).click();
          check(!get(panel).getClientRects().length, panel + ' did not close');
          visible(get('input'));
          visible(get('send'));
        }
        if (${mobile}) {
          get('emojiBtn').click();
          get('input').focus();
          await settle();
          folded();
          toggle.click();
          await settle();
          check(!get('emojiPanel').getClientRects().length, 'stale popup');
          get('messages').click();
          await settle();
          folded();
        }
        const message = document.querySelector('#messages .chat-text');
        const menu = get('ctxMenu');
        const point = { bubbles: true, cancelable: true, clientX: innerWidth - 2, clientY: innerHeight - 2 };
        if (${mobile}) {
          const touch = (type, clientX = 90) => message.dispatchEvent(new PointerEvent(type, {
            ...point, clientX, pointerType: 'touch', pointerId: 1, isPrimary: true
          }));
          touch('pointerdown');
          touch('pointermove', 130);
          await new Promise(resolve => setTimeout(resolve, 600));
          check(!menu.offsetWidth, 'drag opened menu');
          touch('pointerup');
          toggle.click();
          await settle();
          touch('pointerdown');
          await new Promise(resolve => setTimeout(resolve, 600));
          touch('pointerup');
          message.dispatchEvent(new MouseEvent('click', point));
        } else message.dispatchEvent(new MouseEvent('contextmenu', point));
        visible(menu);
        visible(get('ctxFav'));
        visible(get('ctxCopy'));
        get('ctxSelect').click();
        visible(get('cancelSelect'));
        check(get('selectionCount').textContent.includes('1') && !get('input').offsetWidth, 'initial selection');
        message.click();
        check(get('copySelected').disabled, 'empty selection');
        get('cancelSelect').click();
        visible(get('input'));
        const file = document.createElement('div');
        file.className = 'msg';
        file.dataset.fileKey = 'test-file-key';
        get('messages').append(file);
        jumpToMessage(file.dataset.fileKey);
        const jumped = file.classList.contains('msg-jump');
        file.remove();
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        try { await copyText('one\\ntwo'); } finally { delete navigator.clipboard; }
        const fallback = document.querySelector('dialog[open] textarea');
        check(jumped && fallback?.value === 'one\\ntwo', 'file jump=' + jumped + ', manual copy=' + !!fallback);
        fallback.closest('dialog').querySelector('button').click();
        if (${mobile}) { await settle(); folded(); }
      })()`);
      console.log('PASS layout', width, height);
    }
  } finally {
    await cmd('Emulation.setEmulatedMedia', { features: [] });
    await cmd('Emulation.clearDeviceMetricsOverride');
  }
}

function checkSignature(m, hello) {
  assert.equal(m.pub, hello.pub);
  assert.equal(m.clientId, hello.clientId);
  const fields = {
    hello: m.challenge ? [m.clientId, m.nick, m.pub, m.challenge] : [m.clientId, m.nick, m.pub],
    chat: [m.channel, m.clientId, m.nick, m.text, m.ts, m.id],
    recall: [m.channel, m.clientId, m.msgId, m.ts],
  };
  const key = { format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(m.pub, 'base64').toString('base64url') } };
  assert(verify(null, Buffer.from([m.type, ...fields[m.type]].join('|')), key, Buffer.from(m.sig, 'base64')), m.type);
}

async function checkFiles(pages) {
  const [sender] = pages;
  const names = [];
  for (let i = 1; i <= 100; i++) {
    const name = `sample-${i}.bin`;
    names.push(name);
    const bytes = randomBytes(256 + i);
    await sender.evaluate(`{
      const input = document.querySelector('#fileInput');
      const transfer = new DataTransfer();
      const data = Uint8Array.from(atob('${bytes.toString('base64')}'), c => c.charCodeAt(0));
      transfer.items.add(new File([data], '${name}', { type: 'application/octet-stream' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }`);
    await Promise.all(pages.map(async page => {
      const link = `document.querySelector('#messages a.file[download="${name}"]')`;
      await page.wait(`!!${link}`);
      const actual = await page.evaluate(`(async () => {
        const url = new URL(${link}.href);
        if (url.origin !== location.origin || !url.pathname.startsWith('/file/')) throw Error(url.href);
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw Error('${name}: ' + res.status);
        return [...new Uint8Array(await res.arrayBuffer())];
      })()`);
      assert(Buffer.from(actual).equals(bytes), `${page.id}: ${name} content mismatch`);
    }));
  }
  for (const page of pages) {
    const files = await page.evaluate(`[...document.querySelectorAll('#messages a.file')].map(a => a.download)`);
    assert.deepEqual(files.sort(), [...names].sort(), page.id);
  }
  console.log('PASS 100 sequential files, 300 byte comparisons');
}

// CDP offline mode may leave an established WebSocket connected.
function browserLink(port) {
  const sockets = new Set();
  let blocked = false, rejected = 0;
  const server = net.createServer(client => {
    if (blocked) {
      rejected++;
      client.destroy();
      return;
    }
    const upstream = net.connect(port, host);
    const close = () => {
      sockets.delete(client);
      client.destroy();
      upstream.destroy();
    };
    sockets.add(client);
    client.on('error', close).on('close', close);
    upstream.on('error', close).on('close', close);
    client.pipe(upstream).pipe(client);
  });
  function disconnect() {
    blocked = true;
    for (const socket of sockets) socket.destroy();
  }
  return { server, disconnect, rejected: () => rejected, restore() { blocked = false; },
    close() { disconnect(); server.close(); } };
}

async function soak(mode, pages, nodes, chrome, cdp) {
  cdp.monitor();
  const rounds = mode === 'short' ? 6 : 1440;
  const interval = mode === 'short' ? 5000 : 60000;
  const processes = [...nodes, chrome];
  const pids = processes.map(p => p.pid);
  const start = performance.now(), wall = Date.now();
  let last = 0;
  function elapsed() {
    cdp.check();
    const ms = performance.now() - start;
    assert(Math.abs(Date.now() - wall - ms) < 2000, 'wall clock jump or suspend');
    assert(ms - last < 5000, `heartbeat gap: ${ms - last} ms`);
    for (const child of processes) assert(child.exitCode === null && child.signalCode === null && !child.killed, `lost pid ${child.pid}`);
    last = ms;
    return ms;
  }
  console.log(JSON.stringify({ time: new Date().toISOString(), mode, rounds, intervalMs: interval, pids }));
  for (let i = 0; i < rounds; i++) {
    const sender = pages[i % pages.length];
    const text = `soak-${i + 1}`;
    const sentAt = elapsed();
    await sender.send(text);
    const sent = () => sender.frames().find(m => m.type === 'chat' && m.text === text);
    await until(text + ' send', sent);
    const { id, clientId } = sent();
    assert(id);
    await until(text + ' persisted ACK', async () => sender.received().some(m =>
      m.type === 'chat-ack' && m.id === id && m.clientId === clientId && m.storage === 'persisted') && !(await sender.outbox()).length);
    await Promise.all(pages.map(p => until(`${p.id}: ${text}`, async () => {
      elapsed();
      return (await p.rows()).some(r => r.id === id && r.text === text);
    })));
    const deliveryMs = Math.round(elapsed() - sentAt);
    // Keep checking both clocks through the final idle interval; never catch up missed rounds.
    const deadline = (i + 1) * interval;
    assert(elapsed() < deadline, `${text} missed deadline`);
    while (elapsed() < deadline) await delay(Math.min(1000, deadline - last));
    await Promise.all(pages.map(async p => {
      const rows = await p.rows();
      assert.equal(rows.length, i + 1, p.id);
      assert.equal(new Set(rows.map(r => r.id)).size, rows.length, p.id);
      assert.equal(new Set(rows.map(r => r.text)).size, rows.length, p.id);
      assert(rows.some(r => r.id === id && r.text === text), p.id);
      assert(await p.evaluate(`!!document.querySelector('#conn.ok') && document.querySelector('#online').textContent === '在线 3 人'`), p.id);
    }));
    // Drain only after all asynchronous sampling, without yielding between checks and reset.
    cdp.check();
    for (const p of pages) {
      const chats = p.received().filter(m => m.type === 'chat');
      assert.equal(chats.length, 1, `${p.id}: ${text} inbound`);
      assert.equal(chats[0].id, id, p.id);
      assert.equal(chats[0].text, text, p.id);
    }
    assert.equal(cdp.frames.filter(m => m.type === 'chat').length, 1, text);
    cdp.frames.length = cdp.received.length = 0;
    const stats = execFileSync('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 3000 });
    const rss = new Map(stats.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number)));
    for (const pid of pids) assert(rss.get(pid) > 0, `missing RSS: ${pid}`);
    console.log(JSON.stringify({ time: new Date().toISOString(), round: i + 1, rounds, sender: sender.id,
      elapsedMs: Math.floor(elapsed()), deliveryMs, nodeRssKiB: nodes.map(n => rss.get(n.pid)),
      chromeMainRssKiB: rss.get(chrome.pid), runnerRssKiB: Math.round(process.memoryUsage.rss() / 1024) }));
  }
}

async function run(files = false, mode, topology, cleanup) {
  const root = await mkdtemp(join(tmpdir(), 'lan-ui-'));
  const children = new Set();
  const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin' };
  const nodeEnv = { ...env, WIRE_SECRET: randomBytes(32).toString('hex'), STORAGE_PASSPHRASE: randomBytes(32).toString('hex') };
  const peers = [];
  const graph = graphs[topology];
  const tracked = [];
  function track(child) {
    if (graph) tracked.push(child);
    children.add(child);
    child.once('close', () => children.delete(child));
    return child;
  }
  async function start(self, neighbors = peers.filter(p => p !== self)) {
    if (interrupted) throw Error(interrupted);
    const child = track(fork(import.meta.filename, [], { cwd: root, env: nodeEnv, execArgv: [],
      stdio: graph ? ['ignore', 'ignore', 'ignore', 'ipc'] : undefined }));
    if (graph) {
      const ports = new Set();
      let changed = false;
      child.on('message', msg => {
        if (msg === 'ready') return child.emit('nodeReady', msg);
        if (!msg.up || ports.has(msg.port)) changed = true;
        ports.add(msg.port);
      });
      child.neighborsReady = () => !changed && ports.size === graph[self.id].length &&
        graph[self.id].every(id => ports.has(peers.find(p => p.id === id).port));
    }
    child.send({ self, peers: neighbors, topology });
    const [ready] = await Promise.race([graph ? 'nodeReady' : 'message', 'exit'].map(e => once(child, e, { signal: AbortSignal.timeout(10000) })));
    assert.equal(ready, 'ready', self.id);
    return child;
  }
  let chrome, interrupted, link;
  const running = child => child.pid && child.exitCode === null && child.signalCode === null;
  function shutdown(signal = 'SIGTERM') {
    for (const child of children) {
      if (!running(child) || (signal === 'SIGTERM' && child.killed)) continue;
      if (signal === 'SIGKILL') {
        if (graph) cleanup.forced++;
        else console.error('cleanup SIGKILL', child.pid);
      }
      child.kill(signal);
    }
  }
  function interrupt(signal) {
    interrupted = signal;
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    shutdown();
  }
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
  try {
    const nodeIds = graph ? Object.keys(graph) : ['alice', 'bob', 'cara'];
    for (const id of nodeIds) {
      const socket = net.createServer().listen(0, host);
      await once(socket, 'listening');
      const port = socket.address().port;
      await new Promise(resolve => socket.close(resolve));
      if (!peers.some(p => p.port === port)) peers.push({ id, host, port });
    }
    assert.equal(peers.length, nodeIds.length);
    const nodes = [];
    for (const peer of peers) nodes.push(await start(peer, graph && peers.filter(p => graph[peer.id].includes(p.id))));
    if (graph) await until('neighbor sets', () => nodes.every(n => n.neighborsReady()));
    if (interrupted) throw Error(interrupted);
    chrome = track(spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
      '--headless', '--remote-debugging-pipe', `--user-data-dir=${root}/chrome`, '--no-first-run',
      '--use-mock-keychain', '--password-store=basic', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank',
    ], { cwd: root, env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }));
    await once(chrome, 'spawn');
    const cdp = devtools(chrome, mode || graph ? 4096 : Infinity, !!graph);
    const pages = [];
    const targets = [...peers];
    if (files) {
      link = browserLink(peers[0].port);
      link.server.listen(0, host);
      await once(link.server, 'listening');
      targets[0] = { ...peers[0], port: link.server.address().port };
    }
    for (const peer of targets) pages.push(await openPage(cdp, peer));
    if (graph) return await benchmark(topology, pages, nodes, chrome, cdp);
    const [a, b, c] = pages;
    const everyone = fn => Promise.all(pages.map(fn));
    const delivered = text => everyone(p => until(`${p.id}: ${text}`, async () => (await p.rows()).some(r => r.text === text)));
    await everyone(p => p.wait(`document.querySelector('#online').textContent === '在线 3 人'`));
    if (mode) {
      await soak(mode, pages, nodes, chrome, cdp);
      return;
    }
    await a.send('first');
    await delivered('first');
    await until('first ACK', async () => !(await a.outbox()).length);
    console.log('PASS online');
    if (!files) await checkLayout(a);
    if (files) {
      const hellos = () => a.frames().filter(m => m.type === 'hello').length;
      const before = hellos();
      let queuedId;
      link.disconnect();
      try {
        await a.wait(`!document.querySelector('#conn.ok')`);
        await a.send('offline');
        await until('offline outbox', async () => (await a.outbox()).length === 1);
        [queuedId] = await a.outbox();
        await b.send('missed');
        await until('other nodes online', async () => (await c.rows()).some(r => r.text === 'missed'));
        await until('blocked reconnect', link.rejected);
        assert(!(await a.rows()).some(r => r.text === 'missed'));
        assert(!a.frames().some(m => m.text === 'offline'));
      } finally {
        link.restore();
      }
      await delivered('offline');
      await delivered('missed');
      assert(hellos() > before);
      await until('offline ACK', async () => a.received().some(m => m.type === 'chat-ack' && m.id === queuedId && m.storage === 'persisted') && !(await a.outbox()).length);
      await a.send('resumed');
      await delivered('resumed');
      const expected = ['first', 'offline', 'missed', 'resumed'].map(text => {
        const sent = cdp.frames.filter(m => m.type === 'chat' && m.text === text);
        assert.equal(sent.length, 1, text);
        if (text === 'offline') assert.equal(sent[0].id, queuedId);
        return [sent[0].id, text];
      }).sort();
      assert.equal(new Set(expected.map(([id]) => id)).size, 4);
      const checkRows = () => everyone(async p => assert.deepEqual((await p.rows()).map(r => [r.id, r.text]).sort(), expected, p.id));
      await checkRows();
      console.log('PASS network recovery + bidirectional dedup');
      await checkFiles(pages);
      await checkRows();
      return;
    }
    nodes[0].kill('SIGKILL');
    await once(nodes[0], 'close');
    await a.wait(`!document.querySelector('#conn.ok')`);
    await a.send('queued');
    await until('persistent queue', async () => (await a.rows()).some(r => r.text === 'queued' && r.state?.includes('暂存')));
    assert(!a.frames().some(m => m.text === 'queued'));
    const queued = (await a.rows()).find(r => r.text === 'queued').id;
    assert.deepEqual(await a.outbox(), [queued]);
    nodes[0] = await start(peers[0]);
    await delivered('queued');
    assert(a.frames().some(m => m.type === 'chat' && m.id === queued));
    await until('queued ACK', async () => a.received().some(m => m.type === 'chat-ack' && m.id === queued && m.storage === 'persisted') && !(await a.outbox()).length);
    console.log('PASS restart + outbox');
    await b.menu('first', 'Quote');
    await b.send('reply');
    await delivered('reply');
    const quote = b.frames().find(m => m.text === 'reply').quote;
    assert.equal(quote.text, 'first', JSON.stringify(quote));
    assert.equal(quote.nick, 'alice');
    for (const page of pages) {
      const rows = await page.rows();
      const reply = rows.find(r => r.text === 'reply');
      assert.equal(reply.quote, 'first', JSON.stringify(reply));
      assert.equal(reply.target, rows.find(r => r.text === 'first').id);
      assert.match(reply.author, /alice:/);
    }
    console.log('PASS quote');
    await c.menu('queued', 'Quote');
    await c.send('remove');
    await delivered('remove');
    for (const page of pages) assert.equal((await page.rows()).find(r => r.text === 'remove').target, queued);
    const removed = (await c.rows()).find(r => r.text === 'remove').id;
    await a.menu('remove', 'Select');
    await a.evaluate(`document.querySelector('#messages .chat-text').click()`);
    await a.wait(`document.querySelector('#selectionCount').textContent.includes('2')`);
    await c.menu('remove', 'Recall');
    await everyone(p => until(p.id + ' recall', async () => (await p.rows()).some(r => r.id === removed && r.recalled)));
    await a.wait(`document.querySelector('#selectionCount').textContent.includes('1')`);
    await a.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))`);
    await a.wait(`document.querySelector('#input').offsetWidth > 0`);
    console.log('PASS recall');
    const ids = (await a.rows()).map(r => r.id).sort();
    assert.equal(ids.length, 4);
    assert.equal(new Set(ids).size, 4);
    const keys = new Set();
    for (const page of pages) {
      const signed = page.frames().filter(m => ['hello', 'chat', 'recall'].includes(m.type));
      assert.equal(signed[0].type, 'hello');
      keys.add(signed[0].pub);
      for (const m of signed) checkSignature(m, signed[0]);
      assert(signed.some(m => m.type === 'chat'));
      assert.deepEqual((await page.rows()).map(r => r.id).sort(), ids);
    }
    assert.equal(keys.size, 3);
    assert(c.frames().some(m => m.type === 'recall' && m.msgId === removed));
    console.log('PASS signatures + dedup');
    await everyone(p => p.close());
    await Promise.all(nodes.map(async node => {
      node.kill('SIGKILL');
      await once(node, 'close');
    }));
    await start(peers[0], []);
    const { browserContextId } = await cdp.call('Target.createBrowserContext');
    const fresh = await openPage(cdp, peers[0], browserContextId);
    const replay = () => fresh.received().find(m => m.type === 'history');
    await until('isolated history', replay);
    const history = replay().messages;
    assert.deepEqual(history.map(r => r.id).sort(), ids);
    assert(history.find(r => r.id === removed).recalled);
    assert.deepEqual(history.find(r => r.text === 'reply').quote, quote);
    await until('fresh DOM', async () => (await fresh.rows()).length >= ids.length);
    const restored = await fresh.rows();
    assert.deepEqual(restored.map(r => r.id).sort(), ids);
    const reply = restored.find(r => r.text === 'reply');
    assert.equal(reply.quote, 'first');
    assert.equal(reply.target, quote.id);
    assert.match(reply.author, /alice:/);
    const recalled = restored.find(r => r.id === removed);
    assert(recalled.recalled);
    assert.equal(recalled.quote, undefined);
    assert.equal(recalled.text, '此消息已撤回');
    console.log('PASS isolated history + fresh DOM after second restart');
    const seeds = [];
    const sender = fresh.frames().find(m => m.type === 'hello').clientId;
    const seedIds = () => new Map(fresh.frames().filter(m => m.type === 'chat' && m.channel === 'general' && m.clientId === sender)
      .map(m => [m.text, m.id]));
    const persisted = () => fresh.received().filter(m => m.type === 'chat-ack' && m.channel === 'general' &&
      m.clientId === sender && m.storage === 'persisted').map(m => m.id);
    for (let i = 0; i < 51; i++) {
      if (i === 50) {
        // A retry earns another ACK, but cannot stand in for the final seed.
        const { session, ...retry } = fresh.frames().find(m => m.type === 'chat' && m.text === 'page-49');
        const count = persisted().filter(id => id === retry.id).length;
        await fresh.evaluate(`ws.send(JSON.stringify(${JSON.stringify(retry)}))`);
        await until('duplicate seed ACK', () => persisted().filter(id => id === retry.id).length > count);
      }
      seeds.push(`page-${i}`);
      await fresh.send(seeds[i]);
      if (i % 10 === 9 || i === 50) await until(`persisted seeds through page-${i}`, async () => {
        const sent = seedIds(), acked = new Set(persisted());
        return seeds.every(text => sent.has(text) && acked.has(sent.get(text))) && !(await fresh.outbox()).length;
      });
    }
    assert.equal(new Set(persisted()).size, 51, 'distinct persisted seeds before reader joins');
    const reader = await openPage(cdp, { ...peers[0], id: 'reader' },
      (await cdp.call('Target.createBrowserContext')).browserContextId);
    await until('reader login', () => reader.frames().some(m => m.type === 'hello' && m.nick === 'reader'));
    await until('reader history', () => reader.received().some(m => m.type === 'history'));
    const expected = [...seedIds().values()].slice(-50);
    assert.deepEqual(reader.received().find(m => m.type === 'history').messages.map(m => m.id), expected);
    await reader.wait(`document.querySelectorAll('#messages .msg').length === 50`);
    assert(!reader.received().some(m => m.type === 'chat'), 'no seed should arrive live');
    const firstPage = await reader.rows();
    assert.deepEqual(firstPage.map(m => m.id), expected);
    assert.equal(firstPage[0].text, 'page-1');
    console.log('PASS duplicate ACK + 51 persisted seeds + exact first page');
    assert(await reader.evaluate(`!!document.querySelector('#loadEarlier')`), 'earlier page button');
    const top = await reader.evaluate(`{
      const box = document.querySelector('#messages');
      box.scrollTop = 0;
      window.anchor = box.querySelector('.msg');
      const y = anchor.getBoundingClientRect().top;
      document.querySelector('#loadEarlier').click();
      y;
    }`);
    await reader.wait(`document.querySelectorAll('#messages .msg').length === 55`);
    assert(Math.abs(await reader.evaluate('anchor.getBoundingClientRect().top') - top) <= 1);
    assert.equal(await reader.evaluate(`!!document.querySelector('#loadEarlier')`), false);
    await fresh.send('live-after-page');
    await reader.wait(`document.querySelectorAll('#messages .msg').length === 56`);
    const merged = await reader.rows();
    assert.equal(new Set(merged.map(m => m.id)).size, 56);
    assert(merged.find(m => m.id === removed).recalled);
    assert.equal(merged.at(-1).text, 'live-after-page');
    console.log('PASS earlier page + stable scroll + live merge');
    await reader.evaluate('ws.close()');
    await until('history reconnect', () => reader.received().filter(m => m.type === 'history').length >= 4);
    await reader.wait(`document.querySelector('#loadEarlier') === null && document.querySelector('#conn.ok') !== null`);
    assert.deepEqual((await reader.rows()).map(m => m.id), merged.map(m => m.id));
    await reader.evaluate(`document.querySelector('#channelList .pick.active').click()`);
    await reader.wait(`document.querySelector('#loadEarlier') && document.querySelectorAll('#messages .msg').length === 50`);
    assert.equal((await reader.rows())[0].text, 'page-2');
    console.log('PASS reconnect keeps pages + cached channel opens bounded');
    // Same signed claimant, two future messages: only one will belong to it.
    for (const id of ['wrong-author','matching-author']) {
      assert(await reader.evaluate(`sendSigned({type:'recall',msgId:'${id}',channel:'general',clientId:myClientId,ts:Date.now()})`));
    }
    await reader.evaluate(`document.querySelector('#channelList .pick.active').click()`);
    await reader.wait(`document.querySelector('#loadEarlier') && document.querySelectorAll('#messages .msg').length === 50`);
    assert(!reader.received().some(m => m.type === 'recall' && m.msgId.endsWith('-author')));
    for (const [page,id] of [[fresh,'wrong-author'],[reader,'matching-author']]) {
      assert(await page.evaluate(`sendSigned({type:'chat',id:'${id}',text:'${id}',nick,channel:'general',clientId:myClientId,ts:Date.now()})`));
    }
    await reader.wait(`store.getMessage('general','wrong-author').then(m => m?.text === 'wrong-author' && !m.recalled)`);
    await reader.wait(`store.getMessage('general','matching-author').then(m => m?.recalled === true)`);
    await reader.wait(`findMsgEl('wrong-author')?.querySelector('.chat-text')?.textContent === 'wrong-author'`);
    assert(!reader.received().some(m => m.type === 'chat' && m.id === 'matching-author'));
    console.log('PASS orphan handoff + confirmed recall in IndexedDB');
    assert.equal(await reader.evaluate('chanKey()'), 'general');
    const switches = () => reader.frames().filter(m => m.type === 'switch_channel');
    const before = switches().length;
    await reader.evaluate(`switchChannel('123', 'private')`);
    assert(await reader.evaluate(`chanKey() === 'priv:123' && !switching`));
    const privateView = await reader.evaluate('view');
    await reader.evaluate(`switchChannel(123, 'public')`);
    assert.equal(await reader.evaluate('chanKey()'), 'priv:123', 'numeric 123 must not change channel');
    assert.equal(await reader.evaluate('view'), privateView);
    assert.equal(switches().length, before);
    assert(await reader.evaluate(`Object.isFrozen(LanChatProtocol) && LanChatProtocol.DEFAULT_CHANNEL === 'general' &&
      LanChatProtocol.CHANNEL_RE instanceof RegExp && LanChatProtocol.isValidChannel === isValidChannel`));
    async function checkSwitch(count) {
      await until('public switch', () => switches().length >= count);
      const { channel, requestId } = switches()[count - 1];
      assert.equal(channel, '123');
      assert(Number.isSafeInteger(requestId));
      await until('public history', () => reader.received().some(m =>
        m.type === 'history' && m.channel === channel && m.requestId === requestId));
      assert.equal(switches().length, count);
      assert(await reader.evaluate(`chanKey() === '123' && publicReady()`));
    }
    await reader.evaluate(`switchChannel('123', 'public')`);
    await checkSwitch(before + 1);
    const reconnectStart = reader.frames().length;
    await reader.evaluate('ws.close()');
    await checkSwitch(before + 2);
    assert.deepEqual(reader.frames().slice(reconnectStart).filter(m => ['hello', 'switch_channel'].includes(m.type))
      .map(m => m.type), ['hello', 'switch_channel']);
    console.log('PASS shared channel validation + private isolation + public reconnect');
    assert(await reader.evaluate(`(async () => {
      const row = document.createElement('div');
      row.className = 'msg';
      row.dataset.id = 'backfill-stale';
      document.querySelector('#messages').append(row);
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      document.querySelector('#ctxSelect').click();
      initialBackfill = new Set([row.dataset.id]);
      pendingPage = { requestId: 100001 };
      await receivePage({ requestId: 100001, messages: [{ id: 'replacement', text: 'new', ts: Date.now() }] }, '123');
      return !row.isConnected && document.querySelector('#copySelected').disabled;
    })()`), 'removed backfill remains selected');
  } catch (error) {
    if (!interrupted) throw error;
    console.error('Interrupted:', interrupted);
  } finally {
    link?.close();
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      shutdown(signal);
      // Chrome can still be flushing its temporary profile after the nodes exit.
      const deadline = performance.now() + (signal === 'SIGTERM' ? 10000 : 3000);
      while (children.size && performance.now() < deadline) await delay(50);
      if (!children.size) break;
    }
    const timedOut = [...children];
    for (const child of timedOut) {
      child.unref();
      child.channel?.unref();
      for (const stream of child.stdio) stream?.destroy();
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    process.off('SIGTERM', interrupt);
    process.off('SIGINT', interrupt);
    assert.equal(timedOut.length, 0, 'cleanup timeout awaiting child close');
    if (graph) {
      await assert.rejects(stat(root), { code: 'ENOENT' });
      cleanup.normal = tracked.filter(p => p.killed && p.exitCode === 0 && !p.signalCode).length;
      cleanup.remaining = children.size;
      cleanup.directoryRemoved = true;
      assert.equal(cleanup.forced, 0);
      assert.equal(cleanup.normal, tracked.length);
    } else console.log('PASS cleanup');
  }
}
