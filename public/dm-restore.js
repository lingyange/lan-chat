import { signDirectory, verifyDirectory } from './dm-directory.js';

const day = 86400000;

// Called only inside the unlocked primary's directory session. The old directory
// may also have expired; neither envelope is ever re-published by recovery.
export async function restoreDirectory(machine, record, response) {
  if (record.secondary || record.sync !== true || response.status !== 404 ||
      response.headers.get('DM-Directory-Create') !== 'if-none-match' || await response.text() !== '') {
    throw Error('directory recovery unavailable');
  }
  const id = `@${record.user}:lan.invalid`;
  const device = record.device;
  const keys = machine.identityKeys;
  if (machine.userId.toString() !== id || machine.deviceId.toString() !== device ||
      keys.ed25519.toBase64() !== record.key) throw Error('device mismatch');
  const [old, pending] = await Promise.all([record.directory, record.pendingDirectory].map(async envelope => {
    const value = await verifyDirectory(envelope, id);
    const own = value.snapshot.device_keys[id][device];
    if (value.master !== record.master || own.user_id !== id || own.device_id !== device ||
        own.keys[`ed25519:${device}`] !== record.key || own.keys[`curve25519:${device}`] !== keys.curve25519.toBase64() ||
        !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0 || value.expiresAt > Date.now()) {
      throw Error('invalid recovery directory');
    }
    return value;
  }));
  if (old.revision !== record.revision || pending.revision <= old.revision ||
      pending.expiresAt < old.expiresAt || !Number.isSafeInteger(pending.revision + 1)) {
    throw Error('invalid recovery revision');
  }
  const devices = new Set([...Object.keys(old.snapshot.device_keys[id]), ...Object.keys(pending.snapshot.device_keys[id])]);
  devices.delete(device);
  return {
    victims: [...devices],
    async sign() {
      const now = Date.now();
      if (now < pending.expiresAt) throw Error('directory not expired');
      const snapshot = { ...old.snapshot, device_keys: { [id]: { [device]: old.snapshot.device_keys[id][device] } } };
      return signDirectory(machine, Math.max(now, pending.revision + 1), now + day, snapshot);
    },
  };
}
