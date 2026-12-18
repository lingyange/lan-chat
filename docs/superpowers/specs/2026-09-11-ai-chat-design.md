# @ai 对话式 AI 功能设计（AI Chat via @ai trigger）

## 背景与目标

在现有 LAN P2P 聊天上，让用户能在频道里以 `@ai ...` 前缀触发一个简单 AI 助手，实现两类能力：
- **总结今天新闻**：按 `feed` 网关在当前频道已抓取的 `feed-news` 条目，让 AI 生成当天新闻摘要。
- **回答简单提问**：对普通问题给出回答。

**触发方式**：聊天输入以 `@ai `（大小写不敏感）开头。

**核心定位**：复用现有「网关节点」模型与「频道广播 + 丰富去重」的投递体系，不引入中心服务器。只有配置了 `ai.gateway` 的节点真正调用外部 AI API；其余节点离线也能收到 AI 回复。

## 已确认的关键决策（澄清所得）

1. **AI 后端**：OpenAI 兼容 `chat/completions` API（`baseUrl + model + apiKey`），key 走环境变量，绝不写入 git。
2. **新闻来源**：复用现有 feed 网关在当前频道已抓取的 `feed-news`（标题 + 摘要），不新引入独立抓取。
3. **回复形式**：独立 `🤖 AI` 身份气泡投递回发生对话的频道，非普通用户消息。
4. **调用方**：网关节点模型——仅 `ai.gateway=true` 的节点调 API，其余节点仅转发。
5. **总结触发**：智能判断——消息含「总结/新闻/汇总」等词时自动附上当前频道最近的 `feed-news` 作为上下文，否则普通问答。
6. **回复方式**：非流式，等完整回复后一条 `ai-reply` 广播；实现简单、P2P 广播无分片状态。

## 架构与组件

```
浏览器A(提问方) --WS--> node(网关者 G)                     浏览器B(频道内) --WS--> node(接收者 R)
        |  chat-at-ai(广播)                                       ^
        |                                                            |  forwardToBrowser(ai-reply)
        v                                                            |
 relay(G) onChatAtAi: 判网关 -> (可选)取频道 feed-news 缓冲       nodeR relay.incoming(ai-reply)->forwardToBrowser
        |  组装 prompt -> POST /chat/completions
        |  ai-reply(广播, 带 reqId) ────────────────────────────────┘
        └───────────────────────────────────────────────────────────
```

- **网关节点 G**：`cfg.ai.gateway=true`；维护每个频道的近期 `feed-news` 环形缓冲；收到 `chat-at-ai` 后调 API 并广播 `ai-reply`。
- **普通节点 R**：仅透传转发（走 relay 通用广播 + `forwardToBrowser`），不联网也能转发；但不回 AI。
- **浏览器**：`send()` 识别 `@ai` 前缀改发 `chat-at-ai`；收到 `ai-reply` 渲染为 `🤖 AI` 蓝色气泡。

## 具体设计

### 1. 协议帧（新增 2 类 `kind`，type 均为 `broadcast`）

| kind | 方向 | 载荷字段 |
|---|---|---|
| `chat-at-ai` | 浏览器→频道 | `channel, text`（`@ai` 去掉后的 prompt，非空≤MAX_TEXT）, `src`(clientId), `nick`(提问者昵称), `reqId`(唯一关联ID) |
| `ai-reply` | 网关→频道 | `channel, text`(答案，非空≤MAX_TEXT), `prompt`(原始提问,作UI关联展示), `reqId`(回显关联), `nick`=固定"AI" |

