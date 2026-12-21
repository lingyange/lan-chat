# 日志与外部错误回执脱敏 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 节点日志及外部服务失败的浏览器回执不暴露用户输入、配置或异常原文，同时保留安全的诊断计数与现有成功路径。

**Architecture:** 在 `src/diagnostics.js` 集中限制可记录的固定事件、错误类别和数值；节点只传静态事件名及有限枚举，不传原始字符串。失败回执使用固定文案和枚举码，TLS 错误在终端仅显示固定原因类别，内部错误仍抛出而不降级。各项隔离测试先红后绿。

**Tech Stack:** Node 24, node:test, `ws`, 项目现有 VM 浏览器夹具和隔离 Chrome。

## Global Constraints

- 遵循 `docs/superpowers/specs/2026-12-20-log-redaction-design.md`；真实聊天数据、实际网关凭据、真实配置不得读取或用于测试。
- 只用合成标记、临时目录、回环连接、模拟服务和隔离 Chrome。不引入依赖、不新增日志持久化、不改变默认 JSON 存储。
- 保留成功路径的帧类型和内容；失败仍失败，TLS 错误仍阻止启动，握手失败仍重试且不回退明文。
- 本里程碑未验收前不提交、暂存或推送；本计划中不执行 skill 模板的逐任务提交。仓库根目录现有未跟踪测试密钥目录原样保留，不读取、不纳入提交。
- 每任务先红后绿、记录命令及结果、独立复核；整体验收须明文与 `STORAGE_PASSPHRASE=test-only` 全量、`node scripts/browser-chat.mjs`、`git diff --check`。第 10 项剩余拆分、协议和 72 小时长测不在此子项勾选或发布。

## 文件边界

- Create: `src/diagnostics.js`、`src/diagnostics.test.js`：固定事件及枚举错误码白名单，有限数值字段；提供 `logEvent(event, fields = {}, level = 'log')` 和 `errorCode(err, fallback = 'unknown')`，后者只匹配固定认可的 Node/网络错误码，不记录异常消息。
- Modify: `src/node.js`、`src/node.integration.test.js`、`src/channel.isolation.test.js`：网关、AI、代理、对端 TLS 日志及浏览器失败回执。
- Modify: `src/tls.js`、`src/tls.test.js`：终端可见配置错误不包含路径、证书内容或原始异常；保持根因的固定类别供排障。
- Modify: `src/history.js`、`src/history.sync.js` 与对应测试，仅当核查到动态日志传递非枚举字符串时调整；不重构历史逻辑。
- Modify: `.superpowers/sdd/progress.md`：只记录这个子项的验收，保留第 10 项未完成状态。

### Task 1: 受限日志边界

**Files:** Create `src/diagnostics.js`, `src/diagnostics.test.js`; Modify `src/node.js` 网关、代理、AI、握手和 CLI 日志。

**Interfaces:** `logEvent(event, fields = {}, level = 'log')` 的 event 只接受静态 `node-start`、`node-start-failed`、`tls-start-failed`、`tls-peer-failed`、`ai-failed`、`feed-proxy-failed`、`feed-fetch`、`feed-http-failed`、`feed-parse-failed`、`feed-cycle`、`feed-news`、`feed-quote`、`feed-duplicate`；fields 只允许 `code`（`unknown|timeout|connection|certificate|http|parse|config`）、`status`（100–599 整数）、`bytes`/`count`/`channels`/`subscriptions`（非负安全整数）；level 只允许 `log|warn|error`。未知事件或非法字段不打印也不抛出敏感输入；`errorCode` 仅从已知 `ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT`、`ECONNREFUSED|ECONNRESET`、`ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT` 映射至三个安全类别，其余 `unknown`。

- [ ] **Step 1: 红测日志边界。** 在 `src/diagnostics.test.js` 用 `t.mock.method(console, 'warn')` 截取输出，传入包含 `CANARY_USER:SECRET@host/path` 的事件、字段和 `Error.message`；断言原文不出现、合法数字字段可见、未知事件/字段不输出；断言 `errorCode({code:'ECONNRESET',message:sentinel}) === 'connection'`、未知 code 为 `unknown`。Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/diagnostics.test.js`，预期新增模块不存在或断言失败。
- [ ] **Step 2: 实现小模块。** 用不可变 `Set` 限制事件名、错误类别和允许字段；日志格式仅为 `[event] code=<code> count=<integer>` 一类固定字段。不要 JSON 序列化传入对象，不调用外来对象的 `toString()`/`message`。
- [ ] **Step 3: 红测真实节点日志。** 在 `src/node.integration.test.js` 使用临时配置、注入 `sourceNews`、模拟 `fetch`/`ai.complete` 抛包含 canary 的错误，捕获 `console.log/warn/error`，调用网关并断言日志没有 URL、频道、订阅词、标题、股票代码、代理凭据、AI 原始错误；保持原有正常广播断言。此处只运行命中测试的 `--test-name-pattern='diagnostic redaction'`，预期红。
- [ ] **Step 4: 改节点日志并复测。** 替换 `src/node.js:1104,1151,1173-1256,1295-1341,1361-1365,1818-1820` 动态内容；失败日志仅用 `logEvent` 和 `errorCode`；`warnCode` 去重按安全类别。固定的明文使用提示可保留，但不记录节点 ID/端口或 `FEED_PROXY` 示例凭据。Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/diagnostics.test.js src/node.integration.test.js`，预期通过。

