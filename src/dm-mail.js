import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const WINDOW = 300000;
const TTL = 7 * 86400000;
const MAX_BODY = 256 * 1024;
const MAX_STORE = 16 * 1024 * 1024;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = value => typeof value === 'string' && /^[a-zA-Z0-9_+-]{1,128}$/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64');

function check(ok, status = 400) {
  if (!ok) throw Object.assign(Error('mail rejected'), { status });
}

function base64(value, length) {
  return typeof value === 'string' && value.length === length && /^[A-Za-z0-9+/]+$/.test(value) &&
    Buffer.from(value, 'base64').toString('base64').replace(/=+$/, '') === value;
}

function signed(key, payload, signature) {
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.ed } });
  return base64(signature, 86) && verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64'));
}

function deviceKey(directory, device) {
  const { id, snapshot } = directory;
  const entry = snapshot?.device_keys?.[id]?.[device];
  const ed = entry?.keys?.[`ed25519:${device}`];
  const curve = entry?.keys?.[`curve25519:${device}`];
  if (token(device) && entry?.user_id === id && entry.device_id === device && base64(ed, 43) && base64(curve, 43)) {
    return { ed, curve };
  }
}

function validatePacket(content, sender, recipient) {
  check(content?.algorithm === 'm.olm.v1.curve25519-aes-sha2' && content.sender_key === sender.curve);
  const msgId = content['org.matrix.msgid'];
  check(Object.keys(content).length === (msgId === undefined ? 3 : 4) && (msgId === undefined || token(msgId)));
  check(object(content.ciphertext) && Object.keys(content.ciphertext).length === 1);
  const packet = content.ciphertext[recipient.curve];
  check(object(packet) && Object.keys(packet).length === 2 && [0, 1].includes(packet.type));
  const body = packet.body;
  check(typeof body === 'string' && body.length >= 64 && base64(body, body.length) && Buffer.from(body, 'base64')[0] === 3);
}

function upload(state, request, sender, user) {
  const { pin, device, keys } = request;
  check(object(keys) && Object.keys(keys).length <= 100);
  const owner = digest([pin, device, sender]);
  const pool = state.keys[owner] ??= {};
  for (const [id, item] of Object.entries(keys)) {
    check(/^signed_curve25519:[A-Za-z0-9+/]{1,64}$/.test(id) && base64(item?.key, 43));
    const name = `ed25519:${device}`;
    const signature = item.signatures?.[user]?.[name];
    check(isDeepStrictEqual(item, { key: item.key, signatures: { [user]: { [name]: signature } } }) &&
      signed(sender, JSON.stringify({ key: item.key }), signature));
    if (state.spent[digest(item.key)]) continue;
    check(!pool[id] || pool[id].key === item.key, 409);
    check(!Object.values(pool).some(other => other.key === item.key && other !== pool[id]), 409);
    pool[id] = item;
  }
  const count = Object.keys(pool).length;
  check(count <= 100, 507);
  return { count };
}

function processMail(state, request, envelope, own, sender, targetDirectory, now) {
  const { pin, device, op, nonce, time, target, revision, id, packets, devices, senderDevice } = request;
  check(Number.isSafeInteger(time) && Math.abs(now - time) <= WINDOW, 403);
  const replay = digest([pin, device, nonce]);
  check(!state.nonces[replay], 409);
  check(Object.keys(state.nonces).length < 20000, 429);
  state.nonces[replay] = time + WINDOW;
  if (op === 'upload') return upload(state, request, sender, own.id);

  const available = [];
  let start = 0;
  for (const entry of state.mail) {
    if (entry.target !== pin) continue;
    for (const copy of entry.copies) {
      const pulling = op === 'pull' && copy.device === device;
      if (pulling && copy.next) {
        start = available.length;
        delete copy.next;
      }
      if (!copy.content) continue;
      if (!isDeepStrictEqual(copy.key, deviceKey(own, copy.device))) delete copy.content;
      else if (pulling) available.push({ entry, copy });
    }
  }
  if (op === 'pull') {
    // The cursor belongs to one recipient copy, not the shared sender queue.
    if (available.length <= 32 || start === available.length) start = 0;
    const batch = available.slice(start, start + 32);
    if (start + 32 < available.length) available[start + 32].copy.next = true;
    return { messages: batch.map(({ entry, copy }) => ({ pin: entry.pin, device: entry.device, id: entry.id, content: copy.content })) };
  }
  if (op === 'claim' || op === 'send') {
    check(targetDirectory && Number.isSafeInteger(revision) && revision === targetDirectory.revision, 409);
    if (op === 'claim') {
      check(Array.isArray(devices) && devices.length && devices.length <= 32 && new Set(devices).size === devices.length);
      const keys = Object.create(null);
      for (const name of devices) {
        check(token(name));
        const key = deviceKey(targetDirectory, name);
        check(key, 409);
        const pool = state.keys[digest([target, name, key])];
        const first = pool && Object.keys(pool)[0];
        check(first, 409);
        const hash = digest(pool[first].key);
        check(!state.spent[hash], 409);
        keys[name] = { [first]: pool[first] };
        state.spent[hash] = true;
        delete pool[first];
      }
      return { keys };
    }
  }
  check(typeof id === 'string' && uuid.test(id));
  if (op === 'ack') {
    check(base64(target, 43) && token(senderDevice) && Object.keys(request).length === 8);
    const entry = state.mail.find(m => m.pin === target && m.device === senderDevice && m.id === id && m.target === pin);
    const copy = entry?.copies.find(c => c.device === device && isDeepStrictEqual(c.key, sender));
    check(copy && (copy.content || copy.receipt), 404);
    copy.receipt ??= envelope;
    delete copy.content;
    return {};
  }
  const entry = state.mail.find(m => m.pin === pin && m.device === device && m.id === id);
  if (op === 'status') {
    check(entry && entry.sender === sender.ed, 404);
    return { receipts: entry.copies.map(c => c.receipt).filter(Boolean) };
  }
  check(op === 'send' && object(packets));
  const names = Object.keys(packets).sort();
  check(names.length && names.length <= 32);
  const copies = names.map(name => {
    const key = deviceKey(targetDirectory, name);
    check(key && !(target === pin && name === device));
    validatePacket(packets[name], sender, key);
    return { device: name, key, content: packets[name], hash: digest(packets[name]) };
  });
  if (entry) {
    check(entry.target === target && entry.sender === sender.ed && now < entry.expires &&
      copies.every(c => entry.copies.some(old => old.device === c.device && old.hash === c.hash)) &&
      entry.copies.every(c => names.includes(c.device) || !isDeepStrictEqual(c.key, deviceKey(targetDirectory, c.device))), 409);
    return {};
  }
  state.mail.push({ pin, device, sender: sender.ed, target, id, copies, expires: now + TTL });
  const outgoing = state.mail.filter(m => m.pin === pin);
  check(outgoing.length <= 256 && Buffer.byteLength(JSON.stringify(outgoing)) <= 2 * 1024 * 1024, 507);
  return {};
}

