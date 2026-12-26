import { verifyDirectory } from './dm-directory.js';

const slot = 'lan-dm-device-v1';
const prefix = 'm.key.verification.';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function post(body, signal, endpoint = 'pair') {
  signal.throwIfAborted();
  const res = await fetch(`/dm/v1/${endpoint}`, { method: 'POST', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  if (!res.ok) throw Error(`${endpoint} ${res.status}`);
  if (res.status !== 204) return res.json();
}

function node(root, tag, id, text = '') {
  const el = root.ownerDocument.createElement(tag);
  if (id) el.id = id;
  if (tag === 'button') el.type = 'button';
  el.textContent = text;
  root.append(el);
  return el;
}

function wait(signal, button) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function finish() {
      signal.removeEventListener('abort', finish);
      if (button) button.onclick = null;
      clearTimeout(timer);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    const timer = button ? null : setTimeout(finish, 650);
    if (button) button.onclick = finish;
    signal.addEventListener('abort', finish, { once: true });
  });
}

function session(root, parent) {
  root.replaceChildren();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const status = node(root, 'p', 'dmPairStatus', '正在核验目录…');
  status.role = 'status';
  const area = node(root, 'div');
  const cancel = node(root, 'button', 'dmPairCancel', '取消');
  cancel.onclick = () => controller.abort();
  let token, timer, after = 0, flow, last;
  function deadline(expiresAt) {
    clearTimeout(timer);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw Error('expired');
    timer = setTimeout(() => controller.abort(), Math.min(600000, expiresAt - Date.now()));
  }
  async function poll() {
    const result = await post({ op: 'poll', token, after }, signal);
    deadline(result.expiresAt);
    return result;
  }
  return {
    signal, area, status, poll,
    async open(body) {
      const result = await post(body, signal);
      token = result.token;
      deadline(result.expiresAt);
      signal.throwIfAborted();
      return result;
    },
    async directory(id, pin, expected) {
      const next = await verifyDirectory(await post({ pin }, signal, 'directory'));
      signal.throwIfAborted();
      if (next.id !== id || next.master !== pin || !Number.isSafeInteger(next.expiresAt) || next.expiresAt <= Date.now() ||
          (expected && !same(next.snapshot, expected)) || next.revision < last?.revision ||
          (next.revision === last?.revision && !same(next, last))) throw Error('directory changed or expired');
      last = next;
      return next.snapshot;
    },
    async confirm(text) {
      status.textContent = text;
      area.replaceChildren();
      await wait(signal, node(area, 'button', 'dmPairConfirm', '确认'));
      area.replaceChildren();
      status.textContent = '正在核验…';
    },
    async send(request, id, target) {
      const messages = JSON.parse(request.body).messages[id];
      const content = messages[target] ?? messages['*'];
      flow ??= content.transaction_id;
      if (!flow || flow !== content.transaction_id) throw Error('invalid flow');
      await post({ op: 'send', token, type: request.event_type, content }, signal);
    },
    async receive(sdk, machine, id, peer, kind) {
      for (;;) {
        const result = await poll();
        if (!kind && result.device) return result.device;
        const [event] = result.events;
        if (event) {
          const { transaction_id, from_device, timestamp } = event.content;
          if (!kind || event.sender !== id || event.type !== prefix + kind || !transaction_id ||
              (flow && transaction_id !== flow) || (kind !== 'done' && from_device !== peer) ||
              (kind === 'request' && (!Number.isSafeInteger(timestamp) || timestamp > Date.now() ||
                Date.now() - timestamp >= 600000))) throw Error('unexpected verification event');
          flow = transaction_id;
          await machine.receiveSyncChanges(JSON.stringify([event]), new sdk.DeviceLists(), new Map());
          after++;
          return flow;
        }
        await wait(signal);
      }
    },
    async close(keepMailbox = false) {
      clearTimeout(timer);
      cancel.onclick = null;
      root.replaceChildren();
      if (token && !keepMailbox) await post({ op: 'cancel', token }, AbortSignal.timeout(2500)).catch(() => {});
    },
  };
}

