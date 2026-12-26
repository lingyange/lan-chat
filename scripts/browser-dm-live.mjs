import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startNode } from '../src/node.js';
import { devtools } from './browser-chat.mjs';

const root = await mkdtemp(join(tmpdir(), 'lan-dm-live-'));
const host = '127.0.0.1';
const pages = [];
const quote = JSON.stringify;
const fault = process.argv[2];
const faultModes = ['--drop-authorization', '--drop-removal', '--offline-reopen', '--offline-authorization',
  '--bad-signature', '--conflict', '--reject', '--restore-removal', '--restore-authorization', '--restore-reject'];
const restoreMode = fault?.startsWith('--restore-');
let node, chrome, call, step = 'HTTPS startup';

async function open(name, url) {
  step = `${name}: open device panel`;
  const { browserContextId } = await call('Target.createBrowserContext');
  const { targetId } = await call('Target.createTarget', { browserContextId, url: 'about:blank' });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const cmd = (method, params) => call(method, params, sessionId);
  async function run(expression) {
    const { result, exceptionDetails } = await cmd('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, timeout: 10000,
    });
    if (exceptionDetails) throw Error('page evaluation failed');
    return result.value;
  }
  async function wait(expression) {
    const end = Date.now() + 45000;
    while (!await run(expression)) {
      if (Date.now() >= end) throw Error('timeout');
      await delay(100);
    }
  }
  async function click(id) {
    step = `${name}: ${id}`;
    await wait(`document.getElementById('${id}')?.disabled === false`);
    await run(`document.getElementById('${id}').click()`);
  }
  const page = { name, run, wait, click, pass: randomUUID(), foreground: () => cmd('Page.bringToFront'),
    reload: () => cmd('Page.reload') };
  pages.push(page);
  await cmd('Page.navigate', { url });
  await wait(`location.href === ${quote(url)} && document.readyState === 'complete' && isSecureContext`);
  await run(`if (!modalOverlay.classList.contains('hidden')) { modalInput.value='test-${name}'; modalOk.click() }
    dmDevice.click()`);
  await wait(`dmPanel.open && !dmAction.disabled && dmAction.textContent === '创建设备' && !localStorage.getItem('lan-dm-device-v1')`);
  return page;
}

async function create(page) {
  const { name, run, wait, pass } = page;
  step = `${name}: create`;
  await run(`dmPassword.value = dmRepeat.value = ${quote(pass)}; dmAction.click()`);
  await wait(`!dmAction.disabled && dmMaster.textContent.length === 43 && dmKey.textContent.length === 43`);
  page.master = await run('dmMaster.textContent');
  await page.click('dmSync');
  await wait(`dmSync.checked && dmSyncStatus.textContent.includes('已同步')`);
  await page.click('dmExport');
  await wait(`!dmExport.disabled && !!dmOutgoing.value`);
  page.directory = await run('dmOutgoing.value');
}

async function verify(page, peer) {
  step = `${page.name}: verify ${peer.name}`;
  await page.run(`dmIncoming.value = ${quote(peer.directory)}; dmPin.value = ${quote(peer.master)}; dmVerify.click()`);
  await page.wait(`!dmVerify.disabled && dmStatus.textContent.includes('已核验')`);
  await page.wait(`window.dmRecipient?.value === ${quote(peer.master)} && !dmSend.disabled`);
  await page.run(`dmRecipient.value = ${quote(peer.master)}; dmRecipient.dispatchEvent(new Event('change'))`);
}

async function send(from, to, extra) {
  const body = `live-${randomUUID()}`;
  step = `${from.name} -> ${to.name}: send`;
  // Observe the actual HTTP envelope without retaining packets or changing the response.
  await from.run(`(() => {
    const original = window.originalFetch ??= window.fetch;
    window.encryptedSend = false;
    window.fetch = function(url, options) {
      if (url === '/dm/v1/mail') {
        const data = JSON.parse(JSON.parse(options.body).payload);
        if (data.op === 'send') {
          const packets = Object.values(data.packets);
          window.packetCount = packets.length;
          window.encryptedSend = data.target === ${quote(to.master)} && !options.body.includes(${quote(body)}) &&
            packets.length === ${extra ? 2 : 1} && packets.every(p => p.algorithm === 'm.olm.v1.curve25519-aes-sha2' &&
              Object.values(p.ciphertext).some(c => typeof c.body === 'string' && c.body.length > 0));
        }
      }
      return original.apply(this, arguments);
    };
  })()`);
  await from.wait(`dmRecipient.value === ${quote(to.master)} && !dmSend.disabled`);
  await from.run(`dmText.value = ${quote(body)}; dmSend.click()`);
  await from.wait('window.encryptedSend === true');
  step = `${to.name}: receive`;
  await to.wait(`[...dmMessages.children].some(p => p.textContent === ${quote('对方：' + body)})`);
  if (extra) {
    step = `${extra.name}: receive copy`;
    await extra.wait(`[...dmMessages.children].some(p => p.textContent === ${quote('对方：' + body)})`);
  }
  step = `${from.name}: receipt`;
  await from.wait(`[...dmMessages.children].some(p => p.textContent === ${quote('我 · 已送达：' + body)})`);
}

