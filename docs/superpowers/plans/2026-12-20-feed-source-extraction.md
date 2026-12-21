# 网关外部源拆分 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将新闻与股票外部源抓取、代理和解析从 `src/node.js` 抽到可独立测试的源服务，保持既有节点和浏览器行为。

**Architecture:** 单个 `src/feed.source.js` 工厂封装每节点代理缓存、HTTP 抓取、文本解码和新闻/行情解析；节点继续负责订阅、授权、源选择、交易时段、广播和生命周期。注入 fetch 以便使用合成数据；使用既有受限诊断函数，保留 `node.js` 原有工具函数导出。

**Tech Stack:** Node 24 ESM、`node:test`、现有 `undici`/`ws`；无需安装依赖。

## Global Constraints

- 以 `docs/superpowers/specs/2026-12-20-feed-source-extraction-design.md` 为准；不改变浏览器/节点帧、授权、频道覆盖源、模拟源、订阅状态、去重、交易时段判断、定时器、广播或 AI。
- 仅用临时目录、合成 HTTP 响应、回环和隔离浏览器；不读取真实聊天数据、实际配置/凭据；不调用真实外部源。
- 保留新闻 8 秒与股票 6 秒超时、既有代理优先级、日志脱敏、失败回退与 probe 错误码；RSS 相邻 CDATA 的既有兼容限制不在本次更改。
- 第 10 项整体验收前不暂存、提交、合并或推送；本计划不执行模板的逐任务 commit。保留且不读取根目录未跟踪 `log-task2-report.md` 及 `mock gateway never fetches a channel override or probe/`。
- 每项先有有效红测再改生产代码；记录实测结果并独立复核。保留第 10 项总勾选为空；本子项通过不等于发布里程碑。

## 文件边界

- Create `src/feed.source.js`：源服务工厂及现有 HTML 清洗/实体解码，封装代理、新闻、行情的请求和解析；不得导入 `node.js`，不得持有频道/relay/历史状态。
- Create `src/feed.source.test.js`：合成 fetch 与代理配置夹具的源服务契约测试，不请求实际外网。
- Modify `src/node.js`：删除迁移的函数体，创建源服务并连接原调用点；保留源选择、节点授权/广播/定时器；重新导出两个已公开的清洗工具，关闭节点时释放代理。
- Modify `src/node.integration.test.js` only if existing网关/频道覆盖、probe、代理回归不能覆盖模块接线；新增测试须先红后绿，不改既有协议预期。
- Modify `.superpowers/sdd/progress.md` and create `.superpowers/sdd/feed-source-report.md`：仅记录本子项真实验收与余项，均为 Git 忽略的本地记录。

### Task 1: 新闻抓取与解析契约

**Files:** Create `src/feed.source.js`, `src/feed.source.test.js`; Modify `src/node.js` only for preserving two exported utility functions when moving them.

**Interfaces:** `createFeedSource({ feedConfig, env = process.env, fetchImpl = (...args) => fetch(...args), log = logEvent, proxyAgentClass = ProxyAgent })` returns `{ fetchParseNews(url, parser, topic, probe = false), defaultStockSource(ticker), close() }`. `fetchParseNews` returns news item array on success; in probe mode returns `"http"` or `"parse"` for deterministic errors, and throws network errors (the caller maps via `errorCode`); regular failures return `[]`. `feedConfig` is `cfg.feed || {}`. `close()` releases any cached proxy dispatcher; never logs input data. `sanitizeFeedNewsHtml` and `decodeHtmlEntities` are named exports of the new module, re-exported from `node.js`.