async function load(sdk, machine, id, snapshot, name) {
  const query = machine.queryKeysForUsers([new sdk.UserId(id)]);
  await machine.markRequestAsSent(query.id, query.type, JSON.stringify(snapshot));
  const device = await machine.getDevice(new sdk.UserId(id), new sdk.DeviceId(name));
  if (!device || device.ed25519Key.toBase64() !== snapshot.device_keys[id][name].keys[`ed25519:${name}`]) {
    throw Error('device mismatch');
  }
  return device;
}

export function startPair({ sdk, machine, record, snapshot, root, signal, publish, scanQR, unconfirmed = () => false }) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const id = `@${record.user}:lan.invalid`;
  let running;
  function render(message = '') {
    root.replaceChildren();
    if (active.aborted || record.secondary || !record.sync) return;
    if (unconfirmed()) {
      node(root, 'p', 'dmPairStatus', '目录尚未确认，已暂停配对和移除。');
      return;
    }
    node(root, 'button', 'dmInvite', '邀请新设备').onclick = () => begin();
    let first = true;
    for (const name of Object.keys(snapshot.device_keys[id])) {
      if (name === record.device) continue;
      node(root, 'button', first ? 'dmRemove' : `dmRemove-${name}`, `移除设备 ${name}`).onclick = () => begin(name);
      first = false;
    }
    node(root, 'p', 'dmPairStatus', message);
  }
  function begin(remove) {
    if (running || active.aborted || unconfirmed()) return;
    const s = session(root, active);
    running = run(s, remove).then(() => remove ? '设备已移除。' : '已授权新设备。',
      () => s.signal.aborted ? '操作已取消或过期。' : '操作失败，请检查目录同步并重新尝试。')
      .then(message => { running = null; render(message); });
  }
  async function run(s, remove) {
    let request, keepMailbox = false;
    const { master, device } = record;
    const next = structuredClone(snapshot);
    const devices = next.device_keys[id];
    try {
      await s.directory(id, master, snapshot);
      if (remove) {
        await s.confirm(`确认移除 ${remove}？该设备将不再接收新消息。`);
        delete devices[remove];
      } else {
        const { challenge } = await post({ op: 'challenge' }, s.signal);
        const payload = JSON.stringify({ type: 'lan.dm.pair.v1', pin: master, device, challenge });
        const signatures = await machine.sign(payload);
        let signature;
        try { signature = JSON.parse(signatures.asJSON())[id][`ed25519:${device}`]; }
        finally { signatures.free(); }
        const { code } = await s.open({ op: 'create', payload, signature });
        s.status.textContent = '仅将一次性邀请码交给自己的新设备，10 分钟内有效。';
        const field = node(s.area, 'input', 'dmCode');
        field.readOnly = true;
        field.value = code;
        const profile = await s.receive();
        field.value = '';
        s.area.replaceChildren();
        const name = profile.device_id;
        if (profile.user_id !== id || Object.hasOwn(devices, name)) throw Error('invalid device');
        devices[name] = profile;
        const peer = await load(sdk, machine, id, next, name);
        const { QrCodeScanV1, ReciprocateV1 } = sdk.VerificationMethod;
        const [verification, outgoing] = peer.requestVerification([QrCodeScanV1, ReciprocateV1]);
        request = verification;
        await s.send(outgoing, id, name);
        await s.receive(sdk, machine, id, name, 'ready');
        s.status.textContent = '请扫描自己新设备上显示的二维码。';
        await wait(s.signal, node(s.area, 'button', 'dmScan', '扫描二维码'));
        s.area.replaceChildren();
        const bytes = await scanQR(s.area, s.signal);
        s.signal.throwIfAborted();
        const scanned = await request.scanQrCode(sdk.QrCodeScan.fromBytes(bytes));
        await s.confirm(`确认授权刚刚扫描的新设备 ${name} 接收私聊？`);
        await s.directory(id, master, snapshot);
        await s.send(scanned.reciprocate(), id, name);
        s.status.textContent = '等待新设备确认…';
        await s.receive(sdk, machine, id, name, 'done');
        if (!scanned.isDone()) throw Error('incomplete verification');
        const requests = await machine.outgoingRequests();
        const done = requests.find(r => r.event_type === prefix + 'done' &&
          JSON.parse(r.body).messages[id]?.[name]?.transaction_id === request.flowId);
        for (const r of requests) {
          if (r.type !== sdk.RequestType.SignatureUpload) continue;
          const signed = JSON.parse(r.body)[id]?.[name];
          if (signed) Object.assign(profile.signatures[id], signed.signatures[id]);
        }
        if (!done || !(await load(sdk, machine, id, next, name)).isCrossSignedByOwner()) throw Error('missing signature');
        await s.directory(id, master, snapshot);
        await s.send(done, id, name);
      }
      if (remove) await s.directory(id, master, snapshot);
      s.signal.throwIfAborted();
      await publish(next, s.signal, keep => { keepMailbox = keep; });
      keepMailbox = true;
      snapshot = next;
    } finally {
      try { if (!keepMailbox && !request?.isDone()) request?.cancel(); }
      finally { await s.close(keepMailbox); }
    }
  }
  render();
  active.addEventListener('abort', () => root.replaceChildren(), { once: true });
  return async () => { lifetime.abort(); await running; };
}