async function observeDirectory(page, deviceCount = null) {
  await page.run(`(() => {
    const original = window.fetch.bind(window);
    const endpoint = '/dm/v1/directory';
    const pin = ${quote(page.master)};
    const mode = ${quote(fault ?? '')};
    const local = () => JSON.parse(localStorage.getItem('lan-dm-device-v1'));
    const fault = window.directoryFault = {
      own: [], cancel: false, blockReadback: mode.startsWith('--restore-') || ['--offline-reopen', '--offline-authorization'].includes(mode),
      before: local()?.directory?.payload,
      async inspect() {
        const stored = await original(endpoint, { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) });
        return {
          putStatus: fault.putStatus,
          nodeCommitted: stored.ok && (await stored.json()).payload === fault.payload,
          readback: fault.readback === true,
          localCommitted: local()?.directory?.payload === fault.payload,
        };
      },
    };
    window.fetch = async (url, options) => {
      if (url === '/dm/v1/pair' && JSON.parse(options.body).op === 'cancel') fault.cancel = true;
      if (url !== endpoint) return original(url, options);
      if (options.method === 'PUT') {
        const envelope = JSON.parse(options.body);
        const { payload } = envelope;
        const { id, snapshot } = JSON.parse(payload);
        fault.own.push('PUT');
        if (!fault.putStatus && Object.keys(snapshot.device_keys[id]).length === ${deviceCount}) {
          fault.journaled = JSON.stringify(local()?.pendingDirectory) === JSON.stringify(envelope);
          fault.payload = payload;
          if (mode === '--reject' || mode === '--conflict') {
            fault.putStatus = mode === '--reject' ? 400 : 409;
            return new Response(null, { status: fault.putStatus });
          }
          const response = await original(url, options);
          fault.putStatus = response.status;
          // Only lose the response after the real HTTPS node committed the update.
          if (response.status === 204) throw new TypeError('Injected lost directory PUT response');
          return response;
        }
      } else if (options.method === 'POST' && JSON.parse(options.body).pin === pin) {
        fault.own.push('POST');
        if (fault.putStatus && fault.blockReadback) throw new TypeError('Injected directory readback offline');
        const response = await original(url, options);
        if (response.ok && fault.putStatus) {
          const envelope = await response.clone().json();
          if (mode === '--bad-signature') return Response.json({ ...envelope, signature: '' });
          if (envelope.payload === fault.payload) fault.readback = true;
        }
        return response;
      }
      return original(url, options);
    };
  })()`);
}

async function assertDirectoryRecovery(page, label, success) {
  const observation = await page.run(`(async () => ({ ...await window.directoryFault.inspect(),
    primaryUpdated: ${success}, cancel: directoryFault.cancel,
    pending: !!JSON.parse(localStorage.getItem('lan-dm-device-v1')).pendingDirectory }))()`);
  assert.equal(observation.putStatus, 204, `${label}: node must accept the PUT before injecting response loss`);
  assert.equal(observation.nodeCommitted, true, `${label}: independent read must find the PUT on the node`);
  assert.deepEqual(observation, {
    putStatus: 204, nodeCommitted: true, readback: true, localCommitted: true, primaryUpdated: true,
    cancel: false, pending: false,
  }, `${label}: primary must read back and adopt the committed directory`);
}

async function assertBlockedExport(page) {
  assert.equal(await page.run(`(() => {
    dmExport.click();
    return dmExport.disabled && !dmOutgoing.value;
  })()`), true, 'unconfirmed directory must disable export');
  assert.equal(await page.run('!window.dmInvite && !window.dmRemove'), true, 'unconfirmed directory must block further mutations');
}

