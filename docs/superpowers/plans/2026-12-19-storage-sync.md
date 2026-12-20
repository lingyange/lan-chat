# Storage Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保留 JSON 默认存储，验证 SQLite 快照回滚，补齐离线历史与撤回，按需展示历史。

**Architecture:** SQLite 仅在测试内加载。节点按连接、公开频道与请求轮次比对有界清单，浏览器按最早消息 ID 向前翻页。

**Tech Stack:** Node 24, node:test, ws, browser JS.

## Global Constraints

遵循 `docs/superpowers/specs/2026-12-19-storage-sync-design.md`。临时目录和合成数据，不改默认存储，不引入依赖，不提交、不暂存、不推送。先红后绿，记录命令、限制、独立复核。

### Task 1: SQLite 快照验证

- [ ] 在 `src/history.sqlite.test.js` 用 `createHistory` 创建加密临时历史，验证 `assert.deepEqual(restored, original)`、错钥保护和写入中断。先运行 `node --test src/history.sqlite.test.js` 确认试验未实现时失败。
- [ ] 仅测试内动态加载 `node:sqlite`，用 `db.exec('BEGIN IMMEDIATE')`、绑定 BLOB、提交或回滚，执行 `await backup(db, destination)` 后重开校验，不接收外部路径。无模块的旧运行时显式跳过试验。
- [ ] 重跑同一命令，Node 24 必须通过且无跳过。检查数据库及备份不含合成明文。

### Task 2: 节点分页同步

- [ ] 在 `src/history.sync.test.js` 通过隔离双节点复现 `assert.equal(rows.length, 601)` 及 `assert.equal(rows.find(r => r.id === knownId).recalled, true)` 失败。运行 `node --test src/history.sync.test.js`。
- [ ] 新建 `src/history.sync.js` 封装每连接每频道的清单、缺项请求、响应和轮次生命周期，在 `src/node.js` 接入现有直发与断线清理。`src/history.js` 保证按频道幂等合并和失败回滚。旧帧走受限兼容路径。每页同时限制条数和编码字节，避免发送撤回正文、私人频道及不匹配响应。验证撤回来源，不允许仅凭 ID 覆盖别人的消息。
- [ ] `node --test src/history.sync.test.js src/channel.isolation.test.js src/message.test.js` 应通过，含乱序、重放、断线、同时间戳、重启、分页时追加及失败重试。

### Task 3: 浏览器分页

- [ ] 在 `src/channel.isolation.test.js` 验证首屏非全量、切换频道后旧响应无效、翻页不重复、实时更新不清空旧页，先运行 `node --test src/channel.isolation.test.js` 确认失败。
- [ ] `src/node.js` 对当前频道用 `rows.slice(Math.max(0, end - 50), end)` 返回最近页或以最早 ID 为排他锚点的上一页，并设置是否还有上一页；限制编码大小。`public/client.js` 添加更早消息入口，保留滚动锚点与撤回状态，拒绝过期轮次。扩展 `scripts/browser-chat.mjs` 验证真实交互。
- [ ] 依次运行 `node --test --test-reporter=dot "src/**/*.test.js"`、`node scripts/browser-chat.mjs`、`git diff --check`，均通过且独立复核后记录验收。
