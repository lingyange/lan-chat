import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const TTL = 600_000;
const MAX_BODY = 8192;
const random = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('base64url');
const capability = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const identifier = value => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value);
const base64 = (value, size) => typeof value === 'string' && Buffer.from(value, 'base64').length === size &&
  Buffer.from(value, 'base64').toString('base64').replace(/=+$/, '') === value;

function fields(value, ...keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

// Only the SDK's public device_keys upload, never a store export or unsigned metadata.
function publicDevice(device, id) {
  if (!fields(device, 'user_id', 'device_id', 'keys', 'algorithms', 'signatures')) return false;
  const { device_id: name, keys, algorithms, signatures } = device;
  const ed = `ed25519:${name}`, curve = `curve25519:${name}`;
  return device.user_id === id && identifier(name) && Array.isArray(algorithms) && algorithms.length === 2 &&
    algorithms.includes('m.olm.v1.curve25519-aes-sha2') && algorithms.includes('m.megolm.v1.aes-sha2') &&
    fields(keys, ed, curve) && base64(keys[ed], 32) && base64(keys[curve], 32) &&
    fields(signatures, id) && fields(signatures[id], ed) && base64(signatures[id][ed], 64);
}

const sequence = ['request', 'ready', 'start', 'done', 'done'];
function validContent(kind, content, device, now) {
  const tx = 'transaction_id';
  if (!identifier(content?.transaction_id)) return false;
  if (kind === 'done') return fields(content, tx);
  if (content.from_device !== device) return false;
  if (kind === 'start') {
    const size = typeof content.secret === 'string' ? Buffer.from(content.secret, 'base64').length : 0;
    return fields(content, tx, 'from_device', 'method', 'secret') && content.method === 'm.reciprocate.v1' &&
      size >= 8 && size <= 32 && base64(content.secret, size);
  }
  const scan = kind === 'request';
  const { methods, timestamp } = content;
  if (scan && (!Number.isSafeInteger(timestamp) || timestamp > now || now - timestamp >= TTL)) return false;
  return fields(content, tx, 'from_device', 'methods', ...(scan ? ['timestamp'] : [])) &&
    Array.isArray(methods) && methods.length === 2 && methods.includes('m.reciprocate.v1') &&
    methods.includes(scan ? 'm.qr_code.scan.v1' : 'm.qr_code.show.v1');
}

export function createPairService(dataDir, nodeId, lookup) {
  const file = join(dataDir, `dm-pair-${encodeURIComponent(nodeId)}.json`);
  const challenges = new Map();
  let pending = Promise.resolve(), active = 0;

  async function load() {
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return { pairs: [], seen: [] };
      throw error;
    }
    const state = JSON.parse(text);
    if (!Array.isArray(state.pairs) || state.pairs.length > 64 || !Array.isArray(state.seen) ||
        state.seen.length > 256) throw Error('invalid pair store');
    return state;
  }

  async function save(state) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    await mkdir(dataDir, { recursive: true });
    try {
      await writeFile(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true });
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function access(body) {
    const { op } = body;
    if (op === 'challenge') {
      if (!fields(body, 'op')) return [400];
      const now = Date.now();
      for (const [key, end] of challenges) if (end <= now) challenges.delete(key);
      if (challenges.size >= 64) return [429];
      const challenge = random();
      challenges.set(challenge, now + 60000);
      return [200, { challenge }];
    }
    const state = await load();
    const now = Date.now();
    const live = row => now < row.expiresAt && row.expiresAt <= now + TTL;
    const count = state.pairs.length + state.seen.length;
    state.pairs = state.pairs.filter(live);
    state.seen = state.seen.filter(live);
    const { pairs, seen } = state;
    if (pairs.length + seen.length !== count) await save(state);

    const create = op === 'create';
    const invite = op === 'info' || op === 'join';
    let pair, primary;
    if (create) {
      if (!fields(body, 'op', 'payload', 'signature') || typeof body.payload !== 'string' || !base64(body.signature, 64)) return [400];
      let value;
      try { value = JSON.parse(body.payload); } catch { return [400]; }
      if (!fields(value, 'type', 'pin', 'device', 'challenge') || value.type !== 'lan.dm.pair.v1' ||
          !base64(value.pin, 32) || !identifier(value.device) || !capability(value.challenge)) return [400];
      if (!(challenges.get(value.challenge) > now)) return [403];
      pair = value;
    } else {
      const extra = { info: [], join: ['device'], poll: Object.hasOwn(body, 'after') ? ['after'] : [],
        send: ['type', 'content'], cancel: [] };
      const credential = invite ? 'code' : 'token';
      if (typeof op !== 'string' || !Object.hasOwn(extra, op) || !fields(body, 'op', credential, ...extra[op]) ||
          !capability(body[credential])) return [400];
      const hash = digest(body[credential]);
      pair = pairs.find(p => invite ? p.code === hash : p.primary === hash || p.guest === hash);
      if (!pair) return [404];
      primary = pair.primary === hash;
      if (op === 'cancel') {
        pairs.splice(pairs.indexOf(pair), 1);
        await save(state);
        return [204];
      }
    }

    const { pin, device } = pair;
    const envelope = await lookup(pin);
    if (!envelope) return [403];
    const { id, snapshot } = JSON.parse(envelope.payload);
    const devices = snapshot.device_keys?.[id];
    const owner = devices?.[device];
    const pub = owner?.keys?.[`ed25519:${device}`];
    if (owner?.user_id !== id || owner.device_id !== device || !base64(pub, 32)) return [403];
    if (create) {
      const key = await crypto.subtle.importKey('raw', Buffer.from(pub, 'base64'), 'Ed25519', false, ['verify']);
      if (!await crypto.subtle.verify('Ed25519', key, Buffer.from(body.signature, 'base64'), Buffer.from(body.payload)) ||
          challenges.get(pair.challenge) <= Date.now()) return [403];
      challenges.delete(pair.challenge);
      if (pairs.length >= 64) return [507];
      const code = random(), token = random(), expiresAt = now + TTL;
      pairs.push({ pin, device, id, pub, expiresAt, code: digest(code), primary: digest(token), events: [] });
      await save(state);
      return [200, { code, token, expiresAt }];
    }
    if (pair.id !== id || pair.pub !== pub) return [403];
    if (Date.now() >= pair.expiresAt) return [404];
    if (op === 'info') return [200, { pin, id, device }];
    if (op === 'join') {
      if (!publicDevice(body.device, id) || Object.hasOwn(devices, body.device.device_id)) return [400];
      const token = random();
      delete pair.code;
      pair.guest = digest(token);
      pair.profile = body.device;
      await save(state);
      return [200, { token, expiresAt: pair.expiresAt }];
    }
    const { events } = pair;
    // Alternating QR stages make the recipient implicit; cursor counts only incoming events.
    if (op === 'poll') {
      const after = body.after === undefined ? 0 : body.after;
      const incoming = events.filter((_, i) => i % 2 === Number(primary));
      if (!Number.isSafeInteger(after) || after < 0 || after > incoming.length) return [400];
      return [200, { device: primary ? pair.profile : undefined, events: incoming.slice(after), expiresAt: pair.expiresAt }];
    }
    const kind = sequence[events.length];
    if (!pair.guest || !kind || primary !== (events.length % 2 === 0) || body.type !== `m.key.verification.${kind}`) return [409];
    const { content, type } = body;
    if (!validContent(kind, content, primary ? device : pair.profile.device_id, Date.now())) return [400];
    if (kind === 'request') {
      const flow = digest(JSON.stringify([pin, content.transaction_id]));
      if (seen.some(row => row.flow === flow)) return [409];
      if (seen.length >= 256) return [507];
      // Keep a tombstone even when either participant cancels the mailbox.
      pair.expiresAt = Math.min(pair.expiresAt, content.timestamp + TTL);
      seen.push({ flow, expiresAt: Date.now() + TTL });
    } else if (content.transaction_id !== events[0].content.transaction_id) return [409];
    events.push({ sender: id, type, content });
    await save(state);
    return [204];
  }

  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    function reply(status, data) {
      res.statusCode = status;
      if (data) res.setHeader('Content-Type', 'application/json');
      res.end(data && JSON.stringify(data));
    }
    if (req.url !== '/dm/v1/pair') return reply(404);
    if (!req.socket.encrypted) return reply(403);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return reply(405);
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415);
    if (Number(req.headers['content-length']) > MAX_BODY) return reply(413);
    if (active >= 16) return reply(429);
    active++;
    try {
      let body;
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
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!body || typeof body.op !== 'string') return reply(400);
      } catch { return reply(400); }
      const operation = pending.then(() => access(body));
      pending = operation.catch(() => {});
      try { return reply(...await operation); }
      catch { return reply(503); }
    } finally { active--; }
  };
}