async function checkUncertainPublication(page) {
  const { run, wait, pass } = page;
  const blocked = fault === '--conflict' || fault === '--bad-signature';
  const authorization = fault === '--offline-authorization';
  const first = await run(`(async () => ({ ...await directoryFault.inspect(), payload: directoryFault.payload,
    cancel: directoryFault.cancel, journaled: directoryFault.journaled,
    afterPut: directoryFault.own.slice(directoryFault.own.indexOf('PUT') + 1) }))()`);
  assert.equal(first.putStatus, fault === '--conflict' ? 409 : 204);
  assert.equal(first.nodeCommitted, fault !== '--conflict');
  assert.equal(first.localCommitted, false);
  assert.deepEqual(first.afterPut, ['POST'], 'unconfirmed PUT must trigger readback without republishing');
  assert.equal(first.journaled, true, 'exact signed envelope must be stored before sending PUT');
  assert.equal(first.cancel, false, 'an uncertain write must not cancel the mailbox');
  await assertBlockedExport(page);
  // A new document loses all in-memory state, but retains this isolated context's device record.
  await page.reload();
  await wait(`!window.directoryFault && document.readyState === 'complete' && !!window.dmDevice?.onclick`);
  await run('dmDevice.click()');
  await wait(`dmAction.textContent === '解锁设备' && !dmAction.disabled`);
  await observeDirectory(page);
  if (fault === '--bad-signature') await run('directoryFault.putStatus = 204');
  await run(`dmPassword.value = ${quote(pass)}; dmAction.click()`);
  await wait(`!dmAction.disabled && !dmSyncStatus.textContent.includes('正在同步') &&
    (dmSyncStatus.textContent.length > 0 || dmAction.textContent === '解锁设备')`);
  assert.deepEqual(await run('directoryFault.own'), ['POST'], 'reopen must only read back in the first sync');
  if (blocked) {
    assert.equal(await run(`JSON.parse(localStorage.getItem('lan-dm-device-v1')).directory.payload === directoryFault.before`), true);
    await assertBlockedExport(page);
  } else {
    assert.equal(await run(`(() => {
      const local = JSON.parse(localStorage.getItem('lan-dm-device-v1'));
      return local.directory.payload === ${quote(first.payload)} && !local.pendingDirectory && !!window.dmInvite &&
        !!window.dmRemove === ${authorization};
    })()`), true, 'reopen must install the committed change in storage and the pairing UI');
  }
}

