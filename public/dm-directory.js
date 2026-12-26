const type = 'lan.dm.directory.v1';
const bytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));

function masterKey(id, snapshot) {
  const master = snapshot.master_keys[id];
  const keys = Object.values(master.keys);
  const key = keys[0];
  if (master.user_id !== id || keys.length !== 1 || typeof key !== 'string' ||
      !/^[A-Za-z0-9+/]{43}$/.test(key) || master.keys[`ed25519:${key}`] !== key) {
    throw Error('invalid directory master');
  }
  return key;
}

export async function signDirectory(machine, revision, expiresAt, snapshot) {
  const id = machine.userId.toString();
  const master = masterKey(id, snapshot);
  const payload = JSON.stringify({ type, id, revision, expiresAt, snapshot });
  const signatures = await machine.sign(payload);
  try {
    const signature = JSON.parse(signatures.asJSON())[id]?.[`ed25519:${master}`];
    if (!signature) throw Error('missing master signature');
    return { payload, signature };
  } finally { signatures.free(); }
}

export async function verifyDirectory({ payload, signature }, expectedId) {
  if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}$/.test(signature)) {
    throw Error('invalid directory signature');
  }
  const message = JSON.parse(payload);
  const { id, revision, expiresAt, snapshot } = message;
  if (typeof id !== 'string' || (expectedId !== undefined && id !== expectedId)) throw Error('invalid directory signature');
  const master = masterKey(id, snapshot);
  const key = await crypto.subtle.importKey('raw', bytes(master), 'Ed25519', false, ['verify']);
  if (message.type !== type ||
      !await crypto.subtle.verify('Ed25519', key, bytes(signature), new TextEncoder().encode(payload))) {
    throw Error('invalid directory signature');
  }
  if (!Number.isSafeInteger(revision) || revision < 1) throw Error('invalid revision');
  return { id, master, revision, expiresAt, snapshot };
}

// Signature validity alone does not establish contact trust.
export async function checkDirectory(db, id, envelope, initialPin, clock = Date.now, replace = false) {
  const { master, revision, expiresAt, snapshot } = await verifyDirectory(envelope, id);
  const canonical = JSON.stringify({ snapshot, expiresAt }, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
  return new Promise((resolve, reject) => {
    const tx = db.transaction('contacts', 'readwrite');
    const store = tx.objectStore('contacts');
    const get = store.get(id);
    let reason;
    get.onsuccess = () => {
      const last = get.result;
      const pin = last ? last.pin : initialPin;
      const now = clock();
      if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(now) || now >= expiresAt) reason = 'expired directory';
      else if (!pin) reason = 'verification required';
      else if (!last && master !== pin) reason = 'wrong pin';
      else if (last?.retired?.includes(master)) reason = 'retired identity';
      else if (last?.blocked && replace && initialPin === master && master !== pin) {
        store.put({ pin: master, revision, canonical, retired: [...(last.retired ?? []), pin] }, id);
      } else if (master !== pin) {
        reason = 'identity mismatch';
        if (last && !last.blocked) store.put({ ...last, blocked: true }, id);
      } else if (last && revision < last.revision) reason = 'stale directory';
      else if (last && revision === last.revision && canonical !== last.canonical) reason = 'directory conflict';
      else if (initialPin && initialPin !== master) reason = 'wrong pin';
      else if (last?.blocked && !(replace && initialPin === master)) reason = 'verification required';
      else if (!last || last.blocked || revision > last.revision) store.put({ pin, revision, canonical, retired: last?.retired ?? [] }, id);
    };
    tx.onabort = () => reject(tx.error ?? Error('trust transaction aborted'));
    tx.oncomplete = () => reason ? reject(Error(reason)) : resolve({ pin: master, snapshot, revision, expiresAt });
  });
}
