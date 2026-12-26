import { checkDirectory, signDirectory, verifyDirectory } from './dm-directory.js';
import { restoreDirectory } from './dm-restore.js';
import { startMail } from './dm-mail.js';
import { startPair, joinPair } from './dm-pair.js';
import { scanQR, showQR } from './dm-qr.js';

const byId = id => document.getElementById(id);
const panel = byId('dmPanel');
const status = byId('dmStatus');
const action = byId('dmAction');
const password = byId('dmPassword');
const repeat = byId('dmRepeat');
const key = byId('dmKey');
const masterKey = byId('dmMaster');
const outgoing = byId('dmOutgoing');
const incoming = byId('dmIncoming');
const pin = byId('dmPin');
const generate = byId('dmExport');
const verify = byId('dmVerify');
const replace = byId('dmReplace');
const result = byId('dmResult');
const publicKey = /^[A-Za-z0-9+/]{43}$/;
const slot = 'lan-dm-device-v1';
const day = 86400000;
// These statuses reject the directory update without committing it. 409 may
// describe a different committed directory; transport/5xx errors are ambiguous.
const directoryRejections = new Set([400, 403, 404, 405, 413, 415, 429, 507]);
let record, release, pending, joining;
const joinCode = byId('dmJoinCode');
let generation = 0;

function render(message) {
  let error;
  try {
    if (location.protocol !== 'https:' || !isSecureContext) error = '请通过可信 HTTPS 地址访问。';
    else if (!crypto.subtle || !crypto.randomUUID || !navigator.locks || !window.indexedDB || !window.WebAssembly) {
      error = '浏览器缺少安全存储或加密支持。';
    } else if (!release) {
      const raw = localStorage.getItem(slot);
      record = raw === null ? null : JSON.parse(raw);
      if (raw !== null && (!/^[a-f0-9-]{36}$/.test(record.user) || !/^[a-f0-9-]{36}$/.test(record.device) ||
          !publicKey.test(record.key) || (record.master !== undefined && !publicKey.test(record.master)))) error = '设备记录损坏，已停止操作。';
    }
  } catch { error = '无法读取设备记录，请检查站点存储。'; }
  status.textContent = error || message || (release ? '已解锁 · 本机签名身份' : record ? '本机设备已锁定' : '尚未创建本机设备');
  action.textContent = release ? '锁定设备' : record ? '解锁设备' : '创建设备';
  action.disabled = !!pending || (!!error && !release);
  password.hidden = !!error || !!release || !!pending;
  repeat.hidden = password.hidden || !!record;
  joinCode.hidden = repeat.hidden;
  key.textContent = release ? record.key : '';
  masterKey.textContent = release ? record.master : '';
  byId('dmKeys').hidden = !release;
}