async function expiredRecovery(a, c) {
  step = 'R1: expire signed directories on isolated primary and HTTPS node';
  await a.wait(`!window.dmPairCancel && !!window.dmPairStatus`);
  await assertBlockedExport(a);
  const read = `JSON.parse(localStorage.getItem('lan-dm-device-v1'))`;
  const before = await a.run(read);
  const victim = await c.run(`${read}.device`);
  const history = await a.run('dmMessages.textContent');
  assert(history.length > 0);
  const clock = Date.now;
  step = 'H-01: node clock rollback must not offer recovery or replace the pending directory';
  const issued = JSON.parse(before.pendingDirectory.payload).expiresAt - 86400000;
  Date.now = () => issued - 1000;
  await a.run(`const clock = Date.now; Date.now = () => clock() + 86401000;
    window.rollbackRequests = [];
    window.fetch = async (url, options) => {
      const response = await window.originalFetch(url, options);
      if (url === '/dm/v1/directory') rollbackRequests.push([options.method, response.status, response.headers.get('DM-Directory-Create')]);
      return response;
    }`);
  await a.click('dmSync');
  await a.click('dmSync');
  await a.wait(`dmSyncStatus.textContent.includes('尚未确认')`);
  assert.deepEqual(await a.run('rollbackRequests'), [['POST', 503, null]]);
  assert(await a.run('dmRestore.hidden && !dmRestoreConfirm.onclick && dmExport.disabled'));
  assert.deepEqual(await a.run(read), before);
  Date.now = () => clock() + 86401000;
  await a.run('window.fetch = window.originalFetch');
  await a.click('dmSync');
  await a.click('dmSync');
  step = 'R2: confirm revocation list and cancellation';
  await a.wait('!dmRestore.hidden');
  const warning = await a.run('dmRestoreInfo.textContent');
  assert(warning.includes(victim) && warning.includes('仅保留本机') && warning.includes('重新配对'));
  await a.click('dmRestoreCancel');
  assert.deepEqual(await a.run(read), before);
  await a.click('dmSync');
  await a.click('dmSync');
  await a.wait('!dmRestore.hidden');
  // A node without capability evidence on the second read must stop before journaling.
  await a.run(`window.fetch = async () => new Response(null, {status:404})`);
  await a.click('dmRestoreConfirm');
  await a.wait(`dmRestore.hidden && dmSyncStatus.textContent.includes('尚未确认')`);
  assert.deepEqual(await a.run(read), before);
  await a.run('window.fetch = window.originalFetch');
  await a.click('dmSync');
  await a.click('dmSync');
  await a.wait('!dmRestore.hidden');
  await a.run(`(() => {
    const original = fetch;
    window.events = [];
    window.fetch = async (url, options) => {
      if (url !== '/dm/v1/directory') return original(url, options);
      if (options.method === 'POST') {
        if (JSON.parse(options.body).pin !== ${quote(a.master)}) return original(url, options);
        events.push('POST');
        if (events.includes('PUT')) {
          if (${fault === '--restore-authorization'}) return original(url, options);
          throw Error('offline');
        }
        return original(url, options);
      }
      events.push('PUT');
      window.saved = JSON.stringify(${read}.pendingDirectory) === options.body && options.headers['If-None-Match'] === '*';
      if (${fault === '--restore-reject'}) return new Response(null, { status: 400 });
      window.committed = (await original(url, options)).status;
      throw Error('lost response');
    };
  })()`);
  step = 'R4: journal before conditional PUT, no rollback';
  await a.click('dmRestoreConfirm');
  const immediate = fault === '--restore-authorization';
  await a.wait(`dmSyncStatus.textContent.includes('${immediate ? '已同步' : '尚未确认'}')`);
  assert.deepEqual(await a.run('window.events'), ['POST', 'PUT', 'POST']);
  assert(await a.run(`window.saved && dmExport.disabled === ${!immediate} && dmRestore.hidden`));
  const stored = await a.run(read);
  if (!immediate) assert.deepEqual(stored.directory, before.directory);
  const candidate = JSON.parse((immediate ? stored.directory : stored.pendingDirectory).payload);
  assert.deepEqual(Object.keys(candidate.snapshot.device_keys[candidate.id]), [stored.device]);
  assert(candidate.revision > JSON.parse(before.pendingDirectory.payload).revision);
  if (fault !== '--restore-reject') assert.equal(await a.run('window.committed'), 204);
  if (immediate) {
    assert.equal(stored.pendingDirectory, undefined);
    await a.run('window.fetch = window.originalFetch');
    return rePair(a, history);
  }
  step = 'R4: reopen with recovery candidate';
  await a.reload();
  await a.wait(`!window.events && document.readyState === 'complete' && !!window.dmDevice?.onclick`);
  await a.run(`const clock = Date.now; Date.now = () => clock() + 86401000; dmDevice.click()`);
  await a.wait(`dmAction.textContent === '解锁设备' && !dmAction.disabled`);
  await observeDirectory(a);
  await a.run(`dmPassword.value = ${quote(a.pass)}; dmAction.click()`);
  await a.wait(`!dmAction.disabled && dmSyncStatus.textContent.length && !dmSyncStatus.textContent.includes('正在同步')`);
  assert(await a.run(`directoryFault.own.join() === 'POST'`));
  if (fault === '--restore-reject') {
    assert.deepEqual(await a.run(read), stored);
    await assertBlockedExport(a);
    return;
  }
  assert.deepEqual((await a.run(read)).directory, stored.pendingDirectory);
  await rePair(a, history);
}

async function rePair(a, history) {
  step = 'R6: export, history and pairing service';
  await a.wait(`!!window.dmInvite && !window.dmRemove && dmMessages.textContent.includes(${quote(history)})`);
  await a.click('dmExport');
  await a.wait('!!dmOutgoing.value');
  const replacement = await open('D', await a.run('location.href'));
  await replacement.run(`const clock = Date.now; Date.now = () => clock() + 86401000`);
  await pair(a, replacement, null, true);
}

