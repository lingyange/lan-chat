# FeedAdmin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 兼容原管理员，独立授权新闻源维护人员。

**Architecture:** 复用 `createAccess(cfg)` 的公钥集合和 `src/node.js` 的已验证身份。仅调整 `allow(action, id)` 的三个新闻源动作。

**Tech Stack:** Node.js 24、node:test、ws。

## Global Constraints

不改部署名单、协议或订阅规则。只用临时节点和模拟抓取，不提交推送。

### Task 1: 独立授权

- [ ] `src/access.test.js` 验证 `assert.equal(createAccess({access:{feedAdmin:[PUB_A]}}).allow('feed-probe', PUB_A), true)`，覆盖保存、重置、拒绝和角色隔离；通过 `startNodeWith` 和 `login` 验证真实请求。
- [ ] `node --test --test-name-pattern=feedAdmin src/access.test.js` 应先看到 false 和 denied。
- [ ] `src/access.js` 将三个新闻源动作从管理员分支拆出，返回 `actions.admin?.has(id) || actions.feedAdmin?.has(id) || false`。在 `README.md` 说明名单、作用域和重启要求。
- [ ] `node --test src/access.test.js` 和 `node --test --test-concurrency=3 "src/**/*.test.js"` 应全部通过；复核差异并记录验收结果。
