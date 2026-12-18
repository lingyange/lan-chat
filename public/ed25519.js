/**
 * 内嵌轻量 Ed25519（RFC 8032）。用于 WebCrypto 不支持 Ed25519 的浏览器
 * （Safari 全版本、部分 Firefox / 旧版 Chromium）。
 * 仅依赖 WebCrypto 异步 SHA-512 与 crypto.getRandomValues。
 * 产生的密钥与签名与 Node crypto 的 Ed25519 字节级兼容（可被 src/identity.js verify 校验）。
 *
 * 接口均为 Promise：
 *   Ed25519.generate()              -> { pub: Uint8Array(32), priv: Uint8Array(64) }
 *                                        priv = seed(32B) || pub(32B)（Node “raw” 私钥布局）
 *   Ed25519.sign(priv64, msg)       -> Promise<Uint8Array(64)>
 *   Ed25519.verify(pub32, msg, sig) -> Promise<boolean>
 */
(function (global) {
  "use strict";

  const P = 2n ** 255n - 19n;
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const D = modN(-((121665n * modinv(121666n)) % P)); // d = -121665/121666 mod P
  const I = pow(2n, (P - 1n) / 4n, P);

  function toBigLE(b) { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n; }
  function fromBigLE(n, len) { const out = new Uint8Array(len); for (let i = 0; i < len; i++) { out[i] = Number(n & 0xffn); n >>= 8n; } return out; }
  function modN(a) { a %= P; return a < 0n ? a + P : a; }
  function modinv(x) { return pow(x, P - 2n, P); }
  function pow(a, e, m) { let r = 1n; a %= m; while (e > 0n) { if (e & 1n) r = (r * a) % m; a = (a * a) % m; e >>= 1n; } return r; }

  // 点: 仿射坐标直接存 x,y（z 恒为 1），加性用完整 extended 临时变量但不保留 z。
  // 简化：始终用 extended 完整 (x,y,z,t)。
  function ID() { return { x: 0n, y: 1n, z: 1n, t: 0n }; }
  function ptAdd(p, q) {
    const a = modN((p.y - p.x) * (q.y - q.x));
    const b = modN((p.y + p.x) * (q.y + q.x));
    const c = modN(2n * p.t * q.t * D);
    const d = modN(2n * p.z * q.z);
    const e = modN(b - a), f = modN(d - c), g = modN(d + c), h = modN(b + a);
    return { x: modN(e * f), y: modN(g * h), z: modN(f * g), t: modN(e * h) };
  }
  function ptMul(p, s) {
    let q = ID(), add = { x: p.x, y: p.y, z: p.z, t: p.t }, k = s;
    while (k > 0n) { if (k & 1n) q = ptAdd(q, add); add = ptAdd(add, add); k >>= 1n; }
    return q;
  }
  // 由压缩编码（32B）解码点：低 255 位 = y，最高位 = x 符号
  function ptDecode(comp) {
    const buf = comp.slice();
    const signBit = buf[31] & 0x80;
    buf[31] &= 0x7f;
    const y = toBigLE(buf);
    if (y >= P) return null;
    const yy = modN(y * y);
    let x = modN((yy - 1n) * modinv(modN(D * yy + 1n)));
    let xr = pow(x, (P + 3n) / 8n, P);
    if (modN(xr * xr - x) !== 0n) { const ci = modN(xr * I); if (modN(ci * ci - x) !== 0n) return null; xr = ci; }
    let xIsOdd = !!(xr & 1n);
    // 需要 x 的符号与 signBit 匹配：x 应取"奇偶性与 signBit 相反"的根（signBit=1 表示 x 为负，即 x 奇）
    if (xIsOdd !== (signBit === 0x80)) xr = modN(-xr);
    return { x: xr, y, z: 1n, t: modN(xr * y) };
  }
  function ptEncode(p) {
    const xi = modinv(p.z), x = modN(p.x * xi), y = modN(p.y * xi);
    const out = fromBigLE(y, 32);
    if (x & 1n) out[31] |= 0x80;
    return out;
  }
  const BASE = (() => { const y = modN(4n * modinv(5n)); const pt = ptDecode(fromBigLE(y, 32)); return pt; })();

  function sha512(arrs) {
    let total = 0; for (const a of arrs) total += a.length;
    const o = new Uint8Array(total); let i = 0;
    for (const a of arrs) { o.set(a, i); i += a.length; }
    const ab = o.buffer.slice(o.byteOffset, o.byteOffset + o.byteLength);
    return crypto.subtle.digest("SHA-512", ab).then((b) => new Uint8Array(b));
  }

  // 派生标量 a 与公钥 A = a·B；seed 需传入
  function scalarAndPub(seed) {
    return sha512([seed]).then((h) => {
      h[0] &= 248; h[31] &= 63; h[31] |= 64;
      const a = toBigLE(h.subarray(0, 32));
      const A = ptMul(BASE, a);
      return { h, a, A };
    });
  }

  global.Ed25519 = {
    generate() {
      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);
      return scalarAndPub(seed).then(({ A }) => {
        const pub = ptEncode(A);
        const priv = new Uint8Array(64);
        priv.set(seed, 0); priv.set(pub, 32);
        return { pub, priv };
      });
    },
    sign(priv64, msg) {
      const seed = priv64.subarray(0, 32);
      const msgb = msg.slice();
      return scalarAndPub(seed).then(({ h, a, A }) => {
        const prefix = h.subarray(32, 64);
        return sha512([prefix, msgb]).then((rh) => {
          const r = toBigLE(rh) % L;
          const R = ptEncode(ptMul(BASE, r));
          const pub = ptEncode(A);
          return sha512([R, pub, msgb]).then((kh) => {
            const k = toBigLE(kh) % L;
            const s = (r + k * a) % L;
            const sig = new Uint8Array(64);
            sig.set(R, 0);
            sig.set(fromBigLE(s, 32), 32);
            return sig;
          });
        });
      });
    },
    verify(pubBytes, msg, sigBytes) {
      if (!sigBytes || sigBytes.length !== 64) return Promise.resolve(false);
      const A = ptDecode(pubBytes);
      if (!A) return Promise.resolve(false);
      const R = ptDecode(sigBytes.subarray(0, 32));
      if (!R) return Promise.resolve(false);
      const s = toBigLE(sigBytes.subarray(32, 64));
      if (s >= L) return Promise.resolve(false);
      const msgb = msg.slice();
      return sha512([sigBytes.subarray(0, 32), ptEncode(A), msgb]).then((kh) => {
        const k = toBigLE(kh) % L;
        const sB = ptMul(BASE, s);
        const kA = ptMul(A, k);
        // s·B == R + k·A  =>  s·B - k·A == R；比较编码后是否相等
        const negA = { x: modN(-kA.x), y: kA.y, z: kA.z, t: modN(-kA.t) };
        const lhs = ptEncode(ptAdd(sB, negA));
        const rhs = ptEncode(R);
        if (lhs.length !== rhs.length) return false;
        for (let i = 0; i < lhs.length; i++) if (lhs[i] !== rhs[i]) return false;
        return true;
      });
    },
  };
})(typeof globalThis !== "undefined" ? globalThis : window);