async function pair(a, c, b, repairing = false) {
  await a.click('dmInvite');
  await a.wait('!!window.dmCode?.value');
  const code = await a.run('dmCode.value');
  step = 'C: join';
  await c.wait(`!!window.dmJoinCode && dmAction.textContent === '创建设备' && !dmAction.disabled`);
  await c.run(`dmJoinCode.value = ${quote(code)}; dmPassword.value = dmRepeat.value = ${quote(c.pass)}; dmAction.click()`);
  step = 'C: QR';
  await c.wait(`document.querySelector('canvas#dmQR')?.width > 0 && dmQR.height > 0`);
  await a.wait('!!window.dmScan');
  const image = await c.run('dmQR.toDataURL()');
  step = 'A: camera';
  await a.foreground();
  // Only substitute the camera. The app still reads video frames and runs jsQR.
  await a.run(`(async () => {
    const image = new Image();
    image.src = ${quote(image)};
    await image.decode();
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(15);
      const [track] = stream.getVideoTracks();
      const timer = setInterval(() => {
        if (track.readyState === 'ended') clearInterval(timer);
        else ctx.drawImage(image, 0, 0);
      }, 70);
      return stream;
    };
  })()`);
  await a.click('dmScan');
  if (!repairing && ['--drop-authorization', '--offline-authorization', '--reject', '--restore-authorization'].includes(fault)) await observeDirectory(a, 2);
  await a.click('dmPairConfirm');
  await c.click('dmPairConfirm');
  if (fault === '--drop-authorization') {
    step = 'A1 authorization: recover lost directory PUT response';
    await a.wait('!!window.dmInvite');
    await assertDirectoryRecovery(a, 'A1 authorization', `!!window.dmRemove && dmPairStatus.textContent.includes('已授权')`);
  }
  if (fault === '--offline-authorization') {
    step = 'A2 authorization: offline readback, preserved mailbox and reopen';
    await a.wait(`!window.dmPairCancel && !!window.dmPairStatus`);
    await checkUncertainPublication(a);
  }
  if (fault === '--reject') {
    step = 'A4 authorization: explicit rejection preserves directory and cancels mailbox';
    await a.wait('!!window.dmInvite');
    const state = await a.run(`(async () => ({ ...await directoryFault.inspect(), journaled: directoryFault.journaled,
      cancel: directoryFault.cancel, unchanged: JSON.parse(localStorage.getItem('lan-dm-device-v1')).directory.payload === directoryFault.before,
      pending: !!JSON.parse(localStorage.getItem('lan-dm-device-v1')).pendingDirectory }))()`);
    assert.deepEqual(state, { putStatus: 400, nodeCommitted: false, readback: false, localCommitted: false,
      journaled: true, cancel: true, unchanged: true, pending: false });
    await c.wait('!dmAction.disabled');
    assert(await c.run(`!localStorage.getItem('lan-dm-device-v1')`));
    return;
  }
  step = 'C: paired and locked';
  await c.wait(`!dmAction.disabled && dmAction.textContent === '解锁设备' && !dmMaster.textContent && !dmKey.textContent`);
  if (!repairing && fault === '--restore-authorization') {
    await expiredRecovery(a, c);
    await c.run(`dmPassword.value = ${quote(c.pass)}; dmAction.click()`);
    await c.wait('!dmAction.disabled');
    assert(await c.run(`dmAction.textContent === '解锁设备' && !dmKey.textContent`));
    return;
  }
  await a.wait(`!!window.dmRemove && (${fault === '--offline-authorization'} || dmPairStatus.textContent.includes('已授权'))`);
  step = 'C: manual unlock';
  const unlock = `dmPassword.value = ${quote(c.pass)}; dmAction.click()`;
  await c.run(unlock);
  await c.wait(`!dmAction.disabled && dmAction.textContent === '锁定设备' && dmKey.textContent.length === 43`);
  assert(await c.run(`dmMaster.textContent === ${quote(a.master)}`));
  assert(await c.run('dmKey.textContent') !== await a.run('dmKey.textContent'));
  if (repairing) return;
  await verify(c, b);
  assert.equal(await c.run('dmMessages.childElementCount'), 0);
  step = 'A: restore paired directory';
  await a.click('dmAction');
  await a.wait(`navigator.locks.request('lan-dm-device-v1', {ifAvailable:true}, lock => !!lock)`);
  await a.run(`dmPassword.value=${quote(a.pass)};dmAction.click()`);
  await a.wait('!!window.dmRemove && !!window.dmRecipient?.value');
  await a.click('dmExport');
  await a.wait(`!dmExport.disabled && !!dmOutgoing.value && dmSyncStatus.textContent.includes('已同步')`);
  a.directory = await a.run('dmOutgoing.value');
  await verify(b, a);
  await send(b, a, c);

  await a.click('dmRemove');
  const removalFault = ['--drop-removal', '--offline-reopen', '--bad-signature', '--conflict'].includes(fault);
  if (removalFault || restoreMode) await observeDirectory(a, 1);
  await a.click('dmPairConfirm');
  step = 'A: removal';
  const removed = `!window.dmRemove && dmPairStatus.textContent.includes('已移除')`;
  if (restoreMode) {
    await expiredRecovery(a, c);
    if (fault === '--restore-reject') return;
  } else if (fault === '--drop-removal') {
    step = 'A1 removal: recover lost directory PUT response';
    await a.wait('!!window.dmInvite');
    await assertDirectoryRecovery(a, 'A1 removal', removed);
  } else if (removalFault) {
    step = fault === '--offline-reopen' ? 'A2 removal: offline readback and reopen' : `A3 removal: ${fault}`;
    await a.wait(`!window.dmPairCancel && !!window.dmPairStatus`);
    await checkUncertainPublication(a);
    if (fault !== '--offline-reopen') return;
  } else await a.wait(removed);
  step = 'C: lock';
  await c.run(`if (dmAction.textContent === '锁定设备') dmAction.click()`);
  await c.wait(`!dmAction.disabled && dmAction.textContent === '解锁设备' && !dmMaster.textContent &&
    navigator.locks.request('lan-dm-device-v1', {ifAvailable:true}, lock => !!lock)`);
  step = 'C: reject revoked device';
  await c.run(unlock);
  await c.wait('!dmAction.disabled');
  assert(await c.run(`dmAction.textContent === '解锁设备' && !dmPassword.value && !dmKey.textContent &&
    !dmMaster.textContent && /移除|撤销|未授权|失败|不匹配|停止解锁/.test(dmStatus.textContent)`));
}