export async function joinPair({ sdk, code, pass, root, signal, showQR }) {
  if (localStorage.getItem(slot) !== null || pass.trim().length < 12 || !/^[\w-]{43}$/.test(code)) throw Error('invalid join');
  const s = session(root, signal);
  let machine;
  try {
    const { id, pin, device: primary } = await post({ op: 'info', code }, s.signal);
    if (!/^@[a-f0-9-]{36}:lan\.invalid$/.test(id)) throw Error('invalid account');
    const snapshot = await s.directory(id, pin);
    const device = crypto.randomUUID();
    const user = () => new sdk.UserId(id);
    machine = await sdk.OlmMachine.initialize(user(), new sdk.DeviceId(device), `${slot}-${device}`, pass);
    pass = '';
    const upload = (await machine.outgoingRequests()).find(r => r.type === sdk.RequestType.KeysUpload);
    const profile = JSON.parse(upload.body).device_keys;
    const next = structuredClone(snapshot);
    next.device_keys[id][device] = profile;
    if (!(await load(sdk, machine, id, next, primary)).isCrossSignedByOwner()) throw Error('untrusted primary');
    await s.open({ op: 'join', code, device: profile });
    const flow = await s.receive(sdk, machine, id, primary, 'request');
    const request = machine.getVerificationRequest(user(), flow);
    const { QrCodeShowV1, ReciprocateV1 } = sdk.VerificationMethod;
    await s.send(request.acceptWithMethods([QrCodeShowV1, ReciprocateV1]), id, primary);
    const shown = await request.generateQrCode();
    s.status.textContent = '请用自己的主设备扫描此二维码，不要分享截图。';
    await showQR(s.area, shown.toBytes());
    await s.receive(sdk, machine, id, primary, 'start');
    if (!shown.hasBeenScanned()) throw Error('not scanned');
    await s.confirm(`确认刚才使用自己的主设备 ${primary} 扫描了此二维码？`);
    await s.directory(id, pin, snapshot);
    await s.send(shown.confirmScanning(), id, primary);
    await s.receive(sdk, machine, id, primary, 'done');
    if (!shown.isDone()) throw Error('incomplete verification');
    s.status.textContent = '正在等待签名目录…';
    for (;;) {
      const current = await s.directory(id, pin);
      const signed = current.device_keys[id][device];
      if (!signed) {
        if (!same(current, snapshot)) throw Error('directory changed');
        await s.poll();
        await wait(s.signal);
        continue;
      }
      const expected = structuredClone(next);
      expected.device_keys[id][device].signatures = signed.signatures;
      if (!same(current, expected)) throw Error('directory changed');
      const owner = await load(sdk, machine, id, current, primary);
      const identity = await machine.getIdentity(user());
      const own = await machine.getDevice(user(), new sdk.DeviceId(device));
      if (!identity.isVerified() || !owner.isVerified() || !own.isCrossSignedByOwner() || localStorage.getItem(slot) !== null) {
        throw Error('device not authorized');
      }
      s.signal.throwIfAborted();
      return { user: id.slice(1, id.indexOf(':')), device, key: machine.identityKeys.ed25519.toBase64(), master: pin,
        secondary: true, sync: true };
    }
  } finally {
    machine?.close();
    await s.close();
  }
}