- [ ] **Step 1: Record existing baseline.** Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot --test-concurrency=3 src/node.test.js src/node.integration.test.js src/access.test.js`; record pass/fail counts before moving code. If baseline fails, diagnose first, do not treat failures as part of extraction.
- [ ] **Step 2: Write module-first failing tests.** In `src/feed.source.test.js` import `createFeedSource`, `sanitizeFeedNewsHtml` and `decodeHtmlEntities` from `./feed.source.js`; use `node:test` and `node:assert/strict`. With a synthetic `fetchImpl` returning `({ ok: true, arrayBuffer: async () => Buffer.from(body) })` and `log: (event, fields) => events.push([event, fields])`, test RSS complete then malformed item: probe returns `"parse"`, ordinary fetch retains the complete item, each records fixed `feed-parse-failed`; empty RSS yields `[]` and no failure event. Test Jin10 `"null"` returns `"parse"` in probe mode; CSDN `' {"data":[]} '` returns `"parse"`; HTML empty CSDN returns `[]`; HTTP 503 yields `"http"` in probe mode; rejected fetch throws in probe mode and returns `[]` otherwise. Assert logged event fields never contain synthetic URL or error message. Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/feed.source.test.js`; expected RED because module does not exist.
- [ ] **Step 3: Move news logic without editing parsing rules.** Move exactly `src/node.js`'s `sanitizeFeedNewsHtml` and `decodeHtmlEntities` bodies, plus `stripHtml`, `decodeText`, `buildFeedProxyAgent`, `feedFetch`, `fetchParseNews` from the current `src/node.js:124-207,1136-1348` into `src/feed.source.js`; keep RSS item scanning, response headers, count cap and `logEvent` calls unchanged. Replace captured dependencies only: `cfg.feed` becomes `feedConfig`, `fetch` becomes `fetchImpl`, and `logEvent` becomes `log`. Keep proxy creation per factory instance, accepting an injected class for test-only construction. At this stage the node still uses its existing news functions; remove only the duplicate HTML helper bodies from `node.js` and re-export them with `export { sanitizeFeedNewsHtml, decodeHtmlEntities } from "./feed.source.js";` while importing the two helpers locally if still referenced by its temporary news functions. Avoid exporting a new parser-only API.
- [ ] **Step 4: GREEN and check original exports.** Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/feed.source.test.js src/node.test.js`; expected all pass and the existing public imports remain usable. Review tests to confirm they exercised the new service, not a mock of its parser.

### Task 2: 股票源、代理及生命周期

**Files:** Modify `src/feed.source.js`, `src/feed.source.test.js`.

**Interfaces:** Reuse Task 1's `createFeedSource` and the same cached `feedFetch`/`decodeText`; `defaultStockSource(ticker)` returns `{price, chg, pct, ts}` for valid response, `null` for invalid code, unsuccessful HTTP, bad response or thrown request. `close()` calls the cached dispatcher's `destroy()` at most once, if present.

- [ ] **Step 1: RED for stock and proxy.** Add a synthetic fetch capturing `(url, init)`; for `"600000"`, return UTF-8 bytes `var hq_str_sh600000="name,0,10,12";` and assert URL suffix `list=sh600000`, price 12, chg 2, pct 20, integer timestamp. Assert invalid symbol does not call fetch, malformed response and thrown fetch return `null`. With injected `proxyAgentClass` returning an object with `destroy()` and synthetic `env: { FEED_PROXY: "user:pass@proxy.invalid:8080" }`, verify dispatcher reused on two requests and destroyed once on `close`; separately verify the environment override wins over `feedConfig.proxy` and no credential appears in diagnostic events. Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/feed.source.test.js`; expected RED for stock/close behavior.
- [ ] **Step 2: GREEN via existing code.** Move `defaultStockSource` body from `src/node.js:1355-1378` into the source factory, replacing only captured `feedFetch`. Preserve ticker normalization and `Date.now()` behavior. For proxy config use the same `FEED_PROXY` precedence via the factory's `env` option; proxy creation uses `new proxyAgentClass(opts)` and `close()` destroys a created dispatcher exactly once, without printing config or error values. Reuse `feedFetch` for both types, with `fetchImpl` called at request time, not permanently capturing the original global fetch. Do not turn the stock function into a market-hours check.
- [ ] **Step 3: GREEN and inspect resources.** Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test src/feed.source.test.js src/node.test.js`; expected all pass. Check fresh service instance has no dispatcher to dispose, and repeated close is harmless.

### Task 3: Node wiring and behavioral regression

**Files:** Modify `src/node.js`, possibly `src/node.integration.test.js` if an uncovered wiring edge needs a red test.

**Interfaces:** Import `{ createFeedSource }` from `./feed.source.js`; inside `startNode` use `const feedSource = createFeedSource({ feedConfig: cfg.feed || {} });` and destructure `{ fetchParseNews, defaultStockSource }`. Keep `fetchRssNews` mapping cfg global URL/parser; leave source selection, mock functions, channel overrides, `feedGateway` and probe reply construction in the node. `close()` calls `feedSource.close()` once; public helper re-exports remain identical.

- [ ] **Step 1: Establish wiring guard.** Run existing isolated-node integration tests for probe, channel override, mock gateway, stock, proxy and RSS before wiring, and record the baseline. These are characterization tests, expected GREEN before and after a behavior-preserving refactor. For any uncovered behavior, add a focused integration test first and demonstrate it fails when the source service is deliberately miswired, then restore the baseline before changing production code. Do not modify preexisting canary/secret tests to make them pass.
- [ ] **Step 2: Wire service and remove duplicate implementations.** Delete the moved HTML helpers (after re-export is in place), `stripHtml`, proxy construction/cache/fetch, decodeText, news parser and stock fetch from `src/node.js`; replace their calls by source methods. Preserve the existing `proxyRaw` warning and `feed-probe` authorization/reply logic. Use the imported service in `fetchRssNews`, default `sourceStock` and per-channel override, and call `feedSource.close()` in the existing node `close()` before closing sockets. No feed subscription/relay code moves.
- [ ] **Step 3: Run affected regressions.** Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot --test-concurrency=3 src/feed.source.test.js src/node.test.js src/node.integration.test.js src/channel.isolation.test.js src/access.test.js`; expected 0 failures. Verify mock gateway does not fetch, proxy failure event remains fixed, probe error codes unchanged, RSS partial success survives, and public HTML helpers still work.

