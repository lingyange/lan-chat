import { randomUUID } from 'node:crypto';
import { logEvent, errorCode } from './diagnostics.js';
import { matchesAuthor, MAX_RECALL_PROOFS, recallCandidates } from './history.js';
import { isValidChannel, isValidChat, isValidHistorySyncRequestBroadcast, isValidHistorySyncReplyBroadcast,
  isValidMessageId as validId, makeId, TTL_DEFAULT } from './message.js';

const LIMIT = 64;
const MAX_ACTIVE = 64;
const BYTES = 128 * 1024;
function bytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value)); }
  catch { return Infinity; } // Excessive nesting in a peer frame.
}

export function recallProof(m, verify) {
  if (!m || !validId(m.msgId) || !isValidChannel(m.channel) || !validId(m.clientId) ||
      !Number.isSafeInteger(m.ts) || !validId(m.pub) || !validId(m.sig)) return;
  const { msgId, channel, clientId, ts, pub, sig } = m;
  if (verify(pub, ['recall', channel, clientId, msgId, ts].join('|'), sig)) return { msgId, channel, clientId, ts, pub, sig };
}

// File publication is owned by the file dispatcher, not by remote history metadata.
function item(m, channel, verify) {
  if (!m || m.channel !== channel || !validId(m.id)) return;
  const { id, clientId, nick, text, ts, pub, quote } = m;
  if (m.recalled) {
    if (m.alternates !== undefined && (!Array.isArray(m.alternates) || m.alternates.length >= MAX_RECALL_PROOFS)) return;
    const proofs = recallCandidates(m).map(r => recallProof(r, verify));
    if (!proofs.length || proofs.some(r => !r || r.msgId !== id || r.channel !== channel ||
        ((clientId || pub || text !== undefined) && !matchesAuthor(m, r)))) return;
    const value = { id, channel, recalled: true, rec: proofs[0] };
    if (proofs.length > 1) value.alternates = proofs.slice(1);
    return value;
  }
  if (!isValidChat({ ...m, type: 'chat' }) || (pub !== undefined && !validId(pub))) return;
  return { id, channel, clientId, nick, text, ts, pub, quote };
}

