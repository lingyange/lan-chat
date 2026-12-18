# 频道口令带外门控 · 设计文档

> 日期：2026-09-04 · 分支：feat/autojoin-config-bootstrap（未提交）
> 前置：本地静态加密（`STORAGE_PASSPHRASE` / 每频道 HKDF 子钥）已完成、未提交。

## 目标

用户期望：`general` 公开；其余频道只有**持有口令**的人能查看本地解密后的聊天记录；口令每日轮换、本地记录随之重加密。

## 为什么直接「在 general 广播密钥」不可信（评估结论）

- 密钥经开放明文频道广播 → 全网可见 → 密钥对网络内任何人都不保密。
- 三选一密钥仍是公开字符串，频道间无隔离。
- 轮换到一个公开密钥，重加密后依旧人人可读。

=> 修订：密钥**带外（out-of-band）分发**，永不走 `general` / 任何网络频道。

## 修订方案

1. **每频道独立「频道口令」**：由建频道者设定，通过截图 / 口述等带外方式告知想加入的人。**绝不广播**。
2. **频道静态密钥** = `PBKDF2(口令, salt="频道名")`（浏览器走 WebCrypto）。知道该频道口令的人才能解密该频道本地记录；**其它频道密钥独立**，互不泄露。
3. **密钥仅内存持有**：口令与本频道派生密钥只在内存，不落盘、不随协议帧传输。刷新 / 重启需重输。
4. **加入 = 本地解密门控**：进入某个有密文的频道时，浏览器提示输入口令；输入正确才能解密查看。没有「加入广播帧」。
5. **轮换**：频道可更换口令。密文记录带 `keyId` 版本前缀；轮换后用新口令派生新 key 重加密当前记录，**旧 keyId 记录在会话内存中仍可读**（keychain），既支持每日轮换又不丢访问。旧口令派生钥不落盘，仅运行期按需派生。
6. `general` 及普通公开频道行为不变；仍保留传输层 node↔node AES-GCM 与本地 `STORAGE_PASSPHRASE` 主密钥体系（主钥用于未设频道口令的非 general 频道）。

## 数据格式变化（仅保护频道）

`src/history.js` 的 v1 格式频道条目由 `{ iv,authTag,data }` 扩展为 `{ v:1, kId:<number>, v:{ iv,authTag,data } }`：
- `kId` 标识所用密钥版本（轮换 +1），用于读回旧历史。
- 解密用 `encryption.getKey(channel)`，其返回 `{key, keyId}`；`keyId` 不匹配的旧条目在 keychain 可查时用旧钥解密。

浏览器 `public/db.js` 的 IndexedDB 记录：保护频道在 `enc` 上扩展 `kId` 版本字段，`getAll` 用该频道密钥解密、`encryptRecord` 用该频道口令派生钥加密；未解锁频道保留密文、不泄露明文。

## 组成

- `src/crypto.js`：`deriveChannelKeyFromPassphrase(pass, channel)`。
- `src/channelLock.js`（新）：每频道 keychain `{channel→{keyId,key}}`；`setPassphrase/ getKey(key)`，rotation 递增 `keyId`。
- `src/history.js`：保护频道以 `{kId, enc}` 形态读写；`channelLock` 提供密钥。
- `src/node.js`：接入 `channelLock`，口令仅内存；`--chpass <channel>:<pass>` / `CHANNEL_PASS_<channel>` 环境变量。
- `public/db.js` + `public/client.js`：建频道口令 / 切频道解锁提示，按频道口令钥加密 IndexedDB。
- 测试：`crypto.test.js`、`channelLock.test.js`、`history.test.js` 新保护用例；`npm test` 全绿。
- README：带外分发、永不上广播、本地解密门禁、轮换说明。

## 安全说明与边界

- 该模型提供：**同主机/同盘偷窥防护 + 频道间隔离**。口令正确性决定可读性。
- **不提供**：对抗能嗅探全网的对手（口令若走网络即失效）、对不当分发的防护。口令一旦被口头/截图泄露即失去保护，属带外渠道信任范畴。
- 本地文件本身仍可能被对目标无口令的对手读取到的是密文（无明文缺口）。