### Task 4: Whole-subitem validation and record

**Files:** Modify `.superpowers/sdd/progress.md`; Create `.superpowers/sdd/feed-source-report.md`; production/test files only if verification identifies a concrete regression (new red test first).

- [ ] **Step 1: Review boundaries.** Inspect `git diff -- src/node.js src/feed.source.js src/feed.source.test.js src/node.integration.test.js` and use `grep`/search for `fetchParseNews`, `defaultStockSource`, `ProxyAgent`, `feed-probe`, `logEvent` to ensure node keeps policy/state, source owns external IO, no raw error/URL logging. Review creation/close paths and existing public exports.
- [ ] **Step 2: Dual-mode full suites.** Run `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot --test-concurrency=3 "src/**/*.test.js"` and `env -i PATH="$PATH" TMPDIR="$TMPDIR" STORAGE_PASSPHRASE=test-only node --test --test-reporter=dot --test-concurrency=3 "src/**/*.test.js"`; record actual test count and failures. Default-concurrency encrypted suite has previously shown intermittent timeouts; document rather than claim it passed if not run.
- [ ] **Step 3: Browser and diff.** Run `node scripts/browser-chat.mjs`, `node --check src/feed.source.js`, `node --check src/node.js`, `git diff --check`, `git status --short --branch`; document actual results and ensure unrelated untracked paths remain untouched.
- [ ] **Step 4: Independent review and local record.** Request independent review of spec compliance, lifecycle, error semantics and leakage; fix blockers with red-green tests and rerun impacted verification. Record commands, counts, limitations and the next subitem in `.superpowers/sdd/feed-source-report.md` and `.superpowers/sdd/progress.md`; do not check off item 10 or publish.

## Self-Review

- 新闻、行情、代理、清洗、生命周期、原导出和源覆盖均映射到具体任务；源模块不取得订阅/relay 状态。
- 任务使用既有依赖、隔离网络和真实节点回归；所有结果以执行时输出为准，不复用日志子项的 510 项结果。
- 文中行号基于当前工作区，执行前应重读相关段落；每个任务结束前复核可独立验证的行为。