// One instance per connected pair. Only the requesting side keeps a cursor;
// a fresh nonce for every step makes even a replay within a round stale.
export function createHistorySync({ history, verify, send, notify, legacy = false, selfId }) {
  const pending = new Map();
  const waiting = new Map();
  let timer, closed = false;

  // One deadline timer covers all active channels. Only local interests may
  // grow the backlog beyond one window of reverse requests.
  function pump() {
    clearTimeout(timer);
    const now = Date.now();
    for (const [channel, p] of pending) if (p.until <= now) pending.delete(channel);
    for (const [channel, reverse] of waiting) {
      if (pending.size >= MAX_ACTIVE) break;
      waiting.delete(channel);
      begin(channel, reverse);
    }
    if (pending.size) {
      const deadline = Math.min(...Array.from(pending.values(), p => p.until));
      timer = setTimeout(pump, Math.max(1, deadline - Date.now()));
      timer.unref?.();
    }
  }
  function start(channel, reverse = false) {
    if (closed || !isValidChannel(channel)) return;
    pending.delete(channel);
    waiting.set(channel, reverse);
    pump();
  }
  function cancel(channel) {
    waiting.delete(channel);
    if (pending.delete(channel)) pump();
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    pending.clear();
    waiting.clear();
  }
  function commit(channel, messages, recheck) {
    let changed;
    try { changed = history.merge(channel, messages); }
    catch (err) {
      logEvent('history-sync-failed', { code: errorCode(err) }, 'warn');
      return false;
    }
    if (changed.length) notify(channel, changed, recheck);
    return true;
  }
  function request(channel, offset, reverse = false, wanted, recheck) {
    const token = randomUUID();
    pending.set(channel, { token, offset, wanted, recheck, until: Date.now() + 30000 });
    send(wanted ? { op: 'fetch', channel, token, ids: [...wanted.keys()] }
      : { op: 'list', channel, token, offset, reverse });
  }
  function legacySend(kind, channel, fields) {
    send({ type: 'broadcast', kind, id: makeId(selfId), src: selfId, channel, ts: Date.now(), ttl: TTL_DEFAULT, path: [], ...fields });
  }
  function begin(channel, reverse) {
    if (!legacy) return request(channel, 0, reverse);
    const ids = [];
    let size = 1024;
    for (const { id } of history.list(channel, -500).reverse()) {
      if (validId(id) && (size += bytes(id) + 1) <= BYTES) ids.push(id);
    }
    pending.set(channel, { until: Date.now() + 10000 });
    legacySend('history-sync-request', channel, { ids });
  }
  function legacyReceive(m) {
    const { channel } = m;
    if (isValidHistorySyncRequestBroadcast(m) && m.ids.length <= 500 && m.ids.every(validId)) {
      const known = new Set(m.ids), messages = [];
      let size = 1024;
      for (const row of history.list(channel, -500).reverse()) {
        if (row.recalled || known.has(row.id)) continue;
        const value = item(row, channel, verify);
        if (value && (size += bytes(value) + 1) <= BYTES) messages.push(value);
      }
      legacySend('history-sync-reply', channel, { messages: messages.reverse() });
    } else if (isValidHistorySyncReplyBroadcast(m) && m.messages.length <= 500 && pending.get(channel)?.until > Date.now()) {
      cancel(channel);
      commit(channel, m.messages.filter(r => r && !r.recalled).map(r => item(r, channel, verify)).filter(Boolean));
    }
  }
  function receive(m) {
    const { channel, token, op } = m;
    if (closed || !isValidChannel(channel) || bytes(m) > BYTES) return;
    if (legacy) return legacyReceive(m);
    if (typeof token !== 'string' || token.length !== 36) return;
    if (op === 'list') {
      if (!Number.isSafeInteger(m.offset) || m.offset < 0) return;
      const rows = history.list(channel, m.offset, m.offset + LIMIT + 1), entries = [];
      let count = 0, size = 1024;
      // Budget the actual response too, including escaping and UTF-8 expansion.
      while (count < rows.length && count < LIMIT) {
        const value = item(rows[count], channel, verify);
        if (value) {
          const n = bytes(value) + 1;
          if (size + n > BYTES && entries.length) break;
          if (size + n <= BYTES) {
            const authors = value.recalled ? recallCandidates(value).map(({ clientId, pub }) => ({ clientId, pub })) : undefined;
            entries.push({ id: value.id, recalled: !!value.recalled, clientId: value.clientId, pub: value.pub, authors });
            size += n;
          }
        }
        count++;
      }
      if (m.reverse === true && !m.offset && waiting.size < MAX_ACTIVE && !waiting.has(channel) && !pending.has(channel)) start(channel);
      send({ op: 'manifest', token, channel, entries, next: count < rows.length ? m.offset + count : null });
      return;
    }
    if (op === 'fetch') {
      if (!Array.isArray(m.ids) || !m.ids.length || m.ids.length > LIMIT || !m.ids.every(validId)) return;
      const ids = new Set(m.ids), messages = [];
      let size = 1024;
      for (const row of history.select(channel, ids).values()) {
        const value = item(row, channel, verify);
        if (!value || (size += bytes(value) + 1) > BYTES) return;
        messages.push(value);
      }
      return send({ op: 'page', token, channel, messages });
    }
    const p = pending.get(channel);
    if (!p || token !== p.token || p.until <= Date.now()) return;
    let next = p.offset;
    if (!p.wanted && op === 'manifest') {
      next = m.next;
      if (!Array.isArray(m.entries) || m.entries.length > LIMIT || (next !== null &&
          (!Number.isSafeInteger(next) || next <= p.offset || next > p.offset + LIMIT))) return;
      const local = history.select(channel, new Set(m.entries.map(e => e?.id))), wanted = new Map();
      let recheck;
      for (const e of m.entries) {
        if (!validId(e?.id) || typeof e.recalled !== 'boolean') return;
        const old = local.get(e.id);
        if (e.recalled && (!Array.isArray(e.authors) || !e.authors.length || e.authors.length > MAX_RECALL_PROOFS ||
            e.authors.some(a => !validId(a?.clientId) || !validId(a.pub)))) return;
        if (!old) wanted.set(e.id, e.recalled);
        else if (old.recalled && old.text === undefined && !old.fileId) {
          const proofs = recallCandidates(old);
          const unknown = author => !proofs.some(r => matchesAuthor(r, author));
          // A matching manifest alone cannot turn a candidate into an authored row.
          if (!e.recalled) recheck = true;
          if (!e.recalled || (proofs.length < MAX_RECALL_PROOFS && e.authors.some(unknown))) wanted.set(e.id, e.recalled);
        } else if (!old.recalled && e.recalled && e.authors.some(a => matchesAuthor(old, a))) wanted.set(e.id, true);
      }
      if (wanted.size) return request(channel, next, false, wanted, recheck);
    } else if (p.wanted && op === 'page') {
      if (!Array.isArray(m.messages) || m.messages.length !== p.wanted.size) return;
      const values = m.messages.map(r => item(r, channel, verify));
      if (values.some(v => !v || p.wanted.get(v.id) !== !!v.recalled) || new Set(values.map(v => v.id)).size !== values.length) return;
      if (!commit(channel, values, p.recheck)) return cancel(channel);
    } else return;
    if (next === null) cancel(channel);
    else request(channel, next);
  }
  return { start, receive, cancel, close };
}