### Task 2: 浏览器失败回执不透传异常

**Files:** Modify `src/node.js`, `src/channel.isolation.test.js`, `src/node.integration.test.js`；复用 Task 1 的 `errorCode`。

**Interfaces:** 保留 `feed-probe-result` 的 `id/channel/ok/count/titles` 成功字段，失败为 `{ok:false, error:'新闻源暂不可用', code:'unknown'}` 等固定文字和枚举码；保留 `ai-reply` 失败的 `prompt/reqId/channel` 等已有协议字段，但 `text` 固定为 `AI 暂时不可用`，不能包含异常文字。现有模拟模式/未配置提示保留固定文字。

- [ ] **Step 1: 红测异常回执。** 用已授权临时浏览器会话和模拟外部调用抛 `Error('CANARY_USER:SECRET@host/path')`，分别等待 `feed-probe-result` 和 `ai-reply`；断言响应 `ok:false` 或失败文本、`id/reqId` 仍正确、`error/text` 不包含 canary；正常 `feed-probe-result.titles` 保持原样。Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-name-pattern='redacted error reply' src/node.integration.test.js`，预期红。
- [ ] **Step 2: 修改失败分支。** `src/node.js:1103-1110` 与 `1525-1540` 不再拼接 `err.message` 或 `String(err)`，改用固定提示及枚举码；检查其它 `sendBrowser` 对外异常透传点并纳入同一回归。`fetchParseNews` 现会捕获并返回 `[]`，探测需在内部区分真正失败和合法空列表，最小方式是增加仅供 probe 调用的失败抛出选项，不改变定时拉取失败回退空数组的行为。
- [ ] **Step 3: 复测。** Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/node.integration.test.js src/channel.isolation.test.js src/access.test.js`，预期通过；确认授权拒绝仍为 `denied`，模拟源仍不触网。

### Task 3: TLS 与启动错误固定分类

**Files:** Modify `src/tls.js`, `src/tls.test.js`, `src/node.js` CLI/启动入口；复用 Task 1 的日志边界。

**Interfaces:** `resolveServerTls`/`tlsPeerOptions` 仍抛错；错误可显示 `TLS CA 读取失败`、`TLS 密钥/证书无效` 等固定原因，不包含路径、原始异常或 PEM；节点进程非零退出；出站 WSS 错证书仅重试。

- [ ] **Step 1: 红测证书路径和底层错误脱敏。** 在 `src/tls.test.js` 的临时路径中使用 `CANARY_SECRET`，覆盖缺证书/CA、无效 PEM、openssl 失败和 CLI 非零退出；捕获标准错误并断言没有 canary、仍含固定原因类别；对端握手错误无邻居 ID/地址或原始 `err.message`。Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/tls.test.js`，预期红。
- [ ] **Step 2: 固定 TLS 错误类别。** `src/tls.js` 的读文件、CA 解析、密钥/证书校验和生成失败分支仅抛固定原因，保留原始异常为不可打印的 `cause`（如需调试）；`src/node.js` 的 TLS preflight 及 CLI 捕获只输出固定事件/类别，启动仍抛出原始错误以供测试判断。不要把路径写进其他日志。
- [ ] **Step 3: 复测。** Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/tls.test.js src/diagnostics.test.js`，预期通过；实测错误 CA 握手仍失败且不会连接明文。

### Task 4: 整体验收及子项记录

**Files:** Modify `.superpowers/sdd/progress.md`；在 `.superpowers/sdd/log-redaction-report.md` 记录真实结果；仅当其它模块发现动态异常日志时修改 `src/history.js`/`src/history.sync.js` 及其对应测试。

- [ ] **Step 1: 核查所有运行时输出。** 对 `src/**/*.js`（排除测试）搜索 `console.`、异常 `message`、`String(err)`、回执 `error`，在报告中逐项解释保留、修复或固定字面量；不得把用户输入的成功响应当成需要删除的日志。
- [ ] **Step 2: 双模式全量。** Run: `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot "src/**/*.test.js"` 和 `env -i PATH="$PATH" TMPDIR="$TMPDIR" STORAGE_PASSPHRASE=test-only node --test --test-reporter=dot "src/**/*.test.js"`；记录实际通过数，不能复用第 9 项的 486。
- [ ] **Step 3: 浏览器与差异。** Run: `node scripts/browser-chat.mjs`、`git diff --check`，核对无非目标文件或测试密钥进入 Git 变更；失败先定位根因再复跑。
- [ ] **Step 4: 独立复核。** 审查设计逐项、秘密标记覆盖、错误回执兼容及 TLS 不降级；修复阻断问题后重跑受影响测试。只在全部通过时写报告并标注第 10 项“日志子项完成，拆分/协议/性能待验收”，不得勾选第 10 项或自行提交推送。

## Self-Review

- 设计的日志白名单、异常回执、TLS 启动不降级、合成测试和分项验收各有对应任务。
- 无未定义的持久格式变更或外部依赖；不改变成功帧内容。子项独立于第 10 项其它工作。
- 测试只用隔离 fixture；`src/node.js` 行号以现有版本为参考，实施前重新核实对应分支。
