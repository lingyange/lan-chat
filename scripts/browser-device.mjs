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

async function visit(url, pin, previous) {
  const chrome = spawn(process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless', '--remote-debugging-pipe', `--user-data-dir=${root}/profile`, '--no-first-run',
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
    if (previous) assert.deepEqual({ key, master }, previous);
    assert(await run(`navigator.locks.request('lan-dm-device-v1', {ifAvailable:true}, lock => !lock)`));
    await run(previous ? 'dmClose.click()' : 'dmAction.click()');
    await wait(`dmAction.textContent==='解锁设备' && !dmKey.textContent`);
    await wait(`navigator.locks.request('lan-dm-device-v1', {ifAvailable:true}, lock => !!lock)`);
    assert(await run('!dmMaster.textContent'));
    if (previous) {
      const saved = await run(`JSON.parse(localStorage.getItem('lan-dm-device-v1'))`);
      assert.equal(saved.master, master);
      const changed = { ...saved, master: key };
      await run(`localStorage.setItem('lan-dm-device-v1', '${JSON.stringify(changed)}'); dmDevice.click()`);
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
    assert(await run(`!JSON.stringify(localStorage).includes('synthetic-test-only')`));
    return { key, master };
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
  await visit(url, pin, await visit(url, pin));
  console.log('PASS HTTP disabled, HTTPS create, lock, restart, wrong password, identity mismatch, missing keys, legacy upgrade');
} finally {
  for (const node of nodes) node.close();
  await rm(root, { recursive: true, force: true });
}
