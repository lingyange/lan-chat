import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { verifyDirectory } from '../public/dm-directory.js';

const DAY = 86400000;
const CAPACITY = 128;
const MAX_BODY = 65536;

async function entry(body) {
  const { payload, signature } = body;
  if (Object.keys(body).length !== 2 || typeof payload !== 'string' || typeof signature !== 'string') {
    throw Error('invalid envelope');
  }
  const envelope = { payload, signature };
  const { master, revision, expiresAt } = await verifyDirectory(envelope);
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(expiresAt)) {
    throw Error('invalid directory');
  }
  return { master, revision, expiresAt, envelope };
}

export function createDirectoryService(dataDir, nodeId) {
  const file = join(dataDir, `dm-directory-${encodeURIComponent(nodeId)}.json`);
  let records, pending = Promise.resolve(), active = 0;

  async function load() {
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return new Map();
      throw error;
    }
    const stored = JSON.parse(text);
    if (!Array.isArray(stored) || stored.length > CAPACITY) throw Error('invalid cache');
    const result = new Map();
    for (const envelope of stored) {
      const item = await entry(envelope);
      if (result.has(item.master)) throw Error('duplicate master');
      result.set(item.master, item);
    }
    return result;
  }

  async function access(pin, update, createOnly = false) {
    records ??= await load();
    const now = Date.now();
    const current = records.get(pin);
    const exists = current && current.expiresAt > now;
    if (!update) {
      if (!exists) return [404];
      // A clock rollback can put a live record outside the readable window.
      return current.expiresAt > now + DAY ? [503] : [200, current.envelope];
    }
    if (createOnly && exists) return [412];
    if (update.expiresAt <= now || update.expiresAt > now + DAY) return [400];
    if (current && update.revision <= current.revision) {
      return update.envelope.payload === current.envelope.payload ? [204] : [409];
    }
    const next = new Map(records);
    for (const [key, item] of next) if (item.expiresAt <= now) next.delete(key);
    next.set(pin, update);
    if (next.size > CAPACITY) return [507];

    const tmp = `${file}.${randomUUID()}.tmp`;
    await mkdir(dataDir, { recursive: true });
    try {
      await writeFile(tmp, JSON.stringify(Array.from(next.values(), item => item.envelope)),
        { flag: 'wx', mode: 0o600, flush: true });
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    records = next;
    return [204];
  }

  const handler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    function reply(status, envelope) {
      res.statusCode = status;
      if (envelope) res.setHeader('Content-Type', 'application/json');
      res.end(envelope && JSON.stringify(envelope));
    }
    if (req.url !== '/dm/v1/directory') return reply(404);
    if (!req.socket.encrypted) return reply(403);
    const query = req.method === 'POST';
    if (!query && req.method !== 'PUT') {
      res.setHeader('Allow', 'POST, PUT');
      return reply(405);
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415);
    const condition = req.headers['if-none-match'];
    if (condition !== undefined && (query || condition !== '*')) return reply(400);
    const limit = query ? 512 : MAX_BODY;
    if (Number(req.headers['content-length']) > limit) return reply(413);
    if (active >= 16) return reply(429);
    active++;
    try {
      let pin, update;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > limit) {
            req.resume();
            return reply(413);
          }
          chunks.push(chunk);
        }
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (query) {
          pin = body.pin;
          if (Object.keys(body).length !== 1 || typeof pin !== 'string' || !/^[A-Za-z0-9+/]{43}$/.test(pin)) return reply(400);
        } else {
          update = await entry(body);
          pin = update.master;
        }
      } catch { return reply(400); }

      // Serialize the revision check through rename, including the first load.
      const operation = pending.then(() => access(pin, update, condition === '*'));
      pending = operation.catch(() => {});
      try {
        const result = await operation;
        if (query && result[0] === 404) res.setHeader('DM-Directory-Create', 'if-none-match');
        return reply(...result);
      }
      catch { return reply(503); }
    } finally { active--; }
  };
  handler.lookup = pin => {
    const operation = pending.then(() => access(pin));
    pending = operation.catch(() => {});
    return operation.then(([, envelope]) => envelope ?? null);
  };
  return handler;
}
