import { checkDirectory } from './dm-directory.js';

const eventType = 'org.lanchat.dm.text.v1';
const lifetime = 7 * 86400000;
const encoder = new TextEncoder();
const bytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const validText = body => typeof body === 'string' && body.trim() && body.length <= 2000;

function requireValid(ok) {
  if (!ok) throw Error('invalid mail');
}

function transaction(db, name, mode, run) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode);
    const result = run(tx.objectStore(name));
    tx.oncomplete = () => resolve(result());
    tx.onabort = () => reject(tx.error ?? Error('storage unavailable'));
  });
}

async function openHistory(sdk, machine, record) {
  const name = `lan-dm-mail-v1-${record.device}`;
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('history');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const saved = await transaction(db, 'history', 'readonly', store => {
      const req = store.get('state');
      return () => req.result;
    });
    // SDK 19 has no arbitrary-value store. Keep random key material in its
    // encrypted device store, separate from signing and Olm session keys.
    const cache = machine.dehydratedDevices();
    let secret = await cache.getDehydratedDeviceKey();
    if (!secret) {
      requireValid(!saved);
      await cache.saveDehydratedDeviceKey(sdk.DehydratedDeviceKey.createRandomKey());
      secret = await cache.getDehydratedDeviceKey();
    }
    const context = encoder.encode(`${name}:${record.master}:${record.key}`);
    const base = await crypto.subtle.importKey('raw', bytes(secret.toBase64()), 'HKDF', false, ['deriveKey']);
    secret.free();
    cache.free();
    const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: context,
      info: encoder.encode('lan.dm.history.v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const algorithm = iv => ({ name: 'AES-GCM', iv, additionalData: context });
    const rows = saved ? JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(algorithm(saved.iv), key, saved.data))) : [];
    requireValid(Array.isArray(rows));
    return { rows, close: () => db.close(), async save(next) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(algorithm(iv), key, encoder.encode(JSON.stringify(next)));
      await transaction(db, 'history', 'readwrite', store => {
        store.put({ iv, data }, 'state');
        return () => undefined;
      });
      this.rows = next;
    } };
  } catch (error) { db.close(); throw error; }
}

