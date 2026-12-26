import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startNode } from '../src/node.js';
import { devtools } from './browser-chat.mjs';

const root = await mkdtemp(join(tmpdir(), 'lan-device-'));
const host = '127.0.0.1';
const nodes = [];
async function serve(tls) {
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const id = tls ? 'secure' : 'plain';
  const node = await startNode({ cfg: { self: { id, host, port }, peers: [], tls },
    listenHost: host, discoveryEnabled: false, dataDir: join(root, id), shareDir: join(root, id + '-share') });
  nodes.push(node);
  return `${node.protocol}://${host}:${port}/`;
}

async function replacementDirectory(id) {
  const sdk = await import('/dm-sdk/index.mjs');
  const { signDirectory } = await import('/dm-directory.js');
  const device = crypto.randomUUID();
  const machine = await sdk.OlmMachine.initialize(new sdk.UserId(id), new sdk.DeviceId(device));
  try {
    const { uploadSigningKeysRequest, uploadSignaturesRequest } = await machine.bootstrapCrossSigning(false);
    const { master_key, self_signing_key, user_signing_key } = JSON.parse(uploadSigningKeysRequest.body);
    const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
    const own = JSON.parse(upload.body).device_keys;
    Object.assign(own.signatures[id], JSON.parse(uploadSignaturesRequest.body)[id][device].signatures[id]);
    const now = Date.now();
    const directory = await signDirectory(machine, now, now + 86400000, {
      failures: {}, master_keys: { [id]: master_key }, self_signing_keys: { [id]: self_signing_key },
      user_signing_keys: { [id]: user_signing_key }, device_keys: { [id]: { [device]: own } },
    });
    return { directory: JSON.stringify(directory), master: Object.values(master_key.keys)[0], device };
  } finally {
    machine.close();
  }
}

