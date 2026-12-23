const byId = id => document.getElementById(id);
const panel = byId('dmPanel');
const status = byId('dmStatus');
const action = byId('dmAction');
const password = byId('dmPassword');
const repeat = byId('dmRepeat');
const key = byId('dmKey');
const masterKey = byId('dmMaster');
const publicKey = /^[A-Za-z0-9+/]{43}$/;
const slot = 'lan-dm-device-v1';
let record, release, pending;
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
  key.textContent = release ? record.key : '';
  masterKey.textContent = release ? record.master : '';
  byId('dmKeys').hidden = !release;
}

async function signingIdentity(machine, info, pub) {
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
  return master;
}

function lock() {
  generation++;
  password.value = repeat.value = '';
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
      const info = existing || { user: crypto.randomUUID(), device: crypto.randomUUID() };
      const machine = await sdk.OlmMachine.initialize(new sdk.UserId(`@${info.user}:lan.invalid`),
        new sdk.DeviceId(info.device), `${slot}-${info.device}`, pass);
      pass = '';
      try {
        if (generation !== attempt || !panel.open) return;
        const pub = machine.identityKeys.ed25519.toBase64();
        if (localStorage.getItem(slot) !== expected || (existing && pub !== existing.key)) throw Error('device mismatch');
        const master = await signingIdentity(machine, info, pub);
        if (generation !== attempt || !panel.open) return;
        if (!master || localStorage.getItem(slot) !== expected) return render('签名身份不匹配或密钥不完整，已停止解锁。');
        const bound = { ...info, key: pub, master };
        if (!info.master) localStorage.setItem(slot, JSON.stringify(bound));
        record = bound;
        // Keep the exclusive lock for the entire SDK session, not just initialization.
        await new Promise(resolve => {
          release = resolve;
          pending = null;
          render();
        });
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