- 全部复用 `type:"broadcast"`，走现有 relay 通用广播（防环/TTL/邻居转发/游标去重/频道过滤）。
- `src` 用浏览器 `clientId`（与 chat 一致）；`reqId` 由提问方生成，`ai-reply` 回显以便前端关联（首版不强依赖定位高亮）。
- `message.js` 新增校验：
  - `isValidChatAtAiBroadcast(m)`：`kind==='chat-at-ai'` 且 type=broadcast；`channel` 合法；`text` 非空字符串且长度 ≤ MAX_TEXT；`reqId` 非空字符串；`src`/`nick` 为字符串（允许空 nick）。
  - `isValidAiReplyBroadcast(m)`：`kind==='ai-reply'` 且 type=broadcast；`channel` 合法；`text` 非空 ≤ MAX_TEXT；`reqId` 非空字符串；`prompt` 为字符串（可为空）。
- `relay.js`：给 `chat-at-ai` → `onChatAtAi`、`ai-reply` → `onAiReply` 各加一个**显式分支**（仿 `feed-news` 的 `onFeedForwarded`，relay.js:161-162）。**不要**让其落入 `forwardToBrowser` 兜底——那会把它改写成 `{type:"chat"}`历史帧（node.js:690-691），导致 AI 回复被当成普通聊天。`chat-at-ai` 在非网关节点**不投递浏览器**（只透传邻居，交给网关收敛）；`ai-reply` 由 `onAiReply` 在 `node.js` 里把 `{type:'ai-reply', ...}` 发给本频道所有浏览器端。

### 2. 线程 / 内存模型（node.js，仿 feedGateway）

- 节点级：`aiFeedBuf: Map<channel, Array<{title, desc, ts}>>` 环形缓冲（上限如 30 条/频道），由 feed-news 网关广播时同步填充（在 onFeedForwarded 处顺便记录）。
- 限流：`Map<channel, timestamp>` 最近一次该频道的 AI 请求时间；同一频道距上次请求 < 阈值（如 3s）则丢弃新请求，避免恶意刷爆 API。

### 3. 网关调用（node.js，新增 handler `onChatAtAi`）

仅在 `cfg.ai && cfg.ai.gateway` 的节点处理：

1. 解析 `baseUrl / model / apiKey`：优先环境变量 `AI_BASE_URL`/`AI_MODEL`/`AI_API_KEY`，其次 `cfg.ai.*`。缺 `apiKey` 或 `baseUrl` → 记录告警，不回复（或回一条 `ai-reply` 说明未配置）。
2. 智能附新闻：若 `text` 匹配 `/总结|新闻|汇总|摘要|新闻里|今天/`（可按需扩展），从 `aiFeedBuf.get(channel)` 取近期 items，拼成新闻上下文块；否则忽略。
3. 组装 prompt：
   - `system`: `cfg.ai.systemPrompt` 或默认「你是局域网聊天室里的简洁中文 AI 助手，基于频道内最近新闻回答问题。没有新闻可说就直接回答。」
   - `user`: 新闻上下文（若有）+ 用户 `text`。
4. 用 `undici`（已有依赖）非流式 POST `${baseUrl}/chat/completions`，body `{model, messages:[...], temperature:0.7}`，读 `choices[0].message.content`，截断到 MAX_TEXT。
5. 校验成功 → 构造 `ai-reply` 帧 `{type:'broadcast', kind:'ai-reply', channel, text, prompt, reqId, id:makeId(self.id), src:self.id, nick:'AI', ts, ttl:TTL_DEFAULT, path:[]}` → `relay.incoming(frame)`。
6. 失败/超时（try/catch + 超时 Promise.race）：生成一条简短 `ai-reply`（`text` 如「（AI 暂时无法回复：<原因>）」）仍广播，至少让提问方有反馈。

### 4. 浏览器端（client.js + style.css + index.html）

- **触发**：`send()` 里先判断 `text` 是否以 `@ai ` / `@AI `（或精确 `@ai`）开头：
  - 是 → 走 `sendAtAi(prompt)`：`ws.send({type:'broadcast', kind:'chat-at-ai', channel, text:prompt, src:myClientId, nick, reqId, ts, ttl:6, path:[]})`；**不**渲染成本地消息、不入普通历史（避免刷屏，只有 AI 回复出现）。若未连接且不在离线缓冲，toast「AI 请求未发送（未连接）」。
  - 否 → 原有 `chat` 逻辑不变。