async function visit(url, pin, previous, peer, profile = 'profile') {
  const chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless', '--remote-debugging-pipe', `--user-data-dir=${root}/${profile}`, '--no-first-run',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--disable-background-networking', '--disable-sync', `--ignore-certificate-errors-spki-list=${pin}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  await once(chrome, 'spawn');
  const { call, frames } = devtools(chrome);
  try {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const cmd = (method, params) => call(method, params, sessionId);
    const run = async expression => {
      const { result, exceptionDetails } = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw Error(exceptionDetails.exception.description);
      return result.value;
    };
    async function wait(expr) {
      const end = Date.now() + 15000;
      while (!await run(expr)) {
        assert(Date.now() < end, 'timeout: ' + expr);
        await delay(60);
      }
    }
    await cmd('Network.enable');
    await cmd('Page.navigate', { url });
    await wait(`location.href === '${url}' && document.readyState === 'complete'`);
    assert(await run(`!!document.querySelector('#dmDevice')`), 'missing device entry');
    await run(`if (!modalOverlay.classList.contains('hidden')) { modalInput.value='test'; modalOk.click() } dmDevice.click()`);
    if (url.startsWith('http:')) {
      assert(await run(`dmStatus.textContent.includes('HTTPS') && dmAction.disabled`));
      return;
    }
    assert.equal(await run('dmAction.textContent'), previous ? '解锁设备' : '创建设备');
    assert(await run(`(() => {
      let leaked = false;
      window.addEventListener('paste', () => { leaked = true }, { once: true });
      dmPassword.dispatchEvent(new Event('paste', { bubbles: true }));
      return !leaked;
    })()`), 'device paste reached chat');
    const submit = async pass => {
      await run(`dmPassword.value=dmRepeat.value='${pass}'; dmAction.click()`);
      await wait('!dmAction.disabled');
      assert(await run(`!dmPassword.value && !dmRepeat.value`));
    };
    if (previous) {
      await submit('wrong-test-only');
      assert(await run(`!dmKey.textContent && dmAction.textContent==='解锁设备' && dmStatus.textContent.includes('失败')`));
    } else {
      await run(`dmPassword.value=dmRepeat.value='synthetic-test-only'; dmAction.click(); dmClose.click()`);
      await wait(`!dmAction.disabled && !dmPanel.open`);
      assert(await run(`!localStorage.getItem('lan-dm-device-v1') && !dmKey.textContent`));
      await run('dmDevice.click()');
    }
    await submit('synthetic-test-only');
    const key = await run('dmKey.textContent');
    assert(key.length >= 43, await run('dmStatus.textContent'));
    const master = await run(`document.querySelector('#dmMaster')?.textContent`);
    assert(master && master.length === 43 && master !== key, 'missing independent signing identity');
    if (previous) assert.deepEqual({ key, master }, { key: previous.key, master: previous.master });
    assert(await run(`!!document.querySelector('#dmExport')`), 'missing directory export');
    await run('dmExport.click()');
    await wait('!dmExport.disabled');
    const directory = await run('dmOutgoing.value');
    assert(directory, await run('dmStatus.textContent'));
    assert(await run('!!document.querySelector("#dmSync")'), 'missing automatic directory sync');
    if (!previous) await run('dmSync.click()');
    await wait(`dmSync.checked && dmSyncStatus.textContent.includes('已同步')`);
    const message = JSON.parse(JSON.parse(directory).payload);
    assert.equal(Object.keys(message.snapshot.device_keys[message.id]).length, 1);
    if (previous) assert(message.revision > JSON.parse(JSON.parse(previous.directory).payload).revision);
    let replacement;
    if (peer) {
      const verify = async (text, fingerprint) => {
        await run(`dmIncoming.value=${JSON.stringify(text)};dmPin.value=${JSON.stringify(fingerprint)};
          dmIncoming.dispatchEvent(new Event('input', { bubbles: true })); dmVerify.click()`);
        await wait('!dmVerify.disabled');
        return run('dmStatus.textContent');
      };
      const available = fingerprint => `window.dmRecipient?.value === ${JSON.stringify(fingerprint)} && !dmSend.disabled`;
      const bad = JSON.parse(peer.directory);
      bad.payload = bad.payload.replace('lan.dm.directory.v1', 'lan.dm.directory.v2');
      assert.match(await verify(JSON.stringify(bad), peer.master), /无效/);
      if (!previous) {
        assert.match(await verify(peer.directory, ''), /公钥/);
        assert.match(await verify(peer.directory, key), /不匹配/);
        assert(await run('dmReplace.hidden'));
        assert.match(await verify(peer.directory, peer.master), /已核验/);
        await wait(`dmSyncStatus.textContent.includes('1/1') && (${available(peer.master)})`);
        assert.match(await verify(peer.directory, ''), /版本过旧/);

        const { id, snapshot } = JSON.parse(JSON.parse(peer.directory).payload);
        replacement = await run(`(${replacementDirectory})(${JSON.stringify(id)})`);
        assert.notEqual(replacement.master, peer.master);
        assert(!Object.hasOwn(snapshot.device_keys[id], replacement.device));

        // Passively observe outbound mail operations; do not stub any service.
        await run(`(() => {
          const original = window.fetch;
          window.dmTestSends = 0;
          window.fetch = function(url, options) {
            if (url === '/dm/v1/mail' && JSON.parse(JSON.parse(options.body).payload).op === 'send') window.dmTestSends++;
            return original.apply(this, arguments);
          };
        })()`);
        assert.match(await verify(replacement.directory, replacement.master), /身份公钥不匹配.*重新独立核对/, 'A1: missing identity-change warning');
        assert(await run('!dmReplace.hidden && !dmReplace.disabled'), 'A1: missing explicit confirmation');
        await run(`dmText.value='synthetic-rotation-blocked'; dmSend.click()`);
        await wait(`dmSend.disabled && !dmRecipient.options.length && dmMailStatus.textContent.includes('请先核验联系人')`);
        assert.equal(await run('window.dmTestSends'), 0, 'A1: mail sent before confirmation');

        for (const [field, value] of [['dmPin', peer.master], ['dmIncoming', peer.directory]]) {
          await run(`${field}.value=${JSON.stringify(value)}; ${field}.dispatchEvent(new Event('input', { bubbles: true }))`);
          assert(await run('dmReplace.hidden && !dmResult.textContent && dmSend.disabled && !dmRecipient.options.length'),
            `A2: editing ${field} did not cancel confirmation or keep the contact blocked`);
          assert.match(await verify(replacement.directory, replacement.master), /身份公钥不匹配/);
          assert(await run('!dmReplace.hidden && !dmReplace.disabled'), 'A2: correct fingerprint must still require confirmation');
        }
        await run('dmReplace.click()');
        await wait('!dmReplace.disabled');
        assert.match(await run('dmStatus.textContent'), /已核验/, 'A2: explicit replacement failed');
        await wait(available(replacement.master));
        assert(await run('dmRecipient.options.length === 1 && dmReplace.hidden'));
        assert.equal(await run('window.dmTestSends'), 0, 'A2: blocked message was sent after confirmation');
      } else {
        const current = previous.replacement;
        await wait(available(current.master));
        assert(await run('dmRecipient.options.length === 1'), 'A3: only the new identity should survive restart');
        assert.match(await verify(current.directory, ''), /已核验/, 'A3: new fingerprint was not retained');
        assert.match(await verify(peer.directory, peer.master), /旧身份已停用/, 'A3: old identity was not rejected');
        assert(await run(`dmReplace.hidden && dmRecipient.value === ${JSON.stringify(current.master)}`));
      }
    }
    assert(await run(`navigator.locks.request('lan-dm-device-v1', {ifAvailable:true}, lock => !lock)`));
    await run(previous ? 'dmClose.click()' : 'dmAction.click()');
    await wait(`dmAction.textContent==='解锁设备' && !dmKey.textContent`);
    await wait(`navigator.locks.request('lan-dm-device-v1', {ifAvailable:true}, lock => !!lock)`);
    assert(await run('!dmMaster.textContent && !dmIncoming.value && !dmOutgoing.value && !dmPin.value'));
    if (previous) {
      const saved = await run(`JSON.parse(localStorage.getItem('lan-dm-device-v1'))`);
      assert.equal(saved.master, master);
      const changed = { ...saved, master: key };
      await run(`localStorage.setItem('lan-dm-device-v1', ${JSON.stringify(JSON.stringify(changed))}); dmDevice.click()`);
      await submit('synthetic-test-only');
      assert(await run(`!dmMaster.textContent && !dmKey.textContent && dmStatus.textContent.includes('身份')`));
      assert.deepEqual(await run(`JSON.parse(localStorage.getItem('lan-dm-device-v1'))`), changed);
      await run('dmClose.click()');
      const legacy = await run(`(async () => {
        const sdk = await import('/dm-sdk/index.mjs');
        const user = crypto.randomUUID(), device = crypto.randomUUID();
        const machine = await sdk.OlmMachine.initialize(new sdk.UserId('@' + user + ':lan.invalid'),
          new sdk.DeviceId(device), 'lan-dm-device-v1-' + device, 'synthetic-test-only');
        try { return { user, device, key: machine.identityKeys.ed25519.toBase64() }; }
        finally { machine.close(); }
      })()`);
      await run(`localStorage.setItem('lan-dm-device-v1', '${JSON.stringify({ ...legacy, master })}'); dmDevice.click()`);
      await submit('synthetic-test-only');
      assert(await run(`!dmKey.textContent && dmStatus.textContent.includes('身份')`));
      await run(`dmClose.click(); localStorage.setItem('lan-dm-device-v1', '${JSON.stringify(legacy)}');
        dmDevice.click(); dmPassword.value='synthetic-test-only'; dmAction.click()`);
      await wait('!dmAction.disabled');
      assert.equal(await run('dmKey.textContent'), legacy.key, await run('dmStatus.textContent'));
      assert(await run(`dmMaster.textContent.length === 43 && dmMaster.textContent === JSON.parse(localStorage.getItem('lan-dm-device-v1')).master`));
      await run('dmClose.click()');
      await wait('!dmKey.textContent');
      await run(`localStorage.setItem('lan-dm-device-v1', '{}'); dmDevice.click()`);
      assert(await run(`dmAction.disabled && dmStatus.textContent.includes('损坏')`));
    }
    assert(!JSON.stringify(frames).includes('synthetic-test-only'));
    assert(!JSON.stringify(frames).includes('synthetic-rotation-blocked'));
    assert(await run(`!JSON.stringify(localStorage).includes('synthetic-test-only')`));
    assert(!JSON.stringify(frames).includes(master));
    return { key, master, directory, replacement };
  } finally {
    const timeout = setTimeout(() => chrome.kill('SIGKILL'), 5000);
    await call('Browser.close').catch(() => {});
    if (chrome.exitCode === null && !chrome.signalCode) await once(chrome, 'exit');
    clearTimeout(timeout);
  }
}

try {
  const url = await serve(true);
  const cert = new X509Certificate(await readFile(join(root, 'secure/tls-cert.pem')));
  const pin = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  await visit(await serve(false), pin);
  const peer = await visit(url, pin, null, null, 'peer');
  await visit(url, pin, peer, null, 'peer');
  const first = await visit(url, pin, null, peer);
  await visit(url, pin, first, peer);
  console.log('PASS HTTP disabled, HTTPS create, signed exchange, wrong pin, tampering, lock, restart, wrong password, identity mismatch, missing keys, legacy upgrade, A1–A3 contact identity replacement');
} finally {
  for (const node of nodes) node.close();
  await rm(root, { recursive: true, force: true });
}