try {
  assert(fault === undefined || faultModes.includes(fault), 'unknown fault mode');
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const dataDir = join(root, 'secure');
  node = await startNode({ cfg: { self: { id: 'secure', host, port }, peers: [], tls: true },
    listenHost: host, discoveryEnabled: false, dataDir, shareDir: join(root, 'share') });
  const url = `https://${host}:${port}/`;
  const cert = new X509Certificate(await readFile(join(dataDir, 'tls-cert.pem')));
  const pin = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  step = 'Chrome startup';
  chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless', '--remote-debugging-pipe', `--user-data-dir=${root}/profile`, '--no-first-run',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--disable-background-networking', '--disable-sync', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', `--ignore-certificate-errors-spki-list=${pin}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  await once(chrome, 'spawn');
  ({ call } = devtools(chrome));
  const a = await open('A', url);
  const b = await open('B', url);
  const c = await open('C', url);
  await create(a);
  await create(b);
  assert(a.master !== b.master);
  await verify(a, b);
  await verify(b, a);
  await send(a, b);
  await send(b, a);
  await pair(a, c, b);
  console.log(`PASS HTTPS isolated A/B/C: ${fault || 'normal encrypted DM, QR pairing, manual unlock, revocation'}`);
} catch (error) {
  process.exitCode = 1;
  console.error('FAIL', step);
  console.error(error);
  for (const { name, run } of pages) {
    const state = await run(`({
      busy: !!window.dmAction?.disabled, unlocked: !!window.dmMaster?.textContent,
      synced: !!window.dmSyncStatus?.textContent.includes('已同步'),
       contacts: window.dmRecipient?.length, messages: window.dmMessages?.childElementCount, packets: window.packetCount,
      encrypted: window.encryptedSend, qr: !!window.dmQR, scan: !!window.dmScan,
      confirm: !!window.dmPairConfirm, remove: !!window.dmRemove,
      errors: ['dmStatus', 'dmPairStatus', 'dmMailStatus'].filter(id => /失败|过期|无效|未同步|不匹配/.test(document.getElementById(id)?.textContent))
    })`).catch(() => 'unavailable');
    console.error(name, state);
  }
} finally {
  if (call && chrome.exitCode === null && !chrome.signalCode) {
    const timeout = setTimeout(() => chrome.kill('SIGKILL'), 5000);
    await call('Browser.close').catch(() => {});
    if (chrome.exitCode === null && !chrome.signalCode) await once(chrome, 'exit');
    clearTimeout(timeout);
  }
  node?.close();
  await rm(root, { recursive: true, force: true });
}