export function createMailService(dataDir, nodeId, lookup) {
  const file = join(dataDir, `dm-mail-${encodeURIComponent(nodeId)}.json`);
  let active = 0, pending = Promise.resolve();

  async function transact(envelope, request) {
    const { pin, device, op, nonce, target } = request;
    check(base64(pin, 43) && token(device) && token(nonce));
    const directory = await lookup(pin);
    check(directory, 403);
    const own = JSON.parse(directory.payload);
    const sender = deviceKey(own, device);
    check(sender && signed(sender, envelope.payload, envelope.signature), 403);
    check(Number.isSafeInteger(request.time) && Math.abs(Date.now() - request.time) <= WINDOW, 403);
    let recipient;
    if (op === 'send' || op === 'claim') {
      check(base64(target, 43));
      recipient = target === pin ? directory : await lookup(target);
    }
    return commit((state, now) => processMail(state, request, envelope, own, sender, recipient && JSON.parse(recipient.payload), now), op);
  }

  // Every operation mutates a private snapshot. Rename commits nonce and effects together.
  async function commit(apply, op) {
    let state;
    try { state = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!apply) return;
      state = { nonces: {}, keys: {}, spent: {}, mail: [] };
    }
    check(object(state.nonces) && object(state.keys) && object(state.spent) && Array.isArray(state.mail), 503);
    const now = Date.now();
    let changed = false;
    for (const [key, until] of Object.entries(state.nonces)) {
      if (until < now) { delete state.nonces[key]; changed = true; }
    }
    const size = state.mail.length;
    state.mail = state.mail.filter(m => now < m.expires + TTL);
    for (const m of state.mail) {
      if (now < m.expires) continue;
      for (const c of m.copies) {
        if (c.content || c.next) { delete c.content; delete c.next; changed = true; }
      }
    }
    if (!apply && !changed && size === state.mail.length) return;
    const result = apply?.(state, now);
    const text = JSON.stringify(state);
    // Leave space for acknowledgements and replay protection as the queue fills.
    const limit = op === 'send' || op === 'upload' ? MAX_STORE * 0.75 : MAX_STORE;
    check(Buffer.byteLength(text) <= limit, 507);
    await mkdir(dataDir, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, text, { flag: 'wx', mode: 0o600, flush: true });
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    return result;
  }

  function enqueue(task) {
    const job = pending.then(task);
    pending = job.catch(() => {});
    return job;
  }

  function sweep() {
    enqueue(() => commit());
    return pending;
  }
  sweep();
  const timer = setInterval(sweep, 60000);
  timer.unref();

  async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    function reply(status, body) {
      res.statusCode = status;
      if (body) res.setHeader('Content-Type', 'application/json');
      res.end(body && JSON.stringify(body));
    }
    if (req.url !== '/dm/v1/mail') return reply(404);
    if (!req.socket.encrypted) return reply(403);
    if (req.method !== 'POST') return reply(405);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415);
    if (Number(req.headers['content-length']) > MAX_BODY) return reply(413);
    if (active >= 16) return reply(429);
    active++;
    try {
      let envelope, request;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > MAX_BODY) {
            req.resume();
            return reply(413);
          }
          chunks.push(chunk);
        }
        envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        check(object(envelope) && Object.keys(envelope).length === 2 && typeof envelope.payload === 'string');
        request = JSON.parse(envelope.payload);
        check(object(request) && JSON.stringify(request) === envelope.payload);
      } catch { return reply(400); }
      try { return reply(200, await enqueue(() => transact(envelope, request))); }
      catch (error) { return reply(error.status ?? 503); }
    } finally { active--; }
  }
  handler.close = () => {
    clearInterval(timer);
    return pending;
  };
  return handler;
}
