import { deriveChannelKeyFromPassphrase } from "./crypto.js";

// 每频道「频道口令」keychain。密钥与派生钥 ONLY resolve自口令，仅内存持有，绝不落盘、绝不广播。
// 每个频道独立一口令；支持口令更换（rotate），密文条带 keyId 版本号以便读回旧钥可解的旧历史。
// 轮换时保留已退休旧钥（keyring）用于解密历史密文（S1：避免 rotate 后旧历史永久失密），仅内存持有。
const MAX_RETIRED_KEYS = 4; // 每频道最多保留的旧钥数量（防止 keyring 无限增长）

export function createChannelLock() {
  const chain = new Map(); // channel -> { activeId, ring: Map<keyId, Buffer> }
  const keyIdCounter = new Map(); // channel -> next keyId

  function getKeyId(channel) {
    const c = String(channel ?? "");
    const next = (keyIdCounter.get(c) ?? 1);
    keyIdCounter.set(c, next + 1);
    return next;
  }

  function entryOf(c) {
    if (!chain.has(c)) chain.set(c, { activeId: null, ring: new Map() });
    return chain.get(c);
  }

  return {
    // 设置/更新某频道口令并派生密钥（rotate 时递增 keyId，旧钥保留在 keyring 供解密历史读回）
    setPassphrase(channel, passphrase) {
      const c = String(channel ?? "");
      if (!passphrase) return false;
      const key = deriveChannelKeyFromPassphrase(passphrase, c);
      const entry = entryOf(c);
      const keyId = getKeyId(c);
      entry.ring.set(keyId, key);
      // 收紧 keyring：仅保留最近 MAX_RETIRED_KEYS 个旧钥，避免无限增长
      while (entry.ring.size > MAX_RETIRED_KEYS) {
        const oldest = [...entry.ring.keys()].sort((a, b) => a - b)[0];
        entry.ring.delete(oldest);
      }
      entry.activeId = keyId;
      return true;
    },
    // 获取某频道当前（写）密钥；无则返回 null
    getKey(channel) {
      const c = String(channel ?? "");
      const entry = chain.get(c);
      if (!entry || entry.activeId === null) return null;
      return { keyId: entry.activeId, key: entry.ring.get(entry.activeId) };
    },
    // 获取某频道全部密钥（当前 + 已退休旧钥），供历史解密按 keyId 匹配读回旧密文；无则返回 []
    getKeys(channel) {
      const c = String(channel ?? "");
      const entry = chain.get(c);
      if (!entry) return [];
      const out = [];
      for (const [kId, key] of entry.ring) out.push({ keyId: kId, key });
      // 优先把当前 active 排到最前（keyId == 新开立即用），其后按 keyId 升序作补判，减少解密尝试次数
      out.sort((a, b) => {
        const aa = a.keyId === entry.activeId ? -1 : 0;
        const ba = b.keyId === entry.activeId ? -1 : 0;
        if (aa !== ba) return aa - ba;
        return a.keyId - b.keyId;
      });
      return out;
    },
    // 是否已解锁该频道
    has(channel) {
      return chain.has(String(channel ?? "")) && chain.get(String(channel ?? "")).activeId !== null;
    },
    // 轮换：用新口令重新派生密钥（沿用 setPassphrase，旧钥自动进 keyring）
    rotate(channel, newPassphrase) {
      return this.setPassphrase(channel, newPassphrase);
    },
    // 退出某频道（丢弃内存密钥及 keyring）
    drop(channel) {
      return chain.delete(String(channel ?? ""));
    },
  };
}