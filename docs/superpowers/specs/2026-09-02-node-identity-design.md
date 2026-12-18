# 节点身份签名 / 指纹 + 陌生节点免责声明 设计规格

**日期：** 2026-09-02
**项目：** lan-p2p-chat（局域网分布式 P2P 聊天室）

## 背景与动机

当前局域网里所有节点通过配置 peers 或 UDP 组播自动发现相互连接，但**没有任何身份可信度**：任何节点可以伪装任意 `id` 或昵称，用户无法区分「这个节点我认识」与「那个节点今天才第一次出现」。这让用户难以判断共享敏感信息的风险。

本需求以最低成本引入「**可辨认的身份指纹 + 陌生节点免责声明**」，让用户一眼看出当前会话里有哪些身份，并为「首次遇到陌生身份」提供警告。

### 明确范围（方向 A，用户已确认）
- **只做节点级身份签名 / 指纹展示 + 陌生节点免责横幅**。
- **不做**逐条消息签名、**不做**「标记为信任」的持久化 UI、**不做**身份背书/信任网络。

## 目标与非目标

### 目标
1. 每个p2p节点有一个长期稳定的 Ed25519 公私钥对（首次启动生成并持久化）。
2. 节点向其邻居广播自身身份（公钥 + 指纹 + 昵称 + 主机名），并附带 Ed25519 签名以证明「公钥 = 该节点」。
3. 每个节点校验收到的身份签名，拒绝伪造帧。
4. 前端在对方昵称旁展示短指纹（可视、可辨认）。
5. 当首次遇到本地未知身份的节点时，前端顶部弹出免责横幅（每遇到一个陌生 nodeId 弹一次，本会话内）。

### 非目标
- 不逐条签名 chat / file / read 等业务帧。
- 不提供「永久信任某指纹」的按钮或持久化配置。
- 不引入新 npm 依赖（用 node:crypto 内建 Ed25519）。
- 不改动 node↔node 链路加密（crypto.js AES-GCM 现状保留）。

## 架构与数据流

### 新增 `src/identity.js`
`createIdentity({ dataDir, nodeId })` —— 唯一负责密钥对 / 指纹 / 签名 / 校验。

```js
// 返回：
{
  nodeId,             // 节点 id（self.id）
  pubkey: <Buffer>,   // Ed25519 公钥
  privKey: <Buffer>,  // Ed25519 私钥（不持久化明文到浏览端，仅本进程）
  getPubHex(): string,          // base64 公钥
  sign(payload): string,        // 对序列化字符串做 Ed25519 签名，base64
  verify(pubkeyB64, payload, sigB64): boolean, // 校验（payload 为显式传的字符串）
  get fingerprint(): string,     // 公钥指纹短码，如 "a1b2c3d4e5f6"
  advertise(): object,           // 生成带签名的 ident 帧内容
}

storage:
  path = join(dataDir, 'keys', nodeId + '.json')
  首次: 生成 keyPair('ed25519')，写 { pubkey, privkey }
  之后: 读 { pubkey, privkey }（复用）
```

**指纹格式**：取公钥的 SHA-256，前 16 hex 每 4 位一个空格：`"ab12 cd34 ef56 7890"`。

### 新增控制帧 `kind: "ident"`（复用 count/rename/presence 同族）
```
{
  type: "broadcast",
  kind: "ident",
  id,                  // makeId(nodeId) 动态 id（dedup 用）
  src: nodeId,          // 分发与缓存键
  nick,                // 节点昵称（CLI 或默认）
  host: nodeId,        // 节点 id（即 self.id）
  pub: pubkeyB64,       // base64 公钥
  fp: "ab12 cd34 ef56 7890",  // 指纹短码（冗余提供给签名覆盖外的前端可读）
  ts,                   // 整数
  ttl,                  // 正整数（通常 TTL_DEFAULT）
  path: [],
  sig: base64(Ed25519签名)，对应 `{src}|{pub}` 拼接串
}
```

> **签名契约（关键）**：签名的输入是稳定内容 `\`${src}|${pub}\``（src 与 pub 均为持久 identity 的一部分，跨重播不变）。帧的动态字段 `id`/`ts`/`ttl`/`path` **不参与签名**，允许每次重播变化（relay 用 `id` 去重、周期广播用新 `id` 透传），签名在整生命周期保持有效，无需重签。
> **`pub` 用 base64 公钥原文；收到方用帧内 `pub` 对 `\`${src}|${pub}\`` 验签**，验证「该 pubkey 确实由自称 src 的节点持有」。