export function startMail({ sdk, machine, record, contacts, root, signal }) {
  const { master: pin, device } = record;
  const self = machine.userId.toString();
  const controller = new AbortController();
  const stop = controller.signal;
  function field(tag, id, label = '') {
    const node = document.createElement(tag);
    node.id = id;
    node.textContent = label;
    root.append(node);
    return node;
  }
  const recipient = field('select', 'dmRecipient');
  recipient.setAttribute('aria-label', '已核验联系人');
  const messages = field('div', 'dmMessages');
  const text = field('textarea', 'dmText');
  text.maxLength = 2000;
  text.placeholder = '输入端到端加密私聊消息';
  text.autocomplete = 'off';
  text.spellcheck = false;
  const send = field('button', 'dmSend', '发送');
  send.type = 'button';
  send.disabled = true;
  const status = field('div', 'dmMailStatus', '正在打开私聊记录…');
  status.setAttribute('role', 'status');
  let history, pendingReceive, timer, running, busy = false, refillAt = 0, cursor = 0;
  let people = new Map();

  function render() {
    if (stop.aborted) return;
    messages.replaceChildren();
    for (const row of history?.rows ?? []) {
      if (row.pin !== recipient.value) continue;
      const line = document.createElement('p');
      line.textContent = `${row.out ? `我 · ${row.state}` : '对方'}：${row.body}`;
      messages.append(line);
    }
    send.disabled = busy || !history || !people.has(recipient.value);
  }
  recipient.onchange = () => { text.value = ''; render(); };

  async function post(endpoint, data) {
    stop.throwIfAborted();
    const response = await fetch(`/dm/v1/${endpoint}`, { method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      signal: AbortSignal.any([stop, AbortSignal.timeout(10000)]) });
    if (!response.ok) throw Error('mail unavailable');
    return response.json();
  }
  async function mail(op, fields = {}) {
    stop.throwIfAborted();
    const payload = JSON.stringify({ pin, device, op, nonce: crypto.randomUUID(), time: Date.now(), ...fields });
    const signed = await machine.sign(payload);
    try {
      const signature = JSON.parse(signed.asJSON())[self][`ed25519:${device}`];
      requireValid(signature);
      return post('mail', { payload, signature });
    } finally { signed.free(); }
  }

  async function refreshPeople() {
    const db = await contacts();
    try {
      const entries = await transaction(db, 'contacts', 'readonly', store => {
        const ids = store.getAllKeys(), rows = store.getAll();
        return () => ids.result.map((id, i) => [id, rows.result[i]]);
      });
      stop.throwIfAborted();
      people = new Map(entries.filter(([id, c]) => !c.blocked && id !== self && c.pin !== pin)
        .map(([id, c]) => [c.pin, { ...c, id }]));
      const selected = recipient.value;
      recipient.replaceChildren();
      for (const [value, person] of people) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = `${person.id} · ${value}`;
        recipient.append(option);
      }
      recipient.value = people.has(selected) ? selected : people.keys().next().value ?? '';
      if (selected && selected !== recipient.value) text.value = '';
    } finally { db.close(); }
  }

  async function directory(target) {
    const person = people.get(target);
    requireValid(person);
    const { id } = person;
    const envelope = await post('directory', { pin: target });
    const db = await contacts();
    let checked;
    try { checked = await checkDirectory(db, id, envelope); }
    finally { db.close(); }
    requireValid(checked.pin === target);
    const { snapshot, revision, expiresAt } = checked;
    const user = () => new sdk.UserId(id);
    const query = machine.queryKeysForUsers([user()]);
    // Never feed unrelated users or extra response fields to the SDK.
    const entries = snapshot.device_keys[id];
    await machine.markRequestAsSent(query.id, query.type, JSON.stringify({ failures: {}, device_keys: { [id]: entries },
      master_keys: { [id]: snapshot.master_keys[id] }, self_signing_keys: { [id]: snapshot.self_signing_keys[id] } }));
    const identity = await machine.getIdentity(user());
    requireValid(identity && JSON.parse(identity.masterKey).keys[`ed25519:${target}`] === target);
    const devices = new Map();
    for (const [name, entry] of Object.entries(entries)) {
      const peer = await machine.getDevice(user(), new sdk.DeviceId(name));
      const ed = entry.keys[`ed25519:${name}`], curve = entry.keys[`curve25519:${name}`];
      requireValid(entry.user_id === id && entry.device_id === name && peer && !peer.isDeleted() && peer.isCrossSignedByOwner() &&
        peer.ed25519Key?.toBase64() === ed && peer.curve25519Key?.toBase64() === curve && ed && curve);
      devices.set(name, { peer, ed, curve });
    }
    requireValid(devices.size && devices.size <= 32 && expiresAt > Date.now());
    return { devices, revision, id, user, expiresAt };
  }

  async function upload() {
    if (Date.now() < refillAt) return;
    const { count } = await mail('upload', { keys: {} });
    requireValid(Number.isInteger(count) && count >= 0 && count <= 100);
    await machine.receiveSyncChanges('[]', new sdk.DeviceLists(), new Map([['signed_curve25519', count]]));
    const req = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
    if (req) {
      const result = await mail('upload', { keys: JSON.parse(req.body).one_time_keys ?? {} });
      await machine.markRequestAsSent(req.id, req.type, JSON.stringify({ one_time_key_counts: { signed_curve25519: result.count } }));
    }
    refillAt = Date.now() + 30000;
  }

  async function update(row, changes) {
    const next = { ...row, ...changes };
    await history.save(history.rows.map(item => item === row ? next : item));
    render();
    return next;
  }

  async function transmit(row) {
    const { id, pin: target, body } = row;
    const remote = await directory(target);
    const { devices, revision } = remote;
    const names = Object.keys(row.keys).filter(name => devices.get(name)?.ed === row.keys[name].ed &&
      devices.get(name)?.curve === row.keys[name].curve);
    if (!names.length) return update(row, { state: '设备已移除', packets: null, done: true });
    if (names.length !== Object.keys(row.keys).length) {
      const keys = Object.fromEntries(names.map(name => [name, row.keys[name]]));
      const packets = row.packets && Object.fromEntries(names.map(name => [name, row.packets[name]]));
      row = await update(row, { keys, packets });
    }
    if (!row.packets) {
      const claim = await machine.getMissingSessions([remote.user()]);
      if (claim) {
        const missing = JSON.parse(claim.body).one_time_keys[remote.id] ?? {};
        const needed = names.filter(name => Object.hasOwn(missing, name));
        const { keys } = needed.length ? await mail('claim', { target, revision, devices: needed }) : { keys: {} };
        await machine.markRequestAsSent(claim.id, claim.type, JSON.stringify({ failures: {}, one_time_keys: { [remote.id]: keys } }));
      }
      const packets = Object.create(null);
      for (const name of names) {
        stop.throwIfAborted();
        packets[name] = JSON.parse(await devices.get(name).peer.encryptToDeviceEvent(eventType, { id, body, target, pin, device }));
      }
      requireValid(encoder.encode(JSON.stringify(packets)).length < 245000);
      row = await update(row, { packets });
    }
    requireValid(remote.expiresAt > Date.now() && row.time + lifetime > Date.now());
    const packets = Object.fromEntries(names.map(name => [name, row.packets[name]]));
    await mail('send', { target, revision, id, packets });
    await update(row, { state: '已暂存', packets: null, queued: true });
  }

  async function receipts(row) {
    const result = await mail('status', { id: row.id });
    const confirmed = new Set(row.confirmed);
    for (const { payload, signature } of result.receipts) {
      const ack = JSON.parse(payload);
      requireValid(ack.op === 'ack' && ack.pin === row.pin && ack.target === pin && ack.senderDevice === device &&
        ack.id === row.id && Object.hasOwn(row.keys, ack.device));
      const key = await crypto.subtle.importKey('raw', bytes(row.keys[ack.device].ed), 'Ed25519', false, ['verify']);
      requireValid(await crypto.subtle.verify('Ed25519', key, bytes(signature), encoder.encode(payload)));
      confirmed.add(ack.device);
    }
    if (confirmed.size > (row.confirmed?.length ?? 0)) {
      const done = confirmed.size === Object.keys(row.keys).length;
      await update(row, { confirmed: [...confirmed], done, state: done ? '已送达' : '部分送达' });
    }
  }

  async function commitReceive() {
    if (!pendingReceive) return;
    await history.save([...history.rows, pendingReceive]);
    pendingReceive = null;
    render();
  }

  async function receive({ pin: sender, device: name, id, content }) {
    await commitReceive();
    const remote = await directory(sender);
    const source = remote.devices.get(name);
    requireValid(source && content.sender_key === source.curve && content.algorithm === 'm.olm.v1.curve25519-aes-sha2');
    const old = history.rows.find(r => !r.out && r.pin === sender && r.device === name && r.id === id);
    if (old) requireValid(old.ed === source.ed);
    else {
      const packet = { type: 'm.room.encrypted', sender: remote.id, content };
      const [event] = await machine.receiveSyncChanges(JSON.stringify([packet]), new sdk.DeviceLists(), new Map());
      requireValid(event instanceof sdk.DecryptedToDeviceEvent);
      const info = event.encryptionInfo;
      const raw = JSON.parse(event.rawEvent);
      const value = raw.content;
      requireValid(info.senderCurve25519Key === source.curve && info.senderDevice?.toString() === name &&
        raw.sender === remote.id && raw.type === eventType && value.pin === sender && value.device === name &&
        value.target === pin && value.id === id && validText(value.body));
      // Olm has advanced; retry a failed local commit without decrypting a replay.
      pendingReceive = { pin: sender, device: name, id, body: value.body, ed: source.ed };
      await commitReceive();
    }
    await mail('ack', { target: sender, senderDevice: name, id });
  }

  async function sync(draft) {
    history ??= await openHistory(sdk, machine, record);
    await commitReceive();
    await refreshPeople();
    if (draft) {
      // Freeze the latest local verification, not the previous polling cycle's list.
      const person = people.get(draft.pin);
      requireValid(person);
      const entries = JSON.parse(person.canonical).snapshot.device_keys[person.id];
      draft.keys = Object.fromEntries(Object.entries(entries).map(([name, entry]) =>
        [name, { ed: entry.keys[`ed25519:${name}`], curve: entry.keys[`curve25519:${name}`] }]));
      requireValid(Object.keys(draft.keys).length);
      await history.save([...history.rows, draft]);
      if (recipient.value === draft.pin && text.value === draft.body) text.value = '';
    }
    render();
    let failed = false;
    async function attempt(task) {
      stop.throwIfAborted();
      try { await task(); } catch { stop.throwIfAborted(); failed = true; }
    }
    await attempt(upload);
    const pending = history.rows.filter(r => r.out && !r.done && r !== draft);
    if (draft) await attempt(() => transmit(draft));
    for (let i = 0; i < Math.min(4, pending.length); i++) {
      const row = pending[cursor++ % pending.length];
      if (row.time + lifetime <= Date.now()) await update(row, { state: row.confirmed?.length ? '部分送达，其余已过期' : '已过期', packets: null, done: true });
      else await attempt(() => row.queued ? receipts(row) : transmit(row));
    }
    const result = await mail('pull');
    for (const item of result.messages) await attempt(() => receive(item));
    if (!stop.aborted) status.textContent = failed ? '部分私聊未同步，请检查联系人核验和网络。' :
      people.size ? '私聊同步正常' : '请先核验联系人。';
  }

  function run(draft) {
    if (stop.aborted || busy) return;
    clearTimeout(timer);
    busy = send.disabled = true;
    running = sync(draft).catch(() => {
      if (!stop.aborted) status.textContent = '私聊同步失败，请检查本地存储和网络。';
    }).finally(() => {
      busy = false;
      if (stop.aborted) return;
      render();
      timer = setTimeout(() => run(), 5000);
    });
  }
  send.onclick = () => {
    if (!validText(text.value)) { status.textContent = '请输入 1 至 2000 个字符。'; return; }
    run({ out: true, id: crypto.randomUUID(), pin: recipient.value, body: text.value, time: Date.now(), state: '等待发送' });
  };
  let closing;
  function cleanup() {
    if (closing) return closing;
    controller.abort();
    signal.removeEventListener('abort', cleanup);
    clearTimeout(timer);
    send.onclick = recipient.onchange = null;
    text.value = '';
    messages.replaceChildren();
    root.replaceChildren();
    closing = Promise.resolve(running).finally(() => {
      history?.close();
      history = pendingReceive = null;
      people.clear();
    });
    return closing;
  }
  if (signal.aborted) cleanup();
  else { signal.addEventListener('abort', cleanup, { once: true }); run(); }
  return cleanup;
}