- **渲染**：新增 `renderAiReply(m)`：气泡类 `msg ai`，昵称 `🤖 AI`，独立配色（style.css 新增 `.ai` 规则）；带疑似正在处理标记可省略（非流式，回复到达即完整显示）。归入未读计数，命中 `_channel` 过滤。
- **恢复/刷新**：本频道最近 `ai-reply` 随离线 store 的历史记录重现（仿 feed-news 的 noteFeed 记录机制，`chat-at-ai` 不入历史、`ai-reply` 入历史以便回看）。

### 5. 配置与文档

- `config/nodes.json` 加 `"ai": { "gateway": true }` 示例（**不含 key**）；README 说明如何用 `AI_API_KEY`/`AI_BASE_URL`/`AI_MODEL` 环境变量启用，以及为何 key 不进 git。
- 跟随既有 `make-share.command` 分享机制，无需新流程。

### 6. 错误处理与边界

- **无网关 / 未配置 key**：`@ai` 发送后不出回复；提问方本地 toast 提示「AI 网关未开启或未配置」。
- **频道无新闻**：即使请求含「总结新闻」，context 为空 → prompt 明确告诉 AI「当前频道暂无新闻」，让 AI 如实回答。
- **API 失败/超时**：网关 try/catch 后广播一条 `ai-reply` 说明失败。
- **限流**：同频道 <3s 内重复请求丢弃（可选）。
- **非法帧**：`chat-at-ai`/`ai-reply` 不通过校验即拒（沿用其余 kind 风格）。

### 7. 测试

- `message.test.js`：`chat-at-ai` / `ai-reply` 校验（合法/非法边界：空 text、超长、缺 channel、缺 reqId）。
- `node.integration.test.js`（mock AI 源，不依赖外网）：
  - 浏览器 A 发 `@ai 今天新闻有哪些？` → 网关(mock POST 返回固定回复) → 浏览器 B（同频道）收到 `ai-reply`，text 为 mock 回复。
  - 含「总结」词 → payload 里带上频道历史 feed-news 上下文（断言请求 body 含新闻标题）。
  - 无网关节点 → 发送后无 `ai-reply`。
- `node.test.js`：`onChatAtAi` 单元——限流、取 `aiFeedBuf`、未配置告警。

## 依赖与影响范围

- `src/message.js`：新增 2 校验器。
- `src/relay.js`：新增 `chat-at-ai` → `onChatAtAi`、`ai-reply` → `onAiReply` 两个显式分发分支（不让其落入 forwardToBrowser 改写为 chat）。
- `src/node.js`：`onChatAtAi` handler、`aiFeedBuf` 环形缓冲（在 feed-news 记录处填充）、`ai-gateway` 调用函数、限流表。
- 前端（client.js / style.css / index.html）：`@ai` 触发 + `🤖 AI` 气泡渲染 + 历史恢复。
- 测试：上述。

## 实施路径（依赖渐进，单向为轴）

1. **帧 + 校验**：message/relay 支持 `chat-at-ai`/`ai-reply` 校验与广播（先无真实调用，可用占位回包验证链路）。
2. **网关调用 + 新闻上下文**：`onChatAtAi` → mock/真实 API → `ai-reply` 广播；含「总结」词附 `aiFeedBuf` 上下文。
3. **前端触发 + 渲染**：`@ai` 识别、`🤖 AI` 气泡、历史恢复。

## 明确不做（Out of scope）

- 不做流式逐字输出（非流式完整回复）。
- 不做 AI 记忆/多轮上下文（每次独立调用，仅带当前频道新闻）。
- 不做多网关协同/负载均衡。
- 不做鉴权/配额计价；key 一律走环境变量。
- 不改 `/file` 与 `type:file` 契约；不引入 chat 主链路之外的新协议体系。