### 中继与分发
- **message.js** 新增 `isValidIdentBroadcast(m)`：type/kind/id/src/pub/指纹 字段非空、`sig` 非空、ts/ttl 整数合法、path 非空数组。
- **node.js**
  - 启动时 `const identity = createIdentity({ dataDir, nodeId: self.id })`。
  - 组建一对 `identTable = Map<nodeId, {fp, nick, ts}>` 缓存已确认合法身份的邻居；`denounceFp` 不必持久化。
  - 启动时与收到身份更新时向**邻居**广播 `relay.incoming(identity.identFrame())`（放在 count/presence 相同定时槽，`ident` 每 2s 随 count broadcast 一次即可）。
  - 在 relay `onIdent(m)` 分支：`identity.verify(m.pub, ...)`（用帧内 pub 验签）→ 缓存 `identTable.set(m.src, {...})` → 向所有 browserSockets 推统一浏览器帧 `{ type: "ident", nodeId: m.src, nick, fp, known }`，其中 `known` = 该 nodeId 是否本节点此前已见过（`identTable` 新键 → false）。前端据此：显示指纹 + 当 `known === false` 时弹免责横幅。
- 浏览器端收到 `ident` 摘要后把指纹写到昵称行。

### 浏览器端暴露（index.html / client.js）
- 新增 `#identityBar`（固定顶部横条，默认隐藏）：当收到「陌生节点」事件时显示「⚠️ 当前会话包含未知身份的节点，谨慎共享敏感信息」，点击「知道了」本会话隐藏。
- 新增名单元素：在既有 `#users` "伙伴" 内联展示 `昵称`、并把已识别指纹追加为 `🆔 短码` 用小字 / `title` 悬停展示完整指纹。**不替换现有 `users` 帧逻辑**，只是叠加展示。

### 数据流完整链路（一句话）
节点启动/收到邻居 → 广播 ident（带签名）→ 邻居 `onIdent` 验签存表 → 向本地浏览器推 `ident` 摘要 → 前端把 `昵称+指纹` 显示 + 陌生时弹免责横幅。

## 边界与安全

1. **签名校验为第一道门**：收到 ident 帧若用帧内 `pub` 对 `\`${src}|${pub}\`` 验签失败 → 直接丢弃，不缓存、不推 browser、不弹陌生提示（防伪造塞陌生横幅）。
2. `path` 需非空（复用既有校验器约定）但路径/`id`/`ttl` 均不参与签名；签名内容（`\`${src}|${pub}\``）稳定，重播时不变。
3. **只弹一次**：`identTable` 已存在该 nodeId → 视为已知，不重复弹免责横幅；本会话内叠加去重。
4. 指纹取 SHA-256 前 16 hex，自带 64bit 碰撞防御；即便碰撞也只是显示问题，不影响验签安全性。
5. 密钥文件 `data/keys/<id>.json` 权限 `0o600`（可 mkdirSync dir）。
6. 浏览器端只收指纹/昵称，**绝不**收发私钥；浏览器不直接验签（链路上 node 已验）。

## 边界 / 例外

- 节点重启：identity 从 `data/keys` 复用同一密钥对，指纹不变，故「熟客」连续重启见面仍不被当陌生。
- 多个浏览器连同一节点：节点级 ident 广播针对 nodeId 身份，与浏览器数无关。
- `ident` 帧未启用时（旧节点不发）：前端维持现状，不显示指纹、不弹横幅（优雅降级）。
- 陌生人也可先在 presence 里出现昵称：免责横幅只在「有 ident 且陌生」才弹；只收到昵称而无指纹的不弹（无法归属身份）。

## 测试计划

- `src/identity.test.js`（纯单元，TDD）：
  - 生成同一 pubkey 两次 → 指纹一致；格式 `x{4}Y{4}_{4}_{4}`。
  - `sign`/`verify` 往返通过；篡改 payload → verify 失败；错误签 → 失败。
  - 时序：未创建密钥时读 data/keys 不抛错、自动生成。
- `src/node.integration.test.js` 追加：
  - A、B 双节点连接后，A 广播 ident → B 节点 `identTable` 含 A 的 fp；浏览器收到 `type:'ident'` 且 nodeId/fp 非空。
  - 篡改某帧 pub（换一个公钥但保留原 sig）→ onIdent 验签失败，该帧被丢弃：不缓存 `identTable`、不推 `type:'ident'` 给浏览器（断言无任何 `ident` 浏览器帧）。

## 验收标准

- `npm test` 新增用例全绿（原 54 + 新增若干）。
- 双节点互联：B 的浏览器昵称行显示 A 的指纹短码；首次相见弹一次免责横幅。
- 篡改签名帧被丢弃，不污染指纹缓存、不误弹横幅。
- 改变不破坏现有 chat/file/read/在线/收藏等功能（npm test 既有 54 全绿）。

## 非（打磨清单）
- 不做逐条消息签名。
- 不做持久化信任 / unforget。
- 不做基于指纹的拒绝/白名单。