async function secondaryDirectory(info, signal) {
  const response = await fetch('/dm/v1/directory', { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({pin: info.master}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  const envelope = await response.json();
  const { id, master, revision, expiresAt, snapshot } = await verifyDirectory(envelope);
  if (master !== info.master || id !== `@${info.user}:lan.invalid` || !(expiresAt > Date.now()) ||
      revision < (info.revision ?? 0) || snapshot.device_keys[id][info.device]?.keys[`ed25519:${info.device}`] !== info.key) {
    throw Error('device revoked');
  }
  return { master, revision, snapshot, envelope };
}

async function signingIdentity(sdk, machine, info, pub) {
  if (info.secondary) {
    const identity = await secondaryDirectory(info, AbortSignal.timeout(10000));
    const query = machine.queryKeysForUsers([machine.userId]);
    await machine.markRequestAsSent(query.id, query.type, JSON.stringify(identity.snapshot));
    const own = await machine.getDevice(machine.userId, machine.deviceId);
    if (!own?.isCrossSignedByOwner() || !(await machine.getIdentity(machine.userId))?.isVerified()) return null;
    return identity;
  }
  const state = await machine.crossSigningStatus();
  // Only a new or pre-cross-signing device may initialize an empty key store.
  if ((info.master || state.hasMaster || state.hasSelfSigning || state.hasUserSigning) &&
      !(state.hasMaster && state.hasSelfSigning && state.hasUserSigning)) return null;
  const requests = await machine.bootstrapCrossSigning(false);
  const keys = JSON.parse(requests.uploadSigningKeysRequest.body);
  const id = `@${info.user}:lan.invalid`;
  const master = Object.values(keys.master_key.keys)[0];
  const signer = Object.values(keys.self_signing_key.keys)[0];
  const device = JSON.parse(requests.uploadSignaturesRequest.body)[id]?.[info.device];
  if (keys.master_key.user_id !== id || !publicKey.test(master) || (info.master && info.master !== master) ||
      !keys.self_signing_key.signatures?.[id]?.[`ed25519:${master}`] ||
      device?.keys?.[`ed25519:${info.device}`] !== pub || !device.signatures?.[id]?.[`ed25519:${signer}`]) return null;
  if (info.directory) {
    const last = await verifyDirectory(info.directory);
    if (last.master !== master || last.id !== id || last.revision !== info.revision ||
        last.snapshot.device_keys[id][info.device]?.keys[`ed25519:${info.device}`] !== pub) return null;
    return last;
  }
  const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
  const own = upload && JSON.parse(upload.body).device_keys;
  if (!own?.signatures?.[id]?.[`ed25519:${info.device}`]) return null;
  Object.assign(own.signatures[id], device.signatures[id]);
  return { master, snapshot: { failures: {}, master_keys: { [id]: keys.master_key },
    user_signing_keys: { [id]: keys.user_signing_key },
    self_signing_keys: { [id]: keys.self_signing_key }, device_keys: { [id]: { [info.device]: own } } } };
}

function contacts() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(`${slot}-contacts-${record.device}`, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('contacts');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

function directorySession(sdk, machine, snapshot, attempt) {
  const self = machine.userId.toString();
  const active = () => attempt === generation && panel.open;
  let running, confirmation;
  const sync = byId('dmSync');
  const progress = byId('dmSyncStatus');
  const restore = byId('dmRestore');
  const confirmRestore = byId('dmRestoreConfirm');
  const cancelRestore = byId('dmRestoreCancel');
  let timer, controller, syncing, signed, signing;
  let services, mail, pair, closing = Promise.resolve();
  const unconfirmed = () => record.pendingDirectory !== undefined;
  let exchanging = false;
  const setExportState = () => { generate.disabled = exchanging || unconfirmed(); };
  function store(next) {
    if (!active() || localStorage.getItem(slot) !== JSON.stringify(record)) throw Error('device mismatch');
    localStorage.setItem(slot, JSON.stringify(next));
    record = next;
  }
  function stopServices() {
    if (!services) return;
    services.abort();
    closing = Promise.allSettled([closing, mail?.(), pair?.()]);
    services = mail = pair = null;
  }
  function directoryRequest(method, body, signal, createOnly = false) {
    signal.throwIfAborted();
    const headers = { 'Content-Type': 'application/json' };
    if (createOnly) headers['If-None-Match'] = '*';
    return fetch('/dm/v1/directory', { method, redirect: 'error', cache: 'no-store',
      headers, body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  }
  function sign(candidate) {
    const now = Date.now();
    const revision = Math.max(now, (record.revision ?? 0) + 1);
    if (!Number.isSafeInteger(revision)) throw Error('invalid revision');
    return signDirectory(machine, revision, now + day, candidate);
  }
  function exclusive(operation) {
    signing = operation().finally(() => { signing = null; });
    return signing;
  }
  function commit(envelope, next, revision) {
    const { pendingDirectory, ...previous } = record;
    store({ ...previous, revision, directory: envelope });
    snapshot = next;
    signed = envelope;
    setExportState();
    return envelope;
  }
  async function adopt(envelope, signal) {
    const expected = record.pendingDirectory;
    if (!expected || envelope?.payload !== expected.payload || envelope.signature !== expected.signature) {
      throw Error('unconfirmed directory');
    }
    const { master, revision, expiresAt, snapshot: next } = await verifyDirectory(envelope, self);
    signal.throwIfAborted();
    const now = Date.now();
    if (record.pendingDirectory !== expected || master !== record.master || revision <= (record.revision ?? 0) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + day ||
        next.device_keys?.[self]?.[record.device]?.keys?.[`ed25519:${record.device}`] !== record.key) {
      throw Error('unconfirmed directory');
    }
    return commit(expected, next, revision);
  }
  function hideRestore() {
    restore.hidden = true;
    confirmRestore.onclick = cancelRestore.onclick = null;
    byId('dmRestoreInfo').textContent = '';
  }
  async function recover(signal, offer = false) {
    const response = await directoryRequest('POST', { pin: record.master }, signal);
    if (offer && response.status === 404) {
      const expected = record;
      const { victims } = await restoreDirectory(machine, expected, response);
      signal.throwIfAborted();
      if (!active() || record !== expected || !sync.checked) throw Error('device mismatch');
      byId('dmRestoreInfo').textContent = `待确认目录已过期。恢复将仅保留本机 ${record.device}。` +
        `将撤权的设备：${victims.join('、') || '无'}。其他设备需重新配对，不会删除历史消息。`;
      restore.hidden = false;
      cancelRestore.onclick = hideRestore;
      confirmRestore.onclick = () => {
        hideRestore();
        if (!signal.aborted && active() && sync.checked && record === expected && !signing) schedule(expected);
      };
    }
    if (response.status !== 200) throw Error('unconfirmed directory');
    return adopt(await response.json(), signal);
  }
  async function reissue(expected, signal) {
    // Recheck the node after the user has read the warning. Never fall back to
    // a normal PUT, even if the node rejects this conditional creation.
    const response = await directoryRequest('POST', { pin: expected.master }, signal);
    const plan = await restoreDirectory(machine, expected, response);
    signal.throwIfAborted();
    const value = await plan.sign();
    signal.throwIfAborted();
    if (record !== expected || !sync.checked) throw Error('device mismatch');
    store({ ...record, pendingDirectory: value });
    try { await directoryRequest('PUT', value, signal, true); }
    catch { /* Only exact readback can release the publication barrier. */ }
    return recover(signal);
  }
  async function publish(next, signal, preserveMailbox) {
    while (signing) await signing;
    signal.throwIfAborted();
    if (!active() || !sync.checked || unconfirmed()) throw Error('directory unavailable');
    return exclusive(async () => {
      const value = await sign(next);
      signal.throwIfAborted();
      store({ ...record, pendingDirectory: value });
      outgoing.value = '';
      outgoing.hidden = true;
      setExportState();
      preserveMailbox(true);
      let response;
      try { response = await directoryRequest('PUT', value, signal); }
      catch { /* A transport error does not establish rejection. */ }
      if (directoryRejections.has(response?.status)) {
        preserveMailbox(false);
        const { pendingDirectory, ...previous } = record;
        store(previous);
        setExportState();
        throw Error('publish rejected');
      }
      if (response?.status === 204) return adopt(value, signal);
      return recover(signal);
    });
  }
  async function issue() {
    while (signing) await signing;
    if (!active() || unconfirmed()) throw Error('directory unavailable');
    return exclusive(async () => {
      const value = await sign(snapshot);
      return commit(value, snapshot, JSON.parse(value.payload).revision);
    });
  }
  async function refresh(signal, restoring) {
    const request = async (method, data) => {
      const res = await directoryRequest(method, data, signal);
      if (!res.ok) throw Error('directory unavailable');
      if (method === 'POST') return res.json();
    };
    if (record.secondary) {
      const identity = await secondaryDirectory(record, signal);
      signal.throwIfAborted();
      signed = identity.envelope;
      if (identity.revision > (record.revision ?? 0)) {
        if (localStorage.getItem(slot) !== JSON.stringify(record)) throw Error('device mismatch');
        record = { ...record, revision: identity.revision };
        localStorage.setItem(slot, JSON.stringify(record));
      }
    } else {
      while (signing) await signing.catch(() => {});
      signal.throwIfAborted();
      if (unconfirmed()) {
        await exclusive(() => restoring ? reissue(restoring, signal) : recover(signal, true));
        // Recreate the pairing service with the recovered snapshot, not the one
        // captured before the uncertain write. Do not republish in this cycle.
        if (pair) {
          closing = Promise.allSettled([closing, pair()]);
          pair = null;
        }
      } else {
        if (!signed || JSON.parse(signed.payload).expiresAt <= Date.now() + day / 2) await issue();
        while (signing) await signing.catch(() => {});
        if (unconfirmed()) throw Error('unconfirmed directory');
        await request('PUT', signed);
      }
    }
    await closing;
    signal.throwIfAborted();
    if (!services) {
      services = new AbortController();
      const session = { sdk, machine, record, signal: services.signal };
      mail = startMail({ ...session, root: byId('dmMail'), contacts });
    }
    if (!record.secondary && !pair && !unconfirmed()) {
      pair = startPair({ sdk, machine, record, signal: services.signal, root: byId('dmPair'),
        snapshot, publish, scanQR, unconfirmed });
    }
    const db = await contacts();
    try {
      const rows = await new Promise((resolve, reject) => {
        const store = db.transaction('contacts').objectStore('contacts');
        const keys = store.getAllKeys(), values = store.getAll();
        store.transaction.oncomplete = () => resolve(keys.result.map((id, i) => [id, values.result[i]]));
        store.transaction.onabort = () => reject(Error('contacts unavailable'));
      });
      let updated = 0;
      for (const [id, contact] of rows) {
        if (contact.blocked) continue;
        try {
          const envelope = await request('POST', { pin: contact.pin });
          signal.throwIfAborted();
          await checkDirectory(db, id, envelope, contact.pin);
          updated++;
        } catch { signal.throwIfAborted(); }
      }
      if (!signal.aborted) progress.textContent = `本机目录已发布，联系人已同步 ${updated}/${rows.length}`;
    } finally { db.close(); }
  }
  function schedule(restoring) {
    hideRestore();
    clearTimeout(timer);
    controller?.abort();
    progress.textContent = '';
    if (!active() || !sync.checked) return stopServices();
    controller = new AbortController();
    const { signal } = controller;
    progress.textContent = '正在同步目录…';
    syncing = refresh(signal, restoring).catch(() => {
      if (!signal.aborted && record.secondary) return lock();
      if (!signal.aborted) progress.textContent = unconfirmed()
        ? '目录尚未确认，已停止发布和导出；一分钟后重试核验。' : '同步失败，一分钟后重试。';
    }).finally(() => { if (!signal.aborted) timer = setTimeout(schedule, 60000); });
  }
  sync.checked = record.sync === true;
  setExportState();
  sync.onchange = () => {
    try { store({ ...record, sync: sync.checked }); }
    catch { return lock(); }
    schedule();
  };
  schedule();
  incoming.oninput = pin.oninput = () => {
    confirmation = null;
    replace.hidden = true;
    result.textContent = '';
  };
  async function exchange(button) {
    const exporting = button === generate;
    const text = incoming.value.trim();
    const fingerprint = pin.value.trim();
    const replacing = button === replace && confirmation === text;
    replace.hidden = true;
    result.textContent = '';
    exchanging = generate.disabled = verify.disabled = replace.disabled = incoming.disabled = pin.disabled = true;
    try {
      if (exporting) {
        outgoing.value = '';
        const envelope = record.secondary ? (await secondaryDirectory(record, AbortSignal.timeout(10000))).envelope : await issue();
        if (!active() || unconfirmed()) return;
        schedule();
        outgoing.value = JSON.stringify(envelope);
        outgoing.hidden = false;
        outgoing.select();
        status.textContent = '目录已选中，请复制给联系人。有效期 24 小时。';
        return;
      }
      const envelope = JSON.parse(text);
      const { id, snapshot: remote } = JSON.parse(envelope.payload);
      if (id === self || !/^@[a-f0-9-]{36}:lan\.invalid$/.test(id) || !remote.device_keys[id] ||
          !Object.keys(remote.device_keys[id]).length || remote.self_signing_keys[id].user_id !== id) throw Error('invalid directory');
      const db = await contacts();
      try {
        if (!active()) return;
        const checked = await checkDirectory(db, id, envelope, fingerprint, Date.now, replacing);
        if (!active()) return;
        result.textContent = `已核验 ${id}，身份公钥 ${checked.pin}，有效至 ${new Date(checked.expiresAt).toLocaleString()}`;
        status.textContent = '已核验联系人目录';
        pin.value = incoming.value = '';
        schedule();
      } finally { db.close(); }
    } catch (error) {
      if (!active()) return;
      const changed = error.message === 'identity mismatch' || error.message === 'verification required';
      if (changed && (fingerprint || error.message === 'identity mismatch')) {
        confirmation = text;
        replace.hidden = false;
      }
      const errors = {
        'verification required': '请提供独立核对的身份公钥。',
        'identity mismatch': '身份公钥不匹配，已停止核验。请重新独立核对。',
        'wrong pin': '身份公钥不匹配。', 'retired identity': '旧身份已停用。',
        'expired directory': '目录已过期。', 'stale directory': '目录版本过旧。', 'directory conflict': '目录版本冲突。',
      };
      status.textContent = result.textContent = exporting ? '目录生成失败。' : errors[error.message] || '目录无效或浏览器无法验证。';
    } finally {
      exchanging = false;
      if (active()) setExportState();
      verify.disabled = replace.disabled = incoming.disabled = pin.disabled = false;
    }
  }
  generate.onclick = verify.onclick = replace.onclick = event => {
    if (active()) running = exchange(event.currentTarget);
  };
  return () => {
    hideRestore();
    clearTimeout(timer);
    controller?.abort();
    sync.onchange = null;
    progress.textContent = '';
    stopServices();
    return Promise.allSettled([running, syncing, signing, closing]);
  };
}

function lock() {
  generation++;
  joining?.abort();
  joinCode.value = '';
  password.value = repeat.value = '';
  outgoing.value = incoming.value = pin.value = result.textContent = '';
  outgoing.hidden = replace.hidden = true;
  generate.onclick = verify.onclick = replace.onclick = incoming.oninput = pin.oninput = null;
  release?.();
  release = null;
  render();
}

byId('dmDevice').onclick = () => {
  lock();
  panel.showModal();
};
byId('dmClose').onclick = () => {
  lock();
  panel.close();
};
// A close event can arrive after the next showModal().
panel.onclose = () => { if (!panel.open) lock(); };
panel.onpaste = event => event.stopPropagation();
window.addEventListener('pagehide', lock);
window.addEventListener('storage', event => {
  if (event.key === slot || event.key === null) lock();
});

action.onclick = async () => {
  if (release) return lock();
  let pass = password.value;
  const matches = pass === repeat.value;
  password.value = repeat.value = '';
  if (!record && (pass.trim().length < 12 || !matches)) return render('请输入两次相同的口令，至少 12 位。');
  if (!pass) return render('请输入设备口令。');
  const existing = record;
  const code = joinCode.value.trim();
  joinCode.value = '';
  const expected = existing ? JSON.stringify(existing) : null;
  const attempt = ++generation;
  pending = attempt;
  render('正在打开加密存储…');
  try {
    await navigator.locks.request(slot, { ifAvailable: true }, async held => {
      if (generation !== attempt) return;
      if (!held) return render('其他标签页正在使用设备，请先在那里锁定。');
      if (localStorage.getItem(slot) !== expected) return render('设备记录已变化，请重试。');
      const sdk = await import('/dm-sdk/index.mjs');
      await sdk.initAsync();
      if (generation !== attempt || !panel.open) return;
      if (!existing && code) {
        joining = new AbortController();
        status.textContent = '正在加入已有身份…';
        try {
          const next = await joinPair({ sdk, code, pass, root: byId('dmJoin'), signal: joining.signal, showQR });
          if (generation !== attempt || localStorage.getItem(slot) !== null) return;
          localStorage.setItem(slot, JSON.stringify(next));
          return render('配对成功，请解锁新设备。');
        } finally { joining = null; }
      }
      const info = existing || { user: crypto.randomUUID(), device: crypto.randomUUID() };
      const machine = await sdk.OlmMachine.initialize(new sdk.UserId(`@${info.user}:lan.invalid`),
        new sdk.DeviceId(info.device), `${slot}-${info.device}`, pass);
      pass = '';
      try {
        if (generation !== attempt || !panel.open) return;
        const pub = machine.identityKeys.ed25519.toBase64();
        if (localStorage.getItem(slot) !== expected || (existing && pub !== existing.key)) throw Error('device mismatch');
        const identity = await signingIdentity(sdk, machine, info, pub);
        if (generation !== attempt || !panel.open) return;
        if (!identity || localStorage.getItem(slot) !== expected) return render('签名身份不匹配或密钥不完整，已停止解锁。');
        const bound = { ...info, key: pub, master: identity.master };
        if (!info.master) localStorage.setItem(slot, JSON.stringify(bound));
        record = bound;
        const finish = directorySession(sdk, machine, identity.snapshot, attempt);
        // Keep the exclusive lock for the entire SDK session, not just initialization.
        await new Promise(resolve => {
          release = resolve;
          pending = null;
          render();
        });
        await finish();
      } finally { machine.close(); }
    });
  } catch {
    if (attempt === generation) render('操作失败，请检查口令、站点存储和组件安装。');
  } finally {
    if (pending === attempt) {
      pending = null;
      render(attempt === generation ? status.textContent : undefined);
    }
  }
};
